//! 用户端自助接口：所有数据都以会话用户为准，忽略任何传入的身份参数。
//!
//! 这里的每个 handler 都只接收 [`CurrentUser`]，**没有任何 `:id` 路径参数或
//! `user_id` 查询参数**；越权不可能靠「前端不显示」实现，必须在路由这层就不存在
//! 可指向别人的入口。

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;

use pierwave_domain::models::UserPackageView;
use pierwave_domain::subscribe::SubNode;
use pierwave_domain::subscription_alert::{evaluate, FetchEvent, LOOKBACK_SECS};
use pierwave_domain::user_telegram::{self as user_telegram_rules, NotificationKind};
use pierwave_domain::{password, repo};

use crate::auth::{CurrentUser, SESSION_COOKIE};
use crate::error::{AppError, AppResult};
use crate::routes::auth::ClientIp;
use crate::routes::public_url::{self, PublicBaseKind};
use crate::state::AppState;
use crate::throttle::{Key, LockoutScope, ThrottleKey};

const DEFAULT_EVENTS_LIMIT: i64 = 20;
const MAX_EVENTS_LIMIT: i64 = 200;

/// 订阅拉取记录的默认 / 最大返回条数（`GET /api/v1/me/subscription/fetches`）。
const DEFAULT_FETCHES_LIMIT: i64 = 50;
const MAX_FETCHES_LIMIT: i64 = 100;

/// `/me/summary` 节点分页的上限：单页最多 500 个节点。
///
/// 不传 `nodes_limit` 时保持旧契约（返回全部节点）；显式分页后客户端可以
/// 按 `nodes_offset` 逐页拉取，并用 `nodes_total` / `nodes_has_more` 判断
/// 是否还有下一页。
const MAX_NODES_LIMIT: usize = 500;

/// `/me/summary` 的节点分页参数。
///
/// 用 `Option<String>` 而不是 `Option<i64>`：Axum 对 `i64` 解析失败会返回
/// 框架默认的纯文本 400，客户端拿不到可翻译的 `code`。这里自己解析并返回
/// `me.summary_nodes_limit_invalid` / `me.summary_nodes_offset_invalid`。
#[derive(Debug, Default, Deserialize)]
pub struct SummaryQuery {
    /// 单页大小；缺省 = 旧契约（返回全部节点），显式值必须在 1..=500。
    pub nodes_limit: Option<String>,
    /// 起始下标；缺省 0，不能为负，且必须与 `nodes_limit` 一起使用。
    pub nodes_offset: Option<String>,
}

/// 解析并校验节点分页参数，返回 `(offset, limit)`；`limit = None` = 不分页。
fn parse_summary_node_page(query: &SummaryQuery) -> AppResult<(usize, Option<usize>)> {
    let limit = match query.nodes_limit.as_deref() {
        None => None,
        Some(raw) => {
            let raw = raw.trim();
            let limit = raw.parse::<usize>().map_err(|_| {
                AppError::coded(
                    "me.summary_nodes_limit_invalid",
                    Some(json!({ "min": 1, "max": MAX_NODES_LIMIT })),
                    "nodes_limit 必须是 1-500 的整数 / nodes_limit must be an integer between 1 and 500",
                )
            })?;
            if !(1..=MAX_NODES_LIMIT).contains(&limit) {
                return Err(AppError::coded(
                    "me.summary_nodes_limit_invalid",
                    Some(json!({ "min": 1, "max": MAX_NODES_LIMIT })),
                    "nodes_limit 必须是 1-500 的整数 / nodes_limit must be an integer between 1 and 500",
                ));
            }
            Some(limit)
        }
    };
    let offset = match query.nodes_offset.as_deref() {
        None => 0,
        Some(raw) => raw.trim().parse::<usize>().map_err(|_| {
            AppError::coded(
                "me.summary_nodes_offset_invalid",
                None,
                "nodes_offset 必须是非负整数 / nodes_offset must be a non-negative integer",
            )
        })?,
    };
    if offset > 0 && limit.is_none() {
        return Err(AppError::coded(
            "me.summary_nodes_pagination_invalid",
            None,
            "使用 nodes_offset 时必须同时传 nodes_limit / nodes_offset requires nodes_limit",
        ));
    }
    Ok((offset, limit))
}

/// 主套餐：优先取仍可用（active）的最新一张；没有可用的就退到最新一张，
/// 让「已过期 / 已用尽 / 已停用」仍然能在概览卡上如实显示，而不是变成空。
fn primary_package(packages: &[UserPackageView], now: i64) -> Option<&UserPackageView> {
    packages
        .iter()
        .rev()
        .find(|item| item.status_at(now) == "active")
        .or_else(|| packages.last())
}

/// 剩余天数：向上取整；已过期返回 0；永不过期返回 None。
fn days_left(expires_at: Option<i64>, now: i64) -> Option<i64> {
    expires_at.map(|expires_at| {
        // 饱和减法：历史脏数据可能是 i64::MAX / i64::MIN，绝不能让展示接口 panic。
        let seconds = expires_at.saturating_sub(now);
        if seconds <= 0 {
            0
        } else {
            // `seconds > 0` 且 <= i64::MAX：先减 1 再除，避免 `+ 86_399` 溢出。
            (seconds - 1) / 86_400 + 1
        }
    })
}

/// 「我的节点」展示的连接端点。
///
/// 直接取订阅模型 [`SubNode`]：`server` 与 [`SubNode::effective_port`] 就是
/// 导出器写进订阅的值，因此页面与订阅不可能出现两套地址。
/// 历史脏数据（地址为空 / 端口 0）只返回空串与 0，不拿服务器名、内网地址
/// 或 SNI 凑数——前端按「—」展示。
fn node_endpoint(node: &SubNode) -> (String, u16) {
    let address = node.server.trim();
    let port = node.effective_port();
    if address.is_empty() || port == 0 {
        return (String::new(), 0);
    }
    (address.to_string(), port)
}

/// 用户自助摘要。
///
/// 返回形状是给「我的」页面用的；`packages` / `traffic` / `subscription_url`
/// 是 P4 早期契约的字段，保留它们是为了旧前端在升级窗口内不白屏。
pub async fn summary(
    State(state): State<AppState>,
    Query(query): Query<SummaryQuery>,
    headers: HeaderMap,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    let (nodes_offset, nodes_limit) = parse_summary_node_page(&query)?;
    let now = repo::now();
    let packages = repo::user_packages::list_views_by_user(&state.db.pool, &user.0.id).await?;
    let (today_bytes, month_bytes) =
        repo::stats::subject_totals(&state.db.pool, &user.0.id, now).await?;

    let primary = primary_package(&packages, now);
    // 用量口径必须同时覆盖两条授权条件：
    // 1. `users.quota_bytes` 是跨套餐总闸（与 `eligible_pairs` 同一 SQL 比较
    //    `users.used_bytes >= users.quota_bytes`）。总闸用满时即使刚绑了新卡、
    //    生效实例自己的 used_bytes 还是 0，该用户也已经 0 节点——summary 必须
    //    显示 exhausted / remaining=0，不能拿生效实例的小计伪装 active。
    // 2. 没有触发账户总闸时，沿用生效实例口径：used = 生效实例 used_bytes 之和，
    //    quota = `clamped_total(aggregate_quota(active), users.quota_bytes)`，
    //    覆盖「旧卡用尽 + 新卡重新计」与多张生效卡累加。
    // 没有任何生效实例但有历史套餐时 used/quota 展示全部历史套餐聚合，
    // remaining 仍归零（与文档约定一致）；完全没有套餐时 remaining 为 null。
    let account_exceeded = user
        .0
        .quota_bytes
        .is_some_and(|quota| user.0.used_bytes >= quota);
    let active_packages: Vec<UserPackageView> = packages
        .iter()
        .filter(|item| item.status_at(now) == "active")
        .cloned()
        .collect();
    let active_used_bytes = active_packages
        .iter()
        .map(|item| item.used_bytes.max(0))
        .fold(0i64, i64::saturating_add);
    // 统一口径见 `models::active_usage`：账户总闸未满时，剩余额度同时受
    // 「active 卡余额」与「账户总闸余额」约束（历史旧卡已用仍占用总闸）。
    let (used_bytes, effective_limit, computed_remaining) = if account_exceeded {
        // 总闸是当前实际束缚：已用 / 上限都按账户聚合展示（explains exhausted）。
        (
            user.0.used_bytes.max(0).max(active_used_bytes),
            user.0.quota_bytes,
            Some(0),
        )
    } else if !active_packages.is_empty() {
        let usage = pierwave_domain::models::active_usage(
            active_used_bytes,
            pierwave_domain::models::aggregate_quota(&active_packages),
            user.0.used_bytes,
            user.0.quota_bytes,
        );
        (usage.used_bytes, usage.quota_bytes, usage.remaining_bytes)
    } else if !packages.is_empty() {
        // 全部实例已耗尽 / 过期 / 停用：仍把账号下各卡聚合展示，避免出现
        // 「已用 0 / 某张卡额度」的误导组合。
        let historical_used = packages
            .iter()
            .map(|item| item.used_bytes.max(0))
            .fold(0i64, i64::saturating_add);
        let historical_limit = pierwave_domain::subscribe::clamped_total(
            pierwave_domain::models::aggregate_quota(&packages),
            user.0.quota_bytes,
        )
        .and_then(|limit| i64::try_from(limit).ok());
        (historical_used, historical_limit, Some(0))
    } else {
        (0, None, None)
    };

    let status = if user.0.status != "active" {
        "disabled"
    } else if primary.is_none() {
        "none"
    } else if account_exceeded {
        "exhausted"
    } else if !active_packages.is_empty()
        && effective_limit.is_some_and(|limit| limit > 0 && used_bytes >= limit)
    {
        // 聚合额度（含账户闸）已到顶：和授权结果保持一致，不能显示 active 而节点为空。
        "exhausted"
    } else {
        primary.map(|item| item.status_at(now)).unwrap_or("none")
    };
    let remaining_bytes = if status == "exhausted" {
        Some(0)
    } else if !active_packages.is_empty() {
        computed_remaining
    } else if packages.is_empty() {
        None
    } else {
        Some(0)
    };

    // 续费提醒用的「下一次到期」：所有 active 实例中最小的非空到期；任一
    // active 实例永久（expires_at IS NULL）时返回 null，没有 active 也 null。
    let next_expires_at = if active_packages.is_empty()
        || active_packages.iter().any(|item| item.expires_at.is_none())
    {
        None
    } else {
        active_packages
            .iter()
            .filter_map(|item| item.expires_at)
            .min()
    };
    // 账号到期语义：任一 active 永久实例存在时账号永不过期，`days_left`
    // 必须为 null（不能拿另一张有限卡的到期当作账号到期）；否则保留原有
    // 主套餐（primary）语义。
    let has_active_permanent = active_packages.iter().any(|item| item.expires_at.is_none());
    let effective_days_left = if has_active_permanent {
        None
    } else {
        days_left(primary.and_then(|item| item.expires_at), now)
    };

    let package = primary.map(|item| {
        json!({
            "name": item.package_name,
            // 生效总额度（多卡聚合 / 账户闸 / 历史回退），与 usage.quota_bytes
            // 同一个值；旧客户端只看这个字段也不会再拿「最新一张卡限额」
            // 去对比所有卡的已用量。
            "traffic_limit": effective_limit,
            // 任一 active 永久实例存在时账号到期为 null（与 days_left /
            // userinfo 的 expire 省略一致），不能把主套餐里有限卡的到期
            // 当成账号到期。
            "expires_at": if has_active_permanent { None } else { item.expires_at },
            // 主套餐档位：只取主套餐实例引用模板的 `packages.speed_limit_kbps`，
            // 不做跨套餐/跨节点收敛；`0` / `null` 都表示不限。
            // 这是 Xray bufferSize 换算出的近似限速，不是精确带宽。
            "speed_limit_kbps": item.speed_limit_kbps,
        })
    });
    // 实际生效的最严档位：遍历当前用户所有可用节点（含多卡覆盖），取最小正数。
    // 与上面主套餐档位口径不同：`package.speed_limit_kbps` 只看主套餐模板，
    // 这里看授权结果；`null` = 当前没有可用节点，或所有可用节点都不限速。
    let effective_speed_limit_kbps =
        repo::authorization::strictest_speed_limit_for_user(&state.db.pool, &user.0.id).await?;

    // 节点可见性与订阅端点走同一套授权 SQL **以及同一套渲染过滤**：
    // 缺 REALITY 公钥 / SS 密码 / 服务器地址的节点不会出现在订阅里，
    // 也不能出现在这里的 `nodes` 中；它们只计入 `nodes_unavailable`。
    let secret = super::settings::subscription_secret(&state).await?;
    let rendered =
        super::subscribe::subscription_nodes_report(&state.db.pool, &user.0.id, &secret).await?;
    // 订阅内容最后更新时间：节点 / 服务器 / 套餐 / 规则模板 / 订阅模板 /
    // 用户凭据与配置的变更都会推进（见 repo::nodes::content_updated_at）。
    // 配置代次是全局的，因此任一相关配置变化都会反映到这里，不会永远停在
    // 短码重置时间。
    let content_updated_at = repo::nodes::content_updated_at(&state.db.pool, &user.0.id).await?;
    let node_ids: Vec<String> = rendered
        .sources
        .iter()
        .map(|row| row.node.id.clone())
        .collect();
    let node_local_updated =
        repo::nodes::config_updated_at_by_node(&state.db.pool, &node_ids).await?;
    let servers = repo::servers::list(&state.db.pool).await?;
    let server_names: std::collections::HashMap<String, String> = servers
        .iter()
        .map(|server| (server.id.clone(), server.name.clone()))
        .collect();
    let nodes: Vec<Value> = rendered
        .nodes
        .iter()
        // `nodes` 与 `sources` 同序一一对应；地址 / 端口取订阅模型，
        // 与导出器写进订阅的值完全是同一份（含 public_port 规则）。
        .zip(rendered.sources.iter())
        .map(|(node, row)| {
            let (address, port) = node_endpoint(node);
            let node_updated_at =
                content_updated_at.max(node_local_updated.get(&row.node.id).copied().unwrap_or(0));
            json!({
                "id": row.node.id,
                "name": row.node.name,
                "tag": row.node.tag,
                "protocol": row.node.protocol,
                "server_name": server_names.get(&row.node.server_id).cloned().unwrap_or_default(),
                // 仅当前会话用户授权范围内节点的真实地址 / 端口；
                // 空值保持 "" / 0，不编造、不回退到内网地址或 SNI。
                "address": address,
                "port": port,
                // 该节点相关配置（节点 / 服务器 / 套餐 / 规则 / 订阅模板 /
                // 凭据）的最后更新时间；旧前端没有此字段时回退到 content_updated_at。
                "updated_at": node_updated_at,
            })
        })
        .collect();

    // 节点是响应里最大的重复数组（每个节点 7 个字段）。显式传 `nodes_limit`
    // 时只返回当前页；不传时保持旧契约返回全部，旧前端无需改动。`nodes_total`
    // 始终是总分页数，与当前页长度无关。
    let nodes_total = nodes.len();
    let nodes = match nodes_limit {
        Some(limit) => nodes
            .into_iter()
            .skip(nodes_offset)
            .take(limit)
            .collect::<Vec<_>>(),
        None => nodes,
    };
    let nodes_returned = nodes.len();
    let nodes_has_more = nodes_offset.saturating_add(nodes_returned) < nodes_total;
    let nodes_next_offset = nodes_has_more.then_some(nodes_offset + nodes_returned);

    // 自助转发可选的服务器：与创建转发用**同一份**额度快照，避免出现
    // 「下拉里有服务器、但配额是 0」的矛盾状态。limit = 0 时一律返回空。
    // 每项带 `online`（只认 `servers.status = online`），供下拉标注健康状态。
    let forward_allowance =
        repo::packages::forward_allowance(&state.db.pool, &user.0.id, now).await?;
    let forward_servers = super::forwards::forward_server_options(&servers, &forward_allowance);
    // 空下拉必须能解释原因：历史套餐可能出现「有额度但白名单为空」，
    // 前端不能只看到一个空数组却没有任何可展示的理由。
    let forward_servers_reason = if !forward_servers.is_empty() {
        None
    } else if forward_allowance.limit > 0 {
        Some("package.forward_servers_empty")
    } else {
        Some("package.forward_limit_zero")
    };

    let short_code = user.0.short_code.clone();
    let subscription_base =
        public_url::resolve_checked(&state, &headers, PublicBaseKind::Subscription).await?;
    let subscription_url = public_url::subscription_url(&subscription_base, &short_code);
    Ok(Json(json!({
        "user": {
            "id": user.0.id,
            "username": user.0.username,
            // 当前数据模型没有 email 列；保留 null 让前端按「未填写」处理。
            "email": null,
            "role": user.0.role,
            "short_code": short_code,
            // 账户级累计用量（与 users.quota_bytes 同一个判定维度）。
            "used_bytes": user.0.used_bytes,
            "quota_bytes": user.0.quota_bytes,
            "quota_exceeded": account_exceeded,
        },
        "package": package,
        // 当前授权节点中最严的限速档位（kbps）；`null` = 无可用节点或全部不限。
        "effective_speed_limit_kbps": effective_speed_limit_kbps,
        "usage": {
            "used_bytes": used_bytes,
            // 生效总额度（多卡聚合 / 账户总闸 / 历史回退）；null = 不限或没有套餐。
            "quota_bytes": effective_limit,
            "remaining_bytes": remaining_bytes,
            "days_left": effective_days_left,
            // 续费提醒口径：所有 active 实例中最早的非空到期；active 永久实例
            // 存在、或没有 active 实例时为 null。前端改用它做续费提醒。
            "next_expires_at": next_expires_at,
            "status": status,
        },
        "nodes": nodes,
        // 分页元数据（纯增量；旧客户端忽略）。`nodes_limit = 0` 表示未分页，
        // 此时 `nodes` 仍是全部节点，`nodes_has_more = false`。
        "nodes_total": nodes_total,
        "nodes_offset": nodes_offset,
        "nodes_limit": nodes_limit.unwrap_or(0),
        "nodes_has_more": nodes_has_more,
        "nodes_next_offset": nodes_next_offset,
        // 在套餐/用户范围内、但无法生成订阅配置的节点数（缺 REALITY 公钥、
        // 缺 SS 密码、服务器地址未上报等）。`nodes.len() + nodes_unavailable`
        // 才是范围内 enabled 节点的总数。
        "nodes_unavailable": rendered.unavailable,
        // 普通用户建自助转发时的服务器下拉；只含当前有权创建的服务器。
        "forward_limit": forward_allowance.limit,
        "forward_servers": forward_servers,
        // `null` = 有可选服务器；空数组时给出可翻译的原因码。
        "forward_servers_reason": forward_servers_reason,
        "subscription": {
            "url": subscription_url,
            "updated_at": user.0.short_code_updated_at,
            // 订阅内容最后一次变化的时间（配置变更 / 凭据轮换），前端
            // `subscriptionContentUpdatedAt` 优先读取它；短码重置时间仍由
            // `updated_at` 单独表达，不再混用。
            "content_updated_at": content_updated_at,
        },
        // 兼容字段（P4 旧契约）；新页面只用上面的结构化字段。
        "packages": packages,
        "traffic": { "today_bytes": today_bytes, "month_bytes": month_bytes },
        "subscription_url": subscription_url,
    })))
}

#[derive(Deserialize)]
pub struct DaysQuery {
    #[serde(default = "default_days")]
    pub days: i64,
}

fn default_days() -> i64 {
    7
}

pub async fn traffic(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<DaysQuery>,
) -> AppResult<Json<Value>> {
    if !(1..=90).contains(&query.days) {
        return Err(AppError::coded(
            "stats.days_invalid",
            Some(json!({ "min": 1, "max": 90 })),
            "days 需在 1-90 之间",
        ));
    }
    let days =
        repo::stats::traffic_trend_for_subject(&state.db.pool, repo::now(), query.days, &user.0.id)
            .await?;
    Ok(Json(json!({ "days": days })))
}

#[derive(Deserialize)]
pub struct ForwardTrafficDaysQuery {
    pub days: Option<String>,
}

/// `GET /api/v1/me/forward-traffic`：当前会话用户的转发 + 链入口日表（只读）。
///
/// 与管理员接口同一份仓储实现，但**不接受任何身份参数**：`user_id` 永远取自
/// 会话，响应里也不含 `user_name`（用户看自己，不需要再回显一次名字）。
///
/// 迁移 0073 起响应同时带链入口用量，**旧字段一个不变**（`totals` / `days[].day`
/// / `days[].bytes` / `days[].weighted` / `by_forward`），新增：
///
/// * `days[].chain_bytes` / `days[].chain_weighted`：同一天的链入口原始/加权字节；
/// * `chain_totals`：窗口内链入口合计。
///
/// 选择扩展现有接口而不是新开 `/me/chain-traffic`：两类流量共享同一个
/// `days` 窗口与补零规则，一次请求就能画出「转发 vs 链」两条线，也避免前端
/// 为同一张图发两个请求、各自处理窗口边界。`totals` 仍只代表普通转发，
/// 链的口径单独放在 `chain_totals`，跨类型相加由调用方决定。
pub async fn forward_traffic(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<ForwardTrafficDaysQuery>,
) -> AppResult<Json<Value>> {
    let days = super::forwards::parse_forward_traffic_days(query.days.as_deref())?;
    let now = repo::now();
    let report = repo::forward_traffic::summary(
        &state.db.pool,
        now,
        days,
        repo::forward_traffic::SummaryFilter {
            user_id: Some(&user.0.id),
            forward_id: None,
        },
    )
    .await?;
    let chain = repo::chain_traffic::summary(&state.db.pool, now, days, Some(&user.0.id)).await?;

    // 两条线的日窗口完全相同（同一天数、同一套补零），按 `day` 合并；
    // 缺失的 chain 日期视为 0，而不是跳过——前端拿到的数组长度恒为 days。
    let chain_by_day: std::collections::HashMap<&str, (i64, i64)> = chain
        .days
        .iter()
        .map(|row| (row.day.as_str(), (row.bytes, row.weighted)))
        .collect();
    let days: Vec<Value> = report
        .days
        .into_iter()
        .map(|row| {
            let (chain_bytes, chain_weighted) = chain_by_day
                .get(row.day.as_str())
                .copied()
                .unwrap_or((0, 0));
            json!({
                "day": row.day,
                "bytes": row.bytes,
                "weighted": row.weighted,
                "chain_bytes": chain_bytes,
                "chain_weighted": chain_weighted,
            })
        })
        .collect();

    let by_forward: Vec<Value> = report
        .by_forward
        .into_iter()
        .map(|row| {
            json!({
                "forward_id": row.forward_id,
                "name": row.name,
                "forward_deleted": row.forward_deleted,
                "user_id": row.user_id,
                "bytes": row.bytes,
                "weighted": row.weighted,
            })
        })
        .collect();
    Ok(Json(json!({
        "totals": report.totals,
        "chain_totals": chain.totals,
        "days": days,
        "by_forward": by_forward,
    })))
}

/// 按节点用量默认 / 最大窗口（`GET /api/v1/me/node-usage`）。
const DEFAULT_NODE_USAGE_DAYS: i64 = 7;
const MAX_NODE_USAGE_DAYS: i64 = 30;

#[derive(Deserialize)]
pub struct NodeUsageQuery {
    /// 缺省 7；非整数或不在 1..=30 内一律 400。
    pub days: Option<String>,
}

fn parse_node_usage_days(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_NODE_USAGE_DAYS);
    };
    let days = raw.trim().parse::<i64>().map_err(|_| {
        AppError::coded(
            "node_usage.days_invalid",
            Some(json!({ "min": 1, "max": MAX_NODE_USAGE_DAYS })),
            format!("days 必须是 1-{MAX_NODE_USAGE_DAYS} 的整数"),
        )
    })?;
    if !(1..=MAX_NODE_USAGE_DAYS).contains(&days) {
        return Err(AppError::coded(
            "node_usage.days_invalid",
            Some(json!({ "min": 1, "max": MAX_NODE_USAGE_DAYS })),
            format!("days 必须在 1-{MAX_NODE_USAGE_DAYS} 之间"),
        ));
    }
    Ok(days)
}

/// `GET /api/v1/me/node-usage?days=7`：当前用户近 N 天按节点的加权用量。
///
/// * 数据只来自 `traffic_node_daily` 且 `user_id = 当前会话用户`，没有
///   `user_id` 参数，也不接受任何身份参数；
/// * 返回窗口内**所有**有历史用量的节点行，不再被当前授权范围过滤；
///   仍在当前套餐/授权范围的标记 `in_scope = true`，因过期 / 用尽 / 停用 /
///   移出套餐而当前不可用的标记 `in_scope = false`，历史照常展示；
/// * 节点被删除后历史行仍在，这类行用 `node_deleted = true` +
///   `node_name = "已删除"` 回显（此时 `in_scope` 也必然是 false）。历史行
///   没有 `node_id`（迁移前数据 / seed 数据）时，repo 会按
///   `(server_id, node_tag)` 回退解析到当前节点，解析得到就不算已删除；
/// * `share` 的分母是本次返回的**全部**节点用量之和（0..1）；总量为 0 时一律 0。
pub async fn node_usage(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<NodeUsageQuery>,
) -> AppResult<Json<Value>> {
    let days = parse_node_usage_days(query.days.as_deref())?;
    let allowed =
        repo::authorization::eligible_node_ids_for_user(&state.db.pool, &user.0.id).await?;
    let rows =
        repo::traffic::node_usage_for_user(&state.db.pool, &user.0.id, repo::now(), days).await?;

    // 分母包含所有历史行（含当前不可用 / 已删除的节点），与「返回的全部行」一致。
    let total_bytes = rows
        .iter()
        .fold(0i64, |total, row| total.saturating_add(row.bytes));
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            // repo 已把 NULL node_id 按 (server_id, node_tag) 回退解析；仍然为
            // None 说明节点确实不存在（id 查不到或 tag 也查不到）。
            let node_deleted = row.node_id.is_none();
            // 只有仍存在、且仍在当前套餐授权范围内的节点才算 in_scope。
            let in_scope = row
                .node_id
                .as_deref()
                .is_some_and(|node_id| allowed.contains(node_id));
            let share = if total_bytes > 0 {
                (row.bytes as f64 / total_bytes as f64).clamp(0.0, 1.0)
            } else {
                0.0
            };
            json!({
                "node_id": row.node_id,
                "node_name": row.node_name.unwrap_or_else(|| "已删除".to_string()),
                "server_name": row.server_name.unwrap_or_default(),
                "bytes": row.bytes,
                "share": share,
                "in_scope": in_scope,
                "node_deleted": node_deleted,
            })
        })
        .collect();

    Ok(Json(json!({ "days": days, "items": items })))
}

/// `GET /api/v1/me/node-status`：当前用户可渲染节点的服务器在线状态与 24h 指标。
///
/// 节点 → 服务器映射与 `/me/summary.nodes` 同源（`subscription_nodes_report`），
/// 因此节点授权/渲染过滤只有一份实现。`online` 只认 `servers.status = online`；
/// `latency_ms` / `uptime_24h` 来自 24h 聚合，没有采样时 `has_data = false`
/// 且两个指标都是 `null`，绝不补 0。
///
/// 24h 聚合优先读 5 分钟 rollup（迁移 0082 的 counts），只为当前用户节点涉及的
/// 服务器查询；某台服务器整窗没有可用 rollup、或 rollup 只覆盖部分窗口时才回退
/// 原始 `server_samples`。响应字段与前端契约完全不变。
pub async fn node_status(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    let now = repo::now();
    let secret = super::settings::subscription_secret(&state).await?;
    let rendered =
        super::subscribe::subscription_nodes_report(&state.db.pool, &user.0.id, &secret).await?;
    let servers = repo::servers::list(&state.db.pool).await?;
    let server_by_id: std::collections::HashMap<&str, &pierwave_domain::models::Server> = servers
        .iter()
        .map(|server| (server.id.as_str(), server))
        .collect();
    // 只查当前用户节点涉及的服务器：节点可能共用服务器，先排序去重；空集合
    // 直接返回空结果，不会回落成全站扫描。
    let mut server_ids: Vec<String> = rendered
        .sources
        .iter()
        .map(|row| row.node.server_id.clone())
        .collect();
    server_ids.sort_unstable();
    server_ids.dedup();
    let metrics =
        repo::server_samples::uptime_metrics_filtered(&state.db.pool, now, Some(&server_ids))
            .await?;
    let metrics_by_server: std::collections::HashMap<
        &str,
        &pierwave_domain::models::ServerUptimeMetrics,
    > = metrics
        .iter()
        .map(|row| (row.server_id.as_str(), row))
        .collect();

    let items: Vec<Value> = rendered
        .nodes
        .iter()
        .zip(rendered.sources.iter())
        .map(|(_node, row)| {
            let server = server_by_id.get(row.node.server_id.as_str());
            let metric = metrics_by_server.get(row.node.server_id.as_str());
            // 可用率按采样行数算，避免把「有数据但采样少」的服务器平均成
            // 一个漂亮数字；没有采样的服务器保持 null。
            let uptime_24h = metric.filter(|metric| metric.samples > 0).map(|metric| {
                let percent = metric.online_samples as f64 / metric.samples as f64 * 100.0;
                (percent * 10.0).round() / 10.0
            });
            json!({
                "node_id": row.node.id,
                "node_name": row.node.name,
                "server_name": server.map(|server| server.name.clone()).unwrap_or_default(),
                "online": server.is_some_and(|server| server.status == "online"),
                "latency_ms": metric.and_then(|metric| metric.latency_ms),
                "uptime_24h": uptime_24h,
                "last_seen_at": server.and_then(|server| server.last_seen_at),
                "has_data": metric.is_some(),
            })
        })
        .collect();

    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct ChangePassword {
    pub old_password: String,
    pub new_password: String,
}

#[derive(Deserialize)]
pub struct EventsQuery {
    /// 返回条数；缺省 20，非法值 400，越界夹到 1..=200。
    pub limit: Option<String>,
}

/// 自己的断流/恢复事件。复用 `enforcement_events` 表，按会话用户过滤。
pub async fn events(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<EventsQuery>,
) -> AppResult<Json<Value>> {
    let limit = match query.limit.as_deref() {
        None => DEFAULT_EVENTS_LIMIT,
        Some(raw) => raw.trim().parse::<i64>().map_err(|_| {
            AppError::coded(
                "query.limit_invalid",
                Some(json!({ "min": 1, "max": MAX_EVENTS_LIMIT })),
                format!("limit 必须是 1-{MAX_EVENTS_LIMIT} 的整数"),
            )
        })?,
    }
    .clamp(1, MAX_EVENTS_LIMIT);

    let items = repo::enforcement::list_events_for_user(&state.db.pool, &user.0.id, limit).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct FetchesQuery {
    /// 返回条数；缺省 50，非整数或不在 1..=100 内一律 400。
    pub limit: Option<String>,
}

/// `GET /api/v1/me/subscription/fetches`：自己的订阅拉取记录，最新在前。
///
/// 只按会话用户过滤；`is_new_client` 由仓储在写入时定值并落库（迁移 0072），
/// 所以翻页、裁剪都不会把老客户端误标成「首次」。
pub async fn subscription_fetches(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<FetchesQuery>,
) -> AppResult<Json<Value>> {
    let limit = match query.limit.as_deref() {
        None => DEFAULT_FETCHES_LIMIT,
        Some(raw) => raw.trim().parse::<i64>().map_err(|_| {
            AppError::coded(
                "query.limit_invalid",
                Some(json!({ "min": 1, "max": MAX_FETCHES_LIMIT })),
                format!("limit 必须是 1-{MAX_FETCHES_LIMIT} 的整数"),
            )
        })?,
    };
    if !(1..=MAX_FETCHES_LIMIT).contains(&limit) {
        return Err(AppError::coded(
            "query.limit_out_of_range",
            Some(json!({ "min": 1, "max": MAX_FETCHES_LIMIT })),
            format!("limit 必须在 1-{MAX_FETCHES_LIMIT} 之间"),
        ));
    }

    let rows = repo::subscription_fetches::list_for_user(&state.db.pool, &user.0.id, limit).await?;
    // 列表按 fetched_at 倒序，第一条就是全量历史里最近的一次拉取（不只是这一页）。
    let last_fetched_at = rows.first().map(|row| row.fetched_at);
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id,
                "fetched_at": row.fetched_at,
                "ip": row.ip,
                "client": row.client,
                "target": row.target,
                "is_new_client": row.is_new_client,
            })
        })
        .collect();
    Ok(Json(json!({
        "last_fetched_at": last_fetched_at,
        "items": items,
    })))
}

/// `GET /api/v1/me/security/subscription-alert`：订阅链接泄露启发式。
///
/// 只读、**只提醒不拦截**：不改订阅响应，也不触发限流或封禁。固定统计最近
/// 24 小时（[`LOOKBACK_SECS`]），窗口与阈值见
/// [`pierwave_domain::subscription_alert`]。
///
/// `datacenter_ip` 暂不可用：仓库没有 GeoIP / ASN 数据源，不用私有地址或
/// 机房网段猜测硬编码；因此 `reasons` 永远不会返回该值（见 `docs/SUBSCRIBE.md`
/// 第 9 节的响应字段说明）。
pub async fn subscription_alert(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    let now = repo::now();
    let alert = subscription_alert_for_user(&state, &user.0.id, now).await?;
    let _ = enqueue_leak_alert(&state, &user.0.id, &alert, now).await;
    Ok(Json(json!({
        "suspected": alert.suspected,
        "level": alert.level.as_str(),
        "reasons": alert.reasons.iter().map(|reason| reason.as_str()).collect::<Vec<_>>(),
        "window_seconds": alert.window_seconds,
        "distinct_ips": alert.distinct_ips,
        "fetch_count": alert.fetch_count,
        "last_fetched_at": alert.last_fetched_at,
    })))
}

/// 只做评估、不写库：读取该用户最近 24 小时的拉取记录并跑启发式。
///
/// 抽出来给 `GET /me/security/subscription-alert` 与订阅入口的拉取后检查共用，
/// 两边保证同一套阈值/窗口口径。
pub(crate) async fn subscription_alert_for_user(
    state: &AppState,
    user_id: &str,
    now: i64,
) -> AppResult<pierwave_domain::subscription_alert::SubscriptionAlert> {
    let since = now.saturating_sub(LOOKBACK_SECS);
    let rows = repo::subscription_fetches::list_since(&state.db.pool, user_id, since).await?;
    let events: Vec<FetchEvent<'_>> = rows
        .iter()
        .map(|row| FetchEvent {
            fetched_at: row.fetched_at,
            ip: row.ip.as_deref(),
            user_agent: row.user_agent.as_deref(),
        })
        .collect();
    Ok(evaluate(now, &events))
}

/// 疑似泄露时按「用户 + 自然日」的既有 `dedupe_key` 入队一条预警。
///
/// 入队失败不影响调用方（通知是旁路）；未绑定用户由 `enqueue` 内部跳过
/// （不占 outbox 行）；偏好默认关闭时 outbox 发送阶段会跳过（既有语义）。
async fn enqueue_leak_alert(
    state: &AppState,
    user_id: &str,
    alert: &pierwave_domain::subscription_alert::SubscriptionAlert,
    now: i64,
) -> bool {
    if alert.level.as_str() != "warning" {
        return false;
    }
    let business_date = pierwave_domain::time::business_date(now);
    crate::user_telegram::enqueue(
        state,
        user_id,
        NotificationKind::Leak,
        user_telegram_rules::leak_dedupe_key(user_id, &business_date),
        json!({
            "distinct_ips": alert.distinct_ips,
            "reasons": alert.reasons.iter().map(|reason| reason.as_str()).collect::<Vec<_>>(),
        }),
    )
    .await
}

/// 评估一个用户的最近 24 小时拉取并（warning 时）按日去重入队。
///
/// 订阅入口的拉取后检查与后台周期扫描共用这一份逻辑：
/// * 同一用户同一自然日使用同一个 `leak_dedupe_key`，谁先入队谁生效，
///   另一边 `INSERT OR IGNORE` 返回 false，不会重复通知；
/// * 返回是否真的插入了新的 outbox 行；
/// * 只读拉取记录与写 outbox，不改订阅响应、不影响拉取请求。
pub(crate) async fn evaluate_and_enqueue_leak_alert(
    state: &AppState,
    user_id: &str,
    now: i64,
) -> AppResult<bool> {
    let alert = subscription_alert_for_user(state, user_id, now).await?;
    Ok(enqueue_leak_alert(state, user_id, &alert, now).await)
}

/// 订阅入口写完拉取记录后的旁路检查：不等用户打开门户，疑似泄露立即入队。
///
/// 只对已绑定 Telegram 的用户扫描最近 24 小时记录（未绑定没有投递目标，
/// 直接 no-op，避免把订阅热路径的查询次数浪费在他们身上）；失败只记 warn，
/// 绝不能把一次成功的订阅拉取变成 500。
pub(crate) async fn check_leak_alert_after_fetch(state: &AppState, user_id: &str, now: i64) {
    match repo::user_telegram::binding(&state.db.pool, user_id).await {
        Ok(None) => return,
        Ok(Some(_)) => {}
        Err(error) => {
            tracing::warn!(
                user = %user_id,
                error = %error,
                "读取 Telegram 绑定失败，跳过订阅泄露检查"
            );
            return;
        }
    }
    match evaluate_and_enqueue_leak_alert(state, user_id, now).await {
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(
                user = %user_id,
                error = %error,
                "订阅泄露检查失败（已忽略，不影响订阅）"
            );
        }
    }
}

/// 重置自己的订阅短码与凭据世代：旧链接立即 404、旧节点 UUID 同时轮换，
/// 返回新 URL。
///
/// 只改会话用户这一行；`id` 不接受任何请求参数。凭据世代在同一 `UPDATE`
/// 中原子 +1，之后订阅渲染与 desired / Xray client 都派生新 UUID / SS 密码；
/// 这里立即触发一次全量下发，让服务器上的旧 client 也失效（失败由写队列
/// 重试 + 60 秒失败 apply 自愈兜底，不把已提交的重置变成错误响应）。
/// 审计里只记「谁在什么时候重置」，不记短码 / 凭据本身。
pub async fn reset_subscription(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    // 先把该用户有资格的服务器算出来，并在重置前为「升级前成功应用、尚无快照」
    // 的服务器补一份实际运行的旧凭据快照；否则第一次重置就失败时没有旧 UUID 可回退。
    let eligible_servers = servers_with_user_grants(&state, &user.0.id).await;
    if let Ok(server_ids) = &eligible_servers {
        for server_id in server_ids {
            match repo::servers::find_by_id(&state.db.pool, server_id).await {
                Ok(server) => {
                    if let Err(error) =
                        super::desired::bootstrap_applied_credential_plan(&state, &server).await
                    {
                        tracing::debug!(
                            server = %server.name,
                            error = %error,
                            "重置前回填订阅凭据快照失败（忽略）"
                        );
                    }
                }
                Err(error) => tracing::debug!(
                    server_id,
                    error = %error,
                    "读取服务器失败，跳过重置前凭据快照回填"
                ),
            }
        }
    }

    let (short_code, updated_at) = match repo::users::reset_short_code(&state.db.pool, &user.0.id)
        .await?
    {
        repo::users::ResetShortCodeOutcome::Reset {
            short_code,
            updated_at,
        } => (short_code, updated_at),
        repo::users::ResetShortCodeOutcome::NotFound => {
            return Err(AppError::not_found("user.not_found", None, "资源不存在"));
        }
        repo::users::ResetShortCodeOutcome::TooSoon { retry_after_secs } => {
            return Err(AppError::too_many_requests(
                "subscription.reset_too_frequent",
                retry_after_secs,
                format!(
                    "订阅链接每 {cooldown} 秒只能重置一次，请 {retry_after_secs} 秒后再试 / \
                     Subscription links can be reset once every {cooldown} seconds; retry in {retry_after_secs} seconds",
                    cooldown = repo::users::RESET_SHORT_CODE_COOLDOWN_SECS,
                ),
            ));
        }
    };

    crate::audit::record(
        &state,
        &user.0,
        "user.reset_subscription",
        &user.0.id,
        json!({ "updated_at": updated_at }),
    )
    .await;

    // 旧链接 404 之外还必须让节点上的旧 UUID / SS 密码失效：只重新渲染并
    // 下发**该用户实际有资格的服务器**（凭据只出现在这些服务器的配置里），
    // 不再为了一个用户的链接重置把全站所有服务器 xray 都重启一遍。失败不能
    // 让已提交的凭据轮换回滚（响应仍 200），留日志并依赖既有队列重试 /
    // 失败 apply 自愈。
    //
    // 生产路径把重新下发并入 30 秒窗口：多个会员在窗口内各自重置时，同一
    // 服务器只按最新凭据版本 apply 一次，避免 N 个会员各自触发一次 xray 重启。
    // 测试（窗口 0）仍走原来的即时等待路径，保持既有断言。
    match eligible_servers {
        Ok(server_ids) => {
            if state.reset_apply_window.is_zero() {
                if let Err(error) =
                    super::desired::write_apply_servers_lenient(&state, &headers, &server_ids).await
                {
                    tracing::warn!(
                        user_id = %user.0.id,
                        error = %error,
                        "重置订阅凭据后重新下发失败；新凭据已落库，后台重试会继续收敛"
                    );
                }
            } else {
                republish_servers_coalesced(&state, &headers, &server_ids).await;
            }
        }
        Err(error) => {
            tracing::warn!(
                user_id = %user.0.id,
                error = %error,
                "重置订阅凭据后查询有资格的服务器失败；新凭据已落库，稍后由对账收敛"
            );
        }
    }

    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Subscription).await?;
    Ok(Json(json!({
        "url": public_url::subscription_url(&base, &short_code),
        "updated_at": updated_at,
    })))
}

/// 重置订阅后的延迟合并下发：首次重置把同一服务器的批次推后 `reset_apply_window`，
/// 窗口内多次重置并入同一批；不等待 Agent 确认（响应不阻塞），失败仍由写队列重试。
async fn republish_servers_coalesced(state: &AppState, headers: &HeaderMap, server_ids: &[String]) {
    if server_ids.is_empty() {
        return;
    }
    let base = match public_url::resolve_checked(state, headers, PublicBaseKind::Agent).await {
        Ok(base) => base,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "重置订阅凭据后解析 Agent 下发地址失败；新凭据已落库，稍后由对账收敛"
            );
            return;
        }
    };
    for server_id in server_ids {
        // 结果接收端故意丢弃：重置响应不等 30 秒窗口，也不等 Agent ACK。
        // 批次仍由 WriteApplyQueue 独立任务执行；失败时队列会按既有规则重试。
        let _receiver =
            state
                .write_apply
                .enqueue_after(state, server_id, &base, state.reset_apply_window);
    }
}

/// 该会员当前真正有节点资格（`eligible_pairs_for_user` 非空）的、且有期望态
/// 的服务器 id。重置订阅凭据只需要 bump 这些服务器的配置版本。
async fn servers_with_user_grants(state: &AppState, user_id: &str) -> AppResult<Vec<String>> {
    let server_ids = repo::servers::list_ids_with_desired_config(&state.db.pool).await?;
    let mut selected = Vec::new();
    for server_id in server_ids {
        let pairs =
            repo::authorization::eligible_pairs_for_user(&state.db.pool, &server_id, user_id)
                .await?;
        if !pairs.is_empty() {
            selected.push(server_id);
        }
    }
    Ok(selected)
}

/// 修改自己的密码：校验旧密码 → 更新 hash → 吊销其它会话（保留当前 token）。
pub async fn change_password(
    State(state): State<AppState>,
    ip: ClientIp,
    user: CurrentUser,
    jar: CookieJar,
    Json(req): Json<ChangePassword>,
) -> AppResult<Json<Value>> {
    // 旧密码校验也要限流：按 (用户名, IP) 单独计数，不占用登录失败桶，
    // 避免拿到会话的人靠暴力猜旧密码提权，也不会把正常登录连坐锁死。
    let ip_key =
        ip.0.map(|addr| addr.throttle_key())
            .unwrap_or(ThrottleKey::Unknown);
    let key = Key::new(user.0.username.clone(), ip_key);
    if let Err(retry_after) = state
        .password_change_throttle
        .reserve(&key, LockoutScope::PairOnly)
    {
        return Err(AppError::TooManyAttempts(retry_after));
    }
    // 旧密码同样跑一次 Argon2：放到 blocking 线程池，不能阻塞 tokio worker。
    let old_password = req.old_password.clone();
    let password_hash = user.0.password_hash.clone();
    let old_password_ok =
        match tokio::task::spawn_blocking(move || password::verify(&old_password, &password_hash))
            .await
        {
            Ok(ok) => ok,
            Err(error) => {
                tracing::error!(error = %error, "改密码旧密码校验的 blocking 任务失败");
                false
            }
        };
    if !old_password_ok {
        return Err(AppError::WrongPassword);
    }
    let min = password::MIN_LENGTH;
    if req.new_password.chars().count() < min {
        return Err(AppError::coded(
            "user.password_too_short",
            Some(json!({ "min": min })),
            format!("新密码至少 {min} 位"),
        ));
    }
    password::validate_max_bytes(&req.new_password)?;

    if !repo::users::set_password(&state.db.pool, &user.0.id, &req.new_password).await? {
        return Err(AppError::not_found("user.not_found", None, "资源不存在"));
    }
    state.password_change_throttle.clear(&key);

    let token = jar
        .get(SESSION_COOKIE)
        .map(|cookie| cookie.value().to_string())
        .ok_or_else(|| AppError::unauthorized("auth.unauthorized", None, "未登录"))?;
    let revoked = repo::sessions::delete_others(&state.db.pool, &user.0.id, &token).await?;
    tracing::info!(user_id = %user.0.id, revoked, "密码已更新，其它会话已吊销");

    // 只记「改过密码」这件事，detail 里绝不出现新/旧密码。
    crate::audit::record(
        &state,
        &user.0,
        "password.change",
        &user.0.id,
        json!({ "revoked_sessions": revoked }),
    )
    .await;

    Ok(Json(json!({ "ok": true })))
}

/// 当前用户的通知偏好（所有 kind，未落行的用默认值）。
async fn preferences_json(
    pool: &SqlitePool,
    user_id: &str,
) -> AppResult<serde_json::Map<String, Value>> {
    let rows = repo::user_telegram::pref_rows(pool, user_id).await?;
    let mut prefs = serde_json::Map::new();
    for kind in NotificationKind::ALL {
        let enabled = rows
            .iter()
            .find(|(saved_kind, _)| saved_kind == kind.as_str())
            .map(|(_, enabled)| *enabled)
            .unwrap_or_else(|| kind.default_enabled());
        prefs.insert(kind.as_str().to_string(), json!(enabled));
    }
    Ok(prefs)
}

/// `GET /api/v1/me/telegram`：绑定状态 + 打码后的 chat + 通知偏好。
///
/// 永远只读会话用户自己的绑定；`chat_id` 明文只用于内部投递，这里只返回
/// `chat_masked`，管理员接口也没有读取他人 chat 的入口。
pub async fn telegram_get(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    let binding = repo::user_telegram::binding(&state.db.pool, &user.0.id).await?;
    let prefs = preferences_json(&state.db.pool, &user.0.id).await?;
    Ok(Json(json!({
        "bound": binding.is_some(),
        "username": binding.as_ref().and_then(|binding| binding.username.clone()),
        "chat_masked": binding
            .as_ref()
            .map(|binding| user_telegram_rules::mask_chat_id(&binding.chat_id)),
        "prefs": prefs,
    })))
}

/// 把 PATCH 里的 `locale` 规范化成受支持的值；不传 = `None`（由 Telegram 语言决定）。
fn parse_bind_locale(body: &Value) -> AppResult<Option<&'static str>> {
    let Some(value) = body.get("locale") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            "me.telegram_locale_invalid",
            Some(json!({ "supported": ["zh-CN", "en"] })),
            "locale 必须是字符串 / locale must be a string",
        )
    })?;
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Ok(None);
    }
    if lower == "zh" || lower == "zh-cn" || lower.starts_with("zh-") {
        return Ok(Some("zh-CN"));
    }
    if lower == "en" || lower.starts_with("en-") {
        return Ok(Some("en"));
    }
    Err(AppError::coded(
        "me.telegram_locale_invalid",
        Some(json!({ "supported": ["zh-CN", "en"] })),
        "locale 只支持 zh-CN 或 en / locale must be zh-CN or en",
    ))
}

/// `POST /api/v1/me/telegram/bind-code`：生成 10 分钟、单次使用的绑定码与深链。
///
/// 深链需要 bot 用户名；没有缓存时调用 `getMe` 并写回设置。Bot 未配置或不可达
/// 时返回 503，绝不返回一个打不开的链接。
pub async fn telegram_bind_code(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let locale = parse_bind_locale(&body)?;
    let settings = state.settings.get_or_load(&state.db).await;
    if settings.user_bot_token.is_empty() {
        return Err(AppError::service_unavailable(
            "me.telegram_bot_unavailable",
            None,
            "管理员尚未配置用户 Telegram Bot / the user Telegram bot is not configured",
        ));
    }
    // 始终走缓存入口：它会按当前 Bot Token 的指纹判断用户名是否过期，
    // 换 Token 后不会继续把用户引向旧 Bot。
    let username = crate::user_telegram::cache_bot_username(&state, &settings.user_bot_token)
        .await
        .ok_or_else(|| {
            AppError::service_unavailable(
                "me.telegram_bot_unavailable",
                None,
                "用户 Telegram Bot 暂不可用，请稍后再试 / the user Telegram bot is \
                 temporarily unavailable, please try again later",
            )
        })?;

    let code = user_telegram_rules::generate_bind_code();
    let now = repo::now();
    let expires_at = now.saturating_add(user_telegram_rules::BIND_CODE_TTL_SECS);
    repo::user_telegram::create_bind_code(
        &state.db.pool,
        &code,
        &user.0.id,
        locale,
        now,
        expires_at,
    )
    .await?;

    Ok(Json(json!({
        "code": code,
        "deep_link": user_telegram_rules::bind_deep_link(&username, &code),
        "expires_at": expires_at,
    })))
}

/// `DELETE /api/v1/me/telegram`：解绑当前用户的 chat。
pub async fn telegram_unbind(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    let removed = repo::user_telegram::unbind(&state.db.pool, &user.0.id).await?;
    Ok(Json(
        json!({ "ok": true, "bound": false, "removed": removed }),
    ))
}

/// `PATCH /api/v1/me/telegram/prefs`：只改会话用户自己的一个 kind。
pub async fn telegram_update_prefs(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let kind = body
        .get("kind")
        .and_then(Value::as_str)
        .and_then(NotificationKind::from_name)
        .ok_or_else(|| {
            AppError::coded(
                "me.telegram_kind_invalid",
                Some(json!({
                    "supported": NotificationKind::ALL
                        .iter()
                        .map(|kind| kind.as_str())
                        .collect::<Vec<_>>()
                })),
                "未知的通知类型 / unknown notification kind",
            )
        })?;
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            AppError::coded(
                "me.telegram_enabled_invalid",
                None,
                "enabled 必须是布尔值 / enabled must be a boolean",
            )
        })?;
    repo::user_telegram::set_pref(&state.db.pool, &user.0.id, kind.as_str(), enabled).await?;
    let prefs = preferences_json(&state.db.pool, &user.0.id).await?;
    Ok(Json(json!({ "ok": true, "prefs": prefs })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::time;
    use pierwave_domain::Db;

    use std::collections::BTreeMap;

    use pierwave_domain::subscribe::SubNode;

    #[test]
    fn days_left_saturates_extreme_timestamps_without_panicking() {
        assert_eq!(days_left(None, 0), None);
        assert_eq!(days_left(Some(0), 86_400), Some(0));
        assert_eq!(days_left(Some(-1), 0), Some(0));
        assert_eq!(days_left(Some(i64::MIN), i64::MAX), Some(0));
        assert_eq!(days_left(Some(i64::MAX), i64::MAX - 28_800), Some(1));
        assert_eq!(
            days_left(Some(i64::MAX), 0),
            Some(i64::MAX.div_euclid(86_400) + 1),
            "i64::MAX 不能溢出回绕"
        );
        // 正常日期口径不回归：向上取整。
        assert_eq!(days_left(Some(1), 0), Some(1));
        assert_eq!(days_left(Some(86_400), 0), Some(1));
        assert_eq!(days_left(Some(86_401), 0), Some(2));
        assert_eq!(days_left(Some(30 * 86_400), 0), Some(30));
    }

    /// 两种非法 locale 分支都必须带上前端词典需要的 `{supported}`，否则英文
    /// 界面只能回落到后端中文兜底。
    #[test]
    fn invalid_telegram_locale_always_carries_supported_param() {
        for body in [json!({ "locale": 7 }), json!({ "locale": "fr" })] {
            let error = parse_bind_locale(&body).unwrap_err();
            let AppError::Coded {
                status,
                code,
                params,
                ..
            } = error
            else {
                panic!("locale 错误必须是带 code 的 400：{error:?}");
            };
            assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
            assert_eq!(code, "me.telegram_locale_invalid");
            assert_eq!(
                params.expect("必须带 params")["supported"],
                json!(["zh-CN", "en"]),
                "body={body}"
            );
        }
    }

    async fn setup() -> (Router, AppState, String, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let alice = repo::users::create(
            &db.pool,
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
        let (token, _) = repo::sessions::create(&db.pool, &alice.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
            alice.id,
        )
    }

    async fn get(app: &Router, cookie: Option<&str>, uri: &str) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "panel.example.com");
        if let Some(cookie) = cookie {
            builder = builder.header("cookie", cookie);
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    async fn post(
        app: &Router,
        cookie: Option<&str>,
        uri: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        request_with(app, cookie, Method::POST, uri, Some(body)).await
    }

    /// PATCH / DELETE 等需要请求体的辅助函数。
    async fn request_with(
        app: &Router,
        cookie: Option<&str>,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "panel.example.com");
        if let Some(cookie) = cookie {
            builder = builder.header("cookie", cookie);
        }
        let body = match body {
            Some(body) => {
                builder = builder.header("content-type", "application/json");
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
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    /// 与 post 相同，但把响应头也带回来（冷却 429 断言 Retry-After 用）。
    async fn post_with_headers(
        app: &Router,
        cookie: Option<&str>,
        uri: &str,
        body: Value,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::HOST, "panel.example.com")
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(cookie) = cookie {
            builder = builder.header("cookie", cookie);
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, value)
    }

    async fn login(app: &Router, username: &str, password: &str) -> (StatusCode, Value) {
        post(
            app,
            None,
            "/api/v1/auth/login",
            json!({"username": username, "password": password}),
        )
        .await
    }

    #[tokio::test]
    async fn summary_is_scoped_to_the_session_user() {
        let (app, state, cookie, alice_id) = setup().await;

        // 给 alice 造一条今天的流量，另一个用户造一条不应被计入的
        let now = repo::now();
        let day = time::business_date(now);
        repo::traffic::accumulate_daily(&state.db.pool, &day, "server-1", &alice_id, 100, 50, 150)
            .await
            .unwrap();
        repo::traffic::accumulate_daily(&state.db.pool, &day, "server-1", "someone-else", 9, 9, 18)
            .await
            .unwrap();

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["username"], "alice");
        assert_eq!(body["traffic"]["today_bytes"], 150);
        assert_eq!(body["traffic"]["month_bytes"], 150);
        assert!(body["subscription_url"]
            .as_str()
            .unwrap()
            .contains("/api/v1/sub/"));
    }

    #[tokio::test]
    async fn traffic_series_is_zero_filled_and_validated() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        let day = time::business_date(now);
        repo::traffic::accumulate_daily(&state.db.pool, &day, "s", &alice_id, 1, 2, 3)
            .await
            .unwrap();

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/traffic?days=3").await;
        assert_eq!(status, StatusCode::OK);
        let days = body["days"].as_array().unwrap();
        assert_eq!(days.len(), 3);
        assert_eq!(days[2]["weighted"], 3);

        let (status, _) = get(&app, Some(&cookie), "/api/v1/me/traffic?days=999").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn requires_login() {
        let (app, _, _, _) = setup().await;
        let (status, _) = get(&app, None, "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn changing_password_revokes_other_sessions_and_keeps_current_one() {
        let (app, state, current_cookie, alice_id) = setup().await;
        let (other_token, _) = repo::sessions::create(&state.db.pool, &alice_id, 3600, None)
            .await
            .unwrap();
        let other_cookie = format!("{}={other_token}", crate::auth::SESSION_COOKIE);

        // 未登录 → 401。
        let (status, _) = post(
            &app,
            None,
            "/api/v1/me/password",
            json!({"old_password": "password123", "new_password": "newpassword123"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        // 旧密码错 → 401，密码不变。
        let (status, body) = post(
            &app,
            Some(&current_cookie),
            "/api/v1/me/password",
            json!({"old_password": "wrong-password", "new_password": "newpassword123"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "旧密码错误");
        let (status, _) = login(&app, "alice", "password123").await;
        assert_eq!(status, StatusCode::OK, "旧密码仍应可用");

        // 新密码太短 → 400。
        let (status, body) = post(
            &app,
            Some(&current_cookie),
            "/api/v1/me/password",
            json!({"old_password": "password123", "new_password": "short"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("至少 8 位"));

        // 成功改密码。
        let (status, body) = post(
            &app,
            Some(&current_cookie),
            "/api/v1/me/password",
            json!({"old_password": "password123", "new_password": "newpassword123"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);

        // 当前会话仍可用；其它会话已被吊销。
        let (status, _) = get(&app, Some(&current_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "当前 token 必须保留");
        let (status, _) = get(&app, Some(&other_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "其它会话必须被吊销");

        // 旧密码登录失败，新密码登录成功。
        let (status, body) = login(&app, "alice", "password123").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "用户名或密码错误");
        let (status, body) = login(&app, "alice", "newpassword123").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["username"], "alice");
    }

    /// 改密码时旧密码错误必须限流：连续错旧密码触发 429；正常正确旧密码
    /// 的新上下文仍能成功改密。
    #[tokio::test]
    async fn wrong_old_password_attempts_are_rate_limited() {
        let (app, _state, cookie, _alice_id) = setup().await;
        let body = json!({
            "old_password": "wrong-password",
            "new_password": "newpassword123"
        });
        for attempt in 1..=5 {
            let (status, body) =
                post(&app, Some(&cookie), "/api/v1/me/password", body.clone()).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "第 {attempt} 次错误旧密码应是 401：{body}"
            );
            assert_eq!(body["code"], "auth.wrong_password");
        }
        // 第 6 次即使旧密码正确也直接 429（锁定期内不跑 Argon2）。
        let (status, body) = post(
            &app,
            Some(&cookie),
            "/api/v1/me/password",
            json!({"old_password": "password123", "new_password": "newpassword123"}),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "auth.too_many_attempts");

        // 密码没有被改掉，原密码仍可登录。
        let (status, body) = login(&app, "alice", "password123").await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 新上下文中正确旧密码仍然正常改密。
        let (fresh_app, _fresh_state, fresh_cookie, _fresh_id) = setup().await;
        let (status, body) = post(
            &fresh_app,
            Some(&fresh_cookie),
            "/api/v1/me/password",
            json!({"old_password": "password123", "new_password": "newpassword123"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["ok"], true);
    }

    // ------------------------------------------------------------------
    // 用户自助中心（P4）：summary / traffic / events 一律以会话用户为准。
    // ------------------------------------------------------------------

    use pierwave_domain::repo::{
        enforcement, nodes as node_repo, packages, servers, user_packages,
    };

    const SERVER_ADDRESS: &str = "203.0.113.77";
    const OTHER_SERVER_ADDRESS: &str = "198.51.100.66";

    /// 建一个用户 + 会话 Cookie。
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

    /// 建一台服务器 + 一个节点，返回 (server_id, node_id)。
    async fn make_server_node(state: &AppState, server_name: &str, tag: &str) -> (String, String) {
        make_server_node_at(state, server_name, tag, SERVER_ADDRESS).await
    }

    /// 同 [`make_server_node`]，但显式指定服务器地址（用于区分「自己的」和「别人的」）。
    async fn make_server_node_at(
        state: &AppState,
        server_name: &str,
        tag: &str,
        address: &str,
    ) -> (String, String) {
        let (server, _token) = servers::create(&state.db.pool, server_name, address, "external")
            .await
            .unwrap();
        let node = node_repo::create(
            &state.db.pool,
            &server.id,
            node_repo::NewNode {
                tag: Some(tag.into()),
                name: format!("{server_name}-{tag}"),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 443,
                public_port: None,
                config_json: json!({"settings": {"clients": [], "decryption": "none"}}).to_string(),
                enabled: true,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();
        (server.id, node.id)
    }

    /// 建一个任意协议/配置的节点；返回 node_id。
    ///
    /// `transport` / `security` 列统一填 `tcp` / `none`，让 `config_json` 里的
    /// `stream` 成为事实来源——这与 `SubNode::from_node` 的读取顺序一致。
    async fn make_custom_node(
        state: &AppState,
        server_id: &str,
        name: &str,
        protocol: &str,
        port: i64,
        config: Value,
    ) -> String {
        make_custom_node_with_public_port(state, server_id, name, protocol, port, None, config)
            .await
    }

    /// 同 [`make_custom_node`]，用于 NAT 场景的显式对外端口。
    async fn make_custom_node_with_public_port(
        state: &AppState,
        server_id: &str,
        name: &str,
        protocol: &str,
        port: i64,
        public_port: Option<i64>,
        config: Value,
    ) -> String {
        node_repo::create(
            &state.db.pool,
            server_id,
            node_repo::NewNode {
                tag: Some(name.into()),
                name: name.into(),
                protocol: protocol.into(),
                transport: "tcp".into(),
                security: "none".into(),
                port,
                public_port,
                config_json: config.to_string(),
                enabled: true,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap()
        .id
    }

    /// 建套餐模板 + 给用户绑一张卡；返回实例视图。
    async fn give_package(
        state: &AppState,
        user_id: &str,
        name: &str,
        quota_bytes: Option<i64>,
        expires_at: Option<i64>,
        node_ids: Option<Vec<String>>,
    ) -> pierwave_domain::models::UserPackageView {
        give_package_with_speed(
            state,
            user_id,
            name,
            quota_bytes,
            expires_at,
            node_ids,
            None,
        )
        .await
    }

    /// 同 [`give_package`]，额外指定套餐模板的近似限速档位。
    async fn give_package_with_speed(
        state: &AppState,
        user_id: &str,
        name: &str,
        quota_bytes: Option<i64>,
        expires_at: Option<i64>,
        node_ids: Option<Vec<String>>,
        speed_limit_kbps: Option<i64>,
    ) -> pierwave_domain::models::UserPackageView {
        let package = packages::create(
            &state.db.pool,
            packages::NewPackage {
                name: name.into(),
                quota_bytes,
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                speed_limit_kbps,
                rule_template_id: None,
                subscription_template_id: None,
                node_ids,
            },
        )
        .await
        .unwrap();
        user_packages::create(
            &state.db.pool,
            user_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
    }

    /// 给节点日账本追加一段用量；`weighted` 是 `/me` 口径的加权字节。
    ///
    /// 原始上下行不参与会员端用量展示（与 `/me/traffic` 的 `today_bytes`
    /// 同口径），所以这里固定写 0，避免测试把两个口径混在一起。
    async fn seed_node_daily(
        state: &AppState,
        day: &str,
        server_id: &str,
        node_tag: &str,
        user_id: &str,
        weighted: u64,
    ) {
        repo::traffic::accumulate_node_daily(
            &state.db.pool,
            day,
            server_id,
            repo::traffic::NodeTrafficDelta {
                node_tag,
                user_id,
                uplink: 0,
                downlink: 0,
                weighted,
            },
        )
        .await
        .unwrap();
    }

    async fn record_event(state: &AppState, kind: &str, user_id: &str, username: &str) {
        let message = format!("{username} 的测试事件");
        enforcement::insert_event(
            &state.db.pool,
            enforcement::NewEvent {
                kind,
                user_id,
                username,
                server_id: "server-1",
                server_name: "hk-1",
                reason: if kind == "removed" {
                    "exhausted"
                } else {
                    "recovered"
                },
                message: &message,
            },
        )
        .await
        .unwrap();
    }

    async fn set_account_quota(state: &AppState, user_id: &str, quota_bytes: i64) {
        repo::users::update(
            &state.db.pool,
            user_id,
            repo::users::UpdateUser {
                quota_bytes: pierwave_domain::models::Patch::Value(quota_bytes),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .expect("测试用户必须存在");
    }

    async fn seed_daily(state: &AppState, subject: &str, weighted: u64) {
        let now = repo::now();
        let day = time::business_date(now);
        repo::traffic::accumulate_daily(&state.db.pool, &day, "server-1", subject, 1, 1, weighted)
            .await
            .unwrap();
    }

    /// 用户 A 的每个自助接口都只返回 A 自己的数据；拿 A 的会话去打 B 的
    /// 管理端数据路径必须 403。**越权由后端拒绝，前端不做过滤。**
    #[tokio::test]
    async fn me_endpoints_are_scoped_to_the_session_user() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");

        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;

        let (server_a, node_a) = make_server_node(&state, "hk-a", "alice-node").await;
        let (_server_b, node_b) =
            make_server_node_at(&state, "hk-b", "bob-node", OTHER_SERVER_ADDRESS).await;
        // 同一台已授权服务器上、但不在 A 套餐范围内的节点：也不能出现。
        let unassigned = make_custom_node(
            &state,
            &server_a,
            "alice-unassigned",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;

        let alice_package = give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(1_000),
            None,
            Some(vec![node_a.clone()]),
        )
        .await;
        give_package(
            &state,
            &bob_id,
            "Bob 卡",
            Some(9_000),
            None,
            Some(vec![node_b.clone()]),
        )
        .await;

        // 双方都有流量与断流事件；A 的响应里出现任何 B 的数字都是越权。
        seed_daily(&state, &alice_id, 111).await;
        seed_daily(&state, &bob_id, 999).await;
        repo::users::add_used_bytes(&state.db.pool, &alice_id, 111)
            .await
            .unwrap();
        // summary 的已用口径是「生效实例 used_bytes 之和」，不是终身累计。
        user_packages::set_used_bytes(&state.db.pool, &alice_package.id, 111)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &bob_id, 999)
            .await
            .unwrap();
        record_event(&state, "removed", &alice_id, "alice").await;
        record_event(&state, "removed", &bob_id, "bob").await;

        let app = crate::app::router(state.clone());

        // 故意带上 B 的 id 作为查询参数：服务端必须忽略，以会话为准。
        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/me/summary?user_id={bob_id}&subject={bob_id}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["username"], "alice");
        assert_eq!(body["package"]["name"], "Alice 卡");
        assert_eq!(body["package"]["traffic_limit"], 1_000);
        assert_eq!(body["usage"]["used_bytes"], 111);
        assert_eq!(body["usage"]["remaining_bytes"], 889);
        assert_eq!(body["usage"]["status"], "active");

        // 节点只来自 A 的套餐范围：返回 A 自己可用的真实地址 / 端口，
        // 但绝不能出现 B 的节点或 B 的服务器地址。
        let nodes = body["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 1, "{body}");
        assert_eq!(nodes[0]["id"], node_a);
        assert_eq!(nodes[0]["server_name"], "hk-a");
        assert_eq!(
            nodes[0]["address"], SERVER_ADDRESS,
            "自己的节点必须返回真实地址：{body}"
        );
        assert_eq!(nodes[0]["port"], 443, "端口必须与订阅一致：{body}");
        let serialized = body.to_string();
        assert!(
            !serialized.contains(OTHER_SERVER_ADDRESS),
            "summary 里不能出现 B 的服务器地址：{body}"
        );
        assert!(
            !serialized.contains(&node_b),
            "summary 里不能出现 B 的节点：{body}"
        );
        assert!(
            !serialized.contains(&unassigned) && !serialized.contains("alice-unassigned"),
            "同一服务器上未授权的节点也不能出现：{body}"
        );

        assert!(body["subscription"]["url"]
            .as_str()
            .unwrap()
            .ends_with(&format!(
                "/api/v1/sub/{}",
                body["user"]["short_code"].as_str().unwrap()
            )));
        assert!(body["subscription"]["updated_at"].is_number());
        assert!(!body.to_string().contains("Bob 卡"));

        // 事件：只返回自己的。
        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/me/events?user_id={bob_id}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{body}");
        assert_eq!(items[0]["user_id"], alice_id);
        assert_eq!(items[0]["username"], "alice");
        assert!(
            !body.to_string().contains(&bob_id),
            "A 的事件里不能出现 B：{body}"
        );

        // 流量：只统计自己的日账本。
        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/me/traffic?days=3&user_id={bob_id}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let days = body["days"].as_array().unwrap();
        assert_eq!(days.len(), 3);
        assert_eq!(days[2]["weighted"], 111, "不能把 B 的 999 算进来：{body}");

        // 管理端用户套餐接口仍然是管理员专属：普通用户直接 403。
        let (status, _) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/users/{bob_id}/packages"),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "越权必须在后端拒绝");
    }

    /// 自助转发下拉：只返回生效中套餐白名单的并集，且配额为 0 时为空。
    #[tokio::test]
    async fn summary_lists_only_forward_servers_from_active_packages() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        let (server_x, _node_x) = make_server_node(&state, "hk-b", "x").await;
        let (server_y, _node_y) = make_server_node(&state, "hk-a", "y").await;
        let (server_z, _node_z) = make_server_node(&state, "hk-z", "z").await;
        let app = crate::app::router(state.clone());

        // 无套餐：空数组。
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["forward_servers"], json!([]));

        // 套餐 A 允许 X、套餐 B 允许 Y：取并集，按名称排序。
        let package_a = give_package(&state, &alice_id, "A", Some(1_000), None, None).await;
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package_a.package_id,
            2,
            std::slice::from_ref(&server_x),
        )
        .await
        .unwrap();
        let package_b = give_package(&state, &alice_id, "B", Some(1_000), None, None).await;
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package_b.package_id,
            3,
            std::slice::from_ref(&server_y),
        )
        .await
        .unwrap();
        // 套餐 C 虽然列了 Z，但 forward_limit = 0：不能出现在下拉里。
        let package_c = give_package(&state, &alice_id, "C", Some(1_000), None, None).await;
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package_c.package_id,
            0,
            std::slice::from_ref(&server_z),
        )
        .await
        .unwrap();

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["forward_servers"],
            json!([
                { "id": server_y, "name": "hk-a", "online": false },
                { "id": server_x, "name": "hk-b", "online": false },
            ]),
            "多套餐取并集、按名称排序，且不能泄漏未授权服务器：{body}"
        );
    }

    /// 从 `/me/summary` 与 `/me/forwards` 读出服务器下拉的 `(id, online)`，
    /// 并断言三处（summary / servers / available_servers）是同一份快照。
    async fn forward_picker_online(app: &Router, cookie: &str) -> Vec<(String, bool)> {
        let (status, summary) = get(app, Some(cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{summary}");
        let (status, list) = get(app, Some(cookie), "/api/v1/me/forwards").await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let states = |items: &Value| -> Vec<(String, bool)> {
            items
                .as_array()
                .unwrap_or_else(|| panic!("服务器下拉不是数组：{items}"))
                .iter()
                .map(|server| {
                    (
                        server["id"].as_str().unwrap().to_string(),
                        server["online"]
                            .as_bool()
                            .unwrap_or_else(|| panic!("缺少 online：{server}")),
                    )
                })
                .collect()
        };
        let summary_states = states(&summary["forward_servers"]);
        assert_eq!(
            states(&list["servers"]),
            summary_states,
            "列表的 servers 必须与 summary.forward_servers 同口径：{list}"
        );
        assert_eq!(
            states(&list["available_servers"]),
            summary_states,
            "available_servers 与 servers 同口径：{list}"
        );
        // 既有字段回归：列表本身与配额不能因为增加下拉字段而消失。
        assert!(list["items"].is_array(), "{list}");
        assert_eq!(
            list["quota"]["limit"], summary["forward_limit"],
            "列表配额必须与 summary.forward_limit 一致：{list}"
        );
        summary_states
    }

    /// 自助转发下拉的 `online` 只认 `servers.status = online`：
    /// 全在线 / 部分离线 / 全离线都按真实状态返回，未知状态不猜成在线。
    #[tokio::test]
    async fn forward_server_pickers_report_online_status() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        let (server_a, _node_a) = make_server_node(&state, "hk-a", "a").await;
        let (server_b, _node_b) = make_server_node(&state, "hk-b", "b").await;
        let (server_c, _node_c) = make_server_node(&state, "hk-c", "c").await;
        // 不在白名单里的服务器：不能被新增字段顺带泄漏出去。
        let (server_d, _node_d) = make_server_node(&state, "hk-d", "d").await;
        repo::servers::mark_online(&state.db.pool, &server_d)
            .await
            .unwrap();

        let package = give_package(&state, &alice_id, "A", Some(1_000), None, None).await;
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package.package_id,
            3,
            &[server_a.clone(), server_b.clone(), server_c.clone()],
        )
        .await
        .unwrap();
        let app = crate::app::router(state.clone());

        // 新服务器默认 `offline`：全离线 → 每一项都是 false。
        assert_eq!(
            forward_picker_online(&app, &alice_cookie).await,
            vec![
                (server_a.clone(), false),
                (server_b.clone(), false),
                (server_c.clone(), false),
            ],
            "全离线必须是 false，且不能包含未授权服务器"
        );

        // 全在线。
        for server_id in [&server_a, &server_b, &server_c] {
            repo::servers::mark_online(&state.db.pool, server_id)
                .await
                .unwrap();
        }
        assert_eq!(
            forward_picker_online(&app, &alice_cookie).await,
            vec![
                (server_a.clone(), true),
                (server_b.clone(), true),
                (server_c.clone(), true),
            ],
            "三台都 online 时才能报 true"
        );

        // 部分离线：只有被标记 offline 的那台是 false。
        repo::servers::mark_offline(&state.db.pool, &server_b)
            .await
            .unwrap();
        assert_eq!(
            forward_picker_online(&app, &alice_cookie).await,
            vec![
                (server_a.clone(), true),
                (server_b.clone(), false),
                (server_c.clone(), true),
            ],
            "部分离线必须逐台如实返回"
        );

        // 历史 / 未知状态（既不是 online 也不是 offline）：不能报 true。
        sqlx::query("UPDATE servers SET status = 'abnormal' WHERE id = ?")
            .bind(&server_c)
            .execute(&state.db.pool)
            .await
            .unwrap();
        assert_eq!(
            forward_picker_online(&app, &alice_cookie).await,
            vec![
                (server_a.clone(), true),
                (server_b.clone(), false),
                (server_c.clone(), false),
            ],
            "未知状态不能猜成在线"
        );
    }

    /// 摘要里的节点数必须与订阅真实输出一致。
    ///
    /// 缺 REALITY 公钥、缺 SS 密码、服务器地址未上报的节点仍在套餐范围内，
    /// 但订阅渲染会跳过它们：这些只计入 `nodes_unavailable`，不能计入 `nodes`。
    #[tokio::test]
    async fn summary_reports_renderable_nodes_and_unavailable_count() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        let (server, _token) = servers::create(&state.db.pool, "hk-1", "203.0.113.90", "external")
            .await
            .unwrap();
        let (blank_server, _token) = servers::create(&state.db.pool, "blank", "", "external")
            .await
            .unwrap();

        // 两个好节点。
        make_custom_node(
            &state,
            &server.id,
            "好-VLESS",
            "vless",
            443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        make_custom_node(
            &state,
            &server.id,
            "好-Trojan",
            "trojan",
            8443,
            json!({
                "settings": {"clients": []},
                "stream": {
                    "network": "ws",
                    "security": "tls",
                    "tlsSettings": {
                        "serverName": "jp.example.com",
                        "certificates": [{
                            "certificateFile": "/etc/pierwave/jp.crt",
                            "keyFile": "/etc/pierwave/jp.key"
                        }]
                    },
                    "wsSettings": {"path": "/ws"}
                }
            }),
        )
        .await;

        // 三个坏节点：缺 REALITY publicKey / 缺 SS 密码 / 服务器地址未上报。
        make_custom_node(
            &state,
            &server.id,
            "坏-REALITY",
            "vless",
            4443,
            json!({
                "settings": {"clients": [], "decryption": "none"},
                "stream": {
                    "network": "tcp",
                    "security": "reality",
                    "realitySettings": {"serverNames": ["www.example.com"]}
                }
            }),
        )
        .await;
        make_custom_node(
            &state,
            &server.id,
            "坏-SS",
            "shadowsocks",
            8388,
            json!({"settings": {"method": "aes-256-gcm"}}),
        )
        .await;
        make_custom_node(
            &state,
            &blank_server.id,
            "未上报-VLESS",
            "vless",
            443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;

        // 套餐不设范围 = 覆盖所有 enabled 节点。
        give_package(&state, &alice_id, "全部节点", Some(100_000), None, None).await;
        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let nodes = body["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 2, "只有可渲染节点计入 nodes：{body}");
        assert_eq!(body["nodes_unavailable"], 3, "{body}");
        let summary_names: Vec<&str> = nodes
            .iter()
            .map(|node| node["name"].as_str().unwrap())
            .collect();
        assert_eq!(summary_names, vec!["好-VLESS", "好-Trojan"]);
        // 可渲染节点必须同时带真实地址与端口；空地址节点根本没进 `nodes`。
        assert_eq!(nodes[0]["address"], "203.0.113.90");
        assert_eq!(nodes[0]["port"], 443);
        assert_eq!(nodes[1]["address"], "203.0.113.90");
        assert_eq!(nodes[1]["port"], 8443);
        assert!(
            nodes.iter().all(
                |node| !node["address"].as_str().unwrap_or_default().is_empty()
                    && node["port"].as_u64().unwrap_or(0) > 0
            ),
            "nodes[] 不允许编造地址/端口：{body}"
        );
        for bad in ["坏-REALITY", "坏-SS", "未上报-VLESS"] {
            assert!(
                !body.to_string().contains(bad),
                "坏节点不能出现在 summary：{body}"
            );
        }

        // 订阅真实输出必须与 summary.nodes 数量一致。
        let short_code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, _, rendered) = sub_get(&app, &short_code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK);
        let rendered_lines = rendered.lines().filter(|line| !line.is_empty()).count();
        assert_eq!(
            rendered_lines,
            nodes.len(),
            "订阅输出数量必须等于 summary.nodes：{rendered}"
        );
        assert!(
            rendered.contains("@203.0.113.90:443"),
            "好-VLESS 必须出现在订阅：{rendered}"
        );
        assert!(
            rendered.contains("@203.0.113.90:8443"),
            "好-Trojan 必须出现在订阅：{rendered}"
        );
        for bad_port in [":4443", ":8388"] {
            assert!(
                !rendered.contains(bad_port),
                "坏节点不能出现在订阅：{rendered}"
            );
        }
        assert!(
            !rendered.contains("@:"),
            "空地址节点不能出现在订阅：{rendered}"
        );
    }

    /// 从 URI 订阅里取每行的 `host:port`，用来和 `summary.nodes[]` 对账。
    fn uri_endpoints(rendered: &str) -> Vec<String> {
        rendered
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| {
                let (_, host_port) = line
                    .split_once('@')
                    .unwrap_or_else(|| panic!("URI 行缺少 @：{line}"));
                host_port.split(['?', '#']).next().unwrap().to_string()
            })
            .collect()
    }

    fn sample_sub_node() -> SubNode {
        SubNode {
            name: "n".into(),
            protocol: "vless".into(),
            server: "edge.example.com".into(),
            port: 443,
            public_port: None,
            transport: "tcp".into(),
            security: "none".into(),
            tags: Vec::new(),
            region: None,
            params: BTreeMap::new(),
        }
    }

    /// 历史脏数据防御：地址为空 / 端口为 0 时只返回空串与 0，不拿服务器名、
    /// 内网地址或 SNI 凑数。正常节点的端口走 `public_port` 优先。
    #[test]
    fn node_endpoint_never_fabricates_address_or_port() {
        let mut blank = sample_sub_node();
        blank.server = "   ".into();
        assert_eq!(node_endpoint(&blank), (String::new(), 0));

        let mut zero_port = sample_sub_node();
        zero_port.port = 0;
        assert_eq!(node_endpoint(&zero_port), (String::new(), 0));

        let mut nat = sample_sub_node();
        nat.server = "  edge.example.com  ".into();
        nat.public_port = Some(9443);
        assert_eq!(
            node_endpoint(&nat),
            ("edge.example.com".to_string(), 9443),
            "地址按订阅规则 trim，端口 public_port 优先"
        );
    }

    /// 「我的节点」的 address / port 必须与订阅逐行一致：
    /// 域名原样（trim 后）、IP 原样、NAT 用 public_port、脏 public_port 回落到监听端口。
    #[tokio::test]
    async fn summary_node_endpoints_match_the_subscription() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        // 历史数据允许服务器地址带首尾空白；订阅会 trim，summary 必须同口径。
        let (domain_server, _) =
            servers::create(&state.db.pool, "edge", "  edge.example.com  ", "external")
                .await
                .unwrap();
        let (ip_server, _) = servers::create(&state.db.pool, "ip", "198.51.100.9", "external")
            .await
            .unwrap();

        make_custom_node(
            &state,
            &domain_server.id,
            "domain-443",
            "vless",
            443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        // NAT：Agent 监听 8443，用户实际连 9443。
        make_custom_node_with_public_port(
            &state,
            &ip_server.id,
            "nat-9443",
            "vless",
            8443,
            Some(9443),
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        // 脏 public_port（0）必须回落到监听端口，订阅也是这么渲染的。
        make_custom_node_with_public_port(
            &state,
            &ip_server.id,
            "legacy-public-port",
            "vless",
            8444,
            Some(0),
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;

        give_package(&state, &alice_id, "全部节点", Some(100_000), None, None).await;
        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let nodes = body["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 3, "{body}");

        let endpoint = |name: &str| -> (String, u64) {
            let node = nodes
                .iter()
                .find(|node| node["name"] == name)
                .unwrap_or_else(|| panic!("summary 缺少节点 {name}：{body}"));
            (
                node["address"].as_str().unwrap().to_string(),
                node["port"].as_u64().unwrap(),
            )
        };
        assert_eq!(
            endpoint("domain-443"),
            ("edge.example.com".to_string(), 443),
            "优先使用服务器域名地址（trim 后）"
        );
        assert_eq!(
            endpoint("nat-9443"),
            ("198.51.100.9".to_string(), 9443),
            "NAT 节点必须用 public_port"
        );
        assert_eq!(
            endpoint("legacy-public-port"),
            ("198.51.100.9".to_string(), 8444),
            "脏 public_port 回落到监听端口"
        );

        // 与真实订阅逐行对账：顺序、地址、端口三者都必须相同。
        let short_code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, _, rendered) = sub_get(&app, &short_code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{rendered}");
        let expected: Vec<String> = nodes
            .iter()
            .map(|node| {
                format!(
                    "{}:{}",
                    node["address"].as_str().unwrap(),
                    node["port"].as_u64().unwrap()
                )
            })
            .collect();
        assert_eq!(
            uri_endpoints(&rendered),
            expected,
            "summary.nodes 与订阅必须同一 server/port：{rendered}"
        );
        for endpoint in [
            "@edge.example.com:443",
            "@198.51.100.9:9443",
            "@198.51.100.9:8444",
        ] {
            assert!(
                rendered.contains(endpoint),
                "{endpoint} 不在订阅里：{rendered}"
            );
        }
    }

    /// 历史数据允许「forward_limit > 0 但白名单为空」：summary 必须给出可解释的
    /// 原因码，而不是只返回一个空数组让前端猜。
    #[tokio::test]
    async fn summary_explains_why_forward_servers_is_empty() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        // 无套餐：额度为 0。
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["forward_limit"], 0);
        assert_eq!(body["forward_servers"], json!([]));
        assert_eq!(body["forward_servers_reason"], "package.forward_limit_zero");

        // 历史坏数据：绕过 API 校验直接写库，模拟升级前已存在的组合。
        let package = give_package(&state, &alice_id, "历史卡", Some(1_000), None, None).await;
        repo::packages::set_forward_rules(&state.db.pool, &package.package_id, 2, &[])
            .await
            .unwrap();
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["forward_limit"], 2);
        assert_eq!(body["forward_servers"], json!([]));
        assert_eq!(
            body["forward_servers_reason"], "package.forward_servers_empty",
            "空数组必须带原因码：{body}"
        );

        // 正常授权后原因码清空。
        let (server, _node) = make_server_node(&state, "hk-a", "fwd").await;
        repo::packages::set_forward_rules(
            &state.db.pool,
            &package.package_id,
            2,
            std::slice::from_ref(&server),
        )
        .await
        .unwrap();
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["forward_servers"],
            json!([{ "id": server, "name": "hk-a", "online": false }])
        );
        assert!(
            body["forward_servers_reason"].is_null(),
            "有可选服务器时不能带原因码：{body}"
        );
    }

    /// 管理员访问 `/me/*` 不报错，并且返回的是管理员自己的数据。
    #[tokio::test]
    async fn admin_me_returns_admin_own_data() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (admin_id, admin_cookie) = make_user(&state, "root", "admin").await;
        let (_, node) = make_server_node(&state, "admin-hk", "admin-node").await;
        give_package(
            &state,
            &admin_id,
            "管理员卡",
            Some(2_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        seed_daily(&state, &admin_id, 42).await;
        record_event(&state, "restored", &admin_id, "root").await;

        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&admin_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "管理员看自己的数据不应 403：{body}");
        assert_eq!(body["user"]["username"], "root");
        assert_eq!(body["user"]["role"], "admin");
        assert_eq!(body["nodes"][0]["id"], node);

        let (status, body) = get(&app, Some(&admin_cookie), "/api/v1/me/events").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["username"], "root");

        let (status, body) = get(&app, Some(&admin_cookie), "/api/v1/me/traffic?days=2").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"][1]["weighted"], 42);
    }

    /// 四种用户状态（active / expired / exhausted / disabled）由后端算好；
    /// 无套餐用户不崩，`package` 为 null。
    #[tokio::test]
    async fn summary_reports_all_four_states_and_handles_no_package() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let now = repo::now();

        let (active_id, active_cookie) = make_user(&state, "active-user", "user").await;
        give_package(
            &state,
            &active_id,
            "生效卡",
            Some(1_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;

        let (expired_id, expired_cookie) = make_user(&state, "expired-user", "user").await;
        give_package(
            &state,
            &expired_id,
            "过期卡",
            Some(1_000),
            Some(now - 60),
            Some(vec![node.clone()]),
        )
        .await;

        let (exhausted_id, exhausted_cookie) = make_user(&state, "exhausted-user", "user").await;
        let exhausted = give_package(
            &state,
            &exhausted_id,
            "用尽卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &exhausted.id, 1_000)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &exhausted_id, 1_000)
            .await
            .unwrap();

        let (disabled_id, disabled_cookie) = make_user(&state, "disabled-user", "user").await;
        let disabled = give_package(
            &state,
            &disabled_id,
            "停用账号卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        // 账号仍能登录（否则请求是 401），停用的是他的套餐实例：状态必须是 disabled。
        user_packages::update(
            &state.db.pool,
            &disabled.id,
            user_packages::UpdateUserPackage {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (_, no_package_cookie) = make_user(&state, "no-package", "user").await;

        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&active_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "active");
        assert_eq!(body["usage"]["days_left"], 30);
        assert_eq!(body["usage"]["remaining_bytes"], 1_000);
        assert_eq!(body["nodes"].as_array().unwrap().len(), 1);

        let (status, body) = get(&app, Some(&expired_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "过期不是错误态：{body}");
        assert_eq!(body["usage"]["status"], "expired");
        assert_eq!(body["usage"]["days_left"], 0);
        assert!(body["package"].is_object());

        let (status, body) = get(&app, Some(&exhausted_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "exhausted");
        assert_eq!(body["usage"]["remaining_bytes"], 0);

        let (status, body) = get(&app, Some(&disabled_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "禁用不是 403：{body}");
        assert_eq!(body["usage"]["status"], "disabled");
        assert_eq!(body["nodes"].as_array().unwrap().len(), 0);

        let (status, body) = get(&app, Some(&no_package_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "无套餐不能崩：{body}");
        assert!(body["package"].is_null(), "{body}");
        assert_eq!(body["usage"]["status"], "none");
        assert_eq!(body["usage"]["used_bytes"], 0);
        assert!(body["usage"]["remaining_bytes"].is_null());
        assert!(
            body["usage"]["quota_bytes"].is_null(),
            "无套餐的额度口径仍是 null：{body}"
        );
        assert!(body["usage"]["days_left"].is_null());
        assert_eq!(body["nodes"].as_array().unwrap().len(), 0);
    }

    /// 用量必须按「当前生效实例」聚合，不能拿账号终身累计去对比最新卡额度：
    /// 旧卡用尽 + 新卡足够时 remaining 是新卡的剩余；新卡也用尽时 remaining 归零。
    #[tokio::test]
    async fn summary_usage_uses_active_instances_not_lifetime_history() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "renew-user", "user").await;
        let now = repo::now();

        let old = give_package(
            &state,
            &user_id,
            "旧卡",
            Some(1_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &old.id, 1_000)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 1_000)
            .await
            .unwrap();

        let new = give_package(
            &state,
            &user_id,
            "新卡",
            Some(5_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &new.id, 200)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 200)
            .await
            .unwrap();

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["name"], "新卡", "{body}");
        assert_eq!(body["usage"]["status"], "active", "{body}");
        assert_eq!(
            body["usage"]["used_bytes"], 200,
            "只算生效实例的用量，不含旧卡终身累计：{body}"
        );
        assert_eq!(
            body["usage"]["remaining_bytes"], 4_800,
            "新卡剩余 = 5000 - 200：{body}"
        );
        assert_eq!(
            body["user"]["quota_exceeded"], false,
            "旧卡用尽 + 新卡仍有额度时不能报账户超额：{body}"
        );

        // 新卡也用尽：没有生效实例，remaining 归零且状态 exhausted。
        user_packages::set_used_bytes(&state.db.pool, &new.id, 5_000)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 4_800)
            .await
            .unwrap();
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "exhausted", "{body}");
        assert_eq!(body["usage"]["remaining_bytes"], 0, "{body}");
    }

    /// 账户总额度是覆盖所有卡的硬闸：旧卡用满 + 新卡 100G，但总限额 1.3MB
    /// 已用尽时授权结果是 0 节点；summary 必须 exhausted / remaining 0，
    /// 不能拿新卡自己的 0 用量显示 active / 还剩 1.3MB。
    #[tokio::test]
    async fn summary_account_quota_gate_overrides_an_active_new_card() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "account-gate", "user").await;
        let now = repo::now();
        set_account_quota(&state, &user_id, 1_300_000).await;

        let old = give_package(
            &state,
            &user_id,
            "旧卡",
            Some(1_300_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &old.id, 1_300_000)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 1_300_000)
            .await
            .unwrap();
        // 新绑的 100G 卡自身 active、used_bytes=0，但账户总闸已经到顶。
        give_package(
            &state,
            &user_id,
            "新卡 100G",
            Some(100_000_000_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "exhausted", "{body}");
        assert_eq!(body["usage"]["remaining_bytes"], 0, "{body}");
        assert_eq!(
            body["usage"]["used_bytes"], 1_300_000,
            "账户总闸耗尽时用量按账户聚合展示：{body}"
        );
        assert_eq!(
            body["usage"]["quota_bytes"], 1_300_000,
            "生效额度应是账户总闸：{body}"
        );
        assert_eq!(
            body["package"]["traffic_limit"], 1_300_000,
            "旧客户端读的 traffic_limit 也必须是生效总额度：{body}"
        );
        assert_eq!(body["user"]["quota_exceeded"], true, "{body}");
        assert_eq!(
            body["nodes"].as_array().unwrap().len(),
            0,
            "总闸耗尽时授权本来就没有节点：{body}"
        );

        // 订阅与流量头同口径：0 节点，Userinfo 不再显示新卡还有 100G。
        let code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, headers, sub_body) = sub_get(&app, &code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{sub_body}");
        assert!(
            !sub_body.contains("vless://"),
            "账户总闸耗尽不应渲染任何节点：{sub_body}"
        );
        let userinfo = headers
            .get("subscription-userinfo")
            .and_then(|value| value.to_str().ok())
            .expect("必须有流量头");
        assert!(userinfo.contains("download=1300000"), "{userinfo}");
        assert!(userinfo.contains("total=1300000"), "{userinfo}");
    }

    /// 无账户总限额时多张生效卡按账号聚合 used / quota，而不是最新的那一张。
    #[tokio::test]
    async fn summary_multiple_active_cards_aggregate_used_and_quota() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "multi-active", "user").await;
        let now = repo::now();
        let first = give_package(
            &state,
            &user_id,
            "月卡",
            Some(1_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &first.id, 100)
            .await
            .unwrap();
        let second = give_package(
            &state,
            &user_id,
            "加油包",
            Some(2_000),
            Some(now + 10 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &second.id, 200)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 300)
            .await
            .unwrap();

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "active", "{body}");
        assert_eq!(body["usage"]["used_bytes"], 300, "{body}");
        assert_eq!(body["usage"]["quota_bytes"], 3_000, "{body}");
        assert_eq!(body["usage"]["remaining_bytes"], 2_700, "{body}");
        assert_eq!(
            body["package"]["traffic_limit"], 3_000,
            "不能只显示最新卡的 2000 限额：{body}"
        );
        assert_eq!(body["user"]["quota_exceeded"], false, "{body}");
        assert_eq!(body["nodes"].as_array().unwrap().len(), 1, "{body}");
    }

    /// P2 #5 回归：两张 active 卡叠加时，聚合已用超过「最新单卡限额」也不能
    /// 误报超额——后端仍为 active（仍有可用节点），门户必须读 usage.status。
    #[tokio::test]
    async fn summary_two_active_cards_do_not_falsely_report_exhausted_against_newest_limit() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "stacked-cards", "user").await;
        let now = repo::now();
        let older = give_package(
            &state,
            &user_id,
            "旧的大卡",
            Some(5_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &older.id, 4_000)
            .await
            .unwrap();
        let newer = give_package(
            &state,
            &user_id,
            "新的小卡",
            Some(1_000),
            Some(now + 10 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &newer.id, 200)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 4_200)
            .await
            .unwrap();

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["usage"]["status"], "active",
            "旧前端用 4200 >= 最新卡 1000 会误报，但聚合额度仍剩 1800 且节点可用：{body}"
        );
        assert_eq!(body["usage"]["used_bytes"], 4_200, "{body}");
        assert_eq!(body["usage"]["quota_bytes"], 6_000, "{body}");
        assert_eq!(body["usage"]["remaining_bytes"], 1_800, "{body}");
        assert_eq!(body["package"]["traffic_limit"], 6_000, "{body}");
        assert_eq!(body["user"]["quota_exceeded"], false, "{body}");
        assert_eq!(body["nodes"].as_array().unwrap().len(), 1, "{body}");
    }

    /// 全部卡都耗尽时 status exhausted / remaining 0，且 used / quota 仍是
    /// 账号下各卡的聚合（不能显示 0 / 最新卡）。
    #[tokio::test]
    async fn summary_all_cards_exhausted_aggregates_used_and_quota() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "all-exhausted", "user").await;
        let now = repo::now();
        for (name, quota) in [("卡 A", 1_000), ("卡 B", 2_000)] {
            let instance = give_package(
                &state,
                &user_id,
                name,
                Some(quota),
                Some(now + 30 * 86_400),
                Some(vec![node.clone()]),
            )
            .await;
            user_packages::set_used_bytes(&state.db.pool, &instance.id, quota)
                .await
                .unwrap();
        }
        repo::users::add_used_bytes(&state.db.pool, &user_id, 3_000)
            .await
            .unwrap();

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "exhausted", "{body}");
        assert_eq!(body["usage"]["remaining_bytes"], 0, "{body}");
        assert_eq!(body["usage"]["used_bytes"], 3_000, "{body}");
        assert_eq!(body["usage"]["quota_bytes"], 3_000, "{body}");
        assert_eq!(body["package"]["traffic_limit"], 3_000, "{body}");
    }

    /// 重置订阅：只换自己的短码、旧链接立即 404、写审计。
    #[tokio::test]
    async fn reset_subscription_rotates_only_own_token_and_audits() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;
        let (server_id, node) = make_server_node(&state, "hk", "n1").await;
        give_package(
            &state,
            &alice_id,
            "卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        give_package(
            &state,
            &bob_id,
            "卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;

        let alice = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap();
        let old_code = alice.short_code.clone();
        let bob_code = repo::users::find_by_id(&state.db.pool, &bob_id)
            .await
            .unwrap()
            .short_code;
        let app = crate::app::router(state.clone());

        // 重置前先记下订阅里的节点凭据（vless 的 uuid / trojan 的 password）。
        let old_version = alice.subscription_credential_version;
        assert_eq!(old_version, 0, "新用户默认世代 0（历史派生）");
        let (status, _, old_uri_body) = sub_get(&app, &old_code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{old_uri_body}");
        let old_uuid = old_uri_body
            .lines()
            .find_map(|line| {
                line.strip_prefix("vless://")
                    .and_then(|rest| rest.split_once('@'))
                    .map(|(uuid, _)| uuid.to_string())
            })
            .expect("uri 订阅必须包含 vless 节点");
        assert_eq!(
            old_uuid,
            pierwave_domain::credentials::sub_uuid(
                &pierwave_domain::credentials::master_secret(&state.db.pool, state.db.secret_key())
                    .await
                    .unwrap(),
                &alice_id,
                &node
            ),
            "未重置用户的凭据必须保持历史派生不变"
        );

        let (status, body) = post(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let new_url = body["url"].as_str().unwrap();
        assert!(new_url.contains("/api/v1/sub/"), "{body}");
        let new_code = new_url.split("/api/v1/sub/").nth(1).unwrap().to_string();
        assert_ne!(new_code, old_code, "必须换一个新短码");
        assert!(body["updated_at"].as_i64().unwrap() > 0);

        // 旧 token 立即失效，新 token 可用。
        let (status, _, _) = sub_get(&app, &old_code, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "旧订阅链接必须立即失效");
        let (status, _, _) = sub_get(&app, &new_code, None).await;
        assert_eq!(status, StatusCode::OK, "新订阅链接必须可用");
        let (status, _, new_uri_body) = sub_get(&app, &new_code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{new_uri_body}");
        let new_uuid = new_uri_body
            .lines()
            .find_map(|line| {
                line.strip_prefix("vless://")
                    .and_then(|rest| rest.split_once('@'))
                    .map(|(uuid, _)| uuid.to_string())
            })
            .expect("新订阅必须包含 vless 节点");
        assert_ne!(new_uuid, old_uuid, "重置链接必须轮换节点 UUID");
        assert!(
            !new_uri_body.contains(&old_uuid),
            "新订阅里不能再出现旧凭据：{new_uri_body}"
        );
        let alice_after = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap();
        assert_eq!(
            alice_after.subscription_credential_version, 1,
            "重置必须原子递增凭据世代"
        );
        // desired / Xray client 也走同一世代：旧 UUID 必须不再被下发。
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        let desired = crate::routes::desired::render(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let desired_json = serde_json::to_string(&desired.xray).unwrap();
        assert!(
            !desired_json.contains(&old_uuid),
            "重置后的 desired 不能再下发旧 UUID"
        );
        assert!(
            desired_json.contains(&new_uuid),
            "重置后的 desired 必须下发新 UUID：{desired_json}"
        );

        // 只对自己生效。
        let bob_after = repo::users::find_by_id(&state.db.pool, &bob_id)
            .await
            .unwrap();
        assert_eq!(bob_after.short_code, bob_code, "不能改到别人");
        assert_eq!(
            bob_after.subscription_credential_version, 0,
            "不能轮换别人的凭据世代"
        );
        let (status, _, _) = sub_get(&app, &bob_code, None).await;
        assert_eq!(status, StatusCode::OK);

        // summary 立即反映新链接。
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["subscription"]["url"]
            .as_str()
            .unwrap()
            .ends_with(&new_code));

        // 审计：动作与目标都必须是本人。
        let row: (String, Option<String>) = sqlx::query_as(
            "SELECT action, target FROM audit_log WHERE actor_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .bind(&alice_id)
        .fetch_one(&state.db.pool)
        .await
        .unwrap();
        assert_eq!(row.0, "user.reset_subscription");
        assert_eq!(row.1.as_deref(), Some(alice_id.as_str()));
    }

    /// 重置订阅有 60 秒冷却（429 + Retry-After），冷却后可再次重置；只 bump
    /// 该用户真正有资格的服务器，不再让全站服务器 xray 一起重启。
    #[tokio::test]
    async fn reset_subscription_is_cooled_down_and_only_republishes_eligible_servers() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (eligible_server, node) = make_server_node(&state, "hk", "n1").await;
        let (ineligible_server, _other_node) =
            make_server_node_at(&state, "jp", "n2", "198.51.100.66").await;
        give_package(
            &state,
            &alice_id,
            "卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        let app = crate::app::router(state.clone());
        let eligible_before = repo::servers::find_by_id(&state.db.pool, &eligible_server)
            .await
            .unwrap()
            .config_version;
        let ineligible_before = repo::servers::find_by_id(&state.db.pool, &ineligible_server)
            .await
            .unwrap()
            .config_version;

        let (status, body) = post(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let first_code = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap()
            .short_code;

        // 只 bump 有资格的服务器；无关服务器版本不动（不触发 xray 重启）。
        let eligible_after = repo::servers::find_by_id(&state.db.pool, &eligible_server)
            .await
            .unwrap()
            .config_version;
        let ineligible_after = repo::servers::find_by_id(&state.db.pool, &ineligible_server)
            .await
            .unwrap()
            .config_version;
        assert_eq!(eligible_after, eligible_before + 1, "有资格的服务器应 bump");
        assert_eq!(
            ineligible_after, ineligible_before,
            "无资格服务器不得被重置订阅牵连重启"
        );

        // 冷却内再次重置：429 + Retry-After + retry_after_secs，短码 / 世代不变。
        let (status, headers, body) = post_with_headers(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "subscription.reset_too_frequent", "{body}");
        let retry_after = headers
            .get(axum::http::header::RETRY_AFTER)
            .expect("冷却 429 必须带 Retry-After")
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert!((1..=60).contains(&retry_after), "{retry_after}");
        assert_eq!(
            body["params"]["retry_after_secs"].as_u64(),
            Some(retry_after),
            "{body}"
        );
        let unchanged = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap();
        assert_eq!(unchanged.short_code, first_code, "冷却期内不得轮换短码");
        assert_eq!(unchanged.subscription_credential_version, 1);
        let eligible_still = repo::servers::find_by_id(&state.db.pool, &eligible_server)
            .await
            .unwrap()
            .config_version;
        assert_eq!(
            eligible_still, eligible_after,
            "冷却 429 不得 bump 配置版本"
        );

        // 冷却结束（把 last reset 时间拨回 61 秒前）后再次重置成功。
        sqlx::query("UPDATE users SET short_code_updated_at = ? WHERE id = ?")
            .bind(repo::now() - repo::users::RESET_SHORT_CODE_COOLDOWN_SECS - 1)
            .bind(&alice_id)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (status, body) = post(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let after = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap();
        assert_ne!(after.short_code, first_code, "冷却结束后必须能再次轮换");
        assert_eq!(after.subscription_credential_version, 2);
        let eligible_final = repo::servers::find_by_id(&state.db.pool, &eligible_server)
            .await
            .unwrap()
            .config_version;
        assert_eq!(eligible_final, eligible_after + 1);
        let ineligible_final = repo::servers::find_by_id(&state.db.pool, &ineligible_server)
            .await
            .unwrap()
            .config_version;
        assert_eq!(ineligible_final, ineligible_before);
    }

    /// 多个会员在重置合并窗口内各自重置：同一服务器只按最新凭据版本下发一次，
    /// 不能 N 次重置触发 N 次 xray 重启。窗口内后者并入前者批次。
    #[tokio::test]
    async fn reset_republishes_are_coalesced_per_server_window() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist")
            .with_reset_apply_window(std::time::Duration::from_millis(800));
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        let (server_id, node_id) = make_server_node(&state, "hk", "n1").await;
        give_package(
            &state,
            &alice_id,
            "卡A",
            Some(1_000),
            None,
            Some(vec![node_id.clone()]),
        )
        .await;
        give_package(
            &state,
            &bob_id,
            "卡B",
            Some(1_000),
            None,
            Some(vec![node_id.clone()]),
        )
        .await;
        let app = crate::app::router(state.clone());
        let before = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;

        // 两个会员并发重置：确保两次请求在同一个合并窗口内到达，不依赖 CI 的
        // 调度速度（顺序发请求在重载 runner 上可能刚好跨过窗口边缘）。
        let (alice_result, bob_result) = tokio::join!(
            post(
                &app,
                Some(&alice_cookie),
                "/api/v1/me/subscription/reset",
                json!({}),
            ),
            post(
                &app,
                Some(&bob_cookie),
                "/api/v1/me/subscription/reset",
                json!({}),
            ),
        );
        let (status, body) = alice_result;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = bob_result;
        assert_eq!(status, StatusCode::OK, "{body}");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let current = repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap()
                .config_version;
            if current > before {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "重置后的合并下发没有在 5 秒内发生"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let after_one = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;
        assert_eq!(after_one, before + 1, "两次窗口内重置只能触发一次下发");
        // 再等过一个完整窗口确认没有第二次下发。
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let final_version = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap()
            .config_version;
        assert_eq!(final_version, after_one, "窗口内重置不得各触发一次重启");
        let alice = repo::users::find_by_id(&state.db.pool, &alice_id)
            .await
            .unwrap();
        let bob = repo::users::find_by_id(&state.db.pool, &bob_id)
            .await
            .unwrap();
        assert_eq!(alice.subscription_credential_version, 1);
        assert_eq!(bob.subscription_credential_version, 1);
    }

    /// 升级兼容：迁移 0101 之前已成功应用（无凭据快照）的服务器，在第一次重置
    /// 前应先回填旧的「实际运行」快照；重置后 apply 失败仍展示旧 UUID。
    #[tokio::test]
    async fn reset_backfills_a_pre_upgrade_confirmed_server_credential_snapshot() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (server_id, node_id) = make_server_node(&state, "hk", "n1").await;
        give_package(
            &state,
            &alice_id,
            "卡",
            Some(1_000),
            None,
            Some(vec![node_id.clone()]),
        )
        .await;
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        let outcome = crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        // 模拟升级前：只有 apply_status=ok，没有 applied_credential_plans 快照。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server_id,
            &pierwave_domain::apply::ApplyReport::from_result(1, true, None),
        )
        .await
        .unwrap();
        // 模拟迁移 0101 之前的旧库：虽然确认成功，但两张凭据快照表都是空的。
        sqlx::query("DELETE FROM applied_credential_plans")
            .execute(&state.db.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM desired_credential_plans")
            .execute(&state.db.pool)
            .await
            .unwrap();
        assert!(
            !repo::desired::has_applied_credential_plan(&state.db.pool, &server_id)
                .await
                .unwrap()
        );
        let secret = crate::routes::settings::subscription_secret(&state)
            .await
            .unwrap();
        let old_uuid =
            pierwave_domain::credentials::sub_uuid_versioned(&secret, &alice_id, &node_id, 0);
        let new_uuid =
            pierwave_domain::credentials::sub_uuid_versioned(&secret, &alice_id, &node_id, 1);
        let app = crate::app::router(state.clone());

        let (status, body) = post(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let new_code = body["url"]
            .as_str()
            .unwrap()
            .split("/api/v1/sub/")
            .nth(1)
            .unwrap()
            .to_string();
        // 重置前已回填 v1（旧世代 0）的实际运行快照。
        assert!(
            repo::desired::has_applied_credential_plan(&state.db.pool, &server_id)
                .await
                .unwrap(),
            "重置前应回填升级前已确认成功服务器的凭据快照"
        );
        // 发布的新版本 v2 apply 失败：订阅必须继续用旧 UUID。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server_id,
            &pierwave_domain::apply::ApplyReport::from_result(
                2,
                false,
                Some("xray 入站端口预检失败: 端口 443 已被占用 / address in use"),
            ),
        )
        .await
        .unwrap();
        let (status, _, body) = sub_get(&app, &new_code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body.contains(&old_uuid),
            "旧版本兼容应展示实际运行的旧 UUID：{body}"
        );
        assert!(
            !body.contains(&new_uuid),
            "新 UUID 尚未应用不能出现：{body}"
        );
    }

    /// `/me` 的订阅链接与订阅页共用同一套回退：订阅设置 → Agent 设置 → 请求头。
    #[tokio::test]
    async fn summary_subscription_url_follows_configured_bases() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        // 两个都为空：请求头 Host 推导。
        let (_, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert!(
            body["subscription"]["url"]
                .as_str()
                .unwrap()
                .starts_with("http://panel.example.com/api/v1/sub/"),
            "{body}"
        );

        // 只配 Agent：订阅回退到 Agent 地址。
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://agent.example.com",
        )
        .await
        .unwrap();
        let (_, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert!(
            body["subscription"]["url"]
                .as_str()
                .unwrap()
                .starts_with("https://agent.example.com/api/v1/sub/"),
            "{body}"
        );

        // 再配订阅：订阅地址覆盖 Agent 地址。
        repo::settings::set(
            &state.db.pool,
            "subscription_base_url",
            "https://sub.example.com",
        )
        .await
        .unwrap();
        let (_, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert!(
            body["subscription"]["url"]
                .as_str()
                .unwrap()
                .starts_with("https://sub.example.com/api/v1/sub/"),
            "{body}"
        );
        assert_eq!(
            body["subscription_url"], body["subscription"]["url"],
            "兼容字段必须与结构化字段一致"
        );

        // 重置订阅短码后返回的链接同样走配置，而不是请求头。
        let (status, body) = post(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/subscription/reset",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["url"]
                .as_str()
                .unwrap()
                .starts_with("https://sub.example.com/api/v1/sub/"),
            "{body}"
        );
    }

    /// 订阅链接必须能直接用于全部 13 种对用户展示的格式（前端只负责拼 `?target=`）。
    #[tokio::test]
    async fn subscription_url_works_for_every_supported_format() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        give_package(
            &state,
            &alice_id,
            "卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let url = body["subscription"]["url"].as_str().unwrap().to_string();
        let code = url.split("/api/v1/sub/").nth(1).unwrap().to_string();

        for format in [
            "clash",
            "mihomo",
            "stash",
            "surge",
            "egern",
            "surfboard",
            "loon",
            "qx",
            "singbox",
            "shadowrocket",
            "v2ray",
            "singbox-full",
            "surge-full",
        ] {
            let (status, _, rendered) = sub_get(&app, &code, Some(format)).await;
            assert_eq!(status, StatusCode::OK, "格式 {format} 应可用：{rendered}");
            assert!(!rendered.is_empty(), "格式 {format} 不应返回空内容");
        }
    }

    /// `/me` 会拼订阅链接：非法 Host 必须 400，不能把注入内容原样塞进 URL。
    #[tokio::test]
    async fn summary_rejects_hosts_that_could_inject_shell() {
        let (app, _, cookie, _) = setup().await;
        for host in ["evil';id;#", "$(id)", "panel.example.com extra"] {
            let request = Request::builder()
                .method(Method::GET)
                .uri("/api/v1/me/summary")
                .header(header::HOST, host)
                .header("cookie", &cookie)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "非法 Host 必须 400：{host:?}"
            );
        }
    }

    #[tokio::test]
    async fn all_me_endpoints_require_login() {
        let (app, _, _, _) = setup().await;
        for uri in [
            "/api/v1/me/summary",
            "/api/v1/me/traffic",
            "/api/v1/me/events",
            "/api/v1/me/subscription/fetches",
            "/api/v1/me/security/subscription-alert",
            "/api/v1/me/telegram",
        ] {
            let (status, _) = get(&app, None, uri).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
        }
        let (status, _) = post(&app, None, "/api/v1/me/subscription/reset", json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = post(&app, None, "/api/v1/me/telegram/bind-code", json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = request_with(
            &app,
            None,
            Method::PATCH,
            "/api/v1/me/telegram/prefs",
            Some(json!({"kind": "renewal", "enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) =
            request_with(&app, None, Method::DELETE, "/api/v1/me/telegram", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// 订阅端点直接返回文本（YAML/URI/JSON），这里复用一个只取状态与 body 的辅助函数。
    async fn sub_get(
        app: &Router,
        short_code: &str,
        target: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, String) {
        let uri = match target {
            Some(target) => format!("/api/v1/sub/{short_code}?target={target}"),
            None => format!("/api/v1/sub/{short_code}"),
        };
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, headers, String::from_utf8_lossy(&bytes).to_string())
    }

    /// 事件条数上限参数与管理员接口同款：非法值 400，越界夹到 1..=200。
    #[tokio::test]
    async fn me_events_limit_is_validated() {
        let (app, state, cookie, alice_id) = setup().await;
        for index in 0..3 {
            record_event(&state, "removed", &alice_id, &format!("alice-{index}")).await;
        }

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/events?limit=2").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 2);

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/events?limit=abc").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    /// `GET /api/v1/me/subscription/fetches`：只返回本人记录，`is_new_client`
    /// 取写入时定值（迁移 0072），`last_fetched_at` 是全量最近一次而不是本页最近一次。
    #[tokio::test]
    async fn subscription_fetches_are_scoped_and_report_new_clients() {
        let (app, state, cookie, alice_id) = setup().await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;
        // 间隔 100 秒，避开 60 秒去重窗口，三次都是独立行。
        for (user_id, ip, client, target, at) in [
            (&alice_id, "203.0.113.7", "clash", "clash", 100_i64),
            (&alice_id, "203.0.113.7", "singbox", "singbox", 200),
            (&alice_id, "203.0.113.7", "clash", "clash", 300),
            (&bob_id, "192.0.2.99", "browser", "uri", 999),
        ] {
            repo::subscription_fetches::record(
                &state.db.pool,
                repo::subscription_fetches::NewSubscriptionFetch {
                    user_id,
                    short_code: "code-1",
                    ip: Some(ip),
                    user_agent: Some("ua/1.0"),
                    client,
                    target,
                    fetched_at: at,
                },
            )
            .await
            .unwrap();
        }

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/subscription/fetches?limit=2",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["last_fetched_at"], 300,
            "最近拉取时间必须是本人全量历史的最新值"
        );
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["client"], "clash");
        assert_eq!(items[0]["target"], "clash");
        assert_eq!(items[0]["fetched_at"], 300);
        assert_eq!(items[0]["ip"], "203.0.113.7");
        assert_eq!(items[0]["is_new_client"], false, "clash 在此之前已经出现过");
        assert_eq!(items[1]["client"], "singbox");
        assert_eq!(items[1]["is_new_client"], true, "singbox 是首次出现");
        assert!(
            !body.to_string().contains("192.0.2.99"),
            "不能返回别人的拉取记录：{body}"
        );

        let (status, body) = get(&app, None, "/api/v1/me/subscription/fetches").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    }

    /// `limit` 边界：非整数与越界值一律 400（不再静默 clamp），1 与 100 正常。
    #[tokio::test]
    async fn subscription_fetches_limit_is_validated() {
        let (app, state, cookie, alice_id) = setup().await;
        for index in 0..3_i64 {
            repo::subscription_fetches::record(
                &state.db.pool,
                repo::subscription_fetches::NewSubscriptionFetch {
                    user_id: &alice_id,
                    short_code: "code-1",
                    ip: Some("203.0.113.7"),
                    user_agent: Some("ua/1.0"),
                    client: "clash",
                    target: "clash",
                    fetched_at: 100 + index * 100,
                },
            )
            .await
            .unwrap();
        }

        for (raw, code) in [
            ("0", "query.limit_out_of_range"),
            ("-1", "query.limit_out_of_range"),
            ("101", "query.limit_out_of_range"),
            ("abc", "query.limit_invalid"),
        ] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/me/subscription/fetches?limit={raw}"),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "limit={raw}：{body}");
            assert_eq!(body["code"], code, "limit={raw} 的 code");
            assert_eq!(
                body["params"],
                json!({ "min": 1, "max": 100 }),
                "limit={raw} 的错误数据必须带 min/max"
            );
        }
        for raw in ["1", "100"] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/me/subscription/fetches?limit={raw}"),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "limit={raw}：{body}");
            let expected = 3.min(raw.parse::<usize>().unwrap());
            assert_eq!(body["items"].as_array().unwrap().len(), expected);
        }

        // 缺省仍是 50 条上限（数据只有 3 条，验证默认路径可读）。
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/subscription/fetches").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 3);
    }

    /// 没有任何拉取记录时返回 `last_fetched_at: null` 与空列表，而不是报错。
    #[tokio::test]
    async fn subscription_fetches_empty_history_is_null() {
        let (app, _state, cookie, _alice_id) = setup().await;
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/subscription/fetches").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["last_fetched_at"].is_null());
        assert_eq!(body["items"].as_array().unwrap().len(), 0);
    }

    const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
                              AppleWebKit/537.36 Chrome/122.0 Safari/537.36";

    async fn record_fetch(
        state: &AppState,
        user_id: &str,
        at: i64,
        ip: Option<&str>,
        user_agent: Option<&str>,
    ) {
        repo::subscription_fetches::record(
            &state.db.pool,
            repo::subscription_fetches::NewSubscriptionFetch {
                user_id,
                short_code: "code-1",
                ip,
                user_agent,
                client: "browser",
                target: "uri",
                fetched_at: at,
            },
        )
        .await
        .unwrap();
    }

    /// 同一 10 分钟窗口内 3 个不同 IP → `multiple_ips`；只提醒，级别 warning。
    #[tokio::test]
    async fn subscription_alert_flags_three_ips_in_one_window() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        for (index, ip) in ["203.0.113.1", "203.0.113.2", "203.0.113.3"]
            .iter()
            .enumerate()
        {
            record_fetch(
                &state,
                &alice_id,
                now - 300 + index as i64 * 10,
                Some(ip),
                Some(BROWSER_UA),
            )
            .await;
        }

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], true);
        assert_eq!(body["level"], "warning");
        assert_eq!(body["reasons"], json!(["multiple_ips"]));
        assert_eq!(body["window_seconds"], 600);
        assert_eq!(body["distinct_ips"], 3);
        assert_eq!(body["fetch_count"], 3);
        assert_eq!(body["last_fetched_at"], now - 280);
    }

    /// 2 个不同 IP 不触发；`distinct_ips` 如实返回 2。
    #[tokio::test]
    async fn subscription_alert_does_not_flag_two_ips() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - 200,
            Some("203.0.113.1"),
            Some(BROWSER_UA),
        )
        .await;
        record_fetch(
            &state,
            &alice_id,
            now - 100,
            Some("203.0.113.2"),
            Some(BROWSER_UA),
        )
        .await;

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false);
        assert_eq!(body["level"], "info");
        assert_eq!(body["reasons"], json!([]));
        assert_eq!(body["distinct_ips"], 2);
        assert_eq!(body["fetch_count"], 2);
    }

    /// 单 IP + 通用 HTTP 库 UA（curl、python-requests）不再单独告警：
    /// 正常用户用脚本拉订阅不应被误报。普通浏览器同样不触发。
    #[tokio::test]
    async fn subscription_alert_does_not_flag_single_ip_library_user_agents() {
        for ua in ["curl/8.5.0", "python-requests/2.31.0", "okhttp/4.12.0"] {
            let (app, state, cookie, alice_id) = setup().await;
            let now = repo::now();
            record_fetch(&state, &alice_id, now - 100, Some("203.0.113.9"), Some(ua)).await;

            let (status, body) = get(
                &app,
                Some(&cookie),
                "/api/v1/me/security/subscription-alert",
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["suspected"], false, "单 IP + {ua} 不应告警：{body}");
            assert_eq!(body["level"], "info", "UA={ua}");
            assert_eq!(body["reasons"], json!([]), "UA={ua}");
            assert_eq!(body["distinct_ips"], 1);
        }

        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - 100,
            Some("203.0.113.10"),
            Some(BROWSER_UA),
        )
        .await;
        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "普通浏览器不应触发：{body}");
        assert_eq!(body["reasons"], json!([]));
    }

    /// 同一 10 分钟窗口内出现第二个 IP 时，通用 HTTP 库 UA 才计入 `crawler_ua`。
    #[tokio::test]
    async fn subscription_alert_flags_library_user_agent_with_two_ips() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - 300,
            Some("203.0.113.1"),
            Some("curl/8.5.0"),
        )
        .await;
        record_fetch(
            &state,
            &alice_id,
            now - 100,
            Some("203.0.113.2"),
            Some(BROWSER_UA),
        )
        .await;

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], true);
        assert_eq!(body["level"], "warning");
        assert_eq!(body["reasons"], json!(["crawler_ua"]));
        assert_eq!(body["distinct_ips"], 2);
        assert_eq!(body["fetch_count"], 2);

        // 第二个 IP 落在 10 分钟窗口之外 → 不满足第二信号。
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - 800,
            Some("203.0.113.1"),
            Some("curl/8.5.0"),
        )
        .await;
        record_fetch(
            &state,
            &alice_id,
            now - 199,
            Some("203.0.113.2"),
            Some(BROWSER_UA),
        )
        .await;
        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "第二信号必须在同一窗口：{body}");
        assert_eq!(body["reasons"], json!([]));
    }

    /// 真正的 bot / 无头浏览器 UA 单独出现就触发 `crawler_ua`。
    #[tokio::test]
    async fn subscription_alert_flags_bot_or_headless_user_agent_alone() {
        for ua in [
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
             (KHTML, like Gecko) HeadlessChrome/122.0.0.0 Safari/537.36",
        ] {
            let (app, state, cookie, alice_id) = setup().await;
            let now = repo::now();
            record_fetch(&state, &alice_id, now - 100, Some("203.0.113.9"), Some(ua)).await;

            let (status, body) = get(
                &app,
                Some(&cookie),
                "/api/v1/me/security/subscription-alert",
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["suspected"], true, "UA={ua}：{body}");
            assert_eq!(body["level"], "warning", "UA={ua}");
            assert_eq!(body["reasons"], json!(["crawler_ua"]), "UA={ua}");
        }
    }

    /// 3 个 IP 但不在同一个 10 分钟窗口内 → 不触发。
    #[tokio::test]
    async fn subscription_alert_ignores_ips_outside_the_window() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        for (index, offset) in [1500_i64, 800, 100].iter().enumerate() {
            record_fetch(
                &state,
                &alice_id,
                now - offset,
                Some(["203.0.113.1", "203.0.113.2", "203.0.113.3"][index]),
                Some(BROWSER_UA),
            )
            .await;
        }

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "{body}");
        assert_eq!(body["reasons"], json!([]));
        assert_eq!(body["distinct_ips"], 1, "任何窗口都只含一个 IP");
        assert_eq!(body["fetch_count"], 3);
    }

    /// 多个原因合并且去重；`datacenter_ip` 不会出现（暂不可用）。
    #[tokio::test]
    async fn subscription_alert_merges_reasons_without_duplicates() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        for (index, ip) in ["203.0.113.1", "203.0.113.2", "203.0.113.3"]
            .iter()
            .enumerate()
        {
            record_fetch(
                &state,
                &alice_id,
                now - 300 + index as i64 * 10,
                Some(ip),
                Some(BROWSER_UA),
            )
            .await;
        }
        record_fetch(
            &state,
            &alice_id,
            now - 50,
            Some("203.0.113.4"),
            Some("curl/8.5.0"),
        )
        .await;

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["reasons"], json!(["multiple_ips", "crawler_ua"]));
        assert_eq!(body["level"], "warning");
        assert_eq!(body["distinct_ips"], 4, "爬虫那次拉取也落在同一窗口内");
        assert_eq!(body["fetch_count"], 4);
        assert!(
            !body["reasons"]
                .as_array()
                .unwrap()
                .iter()
                .any(|reason| reason == "datacenter_ip"),
            "datacenter_ip 暂不可用，不能凭空返回：{body}"
        );
    }

    /// 只看当前用户：别人的 3 个 IP 不能把本人标记成泄露。
    #[tokio::test]
    async fn subscription_alert_is_scoped_to_the_session_user() {
        let (app, state, cookie, alice_id) = setup().await;
        let (bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        let now = repo::now();
        for (index, ip) in ["198.51.100.1", "198.51.100.2", "198.51.100.3"]
            .iter()
            .enumerate()
        {
            record_fetch(
                &state,
                &bob_id,
                now - 300 + index as i64 * 10,
                Some(ip),
                Some(BROWSER_UA),
            )
            .await;
        }
        record_fetch(
            &state,
            &alice_id,
            now - 100,
            Some("203.0.113.1"),
            Some(BROWSER_UA),
        )
        .await;

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "不能把 bob 的记录算到 alice 头上");
        assert_eq!(body["fetch_count"], 1);
        assert_eq!(body["distinct_ips"], 1);

        let (status, body) = get(
            &app,
            Some(&bob_cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], true);
        assert_eq!(body["reasons"], json!(["multiple_ips"]));
    }

    /// 无记录时的完整响应形状。
    #[tokio::test]
    async fn subscription_alert_empty_history_is_neutral() {
        let (app, _state, cookie, _alice_id) = setup().await;
        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body,
            json!({
                "suspected": false,
                "level": "info",
                "reasons": [],
                "window_seconds": 600,
                "distinct_ips": 0,
                "fetch_count": 0,
                "last_fetched_at": null,
            })
        );
    }

    /// 固定最近 24h：更早的爬虫 UA 与 IP 都不计入。
    #[tokio::test]
    async fn subscription_alert_ignores_fetches_older_than_24h() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - LOOKBACK_SECS - 1,
            Some("203.0.113.1"),
            Some("curl/8.5.0"),
        )
        .await;

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "24h 之前的数据必须截断");
        assert_eq!(body["fetch_count"], 0);
        assert_eq!(body["distinct_ips"], 0);
        assert!(body["last_fetched_at"].is_null());
    }

    /// 未来时间戳（时钟跳变 / 脏数据）不属于「最近 24h」：不能触发告警，
    /// 也不能把 `last_fetched_at` 顶到未来。
    #[tokio::test]
    async fn subscription_alert_ignores_future_timestamps() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        record_fetch(
            &state,
            &alice_id,
            now - 100,
            Some("203.0.113.1"),
            Some(BROWSER_UA),
        )
        .await;
        for (index, ip) in ["198.51.100.1", "198.51.100.2", "198.51.100.3"]
            .iter()
            .enumerate()
        {
            record_fetch(
                &state,
                &alice_id,
                now + 3_600 + index as i64 * 10,
                Some(ip),
                Some(if index == 0 { "curl/8.5.0" } else { BROWSER_UA }),
            )
            .await;
        }

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["suspected"], false, "未来行不能触发原因：{body}");
        assert_eq!(body["reasons"], json!([]));
        assert_eq!(body["fetch_count"], 1, "只统计 now 之前的行：{body}");
        assert_eq!(body["distinct_ips"], 1);
        assert_eq!(body["last_fetched_at"], now - 100);
    }

    /// 用户侧转发对账：永远按会话用户过滤，不返回 `user_name`。
    #[tokio::test]
    async fn forward_traffic_is_scoped_to_the_session_user() {
        let (app, state, cookie, alice_id) = setup().await;
        let (server, _) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let alice_fwd = repo::forwards::create_owned(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "alice-fwd".into(),
                listen_port: 22001,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &alice_id,
            10,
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
        let bob_fwd = repo::forwards::create_owned(
            &state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "bob-fwd".into(),
                listen_port: 22002,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
            &bob.id,
            10,
        )
        .await
        .unwrap();

        let today = time::business_date(repo::now());
        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &today,
            &alice_fwd.id,
            &alice_id,
            100,
            120,
        )
        .await
        .unwrap();
        repo::forward_traffic::accumulate_daily(&state.db.pool, &today, &bob_fwd.id, &bob.id, 7, 8)
            .await
            .unwrap();

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/forward-traffic?days=3").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["totals"]["bytes"], 100);
        assert_eq!(body["totals"]["weighted"], 120);
        assert_eq!(body["days"].as_array().unwrap().len(), 3);
        let rows = body["by_forward"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "只能看到自己的转发");
        assert_eq!(rows[0]["forward_id"], alice_fwd.id);
        assert_eq!(rows[0]["name"], "alice-fwd");
        assert!(
            rows[0].get("user_name").is_none(),
            "用户端响应不返回 user_name: {body}"
        );

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/forward-traffic?days=0").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "forward_usage.days_invalid");

        let (status, _) = get(&app, None, "/api/v1/me/forward-traffic").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// 双线用量：旧字段不变，新增的 `chain_*` 只统计链入口、且按会话用户隔离。
    #[tokio::test]
    async fn forward_traffic_reports_chain_totals_without_changing_old_fields() {
        let (app, state, cookie, alice_id) = setup().await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;

        let now = repo::now();
        let today = time::business_date(now);
        let yesterday = time::business_date(now - 86_400);
        let outside = time::business_date(now - 4 * 86_400);

        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &today,
            "fwd-alice",
            &alice_id,
            100,
            120,
        )
        .await
        .unwrap();
        // 链入口：alice 今天 + 昨天；bob 今天（不能被 alice 看到）；窗口外不进来。
        repo::chain_traffic::accumulate_daily(
            &state.db.pool,
            &today,
            "chain-alice",
            &alice_id,
            30,
            36,
        )
        .await
        .unwrap();
        repo::chain_traffic::accumulate_daily(
            &state.db.pool,
            &yesterday,
            "chain-alice",
            &alice_id,
            10,
            12,
        )
        .await
        .unwrap();
        repo::chain_traffic::accumulate_daily(&state.db.pool, &today, "chain-bob", &bob_id, 7, 8)
            .await
            .unwrap();
        repo::chain_traffic::accumulate_daily(
            &state.db.pool,
            &outside,
            "chain-alice",
            &alice_id,
            999,
            999,
        )
        .await
        .unwrap();

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/forward-traffic?days=3").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        // 旧字段回归：totals / days / by_forward 的语义与形状都不变。
        assert_eq!(body["totals"]["bytes"], 100);
        assert_eq!(body["totals"]["weighted"], 120);
        assert_eq!(body["by_forward"].as_array().unwrap().len(), 1);
        assert_eq!(body["by_forward"][0]["forward_id"], "fwd-alice");
        let days = body["days"].as_array().unwrap();
        assert_eq!(days.len(), 3);
        assert_eq!(days[2]["day"], today);
        assert_eq!(days[2]["bytes"], 100);
        assert_eq!(days[2]["weighted"], 120);
        // 新字段：链入口只按会话用户过滤，窗口外的 999 不出现。
        assert_eq!(body["chain_totals"]["bytes"], 40);
        assert_eq!(body["chain_totals"]["weighted"], 48);
        assert_eq!(days[0]["chain_bytes"], 0);
        assert_eq!(days[0]["chain_weighted"], 0);
        assert_eq!(days[1]["chain_bytes"], 10);
        assert_eq!(days[1]["chain_weighted"], 12);
        assert_eq!(days[2]["chain_bytes"], 30);
        assert_eq!(days[2]["chain_weighted"], 36);

        // days=1 边界：日期数组与链窗口同步收缩到只剩今天。
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/forward-traffic?days=1").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"].as_array().unwrap().len(), 1);
        assert_eq!(body["days"][0]["chain_bytes"], 30);
        assert_eq!(body["chain_totals"]["bytes"], 30);
        assert_eq!(body["chain_totals"]["weighted"], 36);
    }

    // ------------------------------------------------------------------
    // 会员端新接口：套餐限速 / 按节点用量 / 节点状态。
    // ------------------------------------------------------------------

    /// 套餐限速只跟主套餐（最近一张生效卡）走：null / 0 / 正数三种语义原样返回，
    /// 别人的套餐不能因为这次新增字段而泄漏。
    #[tokio::test]
    async fn summary_package_reports_the_primary_speed_limit() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;
        let app = crate::app::router(state.clone());

        give_package_with_speed(&state, &alice_id, "不限卡", Some(1_000), None, None, None).await;
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["package"]["speed_limit_kbps"].is_null(),
            "没有限速档位时必须是 null，而不是 0：{body}"
        );

        give_package_with_speed(
            &state,
            &alice_id,
            "显式不限卡",
            Some(1_000),
            None,
            None,
            Some(0),
        )
        .await;
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["package"]["speed_limit_kbps"], 0,
            "0 = 显式不限，必须原样保留：{body}"
        );

        give_package_with_speed(
            &state,
            &alice_id,
            "限速卡",
            Some(1_000),
            None,
            None,
            Some(2_048),
        )
        .await;
        give_package_with_speed(
            &state,
            &bob_id,
            "Bob 卡",
            Some(1_000),
            None,
            None,
            Some(9_999),
        )
        .await;
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["name"], "限速卡");
        assert_eq!(body["package"]["speed_limit_kbps"], 2_048);
        // 用套餐名（以及上面的 package speed）判断隔离；不能拿裸 "9999"
        // 做字符串检查，随机 UUID 本身就含 "9999" 时会误报。
        assert!(
            !body.to_string().contains("Bob 卡"),
            "别人的套餐不能出现在我的 summary：{body}"
        );
    }

    /// `effective_speed_limit_kbps` 取当前授权节点中最严的一档：它与主套餐
    /// 档位分开，过期卡 / 套餐没覆盖到的节点都不参与。
    #[tokio::test]
    async fn summary_reports_the_strictest_effective_speed_limit() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        let (server, fast_node) = make_server_node(&state, "hk-a", "fast-01").await;
        let slow_node = make_custom_node(
            &state,
            &server,
            "slow-01",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;

        // 先建慢卡（2048，覆盖 slow）；再建快卡（4096，覆盖 fast）成为主套餐。
        give_package_with_speed(
            &state,
            &alice_id,
            "慢卡",
            Some(100_000),
            None,
            Some(vec![slow_node]),
            Some(2_048),
        )
        .await;
        give_package_with_speed(
            &state,
            &alice_id,
            "快卡",
            Some(100_000),
            None,
            Some(vec![fast_node.clone()]),
            Some(4_096),
        )
        .await;
        // 已过期的最严卡（100）不能参与实际档位计算。
        give_package_with_speed(
            &state,
            &alice_id,
            "过期卡",
            Some(100_000),
            Some(1),
            Some(vec![fast_node]),
            Some(100),
        )
        .await;

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["package"]["name"], "快卡");
        assert_eq!(body["package"]["speed_limit_kbps"], 4_096);
        assert_eq!(
            body["effective_speed_limit_kbps"], 2_048,
            "实际档位取所有可用节点里最小正数：{body}"
        );
    }

    /// 按节点用量：加权聚合、按 bytes 降序、share 归一化、窗口边界与越权参数。
    ///
    /// 授权范围外的节点**仍返回历史行**，只是 `in_scope = false`；share 分母
    /// 是全部返回行。别的用户的数据仍然不能出现。
    #[tokio::test]
    async fn node_usage_keeps_history_and_marks_scope() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;
        let app = crate::app::router(state.clone());

        let (server_a, node_a1) = make_server_node(&state, "hk-a", "hk-01").await;
        let node_a2 = make_custom_node(
            &state,
            &server_a,
            "jp-02",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        // 同一台服务器上、但不在 alice 套餐范围内的节点：历史用量仍返回，
        // 只把 in_scope 标成 false。
        let node_extra = make_custom_node(
            &state,
            &server_a,
            "extra-03",
            "vless",
            9443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        let (_server_b, node_b) =
            make_server_node_at(&state, "hk-b", "bob-01", OTHER_SERVER_ADDRESS).await;

        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![node_a1.clone(), node_a2.clone()]),
        )
        .await;
        give_package(
            &state,
            &bob_id,
            "Bob 卡",
            Some(100_000),
            None,
            Some(vec![node_b.clone()]),
        )
        .await;

        let now = repo::now();
        let today = time::business_date(now);
        let yesterday = time::business_date(now - 86_400);
        // 上行/下行故意与 weighted 不同，证明接口用的是加权口径。
        seed_node_daily(&state, &today, &server_a, "hk-01", &alice_id, 100).await;
        seed_node_daily(&state, &yesterday, &server_a, "hk-01", &alice_id, 100).await;
        seed_node_daily(&state, &today, &server_a, "jp-02", &alice_id, 300).await;
        // 不在授权范围内的节点，以及别的用户：都不能出现在响应里。
        seed_node_daily(&state, &today, &server_a, "extra-03", &alice_id, 500).await;
        seed_node_daily(&state, &today, &server_a, "bob-01", &bob_id, 999).await;

        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/me/node-usage?days=2&user_id={bob_id}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"], 2);
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "授权范围外的历史行也要返回：{body}");
        // 500 > 300 > 200；share 分母是全部返回行（1000）。
        assert_eq!(items[0]["node_id"], node_extra);
        assert_eq!(items[0]["bytes"], 500);
        assert_eq!(items[0]["share"], 0.5);
        assert_eq!(items[0]["in_scope"], false, "不在套餐内的节点：{body}");
        assert_eq!(items[0]["node_deleted"], false);
        assert_eq!(items[1]["node_id"], node_a2);
        assert_eq!(items[1]["bytes"], 300);
        assert_eq!(items[1]["share"], 0.3);
        assert_eq!(items[1]["in_scope"], true);
        assert_eq!(items[2]["node_id"], node_a1);
        assert_eq!(items[2]["bytes"], 200, "同节点跨天必须累加");
        assert_eq!(items[2]["share"], 0.2);
        assert_eq!(items[2]["in_scope"], true);
        let share_sum: f64 = items
            .iter()
            .map(|item| item["share"].as_f64().unwrap())
            .sum();
        assert!((share_sum - 1.0).abs() < 1e-9, "share 之和必须为 1");
        assert_eq!(items[0]["node_deleted"], false);
        let text = body.to_string();
        assert!(!text.contains(&node_b), "别人的节点不能出现：{body}");
        assert!(
            items.iter().all(|item| item["bytes"] != 999),
            "别人的用量不能出现：{body}"
        );
        assert!(
            text.contains("extra-03"),
            "自己的历史节点名可以出现：{body}"
        );

        // 1 天窗口只统计今天；昨天那 100 不能带进来。
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage?days=1").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "{body}");
        assert_eq!(items[0]["bytes"], 500);
        assert_eq!(items[1]["bytes"], 300);
        assert_eq!(items[2]["bytes"], 100);
        assert!((items[0]["share"].as_f64().unwrap() - 500.0 / 900.0).abs() < 1e-9);
        assert!((items[1]["share"].as_f64().unwrap() - 300.0 / 900.0).abs() < 1e-9);
        assert!((items[2]["share"].as_f64().unwrap() - 100.0 / 900.0).abs() < 1e-9);

        // 默认 7 天；30 天是合法上界，31 已在下面按非法值覆盖。
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"], 7, "缺省窗口必须是 7 天：{body}");
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage?days=30").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["days"], 30);

        for bad in ["0", "31", "-1", "abc"] {
            let (status, body) = get(
                &app,
                Some(&alice_cookie),
                &format!("/api/v1/me/node-usage?days={bad}"),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "days={bad}: {body}");
            assert_eq!(body["code"], "node_usage.days_invalid");
        }

        let (status, _) = get(&app, None, "/api/v1/me/node-usage").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// 删除节点后历史用量仍能看到，但必须明确标注「已删除」而不是伪装成现役节点。
    #[tokio::test]
    async fn node_usage_marks_deleted_nodes_without_leaking_names() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        let (server, node) = make_server_node(&state, "hk-a", "gone-01").await;
        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;

        let today = time::business_date(repo::now());
        seed_node_daily(&state, &today, &server, "gone-01", &alice_id, 400).await;
        assert!(node_repo::delete(&state.db.pool, &node).await.unwrap());

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "删除节点不能把历史行一起抹掉：{body}");
        assert_eq!(items[0]["node_deleted"], true);
        assert_eq!(
            items[0]["in_scope"], false,
            "已删除节点不可能在授权范围：{body}"
        );
        assert!(items[0]["node_id"].is_null(), "已删除节点没有 id：{body}");
        assert_eq!(items[0]["node_name"], "已删除");
        assert_eq!(items[0]["server_name"], "hk-a");
        assert_eq!(items[0]["bytes"], 400);
        assert_eq!(items[0]["share"], 1.0);
    }

    /// 同 server、同 tag 的节点删除后重建：旧节点的历史和新节点的流量必须分开。
    ///
    /// 迁移 0075 让日账本按写入时的 `node_id` 聚合；旧行在 JOIN 不到 `nodes`
    /// 时显示为已删除，绝不会因为新节点用了同一个 tag 就被合并或挂过去。
    #[tokio::test]
    async fn node_usage_keeps_old_history_separate_after_same_tag_rebuild() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        let (server, old_node) = make_server_node(&state, "hk-a", "reuse-01").await;
        // 套餐覆盖全部节点，重建后的新节点也自动在范围内。
        give_package(&state, &alice_id, "Alice 卡", Some(100_000), None, None).await;

        let now = repo::now();
        let today = time::business_date(now);
        let yesterday = time::business_date(now - 86_400);
        seed_node_daily(&state, &yesterday, &server, "reuse-01", &alice_id, 200).await;

        assert!(node_repo::delete(&state.db.pool, &old_node).await.unwrap());
        let new_node = make_custom_node(
            &state,
            &server,
            "reuse-01",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        seed_node_daily(&state, &today, &server, "reuse-01", &alice_id, 300).await;

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage?days=2").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "新旧节点不能合并成一行：{body}");
        assert_eq!(items[0]["node_id"], new_node);
        assert_eq!(items[0]["bytes"], 300);
        assert_eq!(items[0]["node_deleted"], false);
        assert_eq!(items[0]["in_scope"], true);
        assert!(items[1]["node_id"].is_null(), "旧节点已删除：{body}");
        assert_eq!(items[1]["bytes"], 200, "旧历史必须留在旧行：{body}");
        assert_eq!(items[1]["node_deleted"], true);
        assert_eq!(items[1]["in_scope"], false);
        assert_eq!(items[1]["node_name"], "已删除");
    }

    /// `node_id` 为 NULL 的历史行（迁移前数据、seed 数据、写入时节点还不存在）
    /// 回退按 `(server_id, node_tag)` 解析当前节点：解析得到就不是已删除，
    /// 节点名 / 服务器名 / `in_scope` 都按这个当前节点返回。
    #[tokio::test]
    async fn node_usage_resolves_null_node_id_rows_by_server_tag() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        // 只有服务器、没有节点：写入时的 node_id 解析结果是 NULL。
        let (server, _token) = servers::create(&state.db.pool, "hk-a", SERVER_ADDRESS, "external")
            .await
            .unwrap();
        give_package(&state, &alice_id, "Alice 卡", Some(100_000), None, None).await;
        let now = repo::now();
        let today = time::business_date(now);
        let yesterday = time::business_date(now - 86_400);
        seed_node_daily(&state, &today, &server.id, "late-01", &alice_id, 100).await;
        seed_node_daily(&state, &yesterday, &server.id, "late-01", &alice_id, 50).await;

        // 节点在历史行之后才出现（seed 数据也是这种形态）：必须按 tag 解析回来。
        let node = make_custom_node(
            &state,
            &server.id,
            "late-01",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage?days=2").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "NULL node_id 按 (server, tag) 合并：{body}");
        assert_eq!(items[0]["node_id"], node, "必须解析到现有节点：{body}");
        assert_eq!(items[0]["node_name"], "late-01");
        assert_eq!(items[0]["server_name"], "hk-a");
        assert_eq!(items[0]["bytes"], 150, "两天历史必须都保留：{body}");
        assert_eq!(items[0]["share"], 1.0);
        assert_eq!(
            items[0]["node_deleted"], false,
            "节点存在时不能判已删除：{body}"
        );
        assert_eq!(items[0]["in_scope"], true);
    }

    /// 同一节点一半行有 `node_id`、一半为 NULL：按解析后的节点身份合并成一行，
    /// 而不是拆成「现役」和「已删除」两条。
    #[tokio::test]
    async fn node_usage_merges_rows_with_and_without_node_id() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        // 只有服务器、没有节点时写入昨天：node_id 落 NULL。
        let (server, _token) = servers::create(&state.db.pool, "hk-a", SERVER_ADDRESS, "external")
            .await
            .unwrap();
        give_package(&state, &alice_id, "Alice 卡", Some(100_000), None, None).await;
        let now = repo::now();
        let today = time::business_date(now);
        let yesterday = time::business_date(now - 86_400);
        seed_node_daily(&state, &yesterday, &server.id, "merge-01", &alice_id, 100).await;
        // 节点出现后写入今天：node_id 是新节点 id。
        let new_node = make_custom_node(
            &state,
            &server.id,
            "merge-01",
            "vless",
            8443,
            json!({"settings": {"clients": [], "decryption": "none"}}),
        )
        .await;
        seed_node_daily(&state, &today, &server.id, "merge-01", &alice_id, 200).await;

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage?days=2").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "同一节点有 id / 无 id 的行必须合并：{body}");
        assert_eq!(items[0]["node_id"], new_node);
        assert_eq!(items[0]["node_name"], "merge-01");
        assert_eq!(items[0]["bytes"], 300, "两行用量必须累加：{body}");
        assert_eq!(items[0]["share"], 1.0);
        assert_eq!(items[0]["node_deleted"], false);
        assert_eq!(items[0]["in_scope"], true);
    }

    /// 窗口内只有 0 字节时：仍然可以返回节点，但 share 必须是 0 而不是 NaN。
    #[tokio::test]
    async fn node_usage_zero_total_has_zero_share() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let app = crate::app::router(state.clone());

        let (server, node) = make_server_node(&state, "hk-a", "zero-01").await;
        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        let today = time::business_date(repo::now());
        seed_node_daily(&state, &today, &server, "zero-01", &alice_id, 0).await;

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-usage").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{body}");
        assert_eq!(items[0]["node_id"], node);
        assert_eq!(items[0]["bytes"], 0);
        assert_eq!(items[0]["share"], 0.0, "总量为 0 时 share 必须为 0：{body}");
    }

    /// 节点状态：online 只认服务器状态；24h 指标来自采样；没数据必须是 null。
    #[tokio::test]
    async fn node_status_reports_server_state_and_marks_missing_samples() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (bob_id, _bob_cookie) = make_user(&state, "bob", "user").await;

        let (server_a, node_a) = make_server_node(&state, "hk-a", "a").await;
        let (server_b, node_b) =
            make_server_node_at(&state, "jp-b", "b", OTHER_SERVER_ADDRESS).await;
        let (_server_bob, node_bob) = make_server_node_at(&state, "us-c", "bob", "192.0.2.9").await;

        let now = repo::now();
        servers::update_health(
            &state.db.pool,
            &server_a,
            "1.0.0",
            &servers::HealthSnapshot {
                latency_ms: Some(40),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        servers::update_health(
            &state.db.pool,
            &server_b,
            "1.0.0",
            &servers::HealthSnapshot {
                latency_ms: Some(50),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::server_samples::record_round(&state.db.pool, now - 300)
            .await
            .unwrap();

        servers::mark_offline(&state.db.pool, &server_a)
            .await
            .unwrap();
        servers::update_health(
            &state.db.pool,
            &server_b,
            "1.0.0",
            &servers::HealthSnapshot {
                latency_ms: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::server_samples::record_round(&state.db.pool, now)
            .await
            .unwrap();

        // 采样写完之后才建：这台服务器从没有过采样，用来验证 has_data = false。
        let (_server_c, node_c) = make_server_node(&state, "sg-c", "c").await;

        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![node_a.clone(), node_b.clone(), node_c.clone()]),
        )
        .await;
        give_package(
            &state,
            &bob_id,
            "Bob 卡",
            Some(100_000),
            None,
            Some(vec![node_bob.clone()]),
        )
        .await;

        let app = crate::app::router(state.clone());
        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            &format!("/api/v1/me/node-status?user_id={bob_id}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "只返回自己的节点：{body}");
        let by_id: BTreeMap<&str, &Value> = items
            .iter()
            .map(|item| (item["node_id"].as_str().unwrap(), item))
            .collect();

        let a = by_id[node_a.as_str()];
        assert_eq!(a["online"], false);
        assert_eq!(a["latency_ms"], 40, "只取在线采样的平均延迟：{a}");
        assert_eq!(a["uptime_24h"], 50.0);
        assert_eq!(a["has_data"], true);
        assert!(a["last_seen_at"].is_number(), "{a}");

        let b = by_id[node_b.as_str()];
        assert_eq!(b["online"], true);
        assert_eq!(b["latency_ms"], 55, "两轮在线采样平均：{b}");
        assert_eq!(b["uptime_24h"], 100.0);
        assert_eq!(b["has_data"], true);

        let c = by_id[node_c.as_str()];
        assert_eq!(c["online"], false);
        assert!(c["latency_ms"].is_null(), "没有采样必须是 null：{c}");
        assert!(c["uptime_24h"].is_null(), "没有采样必须是 null：{c}");
        assert!(c["last_seen_at"].is_null(), "{c}");
        assert_eq!(c["has_data"], false);

        assert!(
            !body.to_string().contains(&node_bob) && !body.to_string().contains("us-c"),
            "别人的节点不能出现：{body}"
        );

        let (status, _) = get(&app, None, "/api/v1/me/node-status").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// `has_data` 只表示「窗口内有没有采样」，不表示「在线」：
    /// 全部离线采样的服务器必须给出 `uptime_24h = 0.0` + `latency_ms = null`，
    /// 而不是把 0% 伪装成 null（无数据）或把延迟编成 0。
    #[tokio::test]
    async fn node_status_separates_all_offline_samples_from_missing_data() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        // 一直离线：每轮都写 online=0 的采样。
        let (offline_server, offline_node) = make_server_node(&state, "offline", "off").await;
        // 两轮在线 + 一轮离线：可用率 2/3 = 66.7%。
        let (ratio_server, ratio_node) = make_server_node(&state, "ratio", "ratio").await;
        servers::mark_offline(&state.db.pool, &offline_server)
            .await
            .unwrap();
        servers::update_health(
            &state.db.pool,
            &ratio_server,
            "1.0.0",
            &servers::HealthSnapshot {
                latency_ms: Some(40),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let base = repo::server_samples::align_ts(repo::now());
        repo::server_samples::record_round(&state.db.pool, base - 600)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, base - 300)
            .await
            .unwrap();
        servers::mark_offline(&state.db.pool, &ratio_server)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, base)
            .await
            .unwrap();

        // 采样之后才上线的新服务器：`online = true`，但 24h 内没有任何采样。
        let (fresh_server, fresh_node) = make_server_node(&state, "fresh", "fresh").await;
        servers::mark_online(&state.db.pool, &fresh_server)
            .await
            .unwrap();

        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![
                offline_node.clone(),
                ratio_node.clone(),
                fresh_node.clone(),
            ]),
        )
        .await;

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/node-status").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        let by_id: BTreeMap<&str, &Value> = items
            .iter()
            .map(|item| (item["node_id"].as_str().unwrap(), item))
            .collect();

        let off = by_id[offline_node.as_str()];
        assert_eq!(off["online"], false);
        assert_eq!(off["has_data"], true, "有采样就不能说没数据：{off}");
        assert_eq!(off["uptime_24h"], 0.0, "全离线必须是 0%，不是 null：{off}");
        assert!(
            off["latency_ms"].is_null(),
            "没有在线采样必须是 null：{off}"
        );
        assert!(off["last_seen_at"].is_null(), "从未连接过：{off}");

        let ratio = by_id[ratio_node.as_str()];
        assert_eq!(ratio["online"], false);
        assert_eq!(ratio["has_data"], true);
        assert_eq!(ratio["uptime_24h"], 66.7, "2/3 保留一位小数：{ratio}");
        assert_eq!(ratio["latency_ms"], 40, "只平均在线采样：{ratio}");
        assert!(ratio["last_seen_at"].is_number(), "{ratio}");

        let fresh = by_id[fresh_node.as_str()];
        assert_eq!(fresh["online"], true);
        assert_eq!(fresh["has_data"], false, "没有采样：{fresh}");
        assert!(fresh["latency_ms"].is_null(), "没有采样不能写 0：{fresh}");
        assert!(fresh["uptime_24h"].is_null(), "没有采样不能写 0%：{fresh}");
        assert!(fresh["last_seen_at"].is_number(), "{fresh}");
    }

    /// `/me/node-status` 的 24h 指标优先读 5 分钟 rollup，且响应与原始表
    /// 完全一致；某台服务器没有 rollup（升级首轮 / 回填未完成）时只回退这一台。
    #[tokio::test]
    async fn node_status_reads_rollup_and_matches_raw_response() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;

        let (server_a, node_a) = make_server_node(&state, "hk-a", "a").await;
        let (server_b, node_b) =
            make_server_node_at(&state, "jp-b", "b", OTHER_SERVER_ADDRESS).await;

        // 两台各两轮在线采样，延迟不同；rollup 后可用率 / 计数 / 延迟都必须
        // 与原始表一致。
        for (server, latency) in [(&server_a, 40_i64), (&server_b, 60_i64)] {
            servers::update_health(
                &state.db.pool,
                server,
                "1.0.0",
                &servers::HealthSnapshot {
                    latency_ms: Some(latency),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        }
        let now = repo::now();
        let base = repo::server_samples::align_ts(now);
        // 窗口起点也写一条采样，保证 rollup 从第一桶就覆盖整个窗口，
        // 端到端测试才会真正走 rollup 快路径（否则会按「部分窗口」回退）。
        let window_start = (now - 86_400) - (now - 86_400).rem_euclid(300);
        repo::server_samples::record_round(&state.db.pool, window_start)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, base - 600)
            .await
            .unwrap();
        repo::server_samples::record_round(&state.db.pool, base - 300)
            .await
            .unwrap();
        servers::mark_offline(&state.db.pool, &server_a)
            .await
            .unwrap();
        servers::update_health(
            &state.db.pool,
            &server_b,
            "1.0.0",
            &servers::HealthSnapshot {
                latency_ms: Some(80),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::server_samples::record_round(&state.db.pool, base)
            .await
            .unwrap();

        give_package(
            &state,
            &alice_id,
            "Alice 卡",
            Some(100_000),
            None,
            Some(vec![node_a.clone(), node_b.clone()]),
        )
        .await;

        let app = crate::app::router(state.clone());
        let (status, raw) = get(&app, Some(&alice_cookie), "/api/v1/me/node-status").await;
        assert_eq!(status, StatusCode::OK, "{raw}");
        // 回退路径（还没有 rollup）先给出基准响应。
        let raw_items = raw["items"].as_array().unwrap().clone();
        assert_eq!(raw_items.len(), 2, "{raw}");

        repo::server_metrics::rollup_round(&state.db.pool, now)
            .await
            .unwrap();
        let (status, rolled) = get(&app, Some(&alice_cookie), "/api/v1/me/node-status").await;
        assert_eq!(status, StatusCode::OK, "{rolled}");
        assert_eq!(rolled, raw, "rollup 路径必须与原始表响应完全一致");

        // 部分回退：删掉 B 的 rollup，A 继续走 rollup、B 回退原始表。
        sqlx::query("DELETE FROM server_metric_rollups WHERE server_id = ?")
            .bind(&server_b)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (status, partial) = get(&app, Some(&alice_cookie), "/api/v1/me/node-status").await;
        assert_eq!(status, StatusCode::OK, "{partial}");
        assert_eq!(partial, raw, "逐台回退后结果仍必须与原始表一致");
    }

    /// Telegram 状态只返回会话用户自己的绑定，且 chat id 必须打码。
    #[tokio::test]
    async fn telegram_status_is_scoped_and_masks_the_chat_id() {
        let (app, state, alice_cookie, alice_id) = setup().await;
        let (_bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        repo::user_telegram::bind(
            &state.db.pool,
            &alice_id,
            "-1001234567890",
            Some("alice_tg"),
            "zh-CN",
            repo::now(),
        )
        .await
        .unwrap();

        let (status, body) = get(&app, Some(&alice_cookie), "/api/v1/me/telegram").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["bound"], true);
        assert_eq!(body["username"], "alice_tg");
        assert_eq!(body["chat_masked"], "-10***90");
        assert_eq!(body["prefs"]["renewal"], true);
        assert_eq!(body["prefs"]["login_new_ip"], true);
        assert_eq!(body["prefs"]["enforcement"], true);
        assert_eq!(body["prefs"]["leak"], false, "泄露预警默认关闭");
        assert!(
            !body.to_string().contains("-1001234567890"),
            "接口不能回显 chat id 明文：{body}"
        );

        let (status, body) = get(&app, Some(&bob_cookie), "/api/v1/me/telegram").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["bound"], false, "不能看到别人的绑定");
        assert!(body["username"].is_null());
        assert!(body["chat_masked"].is_null());

        let (status, body) = request_with(
            &app,
            Some(&alice_cookie),
            Method::DELETE,
            "/api/v1/me/telegram",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["bound"], false);
        assert!(repo::user_telegram::binding(&state.db.pool, &alice_id)
            .await
            .unwrap()
            .is_none());
    }

    /// 绑定码需要已配置的 bot；返回 10 分钟深链，且只能被消费一次。
    #[tokio::test]
    async fn telegram_bind_code_requires_a_bot_and_is_single_use() {
        let (app, state, cookie, alice_id) = setup().await;

        let (status, body) = post(
            &app,
            Some(&cookie),
            "/api/v1/me/telegram/bind-code",
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");

        for (key, value) in [
            (
                crate::routes::settings::USER_BOT_TOKEN_KEY,
                "123456:USER-BOT",
            ),
            (
                crate::routes::settings::USER_BOT_USERNAME_KEY,
                "PierWaveUserBot",
            ),
            (crate::routes::settings::USER_BOT_ENABLED_KEY, "1"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        let (status, body) = post(
            &app,
            Some(&cookie),
            "/api/v1/me/telegram/bind-code",
            json!({"locale": "en"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let code = body["code"].as_str().unwrap().to_string();
        assert_eq!(code.len(), 32, "{body}");
        let deep_link = body["deep_link"].as_str().unwrap();
        assert_eq!(
            deep_link,
            format!("https://t.me/PierWaveUserBot?start={code}")
        );
        let expires_at = body["expires_at"].as_i64().unwrap();
        assert!(
            (expires_at - repo::now() - 600).abs() <= 5,
            "绑定码必须是 10 分钟：{body}"
        );

        let consumed = repo::user_telegram::consume_bind_code(&state.db.pool, &code, repo::now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(consumed.user_id, alice_id);
        assert_eq!(consumed.locale.as_deref(), Some("en"));
        assert!(
            repo::user_telegram::consume_bind_code(&state.db.pool, &code, repo::now())
                .await
                .unwrap()
                .is_none(),
            "绑定码只能消费一次"
        );

        let (status, _) = post(
            &app,
            Some(&cookie),
            "/api/v1/me/telegram/bind-code",
            json!({"locale": "fr"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "不支持的语言必须 400");
    }

    /// 偏好只改自己的；kind / enabled 都要严格校验。
    #[tokio::test]
    async fn telegram_prefs_are_scoped_and_validated() {
        let (app, state, alice_cookie, _alice_id) = setup().await;
        let (_bob_id, bob_cookie) = make_user(&state, "bob", "user").await;

        let (status, body) = request_with(
            &app,
            Some(&alice_cookie),
            Method::PATCH,
            "/api/v1/me/telegram/prefs",
            Some(json!({"kind": "leak", "enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["prefs"]["leak"], true);

        let (_, body) = get(&app, Some(&alice_cookie), "/api/v1/me/telegram").await;
        assert_eq!(body["prefs"]["leak"], true);
        let (_, body) = get(&app, Some(&bob_cookie), "/api/v1/me/telegram").await;
        assert_eq!(body["prefs"]["leak"], false, "别人的偏好不能被改");

        for payload in [
            json!({"kind": "nope", "enabled": true}),
            json!({"kind": "renewal", "enabled": "yes"}),
            json!({"enabled": true}),
        ] {
            let (status, body) = request_with(
                &app,
                Some(&alice_cookie),
                Method::PATCH,
                "/api/v1/me/telegram/prefs",
                Some(payload.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{payload}: {body}");
        }
    }

    /// 泄露预警：绑定用户按天入队一次；偏好关闭时由 outbox 跳过发送。
    #[tokio::test]
    async fn subscription_alert_enqueues_one_daily_leak_row_and_respects_prefs() {
        let (app, state, alice_cookie, alice_id) = setup().await;
        let (bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        for (user_id, chat) in [(&alice_id, "chat-alice"), (&bob_id, "chat-bob")] {
            repo::user_telegram::bind(&state.db.pool, user_id, chat, None, "zh-CN", repo::now())
                .await
                .unwrap();
        }
        // 只开启 alice 的 leak 偏好。
        repo::user_telegram::set_pref(&state.db.pool, &alice_id, "leak", true)
            .await
            .unwrap();

        let now = repo::now();
        for (index, ip) in ["203.0.113.1", "203.0.113.2", "203.0.113.3"]
            .iter()
            .enumerate()
        {
            record_fetch(
                &state,
                &alice_id,
                now - 300 + index as i64 * 10,
                Some(ip),
                Some(BROWSER_UA),
            )
            .await;
            record_fetch(
                &state,
                &bob_id,
                now - 300 + index as i64 * 10,
                Some(ip),
                Some(BROWSER_UA),
            )
            .await;
        }

        let (status, body) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["level"], "warning");
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice_id, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "开启后应入队一条");
        assert_eq!(rows[0].kind, "leak");
        assert!(!rows[0].payload_json.contains("203.0.113.1"));

        // 同一天再次访问（该接口是 GET，可能被前端多次轮询）不能重复入队。
        let (status, _) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice_id, 10)
                .await
                .unwrap()
                .len(),
            1,
            "同一自然日只能提醒一次"
        );

        // bob 未开启（默认关闭）：事件仍入队去重，但偏好关闭，outbox 发送时会跳过。
        let (status, body) = get(
            &app,
            Some(&bob_cookie),
            "/api/v1/me/security/subscription-alert",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["level"], "warning");
        let bob_rows = repo::user_telegram::list_outbox(&state.db.pool, &bob_id, 10)
            .await
            .unwrap();
        assert_eq!(bob_rows.len(), 1);
        assert_eq!(bob_rows[0].kind, "leak");
        assert!(
            !repo::user_telegram::pref_enabled(&state.db.pool, &bob_id, "leak", false)
                .await
                .unwrap(),
            "bob 的 leak 偏好默认关闭"
        );
    }

    /// `/me/summary` 的 `nodes` 是响应里最大的重复数组；分页参数是纯增量：
    /// 不传时旧客户端仍拿到完整数组与全部字段，传了才按页返回。
    #[tokio::test]
    async fn summary_nodes_pagination_is_additive_and_legacy_safe() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());

        let (alice_id, alice_cookie) = make_user(&state, "alice", "user").await;
        let (server_id, _) = make_server_node(&state, "hk-a", "node-0").await;
        for index in 1..5 {
            make_custom_node(
                &state,
                &server_id,
                &format!("node-{index}"),
                "vless",
                443 + index as i64,
                json!({"settings": {"clients": [], "decryption": "none"}}),
            )
            .await;
        }
        give_package(&state, &alice_id, "Alice 卡", None, None, None).await;

        // 旧客户端：不传分页参数 → 完整数组，形状与字段不变。
        let (status, full) = get(&app, Some(&alice_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{full}");
        let full_nodes = full["nodes"].as_array().unwrap();
        assert_eq!(full_nodes.len(), 5, "{full}");
        assert_eq!(full["nodes_total"], 5, "{full}");
        assert_eq!(full["nodes_offset"], 0, "{full}");
        assert_eq!(full["nodes_limit"], 0, "0 = 未分页：{full}");
        assert_eq!(full["nodes_has_more"], false, "{full}");
        assert!(full["nodes_next_offset"].is_null(), "{full}");
        for key in [
            "id",
            "name",
            "tag",
            "protocol",
            "server_name",
            "address",
            "port",
        ] {
            assert!(
                full_nodes[0].get(key).is_some(),
                "分页不能精简既有字段，缺 {key}：{full}"
            );
        }
        let full_ids: Vec<&str> = full_nodes
            .iter()
            .map(|node| node["id"].as_str().unwrap())
            .collect();

        // 第一页：2 个节点，has_more + next_offset 指向下一页。
        let (status, page) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/summary?nodes_limit=2",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{page}");
        let page_nodes = page["nodes"].as_array().unwrap();
        assert_eq!(page_nodes.len(), 2, "{page}");
        assert_eq!(page["nodes_total"], 5, "{page}");
        assert_eq!(page["nodes_limit"], 2, "{page}");
        assert_eq!(page["nodes_offset"], 0, "{page}");
        assert_eq!(page["nodes_has_more"], true, "{page}");
        assert_eq!(page["nodes_next_offset"], 2, "{page}");

        // 第二页：offset 与上一页的 next_offset 对齐，拼起来正好是完整数组。
        let (status, page2) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/summary?nodes_limit=2&nodes_offset=2",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{page2}");
        let page2_nodes = page2["nodes"].as_array().unwrap();
        assert_eq!(page2_nodes.len(), 2, "{page2}");
        assert_eq!(page2["nodes_offset"], 2, "{page2}");
        assert_eq!(page2["nodes_has_more"], true, "{page2}");
        assert_eq!(page2["nodes_next_offset"], 4, "{page2}");

        // 最后一页：只返回剩余 1 个；超出范围返回空数组而不是 404。
        let (status, last) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/summary?nodes_limit=2&nodes_offset=4",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{last}");
        assert_eq!(last["nodes"].as_array().unwrap().len(), 1, "{last}");
        assert_eq!(last["nodes_has_more"], false, "{last}");
        assert!(last["nodes_next_offset"].is_null(), "{last}");

        let mut paged_ids: Vec<&str> = page_nodes
            .iter()
            .chain(page2_nodes.iter())
            .chain(last["nodes"].as_array().unwrap().iter())
            .map(|node| node["id"].as_str().unwrap())
            .collect();
        paged_ids.sort_unstable();
        let mut expected_ids = full_ids.clone();
        expected_ids.sort_unstable();
        assert_eq!(paged_ids, expected_ids, "分页不能重复或漏节点");

        let (status, beyond) = get(
            &app,
            Some(&alice_cookie),
            "/api/v1/me/summary?nodes_limit=2&nodes_offset=99",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{beyond}");
        assert!(beyond["nodes"].as_array().unwrap().is_empty(), "{beyond}");
        assert_eq!(beyond["nodes_total"], 5, "{beyond}");
        assert_eq!(beyond["nodes_has_more"], false, "{beyond}");

        // 没有节点 / 没有套餐：total 0、空数组、不会因为分页报错。
        let (_bob_id, bob_cookie) = make_user(&state, "bob", "user").await;
        let (status, empty) =
            get(&app, Some(&bob_cookie), "/api/v1/me/summary?nodes_limit=2").await;
        assert_eq!(status, StatusCode::OK, "{empty}");
        assert!(empty["nodes"].as_array().unwrap().is_empty(), "{empty}");
        assert_eq!(empty["nodes_total"], 0, "{empty}");
        assert_eq!(empty["nodes_has_more"], false, "{empty}");
        assert!(empty["nodes_next_offset"].is_null(), "{empty}");
    }

    /// 非法分页参数必须是可翻译的 400，而不是 Axum 框架的纯文本解析错误。
    #[tokio::test]
    async fn summary_nodes_pagination_rejects_invalid_parameters() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        let (_alice_id, cookie) = make_user(&state, "alice", "user").await;

        for (uri, code) in [
            (
                "/api/v1/me/summary?nodes_limit=0",
                "me.summary_nodes_limit_invalid",
            ),
            (
                "/api/v1/me/summary?nodes_limit=501",
                "me.summary_nodes_limit_invalid",
            ),
            (
                "/api/v1/me/summary?nodes_limit=abc",
                "me.summary_nodes_limit_invalid",
            ),
            (
                "/api/v1/me/summary?nodes_limit=2&nodes_offset=-1",
                "me.summary_nodes_offset_invalid",
            ),
            (
                "/api/v1/me/summary?nodes_offset=2",
                "me.summary_nodes_pagination_invalid",
            ),
        ] {
            let (status, body) = get(&app, Some(&cookie), uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], code, "{uri}: {body}");
        }
    }

    /// `/me/summary` 节点分页的体积基准：1200 个节点时，完整响应（旧契约）
    /// 与 `nodes_limit` 分页后的响应字节数。
    ///
    /// 默认 `#[ignore]`，手动复跑：
    ///
    /// ```text
    /// cargo test --release -p pierwave-master summary_nodes_payload_bench \
    ///   -- --ignored --nocapture
    /// ```
    #[ignore = "manual /me/summary payload benchmark"]
    #[tokio::test]
    async fn summary_nodes_payload_bench() {
        const FULL_NODES: i64 = 1200;
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        let (user_id, cookie) = make_user(&state, "alice", "user").await;
        let (server_id, _) = make_server_node(&state, "hk-a", "node-0000").await;
        give_package(&state, &user_id, "Alice 卡", None, None, None).await;

        sqlx::query(
            "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
             INSERT INTO nodes
                (id, server_id, tag, name, protocol, transport, security, port,
                 config_json, enabled, created_at, tags)
             SELECT printf('node-%05d', i), ?, printf('tag-%05d', i),
                    printf('香港-节点-%05d', i), 'vless', 'tcp', 'none', 443,
                    '{\"settings\":{\"clients\":[],\"decryption\":\"none\"}}',
                    1, 1700000000, '[]'
               FROM seq",
        )
        .bind(FULL_NODES - 1)
        .bind(&server_id)
        .execute(&state.db.pool)
        .await
        .unwrap();

        let (status, full) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK);
        let full_nodes = full["nodes"].as_array().unwrap().len();
        assert_eq!(full_nodes, FULL_NODES as usize, "基准前提：全部节点可见");
        let full_bytes = serde_json::to_vec(&full).unwrap().len();

        let (status, page) = get(&app, Some(&cookie), "/api/v1/me/summary?nodes_limit=100").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(page["nodes"].as_array().unwrap().len(), 100);
        assert_eq!(page["nodes_total"], FULL_NODES);
        let page_bytes = serde_json::to_vec(&page).unwrap().len();

        let (status, small) = get(&app, Some(&cookie), "/api/v1/me/summary?nodes_limit=50").await;
        assert_eq!(status, StatusCode::OK);
        let small_bytes = serde_json::to_vec(&small).unwrap().len();

        println!(
            "[me-summary][nodes] full={full_nodes} full_bytes={full_bytes} ({:.1} KiB) \
             page100_bytes={page_bytes} ({:.1} KiB, {:.1}%) \
             page50_bytes={small_bytes} ({:.1} KiB, {:.1}%)",
            full_bytes as f64 / 1024.0,
            page_bytes as f64 / 1024.0,
            page_bytes as f64 * 100.0 / full_bytes as f64,
            small_bytes as f64 / 1024.0,
            small_bytes as f64 * 100.0 / full_bytes as f64,
        );
        assert!(
            page_bytes * 4 < full_bytes,
            "单页 100 个节点必须显著小于完整响应：full={full_bytes} page={page_bytes}"
        );
    }

    /// 账户总闸未满时，历史已用（旧卡过期/用尽）仍占用总闸：remaining 必须
    /// 扣掉这部分，不能再显示整张总闸；用户列表与订阅流量头同口径。
    #[tokio::test]
    async fn summary_remaining_respects_unfilled_account_gate_history() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "gate-partial", "user").await;
        let now = repo::now();
        set_account_quota(&state, &user_id, 5_000).await;

        // 旧卡用尽（1000/1000），账户累计 1000；新卡 100000/0 生效。
        let old = give_package(
            &state,
            &user_id,
            "旧卡",
            Some(1_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        user_packages::set_used_bytes(&state.db.pool, &old.id, 1_000)
            .await
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user_id, 1_000)
            .await
            .unwrap();
        give_package(
            &state,
            &user_id,
            "新卡",
            Some(100_000),
            Some(now + 30 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;

        let app = crate::app::router(state.clone());
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "active", "{body}");
        assert_eq!(body["usage"]["used_bytes"], 1_000, "{body}");
        assert_eq!(body["usage"]["quota_bytes"], 5_000, "{body}");
        assert_eq!(
            body["usage"]["remaining_bytes"], 4_000,
            "总闸 5000 - 历史已用 1000 = 4000，不能显示 5000：{body}"
        );
        assert_eq!(body["package"]["traffic_limit"], 5_000, "{body}");

        // 用户列表的套餐列同口径：已用包含历史占用，额度受总闸约束。
        let view = repo::users::view_by_id(&state.db.pool, &user_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(view.package_used_bytes, 1_000);
        assert_eq!(view.package_quota_bytes, Some(5_000));

        // 订阅流量头：download=used、total=limit，客户端剩余同样是 4000。
        let code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, headers, sub_body) = sub_get(&app, &code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{sub_body}");
        let userinfo = headers
            .get("subscription-userinfo")
            .and_then(|value| value.to_str().ok())
            .expect("必须有流量头");
        assert!(userinfo.contains("download=1000"), "{userinfo}");
        assert!(userinfo.contains("total=5000"), "{userinfo}");
        assert!(!userinfo.contains("total=100000"), "{userinfo}");
    }

    /// 永久实例：账号到期为 None（userinfo 无 expire=，days_left 为 null）；
    /// 续费提醒字段 next_expires_at 取 active 实例最早非空到期，永久/无 active 为 null。
    #[tokio::test]
    async fn summary_permanent_instances_and_next_expires_at() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node) = make_server_node(&state, "hk", "n1").await;
        let now = repo::now();
        let app = crate::app::router(state.clone());

        // 用户 1：永久卡先建、有限卡后建（primary 是有限卡），但账号永不过期。
        let (perm_id, perm_cookie) = make_user(&state, "perm-user", "user").await;
        give_package(
            &state,
            &perm_id,
            "永久卡",
            Some(1_000),
            None,
            Some(vec![node.clone()]),
        )
        .await;
        give_package(
            &state,
            &perm_id,
            "有限卡",
            Some(1_000),
            Some(now + 15 * 86_400),
            Some(vec![node.clone()]),
        )
        .await;
        let (status, body) = get(&app, Some(&perm_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["status"], "active", "{body}");
        assert!(
            body["usage"]["days_left"].is_null(),
            "任一 active 永久实例存在时 days_left 必须为 null：{body}"
        );
        assert!(
            body["usage"]["next_expires_at"].is_null(),
            "永久实例存在时 next_expires_at 必须为 null：{body}"
        );
        assert!(
            body["package"]["expires_at"].is_null(),
            "永久实例存在时 package.expires_at 也必须表达账号永不过期：{body}"
        );
        let code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, headers, sub_body) = sub_get(&app, &code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{sub_body}");
        let userinfo = headers
            .get("subscription-userinfo")
            .and_then(|value| value.to_str().ok())
            .expect("必须有流量头");
        assert!(
            !userinfo.contains("expire="),
            "永久实例存在时 userinfo 不得带 expire=：{userinfo}"
        );

        // 用户 2：两张有限生效卡，next_expires_at 取最早到期；days_left 保留
        // 主套餐（最新创建）语义；userinfo expire 取最晚到期。
        let (finite_id, finite_cookie) = make_user(&state, "finite-user", "user").await;
        let early = now + 10 * 86_400;
        let late = now + 30 * 86_400;
        give_package(
            &state,
            &finite_id,
            "早卡",
            Some(1_000),
            Some(early),
            Some(vec![node.clone()]),
        )
        .await;
        give_package(
            &state,
            &finite_id,
            "晚卡",
            Some(1_000),
            Some(late),
            Some(vec![node.clone()]),
        )
        .await;
        let (status, body) = get(&app, Some(&finite_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["usage"]["next_expires_at"], early, "{body}");
        assert_eq!(body["usage"]["days_left"], 30, "{body}");
        assert_eq!(body["usage"]["status"], "active", "{body}");
        let code = body["user"]["short_code"].as_str().unwrap().to_string();
        let (status, headers, sub_body) = sub_get(&app, &code, Some("uri")).await;
        assert_eq!(status, StatusCode::OK, "{sub_body}");
        let userinfo = headers
            .get("subscription-userinfo")
            .and_then(|value| value.to_str().ok())
            .expect("必须有流量头");
        assert!(userinfo.contains(&format!("expire={late}")), "{userinfo}");

        // 用户 3：只有过期卡（无 active）：next_expires_at 为 null，days_left 0。
        let (expired_id, expired_cookie) = make_user(&state, "expired-user", "user").await;
        give_package(
            &state,
            &expired_id,
            "过期卡",
            Some(1_000),
            Some(now - 60),
            Some(vec![node.clone()]),
        )
        .await;
        let (status, body) = get(&app, Some(&expired_cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["usage"]["next_expires_at"].is_null(), "{body}");
        assert_eq!(body["usage"]["days_left"], 0, "{body}");
    }

    /// `/me/summary.traffic` 与 `/me/traffic` 合并 Xray、转发、链入口三张日表
    /// 的 weighted，并只算当前用户。
    #[tokio::test]
    async fn me_traffic_includes_forward_and_chain_weighted() {
        let (app, state, cookie, alice_id) = setup().await;
        let now = repo::now();
        let day = time::business_date(now);
        repo::traffic::accumulate_daily(&state.db.pool, &day, "s", &alice_id, 10, 20, 100)
            .await
            .unwrap();
        repo::forward_traffic::accumulate_daily(&state.db.pool, &day, "fwd-a", &alice_id, 30, 200)
            .await
            .unwrap();
        repo::chain_traffic::accumulate_daily(&state.db.pool, &day, "chain-a", &alice_id, 40, 300)
            .await
            .unwrap();
        // 别人的转发流量不能算进 alice。
        repo::forward_traffic::accumulate_daily(
            &state.db.pool,
            &day,
            "fwd-b",
            "someone-else",
            50,
            500,
        )
        .await
        .unwrap();

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["traffic"]["today_bytes"], 600, "{body}");
        assert_eq!(body["traffic"]["month_bytes"], 600, "{body}");

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/traffic?days=3").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let days = body["days"].as_array().unwrap();
        let today = days
            .iter()
            .find(|day| day["date"] == time::business_date(now))
            .unwrap();
        assert_eq!(today["weighted"], 600, "趋势 weighted 含三类：{body}");
        assert_eq!(today["uplink"], 10, "Xray 原始上行保持不变：{body}");
        assert_eq!(today["downlink"], 20, "Xray 原始下行保持不变：{body}");
    }

    async fn backdate_config_timestamps(pool: &sqlx::SqlitePool) {
        for sql in [
            "UPDATE config_revision SET updated_at = 1",
            "UPDATE nodes SET updated_at = 1",
            "UPDATE servers SET updated_at = 1",
            "UPDATE packages SET updated_at = 1",
            "UPDATE rule_templates SET updated_at = 1",
            "UPDATE subscription_templates SET updated_at = 1",
            "UPDATE user_packages SET updated_at = 1",
            "UPDATE users SET config_updated_at = 1, short_code_updated_at = 1",
        ] {
            sqlx::query(sql).execute(pool).await.unwrap();
        }
    }

    /// `/me/summary` 返回 nodes[].updated_at 与 subscription.content_updated_at，
    /// 并随节点 / 套餐 / 规则模板 / 订阅模板 / 凭据配置变化而推进。
    #[tokio::test]
    async fn summary_content_updated_at_tracks_config_changes() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (_, node_id) = make_server_node(&state, "hk", "n1").await;
        let (user_id, cookie) = make_user(&state, "cfg-user", "user").await;
        let now = repo::now();
        let package = give_package(
            &state,
            &user_id,
            "配置卡",
            Some(10_000),
            Some(now + 30 * 86_400),
            Some(vec![node_id.clone()]),
        )
        .await;
        let app = crate::app::router(state.clone());

        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let initial = body["subscription"]["content_updated_at"]
            .as_i64()
            .expect("必须返回 content_updated_at");
        assert!(initial > 0, "{body}");
        assert!(
            body["subscription"]["updated_at"].is_number(),
            "旧字段 updated_at 保持存在：{body}"
        );
        let node_updated = body["nodes"][0]["updated_at"]
            .as_i64()
            .expect("nodes[].updated_at 必须存在");
        assert!(node_updated > 0, "{body}");

        let assert_bumped = |label: &str, body: &Value| {
            let ts = body["subscription"]["content_updated_at"]
                .as_i64()
                .unwrap_or(0);
            assert!(ts > 1, "{label} 后 content_updated_at 必须推进：{body}");
            assert!(
                body["nodes"][0]["updated_at"].as_i64().unwrap_or(0) > 1,
                "{label} 后 nodes[].updated_at 必须推进：{body}"
            );
        };

        // 节点配置变化。
        backdate_config_timestamps(&state.db.pool).await;
        repo::nodes::update(
            &state.db.pool,
            &node_id,
            repo::nodes::UpdateNode {
                name: Some("改名节点".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["nodes"][0]["name"], "改名节点", "{body}");
        assert_bumped("改节点", &body);

        // 套餐模板变化。
        backdate_config_timestamps(&state.db.pool).await;
        repo::packages::update(
            &state.db.pool,
            &package.package_id,
            repo::packages::UpdatePackage {
                quota_bytes: pierwave_domain::models::Patch::Value(20_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_bumped("改套餐", &body);

        // 规则模板变化。
        let default_template = repo::rule_templates::find_default(&state.db.pool)
            .await
            .unwrap()
            .expect("迁移内置默认规则模板");
        backdate_config_timestamps(&state.db.pool).await;
        repo::rule_templates::update(
            &state.db.pool,
            &default_template.id,
            repo::rule_templates::UpdateRuleTemplate {
                description: Some("规则模板更新".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_bumped("改规则模板", &body);

        // 订阅模板变化。
        let template = repo::subscription_templates::create(
            &state.db.pool,
            repo::subscription_templates::NewSubscriptionTemplate {
                name: "订阅模板".into(),
                groups: Vec::new(),
            },
        )
        .await
        .unwrap();
        backdate_config_timestamps(&state.db.pool).await;
        repo::subscription_templates::update(
            &state.db.pool,
            &template.id,
            repo::subscription_templates::UpdateSubscriptionTemplate {
                name: Some("订阅模板2".into()),
                groups: None,
            },
        )
        .await
        .unwrap();
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_bumped("改订阅模板", &body);

        // 凭据轮换（重置订阅短码）。
        backdate_config_timestamps(&state.db.pool).await;
        assert!(matches!(
            repo::users::reset_short_code(&state.db.pool, &user_id)
                .await
                .unwrap(),
            repo::users::ResetShortCodeOutcome::Reset { .. }
        ));
        let (status, body) = get(&app, Some(&cookie), "/api/v1/me/summary").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_bumped("轮换凭据", &body);
        assert!(body["subscription"]["updated_at"].as_i64().unwrap() > 1);
    }
}
