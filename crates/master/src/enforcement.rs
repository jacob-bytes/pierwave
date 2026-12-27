//! 断流（enforcement）：把「记账」变成「处置」，并保证处置是可逆的。
//!
//! 链路：
//! 1. 流量上报落库时，如果某张实例从「可用」跨到「不可用」，就调用
//!    [`mark_removal_candidates`] 把这些用户所在服务器的期望态标记为脏；
//! 2. [`spawn_worker`] 是一个去抖 worker：同一台服务器在一个窗口内只 apply 一次，
//!    窗口内继续到来的标记会合并，避免流量风暴触发几十次 apply；
//! 3. apply 复用 `routes::desired::render` + `publish`（和手动 apply / 重连补发同一条路径），
//!    并在 push 成功后 bump `config_version`、写 `desired_snapshots`；
//! 4. 只有真正从配置里消失/回到配置里的用户才写 `enforcement_events`；
//!    事件先以 `pending` 写入并记录 `config_version`，只有 Agent 对匹配版本
//!    回报 `ApplyResult.ok` 才转为 `applied` 并发送告警 / Telegram 通知；
//!    失败保留 `pending`，由 5 分钟对账按共享退避闸门重新下发同一期望态；
//! 5. `PIERWAVE_ENFORCE=0` 时以上全部跳过（默认开启），方便排障。
//!
//! 双向对账：`reconcile_once` 每 5 分钟比较「当前 eligible 用户集合」与
//! `desired_snapshots.granted_users`（上一次真正下发的内容）：
//! * 快照里有、现在不 eligible → 移除；
//! * 现在 eligible、快照里没有 → 恢复（额度重置、管理员加额度、重新绑卡）。
//!
//! 成员自助转发/链同样在资格变化后收敛：`desired_snapshots.suppressed_rules`
//! 记录上次因 owner 无有效套餐/额度用尽/账号停用而**没有下发**的规则键。对账
//! 把它与当前批量算出的剔除集合比较，变化就标记对应服务器；续费/恢复后规则
//! 自动回到期望态。到期没有事件源，只有这轮 5 分钟对账兜底。
//!
//! 判定复用 `authorization::eligible_pairs` / `eligible_owner_ids`，与真正渲染
//! 时同一套逻辑；触发目标包含「只有成员转发、没有节点」的服务器。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pierwave_domain::models::Server;
use pierwave_domain::{enforcement as rules, repo, time};
use tokio::sync::Notify;
use tokio::time::Instant;

use crate::routes::desired;
use crate::routes::public_url::{self, PublicBaseKind};
use crate::state::AppState;

/// 去抖窗口：同一台服务器在 30s 内最多 apply 一次。
pub const DEFAULT_DEBOUNCE: Duration = Duration::from_secs(30);

/// 环境变量：`0/false/no/off` 关闭断流（含恢复）；其它值（含未设置）视为开启。
const ENFORCE_ENV: &str = "PIERWAVE_ENFORCE";

/// 一条待处理的用户变化：用户因为什么、是否来自可信的实时跨边界。
///
/// 「移除还是恢复」不在这里写死：apply 时用旧快照的用户集合与当前渲染结果做
/// 精确差集，差集方向才是最终事实。这里只携带用户名/原因，供写事件时复用。
#[derive(Debug, Clone)]
pub struct RemovalCandidate {
    pub user_id: String,
    pub username: String,
    /// 逗号分隔的原因码，见 [`pierwave_domain::enforcement`]。
    pub reason: String,
    /// `true` = 流量上报/对账当场发现；`false` = 旧快照兜底扫描出的不可用用户。
    pub confident: bool,
}

struct PendingApply {
    deadline: Instant,
    candidates: HashMap<String, RemovalCandidate>,
}

/// 去抖状态：每台服务器一个待处理批次 + 一个唤醒信号。
///
/// 用 `std::sync::Mutex` 而不是 tokio Mutex：临界区只有几次 HashMap 操作，
/// 不跨 await 持有，交给同步锁更便宜。
#[derive(Clone)]
pub struct Enforcer {
    enabled: bool,
    window: Duration,
    pending: Arc<Mutex<HashMap<String, PendingApply>>>,
    notify: Arc<Notify>,
}

impl Enforcer {
    pub fn new(enabled: bool, window: Duration) -> Self {
        Self {
            enabled,
            // 窗口为 0 时退化为「每次标记立即 apply」；保留这种形态便于排障。
            window,
            pending: Arc::new(Mutex::new(HashMap::new())),
            notify: Arc::new(Notify::new()),
        }
    }

    /// 默认 30s 窗口，是否启用从 `PIERWAVE_ENFORCE` 读取。
    pub fn from_env() -> Self {
        Self::new(env_enabled(), DEFAULT_DEBOUNCE)
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// 标记某台服务器的期望态为脏。窗口内重复标记会合并成同一批。
    pub fn mark_dirty(&self, server_id: &str, candidates: Vec<RemovalCandidate>) {
        self.mark(server_id, candidates, false);
    }

    /// 标记某台服务器的期望态为脏，但不携带候选用户。
    ///
    /// 用于「用户状态明确变了，但方向交给 apply 时按快照差集判断」的触发点
    /// （每日重置、绑卡、改额度）；apply 会自己加载用户名并计算移除原因。
    pub fn mark_server_dirty(&self, server_id: &str) {
        self.mark(server_id, Vec::new(), true);
    }

    /// 测试用：该服务器是否仍有待重试的脏标记。
    #[cfg(test)]
    pub(crate) fn has_pending(&self, server_id: &str) -> bool {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(server_id)
    }

    fn mark(&self, server_id: &str, candidates: Vec<RemovalCandidate>, force: bool) {
        if !self.enabled || (candidates.is_empty() && !force) {
            return;
        }
        let now = Instant::now();
        {
            let mut pending = self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // 截止时间固定在「窗口内第一次标记」：流量持续不断时也保证 30s 内
            // 至少 apply 一次，不会被无限顺延。
            let entry = pending
                .entry(server_id.to_string())
                .or_insert_with(|| PendingApply {
                    deadline: now + self.window,
                    candidates: HashMap::new(),
                });
            for candidate in candidates {
                entry
                    .candidates
                    .entry(candidate.user_id.clone())
                    .and_modify(|existing| {
                        existing.confident |= candidate.confident;
                        existing.reason = rules::merge_reasons([
                            existing.reason.as_str(),
                            candidate.reason.as_str(),
                        ]);
                        existing.username.clone_from(&candidate.username);
                    })
                    .or_insert(candidate);
            }
        }
        self.notify.notify_one();
    }

    /// 取出所有已到截止时间的批次（按插入顺序不保证，但互不影响）。
    fn take_due(&self) -> Vec<(String, HashMap<String, RemovalCandidate>)> {
        let now = Instant::now();
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let due: Vec<String> = pending
            .iter()
            .filter(|(_, batch)| batch.deadline <= now)
            .map(|(server_id, _)| server_id.clone())
            .collect();
        due.into_iter()
            .filter_map(|server_id| {
                pending
                    .remove(&server_id)
                    .map(|batch| (server_id, batch.candidates))
            })
            .collect()
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|batch| batch.deadline)
            .min()
    }
}

fn env_enabled() -> bool {
    match std::env::var(ENFORCE_ENV) {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        ),
        Err(_) => true,
    }
}

/// 启动去抖 worker；`PIERWAVE_ENFORCE=0` 时直接退出。
pub fn spawn_worker(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let enforcer = state.enforcement.clone();
        if !enforcer.enabled {
            tracing::info!("{ENFORCE_ENV}=0：断流触发已关闭，去抖 worker 不启动");
            return;
        }
        loop {
            enforcer.notify.notified().await;
            loop {
                let due = enforcer.take_due();
                if !due.is_empty() {
                    for (server_id, candidates) in due {
                        apply_dirty_server(&state, &server_id, candidates).await;
                    }
                    continue;
                }
                match enforcer.next_deadline() {
                    Some(deadline) => {
                        // 等到下一批到期，或有人在此期间又标记了新的服务器。
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => {}
                            _ = enforcer.notify.notified() => {}
                        }
                    }
                    None => break,
                }
            }
        }
    })
}

/// 流量上报跨过边界后，标记所有「可能包含该用户 client 或成员规则」的服务器。
///
/// 资格是全局的（有启用节点的服务器会注入 client，成员规则则可能落在没有
/// 节点的转发机器上），所以用户一旦失去资格，就要让两类服务器都重新收敛。
pub async fn mark_removal_candidates(
    state: &AppState,
    candidates: Vec<RemovalCandidate>,
) -> anyhow::Result<()> {
    if !state.enforcement.enabled() || candidates.is_empty() {
        return Ok(());
    }
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    if server_ids.is_empty() {
        return Ok(());
    }
    tracing::info!(
        users = candidates.len(),
        servers = server_ids.len(),
        "流量上报跨过可用边界，标记服务器期望态为脏"
    );
    for server_id in &server_ids {
        state.enforcement.mark_dirty(server_id, candidates.clone());
    }
    Ok(())
}

/// 每日重置清零后：标记所有需要期望态的服务器（节点 + 成员规则）。
///
/// 不判断某个用户应该恢复还是移除；apply 会用快照差集自己算。
/// 这样所有「用户状态变了」的触发点共用同一个入口。
pub async fn mark_all_servers_dirty(state: &AppState) -> anyhow::Result<usize> {
    if !state.enforcement.enabled() {
        return Ok(0);
    }
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    for server_id in &server_ids {
        state.enforcement.mark_server_dirty(server_id);
    }
    if !server_ids.is_empty() {
        tracing::info!(
            servers = server_ids.len(),
            "状态变更：标记所有有启用节点的服务器期望态为脏"
        );
    }
    Ok(server_ids.len())
}

/// 用户绑卡 / 改额度 / 改到期 / 改状态后：标记该用户可能出现的服务器。
///
/// 资格是全局的：用户 eligible 时会被注入所有有启用节点的服务器，成员规则
/// 还可能落在没有节点的转发机器上；这里同样标记这些服务器。具体移除还是恢复
/// 由 apply 的快照差集（用户 + 被剔除规则）决定。
pub async fn mark_user_servers_dirty(state: &AppState, user_id: &str) -> anyhow::Result<usize> {
    if !state.enforcement.enabled() {
        return Ok(0);
    }
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    for server_id in &server_ids {
        state.enforcement.mark_server_dirty(server_id);
    }
    if !server_ids.is_empty() {
        tracing::info!(
            user_id,
            servers = server_ids.len(),
            "用户套餐变更：标记服务器期望态为脏"
        );
    }
    Ok(server_ids.len())
}

/// 转发 / 转发链流量刚跨过额度边界：立即标记服务器期望态为脏。
///
/// 判定在采样层完成（只包含「本轮从可用变为不可用」的用户，正常未超额与
/// 已无资格的用户不会被传来），这里只负责走既有去抖 worker 的 apply 路径，
/// 把「等 5 分钟双向对账」缩短为一次采样周期（60s）+ 30s 去抖。
pub async fn mark_forward_quota_exhausted(
    state: &AppState,
    user_ids: &[String],
) -> anyhow::Result<usize> {
    if !state.enforcement.enabled() || user_ids.is_empty() {
        return Ok(0);
    }
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    for server_id in &server_ids {
        state.enforcement.mark_server_dirty(server_id);
    }
    if !server_ids.is_empty() {
        tracing::info!(
            users = user_ids.len(),
            servers = server_ids.len(),
            "转发流量达到额度，标记服务器期望态为脏（不等 5 分钟对账）"
        );
    }
    Ok(server_ids.len())
}

/// 5 分钟双向对账：移除「该走但还在」的，恢复「该回但不在」的。
///
/// 基准是 `desired_snapshots.granted_users`（上一次真正下发的内容），不是当前库状态；
/// 判定当前资格复用 [`repo::authorization::eligible_pairs`]，与 apply 渲染完全同口径。
///
/// 同时检查**成员自助转发/链的 owner 资格**：`desired_snapshots.suppressed_rules`
/// 记录上次真正没下发的规则集合，当前剔除集合与它不同（过期/用尽/停用，或续费
/// 恢复）就标记对应服务器。到期没有事件源，只能靠这轮对账兜底；频率沿用现有
/// 5 分钟，检测延迟 ≤ 5 分钟 + 30s 去抖窗口，不额外加定时器。
///
/// 返回本轮「关注到」的用户数（不可用用户 + 需要恢复的用户 + 成员规则 owner），
/// 仅用于日志/测试；真正是否 apply 由去抖 worker 再比对快照决定。
pub async fn reconcile_once(state: &AppState) -> anyhow::Result<usize> {
    if !state.enforcement.enabled() {
        return Ok(0);
    }
    // 上一条已发布但未确认的事件失败时，必须重新下发同一期望态，让 Agent
    // 再给一次 `ApplyResult`；只凭快照比对会因为「期望态没变」而跳过 apply。
    let retried = retry_pending_events(state).await?;
    if retried > 0 {
        tracing::info!(
            servers = retried,
            "断流事件仍待 Agent 确认，已重新下发期望态"
        );
    }
    // 网卡选择 / 上报地址恢复：5 分钟对账也复查一次 `nic_name` 服务器。心跳
    // 检测到网卡列表变化会立刻重发；这里兜底「心跳没再变化 / 上次 render 被
    // `server.nic_address_unavailable` 阻断」的情况，node-only 服务器同样覆盖。
    let nic_changed = recheck_nic_servers(state).await?;
    if nic_changed > 0 {
        tracing::info!(
            servers = nic_changed,
            "网卡对账：期望态需要重新收敛，已标记服务器"
        );
    }
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    if server_ids.is_empty() {
        // 只有管理员转发/链的服务器不在上面的集合里（它没有节点、也不是成员
        // 规则），但 DNS pin 变化仍要能被 5 分钟对账发现并重新下发。
        let pin_changed = recheck_forward_pins(state).await?;
        if pin_changed > 0 {
            tracing::info!(
                servers = pin_changed,
                "DNS pin 对账：转发目标解析结果变化，已标记服务器重新收敛"
            );
        }
        return Ok(0);
    }

    // 不可用用户的全集：给「移除」候选提供原因与用户名，也用于旧快照兜底。
    let unusable = repo::enforcement::list_unusable_users(&state.db.pool, time::now()).await?;
    let unusable_by_user: HashMap<String, repo::enforcement::UnusableUser> = unusable
        .iter()
        .cloned()
        .map(|user| (user.user_id.clone(), user))
        .collect();

    // 成员规则：一次归属查询 + 一次 owner 资格查询，按服务器归并，不按规则查库。
    let suppression = repo::authorization::member_rule_suppression(&state.db.pool).await?;

    // 返回值语义与旧版保持一致：不可用用户即使已经不在快照里也计数，
    // 这样「对账还在跑」这件事对日志/测试仍然可见。
    let mut touched: HashSet<String> = unusable_by_user.keys().cloned().collect();
    let mut legacy_servers = Vec::new();
    let mut dirty_servers = 0usize;

    for server_id in &server_ids {
        let Some(snapshot) = repo::desired::get(&state.db.pool, server_id).await? else {
            // 没有快照 = 这台服务器还没被本次版本收敛过。若当前已有应剔除的
            // 成员规则，主动 apply 一次把过滤后的配置落下去（publish 会补快照）。
            if let Some(rules) = suppression.suppressed_by_server.get(server_id) {
                dirty_servers += 1;
                if let Some(owners) = suppression.all_owners_by_server.get(server_id) {
                    touched.extend(owners.iter().cloned());
                }
                tracing::info!(
                    server_id,
                    rules = rules.len(),
                    "成员规则 owner 资格不足且没有快照：标记服务器期望态为脏"
                );
                state.enforcement.mark_server_dirty(server_id);
            }
            legacy_servers.push(server_id.clone());
            continue;
        };

        // 当前应剔除的成员规则集合 vs 上次真正下发的快照。
        // 旧快照（suppressed_rules = NULL）无法判断，只在确实有规则要剔除时
        // 补发一次；纯节点服务器不会被升级后的第一轮对账全部空转一遍。
        let current_suppressed: &[String] = suppression
            .suppressed_by_server
            .get(server_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let suppression_changed = match snapshot.suppressed_rule_ids() {
            Some(previous) => previous.as_slice() != current_suppressed,
            None => suppression.servers.contains(server_id) && !current_suppressed.is_empty(),
        };
        if suppression_changed {
            if let Some(owners) = suppression.all_owners_by_server.get(server_id) {
                touched.extend(owners.iter().cloned());
            }
            tracing::info!(
                server_id,
                rules = current_suppressed.len(),
                "成员规则 owner 资格变化：标记服务器期望态为脏"
            );
        }

        let previous: HashSet<String> = match snapshot.granted_user_ids() {
            Some(ids) => ids.into_iter().collect(),
            // 0005 之前的旧快照没有用户集合：若当前渲染与它指纹一致，可以安全回填；
            // 否则无法判断已下发内容，退回旧口径（只做移除，不做恢复）。
            None => match backfill_legacy_snapshot(state, server_id, &snapshot).await? {
                Some(ids) => ids.into_iter().collect(),
                None => {
                    legacy_servers.push(server_id.clone());
                    continue;
                }
            },
        };

        let eligible = eligible_user_ids(state, server_id).await?;
        let mut candidates: Vec<RemovalCandidate> = Vec::new();

        // 快照里有、现在不 eligible：应该移除。
        for user_id in previous.difference(&eligible) {
            touched.insert(user_id.clone());
            candidates.push(removed_candidate(state, &unusable_by_user, user_id).await?);
        }
        // 现在 eligible、快照里没有：应该恢复。
        for user_id in eligible.difference(&previous) {
            touched.insert(user_id.clone());
            candidates.push(RemovalCandidate {
                user_id: user_id.clone(),
                username: display_name(state, user_id).await?,
                reason: rules::REASON_RECOVERED.to_string(),
                confident: true,
            });
        }

        if !candidates.is_empty() {
            tracing::info!(
                server_id,
                changes = candidates.len(),
                "双向对账：标记服务器期望态为脏（移除/恢复）"
            );
        }
        if !candidates.is_empty() || suppression_changed {
            dirty_servers += 1;
            if candidates.is_empty() {
                // 只有成员规则变化、没有用户变化：用「强制标记」入口，
                // `mark_dirty` 对空候选会直接返回。
                state.enforcement.mark_server_dirty(server_id);
            } else {
                state.enforcement.mark_dirty(server_id, candidates);
            }
        }
    }

    // 旧快照兜底：至少保住原来的移除能力；恢复检测要等快照被回填/下一次 apply 后生效。
    if !legacy_servers.is_empty() && !unusable_by_user.is_empty() {
        let candidates: Vec<RemovalCandidate> = unusable_by_user
            .values()
            .map(|user| RemovalCandidate {
                user_id: user.user_id.clone(),
                username: user.username.clone(),
                reason: user.reason.clone(),
                confident: false,
            })
            .collect();
        for server_id in &legacy_servers {
            dirty_servers += 1;
            state.enforcement.mark_dirty(server_id, candidates.clone());
        }
    }

    // DNS pin 对账：主控把目标解析结果固定进期望态（resolved_ip），解析变化
    // 必须让指纹变化并重新下发。这里重渲染所有有启用转发的服务器（含管理员
    // 规则 / 管理员独占的转发机器），用 5 分钟缓存复查 DNS；指纹变化就标记脏，
    // 交给既有 30 秒去抖 worker 走同一套 apply。
    let pin_changed = recheck_forward_pins(state).await?;

    let users = touched.len();
    if users > 0 {
        tracing::info!(
            users,
            servers = server_ids.len(),
            dirty_servers,
            "双向对账完成"
        );
    }
    if pin_changed > 0 {
        tracing::info!(
            servers = pin_changed,
            "DNS pin 对账：转发目标解析结果变化，已标记服务器重新收敛"
        );
    }
    Ok(users)
}

/// 重渲染有启用转发的服务器，比较快照指纹以发现 DNS 固定地址变化。
///
/// 复用 [`desired::render`]（与 apply 同一套装配）和 `state.target_guard` 的
/// 5 分钟缓存；解析变化 → 指纹变化 → 标记服务器脏 → 去抖 worker apply。
/// 单台服务器渲染失败（例如网卡暂时不可用）只记日志跳过，不能让整轮对账
/// 或其它服务器的 DNS 恢复被拖垮。
async fn recheck_forward_pins(state: &AppState) -> anyhow::Result<usize> {
    let server_ids = repo::servers::list_ids_with_enabled_forwards(&state.db.pool).await?;
    if server_ids.is_empty() {
        return Ok(0);
    }
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let mut changed = 0usize;
    for server_id in &server_ids {
        let Some(snapshot) = repo::desired::get(&state.db.pool, server_id).await? else {
            continue;
        };
        let server = match repo::servers::find_by_id(&state.db.pool, server_id).await {
            Ok(server) => server,
            Err(error) => {
                tracing::debug!(server_id, error = %error, "DNS pin 对账：读取服务器失败，跳过");
                continue;
            }
        };
        let desired = match desired::render(state, &server, &base_url).await {
            Ok(desired) => desired,
            Err(error) => {
                tracing::warn!(
                    server = %server.name,
                    error = %error,
                    "DNS pin 对账：渲染期望态失败，跳过本轮"
                );
                continue;
            }
        };
        if snapshot.fingerprint != desired.fingerprint() {
            changed += 1;
            tracing::debug!(
                server = %server.name,
                "DNS pin / 转发目标变化，标记服务器重新收敛"
            );
            state.enforcement.mark_server_dirty(server_id);
        }
    }
    Ok(changed)
}

/// 对账里的网卡复查：`nic_name` 服务器的渲染此前可能因
/// `server.nic_address_unavailable` 被阻断（未上报 / 网卡不存在 / 无可用地址）。
/// 心跳检测到网卡变化会立即重发；这轮 5 分钟对账负责兜底：接口已到达 /
/// 地址已恢复但心跳不再变化时，也能重新标脏并走同一条 apply 路径。
///
/// 只处理 `nic_name` 非空且当前**渲染成功**的服务器；仍然阻断的只记 debug，
/// 不把整轮对账拖失败。是否真的需要发布交给 apply_server 的快照比对。
async fn recheck_nic_servers(state: &AppState) -> anyhow::Result<usize> {
    let server_ids = repo::servers::list_ids_with_nic_name(&state.db.pool).await?;
    if server_ids.is_empty() {
        return Ok(0);
    }
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let mut changed = 0usize;
    for server_id in &server_ids {
        let server = match repo::servers::find_by_id(&state.db.pool, server_id).await {
            Ok(server) => server,
            Err(error) => {
                tracing::debug!(server_id, error = %error, "网卡对账：读取服务器失败，跳过");
                continue;
            }
        };
        let snapshot = repo::desired::get(&state.db.pool, server_id).await?;
        let desired = match desired::render(state, &server, &base_url).await {
            Ok(desired) => desired,
            Err(error) => {
                tracing::debug!(
                    server = %server.name,
                    error = %error,
                    "网卡对账：渲染仍被阻断，等待下一次上报/心跳变化"
                );
                continue;
            }
        };
        let fingerprint = desired.fingerprint();
        let failed = matches!(server.apply_status.as_deref(), Some("failed" | "partial"));
        let stale = snapshot.as_ref().is_none_or(|snapshot| {
            snapshot.fingerprint != fingerprint || snapshot.config_version != server.config_version
        });
        if failed || stale {
            changed += 1;
            tracing::info!(
                server = %server.name,
                failed,
                stale,
                "网卡对账：期望态需重新收敛，标记服务器"
            );
            state.enforcement.mark_server_dirty(server_id);
        }
    }
    Ok(changed)
}

/// 旧快照回填：只有「当前渲染 == 上次下发」时才能确定已下发用户集合。
///
/// 指纹一致说明配置自上次 apply 后没变，此时当前 eligible 用户集合就是已下发集合；
/// 指纹不一致（例如管理员改了节点还没 apply）就不能猜，返回 `None` 交给旧口径兜底。
async fn backfill_legacy_snapshot(
    state: &AppState,
    server_id: &str,
    snapshot: &repo::desired::Snapshot,
) -> anyhow::Result<Option<Vec<String>>> {
    let Ok(server) = repo::servers::find_by_id(&state.db.pool, server_id).await else {
        return Ok(None);
    };
    // 单台服务器被阻断（例如 nic_name 指向的网卡没有可用地址）不能让整轮
    // 对账失败；跳过它的旧快照回填，其它服务器照常处理。
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let desired = match desired::render(state, &server, &base_url).await {
        Ok(desired) => desired,
        // 网卡阻断是单台服务器的状态，不应让整轮对账失败；其它错误保持原样上报。
        Err(error)
            if matches!(
                &error,
                crate::error::AppError::Coded { code, .. }
                    if *code == "server.nic_address_unavailable"
            ) =>
        {
            tracing::warn!(
                server = %server.name,
                error = %error,
                "网卡不可用，跳过旧快照回填"
            );
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    // 旧快照完全不知道「上次有没有下发成员规则」。当前一旦有应剔除的规则，
    // 就不能把本次渲染结果当成已下发写进快照——否则紧接着的 apply_server 会
    // 认为期望态没变而跳过，失效成员的规则继续跑。交给 apply 重新发布一次。
    if !desired.suppressed_rule_ids.is_empty() {
        return Ok(None);
    }
    if snapshot.config_version != server.config_version
        || snapshot.fingerprint != desired.fingerprint()
    {
        return Ok(None);
    }
    repo::desired::save(
        &state.db.pool,
        server_id,
        repo::desired::SnapshotWrite {
            fingerprint: &snapshot.fingerprint,
            config_version: snapshot.config_version,
            granted_users: &desired.granted_user_ids,
            suppressed_rules: &desired.suppressed_rule_ids,
            pins: &desired.pins,
            updated_at: time::now(),
        },
    )
    .await?;
    let plan_json = serde_json::to_string(&desired.credential_plan).unwrap_or_else(|_| "{}".into());
    repo::desired::save_credential_plan(
        &state.db.pool,
        server_id,
        snapshot.config_version,
        &plan_json,
        time::now(),
    )
    .await?;
    tracing::info!(
        server = %server.name,
        config_version = snapshot.config_version,
        users = desired.granted_user_ids.len(),
        "回填旧快照的已下发用户集合"
    );
    Ok(Some(desired.granted_user_ids))
}

/// 当前资格用户集合，与 `desired::render` 注入 client 用的是同一个查询。
async fn eligible_user_ids(state: &AppState, server_id: &str) -> anyhow::Result<HashSet<String>> {
    Ok(
        repo::authorization::eligible_pairs(&state.db.pool, server_id)
            .await?
            .into_iter()
            .map(|pair| pair.user_id)
            .collect(),
    )
}

/// 为「快照里有但已不 eligible」的用户构造候选：优先用不可用扫描的原因，
/// 否则按用户状态兜底（被禁用 / 删号 / 解绑全部套餐）。
async fn removed_candidate(
    state: &AppState,
    unusable: &HashMap<String, repo::enforcement::UnusableUser>,
    user_id: &str,
) -> anyhow::Result<RemovalCandidate> {
    if let Some(user) = unusable.get(user_id) {
        return Ok(RemovalCandidate {
            user_id: user_id.to_string(),
            username: user.username.clone(),
            reason: user.reason.clone(),
            confident: false,
        });
    }
    let (username, reason) = match repo::users::find_by_id_opt(&state.db.pool, user_id).await? {
        Some(user) if user.status == "active" => {
            (user.username, rules::REASON_INACTIVE.to_string())
        }
        Some(user) => (user.username, rules::REASON_DISABLED.to_string()),
        None => (user_id.to_string(), rules::REASON_INACTIVE.to_string()),
    };
    Ok(RemovalCandidate {
        user_id: user_id.to_string(),
        username,
        reason,
        confident: false,
    })
}

/// 没有候选元数据时（例如改额度/重置触发）的移除事件信息：
/// 按用户状态与实例状态现算，避免把「额度用尽」写成笼统的「不可用」。
async fn resolve_removal(state: &AppState, user_id: &str) -> anyhow::Result<(String, String)> {
    let Some(user) = repo::users::find_by_id_opt(&state.db.pool, user_id).await? else {
        return Ok((user_id.to_string(), rules::REASON_INACTIVE.to_string()));
    };
    if user.status != "active" {
        return Ok((user.username, rules::REASON_DISABLED.to_string()));
    }

    let now = time::now();
    let views = repo::user_packages::list_views_by_user(&state.db.pool, &user.id).await?;
    let mut reasons: Vec<&'static str> = Vec::new();
    for view in &views {
        let status = view.status_at(now);
        if status != "active" && !reasons.contains(&status) {
            reasons.push(status);
        }
    }
    let reason = if reasons.is_empty() {
        rules::REASON_INACTIVE.to_string()
    } else {
        rules::merge_reasons(reasons)
    };
    Ok((user.username, reason))
}

async fn display_name(state: &AppState, user_id: &str) -> anyhow::Result<String> {
    Ok(repo::users::find_by_id_opt(&state.db.pool, user_id)
        .await?
        .map(|user| user.username)
        .unwrap_or_else(|| user_id.to_string()))
}

/// 原因清洗：恢复方向的原因不应出现在移除事件里。
fn removal_reason(reason: &str) -> String {
    let codes: Vec<&str> = reason
        .split(',')
        .map(str::trim)
        .filter(|code| !code.is_empty() && *code != rules::REASON_RECOVERED)
        .collect();
    let merged = rules::merge_reasons(codes);
    if merged.is_empty() {
        rules::REASON_INACTIVE.to_string()
    } else {
        merged
    }
}

async fn apply_dirty_server(
    state: &AppState,
    server_id: &str,
    candidates: HashMap<String, RemovalCandidate>,
) {
    let server = match repo::servers::find_by_id(&state.db.pool, server_id).await {
        Ok(server) => server,
        Err(error) => {
            if error
                .downcast_ref::<sqlx::Error>()
                .is_some_and(|error| matches!(error, sqlx::Error::RowNotFound))
            {
                tracing::debug!(server_id, "服务器已删除，丢弃断流批次");
            } else {
                tracing::error!(server_id, error = %error, "读取服务器失败，丢弃断流批次");
            }
            return;
        }
    };
    if let Err(error) = apply_server(state, &server, candidates).await {
        tracing::error!(server = %server.name, error = %error, "断流 apply 失败");
    }
}

/// 自动重试达到上限时，给管理员一条可见通知（告警渠道 + 系统审计），
/// 每个退避周期只发一次。
///
/// 复用既有 `user_exhausted` 告警事件（断流待确认也属于用户断流链路），
/// 不新增事件类型 / 设置项，避免需要用户重新勾选才会收到。
async fn notify_apply_retry_exhausted(state: &AppState, server: &Server, attempts: u32) {
    let title = "用户断流自动重试已达上限 / Enforcement apply retries exhausted";
    let body = format!(
        "服务器「{}」的期望态自动重试已达 {} 次上限，已停止自动重发；请检查 Agent / Xray 状态并人工处理 / Automatic apply retries for server \"{}\" reached the limit of {}; automatic retries stopped, check the Agent / Xray and handle it manually",
        server.name, attempts, server.name, attempts
    );
    crate::audit::record_system(
        &state.db.pool,
        "agent.apply_retry_exhausted",
        &server.id,
        serde_json::json!({
            "server_id": server.id,
            "server_name": server.name,
            "attempts": attempts,
            "apply_status": server.apply_status,
            "apply_error": server.apply_error,
        }),
    )
    .await;
    crate::alerts::notify(
        state,
        crate::alerts::AlertKind::UserExhausted,
        &server.id,
        title,
        &body,
    )
    .await;
}

/// 断流对账的重试：找出仍有 `pending` 事件的服务器并强制重发一次期望态。
///
/// `apply_server` 会按快照指纹/版本跳过「期望态没变」的服务器；而一次失败
/// 的 apply 已经推进了版本并保存了快照，所以必须走这里绕过跳过逻辑，给
/// Agent 第二次 `ApplyResult` 的机会。离线服务器不空转 bump：重连补发
/// （`send_current_desired`，同一版本）就会让它重新确认。
///
/// 重发共享 [`FailedApplyRetry`] 退避闸门（与失败 apply 自愈同一份进程内
/// 状态）：首次立即，之后按 [`FAILED_APPLY_RETRY_BACKOFF_SECS`] 递增，最多
/// [`FAILED_APPLY_RETRY_MAX_ATTEMPTS`] 次；事件保持 `pending`，仍由 7 天
/// 保留策略清理。Agent 成功确认或配置版本前进时退避归零。
async fn retry_pending_events(state: &AppState) -> anyhow::Result<usize> {
    let server_ids = repo::enforcement::pending_server_ids(&state.db.pool).await?;
    let mut retried = 0usize;
    for server_id in server_ids {
        let server = match repo::servers::find_by_id(&state.db.pool, &server_id).await {
            Ok(server) => server,
            Err(error)
                if error
                    .downcast_ref::<sqlx::Error>()
                    .is_some_and(|error| matches!(error, sqlx::Error::RowNotFound)) =>
            {
                // 服务器已删除：pending 事件永远不可能被确认，收束为 superseded，
                // 不进入完成日志也不堵住后续重试。
                repo::enforcement::supersede_pending_events(&state.db.pool, &server_id).await?;
                continue;
            }
            Err(error) => {
                tracing::warn!(server_id, error = %error, "读取待确认事件的服务器失败");
                continue;
            }
        };
        if !state.hub.is_connected(&server_id) {
            continue;
        }
        // 与「确定性失败 apply 自愈」共用同一退避闸门：待确认事件重发同样
        // 不能每 5 分钟 / 每次对账无脑 bump 配置版本、重启节点。首次立即重试，
        // 之后 60s → 2m → 5m → 15m → 30m；达到上限后留 pending 等人工 /
        // 新配置版本 / 7 天清理。成功 ApplyResult 会 clear 退避，新版本会因
        // config_version 变化在 gate 内自动重置。
        let attempts_before = match state.failed_apply_retry.gate(
            &server.id,
            server.config_version,
            std::time::Instant::now(),
        ) {
            FailedApplyRetryGate::Retry { attempts } => attempts,
            FailedApplyRetryGate::Wait { retry_after_secs } => {
                tracing::debug!(
                    server = %server.name,
                    retry_after_secs,
                    "断流事件待确认：退避中，本轮跳过重发"
                );
                continue;
            }
            FailedApplyRetryGate::Exhausted => {
                if state.failed_apply_retry.take_exhausted_notice(&server.id) {
                    notify_apply_retry_exhausted(state, &server, FAILED_APPLY_RETRY_MAX_ATTEMPTS)
                        .await;
                }
                tracing::debug!(
                    server = %server.name,
                    "断流事件待确认：自动重发已达上限，等待人工处理或新的配置版本"
                );
                continue;
            }
        };
        match retry_apply_server(state, &server).await {
            Ok(version) => {
                let attempts = state.failed_apply_retry.record_attempt(
                    &server.id,
                    version,
                    attempts_before,
                    std::time::Instant::now(),
                );
                if attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS
                    && state.failed_apply_retry.take_exhausted_notice(&server.id)
                {
                    notify_apply_retry_exhausted(state, &server, attempts).await;
                }
                retried += 1;
            }
            Err(error) => {
                let attempts = state.failed_apply_retry.record_attempt(
                    &server.id,
                    server.config_version,
                    attempts_before,
                    std::time::Instant::now(),
                );
                if attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS
                    && state.failed_apply_retry.take_exhausted_notice(&server.id)
                {
                    notify_apply_retry_exhausted(state, &server, attempts).await;
                }
                tracing::warn!(
                    server = %server.name,
                    error = %error,
                    "断流事件待确认：重试下发期望态失败"
                );
            }
        }
    }
    Ok(retried)
}

/// 不考虑快照是否相同，重新发布一次当前期望态（版本号照常 +1）。
///
/// 返回本次发布的新配置版本（调用方据此推进失败重试退避状态）。
async fn retry_apply_server(state: &AppState, server: &Server) -> anyhow::Result<i64> {
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let _guard = state.lock_server_publish(&server.id).await;
    let desired = desired::render(state, server, &base_url).await?;
    let outcome = desired::publish_locked(state, server, desired).await?;
    tracing::info!(
        server = %server.name,
        version = outcome.version,
        delivered = outcome.delivered,
        "待确认断流事件：已重新下发期望态"
    );
    Ok(outcome.version)
}

/// 失败 apply 自动重试的退避间隔：首次立即重试，之后 60s → 2m → 5m →
/// 15m → 30m；达到 [`FAILED_APPLY_RETRY_MAX_ATTEMPTS`] 后停止自动重试。
pub const FAILED_APPLY_RETRY_BACKOFF_SECS: [u64; 5] = [60, 120, 300, 900, 1800];

/// 失败 apply 自动重试的总尝试上限（含首次立即重试）。
pub const FAILED_APPLY_RETRY_MAX_ATTEMPTS: u32 = 6;

/// 已经做过 `attempts_done` 次自动重试后，到下一次重试前的等待秒数。
///
/// `0` 次（尚未重试）立即重试；之后 `[60, 120, 300, 900, 1800]`；达到
/// [`FAILED_APPLY_RETRY_MAX_ATTEMPTS`] 后返回 `None`（停止自动重试）。
pub fn failed_apply_retry_delay_secs(attempts_done: u32) -> Option<u64> {
    if attempts_done >= FAILED_APPLY_RETRY_MAX_ATTEMPTS {
        return None;
    }
    if attempts_done == 0 {
        return Some(0);
    }
    Some(
        FAILED_APPLY_RETRY_BACKOFF_SECS
            [(attempts_done as usize - 1).min(FAILED_APPLY_RETRY_BACKOFF_SECS.len() - 1)],
    )
}

#[derive(Debug, Clone)]
struct FailedApplyRetryEntry {
    config_version: i64,
    attempts: u32,
    next_attempt_at: std::time::Instant,
    /// 达到次数上限的告警/审计只写一次（每次退避状态重建后重置）。
    exhausted_notified: bool,
}

/// 失败 apply 自愈的进程内退避状态。
///
/// * 只对**确定性失败**（端口占用 / `port_preflight`，见
///   [`crate::write_apply::is_deterministic_apply_error`]）安排重试；
///   健康检查 / xray 校验 / 网络错误等一般失败不自动重发，避免临时检查
///   每 60 秒重启一次。
/// * 确定性失败首次立即重试，之后指数退避；同一服务器达到次数上限后停止
///   自动重试。
/// * Agent 回报成功（`ApplyStatus::Ok`）或发布了新的配置版本（规则 / 手动
///   apply 改变 `config_version`）时重置退避。
/// * 状态只在进程内存里：重启后最多让确定性失败立即再试一次，与登录限流 /
///   告警去抖同一取舍。
#[derive(Clone, Default)]
pub struct FailedApplyRetry {
    entries: Arc<Mutex<HashMap<String, FailedApplyRetryEntry>>>,
}

enum FailedApplyRetryGate {
    Retry { attempts: u32 },
    Wait { retry_after_secs: u64 },
    Exhausted,
}

impl FailedApplyRetry {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, FailedApplyRetryEntry>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Agent 回报成功，或服务器被删除 / 手动重新应用：清掉退避状态。
    pub fn clear(&self, server_id: &str) {
        self.lock().remove(server_id);
    }

    fn gate(
        &self,
        server_id: &str,
        config_version: i64,
        now: std::time::Instant,
    ) -> FailedApplyRetryGate {
        let mut entries = self.lock();
        if entries
            .get(server_id)
            .is_some_and(|entry| entry.config_version != config_version)
        {
            // 规则 / 手动 apply 产生了新的配置版本：退避重新开始。
            entries.remove(server_id);
        }
        let Some(entry) = entries.get(server_id) else {
            return FailedApplyRetryGate::Retry { attempts: 0 };
        };
        if entry.attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS {
            return FailedApplyRetryGate::Exhausted;
        }
        if now < entry.next_attempt_at {
            let remaining = entry.next_attempt_at.saturating_duration_since(now);
            return FailedApplyRetryGate::Wait {
                retry_after_secs: remaining.as_secs().max(1),
            };
        }
        FailedApplyRetryGate::Retry {
            attempts: entry.attempts,
        }
    }

    fn record_attempt(
        &self,
        server_id: &str,
        config_version: i64,
        attempts_before: u32,
        now: std::time::Instant,
    ) -> u32 {
        let attempts = attempts_before.saturating_add(1);
        let next_attempt_at = match failed_apply_retry_delay_secs(attempts) {
            Some(delay_secs) => now + Duration::from_secs(delay_secs),
            None => now,
        };
        self.lock().insert(
            server_id.to_string(),
            FailedApplyRetryEntry {
                config_version,
                attempts,
                next_attempt_at,
                exhausted_notified: false,
            },
        );
        attempts
    }

    /// 达到次数上限后只返回一次 `true`：调用方据此写一条管理员可见的告警 +
    /// 审计，后续每轮对账不再刷屏（直到新的配置版本 / 成功清退避后重新计数）。
    fn take_exhausted_notice(&self, server_id: &str) -> bool {
        let mut entries = self.lock();
        let Some(entry) = entries.get_mut(server_id) else {
            return false;
        };
        if entry.attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS && !entry.exhausted_notified {
            entry.exhausted_notified = true;
            true
        } else {
            false
        }
    }

    /// 测试：把下一条到期的重试提前到现在（测试不真的等 60 秒）。
    #[cfg(test)]
    pub(crate) fn make_due(&self, server_id: &str) {
        if let Some(entry) = self.lock().get_mut(server_id) {
            entry.next_attempt_at = std::time::Instant::now();
        }
    }

    #[cfg(test)]
    pub(crate) fn attempts(&self, server_id: &str) -> u32 {
        self.lock()
            .get(server_id)
            .map(|entry| entry.attempts)
            .unwrap_or(0)
    }
}

/// 失败 apply 的周期自愈：每 60 秒找一次 `apply_status = failed / partial` 的
/// 服务器，对仍在线且「最近一次失败对应的就是当前配置版本」的机器重新下发。
///
/// 只重试**确定性失败**（端口占用 / `port_preflight`）：外部进程退出后没有
/// 事件源能触发重新 apply，会一直失败到管理员手动操作；自动重试并带退避
/// （首次立即，之后 60s → 2m → 5m → 15m → 30m，达到上限停止）既能在冲突
/// 消失后恢复，也不会让健康检查 / xray 校验这类一般失败每分钟重启一次。
/// 成功（`ApplyStatus::Ok`）或新的配置版本会重置退避。
///
/// 只重试 `apply_version == config_version` 的机器：若已有更新的版本正在下发
/// （config_version 已 bump、Agent 还没回报），不要插队重复 bump；离线服务器
/// 不空转（重连补发同一版本会让 Agent 重新应用）。
pub async fn retry_failed_applies_once(state: &AppState) -> anyhow::Result<usize> {
    let servers = repo::servers::list_apply_failures(&state.db.pool).await?;
    let mut retried = 0usize;
    for server in servers {
        if server.apply_version != Some(server.config_version) {
            continue;
        }
        if !state.hub.is_connected(&server.id) {
            continue;
        }
        let error = server.apply_error.as_deref().unwrap_or_default();
        if !crate::write_apply::is_deterministic_apply_error(error) {
            // 健康检查 / 一般失败：不自动重发（没有确定性修复信号）。等配置
            // 变化（下一次 apply）或管理员手动操作。
            tracing::debug!(
                server = %server.name,
                "失败 apply 不是确定性错误，跳过周期自动重试"
            );
            continue;
        }
        let now = std::time::Instant::now();
        let attempts_before =
            match state
                .failed_apply_retry
                .gate(&server.id, server.config_version, now)
            {
                FailedApplyRetryGate::Retry { attempts } => attempts,
                FailedApplyRetryGate::Wait { retry_after_secs } => {
                    tracing::debug!(
                        server = %server.name,
                        retry_after_secs,
                        "失败 apply 退避中，本轮跳过"
                    );
                    continue;
                }
                FailedApplyRetryGate::Exhausted => {
                    if state.failed_apply_retry.take_exhausted_notice(&server.id) {
                        notify_apply_retry_exhausted(
                            state,
                            &server,
                            FAILED_APPLY_RETRY_MAX_ATTEMPTS,
                        )
                        .await;
                    }
                    tracing::debug!(
                        server = %server.name,
                        "失败 apply 自动重试已达上限，等待人工处理或新的配置版本"
                    );
                    continue;
                }
            };
        match retry_apply_server(state, &server).await {
            Ok(version) => {
                let attempts = state.failed_apply_retry.record_attempt(
                    &server.id,
                    version,
                    attempts_before,
                    std::time::Instant::now(),
                );
                retried += 1;
                tracing::info!(
                    server = %server.name,
                    apply_status = ?server.apply_status,
                    attempts,
                    "失败 apply 周期自愈：已重新下发期望态"
                );
                if attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS {
                    tracing::warn!(
                        server = %server.name,
                        attempts,
                        "失败 apply 自动重试达到上限，停止自动重发"
                    );
                    if state.failed_apply_retry.take_exhausted_notice(&server.id) {
                        notify_apply_retry_exhausted(state, &server, attempts).await;
                    }
                }
            }
            Err(error) => {
                let attempts = state.failed_apply_retry.record_attempt(
                    &server.id,
                    server.config_version,
                    attempts_before,
                    std::time::Instant::now(),
                );
                if attempts >= FAILED_APPLY_RETRY_MAX_ATTEMPTS
                    && state.failed_apply_retry.take_exhausted_notice(&server.id)
                {
                    notify_apply_retry_exhausted(state, &server, attempts).await;
                }
                tracing::warn!(
                    server = %server.name,
                    attempts,
                    error = %error,
                    "失败 apply 周期自愈：重新下发失败，按退避再试"
                );
            }
        }
    }
    Ok(retried)
}

/// 对单台服务器执行一次断流 apply。
///
/// 关键点：
/// * **先比对再 bump**：渲染结果与 `desired_snapshots` 完全一致时直接返回，
///   不递增 `config_version`、不广播（对账每 5 分钟跑一次也不会产生版本噪音）；
///   指纹覆盖 xray + forwards（含 DNS pin 的 `resolved_ip`），同时仍比对
///   `suppressed_rules`（owner 资格变化 / 旧快照兼容）；
/// * **复用同一条推送路径**：[`desired::publish`] 与手动 apply、Agent 重连补发
///   共用装配/推送逻辑，避免凭据或入站顺序出现第二套实现；
/// * **事件按真实差集写**：用 apply 前快照里的用户集合与本次渲染结果比较，
///   快照有→本次无写 `removed`，快照无→本次有写 `restored`；
/// * 没有已下发用户集合的旧快照走候选兜底，只写 `removed`，避免误判恢复。
async fn apply_server(
    state: &AppState,
    server: &Server,
    candidates: HashMap<String, RemovalCandidate>,
) -> anyhow::Result<()> {
    // 渲染 + 指纹比对 + 发布在同一把每服务器发布锁里：否则另一条写路径可能
    // 在渲染与发布之间推进版本，导致这里发布一份基于旧库状态的配置。
    let _guard = state.lock_server_publish(&server.id).await;
    let version_before = server.config_version;
    let snapshot = repo::desired::get(&state.db.pool, &server.id).await?;

    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let desired = desired::render(state, server, &base_url).await?;
    let fingerprint = desired.fingerprint();
    if let Some(snapshot) = &snapshot {
        // 旧快照的 suppressed_rules 是 NULL：无法判断上次是否下发过成员规则，
        // 宁可多 apply 一次把它补齐，也不能漏掉剔除/恢复；旧快照的指纹也可能
        // 只有 xray 部分，同样会在下一次渲染比对时被重新下发。
        let suppression_unchanged = snapshot.suppressed_rule_ids().as_deref()
            == Some(desired.suppressed_rule_ids.as_slice());
        if snapshot.fingerprint == fingerprint
            && snapshot.config_version == version_before
            && suppression_unchanged
        {
            tracing::info!(
                server = %server.name,
                config_version = version_before,
                "期望态没有变化，跳过断流 apply"
            );
            return Ok(());
        }
    }

    // 断流/恢复事件由 publish 统一按旧快照与本次 granted/suppressed 差集写入；
    // 这里不再自己补写，避免与手动 apply / 写队列的发布路径重复。
    let outcome =
        desired::publish_with_candidates_locked(state, server, desired, &candidates).await?;

    tracing::info!(
        server = %server.name,
        version = outcome.version,
        version_before,
        delivered = outcome.delivered,
        "断流 apply 完成"
    );
    Ok(())
}

/// 按「apply 前快照 → 本次配置」的真实差集写断流/恢复事件。
///
/// 断流 worker 与「会员资格写路径立即 apply」共用这一段，保证绑卡/续费/
/// 解绑等同步下发也会留下与旧异步去抖相同的 enforcement_events。
///
/// 这里只写 `pending`（带本次 `config_version`），不发送任何成功通知；真正
/// 的 `applied` 状态与告警/Telegram 都由 [`confirm_applied`] 在 Agent 回报
/// `ApplyResult.ok` 后推进。写入后立即检查一次是否已有匹配的成功结果（闭合
/// 「ApplyResult 先到、pending 后写」的竞态）。
pub(crate) async fn record_user_transition(
    state: &AppState,
    server: &Server,
    snapshot: Option<&repo::desired::Snapshot>,
    current: &HashSet<String>,
    candidates: &HashMap<String, RemovalCandidate>,
    config_version: i64,
) -> anyhow::Result<(usize, usize)> {
    let previous: Option<HashSet<String>> = snapshot
        .and_then(repo::desired::Snapshot::granted_user_ids)
        .map(|ids| ids.into_iter().collect());
    let mut removed = 0usize;
    let mut restored = 0usize;
    // 同一用户可能既有节点又有成员转发；按用户去重，避免一次资格变化
    // 为同一台服务器写两条相同的断流/恢复事件。
    let mut removed_users: HashSet<String> = HashSet::new();
    let mut restored_users: HashSet<String> = HashSet::new();
    match previous {
        Some(previous) => {
            // 快照有、本次没有 → 移除。
            for user_id in previous.difference(current) {
                let (username, reason) = match candidates.get(user_id) {
                    Some(candidate) => (
                        candidate.username.clone(),
                        removal_reason(&candidate.reason),
                    ),
                    None => resolve_removal(state, user_id).await?,
                };
                let message = rules::removal_message(&username, &reason, &server.name);
                if let Err(error) = write_pending_event(
                    &state.db.pool,
                    repo::enforcement::NewEvent {
                        kind: "removed",
                        user_id,
                        username: &username,
                        server_id: &server.id,
                        server_name: &server.name,
                        reason: &reason,
                        message: &message,
                    },
                    config_version,
                )
                .await
                {
                    tracing::error!(error = %error, user = %username, "写断流事件失败");
                }
                removed_users.insert(user_id.clone());
                removed += 1;
            }
            // 快照没有、本次有 → 恢复。只有确实发生过未恢复的移除才算恢复；
            // 新会员第一次拿到套餐 / 首次进入配置不是“恢复”，不能写 restored。
            for user_id in current.difference(&previous) {
                if !repo::enforcement::has_active_removal(&state.db.pool, user_id, &server.id)
                    .await?
                {
                    continue;
                }
                let username = match candidates.get(user_id) {
                    Some(candidate) => candidate.username.clone(),
                    None => display_name(state, user_id).await?,
                };
                let message = rules::restore_message(&username, &server.name);
                if let Err(error) = write_pending_event(
                    &state.db.pool,
                    repo::enforcement::NewEvent {
                        kind: "restored",
                        user_id,
                        username: &username,
                        server_id: &server.id,
                        server_name: &server.name,
                        reason: rules::REASON_RECOVERED,
                        message: &message,
                    },
                    config_version,
                )
                .await
                {
                    tracing::error!(error = %error, user = %username, "写恢复事件失败");
                }
                restored_users.insert(user_id.clone());
                restored += 1;
            }
        }
        None => {
            // 旧快照：无法判断「之前到底有没有」，只按候选保守写移除。
            for candidate in candidates.values() {
                if current.contains(&candidate.user_id) {
                    continue;
                }
                if !candidate.confident && snapshot.is_none() {
                    continue;
                }
                let reason = removal_reason(&candidate.reason);
                let message = rules::removal_message(&candidate.username, &reason, &server.name);
                if let Err(error) = write_pending_event(
                    &state.db.pool,
                    repo::enforcement::NewEvent {
                        kind: "removed",
                        user_id: &candidate.user_id,
                        username: &candidate.username,
                        server_id: &server.id,
                        server_name: &server.name,
                        reason: &reason,
                        message: &message,
                    },
                    config_version,
                )
                .await
                {
                    tracing::error!(error = %error, user = %candidate.username, "写断流事件失败");
                }
                removed_users.insert(candidate.user_id.clone());
                removed += 1;
            }
        }
    }

    // 成员自助转发 / 链的 owner 资格变化：只有转发、没有节点的会员不在
    // granted_users 里，此前不会产生任何事件 / 告警 / Telegram 通知。这里用
    // 快照的 suppressed_rules 差集补齐：新增剔除 → removed，解除剔除 →
    // restored；规则键通过 owner_by_rule 还原成 owner 用户。
    if let Some(previous_rules) = snapshot.and_then(repo::desired::Snapshot::suppressed_rule_ids) {
        let suppression = repo::authorization::member_rule_suppression(&state.db.pool).await?;
        let current_rules: HashSet<String> = suppression
            .suppressed_by_server
            .get(&server.id)
            .map(|rules| rules.iter().cloned().collect())
            .unwrap_or_default();
        let previous_rules: HashSet<String> = previous_rules.into_iter().collect();
        for rule_key in current_rules.difference(&previous_rules) {
            let Some(owner) = suppression.owner_by_rule.get(rule_key) else {
                continue;
            };
            if removed_users.contains(owner) {
                continue;
            }
            let (username, reason) = resolve_removal(state, owner).await?;
            let message = rules::removal_message(&username, &reason, &server.name);
            if let Err(error) = write_pending_event(
                &state.db.pool,
                repo::enforcement::NewEvent {
                    kind: "removed",
                    user_id: owner,
                    username: &username,
                    server_id: &server.id,
                    server_name: &server.name,
                    reason: &reason,
                    message: &message,
                },
                config_version,
            )
            .await
            {
                tracing::error!(error = %error, user = %username, "写成员规则断流事件失败");
            }
            removed_users.insert(owner.clone());
            removed += 1;
        }
        for rule_key in previous_rules.difference(&current_rules) {
            let Some(owner) = suppression.owner_by_rule.get(rule_key) else {
                continue;
            };
            if restored_users.contains(owner) {
                continue;
            }
            let username = display_name(state, owner).await?;
            let message = rules::restore_message(&username, &server.name);
            if let Err(error) = write_pending_event(
                &state.db.pool,
                repo::enforcement::NewEvent {
                    kind: "restored",
                    user_id: owner,
                    username: &username,
                    server_id: &server.id,
                    server_name: &server.name,
                    reason: rules::REASON_RECOVERED,
                    message: &message,
                },
                config_version,
            )
            .await
            {
                tracing::error!(error = %error, user = %username, "写成员规则恢复事件失败");
            }
            restored_users.insert(owner.clone());
            restored += 1;
        }
    }

    settle_confirmed_events(state, &server.id).await;
    Ok((removed, restored))
}

/// Agent 确认某版本（或更晚版本）apply 成功后，把 pending 事件落成 applied
/// 并发送告警 / Telegram 通知。返回本次新确认的事件数；重复调用幂等。
pub(crate) async fn confirm_applied(
    state: &AppState,
    server_id: &str,
    version: i64,
) -> anyhow::Result<usize> {
    let events = repo::enforcement::mark_applied_events(&state.db.pool, server_id, version).await?;
    for event in &events {
        if event.kind == "removed" {
            // 用户因额度/到期/禁用被移出配置时发一条告警；失败不影响断流主流程。
            crate::alerts::notify(
                state,
                crate::alerts::AlertKind::UserExhausted,
                &event.user_id,
                "用户断流 / User enforcement",
                &format!(
                    "用户 {} 已从服务器 {} 的配置中移除（{}）/ User {} was removed from {} ({})",
                    event.username,
                    event.server_name,
                    event.reason,
                    event.username,
                    event.server_name,
                    event.reason
                ),
            )
            .await;
        }
        // 面向用户的断流 / 恢复通知：未绑定或未开启时是 no-op，失败只 warn。
        crate::user_telegram::enqueue_enforcement(state, event).await;
        tracing::info!(
            kind = event.kind,
            user = %event.username,
            user_id = event.user_id,
            server = %event.server_name,
            reason = event.reason,
            "{}",
            event.message
        );
    }
    Ok(events.len())
}

/// 补齐竞态窗口：pending 刚写入时，可能已经有一条更早到达的成功 ApplyResult
/// 被落库（并尝试确认时还看不到这些 pending 行）。这里按库里最近的成功版本
/// 再确认一次；`mark_applied_events` 是幂等的，重复调用不会重复通知。
async fn settle_confirmed_events(state: &AppState, server_id: &str) {
    let Ok(server) = repo::servers::find_by_id(&state.db.pool, server_id).await else {
        return;
    };
    if server.apply_status.as_deref() != Some("ok") {
        return;
    }
    let Some(version) = server.apply_version else {
        return;
    };
    if let Err(error) = confirm_applied(state, server_id, version).await {
        tracing::warn!(server_id, error = %error, "确认断流事件失败");
    }
}

async fn write_pending_event(
    pool: &sqlx::SqlitePool,
    input: repo::enforcement::NewEvent<'_>,
    config_version: i64,
) -> anyhow::Result<()> {
    repo::enforcement::insert_pending_event(pool, input, config_version, time::now()).await?;
    Ok(())
}
