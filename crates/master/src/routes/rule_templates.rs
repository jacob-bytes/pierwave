//! 规则模板管理（管理员）。
//!
//! 规则模板决定订阅 clash 配置里的 `rules:` 段。校验在 HTTP 层做，仓储只负责
//! 落库与「默认唯一」的事务约束；两条规则必须由这里守死：
//!
//! - `rules` 非空，每条 1–200 字符；
//! - 每条规则语法合法，且目标策略必须是内置策略（PROXY / DIRECT / REJECT 等）
//!   或某个订阅模板里定义的组名——未知策略如 `MATCH,香港` 会使 Clash 引用不
//!   存在的分组，客户端拒绝整份配置；
//! - 最后一条必须以大写 `MATCH` 开头（Clash 没有兜底规则整份配置无效）。

use std::collections::HashSet;

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::repo;
use pierwave_domain::repo::rule_templates::{DeleteOutcome, NewRuleTemplate, UpdateRuleTemplate};
use pierwave_domain::subscribe;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// 单条规则的最大字符数（按 Unicode 字符算，不按字节）。
const MAX_RULE_CHARS: usize = 200;

fn normalize_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AppError::coded(
            "rule_template.name_required",
            None,
            "规则模板名称不能为空",
        ));
    }
    Ok(name.to_string())
}

fn normalize_description(raw: Option<String>, fallback: &str) -> String {
    raw.map(|value| value.trim().to_string())
        .unwrap_or_else(|| fallback.to_string())
}

/// 当前所有订阅模板里定义的组名（大小写不敏感比较）。
///
/// 规则模板不直接绑定某个订阅模板，所以保存时允许引用**任意**订阅模板里定义
/// 的组名；真正渲染时仍由 `subscription_template` 的既有映射逻辑兜底。
async fn subscription_group_names(state: &AppState) -> AppResult<HashSet<String>> {
    let templates = repo::subscription_templates::list(&state.db.pool).await?;
    let mut names = HashSet::new();
    for template in templates {
        for group in template.groups {
            names.insert(group.name.to_ascii_lowercase());
        }
    }
    Ok(names)
}

/// 去空白并逐条校验；返回的就是要落库/渲染的最终规则。
fn validate_rules(raw: Vec<String>, group_names: &HashSet<String>) -> AppResult<Vec<String>> {
    if raw.is_empty() {
        return Err(AppError::coded(
            "rule_template.rules_empty",
            None,
            "规则不能为空，至少需要一条以 MATCH 开头的兜底规则",
        ));
    }

    let mut rules = Vec::with_capacity(raw.len());
    for (index, rule) in raw.iter().enumerate() {
        let raw_rule = rule.as_str();
        let rule = rule.trim();
        let chars = rule.chars().count();
        if chars == 0 {
            return Err(AppError::coded(
                "rule_template.rule_empty",
                Some(json!({ "index": index + 1 })),
                format!("第 {} 条规则不能为空", index + 1),
            ));
        }
        if chars > MAX_RULE_CHARS {
            return Err(AppError::coded(
                "rule_template.rule_too_long",
                Some(json!({ "index": index + 1, "max": MAX_RULE_CHARS })),
                format!("第 {} 条规则超过 {MAX_RULE_CHARS} 个字符", index + 1),
            ));
        }
        // 规则行必须是单行：Surge / Loon / Surfboard / Egern 按行写 INI，
        // 一条规则里夹带换行就能伪造 [Script] 等新段落。前端按换行拆成多条
        // 规则；这里拒绝 API 直接提交的嵌入式换行。
        if raw_rule.contains(['\n', '\r']) {
            return Err(AppError::coded(
                "rule_template.rule_multiline",
                Some(json!({ "index": index + 1 })),
                format!(
                    "第 {} 条规则包含换行，规则必须写成单行 / Rule {} contains a line break; every rule must be a single line",
                    index + 1,
                    index + 1
                ),
            ));
        }
        // 其它控制字符（尤其 `\t`）与 Unicode 行 / 段分隔符（U+2028 / U+2029）
        // 同样可能被某些导出器（Surge / Loon / INI）当成换行或字段注入：
        // 规则只允许单行普通文本，必须在落库前统一拒绝。
        if raw_rule
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
        {
            return Err(AppError::coded(
                "rule_template.rule_control",
                Some(json!({ "index": index + 1 })),
                format!(
                    "第 {} 条规则包含控制字符或行分隔符，只允许单行文本 / Rule {} contains a control character or line separator; only single-line plain text is allowed",
                    index + 1,
                    index + 1
                ),
            ));
        }
        // 语法与策略目标：与渲染共用同一套 `parse_rule`，未知策略直接 400。
        let Some(policy) = subscribe::rule_policy(rule) else {
            return Err(AppError::coded(
                "rule_template.rule_invalid",
                Some(json!({ "index": index + 1, "rule": rule })),
                format!(
                    "第 {} 条规则语法不合法：{}（示例：DOMAIN-SUFFIX,example.com,PROXY 或 MATCH,PROXY）",
                    index + 1,
                    rule
                ),
            ));
        };
        let known = subscribe::builtin_rule_policy(&policy)
            || group_names.contains(&policy.trim().to_ascii_lowercase());
        if !known {
            return Err(AppError::coded(
                "rule_template.unknown_policy",
                Some(json!({ "index": index + 1, "policy": policy, "rule": rule })),
                format!(
                    "第 {} 条规则引用了未知策略「{}」：请使用内置策略（PROXY / DIRECT / REJECT 等）或订阅模板里定义的分组名",
                    index + 1,
                    policy
                ),
            ));
        }
        // 规则模板是全局的：一个规则一旦落库就会下发给所有订阅客户端。任何
        // 会被某个目标的渲染器静默丢弃的规则类型 / 选项都在这里拒绝，避免
        // 「保存 200，但 mihomo / sing-box 的 rules 里没有它」。
        let dropped_by = subscribe::rule_dropped_by_targets(rule);
        if !dropped_by.is_empty() {
            let targets = dropped_by.join(", ");
            return Err(AppError::coded(
                "rule_template.rule_unsupported_by_target",
                Some(json!({
                    "index": index + 1,
                    "rule": rule,
                    "targets": targets,
                })),
                format!(
                    "第 {} 条规则（{rule}）会被以下订阅客户端丢弃：{targets}。规则模板对所有客户端通用，请改用所有客户端都支持的规则类型与选项 / Rule {} ({rule}) would be dropped by these subscription clients: {targets}. Rule templates are shared by all clients, so use a rule type and options supported by every client.",
                    index + 1,
                    index + 1,
                ),
            ));
        }
        rules.push(rule.to_string());
    }

    // Clash 习惯用大写 MATCH；这里严格匹配大写，避免把 `match,PROXY`
    // 这类客户端不认的写法写进配置。
    let last = rules.last().expect("rules 非空已校验");
    if !last.starts_with("MATCH") {
        return Err(AppError::coded(
            "rule_template.last_rule_must_be_match",
            None,
            "最后一条规则必须以大写 MATCH 开头（例如 MATCH,PROXY），否则 Clash 配置没有兜底规则",
        ));
    }

    Ok(rules)
}

/// 名称唯一性预检；`current_id` 是更新时的自身 id（允许保持原名）。
async fn ensure_name_available(
    state: &AppState,
    name: &str,
    current_id: Option<&str>,
) -> AppResult<()> {
    if let Some(existing) = repo::rule_templates::find_by_name(&state.db.pool, name).await? {
        if Some(existing.id.as_str()) != current_id {
            return Err(AppError::coded(
                "rule_template.name_taken",
                Some(json!({ "name": name })),
                format!("规则模板名称「{name}」已存在"),
            ));
        }
    }
    Ok(())
}

/// 并发下仍可能撞唯一索引：把数据库错误翻译成 400 中文，而不是 500。
fn map_name_conflict(error: anyhow::Error) -> AppError {
    if let Some(domain) = AppError::from_domain_chain(&error) {
        return domain;
    }
    if format!("{error:#}").contains("UNIQUE constraint failed: rule_templates.name") {
        AppError::coded("rule_template.name_taken", None, "规则模板名称已存在")
    } else {
        AppError::Internal(error)
    }
}

pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let items = repo::rule_templates::list(&state.db.pool).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateRuleTemplate {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub rules: Vec<String>,
    #[serde(default)]
    pub is_default: bool,
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateRuleTemplate>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let name = normalize_name(&req.name)?;
    let groups = subscription_group_names(&state).await?;
    let rules = validate_rules(req.rules, &groups)?;
    ensure_name_available(&state, &name, None).await?;

    let template = repo::rule_templates::create(
        &state.db.pool,
        NewRuleTemplate {
            name,
            description: normalize_description(req.description, ""),
            rules,
            is_default: req.is_default,
        },
    )
    .await
    .map_err(map_name_conflict)?;

    crate::audit::record(
        &state,
        &user.0,
        "rule_template.create",
        &template.id,
        json!({
            "name": &template.name,
            "rule_count": template.rules.len(),
            "is_default": template.is_default,
        }),
    )
    .await;

    Ok(Json(json!({ "template": template })))
}

#[derive(Deserialize)]
pub struct UpdateRuleTemplateBody {
    pub name: Option<String>,
    pub description: Option<String>,
    pub rules: Option<Vec<String>>,
    pub is_default: Option<bool>,
}

pub async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateRuleTemplateBody>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if req.name.is_none()
        && req.description.is_none()
        && req.rules.is_none()
        && req.is_default.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供一个可更新字段",
        ));
    }

    let name = match req.name.as_deref() {
        Some(raw) => Some(normalize_name(raw)?),
        None => None,
    };
    if let Some(name) = &name {
        ensure_name_available(&state, name, Some(&id)).await?;
    }
    let rules = match req.rules {
        Some(raw) => {
            let groups = subscription_group_names(&state).await?;
            Some(validate_rules(raw, &groups)?)
        }
        None => None,
    };

    let before = repo::rule_templates::find_by_id(&state.db.pool, &id).await?;
    let template = repo::rule_templates::update(
        &state.db.pool,
        &id,
        UpdateRuleTemplate {
            name,
            // 显式传空串 = 清空说明；未传 = 不动。
            description: req.description.map(|value| value.trim().to_string()),
            rules,
            is_default: req.is_default,
        },
    )
    .await
    .map_err(map_name_conflict)?
    .ok_or_else(|| AppError::not_found("rule_template.not_found", None, "资源不存在"))?;

    let changes = crate::audit::diff(vec![
        (
            "name",
            json!(before.as_ref().map(|item| &item.name)),
            json!(&template.name),
        ),
        (
            "description",
            json!(before.as_ref().map(|item| &item.description)),
            json!(&template.description),
        ),
        (
            "rule_count",
            json!(before.as_ref().map(|item| item.rules.len())),
            json!(template.rules.len()),
        ),
        (
            "is_default",
            json!(before.as_ref().map(|item| item.is_default)),
            json!(template.is_default),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "rule_template.update",
        &template.id,
        json!({
            "changes": changes,
            "rules": &template.rules,
        }),
    )
    .await;

    Ok(Json(json!({ "template": template })))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let template = repo::rule_templates::find_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("rule_template.not_found", None, "资源不存在"))?;
    match repo::rule_templates::delete(&state.db.pool, &id).await? {
        DeleteOutcome::Deleted => {}
        DeleteOutcome::NotFound => {
            return Err(AppError::not_found(
                "rule_template.not_found",
                None,
                "资源不存在",
            ))
        }
        DeleteOutcome::IsDefault => {
            return Err(AppError::coded(
                "rule_template.default_undeletable",
                None,
                "默认规则模板不能删除，请先把其它模板设为默认",
            ))
        }
    }

    crate::audit::record(
        &state,
        &user.0,
        "rule_template.delete",
        &id,
        json!({
            "name": &template.name,
            "rule_count": template.rules.len(),
        }),
    )
    .await;

    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::repo::users::NewUser;
    use pierwave_domain::Db;

    async fn setup() -> (Router, AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = repo::users::create(
            &db.pool,
            NewUser {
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

    async fn list_templates(app: &Router, cookie: &str) -> Vec<Value> {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::GET,
            "/api/v1/rule-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        body["items"].as_array().unwrap().clone()
    }

    fn template_by_name(items: &[Value], name: &str) -> Value {
        items
            .iter()
            .find(|item| item["name"] == name)
            .unwrap_or_else(|| panic!("找不到模板 {name}：{items:?}"))
            .clone()
    }

    fn rule_list(value: &Value) -> Vec<String> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| rule.as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn migration_seeds_default_template_identical_to_legacy_rules() {
        let (app, _state, cookie) = setup().await;
        let items = list_templates(&app, &cookie).await;

        assert_eq!(items.len(), 1, "迁移只应有一条初始数据：{items:?}");
        let item = &items[0];
        assert_eq!(item["name"], "默认");
        assert_eq!(item["description"], "大陆直连，其余走代理");
        assert_eq!(
            rule_list(&item["rules"]),
            vec!["GEOIP,CN,DIRECT", "MATCH,PROXY"]
        );
        assert_eq!(item["is_default"], true);
        assert_eq!(item["created_at"], 0);
        assert_eq!(item["updated_at"], 0);
    }

    #[tokio::test]
    async fn crud_flow_keeps_exactly_one_default_and_protects_it_from_delete() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({
                "name": "全局代理",
                "description": "先代理后直连",
                "rules": ["DOMAIN-SUFFIX,example.com,PROXY", "MATCH,PROXY"],
                "is_default": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {created}");
        let custom_a = created["template"]["id"].as_str().unwrap().to_string();
        assert_eq!(created["template"]["is_default"], true);
        assert_eq!(created["template"]["rules"].as_array().unwrap().len(), 2);

        // 设新默认后旧的默认必须被清 0，列表里的默认排在最前。
        let items = list_templates(&app, &cookie).await;
        let seeded = template_by_name(&items, "默认");
        assert_eq!(seeded["is_default"], false, "旧默认应被清掉：{items:?}");
        assert_eq!(template_by_name(&items, "全局代理")["is_default"], true);
        assert_eq!(
            items
                .iter()
                .filter(|item| item["is_default"] == true)
                .count(),
            1
        );
        assert_eq!(items[0]["name"], "全局代理", "默认模板应排最前");

        // 再建一个普通模板，然后把它设为默认：默认仍然只有一个。
        let (status, created_b) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({
                "name": "直连优先",
                "rules": ["MATCH,DIRECT"],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {created_b}");
        let custom_b = created_b["template"]["id"].as_str().unwrap().to_string();
        assert_eq!(created_b["template"]["is_default"], false);

        let (status, patched) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{custom_b}"),
            Some(json!({
                "name": "直连优先",
                "description": "全部直连",
                "rules": ["DOMAIN-SUFFIX,corp.example,DIRECT", "MATCH,DIRECT"],
                "is_default": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {patched}");
        assert_eq!(patched["template"]["description"], "全部直连");
        assert_eq!(
            rule_list(&patched["template"]["rules"]),
            vec!["DOMAIN-SUFFIX,corp.example,DIRECT", "MATCH,DIRECT"]
        );

        let items = list_templates(&app, &cookie).await;
        assert_eq!(template_by_name(&items, "直连优先")["is_default"], true);
        assert_eq!(
            template_by_name(&items, "全局代理")["is_default"],
            false,
            "第二次设默认也要清掉上一个"
        );
        assert_eq!(
            items
                .iter()
                .filter(|item| item["is_default"] == true)
                .count(),
            1
        );

        // 默认模板不可删；非默认可以。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/rule-templates/{custom_b}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("默认"),
            "unexpected: {body}"
        );

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/rule-templates/{custom_a}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "非默认模板应可删除");

        let seeded = template_by_name(&list_templates(&app, &cookie).await, "默认");
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/rule-templates/{}", seeded["id"].as_str().unwrap()),
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "被顶替后的初始模板已不是默认，可删除"
        );

        let items = list_templates(&app, &cookie).await;
        assert_eq!(items.len(), 1, "只剩当前的默认模板：{items:?}");
        assert_eq!(items[0]["name"], "直连优先");

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            "/api/v1/rule-templates/does-not-exist",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn rule_validation_rejects_empty_missing_match_and_too_long() {
        let (app, _state, cookie) = setup().await;
        let seeded_id = list_templates(&app, &cookie).await[0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let cases = [
            (
                json!({"name": "空规则", "rules": []}),
                "不能为空",
                "rule_template.rules_empty",
            ),
            (
                json!({"name": "没有兜底", "rules": ["GEOIP,CN,DIRECT"]}),
                "MATCH",
                "rule_template.last_rule_must_be_match",
            ),
            (
                json!({"name": "小写 match", "rules": ["match,PROXY"]}),
                "MATCH",
                "rule_template.last_rule_must_be_match",
            ),
            (
                json!({"name": "超长规则", "rules": ["A".repeat(MAX_RULE_CHARS + 1), "MATCH,PROXY"]}),
                "200",
                "rule_template.rule_too_long",
            ),
            (
                json!({"name": "", "rules": ["MATCH,PROXY"]}),
                "名称不能为空",
                "rule_template.name_required",
            ),
            (
                json!({
                    "name": "换行注入",
                    "rules": [
                        "DOMAIN-SUFFIX,example.com,DIRECT\n[Script]\nscript = malicious",
                        "MATCH,PROXY"
                    ]
                }),
                "换行",
                "rule_template.rule_multiline",
            ),
            (
                json!({
                    "name": "制表符注入",
                    "rules": ["DOMAIN-SUFFIX,exa\tmple.com,DIRECT", "MATCH,PROXY"]
                }),
                "控制字符",
                "rule_template.rule_control",
            ),
            (
                json!({
                    "name": "尾部制表符注入",
                    "rules": ["MATCH,PROXY\t"]
                }),
                "控制字符",
                "rule_template.rule_control",
            ),
            (
                json!({
                    "name": "垂直制表符注入",
                    "rules": ["DOMAIN-SUFFIX,exa\u{000b}mple.com,DIRECT", "MATCH,PROXY"]
                }),
                "控制字符",
                "rule_template.rule_control",
            ),
            (
                json!({
                    "name": "Unicode 行分隔符注入",
                    "rules": ["DOMAIN-SUFFIX,exa\u{2028}mple.com,DIRECT", "MATCH,PROXY"]
                }),
                "行分隔符",
                "rule_template.rule_control",
            ),
            (
                json!({
                    "name": "Unicode 段分隔符注入",
                    "rules": ["DOMAIN-SUFFIX,exa\u{2029}mple.com,DIRECT", "MATCH,PROXY"]
                }),
                "行分隔符",
                "rule_template.rule_control",
            ),
        ];
        for (body, expected, expected_code) in cases {
            let (status, value) = request(
                &app,
                Some(&cookie),
                Method::POST,
                "/api/v1/rule-templates",
                Some(body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "body={body} value={value}");
            assert!(
                value["error"].as_str().unwrap().contains(expected),
                "body={body} value={value}"
            );
            assert_eq!(value["code"], expected_code, "body={body} value={value}");
        }

        // PATCH 同样走校验。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{seeded_id}"),
            Some(json!({"rules": ["GEOIP,CN,DIRECT"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(value["error"].as_str().unwrap().contains("MATCH"));
    }

    #[tokio::test]
    async fn unknown_rule_policy_is_400_until_a_subscription_template_defines_it() {
        let (app, _state, cookie) = setup().await;
        let uri = "/api/v1/rule-templates";

        // 不存在的策略（没有任何订阅模板定义「香港」组）必须拒绝。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            uri,
            Some(json!({"name": "坏策略", "rules": ["MATCH,香港"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "rule_template.unknown_policy");
        assert!(value["error"].as_str().unwrap().contains("香港"), "{value}");
        assert_eq!(value["params"]["policy"], "香港");

        // MATCH 与普通规则走同一校验；内置策略与合法语法照常放行。
        for (index, rules) in [
            json!(["DOMAIN-SUFFIX,example.com,REJECT", "MATCH,DIRECT"]),
            json!(["IP-CIDR,10.0.0.0/8,DIRECT,no-resolve", "MATCH,PROXY"]),
            json!(["GEOIP,CN,DIRECT", "MATCH,DIRECT"]),
        ]
        .into_iter()
        .enumerate()
        {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                uri,
                Some(json!({"name": format!("builtin-ok-{index}"), "rules": rules})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }

        // 语法不合法的规则（缺目标策略）给 rule_invalid，不是静默保存。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            uri,
            Some(json!({"name": "缺策略", "rules": ["MATCH"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "rule_template.rule_invalid");

        // 订阅模板定义组名之后，「香港」成为已知策略。
        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/subscription-templates",
            Some(json!({
                "name": "含香港组",
                "groups": [{"name": "香港", "type": "select", "filters": [{}]}]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            uri,
            Some(json!({"name": "自定义策略", "rules": ["DOMAIN-SUFFIX,hk.example,香港", "MATCH,香港"]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        assert_eq!(value["template"]["rules"][1], "MATCH,香港");

        // PATCH 也校验；改成未知策略返回 400。
        let id = value["template"]["id"].as_str().unwrap();
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{id}"),
            Some(json!({"rules": ["MATCH,DIRECT"]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{id}"),
            Some(json!({"rules": ["MATCH,不存在的组"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "rule_template.unknown_policy");
    }

    #[tokio::test]
    async fn rule_kinds_dropped_by_any_target_are_rejected_not_saved_silently() {
        let (app, _state, cookie) = setup().await;
        let uri = "/api/v1/rule-templates";

        for (kind_rule, clients) in [
            ("GEOSITE,cn,DIRECT", ["mihomo", "singbox", "singbox-full"]),
            ("DST-PORT,443,DIRECT", ["mihomo", "singbox", "singbox-full"]),
        ] {
            let (status, value) = request(
                &app,
                Some(&cookie),
                Method::POST,
                uri,
                Some(json!({
                    "name": format!("unsupported-{}", kind_rule.split(',').next().unwrap()),
                    "rules": ["DOMAIN-SUFFIX,example.com,PROXY", kind_rule, "MATCH,PROXY"],
                })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
            assert_eq!(
                value["code"], "rule_template.rule_unsupported_by_target",
                "{value}"
            );
            assert_eq!(
                value["params"]["index"], 2,
                "必须指出被丢的是第几条：{value}"
            );
            assert_eq!(value["params"]["rule"], kind_rule, "{value}");
            let targets = value["params"]["targets"].as_str().unwrap();
            for client in clients {
                assert!(
                    targets.contains(client),
                    "targets={targets} client={client}"
                );
            }
            // 后端原文本身也要中英双语，避免英文界面回落到中文。
            let error = value["error"].as_str().unwrap();
            assert!(error.contains("所有客户端"), "{error}");
            assert!(error.contains("all clients"), "{error}");
        }

        // PATCH 同样拒绝，不能借「只改规则」绕过。
        let seeded_id = list_templates(&app, &cookie).await[0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{seeded_id}"),
            Some(json!({"rules": ["GEOSITE,cn,DIRECT", "MATCH,PROXY"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "rule_template.rule_unsupported_by_target");
        assert_eq!(value["params"]["index"], 1);

        // non-IP 规则上的 no-resolve 也会被 INI 渲染器丢掉，同样拒绝。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "domain-no-resolve",
                "rules": ["DOMAIN-SUFFIX,example.com,DIRECT,no-resolve", "MATCH,PROXY"],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(value["code"], "rule_template.rule_unsupported_by_target");

        // 所有客户端都支持的规则仍然正常保存（IP 上的 no-resolve 合法）。
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            uri,
            Some(json!({
                "name": "all-targets-ok",
                "rules": [
                    "DOMAIN-SUFFIX,example.com,DIRECT",
                    "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
                    "GEOIP,CN,DIRECT",
                    "MATCH,PROXY"
                ],
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
    }

    #[tokio::test]
    async fn legacy_templates_with_dropped_kinds_still_read_and_render_unchanged() {
        let (app, state, cookie) = setup().await;
        // 旧模板可以直接存在库里（升级前保存过）；GET 不应因新校验而失败。
        let legacy = repo::rule_templates::create(
            &state.db.pool,
            NewRuleTemplate {
                name: "旧模板（含 GEOSITE）".into(),
                description: String::new(),
                rules: vec![
                    "GEOSITE,cn,DIRECT".into(),
                    "DST-PORT,443,DIRECT".into(),
                    "MATCH,PROXY".into(),
                ],
                is_default: false,
            },
        )
        .await
        .unwrap();
        let items = list_templates(&app, &cookie).await;
        let found = template_by_name(&items, "旧模板（含 GEOSITE）");
        assert_eq!(found["id"], legacy.id, "旧模板必须仍可读取");
        assert_eq!(
            rule_list(&found["rules"]),
            vec!["GEOSITE,cn,DIRECT", "DST-PORT,443,DIRECT", "MATCH,PROXY"]
        );

        // 保存同一份旧内容时必须得到明确 400，而不是 200 后再丢规则。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{}", legacy.id),
            Some(json!({"description": "触碰一下"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "只改说明不重新校验规则：{body}");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{}", legacy.id),
            Some(json!({"rules": ["GEOSITE,cn,DIRECT", "MATCH,PROXY"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "rule_template.rule_unsupported_by_target");
    }

    #[tokio::test]
    async fn duplicate_name_is_400_on_create_and_update() {
        let (app, _state, cookie) = setup().await;

        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({"name": "默认", "rules": ["MATCH,PROXY"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(value["error"].as_str().unwrap().contains("已存在"));

        let (_, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({"name": "另一个", "rules": ["MATCH,DIRECT"]})),
        )
        .await;
        let id = created["template"]["id"].as_str().unwrap();
        let (status, value) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{id}"),
            Some(json!({"name": "默认"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(value["error"].as_str().unwrap().contains("已存在"));

        // 更新时保持原名是允许的（不能把自己当成冲突）。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{id}"),
            Some(json!({"name": "另一个", "description": "改了说明"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn non_admin_cannot_manage_rule_templates() {
        let (app, state, _cookie) = setup().await;
        let user = repo::users::create(
            &state.db.pool,
            NewUser {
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
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/rule-templates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({"name": "越权", "rules": ["MATCH,PROXY"]})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    /// 默认模板可以切换，但不能把最后一个默认取消成「全站无默认」。
    #[tokio::test]
    async fn updating_cannot_unset_the_last_default_template() {
        let (app, _state, cookie) = setup().await;
        let items = list_templates(&app, &cookie).await;
        let default = items
            .iter()
            .find(|item| item["is_default"] == true)
            .expect("迁移必须有一个默认模板")
            .clone();
        let default_id = default["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{default_id}"),
            Some(json!({ "is_default": false })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "rule_template.default_required", "{body}");
        assert!(
            body["error"]
                .as_str()
                .unwrap()
                .contains("至少需要保留一个默认"),
            "{body}"
        );
        let items = list_templates(&app, &cookie).await;
        assert_eq!(
            items
                .iter()
                .filter(|item| item["is_default"] == true)
                .count(),
            1,
            "拒绝后默认模板必须原样保留：{items:?}"
        );
        assert_eq!(template_by_name(&items, "默认")["is_default"], true);

        // 创建新的默认仍正常切换。
        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({
                "name": "新默认",
                "rules": ["MATCH,DIRECT"],
                "is_default": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let new_default_id = created["template"]["id"].as_str().unwrap().to_string();
        let items = list_templates(&app, &cookie).await;
        assert_eq!(template_by_name(&items, "默认")["is_default"], false);
        assert_eq!(template_by_name(&items, "新默认")["is_default"], true);

        // 切换后取消新默认也同样是拒绝（它现在是唯一默认）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{new_default_id}"),
            Some(json!({ "is_default": false })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "rule_template.default_required", "{body}");

        // 设另一个普通模板为默认：仍只保留一个默认且请求成功。
        let (status, created) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/rule-templates",
            Some(json!({ "name": "备用", "rules": ["MATCH,PROXY"] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let backup_id = created["template"]["id"].as_str().unwrap().to_string();
        let (status, patched) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/rule-templates/{backup_id}"),
            Some(json!({ "is_default": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["template"]["is_default"], true);
    }
}
