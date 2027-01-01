//! 链模板：管理员 CRUD + 用户可见模板列表。
//!
//! 模板只定义「链的形态」，不参与任何下发；用户建链时（`/api/v1/me/chains`）
//! 才把模板展开成真实的 groups 并分配端口。因此模板的写操作**不需要**触发
//! apply、也不会改动任何已有链。
//!
//! 校验口径与管理员手工建链一致：`engine / security / transport / protocol`
//! 复用 `pierwave_domain` 的同一组校验函数，组数 / 成员数 / 策略 / 重复服务器
//! 复用 `chains` 的规则；模板只额外拒绝 `transport = tls`（模板不携带证书）。

use std::collections::{BTreeSet, HashMap};

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::chain_templates::{self, TemplateConfig};
use pierwave_domain::chains;
use pierwave_domain::models::{ChainTemplate, ChainTemplateGroup};
use pierwave_domain::repo;
use pierwave_domain::{engine, hop_transport, protocol, tunnel_security};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

fn default_enabled() -> bool {
    true
}

/// 模板组的请求形态。`seq` 缺省按数组顺序编号（`normalize_groups` 会重排并
/// 重新编号），`strategy` 缺省是 `round_robin`。
#[derive(Deserialize)]
pub struct ChainTemplateGroupInput {
    #[serde(default)]
    pub seq: i64,
    #[serde(default)]
    pub strategy: Option<String>,
    #[serde(default)]
    pub server_ids: Vec<String>,
}

fn to_domain_groups(inputs: Vec<ChainTemplateGroupInput>) -> Vec<ChainTemplateGroup> {
    inputs
        .into_iter()
        .map(|input| ChainTemplateGroup {
            seq: input.seq,
            strategy: input.strategy.unwrap_or_default(),
            server_ids: input.server_ids,
        })
        .collect()
}

/// 所有引用到的服务器必须真实存在；模板是管理员配置，返回 400 而不是让
/// 用户建链时才发现某台机器已经删了。
async fn validate_server_ids_in(
    write: &mut repo::WriteTx,
    groups: &[ChainTemplateGroup],
) -> AppResult<()> {
    let server_ids: Vec<String> = groups
        .iter()
        .flat_map(|group| group.server_ids.iter().cloned())
        .collect();
    // 在同一把写锁内校验：与并发的服务器删除串行化，不能在校验之后、
    // 写入模板之前让服务器被删掉，留下悬空引用。
    let missing = repo::servers::missing_ids_in(write.conn(), &server_ids).await?;
    if !missing.is_empty() {
        return Err(AppError::coded(
            "chain_template.server_not_found",
            Some(json!({ "server_ids": missing })),
            format!("服务器不存在：{}", missing.join("、")),
        ));
    }
    Ok(())
}

/// nftables 模板的能力预检（W1-C-06）：与建链 / 下发共用同一套门禁。
///
/// * 多成员组策略必须能由内核原语实现（`round_robin` / `weighted` /
///   `ip_hashed`），且整链 Agent 协议版本 >= 29；
/// * 模板引用的每台服务器都必须明确上报 `nftables_available = true`，否则
///   保存后建链时才 400 `chain.nftables_unavailable`，用户会误以为模板可用。
///
/// realm 引擎保持既有口径（允许保存，运行期由 Agent 报「realm 未安装」），
/// 这里只拦 nftables。在写锁内读取服务器行，与并发删除 / 心跳更新串行化。
async fn validate_nftables_capabilities_in(
    write: &mut repo::WriteTx,
    engine_name: &str,
    groups: &[ChainTemplateGroup],
) -> AppResult<()> {
    if !engine::is_nftables(engine_name) {
        return Ok(());
    }
    let server_ids: Vec<String> = groups
        .iter()
        .flat_map(|group| group.server_ids.iter().cloned())
        .collect();
    let servers = repo::servers::list_by_ids_in(write.conn(), &server_ids).await?;
    let by_id: HashMap<&str, &pierwave_domain::models::Server> = servers
        .iter()
        .map(|server| (server.id.as_str(), server))
        .collect();
    let strategies: Vec<(chains::GroupStrategy, usize)> = groups
        .iter()
        .map(|group| {
            (
                chains::GroupStrategy::from_db(&group.strategy),
                group.server_ids.len(),
            )
        })
        .collect();
    let mut members: Vec<(&str, Option<i64>)> = Vec::new();
    let mut unavailable: Vec<&str> = Vec::new();
    for group in groups {
        for server_id in &group.server_ids {
            match by_id.get(server_id.as_str()) {
                Some(server) => {
                    members.push((server.name.as_str(), server.protocol_version));
                    if server.nftables_available != Some(true) {
                        unavailable.push(server.name.as_str());
                    }
                }
                None => {
                    // 更新时只改 engine、不替换 groups 的路径可能引用已删除服务器；
                    // 缺失即无能力，按 id 点名（不额外报 server_not_found，避免
                    // 连停用/改名都无法保存的旧问题）。
                    members.push((server_id.as_str(), None));
                    unavailable.push(server_id.as_str());
                }
            }
        }
    }
    chains::validate_nftables_multi_target(&strategies, &members)?;
    unavailable.sort_unstable();
    unavailable.dedup();
    if !unavailable.is_empty() {
        return Err(AppError::coded(
            "chain.nftables_unavailable",
            Some(json!({ "servers": unavailable })),
            format!(
                "以下服务器没有可用的 nftables（需要安装 nft 并以 root 运行）：{}",
                unavailable.join("、")
            ),
        ));
    }
    Ok(())
}

fn groups_json(groups: &[ChainTemplateGroup]) -> AppResult<String> {
    serde_json::to_string(groups).map_err(|error| AppError::Internal(error.into()))
}

/// 模板列表要展示的服务器快照：名称 + 是否在线。
#[derive(Debug, Clone)]
struct ServerLabel {
    name: String,
    online: bool,
}

/// `server_id -> (name, online)` 快照：模板列表一次读全部服务器，避免逐模板查库。
async fn server_labels(state: &AppState) -> AppResult<HashMap<String, ServerLabel>> {
    Ok(repo::servers::list(&state.db.pool)
        .await?
        .into_iter()
        .map(|server| {
            (
                server.id,
                ServerLabel {
                    name: server.name,
                    // 只有明确 `online` 才算在线；`offline` / 历史脏值 / 未连过
                    // 的服务器都如实报 false。
                    online: server.status == "online",
                },
            )
        })
        .collect())
}

/// 模板的对外形态：组里同时给 `server_ids` 与带名字的 `servers`，
/// 前端不必再查一遍服务器列表；被删除的服务器显示原 id（不会静默消失）。
fn template_json(template: &ChainTemplate, labels: &HashMap<String, ServerLabel>) -> Value {
    let groups = chain_templates::parse_groups(&template.groups_json).unwrap_or_default();
    json!({
        "id": &template.id,
        "name": &template.name,
        "engine": &template.engine,
        "security": &template.security,
        "transport": &template.transport,
        "protocol": &template.protocol,
        "enabled": template.enabled,
        "created_at": template.created_at,
        "groups": groups.iter().map(|group| json!({
            "seq": group.seq,
            "strategy": &group.strategy,
            "server_ids": &group.server_ids,
            "servers": group.server_ids.iter().map(|server_id| json!({
                "id": server_id,
                "name": labels
                    .get(server_id)
                    .map(|label| label.name.clone())
                    .unwrap_or_else(|| server_id.clone()),
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    })
}

/// 模板引用的**去重**服务器数，以及其中 `status = online` 的数量。
///
/// 去重按模板定义里的 id 跨组统计：正常写路径不允许同一服务器出现在两组，
/// 但历史 / 手工数据可能这样，计数不能重复。已删除或状态未知的服务器计入
/// 总数、不计入在线数。
fn online_server_counts(
    groups: &[ChainTemplateGroup],
    labels: &HashMap<String, ServerLabel>,
) -> (usize, usize) {
    let server_ids: BTreeSet<&str> = groups
        .iter()
        .flat_map(|group| group.server_ids.iter().map(String::as_str))
        .map(str::trim)
        .filter(|server_id| !server_id.is_empty())
        .collect();
    let online = server_ids
        .iter()
        .filter(|server_id| labels.get(**server_id).is_some_and(|label| label.online))
        .count();
    (online, server_ids.len())
}

fn template_server_counts(
    template: &ChainTemplate,
    labels: &HashMap<String, ServerLabel>,
) -> (usize, usize) {
    // 正常数据走与响应同一条解析路径；历史 / 手工数据可能违反「跨组不重复」
    // 等规则而被 `parse_groups` 拒绝，此时退回宽松反序列化，计数仍按引用去重。
    let groups = chain_templates::parse_groups(&template.groups_json)
        .or_else(|_| serde_json::from_str::<Vec<ChainTemplateGroup>>(&template.groups_json))
        .unwrap_or_default();
    online_server_counts(&groups, labels)
}

fn load_error() -> AppError {
    AppError::not_found("chain_template.not_found", None, "链模板不存在")
}

// ---------------------------------------------------------------------------
// 管理员：`/api/v1/chain-templates`
// ---------------------------------------------------------------------------

pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let templates = repo::chain_templates::list(&state.db.pool).await?;
    let labels = server_labels(&state).await?;
    let items: Vec<Value> = templates
        .iter()
        .map(|template| template_json(template, &labels))
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateChainTemplate {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub security: Option<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub groups: Vec<ChainTemplateGroupInput>,
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateChainTemplate>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let name = chain_templates::normalize_name(&req.name)?;
    let groups = chain_templates::normalize_groups(to_domain_groups(req.groups))?;
    let config = chain_templates::validate_config(
        req.engine.as_deref().unwrap_or(engine::DEFAULT),
        req.security.as_deref().unwrap_or(tunnel_security::DEFAULT),
        req.transport.as_deref().unwrap_or(hop_transport::DEFAULT),
        req.protocol.as_deref().unwrap_or(protocol::DEFAULT),
        &groups,
    )?;
    // 服务器存在性校验 + 模板写入在同一个写事务里：并发删除服务器与创建
    // 模板串行化，要么删除看到模板并返回冲突，要么创建看到服务器已不存在。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    validate_server_ids_in(&mut write, &groups).await?;
    validate_nftables_capabilities_in(&mut write, &config.engine, &groups).await?;
    let template = repo::chain_templates::create_in(
        write.conn(),
        repo::chain_templates::NewChainTemplate {
            name,
            engine: config.engine.clone(),
            security: config.security.clone(),
            transport: config.transport.clone(),
            protocol: config.protocol.clone(),
            groups_json: groups_json(&groups)?,
            enabled: req.enabled,
        },
    )
    .await?;
    write.commit().await?;

    crate::audit::record(
        &state,
        &user.0,
        "chain_template.create",
        &template.id,
        json!({
            "name": &template.name,
            "engine": &template.engine,
            "security": &template.security,
            "transport": &template.transport,
            "protocol": &template.protocol,
            "enabled": template.enabled,
            "groups": groups.iter().map(|group| json!({
                "seq": group.seq,
                "strategy": &group.strategy,
                "server_ids": &group.server_ids,
            })).collect::<Vec<_>>(),
        }),
    )
    .await;

    let labels = server_labels(&state).await?;
    Ok(Json(
        json!({ "template": template_json(&template, &labels) }),
    ))
}

#[derive(Deserialize)]
pub struct PatchChainTemplate {
    pub name: Option<String>,
    pub engine: Option<String>,
    pub security: Option<String>,
    pub transport: Option<String>,
    pub protocol: Option<String>,
    pub enabled: Option<bool>,
    /// `None` = 不改组；`Some` = 整体替换。
    pub groups: Option<Vec<ChainTemplateGroupInput>>,
}

pub async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchChainTemplate>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let engine_changed = req.engine.is_some();

    if req.name.is_none()
        && req.engine.is_none()
        && req.security.is_none()
        && req.transport.is_none()
        && req.protocol.is_none()
        && req.enabled.is_none()
        && req.groups.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 name / engine / security / transport / protocol / enabled / groups 之一",
        ));
    }

    let existing = repo::chain_templates::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(load_error)?;

    let name = match req.name.as_deref() {
        Some(raw) => Some(chain_templates::normalize_name(raw)?),
        None => None,
    };
    // 组替换时才校验服务器存在：避免「某台服务器被删 → 模板连停用都改不了」。
    let groups = match req.groups {
        Some(inputs) => {
            let groups = chain_templates::normalize_groups(to_domain_groups(inputs))?;
            Some(groups)
        }
        None => None,
    };
    let effective_groups = match &groups {
        Some(groups) => groups.clone(),
        None => chain_templates::parse_groups(&existing.groups_json)?,
    };

    let final_engine = req.engine.as_deref().unwrap_or(&existing.engine);
    let final_security = req.security.as_deref().unwrap_or(&existing.security);
    let final_transport = req.transport.as_deref().unwrap_or(&existing.transport);
    let final_protocol = req.protocol.as_deref().unwrap_or(&existing.protocol);
    let TemplateConfig {
        engine,
        security,
        transport,
        protocol,
    } = chain_templates::validate_config(
        final_engine,
        final_security,
        final_transport,
        final_protocol,
        &effective_groups,
    )?;

    // 服务器存在性校验（仅替换组时）与模板更新在同一个写事务里：与并发删除
    // 服务器串行化，避免写入指向已删除服务器的 `groups_json`。
    let _write_slot = state.acquire_write_tx().await?;
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    if let Some(groups) = &groups {
        validate_server_ids_in(&mut write, groups).await?;
    }
    // 仅改名 / 启停不应被历史模板引用的服务器能力卡住（用户需要能先停用）；
    // 替换组或改引擎才重新做 nftables 能力预检。
    if groups.is_some() || engine_changed {
        validate_nftables_capabilities_in(&mut write, &engine, &effective_groups).await?;
    }
    let updated = repo::chain_templates::update_in(
        write.conn(),
        &id,
        repo::chain_templates::UpdateChainTemplate {
            name,
            engine: Some(engine),
            security: Some(security),
            transport: Some(transport),
            protocol: Some(protocol),
            groups_json: groups.as_deref().map(groups_json).transpose()?,
            enabled: req.enabled,
        },
    )
    .await?
    .ok_or_else(load_error)?;
    write.commit().await?;

    crate::audit::record(
        &state,
        &user.0,
        "chain_template.update",
        &updated.id,
        json!({
            "name": &updated.name,
            "changes": crate::audit::diff(vec![
                ("name", json!(&existing.name), json!(&updated.name)),
                ("engine", json!(&existing.engine), json!(&updated.engine)),
                ("security", json!(&existing.security), json!(&updated.security)),
                ("transport", json!(&existing.transport), json!(&updated.transport)),
                ("protocol", json!(&existing.protocol), json!(&updated.protocol)),
                ("enabled", json!(existing.enabled), json!(updated.enabled)),
                (
                    "groups",
                    json!(chain_templates::parse_groups(&existing.groups_json).unwrap_or_default()),
                    json!(chain_templates::parse_groups(&updated.groups_json).unwrap_or_default()),
                ),
            ]),
        }),
    )
    .await;

    let labels = server_labels(&state).await?;
    Ok(Json(
        json!({ "template": template_json(&updated, &labels) }),
    ))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let existing = repo::chain_templates::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(load_error)?;
    if !repo::chain_templates::delete(&state.db.pool, &id).await? {
        return Err(load_error());
    }

    crate::audit::record(
        &state,
        &user.0,
        "chain_template.delete",
        &id,
        json!({
            "name": &existing.name,
            "engine": &existing.engine,
            "security": &existing.security,
            "transport": &existing.transport,
            "protocol": &existing.protocol,
            "groups": chain_templates::parse_groups(&existing.groups_json).unwrap_or_default(),
        }),
    )
    .await;

    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// 用户：`/api/v1/me/chain-templates`
// ---------------------------------------------------------------------------

/// 当前用户可见的模板（启用中 + 生效套餐白名单），带服务器名与配额快照。
///
/// 配额为 0 时 items 为空：`chain_limit = 0` 的套餐不会顺带放行模板，
/// 与自助转发的白名单语义一致。
pub async fn me_list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    let now = repo::now();
    let allowance = repo::chain_templates::chain_allowance(&state.db.pool, &user.0.id, now).await?;
    let used = repo::chains::count_by_owner(&state.db.pool, &user.0.id).await?;

    let templates = if allowance.limit > 0 {
        repo::chain_templates::list_enabled_by_ids(&state.db.pool, &allowance.template_ids).await?
    } else {
        Vec::new()
    };
    let labels = server_labels(&state).await?;
    let items: Vec<Value> = templates
        .iter()
        .map(|template| {
            let mut item = template_json(template, &labels);
            let (online, total) = template_server_counts(template, &labels);
            item["online_servers"] = json!(online);
            item["total_servers"] = json!(total);
            item
        })
        .collect();

    Ok(Json(json!({
        "items": items,
        "quota": { "limit": allowance.limit, "used": used },
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::models::ChainTemplateGroup;
    use pierwave_domain::port_policy::PortPolicy;
    use pierwave_domain::Db;

    struct Fixture {
        app: Router,
        state: AppState,
        admin_cookie: String,
        admin_id: String,
        /// 入口服务器。
        a: String,
        /// 中转/出口服务器。
        b: String,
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
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        Fixture {
            app,
            state,
            admin_cookie: format!("{}={token}", crate::auth::SESSION_COOKIE),
            admin_id: admin.id,
            a: a.id,
            b: b.id,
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

    fn make_groups(groups: &[&[&str]]) -> Vec<ChainTemplateGroup> {
        groups
            .iter()
            .enumerate()
            .map(|(seq, server_ids)| ChainTemplateGroup {
                seq: seq as i64,
                strategy: "round_robin".into(),
                server_ids: server_ids.iter().map(|id| (*id).to_string()).collect(),
            })
            .collect()
    }

    async fn set_server_capabilities(
        state: &AppState,
        server_id: &str,
        nftables_available: Option<bool>,
        protocol_version: Option<i64>,
    ) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "0.21.0",
            &repo::servers::HealthSnapshot {
                nftables_available,
                protocol_version,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    /// 直接走仓储建模板：跑的是写路径校验之后的落库形态，避免每个用例都
    /// 先拼一遍 admin HTTP 请求。
    async fn create_template(
        state: &AppState,
        name: &str,
        engine: &str,
        security: &str,
        protocol: &str,
        groups: &[&[&str]],
    ) -> String {
        let groups =
            pierwave_domain::chain_templates::normalize_groups(make_groups(groups)).unwrap();
        repo::chain_templates::create(
            &state.db.pool,
            repo::chain_templates::NewChainTemplate {
                name: name.into(),
                engine: engine.into(),
                security: security.into(),
                transport: "none".into(),
                protocol: protocol.into(),
                groups_json: serde_json::to_string(&groups).unwrap(),
                enabled: true,
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn bind_package(
        state: &AppState,
        name: &str,
        chain_limit: i64,
        template_ids: &[String],
        user_id: &str,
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

    fn chain_body(template_id: &str, host: &str, port: i64) -> Value {
        json!({
            "template_id": template_id,
            "target_host": host,
            "target_port": port,
        })
    }

    async fn audit_actions(state: &AppState) -> Vec<String> {
        repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect()
    }

    /// 模板 CRUD 的校验：非法引擎 / 安全模式 / 加密模式 / 服务器。
    /// W1-C-06：nftables 模板保存时必须预检服务器能力（与建链同一门禁），
    /// 不能等用户建链时才 400；仅改名 / 启停不应被历史能力卡住。
    #[tokio::test]
    async fn nftables_template_requires_capable_servers_and_agent_protocol() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let uri = "/api/v1/chain-templates";
        let groups = json!([
            {"strategy": "round_robin", "server_ids": [&a]},
            {"strategy": "failover", "server_ids": [&b]},
        ]);
        let nft_body = |name: &str| {
            json!({
                "name": name,
                "engine": "nftables",
                "security": "tls",
                "protocol": "tcp",
                "groups": groups.clone(),
            })
        };

        // 两台都没有上报 nftables_available：保存即拒绝，点名服务器，不落库。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(nft_body("nft 模板")),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.nftables_unavailable");
        assert_eq!(body["params"]["servers"], json!(["hk-a", "jp-b"]));
        assert!(
            repo::chain_templates::list(&state.db.pool)
                .await
                .unwrap()
                .is_empty(),
            "能力不满足的 nftables 模板不能落库"
        );

        // 两台都上报 nftables 可用 + 新协议：保存成功。
        set_server_capabilities(&state, &a, Some(true), Some(39)).await;
        set_server_capabilities(&state, &b, Some(true), Some(39)).await;
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(nft_body("nft 模板")),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let template_id = body["template"]["id"].as_str().unwrap().to_string();

        // 换组时能力变差：更新被拒，原模板保持不变。
        set_server_capabilities(&state, &b, None, Some(39)).await;
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("{uri}/{template_id}"),
            Some(json!({"groups": groups.clone()})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.nftables_unavailable");
        assert_eq!(body["params"]["servers"], json!(["jp-b"]));

        // 仅停用 / 改名不触发能力预检：历史模板仍可先停用。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("{uri}/{template_id}"),
            Some(json!({"enabled": false, "name": "nft 模板（停用）"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["template"]["enabled"], false);

        // 改引擎为 nftables：同样在保存时拒绝。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "native 模板",
                "engine": "native",
                "groups": groups.clone(),
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let native_id = body["template"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("{uri}/{native_id}"),
            Some(json!({"engine": "nftables"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.nftables_unavailable");
        assert_eq!(body["params"]["servers"], json!(["jp-b"]));
    }

    /// nftables 多成员组（需要内核选路）在模板保存时同样要求整链 Agent >= 29。
    #[tokio::test]
    async fn nftables_multi_target_template_requires_protocol_29() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let (c, _) = repo::servers::create(&state.db.pool, "sg-c", "10.0.0.3", "external")
            .await
            .unwrap();
        let c = c.id;
        set_server_capabilities(&state, &a, Some(true), Some(28)).await;
        set_server_capabilities(&state, &b, Some(true), Some(39)).await;
        set_server_capabilities(&state, &c, Some(true), Some(39)).await;
        let body = json!({
            "name": "nft 多目标",
            "engine": "nftables",
            "protocol": "tcp",
            "groups": [
                {"strategy": "round_robin", "server_ids": [&a]},
                {"strategy": "round_robin", "server_ids": [&b, &c]},
            ],
        });
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chain-templates",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(
            body["code"],
            "chain.nftables_multi_target_requires_agent_upgrade"
        );
        assert_eq!(body["params"]["servers"], json!(["hk-a"]));

        set_server_capabilities(&state, &a, Some(true), Some(29)).await;
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chain-templates",
            Some(json!({
                "name": "nft 多目标",
                "engine": "nftables",
                "protocol": "tcp",
                "groups": [
                    {"strategy": "round_robin", "server_ids": [&a]},
                    {"strategy": "round_robin", "server_ids": [&b, &c]},
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
    }

    #[tokio::test]
    async fn admin_template_crud_rejects_invalid_combinations() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let uri = "/api/v1/chain-templates";
        let valid_groups = json!([
            {"server_ids": [&a]},
            {"server_ids": [&b]},
        ]);

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "坏引擎",
                "engine": "wireguard",
                "groups": valid_groups.clone(),
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.engine_invalid");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "坏安全模式",
                "engine": "tunnel",
                "security": "wireguard",
                "groups": valid_groups.clone(),
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.tunnel_security_invalid");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "模板不支持 TLS",
                "engine": "realm",
                "transport": "tls",
                "groups": valid_groups.clone(),
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain_template.transport_unsupported");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "服务器不存在",
                "groups": [{"server_ids": ["missing-server"]}],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain_template.server_not_found");

        // 合法模板：realm + 明文 + 两跳。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "港日",
                "engine": "realm",
                "security": "tls",
                "transport": "none",
                "protocol": "tcp",
                "groups": [
                    {"server_ids": [&a]},
                    {"server_ids": [&b], "strategy": "failover"},
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let id = body["template"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["template"]["engine"], "realm");
        assert_eq!(body["template"]["groups"][1]["seq"], 1);
        assert_eq!(body["template"]["groups"][0]["servers"][0]["name"], "hk-a");
        assert_eq!(body["template"]["groups"][1]["strategy"], "failover");
        assert_eq!(body["template"]["enabled"], true);

        // 列表。
        let (status, body) = request(&app, Some(&admin_cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);

        // 组合校验在 PATCH 上同样生效：native 不允许 noise。
        let item_uri = format!("{uri}/{id}");
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &item_uri,
            Some(json!({"security": "noise"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain_template.security_requires_tunnel");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &item_uri,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "request.no_update_fields");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &item_uri,
            Some(json!({"enabled": false, "name": "港日-停用"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["template"]["enabled"], false);
        assert_eq!(body["template"]["name"], "港日-停用");

        // 普通用户不能管理模板。
        let (_user_id, user_cookie) = make_user(&state, "alice").await;
        let (status, body) = request(&app, Some(&user_cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "unexpected: {body}");
        let (status, _) = request(&app, Some(&user_cookie), Method::DELETE, &item_uri, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // 删除。
        let (status, body) =
            request(&app, Some(&admin_cookie), Method::DELETE, &item_uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["ok"], true);
        let (status, body) = request(&app, Some(&admin_cookie), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());

        let actions = audit_actions(&state).await;
        for action in [
            "chain_template.create",
            "chain_template.update",
            "chain_template.delete",
        ] {
            assert!(actions.iter().any(|a| a == action), "actions={actions:?}");
        }
    }

    /// 套餐 API 接受/返回 `chain_limit` 与 `chain_template_ids`，且拒绝非法值。
    #[tokio::test]
    async fn package_api_roundtrips_chain_limit_and_templates() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let template_id =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "带链套餐",
                "chain_limit": -1,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.chain_limit_invalid");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "带链套餐",
                "chain_limit": 2,
                "chain_template_ids": ["missing-template"],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.chain_template_not_found");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "带链套餐",
                "chain_limit": 2,
                "chain_template_ids": [&template_id],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["package"]["chain_limit"], 2);
        assert_eq!(body["package"]["chain_template_ids"], json!([&template_id]));

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"chain_limit": 0, "chain_template_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["chain_limit"], 0);
        assert_eq!(body["package"]["chain_template_ids"], json!([]));
    }

    /// 配额：limit = 1 第一条成功、第二条 400；模板不在套餐内 → 403。
    #[tokio::test]
    async fn user_chain_quota_and_template_whitelist() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let other_template =
            create_template(&state, "港日-备用", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        // 用户可见模板只包含套餐白名单里的那一张。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["id"], template.as_str());
        assert_eq!(body["items"][0]["groups"][0]["servers"][0]["name"], "hk-a");
        assert_eq!(body["quota"], json!({"limit": 1, "used": 0}));

        // 第一条成功。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain = &body["chain"];
        let chain_id = chain["id"].as_str().unwrap().to_string();
        assert_eq!(chain["template_id"], template.as_str());
        assert_eq!(chain["template_name"], "港日");
        assert_eq!(chain["target_host"], "10.9.9.9");
        assert_eq!(chain["target_port"], 443);
        assert_eq!(chain["engine"], "native");
        assert_eq!(chain["entry_server_id"], a.as_str());
        assert_eq!(chain["entry_address"], "10.0.0.1:20000");
        assert_eq!(chain["groups"].as_array().unwrap().len(), 2);
        assert_eq!(chain["groups"][0]["servers"][0]["listen_port"], 20000);
        // 中间跳在另一台服务器上，同样从自动池分配。
        assert_eq!(chain["groups"][1]["servers"][0]["listen_port"], 20000);
        assert_eq!(body["quota"], json!({"limit": 1, "used": 1}));

        // 列表 + 配额。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["id"], chain_id.as_str());
        assert_eq!(body["quota"], json!({"limit": 1, "used": 1}));

        // 第二条：配额已满 → 400。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.10", 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_quota_exceeded");
        assert_eq!(body["params"], json!({"limit": 1, "used": 1}));

        // 模板不在套餐内 → 403（配额已满也先报 403，原因不混）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&other_template, "10.9.9.10", 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_template_not_allowed");
        assert_eq!(body["params"]["template_id"], other_template);
        assert_eq!(
            body["params"]["template_name"], other_template,
            "未授权分支也必须提供前端模板需要的 template_name（回落为请求 id，避免枚举）"
        );

        // 审计只含链事实，不含用户名/邮箱。
        let entries = repo::audit::list(&state.db.pool, 50).await.unwrap();
        let create = entries
            .iter()
            .find(|entry| entry.action == "user_chain.create")
            .expect("缺少 user_chain.create 审计");
        assert_eq!(create.target.as_deref(), Some(chain_id.as_str()));
        let detail = create.detail.as_ref().unwrap().to_string();
        assert!(!detail.contains("alice"), "detail={detail}");
        assert!(detail.contains(&template), "detail={detail}");
    }

    /// 成员自助建链 / 改目标地址同样做 SSRF 防护；管理员建链不受影响。
    #[tokio::test]
    async fn user_chain_targets_reject_ssrf_but_admin_is_exempt() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "链套餐",
            5,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        for host in ["127.0.0.1", "::1", "[::1]", "169.254.169.254", "localhost"] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/chains",
                Some(chain_body(&template, host, 443)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(
                body["code"], "forward.target_host_forbidden",
                "host={host} body={body}"
            );
        }

        // 合法目标可以创建；更新目标时同样拦截。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        for host in ["::1", "localhost", "0.0.0.0"] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::PATCH,
                &format!("/api/v1/me/chains/{chain_id}"),
                Some(json!({"target_host": host})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={body}");
            assert_eq!(body["code"], "forward.target_host_forbidden");
        }
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let saved = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == chain_id.as_str())
            .expect("链必须仍在列表里");
        assert_eq!(saved["target_host"], "10.9.9.9", "被拒绝的更新不能落库");

        // 管理员建链仍可指向本机（运维需要把本地服务挂出来）。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "管理员本机",
                "target_host": "127.0.0.1",
                "target_port": 443,
                "hops": [{"server_id": &a, "listen_port": 19123}],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "administrator: {body}");
        assert_eq!(body["chain"]["target_host"], "127.0.0.1");
    }

    /// 成员 1 跳链把目标改成入口服务器自己的公网 IP / 内网 IP / 解析到自身的
    /// 域名，且目标端口等于入口监听端口时，必须被 `forward.self_loop` 拦住
    /// （建链与改目标两条入口都要经过）；合法外网目标仍能通过。
    #[tokio::test]
    async fn user_chain_self_loop_rejects_member_real_addresses_on_create_and_update() {
        let Fixture { app, state, a, .. } = setup().await;
        repo::servers::update(&state.db.pool, &a, None, Some("203.0.113.40"), None, None)
            .await
            .unwrap();
        repo::servers::set_internal_address(&state.db.pool, &a, Some("10.9.0.40"))
            .await
            .unwrap();
        state.target_guard.set_lookup(|host, _port| {
            let address = match host.as_str() {
                "user-self.example" => "203.0.113.40",
                _ => "93.184.216.34",
            };
            Box::pin(async move { Ok(vec![address.parse().unwrap()]) })
        });
        let template = create_template(&state, "单跳", "native", "tls", "tcp", &[&[&a]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单跳链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        // 建链入口：显式入口端口 = 目标端口，目标指向自身地址 → 400 self_loop。
        for (host, entry_port) in [
            ("203.0.113.40", 20_000),
            ("10.9.0.40", 20_001),
            ("user-self.example", 20_002),
        ] {
            let mut body = chain_body(&template, host, entry_port);
            body["entry_port"] = json!(entry_port);
            let (status, value) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/chains",
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={value}");
            assert_eq!(
                value["code"], "forward.self_loop",
                "host={host} body={value}"
            );
        }

        // 合法外网目标建链成功（入口自动分配 20000）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "93.184.216.34", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        let entry_port = body["chain"]["groups"][0]["servers"][0]["listen_port"]
            .as_i64()
            .unwrap();

        // 改目标入口：公网 / 内网 / 域名解析到自身 + 入口同端口全部拒绝。
        for host in ["203.0.113.40", "10.9.0.40", "user-self.example"] {
            let (status, value) = request(
                &app,
                Some(&alice_cookie),
                Method::PATCH,
                &format!("/api/v1/me/chains/{chain_id}"),
                Some(json!({ "target_host": host, "target_port": entry_port })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "host={host} body={value}");
            assert_eq!(
                value["code"], "forward.self_loop",
                "host={host} body={value}"
            );
        }
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let saved = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|chain| chain["id"] == chain_id.as_str())
            .expect("链必须仍在列表里");
        assert_eq!(
            saved["target_host"], "93.184.216.34",
            "被拒绝的更新不能改写目标"
        );
        assert_eq!(saved["target_port"], 443);

        // 合法外网目标（即使与入口同端口）仍可保存。
        let (status, value) = request(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            &format!("/api/v1/me/chains/{chain_id}"),
            Some(json!({ "target_host": "93.184.216.35", "target_port": entry_port })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "合法目标必须通过：{value}");
    }

    /// 归属：别人的链看不到、删不掉；管理员列表能看到并标注来源。
    #[tokio::test]
    async fn user_chains_are_scoped_to_the_owner_and_admin_lists_them_as_user_chains() {
        let Fixture {
            app,
            state,
            admin_cookie,
            admin_id: _admin_id,
            a,
            b,
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let (_bob_id, bob_cookie) = make_user(&state, "bob").await;
        let package_id = bind_package(
            &state,
            "双链套餐",
            2,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;
        // bob 用同一个套餐实例口径：另建实例，但共享套餐模板。
        let package = repo::packages::find_by_id(&state.db.pool, &package_id)
            .await
            .unwrap()
            .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            &_bob_id,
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

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();

        // 管理员列表仍能看到这条链，但明确标注 source=user / owner / template。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], chain_id.as_str());
        assert_eq!(items[0]["source"], "user");
        assert_eq!(items[0]["owner_user_id"], alice_id.as_str());
        assert_eq!(items[0]["template_id"], template.as_str());

        // bob 看不到、删不掉 alice 的链。
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert!(body["items"].as_array().unwrap().is_empty());

        let delete_uri = format!("/api/v1/me/chains/{chain_id}");
        let (status, body) =
            request(&app, Some(&bob_cookie), Method::DELETE, &delete_uri, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_not_found");

        // alice 自己删成功。
        let (status, body) =
            request(&app, Some(&alice_cookie), Method::DELETE, &delete_uri, None).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());

        let entries = repo::audit::list(&state.db.pool, 50).await.unwrap();
        for action in ["user_chain.create", "user_chain.delete"] {
            assert!(
                entries.iter().any(|entry| entry.action == action),
                "缺少审计 {action}"
            );
        }
    }

    /// 入口端口自动分配且遵守服务器端口策略：区间只剩一个端口时用尽即 400。
    #[tokio::test]
    async fn user_chain_entry_port_follows_the_server_port_policy() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let policy = PortPolicy::validated(Some(21000), Some(21000), &[]).unwrap();
        repo::servers::set_port_policy(
            &state.db.pool,
            &a,
            Some(21000),
            Some(21000),
            &policy.allow_json(),
        )
        .await
        .unwrap();

        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "双链套餐",
            2,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["chain"]["entry_address"], "10.0.0.1:21000",
            "入口端口必须在服务器的允许集合里，而不是固定 20000 池"
        );

        // 唯一的允许端口已被占用：第二条 400，且不消耗配额之外的任何东西。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.10", 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_allowed_exhausted");
    }

    /// 用户模板的 `online_servers` / `total_servers`：总数来自模板引用的服务器，
    /// 只把 `status = online` 计入在线数；未知状态不算在线，模板可见性不变。
    #[tokio::test]
    async fn user_chain_templates_report_online_and_total_server_counts() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let (c, _) = repo::servers::create(&state.db.pool, "sg-c", "10.0.0.3", "external")
            .await
            .unwrap();

        // 正常写路径不允许同一服务器跨组，所以接口用例用三台唯一服务器；
        // 「跨组重复只算一次」由下面的纯计数单测覆盖（历史数据形态）。
        let template = create_template(
            &state,
            "港日新",
            "native",
            "tls",
            "tcp",
            &[&[&a, &b], &[&c.id]],
        )
        .await;

        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        // 全新服务器默认 offline：在线 0 / 总数 3。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["online_servers"], 0, "{body}");
        assert_eq!(
            body["items"][0]["total_servers"], 3,
            "三台服务器都要计入总数：{body}"
        );
        // 既有字段回归：组、服务器名与配额仍然存在。
        assert_eq!(body["items"][0]["groups"][0]["servers"][0]["name"], "hk-a");
        assert_eq!(body["quota"], json!({"limit": 1, "used": 0}));

        // 两台在线：2 / 3。
        repo::servers::mark_online(&state.db.pool, &a)
            .await
            .unwrap();
        repo::servers::mark_online(&state.db.pool, &b)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"][0]["online_servers"], 2, "{body}");
        assert_eq!(body["items"][0]["total_servers"], 3, "{body}");

        // a 掉线：1 / 3（b 仍在线）。
        repo::servers::mark_offline(&state.db.pool, &a)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"][0]["online_servers"], 1, "{body}");

        // 未知状态（abnormal）不是在线：a 变成 abnormal 后仍然只有 b 算在线。
        sqlx::query("UPDATE servers SET status = 'abnormal' WHERE id = ?")
            .bind(&a)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["items"][0]["online_servers"], 1,
            "未知状态不能算在线：{body}"
        );
        assert_eq!(body["items"][0]["total_servers"], 3, "{body}");

        // 全部离线：0 / 3。
        repo::servers::mark_offline(&state.db.pool, &a)
            .await
            .unwrap();
        repo::servers::mark_offline(&state.db.pool, &b)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["items"][0]["online_servers"], 0, "{body}");
        assert_eq!(body["items"][0]["total_servers"], 3, "{body}");
    }

    /// 历史 / 手工数据可能让同一台服务器出现在多个组：计数必须按 id 去重，
    /// 且在线数只统计 `ServerLabel.online == true` 的那一台。
    #[test]
    fn template_server_counts_dedupes_servers_across_groups() {
        let groups = vec![
            ChainTemplateGroup {
                seq: 0,
                strategy: "round_robin".into(),
                server_ids: vec!["srv-a".into(), "srv-b".into()],
            },
            ChainTemplateGroup {
                seq: 1,
                strategy: "failover".into(),
                // srv-a 与第 0 组重复：只应算一台。
                server_ids: vec!["srv-a".into(), "srv-c".into()],
            },
        ];
        let labels: HashMap<String, ServerLabel> = [
            (
                "srv-a",
                ServerLabel {
                    name: "香港".into(),
                    online: true,
                },
            ),
            (
                "srv-b",
                ServerLabel {
                    name: "日本".into(),
                    online: false,
                },
            ),
            (
                "srv-c",
                ServerLabel {
                    name: "新加坡".into(),
                    online: true,
                },
            ),
        ]
        .into_iter()
        .map(|(id, label)| (id.to_string(), label))
        .collect();

        assert_eq!(online_server_counts(&groups, &labels), (2, 3));
        // 被删除 / 未上报的服务器计入总数，但不计入在线数。
        assert_eq!(online_server_counts(&groups[..1], &HashMap::new()), (0, 2));
    }

    /// 历史模板若因跨组重复被严格解析拒绝，计数必须回退到宽松解析，
    /// 否则 `total_servers` 会变成 0，和文档约定不一致。
    #[test]
    fn template_server_counts_falls_back_to_raw_groups_for_legacy_rows() {
        let groups = vec![
            ChainTemplateGroup {
                seq: 0,
                strategy: "round_robin".into(),
                server_ids: vec!["srv-a".into(), "srv-b".into()],
            },
            ChainTemplateGroup {
                seq: 1,
                strategy: "failover".into(),
                server_ids: vec!["srv-a".into(), "srv-c".into()],
            },
        ];
        let template = ChainTemplate {
            id: "tpl-legacy".into(),
            name: "历史模板".into(),
            engine: "native".into(),
            security: "tls".into(),
            transport: "none".into(),
            protocol: "tcp".into(),
            groups_json: serde_json::to_string(&groups).unwrap(),
            enabled: true,
            created_at: 0,
        };

        assert_eq!(
            template_server_counts(&template, &HashMap::new()),
            (0, 3),
            "严格解析失败也必须按原始组去重计数"
        );
    }

    /// 模板停用后用户不可见、也不能再建链。
    #[tokio::test]
    async fn disabled_templates_disappear_from_the_user_list() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        repo::chain_templates::update(
            &state.db.pool,
            &template,
            repo::chain_templates::UpdateChainTemplate {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chain-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_template_not_allowed");
    }

    /// 未登录访问用户自助接口一律 401。
    #[tokio::test]
    async fn user_chain_endpoints_require_login() {
        let Fixture { app, .. } = setup().await;
        for (method, uri) in [
            (Method::GET, "/api/v1/me/chains".to_string()),
            (Method::POST, "/api/v1/me/chains".to_string()),
            (Method::GET, "/api/v1/me/chain-templates".to_string()),
            (
                Method::PATCH,
                "/api/v1/me/chains/00000000-0000-0000-0000-000000000000".to_string(),
            ),
            (
                Method::DELETE,
                "/api/v1/me/chains/00000000-0000-0000-0000-000000000000".to_string(),
            ),
        ] {
            let body = matches!(method, Method::POST | Method::PATCH).then(|| json!({}));
            let (status, _) = request(&app, None, method, &uri, body).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "uri={uri}");
        }
    }

    /// 下发到某台服务器的全部链转发（按 listen_port 找最直观）。
    async fn desired_forwards(
        state: &AppState,
        server_id: &str,
    ) -> Vec<pierwave_proto::DesiredForward> {
        let server = repo::servers::find_by_id(&state.db.pool, server_id)
            .await
            .unwrap();
        crate::routes::desired::render(state, &server, "https://panel.example.com")
            .await
            .unwrap()
            .forwards
    }

    async fn patch_chain(
        app: &Router,
        cookie: &str,
        chain_id: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        request(
            app,
            Some(cookie),
            Method::PATCH,
            &format!("/api/v1/me/chains/{chain_id}"),
            Some(body),
        )
        .await
    }

    /// 改目标：入口端口一个都不变，出口服务器的下发目标立刻变化；
    /// 编辑不吃配额；审计只记字段名，不落目标明文。
    #[tokio::test]
    async fn user_chain_target_edit_keeps_entry_port_and_reaches_desired_state() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");
        assert_eq!(
            body["chain"]["groups"][1]["servers"][0]["listen_port"],
            20000
        );

        // 改目标前：出口服务器 b 的下发目标是旧目标。
        let exit_before = desired_forwards(&state, &b).await;
        assert_eq!(exit_before.len(), 1);
        assert_eq!(exit_before[0].target_host, "10.9.9.9");
        assert_eq!(exit_before[0].target_port, 443);

        let (status, body) = patch_chain(
            &app,
            &alice_cookie,
            &chain_id,
            json!({ "target_host": "10.9.9.10", "target_port": 8443 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["target_host"], "10.9.9.10");
        assert_eq!(body["chain"]["target_port"], 8443);
        // 入口端口保持不变：现有客户端不能失联。
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");
        assert_eq!(
            body["chain"]["groups"][0]["servers"][0]["listen_port"],
            20000
        );
        assert_eq!(
            body["chain"]["groups"][1]["servers"][0]["listen_port"],
            20000
        );
        // 编辑不计入配额。
        assert_eq!(body["quota"], json!({ "limit": 1, "used": 1 }));

        // 出口服务器的下发目标立即变化；入口服务器仍指向中转 b。
        let exit_after = desired_forwards(&state, &b).await;
        assert_eq!(exit_after.len(), 1);
        assert_eq!(exit_after[0].target_host, "10.9.9.10");
        assert_eq!(exit_after[0].target_port, 8443);
        assert_eq!(exit_after[0].listen_port, 20000, "出口端口也不应变化");
        let entry_after = desired_forwards(&state, &a).await;
        assert_eq!(entry_after.len(), 1);
        assert_eq!(entry_after[0].target_host, "10.0.0.2");
        assert_eq!(entry_after[0].listen_port, 20000);

        // 配额仍是 1：编辑后再建一条照样 400。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.11", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_quota_exceeded");

        // 审计：只记字段名与启用状态，不落目标明文。
        let entries = repo::audit::list(&state.db.pool, 50).await.unwrap();
        let update = entries
            .iter()
            .find(|entry| entry.action == "user_chain.update")
            .expect("缺少 user_chain.update 审计");
        assert_eq!(update.target.as_deref(), Some(chain_id.as_str()));
        let detail = update.detail.as_ref().unwrap();
        assert_eq!(detail["fields"], json!(["target_host", "target_port"]));
        assert_eq!(detail["enabled"], true);
        let detail_text = detail.to_string();
        assert!(
            !detail_text.contains("10.9.9.10"),
            "审计不应记录目标明文: {detail_text}"
        );
        assert!(!detail_text.contains("alice"), "detail={detail_text}");
    }

    /// 停用：组与成员被删除，端口真正释放给下一条链；记录/配额保留。
    /// 启用：重新分配端口（这里是 20001），列表数据与下发保持一致。
    #[tokio::test]
    async fn user_chain_disable_releases_port_and_enable_reallocates() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "双链套餐",
            2,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let first_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");

        // 停用：入口地址消失（组已删除），记录还在，配额计数不变。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &first_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["enabled"], false);
        assert_eq!(body["chain"]["entry_address"], Value::Null);
        assert_eq!(body["chain"]["groups"], json!([]));
        assert_eq!(body["quota"], json!({ "limit": 2, "used": 1 }));
        assert!(
            desired_forwards(&state, &a).await.is_empty(),
            "停用后入口服务器不应再收到该链"
        );
        assert!(desired_forwards(&state, &b).await.is_empty());

        // 端口已释放：第二条链拿到同一个 20000。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.10", 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let second_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            body["chain"]["entry_address"], "10.0.0.1:20000",
            "停用链的端口必须可被另一条链复用"
        );
        assert_eq!(body["quota"], json!({ "limit": 2, "used": 2 }));

        // 停用期间仍可改目标；端口冲突检查跳过（组已释放）。
        let (status, body) = patch_chain(
            &app,
            &alice_cookie,
            &first_id,
            json!({ "target_host": "10.9.9.20", "target_port": 9443 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["target_host"], "10.9.9.20");

        // 启用：端口重新分配（20000 已被第二条占用 → 20001）。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &first_id, json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["enabled"], true);
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20001");
        assert_eq!(
            body["chain"]["groups"][0]["servers"][0]["listen_port"],
            20001
        );
        assert_eq!(
            body["chain"]["groups"][1]["servers"][0]["listen_port"],
            20001
        );

        // 列表数据与 PATCH 响应一致（UI 重取列表后端口不跳变）。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let items = body["items"].as_array().unwrap();
        let first = items
            .iter()
            .find(|item| item["id"] == first_id.as_str())
            .unwrap();
        let second = items
            .iter()
            .find(|item| item["id"] == second_id.as_str())
            .unwrap();
        assert_eq!(first["entry_address"], "10.0.0.1:20001");
        assert_eq!(first["target_host"], "10.9.9.20");
        assert_eq!(second["entry_address"], "10.0.0.1:20000");
        assert_eq!(body["quota"], json!({ "limit": 2, "used": 2 }));

        // 下发：两台服务器各两条链，端口互不重叠。
        let mut ports: Vec<i64> = desired_forwards(&state, &a)
            .await
            .iter()
            .map(|forward| forward.listen_port)
            .collect();
        ports.sort_unstable();
        assert_eq!(ports, vec![20000, 20001]);
        let exits = desired_forwards(&state, &b).await;
        assert_eq!(exits.len(), 2);
        assert!(exits
            .iter()
            .any(|forward| forward.target_host == "10.9.9.20"));
        assert!(exits
            .iter()
            .any(|forward| forward.target_host == "10.9.9.10"));

        // 两条审计都在：停用 + 启用都走 user_chain.update。
        let entries = repo::audit::list(&state.db.pool, 50).await.unwrap();
        let updates: Vec<_> = entries
            .iter()
            .filter(|entry| entry.action == "user_chain.update")
            .collect();
        assert!(
            updates.len() >= 3,
            "应有改目标 / 停用 / 启用三条审计，实际 {}",
            updates.len()
        );
        assert!(updates.iter().any(|entry| {
            entry.detail.as_ref().is_some_and(|detail| {
                detail["fields"] == json!(["enabled"]) && detail["enabled"] == false
            })
        }));
        assert!(updates.iter().any(|entry| {
            entry.detail.as_ref().is_some_and(|detail| {
                detail["fields"] == json!(["enabled"]) && detail["enabled"] == true
            })
        }));
    }

    /// 用户停用 → 管理员启用 → 用户停用 → 用户启用：任何一步都不能把拓扑写丢。
    ///
    /// 用户停用会删组并留下快照；管理员启用必须按快照重建，而不是把空组写回
    /// 一条 enabled 链。启用成功后快照要清空，避免下一次停用前被陈旧快照复活。
    #[tokio::test]
    async fn user_disable_admin_enable_then_user_disable_enable_keeps_topology() {
        let Fixture {
            app,
            state,
            a,
            b,
            admin_cookie,
            ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");
        assert_eq!(body["chain"]["groups"].as_array().unwrap().len(), 2);
        let ports_before: Vec<i64> = repo::chains::find_by_id(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap()
            .groups
            .iter()
            .flat_map(|group| group.members.iter().map(|member| member.listen_port))
            .collect();
        assert_eq!(ports_before, vec![20000, 20000]);
        let chain_uri = format!("/api/v1/chains/{chain_id}");

        async fn snapshot(state: &AppState, chain_id: &str) -> Option<String> {
            repo::chains::disabled_groups_json(&state.db.pool, chain_id)
                .await
                .unwrap()
        }

        // 1) 用户停用：组被删、快照落库、端口释放。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["groups"], json!([]));
        assert!(
            snapshot(&state, &chain_id).await.is_some(),
            "停用必须留下快照"
        );
        assert!(desired_forwards(&state, &a).await.is_empty());
        assert!(desired_forwards(&state, &b).await.is_empty());

        // 2) 管理员启用：按快照重建 2 组，端口重新分配且可用。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &chain_uri,
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["enabled"], true);
        assert_eq!(
            body["chain"]["groups"].as_array().unwrap().len(),
            2,
            "管理员启用必须按快照重建组：{body}"
        );
        assert_eq!(
            body["chain"]["groups"][0]["members"][0]["listen_port"],
            20000
        );
        let ports_after_admin_enable: Vec<i64> =
            repo::chains::find_by_id(&state.db.pool, &chain_id)
                .await
                .unwrap()
                .unwrap()
                .groups
                .iter()
                .flat_map(|group| group.members.iter().map(|member| member.listen_port))
                .collect();
        assert_eq!(
            ports_after_admin_enable, ports_before,
            "管理员启用必须保留停用前的端口"
        );
        assert!(
            snapshot(&state, &chain_id).await.is_none(),
            "启用后快照必须清空"
        );
        let entry = desired_forwards(&state, &a).await;
        assert_eq!(entry.len(), 1, "入口服务器必须收到重建后的跳");
        assert_eq!(entry[0].listen_port, 20000);
        assert_eq!(entry[0].target_host, "10.0.0.2");
        let exit = desired_forwards(&state, &b).await;
        assert_eq!(exit.len(), 1, "出口服务器必须收到重建后的跳");
        assert_eq!(exit[0].listen_port, 20000);
        assert_eq!(exit[0].target_host, "10.9.9.9");

        // 3) 用户再次停用：快照重新落库，仍然不能被空组覆盖。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["groups"], json!([]));
        assert!(snapshot(&state, &chain_id).await.is_some());

        // 4) 用户启用：按快照恢复完整拓扑，端口可用。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["enabled"], true);
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");
        assert_eq!(body["chain"]["groups"].as_array().unwrap().len(), 2);
        let ports_after_enable: Vec<i64> = repo::chains::find_by_id(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap()
            .groups
            .iter()
            .flat_map(|group| group.members.iter().map(|member| member.listen_port))
            .collect();
        assert_eq!(
            ports_after_enable, ports_before,
            "用户重新启用必须保留停用前的端口，不能重排"
        );
        assert!(snapshot(&state, &chain_id).await.is_none());
        let entry = desired_forwards(&state, &a).await;
        assert_eq!(entry.len(), 1);
        assert_eq!(entry[0].listen_port, 20000);
        assert_eq!(entry[0].target_host, "10.0.0.2");
        let exit = desired_forwards(&state, &b).await;
        assert_eq!(exit.len(), 1);
        assert_eq!(exit[0].listen_port, 20000);
        assert_eq!(exit[0].target_host, "10.9.9.9");
    }

    /// 停用分支绝不能用空组覆盖好快照：链处于「enabled 但组为空」的异常态时，
    /// 用户再点停用不能把上一次留下的拓扑快照写成 `{"groups":[]}`。
    #[tokio::test]
    async fn user_disable_never_overwrites_a_good_snapshot_with_an_empty_one() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();

        // 用户停用：留下含 2 组的快照。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let good = repo::chains::disabled_groups_json(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .expect("必须留下快照");
        assert_eq!(
            serde_json::from_str::<Value>(&good).unwrap()["groups"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // 模拟旧版本 bug / 手工改库留下的「enabled 但组为空」异常态。
        repo::chains::update(
            &state.db.pool,
            &chain_id,
            repo::chains::UpdateChain {
                enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 再停用：不能写入空快照。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            repo::chains::disabled_groups_json(&state.db.pool, &chain_id)
                .await
                .unwrap()
                .as_deref(),
            Some(good.as_str()),
            "空组停用必须保留原来的好快照"
        );

        // 用户启用：按好快照恢复 2 组拓扑。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["groups"].as_array().unwrap().len(), 2);
    }

    /// 管理员启用的链既没组也没快照：400 明确报错，绝不落一条 enabled 空链。
    #[tokio::test]
    async fn enabling_a_chain_without_groups_or_snapshot_is_rejected() {
        let Fixture {
            app,
            state,
            admin_cookie,
            ..
        } = setup().await;
        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "空链".into(),
                target_host: "10.9.9.9".into(),
                target_port: 443,
                enabled: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: Vec::new(),
            },
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{}", chain.chain.id),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.enabled_without_groups");
        let stored = repo::chains::find_by_id(&state.db.pool, &chain.chain.id)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !stored.chain.enabled,
            "失败必须回滚：链不能变成 enabled 空链"
        );
    }

    /// 管理员停用的链仍保留旧组：用户重新启用时不能把自己的旧端口算成占用，
    /// 否则窄端口策略（只允许一个端口）下会误报 port_allowed_exhausted。
    #[tokio::test]
    async fn user_chain_enable_reuses_its_own_port_under_a_narrow_policy() {
        let Fixture {
            app,
            state,
            a,
            b,
            admin_cookie,
            ..
        } = setup().await;
        let policy = PortPolicy::validated(Some(21_000), Some(21_000), &[]).unwrap();
        repo::servers::set_port_policy(
            &state.db.pool,
            &a,
            Some(21_000),
            Some(21_000),
            &policy.allow_json(),
        )
        .await
        .unwrap();

        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:21000");

        // 管理员停用：管理员路径保留组与端口行（与用户停用不同）。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/chains/{chain_id}"),
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["enabled"], false);
        assert_eq!(
            body["chain"]["groups"].as_array().unwrap().len(),
            2,
            "管理员停用不改组"
        );

        // 用户重新启用：自己的旧 21000 必须先被排除，再参与分配。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:21000");
        assert_eq!(
            body["chain"]["groups"][0]["servers"][0]["listen_port"],
            21_000
        );
    }

    /// 归属 404 + 非法目标 400 + 启用的链不允许空目标 + 空 PATCH 400。
    #[tokio::test]
    async fn user_chain_edit_is_owner_scoped_and_validates_input() {
        let Fixture {
            app,
            state,
            a,
            b,
            admin_cookie,
            ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let (_bob_id, bob_cookie) = make_user(&state, "bob").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();

        // 别人的链：一律 404，不暴露 403。
        let (status, body) =
            patch_chain(&app, &bob_cookie, &chain_id, json!({ "name": "抢过来" })).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_not_found");

        // 管理员（非 owner）走用户接口同样 404：归属过滤对所有人生效。
        let (status, body) = patch_chain(
            &app,
            &admin_cookie,
            &chain_id,
            json!({ "name": "管理员改名" }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "me.chain_not_found");

        // 空目标 / 非法端口 / 空 PATCH。
        for (payload, code) in [
            (
                json!({ "target_host": "   " }),
                "forward.target_host_required",
            ),
            (json!({ "target_port": 0 }), "forward.target_port_invalid"),
            (
                json!({ "target_port": 70_000 }),
                "forward.target_port_invalid",
            ),
            (json!({}), "request.no_update_fields"),
        ] {
            let (status, body) = patch_chain(&app, &alice_cookie, &chain_id, payload).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
            assert_eq!(body["code"], code);
        }

        // 停用后允许暂不填目标，但启用时目标不可为空。
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "target_host": "" })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["target_host"], "");
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": true })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.target_host_required");

        // 失败后链仍是停用状态，端口没有被偷偷占用。
        let chain = repo::chains::find_by_id(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!chain.chain.enabled);
        assert!(chain.groups.is_empty());
        assert!(desired_forwards(&state, &a).await.is_empty());
    }
    // ------------------------------------------------------------------
    // 入口端口：用户自助 / 管理员从模板创建（两种路径共用同一套展开逻辑）
    // ------------------------------------------------------------------

    /// 带可选入口端口请求体的用户建链（省略 = 自动分配）。
    fn user_chain_body(template_id: &str, host: &str, port: i64, entry_port: Option<i64>) -> Value {
        let mut body = chain_body(template_id, host, port);
        if let Some(entry_port) = entry_port {
            body["entry_port"] = json!(entry_port);
        }
        body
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

    async fn add_forward(state: &AppState, server_id: &str, listen_port: i64) {
        repo::forwards::create(
            &state.db.pool,
            server_id,
            repo::forwards::NewForward {
                name: format!("已有转发 {listen_port}"),
                listen_port,
                target_host: "10.9.9.1".into(),
                target_port: 80,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
    }

    /// 用户自助：不传端口保持自动分配；传了就只覆盖第一跳的对外监听端口，
    /// 中间跳仍自动分配，且 `entry_address` 反映用户选的端口。
    #[tokio::test]
    async fn user_chain_entry_port_overrides_only_the_first_hop() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "双链套餐",
            2,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        // 不传 / null：保持旧行为，入口从端口池自动分配。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, None)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:20000");
        assert_eq!(
            body["chain"]["groups"][1]["servers"][0]["listen_port"],
            20000
        );

        // 指定一个池外但合法的端口：入口用它，中间跳仍是自动分配的 20000。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.10", 8443, Some(24_321))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:24321");
        assert_eq!(
            body["chain"]["groups"][0]["servers"][0]["listen_port"],
            24_321
        );
        // b 上的 20000 已被第一条链的中间跳占用，自动分配顺延到 20001。
        assert_eq!(
            body["chain"]["groups"][1]["servers"][0]["listen_port"],
            20_001
        );
        assert_eq!(body["quota"], json!({ "limit": 2, "used": 2 }));

        // 落库与下发都必须用用户选的端口。
        let chain_id = body["chain"]["id"].as_str().unwrap();
        let stored = repo::chains::find_by_id(&state.db.pool, chain_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.groups[0].members[0].listen_port, 24_321);
        assert_eq!(stored.groups[1].members[0].listen_port, 20_001);
        let entry = desired_forwards(&state, &a).await;
        assert!(
            entry.iter().any(|forward| forward.listen_port == 24_321),
            "入口服务器必须监听用户指定的端口：{entry:?}"
        );
    }

    /// 入口端口与链 / 节点 / 转发冲突 → 409 `chain.entry_port_taken`；
    /// 失败发生在 COMMIT 之前，链不会被创建、配额不会被消耗。
    #[tokio::test]
    async fn user_chain_entry_port_conflict_is_409_and_leaves_no_chain() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "多链套餐",
            4,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        // 第一条链占住 24331。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(24_331))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:24331");

        // 同端口再建一条：409 通用冲突；成员路径不能看到 holder 名称 / id / 目标。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.10", 8443, Some(24_331))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        assert_eq!(body["params"]["port"], 24_331);
        assert_eq!(body["params"]["server_id"], a.as_str());
        assert_eq!(body["params"]["server_name"], "hk-a");
        for field in ["holder", "holder_id", "holder_name"] {
            assert!(
                body["params"].get(field).is_none(),
                "成员路径不能返回 {field}：{body}"
            );
        }
        assert!(
            !body.to_string().contains("港日") && !body.to_string().contains("10.9.9.9"),
            "响应不能泄露占用链的名称或目标：{body}"
        );

        // 节点占用同一端口 → 同一个 409。
        add_node(&state, &a, 24_332).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.10", 8443, Some(24_332))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        assert_eq!(body["params"]["port"], 24_332);
        for field in ["holder", "holder_id", "holder_name"] {
            assert!(body["params"].get(field).is_none(), "{body}");
        }
        assert!(
            !body.to_string().contains("已有节点"),
            "响应不能泄露占用节点名称：{body}"
        );

        // 独立转发占用同一端口 → 同一个 409。
        add_forward(&state, &a, 24_333).await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.10", 8443, Some(24_333))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        assert_eq!(body["params"]["port"], 24_333);
        for field in ["holder", "holder_id", "holder_name"] {
            assert!(body["params"].get(field).is_none(), "{body}");
        }
        assert!(
            !body.to_string().contains("已有转发"),
            "响应不能泄露占用转发名称：{body}"
        );

        // 只有第一条链存在：冲突请求都在写事务里回滚，没有留下残缺数据。
        assert_eq!(
            repo::chains::count_by_owner(&state.db.pool, &alice_id)
                .await
                .unwrap(),
            1
        );
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::GET,
            "/api/v1/me/chains",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["quota"], json!({ "limit": 4, "used": 1 }));
        let members: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM chain_group_members WHERE server_id = ?")
                .bind(&a)
                .fetch_one(&state.db.pool)
                .await
                .unwrap();
        assert_eq!(members, 1, "失败的请求不能留下任何链成员");
    }

    /// 成员探测别人占用的入口端口：只拿到通用 409（不含 holder 名称 / id /
    /// 目标）；管理员从模板创建仍看到完整占用详情用于排障。
    #[tokio::test]
    async fn entry_port_conflict_is_redacted_for_members_but_detailed_for_admins() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        let (bob_id, bob_cookie) = make_user(&state, "bob").await;
        bind_package(
            &state,
            "Alice 套餐",
            2,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;
        bind_package(
            &state,
            "Bob 套餐",
            2,
            std::slice::from_ref(&template),
            &bob_id,
        )
        .await;

        // Alice 用入口端口 24341 建一条链，目标 10.9.9.9。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(24_341))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let alice_chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        let alice_chain_name = body["chain"]["name"].as_str().unwrap().to_string();
        assert!(alice_chain_name.contains("10.9.9.9"), "{alice_chain_name}");

        // Alice 再放一条独立转发占住 24342。
        add_forward(&state, &a, 24_342).await;

        // Bob 探测：链占用 → 409 通用，不含 holder / 链名 / Alice 的目标。
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.7.7.7", 8443, Some(24_341))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        assert_eq!(body["params"]["port"], 24_341);
        assert_eq!(body["params"]["server_id"], a.as_str());
        assert_eq!(body["params"]["server_name"], "hk-a");
        for field in ["holder", "holder_id", "holder_name", "seq"] {
            assert!(
                body["params"].get(field).is_none(),
                "成员探测不能拿到 {field}：{body}"
            );
        }
        let rendered = body.to_string();
        assert!(
            !rendered.contains(&alice_chain_id)
                && !rendered.contains(&alice_chain_name)
                && !rendered.contains("10.9.9.9")
                && !rendered.contains("港日"),
            "成员探测不能泄露 Alice 的链 id / 名称 / 目标：{body}"
        );

        // Bob 探测独立转发占用 → 同样是通用 409，不含转发名称与目标。
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.7.7.7", 8443, Some(24_342))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        for field in ["holder", "holder_id", "holder_name"] {
            assert!(body["params"].get(field).is_none(), "{body}");
        }
        assert!(
            !body.to_string().contains("已有转发") && !body.to_string().contains("10.9.9.1"),
            "成员探测不能泄露转发名称 / 目标：{body}"
        );

        // 管理员从模板创建仍看到完整占用详情（holder / holder_id / holder_name）。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "管理员探测",
                "template_id": &template,
                "entry_port": 24_341,
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "chain.entry_port_taken", "{body}");
        assert_eq!(body["params"]["holder"], "chain", "{body}");
        assert_eq!(
            body["params"]["holder_id"],
            alice_chain_id.as_str(),
            "{body}"
        );
        assert_eq!(
            body["params"]["holder_name"],
            alice_chain_name.as_str(),
            "管理员诊断必须保留占用链名称：{body}"
        );
        assert_eq!(body["params"]["port"], 24_341);
    }

    /// 入口端口范围 / 保留端口 / 服务器允许集合：沿用链端口的既有规则。
    #[tokio::test]
    async fn user_chain_entry_port_is_range_checked_and_policy_bounded() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "多链套餐",
            5,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        for port in [0_i64, -1, 70_000] {
            let (status, body) = request(
                &app,
                Some(&alice_cookie),
                Method::POST,
                "/api/v1/me/chains",
                Some(user_chain_body(&template, "10.9.9.9", 443, Some(port))),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "port={port}: {body}");
            assert_eq!(body["code"], "chain.entry_port_out_of_range", "{body}");
            assert_eq!(body["params"]["port"], port);
            assert_eq!(body["params"]["min"], 1);
            assert_eq!(body["params"]["max"], 65_535);
        }

        // 保留端口复用既有错误码。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(22))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "forward.port_reserved");

        // 服务器端口策略：只允许 22000-22010。
        repo::servers::set_port_policy(&state.db.pool, &a, Some(22_000), Some(22_010), "[]")
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(23_000))),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.port_not_allowed");
        assert_eq!(body["params"]["port"], 23_000);

        // 范围内的端口成功。端口策略**为空**时不限制（上面第一条用例的
        // 24321 在固定池之外也一样成功），这里只验证受限时能选范围内端口。
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(22_005))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:22005");
    }

    /// 多成员入口组：显式端口只落在被选中的（priority 最小的）入口成员上，
    /// 其它入口成员仍各自自动分配。
    #[tokio::test]
    async fn user_chain_entry_port_applies_to_the_selected_entry_member_only() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let (c, _) = repo::servers::create(&state.db.pool, "us-c", "10.0.0.3", "external")
            .await
            .unwrap();
        let c = c.id;
        let template = create_template(
            &state,
            "港美多入口",
            "native",
            "tls",
            "tcp",
            &[&[&a, &b], &[&c]],
        )
        .await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;

        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(user_chain_body(&template, "10.9.9.9", 443, Some(24_341))),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let entry_members = body["chain"]["groups"][0]["servers"].as_array().unwrap();
        assert_eq!(entry_members.len(), 2);
        assert_eq!(entry_members[0]["server_id"], a.as_str());
        assert_eq!(entry_members[0]["listen_port"], 24_341);
        assert_eq!(entry_members[1]["server_id"], b.as_str());
        assert_eq!(
            entry_members[1]["listen_port"], 20_000,
            "非选中的入口成员仍自动分配"
        );
        assert_eq!(body["chain"]["entry_server_id"], a.as_str());
        assert_eq!(body["chain"]["entry_address"], "10.0.0.1:24341");
    }

    /// 管理员从模板创建：groups 由模板展开、引擎/协议沿用模板，
    /// 与手建同样形态的链等价；入口端口可选。
    #[tokio::test]
    async fn admin_can_create_a_chain_from_a_template() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "realm", "tls", "tcp", &[&[&a], &[&b]]).await;

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "港日专线",
                "template_id": &template,
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain = &body["chain"];
        assert_eq!(chain["template_id"], template.as_str());
        assert_eq!(chain["owner_user_id"], Value::Null, "管理员链不归属用户");
        assert_eq!(chain["source"], "admin");
        assert_eq!(chain["engine"], "realm", "引擎直接沿用模板");
        assert_eq!(chain["protocol"], "tcp");
        assert_eq!(chain["name"], "港日专线");
        assert_eq!(chain["groups"].as_array().unwrap().len(), 2);
        assert_eq!(chain["groups"][0]["members"][0]["server_id"], a.as_str());
        assert_eq!(
            chain["groups"][0]["members"][0]["listen_port"], 20_000,
            "未给入口端口时按端口策略自动分配"
        );
        assert_eq!(chain["groups"][1]["members"][0]["server_id"], b.as_str());
        assert_eq!(chain["groups"][1]["members"][0]["listen_port"], 20_000);

        // 与手建同样形态的链对比：组序号 / 策略 / 服务器完全一致。
        let (status, manual) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "港日手建",
                "target_host": "1.1.1.1",
                "target_port": 443,
                "engine": "realm",
                "protocol": "tcp",
                "groups": [
                    {"members": [{"server_id": &a, "listen_port": 20_001}]},
                    {"members": [{"server_id": &b}]},
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {manual}");
        for index in [0, 1] {
            assert_eq!(
                chain["groups"][index]["seq"],
                manual["chain"]["groups"][index]["seq"]
            );
            assert_eq!(
                chain["groups"][index]["strategy"],
                manual["chain"]["groups"][index]["strategy"]
            );
            assert_eq!(
                chain["groups"][index]["members"][0]["server_id"],
                manual["chain"]["groups"][index]["members"][0]["server_id"]
            );
        }
        assert_eq!(manual["chain"]["template_id"], Value::Null);
        assert_eq!(manual["chain"]["engine"], chain["engine"]);
        assert_eq!(manual["chain"]["protocol"], chain["protocol"]);

        // 两台服务器都真正拿到了下发。
        let entry = desired_forwards(&state, &a).await;
        assert_eq!(entry.len(), 2);
        assert!(entry
            .iter()
            .any(|forward| forward.engine == pierwave_proto::ForwardEngine::Realm));
    }

    /// 管理员从模板创建的入口端口：显式值生效，且并发抢同一端口只会成功一条。
    #[tokio::test]
    async fn admin_template_entry_port_is_exclusive() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let cookie = admin_cookie;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "指定入口",
                "template_id": &template,
                "entry_port": 24_351,
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(
            body["chain"]["groups"][0]["members"][0]["listen_port"],
            24_351
        );
        assert_eq!(
            body["chain"]["groups"][1]["members"][0]["listen_port"],
            20_000
        );

        // 并发：同一入口端口只允许一条链成功，另一条拿到 409。
        let template2 =
            create_template(&state, "港日2", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let payload = |name: &str| {
            json!({
                "name": name,
                "template_id": &template2,
                "entry_port": 24_352,
                "target_host": "1.1.1.1",
                "target_port": 443,
            })
        };
        let (first, second) = tokio::join!(
            request(
                &app,
                Some(&cookie),
                Method::POST,
                "/api/v1/chains",
                Some(payload("并发 A")),
            ),
            request(
                &app,
                Some(&cookie),
                Method::POST,
                "/api/v1/chains",
                Some(payload("并发 B")),
            ),
        );
        let statuses = [first.0, second.0];
        assert_eq!(
            statuses
                .iter()
                .filter(|status| **status == StatusCode::OK)
                .count(),
            1,
            "并发抢同一入口端口只能成功一条：{:?} / {:?}",
            first,
            second
        );
        let loser = if first.0 == StatusCode::OK {
            &second
        } else {
            &first
        };
        assert_eq!(loser.0, StatusCode::CONFLICT, "unexpected: {}", loser.1);
        assert_eq!(loser.1["code"], "chain.entry_port_taken");
        assert_eq!(loser.1["params"]["holder"], "chain", "{}", loser.1);
        assert!(
            loser.1["params"]["holder_id"].is_string(),
            "管理员路径保留占用者 id：{}",
            loser.1
        );
        assert!(
            loser.1["params"]["holder_name"].is_string(),
            "管理员路径保留占用者名称：{}",
            loser.1
        );

        // 唯一索引 / 事务检查的最终事实：同一 (server, port) 只有一行。
        let holders: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM chain_group_members WHERE server_id = ? AND listen_port = ?",
        )
        .bind(&a)
        .bind(24_352_i64)
        .fetch_one(&state.db.pool)
        .await
        .unwrap();
        assert_eq!(holders, 1);
        let duplicates: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM (
                SELECT server_id, listen_port FROM chain_group_members
                 GROUP BY server_id, listen_port HAVING COUNT(*) > 1
             )",
        )
        .fetch_one(&state.db.pool)
        .await
        .unwrap();
        assert_eq!(duplicates, 0);
    }

    /// 模板不存在 / 已停用 / 与手建入参同时出现：明确的状态码与错误码，
    /// 且不会留下半条链。
    #[tokio::test]
    async fn admin_template_creation_rejects_missing_disabled_and_conflicting_input() {
        let Fixture {
            app,
            state,
            admin_cookie,
            a,
            b,
            ..
        } = setup().await;
        let cookie = admin_cookie;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;

        // 不存在 → 404（按 id 定位的资源，与模板 CRUD 一致）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "template_id": "00000000-0000-0000-0000-000000000000",
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "unexpected: {body}");
        assert_eq!(body["code"], "chain_template.not_found");

        // 停用 → 400（模板存在但不能用；用 404 会让管理员误以为被删了）。
        repo::chain_templates::update(
            &state.db.pool,
            &template,
            repo::chain_templates::UpdateChainTemplate {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "template_id": &template,
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain_template.disabled");

        // groups + template_id 互斥。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "冲突",
                "template_id": &template,
                "target_host": "1.1.1.1",
                "target_port": 443,
                "groups": [{"members": [{"server_id": &a, "listen_port": 20_010}]}],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.template_conflict");
        assert_eq!(body["params"]["conflicts"], json!(["groups"]));

        // engine 与 template_id 同时给：以模板为准会导致静默忽略，直接拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "冲突",
                "template_id": &template,
                "engine": "nftables",
                "target_host": "1.1.1.1",
                "target_port": 443,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "chain.template_conflict");
        assert_eq!(body["params"]["conflicts"], json!(["engine"]));

        // entry_port 只能和 template_id 一起出现（手建请写成员端口）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/chains",
            Some(json!({
                "name": "手建",
                "entry_port": 20_011,
                "target_host": "1.1.1.1",
                "target_port": 443,
                "groups": [{"members": [{"server_id": &a, "listen_port": 20_012}]}],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(
            body["code"], "chain.entry_port_requires_template",
            "手建链带 entry_port 是独立的错误码，不再混进 template_conflict"
        );
        assert_eq!(body["params"]["entry_port"], 20_011);

        assert!(
            repo::chains::list(&state.db.pool).await.unwrap().is_empty(),
            "所有失败请求都不能留下链"
        );
    }

    fn single_group(server_id: &str, port: i64) -> repo::chains::NewChainGroup {
        repo::chains::NewChainGroup {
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
        }
    }

    /// Round6 P1-4（a）：用户停用链与管理员改组成员并发时，停用快照必须在
    /// 写锁内基于最新拓扑生成，不能把管理员刚移除的成员冻结进快照并在下次
    /// 启用时「复活」。
    #[tokio::test]
    async fn user_disable_racing_admin_group_removal_does_not_resurrect_member() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();

        // 占满两条写事务准入名额：用户 PATCH 会先完成事务外预读，然后卡在
        // 写准入上；此时管理员把出口成员 b 从组里移除。
        let p1 = state.acquire_write_tx().await.unwrap();
        let p2 = state.acquire_write_tx().await.unwrap();
        let user_app = app.clone();
        let user_cookie = alice_cookie.clone();
        let user_chain = chain_id.clone();
        let user_task = tokio::spawn(async move {
            patch_chain(
                &user_app,
                &user_cookie,
                &user_chain,
                json!({ "enabled": false }),
            )
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        repo::chains::update(
            &state.db.pool,
            &chain_id,
            repo::chains::UpdateChain {
                groups: Some(vec![single_group(&a, 20_000)]),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
        drop(p1);
        drop(p2);

        let (status, body) = user_task.await.unwrap();
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let view = repo::chains::find_by_id(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!view.chain.enabled, "停用请求必须生效");
        assert!(view.groups.is_empty(), "停用后组必须清空");
        let snapshot = repo::chains::disabled_groups_json(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .expect("停用必须留下拓扑快照");
        assert!(
            snapshot.contains(&a) && !snapshot.contains(&b),
            "快照必须反映管理员移除 b 后的拓扑，不能复活旧成员：{snapshot}"
        );
    }

    /// Round6 P1-4（b）：已停用链上「用户重新启用」与「管理员改组成员」交错时，
    /// 启用必须使用写锁内读到的最新组，而不是事务外的旧空组 / 旧快照。
    #[tokio::test]
    async fn user_enable_racing_admin_group_edit_keeps_admin_topology() {
        let Fixture {
            app, state, a, b, ..
        } = setup().await;
        let template =
            create_template(&state, "港日", "native", "tls", "tcp", &[&[&a], &[&b]]).await;
        let (alice_id, alice_cookie) = make_user(&state, "alice").await;
        bind_package(
            &state,
            "单链套餐",
            1,
            std::slice::from_ref(&template),
            &alice_id,
        )
        .await;
        let (status, body) = request(
            &app,
            Some(&alice_cookie),
            Method::POST,
            "/api/v1/me/chains",
            Some(chain_body(&template, "10.9.9.9", 443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let chain_id = body["chain"]["id"].as_str().unwrap().to_string();
        let (status, body) =
            patch_chain(&app, &alice_cookie, &chain_id, json!({ "enabled": false })).await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let snapshot = repo::chains::disabled_groups_json(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert!(snapshot.contains(&b), "初始快照应包含 b");

        let p1 = state.acquire_write_tx().await.unwrap();
        let p2 = state.acquire_write_tx().await.unwrap();
        let user_app = app.clone();
        let user_cookie = alice_cookie.clone();
        let user_chain = chain_id.clone();
        let user_task = tokio::spawn(async move {
            patch_chain(
                &user_app,
                &user_cookie,
                &user_chain,
                json!({ "enabled": true }),
            )
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        // 管理员在链仍停用期间把拓扑改成只剩 a。
        repo::chains::update(
            &state.db.pool,
            &chain_id,
            repo::chains::UpdateChain {
                groups: Some(vec![single_group(&a, 20_000)]),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
        drop(p1);
        drop(p2);

        let (status, body) = user_task.await.unwrap();
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        let view = repo::chains::find_by_id(&state.db.pool, &chain_id)
            .await
            .unwrap()
            .unwrap();
        assert!(view.chain.enabled, "启用请求必须生效");
        assert_eq!(view.groups.len(), 1, "必须按管理员修改后的单组拓扑启用");
        assert_eq!(
            view.groups[0].members.len(),
            1,
            "不能从旧快照复活已被移除的成员：{body}"
        );
        assert_eq!(view.groups[0].members[0].server_id, a);
        assert!(
            repo::chains::disabled_groups_json(&state.db.pool, &chain_id)
                .await
                .unwrap()
                .is_none(),
            "启用成功后必须清空旧快照"
        );
    }
}
