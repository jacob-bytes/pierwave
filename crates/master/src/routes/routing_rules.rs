//! 路由规则管理（管理员）。
//!
//! 契约见 `docs/PLAN.md` P3：
//! * 入站 / 域名 / IP 至少给一个，否则规则会吞掉所有流量；
//! * `outbound_tag` 必须是 `direct` / `blocked` 或该服务器已存在的自定义出站；
//! * `inbound_tag` 若填写，必须指向该服务器上已存在的节点 tag；
//! * 写成功后与节点一致：保存即下发（`desired::write_apply` 的 2.5s 合并队列），
//!   接口带出 `applied` / `apply_pending`；写库已提交后 apply 失败返回
//!   200 + `applied=false`，保留重试，不报成写失败；
//! * 删除节点时同一事务清理 `inbound_tag` 指向该节点的规则，不留悬空引用。

use std::collections::HashSet;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::Patch;
use pierwave_domain::{repo, routing};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

use super::outbounds::load_server;

fn default_enabled() -> bool {
    true
}

/// 校验 `outbound_tag`：内置直连/黑洞，或该服务器下真实存在的自定义出站。
async fn validate_outbound_tag(
    state: &AppState,
    server_id: &str,
    outbound_tag: &str,
) -> AppResult<()> {
    let tag = outbound_tag.trim();
    if tag.is_empty() {
        return Err(AppError::coded(
            "routing_rule.outbound_tag_required",
            None,
            "outbound_tag 不能为空",
        ));
    }
    if matches!(tag, "direct" | "blocked") {
        return Ok(());
    }
    let outbounds = repo::outbounds::list_by_server(&state.db.pool, server_id).await?;
    if outbounds.iter().any(|outbound| outbound.tag == tag) {
        Ok(())
    } else {
        Err(AppError::coded(
            "routing_rule.outbound_not_found",
            Some(json!({ "tag": tag })),
            format!("出站 tag「{tag}」不存在"),
        ))
    }
}

/// 校验 `inbound_tag` 指向本服务器上真实存在的节点 tag。
async fn validate_inbound_tag(
    state: &AppState,
    server_id: &str,
    inbound_tag: &str,
) -> AppResult<()> {
    let tag = inbound_tag.trim();
    if tag.is_empty() {
        return Ok(());
    }
    let nodes = repo::nodes::list_by_server(&state.db.pool, server_id).await?;
    if nodes.iter().any(|node| node.tag == tag) {
        Ok(())
    } else {
        Err(AppError::coded(
            "routing_rule.inbound_not_found",
            Some(json!({ "tag": tag })),
            format!("入站节点 tag「{tag}」不存在"),
        ))
    }
}

/// 把 PATCH 的字符串字段规范成三态：空串等同于显式清空。
fn normalize_patch(patch: Patch<String>) -> Patch<String> {
    match patch {
        Patch::Missing => Patch::Missing,
        Patch::Null => Patch::Null,
        Patch::Value(value) => match routing::normalize_condition(Some(&value)) {
            Some(value) => Patch::Value(value),
            None => Patch::Null,
        },
    }
}

/// 计算 PATCH 后的生效值：缺失沿用旧值，null/空串清空。
fn patched_value(current: &Option<String>, patch: &Patch<String>) -> Option<String> {
    match patch {
        Patch::Missing => current.clone(),
        Patch::Null => None,
        Patch::Value(value) => Some(value.clone()),
    }
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(server_id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    load_server(&state, &server_id).await?;
    let items = repo::routing_rules::list_by_server(&state.db.pool, &server_id).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateRoutingRule {
    #[serde(default)]
    pub inbound_tag: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub ip: Option<String>,
    pub outbound_tag: String,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(server_id): Path<String>,
    Json(req): Json<CreateRoutingRule>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;

    let inbound_tag = routing::normalize_condition(req.inbound_tag.as_deref());
    let domain = routing::normalize_condition(req.domain.as_deref());
    let ip = routing::normalize_condition(req.ip.as_deref());
    routing::validate_rule_match(inbound_tag.as_deref(), domain.as_deref(), ip.as_deref())?;

    let outbound_tag = req.outbound_tag.trim().to_string();
    validate_outbound_tag(&state, &server_id, &outbound_tag).await?;
    if let Some(tag) = &inbound_tag {
        validate_inbound_tag(&state, &server_id, tag).await?;
    }

    let rule = repo::routing_rules::create(
        &state.db.pool,
        &server_id,
        repo::routing_rules::NewRoutingRule {
            sort_order: req.sort_order,
            inbound_tag,
            domain,
            ip,
            outbound_tag,
            enabled: req.enabled,
        },
    )
    .await?;

    crate::audit::record(
        &state,
        &user.0,
        "routing_rule.create",
        &rule.id,
        json!({
            "server_id": &rule.server_id,
            "inbound_tag": &rule.inbound_tag,
            "domain": &rule.domain,
            "ip": &rule.ip,
            "outbound_tag": &rule.outbound_tag,
            "sort_order": rule.sort_order,
        }),
    )
    .await;
    let confirmation = super::desired::write_apply_lenient(&state, &headers, &server.id).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "rule": rule }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct PatchRoutingRule {
    #[serde(default)]
    pub inbound_tag: Patch<String>,
    #[serde(default)]
    pub domain: Patch<String>,
    #[serde(default)]
    pub ip: Patch<String>,
    pub outbound_tag: Option<String>,
    pub sort_order: Option<i64>,
    pub enabled: Option<bool>,
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchRoutingRule>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    if !req.inbound_tag.is_set()
        && !req.domain.is_set()
        && !req.ip.is_set()
        && req.outbound_tag.is_none()
        && req.sort_order.is_none()
        && req.enabled.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 inbound_tag / domain / ip / outbound_tag / sort_order / enabled 之一",
        ));
    }

    let existing = repo::routing_rules::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("routing_rule.not_found", None, "资源不存在"))?;

    let inbound_patch = normalize_patch(req.inbound_tag);
    let domain_patch = normalize_patch(req.domain);
    let ip_patch = normalize_patch(req.ip);
    let inbound_tag = patched_value(&existing.inbound_tag, &inbound_patch);
    let domain = patched_value(&existing.domain, &domain_patch);
    let ip = patched_value(&existing.ip, &ip_patch);

    // 清空最后一个匹配条件会让规则变成「全匹配」，必须拦住。
    routing::validate_rule_match(inbound_tag.as_deref(), domain.as_deref(), ip.as_deref())?;

    let outbound_tag = match req.outbound_tag.as_deref() {
        Some(raw) => raw.trim().to_string(),
        None => existing.outbound_tag.clone(),
    };
    validate_outbound_tag(&state, &existing.server_id, &outbound_tag).await?;
    if let Some(tag) = &inbound_tag {
        validate_inbound_tag(&state, &existing.server_id, tag).await?;
    }

    let rule = repo::routing_rules::update(
        &state.db.pool,
        &id,
        repo::routing_rules::UpdateRoutingRule {
            sort_order: req.sort_order,
            inbound_tag: inbound_patch,
            domain: domain_patch,
            ip: ip_patch,
            outbound_tag: Some(outbound_tag),
            enabled: req.enabled,
        },
    )
    .await?
    .ok_or_else(|| AppError::not_found("routing_rule.not_found", None, "资源不存在"))?;

    let changes = crate::audit::diff(vec![
        (
            "inbound_tag",
            json!(&existing.inbound_tag),
            json!(&rule.inbound_tag),
        ),
        ("domain", json!(&existing.domain), json!(&rule.domain)),
        ("ip", json!(&existing.ip), json!(&rule.ip)),
        (
            "outbound_tag",
            json!(&existing.outbound_tag),
            json!(&rule.outbound_tag),
        ),
        (
            "sort_order",
            json!(existing.sort_order),
            json!(rule.sort_order),
        ),
        (
            "enabled",
            json!(existing.enabled != 0),
            json!(rule.enabled != 0),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "routing_rule.update",
        &rule.id,
        json!({
            "server_id": &rule.server_id,
            "changes": changes,
        }),
    )
    .await;
    let server = load_server(&state, &existing.server_id).await?;
    let confirmation = super::desired::write_apply_lenient(&state, &headers, &server.id).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "rule": rule }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct ReorderRoutingRuleItem {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub sort_order: Option<i64>,
}

#[derive(Deserialize)]
pub struct ReorderRoutingRules {
    /// `patches` 是同一个列表的别名，兼容按「补丁列表」命名的调用方。
    #[serde(default, alias = "patches")]
    pub items: Vec<ReorderRoutingRuleItem>,
}

/// 原子批量重排：一次请求、一个事务、一次下发（只 bump 一次 config_version）。
///
/// 只允许修改本服务器的规则。重复 id、空 id、负数 sort_order 一律 400；
/// 任一 id 不存在或属于别的服务器返回 404，且整批不生效。
pub async fn reorder(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(server_id): Path<String>,
    Json(req): Json<ReorderRoutingRules>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &server_id).await?;
    if req.items.is_empty() {
        return Err(AppError::coded(
            "routing_rule.reorder_empty",
            None,
            "items 不能为空",
        ));
    }

    let mut items: Vec<(String, i64)> = Vec::with_capacity(req.items.len());
    let mut seen = HashSet::with_capacity(req.items.len());
    for item in req.items {
        let id = item.id.as_deref().map(str::trim).unwrap_or_default();
        if id.is_empty() {
            return Err(AppError::coded(
                "routing_rule.reorder_invalid_id",
                None,
                "路由规则 id 不能为空",
            ));
        }
        let Some(sort_order) = item.sort_order else {
            return Err(AppError::coded(
                "routing_rule.reorder_invalid_sort_order",
                Some(json!({ "id": id })),
                "sort_order 必须是非负整数",
            ));
        };
        if sort_order < 0 {
            return Err(AppError::coded(
                "routing_rule.reorder_invalid_sort_order",
                Some(json!({ "id": id })),
                "sort_order 必须是非负整数",
            ));
        }
        if !seen.insert(id.to_string()) {
            return Err(AppError::coded(
                "routing_rule.reorder_duplicate_id",
                Some(json!({ "id": id })),
                format!("重复的路由规则 id：{id}"),
            ));
        }
        items.push((id.to_string(), sort_order));
    }

    let existing = repo::routing_rules::list_by_server(&state.db.pool, &server_id).await?;
    let known: HashSet<&str> = existing.iter().map(|rule| rule.id.as_str()).collect();
    if let Some((missing, _)) = items.iter().find(|(id, _)| !known.contains(id.as_str())) {
        return Err(AppError::not_found(
            "routing_rule.not_found",
            Some(json!({ "id": missing })),
            format!("路由规则「{missing}」不存在或不属于该服务器"),
        ));
    }

    let rules = repo::routing_rules::reorder(&state.db.pool, &server_id, &items)
        .await?
        .ok_or_else(|| {
            AppError::not_found(
                "routing_rule.not_found",
                None,
                "路由规则不存在或不属于该服务器",
            )
        })?;

    crate::audit::record(
        &state,
        &user.0,
        "routing_rule.reorder",
        &server_id,
        json!({
            "server_id": &server_id,
            "items": items
                .iter()
                .map(|(id, sort_order)| json!({ "id": id, "sort_order": sort_order }))
                .collect::<Vec<_>>(),
        }),
    )
    .await;
    let confirmation = super::desired::write_apply_lenient(&state, &headers, &server.id).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "items": rules }),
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

    let existing = repo::routing_rules::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("routing_rule.not_found", None, "资源不存在"))?;
    if !repo::routing_rules::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found(
            "routing_rule.not_found",
            None,
            "资源不存在",
        ));
    }

    crate::audit::record(
        &state,
        &user.0,
        "routing_rule.delete",
        &id,
        json!({
            "server_id": &existing.server_id,
            "outbound_tag": &existing.outbound_tag,
        }),
    )
    .await;
    let server = load_server(&state, &existing.server_id).await?;
    let confirmation = super::desired::write_apply_lenient(&state, &headers, &server.id).await?;

    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true, "rule": existing }),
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

    use pierwave_domain::Db;
    use pierwave_proto::MasterMessage;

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
        repo::nodes::create(
            &db.pool,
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

    async fn create_outbound(app: &Router, cookie: &str, server_id: &str) -> String {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/outbounds"),
            Some(json!({"tag": "relay", "protocol": "socks", "config": {"settings": {}}})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        body["outbound"]["id"].as_str().unwrap().to_string()
    }

    async fn create_rule(
        app: &Router,
        cookie: &str,
        server_id: &str,
        domain: &str,
        sort_order: i64,
    ) -> String {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            Some(json!({
                "domain": domain,
                "outbound_tag": "direct",
                "sort_order": sort_order
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        body["rule"]["id"].as_str().unwrap().to_string()
    }

    async fn server_rules(app: &Router, cookie: &str, server_id: &str) -> Vec<Value> {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        body["items"].as_array().unwrap().clone()
    }

    #[tokio::test]
    async fn rule_validation_rejects_empty_and_unknown_targets() {
        let (app, _state, cookie, server_id) = setup().await;
        let uri = format!("/api/v1/servers/{server_id}/routing-rules");

        // 三个匹配条件全空：400。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({"outbound_tag": "direct"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("至少"),
            "unexpected: {value}"
        );

        // outbound_tag 不存在：400。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({"domain": "geosite:cn", "outbound_tag": "nope"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("不存在"),
            "unexpected: {value}"
        );

        // inbound_tag 指向不存在的节点：400。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({"inbound_tag": "ghost", "outbound_tag": "direct"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("入站节点"),
            "unexpected: {value}"
        );

        // 合法：内置 direct + 本服务器节点 tag。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &uri,
            Some(json!({
                "inbound_tag": "vless-1",
                "domain": "geosite:cn",
                "outbound_tag": "direct"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["rule"]["inbound_tag"], "vless-1");

        // PATCH 清空最后一个匹配条件同样 400。
        let rule_id = value["rule"]["id"].as_str().unwrap().to_string();
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/routing-rules/{rule_id}"),
            Some(json!({"inbound_tag": null, "domain": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("至少"),
            "unexpected: {value}"
        );
    }

    #[tokio::test]
    async fn deleting_a_referenced_outbound_is_400_with_reference_count() {
        let (app, _state, cookie, server_id) = setup().await;
        let outbound_id = create_outbound(&app, &cookie, &server_id).await;

        let rules_uri = format!("/api/v1/servers/{server_id}/routing-rules");
        for (domain, sort_order) in [("geosite:cn", 0), ("domain:example.com", 10)] {
            let (status, value) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &rules_uri,
                Some(json!({
                    "domain": domain,
                    "outbound_tag": "relay",
                    "sort_order": sort_order
                })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        }

        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/outbounds/{outbound_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        let message = value["error"].as_str().unwrap();
        assert!(message.contains("2 条路由规则"), "unexpected: {message}");
        assert!(message.contains("引用"), "unexpected: {message}");

        // 被引用时改名也要拦，否则规则会指向旧 tag。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/outbounds/{outbound_id}"),
            Some(json!({"tag": "relay-2"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("引用"),
            "unexpected: {value}"
        );

        // 停用同样会让规则变悬挂，必须先改规则。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/outbounds/{outbound_id}"),
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {value}");
        assert!(
            value["error"].as_str().unwrap().contains("2 条路由规则"),
            "unexpected: {value}"
        );

        // 删掉两条规则后即可删除出站。
        let (_, list) = request(&app, Some(&cookie), Method::GET, &rules_uri, None).await;
        for rule in list["items"].as_array().unwrap() {
            let id = rule["id"].as_str().unwrap();
            let (status, _) = request(
                &app,
                Some(&cookie),
                Method::DELETE,
                &format!("/api/v1/routing-rules/{id}"),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/outbounds/{outbound_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {value}");
        assert_eq!(value["ok"], true);
    }

    /// 删除节点时同一事务清理 inbound_tag 指向它的路由规则：不留下永远不会
    /// 匹配的悬空规则，原来被规则占用的出站也能随之删除。
    #[tokio::test]
    async fn deleting_a_node_removes_rules_that_reference_it_and_frees_the_outbound() {
        let (app, _state, cookie, server_id) = setup().await;
        let outbound_id = create_outbound(&app, &cookie, &server_id).await;

        let (status, nodes) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/nodes"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{nodes}");
        let node_id = nodes["items"][0]["id"].as_str().unwrap().to_string();

        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            Some(json!({
                "inbound_tag": "vless-1",
                "outbound_tag": "relay"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");

        // 删除节点：规则与节点同一事务清理，不再有悬空 inbound_tag。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{node_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (_, rules) = request(
            &app,
            Some(&cookie),
            Method::GET,
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            None,
        )
        .await;
        assert_eq!(
            rules["items"].as_array().unwrap().len(),
            0,
            "删除节点后不能留下引用它的路由规则：{rules}"
        );

        // 引用规则消失后，出站不再 in_use，可以正常删除。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/outbounds/{outbound_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
    }

    #[tokio::test]
    async fn sort_order_controls_generated_rule_order_after_apply() {
        let (app, state, cookie, server_id) = setup().await;
        create_outbound(&app, &cookie, &server_id).await;
        let rules_uri = format!("/api/v1/servers/{server_id}/routing-rules");

        let (status, first) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &rules_uri,
            Some(json!({
                "domain": "geosite:cn",
                "outbound_tag": "direct",
                "sort_order": 10
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {first}");
        let first_id = first["rule"]["id"].as_str().unwrap().to_string();

        let (status, second) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &rules_uri,
            Some(json!({
                "domain": "geosite:google",
                "outbound_tag": "relay",
                "sort_order": 20
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {second}");
        let second_id = second["rule"]["id"].as_str().unwrap().to_string();

        // 把第二条调到最前：配置里的规则顺序必须跟着变。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/routing-rules/{second_id}"),
            Some(json!({"sort_order": 5})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        let rules = desired.xray["routing"]["rules"].as_array().unwrap();
        assert_eq!(rules.len(), 4, "api + 私网拦截 + 两条自定义：{rules:?}");
        assert_eq!(rules[0]["outboundTag"], "api");
        assert_eq!(rules[1]["outboundTag"], "blocked", "内置私网拦截固定在第二");
        assert_eq!(rules[2]["domain"], json!(["geosite:google"]));
        assert_eq!(rules[3]["domain"], json!(["geosite:cn"]));

        // 自定义出站也在下发的配置里。
        let outbounds = desired.xray["outbounds"].as_array().unwrap();
        assert_eq!(outbounds.len(), 4, "{outbounds:?}");
        assert_eq!(outbounds[3]["tag"], "relay");
        assert_eq!(outbounds[3]["protocol"], "socks");

        // 再验证列表顺序与配置一致（sort_order, created_at）。
        let (_, list) = request(&app, Some(&cookie), Method::GET, &rules_uri, None).await;
        let items = list["items"].as_array().unwrap();
        assert_eq!(items[0]["id"], second_id.as_str());
        assert_eq!(items[1]["id"], first_id.as_str());

        // PATCH 不存在的规则：404。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            "/api/v1/routing-rules/does-not-exist",
            Some(json!({"sort_order": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn routing_rule_apis_require_admin() {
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
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/routing-rules"),
            Some(json!({"domain": "geosite:cn", "outbound_tag": "direct"})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/servers/{server_id}/routing-rules/reorder"),
            Some(json!({"items": [{"id": "x", "sort_order": 0}]})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    /// 批量重排：一次请求改完所有 sort_order，只触发一次下发 / 版本 bump。
    #[tokio::test]
    async fn reorder_updates_all_sort_orders_atomically_and_bumps_version_once() {
        let (app, state, cookie, server_id) = setup().await;
        let first = create_rule(&app, &cookie, &server_id, "geosite:cn", 10).await;
        let second = create_rule(&app, &cookie, &server_id, "geosite:google", 20).await;
        let third = create_rule(&app, &cookie, &server_id, "domain:example.com", 30).await;

        let before = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;
        let uri = format!("/api/v1/servers/{server_id}/routing-rules/reorder");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "items": [
                    {"id": third, "sort_order": 0},
                    {"id": first, "sort_order": 2},
                    {"id": second, "sort_order": 1}
                ]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["config_version"], before + 1, "一次重排只 bump 一次");
        let response_ids: Vec<&str> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| rule["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            response_ids,
            vec![third.as_str(), second.as_str(), first.as_str()],
            "响应列表按新的 sort_order 稳定排序"
        );

        let after = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;
        assert_eq!(after, before + 1, "批量接口只有一次写队列/apply");
        let rules = repo::routing_rules::list_by_server(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(
            rules
                .iter()
                .map(|rule| rule.id.as_str())
                .collect::<Vec<_>>(),
            vec![third.as_str(), second.as_str(), first.as_str()]
        );
        assert_eq!(
            rules.iter().map(|rule| rule.sort_order).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        let page = repo::audit::page(&state.db.pool, &repo::audit::Filter::default(), None, 50)
            .await
            .unwrap();
        assert!(
            page.items
                .iter()
                .any(|entry| entry.action == "routing_rule.reorder"),
            "必须留下一条 reorder 审计"
        );
    }

    /// 非法字段 / 重复 id / 缺失 id / 跨服务器 id 都整批拒绝，不改库也不 bump。
    #[tokio::test]
    async fn reorder_rejects_invalid_and_cross_server_ids_without_changes() {
        let (app, state, cookie, server_id) = setup().await;
        let first = create_rule(&app, &cookie, &server_id, "geosite:cn", 0).await;
        let second = create_rule(&app, &cookie, &server_id, "geosite:google", 1).await;

        let (other_server, _) =
            repo::servers::create(&state.db.pool, "hk-2", "1.2.3.5", "external")
                .await
                .unwrap();
        let other_rule = repo::routing_rules::create(
            &state.db.pool,
            &other_server.id,
            repo::routing_rules::NewRoutingRule {
                sort_order: 0,
                inbound_tag: None,
                domain: Some("domain:other.example".into()),
                ip: None,
                outbound_tag: "direct".into(),
                enabled: true,
            },
        )
        .await
        .unwrap();

        let before_rules = server_rules(&app, &cookie, &server_id).await;
        let before_version = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;
        let uri = format!("/api/v1/servers/{server_id}/routing-rules/reorder");
        let cases = [
            (
                json!({"items": []}),
                StatusCode::BAD_REQUEST,
                "routing_rule.reorder_empty",
            ),
            (
                json!({"items": [
                    {"id": first, "sort_order": 1},
                    {"id": first, "sort_order": 2}
                ]}),
                StatusCode::BAD_REQUEST,
                "routing_rule.reorder_duplicate_id",
            ),
            (
                json!({"items": [{"id": first, "sort_order": -1}]}),
                StatusCode::BAD_REQUEST,
                "routing_rule.reorder_invalid_sort_order",
            ),
            (
                json!({"items": [{"id": first, "sort_order": 5}, {"id": "", "sort_order": 0}]}),
                StatusCode::BAD_REQUEST,
                "routing_rule.reorder_invalid_id",
            ),
            (
                json!({"items": [{"id": first, "sort_order": 5}, {"id": "does-not-exist", "sort_order": 0}]}),
                StatusCode::NOT_FOUND,
                "routing_rule.not_found",
            ),
            (
                json!({"items": [
                    {"id": first, "sort_order": 5},
                    {"id": other_rule.id, "sort_order": 0}
                ]}),
                StatusCode::NOT_FOUND,
                "routing_rule.not_found",
            ),
            (
                json!({"items": [{"id": second, "sort_order": 9}, {"id": first}]}),
                StatusCode::BAD_REQUEST,
                "routing_rule.reorder_invalid_sort_order",
            ),
        ];
        for (payload, expected, code) in cases {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(payload.clone()),
            )
            .await;
            assert_eq!(status, expected, "payload={payload} body={body}");
            assert_eq!(body["code"], code, "payload={payload} body={body}");

            let rules = server_rules(&app, &cookie, &server_id).await;
            assert_eq!(rules, before_rules, "失败请求不能改动任何规则：{payload}");
            let version = repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap()
                .config_version;
            assert_eq!(
                version, before_version,
                "失败请求不能触发下发/版本 bump：{payload}"
            );
        }

        // 合法的 patches 别名同样可用：跨服务器 id 仍必须整批拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"patches": [{"id": first, "sort_order": 7}]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
    }

    /// 同一重排重复提交保持幂等；并发提交不会产生半数生效的混合顺序。
    #[tokio::test]
    async fn reorder_is_idempotent_and_atomic_under_concurrency() {
        let (app, _state, cookie, server_id) = setup().await;
        let first = create_rule(&app, &cookie, &server_id, "geosite:cn", 0).await;
        let second = create_rule(&app, &cookie, &server_id, "geosite:google", 1).await;
        let third = create_rule(&app, &cookie, &server_id, "domain:example.com", 2).await;
        let uri = format!("/api/v1/servers/{server_id}/routing-rules/reorder");
        let ordered = json!({"items": [
            {"id": third, "sort_order": 0},
            {"id": second, "sort_order": 1},
            {"id": first, "sort_order": 2}
        ]});

        for _ in 0..2 {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(ordered.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        }
        let rules = server_rules(&app, &cookie, &server_id).await;
        let ids: Vec<&str> = rules
            .iter()
            .map(|rule| rule["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            vec![third.as_str(), second.as_str(), first.as_str()],
            "重复提交同一顺序结果不变"
        );

        let ascending = json!({"items": [
            {"id": first, "sort_order": 0},
            {"id": second, "sort_order": 1},
            {"id": third, "sort_order": 2}
        ]});
        let (left, right) = tokio::join!(
            request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(ordered.clone())
            ),
            request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(ascending.clone())
            ),
        );
        assert_eq!(left.0, StatusCode::OK, "concurrent reorder: {}", left.1);
        assert_eq!(right.0, StatusCode::OK, "concurrent reorder: {}", right.1);

        let rules = server_rules(&app, &cookie, &server_id).await;
        let ids: Vec<&str> = rules
            .iter()
            .map(|rule| rule["id"].as_str().unwrap())
            .collect();
        let reversed = vec![third.as_str(), second.as_str(), first.as_str()];
        let forward = vec![first.as_str(), second.as_str(), third.as_str()];
        assert!(
            ids == reversed || ids == forward,
            "并发提交后必须是某一次完整重排的结果，不能混合：{ids:?}"
        );
        let orders: Vec<i64> = rules
            .iter()
            .map(|rule| rule["sort_order"].as_i64().unwrap())
            .collect();
        assert_eq!(orders, vec![0, 1, 2], "并发后 sort_order 仍然稳定编号");
    }
}
