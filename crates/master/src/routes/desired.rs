//! 期望态装配：apply、断流 apply 与 Agent 重连补发必须生成**同一份**配置。
//!
//! 几处如果各写一遍（尤其是授权集合 + 凭据派生），重连补发就会和上次 apply
//! 不一致，用户会看到「订阅里有 uuid、服务器配置里没有」。所以收敛到这里。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use axum::http::HeaderMap;

use futures_util::stream::{FuturesUnordered, StreamExt};
use serde_json::Value;

use pierwave_domain::apply::ApplyReport;
use pierwave_domain::certificate;
use pierwave_domain::models::{Certificate, Server};
use pierwave_domain::{
    chains, credentials, engine, hop_transport, protocol, release, repo, time, tunnel_security,
    xray,
};
use pierwave_proto::{
    AgentUpgradePlan, DesiredForward, DesiredNode, ForwardEngine, ForwardProtocol, ManagedFile,
};

use crate::enforcement::RemovalCandidate;
use crate::error::{AppError, AppResult};
use crate::state::{AppState, ApplyEvent};
use crate::tunnel_cert;

use super::public_url::{self, PublicBaseKind};

pub struct DesiredConfig {
    pub xray: Value,
    pub node_count: usize,
    pub grant_count: usize,
    /// 本次配置里有资格的用户（去重）；断流据此判断谁真的被移除了。
    pub granted_user_ids: Vec<String>,
    /// 生成配置时被跳过的节点，每个节点一条中文说明。
    pub warnings: Vec<String>,
    /// 本次要随配置落盘的证书/私钥文件（按证书 id 去重，路径稳定）。
    pub files: Vec<ManagedFile>,
    /// 已启用节点的限速信息；Agent 只认这个列表生成/清理 tc 规则。
    pub nodes: Vec<DesiredNode>,
    /// 已启用的单跳 TCP 转发规则；Agent 按它收敛监听器。
    pub forwards: Vec<DesiredForward>,
    /// 本次因 owner 资格不足或当前套餐限制（额度 / 服务器白名单 / 链模板 /
    /// 模板启用状态）被**临时剔除**的成员规则键（`forward:<id>` /
    /// `chain:<id>`，升序去重）。
    ///
    /// 规则仍留在数据库里；续费/恢复后下一次渲染就不再剔除。断流对账用它与
    /// 上次快照比较，判断是否需要为「只影响转发、不影响 xray」的变化再 apply。
    pub suppressed_rule_ids: Vec<String>,
    /// 本次是否要下发 Agent 升级计划；`None` = 不升级。
    pub agent_upgrade: Option<AgentUpgradePlan>,
    /// 本次发布使用的「用户 → 凭据世代 + 节点集合」快照。
    ///
    /// 订阅渲染在服务器失败 / 待确认时用它展示服务器实际仍在跑的旧凭据，
    /// 而不是数据库里刚轮换、尚未生效的新凭据。
    pub credential_plan: repo::desired::CredentialPlan,
    /// 本次期望态实际选定的 DNS pin（host → IP）。发布成功时随快照保存，
    /// 下一轮渲染在解析集合仍包含旧 pin 时优先保留，避免答案顺序抖动。
    pub pins: BTreeMap<String, String>,
}

/// 成员规则的 DNS 复查：剔除「解析结果命中回环 / 链路本地 / 元数据 / 组播 /
/// 私网」或「解析失败」的规则。缓存/频率由
/// [`crate::target_guard::TargetGuard`] 控制（期望态 apply 时查，心跳不查）。
///
/// 解析失败必须 **fail-closed**（与写路径的「失败拒绝」一致）：解析失败的
/// 规则拿不到可固定的 `resolved_ip`，若继续下发 Agent 会在本地重新解析，
/// 绕开主控的 DNS pin 与私网校验（DNS rebinding）。规则仍留在库里，解析
/// 恢复后下一轮 5 分钟对账发现 suppressed 集合变化并自动重新下发。IP 字面量
/// 由 `TargetGuard` 直接返回，不查 DNS，不受影响。
///
/// 与成员写路径（[`super::forwards::ensure_member_target_allowed`]）同一口径：
/// 主机名同时拒绝私网/共享网段（RFC1918、fc00::/7、100.64/10），字面量
/// RFC1918 / ULA 仍是既有的内网转发用法，只拒绝 forbidden 范围。
async fn member_target_blocked(state: &AppState, host: &str, port: i64) -> Option<String> {
    let host = host.trim();
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let literal_ip = bare.parse::<std::net::IpAddr>().is_ok();
    match state.target_guard.resolve(host, port, false).await {
        crate::target_guard::Resolved::Addresses(addresses) => {
            let blocked = crate::target_guard::first_forbidden(&addresses).or_else(|| {
                if literal_ip {
                    None
                } else {
                    crate::target_guard::first_private(&addresses)
                }
            });
            blocked.map(|ip| {
                tracing::warn!(
                    host,
                    resolved = %ip,
                    "成员规则目标解析到本机/内网/链路本地/元数据/组播地址，本次不下发"
                );
                "目标地址解析到本机 / 内网 / 链路本地 / 元数据 / 组播地址，本次不下发（解析恢复后自动下发）".to_string()
            })
        }
        crate::target_guard::Resolved::Failed(reason) => {
            tracing::warn!(
                host,
                error = %reason,
                "成员规则目标解析失败，本次不下发（不回落 Agent 本地解析；解析恢复后自动下发）"
            );
            Some(
                "目标解析失败，本次不下发（不回落 Agent 本地解析；解析恢复后自动下发）".to_string(),
            )
        }
    }
}

/// host → IP pin 的键：大小写不敏感，裸 host（去掉 IPv6 字面量的方括号）。
///
/// 解析结果只有 host 维度（TargetGuard 缓存也按 host 去重），所以同一 host
/// 的 pin 在端口 / 规则变化后仍可沿用；不同 host 不会互相污染。
fn pin_host_key(host: &str) -> String {
    let host = host.trim();
    let host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    host.to_ascii_lowercase()
}

/// 取解析结果里要固定的那一个地址。
///
/// * 上次真正发布的 old pin 若仍在本次解析集合中，优先保留它：DNS 轮询 /
///   轮换答案顺序、或集合扩大时不会无谓换地址，期望态指纹保持稳定。
/// * 否则优先 IPv4（Agent 连接/探测 v4 优先的既有语义），同族取 IP 字节
///   排序最小的地址（`Ipv4Addr` / `Ipv6Addr` 的 `Ord` 即网络字节序）；
///   只有 IPv6 时仍固定到最小的 IPv6。
///
/// 这里的 old pin 只来自主控上次发布的快照，且必须属于本次解析集合；不会
/// 绕过 `TargetGuard` 的 forbidden / 私网过滤，也不会固定集合外的地址。
fn preferred_pinned_address(
    addresses: &[std::net::IpAddr],
    previous: Option<std::net::IpAddr>,
) -> Option<std::net::IpAddr> {
    if let Some(previous) = previous {
        if addresses.contains(&previous) {
            return Some(previous);
        }
    }
    addresses
        .iter()
        .filter(|address| address.is_ipv4())
        .min()
        .or_else(|| addresses.iter().filter(|address| address.is_ipv6()).min())
        .copied()
}

/// 解析一个转发目标并返回要写进 `resolved_ip` 的 IP 字面量。
///
/// 走 [`TargetGuard`](crate::target_guard::TargetGuard) 的 5 分钟缓存（`fresh =
/// false`），与成员 DNS 复查、同一渲染里其它规则共享解析结果；IP 字面量由
/// `resolve` 直接返回、不发 DNS 查询。解析失败/空结果返回 `None`，绝不编造。
async fn resolve_pinned_ip(
    state: &AppState,
    host: &str,
    port: i64,
    previous: Option<std::net::IpAddr>,
) -> Option<String> {
    match state.target_guard.resolve(host, port, false).await {
        crate::target_guard::Resolved::Addresses(addresses) => {
            preferred_pinned_address(&addresses, previous).map(|address| address.to_string())
        }
        crate::target_guard::Resolved::Failed(reason) => {
            tracing::debug!(
                host,
                error = %reason,
                "转发目标解析失败，resolved_ip 留空，由 Agent 回退原 host 自行解析"
            );
            None
        }
    }
}

/// 在 desired 最终定型前，把每条转发的目标固定到主控解析到的 IP。
///
/// * `targets` 为空（单目标兼容字段）：写 `DesiredForward.resolved_ip`；
/// * `targets` 非空：每个候选写自己的 `ForwardTarget.resolved_ip`，
///   `DesiredForward.resolved_ip` 保持 `None`（单目标字段没有意义）；
/// * 解析失败/为空 → 对应字段留 `None`，Agent 回退原 `host` 自行解析。
///   成员目标在更早的 [`member_target_blocked`] 已按 fail-closed 整条剔除，
///   因此这里留下 `None` 的只剩管理员规则 / 服务器间跳点 / 隧道地址（它们
///   不受成员目标限域，保留既有回退行为）。
/// * 成员目标的私网/元数据校验已在前面按现有写路径口径完成，这里只填地址；
///   管理员规则不做校验、但同样固定解析结果。
///
/// 所有协议版本的 Agent 都填：字段纯增量，旧 Agent 的 serde 忽略未知键并继续
/// 自己解析；新 Agent 见到 `Some` 才用固定的 IP。这样不需要下发版本门禁。
async fn pin_forward_targets(
    state: &AppState,
    forwards: &mut [DesiredForward],
    previous_pins: &BTreeMap<String, std::net::IpAddr>,
) {
    let previous = |host: &str| previous_pins.get(&pin_host_key(host)).copied();
    for forward in forwards {
        if forward.targets.is_empty() {
            forward.resolved_ip = resolve_pinned_ip(
                state,
                &forward.target_host,
                forward.target_port,
                previous(&forward.target_host),
            )
            .await;
        } else {
            forward.resolved_ip = None;
            for target in &mut forward.targets {
                target.resolved_ip =
                    resolve_pinned_ip(state, &target.host, target.port, previous(&target.host))
                        .await;
            }
        }
        if let Some(tunnel) = forward.tunnel.as_mut() {
            pin_tunnel_targets(state, tunnel, previous_pins).await;
        }
    }
}

/// 从已定型的 forwards 收集本次真正写入的 DNS pin（host → IP）。
fn collect_pinned_addresses(forwards: &[DesiredForward]) -> BTreeMap<String, String> {
    fn insert(pins: &mut BTreeMap<String, String>, host: &str, ip: Option<&str>) {
        let Some(ip) = ip else {
            return;
        };
        let key = pin_host_key(host);
        if !key.is_empty() {
            pins.insert(key, ip.to_string());
        }
    }

    let mut pins = BTreeMap::new();
    for forward in forwards {
        if forward.targets.is_empty() {
            insert(
                &mut pins,
                &forward.target_host,
                forward.resolved_ip.as_deref(),
            );
        } else {
            for target in &forward.targets {
                insert(&mut pins, &target.host, target.resolved_ip.as_deref());
            }
        }
        if let Some(tunnel) = forward.tunnel.as_ref() {
            match tunnel.role {
                pierwave_proto::TunnelRole::Dialer => {
                    if let Some((host, _)) = split_remote_host_port(&tunnel.remote) {
                        insert(&mut pins, &host, tunnel.resolved_ip.as_deref());
                    }
                }
                pierwave_proto::TunnelRole::Listener => {
                    if let Some(downstream) = tunnel.downstream.as_ref() {
                        if let Some((host, _)) = split_remote_host_port(&downstream.remote) {
                            insert(&mut pins, &host, downstream.resolved_ip.as_deref());
                        }
                    }
                }
            }
        }
    }
    pins
}

/// 从隧道 `remote` 的 `host:port` 里拆出 host 与端口；IPv6 必须带方括号
/// （主控写 `host_port` 时已经统一成这种形式）。空串/缺端口/非法端口/空
/// host 返回 None，由调用方留 `resolved_ip: None` 让 Agent 回退原 host。
fn split_remote_host_port(remote: &str) -> Option<(String, i64)> {
    let remote = remote.trim();
    if remote.is_empty() {
        return None;
    }
    let (host, port) = if let Some(rest) = remote.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let port = rest[end + 1..].strip_prefix(':')?;
        (host, port)
    } else {
        remote.rsplit_once(':')?
    };
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some((host.to_string(), i64::from(port)))
}

/// 固定隧道每一跳的 `remote` 目标（协议 37）：
///
/// * Dialer：解析 `TunnelSpec.remote` → `TunnelSpec.resolved_ip`；
/// * Listener 且有 `downstream`：解析 `downstream.remote` →
///   `TunnelDownstream.resolved_ip`；
/// * 其余（Listener 无 downstream / 空 remote / 解析失败）留 `None`。
///
/// 与转发目标 pin 同源：走 `target_guard.resolve` 的 5 分钟缓存，优先 IPv4
/// 否则 IPv6，IP 字面量 canonical；`remote` 字符串本身、白名单与 SNI 都不改。
/// 旧 Agent 忽略未知键；新 Agent 见到 `Some` 才用它直连，不设版本门禁。
async fn pin_tunnel_targets(
    state: &AppState,
    tunnel: &mut pierwave_proto::TunnelSpec,
    previous_pins: &BTreeMap<String, std::net::IpAddr>,
) {
    use pierwave_proto::TunnelRole;

    let previous = |host: &str| previous_pins.get(&pin_host_key(host)).copied();
    tunnel.resolved_ip = None;
    if let Some(downstream) = tunnel.downstream.as_mut() {
        downstream.resolved_ip = None;
    }
    match tunnel.role {
        TunnelRole::Dialer => {
            if let Some((host, port)) = split_remote_host_port(&tunnel.remote) {
                tunnel.resolved_ip = resolve_pinned_ip(state, &host, port, previous(&host)).await;
            }
        }
        TunnelRole::Listener => {
            if let Some(downstream) = tunnel.downstream.as_mut() {
                if let Some((host, port)) = split_remote_host_port(&downstream.remote) {
                    downstream.resolved_ip =
                        resolve_pinned_ip(state, &host, port, previous(&host)).await;
                }
            }
        }
    }
}

/// 一次成功下发的产物。
pub struct ApplyOutcome {
    pub version: i64,
    pub warnings: Vec<String>,
    pub delivered: usize,
}

/// 一次写路径 apply 的确认结果。
///
/// `applied=true` 仅在 Agent 回报 `ApplyResult.ok == true` 且版本匹配时成立。
/// 没有在线 Agent 或 ACK 超时都只是 `pending=true`，调用方不得当作成功应用。
#[derive(Debug, Clone)]
pub struct ApplyConfirmation {
    pub version: i64,
    pub warnings: Vec<String>,
    pub delivered: usize,
    pub applied: bool,
    pub pending: bool,
    pub apply_status: Option<String>,
    pub apply_error: Option<String>,
    /// 本次写入实际涉及的服务器及各自版本 / 结论。多服务器写路径（会员资格、
    /// 链）合并成一个响应时，前端靠它逐个轮询直到每台都有结论。
    pub targets: Vec<ApplyTargetConfirmation>,
    /// 多服务器写路径里失败的服务器。会员资格写路径**写库已经成功**，应用
    /// 失败不再变成 502：响应仍是 200 + `applied=false`，这里逐台带出版本 /
    /// 状态 / 原始错误，管理员界面据此展示失败列表与红框。
    pub failures: Vec<ApplyTargetFailure>,
}

/// 多服务器写路径里单台服务器的确认。序列化到写响应的 `apply_targets`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyTargetConfirmation {
    pub server_id: String,
    pub config_version: i64,
    pub apply_status: Option<String>,
    pub apply_error: Option<String>,
}

/// 多服务器写路径里单台服务器的失败。序列化到写响应的 `apply_failures`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyTargetFailure {
    pub server_id: String,
    pub server_name: Option<String>,
    pub config_version: Option<i64>,
    pub apply_status: Option<String>,
    pub apply_error: String,
}

/// 按「服务器 enabled 节点 × 有资格用户」装配完整 Xray 配置。
///
/// 凭据在这里一次性派生（`Grant::new`），`xray::build_config` 保持纯函数。
///
/// `base_url` 是对外可访问的主控地址（由 [`super::public_url::resolve`] 解析），
/// Agent 升级计划里的三个 URL 都用它拼；后台任务没有请求上下文时由同一函数
/// 回落到设置或 [`default_base_url`]。
pub async fn render(state: &AppState, server: &Server, base_url: &str) -> AppResult<DesiredConfig> {
    // 网卡绑定先解析：未上报 / 网卡不存在 / 没有可用地址都必须阻断整台服务器的
    // 下发（返回 400），绝不生成一份监听 0.0.0.0 的「降级」配置。
    let nic_address = crate::nic::resolve(
        &server.name,
        server.nic_name.as_deref(),
        &server.interfaces_json,
    )?;
    let nodes = repo::nodes::list_enabled_by_server(&state.db.pool, &server.id).await?;
    let outbounds = repo::outbounds::list_enabled_by_server(&state.db.pool, &server.id).await?;
    let rules = repo::routing_rules::list_enabled_by_server(&state.db.pool, &server.id).await?;
    let forwards = repo::forwards::list_enabled_by_server(&state.db.pool, &server.id).await?;
    let chains = repo::chains::list_enabled(&state.db.pool).await?;
    let secret = crate::routes::settings::subscription_secret(state).await?;
    let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server.id).await?;

    // 成员自助转发/链只在 owner 仍有资格时下发。先把本次渲染涉及的 owner 去重，
    // 再**一次**批量查资格：规则数量再大也不会变成 N+1。
    let mut owner_ids: Vec<String> = forwards
        .iter()
        .filter_map(|forward| forward.owner_user_id.clone())
        .chain(
            chains
                .iter()
                .filter_map(|chain| chain.chain.owner_user_id.clone()),
        )
        .collect();
    owner_ids.sort();
    owner_ids.dedup();
    let eligible_owners: HashSet<String> = if owner_ids.is_empty() {
        HashSet::new()
    } else {
        match repo::authorization::eligible_owner_ids(&state.db.pool, &owner_ids).await {
            Ok(ids) => ids,
            Err(error) => {
                // 资格查询失败时**保守**处理：本次不下发任何成员规则，但管理员
                // 规则仍照常装配。宁可少下发，也不能让一条成员规则把整台
                // 服务器的期望态拖垮，更不能在资格未知时继续放行。
                tracing::error!(
                    server = %server.name,
                    error = %error,
                    "查询成员规则 owner 资格失败，本次剔除全部成员规则"
                );
                HashSet::new()
            }
        }
    };
    // owner 为 `None` = 管理员创建，不受套餐影响；管理员账号（role=admin）
    // 由 `eligible_owner_ids` 直接视为有资格。
    let owner_allowed = |owner: Option<&str>| match owner {
        None => true,
        Some(owner) => eligible_owners.contains(owner),
    };
    // DNS 复查也只看成员规则：owner 为 `None` 或 owner 是管理员时完全跳过。
    // 资格查询里的管理员集合不可复用（它只返回「有资格」的 id），这里再批量
    // 查一次角色；查不到角色时按成员处理（宁可多复查，不放过成员规则）。
    let admin_owners: HashSet<String> = if owner_ids.is_empty() {
        HashSet::new()
    } else {
        match repo::users::admin_ids(&state.db.pool, &owner_ids).await {
            Ok(ids) => ids,
            Err(error) => {
                tracing::error!(
                    server = %server.name,
                    error = %error,
                    "查询规则 owner 管理员角色失败，本次按成员规则做 DNS 复查"
                );
                HashSet::new()
            }
        }
    };
    let owner_is_admin = |owner: Option<&str>| match owner {
        None => true,
        Some(owner) => admin_owners.contains(owner),
    };
    let member_owner_ids: Vec<String> = owner_ids
        .iter()
        .filter(|owner| !admin_owners.contains(*owner))
        .cloned()
        .collect();
    // 成员套餐逐规则复核：套餐降级 / 服务器白名单收紧 / 模板下架后，创建时
    // 校验过的旧规则不能继续下发。与对账/断流事件共用同一份 domain helper；
    // 查询失败时保守剔除全部成员规则（管理员 / 无属主规则不受影响）。
    let package_blocks: Option<HashMap<String, repo::authorization::MemberRulePackageBlock>> =
        if member_owner_ids.is_empty() {
            Some(HashMap::new())
        } else {
            match repo::authorization::member_rule_package_blocks(
                &state.db.pool,
                &member_owner_ids,
                time::now(),
            )
            .await
            {
                Ok(blocks) => Some(blocks),
                Err(error) => {
                    tracing::error!(
                        server = %server.name,
                        error = %error,
                        "查询成员规则套餐限制失败，本次剔除全部成员规则"
                    );
                    None
                }
            }
        };
    // 返回该成员规则当前被套餐限制的原因；管理员 / 无属主规则恒为 None。
    let package_block = |kind: &str,
                         rule_id: &str,
                         owner: Option<&str>|
     -> Option<repo::authorization::MemberRulePackageBlock> {
        if owner_is_admin(owner) {
            return None;
        }
        let key = repo::authorization::member_rule_key(kind, rule_id);
        match &package_blocks {
            Some(blocks) => blocks.get(&key).copied(),
            None => Some(repo::authorization::MemberRulePackageBlock::PackageCheckUnavailable),
        }
    };
    let mut suppressed_rule_ids: Vec<String> = Vec::new();

    let mut seen = HashSet::new();
    let mut granted_user_ids = Vec::new();
    let mut credential_plan: repo::desired::CredentialPlan = Default::default();
    for pair in &pairs {
        if seen.insert(pair.user_id.as_str()) {
            granted_user_ids.push(pair.user_id.clone());
        }
        let grant = credential_plan.entry(pair.user_id.clone()).or_default();
        grant.version = pair.credential_version;
        grant.nodes.push(pair.node_id.clone());
    }
    for grant in credential_plan.values_mut() {
        grant.nodes.sort();
        grant.nodes.dedup();
    }

    let grants: Vec<xray::Grant> = pairs
        .iter()
        .map(|pair| {
            xray::Grant::limited_with_credential_version(
                &secret,
                &pair.user_id,
                &pair.node_id,
                pair.speed_limit_kbps,
                pair.credential_version,
            )
        })
        .collect();

    // 证书按 id 去重：同一张证书被多个节点/链组引用时只写一份文件。
    // 先一次性查出「节点引用的 + 启用链组引用的」，再决定哪些真的落到本机。
    let node_cert_ids: Vec<String> = {
        let mut ids: Vec<String> = nodes
            .iter()
            .filter_map(|node| node.cert_id.as_deref())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .collect();
        ids.sort();
        ids.dedup();
        ids
    };
    let chain_cert_ids: Vec<String> = {
        let mut ids: Vec<String> = chains
            .iter()
            .filter(|chain| hop_transport::is_tls(&chain.chain.transport))
            .flat_map(|chain| chain.groups.iter())
            .filter(|group| group.group.seq >= 1)
            .filter_map(|group| group.group.cert_id.as_deref())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .collect();
        ids.sort();
        ids.dedup();
        ids
    };
    let mut cert_ids = node_cert_ids.clone();
    cert_ids.extend(chain_cert_ids);
    cert_ids.sort();
    cert_ids.dedup();
    let certificates = repo::certificates::find_by_ids(&state.db.pool, &cert_ids).await?;

    let by_id: HashMap<&str, &Certificate> = certificates
        .iter()
        .map(|cert| (cert.id.as_str(), cert))
        .collect();
    let node_certs: Vec<xray::NodeCertificate> = nodes
        .iter()
        .filter_map(|node| {
            let cert = by_id.get(node.cert_id.as_deref()?.trim())?;
            Some(xray::NodeCertificate {
                node_id: node.id.clone(),
                cert_path: certificate::cert_file_path(&cert.id),
                key_path: certificate::key_file_path(&cert.id),
            })
        })
        .collect();

    let plan = xray::ServerPlan {
        server_name: &server.name,
        nodes: &nodes,
        grants: &grants,
        certs: &node_certs,
        outbounds: &outbounds,
        rules: &rules,
        listen_address: nic_address.as_deref(),
    };
    let (xray, mut warnings) = xray::build_config_checked_with_certs(&plan);
    // 节点告警只用于算「实际生效的节点数」，链告警不能算进去。
    let node_warning_count = warnings.len();

    // tc 只需要 id/tag/port/bandwidth；NULL 与 0 统一成 0（不限），Agent 不解析 Option。
    let desired_nodes: Vec<DesiredNode> = nodes
        .iter()
        .map(|node| DesiredNode {
            id: node.id.clone(),
            tag: node.tag.clone(),
            port: node.port,
            bandwidth_kbps: node.bandwidth_kbps.unwrap_or(0).max(0),
        })
        .collect();

    // 转发走裸 TCP，不需要凭据；只把 Agent 监听必需的四列带下去。
    let mut desired_forwards: Vec<DesiredForward> = Vec::with_capacity(forwards.len());
    for forward in &forwards {
        // 成员自助转发：owner 没有可用套餐 / 已用尽 / 账号停用 → 本次不下发。
        // 规则保留在库里，续费或恢复后下一次 apply 自动回到配置。
        if !owner_allowed(forward.owner_user_id.as_deref()) {
            suppressed_rule_ids.push(repo::authorization::member_rule_key("forward", &forward.id));
            warnings.push(format!(
                "转发「{}」未下发：创建者的套餐不可用或账号已停用（续费/恢复后自动下发）",
                forward.name
            ));
            continue;
        }
        // 套餐降级 / 服务器白名单收紧后，规则仍留在库里但不再下发：按当前
        // forward_allowance 逐条复核额度与 server_id（管理员规则豁免）。
        if let Some(block) = package_block("forward", &forward.id, forward.owner_user_id.as_deref())
        {
            suppressed_rule_ids.push(repo::authorization::member_rule_key("forward", &forward.id));
            warnings.push(format!(
                "转发「{}」未下发：{}（调整套餐/清理超限规则后自动下发）",
                forward.name,
                block.reason()
            ));
            continue;
        }
        // 成员规则在真正下发前复查目标：创建时解析安全、之后 DNS 改指内网时
        // 必须剔除；规则保留在库里，解析恢复后下一次 apply 自动回归。
        if !owner_is_admin(forward.owner_user_id.as_deref()) {
            if let Some(reason) =
                member_target_blocked(state, &forward.target_host, forward.target_port).await
            {
                suppressed_rule_ids
                    .push(repo::authorization::member_rule_key("forward", &forward.id));
                warnings.push(format!("转发「{}」未下发：{reason}", forward.name));
                continue;
            }
        }
        let engine_name = engine::from_db(&forward.engine);
        // tunnel 需要链的 hop/证书/对端信息；独立转发没有这些，必须拒绝而不是
        // 下发一个 engine=tunnel、tunnel=None 的残缺规则。
        if engine::is_tunnel(engine_name) {
            warnings.push(format!(
                "转发「{}」未下发：tunnel 引擎只能用于链",
                forward.name
            ));
            continue;
        }
        // 仅 UDP 需要 Agent 协议 >= 16：旧 Agent 会忽略 protocol 只监听 TCP，
        // 宁可不下发也不能静默降级（保留规则，等 Agent 升级后自动恢复）。
        if let Err(error) = protocol::ensure_forward_agent_supported(
            &forward.protocol,
            server.protocol_version,
            &server.name,
        ) {
            warnings.push(format!("转发「{}」未下发：{}", forward.name, error.message));
            continue;
        }
        // 旧 Agent 不认识 nftables 枚举值：能力未确认时不发，避免整份期望态解析失败。
        if engine::is_nftables(engine_name) && server.nftables_available != Some(true) {
            warnings.push(format!(
                "转发「{}」未下发：服务器没有可用的 nftables（需要安装 nft 并以 root 运行）",
                forward.name
            ));
            continue;
        }
        // PROXY protocol v2：旧 Agent 会静默忽略该字段，历史配置也只能跳过，
        // 绝不发出去让用户误以为落地已经拿到真实 IP。
        if forward.proxy_protocol {
            if let Err(error) = protocol::ensure_forward_proxy_protocol(
                true,
                &forward.protocol,
                engine_name,
                server.protocol_version,
                &server.name,
            ) {
                warnings.push(format!("转发「{}」未下发：{}", forward.name, error.message));
                continue;
            }
        }
        desired_forwards.push(DesiredForward {
            // 独立转发用 `fwd-<uuid>`；链推导用 `chain-<id>-<seq>`，两套前缀不会撞。
            id: pierwave_domain::forwards::desired_id(&forward.id),
            listen_port: forward.listen_port,
            target_host: forward.target_host.clone(),
            target_port: forward.target_port,
            // 先留空，等所有转发都装配完（含链/隧道推导）再统一做 DNS pin。
            resolved_ip: None,
            targets: Vec::new(),
            strategy: Default::default(),
            // 库里的字符串已由写路径校验；读路径用 from_name 兜底旧数据。
            engine: ForwardEngine::from_name(engine_name),
            // 旧 udp 位继续填镜像值：只用于兼容旧 Agent。
            udp: protocol::is_both(&forward.protocol),
            // 读路径以 protocol 为准；非法/空串回落 tcp。
            protocol: ForwardProtocol::from_name(protocol::from_db(&forward.protocol)),
            // 独立转发永远是明文；transport 只属于链。
            listen_transport: None,
            remote_transport: None,
            disable_udp: false,
            proxy_protocol: forward.proxy_protocol,
            listen_host: None,
            tunnel: None,
        });
    }

    // 链推导：只保留落在本服务器上的跳。一条链可能经过多台服务器，
    // 每台服务器只收到「自己这一跳」的 DesiredForward。
    //
    // 加密链的失败是**整链**的：证书缺失/过期/域名不匹、成员服务器能力不满足
    // 时，整条链不进 forwards（也不下发它的证书文件），warning 里写清原因。
    // 绝不为「先跑通」而退回明文。
    let mut file_cert_ids: HashSet<String> = node_cert_ids.iter().cloned().collect();
    // Tunnel 证书与 node/realm 证书可能共用目录，但路径必须唯一；按 path 去重。
    let mut files: Vec<ManagedFile> = Vec::new();
    let mut file_paths: HashSet<String> = HashSet::new();
    for chain in &chains {
        // 成员链：owner 失去资格时整链跳过。必须在证书/隧道材料之前挡住，
        // 否则会为一个不会下发的链签发并落盘证书；续费/恢复后下一次 apply 自动恢复。
        if !owner_allowed(chain.chain.owner_user_id.as_deref()) {
            // 只把「落在本机」的链记进快照：不属于本机的链本来就不产出任何
            // 东西，若也写进本机 suppressed_rules，对账会把它当成永远恢复不了
            // 的差异，每 5 分钟空转一轮。
            let touches_server = chain.groups.iter().any(|group| {
                group
                    .members
                    .iter()
                    .any(|member| member.server_id == server.id)
            });
            if touches_server {
                suppressed_rule_ids.push(repo::authorization::member_rule_key(
                    "chain",
                    &chain.chain.id,
                ));
                warnings.push(format!(
                    "链「{}」未下发：创建者的套餐不可用或账号已停用（续费/恢复后自动下发）",
                    chain.chain.name
                ));
            }
            continue;
        }
        // 套餐降级 / 模板下架：链仍留在库里，但当前 chain_allowance 不再允许
        // 该模板（或模板已停用 / 超出建链额度）时整链不下发。与对账事件共用
        // 同一份逐规则复核结果。
        if let Some(block) = package_block(
            "chain",
            &chain.chain.id,
            chain.chain.owner_user_id.as_deref(),
        ) {
            let touches_server = chain.groups.iter().any(|group| {
                group
                    .members
                    .iter()
                    .any(|member| member.server_id == server.id)
            });
            if touches_server {
                suppressed_rule_ids.push(repo::authorization::member_rule_key(
                    "chain",
                    &chain.chain.id,
                ));
                warnings.push(format!(
                    "链「{}」未下发：{}（调整套餐/清理超限规则后自动下发）",
                    chain.chain.name,
                    block.reason()
                ));
            }
            continue;
        }
        // 成员链的目标同样在每次下发前复查；命中内部地址时整链剔除（规则与
        // 证书材料都保留），解析恢复后自动回归。管理员链完全不受影响。
        if !owner_is_admin(chain.chain.owner_user_id.as_deref()) {
            if let Some(reason) =
                member_target_blocked(state, &chain.chain.target_host, chain.chain.target_port)
                    .await
            {
                let touches_server = chain.groups.iter().any(|group| {
                    group
                        .members
                        .iter()
                        .any(|member| member.server_id == server.id)
                });
                if touches_server {
                    suppressed_rule_ids.push(repo::authorization::member_rule_key(
                        "chain",
                        &chain.chain.id,
                    ));
                    warnings.push(format!("链「{}」未下发：{reason}", chain.chain.name));
                }
                continue;
            }
        }
        // 空成员组对所有引擎都是整链失败：与列表/概览的 blocked 判定同一套
        // 规则，先于引擎分支挡住，避免隧道等专用推导给出不同的原因。
        if let Some(reason) = chains::empty_group_blocked_reason(&chain.chain, &chain.groups) {
            warnings.push(format!(
                "链「{}」未下发：{}（{}）",
                chain.chain.name, reason.message, reason.code
            ));
            continue;
        }
        // 内网地址缺失是整链失败：保存时已经 400，这里再挡一次手工改库 /
        // 后补空地址的情况——绝不把目标静默换回公网地址继续下发。
        if let Some(reason) = chains::internal_address_blocked_reason(&chain.groups) {
            warnings.push(format!(
                "链「{}」未下发：{}",
                chain.chain.name, reason.message
            ));
            continue;
        }
        // 仅 UDP 链要求每一跳的 Agent 协议 >= 16；旧 Agent 会把它悄悄变成 TCP，
        // 整链跳过而不是降级。
        if let Some(reason) = chains::agent_protocol_blocked_reason(&chain.chain, &chain.groups) {
            warnings.push(format!(
                "链「{}」未下发：{}",
                chain.chain.name, reason.message
            ));
            continue;
        }
        // 加权 / 最少连接只有协议 27+ 的 Agent 认识；历史链遇到旧 Agent 时
        // 整链跳过。**绝不**把策略静默降级成轮询（与列表 blocked 同一规则）。
        if let Some(reason) = chains::strategy_blocked_reason(&chain.groups) {
            warnings.push(format!(
                "链「{}」未下发：{}",
                chain.chain.name, reason.message
            ));
            continue;
        }
        // PROXY protocol v2：历史配置遇到旧 Agent / UDP / 非 native 时整链跳过，
        // 绝不发出一个会静默丢掉真实 IP 的配置。
        if let Some(reason) = chains::proxy_protocol_blocked_reason(&chain.chain, &chain.groups) {
            warnings.push(format!(
                "链「{}」未下发：{}（{}）",
                chain.chain.name, reason.message, reason.code
            ));
            continue;
        }
        if engine::is_nftables(&chain.chain.engine) {
            // 多目标：策略矩阵 + Agent >= 29 与保存路径共用同一套判定。
            // 旧版这里一律拒绝所有非入口多成员组，现在支持内核能实现的策略。
            if let Some(reason) = chains::nftables_multi_target_blocked_reason(&chain.groups) {
                warnings.push(format!(
                    "链「{}」未下发：{}",
                    chain.chain.name, reason.message
                ));
                continue;
            }
            let mut unsupported: Vec<&str> = chain
                .groups
                .iter()
                .flat_map(|group| group.members.iter())
                .filter(|member| member.nftables_available != Some(true))
                .map(|member| member.server_name.as_str())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            if !unsupported.is_empty() {
                unsupported.sort_unstable();
                warnings.push(format!(
                    "链「{}」未下发：以下服务器没有可用的 nftables：{}",
                    chain.chain.name,
                    unsupported.join("、")
                ));
                continue;
            }
        }
        // P16 隧道链：自己的 CA/属证书，不走 realm 的 transport 管线。
        // 失败是整链的：能力不满足、材料签发失败都整链跳过，绝不回退明文。
        if engine::is_tunnel(&chain.chain.engine) {
            if let Some(reason) = chains::tunnel_blocked_reason(&chain.chain, &chain.groups) {
                warnings.push(format!(
                    "链「{}」未下发：{}",
                    chain.chain.name, reason.message
                ));
                continue;
            }
            let assets = if tunnel_security::is_noise(&chain.chain.tunnel_security) {
                // Noise/PSK 不读任何证书/CA 文件，也不需要主控签发材料；
                // 跳过 ensure_chain_assets 意味着既不下发文件、也不碰 CA。
                None
            } else {
                match tunnel_cert::ensure_chain_assets(&state.db.pool, &chain.groups, time::now())
                    .await
                {
                    Ok(assets) => Some(assets),
                    Err(error) => {
                        warnings.push(format!(
                            "链「{}」未下发：签发隧道证书失败：{error}",
                            chain.chain.name
                        ));
                        continue;
                    }
                }
            };
            let chain_id = chain.chain.id.clone();
            let derived =
                match super::chains::derive_tunnel_forwards(&chain.chain, &chain.groups, &|seq| {
                    credentials::tunnel_hop_secret_b64(&secret, &chain_id, seq)
                }) {
                    Ok(derived) => derived,
                    Err(error) => {
                        // 推导失败（缺成员/缺下一跳/跳数越界）= 整链不下发；
                        // 绝不降级成更少跳数或让中间跳直连目标。
                        warnings.push(format!(
                            "链「{}」未下发：{}（{}）",
                            chain.chain.name, error.message, error.code
                        ));
                        continue;
                    }
                };
            for (server_id, forward) in derived {
                if server_id != server.id {
                    continue;
                }
                let Some(tunnel) = forward.tunnel.as_ref() else {
                    continue;
                };
                match tunnel.role {
                    pierwave_proto::TunnelRole::Listener => {
                        if let Some(assets) = assets.as_ref() {
                            let Some(cert) = assets.server(&server.id) else {
                                warnings.push(format!(
                                    "链「{}」未下发：服务器 {} 缺少隧道证书",
                                    chain.chain.name, server.name
                                ));
                                break;
                            };
                            let cert_path = tunnel_cert::cert_path(&server.id);
                            if file_paths.insert(cert_path.clone()) {
                                files.push(ManagedFile {
                                    path: cert_path,
                                    content: cert.cert_pem.clone(),
                                    mode: tunnel_cert::CERT_FILE_MODE,
                                });
                            }
                            let key_path = tunnel_cert::key_path(&server.id);
                            if file_paths.insert(key_path.clone()) {
                                files.push(ManagedFile {
                                    path: key_path,
                                    content: cert.key_pem.clone(),
                                    mode: tunnel_cert::KEY_FILE_MODE,
                                });
                            }
                            // 中间跳（Listener + downstream）自己也是 dialer：
                            // 必须同时拿到 CA，否则连不了下一跳。
                            if tunnel.downstream.is_some() {
                                let ca_path = tunnel_cert::ca_path();
                                if file_paths.insert(ca_path.clone()) {
                                    files.push(ManagedFile {
                                        path: ca_path,
                                        content: assets.ca_pem.clone(),
                                        mode: tunnel_cert::CA_FILE_MODE,
                                    });
                                }
                            }
                        }
                        desired_forwards.push(forward);
                    }
                    pierwave_proto::TunnelRole::Dialer => {
                        if let Some(assets) = assets.as_ref() {
                            let ca_path = tunnel_cert::ca_path();
                            if file_paths.insert(ca_path.clone()) {
                                files.push(ManagedFile {
                                    path: ca_path,
                                    content: assets.ca_pem.clone(),
                                    mode: tunnel_cert::CA_FILE_MODE,
                                });
                            }
                        }
                        desired_forwards.push(forward);
                    }
                }
            }
            continue;
        }

        let transports = match chains::plan_from_certificates(
            &chain.chain,
            &chain.groups,
            &by_id,
            time::now(),
        ) {
            Ok(transports) => transports,
            Err(error) => {
                warnings.push(format!(
                    "链「{}」未下发：{}",
                    chain.chain.name, error.message
                ));
                continue;
            }
        };

        // 证书只发给「本机是成员」的组（seq >= 1）：上一跳只需要 SNI 字符串，
        // 不需要证书文件。按 cert_id 去重，节点也引用的证书只写一份。
        for group in &chain.groups {
            if group.group.seq == 0
                || !group
                    .members
                    .iter()
                    .any(|member| member.server_id == server.id)
            {
                continue;
            }
            if let Some(cert_id) = group.group.cert_id.as_deref() {
                file_cert_ids.insert(cert_id.to_string());
            }
        }

        // 空成员组等整链问题由 blocked_reason 先挡住；这里再兜一层：
        // 推导失败只写 warning 并跳过整条链，绝不能下发半条链。
        let derived = match super::chains::derive_forwards_with_transports(
            &chain.chain,
            &chain.groups,
            &transports,
        ) {
            Ok(derived) => derived,
            Err(reason) => {
                warnings.push(format!(
                    "链「{}」未下发：{}（{}）",
                    chain.chain.name, reason.message, reason.code
                ));
                continue;
            }
        };
        for (server_id, forward) in derived {
            if server_id == server.id {
                desired_forwards.push(forward);
            }
        }
    }

    for cert in &certificates {
        if !file_cert_ids.contains(&cert.id) {
            continue;
        }
        let cert_path = certificate::cert_file_path(&cert.id);
        if file_paths.insert(cert_path.clone()) {
            files.push(ManagedFile {
                path: cert_path,
                content: cert.cert_pem.clone(),
                mode: certificate::CERT_FILE_MODE,
            });
        }
        let key_path = certificate::key_file_path(&cert.id);
        if file_paths.insert(key_path.clone()) {
            files.push(ManagedFile {
                path: key_path,
                content: cert.key_pem.clone(),
                mode: certificate::KEY_FILE_MODE,
            });
        }
    }

    // 链路/隧道/独立转发的入口监听同样固定到网卡地址；None 时一个字段都不改。
    pin_forwards_to_nic(&mut desired_forwards, nic_address.as_deref());
    // DNS pin：在期望态最终定型前固定每个目标（含链/隧道的 target_host 与
    // 多目标 targets）。缓存命中同一渲染里的成员 DNS 复查；成员目标解析失败
    // 已在前面 fail-closed 剔除，这里不再为成员目标留下未锁定的转发。
    // 上一次真正发布的 DNS pin 来自快照；若本次解析集合仍包含它，优先保留
    // 旧 pin，resolver 轮换答案顺序 / 集合扩大时不会抖动期望态指纹。
    let previous_pins = repo::desired::get(&state.db.pool, &server.id)
        .await?
        .map(|snapshot| snapshot.pinned_addresses())
        .unwrap_or_default();
    pin_forward_targets(state, &mut desired_forwards, &previous_pins).await;

    suppressed_rule_ids.sort();
    suppressed_rule_ids.dedup();
    let pins = collect_pinned_addresses(&desired_forwards);

    Ok(DesiredConfig {
        xray,
        node_count: nodes.len() - node_warning_count,
        grant_count: grants.len(),
        granted_user_ids,
        warnings,
        files,
        nodes: desired_nodes,
        forwards: desired_forwards,
        suppressed_rule_ids,
        agent_upgrade: upgrade_plan(state, server, base_url),
        credential_plan,
        pins,
    })
}

impl DesiredConfig {
    /// 本次期望态的稳定指纹（xray + forwards，含主控固定的 `resolved_ip`）。
    pub fn fingerprint(&self) -> String {
        desired_fingerprint(&self.xray, &self.forwards)
    }
}

/// 把每条转发的入口监听固定到网卡地址。
///
/// `listen_host` 驱动 native / realm / nftables 的监听；隧道的 `TunnelSpec.listen`
/// 是独立字符串，也要换 host（IPv6 由 [`crate::nic::pin_listen_host`] 补方括号）。
/// `None` 时一个字段都不改，保证未配置网卡的服务器逐字节不变。
fn pin_forwards_to_nic(forwards: &mut [DesiredForward], address: Option<&str>) {
    let Some(address) = address else {
        return;
    };
    for forward in forwards {
        forward.listen_host = Some(address.to_string());
        if let Some(tunnel) = &mut forward.tunnel {
            tunnel.listen = crate::nic::pin_listen_host(&tunnel.listen, address);
        }
    }
}

/// 后台任务没有请求头，按环境变量推出对外地址。
///
/// `PIERWAVE_PUBLIC_URL` 优先（反代后的公网地址），否则退回 `PIERWAVE_ADDR`
/// 的本地监听地址。只在断流/对账这类后台 apply 里用到；HTTP 请求始终用请求头。
pub fn default_base_url() -> String {
    if let Ok(url) = std::env::var("PIERWAVE_PUBLIC_URL") {
        let url = url.trim();
        if !url.is_empty() {
            return url.trim_end_matches('/').to_string();
        }
    }
    match std::env::var("PIERWAVE_ADDR") {
        Ok(addr) if !addr.trim().is_empty() => format!("http://{}", addr.trim()),
        _ => "http://127.0.0.1:8787".into(),
    }
}

/// 心跳上报的 `arch`（`uname -m` 风格）映射到发布目标三元组。
pub(crate) fn target_for_arch(arch: &str) -> Option<&'static str> {
    match arch.trim().to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" | "x86-64" => Some("x86_64-unknown-linux-musl"),
        "aarch64" | "arm64" => Some("aarch64-unknown-linux-musl"),
        _ => None,
    }
}

/// 配置里的默认值既允许短架构名，也允许写完整三元组。
fn configured_target(target: &str) -> Option<&'static str> {
    match target.trim() {
        "x86_64-unknown-linux-musl" => Some("x86_64-unknown-linux-musl"),
        "aarch64-unknown-linux-musl" => Some("aarch64-unknown-linux-musl"),
        other => target_for_arch(other),
    }
}

/// 组装下发的升级计划。
///
/// 三个条件必须同时满足：服务器显式开启、存在目标版本、目标比当前 Agent 版本新。
/// 任何一条不满足都返回 `None`——重复下发是幂等的，但降级/同版本永远不下发。
fn upgrade_plan(state: &AppState, server: &Server, base_url: &str) -> Option<AgentUpgradePlan> {
    if !server.allow_agent_upgrade {
        return None;
    }
    let target = server.agent_target_version.as_deref()?.trim();
    let current = server.agent_version.as_deref()?.trim();
    if !release::is_valid_version(target) || current.is_empty() {
        return None;
    }
    if !release::is_newer(target, current) {
        return None;
    }

    // 心跳带了架构就按服务器的真实架构挑产物；旧 Agent 没带才回落到配置默认值。
    let arch = server.arch.trim();
    let triple = if arch.is_empty() {
        configured_target(&state.agent_release.target)?
    } else {
        target_for_arch(arch)?
    };

    let base = base_url.trim().trim_end_matches('/');
    let base = if base.is_empty() {
        default_base_url()
    } else {
        base.to_string()
    };
    // 纵深防御：Agent 只接受 https 的下载地址。即使库里还留着旧的 pending
    // 目标版本 / 或调用方传进了默认回环 http，也不要下发一个必然被拒的计划。
    if !base.to_ascii_lowercase().starts_with("https://") {
        return None;
    }
    Some(AgentUpgradePlan {
        version: target.to_string(),
        asset_url: format!("{base}/api/agent/release/{target}/pierwave-agent-{triple}"),
        sums_url: format!("{base}/api/agent/release/{target}/SHA256SUMS-{triple}"),
        sig_url: format!("{base}/api/agent/release/{target}/SHA256SUMS-{triple}.sig"),
    })
}

/// 手动 apply 入口：渲染后立即推送（版本号每次 +1，保持既有语义）。
pub async fn apply(state: &AppState, server: &Server, base_url: &str) -> AppResult<ApplyOutcome> {
    apply_locked(state, server, base_url).await
}

/// 持有该服务器发布串行锁的 apply：渲染、bump、快照与广播在同一临界区。
///
/// 渲染前重新读取服务器行：调用方（手动 apply、写队列、升级触发）可能在
/// 拿锁前读到旧行，若期间 `nic_name` / `allow_agent_upgrade` / 目标版本已变，
/// 用旧行渲染会发布一份过期配置。读取失败时退回调用方传入的行（保持既有
/// 测试 / 已删除行路径行为）。
async fn apply_locked(
    state: &AppState,
    server: &Server,
    base_url: &str,
) -> AppResult<ApplyOutcome> {
    let _guard = state.lock_server_publish(&server.id).await;
    let fresh = match repo::servers::find_by_id_opt(&state.db.pool, &server.id).await {
        Ok(Some(fresh)) => fresh,
        Ok(None) => server.clone(),
        Err(error) => {
            tracing::warn!(
                server = %server.name,
                error = %error,
                "apply 前读取服务器失败，使用调用方传入的服务器快照"
            );
            server.clone()
        }
    };
    let desired = render(state, &fresh, base_url).await?;
    publish_locked(state, &fresh, desired).await
}

/// 不推进 `config_version`、不改快照，按当前库状态重新下发一次期望态。
///
/// 用于「升级超时后清空目标版本」：Agent 内存里还留着上一份带
/// `agent_upgrade` 的 plan，必须收到一份当前渲染出的 `DesiredState`（其中
/// `agent_upgrade = None`）才会调用 `observe_desired(None)` 停止重试。
/// 版本号沿用服务器当前的 `config_version`（与重连补发一致），所以不会
/// 因为一次超时收尾而污染配置版本；离线 Agent 重连时也会读到清空后的库。
/// 返回实际投递到的订阅者数（0 = 当前没有在线 Agent，或还没有可下发版本）。
pub async fn republish_current(state: &AppState, server: &Server) -> AppResult<usize> {
    let _guard = state.lock_server_publish(&server.id).await;
    if server.config_version <= 0 {
        return Ok(0);
    }
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let desired = render(state, server, &base_url).await?;
    Ok(state.hub.publish(
        &server.id,
        pierwave_proto::MasterMessage::Desired(pierwave_proto::DesiredState {
            version: server.config_version,
            xray: desired.xray,
            files: desired.files,
            agent_upgrade: desired.agent_upgrade,
            forwards: desired.forwards,
            nodes: desired.nodes,
        }),
    ))
}

/// 写路径用：渲染、下发并等待 Agent 的 `ApplyResult`（版本匹配）。
///
/// 先订阅事件再 publish，避免「推送很快、结果回来时订阅还没建立」的竞态。
/// 没有 Agent（`delivered == 0`）或超时都返回 `pending=true`；Agent 回报
/// 失败时把原始 `ApplyResult.error` 放进 `apply_error`，绝不当成成功应用。
pub async fn apply_and_confirm(
    state: &AppState,
    server: &Server,
    base_url: &str,
    ack_timeout: Duration,
) -> AppResult<ApplyConfirmation> {
    let mut events = state.apply_events.subscribe();
    let outcome = apply(state, server, base_url).await?;
    let mut confirmation = ApplyConfirmation {
        version: outcome.version,
        warnings: outcome.warnings.clone(),
        delivered: outcome.delivered,
        applied: false,
        pending: true,
        apply_status: None,
        apply_error: None,
        targets: vec![ApplyTargetConfirmation {
            server_id: server.id.clone(),
            config_version: outcome.version,
            apply_status: None,
            apply_error: None,
        }],
        failures: Vec::new(),
    };
    if outcome.delivered == 0 || ack_timeout.is_zero() {
        return Ok(confirmation);
    }
    if let Some(event) =
        wait_for_apply_event(&mut events, &server.id, outcome.version, ack_timeout).await
    {
        confirmation.apply_status = Some(event.status.clone());
        if event.status == "ok" {
            confirmation.applied = true;
            confirmation.pending = false;
        } else {
            confirmation.pending = false;
            confirmation.apply_error = Some(
                event
                    .error
                    .unwrap_or_else(|| format!("Agent 应用配置失败（status: {}）", event.status)),
            );
        }
    }
    if let Some(target) = confirmation.targets.first_mut() {
        target.apply_status = confirmation.apply_status.clone();
        target.apply_error = confirmation.apply_error.clone();
    }
    Ok(confirmation)
}

/// 等待匹配服务器与版本的 `ApplyResult` 事件；超时 / 通道关闭返回 `None`。
///
/// 单独抽出便于用暂停时钟覆盖「首次 apply 要 9–11s 才回 ACK」的真实耗时，
/// 不让默认 30s 等待被旧的 8s 上限误伤。
async fn wait_for_apply_event(
    events: &mut tokio::sync::broadcast::Receiver<ApplyEvent>,
    server_id: &str,
    version: i64,
    ack_timeout: Duration,
) -> Option<ApplyEvent> {
    let deadline = tokio::time::Instant::now() + ack_timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Ok(event)) if event.server_id == server_id && event.version == version => {
                return Some(event);
            }
            Ok(Ok(_)) => continue,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

/// 管理员响应 / 展示用的 `apply_error`：去掉内部标记与早期上报样板句，
/// 保留真实原因。DB 里的原文不动。
pub fn display_apply_error(error: &str) -> String {
    pierwave_domain::apply::display_apply_error(error)
}

/// 把写路径的 apply 结果附到响应 JSON：`applied=false` / `apply_pending=true`
/// 时前端不能当作「已成功下发」。
pub fn with_write_fields(mut value: Value, confirmation: &ApplyConfirmation) -> Value {
    value["applied"] = serde_json::json!(confirmation.applied);
    value["apply_pending"] = serde_json::json!(confirmation.pending);
    value["config_version"] = serde_json::json!(confirmation.version);
    value["warnings"] = serde_json::json!(confirmation.warnings);
    value["apply_status"] = serde_json::json!(confirmation.apply_status);
    value["delivered"] = serde_json::json!(confirmation.delivered);
    if let Some(error) = confirmation.apply_error.as_deref() {
        value["apply_error"] = serde_json::json!(display_apply_error(error));
    }
    if !confirmation.targets.is_empty() {
        value["apply_targets"] = serde_json::json!(confirmation
            .targets
            .iter()
            .map(|target| {
                serde_json::json!({
                    "server_id": target.server_id,
                    "config_version": target.config_version,
                    "apply_status": target.apply_status,
                    "apply_error": target
                        .apply_error
                        .as_deref()
                        .map(display_apply_error),
                })
            })
            .collect::<Vec<_>>());
    }
    value["apply_failures"] = serde_json::json!(confirmation
        .failures
        .iter()
        .map(|failure| {
            serde_json::json!({
                "server_id": failure.server_id,
                "server_name": failure.server_name,
                "config_version": failure.config_version,
                "apply_status": failure.apply_status,
                "apply_error": display_apply_error(&failure.apply_error),
            })
        })
        .collect::<Vec<_>>());
    value
}

/// 记录一次「主控侧」的 apply 失败（渲染失败 / base 解析失败 / 队列失败）。
///
/// Agent 回报失败时由 `handle_agent_message` 落库；主控在推送前就失败的情况
/// 同样要把服务器行标成 `failed`，否则节点列表和订阅仍会把它当正常节点。
pub async fn record_local_apply_failure(state: &AppState, server: &Server, message: &str) {
    let report = ApplyReport::from_result(server.config_version, false, Some(message));
    if let Err(error) = repo::servers::save_apply_report(&state.db.pool, &server.id, &report).await
    {
        tracing::error!(
            server = %server.name,
            error = %error,
            "写路径 apply 失败结果落库失败"
        );
    }
}

/// 写路径统一入口：按请求上下文解析 Agent base，排队（合并窗口）并等待结果。
///
/// 窗口内同一台服务器的多次写入只 apply 一次；返回值包含是否真的被 Agent
/// 确认（`applied`）、是否仍在等待（`pending`）与原始 `apply_error`。
pub async fn write_apply(
    state: &AppState,
    headers: &HeaderMap,
    server_id: &str,
) -> AppResult<ApplyConfirmation> {
    state.enforcement.mark_server_dirty(server_id);
    let base = match public_url::resolve_checked(state, headers, PublicBaseKind::Agent).await {
        Ok(base) => base,
        Err(error) => {
            if let Ok(server) = repo::servers::find_by_id(&state.db.pool, server_id).await {
                record_local_apply_failure(state, &server, &error.to_string()).await;
            }
            return Err(error);
        }
    };
    let receiver = state.write_apply.enqueue(state, server_id, &base);
    match receiver.await {
        Ok(Ok(confirmation)) => Ok(confirmation),
        Ok(Err(failure)) => Err(failure.into_app_error()),
        Err(_) => Err(AppError::internal_coded(
            "apply.failed",
            None,
            "下发队列已关闭，无法确认配置应用结果",
        )),
    }
}

/// 单服务器写路径的 lenient 版本：写库已经提交后，apply 失败不能再返回
/// 非 2xx，否则调用方会以为「没改成」而重试（重复创建 / 再删 404）。
///
/// 与 [`write_apply_servers_lenient`] 同一口径：把失败收敛成
/// `applied=false` + `apply_error` / `apply_failures` 的 200 响应；失败批次
/// 仍保留 dirty 标记，写队列会按原有规则自动重试。
pub async fn write_apply_lenient(
    state: &AppState,
    headers: &HeaderMap,
    server_id: &str,
) -> AppResult<ApplyConfirmation> {
    match write_apply(state, headers, server_id).await {
        Ok(confirmation) => Ok(confirmation),
        Err(error) => {
            let (status, apply_error) = match &error {
                AppError::Coded {
                    params: Some(params),
                    ..
                } => (
                    params
                        .get("status")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    params
                        .get("apply_error")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                ),
                _ => (None, None),
            };
            let server = repo::servers::find_by_id(&state.db.pool, server_id)
                .await
                .ok();
            let target = ApplyTargetFailure {
                server_id: server_id.to_string(),
                server_name: server.as_ref().map(|server| server.name.clone()),
                config_version: server.as_ref().map(|server| server.config_version),
                apply_status: Some(status.unwrap_or_else(|| "failed".to_string())),
                apply_error: apply_error.unwrap_or_else(|| error.to_string()),
            };
            Ok(failure_confirmation(Vec::new(), vec![target]))
        }
    }
}

/// 多服务器写路径：每个服务器各自进入同一个合并队列，全部入队后再一起
/// 等待结果（不是 N 次串行 apply）。
///
/// 链的成员可能分属多台服务器；转发/链保存、会员资格（绑卡 / 兑换 /
/// 订单）变更后都走这里，共用同一个 2.5 秒去抖窗口与失败重试语义。
/// 写库已经成功，任何 apply 失败都不再返回 502：逐台收敛成 200 响应的
/// `applied=false` 与 `apply_failures`（版本 / 状态 / 原始错误），调用方不会
/// 因为前端误以为失败而重试、重复消费。失败批次仍保留 dirty 标记与队列自动
/// 重试（确定性失败除外）。
///
/// 返回的确认是各服务器的合并：全部确认才是 `applied=true`，任一 `pending`
/// 就是 `pending=true`，`version` 取最大值，`warnings` 去重合并。空列表返回
/// 一个空确认，调用方仍可套用既有写响应字段。
///
/// 先解析 base 再入队：base 解析失败时按同一口径记录 `apply.render_failed`
/// 类的本地失败，便于服务器列表显示异常。
pub async fn write_apply_servers_lenient(
    state: &AppState,
    headers: &HeaderMap,
    server_ids: &[String],
) -> AppResult<ApplyConfirmation> {
    collect_write_apply_servers(state, headers, server_ids, true).await
}

async fn collect_write_apply_servers(
    state: &AppState,
    headers: &HeaderMap,
    server_ids: &[String],
    tolerate_failures: bool,
) -> AppResult<ApplyConfirmation> {
    if server_ids.is_empty() {
        return Ok(empty_confirmation());
    }
    let base = match public_url::resolve_checked(state, headers, PublicBaseKind::Agent).await {
        Ok(base) => base,
        Err(error) => {
            let mut failures = Vec::new();
            for server_id in server_ids {
                if let Ok(server) = repo::servers::find_by_id(&state.db.pool, server_id).await {
                    record_local_apply_failure(state, &server, &error.to_string()).await;
                    failures.push(ApplyTargetFailure {
                        server_id: server.id.clone(),
                        server_name: Some(server.name.clone()),
                        config_version: Some(server.config_version),
                        apply_status: None,
                        apply_error: error.to_string(),
                    });
                } else {
                    failures.push(ApplyTargetFailure {
                        server_id: server_id.clone(),
                        server_name: None,
                        config_version: None,
                        apply_status: None,
                        apply_error: error.to_string(),
                    });
                }
            }
            if !tolerate_failures {
                return Err(error);
            }
            return Ok(failure_confirmation(Vec::new(), failures));
        }
    };

    let mut seen = HashSet::new();
    let mut receivers = Vec::new();
    let mut enqueued_order = Vec::new();
    for server_id in server_ids {
        if !seen.insert(server_id.as_str()) {
            continue;
        }
        state.enforcement.mark_server_dirty(server_id);
        let receiver = state.write_apply.enqueue(state, server_id, &base);
        enqueued_order.push(server_id.clone());
        receivers.push((server_id.clone(), receiver));
    }

    // 全服 / 多服务器写路径必须有总等待上限：单台 ACK 上限 30s，服务器较多
    // 时串行叠加会超过前端 45s 超时，且写库已经提交却被报成失败。超过上限
    // 只把未完成服务器按 pending 返回；后台批次任务仍继续等待 ACK / 落库 /
    // 重试，前端可轮询服务器的 apply 状态。
    let mut inflight = FuturesUnordered::new();
    let mut outstanding: HashSet<String> = HashSet::new();
    for (server_id, receiver) in receivers {
        outstanding.insert(server_id.clone());
        inflight.push(async move { (server_id, receiver.await) });
    }
    let deadline = tokio::time::Instant::now() + state.apply_batch_wait;
    let mut results = Vec::new();
    let mut timed_out = Vec::new();
    while !inflight.is_empty() {
        match tokio::time::timeout_at(deadline, inflight.next()).await {
            Ok(Some((server_id, result))) => {
                outstanding.remove(&server_id);
                results.push((server_id, result));
            }
            Ok(None) => break,
            Err(_) => {
                timed_out = enqueued_order
                    .iter()
                    .filter(|server_id| outstanding.contains(*server_id))
                    .cloned()
                    .collect();
                break;
            }
        }
    }
    if !timed_out.is_empty() {
        tracing::warn!(
            servers = timed_out.len(),
            wait_ms = state.apply_batch_wait.as_millis(),
            "批量下发等待达到总上限：未完成服务器先返回 pending，后台继续等待 Agent 确认"
        );
    }

    let mut confirmations = Vec::with_capacity(results.len() + timed_out.len());
    let mut failures = Vec::new();
    for (server_id, result) in results {
        match result {
            Ok(Ok(confirmation)) => confirmations.push(confirmation),
            Ok(Err(failure)) => {
                if !tolerate_failures {
                    return Err(failure.into_app_error());
                }
                let target = failure
                    .target
                    .as_deref()
                    .cloned()
                    .unwrap_or_else(|| apply_failure_target(&failure, &server_id));
                failures.push(target);
            }
            Err(_) => {
                let message = "下发队列已关闭，无法确认配置应用结果".to_string();
                if !tolerate_failures {
                    return Err(AppError::internal_coded(
                        "apply.failed",
                        Some(serde_json::json!({ "server_id": server_id })),
                        message,
                    ));
                }
                failures.push(ApplyTargetFailure {
                    server_id,
                    server_name: None,
                    config_version: None,
                    apply_status: None,
                    apply_error: message,
                });
            }
        }
    }
    for server_id in timed_out {
        let row = repo::servers::find_by_id_opt(&state.db.pool, &server_id)
            .await
            .ok()
            .flatten();
        let Some(server) = row else {
            if tolerate_failures {
                failures.push(ApplyTargetFailure {
                    server_id,
                    server_name: None,
                    config_version: None,
                    apply_status: Some("pending".to_string()),
                    apply_error: "等待 Agent 确认达到总上限，服务器已不存在 / server no longer exists while waiting for Agent confirmation".to_string(),
                });
            }
            continue;
        };
        confirmations.push(ApplyConfirmation {
            version: server.config_version,
            warnings: Vec::new(),
            delivered: 0,
            applied: false,
            pending: true,
            apply_status: None,
            apply_error: None,
            targets: vec![ApplyTargetConfirmation {
                server_id,
                config_version: server.config_version,
                apply_status: None,
                apply_error: None,
            }],
            failures: Vec::new(),
        });
    }
    if tolerate_failures {
        Ok(failure_confirmation(confirmations, failures))
    } else {
        Ok(merge_confirmations(confirmations))
    }
}

fn empty_confirmation() -> ApplyConfirmation {
    ApplyConfirmation {
        version: 0,
        warnings: Vec::new(),
        delivered: 0,
        applied: true,
        pending: false,
        apply_status: Some("ok".to_string()),
        apply_error: None,
        targets: Vec::new(),
        failures: Vec::new(),
    }
}

/// 从 `ApplyFailure` 的 params 还原一台服务器的失败信息（结构化字段缺失时
/// 退回 params / message 兜底）。
fn apply_failure_target(
    failure: &crate::write_apply::ApplyFailure,
    server_id: &str,
) -> ApplyTargetFailure {
    let params = failure.params.as_ref();
    ApplyTargetFailure {
        server_id: params
            .and_then(|value| value.get("server_id"))
            .and_then(Value::as_str)
            .unwrap_or(server_id)
            .to_string(),
        server_name: params
            .and_then(|value| value.get("server_name"))
            .and_then(Value::as_str)
            .map(str::to_string),
        config_version: params
            .and_then(|value| value.get("version"))
            .and_then(Value::as_i64),
        apply_status: params
            .and_then(|value| value.get("status"))
            .and_then(Value::as_str)
            .map(str::to_string),
        apply_error: params
            .and_then(|value| value.get("apply_error"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| failure.message.clone()),
    }
}

/// 把成功 / 待确认的确认与失败列表合成为一个 `applied=false` 的响应。
fn failure_confirmation(
    confirmations: Vec<ApplyConfirmation>,
    failures: Vec<ApplyTargetFailure>,
) -> ApplyConfirmation {
    if failures.is_empty() {
        return if confirmations.is_empty() {
            empty_confirmation()
        } else {
            merge_confirmations(confirmations)
        };
    }
    let any_applied = confirmations
        .iter()
        .any(|confirmation| confirmation.applied);
    let mut merged = if confirmations.is_empty() {
        empty_confirmation()
    } else {
        merge_confirmations(confirmations)
    };
    for failure in &failures {
        let already = merged
            .targets
            .iter()
            .any(|target| target.server_id == failure.server_id);
        if !already {
            merged.targets.push(ApplyTargetConfirmation {
                server_id: failure.server_id.clone(),
                config_version: failure.config_version.unwrap_or(0),
                apply_status: failure
                    .apply_status
                    .clone()
                    .or_else(|| Some("failed".to_string())),
                apply_error: Some(failure.apply_error.clone()),
            });
        }
    }
    merged.applied = false;
    merged.version = failures
        .iter()
        .filter_map(|failure| failure.config_version)
        .chain(std::iter::once(merged.version))
        .max()
        .unwrap_or(merged.version);
    merged.apply_status = Some(if any_applied {
        "partial".to_string()
    } else {
        "failed".to_string()
    });
    if merged.apply_error.is_none() {
        merged.apply_error = Some(failures[0].apply_error.clone());
    }
    merged.failures = failures;
    merged
}

/// 会员资格（绑卡 / 解绑 / 续费 / 订单履约 / 兑换）变化后的立即下发。
///
/// 订阅侧直接从数据库读资格、立刻就能看到节点；服务器侧的期望态却要等
/// 30 秒断流去抖（或 5 分钟对账）才会多出 client，于是出现「订阅有节点、
/// 服务器却回 invalid request user id」的窗口。资格是全局的，所有带期望态
/// 的服务器都可能新增/移除用户，所以这里一次性全部入队并按原有 `write_apply`
/// 语义等待 Agent 确认。写库已经成功，所以应用失败不再返回 502：这里走
/// [`write_apply_servers_lenient`]，把失败逐台收敛为 `applied=false` +
/// `apply_failures`，前端（管理员）据此显示失败列表；队列仍保留 dirty 标记
/// 与自动重试（确定性失败跳过）。
pub async fn write_apply_all_servers(
    state: &AppState,
    headers: &HeaderMap,
) -> AppResult<ApplyConfirmation> {
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    // 会员资格写路径同样经过 desired::publish；断流/恢复事件由 publish 统一
    // 按旧快照与本次渲染结果记录，这里不再维护第二套 before/after 逻辑。
    write_apply_servers_lenient(state, headers, &server_ids).await
}

fn merge_confirmations(confirmations: Vec<ApplyConfirmation>) -> ApplyConfirmation {
    if confirmations.len() == 1 {
        return confirmations
            .into_iter()
            .next()
            .unwrap_or(ApplyConfirmation {
                version: 0,
                warnings: Vec::new(),
                delivered: 0,
                applied: true,
                pending: false,
                apply_status: Some("ok".to_string()),
                apply_error: None,
                targets: Vec::new(),
                failures: Vec::new(),
            });
    }
    let targets = confirmations
        .iter()
        .flat_map(|confirmation| confirmation.targets.iter().cloned())
        .collect::<Vec<_>>();
    let version = confirmations
        .iter()
        .map(|confirmation| confirmation.version)
        .max()
        .unwrap_or(0);
    let delivered = confirmations
        .iter()
        .map(|confirmation| confirmation.delivered)
        .sum();
    let applied = confirmations
        .iter()
        .all(|confirmation| confirmation.applied);
    let pending = confirmations
        .iter()
        .any(|confirmation| confirmation.pending);
    let mut warnings = Vec::new();
    for warning in confirmations
        .iter()
        .flat_map(|confirmation| confirmation.warnings.iter())
    {
        if !warnings.contains(warning) {
            warnings.push(warning.clone());
        }
    }
    let apply_status = if confirmations
        .iter()
        .any(|confirmation| confirmation.apply_status.as_deref() == Some("failed"))
    {
        Some("failed".to_string())
    } else if confirmations
        .iter()
        .any(|confirmation| confirmation.apply_status.as_deref() == Some("partial"))
    {
        Some("partial".to_string())
    } else {
        confirmations
            .iter()
            .find_map(|confirmation| confirmation.apply_status.clone())
    };
    let apply_error = confirmations
        .iter()
        .find_map(|confirmation| confirmation.apply_error.clone());
    let failures = confirmations
        .iter()
        .flat_map(|confirmation| confirmation.failures.iter().cloned())
        .collect();
    ApplyConfirmation {
        version,
        warnings,
        delivered,
        applied,
        pending,
        apply_status,
        apply_error,
        targets,
        failures,
    }
}

/// 把已装配的配置推给 Agent，并在 push 成功后 bump `config_version`。
///
/// 这是**唯一**的推送实现：手动 apply、写队列、断流 worker、超时重试都走它，
/// 保证版本号、日志、快照与断流/恢复事件全部按同一条「旧快照 → 新状态」路径
/// 记录，不再有某条发布路径漏写事件。
#[cfg(test)]
pub async fn publish(
    state: &AppState,
    server: &Server,
    desired: DesiredConfig,
) -> AppResult<ApplyOutcome> {
    let _guard = state.lock_server_publish(&server.id).await;
    publish_locked(state, server, desired).await
}

/// 已持有该服务器发布串行锁时使用的发布入口（避免重复加锁死锁）。
pub(crate) async fn publish_locked(
    state: &AppState,
    server: &Server,
    desired: DesiredConfig,
) -> AppResult<ApplyOutcome> {
    publish_with_candidates_locked(state, server, desired, &HashMap::new()).await
}

/// 断流 worker 的发布版本：额外带上候选用户名/原因，用于给已被移除且没有
/// 快照差集的旧路径生成准确的事件文案。其它发布路径传空 map 即可。
///
/// 调用方必须已持有该服务器的发布串行锁（`AppState::lock_server_publish`），
/// 这样渲染、bump、快照与广播在同一临界区里，版本号与广播顺序一致。
pub(crate) async fn publish_with_candidates_locked(
    state: &AppState,
    server: &Server,
    desired: DesiredConfig,
    candidates: &HashMap<String, RemovalCandidate>,
) -> AppResult<ApplyOutcome> {
    let had_prior_version = server.config_version > 0;
    let previous = match repo::desired::get(&state.db.pool, &server.id).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            tracing::warn!(
                server = %server.name,
                error = %error,
                "读取发布前期望态快照失败；本次不补写断流事件"
            );
            None
        }
    };
    let current_users: HashSet<String> = desired.granted_user_ids.iter().cloned().collect();
    let fingerprint = desired.fingerprint();
    let version = repo::servers::bump_config_version(&state.db.pool, &server.id).await?;

    // 先记下这个版本使用的用户凭据世代 / 节点集合：Agent 回报 ok 时据此
    // 提升为「实际运行」快照。写在广播之前，避免快 Agent 的 ApplyResult
    // 早于记录落库。
    let plan_json = serde_json::to_string(&desired.credential_plan).unwrap_or_else(|_| "{}".into());
    if let Err(error) = repo::desired::save_credential_plan(
        &state.db.pool,
        &server.id,
        version,
        &plan_json,
        time::now(),
    )
    .await
    {
        tracing::error!(
            server = %server.name,
            version,
            error = %error,
            "保存订阅凭据发布快照失败"
        );
    }

    // 快照有三份信息：
    // * fingerprint/config_version 判断「期望态有没有变化」——指纹同时覆盖
    //   xray 与 forwards（含 resolved_ip），DNS 固定地址变化才能被对账发现；
    // * granted_users 是下一次对账判断「谁该恢复」的基准；
    // * suppressed_rules 是下一次对账判断「成员规则有没有进入/离开配置」的基准
    //   （供 owner 资格变化与旧快照兼容比较；forwards 本身已在指纹里）。
    // 写失败只影响下一轮对账的精度，不影响本次下发。
    if let Err(error) = repo::desired::save(
        &state.db.pool,
        &server.id,
        repo::desired::SnapshotWrite {
            fingerprint: &fingerprint,
            config_version: version,
            granted_users: &desired.granted_user_ids,
            suppressed_rules: &desired.suppressed_rule_ids,
            pins: &desired.pins,
            updated_at: time::now(),
        },
    )
    .await
    {
        tracing::error!(server = %server.name, error = %error, "保存期望态快照失败");
    }

    let delivered = state.hub.publish(
        &server.id,
        pierwave_proto::MasterMessage::Desired(pierwave_proto::DesiredState {
            version,
            xray: desired.xray,
            files: desired.files,
            agent_upgrade: desired.agent_upgrade,
            forwards: desired.forwards,
            nodes: desired.nodes,
        }),
    );

    // 所有发布路径在这里统一记录「旧快照 → 本次配置」的差集事件。首次发布
    // （旧 config_version=0）不产生事件；其余路径即使调用方已经不在事后
    // 补写，也不会在断流 worker 的去抖窗口内丢掉普通发布造成的断流/恢复。
    if had_prior_version && state.enforcement.enabled() {
        if let Err(error) = crate::enforcement::record_user_transition(
            state,
            server,
            previous.as_ref(),
            &current_users,
            candidates,
            version,
        )
        .await
        {
            tracing::error!(
                server = %server.name,
                version,
                error = %error,
                "发布后写断流/恢复事件失败"
            );
        }
    }

    for warning in &desired.warnings {
        tracing::warn!(server = %server.name, "{warning}");
    }
    tracing::info!(
        server = %server.name,
        version,
        nodes = desired.node_count,
        grants = desired.grant_count,
        skipped = desired.warnings.len(),
        delivered,
        "desired state published"
    );

    Ok(ApplyOutcome {
        version,
        warnings: desired.warnings,
        delivered,
    })
}

/// Agent 回报某版本应用成功：把发布时记录的凭据快照提升为「实际运行」。
///
/// 成功时才切换订阅可用的凭据；找不到该版本的发布记录（例如旧安装或测试里
/// 直接写 apply_status）返回 `false`，订阅沿用旧的失败态过滤。
pub async fn record_applied_credential_plan(
    state: &AppState,
    server_id: &str,
    config_version: i64,
) -> anyhow::Result<bool> {
    repo::desired::record_applied_credential_plan(
        &state.db.pool,
        server_id,
        config_version,
        time::now(),
    )
    .await
}

/// 升级兼容：某个服务器已经没有实际运行快照、但当前状态是「已确认成功」时，
/// 用当前渲染结果补一份快照。
///
/// 迁移 `0101` 之前成功应用过的服务器没有 `desired_credential_plans` /
/// `applied_credential_plans` 记录。升级后第一次重置 / 写入如果先失败，订阅
/// 会缺少可回退的旧凭据。启动时后台与「重置前」调用这个函数，趁数据库仍处于
/// `apply_version == config_version && apply_status == ok` 时把当前（=实际
/// 运行）的用户凭据世代 + 节点集合补进两张表。失败只忽略，留待下一次确认。
pub async fn bootstrap_applied_credential_plan(
    state: &AppState,
    server: &Server,
) -> AppResult<bool> {
    if server.config_version <= 0
        || server.apply_status.as_deref() != Some("ok")
        || server.apply_version != Some(server.config_version)
    {
        return Ok(false);
    }
    if repo::desired::has_applied_credential_plan(&state.db.pool, &server.id).await? {
        return Ok(false);
    }
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    let desired = render(state, server, &base_url).await?;
    let plan_json = serde_json::to_string(&desired.credential_plan).unwrap_or_else(|_| "{}".into());
    repo::desired::save_credential_plan(
        &state.db.pool,
        &server.id,
        server.config_version,
        &plan_json,
        time::now(),
    )
    .await?;
    let recorded = record_applied_credential_plan(state, &server.id, server.config_version).await?;
    if recorded {
        tracing::info!(
            server = %server.name,
            config_version = server.config_version,
            "已为升级前成功应用的服务器回填订阅凭据快照"
        );
    }
    Ok(recorded)
}

/// 启动后回填所有当前确认成功的服务器（升级兼容，后台执行）。
pub async fn bootstrap_all_applied_credential_plans(state: &AppState) {
    let servers = match repo::servers::list(&state.db.pool).await {
        Ok(servers) => servers,
        Err(error) => {
            tracing::warn!(error = %error, "查询服务器失败，跳过订阅凭据快照回填");
            return;
        }
    };
    let mut filled = 0usize;
    for server in servers {
        match bootstrap_applied_credential_plan(state, &server).await {
            Ok(true) => filled += 1,
            Ok(false) => {}
            Err(error) => tracing::warn!(
                server = %server.name,
                error = %error,
                "回填订阅凭据快照失败（忽略，稍后由发布 / 成功结果重新建立）"
            ),
        }
    }
    if filled > 0 {
        tracing::info!(filled, "订阅凭据快照回填完成");
    }
}

/// 渲染结果的稳定指纹（FNV-1a 64 位）。
///
/// 用固定算法而不是 `DefaultHasher`：指纹会落库，跨进程重启后必须还能比较。
pub fn fingerprint(xray: &Value) -> String {
    fnv1a64(&serde_json::to_vec(xray).unwrap_or_default())
}

/// 期望态指纹：xray + forwards（含主控固定的 `resolved_ip`）。
///
/// 只在有转发时把 forwards 追加进哈希输入；没有转发时退回旧的 xray-only
/// 指纹，升级后纯节点服务器不会因为换算法而全部空转一次 apply。有转发的
/// 服务器会因新增 forwards 段（旧快照只含 xray）而重新下发一次，顺带把
/// 新协议字段带给 Agent，之后 DNS 解析结果变化就会换指纹、触发重新下发。
pub fn desired_fingerprint(xray: &Value, forwards: &[DesiredForward]) -> String {
    if forwards.is_empty() {
        return fingerprint(xray);
    }
    let mut bytes = serde_json::to_vec(xray).unwrap_or_default();
    // 分隔字节防止 xray JSON 与 forwards JSON 直接拼接产生歧义。
    bytes.push(0);
    bytes.extend(serde_json::to_vec(forwards).unwrap_or_default());
    fnv1a64(&bytes)
}

fn fnv1a64(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::json;

    use pierwave_domain::Db;

    /// 旧默认 8s 小于 Agent 首次最坏耗时（9–11s）：10s 才回的成功 ACK 会被
    /// 误报成 apply_pending。暂停时钟下验证 30s 上限能收到成功结论。
    #[tokio::test(start_paused = true)]
    async fn slow_first_apply_ack_after_old_eight_second_timeout_still_confirms() {
        let (sender, mut receiver) = tokio::sync::broadcast::channel(4);
        let delay = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let _ = sender.send(ApplyEvent {
                server_id: "server-1".to_string(),
                version: 7,
                status: "ok".to_string(),
                error: None,
            });
        });
        let event = wait_for_apply_event(
            &mut receiver,
            "server-1",
            7,
            crate::state::DEFAULT_APPLY_ACK_TIMEOUT,
        )
        .await
        .expect("10s 才回的成功 ACK 不能被旧 8s 上限误报为超时");
        assert_eq!(event.status, "ok");
        delay.await.unwrap();
    }

    /// 旧默认 8s 确实会错过同一时序（证明上面的用例覆盖的是旧缺陷）。
    #[tokio::test(start_paused = true)]
    async fn eight_second_wait_would_be_a_false_timeout() {
        let (sender, mut receiver) = tokio::sync::broadcast::channel(4);
        let delay = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let _ = sender.send(ApplyEvent {
                server_id: "server-1".to_string(),
                version: 7,
                status: "ok".to_string(),
                error: None,
            });
        });
        assert!(
            wait_for_apply_event(&mut receiver, "server-1", 7, Duration::from_secs(8))
                .await
                .is_none(),
            "旧 8s 上限会先于 10s ACK 超时"
        );
        delay.await.unwrap();
    }

    /// 领域层的加权 / 最少连接门禁与线协议常量必须一致。
    #[test]
    fn domain_chain_strategy_min_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::STRATEGY_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::CHAIN_STRATEGY_PROTOCOL_VERSION),
            "主控门禁与线协议的策略常量必须一致"
        );
    }

    /// 领域层的 nftables 多目标门禁与线协议常量必须一致。
    #[test]
    fn domain_nftables_multi_target_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::NFTABLES_MULTI_TARGET_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::NFTABLES_MULTI_TARGET_PROTOCOL_VERSION),
            "主控门禁与线协议的多目标常量必须一致"
        );
    }

    /// 领域层的多跳门禁与线协议常量必须一致（与 UDP 的同名断言同一目的）。
    #[test]
    fn domain_tunnel_multihop_min_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::TUNNEL_MULTIHOP_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::TUNNEL_MULTIHOP_PROTOCOL_VERSION),
            "主控门禁与线协议的多跳常量必须一致"
        );
    }

    /// 领域层的 Noise+UDP 门禁与线协议常量必须一致。
    #[test]
    fn domain_tunnel_noise_udp_min_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::TUNNEL_NOISE_UDP_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::TUNNEL_NOISE_UDP_PROTOCOL_VERSION),
            "主控门禁与线协议的 Noise+UDP 常量必须一致"
        );
    }

    /// 领域层的隧道安全封装（Noise）门禁与线协议 v20 常量必须一致。
    #[test]
    fn domain_tunnel_security_min_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::TUNNEL_SECURITY_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::TUNNEL_SECURITY_PROTOCOL_VERSION),
            "主控门禁与线协议的 tunnel 安全封装常量必须一致"
        );
    }

    /// 领域层的隧道 UDP 中继门禁与线协议 v21 常量必须一致。
    #[test]
    fn domain_tunnel_udp_min_protocol_matches_wire_constant() {
        assert_eq!(
            pierwave_domain::chains::TUNNEL_UDP_MIN_PROTOCOL_VERSION,
            i64::from(pierwave_proto::TUNNEL_UDP_PROTOCOL_VERSION),
            "主控门禁与线协议的 tunnel UDP 常量必须一致"
        );
    }

    #[test]
    fn fingerprint_is_stable_and_sensitive() {
        let a = json!({"inbounds": [{"tag": "hk-1", "port": 443}]});
        let b = json!({"inbounds": [{"tag": "hk-1", "port": 443}]});
        let c = json!({"inbounds": [{"tag": "hk-1", "port": 8443}]});

        assert_eq!(fingerprint(&a), fingerprint(&b), "同样输入必须同指纹");
        assert_ne!(fingerprint(&a), fingerprint(&c), "端口变化必须换指纹");
        // 固定算法：重启后仍能比较（写死一个期望值防止被误改成随机哈希）。
        assert_eq!(fingerprint(&json!({})), "08f44b07b5901a25");
    }

    /// 造一台带心跳版本的服务器；`target` / `allow` 通过 PATCH 同一套仓储写入。
    async fn fixture(allow: bool, current: &str, target: Option<&str>) -> (AppState, Server) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update(&db.pool, &server.id, None, None, None, Some(allow))
            .await
            .unwrap();
        repo::servers::update_health(
            &db.pool,
            &server.id,
            current,
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        repo::servers::set_agent_target_version(&db.pool, &server.id, target)
            .await
            .unwrap();

        let mut state = AppState::new(db, "web/dist");
        state.agent_release.target = "x86_64-unknown-linux-musl".into();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        (state, server)
    }

    async fn add_member(state: &AppState, username: &str) -> String {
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

    async fn add_admin_user(state: &AppState, username: &str) -> String {
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id
    }

    /// 给用户绑一张卡；返回实例 id（续费/改额度测试用）。
    async fn bind_package(
        state: &AppState,
        user_id: &str,
        quota_bytes: Option<i64>,
        expires_at: Option<i64>,
    ) -> String {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "测试卡".into(),
                quota_bytes,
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
        repo::user_packages::create(
            &state.db.pool,
            user_id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
        .id
    }

    async fn add_owned_forward(
        state: &AppState,
        server_id: &str,
        owner: &str,
        port: i64,
    ) -> String {
        add_owned_forward_to(state, server_id, owner, port, "10.0.0.8").await
    }

    /// 测试夹具：建一个**明确带转发/链规则**的生效套餐并绑定给用户。
    /// 返回 package id（可直接用 set_forward_rules / set_package_templates
    /// 模拟套餐降级、白名单收紧与模板下架）。
    async fn bind_rules_package(
        state: &AppState,
        user_id: &str,
        forward_limit: i64,
        server_ids: &[String],
        chain_limit: i64,
        template_ids: &[String],
    ) -> String {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "规则套餐".into(),
                quota_bytes: Some(100_000),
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
        repo::packages::set_forward_rules(&state.db.pool, &package.id, forward_limit, server_ids)
            .await
            .unwrap();
        repo::chain_templates::set_package_templates(
            &state.db.pool,
            &package.id,
            chain_limit,
            template_ids,
        )
        .await
        .unwrap();
        let package = repo::packages::find_by_id(&state.db.pool, &package.id)
            .await
            .unwrap()
            .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            user_id,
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
        package.id
    }

    /// 测试夹具：直接建成员转发（不自动补套餐规则，供套餐降级/白名单测试用）。
    async fn add_raw_owned_forward(
        state: &AppState,
        server_id: &str,
        owner: &str,
        port: i64,
    ) -> String {
        repo::forwards::create_owned(
            &state.db.pool,
            server_id,
            repo::forwards::NewForward {
                name: format!("{owner}-{port}"),
                listen_port: port,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            owner,
            10,
        )
        .await
        .unwrap()
        .id
    }

    /// 测试夹具：直接建成员链（指定真实模板；不自动补套餐规则）。
    async fn add_raw_owned_chain(
        state: &AppState,
        server_id: &str,
        owner: &str,
        port: i64,
        template_id: &str,
        target_host: &str,
    ) -> String {
        let mut input = chain_input(owner, server_id, port);
        input.target_host = target_host.into();
        repo::chains::create_owned(&state.db.pool, input, template_id, owner, 100)
            .await
            .unwrap()
            .chain
            .id
    }

    /// 测试夹具：给 owner 当前所有套餐实例补上「允许在该服务器转发」的额度，
    /// 让旧用例（只关心 owner 资格 / DNS 复查）里的成员转发仍符合当前套餐。
    /// 没有套餐的 owner 不创建任何放行（保持「无套餐 → 被剔除」语义）。
    async fn grant_forward_allowance(state: &AppState, owner: &str, server_id: &str) {
        for view in repo::user_packages::list_views_by_user(&state.db.pool, owner)
            .await
            .unwrap()
        {
            let Some(package) = repo::packages::find_by_id(&state.db.pool, &view.package_id)
                .await
                .unwrap()
            else {
                continue;
            };
            let mut server_ids = package.forward_server_ids.clone();
            if !server_ids.iter().any(|id| id == server_id) {
                server_ids.push(server_id.to_string());
                server_ids.sort();
            }
            repo::packages::set_forward_rules(
                &state.db.pool,
                &package.id,
                package.forward_limit.max(100),
                &server_ids,
            )
            .await
            .unwrap();
        }
    }

    /// 测试夹具：给 owner 当前所有套餐实例补上某个链模板的额度与白名单。
    async fn grant_chain_template_allowance(state: &AppState, owner: &str, template_id: &str) {
        for view in repo::user_packages::list_views_by_user(&state.db.pool, owner)
            .await
            .unwrap()
        {
            let Some(package) = repo::packages::find_by_id(&state.db.pool, &view.package_id)
                .await
                .unwrap()
            else {
                continue;
            };
            let mut template_ids = package.chain_template_ids.clone();
            if !template_ids.iter().any(|id| id == template_id) {
                template_ids.push(template_id.to_string());
                template_ids.sort();
            }
            repo::chain_templates::set_package_templates(
                &state.db.pool,
                &package.id,
                package.chain_limit.max(100),
                &template_ids,
            )
            .await
            .unwrap();
        }
    }

    /// 测试夹具：建一个真实的启用模板（当前套餐复核要求模板存在且启用）。
    async fn create_test_chain_template(state: &AppState, server_id: &str) -> String {
        let groups = json!([{
            "seq": 0,
            "strategy": "round_robin",
            "server_ids": [server_id],
        }]);
        repo::chain_templates::create(
            &state.db.pool,
            repo::chain_templates::NewChainTemplate {
                name: format!("测试模板-{server_id}"),
                engine: "native".into(),
                security: "tls".into(),
                transport: "none".into(),
                protocol: "tcp".into(),
                groups_json: groups.to_string(),
                enabled: true,
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn add_owned_forward_to(
        state: &AppState,
        server_id: &str,
        owner: &str,
        port: i64,
        target_host: &str,
    ) -> String {
        let forward = repo::forwards::create_owned(
            &state.db.pool,
            server_id,
            repo::forwards::NewForward {
                name: format!("{owner}-{port}"),
                listen_port: port,
                target_host: target_host.into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            owner,
            10,
        )
        .await
        .unwrap();
        grant_forward_allowance(state, owner, server_id).await;
        forward.id
    }

    async fn add_admin_forward(state: &AppState, server_id: &str, port: i64) -> String {
        add_admin_forward_to(state, server_id, port, "10.0.0.9").await
    }

    async fn add_admin_forward_to(
        state: &AppState,
        server_id: &str,
        port: i64,
        target_host: &str,
    ) -> String {
        repo::forwards::create(
            &state.db.pool,
            server_id,
            repo::forwards::NewForward {
                name: format!("admin-{port}"),
                listen_port: port,
                target_host: target_host.into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap()
        .id
    }

    fn chain_input(name: &str, server_id: &str, listen_port: i64) -> repo::chains::NewChain {
        repo::chains::NewChain {
            name: name.into(),
            target_host: "1.1.1.1".into(),
            target_port: 443,
            enabled: true,
            engine: "native".into(),
            protocol: "tcp".into(),
            transport: "none".into(),
            tunnel_security: "tls".into(),
            groups: vec![repo::chains::NewChainGroup {
                name: None,
                strategy: "round_robin".into(),
                cert_id: None,
                public_port: None,
                use_internal_address: false,
                members: vec![repo::chains::NewChainGroupMember {
                    server_id: server_id.to_string(),
                    listen_port,
                    priority: 0,
                    weight: 1,
                }],
            }],
            proxy_protocol: false,
        }
    }

    async fn add_owned_chain(
        state: &AppState,
        server_id: &str,
        owner: &str,
        listen_port: i64,
    ) -> String {
        add_owned_chain_to(state, server_id, owner, listen_port, "1.1.1.1").await
    }

    async fn add_owned_chain_to(
        state: &AppState,
        server_id: &str,
        owner: &str,
        listen_port: i64,
        target_host: &str,
    ) -> String {
        let mut input = chain_input(owner, server_id, listen_port);
        input.target_host = target_host.into();
        let template_id = create_test_chain_template(state, server_id).await;
        let chain = repo::chains::create_owned(&state.db.pool, input, &template_id, owner, 100)
            .await
            .unwrap();
        grant_chain_template_allowance(state, owner, &template_id).await;
        chain.chain.id
    }

    async fn add_admin_chain(state: &AppState, server_id: &str, listen_port: i64) -> String {
        repo::chains::create(
            &state.db.pool,
            chain_input("admin-chain", server_id, listen_port),
        )
        .await
        .unwrap()
        .chain
        .id
    }

    fn desired_forward_ids(desired: &DesiredConfig) -> HashSet<String> {
        desired
            .forwards
            .iter()
            .map(|forward| forward.id.clone())
            .collect()
    }

    fn forward_id(id: &str) -> String {
        pierwave_domain::forwards::desired_id(id)
    }

    fn chain_entry_id(id: &str) -> String {
        pierwave_domain::chains::legacy_forward_id(id, 0)
    }

    /// nftables 规则只在服务器明确上报能力后才进期望态；否则只加 warning。
    #[tokio::test]
    async fn nftables_forward_is_gated_by_agent_capability() {
        let (state, server) = fixture(false, "0.8.0", None).await;
        repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "nft".into(),
                listen_port: 18443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "nftables".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(
            desired.forwards.is_empty(),
            "能力未知时不能把 nftables 枚举发给旧 Agent"
        );
        assert!(
            desired
                .warnings
                .iter()
                .any(|warning| warning.contains("nftables")),
            "{:?}",
            desired.warnings
        );

        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.8.0",
            &repo::servers::HealthSnapshot {
                nftables_available: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(desired.forwards.len(), 1);
        assert_eq!(desired.forwards[0].engine, ForwardEngine::Nftables);
    }

    /// 旧 Agent 的仅 UDP 转发：不下发、给 warning，绝不降级成 TCP。
    #[tokio::test]
    async fn udp_only_forward_is_skipped_for_old_agent() {
        let (state, server) = fixture(false, "0.9.0", None).await;
        assert_eq!(server.protocol_version, None, "fixture 默认未上报");
        repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "仅 UDP".into(),
                listen_port: 18443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "udp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        // 从未上报 / 明确 15：都不下发，也不生成 TCP 规则。
        for version in [None, Some(15)] {
            repo::servers::update_health(
                &state.db.pool,
                &server.id,
                "0.9.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: version,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let server = repo::servers::find_by_id(&state.db.pool, &server.id)
                .await
                .unwrap();
            let desired = render(&state, &server, "https://panel.example.com")
                .await
                .unwrap();
            assert!(
                desired.forwards.is_empty(),
                "version={version:?} 时不能下发（更不能降级成 TCP）：{:?}",
                desired.forwards
            );
            assert!(
                desired
                    .warnings
                    .iter()
                    .any(|warning| warning.contains("升级 Agent")),
                "version={version:?} warnings={:?}",
                desired.warnings
            );
        }

        // 协议 16 起恢复正常下发，协议保持 udp。
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.9.0",
            &repo::servers::HealthSnapshot {
                protocol_version: Some(16),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(desired.forwards.len(), 1);
        assert_eq!(desired.forwards[0].protocol, ForwardProtocol::Udp);
        assert!(!desired.forwards[0].udp, "仅 UDP 不能误标旧镜像位");
    }

    #[tokio::test]
    async fn no_plan_when_switch_is_off() {
        let (state, server) = fixture(false, "0.5.0", Some("0.6.0")).await;
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(desired.agent_upgrade.is_none(), "开关关闭时不能下发升级");
    }

    #[tokio::test]
    async fn no_plan_when_target_is_not_newer() {
        // 同版本
        let (state, server) = fixture(true, "0.6.0", Some("0.6.0")).await;
        assert!(
            render(&state, &server, "https://panel.example.com")
                .await
                .unwrap()
                .agent_upgrade
                .is_none(),
            "同版本不应重复下发"
        );

        // 降级
        let (state, server) = fixture(true, "0.6.0", Some("0.5.0")).await;
        assert!(
            render(&state, &server, "https://panel.example.com")
                .await
                .unwrap()
                .agent_upgrade
                .is_none(),
            "降级不能下发"
        );

        // 目标存在但还没拿到当前版本：无法比较，同样不下发。
        let (state, server) = fixture(true, "", Some("0.6.0")).await;
        assert!(
            render(&state, &server, "https://panel.example.com")
                .await
                .unwrap()
                .agent_upgrade
                .is_none(),
            "当前版本未知时不应下发"
        );
    }

    #[tokio::test]
    async fn plans_upgrade_with_relay_urls_when_enabled_and_newer() {
        let (state, server) = fixture(true, "0.5.0", Some("0.6.0")).await;
        let plan = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap()
            .agent_upgrade
            .expect("开启且更新时必须下发升级计划");

        assert_eq!(plan.version, "0.6.0");
        assert_eq!(
            plan.asset_url,
            "https://panel.example.com/api/agent/release/0.6.0/pierwave-agent-x86_64-unknown-linux-musl"
        );
        assert_eq!(
            plan.sums_url,
            "https://panel.example.com/api/agent/release/0.6.0/SHA256SUMS-x86_64-unknown-linux-musl"
        );
        assert_eq!(
            plan.sig_url,
            "https://panel.example.com/api/agent/release/0.6.0/SHA256SUMS-x86_64-unknown-linux-musl.sig"
        );
    }

    /// Agent 只接受 https 下载地址：默认回环 http（agent_base_url 未配置）
    /// 不能生成升级计划（否则 Agent 会记 pending 直到 900 秒超时）。
    #[tokio::test]
    async fn no_upgrade_plan_for_plaintext_http_base() {
        let (state, server) = fixture(true, "0.5.0", Some("0.6.0")).await;
        let desired = render(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert!(
            desired.agent_upgrade.is_none(),
            "明文 http 不能生成 Agent 升级计划"
        );
    }

    /// 后台 apply 没有请求头：设置里的 `agent_base_url` 必须直接进升级包 URL。
    #[tokio::test]
    async fn configured_agent_base_drives_background_upgrade_urls() {
        let (state, server) = fixture(true, "0.5.0", Some("0.6.0")).await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.com",
        )
        .await
        .unwrap();
        let base = crate::routes::public_url::resolve(
            &state,
            None,
            crate::routes::public_url::PublicBaseKind::Agent,
        )
        .await;
        let plan = render(&state, &server, &base)
            .await
            .unwrap()
            .agent_upgrade
            .expect("开启且更新时必须下发升级计划");
        assert_eq!(
            plan.asset_url,
            "https://panel.example.com/api/agent/release/0.6.0/pierwave-agent-x86_64-unknown-linux-musl"
        );
        assert!(plan
            .sums_url
            .starts_with("https://panel.example.com/api/agent/release/"));
        assert!(plan
            .sig_url
            .starts_with("https://panel.example.com/api/agent/release/"));
    }

    #[tokio::test]
    async fn picks_asset_arch_from_heartbeat() {
        let (state, server) = fixture(true, "0.5.0", Some("0.6.0")).await;
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                arch: "aarch64".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        let plan = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap()
            .agent_upgrade
            .expect("开启且更新时必须下发升级计划");
        assert!(
            plan.asset_url
                .contains("pierwave-agent-aarch64-unknown-linux-musl"),
            "{}",
            plan.asset_url
        );

        // 不认识的架构：宁可不升级，也不能下发一个必然验签失败的产物。
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                arch: "mips".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert!(
            render(&state, &server, "https://panel.example.com")
                .await
                .unwrap()
                .agent_upgrade
                .is_none(),
            "未知架构不能下发升级"
        );
    }

    /// 独立单跳转发与链推导的转发必须合并进同一份 desired.forwards，
    /// 且 id 分别使用 `fwd-` 与 `chain-` 前缀，不能互相覆盖。
    #[tokio::test]
    async fn desired_state_merges_standalone_and_chain_forwards() {
        let (state, server_a) = fixture(false, "", None).await;
        let (server_b, _) = repo::servers::create(&state.db.pool, "jp-1", "10.0.0.2", "external")
            .await
            .unwrap();

        let standalone = repo::forwards::create(
            &state.db.pool,
            &server_a.id,
            repo::forwards::NewForward {
                name: "独立转发".into(),
                listen_port: 8443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        // 两跳链：A:9001 → B:9002 → 1.1.1.1:443。
        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "港-日".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_a.id.clone(),
                            listen_port: 9001,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_b.id.clone(),
                            listen_port: 9002,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(rendered.forwards.len(), 2, "独立 + 链入口共两条");
        let standalone_id = pierwave_domain::forwards::desired_id(&standalone.id);
        let entry_id = pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 0);
        assert_ne!(standalone_id, entry_id, "两种 id 前缀不能冲突");
        let standalone_forward = rendered
            .forwards
            .iter()
            .find(|forward| forward.id == standalone_id)
            .expect("独立转发必须在期望态里");
        assert_eq!(standalone_forward.listen_port, 8443);
        assert_eq!(standalone_forward.target_host, "10.0.0.8");
        assert_eq!(standalone_forward.target_port, 443);

        let entry = rendered
            .forwards
            .iter()
            .find(|forward| forward.id == entry_id)
            .expect("链入口必须出现在第一跳服务器的期望态里");
        assert_eq!(entry.listen_port, 9001);
        assert_eq!(
            entry.target_host, server_b.address,
            "第一跳指向下一跳服务器地址"
        );
        assert_eq!(entry.target_port, 9002);
        assert!(
            entry.targets.is_empty(),
            "单成员组必须继续走兼容字段，下发结果与旧版一致"
        );
        assert_eq!(entry.listen_transport, None, "明文链不能凭空多出 transport");
        assert_eq!(entry.remote_transport, None);
        assert!(!entry.disable_udp, "明文链必须保持全局 use_udp 行为");

        let rendered_b = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(rendered_b.forwards.len(), 1, "第二台服务器只收到自己这一跳");
        let exit = &rendered_b.forwards[0];
        assert_eq!(
            exit.id,
            pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 1)
        );
        assert_eq!(exit.listen_port, 9002);
        assert_eq!(exit.target_host, "1.1.1.1", "最后一跳指向链目标");
        assert_eq!(exit.target_port, 443);
        assert!(exit.targets.is_empty());
        assert_eq!(exit.listen_transport, None, "明文链没有加密端点");
        assert_eq!(exit.remote_transport, None);
        assert!(!exit.disable_udp);
    }

    /// 同一份期望态里多个成员规则指向同一主机名时只解析一次（5 分钟缓存），
    /// 不会按规则数产生 N 次 DNS 查询。
    #[tokio::test]
    async fn desired_state_resolves_each_member_target_once_per_render() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(100_000), None).await;

        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        state.target_guard.set_lookup(move |_host, _port| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Ok(vec!["1.1.1.1".parse().unwrap()]) })
        });

        for index in 0..8 {
            add_owned_forward_to(&state, &server.id, &alice, 22000 + index, "shared.example").await;
        }
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(desired.forwards.len(), 8);
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "同一主机名在一次渲染里只解析一次"
        );
    }

    /// 成员规则的 DNS 复查：目标解析到回环/链路本地/元数据时本次剔除并写
    /// 快照，规则保留；解析恢复后下一次渲染自动回归。管理员规则不受影响。
    #[tokio::test]
    async fn desired_state_suppresses_member_targets_that_resolve_internal_and_recovers() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(100_000), None).await;
        let admin = add_admin_user(&state, "root").await;

        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "rebind.example" => Ok(vec!["127.0.0.1".parse().unwrap()]),
                _ => Ok(vec!["1.1.1.1".parse().unwrap()]),
            };
            Box::pin(async move { result })
        });

        let member_forward =
            add_owned_forward_to(&state, &server.id, &alice, 21001, "rebind.example").await;
        let member_chain =
            add_owned_chain_to(&state, &server.id, &alice, 21002, "rebind.example").await;
        // 管理员：无 owner（管理端创建）与 owner=admin 两种都必须放行。
        let admin_forward = add_admin_forward(&state, &server.id, 21003).await;
        let admin_owned =
            add_owned_forward_to(&state, &server.id, &admin, 21004, "rebind.example").await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(!ids.contains(&pierwave_domain::forwards::desired_id(&member_forward)));
        assert!(!ids.contains(&pierwave_domain::chains::legacy_forward_id(
            &member_chain,
            0
        )));
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&admin_forward)));
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&admin_owned)));
        assert!(desired
            .suppressed_rule_ids
            .contains(&repo::authorization::member_rule_key(
                "forward",
                &member_forward
            )));
        assert!(desired
            .suppressed_rule_ids
            .contains(&repo::authorization::member_rule_key(
                "chain",
                &member_chain
            )));
        let warnings = desired.warnings.join("\n");
        assert!(warnings.contains("本次不下发"), "warnings={warnings}");

        // 解析失败（fail-closed）：成员规则拿不到可固定的 resolved_ip，绝不
        // 继续下发让 Agent 本地解析。规则仍留在库里，并写进剔除快照。
        state
            .target_guard
            .set_lookup(|_host, _port| Box::pin(async { Err(std::io::Error::other("nxdomain")) }));
        let unresolved = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&unresolved);
        assert!(
            !ids.contains(&pierwave_domain::forwards::desired_id(&member_forward)),
            "成员转发解析失败必须暂不下发：{:?}",
            unresolved.forwards
        );
        assert!(
            !ids.contains(&pierwave_domain::chains::legacy_forward_id(
                &member_chain,
                0
            )),
            "成员链解析失败同样整链暂不下发"
        );
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&admin_forward)));
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&admin_owned)));
        assert!(unresolved
            .suppressed_rule_ids
            .contains(&repo::authorization::member_rule_key(
                "forward",
                &member_forward
            )));
        assert!(unresolved
            .suppressed_rule_ids
            .contains(&repo::authorization::member_rule_key(
                "chain",
                &member_chain
            )));
        assert!(
            unresolved
                .warnings
                .iter()
                .any(|warning| warning.contains("目标解析失败")),
            "warnings={:?}",
            unresolved.warnings
        );
        // 解析恢复：同一份库里规则立即回归（无需重建规则）。
        state
            .target_guard
            .set_lookup(|_host, _port| Box::pin(async { Ok(vec!["1.1.1.1".parse().unwrap()]) }));
        let recovered = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&recovered);
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&member_forward)));
        assert!(ids.contains(&pierwave_domain::chains::legacy_forward_id(
            &member_chain,
            0
        )));
        assert!(ids.contains(&pierwave_domain::forwards::desired_id(&admin_forward)));
        assert!(recovered.suppressed_rule_ids.is_empty());
        let recovered_forward = recovered
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&member_forward))
            .unwrap();
        assert_eq!(
            recovered_forward.resolved_ip.as_deref(),
            Some("1.1.1.1"),
            "恢复后必须重新固定解析结果"
        );
    }

    /// fail-closed 不能误伤 IP 字面量：它们由 TargetGuard 直接返回、不查 DNS；
    /// 解析器全部失败时成员 IP 规则照常下发并固定到该字面量；管理员域名规则
    /// 保留既有「解析失败留 None」的回退语义（不受成员限域）。
    #[tokio::test]
    async fn failed_lookup_still_allows_member_ip_literals_and_admin_fallbacks() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(100_000), None).await;
        state
            .target_guard
            .set_lookup(|_host, _port| Box::pin(async { Err(std::io::Error::other("nxdomain")) }));

        let member_literal =
            add_owned_forward_to(&state, &server.id, &alice, 21131, "198.51.100.9").await;
        let member_v6 =
            add_owned_forward_to(&state, &server.id, &alice, 21132, "2001:db8::9").await;
        let member_domain =
            add_owned_forward_to(&state, &server.id, &alice, 21133, "down.example").await;
        let admin_domain =
            add_admin_forward_to(&state, &server.id, 21134, "admin-down.example").await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(
            ids.contains(&forward_id(&member_literal)),
            "IPv4 字面量不应受 DNS 失败影响"
        );
        assert!(
            ids.contains(&forward_id(&member_v6)),
            "IPv6 字面量不应受 DNS 失败影响"
        );
        assert!(!ids.contains(&forward_id(&member_domain)));
        assert_eq!(
            desired.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key(
                "forward",
                &member_domain
            )]
        );
        let literal = desired
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&member_literal))
            .unwrap();
        assert_eq!(literal.resolved_ip.as_deref(), Some("198.51.100.9"));
        let v6 = desired
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&member_v6))
            .unwrap();
        assert_eq!(v6.resolved_ip.as_deref(), Some("2001:db8::9"));
        let admin = desired
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&admin_domain))
            .expect("管理员规则不受成员 fail-closed 限制");
        assert_eq!(admin.resolved_ip, None, "解析失败仍不编造地址");
    }

    /// 解析恢复后下一轮 reconcile 必须自动重新下发（不依赖手动重试或重建）。
    #[tokio::test]
    async fn member_target_resolution_recovery_is_reapplied_by_reconcile() {
        let (state, server) = fixture(false, "", None).await;
        let state = state.with_enforcement(true, std::time::Duration::from_millis(40));
        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(100_000), None).await;
        let host = "flap.example";
        let lookup_ok = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let flag = lookup_ok.clone();
        state.target_guard.set_lookup(move |_host, _port| {
            let ok = flag.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if ok {
                    Ok(vec!["198.51.100.77".parse().unwrap()])
                } else {
                    Err(std::io::Error::other("nxdomain"))
                }
            })
        });
        let owned = add_owned_forward_to(&state, &server.id, &alice, 21141, host).await;

        let outcome = apply(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        let mut subscription = state.hub.subscribe(&server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        // 解析失败 → reconcile 发现 suppressed 集合变化 → 重发（规则消失）。
        lookup_ok.store(false, std::sync::atomic::Ordering::SeqCst);
        state.target_guard.clear_cache();
        crate::enforcement::reconcile_once(&state).await.unwrap();
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("解析失败后对账应重新下发")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert!(
            desired.forwards.is_empty(),
            "解析失败的成员转发不能留在期望态：{:?}",
            desired.forwards
        );

        // 解析恢复 → reconcile 再次重发，规则带着固定地址回归。
        lookup_ok.store(true, std::sync::atomic::Ordering::SeqCst);
        state.target_guard.clear_cache();
        crate::enforcement::reconcile_once(&state).await.unwrap();
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("解析恢复后对账应自动重新下发")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        let restored = desired
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&owned))
            .expect("解析恢复后成员规则应自动回归");
        assert_eq!(restored.resolved_ip.as_deref(), Some("198.51.100.77"));
    }

    /// 独立转发的 engine 必须透传到期望态；缺省（库默认值）是 native。
    #[tokio::test]
    async fn desired_state_carries_forward_engine() {
        let (state, server) = fixture(false, "", None).await;
        let realm_forward = repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "realm 转发".into(),
                listen_port: 8443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "realm".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let native_forward = repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "native 转发".into(),
                listen_port: 9443,
                target_host: "10.0.0.9".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let engine_of = |id: &str| {
            rendered
                .forwards
                .iter()
                .find(|forward| forward.id == pierwave_domain::forwards::desired_id(id))
                .map(|forward| forward.engine)
                .expect("规则必须在期望态里")
        };
        assert_eq!(
            engine_of(&realm_forward.id),
            ForwardEngine::Realm,
            "realm 规则必须带 realm 引擎"
        );
        assert_eq!(
            engine_of(&native_forward.id),
            ForwardEngine::Native,
            "native 规则必须带 native 引擎"
        );
    }

    /// 期望态只带启用的转发；`publish` 必须原样放进 DesiredState.forwards。
    #[tokio::test]
    async fn desired_state_carries_only_enabled_forwards() {
        let (state, server) = fixture(false, "", None).await;
        let enabled = repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "香港中转".into(),
                listen_port: 8443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "已停用".into(),
                listen_port: 9443,
                target_host: "10.0.0.9".into(),
                target_port: 443,
                enabled: false,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(rendered.forwards.len(), 1, "停用规则不能进入期望态");
        assert_eq!(
            rendered.forwards[0].id,
            pierwave_domain::forwards::desired_id(&enabled.id),
            "独立转发在期望态里的 id 必须带 fwd- 前缀"
        );
        assert_eq!(rendered.forwards[0].listen_port, 8443);
        assert_eq!(rendered.forwards[0].target_host, "10.0.0.8");
        assert_eq!(rendered.forwards[0].target_port, 443);

        let mut subscription = state.hub.subscribe(&server.id);
        let outcome = publish(&state, &server, rendered).await.unwrap();
        assert_eq!(outcome.version, 1);

        let message = subscription.receiver.recv().await.unwrap();
        match message {
            pierwave_proto::MasterMessage::Desired(desired) => {
                assert_eq!(
                    desired.forwards,
                    vec![DesiredForward {
                        id: pierwave_domain::forwards::desired_id(&enabled.id),
                        listen_port: 8443,
                        target_host: "10.0.0.8".into(),
                        target_port: 443,
                        resolved_ip: Some("10.0.0.8".into()),
                        targets: Vec::new(),
                        strategy: Default::default(),
                        engine: ForwardEngine::Native,
                        protocol: Default::default(),
                        udp: false,
                        listen_transport: None,
                        remote_transport: None,
                        disable_udp: false,
                        proxy_protocol: false,
                        listen_host: None,
                        tunnel: None,
                    }]
                );
            }
            other => panic!("expected desired state, got {other:?}"),
        }
    }
    /// P16 隧道链：2 跳、成员都上报 tunnel 能力时，期望态必须带
    /// Dialer/Listener 两段 TunnelSpec 与对应证书文件。
    #[tokio::test]
    async fn desired_state_carries_tunnel_chain_specs_and_files() {
        let (state, server_a) = fixture(false, "0.8.0", None).await;
        let (server_b, _) =
            repo::servers::create(&state.db.pool, "jp-tunnel", "10.0.0.2", "external")
                .await
                .unwrap();
        for id in [&server_a.id, &server_b.id] {
            repo::servers::update_health(
                &state.db.pool,
                id,
                "0.8.0",
                &repo::servers::HealthSnapshot {
                    tunnel_available: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let server_a = repo::servers::find_by_id(&state.db.pool, &server_a.id)
            .await
            .unwrap();
        let server_b = repo::servers::find_by_id(&state.db.pool, &server_b.id)
            .await
            .unwrap();

        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "港-日 tunnel".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_a.id.clone(),
                            listen_port: 19401,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_b.id.clone(),
                            listen_port: 19402,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered_a = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        let entry = rendered_a
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 0)
            })
            .expect("入口 Dialer 必须出现在服务器 A 的期望态里");
        assert_eq!(entry.engine, ForwardEngine::Tunnel);
        let dialer = entry.tunnel.as_ref().expect("entry 必须带 tunnel 段");
        assert_eq!(dialer.role, pierwave_proto::TunnelRole::Dialer);
        assert_eq!(
            dialer.security,
            pierwave_proto::TunnelSecurity::Tls,
            "显式 tls 链必须下发 TLS 模式"
        );
        assert_eq!(dialer.listen, "0.0.0.0:19401");
        assert_eq!(dialer.remote, "10.0.0.2:19402");
        assert_eq!(
            dialer.resolved_ip.as_deref(),
            Some("10.0.0.2"),
            "协议 37：Dialer 的 remote 是 IP 字面量也要写 canonical pin"
        );
        assert_eq!(dialer.ca_pem_path, "/usr/local/etc/pierwave/tunnel/ca.pem");
        assert!(!dialer.hop_secret.is_empty());
        assert_eq!(
            dialer.allowed_targets,
            vec![
                pierwave_proto::TunnelTargetRule {
                    host: "10.0.0.2".into(),
                    ports: Some((19402, 19402)),
                },
                pierwave_proto::TunnelTargetRule {
                    host: "1.1.1.1".into(),
                    ports: Some((443, 443)),
                },
            ],
            "Dialer 先用白名单约束 remote，再请求链目标"
        );
        assert!(
            rendered_a
                .files
                .iter()
                .any(|file| file.path.ends_with("/tunnel/ca.pem") && file.mode == 0o644),
            "Dialer 必须拿到 0644 的 ca.pem: {:?}",
            rendered_a.files
        );

        let rendered_b = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        let exit = rendered_b
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 1)
            })
            .expect("出口 Listener 必须出现在服务器 B 的期望态里");
        let listener = exit.tunnel.as_ref().expect("exit 必须带 tunnel 段");
        assert_eq!(listener.role, pierwave_proto::TunnelRole::Listener);
        assert_eq!(
            listener.security,
            pierwave_proto::TunnelSecurity::Tls,
            "TLS 链的 Listener 也必须下发 TLS 模式"
        );
        assert_eq!(listener.listen, "0.0.0.0:19402");
        assert!(listener.remote.is_empty());
        assert_eq!(
            listener.cert_pem_path,
            format!("/usr/local/etc/pierwave/tunnel/{}.pem", server_b.id)
        );
        assert_eq!(
            listener.key_pem_path,
            format!("/usr/local/etc/pierwave/tunnel/{}.key", server_b.id)
        );
        let cert_file = rendered_b
            .files
            .iter()
            .find(|file| file.path == listener.cert_pem_path)
            .expect("Listener 必须拿到属证书");
        assert_eq!(cert_file.mode, 0o600);
        assert!(cert_file.content.starts_with("-----BEGIN CERTIFICATE-----"));
        let key_file = rendered_b
            .files
            .iter()
            .find(|file| file.path == listener.key_pem_path)
            .expect("Listener 必须拿到私钥");
        assert_eq!(key_file.mode, 0o600);
        assert!(key_file.content.contains("PRIVATE KEY"));
        assert!(
            rendered_b
                .files
                .iter()
                .all(|file| !file.path.ends_with("/ca.pem")),
            "Listener 不需要 CA 文件: {:?}",
            rendered_b.files
        );

        // 两侧 hop_secret 必须一致且等于文档里的派生。
        assert_eq!(dialer.hop_secret, listener.hop_secret);
        let secret = credentials::master_secret(&state.db.pool, state.db.secret_key())
            .await
            .unwrap();
        let expected = base64::engine::general_purpose::STANDARD
            .encode(credentials::tunnel_hop_secret(&secret, &chain.chain.id, 1));
        assert_eq!(dialer.hop_secret, expected);

        // 2 跳配置除协议 37 的 `resolved_ip` 外与改动前逐字段一致：
        // `downstream` 与 Listener 的 `resolved_ip` 为 None 时根本不出现键。
        assert!(dialer.downstream.is_none());
        assert!(listener.downstream.is_none());
        let dialer_json = serde_json::to_value(dialer).unwrap();
        assert_eq!(
            dialer_json,
            serde_json::json!({
                "role": "dialer",
                "hop_id": format!("{}:1", chain.chain.id),
                "listen": "0.0.0.0:19401",
                "remote": "10.0.0.2:19402",
                "security": "tls",
                "cert_pem_path": "",
                "key_pem_path": "",
                "ca_pem_path": "/usr/local/etc/pierwave/tunnel/ca.pem",
                "hop_secret": expected,
                "allowed_targets": [
                    { "host": "10.0.0.2", "ports": [19402, 19402] },
                    { "host": "1.1.1.1", "ports": [443, 443] },
                ],
                "udp": false,
                "resolved_ip": "10.0.0.2",
            }),
            "2 跳 Dialer 的线协议字段除新增 resolved_ip 外必须与升级前一致"
        );
        assert!(
            dialer_json.get("downstream").is_none(),
            "2 跳配置不能出现 downstream 键"
        );
        let listener_json = serde_json::to_value(listener).unwrap();
        assert_eq!(
            listener_json,
            serde_json::json!({
                "role": "listener",
                "hop_id": format!("{}:1", chain.chain.id),
                "listen": "0.0.0.0:19402",
                "remote": "",
                "security": "tls",
                "cert_pem_path": format!("/usr/local/etc/pierwave/tunnel/{}.pem", server_b.id),
                "key_pem_path": format!("/usr/local/etc/pierwave/tunnel/{}.key", server_b.id),
                "ca_pem_path": "",
                "hop_secret": expected,
                "allowed_targets": [
                    { "host": "1.1.1.1", "ports": [443, 443] },
                ],
                "udp": false,
            }),
            "2 跳 Listener 的线协议字段必须与升级前完全一致"
        );
        assert!(
            listener_json.get("downstream").is_none(),
            "2 跳配置不能出现 downstream 键"
        );
    }

    /// nftables 链的多目标：新 Agent 必须收到 2 个 targets + 策略；
    /// 旧 Agent（协议 28）整链跳过并给 warning，绝不降级成单目标。
    #[tokio::test]
    async fn nftables_chain_multi_target_is_delivered_only_to_new_agents() {
        let (state, server_a) = fixture(false, "", None).await;
        let (server_b, _) = repo::servers::create(&state.db.pool, "jp-1", "10.0.0.2", "external")
            .await
            .unwrap();
        let (server_c, _) = repo::servers::create(&state.db.pool, "jp-2", "10.0.0.3", "external")
            .await
            .unwrap();

        for server in [&server_a, &server_b, &server_c] {
            repo::servers::update_health(
                &state.db.pool,
                &server.id,
                "0.13.4",
                &repo::servers::HealthSnapshot {
                    nftables_available: Some(true),
                    protocol_version: Some(29),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }

        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "nft 多目标".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "nftables".into(),
                protocol: "both".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_a.id.clone(),
                            listen_port: 9001,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![
                            repo::chains::NewChainGroupMember {
                                server_id: server_b.id.clone(),
                                listen_port: 9002,
                                priority: 0,
                                weight: 1,
                            },
                            repo::chains::NewChainGroupMember {
                                server_id: server_c.id.clone(),
                                listen_port: 9003,
                                priority: 1,
                                weight: 1,
                            },
                        ],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let server_a = repo::servers::find_by_id(&state.db.pool, &server_a.id)
            .await
            .unwrap();
        let rendered = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        let entry = rendered
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 0)
            })
            .expect("链入口必须在期望态里");
        assert_eq!(entry.engine, ForwardEngine::Nftables);
        assert_eq!(entry.strategy, pierwave_proto::ForwardStrategy::RoundRobin);
        assert_eq!(entry.targets.len(), 2, "多目标必须原样下发，不能只发第一个");
        assert_eq!(entry.targets[0].host, "10.0.0.2");
        assert_eq!(entry.targets[1].host, "10.0.0.3");
        assert_eq!(entry.targets[0].weight, 1);

        // 旧 Agent：整链跳过 + warning，绝不能降级成单目标。
        repo::servers::update_health(
            &state.db.pool,
            &server_c.id,
            "0.13.4",
            &repo::servers::HealthSnapshot {
                nftables_available: Some(true),
                protocol_version: Some(28),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server_a = repo::servers::find_by_id(&state.db.pool, &server_a.id)
            .await
            .unwrap();
        let rendered = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| !forward.id.starts_with(&format!(
                    "{}{}",
                    pierwave_domain::chains::FORWARD_ID_PREFIX,
                    chain.chain.id
                ))),
            "旧 Agent 不能收到这条链的任何一跳（更不能降级成单目标）：{:?}",
            rendered.forwards
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("nftables 多目标选路")),
            "{:?}",
            rendered.warnings
        );
    }

    /// tunnel 链在成员能力未知时必须整链跳过（render 层门禁），并给出 warning。
    #[tokio::test]
    async fn tunnel_chain_is_skipped_when_capability_is_unknown() {
        let (state, server_a) = fixture(false, "0.8.0", None).await;
        let (server_b, _) = repo::servers::create(&state.db.pool, "jp-old", "10.0.0.2", "external")
            .await
            .unwrap();
        // 只有 A 明确支持；B 保持 NULL（旧 Agent）。
        repo::servers::update_health(
            &state.db.pool,
            &server_a.id,
            "0.8.0",
            &repo::servers::HealthSnapshot {
                tunnel_available: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let server_a = repo::servers::find_by_id(&state.db.pool, &server_a.id)
            .await
            .unwrap();

        repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "旧 Agent".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_a.id.clone(),
                            listen_port: 19401,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_b.id.clone(),
                            listen_port: 19402,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        assert!(
            rendered.forwards.is_empty(),
            "能力未知时整链不能下发: {:?}",
            rendered.forwards
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("tunnel") && warning.contains("不支持")),
            "{:?}",
            rendered.warnings
        );
    }

    async fn set_interfaces(state: &AppState, server_id: &str, interfaces: &str) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json: interfaces.to_string(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    fn sample_node() -> repo::nodes::NewNode {
        repo::nodes::NewNode {
            tag: Some("vless-1".into()),
            name: "vless-1".into(),
            protocol: "vless".into(),
            transport: "tcp".into(),
            security: "none".into(),
            port: 443,
            public_port: None,
            config_json: r#"{"settings":{"clients":[],"decryption":"none"}}"#.into(),
            enabled: true,
            cert_id: None,
            bandwidth_kbps: None,
            tags: Vec::new(),
            region: None,
        }
    }

    /// 网卡地址同时注入 xray（入站 listen / 出站 sendThrough）与转发 listen_host。
    #[tokio::test]
    async fn nic_address_pins_xray_and_forward_listen_addresses() {
        let (state, server) = fixture(false, "0.9.5", None).await;
        repo::nodes::create(&state.db.pool, &server.id, sample_node())
            .await
            .unwrap();
        repo::forwards::create(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "入口".into(),
                listen_port: 18443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        set_interfaces(
            &state,
            &server.id,
            r#"[{"name":"eth0","addresses":["10.0.0.2","2001:db8::2"]}]"#,
        )
        .await;
        repo::servers::set_nic_name(&state.db.pool, &server.id, Some("eth0"))
            .await
            .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        let node = inbounds
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .unwrap();
        assert_eq!(node["listen"], "10.0.0.2");
        let api = inbounds
            .iter()
            .find(|inbound| inbound["tag"] == "api")
            .unwrap();
        assert_eq!(api["listen"], "127.0.0.1", "API 入站永远只绑回环");
        for outbound in desired.xray["outbounds"].as_array().unwrap() {
            assert_eq!(
                outbound["streamSettings"]["sockopt"]["sendThrough"], "10.0.0.2",
                "每个出站都必须走网卡：{}",
                outbound["tag"]
            );
        }
        assert_eq!(desired.forwards.len(), 1);
        assert_eq!(
            desired.forwards[0].listen_host.as_deref(),
            Some("10.0.0.2"),
            "独立转发的监听地址也必须固定到网卡"
        );
    }

    /// 隧道 listen 是独立字符串：IPv6 要补方括号；None 时一个字段都不许改。
    #[test]
    fn pin_forwards_to_nic_handles_tunnel_listen_and_legacy_none() {
        let tunnel = pierwave_proto::TunnelSpec {
            role: pierwave_proto::TunnelRole::Listener,
            hop_id: "hop-1".into(),
            listen: "0.0.0.0:19401".into(),
            remote: String::new(),
            security: pierwave_proto::TunnelSecurity::Tls,
            cert_pem_path: String::new(),
            key_pem_path: String::new(),
            ca_pem_path: String::new(),
            hop_secret: String::new(),
            allowed_targets: Vec::new(),
            udp: false,
            downstream: None,
            resolved_ip: None,
        };
        let make = |tunnel: Option<pierwave_proto::TunnelSpec>| DesiredForward {
            id: "fwd-1".into(),
            listen_port: 19401,
            target_host: "10.0.0.8".into(),
            target_port: 443,
            resolved_ip: None,
            targets: Vec::new(),
            strategy: Default::default(),
            engine: ForwardEngine::Tunnel,
            udp: false,
            protocol: ForwardProtocol::Tcp,
            listen_transport: None,
            remote_transport: None,
            listen_host: None,
            disable_udp: false,
            proxy_protocol: false,
            tunnel,
        };
        let legacy = make(Some(tunnel.clone()));
        let mut pinned = vec![legacy.clone()];
        pin_forwards_to_nic(&mut pinned, Some("2001:db8::2"));
        assert_eq!(pinned[0].listen_host.as_deref(), Some("2001:db8::2"));
        assert_eq!(
            pinned[0].tunnel.as_ref().unwrap().listen,
            "[2001:db8::2]:19401"
        );

        let mut untouched = vec![legacy.clone()];
        pin_forwards_to_nic(&mut untouched, None);
        assert_eq!(untouched, vec![legacy], "没有网卡时转发必须逐字段不变");
    }

    /// 网卡没有可用地址：整台服务器阻断，错误里写清原因，绝不回退 0.0.0.0。
    #[tokio::test]
    async fn nic_without_usable_address_blocks_the_server() {
        let (state, server) = fixture(false, "0.9.5", None).await;
        set_interfaces(&state, &server.id, r#"[{"name":"eth1","addresses":[]}]"#).await;
        repo::servers::set_nic_name(&state.db.pool, &server.id, Some("eth1"))
            .await
            .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();

        let error = match render(&state, &server, "https://panel.example.com").await {
            Ok(_) => panic!("没有可用地址时不能生成期望态"),
            Err(error) => error,
        };
        let text = error.to_string();
        assert!(
            text.contains("eth1") && text.contains("没有可用地址"),
            "{text}"
        );
        match error {
            crate::error::AppError::Coded { code, .. } => {
                assert_eq!(code, "server.nic_address_unavailable")
            }
            other => panic!("必须是带 code 的 400：{other:?}"),
        }
    }

    /// 尚未上报网卡：同样阻断下发（不能猜地址），但允许保存由写路径负责。
    #[tokio::test]
    async fn unreported_interfaces_block_dispatch() {
        let (state, server) = fixture(false, "0.9.5", None).await;
        repo::servers::set_nic_name(&state.db.pool, &server.id, Some("eth0"))
            .await
            .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        let error = match render(&state, &server, "https://panel.example.com").await {
            Ok(_) => panic!("尚未上报网卡时不能生成期望态"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("尚未上报"), "{error}");
    }

    /// 旧 Agent（没有 interfaces、服务器没配 nic_name）：配置形状与升级前一致。
    #[tokio::test]
    async fn no_nic_keeps_legacy_xray_shape() {
        let (state, server) = fixture(false, "0.9.5", None).await;
        repo::nodes::create(&state.db.pool, &server.id, sample_node())
            .await
            .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let inbound = desired.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .unwrap();
        assert!(inbound.get("listen").is_none());
        for outbound in desired.xray["outbounds"].as_array().unwrap() {
            assert!(outbound.get("streamSettings").is_none(), "{outbound}");
        }
        assert!(desired.forwards.is_empty());
    }

    /// owner 过期：转发与链都临时不下发，但规则仍留在库里（续费后自动恢复）。
    #[tokio::test]
    async fn expired_owner_forward_and_chain_are_suppressed() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        let instance = bind_package(&state, &alice, Some(10_000), Some(time::now() + 3600)).await;
        let owned_forward = add_owned_forward(&state, &server.id, &alice, 21001).await;
        let owned_chain = add_owned_chain(&state, &server.id, &alice, 21002).await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(ids.contains(&forward_id(&owned_forward)));
        assert!(ids.contains(&chain_entry_id(&owned_chain)));
        assert!(desired.suppressed_rule_ids.is_empty());

        // 时间流逝 → 到期（没有规则本身的变化）。
        repo::user_packages::update(
            &state.db.pool,
            &instance,
            repo::user_packages::UpdateUserPackage {
                expires_at: pierwave_domain::models::Patch::Value(time::now() - 1),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(
            !ids.contains(&forward_id(&owned_forward)),
            "过期 owner 的转发不能进入期望态：{:?}",
            desired.forwards
        );
        assert!(
            !ids.contains(&chain_entry_id(&owned_chain)),
            "过期 owner 的链不能进入期望态：{:?}",
            desired.forwards
        );
        let mut expected = vec![
            repo::authorization::member_rule_key("forward", &owned_forward),
            repo::authorization::member_rule_key("chain", &owned_chain),
        ];
        expected.sort();
        assert_eq!(desired.suppressed_rule_ids, expected);
        assert!(
            desired
                .warnings
                .iter()
                .any(|warning| warning.contains("创建者的套餐不可用")),
            "{:?}",
            desired.warnings
        );
        // 数据库里仍在：只是本次不下发。
        assert!(repo::forwards::find_by_id(&state.db.pool, &owned_forward)
            .await
            .unwrap()
            .is_some());
        assert!(repo::chains::find_by_id(&state.db.pool, &owned_chain)
            .await
            .unwrap()
            .is_some());
    }

    /// 额度用尽 / 账号停用同样剔除；有效 owner 不受影响。
    #[tokio::test]
    async fn exhausted_and_disabled_owners_are_filtered() {
        let (state, server) = fixture(false, "", None).await;

        let valid = add_member(&state, "valid").await;
        bind_package(&state, &valid, Some(10_000), None).await;
        let valid_forward = add_owned_forward(&state, &server.id, &valid, 21011).await;

        let exhausted = add_member(&state, "exhausted").await;
        let exhausted_instance = bind_package(&state, &exhausted, Some(100), None).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &exhausted_instance, 100)
            .await
            .unwrap();
        let exhausted_forward = add_owned_forward(&state, &server.id, &exhausted, 21012).await;

        let disabled = add_member(&state, "disabled").await;
        bind_package(&state, &disabled, Some(10_000), None).await;
        repo::users::update(
            &state.db.pool,
            &disabled,
            repo::users::UpdateUser {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let disabled_forward = add_owned_forward(&state, &server.id, &disabled, 21013).await;

        // 完全没有套餐的成员：同样没有资格。
        let no_package = add_member(&state, "no-package").await;
        let no_package_forward = add_owned_forward(&state, &server.id, &no_package, 21014).await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(ids.contains(&forward_id(&valid_forward)));
        assert!(!ids.contains(&forward_id(&exhausted_forward)));
        assert!(!ids.contains(&forward_id(&disabled_forward)));
        assert!(!ids.contains(&forward_id(&no_package_forward)));
        assert_eq!(desired.suppressed_rule_ids.len(), 3);
    }

    /// 管理员创建的规则（owner 为空）与管理员账号（role=admin）的规则都不受过滤；
    /// 一个 owner 失效不影响别人的规则。
    #[tokio::test]
    async fn admin_rules_are_unaffected_and_other_owners_do_not_leak() {
        let (state, server) = fixture(false, "", None).await;

        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(10_000), None).await;
        let alice_forward = add_owned_forward(&state, &server.id, &alice, 21021).await;

        let bob = add_member(&state, "bob").await;
        let bob_instance = bind_package(&state, &bob, Some(10_000), Some(time::now() + 3600)).await;
        let bob_forward = add_owned_forward(&state, &server.id, &bob, 21022).await;
        repo::user_packages::update(
            &state.db.pool,
            &bob_instance,
            repo::user_packages::UpdateUserPackage {
                expires_at: pierwave_domain::models::Patch::Value(time::now() - 1),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 管理员通过管理端创建（owner 为空）。
        let admin_forward = add_admin_forward(&state, &server.id, 21023).await;
        let admin_chain = add_admin_chain(&state, &server.id, 21024).await;
        // 管理员通过自助入口创建（owner = admin，没有套餐）。
        let admin = add_admin_user(&state, "root").await;
        let admin_owned = add_owned_forward(&state, &server.id, &admin, 21025).await;
        let admin_owned_chain = add_owned_chain(&state, &server.id, &admin, 21026).await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(ids.contains(&forward_id(&alice_forward)));
        assert!(!ids.contains(&forward_id(&bob_forward)));
        assert!(ids.contains(&forward_id(&admin_forward)));
        assert!(ids.contains(&chain_entry_id(&admin_chain)));
        assert!(ids.contains(&forward_id(&admin_owned)));
        assert!(ids.contains(&chain_entry_id(&admin_owned_chain)));
        assert_eq!(
            desired.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key(
                "forward",
                &bob_forward
            )],
            "只剔除 bob 的规则，不泄漏、不误伤其他 owner"
        );
    }

    /// 别的服务器上的成员链不能被记进本机快照/警告：否则对账会把本机永远
    /// 恢复不了的「差异」当成待处理，每 5 分钟空转。
    #[tokio::test]
    async fn ineligible_chain_on_another_server_does_not_leak_into_this_server() {
        let (state, server_a) = fixture(false, "", None).await;
        let (server_b, _) = repo::servers::create(&state.db.pool, "jp-1", "10.0.0.2", "external")
            .await
            .unwrap();
        let bob = add_member(&state, "bob").await;
        bind_package(&state, &bob, Some(10_000), Some(time::now() - 1)).await;
        let chain = add_owned_chain(&state, &server_b.id, &bob, 21051).await;

        let desired_a = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        assert!(desired_a.forwards.is_empty());
        assert!(
            desired_a.suppressed_rule_ids.is_empty(),
            "别的服务器的链不能进本机快照：{:?}",
            desired_a.suppressed_rule_ids
        );
        assert!(
            !desired_a
                .warnings
                .iter()
                .any(|warning| warning.contains("创建者的套餐不可用")),
            "{:?}",
            desired_a.warnings
        );

        let desired_b = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        assert!(desired_b.forwards.is_empty());
        assert_eq!(
            desired_b.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key("chain", &chain)]
        );
    }

    /// 续费后下一次 render 自动恢复，无需重新创建规则。
    #[tokio::test]
    async fn renewal_restores_suppressed_owned_rule() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        let instance = bind_package(&state, &alice, Some(10_000), Some(time::now() - 1)).await;
        let owned = add_owned_forward(&state, &server.id, &alice, 21031).await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(!desired_forward_ids(&desired).contains(&forward_id(&owned)));
        assert_eq!(desired.suppressed_rule_ids.len(), 1);

        repo::user_packages::update(
            &state.db.pool,
            &instance,
            repo::user_packages::UpdateUserPackage {
                expires_at: pierwave_domain::models::Patch::Value(time::now() + 3600),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(desired_forward_ids(&desired).contains(&forward_id(&owned)));
        assert!(desired.suppressed_rule_ids.is_empty());
    }

    /// 资格变化（过期 → 续费）由现有断流对账触发 apply：
    /// 即使 xray 部分完全没变，也要靠快照里的 suppressed_rules 发现 forwards 变化。
    #[tokio::test]
    async fn owner_qualification_change_is_applied_by_reconcile() {
        let (state, server) = fixture(false, "", None).await;
        let state = state.with_enforcement(true, std::time::Duration::from_millis(40));
        let alice = add_member(&state, "alice").await;
        let instance = bind_package(&state, &alice, Some(10_000), Some(time::now() + 3600)).await;
        let owned = add_owned_forward(&state, &server.id, &alice, 21041).await;
        let admin = add_admin_forward(&state, &server.id, 21042).await;

        let outcome = apply(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);

        let mut subscription = state.hub.subscribe(&server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        // 过期：对账发现「应剔除集合」与快照不同 → 去抖 apply → 转发消失。
        repo::user_packages::update(
            &state.db.pool,
            &instance,
            repo::user_packages::UpdateUserPackage {
                expires_at: pierwave_domain::models::Patch::Value(time::now() - 1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let users = crate::enforcement::reconcile_once(&state).await.unwrap();
        assert!(users >= 1, "过期 owner 应被对账关注");

        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("资格变化后应触发 apply")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "剔除成员规则必须 bump 版本");
        let ids: HashSet<String> = desired
            .forwards
            .iter()
            .map(|forward| forward.id.clone())
            .collect();
        assert!(
            !ids.contains(&forward_id(&owned)),
            "过期 owner 的转发应被移除"
        );
        assert!(ids.contains(&forward_id(&admin)), "管理员转发不受影响");

        // 只有转发、没有节点的会员：断流也必须写事件（告警 / Telegram 的上游）。
        let mut saw_removed = false;
        for _ in 0..100 {
            let events = repo::enforcement::list_events_by_status(&state.db.pool, "pending", 20)
                .await
                .unwrap();
            if events.iter().any(|event| {
                event.user_id == alice && event.kind == "removed" && event.server_id == server.id
            }) {
                saw_removed = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            saw_removed,
            "只有转发无节点的会员断流也要产生断流事件/告警/通知"
        );
        // 模拟 Agent 确认 v2：把这条 pending 事件落成 applied，否则续费前
        // 的对账会把它当作「待确认事件」重发，抢先把恢复也 apply 掉。
        assert_eq!(
            repo::enforcement::mark_applied_events(&state.db.pool, &server.id, 2)
                .await
                .unwrap()
                .len(),
            1
        );

        // 续费：下一轮对账恢复转发。
        repo::user_packages::update(
            &state.db.pool,
            &instance,
            repo::user_packages::UpdateUserPackage {
                expires_at: pierwave_domain::models::Patch::Value(time::now() + 3600),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let users = crate::enforcement::reconcile_once(&state).await.unwrap();
        assert!(users >= 1, "续费恢复应被对账关注");

        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("续费后应触发 apply")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 3, "恢复成员规则必须 bump 版本");
        assert!(desired
            .forwards
            .iter()
            .any(|forward| forward.id == forward_id(&owned)));

        // 恢复方向同样要有事件：与断流事件对应。
        let mut saw_restored = false;
        for _ in 0..100 {
            let events = repo::enforcement::list_events_by_status(&state.db.pool, "pending", 20)
                .await
                .unwrap();
            if events.iter().any(|event| {
                event.user_id == alice && event.kind == "restored" && event.server_id == server.id
            }) {
                saw_restored = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(saw_restored, "只有转发无节点的会员恢复也要产生恢复事件");
    }

    /// 套餐降级后逐条复核转发额度与服务器白名单：
    /// * 额度 < 规则数：按 `created_at, id` 确定性保留至上限，其余抑制；
    /// * 额度 = 0 / 白名单移除：全部该成员规则抑制；
    /// * 恢复额度/白名单：规则自动回归；
    /// * 管理员规则、别的成员规则不受影响。
    #[tokio::test]
    async fn forward_package_quota_and_server_whitelist_are_rechecked_at_render_time() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        let bob = add_member(&state, "bob").await;
        let server_ids = vec![server.id.clone()];
        let package = bind_rules_package(&state, &alice, 2, &server_ids, 0, &[]).await;
        let bob_package = bind_rules_package(&state, &bob, 2, &server_ids, 0, &[]).await;
        let admin_forward = add_admin_forward(&state, &server.id, 23010).await;
        let bob_forward = add_raw_owned_forward(&state, &server.id, &bob, 23011).await;
        for port in [23001, 23002, 23003] {
            add_raw_owned_forward(&state, &server.id, &alice, port).await;
        }

        // 与实现同一口径：按 (created_at, id) 计算该保留 / 抑制的规则。
        let rows = repo::forwards::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap();
        let mut alice_rules: Vec<_> = rows
            .into_iter()
            .filter(|forward| forward.owner_user_id.as_deref() == Some(alice.as_str()))
            .collect();
        alice_rules.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
        assert_eq!(alice_rules.len(), 3);
        let kept: Vec<String> = alice_rules[..2]
            .iter()
            .map(|forward| forward_id(&forward.id))
            .collect();
        let suppressed_key = repo::authorization::member_rule_key("forward", &alice_rules[2].id);

        // 额度 2 < 3 条：只下发前两条（确定性顺序），第三条进入 suppressed。
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(ids.contains(&kept[0]) && ids.contains(&kept[1]), "{ids:?}");
        assert!(!ids.contains(&forward_id(&alice_rules[2].id)));
        assert!(
            ids.contains(&forward_id(&admin_forward)),
            "管理员规则不受影响"
        );
        assert!(
            ids.contains(&forward_id(&bob_forward)),
            "别的成员规则不受影响"
        );
        assert_eq!(desired.suppressed_rule_ids, vec![suppressed_key.clone()]);
        let warnings = desired.warnings.join("\n");
        assert!(
            warnings.contains("转发额度不足") && warnings.contains("未下发"),
            "warnings={warnings}"
        );

        // 额度放宽到 10 > 规则数：全部回归，不再有 suppressed。
        repo::packages::set_forward_rules(&state.db.pool, &package, 10, &server_ids)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        for rule in &alice_rules {
            assert!(ids.contains(&forward_id(&rule.id)), "额度充足时规则应回归");
        }
        assert!(desired.suppressed_rule_ids.is_empty());

        // 额度 = 0：该成员全部转发抑制，管理员 / 别的成员仍正常。
        repo::packages::set_forward_rules(&state.db.pool, &package, 0, &server_ids)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        for rule in &alice_rules {
            assert!(!ids.contains(&forward_id(&rule.id)), "额度 0 时全部抑制");
        }
        assert!(ids.contains(&forward_id(&admin_forward)));
        assert!(ids.contains(&forward_id(&bob_forward)));
        let mut expected: Vec<String> = alice_rules
            .iter()
            .map(|rule| repo::authorization::member_rule_key("forward", &rule.id))
            .collect();
        expected.sort();
        assert_eq!(desired.suppressed_rule_ids, expected);
        let warnings = desired.warnings.join("\n");
        assert!(warnings.contains("转发额度不足"), "warnings={warnings}");

        // 从白名单移除服务器（额度恢复 5）：该成员全部转发因服务器不允许被抑制。
        repo::packages::set_forward_rules(&state.db.pool, &package, 5, &[])
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        for rule in &alice_rules {
            assert!(
                !ids.contains(&forward_id(&rule.id)),
                "白名单移除后该成员规则必须抑制"
            );
        }
        assert!(ids.contains(&forward_id(&admin_forward)));
        assert!(ids.contains(&forward_id(&bob_forward)));
        let warnings = desired.warnings.join("\n");
        assert!(
            warnings.contains("不允许在该服务器上转发"),
            "warnings={warnings}"
        );

        // 恢复白名单与额度 2：回到「保留前两条」的状态。
        repo::packages::set_forward_rules(&state.db.pool, &package, 2, &server_ids)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(ids.contains(&kept[0]) && ids.contains(&kept[1]));
        assert!(!ids.contains(&forward_id(&alice_rules[2].id)));
        assert_eq!(desired.suppressed_rule_ids, vec![suppressed_key]);
        assert!(ids.contains(&forward_id(&bob_forward)));
        let _ = bob_package;
    }

    /// 套餐降级后逐条复核链额度 / 模板白名单 / 模板启用状态：
    /// 下架模板或移出白名单 → 对应链抑制；额度 0 → 全部抑制；恢复后回归；
    /// 管理员链与别的成员链不受影响。
    #[tokio::test]
    async fn chain_package_quota_and_template_state_are_rechecked_at_render_time() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        let bob = add_member(&state, "bob").await;
        let server_ids = vec![server.id.clone()];
        let template_a = create_test_chain_template(&state, &server.id).await;
        let template_b = create_test_chain_template(&state, &server.id).await;
        let templates = vec![template_a.clone(), template_b.clone()];
        let package = bind_rules_package(&state, &alice, 0, &server_ids, 2, &templates).await;
        let bob_package = bind_rules_package(
            &state,
            &bob,
            0,
            &server_ids,
            1,
            std::slice::from_ref(&template_b),
        )
        .await;
        let admin_chain = add_admin_chain(&state, &server.id, 23110).await;
        let bob_chain =
            add_raw_owned_chain(&state, &server.id, &bob, 23111, &template_b, "1.1.1.2").await;
        let alice_chain_a =
            add_raw_owned_chain(&state, &server.id, &alice, 23101, &template_a, "1.1.1.3").await;
        let alice_chain_b =
            add_raw_owned_chain(&state, &server.id, &alice, 23102, &template_b, "1.1.1.4").await;

        let ids_of = |value: &DesiredConfig| desired_forward_ids(value);
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(ids.contains(&chain_entry_id(&alice_chain_a)));
        assert!(ids.contains(&chain_entry_id(&alice_chain_b)));
        assert!(ids.contains(&chain_entry_id(&admin_chain)));
        assert!(ids.contains(&chain_entry_id(&bob_chain)));
        assert!(desired.suppressed_rule_ids.is_empty());

        // 模板下架（enabled=false）：使用该模板的成员链抑制；其它链不受影响。
        repo::chain_templates::update(
            &state.db.pool,
            &template_a,
            repo::chain_templates::UpdateChainTemplate {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(!ids.contains(&chain_entry_id(&alice_chain_a)));
        assert!(ids.contains(&chain_entry_id(&alice_chain_b)));
        assert!(ids.contains(&chain_entry_id(&admin_chain)));
        assert!(ids.contains(&chain_entry_id(&bob_chain)));
        assert_eq!(
            desired.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key(
                "chain",
                &alice_chain_a
            )]
        );
        assert!(
            desired.warnings.join("\n").contains("链模板已停用或不存在"),
            "{:?}",
            desired.warnings
        );

        // 重新上架：自动回归。
        repo::chain_templates::update(
            &state.db.pool,
            &template_a,
            repo::chain_templates::UpdateChainTemplate {
                enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(ids_of(&desired).contains(&chain_entry_id(&alice_chain_a)));
        assert!(desired.suppressed_rule_ids.is_empty());

        // 从套餐模板白名单移除 template_a：该链抑制，template_b 仍放行。
        repo::chain_templates::set_package_templates(
            &state.db.pool,
            &package,
            2,
            std::slice::from_ref(&template_b),
        )
        .await
        .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(!ids.contains(&chain_entry_id(&alice_chain_a)));
        assert!(ids.contains(&chain_entry_id(&alice_chain_b)));
        assert!(ids.contains(&chain_entry_id(&admin_chain)));
        assert!(ids.contains(&chain_entry_id(&bob_chain)));
        assert_eq!(
            desired.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key(
                "chain",
                &alice_chain_a
            )]
        );
        assert!(
            desired.warnings.join("\n").contains("不允许使用该链模板"),
            "{:?}",
            desired.warnings
        );

        // 恢复白名单；再按 (created_at, id) 把额度降到 1：只保留确定性第一条。
        repo::chain_templates::set_package_templates(&state.db.pool, &package, 1, &templates)
            .await
            .unwrap();
        let chain_rows = repo::chains::list(&state.db.pool).await.unwrap();
        let mut alice_chains: Vec<_> = chain_rows
            .into_iter()
            .filter(|chain| chain.chain.owner_user_id.as_deref() == Some(alice.as_str()))
            .collect();
        alice_chains.sort_by(|a, b| {
            (a.chain.created_at, &a.chain.id).cmp(&(b.chain.created_at, &b.chain.id))
        });
        assert_eq!(alice_chains.len(), 2);
        let kept_chain = alice_chains[0].chain.id.clone();
        let dropped_chain = alice_chains[1].chain.id.clone();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(ids.contains(&chain_entry_id(&kept_chain)));
        assert!(!ids.contains(&chain_entry_id(&dropped_chain)));
        assert_eq!(
            desired.suppressed_rule_ids,
            vec![repo::authorization::member_rule_key(
                "chain",
                &dropped_chain
            )]
        );
        assert!(desired.warnings.join("\n").contains("建链额度不足"));

        // 额度 0：全部成员链抑制；管理员链与别的成员链不受影响。
        repo::chain_templates::set_package_templates(&state.db.pool, &package, 0, &templates)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(!ids.contains(&chain_entry_id(&alice_chain_a)));
        assert!(!ids.contains(&chain_entry_id(&alice_chain_b)));
        assert!(ids.contains(&chain_entry_id(&admin_chain)));
        assert!(ids.contains(&chain_entry_id(&bob_chain)));
        let mut expected = vec![
            repo::authorization::member_rule_key("chain", &alice_chain_a),
            repo::authorization::member_rule_key("chain", &alice_chain_b),
        ];
        expected.sort();
        assert_eq!(desired.suppressed_rule_ids, expected);

        // 额度 5 > 规则数：全部回归。
        repo::chain_templates::set_package_templates(&state.db.pool, &package, 5, &templates)
            .await
            .unwrap();
        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = ids_of(&desired);
        assert!(ids.contains(&chain_entry_id(&alice_chain_a)));
        assert!(ids.contains(&chain_entry_id(&alice_chain_b)));
        assert!(desired.suppressed_rule_ids.is_empty());
        let _ = bob_package;
    }

    /// 套餐降级（额度 1 → 0）由对账触发 apply 并写 removed 事件；恢复后写 restored。
    #[tokio::test]
    async fn package_downgrade_suppression_triggers_reconcile_removed_and_restore() {
        let (state, server) = fixture(false, "", None).await;
        let state = state.with_enforcement(true, std::time::Duration::from_millis(40));
        let alice = add_member(&state, "alice").await;
        let server_ids = vec![server.id.clone()];
        let package = bind_rules_package(&state, &alice, 1, &server_ids, 0, &[]).await;
        let owned = add_raw_owned_forward(&state, &server.id, &alice, 23201).await;
        let admin = add_admin_forward(&state, &server.id, 23202).await;

        let outcome = apply(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        assert!(render(&state, &server, "https://panel.example.com")
            .await
            .unwrap()
            .forwards
            .iter()
            .any(|forward| forward.id == forward_id(&owned)));

        let mut subscription = state.hub.subscribe(&server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        // 降级：额度 1 → 0，规则仍在库里但不再下发。
        repo::packages::set_forward_rules(&state.db.pool, &package, 0, &server_ids)
            .await
            .unwrap();
        let users = crate::enforcement::reconcile_once(&state).await.unwrap();
        assert!(users >= 1, "套餐降级应被对账关注");

        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("套餐降级后应触发 apply")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "套餐降级剔除成员规则必须 bump 版本");
        let ids: HashSet<String> = desired
            .forwards
            .iter()
            .map(|forward| forward.id.clone())
            .collect();
        assert!(!ids.contains(&forward_id(&owned)), "降级后成员转发应被移除");
        assert!(ids.contains(&forward_id(&admin)), "管理员转发不受影响");

        let mut saw_removed = false;
        for _ in 0..100 {
            let events = repo::enforcement::list_events_by_status(&state.db.pool, "pending", 20)
                .await
                .unwrap();
            if events.iter().any(|event| {
                event.user_id == alice && event.kind == "removed" && event.server_id == server.id
            }) {
                saw_removed = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            saw_removed,
            "套餐降级导致的成员规则剔除必须产生 removed 事件"
        );
        assert_eq!(
            repo::enforcement::mark_applied_events(&state.db.pool, &server.id, 2)
                .await
                .unwrap()
                .len(),
            1
        );

        // 恢复额度：下一轮对账重新下发并写 restored 事件。
        repo::packages::set_forward_rules(&state.db.pool, &package, 1, &server_ids)
            .await
            .unwrap();
        let users = crate::enforcement::reconcile_once(&state).await.unwrap();
        assert!(users >= 1, "套餐恢复应被对账关注");
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("套餐恢复后应触发 apply")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 3, "恢复成员规则必须 bump 版本");
        assert!(desired
            .forwards
            .iter()
            .any(|forward| forward.id == forward_id(&owned)));

        let mut saw_restored = false;
        for _ in 0..100 {
            let events = repo::enforcement::list_events_by_status(&state.db.pool, "pending", 20)
                .await
                .unwrap();
            if events.iter().any(|event| {
                event.user_id == alice && event.kind == "restored" && event.server_id == server.id
            }) {
                saw_restored = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            saw_restored,
            "套餐恢复导致的成员规则回归必须产生 restored 事件"
        );
    }

    /// 期望态在最终定型前把 DNS 解析结果写进 resolved_ip：优先 IPv4，只有
    /// AAAA 时固定 IPv6；字面量直接写；多目标逐个写、单目标字段留空；解析
    /// 失败保留 None（Agent 回退 host 自行解析，绝不编造地址）。
    #[tokio::test]
    async fn desired_state_pins_dns_answers_and_keeps_failed_targets_unpinned() {
        let (state, server) = fixture(false, "", None).await;
        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "dual.example" => Ok(vec![
                    "2001:db8::44".parse().unwrap(),
                    "198.51.100.44".parse().unwrap(),
                ]),
                "v6.example" => Ok(vec!["2001:db8::66".parse().unwrap()]),
                "v4.example" => Ok(vec![
                    "198.51.100.70".parse().unwrap(),
                    "198.51.100.71".parse().unwrap(),
                ]),
                "missing.example" => Err(std::io::Error::other("nxdomain")),
                _ => Ok(vec!["192.0.2.1".parse().unwrap()]),
            };
            Box::pin(async move { result })
        });

        let single = add_admin_forward_to(&state, &server.id, 21101, "dual.example").await;
        let v6 = add_admin_forward_to(&state, &server.id, 21102, "v6.example").await;
        let literal = add_admin_forward_to(&state, &server.id, 21103, "10.0.0.8").await;
        let missing = add_admin_forward_to(&state, &server.id, 21104, "missing.example").await;

        let mut forwards: Vec<DesiredForward> = vec![serde_json::from_value(json!({
            "id": "group",
            "listen_port": 21105,
            "target_host": "198.51.100.1",
            "target_port": 443,
            "targets": [
                {"host":"v4.example","port":9001,"server_id":"srv-a"},
                {"host":"v6.example","port":9002,"server_id":"srv-b"},
                {"host":"missing.example","port":9003,"server_id":"srv-c"}
            ]
        }))
        .unwrap()];
        pin_forward_targets(&state, &mut forwards, &BTreeMap::new()).await;
        assert_eq!(forwards[0].resolved_ip, None, "多目标时单目标字段不填");
        assert_eq!(
            forwards[0].targets[0].resolved_ip.as_deref(),
            Some("198.51.100.70"),
            "多目标应取第一个 IPv4"
        );
        assert_eq!(
            forwards[0].targets[0].connect_host(),
            "198.51.100.70",
            "Agent 连接应优先固定地址"
        );
        assert_eq!(
            forwards[0].targets[1].resolved_ip.as_deref(),
            Some("2001:db8::66"),
            "只有 AAAA 时固定 IPv6"
        );
        assert_eq!(
            forwards[0].targets[2].resolved_ip, None,
            "解析失败不能编造地址"
        );
        assert_eq!(
            forwards[0].targets[2].connect_host(),
            "missing.example",
            "失败时回退原 host"
        );

        let rendered = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let by_id = |id: &str| {
            rendered
                .forwards
                .iter()
                .find(|forward| forward.id == forward_id(id))
                .expect("管理员转发必须在期望态里")
        };
        assert_eq!(
            by_id(&single).resolved_ip.as_deref(),
            Some("198.51.100.44"),
            "双栈域名优先 IPv4"
        );
        assert_eq!(by_id(&single).single_target_connect_host(), "198.51.100.44");
        assert_eq!(by_id(&v6).resolved_ip.as_deref(), Some("2001:db8::66"));
        assert_eq!(
            by_id(&literal).resolved_ip.as_deref(),
            Some("10.0.0.8"),
            "IP 字面量直接写入"
        );
        assert_eq!(
            by_id(&missing).resolved_ip,
            None,
            "解析失败保留 None，规则仍按既有语义下发（Agent 回退 host）"
        );
        assert_eq!(
            by_id(&missing).single_target_connect_host(),
            "missing.example"
        );
    }

    /// 同一地址集合不随 resolver 返回顺序变化：优先 IPv4，同族取字节序最小；
    /// old pin 仍在集合里时保留它（即使新增了更小的地址），消失后才换新。
    #[test]
    fn preferred_dns_pin_is_order_independent_and_keeps_the_previous_pin() {
        let a: std::net::IpAddr = "198.51.100.10".parse().unwrap();
        let b: std::net::IpAddr = "198.51.100.20".parse().unwrap();
        let smaller: std::net::IpAddr = "198.51.100.5".parse().unwrap();
        let v6a: std::net::IpAddr = "2001:db8::10".parse().unwrap();
        let v6b: std::net::IpAddr = "2001:db8::20".parse().unwrap();

        assert_eq!(preferred_pinned_address(&[a, b], None), Some(a));
        assert_eq!(
            preferred_pinned_address(&[b, a], None),
            Some(a),
            "resolver 轮换顺序不能改变选择"
        );
        assert_eq!(
            preferred_pinned_address(&[v6b, v6a], None),
            Some(v6a),
            "只有 IPv6 时同族仍按字节序稳定选择"
        );
        assert_eq!(
            preferred_pinned_address(&[v6a, b, a], None),
            Some(a),
            "双栈仍优先 IPv4"
        );
        assert_eq!(
            preferred_pinned_address(&[smaller, a, b], Some(b)),
            Some(b),
            "old pin 仍在解析集合中时优先保留，集合扩大不换地址"
        );
        assert_eq!(
            preferred_pinned_address(&[b, smaller], Some(a)),
            Some(smaller),
            "old pin 消失后才选稳定新 IP"
        );
        assert_eq!(
            preferred_pinned_address(&[v6b, v6a], Some(v6b)),
            Some(v6b),
            "旧 IPv6 pin 也在集合中时保留"
        );
    }

    /// 端到端：发布快照记录 pin；resolver 只换顺序 / 扩大集合（old pin 仍在）
    /// 时 recheck_forward_pins 不标记脏、不 bump 版本；old pin 消失后才重发新
    /// IP。xray 部分在 pin-only 变化里逐字节不变。
    #[tokio::test]
    async fn dns_pin_keeps_published_pin_across_reorder_and_only_reapplies_when_it_disappears() {
        let (state, server) = fixture(false, "", None).await;
        let state = state.with_enforcement(true, std::time::Duration::from_millis(40));
        let answers = std::sync::Arc::new(std::sync::Mutex::new(vec![
            "198.51.100.20".parse::<std::net::IpAddr>().unwrap(),
            "198.51.100.10".parse().unwrap(),
        ]));
        let lookup_answers = answers.clone();
        state.target_guard.set_lookup(move |_host, _port| {
            let addresses = lookup_answers.lock().unwrap().clone();
            Box::pin(async move { Ok(addresses) })
        });
        let forward = add_admin_forward_to(&state, &server.id, 21121, "rotate.example").await;

        let outcome = apply(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        let first = repo::desired::get(&state.db.pool, &server.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            first.pinned_addresses().get("rotate.example").copied(),
            Some("198.51.100.10".parse().unwrap()),
            "首次按字节序选择并持久化 pin"
        );
        let first_fingerprint = first.fingerprint.clone();
        let first_xray = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap()
            .xray;

        let mut subscription = state.hub.subscribe(&server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        // 只换答案顺序并扩大集合，old pin (.10) 仍在：不能重发。
        *answers.lock().unwrap() = vec![
            "198.51.100.5".parse().unwrap(),
            "198.51.100.20".parse().unwrap(),
            "198.51.100.10".parse().unwrap(),
        ];
        state.target_guard.clear_cache();
        crate::enforcement::reconcile_once(&state).await.unwrap();
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(300),
                subscription.receiver.recv()
            )
            .await
            .is_err(),
            "old pin 仍在集合中时对账不能触发重发"
        );
        let unchanged = repo::desired::get(&state.db.pool, &server.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(unchanged.fingerprint, first_fingerprint);
        assert_eq!(unchanged.config_version, 1);
        let retained = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(retained.xray, first_xray, "pin-only 变化不改 xray 内容");
        assert_eq!(
            retained
                .forwards
                .iter()
                .find(|item| item.id == forward_id(&forward))
                .unwrap()
                .resolved_ip
                .as_deref(),
            Some("198.51.100.10"),
            "渲染必须保留上一次发布的旧 pin 而不是选新加入的更小地址"
        );

        // old pin 从集合消失：选稳定新 IP，对账触发版本 2。
        *answers.lock().unwrap() = vec![
            "198.51.100.20".parse().unwrap(),
            "198.51.100.5".parse().unwrap(),
        ];
        state.target_guard.clear_cache();
        crate::enforcement::reconcile_once(&state).await.unwrap();
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("old pin 消失后对账应触发重发")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        let forwarded = desired
            .forwards
            .iter()
            .find(|item| item.id == forward_id(&forward))
            .unwrap();
        assert_eq!(forwarded.resolved_ip.as_deref(), Some("198.51.100.5"));
    }

    /// DNS 解析变化（同一主机名、同一 xray 配置）必须换期望态指纹，且下一
    /// 轮 5 分钟对账会重渲染发现它并标记服务器重新下发（版本 +1，新地址）。
    #[tokio::test]
    async fn dns_pin_change_changes_fingerprint_and_reconciles_to_reapply() {
        let (state, server) = fixture(false, "", None).await;
        let state = state.with_enforcement(true, std::time::Duration::from_millis(40));
        let current = std::sync::Arc::new(std::sync::Mutex::new("198.51.100.10".to_string()));
        let lookup = current.clone();
        state.target_guard.set_lookup(move |_host, _port| {
            let address = lookup.lock().unwrap().clone();
            Box::pin(async move { Ok(vec![address.parse().unwrap()]) })
        });
        let forward = add_admin_forward_to(&state, &server.id, 21111, "rotate.example").await;

        let first = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let first_fingerprint = first.fingerprint();
        assert_eq!(
            first.forwards[0].resolved_ip.as_deref(),
            Some("198.51.100.10")
        );

        // 解析变化：清缓存后重新解析到另一个地址，xray 完全没变但指纹必须变。
        *current.lock().unwrap() = "198.51.100.20".to_string();
        state.target_guard.clear_cache();
        let second = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(first.xray, second.xray, "xray 部分未变");
        assert_eq!(
            second.forwards[0].resolved_ip.as_deref(),
            Some("198.51.100.20")
        );
        assert_ne!(
            first_fingerprint,
            second.fingerprint(),
            "解析地址变化必须导致期望态指纹变化"
        );
        // 同一解析结果重复渲染指纹不变（避免每轮对账空转 apply）。
        let same_again = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(second.fingerprint(), same_again.fingerprint());

        // 端到端：先下发版本 1，再改 DNS；现有 5 分钟对账重渲染 → 标记脏 →
        // 去抖 worker 走同一套 apply → 版本 2 带新 resolved_ip。
        *current.lock().unwrap() = "198.51.100.10".to_string();
        state.target_guard.clear_cache();
        let outcome = apply(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        let mut subscription = state.hub.subscribe(&server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        *current.lock().unwrap() = "198.51.100.30".to_string();
        state.target_guard.clear_cache();
        crate::enforcement::reconcile_once(&state).await.unwrap();

        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("DNS pin 解析变化后 5 分钟对账应触发重新下发")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "解析变化必须 bump config_version");
        let forwarded = desired
            .forwards
            .iter()
            .find(|item| item.id == forward_id(&forward))
            .expect("转发必须仍在期望态里");
        assert_eq!(
            forwarded.resolved_ip.as_deref(),
            Some("198.51.100.30"),
            "重新下发的期望态必须带新的固定地址"
        );
    }

    /// 测试用隧道转发：只关心 tunnel 段，其余字段按最小合法形状填。
    fn tunnel_forward_fixture(
        id: &str,
        role: pierwave_proto::TunnelRole,
        remote: &str,
        downstream_remote: Option<&str>,
    ) -> DesiredForward {
        DesiredForward {
            id: id.into(),
            listen_port: 19401,
            target_host: "198.51.100.1".into(),
            target_port: 443,
            resolved_ip: None,
            targets: Vec::new(),
            strategy: Default::default(),
            engine: ForwardEngine::Tunnel,
            udp: false,
            protocol: ForwardProtocol::Tcp,
            listen_transport: None,
            remote_transport: None,
            listen_host: None,
            disable_udp: false,
            proxy_protocol: false,
            tunnel: Some(pierwave_proto::TunnelSpec {
                role,
                hop_id: "hop-1".into(),
                listen: "0.0.0.0:19401".into(),
                remote: remote.into(),
                security: pierwave_proto::TunnelSecurity::Tls,
                cert_pem_path: String::new(),
                key_pem_path: String::new(),
                ca_pem_path: String::new(),
                hop_secret: "c2VjcmV0LTE=".into(),
                allowed_targets: Vec::new(),
                udp: false,
                downstream: downstream_remote.map(|remote| {
                    Box::new(pierwave_proto::TunnelDownstream {
                        hop_id: "hop-2".into(),
                        remote: remote.into(),
                        hop_secret: "c2VjcmV0LTI=".into(),
                        ca_pem_path: String::new(),
                        allowed_targets: Vec::new(),
                        resolved_ip: None,
                    })
                }),
                resolved_ip: None,
            }),
        }
    }

    /// 协议 37：每条隧道转发的 pin 字段各自按角色填写。
    ///
    /// * Dialer：解析 `TunnelSpec.remote` → `TunnelSpec.resolved_ip`；
    /// * 中间跳 Listener：解析 `downstream.remote` → `TunnelDownstream.resolved_ip`；
    /// * IP 字面量 canonical（IPv6 压缩小写）、域名优先 IPv4 否则 IPv6；
    /// * 解析失败 / 空 remote 留 None；`remote` 原字符串不变。
    #[tokio::test]
    async fn tunnel_dns_pins_cover_dialer_and_downstream_remotes() {
        use pierwave_proto::TunnelRole;

        let (state, _server) = fixture(false, "", None).await;
        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "dual.example" => Ok(vec![
                    "2001:db8::44".parse().unwrap(),
                    "198.51.100.44".parse().unwrap(),
                ]),
                "v6.example" => Ok(vec!["2001:db8::66".parse().unwrap()]),
                "missing.example" => Err(std::io::Error::other("nxdomain")),
                other => Err(std::io::Error::other(format!("unexpected host {other}"))),
            };
            Box::pin(async move { result })
        });

        let mut forwards = vec![
            tunnel_forward_fixture("dialer-v4", TunnelRole::Dialer, "dual.example:19401", None),
            tunnel_forward_fixture("dialer-v6", TunnelRole::Dialer, "v6.example:19401", None),
            tunnel_forward_fixture(
                "dialer-literal",
                TunnelRole::Dialer,
                "[2001:DB8:0:0::1]:19401",
                None,
            ),
            tunnel_forward_fixture(
                "dialer-missing",
                TunnelRole::Dialer,
                "missing.example:19401",
                None,
            ),
            tunnel_forward_fixture("dialer-empty", TunnelRole::Dialer, "", None),
            tunnel_forward_fixture(
                "downstream-v4",
                TunnelRole::Listener,
                "",
                Some("dual.example:19402"),
            ),
            tunnel_forward_fixture(
                "downstream-v6",
                TunnelRole::Listener,
                "",
                Some("v6.example:19402"),
            ),
            tunnel_forward_fixture(
                "downstream-missing",
                TunnelRole::Listener,
                "",
                Some("missing.example:19402"),
            ),
            tunnel_forward_fixture("exit", TunnelRole::Listener, "", None),
        ];
        pin_forward_targets(&state, &mut forwards, &BTreeMap::new()).await;

        let tunnel = |index: usize| forwards[index].tunnel.as_ref().unwrap();

        assert_eq!(
            tunnel(0).resolved_ip.as_deref(),
            Some("198.51.100.44"),
            "Dialer 的双栈 remote 优先固定 IPv4"
        );
        assert_eq!(
            tunnel(0).remote,
            "dual.example:19401",
            "remote 原字符串不得被 pin 改写"
        );
        assert_eq!(
            tunnel(1).resolved_ip.as_deref(),
            Some("2001:db8::66"),
            "只有 AAAA 时固定 IPv6"
        );
        assert_eq!(
            tunnel(2).resolved_ip.as_deref(),
            Some("2001:db8::1"),
            "IP 字面量直接固定，并规范成 canonical 文本"
        );
        assert_eq!(
            tunnel(3).resolved_ip,
            None,
            "解析失败不得编造地址，Agent 回退 remote 自行解析"
        );
        assert_eq!(tunnel(4).resolved_ip, None, "空 remote 留 None");
        assert!(tunnel(4).downstream.is_none(), "Dialer 不应生成 downstream");

        let downstream = |index: usize| tunnel(index).downstream.as_ref().unwrap();
        assert_eq!(
            downstream(5).resolved_ip.as_deref(),
            Some("198.51.100.44"),
            "中间跳 Listener 的 downstream remote 也要固定（优先 IPv4）"
        );
        assert_eq!(
            downstream(5).remote,
            "dual.example:19402",
            "downstream.remote 原字符串不得被 pin 改写"
        );
        assert_eq!(
            downstream(6).resolved_ip.as_deref(),
            Some("2001:db8::66"),
            "downstream 只有 AAAA 时固定 IPv6"
        );
        assert_eq!(
            downstream(7).resolved_ip,
            None,
            "downstream 解析失败留 None"
        );
        assert_eq!(
            tunnel(5).resolved_ip,
            None,
            "Listener 自身 remote 为空，不填 Dialer pin"
        );
        assert!(tunnel(8).downstream.is_none());
        assert_eq!(tunnel(8).resolved_ip, None);
    }

    /// 3 跳链的最终期望态：入口 Dialer pin 下一跳 host、中间跳 pin downstream
    /// 下一跳 host，`remote`/白名单保持原域名；解析变化改变 forwards 指纹。
    #[tokio::test]
    async fn render_pins_three_hop_tunnel_remotes_and_fingerprint_follows() {
        let (state, server_a) = fixture(false, "0.8.0", None).await;
        let (server_b, _) =
            repo::servers::create(&state.db.pool, "hop-b", "hop-b.example", "external")
                .await
                .unwrap();
        let (server_c, _) =
            repo::servers::create(&state.db.pool, "hop-c", "hop-c.example", "external")
                .await
                .unwrap();
        for server in [&server_a, &server_b, &server_c] {
            repo::servers::update_health(
                &state.db.pool,
                &server.id,
                "0.8.0",
                &repo::servers::HealthSnapshot {
                    tunnel_available: Some(true),
                    protocol_version: Some(i64::from(pierwave_proto::TUNNEL_PIN_PROTOCOL_VERSION)),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let server_a = repo::servers::find_by_id(&state.db.pool, &server_a.id)
            .await
            .unwrap();
        let server_b = repo::servers::find_by_id(&state.db.pool, &server_b.id)
            .await
            .unwrap();
        let server_c = repo::servers::find_by_id(&state.db.pool, &server_c.id)
            .await
            .unwrap();

        let b_ip = std::sync::Arc::new(std::sync::Mutex::new("198.51.100.20".to_string()));
        let c_ip = std::sync::Arc::new(std::sync::Mutex::new("2001:db8::30".to_string()));
        let b_lookup = b_ip.clone();
        let c_lookup = c_ip.clone();
        state.target_guard.set_lookup(move |host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "hop-b.example" => Ok(vec![b_lookup
                    .lock()
                    .unwrap()
                    .parse::<std::net::IpAddr>()
                    .unwrap()]),
                "hop-c.example" => Ok(vec![c_lookup
                    .lock()
                    .unwrap()
                    .parse::<std::net::IpAddr>()
                    .unwrap()]),
                other => Err(std::io::Error::other(format!("unexpected host {other}"))),
            };
            Box::pin(async move { result })
        });

        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "三跳 tunnel pin".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_a.id.clone(),
                            listen_port: 19401,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_b.id.clone(),
                            listen_port: 19402,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: server_c.id.clone(),
                            listen_port: 19403,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let rendered_a = render(&state, &server_a, "https://panel.example.com")
            .await
            .unwrap();
        let entry = rendered_a
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 0)
            })
            .expect("入口 Dialer 必须在服务器 A 的期望态里");
        let dialer = entry.tunnel.as_ref().unwrap();
        assert_eq!(dialer.role, pierwave_proto::TunnelRole::Dialer);
        assert_eq!(dialer.remote, "hop-b.example:19402");
        assert_eq!(
            dialer.resolved_ip.as_deref(),
            Some("198.51.100.20"),
            "入口 Dialer 必须固定下一跳 remote 的地址"
        );
        assert!(
            dialer
                .allowed_targets
                .iter()
                .any(|rule| rule.host == "hop-b.example"),
            "白名单保持原域名，不能被 pin 改写"
        );

        let rendered_b = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        let middle = rendered_b
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 1)
            })
            .expect("中间跳必须在服务器 B 的期望态里");
        let listener = middle.tunnel.as_ref().unwrap();
        assert_eq!(listener.role, pierwave_proto::TunnelRole::Listener);
        assert_eq!(listener.remote, "");
        assert_eq!(listener.resolved_ip, None);
        let downstream = listener
            .downstream
            .as_ref()
            .expect("中间跳必须有 downstream");
        assert_eq!(downstream.remote, "hop-c.example:19403");
        assert_eq!(
            downstream.resolved_ip.as_deref(),
            Some("2001:db8::30"),
            "中间跳 downstream 必须固定下一跳 remote 的地址（只有 AAAA）"
        );

        let rendered_c = render(&state, &server_c, "https://panel.example.com")
            .await
            .unwrap();
        let exit = rendered_c
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 2)
            })
            .expect("出口 Listener 必须在服务器 C 的期望态里");
        let exit_tunnel = exit.tunnel.as_ref().unwrap();
        assert!(exit_tunnel.downstream.is_none());
        assert_eq!(exit_tunnel.resolved_ip, None);

        // 解析变化 → downstream pin 变化 → forwards 指纹变化，remote 仍原样。
        let before = rendered_b.fingerprint();
        *c_ip.lock().unwrap() = "2001:db8::31".to_string();
        state.target_guard.clear_cache();
        let rendered_b_again = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        let listener_again = rendered_b_again
            .forwards
            .iter()
            .find(|forward| {
                forward.id == pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 1)
            })
            .unwrap()
            .tunnel
            .as_ref()
            .unwrap();
        let downstream_again = listener_again.downstream.as_ref().unwrap();
        assert_eq!(
            downstream_again.resolved_ip.as_deref(),
            Some("2001:db8::31")
        );
        assert_eq!(downstream_again.remote, "hop-c.example:19403");
        assert_ne!(
            before,
            rendered_b_again.fingerprint(),
            "tunnel pin 变化必须改变期望态指纹"
        );
        let unchanged = render(&state, &server_b, "https://panel.example.com")
            .await
            .unwrap();
        assert_eq!(
            rendered_b_again.fingerprint(),
            unchanged.fingerprint(),
            "同一解析结果重复渲染指纹必须稳定"
        );
    }

    /// 成员目标仍按现有写路径口径做私网/元数据复查：主机名解析到 RFC1918
    /// 本次不下发；字面量内网地址保留（既有成员内网转发用法）；管理员不受限。
    #[tokio::test]
    async fn member_hostname_resolving_private_is_still_suppressed_but_admin_is_not() {
        let (state, server) = fixture(false, "", None).await;
        let alice = add_member(&state, "alice").await;
        bind_package(&state, &alice, Some(100_000), None).await;
        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "private.example" => Ok(vec!["10.0.0.7".parse().unwrap()]),
                other => Ok(vec![other.parse().unwrap()]),
            };
            Box::pin(async move { result })
        });

        let member_private =
            add_owned_forward_to(&state, &server.id, &alice, 21121, "private.example").await;
        let member_literal =
            add_owned_forward_to(&state, &server.id, &alice, 21122, "10.0.0.8").await;
        let admin_private =
            add_admin_forward_to(&state, &server.id, 21123, "private.example").await;

        let desired = render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        let ids = desired_forward_ids(&desired);
        assert!(
            !ids.contains(&forward_id(&member_private)),
            "成员主机名解析到私网地址必须仍被剔除"
        );
        assert!(
            desired
                .suppressed_rule_ids
                .contains(&repo::authorization::member_rule_key(
                    "forward",
                    &member_private
                )),
            "剔除要写进 suppressed_rules，供 5 分钟对账发现"
        );
        assert!(
            ids.contains(&forward_id(&member_literal)),
            "成员直填 RFC1918 字面量是既有允许的内网转发用法"
        );
        assert!(
            ids.contains(&forward_id(&admin_private)),
            "管理员目标不受私网/元数据校验限制"
        );
        let admin = desired
            .forwards
            .iter()
            .find(|forward| forward.id == forward_id(&admin_private))
            .unwrap();
        assert_eq!(
            admin.resolved_ip.as_deref(),
            Some("10.0.0.7"),
            "管理员规则同样固定解析结果"
        );
    }

    /// 同一服务器并发的 apply 必须串行发布：版本号只递增且广播顺序与版本号
    /// 严格一致（不会出现先 bump vN+1 再广播 vN 的窗口）。
    #[tokio::test]
    async fn concurrent_applies_publish_versions_in_strict_order() {
        use pierwave_proto::MasterMessage;

        const BASE: &str = "http://127.0.0.1:8787";
        const COUNT: i64 = 8;
        let (state, server) = fixture(false, "0.9.5", None).await;
        let mut subscription = state.hub.subscribe(&server.id);
        let handles: Vec<_> = (0..COUNT)
            .map(|_| {
                let state = state.clone();
                let server = server.clone();
                tokio::spawn(async move { apply(&state, &server, BASE).await.unwrap() })
            })
            .collect();
        let mut versions = Vec::new();
        for handle in handles {
            versions.push(handle.await.unwrap().version);
        }
        versions.sort_unstable();
        assert_eq!(
            versions,
            (1..=COUNT).collect::<Vec<_>>(),
            "每个并发 apply 必须拿到唯一递增版本"
        );
        let mut broadcast_versions = Vec::new();
        for _ in 0..COUNT {
            let message =
                tokio::time::timeout(Duration::from_secs(2), subscription.receiver.recv())
                    .await
                    .expect("必须收到全部 Desired")
                    .expect("hub 不应关闭");
            match message {
                MasterMessage::Desired(desired) => broadcast_versions.push(desired.version),
                other => panic!("expected Desired, got {other:?}"),
            }
        }
        assert_eq!(
            broadcast_versions,
            (1..=COUNT).collect::<Vec<_>>(),
            "广播顺序必须严格递增，不能被并发发布打乱"
        );
        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.config_version, COUNT);
        let snapshot = repo::desired::get(&state.db.pool, &server.id)
            .await
            .unwrap()
            .expect("必须写入期望态快照");
        assert_eq!(
            snapshot.config_version, COUNT,
            "快照版本必须与最后广播的版本一致"
        );
    }

    /// 发布锁必须覆盖「渲染 + bump + 广播」整段；而等待 Agent ACK 不能持锁，
    /// 否则慢 Agent 会把同一台服务器的后续发布全部卡住。
    #[tokio::test]
    async fn publish_lock_serializes_rendering_but_not_delayed_ack_waits() {
        use pierwave_proto::MasterMessage;

        const BASE: &str = "http://127.0.0.1:8787";
        let (mut state, server) = fixture(false, "0.9.5", None).await;
        state.apply_ack_timeout = Duration::from_millis(600);
        state.write_apply = crate::write_apply::WriteApplyQueue::new(Duration::from_millis(10));
        let mut subscription = state.hub.subscribe(&server.id);

        // 1) 手动持有发布锁：apply 必须在拿锁前停住，不能提前 bump。
        let guard = state.lock_server_publish(&server.id).await;
        let locked_state = state.clone();
        let locked_server = server.clone();
        let waiting =
            tokio::spawn(async move { apply(&locked_state, &locked_server, BASE).await.unwrap() });
        tokio::time::sleep(Duration::from_millis(60)).await;
        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.config_version, 0, "持锁期间不得 bump 版本或广播");
        assert!(subscription.receiver.try_recv().is_err());
        drop(guard);
        let first = waiting.await.unwrap();
        assert_eq!(first.version, 1);
        let message = tokio::time::timeout(Duration::from_secs(1), subscription.receiver.recv())
            .await
            .expect("拿锁后必须发布")
            .unwrap();
        assert!(matches!(message, MasterMessage::Desired(desired) if desired.version == 1));

        // 2) 写队列等待 ACK（不持锁）：手动 apply 仍能立即发布下一版本。
        let receiver = state.write_apply.enqueue(&state, &server.id, BASE);
        let queued = tokio::time::timeout(Duration::from_secs(1), subscription.receiver.recv())
            .await
            .expect("写队列应发布 Desired")
            .unwrap();
        let MasterMessage::Desired(queued_desired) = queued else {
            panic!("expected Desired");
        };
        assert_eq!(queued_desired.version, 2);
        let started = std::time::Instant::now();
        let manual = apply(&state, &server, BASE).await.unwrap();
        assert_eq!(
            manual.version, 3,
            "等待 ACK 期间手动 apply 必须能发布新版本"
        );
        assert!(
            started.elapsed() < Duration::from_millis(400),
            "等待 ACK 不应持有发布锁：{:?}",
            started.elapsed()
        );
        let next = tokio::time::timeout(Duration::from_secs(1), subscription.receiver.recv())
            .await
            .expect("手动 apply 应广播")
            .unwrap();
        assert!(
            matches!(next, MasterMessage::Desired(desired) if desired.version == 3),
            "广播顺序必须保持递增"
        );

        // 再给队列的 v2 与手动 v3 回执：队列结论仍是它自己那一版，不产生旧版本覆盖。
        for version in [2, 3] {
            let _ = state.apply_events.send(ApplyEvent {
                server_id: server.id.clone(),
                version,
                status: "ok".to_string(),
                error: None,
            });
        }
        let confirmation = receiver.await.unwrap().unwrap();
        assert!(confirmation.applied);
        assert_eq!(confirmation.version, 2);
        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.config_version, 3);
        let snapshot = repo::desired::get(&state.db.pool, &server.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            snapshot.config_version, 3,
            "最终快照必须是较新版本，不能被旧批次覆盖"
        );
    }
}
