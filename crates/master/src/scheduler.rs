//! 后台调度：每日流量重置 + 断流过期对账 + 过期会话清理。
//!
//! 三个任务都用 `tokio::time::interval`，启动后立刻先跑一轮（第一次 tick 立即完成）。
//! 判定与幂等都在领域层/`crate::enforcement` 里，这里只负责触发和记日志，
//! 定时器不参与业务逻辑。

use std::time::Duration;

use pierwave_domain::user_telegram::{self as user_telegram_rules, NotificationKind};
use pierwave_domain::{repo, reset, time};
use serde_json::json;

use crate::enforcement;
use crate::state::AppState;

/// 每小时一轮。`reset_day` 只精确到天，每小时检查一次足够。
const RESET_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 断流对账：每 5 分钟扫一次「有 active 实例但全部不可用」的用户。
///
/// 流量上报能实时发现「刚跑满」，但「到期」没有事件源，只能靠对账兜底；
/// 对账只标记脏，真正的 apply 由去抖 worker 合并执行。
const ENFORCEMENT_RECONCILE_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// 失败 apply 自愈周期：60 秒重试一次 failed / partial 的服务器。
///
/// 写队列的自动重试只有一次，确定性失败（端口占用）还会直接跳过；坏节点
/// 的失败原因消失后靠这轮周期任务重新 render / publish，订阅端随之恢复。
const FAILED_APPLY_RETRY_INTERVAL: Duration = Duration::from_secs(60);

/// 过期会话清理：每小时扫一次库即可，清理量与登录量成正比、单次很轻。
const SESSION_PURGE_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// WAL 被动 checkpoint：每 5 分钟一次。
///
/// `wal_autocheckpoint` 只在写事务累计到阈值时触发；低写入或读者长期占用时，
/// 已提交页可能长期留在 WAL。这里只跑 `PASSIVE`（不阻塞读写、不截断 WAL），
/// 失败或遇到占用只 `warn`，下一轮再试。
pub const WAL_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// 容量保留期清理：每天一轮，启动时先跑一次。
///
/// 具体保留期与分块大小在 [`repo::retention`]；这里只负责触发。启动先跑一轮
/// 是为了让停机很久的实例不必等到第二天才回收旧行；大库升级时首轮会等迁移
/// 0088 的索引就绪（见 `spawn_retention_cleanup` 的 `indexes_ready`）。
const RETENTION_CLEANUP_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// 本轮撞到预算（未清完）时，隔多久续跑下一轮。
///
/// 审计实测 648 块 / 43s；一轮 100 块 / 5s、块间 30ms 让步，约 7–13 轮。
/// 5 秒间隔让清理尽快收尾（约 1–2 分钟），又不会让两个清理轮次背靠背占锁。
const RETENTION_CONTINUE_INTERVAL: Duration = Duration::from_secs(5);

/// 清理报错后的重试间隔：不按 5 秒重试，避免数据库持续故障时刷日志。
const RETENTION_ERROR_RETRY_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 块间让步的环境变量（毫秒，默认 30，允许 0–1000）。
pub const RETENTION_CHUNK_DELAY_ENV: &str = "PIERWAVE_RETENTION_CHUNK_DELAY_MS";
/// 单轮时间预算的环境变量（毫秒，默认 5000，允许 100–600000）。
pub const RETENTION_BUDGET_MS_ENV: &str = "PIERWAVE_RETENTION_BUDGET_MS";
/// 单轮块数预算的环境变量（默认 100，允许 1–100000）。
pub const RETENTION_BUDGET_CHUNKS_ENV: &str = "PIERWAVE_RETENTION_BUDGET_CHUNKS";

/// 服务器采样：1 分钟一笔，公开状态页的可用率依赖它。
const SERVER_SAMPLE_INTERVAL: Duration =
    Duration::from_secs(repo::server_samples::SAMPLE_INTERVAL_SECS as u64);

/// 指标 rollup：每 5 分钟一轮，与 5 分钟桶同步。
///
/// 一轮里依次做 5m 聚合、60m 聚合与保留期清理；周期从领域层常量推导，
/// 避免调度器与桶宽两处写死 300 后悄悄漂移。
const SERVER_METRIC_ROLLUP_INTERVAL: Duration =
    Duration::from_secs(repo::server_metrics::STEP_5M as u64);

/// 转发流量采样：60 秒一轮。
///
/// Agent 心跳默认 15 秒一次，60 秒足够把累计计数器转成稳定的增量；
/// 计数器归零（Agent 重启 / 规则重建）由 `forwards::traffic_delta` 兜底。
/// 周期同时是「首次采样」与时钟回拨时的兜底窗口长度，所以从领域层取同一
/// 个常量，避免两处写死 60 后悄悄漂移。
const FORWARD_TRAFFIC_SAMPLE_INTERVAL: Duration =
    Duration::from_secs(repo::forward_traffic::SAMPLE_PERIOD_SECS as u64);

/// 执行一轮每日重置；有实例被清零时立刻标记所有服务器。
///
/// 先补跑「最近一次已错过」的重置日（主控停机跨过重置日后的兜底），再跑当天
/// 的常规扫描。补跑只处理 `due_day < today`，当天仍由常规路径负责；两条路径
/// 都复用事务内的条件 UPDATE，重复调用不会二次扣减。
///
/// 三重触发之一（另外两个是绑卡、改额度）：用户状态变了就直接走 30s 去抖，
/// 不再等 5 分钟对账。方向（恢复/移除）由 apply 时的快照差集决定。
pub async fn run_reset_round(state: &AppState) -> anyhow::Result<reset::ResetReport> {
    let now = time::now();
    let catch_up = reset::run_reset_catch_up(&state.db.pool, now).await?;
    let regular = reset::run_daily_reset(&state.db.pool, now).await?;
    let report = reset::ResetReport {
        instances: catch_up.instances.saturating_add(regular.instances),
        deducted_bytes: catch_up
            .deducted_bytes
            .saturating_add(regular.deducted_bytes),
    };
    if report.instances > 0 {
        // 标记失败不影响重置本身：5 分钟对账仍是兜底。
        if let Err(error) = enforcement::mark_all_servers_dirty(state).await {
            tracing::error!(error = %error, "每日重置后标记期望态失败");
        }
    }
    Ok(report)
}

/// 续费提醒扫描间隔：每日一轮。
///
/// 阈值判定用「剩余天数 → 7/3/1 桶」，outbox 唯一键保证同一实例同一桶只入队
/// 一次；即使某天主控没运行，下一次扫描仍会落在较大的桶里，不会彻底漏发。
pub const USER_RENEWAL_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// 扫描 7 天内到期的套餐实例，按阈值入队续费提醒；返回新入队条数。
pub async fn run_user_renewal_scan(state: &AppState, now: i64) -> anyhow::Result<usize> {
    let until = now.saturating_add(7 * time::SECONDS_PER_DAY);
    let instances = repo::user_packages::list_expiring(&state.db.pool, now, until).await?;
    let mut enqueued = 0;
    for instance in instances {
        let days = user_telegram_rules::days_left(instance.expires_at, now);
        let Some(threshold) = user_telegram_rules::renewal_threshold(days) else {
            continue;
        };
        let payload = json!({
            "package_name": instance.package_name,
            "days_left": days,
            "expires_on": time::business_date(instance.expires_at),
        });
        if crate::user_telegram::enqueue(
            state,
            &instance.user_id,
            NotificationKind::Renewal,
            user_telegram_rules::renewal_dedupe_key(
                &instance.user_id,
                &instance.instance_id,
                threshold,
            ),
            payload,
        )
        .await
        {
            enqueued += 1;
        }
    }
    if enqueued > 0 {
        tracing::info!(enqueued, "续费提醒已入队");
    }
    Ok(enqueued)
}

/// 订阅泄露周期扫描：每 15 分钟一轮，启动后立刻先跑一轮。
///
/// 以前只在订阅拉取请求里同步评估（最近 24h、每用户 ≤200 行）；用户不再
/// 拉取时不会再有检查。这里独立周期扫「已绑定 Telegram 且开启 leak 偏好」的
/// 用户，评估仍只读最近 24h 拉取记录，warning 沿用同一 `leak:<user>:<date>`
/// 按日去重入队，不会重复通知，也不进入拉取请求路径。
pub const LEAK_ALERT_SCAN_INTERVAL: Duration = Duration::from_secs(15 * 60);
/// 每轮最多扫描多少个候选用户（超出留到下一轮，靠 keyset 游标继续）。
pub const LEAK_ALERT_SCAN_MAX_USERS: usize = 1000;
/// 每批查多少个候选用户 id：分批读库，避免一轮长时间持锁/占内存。
/// 每个用户的拉取行数上限沿用 `subscription_fetches::MAX_PER_USER`（200），
/// 由 `list_since` 兜底，不会因为异常用户把整轮拖慢。
const LEAK_ALERT_SCAN_BATCH: i64 = 100;

/// 一轮订阅泄露扫描的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LeakScanReport {
    /// 实际评估过的候选用户数（无偏好/未绑定者不在候选里，不算）。
    pub users_scanned: usize,
    /// 本轮新入队的泄露预警条数（按日去重后）。
    pub enqueued: usize,
    /// 单个用户评估/入队失败次数（只记 warn，不影响其它用户）。
    pub errors: usize,
}

/// 从 `after_user_id` 之后开始扫一轮订阅泄露；返回 `(报告, 下一轮游标)`。
///
/// 游标为 `None` 表示候选已扫完（下一轮从头开始）；否则下一轮从这里继续，
/// 这样超过 [`LEAK_ALERT_SCAN_MAX_USERS`] 的用户也会最终被扫到。
///
/// `now` 是一轮内固定的评估时刻：本轮所有用户的 `leak:<user>:<business_date>`
/// 去重键都用它的 UTC+8 业务日期，不会一轮中途换日期。跨零点后的下一轮由
/// 调用方传入新的 `now`，业务日期随之推进；游标只是按 user_id 的 keyset
/// 位置、与日期无关，只前进不回头，扫到末尾回到 `None` 后再完整覆盖新一天。
pub async fn run_leak_alert_scan_from(
    state: &AppState,
    now: i64,
    after_user_id: Option<&str>,
) -> anyhow::Result<(LeakScanReport, Option<String>)> {
    let mut report = LeakScanReport::default();
    let mut cursor = after_user_id.map(str::to_string);
    let mut exhausted = false;

    while report.users_scanned < LEAK_ALERT_SCAN_MAX_USERS {
        let remaining = LEAK_ALERT_SCAN_MAX_USERS - report.users_scanned;
        let batch_limit = remaining.min(LEAK_ALERT_SCAN_BATCH as usize) as i64;
        let batch = repo::user_telegram::list_leak_scan_candidates(
            &state.db.pool,
            cursor.as_deref(),
            batch_limit,
        )
        .await?;
        if batch.is_empty() {
            exhausted = true;
            break;
        }
        let batch_len = batch.len();
        for user_id in batch {
            report.users_scanned += 1;
            match crate::routes::me::evaluate_and_enqueue_leak_alert(state, &user_id, now).await {
                Ok(true) => report.enqueued += 1,
                Ok(false) => {}
                Err(error) => {
                    report.errors += 1;
                    tracing::warn!(
                        user = %user_id,
                        error = %error,
                        "订阅泄露周期扫描失败（已忽略）"
                    );
                }
            }
            cursor = Some(user_id);
        }
        if batch_len < batch_limit as usize {
            exhausted = true;
            break;
        }
    }

    let next = if exhausted || report.users_scanned < LEAK_ALERT_SCAN_MAX_USERS {
        None
    } else {
        tracing::warn!(
            scanned = report.users_scanned,
            "订阅泄露扫描达到单轮用户上限，下一轮从游标继续"
        );
        cursor
    };
    if report.enqueued > 0 {
        tracing::info!(
            scanned = report.users_scanned,
            enqueued = report.enqueued,
            errors = report.errors,
            "订阅泄露周期扫描已入队预警"
        );
    } else if report.users_scanned > 0 {
        tracing::debug!(
            scanned = report.users_scanned,
            errors = report.errors,
            "订阅泄露周期扫描完成"
        );
    }
    Ok((report, next))
}

/// 从候选开头扫一轮（测试直接调用；调度器用带游标的版本）。
#[cfg(test)]
pub(crate) async fn run_leak_alert_scan(
    state: &AppState,
    now: i64,
) -> anyhow::Result<LeakScanReport> {
    Ok(run_leak_alert_scan_from(state, now, None).await?.0)
}

/// 启动订阅泄露周期扫描；启动后立刻先跑一轮。
pub fn spawn_leak_alert_scan(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut cursor: Option<String> = None;
        let mut ticker = tokio::time::interval(LEAK_ALERT_SCAN_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_leak_alert_scan_from(&state, time::now(), cursor.as_deref()).await {
                Ok((_, next)) => cursor = next,
                Err(error) => {
                    cursor = None;
                    tracing::error!(error = %error, "订阅泄露周期扫描失败");
                }
            }
        }
    })
}

/// 启动每日续费扫描；启动后立刻先跑一轮。
pub fn spawn_user_renewal(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(USER_RENEWAL_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_user_renewal_scan(&state, time::now()).await {
                tracing::error!(error = %error, "续费提醒扫描失败");
            }
        }
    })
}

/// 升级超时巡检间隔：一分钟一次足够，不影响正常升级。
const UPGRADE_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
/// 超过这个时间仍未确认的升级判失败（心跳默认 1 分钟一次，15 分钟足够完成一次升级 + 稳定窗口）。
const UPGRADE_TIMEOUT_SECS: i64 = 900;
/// 已确认（进入稳定窗口）后额外宽限的时间：稳定窗口 60s 之后再多给几个
/// 心跳周期，避免刚写入 `confirmed_at` 的记录被旧的 `created_at` 误判超时。
const UPGRADE_CONFIRMED_GRACE_SECS: i64 = 240;

/// 把卡住的 pending 升级标成失败并清空目标版本。
pub async fn run_upgrade_sweep(state: &AppState) -> anyhow::Result<Vec<String>> {
    let expired = pierwave_domain::repo::agent_upgrades::expire_stale(
        &state.db.pool,
        pierwave_domain::time::now(),
        UPGRADE_TIMEOUT_SECS,
        crate::routes::agent::UPGRADE_STABLE_SECS + UPGRADE_CONFIRMED_GRACE_SECS,
        "升级超时：Agent 在预期时间内没有上报新版本，已视为失败（本地看门狗会自动回滚）",
    )
    .await?;
    for server_id in &expired {
        let server = match repo::servers::find_by_id(&state.db.pool, server_id).await {
            Ok(server) => server,
            Err(error)
                if error
                    .downcast_ref::<sqlx::Error>()
                    .is_some_and(|error| matches!(error, sqlx::Error::RowNotFound)) =>
            {
                tracing::debug!(server_id, "升级超时的服务器已删除，跳过告警与重发");
                continue;
            }
            Err(error) => {
                tracing::warn!(server_id, error = %error, "读取升级超时服务器失败，跳过告警与重发");
                continue;
            }
        };
        tracing::warn!(
            server = %server.name,
            server_id,
            "Agent 升级超时，已标记失败并清空目标版本"
        );
        // 告警是旁路；同一台机器短时间内重复超时由 alerts 的冷却窗口兜底。
        // 告警正文使用服务器名（target 仍保留 server_id 作为去重键/告警目标）。
        crate::alerts::notify(
            state,
            crate::alerts::AlertKind::UpgradeFailed,
            &server.id,
            "Agent 升级失败 / Agent upgrade failed",
            &format!(
                "服务器「{}」的 Agent 升级超时，已标记失败 / Agent upgrade on server \"{}\" timed out and was marked failed",
                server.name, server.name
            ),
        )
        .await;
        // 期间若又发起了新的升级，当前期望态里应保留新目标，交给新升级路径下发。
        if server.agent_target_version.is_some() {
            continue;
        }
        // 只清 DB 目标不够：Agent 内存里仍是带旧 `agent_upgrade` plan 的
        // 期望态，会每 5 分钟重试下载。按当前库重新下发一份（target 已是
        // None）让它 `observe_desired(None)` 停止重试；不 bump 版本、不改快照。
        match crate::routes::desired::republish_current(state, &server).await {
            Ok(delivered) => {
                tracing::info!(server_id, delivered, "已重新下发不含升级计划的当前期望态")
            }
            Err(error) => tracing::warn!(
                server_id,
                error = %error,
                "重新下发升级超时后的期望态失败（等重连补发）"
            ),
        }
    }
    Ok(expired)
}

/// 启动升级超时巡检。
pub fn spawn_upgrade_sweep(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(UPGRADE_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_upgrade_sweep(&state).await {
                tracing::error!(error = %error, "升级超时巡检失败");
            }
        }
    })
}

/// 心跳超时巡检间隔：60 秒。
///
/// 阈值默认 90 秒（3 个 15 秒心跳周期），60 秒一轮意味着最坏晚 60 秒发现。
const HEARTBEAT_WATCHDOG_INTERVAL: Duration = Duration::from_secs(60);

/// 心跳超时默认阈值（秒）：按 30 秒心跳的 3 个周期取整；当前 Agent 心跳
/// 15 秒一次，90 秒给足 6 个周期的余量。
pub const DEFAULT_HEARTBEAT_TIMEOUT_SECS: i64 = 90;

/// 覆盖心跳超时阈值的环境变量（正整数秒）。
pub const HEARTBEAT_TIMEOUT_ENV: &str = "PIERWAVE_HEARTBEAT_TIMEOUT_SECS";

/// 解析阈值：缺省/非数字/非正数一律回落到默认值，避免 0 秒把所有在线服务器秒杀。
fn parse_heartbeat_timeout(raw: Option<&str>) -> i64 {
    raw.and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|secs| *secs > 0)
        .unwrap_or(DEFAULT_HEARTBEAT_TIMEOUT_SECS)
}

/// 当前生效的心跳超时阈值；每次巡检重新读环境变量（改 env 重启即生效）。
fn heartbeat_timeout_secs() -> i64 {
    parse_heartbeat_timeout(std::env::var(HEARTBEAT_TIMEOUT_ENV).ok().as_deref())
}

/// 执行一轮心跳超时巡检，返回本轮被标成离线的服务器 id。
///
/// 判定与幂等都在 [`repo::servers::mark_timed_out`] 里：只动 `online` 且有
/// `last_seen_at` 的行，所以已离线的不重复告警、从未连过的不会被误判。
/// 本函数只负责触发与发 `server_offline`（走现有渠道与冷却）。
pub async fn run_heartbeat_watchdog(
    state: &AppState,
    now: i64,
    timeout_secs: i64,
) -> anyhow::Result<Vec<String>> {
    let timeout = timeout_secs.max(1);
    let cutoff = now.saturating_sub(timeout);
    let timed_out = repo::servers::mark_timed_out(&state.db.pool, cutoff).await?;
    if !timed_out.is_empty() {
        // 成员服务器离线会改变链的 blocked / degraded 状态。
        state.chain_health.invalidate();
    }
    for server in &timed_out {
        tracing::warn!(
            server = %server.name,
            timeout_secs = timeout,
            "心跳超时，已标记服务器离线"
        );
        // 告警是旁路：notify 内部吞掉所有错误，且投递在独立任务里。
        crate::alerts::notify(
            state,
            crate::alerts::AlertKind::ServerOffline,
            &server.id,
            "服务器心跳超时 / Server heartbeat timed out",
            &format!(
                "服务器 {} 超过 {timeout} 秒没有心跳，已标记离线 / Server {} has not sent a heartbeat for more than {timeout} seconds and was marked offline",
                server.name, server.name
            ),
        )
        .await;
    }
    Ok(timed_out.into_iter().map(|server| server.id).collect())
}

/// 启动心跳超时巡检。
///
/// 第一次 tick 不执行：主控刚启动时，Agent 还没来得及重连，`last_seen_at`
/// 可能停留在停机前的时间；等一轮（60 秒）再扫，避免每次重启都误报一轮离线。
pub fn spawn_heartbeat_watchdog(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(HEARTBEAT_WATCHDOG_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let timeout = heartbeat_timeout_secs();
            match run_heartbeat_watchdog(&state, time::now(), timeout).await {
                Ok(servers) if !servers.is_empty() => tracing::warn!(
                    servers = servers.len(),
                    timeout_secs = timeout,
                    "心跳超时巡检完成，已标记离线"
                ),
                Ok(_) => tracing::debug!("心跳超时巡检：没有超时服务器"),
                Err(error) => tracing::error!(error = %error, "心跳超时巡检失败"),
            }
        }
    })
}

/// 批量升级 runner 间隔：10 秒足够让状态同步看起来是实时的，也不会太吵。
const UPGRADE_BATCH_INTERVAL: Duration = Duration::from_secs(10);
/// 遇错即停时给剩余 queued 的说明。
const SKIPPED_ERROR: &str = "同批次已有失败，剩余任务已跳过（stop_on_failure = true）";

/// 一轮批量升级的总览，方便日志与测试断言。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct BatchRoundReport {
    /// 本轮扫描到的、还有 queued/running item 的批次数。
    pub batches: usize,
    /// 从 `agent_upgrades` 同步成终态的 item 数。
    pub synced: usize,
    /// 本轮新触发的升级数。
    pub triggered: usize,
    /// 收敛为终态的批次数。
    pub finalized: usize,
}

/// 批量升级 runner 的一轮：只通过读写数据库协调，不重写升级逻辑。
///
/// 五步（对应 PLAN）：
/// 1. 读取设置里的并发数并夹在 1..=5；
/// 2. 把 running item 与 `agent_upgrades.status` 同步；
/// 3. `stop_on_failure` 时把剩余 queued 标 skipped、批次 failed；
/// 4. 未到并发上限就按顺序触发 queued（复用单台触发函数）；
/// 5. 全部终态时收敛批次状态。
pub async fn run_batch_round(state: &AppState) -> anyhow::Result<BatchRoundReport> {
    let settings = state.settings.get_or_load(&state.db).await;
    let concurrency = settings.agent_upgrade_concurrency.clamp(
        crate::routes::settings::MIN_AGENT_UPGRADE_CONCURRENCY,
        crate::routes::settings::MAX_AGENT_UPGRADE_CONCURRENCY,
    );

    let batches = repo::upgrade_batches::active(&state.db.pool).await?;
    let mut report = BatchRoundReport {
        batches: batches.len(),
        ..Default::default()
    };
    for batch in batches {
        process_batch(state, &batch, concurrency, &mut report).await?;
    }
    Ok(report)
}

async fn process_batch(
    state: &AppState,
    batch: &pierwave_domain::models::AgentUpgradeBatch,
    concurrency: i64,
    report: &mut BatchRoundReport,
) -> anyhow::Result<()> {
    // 步骤 2：running item 以 `agent_upgrades.status` 为准。
    let items = repo::upgrade_batches::items(&state.db.pool, &batch.id).await?;
    for item in items.iter().filter(|item| item.status == "running") {
        let upgrade = match item.upgrade_id.as_deref() {
            Some(id) => repo::agent_upgrades::find_by_id(&state.db.pool, id).await?,
            None => {
                // 进程可能死在「创建升级记录」和「回填 upgrade_id」之间。
                // 只认同一目标版本的记录，避免把批次之前的历史升级误认成自己的。
                let recovered = repo::agent_upgrades::latest(&state.db.pool, &item.server_id)
                    .await?
                    .filter(|upgrade| upgrade.to_version == batch.to_version);
                if let Some(upgrade) = &recovered {
                    repo::upgrade_batches::set_item_upgrade(
                        &state.db.pool,
                        &batch.id,
                        &item.server_id,
                        &upgrade.id,
                    )
                    .await?;
                }
                recovered
            }
        };
        let (status, error) = match upgrade {
            None => ("failed", "升级记录不存在或已被清理".to_string()),
            Some(upgrade) => match upgrade.status.as_str() {
                "succeeded" => ("succeeded", String::new()),
                "failed" => (
                    "failed",
                    if upgrade.error.is_empty() {
                        "升级失败".to_string()
                    } else {
                        upgrade.error
                    },
                ),
                // 管理员取消 / 关闭自升级会把 pending 标成 cancelled；批量条目
                // 必须跟着终态，否则 runner 会永远等一个不会再前进的升级。
                "cancelled" => (
                    "cancelled",
                    if upgrade.error.is_empty() {
                        "升级已取消".to_string()
                    } else {
                        upgrade.error
                    },
                ),
                // pending：Agent 还在下载/重启，保持 running 等下一轮。
                _ => continue,
            },
        };
        repo::upgrade_batches::mark_item(
            &state.db.pool,
            &batch.id,
            &item.server_id,
            status,
            &error,
        )
        .await?;
        report.synced += 1;
    }

    // 步骤 3：只要出现过 failed，遇错即停就把剩余 queued 全部跳过。
    let mut items = repo::upgrade_batches::items(&state.db.pool, &batch.id).await?;
    if batch.stop_on_failure && items.iter().any(|item| item.status == "failed") {
        repo::upgrade_batches::skip_queued(&state.db.pool, &batch.id, SKIPPED_ERROR).await?;
        if batch.status == "running" {
            repo::upgrade_batches::mark(&state.db.pool, &batch.id, "failed").await?;
            report.finalized += 1;
        }
        items = repo::upgrade_batches::items(&state.db.pool, &batch.id).await?;
    }

    // 步骤 5（提前收敛）：所有 item 都已终态，不再触发。
    if items.iter().all(|item| is_terminal(&item.status)) {
        let status = final_batch_status(&items);
        if batch.status != status {
            repo::upgrade_batches::mark(&state.db.pool, &batch.id, status).await?;
            report.finalized += 1;
        }
        return Ok(());
    }

    // 取消或遇错即停后批次可能已是终态；不再触发新升级，但仍保留在 active()
    // 里继续同步 running item，直到它们自然收敛。
    if batch.status != "running" {
        return Ok(());
    }

    // 步骤 4：按 item 插入顺序（即请求里的 server_ids 顺序）触发。
    let running = items.iter().filter(|item| item.status == "running").count() as i64;
    let slots = (concurrency - running).max(0);
    if slots == 0 {
        return Ok(());
    }
    let queued: Vec<pierwave_domain::models::AgentUpgradeBatchItemView> = items
        .into_iter()
        .filter(|item| item.status == "queued")
        .take(slots as usize)
        .collect();

    let mut saw_failure = false;
    for item in &queued {
        match crate::routes::servers::trigger_single_upgrade(
            state,
            &item.server_id,
            &batch.to_version,
        )
        .await
        {
            Ok(upgrade) => {
                repo::upgrade_batches::start_item(
                    &state.db.pool,
                    &batch.id,
                    &item.server_id,
                    &upgrade.id,
                )
                .await?;
                report.triggered += 1;
            }
            // 已是目标版本 / 尚未上报 Agent 版本（离线）：这台不适用升级，
            // 按 skipped 处理，不能算失败去触发 stop_on_error 中止整批。
            Err(error) if is_skippable_batch_error(&error, item) => {
                repo::upgrade_batches::mark_item(
                    &state.db.pool,
                    &batch.id,
                    &item.server_id,
                    "skipped",
                    &error.to_string(),
                )
                .await?;
                report.synced += 1;
            }
            Err(error) => {
                repo::upgrade_batches::mark_item(
                    &state.db.pool,
                    &batch.id,
                    &item.server_id,
                    "failed",
                    &error.to_string(),
                )
                .await?;
                report.synced += 1;
                saw_failure = true;
                if batch.stop_on_failure {
                    break;
                }
            }
        }
    }

    // 触发阶段产生的失败同样要落到「剩余 skipped / 批次 failed」。
    if saw_failure && batch.stop_on_failure {
        repo::upgrade_batches::skip_queued(&state.db.pool, &batch.id, SKIPPED_ERROR).await?;
        repo::upgrade_batches::mark(&state.db.pool, &batch.id, "failed").await?;
        report.finalized += 1;
    }

    let items = repo::upgrade_batches::items(&state.db.pool, &batch.id).await?;
    if items.iter().all(|item| is_terminal(&item.status)) {
        let status = final_batch_status(&items);
        repo::upgrade_batches::mark(&state.db.pool, &batch.id, status).await?;
        report.finalized += 1;
    }
    Ok(())
}

/// 批量升级里属于「这台不用升 / 现在没法判断版本」的错误：按 skipped 处理，
/// 不计入 stop_on_failure 的失败集合，也不中止剩余服务器。
///
/// `agent.upgrade.not_newer` 同时覆盖「已经是目标版本」与「目标是降级」：
/// 只有两者版本相等时才按 skipped；目标比当前旧仍然算真正的失败（e2e 用
/// 降级目标验证遇错即停）。
fn is_skippable_batch_error(
    error: &crate::error::AppError,
    item: &pierwave_domain::models::AgentUpgradeBatchItemView,
) -> bool {
    match error {
        // 从未上报过版本字段（NULL）的全新服务器不算「离线可跳过」：它还没
        // 配对成功，批次的真正失败需要管理员看到（e2e 的降级/未上线用例依赖）。
        // 已上报过版本字段（含空串）的离线服务器按 skipped 处理。
        crate::error::AppError::Coded { code, .. } if *code == "agent.upgrade.current_unknown" => {
            item.agent_version.is_some()
        }
        crate::error::AppError::Coded {
            code,
            params: Some(params),
            ..
        } if *code == "agent.upgrade.not_newer" => {
            let current = params
                .get("current")
                .and_then(serde_json::Value::as_str)
                .and_then(pierwave_domain::updates::normalize_version);
            let target = params
                .get("target")
                .and_then(serde_json::Value::as_str)
                .and_then(pierwave_domain::updates::normalize_version);
            matches!((current, target), (Some(current), Some(target)) if current == target)
        }
        _ => false,
    }
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "skipped" | "cancelled")
}

/// 有失败就是 failed；用户取消过、但全部跑完的批次是 cancelled；否则 succeeded。
///
/// 空 items（未开始的服务器都被删除，级联清掉了条目）按 cancelled 处理：
/// 没有任何一台服务器被升级，不能谎报 succeeded。
fn final_batch_status(
    items: &[pierwave_domain::models::AgentUpgradeBatchItemView],
) -> &'static str {
    if items.is_empty() {
        return "cancelled";
    }
    if items.iter().any(|item| item.status == "failed") {
        "failed"
    } else if items.iter().any(|item| item.status == "cancelled") {
        "cancelled"
    } else {
        "succeeded"
    }
}

/// 启动批量升级 runner。
pub fn spawn_upgrade_batch_runner(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(UPGRADE_BATCH_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_batch_round(&state).await {
                Ok(report) if report.triggered > 0 || report.finalized > 0 => {
                    tracing::info!(
                        batches = report.batches,
                        triggered = report.triggered,
                        synced = report.synced,
                        finalized = report.finalized,
                        "批量升级 runner 已推进"
                    );
                }
                Ok(_) => tracing::debug!("批量升级 runner：没有需要推进的批次"),
                Err(error) => tracing::error!(error = %error, "批量升级 runner 失败"),
            }
        }
    })
}

/// 执行一轮服务器采样：把 `servers` 当前状态抄进 `server_samples`，并清理 7 天前的行。
///
/// 离线服务器也会写 `online = 0`；否则离线时段不进入可用率的分母。
pub async fn run_sample_round(
    state: &AppState,
) -> anyhow::Result<repo::server_samples::SampleRound> {
    let report = repo::server_samples::record_round(&state.db.pool, repo::now()).await?;
    if report.recorded > 0 || report.pruned > 0 {
        tracing::debug!(
            recorded = report.recorded,
            pruned = report.pruned,
            "服务器采样完成"
        );
    }
    Ok(report)
}

/// 启动服务器采样任务；第一次 tick 立即执行，启动时先落一笔。
pub fn spawn_server_samples(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(SERVER_SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_sample_round(&state).await {
                tracing::error!(error = %error, "服务器采样失败");
            }
        }
    })
}

/// 异常检测：每 1 分钟一轮。
pub const SERVER_ANOMALY_INTERVAL: Duration = Duration::from_secs(60);

/// 启动后先等半个采样周期，让采样任务先把当前整分钟的行写好。
const SERVER_ANOMALY_OFFSET: Duration = Duration::from_secs(30);

/// 同服务器 + 同类异常告警的冷却窗口。
///
/// 与 `alert_cooldown_secs`（投递层去抖）独立：即使管理员把投递冷却调成 0，
/// 异常检测本身仍然 30 分钟只提醒一次，避免持续高负载时每分钟刷屏。
pub const SERVER_ANOMALY_COOLDOWN: Duration = Duration::from_secs(30 * 60);

/// 一轮异常检测的结果，便于日志与测试断言。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AnomalyRound {
    /// 本轮检查的在线服务器数。
    pub checked: usize,
    /// 命中并通过 30 分钟冷却的告警数（是否真的投递由 `notify` 决定）。
    pub triggered: usize,
}

/// 执行一轮服务器异常检测：只查 `status = 'online'` 的服务器。
///
/// 两条规则（阈值与窗口在 `pierwave_domain::server_anomaly`）：
/// * 持续高 CPU：最近 10 个**在线**采样全部非 NULL 且 >= 90%；
/// * 连接暴涨：最近 3 个**在线**采样 >= max(50, 前 30 分钟基线 × 3)；
///   基线窗口锚定这 3 个样本自身的 `ts`，与墙钟检测时刻无相位关系。
///
/// `now` 是本轮检测的墙钟时间；它**不**参与连接基线对齐（基线用样本时间戳，
/// 避免检测晚 1–2 分钟时把尖峰算进分母），保留参数是为了显式表达检测相位，
/// 调度器与测试都按真实时间传入。
///
/// 单台服务器的查询失败只 `warn` 并继续下一台/下一条规则：异常检测是旁路，
/// 不能因为它读采样失败就影响其它服务器或其它后台任务。告警走
/// [`crate::alerts::notify`]，同一服务器同类事件 `SERVER_ANOMALY_COOLDOWN`
/// 内只提醒一次。
pub async fn run_server_anomaly_round(state: &AppState, _now: i64) -> anyhow::Result<AnomalyRound> {
    use pierwave_domain::server_anomaly as rules;

    let servers = repo::servers::list_online(&state.db.pool).await?;
    let mut report = AnomalyRound {
        checked: servers.len(),
        triggered: 0,
    };

    for server in &servers {
        let cpu = repo::server_samples::recent_cpu(
            &state.db.pool,
            &server.id,
            rules::CPU_WINDOW_SAMPLES as i64,
        )
        .await;
        match cpu {
            Ok(samples) => {
                if let Some(hit) = rules::cpu_sustained(&samples) {
                    let body = format!(
                        "服务器 {} 的 CPU 已连续 {} 分钟不低于 {:.0}%：当前 {:.1}%，平均 {:.1}% / \
                         Server {} CPU has stayed at or above {:.0}% for {} minutes: \
                         current {:.1}%, average {:.1}%",
                        server.name,
                        hit.minutes,
                        rules::CPU_THRESHOLD_PERCENT,
                        hit.current,
                        hit.average,
                        server.name,
                        rules::CPU_THRESHOLD_PERCENT,
                        hit.minutes,
                        hit.current,
                        hit.average,
                    );
                    if notification_due(state, crate::alerts::AlertKind::CpuSustained, &server.id) {
                        crate::alerts::notify(
                            state,
                            crate::alerts::AlertKind::CpuSustained,
                            &server.id,
                            "CPU 持续过高 / Sustained high CPU",
                            &body,
                        )
                        .await;
                        report.triggered += 1;
                    }
                }
            }
            Err(error) => tracing::warn!(
                server_id = %server.id,
                error = %error,
                "CPU 异常检测读取采样失败"
            ),
        }

        let conns = match repo::server_samples::recent_conn(
            &state.db.pool,
            &server.id,
            rules::CONN_WINDOW_SAMPLES as i64,
        )
        .await
        {
            Ok(conns) => conns,
            Err(error) => {
                tracing::warn!(
                    server_id = %server.id,
                    error = %error,
                    "连接异常检测读取采样失败"
                );
                continue;
            }
        };
        // 基线锚定这 3 个样本里最老一条的 ts，而不是本轮检测的墙钟 now：
        // 检测比采样晚 1–2 分钟时，墙钟窗口会把尖峰算进分母。
        let baseline = match rules::conn_baseline_window(&conns) {
            Some((since, until)) => {
                match repo::server_samples::conn_baseline(&state.db.pool, &server.id, since, until)
                    .await
                {
                    Ok(baseline) => baseline,
                    Err(error) => {
                        tracing::warn!(
                            server_id = %server.id,
                            error = %error,
                            "连接异常检测读取基线失败"
                        );
                        continue;
                    }
                }
            }
            None => None,
        };
        if let Some(hit) = rules::conn_spike(&conns, baseline) {
            let body = format!(
                "服务器 {} 连接数暴涨：当前 {} 个，前 {} 分钟基线 {:.1} 个，约 {:.1} 倍 / \
                 Server {} connection spike: current {}, {} minute baseline {:.1}, about {:.1}x",
                server.name,
                hit.current,
                rules::CONN_BASELINE_SECS / 60,
                hit.baseline,
                hit.multiple,
                server.name,
                hit.current,
                rules::CONN_BASELINE_SECS / 60,
                hit.baseline,
                hit.multiple,
            );
            if notification_due(state, crate::alerts::AlertKind::ConnSpike, &server.id) {
                crate::alerts::notify(
                    state,
                    crate::alerts::AlertKind::ConnSpike,
                    &server.id,
                    "连接数暴涨 / Connection spike",
                    &body,
                )
                .await;
                report.triggered += 1;
            }
        }
    }

    Ok(report)
}

/// 检查并占用「同服务器 + 同类异常」的 30 分钟冷却。
fn notification_due(state: &AppState, kind: crate::alerts::AlertKind, server_id: &str) -> bool {
    state
        .alerts
        .allow_detection(kind, server_id, SERVER_ANOMALY_COOLDOWN)
}

/// 启动异常检测任务；与 1 分钟采样错开半个周期，避免读到刚写入的行。
pub fn spawn_server_anomaly(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(SERVER_ANOMALY_OFFSET).await;
        let mut ticker = tokio::time::interval(SERVER_ANOMALY_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_server_anomaly_round(&state, repo::now()).await {
                Ok(report) if report.triggered > 0 => tracing::info!(
                    checked = report.checked,
                    triggered = report.triggered,
                    "服务器异常检测已发出告警"
                ),
                Ok(_) => tracing::debug!("服务器异常检测：本轮没有命中"),
                // 检测失败只 warn：异常检测是旁路，不能影响其它后台任务。
                Err(error) => tracing::warn!(error = %error, "服务器异常检测失败"),
            }
        }
    })
}

/// 执行一轮指标 rollup：1 分钟采样 → 5 分钟行 → 60 分钟行，并清理过期行。
///
/// 聚合口径、幂等 upsert、保留期与并发事务都在
/// [`repo::server_metrics::rollup_round`] 里；调度器只负责触发与记日志。
pub async fn run_metric_rollup_round(
    state: &AppState,
) -> anyhow::Result<repo::server_metrics::MetricRollupRound> {
    let report = repo::server_metrics::rollup_round(&state.db.pool, repo::now()).await?;
    if report.upserted_5m > 0
        || report.upserted_60m > 0
        || report.pruned_5m > 0
        || report.pruned_60m > 0
    {
        tracing::debug!(
            upserted_5m = report.upserted_5m,
            upserted_60m = report.upserted_60m,
            pruned_5m = report.pruned_5m,
            pruned_60m = report.pruned_60m,
            chunks = report.chunks,
            prune_transactions = report.prune_transactions,
            "服务器指标 rollup 完成"
        );
    }
    Ok(report)
}

/// 启动指标 rollup 任务；第一次 tick 立即执行，启动时先补一轮历史。
pub fn spawn_server_metric_rollups(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(SERVER_METRIC_ROLLUP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_metric_rollup_round(&state).await {
                tracing::error!(error = %error, "服务器指标 rollup 失败");
            }
        }
    })
}

/// 执行一轮转发流量采样：把 Agent 心跳的累计计数器差值计入日表与用户套餐。
///
/// 同一轮里 [`repo::forward_traffic::run_round`] 也会处理**转发链入口**：
/// 链在 Agent 侧是合成 forward 规则，归属链而不是 `forwards` 行。这里只负责
/// 触发与日志；差值/重置/并发规则全在领域层，调度器不参与业务判断。
pub async fn run_forward_traffic_round(
    state: &AppState,
) -> anyhow::Result<repo::forward_traffic::SampleReport> {
    let report = repo::forward_traffic::run_round(&state.db.pool, time::now()).await?;
    if !report.exhausted_users.is_empty() {
        // 采样层已精确找出「本轮从可用变为不可用」的 owner；立即标脏走既有
        // 去抖 worker，不再等 5 分钟双向对账才断流。
        if let Err(error) =
            enforcement::mark_forward_quota_exhausted(state, &report.exhausted_users).await
        {
            tracing::error!(
                error = %error,
                users = report.exhausted_users.len(),
                "转发流量用尽后标记服务器期望态失败（下一轮采样 / 5 分钟对账仍会兜底）"
            );
        }
    }
    if report.bytes > 0
        || report.weighted > 0
        || report.chain_bytes > 0
        || report.chain_weighted > 0
        || !report.exhausted_users.is_empty()
    {
        tracing::info!(
            rules = report.rules,
            bytes = report.bytes,
            weighted = report.weighted,
            failed = report.failed,
            chain_entries = report.chain_entries,
            chain_bytes = report.chain_bytes,
            chain_weighted = report.chain_weighted,
            chain_failed = report.chain_failed,
            exhausted_users = report.exhausted_users.len(),
            "转发流量采样完成（含链入口）"
        );
    } else {
        tracing::debug!(
            rules = report.rules,
            failed = report.failed,
            chain_entries = report.chain_entries,
            chain_failed = report.chain_failed,
            "转发流量采样：本轮没有新增流量"
        );
    }
    Ok(report)
}

/// 启动转发流量采样任务；第一次 tick 立即执行。
pub fn spawn_forward_traffic_sampler(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(FORWARD_TRAFFIC_SAMPLE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_forward_traffic_round(&state).await {
                // 采样失败只记日志：不阻塞心跳、不影响断流/重置等其它任务。
                tracing::error!(error = %error, "转发流量采样失败");
            }
        }
    })
}

/// 异地备份巡检间隔：60 秒读一次设置，到点才真正生成并上传。
///
/// 用固定 tick + 「是否到点」判断，而不是按间隔重建定时器：改设置立即生效，
/// 不需要重启主控。真正的判断在 [`crate::remote_backup::is_due`]。
pub const REMOTE_BACKUP_TICK: Duration = Duration::from_secs(60);

/// 一轮异地备份巡检的结果；日志与测试都靠它区分状态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteBackupRound {
    /// 未开启，或地址/密码未配置。
    Disabled,
    /// 已开启但还没到间隔。
    NotDue,
    /// 已开启但已保存的 WebDAV 地址非法；首次出现时已记录失败并告警，
    /// 后续巡检静默跳过（不重复写状态 / 日志 / 告警），等待管理员修正地址。
    ConfigInvalid,
    /// 已有上传在进行（手动触发占着锁）。
    Busy,
    Uploaded(crate::remote_backup::UploadOutcome),
    Failed(String),
}

/// 执行一轮异地备份巡检：只在「已开启 + 已配置 + 到点 + 没人在传」时上传。
///
/// 秘密解不开时按 [`RemoteBackupRound::Failed`] 处理（不是 Disabled）：任务确实
/// 存在，只是无法读取凭据；同时通过告警渠道发一条。渠道本身也解不开时由
/// 告警模块记 error 日志（含键名，不含值）。
pub async fn run_remote_backup_round(state: &AppState) -> anyhow::Result<RemoteBackupRound> {
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        // 只有 WebDAV 密码坏掉才是异地备份的故障；Webhook / Telegram / hmac
        // 坏了与上传无关，记 warn 后用部分可读的设置继续。
        Err(error) if !error.has(crate::routes::settings::BACKUP_WEBDAV_PASSWORD_KEY) => {
            tracing::warn!(
                keys = ?error.keys,
                "其它秘密无法解密，但 WebDAV 密码可读；异地备份继续"
            );
            state.settings.get_or_load(&state.db).await
        }
        Err(error) => {
            // 异地备份本来就没开：不要因为别的秘密坏了而每 60 秒告警一次。
            let partial = state.settings.get_or_load(&state.db).await;
            if !partial.backup_webdav_enabled {
                return Ok(RemoteBackupRound::Disabled);
            }
            tracing::error!(
                keys = ?error.keys,
                "异地备份无法读取设置：WebDAV 密码无法用当前主密钥解密"
            );
            // 任务状态要有失败原因，不能只靠日志：设置页读的就是 last_error。
            crate::remote_backup::record_secret_failure(&state.db.pool, &error.message).await;
            crate::alerts::notify(
                state,
                crate::alerts::AlertKind::BackupFailed,
                "backup",
                "异地备份无法启动 / Off-site backup cannot start",
                &format!(
                    "异地备份已开启，但设置中的秘密无法解密，任务已标记失败：{} / \
                     Off-site backup is enabled but a stored secret cannot be decrypted; \
                     the task is marked failed: {}",
                    error.message, error.message
                ),
            )
            .await;
            return Ok(RemoteBackupRound::Failed(error.message));
        }
    };
    if !settings.backup_webdav_enabled {
        // 关闭即清掉「非法地址已提示」标记：之后重新开启同一个非法地址时
        // 应再提示一次（状态发生了变化），而不是被旧标记永久静默。
        state.remote_backup.clear_invalid_url_report();
        return Ok(RemoteBackupRound::Disabled);
    }
    // 开关开着但地址不符合 https:// 校验（升级前遗留的 http:// 等）：
    // 不能静默当 Disabled，也不能用明文地址真实上传。任务判失败并告警，
    // 让管理员在设置页看到原因并改成 https://。
    //
    // 每 60 秒巡检只在这一状态（非法地址）首次出现 / 地址变化时提示一次；
    // 之后返回 `ConfigInvalid` 静默跳过，不能每轮重复写 last_error、刷日志
    // 或发告警。设置读取路径也不再对每次加载发 warn（公共速率聚合每 5 秒
    // 读一次设置，那会变成 5–6 秒一次的日志刷屏）。
    if settings.backup_webdav_url_invalid {
        let message = "异地备份已开启，但已保存的 WebDAV 地址不符合 https:// 要求，真实备份已暂停；请到设置中改为 https:// 地址 / Off-site backup is enabled but the saved WebDAV URL does not meet the https:// requirement; real uploads are paused, change it to an https:// URL in settings".to_string();
        if !state
            .remote_backup
            .should_report_invalid_url(&settings.backup_webdav_url)
        {
            return Ok(RemoteBackupRound::ConfigInvalid);
        }
        tracing::warn!(
            "异地备份地址为旧版 http:// 或其它非法值；状态变化时记录一次失败并告警，后续巡检跳过"
        );
        record_and_alert_unstartable_backup(state, &message).await;
        return Ok(RemoteBackupRound::Failed(message));
    }
    // 地址合法（或已清空）即离开非法状态：下次再出现非法地址时应重新提示。
    state.remote_backup.clear_invalid_url_report();
    // 先看是否到点：失败/缺少凭据写入 `last_attempt_at` 后，后续 60 秒巡检要按
    // 退避间隔（1m → 5m → 15m → 1h → 6h，最长不超过备份间隔）静默跳过，
    // 不能因为凭据仍为空就每 60 秒重写状态/重复告警。
    let meta = crate::remote_backup::load_meta(&state.db.pool).await;
    if !crate::remote_backup::is_due(&meta, settings.backup_webdav_interval_hours, time::now()) {
        return Ok(RemoteBackupRound::NotDue);
    }
    // 开关开着但凭据为空 = 任务存在却跑不了，必须判 Failed 并告警。
    // 当成 Disabled 会让管理员以为备份被正常关闭，实际上一次都没上传。
    if settings.backup_webdav_url.is_empty() || settings.backup_webdav_password.is_empty() {
        let missing = if settings.backup_webdav_url.is_empty() {
            "WebDAV 地址"
        } else {
            "WebDAV 密码"
        };
        let message = format!(
            "异地备份已开启，但缺少{missing}；请补全凭据或关闭异地备份 / \
             Off-site backup is enabled but the {missing} is missing; fill it in or turn \
             off-site backup off"
        );
        tracing::error!(missing, "异地备份缺少凭据，任务标记失败");
        record_and_alert_unstartable_backup(state, &message).await;
        return Ok(RemoteBackupRound::Failed(message));
    }
    match crate::remote_backup::run_now(state, crate::remote_backup::Trigger::Schedule).await {
        Ok(outcome) => Ok(RemoteBackupRound::Uploaded(outcome)),
        Err(crate::remote_backup::RunError::Busy) => Ok(RemoteBackupRound::Busy),
        Err(crate::remote_backup::RunError::NotConfigured(_)) => Ok(RemoteBackupRound::Disabled),
        Err(crate::remote_backup::RunError::Secret(error)) => {
            Ok(RemoteBackupRound::Failed(error.message))
        }
        // 归档超限 / 其它归档失败的状态记录与定时告警已由 run_now 统一完成，
        // 这里只透传错误，不能再写一次状态或再发一条 BackupFailed。
        Err(crate::remote_backup::RunError::TooLarge { message, .. }) => {
            Ok(RemoteBackupRound::Failed(message))
        }
        Err(crate::remote_backup::RunError::Failed(message)) => {
            Ok(RemoteBackupRound::Failed(message))
        }
    }
}

/// 任务「已开启但无法启动」（缺凭据 / 非法地址）的统一失败收尾：
/// 写 `last_failure_at` / `last_attempt_at` / `last_error` / `consecutive_failures`，
/// 并走现有告警渠道。定时任务每轮是否再次进入由调用方的退避/去重决定。
async fn record_and_alert_unstartable_backup(state: &AppState, message: &str) {
    crate::remote_backup::record_failure(&state.db.pool, message).await;
    crate::alerts::notify(
        state,
        crate::alerts::AlertKind::BackupFailed,
        "backup",
        "异地备份无法启动 / Off-site backup cannot start",
        message,
    )
    .await;
}

/// 启动异地备份巡检；第一次 tick 立即执行，所以开启后最多等 60 秒。
pub fn spawn_remote_backup(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(REMOTE_BACKUP_TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_remote_backup_round(&state).await {
                Ok(RemoteBackupRound::Uploaded(outcome)) => tracing::info!(
                    file = outcome.file_name,
                    bytes = outcome.bytes,
                    deleted = outcome.deleted.len(),
                    "异地备份已上传"
                ),
                Ok(RemoteBackupRound::Failed(message)) => {
                    tracing::warn!(error = %message, "异地备份上传失败")
                }
                Ok(RemoteBackupRound::Busy) => {
                    tracing::debug!("异地备份：已有上传在进行，跳过本轮")
                }
                Ok(RemoteBackupRound::ConfigInvalid) => tracing::debug!(
                    "异地备份：已保存的 WebDAV 地址非法，等待管理员修正；本轮静默跳过"
                ),
                Ok(_) => tracing::debug!("异地备份：未启用或未到间隔"),
                Err(error) => tracing::error!(error = %error, "异地备份巡检失败"),
            }
        }
    })
}

/// 启动版本更新检测：启动后先跑一次，之后按设置间隔（默认 6 小时）检查。
///
/// 调度器只用固定的 60 秒 tick 读设置：间隔是可配置的 1–168 小时，用
/// `tokio::time::interval(6h)` 的话改设置必须重启才生效。真正的「是否到点」
/// 判断在 [`crate::updates::run_due_check`] 里，这里只负责触发与日志。
pub fn spawn_update_check(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // 启动先跑一轮；失败只落库成 error（不重试、不影响其它任务）。
        let settings = state.settings.get_or_load(&state.db).await;
        if settings.update_check_enabled {
            match crate::updates::check_now(&state).await {
                Ok(check) => tracing::info!(
                    latest = %check.latest_version,
                    error = %check.error,
                    "版本更新检测完成"
                ),
                Err(error) => tracing::error!(error = %error, "版本更新检测失败"),
            }
        }
        let mut ticker = tokio::time::interval(crate::updates::CHECK_TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match crate::updates::run_due_check(&state).await {
                Ok(Some(check)) => tracing::info!(
                    latest = %check.latest_version,
                    error = %check.error,
                    "版本更新检测完成"
                ),
                Ok(None) => tracing::debug!("版本更新检测：未启用或未到检测间隔"),
                Err(error) => tracing::error!(error = %error, "版本更新检测失败"),
            }
        }
    })
}

/// 执行一轮过期会话清理，返回删除条数。
///
/// 会话过期后 `user_for_token` 已经不会认它，这里只是把死行清出库，
/// 避免 `sessions` 表随登录次数无限增长。
pub async fn run_session_purge(state: &AppState) -> anyhow::Result<u64> {
    let purged = repo::sessions::purge_expired(&state.db.pool).await?;
    if purged > 0 {
        tracing::info!(purged, "已清理过期会话");
    } else {
        tracing::debug!("会话清理：没有过期会话");
    }
    Ok(purged)
}

/// 启动过期会话清理任务；第一次 tick 立即执行，所以启动时就会先扫一遍。
/// API Token 的 `last_used_at` 批量写回：每 10 秒一轮。
///
/// 鉴权热路径只写内存（见 `crate::api_token`），这里统一落库；
/// 失败只记日志并丢掉这一批，`last_used_at` 是展示字段，不影响鉴权。
pub fn spawn_api_token_usage_flush(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(crate::api_token::FLUSH_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = state.api_token_usage.flush(&state.db.pool).await {
                tracing::warn!(error = %error, "API Token last_used_at 批量写回失败");
            }
        }
    })
}

pub fn spawn_session_purge(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(SESSION_PURGE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_session_purge(&state).await {
                tracing::error!(error = %error, "过期会话清理失败");
            }
        }
    })
}

/// 执行一轮 WAL 被动 checkpoint。
///
/// 返回 SQLite 的 `(busy, log, checkpointed)`：`busy != 0` 表示本轮没完整
/// 完成（不是错误，下一轮重试）。内存库 / 非 WAL 模式下 `log` /
/// `checkpointed` 为 `-1`，同样视为成功。
pub async fn run_wal_checkpoint(
    state: &AppState,
) -> anyhow::Result<repo::maintenance::WalCheckpoint> {
    repo::maintenance::wal_checkpoint_passive(&state.db.pool).await
}

/// 启动 WAL 被动 checkpoint 任务：启动后先跑一次，之后每 5 分钟一次。
///
/// 失败只记 `warn`，不重试到阻塞调度器，也不影响业务请求。
pub fn spawn_wal_checkpoint(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(WAL_CHECKPOINT_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_wal_checkpoint(&state).await {
                Ok(report) if report.busy != 0 => tracing::warn!(
                    busy = report.busy,
                    log = report.log,
                    checkpointed = report.checkpointed,
                    "WAL checkpoint 未完整完成（有连接占用旧页），下一轮重试"
                ),
                Ok(report) => tracing::debug!(
                    log = report.log,
                    checkpointed = report.checkpointed,
                    "WAL 被动 checkpoint 完成"
                ),
                Err(error) => tracing::warn!(error = %error, "WAL checkpoint 失败，下一轮重试"),
            }
        }
    })
}

/// 解析块间让步毫秒数：缺省 / 非数字回落 30；0 表示不让步；上限 1000。
fn parse_retention_delay_ms(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .map(|millis| millis.min(1_000))
        .unwrap_or(30)
}

/// 解析单轮时间预算（毫秒）：缺省 / 过小回落 5000；上限 10 分钟。
fn parse_retention_budget_ms(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|millis| *millis >= 100)
        .map(|millis| millis.min(600_000))
        .unwrap_or(5_000)
}

/// 解析单轮块数预算：缺省 / 0 / 非数字回落 100；上限 100000。
fn parse_retention_budget_chunks(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|chunks| *chunks > 0)
        .map(|chunks| chunks.min(100_000))
        .unwrap_or(100)
}

/// 从环境变量读取保留期清理预算；注入 `lookup` 便于单测不污染进程环境。
pub fn retention_budget_from<F>(lookup: F) -> repo::retention::Budget
where
    F: Fn(&str) -> Option<String>,
{
    repo::retention::Budget {
        chunk_rows: repo::retention::CHUNK_ROWS,
        chunk_delay: Duration::from_millis(parse_retention_delay_ms(
            lookup(RETENTION_CHUNK_DELAY_ENV).as_deref(),
        )),
        max_chunks: parse_retention_budget_chunks(lookup(RETENTION_BUDGET_CHUNKS_ENV).as_deref()),
        max_elapsed: Some(Duration::from_millis(parse_retention_budget_ms(
            lookup(RETENTION_BUDGET_MS_ENV).as_deref(),
        ))),
    }
}

fn retention_budget_from_env() -> repo::retention::Budget {
    retention_budget_from(|key| std::env::var(key).ok())
}

/// 执行一轮容量保留期清理；幂等，可安全重复调用。
///
/// 预算与块间让步由环境变量在启动时读取一次，之后每轮复用。
pub async fn run_retention_cleanup_with_budget(
    state: &AppState,
    budget: repo::retention::Budget,
) -> anyhow::Result<repo::retention::RetentionReport> {
    let started = std::time::Instant::now();
    let report =
        repo::retention::run_round_with_budget(&state.db.pool, repo::now(), budget).await?;
    let deleted = report.total();
    if deleted > 0 || report.incomplete {
        tracing::info!(
            traffic_reports = report.traffic_reports,
            audit_log = report.audit_log,
            traffic_daily = report.traffic_daily,
            traffic_node_daily = report.traffic_node_daily,
            forward_traffic_daily = report.forward_traffic_daily,
            chain_traffic_daily = report.chain_traffic_daily,
            traffic_daily_rollup = report.traffic_daily_rollup,
            notification_outbox = report.notification_outbox,
            enforcement_events = report.enforcement_events,
            login_events = report.login_events,
            subscription_fetches = report.subscription_fetches,
            latency_samples = report.latency_samples,
            probe_samples = report.probe_samples,
            chunks = report.chunks,
            deleted,
            incomplete = report.incomplete,
            elapsed_ms = started.elapsed().as_millis(),
            "容量保留期清理完成一轮"
        );
    } else {
        tracing::debug!("容量保留期清理：没有过期行");
    }
    Ok(report)
}

/// 启动容量保留期清理；索引就绪后立即跑第一轮，未清完的批次间隔几秒续跑。
///
/// `indexes_ready` 由 [`crate::startup::spawn_capacity_index_build`] 放行：
/// 大库升级时迁移 0088 被推迟，缺少 `traffic_reports(received_at)` 的话每个
/// 删除块都要从表头扫描，首轮必须等它。
pub fn spawn_retention_cleanup(
    state: AppState,
    mut indexes_ready: tokio::sync::watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if !*indexes_ready.borrow() {
            // sender 被 drop（构建任务提前退出）时也继续：清理本身有预算兜底，
            // 不能因为等待而永久停摆。
            let _ = indexes_ready.changed().await;
        }
        let budget = retention_budget_from_env();
        loop {
            let delay = match run_retention_cleanup_with_budget(&state, budget).await {
                // 未清完（撞到 5s / 100 块预算）：隔几秒续跑，不要等到明天。
                Ok(report) if report.incomplete => RETENTION_CONTINUE_INTERVAL,
                Ok(_) => RETENTION_CLEANUP_INTERVAL,
                Err(error) => {
                    // 清理是旁路：失败只记日志，不影响采集 / 上报 / HTTP。
                    tracing::error!(error = %error, "容量保留期清理失败");
                    RETENTION_ERROR_RETRY_INTERVAL
                }
            };
            tokio::time::sleep(delay).await;
        }
    })
}

/// 启动每日重置任务；第一次 tick 立即执行，先补跑错过的重置日再扫当天。
/// 句柄由调用方持有到进程退出即可（drop 不会停止任务）。
pub fn spawn_daily_reset(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(RESET_INTERVAL);
        // 机器休眠/卡顿后不要补跑一堆错过的 tick，下一轮继续即可。
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match run_reset_round(&state).await {
                Ok(report) if report.instances > 0 => {
                    tracing::info!(
                        instances = report.instances,
                        deducted_bytes = report.deducted_bytes,
                        "已执行每日流量重置"
                    );
                }
                Ok(_) => tracing::debug!("每日重置检查：今天没有待重置的套餐实例"),
                Err(error) => tracing::error!(error = %error, "每日重置失败"),
            }
        }
    })
}

/// 启动断流过期对账；`PIERWAVE_ENFORCE=0` 时直接退出。
pub fn spawn_enforcement_reconcile(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if !state.enforcement.enabled() {
            tracing::info!("PIERWAVE_ENFORCE=0：断流触发已关闭，对账任务不启动");
            return;
        }
        let mut ticker = tokio::time::interval(ENFORCEMENT_RECONCILE_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match enforcement::reconcile_once(&state).await {
                Ok(users) if users > 0 => {
                    tracing::info!(users, "断流对账完成，已标记待收敛的服务器");
                }
                Ok(_) => tracing::debug!("断流对账：没有发现需要移除的用户"),
                Err(error) => tracing::error!(error = %error, "断流对账失败"),
            }
        }
    })
}

/// 待确认断流事件清理：每小时一轮，启动时先跑一次。
///
/// pending 超过 7 天（[`repo::enforcement::PENDING_STALE_SECS`]）或服务器已
/// 删除时标成 `expired`：旧 Agent 永远回 `version=0` 不会确认，不能让它
/// 永远留在重试队列。近期且服务器仍在的 pending 不动，仍可由 `ApplyResult.ok`
/// 正常确认；独立的清理任务不依赖 `PIERWAVE_ENFORCE`。
const ENFORCEMENT_PENDING_SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 执行一轮待确认断流事件清理，返回本次转为 `expired` 的条数。
///
/// 条件 UPDATE 幂等；重复调用不会重复计数，也不会删除历史（审计/列表仍可查）。
/// 有实际清理时写一条系统审计（不含用户名等隐私），并打 info 日志。
pub async fn run_enforcement_pending_sweep(state: &AppState, now: i64) -> anyhow::Result<u64> {
    let expired = repo::enforcement::expire_stale_pending_events(&state.db.pool, now).await?;
    if expired > 0 {
        tracing::info!(
            expired,
            stale_secs = repo::enforcement::PENDING_STALE_SECS,
            "已清理超期/服务器已删除的待确认断流事件"
        );
        crate::audit::record_system(
            &state.db.pool,
            "enforcement_events.expire_stale",
            "enforcement_events",
            json!({
                "expired": expired,
                "stale_secs": repo::enforcement::PENDING_STALE_SECS,
            }),
        )
        .await;
    }
    Ok(expired)
}

/// 启动待确认断流事件清理；启动后立刻先跑一轮，之后每小时一轮。
pub fn spawn_enforcement_pending_sweep(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(ENFORCEMENT_PENDING_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_enforcement_pending_sweep(&state, time::now()).await {
                tracing::error!(error = %error, "待确认断流事件清理失败");
            }
        }
    })
}

/// 启动失败 apply 周期自愈；不依赖 `PIERWAVE_ENFORCE`（即使断流关闭，
/// 配置应用失败也要能在原因消失后自动恢复）。
pub fn spawn_failed_apply_retry(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(FAILED_APPLY_RETRY_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match enforcement::retry_failed_applies_once(&state).await {
                Ok(retried) if retried > 0 => {
                    tracing::info!(servers = retried, "失败 apply 自愈轮次已重新下发");
                }
                Ok(_) => tracing::debug!("失败 apply 自愈：没有需要重试的服务器"),
                Err(error) => tracing::error!(error = %error, "失败 apply 自愈轮次失败"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    use pierwave_domain::Db;

    use crate::alerts::{Alerts, RecordingTransport};

    async fn setup_with_expired_session(valid_session: bool) -> AppState {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let user = repo::users::create(
            &db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::sessions::create(&db.pool, &user.id, -60, None)
            .await
            .unwrap();
        if valid_session {
            repo::sessions::create(&db.pool, &user.id, 3600, None)
                .await
                .unwrap();
        }
        AppState::new(db, "web/dist")
    }

    #[tokio::test]
    async fn renewal_scan_hits_7_3_1_day_buckets_exactly_once() {
        use pierwave_domain::models::Package;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::user_telegram::bind(&state.db.pool, &user.id, "chat-1", None, "zh-CN", 1)
            .await
            .unwrap();
        let now = 1_000_000_000_i64;
        // 每个到期日各用一个独立套餐模板：同一模板只提醒「当前到期实例」，
        // 若共用模板，最晚到期的 8 天实例会取代其它实例（见后续回归测试）。
        for days in [7_i64, 3, 2, 1, 8] {
            let package: Package = repo::packages::create(
                &state.db.pool,
                repo::packages::NewPackage {
                    name: format!("月卡-{days}"),
                    quota_bytes: None,
                    period_days: Some(30),
                    direction: "both".into(),
                    node_ratio: 1.0,
                    speed_limit_kbps: None,
                    rule_template_id: None,
                    subscription_template_id: None,
                    node_ids: None,
                },
            )
            .await
            .unwrap();
            repo::user_packages::create(
                &state.db.pool,
                &user.id,
                repo::user_packages::NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at: Some(now + days * time::SECONDS_PER_DAY),
                    reset_day: None,
                },
                &package,
            )
            .await
            .unwrap();
        }

        // 7 天 → bucket 7，3 天 → 3，2 天 → 3（同一阈值只对该实例发一次），
        // 1 天 → 1；8 天后到期不在窗口内。
        assert_eq!(run_user_renewal_scan(&state, now).await.unwrap(), 4);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
            .await
            .unwrap();
        assert_eq!(rows.len(), 4, "{rows:?}");
        assert!(rows.iter().all(|row| row.kind == "renewal"));
        let keys: Vec<&str> = rows.iter().map(|row| row.dedupe_key.as_str()).collect();
        assert!(keys.iter().any(|key| key.ends_with(":7")), "{keys:?}");
        assert!(keys.iter().any(|key| key.ends_with(":3")), "{keys:?}");
        assert!(keys.iter().any(|key| key.ends_with(":1")), "{keys:?}");
        assert!(rows.iter().all(|row| !row.payload_json.contains("http")));

        // 再跑一轮：同一实例同一阈值不会重复入队。
        assert_eq!(run_user_renewal_scan(&state, now).await.unwrap(), 0);
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
                .await
                .unwrap()
                .len(),
            4
        );
    }

    /// 同模板续费后：旧实例不再触发提醒，续费前已入队的旧提醒在续费时失效，
    /// 后续只在新的当前实例到期前提醒一次。
    #[tokio::test]
    async fn renewal_scan_tracks_only_latest_same_template_instance() {
        use pierwave_domain::models::Package;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::user_telegram::bind(&state.db.pool, &user.id, "chat-1", None, "zh-CN", 1)
            .await
            .unwrap();
        let package: Package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "月卡".into(),
                quota_bytes: None,
                period_days: Some(30),
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps: None,
                rule_template_id: None,
                subscription_template_id: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();

        let now = 1_000_000_000_i64;
        let old = repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(now + 5 * time::SECONDS_PER_DAY),
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        assert_eq!(run_user_renewal_scan(&state, now).await.unwrap(), 1);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].dedupe_key.contains(&old.id));
        assert_eq!(rows[0].status, "pending");

        // 同模板续费：新实例到期 = 旧到期 + 30d（这里 now+5d+30d）。
        let renewed = repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(now + 35 * time::SECONDS_PER_DAY),
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        // 续费落地时旧实例尚未发送的提醒必须作废。
        assert!(
            repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
                .await
                .unwrap()
                .is_empty(),
            "续费后旧实例已入队的提醒不能继续发送"
        );
        // 原时间点扫描：旧实例被新实例取代，新实例还远，不该提醒。
        assert_eq!(run_user_renewal_scan(&state, now).await.unwrap(), 0);

        // 新实例到期前 5 天：只提醒新实例一次。
        let later = now + 30 * time::SECONDS_PER_DAY;
        assert_eq!(run_user_renewal_scan(&state, later).await.unwrap(), 1);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert!(
            rows[0].dedupe_key.contains(&renewed.id),
            "提醒必须针对当前到期实例：{rows:?}"
        );
    }

    /// 同模板多张同到期实例只提醒一次；永久实例存在时该模板不再提醒。
    #[tokio::test]
    async fn renewal_scan_dedupes_same_expiry_and_suppresses_permanent_template() {
        use pierwave_domain::models::Package;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "bob".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::user_telegram::bind(&state.db.pool, &user.id, "chat-1", None, "zh-CN", 1)
            .await
            .unwrap();
        let make_package = |name: &str| {
            let pool = state.db.pool.clone();
            let name = name.to_string();
            async move {
                repo::packages::create(
                    &pool,
                    repo::packages::NewPackage {
                        name,
                        quota_bytes: None,
                        period_days: Some(30),
                        direction: "both".into(),
                        node_ratio: 1.0,
                        speed_limit_kbps: None,
                        rule_template_id: None,
                        subscription_template_id: None,
                        node_ids: None,
                    },
                )
                .await
                .unwrap()
            }
        };
        let now = 1_000_000_000_i64;
        let dup_package: Package = make_package("重复到期").await;
        for _ in 0..2 {
            repo::user_packages::create(
                &state.db.pool,
                &user.id,
                repo::user_packages::NewUserPackage {
                    package_id: dup_package.id.clone(),
                    quota_override: None,
                    expires_at: Some(now + 4 * time::SECONDS_PER_DAY),
                    reset_day: None,
                },
                &dup_package,
            )
            .await
            .unwrap();
        }
        // 永久实例 + 有限实例同模板：永久实例优先，整个模板都不该提醒。
        let perm_package: Package = make_package("永久卡").await;
        repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: perm_package.id.clone(),
                quota_override: None,
                expires_at: Some(now + 2 * time::SECONDS_PER_DAY),
                reset_day: None,
            },
            &perm_package,
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: perm_package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &perm_package,
        )
        .await
        .unwrap();

        assert_eq!(
            run_user_renewal_scan(&state, now).await.unwrap(),
            1,
            "重复到期模板只提醒一次，永久模板不提醒"
        );
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user.id, 20)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert!(
            rows[0].payload_json.contains("重复到期"),
            "只应为非永久的重复到期模板提醒：{rows:?}"
        );
    }

    /// 启动后的第一轮（`run_reset_round`）必须先补跑错过的重置日；
    /// 第二轮不再重复扣减。这里用「昨天」作为 reset_day，避免依赖具体日期。
    #[tokio::test]
    async fn reset_round_catches_up_a_missed_reset_day_once() {
        use pierwave_domain::models::Package;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "reset-catch-up".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user.id, 5000)
            .await
            .unwrap();
        let package: Package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "月卡".into(),
                quota_bytes: Some(10_000),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps: None,
                rule_template_id: None,
                subscription_template_id: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();

        // 选一个「最近一次已经过去」的重置日：今天 12 号就选 11 号；
        // 1 号则选上月 31 号（小月会压到月末）。
        let (_, _, today_of_month) = time::business_ymd(time::now());
        let reset_day = if today_of_month > 1 {
            i64::from(today_of_month) - 1
        } else {
            31
        };
        let instance = repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: Some(reset_day),
            },
            &package,
        )
        .await
        .unwrap();
        repo::user_packages::set_used_bytes(&state.db.pool, &instance.id, 3000)
            .await
            .unwrap();
        // 水位远早于最近一次重置日：模拟主控在重置日整天停机。
        sqlx::query("UPDATE user_packages SET last_reset_at = 0 WHERE id = ?")
            .bind(&instance.id)
            .execute(&state.db.pool)
            .await
            .unwrap();

        let first = run_reset_round(&state).await.unwrap();
        assert_eq!(
            first,
            reset::ResetReport {
                instances: 1,
                deducted_bytes: 3000
            },
            "启动第一轮应补跑错过的重置日"
        );
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &user.id)
                .await
                .unwrap()
                .used_bytes,
            2000
        );
        assert_eq!(
            repo::user_packages::find_view_by_id(&state.db.pool, &instance.id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes,
            0
        );

        // 第二轮：水位已经推进，不再重复。
        assert_eq!(
            run_reset_round(&state).await.unwrap(),
            reset::ResetReport::default()
        );
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &user.id)
                .await
                .unwrap()
                .used_bytes,
            2000
        );
    }

    #[tokio::test]
    async fn remote_backup_round_is_inert_until_enabled_and_due() {
        let state = setup_batch_state().await;

        // 默认关闭：什么都不做，也不生成备份。
        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::Disabled
        );

        // 开启但缺地址/密码：是 Failed（任务存在却跑不了），不是 Disabled。
        repo::settings::set(&state.db.pool, "backup_webdav_enabled", "1")
            .await
            .unwrap();
        assert!(
            matches!(
                run_remote_backup_round(&state).await.unwrap(),
                RemoteBackupRound::Failed(_)
            ),
            "enabled=1 但缺凭据必须判失败"
        );

        for (key, value) in [
            ("backup_webdav_url", "https://dav.example.com/dav"),
            ("backup_webdav_password", "pass"),
            ("backup_webdav_interval_hours", "24"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        // 刚尝试过：还没到间隔，必须返回 NotDue 且不联网。
        repo::settings::set(
            &state.db.pool,
            crate::remote_backup::LAST_ATTEMPT_KEY,
            &pierwave_domain::time::now().to_string(),
        )
        .await
        .unwrap();
        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::NotDue
        );
    }

    /// 定时备份遇到库超限：任务判失败并写 last_error，且不尝试联网。
    #[tokio::test]
    async fn scheduled_backup_with_oversized_database_is_failed_with_reason() {
        // 备份需要文件型数据库；内存库会在大小检查前就被拒绝。
        let dir = std::env::temp_dir().join(format!(
            "pierwave-scheduler-oversized-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::connect(&format!(
            "sqlite://{}?mode=rwc",
            dir.join("pierwave.db").display()
        ))
        .await
        .unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        state.max_backup_bytes = 1;
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "https://dav.example.test/dav"),
            ("backup_webdav_password", "pass"),
            ("backup_webdav_interval_hours", "24"),
            ("webhook_url", "https://hooks.example.test/alert"),
            ("alert_events", "backup_failed"),
            ("alert_cooldown_secs", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        let round = run_remote_backup_round(&state).await.unwrap();
        match round {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("超过"), "{message}");
                assert!(message.contains("上限"), "{message}");
            }
            other => panic!("库超限必须判 Failed，实际 {other:?}"),
        }
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(
            meta.last_error.contains("超过"),
            "last_error 要说明超限：{}",
            meta.last_error
        );
        // 超大不是静默跳过：定时任务同样要发 backup_failed 告警。
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed", "{sent:?}");
        assert!(
            sent[0].body.contains("超过") && sent[0].body.contains("上限"),
            "{}",
            sent[0].body
        );
        // 归档失败的记录与告警由 run_now 统一完成：调度器不能再写一遍 / 发一遍。
        assert_eq!(meta.consecutive_failures, 1, "同一次超限失败只计一次");
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;
        state.db.pool.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn scheduled_backup_with_legacy_http_url_is_failed_and_alerts_without_upload() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "http://legacy.example.test/dav"),
            ("backup_webdav_password", "pass"),
            ("backup_webdav_interval_hours", "24"),
            ("webhook_url", "https://hooks.example.test/alert"),
            ("alert_events", "backup_failed"),
            ("alert_cooldown_secs", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        let round = run_remote_backup_round(&state).await.unwrap();
        match round {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("https://"), "{message}");
            }
            other => panic!("旧 http 地址必须判 Failed 而不是 Disabled：{other:?}"),
        }
        let settings = state.settings.get_or_load(&state.db).await;
        assert_eq!(settings.backup_webdav_url, "http://legacy.example.test/dav");
        assert!(settings.backup_webdav_url_invalid);
        assert!(crate::remote_backup::client_for(&settings).is_none());
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(meta.last_error.contains("https://"), "{}", meta.last_error);
        let first_failure_at = meta.last_failure_at;
        let first_attempt_at = meta.last_attempt_at;
        let first_failures = meta.consecutive_failures;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed");

        // 同一个非法地址在后续巡检中静默跳过：不能每轮刷新 last_failure_at /
        // last_attempt_at、递增失败计数或重复告警。
        for _ in 0..2 {
            assert_eq!(
                run_remote_backup_round(&state).await.unwrap(),
                RemoteBackupRound::ConfigInvalid
            );
        }
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert_eq!(
            meta.last_failure_at, first_failure_at,
            "跳过时不能刷新失败时间"
        );
        assert_eq!(
            meta.last_attempt_at, first_attempt_at,
            "跳过时不能写尝试时间"
        );
        assert_eq!(
            meta.consecutive_failures, first_failures,
            "跳过时不能递增失败计数"
        );
        transport
            .assert_no_more(1, Duration::from_millis(150))
            .await;

        // 非法地址变化 = 新状态：再提示一次。
        repo::settings::set(
            &state.db.pool,
            "backup_webdav_url",
            "http://legacy-2.example.test/dav",
        )
        .await
        .unwrap();
        match run_remote_backup_round(&state).await.unwrap() {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("https://"), "{message}")
            }
            other => panic!("非法地址变化后应重新判 Failed：{other:?}"),
        }
        let sent = transport.wait_for(2).await;
        assert_eq!(sent.len(), 2, "地址变化只应多发一条告警：{sent:?}");
        let meta_after_change = crate::remote_backup::load_meta(&state.db.pool).await;
        assert_eq!(meta_after_change.consecutive_failures, first_failures + 1);
        let failure_at_after_change = meta_after_change.last_failure_at;
        let attempt_at_after_change = meta_after_change.last_attempt_at;
        transport
            .assert_no_more(2, Duration::from_millis(100))
            .await;

        // 关闭异地备份：不记录、不告警，并清掉一次性提示标记。
        repo::settings::set(&state.db.pool, "backup_webdav_enabled", "0")
            .await
            .unwrap();
        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::Disabled
        );
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert_eq!(meta.consecutive_failures, first_failures + 1);
        assert_eq!(
            meta.last_failure_at, failure_at_after_change,
            "关闭时不写状态"
        );
        assert_eq!(
            meta.last_attempt_at, attempt_at_after_change,
            "关闭时不写状态"
        );
        transport
            .assert_no_more(2, Duration::from_millis(100))
            .await;

        // 重新开启同一个非法地址：状态从关闭变回开启，应再提示一次。
        repo::settings::set(&state.db.pool, "backup_webdav_enabled", "1")
            .await
            .unwrap();
        match run_remote_backup_round(&state).await.unwrap() {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("https://"), "{message}")
            }
            other => panic!("重新开启后应重新提示非法地址：{other:?}"),
        }
        transport.wait_for(3).await;
        transport
            .assert_no_more(3, Duration::from_millis(100))
            .await;
    }

    /// 关闭异地备份时，存量非法地址不应被当成失败：不写 last_* / 不告警，
    /// 且调度器直接跳过真实备份尝试。
    #[tokio::test]
    async fn disabled_backup_with_invalid_url_is_silent() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        for (key, value) in [
            ("backup_webdav_enabled", "0"),
            ("backup_webdav_url", "http://legacy.example.test/dav"),
            ("backup_webdav_password", "pass"),
            ("webhook_url", "https://hooks.example.test/alert"),
            ("alert_events", "backup_failed"),
            ("alert_cooldown_secs", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        for _ in 0..3 {
            assert_eq!(
                run_remote_backup_round(&state).await.unwrap(),
                RemoteBackupRound::Disabled
            );
        }
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(meta.last_failure_at.is_none(), "关闭时不能写失败时间");
        assert!(meta.last_attempt_at.is_none(), "关闭时不能写尝试时间");
        assert!(
            meta.last_error.is_empty(),
            "关闭时不能写失败原因：{}",
            meta.last_error
        );
        assert_eq!(meta.consecutive_failures, 0);
        transport
            .assert_no_more(0, Duration::from_millis(150))
            .await;
    }

    #[tokio::test]
    async fn scheduled_backup_with_broken_secret_is_failed_and_alerts() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());

        // 告警渠道本身可读（webhook），失败原因只可能是 WebDAV 密码解不开。
        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            (
                "backup_webdav_url",
                "https://dav.example.test/dav".to_string(),
            ),
            ("backup_webdav_interval_hours", "24".to_string()),
            (
                "webhook_url",
                "https://hooks.example.test/alert".to_string(),
            ),
            ("alert_events", "backup_failed".to_string()),
            ("alert_cooldown_secs", "0".to_string()),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }
        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        let canary = "webdav-secret-canary";
        repo::settings::set(
            &state.db.pool,
            "backup_webdav_password",
            &pierwave_domain::secret_box::encrypt_setting(&other, canary),
        )
        .await
        .unwrap();

        let round = run_remote_backup_round(&state).await.unwrap();
        match round {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("主密钥"), "{message}");
                assert!(!message.contains(canary), "失败原因不能泄露秘密：{message}");
            }
            other => panic!("秘密解不开时必须是 Failed，不是 Disabled：{other:?}"),
        }

        // 通过告警渠道发了一条；正文同样不能带秘密值。
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed");
        assert!(sent[0].body.contains("无法解密"), "{}", sent[0].body);
        assert!(!sent[0].body.contains(canary));

        // B12：失败原因还要落到任务状态，设置页不能只靠日志。
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(
            meta.last_error.contains("主密钥"),
            "last_error 要可读：{}",
            meta.last_error
        );
        assert!(!meta.last_error.contains(canary));
        assert!(meta.last_failure_at.is_some());
        assert!(meta.last_attempt_at.is_some());
    }

    /// B12：Webhook 秘密坏掉只影响告警渠道，不能让定时备份变成 Failed。
    #[tokio::test]
    async fn unrelated_broken_webhook_does_not_fail_scheduled_backup() {
        let state = setup_batch_state().await;
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "https://dav.example.test/dav"),
            ("backup_webdav_interval_hours", "24"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        repo::settings::set(&state.db.pool, "backup_webdav_password", "pass")
            .await
            .unwrap();
        // 刚尝试过：设置读取通过后直接判 NotDue，不联网。
        repo::settings::set(
            &state.db.pool,
            crate::remote_backup::LAST_ATTEMPT_KEY,
            &pierwave_domain::time::now().to_string(),
        )
        .await
        .unwrap();

        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        repo::settings::set(
            &state.db.pool,
            "webhook_url",
            &pierwave_domain::secret_box::encrypt_setting(&other, "https://hooks.test/broken"),
        )
        .await
        .unwrap();

        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::NotDue,
            "Webhook 坏了不能把 WebDAV 备份判死"
        );
    }

    /// B12：Telegram Token 坏掉只影响 Bot，不能让定时备份变成 Failed。
    #[tokio::test]
    async fn unrelated_broken_telegram_token_does_not_fail_scheduled_backup() {
        let state = setup_batch_state().await;
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "https://dav.example.test/dav"),
            ("backup_webdav_interval_hours", "24"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        repo::settings::set(&state.db.pool, "backup_webdav_password", "pass")
            .await
            .unwrap();
        repo::settings::set(
            &state.db.pool,
            crate::remote_backup::LAST_ATTEMPT_KEY,
            &pierwave_domain::time::now().to_string(),
        )
        .await
        .unwrap();

        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        repo::settings::set(
            &state.db.pool,
            "telegram_bot_token",
            &pierwave_domain::secret_box::encrypt_setting(&other, "123456:BROKEN"),
        )
        .await
        .unwrap();

        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::NotDue,
            "Telegram Token 坏了不能把 WebDAV 备份判死"
        );
    }

    /// `enabled=1` 但凭据为空是「任务失败」，不是「未启用」：必须告警。
    ///
    /// 把它当 Disabled 会让管理员以为备份正常关闭，实际上一次都没上传。
    #[tokio::test]
    async fn scheduled_backup_with_missing_credentials_is_failed_and_alerts() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());

        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            (
                "backup_webdav_url",
                "https://dav.example.test/dav".to_string(),
            ),
            ("backup_webdav_interval_hours", "24".to_string()),
            (
                "webhook_url",
                "https://hooks.example.test/alert".to_string(),
            ),
            ("alert_events", "backup_failed".to_string()),
            ("alert_cooldown_secs", "0".to_string()),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }
        // 密码留空：这不是「没开启」，而是开启后无法执行。

        let round = run_remote_backup_round(&state).await.unwrap();
        match round {
            RemoteBackupRound::Failed(message) => {
                assert!(
                    message.contains("密码") || message.contains("凭据"),
                    "失败原因要说明缺什么：{message}"
                );
            }
            other => panic!("enabled=1 且凭据为空必须是 Failed，不是 Disabled：{other:?}"),
        }

        // 第4轮：缺少凭据也必须写入任务失败状态，页面不能只看到日志。
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(
            meta.last_failure_at.is_some(),
            "缺凭据必须写 last_failure_at"
        );
        let first_attempt = meta.last_attempt_at.expect("缺凭据必须写 last_attempt_at");
        assert!(
            meta.last_error.contains("密码") || meta.last_error.contains("凭据"),
            "last_error 要可读：{}",
            meta.last_error
        );
        assert_eq!(meta.consecutive_failures, 1, "首次失败只计一次");
        // 下一轮退避：60s 内为 NotDue，到 60s 才到期（1m 退避）。
        assert!(!crate::remote_backup::is_due(&meta, 24, first_attempt + 59));
        assert!(crate::remote_backup::is_due(&meta, 24, first_attempt + 60));

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed");
        assert!(
            sent[0].body.contains("密码") || sent[0].body.contains("凭据"),
            "{}",
            sent[0].body
        );

        // 退避期内再次巡检：静默跳过，不刷新状态、不重复告警。
        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::NotDue,
            "缺凭据失败后下一轮应按退避进入 NotDue"
        );
        let after_backoff = crate::remote_backup::load_meta(&state.db.pool).await;
        assert_eq!(after_backoff, meta, "退避期内不能重写失败状态");
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;

        // 让 1m 退避到期（把 last_attempt 拨到 61s 前）：再次失败后计数递增到 2，
        // 下一次等待按 5m（300s）退避。
        let now = pierwave_domain::time::now();
        repo::settings::set(
            &state.db.pool,
            crate::remote_backup::LAST_ATTEMPT_KEY,
            &(now - 61).to_string(),
        )
        .await
        .unwrap();
        match run_remote_backup_round(&state).await.unwrap() {
            RemoteBackupRound::Failed(message) => {
                assert!(
                    message.contains("密码") || message.contains("凭据"),
                    "失败原因要说明缺什么：{message}"
                );
            }
            other => panic!("退避到期后仍缺凭据应为 Failed：{other:?}"),
        }
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert_eq!(meta.consecutive_failures, 2, "第二次到期失败应递增失败计数");
        let second_attempt = meta.last_attempt_at.expect("应更新 last_attempt_at");
        assert!(
            second_attempt >= first_attempt && second_attempt >= now - 1,
            "第二次失败应把 last_attempt_at 从回拨值刷新回当前时间：first={first_attempt}, second={second_attempt}, now={now}"
        );
        assert!(!crate::remote_backup::is_due(
            &meta,
            24,
            second_attempt + 299
        ));
        assert!(crate::remote_backup::is_due(
            &meta,
            24,
            second_attempt + 300
        ));
        transport.wait_for(2).await;
    }

    /// 缺 URL（密码已填）同样写失败状态并按退避进入下一轮。
    #[tokio::test]
    async fn scheduled_backup_with_missing_url_records_failure_and_backs_off() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());

        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            ("backup_webdav_password", "pass".to_string()),
            ("backup_webdav_interval_hours", "24".to_string()),
            (
                "webhook_url",
                "https://hooks.example.test/alert".to_string(),
            ),
            ("alert_events", "backup_failed".to_string()),
            ("alert_cooldown_secs", "0".to_string()),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }
        // URL 留空。

        match run_remote_backup_round(&state).await.unwrap() {
            RemoteBackupRound::Failed(message) => {
                assert!(
                    message.contains("地址") || message.contains("凭据"),
                    "失败原因要说明缺什么：{message}"
                );
            }
            other => panic!("enabled=1 且缺 URL 必须是 Failed：{other:?}"),
        }
        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(
            meta.last_failure_at.is_some(),
            "缺 URL 必须写 last_failure_at"
        );
        let attempt = meta.last_attempt_at.expect("缺 URL 必须写 last_attempt_at");
        assert!(
            meta.last_error.contains("地址") || meta.last_error.contains("凭据"),
            "last_error 要可读：{}",
            meta.last_error
        );
        assert_eq!(meta.consecutive_failures, 1);
        assert!(!crate::remote_backup::is_due(&meta, 24, attempt + 59));
        assert!(crate::remote_backup::is_due(&meta, 24, attempt + 60));
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed");
        assert_eq!(
            run_remote_backup_round(&state).await.unwrap(),
            RemoteBackupRound::NotDue,
            "缺 URL 失败后下一轮应按退避进入 NotDue"
        );
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;
    }

    #[tokio::test]
    async fn session_purge_empties_a_table_with_only_expired_rows() {
        let state = setup_with_expired_session(false).await;
        assert_eq!(repo::sessions::count(&state.db.pool).await.unwrap(), 1);

        assert_eq!(run_session_purge(&state).await.unwrap(), 1);
        assert_eq!(
            repo::sessions::count(&state.db.pool).await.unwrap(),
            0,
            "过期会话必须清空"
        );

        // 再跑一轮没有可清理的，保持幂等。
        assert_eq!(run_session_purge(&state).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn session_purge_keeps_valid_rows() {
        let state = setup_with_expired_session(true).await;
        assert_eq!(repo::sessions::count(&state.db.pool).await.unwrap(), 2);

        assert_eq!(run_session_purge(&state).await.unwrap(), 1);
        assert_eq!(
            repo::sessions::count(&state.db.pool).await.unwrap(),
            1,
            "有效会话不能被误删"
        );
    }

    // ---- 批量 Agent 升级 runner ----

    async fn setup_batch_state() -> AppState {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        // 升级触发要求 https 对外地址（Agent 拒绝明文 http）。
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        state
    }

    async fn seed_upgrade_server(state: &AppState, name: &str, version: &str) -> String {
        let (server, _token) = repo::servers::create(&state.db.pool, name, "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update(&state.db.pool, &server.id, None, None, None, Some(true))
            .await
            .unwrap();
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            version,
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        server.id
    }

    async fn set_concurrency(state: &AppState, value: i64) {
        repo::settings::set(
            &state.db.pool,
            "agent_upgrade_concurrency",
            &value.to_string(),
        )
        .await
        .unwrap();
    }

    async fn items_of(state: &AppState, batch_id: &str) -> Vec<(String, String)> {
        repo::upgrade_batches::items(&state.db.pool, batch_id)
            .await
            .unwrap()
            .into_iter()
            .map(|item| (item.status, item.server_id))
            .collect()
    }

    async fn batch_status(state: &AppState, batch_id: &str) -> String {
        repo::upgrade_batches::find_by_id(&state.db.pool, batch_id)
            .await
            .unwrap()
            .status
    }

    #[tokio::test]
    async fn batch_runner_with_concurrency_one_is_strictly_serial() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(report.triggered, 1);
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "running");
        assert_eq!(items[1].0, "queued", "并发 1 时第二台必须排队");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &second)
                .await
                .unwrap()
                .len(),
            0,
            "第一台未终态前不能触发第二台"
        );

        // 第一台仍在 pending：再跑几轮也不应该发第二台。
        for _ in 0..3 {
            assert_eq!(run_batch_round(&state).await.unwrap().triggered, 0);
        }
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "running");
        assert_eq!(items[1].0, "queued");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &second)
                .await
                .unwrap()
                .len(),
            0
        );
    }

    #[tokio::test]
    async fn batch_runner_honors_concurrency_two_and_never_exceeds_it() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 2).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let third = seed_upgrade_server(&state, "c", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone(), third.clone()],
            "0.6.0",
            true,
            2,
        )
        .await
        .unwrap();

        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(report.triggered, 2);
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "running");
        assert_eq!(items[1].0, "running");
        assert_eq!(items[2].0, "queued", "并发上限 2，第三台不能启动");

        // 两个 running 占满名额，再跑一轮不会多触发。
        assert_eq!(run_batch_round(&state).await.unwrap().triggered, 0);
        let items = items_of(&state, &batch.id).await;
        assert_eq!(
            items
                .iter()
                .filter(|(status, _)| status == "running")
                .count(),
            2
        );
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &third)
                .await
                .unwrap()
                .len(),
            0
        );
    }

    /// 批次里唯一（或最后一个未开始的）服务器被删除后，item 随外键级联消失；
    /// runner 仍必须扫到这个 `status = running` 的空批次并收敛到终态，不能
    /// 永远停在 running / items:[]。
    #[tokio::test]
    async fn deleting_the_only_queued_batch_server_finalizes_the_batch() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let only = seed_upgrade_server(&state, "a", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            std::slice::from_ref(&only),
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        repo::servers::delete(&state.db.pool, &only).await.unwrap();
        assert!(
            repo::upgrade_batches::items(&state.db.pool, &batch.id)
                .await
                .unwrap()
                .is_empty(),
            "服务器删除后 item 应随外键级联消失"
        );
        assert_eq!(batch_status(&state, &batch.id).await, "running");

        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(
            report.batches, 1,
            "空 items 的 running 批次仍必须被 runner 扫到"
        );
        assert_eq!(report.finalized, 1);
        assert_eq!(
            batch_status(&state, &batch.id).await,
            "cancelled",
            "没有任何服务器被升级的空批次按 cancelled 收敛，不能谎报 succeeded"
        );
    }

    /// 删除队列里的第一台后，后面的服务器仍按顺序继续触发，不会因 item 消失卡住。
    #[tokio::test]
    async fn deleting_the_first_queued_server_still_runs_the_remaining_items() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        repo::servers::delete(&state.db.pool, &first).await.unwrap();
        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(report.triggered, 1);
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0], ("running".to_string(), second));
    }

    /// 已是目标版本 / 离线（未上报版本）的服务器按 skipped 收敛，即使
    /// stop_on_failure=true 也不能中止剩余服务器。
    #[tokio::test]
    async fn batch_skips_already_at_target_and_offline_servers_without_stopping() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 3).await;
        let already = seed_upgrade_server(&state, "already-target", "0.6.0").await;
        let offline = seed_upgrade_server(&state, "offline", "").await;
        repo::servers::mark_offline(&state.db.pool, &offline)
            .await
            .unwrap();
        let pending = seed_upgrade_server(&state, "pending", "0.5.0").await;

        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[already.clone(), offline.clone(), pending.clone()],
            "0.6.0",
            true,
            3,
        )
        .await
        .unwrap();
        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(report.triggered, 1, "只有真正可升级的第三台应被触发");
        let items = items_of(&state, &batch.id).await;
        assert_eq!(
            items,
            vec![
                ("skipped".to_string(), already),
                ("skipped".to_string(), offline),
                ("running".to_string(), pending.clone()),
            ],
            "已目标版本 / 离线按 skipped，不能标 failed 或中止整批"
        );
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &pending)
                .await
                .unwrap()
                .len(),
            1,
            "剩余服务器必须继续升级"
        );

        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &pending)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &upgrade.id, "succeeded", "")
            .await
            .unwrap();
        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "skipped");
        assert_eq!(items[1].0, "skipped");
        assert_eq!(items[2].0, "succeeded");
        assert_eq!(batch_status(&state, &batch.id).await, "succeeded");
    }

    /// 从未上报过版本字段的全新服务器（未配对）不是「离线可跳过」，仍是真正
    /// 的失败并触发 stop_on_failure（脚本 e2e 的降级用例也依赖这一点）。
    #[tokio::test]
    async fn never_connected_server_without_version_is_a_real_failure() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let (fresh, _) = repo::servers::create(&state.db.pool, "fresh", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update(&state.db.pool, &fresh.id, None, None, None, Some(true))
            .await
            .unwrap();
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[fresh.id.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "skipped");
        assert_eq!(batch_status(&state, &batch.id).await, "failed");
    }

    #[tokio::test]
    async fn stop_on_failure_marks_remaining_items_skipped() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let third = seed_upgrade_server(&state, "c", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone(), third.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &first)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &upgrade.id, "failed", "模拟失败")
            .await
            .unwrap();

        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "skipped");
        assert_eq!(items[2].0, "skipped");
        assert_eq!(batch_status(&state, &batch.id).await, "failed");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &second)
                .await
                .unwrap()
                .len(),
            0,
            "遇错即停后剩余的不能再触发"
        );
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &third)
                .await
                .unwrap()
                .len(),
            0
        );
    }

    #[tokio::test]
    async fn continue_on_failure_runs_the_rest_then_marks_batch_failed() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            false,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &first)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &upgrade.id, "failed", "模拟失败")
            .await
            .unwrap();

        // stop_on_failure=false：第一台失败后，同一轮里第二台立刻被触发。
        let report = run_batch_round(&state).await.unwrap();
        assert_eq!(report.triggered, 1);
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "running");

        let second_upgrade = repo::agent_upgrades::latest(&state.db.pool, &second)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &second_upgrade.id, "succeeded", "")
            .await
            .unwrap();

        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "succeeded", "允许继续时剩余任务必须跑完");
        assert_eq!(
            batch_status(&state, &batch.id).await,
            "failed",
            "有失败时批次最终仍是 failed，但明细保留"
        );
    }

    #[tokio::test]
    async fn cancel_does_not_interrupt_running_item_and_converges_to_cancelled() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let cancelled = repo::upgrade_batches::cancel_queued(
            &state.db.pool,
            &batch.id,
            "批次已取消，任务未开始",
        )
        .await
        .unwrap();
        assert_eq!(cancelled, 1);

        // 运行中的升级不打断：状态仍是 running，批次也保持 running。
        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "running");
        assert_eq!(items[1].0, "cancelled");
        assert_eq!(batch_status(&state, &batch.id).await, "running");

        // 运行中的升级自然成功；没有 queued 了，批次收敛为 cancelled。
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &first)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &upgrade.id, "succeeded", "")
            .await
            .unwrap();
        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "succeeded");
        assert_eq!(items[1].0, "cancelled");
        assert_eq!(batch_status(&state, &batch.id).await, "cancelled");
    }

    /// 超时巡检把 `agent_upgrades` 标 failed 后，批量 runner 下一轮必须同步到 item。
    /// 时间通过「把 created_at 往前拨」注入，测试不依赖真实等待 15 分钟。
    #[tokio::test]
    async fn timed_out_upgrade_is_synced_to_failed_item() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &first)
            .await
            .unwrap()
            .unwrap();
        sqlx::query(
            "UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?",
        )
        .bind(&upgrade.id)
        .execute(&state.db.pool)
        .await
        .unwrap();

        assert_eq!(
            run_upgrade_sweep(&state).await.unwrap(),
            vec![first.clone()]
        );
        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "skipped");
        assert_eq!(batch_status(&state, &batch.id).await, "failed");

        // 失败原因来自 upgrade 记录，不是空串。
        let detail = repo::upgrade_batches::items(&state.db.pool, &batch.id)
            .await
            .unwrap();
        assert!(detail[0].error.contains("超时"), "{}", detail[0].error);
    }

    /// 超时巡检标记 failed 时也要发 UpgradeFailed 告警。
    #[tokio::test]
    async fn timed_out_upgrade_sends_upgrade_failed_alert() {
        let mut state = setup_batch_state().await;
        let transport = Arc::new(RecordingTransport::default());
        state.alerts = Alerts::new(transport.clone());
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_events", "upgrade_failed")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();

        let server_id = seed_upgrade_server(&state, "hk-timeout", "0.5.0").await;
        repo::servers::set_agent_target_version(&state.db.pool, &server_id, Some("0.6.0"))
            .await
            .unwrap();
        let upgrade = repo::agent_upgrades::create(&state.db.pool, &server_id, "0.5.0", "0.6.0")
            .await
            .unwrap();
        sqlx::query(
            "UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?",
        )
        .bind(&upgrade.id)
        .execute(&state.db.pool)
        .await
        .unwrap();

        assert_eq!(
            run_upgrade_sweep(&state).await.unwrap(),
            vec![server_id.clone()]
        );

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "upgrade_failed");
        assert_eq!(sent[0].target, server_id);
        assert!(
            sent[0].body.contains("hk-timeout"),
            "告警正文必须使用服务器名而不是 id：{}",
            sent[0].body
        );
    }

    /// 刚写入 confirmed_at（Agent 已上报新版本、还在稳定窗口）时，即使
    /// created_at 已超过 900 秒也不能被巡检误判超时/清目标。
    #[tokio::test]
    async fn confirmed_pending_upgrade_is_not_expired_by_old_created_at() {
        let state = setup_batch_state().await;
        let server_id = seed_upgrade_server(&state, "hk-confirmed", "0.5.0").await;
        repo::servers::set_agent_target_version(&state.db.pool, &server_id, Some("0.6.0"))
            .await
            .unwrap();
        let upgrade = repo::agent_upgrades::create(&state.db.pool, &server_id, "0.5.0", "0.6.0")
            .await
            .unwrap();
        // 创建时间很旧，但刚确认（稳定窗口内）。
        sqlx::query(
            "UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?",
        )
        .bind(&upgrade.id)
        .execute(&state.db.pool)
        .await
        .unwrap();
        repo::agent_upgrades::mark_confirmed(&state.db.pool, &upgrade.id, repo::now())
            .await
            .unwrap();

        assert!(
            run_upgrade_sweep(&state).await.unwrap().is_empty(),
            "刚写入 confirmed_at 的 pending 不能被 900 秒超时误判"
        );
        let row = repo::agent_upgrades::find_by_id(&state.db.pool, &upgrade.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "pending");
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version.as_deref(), Some("0.6.0"));
    }

    /// 升级超时除了清空目标，还必须重发一份不含 `agent_upgrade` 的当前
    /// 期望态，Agent 的 `observe_desired(None)` 才会停止重试；版本号不变。
    #[tokio::test]
    async fn timed_out_upgrade_republishes_desired_without_plan() {
        let state = setup_batch_state().await;
        let server_id = seed_upgrade_server(&state, "a", "0.5.0").await;
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        let outcome = crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        repo::servers::set_agent_target_version(&state.db.pool, &server_id, Some("0.6.0"))
            .await
            .unwrap();
        let upgrade = repo::agent_upgrades::create(&state.db.pool, &server_id, "0.5.0", "0.6.0")
            .await
            .unwrap();
        sqlx::query(
            "UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?",
        )
        .bind(&upgrade.id)
        .execute(&state.db.pool)
        .await
        .unwrap();

        let mut subscription = state.hub.subscribe(&server_id);
        assert_eq!(
            run_upgrade_sweep(&state).await.unwrap(),
            vec![server_id.clone()]
        );

        let message = tokio::time::timeout(Duration::from_secs(3), subscription.receiver.recv())
            .await
            .expect("升级超时后应立刻重发期望态")
            .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert!(desired.agent_upgrade.is_none(), "旧升级计划必须被清掉");
        assert_eq!(desired.version, 1, "超时收尾不得 bump config_version");

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_target_version, None);
        assert_eq!(row.config_version, 1, "不得污染服务器 config_version");
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "failed");
    }

    /// 未超时的活跃升级不能被巡检误清空，也不应产生额外期望态广播。
    #[tokio::test]
    async fn active_upgrade_is_not_expired_or_republished() {
        let state = setup_batch_state().await;
        let server_id = seed_upgrade_server(&state, "a", "0.5.0").await;
        repo::servers::set_agent_target_version(&state.db.pool, &server_id, Some("0.6.0"))
            .await
            .unwrap();
        repo::agent_upgrades::create(&state.db.pool, &server_id, "0.5.0", "0.6.0")
            .await
            .unwrap();
        let mut subscription = state.hub.subscribe(&server_id);

        assert!(run_upgrade_sweep(&state).await.unwrap().is_empty());
        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_target_version.as_deref(), Some("0.6.0"));
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");
        assert!(
            subscription.receiver.try_recv().is_err(),
            "活跃升级不得被重发或清空"
        );
    }

    /// 服务器离线 / 已删除时超时巡检仍要成功（离线不清版本，删除跳过重发）。
    #[tokio::test]
    async fn upgrade_timeout_sweep_tolerates_offline_and_deleted_servers() {
        let state = setup_batch_state().await;
        let offline = seed_upgrade_server(&state, "offline", "0.5.0").await;
        repo::servers::set_agent_target_version(&state.db.pool, &offline, Some("0.6.0"))
            .await
            .unwrap();
        let upgrade = repo::agent_upgrades::create(&state.db.pool, &offline, "0.5.0", "0.6.0")
            .await
            .unwrap();
        sqlx::query(
            "UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?",
        )
        .bind(&upgrade.id)
        .execute(&state.db.pool)
        .await
        .unwrap();
        let expired = run_upgrade_sweep(&state).await.unwrap();
        assert_eq!(expired, vec![offline.clone()]);
        let row = repo::servers::find_by_id(&state.db.pool, &offline)
            .await
            .unwrap();
        assert_eq!(row.agent_target_version, None);

        // 服务器在 expire_stale 之后被删除：在同一条连接上关闭外键构造孤儿升级行。
        let mut conn = state.db.pool.acquire().await.unwrap();
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO agent_upgrades
                (id, server_id, from_version, to_version, status, error, created_at, updated_at)
             VALUES ('ghost-upgrade', 'ghost-server', '0.5.0', '0.6.0', 'pending', '', 0, 0)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(&mut *conn)
            .await
            .unwrap();
        drop(conn);
        assert_eq!(
            run_upgrade_sweep(&state).await.unwrap(),
            vec!["ghost-server".to_string()]
        );
    }

    // ---- 探针采样 ----

    #[tokio::test]
    async fn sample_round_writes_aligned_rows_for_online_and_offline_servers() {
        let state = setup_batch_state().await;
        let online = seed_upgrade_server(&state, "a", "0.5.0").await;
        let (offline, _token) = repo::servers::create(&state.db.pool, "b", "10.0.0.2", "external")
            .await
            .unwrap();

        let report = run_sample_round(&state).await.unwrap();
        assert_eq!(report.recorded, 2, "在线和离线服务器都要落一行");

        let online_rows = repo::server_samples::list(&state.db.pool, &online, 0)
            .await
            .unwrap();
        assert_eq!(online_rows.len(), 1);
        assert_eq!(
            online_rows[0].ts % repo::server_samples::SAMPLE_INTERVAL_SECS,
            0,
            "ts 必须对齐到采样间隔（1 分钟）"
        );
        assert!(online_rows[0].online);

        let offline_rows = repo::server_samples::list(&state.db.pool, &offline.id, 0)
            .await
            .unwrap();
        assert_eq!(offline_rows.len(), 1);
        assert!(
            !offline_rows[0].online,
            "离线服务器也必须写 online = 0，否则可用率分母少一段"
        );

        // 同一个 1 分钟桶再跑一轮：upsert 覆盖，不新增行。
        let again = run_sample_round(&state).await.unwrap();
        assert_eq!(again.recorded, 2);
        assert_eq!(
            repo::server_samples::list(&state.db.pool, &online, 0)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn sample_round_prunes_rows_older_than_seven_days() {
        let state = setup_batch_state().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "a", "10.0.0.1", "external")
            .await
            .unwrap();
        let now = repo::now();
        let old_ts = now - 8 * 86_400;

        repo::server_samples::record_round(&state.db.pool, old_ts)
            .await
            .unwrap();
        assert_eq!(
            repo::server_samples::list(&state.db.pool, &server.id, 0)
                .await
                .unwrap()
                .len(),
            1,
            "先造一条 8 天前的行"
        );

        let report = run_sample_round(&state).await.unwrap();
        assert_eq!(report.pruned, 1, "每轮都要顺带清理 7 天前的行");

        let rows = repo::server_samples::list(&state.db.pool, &server.id, 0)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "只应剩下本轮新写入的行");
        assert!(
            rows[0].ts >= now - repo::server_samples::RETENTION_SECS,
            "7 天前的行必须被删：{rows:?}"
        );
    }

    /// 调度器入口：一轮 rollup 同时写 5 分钟与 60 分钟行，且值与采样一致。
    #[tokio::test]
    async fn metric_rollup_round_writes_five_and_sixty_minute_rows() {
        let state = setup_batch_state().await;
        let server_id = seed_upgrade_server(&state, "a", "0.5.0").await;
        let now = repo::now();
        repo::servers::update_health(
            &state.db.pool,
            &server_id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                load1: 2.0,
                cpu_percent: Some(30.0),
                conn_count: Some(2),
                process_count: Some(20),
                mem_used: 100,
                mem_total: 200,
                disk_used: 10,
                disk_total: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::server_samples::record_round(&state.db.pool, now)
            .await
            .unwrap();

        let report = run_metric_rollup_round(&state).await.unwrap();
        assert!(report.upserted_5m >= 1, "5m 行必须写入：{report:?}");
        assert!(report.upserted_60m >= 1, "60m 行必须写入：{report:?}");

        let step = repo::server_metrics::STEP_5M;
        let current = repo::server_metrics::align_ts(now, step);
        let rows = repo::server_metrics::series(
            &state.db.pool,
            &server_id,
            current - step,
            current + step,
            step,
            step,
        )
        .await
        .unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].ts, current);
        assert_eq!(rows[0].cpu_percent, Some(30.0));
        assert_eq!(rows[0].load1, Some(2.0));
        assert_eq!(rows[0].conn_count, Some(2.0));
        assert_eq!(rows[0].process_count, Some(20.0));
    }

    #[tokio::test]
    async fn trigger_error_marks_item_failed_and_stops_the_batch() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let second = seed_upgrade_server(&state, "b", "0.5.0").await;
        // 关闭自升级：触发返回真正的失败（不是已目标版本 / 离线这种可跳过项）。
        // 通过仓储建批次绕过 HTTP 创建时对 allow_agent_upgrade 的校验。
        repo::servers::update(&state.db.pool, &first, None, None, None, Some(false))
            .await
            .unwrap();
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[first.clone(), second.clone()],
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "failed");
        assert_eq!(items[1].0, "skipped");
        assert_eq!(batch_status(&state, &batch.id).await, "failed");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &first)
                .await
                .unwrap()
                .len(),
            0,
            "触发失败不应留下升级记录"
        );
    }

    /// 管理员取消 / 关闭自升级把 pending 标成 cancelled 后，批量 running item
    /// 必须同步为终态，批次收敛为 cancelled（不能永远等一个不再前进的升级）。
    #[tokio::test]
    async fn cancelled_agent_upgrade_syncs_running_batch_item_to_cancelled() {
        let state = setup_batch_state().await;
        set_concurrency(&state, 1).await;
        let first = seed_upgrade_server(&state, "a", "0.5.0").await;
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            std::slice::from_ref(&first),
            "0.6.0",
            true,
            1,
        )
        .await
        .unwrap();
        run_batch_round(&state).await.unwrap();
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &first)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(upgrade.status, "pending");
        repo::agent_upgrades::mark(
            &state.db.pool,
            &upgrade.id,
            "cancelled",
            "管理员取消了进行中的升级",
        )
        .await
        .unwrap();

        run_batch_round(&state).await.unwrap();
        let items = items_of(&state, &batch.id).await;
        assert_eq!(items[0].0, "cancelled", "{items:?}");
        assert_eq!(batch_status(&state, &batch.id).await, "cancelled");
    }

    // ---- 心跳超时巡检 ----

    /// 装好可观测告警的 state（默认无渠道时 notify 是 no-op，断言会失真）。
    async fn state_with_offline_alerts() -> (AppState, Arc<RecordingTransport>) {
        let mut state = setup_batch_state().await;
        let transport = Arc::new(RecordingTransport::default());
        state.alerts = Alerts::new(transport.clone());
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_events", "server_offline")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        (state, transport)
    }

    async fn server_status(state: &AppState, server_id: &str) -> String {
        repo::servers::find_by_id(&state.db.pool, server_id)
            .await
            .unwrap()
            .status
    }

    /// 把 `last_seen_at` 拨回过去，模拟「连接还在但心跳停了」。
    async fn age_last_seen(state: &AppState, server_id: &str, secs: i64) {
        sqlx::query("UPDATE servers SET last_seen_at = last_seen_at - ? WHERE id = ?")
            .bind(secs)
            .bind(server_id)
            .execute(&state.db.pool)
            .await
            .unwrap();
    }

    /// 超过阈值未更新 → 标离线 + 一条 `server_offline`；再跑一轮不重复告警。
    #[tokio::test]
    async fn heartbeat_timeout_marks_a_stale_server_offline_exactly_once() {
        let (state, transport) = state_with_offline_alerts().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(server_status(&state, &server.id).await, "online");
        age_last_seen(&state, &server.id, 600).await;

        let timed_out = run_heartbeat_watchdog(&state, time::now(), 90)
            .await
            .unwrap();
        assert_eq!(timed_out, vec![server.id.clone()]);
        assert_eq!(server_status(&state, &server.id).await, "offline");

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_offline");
        assert_eq!(sent[0].target, server.id);

        // 已经是离线：不重复返回、也不重复告警。
        assert!(
            run_heartbeat_watchdog(&state, time::now(), 90)
                .await
                .unwrap()
                .is_empty(),
            "离线判定必须幂等"
        );
        transport
            .assert_no_more(1, Duration::from_millis(150))
            .await;
    }

    /// 恢复心跳（`update_health`）自动回到在线，下一轮巡检不会再判它超时。
    #[tokio::test]
    async fn heartbeat_after_a_timeout_brings_the_server_back_online() {
        let (state, _transport) = state_with_offline_alerts().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&state.db.pool, &server.id)
            .await
            .unwrap();
        age_last_seen(&state, &server.id, 600).await;
        run_heartbeat_watchdog(&state, time::now(), 90)
            .await
            .unwrap();
        assert_eq!(server_status(&state, &server.id).await, "offline");

        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.14.2",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        assert_eq!(
            server_status(&state, &server.id).await,
            "online",
            "恢复心跳必须自动回到在线"
        );
        assert!(
            run_heartbeat_watchdog(&state, time::now(), 90)
                .await
                .unwrap()
                .is_empty(),
            "刚恢复心跳的服务器不能立刻又被判超时"
        );
    }

    /// `last_seen_at IS NULL`（从未连过）永远不判超时，也不告警。
    #[tokio::test]
    async fn heartbeat_timeout_skips_a_server_that_never_connected() {
        let (state, transport) = state_with_offline_alerts().await;
        let (server, _token) =
            repo::servers::create(&state.db.pool, "hk-new", "1.2.3.4", "external")
                .await
                .unwrap();
        // 人为造出「online 但没有 last_seen_at」的脏数据，确保判定靠的是列本身。
        sqlx::query("UPDATE servers SET status = 'online' WHERE id = ?")
            .bind(&server.id)
            .execute(&state.db.pool)
            .await
            .unwrap();

        assert!(
            run_heartbeat_watchdog(&state, time::now(), 90)
                .await
                .unwrap()
                .is_empty(),
            "从未连过的服务器不能被标成超时离线"
        );
        assert_eq!(server_status(&state, &server.id).await, "online");
        transport
            .assert_no_more(0, Duration::from_millis(150))
            .await;
    }

    /// 环境变量解析：默认 90 秒，正整数值覆盖，0 / 非数字回落默认。
    #[test]
    fn heartbeat_timeout_env_parsing_defaults_and_overrides() {
        assert_eq!(
            parse_heartbeat_timeout(None),
            DEFAULT_HEARTBEAT_TIMEOUT_SECS
        );
        assert_eq!(
            DEFAULT_HEARTBEAT_TIMEOUT_SECS, 90,
            "默认必须是 3 个 30 秒心跳周期"
        );
        assert_eq!(parse_heartbeat_timeout(Some("120")), 120);
        assert_eq!(parse_heartbeat_timeout(Some(" 30 ")), 30);
        for invalid in ["", "0", "-5", "abc"] {
            assert_eq!(
                parse_heartbeat_timeout(Some(invalid)),
                DEFAULT_HEARTBEAT_TIMEOUT_SECS,
                "非法值 {invalid:?} 必须回落默认"
            );
        }
    }

    // ---- 转发流量采样 ----

    /// 心跳写入累计计数器 → 采样轮 → 套餐用量增长（与生产同一条链路）。
    #[tokio::test]
    async fn forward_traffic_round_turns_heartbeat_counters_into_package_usage() {
        let state = setup_batch_state().await;
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "计费卡".into(),
                quota_bytes: Some(1_000_000),
                period_days: None,
                direction: "both".into(),
                node_ratio: 2.0,
                rule_template_id: None,
                subscription_template_id: None,
                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        let instance = repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        let (server, _token) = repo::servers::create(&state.db.pool, "hk", "1.2.3.4", "external")
            .await
            .unwrap();
        let forward = repo::forwards::create_owned(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "web".into(),
                listen_port: 20000,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &user.id,
            10,
        )
        .await
        .unwrap();

        // 第一次心跳：入 1 KiB、出 2 KiB 的累计值。
        repo::forwards::save_status(
            &state.db.pool,
            &server.id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(&forward.id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(1024),
                traffic_out: Some(2048),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        let report = run_forward_traffic_round(&state).await.unwrap();
        // 套餐 node_ratio = 2.0、direction = both：
        // 原始 3072 字节，加权 6144 字节。
        assert_eq!(report.bytes, 3072, "日表 bytes 记原始值");
        assert_eq!(report.weighted, 6144, "套餐用量记加权值");
        assert_eq!(report.failed, 0);

        // 第二次心跳：累计值变成入 4 KiB、出 6 KiB → 只计新增的 7168。
        repo::forwards::save_status(
            &state.db.pool,
            &server.id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(&forward.id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(4096),
                traffic_out: Some(6144),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        let report = run_forward_traffic_round(&state).await.unwrap();
        assert_eq!(report.bytes, 7168);
        assert_eq!(report.weighted, 14_336, "7168 × 2.0");

        let view = repo::user_packages::find_view_by_id(&state.db.pool, &instance.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(view.used_bytes, 20_480, "套餐用量 = 首轮 + 增量（加权）");
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &user.id)
                .await
                .unwrap()
                .used_bytes,
            20_480
        );
    }

    /// 转发流量跨过额度边界后，同一次采样轮立即标脏并经去抖 worker 断流，
    /// 不等 5 分钟双向对账；未超额不触发，重复采样保持幂等。
    #[tokio::test]
    async fn exhausted_forward_quota_converges_on_the_next_sample_round() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist").with_enforcement(true, Duration::from_millis(20));
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "小额计费卡".into(),
                quota_bytes: Some(1_000),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,
                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            &user.id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        let (server, _token) = repo::servers::create(&state.db.pool, "hk", "1.2.3.4", "external")
            .await
            .unwrap();
        // 当前套餐规则：允许在该服务器上创建 1 条自助转发，基线期望态才会
        // 下发这条规则（之后用尽额度才触发断流）。
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package.id,
            1,
            std::slice::from_ref(&server.id),
        )
        .await
        .unwrap();
        let forward = repo::forwards::create_owned(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "web".into(),
                listen_port: 20000,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &user.id,
            10,
        )
        .await
        .unwrap();

        // 基线 desired：用户可用时规则在期望态里。
        let server_row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        crate::routes::desired::apply(&state, &server_row, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let baseline = crate::routes::desired::render(&state, &server_row, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert!(
            baseline
                .forwards
                .iter()
                .any(|rule| rule.id == pierwave_domain::forwards::desired_id(&forward.id)),
            "基线期望态必须包含成员转发：{:?} / warnings={:?}",
            baseline.forwards,
            baseline.warnings
        );
        let mut subscription = state.hub.subscribe(&server.id);

        let save = |traffic_in: u64| {
            let pool = state.db.pool.clone();
            let server_id = server.id.clone();
            let forward_id = pierwave_domain::forwards::desired_id(&forward.id);
            async move {
                repo::forwards::save_status(
                    &pool,
                    &server_id,
                    &[repo::forwards::NewForwardStatus {
                        forward_id,
                        listening: true,
                        error: String::new(),
                        target_ok: Some(true),
                        target_error: None,
                        targets: Vec::new(),
                        traffic_in: Some(traffic_in),
                        traffic_out: Some(0),
                        probe_attempts: None,
                        probe_failures: None,
                    }],
                )
                .await
                .unwrap();
            }
        };

        // 未超额：100 < 1000，不触发标脏。
        save(100).await;
        let report = run_forward_traffic_round(&state).await.unwrap();
        assert!(report.exhausted_users.is_empty(), "{report:?}");
        assert!(
            !state.enforcement.has_pending(&server.id),
            "正常未超额不能触发收敛标记"
        );

        // 跨过额度：累计 1100 ≥ 1000；同一轮采样后立即标脏并下发断流。
        save(1_100).await;
        let _worker = crate::enforcement::spawn_worker(state.clone());
        let report = run_forward_traffic_round(&state).await.unwrap();
        assert_eq!(report.exhausted_users, vec![user.id.clone()]);
        assert!(
            state.enforcement.has_pending(&server.id),
            "额度用尽必须标记服务器期望态为脏"
        );
        let suppressed =
            crate::routes::desired::render(&state, &server_row, "http://127.0.0.1:8787")
                .await
                .unwrap();
        assert!(
            !suppressed
                .forwards
                .iter()
                .any(|rule| rule.id == pierwave_domain::forwards::desired_id(&forward.id)),
            "额度用尽后 render 必须剔除成员转发：{:?} / warnings={:?}",
            suppressed.forwards,
            suppressed.warnings
        );
        let message = tokio::time::timeout(Duration::from_secs(3), subscription.receiver.recv())
            .await
            .expect("流量用尽后应尽快下发新的期望态，而不是等 5 分钟对账")
            .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert!(
            !desired
                .forwards
                .iter()
                .any(|rule| rule.id == pierwave_domain::forwards::desired_id(&forward.id)),
            "额度用尽的成员转发必须被从期望态剔除：{:?}",
            desired.forwards
        );
        let snapshot = repo::desired::get(&state.db.pool, &server.id)
            .await
            .unwrap()
            .expect("断流 apply 必须写入期望态快照");
        assert!(
            snapshot.suppressed_rule_ids().unwrap_or_default().contains(
                &repo::authorization::member_rule_key("forward", &forward.id)
            ),
            "断流原因记录在 suppressed_rules：{:?}",
            snapshot.suppressed_rules
        );

        // 幂等：同一份心跳（计数器未再变化）再采样不重复触发。
        let report = run_forward_traffic_round(&state).await.unwrap();
        assert!(report.exhausted_users.is_empty(), "{report:?}");
    }

    // ---- 服务器异常检测：持续高 CPU / 连接暴涨 ----

    /// 异常检测的测试环境：记录型渠道 + 两个新事件 + 投递层冷却归零。
    ///
    /// 投递冷却归零很重要：它证明检测自身的 30 分钟冷却独立生效，而不是
    /// 靠 `alert_cooldown_secs` 顺带挡住重复。
    async fn setup_anomaly_state() -> (AppState, Arc<RecordingTransport>) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        for (key, value) in [
            ("webhook_url", "https://hooks.example.test/alert"),
            ("alert_events", "server_cpu_sustained,server_conn_spike"),
            ("alert_cooldown_secs", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        (state, transport)
    }

    async fn seed_anomaly_server(state: &AppState, name: &str) -> String {
        let (server, _token) = repo::servers::create(&state.db.pool, name, "10.0.0.9", "external")
            .await
            .unwrap();
        server.id
    }

    /// 落一个 1 分钟采样：先更新服务器当前健康字段，再走生产采样函数写行。
    async fn push_sample(state: &AppState, id: &str, ts: i64, cpu: Option<f64>, conn: Option<i64>) {
        let health = repo::servers::HealthSnapshot {
            cpu_percent: cpu,
            conn_count: conn,
            ..Default::default()
        };
        repo::servers::update_health(&state.db.pool, id, "1.0.0", &health)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, ts)
            .await
            .unwrap();
    }

    /// 落一条**离线**采样：先把掉线前的残值写进 `servers`，再标离线后走
    /// 生产采样。`record_round` 必须把 CPU / 连接数 / 进程数写成 NULL。
    async fn push_offline_sample(
        state: &AppState,
        id: &str,
        ts: i64,
        cpu: Option<f64>,
        conn: Option<i64>,
    ) {
        let health = repo::servers::HealthSnapshot {
            cpu_percent: cpu,
            conn_count: conn,
            ..Default::default()
        };
        repo::servers::update_health(&state.db.pool, id, "1.0.0", &health)
            .await
            .unwrap();
        repo::servers::mark_offline(&state.db.pool, id)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, ts)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn anomaly_round_alerts_on_ten_minutes_of_high_cpu() {
        let (state, transport) = setup_anomaly_state().await;
        let id = seed_anomaly_server(&state, "香港-01").await;
        let base = repo::server_samples::align_ts(1_700_000_000);
        for minute in 0..10 {
            push_sample(&state, &id, base + minute * 60, Some(95.0), Some(10)).await;
        }

        let report = run_server_anomaly_round(&state, base + 9 * 60)
            .await
            .unwrap();
        assert_eq!(report.checked, 1);
        assert_eq!(report.triggered, 1, "{report:?}");

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_cpu_sustained");
        assert!(sent[0].body.contains("香港-01"), "{}", sent[0].body);
        assert!(sent[0].body.contains("95.0%"), "{}", sent[0].body);
        assert!(sent[0].body.contains("10 分钟"), "{}", sent[0].body);
    }

    #[tokio::test]
    async fn anomaly_round_alerts_on_connection_spike_over_baseline() {
        let (state, transport) = setup_anomaly_state().await;
        let id = seed_anomaly_server(&state, "东京-02").await;
        let base = repo::server_samples::align_ts(1_700_010_000);
        // 前 30 分钟基线：100 个连接，CPU 很低（不能顺带触发 CPU 告警）。
        for minute in 0..30 {
            push_sample(&state, &id, base + minute * 60, Some(10.0), Some(100)).await;
        }
        // 最近 3 个采样：400（= 4 倍基线）。
        for minute in 30..33 {
            push_sample(&state, &id, base + minute * 60, Some(10.0), Some(400)).await;
        }

        let report = run_server_anomaly_round(&state, base + 32 * 60)
            .await
            .unwrap();
        assert_eq!(report.triggered, 1, "{report:?}");

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_conn_spike");
        assert!(sent[0].body.contains("东京-02"), "{}", sent[0].body);
        assert!(sent[0].body.contains("400"), "{}", sent[0].body);
        assert!(sent[0].body.contains("100.0"), "{}", sent[0].body);
        assert!(sent[0].body.contains("4.0"), "{}", sent[0].body);
    }

    /// 离线残值不再进入 CPU 判定：5 个在线高样本 + 3 个离线行 + 5 个在线高
    /// 样本，必须等到**第 10 个在线样本**才触发。离线期间不检测；中间离线行
    /// 不会把两段在线样本拼成「连续 10 分钟」。
    #[tokio::test]
    async fn anomaly_cpu_counts_only_online_samples_across_a_reconnect() {
        let (state, transport) = setup_anomaly_state().await;
        let id = seed_anomaly_server(&state, "重连-01").await;
        let base = repo::server_samples::align_ts(1_700_020_000);

        for minute in 0..5 {
            push_sample(&state, &id, base + minute * 60, Some(99.0), Some(10)).await;
        }
        // 掉线 3 分钟：`servers` 仍留着 99% 的残值，采样行必须是 NULL。
        for minute in 5..8 {
            push_offline_sample(&state, &id, base + minute * 60, Some(99.0), Some(999)).await;
        }

        // 离线时调度器根本不检查这台服务器。
        let offline = run_server_anomaly_round(&state, base + 7 * 60)
            .await
            .unwrap();
        assert_eq!(offline.checked, 0, "离线服务器不参与检测：{offline:?}");
        assert_eq!(offline.triggered, 0);

        repo::servers::mark_online(&state.db.pool, &id)
            .await
            .unwrap();
        for minute in 8..12 {
            push_sample(&state, &id, base + minute * 60, Some(99.0), Some(10)).await;
        }
        // 在线样本只有 5 + 4 = 9 个：差 1 个，不能触发。
        let nine = run_server_anomaly_round(&state, base + 11 * 60)
            .await
            .unwrap();
        assert_eq!(nine.triggered, 0, "9 个在线样本不能触发：{nine:?}");

        push_sample(&state, &id, base + 12 * 60, Some(99.0), Some(10)).await;
        let ten = run_server_anomaly_round(&state, base + 12 * 60)
            .await
            .unwrap();
        assert_eq!(ten.triggered, 1, "第 10 个在线样本触发：{ten:?}");

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_cpu_sustained");
        assert!(sent[0].body.contains("重连-01"), "{}", sent[0].body);
        assert!(sent[0].body.contains("99.0%"), "{}", sent[0].body);
    }

    /// 连接基线锚定最新样本 ts：检测比最新采样晚 1 分钟 / 2 分钟时，30 分钟
    /// 基线都必须是 100（不含 3 个 300 的尖峰）；300 恰好是 3 倍边界，必须
    /// 触发且倍率是 3.0。旧实现按墙钟对齐，+60 会漏报、+120 也会把尖峰算进
    /// 分母。
    #[tokio::test]
    async fn anomaly_conn_spike_is_phase_independent_of_the_detection_clock() {
        for lag in [60, 120] {
            let (state, transport) = setup_anomaly_state().await;
            let id = seed_anomaly_server(&state, "相位-01").await;
            let base = repo::server_samples::align_ts(1_700_030_000);

            // 前 30 分钟基线：100 个连接；最近 3 个样本：300（恰好 3 倍）。
            for minute in 0..30 {
                push_sample(&state, &id, base + minute * 60, Some(10.0), Some(100)).await;
            }
            for minute in 30..33 {
                push_sample(&state, &id, base + minute * 60, Some(10.0), Some(300)).await;
            }
            let newest = base + 32 * 60;

            let report = run_server_anomaly_round(&state, newest + lag)
                .await
                .unwrap();
            assert_eq!(report.triggered, 1, "lag={lag}s 必须触发：{report:?}");

            let sent = transport.wait_for(1).await;
            assert_eq!(sent[0].kind, "server_conn_spike", "lag={lag}s");
            assert!(
                sent[0].body.contains("100.0"),
                "lag={lag}s 基线不能被尖峰污染：{}",
                sent[0].body
            );
            assert!(
                sent[0].body.contains("3.0"),
                "lag={lag}s 倍率必须是 3.0：{}",
                sent[0].body
            );
        }
    }

    #[tokio::test]
    async fn anomaly_alerts_are_cooled_down_for_thirty_minutes() {
        let (state, transport) = setup_anomaly_state().await;
        let id = seed_anomaly_server(&state, "香港-01").await;
        let base = repo::server_samples::align_ts(1_700_000_000);
        for minute in 0..10 {
            push_sample(&state, &id, base + minute * 60, Some(99.0), Some(10)).await;
        }

        assert_eq!(
            run_server_anomaly_round(&state, base + 9 * 60)
                .await
                .unwrap()
                .triggered,
            1
        );
        transport.wait_for(1).await;

        // 仍满足条件，但 30 分钟冷却内同类同服务器只提醒一次。
        let again = run_server_anomaly_round(&state, base + 10 * 60)
            .await
            .unwrap();
        assert_eq!(again.triggered, 0, "{again:?}");
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;
    }

    #[tokio::test]
    async fn anomaly_round_skips_offline_servers() {
        let (state, transport) = setup_anomaly_state().await;
        let id = seed_anomaly_server(&state, "离线-03").await;
        let base = repo::server_samples::align_ts(1_700_000_000);
        for minute in 0..10 {
            push_sample(&state, &id, base + minute * 60, Some(99.0), Some(10)).await;
        }
        // 采样仍留着高 CPU 的最后一帧，但服务器已离线：不能告警。
        repo::servers::mark_offline(&state.db.pool, &id)
            .await
            .unwrap();

        let report = run_server_anomaly_round(&state, base + 9 * 60)
            .await
            .unwrap();
        assert_eq!(report.checked, 0);
        assert_eq!(report.triggered, 0);
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;
    }

    /// 调度器入口：任务能启动、可取消；真正的一轮逻辑由上面的测试覆盖。
    #[tokio::test]
    async fn anomaly_spawner_is_wired_and_cancellable() {
        let (state, _transport) = setup_anomaly_state().await;
        let handle = spawn_server_anomaly(state);
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
    }

    /// 预算解析：默认值、合法覆盖、非法回落与上限夹取；块间让步允许 0。
    #[test]
    fn retention_budget_parsing_has_safe_defaults_and_clamps() {
        let default = retention_budget_from(|_| None);
        assert_eq!(default.chunk_rows, repo::retention::CHUNK_ROWS);
        assert_eq!(default.chunk_delay, Duration::from_millis(30));
        assert_eq!(default.max_chunks, 100);
        assert_eq!(default.max_elapsed, Some(Duration::from_secs(5)));

        let custom = retention_budget_from(|key| match key {
            RETENTION_CHUNK_DELAY_ENV => Some("50".into()),
            RETENTION_BUDGET_MS_ENV => Some("8000".into()),
            RETENTION_BUDGET_CHUNKS_ENV => Some("7".into()),
            _ => None,
        });
        assert_eq!(custom.chunk_delay, Duration::from_millis(50));
        assert_eq!(custom.max_elapsed, Some(Duration::from_secs(8)));
        assert_eq!(custom.max_chunks, 7);

        // 0ms 是合法的“不复位”；0 块 / 非数字 / 过小的毫秒回落默认值。
        let zero = retention_budget_from(|key| match key {
            RETENTION_CHUNK_DELAY_ENV => Some("0".into()),
            RETENTION_BUDGET_MS_ENV => Some("50".into()),
            RETENTION_BUDGET_CHUNKS_ENV => Some("0".into()),
            _ => None,
        });
        assert_eq!(zero.chunk_delay, Duration::ZERO);
        assert_eq!(zero.max_elapsed, Some(Duration::from_secs(5)));
        assert_eq!(zero.max_chunks, 100);

        let invalid = retention_budget_from(|key| match key {
            RETENTION_CHUNK_DELAY_ENV => Some("not-a-number".into()),
            RETENTION_BUDGET_MS_ENV => Some("also-bad".into()),
            RETENTION_BUDGET_CHUNKS_ENV => Some("-1".into()),
            _ => None,
        });
        assert_eq!(invalid, default);

        // 上限夹取：单条 DDL 也不能把一轮拖成小时级。
        let huge = retention_budget_from(|key| match key {
            RETENTION_CHUNK_DELAY_ENV => Some("999999".into()),
            RETENTION_BUDGET_MS_ENV => Some("999999999".into()),
            RETENTION_BUDGET_CHUNKS_ENV => Some("999999999".into()),
            _ => None,
        });
        assert_eq!(huge.chunk_delay, Duration::from_secs(1));
        assert_eq!(huge.max_elapsed, Some(Duration::from_secs(600)));
        assert_eq!(huge.max_chunks, 100_000);
    }

    /// 调度器入口可启动 / 可取消；首轮逻辑与预算续跑由领域层测试覆盖。
    #[tokio::test]
    async fn retention_spawner_waits_for_indexes_and_is_cancellable() {
        use pierwave_domain::Db;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (ready_tx, ready_rx) = tokio::sync::watch::channel(false);
        let handle = spawn_retention_cleanup(state, ready_rx);
        // 索引未就绪时任务应停在 wait 上，而不是先跑一轮清理。
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!handle.is_finished());
        ready_tx.send(true).unwrap();
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
    }

    /// WAL checkpoint：空库 / 内存库也能安全执行；数据库关闭后只返回错误，
    /// 由任务记 warn，不影响调度器继续运行。
    #[tokio::test]
    async fn wal_checkpoint_round_succeeds_and_reports_closed_pool_as_error() {
        use pierwave_domain::Db;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let report = run_wal_checkpoint(&state).await.unwrap();
        assert_eq!(report.busy, 0, "内存库也应能安全调用：{report:?}");

        state.db.pool.close().await;
        assert!(
            run_wal_checkpoint(&state).await.is_err(),
            "连接池关闭后应返回错误，由 spawner 记 warn"
        );
    }

    /// 调度器入口可启动 / 可取消；周期常量保持 5 分钟。
    #[tokio::test]
    async fn wal_checkpoint_spawner_is_wired_and_cancellable() {
        use pierwave_domain::Db;

        assert_eq!(WAL_CHECKPOINT_INTERVAL, Duration::from_secs(5 * 60));
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let handle = spawn_wal_checkpoint(state);
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
    }

    async fn scheduler_state() -> AppState {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        AppState::new(db, "web/dist")
    }

    async fn seed_user(state: &AppState, username: &str) -> String {
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn seed_suspicious_fetches(state: &AppState, user_id: &str, now: i64) {
        for (index, ip) in ["203.0.113.1", "203.0.113.10", "203.0.113.20"]
            .iter()
            .enumerate()
        {
            repo::subscription_fetches::record(
                &state.db.pool,
                repo::subscription_fetches::NewSubscriptionFetch {
                    user_id,
                    short_code: "code-1",
                    ip: Some(ip),
                    user_agent: Some(
                        "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
                    ),
                    client: "browser",
                    target: "uri",
                    fetched_at: now - 300 + index as i64 * 10,
                },
            )
            .await
            .unwrap();
        }
    }

    async fn seed_pending_event(
        state: &AppState,
        server_id: &str,
        username: &str,
        created_at: i64,
        config_version: i64,
    ) {
        repo::enforcement::insert_pending_event(
            &state.db.pool,
            repo::enforcement::NewEvent {
                kind: "removed",
                user_id: "user-1",
                username,
                server_id,
                server_name: "hk-1",
                reason: "expired",
                message: "待确认的断流事件",
            },
            config_version,
            created_at,
        )
        .await
        .unwrap();
    }

    /// 泄露周期扫描：有 leak 偏好且已绑定 Telegram 的可疑拉取用户入队一次；
    /// 无偏好 / 未绑定者直接跳过；重复扫描与拉取后检查共用 daily dedupe，
    /// 不会重复通知。
    #[tokio::test]
    async fn leak_scan_enqueues_once_for_eligible_user_and_skips_others() {
        let state = scheduler_state().await;
        let now = repo::now();

        let alice = seed_user(&state, "alice").await;
        repo::user_telegram::bind(&state.db.pool, &alice, "chat-alice", None, "zh-CN", now)
            .await
            .unwrap();
        repo::user_telegram::set_pref(&state.db.pool, &alice, "leak", true)
            .await
            .unwrap();
        seed_suspicious_fetches(&state, &alice, now).await;

        // 已绑定但未开启 leak 偏好：跳过。
        let bob = seed_user(&state, "bob").await;
        repo::user_telegram::bind(&state.db.pool, &bob, "chat-bob", None, "zh-CN", now)
            .await
            .unwrap();
        seed_suspicious_fetches(&state, &bob, now).await;

        // 开启了 leak 偏好但未绑定 Telegram：跳过（没有投递目标）。
        let carol = seed_user(&state, "carol").await;
        repo::user_telegram::set_pref(&state.db.pool, &carol, "leak", true)
            .await
            .unwrap();
        seed_suspicious_fetches(&state, &carol, now).await;

        let report = run_leak_alert_scan(&state, now).await.unwrap();
        assert_eq!(
            report.users_scanned, 1,
            "只评估满足条件的候选用户：{report:?}"
        );
        assert_eq!(report.enqueued, 1, "{report:?}");
        assert_eq!(report.errors, 0);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, "leak");
        assert!(rows[0].dedupe_key.starts_with(&format!("leak:{alice}:")));
        assert!(rows[0].payload_json.contains("multiple_ips"));
        assert!(!rows[0].payload_json.contains("203.0.113."));
        for skipped in [&bob, &carol] {
            assert!(
                repo::user_telegram::list_outbox(&state.db.pool, skipped, 10)
                    .await
                    .unwrap()
                    .is_empty(),
                "无偏好/未绑定用户不能产生 outbox 行"
            );
        }

        // 再扫一轮：同一自然日 dedupe_key 已存在，不重复入队。
        let report = run_leak_alert_scan(&state, now).await.unwrap();
        assert_eq!(report.enqueued, 0, "重复扫描必须幂等：{report:?}");
        // 模拟订阅入口拉取后的同一份检查逻辑：同样不重复通知。
        crate::routes::me::check_leak_alert_after_fetch(&state, &alice, now).await;
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice, 10)
                .await
                .unwrap()
                .len(),
            1,
            "fetch 触发与周期扫描共用 daily dedupe"
        );

        // 候选已绑且开偏好、但拉取只有单个 IP：扫描但不误报。
        let dave = seed_user(&state, "dave").await;
        repo::user_telegram::bind(&state.db.pool, &dave, "chat-dave", None, "zh-CN", now)
            .await
            .unwrap();
        repo::user_telegram::set_pref(&state.db.pool, &dave, "leak", true)
            .await
            .unwrap();
        repo::subscription_fetches::record(
            &state.db.pool,
            repo::subscription_fetches::NewSubscriptionFetch {
                user_id: &dave,
                short_code: "code-4",
                ip: Some("198.51.100.7"),
                user_agent: None,
                client: "browser",
                target: "uri",
                fetched_at: now - 60,
            },
        )
        .await
        .unwrap();
        let report = run_leak_alert_scan(&state, now).await.unwrap();
        assert_eq!(report.users_scanned, 2, "{report:?}");
        assert_eq!(report.enqueued, 0, "单 IP 正常拉取不能告警：{report:?}");
        assert!(repo::user_telegram::list_outbox(&state.db.pool, &dave, 10)
            .await
            .unwrap()
            .is_empty());
    }

    /// 跨 UTC+8 零点：同一轮内 `now` 固定，dedupe key 用 `business_date(now)`
    /// （而不是 UTC 日期）；下一轮传入新 `now` 后自然生成新一天的 key。
    /// 游标是按 user_id 的 keyset，只前进不跳过；跨零点继续从旧游标扫完剩余
    /// 用户后，从 None 重新开始的一轮会补齐零点前已扫过的用户（不重不漏）。
    #[tokio::test]
    async fn leak_scan_across_utc8_midnight_uses_business_date_and_never_skips_candidates() {
        let state = scheduler_state().await;
        let at = |timestamp: &str| -> i64 {
            chrono::DateTime::parse_from_rfc3339(timestamp)
                .unwrap()
                .timestamp()
        };
        // 东八区 23:59 与次日 00:30；后者在 UTC 仍是前一天。
        let day1 = at("2026-11-14T23:59:00+08:00");
        let day2 = at("2026-11-15T00:30:00+08:00");
        assert_eq!(time::business_date(day1), "2026-11-14");
        assert_eq!(time::business_date(day2), "2026-11-15");
        assert_ne!(time::business_date(day2), "2026-11-14");

        let mut ids = Vec::new();
        for (index, name) in ["midnight-a", "midnight-b", "midnight-c"]
            .iter()
            .enumerate()
        {
            let user_id = seed_user(&state, name).await;
            repo::user_telegram::bind(
                &state.db.pool,
                &user_id,
                &format!("chat-{index}"),
                None,
                "zh-CN",
                day1,
            )
            .await
            .unwrap();
            repo::user_telegram::set_pref(&state.db.pool, &user_id, "leak", true)
                .await
                .unwrap();
            seed_suspicious_fetches(&state, &user_id, day1).await;
            ids.push(user_id);
        }
        ids.sort();
        let outbox_keys = |user_id: &str| {
            let pool = state.db.pool.clone();
            let user_id = user_id.to_string();
            async move {
                repo::user_telegram::list_outbox(&pool, &user_id, 10)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|row| row.dedupe_key)
                    .collect::<Vec<_>>()
            }
        };

        // 23:59 的残轮从游标 ids[0] 之后继续：剩余两人拿到 day1 的 dedupe key。
        let (report, next) = run_leak_alert_scan_from(&state, day1, Some(&ids[0]))
            .await
            .unwrap();
        assert_eq!(report.users_scanned, 2, "{report:?}");
        assert_eq!(report.enqueued, 2, "{report:?}");
        assert_eq!(next, None, "候选人已扫完，下一轮从 None 开始");
        assert!(outbox_keys(&ids[0]).await.is_empty());
        for user_id in &ids[1..] {
            assert_eq!(
                outbox_keys(user_id).await,
                vec![format!("leak:{user_id}:2026-11-14")]
            );
        }

        // 跨过零点后再从同一游标扫：剩余两人使用新一天的 UTC+8 业务日期。
        let (report, next) = run_leak_alert_scan_from(&state, day2, Some(&ids[0]))
            .await
            .unwrap();
        assert_eq!(report.users_scanned, 2, "{report:?}");
        assert_eq!(report.enqueued, 2, "新的一天必须重新去重并提醒");
        assert_eq!(next, None);
        for user_id in &ids[1..] {
            let keys = outbox_keys(user_id).await;
            assert!(keys.contains(&format!("leak:{user_id}:2026-11-14")));
            assert!(
                keys.contains(&format!("leak:{user_id}:2026-11-15")),
                "零点后新入队必须用 UTC+8 的次日日期：{keys:?}"
            );
        }
        assert!(
            outbox_keys(&ids[0]).await.is_empty(),
            "keyset 不回头，零点前的游标只扫它之后的用户"
        );

        // 从 None 重新开始：补齐零点前未覆盖的 ids[0]，其余人不重复。
        let (report, next) = run_leak_alert_scan_from(&state, day2, None).await.unwrap();
        assert_eq!(report.users_scanned, 3, "{report:?}");
        assert_eq!(
            report.enqueued, 1,
            "只有 ids[0] 尚未拿到 day2 key：{report:?}"
        );
        assert_eq!(next, None);
        assert_eq!(
            outbox_keys(&ids[0]).await,
            vec![format!("leak:{}:2026-11-15", ids[0])]
        );

        // 同一天再扫：daily dedupe 幂等，不再入队。
        let (report, _) = run_leak_alert_scan_from(&state, day2, None).await.unwrap();
        assert_eq!(report.users_scanned, 3, "{report:?}");
        assert_eq!(report.enqueued, 0, "{report:?}");
    }

    /// 周期任务的间隔是 15 分钟；spawner 可启动并可取消（不依赖真实 sleep）。
    #[tokio::test]
    async fn leak_scan_spawner_is_wired_and_cancellable() {
        assert_eq!(LEAK_ALERT_SCAN_INTERVAL, Duration::from_secs(15 * 60));
        let handle = spawn_leak_alert_scan(scheduler_state().await);
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
    }

    /// 待确认断流事件清理：超过 7 天（含旧 Agent version=0）或服务器已删除
    /// 的 pending 标 `expired`；近期且服务器仍在的 pending 保留；重复执行幂等；
    /// applied 列表不被 pending 污染；清理写系统审计且不含用户名。
    #[tokio::test]
    async fn pending_event_sweep_expires_only_stale_or_deleted_servers() {
        let state = scheduler_state().await;
        let now = repo::now();
        let (server, _) = repo::servers::create(&state.db.pool, "hk-1", "10.0.0.1", "external")
            .await
            .unwrap();
        let stale_cutoff = now - repo::enforcement::PENDING_STALE_SECS;

        seed_pending_event(&state, &server.id, "stale-user", stale_cutoff - 1, 2).await;
        seed_pending_event(&state, &server.id, "old-agent-user", stale_cutoff - 10, 0).await;
        seed_pending_event(&state, &server.id, "recent-user", now - 3600, 5).await;
        seed_pending_event(&state, "deleted-server", "gone-user", now - 60, 3).await;
        repo::enforcement::insert_event_at(
            &state.db.pool,
            repo::enforcement::NewEvent {
                kind: "removed",
                user_id: "user-old",
                username: "applied-user",
                server_id: &server.id,
                server_name: "hk-1",
                reason: "exhausted",
                message: "历史已生效事件",
            },
            now - 30 * time::SECONDS_PER_DAY,
        )
        .await
        .unwrap();

        let expired = run_enforcement_pending_sweep(&state, now).await.unwrap();
        assert_eq!(expired, 3, "两个超期（含 version=0）+ 一个已删服务器");

        assert_eq!(
            repo::enforcement::count_pending_events(&state.db.pool)
                .await
                .unwrap(),
            1,
            "近期且服务器仍在的 pending 不能误清"
        );
        assert_eq!(
            repo::enforcement::list_events(&state.db.pool, 10)
                .await
                .unwrap()
                .len(),
            1,
            "pending / expired 不进入 applied 完成日志"
        );
        let pending = repo::enforcement::list_events_by_status(&state.db.pool, "pending", 10)
            .await
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].username, "recent-user");
        assert_eq!(pending[0].config_version, Some(5));
        let expired_rows = repo::enforcement::list_events_by_status(&state.db.pool, "expired", 10)
            .await
            .unwrap();
        assert_eq!(expired_rows.len(), 3);
        assert!(expired_rows.iter().all(|row| row.applied_at == Some(now)));

        // 幂等：再跑一轮不再改动。
        assert_eq!(run_enforcement_pending_sweep(&state, now).await.unwrap(), 0);

        // 近期 pending 只要 Agent 随后确认仍能正常 applied。
        let applied = repo::enforcement::mark_applied_events(&state.db.pool, &server.id, 5)
            .await
            .unwrap();
        assert_eq!(applied.len(), 1);
        assert_eq!(applied[0].username, "recent-user");
        assert_eq!(
            repo::enforcement::count_pending_events(&state.db.pool)
                .await
                .unwrap(),
            0
        );

        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| entry.action == "enforcement_events.expire_stale")
            .expect("缺少待确认事件清理审计");
        let detail = entry.detail.as_ref().unwrap();
        assert_eq!(detail["expired"], 3);
        let serialized = detail.to_string();
        for username in ["stale-user", "old-agent-user", "gone-user"] {
            assert!(!serialized.contains(username), "审计不能含用户名");
        }
    }
}
