//! 自助商店：用户端下单 / 兑换，管理端订单 / 兑换码。
//!
//! 所有用户端点只依赖 [`CurrentUser`]，**没有** `user_id` 路径参数或查询参数，
//! 越权在路由层就不存在可指向别人的入口。管理端端点统一 `require_admin`。
//!
//! 契约与错误码见 `docs/STORE.md`。

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::models::Order;
use pierwave_domain::repo;
use pierwave_domain::repo::store as store_repo;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// 订单备注上限（字符）：只是给管理员看的短备注，不做自由文本存储。
pub(crate) const MAX_STORE_NOTE_CHARS: usize = 500;

/// 币种只允许 CNY。字段本身不开放：请求里可以不带，带 `CNY` 也接受，
/// 其它任何值一律 400，避免客户端以为能下 USD 单。
pub(crate) fn validate_currency(currency: Option<&str>) -> AppResult<()> {
    let Some(currency) = currency.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    if currency.eq_ignore_ascii_case("CNY") {
        return Ok(());
    }
    Err(AppError::coded(
        "store.currency_unsupported",
        Some(json!({ "currency": currency })),
        format!("仅支持人民币（CNY），不支持 {currency} / only CNY is supported"),
    ))
}

fn validate_order_status(raw: &str) -> AppResult<String> {
    let status = raw.trim().to_ascii_lowercase();
    if store_repo::ORDER_STATUSES.contains(&status.as_str()) {
        Ok(status)
    } else {
        Err(AppError::coded(
            "order.status_invalid",
            Some(json!({ "status": status, "allowed": store_repo::ORDER_STATUSES })),
            format!(
                "不支持的订单状态：{status}（可选：{}）",
                store_repo::ORDER_STATUSES.join(" / ")
            ),
        ))
    }
}

/// 商店备注：去首尾空白、空串归一成 `None`、限制长度。
pub(crate) fn normalize_store_note(note: Option<String>) -> AppResult<Option<String>> {
    let Some(note) = note else {
        return Ok(None);
    };
    let note = note.trim();
    if note.is_empty() {
        return Ok(None);
    }
    if note.chars().count() > MAX_STORE_NOTE_CHARS {
        return Err(AppError::coded(
            "store.note_too_long",
            Some(json!({ "max": MAX_STORE_NOTE_CHARS })),
            format!("备注不能超过 {MAX_STORE_NOTE_CHARS} 个字符"),
        ));
    }
    Ok(Some(note.to_string()))
}

fn order_conflict(order: &Order, required: &'static str) -> AppError {
    AppError::conflict(
        "order.status_conflict",
        Some(json!({
            "order_id": order.id,
            "current_status": order.status,
            "required_status": required,
        })),
        format!(
            "订单当前状态为 {}，不允许该操作（需要 {}）",
            order.status, required
        ),
    )
}

/// 管理端：`GET /api/v1/orders?status=`（按 created_at 倒序）。
#[derive(Deserialize)]
pub struct OrdersQuery {
    pub status: Option<String>,
}

pub async fn list_orders(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<OrdersQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let status = match query.status.as_deref() {
        Some(status) => Some(validate_order_status(status)?),
        None => None,
    };
    let items = store_repo::list_orders(&state.db.pool, status.as_deref()).await?;
    Ok(Json(json!({ "items": items })))
}

/// 管理端：`POST /api/v1/orders/{id}/mark-paid`（pending → paid）。
pub async fn mark_paid(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    match store_repo::mark_paid(&state.db.pool, &id, repo::now()).await? {
        store_repo::MarkPaidOutcome::Paid(order) => {
            crate::audit::record(
                &state,
                &user.0,
                "order.mark_paid",
                &order.id,
                json!({
                    "user_id": &order.user_id,
                    "package_id": &order.package_id,
                    "amount_cents": order.amount_cents,
                }),
            )
            .await;
            Ok(Json(json!({ "order": order })))
        }
        store_repo::MarkPaidOutcome::NotFound => Err(AppError::not_found(
            "order.not_found",
            Some(json!({ "id": id })),
            "订单不存在 / Order not found",
        )),
        store_repo::MarkPaidOutcome::Conflict(order) => Err(order_conflict(&order, "pending")),
    }
}

/// 管理端取消订单的可选 JSON 请求体。
///
/// `pending` 订单空 body 也可调用（兼容旧客户端）；`paid` 订单必须带
/// `refund_confirmed: true`（已线下退款或无需退款），可带 `refund_note`。
#[derive(Debug, Default, Deserialize)]
pub struct CancelOrderRequest {
    #[serde(default)]
    pub refund_confirmed: bool,
    #[serde(default)]
    pub refund_note: Option<String>,
}

/// 解析可选 JSON body：空 body（含纯空白）一律当默认值，非空才解析。
///
/// 不能用 `Json<T>` / `Option<Json<T>>`：前者会拒绝空 body，后者在带
/// `Content-Type: application/json` 的空 body 上也会 400，破坏 pending 订单
/// 「空 body 也能取消」的兼容性。
fn parse_cancel_body(raw: &[u8]) -> AppResult<CancelOrderRequest> {
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(CancelOrderRequest::default());
    }
    serde_json::from_slice::<CancelOrderRequest>(raw).map_err(|_| {
        AppError::coded(
            "request.invalid_json",
            None,
            "请求体不是合法的 JSON / Request body is not valid JSON",
        )
    })
}

fn instance_missing_error(order: &Order) -> AppError {
    AppError::conflict(
        "order.instance_missing",
        Some(json!({
            "order_id": order.id,
            "user_id": order.user_id,
            "package_id": order.package_id,
            "package_instance_id": order.assigned_package_instance_id,
        })),
        "订单已标记为完成，但关联的套餐实例不存在 / \
         The order is marked fulfilled but its package instance no longer exists",
    )
}

/// 管理端：`POST /api/v1/orders/{id}/cancel`（pending / paid → cancelled）。
///
/// 与用户端取消共用 `CancelOrderOutcome` 的状态机语义：已 cancelled 幂等
/// 返回当前订单且不重复写审计；fulfilled 返回 409；不存在返回 404。
///
/// * `pending`：空 body 也可取消，行为与之前一致（只写 `cancelled_at`）；
/// * `paid`：必须带 `refund_confirmed: true`，否则 409
///   `order.refund_confirmation_required`，订单仍为 paid。确认后写入
///   `cancelled_at` / `refunded_at` / `refund_note` / `refunded_by`，保留
///   `paid_at`；退款在线下完成，本接口只记录确认事实。
pub async fn cancel_order(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    body: Bytes,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let req = parse_cancel_body(&body)?;
    let refund_note = normalize_store_note(req.refund_note)?;
    let refunded_by = user
        .creator_user_id()
        .map(str::to_string)
        .unwrap_or_else(|| user.0.id.clone());
    match store_repo::cancel_order(
        &state.db.pool,
        &id,
        repo::now(),
        store_repo::AdminCancelOptions {
            refund_confirmed: req.refund_confirmed,
            refund_note,
            refunded_by: Some(refunded_by),
        },
    )
    .await?
    {
        store_repo::CancelOrderOutcome::Cancelled(order) => {
            let from_paid = order.refunded_at.is_some();
            let mut detail = json!({
                "user_id": &order.user_id,
                "package_id": &order.package_id,
                "amount_cents": order.amount_cents,
                "from": if from_paid { "paid" } else { "pending" },
                "to": "cancelled",
                "by": "admin",
            });
            if from_paid {
                detail["refunded"] = json!(true);
                detail["refunded_at"] = json!(order.refunded_at);
                detail["refund_note"] = json!(order.refund_note);
                detail["refunded_by"] = json!(order.refunded_by);
            }
            crate::audit::record(
                &state,
                &user.0,
                "order.cancel",
                &order.id,
                detail,
            )
            .await;
            Ok(Json(json!({ "order": order, "already_cancelled": false })))
        }
        store_repo::CancelOrderOutcome::AlreadyCancelled(order) => {
            Ok(Json(json!({ "order": order, "already_cancelled": true })))
        }
        store_repo::CancelOrderOutcome::NotFound => Err(AppError::not_found(
            "order.not_found",
            Some(json!({ "id": id })),
            "订单不存在 / Order not found",
        )),
        store_repo::CancelOrderOutcome::Conflict(order) => {
            Err(order_conflict(&order, "pending|paid"))
        }
        store_repo::CancelOrderOutcome::RefundConfirmationRequired(order) => {
            Err(AppError::conflict(
                "order.refund_confirmation_required",
                Some(json!({
                    "order_id": order.id,
                    "current_status": order.status,
                    "amount_cents": order.amount_cents,
                })),
                "取消已支付订单前，请先确认已线下退款或无需退款 / \
                 Before cancelling a paid order, confirm that the refund was handled offline or is not needed",
            ))
        }
    }
}

/// 管理端：`POST /api/v1/orders/{id}/fulfill`（paid → fulfilled）。
///
/// 幂等：已 fulfilled 时直接返回既有套餐实例，`already_fulfilled=true`，
/// 不会新开卡。未 paid 返回 409。
pub async fn fulfill(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    match store_repo::fulfill_order(&state.db.pool, &id, repo::now()).await? {
        store_repo::FulfillOutcome::Fulfilled {
            order,
            package_instance_id,
        } => {
            let Some(instance) =
                repo::user_packages::find_view_by_id(&state.db.pool, &package_instance_id).await?
            else {
                return Err(instance_missing_error(&order));
            };
            // 新开卡可能让用户从「不可用」变「可用」，与人工绑卡一样标记并立即下发。
            if let Err(error) =
                crate::enforcement::mark_user_servers_dirty(&state, &order.user_id).await
            {
                tracing::error!(%id, error = %error, "订单开通后标记期望态失败");
            }
            crate::audit::record(
                &state,
                &user.0,
                "order.fulfill",
                &order.id,
                json!({
                    "user_id": &order.user_id,
                    "package_id": &order.package_id,
                    "package_instance_id": &package_instance_id,
                    "already_fulfilled": false,
                }),
            )
            .await;
            let confirmation =
                super::desired::write_apply_all_servers(&state, &headers).await?;
            Ok(Json(super::desired::with_write_fields(
                json!({
                    "order": order,
                    "package_instance": instance,
                    "already_fulfilled": false,
                }),
                &confirmation,
            )))
        }
        store_repo::FulfillOutcome::AlreadyFulfilled {
            order,
            package_instance_id,
        } => {
            // 幂等返回也必须保证实例真实存在；事务内已校验，这里再兜底一次
            // 防止「校验后实例被删」的窗口返回 200 + null 实例。
            let Some(instance) =
                repo::user_packages::find_view_by_id(&state.db.pool, &package_instance_id).await?
            else {
                return Err(instance_missing_error(&order));
            };
            Ok(Json(json!({
                "order": order,
                "package_instance": instance,
                "already_fulfilled": true,
            })))
        }
        store_repo::FulfillOutcome::NotFound => Err(AppError::not_found(
            "order.not_found",
            Some(json!({ "id": id })),
            "订单不存在 / Order not found",
        )),
        store_repo::FulfillOutcome::Conflict(order) => Err(order_conflict(&order, "paid")),
        store_repo::FulfillOutcome::MissingPackage(order) => Err(AppError::conflict(
            "order.package_unavailable",
            Some(json!({ "order_id": order.id, "package_id": order.package_id })),
            "订单引用的套餐已不存在，无法开通 / The package referenced by this order no longer exists",
        )),
        store_repo::FulfillOutcome::InstanceMissing(order) => Err(instance_missing_error(&order)),
    }
}

/// 管理端：`POST /api/v1/redeem-codes`。
#[derive(Deserialize)]
pub struct CreateRedeemCodes {
    pub package_id: String,
    pub count: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

pub async fn create_redeem_codes(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateRedeemCodes>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    if !(1..=100).contains(&req.count) {
        return Err(AppError::coded(
            "redeem_code.count_invalid",
            Some(json!({ "min": 1, "max": 100 })),
            "单次生成数量必须在 1-100 之间",
        ));
    }
    let package_id = req.package_id.trim().to_string();
    let now = repo::now();
    if let Some(expires_at) = req.expires_at {
        if expires_at <= now {
            return Err(AppError::coded(
                "redeem_code.expires_at_invalid",
                Some(json!({ "expires_at": expires_at, "now": now })),
                "兑换码有效期必须晚于当前时间",
            ));
        }
    }

    // 兑换码的 created_by 有 `REFERENCES users(id)` 外键：API Token 的合成
    // 身份 id 是 token id，不是用户 id，直接写入会外键失败变成 500。必须用
    // token 属主用户 id；无属主的迁移前旧 token 没有可归属创建者，明确 400。
    let created_by = user.creator_user_id().ok_or_else(|| {
        AppError::coded(
            "redeem_code.creator_missing",
            None,
            "该 API Token 未绑定创建者用户，无法生成兑换码 / \
             This API token has no owner user and cannot create redeem codes",
        )
    })?;
    let (codes, package_name) = match store_repo::create_redeem_codes(
        &state.db.pool,
        &package_id,
        created_by,
        req.count,
        req.expires_at,
        now,
    )
    .await?
    {
        store_repo::CreateRedeemCodesOutcome::Created {
            codes,
            package_name,
        } => (codes, package_name),
        store_repo::CreateRedeemCodesOutcome::PackageNotFound => {
            return Err(AppError::not_found(
                "package.not_found",
                Some(json!({ "id": package_id })),
                "套餐不存在",
            ));
        }
    };
    // 审计只记数量与套餐，不落明文码——明文只在本次响应里出现一次。
    crate::audit::record(
        &state,
        &user.0,
        "redeem_code.create",
        &package_id,
        json!({
            "package_id": &package_id,
            "package_name": &package_name,
            "count": codes.len(),
            "expires_at": req.expires_at,
        }),
    )
    .await;

    Ok(Json(json!({
        "codes": codes,
        "count": codes.len(),
        "package_id": package_id,
        "expires_at": req.expires_at,
    })))
}

/// 管理端：`GET /api/v1/redeem-codes?package_id=&unused=`。
#[derive(Deserialize)]
pub struct RedeemCodesQuery {
    pub package_id: Option<String>,
    /// `true` = 只看未用；`false` = 只看已用；缺省 = 全部。
    pub unused: Option<bool>,
}

pub async fn list_redeem_codes(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<RedeemCodesQuery>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let package_id = query
        .package_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let items = store_repo::list_redeem_codes(&state.db.pool, package_id, query.unused).await?;
    Ok(Json(json!({ "items": items })))
}

/// 管理端：`POST /api/v1/redeem-codes/{code}/revoke`。
///
/// 只作废尚未使用、尚未作废的兑换码；已兑换的码返回明确 400。
pub async fn revoke_redeem_code(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(code): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    match store_repo::revoke_redeem_code(&state.db.pool, &code, repo::now()).await? {
        store_repo::RevokeRedeemOutcome::Revoked => {
            // 审计不落明文码：只记录脱敏末尾 4 位与稳定指纹（同尾号仍可区分，
            // 且 120 bit 随机码无法从指纹反推）。target 也用脱敏标识。
            let code_last4 = pierwave_domain::redeem_code::last4(&code);
            let code_hash = pierwave_domain::redeem_code::fingerprint(&code);
            let target = format!("redeem_code:****{code_last4}");
            crate::audit::record(
                &state,
                &user.0,
                "redeem_code.revoke",
                &target,
                json!({
                    "revoked": true,
                    "code_last4": code_last4,
                    "code_hash": code_hash,
                }),
            )
            .await;
            Ok(Json(json!({ "ok": true, "revoked": true })))
        }
        // 重复点击幂等：已经作废的码仍返回成功，不报 500。
        store_repo::RevokeRedeemOutcome::AlreadyRevoked => {
            Ok(Json(json!({ "ok": true, "already_revoked": true })))
        }
        store_repo::RevokeRedeemOutcome::Used => Err(AppError::coded(
            "redeem_code.used",
            None,
            "该兑换码已被使用，不能作废 / This redeem code has already been used and cannot be revoked",
        )),
        store_repo::RevokeRedeemOutcome::NotFound => Err(AppError::not_found(
            "redeem_code.not_found",
            None,
            "兑换码不存在 / Redeem code not found",
        )),
    }
}

/// 用户端：`GET /api/v1/me/store`。
///
/// 只返回 `store_visible = 1 AND price_cents > 0` 的套餐，按
/// `store_sort DESC, price_cents ASC`。
pub async fn me_store(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    let now = repo::now();
    let rows = repo::packages::list_store(&state.db.pool).await?;
    let packages: Vec<Value> = rows
        .iter()
        .map(|package| {
            json!({
                "id": &package.id,
                "name": &package.name,
                "price_cents": package.price_cents,
                "currency": "CNY",
                "period_days": package.period_days,
                "quota_bytes": package.quota_bytes,
                "speed_limit_kbps": package.speed_limit_kbps,
                "forward_limit": package.forward_limit,
                "chain_limit": package.chain_limit,
                "store_note": &package.store_note,
            })
        })
        .collect();
    let current_package_ids =
        store_repo::current_package_ids(&state.db.pool, &user.0.id, now).await?;
    let pending_orders =
        store_repo::list_pending_orders_by_user(&state.db.pool, &user.0.id).await?;
    Ok(Json(json!({
        "packages": packages,
        "current_package_ids": current_package_ids,
        "pending_orders": pending_orders,
    })))
}

/// 用户端：`POST /api/v1/me/store/orders`。
#[derive(Deserialize)]
pub struct CreateStoreOrder {
    pub package_id: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub currency: Option<String>,
    /// 用户确认的下单价格（分）；与事务内当前价格不一致时返回 409
    /// `store.price_changed`。缺省 = 旧客户端兼容，不做价格确认。
    #[serde(default)]
    pub expected_price_cents: Option<i64>,
}

pub async fn me_create_order(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateStoreOrder>,
) -> AppResult<Json<Value>> {
    validate_currency(req.currency.as_deref())?;
    let note = normalize_store_note(req.note)?;
    let package_id = req.package_id.trim().to_string();
    // 套餐可见性、价格、条款快照与写入都在仓储的同一个 BEGIN IMMEDIATE
    // 事务里完成：与删除套餐的引用检查串行化，不会留下引用已删套餐的订单。
    let unavailable = || {
        AppError::not_found(
            "store.package_unavailable",
            Some(json!({ "package_id": &package_id })),
            "该套餐未上架或已下架 / This package is not available in the store",
        )
    };
    match store_repo::create_pending_order(
        &state.db.pool,
        &user.0.id,
        &package_id,
        note.as_deref(),
        req.expected_price_cents,
    )
    .await?
    {
        store_repo::CreateOrderOutcome::Created(order) => Ok(Json(json!({ "order": order }))),
        store_repo::CreateOrderOutcome::Duplicate(order) => {
            let params = json!({ "order_id": &order.id, "order": &order });
            Err(AppError::conflict(
                "store.duplicate_pending",
                Some(params),
                "你已有该套餐的进行中订单，请等待管理员确认/开通，或取消旧订单（仅待支付订单可取消） / \
                 You already have an order for this package in progress; wait for an administrator \
                 to confirm or activate it, or cancel the old pending order",
            ))
        }
        store_repo::CreateOrderOutcome::PackageUnavailable => Err(unavailable()),
        store_repo::CreateOrderOutcome::PriceChanged {
            package_id: changed_package_id,
            current_price_cents,
            current_name,
        } => Err(AppError::conflict(
            "store.price_changed",
            Some(json!({
                "package_id": changed_package_id,
                "current_price_cents": current_price_cents,
                "current_name": current_name,
            })),
            "套餐价格已更新，请确认新价格后重新提交 / \
             The package price has changed; review the new price and submit again",
        )),
        store_repo::CreateOrderOutcome::NoUsableNodes => Err(AppError::conflict(
            "store.package_no_nodes",
            Some(json!({ "package_id": &package_id })),
            "该套餐当前没有可用节点，暂时无法下单 / \
             This package has no usable nodes and cannot be ordered right now",
        )),
    }
}

/// 用户端：`GET /api/v1/me/store/orders`（自己的全部订单）。
pub async fn me_orders(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    let items = store_repo::list_orders_by_user(&state.db.pool, &user.0.id).await?;
    Ok(Json(json!({ "items": items })))
}

/// 用户端：`POST /api/v1/me/store/orders/{id}/cancel`（pending → cancelled）。
///
/// 幂等：已 cancelled 直接返回当前订单并带 `already_cancelled = true`，
/// 不重复写 `cancelled_at`；paid / fulfilled 返回 409；不存在或不属于本人
/// 统一 404 `order.not_found`（不泄露别人的订单是否存在）。
///
/// 取消只释放 pending 的唯一索引，不改套餐实例 / 订阅；用户可再对同套餐下单。
pub async fn me_cancel_order(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    match store_repo::cancel_order_by_user(&state.db.pool, &id, &user.0.id, repo::now()).await? {
        store_repo::CancelOrderOutcome::Cancelled(order) => {
            crate::audit::record(
                &state,
                &user.0,
                "order.cancel",
                &order.id,
                json!({
                    "user_id": &order.user_id,
                    "package_id": &order.package_id,
                    "amount_cents": order.amount_cents,
                    "from": "pending",
                    "to": "cancelled",
                }),
            )
            .await;
            Ok(Json(json!({ "order": order, "already_cancelled": false })))
        }
        store_repo::CancelOrderOutcome::AlreadyCancelled(order) => {
            Ok(Json(json!({ "order": order, "already_cancelled": true })))
        }
        store_repo::CancelOrderOutcome::NotFound => Err(AppError::not_found(
            "order.not_found",
            Some(json!({ "id": id })),
            "订单不存在 / Order not found",
        )),
        store_repo::CancelOrderOutcome::Conflict(order) => Err(order_conflict(&order, "pending")),
        // 用户自助取消只接受 pending，不会走到退款确认分支；保留兜底映射。
        store_repo::CancelOrderOutcome::RefundConfirmationRequired(order) => {
            Err(order_conflict(&order, "pending"))
        }
    }
}

/// 用户端：`POST /api/v1/me/store/redeem`。
#[derive(Deserialize)]
pub struct RedeemRequest {
    pub code: String,
    #[serde(default)]
    pub currency: Option<String>,
}

pub async fn me_redeem(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<RedeemRequest>,
) -> AppResult<Json<Value>> {
    validate_currency(req.currency.as_deref())?;
    match store_repo::redeem(&state.db.pool, &user.0.id, &req.code, repo::now()).await? {
        store_repo::RedeemOutcome::Redeemed(redeemed) => {
            // 审计只记录脱敏后缀，不落完整明文码；target 用本次生成的订单 id，
            // 与订单记录互相可追溯。
            crate::audit::record(
                &state,
                &user.0,
                "redeem_code.redeem",
                &redeemed.order_id,
                json!({
                    "user_id": &user.0.id,
                    "package_id": &redeemed.package_id,
                    "package_name": &redeemed.package_name,
                    "package_instance_id": &redeemed.package_instance_id,
                    "order_id": &redeemed.order_id,
                    "code_last4": &redeemed.code_last4,
                    "expires_at": redeemed.expires_at,
                    "period_days": redeemed.period_days,
                    "stacked": redeemed.stacked,
                }),
            )
            .await;
            if let Err(error) =
                crate::enforcement::mark_user_servers_dirty(&state, &user.0.id).await
            {
                tracing::error!(error = %error, "兑换码开通后标记期望态失败");
            }
            let confirmation = super::desired::write_apply_all_servers(&state, &headers).await?;
            Ok(Json(super::desired::with_write_fields(
                json!({
                    "package_instance_id": redeemed.package_instance_id,
                    "order_id": redeemed.order_id,
                    "code_last4": redeemed.code_last4,
                    "package_name": redeemed.package_name,
                    "expires_at": redeemed.expires_at,
                    "period_days": redeemed.period_days,
                    "stacked": redeemed.stacked,
                }),
                &confirmation,
            )))
        }
        store_repo::RedeemOutcome::Invalid(reason) => {
            // 只在服务端日志区分不存在 / 已用 / 过期 / 套餐已删；响应统一，
            // 且不记录明文码，避免日志本身成为撞码字典。
            tracing::info!(
                user_id = %user.0.id,
                reason,
                "兑换码兑换失败"
            );
            Err(AppError::coded(
                "store.redeem_invalid",
                None,
                "兑换码无效或不可用 / Invalid or unavailable redeem code",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use pierwave_domain::models::{aggregate_quota, Package, Patch};
    use pierwave_domain::repo::packages::{self, NewPackage, StoreUpdate, UpdatePackage};
    use pierwave_domain::repo::user_packages;
    use pierwave_domain::Db;

    struct Ctx {
        app: Router,
        state: AppState,
        admin_cookie: String,
        alice_cookie: String,
        bob_cookie: String,
        alice_id: String,
        bob_id: String,
        node_id: String,
    }

    async fn make_user(state: &AppState, username: &str, role: &str) -> (String, String) {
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
        let (token, _) = repo::sessions::create(&state.db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        (user.id, format!("{}={token}", crate::auth::SESSION_COOKIE))
    }

    async fn setup() -> Ctx {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        let (_admin_id, admin_cookie) = make_user(&state, "admin", "admin").await;
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        // 下单要求套餐当前有可用节点（默认范围 = 系统全部节点）；先建一台
        // 服务器与一个节点，让既有商店用例保持有效。
        let (server, _) =
            repo::servers::create(&state.db.pool, "hk-fixture", "203.0.113.10", "external")
                .await
                .unwrap();
        let node = repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("fixture-node".into()),
                name: "fixture-node".into(),
                protocol: "trojan".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 8443,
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
        Ctx {
            app,
            state,
            admin_cookie,
            alice_cookie,
            bob_cookie,
            alice_id,
            bob_id,
            node_id: node.id,
        }
    }

    async fn make_package(
        state: &AppState,
        name: &str,
        period_days: Option<i64>,
        price_cents: Option<i64>,
        store_sort: i64,
        store_visible: bool,
        store_note: Option<&str>,
    ) -> Package {
        let package = packages::create(
            &state.db.pool,
            NewPackage {
                name: name.into(),
                quota_bytes: Some(10_000),
                period_days,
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
        packages::set_store(
            &state.db.pool,
            &package.id,
            StoreUpdate {
                store_visible,
                price_cents,
                store_sort,
                store_note: store_note.map(str::to_string),
            },
        )
        .await
        .unwrap()
        .unwrap()
    }

    async fn make_package_terms(
        state: &AppState,
        name: &str,
        quota_bytes: Option<i64>,
        period_days: Option<i64>,
        speed_limit_kbps: Option<i64>,
        price_cents: Option<i64>,
    ) -> Package {
        let package = packages::create(
            &state.db.pool,
            NewPackage {
                name: name.into(),
                quota_bytes,
                period_days,
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps,
                rule_template_id: None,
                subscription_template_id: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        packages::set_store(
            &state.db.pool,
            &package.id,
            StoreUpdate {
                store_visible: price_cents.is_some(),
                price_cents,
                store_sort: 0,
                store_note: None,
            },
        )
        .await
        .unwrap()
        .unwrap()
    }

    async fn create_paid_order(ctx: &Ctx, package_id: &str) -> String {
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        order_id
    }

    async fn fulfill_order(ctx: &Ctx, order_id: &str) -> Value {
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn bind_package(state: &AppState, user_id: &str, package_id: &str) -> String {
        let package = packages::find_by_id(&state.db.pool, package_id)
            .await
            .unwrap()
            .unwrap();
        user_packages::create(
            &state.db.pool,
            user_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
        .id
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

    async fn request_bearer(
        app: &Router,
        token: &str,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"));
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

    async fn generate_codes(ctx: &Ctx, package_id: &str, count: i64) -> Vec<String> {
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": package_id, "count": count })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "生成兑换码失败：{body}");
        body["codes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|code| code.as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn store_listing_filters_and_sorts_and_exposes_current_state() {
        let ctx = setup().await;
        let a = make_package(
            &ctx.state,
            "A",
            Some(30),
            Some(1000),
            0,
            true,
            Some("note-a"),
        )
        .await;
        let b = make_package(&ctx.state, "B", Some(30), Some(500), 0, true, None).await;
        let c = make_package(&ctx.state, "C", Some(30), Some(800), 10, true, None).await;
        let hidden = make_package(&ctx.state, "隐藏", Some(30), Some(100), 99, false, None).await;
        // 直接绕过接口层制造「标为可见但价格 0」的脏数据，列表必须继续过滤。
        let zero = make_package(&ctx.state, "零价", Some(30), Some(1), 100, true, None).await;
        packages::set_store(
            &ctx.state.db.pool,
            &zero.id,
            StoreUpdate {
                store_visible: true,
                price_cents: Some(0),
                store_sort: 100,
                store_note: None,
            },
        )
        .await
        .unwrap();

        bind_package(&ctx.state, &ctx.alice_id, &a.id).await;

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": b.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let ids: Vec<&str> = body["packages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        // store_sort DESC, price ASC: C(10) > B(500) > A(1000)。
        assert_eq!(ids, vec![c.id.as_str(), b.id.as_str(), a.id.as_str()]);
        assert!(!ids.contains(&hidden.id.as_str()));
        assert!(!ids.contains(&zero.id.as_str()));

        let first = &body["packages"][0];
        assert_eq!(first["name"], "C");
        assert_eq!(first["price_cents"], 800);
        assert_eq!(first["currency"], "CNY");
        assert_eq!(first["period_days"], 30);
        assert_eq!(first["quota_bytes"], 10_000);
        assert!(first["speed_limit_kbps"].is_null());
        assert_eq!(first["forward_limit"], 0);
        assert_eq!(first["chain_limit"], 0);
        assert!(first["store_note"].is_null());

        assert_eq!(body["current_package_ids"], json!([a.id.clone()]));
        assert_eq!(body["pending_orders"].as_array().unwrap().len(), 1);
        assert_eq!(body["pending_orders"][0]["package_id"], b.id);
        assert_eq!(body["pending_orders"][0]["status"], "pending");
    }

    #[tokio::test]
    async fn create_order_snapshots_server_price_and_rejects_duplicate() {
        let ctx = setup().await;
        let package =
            make_package(&ctx.state, "标准套餐", Some(30), Some(1500), 0, true, None).await;
        let hidden =
            make_package(&ctx.state, "下架套餐", Some(30), Some(900), 0, false, None).await;

        // 客户端传 amount_cents=1 也不会生效：金额只认服务端套餐价格。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({
                "package_id": package.id,
                "note": "  请尽快处理  ",
                "amount_cents": 1,
                "currency": "CNY",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order = &body["order"];
        assert_eq!(order["package_name_snapshot"], "标准套餐");
        assert_eq!(order["amount_cents"], 1500);
        assert_eq!(order["currency"], "CNY");
        assert_eq!(order["status"], "pending");
        assert_eq!(order["provider"], "manual");
        assert_eq!(order["note"], "请尽快处理");
        assert!(order["paid_at"].is_null());
        assert!(order["fulfilled_at"].is_null());
        assert!(order["assigned_package_instance_id"].is_null());
        let order_id = order["id"].as_str().unwrap().to_string();

        // 重复 pending：409 并把已有订单带回。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["code"], "store.duplicate_pending");
        assert_eq!(body["params"]["order"]["id"], order_id);

        // 下架 / 不存在 / 非 CNY 都不允许下单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": hidden.id })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "store.package_unavailable");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": "missing" })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "store.package_unavailable");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id, "currency": "USD" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.currency_unsupported");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id, "note": "x".repeat(501) })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.note_too_long");
    }

    #[tokio::test]
    async fn cancel_order_is_scoped_idempotent_and_frees_the_pending_slot() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();

        // 非本人（Bob）取消 Alice 的订单：404，且不能改变订单状态。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "order.not_found");
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(body["items"][0]["status"], "pending");

        // 本人取消：pending → cancelled，写入 cancelled_at。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "cancelled");
        assert_eq!(body["already_cancelled"], false);
        let cancelled_at = body["order"]["cancelled_at"].as_i64().unwrap();

        // 订单列表保留 cancelled；待支付列表 / 商店快照不再包含它。
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], order_id);
        assert_eq!(items[0]["status"], "cancelled");
        assert_eq!(items[0]["cancelled_at"], cancelled_at);
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store",
            None,
        )
        .await;
        assert!(body["pending_orders"].as_array().unwrap().is_empty());

        // 管理端订单列表仍能看到 cancelled（至少列表可看）。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            "/api/v1/orders?status=cancelled",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == order_id));

        // 重复取消幂等：200 + already_cancelled，cancelled_at 不变，也不重复审计。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "cancelled");
        assert_eq!(body["order"]["cancelled_at"], cancelled_at);
        assert_eq!(body["already_cancelled"], true);
        let audit_entries = repo::audit::list(&ctx.state.db.pool, 50).await.unwrap();
        assert_eq!(
            audit_entries
                .iter()
                .filter(|entry| entry.action == "order.cancel"
                    && entry.target.as_deref() == Some(order_id.as_str()))
                .count(),
            1,
            "重复取消不得重复写审计"
        );

        // cancelled 是终态：管理端不能再把它标记为已支付。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.status_conflict");

        // 取消释放了 pending 唯一索引：同套餐可以再次创建 pending 订单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "pending");
        assert_ne!(body["order"]["id"], order_id);

        // 不存在的订单同样是 404 order.not_found。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders/missing/cancel",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "order.not_found");
    }

    #[tokio::test]
    async fn admin_can_cancel_a_pending_order_with_member_semantics_and_audit() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();

        // 普通用户不能调用管理端取消（统一 403 / 无权限错误）。
        let (status, _) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // 管理端取消：pending → cancelled，并写入 cancelled_at。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "cancelled");
        assert_eq!(body["already_cancelled"], false);
        let cancelled_at = body["order"]["cancelled_at"].as_i64().unwrap();
        assert!(cancelled_at > 0);

        // 重复取消：幂等 200，cancelled_at 不变，且不重复写审计。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["cancelled_at"], cancelled_at);
        assert_eq!(body["already_cancelled"], true);
        let entries = repo::audit::list(&ctx.state.db.pool, 50).await.unwrap();
        let cancel_entries: Vec<_> = entries
            .iter()
            .filter(|entry| {
                entry.action == "order.cancel" && entry.target.as_deref() == Some(order_id.as_str())
            })
            .collect();
        assert_eq!(cancel_entries.len(), 1, "管理端重复取消不得重复写审计");
        let detail = cancel_entries[0]
            .detail
            .as_ref()
            .expect("审计 detail 应存在");
        assert_eq!(detail["by"], "admin");
        assert_eq!(detail["from"], "pending");
        assert_eq!(detail["to"], "cancelled");

        // 取消释放 pending 唯一索引：用户可再次对同套餐下单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "pending");

        // paid（未 fulfilled）允许管理员取消：只改订单状态，不动套餐实例。
        let next_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{next_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let paid_at = body["order"]["paid_at"].as_i64().unwrap();
        // 未确认退款直接取消 paid：409，订单仍是 paid、不写任何退款字段。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{next_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.refund_confirmation_required", "{body}");
        assert_eq!(body["params"]["order_id"], next_id.as_str(), "{body}");
        let (_, me_body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        let still_paid = me_body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == next_id.as_str())
            .expect("订单仍在本人列表中");
        assert_eq!(still_paid["status"], "paid", "{still_paid}");
        assert!(still_paid["refunded_at"].is_null(), "{still_paid}");
        assert!(still_paid["refund_note"].is_null(), "{still_paid}");

        // 确认退款（备注去首尾空白）后取消成功。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{next_id}/cancel"),
            Some(json!({ "refund_confirmed": true, "refund_note": "  微信退款  " })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "cancelled");
        assert_eq!(body["already_cancelled"], false);
        let paid_cancelled_at = body["order"]["cancelled_at"].as_i64().unwrap();
        assert!(paid_cancelled_at > 0);
        let refunded_at = body["order"]["refunded_at"]
            .as_i64()
            .expect("paid 取消必须写入 refunded_at");
        assert!(refunded_at > 0);
        assert_eq!(body["order"]["refund_note"], "微信退款");
        assert!(
            body["order"]["refunded_by"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
            "paid 取消必须记录 refunded_by：{body}"
        );
        assert_eq!(
            body["order"]["paid_at"], paid_at,
            "取消 paid 订单要保留 paid_at，不抹账"
        );

        // 会员订单列表同样带出退款字段（模型序列化）。
        let (_, me_body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        let refunded_order = me_body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == next_id.as_str())
            .expect("已退款订单仍在本人列表中");
        assert_eq!(refunded_order["status"], "cancelled");
        assert_eq!(refunded_order["refunded_at"], refunded_at);
        assert_eq!(refunded_order["refund_note"], "微信退款");

        // 重复取消仍是既有契约的幂等 200：即使不确认退款也不改字段、不重复写审计。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{next_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["already_cancelled"], true);
        assert_eq!(body["order"]["cancelled_at"], paid_cancelled_at);
        assert_eq!(body["order"]["refunded_at"], refunded_at);
        assert_eq!(body["order"]["refund_note"], "微信退款");
        let entries = repo::audit::list(&ctx.state.db.pool, 50).await.unwrap();
        let next_cancel_entries: Vec<_> = entries
            .iter()
            .filter(|entry| {
                entry.action == "order.cancel" && entry.target.as_deref() == Some(next_id.as_str())
            })
            .collect();
        assert_eq!(
            next_cancel_entries.len(),
            1,
            "重复取消 paid 订单不得重复写审计"
        );
        assert_eq!(
            next_cancel_entries[0].detail.as_ref().unwrap()["from"],
            "paid"
        );
        let refund_detail = next_cancel_entries[0]
            .detail
            .as_ref()
            .expect("审计 detail 应存在");
        assert_eq!(refund_detail["refunded"], true);
        assert_eq!(refund_detail["refunded_at"], refunded_at);
        assert_eq!(refund_detail["refund_note"], "微信退款");
        assert_eq!(
            refund_detail["refunded_by"], body["order"]["refunded_by"],
            "审计与订单记录同一个退款确认人"
        );
        assert_eq!(refund_detail["by"], "admin");

        // fulfilled 才是终态：管理员也不能取消（409），订单本身不被改动。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let fulfilled_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{fulfilled_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{fulfilled_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{fulfilled_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.status_conflict");
        assert_eq!(body["params"]["current_status"], "fulfilled");
        assert_eq!(body["params"]["required_status"], "pending|paid");
        let fulfilled = repo::store::find_order(&ctx.state.db.pool, &fulfilled_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fulfilled.status, "fulfilled");
        assert!(fulfilled.cancelled_at.is_none());

        // 不存在的订单 404 order.not_found。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/orders/missing/cancel",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "order.not_found");
    }

    #[tokio::test]
    async fn paid_and_fulfilled_orders_cannot_be_cancelled() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();

        // pending → paid 后，用户不能再取消。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.status_conflict");
        assert_eq!(body["params"]["current_status"], "paid");
        assert_eq!(body["params"]["required_status"], "pending");

        // paid → fulfilled 后同样拒绝。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.status_conflict");
        assert_eq!(body["params"]["current_status"], "fulfilled");

        // 状态没有被取消请求改动。
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(body["items"][0]["status"], "fulfilled");
        assert!(body["items"][0]["cancelled_at"].is_null());
    }

    #[tokio::test]
    async fn order_transitions_are_strict_and_fulfill_is_idempotent() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();

        // pending 不能直接 fulfill。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.status_conflict");
        assert_eq!(body["params"]["required_status"], "paid");

        // pending → paid。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "paid");
        assert!(!body["order"]["paid_at"].is_null());

        // 重复 mark-paid 不是幂等：严格迁移只允许 pending → paid。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["code"], "order.status_conflict");

        // 管理端按状态筛选；非法状态 400。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            "/api/v1/orders?status=paid",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == order_id));
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            "/api/v1/orders?status=unknown",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "order.status_invalid");

        // paid → fulfilled：创建实例并写入 assigned id。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "fulfilled");
        assert_eq!(body["already_fulfilled"], false);
        let instance_id = body["order"]["assigned_package_instance_id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(body["package_instance"]["id"], instance_id);
        assert_eq!(body["package_instance"]["package_id"], package.id);
        assert_eq!(body["package_instance"]["status"], "active");
        assert!(!body["package_instance"]["expires_at"].is_null());
        assert!(!body["order"]["fulfilled_at"].is_null());

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1);

        // 重复 fulfill 幂等：同一个实例，不会开出第二张卡。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["already_fulfilled"], true);
        assert_eq!(body["package_instance"]["id"], instance_id);
        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1, "幂等 fulfill 不得创建第二个实例");

        // fulfilled 之后不能再 mark-paid。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["code"], "order.status_conflict");

        // 不存在的订单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/orders/missing/fulfill",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "order.not_found");
    }

    #[tokio::test]
    async fn redeem_codes_generate_once_and_are_case_insensitive() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "周卡", Some(7), Some(700), 0, true, None).await;
        let codes = generate_codes(&ctx, &package.id, 3).await;
        assert_eq!(codes.len(), 3);
        let mut unique = std::collections::HashSet::new();
        for code in &codes {
            assert!(
                (16..=24).contains(&code.len()),
                "兑换码长度必须在 16-24：{code}"
            );
            assert_eq!(*code, code.to_ascii_uppercase());
            assert!(code
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || (b'2'..=b'7').contains(&byte)));
            assert!(unique.insert(code.clone()), "兑换码不能重复：{code}");
        }

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}&unused=true", package.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"].as_array().unwrap().len(), 3);

        let messy = format!("  {}  ", codes[0].to_ascii_lowercase());
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": messy })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package_name"], "周卡");
        assert_eq!(body["period_days"], 7);
        assert!(!body["expires_at"].is_null());
        assert_eq!(body["stacked"], false);
        let instance_id = body["package_instance_id"].as_str().unwrap();

        // 同一码第二次无效。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": codes[0] })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.redeem_invalid");

        // used 过滤器：未用 2，已用 1，且已用行能拿到码本身（管理员可见）。
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}&unused=true", package.id),
            None,
        )
        .await;
        assert_eq!(body["items"].as_array().unwrap().len(), 2);
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!(
                "/api/v1/redeem-codes?package_id={}&unused=false",
                package.id
            ),
            None,
        )
        .await;
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["code"], codes[0]);
        assert_eq!(body["items"][0]["used_by"], ctx.alice_id);
        assert!(!body["items"][0]["used_at"].is_null());

        // 兑换产生一条 provider=redeem / amount=0 / fulfilled 的订单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let orders = body["items"].as_array().unwrap();
        assert_eq!(orders.len(), 1);
        assert_eq!(orders[0]["provider"], "redeem");
        assert_eq!(orders[0]["status"], "fulfilled");
        assert_eq!(orders[0]["amount_cents"], 0);
        assert_eq!(orders[0]["assigned_package_instance_id"], instance_id);

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].status, "active");
    }

    /// 兑换码作废：作废后不可兑换、从未使用列表消失、保留 revoked_at；
    /// 重复作废幂等，已使用的码拒绝作废；未用码阻止删除套餐模板，作废后放行。
    #[tokio::test]
    async fn redeem_codes_can_be_revoked_and_block_template_deletion() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "周卡", Some(7), Some(700), 0, true, None).await;
        let codes = generate_codes(&ctx, &package.id, 3).await;

        // alice 先用掉第一个。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": codes[0] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 作废一个未用码。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/redeem-codes/{}/revoke", codes[1]),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["revoked"], true);
        // 重复作废幂等。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/redeem-codes/{}/revoke", codes[1]),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["already_revoked"], true);

        // 未用列表只剩 codes[2]；全部列表里 codes[1] 带 revoked_at。
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}&unused=true", package.id),
            None,
        )
        .await;
        assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");
        assert_eq!(body["items"][0]["code"], codes[2]);
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}", package.id),
            None,
        )
        .await;
        let revoked = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["code"] == codes[1].as_str())
            .unwrap();
        assert!(!revoked["revoked_at"].is_null(), "{body}");
        assert!(revoked["used_at"].is_null(), "{body}");

        // 作废码无法兑换；已使用的码不能作废。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": codes[1] })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "store.redeem_invalid");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/redeem-codes/{}/revoke", codes[0]),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "redeem_code.used");

        // 该套餐还有 alice 的 active 实例，删除仍按有效实例阻止。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", package.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.in_use", "{body}");

        // 单独一张无实例的模板：有未用码阻止删除，作废后即可删除。
        let clean = make_package(&ctx.state, "一次性", Some(1), Some(100), 0, true, None).await;
        let one = generate_codes(&ctx, &clean.id, 1).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", clean.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.open_redeem_codes", "{body}");
        assert_eq!(body["params"]["count"], 1, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/redeem-codes/{}/revoke", one[0]),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", clean.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 已过期的未用码不会阻止删除（不需要为历史过期码逐条作废）。
        let old = make_package(&ctx.state, "过期码", Some(1), Some(100), 0, true, None).await;
        let repo::store::CreateRedeemCodesOutcome::Created { .. } =
            repo::store::create_redeem_codes(
                &ctx.state.db.pool,
                &old.id,
                &ctx.alice_id,
                1,
                Some(repo::now() - 1),
                repo::now() - 10,
            )
            .await
            .unwrap()
        else {
            panic!("套餐存在时必须能生成兑换码");
        };
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", old.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    #[tokio::test]
    async fn redeem_invalid_cases_share_one_error() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "周卡", Some(7), Some(700), 0, true, None).await;
        let now = repo::now();
        let repo::store::CreateRedeemCodesOutcome::Created { mut codes, .. } =
            repo::store::create_redeem_codes(
                &ctx.state.db.pool,
                &package.id,
                &ctx.alice_id,
                1,
                Some(now - 1),
                now,
            )
            .await
            .unwrap()
        else {
            panic!("套餐存在时必须能生成兑换码");
        };
        let expired = codes.remove(0);
        let unknown = pierwave_domain::redeem_code::generate();
        let malformed = "not-a-code".to_string();

        let mut messages = Vec::new();
        for code in [expired, unknown, malformed] {
            let (status, body) = request(
                &ctx.app,
                Some(&ctx.alice_cookie),
                Method::POST,
                "/api/v1/me/store/redeem",
                Some(json!({ "code": code })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "store.redeem_invalid");
            messages.push(body["error"].as_str().unwrap().to_string());
        }
        assert_eq!(messages[0], messages[1], "不存在与已过期必须返回同一条文案");
        assert_eq!(messages[1], messages[2], "格式非法也不能暴露差异");

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert!(views.is_empty(), "失败兑换不能开卡");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn redeem_code_can_only_be_used_once_under_concurrency() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "并发卡", Some(30), Some(1000), 0, true, None).await;
        let code = generate_codes(&ctx, &package.id, 1).await.remove(0);

        let mut handles = Vec::new();
        for _ in 0..8 {
            let app = ctx.app.clone();
            let cookie = ctx.alice_cookie.clone();
            let code = code.clone();
            handles.push(tokio::spawn(async move {
                request(
                    &app,
                    Some(&cookie),
                    Method::POST,
                    "/api/v1/me/store/redeem",
                    Some(json!({ "code": code })),
                )
                .await
            }));
        }
        let mut ok = 0;
        let mut invalid = 0;
        for handle in handles {
            let (status, body) = handle.await.unwrap();
            match status {
                StatusCode::OK => ok += 1,
                StatusCode::BAD_REQUEST => {
                    assert_eq!(body["code"], "store.redeem_invalid");
                    invalid += 1;
                }
                other => panic!("并发兑换出现意外状态 {other}: {body}"),
            }
        }
        assert_eq!(ok, 1, "同一兑换码只能成功一次");
        assert_eq!(invalid, 7);

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1, "并发兑换也只能开一张卡");
    }

    #[tokio::test]
    async fn redeeming_while_having_an_active_package_stacks() {
        let ctx = setup().await;
        let first = make_package(&ctx.state, "现有套餐", Some(30), Some(1000), 0, true, None).await;
        let second = make_package(&ctx.state, "新套餐", Some(15), Some(500), 0, true, None).await;
        bind_package(&ctx.state, &ctx.alice_id, &first.id).await;
        let code = generate_codes(&ctx, &second.id, 1).await.remove(0);

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["stacked"], true);
        assert_eq!(body["period_days"], 15);

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 2, "新套餐必须与既有实例并存");
        let package_ids: std::collections::HashSet<_> =
            views.iter().map(|view| view.package_id.as_str()).collect();
        assert!(package_ids.contains(first.id.as_str()));
        assert!(package_ids.contains(second.id.as_str()));

        let (_, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store",
            None,
        )
        .await;
        let current: Vec<&str> = body["current_package_ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap())
            .collect();
        assert!(current.contains(&first.id.as_str()));
        assert!(current.contains(&second.id.as_str()));
    }

    #[tokio::test]
    async fn store_endpoints_are_scoped_to_the_session_user() {
        let ctx = setup().await;
        let package =
            make_package(&ctx.state, "共享套餐", Some(30), Some(1000), 0, true, None).await;

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let alice_order_id = body["order"]["id"].as_str().unwrap().to_string();

        // Alice 只能看到自己的订单。
        let (_, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(body["items"].as_array().unwrap().is_empty());

        // 另一个用户对同一套餐下单不算 duplicate。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let bob_order_id = body["order"]["id"].as_str().unwrap();
        assert_ne!(bob_order_id, alice_order_id);

        let (_, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        let bob_orders = body["items"].as_array().unwrap();
        assert_eq!(bob_orders.len(), 1);
        assert_eq!(bob_orders[0]["id"], bob_order_id);
        assert_eq!(bob_orders[0]["user_id"], ctx.bob_id);

        // 兑换码也是 per-user：Alice 用掉后 Bob 不能再用。
        let code = generate_codes(&ctx, &package.id, 1).await.remove(0);
        let (status, _) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "store.redeem_invalid");

        // 管理端接口普通用户不可访问。
        let (status, _) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn redeem_code_generation_validates_input() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "套餐", Some(30), Some(100), 0, true, None).await;

        for count in [0, 101] {
            let (status, body) = request(
                &ctx.app,
                Some(&ctx.admin_cookie),
                Method::POST,
                "/api/v1/redeem-codes",
                Some(json!({ "package_id": package.id, "count": count })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["code"], "redeem_code.count_invalid");
        }

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({
                "package_id": package.id,
                "count": 1,
                "expires_at": repo::now() - 1,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "redeem_code.expires_at_invalid");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": "missing", "count": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "package.not_found");

        let (status, _) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": package.id, "count": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    #[tokio::test]
    async fn fulfilling_an_order_applies_desired_immediately() {
        let ctx = setup().await;
        let (server, _) =
            repo::servers::create(&ctx.state.db.pool, "hk-store", "203.0.113.11", "external")
                .await
                .unwrap();
        repo::nodes::create(
            &ctx.state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("trojan-store".into()),
                name: "trojan-store".into(),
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
        let package =
            make_package(&ctx.state, "履约月卡", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["apply_pending"], true,
            "无 Agent ACK 应明确 pending：{body}"
        );
        let version = body["config_version"]
            .as_i64()
            .expect("履约必须返回 config_version");
        let snapshot = repo::desired::get(&ctx.state.db.pool, &server.id)
            .await
            .unwrap()
            .expect("履约后必须立即下发期望态");
        assert_eq!(snapshot.config_version, version);
        assert_eq!(
            snapshot.granted_user_ids().unwrap(),
            vec![ctx.alice_id.clone()]
        );
    }

    /// 兑换码 / 订单履约写库成功后，Agent 应用失败也必须返回 200 +
    /// applied=false + 失败服务器列表；兑换码只消费一次（前端的 502 重试
    /// 不再发生），且 port_preflight 这类确定性失败不进入自动重试。
    #[tokio::test]
    async fn redeem_and_fulfill_return_success_when_apply_fails() {
        use pierwave_proto::MasterMessage;

        const RAW: &str = "[agent.port_preflight] port 443 is already in use";
        const SHOWN: &str = "port 443 is already in use";

        let ctx = setup().await;
        let state = ctx
            .state
            .clone()
            .with_write_apply_window(std::time::Duration::from_millis(10))
            .with_apply_ack_timeout(std::time::Duration::from_millis(200));
        let app = crate::app::router(state.clone());
        let (server, _) =
            repo::servers::create(&state.db.pool, "hk-store-fail", "203.0.113.12", "external")
                .await
                .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("trojan-store-fail".into()),
                name: "trojan-store-fail".into(),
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
        let package = make_package(&state, "兑换月卡", Some(30), Some(1000), 0, true, None).await;
        let mut subscription = state.hub.subscribe(&server.id);
        let mut observer = subscription.receiver.resubscribe();
        let responder_state = state.clone();
        let responder_server = server.id.clone();
        let responder = tokio::spawn(async move {
            loop {
                let Ok(MasterMessage::Desired(desired)) = subscription.receiver.recv().await else {
                    return;
                };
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
            assert_eq!(failures[0]["server_id"], server.id.as_str(), "{body}");
            assert_eq!(failures[0]["server_name"], "hk-store-fail", "{body}");
            assert_eq!(failures[0]["apply_error"], SHOWN, "{body}");
            assert_eq!(body["apply_error"], SHOWN, "{body}");
            assert!(
                !body.to_string().contains("[agent."),
                "管理员响应不带内部标记：{body}"
            );
        };

        // 兑换码：第一次 200 + applied=false，但码已消费；第二次仍是「无效」。
        let (status, body) = request(
            &app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": &package.id, "count": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let code = body["codes"][0].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "兑换码已落库，不能返回 502：{body}");
        assert_failed(&body);
        assert!(body["package_instance_id"].is_string(), "{body}");

        let (status, body) = request(
            &app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "store.redeem_invalid");

        // 订单履约：同样 200 + 失败列表，订单已经变成 fulfilled（不会重复开通）。
        let (status, body) = request(
            &app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": &package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "履约已落库，不能返回 502：{body}");
        assert_eq!(body["already_fulfilled"], false, "{body}");
        assert!(body["package_instance"].is_object(), "{body}");
        assert_failed(&body);

        let (status, body) = request(
            &app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["already_fulfilled"], true, "{body}");

        // 先排空上面两次 apply 已送达的 Desired，再等一个窗口：确定性失败
        // 不应在窗口后自动重试（若重试会再来一条 Desired）。
        while observer.try_recv().is_ok() {}
        let retried =
            tokio::time::timeout(std::time::Duration::from_millis(300), observer.recv()).await;
        assert!(retried.is_err(), "确定性端口预检失败不能重试：{retried:?}");

        responder.abort();
    }

    /// admin scope API Token 生成兑换码：created_by 必须是 token 的属主用户
    /// （不是 token id）；无属主旧 token 返回明确 400，不能因外键失败变成 500。
    #[tokio::test]
    async fn admin_token_creates_redeem_codes_with_owner_and_unowned_is_rejected() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月卡", Some(30), Some(1000), 0, true, None).await;
        let admin_id = repo::users::find_by_username(&ctx.state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        let (_row, admin_token) = repo::api_tokens::create_owned(
            &ctx.state.db.pool,
            "admin-redeemer",
            "admin",
            None,
            Some(&admin_id),
        )
        .await
        .unwrap();

        let (status, body) = request_bearer(
            &ctx.app,
            &admin_token,
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": package.id, "count": 2 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["count"], 2);

        let rows = store_repo::list_redeem_codes(&ctx.state.db.pool, Some(&package.id), None)
            .await
            .unwrap();
        assert_eq!(rows.len(), 2);
        for row in &rows {
            assert_eq!(
                row.created_by.as_str(),
                admin_id.as_str(),
                "created_by 必须落 token 属主用户 id，不能是 token id"
            );
        }

        // 迁移前遗留的无属主 admin token：没有可归属的创建者，明确 400。
        let (_legacy, legacy_token) =
            repo::api_tokens::create(&ctx.state.db.pool, "legacy-admin", "admin", None)
                .await
                .unwrap();
        let (status, body) = request_bearer(
            &ctx.app,
            &legacy_token,
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": package.id, "count": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "redeem_code.creator_missing");
        assert_eq!(
            store_repo::list_redeem_codes(&ctx.state.db.pool, Some(&package.id), None)
                .await
                .unwrap()
                .len(),
            2,
            "被拒绝的请求不能留下半批兑换码"
        );
    }

    /// 删除生成兑换码的管理员不能级联删掉兑换码：3 个码（含已用记录）都保留，
    /// 归属转给当前操作管理员（不再出现 NULL），未用码仍可兑换。
    #[tokio::test]
    async fn deleting_redeem_code_creator_preserves_codes_and_used_records() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "季卡", Some(90), Some(3000), 0, true, None).await;
        let (dave_id, dave_cookie) = make_user(&ctx.state, "dave", "admin").await;
        let admin_id = repo::users::find_by_username(&ctx.state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        let (status, body) = request(
            &ctx.app,
            Some(&dave_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": package.id, "count": 3 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let codes: Vec<String> = body["codes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|code| code.as_str().unwrap().to_string())
            .collect();
        assert_eq!(codes.len(), 3);

        // alice 先用掉第一个码，产生一条已使用记录。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": codes[0] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{dave_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}", package.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "删除生成者后 3 个兑换码必须都还在：{body}");
        for item in items {
            assert_eq!(
                item["created_by"], admin_id,
                "生成者删除后归属转给当前操作管理员：{item}"
            );
        }
        let used = items
            .iter()
            .find(|item| item["code"] == codes[0].as_str())
            .expect("已使用的兑换码记录必须保留");
        assert_eq!(used["used_by"], ctx.alice_id);
        assert!(!used["used_at"].is_null());

        // 未用码仍然可以正常兑换。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": codes[1] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            &format!("/api/v1/redeem-codes?package_id={}&unused=true", package.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"].as_array().unwrap().len(),
            1,
            "两个已用、一个未用：{body}"
        );
    }

    /// 下单时冻结全部商品条款；改模板后再开通仍按快照值，且开通后的实例
    /// 额度 / 限速 / 到期也不随模板变化。
    #[tokio::test]
    async fn order_terms_snapshot_is_locked_and_used_at_fulfillment() {
        let ctx = setup().await;
        let package = make_package_terms(
            &ctx.state,
            "大杯",
            Some(100_000),
            Some(30),
            Some(5_000),
            Some(1_500),
        )
        .await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order = &body["order"];
        assert_eq!(order["package_name_snapshot"], "大杯");
        assert_eq!(order["amount_cents"], 1_500);
        assert_eq!(order["currency"], "CNY");
        assert_eq!(order["terms_snapshot"]["name"], "大杯");
        assert_eq!(order["terms_snapshot"]["price_cents"], 1_500);
        assert_eq!(order["terms_snapshot"]["currency"], "CNY");
        assert_eq!(order["terms_snapshot"]["quota_bytes"], 100_000);
        assert_eq!(order["terms_snapshot"]["period_days"], 30);
        assert_eq!(order["terms_snapshot"]["speed_limit_kbps"], 5_000);
        let order_id = order["id"].as_str().unwrap().to_string();

        // 开通前改模板：额度 / 周期 / 限速 / 名称 / 价格都变。
        packages::update(
            &ctx.state.db.pool,
            &package.id,
            UpdatePackage {
                name: Some("小杯".into()),
                quota_bytes: Patch::Value(50_000),
                period_days: Patch::Value(15),
                speed_limit_kbps: Patch::Value(1_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        packages::set_store(
            &ctx.state.db.pool,
            &package.id,
            StoreUpdate {
                store_visible: true,
                price_cents: Some(3_000),
                store_sort: 0,
                store_note: None,
            },
        )
        .await
        .unwrap();

        // 订单展示仍是下单时快照。
        let (status, list) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let stored = &list["items"][0];
        assert_eq!(stored["package_name_snapshot"], "大杯");
        assert_eq!(stored["amount_cents"], 1_500);
        assert_eq!(stored["terms_snapshot"]["quota_bytes"], 100_000);

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let before = repo::now();
        let body = fulfill_order(&ctx, &order_id).await;
        let after = repo::now();
        let instance = &body["package_instance"];
        assert_eq!(instance["quota_bytes"], 100_000, "必须用快照额度：{body}");
        assert_eq!(
            instance["speed_limit_kbps"], 5_000,
            "必须用快照限速：{body}"
        );
        assert_eq!(
            instance["package_name"], "大杯",
            "实例名也必须用快照：{body}"
        );
        assert_eq!(instance["status"], "active", "{body}");
        let expires_at = instance["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        assert!(
            expires_at == expected_before || expires_at == expected_after,
            "必须按快照的 30 天周期开通：before={before} after={after} expires={expires_at}"
        );

        // 开通后再次改模板：已开通实例仍冻结在快照值。
        packages::update(
            &ctx.state.db.pool,
            &package.id,
            UpdatePackage {
                quota_bytes: Patch::Value(70_000),
                period_days: Patch::Value(7),
                speed_limit_kbps: Patch::Value(2_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        let view = views
            .iter()
            .find(|view| view.id == instance["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(view.quota_bytes, Some(100_000));
        assert_eq!(view.speed_limit_kbps, Some(5_000));
        assert_eq!(view.package_name, "大杯");
        assert_eq!(view.expires_at, Some(expires_at));
    }

    /// 同模板续期顺延、过期实例不作基线、不同模板并行仍从 now 起算、
    /// 多张实例额度累加（现有聚合口径）。
    #[tokio::test]
    async fn same_template_orders_extend_from_latest_active_expiry() {
        let ctx = setup().await;
        let a = make_package_terms(
            &ctx.state,
            "月卡A",
            Some(10_000),
            Some(30),
            None,
            Some(1_000),
        )
        .await;
        let b =
            make_package_terms(&ctx.state, "季卡B", Some(20_000), Some(15), None, Some(500)).await;

        // 第一张 A → 第二张 A：新到期 = 旧到期 + 30 天。
        let order1 = create_paid_order(&ctx, &a.id).await;
        let first = fulfill_order(&ctx, &order1).await;
        let first_expiry = first["package_instance"]["expires_at"].as_i64().unwrap();
        let order2 = create_paid_order(&ctx, &a.id).await;
        let second = fulfill_order(&ctx, &order2).await;
        let second_expiry = second["package_instance"]["expires_at"].as_i64().unwrap();
        assert_eq!(
            second_expiry,
            first_expiry + 30 * 86_400,
            "同模板 30 天续期必须从旧到期 +30d 起算"
        );

        let views = user_packages::list_views_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert_eq!(views.len(), 2);
        assert_eq!(
            aggregate_quota(&views),
            Some(20_000),
            "流量额度按多实例累加（现有聚合口径）"
        );

        // 不同模板 B 并行：从 now + 15d 起算，不接在 A 的到期之后。
        let before = repo::now();
        let order_b = create_paid_order(&ctx, &b.id).await;
        let body = fulfill_order(&ctx, &order_b).await;
        let after = repo::now();
        let b_expiry = body["package_instance"]["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 15);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 15);
        assert!(
            b_expiry == expected_before || b_expiry == expected_after,
            "不同模板必须从 now 起算 15 天：before={before} after={after} expiry={b_expiry}"
        );

        // 已过期实例不作为续期基线。
        sqlx::query("UPDATE user_packages SET expires_at = ? WHERE user_id = ? AND package_id = ?")
            .bind(repo::now() - 60)
            .bind(&ctx.alice_id)
            .bind(&a.id)
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
        let before = repo::now();
        let order3 = create_paid_order(&ctx, &a.id).await;
        let body = fulfill_order(&ctx, &order3).await;
        let after = repo::now();
        let third_expiry = body["package_instance"]["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        assert!(
            third_expiry == expected_before || third_expiry == expected_after,
            "过期实例不能作为续期基线：before={before} after={after} expiry={third_expiry}"
        );
    }

    /// 兑换码同样按「同模板有效实例」续期，已过期实例不作基线。
    #[tokio::test]
    async fn redeem_extends_same_template_from_latest_active_expiry() {
        let ctx = setup().await;
        let package = make_package_terms(
            &ctx.state,
            "月卡",
            Some(10_000),
            Some(30),
            None,
            Some(1_000),
        )
        .await;
        let full = packages::find_by_id(&ctx.state.db.pool, &package.id)
            .await
            .unwrap()
            .unwrap();
        let old_expiry = pierwave_domain::time::end_of_business_day_after(repo::now(), 30);
        user_packages::create(
            &ctx.state.db.pool,
            &ctx.alice_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(old_expiry),
                reset_day: None,
            },
            &full,
        )
        .await
        .unwrap();

        let code = generate_codes(&ctx, &package.id, 1).await.remove(0);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["stacked"], true, "{body}");
        assert_eq!(
            body["expires_at"].as_i64().unwrap(),
            old_expiry + 30 * 86_400,
            "兑换同模板卡必须从现有有效实例到期起顺延：{body}"
        );

        // 全部过期后重新兑换：从 now 起算 30 天。
        sqlx::query("UPDATE user_packages SET expires_at = ? WHERE user_id = ? AND package_id = ?")
            .bind(repo::now() - 60)
            .bind(&ctx.alice_id)
            .bind(&package.id)
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
        let code = generate_codes(&ctx, &package.id, 1).await.remove(0);
        let before = repo::now();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        let after = repo::now();
        assert_eq!(status, StatusCode::OK, "{body}");
        let expires_at = body["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 30);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 30);
        assert!(
            expires_at == expected_before || expires_at == expected_after,
            "过期实例不能作为兑换续期基线：before={before} after={after} expiry={expires_at}"
        );
    }

    /// 续期使用订单快照里的 period_days：下单后把模板周期从 30 改成 15，
    /// 开通仍按 30 天从旧到期顺延。
    #[tokio::test]
    async fn renewal_uses_order_snapshot_period_after_template_change() {
        let ctx = setup().await;
        let package = make_package_terms(
            &ctx.state,
            "月卡",
            Some(10_000),
            Some(30),
            None,
            Some(1_000),
        )
        .await;
        let order1 = create_paid_order(&ctx, &package.id).await;
        let first = fulfill_order(&ctx, &order1).await;
        let first_expiry = first["package_instance"]["expires_at"].as_i64().unwrap();

        let order2 = create_paid_order(&ctx, &package.id).await;
        packages::update(
            &ctx.state.db.pool,
            &package.id,
            UpdatePackage {
                period_days: Patch::Value(15),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let second = fulfill_order(&ctx, &order2).await;
        assert_eq!(
            second["package_instance"]["expires_at"].as_i64().unwrap(),
            first_expiry + 30 * 86_400,
            "订单快照 period_days=30 必须优先于模板现值 15：{second}"
        );
    }

    /// 历史订单（terms_snapshot 为 NULL）回退到开通时的当前模板值。
    #[tokio::test]
    async fn legacy_order_without_terms_snapshot_falls_back_to_current_template() {
        let ctx = setup().await;
        let package = make_package_terms(
            &ctx.state,
            "旧订单套餐",
            Some(100_000),
            Some(30),
            Some(5_000),
            Some(1_500),
        )
        .await;
        let order_id = create_paid_order(&ctx, &package.id).await;
        sqlx::query("UPDATE orders SET terms_snapshot = NULL WHERE id = ?")
            .bind(&order_id)
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
        packages::update(
            &ctx.state.db.pool,
            &package.id,
            UpdatePackage {
                quota_bytes: Patch::Value(50_000),
                period_days: Patch::Value(15),
                speed_limit_kbps: Patch::Value(1_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let before = repo::now();
        let body = fulfill_order(&ctx, &order_id).await;
        let after = repo::now();
        let instance = &body["package_instance"];
        assert_eq!(instance["quota_bytes"], 50_000, "{body}");
        assert_eq!(instance["speed_limit_kbps"], 1_000, "{body}");
        let expires_at = instance["expires_at"].as_i64().unwrap();
        let expected_before = pierwave_domain::time::end_of_business_day_after(before, 15);
        let expected_after = pierwave_domain::time::end_of_business_day_after(after, 15);
        assert!(
            expires_at == expected_before || expires_at == expected_after,
            "历史订单必须回退当前模板 15 天周期：expires={expires_at}"
        );
    }

    /// 删除套餐与下单 / 生成兑换码的先后关系：谁先提交谁生效，另一侧必须
    /// 明确失败（404 / 400），绝不留下引用已删套餐的订单或无法兑换的死码。
    #[tokio::test]
    async fn package_delete_serializes_with_order_and_redeem_code_creation() {
        let ctx = setup().await;

        // 1) 删除先提交：下单与生成码都 404，且不落任何引用行。
        let deleted =
            make_package(&ctx.state, "先删套餐", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", deleted.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": deleted.id })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "store.package_unavailable", "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": deleted.id, "count": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "package.not_found", "{body}");
        let orders_for_deleted: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE package_id = ?")
                .bind(&deleted.id)
                .fetch_one(&ctx.state.db.pool)
                .await
                .unwrap();
        assert_eq!(orders_for_deleted, 0, "删除后的套餐不能留下订单");
        let codes_for_deleted: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM redeem_codes WHERE package_id = ?")
                .bind(&deleted.id)
                .fetch_one(&ctx.state.db.pool)
                .await
                .unwrap();
        assert_eq!(codes_for_deleted, 0, "删除后的套餐不能留下死兑换码");

        // 2) 下单先提交：删除被未完成订单挡住，套餐与订单都保留。
        let with_order = make_package(
            &ctx.state,
            "有订单套餐",
            Some(30),
            Some(1000),
            0,
            true,
            None,
        )
        .await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": with_order.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", with_order.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.open_orders", "{body}");
        assert!(packages::find_by_id(&ctx.state.db.pool, &with_order.id)
            .await
            .unwrap()
            .is_some());
        let order_package: Option<String> =
            sqlx::query_scalar("SELECT package_id FROM orders WHERE id = ?")
                .bind(&order_id)
                .fetch_optional(&ctx.state.db.pool)
                .await
                .unwrap();
        assert_eq!(order_package.as_deref(), Some(with_order.id.as_str()));

        // 3) 生成兑换码先提交：删除被未用码挡住，套餐与码都保留。
        let with_codes =
            make_package(&ctx.state, "有码套餐", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            "/api/v1/redeem-codes",
            Some(json!({ "package_id": with_codes.id, "count": 2 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/packages/{}", with_codes.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "package.open_redeem_codes", "{body}");
        assert!(packages::find_by_id(&ctx.state.db.pool, &with_codes.id)
            .await
            .unwrap()
            .is_some());
    }

    /// 删除套餐事务持写锁未提交时，下单 / 生成兑换码必须等待写锁，并在
    /// 提交后于同一事务内重新校验套餐：删套餐先提交则两处都必须 404，
    /// 而不是先在锁外读到旧套餐再写入。
    #[tokio::test]
    async fn order_and_redeem_code_creation_wait_for_delete_lock_and_revalidate_inside_tx() {
        let ctx = setup().await;
        for (kind, uri, package_name) in [
            ("order", "/api/v1/me/store/orders", "持锁删除-下单"),
            ("codes", "/api/v1/redeem-codes", "持锁删除-生成码"),
        ] {
            let package = make_package(
                &ctx.state,
                package_name,
                Some(30),
                Some(1000),
                0,
                true,
                None,
            )
            .await;
            // 另起连接模拟「删除套餐事务已拿到写锁、已删行但尚未提交」。
            let mut conn = ctx.state.db.pool.acquire().await.unwrap();
            sqlx::query("BEGIN IMMEDIATE")
                .execute(&mut *conn)
                .await
                .unwrap();
            sqlx::query("DELETE FROM packages WHERE id = ?")
                .bind(&package.id)
                .execute(&mut *conn)
                .await
                .unwrap();

            let app = ctx.app.clone();
            let cookie = if kind == "order" {
                ctx.alice_cookie.clone()
            } else {
                ctx.admin_cookie.clone()
            };
            let body = if kind == "order" {
                json!({ "package_id": package.id })
            } else {
                json!({ "package_id": package.id, "count": 1 })
            };
            let task = tokio::spawn(async move {
                request(&app, Some(&cookie), Method::POST, uri, Some(body)).await
            });
            tokio::time::sleep(Duration::from_millis(150)).await;
            assert!(
                !task.is_finished(),
                "{kind}: 删除事务持写锁时，写入请求必须等待写锁，不能绕过锁先读到套餐"
            );
            sqlx::query("COMMIT").execute(&mut *conn).await.unwrap();
            drop(conn);

            let (status, body) = task.await.unwrap();
            assert_eq!(status, StatusCode::NOT_FOUND, "{kind}: {body}");
            let expected = if kind == "order" {
                "store.package_unavailable"
            } else {
                "package.not_found"
            };
            assert_eq!(body["code"], expected, "{kind}: {body}");
            let orders: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE package_id = ?")
                    .bind(&package.id)
                    .fetch_one(&ctx.state.db.pool)
                    .await
                    .unwrap();
            let codes: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM redeem_codes WHERE package_id = ?")
                    .bind(&package.id)
                    .fetch_one(&ctx.state.db.pool)
                    .await
                    .unwrap();
            assert_eq!(orders, 0, "{kind}: 不能留下引用已删套餐的订单");
            assert_eq!(codes, 0, "{kind}: 不能留下引用已删套餐的兑换码");
        }
    }

    /// 同模板续费（订单履约 / 兑换码）继承最近有效实例的 reset_day，且新卡
    /// 不会被日重置补跑立即清零；无同模板旧卡时保持 None。
    #[tokio::test]
    async fn fulfillment_and_redeem_inherit_reset_day_without_immediate_reset() {
        let ctx = setup().await;
        let now = repo::now();
        let (_, _, today_of_month) = pierwave_domain::time::business_ymd(now);
        // 选一个不是今天的 reset_day（避免常规日重置恰好今天命中）。
        let reset_day = if today_of_month >= 25 {
            1
        } else {
            i64::from(today_of_month) + 3
        };
        let package = make_package_terms(
            &ctx.state,
            "月卡",
            Some(10_000),
            Some(30),
            None,
            Some(1_000),
        )
        .await;
        let full = packages::find_by_id(&ctx.state.db.pool, &package.id)
            .await
            .unwrap()
            .unwrap();
        let old_expiry = pierwave_domain::time::end_of_business_day_after(now, 20);
        let old = user_packages::create(
            &ctx.state.db.pool,
            &ctx.alice_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(old_expiry),
                reset_day: Some(reset_day),
            },
            &full,
        )
        .await
        .unwrap();
        assert_eq!(old.reset_day, Some(reset_day));

        // 订单履约：新实例继承 reset_day，并按旧到期顺延 30 天。
        let order_id = create_paid_order(&ctx, &package.id).await;
        let body = fulfill_order(&ctx, &order_id).await;
        let instance = &body["package_instance"];
        assert_eq!(instance["reset_day"], reset_day, "{body}");
        assert_eq!(
            instance["expires_at"].as_i64().unwrap(),
            old_expiry + 30 * 86_400,
            "{body}"
        );
        let fulfilled_id = instance["id"].as_str().unwrap().to_string();
        user_packages::set_used_bytes(&ctx.state.db.pool, &fulfilled_id, 50)
            .await
            .unwrap();
        let now = repo::now();
        assert_eq!(
            pierwave_domain::reset::run_reset_catch_up(&ctx.state.db.pool, now)
                .await
                .unwrap()
                .instances,
            0
        );
        assert_eq!(
            pierwave_domain::reset::run_daily_reset(&ctx.state.db.pool, now)
                .await
                .unwrap()
                .instances,
            0
        );
        let fulfilled = user_packages::find_view_by_id(&ctx.state.db.pool, &fulfilled_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fulfilled.used_bytes, 50, "新卡不能被日重置立即清零");
        assert_eq!(fulfilled.reset_day, Some(reset_day));

        // 兑换码：给 bob 也建一张同模板旧卡，兑换后同样继承 reset_day。
        let bob_old = user_packages::create(
            &ctx.state.db.pool,
            &ctx.bob_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(old_expiry),
                reset_day: Some(reset_day),
            },
            &full,
        )
        .await
        .unwrap();
        assert_eq!(bob_old.reset_day, Some(reset_day));
        let code = generate_codes(&ctx, &package.id, 1).await.remove(0);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let redeemed_id = body["package_instance_id"].as_str().unwrap().to_string();
        let redeemed = user_packages::find_view_by_id(&ctx.state.db.pool, &redeemed_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            redeemed.reset_day,
            Some(reset_day),
            "兑换必须继承 reset_day"
        );
        user_packages::set_used_bytes(&ctx.state.db.pool, &redeemed_id, 60)
            .await
            .unwrap();
        let now = repo::now();
        assert_eq!(
            pierwave_domain::reset::run_reset_catch_up(&ctx.state.db.pool, now)
                .await
                .unwrap()
                .instances,
            0
        );
        assert_eq!(
            pierwave_domain::reset::run_daily_reset(&ctx.state.db.pool, now)
                .await
                .unwrap()
                .instances,
            0
        );
        assert_eq!(
            user_packages::find_view_by_id(&ctx.state.db.pool, &redeemed_id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes,
            60,
            "兑换新卡不能被日重置立即清零"
        );

        // 不同模板（无同模板旧卡）：reset_day 保持 None。
        let fresh_package =
            make_package_terms(&ctx.state, "新卡", Some(5_000), Some(30), None, Some(1_000)).await;
        let code = generate_codes(&ctx, &fresh_package.id, 1).await.remove(0);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let fresh_id = body["package_instance_id"].as_str().unwrap().to_string();
        let fresh = user_packages::find_view_by_id(&ctx.state.db.pool, &fresh_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            fresh.reset_day, None,
            "无同模板旧卡时 reset_day 必须为 None"
        );
    }

    /// 下单价格确认：与事务内当前价格一致才成功；改价后用旧价提交 409 且
    /// 不插入订单；缺省 expected_price_cents 保持旧客户端兼容。
    #[tokio::test]
    async fn create_order_requires_matching_expected_price() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1500), 0, true, None).await;

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id, "expected_price_cents": 1500 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["amount_cents"], 1500);
        let alice_order_id = body["order"]["id"].as_str().unwrap().to_string();

        // 管理员把价格改成 1800。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{}/store", package.id),
            Some(json!({
                "store_visible": true,
                "price_cents": 1800,
                "store_sort": 0,
                "store_note": null,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // Bob 按旧价确认下单 → 409 store.price_changed，不产生订单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id, "expected_price_cents": 1500 })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "store.price_changed", "{body}");
        assert_eq!(body["params"]["package_id"], package.id.as_str(), "{body}");
        assert_eq!(body["params"]["current_price_cents"], 1800, "{body}");
        assert_eq!(body["params"]["current_name"], "月付", "{body}");
        let (_, bob_orders) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(
            bob_orders["items"].as_array().unwrap().is_empty(),
            "价格不一致不得落单：{bob_orders}"
        );
        let all = repo::store::list_orders(&ctx.state.db.pool, None)
            .await
            .unwrap();
        assert_eq!(all.len(), 1, "只应有 Alice 之前按 1500 创建的订单");
        assert_eq!(all[0].id, alice_order_id);
        assert_eq!(all[0].amount_cents, 1500);

        // expected 为 0 / 负数同样按不一致处理（不落单）。
        let (_, carol_cookie) = make_user(&ctx.state, "carol", "user").await;
        for expected in [0, -1] {
            let (status, body) = request(
                &ctx.app,
                Some(&carol_cookie),
                Method::POST,
                "/api/v1/me/store/orders",
                Some(json!({ "package_id": package.id, "expected_price_cents": expected })),
            )
            .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], "store.price_changed", "{body}");
            assert_eq!(body["params"]["current_price_cents"], 1800, "{body}");
        }
        let (_, carol_orders) = request(
            &ctx.app,
            Some(&carol_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(carol_orders["items"].as_array().unwrap().is_empty());

        // 按当前新价确认 → 成功；不传 expected 的旧客户端同样成功。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id, "expected_price_cents": 1800 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["amount_cents"], 1800);
        let (status, body) = request(
            &ctx.app,
            Some(&carol_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["amount_cents"], 1800);
        let all = repo::store::list_orders(&ctx.state.db.pool, None)
            .await
            .unwrap();
        assert_eq!(all.len(), 3);
    }

    /// 改价事务提交前下单事务会等待写锁，提交后读到新价 → `PriceChanged`，
    /// 不会按旧价成交（价格校验与读价在同一个 BEGIN IMMEDIATE 事务里）。
    #[tokio::test]
    async fn concurrent_price_change_is_observed_inside_order_transaction() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1500), 0, true, None).await;

        let mut conn = ctx.state.db.pool.acquire().await.unwrap();
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query("UPDATE packages SET price_cents = 1800 WHERE id = ?")
            .bind(&package.id)
            .execute(&mut *conn)
            .await
            .unwrap();
        let pool = ctx.state.db.pool.clone();
        let package_id = package.id.clone();
        let user_id = ctx.bob_id.clone();
        let order_task = tokio::spawn(async move {
            repo::store::create_pending_order(&pool, &user_id, &package_id, None, Some(1500)).await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        sqlx::query("COMMIT").execute(&mut *conn).await.unwrap();
        drop(conn);

        let outcome = order_task.await.unwrap().unwrap();
        match outcome {
            repo::store::CreateOrderOutcome::PriceChanged {
                package_id,
                current_price_cents,
                current_name,
            } => {
                assert_eq!(package_id, package.id);
                assert_eq!(current_price_cents, 1800);
                assert_eq!(current_name, "月付");
            }
            other => panic!("改价提交后下单必须看到新价并拒绝旧价：{other:?}"),
        }
        let (_, orders) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(orders["items"].as_array().unwrap().is_empty());
        let alice_orders = repo::store::list_orders_by_user(&ctx.state.db.pool, &ctx.alice_id)
            .await
            .unwrap();
        assert!(alice_orders.is_empty());
    }

    /// paid（已支付未开通）订单占用再次下单；取消 / 开通后可重下；会员端
    /// `pending_orders` 同时返回 pending 与 paid。
    #[tokio::test]
    async fn paid_order_blocks_duplicate_until_cancelled_or_fulfilled() {
        let ctx = setup().await;
        let first = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let second = make_package(&ctx.state, "周卡", Some(7), Some(500), 0, true, None).await;

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": first.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order1 = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order1}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // paid 存在时再下单 → 409 duplicate，params 带回已有订单（状态 paid）。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": first.id })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "store.duplicate_pending", "{body}");
        assert_eq!(body["params"]["order_id"], order1.as_str(), "{body}");
        assert_eq!(body["params"]["order"]["status"], "paid", "{body}");
        let (_, mine) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(mine["items"].as_array().unwrap().len(), 1, "不得产生新订单");

        // 会员端 pending_orders 包含 paid。
        let (_, store) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store",
            None,
        )
        .await;
        let in_progress = store["pending_orders"].as_array().unwrap();
        assert_eq!(in_progress.len(), 1, "{store}");
        assert_eq!(in_progress[0]["id"], order1.as_str());
        assert_eq!(in_progress[0]["status"], "paid");

        // 管理员确认退款后取消 paid 订单，随后可以重新下单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order1}/cancel"),
            Some(json!({ "refund_confirmed": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": first.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order2 = body["order"]["id"].as_str().unwrap().to_string();
        assert_ne!(order2, order1);

        // 开通（fulfilled）后也可以再次下单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order2}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let fulfilled = fulfill_order(&ctx, &order2).await;
        assert_eq!(fulfilled["order"]["status"], "fulfilled");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": first.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order3 = body["order"]["id"].as_str().unwrap().to_string();

        // 同时存在一张 pending 与一张 paid 时，pending_orders 两者都返回。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": second.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order4 = body["order"]["id"].as_str().unwrap().to_string();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order4}/mark-paid"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (_, store) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store",
            None,
        )
        .await;
        let in_progress = store["pending_orders"].as_array().unwrap();
        assert_eq!(in_progress.len(), 2, "{store}");
        let ids: std::collections::HashSet<&str> = in_progress
            .iter()
            .map(|order| order["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(order3.as_str()));
        assert!(ids.contains(order4.as_str()));
        let statuses: std::collections::HashSet<&str> = in_progress
            .iter()
            .map(|order| order["status"].as_str().unwrap())
            .collect();
        assert!(statuses.contains("pending"));
        assert!(statuses.contains("paid"));

        let (_, mine) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(mine["items"].as_array().unwrap().len(), 4);
    }

    /// 已完成履约的套餐实例不能被解绑；手工制造「fulfilled 但实例不存在」
    /// 后 fulfill 返回 409，而不是 200 + null 实例。
    #[tokio::test]
    async fn fulfilled_order_blocks_unbinding_and_missing_instance_is_conflict() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let order_id = create_paid_order(&ctx, &package.id).await;
        let fulfilled = fulfill_order(&ctx, &order_id).await;
        let instance_id = fulfilled["package_instance"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/user-packages/{instance_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "user_package.referenced_by_order", "{body}");
        assert_eq!(body["params"]["order_id"], order_id.as_str(), "{body}");
        assert_eq!(body["params"]["user_id"], ctx.alice_id.as_str(), "{body}");
        assert_eq!(
            body["params"]["package_instance_id"],
            instance_id.as_str(),
            "{body}"
        );
        assert!(
            user_packages::find_view_by_id(&ctx.state.db.pool, &instance_id)
                .await
                .unwrap()
                .is_some(),
            "被订单引用的实例不得删除"
        );
        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        assert!(
            audit
                .iter()
                .all(|entry| !(entry.action == "user_package.unbind"
                    && entry.target.as_deref() == Some(instance_id.as_str()))),
            "被拒绝的解绑不得写审计"
        );

        // 正常幂等 fulfill 仍成功。
        let again = fulfill_order(&ctx, &order_id).await;
        assert_eq!(again["already_fulfilled"], true);
        assert_eq!(again["package_instance"]["id"], instance_id.as_str());

        // 手工删除实例 → fulfill 409 order.instance_missing。
        sqlx::query("DELETE FROM user_packages WHERE id = ?")
            .bind(&instance_id)
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_id}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.instance_missing", "{body}");
        assert_eq!(body["params"]["order_id"], order_id.as_str(), "{body}");
        assert_eq!(
            body["params"]["package_instance_id"],
            instance_id.as_str(),
            "{body}"
        );
        let stored = repo::store::find_order(&ctx.state.db.pool, &order_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "fulfilled");

        // fulfilled 但 assigned_package_instance_id 为 NULL → 同样 409。
        let order_b = create_paid_order(&ctx, &package.id).await;
        let fulfilled_b = fulfill_order(&ctx, &order_b).await;
        let instance_b = fulfilled_b["package_instance"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        sqlx::query("UPDATE orders SET assigned_package_instance_id = NULL WHERE id = ?")
            .bind(&order_b)
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{order_b}/fulfill"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "order.instance_missing", "{body}");
        assert!(body["params"]["package_instance_id"].is_null(), "{body}");
        // 实例本身仍在（只是订单丢失了引用）。
        assert!(
            user_packages::find_view_by_id(&ctx.state.db.pool, &instance_b)
                .await
                .unwrap()
                .is_some()
        );
    }

    /// pending / cancelled 订单不引用实例，不阻止人工解绑实例。
    #[tokio::test]
    async fn pending_or_cancelled_orders_do_not_block_instance_deletion() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order"]["id"].as_str().unwrap().to_string();

        // 有 pending 订单时仍可解绑一张人工绑定的实例。
        let bound = bind_package(&ctx.state, &ctx.alice_id, &package.id).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/user-packages/{bound}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);

        // 取消 pending 订单后同样不阻止解绑。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            &format!("/api/v1/me/store/orders/{order_id}/cancel"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let bound_after_cancel = bind_package(&ctx.state, &ctx.alice_id, &package.id).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/user-packages/{bound_after_cancel}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 仍有 pending / paid 订单时删除用户返回 409，用户与订单保持原样、不写审计。
    #[tokio::test]
    async fn deleting_user_with_open_orders_is_rejected() {
        let ctx = setup().await;
        let first = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let second = make_package(&ctx.state, "周卡", Some(7), Some(500), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": first.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let _paid_order = create_paid_order(&ctx, &second.id).await;

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{}", ctx.alice_id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "user.open_orders_exist", "{body}");
        assert_eq!(body["params"]["open_orders"], 2, "{body}");
        assert_eq!(body["params"]["user_id"], ctx.alice_id.as_str(), "{body}");
        assert!(
            repo::users::find_by_id_opt(&ctx.state.db.pool, &ctx.alice_id)
                .await
                .unwrap()
                .is_some(),
            "有未完成订单的用户不得被删除"
        );
        let (_, mine) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(mine["items"].as_array().unwrap().len(), 2);
        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        assert!(
            audit.iter().all(|entry| !(entry.action == "user.delete"
                && entry.target.as_deref() == Some(ctx.alice_id.as_str()))),
            "被拒绝的删除不得写 user.delete 审计"
        );
    }

    /// 完成 / 取消后的历史订单不阻止删除；审计汇总被级联清理的订单数与金额。
    #[tokio::test]
    async fn deleting_user_audits_cascaded_order_summary() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        // 一张 fulfilled + 一张 cancelled（paid 后确认退款取消）。
        let fulfilled_order = create_paid_order(&ctx, &package.id).await;
        fulfill_order(&ctx, &fulfilled_order).await;
        let cancelled_order = create_paid_order(&ctx, &package.id).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/orders/{cancelled_order}/cancel"),
            Some(json!({ "refund_confirmed": true, "refund_note": "已退款" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{}", ctx.alice_id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
        assert!(
            repo::users::find_by_id_opt(&ctx.state.db.pool, &ctx.alice_id)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            repo::store::list_orders(&ctx.state.db.pool, None)
                .await
                .unwrap()
                .len(),
            0,
            "历史订单随用户级联清理"
        );
        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        let deleted = audit
            .iter()
            .find(|entry| {
                entry.action == "user.delete"
                    && entry.target.as_deref() == Some(ctx.alice_id.as_str())
            })
            .expect("必须写 user.delete 审计");
        let detail = deleted.detail.as_ref().expect("审计 detail 应存在");
        assert_eq!(detail["deleted_orders"], 2, "{detail}");
        assert_eq!(detail["deleted_orders_amount_cents"], 2000, "{detail}");

        // 无订单用户仍可删除，汇总为 0。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::DELETE,
            &format!("/api/v1/users/{}", ctx.bob_id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        let bob_deleted = audit
            .iter()
            .find(|entry| {
                entry.action == "user.delete"
                    && entry.target.as_deref() == Some(ctx.bob_id.as_str())
            })
            .expect("必须写 user.delete 审计");
        let detail = bob_deleted.detail.as_ref().unwrap();
        assert_eq!(detail["deleted_orders"], 0, "{detail}");
        assert_eq!(detail["deleted_orders_amount_cents"], 0, "{detail}");
    }

    /// 兑换成功写脱敏审计并关联订单；作废审计同样不含明文码。
    #[tokio::test]
    async fn redeem_and_revoke_audits_never_store_plaintext_codes() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "周卡", Some(7), Some(700), 0, true, None).await;
        let codes = generate_codes(&ctx, &package.id, 2).await;
        let code = codes[0].clone();
        let last4 = pierwave_domain::redeem_code::last4(&code);

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/redeem",
            Some(json!({ "code": code })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let order_id = body["order_id"].as_str().unwrap().to_string();
        assert!(!order_id.is_empty());
        assert_eq!(body["code_last4"], last4.as_str(), "{body}");
        let instance_id = body["package_instance_id"].as_str().unwrap().to_string();

        // 订单 JSON 带脱敏后缀且不泄露完整码。
        let (status, orders) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{orders}");
        let redeem_order = orders["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|order| order["id"] == order_id.as_str())
            .expect("兑换码订单必须出现在会员订单列表");
        assert_eq!(redeem_order["provider"], "redeem");
        assert_eq!(redeem_order["redeem_code_last4"], last4.as_str());
        assert!(!redeem_order.to_string().contains(code.as_str()));
        assert!(!orders.to_string().contains(code.as_str()));

        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        let redeem_entries: Vec<_> = audit
            .iter()
            .filter(|entry| entry.action == "redeem_code.redeem")
            .collect();
        assert_eq!(redeem_entries.len(), 1, "兑换成功只写一条审计");
        let entry = redeem_entries[0];
        assert_eq!(entry.target.as_deref(), Some(order_id.as_str()));
        let detail = entry.detail.as_ref().expect("审计 detail 应存在");
        assert_eq!(detail["package_id"], package.id.as_str(), "{detail}");
        assert_eq!(detail["package_name"], "周卡", "{detail}");
        assert_eq!(
            detail["package_instance_id"],
            instance_id.as_str(),
            "{detail}"
        );
        assert_eq!(detail["order_id"], order_id.as_str(), "{detail}");
        assert_eq!(detail["code_last4"], last4.as_str(), "{detail}");
        assert_eq!(detail["expires_at"], body["expires_at"], "{detail}");
        assert_eq!(detail["stacked"], false, "{detail}");
        assert!(!detail.to_string().contains(code.as_str()));

        // 作废第二个码：审计同样脱敏。
        let revoke_code = codes[1].clone();
        let revoke_last4 = pierwave_domain::redeem_code::last4(&revoke_code);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::POST,
            &format!("/api/v1/redeem-codes/{revoke_code}/revoke"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["revoked"], true);

        let audit = repo::audit::list(&ctx.state.db.pool, 100).await.unwrap();
        let revoke_entry = audit
            .iter()
            .find(|entry| entry.action == "redeem_code.revoke")
            .expect("作废必须写审计");
        let target = revoke_entry.target.as_deref().unwrap_or_default();
        assert!(
            !target.contains(revoke_code.as_str()),
            "target 不得含明文码"
        );
        assert!(target.contains(revoke_last4.as_str()), "{target}");
        let detail = revoke_entry.detail.as_ref().expect("审计 detail 应存在");
        assert_eq!(detail["revoked"], true, "{detail}");
        assert_eq!(detail["code_last4"], revoke_last4.as_str(), "{detail}");
        assert_eq!(
            detail["code_hash"].as_str().map(str::len),
            Some(16),
            "{detail}"
        );
        assert!(!detail.to_string().contains(revoke_code.as_str()));

        // 全量审计记录（target / detail）都不含任一明文码。
        for entry in &audit {
            let target = entry.target.as_deref().unwrap_or_default();
            let detail = entry
                .detail
                .as_ref()
                .map(|value| value.to_string())
                .unwrap_or_default();
            for plaintext in [code.as_str(), revoke_code.as_str()] {
                assert!(
                    !target.contains(plaintext) && !detail.contains(plaintext),
                    "审计不得落明文兑换码"
                );
            }
        }
    }

    /// 上架后节点被删 / 节点范围被清空：下单在事务内再次校验，返回
    /// 409 store.package_no_nodes 且不产生订单；有可用节点时正常下单。
    #[tokio::test]
    async fn order_is_rejected_when_package_has_no_usable_nodes() {
        let ctx = setup().await;
        let default_package =
            make_package(&ctx.state, "默认范围", Some(30), Some(1000), 0, true, None).await;
        // 显式只给 setup 里那一个节点的套餐。
        let explicit_package = packages::create(
            &ctx.state.db.pool,
            NewPackage {
                name: "指定节点".into(),
                quota_bytes: Some(10_000),
                period_days: Some(30),
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps: None,
                rule_template_id: None,
                subscription_template_id: None,
                node_ids: Some(vec![ctx.node_id.clone()]),
            },
        )
        .await
        .unwrap();
        packages::set_store(
            &ctx.state.db.pool,
            &explicit_package.id,
            StoreUpdate {
                store_visible: true,
                price_cents: Some(800),
                store_sort: 0,
                store_note: None,
            },
        )
        .await
        .unwrap();

        // 显式范围仍有节点：正常下单（证明校验不会误伤有节点的套餐）。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.bob_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": explicit_package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["order"]["status"], "pending");

        // 管理员把节点范围清空 → 下单 409 store.package_no_nodes，不落单。
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::PATCH,
            &format!("/api/v1/packages/{}", explicit_package.id),
            Some(json!({ "node_ids": [] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": explicit_package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "store.package_no_nodes", "{body}");
        assert_eq!(
            body["params"]["package_id"],
            explicit_package.id.as_str(),
            "{body}"
        );
        let (_, alice_orders) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(alice_orders["items"].as_array().unwrap().is_empty());

        // 系统里最后一个节点被删除 → 默认范围套餐也返回同一个错误。
        assert!(repo::nodes::delete(&ctx.state.db.pool, &ctx.node_id)
            .await
            .unwrap());
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": default_package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "store.package_no_nodes", "{body}");
        assert_eq!(
            body["params"]["package_id"],
            default_package.id.as_str(),
            "{body}"
        );
        let (_, alice_orders) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::GET,
            "/api/v1/me/store/orders",
            None,
        )
        .await;
        assert!(
            alice_orders["items"].as_array().unwrap().is_empty(),
            "无可用节点时不得产生订单：{alice_orders}"
        );
    }

    /// 管理端订单列表带 username；用户数超过 200 仍正确；用户缺失的历史订单
    /// 左连接返回 null 而不是丢单或报错。
    #[tokio::test]
    async fn admin_order_list_joins_username_for_large_user_table_and_orphans() {
        let ctx = setup().await;
        let package = make_package(&ctx.state, "月付", Some(30), Some(1000), 0, true, None).await;
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.alice_cookie),
            Method::POST,
            "/api/v1/me/store/orders",
            Some(json!({ "package_id": package.id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let alice_order = body["order"]["id"].as_str().unwrap().to_string();

        // 直接插 205 个用户（避免 Argon2 哈希拖慢测试），再给其中一个建订单。
        let mut seeded_ids = Vec::new();
        for index in 0..205 {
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
            .execute(&ctx.state.db.pool)
            .await
            .unwrap();
            seeded_ids.push(id);
        }
        let member_id = seeded_ids.last().unwrap().clone();
        let repo::store::CreateOrderOutcome::Created(member_order) =
            repo::store::create_pending_order(
                &ctx.state.db.pool,
                &member_id,
                &package.id,
                None,
                None,
            )
            .await
            .unwrap()
        else {
            panic!("seed 用户应可创建订单");
        };

        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            "/api/v1/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        let alice_item = items
            .iter()
            .find(|item| item["id"] == alice_order.as_str())
            .expect("Alice 的订单必须在管理端列表");
        assert_eq!(alice_item["username"], "alice", "{alice_item}");
        let member_item = items
            .iter()
            .find(|item| item["id"] == member_order.id.as_str())
            .expect("seed 用户的订单必须在管理端列表");
        assert_eq!(member_item["username"], "member204", "{member_item}");
        assert_eq!(member_item["provider"], "manual", "{member_item}");

        // 制造历史孤儿订单：关掉该连接的 FK 后删掉用户，订单行保留。
        let mut conn = ctx.state.db.pool.acquire().await.unwrap();
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&mut *conn)
            .await
            .unwrap();
        sqlx::query("DELETE FROM users WHERE id = ?")
            .bind(&member_id)
            .execute(&mut *conn)
            .await
            .unwrap();
        drop(conn);
        let (status, body) = request(
            &ctx.app,
            Some(&ctx.admin_cookie),
            Method::GET,
            "/api/v1/orders",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let orphan = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == member_order.id.as_str())
            .expect("用户缺失时订单不能被 LEFT JOIN 丢掉");
        assert!(orphan["username"].is_null(), "{orphan}");
    }
}
