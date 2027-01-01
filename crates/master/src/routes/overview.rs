//! 概览聚合：`GET /api/v1/overview?days=7&server_ids=a,b`（管理员）。
//!
//! 一个请求替代概览页原来并行的 4 个请求（KPI / 趋势 / 节点 / 链路），
//! 避免每块卡片各自 loading。SQL 全在 `pierwave_domain::repo::overview`；
//! 这里只做查询参数解析与把仓储结果序列化成 JSON。
//!
//! 与旧接口的差异：`days` 非法（非整数或不在 1..=90）一律 400，错误码沿用
//! `query.*` 风格，而不是像 `/stats/traffic` 那样夹到边界。
//!
//! `server_ids` 同时接受**逗号分隔**（`?server_ids=a,b,c`）与**重复参数**
//!（`?server_ids=a&server_ids=b`）：两种写法合并后去重、排序。语义见
//! `docs/OVERVIEW-SERVER-FILTER.md`：服务器/流量相关字段只统计选中服务器，
//! `global` 与 `chains` 是全局口径；空数组 = 筛选后没有任何服务器（空结果），
//! 未知 id 忽略并进 `warnings.unknown_ids`，非法 UUID → 400。

use std::collections::{HashMap, HashSet};

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use pierwave_domain::repo;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const DEFAULT_DAYS: i64 = 7;
const MAX_DAYS: i64 = 90;
/// `server_ids` 一次最多多少个：URL 长度与 SQLite 绑定变量数都不该被一个
/// 查询参数打穿；超过直接 400，而不是让 SQL 在运行时失败。
const MAX_FILTER_SERVERS: usize = 500;
/// GET 查询串一次最多多少个 `server_ids`：必须与 Web 的
/// `SERVER_IDS_GET_LIMIT`（128）一致。超过这个数量 Web 会改走 POST JSON，
/// 不再把几千字节塞进请求行依赖反代放大；脚本/旧客户端仍用 GET 时直接返回
/// 明确的双语 400，提示改用 POST，而不是等反代 414 或静默截断。
pub(crate) const MAX_GET_FILTER_SERVERS: usize = 128;

/// 服务器态势的窗口上限：采样只保留 7 天，再大也查不到数据。
const HEALTH_MAX_HOURS: i64 = 168;
const HEALTH_DEFAULT_HOURS: i64 = 24;
/// 桶宽：最小 5 分钟（采样粒度），最大 1 天，必须是 5 分钟的整数倍。
const HEALTH_MIN_BUCKET: i64 = 300;
const HEALTH_MAX_BUCKET: i64 = 86_400;
const HEALTH_BUCKET_STEP: i64 = 300;
const HEALTH_DEFAULT_BUCKET: i64 = 3600;
/// 「异常服务器」阈值：24h 可用率低于 90%，或 24h 内最坏磁盘占用达到 90%。
const ABNORMAL_ONLINE_RATIO: f64 = 0.9;
const ABNORMAL_DISK_RATIO: f64 = 0.9;

/// 取某个查询参数的**最后一个**值：与旧行为一致（重复时后写的赢）。
pub(crate) fn last_query_value<'a>(params: &'a [(String, String)], name: &str) -> Option<&'a str> {
    params
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

/// 收集某个查询参数的**全部**值（重复参数按出现顺序），保持原顺序。
pub(crate) fn query_values<'a>(params: &'a [(String, String)], name: &str) -> Vec<&'a str> {
    params
        .iter()
        .filter(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
        .collect()
}

/// 请求里的 `server_ids` 解析结果。
pub(crate) enum RequestedServers {
    /// 没传参数：全站口径。
    All,
    /// 传了参数：已规范化（小写连字符）、去重、升序；**可能为空**
    /// （`?server_ids=` 或只有逗号/空白）。
    Ids(Vec<String>),
}

/// 一次请求的筛选作用域。
pub(crate) struct ResolvedScope {
    /// `None` = 不筛选；`Some` = 只统计这些服务器（可能为空 = 筛选到空集）。
    pub(crate) filter: Option<repo::overview::ServerFilter>,
    /// 请求里格式合法、但库里不存在的服务器 id（已忽略）。
    pub(crate) unknown_ids: Vec<String>,
}

impl ResolvedScope {
    /// 「服务器态势 / 链路时延」缓存 key：`(命中的 id, 未知的 id)`。
    ///
    /// 两组都保留而不是合并：同一个 id 从「未知」变成「存在」时合并集合完全
    /// 相同，会拿到旧响应（`warnings.unknown_ids` 还挂着它、`scope` 里没有）。
    pub(crate) fn cache_key(&self) -> Option<(Vec<String>, Vec<String>)> {
        self.filter
            .as_ref()
            .map(|filter| (filter.ids().to_vec(), self.unknown_ids.clone()))
    }
}

/// 响应里的 `scope`：说明本次数字覆盖了哪些服务器。
#[derive(Debug, Serialize)]
struct Scope {
    /// 实际生效（命中库）的服务器 id；未筛选时是空数组。
    server_ids: Vec<String>,
    /// 命中库的台数；未筛选（`filtered = false`）时是 0。
    servers_matched: i64,
    /// 请求是否带了 `server_ids`；空数组也算 `true`（筛选后没有数据）。
    filtered: bool,
    /// 固定 true：响应里的 `global` 与 `chains` 是全局口径，不随筛选变化。
    global: bool,
}

/// 响应里的 `warnings`。
#[derive(Debug, Serialize)]
struct Warnings {
    /// 请求里合法但库里不存在的 id；这些 id 被忽略，不参与筛选。
    unknown_ids: Vec<String>,
}

/// 最终响应：概览字段原样展开，再追加 `scope` / `warnings`（其余形状不变）。
#[derive(Debug, Serialize)]
struct OverviewResponse {
    #[serde(flatten)]
    snapshot: repo::overview::OverviewSnapshot,
    scope: Scope,
    warnings: Warnings,
}

pub async fn overview(
    State(state): State<AppState>,
    user: CurrentUser,
    method: axum::http::Method,
    Query(params): Query<Vec<(String, String)>>,
    body: axum::body::Bytes,
) -> AppResult<(HeaderMap, Json<Value>)> {
    user.require_admin()?;
    let body = parse_server_ids_body(&body)?;
    let days = parse_days(last_query_value(&params, "days"))?;
    let requested =
        parse_server_ids_request(&params, body.as_ref(), method == axum::http::Method::GET)?;
    let filtered = matches!(requested, RequestedServers::Ids(_));
    let pool = &state.db.pool;
    let scope = resolve_scope(pool, requested).await?;
    let now = repo::now();

    // 流量派生的部分走 12 秒短缓存：key 是 `(days, server_ids)`，计费入账
    // 不主动失效，因此生产里持续上报也不会让缓存永远 miss。代价是最多 12 秒
    // 陈旧，计费/账单仍直接读原始账本。
    //
    // 服务器筛选必须进 key：否则「先看全量、再筛一台」会在 TTL 内拿到全站数字。
    let cache_ids = scope.filter.as_ref().map(|filter| filter.ids().to_vec());
    let (traffic, cache_hit) = match state.overview_traffic.get(days, cache_ids.as_deref()) {
        Some(traffic) => (traffic, true),
        None => {
            let traffic =
                repo::overview::traffic_snapshot_filtered(pool, now, days, scope.filter.as_ref())
                    .await?;
            state
                .overview_traffic
                .put(days, cache_ids.as_deref(), traffic.clone());
            (traffic, false)
        }
    };
    let mut snapshot =
        repo::overview::compose_filtered(pool, now, days, traffic, scope.filter.as_ref()).await?;

    // 链路卡片的 blocked / degraded 必须与链列表状态列、chain-health 的
    // `status.kind` 完全一致：直接复用同一份（30s 缓存的）chain-health 结果，
    // 不再在 repo 里另算一套只含成员健康、漏掉数据质量降级的口径。
    // 取不到时保留原来的成员健康口径，避免因单次聚合异常让概览整体 500。
    match super::chain_health::default_status_map(&state).await {
        Ok(status_map) => {
            let mut blocked = 0_i64;
            let mut degraded = 0_i64;
            for status in status_map.values() {
                match status.get("kind").and_then(Value::as_str) {
                    Some("blocked") => blocked += 1,
                    Some("degraded") => degraded += 1,
                    _ => {}
                }
            }
            snapshot.chains.blocked = blocked;
            snapshot.chains.degraded = degraded;
        }
        Err(error) => {
            tracing::warn!(%error, "读取 chain-health 失败，概览链路计数回退到成员健康口径");
        }
    }

    let body = OverviewResponse {
        snapshot,
        scope: Scope {
            server_ids: cache_ids.unwrap_or_default(),
            servers_matched: scope
                .filter
                .as_ref()
                .map_or(0, |filter| filter.len() as i64),
            filtered,
            global: true,
        },
        warnings: Warnings {
            unknown_ids: scope.unknown_ids,
        },
    };
    let body = serde_json::to_value(body).map_err(|error| AppError::Internal(error.into()))?;

    let mut headers = HeaderMap::new();
    // 响应是管理员专属且 /api/ 已带 no-store；`Vary: Cookie` 是给共享缓存
    // 的防御性提示，避免将来去掉 no-store 后把某个管理员的响应发给别人。
    headers.insert(header::VARY, HeaderValue::from_static("Cookie"));
    headers.insert(
        HeaderName::from_static("x-overview-cache"),
        HeaderValue::from_static(if cache_hit { "hit" } else { "miss" }),
    );
    Ok((headers, Json(body)))
}

fn parse_days(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_DAYS);
    };
    let days = raw.trim().parse::<i64>().map_err(|_| days_invalid())?;
    if !(1..=MAX_DAYS).contains(&days) {
        return Err(days_invalid());
    }
    Ok(days)
}

fn days_invalid() -> AppError {
    AppError::coded(
        "query.days_invalid",
        Some(json!({ "min": 1, "max": MAX_DAYS })),
        format!("days 必须是 1-{MAX_DAYS} 的整数"),
    )
}

/// `POST` 请求体里的 `server_ids`：与 GET 的 `server_ids` 同语义，只是不再受
/// URL 长度限制。`Option<Vec<String>>` 区分「没传这个字段」（None = 不筛选）
/// 与「显式空数组」（Some(vec![]) = 筛选到空集）。
#[derive(Debug, Default, Deserialize)]
pub(crate) struct ServerIdsPayload {
    #[serde(default)]
    pub server_ids: Option<Vec<String>>,
    /// 紧凑 base64url 形式（16 字节 UUID 拼接）；可与 `server_ids` 同时给，
    /// 两边合并后去重。空串 = 显式空筛选。
    #[serde(default)]
    pub server_ids_b64u: Option<String>,
}

/// 解析可选的 POST JSON body。
///
/// **不能直接用 `Option<Json<T>>`**：浏览器端的统一 `request()` 会给 GET 也带上
/// `Content-Type: application/json`，而 axum 的 `Option<Json>` 在「有 JSON
/// content-type + 空 body」时会尝试解析并 400——那会让所有带 Content-Type 的
/// GET 请求失败。这里先按字节判空，空 body 一律 `None`；非空才解析 JSON。
pub(crate) fn parse_server_ids_body(raw: &[u8]) -> AppResult<Option<ServerIdsPayload>> {
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    serde_json::from_slice::<ServerIdsPayload>(raw)
        .map(Some)
        .map_err(|_| {
            AppError::coded(
                "request.invalid_json",
                None,
                "请求体不是合法的 JSON / Request body is not valid JSON",
            )
        })
}

/// 解析一次请求里所有来源的服务器筛选：legacy `server_ids`、紧凑
/// `server_ids_b64u` 与 POST JSON body。三者合并、去重、排序。
///
/// * `values` 为空数组 / `b64_values` 为空 / body 两个字段都不存在 → 未筛选；
/// * 任一处显式给了参数但内容为空 → `Ids([])`（空结果），不是回落全站；
/// * 紧凑编码 = 连续 16 字节 UUID 的 base64url（无 padding）拼接；
/// * GET（legacy 或 compact）上限 128（与 Web 的 `SERVER_IDS_GET_LIMIT` 一致），
///   超过返回 400 `query.server_ids_too_many_get` 并提示 POST；
/// * `POST` + JSON body `{"server_ids":[...]}` 上限 500，无请求行长度限制。
pub(crate) fn parse_server_ids_sources(
    values: &[&str],
    b64_values: &[&str],
    body_ids: Option<&[String]>,
    body_b64: Option<&str>,
    is_get: bool,
) -> AppResult<RequestedServers> {
    let present =
        !values.is_empty() || !b64_values.is_empty() || body_ids.is_some() || body_b64.is_some();
    if !present {
        // 参数完全没出现：全站口径。
        return Ok(RequestedServers::All);
    }
    let mut ids = Vec::new();
    for raw in values {
        for part in raw.split(',') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let parsed = Uuid::parse_str(part).map_err(|_| server_ids_invalid(part))?;
            // 库里 id 由 `Uuid::new_v4().to_string()` 生成（小写连字符）；同一 id
            // 的其它写法必须归一，否则缓存 key 会分叉、`IN (...)` 也匹配不上。
            ids.push(parsed.hyphenated().to_string());
        }
    }
    if let Some(body_ids) = body_ids {
        for raw in body_ids {
            for part in raw.split(',') {
                let part = part.trim();
                if part.is_empty() {
                    continue;
                }
                let parsed = Uuid::parse_str(part).map_err(|_| server_ids_invalid(part))?;
                ids.push(parsed.hyphenated().to_string());
            }
        }
    }
    for raw in b64_values {
        push_b64_server_ids(&mut ids, raw)?;
    }
    if let Some(raw) = body_b64 {
        push_b64_server_ids(&mut ids, raw)?;
    }
    // 上限按**去重后**的 id 数判断：同一个 id 写 501 次只是一个筛选条件，
    // URL/sqlite 绑定变量并没有被打穿，不该 400。
    ids.sort_unstable();
    ids.dedup();
    // GET 上限比 POST 更严（128 vs 500），并且按**解码、去重后**的数量判断：
    // 501 个重复的同一个 id 仍然只有一个筛选条件，不因原文长度被拒绝。
    if is_get && ids.len() > MAX_GET_FILTER_SERVERS {
        return Err(server_ids_too_many_get(ids.len()));
    }
    if ids.len() > MAX_FILTER_SERVERS {
        return Err(server_ids_too_many(ids.len()));
    }
    Ok(RequestedServers::Ids(ids))
}

/// 解析紧凑编码：连续 16 字节 UUID 的 base64url 拼接。值里可以有逗号
/// （重复参数 / 多个 pack 合并），空值跳过；空串整体 = 显式空筛选。
fn push_b64_server_ids(ids: &mut Vec<String>, raw: &str) -> AppResult<()> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(());
    }
    for part in raw.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(part)
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(part))
            .map_err(|_| server_ids_b64_invalid())?;
        if bytes.len() % 16 != 0 {
            return Err(server_ids_b64_invalid());
        }
        for chunk in bytes.chunks(16) {
            let parsed = Uuid::from_slice(chunk).map_err(|_| server_ids_b64_invalid())?;
            ids.push(parsed.hyphenated().to_string());
        }
    }
    Ok(())
}

/// 读取 GET 参数（`server_ids` / `server_ids_b64u`）与可选 POST body。
///
/// 三个概览接口（overview / server-health / chain-health）共用同一份解析，
/// 保证 `scope` / 缓存 key / 上限判断完全一致。
pub(crate) fn parse_server_ids_request(
    params: &[(String, String)],
    body: Option<&ServerIdsPayload>,
    is_get: bool,
) -> AppResult<RequestedServers> {
    let values = query_values(params, "server_ids");
    let b64_values = query_values(params, "server_ids_b64u");
    parse_server_ids_sources(
        &values,
        &b64_values,
        body.and_then(|payload| payload.server_ids.as_deref()),
        body.and_then(|payload| payload.server_ids_b64u.as_deref()),
        is_get,
    )
}

fn server_ids_invalid(value: &str) -> AppError {
    AppError::coded(
        "query.server_ids_invalid",
        Some(json!({ "value": value })),
        format!(
            "server_ids 里有一项不是合法 UUID：{value} / \
             server_ids contains an invalid UUID: {value}"
        ),
    )
}

fn server_ids_b64_invalid() -> AppError {
    AppError::coded(
        "query.server_ids_invalid",
        Some(json!({ "value": "server_ids_b64u" })),
        "server_ids_b64u 不是合法的紧凑 UUID 列表（16 字节 UUID 的 base64url 拼接） / \
         server_ids_b64u is not a valid compact UUID list (base64url of concatenated 16-byte UUIDs)",
    )
}

fn server_ids_too_many_get(actual: usize) -> AppError {
    AppError::coded(
        "query.server_ids_too_many_get",
        Some(json!({ "limit": MAX_GET_FILTER_SERVERS, "actual": actual })),
        format!(
            "GET 查询最多 {MAX_GET_FILTER_SERVERS} 个 server_ids（实际 {actual} 个），请改用 POST JSON body / \
             GET supports at most {MAX_GET_FILTER_SERVERS} server_ids (got {actual}); use POST with a JSON body"
        ),
    )
}

fn server_ids_too_many(count: usize) -> AppError {
    AppError::coded(
        "query.server_ids_too_many",
        Some(json!({ "max": MAX_FILTER_SERVERS, "count": count })),
        format!(
            "server_ids 一次最多 {MAX_FILTER_SERVERS} 个，实际 {count} 个 / \
             at most {MAX_FILTER_SERVERS} server_ids per request, got {count}"
        ),
    )
}

/// 把请求 id 与库里的服务器对账：命中的进筛选，未知的进 `warnings`。
///
/// 一次 `IN (...)` 查完（`repo::servers::missing_ids`），不按 id 循环。
pub(crate) async fn resolve_scope(
    pool: &sqlx::SqlitePool,
    requested: RequestedServers,
) -> AppResult<ResolvedScope> {
    let RequestedServers::Ids(ids) = requested else {
        return Ok(ResolvedScope {
            filter: None,
            unknown_ids: Vec::new(),
        });
    };
    if ids.is_empty() {
        // `?server_ids=`：参数存在但没有任何 id —— 空结果，不是全站。
        return Ok(ResolvedScope {
            filter: Some(repo::overview::ServerFilter::default()),
            unknown_ids: Vec::new(),
        });
    }

    let unknown = repo::servers::missing_ids(pool, &ids).await?;
    let unknown_set: HashSet<&str> = unknown.iter().map(String::as_str).collect();
    let matched = ids
        .iter()
        .filter(|id| !unknown_set.contains(id.as_str()))
        .cloned()
        .collect();
    Ok(ResolvedScope {
        filter: Some(repo::overview::ServerFilter::new(matched)),
        unknown_ids: unknown,
    })
}

#[derive(Debug, Clone, Serialize)]
struct ServerHealthSummary {
    /// 24h 可用率（按样本数加权，只统计筛选后的服务器）；窗口内没有采样时是
    /// null，不是 0。
    online_ratio_24h: Option<f64>,
    /// 24h 可用率 < 90% 或最坏磁盘 >= 90% 的服务器数（筛选后集合内）；
    /// 没有采样的服务器不计。
    abnormal_servers: i64,
    /// 24h 内单次采样的最坏磁盘占用比（筛选后集合内）；没有有效分母时是 null。
    worst_disk_ratio: Option<f64>,
    /// 24h 内没有任何采样的服务器数（筛选后集合内）；空集 / 空库为 0。
    /// 离线但 24h 内仍有采样的服务器不算「无采样」。
    servers_without_samples: i64,
}

#[derive(Debug, Clone, Serialize)]
struct ServerHealthBucketView {
    ts: i64,
    /// 该桶多数采样在线（`online_samples * 2 >= samples`，平局算在线）。
    /// 保留给旧前端；真实比例见 `online_ratio`。
    online: bool,
    /// 该桶按样本加权的在线比例 `online_samples / samples`（0..1）。
    ///
    /// 前端要算筛选后的加权 24h 在线率时，必须用
    /// `Σ(online_ratio * samples) / Σ samples`；只看 `online` 会把 7/12 在线
    /// 的桶当成 100%。
    online_ratio: f64,
    /// 该桶的采样行数（5 分钟粒度）；有桶就 >= 1。
    samples: i64,
    load1: f64,
    mem_ratio: Option<f64>,
    disk_ratio: Option<f64>,
}

/// 「当前资源」的最近一条 1 分钟采样。
///
/// 最后一个小时桶是**桶内平均**，不能冒充当前值；这里直接下发最近一条原始
/// 采样并带上真实的 `sampled_at` 与采样时刻的 `online`。前端只接受新鲜
/// （`sampled_at` 在 5 分钟内）且在线采样；过期值不再回落到桶均值。
#[derive(Debug, Clone, Serialize)]
struct ServerHealthCurrentView {
    load1: f64,
    mem_used: i64,
    mem_total: i64,
    disk_used: i64,
    disk_total: i64,
    latency_ms: Option<i64>,
    /// 这条采样的时间戳（Unix 秒）。
    sampled_at: i64,
    /// 采样时刻服务器是否在线（离线采样里的负载等是掉线前残值）。
    online: bool,
}

#[derive(Debug, Clone, Serialize)]
struct ServerHealthServer {
    id: String,
    name: String,
    /// 服务器**当前**状态（`online` / `offline`），直接读 `servers.status`，
    /// 不让前端从历史桶里推断。
    status: String,
    /// `status == "online"` 的布尔形式；与 `status` 同时下发，前端可任选。
    online: bool,
    /// 请求窗口内的可用率；没有采样时是 null。
    online_ratio: Option<f64>,
    /// 最近一条采样的当前资源（带采样时间）；窗口内没有采样时是 null。
    current: Option<ServerHealthCurrentView>,
    /// 固定长度 = `hours * 3600 / bucket`；没有采样的桶是 null。
    buckets: Vec<Option<ServerHealthBucketView>>,
}

/// 响应里的筛选元信息：语义与 `/api/v1/overview` 的 `scope` 一致，但
/// 服务器态势没有「全局口径」字段，因此不带 `global`。
#[derive(Debug, Clone, Serialize)]
struct ServerHealthScope {
    /// 实际生效（命中库）的服务器 id；未筛选时是空数组。
    server_ids: Vec<String>,
    /// 命中库的台数；未筛选时是 0。
    servers_matched: i64,
    /// 请求是否带了 `server_ids`；空数组也算 `true`。
    filtered: bool,
}

#[derive(Debug, Clone, Serialize)]
struct ServerHealthWarnings {
    /// 请求里合法但库里不存在的 id；这些 id 被忽略，不参与筛选。
    unknown_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
struct ServerHealthResponse {
    generated_at: i64,
    hours: i64,
    bucket: i64,
    summary: ServerHealthSummary,
    servers: Vec<ServerHealthServer>,
    scope: ServerHealthScope,
    warnings: ServerHealthWarnings,
}

/// `GET /api/v1/overview/server-health?hours=168&bucket=3600&server_ids=a,b`（仅管理员）。
///
/// 聚合口径：
/// * 桶内 `online` 用**多数**（`AVG(online) >= 0.5`，平局算在线）；5 分钟采样下
///   平局只可能是偶数个采样，偏向在线与「可用率分母包含离线时段」的直觉一致；
///   同时下发 `online_ratio` / `samples`，让前端能按样本重算真实加权比例；
/// * `load1/mem_ratio/disk_ratio` 取桶内平均；分母为 0 的采样不参与 mem/disk 平均；
/// * 没有采样的桶返回 `null`（不是 0）：0 会被前端画成「一切正常」；
/// * 一台服务器的 `buckets` 长度固定等于 `hours * 3600 / bucket`，空桶补 null；
/// * 24h 汇总独立于请求窗口：`hours=1` 时也能得到真实的 24h 可用率；
/// * `server_ids` 与 `/api/v1/overview` 同语义：不传 = 全部；空数组 = 空结果；
///   未知 id 忽略并进 `warnings.unknown_ids`；非法 id 400；GET 上限 128、
///   POST 上限 500（均按去重后计数）。
///   `summary` / `servers` 都按筛选后的集合重算。
/// * `summary_only=1`（也接受 `true`）：只跑 24h 汇总查询，不跑 buckets；
///   响应形状不变，但 `servers` 恒为 `[]`，`summary` / `scope` 仍按**全部**
///   筛选 id 计算。KPI 首屏用它，桶按页用普通请求取。
/// * 结果缓存 30 秒（key = `(hours, bucket, summary_only, 规范化后的请求
///   server_ids)`），避免多管理员/多筛选组合刷新时重复扫 7 天采样；
///   `summary_only` 必须进 key，否则「只要汇总」会命中带全量桶的旧响应。
/// * `summary.servers_without_samples`：筛选后的服务器集合里，最近 24h 没有任何
///   采样（没有汇总行或 `samples == 0`）的服务器台数；离线但仍有采样不计；
///   空集 / 空库为 0；普通与 `summary_only` 两条路径一致。
pub async fn server_health(
    State(state): State<AppState>,
    user: CurrentUser,
    method: axum::http::Method,
    Query(params): Query<Vec<(String, String)>>,
    body: axum::body::Bytes,
) -> AppResult<(HeaderMap, Json<Value>)> {
    user.require_admin()?;
    let body = parse_server_ids_body(&body)?;
    let hours = parse_health_hours(last_query_value(&params, "hours"))?;
    let bucket = parse_health_bucket(last_query_value(&params, "bucket"), hours)?;
    let summary_only = parse_summary_only(last_query_value(&params, "summary_only"))?;
    let requested =
        parse_server_ids_request(&params, body.as_ref(), method == axum::http::Method::GET)?;
    let scope = resolve_scope(&state.db.pool, requested).await?;
    // 缓存 key 分开存「命中的」与「未知的」：warnings/scope 与 body 一起
    // 缓存，合并成一个集合会让「X 未知」与「X 存在」共用 key。
    let cache_key = scope.cache_key();

    let (body, cache_hit) =
        match state
            .server_health
            .get(hours, bucket, summary_only, cache_key.as_ref())
        {
            Some(value) => (value, true),
            None => {
                let value = build_server_health(
                    &state,
                    repo::now(),
                    hours,
                    bucket,
                    scope.filter.as_ref(),
                    scope.unknown_ids.clone(),
                    summary_only,
                )
                .await?;
                state.server_health.put(
                    hours,
                    bucket,
                    summary_only,
                    cache_key.as_ref(),
                    value.clone(),
                );
                (value, false)
            }
        };

    let mut headers = HeaderMap::new();
    headers.insert(header::VARY, HeaderValue::from_static("Cookie"));
    headers.insert(
        HeaderName::from_static("x-server-health-cache"),
        HeaderValue::from_static(if cache_hit { "hit" } else { "miss" }),
    );
    Ok((headers, Json(body)))
}

/// 构造服务器态势响应。
///
/// `summary_only = true` 时**只跑 24h 汇总查询**（`health_summary_filtered`）与
/// 一次服务器列表（异常「服务异常」并集与无采样台数都要它），不跑请求窗口的
/// 桶查询、也不跑最近采样查询；`servers` 返回空数组，`summary` / `scope` 仍按
/// 完整的筛选 id 集合计算。默认 `false` 的路径（全量桶）除新增
/// `summary.servers_without_samples` 外保持原行为。
async fn build_server_health(
    state: &AppState,
    now: i64,
    hours: i64,
    bucket: i64,
    filter: Option<&repo::overview::ServerFilter>,
    unknown_ids: Vec<String>,
    summary_only: bool,
) -> AppResult<Value> {
    let pool = &state.db.pool;
    let count = hours * 3600 / bucket;
    let filter_ids = filter.map(|filter| filter.ids());

    // 汇总始终是「跨服务器一次 GROUP BY」的 24h 查询；不按服务器循环，
    // 服务器数增长时查询次数不变；筛选条件在 SQL 的 `server_id IN (...)` 里，
    // 汇总天然只覆盖选中服务器。
    let summary_rows =
        repo::server_samples::health_summary_filtered(pool, now - 86_400, now, filter_ids).await?;

    let mut total_samples = 0_i64;
    let mut total_online = 0_i64;
    let mut worst_disk_ratio: Option<f64> = None;
    // 用集合而不是计数器：采样异常与「Agent 在线但 xray 没跑」可能命中同一台，
    // 不能重复计数。集合同时覆盖 summary_only 路径，保证两个接口口径（以及
    // 服务器列表的「服务异常」）一致。
    let mut abnormal_ids: HashSet<String> = HashSet::new();
    for row in &summary_rows {
        total_samples += row.samples;
        total_online += row.online_samples;
        if let Some(ratio) = row.worst_disk_ratio {
            worst_disk_ratio = Some(worst_disk_ratio.map_or(ratio, |worst| worst.max(ratio)));
        }
        let online_ratio = row.online_samples as f64 / row.samples.max(1) as f64;
        if online_ratio < ABNORMAL_ONLINE_RATIO
            || row
                .worst_disk_ratio
                .is_some_and(|ratio| ratio >= ABNORMAL_DISK_RATIO)
        {
            abnormal_ids.insert(row.server_id.clone());
        }
    }

    // 服务器列表把「Agent 在线但 xray_running = false」叫服务异常（见
    // `serverListFilters.isServiceDown`）；总览的「异常服务器」必须用同一
    // 判定，否则同一台在线机器会同时出现在「服务异常 1」与「异常服务器 0」。
    let scope_set: Option<HashSet<&str>> =
        filter_ids.map(|ids| ids.iter().map(String::as_str).collect());
    let all_servers = repo::servers::list(pool).await?;
    for server in &all_servers {
        if scope_set
            .as_ref()
            .is_some_and(|set| !set.contains(server.id.as_str()))
        {
            continue;
        }
        if server.status == "online" && server.xray_running == Some(false) {
            abnormal_ids.insert(server.id.clone());
        }
    }
    let abnormal_servers = abnormal_ids.len() as i64;

    // 24h 内没有采样的服务器：筛选后的服务器集合，减去 `summary_rows` 里
    // `samples > 0` 的 server_id。分母是「筛选后仍在库里的服务器」；离线但
    // 窗口内仍有采样的机器不算无采样；空筛选 / 空库天然为 0。这里复用同一份
    // `summary_rows` 与服务器列表，不新增查询。
    let sampled_ids: HashSet<&str> = summary_rows
        .iter()
        .filter(|row| row.samples > 0)
        .map(|row| row.server_id.as_str())
        .collect();
    let servers_without_samples = all_servers
        .iter()
        .filter(|server| {
            scope_set
                .as_ref()
                .is_none_or(|set| set.contains(server.id.as_str()))
        })
        .filter(|server| !sampled_ids.contains(server.id.as_str()))
        .count() as i64;

    // 每台服务器最近一条原始采样：当前资源的真实来源与采样时间。
    // 只取最近 24h，超过这个窗口的“当前值”已没有意义（返回 null）。
    let current_by_server: HashMap<String, ServerHealthCurrentView> = if summary_only {
        HashMap::new()
    } else {
        repo::server_samples::latest_filtered(pool, now - 86_400, filter_ids)
            .await?
            .into_iter()
            .map(|sample| {
                (
                    sample.server_id,
                    ServerHealthCurrentView {
                        load1: sample.load1,
                        mem_used: sample.mem_used,
                        mem_total: sample.mem_total,
                        disk_used: sample.disk_used,
                        disk_total: sample.disk_total,
                        latency_ms: sample.latency_ms,
                        sampled_at: sample.ts,
                        online: sample.online,
                    },
                )
            })
            .collect()
    };

    // 服务器列表保持原来的 `created_at DESC` 顺序（同时间按 id 升序稳定），
    // 只按筛选集合过滤；一台服务器都没有采样时仍然返回（buckets 全 null），
    // 与未筛选时一致。
    let mut current_by_server = current_by_server;
    let servers = if summary_only {
        // 契约：只要汇总时 `servers` 恒为 `[]`（不是省略），前端据此判断
        // 「这是汇总响应」而不是「库里没有服务器」。
        Vec::new()
    } else {
        let current = now - now.rem_euclid(bucket);
        let end = current + bucket;
        let start = end - count * bucket;
        let bucket_rows =
            repo::server_samples::health_buckets_filtered(pool, start, end, bucket, filter_ids)
                .await?;
        let mut buckets_by_server: HashMap<String, Vec<Option<ServerHealthBucketView>>> =
            HashMap::new();
        let mut samples_by_server: HashMap<String, (i64, i64)> = HashMap::new();
        for row in bucket_rows {
            let index = (row.ts - start) / bucket;
            if !(0..count).contains(&index) {
                // 窗口边界外的行（理论上不会出现）不补进数组，避免下标越界。
                continue;
            }
            let sample_totals = samples_by_server
                .entry(row.server_id.clone())
                .or_insert((0, 0));
            sample_totals.0 += row.samples;
            sample_totals.1 += row.online_samples;
            let bucket_value = ServerHealthBucketView {
                ts: row.ts,
                online: row.online_samples * 2 >= row.samples,
                // 有桶就有采样（SQL 的 COUNT(*) >= 1）；这里仍用 max(1) 防 0 除，
                // 避免未来换成 LEFT JOIN 时静默产生 NaN。
                online_ratio: row.online_samples as f64 / row.samples.max(1) as f64,
                samples: row.samples,
                load1: row.load1,
                mem_ratio: row.mem_ratio,
                disk_ratio: row.disk_ratio,
            };
            buckets_by_server
                .entry(row.server_id)
                .or_insert_with(|| vec![None; count as usize])[index as usize] = Some(bucket_value);
        }

        all_servers
            .into_iter()
            .filter(|server| {
                scope_set
                    .as_ref()
                    .is_none_or(|set| set.contains(server.id.as_str()))
            })
            .map(|server| {
                let (samples, online_samples) =
                    samples_by_server.get(&server.id).copied().unwrap_or((0, 0));
                ServerHealthServer {
                    id: server.id.clone(),
                    name: server.name,
                    online: server.status == "online",
                    status: server.status,
                    online_ratio: (samples > 0).then(|| online_samples as f64 / samples as f64),
                    current: current_by_server.remove(&server.id),
                    buckets: buckets_by_server
                        .remove(&server.id)
                        .unwrap_or_else(|| vec![None; count as usize]),
                }
            })
            .collect()
    };

    let response = ServerHealthResponse {
        generated_at: now,
        hours,
        bucket,
        summary: ServerHealthSummary {
            online_ratio_24h: (total_samples > 0)
                .then(|| total_online as f64 / total_samples as f64),
            abnormal_servers,
            worst_disk_ratio,
            servers_without_samples,
        },
        servers,
        scope: ServerHealthScope {
            server_ids: filter_ids.map(<[String]>::to_vec).unwrap_or_default(),
            servers_matched: filter.map_or(0, |filter| filter.len() as i64),
            filtered: filter.is_some(),
        },
        warnings: ServerHealthWarnings { unknown_ids },
    };
    Ok(serde_json::to_value(response).unwrap_or(Value::Null))
}

fn parse_health_hours(raw: Option<&str>) -> AppResult<i64> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(HEALTH_DEFAULT_HOURS);
    };
    let hours = raw.parse::<i64>().map_err(|_| hours_invalid())?;
    if !(1..=HEALTH_MAX_HOURS).contains(&hours) {
        return Err(hours_invalid());
    }
    Ok(hours)
}

fn hours_invalid() -> AppError {
    AppError::coded(
        "query.server_health_hours_invalid",
        Some(json!({ "min": 1, "max": HEALTH_MAX_HOURS, "default": HEALTH_DEFAULT_HOURS })),
        format!(
            "hours 必须是 1-{HEALTH_MAX_HOURS} 的整数（默认 {HEALTH_DEFAULT_HOURS}） / \
             hours must be an integer between 1 and {HEALTH_MAX_HOURS}"
        ),
    )
}

fn parse_health_bucket(raw: Option<&str>, hours: i64) -> AppResult<i64> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(HEALTH_DEFAULT_BUCKET);
    };
    let bucket = raw.parse::<i64>().map_err(|_| bucket_invalid())?;
    if !(HEALTH_MIN_BUCKET..=HEALTH_MAX_BUCKET).contains(&bucket)
        || bucket % HEALTH_BUCKET_STEP != 0
        || (hours * 3600) % bucket != 0
    {
        return Err(bucket_invalid());
    }
    Ok(bucket)
}

/// `?summary_only=`：只接受 `1` / `0` / `true` / `false`；缺省 = `false`。
///
/// 显式传空串、拼错的值都 400：这个参数决定响应里有没有 `servers` 桶，
/// 静默当成 `false` 会让调用方以为拿到了汇总、实际拿到 4MB 全量。
fn parse_summary_only(raw: Option<&str>) -> AppResult<bool> {
    let Some(raw) = raw.map(str::trim) else {
        return Ok(false);
    };
    match raw.to_ascii_lowercase().as_str() {
        "1" | "true" => Ok(true),
        "0" | "false" => Ok(false),
        _ => Err(summary_only_invalid(raw)),
    }
}

fn summary_only_invalid(value: &str) -> AppError {
    AppError::coded(
        "query.server_health_summary_only_invalid",
        Some(json!({ "value": value, "allowed": ["1", "0", "true", "false"] })),
        format!(
            "summary_only 只接受 true / false / 1 / 0：{value} /              summary_only accepts only true / false / 1 / 0: {value}"
        ),
    )
}

fn bucket_invalid() -> AppError {
    AppError::coded(
        "query.server_health_bucket_invalid",
        Some(json!({
            "min": HEALTH_MIN_BUCKET,
            "max": HEALTH_MAX_BUCKET,
            "step": HEALTH_BUCKET_STEP,
            "default": HEALTH_DEFAULT_BUCKET,
            "rule": "bucket 必须能整除 hours*3600"
        })),
        format!(
            "bucket 必须是 {HEALTH_MIN_BUCKET}-{HEALTH_MAX_BUCKET} 之间 {HEALTH_BUCKET_STEP} 的倍数，\
             且能整除 hours*3600（默认 {HEALTH_DEFAULT_BUCKET}） / \
             bucket must be a multiple of {HEALTH_BUCKET_STEP} that divides hours*3600"
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::Value;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tower::ServiceExt;

    use pierwave_domain::repo::{
        chains as chain_repo, latency, nodes, packages, servers, sessions, traffic, user_packages,
        users,
    };
    use pierwave_domain::time;
    use pierwave_domain::Db;

    use crate::state::{AppState, OverviewTrafficCache, OVERVIEW_TRAFFIC_CACHE_TTL};

    async fn setup() -> (Router, AppState, String) {
        setup_with("sqlite::memory:", OVERVIEW_TRAFFIC_CACHE_TTL).await
    }

    /// 指定数据库 URL 与概览缓存 TTL：真实写入场景用文件库 + 短 TTL，
    /// 避免 SQLite 共享内存库的并发锁干扰。
    async fn setup_with(db_url: &str, cache_ttl: Duration) -> (Router, AppState, String) {
        let db = Db::connect(db_url).await.unwrap();
        db.migrate().await.unwrap();
        let admin = users::create(
            &db.pool,
            users::NewUser {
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
        let (token, _) = sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let mut state = AppState::new(db, "web/dist");
        state.overview_traffic = OverviewTrafficCache::with_ttl(cache_ttl);
        // 测试里的链/服务器状态是直接写库的，不走会在生产失效缓存的 HTTP 路径；
        // 关掉 chain-health 缓存才能让后续概览计数看到最新状态。
        state.chain_health = crate::state::ChainHealthCache::with_ttl(Duration::ZERO);
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
        )
    }

    async fn request(app: &Router, cookie: Option<&str>, uri: &str) -> (StatusCode, Value) {
        let (status, _headers, value) = request_full(app, cookie, uri).await;
        (status, value)
    }

    /// 与 [`request`] 相同，但把响应头也带回来：缓存命中/失效测试要看
    /// `X-Overview-Cache`，不能只看 body。
    async fn request_full(
        app: &Router,
        cookie: Option<&str>,
        uri: &str,
    ) -> (StatusCode, HeaderMap, Value) {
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
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, headers, value)
    }

    /// 发送带可选 JSON body 的请求（POST server_ids 的测试用）。
    async fn send_json(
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
            Some(value) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(value.to_string())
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

    /// 紧凑 base64url（无 padding）编码：把 UUID 的 16 字节直接拼接。
    fn encode_ids(ids: &[String]) -> String {
        let mut bytes = Vec::with_capacity(ids.len() * 16);
        for id in ids {
            bytes.extend_from_slice(Uuid::parse_str(id).unwrap().as_bytes());
        }
        URL_SAFE_NO_PAD.encode(bytes)
    }

    async fn add_node(
        pool: &sqlx::SqlitePool,
        server_id: &str,
        tag: &str,
        protocol: &str,
    ) -> String {
        // 迁移 0093 之后同一台服务器不能有两个相同监听端口的节点；测试
        // 辅助函数用全局递增端口，避免同一 server 上多次 add_node 冲突。
        static NEXT_PORT: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(30000);
        let port = NEXT_PORT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        nodes::create(
            pool,
            server_id,
            nodes::NewNode {
                tag: Some(tag.into()),
                name: tag.into(),
                protocol: protocol.into(),
                transport: "tcp".into(),
                security: "none".into(),
                port,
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
        .unwrap()
        .id
    }

    async fn seed_node_traffic(
        pool: &sqlx::SqlitePool,
        day: &str,
        server_id: &str,
        node_tag: &str,
        uplink: i64,
        downlink: i64,
    ) {
        traffic::accumulate_node_daily(
            pool,
            day,
            server_id,
            traffic::NodeTrafficDelta {
                node_tag,
                user_id: "",
                uplink: uplink as u64,
                downlink: downlink as u64,
                weighted: (uplink + downlink) as u64,
            },
        )
        .await
        .unwrap();
    }

    async fn create_package(
        pool: &sqlx::SqlitePool,
        name: &str,
    ) -> pierwave_domain::models::Package {
        packages::create(
            pool,
            packages::NewPackage {
                name: name.into(),
                quota_bytes: Some(10_000),
                period_days: Some(30),
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,
                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap()
    }

    async fn bind_package(
        pool: &sqlx::SqlitePool,
        user_id: &str,
        package: &pierwave_domain::models::Package,
    ) -> String {
        user_packages::create(
            pool,
            user_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            package,
        )
        .await
        .unwrap()
        .id
    }

    async fn add_user(pool: &sqlx::SqlitePool, username: &str) -> String {
        users::create(
            pool,
            users::NewUser {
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

    #[tokio::test]
    async fn overview_returns_the_full_contract_in_one_response() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        let (server, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        servers::mark_online(pool, &server.id).await.unwrap();
        add_node(pool, &server.id, "hk-vless", "vless").await;
        add_node(pool, &server.id, "hk-trojan", "trojan").await;

        let owner = users::find_by_username(pool, "admin")
            .await
            .unwrap()
            .unwrap();
        let today = time::business_date(repo::now());
        traffic::accumulate_daily(
            pool,
            &today,
            &server.id,
            &format!("{}@hk-vless", owner.id),
            1,
            2,
            3,
        )
        .await
        .unwrap();
        // 已删除节点的流量：归入 unknown。
        traffic::accumulate_daily(pool, &today, &server.id, "ghost@deleted", 5, 5, 10)
            .await
            .unwrap();

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        // 顶层字段名就是前端契约，不能改。
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "chains",
                "global",
                "kpi",
                "package_split",
                "protocol_series",
                "protocols",
                "scope",
                "series",
                "top",
                "top_nodes",
                "top_users",
                "warnings",
            ]
        );
        // 未传 `server_ids`：全站口径，scope 明确说明没有筛选。
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["scope"]["filtered"], false);
        assert_eq!(body["scope"]["global"], true);
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));

        assert_eq!(body["kpi"]["servers_online"], 1);
        assert_eq!(body["kpi"]["servers_total"], 1);
        assert_eq!(body["kpi"]["nodes"], 2);
        assert_eq!(
            body["kpi"]["traffic_today"], 13,
            "KPI 用 weighted，含已删节点那 10"
        );
        assert_eq!(body["kpi"]["traffic_month"], 13);
        assert_eq!(body["kpi"]["uptime_24h"], 0.0, "没有采样时为 0");

        assert_eq!(body["series"].as_array().unwrap().len(), 7);
        let last = body["series"].as_array().unwrap().last().unwrap();
        assert_eq!(last["day"], today);
        assert_eq!(last["uplink"], 6);
        assert_eq!(last["downlink"], 7);
        assert_eq!(
            last["weighted"], 13,
            "series 的 weighted 是真实计费口径（1×3 + 5×10 的输入合计），纯增量字段"
        );

        let protocols = body["protocols"].as_array().unwrap();
        assert_eq!(protocols.len(), 3);
        assert_eq!(protocols[0]["protocol"], "unknown");
        assert_eq!(protocols[0]["nodes"], 0);
        assert_eq!(protocols[0]["traffic_7d"], 10);
        assert_eq!(protocols[1]["protocol"], "vless");
        assert_eq!(protocols[1]["nodes"], 1);
        assert_eq!(protocols[1]["traffic_7d"], 3);
        assert_eq!(protocols[2]["protocol"], "trojan");
        assert_eq!(protocols[2]["nodes"], 1);
        assert_eq!(protocols[2]["traffic_7d"], 0);

        // 协议趋势：历史 `user@tag` 行按 tag 兜底归因；每天补 0、按下行降序。
        let protocol_series = body["protocol_series"].as_array().unwrap();
        assert_eq!(protocol_series.len(), 2);
        assert_eq!(protocol_series[0]["protocol"], "unknown");
        let unknown_days = protocol_series[0]["days"].as_array().unwrap();
        assert_eq!(unknown_days.len(), 7);
        assert_eq!(unknown_days.last().unwrap()["day"], today);
        assert_eq!(unknown_days.last().unwrap()["bytes"], 5);
        assert_eq!(protocol_series[1]["protocol"], "vless");
        assert_eq!(
            protocol_series[1]["days"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["bytes"],
            2
        );
        // 这个用例的流量 subject 都是历史格式，关联不到 users.id。
        assert!(body["top_users"].as_array().unwrap().is_empty());
        // 没有 traffic_node_daily 切片 / 套餐实例：两张新卡必须是空数组，不能补 0。
        assert!(body["top_nodes"].as_array().unwrap().is_empty());
        assert!(body["package_split"].as_array().unwrap().is_empty());

        assert_eq!(body["chains"]["total"], 0);
        assert_eq!(body["chains"]["degraded"], 0);
        assert_eq!(body["chains"]["blocked"], 0);
        assert_eq!(body["chains"]["forwards_total"], 0);
        assert_eq!(body["chains"]["forwards_failing"], 0);
        assert_eq!(body["chains"]["handshake_failures"], 0);

        let top = body["top"].as_array().unwrap();
        assert_eq!(top.len(), 1);
        assert_eq!(top[0]["kind"], "server");
        assert_eq!(top[0]["name"], "香港-01");
        assert_eq!(top[0]["traffic_7d"], 13);
        assert_eq!(top[0]["online"], true);
        assert!(top[0]["load1"].is_null());
        assert!(
            top[0]["server_id"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
            "Top 行必须带服务器 id：{body}"
        );
        assert!(
            top[0]["rates"].as_array().unwrap().is_empty(),
            "没有采样时 rates 必须是空数组，不能补 0：{body}"
        );
    }

    /// 概览 Top 服务器的 sparkline 序列通过 HTTP 契约下发：
    /// 有采样时返回 `rates[]`，每点是 `{ ts, rx_bps, tx_bps }`。
    #[tokio::test]
    async fn overview_top_servers_carry_rate_series_points() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        let (server, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        // 两次计数上报：建立基线 → 60 秒 +5 MB / +1 MB。
        let now = repo::now();
        repo::servers::update_net_counters(pool, &server.id, 1_000, 2_000, now)
            .await
            .unwrap();
        repo::servers::update_net_counters(
            pool,
            &server.id,
            1_000 + 5_000_000,
            2_000 + 1_000_000,
            now + 60,
        )
        .await
        .unwrap();
        // 采样调度器把当前速率抄进 server_samples。
        repo::server_samples::record_round(pool, now).await.unwrap();

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let rates = body["top"][0]["rates"].as_array().unwrap();
        assert_eq!(rates.len(), 1, "{body}");
        let point = &rates[0];
        assert_eq!(
            point["ts"],
            now - now.rem_euclid(repo::server_samples::SAMPLE_INTERVAL_SECS),
            "{body}"
        );
        let rx = point["rx_bps"].as_f64().unwrap();
        let tx = point["tx_bps"].as_f64().unwrap();
        assert!((rx - 5_000_000.0 / 60.0).abs() < 1e-6, "{body}");
        assert!((tx - 1_000_000.0 / 60.0).abs() < 1e-6, "{body}");
    }

    /// Top 用户按 `traffic_daily.subject = users.id` 直接关联：subject 是纯
    /// user_id（不是 `user@tag`），归因失败的原始 email 不参与排名。
    #[tokio::test]
    async fn overview_top_users_uses_user_id_subjects() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        let bob = users::create(
            pool,
            users::NewUser {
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
        let today = time::business_date(repo::now());
        traffic::accumulate_daily(pool, &today, "server-1", &bob.id, 100, 50, 150)
            .await
            .unwrap();
        traffic::accumulate_daily(pool, &today, "server-1", "ghost@node", 999, 999, 1998)
            .await
            .unwrap();
        // 窗口外的用户：7 天榜不该出现，90 天榜里应该出现。
        let carol = users::create(
            pool,
            users::NewUser {
                username: "carol".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let long_ago = time::business_date(repo::now() - 30 * 86_400);
        traffic::accumulate_daily(pool, &long_ago, "server-1", &carol.id, 500, 500, 1000)
            .await
            .unwrap();

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        let rows = body["top_users"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "原始 email 与窗口外用户都不能进榜");
        assert_eq!(rows[0]["user_id"], bob.id);
        assert_eq!(rows[0]["username"], "bob");
        assert_eq!(rows[0]["traffic_7d"], 150, "原始上下行之和");

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=90").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let rows = body["top_users"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["username"], "carol");
        assert_eq!(rows[0]["traffic_7d"], 1000);
    }

    /// 节点流量 Top：按 `traffic_node_daily` 的 `(server_id, node_tag)` 聚合，
    /// JOIN `nodes` / `servers` 补齐名称与协议；无流量、已删除节点都不补 0。
    #[tokio::test]
    async fn overview_top_nodes_aggregate_and_sort_without_filling_zero() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (jp, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let today = time::business_date(repo::now());

        let vless_hk = add_node(pool, &hk.id, "hk-vless", "vless").await;
        let trojan_hk = add_node(pool, &hk.id, "hk-trojan", "trojan").await;
        let vmess_jp = add_node(pool, &jp.id, "jp-vmess", "vmess").await;
        let vless_jp = add_node(pool, &jp.id, "jp-vless", "vless").await;
        // 有节点但窗口内没有流量：不能出现在 Top 里。
        add_node(pool, &hk.id, "hk-idle", "vless").await;

        seed_node_traffic(pool, &today, &hk.id, "hk-vless", 100, 50).await;
        seed_node_traffic(pool, &today, &hk.id, "hk-trojan", 200, 100).await;
        // 同一天同一节点分两个用户切片：必须合并后再排序。
        seed_node_traffic(pool, &today, &jp.id, "jp-vmess", 120, 80).await;
        seed_node_traffic(pool, &today, &jp.id, "jp-vless", 30, 20).await;
        // 已删除节点：JOIN 不到 nodes，不能进榜。
        let ghost = add_node(pool, &hk.id, "hk-ghost", "vless").await;
        seed_node_traffic(pool, &today, &hk.id, "hk-ghost", 9_999, 9_999).await;
        nodes::delete(pool, &ghost).await.unwrap();

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        let rows = body["top_nodes"].as_array().unwrap();
        assert_eq!(rows.len(), 4, "无流量节点与已删除节点都不进榜：{body}");
        assert_eq!(rows[0]["node_id"], trojan_hk);
        assert_eq!(rows[0]["name"], "hk-trojan");
        assert_eq!(rows[0]["protocol"], "trojan");
        assert_eq!(rows[0]["server_name"], "香港-01");
        assert_eq!(rows[0]["traffic_7d"], 300);
        assert_eq!(rows[1]["node_id"], vmess_jp);
        assert_eq!(rows[1]["traffic_7d"], 200);
        assert_eq!(rows[2]["node_id"], vless_hk);
        assert_eq!(rows[2]["traffic_7d"], 150);
        assert_eq!(rows[3]["node_id"], vless_jp);
        assert_eq!(rows[3]["traffic_7d"], 50);
        assert!(
            rows.iter()
                .all(|row| row["traffic_7d"].as_i64().unwrap() > 0),
            "不能为了凑数补 0：{body}"
        );

        // 窗口外（30 天前）的流量不计入 7 天榜。
        let long_ago = time::business_date(repo::now() - 30 * 86_400);
        seed_node_traffic(pool, &long_ago, &hk.id, "hk-vless", 10_000, 10_000).await;
        let (_, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(body["top_nodes"][2]["traffic_7d"], 150, "{body}");
    }

    /// 套餐用量分布：`traffic_daily.subject` 按 user id 归到「当前套餐」；
    /// 一个用户多张卡时只归最近一条，避免同一份流量被重复计数。
    #[tokio::test]
    async fn overview_package_split_attributes_each_user_to_one_package() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        let month = create_package(pool, "月卡").await;
        let quarter = create_package(pool, "季卡").await;
        let today = time::business_date(repo::now());

        let alice = add_user(pool, "alice").await;
        let bob = add_user(pool, "bob").await;
        let carol = add_user(pool, "carol").await;
        let dave = add_user(pool, "dave").await;

        // alice 先买月卡、后换季卡：流量只算到季卡。
        bind_package(pool, &alice, &month).await;
        bind_package(pool, &alice, &quarter).await;
        bind_package(pool, &bob, &month).await;
        // carol 有月卡但窗口内没有流量：不能把月卡的 users 算成 2。
        bind_package(pool, &carol, &month).await;
        // dave 没有套餐：他的流量不能出现在任何套餐下。

        for (user, uplink, downlink) in [
            (&alice, 60, 40),
            (&bob, 300, 200),
            (&carol, 0, 0),
            (&dave, 999, 999),
        ] {
            traffic::accumulate_daily(
                pool,
                &today,
                "server-1",
                user,
                uplink,
                downlink,
                uplink + downlink,
            )
            .await
            .unwrap();
        }

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        let rows = body["package_split"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "无流量的套餐不进榜：{body}");
        assert_eq!(rows[0]["package_id"], month.id);
        assert_eq!(rows[0]["name"], "月卡");
        assert_eq!(rows[0]["users"], 1, "只有真正有流量的 bob：{body}");
        assert_eq!(rows[0]["traffic_7d"], 500);
        assert_eq!(rows[1]["package_id"], quarter.id);
        assert_eq!(rows[1]["users"], 1);
        assert_eq!(rows[1]["traffic_7d"], 100);

        // 不同套餐的排序按流量降序，而不是按创建顺序。
        assert!(rows[0]["traffic_7d"].as_i64() > rows[1]["traffic_7d"].as_i64());
    }

    /// 两张新卡都有 5 条上限：第 6 名之后的真实数据直接截断，不补 0。
    #[tokio::test]
    async fn overview_top_nodes_and_packages_are_capped_at_five() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let (server, _) = servers::create(pool, "cap", "10.0.0.9", "external")
            .await
            .unwrap();
        let today = time::business_date(repo::now());

        for index in 0..6 {
            let tag = format!("node-{index}");
            add_node(pool, &server.id, &tag, "vless").await;
            seed_node_traffic(pool, &today, &server.id, &tag, (index + 1) as i64 * 10, 0).await;

            let package = create_package(pool, &format!("套餐-{index}")).await;
            let user = add_user(pool, &format!("user-{index}")).await;
            bind_package(pool, &user, &package).await;
            let traffic = (6 - index) as u64 * 100;
            traffic::accumulate_daily(pool, &today, "server-1", &user, traffic, 0, traffic)
                .await
                .unwrap();
        }

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        let nodes = body["top_nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 5);
        let node_traffic: Vec<i64> = nodes
            .iter()
            .map(|row| row["traffic_7d"].as_i64().unwrap())
            .collect();
        assert_eq!(node_traffic, vec![60, 50, 40, 30, 20]);

        let packages = body["package_split"].as_array().unwrap();
        assert_eq!(packages.len(), 5);
        let package_traffic: Vec<i64> = packages
            .iter()
            .map(|row| row["traffic_7d"].as_i64().unwrap())
            .collect();
        assert_eq!(package_traffic, vec![600, 500, 400, 300, 200]);
        assert!(
            packages.iter().all(|row| row["users"] == 1),
            "每张卡都只有一个用户：{body}"
        );
    }

    #[tokio::test]
    async fn overview_days_defaults_to_seven_and_accepts_the_full_range() {
        let (app, _state, admin) = setup().await;
        let (status, body) = request(&app, Some(&admin), "/api/v1/overview").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["series"].as_array().unwrap().len(), 7);

        for (days, expected) in [("1", 1), ("90", 90)] {
            let uri = format!("/api/v1/overview?days={days}");
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {body}");
            assert_eq!(body["series"].as_array().unwrap().len(), expected);
        }

        // 重复 days：后写的赢（与改用原始 query pairs 解析前的行为一致）。
        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7&days=30").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["series"].as_array().unwrap().len(), 30);
    }

    #[tokio::test]
    async fn overview_rejects_out_of_range_or_non_numeric_days_with_400() {
        let (app, _state, admin) = setup().await;

        for days in ["0", "91", "-1", "abc", "7.5", ""] {
            let uri = format!("/api/v1/overview?days={days}");
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], "query.days_invalid", "{uri}: {body}");
            assert!(body["error"].as_str().unwrap().contains("days"));
        }
    }

    #[tokio::test]
    async fn overview_requires_admin() {
        let (app, state, _admin) = setup().await;

        let (status, body) = request(&app, None, "/api/v1/overview").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "body: {body}");

        let plain = users::create(
            &state.db.pool,
            users::NewUser {
                username: "plain".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (token, _) = sessions::create(&state.db.pool, &plain.id, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = request(&app, Some(&cookie), "/api/v1/overview").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "body: {body}");
    }

    // ---- 服务器筛选：`?server_ids=` ----
    //
    // 语义见 `docs/OVERVIEW-SERVER-FILTER.md`：服务器/流量相关字段只统计选中
    // 服务器；`global` 与 `chains` 是全局口径；空数组是「空结果」；非法 id 400。

    fn cache_header(headers: &HeaderMap) -> Option<&str> {
        headers
            .get("x-overview-cache")
            .and_then(|value| value.to_str().ok())
    }

    /// 两台各 100：筛一台得 100，筛两台得 200；scope 与 warnings 同时对上。
    #[tokio::test]
    async fn overview_server_ids_filter_traffic_and_scope() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let today = time::business_date(repo::now());

        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (jp, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        servers::mark_online(pool, &hk.id).await.unwrap();
        add_node(pool, &hk.id, "hk-vless", "vless").await;
        add_node(pool, &jp.id, "jp-vless", "vless").await;
        let alice = add_user(pool, "alice").await;
        let bob = add_user(pool, "bob").await;
        // 两台各 100（原始上下行合计 = weighted）。
        traffic::accumulate_daily(pool, &today, &hk.id, &alice, 40, 60, 100)
            .await
            .unwrap();
        traffic::accumulate_daily(pool, &today, &jp.id, &bob, 40, 60, 100)
            .await
            .unwrap();

        let uri = format!("/api/v1/overview?days=7&server_ids={}", hk.id);
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["server_ids"], json!([hk.id.clone()]));
        assert_eq!(body["scope"]["servers_matched"], 1);
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["global"], true);
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
        assert_eq!(body["kpi"]["traffic_today"], 100);
        assert_eq!(body["kpi"]["traffic_month"], 100);
        assert_eq!(body["kpi"]["servers_total"], 1);
        assert_eq!(body["kpi"]["servers_online"], 1);
        assert_eq!(body["top"].as_array().unwrap().len(), 1);
        assert_eq!(body["top"][0]["server_id"], hk.id);
        let last = body["series"].as_array().unwrap().last().unwrap();
        assert_eq!(last["uplink"], 40);
        assert_eq!(last["downlink"], 60);
        assert_eq!(last["weighted"], 100, "筛选后的 series 必须带计费口径");
        let top_users = body["top_users"].as_array().unwrap();
        assert_eq!(top_users.len(), 1, "日本上的 bob 不能进榜：{body}");
        assert_eq!(top_users[0]["username"], "alice");

        // 两台都选中：等于全站。
        let uri = format!("/api/v1/overview?days=7&server_ids={},{}", hk.id, jp.id);
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 2);
        assert_eq!(body["kpi"]["traffic_today"], 200);
        assert_eq!(body["kpi"]["servers_total"], 2);
        assert_eq!(body["top"].as_array().unwrap().len(), 2);

        // 同一组 id 换顺序 / 重复：规范化后结果相同（也是同一个缓存 key）。
        let uri = format!(
            "/api/v1/overview?days=7&server_ids={},{},{}",
            jp.id, hk.id, hk.id
        );
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 2);
        assert_eq!(body["kpi"]["traffic_today"], 200);

        // 重复参数与逗号分隔等价（两种写法合并）。
        let uri = format!(
            "/api/v1/overview?days=7&server_ids={}&server_ids={}",
            hk.id, jp.id
        );
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 2);
        assert_eq!(body["kpi"]["traffic_today"], 200);
    }

    /// 原始流量 ≠ 计费流量时：全站与按服务器筛选的 `series[].weighted`
    /// 都必须返回真正的计费口径（不再是 uplink+downlink）。旧客户端只读
    /// uplink/downlink 不受影响（纯增量字段）。
    #[tokio::test]
    async fn overview_series_carries_real_weighted_traffic_for_all_and_scoped_requests() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let today = time::business_date(repo::now());

        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (jp, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let alice = add_user(pool, "alice").await;
        let bob = add_user(pool, "bob").await;
        // 原始上下行 40+60=100，但计费口径分别是 250 与 90（倍率/规则不同）。
        traffic::accumulate_daily(pool, &today, &hk.id, &alice, 40, 60, 250)
            .await
            .unwrap();
        traffic::accumulate_daily(pool, &today, &jp.id, &bob, 40, 60, 90)
            .await
            .unwrap();

        // 全站旧路径：raw 仍是 raw，weighted 是真实计费（不是 raw 相加）。
        let (status, all) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "{all}");
        let last = all["series"].as_array().unwrap().last().unwrap();
        assert_eq!(last["uplink"], 80);
        assert_eq!(last["downlink"], 120);
        assert_eq!(last["weighted"], 340, "全站 weighted = 250 + 90");
        assert_eq!(all["kpi"]["traffic_today"], 340);

        // 筛选香港：raw 仍是 40/60，weighted 必须是 250 而不是 100。
        let uri = format!("/api/v1/overview?days=7&server_ids={}", hk.id);
        let (status, filtered) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "{filtered}");
        let last = filtered["series"].as_array().unwrap().last().unwrap();
        assert_eq!(last["uplink"], 40);
        assert_eq!(last["downlink"], 60);
        assert_eq!(last["weighted"], 250);
        assert_eq!(filtered["kpi"]["traffic_today"], 250);

        // 与 `/stats/traffic` 的 weighted 同口径。
        let (status, stats) = request(&app, Some(&admin), "/api/v1/stats/traffic?days=7").await;
        assert_eq!(status, StatusCode::OK, "{stats}");
        let stats_last = stats["days"].as_array().unwrap().last().unwrap();
        assert_eq!(stats_last["weighted"], 340);
        assert_eq!(stats_last["uplink"], 80);
        assert_eq!(stats_last["downlink"], 120);

        // 空筛选的补零系列也带 weighted: 0。
        let (status, empty) =
            request(&app, Some(&admin), "/api/v1/overview?days=7&server_ids=").await;
        assert_eq!(status, StatusCode::OK, "{empty}");
        for point in empty["series"].as_array().unwrap() {
            assert_eq!(point["weighted"], 0);
        }
    }

    /// 空数组 = 筛选后没有任何服务器：空结果 + warnings，但全局计数不变。
    #[tokio::test]
    async fn overview_server_ids_empty_array_returns_empty_result_and_keeps_globals() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let today = time::business_date(repo::now());
        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        add_node(pool, &hk.id, "hk-vless", "vless").await;
        let alice = add_user(pool, "alice").await;
        traffic::accumulate_daily(pool, &today, &hk.id, &alice, 40, 60, 100)
            .await
            .unwrap();
        let package = create_package(pool, "月卡").await;
        bind_package(pool, &alice, &package).await;

        let (_, all) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(all["kpi"]["traffic_today"], 100);
        assert_eq!(all["global"]["users_total"], 2, "admin + alice");
        assert_eq!(all["global"]["package_instances"], 1);
        assert_eq!(all["global"]["package_templates"], 1);

        let (status, body) =
            request(&app, Some(&admin), "/api/v1/overview?days=7&server_ids=").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(
            body["scope"]["filtered"], true,
            "空数组也要明确表达「筛选了」"
        );
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
        assert_eq!(body["kpi"]["traffic_today"], 0);
        assert_eq!(body["kpi"]["traffic_month"], 0);
        assert_eq!(body["kpi"]["servers_total"], 0);
        assert_eq!(body["kpi"]["servers_online"], 0);
        assert_eq!(body["kpi"]["nodes"], 0);
        assert!(body["top"].as_array().unwrap().is_empty());
        assert!(body["protocols"].as_array().unwrap().is_empty());
        assert!(body["protocol_series"].as_array().unwrap().is_empty());
        assert!(body["top_users"].as_array().unwrap().is_empty());
        assert!(body["top_nodes"].as_array().unwrap().is_empty());
        assert!(body["package_split"].as_array().unwrap().is_empty());
        let series = body["series"].as_array().unwrap();
        assert_eq!(series.len(), 7);
        assert!(
            series
                .iter()
                .all(|point| point["uplink"] == 0 && point["downlink"] == 0),
            "空筛选的日期仍然补齐、值为 0：{body}"
        );

        // 全局项与链路健康不受筛选影响。
        assert_eq!(body["global"], all["global"]);
        assert_eq!(body["chains"], all["chains"]);
    }

    /// 未知 id：忽略并计入 `warnings.unknown_ids`；全部未知时是空结果。
    #[tokio::test]
    async fn overview_server_ids_unknown_are_reported_and_ignored() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let today = time::business_date(repo::now());
        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let alice = add_user(pool, "alice").await;
        traffic::accumulate_daily(pool, &today, &hk.id, &alice, 40, 60, 100)
            .await
            .unwrap();
        let unknown = uuid::Uuid::new_v4().to_string();

        let uri = format!("/api/v1/overview?days=7&server_ids={},{}", hk.id, unknown);
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["server_ids"], json!([hk.id.clone()]));
        assert_eq!(body["scope"]["servers_matched"], 1);
        assert_eq!(
            body["warnings"]["unknown_ids"],
            json!([unknown.clone()]),
            "{body}"
        );
        assert_eq!(body["kpi"]["traffic_today"], 100);

        let uri = format!("/api/v1/overview?days=7&server_ids={unknown}");
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["warnings"]["unknown_ids"], json!([unknown]));
        assert_eq!(body["kpi"]["traffic_today"], 0);
        assert!(body["top"].as_array().unwrap().is_empty());
    }

    /// 非法 UUID → 400；个数超过上限也是 400（不要让 SQL 在运行时失败）。
    #[tokio::test]
    async fn overview_rejects_invalid_server_ids_with_400() {
        let (app, state, admin) = setup().await;
        let (hk, _) = servers::create(&state.db.pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();

        let mut cases = vec![
            "not-a-uuid".to_string(),
            "1".to_string(),
            "hk".to_string(),
            format!("{},zzz", hk.id),
        ];
        for raw in cases.drain(..) {
            let uri = format!("/api/v1/overview?server_ids={raw}");
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], "query.server_ids_invalid", "{uri}: {body}");
            assert!(body["params"]["value"].is_string(), "{uri}: {body}");
        }

        let many: Vec<String> = (0..=MAX_FILTER_SERVERS)
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        let uri = format!("/api/v1/overview?server_ids={}", many.join(","));
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
        assert_eq!(
            body["code"], "query.server_ids_too_many_get",
            "{uri}: {body}"
        );
        assert_eq!(body["params"]["limit"], 128, "{uri}: {body}");
        assert_eq!(body["params"]["actual"], 501, "{uri}: {body}");

        // 上限 +1 个相同 id：去重后只有一个筛选条件，不能因为原文长度 400。
        let repeated = vec![hk.id.clone(); MAX_FILTER_SERVERS + 1];
        let uri = format!("/api/v1/overview?server_ids={}", repeated.join(","));
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        assert_eq!(body["scope"]["servers_matched"], 1, "{uri}: {body}");
        assert_eq!(body["scope"]["server_ids"], json!([hk.id.clone()]));
    }

    /// GET 的 `server_ids` 上限必须是 Web 的 128（`SERVER_IDS_GET_LIMIT`）：
    /// 128 个成功；129 个直接 400 `query.server_ids_too_many_get` 并提示 POST
    /// （不整串拒绝，也不等反代 414）；POST JSON 仍支持到 500，501 才 400。
    /// 三个共用解析的接口（overview / server-health / chain-health）口径一致。
    #[tokio::test]
    async fn get_server_ids_limit_is_128_while_post_accepts_500() {
        let (app, _state, admin) = setup().await;
        let make_ids = |count: usize| -> Vec<String> {
            (0..count)
                .map(|_| uuid::Uuid::new_v4().to_string())
                .collect()
        };
        let endpoints = [
            ("/api/v1/overview?days=7", "server_ids"),
            (
                "/api/v1/overview/server-health?hours=1&bucket=3600",
                "server_ids",
            ),
            (
                "/api/v1/overview/chain-health?hours=1&bucket=900",
                "server_ids",
            ),
        ];

        let ids_128 = make_ids(MAX_GET_FILTER_SERVERS);
        let ids_129 = make_ids(MAX_GET_FILTER_SERVERS + 1);
        let ids_500 = make_ids(MAX_FILTER_SERVERS);
        let ids_501 = make_ids(MAX_FILTER_SERVERS + 1);
        for (base, param) in endpoints {
            // GET 128：接受。
            let uri = format!("{base}&{param}={}", ids_128.join(","));
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {body}");
            assert_eq!(body["scope"]["filtered"], true, "{uri}: {body}");
            assert_eq!(
                body["warnings"]["unknown_ids"].as_array().unwrap().len(),
                128,
                "{uri}: {body}"
            );

            // GET 129（legacy 与 compact 都一样）：明确 400 + limit/actual。
            let uri = format!("{base}&{param}={}", ids_129.join(","));
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(
                body["code"], "query.server_ids_too_many_get",
                "{uri}: {body}"
            );
            assert_eq!(body["params"]["limit"], 128, "{uri}: {body}");
            assert_eq!(body["params"]["actual"], 129, "{uri}: {body}");
            assert!(
                body["error"].as_str().unwrap().contains("POST"),
                "错误信息要提示改用 POST: {body}"
            );

            let compact_129 = encode_ids(&ids_129);
            let uri = format!("{base}&server_ids_b64u={compact_129}");
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(
                body["code"], "query.server_ids_too_many_get",
                "{uri}: {body}"
            );

            // POST JSON：129 与 500 都接受（不走请求行）。
            for (count, ids) in [(129_usize, &ids_129), (500, &ids_500)] {
                let (status, body) = send_json(
                    &app,
                    Some(&admin),
                    Method::POST,
                    base,
                    Some(json!({ "server_ids": ids })),
                )
                .await;
                assert_eq!(status, StatusCode::OK, "{base} post {count}: {body}");
                assert_eq!(body["scope"]["filtered"], true, "{base}: {body}");
                assert_eq!(
                    body["warnings"]["unknown_ids"].as_array().unwrap().len(),
                    count,
                    "{base} post {count}: {body}"
                );
            }

            // POST 超过 500（去重后）仍返回原有上限错误。
            let (status, body) = send_json(
                &app,
                Some(&admin),
                Method::POST,
                base,
                Some(json!({ "server_ids": ids_501 })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{base}: {body}");
            assert_eq!(body["code"], "query.server_ids_too_many", "{base}: {body}");
            assert_eq!(body["params"]["max"], 500, "{base}: {body}");
            assert_eq!(body["params"]["count"], 501, "{base}: {body}");
        }
    }

    /// 紧凑 base64url + POST JSON body 都接受 500 个 id；与 legacy 查询同语义。
    #[tokio::test]
    async fn overview_accepts_compact_and_post_server_ids() {
        let (app, _state, admin) = setup().await;
        let ids: Vec<String> = (0..MAX_FILTER_SERVERS)
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        let legacy = ids.join(",");
        let compact = encode_ids(&ids);
        assert_eq!(
            compact.len(),
            (ids.len() * 16 * 4).div_ceil(3),
            "base64url 无 padding 长度 = ceil(bytes*4/3)"
        );
        assert!(
            compact.len() + 32 < legacy.len(),
            "紧凑编码必须比 legacy 短：{} vs {}",
            compact.len(),
            legacy.len()
        );

        // GET 的 compact 仍受 128 上限约束；≤128 的 compact GET 正常。
        let compact_128 = encode_ids(&ids[..MAX_GET_FILTER_SERVERS]);
        let uri = format!("/api/v1/overview?days=7&server_ids_b64u={compact_128}");
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "compact 128: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            128
        );

        let uri = format!("/api/v1/overview?days=7&server_ids_b64u={compact}");
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "compact 500 GET: {body}");
        assert_eq!(body["code"], "query.server_ids_too_many_get");
        assert_eq!(body["params"]["limit"], 128);
        assert_eq!(body["params"]["actual"], 500);

        // POST body 的紧凑编码支持 500；compact 重复两次 + legacy 再带一个
        // 同样的 id，合并去重后仍是 500。
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids_b64u": compact })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "compact POST: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            500
        );

        let repeated_compact = encode_ids(&[ids[..].to_vec(), ids[..].to_vec()].concat());
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids": [ids[0]], "server_ids_b64u": repeated_compact })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "dedupe: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            500,
            "合并 legacy 与 compact 后应去重：{body}"
        );

        // 501 个去重后的 id 仍 400（compact 也不能通过 POST 绕过上限）；
        // GET 的 compact 超过 128 同样返回明确的 GET 上限错误。
        let mut too_many = ids.clone();
        too_many.push(uuid::Uuid::new_v4().to_string());
        let too_many_compact = encode_ids(&too_many);
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids_b64u": too_many_compact })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "query.server_ids_too_many");
        let uri = format!("/api/v1/overview?days=7&server_ids_b64u={too_many_compact}");
        let (status, body) = request(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "query.server_ids_too_many_get");
        assert_eq!(body["params"]["actual"], 501);

        // 非法紧凑编码 / 长度不是 16 的倍数 → 400。
        for bad in ["not-base64!!", "AAAA", "YWJjZA"] {
            let uri = format!("/api/v1/overview?days=7&server_ids_b64u={bad}");
            let (status, body) = request(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
            assert_eq!(body["code"], "query.server_ids_invalid", "{bad}: {body}");
        }

        // POST JSON body：500 个 id 不经过 URL；未知 id 照常 warnings。
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids": ids })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "post: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            500,
            "post: {body}"
        );

        // POST 显式空数组 = 筛选到空集，不是回落全站。
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids": [] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "post empty: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["kpi"]["servers_total"], 0);

        // POST body 里的非法 id 同样 400。
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview?days=7",
            Some(json!({ "server_ids": ["not-a-uuid"] })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "query.server_ids_invalid");

        // 服务器态势 / 链路时延共用同一份解析：POST 的 compact 与
        // legacy JSON 都接受 500。
        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview/server-health?hours=1",
            Some(json!({ "server_ids_b64u": compact })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "server-health compact: {body}");
        assert_eq!(body["scope"]["filtered"], true);

        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview/server-health?hours=1",
            Some(json!({ "server_ids": ids })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "server-health post: {body}");
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            500
        );

        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview/chain-health?hours=1",
            Some(json!({ "server_ids_b64u": compact })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "chain-health compact: {body}");
        assert_eq!(body["scope"]["filtered"], true);

        let (status, body) = send_json(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/overview/chain-health?hours=1",
            Some(json!({ "server_ids": ids })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "chain-health post: {body}");
        assert_eq!(
            body["warnings"]["unknown_ids"].as_array().unwrap().len(),
            500
        );
    }

    /// 浏览器统一 request() 会给 GET 也带 `Content-Type: application/json`：
    /// 空 body 必须按「没有 body」处理，不能因为 Option<Json> 尝试解析而 400。
    #[tokio::test]
    async fn overview_get_with_json_content_type_and_empty_body_is_accepted() {
        let (app, _state, admin) = setup().await;
        for uri in [
            "/api/v1/overview?days=7",
            "/api/v1/overview/server-health?hours=1",
            "/api/v1/overview/chain-health?hours=1",
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(uri)
                        .header(header::COOKIE, &admin)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
        }

        // 非空但非法的 JSON body 仍然 400，且是可翻译的 request.invalid_json。
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/overview?days=7")
                    .header(header::COOKIE, &admin)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "request.invalid_json");
    }

    /// 非管理员 403（带筛选参数也一样），未登录 401。
    #[tokio::test]
    async fn overview_server_ids_requires_admin() {
        let (app, state, _admin) = setup().await;
        let (hk, _) = servers::create(&state.db.pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let uri = format!("/api/v1/overview?server_ids={}", hk.id);

        let plain = add_user(&state.db.pool, "plain").await;
        let (token, _) = sessions::create(&state.db.pool, &plain, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, body) = request(&app, Some(&cookie), &uri).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "body: {body}");

        let (status, body) = request(&app, None, &uri).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "body: {body}");
    }

    /// 缓存 key 必须包含 server_ids：先全量、再筛选不能拿到旧结果，
    /// 反过来筛选结果也不能污染全量请求。
    #[tokio::test]
    async fn overview_cache_is_keyed_by_server_ids() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let today = time::business_date(repo::now());
        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (jp, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let alice = add_user(pool, "alice").await;
        let bob = add_user(pool, "bob").await;
        traffic::accumulate_daily(pool, &today, &hk.id, &alice, 40, 60, 100)
            .await
            .unwrap();
        traffic::accumulate_daily(pool, &today, &jp.id, &bob, 40, 60, 100)
            .await
            .unwrap();

        let hk_uri = format!("/api/v1/overview?days=7&server_ids={}", hk.id);
        let jp_uri = format!("/api/v1/overview?days=7&server_ids={}", jp.id);

        let (_, headers, body) = request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(cache_header(&headers), Some("miss"));
        assert_eq!(body["kpi"]["traffic_today"], 200);

        // 先全量再筛选：必须 miss 并返回筛选后的 100。
        let (_, headers, body) = request_full(&app, Some(&admin), &hk_uri).await;
        assert_eq!(cache_header(&headers), Some("miss"), "筛选是另一个缓存 key");
        assert_eq!(body["kpi"]["traffic_today"], 100);

        // 回到全量：命中自己的 key，仍然是 200（没有被筛选结果覆盖）。
        let (_, headers, body) = request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(cache_header(&headers), Some("hit"));
        assert_eq!(
            body["kpi"]["traffic_today"], 200,
            "筛选结果不能串到全量请求"
        );

        // 再筛香港：命中自己的 key。
        let (_, headers, body) = request_full(&app, Some(&admin), &hk_uri).await;
        assert_eq!(cache_header(&headers), Some("hit"));
        assert_eq!(body["kpi"]["traffic_today"], 100);

        // 另一台是第三个 key。
        let (_, headers, body) = request_full(&app, Some(&admin), &jp_uri).await;
        assert_eq!(cache_header(&headers), Some("miss"));
        assert_eq!(body["kpi"]["traffic_today"], 100);
        let top = body["top"].as_array().unwrap();
        assert_eq!(top.len(), 1);
        assert_eq!(top[0]["server_id"], jp.id);
    }

    /// 空库不能 panic：数组为空、数字为 0，`series` 仍然补齐 7 天。
    #[tokio::test]
    async fn overview_is_safe_on_an_empty_database() {
        let (app, _state, admin) = setup().await;

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["kpi"]["servers_online"], 0);
        assert_eq!(body["kpi"]["servers_total"], 0);
        assert_eq!(body["kpi"]["nodes"], 0);
        assert_eq!(body["kpi"]["traffic_today"], 0);
        assert_eq!(body["kpi"]["traffic_month"], 0);
        assert_eq!(body["kpi"]["uptime_24h"], 0.0);
        assert_eq!(body["series"].as_array().unwrap().len(), 7);
        assert!(body["protocols"].as_array().unwrap().is_empty());
        assert!(body["protocol_series"].as_array().unwrap().is_empty());
        assert!(body["top"].as_array().unwrap().is_empty());
        assert!(body["top_users"].as_array().unwrap().is_empty());
        assert!(body["top_nodes"].as_array().unwrap().is_empty());
        assert!(body["package_split"].as_array().unwrap().is_empty());
        assert_eq!(body["chains"]["total"], 0);
        assert_eq!(body["chains"]["handshake_failures"], 0);
    }

    /// 这些表在概览里只读：接口不应写任何数据。
    #[tokio::test]
    async fn overview_is_read_only() {
        let (app, state, admin) = setup().await;
        let before = servers::list(&state.db.pool).await.unwrap().len();
        let before_users = users::count(&state.db.pool).await.unwrap();
        let before_nodes = nodes::count(&state.db.pool).await.unwrap();

        let (status, body) = request(&app, Some(&admin), "/api/v1/overview").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");

        assert_eq!(servers::list(&state.db.pool).await.unwrap().len(), before);
        assert_eq!(users::count(&state.db.pool).await.unwrap(), before_users);
        assert_eq!(nodes::count(&state.db.pool).await.unwrap(), before_nodes);
    }

    const TEST_CERT_PEM: &str = include_str!("../../../domain/tests/fixtures/test-cert.pem");
    const TEST_KEY_PEM: &str = include_str!("../../../domain/tests/fixtures/test-key.pem");
    const EXPIRED_CERT_PEM: &str =
        include_str!("../../../domain/tests/fixtures/test-expired-cert.pem");
    const EXPIRED_KEY_PEM: &str =
        include_str!("../../../domain/tests/fixtures/test-expired-key.pem");

    async fn set_capabilities(
        pool: &sqlx::SqlitePool,
        server_id: &str,
        realm_transport: Option<bool>,
        nftables_available: Option<bool>,
    ) {
        servers::update_health(
            pool,
            server_id,
            "0.8.0",
            &servers::HealthSnapshot {
                realm_transport,
                nftables_available,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn add_certificate(
        pool: &sqlx::SqlitePool,
        name: &str,
        cert_pem: &str,
        key_pem: &str,
        not_after: i64,
    ) -> String {
        repo::certificates::create(
            pool,
            repo::certificates::NewCertificate {
                name: name.into(),
                domains: vec!["example.com".into()],
                cert_pem: cert_pem.into(),
                key_pem: key_pem.into(),
                not_before: 1_577_836_800,
                not_after,
            },
        )
        .await
        .unwrap()
        .id
    }

    fn one_group(
        server_id: &str,
        listen_port: i64,
        cert_id: Option<String>,
    ) -> Vec<repo::chains::NewChainGroup> {
        vec![repo::chains::NewChainGroup {
            name: None,
            strategy: "round_robin".into(),
            cert_id,
            public_port: None,
            use_internal_address: false,
            members: vec![repo::chains::NewChainGroupMember {
                server_id: server_id.into(),
                listen_port,
                priority: 0,
                weight: 1,
            }],
        }]
    }

    /// 概览的 `chains.blocked` 必须与链列表里带 `blocked_reason` 的条数逐一对齐。
    ///
    /// 三种容易分叉的情况各造一次：证书过期、nftables 能力不足、`listening = 0`。
    /// 前两者是配置层面的 blocked，两处都应计数；`listening = 0` 是运行态健康，
    /// 两处都不应计入（旧概览 SQL 会把它算成 blocked，这正是本次修掉的偏差）。
    #[tokio::test]
    async fn overview_blocked_matches_chain_list_for_cert_capability_and_listen_failure() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        async fn counts(app: &Router, cookie: &str) -> (i64, usize) {
            let (status, overview) = request(app, Some(cookie), "/api/v1/overview?days=7").await;
            assert_eq!(status, StatusCode::OK, "overview: {overview}");
            let (status, list) = request(app, Some(cookie), "/api/v1/chains").await;
            assert_eq!(status, StatusCode::OK, "chains: {list}");
            let blocked_items = list["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item.get("blocked_reason").is_some())
                .count();
            (
                overview["chains"]["blocked"].as_i64().unwrap(),
                blocked_items,
            )
        }

        // 无链：两处都为 0，且不能因为空表出错。
        assert_eq!(counts(&app, &admin).await, (0, 0), "无链时应为 0");

        let (a, _) = servers::create(pool, "a", "10.0.0.1", "external")
            .await
            .unwrap();
        let (b, _) = servers::create(pool, "b", "10.0.0.2", "external")
            .await
            .unwrap();
        let (c, _) = servers::create(pool, "c", "10.0.0.3", "external")
            .await
            .unwrap();
        set_capabilities(pool, &a.id, Some(true), Some(true)).await;
        set_capabilities(pool, &b.id, Some(true), Some(true)).await;
        set_capabilities(pool, &c.id, Some(false), Some(false)).await;

        // 仅仅 listening=0 的明文链：运行态不健康，但不是配置层面的 blocked。
        let plain = repo::chains::create(
            pool,
            repo::chains::NewChain {
                name: "listen-failed".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: one_group(&a.id, 9001, None),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        repo::forwards::save_status(
            pool,
            &a.id,
            &[repo::forwards::NewForwardStatus {
                forward_id: pierwave_domain::chains::forward_id(&plain.chain.id, 0, &a.id, 1),
                listening: false,
                error: "监听 9001 失败".into(),
                target_ok: None,
                target_error: None,
                targets: Vec::new(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await
        .unwrap();
        assert_eq!(
            counts(&app, &admin).await,
            (0, 0),
            "listening=0 不应被算进 blocked（概览与列表都不算）"
        );

        // 证书过期：整链无法下发，两处都计 1。
        let expired_cert = add_certificate(
            pool,
            "expired",
            EXPIRED_CERT_PEM,
            EXPIRED_KEY_PEM,
            1_609_459_200,
        )
        .await;
        let expired = repo::chains::create(
            pool,
            repo::chains::NewChain {
                name: "expired-cert".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "tls".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: a.id.clone(),
                            listen_port: 9006,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: Some(expired_cert.clone()),
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: b.id.clone(),
                            listen_port: 9007,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            counts(&app, &admin).await,
            (1, 1),
            "过期证书：概览计数与链列表 blocked 条数必须一致"
        );

        // nftables 能力不足：整链无法下发，两处都计 2。
        let nft = repo::chains::create(
            pool,
            repo::chains::NewChain {
                name: "nft-capability".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "nftables".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: one_group(&c.id, 9003, None),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let (overview_blocked, list_blocked) = counts(&app, &admin).await;
        assert_eq!(
            (overview_blocked, list_blocked),
            (2, 2),
            "过期证书 + 能力不足：两处都计 2，listening=0 不额外计入"
        );

        // 证书有效且能力满足的加密链：不进 blocked，两处计数都不变。
        let valid_cert =
            add_certificate(pool, "valid", TEST_CERT_PEM, TEST_KEY_PEM, 2_109_208_713).await;
        repo::chains::create(
            pool,
            repo::chains::NewChain {
                name: "healthy-tls".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "tls".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: a.id.clone(),
                            listen_port: 9004,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: Some(valid_cert),
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: b.id.clone(),
                            listen_port: 9005,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            counts(&app, &admin).await,
            (2, 2),
            "证书有效的加密链不应被计入 blocked"
        );

        // 两种 blocked 原因也要保持原样（文案/错误码属于验收过的契约）。
        let (_, list) = request(&app, Some(&admin), "/api/v1/chains").await;
        let items = list["items"].as_array().unwrap();
        let expired_view = items
            .iter()
            .find(|item| item["id"] == json!(expired.chain.id))
            .unwrap();
        assert_eq!(expired_view["blocked_code"], "chain.tls_cert_expired");
        assert!(expired_view["blocked_reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("已过期")));
        let nft_view = items
            .iter()
            .find(|item| item["id"] == json!(nft.chain.id))
            .unwrap();
        assert_eq!(nft_view["blocked_code"], "chain.nftables_unavailable");
        assert!(nft_view["blocked_reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("nft")));
    }

    /// 概览的 `chains.blocked` / `chains.degraded` 必须与 chain-health 的
    /// `status.kind` 逐条一致：同一批链（failover 部分离线 / 均衡类部分离线 /
    /// 整组离线）同时请求两个接口，按 `status.kind` 统计后对比概览计数。
    ///
    /// failover 部分离线链补了当前窗口的时延样本，所以 chain-health 是 `ok`
    /// 而不是 `no_samples`——否则这个用例只能证明「两个都降级」，证明不了
    /// 「首选可用就不该显示降级」。
    #[tokio::test]
    async fn overview_chain_counts_match_chain_health_status_kinds() {
        use pierwave_domain::chains::forward_id;

        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;

        async fn server(pool: &sqlx::SqlitePool, name: &str, address: &str) -> String {
            servers::create(pool, name, address, "external")
                .await
                .unwrap()
                .0
                .id
        }
        let hk = server(pool, "香港-01", "10.0.0.1").await;
        let tokyo_on = server(pool, "东京-01", "10.0.0.2").await;
        let tokyo_off = server(pool, "东京-02", "10.0.0.3").await;
        let osaka_on = server(pool, "大阪-01", "10.0.0.4").await;
        let osaka_off = server(pool, "大阪-02", "10.0.0.5").await;
        let dead1 = server(pool, "首尔-01", "10.0.0.6").await;
        let dead2 = server(pool, "首尔-02", "10.0.0.7").await;
        for id in [&hk, &tokyo_on, &osaka_on] {
            servers::mark_online(pool, id).await.unwrap();
        }
        for id in [&tokyo_off, &osaka_off, &dead1, &dead2] {
            servers::mark_offline(pool, id).await.unwrap();
        }

        async fn add_chain(
            pool: &sqlx::SqlitePool,
            name: &str,
            port_base: i64,
            groups: &[(&str, &[&str])],
        ) -> String {
            chain_repo::create(
                pool,
                chain_repo::NewChain {
                    name: name.into(),
                    target_host: "1.1.1.1".into(),
                    target_port: 443,
                    enabled: true,
                    engine: "native".into(),
                    protocol: "tcp".into(),
                    transport: "none".into(),
                    tunnel_security: "tls".into(),
                    groups: groups
                        .iter()
                        .enumerate()
                        .map(|(seq, (strategy, members))| chain_repo::NewChainGroup {
                            name: None,
                            strategy: (*strategy).into(),
                            cert_id: None,
                            public_port: None,
                            use_internal_address: false,
                            members: members
                                .iter()
                                .enumerate()
                                .map(|(priority, server_id)| chain_repo::NewChainGroupMember {
                                    server_id: (*server_id).into(),
                                    listen_port: port_base + seq as i64 * 10 + priority as i64,
                                    priority: priority as i64,
                                    weight: 1,
                                })
                                .collect(),
                        })
                        .collect(),
                    proxy_protocol: false,
                },
            )
            .await
            .unwrap()
            .chain
            .id
        }

        let failover = add_chain(
            pool,
            "主备部分离线",
            9101,
            &[
                ("round_robin", &[hk.as_str()]),
                ("failover", &[tokyo_off.as_str(), tokyo_on.as_str()]),
            ],
        )
        .await;
        let balanced = add_chain(
            pool,
            "均衡类部分离线",
            9201,
            &[
                ("round_robin", &[hk.as_str()]),
                ("round_robin", &[osaka_on.as_str(), osaka_off.as_str()]),
            ],
        )
        .await;
        let blocked = add_chain(
            pool,
            "整组离线",
            9301,
            &[
                ("round_robin", &[hk.as_str()]),
                ("failover", &[dead1.as_str(), dead2.as_str()]),
            ],
        )
        .await;

        // 当前窗口（hours=1 / bucket=900）的完整样本：failover 链首选在线，
        // 不能因为「有成员离线 + 缺样本」被判成 no_samples。
        let now = repo::now();
        let ts = now - now.rem_euclid(900) + 900 - 60;
        latency::record_sample(
            pool,
            ts,
            &hk,
            &forward_id(&failover, 0, &hk, 1),
            &tokyo_on,
            10,
        )
        .await
        .unwrap();
        latency::record_sample(
            pool,
            ts,
            &tokyo_on,
            &forward_id(&failover, 1, &tokyo_on, 2),
            "",
            5,
        )
        .await
        .unwrap();
        latency::record_sample(
            pool,
            ts,
            &hk,
            &forward_id(&balanced, 0, &hk, 1),
            &osaka_on,
            10,
        )
        .await
        .unwrap();
        latency::record_sample(
            pool,
            ts,
            &osaka_on,
            &forward_id(&balanced, 1, &osaka_on, 2),
            "",
            5,
        )
        .await
        .unwrap();

        let (status, overview) = request(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "overview: {overview}");
        let (status, health) = request(
            &app,
            Some(&admin),
            "/api/v1/overview/chain-health?hours=1&bucket=900",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "chain-health: {health}");

        let views = health["chains"].as_array().unwrap();
        assert_eq!(views.len(), 3);
        let kind_of = |id: &str| {
            views
                .iter()
                .find(|view| view["id"] == id)
                .map(|view| view["status"]["kind"].as_str().unwrap().to_string())
                .unwrap()
        };
        assert_eq!(kind_of(&failover), "ok", "首选在线 → 不该显示降级");
        assert_eq!(kind_of(&balanced), "degraded", "均衡类少一份容量");
        assert_eq!(kind_of(&blocked), "blocked", "整跳无在线成员");

        let blocked_count = views
            .iter()
            .filter(|view| view["status"]["kind"] == "blocked")
            .count() as i64;
        let degraded_count = views
            .iter()
            .filter(|view| view["status"]["kind"] == "degraded")
            .count() as i64;
        assert_eq!(
            overview["chains"]["total"].as_i64(),
            Some(views.len() as i64)
        );
        assert_eq!(
            overview["chains"]["blocked"].as_i64(),
            Some(blocked_count),
            "概览 blocked 与按 status.kind 统计必须一致：{overview}"
        );
        assert_eq!(
            overview["chains"]["degraded"].as_i64(),
            Some(degraded_count),
            "概览 degraded 与按 status.kind 统计必须一致：{overview}"
        );
    }

    /// 概览缓存是 TTL 语义：计费入账不参与 key，最多陈旧一个 TTL；
    /// 只有管理员动作（恢复备份等）调用 `clear()` 才立即失效。
    ///
    /// 非流量部分不经过缓存，因此这里只断言 `kpi.traffic_today` 与
    /// `X-Overview-Cache`，避免把两条路径混在一起。
    #[tokio::test]
    async fn overview_traffic_snapshot_is_ttl_cached_and_clear_invalidates_it() {
        let (app, state, admin) = setup_with("sqlite::memory:", Duration::from_secs(1)).await;
        let today = time::business_date(repo::now());

        let (status, headers, body) =
            request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss"),
            "第一次请求必须是冷查询"
        );
        assert_eq!(body["kpi"]["traffic_today"], 0);

        let (status, headers, body) =
            request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("hit"),
            "第二次请求必须命中缓存"
        );
        assert_eq!(
            headers
                .get(axum::http::header::VARY)
                .and_then(|value| value.to_str().ok()),
            Some("Cookie"),
            "响应必须带 Vary: Cookie"
        );

        // 计费入账只写账本/日汇总，不主动清缓存：TTL 内仍命中，数字是旧的。
        repo::traffic::accumulate_daily(&state.db.pool, &today, "server-1", "u-1", 10, 20, 30)
            .await
            .unwrap();
        let (status, headers, body) =
            request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("hit"),
            "TTL 内写流量不应让缓存失效"
        );
        assert_eq!(
            body["kpi"]["traffic_today"], 0,
            "TTL 内允许旧数字；账本本身已是 30"
        );

        // 管理员动作显式 clear：下一次请求立刻重建并看到新数字。
        state.overview_traffic.clear();
        let (status, headers, body) =
            request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss"),
            "clear 之后必须 miss"
        );
        assert_eq!(body["kpi"]["traffic_today"], 30);

        // TTL 过期后自动重建。
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        let (status, headers, body) =
            request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss"),
            "超过 TTL 必须 miss"
        );
        assert_eq!(body["kpi"]["traffic_today"], 30);

        // 不同 days 用不同的缓存 key，不能把 7 天的结果当成 90 天返回。
        let (_, headers, body) = request_full(&app, Some(&admin), "/api/v1/overview?days=90").await;
        assert_eq!(
            headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss"),
            "days 不同必须重建"
        );
        assert_eq!(body["series"].as_array().unwrap().len(), 90);
    }

    /// 真实写入场景：后台每 200ms 写一次 `traffic_daily`，同时连续请求概览 50 次。
    ///
    /// 旧策略把 `generation` 放进 key：每次写入代际都变，所以几乎每次都 miss。
    /// 新策略 key 只有 `days` + TTL：写入不失效，命中率应该 >= 80%。
    /// 请求间隔 250ms，整体跨过 12 秒 TTL，因此会包含至少一次正常的 TTL 重建。
    #[tokio::test]
    async fn overview_cache_holds_up_under_continuous_billing_writes() {
        let dir = std::env::temp_dir().join(format!(
            "pierwave-overview-cache-writes-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("db.sqlite");
        let db_url = format!("sqlite://{}?mode=rwc", db_path.display());
        let (app, state, admin) = setup_with(&db_url, OVERVIEW_TRAFFIC_CACHE_TTL).await;

        let stop = Arc::new(AtomicBool::new(false));
        let writer = tokio::spawn({
            let pool = state.db.pool.clone();
            let stop = stop.clone();
            let today = time::business_date(repo::now());
            async move {
                let mut writes = 0u64;
                while !stop.load(Ordering::SeqCst) {
                    traffic::accumulate_daily(&pool, &today, "server-1", "bench-writer", 1, 1, 2)
                        .await
                        .expect("后台写入 traffic_daily 失败");
                    writes += 1;
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                writes
            }
        });

        // 旧策略的缓存实例：完全相同的 lookup 逻辑，只是 key 带 generation。
        let legacy = OverviewTrafficCache::with_ttl(OVERVIEW_TRAFFIC_CACHE_TTL);
        let mut new_hits = 0u32;
        let mut legacy_hits = 0u32;

        for _ in 0..50 {
            let (status, headers, _) =
                request_full(&app, Some(&admin), "/api/v1/overview?days=7").await;
            assert_eq!(status, StatusCode::OK);
            if headers
                .get("x-overview-cache")
                .and_then(|value| value.to_str().ok())
                == Some("hit")
            {
                new_hits += 1;
            }

            let generation = repo::traffic_rollup::generation(&state.db.pool)
                .await
                .unwrap();
            if legacy.get_generation_keyed(7, generation).is_none() {
                let snapshot = repo::overview::traffic_snapshot(&state.db.pool, repo::now(), 7)
                    .await
                    .unwrap();
                legacy.put_generation_keyed(7, generation, snapshot);
            } else {
                legacy_hits += 1;
            }

            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        stop.store(true, Ordering::SeqCst);
        let writes = writer.await.unwrap();
        println!(
            "持续写入场景：后台写入 {writes} 次，TTL-only 命中 {new_hits}/50，\
             generation-keyed 命中 {legacy_hits}/50"
        );

        assert!(
            writes >= 20,
            "后台 200ms 写入在 12.5 秒内应至少 20 次，实际 {writes}"
        );
        assert!(
            new_hits >= 40,
            "TTL-only 缓存在持续写入下命中率应 >= 80%，实际 {new_hits}/50"
        );
        assert!(
            legacy_hits <= 2,
            "generation 作为 key 时持续写入下命中率应接近 0，实际 {legacy_hits}/50"
        );

        drop(app);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- 服务器态势：GET /api/v1/overview/server-health ----

    /// 一台服务器的样本：先写健康字段（`update_health` 会把状态置 online），
    /// 再按需要改成 offline，最后让采样器抄进 `server_samples`。
    async fn seed_health_sample(
        pool: &sqlx::SqlitePool,
        server_id: &str,
        ts: i64,
        online: bool,
        load1: f64,
        mem: (i64, i64),
        disk: (i64, i64),
    ) {
        servers::update_health(
            pool,
            server_id,
            "1.0.0",
            &servers::HealthSnapshot {
                load1,
                mem_used: mem.0,
                mem_total: mem.1,
                disk_used: disk.0,
                disk_total: disk.1,
                // 测试里的「在线采样」代表 xray 也正常；否则会被新的
                // 「服务异常」口径多算一台异常。
                xray_running: online,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        if online {
            servers::mark_online(pool, server_id).await.unwrap();
        } else {
            servers::mark_offline(pool, server_id).await.unwrap();
        }
        repo::server_samples::record_round(pool, ts).await.unwrap();
    }

    fn hour_before(now: i64, hours: i64) -> i64 {
        let current = now - now.rem_euclid(3600);
        current - hours * 3600
    }

    fn server_health_row<'a>(body: &'a Value, server_id: &str) -> &'a Value {
        body["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == json!(server_id))
            .unwrap_or_else(|| panic!("响应里没有服务器 {server_id}: {body}"))
    }

    fn approx(left: f64, right: f64) -> bool {
        (left - right).abs() < 1e-9
    }

    #[tokio::test]
    async fn server_health_empty_database_is_all_null_not_zero() {
        let (app, state, admin) = setup().await;

        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["hours"], 24);
        assert_eq!(body["bucket"], 3600);
        assert!(body["generated_at"].as_i64().unwrap() > 0);
        assert!(body["summary"]["online_ratio_24h"].is_null(), "{body}");
        assert!(body["summary"]["worst_disk_ratio"].is_null(), "{body}");
        assert_eq!(body["summary"]["abnormal_servers"], 0);
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "空库没有可筛选的服务器，无采样台数必须是 0：{body}"
        );
        assert!(body["servers"].as_array().unwrap().is_empty());
        assert_eq!(body["scope"]["filtered"], false);
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));

        // 有服务器但从未采样：buckets 仍然固定长度、全部 null。
        let (server, _) = servers::create(&state.db.pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=168&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            body["summary"]["servers_without_samples"], 1,
            "有服务器但从未采样时必须计 1 台无采样：{body}"
        );
        let rows = body["servers"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], server.id);
        assert_eq!(rows[0]["name"], "香港-01");
        assert!(rows[0]["online_ratio"].is_null());
        let buckets = rows[0]["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 168, "buckets 长度固定 = hours");
        assert!(
            buckets.iter().all(Value::is_null),
            "没有采样必须是 null，不能是 0"
        );
    }

    /// 当前资源来自最近一条原始采样（带 sampled_at / online），不是最后一个
    /// 小时桶的平均值；没有采样时 current 是 null。
    #[tokio::test]
    async fn server_health_current_carries_the_latest_sample_time() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let minute = repo::server_samples::align_ts(now);
        let (server, _) = servers::create(pool, "当前值-01", "10.0.0.1", "external")
            .await
            .unwrap();

        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=1&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert!(
            server_health_row(&body, &server.id)["current"].is_null(),
            "没有采样时 current 必须是 null，不能编造 0：{body}"
        );

        seed_health_sample(pool, &server.id, minute - 120, true, 1.5, (2, 10), (3, 10)).await;
        seed_health_sample(pool, &server.id, minute, true, 2.5, (5, 10), (6, 10)).await;

        // 用不同 bucket 避免命中上一请求的 30 秒响应缓存。
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=1&bucket=900",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let row = server_health_row(&body, &server.id);
        assert_eq!(row["current"]["load1"], json!(2.5));
        assert_eq!(row["current"]["mem_used"], 5);
        assert_eq!(row["current"]["mem_total"], 10);
        assert_eq!(row["current"]["disk_used"], 6);
        assert_eq!(row["current"]["disk_total"], 10);
        assert_eq!(row["current"]["sampled_at"], json!(minute));
        assert_eq!(row["current"]["online"], true);
        // 最后一个桶仍然是样本平均，不能当“当前值”用。
        assert!(body["generated_at"].as_i64().unwrap() >= minute);
    }

    #[tokio::test]
    async fn server_health_aggregates_partial_samples_and_applies_the_online_threshold() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (server, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();

        // 上一个小时：1 在线 + 1 离线 = 0.5，平局算在线。
        let tie_hour = hour_before(now, 2);
        seed_health_sample(
            pool,
            &server.id,
            tie_hour + 300,
            true,
            1.0,
            (50, 100),
            (20, 100),
        )
        .await;
        seed_health_sample(
            pool,
            &server.id,
            tie_hour + 600,
            false,
            3.0,
            (25, 100),
            (40, 100),
        )
        .await;
        // 当前小时之前一小时：1 在线 + 2 离线 = 0.333，判离线。
        let down_hour = hour_before(now, 1);
        seed_health_sample(
            pool,
            &server.id,
            down_hour + 300,
            true,
            2.0,
            (30, 100),
            (60, 100),
        )
        .await;
        seed_health_sample(
            pool,
            &server.id,
            down_hour + 600,
            false,
            2.0,
            (0, 0),
            (0, 0),
        )
        .await;
        seed_health_sample(
            pool,
            &server.id,
            down_hour + 900,
            false,
            2.0,
            (40, 100),
            (80, 100),
        )
        .await;

        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let row = &body["servers"][0];
        let buckets = row["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 24);

        // 当前小时（最后一项）没有采样 = null；我们种的是倒数第 3、2 项。
        assert!(buckets[23].is_null(), "{body}");
        let tie = &buckets[21];
        assert_eq!(tie["online"], true, "0.5 平局算在线：{body}");
        assert_eq!(tie["samples"], 2, "{body}");
        assert!(approx(tie["online_ratio"].as_f64().unwrap(), 0.5), "{body}");
        assert!((tie["load1"].as_f64().unwrap() - 2.0).abs() < 1e-9);
        assert!((tie["mem_ratio"].as_f64().unwrap() - 0.375).abs() < 1e-9);
        assert!((tie["disk_ratio"].as_f64().unwrap() - 0.30).abs() < 1e-9);

        let down = &buckets[22];
        assert_eq!(down["online"], false, "1/3 在线必须判离线：{body}");
        assert_eq!(down["samples"], 3, "{body}");
        assert!(
            approx(down["online_ratio"].as_f64().unwrap(), 1.0 / 3.0),
            "桶的真实比例不能被多数判定覆盖：{body}"
        );
        assert!(
            (down["mem_ratio"].as_f64().unwrap() - 0.35).abs() < 1e-9,
            "分母为 0 的采样不参与平均：{body}"
        );

        // 窗口可用率 = 2 在线 / 5 采样。
        assert!((row["online_ratio"].as_f64().unwrap() - 0.4).abs() < 1e-9);
        assert!((body["summary"]["online_ratio_24h"].as_f64().unwrap() - 0.4).abs() < 1e-9);
        assert_eq!(
            body["summary"]["abnormal_servers"], 1,
            "可用率 40% < 90%，必须计入异常"
        );
        assert!((body["summary"]["worst_disk_ratio"].as_f64().unwrap() - 0.8).abs() < 1e-9);

        // hours=168 时同一批样本落在固定 168 项数组的末尾三格。
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=168&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let buckets = body["servers"][0]["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 168);
        assert_eq!(buckets[165]["online"], true);
        assert_eq!(buckets[166]["online"], false);
        assert!(buckets[167].is_null());
    }

    #[tokio::test]
    async fn server_health_bucket_length_follows_hours_and_bucket_width() {
        let (app, state, admin) = setup().await;
        servers::create(&state.db.pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();

        for (hours, bucket, expected) in [
            (24, 3600, 24),
            (168, 3600, 168),
            (168, 86_400, 7),
            (1, 1800, 2),
            (1, 300, 12),
        ] {
            let uri = format!("/api/v1/overview/server-health?hours={hours}&bucket={bucket}");
            let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {body}");
            assert_eq!(body["hours"], hours, "{uri}");
            assert_eq!(body["bucket"], bucket, "{uri}");
            let buckets = body["servers"][0]["buckets"].as_array().unwrap();
            assert_eq!(
                buckets.len(),
                expected,
                "{uri}: buckets 长度 = hours*3600/bucket"
            );
            assert!(
                buckets.iter().all(Value::is_null),
                "{uri}: 没有采样必须为 null"
            );
        }
    }

    #[tokio::test]
    async fn server_health_rejects_out_of_range_parameters_with_400() {
        let (app, _state, admin) = setup().await;

        for (query, code) in [
            ("hours=0", "query.server_health_hours_invalid"),
            ("hours=169", "query.server_health_hours_invalid"),
            ("hours=-1", "query.server_health_hours_invalid"),
            ("hours=abc", "query.server_health_hours_invalid"),
            ("hours=1.5", "query.server_health_hours_invalid"),
            ("bucket=0", "query.server_health_bucket_invalid"),
            ("bucket=123", "query.server_health_bucket_invalid"),
            ("bucket=90000", "query.server_health_bucket_invalid"),
            // 7200 不能整除 1 小时的窗口。
            ("hours=1&bucket=7200", "query.server_health_bucket_invalid"),
            ("hours=24&bucket=abc", "query.server_health_bucket_invalid"),
            (
                "summary_only=yes",
                "query.server_health_summary_only_invalid",
            ),
            ("summary_only=2", "query.server_health_summary_only_invalid"),
            ("summary_only=", "query.server_health_summary_only_invalid"),
        ] {
            let uri = format!("/api/v1/overview/server-health?{query}");
            let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert_eq!(body["code"], code, "{uri}: {body}");
        }
    }

    #[tokio::test]
    async fn server_health_requires_admin() {
        let (app, state, _admin) = setup().await;

        let (status, _, body) = request_full(&app, None, "/api/v1/overview/server-health").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "body: {body}");

        let plain = add_user(&state.db.pool, "plain").await;
        let (token, _) = sessions::create(&state.db.pool, &plain, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, _, body) = request_full(
            &app,
            Some(&cookie),
            "/api/v1/overview/server-health?hours=24",
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "body: {body}");
    }

    #[tokio::test]
    async fn server_health_is_cached_for_30_seconds_per_parameter_pair() {
        let (app, state, admin) = setup().await;

        let (status, headers, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss")
        );
        assert_eq!(
            headers
                .get(header::VARY)
                .and_then(|value| value.to_str().ok()),
            Some("Cookie")
        );

        // 同参数第二次必须命中；缓存的是整份 body，连 generated_at 都一致。
        let (status, headers, cached) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok()),
            Some("hit")
        );
        assert_eq!(cached, body);

        // 不同 hours 是不同的 key，必须重新聚合。
        let (status, headers, _) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=168&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss")
        );

        assert_eq!(state.server_health.stats(), (1, 2), "1 次命中、2 次未命中");
    }

    /// 桶必须带真实样本权重：同一小时 7/12 在线 → `online_ratio ≈ 0.5833`、
    /// `samples = 12`、`online = true`（多数）。前端按 `Σ(ratio*samples)/Σsamples`
    /// 重算出的 24h 在线率必须与 `summary` 一致；0 样本的整桶仍是 null。
    #[tokio::test]
    async fn server_health_bucket_exposes_sample_weight_and_online_ratio() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (server, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let hour = hour_before(now, 1);
        // 12 个 5 分钟采样：前 7 个在线、后 5 个离线。
        for index in 0..12 {
            seed_health_sample(
                pool,
                &server.id,
                hour + index * 300,
                index < 7,
                1.0,
                (50, 100),
                (20, 100),
            )
            .await;
        }

        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let buckets = body["servers"][0]["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 24);
        // 当前小时（最后一项）没有采样 = 整桶 null，不是 online=false / 比例 0。
        assert!(buckets[23].is_null(), "0 样本的桶必须是 null：{body}");

        let weighted = &buckets[22];
        assert_eq!(weighted["samples"], 12, "{body}");
        assert!(
            approx(weighted["online_ratio"].as_f64().unwrap(), 7.0 / 12.0),
            "7/12 在线必须给出 0.5833，而不是 100%：{body}"
        );
        assert_eq!(weighted["online"], true, "7/12 多数在线：{body}");

        // 模拟前端：只遍历非 null 桶，按样本数加权。
        let mut samples = 0.0;
        let mut online = 0.0;
        for bucket in buckets {
            if bucket.is_null() {
                continue;
            }
            let count = bucket["samples"].as_f64().unwrap();
            samples += count;
            online += bucket["online_ratio"].as_f64().unwrap() * count;
        }
        let recomputed = online / samples;
        assert_eq!(samples, 12.0);
        assert!(approx(recomputed, 7.0 / 12.0), "{body}");
        assert!(approx(
            body["summary"]["online_ratio_24h"].as_f64().unwrap(),
            recomputed
        ));
        assert_eq!(body["servers"][0]["online_ratio"], json!(recomputed));
    }

    /// `server_ids` 与 `/api/v1/overview` 同语义：单台 / 多台只返回选中服务器，
    /// `summary` 按筛选集合**重算**（样本加权、异常台数、最坏磁盘）。
    #[tokio::test]
    async fn server_health_server_ids_filter_recomputes_summary() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        // A：10 条全在线（上一小时）；此时 B 还不存在，避免 record_round 给 B 写行。
        let hour_a = hour_before(now, 2);
        for index in 0..10 {
            seed_health_sample(
                pool,
                &a.id,
                hour_a + index * 300,
                true,
                1.0,
                (10, 100),
                (10, 100),
            )
            .await;
        }
        let (b, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        // B：10 条里 5 在线（上一小时）；record_round 同时给 A 写 10 条在线行。
        let hour_b = hour_before(now, 1);
        for index in 0..10 {
            seed_health_sample(
                pool,
                &b.id,
                hour_b + index * 300,
                index < 5,
                2.0,
                (20, 100),
                (95, 100),
            )
            .await;
        }

        // 全站：A 20/20 + B 5/10 = 25/30；B 可用率 50% 且磁盘 95% → 1 台异常。
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["filtered"], false, "{body}");
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
        assert_eq!(body["servers"].as_array().unwrap().len(), 2);
        assert!(
            approx(
                body["summary"]["online_ratio_24h"].as_f64().unwrap(),
                25.0 / 30.0
            ),
            "全站 24h 必须按样本加权：{body}"
        );
        assert_eq!(body["summary"]["abnormal_servers"], 1);
        assert!(approx(
            body["summary"]["worst_disk_ratio"].as_f64().unwrap(),
            0.95
        ));
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "A、B 在 24h 内都有采样：{body}"
        );
        // 每台服务器下发真实当前状态，不让前端从历史桶推断。
        let a_row = server_health_row(&body, &a.id);
        let b_row = server_health_row(&body, &b.id);
        assert_eq!(a_row["status"], "online");
        assert_eq!(a_row["online"], true);
        assert_eq!(b_row["status"], "offline");
        assert_eq!(b_row["online"], false);
        assert!(approx(a_row["online_ratio"].as_f64().unwrap(), 1.0));
        assert!(approx(b_row["online_ratio"].as_f64().unwrap(), 0.5));

        // 只筛 A：B 的采样不能进入任何数字。
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            a.id
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["server_ids"], json!([a.id.clone()]));
        assert_eq!(body["scope"]["servers_matched"], 1);
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);
        assert_eq!(body["servers"][0]["id"], a.id);
        assert!(approx(
            body["summary"]["online_ratio_24h"].as_f64().unwrap(),
            1.0
        ));
        assert_eq!(
            body["summary"]["abnormal_servers"], 0,
            "只筛 A 时 B 的异常不能算进来：{body}"
        );
        assert!(approx(
            body["summary"]["worst_disk_ratio"].as_f64().unwrap(),
            0.10
        ));
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "只筛 A：A 有采样：{body}"
        );

        // 只筛 B：手动加权 = 5/10。
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            b.id
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);
        assert!(approx(
            body["summary"]["online_ratio_24h"].as_f64().unwrap(),
            0.5
        ));
        assert_eq!(body["summary"]["abnormal_servers"], 1);
        assert!(approx(
            body["summary"]["worst_disk_ratio"].as_f64().unwrap(),
            0.95
        ));
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "只筛 B：B 离线但 24h 内有采样，不算无采样：{body}"
        );

        // 两台都选 = 全站；scope 记录命中的两台（排序、去重）。
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{},{}",
            b.id, a.id, a.id
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["servers"].as_array().unwrap().len(), 2);
        let mut expected_ids = vec![a.id.clone(), b.id.clone()];
        expected_ids.sort();
        assert_eq!(body["scope"]["server_ids"], json!(expected_ids));
        assert!(approx(
            body["summary"]["online_ratio_24h"].as_f64().unwrap(),
            25.0 / 30.0
        ));
        assert_eq!(body["summary"]["servers_without_samples"], 0);
    }

    /// `summary.servers_without_samples`：筛选后服务器集合里最近 24h 没有任何
    /// 采样的台数。离线但 24h 内有采样不算；空集 / 空库为 0；普通与
    /// `summary_only` 两条路径一致。
    #[tokio::test]
    async fn server_health_servers_without_samples_counted_over_filtered_scope() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();

        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (b, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let hour = hour_before(now, 1);
        // A 在线采样；B 离线但 24h 内仍有采样。
        seed_health_sample(pool, &a.id, hour + 300, true, 1.0, (10, 100), (10, 100)).await;
        seed_health_sample(pool, &b.id, hour + 600, false, 2.0, (20, 100), (20, 100)).await;
        // `record_round` 会给库里每一台服务器写行，所以「无采样」的服务器必须
        // 在最后一次采样之后再建。
        let (c, _) = servers::create(pool, "新加坡-01", "10.0.0.3", "external")
            .await
            .unwrap();
        let (_d, _) = servers::create(pool, "美国-01", "10.0.0.4", "external")
            .await
            .unwrap();

        // 全站：A、B 有采样，C、D 没有 → 2。
        let full_uri = "/api/v1/overview/server-health?hours=24&bucket=3600";
        let (status, _, full) = request_full(&app, Some(&admin), full_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {full}");
        assert_eq!(full["scope"]["filtered"], false);
        assert_eq!(full["servers"].as_array().unwrap().len(), 4);
        assert_eq!(
            full["summary"]["servers_without_samples"], 2,
            "A、B 有采样，C、D 没有：{full}"
        );
        // 新字段不能改变原有汇总口径：A 的 2 条在线 + B 的 2 条离线 = 0.5。
        assert!(approx(
            full["summary"]["online_ratio_24h"].as_f64().unwrap(),
            0.5
        ));
        assert_eq!(full["summary"]["abnormal_servers"], 1);

        // summary_only 与全量路径的 summary 逐字段一致（含无采样台数）。
        let summary_uri = format!("{full_uri}&summary_only=1");
        let (status, _, summary) = request_full(&app, Some(&admin), &summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {summary}");
        assert_eq!(summary["summary"], full["summary"]);
        assert_eq!(summary["summary"]["servers_without_samples"], 2);
        assert!(summary["servers"].as_array().unwrap().is_empty());

        // A + C：A 有采样、C 没有 → 1（全站的 D 不能算进来）。
        let ac_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{}",
            a.id, c.id
        );
        let (status, _, ac) = request_full(&app, Some(&admin), &ac_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {ac}");
        assert_eq!(ac["scope"]["servers_matched"], 2);
        assert_eq!(ac["summary"]["servers_without_samples"], 1, "{ac}");
        assert!(approx(
            ac["summary"]["online_ratio_24h"].as_f64().unwrap(),
            1.0
        ));
        let ac_summary_uri = format!("{ac_uri}&summary_only=1");
        let (status, _, ac_summary) = request_full(&app, Some(&admin), &ac_summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {ac_summary}");
        assert_eq!(ac_summary["summary"], ac["summary"]);
        assert_eq!(ac_summary["summary"]["servers_without_samples"], 1);

        // 只筛有采样的服务器：A 在线，B 离线但 24h 内有采样 → 都是 0。
        for id in [&a.id, &b.id] {
            let uri =
                format!("/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={id}");
            let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::OK, "body: {body}");
            assert_eq!(
                body["summary"]["servers_without_samples"], 0,
                "离线但 24h 内仍有采样的服务器不算无采样：{body}"
            );
        }

        // 只筛无采样的 C：1 台，24h 可用率是 null 而不是 0。
        let c_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            c.id
        );
        let (status, _, c_body) = request_full(&app, Some(&admin), &c_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {c_body}");
        assert_eq!(c_body["summary"]["servers_without_samples"], 1, "{c_body}");
        assert!(c_body["summary"]["online_ratio_24h"].is_null(), "{c_body}");

        // 空数组 = 空筛选 → 0，不是全站的 2。
        let (status, _, empty) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids=",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {empty}");
        assert_eq!(empty["scope"]["servers_matched"], 0);
        assert_eq!(empty["summary"]["servers_without_samples"], 0, "{empty}");

        // 已知 A + 未知 id：未知 id 不进分母，筛选集合只有 A → 0。
        let unknown = uuid::Uuid::new_v4().to_string();
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{}",
            a.id, unknown
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 1);
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "未知 id 不算筛选集合里的服务器：{body}"
        );
    }

    /// 空数组 / 未知 / 非法 / 上限：语义与概览接口逐条对齐。
    #[tokio::test]
    async fn server_health_server_ids_edge_cases_match_overview_semantics() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (hk, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        seed_health_sample(
            pool,
            &hk.id,
            hour_before(now, 1) + 300,
            true,
            1.0,
            (10, 100),
            (10, 100),
        )
        .await;
        let unknown = uuid::Uuid::new_v4().to_string();

        // 空数组：筛选到空集 = 空结果，summary 是 null 而不是全站数字。
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids=",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
        assert!(body["servers"].as_array().unwrap().is_empty());
        assert!(body["summary"]["online_ratio_24h"].is_null(), "{body}");
        assert!(body["summary"]["worst_disk_ratio"].is_null(), "{body}");
        assert_eq!(body["summary"]["abnormal_servers"], 0);
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "空数组筛选到空集，无采样台数必须是 0：{body}"
        );

        // 未知 id：忽略并进 warnings；命中的那台照常返回。
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{unknown}",
            hk.id
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 1);
        assert_eq!(body["warnings"]["unknown_ids"], json!([unknown.clone()]));
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);
        assert!(approx(
            body["summary"]["online_ratio_24h"].as_f64().unwrap(),
            1.0
        ));
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "未知 id 被忽略，筛选集合只有有采样的 hk：{body}"
        );

        // 全部未知 = 空结果，但 warnings 保留请求里的未知 id。
        let uri =
            format!("/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={unknown}");
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["filtered"], true);
        assert_eq!(body["scope"]["servers_matched"], 0);
        assert!(body["servers"].as_array().unwrap().is_empty());
        assert!(body["summary"]["online_ratio_24h"].is_null(), "{body}");
        assert_eq!(
            body["summary"]["servers_without_samples"], 0,
            "全部未知 = 空集，无采样台数必须是 0：{body}"
        );
        assert_eq!(body["warnings"]["unknown_ids"], json!([unknown]));

        // 非法 id → 400。
        let (status, _, body) = request_full(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&server_ids=not-a-uuid",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body: {body}");
        assert_eq!(body["code"], "query.server_ids_invalid", "{body}");

        // 上限 +1 个不同 id → 400；上限 +1 个相同 id → 去重后只有一个，必须 200。
        let many: Vec<String> = (0..=MAX_FILTER_SERVERS)
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&server_ids={}",
            many.join(",")
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body: {body}");
        assert_eq!(body["code"], "query.server_ids_too_many_get", "{body}");
        assert_eq!(body["params"]["limit"], 128, "{body}");

        let repeated = vec![hk.id.clone(); MAX_FILTER_SERVERS + 1];
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&server_ids={}",
            repeated.join(",")
        );
        let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(body["scope"]["servers_matched"], 1, "{body}");
    }

    /// 服务器态势缓存 key 必须带 server_ids（含未知 id）：先全量后筛选、
    /// 先筛选后全量、不同未知 id 之间都不能复用彼此的响应。
    #[tokio::test]
    async fn server_health_cache_is_keyed_by_server_ids() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let (b, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let unknown = uuid::Uuid::new_v4().to_string();

        let all_uri = "/api/v1/overview/server-health?hours=24&bucket=3600";
        let a_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            a.id
        );
        let b_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            b.id
        );
        let a_unknown_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{}",
            a.id, unknown
        );
        // 空数组与「不传」必须是两个 key：前者是空结果，后者是全站。
        let empty_uri = "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids=";

        let cache_header = |headers: &HeaderMap| {
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        };

        // 先请求空筛选（miss，空结果），再请求全量（miss，2 台）：空数组不能
        // 复用全站条目，也不能把全站条目当成空结果。
        let (_, headers, body) = request_full(&app, Some(&admin), empty_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert!(body["servers"].as_array().unwrap().is_empty());

        let (_, headers, body) = request_full(&app, Some(&admin), all_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert_eq!(body["servers"].as_array().unwrap().len(), 2);

        // 空筛选再次请求命中自己的条目，仍然是空结果。
        let (_, headers, body) = request_full(&app, Some(&admin), empty_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));
        assert!(body["servers"].as_array().unwrap().is_empty());

        // 全量 → 筛 A：不同 key，必须 miss，且只返回 A。
        let (_, headers, body) = request_full(&app, Some(&admin), &a_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);
        assert_eq!(body["servers"][0]["id"], a.id);

        // 回到全量：命中自己的 key，仍是 2 台。
        let (_, headers, body) = request_full(&app, Some(&admin), all_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));
        assert_eq!(body["servers"].as_array().unwrap().len(), 2);

        // 再筛 A：命中自己的 key。
        let (_, headers, _) = request_full(&app, Some(&admin), &a_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));

        // B 是第三个 key。
        let (_, headers, body) = request_full(&app, Some(&admin), &b_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert_eq!(body["servers"][0]["id"], b.id);

        // 同一个 A 加未知 id 必须另起 key：warnings 随 body 缓存，不能吞掉。
        let (_, headers, body) = request_full(&app, Some(&admin), &a_unknown_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert_eq!(body["warnings"]["unknown_ids"], json!([unknown.clone()]));

        let (_, headers, cached) = request_full(&app, Some(&admin), &a_unknown_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));
        assert_eq!(cached["warnings"]["unknown_ids"], json!([unknown]));

        // 不带未知 id 的 A 仍然命中原来的条目，没被带 warning 的响应污染。
        let (_, headers, body) = request_full(&app, Some(&admin), &a_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));
    }

    /// B7：缓存 key 分开存「命中的」与「未知的」。同一个 id 从存在变成未知
    /// 必须 miss，否则会命中「它还存在」的旧响应（scope 里有它、没有警告）。
    #[tokio::test]
    async fn server_health_cache_distinguishes_matched_and_unknown_ids() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            a.id
        );

        let (status, headers, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss")
        );
        assert_eq!(body["scope"]["server_ids"], json!([a.id]));
        assert_eq!(body["warnings"]["unknown_ids"], json!([]));

        assert!(repo::servers::delete(pool, &a.id).await.unwrap());
        let (status, headers, body) = request_full(&app, Some(&admin), &uri).await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert_eq!(
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok()),
            Some("miss"),
            "「X 存在」与「X 未知」必须是不同 key"
        );
        assert_eq!(body["scope"]["server_ids"], json!([]));
        assert_eq!(body["warnings"]["unknown_ids"], json!([a.id]));
    }

    /// `summary_only=1`：不返回 buckets，但 `summary` / `scope` / `warnings` 与
    /// 同一筛选集合的普通请求逐字段一致；筛选、空集、未知 id 全部同语义。
    #[tokio::test]
    async fn server_health_summary_only_matches_normal_summary_without_buckets() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        let hour_a = hour_before(now, 2);
        for index in 0..10 {
            seed_health_sample(
                pool,
                &a.id,
                hour_a + index * 300,
                true,
                1.0,
                (10, 100),
                (10, 100),
            )
            .await;
        }
        let (b, _) = servers::create(pool, "日本-01", "10.0.0.2", "external")
            .await
            .unwrap();
        let hour_b = hour_before(now, 1);
        for index in 0..10 {
            seed_health_sample(
                pool,
                &b.id,
                hour_b + index * 300,
                index < 5,
                2.0,
                (20, 100),
                (95, 100),
            )
            .await;
        }

        let normal_uri = "/api/v1/overview/server-health?hours=24&bucket=3600";
        let summary_uri = "/api/v1/overview/server-health?hours=24&bucket=3600&summary_only=1";
        let (status, _, normal) = request_full(&app, Some(&admin), normal_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {normal}");
        let (status, _, summary) = request_full(&app, Some(&admin), summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {summary}");

        assert_eq!(summary["summary"], normal["summary"]);
        assert_eq!(summary["scope"], normal["scope"]);
        assert_eq!(summary["warnings"], normal["warnings"]);
        assert_eq!(summary["hours"], 24);
        assert_eq!(summary["bucket"], 3600);
        assert_eq!(
            summary["servers"].as_array().unwrap().len(),
            0,
            "summary_only 不能带 buckets：{summary}"
        );
        assert_eq!(normal["servers"].as_array().unwrap().len(), 2);
        assert_eq!(
            normal["servers"][0]["buckets"].as_array().unwrap().len(),
            24
        );

        // 显式 `summary_only=0` / `false` 必须与默认行为一致（仍返回桶）。
        for off in ["0", "false"] {
            let uri = format!("{normal_uri}&summary_only={off}");
            let (status, _, body) = request_full(&app, Some(&admin), &uri).await;
            assert_eq!(status, StatusCode::OK, "body: {body}");
            assert_eq!(body["summary"], normal["summary"], "{uri}");
            assert_eq!(body["servers"].as_array().unwrap().len(), 2, "{uri}");
        }

        // 单台筛选：summary 口径必须与普通请求一致。
        let a_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            a.id
        );
        let a_summary_uri = format!("{a_uri}&summary_only=1");
        let (status, _, normal_a) = request_full(&app, Some(&admin), &a_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {normal_a}");
        let (status, _, summary_a) = request_full(&app, Some(&admin), &a_summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {summary_a}");
        assert_eq!(summary_a["summary"], normal_a["summary"]);
        assert_eq!(summary_a["scope"], normal_a["scope"]);
        assert_eq!(summary_a["scope"]["servers_matched"], 1);
        assert!(summary_a["servers"].as_array().unwrap().is_empty());
        assert!(approx(
            summary_a["summary"]["online_ratio_24h"].as_f64().unwrap(),
            1.0
        ));
        assert_eq!(
            summary_a["summary"]["servers_without_samples"], 0,
            "只筛 A 时 A 有采样：{summary_a}"
        );

        // 空集：summary 是 null / 0，不是全站数字。
        let empty_uri = "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids=";
        let empty_summary_uri = format!("{empty_uri}&summary_only=1");
        let (status, _, normal_empty) = request_full(&app, Some(&admin), empty_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {normal_empty}");
        let (status, _, summary_empty) = request_full(&app, Some(&admin), &empty_summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {summary_empty}");
        assert_eq!(summary_empty["summary"], normal_empty["summary"]);
        assert_eq!(summary_empty["scope"], normal_empty["scope"]);
        assert_eq!(summary_empty["scope"]["filtered"], true);
        assert_eq!(summary_empty["scope"]["servers_matched"], 0);
        assert!(summary_empty["servers"].as_array().unwrap().is_empty());
        assert!(
            summary_empty["summary"]["online_ratio_24h"].is_null(),
            "{summary_empty}"
        );
        assert!(
            summary_empty["summary"]["worst_disk_ratio"].is_null(),
            "{summary_empty}"
        );
        assert_eq!(summary_empty["summary"]["abnormal_servers"], 0);
        assert_eq!(
            summary_empty["summary"]["servers_without_samples"], 0,
            "空集时无采样台数必须是 0：{summary_empty}"
        );

        // 未知 id：忽略并进 warnings，与普通请求一致。
        let unknown = uuid::Uuid::new_v4().to_string();
        let unknown_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={},{}",
            a.id, unknown
        );
        let unknown_summary_uri = format!("{unknown_uri}&summary_only=1");
        let (status, _, normal_unknown) = request_full(&app, Some(&admin), &unknown_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {normal_unknown}");
        let (status, _, summary_unknown) =
            request_full(&app, Some(&admin), &unknown_summary_uri).await;
        assert_eq!(status, StatusCode::OK, "body: {summary_unknown}");
        assert_eq!(summary_unknown["warnings"], normal_unknown["warnings"]);
        assert_eq!(summary_unknown["warnings"]["unknown_ids"], json!([unknown]));
        assert_eq!(
            summary_unknown["scope"], normal_unknown["scope"],
            "未知 id 的 scope 也必须一致"
        );
    }

    /// 缓存 key 必须区分 `summary_only`：先全量后汇总、先汇总后全量都不能
    /// 复用对方的 body（否则 KPI 会拿到带 buckets 的旧响应）。
    #[tokio::test]
    async fn server_health_cache_is_keyed_by_summary_only() {
        let (app, state, admin) = setup().await;
        let pool = &state.db.pool;
        let now = repo::now();
        let (a, _) = servers::create(pool, "香港-01", "10.0.0.1", "external")
            .await
            .unwrap();
        seed_health_sample(
            pool,
            &a.id,
            hour_before(now, 1) + 300,
            true,
            1.0,
            (10, 100),
            (10, 100),
        )
        .await;

        let full_uri = format!(
            "/api/v1/overview/server-health?hours=24&bucket=3600&server_ids={}",
            a.id
        );
        let summary_uri = format!("{full_uri}&summary_only=1");
        let cache_header = |headers: &HeaderMap| {
            headers
                .get("x-server-health-cache")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        };

        let (_, headers, body) = request_full(&app, Some(&admin), &full_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("miss"));
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);

        let (_, headers, body) = request_full(&app, Some(&admin), &summary_uri).await;
        assert_eq!(
            cache_header(&headers).as_deref(),
            Some("miss"),
            "summary_only 不能命中全量桶的缓存"
        );
        assert!(body["servers"].as_array().unwrap().is_empty());

        let (_, headers, cached) = request_full(&app, Some(&admin), &summary_uri).await;
        assert_eq!(cache_header(&headers).as_deref(), Some("hit"));
        assert_eq!(cached["servers"], json!([]));

        let (_, headers, cached) = request_full(&app, Some(&admin), &full_uri).await;
        assert_eq!(
            cache_header(&headers).as_deref(),
            Some("hit"),
            "全量桶的缓存不能被 summary_only 覆盖"
        );
        assert_eq!(cached["servers"].as_array().unwrap().len(), 1);

        assert_eq!(state.server_health.stats(), (2, 2), "2 次命中、2 次未命中");
    }

    /// 总览「异常服务器」必须包含服务器列表口径的「服务异常」
    /// （Agent 在线但 xray_running=false），且普通 / summary_only 两条路径一致。
    #[tokio::test]
    async fn server_health_abnormal_count_matches_service_down_definition() {
        let (app, state, admin) = setup().await;
        let (down, _) = servers::create(&state.db.pool, "xray-down", "203.0.113.21", "external")
            .await
            .unwrap();
        let down_health = servers::HealthSnapshot {
            xray_running: false,
            ..Default::default()
        };
        servers::update_health(&state.db.pool, &down.id, "0.1.0", &down_health)
            .await
            .unwrap();
        let (healthy, _) = servers::create(&state.db.pool, "xray-up", "203.0.113.22", "external")
            .await
            .unwrap();
        let up_health = servers::HealthSnapshot {
            xray_running: true,
            ..Default::default()
        };
        servers::update_health(&state.db.pool, &healthy.id, "0.1.0", &up_health)
            .await
            .unwrap();

        let (status, body) = request(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600&summary_only=1",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["summary"]["abnormal_servers"], 1,
            "在线但 xray 没跑的服务器必须计入异常：{body}"
        );

        let (status, body) = request(
            &app,
            Some(&admin),
            "/api/v1/overview/server-health?hours=24&bucket=3600",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["summary"]["abnormal_servers"], 1,
            "普通路径与 summary_only 口径必须一致：{body}"
        );

        // 与服务器列表的 isServiceDown 判定对齐：online + xray_running=false。
        let down = servers::find_by_id(&state.db.pool, &down.id).await.unwrap();
        assert_eq!(down.status, "online");
        assert_eq!(down.xray_running, Some(false));
        let scored: Vec<_> = servers::list(&state.db.pool)
            .await
            .unwrap()
            .into_iter()
            .filter(|server| server.status == "online" && server.xray_running == Some(false))
            .collect();
        assert_eq!(scored.len(), 1, "服务器列表的「服务异常」只应命中这一台");
    }
}
