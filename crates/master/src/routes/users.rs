use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::{Patch, User};
use pierwave_domain::repo;

use crate::auth::{CurrentUser, SESSION_COOKIE};
use crate::error::{AppError, AppResult};
use crate::state::AppState;

use super::packages::{
    validate_optional_rule_template_id, validate_quota_bytes, validate_quota_override,
    validate_reset_day, validate_rule_template_id,
};

const ROLES: &[&str] = &["admin", "user"];
const STATUSES: &[&str] = &["active", "disabled"];

/// 用户列表默认页大小 = 单页上限：旧客户端不传 `limit` 时仍然一次拿前 200 条。
const USERS_DEFAULT_LIMIT: i64 = 200;
const USERS_MAX_LIMIT: i64 = 200;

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

fn validate_username(username: &str) -> AppResult<String> {
    let username = username.trim();
    let len = username.chars().count();
    if !(3..=32).contains(&len) {
        return Err(AppError::coded(
            "user.username_length_invalid",
            Some(json!({ "min": 3, "max": 32 })),
            "用户名长度必须在 3-32 个字符之间",
        ));
    }
    Ok(username.to_string())
}

fn validate_password(password: &str) -> AppResult<()> {
    let min = pierwave_domain::password::MIN_LENGTH;
    if password.chars().count() < min {
        return Err(AppError::coded(
            "user.password_too_short",
            Some(json!({ "min": min })),
            format!("密码至少 {min} 位"),
        ));
    }
    pierwave_domain::password::validate_max_bytes(password)?;
    Ok(())
}

async fn load_user(state: &AppState, id: &str) -> AppResult<User> {
    repo::users::find_by_id_opt(&state.db.pool, id)
        .await?
        .ok_or_else(|| AppError::not_found("user.not_found", None, "资源不存在"))
}

async fn user_view(state: &AppState, id: &str) -> AppResult<Value> {
    let view = repo::users::view_by_id(&state.db.pool, id)
        .await?
        .ok_or_else(|| AppError::not_found("user.not_found", None, "资源不存在"))?;
    Ok(json!({ "user": view }))
}

#[derive(Deserialize)]
pub struct ListUsersQuery {
    /// 用户名 / 订阅短码模糊搜索。
    pub q: Option<String>,
    /// 单页条数，1..=200，缺省 200。
    pub limit: Option<String>,
    /// 跳过条数，>= 0，缺省 0。
    pub offset: Option<String>,
}

/// `limit`：非整数 / 越界都 400（不静默夹取），错误码与 params 供前端翻译。
fn parse_users_limit(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw else {
        return Ok(USERS_DEFAULT_LIMIT);
    };
    let limit = raw.trim().parse::<i64>().map_err(|_| {
        AppError::coded(
            "query.limit_invalid",
            Some(json!({ "min": 1, "max": USERS_MAX_LIMIT })),
            format!(
                "limit 必须是 1-{USERS_MAX_LIMIT} 的整数 / \
                 limit must be an integer between 1 and {USERS_MAX_LIMIT}"
            ),
        )
    })?;
    if !(1..=USERS_MAX_LIMIT).contains(&limit) {
        return Err(AppError::coded(
            "query.limit_out_of_range",
            Some(json!({ "min": 1, "max": USERS_MAX_LIMIT })),
            format!(
                "limit 必须在 1-{USERS_MAX_LIMIT} 之间 / \
                 limit must be between 1 and {USERS_MAX_LIMIT}"
            ),
        ));
    }
    Ok(limit)
}

/// `offset`：非整数 / 负数都 400；没有上界（超过 total 是合法空页）。
fn parse_users_offset(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw else {
        return Ok(0);
    };
    let offset = raw.trim().parse::<i64>().map_err(|_| {
        AppError::coded(
            "query.offset_invalid",
            Some(json!({ "min": 0 })),
            "offset 必须是非负整数 / offset must be a non-negative integer",
        )
    })?;
    if offset < 0 {
        return Err(AppError::coded(
            "query.offset_out_of_range",
            Some(json!({ "min": 0 })),
            "offset 必须大于等于 0 / offset must be greater than or equal to 0",
        ));
    }
    Ok(offset)
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<ListUsersQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let limit = parse_users_limit(query.limit.as_deref())?;
    let offset = parse_users_offset(query.offset.as_deref())?;
    // 两条查询共用 `q` 的同一个 LIKE 模式：`total` 是命中总数，不是全表人数。
    let items =
        repo::users::list_views_page(&state.db.pool, query.q.as_deref(), limit, offset).await?;
    let total = repo::users::count_with_query(&state.db.pool, query.q.as_deref()).await?;
    Ok(Json(json!({
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
    })))
}

/// 超额用户数预检：概览「批量停用」对话框第一步展示影响范围。
pub async fn count_over_quota_users(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let count = repo::users::count_over_quota(&state.db.pool, repo::now()).await?;
    Ok(Json(json!({ "count": count })))
}

/// 把所有当前超额的用户标记为 `disabled`。
///
/// 停用复用现有 `users.status` 语义：`authorization::eligible_pairs` 只注入
/// `status = 'active'` 的用户，因此状态落库后同一条期望态渲染 / 下发路径就会
/// 把这些账号的节点凭据移除（与手动停用用户完全一致，没有第二套撤销机制）。
/// 批量场景直接 `write_apply_all_servers` 立即下发（并保留 dirty 重试）。
pub async fn batch_disable_over_quota_users(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let disabled = match repo::users::disable_over_quota(&state.db.pool, repo::now()).await? {
        repo::users::DisableOverQuotaOutcome::Disabled(count) => count,
        repo::users::DisableOverQuotaOutcome::AdminProtected => {
            return Err(AppError::conflict(
                "user.admin_quota_protected",
                None,
                "当前只有管理员账号超额；批量停用不会停用管理员，未修改任何账号。请手动调整管理员额度或由其他管理员处理 / Only admin accounts are over quota; bulk disable never disables admins and changed nothing. Adjust the admin quota manually or have another admin handle it.",
            ));
        }
    };

    // 有账号被停用才需要重新渲染；失败只记日志，5 分钟对账仍会兜底。
    if disabled > 0 {
        if let Err(error) = crate::enforcement::mark_all_servers_dirty(&state).await {
            tracing::error!(disabled, error = %error, "批量停用超额用户后标记期望态失败");
        }
    }

    // detail 只留数量与判定阈值：不写用户名 / 用户 id。
    crate::audit::record(
        &state,
        &user.0,
        "user.bulk_disable_over_quota",
        "users",
        json!({ "disabled": disabled, "threshold": "used_bytes >= quota_bytes" }),
    )
    .await;

    let mut response = json!({ "disabled": disabled });
    if disabled > 0 {
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        response = super::desired::with_write_fields(response, &confirmation);
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
pub struct CreateUser {
    pub username: String,
    pub password: String,
    pub role: Option<String>,
    #[serde(default)]
    pub quota_bytes: Option<i64>,
    /// 用户级规则模板；缺省 / `null` = 跟随套餐 / 全局默认。
    #[serde(default)]
    pub rule_template_id: Option<String>,
    /// 用户级订阅模板；缺省 / `null` = 跟随套餐 / 无模板（硬编码分组）。
    #[serde(default)]
    pub subscription_template_id: Option<String>,
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateUser>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let username = validate_username(&req.username)?;
    validate_password(&req.password)?;
    validate_quota_bytes(req.quota_bytes)?;
    let rule_template_id =
        validate_optional_rule_template_id(&state, req.rule_template_id.as_deref()).await?;
    let subscription_template_id = super::packages::validate_optional_subscription_template_id(
        &state,
        req.subscription_template_id.as_deref(),
    )
    .await?;
    let role = match req.role.as_deref() {
        Some(role) => normalize_enum("角色", role, ROLES)?,
        None => "user".to_string(),
    };

    if repo::users::find_by_username(&state.db.pool, &username)
        .await?
        .is_some()
    {
        return Err(AppError::coded("user.username_taken", None, "用户名已存在"));
    }

    let created = repo::users::create(
        &state.db.pool,
        repo::users::NewUser {
            username,
            password: req.password,
            role,
            quota_bytes: req.quota_bytes,
            rule_template_id,
            subscription_template_id,
        },
    )
    .await?;

    crate::audit::record(
        &state,
        &user.0,
        "user.create",
        &created.id,
        json!({
            "username": &created.username,
            "role": &created.role,
            "quota_bytes": created.quota_bytes,
            "rule_template_id": created.rule_template_id,
            "subscription_template_id": created.subscription_template_id,
        }),
    )
    .await;

    Ok(Json(user_view(&state, &created.id).await?))
}

#[derive(Deserialize)]
pub struct UpdateUser {
    pub role: Option<String>,
    pub status: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    pub quota_bytes: Patch<i64>,
    /// 三态：缺失 = 不改；`null` = 解绑；具体 id = 绑定。
    #[serde(default)]
    pub rule_template_id: Patch<String>,
    /// 三态：缺失 = 不改；`null` = 解绑；具体 id = 绑定。
    #[serde(default)]
    pub subscription_template_id: Patch<String>,
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    jar: CookieJar,
    Path(id): Path<String>,
    Json(req): Json<UpdateUser>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if req.role.is_none()
        && req.status.is_none()
        && req.password.is_none()
        && !req.quota_bytes.is_set()
        && !req.rule_template_id.is_set()
        && !req.subscription_template_id.is_set()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供一个可更新字段",
        ));
    }

    let role = match req.role.as_deref() {
        Some(role) => Some(normalize_enum("角色", role, ROLES)?),
        None => None,
    };
    let status = match req.status.as_deref() {
        Some(status) => Some(normalize_enum("状态", status, STATUSES)?),
        None => None,
    };
    // 管理员重置**其他用户**密码 / 停用账号要吊销目标用户的全部会话（含其它设备）：
    // * 改密后旧密码签发的 Cookie 必须立即失效；
    // * 停用后即使重新启用，也不能让停用前留下的旧 Cookie 复活。
    // 管理员在用户管理里改**自己**的密码时，与会员自助改密同一策略：吊销
    // 其它会话、保留当前 Cookie（否则会被立刻踢回登录页）；API Token 调用没有
    // 当前 Cookie 会话，按全失效处理。会员自助改密（`/api/v1/me/password`）
    // 不走这里，也保留当前会话。
    let revoke_sessions =
        req.password.is_some() || status.as_deref().is_some_and(|status| status != "active");
    if let Some(password) = &req.password {
        validate_password(password)?;
    }
    if req.quota_bytes.is_set() {
        validate_quota_bytes(req.quota_bytes.value())?;
    }
    let rule_template_id = match req.rule_template_id {
        Patch::Missing => Patch::Missing,
        Patch::Null => Patch::Null,
        Patch::Value(id) => Patch::Value(validate_rule_template_id(&state, &id).await?),
    };
    let subscription_template_id = match req.subscription_template_id {
        Patch::Missing => Patch::Missing,
        Patch::Null => Patch::Null,
        Patch::Value(id) => {
            Patch::Value(super::packages::validate_subscription_template_id(&state, &id).await?)
        }
    };

    // 防止管理员把自己锁在门外。比较的是真实操作者用户 id：API Token 的
    // 合成身份 id 是 token id，必须用 token 的属主用户 id 才能拦住
    // 「用自己名下的 admin token 降级 / 禁用 / 删除自己」。
    let is_self = user.creator_user_id() == Some(id.as_str());
    if is_self && role.as_deref() == Some("user") {
        return Err(AppError::coded(
            "user.cannot_demote_self",
            None,
            "不能把自己降级为普通用户",
        ));
    }
    if is_self && status.as_deref() == Some("disabled") {
        return Err(AppError::coded(
            "user.cannot_disable_self",
            None,
            "不能禁用自己的账号（否则将无法登录后台）",
        ));
    }

    // 审计要给出「改了什么」，先取一份变更前的快照。
    let before = load_user(&state, &id).await?;

    let updated = repo::users::update(
        &state.db.pool,
        &id,
        repo::users::UpdateUser {
            role,
            status,
            quota_bytes: req.quota_bytes,
            rule_template_id,
            subscription_template_id,
        },
    )
    .await?
    .ok_or_else(|| AppError::not_found("user.not_found", None, "资源不存在"))?;

    if let Some(password) = &req.password {
        if !repo::users::set_password(&state.db.pool, &id, password).await? {
            return Err(AppError::not_found("user.not_found", None, "资源不存在"));
        }
    }

    // 会话清理放在密码/状态落库之后：先让新凭据生效，再一次性吊销旧会话。
    let revoked_sessions = if revoke_sessions {
        let current_token = (id == user.0.id && req.password.is_some())
            .then(|| {
                jar.get(SESSION_COOKIE)
                    .map(|cookie| cookie.value().to_string())
            })
            .flatten();
        match current_token {
            Some(token) => repo::sessions::delete_others(&state.db.pool, &id, &token).await?,
            None => repo::sessions::delete_all_for_user(&state.db.pool, &id).await?,
        }
    } else {
        0
    };

    // 只记字段级变更摘要；密码只记「是否改过」，绝不记内容。
    let changes = crate::audit::diff(vec![
        ("role", json!(before.role), json!(updated.role)),
        ("status", json!(before.status), json!(updated.status)),
        (
            "quota_bytes",
            json!(before.quota_bytes),
            json!(updated.quota_bytes),
        ),
        (
            "rule_template_id",
            json!(before.rule_template_id),
            json!(updated.rule_template_id),
        ),
        (
            "subscription_template_id",
            json!(before.subscription_template_id),
            json!(updated.subscription_template_id),
        ),
        ("password", json!(false), json!(req.password.is_some())),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "user.update",
        &id,
        json!({
            "username": &updated.username,
            "changes": changes,
            "revoked_sessions": revoked_sessions,
        }),
    )
    .await;

    // 状态 / 额度 / 角色都可能改变期望态里的用户（角色还影响成员规则的
    // 管理员豁免）。只改密码或模板这类不影响服务器配置的字段时不额外 bump。
    let entitlement_changed = before.status != updated.status
        || before.quota_bytes != updated.quota_bytes
        || before.role != updated.role;
    let mut response = user_view(&state, &id).await?;
    if entitlement_changed {
        if let Err(error) = crate::enforcement::mark_user_servers_dirty(&state, &id).await {
            tracing::error!(user_id = %id, error = %error, "改用户资格后标记期望态失败");
        }
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        response = super::desired::with_write_fields(response, &confirmation);
    }
    Ok(Json(response))
}

/// 管理端重置账户累计用量：对齐当前有效周期内（raw active 且未过期，含已用尽）
/// 套餐实例的已用量，与日重置候选同口径。
///
/// 账户总额度 `users.quota_bytes` 是 `users.used_bytes` 的跨套餐总闸；旧用户
/// 的历史累计（已过期 / 已用尽套餐的用量）可能把新购的卡永久锁死。本接口
/// 不删除任何流量记录，只把累计基线重新对齐到当前可用卡，随后按普通资格
/// 变更触发期望态收敛。写审计、返回权威用户视图。
pub async fn reset_account_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let before = load_user(&state, &id).await?;
    let now = repo::now();
    let Some(after_used) = repo::users::reset_account_usage(&state.db.pool, &id, now).await? else {
        return Err(AppError::not_found("user.not_found", None, "资源不存在"));
    };
    crate::audit::record(
        &state,
        &user.0,
        "user.reset_account_usage",
        &id,
        json!({
            "username": &before.username,
            "before_used_bytes": before.used_bytes,
            "after_used_bytes": after_used,
        }),
    )
    .await;

    let mut response = user_view(&state, &id).await?;
    if before.used_bytes != after_used {
        if let Err(error) = crate::enforcement::mark_user_servers_dirty(&state, &id).await {
            tracing::error!(user_id = %id, error = %error, "重置账户用量后标记期望态失败");
        }
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        response = super::desired::with_write_fields(response, &confirmation);
    }
    Ok(Json(response))
}

pub async fn delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if user.creator_user_id() == Some(id.as_str()) {
        return Err(AppError::coded(
            "user.cannot_delete_self",
            None,
            "不能删除自己",
        ));
    }
    let removed = load_user(&state, &id).await?;
    let outcome =
        repo::users::delete_with_redeem_recipient(&state.db.pool, &id, Some(&user.0.id)).await?;
    // 仍有 pending / paid 未完成订单：不删除、不审计、不标脏，返回明确 409。
    if outcome.open_orders > 0 {
        return Err(AppError::conflict(
            "user.open_orders_exist",
            Some(json!({ "user_id": &id, "open_orders": outcome.open_orders })),
            "该用户还有未完成的订单，请先取消或完成后再删除 / \
             This user still has open orders; cancel or fulfill them before deleting the user",
        ));
    }
    if !outcome.deleted {
        return Err(AppError::not_found("user.not_found", None, "资源不存在"));
    }
    crate::audit::record(
        &state,
        &user.0,
        "user.delete",
        &id,
        json!({
            "username": &removed.username,
            "role": &removed.role,
            "status": &removed.status,
            "affected_servers": outcome.affected_servers.len(),
            "reassigned_redeem_codes": outcome.reassigned_redeem_codes,
            "deleted_orders": outcome.deleted_orders,
            "deleted_orders_amount_cents": outcome.deleted_orders_amount_cents,
        }),
    )
    .await;

    // 用户的套餐实例随外键级联删除：所有有启用节点的服务器都要重算授权。
    if let Err(error) = crate::enforcement::mark_user_servers_dirty(&state, &id).await {
        tracing::warn!(user_id = %id, error = %error, "用户删除后标记节点服务器失败");
    }
    // 删除会同时移除该用户的节点 client 与自助转发/链；订阅已经立即变化，
    // 服务器期望态必须同步收敛，不能等去抖/对账。
    let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({ "ok": true }),
        &confirmation,
    )))
}

pub async fn list_user_packages(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(user_id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    load_user(&state, &user_id).await?;
    let items = repo::user_packages::list_views_by_user(&state.db.pool, &user_id).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateUserPackage {
    pub package_id: String,
    /// 缺失 = 按套餐周期算到期；显式 null = 永久；具体值 = 指定时间。
    #[serde(default)]
    pub expires_at: Patch<i64>,
    #[serde(default)]
    pub quota_override: Option<i64>,
    pub reset_day: Option<i64>,
}

pub async fn create_user_package(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(user_id): Path<String>,
    Json(req): Json<CreateUserPackage>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    load_user(&state, &user_id).await?;

    let package = repo::packages::find_by_id(&state.db.pool, &req.package_id)
        .await?
        .ok_or_else(|| AppError::not_found("package.not_found", None, "资源不存在"))?;

    validate_quota_override(req.quota_override)?;
    if let Some(reset_day) = req.reset_day {
        validate_reset_day(reset_day)?;
    }

    let now = repo::now();
    // 到期时间与 reset_day 的继承都在仓储的 BEGIN IMMEDIATE 事务内计算：
    // 并发同模板绑卡不会读到同一旧基线而丢失一个周期。
    let expiry = match req.expires_at {
        Patch::Value(ts) => {
            // 显式到期时间必须有合理上界：否则 i64::MAX 这类值会进入日期换算，
            // 也容易把「100 年套餐」当成误操作。越界返回可翻译 400 错码。
            pierwave_domain::time::ensure_explicit_expiry_valid(ts, now)?;
            repo::user_packages::BindExpiry::Fixed(Some(ts))
        }
        Patch::Null => repo::user_packages::BindExpiry::Fixed(None),
        // 按周期算的到期日落在 UTC+8 自然日的 23:59:59，而不是「绑定时刻 + N×86400」。
        // 同模板仍有未过期实例时从其最晚到期时间顺延（续期），过期实例不作基线。
        Patch::Missing => repo::user_packages::BindExpiry::ByPeriod,
    };

    let item = repo::user_packages::bind_atomic(
        &state.db.pool,
        &user_id,
        &package,
        repo::user_packages::NewBinding {
            quota_override: req.quota_override,
            expiry,
            reset_day: req.reset_day,
        },
    )
    .await?;

    // 新绑卡可能让用户从「不可用」变「可用」：标记 dirty 后由
    // write_apply_all_servers 立即下发；失败保留队列重试与 5 分钟对账兜底。
    if let Err(error) = crate::enforcement::mark_user_servers_dirty(&state, &user_id).await {
        tracing::error!(%user_id, error = %error, "绑卡后标记期望态失败");
    }

    crate::audit::record(
        &state,
        &user.0,
        "user_package.bind",
        &item.id,
        json!({
            "user_id": &user_id,
            "package_id": &item.package_id,
            "package_name": &item.package_name,
            "quota_override": item.quota_override,
            "quota_bytes": item.quota_bytes,
            "expires_at": item.expires_at,
            "reset_day": item.reset_day,
        }),
    )
    .await;

    let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({ "item": item }),
        &confirmation,
    )))
}

#[derive(Deserialize)]
pub struct UpdateUserPackage {
    #[serde(default)]
    pub expires_at: Patch<i64>,
    #[serde(default)]
    pub quota_override: Patch<i64>,
    #[serde(default)]
    pub reset_day: Patch<i64>,
    pub status: Option<String>,
}

pub async fn update_user_package(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateUserPackage>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if !req.expires_at.is_set()
        && !req.quota_override.is_set()
        && !req.reset_day.is_set()
        && req.status.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供一个可更新字段",
        ));
    }

    if req.quota_override.is_set() {
        validate_quota_override(req.quota_override.value())?;
    }
    if let Some(reset_day) = req.reset_day.value() {
        validate_reset_day(reset_day)?;
    }
    let status = match req.status.as_deref() {
        Some(status) => Some(normalize_enum("状态", status, STATUSES)?),
        None => None,
    };

    let before = repo::user_packages::find_view_by_id(&state.db.pool, &id)
        .await?
        .ok_or_else(|| AppError::not_found("user_package.not_found", None, "资源不存在"))?;

    if let Patch::Value(ts) = &req.expires_at {
        // 与创建同一条上界规则：显式改到期也不接受 i64::MAX / 负值。
        pierwave_domain::time::ensure_explicit_expiry_valid(*ts, repo::now())?;
    }

    let item = repo::user_packages::update(
        &state.db.pool,
        &id,
        repo::user_packages::UpdateUserPackage {
            expires_at: req.expires_at,
            quota_override: req.quota_override,
            reset_day: req.reset_day,
            status,
        },
    )
    .await?
    .ok_or_else(|| AppError::not_found("user_package.not_found", None, "资源不存在"))?;

    // 额度 / 到期 / 状态任一变更都可能跨过可用边界：立刻标记该用户涉及的服务器，
    // 由 apply 时的快照差集决定移除还是恢复；5 分钟对账仍作兜底。
    if let Err(error) = crate::enforcement::mark_user_servers_dirty(&state, &item.user_id).await {
        tracing::error!(user_id = %item.user_id, error = %error, "改套餐后标记期望态失败");
    }

    let changes = crate::audit::diff(vec![
        (
            "quota_override",
            json!(before.quota_override),
            json!(item.quota_override),
        ),
        (
            "quota_bytes",
            json!(before.quota_bytes),
            json!(item.quota_bytes),
        ),
        (
            "expires_at",
            json!(before.expires_at),
            json!(item.expires_at),
        ),
        ("reset_day", json!(before.reset_day), json!(item.reset_day)),
        ("status", json!(before.raw_status), json!(item.raw_status)),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "user_package.update",
        &item.id,
        json!({
            "user_id": &item.user_id,
            "package_id": &item.package_id,
            "package_name": &item.package_name,
            "changes": changes,
        }),
    )
    .await;

    let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
    Ok(Json(super::desired::with_write_fields(
        json!({ "item": item }),
        &confirmation,
    )))
}

/// 批量续期允许的天数范围；与前端输入校验保持一致。
const BATCH_RENEW_MIN_DAYS: i64 = 1;
const BATCH_RENEW_MAX_DAYS: i64 = 365;

#[derive(Deserialize)]
pub struct BatchRenewUserPackages {
    pub days: i64,
}

/// 对所有**已过期**的套餐实例续期。
///
/// 到期时间从请求处理时刻（`now`）起顺延，而不是从原到期时间起算；重复/
/// 并发请求不会把同一实例顺延两次（见
/// [`repo::user_packages::batch_renew_expired`] 的并发说明）。
pub async fn batch_renew_user_packages(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<BatchRenewUserPackages>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if !(BATCH_RENEW_MIN_DAYS..=BATCH_RENEW_MAX_DAYS).contains(&req.days) {
        return Err(AppError::coded(
            "package_instance.batch_renew_days_invalid",
            Some(json!({
                "min": BATCH_RENEW_MIN_DAYS,
                "max": BATCH_RENEW_MAX_DAYS,
            })),
            format!("续期天数必须在 {BATCH_RENEW_MIN_DAYS}-{BATCH_RENEW_MAX_DAYS} 天之间"),
        ));
    }

    let updated =
        repo::user_packages::batch_renew_expired(&state.db.pool, req.days, repo::now()).await?;

    // 过期实例恢复可用后，Agent 侧要重新注入这些用户；失败只记日志，
    // 5 分钟对账仍会兜底。
    if updated > 0 {
        if let Err(error) = crate::enforcement::mark_all_servers_dirty(&state).await {
            tracing::error!(updated, error = %error, "批量续期后标记期望态失败");
        }
    }

    crate::audit::record(
        &state,
        &user.0,
        "package_instance.batch_renew",
        "user_packages",
        json!({ "days": req.days, "updated": updated }),
    )
    .await;

    let mut response = json!({ "updated": updated });
    if updated > 0 {
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        response = super::desired::with_write_fields(response, &confirmation);
    }
    Ok(Json(response))
}

pub async fn delete_user_package(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let removed = repo::user_packages::find_view_by_id(&state.db.pool, &id).await?;
    match repo::user_packages::delete(&state.db.pool, &id).await? {
        repo::user_packages::DeleteOutcome::Deleted => {}
        repo::user_packages::DeleteOutcome::NotFound => {
            return Err(AppError::not_found(
                "user_package.not_found",
                None,
                "资源不存在",
            ));
        }
        repo::user_packages::DeleteOutcome::ReferencedByOrder { order_id } => {
            return Err(AppError::conflict(
                "user_package.referenced_by_order",
                Some(json!({
                    "order_id": order_id,
                    "user_id": removed.as_ref().map(|item| item.user_id.clone()),
                    "package_instance_id": &id,
                })),
                "该套餐实例由已完成订单开通，不能解绑或删除 / \
                 This package instance was provisioned by a fulfilled order and cannot be unbound or deleted",
            ));
        }
    }
    if let Some(removed) = removed {
        crate::audit::record(
            &state,
            &user.0,
            "user_package.unbind",
            &id,
            json!({
                "user_id": &removed.user_id,
                "package_id": &removed.package_id,
                "package_name": &removed.package_name,
            }),
        )
        .await;
        // 解绑同样立即收紧期望态，不能等 30s 去抖才把 client 移除。
        if let Err(error) =
            crate::enforcement::mark_user_servers_dirty(&state, &removed.user_id).await
        {
            tracing::error!(user_id = %removed.user_id, error = %error, "解绑套餐后标记期望态失败");
        }
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        return Ok(Json(super::desired::with_write_fields(
            json!({ "ok": true }),
            &confirmation,
        )));
    }
    Ok(Json(json!({ "ok": true })))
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

    async fn request_text(
        app: &Router,
        cookie: Option<&str>,
        method: Method,
        uri: &str,
    ) -> (StatusCode, String) {
        let mut builder = Request::builder().method(method).uri(uri);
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
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    #[tokio::test]
    async fn user_listing_and_package_binding_flow() {
        let (app, _state, admin) = setup().await;

        // 建用户：响应里不能出现 password_hash。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "alice", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(!body.to_string().contains("password_hash"));
        let alice_id = body["user"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["user"]["username"], "alice");
        assert_eq!(body["user"]["role"], "user");
        assert_eq!(body["user"]["status"], "active");
        assert_eq!(body["user"]["packages"].as_array().unwrap().len(), 0);
        assert_eq!(body["user"]["package_count"], 0);

        // 列表可见，同样不回显密码哈希。
        let (status, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/users?q=ali", None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!body.to_string().contains("password_hash"));
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["username"], "alice");

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=nobody",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());

        // 重复用户名 → 400。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "alice", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("已存在"));

        // 两张不同额度的套餐模板。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000, "period_days": 30})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let monthly = body["package"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["package"]["direction"], "both");
        assert_eq!(body["package"]["node_ratio"], 1.0);

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "年卡", "quota_bytes": 12000, "period_days": 365})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let yearly = body["package"]["id"].as_str().unwrap().to_string();

        // 绑两张卡：一张覆盖额度，一张继承套餐额度。
        let bind_uri = format!("/api/v1/users/{alice_id}/packages");
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &bind_uri,
            Some(json!({
                "package_id": &monthly,
                "quota_override": 100,
                "expires_at": 2_000_000_000_i64,
                "reset_day": 5
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["package_name"], "月卡");
        assert_eq!(body["item"]["quota_bytes"], 100);
        assert_eq!(body["item"]["expires_at"], 2_000_000_000_i64);
        assert_eq!(body["item"]["reset_day"], 5);
        assert_eq!(body["item"]["status"], "active");

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &bind_uri,
            Some(json!({"package_id": &yearly})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["package_name"], "年卡");
        assert_eq!(body["item"]["quota_bytes"], 12000);
        // expires_at 缺省时按套餐周期自动计算。
        assert!(body["item"]["expires_at"].as_i64().unwrap() > repo::now());
        let yearly_binding = body["item"]["id"].as_str().unwrap().to_string();

        // 列表一次装配出两张卡，额度互相独立。
        let (status, body) = request(&app, Some(&admin), Method::GET, "/api/v1/users", None).await;
        assert_eq!(status, StatusCode::OK);
        let alice = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|user| user["id"] == alice_id.as_str())
            .unwrap();
        let packages = alice["packages"].as_array().unwrap();
        assert_eq!(packages.len(), 2);
        assert_eq!(alice["package_count"], 2, "package_count 与 packages 一致");
        let quota_of = |package_id: &str| {
            packages
                .iter()
                .find(|item| item["package_id"] == package_id)
                .unwrap()["quota_bytes"]
                .as_i64()
                .unwrap()
        };
        assert_eq!(quota_of(&monthly), 100);
        assert_eq!(quota_of(&yearly), 12000);
        let monthly_binding = packages
            .iter()
            .find(|item| item["package_id"] == monthly.as_str())
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // quota_override = 0 表示显式不限：生效额度原样返回 0，与「继承」的 null 区分。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{yearly_binding}"),
            Some(json!({"quota_override": 0})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["quota_bytes"], 0);

        // 删除仍被引用的套餐 → 400，并提示占用数量。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/packages/{monthly}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let error = body["error"].as_str().unwrap();
        assert!(
            error.contains("还有 1 个有效实例在用"),
            "references 统计的是有效实例，不是用户：{error}"
        );

        // 解绑后套餐可以删除。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/user-packages/{monthly_binding}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        let (status, _) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/packages/{monthly}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // 删用户级联清掉名下实例，随后年卡也能删。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/users/{alice_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        let (status, _) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/packages/{yearly}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    /// 分页测试要造 200+ 用户：走 `repo::users::create` 会对每个用户做一次
    /// Argon2 哈希，测试会从毫秒级变成十秒级；这里只关心列表/分页字段，直接插行。
    ///
    /// 所有 seed 用户共享同一个 `created_at`，页面顺序由 `rowid DESC` 决定，
    /// 正好覆盖线上 `created_at DESC, rowid DESC` 的并列排序键。
    async fn seed_users(state: &AppState, count: usize) {
        for index in 0..count {
            let id = uuid::Uuid::new_v4().to_string();
            let short_code = uuid::Uuid::new_v4().simple().to_string()[..10].to_string();
            sqlx::query(
                "INSERT INTO users
                    (id, username, password_hash, role, status, short_code,
                     short_code_updated_at, created_at, updated_at)
                 VALUES (?, ?, 'unused', 'user', 'active', ?, 0, 1, 1)",
            )
            .bind(&id)
            .bind(format!("member{index:03}"))
            .bind(&short_code)
            .execute(&state.db.pool)
            .await
            .unwrap();
        }
    }

    /// 新分页契约：`total` / `limit` / `offset`，且旧客户端不传 `offset` 时
    /// 行为不变（还是返回前 200 条）。
    #[tokio::test]
    async fn user_listing_paginates_with_total_and_keeps_legacy_default() {
        let (app, state, admin) = setup().await;
        seed_users(&state, 205).await;

        // 不传 offset / limit：旧客户端拿到的仍是前 200 条，只是多了分页元信息。
        let (status, body) = request(&app, Some(&admin), Method::GET, "/api/v1/users", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 206, "205 个 seed 用户 + admin");
        assert_eq!(body["limit"], 200);
        assert_eq!(body["offset"], 0);
        assert!(!body.to_string().contains("password_hash"));
        let first = body["items"].as_array().unwrap();
        assert_eq!(first.len(), 200);
        assert_eq!(first[0]["username"], "admin", "created_at 最新的在前");
        assert_eq!(first[1]["username"], "member204", "并列时按 rowid DESC");
        assert_eq!(first[199]["username"], "member006");

        // offset=200：第二页只有剩余 6 人，与第一页无重叠；total 不随页变化。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?offset=200",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 206);
        assert_eq!(body["limit"], 200);
        assert_eq!(body["offset"], 200);
        let second = body["items"].as_array().unwrap();
        assert_eq!(second.len(), 6);
        assert_eq!(second[0]["username"], "member005");
        assert_eq!(second[5]["username"], "member000");
        let first_page_ids: Vec<&str> = first.iter().map(|u| u["id"].as_str().unwrap()).collect();
        assert!(
            second
                .iter()
                .all(|u| !first_page_ids.contains(&u["id"].as_str().unwrap())),
            "两页不能重叠：{body}"
        );

        // limit=1：单条页 + offset 组合。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?limit=1&offset=1",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["limit"], 1);
        assert_eq!(body["offset"], 1);
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["username"], "member204");

        // offset 超过 total：合法请求，返回空页而不是 400/404。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?offset=10000",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 206);
        assert_eq!(body["offset"], 10000);
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    /// `q` 与 `total` 同口径：搜索后的 total 是命中总数，不是全表人数；
    /// 翻页只在命中集合内切，最后一页可以不足 limit，再往后是空页。
    #[tokio::test]
    async fn user_listing_search_paginates_and_counts_the_same_scope() {
        let (app, state, admin) = setup().await;
        seed_users(&state, 205).await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=member1&limit=10&offset=0",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 100, "member100..member199");
        assert_eq!(body["limit"], 10);
        assert_eq!(body["offset"], 0);
        let first = body["items"].as_array().unwrap();
        assert_eq!(first.len(), 10);
        assert_eq!(first[0]["username"], "member199", "并列时按 rowid DESC");
        assert!(
            first
                .iter()
                .all(|u| u["username"].as_str().unwrap().starts_with("member1")),
            "{body}"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=member1&limit=10&offset=90",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 100, "翻页不改变 total");
        let second = body["items"].as_array().unwrap();
        assert_eq!(second.len(), 10);
        assert_eq!(second[0]["username"], "member109");
        assert_eq!(second[9]["username"], "member100");

        // 命中集合的最后一页 + 之后的空页。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=member1&limit=10&offset=100",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 100);
        assert!(body["items"].as_array().unwrap().is_empty());

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=nobody&limit=10&offset=0",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 0);
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    /// 非法 / 越界的 `limit` / `offset` → 400，带稳定错误码与 `params`，
    /// 前端可以翻译；不做静默夹取（旧实现把 limit=0 夹成 1）。
    #[tokio::test]
    async fn user_listing_rejects_invalid_pagination_parameters() {
        let (app, _state, admin) = setup().await;

        for (query, code) in [
            ("limit=abc", "query.limit_invalid"),
            ("limit=0", "query.limit_out_of_range"),
            ("limit=201", "query.limit_out_of_range"),
            ("offset=abc", "query.offset_invalid"),
            ("offset=-1", "query.offset_out_of_range"),
        ] {
            let uri = format!("/api/v1/users?{query}");
            let (status, body) = request(&app, Some(&admin), Method::GET, &uri, None).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], code, "{uri}: {body}");
            assert!(
                body["params"]["min"].is_number(),
                "{uri}: 错误码必须带可翻译的 params：{body}"
            );
        }

        // 边界值本身必须合法；offset 没有上界，大 offset 是空页不是错误。
        for uri in [
            "/api/v1/users?limit=1&offset=0",
            "/api/v1/users?limit=200&offset=0",
            "/api/v1/users?offset=999999999",
        ] {
            let (status, body) = request(&app, Some(&admin), Method::GET, uri, None).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        }
    }

    /// 管理员重置密码 / 停用账号必须吊销目标用户的**全部**会话：
    /// 旧 Cookie 立即 401，其他用户不受影响，重新启用也不会让旧 Cookie 复活。
    #[tokio::test]
    async fn admin_password_reset_and_disable_revoke_all_sessions() {
        let (app, state, admin) = setup().await;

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
        let bob = repo::users::create(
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

        let (alice_token_a, _) = repo::sessions::create(&state.db.pool, &alice.id, 3600, None)
            .await
            .unwrap();
        let (alice_token_b, _) = repo::sessions::create(&state.db.pool, &alice.id, 3600, None)
            .await
            .unwrap();
        let (bob_token, _) = repo::sessions::create(&state.db.pool, &bob.id, 3600, None)
            .await
            .unwrap();
        let cookie = |token: &str| format!("{}={token}", crate::auth::SESSION_COOKIE);
        let alice_a = cookie(&alice_token_a);
        let alice_b = cookie(&alice_token_b);
        let bob_cookie = cookie(&bob_token);

        // 改密前：两个 alice 会话都能用。
        for cookie in [&alice_a, &alice_b] {
            let (status, _) =
                request(&app, Some(cookie), Method::GET, "/api/v1/me/summary", None).await;
            assert_eq!(status, StatusCode::OK);
        }

        // 管理员重置 alice 密码：该用户全部会话（两台设备）都失效。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", alice.id),
            Some(json!({"password": "newpassword123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        for cookie in [&alice_a, &alice_b] {
            let (status, _) =
                request(&app, Some(cookie), Method::GET, "/api/v1/me/summary", None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "旧 Cookie 必须被吊销");
        }
        assert!(
            repo::sessions::list_for_user(&state.db.pool, &alice.id)
                .await
                .unwrap()
                .is_empty(),
            "改密后库里不能残留 alice 的会话行"
        );

        // 其他用户不受影响。
        let (status, _) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "不能误伤其他用户");

        // 用新密码重新登录（模拟另一台设备），再停用账号。
        let (alice_new_token, _) = repo::sessions::create(&state.db.pool, &alice.id, 3600, None)
            .await
            .unwrap();
        let alice_new = cookie(&alice_new_token);
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", alice.id),
            Some(json!({"status": "disabled"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["user"]["status"], "disabled");
        let (status, _) = request(
            &app,
            Some(&alice_new),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "停用后旧 Cookie 必须 401");
        assert!(
            repo::sessions::list_for_user(&state.db.pool, &alice.id)
                .await
                .unwrap()
                .is_empty(),
            "停用后库里不能残留 alice 的会话行"
        );

        // 重新启用不会恢复旧会话：旧 Cookie 仍然 401，bob 依旧可用。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", alice.id),
            Some(json!({"status": "active"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["user"]["status"], "active");
        let (status, _) = request(
            &app,
            Some(&alice_new),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "重新启用后旧 Cookie 不能复活"
        );
        let (status, _) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn admin_guards_and_chinese_validation() {
        let (app, state, admin) = setup().await;

        // 普通用户调用管理接口 → 403。
        let bob = repo::users::create(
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
        let (token, _) = repo::sessions::create(&state.db.pool, &bob.id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let (status, body) =
            request(&app, Some(&bob_cookie), Method::GET, "/api/v1/users", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");

        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "偷偷建的套餐"})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");

        let (status, body) = request(&app, None, Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "未登录");

        // 不能删除自己。
        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/users/{admin_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("不能删除自己"));

        // 不能把自己从 admin 降成 user。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({"role": "user"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("降级"));

        // 也不能把自己禁用（等于把后台锁死）。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{admin_id}"),
            Some(json!({"status": "disabled"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("禁用自己"));

        // 用户字段校验。
        for (bad, expected_code) in [
            (
                json!({"username": "ab", "password": "password123"}),
                "user.username_length_invalid",
            ),
            (
                json!({"username": "charlie", "password": "short"}),
                "user.password_too_short",
            ),
            (
                json!({"username": "charlie", "password": "password123", "role": "root"}),
                "common.enum_invalid",
            ),
            (
                json!({"username": "charlie", "password": "password123", "quota_bytes": -1}),
                "package.quota_negative",
            ),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/users",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert_eq!(body["code"], expected_code, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }

        // 下限放进 params，前端词典不需要把 8 写死。
        let (_, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "shortpw", "password": "short"})),
        )
        .await;
        assert_eq!(body["code"], "user.password_too_short");
        assert_eq!(body["params"]["min"], 8);

        // 套餐字段校验。
        for bad in [
            json!({"name": "  "}),
            json!({"name": "x", "period_days": 0}),
            json!({"name": "x", "period_days": 3651}),
            json!({"name": "x", "direction": "sideways"}),
            json!({"name": "x", "node_ratio": 0}),
            json!({"name": "x", "node_ratio": 10.5}),
            json!({"name": "x", "quota_bytes": -5}),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/packages",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }

        // 绑卡时 reset_day / quota_override 校验。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        let bind_uri = format!("/api/v1/users/{}/packages", bob.id);

        for bad in [
            json!({"package_id": &package_id, "reset_day": 32}),
            json!({"package_id": &package_id, "reset_day": 0}),
            json!({"package_id": &package_id, "quota_override": -1}),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                &bind_uri,
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }

        // PATCH 用户：quota_bytes 显式 null 表示不限，且空 PATCH 被拒绝。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", bob.id),
            Some(json!({"quota_bytes": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["user"]["quota_bytes"].is_null());

        let (status, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", bob.id),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{}", bob.id),
            Some(json!({"status": "frozen"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("状态"));
    }

    #[tokio::test]
    async fn clearing_quota_override_falls_back_to_package_quota() {
        let (app, _state, admin) = setup().await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["user_count"], 0, "新建套餐没有引用");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "alice", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let user_id = body["user"]["id"].as_str().unwrap().to_string();

        let bind_uri = format!("/api/v1/users/{user_id}/packages");
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &bind_uri,
            Some(json!({"package_id": &package_id, "quota_override": 100})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["quota_override"], 100);
        assert_eq!(body["item"]["quota_bytes"], 100);
        let binding_id = body["item"]["id"].as_str().unwrap().to_string();

        // 核心验收点：显式 null 把覆写清回继承，生效额度回落到套餐值。
        let item_uri = format!("/api/v1/user-packages/{binding_id}");
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &item_uri,
            Some(json!({"quota_override": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body["item"]["quota_override"].is_null(),
            "PATCH 后视图必须回显 null：{body}"
        );
        assert_eq!(body["item"]["quota_bytes"], 1000);

        // GET 再确认一次（不是只在 PATCH 响应里正确）。
        let (status, body) = request(&app, Some(&admin), Method::GET, &bind_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let item = &body["items"][0];
        assert!(item["quota_override"].is_null());
        assert_eq!(item["quota_bytes"], 1000);

        // 显式 0 与 null 语义不同：0 = 不限，且原样回显。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &item_uri,
            Some(json!({"quota_override": 0})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["quota_override"], 0);
        assert_eq!(body["item"]["quota_bytes"], 0);

        // 再清回继承一次，证明两个方向都可逆。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &item_uri,
            Some(json!({"quota_override": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["item"]["quota_override"].is_null());
        assert_eq!(body["item"]["quota_bytes"], 1000);
    }

    #[tokio::test]
    async fn package_instance_status_is_computed_by_view() {
        let (app, state, admin) = setup().await;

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
                name: "月卡".into(),
                quota_bytes: Some(1000),
                period_days: None,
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
        let bind_uri = format!("/api/v1/users/{}/packages", alice.id);

        let bind = |body: Value| {
            let app = app.clone();
            let admin = admin.clone();
            let bind_uri = bind_uri.clone();
            async move {
                let (status, body) =
                    request(&app, Some(&admin), Method::POST, &bind_uri, Some(body)).await;
                assert_eq!(status, StatusCode::OK, "绑卡失败：{body}");
                body["item"]["id"].as_str().unwrap().to_string()
            }
        };

        let active_id = bind(json!({"package_id": &package.id})).await;
        let expired_id = bind(json!({
            "package_id": &package.id,
            "expires_at": repo::now() - 3600
        }))
        .await;
        let exhausted_id = bind(json!({"package_id": &package.id})).await;
        let disabled_id = bind(json!({
            "package_id": &package.id,
            "expires_at": repo::now() - 3600
        }))
        .await;
        let unlimited_id = bind(json!({"package_id": &package.id, "quota_override": 0})).await;

        // 已用满 1000/1000 → exhausted；显式不限（0）即使 used 很大也仍是 active。
        assert!(
            repo::user_packages::set_used_bytes(&state.db.pool, &exhausted_id, 1000)
                .await
                .unwrap()
        );
        assert!(
            repo::user_packages::set_used_bytes(&state.db.pool, &unlimited_id, 999_999)
                .await
                .unwrap()
        );

        // disabled 覆盖 expired：原始状态不是 active 时优先显示 disabled。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{disabled_id}"),
            Some(json!({"status": "disabled"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["item"]["status"], "disabled");

        let (status, body) = request(&app, Some(&admin), Method::GET, &bind_uri, None).await;
        assert_eq!(status, StatusCode::OK);
        let status_of = |id: &str| {
            body["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == id)
                .unwrap()["status"]
                .as_str()
                .unwrap()
                .to_string()
        };

        assert_eq!(status_of(&active_id), "active");
        assert_eq!(status_of(&expired_id), "expired");
        assert_eq!(status_of(&exhausted_id), "exhausted");
        assert_eq!(status_of(&disabled_id), "disabled");
        assert_eq!(status_of(&unlimited_id), "active", "0 = 显式不限，不算用尽");
    }

    #[tokio::test]
    async fn package_user_count_tracks_references() {
        let (app, state, admin) = setup().await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let package_id = body["package"]["id"].as_str().unwrap().to_string();

        let mut bindings = Vec::new();
        for username in ["alice", "bob"] {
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
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                &format!("/api/v1/users/{}/packages", user.id),
                Some(json!({"package_id": &package_id})),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            bindings.push(body["item"]["id"].as_str().unwrap().to_string());
        }

        let user_count = |body: &Value| {
            body["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == package_id.as_str())
                .unwrap()["user_count"]
                .as_i64()
                .unwrap()
        };

        let (status, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(user_count(&body), 2, "绑 2 个用户 → user_count = 2");

        let (status, _) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/user-packages/{}", bindings[0]),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(user_count(&body), 1, "解绑一个 → user_count = 1");
    }

    #[tokio::test]
    async fn unknown_rule_template_id_is_400_for_users_and_packages() {
        let (app, state, admin) = setup().await;
        let template = repo::rule_templates::create(
            &state.db.pool,
            repo::rule_templates::NewRuleTemplate {
                name: "绑定用模板".into(),
                description: String::new(),
                rules: vec!["MATCH,DIRECT".into()],
                is_default: false,
            },
        )
        .await
        .unwrap();

        // 用户新建：不存在的模板 → 400 中文。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({
                "username": "bad-template",
                "password": "password123",
                "rule_template_id": "does-not-exist",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("规则模板不存在"),
            "unexpected: {body}"
        );

        // 用户新建：存在的模板 → 视图回显 id。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({
                "username": "bound-user",
                "password": "password123",
                "rule_template_id": &template.id,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["user"]["rule_template_id"], template.id.as_str());
        let user_id = body["user"]["id"].as_str().unwrap().to_string();

        // 用户更新：非法 → 400；合法 → 生效；null → 解绑。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({"rule_template_id": "does-not-exist"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("规则模板不存在"));

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({"rule_template_id": &template.id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["user"]["rule_template_id"], template.id.as_str());

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({"rule_template_id": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["user"]["rule_template_id"].is_null());

        // 套餐新建 / 更新走同一套校验。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "坏模板套餐", "rule_template_id": "does-not-exist"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("规则模板不存在"));

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "绑定模板套餐", "rule_template_id": &template.id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["rule_template_id"], template.id.as_str());
        let package_id = body["package"]["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"rule_template_id": "does-not-exist"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("规则模板不存在"));

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"rule_template_id": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["package"]["rule_template_id"].is_null());
    }

    async fn seed_package(state: &AppState, name: &str) -> String {
        repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: name.into(),
                quota_bytes: Some(1000),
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
        .unwrap()
        .id
    }

    async fn seed_user(state: &AppState, username: &str) -> String {
        repo::users::create(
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
        .unwrap()
        .id
    }

    async fn bind_instance(
        state: &AppState,
        user_id: &str,
        package_id: &str,
        expires_at: Option<i64>,
    ) -> String {
        let package = repo::packages::find_by_id(&state.db.pool, package_id)
            .await
            .unwrap()
            .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            user_id,
            repo::user_packages::NewUserPackage {
                package_id: package_id.to_string(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
        .id
    }

    #[tokio::test]
    async fn batch_renew_only_extends_expired_active_from_now_and_records_audit() {
        let (app, state, admin) = setup().await;
        let package_id = seed_package(&state, "月卡").await;
        let user_id = seed_user(&state, "alice").await;

        let now = repo::now();
        let expired_a = bind_instance(&state, &user_id, &package_id, Some(now - 3600)).await;
        let expired_b = bind_instance(&state, &user_id, &package_id, Some(now - 10 * 86_400)).await;
        let future_expiry = now + 86_400;
        let future = bind_instance(&state, &user_id, &package_id, Some(future_expiry)).await;
        let exhausted = bind_instance(&state, &user_id, &package_id, Some(future_expiry)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &exhausted, 1000)
            .await
            .unwrap();
        let permanent = bind_instance(&state, &user_id, &package_id, None).await;
        let disabled = bind_instance(&state, &user_id, &package_id, Some(now - 3600)).await;
        repo::user_packages::update(
            &state.db.pool,
            &disabled,
            repo::user_packages::UpdateUserPackage {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let before = repo::now();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/user-packages/batch-renew",
            Some(json!({ "days": 30 })),
        )
        .await;
        let after = repo::now();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["updated"], 2, "只续期两张 active 且已过期的实例");

        let views = repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
            .await
            .unwrap();
        let view = |id: &str| views.iter().find(|item| item.id == id).unwrap();

        // 基准必须是「现在」所在业务日（不是原到期时间），且到期时刻对齐
        // UTC+8 日末（与单卡续期同一个 helper）。
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        for id in [&expired_a, &expired_b] {
            let item = view(id);
            let expires_at = item.expires_at.expect("续期后应有到期时间");
            assert!(
                expires_at == expected_before || expires_at == expected_after,
                "批量续期必须对齐业务日末：expires_at={expires_at}, expected={expected_before}/{expected_after}"
            );
            assert_eq!(
                pierwave_domain::time::business_day(expires_at),
                pierwave_domain::time::business_day(before) + 30,
                "批量续期后应落在 now 起第 30 个 UTC+8 自然日"
            );
            assert_eq!(
                pierwave_domain::time::end_of_business_day(expires_at),
                expires_at,
                "到期时刻必须是当日 23:59:59"
            );
            assert_eq!(item.status, "active");
        }

        assert_eq!(
            view(&future).expires_at,
            Some(future_expiry),
            "未过期实例不应被改动"
        );
        assert_eq!(
            view(&exhausted).expires_at,
            Some(future_expiry),
            "只用尽但未过期的实例不应被续期"
        );
        assert_eq!(view(&permanent).expires_at, None, "永久实例不应被改动");
        assert_eq!(view(&disabled).status, "disabled");

        // 审计落库，detail 只有天数和数量，不含用户隐私数据。
        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| {
                entry.action == "package_instance.batch_renew"
                    && entry
                        .detail
                        .as_ref()
                        .and_then(|detail| detail["updated"].as_u64())
                        == Some(2)
            })
            .expect("缺少批量续期审计");
        let detail = entry.detail.as_ref().unwrap();
        assert_eq!(detail["days"], 30);
        assert_eq!(detail["updated"], 2);
        let serialized = detail.to_string();
        assert!(!serialized.contains("alice"));
        assert!(!serialized.contains(&user_id));
        assert!(entry.target.as_deref() == Some("user_packages"));

        // 再次点击：所有实例都已不满足「已过期」，返回 0 且不再叠加天数。
        let renewed = view(&expired_a).expires_at;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/user-packages/batch-renew",
            Some(json!({ "days": 7 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["updated"], 0);
        let views = repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
            .await
            .unwrap();
        let again = views.iter().find(|item| item.id == expired_a).unwrap();
        assert_eq!(again.expires_at, renewed, "重复调用不得叠加续期天数");
    }

    #[tokio::test]
    async fn batch_renew_uses_the_shared_end_of_business_day_calculator() {
        let (_app, state, _admin) = setup().await;
        let package_id = seed_package(&state, "日末卡").await;
        let user_id = seed_user(&state, "bob").await;
        // UTC 2024-01-01 00:00:00 = UTC+8 2024-01-01 08:00:00。
        let fixed_now = 1_704_067_200;
        let expired = bind_instance(&state, &user_id, &package_id, Some(fixed_now - 1)).await;

        let updated = repo::user_packages::batch_renew_expired(&state.db.pool, 30, fixed_now)
            .await
            .unwrap();
        assert_eq!(updated, 1);
        let view = repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.id == expired)
            .unwrap();
        assert_eq!(
            view.expires_at,
            Some(pierwave_domain::time::end_of_business_day_after(
                fixed_now, 30
            )),
            "批量续期与单卡续期必须共用 end_of_business_day_after"
        );
        // 重复执行幂等：续期后不再满足「已过期」，天数不叠加。
        let again = repo::user_packages::batch_renew_expired(&state.db.pool, 7, fixed_now)
            .await
            .unwrap();
        assert_eq!(again, 0);
        let unchanged = repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.id == expired)
            .unwrap();
        assert_eq!(unchanged.expires_at, view.expires_at);
    }

    #[tokio::test]
    async fn concurrent_batch_renew_extends_each_instance_only_once() {
        let (app, state, admin) = setup().await;
        let package_id = seed_package(&state, "月卡").await;
        let user_id = seed_user(&state, "alice").await;
        let expired = bind_instance(&state, &user_id, &package_id, Some(repo::now() - 3600)).await;

        let body = json!({ "days": 30 });
        let before = repo::now();
        let (first, second) = tokio::join!(
            request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/user-packages/batch-renew",
                Some(body.clone()),
            ),
            request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/user-packages/batch-renew",
                Some(body),
            )
        );
        let after = repo::now();

        assert_eq!(first.0, StatusCode::OK, "第一次请求失败：{}", first.1);
        assert_eq!(second.0, StatusCode::OK, "第二次请求失败：{}", second.1);
        let total = first.1["updated"].as_u64().unwrap() + second.1["updated"].as_u64().unwrap();
        assert_eq!(total, 1, "两个并发请求只能有一个命中同一实例");

        let views = repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
            .await
            .unwrap();
        let expires_at = views
            .iter()
            .find(|item| item.id == expired)
            .unwrap()
            .expires_at
            .unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        assert!(
            expires_at == expected_before || expires_at == expected_after,
            "并发请求把天数叠加了：expires_at={expires_at}, expected={expected_before}/{expected_after}"
        );
    }

    #[tokio::test]
    async fn batch_renew_rejects_invalid_days_and_non_admin() {
        let (app, state, admin) = setup().await;
        for days in [0, 366, -1] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/user-packages/batch-renew",
                Some(json!({ "days": days })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "package_instance.batch_renew_days_invalid");
        }

        let normal = seed_user(&state, "bob").await;
        let (token, _) = repo::sessions::create(&state.db.pool, &normal, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/user-packages/batch-renew",
            Some(json!({ "days": 30 })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");
    }

    /// 批量停用超额用户：只动「仍超额且未停用」的账号，过期实例不算超额。
    #[tokio::test]
    async fn batch_disable_over_quota_only_disables_still_exceeded_users() {
        let (app, state, admin) = setup().await;
        let package_id = seed_package(&state, "月卡").await; // 额度 1000
        let now = repo::now();
        let tomorrow = now + 86_400;

        // 实例用满（active、未过期）→ 停用。
        let alice = seed_user(&state, "alice").await;
        let alice_pkg = bind_instance(&state, &alice, &package_id, Some(tomorrow)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &alice_pkg, 1000)
            .await
            .unwrap();

        // 账户总额度用满（没有套餐实例）→ 停用。
        let bob = seed_user(&state, "bob").await;
        repo::users::update(
            &state.db.pool,
            &bob,
            repo::users::UpdateUser {
                quota_bytes: Patch::Value(500),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &bob, 500)
            .await
            .unwrap();

        // 未用满 → 不动。
        let carol = seed_user(&state, "carol").await;
        let carol_pkg = bind_instance(&state, &carol, &package_id, Some(tomorrow)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &carol_pkg, 999)
            .await
            .unwrap();

        // 实例已过期但用满：属于 expired，不是超额 → 不动。
        let erin = seed_user(&state, "erin").await;
        let erin_pkg = bind_instance(&state, &erin, &package_id, Some(now - 3600)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &erin_pkg, 1000)
            .await
            .unwrap();

        // 已经停用的超额账号：保留原状，且不计入本次返回数量。
        let dave = seed_user(&state, "dave").await;
        let dave_pkg = bind_instance(&state, &dave, &package_id, Some(tomorrow)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &dave_pkg, 1000)
            .await
            .unwrap();
        repo::users::update(
            &state.db.pool,
            &dave,
            repo::users::UpdateUser {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 有启用节点时，停用必须让凭据从授权集合里消失（与手动停用同一路径）。
        let (server, _) = repo::servers::create(&state.db.pool, "hk", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("hk-1".into()),
                name: "hk-1".into(),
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

        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server.id)
            .await
            .unwrap();
        // 超额本身已经让 alice 从授权集合里消失（额度判定先于状态），停用是
        // 把这个结果固定下来：之后即使管理员加额度也不会自动恢复。
        assert!(
            !pairs.iter().any(|pair| pair.user_id == alice),
            "超额用户不应还在授权集合里"
        );
        assert!(
            pairs.iter().any(|pair| pair.user_id == carol),
            "未超额用户应有授权"
        );

        // 预检数量：alice + bob；已停用 / 已过期 / 未用满都不算。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 2);

        // 每个账号各留一条会话：批量停用后，被停用账号的会话必须一起清掉。
        for user_id in [&alice, &bob, &carol, &dave] {
            repo::sessions::create(&state.db.pool, user_id, 3600, None)
                .await
                .unwrap();
        }
        assert_eq!(
            repo::sessions::list_for_user(&state.db.pool, &dave)
                .await
                .unwrap()
                .len(),
            1,
            "dave 是手工停用的，批量停用前会话行还在"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["disabled"], 2);

        for user_id in [&alice, &bob] {
            assert!(
                repo::sessions::list_for_user(&state.db.pool, user_id)
                    .await
                    .unwrap()
                    .is_empty(),
                "批量停用后不能残留会话"
            );
        }
        assert!(
            repo::sessions::list_for_user(&state.db.pool, &dave)
                .await
                .unwrap()
                .is_empty(),
            "批量停用顺手清掉历史遗留的已停用账号会话"
        );
        assert_eq!(
            repo::sessions::list_for_user(&state.db.pool, &carol)
                .await
                .unwrap()
                .len(),
            1,
            "未停用用户的会话不能被误删"
        );

        let status_of = |id: &str| {
            let pool = state.db.pool.clone();
            let id = id.to_string();
            async move { repo::users::find_by_id(&pool, &id).await.unwrap().status }
        };
        assert_eq!(status_of(&alice).await, "disabled");
        assert_eq!(status_of(&bob).await, "disabled");
        assert_eq!(status_of(&carol).await, "active", "未超额不能停用");
        assert_eq!(status_of(&erin).await, "active", "过期实例不算超额");
        assert_eq!(status_of(&dave).await, "disabled");

        // 停用后授权集合里只剩未超额的 carol：节点凭据随之失效。
        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert!(
            !pairs.iter().any(|pair| pair.user_id == alice),
            "停用后 alice 不能继续出现在授权集合里"
        );
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].user_id, carol);

        // 审计：动作用例固定，detail 只有数量和阈值，不含任何用户名 / id。
        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| entry.action == "user.bulk_disable_over_quota")
            .expect("缺少批量停用审计");
        assert_eq!(entry.target.as_deref(), Some("users"));
        let detail = entry.detail.as_ref().unwrap();
        assert_eq!(detail["disabled"], 2);
        assert_eq!(detail["threshold"], "used_bytes >= quota_bytes");
        let serialized = detail.to_string();
        for private in ["alice", "bob", "carol", "dave", "erin"] {
            assert!(
                !serialized.contains(private),
                "审计 detail 不应包含用户隐私：{serialized}"
            );
        }
        assert!(!serialized.contains(&alice));
        assert!(!serialized.contains(&bob));

        // 幂等：第二次执行没有人仍处于「超额且未停用」，返回 0。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["disabled"], 0);

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["count"], 0);
    }

    /// 批量停用必须按断流口径「所有有效实例都耗尽」才命中：旧卡超额 +
    /// 一张仍有额度的新卡不能误停；账户额度超限但仍有可用卡的也不误停。
    #[tokio::test]
    async fn batch_disable_over_quota_keeps_users_with_a_usable_instance() {
        let (app, state, admin) = setup().await;
        let small = seed_package(&state, "旧卡 1000").await; // 1000 字节
        let large = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "新卡 200G".into(),
                quota_bytes: Some(200_000_000_000),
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
        .unwrap()
        .id;
        let now = repo::now();
        let tomorrow = now + 86_400;

        // 旧卡用尽 + 新卡 200G 未用：断流仍保留，批量停用不能误伤。
        let mixed = seed_user(&state, "mixed").await;
        let old = bind_instance(&state, &mixed, &small, Some(tomorrow)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &old, 1000)
            .await
            .unwrap();
        let _new = bind_instance(&state, &mixed, &large, Some(tomorrow)).await;

        // 账户总额度过期但还有可用实例：有剩余卡/有效订阅，保留。
        let account_quota = seed_user(&state, "account-quota").await;
        repo::users::update(
            &state.db.pool,
            &account_quota,
            repo::users::UpdateUser {
                quota_bytes: Patch::Value(500),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &account_quota, 500)
            .await
            .unwrap();
        let _account_card = bind_instance(&state, &account_quota, &large, Some(tomorrow)).await;

        // 所有有效实例都耗尽：仍按原逻辑停用。
        let exhausted = seed_user(&state, "all-exhausted").await;
        let first = bind_instance(&state, &exhausted, &small, Some(tomorrow)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &first, 1000)
            .await
            .unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 1, "只有全部耗尽的用户算超额：{body}");

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["disabled"], 1);

        let status_of = |id: &str| {
            let pool = state.db.pool.clone();
            let id = id.to_string();
            async move { repo::users::find_by_id(&pool, &id).await.unwrap().status }
        };
        assert_eq!(
            status_of(&mixed).await,
            "active",
            "旧卡超额但有可用新卡，不能停用"
        );
        assert_eq!(
            status_of(&account_quota).await,
            "active",
            "账户额度超限但仍有可用卡，不能停用"
        );
        assert_eq!(status_of(&exhausted).await, "disabled");

        // 分页 / 搜索过滤下的状态与判定一致。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users?q=mixed&limit=1&offset=0",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["total"], 1);
        assert_eq!(body["items"][0]["username"], "mixed");
        assert_eq!(body["items"][0]["status"], "active");
        assert_eq!(body["items"][0]["package_count"], 2);
    }

    /// 没有超额用户时返回 0；非管理员两个接口都 403。
    #[tokio::test]
    async fn batch_disable_over_quota_returns_zero_when_clean_and_rejects_non_admin() {
        let (app, state, admin) = setup().await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["count"], 0);

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["disabled"], 0);

        // 空跑也要留审计，detail 数量为 0。
        let entries = repo::audit::list(&state.db.pool, 10).await.unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry.action == "user.bulk_disable_over_quota"
                && entry.detail.as_ref().and_then(|d| d["disabled"].as_u64()) == Some(0)));

        let normal = seed_user(&state, "bob").await;
        let (token, _) = repo::sessions::create(&state.db.pool, &normal, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        for (method, uri) in [
            (Method::GET, "/api/v1/users/over-quota/count"),
            (Method::POST, "/api/v1/users/batch-disable-over-quota"),
        ] {
            let (status, body) = request(&app, Some(&cookie), method, uri, Some(json!({}))).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{uri}");
            assert_eq!(body["error"], "权限不足");
        }
        // 普通用户没有被误停用。
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &normal)
                .await
                .unwrap()
                .status,
            "active"
        );
    }

    /// 批量停用永远不会停用管理员：
    /// 1) 仅管理员超额 → 409 拒绝且无人被停用；
    /// 2) 唯一管理员（即使也超额）+ 普通超额 → 只停普通用户，管理员仍能登录。
    #[tokio::test]
    async fn batch_disable_over_quota_never_disables_admin_and_protects_last_admin() {
        let (app, state, admin_cookie) = setup().await;
        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        // 管理员账户额度用满（唯一管理员）。
        repo::users::update(
            &state.db.pool,
            &admin_id,
            repo::users::UpdateUser {
                quota_bytes: Patch::Value(100),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &admin_id, 100)
            .await
            .unwrap();

        // 预检只计普通用户，唯一管理员不算可批量停用对象。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 0, "管理员不计入预检：{body}");

        // 仅管理员超额：拒绝且无人被停用（管理员仍是 active，会话仍在）。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "user.admin_quota_protected", "{body}");
        let admin = repo::users::find_by_id(&state.db.pool, &admin_id)
            .await
            .unwrap();
        assert_eq!(admin.role, "admin");
        assert_eq!(admin.status, "active", "唯一管理员不能被停用");
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/users",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "管理员会话不能被清：{body}");

        // 加入一个普通超额用户：只停普通用户，管理员保持 active 且仍能登录。
        let bob = seed_user(&state, "bob").await;
        repo::users::update(
            &state.db.pool,
            &bob,
            repo::users::UpdateUser {
                quota_bytes: Patch::Value(500),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &bob, 500)
            .await
            .unwrap();
        repo::sessions::create(&state.db.pool, &bob, 3600, None)
            .await
            .unwrap();

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/users/over-quota/count",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 1, "预检只计普通超额用户：{body}");

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/users/batch-disable-over-quota",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["disabled"], 1, "只停普通超标用户：{body}");
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &admin_id)
                .await
                .unwrap()
                .status,
            "active",
            "管理员即使超额也不能被批量停用"
        );
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &bob)
                .await
                .unwrap()
                .status,
            "disabled"
        );
        assert!(
            repo::sessions::list_for_user(&state.db.pool, &bob)
                .await
                .unwrap()
                .is_empty(),
            "被停用的普通用户会话必须清掉"
        );
        assert!(
            !repo::sessions::list_for_user(&state.db.pool, &admin_id)
                .await
                .unwrap()
                .is_empty(),
            "管理员的会话不能被误删"
        );

        // 管理员仍能重新登录。
        let (status, body) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "admin", "password": "devpass" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "管理员仍能登录：{body}");
    }

    /// 并发两次：同一用户只被停用一次，两次返回的数量之和等于人数。
    #[tokio::test]
    async fn concurrent_batch_disable_over_quota_counts_each_user_once() {
        let (app, state, admin) = setup().await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice").await;
        let instance = bind_instance(&state, &alice, &package_id, Some(repo::now() + 86_400)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &instance, 1000)
            .await
            .unwrap();

        let (first, second) = tokio::join!(
            request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/users/batch-disable-over-quota",
                Some(json!({})),
            ),
            request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/users/batch-disable-over-quota",
                Some(json!({})),
            )
        );

        assert_eq!(first.0, StatusCode::OK, "第一次请求失败：{}", first.1);
        assert_eq!(second.0, StatusCode::OK, "第二次请求失败：{}", second.1);
        let total = first.1["disabled"].as_u64().unwrap() + second.1["disabled"].as_u64().unwrap();
        assert_eq!(total, 1, "并发请求只能停用同一用户一次");
        assert_eq!(
            repo::users::find_by_id(&state.db.pool, &alice)
                .await
                .unwrap()
                .status,
            "disabled"
        );
    }

    /// 删除用户必须同事务清掉 owner_user_id 名下的转发/链与运行状态，
    /// 并把相关服务器标脏下发；旧行为只删 users 行，留下孤儿规则继续监听。
    #[tokio::test]
    async fn deleting_a_user_removes_owned_forwards_and_chains() {
        let (app, state, admin) = setup().await;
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
        let (server, _token) = repo::servers::create(&state.db.pool, "hk", "1.2.3.4", "external")
            .await
            .unwrap();

        let forward = repo::forwards::create_owned(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "alice-web".into(),
                listen_port: 20000,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &alice.id,
            10,
        )
        .await
        .unwrap();
        repo::forwards::save_status(
            &state.db.pool,
            &server.id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::forwards::desired_id(&forward.id),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets: Vec::new(),
                traffic_in: Some(10),
                traffic_out: Some(20),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();

        let chain = repo::chains::create_owned(
            &state.db.pool,
            repo::chains::NewChain {
                name: "alice-chain".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![repo::chains::NewChainGroup {
                    name: None,
                    strategy: "round_robin".into(),
                    cert_id: None,
                    public_port: None,
                    use_internal_address: false,
                    members: vec![repo::chains::NewChainGroupMember {
                        server_id: server.id.clone(),
                        listen_port: 20001,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
            "tpl-1",
            &alice.id,
            10,
        )
        .await
        .unwrap();

        // 链的 forward_status 用推导 id 投毒，删除后必须一并清掉。
        sqlx::query(
            "INSERT INTO forward_status (server_id, forward_id, listening, error, updated_at)
             VALUES (?, ?, 1, '', 1)",
        )
        .bind(&server.id)
        .bind(format!("chain-{}-0", chain.chain.id))
        .execute(&state.db.pool)
        .await
        .unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/users/{}", alice.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");

        assert!(
            repo::users::find_by_id(&state.db.pool, &alice.id)
                .await
                .is_err(),
            "用户必须已删除"
        );
        assert_eq!(
            repo::forwards::count_by_owner(&state.db.pool, &alice.id)
                .await
                .unwrap(),
            0,
            "用户删除后不能留下孤儿转发"
        );
        assert_eq!(
            repo::chains::count_by_owner(&state.db.pool, &alice.id)
                .await
                .unwrap(),
            0,
            "用户删除后不能留下孤儿链"
        );
        let status_rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM forward_status WHERE server_id = ?")
                .bind(&server.id)
                .fetch_one(&state.db.pool)
                .await
                .unwrap();
        assert_eq!(status_rows, 0, "forward_status 也要同事务清理");
    }

    /// `users.quota_bytes` / `packages.quota_bytes` 只能留空（不限）或 > 0；
    /// 创建与更新 API 都直接拒绝 0 / 负数，且错误中英双语。
    /// 只有套餐实例的 `quota_override = 0` 保留「显式不限」。
    #[tokio::test]
    async fn quotas_require_positive_values_except_instance_override_zero() {
        let (app, _state, admin) = setup().await;

        for (quota, code) in [
            (0, "package.quota_zero_invalid"),
            (-1, "package.quota_negative"),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/users",
                Some(json!({
                    "username": format!("quota{quota}"),
                    "password": "password123",
                    "quota_bytes": quota,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "quota={quota}: {body}");
            assert_eq!(body["code"], code, "quota={quota}: {body}");
            assert!(
                body["error"].as_str().unwrap().contains(" / "),
                "错误必须中英双语：{body}"
            );
        }

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({
                "username": "positive",
                "password": "password123",
                "quota_bytes": 12345,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["quota_bytes"], 12345);
        let user_id = body["user"]["id"].as_str().unwrap().to_string();

        for (quota, code) in [
            (0, "package.quota_zero_invalid"),
            (-5, "package.quota_negative"),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                &format!("/api/v1/users/{user_id}"),
                Some(json!({ "quota_bytes": quota })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "quota={quota}: {body}");
            assert_eq!(body["code"], code, "quota={quota}: {body}");
            assert!(
                body["error"].as_str().unwrap().contains(" / "),
                "错误必须中英双语：{body}"
            );
        }
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({ "quota_bytes": 54321 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["quota_bytes"], 54321);
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({ "quota_bytes": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["user"]["quota_bytes"].is_null(), "null 表示不限");

        // 套餐模板：创建与更新同样要求 0 / 负数 → 400，正数成功。
        for (quota, code) in [
            (0, "package.quota_zero_invalid"),
            (-1, "package.quota_negative"),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                "/api/v1/packages",
                Some(json!({ "name": "quota", "quota_bytes": quota })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "quota={quota}: {body}");
            assert_eq!(body["code"], code, "quota={quota}: {body}");
            assert!(
                body["error"].as_str().unwrap().contains(" / "),
                "错误必须中英双语：{body}"
            );
        }
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({ "name": "正额度套餐", "quota_bytes": 1000 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["package"]["quota_bytes"], 1000);

        for (quota, code) in [
            (0, "package.quota_zero_invalid"),
            (-5, "package.quota_negative"),
        ] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                &format!("/api/v1/packages/{package_id}"),
                Some(json!({ "quota_bytes": quota })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "quota={quota}: {body}");
            assert_eq!(body["code"], code, "quota={quota}: {body}");
            assert!(
                body["error"].as_str().unwrap().contains(" / "),
                "错误必须中英双语：{body}"
            );
        }
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({ "quota_bytes": 2000 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["quota_bytes"], 2000);

        // 实例级 quota_override：0 仍然是合法的「显式不限」，负数才拒绝。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{user_id}/packages"),
            Some(json!({ "package_id": &package_id, "quota_override": 0 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["item"]["quota_override"], 0);
        assert_eq!(body["item"]["quota_bytes"], 0);
        let item_id = body["item"]["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{item_id}"),
            Some(json!({ "quota_override": 0 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["item"]["quota_override"], 0);

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{item_id}"),
            Some(json!({ "quota_override": -1 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.quota_negative");
        assert!(
            body["error"].as_str().unwrap().contains(" / "),
            "错误必须中英双语：{body}"
        );
    }

    /// 绑定套餐的「留空」必须和建用户时一致：按套餐周期计算到期；
    /// 显式 null 才表示永久。套餐面板此前发 null 导致两种入口语义分叉。
    #[tokio::test]
    async fn bind_with_omitted_expiry_uses_package_period() {
        let (app, _state, admin) = setup().await;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000, "period_days": 30})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "bob", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let user_id = body["user"]["id"].as_str().unwrap().to_string();
        let uri = format!("/api/v1/users/{user_id}/packages");

        let before = repo::now();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &package_id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let expires_at = body["item"]["expires_at"].as_i64().unwrap();
        assert!(
            expires_at >= before + 29 * 86_400 && expires_at <= before + 31 * 86_400,
            "留空必须按 30 天周期算到期：before={before}, expires_at={expires_at}"
        );

        // 显式 null 仍是永久；后端 API 语义不变，只是套餐面板不再误发 null。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &package_id, "expires_at": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["item"]["expires_at"].is_null(),
            "显式 null 应保持永久：{body}"
        );
    }

    /// 显式 expires_at 的上界与历史脏数据：i64::MAX / i64::MAX-28800 / 负值
    /// 一律 400 可翻译错码且不落库；正常远期日期（2100 年）仍可保存；
    /// 库里已有的极端值在 /me/summary 与列表读取时不 panic。
    #[tokio::test]
    async fn explicit_package_expiry_is_bounded_and_extreme_values_do_not_panic() {
        let (app, state, admin) = setup().await;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000, "period_days": 30})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "bob", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let user_id = body["user"]["id"].as_str().unwrap().to_string();
        let bind_uri = format!("/api/v1/users/{user_id}/packages");
        let now = repo::now();
        let max = pierwave_domain::time::max_explicit_expiry(now);

        // 建卡：极端值全部 400，且不落库。
        for expires_at in [i64::MAX, i64::MAX - 28_800, -1, 0, max + 1] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::POST,
                &bind_uri,
                Some(json!({ "package_id": &package_id, "expires_at": expires_at })),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "expires_at={expires_at} body={body}"
            );
            assert_eq!(
                body["code"], "user_package.expires_at_out_of_range",
                "expires_at={expires_at} body={body}"
            );
            assert_eq!(body["params"]["min"], 1, "body={body}");
            // 上界按服务端当前时间计算，请求与断言跨秒时会前进；只要仍在
            // [调用前上界, 当前上界] 内就一致，避免秒边界导致的假失败。
            let response_max = body["params"]["max"].as_i64().unwrap();
            assert!(
                response_max >= max
                    && response_max <= pierwave_domain::time::max_explicit_expiry(repo::now()),
                "body={body} local_max={max}"
            );
        }
        assert!(
            repo::user_packages::list_views_by_user(&state.db.pool, &user_id)
                .await
                .unwrap()
                .is_empty(),
            "越界到期时间不能落库"
        );

        // 正常远期日期（2100-01-01）仍可绑定。
        let normal = 4_102_444_800_i64;
        assert!(normal <= max, "测试日期应落在 100 年上界内：max={max}");
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &bind_uri,
            Some(json!({ "package_id": &package_id, "expires_at": normal })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["item"]["expires_at"], normal);
        let instance_id = body["item"]["id"].as_str().unwrap().to_string();
        let item_uri = format!("/api/v1/user-packages/{instance_id}");

        // 改到期：同样拒绝极端值且保留原值。
        for expires_at in [i64::MAX, i64::MAX - 28_800, -1] {
            let (status, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                &item_uri,
                Some(json!({ "expires_at": expires_at })),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "expires_at={expires_at} body={body}"
            );
            assert_eq!(
                body["code"], "user_package.expires_at_out_of_range",
                "expires_at={expires_at} body={body}"
            );
        }
        let view = repo::user_packages::find_view_by_id(&state.db.pool, &instance_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            view.expires_at,
            Some(normal),
            "被拒绝的 PATCH 不能改动到期时间"
        );

        // 模拟历史/手工改库写入 i64::MAX：读取路径必须饱和处理、不 panic。
        sqlx::query("UPDATE user_packages SET expires_at = ? WHERE id = ?")
            .bind(i64::MAX)
            .bind(&instance_id)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (token, _) = repo::sessions::create(&state.db.pool, &user_id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "历史极端值不能 panic：{body}");
        let days = body["usage"]["days_left"].as_i64().unwrap();
        assert!(
            days > 0,
            "i64::MAX 应返回饱和后的巨大天数而不是 panic/0：{body}"
        );
        let (status, body) = request(&app, Some(&admin), Method::GET, &bind_uri, None).await;
        assert_eq!(status, StatusCode::OK, "列表也要能读历史极端值：{body}");
        assert_eq!(body["items"][0]["expires_at"], i64::MAX);
    }

    /// 管理员人工绑卡（留空 expires_at）同样续期：同模板未过期实例的最晚
    /// 到期 + period_days；过期实例和不同模板都从 now 起算。
    #[tokio::test]
    async fn admin_binding_renews_same_template_and_ignores_expired_instances() {
        let (app, state, admin) = setup().await;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "月卡", "quota_bytes": 1000, "period_days": 30})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package_id = body["package"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/users",
            Some(json!({"username": "carol", "password": "password123"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let user_id = body["user"]["id"].as_str().unwrap().to_string();
        let uri = format!("/api/v1/users/{user_id}/packages");

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &package_id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let first_id = body["item"]["id"].as_str().unwrap().to_string();
        let first_expiry = body["item"]["expires_at"].as_i64().unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &package_id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["item"]["expires_at"].as_i64().unwrap(),
            first_expiry + 30 * 86_400,
            "同模板再次人工绑卡必须从旧到期 +30d 续期：{body}"
        );

        // 把已有实例改为已过期：再次绑卡回到 now + 30d。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{first_id}"),
            Some(json!({"expires_at": repo::now() - 60})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        sqlx::query("UPDATE user_packages SET expires_at = ? WHERE user_id = ? AND package_id = ?")
            .bind(repo::now() - 60)
            .bind(&user_id)
            .bind(&package_id)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let before = repo::now();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &package_id})),
        )
        .await;
        let after = repo::now();
        assert_eq!(status, StatusCode::OK, "{body}");
        let expiry = body["item"]["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        assert!(
            expiry == expected_before || expiry == expected_after,
            "过期实例不能作为续期基线：before={before} after={after} expiry={expiry}"
        );

        // 不同模板并行：从 now + 15d 起算，不接在月卡到期后。
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "半月卡", "quota_bytes": 2000, "period_days": 15})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let other_id = body["package"]["id"].as_str().unwrap().to_string();
        let before = repo::now();
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &uri,
            Some(json!({"package_id": &other_id})),
        )
        .await;
        let after = repo::now();
        assert_eq!(status, StatusCode::OK, "{body}");
        let expiry = body["item"]["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 15);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 15);
        assert!(
            expiry == expected_before || expiry == expected_after,
            "不同模板必须从 now 起算 15 天：before={before} after={after} expiry={expiry}"
        );
    }

    async fn seed_membership_server(state: &AppState) -> String {
        let (server, _) =
            repo::servers::create(&state.db.pool, "hk-member", "203.0.113.10", "external")
                .await
                .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("trojan-member".into()),
                name: "trojan-member".into(),
                protocol: "trojan".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {"network": "tcp", "security": "none"}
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
        server.id
    }

    /// 绑套餐不能只「立即返回」：同一请求里必须把新用户写进期望态并 bump
    /// 配置版本，否则订阅已有节点、服务器却还不认识用户。
    #[tokio::test]
    async fn binding_a_package_applies_desired_and_subscription_in_the_same_request() {
        let (app, state, admin) = setup().await;
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-apply").await;

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["apply_pending"], true,
            "无 Agent ACK 应明确 pending：{body}"
        );
        assert_eq!(body["applied"], false, "{body}");
        let version = body["config_version"]
            .as_i64()
            .expect("必须返回 config_version");
        assert!(version >= 1, "绑定必须立即产生新版本：{body}");
        let targets = body["apply_targets"]
            .as_array()
            .expect("写响应必须带 apply_targets 供前端逐台等待");
        assert_eq!(targets.len(), 1, "{body}");
        assert_eq!(targets[0]["server_id"], server_id.as_str(), "{body}");
        assert_eq!(targets[0]["config_version"], version, "{body}");
        assert!(targets[0]["apply_status"].is_null(), "{body}");

        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .expect("立即下发后必须有期望态快照");
        assert_eq!(snapshot.config_version, version);
        assert_eq!(snapshot.granted_user_ids().unwrap(), vec![alice.clone()]);
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, version);

        let user = repo::users::find_by_id_opt(&state.db.pool, &alice)
            .await
            .unwrap()
            .unwrap();
        let (status, text) = request_text(
            &app,
            None,
            Method::GET,
            &format!("/api/v1/sub/{}?target=uri", user.short_code),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert!(text.contains("trojan://"), "订阅应立刻包含新节点：{text}");
    }

    #[tokio::test]
    async fn unbinding_a_package_applies_desired_immediately() {
        let (app, state, admin) = setup().await;
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-unbind").await;
        let (status, bound) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{bound}");
        let instance_id = bound["item"]["id"].as_str().unwrap().to_string();
        let bound_version = bound["config_version"].as_i64().unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/user-packages/{instance_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let unbound_version = body["config_version"].as_i64().unwrap();
        assert!(
            unbound_version > bound_version,
            "解绑必须立即 bump 版本：{body}"
        );
        assert_eq!(body["apply_pending"], true, "{body}");
        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.config_version, unbound_version);
        assert!(snapshot.granted_user_ids().unwrap().is_empty());
    }

    #[tokio::test]
    async fn updating_a_package_instance_applies_desired_immediately() {
        let (app, state, admin) = setup().await;
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-update-package").await;
        let (status, bound) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{bound}");
        let instance_id = bound["item"]["id"].as_str().unwrap().to_string();
        let version = bound["config_version"].as_i64().unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{instance_id}"),
            Some(json!({ "status": "disabled" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["config_version"].as_i64().unwrap() > version, "{body}");
        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert!(
            snapshot.granted_user_ids().unwrap().is_empty(),
            "停用实例应立即移除用户"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{instance_id}"),
            Some(json!({ "status": "active" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.granted_user_ids().unwrap(), vec![alice]);
    }

    #[tokio::test]
    async fn batch_renewing_expired_instances_applies_desired_immediately() {
        let (app, state, admin) = setup().await;
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-renew").await;
        bind_instance(&state, &alice, &package_id, Some(repo::now() - 3600)).await;
        assert!(
            repo::desired::get(&state.db.pool, &server_id)
                .await
                .unwrap()
                .is_none(),
            "过期实例尚未下发"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/user-packages/batch-renew",
            Some(json!({ "days": 30 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["updated"], 1);
        assert_eq!(body["apply_pending"], true, "{body}");
        let version = body["config_version"].as_i64().unwrap();
        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .expect("续费必须立即下发");
        assert_eq!(snapshot.config_version, version);
        assert_eq!(snapshot.granted_user_ids().unwrap(), vec![alice]);
    }

    /// 会员资格写路径走同一个 write_apply：写库成功后 Agent 失败不再 502，
    /// 而是 200 + `applied=false` + 失败服务器列表；同时保留脏标记并自动重试
    /// 到 Agent 回报 ok（不能只等 30s 断流去抖）。
    #[tokio::test]
    async fn failed_membership_apply_returns_success_and_retries_until_confirmed() {
        use pierwave_proto::MasterMessage;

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

        let (_app, state, admin) = setup().await;
        let state = state
            .with_write_apply_window(std::time::Duration::from_millis(20))
            .with_apply_ack_timeout(std::time::Duration::from_millis(500));
        let app = crate::app::router(state.clone());
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-retry").await;
        let mut subscription = state.hub.subscribe(&server_id);

        const RAW: &str = "invalid request user id (retry test)";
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

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "写库已成功，不能因 apply 失败返回 502：{body}"
        );
        assert_eq!(body["applied"], false, "{body}");
        assert_eq!(body["apply_status"], "failed", "{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        let failures = body["apply_failures"]
            .as_array()
            .expect("响应必须带失败服务器列表");
        assert_eq!(failures.len(), 1, "{body}");
        assert_eq!(failures[0]["server_id"], server_id.as_str(), "{body}");
        assert_eq!(failures[0]["server_name"], "hk-member", "{body}");
        assert_eq!(
            failures[0]["config_version"], body["config_version"],
            "{body}"
        );
        assert_eq!(failures[0]["apply_error"], RAW, "{body}");
        assert!(
            failures[0]["apply_status"] == "failed" || failures[0]["apply_status"] == "partial",
            "失败列表要带每台的状态：{body}"
        );
        // 数据已落库（不会因为 502 丢失）。
        assert!(
            repo::user_packages::list_views_by_user(&state.db.pool, &alice)
                .await
                .unwrap()
                .len()
                == 1,
            "绑定必须已写入数据库"
        );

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
                "资格变更失败后的自动重试没有成功：status={:?} error={:?}",
                server.apply_status,
                server.apply_error
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        responder.await.unwrap();
        let snapshot = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.granted_user_ids().unwrap(), vec![alice]);
    }

    /// 一台坏节点时，绑定 / 改到期 / 用户变更 / 删除用户 / 解绑都必须
    /// 200 + applied=false + 失败服务器列表（写库已经成功，不能再返回 502）。
    #[tokio::test]
    async fn membership_writes_stay_successful_when_all_apply_fail() {
        use pierwave_proto::MasterMessage;

        const RAW: &str = "transient failure (membership all-fail test)";

        let (_app, state, admin) = setup().await;
        let state = state
            .with_write_apply_window(std::time::Duration::from_millis(10))
            .with_apply_ack_timeout(std::time::Duration::from_millis(80));
        let app = crate::app::router(state.clone());
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-all-fail").await;
        let bob = seed_user(&state, "bob-all-fail").await;
        let mut subscription = state.hub.subscribe(&server_id);
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            loop {
                let Ok(MasterMessage::Desired(desired)) = subscription.receiver.recv().await else {
                    return;
                };
                // save_apply_report with an explicit error is needed to carry RAW;
                // ApplyReport::from_result(version, false, Some(RAW)) does that.
                let report = pierwave_domain::apply::ApplyReport::from_result(
                    desired.version,
                    false,
                    Some(RAW),
                );
                repo::servers::save_apply_report(
                    &responder_state.db.pool,
                    &responder_server,
                    &report,
                )
                .await
                .unwrap();
                let _ = responder_state.apply_events.send(crate::state::ApplyEvent {
                    server_id: responder_server.clone(),
                    version: desired.version,
                    status: report.status.as_str().to_string(),
                    error: report.error.clone(),
                });
            }
        });

        let assert_failed = |body: &Value| {
            assert_eq!(body["applied"], false, "{body}");
            assert_eq!(body["apply_status"], "failed", "{body}");
            let failures = body["apply_failures"]
                .as_array()
                .expect("写响应必须带 apply_failures");
            assert_eq!(failures.len(), 1, "{body}");
            assert_eq!(failures[0]["server_id"], server_id.as_str(), "{body}");
            assert_eq!(failures[0]["server_name"], "hk-member", "{body}");
            assert_eq!(failures[0]["apply_error"], RAW, "{body}");
            assert!(
                failures[0]["config_version"].as_i64().unwrap() >= 1,
                "{body}"
            );
        };
        // 1) 绑定
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_failed(&body);
        let instance_id = body["item"]["id"].as_str().unwrap().to_string();

        // 2) 改到期
        let expires_at = 4_102_444_800_i64;
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/user-packages/{instance_id}"),
            Some(json!({ "expires_at": expires_at })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_failed(&body);
        assert_eq!(body["item"]["expires_at"], expires_at, "{body}");

        // 3) 用户变更（额度）
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            &format!("/api/v1/users/{alice}"),
            Some(json!({ "quota_bytes": 4096 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_failed(&body);
        assert_eq!(body["user"]["quota_bytes"], 4096, "{body}");

        // 4) 删除用户
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/users/{bob}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_failed(&body);
        assert!(repo::users::find_by_id_opt(&state.db.pool, &bob)
            .await
            .unwrap()
            .is_none());

        // 5) 解绑
        let (status, body) = request(
            &app,
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/user-packages/{instance_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_failed(&body);
        assert!(
            repo::user_packages::list_views_by_user(&state.db.pool, &alice)
                .await
                .unwrap()
                .is_empty()
        );

        responder.abort();
    }

    /// 所有服务器都确认成功时，会员写路径的 applied 必须为 true。
    #[tokio::test]
    async fn membership_write_applied_true_when_all_servers_confirm() {
        use pierwave_proto::MasterMessage;

        let (_app, state, admin) = setup().await;
        let state = state
            .with_write_apply_window(std::time::Duration::from_millis(10))
            .with_apply_ack_timeout(std::time::Duration::from_millis(500));
        let app = crate::app::router(state.clone());
        let server_id = seed_membership_server(&state).await;
        let package_id = seed_package(&state, "月卡").await;
        let alice = seed_user(&state, "alice-all-ok").await;
        let mut subscription = state.hub.subscribe(&server_id);
        let responder_state = state.clone();
        let responder_server = server_id.clone();
        let responder = tokio::spawn(async move {
            loop {
                let Ok(MasterMessage::Desired(desired)) = subscription.receiver.recv().await else {
                    return;
                };
                let report =
                    pierwave_domain::apply::ApplyReport::from_result(desired.version, true, None);
                repo::servers::save_apply_report(
                    &responder_state.db.pool,
                    &responder_server,
                    &report,
                )
                .await
                .unwrap();
                let _ = responder_state.apply_events.send(crate::state::ApplyEvent {
                    server_id: responder_server.clone(),
                    version: desired.version,
                    status: report.status.as_str().to_string(),
                    error: report.error.clone(),
                });
            }
        });

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{alice}/packages"),
            Some(json!({ "package_id": &package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["applied"], true, "{body}");
        assert_eq!(body["apply_pending"], false, "{body}");
        assert_eq!(body["apply_status"], "ok", "{body}");
        assert_eq!(
            body["apply_failures"].as_array().map(Vec::len),
            Some(0),
            "{body}"
        );
        responder.abort();
    }

    /// 管理员在用户管理里改自己的密码：保留当前 Cookie 会话语义，吊销其它会话；
    /// 旧密码失效、当前会话不被踢下线。改其他用户密码仍全失效（上一用例覆盖）。
    #[tokio::test]
    async fn admin_self_password_change_keeps_current_session_and_revokes_others() {
        let (app, state, admin_cookie) = setup().await;
        let admin = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap();
        let (other_token, _) = repo::sessions::create(&state.db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let other_header = format!("{}={other_token}", crate::auth::SESSION_COOKIE);

        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{}", admin.id),
            Some(json!({ "password": "newpassword123" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 当前 Cookie 仍然有效（不被踢下线）。
        let (status, _) = request(
            &app,
            Some(&admin_cookie),
            Method::GET,
            "/api/v1/auth/me",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "管理员改自己密码后当前会话必须保留");

        // 其它会话立即失效。
        let (status, _) = request(
            &app,
            Some(&other_header),
            Method::GET,
            "/api/v1/auth/me",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "其它会话必须被吊销");

        assert_eq!(
            repo::sessions::list_for_user(&state.db.pool, &admin.id)
                .await
                .unwrap()
                .len(),
            1,
            "应只保留当前会话"
        );

        // 旧密码不再能登录，新密码可以。
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "admin", "password": "devpass" })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "旧密码必须失效");
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "admin", "password": "newpassword123" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "新密码应能登录");
    }

    /// 登录上限 256 UTF-8 字节必须与所有设置密码入口一致：303 字节拒绝，
    /// 256 字节能创建 / 改密并登录，UTF-8 继续按字节而不是字符计数。
    #[tokio::test]
    async fn password_max_bytes_is_enforced_for_every_write_entrypoint() {
        let (app, state, admin_cookie) = setup().await;
        let too_long = "a".repeat(303);
        let max_ascii = "b".repeat(256);

        // 创建：超长 400，且不能留下账号。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/users",
            Some(json!({ "username": "toolong", "password": too_long })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "auth.password_too_long", "{body}");
        assert_eq!(body["params"]["max_bytes"], 256, "{body}");
        assert!(repo::users::find_by_username(&state.db.pool, "toolong")
            .await
            .unwrap()
            .is_none());

        // 边界：256 字节可以创建，也可以用同一个密码登录。
        let (status, created) = request(
            &app,
            Some(&admin_cookie),
            Method::POST,
            "/api/v1/users",
            Some(json!({ "username": "longpw", "password": max_ascii })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let user_id = created["user"]["id"].as_str().unwrap().to_string();
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "longpw", "password": max_ascii })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "256 字节的密码必须能登录");

        // 管理员改密：303 字节拒绝，旧密码仍然可用。
        let (status, body) = request(
            &app,
            Some(&admin_cookie),
            Method::PATCH,
            &format!("/api/v1/users/{user_id}"),
            Some(json!({ "password": too_long })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "auth.password_too_long", "{body}");
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "longpw", "password": max_ascii })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "拒绝超长改密后旧密码必须仍能登录");

        // UTF-8 按字节：85 个汉字 = 255 字节可设置；86 个 = 258 字节拒绝。
        let ascii_user_id = user_id;
        let (token, _) = repo::sessions::create(&state.db.pool, &ascii_user_id, 3600, None)
            .await
            .unwrap();
        let user_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let too_long_utf8 = "密".repeat(86);
        let max_utf8 = "密".repeat(85);
        let (status, body) = request(
            &app,
            Some(&user_cookie),
            Method::POST,
            "/api/v1/me/password",
            Some(json!({ "old_password": max_ascii, "new_password": too_long_utf8 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "auth.password_too_long", "{body}");
        let (status, body) = request(
            &app,
            Some(&user_cookie),
            Method::POST,
            "/api/v1/me/password",
            Some(json!({ "old_password": max_ascii, "new_password": max_utf8 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "longpw", "password": max_utf8 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "255 字节的 UTF-8 密码必须能登录");

        // 自助改密超长被拒后，刚设置的密码不被覆盖。
        let (token, _) = repo::sessions::create(&state.db.pool, &ascii_user_id, 3600, None)
            .await
            .unwrap();
        let user_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = request(
            &app,
            Some(&user_cookie),
            Method::POST,
            "/api/v1/me/password",
            Some(json!({ "old_password": max_utf8, "new_password": too_long })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "auth.password_too_long", "{body}");
        let (status, _) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "username": "longpw", "password": max_utf8 })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "拒绝超长自助改密后旧密码必须仍能登录"
        );
    }
    /// C1：账户累计用量会把历史旧卡（已过期/已用尽）的用量继续算进总闸，
    /// 即使新买的卡还有余额也永远 0 节点。管理端重置后对齐到 active 卡，
    /// admin 视图 / `/me/summary` / 授权判定三处口径一致并恢复资格。
    #[tokio::test]
    async fn reset_account_usage_aligns_active_cards_and_restores_eligibility() {
        let (app, state, admin) = setup().await;
        let package_id = seed_package(&state, "月卡").await;
        let user_id = seed_user(&state, "reset-usage").await;
        let now = repo::now();
        repo::users::update(
            &state.db.pool,
            &user_id,
            repo::users::UpdateUser {
                quota_bytes: Patch::Value(1_200),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 旧卡已过期且曾用满 1000；新卡有效、只用了 200。账户累计 1200 恰好
        // 撞上账户总额度 1200 → 新卡再有余量也被总闸挡住。
        let old = bind_instance(&state, &user_id, &package_id, Some(now - 3600)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &old, 1000)
            .await
            .unwrap();
        let new = bind_instance(&state, &user_id, &package_id, Some(now + 86_400)).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &new, 200)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 1200)
            .await
            .unwrap();

        let (server, _) = repo::servers::create(&state.db.pool, "hk", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("hk-1".into()),
                name: "hk-1".into(),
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

        let view = repo::users::view_by_id(&state.db.pool, &user_id)
            .await
            .unwrap()
            .unwrap();
        assert!(view.quota_exceeded);
        assert_eq!(view.used_bytes, 1_200, "重置前是账户累计口径");
        assert_eq!(
            view.package_used_bytes, 200,
            "列表套餐流量已经是 active 卡口径"
        );
        assert_eq!(view.package_quota_bytes, Some(1000));
        assert!(
            !repo::authorization::eligible_pairs(&state.db.pool, &server.id)
                .await
                .unwrap()
                .iter()
                .any(|pair| pair.user_id == user_id),
            "账户总闸耗尽时授权不含该用户"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            &format!("/api/v1/users/{user_id}/reset-account-usage"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["used_bytes"], 200, "对齐到 active 卡已用");
        assert_eq!(body["user"]["quota_exceeded"], false, "{body}");
        assert_eq!(body["user"]["package_used_bytes"], 200, "{body}");

        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        assert!(
            entries
                .iter()
                .any(|entry| entry.action == "user.reset_account_usage"
                    && entry.target.as_deref() == Some(user_id.as_str())),
            "重置必须写审计：{entries:?}"
        );
        assert!(
            repo::authorization::eligible_pairs(&state.db.pool, &server.id)
                .await
                .unwrap()
                .iter()
                .any(|pair| pair.user_id == user_id),
            "重置后授权恢复"
        );

        // `/me/summary` 与 admin 视图使用同一 active 口径：已用 200 / 总额度 1000。
        let (token, _) = repo::sessions::create(&state.db.pool, &user_id, 3600, None)
            .await
            .unwrap();
        let user_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, summary) = request(
            &app,
            Some(&user_cookie),
            Method::GET,
            "/api/v1/me/summary",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{summary}");
        assert_eq!(summary["usage"]["used_bytes"], 200, "{summary}");
        assert_eq!(summary["usage"]["quota_bytes"], 1000, "{summary}");
        assert_eq!(summary["usage"]["remaining_bytes"], 800, "{summary}");
        assert_eq!(summary["usage"]["status"], "active", "{summary}");
        assert_eq!(summary["user"]["quota_exceeded"], false, "{summary}");
    }
}
