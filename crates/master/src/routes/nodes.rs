use std::collections::{HashMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use pierwave_domain::error::DomainError;
use pierwave_domain::models::{Node, NodeListItem, Patch, Server};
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

/// 入站监听端口的唯一性校验（同一服务器内）。
///
/// 唯一性口径是 **节点入站监听端口** `nodes.port`：不论协议 / 传输 / 安全层
/// 是否相同，两台入站都不能监听同一地址上的同一个端口。其它会真实监听该端口
/// 的规则也一并覆盖：
///
/// * 其他节点（含已停用节点——停用节点随时可能重新启用）；
/// * 独立转发规则的 `listen_port`（含已停用规则）；
/// * 链成员的监听端口 `chain_group_members.listen_port`。
///
/// `exclude_node_id` 用于 PATCH：节点自身的当前端口不算冲突。
/// 这里只判断**入站监听端口**；订阅里的对外端口 `public_port` 另按
/// 服务器公网地址独立校验（见 [`ensure_public_port_available`]）。
async fn ensure_node_port_available(
    state: &AppState,
    server: &Server,
    port: i64,
    exclude_node_id: Option<&str>,
) -> AppResult<()> {
    // 固定入站端口（Xray API 10085 / SSH 22）不能被业务节点占用；否则整份
    // Xray 配置会因端口绑定失败而起不来。
    if pierwave_domain::forwards::is_reserved_port(port) {
        return Err(AppError::coded(
            "node.port_reserved",
            Some(json!({
                "port": port,
                "api_port": pierwave_domain::forwards::API_PORT,
                "sshd_port": pierwave_domain::forwards::SSHD_PORT,
            })),
            format!(
                "端口 {port} 是保留端口（API {} / SSH {}），不能用于节点监听",
                pierwave_domain::forwards::API_PORT,
                pierwave_domain::forwards::SSHD_PORT
            ),
        ));
    }
    if let Some(node) =
        repo::nodes::find_by_port_excluding(&state.db.pool, &server.id, port, exclude_node_id)
            .await?
    {
        return Err(AppError::coded(
            "node.port_conflict",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "node_id": node.id,
                "node_name": node.name,
                "node_tag": node.tag,
                "protocol": node.protocol,
            })),
            format!(
                "服务器「{}」的监听端口 {port} 已被节点「{}」（tag {}，{}）占用",
                server.name, node.name, node.tag, node.protocol
            ),
        ));
    }
    if let Some(forward) =
        repo::forwards::find_by_listen_port(&state.db.pool, &server.id, port, None).await?
    {
        return Err(AppError::coded(
            "node.port_conflict_forward",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "forward_id": forward.id,
                "forward_name": forward.name,
            })),
            format!(
                "服务器「{}」的监听端口 {port} 已被转发规则「{}」占用",
                server.name, forward.name
            ),
        ));
    }
    if let Some(conflict) =
        repo::chains::find_member_port_conflict(&state.db.pool, &server.id, port, None).await?
    {
        return Err(AppError::coded(
            "node.port_conflict_chain",
            Some(json!({
                "port": port,
                "server_id": server.id,
                "server_name": server.name,
                "chain_id": conflict.chain_id,
                "chain_name": conflict.chain_name,
                "seq": conflict.seq + 1,
            })),
            format!(
                "服务器「{}」的监听端口 {port} 已被链「{}」第 {} 组占用",
                server.name,
                conflict.chain_name,
                conflict.seq + 1
            ),
        ));
    }
    Ok(())
}

/// SQLite 唯一索引 `(server_id, port)` 的冲突错误。
///
/// 应用层先查后写不是原子的：并发建节点 / 改端口时两个请求都可能通过预检，
/// 最终由迁移 0093 的 DB 唯一索引兜底。这里把约束错误翻译成和预检一致的
/// 400 `node.port_conflict`，不能把并发冲突变成 500。
fn is_node_port_unique_violation(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    text.contains("UNIQUE constraint failed: nodes.server_id, nodes.port")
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

/// REALITY 服务端 `realitySettings` 校验：与 Xray 26 入站必填项对齐。
///
/// 与 `pierwave_domain::xray::node_issue` 共用 `reality::server_settings_issue`
/// 这一份判定，但提前到写入入口拦截：缺 `privateKey` / 不可解析密钥 / 缺
/// `dest`（或 `target`）/ 缺 `serverNames` / `shortIds` 缺失或非法都不能先落库、
/// 再等 apply 时被 Xray 拒绝。安全层以片段 `streamSettings` / `stream` 的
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

    let Some(reality_settings) = stream
        .and_then(|stream| stream.get("realitySettings"))
        .and_then(Value::as_object)
    else {
        return Err(AppError::coded(
            "node.reality_private_key_required",
            None,
            "REALITY 节点必须填写 privateKey / REALITY nodes require a non-empty privateKey",
        ));
    };
    match reality::server_settings_issue(reality_settings) {
        None => Ok(()),
        Some(issue) => Err(AppError::coded(
            issue.code(),
            None,
            match issue {
                reality::RealitySettingsIssue::PrivateKeyRequired => {
                    "REALITY 节点必须填写 privateKey / REALITY nodes require a non-empty privateKey"
                }
                reality::RealitySettingsIssue::PrivateKeyInvalid => {
                    "REALITY 私钥无法解析，必须是 32 字节的 base64 密钥 / REALITY privateKey is invalid: it must decode to 32 bytes of base64"
                }
                reality::RealitySettingsIssue::DestRequired => {
                    "REALITY 节点必须填写 dest（如 www.apple.com:443） / REALITY nodes require a non-empty dest (e.g. www.apple.com:443)"
                }
                reality::RealitySettingsIssue::ServerNamesRequired => {
                    "REALITY 节点必须填写非空的 serverNames 数组 / REALITY nodes require a non-empty serverNames array"
                }
                reality::RealitySettingsIssue::ShortIdsRequired => {
                    "REALITY 节点必须填写非空的 shortIds 数组（可用空字符串表示不校验 shortId） / REALITY nodes require a non-empty shortIds array (an empty string entry means no shortId check)"
                }
                reality::RealitySettingsIssue::ShortIdInvalid => {
                    "REALITY shortIds 每项必须是长度不超过 16 的偶数位十六进制字符串（允许空字符串） / each REALITY shortIds entry must be an even-length hex string of at most 16 characters (empty string allowed)"
                }
            },
        )),
    }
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

/// 只改了节点列（没传 config）时，把新的传输 / 安全层同步回片段。
///
/// 片段是配置生成的事实来源；如果只改列不改片段，Agent 拿到的仍是旧传输，
/// 面板上的「已改成受支持组合」就成了假象。
fn sync_stream_combination(config: &mut Value, transport: Option<&str>, security: Option<&str>) {
    let Some(object) = config.as_object_mut() else {
        return;
    };
    if !matches!(object.get("streamSettings"), Some(Value::Object(_))) {
        let legacy = object.remove("stream");
        object.insert("streamSettings".into(), legacy.unwrap_or_else(|| json!({})));
    }
    let Some(stream) = object
        .get_mut("streamSettings")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if let Some(transport) = transport {
        stream.insert("network".into(), Value::String(transport.to_string()));
    }
    if let Some(security) = security {
        stream.insert("security".into(), Value::String(security.to_string()));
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

/// 列表里的「会被跳过」问题：与 apply / 订阅共用 `xray::node_issue` 和
/// `xray::node_tls_cert_issue` 的判定，不再另写一套矩阵。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct NodeProblemView {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub message: String,
}

impl From<DomainError> for NodeProblemView {
    fn from(problem: DomainError) -> Self {
        Self {
            code: problem.code.to_string(),
            params: problem.params_option(),
            message: problem.message,
        }
    }
}

#[derive(Debug, Serialize)]
struct NodeView {
    #[serde(flatten)]
    node: Node,
    problems: Vec<NodeProblemView>,
}

#[derive(Debug, Serialize)]
struct NodeListItemView {
    #[serde(flatten)]
    item: NodeListItem,
    problems: Vec<NodeProblemView>,
}

/// 把节点列表里会被 apply 跳过的原因算出来。
///
/// 证书存在性一次性查完，避免每条节点一次查询；显式写在片段里的证书与
/// 绑定到 `cert_id` 的证书都算可用，与下发口径一致。
async fn node_problems_by_id<'a>(
    state: &AppState,
    nodes: impl IntoIterator<Item = &'a Node>,
) -> AppResult<HashMap<String, Vec<NodeProblemView>>> {
    let nodes: Vec<&Node> = nodes.into_iter().collect();
    let mut cert_ids: Vec<String> = nodes
        .iter()
        .filter_map(|node| node.cert_id.as_deref())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect();
    cert_ids.sort();
    cert_ids.dedup();
    let certificates = repo::certificates::find_by_ids(&state.db.pool, &cert_ids).await?;
    let existing_cert_ids: HashSet<&str> =
        certificates.iter().map(|cert| cert.id.as_str()).collect();
    let node_certs: Vec<xray::NodeCertificate> = nodes
        .iter()
        .filter_map(|node| {
            let cert_id = node.cert_id.as_deref()?.trim();
            existing_cert_ids
                .contains(cert_id)
                .then(|| xray::NodeCertificate {
                    node_id: node.id.clone(),
                    cert_path: String::new(),
                    key_path: String::new(),
                })
        })
        .collect();

    // 服务器最近一次 ApplyResult 失败时，只给错误文本点名的节点加
    // `node.apply_failed`：一台服务器的 apply 是整份配置，但端口预检等错误往往
    // 只涉及一个节点。无法确定时保留服务器级失败（server.apply_error），不能把
    // 整台服务器的所有节点都标红。
    let server_states: HashMap<String, Server> = repo::servers::list(&state.db.pool)
        .await?
        .into_iter()
        .map(|server| (server.id.clone(), server))
        .collect();
    let mut failed_node_ids: HashSet<String> = HashSet::new();
    for server in server_states.values() {
        if !matches!(
            server.apply_status.as_deref(),
            Some("failed") | Some("partial")
        ) {
            continue;
        }
        let error = server.apply_error.as_deref().unwrap_or_default();
        let server_nodes: Vec<&Node> = nodes
            .iter()
            .copied()
            .filter(|node| node.server_id == server.id)
            .collect();
        failed_node_ids.extend(pierwave_domain::apply::node_ids_named_by_apply_error(
            &server.name,
            &server_nodes,
            error,
        ));
    }
    let mut problems = HashMap::new();
    for node in nodes {
        let mut found = Vec::new();
        if let Some(problem) = xray::node_issue(node) {
            found.push(NodeProblemView::from(problem));
        }
        if let Some(problem) = xray::node_tls_cert_issue(node, &node_certs) {
            found.push(NodeProblemView::from(problem));
        }
        if failed_node_ids.contains(&node.id) {
            if let Some(server) = server_states.get(&node.server_id) {
                let error = server
                    .apply_error
                    .as_deref()
                    .filter(|text| !text.trim().is_empty())
                    .map(pierwave_domain::apply::display_apply_error)
                    .filter(|text| !text.trim().is_empty())
                    .unwrap_or_else(|| "服务器配置应用失败".to_string());
                found.push(NodeProblemView {
                    code: "node.apply_failed".to_string(),
                    params: Some(json!({
                        "node_id": node.id,
                        "node_name": node.name,
                        "server_id": server.id,
                        "server_name": server.name,
                        "status": server.apply_status,
                        "error": error,
                    })),
                    message: format!(
                        "节点「{}」（服务器「{}」）最近一次配置应用失败：{error}",
                        node.name, server.name
                    ),
                });
            }
        }
        if !found.is_empty() {
            problems.insert(node.id.clone(), found);
        }
    }
    Ok(problems)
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
    let problems = node_problems_by_id(&state, page.items.iter()).await?;
    let items: Vec<NodeView> = page
        .items
        .into_iter()
        .map(|node| {
            let problems = problems.get(&node.id).cloned().unwrap_or_default();
            NodeView { node, problems }
        })
        .collect();
    Ok(Json(json!({
        "items": items,
        "total": page.total,
        "page": page.page,
        "per_page": page.per_page,
    })))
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

/// 节点写入后排队下发（2.5s 合并窗口），把真实结果带回接口。
///
/// 写入已经落库后，apply 失败（Agent 回报 failed / partial、渲染错误、base
/// 无法解析）不能再返回非 2xx：调用方会误以为节点没创建 / 没删除。这里统一
/// 收敛成 200 + `applied=false` + `apply_error`（`apply_failures` 同口径），
/// 保留脏标记与写队列自动重试（最多 3 次）。
async fn apply_node_change(
    state: &AppState,
    headers: &HeaderMap,
    server: &Server,
    action: &str,
) -> AppResult<super::desired::ApplyConfirmation> {
    let confirmation = super::desired::write_apply_lenient(state, headers, &server.id).await?;
    if !confirmation.applied {
        tracing::error!(
            server = %server.name,
            action = action,
            apply_status = ?confirmation.apply_status,
            apply_error = ?confirmation.apply_error,
            "节点变更已保存，但应用失败（已保留重试） / node change saved but apply failed; retry retained"
        );
    }
    Ok(confirmation)
}

/// 把 apply 结果附到写接口响应里：`applied=false` / `apply_pending=true` 时
/// 前端不能当作「已成功下发」。
fn with_apply_confirmation(
    value: Value,
    confirmation: &super::desired::ApplyConfirmation,
) -> Value {
    super::desired::with_write_fields(value, confirmation)
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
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
    ensure_node_port_available(&state, &server, req.port, None).await?;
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

    let node = match repo::nodes::create(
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
    .await
    {
        Ok(node) => node,
        Err(error) if is_node_port_unique_violation(&error) => {
            // 并发请求刚刚插入了同一端口：重新走一次预检以返回稳定的
            // node.port_conflict 与冲突节点信息（查询不到才回落 500）。
            ensure_node_port_available(&state, &server, req.port, None).await?;
            return Err(AppError::Internal(error));
        }
        Err(error) => return Err(error.into()),
    };
    // 公开快照的 inbound_count 只数 enabled 节点：新建节点后立即失效。
    state.invalidate_public_visibility();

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

    let confirmation = apply_node_change(&state, &headers, &server, "node.create").await?;

    Ok(Json(with_apply_confirmation(
        json!({ "node": node }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct PatchNode {
    pub enabled: Option<bool>,
    pub config: Option<Value>,
    /// 协议 / 传输 / 安全层都允许 PATCH：历史节点可以改成受支持组合。
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub security: Option<String>,
    /// 允许改名：节点名会进订阅，保存后立即下发。
    pub name: Option<String>,
    /// 允许改端口：保存后立即下发。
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
        && req.protocol.is_none()
        && req.transport.is_none()
        && req.security.is_none()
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
            "至少需要提供 enabled / config / protocol / transport / security / name / port / public_port / bandwidth_kbps / cert_id / tags / region 之一",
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
    let protocol = match req.protocol.as_deref() {
        Some(value) => normalize_enum("协议", value, PROTOCOLS)?,
        None => existing.protocol.clone(),
    };
    let transport = match req.transport.as_deref() {
        Some(value) => normalize_enum("传输方式", value, TRANSPORTS)?,
        None => existing.transport.clone(),
    };
    let security = match req.security.as_deref() {
        Some(value) => normalize_enum("安全类型", value, SECURITIES)?,
        None => existing.security.clone(),
    };

    let server = load_server(&state, &existing.server_id).await?;

    // 端口实际变化时才校验服务器的允许集合：服务器范围收紧后，旧节点
    // 仅改名 / 停用 / 编辑其它字段时可以原样带回旧端口，不能因此 400。
    // 不限制时是 no-op。
    if let Some(port) = req.port.filter(|port| *port != existing.port) {
        PortPolicy::from_server(&server).ensure_allowed(
            "node.port_not_allowed",
            port,
            &server.name,
        )?;
    }

    // 对外端口写入时才做冲突检查：同一公网地址上的显式 public_port 不能重复。
    if req.public_port.is_set() {
        ensure_public_port_available(&state, &server, req.public_port.value(), Some(&existing.id))
            .await?;
    }

    let existing_config: Value = serde_json::from_str(&existing.config_json).unwrap_or(Value::Null);
    // 只改列（没传 config）时把新的传输 / 安全层同步进片段，保证列与片段
    // 描述的是同一个组合；否则「编辑成受支持组合」只会改到面板。
    let mut synced_config: Option<Value> = None;
    if req.config.is_none() && (req.transport.is_some() || req.security.is_some()) {
        let mut config = existing_config.clone();
        sync_stream_combination(&mut config, Some(&transport), Some(&security));
        synced_config = Some(config);
    }
    let effective_config = req
        .config
        .as_ref()
        .or(synced_config.as_ref())
        .unwrap_or(&existing_config);
    let config_changed = match &req.config {
        Some(config) => *config != existing_config,
        None => synced_config.is_some(),
    };
    let enabled_after = req.enabled.unwrap_or(existing.enabled != 0);
    let re_enabling = existing.enabled == 0 && enabled_after;
    // 监听端口唯一性：只在端口本身变化或重新启用时检查（历史脏数据不阻塞
    // 改名等无关编辑）；排除节点自身，PATCH 回传当前端口不算冲突。
    if req.port.is_some() || re_enabling {
        ensure_node_port_available(
            &state,
            &server,
            req.port.unwrap_or(existing.port),
            Some(&existing.id),
        )
        .await?;
    }
    let existing_combo = xray::node_effective_combination(
        &existing.protocol,
        &existing.transport,
        &existing.security,
        &existing_config,
    );
    let final_combo =
        xray::node_effective_combination(&protocol, &transport, &security, effective_config);
    let combo_unchanged = existing_combo == final_combo;
    if let Some(problem) =
        xray::node_combination_problem(&protocol, &transport, &security, effective_config)
    {
        // 历史遗留的不支持组合允许原地改名 / 停用等修改（组合不变），但
        // 不能再启用，也不能换成另一个不受支持的组合。
        if !(combo_unchanged && !re_enabling) {
            return Err(AppError::coded(
                problem.code,
                problem.params_option(),
                problem.message,
            ));
        }
    }

    // 只校验本次真正改变的类别：历史节点仅改名 / 备注时，不因为库里本来就
    // 存在的老问题（旧组合 / 旧 TLS 缺证书 / 旧空私钥）被拒绝。
    let protocol_changed = !protocol
        .trim()
        .eq_ignore_ascii_case(existing.protocol.trim());
    let security_changed = final_combo.2 != existing_combo.2;
    if (config_changed || protocol_changed || re_enabling)
        && matches!(
            protocol.trim().to_ascii_lowercase().as_str(),
            "shadowsocks" | "ss"
        )
    {
        validate_shadowsocks(&protocol, effective_config)?;
    }
    if config_changed || security_changed || re_enabling || !combo_unchanged {
        validate_reality(&security, effective_config)?;
    }

    // PATCH 的 cert_id 是三态：没传就沿用原绑定；传 null 表示解绑。
    let cert_id = if req.cert_id.is_set() {
        let normalized = match req.cert_id.clone() {
            Patch::Value(value) => normalize_cert_id(Some(&value))?,
            Patch::Null | Patch::Missing => None,
        };
        if normalized.is_some() && !security.eq_ignore_ascii_case("tls") {
            return Err(AppError::coded(
                "node.cert_tls_only",
                None,
                "只有 TLS 节点才能绑定证书",
            ));
        }
        if normalized.is_none() && security.eq_ignore_ascii_case("tls") {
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
    } else if security.eq_ignore_ascii_case("tls") {
        // 历史 TLS 节点本来就没绑证书：允许原地改名 / 调其它字段，继续由
        // apply 跳过并在列表标记；但新改到 TLS 的节点必须带证书。
        let existing_tls_without_cert = existing.security.eq_ignore_ascii_case("tls")
            && existing
                .cert_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .is_none();
        let existing_cert_missing = existing
            .cert_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .is_none();
        if existing_cert_missing && !existing_tls_without_cert {
            return Err(AppError::coded(
                "node.cert_required",
                None,
                "TLS 节点必须绑定证书",
            ));
        }
        Patch::Missing
    } else if existing
        .cert_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .is_some()
    {
        // 从 TLS 切走时自动解绑，避免非 TLS 节点残留 cert_id。
        Patch::Null
    } else {
        Patch::Missing
    };

    let update = repo::nodes::UpdateNode {
        enabled: req.enabled,
        protocol: req.protocol.as_ref().map(|_| protocol.clone()),
        transport: req.transport.as_ref().map(|_| transport.clone()),
        security: req.security.as_ref().map(|_| security.clone()),
        config_json: req
            .config
            .clone()
            .or_else(|| synced_config.clone())
            .map(|config| config.to_string()),
        name,
        port: req.port,
        public_port: req.public_port,
        cert_id,
        bandwidth_kbps: req.bandwidth_kbps,
        tags,
        region,
        ..Default::default()
    };
    let node = match repo::nodes::update(&state.db.pool, &id, update).await {
        Ok(Some(node)) => node,
        Ok(None) => return Err(AppError::not_found("node.not_found", None, "资源不存在")),
        Err(error) if is_node_port_unique_violation(&error) => {
            let port = req.port.unwrap_or(existing.port);
            ensure_node_port_available(&state, &server, port, Some(&id)).await?;
            return Err(AppError::Internal(error));
        }
        Err(error) => return Err(error.into()),
    };
    // 启停 / 改端口 / 改名等都可能改变公开快照（inbound_count 等），立即失效。
    state.invalidate_public_visibility();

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
        ("protocol", json!(existing.protocol), json!(node.protocol)),
        (
            "transport",
            json!(existing.transport),
            json!(node.transport),
        ),
        ("security", json!(existing.security), json!(node.security)),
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

    // 所有编辑（改端口、协议、名称、config、启停……）都立刻 bump 版本并下发，
    // 与「删除即时下发」保持同一模型：订阅与服务器监听不再出现先后差。
    // 「应用配置」按钮仍然保留，可手动重新下发一次。
    let confirmation = apply_node_change(&state, &headers, &server, "node.update").await?;

    Ok(Json(with_apply_confirmation(
        json!({ "node": node }),
        &confirmation,
    )))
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
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let removed = repo::nodes::find_by_id(&state.db.pool, &id).await?;
    if !repo::nodes::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found("node.not_found", None, "资源不存在"));
    }
    // 删除节点后公开快照的 inbound_count 必须立即更新。
    state.invalidate_public_visibility();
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

        // 删除必须立刻改变期望态：库里的节点没了、订阅里没了，但 Agent 还
        // 按旧版本继续监听，就是「面板删了但代理还通」。走统一的写路径队列，
        // 结果（含失败原文）带回接口，并保留脏标记重试。
        let server = load_server(&state, &removed.server_id).await?;
        // 删除同样走 lenient：节点已经从库里删掉，不能因为 apply 失败再返回
        // 400/502 让前端以为没删（重试删除会得到 404）。
        let confirmation =
            super::desired::write_apply_lenient(&state, &headers, &server.id).await?;
        return Ok(Json(with_apply_confirmation(
            json!({ "ok": true }),
            &confirmation,
        )));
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
    // 手动「应用配置」立即触发：如果这台服务器有刚写入、还在 2.5s 合并窗口里
    // 的批次，立即取出来应用（不重复 bump 版本），写请求也会拿到这次结果。
    if let Some(result) = state.write_apply.flush_now(&state, &server.id, &base).await {
        let confirmation = result.map_err(|failure| failure.into_app_error())?;
        let warning_count = confirmation.warnings.len();
        crate::audit::record(
            &state,
            &user.0,
            "config.apply",
            &server_id,
            json!({
                "version": confirmation.version,
                "warnings": warning_count,
            }),
        )
        .await;
        return Ok(Json(super::desired::with_write_fields(
            json!({}),
            &confirmation,
        )));
    }
    // 手动「应用配置」与保存路径同一语义：渲染 + 立即下发 + 等待 Agent 的
    // ApplyResult（版本匹配）。Agent 离线 / 超时是 pending，不是成功；Agent
    // 回报失败时把原始 apply_error 带回响应，绝不当成已成功应用。
    let confirmation =
        super::desired::apply_and_confirm(&state, &server, &base, state.apply_ack_timeout).await?;
    let warning_count = confirmation.warnings.len();
    crate::audit::record(
        &state,
        &user.0,
        "config.apply",
        &server_id,
        json!({
            "version": confirmation.version,
            "warnings": warning_count,
        }),
    )
    .await;
    Ok(Json(super::desired::with_write_fields(
        json!({}),
        &confirmation,
    )))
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
    let problems = node_problems_by_id(&state, page.items.iter().map(|item| &item.node)).await?;
    let items: Vec<NodeListItemView> = page
        .items
        .into_iter()
        .map(|item| {
            let problems = problems.get(&item.node.id).cloned().unwrap_or_default();
            NodeListItemView { item, problems }
        })
        .collect();
    Ok(Json(json!({
        "items": items,
        "total": page.total,
        "page": page.page,
        "per_page": page.per_page,
    })))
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

    /// 订阅端点返回的是文本（URI 列表 / Clash YAML），不是 JSON。
    async fn request_text(app: &Router, uri: &str) -> (StatusCode, String) {
        let response = app
            .clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    /// 建一个有生效套餐的普通用户，返回其订阅 short_code。
    async fn create_subscriber(state: &AppState) -> String {
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "subscriber".into(),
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
        user.short_code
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
                        "dest": "www.example.com:443",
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

        // 新建节点已各自立即下发（版本 1、2）；手动「应用配置」仍可再下发一次，
        // 验证完整配置与顺序仍与库一致。
        let mut subscription = state.hub.subscribe(&server_id);
        let apply_uri = format!("/api/v1/servers/{server_id}/apply");
        let (status, body) = request(&app, Some(&cookie), Method::POST, &apply_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["config_version"], 3);
        assert!(
            body["warnings"].as_array().unwrap().is_empty(),
            "没有坏节点时 warnings 应为空数组：{body}"
        );

        let desired = subscription.receiver.recv().await.unwrap();
        match desired {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 3);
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
        assert_eq!(body["items"][0]["config_version"], 3);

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
                assert_eq!(desired.version, 4, "停用必须触发一次新的配置版本");
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                assert_eq!(inbounds.len(), 2, "剩一个业务节点 + api");
                assert_eq!(inbounds[1]["tag"], "api");
            }
            _ => panic!("expected desired state"),
        }
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"][0]["config_version"], 4);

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
                assert_eq!(desired.version, 5, "启用同样必须触发一次新的配置版本");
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

    /// 新建 / 改端口后必须立刻 bump 版本并广播；订阅端看到的新端口与 Agent
    /// 收到的新期望态来自同一份写入后的库内容，不再出现「订阅先变」。
    #[tokio::test]
    async fn creating_and_editing_a_node_applies_immediately_and_updates_subscription() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let short_code = create_subscriber(&state).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");
        let mut subscription = state.hub.subscribe(&server_id);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        // 新建即下发：版本立刻从 0 到 1，desired 里已有新节点。
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 1);
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                assert_eq!(inbounds.len(), 2, "新节点 + api");
                assert_eq!(inbounds[0]["port"], 8443);
            }
            _ => panic!("expected desired state"),
        }
        let (_, servers) = request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(servers["items"][0]["config_version"], 1);
        let sub_uri = format!("/api/v1/sub/{short_code}?target=uri");
        let (status, before) = request_text(&app, &sub_uri).await;
        assert_eq!(status, StatusCode::OK, "{before}");
        assert!(before.contains(":8443"), "订阅必须立刻包含新节点：{before}");

        // 编辑节点端口同样立刻下发：版本 +1，desired 与订阅同时切到新端口。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"port": 9443})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["port"], 9443);
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 2, "改端口必须立刻 bump 版本");
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                assert_eq!(inbounds[0]["port"], 9443);
            }
            _ => panic!("expected desired state"),
        }
        let (_, servers) = request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(servers["items"][0]["config_version"], 2);
        let (status, after) = request_text(&app, &sub_uri).await;
        assert_eq!(status, StatusCode::OK, "{after}");
        assert!(after.contains(":9443"), "订阅必须更新到新端口：{after}");
        assert!(!after.contains(":8443"), "订阅不能残留旧端口：{after}");

        // 手动「应用配置」仍是可用能力：再下发一次，版本继续 +1。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], 3);
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => assert_eq!(desired.version, 3),
            _ => panic!("expected desired state"),
        }
    }

    /// 写入已提交后 apply 失败必须返回 200 + `applied=false`（不是非 2xx）：
    /// 节点确实已创建，调用方不能误以为失败。
    /// 脏标记必须保留，后台可重试；修掉阻塞原因后下一次 apply 能成功并推进版本。
    #[tokio::test]
    async fn failed_immediate_node_apply_keeps_dirty_flag_for_retry() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        // 选了网卡但该服务器从未上报网卡：desired::render 会返回 400，apply 失败。
        repo::servers::set_nic_name(&state.db.pool, &server_id, Some("eth0"))
            .await
            .unwrap();
        let mut subscription = state.hub.subscribe(&server_id);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(trojan_node()),
        )
        .await;
        // 节点已经写入：接口必须按成功返回，并把 apply 失败作为结果字段带出。
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        assert_eq!(body["apply_status"], "failed", "{body}");
        assert!(
            body["apply_error"].as_str().unwrap().contains("尚未上报"),
            "必须带出 NIC 阻断原因：{body}"
        );
        assert_eq!(body["apply_failures"][0]["server_id"], server_id, "{body}");
        assert!(
            state.enforcement.has_pending(&server_id),
            "立即下发失败后必须保留 dirty，等待后台重试"
        );
        assert!(
            subscription.receiver.try_recv().is_err(),
            "失败的 apply 不能广播新版本"
        );
        let (_, servers) = request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(
            servers["items"][0]["config_version"], 0,
            "没有成功下发就不应 bump 版本"
        );
        // 节点已保存（随后可修好阻塞条件再重试），列表能看到。
        let (_, nodes) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/nodes"),
            None,
        )
        .await;
        assert_eq!(nodes["total"], 1, "{nodes}");

        // 解除阻塞后重试（后台对账与手动 apply 走同一路径），版本推进、desired 补齐。
        repo::servers::set_nic_name(&state.db.pool, &server_id, None)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["config_version"].as_i64().unwrap() >= 1, "{body}");
        // 自动重试 / 手动 apply 都会推动版本；收到的必须是含该节点的合法期望态。
        let mut saw_node = false;
        while let Ok(message) = subscription.receiver.try_recv() {
            if let MasterMessage::Desired(desired) = message {
                if desired.xray["inbounds"][0]["port"] == json!(8443) {
                    saw_node = true;
                }
            }
        }
        if !saw_node {
            match subscription.receiver.recv().await.unwrap() {
                MasterMessage::Desired(desired) => {
                    assert_eq!(desired.xray["inbounds"][0]["port"], 8443);
                    saw_node = true;
                }
                _ => panic!("expected desired state"),
            }
        }
        assert!(saw_node, "解除阻塞后应下发包含节点的期望态");
    }

    /// 删除节点时 apply 可能因 NIC 尚未上报而失败，但节点确实已经删掉：
    /// 必须返回 200 + applied=false（不是 400 让前端再删一次得到 404）。
    #[tokio::test]
    async fn deleting_a_node_when_nic_is_unavailable_returns_ok_with_apply_failure() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        repo::servers::set_nic_name(&state.db.pool, &server_id, Some("eth0"))
            .await
            .unwrap();
        let node = seed_node(
            &state,
            &server_id,
            SeedNode {
                tag: "nic-delete",
                protocol: "trojan",
                transport: "tcp",
                security: "none",
                config: json!({
                    "settings": {"clients": []},
                    "stream": {"network": "tcp", "security": "none"}
                }),
                enabled: true,
                cert_id: None,
                port: 8443,
            },
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{}", node.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        assert_eq!(body["apply_status"], "failed", "{body}");
        assert!(
            body["apply_error"].as_str().unwrap().contains("尚未上报"),
            "{body}"
        );
        assert_eq!(body["apply_failures"][0]["server_id"], server_id, "{body}");

        // 已经删掉了：列表为空；再删同一个 id 是 404，不是「首次删除失败」。
        let (_, list) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/nodes"),
            None,
        )
        .await;
        assert_eq!(list["total"], 0, "{list}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{}", node.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "node.not_found", "{body}");
        assert!(
            state.enforcement.has_pending(&server_id),
            "apply 失败必须保留脏标记重试"
        );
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

    /// 存量不支持组合 / 旧 TLS 缺证书：列表要标记，且至少能改名；改成受支持
    /// 组合后标记消失。这就是「静默失效 + 不可编辑」的回归。
    #[tokio::test]
    async fn legacy_nodes_are_marked_and_editable() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let list_uri = format!("/api/v1/servers/{server_id}/nodes");

        let socks = seed_node(
            &state,
            &server_id,
            SeedNode {
                tag: "legacy-socks",
                protocol: "socks",
                transport: "tcp",
                security: "none",
                config: json!({
                    "settings": {"auth": "noauth"},
                    "stream": {"network": "tcp", "security": "none"}
                }),
                enabled: true,
                cert_id: None,
                port: 443,
            },
        )
        .await;
        let reality = seed_node(
            &state,
            &server_id,
            SeedNode {
                tag: "legacy-trojan-reality",
                protocol: "trojan",
                transport: "tcp",
                security: "reality",
                config: json!({
                    "settings": {"clients": []},
                    "stream": {
                        "network": "tcp",
                        "security": "reality",
                        "realitySettings": {
                            "serverNames": ["www.example.com"],
                            "privateKey": "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
                            "shortIds": ["abcd1234"]
                        }
                    }
                }),
                enabled: true,
                cert_id: None,
                port: 444,
            },
        )
        .await;
        let old_tls = seed_node(
            &state,
            &server_id,
            SeedNode {
                tag: "legacy-tls-no-cert",
                protocol: "trojan",
                transport: "ws",
                security: "tls",
                config: json!({
                    "settings": {"clients": []},
                    "stream": {
                        "network": "ws",
                        "security": "tls",
                        "tlsSettings": {"serverName": "old.example.com"},
                        "wsSettings": {"path": "/ws"}
                    }
                }),
                enabled: true,
                cert_id: None,
                port: 445,
            },
        )
        .await;

        let (status, body) = request(&app, Some(&cookie), Method::GET, &list_uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        let codes = |id: &str| -> Vec<String> {
            items
                .iter()
                .find(|item| item["id"] == id)
                .unwrap_or_else(|| panic!("列表缺少节点 {id}：{body}"))
                .get("problems")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|problem| problem["code"].as_str().map(str::to_string))
                .collect()
        };
        assert!(
            codes(&socks.id).contains(&"node.combo_unsupported".to_string()),
            "旧 SOCKS 节点必须在列表标记：{body}"
        );
        assert!(
            codes(&reality.id).contains(&"node.combo_unsupported".to_string()),
            "旧 trojan+REALITY 节点必须在列表标记：{body}"
        );
        assert!(
            codes(&old_tls.id).contains(&"node.cert_required".to_string()),
            "旧 TLS 缺证书节点必须在列表标记：{body}"
        );

        // 旧组合不改，只改名：组合不因历史问题被拒绝。
        for (node, name) in [
            (&socks, "SOCKS 改名"),
            (&reality, "REALITY 改名"),
            (&old_tls, "TLS 改名"),
        ] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &format!("/api/v1/nodes/{}", node.id),
                Some(json!({"name": name})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["node"]["name"], name);
            assert_eq!(
                body["node"]["protocol"], node.protocol,
                "改名不能顺手改掉真实协议"
            );
        }

        // 编辑组合到受支持矩阵：SOCKS -> VLESS TCP NONE。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{}", socks.id),
            Some(json!({
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "config": {
                    "settings": {"clients": [], "decryption": "none"},
                    "streamSettings": {"network": "tcp", "security": "none"}
                }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["protocol"], "vless");
        assert_eq!(body["node"]["transport"], "tcp");
        assert_eq!(body["node"]["security"], "none");

        // 改好的节点从列表中移除「已跳过」标记。
        let (status, body) = request(&app, Some(&cookie), Method::GET, &list_uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let fixed = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == socks.id)
            .unwrap();
        assert_eq!(
            fixed["problems"].as_array().unwrap().len(),
            0,
            "组合改好后不应再标记：{body}"
        );
    }

    /// 删除节点必须立刻标脏 + 下发：版本 bump、desired 移除该入站。
    #[tokio::test]
    async fn deleting_a_node_applies_immediately() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(trojan_node()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], 2, "{body}");
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(desired.version, 2);
                assert_eq!(desired.xray["inbounds"].as_array().unwrap().len(), 2);
            }
            _ => panic!("expected desired state"),
        }

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{node_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 删除立即触发新版本；desired 里业务入站已消失，只剩 api。
        match subscription.receiver.recv().await.unwrap() {
            MasterMessage::Desired(desired) => {
                assert_eq!(
                    desired.version, 3,
                    "删除节点必须立刻 bump 配置版本，不能等手动 apply"
                );
                let inbounds = desired.xray["inbounds"].as_array().unwrap();
                assert_eq!(inbounds.len(), 1);
                assert_eq!(inbounds[0]["tag"], "api");
            }
            _ => panic!("expected desired state"),
        }
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/servers", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"][0]["config_version"], 3);
        let (status, body) = request(&app, Some(&cookie), Method::GET, &nodes_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["total"], 0, "{body}");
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

    struct SeedNode<'a> {
        tag: &'a str,
        protocol: &'a str,
        transport: &'a str,
        security: &'a str,
        config: Value,
        enabled: bool,
        cert_id: Option<&'a str>,
        port: i64,
    }

    async fn seed_node(state: &AppState, server_id: &str, seed: SeedNode<'_>) -> Node {
        repo::nodes::create(
            &state.db.pool,
            server_id,
            repo::nodes::NewNode {
                tag: Some(seed.tag.into()),
                name: seed.tag.into(),
                protocol: seed.protocol.into(),
                transport: seed.transport.into(),
                security: seed.security.into(),
                port: seed.port,
                public_port: None,
                config_json: seed.config.to_string(),
                enabled: seed.enabled,
                cert_id: seed.cert_id.map(str::to_string),
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap()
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

        for (index, (method, password)) in [
            ("2022-blake3-aes-256-gcm", ss_key(32)),
            ("2022-blake3-aes-128-gcm", ss_key(16)),
            ("2022-blake3-chacha20-poly1305", ss_key(32)),
            ("aes-256-gcm", "legacy-password".to_string()),
        ]
        .into_iter()
        .enumerate()
        {
            // 同一服务器每个节点需要独立的监听端口。
            let mut node = ss_node(method, &password, "tcp,udp");
            node["port"] = json!(9000 + index as i64);
            let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(node)).await;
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
                port: 8444,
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
        assert_eq!(
            body["config_version"], 2,
            "创建好节点已自动下发 v1；跳过的节点不改变版本语义"
        );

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

    /// REALITY 服务端必填项与 Xray 26 对齐：缺 dest / serverNames / shortIds
    /// 或 shortIds 非法都在创建入口 400 拒绝，不落库、不触发 apply。
    #[tokio::test]
    async fn reality_required_fields_are_validated_on_create() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        let cases: Vec<(Value, &str, &str)> = vec![
            (json!({"dest": null}), "node.reality_dest_required", "dest"),
            (json!({"dest": "  "}), "node.reality_dest_required", "dest"),
            (
                json!({"serverNames": []}),
                "node.reality_server_names_required",
                "serverNames",
            ),
            (
                json!({"serverNames": [""]}),
                "node.reality_server_names_required",
                "serverNames",
            ),
            (
                json!({"shortIds": null}),
                "node.reality_short_ids_required",
                "shortIds",
            ),
            (
                json!({"shortIds": []}),
                "node.reality_short_ids_required",
                "shortIds",
            ),
            (
                json!({"shortIds": ["abc"]}),
                "node.reality_short_id_invalid",
                "shortIds",
            ),
            (
                json!({"shortIds": ["zz"]}),
                "node.reality_short_id_invalid",
                "shortIds",
            ),
            (
                json!({"shortIds": ["0123456789abcdef00"]}),
                "node.reality_short_id_invalid",
                "shortIds",
            ),
        ];
        for (overrides, expected_code, keyword) in cases {
            let mut payload = vless_node();
            for (key, value) in overrides.as_object().unwrap() {
                payload["config"]["stream"]["realitySettings"][key] = value.clone();
            }
            let (status, body) =
                request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(payload)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{expected_code}: {body}");
            assert_eq!(body["code"], expected_code, "{body}");
            let message = body["error"].as_str().unwrap_or_default();
            assert!(
                message.contains(" / ") && message.contains(keyword),
                "错误信息必须中英双语并提到 {keyword}：{message}"
            );
        }
        assert!(
            repo::nodes::list_by_server(&state.db.pool, &server_id)
                .await
                .unwrap()
                .is_empty(),
            "校验失败的节点不能落库"
        );

        // 旧写法 `target` / `serverName` 仍被接受，且 shortIds 允许空字符串项。
        let mut legacy = vless_node();
        let settings = legacy["config"]["stream"]["realitySettings"]
            .as_object_mut()
            .unwrap();
        settings.remove("dest");
        settings.insert("target".into(), json!("www.example.com:443"));
        settings.remove("serverNames");
        settings.insert("serverName".into(), json!("www.example.com"));
        settings.insert("shortIds".into(), json!(["", "abcd1234"]));
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &nodes_uri, Some(legacy)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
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

        // 设置对外端口：监听端口不变，订阅字段带出去（端口必须不同于前一个节点）。
        let mut with_public = vless_node();
        with_public["port"] = json!(8444);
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
        assert_eq!(body["node"]["port"], 8444);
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

    /// 服务器端口范围收紧后：旧节点带着未变的旧端口仍可改名 / 停用 / 改其它
    /// 字段；只有端口实际改到范围外才 400，新建仍按新范围校验。
    #[tokio::test]
    async fn tightened_port_policy_only_rejects_an_actual_port_change() {
        let (app, _state, cookie) = setup().await;
        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({
                "name": "tighten",
                "address": "1.2.3.4",
                "port_start": 30000,
                "port_end": 31000,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let server_id = created["server"]["id"].as_str().unwrap().to_string();
        let mut payload = vless_node();
        payload["port"] = json!(30005);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        // 收紧范围，旧端口 30005 落到了新范围之外。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/servers/{server_id}"),
            Some(json!({ "port_start": 40000, "port_end": 41000 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_uri = format!("/api/v1/nodes/{node_id}");

        // 原样带回旧端口 + 改名：200。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "name": "renamed", "port": 30005 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["name"], "renamed", "{body}");

        // 原样带回旧端口 + 停用：200。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "enabled": false, "port": 30005 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["enabled"], 0, "{body}");

        // 不传 port 改其它字段：保持原有行为 200。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "name": "renamed-again" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 端口实际改到新范围外：仍 400 node.port_not_allowed。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &node_uri,
            Some(json!({ "port": 30006 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_not_allowed", "{body}");
        assert_eq!(body["params"]["port"], 30006, "{body}");

        // 新建仍在范围外：400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/nodes"),
            Some({
                let mut node = vless_node();
                node["port"] = json!(30007);
                node
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_not_allowed", "{body}");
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
    #[tokio::test]
    async fn listen_port_is_unique_per_server_across_protocols_and_updates() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let (status, first) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(vless_node())).await;
        assert_eq!(status, StatusCode::OK, "{first}");
        let first_id = first["node"]["id"].as_str().unwrap().to_string();

        // 不同协议用同一监听端口也必须 400（同一台机器同一端口只能一个入站）。
        let mut duplicate = trojan_node();
        duplicate["port"] = json!(443);
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(duplicate)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_conflict", "{body}");
        assert!(body["error"].as_str().unwrap().contains("443"), "{body}");
        assert_eq!(body["params"]["port"], 443);
        assert_eq!(body["params"]["node_id"], first_id);

        // 换端口后可以创建。
        let (status, second) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(trojan_node())).await;
        assert_eq!(status, StatusCode::OK, "{second}");
        let second_id = second["node"]["id"].as_str().unwrap().to_string();

        // PATCH 回传自身端口（排除自身）不算冲突。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{first_id}"),
            Some(json!({"port": 443, "name": "改名不减端口"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // PATCH 另一个节点到已占用端口要 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{second_id}"),
            Some(json!({"port": 443})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_conflict", "{body}");

        // Xray API / SSH 的固定端口不能给节点监听。
        for port in [22, 10085] {
            let mut reserved = vless_node();
            reserved["port"] = json!(port);
            let (status, body) =
                request(&app, Some(&cookie), Method::POST, &uri, Some(reserved)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "node.port_reserved", "{body}");
        }

        // 转发规则占用的监听端口同样不能给节点。
        repo::forwards::create(
            &state.db.pool,
            &server_id,
            repo::forwards::NewForward {
                name: "fwd".into(),
                listen_port: 9443,
                target_host: "10.0.0.2".into(),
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
        let mut conflict = vless_node();
        conflict["port"] = json!(9443);
        let (status, body) = request(&app, Some(&cookie), Method::POST, &uri, Some(conflict)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "node.port_conflict_forward", "{body}");
    }

    /// 并发创建同一端口：应用层预检不是原子的，必须由迁移 0093 的 DB 唯一
    /// 索引兜底；输掉竞争的一方返回 400 node.port_conflict，而不是 500。
    #[tokio::test]
    async fn concurrent_node_creates_on_the_same_port_yield_one_winner_and_400() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let requests = (0..8).map(|index| {
            let app = &app;
            let cookie = &cookie;
            let uri = &uri;
            async move {
                let mut body = vless_node();
                body["name"] = json!(format!("并发-{index}"));
                request(app, Some(cookie), Method::POST, uri, Some(body)).await
            }
        });
        let results = futures_util::future::join_all(requests).await;
        let mut winners = 0;
        for (status, body) in results {
            if status == StatusCode::OK {
                winners += 1;
            } else {
                assert_eq!(
                    status,
                    StatusCode::BAD_REQUEST,
                    "并发冲突不能变成 500: {body}"
                );
                assert_eq!(body["code"], "node.port_conflict", "{body}");
                assert_eq!(body["params"]["port"], 443, "{body}");
            }
        }
        assert_eq!(winners, 1, "同一端口只能有一个并发创建成功");

        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM nodes WHERE server_id = ? AND port = 443")
                .bind(&server_id)
                .fetch_one(&state.db.pool)
                .await
                .unwrap();
        assert_eq!(count, 1, "不能留下重复 (server, port) 节点");
    }

    // ---- 写路径 apply 语义 / 去抖 / 失败重试 ---------------------------------

    async fn setup_with_apply(window_ms: u64, ack_timeout_ms: u64) -> (Router, AppState, String) {
        let (_app, state, cookie) = setup().await;
        let state = state
            .with_write_apply_window(std::time::Duration::from_millis(window_ms))
            .with_apply_ack_timeout(std::time::Duration::from_millis(ack_timeout_ms));
        let app = crate::app::router(state.clone());
        (app, state, cookie)
    }

    /// 模拟 Agent 收到 Desired 后回 ApplyResult：落库 apply_status 并广播事件。
    async fn reply_apply(
        state: &AppState,
        server_id: &str,
        version: i64,
        ok: bool,
        error: Option<&str>,
    ) {
        let report = pierwave_domain::apply::ApplyReport::from_result(version, ok, error);
        repo::servers::save_apply_report(&state.db.pool, server_id, &report)
            .await
            .unwrap();
        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: server_id.to_string(),
            version,
            status: report.status.as_str().to_string(),
            error: report.error.clone(),
        });
    }

    #[tokio::test]
    async fn node_apply_failure_is_returned_with_agent_error_and_rows_are_marked() {
        let (app, state, cookie) = setup_with_apply(20, 500).await;
        let server_id = create_server(&app, &cookie).await;
        let short_code = create_subscriber(&state).await;
        let mut subscription = state.hub.subscribe(&server_id);

        const RAW: &str = "xray 启动失败：listen tcp 0.0.0.0:443: bind: address already in use";
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap()
            else {
                panic!("expected desired state");
            };
            reply_apply(
                &responder_state,
                &responder_server,
                desired.version,
                false,
                Some(RAW),
            )
            .await;
        });

        let uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(vless_node())).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_status"], "failed", "{body}");
        assert_eq!(body["apply_error"], RAW, "{body}");
        assert_eq!(body["apply_failures"][0]["apply_error"], RAW, "{body}");
        assert!(
            body["apply_error"]
                .as_str()
                .unwrap()
                .contains("address already in use"),
            "现有 ApplyResult 错误原文必须带进响应：{body}"
        );
        responder.await.unwrap();

        // 服务器行记录真实失败原因；节点列表给出问题标记。
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.apply_status.as_deref(), Some("failed"));
        assert_eq!(server.apply_error.as_deref(), Some(RAW));
        let (status, list) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let problems = list["items"][0]["problems"].as_array().unwrap();
        assert!(
            problems
                .iter()
                .any(|problem| problem["code"] == "node.apply_failed"
                    && problem["params"]["error"] == RAW),
            "失败节点必须有 apply 问题标记：{list}"
        );

        // 订阅不再包含「已保存但服务器没监听」的节点。
        let (status, text) =
            request_text(&app, &format!("/api/v1/sub/{short_code}?target=uri")).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !text.contains("vless-reality"),
            "apply 失败的节点不应出现在订阅里：{text}"
        );
    }

    async fn seed_failure_test_node(
        state: &AppState,
        server_id: &str,
        tag: &str,
        port: i64,
    ) -> Node {
        seed_node(
            state,
            server_id,
            SeedNode {
                tag,
                protocol: "vless",
                transport: "tcp",
                security: "none",
                config: json!({
                    "settings": {"clients": [], "decryption": "none"},
                    "stream": {"network": "tcp", "security": "none"}
                }),
                enabled: true,
                cert_id: None,
                port,
            },
        )
        .await
    }

    /// 一台服务器两个节点、错误点名端口 20050：只有监听该端口的节点行标
    /// `node.apply_failed`；同一服务器上另一个节点保持干净。展示文本去掉内部
    /// 标记，但 DB 里的原始 apply_error 不动（排障用）。
    #[tokio::test]
    async fn apply_failure_marks_only_the_node_named_by_the_error() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let named = seed_failure_test_node(&state, &server_id, "node-20050", 20050).await;
        let other = seed_failure_test_node(&state, &server_id, "node-20051", 20051).await;

        const RAW: &str = "[agent.apply.early] xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；阶段 / stage: 端口预检 / port preflight；原因 / reason: [agent.apply.port_preflight] xray 入站端口预检失败 / xray inbound port preflight failed: 端口 20050 已被占用 / address in use（tcp 0.0.0.0:20050）：bind";
        let report = pierwave_domain::apply::ApplyReport::from_result(1, false, Some(RAW));
        repo::servers::save_apply_report(&state.db.pool, &server_id, &report)
            .await
            .unwrap();

        let uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, list) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let items = list["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "{list}");
        let problem_for = |id: &str| -> Option<Value> {
            items.iter().find(|item| item["id"] == id).and_then(|item| {
                item["problems"]
                    .as_array()
                    .and_then(|problems| {
                        problems
                            .iter()
                            .find(|problem| problem["code"] == "node.apply_failed")
                    })
                    .cloned()
            })
        };
        let marked = problem_for(&named.id).expect("错误点名的节点必须标 apply_failed");
        assert!(
            problem_for(&other.id).is_none(),
            "不能把同一服务器上未出错的节点也标红：{list}"
        );
        let shown = marked["params"]["error"].as_str().unwrap();
        assert!(!shown.contains("[agent."), "{shown}");
        assert!(!shown.contains("回滚前提前上报"), "{shown}");
        assert!(shown.contains("端口 20050 已被占用"), "{shown}");
        let message = marked["message"].as_str().unwrap();
        assert!(!message.contains("[agent."), "{message}");
        assert!(!message.contains("回滚前提前上报"), "{message}");

        // 原始错误原样留在 DB（以及服务器级失败），排障不受展示清理影响。
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.apply_status.as_deref(), Some("failed"));
        assert_eq!(server.apply_error.as_deref(), Some(RAW));
    }

    /// 无法从错误文本确定节点时（普通健康检查失败）：不给任何节点加
    /// `node.apply_failed`，只保留服务器级 `apply_status=failed` / `apply_error`。
    #[tokio::test]
    async fn unknown_apply_failure_keeps_only_the_server_level_failure() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let a = seed_failure_test_node(&state, &server_id, "node-a", 20050).await;
        let b = seed_failure_test_node(&state, &server_id, "node-b", 20051).await;

        const RAW: &str = "xray failed health check: connection refused";
        let report = pierwave_domain::apply::ApplyReport::from_result(1, false, Some(RAW));
        repo::servers::save_apply_report(&state.db.pool, &server_id, &report)
            .await
            .unwrap();

        let uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, list) = request(&app, Some(&cookie), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        for id in [&a.id, &b.id] {
            let item = list["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == id.as_str())
                .unwrap();
            assert!(
                item["problems"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|problem| problem["code"] != "node.apply_failed"),
                "未知错误不能给所有节点加 apply_failed：{list}"
            );
        }
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.apply_status.as_deref(), Some("failed"));
        assert_eq!(server.apply_error.as_deref(), Some(RAW));
    }

    #[tokio::test]
    async fn five_rapid_node_writes_coalesce_into_one_apply_and_manual_apply_is_immediate() {
        let (app, state, cookie) = setup_with_apply(150, 0).await;
        let server_id = create_server(&app, &cookie).await;
        let mut subscription = state.hub.subscribe(&server_id);
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let responses = futures_util::future::join_all((0..5).map(|index| {
            let app = app.clone();
            let cookie = cookie.clone();
            let uri = uri.clone();
            async move {
                let mut node = vless_node();
                node["port"] = json!(443 + index);
                node["name"] = json!(format!("batch-{index}"));
                request(&app, Some(&cookie), Method::POST, &uri, Some(node)).await
            }
        }))
        .await;
        for (status, body) in &responses {
            assert_eq!(*status, StatusCode::OK, "{body}");
            assert_eq!(
                body["config_version"], 1,
                "5 次写入必须合并成 1 个版本：{body}"
            );
            assert_eq!(body["applied"], false, "没有 Agent ACK 不能当成功：{body}");
            assert_eq!(body["apply_pending"], true, "{body}");
        }

        let message = subscription
            .receiver
            .try_recv()
            .expect("窗口到期后应下发一次");
        let MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 1, "合并后只应 apply 一次");
        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        assert_eq!(inbounds.len(), 6, "5 个节点 + api 入站：{inbounds:?}");
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        assert!(
            subscription.receiver.try_recv().is_err(),
            "合并窗口结束后不得再补发第二次 apply"
        );

        // 手动「应用配置」仍立即触发一次新的下发。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], 2, "手动 apply 立即 bump：{body}");
        let MasterMessage::Desired(manual) = subscription.receiver.try_recv().unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(manual.version, 2);
    }

    #[tokio::test]
    async fn failed_write_apply_is_retried_until_the_agent_applies_it() {
        let (app, state, cookie) = setup_with_apply(30, 500).await;
        let server_id = create_server(&app, &cookie).await;
        let mut subscription = state.hub.subscribe(&server_id);

        const RAW: &str = "restart xray failed: port 443 already in use";
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            for attempt in 0..2 {
                let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap()
                else {
                    panic!("expected desired state");
                };
                if attempt == 0 {
                    reply_apply(
                        &responder_state,
                        &responder_server,
                        desired.version,
                        false,
                        Some(RAW),
                    )
                    .await;
                } else {
                    reply_apply(
                        &responder_state,
                        &responder_server,
                        desired.version,
                        true,
                        None,
                    )
                    .await;
                }
            }
        });

        let uri = format!("/api/v1/servers/{server_id}/nodes");
        let (status, body) =
            request(&app, Some(&cookie), Method::POST, &uri, Some(vless_node())).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert!(
            body["apply_error"]
                .as_str()
                .unwrap()
                .contains("port 443 already in use"),
            "{body}"
        );

        // 窗口重试后 Agent 回报 ok：服务器行最终变 ok，节点保留。
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let server = repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap();
            if server.apply_status.as_deref() == Some("ok") {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "失败后的自动重试没有成功：status={:?} error={:?}",
                server.apply_status,
                server.apply_error
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        responder.await.unwrap();
    }
    #[tokio::test]
    async fn manual_apply_flushes_a_pending_write_batch_immediately() {
        let (app, state, cookie) = setup_with_apply(5_000, 0).await;
        let server_id = create_server(&app, &cookie).await;
        let mut subscription = state.hub.subscribe(&server_id);
        let uri = format!("/api/v1/servers/{server_id}/nodes");

        let create_app = app.clone();
        let create_cookie = cookie.clone();
        let create_uri = uri.clone();
        let create = tokio::spawn(async move {
            request(
                &create_app,
                Some(&create_cookie),
                Method::POST,
                &create_uri,
                Some(vless_node()),
            )
            .await
        });
        // 让写请求先入队（窗口 5s；不手动 apply 就要等 5s）。
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;

        let started = std::time::Instant::now();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], 1, "{body}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "手动 apply 必须立即触发，不能等 5s 窗口"
        );

        let (status, created) = create.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(
            created["config_version"], 1,
            "待处理批次被手动 apply 消费，不应再 bump 一次：{created}"
        );
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 1);
        assert!(
            subscription.receiver.try_recv().is_err(),
            "手动 apply 消费批次后不应再补发一次"
        );
    }

    /// 手动「应用配置」等待 Agent 的 ApplyResult：在线并回报 ok 才算成功。
    #[tokio::test]
    async fn manual_apply_waits_for_agent_ok_before_reporting_success() {
        let (app, state, cookie) = setup_with_apply(20, 800).await;
        let server_id = create_server(&app, &cookie).await;
        let mut subscription = state.hub.subscribe(&server_id);
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap()
            else {
                panic!("expected desired state");
            };
            reply_apply(
                &responder_state,
                &responder_server,
                desired.version,
                true,
                None,
            )
            .await;
        });

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], true, "Agent 回报 ok 才能成功：{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        assert_eq!(body["apply_status"], "ok", "{body}");
        assert!(body["apply_error"].is_null(), "{body}");
        assert!(body["delivered"].as_u64().unwrap() >= 1, "{body}");
        assert_eq!(
            body["apply_targets"][0]["server_id"],
            server_id.as_str(),
            "{body}"
        );
        assert_eq!(
            body["apply_targets"][0]["config_version"], body["config_version"],
            "{body}"
        );
        responder.await.unwrap();
    }

    /// Agent 离线时手动应用返回 pending + delivered=0，绝不提前说已下发成功。
    #[tokio::test]
    async fn manual_apply_offline_is_pending_not_success() {
        let (app, _state, cookie) = setup_with_apply(20, 200).await;
        let server_id = create_server(&app, &cookie).await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_pending"], true, "{body}");
        assert!(body["apply_status"].is_null(), "{body}");
        assert!(body["apply_error"].is_null(), "{body}");
        assert_eq!(
            body["delivered"], 0,
            "离线 Agent 必须显式 delivered=0：{body}"
        );
        assert_eq!(body["config_version"], 1, "{body}");
        assert_eq!(
            body["apply_targets"][0]["server_id"],
            server_id.as_str(),
            "{body}"
        );
    }

    /// Agent 回报失败时手动应用响应带出原始 apply_error（200 + applied=false）。
    #[tokio::test]
    async fn manual_apply_reports_agent_failure_with_error() {
        let (app, state, cookie) = setup_with_apply(20, 800).await;
        let server_id = create_server(&app, &cookie).await;
        let mut subscription = state.hub.subscribe(&server_id);
        const RAW: &str = "xray 启动失败：listen tcp 0.0.0.0:443: bind: address already in use";
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap()
            else {
                panic!("expected desired state");
            };
            reply_apply(
                &responder_state,
                &responder_server,
                desired.version,
                false,
                Some(RAW),
            )
            .await;
        });

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        assert_eq!(body["apply_status"], "failed", "{body}");
        assert_eq!(body["apply_error"], RAW, "{body}");
        assert_eq!(body["apply_targets"][0]["apply_error"], RAW, "{body}");
        responder.await.unwrap();
    }
}
