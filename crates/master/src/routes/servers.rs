use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use pierwave_domain::billing::BillingMeta;
use pierwave_domain::models::{AgentUpgrade, Patch, Server};
use pierwave_domain::port_policy::{self, PortPolicy};
use pierwave_domain::release;
use pierwave_domain::repo;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::public_url::{self, PublicBaseKind};
use crate::state::AppState;

/// 服务器分组名最大字符数；空串 = 未分组。
pub(crate) const GROUP_NAME_MAX_CHARS: usize = 32;

/// Agent 一键安装脚本的固定路径（与 `routes::install::script` 一致）。
const AGENT_INSTALL_SCRIPT: &str = "/api/agent/install.sh";

/// 一条可直接复制的安装命令；明文 token 只出现在这里。
///
/// curl 参数按 base 选择：回环 `http://` 是本地开发，允许明文；其余一律
/// `--proto '=https' --tlsv1.2`。非回环的 `http://` 地址无法提供安装脚本
/// （`/api/agent/install.sh` 同样会拒绝），这里不输出必然失败的 curl 命令，
/// 改为提示管理员配置 HTTPS 或 `agent_base_url`。
fn install_command(base: &str, token: &str) -> String {
    if public_url::is_plaintext_non_loopback(base) {
        return install_https_required_notice(base);
    }
    // 不能再用 `curl ... | sudo bash`：curl 失败（400/连不上）时 bash 收到空输入
    // 仍然退出 0，安装脚本的失败被吞掉。先下载到 `mktemp` 创建的 0600 文件再
    // 执行，`&&` 保证 curl 失败时不执行任何东西且整条命令非 0；`trap` 覆盖正常
    // 退出与 Ctrl-C / 断线（HUP），不留带 token 的脚本。子 shell 避免把 trap /
    // umask 留在用户的交互 shell 里；面板按 `(umask 077; TMP=$(mktemp)` 前缀
    // 识别这是可执行的安装命令（见 `web/src/lib/publicBase.ts`）。
    format!(
        "(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f \"$TMP\"' 0 1 2 3 15; curl {} -fsSL \"{}{AGENT_INSTALL_SCRIPT}?token={token}\" -o \"$TMP\" && sudo bash \"$TMP\")",
        public_url::curl_proto_flags(base),
        base.trim_end_matches('/'),
    )
}

/// 非回环明文 base 时的安装提示：不伪装成可执行的 curl 命令。
fn install_https_required_notice(base: &str) -> String {
    format!(
        "无法生成安装命令：当前对外地址 {base} 不是 HTTPS（回环地址除外）。\
         请在「设置」中把「Agent 纳管地址」（agent_base_url）配置为 https://，\
         或让反向代理透传 X-Forwarded-Proto: https。\
         / Install command unavailable: the current public address {base} is not HTTPS \
         (loopback excepted). Set the agent base URL (agent_base_url) to https://, \
         or have the reverse proxy forward X-Forwarded-Proto: https."
    )
}

/// 升级 / 卸载命令从 Agent 本机的 config.toml 读取 token 与 master_url，
/// 面板不需要保存或再次展示明文 token。脚本本身也会优先使用本机配置。
const AGENT_LOCAL_COMMAND_PREFIX: &str = r#"TOKEN=$(sed -n 's/^token[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' /etc/pierwave-agent/config.toml); MASTER=$(sed -n 's/^master_url[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' /etc/pierwave-agent/config.toml); MASTER=$(printf '%s' "$MASTER" | sed 's#/*$##'); (umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; set --; case "$MASTER" in https://*) set -- --proto '=https' --tlsv1.2;; esac; curl "$@" -fsSL "$MASTER/api/agent/install.sh?token=$TOKEN" -o "$TMP" && sh "$TMP" "#;

/// 静态 Agent 命令：升级 / 卸载读取本机配置里的 token 与 master_url。
fn local_agent_command(subcommand: &str) -> String {
    format!("{AGENT_LOCAL_COMMAND_PREFIX}{subcommand})")
}

/// 回环 `http://` 安装地址的提示：安装命令只在本机（或其端口转发）有效，
/// 其它主机上的 Agent 根本连不到这个地址。提示同时写入响应和服务器
/// `commands.install_warning`，前端在 token / 安装命令旁展示。
const LOOPBACK_INSTALL_WARNING: &str = "当前安装地址是回环地址（仅本机可达），其它机器上的 Agent 无法连接。\
     请把「Agent 纳管地址」配置为服务器可访问的地址。 / \
     The install address is a loopback address (reachable from this machine only); \
     Agents on other machines cannot connect. Configure the Agent base URL to an address they can reach.";

fn install_warning(base: &str) -> Option<&'static str> {
    public_url::is_plaintext_loopback(base).then_some(LOOPBACK_INSTALL_WARNING)
}

/// 不依赖 token 的常驻命令；`install` 只有创建 / 重置响应里才有值。
///
/// upgrade / uninstall 的参数名与 Agent 生成脚本的子命令一致，
/// stop / restart 操作的是 Agent 自己的 systemd 单元。
fn commands_view(install: Option<&str>, base: &str) -> Value {
    json!({
        "install": install,
        "install_warning": install_warning(base),
        "upgrade": local_agent_command("upgrade"),
        "uninstall": local_agent_command("uninstall"),
        "stop": "systemctl stop pierwave-agent",
        "restart": "systemctl restart pierwave-agent",
    })
}

/// 管理端服务器 JSON：`Server` 的所有字段 + `commands`。
fn server_view(server: &Server, base: &str, install: Option<&str>) -> AppResult<Value> {
    let mut value = serde_json::to_value(server)
        .map_err(|error| AppError::Internal(anyhow::Error::from(error)))?;
    value["commands"] = commands_view(install, base);
    // 前端据此提示「网卡尚未验证」：nic_name 已保存，但 Agent 还没上报过
    // 网卡列表，无法确认它存在（也无法据此下发配置）。
    value["nic_unverified"] = json!(crate::nic::is_unverified(server.interfaces_reported_at));
    // 计费周期三列按读路径口径一起输出：旧列 `billing_cycle` 只作为派生镜像，
    // 不回显库里可能过期的原始值（例如手工改库留下 count=3 但旧列仍是 monthly）。
    // 非法 / 损坏的存量值按「未填写」处理，与公开页一致。
    let billing = BillingMeta::from_server(server);
    value["billing_cycle_count"] = json!(billing.billing_cycle_count);
    value["billing_cycle_unit"] = json!(billing.billing_cycle_unit);
    value["billing_cycle"] = json!(billing.billing_cycle);
    Ok(value)
}

/// 分组名：去首尾空白，空串 = 未分组；最长 32 个字符；拒绝控制字符。
pub(crate) fn normalize_group_name(raw: Option<&str>) -> AppResult<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let name = raw.trim();
    if name.is_empty() {
        return Ok(None);
    }
    if name.chars().count() > GROUP_NAME_MAX_CHARS {
        return Err(AppError::coded(
            "server.group_name_too_long",
            Some(json!({ "max": GROUP_NAME_MAX_CHARS })),
            format!(
                "分组名称最多 {GROUP_NAME_MAX_CHARS} 个字符 / Group name must be at most {GROUP_NAME_MAX_CHARS} characters"
            ),
        ));
    }
    if name.chars().any(char::is_control) {
        return Err(AppError::coded(
            "server.group_name_invalid",
            Some(json!({ "value": name })),
            "分组名称包含非法字符（不能包含换行、制表符等控制字符） / Group name contains invalid characters (newlines and tabs are not allowed)",
        ));
    }
    Ok(Some(name.to_string()))
}

/// 内网地址：去首尾空白；空串 = 清空（落 NULL）。地址格式不做 DNS/IP 校验，
/// 管理员可能填内部域名或 IPv6，这里只保证「空白 = 没有」这一条。
pub(crate) fn normalize_internal_address(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 把允许端口策略写回服务器，并同步内存里的响应字段。
async fn save_port_policy(
    state: &AppState,
    server: &mut Server,
    policy: &PortPolicy,
    internal_address: Option<String>,
) -> AppResult<()> {
    repo::servers::set_port_policy(
        &state.db.pool,
        &server.id,
        policy.start,
        policy.end,
        &policy.allow_json(),
    )
    .await?;
    repo::servers::set_internal_address(&state.db.pool, &server.id, internal_address.as_deref())
        .await?;
    server.port_start = policy.start;
    server.port_end = policy.end;
    server.port_allow_json = policy.allow_json();
    server.internal_address = internal_address;
    Ok(())
}

/// 把校验后的「费用与到期」写回服务器，并同步内存里**本次实际改动**的字段。
///
/// 参数是三态：`Missing` = 本次没改该列，`Null` = 清空，`Value` = 写入。
/// 合并后的快照只用于校验，不能整份覆盖：并发 PATCH 各自只写自己的列，
/// 没改的存量脏值也不会被顺带清成 NULL。
///
/// 计费周期的三列（数量 / 单位 / 旧列派生镜像）由调用方作为一组传入：
/// 改动任意一列都要三列一起写，否则旧客户端会读到与新列矛盾的周期。
#[allow(clippy::too_many_arguments)]
async fn save_billing(
    state: &AppState,
    server: &mut Server,
    paid_until: Patch<Option<&str>>,
    price_cents: Patch<Option<i64>>,
    currency: Patch<Option<&str>>,
    billing_cycle_count: Patch<Option<i64>>,
    billing_cycle_unit: Patch<Option<&str>>,
    billing_cycle: Patch<Option<&str>>,
) -> AppResult<()> {
    repo::servers::set_billing(
        &state.db.pool,
        &server.id,
        paid_until,
        price_cents,
        currency,
        billing_cycle_count,
        billing_cycle_unit,
        billing_cycle,
    )
    .await?;
    if paid_until.is_set() {
        server.paid_until = paid_until.value().flatten().map(str::to_string);
    }
    if price_cents.is_set() {
        server.price_cents = price_cents.value().flatten();
    }
    if currency.is_set() {
        server.currency = currency.value().flatten().map(str::to_string);
    }
    if billing_cycle_count.is_set() {
        server.billing_cycle_count = billing_cycle_count.value().flatten();
    }
    if billing_cycle_unit.is_set() {
        server.billing_cycle_unit = billing_cycle_unit.value().flatten().map(str::to_string);
    }
    if billing_cycle.is_set() {
        server.billing_cycle = billing_cycle.value().flatten().map(str::to_string);
    }
    Ok(())
}

/// 把一个费用字段转成仓储层的三态补丁：只有本次 PATCH 携带了该字段才写。
fn billing_column<T: Copy>(changed: bool, value: Option<T>) -> Patch<Option<T>> {
    if changed {
        Patch::Value(value)
    } else {
        Patch::Missing
    }
}

/// 价格 / 币种的成对补丁：只要本次携带任意一列，就把两列都写。
///
/// 两列在仓储层是同一条 `UPDATE` 的两个赋值，所以「同时写」= 同一事务内的
/// 一条语句，不会留下 `price_cents=200, currency=NULL` 的半对行。单列写入
/// 在并发清空交错时会产生这种行，因此这里是唯一的写入口。
fn billing_pair_patches(
    price_changed: bool,
    currency_changed: bool,
    price: Option<i64>,
    currency: Option<&str>,
) -> (Patch<Option<i64>>, Patch<Option<&str>>) {
    let pair_changed = price_changed || currency_changed;
    (
        billing_column(pair_changed, price),
        billing_column(pair_changed, currency),
    )
}

pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let servers = repo::servers::list_with_node_stats(&state.db.pool).await?;
    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    // 失败重试期间 pending 升级的最近错误直接带到行上（NEW-5）：面板无需逐台
    // 拉升级历史即可在「待升级」行提示最近一次失败原因；没有 pending 时为 null。
    let server_ids: Vec<String> = servers.iter().map(|row| row.server.id.clone()).collect();
    let pending_upgrades =
        repo::agent_upgrades::pending_by_server(&state.db.pool, &server_ids).await?;
    let items = servers
        .iter()
        .map(|row| {
            let mut value = server_view(&row.server, &base, None)?;
            // 只读聚合：不改表结构，列表查询时一次算出。
            value["node_count"] = json!(row.node_count);
            value["node_enabled_count"] = json!(row.node_enabled_count);
            value["node_protocols"] = json!(row.node_protocols);
            match pending_upgrades.get(&row.server.id) {
                Some(upgrade) => {
                    let error = upgrade.error.trim();
                    value["agent_upgrade_error"] = if error.is_empty() {
                        Value::Null
                    } else {
                        json!(error)
                    };
                    value["agent_upgrade_phase"] = json!(agent_upgrade_phase(upgrade));
                }
                None => {
                    value["agent_upgrade_error"] = Value::Null;
                    value["agent_upgrade_phase"] = Value::Null;
                }
            }
            Ok(value)
        })
        .collect::<AppResult<Vec<_>>>()?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateServer {
    pub name: String,
    pub address: String,
    #[serde(default = "default_xray_mode")]
    pub xray_mode: String,
    /// ISO 3166-1 alpha-2（如 CN / US / JP）；空 = 不填。
    #[serde(default)]
    pub country_code: Option<String>,
    /// 分组名；空串 = 未分组，最长 32 个字符。
    #[serde(default)]
    pub group_name: Option<String>,
    /// 到期日（`YYYY-MM-DD`）；省略 / null / 空串 = 未填写。
    #[serde(default)]
    pub paid_until: Option<String>,
    /// 价格（分）；省略 / null = 未填写。0..=999_999_999。
    #[serde(default)]
    pub price_cents: Option<i64>,
    /// 币种（3 位大写字母）；省略 / null / 空串 = 未填写。
    #[serde(default)]
    pub currency: Option<String>,
    /// 计费周期数量（1..=1200）；与 `billing_cycle_unit` 必须成对填写。
    #[serde(default)]
    pub billing_cycle_count: Option<i64>,
    /// 计费周期单位（month / year / once）；与 `billing_cycle_count` 必须成对填写。
    #[serde(default)]
    pub billing_cycle_unit: Option<String>,
    /// 旧版计费周期（monthly / yearly / once）；省略 / null / 空串 = 未填写。
    ///
    /// **兼容输入**：新客户端应改用 `billing_cycle_count` + `billing_cycle_unit`。
    /// 只给这一列时按 1 个月 / 1 年 / 一次性映射；新字段同时出现时以新字段为准。
    #[serde(default)]
    pub billing_cycle: Option<String>,
    /// 允许的端口区间起点（含）；省略 / null = 该侧不设边界。
    #[serde(default)]
    pub port_start: Option<i64>,
    /// 允许的端口区间终点（含）。
    #[serde(default)]
    pub port_end: Option<i64>,
    /// 区间外额外允许的端口；省略 / null = 没有额外端口。
    #[serde(default)]
    pub port_allow: Option<Vec<i64>>,
    /// 跳间寻址用的内网地址；省略 / null = 未填写。
    #[serde(default)]
    pub internal_address: Option<String>,
    /// 限定出入流量的网卡名；省略 / null / 空串 = 不限制。
    #[serde(default)]
    pub nic_name: Option<String>,
    /// 是否在公开状态页出现；省略 / false = 不公开，只有显式 true 才公开。
    #[serde(default)]
    pub public_visible: Option<bool>,
    /// 是否在公开状态页展示费用与到期；省略 / false = 不展示。
    #[serde(default)]
    pub public_billing_visible: Option<bool>,
}

fn default_xray_mode() -> String {
    "external".into()
}

/// 创建请求里的计费周期解析：新字段（数量 + 单位）优先，旧字段兜底。
///
/// 新字段只要出现一个就按新字段校验（缺另一半会在 `BillingMeta::validated`
/// 里报 `server.billing_cycle_pair_incomplete`）；两个新字段都没出现时才把
/// 旧字段 `billing_cycle` 映射成 1 个对应单位，保证旧客户端仍能创建。
fn resolve_create_cycle(
    count: Option<i64>,
    unit: Option<&str>,
    legacy: Option<&str>,
) -> Result<(Option<i64>, Option<String>), pierwave_domain::error::DomainError> {
    let unit_present = unit.is_some_and(|value| !value.trim().is_empty());
    if count.is_some() || unit_present {
        return Ok((count, unit.map(str::to_owned)));
    }
    Ok(match pierwave_domain::billing::legacy_cycle_pair(legacy)? {
        Some((count, unit)) => (Some(count), Some(unit.to_string())),
        None => (None, None),
    })
}

/// 国家/地区代码校验：空串 = 清空；否则必须是 ISO 3166-1 alpha-2 白名单内的
/// 两位大写字母。
///
/// 公开探针页用这两个字母转国旗 emoji，所以不接受小写、数字、三位代码，
/// 也不接受 `ZZ` / `XK` 这类非官方分配代码——宁可显示地球图标，也不猜国家。
pub(crate) fn normalize_country_code(raw: Option<&str>) -> AppResult<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let code = raw.trim();
    if code.is_empty() {
        return Ok(None);
    }
    if code.len() == 2
        && code.chars().all(|ch| ch.is_ascii_uppercase())
        && pierwave_domain::country::is_valid_country_code(code)
    {
        return Ok(Some(code.to_string()));
    }
    Err(AppError::coded(
        "server.country_code_invalid",
        Some(json!({ "value": code })),
        "国家/地区代码无效：请填写 ISO 3166-1 两位字母代码（如 CN / US / JP），或留空 / Invalid country/region code: enter an ISO 3166-1 two-letter code (e.g. CN / US / JP), or leave it empty",
    ))
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Json(req): Json<CreateServer>,
) -> AppResult<Json<serde_json::Value>> {
    user.require_admin()?;
    let name = req.name.trim();
    let address = req.address.trim();
    if name.is_empty() || address.is_empty() {
        return Err(AppError::coded(
            "server.name_address_required",
            None,
            "名称和地址不能为空",
        ));
    }
    if req.xray_mode != "external" {
        return Err(AppError::coded(
            "server.xray_mode_unsupported",
            Some(json!({ "mode": &req.xray_mode })),
            "目前只支持外置 Xray（external）；内联模式尚未实现",
        ));
    }
    let group_name = normalize_group_name(req.group_name.as_deref())?;
    let port_policy = PortPolicy::validated(
        req.port_start,
        req.port_end,
        req.port_allow.as_deref().unwrap_or_default(),
    )?;
    let internal_address = normalize_internal_address(req.internal_address.as_deref());
    let nic_name = crate::nic::normalize_nic_name(req.nic_name.as_deref());
    // 先校验再建行：非法费用不能留下半成品服务器。
    let (billing_cycle_count, billing_cycle_unit) = resolve_create_cycle(
        req.billing_cycle_count,
        req.billing_cycle_unit.as_deref(),
        req.billing_cycle.as_deref(),
    )?;
    let billing = BillingMeta::validated(
        req.paid_until.as_deref(),
        req.price_cents,
        req.currency.as_deref(),
        billing_cycle_count,
        billing_cycle_unit.as_deref(),
    )?;
    let (mut server, token) = repo::servers::create_with_country_and_group(
        &state.db.pool,
        name,
        address,
        &req.xray_mode,
        normalize_country_code(req.country_code.as_deref())?.as_deref(),
        group_name.as_deref(),
    )
    .await?;
    // 新建服务器的公开开关默认关闭：DB 迁移默认值保持 1（存量不变），但 API
    // 只有显式 true 才公开，避免刚建的服务器连同费用一起出现在匿名状态页。
    let public_visible = req.public_visible.unwrap_or(false);
    repo::servers::set_public_visible(&state.db.pool, &server.id, public_visible).await?;
    server.public_visible = public_visible;
    let public_billing_visible = req.public_billing_visible.unwrap_or(false);
    repo::servers::set_public_billing_visible(&state.db.pool, &server.id, public_billing_visible)
        .await?;
    server.public_billing_visible = Some(public_billing_visible);
    if public_visible {
        state.invalidate_public_visibility();
    }
    save_port_policy(&state, &mut server, &port_policy, internal_address).await?;
    // 新服务器还没有心跳，网卡列表为空：允许先保存 nic_name，响应里由
    // `server_view` 标成 `nic_unverified`，等 Agent 首次上报后再校验。
    if let Some(name) = &nic_name {
        repo::servers::set_nic_name(&state.db.pool, &server.id, Some(name)).await?;
        server.nic_name = Some(name.clone());
    }
    if !billing.is_empty() {
        save_billing(
            &state,
            &mut server,
            Patch::Value(billing.paid_until.as_deref()),
            Patch::Value(billing.price_cents),
            Patch::Value(billing.currency.as_deref()),
            Patch::Value(billing.billing_cycle_count),
            Patch::Value(billing.billing_cycle_unit.as_deref()),
            Patch::Value(billing.billing_cycle.as_deref()),
        )
        .await?;
    }
    // 明文 token 不落审计：它只该在创建响应里出现一次。
    crate::audit::record(
        &state,
        &user.0,
        "server.create",
        &server.id,
        json!({
            "name": &server.name,
            "address": &server.address,
            "xray_mode": &server.xray_mode,
            "group_name": &server.group_name,
            "paid_until": &server.paid_until,
            "price_cents": server.price_cents,
            "currency": &server.currency,
            "billing_cycle_count": server.billing_cycle_count,
            "billing_cycle_unit": &server.billing_cycle_unit,
            "billing_cycle": &server.billing_cycle,
            "port_start": server.port_start,
            "port_end": server.port_end,
            "port_allow": serde_json::from_str::<Value>(&server.port_allow_json)
                .unwrap_or_else(|_| json!([])),
            "internal_address": &server.internal_address,
            "nic_name": &server.nic_name,
        }),
    )
    .await;
    // 明文 token 只在这里出现一次
    // 公开快照可能看到这台服务器（public_visible）与其费用字段；创建流程
    // 分多次写入，最后统一失效一次，避免中间态被 30 秒缓存住。
    state.invalidate_public_visibility();
    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    let command = install_command(&base, &token);
    let server = server_view(&server, &base, Some(&command))?;
    Ok(Json(json!({
        "server": server,
        "token": token,
        "install_command": command,
        "install_warning": install_warning(&base),
    })))
}

#[derive(Deserialize)]
pub struct PatchServer {
    pub name: Option<String>,
    pub address: Option<String>,
    pub xray_mode: Option<String>,
    /// 是否允许主控向这台服务器下发 Agent 升级计划。
    pub allow_agent_upgrade: Option<bool>,
    /// ISO 3166-1 alpha-2；空串 = 清空，缺省 = 不改。
    pub country_code: Option<String>,
    /// 分组名；空串 / `null` = 清空，缺省 = 不改。
    ///
    /// 用 `Option<Option<_>>` + 自定义反序列化区分「没传」与「显式 null」：
    /// Web 编辑弹窗用 null 表示清空分组，不能和「不改」混为一谈。
    #[serde(default, deserialize_with = "deserialize_present_group_name")]
    pub group_name: Option<Option<String>>,
    /// 端口区间起点：缺省 = 不改，`null` = 清空，数字 = 设置。
    #[serde(default)]
    pub port_start: Patch<i64>,
    /// 端口区间终点：缺省 = 不改，`null` = 清空，数字 = 设置。
    #[serde(default)]
    pub port_end: Patch<i64>,
    /// 额外允许端口：缺省 = 不改，`null` = 清空，数组 = 整体替换。
    #[serde(default)]
    pub port_allow: Patch<Vec<i64>>,
    /// 内网地址：缺省 = 不改，`null` / 空串 = 清空。
    #[serde(default)]
    pub internal_address: Patch<String>,
    /// 限定网卡：缺省 = 不改，`null` / 空串 = 不限制，值 = 必须存在于最近上报列表。
    #[serde(default)]
    pub nic_name: Patch<String>,
    /// 到期日：缺省 = 不改，`null` / 空串 = 清空，值 = 必须是真实 `YYYY-MM-DD`。
    #[serde(default)]
    pub paid_until: Patch<String>,
    /// 价格（分）：缺省 = 不改，`null` = 清空，值 = 0..=999_999_999。
    #[serde(default)]
    pub price_cents: Patch<i64>,
    /// 币种：缺省 = 不改，`null` / 空串 = 清空，值 = 3 位大写字母。
    #[serde(default)]
    pub currency: Patch<String>,
    /// 计费周期数量：缺省 = 不改，`null` = 与单位一起清空，值 = 1..=1200。
    #[serde(default)]
    pub billing_cycle_count: Patch<i64>,
    /// 计费周期单位：缺省 = 不改，`null` = 与数量一起清空，值 = month / year / once。
    #[serde(default)]
    pub billing_cycle_unit: Patch<String>,
    /// 旧版计费周期：缺省 = 不改，`null` / 空串 = 清空，值 = monthly / yearly / once。
    ///
    /// 兼容旧客户端：新字段同时出现时以新字段为准；只给旧字段时按 1 个对应单位写。
    #[serde(default)]
    pub billing_cycle: Patch<String>,
    /// 是否在公开状态页显示（迁移 0064）：缺省 / `null` = 不改，布尔值 = 设置。
    ///
    /// 与 `allow_agent_upgrade` 同一形态：`Option<bool>` 让「没传」保持原值，
    /// 避免一次只改名字的 PATCH 把服务器意外隐藏或公开。
    #[serde(default)]
    pub public_visible: Option<bool>,
    /// 是否在公开状态页展示这台服务器的费用与到期；缺省 = 不改。
    #[serde(default)]
    pub public_billing_visible: Option<bool>,
}

fn deserialize_present_group_name<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

pub async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<PatchServer>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let name = match req.name.as_deref().map(str::trim) {
        Some("") => {
            return Err(AppError::coded(
                "server.name_required",
                None,
                "服务器名称不能为空",
            ))
        }
        Some(name) if name.chars().count() > 64 => {
            return Err(AppError::coded(
                "server.name_too_long",
                Some(json!({ "max": 64 })),
                "服务器名称最多 64 个字符",
            ))
        }
        other => other,
    };
    let address = match req.address.as_deref().map(str::trim) {
        Some("") => {
            return Err(AppError::coded(
                "server.address_required",
                None,
                "服务器地址不能为空",
            ))
        }
        other => other,
    };
    if let Some(mode) = req.xray_mode.as_deref() {
        if mode != "external" {
            return Err(AppError::coded(
                "server.xray_mode_unsupported",
                Some(json!({ "mode": mode })),
                "目前只支持外置 Xray（external）；内联模式尚未实现",
            ));
        }
    }
    if name.is_none()
        && address.is_none()
        && req.xray_mode.is_none()
        && req.allow_agent_upgrade.is_none()
        && req.country_code.is_none()
        && req.group_name.is_none()
        && !req.port_start.is_set()
        && !req.port_end.is_set()
        && !req.port_allow.is_set()
        && !req.internal_address.is_set()
        && !req.nic_name.is_set()
        && !req.paid_until.is_set()
        && !req.price_cents.is_set()
        && !req.currency.is_set()
        && !req.billing_cycle_count.is_set()
        && !req.billing_cycle_unit.is_set()
        && !req.billing_cycle.is_set()
        && req.public_visible.is_none()
        && req.public_billing_visible.is_none()
    {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供 name / address / xray_mode / allow_agent_upgrade / country_code / group_name / port_start / port_end / port_allow / internal_address / nic_name / paid_until / price_cents / currency / billing_cycle_count / billing_cycle_unit / billing_cycle / public_visible / public_billing_visible 之一",
        ));
    }

    let country_code = match req.country_code.as_deref() {
        Some(raw) => Some(normalize_country_code(Some(raw))?),
        None => None,
    };
    let group_name = match req.group_name.as_ref() {
        Some(raw) => Some(normalize_group_name(raw.as_deref())?),
        None => None,
    };

    let before = repo::servers::find_by_id(&state.db.pool, &id).await.ok();

    // 端口策略是三态 PATCH：缺省沿用旧值、null 清空、数字/数组覆盖。
    // 先合成最终值再校验，避免「只改一半」产生非法区间。
    let policy_changed =
        req.port_start.is_set() || req.port_end.is_set() || req.port_allow.is_set();
    let internal_changed = req.internal_address.is_set();
    let nic_changed = req.nic_name.is_set();
    let billing_changed = req.paid_until.is_set()
        || req.price_cents.is_set()
        || req.currency.is_set()
        || req.billing_cycle_count.is_set()
        || req.billing_cycle_unit.is_set()
        || req.billing_cycle.is_set();
    let cycle_changed = req.billing_cycle_count.is_set()
        || req.billing_cycle_unit.is_set()
        || req.billing_cycle.is_set();
    let current = if policy_changed || internal_changed || nic_changed || billing_changed {
        Some(
            repo::servers::find_by_id(&state.db.pool, &id)
                .await
                .map_err(|error| match error.downcast_ref::<sqlx::Error>() {
                    Some(sqlx::Error::RowNotFound) => {
                        AppError::not_found("server.not_found", None, "资源不存在")
                    }
                    _ => AppError::Internal(error),
                })?,
        )
    } else {
        None
    };
    let policy = if policy_changed {
        let current = current.as_ref().expect("policy_changed 时必已读取服务器");
        let port_start = match req.port_start {
            Patch::Missing => current.port_start,
            Patch::Null => None,
            Patch::Value(port) => Some(port),
        };
        let port_end = match req.port_end {
            Patch::Missing => current.port_end,
            Patch::Null => None,
            Patch::Value(port) => Some(port),
        };
        let port_allow = match &req.port_allow {
            Patch::Missing => Some(port_policy::parse_allow_json_vec(&current.port_allow_json)),
            Patch::Null => Some(Vec::new()),
            Patch::Value(ports) => Some(ports.clone()),
        };
        Some(PortPolicy::validated(
            port_start,
            port_end,
            port_allow.as_deref().unwrap_or_default(),
        )?)
    } else {
        None
    };
    let internal_address = if internal_changed {
        normalize_internal_address(req.internal_address.value().as_deref())
    } else {
        None
    };
    // 网卡校验：已上报过列表就必须命中；尚未上报（空列表）允许保存，
    // 仅标记 nic_unverified，绝不把未验证的名字当成已确认。
    let nic_name = if nic_changed {
        crate::nic::normalize_nic_name(req.nic_name.value().as_deref())
    } else {
        None
    };
    if let (Some(name), Some(current)) = (nic_name.as_deref(), current.as_ref()) {
        crate::nic::validate(
            &current.interfaces_json,
            current.interfaces_reported_at.is_some(),
            name,
        )?;
    }

    // 费用字段是三态 PATCH：先把「缺省沿用 / null 清空 / 值覆盖」合成最终值，
    // 再整体校验，避免只改一半产生非法组合。存量非法值按未填写参与合并，
    // 避免修一个字段被另一列的脏数据卡住；若两个价格字段因此落单，成对校验
    // 会要求一次补齐或一次清空（见 F5 / `server.billing_pair_incomplete`）。
    //
    // 注意：合并结果**只用于校验**；但价格与币种是**一对**，只要本次携带了
    // 其中任意一列，就把两列按合并后的有效值一起写。只写一列会在并发清空
    // 时留下 `price_cents=200, currency=NULL` 的半对行。
    //
    // 计费周期（迁移 0067）同理：新字段是事实来源，旧 `billing_cycle` 只作
    // 兼容输入。显式 null（数量或单位任意一个）= 两列一起清空；只传一个新
    // 字段时从当前行补齐另一半，方便前端「只改单位 / 只改数量」。
    let billing = if billing_changed {
        let current = current.as_ref().expect("billing_changed 时必已读取服务器");
        let existing = BillingMeta::from_server(current);
        let paid_until = match &req.paid_until {
            Patch::Missing => existing.paid_until,
            Patch::Null => None,
            Patch::Value(raw) => Some(raw.clone()),
        };
        let price_cents = match req.price_cents {
            Patch::Missing => existing.price_cents,
            Patch::Null => None,
            Patch::Value(price) => Some(price),
        };
        let currency = match &req.currency {
            Patch::Missing => existing.currency,
            Patch::Null => None,
            Patch::Value(raw) => Some(raw.clone()),
        };
        let existing_count = existing.billing_cycle_count;
        let existing_unit = existing.billing_cycle_unit;
        let (billing_cycle_count, billing_cycle_unit) =
            if req.billing_cycle_count.is_set() || req.billing_cycle_unit.is_set() {
                let unit_empty =
                    matches!(&req.billing_cycle_unit, Patch::Value(raw) if raw.trim().is_empty());
                // 显式 null 表示「清空这一对」；空串只在不带数量时按清空处理，
                // 否则 (3, "") 会被当成「只要单位为空」，由成对校验 400。
                if matches!(req.billing_cycle_count, Patch::Null)
                    || matches!(req.billing_cycle_unit, Patch::Null)
                    || (!req.billing_cycle_count.is_set() && unit_empty)
                {
                    (None, None)
                } else {
                    let count = match req.billing_cycle_count {
                        Patch::Missing => existing_count,
                        Patch::Value(count) => Some(count),
                        Patch::Null => None,
                    };
                    let unit = match &req.billing_cycle_unit {
                        Patch::Missing => existing_unit,
                        Patch::Value(raw) => Some(raw.clone()),
                        Patch::Null => None,
                    };
                    (count, unit)
                }
            } else if req.billing_cycle.is_set() {
                // 只有旧客户端字段：映射成 1 个对应单位；null / 空串 = 清空。
                match &req.billing_cycle {
                    Patch::Missing => (existing_count, existing_unit),
                    Patch::Null => (None, None),
                    Patch::Value(raw) => {
                        match pierwave_domain::billing::legacy_cycle_pair(Some(raw))? {
                            Some((count, unit)) => (Some(count), Some(unit.to_string())),
                            None => (None, None),
                        }
                    }
                }
            } else {
                (existing_count, existing_unit)
            };
        Some(BillingMeta::validated(
            paid_until.as_deref(),
            price_cents,
            currency.as_deref(),
            billing_cycle_count,
            billing_cycle_unit.as_deref(),
        )?)
    } else {
        None
    };

    let mut server = repo::servers::update(
        &state.db.pool,
        &id,
        name,
        address,
        req.xray_mode.as_deref(),
        req.allow_agent_upgrade,
    )
    .await?
    .ok_or_else(|| AppError::not_found("server.not_found", None, "资源不存在"))?;
    // `country_code` / `group_name` 单独写：空串要落成 NULL（清空），
    // COALESCE 表达不了这个语义。
    if let Some(code) = country_code {
        repo::servers::set_country_code(&state.db.pool, &id, code.as_deref()).await?;
        server.country_code = code;
    }
    if let Some(group) = group_name {
        repo::servers::set_group_name(&state.db.pool, &id, group.as_deref()).await?;
        server.group_name = group;
    }
    if let Some(policy) = &policy {
        repo::servers::set_port_policy(
            &state.db.pool,
            &id,
            policy.start,
            policy.end,
            &policy.allow_json(),
        )
        .await?;
        server.port_start = policy.start;
        server.port_end = policy.end;
        server.port_allow_json = policy.allow_json();
    }
    if internal_changed {
        repo::servers::set_internal_address(&state.db.pool, &id, internal_address.as_deref())
            .await?;
        server.internal_address = internal_address;
    }
    if nic_changed {
        repo::servers::set_nic_name(&state.db.pool, &id, nic_name.as_deref()).await?;
        server.nic_name = nic_name;
    }
    if let Some(billing) = &billing {
        // 价格与币种必须成对写：一次 UPDATE 同时设置两列（仓储层是同一条
        // SQL），避免「A 清空、B 只写价格」交错后留下半对行。
        let (price_patch, currency_patch) = billing_pair_patches(
            req.price_cents.is_set(),
            req.currency.is_set(),
            billing.price_cents,
            billing.currency.as_deref(),
        );
        save_billing(
            &state,
            &mut server,
            billing_column(req.paid_until.is_set(), billing.paid_until.as_deref()),
            price_patch,
            currency_patch,
            billing_column(cycle_changed, billing.billing_cycle_count),
            billing_column(cycle_changed, billing.billing_cycle_unit.as_deref()),
            billing_column(cycle_changed, billing.billing_cycle.as_deref()),
        )
        .await?;
    }
    if let Some(public_visible) = req.public_visible {
        repo::servers::set_public_visible(&state.db.pool, &id, public_visible).await?;
        server.public_visible = public_visible;
        // 公开页 HTTP 快照与 WS 可见集合必须一起失效：只清其中一层的话，
        // 已建立的公开 WS 还会继续推这台服务器直到 5 秒 TTL 到期。
        state.invalidate_public_visibility();
    }
    if let Some(public_billing_visible) = req.public_billing_visible {
        repo::servers::set_public_billing_visible(&state.db.pool, &id, public_billing_visible)
            .await?;
        server.public_billing_visible = Some(public_billing_visible);
        state.invalidate_public_visibility();
    }
    // 名称 / 国家 / 分组 / 费用 / 可见性都进入公开快照：本次更新成功后统一
    // 失效，避免只改这些字段时公开页继续返回旧值直到 30 秒 TTL 到期。
    state.invalidate_public_visibility();

    let changes = crate::audit::diff(vec![
        (
            "name",
            json!(before.as_ref().map(|server| &server.name)),
            json!(&server.name),
        ),
        (
            "address",
            json!(before.as_ref().map(|server| &server.address)),
            json!(&server.address),
        ),
        (
            "xray_mode",
            json!(before.as_ref().map(|server| &server.xray_mode)),
            json!(&server.xray_mode),
        ),
        (
            "allow_agent_upgrade",
            json!(before.as_ref().map(|server| server.allow_agent_upgrade)),
            json!(server.allow_agent_upgrade),
        ),
        (
            "country_code",
            json!(before
                .as_ref()
                .and_then(|server| server.country_code.as_deref())),
            json!(server.country_code.as_deref()),
        ),
        (
            "group_name",
            json!(before
                .as_ref()
                .and_then(|server| server.group_name.as_deref())),
            json!(server.group_name.as_deref()),
        ),
        (
            "port_start",
            json!(before.as_ref().and_then(|server| server.port_start)),
            json!(server.port_start),
        ),
        (
            "port_end",
            json!(before.as_ref().and_then(|server| server.port_end)),
            json!(server.port_end),
        ),
        (
            "port_allow",
            json!(before
                .as_ref()
                .map(|server| port_policy::parse_allow_json_vec(&server.port_allow_json))
                .unwrap_or_default()),
            json!(port_policy::parse_allow_json_vec(&server.port_allow_json)),
        ),
        (
            "internal_address",
            json!(before
                .as_ref()
                .and_then(|server| server.internal_address.as_deref())),
            json!(server.internal_address.as_deref()),
        ),
        (
            "nic_name",
            json!(before
                .as_ref()
                .and_then(|server| server.nic_name.as_deref())),
            json!(server.nic_name.as_deref()),
        ),
        (
            "paid_until",
            json!(before
                .as_ref()
                .and_then(|server| server.paid_until.as_deref())),
            json!(server.paid_until.as_deref()),
        ),
        (
            "price_cents",
            json!(before.as_ref().and_then(|server| server.price_cents)),
            json!(server.price_cents),
        ),
        (
            "currency",
            json!(before
                .as_ref()
                .and_then(|server| server.currency.as_deref())),
            json!(server.currency.as_deref()),
        ),
        (
            "billing_cycle_count",
            json!(before
                .as_ref()
                .and_then(|server| server.billing_cycle_count)),
            json!(server.billing_cycle_count),
        ),
        (
            "billing_cycle_unit",
            json!(before
                .as_ref()
                .and_then(|server| server.billing_cycle_unit.as_deref())),
            json!(server.billing_cycle_unit.as_deref()),
        ),
        (
            "billing_cycle",
            json!(before
                .as_ref()
                .and_then(|server| server.billing_cycle.as_deref())),
            json!(server.billing_cycle.as_deref()),
        ),
        (
            "public_visible",
            json!(before.as_ref().map(|server| server.public_visible)),
            json!(server.public_visible),
        ),
        (
            "public_billing_visible",
            json!(before.as_ref().map(|server| server.public_billing_visible)),
            json!(server.public_billing_visible),
        ),
    ]);
    crate::audit::record(
        &state,
        &user.0,
        "server.update",
        &id,
        json!({ "name": &server.name, "changes": changes }),
    )
    .await;

    // 这些字段进入期望态渲染：节点监听地址依赖 nic_name，链目标依赖
    // address / internal_address，Agent 自升级计划依赖 allow_agent_upgrade。
    // 只有它们的值真的变化时才走「保存即下发」的写队列，避免只改名称、
    // 分组或计费字段也每次 bump 配置版本。
    let desired_changed = before.as_ref().is_some_and(|previous| {
        previous.address != server.address
            || previous.internal_address != server.internal_address
            || previous.nic_name != server.nic_name
            || previous.allow_agent_upgrade != server.allow_agent_upgrade
            // 关闭自升级会清空目标版本；即使开关此前已是 false（仅清理遗留
            // target），也必须重新下发一份不含升级计划的期望态。
            || (previous.agent_target_version.is_some()
                && server.agent_target_version.is_none())
    });

    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    let mut value = json!({ "server": server_view(&server, &base, None)? });
    if desired_changed {
        let confirmation = super::desired::write_apply_lenient(&state, &headers, &id).await?;
        value = super::desired::with_write_fields(value, &confirmation);
    }
    Ok(Json(value))
}

/// 重置连接令牌：旧 token 立即失效，新明文 token 只在这里返回一次。
///
/// 与创建一样，审计只记动作与目标，绝不落明文 token。
pub async fn rotate_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let Some((server, token)) = repo::servers::rotate_token(&state.db.pool, &id).await? else {
        return Err(AppError::not_found("server.not_found", None, "资源不存在"));
    };
    // 旧 token 立即失效：已经建立的 Agent 连接也必须断开，否则它会继续收期望态
    // 并发心跳，用户以为「换了 token 就安全」的预期都会落空。
    state
        .hub
        .disconnect(&server.id, crate::state::DisconnectReason::TokenReset);
    crate::audit::record(
        &state,
        &user.0,
        "server.token_rotated",
        &server.id,
        json!({
            "name": &server.name,
            "address": &server.address,
            "group_name": &server.group_name,
        }),
    )
    .await;

    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    Ok(Json(json!({
        "token": token,
        "install_command": install_command(&base, &token),
        "install_warning": install_warning(&base),
    })))
}

#[derive(Deserialize)]
pub struct AgentUpgradeRequest {
    /// 目标版本，例如 `0.6.0` 或 `v0.6.0`；空串/缺省 = 解析最新 Release。
    #[serde(default)]
    pub version: String,
}

async fn load_server(state: &AppState, id: &str) -> AppResult<Server> {
    repo::servers::find_by_id(&state.db.pool, id)
        .await
        .map_err(|error| match error.downcast_ref::<sqlx::Error>() {
            Some(sqlx::Error::RowNotFound) => {
                AppError::not_found("server.not_found", None, "资源不存在")
            }
            _ => AppError::Internal(error),
        })
}

/// 管理端指标历史的时间范围。
///
/// `source_step = 0` 表示读 1 分钟原始采样；否则读 `server_metric_rollups`
/// 中该步长的行。窗口 / 步长固定，不接收任意 bucket，避免客户端用超大窗口
/// 打出不受控的响应体积。
#[derive(Debug, Clone, Copy)]
struct MetricRange {
    name: &'static str,
    window_secs: i64,
    step_secs: i64,
    source_step: i64,
}

/// `range` → 窗口 / 下采样步长 / 数据源。
///
/// 点数 = 窗口 / 步长：1h→60、24h→288、7d→168、30d→120、90d→90，全部 ≤ 300。
/// 选源边界与保留期一致：7 天以内用 1 分钟原始（保留 7 天）；30 天用 5 分钟
/// rollup（保留 30 天）；90 天用 60 分钟 rollup（保留 90 天）。
const METRIC_RANGES: [MetricRange; 5] = [
    MetricRange {
        name: "1h",
        window_secs: 3_600,
        step_secs: 60,
        source_step: 0,
    },
    MetricRange {
        name: "24h",
        window_secs: 86_400,
        step_secs: 300,
        source_step: 0,
    },
    MetricRange {
        name: "7d",
        window_secs: 7 * 86_400,
        step_secs: 3_600,
        source_step: 0,
    },
    MetricRange {
        name: "30d",
        window_secs: 30 * 86_400,
        step_secs: 21_600,
        source_step: repo::server_metrics::STEP_5M,
    },
    MetricRange {
        name: "90d",
        window_secs: 90 * 86_400,
        step_secs: 86_400,
        source_step: repo::server_metrics::STEP_60M,
    },
];

/// 响应硬上限：所有 range 的点数都必须 ≤ 300（10 个序列 × 300 点）。
const METRIC_MAX_POINTS: i64 = 300;

fn invalid_metric_range() -> AppError {
    AppError::coded(
        "server.metrics_range_invalid",
        Some(json!({"allowed": ["1h", "24h", "7d", "30d", "90d"]})),
        "range 必须是 1h / 24h / 7d / 30d / 90d 之一 / range must be one of 1h, 24h, 7d, 30d, 90d",
    )
}

/// 解析 `range`：缺省 / 空白 / 未知值都是带 code 的 400（不猜默认范围）。
fn parse_metric_range(raw: Option<&str>) -> AppResult<MetricRange> {
    let raw = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid_metric_range)?;
    METRIC_RANGES
        .iter()
        .copied()
        .find(|range| range.name.eq_ignore_ascii_case(raw))
        .ok_or_else(invalid_metric_range)
}

#[derive(Debug, Deserialize)]
pub struct MetricQuery {
    /// `1h` / `24h` / `7d` / `30d` / `90d`；故意接成字符串，未知值要返回
    /// 带 code 的 400，而不是 axum 默认的纯文本 Query 拒绝。
    pub range: Option<String>,
}

/// 指标序列的 JSON 数字：整数平均值输出为整数（`150`），小数保留精度
/// （`150.5`），`None` 输出 `null`。
///
/// JSON 只有一种数字；内存 / 连接数这类整数指标的平均值通常是整数，输出
/// `150.0` 会让前端多一层无意义的格式化。非有限值按 `null`（未知）处理。
pub(crate) fn metric_number(value: Option<f64>) -> Value {
    match value {
        None => Value::Null,
        Some(value) if !value.is_finite() => Value::Null,
        Some(value)
            if value.fract() == 0.0 && (i64::MIN as f64..=i64::MAX as f64).contains(&value) =>
        {
            Value::Number(serde_json::Number::from(value as i64))
        }
        Some(value) => serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number),
    }
}

/// 管理端指标历史响应。
///
/// `t` 与 10 条数值数组等长；`start` / `end` 是实际窗口 `[start, end)`
/// （`end - start` 等于 range 的秒数，`t` 是每个桶的起点）。空桶的数值是
/// `null`，绝不写 0。
#[derive(Debug, Serialize)]
pub struct ServerMetricsResponse {
    start: i64,
    end: i64,
    step_secs: i64,
    t: Vec<i64>,
    cpu_percent: Vec<Value>,
    load1: Vec<Value>,
    mem_used: Vec<Value>,
    mem_total: Vec<Value>,
    disk_used: Vec<Value>,
    disk_total: Vec<Value>,
    rx_bps: Vec<Value>,
    tx_bps: Vec<Value>,
    conn_count: Vec<Value>,
    process_count: Vec<Value>,
}

/// `GET /api/v1/servers/{id}/metrics?range=24h`
///
/// 管理员鉴权；服务器不存在返回 404。按 range 选源并下采样到 ≤300 点，
/// 桶内取平均，没有源数据的桶补 `null`。
pub async fn metrics(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(query): Query<MetricQuery>,
) -> AppResult<Json<ServerMetricsResponse>> {
    user.require_admin()?;
    // 404 优先于 range 校验：未知服务器不该因为参数缺失先报 400。
    load_server(&state, &id).await?;
    let range = parse_metric_range(query.range.as_deref())?;

    let points = range.window_secs / range.step_secs;
    debug_assert!(points <= METRIC_MAX_POINTS, "指标范围表必须保持 ≤300 点");

    let now = repo::now();
    // 30d / 90d 的 6h / 1d 桶按 UTC+8 对齐，与公开页日 / 6h 口径一致；
    // 1h / 24h / 7d 的步长整除 8 小时，结果与 epoch 对齐相同。
    let end = repo::server_metrics::align_bucket_ts(now, range.step_secs) + range.step_secs;
    let start = end - range.window_secs;
    let rows = repo::server_metrics::series(
        &state.db.pool,
        &id,
        start,
        end,
        range.source_step,
        range.step_secs,
    )
    .await?;

    let mut by_ts: HashMap<i64, _> = HashMap::with_capacity(rows.len());
    for row in rows {
        by_ts.insert(row.ts, row);
    }

    let capacity = usize::try_from(points).unwrap_or(0);
    let mut response = ServerMetricsResponse {
        start,
        end,
        step_secs: range.step_secs,
        t: Vec::with_capacity(capacity),
        cpu_percent: Vec::with_capacity(capacity),
        load1: Vec::with_capacity(capacity),
        mem_used: Vec::with_capacity(capacity),
        mem_total: Vec::with_capacity(capacity),
        disk_used: Vec::with_capacity(capacity),
        disk_total: Vec::with_capacity(capacity),
        rx_bps: Vec::with_capacity(capacity),
        tx_bps: Vec::with_capacity(capacity),
        conn_count: Vec::with_capacity(capacity),
        process_count: Vec::with_capacity(capacity),
    };
    for index in 0..points {
        let ts = start + index * range.step_secs;
        response.t.push(ts);
        let row = by_ts.get(&ts).copied();
        response
            .cpu_percent
            .push(metric_number(row.and_then(|row| row.cpu_percent)));
        response
            .load1
            .push(metric_number(row.and_then(|row| row.load1)));
        response
            .mem_used
            .push(metric_number(row.and_then(|row| row.mem_used)));
        response
            .mem_total
            .push(metric_number(row.and_then(|row| row.mem_total)));
        response
            .disk_used
            .push(metric_number(row.and_then(|row| row.disk_used)));
        response
            .disk_total
            .push(metric_number(row.and_then(|row| row.disk_total)));
        response
            .rx_bps
            .push(metric_number(row.and_then(|row| row.rx_bps)));
        response
            .tx_bps
            .push(metric_number(row.and_then(|row| row.tx_bps)));
        response
            .conn_count
            .push(metric_number(row.and_then(|row| row.conn_count)));
        response
            .process_count
            .push(metric_number(row.and_then(|row| row.process_count)));
    }

    Ok(Json(response))
}

/// 解析目标版本：留空 = 最新 Release（结果缓存 5 分钟），否则只校验格式。
///
/// 单台接口和批量创建都需要同一套规则，所以抽到这里，避免两处漂移。
pub(crate) async fn resolve_upgrade_version(
    state: &AppState,
    requested: &str,
) -> AppResult<String> {
    let requested = requested.trim();
    let version = if requested.is_empty() {
        if let Some(cached) = state.latest_version.get() {
            cached
        } else {
            let Some(latest) =
                crate::routes::install::fetch_latest_version(&state.agent_release).await
            else {
                return Err(AppError::coded(
                    "agent.upgrade.version_unavailable",
                    None,
                    "无法获取最新版本，请显式指定 version（例如 0.6.0）",
                ));
            };
            state.latest_version.put(&latest);
            latest
        }
    } else {
        requested.to_string()
    };
    if !release::is_valid_version(&version) {
        return Err(AppError::coded(
            "agent.upgrade.version_invalid",
            Some(json!({ "version": version })),
            format!("版本号格式不合法：{version}（示例：0.6.0 或 v0.6.0）"),
        ));
    }
    Ok(version)
}

fn upgrade_in_progress_error(upgrade: &AgentUpgrade) -> AppError {
    AppError::coded(
        "agent.upgrade.in_progress",
        Some(json!({
            "current": &upgrade.from_version,
            "target": &upgrade.to_version,
        })),
        format!(
            "该服务器已有进行中的升级（{} → {}），请等待心跳确认完成后再触发",
            upgrade.from_version, upgrade.to_version
        ),
    )
}

/// 将仅由 HTTPS 请求头推导出的 Agent 对外地址固化到设置，供后台无请求头
/// 的重新下发复用。已有显式 `agent_base_url` 不覆盖；非 https 不写。
///
/// 返回 `Ok(())` 表示「无需写入」或「已成功固化」；数据库写入失败时返回错误，
/// 批量升级用它保证 runner 不会拿到一个没有固化地址的批次。
pub(crate) async fn persist_derived_agent_base(state: &AppState, base_url: &str) -> AppResult<()> {
    let base = base_url.trim().trim_end_matches('/').to_string();
    if !base.to_ascii_lowercase().starts_with("https://") {
        return Ok(());
    }
    let settings = state.settings.get_or_load(&state.db).await;
    if !settings.agent_base_url.trim().is_empty() {
        return Ok(());
    }
    repo::settings::set(&state.db.pool, "agent_base_url", &base)
        .await
        .map_err(|error| {
            tracing::warn!(
                base = %base,
                error = %error,
                "固化请求头推导的 agent_base_url 失败；后台重发可能丢失本次升级计划"
            );
            AppError::Internal(error)
        })?;
    state.settings.invalidate();
    tracing::info!(base = %base, "Agent 升级使用请求头推导的 HTTPS 地址；已固化 agent_base_url 供后台重发复用");
    Ok(())
}

/// 触发单台 Agent 自升级；HTTP 单台接口与批量 runner 共用这一份逻辑。
///
/// 后台任务没有请求头：优先用设置里的 `agent_base_url`，为空才按环境变量推断。
pub(crate) async fn trigger_single_upgrade(
    state: &AppState,
    server_id: &str,
    version: &str,
) -> AppResult<AgentUpgrade> {
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    trigger_single_upgrade_with_base(state, server_id, version, &base_url).await
}

/// 同 [`trigger_single_upgrade`]，但显式指定主控对外地址。
///
/// HTTP 入口传 [`super::public_url::resolve`] 的结果；批量 runner 不传请求头，
/// 由同一函数从设置或环境变量解析。
pub(crate) async fn trigger_single_upgrade_with_base(
    state: &AppState,
    server_id: &str,
    version: &str,
    base_url: &str,
) -> AppResult<AgentUpgrade> {
    let server = load_server(state, server_id).await?;

    if !server.allow_agent_upgrade {
        return Err(AppError::coded(
            "agent.upgrade.disabled",
            None,
            "该服务器未开启 Agent 自升级（allow_agent_upgrade = false），请先开启后再试",
        ));
    }
    if !release::is_valid_version(version) {
        return Err(AppError::coded(
            "agent.upgrade.version_invalid",
            Some(json!({ "version": version })),
            format!("版本号格式不合法：{version}（示例：0.6.0 或 v0.6.0）"),
        ));
    }

    // 心跳没带架构时回落到主控配置；带了但不在白名单就必须拒绝，不能发错产物。
    let arch = server.arch.trim();
    if !arch.is_empty() && super::desired::target_for_arch(arch).is_none() {
        return Err(AppError::coded(
            "agent.upgrade.arch_unsupported",
            Some(json!({ "arch": arch })),
            format!("不支持的 CPU 架构：{arch}（仅支持 x86_64 / aarch64）"),
        ));
    }

    let current = server.agent_version.as_deref().unwrap_or("").trim();
    if current.is_empty() {
        return Err(AppError::coded(
            "agent.upgrade.current_unknown",
            None,
            "服务器尚未上报 Agent 版本，无法判断升级方向；请先让 Agent 上线并发送一次心跳",
        ));
    }
    if !release::is_newer(version, current) {
        return Err(AppError::coded(
            "agent.upgrade.not_newer",
            Some(json!({ "current": current, "target": version })),
            format!(
                "目标版本 {version} 必须比当前 Agent 版本 {current} 新（不支持降级，也不支持重复升级到同一版本）"
            ),
        ));
    }

    if let Some(latest) = repo::agent_upgrades::latest(&state.db.pool, server_id).await? {
        if latest.status == "pending" {
            return Err(upgrade_in_progress_error(&latest));
        }
    }

    // Agent 的升级下载器只接受 https://（包括回环地址也不用明文 http）。
    // 这里在**创建升级计划之前**就拒绝：写一条带清晰原因的 failed 记录，
    // 不设置目标版本、不下发期望态。否则 Agent 会一直停在 pending，管理员要
    // 等 900 秒超时巡检才能看到失败原因。
    if !base_url.trim().to_ascii_lowercase().starts_with("https://") {
        let message = "升级下载地址必须是 https://；Agent 不接受明文 http（包括回环地址）。请在设置中把 agent_base_url 配成 https://，或通过 HTTPS 访问主控后重试 / The upgrade download URL must use https://; the Agent rejects plaintext http (including loopback). Set agent_base_url to an https:// URL in Settings, or access the controller over HTTPS and retry".to_string();
        let failed =
            repo::agent_upgrades::create(&state.db.pool, server_id, current, version).await?;
        repo::agent_upgrades::mark(&state.db.pool, &failed.id, "failed", &message).await?;
        return Err(AppError::coded(
            "agent.upgrade.https_required",
            None,
            message,
        ));
    }

    // 检查「有没有 pending」+ 创建 pending + 写目标版本在同一个
    // `BEGIN IMMEDIATE` 事务里完成：并发触发只会有一条成功，另一条拿到
    // `InProgress`（而不是产生两条 pending 并互相覆盖 target）。
    let upgrade = match repo::agent_upgrades::create_pending_with_target(
        &state.db.pool,
        server_id,
        current,
        version,
    )
    .await?
    {
        repo::agent_upgrades::PendingUpgrade::Created(upgrade) => upgrade,
        repo::agent_upgrades::PendingUpgrade::InProgress(existing) => {
            return Err(upgrade_in_progress_error(&existing));
        }
        repo::agent_upgrades::PendingUpgrade::Disabled => {
            return Err(AppError::coded(
                "agent.upgrade.disabled",
                None,
                "该服务器未开启 Agent 自升级（allow_agent_upgrade = false），请先开启后再试",
            ));
        }
    };

    // 标脏：断流 worker 下次 apply 会带上（或已完成的）升级计划。
    state.enforcement.mark_server_dirty(server_id);

    // 立即下发一次：后台对账会因「Xray 配置未变」跳过，不能只依赖它。
    let refreshed = repo::servers::find_by_id(&state.db.pool, server_id).await?;
    if let Err(error) = super::desired::apply(state, &refreshed, base_url).await {
        tracing::warn!(server = %refreshed.name, error = %error, "触发升级后立即下发失败（已标脏，稍后重试）");
    }

    Ok(upgrade)
}

/// 触发一次 Agent 自升级。
///
/// 只写「期望版本」这条状态；Agent 收到期望态后自己下载、验签、替换、重启。
/// 这里额外立即 apply 一次，避免后台对账因为「Xray 配置没变」而跳过下发，
/// 让升级计划能第一时间到达在线 Agent。
pub async fn trigger_agent_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    user: CurrentUser,
    Path(id): Path<String>,
    Json(req): Json<AgentUpgradeRequest>,
) -> AppResult<Json<serde_json::Value>> {
    user.require_admin()?;

    // 先确认服务器存在且允许升级，再做可能回源 GitHub 的版本解析：
    // 未知 server id 不应因为空版本先去打网络，错误优先级保持 404 > 400。
    let server = load_server(&state, &id).await?;
    if !server.allow_agent_upgrade {
        return Err(AppError::coded(
            "agent.upgrade.disabled",
            None,
            "该服务器未开启 Agent 自升级（allow_agent_upgrade = false），请先开启后再试",
        ));
    }

    // 前端拿不到版本列表，留空 = 使用最新 Release；结果缓存 5 分钟。
    let version = resolve_upgrade_version(&state, &req.version).await?;
    let base = public_url::resolve_checked(&state, &headers, PublicBaseKind::Agent).await?;
    let upgrade = trigger_single_upgrade_with_base(&state, &id, &version, &base).await?;
    // 请求头推导出的 HTTPS base（例如只有反向代理 X-Forwarded-Proto 时）必须
    // 固化下来：后台重发/对账没有请求头，如果 agent_base_url 仍为空会回落到
    // http://127.0.0.1 之类并让 upgrade_plan 返回 None，把刚下发的升级计划
    // 清掉。仅在升级成功创建目标后才写，既有显式配置不覆盖。
    if let Err(error) = persist_derived_agent_base(&state, &base).await {
        tracing::warn!(%error, "固化请求头推导的 agent_base_url 失败；后台重发可能丢失本次升级计划");
    }

    crate::audit::record(
        &state,
        &user.0,
        "agent.upgrade",
        &id,
        json!({
            "from": &upgrade.from_version,
            "to": &upgrade.to_version,
            "upgrade_id": &upgrade.id,
        }),
    )
    .await;

    Ok(Json(json!({ "upgrade": upgrade })))
}

/// 取消某台服务器进行中的 Agent 自升级（`POST /api/v1/servers/{id}/upgrade/cancel`）。
///
/// 契约：无 pending 时幂等返回 `{cancelled:false}`；有 pending 时在同一事务里
/// 清空 `agent_target_version` 并把记录标为 `cancelled`，返回 `{cancelled:true}`。
/// 取消后立即重发当前期望态（版本号不变），让在线 Agent 收到
/// `agent_upgrade = None` 停止重试；审计记录动作与目标版本。
pub async fn cancel_agent_upgrade(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let server = load_server(&state, &id).await?;
    let had_target = server.agent_target_version.is_some();
    let cancelled = repo::agent_upgrades::cancel_pending(
        &state.db.pool,
        &server.id,
        repo::agent_upgrades::CANCELLED_BY_ADMIN_ERROR,
    )
    .await?;

    let mut detail = json!({
        "server_name": &server.name,
        "cancelled": cancelled.is_some(),
    });
    if let Some(upgrade) = &cancelled {
        detail["from"] = json!(&upgrade.from_version);
        detail["to"] = json!(&upgrade.to_version);
        detail["upgrade_id"] = json!(&upgrade.id);
    }
    crate::audit::record(&state, &user.0, "agent.upgrade.cancel", &id, detail).await;

    if cancelled.is_some() || had_target {
        // 目标版本已清空（或本来就不存在）：重发当前期望态，不清版本号。
        // 失败只记日志，重连补发 / 对账兜底。
        let refreshed = repo::servers::find_by_id(&state.db.pool, &id).await?;
        if refreshed.agent_target_version.is_none() {
            if let Err(error) = super::desired::republish_current(&state, &refreshed).await {
                tracing::warn!(
                    server = %refreshed.name,
                    error = %error,
                    "取消升级后重发期望态失败（等重连/对账补发）"
                );
            }
        }
    }

    Ok(Json(json!({ "cancelled": cancelled.is_some() })))
}

/// 某台服务器的 Agent 升级历史，最新在前。
///
/// 记录除原始 `status` 外还带一个派生的 `phase`，让调用方区分：
/// - `pending` + 尚未收到新版本心跳：`waiting_ack`
/// - `pending` + 已收到新版本心跳、稳定窗口未满：`stabilizing`
/// - 终态：`succeeded` / `failed` / `cancelled`
fn agent_upgrade_phase(upgrade: &AgentUpgrade) -> &'static str {
    match upgrade.status.as_str() {
        "pending" if upgrade.confirmed_at.is_some() => "stabilizing",
        "pending" => "waiting_ack",
        "succeeded" => "succeeded",
        "failed" => "failed",
        "cancelled" => "cancelled",
        _ => "unknown",
    }
}

pub async fn list_agent_upgrades(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    user.require_admin()?;
    let server = load_server(&state, &id).await?;
    let items = repo::agent_upgrades::list_by_server(&state.db.pool, &server.id).await?;
    let items: Vec<Value> = items
        .into_iter()
        .map(|upgrade| {
            let phase = agent_upgrade_phase(&upgrade);
            let mut value = serde_json::to_value(&upgrade).unwrap_or_else(|_| json!({}));
            if let Some(object) = value.as_object_mut() {
                object.insert("phase".to_string(), json!(phase));
            }
            value
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    user.require_admin()?;
    let removed = load_server(&state, &id).await?;

    // 引用检查（链成员 / 链模板 JSON / 停用快照）与 DELETE 在同一个
    // `BEGIN IMMEDIATE` 写事务里完成：并发建链 / 改模板要么先生效并被这次
    // 删除看到（返回 409），要么排在写锁之后并看到服务器已删除，不会出现
    // 静默级联删链成员或悬空模板 / 停用快照。
    match repo::servers::delete_guarded(&state.db.pool, &id).await? {
        repo::servers::DeleteServerOutcome::Deleted => {}
        repo::servers::DeleteServerOutcome::NotFound => {
            return Err(AppError::not_found("server.not_found", None, "资源不存在"));
        }
        repo::servers::DeleteServerOutcome::InUseByChain(names) => {
            return Err(AppError::conflict(
                "server.in_use_by_chain",
                Some(json!({
                    "server_name": &removed.name,
                    "chains": names,
                })),
                format!(
                    "服务器「{}」仍被链「{}」引用，请先修改或删除这些链",
                    removed.name,
                    names.join("、")
                ),
            ));
        }
        repo::servers::DeleteServerOutcome::InUseByChainTemplate(names) => {
            return Err(AppError::conflict(
                "server.in_use_by_chain_template",
                Some(json!({
                    "server_name": &removed.name,
                    "templates": names,
                })),
                format!(
                    "服务器「{}」仍被链模板「{}」引用，请先修改或删除这些模板",
                    removed.name,
                    names.join("、")
                ),
            ));
        }
        repo::servers::DeleteServerOutcome::InUseByChainSnapshot(names) => {
            return Err(AppError::conflict(
                "server.in_use_by_chain_snapshot",
                Some(json!({
                    "server_name": &removed.name,
                    "chains": names,
                })),
                format!(
                    "服务器「{}」仍被已停用链的拓扑快照引用（链「{}」），请先启用或删除这些链",
                    removed.name,
                    names.join("、")
                ),
            ));
        }
    }
    // 已删除的服务器不能继续出现在公开列表 / 详情 / 指标里。
    state.invalidate_public_visibility();
    // 行已删除，但旧进程可能还握着连接：主动断开，避免它继续接收期望态。
    state
        .hub
        .disconnect(&id, crate::state::DisconnectReason::ServerDeleted);
    crate::audit::record(
        &state,
        &user.0,
        "server.delete",
        &id,
        json!({
            "name": &removed.name,
            "address": &removed.address,
            "xray_mode": &removed.xray_mode,
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::net::SocketAddr;
    use std::path::PathBuf;
    use std::time::Duration;

    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use axum::Router;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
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

    async fn send(
        app: &Router,
        cookie: &str,
        method: Method,
        uri: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("cookie", cookie)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// 与 [`send`] 相同，但带上 `Host` / `X-Forwarded-Proto`，用于模拟面板经
    /// 公网明文或反代 HTTPS 访问时生成的安装命令。
    async fn send_at(
        app: &Router,
        cookie: &str,
        method: Method,
        uri: &str,
        body: Value,
        host: &str,
        forwarded_proto: Option<&str>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("cookie", cookie)
            .header("content-type", "application/json")
            .header("host", host);
        if let Some(proto) = forwarded_proto {
            builder = builder.header("x-forwarded-proto", proto);
        }
        let request = builder.body(Body::from(body.to_string())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// GET 不发送 JSON body；`None` cookie 用于验证未登录的 401。
    async fn get(app: &Router, cookie: Option<&str>, uri: &str) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(Method::GET).uri(uri);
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
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// 普通用户会话：验证 metrics 接口只对管理员开放。
    async fn member_cookie(state: &AppState) -> String {
        let member = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "member".into(),
                password: "devpass".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let (token, _) = repo::sessions::create(&state.db.pool, &member.id, 3600, None)
            .await
            .unwrap();
        format!("{}={token}", crate::auth::SESSION_COOKIE)
    }

    async fn new_server(state: &AppState) -> String {
        let (server, _) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        server.id
    }

    /// 用真实写入路径落一条 1 分钟采样：先更新 `servers` 的健康字段，再采样。
    async fn seed_sample(
        state: &AppState,
        server_id: &str,
        ts: i64,
        cpu: f64,
        conn: i64,
        process: i64,
    ) {
        repo::servers::update_health(
            &state.db.pool,
            server_id,
            "1.0.0",
            &repo::servers::HealthSnapshot {
                load1: 2.0,
                cpu_percent: Some(cpu),
                conn_count: Some(conn),
                process_count: Some(process),
                mem_used: 100,
                mem_total: 200,
                disk_used: 10,
                disk_total: 100,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::server_samples::record_round(&state.db.pool, ts)
            .await
            .unwrap();
    }

    fn assert_metric_arrays_same_len(body: &Value) {
        let t_len = body["t"].as_array().unwrap().len();
        for key in [
            "cpu_percent",
            "load1",
            "mem_used",
            "mem_total",
            "disk_used",
            "disk_total",
            "rx_bps",
            "tx_bps",
            "conn_count",
            "process_count",
        ] {
            assert_eq!(
                body[key].as_array().unwrap().len(),
                t_len,
                "{key} 必须与 t 等长"
            );
        }
    }

    fn max_number(body: &Value, key: &str) -> Option<f64> {
        body[key]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_f64)
            .reduce(f64::max)
    }

    #[tokio::test]
    async fn server_metrics_requires_admin_and_unknown_server_is_404() {
        let (app, state, cookie) = setup().await;
        let id = new_server(&state).await;
        let uri = format!("/api/v1/servers/{id}/metrics?range=24h");

        let (status, body) = get(&app, None, &uri).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

        let member = member_cookie(&state).await;
        let (status, body) = get(&app, Some(&member), &uri).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

        let (status, body) = get(
            &app,
            Some(&cookie),
            "/api/v1/servers/does-not-exist/metrics?range=24h",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "server.not_found");

        let (status, body) = get(&app, Some(&cookie), &uri).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["step_secs"], 300);
    }

    #[tokio::test]
    async fn server_metrics_selects_step_source_and_stays_within_300_points() {
        let (app, state, cookie) = setup().await;
        let id = new_server(&state).await;
        let now = repo::now();

        // 3 小时前：cpu 25，先跑 rollup（进入 5m / 60m）。
        seed_sample(&state, &id, now - 3 * 3_600, 25.0, 5, 50).await;
        repo::server_metrics::rollup_round(&state.db.pool, now)
            .await
            .unwrap();
        // 10 分钟前：cpu 75，只落原始表、不再 rollup。7 天内的 range 必须看到
        // 它，30 天 / 90 天只读 rollup，因此只能看到 25。
        seed_sample(&state, &id, now - 10 * 60, 75.0, 5, 50).await;

        for (range, step, points, expects_raw) in [
            ("1h", 60, 60, true),
            ("24h", 300, 288, true),
            ("7d", 3_600, 168, true),
            ("30d", 21_600, 120, false),
            ("90d", 86_400, 90, false),
        ] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/servers/{id}/metrics?range={range}"),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "range={range}: {body}");
            assert_eq!(body["step_secs"], step, "range={range}");
            assert_eq!(
                body["t"].as_array().unwrap().len(),
                points,
                "range={range} 点数必须 ≤300"
            );
            assert!(points <= 300);
            assert_metric_arrays_same_len(&body);

            let start = body["start"].as_i64().unwrap();
            let end = body["end"].as_i64().unwrap();
            let t: Vec<i64> = body["t"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| value.as_i64().unwrap())
                .collect();
            assert_eq!(t[0], start, "t[0] 必须是实际窗口起点");
            assert_eq!(
                *t.last().unwrap(),
                end - step,
                "最后一个桶起点 = end - step"
            );
            assert_eq!(
                end - start,
                points as i64 * step,
                "start/end 必须覆盖整个下采样窗口"
            );
            for index in 1..t.len() {
                assert_eq!(t[index] - t[index - 1], step, "桶步长必须稳定");
            }

            let max_cpu = max_number(&body, "cpu_percent").unwrap_or(f64::NAN);
            if expects_raw {
                assert_eq!(
                    max_cpu, 75.0,
                    "range={range} 应读 1 分钟原始采样，能看到 rollup 之后的 75"
                );
            } else {
                assert_eq!(
                    max_cpu, 25.0,
                    "range={range} 只读 rollup，不应看到原始表里的 75"
                );
            }
        }
    }

    /// 30d / 90d 的 6h / 1d 桶按 UTC+8 本地边界对齐：本地 23:59 与次日
    /// 00:01 的两条采样必须落在相邻桶，而不是被 epoch 边界合并。
    #[tokio::test]
    async fn server_metrics_30d_and_90d_buckets_follow_utc8_boundaries() {
        let (app, state, cookie) = setup().await;
        let id = new_server(&state).await;
        let now = repo::now();
        let day_start =
            pierwave_domain::time::business_day_start(pierwave_domain::time::business_day(now) - 1);

        seed_sample(&state, &id, day_start - 60, 10.0, 10, 100).await;
        seed_sample(&state, &id, day_start + 60, 20.0, 10, 100).await;
        repo::server_metrics::rollup_round(&state.db.pool, now)
            .await
            .unwrap();

        for (range, step, previous_bucket, current_bucket) in [
            ("30d", 21_600, day_start - 21_600, day_start),
            ("90d", 86_400, day_start - 86_400, day_start),
        ] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/servers/{id}/metrics?range={range}"),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "range={range}: {body}");
            assert_eq!(body["step_secs"], step, "range={range}");
            let t: Vec<i64> = body["t"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| value.as_i64().unwrap())
                .collect();
            for bucket in &t {
                assert_eq!(
                    (bucket + 28_800).rem_euclid(step),
                    0,
                    "range={range} 的桶必须按 UTC+8 对齐：{body}"
                );
            }
            let index = |bucket: i64| {
                t.iter()
                    .position(|value| *value == bucket)
                    .unwrap_or_else(|| panic!("range={range} 缺少桶 {bucket}：{t:?}"))
            };
            let previous = index(previous_bucket);
            let current = index(current_bucket);
            assert_eq!(
                body["cpu_percent"][previous], 10,
                "range={range} 本地 23:59 的采样应落在前一桶：{body}"
            );
            assert_eq!(
                body["cpu_percent"][current], 20,
                "range={range} 本地 00:01 的采样应落在新桶：{body}"
            );
        }
    }

    #[tokio::test]
    async fn server_metrics_fills_empty_buckets_with_null_and_keeps_real_zero() {
        let (app, state, cookie) = setup().await;
        let id = new_server(&state).await;

        // 空数据：200、固定点数、每条序列全是 null，不是 0。
        let (status, body) = get(
            &app,
            Some(&cookie),
            &format!("/api/v1/servers/{id}/metrics?range=24h"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["t"].as_array().unwrap().len(), 288);
        assert_metric_arrays_same_len(&body);
        for key in [
            "cpu_percent",
            "load1",
            "mem_used",
            "mem_total",
            "disk_used",
            "disk_total",
            "rx_bps",
            "tx_bps",
            "conn_count",
            "process_count",
        ] {
            assert!(
                body[key].as_array().unwrap().iter().all(Value::is_null),
                "空数据的 {key} 必须是 null，不能写 0"
            );
        }

        // 一条采样：只有它所在的 1 分钟桶有值，其它桶仍是 null；
        // conn_count = 0 是真实读数，必须保持 0 而不是 null。
        let sample_ts = repo::now() - 10 * 60;
        seed_sample(&state, &id, sample_ts, 42.0, 0, 7).await;
        let (status, body) = get(
            &app,
            Some(&cookie),
            &format!("/api/v1/servers/{id}/metrics?range=1h"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_metric_arrays_same_len(&body);
        let t: Vec<i64> = body["t"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_i64().unwrap())
            .collect();
        let sample_minute = repo::server_metrics::align_ts(sample_ts, 60);
        let index = t
            .iter()
            .position(|value| *value == sample_minute)
            .unwrap_or_else(|| panic!("采样点 {sample_minute} 不在 1h 窗口内：{t:?}"));
        assert_eq!(body["cpu_percent"][index], 42);
        assert_eq!(body["load1"][index], 2);
        assert_eq!(body["mem_used"][index], 100);
        assert_eq!(body["mem_total"][index], 200);
        assert_eq!(body["conn_count"][index], 0);
        assert_eq!(body["process_count"][index], 7);
        assert!(
            body["rx_bps"]
                .as_array()
                .unwrap()
                .iter()
                .all(Value::is_null),
            "没有速率采样时 rx_bps 必须全是 null"
        );
        assert_eq!(
            body["cpu_percent"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|value| !value.is_null())
                .count(),
            1,
            "只有一条采样，不能把空桶补成 0"
        );
    }

    #[tokio::test]
    async fn server_metrics_rejects_unknown_range_and_table_stays_capped() {
        let (app, state, cookie) = setup().await;
        let id = new_server(&state).await;

        for range in ["", "2d", "91d", "abc", "30m"] {
            let (status, body) = get(
                &app,
                Some(&cookie),
                &format!("/api/v1/servers/{id}/metrics?range={range}"),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "range={range}: {body}");
            assert_eq!(body["code"], "server.metrics_range_invalid");
        }
        // 连参数都不给：也是 400，不猜默认范围。
        let (status, body) = get(
            &app,
            Some(&cookie),
            &format!("/api/v1/servers/{id}/metrics"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.metrics_range_invalid");

        // 范围表本身：所有窗口 / 步长都 ≤300 点，选源与保留期边界一致。
        for range in METRIC_RANGES {
            assert!(
                range.window_secs / range.step_secs <= METRIC_MAX_POINTS,
                "range={} 超过 300 点",
                range.name
            );
        }
        assert_eq!(
            METRIC_RANGES.map(|range| (range.name, range.source_step)),
            [
                ("1h", 0),
                ("24h", 0),
                ("7d", 0),
                ("30d", 300),
                ("90d", 3_600)
            ]
        );
    }

    /// 安装脚本是 text/x-shellscript，不是 JSON：单独读原文。
    async fn get_text(app: &Router, uri: &str) -> (StatusCode, String) {
        let request = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    #[tokio::test]
    async fn patch_updates_and_delete_cascades_nodes() {
        let (app, state, cookie) = setup().await;

        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();
        repo::nodes::create(
            &state.db.pool,
            &id,
            repo::nodes::NewNode {
                tag: Some("vless-1".into()),
                name: "香港-01".into(),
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

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"hk-2"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(patched["server"]["name"], "hk-2");
        assert_eq!(patched["server"]["xray_mode"], "external");
        assert_eq!(
            patched["server"]["address"], "1.2.3.4",
            "没传的字段不应被清空"
        );

        // 地址也能单独 PATCH；改名不影响地址，改地址不影响名称。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"address":"2.3.4.5"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(patched["server"]["address"], "2.3.4.5");
        assert_eq!(patched["server"]["name"], "hk-2", "改名后的名称应保留");

        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"address":"   "}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "server.address_required");

        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name": "x".repeat(65)}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "server.name_too_long");

        let (status, _) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"  "}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body) = send(
            &app,
            &cookie,
            Method::DELETE,
            &format!("/api/v1/servers/{id}"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);

        let nodes = repo::nodes::list_by_server(&state.db.pool, &id)
            .await
            .unwrap();
        assert!(nodes.is_empty(), "服务器删除后节点应级联清理");

        let (status, _) = send(
            &app,
            &cookie,
            Method::DELETE,
            &format!("/api/v1/servers/{id}"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    /// 国家/地区代码：创建与 PATCH 都接受两位大写字母，空串可清空；
    /// 小写、数字、超长都拒绝，避免前端拿不到能转国旗的代码。
    #[tokio::test]
    async fn country_code_is_validated_and_editable() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","country_code":"hk"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{created}");
        assert_eq!(created["code"], "server.country_code_invalid");

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","country_code":"HK"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(created["server"]["country_code"], "HK");
        let id = created["server"]["id"].as_str().unwrap().to_string();

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"country_code":"jp"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{patched}");
        assert_eq!(patched["code"], "server.country_code_invalid");

        // `ZZ` 是用户分配代码，不在官方白名单：必须拒绝，前端才会显示地球。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"country_code":"ZZ"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{patched}");
        assert_eq!(patched["code"], "server.country_code_invalid");

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"country_code":"JP"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["country_code"], "JP");

        // 空串 = 清空；列表接口也必须带出这个字段（null）。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"country_code":""}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert!(patched["server"]["country_code"].is_null());

        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert!(listed["items"][0].get("country_code").is_some(), "{listed}");
        assert!(listed["items"][0]["country_code"].is_null(), "{listed}");
    }

    /// 列表接口带只读节点统计：总数、启用数、按节点数排序的协议（最多 4 个）。
    #[tokio::test]
    async fn list_includes_read_only_node_stats() {
        let (app, state, cookie) = setup().await;

        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","group_name":"香港"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();

        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"empty","address":"5.6.7.8"}),
        )
        .await;
        let empty_id = created["server"]["id"].as_str().unwrap().to_string();

        for (index, (tag, protocol, enabled)) in [
            ("vless-1", "vless", true),
            ("vless-2", "vless", false),
            ("vmess-1", "vmess", true),
        ]
        .into_iter()
        .enumerate()
        {
            repo::nodes::create(
                &state.db.pool,
                &id,
                repo::nodes::NewNode {
                    tag: Some(tag.into()),
                    name: tag.into(),
                    protocol: protocol.into(),
                    transport: "tcp".into(),
                    security: "none".into(),
                    port: 443 + index as i64,
                    public_port: None,
                    config_json: "{}".into(),
                    enabled,
                    cert_id: None,
                    bandwidth_kbps: None,
                    tags: Vec::new(),
                    region: None,
                },
            )
            .await
            .unwrap();
        }

        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");

        let hk = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap();
        assert_eq!(hk["group_name"], "香港");
        assert_eq!(hk["node_count"], 3);
        assert_eq!(hk["node_enabled_count"], 2);
        assert_eq!(hk["node_protocols"], serde_json::json!(["vless", "vmess"]));

        let empty = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == empty_id)
            .unwrap();
        assert_eq!(empty["node_count"], 0);
        assert_eq!(empty["node_enabled_count"], 0);
        assert_eq!(empty["node_protocols"], serde_json::json!([]));
    }

    /// 内联 Xray 从未实现过：留着这个选项只会让用户以为它可用。
    #[tokio::test]
    async fn embedded_xray_mode_is_rejected() {
        let (app, _state, cookie) = setup().await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"x","address":"1.2.3.4","xray_mode":"embedded"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"].as_str().unwrap().contains("内联"));
        assert_eq!(body["code"], "server.xray_mode_unsupported");
        assert_eq!(body["params"]["mode"], "embedded");
    }

    // ---- Agent 自升级 ----

    async fn seed_server(state: &AppState, allow: bool, agent_version: &str) -> String {
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update(&state.db.pool, &server.id, None, None, None, Some(allow))
            .await
            .unwrap();
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            agent_version,
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        server.id
    }

    /// 和 `setup` 一样，但把「最新版本」指向本地 JSON，测试绝不打 GitHub。
    async fn setup_with_latest(latest_url: String) -> (Router, AppState, String) {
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
        let mut state = AppState::new(db, "web/dist");
        state.agent_release.latest_url = latest_url;
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
        )
    }

    fn latest_file(tag: &str) -> (PathBuf, String) {
        let path =
            std::env::temp_dir().join(format!("pierwave-latest-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, format!(r#"{{"tag_name":"{tag}"}}"#)).unwrap();
        (path.clone(), path.to_string_lossy().into_owned())
    }

    #[tokio::test]
    async fn agent_upgrade_rejects_downgrade_and_disabled_switch() {
        let (app, state, cookie) = setup().await;

        let id = seed_server(&state, true, "0.6.0").await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.5.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let message = body["error"].as_str().unwrap();
        assert!(message.contains("不支持降级"), "{message}");

        let id = seed_server(&state, false, "0.5.0").await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"].as_str().unwrap().contains("未开启"));
    }

    #[tokio::test]
    async fn agent_upgrade_creates_pending_and_rejects_duplicate() {
        let (app, state, cookie) = setup().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        let id = seed_server(&state, true, "0.5.0").await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["upgrade"]["status"], "pending");
        assert_eq!(body["upgrade"]["from_version"], "0.5.0");
        assert_eq!(body["upgrade"]["to_version"], "0.6.0");

        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version.as_deref(), Some("0.6.0"));
        assert!(server.allow_agent_upgrade);

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.7.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"].as_str().unwrap().contains("进行中"));

        let (status, body) = send(
            &app,
            &cookie,
            Method::GET,
            &format!("/api/v1/servers/{id}/agent-upgrades"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["to_version"], "0.6.0");
        // 主控侧的阶段：尚未收到新版本心跳 = waiting_ack；收到后进入
        // stabilizing（稳定观察中，仍未成功）；稳定窗口满才 succeeded。
        assert_eq!(body["items"][0]["phase"], "waiting_ack", "{body}");
        assert!(body["items"][0]["confirmed_at"].is_null(), "{body}");
        let upgrade_id = body["items"][0]["id"].as_str().unwrap().to_string();
        repo::agent_upgrades::mark_confirmed(&state.db.pool, &upgrade_id, repo::now())
            .await
            .unwrap();
        let (status, body) = send(
            &app,
            &cookie,
            Method::GET,
            &format!("/api/v1/servers/{id}/agent-upgrades"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["status"], "pending", "{body}");
        assert_eq!(body["items"][0]["phase"], "stabilizing", "{body}");
        assert!(body["items"][0]["confirmed_at"].is_number(), "{body}");
        assert!(
            repo::agent_upgrades::complete_pending(&state.db.pool, &upgrade_id, &id, "0.6.0")
                .await
                .unwrap()
        );
        let (status, body) = send(
            &app,
            &cookie,
            Method::GET,
            &format!("/api/v1/servers/{id}/agent-upgrades"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["status"], "succeeded", "{body}");
        assert_eq!(body["items"][0]["phase"], "succeeded", "{body}");
    }

    /// 默认回环 http 场景：未配置 agent_base_url 时不能创建 pending 等 900 秒，
    /// 而是立即拒绝并写下清晰的失败记录（UI 的升级历史能看到原因）。
    #[tokio::test]
    async fn agent_upgrade_rejects_plaintext_base_url_immediately() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "agent.upgrade.https_required", "{body}");
        let message = body["error"].as_str().unwrap();
        assert!(
            message.contains("https://") && message.contains("agent_base_url"),
            "错误要说清原因与修法：{message}"
        );

        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            server.agent_target_version, None,
            "被拒绝的升级不能设置目标版本"
        );
        let items = repo::agent_upgrades::list_by_server(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(items.len(), 1, "要写入一条 failed 记录给 UI 看原因");
        assert_eq!(items[0].status, "failed");
        assert!(items[0].error.contains("https://"), "{}", items[0].error);

        // 配好 https 后立即可以正常创建（没有 900 秒的卡死窗口）。
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["upgrade"]["status"], "pending");
    }

    /// 只有反向代理 HTTPS 请求头（agent_base_url 为空）时，单台升级必须把推导
    /// 出的 HTTPS 地址固化；否则后台重新 render 回落 http，会把进行中的升级
    /// 计划清掉。已有显式配置不被覆盖。
    #[tokio::test]
    async fn header_only_https_upgrade_persists_agent_base_for_background_republish() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;
        let uri = format!("/api/v1/servers/{id}/agent-upgrade");
        let (status, body) = send_at(
            &app,
            &cookie,
            Method::POST,
            &uri,
            serde_json::json!({"version":"0.6.0"}),
            "panel.example.test",
            Some("https"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["upgrade"]["status"], "pending");
        let settings = state.settings.get_or_load(&state.db).await;
        assert_eq!(
            settings.agent_base_url, "https://panel.example.test",
            "请求头推导的 HTTPS base 必须固化给后台重发使用"
        );
        // 模拟后台没有请求头的解析：必须与请求头一致。
        let resolved = public_url::resolve(&state, None, PublicBaseKind::Agent).await;
        assert_eq!(resolved, "https://panel.example.test");
        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        let desired = crate::routes::desired::render(&state, &server, &resolved)
            .await
            .unwrap();
        let plan = desired.agent_upgrade.expect("后台 render 仍需保留升级计划");
        assert!(
            plan.asset_url.starts_with("https://panel.example.test/"),
            "{}",
            plan.asset_url
        );

        // 显式配置已存在时不被请求头覆盖。
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://configured.example.test",
        )
        .await
        .unwrap();
        state.settings.invalidate();
        let server2 = seed_server(&state, true, "0.5.0").await;
        let (status, body) = send_at(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{server2}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
            "header.example.test",
            Some("https"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let settings = state.settings.get_or_load(&state.db).await;
        assert_eq!(settings.agent_base_url, "https://configured.example.test");
    }

    /// 关闭 allow_agent_upgrade：同一写操作清目标并取消 pending；重新开启不得
    /// 复活旧 pending，也不会触发升级超时告警。
    #[tokio::test]
    async fn disabling_allow_agent_upgrade_cancels_pending_and_never_revives_it() {
        let (app, mut state, cookie) = setup().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        state.settings.invalidate();
        let transport = std::sync::Arc::new(crate::alerts::RecordingTransport::default());
        state.alerts = crate::alerts::Alerts::new(transport.clone());
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_events", "upgrade_failed")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let id = seed_server(&state, true, "0.5.0").await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version": "0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let old_upgrade_id = body["upgrade"]["id"].as_str().unwrap().to_string();

        // 关闭自升级。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"allow_agent_upgrade": false}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert!(!server.allow_agent_upgrade);
        assert_eq!(
            server.agent_target_version, None,
            "关闭自升级必须在同一写操作清掉目标版本"
        );
        let history = repo::agent_upgrades::list_by_server(&state.db.pool, &id)
            .await
            .unwrap();
        let cancelled = history
            .iter()
            .find(|upgrade| upgrade.id == old_upgrade_id)
            .unwrap();
        assert_eq!(cancelled.status, "cancelled");
        assert!(
            cancelled.error.contains("allow_agent_upgrade")
                || cancelled.error.contains("关闭")
                || cancelled.error.contains("取消"),
            "取消原因必须可读：{}",
            cancelled.error
        );
        assert!(
            repo::agent_upgrades::find_pending(&state.db.pool, &id)
                .await
                .unwrap()
                .is_none(),
            "关闭后不得残留 pending"
        );
        // 巡检不应对已取消记录发升级超时告警，也不得改回目标。
        assert!(crate::scheduler::run_upgrade_sweep(&state)
            .await
            .unwrap()
            .is_empty());
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        assert!(
            transport
                .sent()
                .iter()
                .all(|alert| alert.kind != "upgrade_failed"),
            "关闭自升级后不能触发超时告警：{:?}",
            transport.sent()
        );

        // 重新开启不得复活旧 pending / 旧目标。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"allow_agent_upgrade": true}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert!(server.allow_agent_upgrade);
        assert_eq!(server.agent_target_version, None);
        assert!(
            repo::agent_upgrades::find_pending(&state.db.pool, &id)
                .await
                .unwrap()
                .is_none(),
            "重新开启不得复活旧 pending"
        );
        let cancelled = repo::agent_upgrades::find_by_id(&state.db.pool, &old_upgrade_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancelled.status, "cancelled");

        // 重新开启后可以正常发起一次新的升级。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version": "0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_ne!(body["upgrade"]["id"].as_str().unwrap(), old_upgrade_id);
        assert_eq!(body["upgrade"]["status"], "pending");
    }

    /// 显式取消接口：有 pending 时清目标并标 cancelled、写审计、返回
    /// `{cancelled:true}`；再次调用幂等返回 `{cancelled:false}`。
    #[tokio::test]
    async fn cancel_upgrade_endpoint_is_idempotent_and_audited() {
        let (app, state, cookie) = setup().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        state.settings.invalidate();
        let id = seed_server(&state, true, "0.5.0").await;

        // 无 pending 也幂等。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/upgrade/cancel"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["cancelled"], false, "{body}");

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version": "0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let upgrade_id = body["upgrade"]["id"].as_str().unwrap().to_string();

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/upgrade/cancel"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["cancelled"], true, "{body}");
        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version, None);
        let upgrade = repo::agent_upgrades::find_by_id(&state.db.pool, &upgrade_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(upgrade.status, "cancelled");
        assert!(
            upgrade.error.contains("取消"),
            "取消原因必须可读：{}",
            upgrade.error
        );
        assert!(repo::agent_upgrades::find_pending(&state.db.pool, &id)
            .await
            .unwrap()
            .is_none());

        // 幂等：第二次返回 cancelled=false，状态不变。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/upgrade/cancel"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["cancelled"], false, "{body}");

        // 审计记录。
        let logs = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = logs
            .iter()
            .find(|entry| {
                entry.action == "agent.upgrade.cancel"
                    && entry
                        .detail
                        .as_ref()
                        .is_some_and(|detail| detail["cancelled"] == true)
            })
            .expect("取消升级必须写审计");
        let detail = entry.detail.as_ref().expect("审计 detail 必须是 JSON");
        assert_eq!(detail["cancelled"], true);
        assert_eq!(detail["to"], "0.6.0");
        assert_eq!(detail["upgrade_id"], upgrade_id);
    }

    /// 并发触发同一台服务器：只能产生一条 pending（一张 200，其余 400
    /// in_progress），目标版本只被写入一次。
    #[tokio::test]
    async fn concurrent_upgrade_triggers_create_only_one_pending() {
        use futures_util::future::join_all;

        let (app, state, cookie) = setup().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        state.settings.invalidate();
        let id = seed_server(&state, true, "0.5.0").await;
        let uri = format!("/api/v1/servers/{id}/agent-upgrade");

        let requests = (0..4).map(|_| {
            let app = app.clone();
            let cookie = cookie.clone();
            let uri = uri.clone();
            async move {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri(&uri)
                    .header("cookie", &cookie)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"version": "0.6.0"}).to_string(),
                    ))
                    .unwrap();
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                    .await
                    .unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                (status, body)
            }
        });
        let responses = join_all(requests).await;
        let ok = responses
            .iter()
            .filter(|(status, _)| *status == StatusCode::OK)
            .count();
        let in_progress = responses
            .iter()
            .filter(|(status, body)| {
                *status == StatusCode::BAD_REQUEST && body["code"] == "agent.upgrade.in_progress"
            })
            .count();
        assert_eq!(ok, 1, "并发触发只能成功一次：{responses:?}");
        assert_eq!(in_progress, 3, "其余必须返回 in_progress：{responses:?}");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &id)
                .await
                .unwrap()
                .len(),
            1,
            "只能产生一条升级记录"
        );
        let server = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version.as_deref(), Some("0.6.0"));
    }

    #[tokio::test]
    async fn empty_version_resolves_latest_and_caches_it() {
        let (latest_path, latest_url) = latest_file("v0.6.0");
        let (app, state, cookie) = setup_with_latest(latest_url).await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();

        let first = seed_server(&state, true, "0.5.0").await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{first}/agent-upgrade"),
            serde_json::json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["upgrade"]["to_version"], "v0.6.0");

        // 删掉「GitHub API」后第二台服务器仍能留空提交：说明走了 5 分钟缓存。
        std::fs::remove_file(latest_path).unwrap();
        let second = seed_server(&state, true, "0.5.0").await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{second}/agent-upgrade"),
            serde_json::json!({"version": ""}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "缓存应避免再次回源：{body}");
        assert_eq!(body["upgrade"]["to_version"], "v0.6.0");
    }

    #[tokio::test]
    async fn empty_version_fails_with_chinese_hint_when_latest_unavailable() {
        let (app, state, cookie) = setup_with_latest("/definitely/not/a/latest.json".into()).await;
        let id = seed_server(&state, true, "0.5.0").await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"].as_str().unwrap().contains("无法获取最新版本"));
    }

    #[tokio::test]
    async fn unsupported_arch_is_rejected() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;
        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                arch: "mips".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            serde_json::json!({"version":"0.6.0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"]
            .as_str()
            .unwrap()
            .contains("不支持的 CPU 架构"));
    }

    /// 列表里的当前速率：有两次心跳 → 数值；旧 Agent / 回绕 → null（前端 —）。
    #[tokio::test]
    async fn server_list_exposes_net_rate_and_keeps_it_null_without_data() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, false, "0.13.2").await;

        // 旧 Agent：三个字段都没上报 → JSON 必须是 null。
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["items"][0]["net_rx_bps"].is_null(),
            "没有速率时必须 null，不能是 0：{body}"
        );
        assert!(body["items"][0]["net_tx_bps"].is_null());

        // 两次心跳：60 秒 +12.3 MB / +1.2 MB → 205000 / 20000 B/s。
        repo::servers::update_net_counters(&state.db.pool, &id, 1_000, 2_000, 1_000)
            .await
            .unwrap();
        repo::servers::update_net_counters(
            &state.db.pool,
            &id,
            1_000 + 12_300_000,
            2_000 + 1_200_000,
            1_060,
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let rx = body["items"][0]["net_rx_bps"].as_f64().unwrap();
        let tx = body["items"][0]["net_tx_bps"].as_f64().unwrap();
        assert!((rx - 205_000.0).abs() < 1e-6, "{body}");
        assert!((tx - 20_000.0).abs() < 1e-6, "{body}");

        // 计数回绕：本次差值被丢弃，速率回到 null（不是负数 / 尖峰）。
        repo::servers::update_net_counters(&state.db.pool, &id, 10, 10, 1_120)
            .await
            .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["items"][0]["net_rx_bps"].is_null(), "{body}");
        assert!(body["items"][0]["net_tx_bps"].is_null(), "{body}");
    }

    /// API 契约：`allow_agent_upgrade` 必须是 boolean，不是 0/1。
    #[tokio::test]
    async fn server_view_serializes_allow_agent_upgrade_as_boolean() {
        let (app, state, cookie) = setup().await;
        seed_server(&state, true, "0.5.0").await;

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let server = &body["items"][0];
        assert_eq!(
            server["allow_agent_upgrade"].as_bool(),
            Some(true),
            "必须是 JSON boolean：{server}"
        );
        assert!(server["agent_target_version"].is_null());
    }

    /// NEW-5：服务器列表带出 pending 升级的最近错误与阶段，供面板在「待升级」
    /// 行直接提示失败原因；无 pending 或取消后必须为 null。
    #[tokio::test]
    async fn server_list_exposes_pending_upgrade_error_and_phase() {
        let (app, state, cookie) = setup().await;
        repo::settings::set(
            &state.db.pool,
            "agent_base_url",
            "https://panel.example.test",
        )
        .await
        .unwrap();
        let id = seed_server(&state, true, "0.20.7").await;

        // 没有 pending：两个字段都存在且为 null。
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["items"][0].get("agent_upgrade_error").is_some(),
            "{body}"
        );
        assert!(body["items"][0]["agent_upgrade_error"].is_null(), "{body}");
        assert!(body["items"][0]["agent_upgrade_phase"].is_null(), "{body}");

        // 下发升级：pending / waiting_ack，暂无错误。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/agent-upgrade"),
            json!({"version": "0.21.1"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (_, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        let row = &body["items"][0];
        assert_eq!(row["agent_upgrade_phase"], "waiting_ack", "{row}");
        assert!(row["agent_upgrade_error"].is_null(), "{row}");

        // Agent 上报失败（RuntimeReport）：状态仍 pending，错误直接出现在行上。
        let updated = repo::agent_upgrades::update_pending_error(
            &state.db.pool,
            &id,
            "0.21.1",
            "升级包 sha256 校验失败，拒绝升级",
        )
        .await
        .unwrap();
        assert!(updated.is_some(), "应命中 pending 记录");
        let (_, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        let row = &body["items"][0];
        assert_eq!(row["agent_upgrade_phase"], "waiting_ack", "{row}");
        assert_eq!(
            row["agent_upgrade_error"], "升级包 sha256 校验失败，拒绝升级",
            "{row}"
        );

        // 新版本心跳已到时进入稳定观察窗口：phase 变为 stabilizing。
        repo::agent_upgrades::mark_confirmed(
            &state.db.pool,
            updated.as_deref().unwrap(),
            repo::now(),
        )
        .await
        .unwrap();
        let (_, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(
            body["items"][0]["agent_upgrade_phase"], "stabilizing",
            "{body}"
        );

        // 取消后不再是 pending：字段回到 null（历史里的取消原因不带出）。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/upgrade/cancel"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (_, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert!(body["items"][0]["agent_upgrade_error"].is_null(), "{body}");
        assert!(body["items"][0]["agent_upgrade_phase"].is_null(), "{body}");
    }

    /// 公开可见性（迁移 0064 / 0102）：API 新建默认不公开（DB 迁移默认值
    /// 保持 1 供存量），列表返回 boolean；PATCH 三态里「不传」保持原值。
    #[tokio::test]
    async fn server_public_visible_is_boolean_and_patch_is_partial() {
        let (app, state, cookie) = setup().await;
        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let id = created["server"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            created["server"]["public_visible"].as_bool(),
            Some(false),
            "API 新建服务器默认不公开：{created}"
        );
        assert_eq!(
            created["server"]["public_billing_visible"].as_bool(),
            Some(false),
            "API 新建服务器默认不公开费用：{created}"
        );
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert!(!stored.public_visible);
        assert_eq!(stored.public_billing_visible, Some(false));

        // 只改名字：可见性不变。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"hk-renamed"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["server"]["public_visible"].as_bool(),
            Some(false),
            "没传 public_visible 不能改它：{body}"
        );
        assert_eq!(
            body["server"]["public_billing_visible"].as_bool(),
            Some(false),
            "没传 public_billing_visible 不能改它：{body}"
        );

        // 显式公开 + 公开费用。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"public_visible": true, "public_billing_visible": true}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["server"]["public_visible"].as_bool(), Some(true));
        assert_eq!(
            body["server"]["public_billing_visible"].as_bool(),
            Some(true)
        );
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(
            listed["items"][0]["public_visible"].as_bool(),
            Some(true),
            "列表必须以 boolean 返回：{listed}"
        );
        assert_eq!(
            listed["items"][0]["public_billing_visible"].as_bool(),
            Some(true)
        );

        // 显式隐藏：响应 + 库都必须一致。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"public_visible": false, "public_billing_visible": false}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["server"]["public_visible"].as_bool(), Some(false));
        assert_eq!(
            body["server"]["public_billing_visible"].as_bool(),
            Some(false)
        );
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert!(!stored.public_visible);
        assert_eq!(stored.public_billing_visible, Some(false));

        // 只有显式 true 才公开：创建时带 false 仍不公开。
        let (status, hidden) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"hk-2",
                "address":"1.2.3.5",
                "public_visible": false,
                "public_billing_visible": false
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{hidden}");
        assert_eq!(
            hidden["server"]["public_visible"].as_bool(),
            Some(false),
            "{hidden}"
        );
        assert_eq!(
            hidden["server"]["public_billing_visible"].as_bool(),
            Some(false),
            "{hidden}"
        );

        // 创建时显式 true 才公开。
        let (status, visible) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"hk-3",
                "address":"1.2.3.6",
                "public_visible": true,
                "public_billing_visible": true
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{visible}");
        assert_eq!(
            visible["server"]["public_visible"].as_bool(),
            Some(true),
            "{visible}"
        );
        assert_eq!(
            visible["server"]["public_billing_visible"].as_bool(),
            Some(true),
            "{visible}"
        );

        // 类型错误仍然 422，而不是把字符串 "false" 当成 false。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"public_visible": "false"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    }

    /// 管理端列表必须带出新增的 OS / 虚拟化 / 国家字段：
    /// 旧 Agent 没有 os_* / virt 时为 null，arch 为空串。
    /// B3：只传 `public_billing_visible` 的 PATCH 必须生效并写审计，
    /// 不能落入「至少需要一个更新字段」的 400——其它字段部分更新语义不变。
    #[tokio::test]
    async fn server_public_billing_visible_can_be_patched_alone_and_is_audited() {
        let (app, state, cookie) = setup().await;
        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"billing-only","address":"1.2.3.4"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let id = created["server"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            created["server"]["public_billing_visible"].as_bool(),
            Some(false)
        );

        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"public_billing_visible": true}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "只传该字段不能再是 400：{body}");
        assert_eq!(
            body["server"]["public_billing_visible"].as_bool(),
            Some(true)
        );
        assert_eq!(
            body["server"]["public_visible"].as_bool(),
            Some(false),
            "其它字段保持不变"
        );
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(stored.public_billing_visible, Some(true));
        let entries = repo::audit::list(&state.db.pool, 20).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| {
                entry.action == "server.update" && entry.target.as_deref() == Some(id.as_str())
            })
            .expect("缺少 server.update 审计");
        let detail = entry.detail.as_ref().unwrap();
        assert!(
            detail["changes"]
                .to_string()
                .contains("public_billing_visible"),
            "审计必须包含该字段变更：{detail}"
        );

        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"public_billing_visible": false}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["server"]["public_billing_visible"].as_bool(),
            Some(false)
        );
    }

    #[tokio::test]
    async fn server_list_exposes_os_virt_and_country() {
        let (app, state, cookie) = setup().await;
        let (server, _token) = repo::servers::create_with_country(
            &state.db.pool,
            "hk-1",
            "1.2.3.4",
            "external",
            Some("HK"),
        )
        .await
        .unwrap();
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.7.2",
            &repo::servers::HealthSnapshot {
                arch: "x86_64".into(),
                os_name: Some("Debian GNU/Linux".into()),
                os_version: Some("12".into()),
                virt: Some("kvm".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let row = &body["items"][0];
        assert_eq!(row["country_code"], "HK");
        assert_eq!(row["os_name"], "Debian GNU/Linux");
        assert_eq!(row["os_version"], "12");
        assert_eq!(row["virt"], "kvm");
        assert_eq!(row["arch"], "x86_64");
    }

    /// 管理端列表必须带出 `realm_available`：null = 未知（旧 Agent），
    /// true / false 是 Agent 明确上报的静态事实，前端据此在创建前提示。
    #[tokio::test]
    async fn server_list_exposes_realm_availability() {
        let (app, state, cookie) = setup().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        // 从未上报过：字段存在且为 null，不能是 false。
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let row = &body["items"][0];
        assert!(row.get("realm_available").is_some(), "{row}");
        assert!(row["realm_available"].is_null(), "{row}");

        for (reported, expected) in [(true, true), (false, false)] {
            repo::servers::update_health(
                &state.db.pool,
                &server.id,
                "0.8.0",
                &repo::servers::HealthSnapshot {
                    realm_available: Some(reported),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

            let (status, body) =
                send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                body["items"][0]["realm_available"], expected,
                "心跳写入后列表必须原样带出：{body}"
            );
        }

        // 旧 Agent 再接回来：没有该字段 = 未知，重新落 NULL。
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.7.0",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["items"][0]["realm_available"].is_null(), "{body}");
    }

    /// 离线只改 status，不能清空最后一次心跳带来的 realm 可用性。
    #[tokio::test]
    async fn offline_server_keeps_last_realm_availability() {
        let (app, state, cookie) = setup().await;
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update_health(
            &state.db.pool,
            &server.id,
            "0.8.0",
            &repo::servers::HealthSnapshot {
                realm_available: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo::servers::mark_offline(&state.db.pool, &server.id)
            .await
            .unwrap();

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let row = &body["items"][0];
        assert_eq!(row["status"], "offline");
        assert_eq!(
            row["realm_available"], false,
            "离线服务器必须保留最后一次上报值：{row}"
        );
    }

    // ---- 连接令牌重置 / 静态命令 ----

    /// 面板给出的安装命令：先下载再执行，curl 失败时不得继续执行且整条命令非 0。
    fn expected_install_command(flags: &str, base: &str, token: &str) -> String {
        format!(
            "(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f \"$TMP\"' 0 1 2 3 15; curl {flags} -fsSL \"{base}/api/agent/install.sh?token={token}\" -o \"$TMP\" && sudo bash \"$TMP\")"
        )
    }

    /// 面板给出的命令会被粘贴进 bash / zsh。zsh 不做无引号变量拆词，未加引号的
    /// URL 还会被当作 glob 直接报错；所以两条路径都要用真实 shell 跑过。
    fn available_shells() -> Vec<&'static str> {
        let mut shells = vec!["sh"];
        if std::process::Command::new("zsh")
            .arg("--version")
            .output()
            .is_ok()
        {
            shells.push("zsh");
        }
        shells
    }

    #[test]
    fn local_agent_commands_are_valid_shell() {
        for shell in available_shells() {
            for subcommand in ["upgrade", "uninstall"] {
                let command = local_agent_command(subcommand);
                assert!(
                    command.contains("/etc/pierwave-agent/config.toml")
                        && command.contains("master_url")
                        && command.contains("curl")
                        && command.contains("mktemp")
                        && command.contains("umask 077")
                        && command.contains("trap")
                        && !command.contains("$$")
                        && !command.contains("/tmp/pierwave-agent-install"),
                    "{command}"
                );
                let output = std::process::Command::new(shell)
                    .arg("-n")
                    .arg("-c")
                    .arg(&command)
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{subcommand} command is not valid {shell}: {}\n{command}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }

            let install = install_command("https://panel.example.com", "tok");
            let output = std::process::Command::new(shell)
                .arg("-n")
                .arg("-c")
                .arg(&install)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "install command is not valid {shell}: {}\n{install}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert!(
            install_command("https://panel.example.com", "tok")
                .contains("\"https://panel.example.com/api/agent/install.sh?token=tok\""),
            "URL 必须加双引号，否则 zsh 会把 ? 当作 glob"
        );
    }

    /// 安装命令不能是 `curl ... | sudo bash`：curl 返回 400 / 连接失败时
    /// bash 会因空输入退出 0，安装失败被吞掉。命令必须非 0，且不能执行任何脚本。
    #[cfg(unix)]
    #[test]
    fn install_command_propagates_curl_failures() {
        use std::os::unix::fs::PermissionsExt;

        let dir =
            std::env::temp_dir().join(format!("pierwave-install-command-{}", uuid::Uuid::new_v4()));
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let sudo_marker = dir.join("sudo-ran");
        let sudo = bin.join("sudo");
        std::fs::write(
            &sudo,
            format!("#!/bin/sh\n: > '{}'\nexec \"$@\"\n", sudo_marker.display()),
        )
        .unwrap();
        std::fs::set_permissions(&sudo, std::fs::Permissions::from_mode(0o755)).unwrap();
        let curl = bin.join("curl");
        let command = install_command("https://panel.example.com", "tok");
        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );

        for shell in available_shells() {
            for (exit_code, label) in [(22, "HTTP 400"), (7, "connection refused")] {
                let _ = std::fs::remove_file(&sudo_marker);
                std::fs::write(
                    &curl,
                    format!("#!/bin/sh\necho 'curl failed: {label}' >&2\nexit {exit_code}\n"),
                )
                .unwrap();
                std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();

                let output = std::process::Command::new(shell)
                    .arg("-c")
                    .arg(&command)
                    .env("PATH", &path)
                    .output()
                    .unwrap();
                assert!(
                    !output.status.success(),
                    "{shell}: {label} 时命令必须非 0，实际 {:?}\nstderr: {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr)
                );
                assert!(
                    !sudo_marker.exists(),
                    "{shell}: {label} 时不能执行 sudo bash / 安装脚本"
                );
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 安装命令必须使用不可预测的 0600 临时文件；成功、curl 失败和脚本失败都要
    /// 清理，并把失败退出码原样传回。
    #[cfg(unix)]
    #[test]
    fn install_command_uses_private_temp_files_and_propagates_exit_codes() {
        use std::os::unix::fs::PermissionsExt;

        let dir =
            std::env::temp_dir().join(format!("pierwave-install-temp-{}", uuid::Uuid::new_v4()));
        let bin = dir.join("bin");
        let work = dir.join("work");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let path_log = dir.join("curl-path.log");
        let mode_log = dir.join("curl-mode.log");
        let sudo_log = dir.join("sudo.log");

        let curl = bin.join("curl");
        std::fs::write(
            &curl,
            r#"#!/bin/sh
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "$out" >> "$PW_PATH_LOG"
if [ -n "$out" ]; then
  ls -ld "$out" >> "$PW_MODE_LOG" 2>&1 || true
fi
if [ "${PW_CURL_EXIT:-0}" -ne 0 ]; then
  exit "${PW_CURL_EXIT}"
fi
printf '%s\n' '#!/bin/sh' 'exit 0' > "$out"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();

        let sudo = bin.join("sudo");
        std::fs::write(
            &sudo,
            r#"#!/bin/sh
printf '%s\n' "$*" >> "$PW_SUDO_LOG"
exit "${PW_SUDO_EXIT:-0}"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&sudo, std::fs::Permissions::from_mode(0o755)).unwrap();

        let command = install_command("https://panel.example.com", "tok");
        assert!(
            command.contains("mktemp")
                && command.contains("umask 077")
                && command.contains("trap")
                && !command.contains("$$")
                && !command.contains("/tmp/pierwave-agent-install"),
            "安装命令必须使用随机临时文件并在信号 / 退出时清理：{command}"
        );

        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let run = |shell: &str, curl_exit: &str, sudo_exit: &str| {
            for log in [&path_log, &mode_log, &sudo_log] {
                let _ = std::fs::write(log, "");
            }
            std::process::Command::new(shell)
                .arg("-c")
                .arg(&command)
                .env("PATH", &path)
                .env("TMPDIR", &work)
                .env("PW_PATH_LOG", &path_log)
                .env("PW_MODE_LOG", &mode_log)
                .env("PW_SUDO_LOG", &sudo_log)
                .env("PW_CURL_EXIT", curl_exit)
                .env("PW_SUDO_EXIT", sudo_exit)
                .output()
                .unwrap()
        };
        let read = |log: &std::path::Path| std::fs::read_to_string(log).unwrap_or_default();
        let temp_paths = || -> Vec<String> {
            read(&path_log)
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect()
        };

        for shell in available_shells() {
            // 成功路径：0600、执行后清理，且临时文件名不可预测。
            let first = run(shell, "0", "0");
            assert!(
                first.status.success(),
                "{shell}: 安装命令在成功时应退出 0：{:?}\nstderr: {}",
                first.status,
                String::from_utf8_lossy(&first.stderr)
            );
            let first_paths = temp_paths();
            assert_eq!(first_paths.len(), 1, "{shell}: {first_paths:?}");
            let first_path = &first_paths[0];
            assert!(
                !first_path.contains("pierwave-agent-install"),
                "{shell}: 不能使用可预测的固定文件名：{first_path}"
            );
            let modes = read(&mode_log);
            assert!(
                modes.lines().any(|line| line.starts_with("-rw-------")),
                "{shell}: 下载脚本必须是 0600：{modes}"
            );
            assert!(
                !std::path::Path::new(first_path).exists(),
                "{shell}: 成功执行后临时脚本必须清理：{first_path}"
            );
            assert!(
                read(&sudo_log).contains(&format!("bash {first_path}")),
                "{shell}: 下载完成后应执行 sudo bash: {}",
                read(&sudo_log)
            );

            let second = run(shell, "0", "0");
            assert!(second.status.success(), "{shell}: {:?}", second.status);
            let second_paths = temp_paths();
            assert_eq!(second_paths.len(), 1, "{shell}: {second_paths:?}");
            assert_ne!(
                first_path, &second_paths[0],
                "{shell}: 两次 mktemp 文件名应不同（不可预测）"
            );
            assert!(
                !std::path::Path::new(&second_paths[0]).exists(),
                "{shell}: 第二次执行后临时脚本也必须清理：{}",
                second_paths[0]
            );

            // curl 失败：保留原始退出码，绝不执行 sudo，并清理 mktemp 创建的空文件。
            let failed = run(shell, "22", "0");
            assert_eq!(
                failed.status.code(),
                Some(22),
                "{shell}: {:?}",
                failed.status
            );
            assert!(
                read(&sudo_log).is_empty(),
                "{shell}: curl 失败时不能执行安装脚本：{}",
                read(&sudo_log)
            );
            let failed_paths = temp_paths();
            assert_eq!(failed_paths.len(), 1, "{shell}: {failed_paths:?}");
            assert!(
                !std::path::Path::new(&failed_paths[0]).exists(),
                "{shell}: curl 失败后临时文件必须清理：{}",
                failed_paths[0]
            );

            // 安装脚本失败：退出码原样传回，并清理临时脚本。
            let script_failed = run(shell, "0", "7");
            assert_eq!(
                script_failed.status.code(),
                Some(7),
                "{shell}: {:?}",
                script_failed.status
            );
            assert!(!read(&sudo_log).is_empty());
            let script_failed_paths = temp_paths();
            assert_eq!(
                script_failed_paths.len(),
                1,
                "{shell}: {script_failed_paths:?}"
            );
            assert!(
                !std::path::Path::new(&script_failed_paths[0]).exists(),
                "{shell}: 安装脚本失败后临时文件必须清理：{}",
                script_failed_paths[0]
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 升级 / 卸载命令同样不能用管道吞掉 curl 失败。
    #[cfg(unix)]
    #[test]
    fn local_agent_command_propagates_curl_failures() {
        use std::os::unix::fs::PermissionsExt;

        let dir =
            std::env::temp_dir().join(format!("pierwave-local-command-{}", uuid::Uuid::new_v4()));
        let bin = dir.join("bin");
        let work = dir.join("work");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let curl_log = dir.join("curl.log");
        let curl = bin.join("curl");
        std::fs::write(
            &curl,
            r#"#!/bin/sh
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "$out" >> "$PW_LOCAL_PATH_LOG"
exit 22
"#,
        )
        .unwrap();
        std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );

        for shell in available_shells() {
            for subcommand in ["upgrade", "uninstall"] {
                let _ = std::fs::write(&curl_log, "");
                let command = local_agent_command(subcommand);
                let output = std::process::Command::new(shell)
                    .arg("-c")
                    .arg(&command)
                    .env("PATH", &path)
                    .env("TMPDIR", &work)
                    .env("PW_LOCAL_PATH_LOG", &curl_log)
                    .output()
                    .unwrap();
                assert!(
                    output.status.code() == Some(22),
                    "{shell}: {subcommand} 在 curl 失败时必须原样传回退出码 22，实际 {:?}\nstderr: {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr)
                );
                let temp_path = std::fs::read_to_string(&curl_log).unwrap_or_default();
                let temp_path = temp_path.trim();
                assert!(
                    !temp_path.is_empty() && !temp_path.contains("pierwave-agent-install"),
                    "{shell}: {subcommand} 必须用 mktemp 生成的临时路径下载脚本：{temp_path:?}"
                );
                assert!(
                    !std::path::Path::new(temp_path).exists(),
                    "{shell}: {subcommand} 在 curl 失败后必须清理临时文件：{temp_path}"
                );
                assert!(
                    std::fs::read_dir(&work).unwrap().next().is_none(),
                    "{shell}: {subcommand} 在 curl 失败后必须清理临时文件"
                );
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// zsh 不会按空格拆分 `$CURL_PROTO` 这种未加引号的变量；升级 / 卸载命令
    /// 必须通过 `"$@"` 把 `--proto`、`=https`、`--tlsv1.2` 作为独立 argv 传给 curl。
    #[cfg(unix)]
    #[test]
    fn local_agent_commands_pass_https_curl_flags_as_arguments_in_sh_and_zsh() {
        use std::os::unix::fs::PermissionsExt;

        let dir =
            std::env::temp_dir().join(format!("pierwave-local-https-{}", uuid::Uuid::new_v4()));
        let bin = dir.join("bin");
        let work = dir.join("work");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let args_log = dir.join("curl-args.log");
        let out_log = dir.join("curl-out.log");

        // 本机可能没有 /etc/pierwave-agent/config.toml，用假的 sed 提供主控地址与 token。
        let sed = bin.join("sed");
        std::fs::write(
            &sed,
            r#"#!/bin/sh
case "$*" in
  *"^token"*) printf '%s\n' "${PW_TOKEN}" ;;
  *"^master_url"*) printf '%s\n' "${PW_MASTER}" ;;
  *) cat ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&sed, std::fs::Permissions::from_mode(0o755)).unwrap();

        let curl = bin.join("curl");
        std::fs::write(
            &curl,
            r#"#!/bin/sh
for arg in "$@"; do
  printf '%s\n' "$arg" >> "$PW_ARGS_LOG"
done
printf '%s\n' '---' >> "$PW_ARGS_LOG"
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "$out" >> "$PW_OUT_LOG"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$out"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );

        for (master, expect_tls) in [
            ("https://panel.example.com", true),
            ("http://127.0.0.1:8787", false),
        ] {
            for shell in available_shells() {
                for subcommand in ["upgrade", "uninstall"] {
                    let _ = std::fs::write(&args_log, "");
                    let _ = std::fs::write(&out_log, "");
                    let output = std::process::Command::new(shell)
                        .arg("-c")
                        .arg(local_agent_command(subcommand))
                        .env("PATH", &path)
                        .env("TMPDIR", &work)
                        .env("PW_TOKEN", "tok123")
                        .env("PW_MASTER", master)
                        .env("PW_ARGS_LOG", &args_log)
                        .env("PW_OUT_LOG", &out_log)
                        .output()
                        .unwrap();
                    assert!(
                        output.status.success(),
                        "{shell}: {subcommand} {master} 应成功：{:?}\nstderr: {}",
                        output.status,
                        String::from_utf8_lossy(&output.stderr)
                    );

                    let args = std::fs::read_to_string(&args_log).unwrap_or_default();
                    let lines: Vec<&str> = args.lines().collect();
                    let expected_prefix: &[&str] = if expect_tls {
                        &["--proto", "=https", "--tlsv1.2", "-fsSL"]
                    } else {
                        &["-fsSL"]
                    };
                    assert_eq!(
                        &lines[..expected_prefix.len()],
                        expected_prefix,
                        "{shell}: {subcommand} {master} curl 参数必须是独立 argv，实际：{lines:?}"
                    );
                    let url = lines
                        .get(expected_prefix.len())
                        .copied()
                        .unwrap_or_default();
                    assert_eq!(
                        url,
                        format!("{master}/api/agent/install.sh?token=tok123"),
                        "{shell}: {subcommand} URL 必须是完整的一个参数（带引号）"
                    );
                    assert_eq!(lines.get(expected_prefix.len() + 1), Some(&"-o"));
                    assert!(
                        !std::fs::read_to_string(&out_log)
                            .unwrap_or_default()
                            .trim()
                            .is_empty(),
                        "{shell}: {subcommand} 必须使用 mktemp 临时文件"
                    );
                    assert!(
                        std::fs::read_dir(&work).unwrap().next().is_none(),
                        "{shell}: {subcommand} 执行后必须清理临时的 0600 脚本"
                    );
                }
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 创建响应是唯一可能带 `commands.install` 的地方；列表里必须是 null。
    #[tokio::test]
    async fn server_json_exposes_static_commands_and_null_install_in_list() {
        let (app, _state, cookie) = setup().await;
        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");

        let token = created["token"].as_str().unwrap();
        let install = created["install_command"].as_str().unwrap();
        assert!(
            install.contains(token),
            "安装命令必须带一次性 token：{install}"
        );
        assert_eq!(created["server"]["commands"]["install"], install);

        let commands = &created["server"]["commands"];
        assert_eq!(commands["stop"], "systemctl stop pierwave-agent");
        assert_eq!(commands["restart"], "systemctl restart pierwave-agent");
        let upgrade = commands["upgrade"].as_str().unwrap();
        let uninstall = commands["uninstall"].as_str().unwrap();
        assert!(
            upgrade.contains("/api/agent/install.sh") && upgrade.ends_with("upgrade)"),
            "{upgrade}"
        );
        assert!(
            uninstall.contains("/api/agent/install.sh") && uninstall.ends_with("uninstall)"),
            "{uninstall}"
        );
        assert!(
            !upgrade.contains(token),
            "静态命令不能包含 token：{upgrade}"
        );
        assert!(
            !uninstall.contains(token),
            "静态命令不能包含 token：{uninstall}"
        );
        assert!(
            upgrade.contains("/etc/pierwave-agent/config.toml")
                && upgrade.contains("master_url")
                && uninstall.contains("/etc/pierwave-agent/config.toml"),
            "静态命令必须从本机配置读取 token/master_url：{upgrade}"
        );

        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert!(
            listed["items"][0]["commands"]["install"].is_null(),
            "{listed}"
        );
        assert_eq!(
            listed["items"][0]["commands"]["stop"],
            "systemctl stop pierwave-agent"
        );
    }

    /// 配置 Agent 对外地址后，安装命令与升级/卸载命令都改用配置值。
    #[tokio::test]
    async fn configured_agent_base_drives_install_and_static_commands() {
        let (app, _state, cookie) = setup().await;
        // 走管理员 PATCH，而不是直接写库：保存后的下一个请求必须立即生效。
        let (status, saved) = send(
            &app,
            &cookie,
            Method::PATCH,
            "/api/v1/settings",
            serde_json::json!({"agent_base_url": "https://panel.example.com"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{saved}");

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");

        let token = created["token"].as_str().unwrap();
        let install = created["install_command"].as_str().unwrap();
        assert_eq!(
            install,
            expected_install_command(
                "--proto '=https' --tlsv1.2",
                "https://panel.example.com",
                token
            )
        );
        let commands = &created["server"]["commands"];
        assert_eq!(commands["upgrade"], local_agent_command("upgrade"));
        assert_eq!(commands["uninstall"], local_agent_command("uninstall"));
        assert!(
            !commands["upgrade"]
                .as_str()
                .unwrap()
                .contains("panel.example.com"),
            "升级/卸载命令按本机配置定位主控，不再写死面板地址：{commands}"
        );
        assert!(
            !created.to_string().contains("127.0.0.1"),
            "不能残留请求头推导的本地地址：{created}"
        );
    }

    /// 公网 HTTP 面板：不输出必然失败的安装 curl（安装脚本本身也只允许 HTTPS），
    /// 改为给出可操作的中英双语提示；升级 / 卸载读本机配置，不依赖这个 base。
    #[tokio::test]
    async fn plaintext_public_base_replaces_install_command_with_https_notice() {
        let (app, _state, cookie) = setup().await;
        let (status, created) = send_at(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
            "panel.example.com",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");

        let install = created["install_command"].as_str().unwrap();
        assert!(
            !install.contains("curl") && !install.contains("/api/agent/install.sh"),
            "明文公网不能输出会失败的安装命令：{install}"
        );
        assert!(
            install.contains("HTTPS")
                && install.contains("agent_base_url")
                && install.contains("X-Forwarded-Proto"),
            "提示必须说明 HTTPS 与 agent_base_url：{install}"
        );
        assert!(
            install.contains("无法生成安装命令") && install.contains("Install command unavailable"),
            "提示必须中英双语：{install}"
        );
        assert_eq!(created["server"]["commands"]["install"], install);
        assert!(
            created["server"]["commands"]["upgrade"] == local_agent_command("upgrade")
                && created["server"]["commands"]["uninstall"] == local_agent_command("uninstall"),
            "升级 / 卸载读取 Agent 本机配置，不应因公网明文 base 被隐藏：{created}"
        );
        assert_eq!(
            created["server"]["commands"]["stop"],
            "systemctl stop pierwave-agent"
        );

        // 列表接口：install 仍为 null，升级 / 卸载继续可用（读本机配置）。
        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/v1/servers")
            .header("cookie", &cookie)
            .header("host", "panel.example.com")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let listed: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(listed["items"][0]["commands"]["install"].is_null());
        assert_eq!(
            listed["items"][0]["commands"]["upgrade"],
            local_agent_command("upgrade")
        );
        assert_eq!(
            listed["items"][0]["commands"]["uninstall"],
            local_agent_command("uninstall")
        );

        // 重置 token 走同一条路径，也不能吐出明文 HTTP 的 curl 命令。
        let id = created["server"]["id"].as_str().unwrap();
        let (status, rotated) = send_at(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
            "panel.example.com",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{rotated}");
        let rotated_command = rotated["install_command"].as_str().unwrap();
        assert!(
            !rotated_command.contains("curl"),
            "重置 token 的响应不能输出失效命令：{rotated_command}"
        );
        assert!(rotated_command.contains("agent_base_url"));
    }

    /// HTTPS 反代与回环 HTTP 开发环境仍生成可执行的安装命令；配置了 HTTPS 的
    /// agent_base_url 时，即使请求 Host 是公网明文也用配置值覆盖。
    #[tokio::test]
    async fn https_and_loopback_http_keep_install_commands() {
        let (app, _state, cookie) = setup().await;

        // 反代透传 X-Forwarded-Proto: https。
        let (status, created) = send_at(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
            "panel.example.com",
            Some("https"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let token = created["token"].as_str().unwrap();
        let install = created["install_command"].as_str().unwrap();
        assert_eq!(
            install,
            expected_install_command(
                "--proto '=https' --tlsv1.2",
                "https://panel.example.com",
                token
            )
        );
        assert_eq!(
            created["server"]["commands"]["upgrade"],
            local_agent_command("upgrade")
        );
        assert!(created["install_warning"].is_null(), "{created}");
        assert!(created["server"]["commands"]["install_warning"].is_null());

        // 回环 HTTP：本地开发允许明文，但必须限制在 http 协议。
        let (status, created) = send_at(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"local","address":"127.0.0.1"}),
            "127.0.0.1:8787",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let token = created["token"].as_str().unwrap();
        let install = created["install_command"].as_str().unwrap();
        assert_eq!(
            install,
            expected_install_command("--proto '=http'", "http://127.0.0.1:8787", token)
        );
        assert_eq!(
            created["server"]["commands"]["uninstall"],
            local_agent_command("uninstall")
        );
        let warning = created["install_warning"].as_str().unwrap();
        assert!(
            warning.contains("仅本机可达")
                && warning.contains("loopback")
                && warning.contains("only"),
            "回环安装命令必须提示仅本机可达：{warning}"
        );
        assert_eq!(created["server"]["commands"]["install_warning"], warning);

        // 重置令牌：非 HTTPS 下 token 仍然可查看；回环提示同样返回。
        let id = created["server"]["id"].as_str().unwrap();
        let (status, rotated) = send_at(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
            "127.0.0.1:8787",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{rotated}");
        assert!(rotated["token"].as_str().is_some_and(|t| !t.is_empty()));
        assert!(rotated["install_command"]
            .as_str()
            .unwrap()
            .contains(rotated["token"].as_str().unwrap()));
        assert_eq!(rotated["install_warning"], warning);

        // 管理员配置 HTTPS 的 agent_base_url 后，公网明文 Host 也被覆盖。
        let (status, saved) = send(
            &app,
            &cookie,
            Method::PATCH,
            "/api/v1/settings",
            serde_json::json!({"agent_base_url": "https://panel.example.com"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let (status, created) = send_at(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"configured","address":"1.2.3.4"}),
            "panel.example.com",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let token = created["token"].as_str().unwrap();
        assert_eq!(
            created["install_command"],
            expected_install_command(
                "--proto '=https' --tlsv1.2",
                "https://panel.example.com",
                token
            )
        );
    }

    /// 重置后旧 token 立即失效；新 token 能重新取安装脚本；审计里不能出现明文 token。
    #[tokio::test]
    async fn token_rotation_invalidates_old_token_and_audits() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();
        let old_token = created["token"].as_str().unwrap().to_string();

        let (status, body) =
            get_text(&app, &format!("/api/agent/install.sh?token={old_token}")).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (status, rotated) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{rotated}");
        let new_token = rotated["token"].as_str().unwrap().to_string();
        assert_ne!(new_token, old_token);
        let install = rotated["install_command"].as_str().unwrap();
        assert!(install.contains(&new_token), "{install}");
        assert!(
            install.contains(&expected_install_command(
                "--proto '=http'",
                "http://127.0.0.1:8787",
                &new_token
            )),
            "{install}"
        );

        // 旧 token 立刻不能下载安装脚本。
        let (status, body) =
            get_text(&app, &format!("/api/agent/install.sh?token={old_token}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        // 新 token 可用。
        let (status, body) =
            get_text(&app, &format!("/api/agent/install.sh?token={new_token}")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains(&new_token));

        // 仓储层也只认新哈希。
        assert!(repo::servers::find_by_token(&state.db.pool, &old_token)
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            repo::servers::find_by_token(&state.db.pool, &new_token)
                .await
                .unwrap()
                .unwrap()
                .id,
            id
        );

        // 审计：动作正确，detail 里绝不能出现明文 token。
        let filter = repo::audit::Filter {
            action_prefixes: vec!["server.token_rotated".into()],
            ..Default::default()
        };
        let page = repo::audit::page(&state.db.pool, &filter, None, 10)
            .await
            .unwrap();
        assert_eq!(page.items.len(), 1, "{:?}", page.items);
        assert_eq!(page.items[0].target.as_deref(), Some(id.as_str()));
        let detail = page.items[0].detail.clone().unwrap_or(Value::Null);
        assert!(
            !detail.to_string().contains(&new_token),
            "审计不能落明文 token：{detail}"
        );
        assert!(
            !detail.to_string().contains(&old_token),
            "审计不能落明文 token：{detail}"
        );

        // 再重置一次：上一个新 token 也必须立即失效。
        let (status, _) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = get_text(&app, &format!("/api/agent/install.sh?token={new_token}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn token_rotation_requires_admin_and_known_server() {
        let (app, state, cookie) = setup().await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers/00000000-0000-0000-0000-000000000000/token",
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
        assert_eq!(body["code"], "server.not_found");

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
        let (bob_token, _) = repo::sessions::create(&state.db.pool, &bob.id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={bob_token}", crate::auth::SESSION_COOKIE);

        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap();
        let (status, body) = send(
            &app,
            &bob_cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    }

    // ---- 服务器分组 ----

    #[tokio::test]
    async fn group_name_is_trimmed_validated_and_editable() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","group_name":"  香港  "}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(created["server"]["group_name"], "香港");
        let id = created["server"]["id"].as_str().unwrap().to_string();

        // 只改名不能把分组清空。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"hk-2"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["group_name"], "香港");

        // 空串 / 纯空白 = 清空。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"group_name":"   "}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert!(patched["server"]["group_name"].is_null(), "{patched}");

        // Web 编辑弹窗用显式 null 表示清空：必须与「没传」区分开。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"group_name":"日本"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["group_name"], "日本");
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"group_name": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert!(patched["server"]["group_name"].is_null(), "{patched}");

        // 32 个字符是上限，33 个拒绝。
        let max = "组".repeat(32);
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"group_name": max}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["group_name"], max);

        let too_long = "组".repeat(33);
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"group_name": too_long}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.group_name_too_long");
        assert_eq!(body["params"]["max"], 32);

        // 换行 / NUL 等控制字符属于非法字符。
        for invalid in ["a\nb", "a\u{0000}b", "a\tb"] {
            let (status, body) = send(
                &app,
                &cookie,
                Method::PATCH,
                &format!("/api/v1/servers/{id}"),
                serde_json::json!({"group_name": invalid}),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(body["code"], "server.group_name_invalid", "{body}");
        }

        // 创建路径同样校验；缺省 = null。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"jp-1","address":"5.6.7.8","group_name":"a\nb"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.group_name_invalid");

        let (status, plain) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"jp-2","address":"5.6.7.9"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{plain}");
        assert!(plain["server"]["group_name"].is_null(), "{plain}");
    }

    #[tokio::test]
    async fn group_name_is_returned_in_list() {
        let (app, _state, cookie) = setup().await;
        send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","group_name":"香港"}),
        )
        .await;

        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"][0]["group_name"], "香港");
    }

    // ---- 服务器费用与到期（迁移 0061） ----

    /// `price_cents: ""` 这类类型错误过去是 axum 的 422 纯文本，前端没有可翻译 code；
    /// 现在统一映射成标准错误信封（状态仍是 422，语义不变）。
    #[tokio::test]
    async fn empty_string_price_gets_a_coded_json_error() {
        let (app, _state, cookie) = setup().await;
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","price_cents":""}),
        )
        .await;

        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        assert_eq!(body["code"], "request.invalid_json", "{body}");
        let message = body["error"].as_str().unwrap_or_default();
        assert!(
            message.contains("请求体") && message.contains("Request body"),
            "错误文案必须中英双语：{message}"
        );
        assert!(
            body["params"]["detail"]
                .as_str()
                .unwrap_or_default()
                .contains("price_cents"),
            "params.detail 应保留具体字段信息：{body}"
        );
    }

    /// PATCH 只写本次携带的费用列：并发/先后部分更新互不覆盖，
    /// 未被本次修改的存量脏列也不会被「顺带同步」清成 NULL。
    #[tokio::test]
    async fn billing_patch_only_writes_its_own_columns() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();

        // A 改价格 + 币种，B 改到期：两次 PATCH 各自携带自己的字段。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 1200, "currency": "CNY"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"paid_until": "2027-01-01"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(
            patched["server"]["price_cents"], 1200,
            "B 的 PATCH 不能把 A 写好的价格抹掉：{patched}"
        );
        assert_eq!(patched["server"]["currency"], "CNY", "{patched}");
        assert_eq!(patched["server"]["paid_until"], "2027-01-01", "{patched}");

        // 手工改库留下的脏值（这里经仓储层写入，仓储不校验）：本次只改价格 /
        // 币种，没传的 billing_cycle 必须保持原样，不能被清成 NULL。
        repo::servers::set_billing(
            &state.db.pool,
            &id,
            Patch::Missing,
            Patch::Missing,
            Patch::Missing,
            Patch::Missing,
            Patch::Missing,
            Patch::Value(Some("weekly")),
        )
        .await
        .unwrap();
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 1300, "currency": "CNY"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            stored.billing_cycle.as_deref(),
            Some("weekly"),
            "没传的列不能被本次 PATCH 重写成 NULL"
        );
        assert_eq!(stored.price_cents, Some(1300));
        assert_eq!(stored.paid_until.as_deref(), Some("2027-01-01"));
    }

    /// B16：价格与币种必须成对落库。并发交错时不能出现只有价格或只有币种的
    /// 半对行；顺序更新只给一半时也必须被成对校验拒绝。
    #[tokio::test]
    async fn billing_pair_is_written_atomically_under_interleaving() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();

        // 顺序：只发价格、库里没有币种 → 成对校验拒绝，且不留下半对行。
        let (status, response) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 200}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
        assert_eq!(response["code"], "server.billing_pair_incomplete");
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            (stored.price_cents, stored.currency.as_deref()),
            (None, None),
            "拒绝后不能留下半对行"
        );

        // 并发：B 读到 (100, CNY)，A 随后清空两列；B 只携带 price_cents。
        // 落库必须把 B 合并后的整对 (200, CNY) 一起写，而不是只写价格。
        let (status, response) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 100, "currency": "CNY"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{response}");

        let mut stale = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            (stale.price_cents, stale.currency.as_deref()),
            (Some(100), Some("CNY"))
        );
        // A：清空两列。
        repo::servers::set_billing(
            &state.db.pool,
            &id,
            Patch::Missing,
            Patch::Value(None),
            Patch::Value(None),
            Patch::Missing,
            Patch::Missing,
            Patch::Missing,
        )
        .await
        .unwrap();
        // B：用 A 之前的快照提交「只改价格」的结果（模拟交错）。走与路由相同
        // 的成对补丁入口：即使只携带 price_cents，也要把 currency 一起写。
        let (price_patch, currency_patch) =
            billing_pair_patches(true, false, Some(200), Some("CNY"));
        save_billing(
            &state,
            &mut stale,
            Patch::Missing,
            price_patch,
            currency_patch,
            Patch::Missing,
            Patch::Missing,
            Patch::Missing,
        )
        .await
        .unwrap();

        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            (stored.price_cents, stored.currency.as_deref()),
            (Some(200), Some("CNY")),
            "价格与币种必须成对落库，不能留下 (200, NULL)"
        );

        // 任意交错后读路径都能把半对行整组降级（手工改库兜底）。
        sqlx::query("UPDATE servers SET price_cents = 300, currency = NULL WHERE id = ?")
            .bind(&id)
            .execute(&state.db.pool)
            .await
            .unwrap();
        let dirty = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        let billing = pierwave_domain::billing::BillingMeta::from_server(&dirty);
        assert_eq!((billing.price_cents, billing.currency), (None, None));
    }

    /// 创建 / PATCH / 列表都接受并返回四个字段；部分填写合法，空串与 null 清空。
    #[tokio::test]
    async fn billing_fields_are_accepted_returned_and_cleared() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"hk-1",
                "address":"1.2.3.4",
                "paid_until":"2026-12-31",
                "price_cents":4999,
                "currency":"CNY",
                "billing_cycle":"monthly",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(created["server"]["paid_until"], "2026-12-31");
        assert_eq!(created["server"]["price_cents"], 4999);
        assert_eq!(created["server"]["currency"], "CNY");
        assert_eq!(created["server"]["billing_cycle"], "monthly");
        let id = created["server"]["id"].as_str().unwrap().to_string();

        // 管理员列表同样带这四个字段（不只是创建响应）。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"][0]["paid_until"], "2026-12-31");
        assert_eq!(listed["items"][0]["price_cents"], 4999);
        assert_eq!(listed["items"][0]["currency"], "CNY");
        assert_eq!(listed["items"][0]["billing_cycle"], "monthly");

        // 部分填写：只填到期、不填价格是允许的（价格与币种必须成对，见下条）。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({
                "paid_until":"2027-01-31",
                "price_cents": null,
                "currency": null,
                "billing_cycle": null,
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["paid_until"], "2027-01-31");
        assert!(patched["server"]["price_cents"].is_null(), "{patched}");
        assert!(patched["server"]["currency"].is_null(), "{patched}");
        assert!(patched["server"]["billing_cycle"].is_null(), "{patched}");

        // 只填价格：0 分是有效价格，不能当成「未填写」。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 0, "currency":"USD", "billing_cycle":"once"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["price_cents"], 0);
        assert_eq!(patched["server"]["currency"], "USD");
        assert_eq!(patched["server"]["billing_cycle"], "once");
        assert_eq!(
            patched["server"]["paid_until"], "2027-01-31",
            "没传的到期日不能丢"
        );

        // 空串 / null 都表示清空。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({
                "paid_until":"",
                "price_cents": null,
                "currency":"  ",
                "billing_cycle": null,
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        for key in ["paid_until", "price_cents", "currency", "billing_cycle"] {
            assert!(patched["server"][key].is_null(), "{key}: {patched}");
        }
    }

    /// 四个字段的非法值都是 400，错误码带 field 与允许范围；非法创建不落行。
    #[tokio::test]
    async fn billing_invalid_values_are_rejected() {
        let (app, _state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"hk-1",
                "address":"1.2.3.4",
                "paid_until":"2026-12-31",
                "price_cents":4999,
                "currency":"CNY",
                "billing_cycle":"monthly",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let id = created["server"]["id"].as_str().unwrap().to_string();

        let cases = vec![
            (
                serde_json::json!({"price_cents": -1}),
                "server.price_cents_invalid",
            ),
            (
                serde_json::json!({"price_cents": 1_000_000_000}),
                "server.price_cents_invalid",
            ),
            (
                serde_json::json!({"currency": "cny"}),
                "server.currency_invalid",
            ),
            (
                serde_json::json!({"currency": "CN"}),
                "server.currency_invalid",
            ),
            (
                serde_json::json!({"currency": "CNYY"}),
                "server.currency_invalid",
            ),
            (
                serde_json::json!({"billing_cycle": "weekly"}),
                "server.billing_cycle_invalid",
            ),
            (
                serde_json::json!({"paid_until": "2026-02-30"}),
                "server.paid_until_invalid",
            ),
            (
                serde_json::json!({"paid_until": "2026-1-01"}),
                "server.paid_until_invalid",
            ),
        ];
        for (billing, code) in cases {
            let mut body = serde_json::json!({"name":"bad","address":"9.9.9.9"});
            body.as_object_mut()
                .unwrap()
                .extend(billing.as_object().unwrap().clone());
            let (status, response) =
                send(&app, &cookie, Method::POST, "/api/v1/servers", body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
            assert_eq!(response["code"], code, "{response}");
        }

        // 参数里要有字段名与允许范围，前端词典才能插值。
        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"bad","address":"9.9.9.9","price_cents": -1}),
        )
        .await;
        assert_eq!(response["params"]["field"], "price_cents");
        assert_eq!(response["params"]["min"], 0);
        assert_eq!(response["params"]["max"], 999_999_999);

        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"bad","address":"9.9.9.9","currency":"cny"}),
        )
        .await;
        assert_eq!(response["params"]["field"], "currency");
        assert_eq!(response["params"]["length"], 3);

        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"bad","address":"9.9.9.9","billing_cycle":"weekly"}),
        )
        .await;
        assert_eq!(response["params"]["field"], "billing_cycle");
        assert_eq!(
            response["params"]["allowed"],
            serde_json::json!(["monthly", "yearly", "once"])
        );

        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"bad","address":"9.9.9.9","paid_until":"2026-02-30"}),
        )
        .await;
        assert_eq!(response["params"]["field"], "paid_until");
        assert_eq!(response["params"]["format"], "YYYY-MM-DD");

        // 非法创建不能留下服务器；非法 PATCH 也不能改动旧值。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);

        for (billing, code) in [
            (
                serde_json::json!({"price_cents": -1}),
                "server.price_cents_invalid",
            ),
            (
                serde_json::json!({"currency": "cny"}),
                "server.currency_invalid",
            ),
            (
                serde_json::json!({"billing_cycle": "weekly"}),
                "server.billing_cycle_invalid",
            ),
            (
                serde_json::json!({"paid_until": "2026-02-30"}),
                "server.paid_until_invalid",
            ),
        ] {
            let (status, response) = send(
                &app,
                &cookie,
                Method::PATCH,
                &format!("/api/v1/servers/{id}"),
                billing,
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
            assert_eq!(response["code"], code, "{response}");
        }
        let (_, server) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"hk-2"}),
        )
        .await;
        assert_eq!(server["server"]["price_cents"], 4999);
        assert_eq!(server["server"]["paid_until"], "2026-12-31");
        assert_eq!(server["server"]["currency"], "CNY");
        assert_eq!(server["server"]["billing_cycle"], "monthly");
    }

    /// 价格与币种必须成对：只填一半 400 `server.billing_pair_incomplete`，
    /// `params.missing` 指明缺哪个；清空也必须一次清两个。
    #[tokio::test]
    async fn price_and_currency_must_be_provided_together() {
        let (app, _state, cookie) = setup().await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","price_cents":1200}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.billing_pair_incomplete", "{body}");
        assert_eq!(body["params"]["missing"], "currency", "{body}");

        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4","currency":"CNY"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["params"]["missing"], "price_cents", "{body}");

        // 成对填写合法。
        let (status, body) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"hk-1",
                "address":"1.2.3.4",
                "price_cents":1200,
                "currency":"CNY",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let id = body["server"]["id"].as_str().unwrap().to_string();

        // 只清一半会让币种/价格落单，同样拒绝。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"currency": null}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.billing_pair_incomplete", "{body}");
        assert_eq!(body["params"]["missing"], "currency", "{body}");

        // 一次清两个是合法的。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": null, "currency": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["server"]["price_cents"].is_null(), "{body}");
        assert!(body["server"]["currency"].is_null(), "{body}");
    }

    /// 到期日年份边界：只接受 1970-01-01..=2100-12-31，越界 400。
    #[tokio::test]
    async fn paid_until_year_range_is_enforced() {
        let (app, _state, cookie) = setup().await;

        for date in ["0000-01-01", "9999-12-31"] {
            let (status, body) = send(
                &app,
                &cookie,
                Method::POST,
                "/api/v1/servers",
                serde_json::json!({"name":"hk-1","address":"1.2.3.4","paid_until": date}),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{date}: {body}");
            assert_eq!(body["code"], "server.paid_until_invalid", "{date}: {body}");
            assert_eq!(body["params"]["min"], "1970-01-01", "{body}");
            assert_eq!(body["params"]["max"], "2100-12-31", "{body}");
        }

        for date in ["1970-01-01", "2100-12-31"] {
            let (status, body) = send(
                &app,
                &cookie,
                Method::POST,
                "/api/v1/servers",
                serde_json::json!({"name":"hk-1","address":"1.2.3.4","paid_until": date}),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{date}: {body}");
            assert_eq!(body["server"]["paid_until"], date, "{body}");
        }
    }

    /// 价格变化必须留痕：`server.update` 的 changes 里有这四个字段的 from / to。
    #[tokio::test]
    async fn billing_changes_are_audited() {
        let (app, state, cookie) = setup().await;

        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({
                "paid_until":"2026-12-31",
                "price_cents":4999,
                "currency":"CNY",
                "billing_cycle":"monthly",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");

        let filter = repo::audit::Filter {
            action_prefixes: vec!["server.update".into()],
            ..Default::default()
        };
        let page = repo::audit::page(&state.db.pool, &filter, None, 10)
            .await
            .unwrap();
        let item = page
            .items
            .iter()
            .find(|item| item.target.as_deref() == Some(id.as_str()))
            .expect("应有一条 server.update 审计");
        let changes = &item.detail.as_ref().expect("审计 detail 应存在")["changes"];

        assert_eq!(changes["paid_until"]["from"], Value::Null);
        assert_eq!(changes["paid_until"]["to"], "2026-12-31");
        assert_eq!(changes["price_cents"]["from"], Value::Null);
        assert_eq!(changes["price_cents"]["to"], 4999);
        assert_eq!(changes["currency"]["from"], Value::Null);
        assert_eq!(changes["currency"]["to"], "CNY");
        assert_eq!(changes["billing_cycle"]["from"], Value::Null);
        assert_eq!(changes["billing_cycle"]["to"], "monthly");

        // 再改一次价格：from 是上一版价格，价格变化必须留痕。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"price_cents": 5999}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");

        let page = repo::audit::page(&state.db.pool, &filter, None, 10)
            .await
            .unwrap();
        // 同一秒内两条审计的排序不稳定，按内容找「5999 这次」。
        let changes = page
            .items
            .iter()
            .filter(|item| item.target.as_deref() == Some(id.as_str()))
            .filter_map(|item| item.detail.as_ref())
            .map(|detail| &detail["changes"])
            .find(|changes| changes["price_cents"]["to"] == 5999)
            .expect("应有一条记录价格 4999 → 5999 的审计");
        assert_eq!(changes["price_cents"]["from"], 4999);
        assert_eq!(changes["price_cents"]["to"], 5999);
        assert!(
            changes.get("paid_until").is_none(),
            "没变的字段不应出现在 changes 里：{changes}"
        );
    }

    /// 计费周期「数量 + 单位」的创建 / 列表 / 部分 PATCH / 清空往返。
    ///
    /// 旧列 `billing_cycle` 只在 count=1 的 month/year 或 once 时有派生值；
    /// 「3 个月」「2 年」这类新周期旧客户端应看到 null，而不是被强行归成 monthly。
    #[tokio::test]
    async fn billing_cycle_quantity_and_unit_round_trip() {
        let (app, _state, cookie) = setup().await;

        for (name, count, unit, legacy) in [
            ("three-months", 3, "month", Value::Null),
            ("two-years", 2, "year", Value::Null),
            ("hundred-years", 1200, "month", Value::Null),
            ("one-off", 1, "once", serde_json::json!("once")),
        ] {
            let (status, created) = send(
                &app,
                &cookie,
                Method::POST,
                "/api/v1/servers",
                serde_json::json!({
                    "name": name,
                    "address": "1.2.3.4",
                    "billing_cycle_count": count,
                    "billing_cycle_unit": unit,
                }),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{name}: {created}");
            assert_eq!(created["server"]["billing_cycle_count"], count, "{created}");
            assert_eq!(created["server"]["billing_cycle_unit"], unit, "{created}");
            assert_eq!(
                created["server"]["billing_cycle"], legacy,
                "{name}: {created}"
            );
        }

        // 列表同样返回三列。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        let row = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["name"] == "three-months")
            .expect("列表应包含 three-months");
        assert_eq!(row["billing_cycle_count"], 3, "{listed}");
        assert_eq!(row["billing_cycle_unit"], "month", "{listed}");
        assert!(row["billing_cycle"].is_null(), "{listed}");

        let id = row["id"].as_str().unwrap().to_string();

        // 只改单位：数量沿用当前行的 3，不能被误判成「缺一半」或被清空。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle_unit": "year"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["billing_cycle_count"], 3, "{patched}");
        assert_eq!(patched["server"]["billing_cycle_unit"], "year", "{patched}");
        assert!(patched["server"]["billing_cycle"].is_null(), "{patched}");

        // 显式 null 清空这一对：两列一起变 null，旧列也一起清空。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle_count": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        for key in ["billing_cycle_count", "billing_cycle_unit", "billing_cycle"] {
            assert!(patched["server"][key].is_null(), "{key}: {patched}");
        }

        // 空行只传数量：缺单位，400 且指明缺哪一列。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle_count": 3}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(
            body["code"], "server.billing_cycle_pair_incomplete",
            "{body}"
        );
        assert_eq!(body["params"]["missing"], "billing_cycle_unit", "{body}");
    }

    /// 旧客户端：只读 `billing_cycle` 仍拿到 monthly / yearly / once；
    /// 旧客户端只写 `billing_cycle` 时按 1 个对应单位落库。
    #[tokio::test]
    async fn legacy_billing_cycle_keeps_working_for_old_clients() {
        let (app, state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({"name":"legacy","address":"1.2.3.4","billing_cycle":"monthly"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(created["server"]["billing_cycle"], "monthly", "{created}");
        assert_eq!(created["server"]["billing_cycle_count"], 1, "{created}");
        assert_eq!(
            created["server"]["billing_cycle_unit"], "month",
            "{created}"
        );
        let id = created["server"]["id"].as_str().unwrap().to_string();

        // 旧客户端 PATCH：只改 billing_cycle，仍然生效。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle": "yearly"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["billing_cycle"], "yearly", "{patched}");
        assert_eq!(patched["server"]["billing_cycle_count"], 1, "{patched}");
        assert_eq!(patched["server"]["billing_cycle_unit"], "year", "{patched}");

        // 旧客户端列表读取仍然可用（旧列是派生值，不是空）。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"][0]["billing_cycle"], "yearly", "{listed}");

        // 旧客户端 null 清空：三列一起清空。
        let (status, cleared) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{cleared}");
        for key in ["billing_cycle_count", "billing_cycle_unit", "billing_cycle"] {
            assert!(cleared["server"][key].is_null(), "{key}: {cleared}");
        }

        // 库里旧列也必须是 NULL（只读派生列不能留旧值）。
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(stored.billing_cycle_count, None);
        assert_eq!(stored.billing_cycle_unit, None);
        assert_eq!(stored.billing_cycle, None);
    }

    /// 校验矩阵：缺一半、0、1201、非法单位、once + count > 1。
    #[tokio::test]
    async fn billing_cycle_validation_matrix() {
        let (app, _state, cookie) = setup().await;

        let cases = vec![
            (
                serde_json::json!({"billing_cycle_count": 3}),
                "server.billing_cycle_pair_incomplete",
                "billing_cycle_unit",
            ),
            (
                serde_json::json!({"billing_cycle_unit": "month"}),
                "server.billing_cycle_pair_incomplete",
                "billing_cycle_count",
            ),
            (
                serde_json::json!({"billing_cycle_count": 0, "billing_cycle_unit": "month"}),
                "server.billing_cycle_count_invalid",
                "billing_cycle_count",
            ),
            (
                serde_json::json!({"billing_cycle_count": 1201, "billing_cycle_unit": "month"}),
                "server.billing_cycle_count_invalid",
                "billing_cycle_count",
            ),
            (
                serde_json::json!({"billing_cycle_count": 3, "billing_cycle_unit": "week"}),
                "server.billing_cycle_unit_invalid",
                "billing_cycle_unit",
            ),
            (
                serde_json::json!({"billing_cycle_count": 2, "billing_cycle_unit": "once"}),
                "server.billing_cycle_once_count_invalid",
                "billing_cycle_count",
            ),
        ];

        for (billing, code, field) in cases {
            let mut body = serde_json::json!({"name":"bad","address":"9.9.9.9"});
            body.as_object_mut()
                .unwrap()
                .extend(billing.as_object().unwrap().clone());
            let (status, response) =
                send(&app, &cookie, Method::POST, "/api/v1/servers", body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{code}: {response}");
            assert_eq!(response["code"], code, "{response}");
            assert_eq!(response["params"]["field"], field, "{response}");
        }

        // params 带允许范围 / 白名单，前端词典可以插值。
        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"bad","address":"9.9.9.9",
                "billing_cycle_count": 0, "billing_cycle_unit": "month",
            }),
        )
        .await;
        assert_eq!(response["params"]["min"], 1, "{response}");
        assert_eq!(response["params"]["max"], 1200, "{response}");

        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"bad","address":"9.9.9.9",
                "billing_cycle_count": 1, "billing_cycle_unit": "week",
            }),
        )
        .await;
        assert_eq!(
            response["params"]["allowed"],
            serde_json::json!(["month", "year", "once"]),
            "{response}"
        );

        let (_, response) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"bad","address":"9.9.9.9",
                "billing_cycle_count": 2, "billing_cycle_unit": "once",
            }),
        )
        .await;
        assert_eq!(
            response["params"]["allowed"],
            serde_json::json!([1]),
            "{response}"
        );

        // 非法创建不能留下服务器；非法 PATCH 不能改动旧值。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"].as_array().unwrap().len(), 0, "{listed}");

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            serde_json::json!({
                "name":"keep","address":"1.2.3.4",
                "billing_cycle_count": 3, "billing_cycle_unit": "month",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let id = created["server"]["id"].as_str().unwrap().to_string();
        let (status, response) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"billing_cycle_count": 0, "billing_cycle_unit": "month"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
        assert_eq!(response["code"], "server.billing_cycle_count_invalid");
        let (_, after) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            serde_json::json!({"name":"keep-2"}),
        )
        .await;
        assert_eq!(after["server"]["billing_cycle_count"], 3, "{after}");
        assert_eq!(after["server"]["billing_cycle_unit"], "month", "{after}");
    }

    /// 迁移 0067：三种旧值各一行 → 回填成 1 个对应单位；旧列为空的行保持为空。
    #[tokio::test]
    async fn migration_0067_backfills_count_and_unit_from_legacy_cycle() {
        use pierwave_domain::{Db, MIGRATOR};

        let db = Db::connect("sqlite::memory:").await.unwrap();
        // 停在 0066：模拟升级前的库（还没有两个新列）。
        for migration in MIGRATOR.iter().filter(|m| m.version <= 66) {
            sqlx::raw_sql(&migration.sql)
                .execute(&db.pool)
                .await
                .unwrap_or_else(|error| panic!("执行迁移 {} 失败：{error}", migration.version));
        }
        for (id, cycle) in [
            ("cycle-monthly", Some("monthly")),
            ("cycle-yearly", Some("yearly")),
            ("cycle-once", Some("once")),
            ("cycle-none", None),
        ] {
            sqlx::query(
                "INSERT INTO servers
                    (id, name, address, token_hash, created_at, billing_cycle)
                 VALUES (?, ?, ?, ?, 1, ?)",
            )
            .bind(id)
            .bind(id)
            .bind("203.0.113.9")
            .bind(format!("token-{id}"))
            .bind(cycle)
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let migration = MIGRATOR
            .iter()
            .find(|migration| migration.version == 67)
            .expect("必须存在 0067 计费周期数量 + 单位迁移");
        sqlx::raw_sql(&migration.sql)
            .execute(&db.pool)
            .await
            .unwrap();
        // `Server` 还包含 0078 的 CPU 使用率列与 0079 的连接数 / 进程数列：
        // 读回行之前必须先加列。
        for version in [78, 79] {
            let migration = MIGRATOR
                .iter()
                .find(|migration| migration.version == version)
                .unwrap_or_else(|| panic!("必须存在 {version:04} 迁移"));
            sqlx::raw_sql(&migration.sql)
                .execute(&db.pool)
                .await
                .unwrap();
        }

        for (id, count, unit) in [
            ("cycle-monthly", 1, "month"),
            ("cycle-yearly", 1, "year"),
            ("cycle-once", 1, "once"),
        ] {
            let server = repo::servers::find_by_id(&db.pool, id).await.unwrap();
            assert_eq!(server.billing_cycle_count, Some(count), "{id}");
            assert_eq!(server.billing_cycle_unit.as_deref(), Some(unit), "{id}");
        }
        let none = repo::servers::find_by_id(&db.pool, "cycle-none")
            .await
            .unwrap();
        assert_eq!(none.billing_cycle_count, None);
        assert_eq!(none.billing_cycle_unit, None);
    }

    /// 管理端列表复用 `servers.latency_ms`：有心跳值就是 number，没有就是 null。
    #[tokio::test]
    async fn server_list_exposes_heartbeat_latency() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;

        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                latency_ms: Some(17),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["latency_ms"], 17);

        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.5.0",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["items"][0]["latency_ms"].is_null(),
            "没有探测结果时必须序列化为 null：{body}"
        );
    }

    /// 管理端列表带出 Agent 上报的 CPU 使用率：有值是 number，未知是 null。
    #[tokio::test]
    async fn server_list_exposes_cpu_percent_and_keeps_unknown_null() {
        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;

        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.5.0",
            &repo::servers::HealthSnapshot {
                cpu_percent: Some(42.5),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"][0]["cpu_percent"], 42.5, "{body}");

        // 旧 Agent / macOS：默认快照没有 CPU，必须是 null 而不是 0。
        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.5.0",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["items"][0]["cpu_percent"].is_null(),
            "未知必须是 null，不能写成 0：{body}"
        );
    }

    /// Agent 上报「部分应用」后，列表 API 返回结构化详情（阶段 + 已生效路径 +
    /// 派生计数）；非 partial 的错误只按原文返回，不能被误判。
    #[tokio::test]
    async fn server_list_exposes_apply_status_and_partial_paths() {
        use pierwave_domain::apply::ApplyReport;

        let (app, state, cookie) = setup().await;
        let id = seed_server(&state, true, "0.5.0").await;
        let partial = concat!(
            "[agent.apply_files.partial] 受管文件部分生效（partial success），",
            "阶段: 提交 rename / commit；",
            "已生效 2/3: /etc/pierwave/xray/server.crt, /etc/pierwave/xray/server.key；",
            "其余文件未生效、临时文件已清理；失败原因: 替换文件失败: Is a directory"
        );
        repo::servers::save_apply_report(
            &state.db.pool,
            &id,
            &ApplyReport::from_result(6, false, Some(partial)),
        )
        .await
        .unwrap();

        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item = &body["items"][0];
        assert_eq!(item["apply_status"], "partial");
        assert_eq!(item["apply_version"], 6);
        let expected_shown = partial.replace("[agent.apply_files.partial] ", "");
        assert_eq!(
            item["apply_error"], expected_shown,
            "管理员 API 只去内部标记、保留真实原因"
        );
        assert!(
            !item["apply_error"].as_str().unwrap().contains("[agent."),
            "展示字段不能带内部标记：{item}"
        );
        let stored = repo::servers::find_by_id(&state.db.pool, &id)
            .await
            .unwrap();
        assert_eq!(
            stored.apply_error.as_deref(),
            Some(partial),
            "DB 必须保留原始 apply_error 供排障"
        );
        assert_eq!(item["apply_partial"]["stage"], "提交 rename / commit");
        assert_eq!(item["apply_partial"]["effective_count"], 2);
        assert_eq!(item["apply_partial"]["total"], 3);
        assert_eq!(
            item["apply_partial"]["effective"],
            serde_json::json!([
                "/etc/pierwave/xray/server.crt",
                "/etc/pierwave/xray/server.key"
            ])
        );

        // 非 partial 错误：状态 failed、详情为空，错误原文一字不改。
        let other = "dial master: connection refused";
        repo::servers::save_apply_report(
            &state.db.pool,
            &id,
            &ApplyReport::from_result(7, false, Some(other)),
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item = &body["items"][0];
        assert_eq!(item["apply_status"], "failed");
        assert_eq!(item["apply_error"], other);
        assert!(
            item["apply_partial"].is_null(),
            "非 partial 不能带详情：{body}"
        );
    }

    /// 端口策略与内网地址：创建/修改都校验，`port_allow` 对外是数组，
    /// PATCH 用三态区分「不改 / 清空 / 覆盖」。
    #[tokio::test]
    async fn port_policy_and_internal_address_round_trip_and_validate() {
        let (app, _state, cookie) = setup().await;
        let uri = "/api/v1/servers";

        for body in [
            json!({"name":"p1","address":"1.2.3.4","port_start":31000,"port_end":30000}),
            json!({"name":"p1","address":"1.2.3.4","port_start":30000}),
            json!({"name":"p1","address":"1.2.3.4","port_start":0,"port_end":100}),
            json!({"name":"p1","address":"1.2.3.4","port_start":30000,"port_end":70000}),
        ] {
            let (status, value) = send(&app, &cookie, Method::POST, uri, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
            assert_eq!(value["code"], "server.port_range_invalid", "{value}");
        }

        for allow in [json!([0]), json!([70000]), json!([443, -1])] {
            let (status, value) = send(
                &app,
                &cookie,
                Method::POST,
                uri,
                json!({"name":"p1","address":"1.2.3.4","port_allow": allow}),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
            assert_eq!(value["code"], "server.port_allow_invalid", "{value}");
        }

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            uri,
            json!({
                "name": "hk-1",
                "address": "1.2.3.4",
                "port_start": 30000,
                "port_end": 31000,
                "port_allow": [8443, 443, 8443],
                "internal_address": " 10.0.0.9 ",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let server = &created["server"];
        assert_eq!(server["port_start"], 30000);
        assert_eq!(server["port_end"], 31000);
        assert_eq!(
            server["port_allow"],
            json!([443, 8443]),
            "对外必须是升序去重的数组：{created}"
        );
        assert_eq!(server["internal_address"], "10.0.0.9");
        let id = server["id"].as_str().unwrap().to_string();

        // PATCH 只改内网地址：端口策略原样保留。
        let patch_uri = format!("/api/v1/servers/{id}");
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"internal_address": "10.0.0.10"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["port_start"], 30000);
        assert_eq!(patched["server"]["port_allow"], json!([443, 8443]));
        assert_eq!(patched["server"]["internal_address"], "10.0.0.10");

        // 显式 null 清空区间，额外端口继续保留。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"port_start": null, "port_end": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert!(patched["server"]["port_start"].is_null());
        assert!(patched["server"]["port_end"].is_null());
        assert_eq!(patched["server"]["port_allow"], json!([443, 8443]));

        // 非法组合（只给一边 / 倒置）必须 400，且不落库。
        for body in [
            json!({"port_start": 32000}),
            json!({"port_start": 32000, "port_end": 31000}),
        ] {
            let (status, value) =
                send(&app, &cookie, Method::PATCH, &patch_uri, body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
            assert_eq!(value["code"], "server.port_range_invalid", "{value}");
        }
        let (status, listed) = send(&app, &cookie, Method::GET, uri, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert!(listed["items"][0]["port_start"].is_null(), "{listed}");

        // 清空额外端口 + 内网地址。
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"port_allow": null, "internal_address": null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["port_allow"], json!([]));
        assert!(patched["server"]["internal_address"].is_null());
    }

    /// 网卡：未上报时允许保存并标 nic_unverified；上报后必须命中列表，
    /// 未知网卡 400 且不落库；服务器 JSON 能看到最近上报的列表。
    #[tokio::test]
    async fn nic_name_validation_and_unverified_flag() {
        let (app, state, cookie) = setup().await;

        let (status, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({"name":"hk-1","address":"1.2.3.4","nic_name":" eth0 "}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let id = created["server"]["id"].as_str().unwrap().to_string();
        assert_eq!(created["server"]["nic_name"], "eth0", "网卡名要 trim");
        assert_eq!(
            created["server"]["nic_unverified"], true,
            "新服务器没有心跳，必须提示网卡未验证"
        );
        assert_eq!(created["server"]["interfaces"], json!([]));

        // 上报过但当前没有网卡：interfaces 仍为空，但不再提示「尚未上报」。
        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json: "[]".into(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, reported_empty) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            json!({"name":"hk-1"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{reported_empty}");
        assert_eq!(reported_empty["server"]["interfaces"], json!([]));
        assert_eq!(
            reported_empty["server"]["nic_unverified"], false,
            "上报过空列表 = 没有可用网卡，不是尚未上报"
        );
        // 上报过但列表为空：任何网卡都不存在于列表里，必须拒绝。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{id}"),
            json!({"nic_name":"eth0"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.nic_name_not_found", "{body}");

        // 模拟心跳上报：eth0 有地址，eth1 没有地址。
        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json:
                    r#"[{"name":"eth0","addresses":["10.0.0.2"]},{"name":"eth1","addresses":[]}]"#
                        .into(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let patch_uri = format!("/api/v1/servers/{id}");
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"nic_name":"eth9"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "server.nic_name_not_found", "{body}");
        assert!(
            body["params"]["interfaces"]
                .as_str()
                .unwrap()
                .contains("eth0"),
            "{body}"
        );
        assert_eq!(
            repo::servers::find_by_id(&state.db.pool, &id)
                .await
                .unwrap()
                .nic_name
                .as_deref(),
            Some("eth0"),
            "400 时不能把未知网卡写进库"
        );

        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"nic_name":"eth1"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["nic_name"], "eth1");
        assert_eq!(
            patched["server"]["nic_unverified"], false,
            "已上报且命中时不再是 unverified"
        );
        assert_eq!(patched["server"]["interfaces"][0]["name"], "eth0");
        assert_eq!(
            patched["server"]["interfaces"][0]["addresses"][0],
            "10.0.0.2"
        );

        // 列表页同样带出 interfaces 与 nic_unverified。
        let (status, listed) =
            send(&app, &cookie, Method::GET, "/api/v1/servers", Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert_eq!(listed["items"][0]["interfaces"][1]["name"], "eth1");
        assert_eq!(listed["items"][0]["nic_unverified"], false);

        // null = 取消限制。
        let (status, cleared) = send(
            &app,
            &cookie,
            Method::PATCH,
            &patch_uri,
            json!({"nic_name":null}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{cleared}");
        assert!(cleared["server"]["nic_name"].is_null());
        assert_eq!(cleared["server"]["nic_unverified"], false);

        // 从未上报过的服务器：PATCH 保存 nic_name 也允许，只提示 unverified。
        let (status, fresh) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({"name":"hk-2","address":"5.6.7.8"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{fresh}");
        let fresh_id = fresh["server"]["id"].as_str().unwrap();
        assert_eq!(fresh["server"]["nic_unverified"], true);
        let (status, patched) = send(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{fresh_id}"),
            json!({"nic_name":"eth0"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["server"]["nic_name"], "eth0");
        assert_eq!(patched["server"]["nic_unverified"], true);
        assert_eq!(patched["server"]["interfaces"], json!([]));
    }

    /// 影响期望态渲染的字段变化才重新下发（bump config_version）；只改名称 /
    /// 分组 / 国家等 UI 字段不能误触发一次 apply。
    #[tokio::test]
    async fn desired_field_server_patch_republishes_but_ui_fields_do_not() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({
                "name": "hk-1",
                "address": "1.2.3.4",
                "internal_address": "10.0.0.1",
            }),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();
        let uri = format!("/api/v1/servers/{id}");
        let read_version = || {
            let pool = state.db.pool.clone();
            let id = id.clone();
            async move {
                repo::servers::find_by_id(&pool, &id)
                    .await
                    .unwrap()
                    .config_version
            }
        };

        let initial = read_version().await;

        // 纯展示 / 校验字段：保存成功但不改变期望态版本。
        for payload in [
            json!({ "name": "hk-renamed" }),
            json!({ "group_name": "ap-east" }),
            json!({ "country_code": "HK" }),
            json!({ "public_visible": false }),
        ] {
            let (status, body) = send(&app, &cookie, Method::PATCH, &uri, payload.clone()).await;
            assert_eq!(status, StatusCode::OK, "{payload} -> {body}");
            assert_eq!(
                read_version().await,
                initial,
                "无关字段 {payload} 不应触发 apply"
            );
            assert!(
                body.get("config_version").is_none(),
                "未触发 apply 的响应不应出现 config_version：{body}"
            );
        }

        // 内网地址：旧 -> 新，走既有 write_apply 队列并 bump 版本。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "internal_address": "10.0.0.2" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["server"]["internal_address"], "10.0.0.2", "{body}");
        assert_eq!(body["config_version"], initial + 1, "{body}");
        assert_eq!(read_version().await, initial + 1);

        // 同一个值再 PATCH 回来不算变化，不再 bump。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "internal_address": "10.0.0.2" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(read_version().await, initial + 1);
        assert!(body.get("config_version").is_none(), "{body}");

        // 公网地址与允许升级同样进入期望态（链目标 / Agent 升级计划）。
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "address": "1.2.3.5" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], initial + 2, "{body}");
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "allow_agent_upgrade": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], initial + 3, "{body}");

        // 网卡名：上报列表后改为有效网卡会改变监听地址，必须 bump。
        repo::servers::update_health(
            &state.db.pool,
            &id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json: r#"[{"name":"eth0","addresses":["10.0.0.2"]}]"#.into(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "nic_name": "eth0" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config_version"], initial + 4, "{body}");
        let (status, body) = send(
            &app,
            &cookie,
            Method::PATCH,
            &uri,
            json!({ "nic_name": "eth0" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(read_version().await, initial + 4);
    }

    // ---- 重置 token / 删除服务器：断开已建立的 Agent 连接 ----

    type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    /// 用真实 HTTP 服务跑整张路由表，才能同时验证 HTTP 动作与 WS 连接。
    struct LiveHttp {
        addr: SocketAddr,
        task: tokio::task::JoinHandle<()>,
    }

    impl LiveHttp {
        async fn start(app: Router) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self { addr, task }
        }
    }

    impl Drop for LiveHttp {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    /// 连上 `/api/agent/ws` 并发 Hello；返回时 Ack 已经收到。
    async fn ws_connect_and_hello(addr: SocketAddr, token: &str) -> WsClient {
        let url = format!("ws://{addr}/api/agent/ws");
        let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        let hello = serde_json::to_string(&pierwave_proto::AgentMessage::Hello(
            pierwave_proto::AgentHello {
                token: token.into(),
                hostname: "hk-1".into(),
                agent_version: "0.14.2".into(),
                xray_mode: "external".into(),
                capabilities: Vec::new(),
                instance_id: None,
                boot_id: None,
            },
        ))
        .unwrap();
        socket.send(ClientMessage::Text(hello)).await.unwrap();

        let message = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Text(text))) => {
                        return serde_json::from_str::<pierwave_proto::MasterMessage>(&text)
                            .unwrap()
                    }
                    Some(Ok(ClientMessage::Close(_))) | None => {
                        panic!("连接在 Ack 之前就关闭了")
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(error)) => panic!("socket error: {error}"),
                }
            }
        })
        .await
        .expect("3s 内必须收到 Ack");
        assert!(
            matches!(message, pierwave_proto::MasterMessage::Ack(_)),
            "expected ack, got {message:?}"
        );
        socket
    }

    async fn ws_expect_closed(socket: &mut WsClient, within: Duration) {
        let closed = tokio::time::timeout(within, async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Text(_)))
                    | Some(Ok(ClientMessage::Ping(_)))
                    | Some(Ok(ClientMessage::Pong(_))) => continue,
                    Some(Ok(ClientMessage::Close(_))) | None | Some(Err(_)) => return,
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "连接应在 {within:?} 内被服务端关闭");
    }

    async fn wait_server_status(state: &AppState, id: &str, expected: &str) {
        for _ in 0..200 {
            if let Ok(row) = repo::servers::find_by_id(&state.db.pool, id).await {
                if row.status == expected {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let row = repo::servers::find_by_id(&state.db.pool, id).await.unwrap();
        panic!("等待服务器状态变为 {expected} 超时，当前 {}", row.status);
    }

    /// 重置 token 后，旧 token 建立的连接必须被断开；连接退出时仍能标离线。
    #[tokio::test]
    async fn rotating_token_closes_live_connection() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();
        let old_token = created["token"].as_str().unwrap().to_string();

        let live = LiveHttp::start(app.clone()).await;
        let mut socket = ws_connect_and_hello(live.addr, &old_token).await;
        wait_server_status(&state, &id, "online").await;

        let (status, rotated) = send(
            &app,
            &cookie,
            Method::POST,
            &format!("/api/v1/servers/{id}/token"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{rotated}");
        assert_ne!(rotated["token"].as_str().unwrap(), old_token);

        ws_expect_closed(&mut socket, Duration::from_secs(3)).await;
        // disconnect 只发信号、保留登记，旧连接退出时 is_current 仍为 true，
        // 所以这里必须能看到 offline（漏标会一直显示 online）。
        wait_server_status(&state, &id, "offline").await;
    }

    /// 删除服务器后，仍活着的 Agent 连接必须被断开。
    #[tokio::test]
    async fn deleting_server_closes_live_connection() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();
        let token = created["token"].as_str().unwrap().to_string();

        let live = LiveHttp::start(app.clone()).await;
        let mut socket = ws_connect_and_hello(live.addr, &token).await;
        wait_server_status(&state, &id, "online").await;

        let (status, body) = send(
            &app,
            &cookie,
            Method::DELETE,
            &format!("/api/v1/servers/{id}"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        ws_expect_closed(&mut socket, Duration::from_secs(3)).await;
        assert!(
            repo::servers::find_by_id(&state.db.pool, &id)
                .await
                .is_err(),
            "服务器删除后不应还能查到"
        );
    }

    /// 迁移 0094：`/api/v1/servers` 自动带出 Agent 身份三字段；从未上报 / 旧库
    /// 历史行为 null，成功握手写入后原样透出。
    #[tokio::test]
    async fn list_exposes_agent_identity_fields() {
        let (app, state, cookie) = setup().await;
        let (_, created) = send(
            &app,
            &cookie,
            Method::POST,
            "/api/v1/servers",
            json!({"name":"hk-1","address":"1.2.3.4"}),
        )
        .await;
        let id = created["server"]["id"].as_str().unwrap().to_string();

        let (status, listed) = get(&app, Some(&cookie), "/api/v1/servers").await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        let item = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap();
        for key in ["agent_hostname", "agent_instance_id", "agent_boot_id"] {
            assert!(item.get(key).is_some(), "列表缺少 {key}: {listed}");
            assert!(item[key].is_null(), "{key} 未上报时应为 null: {listed}");
        }

        repo::servers::update_agent_identity(
            &state.db.pool,
            &id,
            "hk-node",
            Some("inst-1234567890abcdef"),
            Some("boot-1"),
        )
        .await
        .unwrap();

        let (status, listed) = get(&app, Some(&cookie), "/api/v1/servers").await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        let item = listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap();
        assert_eq!(item["agent_hostname"], "hk-node");
        assert_eq!(item["agent_instance_id"], "inst-1234567890abcdef");
        assert_eq!(item["agent_boot_id"], "boot-1");
    }

    /// 链模板的 groups_json 与已停用链的拓扑快照都只以 JSON 保存 server_id，
    /// 没有外键；删除服务器前必须把它们也当作引用保护。
    #[tokio::test]
    async fn deleting_a_server_referenced_by_a_chain_template_or_snapshot_is_rejected() {
        let (app, state, cookie) = setup().await;
        let (server, _) = repo::servers::create(&state.db.pool, "ref-hk", "1.2.3.4", "external")
            .await
            .unwrap();
        let delete_uri = format!("/api/v1/servers/{}", server.id);

        // 1) 链模板引用：拒绝删除并点名模板。
        let template = repo::chain_templates::create(
            &state.db.pool,
            repo::chain_templates::NewChainTemplate {
                name: "两跳模板".into(),
                engine: "native".into(),
                security: "tls".into(),
                transport: "none".into(),
                protocol: "tcp".into(),
                groups_json: json!([
                    {"seq": 0, "strategy": "round_robin", "server_ids": [&server.id]}
                ])
                .to_string(),
                enabled: true,
            },
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::DELETE, &delete_uri, Value::Null).await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "server.in_use_by_chain_template", "{body}");
        assert!(
            body["error"].as_str().unwrap().contains("链模板"),
            "必须说明被链模板引用：{body}"
        );
        assert!(
            repo::servers::find_by_id(&state.db.pool, &server.id)
                .await
                .is_ok(),
            "被模板引用时服务器不能被删除"
        );
        repo::chain_templates::delete(&state.db.pool, &template.id)
            .await
            .unwrap();

        // 2) 已停用链的拓扑快照引用：同样拒绝删除。
        let stored = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "停用快照链".into(),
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
                        listen_port: 22000,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        repo::chains::update(
            &state.db.pool,
            &stored.chain.id,
            repo::chains::UpdateChain {
                enabled: Some(false),
                groups: Some(Vec::new()),
                disabled_groups_json: Some(
                    json!({"groups": [{
                        "name": null,
                        "strategy": "round_robin",
                        "cert_id": null,
                        "public_port": null,
                        "use_internal_address": false,
                        "members": [{
                            "server_id": &server.id,
                            "priority": 0,
                            "weight": 1
                        }]
                    }]})
                    .to_string(),
                ),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let (status, body) = send(&app, &cookie, Method::DELETE, &delete_uri, Value::Null).await;
        assert_eq!(status, StatusCode::CONFLICT, "unexpected: {body}");
        assert_eq!(body["code"], "server.in_use_by_chain_snapshot", "{body}");
        assert!(
            body["error"].as_str().unwrap().contains("快照"),
            "必须说明被停用链快照引用：{body}"
        );

        // 删除链（含快照）后服务器即可正常删除。
        repo::chains::delete(&state.db.pool, &stored.chain.id)
            .await
            .unwrap();
        let (status, body) = send(&app, &cookie, Method::DELETE, &delete_uri, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// Round6 P1-3：并发「删除服务器」与「创建链模板」必须串行化——要么删除
    /// 被拒（服务器仍被模板引用），要么模板创建失败且不留悬空引用。
    #[tokio::test]
    async fn concurrent_server_delete_and_template_create_never_leave_dangling_reference() {
        let (app, state, cookie) = setup().await;
        for iteration in 0..12 {
            let (server, _) = repo::servers::create(
                &state.db.pool,
                &format!("race-template-srv-{iteration}"),
                "1.2.3.4",
                "external",
            )
            .await
            .unwrap();
            let template_name = format!("race-template-{iteration}");
            let delete_uri = format!("/api/v1/servers/{}", server.id);
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));

            let app_delete = app.clone();
            let cookie_delete = cookie.clone();
            let uri_delete = delete_uri.clone();
            let barrier_delete = barrier.clone();
            let delete_task = tokio::spawn(async move {
                barrier_delete.wait().await;
                send(
                    &app_delete,
                    &cookie_delete,
                    Method::DELETE,
                    &uri_delete,
                    Value::Null,
                )
                .await
            });

            let app_create = app.clone();
            let cookie_create = cookie.clone();
            let barrier_create = barrier.clone();
            let name_create = template_name.clone();
            let server_id = server.id.clone();
            let create_task = tokio::spawn(async move {
                barrier_create.wait().await;
                send(
                    &app_create,
                    &cookie_create,
                    Method::POST,
                    "/api/v1/chain-templates",
                    json!({
                        "name": name_create,
                        "engine": "realm",
                        "security": "tls",
                        "transport": "none",
                        "protocol": "tcp",
                        "groups": [{ "server_ids": [&server_id] }],
                    }),
                )
                .await
            });

            let (delete_status, delete_body) = delete_task.await.unwrap();
            let (create_status, create_body) = create_task.await.unwrap();
            let template_exists = repo::chain_templates::list(&state.db.pool)
                .await
                .unwrap()
                .iter()
                .any(|template| template.name == template_name);
            let server_exists = repo::servers::find_by_id(&state.db.pool, &server.id)
                .await
                .is_ok();
            match delete_status {
                StatusCode::OK => {
                    assert!(!server_exists, "删除成功时服务器必须不存在");
                    assert_ne!(
                        create_status,
                        StatusCode::OK,
                        "服务器已删除后模板创建不能成功：{create_body}"
                    );
                    assert!(!template_exists, "不能留下指向已删除服务器的模板");
                }
                StatusCode::CONFLICT => {
                    assert_eq!(
                        delete_body["code"], "server.in_use_by_chain_template",
                        "unexpected: {delete_body}"
                    );
                    assert_eq!(
                        create_status,
                        StatusCode::OK,
                        "删除被拒时模板必须已创建：{create_body}"
                    );
                    assert!(template_exists && server_exists, "并发结果必须一致");
                }
                other => panic!("unexpected delete status {other}: {delete_body}"),
            }
        }
    }

    /// Round6 P1-3：并发「删除服务器」与「创建链成员」同理，不能静默级联删掉
    /// 链成员后留下空组 / 悬空成员。
    #[tokio::test]
    async fn concurrent_server_delete_and_chain_create_never_leave_empty_or_dangling_chain() {
        let (app, state, cookie) = setup().await;
        for iteration in 0..12 {
            let (server, _) = repo::servers::create(
                &state.db.pool,
                &format!("race-chain-srv-{iteration}"),
                "1.2.3.4",
                "external",
            )
            .await
            .unwrap();
            let chain_name = format!("race-chain-{iteration}");
            let delete_uri = format!("/api/v1/servers/{}", server.id);
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));

            let app_delete = app.clone();
            let cookie_delete = cookie.clone();
            let uri_delete = delete_uri.clone();
            let barrier_delete = barrier.clone();
            let delete_task = tokio::spawn(async move {
                barrier_delete.wait().await;
                send(
                    &app_delete,
                    &cookie_delete,
                    Method::DELETE,
                    &uri_delete,
                    Value::Null,
                )
                .await
            });

            let app_create = app.clone();
            let cookie_create = cookie.clone();
            let barrier_create = barrier.clone();
            let name_create = chain_name.clone();
            let server_id = server.id.clone();
            let create_task = tokio::spawn(async move {
                barrier_create.wait().await;
                send(
                    &app_create,
                    &cookie_create,
                    Method::POST,
                    "/api/v1/chains",
                    json!({
                        "name": name_create,
                        "target_host": "1.1.1.1",
                        "target_port": 443,
                        "hops": [{ "server_id": &server_id, "listen_port": 23_500 }],
                    }),
                )
                .await
            });

            let (delete_status, delete_body) = delete_task.await.unwrap();
            let (create_status, create_body) = create_task.await.unwrap();
            let chains = repo::chains::list(&state.db.pool).await.unwrap();
            let chain = chains.iter().find(|chain| chain.chain.name == chain_name);
            match delete_status {
                StatusCode::OK => {
                    assert_ne!(
                        create_status,
                        StatusCode::OK,
                        "服务器已删除后建链不能成功：{create_body}"
                    );
                    assert!(
                        chain.is_none(),
                        "不能留下指向已删除服务器的链 / 空组：{create_body}"
                    );
                    assert!(repo::servers::find_by_id(&state.db.pool, &server.id)
                        .await
                        .is_err());
                }
                StatusCode::CONFLICT => {
                    assert_eq!(
                        delete_body["code"], "server.in_use_by_chain",
                        "unexpected: {delete_body}"
                    );
                    assert_eq!(
                        create_status,
                        StatusCode::OK,
                        "删除被拒时链必须已创建：{create_body}"
                    );
                    let chain = chain.expect("链必须存在");
                    assert!(
                        chain
                            .groups
                            .iter()
                            .flat_map(|group| group.members.iter())
                            .any(|member| member.server_id == server.id),
                        "链必须仍引用这台服务器"
                    );
                }
                other => panic!("unexpected delete status {other}: {delete_body}"),
            }
        }
    }
}
