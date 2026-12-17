//! 公开站点信息（无需登录）：联系方式 + 公告。
//!
//! `GET /api/v1/public/site` 只返回白名单字段，供登录页 / 公开落地页展示
//! 管理员留下的联系方式与公告。它**不**读取或返回任何 token、WebDAV 密码、
//! 告警配置或其它设置项；读取路径也刻意绕开秘密解密（见
//! `SettingsCache` 的已加载快照派生，只序列化白名单字段）。
//!
//! 空字段统一返回 `null`（不是空串）；公告正文为空时整个 `announcement`
//! 为 `null`，前端据此隐藏公告卡片。`updated_at` 由服务端在公告正文变化时
//! 写入，客户端只读。

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};

use crate::error::AppResult;
use crate::routes::settings::{self, SiteInfo};
use crate::state::AppState;

pub async fn get_site(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let current = state.settings.get_or_load(&state.db).await;
    let site = settings::SiteInfo::from_settings(&current);
    Ok(Json(site_payload(&site)))
}

/// 白名单响应：只有 `contact` 与 `announcement`，绝不透传 [`SiteInfo`] 的其它形状。
fn site_payload(site: &SiteInfo) -> Value {
    let optional = |value: &str| {
        if value.is_empty() {
            Value::Null
        } else {
            Value::String(value.to_string())
        }
    };

    let contact = json!({
        "telegram": optional(&site.contact_telegram),
        "email": optional(&site.contact_email),
        "url": optional(&site.contact_url),
        "note": optional(&site.contact_note),
    });

    let announcement = if site.announcement.is_empty() {
        Value::Null
    } else {
        json!({
            "text": site.announcement,
            "level": site.announcement_level,
            "updated_at": site.announcement_updated_at,
        })
    };

    json!({
        "contact": contact,
        "announcement": announcement,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::repo;
    use pierwave_domain::Db;

    use crate::state::AppState;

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
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, value)
    }

    fn object_keys(value: &Value) -> Vec<String> {
        value
            .as_object()
            .expect("必须是 JSON 对象")
            .keys()
            .cloned()
            .collect()
    }

    #[tokio::test]
    async fn public_site_needs_no_login_and_only_exposes_whitelisted_fields() {
        let (app, _state, _admin) = setup().await;
        // 不传 Cookie：公开端点必须无需登录。
        let (status, body) = request(&app, None, Method::GET, "/api/v1/public/site", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let mut top = object_keys(&body);
        top.sort();
        assert_eq!(
            top,
            ["announcement", "contact"],
            "顶层只能有这两个字段：{body}"
        );

        let mut contact = object_keys(&body["contact"]);
        contact.sort();
        assert_eq!(
            contact,
            ["email", "note", "telegram", "url"],
            "contact 只能有四个字段：{body}"
        );
        assert!(
            body["contact"]["telegram"].is_null()
                && body["contact"]["email"].is_null()
                && body["contact"]["url"].is_null()
                && body["contact"]["note"].is_null(),
            "未配置时四个联系方式都必须是 null：{body}"
        );
        assert!(
            body["announcement"].is_null(),
            "空公告必须返回 null：{body}"
        );

        // 不允许任何设置 / token 字段泄漏。
        let rendered = body.to_string();
        for forbidden in [
            "panel_name",
            "telegram_bot_token",
            "telegram_bot_has_token",
            "webhook",
            "backup",
            "items",
            "secret",
        ] {
            assert!(
                !rendered.contains(forbidden),
                "公开响应不能包含 {forbidden}：{body}"
            );
        }
    }

    #[tokio::test]
    async fn saved_settings_are_reflected_immediately_and_clear_returns_null() {
        let (app, _state, admin) = setup().await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "contact_telegram": "https://t.me/pierwave_contact",
                "contact_email": "ops@example.com",
                "contact_url": "https://example.com/contact",
                "contact_note": "工作日 9:00-18:00 在线",
                "announcement": "  维护通知：今晚 23:00 升级  ",
                "announcement_level": "warning"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, site) = request(&app, None, Method::GET, "/api/v1/public/site", None).await;
        assert_eq!(status, StatusCode::OK, "{site}");
        assert_eq!(site["contact"]["telegram"], "@pierwave_contact");
        assert_eq!(site["contact"]["email"], "ops@example.com");
        assert_eq!(site["contact"]["url"], "https://example.com/contact");
        assert_eq!(site["contact"]["note"], "工作日 9:00-18:00 在线");
        assert_eq!(site["announcement"]["text"], "维护通知：今晚 23:00 升级");
        assert_eq!(site["announcement"]["level"], "warning");
        assert!(
            site["announcement"]["updated_at"].as_i64().unwrap() > 0,
            "公告写入后必须带服务端时间戳：{site}"
        );

        // 清空联系方式与公告：公开端点立即变回 null。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "contact_telegram": "",
                "contact_email": null,
                "contact_url": "   ",
                "contact_note": null,
                "announcement": ""
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, site) = request(&app, None, Method::GET, "/api/v1/public/site", None).await;
        assert_eq!(status, StatusCode::OK, "{site}");
        for field in ["telegram", "email", "url", "note"] {
            assert!(
                site["contact"][field].is_null(),
                "{field} 清空后必须是 null：{site}"
            );
        }
        assert!(site["announcement"].is_null(), "{site}");
    }
}
