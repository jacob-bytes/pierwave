//! 单跳端口转发管理（管理员；协议支持 tcp / udp / both）。
//!
//! 契约：`GET/POST /api/v1/servers/{id}/forwards`、`PATCH/DELETE /api/v1/forwards/{id}`。
//!
//! * 字段校验（端口范围、目标地址、保留端口）走 `pierwave_domain::forwards`；
//! * 端口冲突需要查库：同服务器内的节点端口、其它转发端口；
//! * 每次写操作都标脏并立即下发一次，转发规则不必等 30 秒去抖；
//! * 运行时状态来自 Agent 心跳缓存（`forward_status`），列表里合并成 `runtime`。

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::{Server, UserForwardView};
use pierwave_domain::port_policy::PortPolicy;
use pierwave_domain::{engine, forwards, protocol, repo};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub(crate) async fn load_server(state: &AppState, id: &str) -> AppResult<Server> {
    repo::servers::find_by_id(&state.db.pool, id)
        .await
        .map_err(|e| match e.downcast_ref::<sqlx::Error>() {
            Some(sqlx::Error::RowNotFound) => {
                AppError::not_found("server.not_found", None, "资源不存在")
            }
            _ => AppError::Internal(e),
        })
}

async fn load_forward(state: &AppState, id: &str) -> AppResult<pierwave_domain::models::Forward> {
    repo::forwards::find_by_id(&state.db.pool, id)
        .await?
        .ok_or_else(|| AppError::not_found("forward.not_found", None, "资源不存在"))
}

/// 并发下仍可能撞 `UNIQUE(server_id, listen_port)`：翻译成 400 中文而不是 500。
fn map_port_conflict(error: anyhow::Error, port: i64, name: &str) -> AppError {
    let message = format!("{error:#}");
    if message.contains("UNIQUE constraint failed: forwards.server_id, forwards.listen_port") {
        AppError::coded(
            "forward.port_conflict_forward",
            Some(json!({ "port": port, "name": name })),
            format!("监听端口 {port} 已被其它转发规则占用"),
        )
    } else {
        AppError::Internal(error)
    }
}

/// tunnel 引擎必须带链上下文（hop_id / 证书 / 对端），独立转发表没有这些字段。
fn ensure_tunnel_not_standalone(engine_name: &str) -> AppResult<()> {
    if !engine::is_tunnel(engine_name) {
        return Ok(());
    }
    Err(AppError::coded(
        "forward.tunnel_requires_chain",
        Some(json!({ "engine": engine::TUNNEL })),
        "tunnel 引擎只能用于链，不能创建独立转发",
    ))
}

/// nftables 规则只能保存到「明确支持 nftables」的服务器。
///
/// 旧 Agent 收到 `engine = nftables` 会因为不认识的枚举值导致整份期望态解析失败，
/// 所以这里必须在写路径挡住；未知能力（离线 / 旧 Agent）也按不支持处理。
fn ensure_nftables_supported(server: &Server, engine_name: &str) -> AppResult<()> {
    if !engine::is_nftables(engine_name) || server.nftables_available == Some(true) {
        return Ok(());
    }
    let (code, message) = if server.nftables_available == Some(false) {
        (
            "forward.nftables_unavailable",
            format!(
                "服务器「{}」没有可用的 nftables（需要安装 nft 并以 root 运行）",
                server.name
            ),
        )
    } else {
        (
            "forward.nftables_unavailable",
            format!(
                "服务器「{}」尚未上报 nftables 能力，请等 Agent 上线后重试",
                server.name
            ),
        )
    };
    Err(AppError::coded(
        code,
        Some(json!({
            "server_id": server.id,
            "server_name": server.name,
            "available": server.nftables_available,
        })),
        message,
    ))
}

/// 同一服务器内的端口占用检查，顺序固定：
/// 1. 节点端口（含停用节点）；
/// 2. 其它转发规则（含停用规则）。
/// 3. 其它链的成员监听端口（链与转发共用同一台服务器的端口空间）。
///
/// 保留端口在调用前已单独检查，所以这里不会把 22 / 10085 误报成「被节点占用」。
///
/// `reveal_holder` 仅管理员路径为 `true`（返回占用的节点 / 转发 / 链名称用于
/// 排障）；成员自助路径为 `false`，统一返回不含 holder 名称 / id / 目标的
/// 通用 409 `forward.port_conflict`，避免通过重新启用规则探测别人的规则名。
async fn ensure_port_available(
    state: &AppState,
    server: &Server,
    listen_port: i64,
    exclude_forward_id: Option<&str>,
    reveal_holder: bool,
) -> AppResult<()> {
    let server_id = server.id.as_str();
    let generic = |server: &Server| {
        AppError::conflict(
            "forward.port_conflict",
            Some(json!({
                "port": listen_port,
                "server_id": &server.id,
                "server_name": &server.name,
            })),
            format!(
                "监听端口 {listen_port} 已被占用，请换一个端口 / listen port {listen_port} is already in use; choose another port"
            ),
        )
    };
    if let Some(node) = repo::nodes::find_by_port(&state.db.pool, server_id, listen_port).await? {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::coded(
            "forward.port_conflict_node",
            Some(json!({
                "port": listen_port,
                "node": node.name,
                "node_id": node.id,
                "node_tag": node.tag,
            })),
            format!(
                "监听端口 {listen_port} 与节点「{}」（tag {}）的端口冲突",
                node.name, node.tag
            ),
        ));
    }
    if let Some(forward) = repo::forwards::find_by_listen_port(
        &state.db.pool,
        server_id,
        listen_port,
        exclude_forward_id,
    )
    .await?
    {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::coded(
            "forward.port_conflict_forward",
            Some(json!({
                "port": listen_port,
                "name": forward.name,
                "id": forward.id,
            })),
            format!(
                "监听端口 {listen_port} 已被转发规则「{}」占用",
                forward.name
            ),
        ));
    }
    if let Some(conflict) =
        repo::chains::find_member_port_conflict(&state.db.pool, server_id, listen_port, None)
            .await?
    {
        if !reveal_holder {
            return Err(generic(server));
        }
        return Err(AppError::coded(
            "chain.port_conflict_hop",
            Some(json!({
                "port": listen_port,
                "chain_id": conflict.chain_id,
                "name": conflict.chain_name,
                "seq": conflict.seq + 1,
                "server_id": server_id,
                "server_name": &server.name,
            })),
            format!(
                "监听端口 {listen_port} 已被服务器「{}」上的链「{}」第 {} 组占用",
                server.name,
                conflict.chain_name,
                conflict.seq + 1
            ),
        ));
    }
    Ok(())
}

fn is_ip_literal(host: &str) -> bool {
    let trimmed = host.trim();
    let bare = trimmed
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(trimmed);
    bare.parse::<std::net::IpAddr>().is_ok()
}

/// 本服务器「同机」地址集合：`address`、`internal_address`、最近上报的全部
/// 网卡地址，以及 `address` 是域名时的解析结果（缓存，不阻塞保存）。
async fn server_local_hosts(state: &AppState, server: &Server) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        let host = raw.trim();
        if !host.is_empty() {
            hosts.push(host.to_string());
        }
    };
    push(&server.address);
    if let Some(internal) = server.internal_address.as_deref() {
        push(internal);
    }
    for interface in crate::nic::parse_interfaces(&server.interfaces_json) {
        for address in interface.addresses {
            push(&address);
        }
    }
    let address = server.address.trim();
    if !address.is_empty() && !is_ip_literal(address) {
        if let crate::target_guard::Resolved::Addresses(addresses) =
            state.target_guard.resolve(address, 0, false).await
        {
            for ip in addresses {
                push(&ip.to_string());
            }
        }
    }
    hosts.sort();
    hosts.dedup();
    hosts
}

/// 转发自连校验：除了既有「通配监听 + 回环地址同端口」判断外，目标命中
/// 本服务器 `address` / `internal_address` / 网卡 IP（或目标域名解析到这些
/// 地址）且端口相同也会拒绝，返回既有稳定错误码 `forward.self_loop`。
///
/// 管理员转发与成员自助转发共用这一份地址推断。端口不同时直接放行，不做
/// 任何 DNS 解析；解析失败不阻止保存（管理员仍可填写解析失败的主机名，
/// 成员写路径的解析失败已由 `ensure_member_target_allowed` 提前拒绝）。
pub(crate) async fn ensure_forward_not_self_loop(
    state: &AppState,
    server: &Server,
    listen_port: i64,
    target_host: &str,
    target_port: i64,
) -> AppResult<()> {
    if listen_port != target_port {
        return Ok(());
    }
    let locals = server_local_hosts(state, server).await;
    forwards::ensure_not_self_loop_with_locals(
        "0.0.0.0",
        listen_port,
        target_host,
        target_port,
        &locals,
    )?;
    if !is_ip_literal(target_host) {
        if let crate::target_guard::Resolved::Addresses(addresses) = state
            .target_guard
            .resolve(target_host, target_port, false)
            .await
        {
            for address in addresses {
                forwards::ensure_not_self_loop_with_locals(
                    "0.0.0.0",
                    listen_port,
                    &address.to_string(),
                    target_port,
                    &locals,
                )?;
            }
        }
    }
    Ok(())
}

/// forward 写路径统一入口：标脏、进入同一个合并队列并等待结果。
///
/// 和节点 / 出站 / 路由同一条 `desired::write_apply` 路径：同一台服务器在
/// 2.5 秒窗口内的多次 forward/chain 写入只渲染、下发一次。写库已提交后
/// apply 失败收敛成 200 + `applied=false`，保留队列重试，不再让调用方以为
/// 保存失败而重复写入。
pub(crate) async fn write_apply_change(
    state: &AppState,
    headers: &HeaderMap,
    server: &Server,
    action: &str,
) -> AppResult<super::desired::ApplyConfirmation> {
    let confirmation = super::desired::write_apply_lenient(state, headers, &server.id).await?;
    if !confirmation.applied {
        tracing::error!(
            server = %server.name,
            action,
            apply_status = ?confirmation.apply_status,
            apply_error = ?confirmation.apply_error,
            "转发规则变更已保存，但应用失败（已保留重试） / forward change saved but apply failed; retry retained"
        );
    }
    Ok(confirmation)
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;
    let mut items = repo::forwards::list_with_status(&state.db.pool, &server_id).await?;
    // 已保存的仅 UDP 规则遇到旧 Agent：列表直接标 blocked，并与下发路径同样跳过。
    for item in &mut items {
        if let Err(error) = protocol::ensure_forward_agent_supported(
            &item.forward.protocol,
            server.protocol_version,
            &server.name,
        ) {
            item.blocked_code = Some(error.code.to_string());
            item.blocked_reason = Some(error.message);
        }
        // 历史 PROXY protocol 配置遇到旧 Agent / 非 TCP / 非 native：同样 blocked，
        // 绝不在列表里假装它还能透传客户端 IP。
        if item.blocked_code.is_none() && item.forward.proxy_protocol {
            if let Err(error) = protocol::ensure_forward_proxy_protocol(
                true,
                &item.forward.protocol,
                &item.forward.engine,
                server.protocol_version,
                &server.name,
            ) {
                item.blocked_code = Some(error.code.to_string());
                item.blocked_reason = Some(error.message);
            }
        }
    }
    Ok(Json(json!({ "items": items })))
}

const DEFAULT_FORWARD_TRAFFIC_DAYS: i64 = 7;
const MAX_FORWARD_TRAFFIC_DAYS: i64 = 90;

/// 转发对账的 `days`：缺省 7，给值就必须是 1..=90 的整数，否则 400。
///
/// 与 `/stats/nodes` 同款严格校验，不把越界值夹到边界：调用方拿到 90 天
/// 却以为自己要的是 365 天，对账时会对不上。
pub(crate) fn parse_forward_traffic_days(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_FORWARD_TRAFFIC_DAYS);
    };
    let days = raw.trim().parse::<i64>().map_err(|_| {
        AppError::coded(
            "forward_usage.days_invalid",
            Some(json!({ "min": 1, "max": MAX_FORWARD_TRAFFIC_DAYS })),
            format!("days 必须是 1-{MAX_FORWARD_TRAFFIC_DAYS} 的整数"),
        )
    })?;
    if !(1..=MAX_FORWARD_TRAFFIC_DAYS).contains(&days) {
        return Err(AppError::coded(
            "forward_usage.days_invalid",
            Some(json!({ "min": 1, "max": MAX_FORWARD_TRAFFIC_DAYS })),
            format!("days 必须在 1-{MAX_FORWARD_TRAFFIC_DAYS} 之间"),
        ));
    }
    Ok(days)
}

#[derive(Deserialize)]
pub struct ForwardTrafficQuery {
    pub days: Option<String>,
    /// 可选：只看某个用户的转发。留空 / 不传 = 全部。
    pub user_id: Option<String>,
    /// 可选：只看某条转发规则。留空 / 不传 = 全部。
    pub forward_id: Option<String>,
}

fn non_empty(value: Option<&String>) -> Option<&str> {
    value
        .map(String::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// `GET /api/v1/forward-traffic`（管理员）：转发日表对账视图。
///
/// 只读；返回窗口合计、按天明细（缺失日补 0）与按转发聚合。
/// 已删除的转发 / 用户的历史行仍然保留，名字回落为「已删除」。
pub async fn traffic(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<ForwardTrafficQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let days = parse_forward_traffic_days(query.days.as_deref())?;
    let filter = repo::forward_traffic::SummaryFilter {
        user_id: non_empty(query.user_id.as_ref()),
        forward_id: non_empty(query.forward_id.as_ref()),
    };
    let report = repo::forward_traffic::summary(&state.db.pool, repo::now(), days, filter).await?;
    Ok(Json(json!(report)))
}

#[derive(Deserialize)]
pub struct CreateForward {
    /// 缺省为空串，交给统一校验返回 400 而不是 422。
    #[serde(default)]
    pub name: String,
    pub listen_port: i64,
    #[serde(default)]
    pub target_host: String,
    pub target_port: i64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// `native` / `realm` / `nftables`；缺省 = `native`（与迁移默认值一致）。
    #[serde(default)]
    pub engine: Option<String>,
    /// 是否把流量计入创建者套餐；缺省 `false`。
    ///
    /// 管理员创建的规则没有 `owner_user_id`，置 `true` 也不会计费；
    /// 这里开放字段是为了让全局 PATCH 能改用户规则。
    #[serde(default)]
    pub count_traffic: bool,
    /// 监听协议：`tcp`（缺省）/ `udp` / `both`。
    ///
    /// 不传时由旧 `udp` 布尔位推导（`true` → `both`），保证升级前的客户端
    /// 继续按原语义工作。
    #[serde(default)]
    pub protocol: Option<String>,
    /// 旧字段：是否同时监听同端口的 UDP；仅在没传 `protocol` 时生效。
    #[serde(default)]
    pub udp: bool,
    /// 是否在连上目标后先写 PROXY protocol v2 头（协议 28）。
    ///
    /// 只允许 TCP + native 引擎；旧 Agent 会静默忽略该字段，保存时直接 400。
    #[serde(default)]
    pub proxy_protocol: bool,
}

fn default_enabled() -> bool {
    true
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(server_id): Path<String>,
    Json(req): Json<CreateForward>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;

    let name = forwards::normalize_name(&req.name)?;
    let target_host = forwards::normalize_target_host(&req.target_host)?;
    forwards::validate_listen_port(req.listen_port)?;
    forwards::validate_target_port(req.target_port)?;
    forwards::ensure_port_not_reserved(req.listen_port)?;
    // 与节点 / 成员转发同一份服务器端口策略：管理员也不能绕过允许端口集合。
    PortPolicy::from_server(&server).ensure_allowed(
        "forward.port_not_allowed",
        req.listen_port,
        &server.name,
    )?;
    ensure_forward_not_self_loop(
        &state,
        &server,
        req.listen_port,
        &target_host,
        req.target_port,
    )
    .await?;
    // 端口冲突查询与插入在同一个 BEGIN IMMEDIATE 事务里；并发创建会排队，
    // 而不是两个请求都通过检查后被唯一索引打成 500。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    ensure_port_available(&state, &server, req.listen_port, None, true).await?;
    let engine = match req.engine.as_deref() {
        Some(raw) => engine::normalize(raw)?,
        None => engine::DEFAULT.to_string(),
    };
    let protocol = match req.protocol.as_deref() {
        Some(raw) => protocol::normalize_forward(raw)?,
        None => protocol::from_legacy_udp(req.udp).to_string(),
    };
    protocol::ensure_realm_supported(&protocol, &engine)?;
    // PROXY protocol v2 只对 TCP / native 有实现；旧 Agent 会静默忽略该字段。
    // 先于「仅 UDP」门禁校验，让 proxy + UDP 的冲突返回更具体的错误码。
    protocol::ensure_forward_proxy_protocol(
        req.proxy_protocol,
        &protocol,
        &engine,
        server.protocol_version,
        &server.name,
    )?;
    // 仅 UDP 从协议 16 开始支持；旧 Agent 会忽略 protocol 只监听 TCP，必须 400。
    protocol::ensure_forward_agent_supported(&protocol, server.protocol_version, &server.name)?;
    ensure_nftables_supported(&server, &engine)?;
    ensure_tunnel_not_standalone(&engine)?;

    let forward_name_for_error = name.clone();
    let id = repo::forwards::create_in(
        &mut write,
        &server_id,
        repo::forwards::NewForward {
            name,
            listen_port: req.listen_port,
            target_host,
            target_port: req.target_port,
            enabled: req.enabled,
            count_traffic: req.count_traffic,
            engine,
            protocol,
            proxy_protocol: req.proxy_protocol,
        },
        None,
        None,
    )
    .await
    .map_err(|error| map_port_conflict(error, req.listen_port, &forward_name_for_error))?;
    write.commit().await?;
    let forward = repo::forwards::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("转发规则创建后读取失败")))?;

    crate::audit::record(
        &state,
        &user.0,
        "forward.create",
        &forward.id,
        json!({
            "server_id": &forward.server_id,
            "name": &forward.name,
            "listen_port": forward.listen_port,
            "target_host": &forward.target_host,
            "target_port": forward.target_port,
            "enabled": forward.enabled,
            "count_traffic": forward.count_traffic,
            "engine": &forward.engine,
            "protocol": &forward.protocol,
            "udp": forward.udp,
            "proxy_protocol": forward.proxy_protocol,
        }),
    )
    .await;

    let confirmation = write_apply_change(&state, &headers, &server, "forward.create").await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "forward": forward }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct PatchForward {
    pub name: Option<String>,
    pub listen_port: Option<i64>,
    pub target_host: Option<String>,
    pub target_port: Option<i64>,
    pub enabled: Option<bool>,
    /// 是否把流量计入创建者套餐；`None` = 不改。
    pub count_traffic: Option<bool>,
    /// `native` / `realm` / `nftables`；`None` = 不改。
    pub engine: Option<String>,
    /// `tcp` / `udp` / `both`；`None` = 不改。
    pub protocol: Option<String>,
    /// 旧字段：`None` = 不改；`Some(true)` → `both`、`Some(false)` → `tcp`。
    /// 同时传 `protocol` 时以 `protocol` 为准。
    pub udp: Option<bool>,
    /// PROXY protocol v2 开关；`None` = 不改。
    pub proxy_protocol: Option<bool>,
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchForward>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    if req.name.is_none()
        && req.listen_port.is_none()
        && req.target_host.is_none()
        && req.target_port.is_none()
        && req.enabled.is_none()
        && req.count_traffic.is_none()
        && req.engine.is_none()
        && req.protocol.is_none()
        && req.udp.is_none()
        && req.proxy_protocol.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 name / listen_port / target_host / target_port / enabled / count_traffic / engine / protocol / udp / proxy_protocol 之一",
        ));
    }

    let existing = load_forward(&state, &id).await?;
    let server = load_server(&state, &existing.server_id).await?;

    let name = match req.name.as_deref() {
        Some(raw) => Some(forwards::normalize_name(raw)?),
        None => None,
    };
    let target_host = match req.target_host.as_deref() {
        Some(raw) => Some(forwards::normalize_target_host(raw)?),
        None => None,
    };
    let engine = match req.engine.as_deref() {
        Some(raw) => Some(engine::normalize(raw)?),
        None => None,
    };
    let protocol = match req.protocol.as_deref() {
        Some(raw) => Some(protocol::normalize_forward(raw)?),
        None => req
            .udp
            .map(|udp| protocol::from_legacy_udp(udp).to_string()),
    };
    let final_engine = engine.as_deref().unwrap_or(&existing.engine);
    let final_protocol = protocol.as_deref().unwrap_or(&existing.protocol);
    protocol::ensure_realm_supported(final_protocol, final_engine)?;
    // 只有请求真正改动 PROXY 开关（或同时改协议/引擎）时才复核；历史开关
    // 打开但 Agent 较旧的规则仍允许改名/停用，渲染层按同一规则跳过。
    let final_proxy_protocol = req.proxy_protocol.unwrap_or(existing.proxy_protocol);
    if final_proxy_protocol
        && (req.proxy_protocol.is_some() || protocol.is_some() || engine.is_some())
    {
        protocol::ensure_forward_proxy_protocol(
            true,
            final_protocol,
            final_engine,
            server.protocol_version,
            &server.name,
        )?;
    }
    // 只有请求明确把协议改成 udp 时才要求新版 Agent；历史 udp 规则仍允许
    // 改名 / 停用 / 删除，渲染层按同一规则跳过而不是把用户锁死。
    if protocol.is_some() {
        protocol::ensure_forward_agent_supported(
            final_protocol,
            server.protocol_version,
            &server.name,
        )?;
    }
    ensure_nftables_supported(&server, final_engine)?;
    ensure_tunnel_not_standalone(final_engine)?;
    if let Some(port) = req.target_port {
        forwards::validate_target_port(port)?;
    }
    let final_listen_port = req.listen_port.unwrap_or(existing.listen_port);
    let final_target_host = req.target_host.as_deref().unwrap_or(&existing.target_host);
    let final_target_port = req.target_port.unwrap_or(existing.target_port);
    if let Some(port) = req.listen_port {
        forwards::validate_listen_port(port)?;
        forwards::ensure_port_not_reserved(port)?;
        // 端口没变就不必重新查冲突：否则节点后来占用了该端口时，
        // 连「只改目标地址」都会被卡住。端口变化才需要重新校验。
        if port != existing.listen_port {
            // 与节点 / 成员转发同一份服务器端口策略；范围收紧后旧规则只改
            // 目标 / 名字 / 其它字段时保留旧端口，不因新范围误伤。
            PortPolicy::from_server(&server).ensure_allowed(
                "forward.port_not_allowed",
                port,
                &server.name,
            )?;
        }
    }
    // 端口 / 目标真的变化时重新查自连，否则「先把目标改成自己」能绕过创建时
    // 的检查。只改名字 / 计费（即使把旧目标原样回传）不重新校验历史规则，
    // 否则旧自连行连停用都会被拒；但显式启用（enabled=true）必须按**最终**
    // 目标 / 端口复核，历史自连不能靠停用再启用复活。停用（enabled=false）
    // 永远不校验，保证管理员仍能先拆掉这条坏规则。
    let listen_port_changed = final_listen_port != existing.listen_port;
    let target_changed =
        final_target_host != existing.target_host || final_target_port != existing.target_port;
    let enabling = req.enabled == Some(true);
    if listen_port_changed || target_changed || enabling {
        ensure_forward_not_self_loop(
            &state,
            &server,
            final_listen_port,
            final_target_host,
            final_target_port,
        )
        .await?;
    }

    // 并发撞唯一约束时也要能给出规则名；name 马上会被 move 进 UpdateForward。
    let conflict_name = name.as_deref().unwrap_or(&existing.name).to_string();
    let requested_port = req.listen_port;
    let requested_enabled = req.enabled;
    // 端口冲突校验与写入必须在同一个 BEGIN IMMEDIATE 事务里：链创建同样在
    // 写锁内检查转发端口，两边都拿锁才能保证不会在「检查」与「写入」之间
    // 被对方插队，留下转发与链成员共用同一端口的状态。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let current = repo::forwards::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("forward.not_found", None, "资源不存在"))?;
    if let Some(port) = requested_port {
        if port != current.listen_port {
            ensure_port_available(&state, &server, port, Some(&id), true).await?;
        }
    }
    // 启用一条停用规则时同样复核最终监听端口：停用期间端口可能被链成员占走，
    // 不能因为「端口没变」就跳过冲突检查。
    if requested_enabled == Some(true) && !current.enabled {
        ensure_port_available(&state, &server, current.listen_port, Some(&id), true).await?;
    }
    let updated = repo::forwards::update_in(
        &mut write,
        &id,
        repo::forwards::UpdateForward {
            name,
            listen_port: requested_port,
            target_host,
            target_port: req.target_port,
            enabled: requested_enabled,
            count_traffic: req.count_traffic,
            engine,
            protocol,
            proxy_protocol: req.proxy_protocol,
        },
    )
    .await
    .map_err(|error| {
        map_port_conflict(
            error,
            requested_port.unwrap_or(current.listen_port),
            &conflict_name,
        )
    })?;
    if !updated {
        return Err(AppError::not_found("forward.not_found", None, "资源不存在"));
    }
    write.commit().await?;
    let forward = repo::forwards::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("forward.not_found", None, "资源不存在"))?;

    let changes = crate::audit::diff(vec![
        ("name", json!(&existing.name), json!(&forward.name)),
        (
            "listen_port",
            json!(existing.listen_port),
            json!(forward.listen_port),
        ),
        (
            "target_host",
            json!(&existing.target_host),
            json!(&forward.target_host),
        ),
        (
            "target_port",
            json!(existing.target_port),
            json!(forward.target_port),
        ),
        ("enabled", json!(existing.enabled), json!(forward.enabled)),
        (
            "count_traffic",
            json!(existing.count_traffic),
            json!(forward.count_traffic),
        ),
        ("engine", json!(&existing.engine), json!(&forward.engine)),
        (
            "protocol",
            json!(&existing.protocol),
            json!(&forward.protocol),
        ),
        ("udp", json!(existing.udp), json!(forward.udp)),
        (
            "proxy_protocol",
            json!(existing.proxy_protocol),
            json!(forward.proxy_protocol),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "forward.update",
        &forward.id,
        json!({
            "server_id": &forward.server_id,
            "name": &forward.name,
            "changes": changes,
        }),
    )
    .await;

    let confirmation = write_apply_change(&state, &headers, &server, "forward.update").await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "forward": forward }),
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

    let existing = load_forward(&state, &id).await?;
    if !repo::forwards::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found("forward.not_found", None, "资源不存在"));
    }

    crate::audit::record(
        &state,
        &user.0,
        "forward.delete",
        &id,
        json!({
            "server_id": &existing.server_id,
            "name": &existing.name,
            "listen_port": existing.listen_port,
            "target_host": &existing.target_host,
            "target_port": existing.target_port,
            "engine": &existing.engine,
            "udp": existing.udp,
        }),
    )
    .await;

    let server = load_server(&state, &existing.server_id).await?;
    let confirmation = write_apply_change(&state, &headers, &server, "forward.delete").await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true }),
        &confirmation,
    )))
}

// ---------------------------------------------------------------------------
// 用户自助转发：`/api/v1/me/forwards`
//
// 与管理端共用同一套校验/端口分配/下发实现，只多了几件事：
// 1. 身份只来自会话，绝不接受请求里的 user_id；
// 2. 额度与服务器白名单每次现查套餐（不缓存）；
// 3. 监听端口由服务器端口策略自动分配，用户不能指定；
// 4. 目标地址做 SSRF 防护（管理员不经过这里，仍可指向任意地址）。
// ---------------------------------------------------------------------------

/// 成员自助目标地址的 SSRF 防护。
///
/// 只对非管理员生效：管理端 `/servers/{id}/forwards` 与 `/chains` 仍可填
/// `127.0.0.1` / 内网地址，运维需要把本机管理端口挂出来。
///
/// * 直接填写的 IP：拒绝 [`forwards::is_forbidden_target_ip`]（loopback /
///   unspecified / link-local / multicast / 共享地址 `100.64/10` / 云元数据
///   `169.254.169.254` 与 `fd00:ec2::254`）。RFC1918 与普通 ULA 字面量仍是
///   既有的内网转发用法，保持放行。
/// * 主机名：必须**当前**解析成功（[`TargetGuard`] 的 fresh 查询，3 秒超时），
///   且解析结果不能命中禁止范围或私有/共享网段。解析失败/超时不放行：
///   本机不能证明它安全，错误码 `forward.target_host_unresolvable`。
///
/// 解析结果命中内部地址时用 `forward.target_host_forbidden`，`params.host`
/// 只放用户提交的原始地址，不泄露解析列表。
pub(crate) async fn ensure_member_target_allowed(
    state: &AppState,
    user: &CurrentUser,
    host: &str,
    port: i64,
) -> AppResult<()> {
    if user.0.role == "admin" {
        return Ok(());
    }
    let host = host.trim();
    if host.is_empty() {
        return Ok(());
    }
    // `[::1]` / `[fe80::1]` 这类带方括号的写法先去掉括号再解析。
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        if forwards::is_forbidden_target_ip(ip) {
            return Err(target_forbidden(host));
        }
        return Ok(());
    }

    match state.target_guard.resolve(host, port, true).await {
        crate::target_guard::Resolved::Addresses(addresses) => {
            if crate::target_guard::first_forbidden(&addresses).is_some()
                || crate::target_guard::first_private(&addresses).is_some()
            {
                return Err(target_forbidden(host));
            }
            Ok(())
        }
        crate::target_guard::Resolved::Failed(reason) => {
            tracing::warn!(
                host,
                error = %reason,
                "成员自助目标 DNS 解析失败/超时，拒绝保存"
            );
            Err(target_unresolvable(host))
        }
    }
}

fn target_forbidden(host: &str) -> AppError {
    AppError::coded(
        "forward.target_host_forbidden",
        Some(json!({ "host": host })),
        format!(
            "目标地址 {host} 指向本机 / 内网 / 链路本地 / 元数据 / 组播地址，成员自助转发与链不允许 / target address {host} points to a loopback, private, link-local, metadata or multicast address; member-created forwards and chains must use a remote target"
        ),
    )
}

/// 主机名解析失败/超时：不能按「未知即放行」处理，明确要求用户先确认目标。
fn target_unresolvable(host: &str) -> AppError {
    AppError::coded(
        "forward.target_host_unresolvable",
        Some(json!({ "host": host })),
        format!(
            "目标地址 {host} 解析失败或超时，无法确认它不指向内网；请检查域名或稍后重试 / target address {host} could not be resolved (DNS failure or timeout); member-created forwards and chains must resolve to a remote target"
        ),
    )
}

fn quota_error(limit: i64, used: i64) -> AppError {
    let limit = limit.max(0);
    let message = if limit == 0 {
        "当前套餐没有开通自助转发配额".to_string()
    } else {
        format!("转发规则数量已达套餐上限（{used}/{limit}）")
    };
    AppError::coded(
        "me.forward_quota_exceeded",
        Some(json!({ "limit": limit, "used": used })),
        message,
    )
}

/// 取一条属于当前用户的转发；不属于自己时按「不存在」处理。
///
/// 用 404 而不是 403：否则可以靠错误码枚举出别人转发 id 是否存在。
async fn load_owned_forward(
    state: &AppState,
    owner_user_id: &str,
    id: &str,
) -> AppResult<pierwave_domain::models::Forward> {
    match repo::forwards::find_by_id(&state.db.pool, id).await? {
        Some(forward) if forward.owner_user_id.as_deref() == Some(owner_user_id) => Ok(forward),
        _ => Err(AppError::not_found(
            "me.forward_not_found",
            None,
            "转发规则不存在",
        )),
    }
}

/// 按服务器端口策略自动分配一个空闲端口。
///
/// 复用链的分配器（[`PortPolicy::allocate`]）：不限制时用 20000-29999 池，
/// 有限制时只在「区间 ∪ 额外端口」里挑。保留端口（API 10085 / SSH 22）与
/// 回环目标端口会先并入占用集合，避免刚分到就撞门禁。
///
/// 用户自助转发与自助链的入口组共用这一份实现：两者都是「用户不能指定端口，
/// 由后端按服务器策略分配」。
pub(crate) async fn allocate_user_port(
    state: &AppState,
    server: &Server,
    target_host: &str,
    target_port: i64,
) -> AppResult<i64> {
    allocate_user_port_excluding(state, server, target_host, target_port, None).await
}

/// 与 [`allocate_user_port`] 相同，但把「自己这条链」从占用集合里排除。
///
/// 重新启用链时用：管理员停用的链可能还留着旧组行，若把旧端口算成占用，
/// 窄端口策略（例如只允许一个端口）下会误报 `chain.port_allowed_exhausted`。
pub(crate) async fn allocate_user_port_excluding(
    state: &AppState,
    server: &Server,
    target_host: &str,
    target_port: i64,
    exclude_chain_id: Option<&str>,
) -> AppResult<i64> {
    let policy = PortPolicy::from_server(server);
    let mut occupied =
        repo::chains::occupied_listen_ports(&state.db.pool, &server.id, exclude_chain_id).await?;
    occupied.extend(forwards::RESERVED_PORTS.iter().copied());
    if forwards::is_loopback_host(target_host) {
        occupied.insert(target_port);
    }
    let listen_port = policy.allocate(&server.id, &server.name, &occupied)?;
    forwards::ensure_port_not_reserved(listen_port)?;
    forwards::ensure_not_self_loop("0.0.0.0", listen_port, target_host, target_port)?;
    Ok(listen_port)
}

/// 自助转发下拉的服务器项：`{ id, name, online }`。
///
/// `online` 只认 `servers.status == "online"`；`offline`、历史脏值、从未连过
/// 的服务器一律 `false`，不把未知状态猜成在线。列表与 `/me/summary` 的
/// `forward_servers` 共用这一份实现，避免两处口径漂移。
pub(crate) fn forward_server_options(
    servers: &[Server],
    allowance: &forwards::ForwardAllowance,
) -> Vec<Value> {
    let mut items: Vec<&Server> = if allowance.limit > 0 {
        servers
            .iter()
            .filter(|server| allowance.allows_server(&server.id))
            .collect()
    } else {
        Vec::new()
    };
    items.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    items
        .into_iter()
        .map(|server| {
            json!({
                "id": server.id,
                "name": server.name,
                "online": server.status == "online",
            })
        })
        .collect()
}

/// 用户自己的转发列表：只按 `owner_user_id = 会话用户` 过滤。
pub async fn me_list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    let allowance =
        repo::packages::forward_allowance(&state.db.pool, &user.0.id, repo::now()).await?;
    let used = repo::forwards::count_by_owner(&state.db.pool, &user.0.id).await?;
    let server_list = repo::servers::list(&state.db.pool).await?;
    let server_options = forward_server_options(&server_list, &allowance);
    let servers: HashMap<String, Server> = server_list
        .into_iter()
        .map(|server| (server.id.clone(), server))
        .collect();

    let mut items = Vec::new();
    for forward in repo::forwards::list_by_owner(&state.db.pool, &user.0.id).await? {
        // 外键 ON DELETE CASCADE 保证服务器一定还在；真出现脏数据时跳过，
        // 不让一条孤立行把整页变成 500。
        let Some(server) = servers.get(&forward.server_id) else {
            tracing::warn!(
                forward_id = %forward.id,
                server_id = %forward.server_id,
                "用户转发的服务器不存在，已跳过"
            );
            continue;
        };
        let mut view = UserForwardView::new(forward, server);
        // 与管理员列表同口径：仅 UDP 遇到旧 Agent 时标 blocked。
        if let Err(error) = protocol::ensure_forward_agent_supported(
            &view.forward.protocol,
            server.protocol_version,
            &server.name,
        ) {
            view.blocked_code = Some(error.code.to_string());
            view.blocked_reason = Some(error.message);
        }
        items.push(view);
    }

    Ok(Json(json!({
        "items": items,
        "quota": { "limit": allowance.limit, "used": used },
        // 允许创建转发的服务器（同一份额度快照）。`servers` 是兼容别名，
        // `available_servers` 是明确命名；两者形状一致，都带 `online`。
        "servers": server_options.clone(),
        "available_servers": server_options,
    })))
}

#[derive(Deserialize)]
pub struct CreateUserForward {
    #[serde(default)]
    pub server_id: String,
    #[serde(default)]
    pub target_host: String,
    pub target_port: i64,
    /// `tcp`（缺省）/ `both`；`udp` 仍受 Agent 能力门禁约束。
    ///
    /// 有意不接受 `listen_port` / `engine` / `name`：端口由服务端分配，
    /// 引擎固定 native，名称由目标自动生成。
    #[serde(default)]
    pub protocol: Option<String>,
    /// 计费开关；成员自助创建可显式传 `false`，与管理员路径同语义。
    #[serde(default)]
    pub count_traffic: Option<bool>,
}

/// 成员自助路径的计费门禁：不允许关闭计费。
///
/// 成员转发的流量计入创建者套餐是产品规则；`count_traffic = false` 会让
/// 成员用「不计费」的规则绕过套餐额度。管理员仍可通过管理端接口关闭。
fn ensure_member_billing_enabled(count_traffic: Option<bool>) -> AppResult<()> {
    if count_traffic == Some(false) {
        return Err(AppError::coded(
            "me.forward_count_traffic_required",
            None,
            "成员自助转发必须计入套餐流量，不能关闭计费 / member-created forwards must keep traffic metering enabled",
        ));
    }
    Ok(())
}

pub async fn me_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<CreateUserForward>,
) -> AppResult<Json<Value>> {
    // 先于服务器 / 配额校验：成员没有「不计费」这个选项，请求体一旦显式
    // 传 false 就是 400，不因为服务器不存在 / 配额已满变成别的错误。
    ensure_member_billing_enabled(req.count_traffic)?;
    let allowance =
        repo::packages::forward_allowance(&state.db.pool, &user.0.id, repo::now()).await?;
    let used = repo::forwards::count_by_owner(&state.db.pool, &user.0.id).await?;

    // 顺序：完全没配额 → 400；有配额但服务器不在白名单 → 403；
    // 白名单通过但已满 → 400。两种失败原因不混在一条文案里。
    //
    // 白名单判断只用 `allowance` 快照，**不加载服务器**：隐藏服务器 UUID 与
    // 不存在的 UUID 走完全相同的通用 403（不带 server_name / 服务器详情），
    // 通过白名单后才 load_server。否则先 load 再判白名单会把「服务器存在但未
    // 授权」与「服务器不存在」区分开，并顺带泄露名称。
    if allowance.limit <= 0 {
        return Err(quota_error(allowance.limit, used));
    }
    if !allowance.allows_server(&req.server_id) {
        return Err(AppError::forbidden(
            "me.forward_server_not_allowed",
            None,
            "当前套餐不允许在该服务器上创建转发 / The current package does not allow forwards on this server",
        ));
    }
    if used >= allowance.limit {
        return Err(quota_error(allowance.limit, used));
    }
    // 通过配额与白名单后才加载服务器；这里拿到的必是授权集合里的服务器。
    let server = load_server(&state, &req.server_id).await?;

    let target_host = forwards::normalize_target_host(&req.target_host)?;
    forwards::validate_target_port(req.target_port)?;
    ensure_member_target_allowed(&state, &user, &target_host, req.target_port).await?;
    let protocol = match req.protocol.as_deref() {
        Some(raw) => protocol::normalize_forward(raw)?,
        None => protocol::DEFAULT.to_string(),
    };
    protocol::ensure_forward_agent_supported(&protocol, server.protocol_version, &server.name)?;

    // 端口分配 + 配额复核 + 插入在同一个 BEGIN IMMEDIATE 事务里。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let listen_port = allocate_user_port(&state, &server, &target_host, req.target_port).await?;
    // 自动分配后的端口才是真实监听端口：成员不能用「服务器公网 / 内网地址 +
    // 刚分到的端口」把转发指回自己（与管理员转发的地址推断完全一致）。
    ensure_forward_not_self_loop(&state, &server, listen_port, &target_host, req.target_port)
        .await?;
    let name = forwards::default_owner_name(&target_host, req.target_port);
    let conflict_name = name.clone();
    let id = repo::forwards::create_in(
        &mut write,
        &server.id,
        repo::forwards::NewForward {
            name,
            listen_port,
            target_host,
            target_port: req.target_port,
            enabled: true,
            count_traffic: req.count_traffic.unwrap_or(true),
            engine: engine::DEFAULT.to_string(),
            protocol,
            proxy_protocol: false,
        },
        Some(&user.0.id),
        Some(allowance.limit),
    )
    .await
    .map_err(|error| match AppError::from_domain_chain(&error) {
        // 并发下配额可能刚好被另一条请求抢走：仍按 400 返回，不能变成 500。
        Some(domain) => domain,
        None => map_port_conflict(error, listen_port, &conflict_name),
    })?;
    write.commit().await?;
    let forward = repo::forwards::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("转发规则创建后读取失败")))?;
    crate::audit::record(
        &state,
        &user.0,
        "user_forward.create",
        &forward.id,
        json!({
            // 只放 id 与规则事实，不放用户名/邮箱等隐私字段。
            "forward_id": &forward.id,
            "server_id": &forward.server_id,
            "server_name": &server.name,
            "listen_port": forward.listen_port,
            "target_host": &forward.target_host,
            "target_port": forward.target_port,
            "protocol": &forward.protocol,
        }),
    )
    .await;

    let confirmation = write_apply_change(&state, &headers, &server, "user_forward.create").await?;

    let used_after = repo::forwards::count_by_owner(&state.db.pool, &user.0.id).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({
            "forward": UserForwardView::new(forward, &server),
            "quota": { "limit": allowance.limit, "used": used_after },
        }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct PatchUserForward {
    pub enabled: Option<bool>,
    /// 是否把这条转发的流量计入自己的套餐；`None` = 不改。
    /// 成员只能保持 / 开启计费，不能关闭；管理员走管理端接口可自由切换。
    pub count_traffic: Option<bool>,
}

/// 用户只能改自己的启用状态与计费开关；目标/端口/协议一律不开放。
pub async fn me_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchUserForward>,
) -> AppResult<Json<Value>> {
    if req.enabled.is_none() && req.count_traffic.is_none() {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 enabled / count_traffic 之一",
        ));
    }
    // 先认领规则再判计费：别人的规则一律 404，不能用 400 错误码探测归属。
    let existing = load_owned_forward(&state, &user.0.id, &id).await?;
    // 成员不能借 PATCH 把计费关掉；在写库之前拒绝。
    ensure_member_billing_enabled(req.count_traffic)?;
    let server = load_server(&state, &existing.server_id).await?;
    // 成员只能改启用 / 计费，不能改目标或端口。停用历史自连必须放行（否则
    // 管理员无法自救），但重新启用时要按旧目标 / 端口重新做自连检查——
    // 旧数据可能是在引入校验前保存的，直接启用会重新制造转发环。
    if req.enabled == Some(true) {
        ensure_forward_not_self_loop(
            &state,
            &server,
            existing.listen_port,
            &existing.target_host,
            existing.target_port,
        )
        .await?;
    }
    // 启用校验与写入放在同一个 BEGIN IMMEDIATE 事务里：停用期间端口可能已被
    // 链成员占用，重新启用必须在写锁内复核，不能只信读锁前的旧状态。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let current = load_owned_forward(&state, &user.0.id, &id).await?;
    if req.enabled == Some(true) && !current.enabled {
        ensure_port_available(&state, &server, current.listen_port, Some(&id), false).await?;
    }
    let updated = repo::forwards::update_in(
        &mut write,
        &id,
        repo::forwards::UpdateForward {
            enabled: req.enabled,
            count_traffic: req.count_traffic,
            ..Default::default()
        },
    )
    .await?;
    if !updated {
        return Err(AppError::not_found(
            "me.forward_not_found",
            None,
            "转发规则不存在",
        ));
    }
    write.commit().await?;
    let forward = repo::forwards::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("me.forward_not_found", None, "转发规则不存在"))?;

    // 成员自助启用/停用（以及历史遗留规则开启计费）也要留审计轨迹：
    // 与 user_forward.create / user_chain.update 同口径，只记变化字段与终值，
    // 不落目标明文或用户隐私字段。
    let mut fields: Vec<&str> = Vec::new();
    if req.enabled.is_some() && req.enabled != Some(existing.enabled) {
        fields.push("enabled");
    }
    if req.count_traffic.is_some() && req.count_traffic != Some(existing.count_traffic) {
        fields.push("count_traffic");
    }
    crate::audit::record(
        &state,
        &user.0,
        "user_forward.update",
        &forward.id,
        json!({
            "forward_id": &forward.id,
            "server_id": &forward.server_id,
            "server_name": &server.name,
            "listen_port": forward.listen_port,
            "fields": fields,
            "enabled": forward.enabled,
            "count_traffic": forward.count_traffic,
        }),
    )
    .await;

    let confirmation = write_apply_change(&state, &headers, &server, "user_forward.update").await?;

    Ok(Json(super::desired::with_write_fields(
        json!({
            "forward": UserForwardView::new(forward, &server),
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
    let existing = load_owned_forward(&state, &user.0.id, &id).await?;
    if !repo::forwards::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found(
            "me.forward_not_found",
            None,
            "转发规则不存在",
        ));
    }

    crate::audit::record(
        &state,
        &user.0,
        "user_forward.delete",
        &existing.id,
        json!({
            "forward_id": &existing.id,
            "server_id": &existing.server_id,
            "listen_port": existing.listen_port,
            "target_host": &existing.target_host,
            "target_port": existing.target_port,
            "protocol": &existing.protocol,
        }),
    )
    .await;

    let server = load_server(&state, &existing.server_id).await?;
    let confirmation = write_apply_change(&state, &headers, &server, "user_forward.delete").await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true }),
        &confirmation,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    use pierwave_domain::Db;
    use pierwave_proto::{DesiredForward, MasterMessage};

    #[test]
    fn domain_udp_min_protocol_version_matches_wire_constant() {
        assert_eq!(
            protocol::UDP_MIN_PROTOCOL_VERSION as u32,
            pierwave_proto::UDP_PROTOCOL_VERSION,
            "领域层门禁与线协议常量必须一致"
        );
        assert_eq!(
            protocol::PROXY_PROTOCOL_MIN_PROTOCOL_VERSION as u32,
            pierwave_proto::PROXY_PROTOCOL_VERSION,
            "PROXY protocol 门禁与线协议常量必须一致"
        );
    }

    async fn setup() -> (Router, AppState, String, String) {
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
        let (server, _) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
            server.id,
        )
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

    async fn add_node(state: &AppState, server_id: &str, port: i64) -> String {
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
        .unwrap()
        .id
    }

    /// 直接走仓储建一条单成员链：模拟「已有链成员占用该服务器端口」的
    /// 已落库状态（绕过路由层冲突检查，用于构造历史/并发后的场景）。
    async fn add_chain_member(state: &AppState, name: &str, server_id: &str, port: i64) -> String {
        repo::chains::create(
            &state.db.pool,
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
                        server_id: server_id.into(),
                        listen_port: port,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap()
        .chain
        .id
    }

    fn forward_body(listen_port: i64) -> Value {
        json!({
            "name": "香港中转",
            "listen_port": listen_port,
            "target_host": "10.0.0.8",
            "target_port": 443,
        })
    }

    async fn next_forwards(
        receiver: &mut broadcast::Receiver<MasterMessage>,
    ) -> Vec<DesiredForward> {
        let message = tokio::time::timeout(Duration::from_secs(3), receiver.recv())
            .await
            .expect("写操作应立即下发一次期望态")
            .expect("hub 不应关闭");
        match message {
            MasterMessage::Desired(desired) => desired.forwards,
            other => panic!("expected desired state, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn crud_roundtrip_and_immediate_desired_state() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let forward = &body["forward"];
        let id = forward["id"].as_str().unwrap().to_string();
        assert_eq!(forward["name"], "香港中转");
        assert_eq!(forward["listen_port"], 8443);
        assert_eq!(forward["target_host"], "10.0.0.8");
        assert_eq!(forward["target_port"], 443);
        assert_eq!(forward["enabled"], true);
        assert_eq!(forward["server_id"], server_id.as_str());

        // 创建后立即下发：规则必须在期望态里。
        let sent = next_forwards(&mut subscription.receiver).await;
        assert_eq!(sent.len(), 1, "创建后应下发这条转发");
        assert_eq!(sent[0].id, pierwave_domain::forwards::desired_id(&id));
        assert_eq!(sent[0].listen_port, 8443);
        assert_eq!(sent[0].target_host, "10.0.0.8");
        assert_eq!(sent[0].target_port, 443);

        // 列表：没有心跳时 runtime 为 null。
        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["id"], id.as_str());
        assert_eq!(body["items"][0]["runtime"], Value::Null);

        // 改端口/目标：旧规则从期望态消失，新规则出现。
        let forward_uri = format!("/api/v1/forwards/{id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({
                "listen_port": 9443,
                "target_host": "10.0.0.9",
                "target_port": 8443,
                "name": "香港中转-2",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["listen_port"], 9443);
        assert_eq!(body["forward"]["target_host"], "10.0.0.9");
        assert_eq!(body["forward"]["target_port"], 8443);
        assert_eq!(body["forward"]["name"], "香港中转-2");

        let sent = next_forwards(&mut subscription.receiver).await;
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].id, pierwave_domain::forwards::desired_id(&id));
        assert_eq!(sent[0].listen_port, 9443);
        assert_eq!(sent[0].target_host, "10.0.0.9");
        assert_eq!(sent[0].target_port, 8443);

        // 停用后不再下发。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["enabled"], false);
        assert!(
            next_forwards(&mut subscription.receiver).await.is_empty(),
            "停用的转发不能出现在期望态里"
        );

        // 删除：列表清空，期望态也不再包含它。
        let (status, body) = request(&app, Some(&cookie), Method::DELETE, &forward_uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["ok"], true);

        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());
        assert!(
            next_forwards(&mut subscription.receiver).await.is_empty(),
            "删除后期望态里不能再出现该转发"
        );

        // 4 次写操作 = 4 次立即下发。
        assert_eq!(
            repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap()
                .config_version,
            4
        );

        // 审计动作齐全。
        let actions: Vec<String> = repo::audit::list(&state.db.pool, 10)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect();
        for action in ["forward.create", "forward.update", "forward.delete"] {
            assert!(actions.iter().any(|a| a == action), "actions={actions:?}");
        }
    }

    #[tokio::test]
    async fn listen_port_conflicts_with_nodes_and_other_forwards() {
        let (app, state, cookie, server_id) = setup().await;
        add_node(&state, &server_id, 443).await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");

        // 与节点端口冲突。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_conflict_node");
        assert!(body["error"].as_str().unwrap().contains("已有节点"));

        // 第一条转发占 8443。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let first_id = body["forward"]["id"].as_str().unwrap().to_string();

        // 与其它转发冲突。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_conflict_forward");
        assert!(body["error"].as_str().unwrap().contains("香港中转"));

        // PATCH 改到已占用端口同样拦截（不能绕过创建时的校验）。
        let mut second = forward_body(9443);
        second["name"] = json!("第二条");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(second)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let second_id = body["forward"]["id"].as_str().unwrap().to_string();
        let second_uri = format!("/api/v1/forwards/{second_id}");

        for port in [8443, 443] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &second_uri,
                Some(json!({"listen_port": port})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "port={port} body={body}");
            let expected = if port == 443 {
                "forward.port_conflict_node"
            } else {
                "forward.port_conflict_forward"
            };
            assert_eq!(body["code"], expected, "port={port} body={body}");
        }

        // 改回自己的端口是幂等的：排除自身后不产生冲突。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &second_uri,
            Some(json!({"listen_port": 9443})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        // 第一条仍可被独立删除，未被第二条影响。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/forwards/{first_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    /// 转发端口占用检查必须覆盖同服务器的链成员：创建、改端口、重新启用
    /// 三条路径都要拦截，且失败不能留下新转发行 / 不能改动旧行。
    #[tokio::test]
    async fn forward_port_conflicts_with_chain_members_on_create_update_and_enable() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let _chain_id = add_chain_member(&state, "占端口的链", &server_id, 20_001).await;

        // 创建：撞链成员 → 400 + 明确错误码，且不落新行。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(20_001)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_conflict_hop", "{body}");
        assert_eq!(body["params"]["port"], 20_001, "{body}");
        assert_eq!(body["params"]["name"], "占端口的链", "{body}");
        assert_eq!(body["params"]["seq"], 1, "{body}");
        assert!(
            repo::forwards::list_by_server(&state.db.pool, &server_id)
                .await
                .unwrap()
                .is_empty(),
            "冲突失败不能留下新转发行"
        );

        // 其它端口仍可创建。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(20_002)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let forward_id = body["forward"]["id"].as_str().unwrap().to_string();
        let forward_uri = format!("/api/v1/forwards/{forward_id}");

        // 改端口撞链成员 → 400，原端口不变。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({ "listen_port": 20_001 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_conflict_hop", "{body}");
        let stored = repo::forwards::find_by_id(&state.db.pool, &forward_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.listen_port, 20_002, "被拒绝的改端口不能落库");

        // 改到其它空闲端口仍通过。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({ "listen_port": 20_003 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["listen_port"], 20_003);

        // 反向回归：已有转发占用端口时，建链仍被拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "撞转发的链",
                "target_host": "1.1.1.1",
                "target_port": 443,
                "hops": [{"server_id": &server_id, "listen_port": 20_003}],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_conflict_forward", "{body}");

        // 启用路径：停用期间端口被链成员占走，重新启用必须拦截且保持停用。
        let mut disabled = forward_body(20_005);
        disabled["enabled"] = json!(false);
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(disabled)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["enabled"], false);
        let disabled_id = body["forward"]["id"].as_str().unwrap().to_string();
        let occupying_chain_id =
            add_chain_member(&state, "停用期间占端口", &server_id, 20_005).await;
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{disabled_id}"),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_conflict_hop", "{body}");
        assert!(
            !repo::forwards::find_by_id(&state.db.pool, &disabled_id)
                .await
                .unwrap()
                .unwrap()
                .enabled,
            "冲突时不能把规则改成启用"
        );

        // 释放链成员端口后重新启用成功（校验没有误伤合法状态）。
        repo::chains::delete(&state.db.pool, &occupying_chain_id)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{disabled_id}"),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "释放端口后应可启用：{body}");
        assert_eq!(body["forward"]["enabled"], true);
    }

    /// 成员自助转发重新启用时同样不能与链成员抢同一端口。
    #[tokio::test]
    async fn member_forward_reenable_rejects_chain_member_port() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "转发套餐", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let forward_id = body["forward"]["id"].as_str().unwrap().to_string();
        let port = body["forward"]["listen_port"].as_i64().unwrap();
        let uri = format!("/api/v1/me/forwards/{forward_id}");

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "停用必须放行：{body}");

        // 停用期间该端口被链成员占用（历史/并发场景）。
        let chain_id = add_chain_member(&state, "成员停用期间占端口", &server_id, port).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({ "enabled": true })),
        )
        .await;
        // 成员路径脱敏：只给通用 409，不泄露占用链的名称 / id / 服务器名。
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_conflict", "{body}");
        assert_eq!(body["params"]["port"], port);
        for field in [
            "holder",
            "holder_id",
            "holder_name",
            "chain_id",
            "name",
            "target_host",
        ] {
            assert!(
                body["params"].get(field).is_none(),
                "成员路径不能返回 {field}：{body}"
            );
        }
        assert!(
            !body.to_string().contains("成员停用期间占端口"),
            "响应不能泄露占用链的名称：{body}"
        );
        assert!(
            !repo::forwards::find_by_id(&state.db.pool, &forward_id)
                .await
                .unwrap()
                .unwrap()
                .enabled,
            "冲突时成员转发必须保持停用"
        );

        // 链成员删掉后再启用成功。
        repo::chains::delete(&state.db.pool, &chain_id)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "释放端口后应可启用：{body}");
        assert_eq!(body["forward"]["enabled"], true);

        // 再次停用后端口被节点占用：同样返回通用 409，不泄露节点名称 / id。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "停用必须放行：{body}");
        add_node(&state, &server_id, port).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_conflict", "{body}");
        assert_eq!(body["params"]["port"], port);
        for field in [
            "holder",
            "holder_id",
            "holder_name",
            "node",
            "node_id",
            "node_tag",
        ] {
            assert!(
                body["params"].get(field).is_none(),
                "成员路径不能返回 {field}：{body}"
            );
        }
        assert!(
            !body.to_string().contains("已有节点"),
            "响应不能泄露占用节点名称：{body}"
        );
    }

    #[tokio::test]
    async fn admin_forward_honors_server_port_policy_for_create_and_actual_port_changes() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        repo::servers::set_port_policy(
            &state.db.pool,
            &server_id,
            Some(30000),
            Some(31000),
            "[8443]",
        )
        .await
        .unwrap();

        // 区间外直接 400，与节点 / 链同一套允许集合。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.port_not_allowed", "{body}");
        assert_eq!(body["params"]["port"], 443);
        assert_eq!(body["params"]["server"], "hk-1");
        // i18n 由 code 提供；后端原文保留参数，英文界面不会回落参数占位。
        assert!(body["error"].as_str().unwrap().contains("443"), "{body}");

        // 区间内与 port_allow 额外端口都允许。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "port_allow 应放行：{body}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(30001)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "区间内应放行：{body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();

        // 实际改到一个不允许的新端口 → 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"listen_port": 8444})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.port_not_allowed", "{body}");

        // 服务器端口范围收紧后：只改目标 / 名字保留旧端口必须 200，
        // 只有真正把 listen_port 改到范围外才 400（与节点 P2 语义一致）。
        repo::servers::set_port_policy(&state.db.pool, &server_id, Some(40000), Some(41000), "[]")
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"target_host": "10.0.0.9"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "只改目标不应被新范围误伤：{body}");
        assert_eq!(body["forward"]["listen_port"], 30001);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"name": "区间收紧后改名"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "只改名不应被新范围误伤：{body}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"listen_port": 30002})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.port_not_allowed");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"listen_port": 40001})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "改到新允许区间内应成功：{body}");
        assert_eq!(body["forward"]["listen_port"], 40001);
    }

    #[tokio::test]
    async fn admin_forward_rejects_targets_that_loop_back_to_this_server() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        repo::servers::set_internal_address(&state.db.pool, &server_id, Some("10.10.0.2"))
            .await
            .unwrap();
        let health = repo::servers::HealthSnapshot {
            interfaces_json: r#"[{"name":"eth0","addresses":["192.168.50.7","2001:db8::9"]}]"#
                .into(),
            interfaces_reported: true,
            ..Default::default()
        };
        repo::servers::update_health(&state.db.pool, &server_id, "test-agent", &health)
            .await
            .unwrap();
        // A hostname resolving to this server's address is the same self-loop.
        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "self.example" => Ok(vec!["1.2.3.4".parse().unwrap()]),
                "public.example" => Ok(vec!["203.0.113.9".parse().unwrap()]),
                other => Err(std::io::Error::other(format!("no fixture for {other}"))),
            };
            Box::pin(async move { result })
        });

        // 服务器 address / internal_address / 网卡 IPv4+IPv6 / 回环 / 解析 IP
        // 且端口与 listener 相同 → 一律 forward.self_loop。
        for host in [
            "1.2.3.4",
            "[::ffff:1.2.3.4]",
            "10.10.0.2",
            "192.168.50.7",
            "2001:db8::9",
            "[2001:db8::9]",
            "127.0.0.1",
            "127.0.0.2",
            "[::1]",
            "self.example",
        ] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &uri,
                Some(json!({
                    "name": format!("self-{host}"),
                    "listen_port": 8601,
                    "target_host": host,
                    "target_port": 8601,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(body["code"], "forward.self_loop", "host={host} body={body}");
            assert_eq!(body["params"]["port"], 8601, "host={host} body={body}");
        }

        // 不同端口，或同端口但目标不是本机（公网 / 内网 / IPv6）→ 正常保存。
        for (host, listen_port, target_port, name) in [
            ("1.2.3.4", 8602, 443, "同机不同端口"),
            ("203.0.113.9", 8603, 8603, "公网同端口"),
            ("10.0.0.8", 8604, 8604, "内网他机同端口"),
            ("2001:db8::1", 8605, 8605, "IPv6 他机同端口"),
            ("public.example", 8606, 8606, "域名解析到公网"),
        ] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &uri,
                Some(json!({
                    "name": name,
                    "listen_port": listen_port,
                    "target_host": host,
                    "target_port": target_port,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "host={host} body={body}");
        }

        // 之前只改 target 时漏掉校验：先创建合法规则，再把目标单独改成自己。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({
                "name": "改目标前",
                "listen_port": 8610,
                "target_host": "10.0.0.8",
                "target_port": 8610,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"target_host": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.self_loop", "{body}");
        // 同时把目标端口换开后就合法。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"target_host": "1.2.3.4", "target_port": 443})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        // 只改 target_port 回到 listener 同端口同样要拦。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"target_port": 8610})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.self_loop", "{body}");

        // 只改名字仍可保存（不因历史规则 / 收紧后的端口范围被误伤）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"name": "历史规则改名"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 历史遗留的自连行：停用必须放行，但重新启用要按旧目标/端口复验并
        // 400；先把目标改到合法地址后才允许重新启用。
        let legacy = repo::forwards::create(
            &state.db.pool,
            &server_id,
            repo::forwards::NewForward {
                name: "历史自连".into(),
                listen_port: 8611,
                target_host: "1.2.3.4".into(),
                target_port: 8611,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let legacy_uri = format!("/api/v1/forwards/{}", legacy.id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &legacy_uri,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["forward"]["enabled"], false);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &legacy_uri,
            Some(json!({"enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.self_loop", "{body}");
        assert!(
            !repo::forwards::find_by_id(&state.db.pool, &legacy.id)
                .await
                .unwrap()
                .unwrap()
                .enabled,
            "被拒绝的重新启用不能把 enabled 写回 true"
        );

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &legacy_uri,
            Some(json!({"target_host": "203.0.113.9"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &legacy_uri,
            Some(json!({"enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "改目标合法后可以重新启用：{body}");
        assert_eq!(body["forward"]["enabled"], true);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &legacy_uri,
            Some(json!({"target_host": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.self_loop", "{body}");
    }

    #[tokio::test]
    async fn blacklist_and_field_validation_return_stable_codes() {
        let (app, _state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");

        // 保留端口：API 10085 / SSH 22。
        for port in [22, 10085] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &uri,
                Some(forward_body(port)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "port={port} body={body}");
            assert_eq!(body["code"], "forward.port_reserved", "port={port}");
            assert_eq!(body["params"]["port"], port);
        }

        // 端口越界。
        for (port, code) in [
            (0, "forward.listen_port_invalid"),
            (65536, "forward.listen_port_invalid"),
        ] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &uri,
                Some(forward_body(port)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "port={port} body={body}");
            assert_eq!(body["code"], code);
        }

        // 目标端口越界。
        let mut body = forward_body(8443);
        body["target_port"] = json!(0);
        let (status, value) = request(&app, Some(&cookie), Method::POST, &uri, Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.target_port_invalid");

        // 目标地址为空 / 超长。
        let mut empty_host = forward_body(8443);
        empty_host["target_host"] = json!("   ");
        let (status, value) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(empty_host)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.target_host_required");

        let mut long_host = forward_body(8443);
        long_host["target_host"] = json!("a".repeat(256));
        let (status, value) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(long_host)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.target_host_too_long");
        assert_eq!(value["params"]["max"], 255);

        // 内部空白 / 控制字符会破坏 realm TOML：一律 400，不能只 trim 首尾。
        for bad in [
            "10.0.0.1\nfoo",
            "10.0.0.1\r\nfoo",
            "exa\tmple.com",
            "foo bar",
            "10.0.0.1\u{0000}",
        ] {
            let mut bad_host = forward_body(8443);
            bad_host["target_host"] = json!(bad);
            let (status, value) =
                request(&app, Some(&cookie), Method::POST, &uri, Some(bad_host)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "bad={bad:?} body={value}");
            assert_eq!(value["code"], "forward.target_host_invalid", "{value}");
            let message = value["error"].as_str().unwrap();
            assert!(
                message.contains("空白") && message.contains("whitespace"),
                "目标地址错误信息要中英双语：{message}"
            );
        }

        // 名称必填。
        let mut no_name = forward_body(8443);
        no_name["name"] = json!("");
        let (status, value) = request(&app, Some(&cookie), Method::POST, &uri, Some(no_name)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.name_required");

        // 合法的 255 字符地址可以通过（边界值）。
        let mut max_host = forward_body(8443);
        max_host["target_host"] = json!("a".repeat(255));
        let (status, value) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(max_host)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(
            value["forward"]["target_host"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            255
        );
    }

    #[tokio::test]
    async fn heartbeat_status_is_merged_and_disappears_with_the_rule() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();

        // 第一轮心跳：监听成功，但加密链握手失败（原因码必须原样带出）。
        repo::forwards::save_status(
            &state.db.pool,
            &server_id,
            &[repo::forwards::NewForwardStatus {
                forward_id: id.clone(),
                listening: true,
                error: String::new(),
                target_ok: Some(false),
                target_error: Some("unknown_issuer".into()),
                targets: Vec::new(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();

        let (_, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(body["items"][0]["runtime"]["listening"], true);
        assert_eq!(body["items"][0]["runtime"]["error"], "");
        assert_eq!(body["items"][0]["runtime"]["target_ok"], false);
        assert_eq!(
            body["items"][0]["runtime"]["target_error"], "unknown_issuer",
            "/forwards 的运行时状态必须带出握手失败原因"
        );
        assert!(body["items"][0]["runtime"]["updated_at"].as_i64().unwrap() > 0);

        // 下一轮心跳失败：错误信息覆盖上一轮，不应残留「成功」。
        repo::forwards::save_status(
            &state.db.pool,
            &server_id,
            &[repo::forwards::NewForwardStatus {
                forward_id: id.clone(),
                listening: false,
                error: "端口已被占用".into(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        let (_, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(body["items"][0]["runtime"]["listening"], false);
        assert_eq!(body["items"][0]["runtime"]["error"], "端口已被占用");
        assert!(
            body["items"][0]["runtime"]["target_error"].is_null(),
            "恢复后不能残留上一轮的失败原因"
        );

        // 删规则后：列表里不再出现（即使状态表还残留旧 id）。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/forwards/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (_, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert!(body["items"].as_array().unwrap().is_empty());

        // 空心跳（Agent 已经没有这条规则）也要能清掉缓存。
        repo::forwards::save_status(&state.db.pool, &server_id, &[])
            .await
            .unwrap();
        let (_, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn forwards_require_admin() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let user = repo::users::create(
            &state.db.pool,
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
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/forwards"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    /// nftables 保存要求 Agent 明确上报能力；成功后期望态必须带 Nftables。
    #[tokio::test]
    async fn nftables_requires_capability_and_reaches_desired_state() {
        use pierwave_proto::ForwardEngine;

        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");

        let mut body = forward_body(8443);
        body["engine"] = json!("nftables");
        let (status, response) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(
            response["code"], "forward.nftables_unavailable",
            "能力未知时必须 fail closed"
        );

        repo::servers::update_health(
            &state.db.pool,
            &server_id,
            "0.8.0",
            &repo::servers::HealthSnapshot {
                nftables_available: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, response) = request(&app, Some(&cookie), Method::POST, &uri, Some(body)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        assert_eq!(response["forward"]["engine"], "nftables");
        let id = response["forward"]["id"].as_str().unwrap();
        let sent = next_forwards(&mut subscription.receiver).await;
        let forward = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(id))
            .expect("nftables 规则必须出现在期望态里");
        assert_eq!(forward.engine, ForwardEngine::Nftables);
    }

    /// 引擎字段：缺省 native、显式 realm 原样下发、PATCH 可切换、非法值 400。
    #[tokio::test]
    async fn engine_defaults_to_native_and_realm_reaches_desired_state() {
        use pierwave_proto::ForwardEngine;

        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);

        // 不填 engine = native（与迁移默认值一致）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["forward"]["engine"], "native",
            "缺省必须是 native，旧客户端行为不变"
        );
        let native_id = body["forward"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            next_forwards(&mut subscription.receiver).await[0].engine,
            ForwardEngine::Native,
            "native 规则下发时也要带引擎（旧 Agent 会忽略）"
        );

        // 显式 realm：响应、列表、期望态三处都要带出来。
        let mut realm_body = forward_body(9443);
        realm_body["engine"] = json!("realm");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(realm_body)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["engine"], "realm");
        let realm_id = body["forward"]["id"].as_str().unwrap().to_string();
        let sent = next_forwards(&mut subscription.receiver).await;
        let realm_forward = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&realm_id))
            .expect("realm 规则必须出现在期望态里");
        assert_eq!(realm_forward.engine, ForwardEngine::Realm);

        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let engines: Vec<&str> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["engine"].as_str().unwrap())
            .collect();
        assert_eq!(engines.len(), 2);
        assert!(
            engines.contains(&"native") && engines.contains(&"realm"),
            "{engines:?}"
        );

        // native → realm：PATCH 只改引擎，期望态立即切换。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{native_id}"),
            Some(json!({"engine": "realm"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["engine"], "realm");
        let sent = next_forwards(&mut subscription.receiver).await;
        let switched = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&native_id))
            .expect("切换引擎后规则仍在期望态里");
        assert_eq!(switched.engine, ForwardEngine::Realm);

        // 非法引擎：400 + 稳定错误码，规则不被创建。
        let mut bad_body = forward_body(10443);
        bad_body["engine"] = json!("wireguard");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(bad_body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.engine_invalid");
        assert_eq!(body["params"]["engine"], "wireguard");
        let (_, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(
            body["items"].as_array().unwrap().len(),
            2,
            "非法引擎不能落库"
        );
    }

    /// UDP 开关：缺省 false（只监听 TCP），开启后透传到期望态，PATCH 能真的关掉。
    #[tokio::test]
    async fn udp_toggle_roundtrips_and_reaches_desired_state() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);

        // 不填 udp = 只监听 TCP（与迁移默认值一致，旧客户端行为不变）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["udp"], false, "缺省必须只开 TCP");
        let tcp_id = body["forward"]["id"].as_str().unwrap().to_string();
        assert!(
            !next_forwards(&mut subscription.receiver).await[0].udp,
            "缺省规则在期望态里也只能是 TCP"
        );

        // 显式开启：响应、期望态、列表三处都要带出来。
        let mut udp_body = forward_body(9443);
        udp_body["udp"] = json!(true);
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(udp_body)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["udp"], true);
        let udp_id = body["forward"]["id"].as_str().unwrap().to_string();
        let sent = next_forwards(&mut subscription.receiver).await;
        let udp_forward = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&udp_id))
            .expect("udp 规则必须出现在期望态里");
        assert!(udp_forward.udp, "udp=true 必须透传到期望态");

        // PATCH 只带 udp 也要被接受（no_update_fields 必须认这个字段）。
        let forward_uri = format!("/api/v1/forwards/{tcp_id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({"udp": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["udp"], true);
        assert!(
            next_forwards(&mut subscription.receiver)
                .await
                .iter()
                .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&tcp_id))
                .unwrap()
                .udp
        );

        // 关掉：false 不能被 COALESCE 当成「不改」。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &forward_uri,
            Some(json!({"udp": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["forward"]["udp"], false,
            "PATCH udp=false 必须真的关掉"
        );
        assert!(
            !next_forwards(&mut subscription.receiver)
                .await
                .iter()
                .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&tcp_id))
                .unwrap()
                .udp,
            "关掉之后期望态必须同步"
        );

        // 列表视图同样平铺 udp：一条关着、一条开着。
        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        let udp_flags: Vec<bool> = items
            .iter()
            .map(|item| item["udp"].as_bool().expect("列表必须平铺 udp"))
            .collect();
        assert_eq!(
            udp_flags.iter().filter(|open| **open).count(),
            1,
            "只有显式开过的那条仍是 true：{udp_flags:?}"
        );
        let by_id = |id: &str| {
            items
                .iter()
                .find(|item| item["id"] == id)
                .map(|item| item["udp"].as_bool().unwrap())
                .expect("规则必须在列表里")
        };
        assert!(!by_id(&tcp_id), "PATCH udp=false 必须落库");
        assert!(by_id(&udp_id), "另一条没被改过，必须保持 true");
    }

    /// 协议模式：三种取值往返；仅 UDP + realm 被拒；非法值有稳定错误码。
    #[tokio::test]
    async fn protocol_modes_roundtrip_and_realm_rejects_udp_only() {
        use pierwave_proto::ForwardProtocol;

        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);
        // 仅 UDP 需要 Agent 协议 >= 16；本用例先用新 Agent。
        repo::servers::update_health(
            &state.db.pool,
            &server_id,
            "0.9.0",
            &repo::servers::HealthSnapshot {
                protocol_version: Some(16),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 缺省 = tcp，期望态也必须是 tcp（不是旧 udp 镜像位的推断结果）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["protocol"], "tcp");
        assert_eq!(body["forward"]["udp"], false);
        let sent = next_forwards(&mut subscription.receiver).await;
        assert_eq!(sent[0].protocol, ForwardProtocol::Tcp);
        assert!(!sent[0].udp);

        // 仅 UDP：落库与下发都以 protocol 为准。
        let mut udp_body = forward_body(9443);
        udp_body["protocol"] = json!("udp");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(udp_body)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["protocol"], "udp");
        assert_eq!(body["forward"]["udp"], false, "仅 UDP 不能把旧位误标成双开");
        let udp_id = body["forward"]["id"].as_str().unwrap().to_string();
        let sent = next_forwards(&mut subscription.receiver).await;
        let udp_forward = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&udp_id))
            .expect("仅 UDP 规则必须下发");
        assert_eq!(udp_forward.protocol, ForwardProtocol::Udp);
        assert!(!udp_forward.udp);

        // both：protocol 与旧镜像位都打开。
        let mut both_body = forward_body(10443);
        both_body["protocol"] = json!("both");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(both_body)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["protocol"], "both");
        assert_eq!(body["forward"]["udp"], true);
        let sent = next_forwards(&mut subscription.receiver).await;
        let both_forward = sent
            .iter()
            .find(|forward| forward.protocol == ForwardProtocol::Both)
            .expect("both 规则必须下发");
        assert!(both_forward.udp, "旧 Agent 仍需收到 udp=true 镜像位");

        // 仅 UDP + realm：保存时就拒绝，不能靠下发时静默双开。
        let mut realm_udp = forward_body(11443);
        realm_udp["engine"] = json!("realm");
        realm_udp["protocol"] = json!("udp");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(realm_udp)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.protocol_udp_requires_native");
        assert_eq!(body["params"]["engine"], "realm");

        // 非法协议：两种字段都走域名层校验。
        let mut bad = forward_body(12443);
        bad["protocol"] = json!("sctp");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.protocol_invalid");
        assert_eq!(body["params"]["protocol"], "sctp");

        // PATCH：已有 realm 规则改成仅 UDP 也必须被拦住。
        let realm_uri = format!("/api/v1/forwards/{udp_id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &realm_uri,
            Some(json!({"engine": "realm"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.protocol_udp_requires_native");

        // 旧客户端只发 udp=true 仍然映射成 both。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{udp_id}"),
            Some(json!({"udp": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["protocol"], "both");
    }

    /// 仅 UDP 的 Agent 能力门禁：未知（NULL）/ 15 拒绝保存，tcp / both 不受影响，
    /// 16 起放行；历史 udp-only 规则在旧 Agent 下进列表 blocked。
    #[tokio::test]
    async fn udp_only_requires_agent_protocol_16() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");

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

        let udp_body = |port: i64| {
            let mut body = forward_body(port);
            body["protocol"] = json!("udp");
            body
        };

        // 从未上报 = 未知：必须拒绝，不能当成新 Agent。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(udp_body(18443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.protocol_requires_agent_upgrade");
        assert_eq!(value["params"]["server"], "hk-1");
        assert_eq!(value["params"]["required"], 16);
        assert_eq!(value["params"]["version"], 0);
        assert!(
            value["error"].as_str().unwrap().contains("升级 Agent"),
            "{value}"
        );

        // 协议 15：旧 Agent，仍然拒绝。
        set_version(&state, &server_id, Some(15)).await;
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(udp_body(18444)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.protocol_requires_agent_upgrade");
        assert_eq!(value["params"]["version"], 15);

        // tcp / both 旧 Agent 能正确理解：必须照常保存。
        let mut tcp_id = String::new();
        for (port, protocol) in [(18445, "tcp"), (18446, "both")] {
            let mut body = forward_body(port);
            body["protocol"] = json!(protocol);
            let (status, value) =
                request(&app, Some(&cookie), Method::POST, &uri, Some(body)).await;
            assert_eq!(status, StatusCode::OK, "{protocol} unexpected: {value}");
            if protocol == "tcp" {
                tcp_id = value["forward"]["id"].as_str().unwrap().to_string();
            }
        }

        // 协议 16：放行。
        set_version(&state, &server_id, Some(16)).await;
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(udp_body(18447)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let udp_id = value["forward"]["id"].as_str().unwrap().to_string();

        // 已保存的 udp-only 规则遇到旧 Agent（版本回退 / 换机）：列表 blocked。
        set_version(&state, &server_id, Some(15)).await;
        let (status, value) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        let item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == udp_id.as_str())
            .expect("udp-only 规则仍在列表里");
        assert_eq!(
            item["blocked_code"],
            "forward.protocol_requires_agent_upgrade"
        );
        assert!(
            item["blocked_reason"]
                .as_str()
                .unwrap()
                .contains("升级 Agent"),
            "{item}"
        );
        // tcp / both 规则不标 blocked（旧响应形状不变）。
        let tcp_item = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["listen_port"] == 18445)
            .unwrap();
        assert!(tcp_item.get("blocked_reason").is_none(), "{tcp_item}");

        // 历史 udp-only 规则仍可停用（不能把用户锁死），渲染层继续跳过。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{udp_id}"),
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["forward"]["enabled"], false);

        // PATCH 把 tcp 规则改成 udp：保存路径同样要门禁。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{tcp_id}"),
            Some(json!({"protocol": "udp"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert_eq!(value["code"], "forward.protocol_requires_agent_upgrade");
    }

    // 避免「只读 token 未使用」的假警告：`admin_id` 在 setup 里只用于建会话。
    #[tokio::test]
    async fn missing_forward_is_404() {
        let (app, _state, cookie, _server_id) = setup().await;
        let uri = "/api/v1/forwards/00000000-0000-0000-0000-000000000000";
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            uri,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "forward.not_found");

        let (status, body) = request(&app, Some(&cookie), Method::DELETE, uri, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "forward.not_found");
    }

    // ------------------------------------------------------------------
    // 用户自助转发（迁移 0044）：配额 / 白名单 / 端口自动分配 / 归属
    // ------------------------------------------------------------------

    async fn make_user(state: &AppState, username: &str) -> (String, String) {
        let user = repo::users::create(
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
        .unwrap();
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        (user.id, format!("{}={token}", crate::auth::SESSION_COOKIE))
    }

    async fn add_server(state: &AppState, name: &str, address: &str) -> String {
        repo::servers::create(&state.db.pool, name, address, "external")
            .await
            .unwrap()
            .0
            .id
    }

    async fn create_forward_package(
        state: &AppState,
        name: &str,
        forward_limit: i64,
        server_ids: &[String],
    ) -> String {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: name.into(),
                quota_bytes: None,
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
        package.id
    }

    async fn bind_user_to_package(state: &AppState, user_id: &str, package_id: &str) {
        bind_user_to_package_until(state, user_id, package_id, None).await;
    }

    async fn bind_user_to_package_until(
        state: &AppState,
        user_id: &str,
        package_id: &str,
        expires_at: Option<i64>,
    ) {
        let package = repo::packages::find_by_id(&state.db.pool, package_id)
            .await
            .unwrap()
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
        .unwrap();
    }

    fn user_forward_body(server_id: &str, host: &str, port: i64) -> Value {
        json!({
            "server_id": server_id,
            "target_host": host,
            "target_port": port,
        })
    }

    /// 条数由套餐 `forward_limit` 限制；服务器必须在该套餐白名单里；
    /// 端口自动分配且请求里的 `listen_port` 被忽略。
    #[tokio::test]
    async fn user_forwards_use_package_quota_and_whitelist() {
        let (app, state, _admin_cookie, server_a) = setup().await;
        let server_b = add_server(&state, "hk-2", "5.6.7.8").await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "两张卡", 2, std::slice::from_ref(&server_a)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        // 不在套餐白名单：403，且不消耗配额。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_b, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_server_not_allowed");
        assert!(
            body["params"].is_null(),
            "未授权服务器不能回显 server_id / server_name：{body}"
        );
        assert!(
            !body.to_string().contains("hk-2"),
            "未授权服务器不能泄露名称：{body}"
        );

        // 第一条：即使请求里带 listen_port 也必须被忽略，由服务端分配。
        let mut body = user_forward_body(&server_a, "10.0.0.8", 443);
        body["listen_port"] = json!(12345);
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let first = &body["forward"];
        let first_id = first["id"].as_str().unwrap().to_string();
        assert_ne!(first["listen_port"], 12345, "用户不能指定端口");
        let first_port = first["listen_port"].as_i64().unwrap();
        assert_eq!(first["protocol"], "tcp", "缺省协议必须是 tcp");
        assert_eq!(first["engine"], "native");
        assert_eq!(first["owner_user_id"], alice_id.as_str());
        assert_eq!(first["server_name"], "hk-1");
        assert_eq!(
            first["entry_address"],
            format!("1.2.3.4:{first_port}"),
            "用户视角必须直接带出入口地址"
        );
        assert_eq!(body["quota"], json!({"limit": 2, "used": 1}));

        // 第二条：换一个目标地址，端口不能与第一条重复。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_a, "10.0.0.9", 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let second_port = body["forward"]["listen_port"].as_i64().unwrap();
        assert_ne!(first_port, second_port, "自动分配不能重复");

        // 第三条：400 + 稳定错误码与插值参数。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_a, "10.0.0.10", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_quota_exceeded");
        assert_eq!(body["params"], json!({"limit": 2, "used": 2}));

        // 列表只含自己的两条，并带 quota / entry_address。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(body["quota"], json!({"limit": 2, "used": 2}));
        for item in items {
            assert_eq!(item["server_id"], server_a.as_str());
            assert_eq!(
                item["entry_address"],
                format!("1.2.3.4:{}", item["listen_port"].as_i64().unwrap())
            );
        }
        assert!(items.iter().any(|item| item["id"] == first_id.as_str()));
    }

    /// 成员创建转发：隐藏服务器 UUID 与随机 UUID 必须拿到完全一致的响应
    /// （无配额 → 400 quota；有配额但未授权 → 403 通用错误），不加载、不泄露
    /// server_name；授权服务器仍可正常创建。
    #[tokio::test]
    async fn member_forward_hidden_and_missing_servers_have_identical_responses() {
        let (app, state, _admin_cookie, server_a) = setup().await;
        let hidden = add_server(&state, "hidden-secret-name", "5.6.7.8").await;
        let random_id = "11111111-1111-1111-1111-111111111111";
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;

        // 无配额（没有套餐）：两类服务器都是同一个 400 quota_exceeded。
        let (hidden_status, hidden_body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&hidden, "10.0.0.8", 443)),
        )
        .await;
        let (random_status, random_body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(random_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(hidden_status, StatusCode::BAD_REQUEST, "{hidden_body}");
        assert_eq!(hidden_status, random_status);
        assert_eq!(hidden_body, random_body, "无配额时隐藏/不存在必须完全一致");
        assert_eq!(hidden_body["code"], "me.forward_quota_exceeded");
        assert_eq!(hidden_body["params"], json!({"limit": 0, "used": 0}));
        assert!(
            !hidden_body.to_string().contains("hidden-secret-name"),
            "不能泄露服务器名称：{hidden_body}"
        );

        // 有配额但白名单只含 server_a：hidden / 随机 UUID 都是通用 403，
        // 响应完全一致（不含 server_id / server_name / 服务器名称）。
        let package_id =
            create_forward_package(&state, "只允许 hk-1", 1, std::slice::from_ref(&server_a)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;
        let (hidden_status, hidden_body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&hidden, "10.0.0.8", 443)),
        )
        .await;
        let (random_status, random_body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(random_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(hidden_status, StatusCode::FORBIDDEN, "{hidden_body}");
        assert_eq!(hidden_status, random_status);
        assert_eq!(hidden_body, random_body, "未授权与不存在必须完全一致");
        assert_eq!(hidden_body["code"], "me.forward_server_not_allowed");
        assert!(
            hidden_body["params"].is_null(),
            "未授权响应不能带 server_id / server_name：{hidden_body}"
        );
        let rendered = hidden_body.to_string();
        assert!(
            !rendered.contains("hidden-secret-name")
                && !rendered.contains(&hidden)
                && !rendered.contains(random_id)
                && !rendered.contains("server_name"),
            "未授权响应泄露服务器信息：{hidden_body}"
        );

        // 白名单通过的服务器仍可正常创建（分配、配额、计费规则不回归）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_a, "10.0.0.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法允许服务器仍应可用：{body}");
        assert_eq!(body["quota"], json!({"limit": 1, "used": 1}));
        assert_eq!(body["forward"]["count_traffic"], true);

        // 计费开关仍先于服务器校验：hidden 传 false 仍是计费错误，不变成 403/404。
        let mut bad_billing = user_forward_body(&hidden, "10.0.0.9", 443);
        bad_billing["count_traffic"] = json!(false);
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(bad_billing),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "me.forward_count_traffic_required");
    }

    /// 成员转发的自连校验：目标命中服务器 address / internal_address /
    /// 网卡地址 / 解析 IP / 回环 / IPv4-mapped，且与**自动分配后**的监听
    /// 端口相同 → forward.self_loop；不同端口或其它主机仍是合法目标。
    #[tokio::test]
    async fn member_forward_rejects_self_loop_with_the_allocated_port() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package =
            create_forward_package(&state, "self-loop", 20, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;
        repo::servers::set_internal_address(&state.db.pool, &server_id, Some("10.10.0.2"))
            .await
            .unwrap();
        let health = repo::servers::HealthSnapshot {
            interfaces_json: r#"[{"name":"eth0","addresses":["192.168.50.7"]}]"#.into(),
            interfaces_reported: true,
            ..Default::default()
        };
        repo::servers::update_health(&state.db.pool, &server_id, "test-agent", &health)
            .await
            .unwrap();
        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "self.example" => Ok(vec!["1.2.3.4".parse().unwrap()]),
                "public.example" => Ok(vec!["203.0.113.9".parse().unwrap()]),
                other => Err(std::io::Error::other(format!("no fixture for {other}"))),
            };
            Box::pin(async move { result })
        });

        // 无端口限制时第一个自动分配端口是 20000：把它作为目标端口即自连。
        for host in [
            "1.2.3.4",
            "[::ffff:1.2.3.4]",
            "10.10.0.2",
            "192.168.50.7",
            "self.example",
        ] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(user_forward_body(&server_id, host, 20_000)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(body["code"], "forward.self_loop", "host={host} body={body}");
            assert_eq!(body["params"]["port"], 20_000, "host={host} body={body}");
        }

        // 同机不同目标端口 / 不同主机同端口仍是合法目标（不误伤）。
        for (host, target_port) in [
            ("1.2.3.4", 443),
            ("203.0.113.9", 20_000),
            ("public.example", 20_000),
        ] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(user_forward_body(&server_id, host, target_port)),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::OK,
                "host={host} port={target_port} body={body}"
            );
        }

        // 历史数据里的自连行（旧洞写入）允许成员停用自救，但不能原样重新启用；
        // 管理员把目标改合法之后，成员再次启用才成功。
        let legacy = repo::forwards::create_owned(
            &state.db.pool,
            &server_id,
            repo::forwards::NewForward {
                name: "legacy-self".into(),
                listen_port: 20_101,
                target_host: "1.2.3.4".into(),
                target_port: 20_101,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &alice_id,
            20,
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/forwards/{}", legacy.id),
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "停用必须放行：{body}");
        assert_eq!(body["forward"]["enabled"], false);

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/forwards/{}", legacy.id),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward.self_loop", "{body}");
        assert!(
            !repo::forwards::find_by_id(&state.db.pool, &legacy.id)
                .await
                .unwrap()
                .unwrap()
                .enabled
        );

        // 管理员把目标改成合法地址（仍停用），成员随后可以正常重新启用。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{}", legacy.id),
            Some(json!({"target_host": "203.0.113.9"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/forwards/{}", legacy.id),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "改目标合法后可启用：{body}");
        assert_eq!(body["forward"]["enabled"], true);
    }

    /// 成员自助转发的目标地址拒绝 loopback / unspecified / link-local /
    /// multicast（IPv4、IPv6、IPv4-mapped 与主机名解析结果）；管理员不受影响。
    #[tokio::test]
    async fn member_forward_rejects_ssrf_targets_but_admin_is_exempt() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package =
            create_forward_package(&state, "SSRF", 20, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;

        for host in [
            "127.0.0.1",
            "127.8.9.10",
            "0.0.0.0",
            "169.254.169.254",
            "224.0.0.1",
            "::1",
            "[::1]",
            "::",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            // 共享地址 / 云元数据（IPv4 与 AWS IPv6）。
            "100.64.0.1",
            "100.100.100.200",
            "::ffff:100.64.0.1",
            "fd00:ec2::254",
            "[fd00:ec2::254]",
            "localhost",
        ] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(user_forward_body(&server_id, host, 443)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(
                body["code"], "forward.target_host_forbidden",
                "host={host} body={body}"
            );
            assert_eq!(body["params"]["host"], host);
        }

        // 被拒绝的请求不能消耗配额。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());
        assert_eq!(body["quota"], json!({"limit": 20, "used": 0}));

        // 私网目标不在禁止范围（本次只封本机 / 云元数据 / 链路本地 / 组播）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        // 普通 ULA 字面量仍按既有内网转发用法放行（只点名拒绝元数据端点）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "fc00::1", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "普通 ULA 不应被误伤：{body}");

        // 管理员管理端接口不受影响：仍可把本机端口挂出去。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(json!({
                "name": "管理员本机",
                "listen_port": 18991,
                "target_host": "127.0.0.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "administrator: {body}");
        assert_eq!(body["forward"]["target_host"], "127.0.0.1");
    }

    /// DNS 失败/超时不能按「未知即放行」；主机名解析到内网（私有/链路本地/
    /// 元数据/回环）必须拒绝。直填 RFC1918 仍是既有内网用法，管理员完全不受限。
    #[tokio::test]
    async fn member_forward_rejects_dns_failure_and_internal_resolution() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package =
            create_forward_package(&state, "DNS", 20, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;

        state.target_guard.set_lookup(|host, _port| {
            let result: std::io::Result<Vec<std::net::IpAddr>> = match host.as_str() {
                "rebind.example" => Ok(vec!["10.9.9.9".parse().unwrap()]),
                "metadata.example" => Ok(vec!["169.254.169.254".parse().unwrap()]),
                "shared.example" => Ok(vec!["100.100.100.200".parse().unwrap()]),
                "aws6.example" => Ok(vec!["fd00:ec2::254".parse().unwrap()]),
                "loopback.example" => Ok(vec!["127.0.0.1".parse().unwrap()]),
                "public.example" => Ok(vec!["1.1.1.1".parse().unwrap()]),
                "broken.example" => Err(std::io::Error::other("nxdomain")),
                other => Err(std::io::Error::other(format!("no fixture for {other}"))),
            };
            Box::pin(async move { result })
        });

        // 解析失败：400 `forward.target_host_unresolvable`，中英双语。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "broken.example", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
        assert_eq!(body["code"], "forward.target_host_unresolvable");
        assert_eq!(body["params"]["host"], "broken.example");
        let error = body["error"].as_str().unwrap();
        assert!(error.contains("解析失败或超时"), "error={error}");
        assert!(error.contains("could not be resolved"), "error={error}");

        // 解析到私有 / 链路本地元数据 / 回环：一律 forbidden。
        for host in [
            "rebind.example",
            "metadata.example",
            "shared.example",
            "aws6.example",
            "loopback.example",
        ] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(user_forward_body(&server_id, host, 443)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(
                body["code"], "forward.target_host_forbidden",
                "host={host} body={body}"
            );
            let error = body["error"].as_str().unwrap();
            assert!(error.contains("目标地址"), "host={host} error={error}");
            assert!(
                error.contains("target address"),
                "host={host} error={error}"
            );
        }

        // 失败的请求不消耗配额；解析到公网才允许保存。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());
        assert_eq!(body["quota"], json!({"limit": 20, "used": 0}));

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "public.example", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["target_host"], "public.example");

        // 管理员仍可把解析失败的主机名 / 本机地址挂出去。
        for (name, host, listen_port) in [
            ("管理员解析失败", "broken.example", 18991),
            ("管理员本机", "127.0.0.1", 18992),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin_cookie),
                Method::POST,
                &format!("/api/v1/servers/{server_id}/forwards"),
                Some(json!({
                    "name": name,
                    "listen_port": listen_port,
                    "target_host": host,
                    "target_port": 443,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "host={host} body={body}");
            assert_eq!(body["forward"]["target_host"], host);
        }
    }

    /// 用户只能看/改/删自己的；管理员仍可用原管理端接口删任意规则。
    #[tokio::test]
    async fn user_forwards_are_scoped_to_the_owner_and_admin_keeps_access() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let (bob_id, bob_cookie) = make_user(&state, "bob").await;
        let alice_package =
            create_forward_package(&state, "A", 1, std::slice::from_ref(&server_id)).await;
        let bob_package =
            create_forward_package(&state, "B", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &alice_package).await;
        bind_user_to_package(&state, &bob_id, &bob_package).await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();

        // 别人的列表为空。
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());

        // 别人的改/删都按「不存在」处理，不能靠错误码探测 id。
        let uri = format!("/api/v1/me/forwards/{id}");
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_not_found");
        let (status, body) = request(&app, Some(&bob_cookie), Method::DELETE, &uri, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_not_found");

        // 本人可以停用/启用。
        for enabled in [false, true] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::PATCH,
                &uri,
                Some(json!({"enabled": enabled})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "unexpected: {body}");
            assert_eq!(body["forward"]["enabled"], enabled);
        }
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "request.no_update_fields");

        // 管理员列表能看出归属，也能删任意一条。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/forwards"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.as_str())
            .expect("管理员列表应包含用户转发");
        assert_eq!(item["owner_user_id"], alice_id.as_str());

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::DELETE,
            &format!("/api/v1/forwards/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());

        // 管理员创建的规则 owner_user_id 为空，且旧响应形状不出现该字段。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(forward_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(
            body["forward"].get("owner_user_id").is_none(),
            "管理员创建的规则不应多出 owner 字段：{body}"
        );
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(
            body["items"].as_array().unwrap().is_empty(),
            "用户列表不能出现管理员创建的转发"
        );
    }

    /// 计费开关：成员列表带 `count_traffic`，创建/更新都不能关闭计费；
    /// 管理员不受限。别人的规则仍按 404 处理。
    #[tokio::test]
    async fn user_forwards_must_keep_billing_on_but_admin_can_toggle() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let (_bob_id, bob_cookie) = make_user(&state, "bob").await;
        let package =
            create_forward_package(&state, "A", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;

        // 成员创建时显式关计费：400，且不消耗配额 / 不落库。
        let mut body = user_forward_body(&server_id, "10.0.0.8", 443);
        body["count_traffic"] = json!(false);
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_count_traffic_required");
        assert!(
            body["error"]
                .as_str()
                .unwrap_or_default()
                .contains("member-created"),
            "错误文案必须带英文兜底：{body}"
        );

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            body["forward"]["count_traffic"], true,
            "用户自助转发默认计入套餐：{body}"
        );

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.as_str())
            .expect("列表应包含刚创建的转发");
        assert_eq!(item["count_traffic"], true);

        // 别人的规则按「不存在」处理（404，不是 403）。
        let uri = format!("/api/v1/me/forwards/{id}");
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"count_traffic": true})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_not_found");

        // 越权的 false 也必须是 404（归属判断先于计费门禁），不能用 400 探测。
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"count_traffic": false})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_not_found");

        // 成员不能关计费：400，且规则保持计费 / 启用状态不变。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"count_traffic": false})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_count_traffic_required");

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"enabled": false, "count_traffic": false})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_count_traffic_required");

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/forwards",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.as_str())
            .expect("列表应包含刚创建的转发");
        assert_eq!(item["count_traffic"], true, "失败的 PATCH 不能改计费");
        assert_eq!(item["enabled"], true, "失败的 PATCH 不能顺手停用");

        // 显式 true 与省略等价：允许（前端勾回开启不会报错）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({"count_traffic": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["count_traffic"], true);
        assert_eq!(body["forward"]["enabled"], true, "只改计费不能顺手停用");

        // 空 PATCH 仍是 400。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &uri,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "request.no_update_fields");

        // 管理员列表能读到同一条规则的计费开关，也能通过全局 PATCH 改。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/forwards"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let admin_item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.as_str())
            .expect("管理员列表应包含用户转发");
        assert_eq!(admin_item["count_traffic"], true);

        // 管理员不受「成员不能关计费」限制：可以关，也可以再打开。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"count_traffic": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["count_traffic"], false);

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{id}"),
            Some(json!({"count_traffic": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["count_traffic"], true);

        // 管理员创建时也可以直接指定（含 false）；旧请求缺省仍是 false。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(json!({
                "name": "管理员计费",
                "listen_port": 8443,
                "target_host": "10.0.0.8",
                "target_port": 443,
                "count_traffic": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["count_traffic"], true);

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(json!({
                "name": "管理员不计费",
                "listen_port": 8445,
                "target_host": "10.0.0.8",
                "target_port": 443,
                "count_traffic": false,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["forward"]["count_traffic"], false,
            "管理员创建时显式关计费必须成功"
        );

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(json!({
                "name": "管理员默认",
                "listen_port": 8444,
                "target_host": "10.0.0.8",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["count_traffic"], false);
    }

    /// 所有「开启计费」路径在服务器离线时都必须写「待对齐」，不能沿用旧心跳。
    ///
    /// 覆盖管理员 PATCH、用户 PATCH 与创建时 count_traffic=true 三条路径。
    #[tokio::test]
    async fn enabling_metering_while_offline_pends_on_every_path() {
        let (app, state, admin_cookie, server_id) = setup().await;

        // 管理员 PATCH：先建一条不计费规则，保存一次旧心跳后把服务器标记离线。
        let mut body = forward_body(18400);
        body["count_traffic"] = json!(false);
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/forwards"),
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let admin_id = body["forward"]["id"].as_str().unwrap().to_string();
        repo::forwards::save_status(
            &state.db.pool,
            &server_id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(&admin_id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(1000),
                traffic_out: Some(0),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        repo::servers::mark_offline(&state.db.pool, &server_id)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{admin_id}"),
            Some(json!({"count_traffic": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let stored = repo::forwards::find_by_id(&state.db.pool, &admin_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.last_traffic_in,
            pierwave_domain::repo::forwards::PENDING_TRAFFIC_BASELINE,
            "管理员 PATCH 在离线时必须标记待对齐"
        );

        // 用户 PATCH：先建（默认计费），由管理员关掉，保存旧心跳后离线，
        // 最后成员自己重新开启（成员不能关计费，但可以保持 / 打开）。
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package =
            create_forward_package(&state, "A", 2, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let user_id = body["forward"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/forwards/{user_id}"),
            Some(json!({"count_traffic": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        repo::servers::mark_online(&state.db.pool, &server_id)
            .await
            .unwrap();
        repo::forwards::save_status(
            &state.db.pool,
            &server_id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(&user_id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(1000),
                traffic_out: Some(0),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        repo::servers::mark_offline(&state.db.pool, &server_id)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/forwards/{user_id}"),
            Some(json!({"count_traffic": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let stored = repo::forwards::find_by_id(&state.db.pool, &user_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.last_traffic_in,
            pierwave_domain::repo::forwards::PENDING_TRAFFIC_BASELINE,
            "用户 PATCH 在离线时必须标记待对齐"
        );

        // 创建时 count_traffic=true：新规则没有历史计数，基线从 0 开始。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let fresh_id = body["forward"]["id"].as_str().unwrap().to_string();
        let stored = repo::forwards::find_by_id(&state.db.pool, &fresh_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.last_traffic_in, 0,
            "新规则从 0 开始计费，不能因离线而丢掉创建后的流量"
        );

        // 重连后，待对齐的两条规则只在第一轮对齐；新规则照常从 0 计。
        repo::servers::mark_online(&state.db.pool, &server_id)
            .await
            .unwrap();
        let statuses: Vec<_> = [&admin_id, &user_id, &fresh_id]
            .into_iter()
            .map(|id| repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(9000),
                traffic_out: Some(0),
                probe_attempts: None,
                probe_failures: None,
            })
            .collect();
        repo::forwards::save_status(&state.db.pool, &server_id, &statuses)
            .await
            .unwrap();
        let report = repo::forward_traffic::run_round(&state.db.pool, 1_700_000_000)
            .await
            .unwrap();
        assert_eq!(
            report.bytes, 9000,
            "只有离线创建的新规则计 9000；两条 PATCH 开启的规则第一轮只对齐"
        );
    }

    /// 自动分配遵守服务器端口策略与已占用端口；耗尽时是 400 而不是换池。
    #[tokio::test]
    async fn user_forward_ports_follow_the_server_port_policy() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        repo::servers::set_port_policy(&state.db.pool, &server_id, Some(30000), Some(30002), "[]")
            .await
            .unwrap();
        // 30000 已被节点占用：自动分配必须绕开。
        add_node(&state, &server_id, 30000).await;

        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "三张卡", 3, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let mut ports = Vec::new();
        for host in ["10.0.0.8", "10.0.0.9"] {
            let mut body = user_forward_body(&server_id, host, 443);
            body["listen_port"] = json!(12345);
            let (status, response) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "unexpected: {response}");
            ports.push(response["forward"]["listen_port"].as_i64().unwrap());
        }
        assert_eq!(ports, vec![30001, 30002], "只能从允许区间里取空闲端口");

        // 允许集合已满：400（复用链的分配耗尽错误码），不会回退到 20000 池。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.10", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_allowed_exhausted");
    }

    /// 套餐 API 接受并返回 `forward_limit` / `forward_server_ids`；
    /// 改套餐后下一条请求立即按新值判定（无缓存）。
    #[tokio::test]
    async fn package_forward_rules_roundtrip_and_take_effect_immediately() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let server_b = add_server(&state, "hk-2", "5.6.7.8").await;

        // 非法配额 / 不存在的服务器都不能落库。
        for (body, code) in [
            (
                json!({"name": "负数", "forward_limit": -1}),
                "package.forward_limit_invalid",
            ),
            (
                json!({"name": "坏服务器", "forward_limit": 1, "forward_server_ids": ["nope"]}),
                "package.forward_server_not_found",
            ),
        ] {
            let (status, response) = request(
                &app,
                Some(&admin_cookie),
                Method::POST,
                "/api/v1/packages",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
            assert_eq!(response["code"], code);
        }

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "自助卡",
                "forward_limit": 1,
                "forward_server_ids": [server_id.clone()],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["forward_limit"], 1);
        assert_eq!(
            body["package"]["forward_server_ids"],
            json!([server_id.clone()])
        );
        let package_id = body["package"]["id"].as_str().unwrap().to_string();

        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_quota_exceeded");

        // 改成 2：立即可再建一条。
        let package_uri = format!("/api/v1/packages/{package_id}");
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &package_uri,
            Some(json!({"forward_limit": 2})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["forward_limit"], 2);
        assert_eq!(
            body["package"]["forward_server_ids"],
            json!([server_id.clone()]),
            "只改配额时白名单必须保持不变"
        );
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        // 清空白名单但仍有条数：保存校验直接 400（S3）。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &package_uri,
            Some(json!({"forward_server_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.forward_servers_required");

        // 历史数据（直接写库的空白名单）仍按运行期规则 403，
        // 证明上面的 400 只挡新写入，不会让老的坏数据变成 500。
        repo::packages::set_forward_rules(&state.db.pool, &package_id, 2, &[])
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.10", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_server_not_allowed");

        // 关闭配额：立即 400，而不是继续沿用旧值。
        let (status, _) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &package_uri,
            Some(json!({"forward_limit": 0, "forward_server_ids": [server_b]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.10", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_quota_exceeded");
        assert_eq!(body["params"]["limit"], 0);
    }

    /// 只有生效中（未过期 / 未停用 / 未用尽）的套餐才发放额度。
    #[tokio::test]
    async fn only_active_packages_grant_forward_quota() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;

        // 过期套餐：limit 再大也不生效。
        let expired =
            create_forward_package(&state, "过期卡", 5, std::slice::from_ref(&server_id)).await;
        bind_user_to_package_until(&state, &alice_id, &expired, Some(repo::now() - 60)).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_quota_exceeded");
        assert_eq!(body["params"], json!({"limit": 0, "used": 0}));

        // 生效套餐：limit 1 可用。
        let active =
            create_forward_package(&state, "生效卡", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &active).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        // 停用该套餐实例：下一条请求立即不再授权。
        let views = repo::user_packages::list_views_by_user(&state.db.pool, &alice_id)
            .await
            .unwrap();
        let instance = views
            .iter()
            .find(|view| view.package_id == active)
            .expect("套餐实例必须存在");
        repo::user_packages::update(
            &state.db.pool,
            &instance.id,
            repo::user_packages::UpdateUserPackage {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.forward_quota_exceeded");
        assert_eq!(body["params"]["limit"], 0, "停用套餐不再发条数");
    }

    /// 协议：缺省 tcp、允许 both；udp 沿用 Agent 能力门禁。
    #[tokio::test]
    async fn user_forward_protocol_defaults_and_udp_gate() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "协议卡", 10, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let mut body = user_forward_body(&server_id, "10.0.0.8", 443);
        body["protocol"] = json!("both");
        let (status, response) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        assert_eq!(response["forward"]["protocol"], "both");

        // Agent 协议未知：仅 UDP 必须 400（旧 Agent 会静默只监听 TCP）。
        let udp_body = |port: i64| {
            let mut body = user_forward_body(&server_id, "10.0.0.9", port);
            body["protocol"] = json!("udp");
            body
        };
        let (status, response) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(udp_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {response}");
        assert_eq!(response["code"], "forward.protocol_requires_agent_upgrade");

        repo::servers::update_health(
            &state.db.pool,
            &server_id,
            "0.9.0",
            &repo::servers::HealthSnapshot {
                protocol_version: Some(16),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, response) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(udp_body(8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {response}");
        assert_eq!(response["forward"]["protocol"], "udp");
    }

    /// 审计只记 id / 目标 / 端口，不写用户名等隐私字段。
    #[tokio::test]
    async fn user_forward_audit_has_no_user_privacy() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "审计卡", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();
        let listen_port = body["forward"]["listen_port"].as_i64().unwrap();
        let (status, _) = request(
            &app,
            Some(&alice_cookie),
            Method::DELETE,
            &format!("/api/v1/me/forwards/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        type AuditDetailRow = (String, Option<String>, Option<String>, Option<String>);
        let rows: Vec<AuditDetailRow> = sqlx::query_as(
            "SELECT action, target, detail, actor_id FROM audit_log
             WHERE action LIKE 'user_forward.%' ORDER BY created_at ASC, rowid ASC",
        )
        .fetch_all(&state.db.pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2, "创建和删除各一条审计");
        let actions: Vec<&str> = rows.iter().map(|row| row.0.as_str()).collect();
        assert_eq!(actions, vec!["user_forward.create", "user_forward.delete"]);
        for (_action, target, detail, actor_id) in rows {
            assert_eq!(
                target.as_deref(),
                Some(id.as_str()),
                "target 必须是 forward id"
            );
            assert_eq!(actor_id.as_deref(), Some(alice_id.as_str()));
            let detail = detail.unwrap();
            assert!(!detail.contains("alice"), "detail 不能出现用户名：{detail}");
            assert!(detail.contains(&id), "detail 必须带 forward id：{detail}");
            assert!(
                detail.contains(&listen_port.to_string()),
                "detail 必须带端口：{detail}"
            );
            assert!(detail.contains("10.0.0.8"), "detail 必须带目标：{detail}");
        }
    }

    /// 成员自助启用/停用也要写审计（Wave 1-C-03）：与 create/delete 同表同口径。
    #[tokio::test]
    async fn user_forward_update_writes_audit() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package_id =
            create_forward_package(&state, "审计卡", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package_id).await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/forwards",
            Some(user_forward_body(&server_id, "10.0.0.8", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["forward"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/forwards/{id}"),
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        type AuditRow = (String, Option<String>, Option<String>, Option<String>);
        let rows: Vec<AuditRow> = sqlx::query_as(
            "SELECT action, target, detail, actor_id FROM audit_log
             WHERE action = 'user_forward.update'",
        )
        .fetch_all(&state.db.pool)
        .await
        .unwrap();
        assert_eq!(
            rows.len(),
            1,
            "启用/停用必须写一条 user_forward.update：{rows:?}"
        );
        let (action, target, detail, actor_id) = &rows[0];
        assert_eq!(action, "user_forward.update");
        assert_eq!(target.as_deref(), Some(id.as_str()));
        assert_eq!(actor_id.as_deref(), Some(alice_id.as_str()));
        let detail: Value = serde_json::from_str(detail.as_deref().unwrap()).unwrap();
        assert_eq!(detail["forward_id"], id);
        assert_eq!(detail["fields"], json!(["enabled"]));
        assert_eq!(detail["enabled"], false);
        assert!(
            !detail.to_string().contains("alice"),
            "detail 不能出现用户名：{detail}"
        );
    }

    /// 未登录访问 `/me/forwards` 一律 401。
    #[tokio::test]
    async fn user_forward_endpoints_require_login() {
        let (app, _state, _admin_cookie, server_id) = setup().await;
        for (method, uri, body) in [
            (Method::GET, "/api/v1/me/forwards".to_string(), None),
            (
                Method::POST,
                "/api/v1/me/forwards".to_string(),
                Some(user_forward_body(&server_id, "10.0.0.8", 443)),
            ),
            (
                Method::PATCH,
                "/api/v1/me/forwards/00000000-0000-0000-0000-000000000000".to_string(),
                Some(json!({"enabled": false})),
            ),
            (
                Method::DELETE,
                "/api/v1/me/forwards/00000000-0000-0000-0000-000000000000".to_string(),
                None,
            ),
        ] {
            let (status, _) = request(&app, None, method, &uri, body).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
        }
    }
    /// 并发自助创建不能突破配额：两个请求同时到达时只能成功一条，
    /// 另一条必须是可读的 400（而不是两个都插入或第二个变成 500）。
    #[tokio::test]
    async fn concurrent_user_forward_creates_cannot_exceed_the_quota() {
        let (app, state, _admin_cookie, server_id) = setup().await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let package =
            create_forward_package(&state, "单条", 1, std::slice::from_ref(&server_id)).await;
        bind_user_to_package(&state, &alice_id, &package).await;

        let first_body = user_forward_body(&server_id, "10.0.0.8", 443);
        let second_body = user_forward_body(&server_id, "10.0.0.9", 8443);
        let (first, second) = tokio::join!(
            request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(first_body),
            ),
            request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/forwards",
                Some(second_body),
            ),
        );

        let mut statuses = [first.0, second.0];
        statuses.sort();
        assert_eq!(
            statuses,
            [StatusCode::OK, StatusCode::BAD_REQUEST],
            "只能成功一条：first={:?} second={:?}",
            first.1,
            second.1
        );
        let rejected = if first.0 == StatusCode::BAD_REQUEST {
            &first.1
        } else {
            &second.1
        };
        assert_eq!(
            rejected["code"], "me.forward_quota_exceeded",
            "失败原因必须是配额，而不是端口冲突/500：{rejected}"
        );
        assert_eq!(
            repo::forwards::count_by_owner(&state.db.pool, &alice_id)
                .await
                .unwrap(),
            1,
            "并发创建不能写入两条"
        );
    }

    // ---- 转发日表对账（GET /api/v1/forward-traffic）----

    async fn create_plain_user(state: &AppState, username: &str) -> (String, String) {
        let user = repo::users::create(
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
        .unwrap();
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        (user.id, format!("{}={token}", crate::auth::SESSION_COOKIE))
    }

    async fn create_owned_forward(
        state: &AppState,
        server_id: &str,
        owner: &str,
        port: i64,
    ) -> String {
        repo::forwards::create_owned(
            &state.db.pool,
            server_id,
            repo::forwards::NewForward {
                name: format!("fwd-{port}"),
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

    fn days_ago(days: i64) -> String {
        pierwave_domain::time::business_date(repo::now() - days * 86_400)
    }

    #[tokio::test]
    async fn forward_traffic_requires_admin_and_valid_days() {
        let (app, state, admin_cookie, _server) = setup().await;
        let uri = "/api/v1/forward-traffic?days=7";

        let (status, _) = request(&app, None, Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "未登录必须 401");

        let (_plain_id, plain_cookie) = create_plain_user(&state, "plain").await;
        let (status, body) = request(&app, Some(&plain_cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "非管理员必须 403: {body}");

        for days in ["0", "91", "abc", "1.5"] {
            let uri = format!("/api/v1/forward-traffic?days={days}");
            let (status, body) = request(&app, Some(&admin_cookie), Method::GET, &uri, None).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], "forward_usage.days_invalid", "{body}");
        }

        // 缺省 days=7，空数据也要返回补齐的 7 天。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/forward-traffic",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 0);
        assert_eq!(body["totals"]["weighted"], 0);
        assert_eq!(body["days"].as_array().unwrap().len(), 7);
        assert_eq!(body["by_forward"], json!([]));

        // 上界 90 合法，并且同样补齐所有日期。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/forward-traffic?days=90",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"].as_array().unwrap().len(), 90);
    }

    #[tokio::test]
    async fn forward_traffic_filters_window_and_dimensions() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, _) = create_plain_user(&state, "alice").await;
        let (bob_id, _) = create_plain_user(&state, "bob").await;
        let alice_fwd = create_owned_forward(&state, &server_id, &alice_id, 21001).await;
        let bob_fwd = create_owned_forward(&state, &server_id, &bob_id, 21002).await;

        let today = days_ago(0);
        let yesterday = days_ago(1);
        let outside = days_ago(10);
        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &today,
            &alice_fwd,
            &alice_id,
            100,
            120,
        )
        .await
        .unwrap();
        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &yesterday,
            &alice_fwd,
            &alice_id,
            50,
            60,
        )
        .await
        .unwrap();
        repo::forward_traffic::accumulate_daily(&state.db.pool, &today, &bob_fwd, &bob_id, 7, 8)
            .await
            .unwrap();
        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &outside,
            &alice_fwd,
            &alice_id,
            999,
            999,
        )
        .await
        .unwrap();

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/forward-traffic?days=3",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 157, "窗口外 999 不能计入");
        assert_eq!(body["totals"]["weighted"], 188);
        let days = body["days"].as_array().unwrap();
        assert_eq!(days.len(), 3);
        assert_eq!(days[1]["day"], yesterday);
        assert_eq!(days[1]["bytes"], 50);
        assert_eq!(days[2]["day"], today);
        assert_eq!(days[2]["bytes"], 107);
        assert_eq!(days[2]["weighted"], 128);
        let rows = body["by_forward"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["forward_id"], alice_fwd, "按 weighted 降序");
        assert_eq!(rows[0]["name"], format!("fwd-{}", 21001));
        assert_eq!(rows[0]["user_name"], "alice");
        assert_eq!(rows[0]["bytes"], 150);
        assert_eq!(rows[0]["weighted"], 180);
        assert_eq!(rows[0]["forward_deleted"], false);
        assert_eq!(rows[0]["user_deleted"], false);

        let query = format!("/api/v1/forward-traffic?days=3&user_id={alice_id}");
        let (status, body) = request(&app, Some(&admin_cookie), Method::GET, &query, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 150);
        assert_eq!(body["by_forward"].as_array().unwrap().len(), 1);

        let query = format!("/api/v1/forward-traffic?days=3&forward_id={bob_fwd}&user_id={bob_id}");
        let (status, body) = request(&app, Some(&admin_cookie), Method::GET, &query, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 7);
        assert_eq!(body["totals"]["weighted"], 8);
        assert_eq!(
            body["by_forward"].as_array().unwrap()[0]["user_name"],
            "bob"
        );
    }

    #[tokio::test]
    async fn forward_traffic_keeps_deleted_forward_and_user_rows() {
        let (app, state, admin_cookie, server_id) = setup().await;
        let (alice_id, _) = create_plain_user(&state, "alice").await;
        let (bob_id, _) = create_plain_user(&state, "bob").await;
        let alice_fwd = create_owned_forward(&state, &server_id, &alice_id, 21101).await;
        let bob_fwd = create_owned_forward(&state, &server_id, &bob_id, 21102).await;
        let today = days_ago(0);

        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &today,
            &alice_fwd,
            &alice_id,
            10,
            20,
        )
        .await
        .unwrap();
        repo::forward_traffic::accumulate_daily(&state.db.pool, &today, &bob_fwd, &bob_id, 30, 40)
            .await
            .unwrap();

        // 只删转发：用户还在；删用户：用户名下转发一并删除。
        repo::forwards::delete(&state.db.pool, &alice_fwd)
            .await
            .unwrap();
        repo::users::delete(&state.db.pool, &bob_id).await.unwrap();

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/forward-traffic?days=7",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 40, "删除不能让历史行消失");
        let rows = body["by_forward"].as_array().unwrap();
        assert_eq!(rows.len(), 2);

        let alice_row = rows
            .iter()
            .find(|row| row["user_id"] == alice_id)
            .expect("转发行必须保留");
        assert_eq!(alice_row["name"], "已删除");
        assert_eq!(alice_row["forward_deleted"], true);
        assert_eq!(alice_row["user_name"], "alice");
        assert_eq!(alice_row["user_deleted"], false);

        let bob_row = rows
            .iter()
            .find(|row| row["user_id"] == bob_id)
            .expect("已删用户的行必须保留");
        assert_eq!(bob_row["name"], "已删除");
        assert_eq!(bob_row["user_name"], "已删除");
        assert_eq!(bob_row["forward_deleted"], true);
        assert_eq!(bob_row["user_deleted"], true);
    }

    /// PROXY protocol v2：旧 Agent / UDP 组合 / 非 native 引擎都必须拒绝保存；
    /// 新 Agent 保存后开关原样进期望态；历史配置遇到旧 Agent 进列表 blocked，
    /// 且绝不把开关静默改回 false。
    #[tokio::test]
    async fn proxy_protocol_requires_tcp_native_and_agent_28() {
        let (app, state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);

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

        // 旧 Agent（27）：保存被拒，错误码必须是明确的「需要升级 Agent」。
        set_version(&state, &server_id, 27).await;
        let mut body = forward_body(8443);
        body["proxy_protocol"] = json!(true);
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(
            body["code"], "forward.proxy_protocol_requires_agent_upgrade",
            "旧 Agent 必须拒绝而不是静默忽略"
        );
        assert_eq!(body["params"]["required"], 28);
        assert_eq!(body["params"]["version"], 27);

        // 旧 Agent + UDP 组合：协议冲突比「升级 Agent」更具体，必须优先返回。
        let mut old_both = forward_body(8446);
        old_both["proxy_protocol"] = json!(true);
        old_both["protocol"] = json!("both");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(old_both)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.proxy_protocol_requires_tcp");

        // 新 Agent（28）：UDP 组合与非 native 引擎仍被拒绝。
        set_version(&state, &server_id, 28).await;
        let mut both = forward_body(8444);
        both["proxy_protocol"] = json!(true);
        both["protocol"] = json!("both");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(both)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.proxy_protocol_requires_tcp");

        let mut realm = forward_body(8445);
        realm["proxy_protocol"] = json!(true);
        realm["engine"] = json!("realm");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(realm)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.proxy_protocol_requires_native");

        // TCP + native：正常保存，并在期望态里带 proxy_protocol=true。
        let mut good = forward_body(9443);
        good["proxy_protocol"] = json!(true);
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(good)).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["forward"]["proxy_protocol"], true);
        let id = body["forward"]["id"].as_str().unwrap().to_string();
        let sent = next_forwards(&mut subscription.receiver).await;
        let desired = sent
            .iter()
            .find(|forward| forward.id == pierwave_domain::forwards::desired_id(&id))
            .expect("开启 PROXY protocol 的规则必须下发");
        assert!(desired.proxy_protocol);

        // 历史配置遇到旧 Agent：列表 blocked，但开关仍是 true（不静默降级）。
        set_version(&state, &server_id, 27).await;
        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id.as_str())
            .expect("规则必须仍在列表里");
        assert_eq!(
            item["blocked_code"], "forward.proxy_protocol_requires_agent_upgrade",
            "历史配置必须标 blocked，不能假装能透传"
        );
        assert_eq!(item["proxy_protocol"], true, "开关不能被静默改回 false");
    }

    /// forward 写路径接入 write_apply 的合并窗口：同一服务器窗口内的两次创建
    /// 只渲染 / 下发一次，配置版本只 +1；响应也带上写路径确认字段。
    #[tokio::test]
    async fn forward_writes_inside_the_window_coalesce_into_one_apply() {
        let (_, state, cookie, server_id) = setup().await;
        let state = state.with_write_apply_window(Duration::from_millis(400));
        let app = crate::app::router(state.clone());
        let uri = format!("/api/v1/servers/{server_id}/forwards");
        let mut subscription = state.hub.subscribe(&server_id);

        let mut first = forward_body(8443);
        first["name"] = json!("合并 A");
        // 两条都用 realm：同一主机只有一份 realm 配置/进程，合并窗口直接决定
        // 一次编辑风暴会重启整机唯一 realm 进程几次。
        first["engine"] = json!("realm");
        let mut second = forward_body(8444);
        second["name"] = json!("合并 B");
        second["engine"] = json!("realm");
        let (a, b) = tokio::join!(
            request(&app, Some(&cookie), Method::POST, &uri, Some(first)),
            request(&app, Some(&cookie), Method::POST, &uri, Some(second)),
        );
        let (status, body) = a;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["apply_pending"], true, "测试里无 Agent ACK：{body}");
        assert!(body.get("applied").is_some(), "响应要带写路径字段: {body}");
        let (status, body) = b;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        // 窗口内两次 POST 合并成一次 Desired：里面两条规则都在。
        let sent = next_forwards(&mut subscription.receiver).await;
        assert_eq!(sent.len(), 2, "合并后的期望态应包含两条转发");
        let version: i64 = sqlx::query_scalar("SELECT config_version FROM servers WHERE id = ?")
            .bind(&server_id)
            .fetch_one(&state.db.pool)
            .await
            .unwrap();
        assert_eq!(version, 1, "两次写入只应触发一次 apply / 版本只 +1");

        // 不应再有第二次下发。
        let extra =
            tokio::time::timeout(Duration::from_millis(250), subscription.receiver.recv()).await;
        assert!(extra.is_err(), "窗口内两次写入不能下发两次: {extra:?}");
    }
}
