use std::collections::HashSet;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::{Package, Patch};
use pierwave_domain::repo;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const DIRECTIONS: &[&str] = &["both", "upload", "download"];

/// 去空白、去重。
fn normalize_node_id_list(ids: Vec<String>) -> AppResult<Vec<String>> {
    normalize_id_list(ids, "package.node_scope_invalid", "节点 id 不能为空")
}

/// 去空白、去重；`empty_code` 让调用方区分「节点范围」与「转发服务器白名单」。
fn normalize_id_list(
    ids: Vec<String>,
    empty_code: &'static str,
    empty_message: &'static str,
) -> AppResult<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let id = id.trim();
        if id.is_empty() {
            return Err(AppError::coded(empty_code, None, empty_message));
        }
        if seen.insert(id.to_string()) {
            out.push(id.to_string());
        }
    }
    Ok(out)
}

/// 自助转发服务器白名单：去空白、去重。
fn normalize_forward_server_ids(ids: Vec<String>) -> AppResult<Vec<String>> {
    normalize_id_list(ids, "package.forward_server_invalid", "服务器 id 不能为空")
}

/// 新建：`None` 与 `Some([])` 语义不同（全部 vs 一个都不给），不能合并。
fn normalize_create_node_ids(raw: Option<Vec<String>>) -> AppResult<Option<Vec<String>>> {
    raw.map(normalize_node_id_list).transpose()
}

/// 更新：缺失 / null / 数组 三态原样保留，只清洗 Value 里的 id。
fn normalize_patch_node_ids(raw: Patch<Vec<String>>) -> AppResult<Patch<Vec<String>>> {
    match raw {
        Patch::Missing => Ok(Patch::Missing),
        Patch::Null => Ok(Patch::Null),
        Patch::Value(ids) => Ok(Patch::Value(normalize_node_id_list(ids)?)),
    }
}

/// 显式指定范围时，所有节点必须真实存在；否则 400 而不是等外键报 500。
async fn validate_node_id_list(state: &AppState, node_ids: &[String]) -> AppResult<()> {
    let missing = repo::nodes::missing_ids(&state.db.pool, node_ids).await?;
    if !missing.is_empty() {
        return Err(AppError::coded(
            "package.node_not_found",
            Some(json!({ "node_ids": &missing })),
            format!("节点不存在：{}", missing.join("、")),
        ));
    }
    Ok(())
}

/// 自助转发配额：0 = 不允许，负数没有意义。
pub(crate) fn validate_forward_limit(limit: i64) -> AppResult<()> {
    if limit < 0 {
        return Err(AppError::coded(
            "package.forward_limit_invalid",
            Some(json!({ "min": 0 })),
            "自助转发条数不能为负数（0 表示不允许）",
        ));
    }
    Ok(())
}

/// 允许自助转发就必须至少授权一台服务器。
///
/// `forward_limit > 0` 但白名单为空时，用户虽然能点「新建转发」，弹窗里却没有
/// 任何可选服务器，永远无法提交。这是保存期错误，不是运行期错误。
/// 历史数据（升级前已写入的组合）不走这个校验，由 `/me/summary` 的原因码解释；
/// 只有在 PATCH 触及转发字段时才要求补齐服务器，避免把历史套餐锁死。
pub(crate) fn validate_forward_servers(forward_limit: i64, server_ids: &[String]) -> AppResult<()> {
    if forward_limit > 0 && server_ids.is_empty() {
        return Err(AppError::coded(
            "package.forward_servers_required",
            Some(json!({ "forward_limit": forward_limit, "min_servers": 1 })),
            format!(
                "自助转发条数为 {forward_limit} 时必须至少授权一台服务器 / \
                 A positive forward limit ({forward_limit}) requires at least one authorized server"
            ),
        ));
    }
    Ok(())
}

/// 自助建链配额：0 = 不允许，负数没有意义。
pub(crate) fn validate_chain_limit(limit: i64) -> AppResult<()> {
    if limit < 0 {
        return Err(AppError::coded(
            "package.chain_limit_invalid",
            Some(json!({ "min": 0 })),
            "自助建链条数不能为负数（0 表示不允许）",
        ));
    }
    Ok(())
}

/// 自助建链模板白名单：去空白、去重。
fn normalize_chain_template_ids(ids: Vec<String>) -> AppResult<Vec<String>> {
    normalize_id_list(ids, "package.chain_template_invalid", "链模板 id 不能为空")
}

/// 白名单里的模板必须真实存在；否则 400 而不是等外键报 500。
async fn validate_chain_template_id_list(
    state: &AppState,
    template_ids: &[String],
) -> AppResult<()> {
    let missing = repo::chain_templates::missing_ids(&state.db.pool, template_ids).await?;
    if !missing.is_empty() {
        return Err(AppError::coded(
            "package.chain_template_not_found",
            Some(json!({ "template_ids": &missing })),
            format!("链模板不存在：{}", missing.join("、")),
        ));
    }
    Ok(())
}

/// 白名单里的服务器必须真实存在；否则 400 而不是等外键报 500。
async fn validate_forward_server_id_list(state: &AppState, server_ids: &[String]) -> AppResult<()> {
    let missing = repo::servers::missing_ids(&state.db.pool, server_ids).await?;
    if !missing.is_empty() {
        return Err(AppError::coded(
            "package.forward_server_not_found",
            Some(json!({ "server_ids": &missing })),
            format!("服务器不存在：{}", missing.join("、")),
        ));
    }
    Ok(())
}

/// 范围真的变化时触发下发。
///
/// 订阅是即时生效的，而服务器配置要等 apply；这里走现有断流去抖队列
/// （[`crate::enforcement::mark_all_servers_dirty`]，30s 合并），避免出现
/// 「订阅里有节点、服务器上没 client」的窗口。失败只记日志，5 分钟对账仍兜底。
async fn mark_dirty_if_scope_changed(
    state: &AppState,
    package_id: &str,
    before: Option<repo::packages::NodeScope>,
    after: Option<repo::packages::NodeScope>,
) {
    let changed = node_scope_changed(before.as_ref(), after.as_ref());
    if !changed {
        return;
    }
    if let Err(error) = crate::enforcement::mark_all_servers_dirty(state).await {
        tracing::error!(%package_id, error = %error, "改套餐节点范围后标记期望态失败");
    }
}

/// 节点范围是否真的变化（新建时未设范围是默认态，不算变化）。
fn node_scope_changed(
    before: Option<&repo::packages::NodeScope>,
    after: Option<&repo::packages::NodeScope>,
) -> bool {
    match (before, after) {
        // 新建：未设范围（全部）是默认态，不算变化；显式设了范围才触发。
        (None, Some(after)) => after.explicit,
        (Some(before), Some(after)) => before != after,
        _ => false,
    }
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

pub(crate) fn validate_direction(value: &str) -> AppResult<String> {
    normalize_enum("计费方向", value, DIRECTIONS)
}

/// 用户账户额度与套餐模板额度：`None` = 不限，数值必须 **> 0**。
///
/// `0` 不是「不限」：只有套餐实例的 `quota_override = 0` 才有「显式不限」
/// 语义（区别于继承套餐额度）。创建 / 更新的 JSON API 直接写入也要经过这里，
/// 不能依赖前端表单校验。
pub(crate) fn validate_quota_bytes(quota: Option<i64>) -> AppResult<()> {
    match quota {
        None => Ok(()),
        Some(quota) if quota > 0 => Ok(()),
        Some(quota) if quota < 0 => Err(AppError::coded(
            "package.quota_negative",
            None,
            "额度不能为负数 / Quota cannot be negative",
        )),
        Some(_) => Err(AppError::coded(
            "package.quota_zero_invalid",
            Some(json!({ "min": 1 })),
            "额度请留空表示不限，或填写大于 0 的数值 / Leave quota empty for unlimited, or enter a value greater than 0",
        )),
    }
}

/// 套餐实例级覆写：`None` = 继承套餐额度，`0` = 显式不限，正数 = 覆写额度；
/// 只有负数非法。
pub(crate) fn validate_quota_override(quota: Option<i64>) -> AppResult<()> {
    if quota.is_some_and(|quota| quota < 0) {
        return Err(AppError::coded(
            "package.quota_negative",
            None,
            "额度不能为负数 / Quota cannot be negative",
        ));
    }
    Ok(())
}

pub(crate) fn validate_period_days(period_days: Option<i64>) -> AppResult<()> {
    if period_days.is_some_and(|days| !(1..=3650).contains(&days)) {
        return Err(AppError::coded(
            "package.period_days_invalid",
            Some(json!({ "min": 1, "max": 3650 })),
            "周期天数必须在 1-3650 之间",
        ));
    }
    Ok(())
}

pub(crate) fn validate_reset_day(reset_day: i64) -> AppResult<()> {
    if !(1..=31).contains(&reset_day) {
        return Err(AppError::coded(
            "package.reset_day_invalid",
            Some(json!({ "min": 1, "max": 31 })),
            "重置日必须在 1-31 之间",
        ));
    }
    Ok(())
}

pub(crate) fn validate_node_ratio(node_ratio: f64) -> AppResult<()> {
    if node_ratio.is_finite() && node_ratio > 0.0 && node_ratio <= 10.0 {
        Ok(())
    } else {
        Err(AppError::coded(
            "package.node_ratio_invalid",
            Some(json!({ "max": 10 })),
            "节点倍率必须大于 0 且不超过 10",
        ))
    }
}

/// 限速档位：0 = 不限；上限 10 Gbps。`None`（未配置）同样表示不限。
pub(crate) fn validate_speed_limit_kbps(speed_limit_kbps: Option<i64>) -> AppResult<()> {
    match speed_limit_kbps {
        None => Ok(()),
        Some(kbps) if (0..=10_000_000).contains(&kbps) => Ok(()),
        Some(_) => Err(AppError::coded(
            "package.speed_limit_kbps_invalid",
            Some(json!({ "min": 0, "max": 10_000_000 })),
            "限速档位必须在 0-10000000 kbps 之间（0 表示不限）",
        )),
    }
}

/// 校验规则模板存在；返回去空白后的 id。
pub(crate) async fn validate_rule_template_id(state: &AppState, id: &str) -> AppResult<String> {
    let id = id.trim();
    if id.is_empty() {
        return Err(AppError::coded(
            "rule_template.reference_not_found",
            None,
            "规则模板不存在",
        ));
    }
    if repo::rule_templates::find_by_id(&state.db.pool, id)
        .await?
        .is_none()
    {
        return Err(AppError::coded(
            "rule_template.reference_not_found",
            Some(json!({ "id": id })),
            format!("规则模板不存在：{id}"),
        ));
    }
    Ok(id.to_string())
}

/// 可空版本：`None` 表示不绑定（跟随套餐 / 全局默认），不做校验。
pub(crate) async fn validate_optional_rule_template_id(
    state: &AppState,
    id: Option<&str>,
) -> AppResult<Option<String>> {
    match id {
        Some(id) => Ok(Some(validate_rule_template_id(state, id).await?)),
        None => Ok(None),
    }
}

/// 订阅模板绑定：必须真实存在；空 id 视为非法。
pub(crate) async fn validate_subscription_template_id(
    state: &AppState,
    id: &str,
) -> AppResult<String> {
    let id = id.trim();
    if id.is_empty()
        || repo::subscription_templates::find_by_id(&state.db.pool, id)
            .await?
            .is_none()
    {
        return Err(AppError::coded(
            "subscription_template.reference_not_found",
            Some(json!({ "id": id })),
            format!("订阅模板不存在：{id}"),
        ));
    }
    Ok(id.to_string())
}

/// 可空版本：`None` = 不绑定（用户未绑定时回落硬编码分组）。
pub(crate) async fn validate_optional_subscription_template_id(
    state: &AppState,
    id: Option<&str>,
) -> AppResult<Option<String>> {
    match id {
        Some(id) => Ok(Some(validate_subscription_template_id(state, id).await?)),
        None => Ok(None),
    }
}

pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let items = repo::packages::list(&state.db.pool).await?;
    Ok(Json(json!({ "items": items })))
}

/// 把 `POST/PATCH /packages` 里可选的商店字段合并到当前值并校验。
///
/// 与独立 `PATCH /packages/{id}/store` 同一口径：
/// * `store_visible = true` 时价格必须存在且 `> 0`；
/// * 隐藏状态允许清空价格，但显式传入 `0` / 负数仍拒绝；
/// * 备注去首尾空白、空串归一为 `None`、限制长度。
///
/// `price_cents` / `store_note` 用 [`Patch`] 三态：字段缺失 = 保持当前值，
/// 显式 `null` = 清空，具体值 = 写入。新建时「当前值」取默认
/// （隐藏、无价格、排序 0、无备注）。
fn resolve_store_update(
    before: Option<&Package>,
    store_visible: Option<bool>,
    price_cents: Patch<i64>,
    store_sort: Option<i64>,
    store_note: Patch<String>,
) -> AppResult<repo::packages::StoreUpdate> {
    let visible =
        store_visible.unwrap_or_else(|| before.is_some_and(|package| package.store_visible));
    let price = match price_cents {
        Patch::Missing => before.and_then(|package| package.price_cents),
        Patch::Null => None,
        Patch::Value(price) => Some(price),
    };
    let sort = store_sort.unwrap_or_else(|| before.map_or(0, |package| package.store_sort));
    let note = match store_note {
        Patch::Missing => before.and_then(|package| package.store_note.clone()),
        Patch::Null => None,
        Patch::Value(note) => super::store::normalize_store_note(Some(note))?,
    };
    if visible && price.is_none() {
        return Err(AppError::coded(
            "store.price_invalid",
            Some(json!({ "reason": "required" })),
            "上架套餐必须设置大于 0 的价格 / A listed package requires a positive price",
        ));
    }
    if price.is_some_and(|price| price <= 0) {
        return Err(AppError::coded(
            "store.price_invalid",
            Some(json!({ "reason": "positive" })),
            "价格必须是大于 0 的整数分 / The price must be a positive amount in cents",
        ));
    }
    Ok(repo::packages::StoreUpdate {
        store_visible: visible,
        price_cents: price,
        store_sort: sort,
        store_note: note,
    })
}

/// 原子保存失败结果 → HTTP 错误（与现有独立 store 端点保持一致）。
fn save_package_error(outcome: repo::packages::SavePackageOutcome, id: &str) -> AppError {
    match outcome {
        repo::packages::SavePackageOutcome::Saved(_) => {
            AppError::Internal(anyhow::anyhow!("原子保存成功但被当作失败处理"))
        }
        repo::packages::SavePackageOutcome::NotFound => {
            AppError::not_found("package.not_found", None, "资源不存在")
        }
        repo::packages::SavePackageOutcome::StoreNoNodes => AppError::coded(
            "package.store_no_nodes",
            Some(json!({ "package_id": id })),
            "套餐当前没有可用节点，不能上架或保存上架设置 / \
             This package has no usable nodes and cannot be listed",
        ),
        repo::packages::SavePackageOutcome::StorePriceInvalid => AppError::coded(
            "store.price_invalid",
            Some(json!({ "reason": "required" })),
            "上架套餐必须设置大于 0 的价格 / A listed package requires a positive price",
        ),
    }
}

#[derive(Deserialize)]
pub struct CreatePackage {
    pub name: String,
    #[serde(default)]
    pub quota_bytes: Option<i64>,
    #[serde(default)]
    pub period_days: Option<i64>,
    #[serde(default = "default_direction")]
    pub direction: String,
    #[serde(default = "default_node_ratio")]
    pub node_ratio: f64,
    /// 限速档位（kbps）；缺省 / 0 = 不限。只能映射成 bufferSize，是近似限速。
    #[serde(default)]
    pub speed_limit_kbps: Option<i64>,
    /// 缺省 / `null` = 不限制（全部节点）；`[]` = 一个都不给；数组 = 只给这些节点。
    #[serde(default)]
    pub node_ids: Option<Vec<String>>,
    /// 套餐级规则模板；缺省 / `null` = 不绑定（跟随全局默认）。
    #[serde(default)]
    pub rule_template_id: Option<String>,
    /// 套餐级订阅模板；缺省 / `null` = 不绑定（用户未绑定时回落硬编码分组）。
    #[serde(default)]
    pub subscription_template_id: Option<String>,
    /// 每个用户最多能创建多少条自助转发；缺省 0 = 不允许。
    #[serde(default)]
    pub forward_limit: i64,
    /// 允许自助转发落地的服务器；缺省 `[]` = 一台都不允许。
    #[serde(default)]
    pub forward_server_ids: Vec<String>,
    /// 每个用户最多能创建多少条自助链；缺省 0 = 不允许。
    #[serde(default)]
    pub chain_limit: i64,
    /// 允许用户自助使用的链模板；缺省 `[]` = 一个都不允许。
    #[serde(default)]
    pub chain_template_ids: Vec<String>,
    /// 可选商店字段：任一提供时与套餐本体、节点范围、转发/建链规则在同一个
    /// 事务里校验并写入。`price_cents` 三态：缺失 = 保持默认/当前值，`null`
    /// = 清空，数值 = 写入；`store_note` 同理（缺失 = 不改，`null` = 清空）。
    #[serde(default)]
    pub store_visible: Option<bool>,
    #[serde(default)]
    pub price_cents: Patch<i64>,
    #[serde(default)]
    pub store_sort: Option<i64>,
    #[serde(default)]
    pub store_note: Patch<String>,
}

fn default_direction() -> String {
    "both".into()
}

fn default_node_ratio() -> f64 {
    1.0
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreatePackage>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::coded(
            "package.name_required",
            None,
            "套餐名称不能为空",
        ));
    }
    validate_quota_bytes(req.quota_bytes)?;
    validate_period_days(req.period_days)?;
    let direction = validate_direction(&req.direction)?;
    validate_node_ratio(req.node_ratio)?;
    validate_speed_limit_kbps(req.speed_limit_kbps)?;
    validate_forward_limit(req.forward_limit)?;
    validate_chain_limit(req.chain_limit)?;

    let node_ids = normalize_create_node_ids(req.node_ids)?;
    if let Some(node_ids) = &node_ids {
        validate_node_id_list(&state, node_ids).await?;
    }
    let forward_server_ids = normalize_forward_server_ids(req.forward_server_ids)?;
    validate_forward_server_id_list(&state, &forward_server_ids).await?;
    validate_forward_servers(req.forward_limit, &forward_server_ids)?;
    let chain_template_ids = normalize_chain_template_ids(req.chain_template_ids)?;
    validate_chain_template_id_list(&state, &chain_template_ids).await?;
    let rule_template_id =
        validate_optional_rule_template_id(&state, req.rule_template_id.as_deref()).await?;
    let subscription_template_id =
        validate_optional_subscription_template_id(&state, req.subscription_template_id.as_deref())
            .await?;

    // 任一商店字段出现时，与套餐本体、节点范围、转发/建链规则在同一事务里
    // 校验并写入：上架零节点 / 非法价格时整个创建回滚，不留半成功。
    let store_requested = req.store_visible.is_some()
        || req.price_cents.is_set()
        || req.store_sort.is_some()
        || req.store_note.is_set();
    let store = if store_requested {
        Some(resolve_store_update(
            None,
            req.store_visible,
            req.price_cents,
            req.store_sort,
            req.store_note,
        )?)
    } else {
        None
    };

    let package = match repo::packages::create_atomic(
        &state.db.pool,
        repo::packages::NewPackage {
            name: name.to_string(),
            quota_bytes: req.quota_bytes,
            period_days: req.period_days,
            direction,
            node_ratio: req.node_ratio,
            speed_limit_kbps: req.speed_limit_kbps,
            rule_template_id,
            subscription_template_id,
            node_ids,
        },
        repo::packages::NewPackageRules {
            forward_limit: req.forward_limit,
            forward_server_ids,
            chain_limit: req.chain_limit,
            chain_template_ids,
        },
        store,
    )
    .await?
    {
        repo::packages::SavePackageOutcome::Saved(package) => *package,
        other => return Err(save_package_error(other, "new")),
    };

    let scope = repo::packages::node_scope(&state.db.pool, &package.id).await?;
    mark_dirty_if_scope_changed(&state, &package.id, None, scope).await;

    crate::audit::record(
        &state,
        &user.0,
        "package.create",
        &package.id,
        json!({
            "name": &package.name,
            "quota_bytes": package.quota_bytes,
            "period_days": package.period_days,
            "direction": &package.direction,
            "node_ratio": package.node_ratio,
            "speed_limit_kbps": package.speed_limit_kbps,
            "rule_template_id": package.rule_template_id,
            "subscription_template_id": package.subscription_template_id,
            "node_scope": &package.node_scope,
            "node_count": package.node_count,
            "node_ids": &package.node_ids,
            "forward_limit": package.forward_limit,
            "forward_server_ids": &package.forward_server_ids,
            "chain_limit": package.chain_limit,
            "chain_template_ids": &package.chain_template_ids,
            "store_visible": package.store_visible,
            "price_cents": package.price_cents,
            "store_sort": package.store_sort,
            "store_note": &package.store_note,
        }),
    )
    .await;

    Ok(Json(json!({ "package": package })))
}

#[derive(Deserialize)]
pub struct UpdatePackage {
    pub name: Option<String>,
    #[serde(default)]
    pub quota_bytes: Patch<i64>,
    #[serde(default)]
    pub period_days: Patch<i64>,
    pub direction: Option<String>,
    pub node_ratio: Option<f64>,
    /// 三态：缺失 = 不动；`null` = 取消限速；数值 = 档位 kbps（0 等价不限）。
    #[serde(default)]
    pub speed_limit_kbps: Patch<i64>,
    /// 三态：缺失 = 不动；`null` = 恢复全部；`[]` = 一个都不给；数组 = 指定。
    #[serde(default)]
    pub node_ids: Patch<Vec<String>>,
    /// 三态：缺失 = 不动；`null` = 解绑；具体 id = 绑定。
    #[serde(default)]
    pub rule_template_id: Patch<String>,
    /// 三态：缺失 = 不动；`null` = 解绑；具体 id = 绑定。
    #[serde(default)]
    pub subscription_template_id: Patch<String>,
    /// `None` = 不动；`0` = 关闭自助转发；正数 = 每用户条数上限。
    #[serde(default)]
    pub forward_limit: Option<i64>,
    /// `None` = 不动；数组（含 `[]`）= 全量替换白名单。
    #[serde(default)]
    pub forward_server_ids: Option<Vec<String>>,
    /// `None` = 不动；`0` = 关闭自助建链；正数 = 每用户条数上限。
    #[serde(default)]
    pub chain_limit: Option<i64>,
    /// `None` = 不动；数组（含 `[]`）= 全量替换模板白名单。
    #[serde(default)]
    pub chain_template_ids: Option<Vec<String>>,
    /// 可选商店字段：任一提供时与套餐本体、节点范围、转发/建链规则在同一个
    /// 事务里校验并写入。未传的商店字段保持当前值；`price_cents` / `store_note`
    /// 显式 `null` 表示清空。
    #[serde(default)]
    pub store_visible: Option<bool>,
    #[serde(default)]
    pub price_cents: Patch<i64>,
    #[serde(default)]
    pub store_sort: Option<i64>,
    #[serde(default)]
    pub store_note: Patch<String>,
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<UpdatePackage>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    if req.name.is_none()
        && !req.quota_bytes.is_set()
        && !req.period_days.is_set()
        && req.direction.is_none()
        && req.node_ratio.is_none()
        && !req.speed_limit_kbps.is_set()
        && !req.node_ids.is_set()
        && !req.rule_template_id.is_set()
        && !req.subscription_template_id.is_set()
        && req.forward_limit.is_none()
        && req.forward_server_ids.is_none()
        && req.chain_limit.is_none()
        && req.chain_template_ids.is_none()
        && req.store_visible.is_none()
        && !req.price_cents.is_set()
        && req.store_sort.is_none()
        && !req.store_note.is_set()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供一个可更新字段",
        ));
    }

    let name = match req.name.as_deref().map(str::trim) {
        Some("") => {
            return Err(AppError::coded(
                "package.name_required",
                None,
                "套餐名称不能为空",
            ))
        }
        other => other.map(str::to_string),
    };
    if req.quota_bytes.is_set() {
        validate_quota_bytes(req.quota_bytes.value())?;
    }
    if req.period_days.is_set() {
        validate_period_days(req.period_days.value())?;
    }
    let direction = match &req.direction {
        Some(direction) => Some(validate_direction(direction)?),
        None => None,
    };
    if let Some(node_ratio) = req.node_ratio {
        validate_node_ratio(node_ratio)?;
    }
    if req.speed_limit_kbps.is_set() {
        validate_speed_limit_kbps(req.speed_limit_kbps.value())?;
    }
    if let Some(forward_limit) = req.forward_limit {
        validate_forward_limit(forward_limit)?;
    }
    if let Some(chain_limit) = req.chain_limit {
        validate_chain_limit(chain_limit)?;
    }

    let node_ids = normalize_patch_node_ids(req.node_ids)?;
    if let Patch::Value(node_ids) = &node_ids {
        validate_node_id_list(&state, node_ids).await?;
    }
    let forward_server_ids = match req.forward_server_ids.clone() {
        Some(ids) => Some(normalize_forward_server_ids(ids)?),
        None => None,
    };
    if let Some(server_ids) = &forward_server_ids {
        validate_forward_server_id_list(&state, server_ids).await?;
    }
    let chain_template_ids = match req.chain_template_ids.clone() {
        Some(ids) => Some(normalize_chain_template_ids(ids)?),
        None => None,
    };
    if let Some(template_ids) = &chain_template_ids {
        validate_chain_template_id_list(&state, template_ids).await?;
    }
    let rule_template_id = match req.rule_template_id {
        Patch::Missing => Patch::Missing,
        Patch::Null => Patch::Null,
        Patch::Value(id) => Patch::Value(validate_rule_template_id(&state, &id).await?),
    };
    let subscription_template_id = match req.subscription_template_id {
        Patch::Missing => Patch::Missing,
        Patch::Null => Patch::Null,
        Patch::Value(id) => Patch::Value(validate_subscription_template_id(&state, &id).await?),
    };

    // 审计与「范围是否变化」都要变更前快照：一次查询同时拿到 node_scope/node_count。
    let before_package = repo::packages::find_by_id(&state.db.pool, &id).await?;
    // 只有本次请求触及转发字段时才校验组合：历史坏数据允许继续改其它字段，
    // 但任何一次改配额 / 白名单都必须把服务器补上。
    if req.forward_limit.is_some() || forward_server_ids.is_some() {
        if let Some(before) = &before_package {
            let forward_limit = req.forward_limit.unwrap_or(before.forward_limit);
            let server_ids = forward_server_ids
                .as_deref()
                .unwrap_or(before.forward_server_ids.as_slice());
            validate_forward_servers(forward_limit, server_ids)?;
        }
    }
    let before_scope = before_package
        .as_ref()
        .map(|package| repo::packages::NodeScope {
            explicit: package.node_scope == "custom",
            node_ids: package.node_ids.clone(),
        });
    // 任一商店字段出现时，与套餐本体、节点范围、转发/建链规则在同一事务里
    // 校验并写入：例如「改套餐字段 + 上架零节点套餐」会整体 400 回滚，
    // 不会留下「套餐已改、商店未改」的半成功。
    let store_requested = req.store_visible.is_some()
        || req.price_cents.is_set()
        || req.store_sort.is_some()
        || req.store_note.is_set();
    let store = if store_requested {
        Some(resolve_store_update(
            before_package.as_ref(),
            req.store_visible,
            req.price_cents,
            req.store_sort,
            req.store_note,
        )?)
    } else {
        None
    };
    let package = match repo::packages::update_atomic(
        &state.db.pool,
        &id,
        repo::packages::UpdatePackage {
            name,
            quota_bytes: req.quota_bytes,
            period_days: req.period_days,
            direction,
            node_ratio: req.node_ratio,
            speed_limit_kbps: req.speed_limit_kbps,
            rule_template_id,
            subscription_template_id,
            node_ids,
        },
        repo::packages::PackageRulesPatch {
            forward_limit: req.forward_limit,
            forward_server_ids,
            chain_limit: req.chain_limit,
            chain_template_ids,
        },
        store,
    )
    .await?
    {
        repo::packages::SavePackageOutcome::Saved(package) => *package,
        other => return Err(save_package_error(other, &id)),
    };
    // 套餐限速会写进每个节点的 Xray client level / bufferSize；改这一项后
    // 必须让**所有只有节点的服务器**也重新渲染。此前只在节点范围变化时标脏，
    // 导致改限速只对碰巧因其它写操作 apply 的服务器（例如带链的）生效。
    let before_speed_limit = before_package
        .as_ref()
        .and_then(|package| package.speed_limit_kbps)
        .filter(|kbps| *kbps > 0);
    let after_speed_limit = package.speed_limit_kbps.filter(|kbps| *kbps > 0);
    let speed_limit_changed = before_speed_limit != after_speed_limit;

    let after = repo::packages::node_scope(&state.db.pool, &id).await?;
    let scope_changed = node_scope_changed(before_scope.as_ref(), after.as_ref());
    // 影响授权 / 期望态 / 订阅内容的模板字段：配额（决定 eligible 与 client
    // 资格）、规则模板（路由规则）、订阅模板（订阅内容）、自助转发/建链
    // 额度与白名单（desired 里的转发 / 链规则）。任一变化都必须与限速 /
    // 节点范围一样标脏并立即下发，不能等 5 分钟对账。
    let template_fields_changed = before_package.as_ref().is_some_and(|before| {
        before.quota_bytes != package.quota_bytes
            || before.rule_template_id != package.rule_template_id
            || before.subscription_template_id != package.subscription_template_id
            || before.forward_limit != package.forward_limit
            || before.forward_server_ids != package.forward_server_ids
            || before.chain_limit != package.chain_limit
            || before.chain_template_ids != package.chain_template_ids
    });
    let desired_changed = scope_changed || speed_limit_changed || template_fields_changed;
    if desired_changed {
        if let Err(error) = crate::enforcement::mark_all_servers_dirty(&state).await {
            tracing::error!(%id, error = %error, "改套餐影响授权/下发的字段后标记期望态失败");
        }
    }

    let changes = crate::audit::diff(vec![
        (
            "name",
            json!(before_package.as_ref().map(|package| &package.name)),
            json!(&package.name),
        ),
        (
            "quota_bytes",
            json!(before_package
                .as_ref()
                .and_then(|package| package.quota_bytes)),
            json!(package.quota_bytes),
        ),
        (
            "period_days",
            json!(before_package
                .as_ref()
                .and_then(|package| package.period_days)),
            json!(package.period_days),
        ),
        (
            "direction",
            json!(before_package.as_ref().map(|package| &package.direction)),
            json!(&package.direction),
        ),
        (
            "node_ratio",
            json!(before_package.as_ref().map(|package| package.node_ratio)),
            json!(package.node_ratio),
        ),
        (
            "speed_limit_kbps",
            json!(before_package
                .as_ref()
                .and_then(|package| package.speed_limit_kbps)),
            json!(package.speed_limit_kbps),
        ),
        (
            "rule_template_id",
            json!(before_package
                .as_ref()
                .and_then(|package| package.rule_template_id.clone())),
            json!(package.rule_template_id),
        ),
        (
            "forward_limit",
            json!(before_package.as_ref().map(|package| package.forward_limit)),
            json!(package.forward_limit),
        ),
        (
            "forward_server_ids",
            json!(before_package
                .as_ref()
                .map(|package| package.forward_server_ids.clone())),
            json!(&package.forward_server_ids),
        ),
        (
            "chain_limit",
            json!(before_package.as_ref().map(|package| package.chain_limit)),
            json!(package.chain_limit),
        ),
        (
            "chain_template_ids",
            json!(before_package
                .as_ref()
                .map(|package| package.chain_template_ids.clone())),
            json!(&package.chain_template_ids),
        ),
        // 商店字段随套餐更新一起变化时同样进变更审计；仅商店变化不会标脏下发。
        (
            "store_visible",
            json!(before_package.as_ref().map(|package| package.store_visible)),
            json!(package.store_visible),
        ),
        (
            "price_cents",
            json!(before_package
                .as_ref()
                .and_then(|package| package.price_cents)),
            json!(package.price_cents),
        ),
        (
            "store_sort",
            json!(before_package.as_ref().map(|package| package.store_sort)),
            json!(package.store_sort),
        ),
        (
            "store_note",
            json!(before_package
                .as_ref()
                .and_then(|package| package.store_note.clone())),
            json!(&package.store_note),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "package.update",
        &id,
        json!({
            "name": &package.name,
            "changes": changes,
            // 节点范围单独摊平：这是删除节点/换范围时最需要回查的字段。
            "node_scope": {
                "from": before_package.as_ref().map(|package| package.node_scope.as_str()),
                "to": &package.node_scope,
            },
            "node_count": {
                "from": before_package.as_ref().map(|package| package.node_count),
                "to": package.node_count,
            },
            "node_ids": {
                "from": before_package.as_ref().map(|package| package.node_ids.clone()),
                "to": &package.node_ids,
            },
            // 自助转发额度/白名单同样摊平，方便回查「谁把配额改了」。
            "forward_limit": {
                "from": before_package.as_ref().map(|package| package.forward_limit),
                "to": package.forward_limit,
            },
            "forward_server_ids": {
                "from": before_package
                    .as_ref()
                    .map(|package| package.forward_server_ids.clone()),
                "to": &package.forward_server_ids,
            },
            // 自助建链额度/模板白名单同样摊平，方便回查。
            "chain_limit": {
                "from": before_package.as_ref().map(|package| package.chain_limit),
                "to": package.chain_limit,
            },
            "chain_template_ids": {
                "from": before_package
                    .as_ref()
                    .map(|package| package.chain_template_ids.clone()),
                "to": &package.chain_template_ids,
            },
        }),
    )
    .await;

    let mut response = json!({ "package": package });
    if desired_changed {
        let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
        response = super::desired::with_write_fields(response, &confirmation);
    }
    Ok(Json(response))
}

/// 商店上架字段（迁移 0076）：一次提交四个值，不做部分更新。
///
/// 币种不开放：请求里不带 `currency`，或带 `CNY` 都可；其它值 400。
#[derive(Deserialize)]
pub struct UpdateStore {
    pub store_visible: bool,
    #[serde(default)]
    pub price_cents: Option<i64>,
    #[serde(default)]
    pub store_sort: i64,
    #[serde(default)]
    pub store_note: Option<String>,
    #[serde(default)]
    pub currency: Option<String>,
}

/// `PATCH /api/v1/packages/{id}/store`。
pub async fn update_store(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateStore>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    super::store::validate_currency(req.currency.as_deref())?;
    // 上架必须有正价格；隐藏状态允许清空价格（未定价草稿）。显式写 0 /
    // 负数同样拒绝，避免「标了价但等于免费」的歧义。
    if req.store_visible && req.price_cents.is_none() {
        return Err(AppError::coded(
            "store.price_invalid",
            Some(json!({ "reason": "required" })),
            "上架套餐必须设置大于 0 的价格 / A listed package requires a positive price",
        ));
    }
    if req.price_cents.is_some_and(|price| price <= 0) {
        return Err(AppError::coded(
            "store.price_invalid",
            Some(json!({ "reason": "positive" })),
            "价格必须是大于 0 的整数分 / The price must be a positive amount in cents",
        ));
    }
    let note = super::store::normalize_store_note(req.store_note)?;
    let before = repo::packages::find_by_id(&state.db.pool, &id).await?;
    // 上架（含已可见时改价）在同一个写事务里要求套餐当前至少有 1 个可用
    // 节点；零节点套餐上架会让用户买到无法分配的卡，直接 400 拒绝保存。
    let package = match repo::packages::set_store_checked(
        &state.db.pool,
        &id,
        repo::packages::StoreUpdate {
            store_visible: req.store_visible,
            price_cents: req.price_cents,
            store_sort: req.store_sort,
            store_note: note,
        },
    )
    .await?
    {
        repo::packages::SetStoreOutcome::Updated(package) => *package,
        repo::packages::SetStoreOutcome::NotFound => {
            return Err(AppError::not_found("package.not_found", None, "资源不存在"));
        }
        repo::packages::SetStoreOutcome::NoNodes => {
            return Err(AppError::coded(
                "package.store_no_nodes",
                Some(json!({ "package_id": &id })),
                "套餐当前没有可用节点，不能上架或保存上架设置 / \
                 This package has no usable nodes and cannot be listed",
            ));
        }
    };

    crate::audit::record(
        &state,
        &user.0,
        "package.store_update",
        &id,
        json!({
            "store_visible": {
                "from": before.as_ref().map(|package| package.store_visible),
                "to": package.store_visible,
            },
            "price_cents": {
                "from": before.as_ref().and_then(|package| package.price_cents),
                "to": package.price_cents,
            },
            "store_sort": {
                "from": before.as_ref().map(|package| package.store_sort),
                "to": package.store_sort,
            },
            "store_note": {
                "from": before.as_ref().and_then(|package| package.store_note.clone()),
                "to": &package.store_note,
            },
        }),
    )
    .await;

    Ok(Json(json!({ "package": package })))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let removed = repo::packages::find_by_id(&state.db.pool, &id).await?;
    // 校验（用户实例引用 / 未完成订单）与删除在同一个写事务里完成：避免
    // 「先 COUNT 再 DELETE」之间并发下单，留下引用已删除套餐的 paid 订单。
    match repo::packages::delete(&state.db.pool, &id).await? {
        repo::packages::DeleteOutcome::Deleted => {}
        repo::packages::DeleteOutcome::NotFound => {
            return Err(AppError::not_found("package.not_found", None, "资源不存在"));
        }
        repo::packages::DeleteOutcome::InUse(references) => {
            return Err(AppError::coded(
                "package.in_use",
                Some(json!({ "references": references })),
                format!(
                    "该套餐还有 {references} 个有效实例在用，无法删除（过期、停用或用尽的实例不算）"
                ),
            ));
        }
        repo::packages::DeleteOutcome::OpenOrders(count) => {
            return Err(AppError::coded(
                "package.open_orders",
                Some(json!({ "count": count })),
                format!(
                    "该套餐还有 {count} 个未完成订单（待支付或已支付未开通），请先取消或开通后再删除 / \
                     This package still has {count} open order(s); cancel or fulfill them before deleting it"
                ),
            ));
        }
        repo::packages::DeleteOutcome::OpenRedeemCodes(count) => {
            return Err(AppError::coded(
                "package.open_redeem_codes",
                Some(json!({ "count": count })),
                format!(
                    "该套餐还有 {count} 个未使用的兑换码，请先作废后再删除模板 / \
                     This package still has {count} unused redeem code(s); revoke them before deleting the template"
                ),
            ));
        }
    }
    if let Some(removed) = removed {
        crate::audit::record(
            &state,
            &user.0,
            "package.delete",
            &id,
            json!({
                "name": &removed.name,
                "node_scope": &removed.node_scope,
                "node_count": removed.node_count,
                "node_ids": &removed.node_ids,
            }),
        )
        .await;
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::json;
    use tower::ServiceExt;

    use pierwave_domain::models::Node;
    use pierwave_domain::repo::nodes::NewNode;
    use pierwave_domain::repo::user_packages::{self, NewUserPackage};
    use pierwave_domain::repo::users::{self, NewUser};
    use pierwave_domain::Db;
    use pierwave_proto::MasterMessage;

    fn trojan_node(tag: &str, name: &str, port: i64) -> NewNode {
        NewNode {
            tag: Some(tag.into()),
            name: name.into(),
            protocol: "trojan".into(),
            transport: "tcp".into(),
            security: "none".into(),
            port,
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
        }
    }

    async fn setup() -> (Router, AppState, String, String, Vec<Node>) {
        setup_with(None).await
    }

    /// `enforcement_window = Some(w)` 时启用断流去抖（测试里用极小窗口），
    /// 默认关闭，避免没起 worker 的用例受环境变量影响。
    async fn setup_with(
        enforcement_window: Option<Duration>,
    ) -> (Router, AppState, String, String, Vec<Node>) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = users::create(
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
        let (server, _) = repo::servers::create(&db.pool, "hk-1", "203.0.113.10", "external")
            .await
            .unwrap();
        let mut nodes = Vec::new();
        for (tag, name, port) in [("a", "节点-A", 443), ("b", "节点-B", 8443)] {
            nodes.push(
                repo::nodes::create(&db.pool, &server.id, trojan_node(tag, name, port))
                    .await
                    .unwrap(),
            );
        }
        let state = match enforcement_window {
            Some(window) => AppState::new(db, "web/dist").with_enforcement(true, window),
            None => AppState::new(db, "web/dist").with_enforcement(false, Duration::ZERO),
        };
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
            server.id,
            nodes,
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

    async fn create_package(app: &Router, cookie: &str, body: Value) -> String {
        let (status, package) = request(
            app,
            Some(cookie),
            Method::POST,
            "/api/v1/packages",
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "建套餐失败：{package}");
        package["package"]["id"].as_str().unwrap().to_string()
    }

    async fn bind_user(state: &AppState, package_id: &str) -> String {
        let user = users::create(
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
        let package = repo::packages::find_by_id(&state.db.pool, package_id)
            .await
            .unwrap()
            .unwrap();
        user_packages::create(
            &state.db.pool,
            &user.id,
            NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        user.id
    }

    fn package_item<'a>(body: &'a Value, id: &str) -> &'a Value {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap()
    }

    #[tokio::test]
    async fn package_scope_semantics_are_exposed_by_api() {
        let (app, _state, cookie, _server_id, nodes) = setup().await;
        let a = nodes[0].id.clone();

        // 不传 node_ids → 可见全部节点（历史套餐的默认行为）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "全部", "quota_bytes": 10_000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(body["package"]["node_count"], 2);

        // 显式指定 A → 只可见 A。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "指定", "node_ids": [a.clone()]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([a.clone()]));
        assert_eq!(body["package"]["node_count"], 1);

        // 显式空数组 → 一个都不给，与「不传」区分开。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "空", "node_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(body["package"]["node_count"], 0);

        // 列表把三种语义一起带出。
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        let by_name = |name: &str| items.iter().find(|item| item["name"] == name).unwrap();
        assert_eq!(by_name("全部")["node_ids"], json!([]));
        assert_eq!(by_name("全部")["node_count"], 2);
        assert_eq!(by_name("指定")["node_ids"], json!([a]));
        assert_eq!(by_name("指定")["node_count"], 1);
        assert_eq!(by_name("空")["node_ids"], json!([]));
        assert_eq!(by_name("空")["node_count"], 0);

        // 不存在的节点 id → 400 中文错误，不能落库。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "坏", "node_ids": ["does-not-exist"]})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let error = body["error"].as_str().unwrap();
        assert!(error.contains("节点不存在"), "unexpected: {error}");
        assert!(error.contains("does-not-exist"), "unexpected: {error}");
    }

    /// 删除套餐不能留下「paid 但套餐已不存在」的订单：pending / paid 未开通
    /// 的未完成订单必须阻止删除并给出明确错误；取消 pending 后即可删除。
    #[tokio::test]
    async fn deleting_a_package_with_open_orders_is_rejected() {
        let (app, state, cookie, _server_id, _nodes) = setup().await;
        let package_id = create_package(&app, &cookie, json!({"name": "标准套餐"})).await;
        // 下单要求套餐在商店上架且有正价格（校验在仓储事务内完成）。
        repo::packages::set_store(
            &state.db.pool,
            &package_id,
            repo::packages::StoreUpdate {
                store_visible: true,
                price_cents: Some(100),
                store_sort: 0,
                store_note: None,
            },
        )
        .await
        .unwrap();
        let user = users::create(
            &state.db.pool,
            NewUser {
                username: "buyer".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let repo::store::CreateOrderOutcome::Created(order) =
            repo::store::create_pending_order(&state.db.pool, &user.id, &package_id, None, None)
                .await
                .unwrap()
        else {
            panic!("首次下单必须创建 pending 订单");
        };

        // pending 订单还在：删除必须被明确阻止，订单仍可取消。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{package_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.open_orders", "{body}");
        assert_eq!(body["params"]["count"], 1, "{body}");
        assert!(
            repo::packages::find_by_id(&state.db.pool, &package_id)
                .await
                .unwrap()
                .is_some(),
            "被订单引用时套餐不能被删除"
        );

        // 标记为 paid 后同样要阻止：否则 fulfill 会 409 package_unavailable，
        // 而 paid 订单又不是 pending，管理员无法再取消。
        let repo::store::MarkPaidOutcome::Paid(_) =
            repo::store::mark_paid(&state.db.pool, &order.id, repo::now())
                .await
                .unwrap()
        else {
            panic!("pending 订单应能标记 paid");
        };
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{package_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.open_orders", "{body}");

        // 另一张套餐：pending 取消后没有任何引用，删除成功。
        let other_id = create_package(&app, &cookie, json!({"name": "可删套餐"})).await;
        repo::packages::set_store(
            &state.db.pool,
            &other_id,
            repo::packages::StoreUpdate {
                store_visible: true,
                price_cents: Some(100),
                store_sort: 0,
                store_note: None,
            },
        )
        .await
        .unwrap();
        let repo::store::CreateOrderOutcome::Created(other_order) =
            repo::store::create_pending_order(&state.db.pool, &user.id, &other_id, None, None)
                .await
                .unwrap()
        else {
            panic!("应创建第二个 pending 订单");
        };
        let repo::store::CancelOrderOutcome::Cancelled(_) = repo::store::cancel_order(
            &state.db.pool,
            &other_order.id,
            repo::now(),
            repo::store::AdminCancelOptions::default(),
        )
        .await
        .unwrap() else {
            panic!("pending 订单应能取消");
        };
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{other_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
    }

    /// 「在用人数 / user_count」与删除保护只统计当前有效（active）实例：
    /// 过期 / 停用 / 用尽的历史实例不再算在用，也不再阻止删除模板（删除模板
    /// 会一并清掉这些历史实例，订单快照仍保留）。
    #[tokio::test]
    async fn package_user_count_and_delete_only_consider_active_instances() {
        let (app, state, cookie, _server_id, _nodes) = setup().await;
        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "在用口径卡", "quota_bytes": 1000}),
        )
        .await;
        let user = users::create(
            &state.db.pool,
            NewUser {
                username: "package-active-check".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let package = repo::packages::find_by_id(&state.db.pool, &package_id)
            .await
            .unwrap()
            .unwrap();
        let now = repo::now();
        let create_instance = |expires_at: Option<i64>| {
            let pool = state.db.pool.clone();
            let user_id = user.id.clone();
            let package = package.clone();
            async move {
                user_packages::create(
                    &pool,
                    &user_id,
                    NewUserPackage {
                        package_id: package.id.clone(),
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
        };
        create_instance(None).await;
        create_instance(Some(now - 3600)).await;
        create_instance(Some(now + 86_400)).await;
        let disabled = create_instance(None).await;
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
        let exhausted = create_instance(None).await;
        repo::user_packages::set_used_bytes(&state.db.pool, &exhausted, 1000)
            .await
            .unwrap();
        // 有效实例 = 未过期的 active 且未用尽：无限期和 future 两张。
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(package_item(&body, &package_id)["user_count"], 2, "{body}");

        // 有有效实例时删除仍被明确拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{package_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.in_use", "{body}");
        assert_eq!(body["params"]["references"], 2, "{body}");
        assert!(
            body["error"].as_str().unwrap().contains("2 个有效实例"),
            "references 是有效实例数，不是用户数：{body}"
        );

        // 把两张有效实例过期化：只剩过期 / 停用 / 用尽的历史实例。
        let active_ids: Vec<String> = user_packages::list_views_by_user(&state.db.pool, &user.id)
            .await
            .unwrap()
            .into_iter()
            .filter(|item| item.status == "active" && item.expires_at.is_none_or(|at| at > now))
            .map(|item| item.id)
            .collect();
        assert_eq!(active_ids.len(), 2);
        for id in &active_ids {
            user_packages::update(
                &state.db.pool,
                id,
                repo::user_packages::UpdateUserPackage {
                    expires_at: pierwave_domain::models::Patch::Value(now - 1),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            package_item(&body, &package_id)["user_count"],
            0,
            "过期 / 停用 / 用尽不再算在用：{body}"
        );

        // 模板可删除；历史实例随模板清理，不留 FK 500。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{package_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(repo::packages::find_by_id(&state.db.pool, &package_id)
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            user_packages::list_views_by_user(&state.db.pool, &user.id)
                .await
                .unwrap()
                .len(),
            0,
            "模板删除后不再残留引用已被删除模板的历史实例"
        );
    }

    /// 改套餐限速必须触发所有带节点的服务器重新下发（不能只让带链的服务器
    /// 因别的写路径顺带 apply）。
    #[tokio::test]
    async fn changing_speed_limit_marks_node_only_servers_dirty_and_applies() {
        let (app, state, cookie, server_id, _nodes) =
            setup_with(Some(Duration::from_millis(20))).await;
        let package_id = create_package(
            &app,
            &cookie,
            json!({
                "name": "限速卡",
                "quota_bytes": 10_000,
                "speed_limit_kbps": 10_000
            }),
        )
        .await;
        let _user = bind_user(&state, &package_id).await;

        // 先建立一次已下发快照（v1，10Mbps → level 1 bufferSize 62）。
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let mut subscription = state.hub.subscribe(&server_id);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"speed_limit_kbps": 50_000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["speed_limit_kbps"], 50_000, "{body}");
        assert!(
            state.enforcement.has_pending(&server_id),
            "只有节点的服务器也必须被标脏等待重新下发"
        );

        let worker = crate::enforcement::spawn_worker(state.clone());
        let message = tokio::time::timeout(Duration::from_secs(3), subscription.receiver.recv())
            .await
            .expect("改限速后 3s 内应下发新的期望态")
            .unwrap();
        let MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "必须 bump 版本并重新下发");
        assert_eq!(
            desired.xray["policy"]["levels"]["1"]["bufferSize"], 312,
            "50Mbps 档应换成新的 bufferSize：{}",
            desired.xray["policy"]
        );
        worker.abort();
    }

    /// 允许自助转发（`forward_limit > 0`）就必须至少授权一台服务器，
    /// 否则用户在弹窗里永远没有可选项，只能卡在提交前。
    ///
    /// 历史数据（升级前已写入的空白名单）不在这里被强制修复：只改其它字段的
    /// PATCH 仍然放行，但任何一次改转发相关字段都必须补上服务器。
    #[tokio::test]
    async fn forward_limit_requires_at_least_one_authorized_server() {
        let (app, state, cookie, server_id, _nodes) = setup().await;

        // 创建：正数条数 + 空白名单 → 400，带稳定 code / params / 双语文案。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "缺服务器", "forward_limit": 2})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.forward_servers_required");
        assert_eq!(body["params"]["forward_limit"], 2);
        let error = body["error"].as_str().unwrap();
        assert!(error.contains("至少"), "unexpected: {error}");
        assert!(error.contains("server"), "必须中英双语：{error}");

        // 0 条 + 空白名单是「不支持自助转发」，必须继续允许。
        let zero =
            create_package(&app, &cookie, json!({"name": "无转发", "forward_limit": 0})).await;
        assert!(!zero.is_empty());

        // 正数 + 至少一台服务器 → 允许。
        let package_id = create_package(
            &app,
            &cookie,
            json!({
                "name": "自助卡",
                "forward_limit": 1,
                "forward_server_ids": [server_id.clone()],
            }),
        )
        .await;
        let uri = format!("/api/v1/packages/{package_id}");

        // 只改条数：沿用已有白名单。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"forward_limit": 2})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["forward_server_ids"], json!([server_id]));

        // 清空白名单但条数仍为正 → 400，且原值不变。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"forward_server_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.forward_servers_required");
        assert_eq!(body["params"]["forward_limit"], 2);
        let (_, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(
            package_item(&body, &package_id)["forward_server_ids"],
            json!([server_id])
        );

        // 同时关闭条数与白名单 → 允许。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"forward_limit": 0, "forward_server_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["forward_limit"], 0);
        assert_eq!(body["package"]["forward_server_ids"], json!([]));

        // 历史坏数据：绕过 API 直接写库，模拟升级前留下的组合。
        repo::packages::set_forward_rules(&state.db.pool, &package_id, 2, &[])
            .await
            .unwrap();
        // 只改名称不碰转发字段：放行，避免把历史套餐锁死。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"name": "历史卡改名"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "unexpected: {body}");
        assert_eq!(body["package"]["forward_limit"], 2);
        // 一旦再碰转发字段，就必须补齐服务器。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"forward_limit": 3})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "unexpected: {body}");
        assert_eq!(body["code"], "package.forward_servers_required");
    }

    #[tokio::test]
    async fn speed_limit_crud_validation_and_strictest_wins() {
        let (app, state, cookie, server_id, _nodes) = setup().await;

        // 创建时带档位；视图原样带出。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "限速卡", "quota_bytes": 10_000, "speed_limit_kbps": 50_000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["speed_limit_kbps"], 50_000);
        let package_id = body["package"]["id"].as_str().unwrap().to_string();

        // 列表也必须带出该字段。
        let (_, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(package_item(&body, &package_id)["speed_limit_kbps"], 50_000);

        // PATCH 数值：改档位。
        let uri = format!("/api/v1/packages/{package_id}");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"speed_limit_kbps": 20_000})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["speed_limit_kbps"], 20_000);

        // PATCH null：取消限速。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"speed_limit_kbps": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["speed_limit_kbps"], Value::Null);

        // 越界：创建与更新都要 400 + 稳定 code。
        for bad in [-1, 10_000_001] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                "/api/v1/packages",
                Some(json!({"name": "坏档位", "speed_limit_kbps": bad})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "create bad={bad}");
            assert_eq!(body["code"], "package.speed_limit_kbps_invalid");
            assert!(body["error"].as_str().unwrap().contains("限速档位"));

            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(json!({"speed_limit_kbps": bad})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "patch bad={bad}");
            assert_eq!(body["code"], "package.speed_limit_kbps_invalid");
        }

        // 同一用户挂两张都覆盖全部节点的卡：生效档位必须取更严格的一个。
        let slow = create_package(
            &app,
            &cookie,
            json!({"name": "慢卡", "quota_bytes": 10_000, "speed_limit_kbps": 10_000}),
        )
        .await;
        let fast = create_package(
            &app,
            &cookie,
            json!({"name": "快卡", "quota_bytes": 10_000, "speed_limit_kbps": 100_000}),
        )
        .await;
        let alice = users::create(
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
        for id in [&slow, &fast] {
            let package = repo::packages::find_by_id(&state.db.pool, id)
                .await
                .unwrap()
                .unwrap();
            user_packages::create(
                &state.db.pool,
                &alice.id,
                NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at: None,
                    reset_day: None,
                },
                &package,
            )
            .await
            .unwrap();
        }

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
        // 10Mbps -> level 1（buffer 62KB），不是 100Mbps 的 625KB。
        assert_eq!(desired.xray["policy"]["levels"]["1"]["bufferSize"], 62);
        assert!(
            desired.xray["policy"]["levels"].get("2").is_none(),
            "只应生成一个实际生效的档位：{}",
            desired.xray["policy"]["levels"]
        );
        let client = desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|client| client["level"].is_number())
            .unwrap();
        assert_eq!(client["level"], 1);
    }

    /// 三态转换：指定 → 全部（null）、全部 → 指定（数组）、指定 → 空（[]）→ 全部（null）。
    #[tokio::test]
    async fn patch_scope_tri_state_changes_eligible_pairs() {
        let (app, state, cookie, server_id, nodes) = setup().await;
        let a = nodes[0].id.clone();
        let b = nodes[1].id.clone();

        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "指定", "node_ids": [a.clone()]}),
        )
        .await;
        let user_id = bind_user(&state, &package_id).await;

        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(pairs.len(), 1, "只绑 A 时只有一条授权");
        assert_eq!(pairs[0].user_id, user_id);
        assert_eq!(pairs[0].node_id, a);

        // 指定 → 全部：`node_ids: null` 恢复为不限制。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(
            body["package"]["node_count"], 2,
            "恢复到全部之后应返回当前全部节点数"
        );
        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(pairs.len(), 2, "恢复全部后 A、B 都应可授权");
        assert!(pairs.iter().any(|pair| pair.node_id == a));
        assert!(pairs.iter().any(|pair| pair.node_id == b));

        // 全部 → 指定：只给 A。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": [a.clone()]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([a.clone()]));
        assert_eq!(body["package"]["node_count"], 1);
        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].node_id, a);

        // 指定 → 空：一个都不给。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(body["package"]["node_count"], 0);
        assert!(
            repo::authorization::eligible_pairs(&state.db.pool, &server_id)
                .await
                .unwrap()
                .is_empty(),
            "空范围不应产生任何授权"
        );

        // 不传 node_ids = 不动：仍是空范围。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"name": "改名"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(body["package"]["node_count"], 0);
        assert!(
            repo::authorization::eligible_pairs(&state.db.pool, &server_id)
                .await
                .unwrap()
                .is_empty(),
            "不传 node_ids 不应改范围"
        );

        // 空 → 全部：回到不限制。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["package"]["node_ids"], json!([]));
        assert_eq!(body["package"]["node_count"], 2);
        let pairs = repo::authorization::eligible_pairs(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(pairs.len(), 2);
        assert!(pairs.iter().any(|pair| pair.node_id == a));
        assert!(pairs.iter().any(|pair| pair.node_id == b));
    }

    #[tokio::test]
    async fn deleting_nodes_cascades_scope_without_widening() {
        let (app, state, cookie, server_id, nodes) = setup().await;
        let a = nodes[0].id.clone();
        let b = nodes[1].id.clone();
        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "两只", "node_ids": [a.clone(), b.clone()]}),
        )
        .await;
        let user_id = bind_user(&state, &package_id).await;

        // 删 A：package_nodes 级联清理，只剩 B。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{a}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (_, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let item = package_item(&body, &package_id);
        assert_eq!(item["node_ids"], json!([b.clone()]));
        assert_eq!(item["node_count"], 1);

        // 再删 B：显式范围仍然是「一个都不给」，不能因为没行就回落成全部。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/nodes/{b}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (_, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let item = package_item(&body, &package_id);
        assert_eq!(item["node_ids"], json!([]));
        assert_eq!(item["node_count"], 0);

        // 新增节点 C 也不会被「没有行」的套餐自动放进来。
        repo::nodes::create(&state.db.pool, &server_id, trojan_node("c", "节点-C", 9443))
            .await
            .unwrap();
        let (_, body) = request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let item = package_item(&body, &package_id);
        assert_eq!(item["node_ids"], json!([]));
        assert_eq!(item["node_count"], 0);
        assert!(
            repo::authorization::eligible_pairs(&state.db.pool, &server_id)
                .await
                .unwrap()
                .iter()
                .all(|pair| pair.user_id != user_id),
            "空范围不能因为新增节点而重新授权"
        );
    }

    #[tokio::test]
    async fn empty_scope_removes_client_from_desired_config() {
        let (app, state, cookie, server_id, nodes) = setup().await;
        let a = nodes[0].id.clone();

        let package_id = create_package(&app, &cookie, json!({"name": "空", "node_ids": []})).await;
        let user_id = bind_user(&state, &package_id).await;
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();

        let desired = crate::routes::desired::render(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert!(
            desired.granted_user_ids.is_empty(),
            "空范围用户不应出现在下发授权里"
        );
        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        assert_eq!(inbounds.len(), 3, "两个节点 + api");
        for inbound in &inbounds[..2] {
            assert_eq!(
                inbound["settings"]["clients"],
                json!([]),
                "空范围不应给任何节点注入 client"
            );
        }

        // 改成只给 A 后，只有 A 的 inbound 出现该用户的 client。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": [a.clone()]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let desired = crate::routes::desired::render(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(desired.granted_user_ids, vec![user_id]);
        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        assert_eq!(
            inbounds[0]["settings"]["clients"].as_array().unwrap().len(),
            1,
            "节点 A 应有 1 个 client"
        );
        assert_eq!(
            inbounds[1]["settings"]["clients"].as_array().unwrap().len(),
            0,
            "节点 B 不应有 client"
        );
    }

    async fn wait_snapshot(state: &AppState, server_id: &str) -> repo::desired::Snapshot {
        for _ in 0..100 {
            if let Some(snapshot) = repo::desired::get(&state.db.pool, server_id).await.unwrap() {
                return snapshot;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("等待 desired_snapshots 超时");
    }

    async fn wait_version_after(
        state: &AppState,
        server_id: &str,
        version: i64,
    ) -> repo::desired::Snapshot {
        for _ in 0..100 {
            if let Some(snapshot) = repo::desired::get(&state.db.pool, server_id).await.unwrap() {
                if snapshot.config_version > version {
                    return snapshot;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("等待配置版本推进超时");
    }

    #[tokio::test]
    async fn scope_change_triggers_apply_and_unchanged_scope_does_not() {
        let (app, state, cookie, server_id, nodes) =
            setup_with(Some(Duration::from_millis(20))).await;
        let a = nodes[0].id.clone();

        // 新建时就指定范围：POST 也应标脏。绑卡后再起 worker，首个 apply 应带该用户。
        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "指定", "node_ids": [a.clone()]}),
        )
        .await;
        let user_id = bind_user(&state, &package_id).await;
        let _worker = crate::enforcement::spawn_worker(state.clone());

        // 去抖 worker apply 一次，快照里出现该用户。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": [a.clone()]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let first = wait_snapshot(&state, &server_id).await;
        assert!(first.config_version >= 1, "范围变化应触发一次 apply");
        assert_eq!(first.granted_user_ids().unwrap(), vec![user_id.clone()]);

        // 范围没变（同一个数组）→ 不标脏，版本不再推进。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": [a.clone()]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        tokio::time::sleep(Duration::from_millis(250)).await;
        let unchanged = repo::desired::get(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            unchanged.config_version, first.config_version,
            "范围没变不应重复 apply"
        );

        // 改成空范围 → 再 apply 一次，用户从快照里消失。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": []})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let empty = wait_version_after(&state, &server_id, first.config_version).await;
        assert!(
            empty.granted_user_ids().unwrap().is_empty(),
            "空范围后用户应被移出下发配置"
        );

        // 恢复全部 → 再 apply 一次，用户回来。
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{package_id}"),
            Some(json!({"node_ids": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let restored = wait_version_after(&state, &server_id, empty.config_version).await;
        assert_eq!(restored.granted_user_ids().unwrap(), vec![user_id]);
    }

    /// 系统里没有节点时，`node_ids`/`node_count` 无法区分「全部」和「一个都不给」，
    /// 所以 API 额外暴露 `node_scope`。
    #[tokio::test]
    async fn node_scope_distinguishes_all_from_empty_when_no_nodes_exist() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();

        let all = repo::packages::create(
            &db.pool,
            repo::packages::NewPackage {
                name: "全部".into(),
                quota_bytes: None,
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
        assert_eq!(all.node_scope, "all");
        assert_eq!(all.node_count, 0);

        let none = repo::packages::create(
            &db.pool,
            repo::packages::NewPackage {
                name: "不给".into(),
                quota_bytes: None,
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,
                speed_limit_kbps: None,
                node_ids: Some(Vec::new()),
            },
        )
        .await
        .unwrap();
        assert_eq!(none.node_scope, "custom");
        assert_eq!(none.node_count, 0);
    }

    #[tokio::test]
    async fn store_fields_require_positive_price_and_are_exposed() {
        let (app, _state, cookie, _server_id, _nodes) = setup().await;
        let id = create_package(
            &app,
            &cookie,
            json!({"name": "商店套餐", "quota_bytes": 10_000, "period_days": 30}),
        )
        .await;
        let uri = format!("/api/v1/packages/{id}/store");

        // 上架但没定价 → 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "store_visible": true,
                "price_cents": null,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.price_invalid");

        // 显式 0 / 负数价格 → 400（即使隐藏）。
        for price in [0, -1] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::PATCH,
                &uri,
                Some(json!({
                    "store_visible": false,
                    "price_cents": price,
                    "store_sort": 0,
                    "store_note": null,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["code"], "store.price_invalid");
        }

        // 非 CNY 拒绝。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1999,
                "store_sort": 5,
                "store_note": null,
                "currency": "USD",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.currency_unsupported");

        // 成功上架：返回更新后的 package（含新字段），备注去首尾空白。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1999,
                "store_sort": 5,
                "store_note": "  限时  ",
                "currency": "CNY",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], true);
        assert_eq!(body["package"]["price_cents"], 1999);
        assert_eq!(body["package"]["store_sort"], 5);
        assert_eq!(body["package"]["store_note"], "限时");

        // 列表接口同样带出新字段。
        let (status, body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(status, StatusCode::OK);
        let item = package_item(&body, &id);
        assert_eq!(item["store_visible"], true);
        assert_eq!(item["price_cents"], 1999);
        assert_eq!(item["store_sort"], 5);

        // 下架允许清空价格。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "store_visible": false,
                "price_cents": null,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], false);
        assert!(body["package"]["price_cents"].is_null());

        // 套餐不存在。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            "/api/v1/packages/missing/store",
            Some(json!({
                "store_visible": false,
                "price_cents": null,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "package.not_found");
    }

    /// 上架（含已可见时改价）要求套餐当前至少有 1 个可用节点：显式空范围、
    /// 系统没有任何节点、或上架后节点被删，都必须拒绝保存并保持原值。
    #[tokio::test]
    async fn listing_requires_at_least_one_usable_node() {
        let (app, state, cookie, _server_id, nodes) = setup().await;

        // 1) 显式空范围（系统里有节点，但一个都不给）→ 上架被拒。
        let empty_id =
            create_package(&app, &cookie, json!({"name": "空范围", "node_ids": []})).await;
        let empty_uri = format!("/api/v1/packages/{empty_id}/store");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &empty_uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1000,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let saved = package_item(&list_body, &empty_id);
        assert_eq!(saved["store_visible"], false, "被拒绝的上架不得保存");
        assert!(saved["price_cents"].is_null(), "{saved}");

        // 2) 有节点时可正常上架。
        let ok_id = create_package(&app, &cookie, json!({"name": "有节点"})).await;
        let ok_uri = format!("/api/v1/packages/{ok_id}/store");
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &ok_uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1000,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], true);

        // 3) 上架后节点被删：已可见时改价同样被拒，旧价格保持不变。
        for node in &nodes {
            assert!(repo::nodes::delete(&state.db.pool, &node.id).await.unwrap());
        }
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &ok_uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1200,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let saved = package_item(&list_body, &ok_id);
        assert_eq!(saved["store_visible"], true, "{saved}");
        assert_eq!(saved["price_cents"], 1000, "被拒绝的改价不得保存：{saved}");

        // 下架不受「必须有节点」限制，仍可保存。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &ok_uri,
            Some(json!({
                "store_visible": false,
                "price_cents": null,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], false);

        // 4) 系统里没有任何节点：默认范围（未设范围）套餐上架被拒。
        let none_id = create_package(&app, &cookie, json!({"name": "无节点系统"})).await;
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{none_id}/store"),
            Some(json!({
                "store_visible": true,
                "price_cents": 1000,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let saved = package_item(&list_body, &none_id);
        assert_eq!(saved["store_visible"], false, "{saved}");
    }

    /// 改套餐模板的资格/下发相关字段（配额、转发、规则模板、订阅模板）必须
    /// 与限速/节点范围一样标脏并立即下发，而不是等 5 分钟对账。
    #[tokio::test]
    async fn changing_eligibility_and_delivery_fields_marks_dirty_and_applies() {
        let (app, state, cookie, server_id, _nodes) =
            setup_with(Some(Duration::from_millis(20))).await;
        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "模板卡", "quota_bytes": 10_000}),
        )
        .await;
        let _user = bind_user(&state, &package_id).await;

        // 先建立 v1 已下发快照。
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        let rule_template = repo::rule_templates::create(
            &state.db.pool,
            repo::rule_templates::NewRuleTemplate {
                name: "模板规则".into(),
                description: String::new(),
                rules: vec!["MATCH,DIRECT".into()],
                is_default: false,
            },
        )
        .await
        .unwrap();
        let subscription_template = repo::subscription_templates::create(
            &state.db.pool,
            repo::subscription_templates::NewSubscriptionTemplate {
                name: "模板订阅".into(),
                groups: Vec::new(),
            },
        )
        .await
        .unwrap();

        let uri = format!("/api/v1/packages/{package_id}");
        let patches = [
            ("quota_bytes", json!({"quota_bytes": 5_000})),
            (
                "forward_limit",
                json!({"forward_limit": 1, "forward_server_ids": [server_id.clone()]}),
            ),
            (
                "rule_template_id",
                json!({"rule_template_id": rule_template.id}),
            ),
            (
                "subscription_template_id",
                json!({"subscription_template_id": subscription_template.id}),
            ),
        ];
        let mut expected_version = server.config_version;
        for (field, patch) in patches {
            let (status, body) =
                request(&app, Some(&cookie), Method::PATCH, &uri, Some(patch)).await;
            assert_eq!(status, StatusCode::OK, "{field}: {body}");
            expected_version += 1;
            let after = repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap();
            assert_eq!(
                after.config_version, expected_version,
                "{field} 变化必须立即下发并 bump 版本：{body}"
            );
            assert_eq!(
                body["config_version"].as_i64(),
                Some(expected_version),
                "{field} 响应必须带下发确认：{body}"
            );
            assert!(
                state.enforcement.has_pending(&server_id),
                "{field} 变化后服务器必须保持待确认/待重试的脏标记"
            );
        }
    }

    /// `PATCH /packages/{id}` 同时提交套餐本体 / 节点范围 / 转发与建链规则 /
    /// 商店字段：任一校验失败整个事务回滚；成功则一次提交全部生效。
    #[tokio::test]
    async fn patch_package_with_store_fields_is_atomic() {
        let (app, state, cookie, server_id, nodes) = setup().await;
        let chain_template = repo::chain_templates::create(
            &state.db.pool,
            repo::chain_templates::NewChainTemplate {
                name: "原子链模板".into(),
                engine: "native".into(),
                security: "tls".into(),
                transport: "none".into(),
                protocol: "tcp".into(),
                groups_json: format!(
                    r#"[{{"seq":0,"strategy":"round_robin","server_ids":["{server_id}"]}}]"#
                ),
                enabled: true,
            },
        )
        .await
        .unwrap();
        let empty_id = create_package(
            &app,
            &cookie,
            json!({"name": "原子空范围", "quota_bytes": 1_000, "node_ids": []}),
        )
        .await;
        let uri = format!("/api/v1/packages/{empty_id}");

        // 1) 同时改套餐字段 + 上架零节点套餐 → 400，且套餐字段与商店都未变。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "name": "改名了",
                "quota_bytes": 5_000,
                "forward_limit": 2,
                "forward_server_ids": [server_id.clone()],
                "chain_limit": 1,
                "chain_template_ids": [chain_template.id.clone()],
                "store_visible": true,
                "price_cents": 1_000,
                "store_sort": 7,
                "store_note": "不应保存",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let unchanged = package_item(&list_body, &empty_id);
        assert_eq!(unchanged["name"], "原子空范围", "{unchanged}");
        assert_eq!(unchanged["quota_bytes"], 1_000, "{unchanged}");
        assert_eq!(unchanged["node_scope"], "custom", "{unchanged}");
        assert_eq!(unchanged["node_ids"], json!([]), "{unchanged}");
        assert_eq!(unchanged["forward_limit"], 0, "{unchanged}");
        assert_eq!(unchanged["forward_server_ids"], json!([]), "{unchanged}");
        assert_eq!(unchanged["chain_limit"], 0, "{unchanged}");
        assert_eq!(unchanged["chain_template_ids"], json!([]), "{unchanged}");
        assert_eq!(unchanged["store_visible"], false, "{unchanged}");
        assert!(unchanged["price_cents"].is_null(), "{unchanged}");
        assert_eq!(unchanged["store_sort"], 0, "{unchanged}");
        assert!(unchanged["store_note"].is_null(), "{unchanged}");

        // 独立 store 端点同样拒绝，错误码一致（保持兼容）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{empty_id}/store"),
            Some(json!({
                "store_visible": true,
                "price_cents": 1_000,
                "store_sort": 7,
                "store_note": "不应保存",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");

        // 2) 同一次 PATCH 把节点范围改成有节点并上架：全部字段原子生效。
        let node_id = nodes[0].id.clone();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "name": "原子成功",
                "quota_bytes": 8_000,
                "node_ids": [node_id.clone()],
                "forward_limit": 2,
                "forward_server_ids": [server_id.clone()],
                "chain_limit": 1,
                "chain_template_ids": [chain_template.id.clone()],
                "store_visible": true,
                "price_cents": 1_999,
                "store_sort": 5,
                "store_note": "  限时  ",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package = &body["package"];
        assert_eq!(package["name"], "原子成功");
        assert_eq!(package["quota_bytes"], 8_000);
        assert_eq!(package["node_scope"], "custom");
        assert_eq!(package["node_count"], 1);
        assert_eq!(package["node_ids"], json!([node_id.clone()]));
        assert_eq!(package["forward_limit"], 2);
        assert_eq!(package["forward_server_ids"], json!([server_id.clone()]));
        assert_eq!(package["chain_limit"], 1);
        assert_eq!(
            package["chain_template_ids"],
            json!([chain_template.id.clone()])
        );
        assert_eq!(package["store_visible"], true);
        assert_eq!(package["price_cents"], 1_999);
        assert_eq!(package["store_sort"], 5);
        assert_eq!(package["store_note"], "限时");

        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let saved = package_item(&list_body, &empty_id);
        assert_eq!(saved["name"], "原子成功", "{saved}");
        assert_eq!(saved["forward_limit"], 2, "{saved}");
        assert_eq!(saved["chain_limit"], 1, "{saved}");
        assert_eq!(saved["store_visible"], true, "{saved}");
        assert_eq!(saved["price_cents"], 1_999, "{saved}");

        // 已上架套餐把范围改成零节点（同时带商店字段）：整体 400 回滚，
        // 名称 / 节点范围 / 商店字段都保持不变。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "name": "试图清空范围",
                "node_ids": [],
                "store_visible": true,
                "price_cents": 2_500,
                "store_sort": 8,
                "store_note": "不应保存",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let still_saved = package_item(&list_body, &empty_id);
        assert_eq!(still_saved["name"], "原子成功", "{still_saved}");
        assert_eq!(
            still_saved["node_ids"],
            json!([node_id.clone()]),
            "{still_saved}"
        );
        assert_eq!(still_saved["store_visible"], true, "{still_saved}");
        assert_eq!(still_saved["price_cents"], 1_999, "{still_saved}");
        assert_eq!(still_saved["store_sort"], 5, "{still_saved}");
        assert_eq!(still_saved["store_note"], "限时", "{still_saved}");

        // 3) 部分商店字段：未传项保持当前值；显式 null 清空备注。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"store_sort": 9})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], true);
        assert_eq!(body["package"]["price_cents"], 1_999);
        assert_eq!(body["package"]["store_sort"], 9);
        assert_eq!(body["package"]["store_note"], "限时");

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"store_note": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["package"]["store_note"].is_null(), "{body}");
        assert_eq!(body["package"]["store_visible"], true, "{body}");
        assert_eq!(body["package"]["price_cents"], 1_999, "{body}");

        // 已上架时清空价格 → 400，且价格保持。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"price_cents": null})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "store.price_invalid", "{body}");
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        assert_eq!(
            package_item(&list_body, &empty_id)["price_cents"],
            1_999,
            "被拒绝的清价不得保存"
        );

        // 显式下架并清价。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({"store_visible": false, "price_cents": null})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], false);
        assert!(body["package"]["price_cents"].is_null());
    }

    /// `POST /packages` 携带商店字段时与套餐本体 / 节点范围 / 规则同一事务：
    /// 上架零节点 / 缺价 / 备注超长都整体回滚，合法请求一次写入全部字段。
    #[tokio::test]
    async fn create_package_with_store_fields_is_atomic() {
        let (app, state, cookie, server_id, nodes) = setup().await;

        // 1) 显式零节点 + 上架 → 400，整个创建回滚。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "失败创建-零节点",
                "node_ids": [],
                "store_visible": true,
                "price_cents": 1_000,
                "store_sort": 3,
                "store_note": "不应存在",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.store_no_nodes", "{body}");

        // 2) 上架但价格 null → 400 store.price_invalid，且不创建。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "失败创建-缺价",
                "store_visible": true,
                "price_cents": null,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "store.price_invalid", "{body}");

        // 3) 备注超长 → 400 store.note_too_long，且不创建。
        let long_note = "字".repeat(501);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "失败创建-长备注",
                "store_visible": false,
                "price_cents": null,
                "store_sort": 0,
                "store_note": long_note,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "store.note_too_long", "{body}");

        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let names: Vec<&str> = list_body["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        for rejected in ["失败创建-零节点", "失败创建-缺价", "失败创建-长备注"]
        {
            assert!(
                !names.contains(&rejected),
                "被拒绝的创建不得留下套餐：{rejected} / {list_body}"
            );
        }

        // 4) 合法创建：商店字段 + 节点范围 + 转发/建链规则一次生效。
        let chain_template = repo::chain_templates::create(
            &state.db.pool,
            repo::chain_templates::NewChainTemplate {
                name: "创建链模板".into(),
                engine: "native".into(),
                security: "tls".into(),
                transport: "none".into(),
                protocol: "tcp".into(),
                groups_json: format!(
                    r#"[{{"seq":0,"strategy":"round_robin","server_ids":["{server_id}"]}}]"#
                ),
                enabled: true,
            },
        )
        .await
        .unwrap();
        let node_id = nodes[0].id.clone();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({
                "name": "原子创建成功",
                "quota_bytes": 12_000,
                "node_ids": [node_id.clone()],
                "forward_limit": 3,
                "forward_server_ids": [server_id.clone()],
                "chain_limit": 2,
                "chain_template_ids": [chain_template.id.clone()],
                "store_visible": true,
                "price_cents": 2_500,
                "store_sort": 8,
                "store_note": "  新套餐  ",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let package = &body["package"];
        assert_eq!(package["name"], "原子创建成功");
        assert_eq!(package["node_scope"], "custom");
        assert_eq!(package["node_ids"], json!([node_id.clone()]));
        assert_eq!(package["forward_limit"], 3);
        assert_eq!(package["forward_server_ids"], json!([server_id.clone()]));
        assert_eq!(package["chain_limit"], 2);
        assert_eq!(
            package["chain_template_ids"],
            json!([chain_template.id.clone()])
        );
        assert_eq!(package["store_visible"], true);
        assert_eq!(package["price_cents"], 2_500);
        assert_eq!(package["store_sort"], 8);
        assert_eq!(package["store_note"], "新套餐");

        let created_id = package["id"].as_str().unwrap().to_string();
        let (_, list_body) =
            request(&app, Some(&cookie), Method::GET, "/api/v1/packages", None).await;
        let saved = package_item(&list_body, &created_id);
        assert_eq!(saved["store_visible"], true, "{saved}");
        assert_eq!(saved["price_cents"], 2_500, "{saved}");
        assert_eq!(saved["forward_limit"], 3, "{saved}");
        assert_eq!(saved["chain_limit"], 2, "{saved}");

        // 5) 不带商店字段的旧客户端仍创建隐藏套餐（默认值兼容）。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/packages",
            Some(json!({"name": "旧客户端创建"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], false);
        assert!(body["package"]["price_cents"].is_null());
        assert_eq!(body["package"]["store_sort"], 0);
        assert!(body["package"]["store_note"].is_null());
    }

    /// 仅商店字段变化不应触发期望态标脏 / 下发；同一次 PATCH 若还改了模板
    /// 字段则仍须标脏并立即下发。
    #[tokio::test]
    async fn store_only_patch_does_not_mark_desired_dirty_but_template_change_still_does() {
        let (app, state, cookie, server_id, _nodes) =
            setup_with(Some(Duration::from_millis(20))).await;
        let package_id = create_package(
            &app,
            &cookie,
            json!({"name": "商店脏标记", "quota_bytes": 10_000}),
        )
        .await;
        let _user = bind_user(&state, &package_id).await;
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let before = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        let uri = format!("/api/v1/packages/{package_id}");

        // 仅商店字段：上架成功，但不标脏、不 bump 配置版本。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "store_visible": true,
                "price_cents": 1_500,
                "store_sort": 2,
                "store_note": "仅商店",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["store_visible"], true);
        assert!(
            body.get("config_version").is_none(),
            "仅商店变化不应触发下发：{body}"
        );
        let after = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(
            after.config_version, before.config_version,
            "仅商店变化不得 bump 配置版本"
        );
        assert!(
            !state.enforcement.has_pending(&server_id),
            "仅商店变化不得标脏"
        );

        // 同时改模板字段 + 商店字段：仍需标脏并立即下发。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &uri,
            Some(json!({
                "quota_bytes": 5_000,
                "store_visible": true,
                "price_cents": 1_800,
                "store_sort": 2,
                "store_note": "模板+商店",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let expected_version = before.config_version + 1;
        assert_eq!(
            body["config_version"].as_i64(),
            Some(expected_version),
            "模板字段变化必须立即下发：{body}"
        );
        let after = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(after.config_version, expected_version);
        assert!(state.enforcement.has_pending(&server_id));
    }
}
