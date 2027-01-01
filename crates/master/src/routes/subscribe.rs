//! 公开订阅端点：`GET /api/v1/sub/{short_code}`。
//!
//! 短码不是密钥，但泄漏等于送人流量，所以这里只按短码精确匹配；
//! 用户不存在、被禁用、短码写错一律 404，不暴露「这个人存在」。

use std::collections::{HashMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, USER_AGENT};
use axum::http::{HeaderMap, HeaderName, HeaderValue};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use sqlx::SqlitePool;

use pierwave_domain::models::{aggregate_quota, NodeWithServer, Package, User};
use pierwave_domain::repo;
use pierwave_domain::subscribe::{self, SubContext, SubNode, TrafficInfo};
use pierwave_domain::subscription_template;
use pierwave_domain::user_agent as ua;
use pierwave_domain::xray;

use super::auth::ClientIp;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

#[derive(Deserialize)]
pub struct SubscribeQuery {
    /// `clash` / `uri`；缺省时按 UA 嗅探。
    pub target: Option<String>,
    /// 规则模板 id；缺省时用 `is_default = 1` 的模板。
    pub rule: Option<String>,
}

pub async fn get(
    State(state): State<AppState>,
    Path(short_code): Path<String>,
    Query(query): Query<SubscribeQuery>,
    headers: HeaderMap,
    ip: ClientIp,
) -> AppResult<Response> {
    // 不存在与禁用共用 404，避免枚举订阅短码。
    let Some(user) = repo::users::find_by_short_code(&state.db.pool, &short_code).await? else {
        return Err(AppError::not_found(
            "subscribe.not_found",
            None,
            "资源不存在",
        ));
    };
    // 禁用与不存在共用同一个 code：不能通过错误码枚举出「短码存在但被禁用」。
    if user.status != "active" {
        return Err(AppError::not_found(
            "subscribe.not_found",
            None,
            "资源不存在",
        ));
    }

    // 规则模板与节点无关，先解析：指定的模板不存在要 404，即使 target=uri 也一样。
    let effective_rules = rules_for(&state.db.pool, &user, query.rule.as_deref()).await?;

    let secret = crate::routes::settings::subscription_secret(&state).await?;
    let nodes = subscription_nodes(&state.db.pool, &user.id, &secret).await?;

    // 订阅模板：用户级 > 最近绑定了模板的生效套餐 > 无模板（硬编码分组）。
    // 模板不存在/组全空时 `plan` 为空，渲染层自动回落，输出与升级前一致。
    let template = repo::subscription_templates::resolve_for_user(
        &state.db.pool,
        &user.id,
        user.subscription_template_id.as_deref(),
    )
    .await?;
    let plan = template
        .as_ref()
        .map(|template| subscription_template::plan_groups(&template.groups, &nodes));
    if let Some(plan) = &plan {
        for warning in &plan.warnings {
            tracing::warn!(user = %user.id, warning = %warning, "订阅模板告警");
        }
    }

    let traffic = traffic_for(&state.db.pool, &user).await?;
    let ctx = SubContext {
        nodes: &nodes,
        user_label: &user.username,
        traffic: Some(traffic),
        rules: &effective_rules.rules,
        groups: plan.as_ref(),
    };

    let user_agent = headers
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok());
    let exporter =
        subscribe::select_exporter(query.target.as_deref(), user_agent).ok_or_else(|| {
            let target = query.target.as_deref().unwrap_or_default().trim();
            AppError::coded(
                "subscribe.format_unsupported",
                Some(json!({
                    "target": target,
                    "supported": subscribe::exporter_ids(),
                })),
                format!(
                    "不支持的订阅格式：{target}（当前支持：{}）",
                    subscribe::exporter_ids().join(" / ")
                ),
            )
        })?;
    let body = exporter.render(&ctx)?;

    // 只有真正渲染成功才记一条：404（短码不存在 / 禁用）、400（不支持的格式）
    // 与渲染失败都不算一次有效的订阅拉取。写日志失败只降级成 warn——用户已经
    // 该拿到配置了，不能因为旁路表异常把 200 变 500。
    let client = ua::Client::classify(user_agent);
    let target = exporter.id();
    let ip_text = ip.0.map(|addr| addr.to_ip_string());
    let stored_agent = ua::normalize(user_agent);
    let fetched_at = repo::now();
    match repo::subscription_fetches::record(
        &state.db.pool,
        repo::subscription_fetches::NewSubscriptionFetch {
            user_id: &user.id,
            short_code: &short_code,
            ip: ip_text.as_deref(),
            user_agent: stored_agent.as_deref(),
            client: client.as_str(),
            target,
            fetched_at,
        },
    )
    .await
    {
        Ok(is_new_client) => {
            if is_new_client {
                let ip = ip_text.as_deref().unwrap_or("unknown");
                crate::alerts::notify(
                    &state,
                    crate::alerts::AlertKind::SubscriptionNewClient,
                    &user.id,
                    "新客户端拉取订阅 / New client fetched the subscription",
                    &format!(
                        "用户 {} 首次使用客户端 {} 拉取订阅（IP：{ip}）/ \
                         User {} fetched the subscription with a new client {} (IP: {ip})",
                        user.username,
                        client.as_str(),
                        user.username,
                        client.as_str()
                    ),
                )
                .await;
            }
            // 泄露预警不只等用户打开门户：拉取记录写入后立刻按同一用户评估，
            // 疑似泄露按每日 dedupe_key 入队。失败只 warn，不影响订阅响应。
            super::me::check_leak_alert_after_fetch(&state, &user.id, fetched_at).await;
        }
        Err(error) => {
            tracing::warn!(
                user = %user.id,
                error = %error,
                "写订阅拉取日志失败（已忽略，不影响订阅）"
            );
        }
    }

    let mut response = body.into_response();
    let response_headers = response.headers_mut();
    response_headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(exporter.content_type()),
    );
    response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    if let Some(traffic) = &ctx.traffic {
        let userinfo = traffic.userinfo_header();
        if let Ok(value) = HeaderValue::from_str(&userinfo) {
            response_headers.insert(HeaderName::from_static("subscription-userinfo"), value);
        }
    }

    Ok(response)
}

/// 一次订阅渲染的节点选择结果。
///
/// `nodes` 是**真正会出现在订阅里**的节点，`unavailable` 是同一范围内
/// 但 `SubNode::from_node` 无法生成配置（缺 REALITY 公钥 / SS 密码 / 服务器地址等）
/// 的数量。管理端与用户端的 `summary.nodes` 必须复用这份结果，不能再按
/// 「enabled 且在范围内」自己数一遍。
pub(crate) struct RenderedSubscriptionNodes {
    /// 已去重、可直接渲染的节点。
    pub nodes: Vec<SubNode>,
    /// 与 [`Self::nodes`] 同序一一对应的库内节点行（不含配置，用于展示）。
    pub sources: Vec<NodeWithServer>,
    /// 范围内但无法生成配置的节点数。
    pub unavailable: usize,
}

/// 订阅里该用户可见的节点（含跨服务器重名去重）。
///
/// 抽出来给订阅端点和模板预览共用：预览必须与真实订阅看到同一批节点，
/// 否则管理员在预览里调好的分组到用户手上会缺节点。
pub(crate) async fn subscription_nodes(
    pool: &SqlitePool,
    user_id: &str,
    secret: &str,
) -> AppResult<Vec<SubNode>> {
    Ok(subscription_nodes_report(pool, user_id, secret)
        .await?
        .nodes)
}

/// 与 [`subscription_nodes`] 同一套过滤，但额外返回节点行与不可用计数。
///
/// `/me/summary` 用它回答「页面上有多少节点」：数字必须与订阅真实输出一致，
/// 不能再按 `eligible_node_ids_for_user` 的集合大小来数。
pub(crate) async fn subscription_nodes_report(
    pool: &SqlitePool,
    user_id: &str,
    secret: &str,
) -> AppResult<RenderedSubscriptionNodes> {
    // 没有可用套餐、或套餐范围里一个节点都没有的用户仍然 200，但 proxies 为空
    // （与「未绑定套餐」的 FAQ 语义一致）。可见节点集合直接复用下发配置的
    // `authorization::eligible_pairs`，套餐节点范围不会在订阅端再写一遍。
    let allowed = repo::authorization::eligible_node_ids_for_user(pool, user_id).await?;
    let credential_version = repo::users::subscription_credential_version(pool, user_id).await?;
    render_nodes(pool, &allowed, user_id, secret, credential_version, true).await
}

/// 管理员预览用的节点清单（按用户）：与真实订阅同一套授权范围，但**不**套用
/// 真实用户正在运行的 applied credential 快照。预览是「模板 / 范围」的假设性
/// 检查，不是该用户此刻真实拿到的订阅；绝不能因为某台服务器待确认就凭空变成
/// 0 节点，也不能把快照里旧世代凭据当作预览结果。
pub(crate) async fn subscription_nodes_for_preview(
    pool: &SqlitePool,
    user_id: &str,
    secret: &str,
) -> AppResult<Vec<SubNode>> {
    let allowed = repo::authorization::eligible_node_ids_for_user(pool, user_id).await?;
    let credential_version = repo::users::subscription_credential_version(pool, user_id).await?;
    Ok(
        render_nodes(pool, &allowed, user_id, secret, credential_version, false)
            .await?
            .nodes,
    )
}

/// 按「范围 ∩ enabled」选出节点，并记录无法渲染的数量。
///
/// 这是**唯一**的过滤实现：真实订阅、模板预览、`/me/summary` 的节点计数
/// 都走这里，避免出现「页面 17、订阅 10」的两套口径。
async fn render_nodes(
    pool: &SqlitePool,
    allowed: &HashSet<String>,
    credential_user: &str,
    secret: &str,
    credential_version: i64,
    honor_applied_credentials: bool,
) -> AppResult<RenderedSubscriptionNodes> {
    let mut nodes = Vec::new();
    let mut sources = Vec::new();
    let mut unavailable = 0usize;
    let rows = repo::nodes::list_enabled_with_server(pool).await?;
    // 最近一次 ApplyResult 为 failed / partial 时只摘除错误文本**点名**的节点
    // （复用 `apply::node_ids_named_by_apply_error`：端口 → inbound tag → 节点名，
    // 与节点列表的 `node.apply_failed` 完全同一套归因）。同服务器其它节点
    // 继续订阅：一台服务器上新增坏节点不再让整台机器的健康节点从会员订阅
    // 集体消失。
    //
    // 无法归因（错误文本没有可识别节点 / 没点名任何本服务器节点）时保持
    // 保守策略：整台服务器都不发布。因为此时无法证明配置是整机失败还是
    // 某个新节点导致，宁可不发也不能发布不健康节点；仅当错误能确切归因到
    // 一个（或多个）节点时，其它节点才保留。NULL（从未上报 / 尚未下发）与
    // ok 的服务器不受影响。
    let servers = repo::servers::list(pool).await?;
    // 失败 / 待确认的服务器：如果保存过「最近一次 Agent 确认成功」的凭据
    // 快照，订阅必须按它展示正在运行的旧凭据 / 旧节点集合，而不是 DB 里
    // 刚轮换、尚未生效的新凭据。没有快照的旧数据继续走下面的失败态过滤。
    let mut applied_plans: HashMap<String, repo::desired::CredentialPlan> = HashMap::new();
    for row in repo::desired::applied_credential_plans(pool).await? {
        match serde_json::from_str::<repo::desired::CredentialPlan>(&row.plan) {
            Ok(plan) => {
                applied_plans.insert(row.server_id, plan);
            }
            Err(error) => tracing::warn!(
                server_id = %row.server_id,
                error = %error,
                "解析实际运行的订阅凭据快照失败，回退失败态过滤"
            ),
        }
    }
    let mut applied_overrides: HashMap<String, repo::desired::CredentialPlan> = HashMap::new();
    // 预览（管理员按套餐 / 按用户检查模板）没有真实 applied 凭据：不能拿
    // snapshot 的 grant 表去过滤 `package-preview:{id}` 或用户预览，否则一台
    // 待确认服务器会把整份预览变成 0 节点。真实订阅 / `/me/summary` 仍走
    // honor_applied_credentials=true 的旧语义。
    if honor_applied_credentials {
        for server in &servers {
            let current_confirmed = server.apply_status.as_deref() == Some("ok")
                && server.apply_version == Some(server.config_version);
            if current_confirmed {
                continue;
            }
            if let Some(plan) = applied_plans.get(&server.id) {
                applied_overrides.insert(server.id.clone(), plan.clone());
            }
        }
    }

    let mut failed_node_ids: HashSet<String> = HashSet::new();
    let mut unattributable_failed_servers: HashSet<String> = HashSet::new();
    for server in &servers {
        if applied_overrides.contains_key(&server.id) {
            // 有实际运行快照：失败态过滤不再适用，按快照里的节点集合 / 旧
            // 凭据发布（正在跑的旧配置本来就在服务）。
            continue;
        }
        if !matches!(
            server.apply_status.as_deref(),
            Some("failed") | Some("partial")
        ) {
            continue;
        }
        let error = server.apply_error.as_deref().unwrap_or_default();
        let server_nodes: Vec<&pierwave_domain::models::Node> = rows
            .iter()
            .filter(|row| row.node.server_id == server.id)
            .map(|row| &row.node)
            .collect();
        let named = pierwave_domain::apply::node_ids_named_by_apply_error(
            &server.name,
            &server_nodes,
            error,
        );
        if named.is_empty() {
            unattributable_failed_servers.insert(server.id.clone());
        } else {
            failed_node_ids.extend(named);
        }
    }
    // 与 apply 共用「TLS 节点必须有可用证书」这一条：apply 会跳过旧 TLS
    // 节点，订阅也不能把它发出去，否则客户端会出现「订阅里有、服务器上没有」。
    let mut cert_ids: Vec<String> = rows
        .iter()
        .filter_map(|row| row.node.cert_id.as_deref())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect();
    cert_ids.sort();
    cert_ids.dedup();
    let certificates = repo::certificates::find_by_ids(pool, &cert_ids).await?;
    let existing_cert_ids: HashSet<&str> =
        certificates.iter().map(|cert| cert.id.as_str()).collect();
    let node_certs: Vec<xray::NodeCertificate> = rows
        .iter()
        .filter_map(|row| {
            let cert_id = row.node.cert_id.as_deref()?.trim();
            existing_cert_ids
                .contains(cert_id)
                .then(|| xray::NodeCertificate {
                    node_id: row.node.id.clone(),
                    cert_path: String::new(),
                    key_path: String::new(),
                })
        })
        .collect();
    for row in rows {
        if !allowed.contains(&row.node.id) {
            continue;
        }
        // 失败 / 待确认但有「实际运行」快照的服务器：使用快照里的凭据世代与
        // 节点集合。旧 UUID 只有在下发成功后才会变成新 UUID；快照之外的
        // 新节点不能提前出现在订阅里。
        let mut node_credential_version = credential_version;
        if let Some(plan) = applied_overrides.get(&row.node.server_id) {
            let Some(grant) = plan.get(credential_user) else {
                unavailable += 1;
                continue;
            };
            if !grant.nodes.iter().any(|id| id == &row.node.id) {
                unavailable += 1;
                continue;
            }
            node_credential_version = grant.version;
        } else if unattributable_failed_servers.contains(&row.node.server_id)
            || failed_node_ids.contains(&row.node.id)
        {
            tracing::warn!(
                node = %row.node.id,
                server_id = %row.node.server_id,
                "节点自身或所属服务器最近一次配置应用失败，订阅跳过该节点"
            );
            unavailable += 1;
            continue;
        }
        if let Some(problem) = xray::node_tls_cert_issue(&row.node, &node_certs) {
            tracing::warn!(
                node = %row.node.id,
                code = problem.code,
                reason = %problem.message,
                "TLS 节点证书不可用，订阅跳过该节点"
            );
            unavailable += 1;
            continue;
        }
        // 缺字段/脏片段的节点在这里被跳过并记 warn，订阅本身照常渲染。
        match SubNode::from_node_with_version(
            &row.node,
            &row.server_address,
            credential_user,
            secret,
            node_credential_version,
        ) {
            Some(node) => {
                nodes.push(node);
                sources.push(row);
            }
            None => unavailable += 1,
        }
    }
    dedupe_names(&mut nodes);
    Ok(RenderedSubscriptionNodes {
        nodes,
        sources,
        unavailable,
    })
}

/// 订阅规则的五级解析：
///
/// 1. `?rule=<id>`（最高优先级，临时覆盖）
/// 2. `users.rule_template_id`
/// 3. 当前套餐（最近一次绑定的未过期实例）的 `packages.rule_template_id`
/// 4. `is_default = 1`
/// 5. 内置两条规则
///
/// 指定了不存在的模板直接 404：静默回落到默认会让用户以为自定义规则生效了。
/// 2–4 级的绑定指向不存在的模板时视为未绑定继续回落，**不报错**。
pub(crate) async fn rules_for(
    pool: &SqlitePool,
    user: &User,
    rule: Option<&str>,
) -> AppResult<subscribe::EffectiveRules> {
    let template = match rule.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => Some(
            repo::rule_templates::find_by_id(pool, id)
                .await?
                .ok_or_else(|| {
                    AppError::not_found("rule_template.not_found", None, "资源不存在")
                })?,
        ),
        None => {
            repo::rule_templates::resolve_for_user(pool, &user.id, user.rule_template_id.as_deref())
                .await?
        }
    };
    Ok(subscribe::effective_rules(template))
}

/// 某个套餐覆盖的订阅节点（第三轮「按套餐预览」用）。
///
/// 节点范围与真实授权共用 [`repo::authorization::eligible_node_ids_for_package`]：
/// 未设范围 = 全部 enabled 节点，显式范围 = 只取 `package_nodes` 里的节点。
///
/// 套餐预览没有具体用户，凭据用确定性的**预览占位值**
/// （`package-preview:{package_id}` 作为派生用的 user 维度）；真实用户的凭据按
/// `(user, node)` 派生，永远与这里不同，不要把预览里的 UUID 当可用凭据。
pub(crate) async fn subscription_nodes_for_package(
    pool: &SqlitePool,
    package_id: &str,
    secret: &str,
) -> AppResult<Vec<SubNode>> {
    let allowed = repo::authorization::eligible_node_ids_for_package(pool, package_id).await?;
    let preview_user = format!("package-preview:{package_id}");
    Ok(
        render_nodes(pool, &allowed, &preview_user, secret, 0, false)
            .await?
            .nodes,
    )
}

/// 套餐自己的规则模板绑定（按套餐预览用）。
///
/// 没有用户可回落，所以顺序是：`packages.rule_template_id` → `is_default = 1`
/// → 内置两条。绑定指向不存在的模板时视为未绑定继续回落，与 [`rules_for`] 一致。
pub(crate) async fn rules_for_package(
    pool: &SqlitePool,
    package: &Package,
) -> AppResult<subscribe::EffectiveRules> {
    let template = match package.rule_template_id.as_deref() {
        Some(id) => repo::rule_templates::find_by_id(pool, id).await?,
        None => repo::rule_templates::find_default(pool).await?,
    };
    Ok(subscribe::effective_rules(template))
}

/// 流量/额度/到期信息，全部取**当前生效中的套餐实例**，与订阅节点资格同一口径。
///
/// * `download`（即 used）= 生效实例的 `used_bytes` 之和。这里拆不出上下行，
///   和旧版一样把已用流量记到 download 上；不能用 `users.used_bytes` 等终身累计，
///   否则「旧卡用尽再买新卡」会让新卡一上来就显示 100%；
/// * `total` = 同一批实例的额度合计（与用户列表的 `package_quota_bytes` 同口径），
///   再与账户级 `quota_bytes` 总闸取较小值；
/// * `expire` = 同一批实例里最晚的 `expires_at`；任一 active 实例永久
///   （`expires_at IS NULL`）时账号永不过期，省略 `expire`；
/// * 没有生效套餐时明确返回 `total = 0`、used = 0，并省略 `expire`——不能拿账户级
///   `quota_bytes` 冒充套餐额度（否则客户端会显示「不限量」而页面显示具体额度）。
async fn traffic_for(pool: &SqlitePool, user: &User) -> AppResult<TrafficInfo> {
    let packages = repo::user_packages::list_views_by_user(pool, &user.id).await?;
    let active: Vec<_> = packages
        .iter()
        .filter(|item| item.status == "active")
        .cloned()
        .collect();
    if active.is_empty() {
        return Ok(TrafficInfo {
            upload: 0,
            download: 0,
            total: Some(0),
            expire: None,
        });
    }

    let active_used = active
        .iter()
        .map(|item| item.used_bytes.max(0))
        .fold(0i64, i64::saturating_add);
    // 任一 active 永久实例 => 账号永不过期（忽略有限卡的到期）；否则取最晚到期。
    let expire = if active.iter().any(|item| item.expires_at.is_none()) {
        None
    } else {
        active.iter().filter_map(|item| item.expires_at).max()
    };
    // 账户总额度是覆盖所有卡的硬闸，与 /me/summary / 用户列表共用同一份
    // `active_usage`：总闸未满时剩余额度也受账户余额约束（历史旧卡占用不会
    // 让 userinfo 显示「新卡还剩整张总闸」）；闸已用满时改用账户口径。
    let usage = pierwave_domain::models::active_usage(
        active_used,
        aggregate_quota(&active),
        user.used_bytes,
        user.quota_bytes,
    );
    let total = usage
        .quota_bytes
        .and_then(|quota| u64::try_from(quota).ok());
    let download = u64::try_from(usage.used_bytes.max(0)).unwrap_or(u64::MAX);

    Ok(TrafficInfo {
        upload: 0,
        download,
        total,
        expire,
    })
}

/// 节点名只在 `(server_id, tag)` 内唯一，而 Clash 的 proxies 名必须全局唯一：
/// 跨服务器重名时按出现顺序追加 ` (2)`、` (3)`，否则整份配置会被客户端判为非法。
fn dedupe_names(nodes: &mut [SubNode]) {
    // 这些是 sing-box 固定出站的 tag（无模板时的分组名也包含），节点同名
    // 同样会产生重复 tag。把它们预占，按已有规则追加 ` (2)` 序号。
    let mut used: HashSet<String> = ["direct", "selector", "blocker", "AUTO"]
        .into_iter()
        .map(str::to_string)
        .collect();
    for node in nodes.iter_mut() {
        if used.insert(node.name.clone()) {
            continue;
        }
        let base = node.name.clone();
        let mut index = 2;
        loop {
            let candidate = format!("{base} ({index})");
            if used.insert(candidate.clone()) {
                node.name = candidate;
                break;
            }
            index += 1;
        }
        tracing::warn!(name = %base, "订阅内节点重名，已追加序号");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use base64::Engine;
    use serde_json::json;
    use tower::ServiceExt;

    use pierwave_domain::models::{Patch, UserPackageView};
    use pierwave_domain::repo::rule_templates::NewRuleTemplate;
    use pierwave_domain::repo::users::NewUser;
    use pierwave_domain::repo::{nodes::NewNode, packages, rule_templates, servers, user_packages};
    use pierwave_domain::Db;

    const ADDRESS: &str = "203.0.113.10";

    async fn setup() -> (Router, AppState, String) {
        setup_with_limit(None).await
    }

    /// 固定订阅入口限流的测试路由（不受环境变量影响）。
    async fn setup_with_sub_limit(limit: u32) -> (Router, AppState, String) {
        setup_with_limit(Some(limit)).await
    }

    async fn setup_with_limit(limit: Option<u32>) -> (Router, AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();

        let user = repo::users::create(
            &db.pool,
            NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: Some(10_000),
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();

        // 有套餐实例的用户才会导出节点。
        let package = packages::create(
            &db.pool,
            packages::NewPackage {
                name: "月卡".into(),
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
        .unwrap();
        user_packages::create(
            &db.pool,
            &user.id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();

        let (server, _token) = servers::create(&db.pool, "hk-1", ADDRESS, "external")
            .await
            .unwrap();

        repo::nodes::create(
            &db.pool,
            &server.id,
            NewNode {
                tag: Some("hk-reality".into()),
                name: "香港-REALITY".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "reality".into(),
                port: 443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": [], "decryption": "none"},
                    "stream": {
                        "network": "tcp",
                        "security": "reality",
                        "realitySettings": {
                            "dest": "www.example.com:443",
                            "serverNames": ["www.example.com"],
                            "publicKey": "public-key-abc",
                            "privateKey": "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
                            "shortIds": ["abcd1234"]
                        }
                    }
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

        repo::nodes::create(
            &db.pool,
            &server.id,
            NewNode {
                tag: Some("jp-trojan".into()),
                name: "日本-WS-TLS".into(),
                protocol: "trojan".into(),
                transport: "ws".into(),
                security: "tls".into(),
                port: 8443,
                public_port: None,
                config_json: json!({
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
                        "wsSettings": {"path": "/ws", "headers": {"Host": "cdn.example.com"}}
                    }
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

        // 禁用节点不能出现在订阅里。
        repo::nodes::create(
            &db.pool,
            &server.id,
            NewNode {
                tag: Some("disabled".into()),
                name: "禁用节点".into(),
                protocol: "trojan".into(),
                transport: "ws".into(),
                security: "tls".into(),
                port: 9443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {
                        "network": "ws",
                        "security": "tls",
                        "tlsSettings": {
                            "serverName": "disabled.example.com",
                            "certificates": [{
                                "certificateFile": "/etc/pierwave/disabled.crt",
                                "keyFile": "/etc/pierwave/disabled.key"
                            }]
                        },
                        "wsSettings": {"path": "/ws"}
                    }
                })
                .to_string(),
                enabled: false,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();

        let short_code = user.short_code.clone();
        let state = AppState::new(db, "web/dist").with_subscription_rate_limit(
            // 测试固定阈值，不依赖环境变量；不测限流的用例用生产默认值。
            limit.unwrap_or(crate::throttle::SUB_READ_LIMIT_PER_MIN),
        );
        let app = crate::app::router(state.clone());
        (app, state, short_code)
    }

    async fn get(
        app: &Router,
        uri: &str,
        user_agent: Option<&str>,
    ) -> (StatusCode, HeaderMap, String) {
        get_from(app, uri, user_agent, None).await
    }

    /// 带 `X-Forwarded-For` 的请求：测试日志里的客户端 IP。
    async fn get_from(
        app: &Router,
        uri: &str,
        user_agent: Option<&str>,
        forwarded_for: Option<&str>,
    ) -> (StatusCode, HeaderMap, String) {
        let mut builder = Request::builder().method(Method::GET).uri(uri);
        if let Some(user_agent) = user_agent {
            builder = builder.header(header::USER_AGENT, user_agent);
        }
        if let Some(forwarded_for) = forwarded_for {
            builder = builder.header("x-forwarded-for", forwarded_for);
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
        (status, headers, String::from_utf8(bytes.to_vec()).unwrap())
    }

    fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
        headers.get(name).and_then(|value| value.to_str().ok())
    }

    #[tokio::test]
    async fn clash_subscription_has_nodes_groups_and_headers() {
        let (app, _state, short_code) = setup().await;

        let (status, headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;

        assert_eq!(status, StatusCode::OK);
        assert!(header_str(&headers, "content-type")
            .unwrap()
            .contains("yaml"));
        assert_eq!(header_str(&headers, "cache-control"), Some("no-store"));

        let userinfo = header_str(&headers, "subscription-userinfo").expect("必须有流量头");
        assert!(userinfo.contains("upload=0"), "unexpected: {userinfo}");
        assert!(userinfo.contains("download=0"), "unexpected: {userinfo}");
        assert!(userinfo.contains("total=10000"), "unexpected: {userinfo}");
        assert!(
            !userinfo.contains("expire="),
            "无套餐时应省略 expire：{userinfo}"
        );

        assert!(body.contains("proxies:"), "缺少 proxies 段");
        assert!(body.contains("香港-REALITY"), "缺少节点名");
        assert!(body.contains("日本-WS-TLS"), "缺少节点名");
        assert!(body.contains("reality-opts:"), "缺少 reality 配置");
        assert!(body.contains("ws-opts:"), "缺少 ws 配置");
        // 兼容性：迁移里默认模板的内容必须让 rules 段与旧版写死的完全一致。
        assert!(
            body.contains("rules:\n  - \"GEOIP,CN,DIRECT\"\n  - \"MATCH,PROXY\"\n"),
            "默认规则必须与升级前逐字节一致：{body}"
        );
        assert!(!body.contains("禁用节点"), "禁用节点不应导出");
    }

    /// 坏节点只摘除错误文本点名的那个节点：同一台服务器上的其它健康节点仍
    /// 出现在订阅里；无法归因到具体节点时保持保守（整台服务器不发布）。
    #[tokio::test]
    async fn failed_apply_only_removes_the_attributed_node() {
        let (app, state, short_code) = setup().await;
        let server = repo::servers::list(&state.db.pool).await.unwrap().remove(0);
        let nodes: Vec<_> = repo::nodes::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap()
            .into_iter()
            .filter(|node| node.enabled == 1)
            .collect();
        assert_eq!(nodes.len(), 2, "setup 应有两节点");
        let failed_name = nodes[0].name.clone();
        let healthy_name = nodes[1].name.clone();

        // 端口 443 只匹配第一个节点；第二个节点（8443）必须继续订阅。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                1,
                false,
                Some("xray 入站端口预检失败: 端口 443 已被占用 / address in use (tcp 0.0.0.0:443)"),
            ),
        )
        .await
        .unwrap();

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            !body.contains(&failed_name),
            "被错误点名的节点必须摘除：{body}"
        );
        assert!(
            body.contains(&healthy_name),
            "同服务器其它健康节点必须继续订阅：{body}"
        );

        // 无法确定失败节点（健康检查 / EIO 等）时保守策略明确：不发布该服务器
        // 的任何节点（不能证明哪个节点是健康的，宁可不发）。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                2,
                false,
                Some("xray failed health check: connection refused"),
            ),
        )
        .await
        .unwrap();
        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            !body.contains(&failed_name) && !body.contains(&healthy_name),
            "未知错误不能猜节点，整台服务器保守不发布：{body}"
        );
    }

    /// 端口冲突类确定性失败不进入写队列重试；周期自愈函数要在冲突消失后
    /// 重新渲染并下发新版本，Agent 回报 ok 后订阅自动恢复、apply_status=ok。
    #[tokio::test]
    async fn failed_apply_self_heals_after_the_conflict_is_gone() {
        let (app, state, short_code) = setup().await;
        let server = repo::servers::list(&state.db.pool).await.unwrap().remove(0);
        let nodes: Vec<_> = repo::nodes::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap()
            .into_iter()
            .filter(|node| node.enabled == 1)
            .collect();
        let failed_name = nodes[0].name.clone();
        let healthy_name = nodes[1].name.clone();

        // 一次初始 apply 拿到真实版本号（v1）与快照。
        let outcome = crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        // 模拟端口占用导致的 failed；apply_version == config_version（真实写路径
        // publish 后才收到 ApplyResult 的状态）。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                1,
                false,
                Some("xray 入站端口预检失败: 端口 443 已被占用 / address in use"),
            ),
        )
        .await
        .unwrap();
        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!body.contains(&failed_name), "{body}");
        assert!(body.contains(&healthy_name), "{body}");

        // 周期自愈：需要 Agent 在线（hub 有订阅者）。
        let mut subscription = state.hub.subscribe(&server.id);
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 1, "failed 服务器应被周期任务重发");
        let message = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            subscription.receiver.recv(),
        )
        .await
        .expect("自愈重发应在 3s 内广播")
        .expect("hub 不应关闭");
        let pierwave_proto::MasterMessage::Desired(desired) = message else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "重发必须 bump 新版本让 Agent 重新应用");

        // 冲突进程已退出：Agent 回报新版本 ok。
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(2, true, None),
        )
        .await
        .unwrap();
        let after = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            after.apply_status.as_deref(),
            Some("ok"),
            "自愈成功后应回到 ok"
        );
        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body.contains(&failed_name),
            "节点删掉冲突后应恢复订阅：{body}"
        );
        assert!(body.contains(&healthy_name), "{body}");
    }

    /// P2 #4：重置订阅后服务器应用失败，订阅必须继续展示实际在跑的旧 UUID；
    /// 自愈应用成功后才切换为新 UUID。新凭据不能在失败期间提前出现。
    #[tokio::test]
    async fn failed_reset_keeps_running_credentials_until_apply_succeeds() {
        let (app, state, short_code) = setup().await;
        let server = repo::servers::list(&state.db.pool).await.unwrap().remove(0);
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();
        let vless_node = repo::nodes::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap()
            .into_iter()
            .find(|node| node.protocol == "vless")
            .unwrap();
        let secret = crate::routes::settings::subscription_secret(&state)
            .await
            .unwrap();
        let old_uuid =
            pierwave_domain::credentials::sub_uuid_versioned(&secret, &user.id, &vless_node.id, 0);
        let new_uuid =
            pierwave_domain::credentials::sub_uuid_versioned(&secret, &user.id, &vless_node.id, 1);
        assert_ne!(old_uuid, new_uuid);

        // v1 成功应用并记录「实际运行」的凭据快照。
        let outcome = crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(outcome.version, 1);
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(1, true, None),
        )
        .await
        .unwrap();
        assert!(repo::desired::record_applied_credential_plan(
            &state.db.pool,
            &server.id,
            1,
            repo::now()
        )
        .await
        .unwrap());
        let (_, _, body) = get(&app, &format!("/api/v1/sub/{short_code}?target=uri"), None).await;
        assert!(body.contains(&old_uuid), "初始订阅应使用 v0 凭据");

        // 重置凭据版本（第一次允许）并发布 v2，但 Agent 应用失败。
        let new_code = match repo::users::reset_short_code(&state.db.pool, &user.id)
            .await
            .unwrap()
        {
            repo::users::ResetShortCodeOutcome::Reset { short_code, .. } => short_code,
            other => panic!("应当允许首次重置：{other:?}"),
        };
        let outcome = crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        assert_eq!(outcome.version, 2);
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                2,
                false,
                Some("xray 入站端口预检失败: 端口 443 已被占用 / address in use"),
            ),
        )
        .await
        .unwrap();
        let (_, _, body) = get(&app, &format!("/api/v1/sub/{new_code}?target=uri"), None).await;
        assert!(
            body.contains(&old_uuid),
            "应用失败期间订阅必须继续提供实际运行的旧 UUID：{body}"
        );
        assert!(
            !body.contains(&new_uuid),
            "尚未生效的新 UUID 不能出现在订阅里：{body}"
        );

        // 自愈重发 v3 并成功：订阅切到新 UUID，旧 UUID 消失。
        let _subscription = state.hub.subscribe(&server.id);
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 1, "确定性端口失败应触发一次自愈重发");
        let after = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(after.config_version, 3);
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(3, true, None),
        )
        .await
        .unwrap();
        assert!(
            crate::routes::desired::record_applied_credential_plan(&state, &server.id, 3)
                .await
                .unwrap()
        );
        let (_, _, body) = get(&app, &format!("/api/v1/sub/{new_code}?target=uri"), None).await;
        assert!(
            body.contains(&new_uuid),
            "应用成功后订阅必须切到新 UUID：{body}"
        );
        assert!(
            !body.contains(&old_uuid),
            "应用成功后旧 UUID 必须消失：{body}"
        );
    }

    /// P2 #3：健康检查等非确定性失败不进入每个 60 秒的自动重发循环。
    #[tokio::test]
    async fn health_check_failure_is_not_retried_every_minute() {
        let (_app, state, _short_code) = setup().await;
        let server = repo::servers::list(&state.db.pool).await.unwrap().remove(0);
        crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                1,
                false,
                Some("xray failed health check: connection refused"),
            ),
        )
        .await
        .unwrap();
        let _subscription = state.hub.subscribe(&server.id);
        let before = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap()
            .config_version;

        for _ in 0..3 {
            let retried = crate::enforcement::retry_failed_applies_once(&state)
                .await
                .unwrap();
            assert_eq!(retried, 0, "健康检查失败不得自动重发");
        }
        let after = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap()
            .config_version;
        assert_eq!(after, before, "非确定性失败不能 bump 配置版本");
    }

    /// P2 #3：确定性端口失败首次立即重试，之后退避；达到次数上限后停止；
    /// 新的配置版本（规则变化）会重置退避。
    #[tokio::test]
    async fn deterministic_failure_uses_bounded_backoff_and_resets_on_new_version() {
        use crate::enforcement::{
            failed_apply_retry_delay_secs, FAILED_APPLY_RETRY_BACKOFF_SECS,
            FAILED_APPLY_RETRY_MAX_ATTEMPTS,
        };
        assert_eq!(FAILED_APPLY_RETRY_BACKOFF_SECS, [60, 120, 300, 900, 1800]);
        assert_eq!(failed_apply_retry_delay_secs(0), Some(0));
        assert_eq!(failed_apply_retry_delay_secs(1), Some(60));
        assert_eq!(failed_apply_retry_delay_secs(5), Some(1800));
        assert_eq!(failed_apply_retry_delay_secs(6), None, "次数上限");

        let (_app, state, _short_code) = setup().await;
        let server = repo::servers::list(&state.db.pool).await.unwrap().remove(0);
        crate::routes::desired::apply(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let port_error =
            "xray 入站端口预检失败: 端口 443 已被占用 / address in use (tcp 0.0.0.0:443)";
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(1, false, Some(port_error)),
        )
        .await
        .unwrap();
        let _subscription = state.hub.subscribe(&server.id);

        // 首次立即重试（不等 60 秒）。
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 1, "首次确定性失败应立即重试一次");
        assert_eq!(state.failed_apply_retry.attempts(&server.id), 1);

        // 同一版本再次失败：总得等 60 秒退避，不能立即重发。
        let current = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(current.config_version, 2);
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(2, false, Some(port_error)),
        )
        .await
        .unwrap();
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 0, "退避窗口内不得重发");

        // 退避到期后继续重试，直到达到次数上限。
        for expected_attempts in 2..=FAILED_APPLY_RETRY_MAX_ATTEMPTS {
            let current = repo::servers::find_by_id(&state.db.pool, &server.id)
                .await
                .unwrap();
            repo::servers::save_apply_report(
                &state.db.pool,
                &server.id,
                &pierwave_domain::apply::ApplyReport::from_result(
                    current.config_version,
                    false,
                    Some(port_error),
                ),
            )
            .await
            .unwrap();
            state.failed_apply_retry.make_due(&server.id);
            let retried = crate::enforcement::retry_failed_applies_once(&state)
                .await
                .unwrap();
            assert_eq!(retried, 1, "退避到期后应再试一次");
            assert_eq!(
                state.failed_apply_retry.attempts(&server.id),
                expected_attempts
            );
        }
        // 上限之后即使到期也不再自动重发。
        let current = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                current.config_version,
                false,
                Some(port_error),
            ),
        )
        .await
        .unwrap();
        state.failed_apply_retry.make_due(&server.id);
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 0, "达到次数上限后停止自动重发");

        // 规则 / 手动 apply 产生新的 config_version：退避重置，重新允许尝试。
        let next_version = current.config_version + 1;
        repo::servers::save_apply_report(
            &state.db.pool,
            &server.id,
            &pierwave_domain::apply::ApplyReport::from_result(
                next_version,
                false,
                Some(port_error),
            ),
        )
        .await
        .unwrap();
        // save_apply_report 只写 apply_version；把 config_version 也推进到同一
        // 新版本，模拟一次新的配置发布。
        sqlx::query("UPDATE servers SET config_version = ? WHERE id = ?")
            .bind(next_version)
            .bind(&server.id)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let retried = crate::enforcement::retry_failed_applies_once(&state)
            .await
            .unwrap();
        assert_eq!(retried, 1, "新配置版本必须重置退避");
        assert_eq!(state.failed_apply_retry.attempts(&server.id), 1);
    }

    async fn user_with_quota(state: &AppState, username: &str, quota_bytes: Option<i64>) -> User {
        repo::users::create(
            &state.db.pool,
            NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
    }

    async fn create_quota_package(
        state: &AppState,
        name: &str,
        quota_bytes: Option<i64>,
    ) -> Package {
        packages::create(
            &state.db.pool,
            packages::NewPackage {
                name: name.into(),
                quota_bytes,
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
        .unwrap()
    }

    async fn bind_quota_package(
        state: &AppState,
        user_id: &str,
        package: &Package,
        expires_at: Option<i64>,
    ) -> UserPackageView {
        user_packages::create(
            &state.db.pool,
            user_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            package,
        )
        .await
        .unwrap()
    }

    async fn set_instance_used(state: &AppState, instance: &UserPackageView, used: i64) {
        repo::user_packages::set_used_bytes(&state.db.pool, &instance.id, used)
            .await
            .unwrap();
    }

    async fn userinfo(app: &Router, short_code: &str) -> String {
        let (status, headers, body) = get(app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        header_str(&headers, "subscription-userinfo")
            .expect("必须有流量头")
            .to_string()
    }

    /// 单套餐：`total` 取套餐额度而不是账户级 `quota_bytes`（账户级通常为空），
    /// `expire` 与 `total` 同源。
    #[tokio::test]
    async fn userinfo_total_and_expire_come_from_the_package() {
        let (app, state, _short_code) = setup().await;
        let expires = repo::now() + 86_400;
        let user = user_with_quota(&state, "single-card", None).await;
        let package = create_quota_package(&state, "单卡", Some(50_000)).await;
        bind_quota_package(&state, &user.id, &package, Some(expires)).await;

        let info = userinfo(&app, &user.short_code).await;
        assert!(info.contains("total=50000"), "unexpected: {info}");
        assert!(
            info.contains(&format!("expire={expires}")),
            "unexpected: {info}"
        );
    }

    /// 多套餐：额度与已用都与用户列表的「套餐流量」一样按生效实例累加，
    /// 而不是只取主套餐/最大值。
    #[tokio::test]
    async fn userinfo_sums_active_packages_like_the_page() {
        let (app, state, _short_code) = setup().await;
        let now = repo::now();
        let user = user_with_quota(&state, "multi-card", None).await;
        let first = create_quota_package(&state, "月卡", Some(50_000)).await;
        let second = create_quota_package(&state, "加油包", Some(20_000)).await;
        let first_instance = bind_quota_package(&state, &user.id, &first, Some(now + 86_400)).await;
        let second_instance =
            bind_quota_package(&state, &user.id, &second, Some(now + 7 * 86_400)).await;
        set_instance_used(&state, &first_instance, 1_500).await;
        set_instance_used(&state, &second_instance, 2_500).await;

        let info = userinfo(&app, &user.short_code).await;
        assert!(info.contains("total=70000"), "多套餐应累加：{info}");
        assert!(
            info.contains("download=4000"),
            "已用应为生效实例之和：{info}"
        );
        assert!(info.contains("upload=0"), "拆不出上下行时 upload=0：{info}");
        assert!(
            info.contains(&format!("expire={}", now + 7 * 86_400)),
            "到期取同一批套餐里最晚的一张：{info}"
        );
    }

    /// P0 回归：旧卡用尽后已不是有效实例，新卡有效时 userinfo 只能显示新卡，
    /// 不能把终身累计 `users.used_bytes` 算到新卡上（否则一上来就 100%）。
    #[tokio::test]
    async fn userinfo_uses_only_the_new_card_after_the_old_one_is_exhausted() {
        let (app, state, _short_code) = setup().await;
        let user = user_with_quota(&state, "renewed", None).await;

        let old = create_quota_package(&state, "旧卡", Some(10_000)).await;
        let old_instance = bind_quota_package(&state, &user.id, &old, None).await;
        set_instance_used(&state, &old_instance, 10_000).await;

        let new = create_quota_package(&state, "新卡", Some(50_000)).await;
        let new_instance = bind_quota_package(&state, &user.id, &new, None).await;
        set_instance_used(&state, &new_instance, 1_200).await;

        let info = userinfo(&app, &user.short_code).await;
        assert!(info.contains("total=50000"), "只能显示新卡额度：{info}");
        assert!(
            info.contains("download=1200"),
            "只能显示新卡已用，不能带旧卡累计：{info}"
        );
        assert!(
            !info.contains("download=11200"),
            "旧卡已用不能叠加到新卡：{info}"
        );
    }

    /// 边界：唯一的卡刚好用尽（used == limit）时状态是 exhausted，不算生效实例；
    /// 此时明确返回 total=0 / used=0，而不是显示 100%。
    #[tokio::test]
    async fn userinfo_is_zero_when_the_only_card_is_exhausted() {
        let (app, state, _short_code) = setup().await;
        let user = user_with_quota(&state, "exhausted-boundary", None).await;
        let package = create_quota_package(&state, "刚好用尽", Some(10_000)).await;
        let instance = bind_quota_package(&state, &user.id, &package, None).await;
        set_instance_used(&state, &instance, 10_000).await;

        let info = userinfo(&app, &user.short_code).await;
        assert!(info.contains("download=0"), "exhausted 不算生效：{info}");
        assert!(info.contains("total=0"), "exhausted 不算生效：{info}");
        assert!(
            !info.contains("expire="),
            "没有生效实例时省略 expire：{info}"
        );
    }

    /// 无有效套餐时明确返回 `total=0` / used=0，且不能用账户级 `quota_bytes`
    /// 冒充套餐额度；`expire` 仍然省略。
    #[tokio::test]
    async fn userinfo_is_zero_without_an_active_package() {
        let (app, state, _short_code) = setup().await;
        let user = user_with_quota(&state, "no-card", Some(8_000)).await;

        let info = userinfo(&app, &user.short_code).await;
        assert!(info.contains("upload=0"), "unexpected: {info}");
        assert!(info.contains("download=0"), "unexpected: {info}");
        assert!(info.contains("total=0"), "无套餐必须明确 total=0：{info}");
        assert!(!info.contains("expire="), "无套餐应省略 expire：{info}");
    }

    /// 账户级 `quota_bytes` 是跨套餐总闸：与套餐额度取较小值；
    /// 套餐不限量时总闸仍然生效。
    #[tokio::test]
    async fn userinfo_total_is_clamped_by_account_quota() {
        let (app, state, _short_code) = setup().await;
        let now = repo::now();

        // 账户闸更小。
        let clamped = user_with_quota(&state, "clamped", Some(30_000)).await;
        let package = create_quota_package(&state, "大卡", Some(50_000)).await;
        bind_quota_package(&state, &clamped.id, &package, Some(now + 86_400)).await;
        let info = userinfo(&app, &clamped.short_code).await;
        assert!(info.contains("total=30000"), "账户闸应封顶：{info}");

        // 账户闸更大：以套餐合计为准。
        let wider = user_with_quota(&state, "wider", Some(100_000)).await;
        let small = create_quota_package(&state, "小卡", Some(20_000)).await;
        bind_quota_package(&state, &wider.id, &small, None).await;
        let info = userinfo(&app, &wider.short_code).await;
        assert!(info.contains("total=20000"), "账户闸更大时取套餐：{info}");

        // 套餐显式不限（0）+ 账户闸：总闸就是唯一上限。
        let unlimited = user_with_quota(&state, "unlimited", Some(8_000)).await;
        let unlimited_package = create_quota_package(&state, "不限量", Some(0)).await;
        bind_quota_package(&state, &unlimited.id, &unlimited_package, None).await;
        let info = userinfo(&app, &unlimited.short_code).await;
        assert!(
            info.contains("total=8000"),
            "不限量套餐应回落到账户闸：{info}"
        );
    }

    #[tokio::test]
    async fn user_without_active_package_gets_empty_proxies() {
        let (app, state, _short_code) = setup().await;

        let no_package = repo::users::create(
            &state.db.pool,
            NewUser {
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

        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{}", no_package.short_code),
            None,
        )
        .await;

        assert_eq!(status, StatusCode::OK, "无套餐不是错误：{body}");
        assert!(header_str(&headers, "content-type")
            .unwrap()
            .contains("yaml"));
        assert!(body.contains("proxies: []"), "应返回空 proxies：{body}");
        assert!(!body.contains("香港-REALITY"));
        assert!(!body.contains("日本-WS-TLS"));

        // 有套餐实例但已过期 → 同样无资格。
        let expired = repo::users::create(
            &state.db.pool,
            NewUser {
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
        let package = packages::list(&state.db.pool).await.unwrap().remove(0);
        user_packages::create(
            &state.db.pool,
            &expired.id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(1),
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();

        let (status, _headers, body) =
            get(&app, &format!("/api/v1/sub/{}", expired.short_code), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("proxies: []"), "过期套餐不应导出节点：{body}");
    }

    #[tokio::test]
    async fn exhausted_package_is_not_eligible_for_subscription() {
        let (app, state, _short_code) = setup().await;

        let user = repo::users::create(
            &state.db.pool,
            NewUser {
                username: "exhausted-user".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let package = packages::list(&state.db.pool).await.unwrap().remove(0);
        let item = user_packages::create(
            &state.db.pool,
            &user.id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        repo::user_packages::set_used_bytes(&state.db.pool, &item.id, package.quota_bytes.unwrap())
            .await
            .unwrap();

        // 用尽与过期、禁用共用同一套 is_usable 口径，订阅端不应再导出节点。
        let (status, _headers, body) =
            get(&app, &format!("/api/v1/sub/{}", user.short_code), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("proxies: []"), "用尽套餐不应导出节点：{body}");
    }

    #[tokio::test]
    async fn unsupported_target_is_400_with_supported_formats() {
        let (app, _state, short_code) = setup().await;

        // hiddify 未注册；egern 已注册，不能再拿它当「未知格式」的样本。
        let (status, _headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=hiddify"),
            None,
        )
        .await;

        assert_eq!(status, StatusCode::BAD_REQUEST);
        let error = body.as_str();
        assert!(error.contains("hiddify"), "unexpected: {error}");
        // 注册表顺序稳定：不能因为换成 HashMap 而让 400 文案顺序漂移。
        assert!(
            error.contains(
                "clash / mihomo / stash / surge / egern / surfboard / loon / qx / singbox / uri / shadowrocket / v2ray / singbox-full / surge-full"
            ),
            "supported 列表顺序不稳定: {error}"
        );
        for supported in [
            "clash",
            "mihomo",
            "stash",
            "surge",
            "egern",
            "loon",
            "qx",
            "surfboard",
            "singbox",
            "shadowrocket",
            "uri",
            "v2ray",
            "singbox-full",
            "surge-full",
        ] {
            assert!(error.contains(supported), "缺少格式 {supported}: {error}");
        }
    }

    #[tokio::test]
    async fn target_and_user_agent_pick_the_exporter() {
        let (app, _state, short_code) = setup().await;

        let (status, headers, body) =
            get(&app, &format!("/api/v1/sub/{short_code}?target=uri"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(header_str(&headers, "content-type")
            .unwrap()
            .contains("text/plain"));
        let lines: Vec<&str> = body.lines().filter(|line| !line.is_empty()).collect();
        assert_eq!(lines.len(), 2, "两个启用节点应各占一行：{body}");
        assert!(lines[0].starts_with("vless://"));
        assert!(lines[1].starts_with("trojan://"));

        // ?target=egern：Surge 兼容 profile + Egern 文件头，Content-Type 与 Surge 一致。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=egern"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            header_str(&headers, "content-type"),
            Some("text/plain; charset=utf-8")
        );
        assert!(body.starts_with("#!MANAGED-CONFIG\n"), "{body}");
        assert!(body.contains("[Proxy]"), "{body}");
        assert!(body.contains("[Rule]"), "{body}");

        // ?target=mihomo：完整 YAML（含 dns / ipv6 / 两个固定分组）。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=mihomo"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            header_str(&headers, "content-type"),
            Some("text/yaml; charset=utf-8")
        );
        assert!(body.starts_with("mixed-port: 7890\n"), "{body}");
        assert!(body.contains("\nipv6: true\n"), "{body}");
        assert!(body.contains("\nproxy-groups:\n"), "{body}");
        assert!(
            body.contains("\n    - https://1.1.1.1/dns-query\n"),
            "{body}"
        );

        // ?target=singbox-full：完整 JSON（log / dns / inbounds / outbounds / route）。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=singbox-full"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            header_str(&headers, "content-type"),
            Some("application/json; charset=utf-8")
        );
        let parsed: serde_json::Value =
            serde_json::from_str(&body).expect("singbox-full 必须是合法 JSON");
        for key in ["log", "dns", "inbounds", "outbounds", "route"] {
            assert!(parsed.get(key).is_some(), "缺少顶层小节 {key}: {body}");
        }
        assert_eq!(parsed["inbounds"][0]["type"], "mixed");
        assert_eq!(parsed["route"]["final"], "selector");

        // ?target=surge-full：四段齐全的完整 profile。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=surge-full"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            header_str(&headers, "content-type"),
            Some("text/plain; charset=utf-8")
        );
        assert!(body.starts_with("[General]\n"), "{body}");
        for section in ["[Proxy]", "[Proxy Group]", "[Rule]"] {
            assert!(body.contains(section), "缺少段落 {section}: {body}");
        }

        // UA 嗅探：Egern 自带 UA 也选 egern。
        let (status, _headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}"),
            Some("Egern/1.0 CFNetwork"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.starts_with("#!MANAGED-CONFIG\n"), "{body}");

        // UA 嗅探：Shadowrocket 得到 base64 的 URI 列表。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}"),
            Some("Shadowrocket/2.2.0 CFNetwork"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(header_str(&headers, "content-type")
            .unwrap()
            .contains("text/plain"));
        let decoded = STANDARD
            .decode(body.trim())
            .expect("Shadowrocket 订阅必须是 base64");
        assert!(String::from_utf8(decoded).unwrap().starts_with("vless://"));

        // clash UA 得到 YAML。
        let (status, _headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}"),
            Some("clash-verge/1.5.0 mihomo"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("proxy-groups:"));
    }

    #[tokio::test]
    async fn unknown_short_code_and_disabled_user_are_404() {
        let (app, state, short_code) = setup().await;

        let (status, _headers, _body) = get(&app, "/api/v1/sub/does-not-exist", None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        repo::users::update(
            &state.db.pool,
            &repo::users::find_by_short_code(&state.db.pool, &short_code)
                .await
                .unwrap()
                .unwrap()
                .id,
            repo::users::UpdateUser {
                status: Some("disabled".into()),
                quota_bytes: Patch::Missing,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, _headers, _body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    /// 订阅入口按 IP 限流：正常请求 200，超限 429 + Retry-After；
    /// 被挡住的请求不查短码（未知短码也拿 429 而不是 404）、不写拉取记录，
    /// 响应体也不回显短码。
    #[tokio::test]
    async fn subscription_endpoint_rate_limits_short_code_enumeration() {
        let (app, state, short_code) = setup_with_sub_limit(1).await;
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();
        let ip = "203.0.113.210";
        let uri = format!("/api/v1/sub/{short_code}");

        let (status, _headers, _body) = get_from(&app, &uri, None, Some(ip)).await;
        assert_eq!(status, StatusCode::OK, "额度内的正常拉取必须成功");
        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            1,
            "成功拉取写一条记录"
        );

        let (status, headers, body) = get_from(&app, &uri, None, Some(ip)).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert!(
            headers.get(header::RETRY_AFTER).is_some(),
            "429 必须带 Retry-After"
        );
        assert!(
            body.contains("subscribe.rate_limited"),
            "错误码要能区分订阅限流：{body}"
        );
        assert!(!body.contains(&short_code), "限流响应不能回显短码：{body}");

        // 换一个不存在的短码也被 429 挡住：不能靠响应差异枚举短码。
        let (status, _headers, body) =
            get_from(&app, "/api/v1/sub/does-not-exist", None, Some(ip)).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert!(
            !body.contains("does-not-exist"),
            "枚举请求同样不能回显短码：{body}"
        );

        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            1,
            "被限流的失败请求不能写拉取记录"
        );

        // 另一个 IP 有独立额度：限流维度是客户端 IP，不是短码。
        let (status, _headers, _body) = get_from(&app, &uri, None, Some("203.0.113.211")).await;
        assert_eq!(status, StatusCode::OK, "不同 IP 不共享计数");

        // 与公开状态页是两份额度：订阅桶打满后公开页不应被 429。
        let (status, _headers, _body) =
            get_from(&app, "/api/v1/public/status", None, Some(ip)).await;
        assert_ne!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "订阅限流不能消耗公开状态页额度"
        );
    }

    /// 成功渲染才记一条拉取日志；404（不存在 / 禁用）一条都不写。
    #[tokio::test]
    async fn successful_fetch_is_logged_with_client_target_and_ip() {
        let (app, state, short_code) = setup().await;
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            0
        );

        // 不存在的短码：404，且不落库。
        let (status, _, _) = get_from(
            &app,
            "/api/v1/sub/does-not-exist",
            Some("clash-verge/1.7.7"),
            Some("203.0.113.41"),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            0,
            "404 不能记拉取"
        );

        // 成功：UA 嗅探到 clash，记录客户端类别、导出器 id 与规范化 IP。
        let (status, _, body) = get_from(
            &app,
            &format!("/api/v1/sub/{short_code}"),
            Some("clash-verge/1.7.7"),
            Some("::ffff:203.0.113.42"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = repo::subscription_fetches::list_for_user(&state.db.pool, &user.id, 10)
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].short_code, short_code);
        assert_eq!(items[0].ip.as_deref(), Some("203.0.113.42"));
        assert_eq!(items[0].client, "clash");
        assert_eq!(items[0].target, "clash");
        assert_eq!(items[0].user_agent.as_deref(), Some("clash-verge/1.7.7"));
        assert!(items[0].is_new_client, "第一次出现的客户端");
        assert!(items[0].fetched_at > 0);

        // 禁用用户：仍然 404，不追加记录。
        repo::users::update(
            &state.db.pool,
            &user.id,
            repo::users::UpdateUser {
                status: Some("disabled".into()),
                quota_bytes: Patch::Missing,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, _, _) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            1,
            "禁用后的 404 不能记拉取"
        );
    }

    /// 泄露预警不能只在用户打开门户的 GET 接口才入队：仅发生可疑订阅拉取
    /// （同一 10 分钟窗口 3 个不同 IP）后，outbox 里必须已经有一条当天去重
    /// 的 leak 通知；全过程不调用 `/me/security/subscription-alert`。
    #[tokio::test]
    async fn suspicious_fetches_enqueue_a_daily_leak_alert_without_opening_the_portal() {
        let (app, state, short_code) = setup().await;
        let alice = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();
        repo::user_telegram::bind(
            &state.db.pool,
            &alice.id,
            "chat-alice",
            None,
            "zh-CN",
            repo::now(),
        )
        .await
        .unwrap();
        let uri = format!("/api/v1/sub/{short_code}");
        let browser = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/122.0 Safari/537.36";

        // 正常流量（单 IP）不误报。
        let (status, _, body) = get_from(&app, &uri, Some(browser), Some("203.0.113.1")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
                .await
                .unwrap()
                .is_empty(),
            "单个 IP 的正常拉取不能产生泄露预警"
        );

        // 同一 10 分钟窗口内的第二、第三个 IP：拉取成功后立即入队。
        for ip in ["203.0.113.2", "203.0.113.3"] {
            let (status, _, body) = get_from(&app, &uri, Some(browser), Some(ip)).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
            .await
            .unwrap();
        assert_eq!(
            rows.len(),
            1,
            "无需调用 me security 接口也应入队一条泄露预警"
        );
        assert_eq!(rows[0].kind, "leak");
        assert!(
            !rows[0].payload_json.contains("203.0.113."),
            "payload 不能带明文 IP：{}",
            rows[0].payload_json
        );
        assert!(rows[0].dedupe_key.starts_with("leak:"));
        assert!(rows[0].dedupe_key.contains(&alice.id));
        assert!(rows[0].payload_json.contains("multiple_ips"));

        // 同一自然日继续拉取：即便再多 IP 也只保留一条（dedupe_key 不变）。
        let (status, _, body) = get_from(&app, &uri, Some(browser), Some("203.0.113.4")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
                .await
                .unwrap()
                .len(),
            1,
            "同一自然日不能重复入队"
        );

        // 另一个用户（已绑定但流量正常）：不会被 alice 的预警波及，自己也不谈误报。
        let bob = repo::users::create(
            &state.db.pool,
            NewUser {
                username: "bob".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: Some(10_000),
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        repo::user_telegram::bind(
            &state.db.pool,
            &bob.id,
            "chat-bob",
            None,
            "zh-CN",
            repo::now(),
        )
        .await
        .unwrap();
        let (status, _, _) = get_from(
            &app,
            &format!("/api/v1/sub/{}", bob.short_code),
            Some(browser),
            Some("203.0.113.9"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            repo::user_telegram::list_outbox(&state.db.pool, &bob.id, 10)
                .await
                .unwrap()
                .is_empty(),
            "正常流量的其它用户不能被打上泄露预警"
        );
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
                .await
                .unwrap()
                .len(),
            1,
            "bob 的拉取不能让 alice 的通知重复/变化"
        );
    }

    /// 未绑定 Telegram 的用户：即使可疑拉取也不占 outbox（no-op，不报错）。
    #[tokio::test]
    async fn suspicious_fetches_for_unbound_user_are_a_noop() {
        let (app, state, short_code) = setup().await;
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();
        let browser = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/122.0 Safari/537.36";
        for ip in ["203.0.113.11", "203.0.113.12", "203.0.113.13"] {
            let (status, _, body) = get_from(
                &app,
                &format!("/api/v1/sub/{short_code}"),
                Some(browser),
                Some(ip),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        assert!(
            repo::user_telegram::list_outbox(&state.db.pool, &user.id, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    /// 写拉取日志失败不能影响订阅本身：旁路表异常时仍然返回 200。
    #[tokio::test]
    async fn log_write_failure_still_returns_the_subscription() {
        let (app, state, short_code) = setup().await;
        // 让写路径必然失败：删掉旁路日志表（等价于手工误删 / 恢复时缺表）。
        sqlx::query("DROP TABLE subscription_fetches")
            .execute(&state.db.pool)
            .await
            .unwrap();

        let (status, _headers, body) = get_from(
            &app,
            &format!("/api/v1/sub/{short_code}"),
            Some("clash-verge/1.7.7"),
            Some("203.0.113.42"),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "日志写入失败不能把订阅 200 变 500：{body}"
        );
        assert!(!body.is_empty(), "订阅内容必须正常返回");
    }

    /// 客户端类别由 UA 决定；`target` 记录真正渲染的导出器。
    #[tokio::test]
    async fn fetch_log_classifies_clients_and_records_the_real_target() {
        let (app, state, short_code) = setup().await;
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();

        let cases = [
            (
                "Mozilla/5.0 (Macintosh) Chrome/122.0 Safari/537.36",
                "browser",
                "clash",
            ),
            // UA 嗅探当前默认给完整配置；旧片段只在显式 ?target=singbox 时提供。
            ("sing-box 1.14.9", "singbox", "singbox-full"),
            ("v2rayN/6.42", "v2rayn", "v2ray"),
            (
                "Shadowrocket/2.2.0 CFNetwork",
                "shadowrocket",
                "shadowrocket",
            ),
            ("curl/8.5.0", "other", "clash"),
        ];
        for (ua, client, target) in cases {
            let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), Some(ua)).await;
            assert_eq!(status, StatusCode::OK, "UA {ua}: {body}");
            let items = repo::subscription_fetches::list_for_user(&state.db.pool, &user.id, 1)
                .await
                .unwrap();
            assert_eq!(items[0].user_agent.as_deref(), Some(ua));
            assert_eq!(items[0].client, client, "UA {ua}");
            assert_eq!(items[0].target, target, "UA {ua}");
        }

        // 显式 target 优先于 UA：格式与 client 类别各自独立。
        let (status, _, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=singbox"),
            Some("curl/8.5.0"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = repo::subscription_fetches::list_for_user(&state.db.pool, &user.id, 1)
            .await
            .unwrap();
        assert_eq!(items[0].target, "singbox");
        assert_eq!(items[0].client, "other");
    }

    /// 不支持的格式在渲染前就 400，不能留下「拉取成功」的假记录。
    #[tokio::test]
    async fn unsupported_target_is_not_recorded() {
        let (app, state, short_code) = setup().await;
        let user = repo::users::find_by_short_code(&state.db.pool, &short_code)
            .await
            .unwrap()
            .unwrap();

        let (status, _, _) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=nope"),
            Some("clash-verge/1.7.7"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            repo::subscription_fetches::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            0
        );
    }

    /// 禁用节点不能出现在订阅里；重新启用后必须立刻出现。
    ///
    /// 这条覆盖「停用/删除节点后客户端不该再拿到旧凭据」的服务端一侧：
    /// 我们是只读端点（不处理客户端缓存），但每次请求都必须按当前 enabled 过滤。
    #[tokio::test]
    async fn disabled_nodes_never_appear_in_the_subscription() {
        let (app, state, short_code) = setup().await;
        let uri = format!("/api/v1/sub/{short_code}");

        let (status, _, body) = get(&app, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !body.contains("禁用节点"),
            "禁用节点不能出现在订阅里：{body}"
        );

        // 重新启用后必须出现，证明上面的缺失真的是 enabled 过滤而不是名字写错。
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        let disabled = repo::nodes::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap()
            .into_iter()
            .find(|node| node.tag == "disabled")
            .expect("setup 里应有禁用节点");
        repo::nodes::update(
            &state.db.pool,
            &disabled.id,
            repo::nodes::UpdateNode {
                enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, _, body) = get(&app, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("禁用节点"), "启用后节点必须重新出现：{body}");
    }

    /// 旧 TLS 节点没绑证书 / 片段里也没有可用证书：apply 会跳过，订阅也必须
    /// 过滤掉，否则客户端会拿到一份「订阅里有、服务器上没有」的规则。
    #[tokio::test]
    async fn legacy_tls_without_cert_is_not_exported() {
        let (app, state, short_code) = setup().await;
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            NewNode {
                tag: Some("legacy-tls-no-cert".into()),
                name: "旧 TLS 无证书".into(),
                protocol: "trojan".into(),
                transport: "ws".into(),
                security: "tls".into(),
                port: 9444,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {
                        "network": "ws",
                        "security": "tls",
                        "tlsSettings": {"serverName": "old.example.com"},
                        "wsSettings": {"path": "/ws"}
                    }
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

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !body.contains("旧 TLS 无证书"),
            "旧 TLS 缺证书节点不能出现在订阅里：{body}"
        );
        // 其它正常节点仍在，证明不是整份订阅被滤空。
        assert!(body.contains("香港-REALITY"), "{body}");
    }

    /// 删除节点：管理端删除后订阅立即消失（下载端也通过同一过滤）。
    #[tokio::test]
    async fn deleting_a_node_removes_it_from_the_subscription() {
        let (app, state, short_code) = setup().await;
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        let target = repo::nodes::list_by_server(&state.db.pool, &server.id)
            .await
            .unwrap()
            .into_iter()
            .find(|node| node.tag == "jp-trojan")
            .expect("setup 里应有 jp-trojan");

        let (_, _, before) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert!(before.contains("日本-WS-TLS"), "{before}");

        let admin = repo::users::create(
            &state.db.pool,
            NewUser {
                username: "admin".into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (token, _) = repo::sessions::create(&state.db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(format!("/api/v1/nodes/{}", target.id))
                    .header(header::COOKIE, cookie.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let (status, _, after) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !after.contains("日本-WS-TLS"),
            "删除节点后订阅必须立即消失：{after}"
        );
        assert!(after.contains("香港-REALITY"), "{after}");

        // 删除同时触发 apply，服务器配置版本立刻前进。
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/v1/servers")
                    .header(header::COOKIE, cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let servers_body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            servers_body["items"][0]["config_version"], 1,
            "删除节点必须触发一次新的配置下发：{servers_body}"
        );
    }

    /// SS2022 AES-128 的订阅凭据必须与下发配置逐字节一致，且用户密钥是 16 字节。
    ///
    /// 32 字节的 per-user key 会让 Xray 拒绝加载整份配置；订阅若不等长，
    /// 客户端则表现为「密码错误」——两种都是不可接受的静默失败。
    #[tokio::test]
    async fn ss2022_aes_128_credentials_match_between_config_and_subscription() {
        let (app, state, short_code) = setup().await;
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        let server_key = STANDARD.encode([7u8; 16]);
        let node = repo::nodes::create(
            &state.db.pool,
            &server.id,
            NewNode {
                tag: Some("ss-2022".into()),
                name: "新加坡-SS2022".into(),
                protocol: "shadowsocks".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 8388,
                public_port: None,
                config_json: json!({
                    "settings": {
                        "method": "2022-blake3-aes-128-gcm",
                        "password": server_key,
                        "network": "tcp,udp"
                    }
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

        let alice = user_by_name(&state, "alice").await;
        let secret =
            pierwave_domain::credentials::master_secret(&state.db.pool, state.db.secret_key())
                .await
                .unwrap();
        let user_key =
            pierwave_domain::credentials::ss2022_user_key_len(&secret, &alice.id, &node.id, 16);
        assert_eq!(STANDARD.decode(&user_key).unwrap().len(), 16);

        // 1) 下发配置里的 client：只带 16 字节 password，不带 method。
        let rendered = crate::routes::desired::render(&state, &server, "http://127.0.0.1:8787")
            .await
            .unwrap();
        let inbound = rendered.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] == "ss-2022")
            .expect("SS2022 节点必须有入站");
        let client = inbound["settings"]["clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|client| client["email"] == format!("{}@ss-2022", alice.id))
            .expect("alice 的 client 必须被注入");
        assert_eq!(client["password"], user_key);
        assert_eq!(
            STANDARD
                .decode(client["password"].as_str().unwrap())
                .unwrap()
                .len(),
            16
        );
        assert!(
            client.get("method").is_none(),
            "SS2022 的 user 不能带 method"
        );

        // 2) 订阅里的 `ss://base64(method:ServerPassword:UserPassword)`。
        let (status, _, body) =
            get(&app, &format!("/api/v1/sub/{short_code}?target=uri"), None).await;
        assert_eq!(status, StatusCode::OK);
        let line = body
            .lines()
            .find(|line| line.starts_with("ss://"))
            .expect("订阅里应有 ss 节点");
        let (userinfo, _rest) = line
            .trim()
            .strip_prefix("ss://")
            .unwrap()
            .split_once('@')
            .unwrap();
        let decoded = URL_SAFE_NO_PAD.decode(userinfo).unwrap();
        assert_eq!(
            String::from_utf8(decoded).unwrap(),
            format!("2022-blake3-aes-128-gcm:{server_key}:{user_key}"),
            "订阅密码必须与下发配置逐字节一致"
        );
    }

    #[tokio::test]
    async fn subscription_uses_the_public_port_and_keeps_null_unchanged() {
        let (app, state, short_code) = setup().await;
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        let nodes = repo::nodes::list_enabled_by_server(&state.db.pool, &server.id)
            .await
            .unwrap();
        let reality = nodes
            .iter()
            .find(|node| node.tag == "hk-reality")
            .cloned()
            .unwrap();

        // NULL：旧行为，443 原样出现。
        let (status, _, body) =
            get(&app, &format!("/api/v1/sub/{short_code}?target=uri"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains(&format!("{}:443", ADDRESS)),
            "public_port = NULL 时必须继续输出监听端口：{body}"
        );
        assert!(!body.contains(":40001"), "{body}");

        // 设置对外端口后，订阅里的连接地址切换为公网端口，监听端口不变。
        repo::nodes::update(
            &state.db.pool,
            &reality.id,
            repo::nodes::UpdateNode {
                public_port: pierwave_domain::models::Patch::Value(40001),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, _, body) =
            get(&app, &format!("/api/v1/sub/{short_code}?target=uri"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains(&format!("{}:40001", ADDRESS)),
            "订阅必须使用对外端口：{body}"
        );
        assert!(!body.contains(&format!("{}:443", ADDRESS)), "{body}");

        // Clash 同样使用对外端口。
        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("    port: 40001\n"), "{body}");
        assert!(!body.contains("    port: 443\n"), "{body}");

        // 落库后监听端口保持原值：对外端口只影响订阅，不影响下发。
        let stored = repo::nodes::find_by_id(&state.db.pool, &reality.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.port, 443, "对外端口不能改变监听端口");
        assert_eq!(stored.public_port, Some(40001));
    }

    #[tokio::test]
    async fn duplicate_node_names_across_servers_are_made_unique() {
        let (app, state, short_code) = setup().await;

        // 第二台服务器上放一个和第一台同名的节点。
        let (server, _token) = servers::create(&state.db.pool, "jp-1", "198.51.100.7", "external")
            .await
            .unwrap();
        repo::nodes::create(
            &state.db.pool,
            &server.id,
            NewNode {
                tag: Some("hk-reality".into()),
                name: "香港-REALITY".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "tls".into(),
                port: 443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {
                        "network": "tcp",
                        "security": "tls",
                        "tlsSettings": {
                            "serverName": "a.com",
                            "certificates": [{
                                "certificateFile": "/etc/pierwave/a.crt",
                                "keyFile": "/etc/pierwave/a.key"
                            }]
                        }
                    }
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

        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("\"香港-REALITY (2)\""));

        // mihomo 与 clash 共用端点里 `dedupe_names` 的结果，名字必须同样带序号。
        let (status, _headers, mihomo) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=mihomo"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(mihomo.contains("\"香港-REALITY (2)\""), "{mihomo}");

        // 两个完整配置格式同样复用 `dedupe_names` 的结果。
        for target in ["singbox-full", "surge-full"] {
            let (status, _headers, body) = get(
                &app,
                &format!("/api/v1/sub/{short_code}?target={target}"),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert!(
                body.contains("香港-REALITY (2)"),
                "{target} 必须复用去重后的节点名：{body}"
            );
        }
    }

    #[tokio::test]
    async fn package_node_scope_filters_subscription_nodes() {
        let (app, state, short_code) = setup().await;

        // 未设范围 → 两个启用节点都导出。
        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("香港-REALITY"));
        assert!(body.contains("日本-WS-TLS"));

        let package = packages::list(&state.db.pool).await.unwrap().remove(0);
        let server = servers::list(&state.db.pool).await.unwrap().remove(0);
        let nodes = repo::nodes::list_enabled_by_server(&state.db.pool, &server.id)
            .await
            .unwrap();
        let first = nodes[0].id.clone();

        // 只绑第一个节点 → 订阅里不再出现第二个。
        packages::update(
            &state.db.pool,
            &package.id,
            packages::UpdatePackage {
                node_ids: Patch::Value(vec![first]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.contains("香港-REALITY"));
        assert!(!body.contains("日本-WS-TLS"), "范围外节点不应导出：{body}");

        // 范围改成空数组 → 有可用套餐也返回空 proxies。
        packages::update(
            &state.db.pool,
            &package.id,
            packages::UpdatePackage {
                node_ids: Patch::Value(Vec::new()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("proxies: []"),
            "空范围应返回空 proxies：{body}"
        );
        assert!(!body.contains("香港-REALITY"));
    }

    /// 账户总额度用尽后，即使套餐实例还有额度，订阅也必须为空。
    #[tokio::test]
    async fn total_quota_exhaustion_empties_subscription() {
        let (app, state, short_code) = setup().await;

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            !body.contains("proxies: []"),
            "总额度充足时应导出节点：{body}"
        );

        // 把用户推到总额度上限（setup 里 quota_bytes = 10_000）
        let user = repo::users::find_by_username(&state.db.pool, "alice")
            .await
            .unwrap()
            .unwrap();
        repo::users::add_used_bytes(&state.db.pool, &user.id, 10_000)
            .await
            .unwrap();

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "断流不是错误态");
        assert!(
            body.contains("proxies: []"),
            "超出总额度后订阅应为空：{body}"
        );
    }

    async fn create_template(
        state: &AppState,
        name: &str,
        rules: &[&str],
        is_default: bool,
    ) -> String {
        rule_templates::create(
            &state.db.pool,
            NewRuleTemplate {
                name: name.into(),
                description: String::new(),
                rules: rules.iter().map(|rule| rule.to_string()).collect(),
                is_default,
            },
        )
        .await
        .unwrap()
        .id
    }

    /// 把模板绑到用户级（第二条优先级）。
    async fn bind_user(state: &AppState, user_id: &str, template_id: &str) {
        repo::users::update(
            &state.db.pool,
            user_id,
            repo::users::UpdateUser {
                rule_template_id: Patch::Value(template_id.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    /// 把模板绑到套餐级（第三条优先级）。
    async fn bind_package(state: &AppState, package_id: &str, template_id: &str) {
        packages::update(
            &state.db.pool,
            package_id,
            packages::UpdatePackage {
                rule_template_id: Patch::Value(template_id.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn only_package(state: &AppState) -> pierwave_domain::models::Package {
        packages::list(&state.db.pool).await.unwrap().remove(0)
    }

    async fn user_by_name(state: &AppState, username: &str) -> User {
        repo::users::find_by_username(&state.db.pool, username)
            .await
            .unwrap()
            .unwrap()
    }

    #[tokio::test]
    async fn rule_query_overrides_user_binding() {
        let (app, state, short_code) = setup().await;
        let alice = user_by_name(&state, "alice").await;
        let user_template = create_template(
            &state,
            "用户级",
            &["DOMAIN-SUFFIX,user.example,DIRECT", "MATCH,DIRECT"],
            false,
        )
        .await;
        let query_template = create_template(
            &state,
            "链接级",
            &["DOMAIN-SUFFIX,query.example,PROXY", "MATCH,PROXY"],
            false,
        )
        .await;
        bind_user(&state, &alice.id, &user_template).await;

        // 不传 ?rule= 时用户绑定生效。
        let (_, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert!(
            body.contains("DOMAIN-SUFFIX,user.example,DIRECT"),
            "用户绑定应生效：{body}"
        );

        // ?rule= 仍然压过用户绑定。
        let (status, _, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?rule={query_template}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("DOMAIN-SUFFIX,query.example,PROXY"),
            "?rule= 应压过用户绑定：{body}"
        );
        assert!(
            !body.contains("DOMAIN-SUFFIX,user.example,DIRECT"),
            "用户绑定不应同时出现：{body}"
        );
    }

    #[tokio::test]
    async fn user_binding_overrides_package_binding() {
        let (app, state, short_code) = setup().await;
        let alice = user_by_name(&state, "alice").await;
        let package = only_package(&state).await;
        let user_template = create_template(
            &state,
            "用户级",
            &["DOMAIN-SUFFIX,user.example,DIRECT", "MATCH,DIRECT"],
            false,
        )
        .await;
        let package_template = create_template(
            &state,
            "套餐级",
            &["DOMAIN-SUFFIX,package.example,PROXY", "MATCH,PROXY"],
            false,
        )
        .await;
        bind_package(&state, &package.id, &package_template).await;
        bind_user(&state, &alice.id, &user_template).await;

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("DOMAIN-SUFFIX,user.example,DIRECT"),
            "用户绑定应压过套餐绑定：{body}"
        );
        assert!(
            !body.contains("DOMAIN-SUFFIX,package.example,PROXY"),
            "套餐绑定不应生效：{body}"
        );
    }

    #[tokio::test]
    async fn package_binding_overrides_global_default() {
        let (app, state, short_code) = setup().await;
        let package = only_package(&state).await;
        let package_template = create_template(
            &state,
            "套餐级",
            &["DOMAIN-SUFFIX,package.example,PROXY", "MATCH,PROXY"],
            false,
        )
        .await;
        bind_package(&state, &package.id, &package_template).await;

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("DOMAIN-SUFFIX,package.example,PROXY"),
            "套餐绑定应压过全局默认：{body}"
        );
        assert!(
            !body.contains("GEOIP,CN,DIRECT"),
            "迁移自带的全局默认不应生效：{body}"
        );
    }

    #[tokio::test]
    async fn current_package_uses_latest_unexpired_instance() {
        let (app, state, short_code) = setup().await;
        let alice = user_by_name(&state, "alice").await;

        let first = only_package(&state).await;
        let first_template = create_template(
            &state,
            "旧套餐",
            &["DOMAIN-SUFFIX,old.example,DIRECT", "MATCH,DIRECT"],
            false,
        )
        .await;
        bind_package(&state, &first.id, &first_template).await;

        // 新实例已过期：不能盖掉仍未过期的旧实例。
        let expired = packages::create(
            &state.db.pool,
            packages::NewPackage {
                name: "过期套餐".into(),
                quota_bytes: Some(10_000),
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
        let expired_template = create_template(
            &state,
            "过期套餐模板",
            &["DOMAIN-SUFFIX,expired.example,PROXY", "MATCH,PROXY"],
            false,
        )
        .await;
        bind_package(&state, &expired.id, &expired_template).await;
        user_packages::create(
            &state.db.pool,
            &alice.id,
            user_packages::NewUserPackage {
                package_id: expired.id.clone(),
                quota_override: None,
                expires_at: Some(1),
                reset_day: None,
            },
            &expired,
        )
        .await
        .unwrap();

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("DOMAIN-SUFFIX,old.example,DIRECT"),
            "过期实例不应成为当前套餐：{body}"
        );
        assert!(
            !body.contains("DOMAIN-SUFFIX,expired.example,PROXY"),
            "过期实例的模板不应生效：{body}"
        );

        // 再来一个未过期的新实例：同优先级下取最新一条。
        let newest = packages::create(
            &state.db.pool,
            packages::NewPackage {
                name: "新套餐".into(),
                quota_bytes: Some(10_000),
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
        let newest_template = create_template(
            &state,
            "新套餐模板",
            &["DOMAIN-SUFFIX,new.example,PROXY", "MATCH,PROXY"],
            false,
        )
        .await;
        bind_package(&state, &newest.id, &newest_template).await;
        user_packages::create(
            &state.db.pool,
            &alice.id,
            user_packages::NewUserPackage {
                package_id: newest.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &newest,
        )
        .await
        .unwrap();

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("DOMAIN-SUFFIX,new.example,PROXY"),
            "多个未过期实例应取最新一条：{body}"
        );
        assert!(
            !body.contains("DOMAIN-SUFFIX,old.example,DIRECT"),
            "旧实例不应再生效：{body}"
        );
    }

    #[tokio::test]
    async fn deleted_template_binding_falls_back_without_error() {
        let (app, state, short_code) = setup().await;
        let alice = user_by_name(&state, "alice").await;
        let package = only_package(&state).await;
        let template = create_template(
            &state,
            "将被删除",
            &["DOMAIN-SUFFIX,gone.example,DIRECT", "MATCH,DIRECT"],
            false,
        )
        .await;
        bind_user(&state, &alice.id, &template).await;
        bind_package(&state, &package.id, &template).await;

        assert_eq!(
            rule_templates::delete(&state.db.pool, &template)
                .await
                .unwrap(),
            repo::rule_templates::DeleteOutcome::Deleted
        );

        // 外键 ON DELETE SET NULL 把两级绑定都清空，订阅回落而不是 502/404。
        let alice_after = repo::users::find_by_id(&state.db.pool, &alice.id)
            .await
            .unwrap();
        assert!(
            alice_after.rule_template_id.is_none(),
            "删除模板后用户绑定应被 SET NULL"
        );
        let package_after = packages::find_by_id(&state.db.pool, &package.id)
            .await
            .unwrap()
            .unwrap();
        assert!(
            package_after.rule_template_id.is_none(),
            "删除模板后套餐绑定应被 SET NULL"
        );

        let (status, _, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK, "绑定失效不应报错：{body}");
        assert!(
            body.contains("GEOIP,CN,DIRECT"),
            "删除模板后应回落到全局默认：{body}"
        );
        assert!(
            !body.contains("DOMAIN-SUFFIX,gone.example,DIRECT"),
            "被删模板的规则不应出现：{body}"
        );
    }

    #[tokio::test]
    async fn default_rule_template_drives_subscription_rules() {
        let (app, state, short_code) = setup().await;
        create_template(
            &state,
            "国内直连",
            &["DOMAIN-SUFFIX,corp.example,DIRECT", "MATCH,DIRECT"],
            true,
        )
        .await;

        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("  - \"DOMAIN-SUFFIX,corp.example,DIRECT\"\n  - \"MATCH,DIRECT\"\n"),
            "默认模板的规则应写进 YAML：{body}"
        );
        assert!(
            !body.contains("GEOIP,CN,DIRECT"),
            "旧的默认规则不应再出现：{body}"
        );
        assert!(!body.contains("MATCH,PROXY"), "旧的兜底不应再出现：{body}");
    }

    #[tokio::test]
    async fn rule_query_overrides_default_and_uri_export_is_unaffected() {
        let (app, state, short_code) = setup().await;
        let rule_id = create_template(
            &state,
            "只走直连",
            &["DOMAIN-SUFFIX,example.com,DIRECT", "MATCH,DIRECT"],
            false,
        )
        .await;

        let (status, _headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?rule={rule_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("  - \"DOMAIN-SUFFIX,example.com,DIRECT\"\n  - \"MATCH,DIRECT\"\n"),
            "?rule= 指定的模板应生效：{body}"
        );

        // 规则模板只影响 clash；URI 列表仍是每节点一行。
        let (status, headers, body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?target=uri&rule={rule_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(header_str(&headers, "content-type")
            .unwrap()
            .contains("text/plain"));
        let lines: Vec<&str> = body.lines().filter(|line| !line.is_empty()).collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("vless://"));
        assert!(!body.contains("rules:"), "URI 导出不应出现 YAML：{body}");
    }

    #[tokio::test]
    async fn unknown_rule_template_is_404() {
        let (app, _state, short_code) = setup().await;
        let (status, _headers, _body) = get(
            &app,
            &format!("/api/v1/sub/{short_code}?rule=does-not-exist"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn missing_default_template_falls_back_to_builtin_rules() {
        let (app, state, short_code) = setup().await;
        // 正常写路径现在拒绝取消最后一个默认；这里直接改库模拟历史 / 损坏
        // 数据，验证订阅渲染仍会回落到内置规则。
        sqlx::query("UPDATE rule_templates SET is_default = 0")
            .execute(&state.db.pool)
            .await
            .unwrap();

        let (status, _headers, body) = get(&app, &format!("/api/v1/sub/{short_code}"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            body.contains("rules:\n  - \"GEOIP,CN,DIRECT\"\n  - \"MATCH,PROXY\"\n"),
            "没有默认模板时应回落到内置规则：{body}"
        );
    }

    async fn create_subscription_template(
        state: &AppState,
        name: &str,
        group_name: &str,
    ) -> String {
        use pierwave_domain::repo::subscription_templates::NewSubscriptionTemplate;
        use pierwave_domain::subscription_template::SubscriptionGroup;
        let groups: Vec<SubscriptionGroup> = serde_json::from_value(json!([
            {"name": group_name, "type": "select", "filters": [{}]}
        ]))
        .unwrap();
        repo::subscription_templates::create(
            &state.db.pool,
            NewSubscriptionTemplate {
                name: name.into(),
                groups,
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn bind_user_subscription_template(
        state: &AppState,
        user_id: &str,
        template: Option<&str>,
    ) {
        repo::users::update(
            &state.db.pool,
            user_id,
            repo::users::UpdateUser {
                subscription_template_id: match template {
                    Some(id) => Patch::Value(id.to_string()),
                    None => Patch::Null,
                },
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn bind_package_subscription_template(
        state: &AppState,
        package_id: &str,
        template: Option<&str>,
    ) {
        packages::update(
            &state.db.pool,
            package_id,
            packages::UpdatePackage {
                subscription_template_id: match template {
                    Some(id) => Patch::Value(id.to_string()),
                    None => Patch::Null,
                },
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }

    async fn new_package_with_template(
        state: &AppState,
        name: &str,
        template: Option<&str>,
    ) -> pierwave_domain::models::Package {
        packages::create(
            &state.db.pool,
            packages::NewPackage {
                name: name.into(),
                quota_bytes: Some(10_000),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: template.map(str::to_string),
                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap()
    }

    /// 绑定优先级：用户 > 套餐 > 无模板；无模板时必须与升级前逐字节一致。
    #[tokio::test]
    async fn subscription_template_binding_priority_and_fallback() {
        let (app, state, short_code) = setup().await;
        let uri = format!("/api/v1/sub/{short_code}?target=clash");
        let alice = user_by_name(&state, "alice").await;
        let package = only_package(&state).await;

        let (_, _, baseline) = get(&app, &uri, None).await;
        assert!(baseline.contains("name: \"PROXY\""), "{baseline}");

        let package_template = create_subscription_template(&state, "套餐模板", "套餐组").await;
        bind_package_subscription_template(&state, &package.id, Some(&package_template)).await;
        let (_, _, body) = get(&app, &uri, None).await;
        assert!(body.contains("套餐组"), "套餐绑定应生效：{body}");
        assert!(body.contains("MATCH,套餐组"), "{body}");

        let user_template = create_subscription_template(&state, "用户模板", "用户组").await;
        bind_user_subscription_template(&state, &alice.id, Some(&user_template)).await;
        let (_, _, body) = get(&app, &uri, None).await;
        assert!(body.contains("用户组"), "用户绑定应压过套餐：{body}");
        assert!(!body.contains("套餐组"), "套餐绑定不应同时生效：{body}");
        assert!(body.contains("MATCH,用户组"), "{body}");

        // 解绑用户 → 回到套餐绑定。
        bind_user_subscription_template(&state, &alice.id, None).await;
        let (_, _, body) = get(&app, &uri, None).await;
        assert!(body.contains("套餐组"), "解绑用户后应回落到套餐：{body}");
        assert!(!body.contains("用户组"), "{body}");

        // 解绑套餐 → 无模板，输出必须与基线逐字节一致。
        bind_package_subscription_template(&state, &package.id, None).await;
        let (_, _, body) = get(&app, &uri, None).await;
        assert_eq!(body, baseline, "无模板时必须逐字节等于升级前的输出");
        assert!(body.contains("name: \"PROXY\""), "{body}");
    }

    /// 多个生效套餐时，取「绑定列非空的最新创建」那一个，而不是最新实例的列。
    #[tokio::test]
    async fn latest_bound_package_template_wins() {
        let (app, state, short_code) = setup().await;
        let uri = format!("/api/v1/sub/{short_code}?target=clash");
        let alice = user_by_name(&state, "alice").await;

        let old_package = only_package(&state).await;
        let old_template = create_subscription_template(&state, "旧模板", "旧组").await;
        bind_package_subscription_template(&state, &old_package.id, Some(&old_template)).await;

        // 更新的套餐也绑了模板。
        let new_template = create_subscription_template(&state, "新模板", "新组").await;
        let new_package = new_package_with_template(&state, "新套餐", Some(&new_template)).await;
        user_packages::create(
            &state.db.pool,
            &alice.id,
            user_packages::NewUserPackage {
                package_id: new_package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &new_package,
        )
        .await
        .unwrap();

        let (_, _, body) = get(&app, &uri, None).await;
        assert!(body.contains("新组"), "应取最新绑定模板的套餐：{body}");
        assert!(!body.contains("旧组"), "{body}");

        // 最新创建的套餐没绑模板：不能盖掉旧套餐明确配置过的模板
        // （这正是与规则模板「先取当前套餐再看绑定」的差异所在）。
        let unbound_latest = new_package_with_template(&state, "最新套餐", None).await;
        user_packages::create(
            &state.db.pool,
            &alice.id,
            user_packages::NewUserPackage {
                package_id: unbound_latest.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: None,
            },
            &unbound_latest,
        )
        .await
        .unwrap();
        let (_, _, body) = get(&app, &uri, None).await;
        assert!(
            body.contains("新组"),
            "未绑模板的新套餐不应覆盖旧绑定：{body}"
        );
    }

    /// 模板的组全部不命中：回落硬编码分组，而不是输出空 proxy-groups。
    #[tokio::test]
    async fn all_template_groups_empty_falls_back_to_hardcoded() {
        let (app, state, short_code) = setup().await;
        let uri = format!("/api/v1/sub/{short_code}?target=clash");
        let alice = user_by_name(&state, "alice").await;

        let (_, _, baseline) = get(&app, &uri, None).await;
        use pierwave_domain::repo::subscription_templates::NewSubscriptionTemplate;
        use pierwave_domain::subscription_template::SubscriptionGroup;
        let groups: Vec<SubscriptionGroup> = serde_json::from_value(json!([
            {"name": "韩国", "type": "select", "filters": [{"regions": ["KR"]}]}
        ]))
        .unwrap();
        let template = repo::subscription_templates::create(
            &state.db.pool,
            NewSubscriptionTemplate {
                name: "不命中".into(),
                groups,
            },
        )
        .await
        .unwrap()
        .id;
        bind_user_subscription_template(&state, &alice.id, Some(&template)).await;

        let (_, _, body) = get(&app, &uri, None).await;
        assert_eq!(body, baseline, "组全空时应逐字节等于硬编码输出");
    }
}
