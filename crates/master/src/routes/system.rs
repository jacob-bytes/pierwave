use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use pierwave_domain::repo;

use crate::auth::CurrentUser;
use crate::routes::settings;
use crate::state::AppState;

/// 公开接口：登录页在未鉴权时也要能拿到面板名称。
///
/// 面板名称存在 `settings` 表里，但 `GET /api/v1/settings` 要管理员权限，
/// 所以这里单独暴露一个字段，而不是让登录页去猜。
/// 不返回版本号：匿名探针不需要，版本属于需认证的面板元数据。
pub async fn health(State(state): State<AppState>) -> Json<serde_json::Value> {
    let settings = state.settings.get_or_load(&state.db).await;
    let panel_name = if settings.panel_name.trim().is_empty() {
        settings::DEFAULT_PANEL_NAME.to_string()
    } else {
        settings.panel_name.clone()
    };

    Json(json!({
        "status": "ok",
        "panel_name": panel_name,
    }))
}

/// 就绪探针：`GET /api/v1/ready`（未认证，供 Docker HEALTHCHECK / 安装器使用）。
///
/// 与 `/api/v1/health`（只证明进程存活）不同，这里直接做一次短超时的只读
/// 数据库探测（不走 `SettingsCache`，避免缓存把数据库不可用伪装成健康），
/// 并确认主密钥能解开已保存的订阅派生 secret。成功返回 200
/// `{"status":"ready"}`；数据库不可用 / 超时 / 主密钥不可用返回 503
/// `{"status":"not_ready"}`——响应里不泄露任何错误细节，具体原因只写日志。
///
/// 不依赖设置缓存、不创建/写入任何数据，可被高频探测。
pub async fn ready(State(state): State<AppState>) -> Response {
    let probe = repo::maintenance::readiness_probe(&state.db.pool, Duration::from_secs(2)).await;
    if let Err(error) = probe {
        tracing::warn!(error = %error, "就绪探测失败：数据库不可用");
        return not_ready();
    }
    match pierwave_domain::credentials::master_secret_readable(
        &state.db.pool,
        state.db.secret_key(),
    )
    .await
    {
        Ok(_) => (StatusCode::OK, Json(json!({ "status": "ready" }))).into_response(),
        Err(error) => {
            tracing::warn!(error = %error, "就绪探测失败：主密钥无法解密已保存的秘密设置");
            not_ready()
        }
    }
}

fn not_ready() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "status": "not_ready" })),
    )
        .into_response()
}

/// 已认证的面板版本：侧边栏等登录后界面使用。匿名 `/api/v1/health`
/// 不再暴露版本，避免未登录探测拿到精确版本指纹。
pub async fn version(_user: CurrentUser) -> Json<serde_json::Value> {
    Json(json!({ "version": env!("CARGO_PKG_VERSION") }))
}
