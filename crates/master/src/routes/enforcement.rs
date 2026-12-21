//! 断流事件查询：`GET /api/v1/enforcement/events`。
//!
//! 只读：事件由后台去抖 apply 在「用户真的从配置里消失」时写入，
//! 前端以后用它展示「谁、因为什么、什么时候被断流」。

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::{repo, time};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 200;

/// 清理范围：至少保留 1 天，最多按 10 年（3650 天）向前；`null` 表示全部。
const CLEANUP_MIN_DAYS: i64 = 1;
const CLEANUP_MAX_DAYS: i64 = 3650;

#[derive(Deserialize)]
pub struct EventsQuery {
    /// 返回条数；缺省 50，超出 1..=200 时夹到边界。
    pub limit: Option<String>,
    /// 事件状态：缺省 `applied`（旧行为，只含已确认事件）。
    /// `pending` 是等 Agent 确认的意图，绝不混进默认列表；
    /// `superseded` / `expired` 是未生效的历史结论，供管理端排查。
    pub status: Option<String>,
}

/// 管理端可查询的事件状态；与 DB 的 `status` 列取值一一对应。
const EVENT_STATUSES: [&str; 4] = ["applied", "pending", "superseded", "expired"];

fn events_status_invalid(raw: &str) -> AppError {
    AppError::coded(
        "query.event_status_invalid",
        Some(json!({ "allowed": EVENT_STATUSES })),
        format!(
            "status 只能是 {} 之一，收到 {raw} / \
             status must be one of {} (got {raw})",
            EVENT_STATUSES.join(", "),
            EVENT_STATUSES.join(", ")
        ),
    )
}

pub async fn events(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<EventsQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let limit = match query.limit.as_deref() {
        None => DEFAULT_LIMIT,
        Some(raw) => raw.trim().parse::<i64>().map_err(|_| {
            AppError::coded(
                "query.limit_invalid",
                Some(json!({ "min": 1, "max": MAX_LIMIT })),
                format!("limit 必须是 1-{MAX_LIMIT} 的整数"),
            )
        })?,
    }
    .clamp(1, MAX_LIMIT);
    let status = query.status.as_deref().unwrap_or("applied").trim();
    if !EVENT_STATUSES.contains(&status) {
        return Err(events_status_invalid(status));
    }

    let items = repo::enforcement::list_events_by_status(&state.db.pool, status, limit).await?;
    let rows = repo::enforcement::count_events_by_status(&state.db.pool).await?;
    // 始终给出四种状态的计数（没有记录的为 0），前端可直接显示 pending 角标。
    let mut counts = serde_json::Map::new();
    for name in EVENT_STATUSES {
        counts.insert(name.to_string(), json!(0));
    }
    for (name, count) in rows {
        counts.insert(name, json!(count));
    }
    Ok(Json(json!({
        "status": status,
        "items": items,
        "counts": counts,
    })))
}

#[derive(Deserialize)]
pub struct CleanupEvents {
    /// 只删除 `created_at < now - days×86400` 的记录；缺省 / `null` = 全部。
    #[serde(default)]
    pub days: Option<i64>,
}

/// 批量清理断流 / 恢复事件，返回 `{ deleted: n }`。
///
/// 删除不可恢复；`deleted = 0` 是正常结果（范围内没有记录），不是错误。
pub async fn cleanup(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CleanupEvents>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let cutoff = match req.days {
        None => None,
        Some(days) => {
            if !(CLEANUP_MIN_DAYS..=CLEANUP_MAX_DAYS).contains(&days) {
                return Err(AppError::coded(
                    "event.cleanup_days_invalid",
                    Some(json!({
                        "min": CLEANUP_MIN_DAYS,
                        "max": CLEANUP_MAX_DAYS,
                    })),
                    format!(
                        "清理天数必须在 {CLEANUP_MIN_DAYS}-{CLEANUP_MAX_DAYS} 天之间，或选择全部"
                    ),
                ));
            }
            Some(time::now().saturating_sub(days.saturating_mul(time::SECONDS_PER_DAY)))
        }
    };

    let deleted = repo::enforcement::delete_events_before(&state.db.pool, cutoff).await?;

    crate::audit::record(
        &state,
        &user.0,
        "event.cleanup",
        "enforcement_events",
        json!({ "days": req.days, "deleted": deleted }),
    )
    .await;

    Ok(Json(json!({ "deleted": deleted })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::Value;
    use tower::ServiceExt;

    use pierwave_domain::Db;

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

    async fn get(app: &Router, cookie: Option<&str>, uri: &str) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(Method::GET).uri(uri);
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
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

    async fn post(app: &Router, cookie: &str, uri: &str, body: Value) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(uri)
                    .header(header::COOKIE, cookie)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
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

    async fn seed_event(state: &AppState, username: &str, created_at: i64) {
        repo::enforcement::insert_event_at(
            &state.db.pool,
            repo::enforcement::NewEvent {
                kind: "removed",
                user_id: "user-1",
                username,
                server_id: "server-1",
                server_name: "hk-1",
                reason: "expired",
                message: "历史断流事件",
            },
            created_at,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn admin_lists_events_newest_first_with_limit() {
        let (app, state, cookie) = setup().await;
        for user in ["alice", "bob", "carol"] {
            repo::enforcement::insert_event(
                &state.db.pool,
                repo::enforcement::NewEvent {
                    kind: "removed",
                    user_id: "user-1",
                    username: user,
                    server_id: "server-1",
                    server_name: "hk-1",
                    reason: "exhausted",
                    message: &format!("用户 {user} 因额度用尽，已从服务器 hk-1 的配置中移除"),
                },
            )
            .await
            .unwrap();
        }

        let (status, body) = get(&app, Some(&cookie), "/api/v1/enforcement/events?limit=2").await;
        assert_eq!(status, StatusCode::OK);
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["username"], "carol", "最新事件排在最前");
        assert_eq!(items[1]["username"], "bob");
        assert_eq!(items[0]["kind"], "removed");
        assert!(items[0]["message"]
            .as_str()
            .unwrap()
            .contains("已从服务器 hk-1 的配置中移除"));

        let (status, body) = get(&app, Some(&cookie), "/api/v1/enforcement/events").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn events_require_admin() {
        let (app, state, _admin_cookie) = setup().await;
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
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, body) = get(&app, None, "/api/v1/enforcement/events").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "未登录");

        let (status, body) = get(&app, Some(&cookie), "/api/v1/enforcement/events").await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");
    }

    #[tokio::test]
    async fn invalid_limit_is_chinese_400() {
        let (app, _state, cookie) = setup().await;
        let (status, body) = get(&app, Some(&cookie), "/api/v1/enforcement/events?limit=abc").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("limit"));
    }

    #[tokio::test]
    async fn cleanup_deletes_only_events_older_than_the_requested_days() {
        let (app, state, cookie) = setup().await;
        let now = time::now();
        seed_event(&state, "alice", now - 10 * time::SECONDS_PER_DAY).await;
        seed_event(&state, "bob", now - 40 * time::SECONDS_PER_DAY).await;
        seed_event(&state, "carol", now - 100 * time::SECONDS_PER_DAY).await;

        let (status, body) = post(
            &app,
            &cookie,
            "/api/v1/enforcement/events/cleanup",
            json!({ "days": 30 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["deleted"], 2, "只删除 30 天以前的两条");
        assert_eq!(
            repo::enforcement::count_events(&state.db.pool)
                .await
                .unwrap(),
            1,
            "10 天前的记录必须保留"
        );

        // 审计落库：动作、范围与数量，不包含用户名等隐私数据。
        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| entry.action == "event.cleanup")
            .expect("缺少清理审计");
        let detail = entry.detail.as_ref().unwrap();
        assert_eq!(detail["days"], 30);
        assert_eq!(detail["deleted"], 2);
        let serialized = detail.to_string();
        for username in ["alice", "bob", "carol"] {
            assert!(!serialized.contains(username));
        }
        assert_eq!(entry.target.as_deref(), Some("enforcement_events"));

        // 再点一次：范围内已没有记录，返回 0 而不是报错。
        let (status, body) = post(
            &app,
            &cookie,
            "/api/v1/enforcement/events/cleanup",
            json!({ "days": 30 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["deleted"], 0);

        // `null` / 缺省 = 全部清理。
        let (status, body) = post(
            &app,
            &cookie,
            "/api/v1/enforcement/events/cleanup",
            json!({ "days": null }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["deleted"], 1);
        assert_eq!(
            repo::enforcement::count_events(&state.db.pool)
                .await
                .unwrap(),
            0
        );

        // 空库再点一次同样是 0，不是错误。
        let (status, body) = post(
            &app,
            &cookie,
            "/api/v1/enforcement/events/cleanup",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["deleted"], 0);
    }

    #[tokio::test]
    async fn cleanup_rejects_invalid_days_and_requires_admin() {
        let (app, state, cookie) = setup().await;
        for days in [0, -1, 3651] {
            let (status, body) = post(
                &app,
                &cookie,
                "/api/v1/enforcement/events/cleanup",
                json!({ "days": days }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "event.cleanup_days_invalid");
        }

        seed_event(&state, "alice", time::now() - 100 * time::SECONDS_PER_DAY).await;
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
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let normal = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, body) = post(
            &app,
            &normal,
            "/api/v1/enforcement/events/cleanup",
            json!({ "days": 30 }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");
        assert_eq!(
            repo::enforcement::count_events(&state.db.pool)
                .await
                .unwrap(),
            1,
            "非管理员请求不能删除任何记录"
        );
    }

    /// 管理端可见性：`status=pending` 返回待确认事件（含 config_version），
    /// 默认 / `status=applied` 仍只含已确认事件（旧查询兼容）；计数随响应返回。
    #[tokio::test]
    async fn events_status_filter_exposes_pending_without_polluting_applied() {
        let (app, state, cookie) = setup().await;
        let now = time::now();
        seed_event(&state, "confirmed-user", now - 120).await;
        repo::enforcement::insert_pending_event(
            &state.db.pool,
            repo::enforcement::NewEvent {
                kind: "removed",
                user_id: "user-2",
                username: "pending-user",
                server_id: "server-1",
                server_name: "hk-1",
                reason: "expired",
                message: "待确认断流事件",
            },
            3,
            now - 60,
        )
        .await
        .unwrap();

        // 旧查询（不带 status）等价于 status=applied，只含已确认事件。
        let (status, default_body) = get(&app, Some(&cookie), "/api/v1/enforcement/events").await;
        assert_eq!(status, StatusCode::OK, "{default_body}");
        let items = default_body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["username"], "confirmed-user");
        assert_eq!(items[0]["status"], "applied");
        assert_eq!(default_body["counts"]["applied"], 1);
        assert_eq!(default_body["counts"]["pending"], 1);
        assert_eq!(default_body["counts"]["superseded"], 0);
        assert_eq!(default_body["counts"]["expired"], 0);

        let (status, applied_body) = get(
            &app,
            Some(&cookie),
            "/api/v1/enforcement/events?status=applied",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(applied_body["items"], default_body["items"]);

        // 显式 status=pending：字段齐全，且不会混进 applied。
        let (status, pending_body) = get(
            &app,
            Some(&cookie),
            "/api/v1/enforcement/events?status=pending",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{pending_body}");
        let pending = pending_body["items"].as_array().unwrap();
        assert_eq!(pending.len(), 1, "{pending_body}");
        assert_eq!(pending[0]["username"], "pending-user");
        assert_eq!(pending[0]["server_id"], "server-1");
        assert_eq!(pending[0]["kind"], "removed");
        assert_eq!(pending[0]["reason"], "expired");
        assert_eq!(pending[0]["config_version"], 3);
        assert_eq!(pending[0]["status"], "pending");
        assert_eq!(pending[0]["created_at"], now - 60);
        assert_eq!(pending_body["counts"]["pending"], 1);

        // superseded / expired：可查询且默认列表仍不受影响。
        for name in ["superseded", "expired"] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/enforcement/events?status={name}"),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{name}: {body}");
            assert!(
                body["items"].as_array().unwrap().is_empty(),
                "{name}: {body}"
            );
            assert_eq!(body["status"], name);
        }

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/enforcement/events?status=bogus",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "query.event_status_invalid");
        assert!(body["params"]["allowed"].is_array());

        // Agent 确认后：pending 变 applied，默认列表立即可见。
        let applied = repo::enforcement::mark_applied_events(&state.db.pool, "server-1", 3)
            .await
            .unwrap();
        assert_eq!(applied.len(), 1);
        let (status, body) = get(&app, Some(&cookie), "/api/v1/enforcement/events").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"].as_array().unwrap().len(), 2);
        assert_eq!(body["counts"]["pending"], 0);
        assert_eq!(body["counts"]["applied"], 2);
        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/enforcement/events?status=pending",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());
    }
}
