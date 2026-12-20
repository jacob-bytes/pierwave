use axum::extract::State;
use axum::Json;
use serde_json::json;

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

/// 已认证的面板版本：侧边栏等登录后界面使用。匿名 `/api/v1/health`
/// 不再暴露版本，避免未登录探测拿到精确版本指纹。
pub async fn version(_user: CurrentUser) -> Json<serde_json::Value> {
    Json(json!({ "version": env!("CARGO_PKG_VERSION") }))
}
