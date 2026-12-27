//! 线性多跳链管理（管理员）。
//!
//! 契约：`GET/POST /api/v1/chains`、`PATCH/DELETE /api/v1/chains/{id}`。
//!
//! 链本身不在 Agent 侧存在：主控把一条链推导成每台服务器上的若干
//! `DesiredForward`，复用既有转发通道。推导函数 [`derive_forwards`] 是纯函数，
//! 输入是「按 seq 排好序的组（每组 1..N 台成员）+ 链目标」，
//! 输出 `(server_id, DesiredForward)`。
//!
//! 组的语义：第 i 组的每台成员服务器都监听自己的 `listen_port`，把流量交给
//! **第 i+1 组**的成员；由上一跳按第 i+1 组的 `strategy` 选一台。
//! 因此 `DesiredForward.strategy` 取的是**下一组**的策略，而不是本组的。
//!
//! 单成员组走兼容字段：`targets` 为空，`target_host/target_port` 指向唯一的下一跳。
//! 这样迁移前创建的单台组、以及所有旧的 `hops` 请求，下发结果与旧版完全一致。
//!
//! 健康状态不属于链配置：它来自 Agent 心跳写入的 `forward_status`，按
//! `chain-<chain_id>-<seq>-<server_id>` 合并进成员视图；连续 2 次
//! `target_ok=false` 才算降级。

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use pierwave_domain::chains::GroupStrategy;
use pierwave_domain::models::{
    Chain, ChainGroupMember, ChainGroupWithMembers, ChainTemplate, ChainTemplateGroup,
    ChainWithGroups, ForwardStatusRow, Server,
};
use pierwave_domain::port_policy::PortPolicy;
use pierwave_domain::tunnel_security as tunnel_mode;
use pierwave_domain::{
    chain_templates, chains, engine, forwards, hop_transport, protocol, repo, telemetry,
};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

use pierwave_proto::{
    DesiredForward, ForwardEngine, ForwardProtocol, ForwardStrategy, ForwardTarget, TargetProbe,
    TunnelRole, TunnelSecurity, TunnelSpec, TunnelTargetRule,
};

/// 一条已通过校验的成员：带上服务器地址，供冲突提示与推导使用。
struct ValidatedMember {
    server_id: String,
    server_name: String,
    server_address: String,
    /// 该成员服务器的内网地址；组开关开启时用它替代 `server_address`。
    server_internal_address: Option<String>,
    listen_port: i64,
    priority: i64,
    weight: i64,
    /// 该服务器是否明确支持 nftables；未知按不支持处理。
    nftables_available: Option<bool>,
    /// 该服务器是否明确支持 P16 隧道；未知按不支持处理。
    tunnel_available: Option<bool>,
    /// 该服务器上报的 Agent 线协议版本；未知按不支持仅 UDP 处理。
    protocol_version: Option<i64>,
}

/// 一条已通过校验的组。
struct ValidatedGroup {
    name: Option<String>,
    strategy: GroupStrategy,
    /// 该组监听证书 id；入口组（seq = 0）必须为 `None`。
    cert_id: Option<String>,
    /// 入口组的公网展示端口；只用于展示，不参与下发。
    public_port: Option<i64>,
    /// 该组是否用成员服务器的内网地址被上一跳寻址。
    use_internal_address: bool,
    members: Vec<ValidatedMember>,
}

/// 组内成员的顺序：`(priority, server_id)` 升序——`priority` 小的优先（主备），
/// 同优先级按 `server_id` 稳定排序。
///
/// 仓储查询按 `priority ASC, rowid ASC` 排序；`rowid` 是插入顺序，同一个
/// `priority` 下会与 `chain-health` 的 `(priority, server_id)` 选出不同的
/// 代表成员（入口 / 出口 / 期望态第一目标会互相矛盾）。这里显式按
/// `(priority, server_id)` 再排一次，让 `/chains`、`derive_forwards` 与
/// chain-health 三个视图对「代表成员」始终给出同一台。
fn ordered_members(group: &ChainGroupWithMembers) -> Vec<&ChainGroupMember> {
    let mut members: Vec<&ChainGroupMember> = group.members.iter().collect();
    members.sort_by(|a, b| {
        a.priority
            .cmp(&b.priority)
            .then_with(|| a.server_id.cmp(&b.server_id))
    });
    members
}

fn to_proto_strategy(strategy: GroupStrategy) -> ForwardStrategy {
    match strategy {
        GroupStrategy::RoundRobin => ForwardStrategy::RoundRobin,
        GroupStrategy::Failover => ForwardStrategy::Failover,
        GroupStrategy::LowestLatency => ForwardStrategy::LowestLatency,
        GroupStrategy::IpHashed => ForwardStrategy::IpHashed,
        GroupStrategy::Weighted => ForwardStrategy::Weighted,
        GroupStrategy::LeastConn => ForwardStrategy::LeastConn,
    }
}

/// 成员权重落到线协议前的夹紧：写路径已校验 1–100，这里兜底历史脏数据 /
/// 手工改库，绝不让 0 或负数进入加权选路（否则该成员永远选不中）。
fn proto_weight(weight: i64) -> u32 {
    u32::try_from(weight.clamp(chains::WEIGHT_MIN, chains::WEIGHT_MAX)).unwrap_or(1)
}

/// 一台成员作为「下一跳」时实际使用的地址。
///
/// 下一组开启 `use_internal_address` 时用该成员服务器的 `internal_address`；
/// 保存路径已经保证它存在，期望态渲染也会用
/// [`chains::internal_address_blocked_reason`] 挡住缺失的链。这里的公网回退
/// 只针对手工改库 / 旧内存数据，正常 API 路径不会走到。
fn member_target_host(member: &ChainGroupMember, use_internal_address: bool) -> String {
    if !use_internal_address {
        return member.server_address.clone();
    }
    member
        .server_internal_address
        .as_deref()
        .map(str::trim)
        .filter(|address| !address.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| member.server_address.clone())
}

/// 组开关开启时，该组每一台成员都必须有内网地址；否则保存直接 400。
///
/// 入口组（seq = 0）没有上一跳，开关本身不产生地址变化；这里仍按「该组
/// 所有成员都填了」校验，保持前端「成员齐全才可勾选」的契约。
fn validate_internal_addresses(groups: &[ValidatedGroup]) -> AppResult<()> {
    for (seq, group) in groups.iter().enumerate() {
        if !group.use_internal_address {
            continue;
        }
        for member in &group.members {
            let has_address = member
                .server_internal_address
                .as_deref()
                .map(str::trim)
                .is_some_and(|address| !address.is_empty());
            if !has_address {
                return Err(AppError::coded(
                    "chain.internal_address_missing",
                    Some(json!({
                        "server": member.server_name,
                        "server_id": member.server_id,
                        "seq": seq,
                    })),
                    format!(
                        "服务器「{}」还没有填写内网地址，无法使用内网地址转发",
                        member.server_name
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// 纯推导：第 i 组每台成员各自得到一条 forward。
///
/// * `listen_port` = 成员自己的监听端口；
/// * `targets` = 第 i+1 组全部成员（按 priority 排序）；下一组只有一台时留空，
///   退回 `target_host/target_port` 兼容字段；
/// * 最后一组的 `targets` 为空，兼容字段指向链目标；
/// * `strategy` = **下一组**的策略（执行选路的是上一跳）；最后一组无 downstream，
///   策略无意义，取协议默认值；
/// * 组与成员都按 seq / priority 排序，调用方传入乱序也能正确串联。
///
/// `id` 用 `chain-<chain_id>-<seq>-<server_id>`：同组多台成员不会互相覆盖心跳状态。
pub(crate) fn derive_forwards(
    chain: &Chain,
    groups: &[ChainGroupWithMembers],
) -> Result<Vec<(String, DesiredForward)>, chains::BlockedReason> {
    // 空成员组 = 整链不下发。若继续推导，上一跳会把「没有下一跳」回退成
    // 直连最终目标，3 跳链静默变 2 跳；这里与 tunnel 的 downstream_missing
    // 同口径，对所有引擎统一拒绝整链。
    if let Some(reason) = chains::empty_group_blocked_reason(chain, groups) {
        return Err(reason);
    }

    let mut ordered: Vec<&ChainGroupWithMembers> = groups.iter().collect();
    ordered.sort_by_key(|group| group.group.seq);

    let mut derived = Vec::new();
    for (index, group) in ordered.iter().enumerate() {
        let next = ordered.get(index + 1).copied();
        // 执行选路的是**上一跳**，所以策略取下一组。单成员组没有选路空间：
        // 新策略（协议 27 才有）不回传旧 Agent 不认识的枚举值，归一成默认值；
        // 行为完全等价（只有一个目标可选），不是把多成员组降级成轮询。
        // 已存在的老策略（failover 等）仍原样透传，保持升级前的报文不变。
        let strategy = next
            .map(|next| {
                let parsed = GroupStrategy::from_db(&next.group.strategy);
                if next.members.len() > 1 || !parsed.requires_agent_v27() {
                    to_proto_strategy(parsed)
                } else {
                    ForwardStrategy::default()
                }
            })
            .unwrap_or_default();

        // 下一组决定本组的目标。单成员组走兼容字段（targets 为空）；
        // 多成员组才填充 targets，让上一跳按策略选路。
        //
        // 内网地址开关属于**被寻址的那一组**：下一组开启时，本组下发的
        // target 用下一组成员的 internal_address 替代公网 address。
        let (target_host, target_port, targets) = match next {
            Some(next) => {
                let next_members = ordered_members(next);
                let use_internal = next.group.use_internal_address;
                // 前面已统一拒绝空组；这里保留防御性错误而不是 panic。
                let first = next_members.first().ok_or_else(|| chains::BlockedReason {
                    code: "chain.group_empty".to_string(),
                    message: format!(
                        "第 {} 跳没有成员服务器，整条链未下发 / hop {} has no member servers, so the whole chain was not delivered",
                        next.group.seq + 1,
                        next.group.seq + 1
                    ),
                })?;
                let targets = if next_members.len() > 1 {
                    next_members
                        .iter()
                        .map(|member| ForwardTarget {
                            host: member_target_host(member, use_internal),
                            port: member.listen_port,
                            server_id: member.server_id.clone(),
                            // 链推导只产出 host；DNS pin 在 desired 最终定型前统一填。
                            resolved_ip: None,
                            // 加权策略读它；历史行 weight 由迁移默认 1。
                            // 写路径已校验 1–100，读路径仍夹紧，避免手改库产生非法值。
                            weight: proto_weight(member.weight),
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                (
                    member_target_host(first, use_internal),
                    first.listen_port,
                    targets,
                )
            }
            None => (chain.target_host.clone(), chain.target_port, Vec::new()),
        };

        for member in ordered_members(group) {
            derived.push((
                member.server_id.clone(),
                DesiredForward {
                    id: chains::forward_id(
                        &chain.id,
                        group.group.seq,
                        &member.server_id,
                        group.members.len(),
                    ),
                    listen_port: member.listen_port,
                    target_host: target_host.clone(),
                    target_port,
                    resolved_ip: None,
                    targets: targets.clone(),
                    strategy,
                    // 整条链共用一个引擎：推导时逐跳透传，Agent 按它分流。
                    engine: ForwardEngine::from_name(&chain.engine),
                    // 协议同样是链级开关：每一跳在自己的 listen_port 上都按它监听。
                    protocol: ForwardProtocol::from_name(&chain.protocol),
                    // 旧 `udp` 位继续填镜像值：只用于兼容旧 Agent。
                    udp: protocol::is_both(&chain.protocol),
                    // 只有最后一跳真正连链目标，才由它写 PROXY v2 头；
                    // 中间跳保持 false（它们连的是下一跳，不是落地）。
                    proxy_protocol: chain.proxy_protocol && next.is_none(),
                    // transport 由 derive_forwards_with_transports 叠加：明文链保持 None。
                    listen_transport: None,
                    remote_transport: None,
                    disable_udp: false,
                    listen_host: None,
                    tunnel: None,
                },
            ));
        }
    }
    Ok(derived)
}

fn default_enabled() -> bool {
    true
}

fn default_weight() -> i64 {
    1
}

#[derive(Deserialize)]
pub struct CreateChainHop {
    #[serde(default)]
    pub server_id: String,
    pub listen_port: i64,
}

/// 组内成员。`priority` 小的优先（主备）；`weight` 预留给加权，本轮只存不用。
#[derive(Deserialize)]
pub struct CreateChainMember {
    #[serde(default)]
    pub server_id: String,
    /// 监听端口：入口组（seq = 0）必填；中间组省略时由主控从端口池分配。
    #[serde(default)]
    pub listen_port: Option<i64>,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_weight")]
    pub weight: i64,
}

#[derive(Deserialize)]
pub struct CreateChainGroup {
    #[serde(default)]
    pub name: Option<String>,
    /// 缺省 = `round_robin`。非法值由领域层给出中文错误 + code。
    #[serde(default)]
    pub strategy: Option<String>,
    /// 该组 realm 监听证书；入口组（第一组）不允许填写。空串视为未填。
    #[serde(default)]
    pub cert_id: Option<String>,
    /// 入口组的公网展示端口（可选）；`null` / 省略 = 与入口成员监听端口相同。
    ///
    /// 只用于链列表 / 拓扑的入口展示，不参与下发；非入口组即使传了也会被忽略。
    #[serde(default)]
    pub public_port: Option<i64>,
    /// 该组是否用成员服务器的内网地址被上一跳寻址。
    ///
    /// 每组一个开关：开启后上一跳下发的 target 使用本组成员的
    /// `servers.internal_address`；组内任一成员没填内网地址时保存 400。
    /// 入口组（seq = 0）没有上一跳，开关保存后不产生地址变化。
    #[serde(default)]
    pub use_internal_address: bool,
    /// 组级监听端口（兼容契约）：成员自己没填时使用；中间组可省略。
    ///
    /// 多成员组的每个成员本来各有端口；组级值只是「都填同一个」的快捷写法，
    /// 省略时中间组的每个成员各自从所在服务器的端口池分配。
    #[serde(default)]
    pub listen_port: Option<i64>,
    /// 组的成员服务器列表（兼容契约）：`members` 为空时按顺序展开成单台成员。
    ///
    /// 新前端发 `members`；旧/简化客户端只发 `server_ids` 也能建链。
    #[serde(default)]
    pub server_ids: Vec<String>,
    #[serde(default)]
    pub members: Vec<CreateChainMember>,
}

#[derive(Deserialize)]
pub struct CreateChain {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub target_host: String,
    pub target_port: i64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// 整条链的引擎：`native` / `realm` / `nftables`；缺省 = `native`。
    #[serde(default)]
    pub engine: Option<String>,
    /// 整条链的监听协议：`tcp`（缺省）/ `udp` / `both`。
    ///
    /// 不传时由旧 `udp` 布尔位推导（`true` → `both`），保证旧客户端语义不变。
    #[serde(default)]
    pub protocol: Option<String>,
    /// 旧字段：整条链是否同时监听 UDP；仅在没传 `protocol` 时生效。
    #[serde(default)]
    pub udp: bool,
    /// 是否让**最后一跳**写 PROXY protocol v2 头（协议 28）。
    ///
    /// 只允许 TCP + native；中间跳永远不写头（它们不直接连链目标）。
    #[serde(default)]
    pub proxy_protocol: bool,
    /// 跳间加密模式：`none`（缺省，明文）或 `tls`。
    #[serde(default)]
    pub transport: Option<String>,
    /// 隧道安全模式：`tls`（缺省）或 `noise`；只对 `engine = tunnel` 有意义。
    #[serde(default)]
    pub tunnel_security: Option<String>,
    /// 旧字段：每组一台成员。新请求优先用 `groups`。
    #[serde(default)]
    pub hops: Vec<CreateChainHop>,
    #[serde(default)]
    pub groups: Vec<CreateChainGroup>,
    /// 从模板创建（与 `groups` / `hops` / `engine` / `protocol` / `transport` /
    /// `tunnel_security` 互斥）：模板展开成组，引擎与加密方式直接沿用模板。
    ///
    /// 互斥冲突返回 400 `chain.template_conflict`；模板不存在 404
    /// `chain_template.not_found`，已停用 400 `chain_template.disabled`。
    #[serde(default)]
    pub template_id: Option<String>,
    /// 模板链的入口端口（可选）：只覆盖**第一组第一台成员**的对外监听端口，
    /// 其余入口成员与所有中间跳仍自动分配。省略 / null = 全部自动分配。
    ///
    /// 只能和 `template_id` 一起使用（否则 400
    /// `chain.entry_port_requires_template`）；手工 `groups` 请把端口写在成员上。
    #[serde(default)]
    pub entry_port: Option<i64>,
}

#[derive(Deserialize)]
pub struct PatchChain {
    pub name: Option<String>,
    pub target_host: Option<String>,
    pub target_port: Option<i64>,
    pub enabled: Option<bool>,
    /// `native` / `realm` / `nftables`；`None` = 不改。
    pub engine: Option<String>,
    /// `tcp` / `udp` / `both`；`None` = 不改。
    pub protocol: Option<String>,
    /// 旧字段：`None` = 不改；`Some(true)` → `both`、`Some(false)` → `tcp`。
    /// 同时传 `protocol` 时以 `protocol` 为准。
    pub udp: Option<bool>,
    /// PROXY protocol v2（只作用于最后一跳）；`None` = 不改。
    pub proxy_protocol: Option<bool>,
    /// `none` / `tls`；`None` = 不改。
    pub transport: Option<String>,
    /// `tls` / `noise`；`None` = 不改。
    pub tunnel_security: Option<String>,
    /// 旧字段：`None` = 不改；`Some` = 整体替换（每组一台）。
    pub hops: Option<Vec<CreateChainHop>>,
    /// 新字段：`None` = 不改；`Some` = 整体替换。
    pub groups: Option<Vec<CreateChainGroup>>,
}

/// 旧 `hops` 请求 → 每组一台成员的 groups。旧行为因此完全保留。
fn groups_from_hops(hops: Vec<CreateChainHop>) -> Vec<CreateChainGroup> {
    hops.into_iter()
        .map(|hop| CreateChainGroup {
            name: None,
            strategy: None,
            cert_id: None,
            public_port: None,
            use_internal_address: false,
            listen_port: None,
            server_ids: Vec::new(),
            members: vec![CreateChainMember {
                server_id: hop.server_id,
                listen_port: Some(hop.listen_port),
                priority: 0,
                weight: 1,
            }],
        })
        .collect()
}

/// 把一组输入展开成有效成员：`members` 优先，只有它为空时才用 `server_ids`。
///
/// 组级 `listen_port` 是成员缺省值；成员自己显式填的端口优先。这样
/// 旧请求（每台成员都带端口）逐字段不变，新请求可以只给入口组端口。
fn expanded_members(group: &CreateChainGroup) -> Vec<CreateChainMember> {
    if !group.members.is_empty() {
        return group
            .members
            .iter()
            .map(|member| CreateChainMember {
                server_id: member.server_id.clone(),
                listen_port: member.listen_port.or(group.listen_port),
                priority: member.priority,
                weight: member.weight,
            })
            .collect();
    }
    group
        .server_ids
        .iter()
        .enumerate()
        .map(|(index, server_id)| CreateChainMember {
            server_id: server_id.clone(),
            listen_port: group.listen_port,
            priority: index as i64,
            weight: 1,
        })
        .collect()
}

async fn load_server_for_hop(state: &AppState, server_id: &str) -> AppResult<Server> {
    repo::servers::find_by_id(&state.db.pool, server_id)
        .await
        .map_err(|error| match error.downcast_ref::<sqlx::Error>() {
            Some(sqlx::Error::RowNotFound) => {
                AppError::not_found("server.not_found", None, "服务器不存在")
            }
            _ => AppError::Internal(error),
        })
}

/// 入口组对外端口只做范围校验：它不参与监听，也不与节点端口比较。
fn validate_public_port(port: i64) -> AppResult<()> {
    if (1..=65535).contains(&port) {
        Ok(())
    } else {
        Err(AppError::coded(
            "chain.public_port_invalid",
            Some(json!({ "min": 1, "max": 65535 })),
            "对外端口必须在 1-65535 之间",
        ))
    }
}

/// 校验组列表：组数、成员数、重复服务器、策略、端口范围/保留端口，以及与该服务器上
/// 节点 / 独立转发 / 其它链成员的端口冲突。
///
/// `listen_port` 的四种来源（优先级从高到低）：
/// 1. 成员显式填的端口（旧格式，逐字段兼容）；
/// 2. 组级 `listen_port`（兼容简化契约：多台成员共用同一个端口号）；
/// 3. PATCH 时该服务器在旧链里的端口（已有端口保持不变）；
/// 4. 中间组（seq >= 1）从端口池自动分配；入口组省略则 400。
///
/// 自动分配会先按服务器取出「forward + node + 其它链成员」占用集合，分配成功后
/// 立即写入集合，保证同一次保存内两组不会拿到同一个端口。
async fn resolve_groups(
    state: &AppState,
    inputs: &[CreateChainGroup],
    exclude_chain_id: Option<&str>,
    existing_groups: Option<&[ChainGroupWithMembers]>,
) -> AppResult<Vec<ValidatedGroup>> {
    chains::validate_group_count(inputs.len())?;

    // 先把兼容写法（members / server_ids）统一展开，后续只处理有效成员。
    let effective_members: Vec<Vec<CreateChainMember>> =
        inputs.iter().map(expanded_members).collect();

    // 先做纯字段校验（不查库），让「9 个成员」这类错误优先于「服务器不存在」。
    let server_ids_by_group: Vec<Vec<String>> = effective_members
        .iter()
        .map(|members| {
            members
                .iter()
                .map(|member| member.server_id.trim().to_string())
                .collect()
        })
        .collect();
    for (seq, server_ids) in server_ids_by_group.iter().enumerate() {
        chains::ensure_group_member_servers_unique(server_ids, seq as i64)?;
    }
    chains::ensure_chain_servers_unique(&server_ids_by_group)?;

    // 一条链里服务器不会重复（上面已校验），所以按 server_id 记录旧端口即可。
    // PATCH 只传了 groups 时，新增成员省略端口 → 分配新端口；已有成员省略端口 →
    // 保留它原来的端口。
    let existing_ports: HashMap<&str, i64> = existing_groups
        .into_iter()
        .flatten()
        .flat_map(|group| group.members.iter())
        .map(|member| (member.server_id.as_str(), member.listen_port))
        .collect();
    let mut occupied_by_server: HashMap<String, HashSet<i64>> = HashMap::new();

    let mut groups = Vec::with_capacity(inputs.len());
    for (seq, input) in inputs.iter().enumerate() {
        let seq = seq as i64;
        let members = &effective_members[seq as usize];
        chains::validate_group_member_count(members.len(), seq)?;
        let strategy = match input.strategy.as_deref() {
            Some(raw) => GroupStrategy::parse(raw)?,
            None => GroupStrategy::default(),
        };
        let name = chains::normalize_group_name(input.name.as_deref())?;
        let use_internal_address = input.use_internal_address;
        let cert_id = input
            .cert_id
            .as_deref()
            .map(str::trim)
            .filter(|cert| !cert.is_empty())
            .map(str::to_string);
        // 组级 public_port 只对入口组有意义；中间组的值没有展示位置，直接忽略。
        let public_port = match input.public_port {
            Some(port) if seq == 0 => {
                validate_public_port(port)?;
                Some(port)
            }
            _ => None,
        };

        let mut validated_members = Vec::with_capacity(members.len());
        for (index, member) in members.iter().enumerate() {
            let server_id = &server_ids_by_group[seq as usize][index];
            // 加权策略读这个值；范围与前端 / 迁移默认值保持一致（1–100）。
            chains::validate_weight(member.weight, seq)?;
            let server = load_server_for_hop(state, server_id).await?;
            let port_policy = PortPolicy::from_server(&server);

            let listen_port = match member.listen_port {
                Some(port) => {
                    forwards::validate_listen_port(port)?;
                    forwards::ensure_port_not_reserved(port)?;
                    // 手填端口同样受服务器的允许集合约束；不限制时是 no-op。
                    port_policy.ensure_allowed("chain.port_not_allowed", port, &server.name)?;
                    ensure_port_available(state, &server, port, exclude_chain_id).await?;
                    port
                }
                None => {
                    // 入口端口必须由用户明确给出：静默分配会让线上客户端失联。
                    chains::ensure_entry_port(seq, None)?;
                    if let Some(port) = existing_ports.get(server.id.as_str()).copied() {
                        // 更新链时保留旧端口；它已经在库里，跳过冲突检查以免
                        // 历史数据/并发写入把正常的“保存”卡死。端口策略只约束
                        // 本次新选择（手填 / 自动分配）的端口。
                        forwards::validate_listen_port(port)?;
                        forwards::ensure_port_not_reserved(port)?;
                        port
                    } else {
                        let occupied = match occupied_by_server.entry(server.id.clone()) {
                            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                                repo::chains::occupied_listen_ports(
                                    &state.db.pool,
                                    &server.id,
                                    exclude_chain_id,
                                )
                                .await?,
                            ),
                        };
                        let port = port_policy.allocate(&server.id, &server.name, occupied)?;
                        // 分配后立即加入集合：同一次保存内的后续组不会重复拿到它。
                        occupied.insert(port);
                        port
                    }
                }
            };

            validated_members.push(ValidatedMember {
                server_id: server.id,
                server_name: server.name,
                server_address: server.address,
                server_internal_address: server.internal_address,
                listen_port,
                priority: member.priority,
                weight: member.weight,
                nftables_available: server.nftables_available,
                tunnel_available: server.tunnel_available,
                protocol_version: server.protocol_version,
            });
        }

        groups.push(ValidatedGroup {
            name,
            strategy,
            cert_id,
            public_port,
            use_internal_address,
            members: validated_members,
        });
    }
    Ok(groups)
}

/// 一个显式端口是否和该服务器上的节点 / 独立转发 / 其它链成员冲突。
///
/// 错误码与文案保持原样（前端已经翻译过）；自动分配的端口不需要走这里，
/// 它从「已占用集合」里挑，天然避开这些冲突。
async fn ensure_port_available(
    state: &AppState,
    server: &Server,
    listen_port: i64,
    exclude_chain_id: Option<&str>,
) -> AppResult<()> {
    if let Some(node) = repo::nodes::find_by_port(&state.db.pool, &server.id, listen_port).await? {
        return Err(AppError::coded(
            "forward.port_conflict_node",
            Some(json!({
                "port": listen_port,
                "node": node.name,
                "node_id": node.id,
                "node_tag": node.tag,
                "server_id": server.id,
                "server_name": server.name,
            })),
            format!(
                "监听端口 {} 与服务器「{}」上的节点「{}」（tag {}）冲突",
                listen_port, server.name, node.name, node.tag
            ),
        ));
    }
    if let Some(forward) =
        repo::forwards::find_by_listen_port(&state.db.pool, &server.id, listen_port, None).await?
    {
        return Err(AppError::coded(
            "forward.port_conflict_forward",
            Some(json!({
                "port": listen_port,
                "name": forward.name,
                "id": forward.id,
                "server_id": server.id,
                "server_name": server.name,
            })),
            format!(
                "监听端口 {} 已被服务器「{}」上的转发规则「{}」占用",
                listen_port, server.name, forward.name
            ),
        ));
    }
    if let Some(conflict) = repo::chains::find_member_port_conflict(
        &state.db.pool,
        &server.id,
        listen_port,
        exclude_chain_id,
    )
    .await?
    {
        return Err(AppError::coded(
            "chain.port_conflict_hop",
            Some(json!({
                "port": listen_port,
                "chain_id": conflict.chain_id,
                "name": conflict.chain_name,
                "seq": conflict.seq + 1,
                "server_id": server.id,
                "server_name": server.name,
            })),
            format!(
                "监听端口 {} 已被服务器「{}」上的链「{}」第 {} 组占用",
                listen_port,
                server.name,
                conflict.chain_name,
                conflict.seq + 1
            ),
        ));
    }
    Ok(())
}

/// 用已保存的组构造同样的校验结构（PATCH 不改组时仍要检查自连）。
fn validated_from_existing(groups: &[ChainGroupWithMembers]) -> Vec<ValidatedGroup> {
    groups
        .iter()
        .map(|group| ValidatedGroup {
            name: group.group.name.clone(),
            strategy: GroupStrategy::from_db(&group.group.strategy),
            cert_id: group.group.cert_id.clone(),
            public_port: group.group.public_port,
            use_internal_address: group.group.use_internal_address,
            members: group
                .members
                .iter()
                .map(|member| ValidatedMember {
                    server_id: member.server_id.clone(),
                    server_name: member.server_name.clone(),
                    server_address: member.server_address.clone(),
                    server_internal_address: member.server_internal_address.clone(),
                    listen_port: member.listen_port,
                    priority: member.priority,
                    weight: member.weight,
                    nftables_available: member.nftables_available,
                    tunnel_available: member.tunnel_available,
                    protocol_version: member.server_protocol_version,
                })
                .collect(),
        })
        .collect()
}

/// 把每台成员服务器的 Agent 协议版本摊平成门禁函数的输入。
///
/// 链的每一跳都自己监听，所以「仅 UDP」要求**所有**成员都 >= 16；
/// 未知（None）由领域层按不支持处理。
fn member_protocol_versions(groups: &[ValidatedGroup]) -> Vec<(&str, Option<i64>)> {
    groups
        .iter()
        .flat_map(|group| group.members.iter())
        .map(|member| (member.server_name.as_str(), member.protocol_version))
        .collect()
}

/// 最后一跳的 Agent 协议版本：PROXY protocol v2 只要求真正连目标的那一跳。
///
/// `resolve_groups` 的输出顺序就是组顺序（seq 从 0 递增），最后一个元素即
/// 最后一跳；中间跳即使 Agent 较旧也不影响该开关。
fn last_hop_protocol_versions(groups: &[ValidatedGroup]) -> Vec<(&str, Option<i64>)> {
    groups
        .last()
        .map(|group| {
            group
                .members
                .iter()
                .map(|member| (member.server_name.as_str(), member.protocol_version))
                .collect()
        })
        .unwrap_or_default()
}

/// 加权 / 最少连接的保存门禁：整条链每一台成员都必须 >= 协议 27。
///
/// 旧 Agent 的 `ForwardStrategy` 枚举没有新变体，收到后整份期望态解析失败
/// （同一台服务器上的所有转发一起消失）。未知版本（NULL）按旧版处理，
/// 与 UDP / tunnel 的能力门禁同一口径；绝不把策略静默降级成轮询。
fn validate_strategy_agents(groups: &[ValidatedGroup]) -> AppResult<()> {
    let strategies: Vec<(GroupStrategy, usize)> = groups
        .iter()
        .map(|group| (group.strategy, group.members.len()))
        .collect();
    if !chains::strategy_needs_new_agent(&strategies) {
        return Ok(());
    }
    let servers: Vec<(&str, Option<i64>)> = groups
        .iter()
        .flat_map(|group| group.members.iter())
        .map(|member| (member.server_name.as_str(), member.protocol_version))
        .collect();
    chains::ensure_chain_strategy_supported(true, &servers)?;
    Ok(())
}

/// 自连回环检查：每组每台成员的任何目标（下一组所有成员，或最终 target）
/// 都不能指回自己的监听端口。
///
/// 只识别 loopback 远远不够：成员可以把目标填成自己服务器的公网地址、内网地址
/// 或解析到本机的域名，监听同一入口端口时同样会形成 accept→dial 自身的回环。
/// 这里复用转发写路径的 [`super::forwards::ensure_forward_not_self_loop`]，按每台
/// 成员服务器的真实地址集合（`address` / `internal_address` / 网卡 IP / 域名
/// 解析结果）判断；下一跳同时检查 `server_address` 与 `internal_address`，
/// 最后一组检查链目标。错误码沿用稳定的 `forward.self_loop`。
async fn ensure_targets_safe(
    state: &AppState,
    groups: &[ValidatedGroup],
    target_host: &str,
    target_port: i64,
) -> AppResult<()> {
    for (index, group) in groups.iter().enumerate() {
        let next: Vec<(String, i64)> = match groups.get(index + 1) {
            Some(next) => next
                .members
                .iter()
                .flat_map(|member| {
                    let mut hosts = vec![member.server_address.clone()];
                    if let Some(internal) = member
                        .server_internal_address
                        .as_deref()
                        .map(str::trim)
                        .filter(|address| !address.is_empty())
                    {
                        hosts.push(internal.to_string());
                    }
                    hosts
                        .into_iter()
                        .map(move |host| (host, member.listen_port))
                })
                .collect(),
            None => vec![(target_host.to_string(), target_port)],
        };
        for member in &group.members {
            // 目标端口与监听端口不同不可能形成自环：先跳过，避免为无关成员
            // 加载服务器或做 DNS 解析。
            if !next.iter().any(|(_, port)| *port == member.listen_port) {
                continue;
            }
            let server = load_server_for_hop(state, &member.server_id).await?;
            for (host, port) in &next {
                if *port != member.listen_port {
                    continue;
                }
                super::forwards::ensure_forward_not_self_loop(
                    state,
                    &server,
                    member.listen_port,
                    host,
                    *port,
                )
                .await?;
            }
        }
    }
    Ok(())
}

/// 推导时携带的逐组 transport。
///
/// `derive_forwards` 只关心拓扑；transport 是「链级安全模式」的产物，单独叠加，
/// 明文链传空切片时逐字节保持旧行为。
pub(crate) fn derive_forwards_with_transports(
    chain: &Chain,
    groups: &[ChainGroupWithMembers],
    transports: &[hop_transport::HopTransport],
) -> Result<Vec<(String, DesiredForward)>, chains::BlockedReason> {
    let mut derived = derive_forwards(chain, groups)?;
    if transports.is_empty() {
        return Ok(derived);
    }

    let mut ordered: Vec<&ChainGroupWithMembers> = groups.iter().collect();
    ordered.sort_by_key(|group| group.group.seq);
    let mut index_by_server: HashMap<&str, usize> = HashMap::new();
    for (index, group) in ordered.iter().enumerate() {
        for member in &group.members {
            index_by_server.insert(member.server_id.as_str(), index);
        }
    }
    for (server_id, forward) in &mut derived {
        let Some(index) = index_by_server.get(server_id.as_str()) else {
            continue;
        };
        let Some(transport) = transports.get(*index) else {
            continue;
        };
        forward.listen_transport = transport.listen.clone();
        forward.remote_transport = transport.remote.clone();
        forward.disable_udp = transport.disable_udp;
    }
    Ok(derived)
}

/// 隧道链推导的失败原因。
///
/// 失败一律是**整链不下发**：多跳链只要有任何一跳推导不出来（缺下一跳成员、
/// 下一跳地址为空等），都绝不能退化成 2 跳或「中间跳直连目标」——那会让用户
/// 以为流量走了 n 跳，实际只走了一半。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TunnelDeriveError {
    /// 稳定错误码（前端词典键；与 domain 的 `BlockedReason.code` 同一命名空间）。
    pub code: &'static str,
    /// 可读原因（中英双语）。
    pub message: String,
}

impl std::fmt::Display for TunnelDeriveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl TunnelDeriveError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// 中间跳的下一跳参数（TunnelSpec.downstream）构造不出来时的错误。
fn downstream_missing(seq: i64, why: &str) -> TunnelDeriveError {
    TunnelDeriveError::new(
        "chain.tunnel_downstream_missing",
        format!(
            "第 {} 跳缺少可用的下一跳（{why}）/ hop {} has no usable downstream ({why})",
            seq + 1,
            seq + 1
        ),
    )
}

/// P16 隧道的链推导：2–6 跳链 → 入口 Dialer + 中间 Listener+downstream + 出口 Listener。
///
/// * 第 0 组（入口）成员一条 Dialer：公开监听自己的 `listen_port`，每来一条
///   客户端连接就连第 1 组唯一成员；
/// * 第 i 组（1 ≤ i ≤ n-2）成员一条 Listener：接受上一跳的加密隧道，白名单
///   校验首帧（链目标）后**不直连目标**，而是用 `downstream` 向第 i+1 组建一条
///   新的加密隧道，帧层到帧层搬运；
/// * 第 n-1 组（出口）成员一条 Listener：接受隧道，只允许连链目标。
///
/// 相邻两跳**各自**用一段独立的隧道：第 i 段（i 是 Listener 所在组序）的
/// `hop_id = "{chain_id}:{i}"`、`hop_secret = HMAC(master_secret,
/// "tunnel/{chain_id}/{i}")`。2 跳链因此与升级前逐字段一致（段 1）。
///
/// `hop_secret_b64` 是「按段序号取 base64 密钥」的纯函数；调用方传入主控
/// 派生（见 `desired::render`），推导函数本身不碰数据库/时钟，便于单测。
///
/// 返回值是 `(server_id, DesiredForward)`；证书材料（路径/内容）由
/// `desired::render` 另外放进 `DesiredState.files`。
pub(crate) fn derive_tunnel_forwards(
    chain: &Chain,
    groups: &[ChainGroupWithMembers],
    hop_secret_b64: &dyn Fn(i64) -> String,
) -> Result<Vec<(String, DesiredForward)>, TunnelDeriveError> {
    let mut ordered: Vec<&ChainGroupWithMembers> = groups.iter().collect();
    ordered.sort_by_key(|group| group.group.seq);
    if ordered.len() < chains::TUNNEL_MIN_HOPS {
        return Err(TunnelDeriveError::new(
            "chain.tunnel_requires_two_hops",
            format!(
                "tunnel 引擎至少需要 2 跳（入口 Dialer + 出口 Listener），当前 {} 跳 / the tunnel engine needs at least 2 hops (entry dialer + exit listener), got {}",
                ordered.len(),
                ordered.len()
            ),
        ));
    }
    if ordered.len() > chains::TUNNEL_MAX_HOPS {
        return Err(TunnelDeriveError::new(
            "chain.tunnel_hop_limit",
            format!(
                "tunnel 引擎最多支持 {} 跳，当前 {} 跳 / the tunnel engine supports at most {} hops, got {}",
                chains::TUNNEL_MAX_HOPS,
                ordered.len(),
                chains::TUNNEL_MAX_HOPS,
                ordered.len()
            ),
        ));
    }

    // 先解析每一跳的「本跳监听地址」和「下一跳地址」，任何一跳缺成员/地址都
    // 在写任何 forward 之前失败，不会产出半条链。
    let mut hops: Vec<HopEndpoints> = Vec::with_capacity(ordered.len());
    for (index, group) in ordered.iter().enumerate() {
        let member = group.members.first().ok_or_else(|| {
            downstream_missing(index as i64, "该跳没有成员 / the hop has no member")
        })?;
        let host = member_target_host(member, group.group.use_internal_address);
        if host.trim().is_empty() {
            return Err(TunnelDeriveError::new(
                "chain.tunnel_downstream_missing",
                format!(
                    "第 {} 跳的地址为空，无法作为隧道对端 / hop {} has an empty address and cannot be a tunnel peer",
                    index + 1,
                    index + 1
                ),
            ));
        }
        hops.push(HopEndpoints {
            group_seq: group.group.seq,
            server_id: member.server_id.clone(),
            host,
            listen_port: member.listen_port,
            member_count: group.members.len(),
        });
    }

    let noise = tunnel_mode::is_noise(&chain.tunnel_security);
    let security = if noise {
        TunnelSecurity::Noise
    } else {
        TunnelSecurity::Tls
    };
    let ca_path = if noise {
        String::new()
    } else {
        crate::tunnel_cert::ca_path()
    };
    let final_target_rule = TunnelTargetRule {
        host: chain.target_host.clone(),
        ports: Some((chain.target_port as u16, chain.target_port as u16)),
    };
    // UDP 中继（P16.3）只在 2 跳链上有实现：中间跳的 QUIC endpoint 会直接连
    // 链目标，3+ 跳会绕过后续跳。保存/下发门禁已经拒绝；这里再保证推导结果
    // 不会给中间跳打开 UDP（防御性，绝不静默截短）。
    let udp = ordered.len() == chains::TUNNEL_MIN_HOPS && protocol::allows_udp(&chain.protocol);

    let mut derived = Vec::with_capacity(ordered.len());
    for (index, hop) in hops.iter().enumerate() {
        let forward_id =
            chains::forward_id(&chain.id, hop.group_seq, &hop.server_id, hop.member_count);
        if index == 0 {
            let next = &hops[1];
            let (hop_id, hop_secret) = segment(chain, hop_secret_b64, next.group_seq);
            derived.push((
                hop.server_id.clone(),
                DesiredForward {
                    id: forward_id,
                    listen_port: hop.listen_port,
                    target_host: next.host.clone(),
                    target_port: next.listen_port,
                    resolved_ip: None,
                    targets: Vec::new(),
                    strategy: Default::default(),
                    engine: ForwardEngine::Tunnel,
                    protocol: ForwardProtocol::Tcp,
                    udp: false,
                    listen_transport: None,
                    remote_transport: None,
                    disable_udp: false,
                    listen_host: None,
                    tunnel: Some(TunnelSpec {
                        role: TunnelRole::Dialer,
                        hop_id,
                        listen: format!("0.0.0.0:{}", hop.listen_port),
                        remote: host_port(&next.host, next.listen_port),
                        security,
                        cert_pem_path: String::new(),
                        key_pem_path: String::new(),
                        ca_pem_path: ca_path.clone(),
                        hop_secret,
                        allowed_targets: vec![
                            target_rule(&next.host, next.listen_port),
                            final_target_rule.clone(),
                        ],
                        udp,
                        downstream: None,
                        resolved_ip: None,
                    }),
                    proxy_protocol: false,
                },
            ));
            continue;
        }

        let last = index + 1 == hops.len();
        let (hop_id, hop_secret) = segment(chain, hop_secret_b64, hop.group_seq);
        // 每一跳的 Listener 白名单都只允许链目标：首帧请求是端到端的最终目标，
        // 中间跳既校验它，也把它原样送给下一段（不在这里做地址改写）。
        let allowed_targets = vec![final_target_rule.clone()];
        let downstream = if last {
            None
        } else {
            let next = &hops[index + 1];
            let (next_hop_id, next_secret) = segment(chain, hop_secret_b64, next.group_seq);
            // 内嵌 dialer 的白名单：第一条约束下一跳地址，最后一条是每连接
            // 请求的链目标（与入口 Dialer 的语义完全一致）。
            Some(Box::new(pierwave_proto::TunnelDownstream {
                hop_id: next_hop_id,
                remote: host_port(&next.host, next.listen_port),
                hop_secret: next_secret,
                ca_pem_path: ca_path.clone(),
                allowed_targets: vec![
                    target_rule(&next.host, next.listen_port),
                    final_target_rule.clone(),
                ],
                resolved_ip: None,
            }))
        };
        let (cert_pem_path, key_pem_path) = if noise {
            (String::new(), String::new())
        } else {
            (
                crate::tunnel_cert::cert_path(&hop.server_id),
                crate::tunnel_cert::key_path(&hop.server_id),
            )
        };
        derived.push((
            hop.server_id.clone(),
            DesiredForward {
                id: forward_id,
                listen_port: hop.listen_port,
                target_host: if last {
                    chain.target_host.clone()
                } else {
                    hops[index + 1].host.clone()
                },
                target_port: if last {
                    chain.target_port
                } else {
                    hops[index + 1].listen_port
                },
                resolved_ip: None,
                targets: Vec::new(),
                strategy: Default::default(),
                engine: ForwardEngine::Tunnel,
                protocol: ForwardProtocol::Tcp,
                udp: false,
                listen_transport: None,
                remote_transport: None,
                disable_udp: false,
                listen_host: None,
                tunnel: Some(TunnelSpec {
                    role: TunnelRole::Listener,
                    hop_id,
                    listen: format!("0.0.0.0:{}", hop.listen_port),
                    remote: String::new(),
                    security,
                    cert_pem_path,
                    key_pem_path,
                    ca_pem_path: String::new(),
                    hop_secret,
                    allowed_targets,
                    udp,
                    downstream,
                    resolved_ip: None,
                }),
                proxy_protocol: false,
            },
        ));
    }
    validate_tunnel_multihop_shape(chain, groups, &derived)?;
    Ok(derived)
}

/// 一跳的解析结果：本跳成员地址/端口 + 本组序号。
struct HopEndpoints {
    group_seq: i64,
    server_id: String,
    host: String,
    listen_port: i64,
    member_count: usize,
}

/// 推导结果的完整性自检：3+ 跳链的每一跳都必须落在正确角色上，
/// 中间跳必须带 `downstream` 且指向下一跳的 `hop_id`。
///
/// 这是「中间跳的 downstream 缺失 → 整链不下发」的最后一道闸：正常情况下
/// [`derive_tunnel_forwards`] 不会产出残缺结果，但任何未来的改动（或手工
/// 构造的期望态）都不能让一条 n 跳链悄悄退化成 n-1 跳。
pub(crate) fn validate_tunnel_multihop_shape(
    chain: &Chain,
    groups: &[ChainGroupWithMembers],
    derived: &[(String, DesiredForward)],
) -> Result<(), TunnelDeriveError> {
    let mut ordered: Vec<&ChainGroupWithMembers> = groups.iter().collect();
    ordered.sort_by_key(|group| group.group.seq);
    if ordered.len() <= chains::TUNNEL_MIN_HOPS {
        return Ok(());
    }
    let mut by_id: HashMap<&str, &TunnelSpec> = HashMap::new();
    for (_, forward) in derived {
        if let Some(tunnel) = forward.tunnel.as_ref() {
            by_id.insert(forward.id.as_str(), tunnel);
        }
    }
    let tunnel_of = |index: usize| -> Result<&TunnelSpec, TunnelDeriveError> {
        let group = ordered[index];
        let member = group.members.first().ok_or_else(|| {
            downstream_missing(index as i64, "该跳没有成员 / the hop has no member")
        })?;
        let id = chains::forward_id(
            &chain.id,
            group.group.seq,
            &member.server_id,
            group.members.len(),
        );
        by_id.get(id.as_str()).copied().ok_or_else(|| {
            downstream_missing(
                index as i64,
                "推导结果缺少该跳 / the hop is missing from the derived set",
            )
        })
    };

    let entry = tunnel_of(0)?;
    if entry.role != TunnelRole::Dialer || entry.downstream.is_some() {
        return Err(downstream_missing(
            0,
            "入口跳必须是 Dialer 且没有 downstream / the entry hop must be a dialer without downstream",
        ));
    }
    for index in 1..ordered.len() {
        let tunnel = tunnel_of(index)?;
        if tunnel.role != TunnelRole::Listener {
            return Err(downstream_missing(
                index as i64,
                "中间/出口跳必须是 Listener / middle and exit hops must be listeners",
            ));
        }
        if index + 1 == ordered.len() {
            if tunnel.downstream.is_some() {
                return Err(downstream_missing(
                    index as i64,
                    "出口跳不能有 downstream / the exit hop must not have downstream",
                ));
            }
            continue;
        }
        let next = tunnel_of(index + 1)?;
        let Some(downstream) = tunnel.downstream.as_ref() else {
            return Err(downstream_missing(
                index as i64,
                "中间跳缺少 downstream，不能直连链目标 / the middle hop is missing downstream and must not dial the chain target",
            ));
        };
        if downstream.remote.trim().is_empty() {
            return Err(downstream_missing(
                index as i64,
                "downstream.remote 为空 / downstream.remote is empty",
            ));
        }
        if downstream.hop_id != next.hop_id {
            return Err(downstream_missing(
                index as i64,
                "downstream 的 hop_id 与下一跳不一致 / downstream hop_id does not match the next hop",
            ));
        }
        if downstream.allowed_targets.last().is_none() {
            return Err(downstream_missing(
                index as i64,
                "downstream 缺少目标白名单 / downstream has no target allowlist",
            ));
        }
    }
    Ok(())
}

/// 第 `listener_seq` 段的 `(hop_id, hop_secret)`。
fn segment(
    chain: &Chain,
    hop_secret_b64: &dyn Fn(i64) -> String,
    listener_seq: i64,
) -> (String, String) {
    (
        format!("{}:{}", chain.id, listener_seq),
        hop_secret_b64(listener_seq),
    )
}

fn target_rule(host: &str, port: i64) -> TunnelTargetRule {
    TunnelTargetRule {
        host: host.to_string(),
        ports: Some((port as u16, port as u16)),
    }
}

/// 拼接 `host:port`；IPv6 字面量必须加方括号，否则 Dialer 的
/// `SocketAddr` 解析会失败（虽然兼容分支也能拆，但方括号是标准写法）。
fn host_port(host: &str, port: i64) -> String {
    let host = host.trim();
    if host.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv6()) {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// tunnel 链的保存门禁：2–6 跳 / 每组 1 台 / 无 realm transport /
/// UDP 中继仅在 TLS 的 2 跳链 / 3+ 跳要求每台 Agent 协议版本足够新 /
/// 所有成员都明确上报 `tunnel_available = true`。
///
/// 「未知」与 `false` 都拒绝：旧 Agent 收到 `engine = tunnel` 会因为不认识的
/// 枚举值让整份期望态解析失败，必须在写路径挡住。保存后成员能力可能变化
/// （换 Agent / 降级），下发路径由 [`pierwave_domain::chains::tunnel_blocked_reason`]
/// 再挡一次，两处语义一致。
fn validate_tunnel_chain(
    engine_name: &str,
    protocol: &str,
    transport: &str,
    tunnel_security: &str,
    groups: &[ValidatedGroup],
) -> AppResult<()> {
    if !engine::is_tunnel(engine_name) {
        return Ok(());
    }
    if groups.len() < chains::TUNNEL_MIN_HOPS {
        return Err(AppError::coded(
            "chain.tunnel_requires_two_hops",
            Some(json!({ "hops": groups.len() })),
            format!(
                "tunnel 引擎至少需要 2 跳（入口 Dialer + 出口 Listener），当前 {} 跳 / the tunnel engine needs at least 2 hops (entry dialer + exit listener), got {}",
                groups.len(),
                groups.len()
            ),
        ));
    }
    if groups.len() > chains::TUNNEL_MAX_HOPS {
        return Err(AppError::coded(
            "chain.tunnel_hop_limit",
            Some(json!({
                "hops": groups.len(),
                "max": chains::TUNNEL_MAX_HOPS,
            })),
            format!(
                "tunnel 引擎最多支持 {} 跳，当前 {} 跳 / the tunnel engine supports at most {} hops, got {}",
                chains::TUNNEL_MAX_HOPS,
                groups.len(),
                chains::TUNNEL_MAX_HOPS,
                groups.len()
            ),
        ));
    }
    if let Some((seq, group)) = groups
        .iter()
        .enumerate()
        .find(|(_, group)| group.members.len() != 1)
    {
        return Err(AppError::coded(
            "chain.tunnel_single_member",
            Some(json!({ "seq": seq, "members": group.members.len() })),
            format!(
                "tunnel 引擎当前只支持每组 1 台成员（第 {} 组有 {} 台）/ the tunnel engine supports exactly one member per group (group {} has {})",
                seq + 1,
                group.members.len(),
                seq + 1,
                group.members.len()
            ),
        ));
    }
    // tunnel 端点始终监听 TCP（Agent 侧 tunnel supervisor 只 bind TCP），仅 UDP
    // 的链无法按配置生效：保存 / 更新统一拒绝，绝不悄悄多开一个 TCP 端口。
    if protocol::is_udp_only(protocol) {
        return Err(AppError::coded(
            "chain.tunnel_udp_not_supported",
            Some(json!({
                "protocol": protocol,
                "engine": engine::TUNNEL,
                "supported": [protocol::TCP, protocol::BOTH],
            })),
            "tunnel 引擎的链至少包含 TCP，不支持仅 UDP；请把链协议改为 tcp 或 both，或改用其他引擎 / tunnel chains always include TCP and cannot be UDP-only; use protocol tcp or both, or choose another engine",
        ));
    }
    // Noise 安全封装从协议 20 开始；旧 Agent 不支持 tunnel 的 Noise 握手，
    // 保存 / 更新直接拒绝（下发路径由 tunnel_blocked_reason 再挡一次）。
    if tunnel_mode::is_noise(tunnel_security) {
        let mut stale: Vec<&str> = groups
            .iter()
            .flat_map(|group| group.members.iter())
            .filter(|member| {
                !member
                    .protocol_version
                    .is_some_and(|version| version >= chains::TUNNEL_SECURITY_MIN_PROTOCOL_VERSION)
            })
            .map(|member| member.server_name.as_str())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if !stale.is_empty() {
            stale.sort_unstable();
            return Err(AppError::coded(
                "chain.tunnel_security_requires_agent_upgrade",
                Some(json!({
                    "server": stale.join("、"),
                    "servers": stale,
                    "required": chains::TUNNEL_SECURITY_MIN_PROTOCOL_VERSION,
                    "protocol": protocol,
                    "tunnel_security": tunnel_mode::NOISE,
                })),
                format!(
                    "tunnel 的 Noise 安全模式需要每台服务器的 Agent 协议版本 ≥ {}：{} / tunnel Noise security requires agent protocol >= {} on every server: {}",
                    chains::TUNNEL_SECURITY_MIN_PROTOCOL_VERSION,
                    stale.join("、"),
                    chains::TUNNEL_SECURITY_MIN_PROTOCOL_VERSION,
                    stale.join(", ")
                ),
            ));
        }
    }
    // UDP 中继（protocol = both）从协议 21 开始；旧 Agent 会忽略
    // TunnelSpec.udp，用户以为 UDP 已中继实际只有 TCP。仅 UDP 已在上面拒绝。
    if protocol::allows_udp(protocol) {
        let mut stale: Vec<&str> = groups
            .iter()
            .flat_map(|group| group.members.iter())
            .filter(|member| {
                !member
                    .protocol_version
                    .is_some_and(|version| version >= chains::TUNNEL_UDP_MIN_PROTOCOL_VERSION)
            })
            .map(|member| member.server_name.as_str())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if !stale.is_empty() {
            stale.sort_unstable();
            return Err(AppError::coded(
                "chain.tunnel_udp_requires_agent_upgrade",
                Some(json!({
                    "server": stale.join("、"),
                    "servers": stale,
                    "required": chains::TUNNEL_UDP_MIN_PROTOCOL_VERSION,
                    "protocol": protocol,
                })),
                format!(
                    "tunnel 的 UDP 中继需要每台服务器的 Agent 协议版本 ≥ {}：{} / tunnel UDP relay requires agent protocol >= {} on every server: {}",
                    chains::TUNNEL_UDP_MIN_PROTOCOL_VERSION,
                    stale.join("、"),
                    chains::TUNNEL_UDP_MIN_PROTOCOL_VERSION,
                    stale.join(", ")
                ),
            ));
        }
    }
    // UDP 中继（P16.3）只在 2 跳链上实现：中间跳的 QUIC endpoint 会直接连
    // 链目标，3+ 跳会绕过后续跳。保存时直接拒绝，避免下发一条「少走几跳」
    // 的链（fail closed）。
    if protocol::allows_udp(protocol) && groups.len() > chains::TUNNEL_MIN_HOPS {
        return Err(AppError::coded(
            "chain.tunnel_udp_requires_two_hops",
            Some(json!({
                "protocol": protocol,
                "hops": groups.len(),
                "max_hops": chains::TUNNEL_MIN_HOPS,
            })),
            "tunnel 的 UDP 中继当前只支持 2 跳链 / the tunnel UDP relay currently supports exactly 2 hops",
        ));
    }
    // Noise + UDP（协议 25）：QUIC 用 hop_secret 派生的自签证书 + 指纹固定。
    // 协议 24 及更早的 Agent 会直接拒绝该组合并让端点启动失败；保存时要求
    // 每台成员都已升级，避免下发一条注定失败的链（fail closed）。
    if protocol::allows_udp(protocol) && tunnel_mode::is_noise(tunnel_security) {
        let stale: Vec<&str> = groups
            .iter()
            .flat_map(|group| group.members.iter())
            .filter(|member| {
                !member
                    .protocol_version
                    .is_some_and(|version| version >= chains::TUNNEL_NOISE_UDP_MIN_PROTOCOL_VERSION)
            })
            .map(|member| member.server_name.as_str())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if !stale.is_empty() {
            let mut stale = stale;
            stale.sort_unstable();
            return Err(AppError::coded(
                "chain.tunnel_noise_udp_requires_upgrade",
                Some(json!({
                    "server": stale.join("、"),
                    "servers": stale,
                    "required": chains::TUNNEL_NOISE_UDP_MIN_PROTOCOL_VERSION,
                    "protocol": protocol,
                    "tunnel_security": tunnel_mode::NOISE,
                })),
                format!(
                    "Noise 模式的 UDP 中继需要每台服务器的 Agent 协议版本 ≥ {}（旧 Agent 无法在 QUIC 上完成 PSK 认证）：{} / the Noise-mode UDP relay requires agent protocol >= {} (older agents cannot authenticate over QUIC): {}",
                    chains::TUNNEL_NOISE_UDP_MIN_PROTOCOL_VERSION,
                    stale.join("、"),
                    chains::TUNNEL_NOISE_UDP_MIN_PROTOCOL_VERSION,
                    stale.join(", ")
                ),
            ));
        }
    }
    if hop_transport::is_tls(transport) {
        return Err(AppError::coded(
            "chain.tunnel_transport_conflict",
            Some(json!({ "transport": transport })),
            "tunnel 自带 TLS，不能再选择 realm 的 transport=tls / the tunnel brings its own TLS and cannot reuse realm transport=tls",
        ));
    }
    // 3+ 跳：每一跳都要能解析 `downstream`，必须是协议版本足够新的 Agent。
    // 旧 Agent 会忽略该字段、把中间跳当出口，静默截短跳数——保存即拒绝。
    if groups.len() > chains::TUNNEL_MIN_HOPS {
        let stale: Vec<&str> = groups
            .iter()
            .flat_map(|group| group.members.iter())
            .filter(|member| {
                !member
                    .protocol_version
                    .is_some_and(|version| version >= chains::TUNNEL_MULTIHOP_MIN_PROTOCOL_VERSION)
            })
            .map(|member| member.server_name.as_str())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if !stale.is_empty() {
            let mut stale = stale;
            stale.sort_unstable();
            return Err(AppError::coded(
                "chain.tunnel_multihop_requires_upgrade",
                Some(json!({
                    "server": stale.join("、"),
                    "servers": stale,
                    "required": chains::TUNNEL_MULTIHOP_MIN_PROTOCOL_VERSION,
                })),
                format!(
                    "3+ 跳 tunnel 链需要每台服务器的 Agent 协议版本 ≥ {}（旧 Agent 会静默截短跳数）：{} / multi-hop tunnel chains require agent protocol >= {} (older agents would silently shorten the chain): {}",
                    chains::TUNNEL_MULTIHOP_MIN_PROTOCOL_VERSION,
                    stale.join("、"),
                    chains::TUNNEL_MULTIHOP_MIN_PROTOCOL_VERSION,
                    stale.join(", ")
                ),
            ));
        }
    }
    let unsupported: Vec<&str> = groups
        .iter()
        .flat_map(|group| group.members.iter())
        .filter(|member| member.tunnel_available != Some(true))
        .map(|member| member.server_name.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if !unsupported.is_empty() {
        return Err(AppError::coded(
            "chain.tunnel_unavailable",
            Some(json!({ "servers": unsupported })),
            format!(
                "以下服务器的 Agent 不支持 tunnel 引擎（需要升级到带 tunnel 能力的版本）：{} / these servers run agents without tunnel support: {}",
                unsupported.join("、"),
                unsupported.join(", ")
            ),
        ));
    }
    Ok(())
}

/// 保存时校验链的加密配置：结构规则 + 证书内容。
///
/// **不在这里拒绝「Agent 能力未知」**：服务器可能暂时离线，未知不等于不支持。
/// 保存后若仍不具备条件，`blocked_reason` 与 apply 的 warnings 会说明原因，
/// 下发时整链跳过（绝不回退明文）。
async fn validate_transport(
    state: &AppState,
    transport: &str,
    engine: &str,
    protocol: &str,
    groups: &[ValidatedGroup],
) -> AppResult<()> {
    let group_certs: Vec<Option<&str>> = groups
        .iter()
        .map(|group| group.cert_id.as_deref())
        .collect();
    hop_transport::validate_chain(transport, engine, protocol, &group_certs)?;
    if !hop_transport::is_tls(transport) {
        return Ok(());
    }
    for (seq, group) in groups.iter().enumerate().skip(1) {
        let cert_id = group.cert_id.as_deref().unwrap_or_default();
        let cert = repo::certificates::find_by_ids(&state.db.pool, &[cert_id.to_string()])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                AppError::coded(
                    "chain.tls_cert_not_found",
                    Some(json!({ "cert_id": cert_id, "seq": seq })),
                    format!("第 {} 组引用的证书不存在", seq + 1),
                )
            })?;
        hop_transport::validate_certificate(&cert, repo::now())?;
    }
    Ok(())
}

/// nftables 链的结构 / 能力门禁（保存与视图共用）。
///
/// * `seq >= 1` 的多成员组需要选路：只有 `round_robin` / `weighted` /
///   `ip_hashed` 能由内核 `numgen`/`jhash` 实现；`failover` / `lowest_latency`
///   / `least_conn` 明确拒绝（`chain.nftables_strategy_unsupported`）；
/// * 多目标还要求链上每台 Agent 协议版本 >= 29：旧 Agent 只认单目标，
///   会拒绝多目标并让端口不转发——绝不降级成「只发第一个目标」；
/// * 链上任意成员服务器没有明确上报 `nftables_available = true` 都拒绝，
///   避免旧 Agent 收到不认识的枚举值。
fn validate_nftables_chain(engine_name: &str, groups: &[ValidatedGroup]) -> AppResult<()> {
    if !engine::is_nftables(engine_name) {
        return Ok(());
    }
    let strategies: Vec<(GroupStrategy, usize)> = groups
        .iter()
        .map(|group| (group.strategy, group.members.len()))
        .collect();
    let servers: Vec<(&str, Option<i64>)> = groups
        .iter()
        .flat_map(|group| group.members.iter())
        .map(|member| (member.server_name.as_str(), member.protocol_version))
        .collect();
    chains::validate_nftables_multi_target(&strategies, &servers)?;
    let unsupported: Vec<&str> = groups
        .iter()
        .flat_map(|group| group.members.iter())
        .filter(|member| member.nftables_available != Some(true))
        .map(|member| member.server_name.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if !unsupported.is_empty() {
        let mut names = unsupported;
        names.sort_unstable();
        return Err(AppError::coded(
            "chain.nftables_unavailable",
            Some(json!({ "servers": names })),
            format!(
                "以下服务器没有可用的 nftables（需要安装 nft 并以 root 运行）：{}",
                names.join("、")
            ),
        ));
    }
    Ok(())
}

/// 链视图里的「为什么没下发」：capacity / 证书不满足时给用户看的原因。
///
/// 判定本身只有一份：[`pierwave_domain::chains::blocked_reason`]。这里只负责
/// 把证书批量读出来（仓储 `blocked_reasons` 一次 `IN (...)` 查完），
/// 与概览 `repo::overview` 的计数共用同一规则，不会再出现两套口径。
async fn chain_blocked_reason(
    state: &AppState,
    chain: &ChainWithGroups,
) -> AppResult<Option<pierwave_domain::chains::BlockedReason>> {
    let mut reasons =
        repo::chains::blocked_reasons(&state.db.pool, std::slice::from_ref(chain), repo::now())
            .await?;
    Ok(reasons.remove(&chain.chain.id))
}

fn new_groups(groups: &[ValidatedGroup]) -> Vec<repo::chains::NewChainGroup> {
    groups
        .iter()
        .map(|group| repo::chains::NewChainGroup {
            name: group.name.clone(),
            strategy: group.strategy.as_str().to_string(),
            cert_id: group.cert_id.clone(),
            public_port: group.public_port,
            use_internal_address: group.use_internal_address,
            members: group
                .members
                .iter()
                .map(|member| repo::chains::NewChainGroupMember {
                    server_id: member.server_id.clone(),
                    listen_port: member.listen_port,
                    priority: member.priority,
                    weight: member.weight,
                })
                .collect(),
        })
        .collect()
}

/// 链写操作后下发到「所有受影响的服务器」：旧成员服务器也要，否则 PATCH
/// 删掉一组后，那台机器上的转发会一直留到下一次对账。
///
/// 和节点 / 出站 / 路由 / forward 共用 `write_apply` 的 2.5 秒合并窗口：
/// 同一批链写入只渲染、下发一次，所有服务器先一起入队再并发等结果。
async fn mark_servers_dirty_and_apply(
    state: &AppState,
    headers: &HeaderMap,
    server_ids: &[String],
) -> AppResult<super::desired::ApplyConfirmation> {
    // 链的写入已提交：apply 失败收敛成 200 + applied=false / apply_failures，
    // 不能返回 502 让管理员以为链没保存而重复创建。
    super::desired::write_apply_servers_lenient(state, headers, server_ids).await
}

fn chain_server_ids(chain: &ChainWithGroups) -> Vec<String> {
    chain
        .groups
        .iter()
        .flat_map(|group| group.members.iter())
        .map(|member| member.server_id.clone())
        .collect()
}

fn member_forward_id(chain_id: &str, member: &ChainGroupMember, member_count: usize) -> String {
    chains::forward_id(chain_id, member.seq, &member.server_id, member_count)
}

/// 链列表 / 详情展示可用率的窗口：24 小时。
const AVAILABILITY_WINDOW_SECS: i64 = 86_400;

/// 一条链里所有成员的转发 id（每台成员一条，顺序与 groups 一致）。
fn chain_forward_ids(chain: &ChainWithGroups) -> Vec<String> {
    chain
        .groups
        .iter()
        .flat_map(|group| group.members.iter())
        .map(|member| member_forward_id(&chain.chain.id, member, chain_member_count(chain, member)))
        .collect()
}

/// 成员所在组的成员数（`forward_id` 的组成部分）。
fn chain_member_count(chain: &ChainWithGroups, member: &ChainGroupMember) -> usize {
    chain
        .groups
        .iter()
        .find(|group| group.group.id == member.group_id)
        .map(|group| group.members.len())
        .unwrap_or(1)
}

/// 链降级告警策略：阈值默认 99%、连续 3 次确认、连续 3 次恢复、
/// 至少 3 个失败探测才视为不健康，均可由环境变量覆盖。
///
/// `PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD`（百分比 0..=100）/
/// `PIERWAVE_CHAIN_DEGRADED_STREAK` / `PIERWAVE_CHAIN_DEGRADED_RECOVERY_STREAK` /
/// `PIERWAVE_CHAIN_DEGRADED_MIN_FAILURES`（均 1..=100）。非法值回落默认值。
fn probe_policy() -> telemetry::DegradationPolicy {
    let threshold = std::env::var("PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD").ok();
    let streak = std::env::var("PIERWAVE_CHAIN_DEGRADED_STREAK").ok();
    let recovery = std::env::var("PIERWAVE_CHAIN_DEGRADED_RECOVERY_STREAK").ok();
    let min_failures = std::env::var("PIERWAVE_CHAIN_DEGRADED_MIN_FAILURES").ok();
    telemetry::DegradationPolicy::from_raw_with_hysteresis(
        threshold.as_deref(),
        streak.as_deref(),
        recovery.as_deref(),
        min_failures.as_deref(),
    )
}

/// 一次查出若干链在 24h 窗口内的逐 forward 探测计数。
///
/// 固定 1 条 SQL；没有样本的 forward 不在 map 里，读路径据此输出 null。
async fn load_probe_totals(
    state: &AppState,
    chains_list: &[ChainWithGroups],
) -> AppResult<HashMap<String, telemetry::ProbeCounts>> {
    let mut ids: Vec<String> = chains_list.iter().flat_map(chain_forward_ids).collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let now = repo::now();
    Ok(repo::chain_probe::totals_for_forwards(
        &state.db.pool,
        &ids,
        now - AVAILABILITY_WINDOW_SECS,
        now + telemetry::PROBE_BUCKET_SECS,
    )
    .await?)
}

/// 心跳后的可用率告警评估（旁路，失败只 debug）。
///
/// 只看**已启用**且包含这台服务器的链；窗口是最近 15 分钟（比 24h 更灵敏，
/// 见 `telemetry::DEGRADED_WINDOW_SECS`）。连续 N 次低于阈值才发一次
/// `chain_degraded`，恢复后重新武装。不新增事件类型。
#[cfg(test)]
pub(crate) async fn evaluate_availability_alerts_for_server(state: &AppState, server_id: &str) {
    let chains_list = match repo::chains::list_for_server(&state.db.pool, server_id).await {
        Ok(list) => list,
        Err(error) => {
            tracing::warn!(error = %error, "可用率告警：读取链列表失败");
            return;
        }
    };
    evaluate_availability_alerts_for_chains(state, &chains_list).await;
}

/// 已读出拓扑时的可用率告警评估。
///
/// 固定查询次数：1 条探测计数（所有成员一次 `IN`）+ 1 条降级状态（所有链
/// 一次 `IN`）；只有状态真正变化时才逐链写回。逐链查库会随链数增长，心跳
/// 每 15 秒一轮不能接受。
pub(crate) async fn evaluate_availability_alerts_for_chains(
    state: &AppState,
    chains_list: &[ChainWithGroups],
) {
    let chains_list: Vec<&ChainWithGroups> = chains_list
        .iter()
        .filter(|chain| chain.chain.enabled)
        .collect();
    if chains_list.is_empty() {
        return;
    }
    let policy = probe_policy();
    let now = repo::now();
    let mut forward_ids: Vec<String> = chains_list
        .iter()
        .flat_map(|chain| chain_forward_ids(chain))
        .collect();
    forward_ids.sort();
    forward_ids.dedup();
    let totals = match repo::chain_probe::totals_for_forwards(
        &state.db.pool,
        &forward_ids,
        now - telemetry::DEGRADED_WINDOW_SECS,
        now + telemetry::PROBE_BUCKET_SECS,
    )
    .await
    {
        Ok(totals) => totals,
        Err(error) => {
            tracing::warn!(error = %error, "可用率告警：读取探测样本失败");
            return;
        }
    };
    let mut chain_ids: Vec<String> = chains_list
        .iter()
        .map(|chain| chain.chain.id.clone())
        .collect();
    chain_ids.sort();
    chain_ids.dedup();
    let states = match repo::chain_probe::degradations(&state.db.pool, &chain_ids).await {
        Ok(states) => states,
        Err(error) => {
            tracing::warn!(error = %error, "可用率告警：读取降级状态失败");
            return;
        }
    };

    for chain in chains_list {
        let ids = chain_forward_ids(chain);
        let counts = telemetry::fold_probe_counts(
            ids.iter()
                .filter_map(|forward_id| totals.get(forward_id).copied()),
        );
        let health = telemetry::probe_health(counts);
        let before = states.get(&chain.chain.id).copied().unwrap_or_default();
        let (next, should_alert) = telemetry::observe_degradation(before, health, policy);
        if next != before {
            if let Err(error) =
                repo::chain_probe::save_degradation(&state.db.pool, &chain.chain.id, next, now)
                    .await
            {
                tracing::warn!(error = %error, "可用率告警：写入降级状态失败");
                continue;
            }
        }
        if !should_alert {
            continue;
        }
        let Some(availability) = health.availability else {
            continue;
        };
        crate::alerts::notify(
            state,
            crate::alerts::AlertKind::ChainDegraded,
            &chain.chain.id,
            "转发链可用率下降 / Relay chain availability degraded",
            &format!(
                "链 {} 最近 {} 分钟可用率 {:.2}%（探测失败率近似），连续 {} 次低于阈值 {:.2}% / Chain {} availability is {:.2}% over the last {} minutes (probe failure approximation), below the {:.2}% threshold for {} consecutive checks",
                chain.chain.name,
                telemetry::DEGRADED_WINDOW_SECS / 60,
                availability * 100.0,
                next.consecutive_below,
                policy.threshold_percent,
                chain.chain.name,
                availability * 100.0,
                telemetry::DEGRADED_WINDOW_SECS / 60,
                policy.threshold_percent,
                next.consecutive_below,
            ),
        )
        .await;
    }
}

async fn load_status_map(
    state: &AppState,
    chains_list: &[ChainWithGroups],
) -> AppResult<HashMap<String, ForwardStatusRow>> {
    let mut ids: Vec<String> = chains_list.iter().flat_map(chain_forward_ids).collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(repo::forwards::list_status_by_ids(&state.db.pool, &ids)
        .await?
        .into_iter()
        .map(|row| (row.forward_id.clone(), row))
        .collect())
}

/// 读取一条 `forward_status` 行里的逐目标探测结果。
///
/// JSON 由仓储按 `pierwave_domain::repo::forwards::NewTargetProbe` 写入，
/// 与线协议的 `TargetProbe` 同形；协议 30 的 `active` 原样透传（旧 Agent
/// 缺键为 None，不做二次推断）。旧 Agent 没有 targets（列为 NULL）或
/// 历史脏数据都按「未探测」处理，绝不让整条链视图 500。
fn status_target_probes(row: Option<&ForwardStatusRow>) -> Vec<TargetProbe> {
    row.and_then(|row| row.targets_json.as_deref())
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default()
}

/// 上一跳对某个成员的实测 RTT。
///
/// 一台成员可能被多台上一跳同时探测（上一组有多台成员），此时取**最小值**：
/// 链路的「第 i 段」应该代表最快可达的那条路径，而不是最慢的一次探测。
/// 没有任何上一跳成功测到它时返回 `None`（主控据此输出 null，不是 0ms）。
fn previous_hop_latency(
    statuses: &HashMap<String, ForwardStatusRow>,
    chain_id: &str,
    previous_group: &ChainGroupWithMembers,
    group: &ChainGroupWithMembers,
    member: &ChainGroupMember,
) -> Option<u32> {
    let multiple = group.members.len() > 1;
    ordered_members(previous_group)
        .into_iter()
        .filter_map(|previous| {
            let forward_id = member_forward_id(chain_id, previous, previous_group.members.len());
            status_target_probes(statuses.get(&forward_id))
                .into_iter()
                .filter(|probe| probe.ok)
                // 多成员组的目标一定带 server_id；单成员组走兼容字段时
                // Agent 拿不到 server_id（空串），按「唯一成员」匹配。
                .filter(|probe| {
                    if multiple {
                        probe.server_id == member.server_id
                    } else {
                        probe.server_id.is_empty() || probe.server_id == member.server_id
                    }
                })
                .filter_map(|probe| probe.latency_ms)
                .min()
        })
        .min()
}

/// 最后一跳成员到链目标的实测 RTT。
///
/// 链目标不是服务器，Agent 上报的 `server_id` 是空串；失败 / 未探测 = `None`。
fn chain_target_latency(
    statuses: &HashMap<String, ForwardStatusRow>,
    chain_id: &str,
    group: &ChainGroupWithMembers,
    member: &ChainGroupMember,
) -> Option<u32> {
    let forward_id = member_forward_id(chain_id, member, group.members.len());
    let probes = status_target_probes(statuses.get(&forward_id));
    probes
        .iter()
        .find(|probe| probe.server_id.is_empty())
        .or_else(|| probes.first())
        .filter(|probe| probe.ok)
        .and_then(|probe| probe.latency_ms)
}

/// 链视图：配置 + 每组/每个成员的运行状态（监听、目标可达、是否降级）。
///
/// 同时保留旧的 `hops` 数组（每组取排序后的第一台成员），让尚未升级的前端
/// 仍能展示/编辑单成员链；多成员组请读 `groups`。
fn chain_json(
    chain: &ChainWithGroups,
    statuses: &HashMap<String, ForwardStatusRow>,
    probe_totals: &HashMap<String, telemetry::ProbeCounts>,
) -> Value {
    let mut group_views = Vec::with_capacity(chain.groups.len());
    let mut hop_views = Vec::with_capacity(chain.groups.len());
    let mut degraded = false;
    // `path_mode` 只看「每组几台 + 多成员组的策略」；`total_latency_ms`
    // 只在单路径（single）时有意义，多路径下不冒充一个确定值。
    let path_mode = chains::path_mode(
        chain
            .groups
            .iter()
            .map(|group| (group.group.strategy.as_str(), group.members.len())),
    );
    // 各段延迟之和；任何一段缺数据就整体为 None（不能把未知当 0ms）。
    // 空链（脏数据）没有段可加，同样是 None 而不是 0。
    let mut total_latency: Option<u64> = if chain.groups.is_empty() {
        None
    } else {
        Some(0)
    };

    for (group_index, group) in chain.groups.iter().enumerate() {
        let previous_group = group_index
            .checked_sub(1)
            .and_then(|index| chain.groups.get(index));
        let is_last_group = group_index + 1 == chain.groups.len();
        let mut member_views = Vec::with_capacity(group.members.len());
        let mut group_degraded = false;
        if group.members.is_empty() {
            total_latency = None;
        }
        for member in ordered_members(group) {
            let forward_id = member_forward_id(&chain.chain.id, member, group.members.len());
            let status = statuses.get(&forward_id);
            let member_degraded =
                status.is_some_and(|row| chains::is_degraded(row.target_fail_count));
            // 24h 可用率：样本不足时两项都是 None（前端显示 `—`），不是 0。
            let member_counts = probe_totals.get(&forward_id).copied().unwrap_or_default();
            let member_health = telemetry::probe_health(member_counts);
            group_degraded |= member_degraded;
            // 第 i 跳成员：取上一跳（可能多台）对它的实测 RTT，取最小值。
            let latency_ms = previous_group.and_then(|previous| {
                previous_hop_latency(statuses, &chain.chain.id, previous, group, member)
            });
            // 最后一跳成员：到链目标的实测 RTT；其它组为 null。
            let target_latency_ms = if is_last_group {
                chain_target_latency(statuses, &chain.chain.id, group, member)
            } else {
                None
            };
            if let Some(total) = total_latency.as_mut() {
                let mut sum = *total;
                let mut complete = true;
                // 首组没有「上一跳」段；其余每组都必须有值才能相加。
                if group_index > 0 {
                    match latency_ms {
                        Some(value) => sum += u64::from(value),
                        None => complete = false,
                    }
                }
                if is_last_group {
                    match target_latency_ms {
                        Some(value) => sum += u64::from(value),
                        None => complete = false,
                    }
                }
                if complete {
                    *total = sum;
                } else {
                    total_latency = None;
                }
            }
            member_views.push(json!({
                "server_id": member.server_id,
                "server_name": member.server_name,
                "listen_port": member.listen_port,
                "priority": member.priority,
                "weight": member.weight,
                "forward_id": forward_id,
                // 监听成功与目标可达是两件事：端口绑上了，目标仍可能不可达。
                "listening": status.map(|row| row.listening),
                "target_ok": status.and_then(|row| row.target_ok),
                "target_error": status.and_then(|row| row.target_error.clone()),
                "degraded": member_degraded,
                "error": status.map(|row| row.error.as_str()).unwrap_or(""),
                "updated_at": status.map(|row| row.updated_at),
                // 服务器最后一次心跳（ISO8601 UTC）；从未连过 / 旧数据 = null。
                "last_seen_at": member
                    .last_seen_at
                    .and_then(pierwave_domain::time::rfc3339_utc),
                // 每跳累计流量：None = 该引擎没有数据源（realm）或旧 Agent，
                // 绝不能把「未知」写成 0。
                "traffic_in": status.and_then(|row| row.traffic_in),
                "traffic_out": status.and_then(|row| row.traffic_out),
                // 上一跳 → 本成员这一段的实测 RTT（最小值）；无数据 = null。
                "latency_ms": latency_ms,
                // 仅最后一跳：本成员 → 链目标的实测 RTT；其它组为 null。
                "target_latency_ms": target_latency_ms,
                // 24h 可用率 / 探测失败率；口径见 docs/TELEMETRY.md。
                "availability_24h": member_health.availability,
                "loss_24h": member_health.loss,
                "probe_attempts_24h": member_counts.attempts,
            }));
        }
        degraded |= group_degraded;

        // 组级 `listen_port` 是便捷字段：单成员组就是该成员的端口；多成员组取
        // 第一台（与兼容用的 `hops` 视图一致）。每个成员的精确端口仍在 `members`。
        let group_listen_port = ordered_members(group)
            .first()
            .map(|member| member.listen_port);
        group_views.push(json!({
            "id": group.group.id,
            "seq": group.group.seq,
            "name": group.group.name,
            "strategy": group.group.strategy,
            "cert_id": group.group.cert_id,
            "public_port": group.group.public_port,
            "use_internal_address": group.group.use_internal_address,
            "listen_port": group_listen_port,
            "degraded": group_degraded,
            "members": member_views,
        }));

        // 旧 hops 视图：每组的第一台成员。
        if let Some(member) = ordered_members(group).first().copied() {
            let forward_id = member_forward_id(&chain.chain.id, member, group.members.len());
            let status = statuses.get(&forward_id);
            hop_views.push(json!({
                "seq": group.group.seq,
                "server_id": member.server_id,
                "server_name": member.server_name,
                "listen_port": member.listen_port,
                "listening": status.map(|row| row.listening),
                "target_ok": status.and_then(|row| row.target_ok),
                "target_error": status.and_then(|row| row.target_error.clone()),
                "degraded": status.is_some_and(|row| chains::is_degraded(row.target_fail_count)),
                "error": status.map(|row| row.error.as_str()).unwrap_or(""),
                "updated_at": status.map(|row| row.updated_at),
            }));
        }
    }

    let total_latency_ms = if path_mode == chains::PATH_SINGLE {
        total_latency.and_then(|total| u32::try_from(total).ok())
    } else {
        None
    };

    // 链级可用率：所有成员的探测次数加权合并，不能对成员可用率取算术平均。
    let chain_counts = telemetry::fold_probe_counts(
        chain_forward_ids(chain)
            .iter()
            .filter_map(|forward_id| probe_totals.get(forward_id).copied()),
    );
    let chain_health = telemetry::probe_health(chain_counts);

    json!({
        "id": chain.chain.id,
        "name": chain.chain.name,
        "target_host": chain.chain.target_host,
        "target_port": chain.chain.target_port,
        "enabled": chain.chain.enabled,
        "engine": chain.chain.engine,
        "protocol": chain.chain.protocol,
        "udp": chain.chain.udp,
        "proxy_protocol": chain.chain.proxy_protocol,
        "transport": chain.chain.transport,
        "tunnel_security": chain.chain.tunnel_security,
        // 用户自助建链的归属：管理员列表仍展示全部链，但用 `source` 明确区分，
        // 不会把用户链混成管理员手建的链。
        "template_id": chain.chain.template_id,
        "owner_user_id": chain.chain.owner_user_id,
        "source": if chain.chain.owner_user_id.is_some() { "user" } else { "admin" },
        "degraded": degraded,
        // single | multi | hash：前端据此决定是否画「合计」。
        "path_mode": path_mode,
        // 只有 single 时是各段之和；缺任何一段数据、或非单路径都为 null。
        "total_latency_ms": total_latency_ms,
        "groups": group_views,
        "hops": hop_views,
        // 24h 可用率（0..1）/ 探测失败率（0..1）；样本不足都是 null。
        "availability_24h": chain_health.availability,
        "loss_24h": chain_health.loss,
        "probe_attempts_24h": chain_counts.attempts,
        // 与告警同源的阈值：前端据此决定可用率的颜色，不硬编码 99。
        "availability_threshold_percent": probe_policy().threshold_percent,
        "created_at": chain.chain.created_at,
        "updated_at": chain.chain.updated_at,
    })
}

/// 已读出拓扑时的降级判定。
///
/// 心跳同一轮会算「保存前」「保存后」两次，两次必须用同一份拓扑，不能重复
/// 查库；只有 `forward_status` 变了。返回空拓扑时不查状态。
pub(crate) async fn degradation_for_chains(
    state: &AppState,
    chains_list: &[ChainWithGroups],
) -> AppResult<HashMap<String, (String, bool)>> {
    if chains_list.is_empty() {
        return Ok(HashMap::new());
    }
    let statuses = load_status_map(state, chains_list).await?;
    let mut result = HashMap::with_capacity(chains_list.len());
    for chain in chains_list {
        let degraded = chain.groups.iter().any(|group| {
            group.members.iter().any(|member| {
                let forward_id = member_forward_id(&chain.chain.id, member, group.members.len());
                statuses
                    .get(&forward_id)
                    .is_some_and(|row| chains::is_degraded(row.target_fail_count))
            })
        });
        result.insert(chain.chain.id.clone(), (chain.chain.name.clone(), degraded));
    }
    Ok(result)
}

pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let chains_list = repo::chains::list(&state.db.pool).await?;
    let statuses = load_status_map(&state, &chains_list).await?;
    // 可用率：一次 QUERY 读完所有成员的 24h 探测计数，逐链只做纯聚合。
    let probe_totals = load_probe_totals(&state, &chains_list).await?;
    // 一次批量读证书，逐链只做纯判定；不要退回循环里按链查库。
    let blocked = repo::chains::blocked_reasons(&state.db.pool, &chains_list, repo::now()).await?;
    // 列表状态列与 chain-health / 总览同一口径：blocked / degraded / unknown。
    let status_map = super::chain_health::default_status_map(&state).await?;
    let mut items = Vec::with_capacity(chains_list.len());
    for chain in &chains_list {
        let mut view = chain_json(chain, &statuses, &probe_totals);
        if let Some(status) = status_map.get(&chain.chain.id) {
            view["status"] = status.clone();
        }
        if let Some(reason) = blocked.get(&chain.chain.id) {
            view["blocked_code"] = json!(reason.code);
            view["blocked_reason"] = json!(reason.message);
        }
        items.push(view);
    }
    Ok(Json(json!({
        "items": items,
        // 可用率列的颜色阈值与告警阈值同源，前端不用硬编码 99。
        "availability_threshold_percent": probe_policy().threshold_percent,
    })))
}

/// 延迟历史的时间窗口：1..=168 小时（默认 24）。
const LATENCY_MIN_HOURS: i64 = 1;
const LATENCY_MAX_HOURS: i64 = 168;
const LATENCY_DEFAULT_HOURS: i64 = 24;

#[derive(Debug, Deserialize)]
pub struct LatencyQuery {
    /// 故意接成字符串：`hours=abc` 也要返回带 code 的 400，
    /// 而不是 axum 默认的纯文本 Query 拒绝。
    hours: Option<String>,
}

fn invalid_latency_hours() -> AppError {
    AppError::coded(
        "chain.latency_hours_invalid",
        Some(json!({"min": LATENCY_MIN_HOURS, "max": LATENCY_MAX_HOURS})),
        format!(
            "hours 必须是 {LATENCY_MIN_HOURS}-{LATENCY_MAX_HOURS} 之间的整数（默认 {LATENCY_DEFAULT_HOURS}）"
        ),
    )
}

/// 解析 `hours`：缺省/空白 = 24；非整数或越界 = 400。
fn parse_latency_hours(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(LATENCY_DEFAULT_HOURS);
    };
    let hours = raw.parse::<i64>().map_err(|_| invalid_latency_hours())?;
    if !(LATENCY_MIN_HOURS..=LATENCY_MAX_HOURS).contains(&hours) {
        return Err(invalid_latency_hours());
    }
    Ok(hours)
}

/// `forward_id -> (目标跳 seq, 目标成员 server_id)`，只用于单成员下一跳。
///
/// 单成员组下发时走兼容字段（`targets` 为空），Agent 拿不到 server_id，
/// 探测结果里的 `target_server_id` 是空串。主控知道这个 forward 的下一组
/// 只有一台成员，可以在读历史时把它映射回来；多成员组 Agent 会上报真实
/// server_id，直接按成员表匹配即可。
fn single_target_map(chain: &ChainWithGroups) -> HashMap<String, (i64, String)> {
    let mut map = HashMap::new();
    for (index, group) in chain.groups.iter().enumerate() {
        let Some(next) = chain.groups.get(index + 1) else {
            // 最后一跳的目标是链目标（不是服务器），没有成员可归属。
            continue;
        };
        if next.members.len() != 1 {
            continue;
        }
        let Some(target) = next.members.first() else {
            continue;
        };
        for member in &group.members {
            let forward_id = member_forward_id(&chain.chain.id, member, group.members.len());
            map.insert(forward_id, (next.group.seq, target.server_id.clone()));
        }
    }
    map
}

/// `GET /api/v1/chains/{id}/latency?hours=24`
///
/// 口径：只统计**跳与跳之间**的成功探测；每个 5 分钟桶对同一跳的所有成员取
/// 中位数（见 [`chains::aggregate_latency`]）。最后一跳 → 链目标的 RTT 不是
/// 服务器间链路，不进入历史；入口组没有上一跳，也不会有点。
pub async fn latency(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(query): Query<LatencyQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let hours = parse_latency_hours(query.hours.as_deref())?;
    let chain = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("chain.not_found", None, "链不存在"))?;

    let since = repo::now() - hours * 60 * 60;
    let mut forward_ids = Vec::new();
    let mut seq_by_server: HashMap<String, i64> = HashMap::new();
    for group in &chain.groups {
        for member in &group.members {
            seq_by_server.insert(member.server_id.clone(), group.group.seq);
            forward_ids.push(member_forward_id(
                &chain.chain.id,
                member,
                group.members.len(),
            ));
        }
    }
    let single_targets = single_target_map(&chain);
    let samples = repo::latency::list_for_forwards(&state.db.pool, &forward_ids, since).await?;

    let mut points = Vec::with_capacity(samples.len());
    for sample in samples {
        let (seq, server_id) = if sample.target_server_id.is_empty() {
            match single_targets.get(&sample.forward_id) {
                Some((seq, server_id)) => (*seq, server_id.clone()),
                None => continue,
            }
        } else {
            match seq_by_server.get(&sample.target_server_id) {
                Some(seq) => (*seq, sample.target_server_id.clone()),
                // 链改过成员后残留的历史样本：目标已不在这条链里，跳过。
                None => continue,
            }
        };
        points.push(chains::LatencyPoint {
            ts: sample.ts,
            seq,
            server_id,
            latency_ms: sample.latency_ms,
        });
    }

    let points = chains::aggregate_latency(&points, chains::LATENCY_BUCKET_SECS);
    let points: Vec<Value> = points
        .into_iter()
        .map(|point| {
            json!({
                "ts": point.ts,
                "seq": point.seq,
                "server_id": point.server_id,
                "latency_ms": point.latency_ms,
            })
        })
        .collect();
    Ok(Json(json!({ "points": points })))
}

fn invalid_availability_hours() -> AppError {
    AppError::coded(
        "chain.availability_hours_invalid",
        Some(json!({"min": LATENCY_MIN_HOURS, "max": LATENCY_MAX_HOURS})),
        format!(
            "hours 必须是 {LATENCY_MIN_HOURS}-{LATENCY_MAX_HOURS} 之间的整数（默认 {LATENCY_DEFAULT_HOURS}）"
        ),
    )
}

fn parse_availability_hours(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(LATENCY_DEFAULT_HOURS);
    };
    let hours = raw
        .parse::<i64>()
        .map_err(|_| invalid_availability_hours())?;
    if !(LATENCY_MIN_HOURS..=LATENCY_MAX_HOURS).contains(&hours) {
        return Err(invalid_availability_hours());
    }
    Ok(hours)
}

/// `GET /api/v1/chains/{id}/availability?hours=24`
///
/// 链的可用率趋势。口径：Agent 每 30 秒对每个目标做一次 TCP 探测，主控把
/// 相邻心跳的累计次数差成 5 分钟桶；**丢包 = 探测失败率**（近似，不是业务
/// 报文丢包）。样本不足（少于 `telemetry::MIN_PROBE_ATTEMPTS`）的窗口在
/// `summary` 里是 null，前端显示 `—`；趋势点只要桶里有探测就给出比例，
/// 因此比 summary 更细，但同样不能读成「真实丢包」。
pub async fn availability(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(query): Query<LatencyQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let hours = parse_availability_hours(query.hours.as_deref())?;
    let chain = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("chain.not_found", None, "链不存在"))?;

    let now = repo::now();
    let since = now - hours * 60 * 60;
    let forward_ids = chain_forward_ids(&chain);
    let bucket_rows = repo::chain_probe::buckets_for_forwards(
        &state.db.pool,
        &forward_ids,
        since,
        // 包含当前 5 分钟桶：桶起点 <= now，用 now + 桶宽兜住整点边界。
        now + telemetry::PROBE_BUCKET_SECS,
    )
    .await?;
    let merged =
        telemetry::merge_probe_buckets(bucket_rows.into_iter().map(|row| telemetry::ProbeBucket {
            ts: row.ts,
            attempts: row.attempts,
            failures: row.failures,
        }));
    let points: Vec<Value> = merged
        .into_iter()
        .map(|bucket| {
            // 趋势点不套样本门槛：一个 5 分钟桶天然只有个位数探测，
            // 用 24h 的门槛会把整条趋势清空。attempts = 0 的桶不出现。
            let loss =
                (bucket.attempts > 0).then(|| bucket.failures as f64 / bucket.attempts as f64);
            json!({
                "ts": bucket.ts,
                "attempts": bucket.attempts,
                "failures": bucket.failures,
                "loss": loss,
                "availability": loss.map(|loss| 1.0 - loss),
            })
        })
        .collect();

    let totals = repo::chain_probe::totals_for_forwards(
        &state.db.pool,
        &forward_ids,
        since,
        now + telemetry::PROBE_BUCKET_SECS,
    )
    .await?;
    let counts = telemetry::fold_probe_counts(totals.values().copied());
    let health = telemetry::probe_health(counts);
    let policy = probe_policy();
    Ok(Json(json!({
        "points": points,
        "summary": {
            "hours": hours,
            "attempts": counts.attempts,
            "failures": counts.failures,
            "availability": health.availability,
            "loss": health.loss,
            "min_attempts": telemetry::MIN_PROBE_ATTEMPTS,
        },
        // 告警口径：前端把「探测失败率近似」与阈值一起展示。
        "policy": {
            "threshold_percent": policy.threshold_percent,
            "streak": policy.streak,
            "window_secs": telemetry::DEGRADED_WINDOW_SECS,
        },
    })))
}

// ---------------------------------------------------------------------------
// 从模板展开（用户自助建链与管理员「从模板创建」共用）
//
// 模板只描述形态（引擎 / 协议 / 安全模式 / 组与服务器），端口一个都不存：
// 每次建链都按当时的端口策略重新分配。显式 `entry_port` 只覆盖**第一组第一台
// 成员**的对外监听端口（也就是 `entry_address` 展示的那台），其它入口成员与
// 所有中间跳仍自动分配 —— 多成员入口组的候选成员本来就不应该共用一个端口。
// ---------------------------------------------------------------------------

/// 管理员「从模板创建」解析出的固定配置：引擎 / 协议 / 安全模式直接沿用模板。
struct ChainTemplatePlan {
    id: String,
    name: String,
    engine: String,
    protocol: String,
    transport: String,
    security: String,
    groups: Vec<ChainTemplateGroup>,
}

/// 读模板并校验其形态。
///
/// * 模板不存在 → 404 `chain_template.not_found`（按 id 定位的资源，与模板
///   CRUD 一致；不存在的资源用 404 让客户端能区分「没有」和「参数错了」）；
/// * 模板已停用 → 400 `chain_template.disabled`（模板确实存在，只是不能用；
///   用 400 而不是 404，管理员能看到真正原因，也不会误以为被删了）；
/// * 配置损坏 / 组合非法 → 复用模板层的既有错误码。
async fn load_chain_template_plan(
    state: &AppState,
    template_id: &str,
    raw_name: &str,
    target_host: &str,
    target_port: i64,
) -> AppResult<ChainTemplatePlan> {
    let template = repo::chain_templates::find_by_id(&state.db.pool, template_id)
        .await?
        .ok_or_else(|| {
            AppError::not_found(
                "chain_template.not_found",
                Some(json!({ "template_id": template_id })),
                "链模板不存在 / chain template not found",
            )
        })?;
    if !template.enabled {
        return Err(AppError::coded(
            "chain_template.disabled",
            Some(json!({
                "template_id": &template.id,
                "template_name": &template.name,
            })),
            format!(
                "链模板「{}」已停用，不能用于建链 / chain template \"{}\" is disabled and cannot be used to create a chain",
                template.name, template.name
            ),
        ));
    }
    let groups = chain_templates::parse_groups(&template.groups_json)?;
    // 模板写路径已经校验过组合；这里再跑一遍，防止模板被手工改库后绕过。
    let config = chain_templates::validate_config(
        &template.engine,
        &template.security,
        &template.transport,
        &template.protocol,
        &groups,
    )?;
    let name = match raw_name.trim() {
        "" => template_chain_name(&template.name, target_host, target_port),
        raw => chains::normalize_name(raw)?,
    };
    Ok(ChainTemplatePlan {
        id: template.id,
        name,
        engine: config.engine,
        protocol: config.protocol,
        transport: config.transport,
        security: config.security,
        groups,
    })
}

/// 显式入口端口与同服务器上已有监听端口的冲突检查。
///
/// 与自动分配 / 手工 groups 的既有错误码分开：这两种场景前端已经能处理
/// `chain.port_conflict_hop` / `forward.port_conflict_*`，而「用户填的入口端口
/// 被占」需要一个稳定的 409 让前端提示换端口且**不降级模板能力**。
///
/// `reveal_holder` 仅管理员路径为 `true`：管理端需要看到是哪一个节点 / 转发 /
/// 链占用了端口用于排障；成员自助路径为 `false`，统一返回不含 holder 名称、
/// id 或目标信息的通用 409（否则会员能借入口端口探测别人的链名 / 节点名 /
/// 目标主机）。检查顺序与语义不变。
async fn ensure_entry_port_available(
    state: &AppState,
    server: &Server,
    port: i64,
    exclude_chain_id: Option<&str>,
    reveal_holder: bool,
) -> AppResult<()> {
    let generic = |server: &Server| {
        AppError::conflict(
            "chain.entry_port_taken",
            Some(json!({
                "port": port,
                "server_id": &server.id,
                "server_name": &server.name,
            })),
            format!(
                "入口端口 {} 已被占用，请换一个端口 / entry port {} is already in use; choose another port",
                port, port
            ),
        )
    };
    if let Some(node) = repo::nodes::find_by_port(&state.db.pool, &server.id, port).await? {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::conflict(
            "chain.entry_port_taken",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "holder": "node",
                "holder_id": &node.id,
                "holder_name": &node.name,
            })),
            format!(
                "入口端口 {} 已被服务器「{}」上的节点「{}」占用，请换一个端口 / entry port {} is already used by node \"{}\" on server \"{}\"; choose another port",
                port, server.name, node.name, port, node.name, server.name
            ),
        ));
    }
    if let Some(forward) =
        repo::forwards::find_by_listen_port(&state.db.pool, &server.id, port, None).await?
    {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::conflict(
            "chain.entry_port_taken",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "holder": "forward",
                "holder_id": &forward.id,
                "holder_name": &forward.name,
            })),
            format!(
                "入口端口 {} 已被服务器「{}」上的转发规则「{}」占用，请换一个端口 / entry port {} is already used by forward rule \"{}\" on server \"{}\"; choose another port",
                port, server.name, forward.name, port, forward.name, server.name
            ),
        ));
    }
    if let Some(conflict) =
        repo::chains::find_member_port_conflict(&state.db.pool, &server.id, port, exclude_chain_id)
            .await?
    {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::conflict(
            "chain.entry_port_taken",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "holder": "chain",
                "holder_id": &conflict.chain_id,
                "holder_name": &conflict.chain_name,
                "seq": conflict.seq + 1,
            })),
            format!(
                "入口端口 {} 已被服务器「{}」上的链「{}」第 {} 组占用，请换一个端口 / entry port {} is already used by chain \"{}\" (group {}) on server \"{}\"; choose another port",
                port,
                server.name,
                conflict.chain_name,
                conflict.seq + 1,
                port,
                conflict.chain_name,
                conflict.seq + 1,
                server.name
            ),
        ));
    }
    Ok(())
}

/// 显式入口端口的完整校验：范围 → 保留端口 → 服务器允许集合 → 冲突。
///
/// 之后 `resolve_groups` 还会再跑一遍它自己的端口校验（含服务器默认策略），
/// 所以这里只补它没有的「入口端口专属错误码」与提前失败，不会放宽任何规则。
async fn validate_explicit_entry_port(
    state: &AppState,
    server: &Server,
    port: i64,
    exclude_chain_id: Option<&str>,
    reveal_holder: bool,
) -> AppResult<()> {
    chains::validate_entry_port(port)?;
    forwards::ensure_port_not_reserved(port)?;
    let policy = PortPolicy::from_server(server);
    policy.ensure_allowed("chain.port_not_allowed", port, &server.name)?;
    ensure_entry_port_available(state, server, port, exclude_chain_id, reveal_holder).await
}

/// 模板 → 链的组输入。
///
/// * 入口组（seq = 0）第一台成员：显式 `entry_port` 优先，缺省按端口策略自动分配；
/// * 入口组其余成员：照常自动分配（多成员入口组是候选池，不能共用一个端口）；
/// * 中间组：`listen_port` 留空，交给 `resolve_groups` 走链既有自动分配。
async fn template_chain_inputs(
    state: &AppState,
    template_groups: &[ChainTemplateGroup],
    target_host: &str,
    target_port: i64,
    entry_port: Option<i64>,
    exclude_chain_id: Option<&str>,
    reveal_holder: bool,
) -> AppResult<Vec<CreateChainGroup>> {
    let mut inputs = Vec::with_capacity(template_groups.len());
    for group in template_groups {
        let mut members = Vec::with_capacity(group.server_ids.len());
        for (index, server_id) in group.server_ids.iter().enumerate() {
            let server = load_server_for_hop(state, server_id).await?;
            let listen_port = if group.seq != 0 {
                None
            } else if index == 0 {
                match entry_port {
                    Some(port) => {
                        validate_explicit_entry_port(
                            state,
                            &server,
                            port,
                            exclude_chain_id,
                            reveal_holder,
                        )
                        .await?;
                        Some(port)
                    }
                    None => Some(
                        super::forwards::allocate_user_port_excluding(
                            state,
                            &server,
                            target_host,
                            target_port,
                            exclude_chain_id,
                        )
                        .await?,
                    ),
                }
            } else {
                Some(
                    super::forwards::allocate_user_port_excluding(
                        state,
                        &server,
                        target_host,
                        target_port,
                        exclude_chain_id,
                    )
                    .await?,
                )
            };
            members.push(CreateChainMember {
                server_id: server.id,
                listen_port,
                priority: index as i64,
                weight: 1,
            });
        }
        inputs.push(CreateChainGroup {
            name: None,
            strategy: Some(group.strategy.clone()),
            cert_id: None,
            public_port: None,
            use_internal_address: false,
            listen_port: None,
            server_ids: Vec::new(),
            members,
        });
    }
    Ok(inputs)
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<CreateChain>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let CreateChain {
        name: raw_name,
        target_host: raw_target_host,
        target_port,
        enabled,
        engine: raw_engine,
        protocol: raw_protocol,
        udp,
        proxy_protocol,
        transport: raw_transport,
        tunnel_security: raw_tunnel_security,
        hops,
        groups,
        template_id: raw_template_id,
        entry_port,
    } = req;

    let target_host = forwards::normalize_target_host(&raw_target_host)?;
    forwards::validate_target_port(target_port)?;

    let template_id = raw_template_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);

    // 两套入参互斥：模板已经固定了 groups / 引擎 / 加密方式，手工字段同时出现
    // 时「以哪个为准」不可预测；`entry_port` 只对模板展开有意义（手工建链要
    // 把端口写入口成员自己的 `listen_port`）。
    if template_id.is_none() && entry_port.is_some() {
        return Err(AppError::coded(
            "chain.entry_port_requires_template",
            Some(json!({ "entry_port": entry_port })),
            "entry_port 只能和 template_id 一起使用；手工建链请把端口写在入口成员上 / \
             entry_port is only valid together with template_id; for manual chains set listen_port on the entry member",
        ));
    }
    let template_conflicts: Vec<&str> = match template_id.as_deref() {
        Some(_) => {
            let mut conflicts = Vec::new();
            if !groups.is_empty() {
                conflicts.push("groups");
            }
            if !hops.is_empty() {
                conflicts.push("hops");
            }
            if raw_engine.is_some() {
                conflicts.push("engine");
            }
            if raw_protocol.is_some() {
                conflicts.push("protocol");
            }
            if raw_transport.is_some() {
                conflicts.push("transport");
            }
            if raw_tunnel_security.is_some() {
                conflicts.push("tunnel_security");
            }
            conflicts
        }
        None => Vec::new(),
    };
    if !template_conflicts.is_empty() {
        let message = format!(
            "从模板创建时不能再提供 {}：groups / hops 与 template_id 互斥，engine / protocol / transport / tunnel_security 直接沿用模板 / creating from a template does not accept {}: groups/hops are mutually exclusive with template_id, and engine/protocol/transport/tunnel_security come from the template",
            template_conflicts.join(" / "),
            template_conflicts.join(", ")
        );
        return Err(AppError::coded(
            "chain.template_conflict",
            Some(json!({
                "template_id": template_id,
                "conflicts": &template_conflicts,
            })),
            message,
        ));
    }

    // 模板路径：模板的引擎 / 协议 / 安全模式直接沿用，名称缺省用模板名 + 目标。
    let template_plan = match template_id.as_deref() {
        Some(template_id) => Some(
            load_chain_template_plan(&state, template_id, &raw_name, &target_host, target_port)
                .await?,
        ),
        None => None,
    };

    let name = match &template_plan {
        Some(plan) => plan.name.clone(),
        None => chains::normalize_name(&raw_name)?,
    };
    let engine = match &template_plan {
        Some(plan) => plan.engine.clone(),
        None => match raw_engine.as_deref() {
            Some(raw) => engine::normalize(raw)?,
            None => engine::DEFAULT.to_string(),
        },
    };
    let protocol = match &template_plan {
        Some(plan) => plan.protocol.clone(),
        None => match raw_protocol.as_deref() {
            Some(raw) => protocol::normalize_chain(raw)?,
            None => protocol::from_legacy_udp(udp).to_string(),
        },
    };
    let transport = match &template_plan {
        Some(plan) => plan.transport.clone(),
        None => {
            hop_transport::normalize(raw_transport.as_deref().unwrap_or(hop_transport::DEFAULT))?
        }
    };
    let tunnel_security = match &template_plan {
        Some(plan) => plan.security.clone(),
        None => tunnel_mode::normalize(
            raw_tunnel_security
                .as_deref()
                .unwrap_or(tunnel_mode::DEFAULT),
        )?,
    };

    // 新字段优先；没传 groups 时把旧 hops 转成「每组一台」。
    let manual_inputs = if groups.is_empty() {
        groups_from_hops(hops)
    } else {
        groups
    };
    // 端口分配与插入必须在同一个 BEGIN IMMEDIATE 事务里：先拿写锁，再做
    // 冲突查询/自动分配，最后用同一个连接插入；并发保存会排队而不是撞唯一索引。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let inputs = match &template_plan {
        Some(plan) => {
            template_chain_inputs(
                &state,
                &plan.groups,
                &target_host,
                target_port,
                entry_port,
                None,
                true,
            )
            .await?
        }
        None => manual_inputs,
    };
    let groups = resolve_groups(&state, &inputs, None, None).await?;
    validate_internal_addresses(&groups)?;
    ensure_targets_safe(&state, &groups, &target_host, target_port).await?;
    validate_nftables_chain(&engine, &groups)?;
    validate_tunnel_chain(&engine, &protocol, &transport, &tunnel_security, &groups)?;
    validate_transport(&state, &transport, &engine, &protocol, &groups).await?;
    // TLS + UDP 的冲突优先于「realm 固定双开」：用户选了加密链时，
    // 更具体的 chain.protocol_udp_with_tls 才是能指导修复的错误。
    protocol::ensure_realm_supported(&protocol, &engine)?;
    // PROXY protocol v2 只在单跳链上成立：多跳的落地只能看到上一跳地址。
    // 先于「仅 UDP」与 Agent 门禁校验，让「多跳」这个根因先被说清楚。
    protocol::ensure_chain_proxy_protocol_single_hop(proxy_protocol, groups.len())?;
    // PROXY protocol v2 只作用于最后一跳：只要求最后一跳的 Agent >= 28。
    // 先于「仅 UDP」门禁校验，让 proxy + UDP 的冲突返回更具体的错误码。
    protocol::ensure_chain_proxy_protocol(
        proxy_protocol,
        &protocol,
        &engine,
        &last_hop_protocol_versions(&groups),
    )?;
    // 仅 UDP 从协议 16 开始支持；任意一跳的旧 Agent 都会把它悄悄变成 TCP。
    protocol::ensure_chain_agent_supported(&protocol, &member_protocol_versions(&groups))?;
    // 加权 / 最少连接需要整条链的 Agent >= 27；未知按旧版处理。
    validate_strategy_agents(&groups)?;

    let id = repo::chains::create_in(
        &mut write,
        repo::chains::NewChain {
            name,
            target_host,
            target_port,
            enabled,
            engine,
            protocol,
            proxy_protocol,
            transport,
            tunnel_security,
            groups: new_groups(&groups),
        },
        template_plan.as_ref().map(|plan| plan.id.as_str()),
        None,
        None,
    )
    .await?;
    write.commit().await?;
    state.chain_health.invalidate();
    let chain = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("链创建后读取失败")))?;

    crate::audit::record(
        &state,
        &user.0,
        "chain.create",
        &chain.chain.id,
        json!({
            "name": &chain.chain.name,
            "target_host": &chain.chain.target_host,
            "target_port": chain.chain.target_port,
            "enabled": chain.chain.enabled,
            "engine": &chain.chain.engine,
            "protocol": &chain.chain.protocol,
            "udp": chain.chain.udp,
            "proxy_protocol": chain.chain.proxy_protocol,
            "transport": &chain.chain.transport,
            "tunnel_security": &chain.chain.tunnel_security,
            // 从模板创建时记录模板 id；手工建链为 null。
            "template_id": &chain.chain.template_id,
            // 入口端口只在模板链里由 request 指定，记下来便于审计追溯。
            "entry_port": chain
                .groups
                .first()
                .and_then(|group| ordered_members(group).first().copied())
                .map(|member| member.listen_port),
            "hops": chain.groups.iter().map(|group| json!({
                "seq": group.group.seq,
                "server_id": group.members.first().map(|member| &member.server_id),
                "listen_port": group.members.first().map(|member| member.listen_port),
            })).collect::<Vec<_>>(),
            "groups": chain.groups.iter().map(|group| json!({
                "seq": group.group.seq,
                "name": &group.group.name,
                "strategy": &group.group.strategy,
                "cert_id": &group.group.cert_id,
                "public_port": group.group.public_port,
                "use_internal_address": group.group.use_internal_address,
                "members": group.members.iter().map(|member| json!({
                    "server_id": &member.server_id,
                    "listen_port": member.listen_port,
                    "priority": member.priority,
                    "weight": member.weight,
                })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        }),
    )
    .await;

    let confirmation =
        mark_servers_dirty_and_apply(&state, &headers, &chain_server_ids(&chain)).await?;

    let statuses = load_status_map(&state, std::slice::from_ref(&chain)).await?;
    let probe_totals = load_probe_totals(&state, std::slice::from_ref(&chain)).await?;
    let mut view = chain_json(&chain, &statuses, &probe_totals);
    let status_map = super::chain_health::default_status_map(&state).await?;
    if let Some(status) = status_map.get(&chain.chain.id) {
        view["status"] = status.clone();
    }
    if let Some(reason) = chain_blocked_reason(&state, &chain).await? {
        view["blocked_code"] = json!(reason.code);
        view["blocked_reason"] = json!(reason.message);
    }
    Ok(Json(super::desired::with_write_fields(
        json!({ "chain": view }),
        &confirmation,
    )))
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchChain>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let PatchChain {
        name: raw_name,
        target_host: raw_target_host,
        target_port,
        enabled,
        engine: raw_engine,
        protocol: raw_protocol,
        udp,
        proxy_protocol,
        transport: raw_transport,
        tunnel_security: raw_tunnel_security,
        hops,
        groups,
    } = req;

    if raw_name.is_none()
        && raw_target_host.is_none()
        && target_port.is_none()
        && enabled.is_none()
        && raw_engine.is_none()
        && raw_protocol.is_none()
        && udp.is_none()
        && proxy_protocol.is_none()
        && raw_transport.is_none()
        && raw_tunnel_security.is_none()
        && hops.is_none()
        && groups.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 name / target_host / target_port / enabled / engine / protocol / udp / proxy_protocol / transport / tunnel_security / groups / hops 之一",
        ));
    }

    // 与创建同口径：先拿写锁再读旧值、做端口分配与插入。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let existing = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("chain.not_found", None, "链不存在"))?;

    let name = match raw_name.as_deref() {
        Some(raw) => Some(chains::normalize_name(raw)?),
        None => None,
    };
    let target_host = match raw_target_host.as_deref() {
        Some(raw) => Some(forwards::normalize_target_host(raw)?),
        None => None,
    };
    if let Some(port) = target_port {
        forwards::validate_target_port(port)?;
    }
    let engine = match raw_engine.as_deref() {
        Some(raw) => Some(engine::normalize(raw)?),
        None => None,
    };
    let protocol = match raw_protocol.as_deref() {
        Some(raw) => Some(protocol::normalize_chain(raw)?),
        None => udp.map(|udp| protocol::from_legacy_udp(udp).to_string()),
    };
    let transport = match raw_transport.as_deref() {
        Some(raw) => Some(hop_transport::normalize(raw)?),
        None => None,
    };
    let tunnel_security = match raw_tunnel_security.as_deref() {
        Some(raw) => Some(tunnel_mode::normalize(raw)?),
        None => None,
    };
    let final_target_host = target_host
        .as_deref()
        .unwrap_or(&existing.chain.target_host);
    let final_target_port = target_port.unwrap_or(existing.chain.target_port);
    let final_enabled = enabled.unwrap_or(existing.chain.enabled);
    let was_enabled = existing.chain.enabled;

    // 新字段优先；只传旧 hops 时转成「每组一台」。
    let group_input = match (groups, hops) {
        (Some(groups), _) => Some(groups),
        (None, Some(hops)) => Some(groups_from_hops(hops)),
        (None, None) => None,
    };
    let replace_groups = group_input.is_some();
    let mut groups = match group_input {
        Some(inputs) => {
            resolve_groups(
                &state,
                &inputs,
                Some(&existing.chain.id),
                Some(&existing.groups),
            )
            .await?
        }
        None => validated_from_existing(&existing.groups),
    };
    let mut rebuilt = false;
    // 管理员启用一条「组被用户停用删空」的链：请求里没带 groups 时按停用快照
    // 按快照恢复拓扑与端口。没有快照就明确 400，绝不把一条 enabled 空链写回去。
    if final_enabled && existing.groups.is_empty() && !replace_groups {
        let topology =
            match repo::chains::disabled_groups_json(&state.db.pool, &existing.chain.id).await? {
                Some(raw) => parse_topology(&raw),
                None => None,
            };
        let topology = topology.ok_or_else(|| {
            AppError::coded(
                "chain.enabled_without_groups",
                Some(json!({ "chain_id": &existing.chain.id })),
                "链没有成员组，也没有可恢复的停用快照，无法启用：请先为链添加成员组 / the chain has no groups and no disabled snapshot to restore; add member groups before enabling it",
            )
        })?;
        groups = rebuild_groups_from_topology(
            &state,
            &existing.chain.id,
            &topology,
            final_target_host,
            final_target_port,
        )
        .await?;
        rebuilt = true;
    }
    if final_enabled && groups.is_empty() {
        return Err(AppError::coded(
            "chain.enabled_without_groups",
            Some(json!({ "chain_id": &existing.chain.id })),
            "启用的链必须至少有一个成员组 / an enabled chain needs at least one group",
        ));
    }
    let replace_groups = replace_groups || rebuilt;
    validate_internal_addresses(&groups)?;
    ensure_targets_safe(&state, &groups, final_target_host, final_target_port).await?;
    // 只有替换组时才校验新策略；改名 / 停用一条历史链不能被旧 Agent 锁死
    // （下发路径会按同一规则把整链标成 blocked）。
    if replace_groups {
        validate_strategy_agents(&groups)?;
    }
    let final_engine = engine.as_deref().unwrap_or(&existing.chain.engine);
    let final_transport = transport.as_deref().unwrap_or(&existing.chain.transport);
    let final_protocol = protocol.as_deref().unwrap_or(&existing.chain.protocol);
    let final_proxy_protocol = proxy_protocol.unwrap_or(existing.chain.proxy_protocol);
    let final_tunnel_security = tunnel_security
        .as_deref()
        .unwrap_or(&existing.chain.tunnel_security);
    // 只在「安全相关的字段真的被改」时校验证书内容：证书过期后仍然要允许
    // 用户改名/停用/删除这条链，否则会被卡在一个无法自救的状态里。
    // PROXY 开关只在「真正改动它 / 改协议 / 改引擎 / 换组」时复核；历史配置
    // 遇到旧 Agent 仍允许改名/停用，渲染层按同一规则把整链标成 blocked。
    // 先于「仅 UDP」门禁校验，让 proxy + UDP 的冲突返回更具体的错误码。
    if final_proxy_protocol
        && (proxy_protocol.is_some() || protocol.is_some() || engine.is_some() || replace_groups)
    {
        protocol::ensure_chain_proxy_protocol_single_hop(true, groups.len())?;
        protocol::ensure_chain_proxy_protocol(
            true,
            final_protocol,
            final_engine,
            &last_hop_protocol_versions(&groups),
        )?;
    }
    let security_changed = raw_transport.is_some()
        || raw_tunnel_security.is_some()
        || engine.is_some()
        || replace_groups
        || protocol.is_some();
    if security_changed {
        validate_nftables_chain(final_engine, &groups)?;
        validate_tunnel_chain(
            final_engine,
            final_protocol,
            final_transport,
            final_tunnel_security,
            &groups,
        )?;
        validate_transport(
            &state,
            final_transport,
            final_engine,
            final_protocol,
            &groups,
        )
        .await?;
        protocol::ensure_realm_supported(final_protocol, final_engine)?;
        // 只有请求明确把协议改成 udp 时才要求新版 Agent；历史 udp 链仍允许
        // 改名 / 停用 / 删除，渲染层按同一规则跳过而不是把用户锁死。
        if protocol.is_some() {
            protocol::ensure_chain_agent_supported(
                final_protocol,
                &member_protocol_versions(&groups),
            )?;
        }
    }

    let updated = {
        let updated = repo::chains::update_in(
            &mut write,
            &id,
            repo::chains::UpdateChain {
                name,
                target_host,
                target_port,
                enabled,
                engine,
                protocol,
                proxy_protocol,
                transport,
                tunnel_security,
                groups: replace_groups.then(|| new_groups(&groups)),
                // 停用快照只由用户自助 PATCH 写入；管理员启用成功后清空它，
                // 避免陈旧快照在链再次停用/启用时复活。
                disabled_groups_json: None,
                clear_disabled_groups: final_enabled && (!was_enabled || rebuilt),
            },
        )
        .await?;
        if !updated {
            return Err(AppError::not_found("chain.not_found", None, "链不存在"));
        }
        write.commit().await?;
        state.chain_health.invalidate();
        state.chain_health.invalidate();
        repo::chains::find_by_id(&state.db.pool, &id)
            .await?
            .ok_or_else(|| AppError::not_found("chain.not_found", None, "链不存在"))?
    };

    let changes = crate::audit::diff(vec![
        (
            "name",
            json!(&existing.chain.name),
            json!(&updated.chain.name),
        ),
        (
            "target_host",
            json!(&existing.chain.target_host),
            json!(&updated.chain.target_host),
        ),
        (
            "target_port",
            json!(existing.chain.target_port),
            json!(updated.chain.target_port),
        ),
        (
            "enabled",
            json!(existing.chain.enabled),
            json!(updated.chain.enabled),
        ),
        (
            "engine",
            json!(&existing.chain.engine),
            json!(&updated.chain.engine),
        ),
        (
            "protocol",
            json!(&existing.chain.protocol),
            json!(&updated.chain.protocol),
        ),
        ("udp", json!(existing.chain.udp), json!(updated.chain.udp)),
        (
            "proxy_protocol",
            json!(existing.chain.proxy_protocol),
            json!(updated.chain.proxy_protocol),
        ),
        (
            "transport",
            json!(&existing.chain.transport),
            json!(&updated.chain.transport),
        ),
        (
            "tunnel_security",
            json!(&existing.chain.tunnel_security),
            json!(&updated.chain.tunnel_security),
        ),
        (
            "hops",
            json!(existing.groups.len()),
            json!(updated.groups.len()),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "chain.update",
        &updated.chain.id,
        json!({
            "name": &updated.chain.name,
            "changes": changes,
        }),
    )
    .await;

    let mut affected = chain_server_ids(&existing);
    affected.extend(chain_server_ids(&updated));
    let confirmation = mark_servers_dirty_and_apply(&state, &headers, &affected).await?;

    let statuses = load_status_map(&state, std::slice::from_ref(&updated)).await?;
    let probe_totals = load_probe_totals(&state, std::slice::from_ref(&updated)).await?;
    let mut view = chain_json(&updated, &statuses, &probe_totals);
    let status_map = super::chain_health::default_status_map(&state).await?;
    if let Some(status) = status_map.get(&updated.chain.id) {
        view["status"] = status.clone();
    }
    if let Some(reason) = chain_blocked_reason(&state, &updated).await? {
        view["blocked_code"] = json!(reason.code);
        view["blocked_reason"] = json!(reason.message);
    }
    Ok(Json(super::desired::with_write_fields(
        json!({ "chain": view }),
        &confirmation,
    )))
}

pub async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let existing = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("chain.not_found", None, "链不存在"))?;
    if !repo::chains::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found("chain.not_found", None, "链不存在"));
    }
    state.chain_health.invalidate();

    crate::audit::record(
        &state,
        &user.0,
        "chain.delete",
        &id,
        json!({
            "name": &existing.chain.name,
            "target_host": &existing.chain.target_host,
            "target_port": existing.chain.target_port,
        }),
    )
    .await;

    let confirmation =
        mark_servers_dirty_and_apply(&state, &headers, &chain_server_ids(&existing)).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true }),
        &confirmation,
    )))
}

// ---------------------------------------------------------------------------
// 用户自助建链：`/api/v1/me/chains`
//
// 与管理端共用同一套校验/端口分配/下发实现，只多了四件事：
// 1. 身份只来自会话，绝不接受请求里的 user_id；
// 2. 额度与模板白名单每次现查套餐（不缓存）；
// 3. 链形态完全来自模板，用户只提供 target_host / target_port；
// 4. 入口端口由服务器端口策略自动分配（中间跳沿用链的自动分配）。
// ---------------------------------------------------------------------------

fn chain_quota_error(limit: i64, used: i64) -> AppError {
    let limit = limit.max(0);
    let message = if limit == 0 {
        "当前套餐没有开通自助建链配额".to_string()
    } else {
        format!("链路数量已达套餐上限（{used}/{limit}）")
    };
    AppError::coded(
        "me.chain_quota_exceeded",
        Some(json!({ "limit": limit, "used": used })),
        message,
    )
}

/// 模板不在当前套餐白名单里（或已停用）：403。
///
/// 与自助转发的服务器白名单同口径：这是个「允许不允许」的问题，
/// 用 403 而不是 404，前端能直接提示「联系管理员开通」。
fn template_not_allowed(template: &ChainTemplate) -> AppError {
    AppError::forbidden(
        "me.chain_template_not_allowed",
        Some(json!({
            "template_id": &template.id,
            "template_name": &template.name,
        })),
        format!("当前套餐不允许使用链模板「{}」", template.name),
    )
}

/// 取一条属于当前用户的链；不属于自己时按「不存在」处理。
///
/// 用 404 而不是 403：否则可以靠错误码枚举出别人链的 id 是否存在。
async fn load_owned_chain(
    state: &AppState,
    owner_user_id: &str,
    id: &str,
) -> AppResult<ChainWithGroups> {
    match repo::chains::find_by_id(&state.db.pool, id).await? {
        Some(chain) if chain.chain.owner_user_id.as_deref() == Some(owner_user_id) => Ok(chain),
        _ => Err(AppError::not_found(
            "me.chain_not_found",
            None,
            "链路不存在",
        )),
    }
}

/// 写事务内版本：[`load_owned_chain`] 用事务连接读取，保证「读旧值 → 计算
/// 快照 / 拓扑 → 写回」都在同一把写锁内。
async fn load_owned_chain_in(
    write: &mut repo::WriteTx,
    owner_user_id: &str,
    id: &str,
) -> AppResult<ChainWithGroups> {
    match repo::chains::find_by_id_in(write.conn(), id).await? {
        Some(chain) if chain.chain.owner_user_id.as_deref() == Some(owner_user_id) => Ok(chain),
        _ => Err(AppError::not_found(
            "me.chain_not_found",
            None,
            "链路不存在",
        )),
    }
}

/// 从模板建链的默认名称：模板名 + 目标，超出 64 字符时回落到纯目标。
///
/// 用户自助链与管理端「从模板创建」共用：两边都不传名称时给出同样可读的名字。
fn template_chain_name(template_name: &str, target_host: &str, target_port: i64) -> String {
    let target = format!("{target_host}:{target_port}");
    let budget = chains::NAME_MAX_CHARS.saturating_sub(target.chars().count() + 3);
    let prefix: String = template_name.trim().chars().take(budget).collect();
    if prefix.is_empty() {
        return forwards::default_owner_name(target_host, target_port);
    }
    let name = format!("{prefix} · {target}");
    name.chars()
        .take(chains::NAME_MAX_CHARS)
        .collect::<String>()
}

/// 模板 id → 名称；用于用户链列表展示「来自哪个模板」。
async fn template_name_map(
    state: &AppState,
    chains_list: &[ChainWithGroups],
) -> AppResult<HashMap<String, String>> {
    let mut ids: Vec<String> = chains_list
        .iter()
        .filter_map(|chain| chain.chain.template_id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    Ok(repo::chain_templates::list_by_ids(&state.db.pool, &ids)
        .await?
        .into_iter()
        .map(|template| (template.id, template.name))
        .collect())
}

/// 用户视角的链视图：入口地址 + 每组服务器与端口，不含证书/内网地址等管理字段。
fn user_chain_json(
    chain: &ChainWithGroups,
    template_name: Option<&str>,
    blocked: Option<&chains::BlockedReason>,
) -> Value {
    let entry = chain
        .groups
        .first()
        .and_then(|group| ordered_members(group).first().copied());
    json!({
        "id": &chain.chain.id,
        "name": &chain.chain.name,
        "template_id": &chain.chain.template_id,
        "template_name": template_name,
        "target_host": &chain.chain.target_host,
        "target_port": chain.chain.target_port,
        "engine": &chain.chain.engine,
        "security": &chain.chain.tunnel_security,
        "transport": &chain.chain.transport,
        "protocol": &chain.chain.protocol,
        "enabled": chain.chain.enabled,
        // 入口 = 第一组的第一台成员；已拼好「服务器地址:分配端口」。
        "entry_address": entry.map(|member| forwards::entry_address(&member.server_address, member.listen_port)),
        "entry_server_id": entry.map(|member| &member.server_id),
        "entry_server_name": entry.map(|member| &member.server_name),
        "groups": chain.groups.iter().map(|group| json!({
            "seq": group.group.seq,
            "strategy": &group.group.strategy,
            "servers": ordered_members(group).iter().map(|member| json!({
                "server_id": &member.server_id,
                "server_name": &member.server_name,
                "listen_port": member.listen_port,
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "blocked_code": blocked.map(|reason| reason.code.as_str()),
        "blocked_reason": blocked.map(|reason| reason.message.as_str()),
        "created_at": chain.chain.created_at,
        "updated_at": chain.chain.updated_at,
    })
}

pub async fn me_list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    let now = repo::now();
    let allowance = repo::chain_templates::chain_allowance(&state.db.pool, &user.0.id, now).await?;
    let used = repo::chains::count_by_owner(&state.db.pool, &user.0.id).await?;
    let chains_list = repo::chains::list_by_owner(&state.db.pool, &user.0.id).await?;
    let names = template_name_map(&state, &chains_list).await?;
    let blocked = repo::chains::blocked_reasons(&state.db.pool, &chains_list, now).await?;

    let items: Vec<Value> = chains_list
        .iter()
        .map(|chain| {
            let template_name = chain
                .chain
                .template_id
                .as_ref()
                .and_then(|id| names.get(id))
                .map(String::as_str);
            user_chain_json(chain, template_name, blocked.get(&chain.chain.id))
        })
        .collect();

    Ok(Json(json!({
        "items": items,
        "quota": { "limit": allowance.limit, "used": used },
    })))
}

#[derive(Deserialize)]
pub struct CreateUserChain {
    #[serde(default)]
    pub template_id: String,
    /// 入口端口（可选）：只覆盖第一跳的对外监听端口；省略 / null = 自动分配。
    ///
    /// 必须是 1–65535 且在该服务器的允许端口范围内；与已有链 / 节点 / 转发
    /// 冲突时 409 `chain.entry_port_taken`，此时链不会创建（事务回滚）。
    #[serde(default)]
    pub entry_port: Option<i64>,
    #[serde(default)]
    pub target_host: String,
    pub target_port: i64,
}

/// 用户自助建链：模板 → groups → 自动端口 → 下发。
///
/// 顺序（与自助转发一致）：
/// 1. 完全没配额 → 400 `me.chain_quota_exceeded`；
/// 2. 模板不在套餐白名单 / 已停用 → 403 `me.chain_template_not_allowed`；
/// 3. 白名单通过但已满 → 400。
///
/// 入口组第一台成员：显式 `entry_port` 优先，缺省按所在服务器的端口策略分配；
/// 其它入口成员各自自动分配；中间组省略端口，由 `resolve_groups` 走链既有的
/// 自动分配（同样受端口策略约束）。
pub async fn me_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<CreateUserChain>,
) -> AppResult<Json<Value>> {
    let now = repo::now();
    let allowance = repo::chain_templates::chain_allowance(&state.db.pool, &user.0.id, now).await?;
    let used = repo::chains::count_by_owner(&state.db.pool, &user.0.id).await?;

    if allowance.limit <= 0 {
        return Err(chain_quota_error(allowance.limit, used));
    }
    if !allowance.allows_template(&req.template_id) {
        // 模板 id 为空 / 不存在 / 未授权都走同一条 403：这里没有可枚举的资源。
        // 前端词典需要 {template_name}；这里刻意不查库取名字，直接用请求里的
        // id 回落，保证「存在 / 不存在 / 未授权」三种情况的响应形状完全一致。
        return Err(AppError::forbidden(
            "me.chain_template_not_allowed",
            Some(json!({
                "template_id": &req.template_id,
                "template_name": &req.template_id,
            })),
            "当前套餐不允许使用该链模板",
        ));
    }
    if used >= allowance.limit {
        return Err(chain_quota_error(allowance.limit, used));
    }

    let template = repo::chain_templates::find_by_id(&state.db.pool, &req.template_id)
        .await?
        .ok_or_else(|| AppError::not_found("chain_template.not_found", None, "链模板不存在"))?;
    if !template.enabled {
        return Err(template_not_allowed(&template));
    }

    let target_host = forwards::normalize_target_host(&req.target_host)?;
    forwards::validate_target_port(req.target_port)?;
    super::forwards::ensure_member_target_allowed(&state, &user, &target_host, req.target_port)
        .await?;
    let template_groups = chain_templates::parse_groups(&template.groups_json)?;

    // 入口端口分配 + 中间端口分配 + 插入全部在同一个 BEGIN IMMEDIATE 里，
    // 否则并发自助建链会抢到同一个端口。配额也在 create_in 里复核一次。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;

    // 模板 → 链的组输入：入口组第一台成员用显式 `entry_port`（缺省按服务器
    // 端口策略自动分配），其它入口成员与中间跳仍自动分配。
    let inputs = template_chain_inputs(
        &state,
        &template_groups,
        &target_host,
        req.target_port,
        req.entry_port,
        None,
        false,
    )
    .await?;

    let groups = resolve_groups(&state, &inputs, None, None).await?;
    validate_internal_addresses(&groups)?;
    ensure_targets_safe(&state, &groups, &target_host, req.target_port).await?;

    // 模板写路径已经校验过组合；这里用同一套链校验函数再跑一遍，
    // 防止模板被手工改库后绕过写路径。
    let config = chain_templates::validate_config(
        &template.engine,
        &template.security,
        &template.transport,
        &template.protocol,
        &template_groups,
    )?;
    validate_nftables_chain(&config.engine, &groups)?;
    validate_tunnel_chain(
        &config.engine,
        &config.protocol,
        &config.transport,
        &config.security,
        &groups,
    )?;
    validate_transport(
        &state,
        &config.transport,
        &config.engine,
        &config.protocol,
        &groups,
    )
    .await?;
    protocol::ensure_realm_supported(&config.protocol, &config.engine)?;
    protocol::ensure_chain_agent_supported(&config.protocol, &member_protocol_versions(&groups))?;
    // 模板可以选加权 / 最少连接：创建时同样要求整条链的 Agent >= 27。
    validate_strategy_agents(&groups)?;

    let name = template_chain_name(&template.name, &target_host, req.target_port);
    let id = repo::chains::create_in(
        &mut write,
        repo::chains::NewChain {
            name,
            target_host: target_host.clone(),
            target_port: req.target_port,
            enabled: true,
            engine: config.engine.clone(),
            protocol: config.protocol.clone(),
            transport: config.transport.clone(),
            tunnel_security: config.security.clone(),
            groups: new_groups(&groups),
            proxy_protocol: false,
        },
        Some(&template.id),
        Some(&user.0.id),
        Some(allowance.limit),
    )
    .await
    .map_err(|error| match AppError::from_domain_chain(&error) {
        // 并发下配额可能刚好被另一条请求抢走：仍按 400 返回，不能变成 500。
        Some(domain) => domain,
        None => AppError::Internal(error),
    })?;
    write.commit().await?;
    state.chain_health.invalidate();
    let chain = repo::chains::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("链创建后读取失败")))?;

    crate::audit::record(
        &state,
        &user.0,
        "user_chain.create",
        &chain.chain.id,
        json!({
            // 只放 id 与链事实，不放用户名/邮箱等隐私字段。
            "chain_id": &chain.chain.id,
            "template_id": &template.id,
            "template_name": &template.name,
            "target_host": &chain.chain.target_host,
            "target_port": chain.chain.target_port,
            "engine": &chain.chain.engine,
            "protocol": &chain.chain.protocol,
            "groups": chain.groups.iter().map(|group| json!({
                "seq": group.group.seq,
                "strategy": &group.group.strategy,
                "members": group.members.iter().map(|member| json!({
                    "server_id": &member.server_id,
                    "listen_port": member.listen_port,
                })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        }),
    )
    .await;

    let confirmation =
        mark_servers_dirty_and_apply(&state, &headers, &chain_server_ids(&chain)).await?;

    let used_after = repo::chains::count_by_owner(&state.db.pool, &user.0.id).await?;
    let blocked = chain_blocked_reason(&state, &chain).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({
            "chain": user_chain_json(&chain, Some(&template.name), blocked.as_ref()),
            "quota": { "limit": allowance.limit, "used": used_after },
        }),
        &confirmation,
    )))
}

// ---------------------------------------------------------------------------
// 用户编辑自己的链：`PATCH /api/v1/me/chains/{id}`
//
// 只允许改 name / target_host / target_port / enabled：
// * 改目标：组与入口端口原样保留，只换出口；
// * 停用：把组形态存进 `chains.disabled_groups_json`，然后删掉组与成员，
//   让 (server_id, listen_port) 唯一索引真正释放端口；链记录与配额计数保留；
// * 启用：按快照（或管理员停用时留下的组）恢复原拓扑与原端口，只激活。
//   旧快照没有端口字段时才回退到重新分配（仅首次创建口径的旧数据）。
//
// 任何写失败都发生在 COMMIT 之前，事务回滚后旧配置原样可用；COMMIT 之后
// 只做审计与立即下发（下发失败由脏标记对账兜底，与转发/建链同一口径）。
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct ChainTopology {
    groups: Vec<ChainTopologyGroup>,
}

#[derive(Serialize, Deserialize)]
struct ChainTopologyGroup {
    name: Option<String>,
    strategy: String,
    cert_id: Option<String>,
    public_port: Option<i64>,
    use_internal_address: bool,
    members: Vec<ChainTopologyMember>,
}

#[derive(Serialize, Deserialize)]
struct ChainTopologyMember {
    server_id: String,
    priority: i64,
    weight: i64,
    /// 停用前该成员实际监听的端口。旧快照没有这个字段，反序列化为 None，
    /// 由回退分配逻辑补上；新快照必须原样恢复，启用不得重排端口。
    #[serde(default)]
    listen_port: Option<i64>,
}

/// 停用前把拓扑压成快照：含每个成员已分配的端口，启用时原样恢复。
fn topology_from_groups(groups: &[ChainGroupWithMembers]) -> ChainTopology {
    ChainTopology {
        groups: groups
            .iter()
            .map(|group| ChainTopologyGroup {
                name: group.group.name.clone(),
                strategy: group.group.strategy.clone(),
                cert_id: group.group.cert_id.clone(),
                public_port: group.group.public_port,
                use_internal_address: group.group.use_internal_address,
                members: ordered_members(group)
                    .iter()
                    .map(|member| ChainTopologyMember {
                        server_id: member.server_id.clone(),
                        priority: member.priority,
                        weight: member.weight,
                        listen_port: Some(member.listen_port),
                    })
                    .collect(),
            })
            .collect(),
    }
}

/// 快照 → 组输入。入口端口由调用方重新分配，中间组留给 `resolve_groups`。
fn topology_to_inputs(topology: &ChainTopology) -> Vec<CreateChainGroup> {
    topology
        .groups
        .iter()
        .map(|group| CreateChainGroup {
            name: group.name.clone(),
            strategy: Some(group.strategy.clone()),
            cert_id: group.cert_id.clone(),
            public_port: group.public_port,
            use_internal_address: group.use_internal_address,
            listen_port: None,
            server_ids: Vec::new(),
            members: group
                .members
                .iter()
                .map(|member| CreateChainMember {
                    server_id: member.server_id.clone(),
                    listen_port: member.listen_port,
                    priority: member.priority,
                    weight: member.weight,
                })
                .collect(),
        })
        .collect()
}

/// 解析停用快照；脏 JSON / 空组一律按「没有快照」处理，由调用方报可读错误。
fn parse_topology(raw: &str) -> Option<ChainTopology> {
    serde_json::from_str::<ChainTopology>(raw)
        .ok()
        .filter(|topology| !topology.groups.is_empty())
}

/// 快照 → 可落库的组：优先原样恢复快照里的成员端口；只有旧快照缺端口，
/// 或停用期间该端口已被别的规则占走 / 已不在服务器端口策略内时，才为
/// 这一个成员重新分配（入口组在这里分配，中间组仍交给 `resolve_groups`）。
///
/// 用户自助「启用」与管理端「启用一条被用户停用的链」共用这一段逻辑，保证
/// 两边都不会把空组写回一条 enabled 链。端口分配与建链同一口径：
/// 排除本链（`exclude_chain_id`），按服务器端口策略取最小空闲端口。
async fn rebuild_groups_from_topology(
    state: &AppState,
    chain_id: &str,
    topology: &ChainTopology,
    target_host: &str,
    target_port: i64,
) -> AppResult<Vec<ValidatedGroup>> {
    let mut inputs = topology_to_inputs(topology);
    // 快照里的旧端口在停用期间可能被别的链/转发/节点复用，也可能因端口
    // 策略收紧而不再允许。能恢复的原样保留；只有这些不可用的成员才回退
    // 到分配，不能因为一个端口冲突就把整条链的端口全部重排。
    for group in &mut inputs {
        for member in &mut group.members {
            let Some(port) = member.listen_port else {
                continue;
            };
            let server = load_server_for_hop(state, &member.server_id).await?;
            let policy = PortPolicy::from_server(&server);
            let usable = forwards::validate_listen_port(port).is_ok()
                && forwards::ensure_port_not_reserved(port).is_ok()
                && policy
                    .ensure_allowed("chain.port_not_allowed", port, &server.name)
                    .is_ok()
                && ensure_port_available(state, &server, port, Some(chain_id))
                    .await
                    .is_ok();
            if !usable {
                member.listen_port = None;
            }
        }
    }
    if let Some(entry) = inputs.first_mut() {
        for member in &mut entry.members {
            if member.listen_port.is_some() {
                continue;
            }
            let server = load_server_for_hop(state, &member.server_id).await?;
            member.listen_port = Some(
                super::forwards::allocate_user_port_excluding(
                    state,
                    &server,
                    target_host,
                    target_port,
                    Some(chain_id),
                )
                .await?,
            );
        }
    }
    let resolved = resolve_groups(state, &inputs, Some(chain_id), None).await?;
    validate_internal_addresses(&resolved)?;
    ensure_targets_safe(state, &resolved, target_host, target_port).await?;
    Ok(resolved)
}

#[derive(Deserialize)]
pub struct PatchUserChain {
    pub name: Option<String>,
    pub target_host: Option<String>,
    pub target_port: Option<i64>,
    pub enabled: Option<bool>,
}

pub async fn me_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchUserChain>,
) -> AppResult<Json<Value>> {
    let PatchUserChain {
        name: raw_name,
        target_host: raw_target_host,
        target_port,
        enabled,
    } = req;

    if raw_name.is_none() && raw_target_host.is_none() && target_port.is_none() && enabled.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 name / target_host / target_port / enabled 之一",
        ));
    }

    let existing = load_owned_chain(&state, &user.0.id, &id).await?;

    let name = match raw_name.as_deref() {
        Some(raw) => Some(chains::normalize_name(raw)?),
        None => None,
    };
    let final_enabled = enabled.unwrap_or(existing.chain.enabled);
    let target_host = match raw_target_host.as_deref() {
        Some(raw) if raw.trim().is_empty() => {
            // 只有停用的链允许暂不填目标；启用时会在下面再次拒绝。
            if final_enabled {
                return Err(AppError::coded(
                    "forward.target_host_required",
                    None,
                    "目标地址不能为空",
                ));
            }
            Some(String::new())
        }
        Some(raw) => Some(forwards::normalize_target_host(raw)?),
        None => None,
    };
    if let Some(port) = target_port {
        forwards::validate_target_port(port)?;
    }
    let final_target_host = target_host
        .as_deref()
        .map(str::trim)
        .unwrap_or(existing.chain.target_host.trim())
        .to_string();
    let final_target_port = target_port.unwrap_or(existing.chain.target_port);
    if final_enabled && final_target_host.is_empty() {
        return Err(AppError::coded(
            "forward.target_host_required",
            None,
            "目标地址不能为空",
        ));
    }
    // 更新目标（或重新启用旧链）时同样做 SSRF 防护：只改 name / enabled 的
    // 请求也会校验最终目标，避免用旧的不安全地址绕过创建时的新校验。
    super::forwards::ensure_member_target_allowed(
        &state,
        &user,
        &final_target_host,
        final_target_port,
    )
    .await?;
    // 上面这次预校验用事务外读到的旧值算最终目标；真正写库前会在写锁内
    // 重读旧值（见下），若并发修改让最终目标发生变化，会在写锁内重新校验。
    let validated_target = (final_target_host.clone(), final_target_port);

    // 先拿写锁再读旧值 / 恢复或分配端口，和建链同口径，避免并发抢同一个端口。
    //
    // 关键并发不变量：`existing`（启用状态、组拓扑、停用快照、目标）必须在
    // 同一个写事务里读取。事务外读到的旧值可能已被管理员并发修改（例如停用
    // 链的成员被移除、组被改），继续拿旧值决定 `disabled_groups_json` /
    // 重建拓扑会把已移除成员冻结进快照并在下次启用时「复活」，或把管理员
    // 的修改回滚。因此事务外的预读只用于请求校验，写事务内重读后重新计算
    // 全部决策。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let existing = load_owned_chain_in(&mut write, &user.0.id, &id).await?;

    let final_enabled = enabled.unwrap_or(existing.chain.enabled);
    let final_target_host = target_host
        .as_deref()
        .map(str::trim)
        .unwrap_or(existing.chain.target_host.trim())
        .to_string();
    let final_target_port = target_port.unwrap_or(existing.chain.target_port);
    if final_enabled && final_target_host.is_empty() {
        return Err(AppError::coded(
            "forward.target_host_required",
            None,
            "目标地址不能为空",
        ));
    }
    if (final_target_host.as_str(), final_target_port)
        != (validated_target.0.as_str(), validated_target.1)
    {
        // 写锁内重读发现并发修改了目标：按最新值重新做 SSRF 校验。
        super::forwards::ensure_member_target_allowed(
            &state,
            &user,
            &final_target_host,
            final_target_port,
        )
        .await?;
    }

    let was_enabled = existing.chain.enabled;
    let mut disabled_groups_json: Option<String> = None;
    let mut rebuilt = false;
    let groups = if !final_enabled {
        if was_enabled {
            // 停用：先快照拓扑，再删组（唯一索引随之释放端口）。
            // 只有真的有组才写快照：已处于「enabled 但组为空」的异常态时，
            // 空快照会覆盖上一次停用留下的好快照，启用时拓扑就永远回不来了。
            if !existing.groups.is_empty() {
                disabled_groups_json = Some(
                    serde_json::to_string(&topology_from_groups(&existing.groups))
                        .map_err(|error| AppError::Internal(error.into()))?,
                );
            }
            Some(Vec::new())
        } else {
            // 已经停用：只改名称/目标，不重复删组（也不覆盖快照）。
            None
        }
    } else if !was_enabled || existing.groups.is_empty() {
        // 启用，或链处于「已启用但组被删空」的异常态（例如管理员误启用）：
        // 按拓扑恢复：原端口仍可用就原样保留，只激活；端口仅在被占用或
        // 旧快照缺字段时回退分配，不会重排整个拓扑的端口。
        rebuilt = true;
        // 管理员改过组时以库里的组为准；只有用户停用删空的链才回落到快照。
        let topology = if !existing.groups.is_empty() {
            Some(topology_from_groups(&existing.groups))
        } else {
            match repo::chains::disabled_groups_json_in(write.conn(), &existing.chain.id).await? {
                Some(raw) => parse_topology(&raw),
                None => None,
            }
        };
        let topology = topology.ok_or_else(|| {
            AppError::coded(
                "me.chain_groups_missing",
                Some(json!({ "chain_id": &existing.chain.id })),
                "链的拓扑信息已丢失，请删除后重新创建",
            )
        })?;
        Some(new_groups(
            &rebuild_groups_from_topology(
                &state,
                &existing.chain.id,
                &topology,
                &final_target_host,
                final_target_port,
            )
            .await?,
        ))
    } else {
        // 保持启用：组与端口一个都不动，只校验新目标不会形成自连。
        let resolved = validated_from_existing(&existing.groups);
        ensure_targets_safe(&state, &resolved, &final_target_host, final_target_port).await?;
        None
    };
    // 启用成功（含从异常空组重建）后清空快照：陈旧快照不能在下次启用时复活。
    let clear_disabled_groups = final_enabled && (!was_enabled || rebuilt);

    let updated = {
        let updated = repo::chains::update_in(
            &mut write,
            &id,
            repo::chains::UpdateChain {
                name,
                target_host,
                target_port,
                enabled,
                groups,
                disabled_groups_json,
                clear_disabled_groups,
                ..Default::default()
            },
        )
        .await?;
        if !updated {
            return Err(AppError::not_found(
                "me.chain_not_found",
                None,
                "链路不存在",
            ));
        }
        // 停用 / 重新启用 / 重建都会让旧的运行态失效（Agent 不再为旧端口上报）。
        if final_enabled != was_enabled || rebuilt {
            repo::chains::clear_forward_status_in(&mut write, &id).await?;
        }
        // 写失败（含端口分配失败）在这里之前就已返回，事务被丢弃 = 旧配置回滚保留。
        write.commit().await?;
        state.chain_health.invalidate();
        state.chain_health.invalidate();
        repo::chains::find_by_id(&state.db.pool, &id)
            .await?
            .ok_or_else(|| AppError::not_found("me.chain_not_found", None, "链路不存在"))?
    };

    // 审计只记录「改了哪些字段」与启用状态，不落目标明文。
    let mut fields: Vec<&str> = Vec::new();
    if updated.chain.name != existing.chain.name {
        fields.push("name");
    }
    if updated.chain.target_host != existing.chain.target_host {
        fields.push("target_host");
    }
    if updated.chain.target_port != existing.chain.target_port {
        fields.push("target_port");
    }
    if updated.chain.enabled != existing.chain.enabled {
        fields.push("enabled");
    }
    crate::audit::record(
        &state,
        &user.0,
        "user_chain.update",
        &updated.chain.id,
        json!({
            "chain_id": &updated.chain.id,
            "fields": fields,
            "enabled": updated.chain.enabled,
        }),
    )
    .await;

    let mut affected = chain_server_ids(&existing);
    affected.extend(chain_server_ids(&updated));
    let confirmation = mark_servers_dirty_and_apply(&state, &headers, &affected).await?;

    let template_name = match updated.chain.template_id.as_deref() {
        Some(template_id) => repo::chain_templates::find_by_id(&state.db.pool, template_id)
            .await?
            .map(|template| template.name),
        None => None,
    };
    let now = repo::now();
    let allowance = repo::chain_templates::chain_allowance(&state.db.pool, &user.0.id, now).await?;
    let used = repo::chains::count_by_owner(&state.db.pool, &user.0.id).await?;
    let blocked = chain_blocked_reason(&state, &updated).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({
            "chain": user_chain_json(&updated, template_name.as_deref(), blocked.as_ref()),
            "quota": { "limit": allowance.limit, "used": used },
        }),
        &confirmation,
    )))
}

pub async fn me_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let existing = load_owned_chain(&state, &user.0.id, &id).await?;
    if !repo::chains::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found(
            "me.chain_not_found",
            None,
            "链路不存在",
        ));
    }
    state.chain_health.invalidate();

    crate::audit::record(
        &state,
        &user.0,
        "user_chain.delete",
        &existing.chain.id,
        json!({
            "chain_id": &existing.chain.id,
            "template_id": &existing.chain.template_id,
            "target_host": &existing.chain.target_host,
            "target_port": existing.chain.target_port,
            "entry_listen_port": existing
                .groups
                .first()
                .and_then(|group| ordered_members(group).first().copied())
                .map(|member| member.listen_port),
        }),
    )
    .await;

    let confirmation =
        mark_servers_dirty_and_apply(&state, &headers, &chain_server_ids(&existing)).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true }),
        &confirmation,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use base64::Engine as _;
    use pierwave_domain::chains::plan_from_certificates;
    use pierwave_domain::credentials;
    use pierwave_domain::models::{Certificate, Chain};
    use pierwave_domain::Db;

    struct Fixture {
        app: Router,
        state: AppState,
        cookie: String,
        /// 入口服务器。
        a: String,
        /// 中转/出口服务器。
        b: String,
        /// 组内候选服务器（多成员组用）。
        c: String,
        /// 组内候选服务器（多成员组用）。
        d: String,
    }

    async fn setup() -> Fixture {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = repo::users::create(
            &db.pool,
            repo::users::NewUser {
                username: "admin".into(),
                password: "devpass".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (token, _) = repo::sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let (a, _) = repo::servers::create(&db.pool, "hk-a", "10.0.0.1", "external")
            .await
            .unwrap();
        let (b, _) = repo::servers::create(&db.pool, "jp-b", "10.0.0.2", "external")
            .await
            .unwrap();
        let (c, _) = repo::servers::create(&db.pool, "sg-c", "10.0.0.3", "external")
            .await
            .unwrap();
        let (d, _) = repo::servers::create(&db.pool, "us-d", "10.0.0.4", "external")
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        Fixture {
            app,
            state,
            cookie: format!("{}={token}", crate::auth::SESSION_COOKIE),
            a: a.id,
            b: b.id,
            c: c.id,
            d: d.id,
        }
    }

    async fn request(
        app: &Router,
        cookie: Option<&str>,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        let body = match body {
            Some(body) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, value)
    }

    fn chain_body(name: &str, target_host: &str, target_port: i64, hops: &[(&str, i64)]) -> Value {
        json!({
            "name": name,
            "target_host": target_host,
            "target_port": target_port,
            "hops": hops
                .iter()
                .map(|(server_id, port)| json!({
                    "server_id": server_id,
                    "listen_port": port,
                }))
                .collect::<Vec<_>>(),
        })
    }

    fn group_member(server_id: &str, listen_port: i64, priority: i64) -> Value {
        json!({
            "server_id": server_id,
            "listen_port": listen_port,
            "priority": priority,
        })
    }

    /// 中间组成员：省略 `listen_port`，由主控从端口池分配。
    fn auto_port_member(server_id: &str, priority: i64) -> Value {
        json!({
            "server_id": server_id,
            "priority": priority,
        })
    }

    fn group(name: Option<&str>, strategy: Option<&str>, members: &[Value]) -> Value {
        json!({
            "name": name,
            "strategy": strategy,
            "members": members,
        })
    }

    fn groups_body(name: &str, target_host: &str, target_port: i64, groups: &[Value]) -> Value {
        json!({
            "name": name,
            "target_host": target_host,
            "target_port": target_port,
            "groups": groups,
        })
    }

    async fn add_node(state: &AppState, server_id: &str, port: i64) {
        repo::nodes::create(
            &state.db.pool,
            server_id,
            repo::nodes::NewNode {
                tag: None,
                name: "已有节点".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port,
                public_port: None,
                config_json: "{}".into(),
                enabled: true,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();
    }

    fn test_chain(id: &str) -> Chain {
        Chain {
            id: id.into(),
            name: "测试链".into(),
            target_host: "1.1.1.1".into(),
            target_port: 443,
            enabled: true,
            engine: "native".into(),
            protocol: "tcp".into(),
            udp: false,
            proxy_protocol: false,
            transport: "none".into(),
            tunnel_security: "tls".into(),
            template_id: None,
            owner_user_id: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn test_group(
        chain_id: &str,
        seq: i64,
        strategy: &str,
        // (server_id, address, listen_port, priority)
        members: &[(&str, &str, i64, i64)],
    ) -> ChainGroupWithMembers {
        ChainGroupWithMembers {
            group: pierwave_domain::models::ChainGroup {
                id: format!("grp-{seq}"),
                chain_id: chain_id.into(),
                seq,
                name: None,
                strategy: strategy.into(),
                cert_id: None,
                public_port: None,
                use_internal_address: false,
            },
            members: members
                .iter()
                .map(
                    |(server_id, address, listen_port, priority)| ChainGroupMember {
                        group_id: format!("grp-{seq}"),
                        chain_id: chain_id.into(),
                        seq,
                        strategy: strategy.into(),
                        server_id: (*server_id).into(),
                        server_name: format!("server-{server_id}"),
                        server_status: "online".into(),
                        server_address: (*address).into(),
                        server_internal_address: None,
                        listen_port: *listen_port,
                        priority: *priority,
                        weight: 1,
                        realm_transport: Some(true),
                        nftables_available: Some(true),
                        tunnel_available: Some(true),
                        // 测试 fixture 默认按新 Agent 处理；旧 Agent 门禁用例单独覆盖。
                        server_protocol_version: Some(22),
                        // 测试 fixture 不关心心跳时间；链视图必须能处理 null。
                        last_seen_at: None,
                    },
                )
                .collect(),
        }
    }

    fn target(host: &str, port: i64, server_id: &str) -> ForwardTarget {
        ForwardTarget {
            host: host.into(),
            port,
            server_id: server_id.into(),
            resolved_ip: None,
            weight: 1,
        }
    }

    /// 单组 3 成员：没有下一组，三台都直接指向链目标，targets 为空。
    #[test]
    fn derives_single_group_with_three_members_to_chain_target() {
        let chain = test_chain("c1");
        let groups = vec![test_group(
            "c1",
            0,
            "round_robin",
            &[
                ("srv-a", "10.0.0.1", 9001, 0),
                ("srv-b", "10.0.0.2", 9002, 0),
                ("srv-c", "10.0.0.3", 9003, 0),
            ],
        )];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 3, "组内每台成员各一条 forward");
        for (index, (server_id, forward)) in derived.iter().enumerate() {
            assert_eq!(server_id, &format!("srv-{}", ["a", "b", "c"][index]));
            assert_eq!(
                forward.id,
                format!("chain-c1-0-srv-{}", ["a", "b", "c"][index])
            );
            assert_eq!(forward.listen_port, [9001, 9002, 9003][index]);
            assert_eq!(forward.target_host, "1.1.1.1");
            assert_eq!(forward.target_port, 443);
            assert!(forward.targets.is_empty(), "最后一组没有 downstream");
            assert_eq!(forward.strategy, ForwardStrategy::RoundRobin);
        }
    }

    /// 1 台入口 → 3 台目标组：入口 forward 带 3 个 targets，
    /// 且 strategy 取的是**目标组**的 failover。
    #[test]
    fn derives_three_member_target_group_and_applies_its_strategy() {
        let chain = test_chain("c2");
        let groups = vec![
            test_group("c2", 0, "round_robin", &[("srv-a", "10.0.0.1", 9001, 0)]),
            test_group(
                "c2",
                1,
                "failover",
                &[
                    ("srv-b", "10.0.0.2", 9002, 0),
                    ("srv-c", "10.0.0.3", 9003, 1),
                    ("srv-d", "10.0.0.4", 9004, 2),
                ],
            ),
        ];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 4, "1 台入口 + 3 台目标组成员");

        let entry = &derived[0];
        assert_eq!(entry.0, "srv-a");
        assert_eq!(entry.1.listen_port, 9001);
        assert_eq!(
            entry.1.id, "chain-c2-0",
            "入口是单成员组，必须沿用旧 id，升级不重建监听"
        );
        assert_eq!(
            entry.1.strategy,
            ForwardStrategy::Failover,
            "执行选路的是上一跳，策略必须取下一组的"
        );
        assert_eq!(
            entry.1.targets,
            vec![
                target("10.0.0.2", 9002, "srv-b"),
                target("10.0.0.3", 9003, "srv-c"),
                target("10.0.0.4", 9004, "srv-d"),
            ],
            "targets 必须包含下一组全部成员，按 priority 排序"
        );
        assert_eq!(
            entry.1.target_host, "10.0.0.2",
            "兼容字段指向下一组第一台，旧 Agent 也能工作"
        );
        assert_eq!(entry.1.target_port, 9002);

        // 目标组自己没有 downstream，三台都回落到链目标。
        for (server_id, forward) in &derived[1..] {
            assert!(["srv-b", "srv-c", "srv-d"].contains(&server_id.as_str()));
            assert!(forward.targets.is_empty());
            assert_eq!(forward.target_host, "1.1.1.1");
            assert_eq!(forward.target_port, 443);
            assert_eq!(forward.strategy, ForwardStrategy::RoundRobin);
        }
    }

    /// 两组各 2 成员：2×2=4 条 forward；前一组每条带 2 个 targets，后一组落到链目标。
    #[test]
    fn derives_two_groups_with_two_members_each() {
        let chain = test_chain("c3");
        let groups = vec![
            test_group(
                "c3",
                0,
                "round_robin",
                &[
                    ("srv-a", "10.0.0.1", 9001, 0),
                    ("srv-b", "10.0.0.2", 9002, 0),
                ],
            ),
            test_group(
                "c3",
                1,
                "lowest_latency",
                &[
                    ("srv-c", "10.0.0.3", 9003, 0),
                    ("srv-d", "10.0.0.4", 9004, 0),
                ],
            ),
        ];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 4, "每条链 2 + 2 = 4 条 forward");

        for (server_id, forward) in &derived[..2] {
            assert!(["srv-a", "srv-b"].contains(&server_id.as_str()));
            assert_eq!(
                forward.strategy,
                ForwardStrategy::LowestLatency,
                "入口组的两台都必须拿到下一组的策略"
            );
            assert_eq!(
                forward.targets,
                vec![
                    target("10.0.0.3", 9003, "srv-c"),
                    target("10.0.0.4", 9004, "srv-d"),
                ]
            );
        }

        for (server_id, forward) in &derived[2..] {
            assert!(["srv-c", "srv-d"].contains(&server_id.as_str()));
            assert!(forward.targets.is_empty());
            assert_eq!(forward.target_host, "1.1.1.1");
            assert_eq!(forward.target_port, 443);
        }
    }

    /// 下一组只有 1 台时退回兼容字段：targets 为空，target_host/port 指向它。
    #[test]
    fn derives_single_member_next_group_to_compat_fields() {
        let chain = test_chain("c4");
        let groups = vec![
            test_group(
                "c4",
                0,
                "round_robin",
                &[
                    ("srv-a", "10.0.0.1", 9001, 0),
                    ("srv-b", "10.0.0.2", 9002, 0),
                ],
            ),
            test_group("c4", 1, "ip_hashed", &[("srv-c", "10.0.0.3", 9003, 0)]),
        ];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 3);
        for (server_id, forward) in &derived[..2] {
            assert!(["srv-a", "srv-b"].contains(&server_id.as_str()));
            assert!(
                forward.targets.is_empty(),
                "单成员组必须回落到兼容字段，行为与旧版一致"
            );
            assert_eq!(forward.target_host, "10.0.0.3");
            assert_eq!(forward.target_port, 9003);
            assert_eq!(
                forward.strategy,
                ForwardStrategy::IpHashed,
                "策略仍取下一组（虽然单目标时 Agent 忽略）"
            );
        }
        assert!(derived[2].1.targets.is_empty());
        assert_eq!(derived[2].1.target_host, "1.1.1.1");
        assert_eq!(derived[2].1.id, "chain-c4-1", "单成员的目标组也应沿用旧 id");
    }

    /// 单成员组选新策略：没有选路空间，推导归一成默认值，不把旧 Agent
    /// 不认识的枚举值放到线上；多成员组才原样下发新策略。
    #[test]
    fn derive_normalizes_new_strategy_for_single_member_next_groups() {
        let chain = test_chain("c6");
        let single = vec![
            test_group("c6", 0, "round_robin", &[("srv-a", "10.0.0.1", 9001, 0)]),
            test_group("c6", 1, "weighted", &[("srv-b", "10.0.0.2", 9002, 0)]),
        ];
        let derived = derive_forwards(&chain, &single).unwrap();
        assert_eq!(
            derived[0].1.strategy,
            ForwardStrategy::RoundRobin,
            "单成员组的 weighted 不下发（行为与轮询完全一致）"
        );

        let multi = vec![
            test_group("c6", 0, "round_robin", &[("srv-a", "10.0.0.1", 9001, 0)]),
            test_group(
                "c6",
                1,
                "weighted",
                &[
                    ("srv-b", "10.0.0.2", 9002, 0),
                    ("srv-c", "10.0.0.3", 9003, 1),
                ],
            ),
        ];
        let derived = derive_forwards(&chain, &multi).unwrap();
        assert_eq!(
            derived[0].1.strategy,
            ForwardStrategy::Weighted,
            "多成员组必须原样下发加权策略"
        );
        assert_eq!(derived[0].1.targets.len(), 2);
        assert_eq!(
            derived[0]
                .1
                .targets
                .iter()
                .map(|target| target.weight)
                .collect::<Vec<_>>(),
            vec![1, 1]
        );
    }

    /// 组按 seq 排序、成员按 priority 排序；传入乱序也要串对。
    #[test]
    fn derives_groups_in_seq_order_and_members_in_priority_order() {
        let chain = test_chain("c5");
        let groups = vec![
            // 故意先传 seq=1。
            test_group("c5", 1, "round_robin", &[("srv-c", "10.0.0.3", 9003, 0)]),
            test_group(
                "c5",
                0,
                "round_robin",
                &[
                    // 故意让 priority=1 的排在前面。
                    ("srv-b", "10.0.0.2", 9002, 1),
                    ("srv-a", "10.0.0.1", 9001, 0),
                ],
            ),
        ];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 3);
        assert_eq!(derived[0].0, "srv-a", "同组内 priority 小的先出");
        assert_eq!(derived[1].0, "srv-b");
        assert_eq!(derived[0].1.target_host, "10.0.0.3");
        assert_eq!(derived[0].1.target_port, 9003);
        assert_eq!(derived[2].0, "srv-c");
        assert_eq!(derived[2].1.target_host, "1.1.1.1");
    }

    /// 校验：重复服务器、超过 6 跳、非法目标、节点/转发/其它链的端口冲突。
    #[tokio::test]
    async fn validation_rejects_bad_hops_targets_and_port_conflicts() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        // 0 跳 / 7 跳（上限 6）。
        for body in [
            chain_body("空链", "1.1.1.1", 443, &[]),
            chain_body(
                "太长",
                "1.1.1.1",
                443,
                &[
                    (fixture.a.as_str(), 8001),
                    (fixture.a.as_str(), 8002),
                    (fixture.a.as_str(), 8003),
                    (fixture.a.as_str(), 8004),
                    (fixture.a.as_str(), 8005),
                    (fixture.a.as_str(), 8006),
                    (fixture.a.as_str(), 8007),
                ],
            ),
        ] {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                uri,
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
            assert_eq!(value["code"], "chain.hop_count_invalid");
        }

        // 同一台服务器出现两次。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "重复服务器",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 8001), (fixture.a.as_str(), 8002)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.duplicate_server");

        // 目标非法：空地址 / 端口越界。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "空目标",
                "   ",
                443,
                &[(fixture.a.as_str(), 8001)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.target_host_required");

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "目标端口非法",
                "1.1.1.1",
                0,
                &[(fixture.a.as_str(), 8001)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.target_port_invalid");

        // 与节点端口冲突。
        add_node(&fixture.state, &fixture.a, 443).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "撞节点",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 443)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.port_conflict_node");

        // 与独立转发冲突。
        repo::forwards::create(
            &fixture.state.db.pool,
            &fixture.a,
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
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "撞转发",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 8443)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.port_conflict_forward");

        // 与另一条链的跳冲突。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "第一条链",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 9443)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "第二条链",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 9443)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.port_conflict_hop");
    }

    /// CRUD + 运行时健康：目标连续失败两次才降级，恢复即清除。
    #[tokio::test]
    async fn crud_and_health_expose_target_ok_and_degraded() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "港-日",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 9001), (fixture.b.as_str(), 9002)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        let chain_id = chain["id"].as_str().unwrap().to_string();
        assert_eq!(chain["name"], "港-日");
        assert_eq!(chain["target_host"], "1.1.1.1");
        assert_eq!(chain["target_port"], 443);
        assert_eq!(chain["enabled"], true);
        assert_eq!(chain["degraded"], false);
        assert_eq!(chain["hops"].as_array().unwrap().len(), 2);
        assert_eq!(chain["hops"][0]["seq"], 0);
        assert_eq!(chain["hops"][0]["server_id"], fixture.a.as_str());
        assert_eq!(chain["hops"][0]["server_name"], "hk-a");
        assert_eq!(chain["hops"][0]["listen_port"], 9001);
        assert_eq!(chain["hops"][1]["seq"], 1);
        assert_eq!(chain["hops"][1]["server_name"], "jp-b");
        assert_eq!(chain["hops"][1]["listen_port"], 9002);
        assert!(chain["hops"][0]["target_ok"].is_null(), "还没探测时是 null");

        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(body["items"].as_array().unwrap().len(), 1);

        let hop_id = chains::legacy_forward_id(&chain_id, 0);
        let save =
            |target_ok: Option<bool>, target_error: Option<&'static str>, listening: bool| {
                let pool = fixture.state.db.pool.clone();
                let server_id = fixture.a.clone();
                let forward_id = hop_id.clone();
                async move {
                    repo::forwards::save_status(
                        &pool,
                        &server_id,
                        &[repo::forwards::NewForwardStatus {
                            forward_id,
                            listening,
                            error: String::new(),
                            target_ok,
                            target_error: target_error.map(str::to_string),
                            targets: Vec::new(),
                            traffic_in: None,
                            traffic_out: None,
                            probe_attempts: None,
                            probe_failures: None,
                        }],
                    )
                    .await
                    .unwrap();
                }
            };

        // 第一次 false：不降级；握手失败原因原样带出（前端负责翻译）。
        save(Some(false), Some("cert_expired"), true).await;
        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        let hop = &body["items"][0]["hops"][0];
        assert_eq!(hop["target_ok"], false);
        assert_eq!(
            hop["target_error"], "cert_expired",
            "链跳状态必须带出握手失败原因码"
        );
        assert_eq!(hop["listening"], true, "监听成功与目标可达是两件事");
        assert_eq!(hop["degraded"], false);
        assert_eq!(body["items"][0]["degraded"], false);

        // 第二次 false：跳与链都降级。
        save(Some(false), Some("cert_expired"), true).await;
        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(body["items"][0]["hops"][0]["degraded"], true);
        assert_eq!(body["items"][0]["degraded"], true);

        // 恢复：降级立刻清除，失败原因不能残留。
        save(Some(true), None, true).await;
        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(body["items"][0]["hops"][0]["target_ok"], true);
        assert!(
            body["items"][0]["hops"][0]["target_error"].is_null(),
            "握手成功后 target_error 必须是 null，不能残留上一轮原因"
        );
        assert_eq!(body["items"][0]["hops"][0]["degraded"], false);
        assert_eq!(body["items"][0]["degraded"], false);

        // PATCH：改名 + 停用。
        let chain_uri = format!("/api/v1/chains/{chain_id}");
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &chain_uri,
            Some(json!({"name": "港-日-新", "enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["name"], "港-日-新");
        assert_eq!(body["chain"]["enabled"], false);

        // 停用后不再进入期望态。
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            super::super::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered.forwards.is_empty(), "停用的链不能下发任何跳");

        // 删除后列表清空，链推导的状态行也一并清掉。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::DELETE,
            &chain_uri,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["ok"], true);
        assert!(repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .is_none());
        assert!(
            repo::forwards::list_status_by_server(&fixture.state.db.pool, &fixture.a)
                .await
                .unwrap()
                .is_empty(),
            "删除链要清掉它推导出的 forward_status 行"
        );

        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    /// nftables 链：能力 + 多目标策略矩阵 + Agent >= 29 三道门禁。
    ///
    /// 成功后视图不带 blocked_reason；旧 Agent / 不可实现策略都必须明确拒绝，
    /// 绝不能把多成员组降级成单目标。
    #[tokio::test]
    async fn nftables_chain_requires_capability_strategy_and_new_agents() {
        let fixture = setup().await;
        for server in [&fixture.a, &fixture.b, &fixture.c, &fixture.d] {
            set_nftables_health(&fixture.state, server, Some(true), Some(29)).await;
        }

        let mut body = groups_body(
            "nft 链",
            "10.0.0.9",
            443,
            &[
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 30001, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, 30002, 0)],
                ),
            ],
        );
        body["engine"] = json!("nftables");
        let (status, response) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");

        let (status, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let item = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "nft 链")
            .unwrap();
        assert!(item.get("blocked_reason").is_none(), "{item}");

        // 第 2 组多成员 round_robin：内核 numgen + vmap 可以实现，保存成功。
        let mut multi = groups_body(
            "nft 多成员",
            "10.0.0.9",
            443,
            &[
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 30011, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[
                        group_member(&fixture.b, 30012, 0),
                        group_member(&fixture.c, 30013, 0),
                    ],
                ),
            ],
        );
        multi["engine"] = json!("nftables");
        let (status, response) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(multi.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        assert_eq!(
            response["chain"]["groups"][1]["strategy"], "round_robin",
            "多成员组的策略要原样保存"
        );

        // 旧 Agent（协议 28）不能下发多目标：保存拒绝，列表 blocked，绝不降级。
        set_nftables_health(&fixture.state, &fixture.c, Some(true), Some(28)).await;
        let mut old_agent = multi.clone();
        old_agent["name"] = json!("nft 旧 Agent 多成员");
        old_agent["groups"][0]["members"][0]["listen_port"] = json!(30031);
        old_agent["groups"][1]["members"][0]["listen_port"] = json!(30032);
        old_agent["groups"][1]["members"][1]["listen_port"] = json!(30033);
        let (status, response) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(old_agent),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(
            response["code"],
            "chain.nftables_multi_target_requires_agent_upgrade"
        );
        assert!(
            response["error"].as_str().unwrap().contains("29"),
            "{response}"
        );

        let (_, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        let blocked = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "nft 多成员")
            .unwrap();
        assert_eq!(
            blocked["blocked_code"], "chain.nftables_multi_target_requires_agent_upgrade",
            "{blocked}"
        );

        // 内核做不到的策略：明确拒绝并给出可读理由，而不是悄悄只发第一个目标。
        for (index, strategy) in ["failover", "lowest_latency", "least_conn"]
            .into_iter()
            .enumerate()
        {
            set_nftables_health(&fixture.state, &fixture.c, Some(true), Some(29)).await;
            let mut unsupported = multi.clone();
            unsupported["name"] = json!(format!("nft {strategy} 多成员"));
            unsupported["groups"][1]["strategy"] = json!(strategy);
            let base = 30041 + index as i64 * 10;
            unsupported["groups"][0]["members"][0]["listen_port"] = json!(base);
            unsupported["groups"][1]["members"][0]["listen_port"] = json!(base + 1);
            unsupported["groups"][1]["members"][1]["listen_port"] = json!(base + 2);
            let (status, response) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(unsupported),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "strategy={strategy} unexpected: {response}"
            );
            assert_eq!(
                response["code"], "chain.nftables_strategy_unsupported",
                "strategy={strategy} unexpected: {response}"
            );
            assert_eq!(response["params"]["strategy"], strategy);
            assert!(
                response["error"].as_str().unwrap().contains("内核"),
                "strategy={strategy} error must explain the kernel limitation: {response}"
            );
        }

        // 能力不满足：已保存的链在视图里给出 blocked_reason；新保存直接拒绝。
        set_nftables_health(&fixture.state, &fixture.b, None, Some(29)).await;
        let (_, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        let blocked = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "nft 链")
            .unwrap();
        assert_eq!(blocked["blocked_code"], "chain.nftables_unavailable");
        assert!(
            blocked["blocked_reason"]
                .as_str()
                .unwrap()
                .contains("nftables"),
            "{blocked}"
        );

        let mut unsupported = groups_body(
            "nft 无能力",
            "10.0.0.9",
            443,
            &[
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 30021, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, 30022, 0)],
                ),
            ],
        );
        unsupported["engine"] = json!("nftables");
        let (status, response) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(unsupported),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(response["code"], "chain.nftables_unavailable");
    }

    /// 组接口：响应里带每组策略/成员，运行状态按成员（而不是按组）合并。
    #[tokio::test]
    async fn groups_expose_members_strategy_and_per_member_health() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "港-日-新",
                "1.1.1.1",
                443,
                &[
                    group(
                        Some("入口"),
                        Some("failover"),
                        &[
                            group_member(&fixture.a, 9001, 0),
                            group_member(&fixture.b, 9002, 1),
                        ],
                    ),
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.c, 9003, 0)],
                    ),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        let chain_id = chain["id"].as_str().unwrap().to_string();

        assert_eq!(chain["groups"].as_array().unwrap().len(), 2);
        assert_eq!(chain["groups"][0]["name"], "入口");
        assert_eq!(chain["groups"][0]["strategy"], "failover");
        assert_eq!(chain["groups"][0]["members"].as_array().unwrap().len(), 2);
        assert_eq!(chain["groups"][0]["members"][0]["server_name"], "hk-a");
        assert_eq!(chain["groups"][0]["members"][0]["listen_port"], 9001);
        assert_eq!(chain["groups"][0]["members"][0]["priority"], 0);
        assert_eq!(chain["groups"][0]["members"][1]["priority"], 1);
        assert_eq!(chain["groups"][1]["strategy"], "round_robin");
        assert_eq!(chain["groups"][1]["members"].as_array().unwrap().len(), 1);
        // 旧前端继续读 hops：每组取第一台成员。
        assert_eq!(chain["hops"].as_array().unwrap().len(), 2);
        assert_eq!(chain["hops"][0]["server_id"], fixture.a.as_str());

        // 两个成员分别上报：一个目标不可达、一个正常。
        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 2);
        let b_id = chains::forward_id(&chain_id, 0, &fixture.b, 2);
        let save = |server_id: String,
                    forward_id: String,
                    target_ok: bool,
                    target_error: Option<&'static str>| {
            let pool = fixture.state.db.pool.clone();
            async move {
                repo::forwards::save_status(
                    &pool,
                    &server_id,
                    &[repo::forwards::NewForwardStatus {
                        forward_id,
                        listening: true,
                        error: String::new(),
                        target_ok: Some(target_ok),
                        target_error: target_error.map(str::to_string),
                        targets: Vec::new(),
                        traffic_in: None,
                        traffic_out: None,
                        probe_attempts: None,
                        probe_failures: None,
                    }],
                )
                .await
                .unwrap();
            }
        };
        save(
            fixture.a.clone(),
            a_id.clone(),
            false,
            Some("name_mismatch"),
        )
        .await;
        save(fixture.b.clone(), b_id.clone(), true, None).await;

        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        let group = &body["items"][0]["groups"][0];
        assert_eq!(group["members"][0]["target_ok"], false);
        assert_eq!(group["members"][1]["target_ok"], true);
        assert_eq!(
            group["members"][0]["target_error"], "name_mismatch",
            "多成员组的成员行也要带出握手失败原因"
        );
        assert!(
            group["members"][1]["target_error"].is_null(),
            "成功的成员不能凭空多出原因"
        );
        assert_eq!(group["degraded"], false, "一次失败还不算降级");
        assert_eq!(body["items"][0]["degraded"], false);

        // 同一成员连续第二次失败：该组与整条链降级。
        save(fixture.a.clone(), a_id, false, Some("name_mismatch")).await;
        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(body["items"][0]["groups"][0]["degraded"], true);
        assert_eq!(body["items"][0]["degraded"], true);
    }

    /// 旧 hops 请求（以及只传 hops 的 PATCH）继续可用：每组自动转成一台成员。
    #[tokio::test]
    async fn legacy_hops_requests_become_single_member_groups() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "旧请求",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 9001), (fixture.b.as_str(), 9002)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        assert_eq!(chain["groups"].as_array().unwrap().len(), 2);
        for group in chain["groups"].as_array().unwrap() {
            assert_eq!(group["strategy"], "round_robin");
            assert!(group["name"].is_null());
            let members = group["members"].as_array().unwrap();
            assert_eq!(members.len(), 1, "旧 hops 必须转成每组一台");
            assert_eq!(members[0]["priority"], 0);
            assert_eq!(members[0]["weight"], 1);
        }
        assert_eq!(chain["hops"].as_array().unwrap().len(), 2);

        // PATCH 只传旧 hops：整体替换为每组一台。
        let chain_id = chain["id"].as_str().unwrap();
        let chain_uri = format!("/api/v1/chains/{chain_id}");
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &chain_uri,
            Some(json!({
                "hops": [
                    {"server_id": fixture.c, "listen_port": 9003},
                ]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["groups"].as_array().unwrap().len(), 1);
        assert_eq!(
            body["chain"]["groups"][0]["members"][0]["server_id"],
            fixture.c.as_str()
        );
    }

    /// 入口组对外端口只用于展示：API 带出该值，监听端口 / 下发字段不变。
    #[tokio::test]
    async fn entry_group_public_port_is_display_only() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let mut entry = group(None, None, &[group_member(&fixture.a, 9001, 0)]);
        entry["public_port"] = json!(40001);
        let mut middle = group(None, None, &[group_member(&fixture.b, 9002, 0)]);
        // 非入口组即使传了也不会落库，避免出现没有展示位置的脏值。
        middle["public_port"] = json!(40002);

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body("NAT 入口", "1.1.1.1", 443, &[entry, middle])),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        assert_eq!(chain["groups"][0]["public_port"], 40001);
        assert_eq!(chain["groups"][0]["listen_port"], 9001);
        assert_eq!(chain["groups"][0]["members"][0]["listen_port"], 9001);
        assert!(
            chain["groups"][1]["public_port"].is_null(),
            "非入口组的 public_port 必须被忽略：{chain}"
        );

        // 范围错误返回稳定的 400 code。
        let mut bad = group(None, None, &[group_member(&fixture.a, 9011, 0)]);
        bad["public_port"] = json!(70_000);
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body("坏端口", "1.1.1.1", 443, &[bad])),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "chain.public_port_invalid", "{body}");
    }

    /// 中间组省略端口：创建成功，端口由主控从 20000-29999 分配并写回。
    #[tokio::test]
    async fn intermediate_groups_get_ports_from_the_pool() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "只填首尾",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9001, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                    group(None, None, &[auto_port_member(&fixture.c, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        assert_eq!(chain["groups"][0]["listen_port"], 9001, "入口端口原样保留");
        for group in &chain["groups"].as_array().unwrap()[1..] {
            let port = group["listen_port"].as_i64().unwrap();
            assert!(
                (chains::PORT_POOL_START..=chains::PORT_POOL_END).contains(&port),
                "中间组端口 {port} 必须落在端口池内"
            );
            assert_eq!(
                group["members"][0]["listen_port"].as_i64(),
                Some(port),
                "成员端口与组级字段一致"
            );
        }
        // 两台不同的中间服务器都从池起点开始，各自拿到 20000。
        assert_eq!(chain["groups"][1]["listen_port"], 20000);
        assert_eq!(chain["groups"][2]["listen_port"], 20000);

        // 列表/编辑读取同样的值：前端下次打开仍能看到实际分配的端口。
        let chain_id = chain["id"].as_str().unwrap();
        let (status, listed) =
            request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {listed}");
        let item = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == chain_id)
            .unwrap();
        assert_eq!(item["groups"][1]["listen_port"], 20000);
        assert_eq!(item["groups"][2]["listen_port"], 20000);
    }

    /// 兼容简化契约：组级 `listen_port` + `server_ids`（不带 members）也能建链。
    #[tokio::test]
    async fn group_level_port_and_server_ids_shorthand_work() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "简写请求",
                "1.1.1.1",
                443,
                &[
                    json!({"server_ids": [fixture.a], "listen_port": 9101}),
                    json!({"server_ids": [fixture.b], "strategy": "failover"}),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        assert_eq!(chain["groups"][0]["listen_port"], 9101);
        assert_eq!(
            chain["groups"][0]["members"][0]["server_id"],
            fixture.a.as_str()
        );
        assert_eq!(chain["groups"][1]["strategy"], "failover");
        assert_eq!(chain["groups"][1]["listen_port"], 20000);
    }

    /// 入口组仍然必须显式给端口：不允许静默改成池里的某个值。
    #[tokio::test]
    async fn entry_group_without_a_port_is_rejected() {
        let fixture = setup().await;

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "入口缺端口",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[auto_port_member(&fixture.a, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.entry_port_required");
    }

    /// 同一台服务器上的两条链各自分配，不会撞同一个端口。
    #[tokio::test]
    async fn two_chains_on_the_same_server_get_distinct_ports() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let body = |name: &str, entry: &str, entry_port: i64| {
            groups_body(
                name,
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(entry, entry_port, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                ],
            )
        };

        let (status, first) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body("第一条", &fixture.a, 9201)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {first}");
        let (status, second) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body("第二条", &fixture.c, 9202)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {second}");

        let first_port = first["chain"]["groups"][1]["listen_port"].as_i64().unwrap();
        let second_port = second["chain"]["groups"][1]["listen_port"]
            .as_i64()
            .unwrap();
        assert_eq!(first_port, 20000);
        assert_eq!(second_port, 20001, "第二条链必须跳过已被占用的 20000");
    }

    /// 自动分配要跳过已有独立转发 / 节点占用的端口。
    #[tokio::test]
    async fn auto_allocation_skips_ports_used_by_forwards_and_nodes() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        add_node(&fixture.state, &fixture.b, 20000).await;
        repo::forwards::create(
            &fixture.state.db.pool,
            &fixture.b,
            repo::forwards::NewForward {
                name: "独立转发".into(),
                listen_port: 20001,
                target_host: "10.0.0.8".into(),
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

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "跳过占用",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9301, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(
            value["chain"]["groups"][1]["listen_port"], 20002,
            "20000 被节点占用、20001 被停用转发占用（停用也继续占端口）"
        );
    }

    /// 端口池耗尽：400 + 稳定错误码，绝不回退到随机端口或其它范围。
    #[tokio::test]
    async fn exhausted_port_pool_returns_400() {
        let fixture = setup().await;

        for port in chains::PORT_POOL_START..=chains::PORT_POOL_END {
            repo::forwards::create(
                &fixture.state.db.pool,
                &fixture.b,
                repo::forwards::NewForward {
                    name: format!("占位 {port}"),
                    listen_port: port,
                    target_host: "10.0.0.8".into(),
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
        }

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "池耗尽",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9401, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.port_pool_exhausted");
        assert_eq!(value["params"]["server_id"], fixture.b.as_str());
        assert_eq!(value["params"]["pool_start"], 20000);
        assert_eq!(value["params"]["pool_end"], 29999);
    }

    /// 旧格式（每组显式带端口的 members）行为不变。
    #[tokio::test]
    async fn explicit_group_ports_are_kept_verbatim() {
        let fixture = setup().await;

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "旧格式",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9501, 0)]),
                    group(None, None, &[group_member(&fixture.b, 9502, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["groups"][0]["listen_port"], 9501);
        assert_eq!(value["chain"]["groups"][1]["listen_port"], 9502);
    }

    /// 更新链：旧成员端口保持，新成员才分配；被删组随行删除自然释放。
    #[tokio::test]
    async fn update_keeps_existing_ports_and_allocates_only_for_new_groups() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "更新前",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9601, 0)]),
                    group(None, None, &[group_member(&fixture.b, 9602, 0)]),
                    group(None, None, &[group_member(&fixture.c, 9603, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 三组旧成员都省略端口 → 保留原值；新增的 d 组 → 分配 20000。
        let (status, updated) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({
                "groups": [
                    group(None, None, &[group_member(&fixture.a, 9601, 0)]),
                    group(None, None, &[auto_port_member(&fixture.b, 0)]),
                    group(None, None, &[auto_port_member(&fixture.c, 0)]),
                    group(None, None, &[auto_port_member(&fixture.d, 0)]),
                ]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {updated}");
        let groups = updated["chain"]["groups"].as_array().unwrap();
        assert_eq!(groups[1]["listen_port"], 9602, "旧组端口必须保留");
        assert_eq!(groups[2]["listen_port"], 9603, "旧组端口必须保留");
        assert_eq!(groups[3]["listen_port"], 20000, "新增组才分配");
    }

    /// 组校验：策略枚举、组内成员数 1–8、组内/跨组重复服务器、组数与端口冲突。
    #[tokio::test]
    async fn group_validation_rejects_bad_strategy_member_count_and_duplicates() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        // 非法策略：中文错误 + 稳定 code。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "坏策略",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("random"),
                    &[group_member(&fixture.a, 9001, 0)],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.strategy_invalid");
        assert!(
            value["error"].as_str().unwrap().contains("只支持"),
            "中文错误: {value}"
        );
        assert_eq!(value["params"]["allowed"][0], "round_robin");

        // 空组 / 9 个成员。
        for members in [
            vec![],
            (0..9)
                .map(|index| group_member(&format!("s{index}"), 9000 + index, 0))
                .collect::<Vec<_>>(),
        ] {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                uri,
                Some(groups_body(
                    "成员数非法",
                    "1.1.1.1",
                    443,
                    &[group(None, None, &members)],
                )),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
            assert_eq!(value["code"], "chain.group_member_count_invalid");
        }

        // 同一组内同一台服务器出现两次。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "组内重复",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    None,
                    &[
                        group_member(&fixture.a, 9001, 0),
                        group_member(&fixture.a, 9002, 1),
                    ],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.duplicate_group_member");

        // 同一台服务器出现在不同组。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "跨组重复",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9001, 0)]),
                    group(None, None, &[group_member(&fixture.a, 9002, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.duplicate_server");

        // 组数仍受 1–6 限制。
        let seven_groups = (0..7)
            .map(|index| group(None, None, &[group_member(&fixture.a, 9000 + index, 0)]))
            .collect::<Vec<_>>();
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body("七组", "1.1.1.1", 443, &seven_groups)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.hop_count_invalid");
    }

    /// 多成员组：上一跳的 DesiredForward 带下一组全部 targets，策略取下一组。
    #[tokio::test]
    async fn multi_member_group_targets_reach_desired_state() {
        let fixture = setup().await;

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "2×2",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("failover"),
                        &[
                            group_member(&fixture.a, 9001, 0),
                            group_member(&fixture.b, 9002, 0),
                        ],
                    ),
                    group(
                        None,
                        Some("lowest_latency"),
                        &[
                            group_member(&fixture.c, 9003, 0),
                            group_member(&fixture.d, 9004, 1),
                        ],
                    ),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            super::super::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert_eq!(rendered.forwards.len(), 1, "a 只收到自己这一条 forward");
        let forward = &rendered.forwards[0];
        assert_eq!(forward.id, chains::forward_id(&chain_id, 0, &fixture.a, 2));
        assert_eq!(forward.listen_port, 9001);
        assert_eq!(forward.strategy, ForwardStrategy::LowestLatency);
        assert_eq!(forward.targets.len(), 2, "下一组两台都给上去");
        assert_eq!(forward.targets[0].host, "10.0.0.3");
        assert_eq!(forward.targets[0].port, 9003);
        assert_eq!(forward.targets[0].server_id, fixture.c);
        assert_eq!(forward.targets[1].host, "10.0.0.4");
        assert_eq!(forward.targets[1].port, 9004);
        assert_eq!(forward.targets[1].server_id, fixture.d);

        // 出口组：没有 downstream，targets 为空，兼容字段指向链目标。
        let server_c = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.c)
            .await
            .unwrap();
        let rendered_c =
            super::super::desired::render(&fixture.state, &server_c, "https://panel.example.com")
                .await
                .unwrap();
        assert_eq!(rendered_c.forwards.len(), 1);
        assert!(rendered_c.forwards[0].targets.is_empty());
        assert_eq!(rendered_c.forwards[0].target_host, "1.1.1.1");
        assert_eq!(rendered_c.forwards[0].target_port, 443);
    }

    /// 链的引擎是链级字段：推导时逐跳透传，改引擎后重新推导即可切换。
    #[test]
    fn derived_forwards_carry_the_chain_engine() {
        let mut chain = test_chain("c-engine");
        chain.engine = "realm".into();
        let groups = vec![test_group(
            "c-engine",
            0,
            "round_robin",
            &[("srv-a", "10.0.0.1", 9001, 0)],
        )];

        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 1);
        assert_eq!(derived[0].1.engine, ForwardEngine::Realm);

        // 非法的历史值按 native 读：不能因为一个脏值让整条链下发失败。
        chain.engine = "wireguard".into();
        assert_eq!(
            derive_forwards(&chain, &groups).unwrap()[0].1.engine,
            ForwardEngine::Native
        );
    }

    /// 链级 UDP 开关：推导时透传到每一跳，与引擎一样是整条链共用的。
    #[test]
    fn derived_forwards_carry_the_chain_udp() {
        let mut chain = test_chain("c-udp");
        let groups = vec![
            test_group("c-udp", 0, "round_robin", &[("srv-a", "10.0.0.1", 9001, 0)]),
            test_group("c-udp", 1, "round_robin", &[("srv-b", "10.0.0.2", 9002, 0)]),
        ];

        // 缺省（历史数据）= 只开 TCP，行为与升级前一致。
        assert!(!chain.udp);
        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 2);
        assert!(derived.iter().all(|(_, forward)| !forward.udp));
        assert!(
            derived
                .iter()
                .all(|(_, forward)| forward.protocol == ForwardProtocol::Tcp),
            "缺省协议必须是 tcp"
        );

        // 开启后两跳都必须带 UDP：链级开关不允许只开一半。
        chain.protocol = "both".into();
        chain.udp = true;
        let derived = derive_forwards(&chain, &groups).unwrap();
        assert_eq!(derived.len(), 2);
        assert!(
            derived.iter().all(|(_, forward)| forward.udp),
            "链的 udp 镜像位必须透传到每一跳"
        );
        assert!(
            derived
                .iter()
                .all(|(_, forward)| forward.protocol == ForwardProtocol::Both),
            "链的 protocol 必须透传到每一跳"
        );
    }

    /// 主控出口：链的 engine 要同时出现在 API 响应与每台服务器的期望态里。
    #[tokio::test]
    async fn chain_engine_reaches_api_and_desired_state() {
        let fixture = setup().await;

        let mut body = groups_body(
            "realm 链",
            "1.1.1.1",
            443,
            &[group(
                None,
                Some("round_robin"),
                &[group_member(&fixture.a, 9101, 0)],
            )],
        );
        body["engine"] = json!("realm");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["engine"], "realm", "响应必须带出 engine");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["items"][0]["engine"], "realm");

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            super::super::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert_eq!(rendered.forwards.len(), 1);
        assert_eq!(
            rendered.forwards[0].engine,
            ForwardEngine::Realm,
            "链引擎必须透传到这一跳的 DesiredForward"
        );
        assert_eq!(
            rendered.forwards[0].id,
            chains::forward_id(&chain_id, 0, &fixture.a, 1)
        );

        // 切回 native：响应、期望态同步变化。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({"engine": "native"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["engine"], "native");
        let rendered =
            super::super::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert_eq!(rendered.forwards[0].engine, ForwardEngine::Native);

        // 不传 engine 的历史请求仍落 native。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "默认引擎",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, 9102, 0)],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["engine"], "native");

        // 非法引擎：400 + 稳定错误码，链不落库。
        let mut bad = groups_body(
            "非法引擎",
            "1.1.1.1",
            443,
            &[group(
                None,
                Some("round_robin"),
                &[group_member(&fixture.c, 9103, 0)],
            )],
        );
        bad["engine"] = json!("wireguard");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(bad),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.engine_invalid");
        let (_, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(
            value["items"].as_array().unwrap().len(),
            2,
            "非法引擎的链不能落库"
        );
    }

    /// 链的 UDP 开关：API 响应、列表、每台服务器的期望态三处一致，PATCH 能关掉。
    #[tokio::test]
    async fn chain_udp_reaches_api_and_every_hop() {
        let fixture = setup().await;
        let mut body = groups_body(
            "udp 链",
            "1.1.1.1",
            443,
            &[
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 9101, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, 9102, 0)],
                ),
            ],
        );
        body["udp"] = json!(true);
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["udp"], true, "响应必须带出 udp");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 列表视图（chain_json 手写字段，最容易漏）。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["items"][0]["udp"], true, "列表必须带出 udp");

        // 两跳的期望态都要带 udp=true，端口各自是自己的 listen_port。
        for (server_id, listen_port) in [(&fixture.a, 9101), (&fixture.b, 9102)] {
            let server = repo::servers::find_by_id(&fixture.state.db.pool, server_id)
                .await
                .unwrap();
            let rendered =
                super::super::desired::render(&fixture.state, &server, "https://panel.example.com")
                    .await
                    .unwrap();
            let hop = rendered
                .forwards
                .iter()
                .find(|forward| forward.id.starts_with(&format!("chain-{chain_id}-")))
                .expect("每一跳都要出现在自己的期望态里");
            assert!(hop.udp, "链的 udp 必须透传到这一跳");
            assert_eq!(hop.listen_port, listen_port);
        }

        // PATCH 关掉：false 不能被 COALESCE 当成「不改」。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({"udp": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["udp"], false);

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            super::super::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            !rendered.forwards[0].udp,
            "关掉之后期望态必须同步回到只开 TCP"
        );

        // 不传 udp 的历史请求仍落 false。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "默认 udp",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.c, 9103, 0)],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["udp"], false);
    }

    /// 链的协议模式：透传到每一跳；仅 UDP / 非法值 / realm / TLS 的冲突全部在保存时拒绝。
    #[tokio::test]
    async fn chain_protocol_reaches_every_hop_and_rejects_bad_combinations() {
        use pierwave_proto::ForwardProtocol;

        let fixture = setup().await;
        // 仅 UDP 需要每一跳的 Agent 协议 >= 16；本用例先用新 Agent。
        for server_id in [&fixture.a, &fixture.b] {
            repo::servers::update_health(
                &fixture.state.db.pool,
                server_id,
                "0.9.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: Some(16),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let two_groups = |base: i64| {
            vec![
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, base, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, base + 1, 0)],
                ),
            ]
        };

        let mut body = groups_body("仅 UDP 链", "1.1.1.1", 443, &two_groups(9201));
        body["protocol"] = json!("udp");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["protocol"], "udp");
        assert_eq!(value["chain"]["udp"], false, "仅 UDP 不能误标旧镜像位");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        for (server_id, listen_port) in [(&fixture.a, 9201), (&fixture.b, 9202)] {
            let server = repo::servers::find_by_id(&fixture.state.db.pool, server_id)
                .await
                .unwrap();
            let rendered =
                super::super::desired::render(&fixture.state, &server, "https://panel.example.com")
                    .await
                    .unwrap();
            let hop = rendered
                .forwards
                .iter()
                .find(|forward| forward.id.starts_with(&format!("chain-{chain_id}-")))
                .expect("每一跳都要出现在自己的期望态里");
            assert_eq!(hop.protocol, ForwardProtocol::Udp, "协议必须透传到每一跳");
            assert!(!hop.udp, "旧镜像位不能把仅 UDP 写成双开");
            assert_eq!(hop.listen_port, listen_port);
        }

        // 非法协议。
        let mut bad = groups_body("坏协议", "1.1.1.1", 443, &two_groups(9301));
        bad["protocol"] = json!("sctp");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(bad),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.protocol_invalid");

        // realm 固定双开：没有 TLS 时给 realm 的专属错误。
        let mut realm_udp = groups_body("realm 仅 UDP", "1.1.1.1", 443, &two_groups(9401));
        realm_udp["engine"] = json!("realm");
        realm_udp["protocol"] = json!("udp");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(realm_udp),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.protocol_udp_requires_native");

        // 加密链只走 TCP：仅 UDP + tls 给专属错误。
        let mut tls_udp = groups_body("TLS 仅 UDP", "1.1.1.1", 443, &two_groups(9501));
        tls_udp["engine"] = json!("realm");
        tls_udp["protocol"] = json!("udp");
        tls_udp["transport"] = json!("tls");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(tls_udp),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.protocol_udp_with_tls");

        // both 含 UDP：走既有的「加密链不支持 UDP」错误。
        let mut tls_both = groups_body("TLS both", "1.1.1.1", 443, &two_groups(9601));
        tls_both["engine"] = json!("realm");
        tls_both["protocol"] = json!("both");
        tls_both["transport"] = json!("tls");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(tls_both),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.tls_udp_unsupported");

        // 旧客户端只发 udp=true 仍映射成 both。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({"udp": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["protocol"], "both");
    }

    /// 仅 UDP 链的 Agent 能力门禁：未知 / 15 拒绝保存（任意一跳），both / tcp
    /// 不受影响，16 起放行；历史 udp-only 链在旧 Agent 下 blocked 且整链不下发。
    #[tokio::test]
    async fn udp_only_chain_requires_every_member_on_protocol_16() {
        let fixture = setup().await;

        async fn set_version(state: &AppState, server_id: &str, version: Option<i64>) {
            repo::servers::update_health(
                &state.db.pool,
                server_id,
                "0.9.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: version,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }

        let two_groups = |base: i64| {
            vec![
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, base, 0)],
                ),
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.b, base + 1, 0)],
                ),
            ]
        };
        let mut udp = groups_body("仅 UDP 链", "1.1.1.1", 443, &two_groups(9701));
        udp["protocol"] = json!("udp");

        // 未知（NULL）与 15：拒绝，params 里要有服务器名与 required。
        for version in [None, Some(15)] {
            for server_id in [&fixture.a, &fixture.b] {
                set_version(&fixture.state, server_id, version).await;
            }
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(udp.clone()),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "version={version:?} unexpected: {value}"
            );
            assert_eq!(value["code"], "chain.protocol_requires_agent_upgrade");
            assert_eq!(value["params"]["required"], 16);
            assert!(
                value["params"]["server"].as_str().unwrap().contains("hk-a"),
                "{value}"
            );
            assert!(
                value["params"]["server"].as_str().unwrap().contains("jp-b"),
                "{value}"
            );
        }

        // 只有一跳是新 Agent：仍然拒绝整条链。
        set_version(&fixture.state, &fixture.a, Some(16)).await;
        set_version(&fixture.state, &fixture.b, Some(15)).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(udp.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.protocol_requires_agent_upgrade");

        // both / tcp 旧 Agent 能正确理解：照常保存。
        for (index, protocol) in ["both", "tcp"].into_iter().enumerate() {
            set_version(&fixture.state, &fixture.a, Some(15)).await;
            set_version(&fixture.state, &fixture.b, None).await;
            let mut body = groups_body(
                protocol,
                "1.1.1.1",
                443,
                &two_groups(9721 + index as i64 * 100),
            );
            body["protocol"] = json!(protocol);
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{protocol} unexpected: {value}");
        }

        // 每跳都 >= 16：放行。
        for server_id in [&fixture.a, &fixture.b] {
            set_version(&fixture.state, server_id, Some(16)).await;
        }
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(udp),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 已保存的 udp-only 链遇到旧 Agent：列表 blocked、渲染整链跳过。
        set_version(&fixture.state, &fixture.b, Some(15)).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == chain_id.as_str())
            .expect("链仍在列表里");
        assert_eq!(
            item["blocked_code"],
            "chain.protocol_requires_agent_upgrade"
        );
        assert!(
            item["blocked_reason"]
                .as_str()
                .unwrap()
                .contains("Agent 版本过旧"),
            "{item}"
        );

        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            super::super::desired::render(&fixture.state, &server, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            !rendered
                .forwards
                .iter()
                .any(|forward| forward.id.starts_with(&format!("chain-{chain_id}-"))),
            "旧 Agent 的 udp-only 链不能下发：{:?}",
            rendered.forwards
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("Agent 版本过旧")),
            "{:?}",
            rendered.warnings
        );

        // PATCH 把 tcp 链改成 udp：同样在保存路径拦住。
        let mut body = groups_body("改 udp", "1.1.1.1", 443, &two_groups(9741));
        body["protocol"] = json!("tcp");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let tcp_chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{tcp_chain_id}"),
            Some(json!({"protocol": "udp"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.protocol_requires_agent_upgrade");
    }

    /// 组内成员（显式权重）：加权用例用。
    fn group_member_weight(server_id: &str, listen_port: i64, priority: i64, weight: i64) -> Value {
        json!({
            "server_id": server_id,
            "listen_port": listen_port,
            "priority": priority,
            "weight": weight,
        })
    }

    /// 加权 / 最少连接：保存门禁、列表 blocked、下发跳过，且**绝不**降级成轮询。
    #[tokio::test]
    async fn weighted_and_least_conn_require_v27_agents_and_history_blocks() {
        let fixture = setup().await;

        async fn set_version(state: &AppState, server_id: &str, version: Option<i64>) {
            repo::servers::update_health(
                &state.db.pool,
                server_id,
                "0.12.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: version,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }

        for server_id in [&fixture.a, &fixture.b, &fixture.c, &fixture.d] {
            set_version(&fixture.state, server_id, Some(27)).await;
        }

        let weighted_groups = |base: i64| {
            vec![
                group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, base, 0)],
                ),
                group(
                    None,
                    Some("weighted"),
                    &[
                        group_member_weight(&fixture.b, base + 1, 0, 1),
                        group_member_weight(&fixture.c, base + 2, 1, 5),
                    ],
                ),
            ]
        };

        // 新 Agent：保存成功，响应回显策略与逐个成员的权重。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "加权链",
                "1.1.1.1",
                443,
                &weighted_groups(9801),
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(value["chain"]["groups"][1]["strategy"], "weighted");
        assert_eq!(value["chain"]["groups"][1]["members"][0]["weight"], 1);
        assert_eq!(value["chain"]["groups"][1]["members"][1]["weight"], 5);

        // 主控下发的成员必须带 weight，且入口跳的策略取下一组。
        let entry_server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered = super::super::desired::render(
            &fixture.state,
            &entry_server,
            "https://panel.example.com",
        )
        .await
        .unwrap();
        let entry = rendered
            .forwards
            .iter()
            .find(|forward| forward.id == format!("chain-{chain_id}-0"))
            .expect("入口跳必须下发");
        assert_eq!(entry.strategy, ForwardStrategy::Weighted);
        assert_eq!(
            entry
                .targets
                .iter()
                .map(|target| target.weight)
                .collect::<Vec<_>>(),
            vec![1, 5],
            "加权成员必须把 weight 下发到 Agent"
        );

        // 成员 Agent 降级到 26：历史链列表 blocked、下发整链跳过。
        set_version(&fixture.state, &fixture.c, Some(26)).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == chain_id.as_str())
            .expect("链仍在列表里");
        assert_eq!(
            item["blocked_code"], "chain.strategy_requires_agent_upgrade",
            "{item}"
        );
        assert!(
            item["blocked_reason"]
                .as_str()
                .unwrap()
                .contains("Agent 协议版本"),
            "{item}"
        );
        assert_eq!(
            item["groups"][1]["strategy"], "weighted",
            "blocked 不等于降级：列表里的策略必须仍是 weighted"
        );

        let rendered = super::super::desired::render(
            &fixture.state,
            &entry_server,
            "https://panel.example.com",
        )
        .await
        .unwrap();
        assert!(
            !rendered
                .forwards
                .iter()
                .any(|forward| forward.id.starts_with(&format!("chain-{chain_id}-"))),
            "旧 Agent 的加权链不能下发：{:?}",
            rendered.forwards
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("加权")),
            "{:?}",
            rendered.warnings
        );

        // 旧 Agent 保存加权 / 最少连接：400，绝不静默降级。
        for strategy in ["weighted", "least_conn"] {
            let body = groups_body(
                "旧 Agent 策略",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.a, 9811, 0)],
                    ),
                    group(
                        None,
                        Some(strategy),
                        &[
                            group_member(&fixture.b, 9812, 0),
                            group_member(&fixture.c, 9813, 1),
                        ],
                    ),
                ],
            );
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "{strategy} unexpected: {value}"
            );
            assert_eq!(value["code"], "chain.strategy_requires_agent_upgrade");
            assert_eq!(value["params"]["required"], 27);
            assert!(
                value["params"]["server"].as_str().unwrap().contains("sg-c"),
                "{value}"
            );
        }

        // PATCH 把已有组替换成加权：同样在保存路径拦住。
        set_version(&fixture.state, &fixture.c, Some(27)).await;
        let mut tcp_groups = weighted_groups(9821);
        tcp_groups[1] = group(
            None,
            Some("round_robin"),
            &[
                group_member_weight(&fixture.b, 9822, 0, 1),
                group_member_weight(&fixture.c, 9823, 1, 1),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body("可 PATCH 链", "1.1.1.1", 443, &tcp_groups)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let patch_chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        set_version(&fixture.state, &fixture.c, Some(26)).await;
        let mut patched = weighted_groups(9831);
        patched[1] = group(
            None,
            Some("weighted"),
            &[
                group_member_weight(&fixture.b, 9832, 0, 2),
                group_member_weight(&fixture.c, 9833, 1, 3),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{patch_chain_id}"),
            Some(json!({ "groups": patched })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "chain.strategy_requires_agent_upgrade");
    }

    /// 权重范围 1–100；least_conn 对多成员组有效，单成员组也允许（只是没有可选性）。
    #[tokio::test]
    async fn member_weight_is_validated_and_least_conn_saves_for_new_agents() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b, &fixture.c] {
            repo::servers::update_health(
                &fixture.state.db.pool,
                server_id,
                "0.12.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: Some(27),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }

        for weight in [0, -1, 101] {
            let body = groups_body(
                "非法权重",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.a, 9841, 0)],
                    ),
                    group(
                        None,
                        Some("weighted"),
                        &[
                            group_member_weight(&fixture.b, 9842, 0, weight),
                            group_member_weight(&fixture.c, 9843, 1, 1),
                        ],
                    ),
                ],
            );
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "weight={weight}: {value}");
            assert_eq!(value["code"], "chain.weight_invalid");
        }

        // 单成员组选 least_conn：保存直接通过（策略值仍会下发，但 Agent 只看到 1 个目标）。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "单成员 least_conn",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.a, 9851, 0)],
                    ),
                    group(
                        None,
                        Some("least_conn"),
                        &[group_member_weight(&fixture.b, 9852, 0, 100)],
                    ),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(
            value["chain"]["groups"][1]["members"][0]["weight"], 100,
            "边界值 100 必须合法"
        );

        // 单成员组 + 旧 Agent：没有选路空间，保存直接通过；推导归一成默认策略。
        repo::servers::update_health(
            &fixture.state.db.pool,
            &fixture.b,
            "0.12.0",
            &repo::servers::HealthSnapshot {
                protocol_version: Some(26),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "单成员 weighted + 旧 Agent",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.a, 9871, 0)],
                    ),
                    group(
                        None,
                        Some("weighted"),
                        &[group_member_weight(&fixture.b, 9872, 0, 5)],
                    ),
                ],
            )),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "单成员组没有选路空间，不应要求升级：{value}"
        );
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let entry_server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered = super::super::desired::render(
            &fixture.state,
            &entry_server,
            "https://panel.example.com",
        )
        .await
        .unwrap();
        let entry = rendered
            .forwards
            .iter()
            .find(|forward| forward.id == format!("chain-{chain_id}-0"))
            .expect("入口跳必须下发");
        assert_eq!(
            entry.strategy,
            ForwardStrategy::RoundRobin,
            "单成员组的 weighted 归一成默认策略，旧 Agent 也能解析"
        );
    }

    /// 旧客户端 / 历史链不带 weight：落库与下发都必须是列默认值 1。
    #[tokio::test]
    async fn legacy_chain_without_weights_defaults_to_one() {
        let fixture = setup().await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "旧客户端链",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[group_member(&fixture.a, 9861, 0)],
                    ),
                    group(
                        None,
                        Some("round_robin"),
                        &[
                            group_member(&fixture.b, 9862, 0),
                            group_member(&fixture.c, 9863, 1),
                        ],
                    ),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        for member in value["chain"]["groups"][1]["members"].as_array().unwrap() {
            assert_eq!(member["weight"], 1, "缺省权重必须是 1：{member}");
        }

        let entry_server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered = super::super::desired::render(
            &fixture.state,
            &entry_server,
            "https://panel.example.com",
        )
        .await
        .unwrap();
        let entry = rendered
            .forwards
            .iter()
            .find(|forward| forward.id == format!("chain-{chain_id}-0"))
            .expect("入口跳必须下发");
        assert_eq!(
            entry
                .targets
                .iter()
                .map(|target| target.weight)
                .collect::<Vec<_>>(),
            vec![1, 1],
            "旧链的成员权重下发时也必须缺省 1"
        );
    }

    #[tokio::test]
    async fn chains_require_admin() {
        let fixture = setup().await;
        let user = repo::users::create(
            &fixture.state.db.pool,
            repo::users::NewUser {
                username: "bob".into(),
                password: "pw".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (token, _) = repo::sessions::create(&fixture.state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, _) = request(
            &fixture.app,
            Some(&cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = request(
            &fixture.app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(chain_body(
                "无权限",
                "1.1.1.1",
                443,
                &[(fixture.a.as_str(), 9001)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    // ---------------------------------------------------------------- P15.3 跳间 TLS

    const TLS_TEST_CERT: &str = include_str!("../../../domain/tests/fixtures/test-cert.pem");
    const TLS_TEST_KEY: &str = include_str!("../../../domain/tests/fixtures/test-key.pem");
    const TLS_EXPIRED_CERT: &str =
        include_str!("../../../domain/tests/fixtures/test-expired-cert.pem");
    const TLS_EXPIRED_KEY: &str =
        include_str!("../../../domain/tests/fixtures/test-expired-key.pem");
    /// fixture 证书的 `not_after`（2036-11-02）。
    const TLS_NOT_AFTER: i64 = 2_109_208_713;

    async fn add_certificate(state: &AppState, name: &str, not_after: i64) -> Certificate {
        repo::certificates::create(
            &state.db.pool,
            repo::certificates::NewCertificate {
                name: name.into(),
                domains: vec!["example.com".into(), "www.example.com".into()],
                cert_pem: TLS_TEST_CERT.into(),
                key_pem: TLS_TEST_KEY.into(),
                not_before: 1_793_341_113,
                not_after,
            },
        )
        .await
        .unwrap()
    }

    async fn add_expired_certificate(state: &AppState, name: &str) -> Certificate {
        repo::certificates::create(
            &state.db.pool,
            repo::certificates::NewCertificate {
                name: name.into(),
                domains: vec!["expired.example.com".into()],
                cert_pem: TLS_EXPIRED_CERT.into(),
                key_pem: TLS_EXPIRED_KEY.into(),
                not_before: 1_577_836_800,
                not_after: 1_609_459_200,
            },
        )
        .await
        .unwrap()
    }

    /// 同时写 nftables 能力与协议版本：一次心跳就是一个快照，
    /// 分开写会让后一次把前一次的可选字段覆盖成 NULL。
    async fn set_nftables_health(
        state: &AppState,
        server_id: &str,
        available: Option<bool>,
        version: Option<i64>,
    ) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "0.13.4",
            &repo::servers::HealthSnapshot {
                nftables_available: available,
                protocol_version: version,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn set_transport_capability(state: &AppState, server_id: &str, value: Option<bool>) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "0.7.5",
            &repo::servers::HealthSnapshot {
                realm_transport: value,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn set_tunnel_capability(state: &AppState, server_id: &str, value: Option<bool>) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "0.8.3",
            &repo::servers::HealthSnapshot {
                tunnel_available: value,
                // 隧道能力只可能来自新版 Agent；多跳（3+）还要求 >= 24，
                // 这里默认按当前线协议版本上报，旧 Agent 用例再显式调低。
                protocol_version: Some(i64::from(pierwave_proto::PROTOCOL_VERSION)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    fn tls_groups_body(
        name: &str,
        target_host: &str,
        target_port: i64,
        groups: &[Value],
        udp: bool,
    ) -> Value {
        let mut body = groups_body(name, target_host, target_port, groups);
        body["engine"] = json!("realm");
        body["transport"] = json!("tls");
        body["udp"] = json!(udp);
        body
    }

    fn group_with_cert(cert_id: Option<&str>, members: &[Value]) -> Value {
        let mut group = group(None, Some("round_robin"), members);
        if let Some(cert_id) = cert_id {
            group["cert_id"] = json!(cert_id);
        }
        group
    }

    /// 2 组加密链：入口只有 remote_transport，出口只有 listen_transport；
    /// 证书文件只发给「本机是成员」的组，入口服务器不需要证书。
    #[tokio::test]
    async fn tls_chain_reaches_desired_state_with_cert_files_only_for_members() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b, &fixture.c] {
            set_transport_capability(&fixture.state, server_id, Some(true)).await;
        }
        let cert = add_certificate(&fixture.state, "hop1", TLS_NOT_AFTER).await;

        let body = tls_groups_body(
            "加密链",
            "1.1.1.1",
            443,
            &[
                group_with_cert(None, &[group_member(&fixture.a, 9001, 0)]),
                group_with_cert(
                    Some(&cert.id),
                    &[
                        group_member(&fixture.b, 9002, 0),
                        group_member(&fixture.c, 9003, 0),
                    ],
                ),
            ],
            false,
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["chain"]["transport"], "tls");
        assert_eq!(value["chain"]["groups"][0]["cert_id"], Value::Null);
        assert_eq!(
            value["chain"]["groups"][1]["cert_id"],
            json!(&cert.id),
            "组证书必须原样返回，前端靠它展示/轮换"
        );
        assert!(
            value["chain"].get("blocked_reason").is_none(),
            "能力与证书都满足时不应有 blocked_reason：{value}"
        );

        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let server_b = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();
        let server_c = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.c)
            .await
            .unwrap();
        let server_d = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.d)
            .await
            .unwrap();
        let base = "https://panel.example.com";

        let rendered_a = crate::routes::desired::render(&fixture.state, &server_a, base)
            .await
            .unwrap();
        let entry = rendered_a
            .forwards
            .iter()
            .find(|forward| forward.listen_port == 9001)
            .expect("入口跳必须在期望态里");
        assert_eq!(entry.id, format!("chain-{chain_id}-0"));
        assert_eq!(entry.listen_transport, None, "入口监听保持明文");
        assert_eq!(
            entry.remote_transport.as_deref(),
            Some("tls;sni=example.com"),
            "上一跳用下一组证书的首个具体域名做 SNI"
        );
        assert!(entry.disable_udp, "加密链所有端点都必须关 UDP");
        assert!(
            rendered_a.files.is_empty(),
            "入口服务器不需要下一跳的证书文件"
        );

        let rendered_b = crate::routes::desired::render(&fixture.state, &server_b, base)
            .await
            .unwrap();
        let middle = rendered_b
            .forwards
            .iter()
            .find(|forward| forward.listen_port == 9002)
            .expect("出口跳必须在期望态里");
        assert_eq!(
            middle.listen_transport.as_deref(),
            Some(
                format!(
                    "tls;cert={};key={}",
                    pierwave_domain::certificate::cert_file_path(&cert.id),
                    pierwave_domain::certificate::key_file_path(&cert.id)
                )
                .as_str()
            )
        );
        assert_eq!(middle.remote_transport, None, "落地到目标是明文");
        assert!(middle.disable_udp);
        assert_eq!(rendered_b.files.len(), 2, "证书 + 私钥各一份");
        let pem = rendered_b
            .files
            .iter()
            .find(|file| file.path.ends_with(".pem"))
            .expect("必须下发证书");
        let key = rendered_b
            .files
            .iter()
            .find(|file| file.path.ends_with(".key"))
            .expect("必须下发私钥");
        assert_eq!(pem.content, TLS_TEST_CERT);
        assert_eq!(pem.mode, 0o644);
        assert_eq!(key.content, TLS_TEST_KEY);
        assert_eq!(key.mode, 0o600, "私钥必须 0600");

        // 同组第二台成员也要拿到同一张证书，才能被同一个 SNI 校验通过。
        let rendered_c = crate::routes::desired::render(&fixture.state, &server_c, base)
            .await
            .unwrap();
        assert!(
            rendered_c
                .forwards
                .iter()
                .any(|forward| forward.listen_port == 9003),
            "组内每台成员各有一条 forward"
        );
        assert_eq!(rendered_c.files.len(), 2);

        // 与链无关的服务器：既没有这条链的 forward，也没有它的证书。
        let rendered_d = crate::routes::desired::render(&fixture.state, &server_d, base)
            .await
            .unwrap();
        assert!(rendered_d.forwards.is_empty());
        assert!(rendered_d.files.is_empty());
    }

    /// 保存时的所有非法组合都必须 400 + 稳定 code，不能「先存下再说」。
    #[tokio::test]
    async fn tls_chain_validation_rejects_invalid_combinations() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_transport_capability(&fixture.state, server_id, Some(true)).await;
        }
        let cert = add_certificate(&fixture.state, "hop1", TLS_NOT_AFTER).await;
        let expired = add_expired_certificate(&fixture.state, "expired").await;

        let two_groups =
            |transport: &str, engine: &str, udp: bool, cert_id: Option<&str>| -> Value {
                let mut body = groups_body(
                    "非法组合",
                    "1.1.1.1",
                    443,
                    &[
                        group_with_cert(None, &[group_member(&fixture.a, 9001, 0)]),
                        group_with_cert(cert_id, &[group_member(&fixture.b, 9002, 0)]),
                    ],
                );
                body["engine"] = json!(engine);
                body["transport"] = json!(transport);
                body["udp"] = json!(udp);
                body
            };

        let cases: Vec<(Value, &str)> = vec![
            (
                two_groups("tls", "native", false, Some(&cert.id)),
                "chain.tls_requires_realm",
            ),
            (
                // 1 组链没有「跳间」。
                tls_groups_body(
                    "单跳",
                    "1.1.1.1",
                    443,
                    &[group_with_cert(None, &[group_member(&fixture.a, 9001, 0)])],
                    false,
                ),
                "chain.tls_requires_two_hops",
            ),
            (
                two_groups("tls", "realm", true, Some(&cert.id)),
                "chain.tls_udp_unsupported",
            ),
            (
                two_groups("tls", "realm", false, None),
                "chain.tls_group_cert_required",
            ),
            (
                // 入口组（第一组）不允许证书。
                {
                    let mut body = two_groups("tls", "realm", false, Some(&cert.id));
                    body["groups"][0]["cert_id"] = json!(&cert.id);
                    body
                },
                "chain.tls_group_cert_forbidden",
            ),
            (
                two_groups("tls", "realm", false, Some(&expired.id)),
                "chain.tls_cert_expired",
            ),
            (
                two_groups("tls", "realm", false, Some("no-such-cert")),
                "chain.tls_cert_not_found",
            ),
        ];

        for (body, expected) in cases {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "expected {expected}: {value}"
            );
            assert_eq!(value["code"], expected, "unexpected: {value}");
            assert!(
                value["error"]
                    .as_str()
                    .is_some_and(|error| !error.is_empty()),
                "必须有中文兜底文案：{value}"
            );
        }
    }

    /// 能力门禁：链上任意成员未知/不支持 → 整链不进 forwards + warnings，
    /// 链视图给出 blocked_reason；绝不因为「先跑通」而降级明文。
    #[tokio::test]
    async fn tls_chain_is_skipped_whole_when_a_member_lacks_transport() {
        let fixture = setup().await;
        let cert = add_certificate(&fixture.state, "hop1", TLS_NOT_AFTER).await;

        // 直接走仓储建链：保存路径不因「能力未知」拒绝（服务器可能离线），
        // 下发路径必须整链跳过。
        let chain = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "能力不足".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "tls".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.a.clone(),
                            listen_port: 9001,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: Some(cert.id.clone()),
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.b.clone(),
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

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| !forward.id.starts_with(&format!("chain-{}", chain.chain.id))),
            "整条链都不能下发：{:?}",
            rendered.forwards
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("未下发") && warning.contains("transport")),
            "warnings 必须说明原因：{:?}",
            rendered.warnings
        );

        // 只把一台成员标记为支持还不够：入口也要支持 transport。
        set_transport_capability(&fixture.state, &fixture.b, Some(true)).await;
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered
            .warnings
            .iter()
            .any(|warning| warning.contains("未下发")));

        // 两台都明确支持后才下发。
        set_transport_capability(&fixture.state, &fixture.a, Some(true)).await;
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered
            .forwards
            .iter()
            .any(|forward| forward.listen_port == 9001));
        assert!(rendered.warnings.is_empty(), "{:?}", rendered.warnings);
    }

    /// 保存后证书过期：下次 apply 整链跳过（连同证书文件），链视图给出 blocked_reason。
    #[tokio::test]
    async fn expired_certificate_blocks_the_whole_chain_at_render_time() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_transport_capability(&fixture.state, server_id, Some(true)).await;
        }
        let expired = add_expired_certificate(&fixture.state, "expired").await;

        let chain = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "过期证书".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "tls".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.a.clone(),
                            listen_port: 9001,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: Some(expired.id.clone()),
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.b.clone(),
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

        let server_b = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_b, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered.forwards.is_empty(),
            "整链不下发：{:?}",
            rendered.forwards
        );
        assert!(
            rendered.files.is_empty(),
            "失效链的证书文件也不能下发：{:?}",
            rendered.files
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("已过期")),
            "{:?}",
            rendered.warnings
        );

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let chain_view = &value["items"][0];
        assert_eq!(chain_view["blocked_code"], "chain.tls_cert_expired");
        assert!(
            chain_view["blocked_reason"]
                .as_str()
                .is_some_and(|reason| reason.contains("已过期")),
            "{chain_view}"
        );

        // 证书坏了也不能把用户锁死：改名 / 停用必须仍然可用。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{}", chain.chain.id),
            Some(json!({ "enabled": false, "name": "已停用" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(value["chain"]["enabled"], false);
        assert_eq!(value["chain"]["name"], "已停用");
    }

    /// 下发路径的前置校验：脏数据/手工改库留下「native+tls」「单组 tls」
    /// 「tls+udp」时整链跳过，不能退化成明文端点。
    #[test]
    fn plan_refuses_unsafe_tls_shapes_at_render_time() {
        let certs: HashMap<&str, &Certificate> = HashMap::new();
        let chain = Chain {
            transport: "tls".into(),
            engine: "realm".into(),
            protocol: "tcp".into(),
            udp: false,
            ..test_chain("c-tls-dirty")
        };
        let single = vec![test_group(
            "c-tls-dirty",
            0,
            "round_robin",
            &[("srv-a", "10.0.0.1", 9001, 0)],
        )];
        assert_eq!(
            plan_from_certificates(&chain, &single, &certs, 0)
                .unwrap_err()
                .code,
            "chain.tls_requires_two_hops"
        );

        let two = vec![
            test_group(
                "c-tls-dirty",
                0,
                "round_robin",
                &[("srv-a", "10.0.0.1", 9001, 0)],
            ),
            test_group(
                "c-tls-dirty",
                1,
                "round_robin",
                &[("srv-b", "10.0.0.2", 9002, 0)],
            ),
        ];
        assert_eq!(
            plan_from_certificates(
                &Chain {
                    engine: "native".into(),
                    ..chain.clone()
                },
                &two,
                &certs,
                0,
            )
            .unwrap_err()
            .code,
            "chain.tls_requires_realm"
        );
        assert_eq!(
            plan_from_certificates(
                &Chain {
                    protocol: "both".into(),
                    udp: true,
                    ..chain.clone()
                },
                &two,
                &certs,
                0,
            )
            .unwrap_err()
            .code,
            "chain.tls_udp_unsupported"
        );
    }

    /// 链里逐跳叠加 transport 的映射：入口只出、中间进出、落地只进。
    #[test]
    fn derive_forwards_applies_transports_per_group() {
        let chain = Chain {
            transport: "tls".into(),
            engine: "realm".into(),
            ..test_chain("c-tls")
        };
        let groups = vec![
            test_group("c-tls", 0, "round_robin", &[("srv-a", "10.0.0.1", 9001, 0)]),
            test_group("c-tls", 1, "round_robin", &[("srv-b", "10.0.0.2", 9002, 0)]),
            test_group("c-tls", 2, "round_robin", &[("srv-c", "10.0.0.3", 9003, 0)]),
        ];
        let transports = vec![
            hop_transport::HopTransport {
                listen: None,
                remote: Some("tls;sni=hop1.example.com".into()),
                disable_udp: true,
            },
            hop_transport::HopTransport {
                listen: Some("tls;cert=/c1.pem;key=/c1.key".into()),
                remote: Some("tls;sni=hop2.example.com".into()),
                disable_udp: true,
            },
            hop_transport::HopTransport {
                listen: Some("tls;cert=/c2.pem;key=/c2.key".into()),
                remote: None,
                disable_udp: true,
            },
        ];
        let derived = derive_forwards_with_transports(&chain, &groups, &transports).unwrap();
        let by_port = |port: i64| {
            derived
                .iter()
                .find(|(_, forward)| forward.listen_port == port)
                .map(|(_, forward)| forward)
                .expect("每个成员一条 forward")
        };

        let entry = by_port(9001);
        assert_eq!(entry.listen_transport, None);
        assert_eq!(
            entry.remote_transport.as_deref(),
            Some("tls;sni=hop1.example.com")
        );
        assert!(entry.disable_udp);

        let middle = by_port(9002);
        assert_eq!(
            middle.listen_transport.as_deref(),
            Some("tls;cert=/c1.pem;key=/c1.key")
        );
        assert_eq!(
            middle.remote_transport.as_deref(),
            Some("tls;sni=hop2.example.com")
        );

        let exit = by_port(9003);
        assert_eq!(
            exit.listen_transport.as_deref(),
            Some("tls;cert=/c2.pem;key=/c2.key")
        );
        assert_eq!(exit.remote_transport, None);
        assert!(derived.iter().all(|(_, forward)| forward.disable_udp));

        // 明文链：传空 transport 列表，推导结果逐字段保持旧行为。
        let plain_chain = test_chain("c-plain");
        let plain = derive_forwards_with_transports(&plain_chain, &groups, &[]).unwrap();
        assert!(plain
            .iter()
            .all(|(_, forward)| forward.listen_transport.is_none()
                && forward.remote_transport.is_none()
                && !forward.disable_udp));
    }

    /// 直接写一条 forward_status（与心跳落库走同一个仓储函数）。
    ///
    /// `probes` = `(server_id, ok, latency_ms)`；空数组表示「本轮没探测」。
    async fn save_probes(
        state: &AppState,
        server_id: &str,
        forward_id: &str,
        probes: &[(&str, bool, Option<u32>)],
    ) {
        repo::forwards::save_status(
            &state.db.pool,
            server_id,
            &[repo::forwards::NewForwardStatus {
                forward_id: forward_id.to_string(),
                listening: true,
                error: String::new(),
                target_ok: Some(probes.iter().any(|(_, ok, _)| *ok)),
                target_error: None,
                targets: probes
                    .iter()
                    .map(
                        |(server_id, ok, latency_ms)| repo::forwards::NewTargetProbe {
                            server_id: (*server_id).to_string(),
                            ok: *ok,
                            latency_ms: *latency_ms,
                            active: None,
                        },
                    )
                    .collect(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
    }

    /// 单路径（每组一台）：各段 RTT 直接相加；没有数据时全部 null。
    #[tokio::test]
    async fn chain_latency_single_path_sums_every_segment() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "单路径",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9001, 0)]),
                    group(None, None, &[group_member(&fixture.b, 9002, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(value["chain"]["path_mode"], "single");
        assert!(
            value["chain"]["total_latency_ms"].is_null(),
            "还没探测时不能编造合计：{value}"
        );

        // 心跳：a 探测 b 用 20ms，b 探测链目标用 5ms。
        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 1);
        let b_id = chains::forward_id(&chain_id, 1, &fixture.b, 1);
        save_probes(&fixture.state, &fixture.a, &a_id, &[("", true, Some(20))]).await;
        save_probes(&fixture.state, &fixture.b, &b_id, &[("", true, Some(5))]).await;

        let (status, body) =
            request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let chain = &body["items"][0];
        assert_eq!(chain["path_mode"], "single");
        assert_eq!(chain["total_latency_ms"], 25, "20 + 5");
        assert!(
            chain["groups"][0]["members"][0]["latency_ms"].is_null(),
            "入口组没有上一跳，延迟必须是 null"
        );
        assert_eq!(chain["groups"][1]["members"][0]["latency_ms"], 20);
        assert_eq!(chain["groups"][1]["members"][0]["target_latency_ms"], 5);
        assert!(
            chain["groups"][0]["members"][0]["target_latency_ms"].is_null(),
            "非最后一跳不显示到链目标的延迟"
        );

        // 链路 JSON 只读观测值：把数据清空（心跳未探测）后必须回到全 null，不能 500。
        save_probes(&fixture.state, &fixture.a, &a_id, &[]).await;
        save_probes(&fixture.state, &fixture.b, &b_id, &[]).await;
        let (status, body) =
            request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let chain = &body["items"][0];
        assert!(chain["groups"][1]["members"][0]["latency_ms"].is_null());
        assert!(chain["groups"][1]["members"][0]["target_latency_ms"].is_null());
        assert!(chain["total_latency_ms"].is_null(), "缺数据不能求和");
    }

    /// 多台上一跳探测同一个成员：取最小值；多成员组下合计为 null。
    #[tokio::test]
    async fn chain_latency_takes_the_minimum_across_previous_hops() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "多路径",
                "1.1.1.1",
                443,
                &[
                    group(
                        None,
                        Some("round_robin"),
                        &[
                            group_member(&fixture.a, 9001, 0),
                            group_member(&fixture.b, 9002, 0),
                        ],
                    ),
                    group(None, None, &[group_member(&fixture.c, 9003, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(value["chain"]["path_mode"], "multi");

        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 2);
        let b_id = chains::forward_id(&chain_id, 0, &fixture.b, 2);
        let c_id = chains::forward_id(&chain_id, 1, &fixture.c, 1);
        // a 与 b 都探测 c：30ms 与 12ms。
        save_probes(
            &fixture.state,
            &fixture.a,
            &a_id,
            &[(&fixture.c, true, Some(30))],
        )
        .await;
        save_probes(
            &fixture.state,
            &fixture.b,
            &b_id,
            &[(&fixture.c, true, Some(12))],
        )
        .await;
        save_probes(&fixture.state, &fixture.c, &c_id, &[("", true, Some(7))]).await;

        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        let chain = &body["items"][0];
        assert_eq!(chain["path_mode"], "multi");
        assert!(
            chain["total_latency_ms"].is_null(),
            "多路径没有唯一的合计值"
        );
        assert_eq!(
            chain["groups"][1]["members"][0]["latency_ms"], 12,
            "取上一跳探测的最小值"
        );
        assert_eq!(chain["groups"][1]["members"][0]["target_latency_ms"], 7);
    }

    /// 多成员组且策略为 ip_hashed：path_mode = hash。
    #[tokio::test]
    async fn chain_path_mode_is_hash_for_ip_hashed_multi_member_group() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "哈希链",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("ip_hashed"),
                    &[
                        group_member(&fixture.a, 9001, 0),
                        group_member(&fixture.b, 9002, 0),
                    ],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 2);
        let b_id = chains::forward_id(&chain_id, 0, &fixture.b, 2);
        save_probes(&fixture.state, &fixture.a, &a_id, &[("", true, Some(9))]).await;
        save_probes(&fixture.state, &fixture.b, &b_id, &[("", true, Some(4))]).await;

        let (_, body) = request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        let chain = &body["items"][0];
        assert_eq!(chain["path_mode"], "hash");
        assert!(chain["total_latency_ms"].is_null());
        // 组内顺序是 `(priority, server_id)`，同优先级时不能按插入顺序断言。
        let members = chain["groups"][0]["members"].as_array().unwrap();
        let by_id = |server_id: &str| {
            members
                .iter()
                .find(|member| member["server_id"] == server_id)
                .unwrap_or_else(|| panic!("缺少成员 {server_id}：{chain}"))
        };
        assert_eq!(by_id(&fixture.a)["target_latency_ms"], 9);
        assert_eq!(by_id(&fixture.b)["target_latency_ms"], 4);
    }

    /// 完全没有探测数据（旧 Agent / 刚建链）：字段存在、值为 null、接口不报错。
    #[tokio::test]
    async fn chain_latency_is_null_without_probe_data() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "无数据",
                "1.1.1.1",
                443,
                &[group(None, None, &[group_member(&fixture.a, 9001, 0)])],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain = &value["chain"];
        assert_eq!(chain["path_mode"], "single");
        assert!(chain["total_latency_ms"].is_null());
        assert!(chain["groups"][0]["members"][0]["latency_ms"].is_null());
        assert!(chain["groups"][0]["members"][0]["target_latency_ms"].is_null());
    }

    /// 延迟历史：写入 → 读取、窗口过滤、空数组、非法 hours 400；
    /// 同时验证单成员下一跳的空 server_id 能被主控映射回成员。
    #[tokio::test]
    async fn chain_latency_history_filters_windows_and_rejects_bad_hours() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "历史",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9001, 0)]),
                    group(None, None, &[group_member(&fixture.b, 9002, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let history_uri = format!("/api/v1/chains/{chain_id}/latency");

        // 空数据：必须是 200 + 空数组，不是 404/500。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            &history_uri,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["points"], json!([]));

        // 非法 hours：缺 code 的 400 不合格，前端要能翻译。
        for hours in ["0", "169", "abc", "-1"] {
            let (status, body) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::GET,
                &format!("{history_uri}?hours={hours}"),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "hours={hours}: {body}");
            assert_eq!(body["code"], "chain.latency_hours_invalid");
            assert_eq!(body["params"]["min"], 1);
            assert_eq!(body["params"]["max"], 168);
        }

        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 1);
        let b_id = chains::forward_id(&chain_id, 1, &fixture.b, 1);
        let now = repo::now();
        // a → b 两次探测（2 小时前 / 1 分钟前）；单成员组走兼容字段，
        // Agent 上报的 target_server_id 是空串，历史接口必须映射到 b。
        repo::latency::record_sample(
            &fixture.state.db.pool,
            now - 7_200,
            &fixture.a,
            &a_id,
            "",
            20,
        )
        .await
        .unwrap();
        repo::latency::record_sample(&fixture.state.db.pool, now - 60, &fixture.a, &a_id, "", 40)
            .await
            .unwrap();
        // 最后一跳 → 链目标：不是服务器间链路，不能出现在历史里。
        repo::latency::record_sample(&fixture.state.db.pool, now - 60, &fixture.b, &b_id, "", 99)
            .await
            .unwrap();

        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            &format!("{history_uri}?hours=1"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["points"].as_array().unwrap().len(), 1, "{body}");
        assert_eq!(body["points"][0]["seq"], 1);
        assert_eq!(body["points"][0]["server_id"], fixture.b);
        assert_eq!(body["points"][0]["latency_ms"], 40);
        assert!(
            body["points"][0]["ts"].as_i64().unwrap() <= now - 60,
            "输出 ts 是 5 分钟桶起点，不能晚于样本时间"
        );

        // 窗口放宽到 3 小时：两个 5 分钟桶都在，按时间升序。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            &format!("{history_uri}?hours=3"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let points = body["points"].as_array().unwrap();
        assert_eq!(points.len(), 2, "{body}");
        assert_eq!(points[0]["latency_ms"], 20);
        assert_eq!(points[1]["latency_ms"], 40);
        assert!(points[0]["ts"].as_i64() < points[1]["ts"].as_i64());
    }

    /// 链成员视图必须带服务器的最后上报时间（ISO8601）与每跳累计流量，
    /// 没有数据源时必须是 null（不是 0）。
    #[tokio::test]
    async fn chain_members_expose_last_seen_and_traffic() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(groups_body(
                "观测",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&fixture.a, 9001, 0)]),
                    group(None, None, &[group_member(&fixture.b, 9002, 0)]),
                ],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 只有 b 上报过心跳：a 的 last_seen_at 必须是 null。
        repo::servers::heartbeat(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();

        let a_id = chains::forward_id(&chain_id, 0, &fixture.a, 1);
        repo::forwards::save_status(
            &fixture.state.db.pool,
            &fixture.a,
            &[repo::forwards::NewForwardStatus {
                forward_id: a_id,
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: vec![repo::forwards::NewTargetProbe {
                    server_id: fixture.b.clone(),
                    ok: true,
                    latency_ms: Some(17),
                    active: None,
                }],
                traffic_in: Some(1_024),
                traffic_out: Some(2_048),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();

        let (status, body) =
            request(&fixture.app, Some(&fixture.cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let chain = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == chain_id)
            .unwrap();
        let entry = &chain["groups"][0]["members"][0];
        let exit = &chain["groups"][1]["members"][0];
        assert!(entry["last_seen_at"].is_null(), "从未心跳必须是 null");
        assert!(
            exit["last_seen_at"]
                .as_str()
                .is_some_and(|value| value.ends_with('Z')),
            "last_seen_at 必须是 ISO8601 UTC 字符串：{exit}"
        );
        assert_eq!(entry["traffic_in"], 1_024);
        assert_eq!(entry["traffic_out"], 2_048);
        assert!(
            exit["traffic_in"].is_null() && exit["traffic_out"].is_null(),
            "没有心跳状态时流量必须是 null，不能编造 0：{exit}"
        );

        // realm 引擎没有计数器：Agent 报 null，链路视图也必须是 null。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            &format!("/api/v1/chains/{chain_id}/latency"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !body["points"].as_array().unwrap().is_empty(),
            "同一轮心跳写入了延迟样本，历史接口应能读到"
        );
    }
    /// Noise 链：保存时接受 `noise`、链 JSON 返回该字段，且下发时
    /// TunnelSpec.security = Noise、三个证书路径为空、files 里没有任何隧道证书。
    #[tokio::test]
    async fn noise_tunnel_chain_is_dispatched_without_certificate_files() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        let body = json!({
            "name": "noise 隧道",
            "target_host": "1.1.1.1",
            "target_port": 443,
            "engine": "tunnel",
            "protocol": "tcp",
            "transport": "none",
            "tunnel_security": "noise",
            "groups": [
                group(None, None, &[group_member(&fixture.a, 19401, 0)]),
                group(None, None, &[group_member(&fixture.b, 19402, 0)]),
            ],
        });
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(
            value["chain"]["tunnel_security"], "noise",
            "创建响应必须回显 tunnel_security"
        );
        assert!(value["chain"]["blocked_code"].is_null(), "{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            value["items"][0]["tunnel_security"], "noise",
            "GET /chains 的 items[].tunnel_security 必须返回"
        );

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered_a =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered_a.warnings.is_empty(), "{:?}", rendered_a.warnings);
        let entry = rendered_a
            .forwards
            .iter()
            .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 0))
            .expect("入口 Dialer 必须出现在服务器 A 的期望态里");
        let dialer = entry.tunnel.as_ref().expect("entry 必须带 tunnel 段");
        assert_eq!(dialer.security, TunnelSecurity::Noise);
        assert!(
            dialer.cert_pem_path.is_empty()
                && dialer.key_pem_path.is_empty()
                && dialer.ca_pem_path.is_empty(),
            "Noise 模式不能带任何证书路径：{dialer:?}"
        );
        assert!(!dialer.hop_secret.is_empty(), "Noise 仍然需要 hop_secret");
        assert!(
            rendered_a
                .files
                .iter()
                .all(|file| !file.path.contains("/tunnel/")),
            "Noise 链不能下发隧道证书：{:?}",
            rendered_a.files
        );

        let server_b = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();
        let rendered_b =
            crate::routes::desired::render(&fixture.state, &server_b, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered_b.warnings.is_empty(), "{:?}", rendered_b.warnings);
        let exit = rendered_b
            .forwards
            .iter()
            .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 1))
            .expect("出口 Listener 必须出现在服务器 B 的期望态里");
        let listener = exit.tunnel.as_ref().expect("exit 必须带 tunnel 段");
        assert_eq!(listener.security, TunnelSecurity::Noise);
        assert!(
            listener.cert_pem_path.is_empty()
                && listener.key_pem_path.is_empty()
                && listener.ca_pem_path.is_empty(),
            "Noise 模式不能带任何证书路径：{listener:?}"
        );
        assert!(
            rendered_b
                .files
                .iter()
                .all(|file| !file.path.contains("/tunnel/")),
            "Noise 链不能下发隧道证书：{:?}",
            rendered_b.files
        );
    }

    /// UDP 隧道（`protocol = both`）：两跳的 `TunnelSpec.udp` 都是 true，
    /// 但 `DesiredForward.udp` 保持 false —— UDP 由隧道自己中继，不能让 native
    /// 的 UDP 转发路径在同一个端口上再绑一次。仅 UDP 的 tunnel 链必须拒绝
    /// （Agent 的 tunnel 端点始终监听 TCP，不能假装 UDP-only）。
    #[tokio::test]
    async fn udp_tunnel_chain_dispatches_tunnel_spec_udp() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }

        for (protocol, entry_port, exit_port) in [("both", 19401, 19402)] {
            let body = json!({
                "name": format!("udp 隧道-{protocol}"),
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "tunnel",
                "protocol": protocol,
                "transport": "none",
                "tunnel_security": "tls",
                "groups": [
                    group(None, None, &[group_member(&fixture.a, entry_port, 0)]),
                    group(None, None, &[group_member(&fixture.b, exit_port, 0)]),
                ],
            });
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{protocol}: {value}");
            assert_eq!(value["chain"]["protocol"], protocol, "{value}");
            let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

            let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
                .await
                .unwrap();
            let rendered = crate::routes::desired::render(
                &fixture.state,
                &server_a,
                "https://panel.example.com",
            )
            .await
            .unwrap();
            let entry = rendered
                .forwards
                .iter()
                .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 0))
                .expect("入口 Dialer 必须在服务器 A 的期望态里");
            let dialer = entry.tunnel.as_ref().expect("entry 必须带 tunnel 段");
            assert!(dialer.udp, "{protocol}: 入口跳必须开启 UDP 中继");
            assert!(
                !entry.udp,
                "{protocol}: 隧道链不能让 native UDP 转发再绑一次同端口"
            );
            assert_eq!(
                dialer.allowed_targets.len(),
                2,
                "Dialer 的白名单仍是「下一跳 + 链目标」，UDP 选路只取最后一条"
            );
            assert_eq!(dialer.allowed_targets[1].host, "1.1.1.1");
            assert_eq!(dialer.allowed_targets[1].ports, Some((443, 443)));

            let server_b = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.b)
                .await
                .unwrap();
            let rendered_b = crate::routes::desired::render(
                &fixture.state,
                &server_b,
                "https://panel.example.com",
            )
            .await
            .unwrap();
            let exit = rendered_b
                .forwards
                .iter()
                .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 1))
                .expect("出口 Listener 必须在服务器 B 的期望态里");
            let listener = exit.tunnel.as_ref().expect("exit 必须带 tunnel 段");
            assert!(listener.udp, "{protocol}: 出口跳必须开启 UDP 中继");
            assert_eq!(
                listener.allowed_targets.len(),
                1,
                "Listener 的 UDP 白名单只能含链目标"
            );
            assert_eq!(listener.allowed_targets[0].host, "1.1.1.1");

            if protocol == "both" {
                println!(
                    "[tunnel udp spec dialer]\n{}",
                    serde_json::to_string_pretty(dialer).unwrap()
                );
                println!(
                    "[tunnel udp spec listener]\n{}",
                    serde_json::to_string_pretty(listener).unwrap()
                );
            }
        }

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "udp-only 隧道",
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "tunnel",
                "protocol": "udp",
                "transport": "none",
                "tunnel_security": "tls",
                "groups": [
                    group(None, None, &[group_member(&fixture.a, 19501, 0)]),
                    group(None, None, &[group_member(&fixture.b, 19502, 0)]),
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.tunnel_udp_not_supported", "{value}");
        assert!(
            value["error"].as_str().unwrap().contains("TCP"),
            "错误必须说明 tunnel 至少包含 TCP：{value}"
        );
    }

    /// Noise + UDP（协议 25，`protocol = both`）：保存放行，下发仍然不带任何
    /// 证书文件，两跳的 `TunnelSpec.udp` 都是 true、`security = noise`。
    #[tokio::test]
    async fn noise_tunnel_chain_can_enable_udp_and_dispatches_no_certificate_files() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }

        for (protocol, entry_port, exit_port) in [("both", 19601, 19602)] {
            let body = json!({
                "name": format!("noise udp 隧道-{protocol}"),
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "tunnel",
                "protocol": protocol,
                "transport": "none",
                "tunnel_security": "noise",
                "groups": [
                    group(None, None, &[group_member(&fixture.a, entry_port, 0)]),
                    group(None, None, &[group_member(&fixture.b, exit_port, 0)]),
                ],
            });
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{protocol}: {value}");
            assert_eq!(value["chain"]["protocol"], protocol, "{value}");
            assert_eq!(value["chain"]["tunnel_security"], "noise", "{value}");
            let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

            let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
                .await
                .unwrap();
            let rendered_a = crate::routes::desired::render(
                &fixture.state,
                &server_a,
                "https://panel.example.com",
            )
            .await
            .unwrap();
            assert!(rendered_a.warnings.is_empty(), "{:?}", rendered_a.warnings);
            let entry = rendered_a
                .forwards
                .iter()
                .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 0))
                .expect("入口 Dialer 必须在服务器 A 的期望态里");
            let dialer = entry.tunnel.as_ref().expect("entry 必须带 tunnel 段");
            assert_eq!(dialer.security, TunnelSecurity::Noise);
            assert!(dialer.udp, "{protocol}: Noise 入口跳必须开启 UDP 中继");
            assert!(
                dialer.cert_pem_path.is_empty()
                    && dialer.key_pem_path.is_empty()
                    && dialer.ca_pem_path.is_empty(),
                "Noise + UDP 不能带证书路径：{dialer:?}"
            );
            assert!(
                rendered_a
                    .files
                    .iter()
                    .all(|file| !file.path.contains("/tunnel/")),
                "Noise + UDP 链不能下发隧道证书：{:?}",
                rendered_a.files
            );

            let server_b = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.b)
                .await
                .unwrap();
            let rendered_b = crate::routes::desired::render(
                &fixture.state,
                &server_b,
                "https://panel.example.com",
            )
            .await
            .unwrap();
            assert!(rendered_b.warnings.is_empty(), "{:?}", rendered_b.warnings);
            let exit = rendered_b
                .forwards
                .iter()
                .find(|forward| forward.id == chains::legacy_forward_id(&chain_id, 1))
                .expect("出口 Listener 必须在服务器 B 的期望态里");
            let listener = exit.tunnel.as_ref().expect("exit 必须带 tunnel 段");
            assert_eq!(listener.security, TunnelSecurity::Noise);
            assert!(listener.udp, "{protocol}: Noise 出口跳必须开启 UDP 中继");
            assert!(
                listener.cert_pem_path.is_empty()
                    && listener.key_pem_path.is_empty()
                    && listener.ca_pem_path.is_empty(),
                "Noise + UDP 不能带证书路径：{listener:?}"
            );
        }

        // Noise + 仅 UDP：即使 Agent 支持 Noise + UDP，tunnel 仍至少监听 TCP，
        // 仅 UDP 必须拒绝，不能悄悄多开 TCP。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "noise udp-only 隧道",
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "tunnel",
                "protocol": "udp",
                "transport": "none",
                "tunnel_security": "noise",
                "groups": [
                    group(None, None, &[group_member(&fixture.a, 19611, 0)]),
                    group(None, None, &[group_member(&fixture.b, 19612, 0)]),
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.tunnel_udp_not_supported", "{value}");

        // 已存的 TLS + both 链 PATCH 成 noise：现在允许，且原协议不变。
        let ok_body = json!({
            "name": "tls udp 隧道",
            "target_host": "1.1.1.1",
            "target_port": 443,
            "engine": "tunnel",
            "protocol": "both",
            "transport": "none",
            "tunnel_security": "tls",
            "groups": [
                group(None, None, &[group_member(&fixture.a, 19701, 0)]),
                group(None, None, &[group_member(&fixture.b, 19702, 0)]),
            ],
        });
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(ok_body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({ "tunnel_security": "noise" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(value["chain"]["tunnel_security"], "noise");
        assert_eq!(value["chain"]["protocol"], "both");
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.chain.tunnel_security, "noise");
        assert_eq!(stored.chain.protocol, "both");
    }

    /// v20/v21 协议门禁：19 + noise/tcp 保存拒绝且历史链 blocked；20 + tls/both
    /// 被 UDP 门禁拒绝；21 + tls/both 放行。保存、视图与下发使用同一套判定。
    #[tokio::test]
    async fn tunnel_security_and_udp_protocol_gates_are_enforced_on_save_and_view() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        async fn set_protocol(state: &AppState, server_id: &str, version: i64) {
            repo::servers::update_health(
                &state.db.pool,
                server_id,
                "0.9.6",
                &repo::servers::HealthSnapshot {
                    tunnel_available: Some(true),
                    protocol_version: Some(version),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let body = |name: &str, protocol: &str, security: &str, entry: i64, exit: i64| {
            json!({
                "name": name,
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "tunnel",
                "protocol": protocol,
                "transport": "none",
                "tunnel_security": security,
                "groups": [
                    group(None, None, &[group_member(&fixture.a, entry, 0)]),
                    group(None, None, &[group_member(&fixture.b, exit, 0)]),
                ],
            })
        };

        // 19 + noise/tcp：保存 400，点名旧服务器与最低版本 20。
        set_protocol(&fixture.state, &fixture.b, 19).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body("noise 旧协议", "tcp", "noise", 19901, 19902)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(
            value["code"], "chain.tunnel_security_requires_agent_upgrade",
            "{value}"
        );
        assert_eq!(value["params"]["required"], 20, "{value}");
        assert!(
            value["params"]["servers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|server| server == "jp-b"),
            "必须点名旧版本服务器：{value}"
        );

        // 历史数据（直接写库）：整链 blocked，视图给出同一 blocked_code。
        let historical = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "历史 noise 旧协议".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "noise".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.a.clone(),
                            listen_port: 19911,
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
                            server_id: fixture.b.clone(),
                            listen_port: 19912,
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
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered.warnings.iter().any(|warning| {
                warning.contains("历史 noise 旧协议")
                    && warning.contains("Agent 协议版本")
                    && warning.contains("jp-b")
            }),
            "下发必须是整链跳过并给出原因：{:?}",
            rendered.warnings
        );
        let (status, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let item = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == historical.chain.id.as_str())
            .expect("链仍在列表里");
        assert_eq!(
            item["blocked_code"], "chain.tunnel_security_requires_agent_upgrade",
            "{item}"
        );

        // 20 + tls/both：UDP 中继（v21）拒绝；21 放行。
        set_protocol(&fixture.state, &fixture.b, 20).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body("tls udp 旧协议", "both", "tls", 19921, 19922)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(
            value["code"], "chain.tunnel_udp_requires_agent_upgrade",
            "{value}"
        );
        assert_eq!(value["params"]["required"], 21, "{value}");
        set_protocol(&fixture.state, &fixture.b, 21).await;
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body("tls udp 新协议", "both", "tls", 19931, 19932)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(value["chain"]["protocol"], "both", "{value}");
    }

    /// 旧 Agent（协议 < 25）不支持 Noise + UDP：保存拒绝、已存链整链不下发并
    /// 给出稳定 blocked_code；Noise + TCP 在同一台旧 Agent 上继续可用。
    #[tokio::test]
    async fn old_agent_rejects_noise_udp_tunnel_chain_instead_of_dropping_udp() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        let old_version = i64::from(pierwave_proto::TUNNEL_NOISE_UDP_PROTOCOL_VERSION) - 1;
        repo::servers::update_health(
            &fixture.state.db.pool,
            &fixture.b,
            "0.9.6",
            &repo::servers::HealthSnapshot {
                tunnel_available: Some(true),
                protocol_version: Some(old_version),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let body = json!({
            "name": "旧 Agent noise udp",
            "target_host": "1.1.1.1",
            "target_port": 443,
            "engine": "tunnel",
            "protocol": "both",
            "transport": "none",
            "tunnel_security": "noise",
            "groups": [
                group(None, None, &[group_member(&fixture.a, 19801, 0)]),
                group(None, None, &[group_member(&fixture.b, 19802, 0)]),
            ],
        });
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(
            value["code"], "chain.tunnel_noise_udp_requires_upgrade",
            "{value}"
        );
        assert_eq!(
            value["params"]["required"],
            i64::from(pierwave_proto::TUNNEL_NOISE_UDP_PROTOCOL_VERSION)
        );
        let servers = value["params"]["servers"].as_array().unwrap();
        assert!(
            servers.iter().any(|server| server == "jp-b"),
            "必须点名旧版本服务器：{value}"
        );
        assert!(
            value["params"]["server"].as_str().unwrap().contains("jp-b"),
            "前端模板用 {{server}}，必须同时提供可插值的字符串：{value}"
        );
        assert!(
            repo::chains::list(&fixture.state.db.pool)
                .await
                .unwrap()
                .iter()
                .all(|chain| chain.chain.name != "旧 Agent noise udp"),
            "被拒绝的链不能落库"
        );

        // Noise + TCP 在旧 Agent 上不受影响（兼容红线）。
        let tcp_body = json!({
            "name": "旧 Agent noise tcp",
            "target_host": "1.1.1.1",
            "target_port": 443,
            "engine": "tunnel",
            "protocol": "tcp",
            "transport": "none",
            "tunnel_security": "noise",
            "groups": [
                group(None, None, &[group_member(&fixture.a, 19811, 0)]),
                group(None, None, &[group_member(&fixture.b, 19812, 0)]),
            ],
        });
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(tcp_body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");

        // 绕过保存门禁直接写库（模拟历史数据）：渲染整链跳过并给原因。
        let stored = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "历史 noise udp".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "both".into(),
                transport: "none".into(),
                tunnel_security: "noise".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.a.clone(),
                            listen_port: 19821,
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
                            server_id: fixture.b.clone(),
                            listen_port: 19822,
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

        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered.warnings.iter().any(|warning| {
                warning.contains("历史 noise udp")
                    && warning.contains("Agent 协议版本")
                    && warning.contains("jp-b")
            }),
            "必须给出可读原因：{:?}",
            rendered.warnings
        );
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| forward.id != chains::legacy_forward_id(&stored.chain.id, 0)),
            "旧 Agent 的 noise + udp 链绝不能降级成 TCP 下发"
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == stored.chain.id.as_str())
            .expect("链仍在列表里");
        assert_eq!(
            item["blocked_code"], "chain.tunnel_noise_udp_requires_upgrade",
            "{item}"
        );
    }

    /// 非法 tunnel_security：POST / PATCH 都必须 400 + 稳定 code。
    #[tokio::test]
    async fn invalid_tunnel_security_is_rejected_with_stable_code() {
        let fixture = setup().await;
        for bad in ["wireguard", "Noise", "TLS", ""] {
            let body = json!({
                "name": "非法模式",
                "target_host": "1.1.1.1",
                "target_port": 443,
                "tunnel_security": bad,
            });
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "bad={bad:?}: {value}");
            assert_eq!(
                value["code"], "chain.tunnel_security_invalid",
                "bad={bad:?}: {value}"
            );
            assert_eq!(value["params"]["tunnel_security"], bad);
        }

        let chain = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "待改".into(),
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
                        server_id: fixture.a.clone(),
                        listen_port: 9001,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{}", chain.chain.id),
            Some(json!({ "tunnel_security": "wireguard" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.tunnel_security_invalid");
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain.chain.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.chain.tunnel_security, "tls", "非法值不能落库");
    }

    /// tunnel 链的保存门禁：旧 Agent（NULL）与明确不支持（false）都拒绝；
    /// 跳数、成员数、transport 三类结构错误各有稳定 code；tunnel 始终包含 TCP
    /// （仅 UDP 拒绝）；Noise 要求协议 >= 20、UDP 中继（both）要求 >= 21、
    /// Noise + UDP 要求 >= 25；3+ 跳要求每台 Agent 协议版本 >= 24。
    #[test]
    fn tunnel_chain_requires_capable_two_hop_single_member_tls_for_udp() {
        fn member(name: &str, tunnel: Option<bool>) -> ValidatedMember {
            member_at(name, tunnel, i64::from(pierwave_proto::PROTOCOL_VERSION))
        }
        fn member_at(name: &str, tunnel: Option<bool>, version: i64) -> ValidatedMember {
            ValidatedMember {
                server_id: format!("srv-{name}"),
                server_name: name.into(),
                server_address: "10.0.0.1".into(),
                server_internal_address: None,
                listen_port: 19401,
                priority: 0,
                weight: 1,
                nftables_available: None,
                tunnel_available: tunnel,
                protocol_version: Some(version),
            }
        }
        fn coded(error: AppError) -> (String, String) {
            match error {
                AppError::Coded { code, message, .. } => (code.to_string(), message),
                other => panic!("期望带 code 的错误，实际 {other:?}"),
            }
        }
        fn group(members: Vec<ValidatedMember>) -> ValidatedGroup {
            ValidatedGroup {
                name: None,
                strategy: GroupStrategy::RoundRobin,
                cert_id: None,
                public_port: None,
                use_internal_address: false,
                members,
            }
        }

        let ok = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member("b", Some(true))]),
        ];
        assert!(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &ok).is_ok());
        // 非 tunnel 引擎完全不触发这些约束。
        assert!(validate_tunnel_chain("native", "both", "tls", "tls", &[]).is_ok());

        // tunnel 始终监听 TCP：仅 UDP 在两种安全模式下都拒绝，绝不悄悄开 TCP。
        for security in ["tls", "noise"] {
            let (code, message) =
                coded(validate_tunnel_chain("tunnel", "udp", "none", security, &ok).unwrap_err());
            assert_eq!(code, "chain.tunnel_udp_not_supported");
            assert!(
                message.contains("TCP") && message.contains("tcp") && message.contains("both"),
                "{message}"
            );
        }

        // UDP 中继（both）在 TLS 与 Noise 两种模式下都合法（成员协议为新版）。
        assert!(validate_tunnel_chain("tunnel", "both", "none", "tls", &ok).is_ok());
        assert!(
            validate_tunnel_chain("tunnel", "both", "none", "noise", &ok).is_ok(),
            "协议 25 的 Agent 必须允许 Noise + UDP"
        );
        assert!(
            validate_tunnel_chain("tunnel", "tcp", "none", "noise", &ok).is_ok(),
            "Noise + TCP 隧道必须继续可用"
        );

        // 成员协议 19 + noise/tcp：Noise 安全封装（v20）拒绝。
        let old_security = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member_at("b", Some(true), 19)]),
        ];
        let (code, message) = coded(
            validate_tunnel_chain("tunnel", "tcp", "none", "noise", &old_security).unwrap_err(),
        );
        assert_eq!(code, "chain.tunnel_security_requires_agent_upgrade");
        assert!(
            message.contains("20") && message.contains("b"),
            "报错必须点名旧服务器与最低版本：{message}"
        );
        // TLS + TCP 不受 Noise 门禁影响（既有旧 Agent 行为保持不变）。
        assert!(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &old_security).is_ok());
        // 协议 20 + noise/tcp 放行。
        let twenty = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member_at("b", Some(true), 20)]),
        ];
        assert!(validate_tunnel_chain("tunnel", "tcp", "none", "noise", &twenty).is_ok());

        // 成员协议 20 + tls/both：UDP 中继（v21）拒绝；21 放行。
        let (code, message) =
            coded(validate_tunnel_chain("tunnel", "both", "none", "tls", &twenty).unwrap_err());
        assert_eq!(code, "chain.tunnel_udp_requires_agent_upgrade");
        assert!(
            message.contains("21") && message.contains("b"),
            "报错必须点名旧服务器与最低版本：{message}"
        );
        let twenty_one = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member_at("b", Some(true), 21)]),
        ];
        assert!(validate_tunnel_chain("tunnel", "both", "none", "tls", &twenty_one).is_ok());

        // Noise + UDP 需要协议 25；旧 Agent 保存即拒绝，并点名服务器与最低版本。
        let old_noise_noise = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member_at(
                "b",
                Some(true),
                i64::from(pierwave_proto::TUNNEL_NOISE_UDP_PROTOCOL_VERSION) - 1,
            )]),
        ];
        let (code, message) = coded(
            validate_tunnel_chain("tunnel", "both", "none", "noise", &old_noise_noise).unwrap_err(),
        );
        assert_eq!(code, "chain.tunnel_noise_udp_requires_upgrade");
        assert!(
            message.contains("Noise") && message.contains("25") && message.contains("b"),
            "报错必须点名 Noise、最低版本与旧服务器：{message}"
        );
        assert!(
            validate_tunnel_chain("tunnel", "tcp", "none", "noise", &old_noise_noise).is_ok(),
            "旧 Agent 的 Noise + TCP 必须继续可用"
        );

        let unknown = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member("b", None)]),
        ];
        let (code, message) =
            coded(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &unknown).unwrap_err());
        assert_eq!(code, "chain.tunnel_unavailable");
        assert!(message.contains("b"), "{message}");

        let unsupported = vec![
            group(vec![member("a", Some(false))]),
            group(vec![member("b", Some(true))]),
        ];
        assert_eq!(
            coded(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &unsupported).unwrap_err())
                .0,
            "chain.tunnel_unavailable"
        );

        let one_hop = vec![group(vec![member("a", Some(true))])];
        assert_eq!(
            coded(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &one_hop).unwrap_err()).0,
            "chain.tunnel_requires_two_hops"
        );

        let multi_member = vec![
            group(vec![member("a", Some(true)), member("b", Some(true))]),
            group(vec![member("c", Some(true))]),
        ];
        assert_eq!(
            coded(
                validate_tunnel_chain("tunnel", "tcp", "none", "tls", &multi_member).unwrap_err()
            )
            .0,
            "chain.tunnel_single_member"
        );

        assert_eq!(
            coded(validate_tunnel_chain("tunnel", "tcp", "tls", "tls", &ok).unwrap_err()).0,
            "chain.tunnel_transport_conflict"
        );

        // 3–6 跳：新 Agent 放行；任何一跳旧 Agent 都整链拒绝，绝不截短。
        let three_hop = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member("b", Some(true))]),
            group(vec![member("c", Some(true))]),
        ];
        assert!(
            validate_tunnel_chain("tunnel", "tcp", "none", "tls", &three_hop).is_ok(),
            "3 跳 + 新 Agent 必须允许保存"
        );
        let old_middle = vec![
            group(vec![member("a", Some(true))]),
            group(vec![member_at(
                "b",
                Some(true),
                i64::from(pierwave_proto::TUNNEL_MULTIHOP_PROTOCOL_VERSION) - 1,
            )]),
            group(vec![member("c", Some(true))]),
        ];
        let (code, message) =
            coded(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &old_middle).unwrap_err());
        assert_eq!(code, "chain.tunnel_multihop_requires_upgrade");
        assert!(message.contains("b"), "报错必须点名旧版本服务器：{message}");
        assert!(message.contains("24"), "报错必须给出最低版本：{message}");

        // 6 跳是上限；7 跳被拒（正常 API 路径还会先被全局跳数校验拦住）。
        let six_hop: Vec<ValidatedGroup> = (0..6)
            .map(|index| group(vec![member(&format!("h{index}"), Some(true))]))
            .collect();
        assert!(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &six_hop).is_ok());
        let seven_hop: Vec<ValidatedGroup> = (0..7)
            .map(|index| group(vec![member(&format!("h{index}"), Some(true))]))
            .collect();
        assert_eq!(
            coded(validate_tunnel_chain("tunnel", "tcp", "none", "tls", &seven_hop).unwrap_err()).0,
            "chain.tunnel_hop_limit"
        );

        // UDP 中继本轮只支持 2 跳：3 跳 + udp/both 拒绝。
        assert_eq!(
            coded(validate_tunnel_chain("tunnel", "both", "none", "tls", &three_hop).unwrap_err())
                .0,
            "chain.tunnel_udp_requires_two_hops"
        );
    }

    /// 服务器端口约束：链的手填端口与中间跳自动分配都只能用允许集合；
    /// 集合耗尽时是 400，不换范围、不回退固定池。
    #[tokio::test]
    async fn server_port_policy_limits_manual_and_auto_allocated_chain_ports() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        // a 只额外允许 31000/31001；b 只允许 28000-28001。
        repo::servers::set_port_policy(
            &fixture.state.db.pool,
            &fixture.a,
            None,
            None,
            "[31000,31001]",
        )
        .await
        .unwrap();
        repo::servers::set_port_policy(
            &fixture.state.db.pool,
            &fixture.b,
            Some(28000),
            Some(28001),
            "[]",
        )
        .await
        .unwrap();

        // 手填的入口端口不在允许集合内 → 400 chain.port_not_allowed。
        let body = groups_body(
            "手填越界",
            "1.1.1.1",
            443,
            &[group(None, None, &[group_member(&fixture.a, 8443, 0)])],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.port_not_allowed", "{value}");
        assert_eq!(value["params"]["port"], 8443, "{value}");
        assert_eq!(value["params"]["server"], "hk-a", "{value}");

        // 中间跳省略端口：只能从 b 的允许集合里拿到 28000（不是旧池 20000）。
        let body = groups_body(
            "受限自动分配",
            "1.1.1.1",
            443,
            &[
                group(None, None, &[group_member(&fixture.a, 31000, 0)]),
                group(None, None, &[auto_port_member(&fixture.b, 0)]),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.groups[1].members[0].listen_port, 28000,
            "自动分配必须落在服务器的允许集合内"
        );

        // 占满 b 的两个允许端口后，自动分配必须硬失败。
        add_node(&fixture.state, &fixture.b, 28000).await;
        add_node(&fixture.state, &fixture.b, 28001).await;
        let body = groups_body(
            "受限耗尽",
            "1.1.1.1",
            443,
            &[
                group(None, None, &[group_member(&fixture.a, 31001, 0)]),
                group(None, None, &[auto_port_member(&fixture.b, 0)]),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.port_allowed_exhausted", "{value}");
        assert_eq!(value["params"]["server"], "jp-b", "{value}");
    }

    /// 链自连不能只识别 loopback：目标填成成员服务器自己的公网地址、内网地址
    /// 或解析到本机的域名，且端口与本跳监听端口相同时，必须返回
    /// `forward.self_loop`；合法外网目标仍能保存。
    #[tokio::test]
    async fn chain_self_loop_rejects_member_public_internal_and_resolved_addresses() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";
        repo::servers::update(
            &fixture.state.db.pool,
            &fixture.a,
            None,
            Some("203.0.113.10"),
            None,
            None,
        )
        .await
        .unwrap();
        repo::servers::set_internal_address(&fixture.state.db.pool, &fixture.a, Some("10.9.0.1"))
            .await
            .unwrap();
        fixture.state.target_guard.set_lookup(|host, _port| {
            let address = match host.as_str() {
                "self.example" => "203.0.113.10",
                _ => "93.184.216.34",
            };
            Box::pin(async move { Ok(vec![address.parse().unwrap()]) })
        });

        // 1 跳建链：公网地址 / 内网地址 / 解析到自己的域名 + 同入口端口全部拒绝。
        for host in ["203.0.113.10", "10.9.0.1", "self.example"] {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                uri,
                Some(chain_body(
                    "自连",
                    host,
                    9101,
                    &[(fixture.a.as_str(), 9101)],
                )),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={value}");
            assert_eq!(
                value["code"], "forward.self_loop",
                "host={host} body={value}"
            );
        }
        assert!(
            repo::chains::list(&fixture.state.db.pool)
                .await
                .unwrap()
                .is_empty(),
            "自连校验失败不能留下链"
        );

        // 合法外网目标（与入口同端口也允许）：不误伤。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "正常链",
                "93.184.216.34",
                9101,
                &[(fixture.a.as_str(), 9101)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法外网目标必须通过：{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 更新目标：改成自身地址同样拦截（不能先建合法链再改回自连）。
        for host in ["203.0.113.10", "10.9.0.1", "self.example"] {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::PATCH,
                &format!("{uri}/{chain_id}"),
                Some(json!({ "target_host": host, "target_port": 9101 })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={value}");
            assert_eq!(
                value["code"], "forward.self_loop",
                "host={host} body={value}"
            );
        }
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.chain.target_host, "93.184.216.34",
            "被拒绝的更新不能改动链目标"
        );

        // 改成另一个合法外网目标仍成功。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("{uri}/{chain_id}"),
            Some(json!({ "target_host": "93.184.216.35", "target_port": 443 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法更新必须通过：{value}");
    }

    /// 多跳链：最后一跳把最终目标填成自身地址、或前一跳把下一跳地址/内网
    /// 地址指向自己同端口，都必须在保存时拦截。
    #[tokio::test]
    async fn chain_self_loop_checks_intermediate_and_next_hop_addresses() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";
        for (server_id, public, internal) in [
            (&fixture.a, "203.0.113.10", "10.9.0.1"),
            (&fixture.b, "198.51.100.20", "10.9.0.2"),
        ] {
            repo::servers::update(
                &fixture.state.db.pool,
                server_id,
                None,
                Some(public),
                None,
                None,
            )
            .await
            .unwrap();
            repo::servers::set_internal_address(&fixture.state.db.pool, server_id, Some(internal))
                .await
                .unwrap();
        }
        fixture.state.target_guard.set_lookup(|host, _port| {
            let address = match host.as_str() {
                "b.self.example" => "198.51.100.20",
                _ => "93.184.216.34",
            };
            Box::pin(async move { Ok(vec![address.parse().unwrap()]) })
        });

        // 两跳合法链：入口 a:9201 → 中转 b:9202 → 93.184.216.34:443。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "两跳",
                "93.184.216.34",
                443,
                &[(fixture.a.as_str(), 9201), (fixture.b.as_str(), 9202)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法两跳链必须通过：{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

        // 最后一跳 b 的最终目标改成 b 自己的公网 / 内网 / 域名 + 自己的监听端口。
        for host in ["198.51.100.20", "10.9.0.2", "b.self.example"] {
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::PATCH,
                &format!("{uri}/{chain_id}"),
                Some(json!({ "target_host": host, "target_port": 9202 })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={value}");
            assert_eq!(
                value["code"], "forward.self_loop",
                "host={host} body={value}"
            );
        }
        // 合法外网目标且与最后一跳监听同端口：允许。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::PATCH,
            &format!("{uri}/{chain_id}"),
            Some(json!({ "target_host": "93.184.216.34", "target_port": 9202 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法外网目标必须通过：{value}");

        // 下一跳成员的 server_address 命中本机地址且端口相同：入口 a 会把流量
        // 发回自己（a/b 使用同一地址与同一监听端口）。
        repo::servers::update(
            &fixture.state.db.pool,
            &fixture.c,
            None,
            Some("203.0.113.30"),
            None,
            None,
        )
        .await
        .unwrap();
        repo::servers::update(
            &fixture.state.db.pool,
            &fixture.d,
            None,
            Some("203.0.113.30"),
            None,
            None,
        )
        .await
        .unwrap();
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(chain_body(
                "下一跳自连",
                "93.184.216.34",
                443,
                &[(fixture.c.as_str(), 9301), (fixture.d.as_str(), 9301)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "next-hop body={value}");
        assert_eq!(value["code"], "forward.self_loop", "next-hop body={value}");

        // 下一跳开启内网地址时同样检查 internal_address：d 的内网地址等于 c 的。
        repo::servers::update(
            &fixture.state.db.pool,
            &fixture.c,
            None,
            Some("203.0.113.31"),
            None,
            None,
        )
        .await
        .unwrap();
        repo::servers::update(
            &fixture.state.db.pool,
            &fixture.d,
            None,
            Some("198.51.100.31"),
            None,
            None,
        )
        .await
        .unwrap();
        for server_id in [&fixture.c, &fixture.d] {
            repo::servers::set_internal_address(
                &fixture.state.db.pool,
                server_id,
                Some("10.9.0.31"),
            )
            .await
            .unwrap();
        }
        let body = groups_body(
            "内网下一跳自连",
            "93.184.216.34",
            443,
            &[
                group(None, None, &[group_member(&fixture.c, 9302, 0)]),
                json!({
                    "use_internal_address": true,
                    "members": [group_member(&fixture.d, 9302, 0)],
                }),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "internal next-hop body={value}"
        );
        assert_eq!(
            value["code"], "forward.self_loop",
            "internal next-hop body={value}"
        );
    }

    /// 自动分配端口即使策略显式放开 22 / 10085 也必须跳过保留端口；只允许
    /// 保留端口时按现有耗尽错误返回，而不是先分配再被保留端口校验拒绝。
    #[tokio::test]
    async fn chain_auto_allocation_skips_reserved_ports() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";
        repo::servers::set_port_policy(
            &fixture.state.db.pool,
            &fixture.b,
            None,
            None,
            "[22,10085,28000]",
        )
        .await
        .unwrap();
        let body = groups_body(
            "跳过保留端口",
            "1.1.1.1",
            443,
            &[
                group(None, None, &[group_member(&fixture.a, 31000, 0)]),
                group(None, None, &[auto_port_member(&fixture.b, 0)]),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法自动分配必须通过：{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.groups[1].members[0].listen_port, 28000,
            "自动分配必须跳过 22 / 10085，落到 28000"
        );

        // 策略只放开两个保留端口：没有可分配端口，返回既有耗尽错误。
        repo::servers::set_port_policy(
            &fixture.state.db.pool,
            &fixture.c,
            None,
            None,
            "[22,10085]",
        )
        .await
        .unwrap();
        let body = groups_body(
            "仅保留端口",
            "1.1.1.1",
            443,
            &[
                group(None, None, &[group_member(&fixture.a, 31001, 0)]),
                group(None, None, &[auto_port_member(&fixture.c, 0)]),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "仅保留端口 body={value}");
        assert_eq!(value["code"], "chain.port_allowed_exhausted", "{value}");
    }

    /// 内网地址：开关属于「被寻址的那一组」，上一跳的 target 用该组成员
    /// 服务器的 internal_address；成员缺地址时保存 400，默认关闭时行为不变。
    #[tokio::test]
    async fn use_internal_address_changes_the_previous_hops_target() {
        let fixture = setup().await;
        let uri = "/api/v1/chains";

        repo::servers::set_internal_address(&fixture.state.db.pool, &fixture.b, Some("10.9.0.2"))
            .await
            .unwrap();
        repo::servers::set_internal_address(&fixture.state.db.pool, &fixture.c, Some("10.9.0.3"))
            .await
            .unwrap();

        let body = groups_body(
            "内网链",
            "1.1.1.1",
            443,
            &[
                json!({"members": [group_member(&fixture.a, 5101, 0)]}),
                json!({
                    "use_internal_address": true,
                    "members": [
                        group_member(&fixture.b, 5102, 0),
                        group_member(&fixture.c, 5103, 1),
                    ],
                }),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(
            value["chain"]["groups"][1]["use_internal_address"], true,
            "链视图必须带出组开关：{value}"
        );
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        let derived = derive_forwards(&stored.chain, &stored.groups).unwrap();
        let entry = derived
            .iter()
            .find(|(server_id, _)| server_id == &fixture.a)
            .map(|(_, forward)| forward)
            .expect("入口组必须有下发配置");
        assert_eq!(entry.target_host, "10.9.0.2", "兼容字段也走内网地址");
        assert_eq!(entry.target_port, 5102);
        assert_eq!(entry.targets.len(), 2, "多成员下一跳要逐个给地址");
        assert_eq!(entry.targets[0].host, "10.9.0.2");
        assert_eq!(entry.targets[1].host, "10.9.0.3");

        // 默认 false：target 仍是服务器的公网 address，旧行为不变。
        let body = groups_body(
            "公网链",
            "1.1.1.1",
            443,
            &[
                json!({"members": [group_member(&fixture.a, 5201, 0)]}),
                json!({"members": [group_member(&fixture.b, 5202, 0)]}),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let chain_id = value["chain"]["id"].as_str().unwrap().to_string();
        let stored = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        let entry = derive_forwards(&stored.chain, &stored.groups)
            .unwrap()
            .into_iter()
            .find(|(server_id, _)| server_id == &fixture.a)
            .map(|(_, forward)| forward)
            .unwrap();
        assert_eq!(entry.target_host, "10.0.0.2", "默认必须保持公网地址");

        // 成员缺内网地址：保存 400，且不能落库。
        let before = repo::chains::list(&fixture.state.db.pool)
            .await
            .unwrap()
            .len();
        let body = groups_body(
            "缺内网地址",
            "1.1.1.1",
            443,
            &[
                json!({"members": [group_member(&fixture.a, 5301, 0)]}),
                json!({
                    "use_internal_address": true,
                    "members": [group_member(&fixture.d, 5302, 0)],
                }),
            ],
        );
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.internal_address_missing", "{value}");
        assert_eq!(value["params"]["server"], "us-d", "{value}");
        assert_eq!(
            repo::chains::list(&fixture.state.db.pool)
                .await
                .unwrap()
                .len(),
            before,
            "校验失败不能落库"
        );
    }

    /// 3 跳 / 4 跳隧道：每一跳都拿到正确的角色与独立的加密段。
    ///
    /// * 入口（0）：Dialer，只带 ca.pem；
    /// * 中间跳（1..n-2）：Listener + downstream，同时带 cert/key（0600）与
    ///   ca.pem（0644），白名单只含链目标，downstream 白名单 = [下一跳, 链目标]；
    /// * 出口（n-1）：Listener，无 downstream，只带 cert/key；
    /// * 相邻两段 `hop_id` / `hop_secret` 都不同，且与文档里的派生一致。
    #[tokio::test]
    async fn three_and_four_hop_tunnel_chains_derive_independent_segments() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b, &fixture.c, &fixture.d] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        let uri = "/api/v1/chains";
        let master =
            credentials::master_secret(&fixture.state.db.pool, fixture.state.db.secret_key())
                .await
                .unwrap();

        let topologies: [(usize, Vec<&String>, Vec<i64>); 2] = [
            (
                3,
                vec![&fixture.a, &fixture.b, &fixture.c],
                vec![19401, 19402, 19403],
            ),
            (
                4,
                vec![&fixture.a, &fixture.b, &fixture.c, &fixture.d],
                vec![19501, 19502, 19503, 19504],
            ),
        ];
        for (hops, servers, ports) in topologies {
            let groups: Vec<Value> = servers
                .iter()
                .zip(ports.iter())
                .map(|(server_id, port)| group(None, None, &[group_member(server_id, *port, 0)]))
                .collect();
            let mut body = groups_body(&format!("{hops} 跳隧道"), "1.1.1.1", 443, &groups);
            body["engine"] = json!("tunnel");
            body["protocol"] = json!("tcp");
            body["transport"] = json!("none");
            body["tunnel_security"] = json!("tls");
            let (status, value) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                uri,
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{hops} 跳: {value}");
            assert!(
                value["chain"]["blocked_code"].is_null(),
                "新 Agent 的 {hops} 跳链不能 blocked：{value}"
            );
            let chain_id = value["chain"]["id"].as_str().unwrap().to_string();

            let mut specs: Vec<TunnelSpec> = Vec::with_capacity(hops);
            for (index, server_id) in servers.iter().enumerate() {
                let server = repo::servers::find_by_id(&fixture.state.db.pool, server_id)
                    .await
                    .unwrap();
                let rendered = crate::routes::desired::render(
                    &fixture.state,
                    &server,
                    "https://panel.example.com",
                )
                .await
                .unwrap();
                assert!(
                    rendered.warnings.is_empty(),
                    "{hops} 跳: {:?}",
                    rendered.warnings
                );
                let forward = rendered
                    .forwards
                    .iter()
                    .find(|forward| {
                        forward.id == chains::legacy_forward_id(&chain_id, index as i64)
                    })
                    .unwrap_or_else(|| panic!("{hops} 跳：第 {} 跳必须下发", index));
                let spec = forward.tunnel.as_ref().expect("每一跳都必须带 tunnel 段");
                // 每一跳都是独立加密隧道，绝不是明文 TCP。
                assert_eq!(spec.security, TunnelSecurity::Tls);
                assert!(!spec.hop_secret.is_empty(), "每一跳都必须有 hop_secret");
                assert_eq!(
                    spec.hop_id,
                    format!("{chain_id}:{}", index.max(1)),
                    "hop_id 必须按段编号"
                );

                if index == 0 {
                    assert_eq!(spec.role, TunnelRole::Dialer);
                    assert!(spec.downstream.is_none());
                    assert_eq!(spec.remote, format!("10.0.0.2:{}", ports[1]));
                    assert_eq!(spec.allowed_targets.len(), 2);
                    assert_eq!(spec.allowed_targets[0].host, "10.0.0.2");
                    assert_eq!(spec.allowed_targets[1].host, "1.1.1.1");
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path.ends_with("/tunnel/ca.pem")
                                && file.mode == 0o644),
                        "入口 Dialer 必须拿到 ca.pem: {:?}",
                        rendered.files
                    );
                    assert!(
                        rendered
                            .files
                            .iter()
                            .all(|file| !file.path.ends_with(".pem")
                                || file.path.ends_with("/ca.pem")
                                || file.path.ends_with(&format!("{}.pem", server_id))),
                        "入口只能拿到 CA 与自己的属证书"
                    );
                } else if index + 1 == servers.len() {
                    assert_eq!(spec.role, TunnelRole::Listener);
                    assert!(spec.downstream.is_none());
                    assert!(spec.remote.is_empty());
                    assert_eq!(spec.allowed_targets.len(), 1, "出口白名单只含链目标");
                    assert_eq!(spec.allowed_targets[0].host, "1.1.1.1");
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path == spec.cert_pem_path && file.mode == 0o600),
                        "出口必须拿到属证书（0600）"
                    );
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path == spec.key_pem_path && file.mode == 0o600),
                        "出口必须拿到私钥（0600）"
                    );
                    assert!(
                        rendered
                            .files
                            .iter()
                            .all(|file| !file.path.ends_with("/ca.pem")),
                        "出口不需要 CA: {:?}",
                        rendered.files
                    );
                } else {
                    assert_eq!(spec.role, TunnelRole::Listener);
                    let downstream = spec
                        .downstream
                        .as_ref()
                        .expect("中间跳必须有 downstream（否则会直连目标）");
                    assert_eq!(
                        downstream.remote,
                        format!("10.0.0.{}:{}", index + 2, ports[index + 1])
                    );
                    assert_eq!(
                        downstream.hop_id,
                        format!("{chain_id}:{}", index + 1),
                        "downstream 必须指向下一段的 hop_id"
                    );
                    assert_eq!(
                        spec.allowed_targets.len(),
                        1,
                        "中间跳 Listener 的白名单只含链目标"
                    );
                    assert_eq!(spec.allowed_targets[0].host, "1.1.1.1");
                    assert_eq!(
                        downstream.allowed_targets.len(),
                        2,
                        "downstream 白名单 = [下一跳, 链目标]"
                    );
                    assert_eq!(
                        downstream.allowed_targets[0].host,
                        format!("10.0.0.{}", index + 2)
                    );
                    assert_eq!(downstream.allowed_targets[1].host, "1.1.1.1");
                    // 中间跳既被上一跳连（cert/key），又主动连下一跳（ca.pem）。
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path == spec.cert_pem_path && file.mode == 0o600),
                        "中间跳必须拿到属证书"
                    );
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path == spec.key_pem_path && file.mode == 0o600),
                        "中间跳必须拿到私钥"
                    );
                    assert!(
                        rendered
                            .files
                            .iter()
                            .any(|file| file.path.ends_with("/tunnel/ca.pem")
                                && file.mode == 0o644),
                        "中间跳必须拿到 CA 才能连下一跳: {:?}",
                        rendered.files
                    );
                }
                specs.push(spec.clone());
            }

            // 相邻两段必须用不同的密钥与 hop_id：一段泄漏不影响其它段。
            assert_eq!(
                specs[0].hop_secret, specs[1].hop_secret,
                "入口与本跳共用第 1 段"
            );
            for index in 1..specs.len() - 1 {
                assert_ne!(
                    specs[index].hop_secret,
                    specs[index].downstream.as_ref().unwrap().hop_secret,
                    "中间跳的两段必须独立派生密钥"
                );
                assert_eq!(
                    specs[index].downstream.as_ref().unwrap().hop_secret,
                    specs[index + 1].hop_secret,
                    "上一跳的 downstream 与下一跳 Listener 必须是同一段"
                );
                assert_eq!(
                    specs[index].downstream.as_ref().unwrap().hop_id,
                    specs[index + 1].hop_id
                );
            }
            // 与文档里的派生公式逐段一致。
            for seq in 1..=hops as i64 - 1 {
                let expected = base64::engine::general_purpose::STANDARD
                    .encode(credentials::tunnel_hop_secret(&master, &chain_id, seq));
                let listener_index = usize::try_from(seq).unwrap();
                assert_eq!(
                    specs[listener_index].hop_secret, expected,
                    "第 {seq} 段密钥必须等于 HMAC(master_secret, tunnel/{{chain}}/{{seq}})"
                );
            }
        }

        // UDP 中继只在 2 跳链上实现：3 跳 + udp/both 保存即拒绝。
        let three_hop_udp = vec![
            group(None, None, &[group_member(&fixture.a, 19601, 0)]),
            group(None, None, &[group_member(&fixture.b, 19602, 0)]),
            group(None, None, &[group_member(&fixture.c, 19603, 0)]),
        ];
        let mut body = groups_body("3 跳 UDP", "1.1.1.1", 443, &three_hop_udp);
        body["engine"] = json!("tunnel");
        body["protocol"] = json!("both");
        body["transport"] = json!("none");
        body["tunnel_security"] = json!("tls");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            uri,
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.tunnel_udp_requires_two_hops");
    }

    /// 旧 Agent（协议 < 24）遇到 3+ 跳：保存拒绝、已存链整链不下发并给原因；
    /// 同版本的 2 跳链行为不变（仍然正常下发）。
    #[tokio::test]
    async fn old_agent_rejects_multihop_tunnel_chain_instead_of_downgrading() {
        let fixture = setup().await;
        for server_id in [&fixture.a, &fixture.b, &fixture.c] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        // b 是旧 Agent：tunnel 能力有，但协议低于多跳最低版本，不认识 downstream。
        let old_version = i64::from(pierwave_proto::TUNNEL_MULTIHOP_PROTOCOL_VERSION) - 1;
        repo::servers::update_health(
            &fixture.state.db.pool,
            &fixture.b,
            "0.8.3",
            &repo::servers::HealthSnapshot {
                tunnel_available: Some(true),
                protocol_version: Some(old_version),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let three_hop = vec![
            group(None, None, &[group_member(&fixture.a, 19701, 0)]),
            group(None, None, &[group_member(&fixture.b, 19702, 0)]),
            group(None, None, &[group_member(&fixture.c, 19703, 0)]),
        ];
        let mut body = groups_body("旧 Agent 3 跳", "1.1.1.1", 443, &three_hop);
        body["engine"] = json!("tunnel");
        body["protocol"] = json!("tcp");
        body["transport"] = json!("none");
        body["tunnel_security"] = json!("tls");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "chain.tunnel_multihop_requires_upgrade");
        assert_eq!(
            value["params"]["required"],
            i64::from(pierwave_proto::TUNNEL_MULTIHOP_PROTOCOL_VERSION)
        );
        let servers = value["params"]["servers"].as_array().unwrap();
        assert!(
            servers.iter().any(|server| server == "jp-b"),
            "必须点名旧版本服务器：{value}"
        );
        assert!(
            value["params"]["server"].as_str().unwrap().contains("jp-b"),
            "前端模板用 {{server}}，必须同时提供可插值的字符串：{value}"
        );
        assert_eq!(
            repo::chains::list(&fixture.state.db.pool)
                .await
                .unwrap()
                .len(),
            0,
            "被拒绝的链不能落库"
        );

        // 2 跳链在同样的旧 Agent 上必须照常保存并下发（兼容红线）。
        let two_hop = vec![
            group(None, None, &[group_member(&fixture.a, 19711, 0)]),
            group(None, None, &[group_member(&fixture.c, 19712, 0)]),
        ];
        let mut body = groups_body("旧 Agent 2 跳", "1.1.1.1", 443, &two_hop);
        body["engine"] = json!("tunnel");
        body["protocol"] = json!("tcp");
        body["transport"] = json!("none");
        body["tunnel_security"] = json!("tls");
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let two_hop_id = value["chain"]["id"].as_str().unwrap().to_string();
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered.warnings.is_empty(), "{:?}", rendered.warnings);
        assert!(
            rendered
                .forwards
                .iter()
                .any(|forward| forward.id == chains::legacy_forward_id(&two_hop_id, 0)),
            "2 跳链必须继续下发到旧 Agent"
        );

        // 绕过保存门禁直接写库（模拟历史数据）：渲染时必须整链跳过并给原因。
        let stored = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "历史 3 跳".into(),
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
                            server_id: fixture.a.clone(),
                            listen_port: 19721,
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
                            server_id: fixture.b.clone(),
                            listen_port: 19722,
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
                            server_id: fixture.c.clone(),
                            listen_port: 19723,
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
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered.warnings.iter().any(|warning| {
                warning.contains("历史 3 跳")
                    && warning.contains("Agent 协议版本")
                    && warning.contains("jp-b")
            }),
            "必须给出可读原因：{:?}",
            rendered.warnings
        );
        // 链列表/概览用同一套判定：blocked_code 必须是稳定键。
        let (status, value) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == stored.chain.id.as_str())
            .expect("链仍在列表里");
        assert_eq!(
            item["blocked_code"], "chain.tunnel_multihop_requires_upgrade",
            "{item}"
        );
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| forward.id != chains::legacy_forward_id(&stored.chain.id, 0)),
            "旧 Agent 的 3 跳链绝不能降级下发"
        );
    }

    /// 中间跳的 downstream 推导不出来（下一跳地址为空）时整链不下发并给原因。
    #[tokio::test]
    async fn missing_downstream_skips_the_whole_chain_with_a_reason() {
        let fixture = setup().await;
        // 一台地址为空的服务器：能落库，但绝不能作为隧道对端。
        let (empty, _) = repo::servers::create(&fixture.state.db.pool, "empty-e", "", "external")
            .await
            .unwrap();
        for server_id in [&fixture.a, &empty.id, &fixture.b] {
            set_tunnel_capability(&fixture.state, server_id, Some(true)).await;
        }
        let stored = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "缺下一跳".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "tunnel".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                // Noise 跳过证书材料签发，确保走到推导这一步。
                tunnel_security: "noise".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: fixture.a.clone(),
                            listen_port: 19801,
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
                            server_id: empty.id.clone(),
                            listen_port: 19802,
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
                            server_id: fixture.b.clone(),
                            listen_port: 19803,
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
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered.warnings.iter().any(|warning| {
                warning.contains("缺下一跳")
                    && warning.contains("第 2 跳")
                    && warning.contains("chain.tunnel_downstream_missing")
            }),
            "必须给出「中间跳缺下一跳」的原因：{:?}",
            rendered.warnings
        );
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| forward.id != chains::legacy_forward_id(&stored.chain.id, 0)),
            "缺 downstream 的链不能下发（绝不退化成直连目标）"
        );
    }
    /// 删除被链引用的服务器必须拒绝；历史/手工数据留下的空成员组必须整链阻断。
    ///
    /// 旧行为：删除服务器级联删掉成员，native 链的推导把「没有下一跳」回退成
    /// 直连最终目标，`blocked_reason` 返回 None——3 跳链静默变 2 跳。
    #[tokio::test]
    async fn referenced_server_delete_is_rejected_and_empty_groups_block_native_chains() {
        let fixture = setup().await;
        let new_group = |server_id: &str, seq: i64| repo::chains::NewChainGroup {
            name: None,
            strategy: "round_robin".into(),
            cert_id: None,
            public_port: None,
            use_internal_address: false,
            members: vec![repo::chains::NewChainGroupMember {
                server_id: server_id.to_string(),
                listen_port: 21000 + seq,
                priority: 0,
                weight: 1,
            }],
        };
        let stored = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "三跳 native".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    new_group(&fixture.a, 0),
                    new_group(&fixture.b, 1),
                    new_group(&fixture.c, 2),
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let chain_id = stored.chain.id.clone();

        // 被引用时 DELETE 服务器：409 + 可读原因，链保持不变。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::DELETE,
            &format!("/api/v1/servers/{}", fixture.b),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "server.in_use_by_chain", "{body}");
        assert!(
            body["error"].as_str().unwrap().contains("链"),
            "必须说明为什么不能删：{body}"
        );
        let intact = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(intact.groups.len(), 3);
        assert_eq!(
            intact.groups[1].members.len(),
            1,
            "被拒绝的删除不能级联删成员"
        );

        // 模拟历史数据 / 手工改库：直接级联删掉中间服务器，留下空成员组。
        repo::servers::delete(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();
        let broken = repo::chains::find_by_id(&fixture.state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(broken.groups[1].members.len(), 0, "空组必须保留给视图解释");
        let reason = chains::blocked_reason(&broken.chain, &broken.groups, &HashMap::new(), 0)
            .expect("空成员组必须给出 blocked 原因");
        assert_eq!(reason.code, "chain.group_empty");

        // 期望态：不给入口服务器下发那条「直连目标」的降级链。
        let server_a = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server_a, "https://panel.example.com")
                .await
                .unwrap();
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("三跳 native")
                    && warning.contains("chain.group_empty")),
            "必须给出整链阻断原因：{:?}",
            rendered.warnings
        );
        assert!(
            rendered
                .forwards
                .iter()
                .all(|forward| !forward.id.starts_with(&format!("chain-{chain_id}-"))),
            "空成员组的链不能下发任何一跳"
        );
    }

    /// enabled + 0 组：blocked（chain.groups_missing）+ 不下发 + warning；
    /// disabled + 0 组：不 blocked，也不参与下发（列表里没有它）。
    #[tokio::test]
    async fn zero_group_chain_is_blocked_only_when_enabled() {
        let fixture = setup().await;
        let create = |name: &str, enabled: bool| repo::chains::NewChain {
            name: name.into(),
            target_host: "1.1.1.1".into(),
            target_port: 443,
            enabled,
            engine: "native".into(),
            protocol: "tcp".into(),
            proxy_protocol: false,
            transport: "none".into(),
            tunnel_security: "tls".into(),
            groups: Vec::new(),
        };
        let enabled_chain = repo::chains::create(&fixture.state.db.pool, create("启用空链", true))
            .await
            .unwrap();
        let disabled_chain =
            repo::chains::create(&fixture.state.db.pool, create("停用空链", false))
                .await
                .unwrap();

        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let items = body["items"].as_array().unwrap();
        let enabled_view = items
            .iter()
            .find(|item| item["id"] == enabled_chain.chain.id.as_str())
            .expect("启用的空链必须出现在列表里");
        assert_eq!(
            enabled_view["blocked_code"], "chain.groups_missing",
            "enabled + 0 组必须是 blocked：{enabled_view}"
        );
        let disabled_view = items
            .iter()
            .find(|item| item["id"] == disabled_chain.chain.id.as_str())
            .expect("停用的空链也必须出现在列表里");
        assert!(
            disabled_view["blocked_code"].is_null(),
            "用户停用的链不算 blocked：{disabled_view}"
        );
        assert_eq!(
            repo::chains::count_blocked(&fixture.state.db.pool, repo::now())
                .await
                .unwrap(),
            1,
            "概览计数只算启用的空链"
        );

        // 期望态：启用的空链整链跳过并写 warning；停用链根本不进列表。
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let rendered =
            crate::routes::desired::render(&fixture.state, &server, "https://panel.example.com")
                .await
                .unwrap();
        assert!(rendered.forwards.is_empty(), "0 组链不能下发任何一跳");
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("启用空链")
                    && warning.contains("chain.groups_missing")),
            "必须写清楚整链未下发的原因：{:?}",
            rendered.warnings
        );
        assert!(
            rendered
                .warnings
                .iter()
                .all(|warning| !warning.contains("停用空链")),
            "停用的链不参与下发，也不该被报成失败：{:?}",
            rendered.warnings
        );
    }

    /// 并发建链：端口分配 + 插入必须是同一个 BEGIN IMMEDIATE 事务。
    ///
    /// 旧行为（只有查冲突 + 各自插入）在并发下会把两条链的中间跳写到同一
    /// `(server_id, listen_port)`；迁移 0047 的唯一索引会拒绝其中一条。
    #[tokio::test]
    async fn concurrent_chain_creates_never_share_a_member_port() {
        let fixture = setup().await;
        let body = |name: &str, entry_port: i64| {
            json!({
                "name": name,
                "target_host": "1.1.1.1",
                "target_port": 443,
                "groups": [
                    {"members": [{"server_id": fixture.a, "listen_port": entry_port}]},
                    {"members": [{"server_id": fixture.b}]},
                ],
            })
        };

        for round in 0..10_i64 {
            let first = body(&format!("并发 A{round}"), 24000 + round * 2);
            let second = body(&format!("并发 B{round}"), 24001 + round * 2);
            let (first, second) = tokio::join!(
                request(
                    &fixture.app,
                    Some(&fixture.cookie),
                    Method::POST,
                    "/api/v1/chains",
                    Some(first),
                ),
                request(
                    &fixture.app,
                    Some(&fixture.cookie),
                    Method::POST,
                    "/api/v1/chains",
                    Some(second),
                ),
            );
            assert_eq!(first.0, StatusCode::OK, "round {round} A: {}", first.1);
            assert_eq!(second.0, StatusCode::OK, "round {round} B: {}", second.1);
            let first_port = first.1["chain"]["groups"][1]["members"][0]["listen_port"]
                .as_i64()
                .unwrap();
            let second_port = second.1["chain"]["groups"][1]["members"][0]["listen_port"]
                .as_i64()
                .unwrap();
            assert_ne!(
                first_port, second_port,
                "round {round} 两条链在同一台服务器上必须分到不同端口"
            );
        }

        let duplicates: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM (
                SELECT server_id, listen_port
                  FROM chain_group_members
                 GROUP BY server_id, listen_port
                HAVING COUNT(*) > 1
             )",
        )
        .fetch_one(&fixture.state.db.pool)
        .await
        .unwrap();
        assert_eq!(duplicates, 0, "并发建链不能留下重复 (server, port)");
    }

    /// 8 个并发建链（SQLite 连接池上限也是 8）：写事务不能把池占满后再向
    /// 池里要第二条连接做端口校验，否则所有请求一起卡到 busy_timeout（约 10s）。
    /// 写事务准入信号量与连接池配合后应在远低于 10s 内全部成功。
    #[tokio::test]
    async fn eight_concurrent_chain_creates_do_not_exhaust_the_connection_pool() {
        let fixture = setup().await;
        let start = std::time::Instant::now();
        let requests = (0..8_i64).map(|index| {
            let app = &fixture.app;
            let cookie = &fixture.cookie;
            let body = groups_body(
                &format!("并发建链-{index}"),
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 26000 + index, 0)],
                )],
            );
            async move {
                request(
                    app,
                    Some(cookie),
                    Method::POST,
                    "/api/v1/chains",
                    Some(body),
                )
                .await
            }
        });
        let results = tokio::time::timeout(
            std::time::Duration::from_secs(6),
            futures_util::future::join_all(requests),
        )
        .await
        .expect("8 个并发建链不能因连接池耗尽卡 10 秒");
        for (status, body) in results {
            assert_eq!(status, StatusCode::OK, "并发建链失败: {body}");
        }
        assert!(
            start.elapsed() < std::time::Duration::from_secs(6),
            "并发建链耗时过长: {:?}",
            start.elapsed()
        );
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chains")
            .fetch_one(&fixture.state.db.pool)
            .await
            .unwrap();
        assert_eq!(total, 8, "8 个并发请求都必须落库");
    }

    /// chain 写路径接入同一 write_apply 合并窗口：同一服务器的两次建链只下发
    /// 一次（版本 +1），不是「保存即下发」的 2 次。
    #[tokio::test]
    async fn chain_writes_inside_the_window_coalesce_into_one_apply() {
        use pierwave_proto::MasterMessage;

        let mut fixture = setup().await;
        let state = fixture
            .state
            .clone()
            .with_write_apply_window(std::time::Duration::from_millis(400));
        fixture.state = state;
        fixture.app = crate::app::router(fixture.state.clone());
        let mut subscription = fixture.state.hub.subscribe(&fixture.a);

        let body = |name: &str, port: i64| {
            groups_body(
                name,
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, port, 0)],
                )],
            )
        };
        let (first, second) = tokio::join!(
            request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body("合并链 A", 26200)),
            ),
            request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::POST,
                "/api/v1/chains",
                Some(body("合并链 B", 26201)),
            ),
        );
        assert_eq!(first.0, StatusCode::OK, "unexpected: {}", first.1);
        assert_eq!(first.1["apply_pending"], true, "无 Agent ACK：{}", first.1);
        assert_eq!(second.0, StatusCode::OK, "unexpected: {}", second.1);

        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("应收到一次合并后的期望态");
        match message.expect("hub 通道不应关闭") {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.forwards.len(), 2, "合并后的期望态包含两条链的转发");
            }
            other => panic!("expected desired state, got {other:?}"),
        }
        let version: i64 = sqlx::query_scalar("SELECT config_version FROM servers WHERE id = ?")
            .bind(&fixture.a)
            .fetch_one(&fixture.state.db.pool)
            .await
            .unwrap();
        assert_eq!(version, 1, "两次建链只应触发一次 apply / 版本只 +1");
        let extra = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            subscription.receiver.recv(),
        )
        .await;
        assert!(extra.is_err(), "窗口内两次写入不能下发两次: {extra:?}");
    }

    /// 链列表的可用率列 + 详情趋势接口：
    /// * 没有探样本 → null（前端 `—`），不是 0；
    /// * 样本足够 → 1 - SUM(failures)/SUM(attempts)；
    /// * 样本不足 → null；
    /// * 趋势点按 5 分钟桶给出 loss，不套 24h 门槛。
    #[tokio::test]
    async fn chain_availability_is_null_without_samples_and_weighted_by_attempts() {
        let fixture = setup().await;
        let now = repo::now();

        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(chain_body("avail", "1.1.1.1", 443, &[(&fixture.a, 9001)])),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        let forward_id = chains::forward_id(&chain_id, 0, &fixture.a, 1);

        // 没有任何探测：列表与详情都必须输出 null。
        let (_, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(list["availability_threshold_percent"], 99.0);
        assert!(
            list["items"][0]["availability_24h"].is_null(),
            "没有样本必须是 null（前端 —）：{list}"
        );
        assert!(list["items"][0]["loss_24h"].is_null());
        assert_eq!(list["items"][0]["probe_attempts_24h"], 0);

        // 两个 5 分钟桶：400 次探测、1 次失败 → 99.75% / 0.25%。
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            now - 600,
            &fixture.a,
            &forward_id,
            200,
            0,
        )
        .await
        .unwrap();
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            now - 300,
            &fixture.a,
            &forward_id,
            200,
            1,
        )
        .await
        .unwrap();

        let (_, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        let item = &list["items"][0];
        let availability = item["availability_24h"].as_f64().unwrap();
        assert!((availability - 0.9975).abs() < 1e-9, "{item}");
        assert!((item["loss_24h"].as_f64().unwrap() - 0.0025).abs() < 1e-9);
        assert_eq!(item["probe_attempts_24h"], 400);
        assert!(
            (item["groups"][0]["members"][0]["availability_24h"]
                .as_f64()
                .unwrap()
                - 0.9975)
                .abs()
                < 1e-9,
            "成员的可用率也要带出来：{item}"
        );

        let (status, trend) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            &format!("/api/v1/chains/{chain_id}/availability?hours=24"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{trend}");
        assert_eq!(trend["summary"]["attempts"], 400);
        assert_eq!(trend["summary"]["failures"], 1);
        assert!((trend["summary"]["availability"].as_f64().unwrap() - 0.9975).abs() < 1e-9);
        let points = trend["points"].as_array().unwrap();
        assert_eq!(points.len(), 2, "{trend}");
        assert!((points[1]["loss"].as_f64().unwrap() - 0.005).abs() < 1e-9);
        assert_eq!(trend["policy"]["threshold_percent"], 99.0);
        assert_eq!(trend["policy"]["streak"], 3);

        // 样本不足：另一条链只有 10 次探测 → 仍是 null，不是 100%。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(chain_body(
                "avail-small",
                "1.1.1.1",
                443,
                &[(&fixture.b, 9002)],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let small_chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        let small_forward_id = chains::forward_id(&small_chain_id, 0, &fixture.b, 1);
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            now - 60,
            &fixture.b,
            &small_forward_id,
            10,
            10,
        )
        .await
        .unwrap();
        let (_, list) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        let small = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == json!(small_chain_id))
            .unwrap();
        assert!(
            small["availability_24h"].is_null(),
            "样本不足必须是 null，不能显示 0% 或 100%：{small}"
        );
        assert!(small["loss_24h"].is_null());
        assert_eq!(small["probe_attempts_24h"], 10);
    }

    /// PROXY v2 只对真正连目标的最后一跳有意义；多跳链已在校验层拒绝，
    /// 单跳时开关直接落在唯一一跳上。
    #[test]
    fn proxy_protocol_only_applies_to_the_single_hop() {
        let mut chain = test_chain("c-proxy");
        chain.proxy_protocol = true;
        let single = vec![test_group(
            "c-proxy",
            0,
            "round_robin",
            &[("srv-a", "10.0.0.1", 9001, 0)],
        )];
        let derived = derive_forwards(&chain, &single).unwrap();
        assert_eq!(derived.len(), 1);
        assert!(derived[0].1.proxy_protocol, "单跳链必须写头");
        assert_eq!(derived[0].1.target_host, chain.target_host);

        // 关闭开关时报文逐字节不变（升级前行为）。
        let mut off = chain.clone();
        off.proxy_protocol = false;
        let derived = derive_forwards(&off, &single).unwrap();
        assert!(derived.iter().all(|(_, forward)| !forward.proxy_protocol));

        // 多跳 + 开关 = 整链 blocked，不静默下发（落地只会看到上一跳地址）。
        let multi = vec![
            test_group(
                "c-proxy",
                0,
                "round_robin",
                &[("srv-a", "10.0.0.1", 9001, 0)],
            ),
            test_group(
                "c-proxy",
                1,
                "round_robin",
                &[("srv-b", "10.0.0.2", 9002, 0)],
            ),
        ];
        let reason = chains::blocked_reason(&chain, &multi, &HashMap::new(), 0)
            .expect("多跳 + PROXY 必须 blocked");
        assert_eq!(reason.code, "chain.proxy_protocol_requires_single_hop");
    }

    /// 链保存：旧 Agent（最后一跳）/ UDP / 非 native 都拒绝；历史配置列表 blocked。
    #[tokio::test]
    async fn proxy_protocol_chain_requires_final_hop_agent_28_and_tcp() {
        let fixture = setup().await;
        let Fixture {
            app,
            state,
            cookie,
            a,
            ..
        } = fixture;
        async fn set_version(state: &AppState, server_id: &str, version: i64) {
            repo::servers::update_health(
                &state.db.pool,
                server_id,
                "0.9.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: Some(version),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        // 单跳链：PROXY v2 只允许这种形态。
        let body = |extra: Value| {
            let mut body = groups_body(
                "proxy-chain",
                "1.1.1.1",
                443,
                &[group(None, None, &[group_member(&a, 9001, 0)])],
            );
            body["proxy_protocol"] = json!(true);
            if let Value::Object(extra) = extra {
                for (key, value) in extra {
                    body[key] = value;
                }
            }
            body
        };

        // 最后一跳 Agent 27：保存 400，错误码明确。
        set_version(&state, &a, 27).await;
        let (status, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body(json!({}))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(
            response["code"],
            "chain.proxy_protocol_requires_agent_upgrade"
        );
        assert_eq!(response["params"]["required"], 28);

        // 最后一跳 Agent 28，但 both / realm：分别被协议与引擎门禁拒绝。
        set_version(&state, &a, 28).await;
        let (status, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body(json!({"protocol": "both"}))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(response["code"], "chain.proxy_protocol_requires_tcp");

        let (status, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body(json!({"engine": "realm"}))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(response["code"], "chain.proxy_protocol_requires_native");

        // TCP + native + 单跳 + Agent 28：保存成功，开关落库并平铺到响应。
        let (status, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body(json!({}))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        assert_eq!(response["chain"]["proxy_protocol"], true);
        let chain_id = response["chain"]["id"].as_str().unwrap().to_string();

        // 历史配置遇到最后一跳旧 Agent：列表 blocked，但开关不能降级。
        set_version(&state, &a, 27).await;
        let (status, response) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/chains", None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        let chain = response["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == chain_id.as_str())
            .expect("链必须仍在列表里");
        assert_eq!(
            chain["blocked_code"],
            "chain.proxy_protocol_requires_agent_upgrade"
        );
        assert_eq!(chain["proxy_protocol"], true, "开关不能被静默改回 false");
    }

    /// 多跳链拒绝开启 PROXY v2；历史多跳 + 开关键整链 blocked、不下发。
    #[tokio::test]
    async fn proxy_protocol_on_multi_hop_chains_is_rejected_and_blocked() {
        let fixture = setup().await;
        let Fixture {
            app,
            state,
            cookie,
            a,
            b,
            ..
        } = fixture;
        for server_id in [&a, &b] {
            repo::servers::update_health(
                &state.db.pool,
                server_id,
                "0.9.0",
                &repo::servers::HealthSnapshot {
                    protocol_version: Some(28),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let multi = || {
            let mut body = groups_body(
                "multi-proxy",
                "1.1.1.1",
                443,
                &[
                    group(None, None, &[group_member(&a, 9001, 0)]),
                    group(None, None, &[group_member(&b, 9002, 0)]),
                ],
            );
            body["proxy_protocol"] = json!(true);
            body
        };

        // 写路径：多跳 + 开关 = 400，错误码能直接指导用户改成单跳。
        let (status, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(multi()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(response["code"], "chain.proxy_protocol_requires_single_hop");
        assert_eq!(response["params"]["hops"], 2);

        // 历史 / 手工改库：已有 2 跳 + proxy_protocol=true。
        let stored = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "历史多跳 PROXY".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: true,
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
                            server_id: a.clone(),
                            listen_port: 9101,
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
                            server_id: b.clone(),
                            listen_port: 9102,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
            },
        )
        .await
        .unwrap();
        let (status, response) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/chains", None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        let view = response["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == stored.chain.id.as_str())
            .expect("历史链必须仍在列表里");
        assert_eq!(
            view["blocked_code"],
            "chain.proxy_protocol_requires_single_hop"
        );
        assert_eq!(view["proxy_protocol"], true, "开关不能被静默改回 false");

        // 下发：整链跳过并写 warning，绝不带着「假的真实来源」下发。
        let server = repo::servers::find_by_id(&state.db.pool, &a).await.unwrap();
        let rendered = crate::routes::desired::render(&state, &server, "https://panel.example.com")
            .await
            .unwrap();
        assert!(
            rendered.forwards.iter().all(|forward| !forward
                .id
                .starts_with(&format!("chain-{}-", stored.chain.id))),
            "历史多跳 PROXY 链不能下发任何一跳"
        );
        assert!(
            rendered
                .warnings
                .iter()
                .any(|warning| warning.contains("历史多跳 PROXY")
                    && warning.contains("chain.proxy_protocol_requires_single_hop")),
            "必须写清楚整链阻断原因：{:?}",
            rendered.warnings
        );
    }

    /// B8：同一组里 `priority` 相等的两台成员，`/chains` 列表、期望态推导
    /// （`derive_forwards`）与 chain-health 的入口 / 出口 / 第一目标必须选中
    /// 同一台（`(priority, server_id)` 升序），不能一个按插入顺序、一个按 id。
    #[tokio::test]
    async fn equal_priority_representatives_agree_across_views() {
        let f = setup().await;
        let pool = &f.state.db.pool;
        // 组 0 用 (c, d)，组 1 用 (a, b)；按 id **降序**插入，让 rowid 顺序
        // 与 server_id 顺序相反，旧实现必定在这里选出不同的代表成员。
        let mut entry_ids = [f.c.clone(), f.d.clone()];
        entry_ids.sort();
        entry_ids.reverse();
        let mut exit_ids = [f.a.clone(), f.b.clone()];
        exit_ids.sort();
        exit_ids.reverse();
        let expected_entry = entry_ids[1].clone();
        let expected_exit = exit_ids[1].clone();

        let body = groups_body(
            "等优先级",
            "target.example",
            443,
            &[
                group(
                    None,
                    None,
                    &[
                        group_member(&entry_ids[0], 21_001, 0),
                        group_member(&entry_ids[1], 21_002, 0),
                    ],
                ),
                group(
                    None,
                    None,
                    &[
                        group_member(&exit_ids[0], 21_003, 0),
                        group_member(&exit_ids[1], 21_004, 0),
                    ],
                ),
            ],
        );
        let (status, chain) = request(
            &f.app,
            Some(&f.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {chain}");
        let chain_id = chain["chain"]["id"].as_str().unwrap().to_string();

        // 视图 1：/chains 列表（groups[].members 已按 (priority, server_id) 排序）。
        let (status, list) =
            request(&f.app, Some(&f.cookie), Method::GET, "/api/v1/chains", None).await;
        assert_eq!(status, StatusCode::OK, "body: {list}");
        let view = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == chain_id)
            .expect("新链必须在列表里");
        assert_eq!(view["groups"][0]["members"][0]["server_id"], expected_entry);
        assert_eq!(view["groups"][1]["members"][0]["server_id"], expected_exit);

        // 视图 2：期望态推导（目标顺序与代表成员）。
        let stored = repo::chains::find_by_id(pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        let derived = derive_forwards(&stored.chain, &stored.groups).unwrap();
        let first = derived
            .iter()
            .find(|(server_id, _)| *server_id == expected_entry)
            .expect("代表成员必须被推导");
        assert_eq!(
            first
                .1
                .targets
                .first()
                .map(|target| target.server_id.as_str()),
            Some(expected_exit.as_str()),
            "下一组的代表成员必须与 /chains 一致"
        );

        // 视图 3：chain-health 的入口 / 出口。
        let (status, body) = request(
            &f.app,
            Some(&f.cookie),
            Method::GET,
            "/api/v1/overview/chain-health?hours=1&bucket=900",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let health = body["chains"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == chain_id)
            .expect("新链必须在 chain-health 里");
        assert_eq!(health["entry"]["server_id"], expected_entry);
        assert_eq!(health["exit"]["server_id"], expected_exit);
    }

    /// 链列表状态列与 chain-health / 总览必须同一口径：入口整组离线是
    /// blocked（不是「正常」），均衡类掉一台是 degraded，对不可测引擎是
    /// unknown；总览计数与列表 status.kind 逐条对齐。
    #[tokio::test]
    async fn chain_list_status_matches_chain_health_and_overview_counts() {
        let mut fixture = setup().await;
        // 测试里不会等 30 秒缓存过期：把 chain-health 缓存 TTL 调成 0，
        // 让每次读取都按当前服务器状态重建。
        fixture.state.chain_health =
            crate::state::ChainHealthCache::with_ttl(std::time::Duration::ZERO);
        fixture.app = crate::app::router(fixture.state.clone());
        for server in [&fixture.a, &fixture.b, &fixture.c] {
            repo::servers::mark_online(&fixture.state.db.pool, server)
                .await
                .unwrap();
        }

        // 一台多成员入口组：两台都在线 → 缺样本的 degraded（数据质量口径）。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "状态链",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[
                        group_member(&fixture.a, 27101, 0),
                        group_member(&fixture.b, 27102, 0),
                    ],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["status"]["kind"], "degraded", "{body}");
        assert_eq!(body["chain"]["status"]["cause"], "no_samples", "{body}");

        // 不可测引擎（realm）且节点在线 → unknown / unmeasurable。
        let realm = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "不可测链".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                proxy_protocol: false,
                groups: vec![repo::chains::NewChainGroup {
                    name: None,
                    strategy: "round_robin".into(),
                    cert_id: None,
                    public_port: None,
                    use_internal_address: false,
                    members: vec![repo::chains::NewChainGroupMember {
                        server_id: fixture.c.clone(),
                        listen_port: 27103,
                        priority: 0,
                        weight: 1,
                    }],
                }],
            },
        )
        .await
        .unwrap();

        let list = || async {
            let (status, body) = request(
                &fixture.app,
                Some(&fixture.cookie),
                Method::GET,
                "/api/v1/chains",
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "chains: {body}");
            body
        };
        let body = list().await;
        let find = |body: &Value, id: &str| {
            body["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == id)
                .unwrap()
                .clone()
        };
        let item = find(&body, &chain_id);
        assert_eq!(item["status"]["kind"], "degraded", "{item}");
        let realm_item = find(&body, &realm.chain.id);
        assert_eq!(realm_item["status"]["kind"], "unknown", "{realm_item}");
        assert_eq!(
            realm_item["status"]["cause"], "unmeasurable",
            "{realm_item}"
        );

        // 入口组掉一台（仍有在线成员）→ degraded / node_offline，不再是旧
        // forward_status.degraded 布尔导致的「正常」。
        repo::servers::mark_offline(&fixture.state.db.pool, &fixture.b)
            .await
            .unwrap();
        let body = list().await;
        let item = find(&body, &chain_id);
        assert_eq!(item["status"]["kind"], "degraded", "{item}");
        assert_eq!(item["status"]["cause"], "node_offline", "{item}");

        // 入口组全部离线 → blocked，并与总览 blocked 计数一致。
        repo::servers::mark_offline(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        let body = list().await;
        let item = find(&body, &chain_id);
        assert_eq!(item["status"]["kind"], "blocked", "{item}");
        assert_eq!(item["status"]["cause"], "node_offline", "{item}");
        let list_blocked = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["status"]["kind"] == "blocked")
            .count() as i64;
        let list_degraded = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["status"]["kind"] == "degraded")
            .count() as i64;
        let (status, overview) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/overview?days=7",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "overview: {overview}");
        assert_eq!(
            overview["chains"]["blocked"].as_i64().unwrap(),
            list_blocked,
            "总览 blocked 必须等于列表 status.kind=blocked 的条数"
        );
        assert_eq!(
            overview["chains"]["degraded"].as_i64().unwrap(),
            list_degraded,
            "总览 degraded 必须等于列表 status.kind=degraded 的条数"
        );
        assert_eq!(list_blocked, 1, "只有入口全离线的状态链被阻断");
    }

    /// 链写入必须丢掉 chain-health 的 30s 缓存：否则先访问过链列表（空缓存）
    /// 再建链，下一次列表/总览仍读旧的空结果，状态列直接消失。
    #[tokio::test]
    async fn chain_create_invalidates_the_chain_health_cache() {
        let fixture = setup().await;
        repo::servers::mark_online(&fixture.state.db.pool, &fixture.a)
            .await
            .unwrap();
        // 预热缓存（此时还没有链）。
        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["items"].as_array().unwrap().is_empty());

        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::POST,
            "/api/v1/chains",
            Some(groups_body(
                "缓存失效链",
                "1.1.1.1",
                443,
                &[group(
                    None,
                    Some("round_robin"),
                    &[group_member(&fixture.a, 27201, 0)],
                )],
            )),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["status"]["kind"], "degraded", "{body}");

        let (status, body) = request(
            &fixture.app,
            Some(&fixture.cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == chain_id.as_str())
            .expect("新建的链必须在列表里");
        assert_eq!(
            item["status"]["kind"], "degraded",
            "链写入后的列表必须立即重建 status，不能读预热时的空缓存: {item}"
        );
    }
}
