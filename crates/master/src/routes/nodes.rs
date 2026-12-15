use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::{Patch, Server};
use pierwave_domain::port_policy::PortPolicy;
use pierwave_domain::reality;
use pierwave_domain::repo;
use pierwave_domain::xray;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::public_url::{self, PublicBaseKind};
use crate::state::AppState;
use crate::tcping as reachability;

/// 协议 / 传输 / 安全层白名单与 `pierwave_domain::xray` 共用同一份常量：
/// 表单、API、配置生成和订阅不能各自维护一套。
const PROTOCOLS: &[&str] = xray::NODE_PROTOCOLS;
const TRANSPORTS: &[&str] = xray::NODE_TRANSPORTS;
const SECURITIES: &[&str] = xray::NODE_SECURITIES;

/// 节点标签上限（与订阅模板的筛选条件一致）。
const MAX_TAGS: usize = 8;
const MAX_TAG_CHARS: usize = 24;
const MAX_REGION_CHARS: usize = 8;

/// trim、丢空、去重（保持输入顺序），并校验单条与总量上限。
fn normalize_tags(raw: Vec<String>) -> AppResult<Vec<String>> {
    if raw.len() > MAX_TAGS {
        return Err(AppError::coded(
            "node.tags_too_many",
            Some(json!({ "max": MAX_TAGS })),
            format!("标签最多 {MAX_TAGS} 个"),
        ));
    }
    let mut tags: Vec<String> = Vec::with_capacity(raw.len());
    for tag in raw {
        let tag = tag.trim();
        if tag.is_empty() {
            continue;
        }
        if tag.chars().count() > MAX_TAG_CHARS {
            return Err(AppError::coded(
                "node.tag_too_long",
                Some(json!({ "max": MAX_TAG_CHARS, "tag": tag })),
                format!("标签「{tag}」超过 {MAX_TAG_CHARS} 个字符"),
            ));
        }
        if !tags.iter().any(|item| item == tag) {
            tags.push(tag.to_string());
        }
    }
    Ok(tags)
}

/// 地区单值：trim 后空串视为未设置；超长直接拒绝。
fn normalize_region(raw: Option<&str>) -> AppResult<Option<String>> {
    let Some(region) = raw.map(str::trim).filter(|region| !region.is_empty()) else {
        return Ok(None);
    };
    if region.chars().count() > MAX_REGION_CHARS {
        return Err(AppError::coded(
            "node.region_too_long",
            Some(json!({ "max": MAX_REGION_CHARS, "region": region })),
            format!("地区「{region}」超过 {MAX_REGION_CHARS} 个字符"),
        ));
    }
    Ok(Some(region.to_string()))
}

async fn load_server(state: &AppState, id: &str) -> AppResult<Server> {
    repo::servers::find_by_id(&state.db.pool, id)
        .await
        .map_err(|e| match e.downcast_ref::<sqlx::Error>() {
            Some(sqlx::Error::RowNotFound) => {
                AppError::not_found("server.not_found", None, "资源不存在")
            }
            _ => AppError::Internal(e),
        })
}

fn normalize_enum(field: &str, value: &str, allowed: &[&str]) -> AppResult<String> {
    let value = value.trim().to_ascii_lowercase();
    if allowed.contains(&value.as_str()) {
        Ok(value)
    } else {
        Err(AppError::coded(
            "common.enum_invalid",
            Some(json!({
                "field": field,
                "value": value,
                "allowed": allowed,
            })),
            format!("不支持的{field}：{value}（可选：{}）", allowed.join(" / ")),
        ))
    }
}

fn validate_port(port: i64) -> AppResult<()> {
    if (1..=65535).contains(&port) {
        Ok(())
    } else {
        Err(AppError::coded(
            "node.port_invalid",
            Some(json!({ "min": 1, "max": 65535 })),
            "端口必须在 1-65535 之间",
        ))
    }
}

/// 对外端口：可空；有值时必须在 1-65535。
fn validate_public_port(public_port: Option<i64>) -> AppResult<()> {
    match public_port {
        None => Ok(()),
        Some(port) if (1..=65535).contains(&port) => Ok(()),
        Some(_) => Err(AppError::coded(
            "node.public_port_invalid",
            Some(json!({ "min": 1, "max": 65535 })),
            "对外端口必须在 1-65535 之间",
        )),
    }
}

/// 同一 `servers.address` 上的显式对外端口不能重复（NAT 共用公网 IP）。
///
/// 只比较显式 `public_port`：`NULL` 表示「与本机监听端口相同」，属于各自主机的
/// 端口空间，本轮不与别人的显式对外端口比较（需求明确排除）。
async fn ensure_public_port_available(
    state: &AppState,
    server: &Server,
    public_port: Option<i64>,
    exclude_node_id: Option<&str>,
) -> AppResult<()> {
    let Some(public_port) = public_port else {
        return Ok(());
    };
    let Some(conflict) = repo::nodes::find_public_port_conflict(
        &state.db.pool,
        &server.address,
        public_port,
        exclude_node_id,
    )
    .await?
    else {
        return Ok(());
    };
    Err(AppError::coded(
        "node.public_port_conflict",
        Some(json!({
            "public_port": public_port,
            "server_name": conflict.server_name,
            "server_id": conflict.server_id,
            "node_name": conflict.node_name,
            "node_id": conflict.node_id,
            "node_tag": conflict.node_tag,
            "address": server.address,
        })),
        format!(
            "对外端口 {public_port} 已被服务器「{}」上的节点「{}」占用",
            conflict.server_name, conflict.node_name
        ),
    ))
}

/// 带宽上限：0 = 不限；上限 10 Gbps。`None`（未配置）同样表示不限。
fn validate_bandwidth_kbps(bandwidth_kbps: Option<i64>) -> AppResult<()> {
    match bandwidth_kbps {
        None => Ok(()),
        Some(kbps) if (0..=10_000_000).contains(&kbps) => Ok(()),
        Some(_) => Err(AppError::coded(
            "node.bandwidth_kbps_invalid",
            Some(json!({ "min": 0, "max": 10_000_000 })),
            "带宽上限必须在 0-10000000 kbps 之间（0 表示不限）",
        )),
    }
}

/// 校验节点与证书的绑定关系：TLS 必须有且证书存在，非 TLS 不允许携带证书。
async fn validate_cert_binding(
    state: &AppState,
    security: &str,
    cert_id: Option<&str>,
) -> AppResult<()> {
    if security == "tls" {
        let Some(cert_id) = cert_id else {
            return Err(AppError::coded(
                "node.cert_required",
                None,
                "TLS 节点必须绑定证书",
            ));
        };
        if repo::certificates::find_by_id(&state.db.pool, cert_id)
            .await?
            .is_none()
        {
            return Err(AppError::coded(
                "node.cert_not_found",
                None,
                "绑定的证书不存在",
            ));
        }
        return Ok(());
    }
    if cert_id.is_some() {
        return Err(AppError::coded(
            "node.cert_tls_only",
            None,
            "只有 TLS 节点才能绑定证书",
        ));
    }
    Ok(())
}

fn normalize_cert_id(raw: Option<&str>) -> AppResult<Option<String>> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(id) if id.chars().count() > 64 => Err(AppError::coded(
            "node.cert_id_invalid",
            None,
            "证书 id 不合法",
        )),
        Some(id) => Ok(Some(id.to_string())),
    }
}

fn ensure_object(config: &Value) -> AppResult<()> {
    if config.is_object() {
        Ok(())
    } else {
        Err(AppError::coded(
            "node.config_invalid",
            None,
            "config 必须是 JSON 对象",
        ))
    }
}

/// Shadowsocks 的 `settings` 校验：方法白名单、密钥长度、`network`。
///
/// 规则本身在 `pierwave_domain::xray` 里（配置生成与订阅共用同一套判定），
/// 这里只把领域错误翻成 HTTP 400。新建/修改都要过，否则会把「xray -test
/// 一定失败」的节点写进库：apply 时才被跳过，用户看到的是订阅里有、服务器上没有。
fn validate_shadowsocks(protocol: &str, config: &Value) -> AppResult<()> {
    if !matches!(protocol, "shadowsocks" | "ss") {
        return Ok(());
    }
    match xray::shadowsocks_problem(config) {
        Some(problem) => Err(AppError::coded(
            problem.code,
            problem.params_option(),
            problem.message,
        )),
        None => Ok(()),
    }
}

/// REALITY 的 `privateKey` 校验：必须存在、非空、且能解析成 32 字节密钥。
///
/// 与 `pierwave_domain::xray::node_problem` 的判定一致，但提前到写入入口拦截：
/// 空私钥或写错的私钥一旦落库，只会在 apply 时被整条跳过，用户看到的是
/// 「订阅里有、服务器上没有」。安全层以片段 `streamSettings` / `stream` 的
/// `security` 为准，缺省回落到节点表的 `security` 列。
fn validate_reality(security_hint: &str, config: &Value) -> AppResult<()> {
    let stream = config
        .get("streamSettings")
        .or_else(|| config.get("stream"))
        .and_then(Value::as_object);
    let security = stream
        .and_then(|stream| stream.get("security"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| security_hint.trim().to_ascii_lowercase());
    if security != "reality" {
        return Ok(());
    }

    let private_key = stream
        .and_then(|stream| stream.get("realitySettings"))
        .and_then(Value::as_object)
        .and_then(|reality| reality.get("privateKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty());
    let Some(private_key) = private_key else {
        return Err(AppError::coded(
            "node.reality_private_key_required",
            None,
            "REALITY 节点必须填写 privateKey / REALITY nodes require a non-empty privateKey",
        ));
    };
    if reality::public_key_from_private(private_key).is_none() {
        return Err(AppError::coded(
            "node.reality_private_key_invalid",
            None,
            "REALITY 私钥无法解析，必须是 32 字节的 base64 密钥 / REALITY privateKey is invalid: it must decode to 32 bytes of base64",
        ));
    }
    Ok(())
}

/// 协议 / 传输 / 安全层三件套必须落在 Xray 26 支持矩阵内。
///
/// 同时校验数据库列与片段里的 `streamSettings`：只校验列会让旧 API 通过
/// 在 config 里写 `network: http` / `security: reality` 绕过白名单。
fn validate_combination(
    protocol: &str,
    transport: &str,
    security: &str,
    config: &Value,
) -> AppResult<()> {
    match xray::node_combination_problem(protocol, transport, security, config) {
        Some(problem) => Err(AppError::coded(
            problem.code,
            problem.params_option(),
            problem.message,
        )),
        None => Ok(()),
    }
}

/// 列表筛选与分页：
/// * `?tag=` 精确匹配标签；
/// * `?region=` 精确匹配地区（大小写不敏感）；
/// * `?protocol=` 精确匹配协议（大小写不敏感）；
/// * `?server_id=` 只用于全局列表；服务器内列表以路径参数为准；
/// * `?enabled=true|false|1|0`；
/// * `?page=`（默认 1，>= 1）、`?per_page=`（默认 50，1..=200）。
///
/// 所有筛选条件可组合（AND）；非法分页参数返回 400 而不是静默夹到边界。
#[derive(Deserialize, Default)]
pub struct NodeListQuery {
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub server_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<String>,
    #[serde(default)]
    pub page: Option<String>,
    #[serde(default)]
    pub per_page: Option<String>,
}

/// 分页默认值与上限：与前端 `NODE_PAGE_SIZE` 对齐。
const DEFAULT_PER_PAGE: i64 = 50;
const MAX_PER_PAGE: i64 = 200;

/// trim 后空串视为未设置；筛选参数一律走这条归一化。
fn query_text(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn parse_page(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = query_text(raw) else {
        return Ok(1);
    };
    match raw.parse::<i64>() {
        Ok(page) if page >= 1 => Ok(page),
        _ => Err(AppError::coded(
            "query.page_invalid",
            Some(json!({ "min": 1 })),
            "page 必须是大于等于 1 的整数",
        )),
    }
}

fn parse_per_page(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = query_text(raw) else {
        return Ok(DEFAULT_PER_PAGE);
    };
    match raw.parse::<i64>() {
        Ok(per_page) if (1..=MAX_PER_PAGE).contains(&per_page) => Ok(per_page),
        _ => Err(AppError::coded(
            "query.per_page_invalid",
            Some(json!({ "min": 1, "max": MAX_PER_PAGE })),
            format!("per_page 必须是 1-{MAX_PER_PAGE} 的整数"),
        )),
    }
}

fn parse_enabled(raw: Option<&str>) -> AppResult<Option<bool>> {
    let Some(value) = query_text(raw) else {
        return Ok(None);
    };
    match value.to_ascii_lowercase().as_str() {
        "true" | "1" => Ok(Some(true)),
        "false" | "0" => Ok(Some(false)),
        _ => Err(AppError::coded(
            "query.enabled_invalid",
            Some(json!({
                "value": value,
                "allowed": ["true", "false", "1", "0"],
            })),
            format!("enabled 只接受 true / false / 1 / 0：{value}"),
        )),
    }
}

/// 把 query 归一化成仓储层筛选条件；`server_id` 由调用方决定来源。
fn node_filter(
    query: &NodeListQuery,
    server_id: Option<String>,
) -> AppResult<repo::nodes::NodeFilter> {
    Ok(repo::nodes::NodeFilter {
        server_id,
        tag: query_text(query.tag.as_deref()),
        region: query_text(query.region.as_deref()),
        protocol: query_text(query.protocol.as_deref()).map(|value| value.to_ascii_lowercase()),
        enabled: parse_enabled(query.enabled.as_deref())?,
    })
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(server_id): Path<String>,
    Query(query): Query<NodeListQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    load_server(&state, &server_id).await?;
    // 服务器内列表以路径参数为准，忽略 query 里的 server_id（避免两处不一致）。
    let filter = node_filter(&query, Some(server_id))?;
    let page = repo::nodes::list_page(
        &state.db.pool,
        &filter,
        parse_page(query.page.as_deref())?,
        parse_per_page(query.per_page.as_deref())?,
    )
    .await?;
    Ok(Json(json!(page)))
}

#[derive(Deserialize)]
pub struct CreateNode {
    /// 可选；留空自动生成 `<protocol>-<随机后缀>`。
    #[serde(default)]
    pub tag: Option<String>,
    pub name: String,
    pub protocol: String,
    #[serde(default = "default_transport")]
    pub transport: String,
    #[serde(default = "default_security")]
    pub security: String,
    pub port: i64,
    /// 订阅里的对外端口；缺省 / `null` = 与 `port` 相同。
    #[serde(default)]
    pub public_port: Option<i64>,
    #[serde(default = "default_config")]
    pub config: Value,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// `security = tls` 时必填。
    #[serde(default)]
    pub cert_id: Option<String>,
    /// 节点带宽上限（kbps）；缺省 / 0 = 不限。
    #[serde(default)]
    pub bandwidth_kbps: Option<i64>,
    /// 标签（字符串数组）；trim、去重，单个 ≤24 字符、最多 8 个。
    #[serde(default)]
    pub tags: Vec<String>,
    /// 地区单值（如 `HK`）；空串 / 缺省 = 未设置。
    #[serde(default)]
    pub region: Option<String>,
}

fn default_transport() -> String {
    "tcp".into()
}

fn default_security() -> String {
    "none".into()
}

fn default_config() -> Value {
    json!({})
}

fn default_enabled() -> bool {
    true
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(server_id): Path<String>,
    Json(req): Json<CreateNode>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;

    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::coded(
            "node.name_required",
            None,
            "节点名称不能为空",
        ));
    }
    let protocol = normalize_enum("协议", &req.protocol, PROTOCOLS)?;
    let transport = normalize_enum("传输方式", &req.transport, TRANSPORTS)?;
    let security = normalize_enum("安全类型", &req.security, SECURITIES)?;
    validate_port(req.port)?;
    // 服务器配了允许端口集合时，节点端口必须落在集合内（空策略 = 不限制）。
    PortPolicy::from_server(&server).ensure_allowed(
        "node.port_not_allowed",
        req.port,
        &server.name,
    )?;
    validate_public_port(req.public_port)?;
    ensure_public_port_available(&state, &server, req.public_port, None).await?;
    validate_bandwidth_kbps(req.bandwidth_kbps)?;
    let tags = normalize_tags(req.tags)?;
    let region = normalize_region(req.region.as_deref())?;
    ensure_object(&req.config)?;
    validate_combination(&protocol, &transport, &security, &req.config)?;
    validate_shadowsocks(&protocol, &req.config)?;
    validate_reality(&security, &req.config)?;
    let cert_id = normalize_cert_id(req.cert_id.as_deref())?;
    validate_cert_binding(&state, &security, cert_id.as_deref()).await?;

    let tag = req
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|tag| !tag.is_empty())
        .map(str::to_string);
    if let Some(tag) = &tag {
        if tag.chars().count() > 64 {
            return Err(AppError::coded(
                "node.tag_too_long",
                Some(json!({ "max": 64 })),
                "tag 不能超过 64 个字符",
            ));
        }
        let nodes = repo::nodes::list_by_server(&state.db.pool, &server_id).await?;
        if nodes.iter().any(|node| node.tag == *tag) {
            return Err(AppError::coded(
                "node.tag_conflict",
                None,
                "该服务器下已存在相同的 tag",
            ));
        }
    }

    let node = repo::nodes::create(
        &state.db.pool,
        &server_id,
        repo::nodes::NewNode {
            tag,
            name: name.to_string(),
            protocol,
            transport,
            security,
            port: req.port,
            public_port: req.public_port,
            config_json: req.config.to_string(),
            enabled: req.enabled,
            cert_id,
            bandwidth_kbps: req.bandwidth_kbps,
            tags,
            region,
        },
    )
    .await?;

    // config 里可能含 REALITY 私钥等敏感内容，审计只记元数据，不记 config 正文。
    crate::audit::record(
        &state,
        &user.0,
        "node.create",
        &node.id,
        json!({
            "server_id": &node.server_id,
            "tag": &node.tag,
            "name": &node.name,
            "protocol": &node.protocol,
            "transport": &node.transport,
            "security": &node.security,
            "port": node.port,
            "public_port": node.public_port,
            "enabled": node.enabled != 0,
            "cert_id": &node.cert_id,
            "bandwidth_kbps": node.bandwidth_kbps,
            "tags": &node.tags,
            "region": &node.region,
        }),
    )
    .await;

    Ok(Json(json!({ "node": node })))
}

#[derive(Deserialize)]
pub struct PatchNode {
    pub enabled: Option<bool>,
    pub config: Option<Value>,
    /// 允许改名：节点名会进订阅，改名后需要重新 apply 才能同步到服务器 tag 以外的地方
    pub name: Option<String>,
    /// 允许改端口：改完不 apply 不生效，前端会提示
    pub port: Option<i64>,
    /// 三态：不传 = 不改，`null` = 恢复与 `port` 相同，数字 = 指定对外端口。
    #[serde(default)]
    pub public_port: Patch<i64>,
    /// 带宽上限（kbps）：不传 = 不改，0 = 取消限速。
    pub bandwidth_kbps: Option<i64>,
    /// 三态：不传 = 不改，`null` = 解绑，字符串 = 绑定证书。
    #[serde(default)]
    pub cert_id: Patch<String>,
    /// 标签：不传 = 不改，`[]` = 清空。
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    /// 三态：不传 = 不改，`null` = 清空，字符串 = 设置地区。
    #[serde(default)]
    pub region: Patch<String>,
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchNode>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    if req.enabled.is_none()
        && req.config.is_none()
        && req.name.is_none()
        && req.port.is_none()
        && req.bandwidth_kbps.is_none()
        && !req.public_port.is_set()
        && !req.cert_id.is_set()
        && req.tags.is_none()
        && !req.region.is_set()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 enabled / config / name / port / public_port / bandwidth_kbps / cert_id / tags / region 之一",
        ));
    }
    if let Some(config) = &req.config {
        ensure_object(config)?;
    }
    if let Some(port) = req.port {
        validate_port(port)?;
    }
    validate_public_port(req.public_port.value())?;
    validate_bandwidth_kbps(req.bandwidth_kbps)?;
    let tags = req.tags.clone().map(normalize_tags).transpose()?;
    let region = if req.region.is_set() {
        match &req.region {
            Patch::Value(value) => match normalize_region(Some(value))? {
                Some(region) => Patch::Value(region),
                None => Patch::Null,
            },
            Patch::Null | Patch::Missing => Patch::Null,
        }
    } else {
        Patch::Missing
    };
    let name = match req.name.as_deref().map(str::trim) {
        Some("") => {
            return Err(AppError::coded(
                "node.name_required",
                None,
                "节点名称不能为空",
            ))
        }
        Some(name) if name.chars().count() > 64 => {
            return Err(AppError::coded(
                "node.name_too_long",
                Some(json!({ "max": 64 })),
                "节点名称最多 64 个字符",
            ))
        }
        other => other.map(str::to_string),
    };

    let existing = repo::nodes::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("node.not_found", None, "资源不存在"))?;

    let server = if req.port.is_some() || req.public_port.is_set() || req.enabled.is_some() {
        Some(load_server(&state, &existing.server_id).await?)
    } else {
        None
    };

    // 改端口同样要落在所属服务器的允许集合内；不限制时是 no-op。
    if let Some(port) = req.port {
        if let Some(server) = &server {
            PortPolicy::from_server(server).ensure_allowed(
                "node.port_not_allowed",
                port,
                &server.name,
            )?;
        }
    }

    // 对外端口写入时才做冲突检查：同一公网地址上的显式 public_port 不能重复。
    if req.public_port.is_set() {
        let server = server.as_ref().expect("public_port 已设置时必已读取服务器");
        ensure_public_port_available(&state, server, req.public_port.value(), Some(&existing.id))
            .await?;
    }

    // 协议不允许 PATCH，协议 / 传输 / 安全层组合与 SS / REALITY 规则都以库里
    // 已有的 columns 为准，片段里的 streamSettings 也要一起过白名单。
    // 历史遗留的不支持组合允许被停用（便于清理），但不能重新启用或继续修改。
    let existing_config: Value = serde_json::from_str(&existing.config_json).unwrap_or(Value::Null);
    let effective_config = req.config.as_ref().unwrap_or(&existing_config);
    let enabled_after = req.enabled.unwrap_or(existing.enabled != 0);
    if let Some(problem) = xray::node_combination_problem(
        &existing.protocol,
        &existing.transport,
        &existing.security,
        effective_config,
    ) {
        let only_disabling =
            !enabled_after && (existing.enabled == 0 || req.enabled == Some(false));
        if !only_disabling {
            return Err(AppError::coded(
                problem.code,
                problem.params_option(),
                problem.message,
            ));
        }
    }
    // 即使本次没改 config 也要校验库里生效的配置，避免带着空私钥 / 非法组合的
    // 历史节点通过改名或启停继续保存。
    if let Some(config) = &req.config {
        validate_shadowsocks(&existing.protocol, config)?;
        validate_reality(&existing.security, config)?;
    } else {
        validate_reality(&existing.security, &existing_config)?;
    }

    // PATCH 的 cert_id 是三态：没传就沿用原绑定；传 null 表示解绑。
    let cert_id = if req.cert_id.is_set() {
        let normalized = match req.cert_id.clone() {
            Patch::Value(value) => normalize_cert_id(Some(&value))?,
            Patch::Null | Patch::Missing => None,
        };
        if normalized.is_some() && existing.security != "tls" {
            return Err(AppError::coded(
                "node.cert_tls_only",
                None,
                "只有 TLS 节点才能绑定证书",
            ));
        }
        if normalized.is_none() && existing.security == "tls" {
            return Err(AppError::coded(
                "node.cert_required",
                None,
                "TLS 节点必须绑定证书",
            ));
        }
        if let Some(cert_id) = &normalized {
            if repo::certificates::find_by_id(&state.db.pool, cert_id)
                .await?
                .is_none()
            {
                return Err(AppError::coded(
                    "node.cert_not_found",
                    None,
                    "绑定的证书不存在",
                ));
            }
        }
        match normalized {
            Some(id) => Patch::Value(id),
            None => Patch::Null,
        }
    } else {
        // 没传就保持原样；但历史 TLS 节点若本来就没证书，不能继续让它空着。
        if existing.security == "tls" && existing.cert_id.is_none() {
            return Err(AppError::coded(
                "node.cert_required",
                None,
                "TLS 节点必须绑定证书",
            ));
        }
        Patch::Missing
    };

    let config_changed = req.config.is_some();
    let update = repo::nodes::UpdateNode {
        enabled: req.enabled,
        config_json: req.config.map(|config| config.to_string()),
        name,
        port: req.port,
        public_port: req.public_port,
        cert_id,
        bandwidth_kbps: req.bandwidth_kbps,
        tags,
        region,
        ..Default::default()
    };
    let node = repo::nodes::update(&state.db.pool, &id, update)
        .await?
        .ok_or_else(|| AppError::not_found("node.not_found", None, "资源不存在"))?;

    // config 可能含私钥，只记「改过」；启用/端口/名称/证书按前后值记。
    let changes = crate::audit::diff(vec![
        (
            "enabled",
            json!(existing.enabled != 0),
            json!(node.enabled != 0),
        ),
        ("port", json!(existing.port), json!(node.port)),
        (
            "public_port",
            json!(existing.public_port),
            json!(node.public_port),
        ),
        ("name", json!(existing.name), json!(node.name)),
        ("cert_id", json!(existing.cert_id), json!(node.cert_id)),
        (
            "bandwidth_kbps",
            json!(existing.bandwidth_kbps),
            json!(node.bandwidth_kbps),
        ),
        ("tags", json!(existing.tags), json!(node.tags)),
        ("region", json!(existing.region), json!(node.region)),
        ("config", json!(false), json!(config_changed)),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "node.update",
        &id,
        json!({
            "server_id": &node.server_id,
            "tag": &node.tag,
            "changes": changes,
        }),
    )
    .await;

    // 停用 / 启用必须立刻改变期望态：只改库里的 enabled 不改配置版本，Agent
    // 仍会按旧版本继续放行，订阅却可能已经消失，出现「面板停用但代理还通」。
    // 其它字段仍保持原来的手动 apply 语义，避免每次改名都重启 xray。
    if req.enabled.is_some() && (existing.enabled != 0) != (node.enabled != 0) {
        if let Some(server) = &server {
            match public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await {
                Ok(base) => {
                    super::forwards::mark_dirty_and_apply(&state, server, &base).await;
                }
                Err(error) => {
                    state.enforcement.mark_server_dirty(&server.id);
                    tracing::warn!(
                        server = %server.name,
                        %error,
                        "节点启停已保存，但无法解析 Agent 地址，稍后重试下发 / node enabled state saved but the agent base URL could not be resolved; will retry applying later"
                    );
                }
            }
        }
    }

    Ok(Json(json!({ "node": node })))
}

/// 实时节点可达性探测（TCPing）。
///
/// 只允许管理员。成功和失败都返回 200：不可达是正常结果，不是服务端错误。
/// 同一节点同一时刻只跑一次探测，5 秒窗口内复用上次结果（因此没有 429）；
/// 结果不落库，只有真正发起探测时才写一条 `node.tcping` 审计。
pub async fn tcping(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let node = repo::nodes::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("node.not_found", None, "资源不存在"))?;
    let server = load_server(&state, &node.server_id).await?;

    // 内网地址只在「主控与服务器同网」时优先；判定读本机网卡，不试探目标。
    let interfaces = reachability::local_interfaces();
    let same_lan = reachability::same_lan(server.internal_address.as_deref(), &interfaces);
    let target = reachability::select_target(
        reachability::TargetInput {
            server_address: &server.address,
            internal_address: server.internal_address.as_deref(),
            port: node.port,
            public_port: node.public_port,
        },
        same_lan,
    );
    // 只记地址来源（internal/public），不记明文地址。
    tracing::debug!(
        node_id = %node.id,
        source = target.source.as_str(),
        "node tcping"
    );

    let (result, fresh) = state
        .tcping
        .run(&node.id, || reachability::probe(&target))
        .await;
    if fresh {
        crate::audit::record(
            &state,
            &user.0,
            "node.tcping",
            &node.id,
            result.audit_detail(),
        )
        .await;
    }
    Ok(Json(json!(result)))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let removed = repo::nodes::find_by_id(&state.db.pool, &id).await?;
    if !repo::nodes::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found("node.not_found", None, "资源不存在"));
    }
    if let Some(removed) = removed {
        crate::audit::record(
            &state,
            &user.0,
            "node.delete",
            &id,
            json!({
                "server_id": &removed.server_id,
                "tag": &removed.tag,
                "name": &removed.name,
                "port": removed.port,
            }),
        )
        .await;
    }
    Ok(Json(json!({ "ok": true })))
}

/// 生成完整配置并把新版本广播给该服务器上已连接的 Agent。
///
/// 广播是「期望态」：Agent 只负责幂等收敛，失败通过 ApplyResult 回传。
/// 装配与推送收敛在 `routes::desired`，断流 worker 复用同一条路径。
pub async fn apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;

    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    let outcome = super::desired::apply(&state, &server, &base).await?;
    let warning_count = outcome.warnings.len();
    crate::audit::record(
        &state,
        &user.0,
        "config.apply",
        &server_id,
        json!({
            "version": outcome.version,
            "warnings": warning_count,
        }),
    )
    .await;
    Ok(Json(
        json!({ "config_version": outcome.version, "warnings": outcome.warnings }),
    ))
}

/// 全局节点列表：跨服务器，供套餐范围选择器与建链「从节点选择」用。
///
/// 支持与服务器内列表相同的筛选，另加 `?server_id=`；响应同样是
/// `{ items, total, page, per_page }`（默认 50 条/页）。
pub async fn list_all(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<NodeListQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let filter = node_filter(&query, query_text(query.server_id.as_deref()))?;
    let page = repo::nodes::list_all_page(
        &state.db.pool,
        &filter,
        parse_page(query.page.as_deref())?,
        parse_per_page(query.per_page.as_deref())?,
    )
    .await?;
    Ok(Json(json!(page)))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::Db;
    use pierwave_proto::MasterMessage;

    async fn setup() -> (Router, AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let user = repo::users::create(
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
        let (token, _) = repo::sessions::create(&db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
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

    fn vless_node() -> Value {
        json!({
            "name": "vless-reality",
            "protocol": "vless",
            "transport": "tcp",
            "security": "reality",
            "port": 443,
            "config": {
                "settings": {"clients": [], "decryption": "none"},
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {
                        "serverNames": ["www.example.com"],
                        "privateKey": "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
                        "shortIds": ["abcd1234"]
                    }
                }
            }
        })
    }

    fn trojan_node() -> Value {
        json!({
            "name": "trojan-tcp",
            "protocol": "trojan",
            "transport": "tcp",
            "security": "none",
            "port": 8443,
            "config": {
                "settings": {"clients": []},
                "stream": {"network": "tcp", "security": "none"}
            }
        })
    }

    /// 节点 tag 含 `@` 时创建必须被拒绝：`@` 是 stats email 的用户/节点分隔符。
    #[tokio::test]
    async fn tag_with_at_is_rejected_with_bilingual_error_code() {
        let (app, _state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();

        let mut node = vless_node();
        node["tag"] = json!("hk@1");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(node),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "node.tag_invalid");
        let message = body["error"].as_str().unwrap();
        assert!(message.contains("不能包含 @"), "缺少中文兜底：{message}");
        assert!(
            message.contains("cannot contain @"),
            "缺少英文兜底：{message}"
        );
        assert_eq!(body["params"]["tag"], "hk@1");

        // 正常 tag 仍可创建。
        let mut ok = vless_node();
        ok["tag"] = json!("hk-1");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(ok),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["node"]["tag"], "hk-1");
    }

    #[tokio::test]
    async fn node_crud_and_apply_flow() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();

        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(vless_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let vless_id = body["node"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["node"]["config"]["settings"]["decryption"], "none");
        assert!(body["node"]["tag"].as_str().unwrap().starts_with("vless-"));

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) = request(&app, Some(&cookie), Method::GET, &nodes_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["name"], "vless-reality");
        assert_eq!(items[1]["name"], "trojan-tcp");

        // 订阅广播后再 apply，验证下发的是完整配置且顺序与库一致。
        let mut subscription = state.hub.subscribe(&server_id);
        let apply_uri = format!("/api/v1/servers/{server_id}/apply");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &apply_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["config_version"], 1);
        assert!(
            body["warnings"].as_array().unwrap().is_empty(),
            "没有坏节点时 warnings 应为空数组：{body}"
        );

        let desired = subscription.receiver.recv().await.unwrap();
        match desired {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 1);
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                // 两个业务节点 + 固定追加在最后的 api 入站。
                assert_eq!(inbounds.len(), 3);
                assert_eq!(inbounds[0]["name"], Value::Null);
                assert_eq!(inbounds[0]["tag"], items[0]["tag"]);
                assert_eq!(inbounds[0]["port"], 443);
                assert_eq!(inbounds[1]["tag"], items[1]["tag"]);
                assert_eq!(inbounds[2]["tag"], "api");
                assert_eq!(desired.xray["outbounds"][0]["protocol"], json!("freedom"));
            }
            _ => panic!("expected desired state"),
        }

        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"][0]["config_version"], 1);

        let node_uri = format!("/api/v1/nodes/{vless_id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["node"]["enabled"], 0);

        // 停用立刻 bump 版本并广播，disabled 节点不再进入期望态；不需要再手动 apply。
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 2, "停用必须触发一次新的配置版本");
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                assert_eq!(inbounds.len(), 2, "剩一个业务节点 + api");
                assert_eq!(inbounds[1]["tag"], "api");
            }
            _ => panic!("expected desired state"),
        }
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"][0]["config_version"], 2);

        // 启用同样必须触发下发，节点重新进入期望态。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({"enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["node"]["enabled"], 1);
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 3, "启用同样必须触发一次新的配置版本");
                assert_eq!(desired.xray["inbounds"].as_array().unwrap().len(), 3);
            }
            _ => panic!("expected desired state"),
        }

        let trojan_id = items[1]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{trojan_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{trojan_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn apply_injects_clients_for_users_with_active_packages() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(vless_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let node_id = body["node"]["id"].as_str().unwrap().to_string();
        let node_tag = body["node"]["tag"].as_str().unwrap().to_string();

        let eligible = repo::users::create(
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
                name: "月卡".into(),
                quota_bytes: Some(10_000),
                period_days: Some(30),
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
            &eligible.id,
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
        // 没有套餐的用户不能拿到 client。
        repo::users::create(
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

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        let clients = desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .unwrap();
        assert_eq!(clients.len(), 1, "只有有套餐的用户被注入");
        let secret =
            pierwave_domain::credentials::master_secret(&state.db.pool, state.db.secret_key())
                .await
                .unwrap();
        assert_eq!(
            clients[0]["id"],
            pierwave_domain::credentials::sub_uuid(&secret, &eligible.id, &node_id)
        );
        assert_eq!(clients[0]["email"], format!("{}@{node_tag}", eligible.id));
    }

    #[tokio::test]
    async fn node_bandwidth_is_validated_and_carried_in_desired_state() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        let mut payload = vless_node();
        payload["bandwidth_kbps"] = json!(100_000);
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(payload)).await;
        assert_eq!(status, StatusCode::OK);
        let node_id = body["node"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["node"]["bandwidth_kbps"], 100_000);

        // 列表视图必须带出该字段，前端表单/列表不用再查详情。
        let (_, body) = request(&app, Some(&cookie), Method::GET, &nodes_uri, None).await;
        assert_eq!(body["items"][0]["bandwidth_kbps"], 100_000);

        let mut subscription = state.hub.subscribe(&server_id);
        let apply_uri = format!("/api/v1/servers/{server_id}/apply");
        let (status, _) = request(&app, Some(&cookie), Method::POST, &apply_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(desired.nodes.len(), 1, "期望态必须带启用节点列表");
        assert_eq!(desired.nodes[0].id, node_id);
        assert_eq!(desired.nodes[0].port, 443);
        assert_eq!(desired.nodes[0].bandwidth_kbps, 100_000);

        // 0 = 取消限速；视图与期望态都要同步成 0（Agent 视为不限）。
        let node_uri = format!("/api/v1/nodes/{node_id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({"bandwidth_kbps": 0})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["node"]["bandwidth_kbps"], 0);

        let (status, _) = request(&app, Some(&cookie), Method::POST, &apply_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(desired.nodes[0].bandwidth_kbps, 0);

        // 越界：-1 与 10_000_001 都要 400 + 稳定 code。
        for bad in [-1, 10_000_001] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &node_uri,
                Some(json!({"bandwidth_kbps": bad})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "bad={bad}");
            assert_eq!(body["code"], "node.bandwidth_kbps_invalid");
            assert!(body["error"].as_str().unwrap().contains("带宽上限"));
        }
    }

    #[tokio::test]
    async fn package_speed_limit_maps_user_to_policy_level() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(vless_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let node_tag = body["node"]["tag"].as_str().unwrap().to_string();

        let alice = repo::users::create(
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
                name: "限速卡".into(),
                quota_bytes: Some(10_000),
                period_days: Some(30),
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps: Some(50_000),
                rule_template_id: None,
                subscription_template_id: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            &alice.id,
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

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };

        // 50Mbps -> level 1，bufferSize = 50_000 / 160 = 312 KB。
        let levels = &desired.xray["policy"]["levels"];
        assert_eq!(levels["0"]["statsUserUplink"], true);
        assert_eq!(levels["1"]["bufferSize"], 312);
        assert_eq!(levels["1"]["statsUserUplink"], true);

        let clients = desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .unwrap();
        assert_eq!(clients.len(), 1);
        assert_eq!(
            clients[0]["email"],
            format!("{}@{node_tag}", alice.id),
            "client 必须属于 alice"
        );
        assert_eq!(clients[0]["level"], 1, "client 必须映射到套餐档位");
    }

    #[tokio::test]
    async fn invalid_input_returns_chinese_errors() {
        let (app, _state, cookie) = setup().await;
        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        let server_id = body["server"]["id"].as_str().unwrap();
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({
                "name": "bad",
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "port": 70000,
                "config": {}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("端口"));
        assert_eq!(body["code"], "node.port_invalid");
        assert_eq!(body["params"]["min"], 1);
        assert_eq!(body["params"]["max"], 65535);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({
                "name": "bad",
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "port": 443,
                "config": "not-an-object"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("JSON"));
    }

    /// 测试用 SS2022 密钥：`bytes` 个 0x07 的 standard base64。
    fn ss_key(bytes: usize) -> String {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine;
        STANDARD.encode(vec![7u8; bytes])
    }

    #[tokio::test]
    async fn unsupported_protocol_transport_security_combinations_are_rejected() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");
        let base = json!({
            "name": "bad-combo",
            "protocol": "vless",
            "transport": "tcp",
            "security": "none",
            "port": 443,
            "config": {"settings": {"clients": [], "decryption": "none"}}
        });

        let mut cases: Vec<(Value, &str)> = Vec::new();
        for transport in ["http", "h2", "quic", "kcp"] {
            let mut node = base.clone();
            node["transport"] = json!(transport);
            node["security"] = json!(if transport == "quic" { "tls" } else { "none" });
            cases.push((node, "common.enum_invalid"));
        }
        let mut socks = base.clone();
        socks["protocol"] = json!("socks");
        cases.push((socks, "common.enum_invalid"));
        let mut http = base.clone();
        http["protocol"] = json!("http");
        cases.push((http, "common.enum_invalid"));
        let mut ss_ws = base.clone();
        ss_ws["protocol"] = json!("shadowsocks");
        ss_ws["transport"] = json!("ws");
        cases.push((ss_ws, "node.combo_unsupported"));
        let mut trojan_reality = base.clone();
        trojan_reality["protocol"] = json!("trojan");
        trojan_reality["security"] = json!("reality");
        cases.push((trojan_reality, "node.combo_unsupported"));
        // 列写 tcp、片段写 http：防止旧 API 用片段绕过白名单。
        let mut fragment_bypass = base.clone();
        fragment_bypass["config"] = json!({
            "settings": {"clients": [], "decryption": "none"},
            "streamSettings": {"network": "http", "security": "none"}
        });
        cases.push((fragment_bypass, "node.combo_unsupported"));

        for (case, code) in cases {
            let (status, body) =
                request(&app, Some(&cookie), Method::POST, &uri, Some(case.clone())).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "应拒绝 {case}：{body}");
            assert_eq!(body["code"], code, "{case} -> {body}");
        }

        // 合法组合仍可创建，且 PATCH config 也不能把片段改成不支持的传输。
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(base)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({
                "config": {
                    "settings": {"clients": [], "decryption": "none"},
                    "streamSettings": {"network": "h2", "security": "none"}
                }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.combo_unsupported", "{body}");

        // 历史遗留的不支持组合只能停用，不能重新启用。
        let legacy = repo::nodes::create(
            &state.db.pool,
            &server_id,
            repo::nodes::NewNode {
                tag: Some("legacy-socks".into()),
                name: "历史 socks".into(),
                protocol: "socks".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 1080,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {"network": "tcp", "security": "none"}
                })
                .to_string(),
                enabled: false,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{}", legacy.id),
            Some(json!({"enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.combo_unsupported", "{body}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{}", legacy.id),
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    fn ss_node(method: &str, password: &str, network: &str) -> Value {
        json!({
            "name": "ss-节点",
            "protocol": "shadowsocks",
            "transport": "tcp",
            "security": "none",
            "port": 9000,
            "config": {
                "settings": {
                    "method": method,
                    "password": password,
                    "network": network
                },
                "stream": {"network": "tcp", "security": "none"}
            }
        })
    }

    async fn create_server(app: &Router, cookie: &str) -> String {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        body["server"]["id"].as_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn shadowsocks_create_rejects_invalid_method_key_and_network() {
        let (app, _state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        // 方法不在白名单里 → node.ss_method_invalid
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("aes-256-cfb", &ss_key(32), "tcp")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_method_invalid");
        assert_eq!(body["params"]["method"], "aes-256-cfb");
        assert!(body["error"].as_str().unwrap().contains("aes-256-cfb"));

        // 2022 密钥长度不对 → node.ss_key_invalid（16 字节配 256 位方法）
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("2022-blake3-aes-256-gcm", &ss_key(16), "tcp")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_key_invalid");
        assert_eq!(body["params"]["expected_bytes"], 32);
        assert_eq!(body["params"]["actual_bytes"], 16);

        // 空密钥 → node.ss_key_invalid（这就是本次要修的历史 bug 形态）
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("2022-blake3-aes-256-gcm", "", "tcp")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_key_invalid");

        // 旧 AEAD 密码少于 8 字符 → node.ss_key_invalid
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("aes-256-gcm", "short", "tcp")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_key_invalid");

        // network 只允许 tcp / udp / tcp,udp → node.ss_network_invalid
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("2022-blake3-aes-256-gcm", &ss_key(32), "ws")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_network_invalid");
        assert_eq!(body["params"]["network"], "ws");

        // 全部被拒后不应留下半成品节点。
        let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn shadowsocks_create_accepts_2022_and_legacy_keys() {
        let (app, _state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        for (method, password) in [
            ("2022-blake3-aes-256-gcm", ss_key(32)),
            ("2022-blake3-aes-128-gcm", ss_key(16)),
            ("2022-blake3-chacha20-poly1305", ss_key(32)),
            ("aes-256-gcm", "legacy-password".to_string()),
        ] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &uri,
                Some(ss_node(method, &password, "tcp,udp")),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{method} 应当通过：{body}");
            assert_eq!(body["node"]["protocol"], "shadowsocks");
        }

        // 非 SS 协议不受影响：vless 仍然可以不带 settings。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({
                "name": "vless",
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "port": 443,
                "config": {}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    #[tokio::test]
    async fn shadowsocks_update_validates_the_new_config() {
        let (app, _state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(ss_node("2022-blake3-aes-256-gcm", &ss_key(32), "tcp")),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let node_id = body["node"]["id"].as_str().unwrap().to_string();
        let node_uri = format!("/api/v1/nodes/{node_id}");

        let invalid = json!({
            "settings": {"method": "2022-blake3-aes-256-gcm", "password": "", "network": "tcp"}
        });
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "config": invalid })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "node.ss_key_invalid");

        // 只改名字不该被旧配置拦住；改成合法 config 才落库。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "name": "改名后的 SS" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["name"], "改名后的 SS");

        let valid = json!({
            "settings": {
                "method": "aes-256-gcm",
                "password": "legacy-password",
                "network": "udp"
            }
        });
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "config": valid })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["node"]["config"]["settings"]["password"],
            "legacy-password"
        );
    }

    #[tokio::test]
    async fn node_apis_require_admin() {
        let (app, state, _admin_cookie) = setup().await;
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

        let (status, body) = request(&app, None, Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "未登录");

        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");
    }

    #[tokio::test]
    async fn apply_reports_skipped_nodes_in_warnings() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let server_id = body["server"]["id"].as_str().unwrap().to_string();
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        // 一个好节点：没有 REALITY 安全层，保持原样进入配置。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let good_tag = body["node"]["tag"].as_str().unwrap().to_string();

        // 一个坏节点：REALITY 私钥不是合法的 32 字节。新写入会被 API 拦住，这里
        // 直接写库模拟迁移前的历史脏数据，apply 时必须跳过并给出中文说明。
        repo::nodes::create(
            &state.db.pool,
            &server_id,
            repo::nodes::NewNode {
                tag: Some("vless-legacy-bad".into()),
                name: "香港-01".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "reality".into(),
                port: 8443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": [], "decryption": "none"},
                    "stream": {
                        "network": "tcp",
                        "security": "reality",
                        "realitySettings": {
                            "serverNames": ["www.example.com"],
                            "privateKey": "not-a-valid-reality-key",
                            "shortIds": ["abcd1234"]
                        }
                    }
                })
                .to_string(),
                enabled: true,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["config_version"], 1, "跳过的节点不改变版本语义");

        let warnings = body["warnings"].as_array().unwrap();
        assert_eq!(warnings.len(), 1, "每个被跳过的节点一条说明：{body}");
        assert_eq!(warnings[0], "节点 香港-01 被跳过：REALITY 私钥无法解析");

        // 下发的配置里只剩好节点。
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        assert_eq!(inbounds.len(), 2);
        assert_eq!(inbounds[0]["tag"], good_tag.as_str());
        assert_eq!(inbounds[1]["tag"], "api");
    }

    /// REALITY 私钥在创建/更新入口就被拦住：空、缺失、无法解析都不落库，
    /// 错误码稳定且错误信息中英双语。
    #[tokio::test]
    async fn reality_private_key_is_validated_on_create_and_update() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        // 空串 / 纯空白：必须报 required。
        for key in ["", "   "] {
            let mut payload = vless_node();
            payload["config"]["stream"]["realitySettings"]["privateKey"] = json!(key);
            let (status, body) =
                request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(payload)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "node.reality_private_key_required", "{body}");
            let message = body["error"].as_str().unwrap_or_default();
            assert!(
                message.contains(" / ") && message.contains("privateKey"),
                "错误信息必须中英双语并提到 privateKey：{message}"
            );
        }

        // 完全没有 realitySettings（等价于没有 privateKey）同样拒绝。
        let mut missing = vless_node();
        missing["config"]["stream"] = json!({"network": "tcp", "security": "reality"});
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(missing)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.reality_private_key_required", "{body}");

        // 无法解析成 32 字节的 base64 也拒绝。
        let mut invalid = vless_node();
        invalid["config"]["stream"]["realitySettings"]["privateKey"] =
            json!("not-a-valid-reality-key");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(invalid)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.reality_private_key_invalid", "{body}");
        let message = body["error"].as_str().unwrap_or_default();
        assert!(
            message.contains(" / ") && message.contains("32"),
            "错误信息必须中英双语并说明密钥长度：{message}"
        );

        // 合法私钥可以创建。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(vless_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        // 更新时把私钥清空：拒绝，库里仍是合法值。
        let mut invalid_config = vless_node();
        invalid_config["config"]["stream"]["realitySettings"]["privateKey"] = json!("");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"config": invalid_config["config"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.reality_private_key_required", "{body}");
        let stored = repo::nodes::find_by_id(&state.db.pool, &node_id)
            .await
            .unwrap()
            .unwrap();
        let stored_config: Value = serde_json::from_str(&stored.config_json).unwrap();
        assert_eq!(
            stored_config["stream"]["realitySettings"]["privateKey"],
            "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo"
        );

        // 只改 enabled 的更新也校验库里生效的配置；合法配置照常通过。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["enabled"], 0);
    }

    #[tokio::test]
    async fn global_node_list_includes_server_name() {
        let (app, state, cookie) = setup().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("vless-1".into()),
                name: "香港-01".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 443,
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

        let (status, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/nodes", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["server_name"], "hk-1");
        assert_eq!(
            items[0]["server_address"], "1.2.3.4",
            "建链时的「从节点选择」要直接拿到服务器地址"
        );
        assert_eq!(items[0]["server_id"], server.id);
        assert_eq!(items[0]["name"], "香港-01");
        assert_eq!(items[0]["port"], 443);
        assert_eq!(body["total"], 1);
        assert_eq!(body["page"], 1);
        assert_eq!(body["per_page"], 50);
    }

    /// 节点列表的服务端筛选：tag / region / protocol / enabled / server_id
    /// 全部可组合，且分页元数据（total / page / per_page）与筛选后的集合一致。
    #[tokio::test]
    async fn node_list_filters_compose_and_paginate_on_the_server() {
        let (app, state, cookie) = setup().await;
        let server_a = create_server_via_repo(&state, "hk-1", "1.2.3.4").await;
        let server_b = create_server_via_repo(&state, "jp-1", "5.6.7.8").await;

        struct Seed<'a> {
            server: &'a str,
            tag: &'a str,
            protocol: &'a str,
            enabled: bool,
            tags: &'a [&'a str],
            region: Option<&'a str>,
        }

        let seeds = [
            Seed {
                server: &server_a,
                tag: "a-vless",
                protocol: "vless",
                enabled: true,
                tags: &["hk", "direct"],
                region: Some("HK"),
            },
            Seed {
                server: &server_a,
                tag: "a-trojan",
                protocol: "trojan",
                enabled: false,
                tags: &["hk"],
                region: Some("HK"),
            },
            Seed {
                server: &server_a,
                tag: "a-jp",
                protocol: "vless",
                enabled: true,
                tags: &["jp"],
                region: Some("JP"),
            },
            Seed {
                server: &server_b,
                tag: "b-vless",
                protocol: "vless",
                enabled: true,
                tags: &["hk", "direct"],
                region: Some("HK"),
            },
            Seed {
                server: &server_b,
                tag: "b-ss",
                protocol: "shadowsocks",
                enabled: true,
                tags: &[],
                region: None,
            },
        ];
        for (index, seed) in seeds.iter().enumerate() {
            repo::nodes::create(
                &state.db.pool,
                seed.server,
                repo::nodes::NewNode {
                    tag: Some(seed.tag.into()),
                    name: format!("node-{index}"),
                    protocol: seed.protocol.into(),
                    transport: "tcp".into(),
                    security: "none".into(),
                    port: 10000 + index as i64,
                    public_port: None,
                    config_json: "{}".into(),
                    enabled: seed.enabled,
                    cert_id: None,
                    bandwidth_kbps: None,
                    tags: seed.tags.iter().map(|tag| (*tag).to_string()).collect(),
                    region: seed.region.map(str::to_string),
                },
            )
            .await
            .unwrap();
        }

        let server_uri = format!("/api/v1/servers/{server_a}/nodes");

        // tag 命中 tags 数组（不是 node.tag 本身）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?tag=hk"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 2, "{body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 2);

        // 组合筛选：region 大小写不敏感 + protocol + enabled 都是 AND。
        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?tag=hk&region=hk&protocol=VLESS&enabled=true"),
            None,
        )
        .await;
        assert_eq!(body["total"], 1, "{body}");
        assert_eq!(body["items"][0]["tag"], "a-vless");

        // 停用节点可以被单独筛出。
        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?enabled=false"),
            None,
        )
        .await;
        assert_eq!(body["total"], 1, "{body}");
        assert_eq!(body["items"][0]["tag"], "a-trojan");

        // 精确匹配 node.tag 不应命中（筛选的是标签列表）。
        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?tag=a-vless"),
            None,
        )
        .await;
        assert_eq!(body["total"], 0, "{body}");
        assert!(body["items"].as_array().unwrap().is_empty());

        // 全局列表：server_id 过滤 + 标签 + 协议组合；保留 server_name。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/nodes?tag=hk&protocol=vless",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 2, "{body}");
        let tags: Vec<&str> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["tag"].as_str().unwrap())
            .collect();
        assert_eq!(tags, vec!["a-vless", "b-vless"]);
        assert_eq!(body["items"][0]["server_name"], "hk-1");
        assert_eq!(body["items"][1]["server_name"], "jp-1");

        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/nodes?server_id={server_b}&enabled=true"),
            None,
        )
        .await;
        assert_eq!(body["total"], 2, "{body}");
        assert_eq!(
            body["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["tag"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["b-vless", "b-ss"]
        );

        // 分页：第 2 页 + 每页 2 条，total 仍是筛选后的 3。
        let (_, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?page=2&per_page=2"),
            None,
        )
        .await;
        assert_eq!(body["total"], 3, "{body}");
        assert_eq!(body["page"], 2);
        assert_eq!(body["per_page"], 2);
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["tag"], "a-jp");

        // 越界页：200 + 空 items，total 不丢。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?page=9&per_page=2"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 3);
        assert_eq!(body["page"], 9);
        assert!(body["items"].as_array().unwrap().is_empty());

        // 边界值：0 与 200 合法上限之外都 400。
        for uri in [
            format!("{server_uri}?page=0"),
            format!("{server_uri}?page=-1"),
            format!("{server_uri}?page=abc"),
        ] {
            let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], "query.page_invalid", "{uri}: {body}");
        }
        for per_page in ["0", "-1", "201", "abc"] {
            let uri = format!("{server_uri}?per_page={per_page}");
            let (status, body) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], "query.per_page_invalid", "{uri}: {body}");
            assert_eq!(body["params"]["max"], 200, "{uri}: {body}");
        }
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?per_page=200&page=1"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["per_page"], 200);
        assert_eq!(body["total"], 3);

        // enabled 只接受 true/false/1/0。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?enabled=maybe"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "query.enabled_invalid", "{body}");
        assert_eq!(body["params"]["value"], "maybe");

        // 不存在的组合返回空集合，不是错误。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("{server_uri}?protocol=vmess&region=US"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 0);
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    async fn create_server_via_repo(state: &AppState, name: &str, address: &str) -> String {
        repo::servers::create(&state.db.pool, name, address, "external")
            .await
            .unwrap()
            .0
            .id
    }

    #[tokio::test]
    async fn public_port_is_optional_validated_and_can_be_cleared() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server_via_repo(&state, "nat-1", "203.0.113.7").await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        // 省略 = NULL，旧行为不变。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(vless_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["node"]["public_port"].is_null(),
            "省略 public_port 时必须落成 NULL：{body}"
        );
        let legacy_id = body["node"]["id"].as_str().unwrap().to_string();

        // 设置对外端口：监听端口不变，订阅字段带出去。
        let mut with_public = vless_node();
        with_public["public_port"] = json!(40002);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(with_public),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["port"], 443);
        assert_eq!(body["node"]["public_port"], 40002);

        // 清空：null = 恢复与 port 相同。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{legacy_id}"),
            Some(json!({"public_port": 40001})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["public_port"], 40001);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{legacy_id}"),
            Some(json!({"public_port": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["node"]["public_port"].is_null());

        // 越界 / 0 都要 400，且不能落库。
        for invalid in [0_i64, -1, 65_536] {
            let mut bad = trojan_node();
            bad["public_port"] = json!(invalid);
            let (status, body) =
                request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(bad)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "node.public_port_invalid", "{body}");
        }
    }

    #[tokio::test]
    async fn public_port_conflict_is_scoped_to_the_same_address() {
        let (app, state, cookie) = setup().await;
        let a = create_server_via_repo(&state, "nat-a", "203.0.113.9").await;
        let b = create_server_via_repo(&state, "nat-b", "203.0.113.9").await;
        let other = create_server_via_repo(&state, "other", "198.51.100.1").await;

        let mut first = vless_node();
        first["public_port"] = json!(40001);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{a}/nodes"),
            Some(first),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let first_id = body["node"]["id"].as_str().unwrap().to_string();

        // 同一公网 IP 的另一台服务器再占用 40001 → 400，并点名冲突服务器。
        let mut second = trojan_node();
        second["public_port"] = json!(40001);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{b}/nodes"),
            Some(second.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.public_port_conflict", "{body}");
        assert_eq!(body["params"]["public_port"], 40001);
        assert_eq!(
            body["params"]["server_name"], "nat-a",
            "必须给出冲突的服务器名：{body}"
        );

        // 不同地址：同号端口合法。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{other}/nodes"),
            Some(second.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 同一节点 PATCH 成自己的值：不算冲突。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{first_id}"),
            Some(json!({"public_port": 40001})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 把 b 上已有的节点改成冲突值也要拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{b}/nodes"),
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let b_node = body["node"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{b_node}"),
            Some(json!({"public_port": 40001})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.public_port_conflict", "{body}");
    }

    /// 服务器配了允许端口集合后，节点创建/改端口都必须在集合内；
    /// 空策略仍然完全不限制（旧行为）。
    #[tokio::test]
    async fn node_ports_must_stay_inside_the_server_port_policy() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({
                "name": "hk-1",
                "address": "1.2.3.4",
                "port_start": 30000,
                "port_end": 31000,
                "port_allow": [443],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let server_id = created["server"]["id"].as_str().unwrap().to_string();
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        // 443 在额外允许端口里，30000–31000 在区间里。
        let mut allowed = vless_node();
        allowed["port"] = json!(443);
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(allowed)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        // 8443 不在集合内：400 + 稳定 code + {port, server} 参数。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_not_allowed", "{body}");
        assert_eq!(body["params"]["port"], 8443, "{body}");
        assert_eq!(body["params"]["server"], "hk-1", "{body}");

        // 越界端口仍先用旧的 node.port_invalid，不被策略错误码覆盖。
        let mut out_of_range = vless_node();
        out_of_range["port"] = json!(70000);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(out_of_range),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_invalid", "{body}");

        // PATCH 改端口同样校验。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"port": 8443})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_not_allowed", "{body}");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"port": 30005})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["port"], 30005);

        // 没有配置策略的服务器仍然不受限制。
        let (_, plain) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "plain", "address": "5.6.7.8"})),
        )
        .await;
        let plain_id = plain["server"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{plain_id}/nodes"),
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    async fn create_server_with(
        app: &Router,
        cookie: &str,
        name: &str,
        address: &str,
        internal_address: Option<&str>,
    ) -> String {
        let mut payload = json!({"name": name, "address": address});
        if let Some(internal) = internal_address {
            payload["internal_address"] = json!(internal);
        }
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            "/api/v1/servers",
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["server"]["id"].as_str().unwrap().to_string()
    }

    async fn create_tcp_node(
        app: &Router,
        cookie: &str,
        server_id: &str,
        port: u16,
        public_port: Option<u16>,
    ) -> String {
        let mut payload = vless_node();
        payload["port"] = json!(port);
        if let Some(public_port) = public_port {
            payload["public_port"] = json!(public_port);
        }
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["node"]["id"].as_str().unwrap().to_string()
    }

    /// 本地监听端口：listener 活着时 TCP 握手必然成功。
    async fn listening_port() -> (tokio::net::TcpListener, u16) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        (listener, port)
    }

    /// 端口 1 是保留端口，普通进程不会监听：连接它稳定得到 Connection refused。
    /// 不用「先 bind 再 drop」拿端口，避免与并行测试的临时监听端口撞车。
    const CLOSED_PORT: u16 = 1;

    async fn tcping_call(app: &Router, cookie: &str, node_id: &str) -> (StatusCode, Value) {
        request(
            app,
            Some(cookie),
            Method::POST,
            &format!("/api/v1/nodes/{node_id}/tcping"),
            None,
        )
        .await
    }

    #[tokio::test]
    async fn tcping_reports_reachable_and_unreachable_without_500() {
        let (app, _state, cookie) = setup().await;
        let server_id = create_server_with(&app, &cookie, "hk", "127.0.0.1", None).await;

        let (listener, port) = listening_port().await;
        let node_id = create_tcp_node(&app, &cookie, &server_id, port, None).await;
        let (status, body) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["reachable"], true, "{body}");
        assert!(
            body["latency_ms"].as_u64().is_some_and(|ms| ms < 3_000),
            "成功必须带非负延迟：{body}"
        );
        assert_eq!(body["address"], format!("127.0.0.1:{port}"));
        assert!(body["checked_at"].as_i64().is_some());
        assert!(body.get("error").is_none(), "成功不应带 error：{body}");
        drop(listener);

        let dead = CLOSED_PORT;
        let node_id = create_tcp_node(&app, &cookie, &server_id, dead, None).await;
        let (status, body) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "不可达必须返回 200：{body}");
        assert_eq!(body["reachable"], false, "{body}");
        assert!(body.get("latency_ms").is_none(), "失败不带延迟：{body}");
        let error = body["error"].as_str().unwrap();
        assert!(
            error.contains("拒绝") || error.to_ascii_lowercase().contains("refused"),
            "失败原因要可读：{error}"
        );
        assert_eq!(body["address"], format!("127.0.0.1:{dead}"));
    }

    #[tokio::test]
    async fn tcping_uses_public_port_for_nat_nodes() {
        let (app, _state, cookie) = setup().await;
        let server_id = create_server_with(&app, &cookie, "nat", "127.0.0.1", None).await;
        let (_listener, public_port) = listening_port().await;
        let listen_port = CLOSED_PORT;

        // 监听端口不通、对外端口才通：NAT 场景必须探测 public_port。
        let node_id =
            create_tcp_node(&app, &cookie, &server_id, listen_port, Some(public_port)).await;
        let (status, body) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["reachable"], true, "{body}");
        assert_eq!(body["address"], format!("127.0.0.1:{public_port}"));
        assert!(
            !body["address"]
                .as_str()
                .unwrap()
                .ends_with(&format!(":{listen_port}")),
            "不能探测节点监听端口：{body}"
        );
    }

    #[tokio::test]
    async fn tcping_prefers_internal_address_only_when_master_shares_the_network() {
        let (app, _state, cookie) = setup().await;
        let (_listener, port) = listening_port().await;

        // 内网地址是回环：主控必然在 127.0.0.0/8 内，算同网。
        let same_network =
            create_server_with(&app, &cookie, "lan", "203.0.113.10", Some("127.0.0.1")).await;
        let node_id = create_tcp_node(&app, &cookie, &same_network, port, None).await;
        let (status, body) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["reachable"], true, "{body}");
        assert_eq!(
            body["address"],
            format!("127.0.0.1:{port}"),
            "同网必须优先内网地址：{body}"
        );

        // 内网地址是 TEST-NET-3：主控不在该网段，回落到公网 address。
        let different_network =
            create_server_with(&app, &cookie, "wan", "127.0.0.1", Some("198.51.100.77")).await;
        let node_id = create_tcp_node(&app, &cookie, &different_network, port, None).await;
        let (status, body) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["reachable"], true, "{body}");
        assert_eq!(
            body["address"],
            format!("127.0.0.1:{port}"),
            "不同网时不能用内网地址：{body}"
        );
    }

    #[tokio::test]
    async fn tcping_requires_admin_and_returns_404_for_unknown_nodes() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server_with(&app, &cookie, "hk", "127.0.0.1", None).await;
        let (_listener, port) = listening_port().await;
        let node_id = create_tcp_node(&app, &cookie, &server_id, port, None).await;

        // 未登录 → 401。
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            &format!("/api/v1/nodes/{node_id}/tcping"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        // 普通用户 → 403。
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
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let user_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = tcping_call(&app, &user_cookie, &node_id).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["code"], "auth.forbidden");

        // 不存在的节点 → 404，不能落到 500。
        let (status, body) = tcping_call(&app, &cookie, "missing-node").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "node.not_found");
    }

    #[tokio::test]
    async fn tcping_reuses_results_within_five_seconds_and_audits_only_real_probes() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server_with(&app, &cookie, "hk", "127.0.0.1", None).await;
        let (listener, port) = listening_port().await;
        let node_id = create_tcp_node(&app, &cookie, &server_id, port, None).await;

        let (status, first) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{first}");
        assert_eq!(first["reachable"], true, "{first}");

        // 关掉监听端口：如果第二次真的探测就会变成不可达。
        drop(listener);
        let (status, second) = tcping_call(&app, &cookie, &node_id).await;
        assert_eq!(status, StatusCode::OK, "{second}");
        assert_eq!(
            second["reachable"], true,
            "5 秒内必须复用上次结果，不能重新探测：{second}"
        );
        assert_eq!(second["checked_at"], first["checked_at"]);
        assert_eq!(second["address"], first["address"]);

        // 只有第一次真实探测写审计；detail 只有结果、没有地址明文。
        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["node.tcping".into()],
                ..Default::default()
            },
            None,
            20,
        )
        .await
        .unwrap();
        assert_eq!(page.items.len(), 1, "缓存命中不应重复写审计");
        assert_eq!(page.items[0].action, "node.tcping");
        assert_eq!(page.items[0].target.as_deref(), Some(node_id.as_str()));
        let detail = page.items[0].detail.as_ref().unwrap();
        assert_eq!(detail["reachable"], true);
        assert!(detail["latency_ms"].as_u64().is_some());
        assert!(
            detail.get("address").is_none(),
            "审计 detail 不能带地址明文：{detail}"
        );
    }
}
