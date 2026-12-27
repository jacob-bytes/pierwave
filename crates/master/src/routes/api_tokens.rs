//! 作用域化 API Token：列表、创建（明文只返回一次）、吊销。
//!
//! 路由挂载见 `crate::app`；鉴权中间件见 `crate::auth::api_token_middleware`。
//! 明细/审计都只出现名称、scope 与时间戳，**不出现明文、哈希**。

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::repo;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct CreateApiTokenRequest {
    pub name: String,
    #[serde(default)]
    pub scope: Option<String>,
    /// Unix 秒；`null` / 缺省 = 永久有效。
    #[serde(default)]
    pub expires_at: Option<i64>,
}

/// `GET /api/v1/api-tokens`：包含已吊销/已过期行的管理列表。
///
/// `ApiToken` 的 `token_hash` 带 `#[serde(skip)]`，所以即使有人误加字段，
/// 哈希也不会出现在响应里。
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_full_admin()?;
    let items = repo::api_tokens::list(&state.db.pool).await?;
    Ok(Json(json!({ "items": items })))
}

/// `POST /api/v1/api-tokens`：创建并**仅此一次**返回 `token` 明文。
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(body): Json<CreateApiTokenRequest>,
) -> AppResult<Json<Value>> {
    user.require_full_admin()?;

    let name = normalize_name(&body.name)?;
    let scope = normalize_scope(body.scope.as_deref())?;
    let expires_at = validate_expires_at(body.expires_at)?;

    // 新 token 归属创建者：Cookie 会话取当前管理员，admin scope token 取原
    // token 的属主（这样通过 token 创建的 token 仍随同一个账号的改密/停用
    // 被吊销）。无属主旧 token 无法推导创建者，只能继续创建无属主 token。
    let owner_user_id = user.creator_user_id().map(str::to_string);
    let (row, plaintext) = repo::api_tokens::create_owned(
        &state.db.pool,
        &name,
        scope,
        expires_at,
        owner_user_id.as_deref(),
    )
    .await?;

    // 审计只记录 id / 名称 / scope / 过期时间 / 属主；明文与哈希一律不落 detail。
    crate::audit::record(
        &state,
        &user.0,
        "api_token.create",
        &row.id,
        json!({
            "name": row.name,
            "scope": row.scope,
            "expires_at": row.expires_at,
            "owner_user_id": row.owner_user_id,
        }),
    )
    .await;

    Ok(Json(json!({
        // 唯一一次出现明文的地方。前端只允许在创建成功对话框里展示。
        "token": plaintext,
        "item": row,
    })))
}

/// `DELETE /api/v1/api-tokens/{id}`：吊销（幂等）。
pub async fn revoke(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_full_admin()?;

    let row = repo::api_tokens::get(&state.db.pool, &id)
        .await?
        .ok_or_else(|| {
            AppError::not_found(
                "api_token.not_found",
                None,
                "API Token 不存在 / API token not found",
            )
        })?;
    let changed = repo::api_tokens::revoke(&state.db.pool, &id).await?;

    if changed {
        crate::audit::record(
            &state,
            &user.0,
            "api_token.revoke",
            &row.id,
            json!({ "name": row.name, "scope": row.scope }),
        )
        .await;
    }

    Ok(Json(json!({ "ok": true, "changed": changed })))
}

/// `POST /api/v1/api-tokens/revoke-unowned`：一次吊销全部无属主旧 token。
///
/// 无属主旧 token（迁移 0090 之前创建，`owner_user_id IS NULL`）无法随账号
/// 改密 / 停用自动吊销；管理员确认后可以用这个操作统一清理。**含 read 与
/// admin scope**：清理后合法集成需要重新创建 token（新 token 会绑定属主）。
/// 幂等：返回实际从「有效」变为「吊销」的行数，0 不写审计。
pub async fn revoke_unowned(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_full_admin()?;
    let changed = repo::api_tokens::revoke_all_unowned(&state.db.pool).await?;
    if changed > 0 {
        crate::audit::record(
            &state,
            &user.0,
            "api_token.revoke_unowned",
            "api_tokens",
            json!({ "count": changed }),
        )
        .await;
    }
    Ok(Json(json!({ "ok": true, "changed": changed })))
}

fn normalize_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > repo::api_tokens::MAX_NAME_CHARS {
        return Err(AppError::coded(
            "api_token.name_invalid",
            Some(json!({ "max": repo::api_tokens::MAX_NAME_CHARS })),
            format!(
                "名称需在 1-{} 个字符之间 / name must be 1-{} characters",
                repo::api_tokens::MAX_NAME_CHARS,
                repo::api_tokens::MAX_NAME_CHARS
            ),
        ));
    }
    if name.chars().any(|character| character.is_control()) {
        return Err(AppError::coded(
            "api_token.name_invalid",
            Some(json!({ "max": repo::api_tokens::MAX_NAME_CHARS })),
            "名称不能包含控制字符 / name cannot contain control characters",
        ));
    }
    Ok(name.to_string())
}

fn normalize_scope(raw: Option<&str>) -> AppResult<&'static str> {
    match raw.map(str::trim).filter(|scope| !scope.is_empty()) {
        None => Ok(repo::api_tokens::SCOPE_READ),
        Some(scope) if scope == repo::api_tokens::SCOPE_READ => Ok(repo::api_tokens::SCOPE_READ),
        Some(scope) if scope == repo::api_tokens::SCOPE_ADMIN => Ok(repo::api_tokens::SCOPE_ADMIN),
        Some(_) => Err(AppError::coded(
            "api_token.scope_invalid",
            Some(json!({
                "allowed": [repo::api_tokens::SCOPE_READ, repo::api_tokens::SCOPE_ADMIN]
            })),
            "scope 只能是 read 或 admin / scope must be read or admin",
        )),
    }
}

/// 过期时间必须是未来时间；`None` = 永久。为了避免「刚创建就过期」的
/// 边界抖动，允许等于当前秒 + 1 以上。
fn validate_expires_at(raw: Option<i64>) -> AppResult<Option<i64>> {
    let Some(expires_at) = raw else {
        return Ok(None);
    };
    if expires_at <= repo::now() {
        return Err(AppError::coded(
            "api_token.expires_at_invalid",
            Some(json!({ "now": repo::now() })),
            "过期时间必须晚于当前时间 / expires_at must be in the future",
        ));
    }
    Ok(Some(expires_at))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_and_scope_are_normalized() {
        assert_eq!(normalize_name("  CI token  ").unwrap(), "CI token");
        assert_eq!(normalize_scope(None).unwrap(), "read");
        assert_eq!(normalize_scope(Some(" read ")).unwrap(), "read");
        assert_eq!(normalize_scope(Some("admin")).unwrap(), "admin");
        assert!(normalize_scope(Some("write")).is_err());
        assert!(normalize_name("").is_err());
        assert!(normalize_name(&"x".repeat(repo::api_tokens::MAX_NAME_CHARS + 1)).is_err());
    }

    #[test]
    fn expiry_must_be_in_the_future() {
        assert_eq!(validate_expires_at(None).unwrap(), None);
        assert!(validate_expires_at(Some(repo::now() - 1)).is_err());
        assert!(validate_expires_at(Some(repo::now() + 3600)).is_ok());
    }
}

#[cfg(test)]
mod http_tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::Value;
    use tower::ServiceExt;

    use pierwave_domain::Db;

    #[derive(Clone, Copy)]
    enum Auth<'a> {
        Cookie(&'a str),
        Bearer(&'a str),
        None,
    }

    async fn setup() -> (Router, AppState, String) {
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
        let (session, _) = repo::sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={session}", crate::auth::SESSION_COOKIE),
        )
    }

    /// 建一个指定角色的用户并直接签发会话（测试里不经过登录限流）。
    async fn user_with_cookie(state: &AppState, username: &str, role: &str) -> (String, String) {
        let user = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: username.into(),
                password: "password123".into(),
                role: role.into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (session, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        (
            user.id,
            format!("{}={session}", crate::auth::SESSION_COOKIE),
        )
    }

    async fn request(
        app: &Router,
        auth: Auth<'_>,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value, axum::http::HeaderMap) {
        let mut builder = Request::builder().method(method).uri(uri);
        match auth {
            Auth::Cookie(cookie) => {
                builder = builder.header(header::COOKIE, cookie);
            }
            Auth::Bearer(token) => {
                builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
            }
            Auth::None => {}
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
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, value, headers)
    }

    async fn create_token(
        app: &Router,
        cookie: &str,
        name: &str,
        scope: &str,
        expires_at: Option<i64>,
    ) -> (String, String) {
        let (status, body, _) = request(
            app,
            Auth::Cookie(cookie),
            Method::POST,
            "/api/v1/api-tokens",
            Some(json!({ "name": name, "scope": scope, "expires_at": expires_at })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        (
            body["token"].as_str().unwrap().to_string(),
            body["item"]["id"].as_str().unwrap().to_string(),
        )
    }

    async fn assert_token_revoked(
        app: &Router,
        state: &AppState,
        id: &str,
        token: &str,
        context: &str,
    ) {
        let (status, body, _) = request(
            app,
            Auth::Bearer(token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{context}: {body}");
        assert_eq!(body["code"], "api_token.invalid", "{context}: {body}");
        let row = repo::api_tokens::get(&state.db.pool, id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.revoked_at.is_some(), "{context}: token 必须落库吊销");
    }

    async fn assert_token_active(
        app: &Router,
        state: &AppState,
        id: &str,
        token: &str,
        context: &str,
    ) {
        let (status, body, _) = request(
            app,
            Auth::Bearer(token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{context}: {body}");
        let row = repo::api_tokens::get(&state.db.pool, id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.revoked_at.is_none(), "{context}: token 不应被误伤");
    }

    /// 核心断言：创建返回一次明文；列表不出现明文/哈希；库里只有哈希。
    #[tokio::test]
    async fn create_returns_plaintext_once_but_list_and_db_never_do() {
        let (app, state, cookie) = setup().await;
        let (plaintext, id) = create_token(&app, &cookie, " CI ", "read", None).await;
        assert!(plaintext.starts_with("pwt_"), "token 前缀必须是 pwt_");
        assert_eq!(plaintext.len(), 4 + 64, "pwt_ + 32 字节 hex");

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::GET,
            "/api/v1/api-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let rendered = body.to_string();
        assert!(!rendered.contains(&plaintext), "列表不能出现明文");
        assert!(!rendered.contains("token_hash"), "列表不能出现哈希字段");
        assert_eq!(body["items"][0]["name"], "CI", "名称应 trim");
        assert_eq!(body["items"][0]["scope"], "read");
        assert_eq!(body["items"][0]["id"], id);
        assert!(body["items"][0]["last_used_at"].is_null());
        assert!(body["items"][0]["revoked_at"].is_null());

        let stored: String = sqlx::query_scalar("SELECT token_hash FROM api_tokens WHERE id = ?")
            .bind(&id)
            .fetch_one(&state.db.pool)
            .await
            .unwrap();
        assert_eq!(
            stored,
            pierwave_domain::password::sha256_hex(&plaintext),
            "落库必须是 SHA-256(明文)"
        );
        assert_ne!(stored, plaintext);
    }

    #[tokio::test]
    async fn revoked_token_is_rejected_and_revoke_is_idempotent() {
        let (app, _state, cookie) = setup().await;
        let (plaintext, id) = create_token(&app, &cookie, "revoked", "read", None).await;

        // 吊销前能用。
        let (status, _, _) = request(
            &app,
            Auth::Bearer(&plaintext),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::DELETE,
            &format!("/api/v1/api-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["changed"], true);

        // 再吊销一次：幂等，不重复写审计时间。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::DELETE,
            &format!("/api/v1/api-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["changed"], false);

        let (status, body, _) = request(
            &app,
            Auth::Bearer(&plaintext),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "api_token.invalid");
    }

    #[tokio::test]
    async fn expired_token_is_rejected() {
        let (app, state, _cookie) = setup().await;
        // 绕过路由校验直接建一个过期 token：鉴权必须拒绝。
        let (row, plaintext) =
            repo::api_tokens::create(&state.db.pool, "expired", "read", Some(repo::now() - 10))
                .await
                .unwrap();
        assert!(row.expires_at.unwrap() < repo::now());

        let (status, body, _) = request(
            &app,
            Auth::Bearer(&plaintext),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "api_token.invalid");
    }

    #[tokio::test]
    async fn read_scope_cannot_write_but_admin_scope_can() {
        let (app, _state, cookie) = setup().await;
        let (read_token, _) = create_token(&app, &cookie, "read", "read", None).await;
        let (admin_token, _) = create_token(&app, &cookie, "admin", "admin", None).await;

        // read scope：白名单内的 GET 通过，写接口 403 read_only。
        let (status, _, _) = request(
            &app,
            Auth::Bearer(&read_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "read scope 应能读健康检查");

        let (status, body, _) = request(
            &app,
            Auth::Bearer(&read_token),
            Method::POST,
            "/api/v1/api-tokens",
            Some(json!({ "name": "nope", "scope": "read" })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["code"], "api_token.read_only");

        // 路由规则原子重排同样属于写接口：read scope 必须在进入 handler 前拒绝。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&read_token),
            Method::PATCH,
            "/api/v1/servers/any/routing-rules/reorder",
            Some(json!({"items": [{"id": "any", "sort_order": 0}]})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["code"], "api_token.read_only");

        // 「仅管理员」的 token 管理：read scope 连列表都不行。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&read_token),
            Method::GET,
            "/api/v1/api-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["code"], "api_token.sensitive_endpoint");

        // admin scope 等同管理员：可以创建、可以改设置。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::POST,
            "/api/v1/api-tokens",
            Some(json!({ "name": "from-admin-token", "scope": "read" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "panel_name": "token-write" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "token-write");
    }

    #[tokio::test]
    async fn rate_limit_returns_429_with_retry_after() {
        let (app, state, cookie) = setup().await;
        let (token, _) = create_token(&app, &cookie, "limited", "read", None).await;
        state.api_token_throttle.set_limit(2);

        for _ in 0..2 {
            let (status, _, _) = request(
                &app,
                Auth::Bearer(&token),
                Method::GET,
                "/api/v1/health",
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, body, headers) = request(
            &app,
            Auth::Bearer(&token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "api_token.rate_limited");
        assert!(
            headers.get(header::RETRY_AFTER).is_some(),
            "429 必须带 Retry-After"
        );
    }

    #[tokio::test]
    async fn last_used_at_is_buffered_then_flushed() {
        let (app, state, cookie) = setup().await;
        let (token, id) = create_token(&app, &cookie, "usage", "read", None).await;

        let (status, _, _) = request(
            &app,
            Auth::Bearer(&token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state.api_token_usage.pending(), 1, "热路径只写内存");
        assert!(
            repo::api_tokens::get(&state.db.pool, &id)
                .await
                .unwrap()
                .unwrap()
                .last_used_at
                .is_none(),
            "请求返回时还没写库"
        );

        assert_eq!(
            state.api_token_usage.flush(&state.db.pool).await.unwrap(),
            1
        );
        let row = repo::api_tokens::get(&state.db.pool, &id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.last_used_at.is_some(), "flush 后应写回 last_used_at");
    }

    #[tokio::test]
    async fn audit_entries_never_contain_the_plaintext() {
        let (app, state, cookie) = setup().await;
        let (plaintext, id) = create_token(&app, &cookie, "audited", "admin", None).await;
        let (status, _, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::DELETE,
            &format!("/api/v1/api-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let page = repo::audit::page(&state.db.pool, &repo::audit::Filter::default(), None, 50)
            .await
            .unwrap();
        let create = page
            .items
            .iter()
            .find(|entry| entry.action == "api_token.create")
            .expect("必须有 api_token.create 审计");
        let revoke = page
            .items
            .iter()
            .find(|entry| entry.action == "api_token.revoke")
            .expect("必须有 api_token.revoke 审计");
        let hash = pierwave_domain::password::sha256_hex(&plaintext);
        for entry in [create, revoke] {
            let rendered = entry
                .detail
                .as_ref()
                .map(Value::to_string)
                .unwrap_or_default();
            assert!(!rendered.contains(&plaintext), "审计不能有明文：{rendered}");
            assert!(!rendered.contains(&hash), "审计不能有哈希：{rendered}");
            assert!(
                rendered.contains("audited"),
                "审计应带名称便于追溯：{rendered}"
            );
        }
    }

    /// 敏感路径的集中名单：read scope 一律 403 `api_token.sensitive_endpoint`。
    #[tokio::test]
    async fn read_scope_is_denied_on_sensitive_get_paths() {
        let (app, state, cookie) = setup().await;
        let (read_token, _) = create_token(&app, &cookie, "read-sensitive", "read", None).await;
        let (server, _) = repo::servers::create(&state.db.pool, "hk", "10.0.0.1", "external")
            .await
            .unwrap();
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            std::slice::from_ref(&server.id),
            "0.13.4",
            true,
            1,
        )
        .await
        .unwrap();
        let paths = [
            "/api/v1/backup".to_string(),
            "/api/v1/backup/info".to_string(),
            "/api/v1/backup/remote".to_string(),
            "/api/v1/certificates".to_string(),
            "/api/v1/audit".to_string(),
            "/api/v1/settings".to_string(),
            "/api/v1/api-tokens".to_string(),
            "/api/v1/servers".to_string(),
            "/api/v1/nodes".to_string(),
            "/api/v1/chains".to_string(),
            "/api/v1/chain-templates".to_string(),
            "/api/v1/users".to_string(),
            "/api/v1/subscriptions".to_string(),
            format!("/api/v1/agent-upgrades/batches/{}", batch.id),
            format!("/api/v1/servers/{}/nodes", server.id),
            format!("/api/v1/servers/{}/outbounds", server.id),
            format!("/api/v1/servers/{}/routing-rules", server.id),
            format!("/api/v1/servers/{}/forwards", server.id),
        ];
        for path in paths {
            let (status, body, _) =
                request(&app, Auth::Bearer(&read_token), Method::GET, &path, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{path} 必须对 read scope 返回 403：{body}"
            );
            assert_eq!(
                body["code"], "api_token.sensitive_endpoint",
                "{path}: {body}"
            );
        }
    }

    /// 名单边界：前缀不能误伤相邻路径。
    #[test]
    fn sensitive_path_matching_respects_segment_boundaries() {
        assert!(crate::auth::is_sensitive_read_path("/api/v1/backup"));
        assert!(crate::auth::is_sensitive_read_path("/api/v1/backup/info"));
        assert!(crate::auth::is_sensitive_read_path(
            "/api/v1/servers/abc/nodes"
        ));
        assert!(crate::auth::is_sensitive_read_path(
            "/api/v1/chain-templates"
        ));
        assert!(crate::auth::is_sensitive_read_path("/api/v1/routing-rules"));
        assert!(crate::auth::is_sensitive_read_path(
            "/api/v1/servers/abc/routing-rules/reorder"
        ));
        assert!(crate::auth::is_sensitive_read_path(
            "/api/v1/agent-upgrades/batches/abc"
        ));
        // 纵深名单不含批次列表；read scope 的实际策略是 allowlist（只允许
        // health/public status），所以 middleware 仍会拒绝这个路径。
        assert!(!crate::auth::is_sensitive_read_path(
            "/api/v1/agent-upgrades/batches"
        ));
        assert!(crate::auth::is_sensitive_read_path("/api/v1/overview"));
        assert!(crate::auth::is_sensitive_read_path("/api/v1/stats/traffic"));
        assert!(crate::auth::is_sensitive_read_path(
            "/api/v1/forward-traffic"
        ));
        assert!(!crate::auth::is_sensitive_read_path("/api/v1/serversX"));
        assert!(!crate::auth::is_sensitive_read_path(
            "/api/v1/chain-templatesX"
        ));
    }

    /// admin scope 不受敏感名单影响：代表性 JSON 接口保持 200。
    #[tokio::test]
    async fn admin_scope_can_read_sensitive_endpoints() {
        let (app, state, cookie) = setup().await;
        let (admin_token, _) = create_token(&app, &cookie, "admin-sensitive", "admin", None).await;
        let (server, _) = repo::servers::create(&state.db.pool, "hk", "10.0.0.1", "external")
            .await
            .unwrap();
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            std::slice::from_ref(&server.id),
            "0.13.4",
            true,
            1,
        )
        .await
        .unwrap();
        let paths = [
            "/api/v1/certificates".to_string(),
            "/api/v1/audit".to_string(),
            "/api/v1/settings".to_string(),
            "/api/v1/api-tokens".to_string(),
            "/api/v1/servers".to_string(),
            "/api/v1/nodes".to_string(),
            "/api/v1/chains".to_string(),
            "/api/v1/chain-templates".to_string(),
            "/api/v1/users".to_string(),
            "/api/v1/subscriptions".to_string(),
            format!("/api/v1/agent-upgrades/batches/{}", batch.id),
            format!("/api/v1/servers/{}/nodes", server.id),
            format!("/api/v1/servers/{}/outbounds", server.id),
            format!("/api/v1/servers/{}/routing-rules", server.id),
        ];
        for path in paths {
            let (status, body, _) =
                request(&app, Auth::Bearer(&admin_token), Method::GET, &path, None).await;
            assert_eq!(status, StatusCode::OK, "admin 应可访问 {path}：{body}");
        }

        // 备份相关接口在内存库上会 400（不支持备份），但绝不能是 scope 403。
        for path in [
            "/api/v1/backup",
            "/api/v1/backup/info",
            "/api/v1/backup/remote",
        ] {
            let (status, body, _) =
                request(&app, Auth::Bearer(&admin_token), Method::GET, path, None).await;
            assert_ne!(status, StatusCode::FORBIDDEN, "{path}: {body}");
            assert_ne!(
                body["code"], "api_token.sensitive_endpoint",
                "{path}: {body}"
            );
        }
    }

    /// 文件型数据库上证明 admin scope 真的能下载整库备份。
    #[tokio::test]
    async fn admin_scope_can_download_the_database_backup() {
        let path = std::path::PathBuf::from(format!(
            "target/test-api-tokens-{}.db",
            uuid::Uuid::new_v4()
        ));
        let db = Db::connect(&format!("sqlite://{}?mode=rwc", path.display()))
            .await
            .unwrap();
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
        let (session, _) = repo::sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        let cookie = format!("{}={session}", crate::auth::SESSION_COOKIE);
        let (admin_token, _) = create_token(&app, &cookie, "backup-admin", "admin", None).await;

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/backup")
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "admin scope 必须能下载备份"
        );
        // 默认导出是加密信封（不再是明文 gzip）；内容必须非空。
        assert_eq!(
            response.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/octet-stream"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        assert!(!bytes.is_empty());
        assert!(
            bytes.starts_with(&pierwave_domain::secret_box::MAGIC),
            "默认备份必须是加密信封"
        );

        drop(app);
        state.db.pool.close().await;
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("db-wal"));
        let _ = std::fs::remove_file(path.with_extension("db-shm"));
        // 文件型库会在同目录生成主密钥；测试不能把 secret.key 留在仓库里。
        let _ = std::fs::remove_file(path.with_file_name("secret.key"));
    }

    #[tokio::test]
    async fn missing_auth_is_401_for_token_endpoints() {
        let (app, _state, _cookie) = setup().await;
        let (status, body, _) =
            request(&app, Auth::None, Method::GET, "/api/v1/api-tokens", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "auth.unauthorized");

        // 畸形/非 pwt_ 的 Bearer 不接管，仍然走 Cookie 路径 → 401。
        let (status, _, _) = request(
            &app,
            Auth::Bearer("pwt_not-a-real-token"),
            Method::GET,
            "/api/v1/settings",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn creates_are_bilingual_and_validate_input() {
        let (app, _state, cookie) = setup().await;
        for body in [
            json!({ "name": "" }),
            json!({ "name": "x".repeat(65) }),
            json!({ "name": "scope", "scope": "write" }),
            json!({ "name": "expiry", "expires_at": repo::now() - 1 }),
        ] {
            let (status, body, _) = request(
                &app,
                Auth::Cookie(&cookie),
                Method::POST,
                "/api/v1/api-tokens",
                Some(body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert!(
                body["error"].as_str().unwrap().contains(" / "),
                "错误必须中英双语：{body}"
            );
        }
    }

    /// 新 token 绑定创建者；通过 admin token 创建的 token 继承同一个属主，
    /// 而不是把 token id 当成用户 id。
    #[tokio::test]
    async fn new_tokens_bind_the_creator_and_admin_tokens_inherit_owner() {
        let (app, state, cookie) = setup().await;
        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;

        let (_read_token, read_id) = create_token(&app, &cookie, "bound", "read", None).await;
        let row = repo::api_tokens::get(&state.db.pool, &read_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            row.owner_user_id.as_deref(),
            Some(admin_id.as_str()),
            "Cookie 创建的 token 必须绑定当前管理员"
        );

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::GET,
            "/api/v1/api-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == read_id.as_str())
            .unwrap();
        assert_eq!(item["owner_user_id"], admin_id);

        let (admin_token, admin_token_id) =
            create_token(&app, &cookie, "admin-owner", "admin", None).await;
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::POST,
            "/api/v1/api-tokens",
            Some(json!({ "name": "from-admin-token", "scope": "read" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["item"]["owner_user_id"], admin_id);
        let child_id = body["item"]["id"].as_str().unwrap().to_string();
        let child = repo::api_tokens::get(&state.db.pool, &child_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(child.owner_user_id.as_deref(), Some(admin_id.as_str()));
        assert_ne!(
            child.owner_user_id.as_deref(),
            Some(admin_token_id.as_str()),
            "不能把 token id 误当成 owner_user_id"
        );
    }

    /// 管理员自助改密：该账号名下 token 与全部无属主旧 token（read + admin）
    /// 一起失效；其他用户的 token 保留。
    #[tokio::test]
    async fn changing_password_revokes_owned_and_unowned_tokens_but_keeps_others() {
        let (app, state, cookie) = setup().await;
        let (admin_token, admin_token_id) =
            create_token(&app, &cookie, "admin-bound", "admin", None).await;

        let (_bob_id, bob_cookie) = user_with_cookie(&state, "bob", "admin").await;
        let (bob_token, bob_token_id) =
            create_token(&app, &bob_cookie, "bob-token", "read", None).await;

        let (legacy_read, legacy_read_token) =
            repo::api_tokens::create(&state.db.pool, "legacy-read", "read", None)
                .await
                .unwrap();
        let (legacy_admin, legacy_admin_token) =
            repo::api_tokens::create(&state.db.pool, "legacy-admin", "admin", None)
                .await
                .unwrap();
        assert!(
            legacy_read.owner_user_id.is_none() && legacy_admin.owner_user_id.is_none(),
            "旧的无属主 token 保持 owner_user_id = NULL"
        );

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::POST,
            "/api/v1/me/password",
            Some(json!({ "old_password": "devpass", "new_password": "newpassword123" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        assert_token_revoked(
            &app,
            &state,
            &admin_token_id,
            &admin_token,
            "改密必须把 owned token 落库吊销",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy_read.id,
            &legacy_read_token,
            "管理员改密后无属主 read token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy_admin.id,
            &legacy_admin_token,
            "管理员改密后无属主 admin token 必须失效",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &bob_token_id,
            &bob_token,
            "不能误伤其他用户的 token",
        )
        .await;
    }

    /// 管理员重置他人密码 / 停用 / 删除目标用户时，目标用户 token 全部吊销，
    /// 其他用户不受影响；重新启用也不会让旧 token 复活。
    #[tokio::test]
    async fn admin_reset_disable_and_delete_revoke_target_tokens_only() {
        let (app, state, admin_cookie) = setup().await;
        let (bob_id, bob_cookie) = user_with_cookie(&state, "bob", "admin").await;
        let (_carol_id, carol_cookie) = user_with_cookie(&state, "carol", "admin").await;

        let (bob_token, bob_token_id) =
            create_token(&app, &bob_cookie, "bob-admin", "admin", None).await;
        let (carol_token, _) = create_token(&app, &carol_cookie, "carol-read", "read", None).await;

        // 重置 bob 的密码：bob 的 admin token 立即 401。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "password": "newpassword123" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "api_token.invalid");
        let bob_row = repo::api_tokens::get(&state.db.pool, &bob_token_id)
            .await
            .unwrap()
            .unwrap();
        assert!(bob_row.revoked_at.is_some());

        // carol 的 token 不受影响。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&carol_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "不能误伤其他用户：{body}");

        // 重新给 bob 签发会话并创建新 token，再停用账号。
        let (bob_session, _) = repo::sessions::create(&state.db.pool, &bob_id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={bob_session}", crate::auth::SESSION_COOKIE);
        let (bob_disabled_token, bob_disabled_id) =
            create_token(&app, &bob_cookie, "bob-disabled", "read", None).await;
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "status": "disabled" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_disabled_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        let row = repo::api_tokens::get(&state.db.pool, &bob_disabled_id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.revoked_at.is_some(), "停用必须吊销目标用户 token");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&carol_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "停用不能误伤其他用户：{body}");

        // 重新启用并新建 token，再删除账号：token 仍被吊销且保留行。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "status": "active" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (bob_session, _) = repo::sessions::create(&state.db.pool, &bob_id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={bob_session}", crate::auth::SESSION_COOKIE);
        let (bob_deleted_token, bob_deleted_id) =
            create_token(&app, &bob_cookie, "bob-deleted", "read", None).await;
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{bob_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_deleted_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        let row = repo::api_tokens::get(&state.db.pool, &bob_deleted_id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.revoked_at.is_some(), "删除用户必须吊销其 token");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&carol_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "删除不能误伤其他用户：{body}");
    }

    /// 鉴权除了看 token 本身的吊销/过期，还要校验属主存在且 active；
    /// 无属主旧 token 保持兼容。
    #[tokio::test]
    async fn authentication_checks_owner_exists_and_is_active() {
        let (app, state, cookie) = setup().await;

        let (legacy, legacy_token) =
            repo::api_tokens::create(&state.db.pool, "legacy", "read", None)
                .await
                .unwrap();
        assert!(legacy.owner_user_id.is_none());
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&legacy_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "无属主旧 token 必须可用：{body}");
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::GET,
            "/api/v1/api-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == legacy.id.as_str())
            .unwrap();
        assert!(
            item["owner_user_id"].is_null(),
            "列表里 owner_user_id = null 标记无属主旧 token：{item}"
        );

        // 属主不存在。
        let (_missing, missing_token) = repo::api_tokens::create_owned(
            &state.db.pool,
            "ghost",
            "read",
            None,
            Some("no-such-user"),
        )
        .await
        .unwrap();
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&missing_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "api_token.invalid");

        // 属主已停用（token 在停用之后才创建，未经过吊销写入，专门验证鉴权校验）。
        let dave = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "dave".into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::users::update(
            &state.db.pool,
            &dave.id,
            repo::users::UpdateUser {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (disabled_row, disabled_token) = repo::api_tokens::create_owned(
            &state.db.pool,
            "disabled-owner",
            "admin",
            None,
            Some(&dave.id),
        )
        .await
        .unwrap();
        assert!(disabled_row.revoked_at.is_none());
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&disabled_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(body["code"], "api_token.invalid");
    }

    /// 管理员改密 / 停用 / 删除 / 降级时：同一事务内吊销全部无属主旧 token
    /// （read + admin）；其他用户的 token 保留。
    #[tokio::test]
    async fn admin_credential_changes_revoke_all_unowned_tokens() {
        let (app, state, admin_cookie) = setup().await;
        let pool = &state.db.pool;
        let (carol_id, _carol_cookie) = user_with_cookie(&state, "carol", "user").await;
        let (carol_row, carol_token) =
            repo::api_tokens::create_owned(pool, "carol-read", "read", None, Some(&carol_id))
                .await
                .unwrap();
        let carol_token_id = carol_row.id.clone();
        let (bob_id, bob_cookie) = user_with_cookie(&state, "bob", "admin").await;
        let (bob_token, bob_token_id) =
            create_token(&app, &bob_cookie, "bob-admin", "admin", None).await;

        // 主管理员自助改密：全部无属主 token（read + admin）都吊销。
        let (legacy_admin, legacy_admin_token) =
            repo::api_tokens::create(pool, "legacy-admin", "admin", None)
                .await
                .unwrap();
        let (legacy_read, legacy_read_token) =
            repo::api_tokens::create(pool, "legacy-read", "read", None)
                .await
                .unwrap();
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::POST,
            "/api/v1/me/password",
            Some(json!({ "old_password": "devpass", "new_password": "newpassword123" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_token_revoked(
            &app,
            &state,
            &legacy_admin.id,
            &legacy_admin_token,
            "改密后旧 admin token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy_read.id,
            &legacy_read_token,
            "改密后旧 read token 必须失效",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &bob_token_id,
            &bob_token,
            "其它管理员的 token 不能被误伤",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &carol_token_id,
            &carol_token,
            "其它用户的 token 不能被误伤",
        )
        .await;

        // 停用管理员 bob：同样吊销全部无属主 token；bob 自有 token 一并吊销。
        let (legacy2_admin, legacy2_admin_token) =
            repo::api_tokens::create(pool, "legacy2-admin", "admin", None)
                .await
                .unwrap();
        let (legacy2_read, legacy2_read_token) =
            repo::api_tokens::create(pool, "legacy2-read", "read", None)
                .await
                .unwrap();
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "status": "disabled" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_token_revoked(
            &app,
            &state,
            &legacy2_admin.id,
            &legacy2_admin_token,
            "停用管理员后旧 admin token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy2_read.id,
            &legacy2_read_token,
            "停用管理员后旧 read token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &bob_token_id,
            &bob_token,
            "停用管理员必须吊销其自有 token",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &carol_token_id,
            &carol_token,
            "停用管理员不能误伤其他用户的 token",
        )
        .await;

        // 删除管理员 dave：同样吊销全部无属主 token。
        let (dave_id, dave_cookie) = user_with_cookie(&state, "dave", "admin").await;
        let (dave_token, dave_token_id) =
            create_token(&app, &dave_cookie, "dave-admin", "admin", None).await;
        let (legacy3_admin, legacy3_admin_token) =
            repo::api_tokens::create(pool, "legacy3-admin", "admin", None)
                .await
                .unwrap();
        let (legacy3_read, legacy3_read_token) =
            repo::api_tokens::create(pool, "legacy3-read", "read", None)
                .await
                .unwrap();
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{dave_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_token_revoked(
            &app,
            &state,
            &legacy3_admin.id,
            &legacy3_admin_token,
            "删除管理员后旧 admin token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy3_read.id,
            &legacy3_read_token,
            "删除管理员后旧 read token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &dave_token_id,
            &dave_token,
            "删除管理员必须吊销其自有 token",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &carol_token_id,
            &carol_token,
            "删除管理员不能误伤其他用户的 token",
        )
        .await;

        // 降级管理员 erin：同样吊销全部无属主 token。
        let (erin_id, _erin_cookie) = user_with_cookie(&state, "erin", "admin").await;
        let (legacy4_admin, legacy4_admin_token) =
            repo::api_tokens::create(pool, "legacy4-admin", "admin", None)
                .await
                .unwrap();
        let (legacy4_read, legacy4_read_token) =
            repo::api_tokens::create(pool, "legacy4-read", "read", None)
                .await
                .unwrap();
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{erin_id}"),
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_token_revoked(
            &app,
            &state,
            &legacy4_admin.id,
            &legacy4_admin_token,
            "降级管理员后旧 admin token 必须失效",
        )
        .await;
        assert_token_revoked(
            &app,
            &state,
            &legacy4_read.id,
            &legacy4_read_token,
            "降级管理员后旧 read token 必须失效",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &carol_token_id,
            &carol_token,
            "降级管理员不能误伤其他用户的 token",
        )
        .await;
    }

    /// 批量停用绝不包含管理员：唯一管理员超额时整次拒绝（409），管理员仍能
    /// 登录 / 访问管理接口，无属主旧 token（read + admin）不会被批量停用吊销。
    #[tokio::test]
    async fn batch_disable_over_quota_never_disables_admin_or_revokes_unowned_tokens() {
        let (app, state, admin_cookie) = setup().await;
        let pool = &state.db.pool;
        let admin_id = repo::users::list(pool)
            .await
            .unwrap()
            .into_iter()
            .find(|user| user.username == "admin")
            .unwrap()
            .id;
        let (legacy_admin, legacy_admin_token) =
            repo::api_tokens::create(pool, "batch-legacy-admin", "admin", None)
                .await
                .unwrap();
        let (legacy_read, legacy_read_token) =
            repo::api_tokens::create(pool, "batch-legacy-read", "read", None)
                .await
                .unwrap();

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({ "quota_bytes": 100 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        repo::users::add_used_bytes(pool, &admin_id, 100)
            .await
            .unwrap();

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "user.admin_quota_protected", "{body}");
        let admin = repo::users::find_by_id(pool, &admin_id).await.unwrap();
        assert_eq!(admin.role, "admin");
        assert_eq!(admin.status, "active", "管理员绝不能被批量停用");

        // 管理员原 Cookie 仍可访问管理接口（会话未被清理）。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::GET,
            "/api/v1/users",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "管理员必须仍能登录/访问：{body}");

        // 无属主旧 token 不被批量停用误伤。
        assert_token_active(
            &app,
            &state,
            &legacy_admin.id,
            &legacy_admin_token,
            "批量停用不能吊销无属主 admin token",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &legacy_read.id,
            &legacy_read_token,
            "批量停用不能吊销无属主 read token",
        )
        .await;

        // 预检不把管理员算作可批量停用用户。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 0, "管理员不计入批量停用预检：{body}");
    }

    /// 显式批量吊销：无属主 read+admin 都清掉，有属主 token 保留；幂等 + 审计。
    #[tokio::test]
    async fn bulk_revoke_unowned_tokens_is_idempotent_and_audited() {
        let (app, state, cookie) = setup().await;
        let pool = &state.db.pool;
        let (legacy_admin, legacy_admin_token) =
            repo::api_tokens::create(pool, "bulk-admin", "admin", None)
                .await
                .unwrap();
        let (legacy_read, legacy_read_token) =
            repo::api_tokens::create(pool, "bulk-read", "read", None)
                .await
                .unwrap();
        let (owned_token, owned_id) = create_token(&app, &cookie, "owned", "read", None).await;

        // 鉴权响应带 legacy 标记头；有属主 token 没有。
        let (status, _, headers) = request(
            &app,
            Auth::Bearer(&legacy_admin_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get("x-pierwave-legacy-token")
                .and_then(|v| v.to_str().ok()),
            Some("unowned"),
            "无属主旧 token 的鉴权响应必须被标记"
        );
        let (status, _, headers) = request(
            &app,
            Auth::Bearer(&owned_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get("x-pierwave-legacy-token").is_none());

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::POST,
            "/api/v1/api-tokens/revoke-unowned",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["changed"], 2, "两条无属主 token 都应被吊销：{body}");

        for (id, token) in [
            (&legacy_admin.id, &legacy_admin_token),
            (&legacy_read.id, &legacy_read_token),
        ] {
            let (status, body, _) = request(
                &app,
                Auth::Bearer(token),
                Method::GET,
                "/api/v1/health",
                None,
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
            assert_eq!(body["code"], "api_token.invalid");
            assert!(repo::api_tokens::get(pool, id)
                .await
                .unwrap()
                .unwrap()
                .revoked_at
                .is_some());
        }

        // 有属主 token 不受影响。
        let (status, _, _) = request(
            &app,
            Auth::Bearer(&owned_token),
            Method::GET,
            "/api/v1/health",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(repo::api_tokens::get(pool, &owned_id)
            .await
            .unwrap()
            .unwrap()
            .revoked_at
            .is_none());

        // 幂等：第二次 changed=0，不重复写审计。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&cookie),
            Method::POST,
            "/api/v1/api-tokens/revoke-unowned",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["changed"], 0);

        let page = repo::audit::page(pool, &repo::audit::Filter::default(), None, 50)
            .await
            .unwrap();
        let entries: Vec<_> = page
            .items
            .iter()
            .filter(|entry| entry.action == "api_token.revoke_unowned")
            .collect();
        assert_eq!(entries.len(), 1, "幂等操作只记一条审计");
        assert_eq!(entries[0].detail.as_ref().unwrap()["count"], 2);
        assert!(
            entries[0]
                .detail
                .as_ref()
                .unwrap()
                .to_string()
                .find("pwt_")
                .is_none(),
            "审计不能出现明文"
        );
    }

    /// 管理员降级后自己名下的 admin token 立即失效，read token 保留；
    /// 即使重新升回管理员，已吊销的 admin token 也不会复活。
    #[tokio::test]
    async fn demoting_admin_revokes_admin_tokens_but_keeps_read_tokens() {
        let (app, state, admin_cookie) = setup().await;
        let (bob_id, bob_cookie) = user_with_cookie(&state, "bob", "admin").await;
        let (bob_admin_token, bob_admin_token_id) =
            create_token(&app, &bob_cookie, "bob-admin", "admin", None).await;
        let (bob_read_token, bob_read_token_id) =
            create_token(&app, &bob_cookie, "bob-read", "read", None).await;

        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        assert_token_revoked(
            &app,
            &state,
            &bob_admin_token_id,
            &bob_admin_token,
            "降级后自己的 admin token 必须失效",
        )
        .await;
        assert_token_active(
            &app,
            &state,
            &bob_read_token_id,
            &bob_read_token,
            "降级不能吊销普通 read token",
        )
        .await;

        // 失效的 admin token 不能列用户，也不能把自己升回管理员。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_admin_token),
            Method::GET,
            "/api/v1/users",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_admin_token),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "role": "admin" })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

        // auth 兜底：即使有未吊销的 admin token（绕过路由直接写入），
        // 属主当前 role 不是 admin 时也不能鉴权通过。
        let (fallback_row, fallback_token) = repo::api_tokens::create_owned(
            &state.db.pool,
            "bob-stale-admin",
            "admin",
            None,
            Some(&bob_id),
        )
        .await
        .unwrap();
        assert!(fallback_row.revoked_at.is_none());
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&fallback_token),
            Method::GET,
            "/api/v1/users",
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "普通用户自有 admin token 不能获得管理员能力：{body}"
        );

        // 重新升回管理员：旧 admin token 仍被吊销，不会复活；read token 保留。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "role": "admin" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&bob_admin_token),
            Method::GET,
            "/api/v1/users",
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "重新升回管理员不能让已吊销 token 复活：{body}"
        );
        let row = repo::api_tokens::get(&state.db.pool, &bob_admin_token_id)
            .await
            .unwrap()
            .unwrap();
        assert!(row.revoked_at.is_some());
        assert_token_active(
            &app,
            &state,
            &bob_read_token_id,
            &bob_read_token,
            "重新升回管理员后 read token 仍应可用",
        )
        .await;
    }

    /// 用自己的 admin token（以及 Cookie）降级 / 禁用 / 删除自己都必须被拒绝；
    /// 防护比较的是 token 属主用户 id，而不是 token id。其他管理员仍可操作。
    #[tokio::test]
    async fn self_protection_uses_token_owner_and_blocks_cookie_and_token() {
        let (app, state, admin_cookie) = setup().await;
        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        let (admin_token, _) = create_token(&app, &admin_cookie, "self-admin", "admin", None).await;

        // 唯一管理员 + 自己名下 admin token：三个自锁操作全部 400。
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "user.cannot_demote_self");

        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({ "status": "disabled" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "user.cannot_disable_self");

        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::DELETE,
            &format!("/api/v1/users/{admin_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "user.cannot_delete_self");

        // Cookie 会话同样禁止。
        let (status, body, _) = request(
            &app,
            Auth::Cookie(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "user.cannot_demote_self");

        let row = repo::users::find_by_id(&state.db.pool, &admin_id)
            .await
            .unwrap();
        assert_eq!(row.role, "admin");
        assert_eq!(row.status, "active");

        // 其他管理员可被正常降级：防护没有误伤。
        let (bob_id, _bob_cookie) = user_with_cookie(&state, "bob", "admin").await;
        let (status, body, _) = request(
            &app,
            Auth::Bearer(&admin_token),
            Method::PATCH,
            &format!("/api/v1/users/{bob_id}"),
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &bob_id)
                .await
                .unwrap()
                .role,
            "user"
        );
    }
}
