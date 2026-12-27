//! 告警通知：Telegram + Webhook。
//!
//! 设计要点：
//! * 只做「进程内」去抖：`HashMap<(kind, target_id), Instant>`。主控重启后丢失
//!   冷却状态是可接受的——重启只可能让一条告警多发一次，不会漏发；
//!   反过来把冷却状态落库会引入一次额外的写事务，对「通知」这种旁路功能不值得。
//! * 投递走系统 `curl` 子进程，不引入 HTTP 客户端依赖。Telegram bot token
//!   嵌在 URL 里，因此 URL、chat_id、消息正文全部通过 `--config -` 从 stdin
//!   传入，不进 argv：`ps` / `/proc/*/cmdline` 对同机其它用户可见。
//! * 投递失败只 `tracing::warn!`，并且投递本身跑在独立任务里：一个卡住的
//!   Webhook 不能拖慢 WS 读循环、心跳或断流 worker。
//! * 未配置任何渠道时直接返回（no-op）；`alert_events` 关掉的事件也不发。

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use pierwave_domain::remote_backup;
use pierwave_domain::time;

use crate::routes::settings::Settings;
use crate::state::AppState;

/// 告警事件类型；名字与设置项 `alert_events` 里的逗号分隔项一一对应。
///
/// `update_available` 是版本更新的通知事件：它和其余事件共用同一份
/// `alert_events` 白名单与投递渠道（设置项 `update_check_notify` 只保留接口
/// 兼容，通知路径不再读它）。新增事件必须同时改前端 `ALERT_EVENTS`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AlertKind {
    ServerOffline,
    UserExhausted,
    ChainDegraded,
    UpgradeFailed,
    BackupFailed,
    UpdateAvailable,
    /// 同一用户名连续登录失败达到阈值（默认 5 次 / 10 分钟）。
    LoginFailed,
    /// 某用户第一次从某个 IP 登录成功。
    LoginNewIp,
    /// 某用户第一次用某个客户端拉取订阅。
    SubscriptionNewClient,
    /// 服务器最近 10 个 1 分钟采样的 CPU 全部 `>= 90%`。
    CpuSustained,
    /// 服务器连接数连续 3 个采样超过前 30 分钟基线的 3 倍（且不低于 50）。
    ConnSpike,
}

impl AlertKind {
    pub const ALL: [AlertKind; 11] = [
        AlertKind::ServerOffline,
        AlertKind::UserExhausted,
        AlertKind::ChainDegraded,
        AlertKind::UpgradeFailed,
        AlertKind::BackupFailed,
        AlertKind::UpdateAvailable,
        AlertKind::LoginFailed,
        AlertKind::LoginNewIp,
        AlertKind::SubscriptionNewClient,
        AlertKind::CpuSustained,
        AlertKind::ConnSpike,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AlertKind::ServerOffline => "server_offline",
            AlertKind::UserExhausted => "user_exhausted",
            AlertKind::ChainDegraded => "chain_degraded",
            AlertKind::UpgradeFailed => "upgrade_failed",
            AlertKind::BackupFailed => "backup_failed",
            AlertKind::UpdateAvailable => "update_available",
            AlertKind::LoginFailed => "login_failed",
            AlertKind::LoginNewIp => "login_new_ip",
            AlertKind::SubscriptionNewClient => "subscription_new_client",
            AlertKind::CpuSustained => "server_cpu_sustained",
            AlertKind::ConnSpike => "server_conn_spike",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|kind| kind.as_str() == name.trim())
    }
}

/// 解析 `alert_events`：逗号分隔，空项忽略，重复项去重，未知名字报错。
pub fn parse_alert_events(raw: &str) -> Result<Vec<AlertKind>, String> {
    let mut kinds = Vec::new();
    for part in raw.split(',') {
        let name = part.trim();
        if name.is_empty() {
            continue;
        }
        let kind = AlertKind::from_name(name).ok_or_else(|| {
            let available: Vec<&str> = AlertKind::ALL.iter().map(|kind| kind.as_str()).collect();
            format!("未知的告警事件：{name}（可用：{}）", available.join(","))
        })?;
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    Ok(kinds)
}

/// 规范化后的 `alert_events` 存储值（去重、固定顺序、无多余空格）。
pub fn format_alert_events(kinds: &[AlertKind]) -> String {
    let mut ordered = Vec::new();
    for kind in AlertKind::ALL {
        if kinds.contains(&kind) {
            ordered.push(kind.as_str());
        }
    }
    ordered.join(",")
}

/// 已配置的投递渠道。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Telegram,
    Webhook,
}

impl Channel {
    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Telegram => "telegram",
            Channel::Webhook => "webhook",
        }
    }
}

/// 一次投递所需的全部内容；由 [`AlertTransport`] 决定怎么发。
pub struct OutgoingAlert<'a> {
    pub channel: Channel,
    /// Telegram 专用；webhook 忽略。
    pub chat_id: &'a str,
    /// Telegram 的 `sendMessage` 地址或 webhook 目标地址。
    pub url: &'a str,
    pub kind: &'a str,
    pub target: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub at: i64,
}

pub type DeliveryFuture<'a> = Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

/// 投递抽象：生产是 curl，测试注入记录型实现（绝不联网）。
pub trait AlertTransport: Send + Sync {
    fn send<'a>(&'a self, alert: OutgoingAlert<'a>) -> DeliveryFuture<'a>;
}

/// curl 投递器。
#[derive(Debug, Clone)]
pub struct CurlTransport {
    program: String,
}

impl Default for CurlTransport {
    fn default() -> Self {
        Self {
            program: "curl".into(),
        }
    }
}

/// curl 参数里没有任何秘密：token、chat_id、URL、正文都在 stdin 的 config 里。
pub const CURL_ARGS: &[&str] = &[
    "--silent",
    "--show-error",
    "--fail",
    "--proto",
    "=http,https",
    "--connect-timeout",
    "5",
    "--max-time",
    "15",
    "--config",
    "-",
];

impl AlertTransport for CurlTransport {
    fn send<'a>(&'a self, alert: OutgoingAlert<'a>) -> DeliveryFuture<'a> {
        Box::pin(async move {
            let config = build_curl_config(&alert);
            let mut child = Command::new(&self.program)
                .args(CURL_ARGS)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .map_err(|error| format!("无法执行 `{}`：{error}", self.program))?;

            let write_result = match child.stdin.take() {
                Some(mut stdin) => {
                    let written = stdin.write_all(config.as_bytes()).await;
                    drop(stdin);
                    written
                }
                None => Ok(()),
            };
            if let Err(error) = write_result {
                let _ = child.kill().await;
                return Err(format!("向 curl 写入配置失败：{error}"));
            }

            let output = child
                .wait_with_output()
                .await
                .map_err(|error| format!("等待 curl 退出失败：{error}"))?;
            if output.status.success() {
                return Ok(());
            }
            let detail = String::from_utf8_lossy(&output.stderr);
            // Telegram 的 token 在 URL 里，curl 的 stderr 可能回显它：打码后再进错误。
            let detail = redact_delivery_error(alert.channel, alert.url, detail.trim());
            let detail: String = detail.chars().take(300).collect();
            if detail.is_empty() {
                Err(format!("curl 退出码 {:?}", output.status.code()))
            } else {
                Err(format!("curl 退出码 {:?}：{detail}", output.status.code()))
            }
        })
    }
}

/// 从 Telegram `sendMessage` 地址里取出 bot token（用于给 stderr 打码）。
pub(crate) fn telegram_token_from_url(url: &str) -> &str {
    url.split_once("/bot")
        .and_then(|(_, rest)| rest.split('/').next())
        .unwrap_or("")
}

/// 对投递失败的细节打码：Telegram 的 token 在 URL 里，curl 可能原样回显。
///
/// Webhook 地址也常把 token 放在 path/query 里；错误里只保留 scheme + host，
/// 其余替换成 `***`，既不泄露凭据也不丢掉「打到哪台主机」的排障信息。
pub(crate) fn redact_delivery_error(channel: Channel, url: &str, detail: &str) -> String {
    match channel {
        Channel::Telegram => remote_backup::redact_secret(detail, telegram_token_from_url(url)),
        Channel::Webhook => {
            let masked = masked_webhook_url(url);
            let mut detail = detail.replace(url, &masked);
            // 历史遗留 URL 可能带 `user:pass@`：即使 curl 只回显了片段/凭据本身，
            // 也必须把它们从错误里剥掉（新写入已拒绝 userinfo，但旧值仍可能
            // 留在库里并走到投递失败路径）。
            if let Some(info) = webhook_userinfo(url) {
                detail = detail.replace(info, "***");
                if let Some((username, password)) = info.split_once(':') {
                    if !password.is_empty() {
                        detail = detail.replace(password, "***");
                    }
                    if username.chars().count() >= 3 {
                        detail = detail.replace(username, "***");
                    }
                }
            }
            // curl 也可能只回显 path+query（例如 Location / 重定向提示）。
            if let Some((_, rest)) = url.split_once("://") {
                let host_len = rest.find(['/', '?', '#']).unwrap_or(rest.len());
                let path_and_query = &rest[host_len..];
                if path_and_query.len() > 1 {
                    detail = detail.replace(path_and_query, "/***");
                }
            }
            detail
        }
    }
}

/// 取 webhook URL 的 `authority`（`host[:port]`，已剥离 userinfo）。
fn webhook_host(url: &str) -> Option<&str> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    (!host.is_empty()).then_some(host)
}

/// 取 webhook URL 的 userinfo（`user[:pass]`）；没有则返回 `None`。
fn webhook_userinfo(url: &str) -> Option<&str> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    authority
        .rsplit_once('@')
        .map(|(info, _)| info)
        .filter(|info| !info.is_empty())
}

/// 把 webhook URL 收敛成 `scheme://host/***`；无法解析时整体打码。
///
/// 无论 URL 是否合法、是否带 `user:pass@`，host 只取 `@` 之后的部分：
/// 用户名与密码永远不进入打码结果 / 日志 / `/alerts/test` 响应。
pub(crate) fn masked_webhook_url(url: &str) -> String {
    let Some((scheme, _)) = url.split_once("://") else {
        return "***".to_string();
    };
    let Some(host) = webhook_host(url) else {
        return "***".to_string();
    };
    format!("{scheme}://{host}/***")
}

/// curl 的 `--config` 内容。Telegram 用 `data-urlencode` 让 curl 负责转义，
/// webhook 用 JSON 正文。所有值都做 curl 配置字符串转义。
pub fn build_curl_config(alert: &OutgoingAlert<'_>) -> String {
    match alert.channel {
        Channel::Telegram => {
            let text = format!("{}\n\n{}", alert.title, alert.body);
            format!(
                "url = \"{}\"\ndata-urlencode = \"chat_id={}\"\ndata-urlencode = \"text={}\"\n",
                escape_curl_config(alert.url),
                escape_curl_config(alert.chat_id),
                escape_curl_config(&text),
            )
        }
        Channel::Webhook => {
            let payload = json!({
                "kind": alert.kind,
                "target": alert.target,
                "title": alert.title,
                "body": alert.body,
                "at": alert.at,
            })
            .to_string();
            format!(
                "url = \"{}\"\nheader = \"Content-Type: application/json\"\ndata = \"{}\"\n",
                escape_curl_config(alert.url),
                escape_curl_config(&payload),
            )
        }
    }
}

/// curl 配置里的双引号字符串需要转义反斜杠、双引号与换行。
///
/// 管理员 Bot（`telegram_bot`）复用这里的转义；它同样把 token 放在 stdin 的
/// `--config -` 里，不进 argv。
pub(crate) fn escape_curl_config(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// 进程内去抖状态 + 可注入的投递器。
///
/// 去抖状态放在 [`AppState`] 里（而不是全局静态变量）：测试之间互不污染，
/// 也符合「进程重启后丢失可接受」的取舍。
#[derive(Clone)]
pub struct Alerts {
    debounce: Arc<Mutex<HashMap<(AlertKind, String), Instant>>>,
    /// 异常检测专用的 30 分钟冷却表。
    ///
    /// 刻意与 [`Self::debounce`] 分开：检测先占位再调用 `notify`，如果共用
    /// 一张表，`notify` 里的冷却判断会看到刚写入的记录而把真正的投递挡掉。
    /// 两张表各自的窗口独立：检测冷却固定 30 分钟，投递冷却仍读设置。
    detection: Arc<Mutex<HashMap<(AlertKind, String), Instant>>>,
    transport: Arc<dyn AlertTransport>,
}

impl Default for Alerts {
    fn default() -> Self {
        Self::new(Arc::new(CurlTransport::default()))
    }
}

impl Alerts {
    pub fn new(transport: Arc<dyn AlertTransport>) -> Self {
        Self {
            debounce: Arc::new(Mutex::new(HashMap::new())),
            detection: Arc::new(Mutex::new(HashMap::new())),
            transport,
        }
    }

    /// 冷却窗口内已发过同 (kind, target) 时返回 `false`。
    ///
    /// 先记录再投递：投递失败也不应在冷却期内反复重试，否则对面挂掉时
    /// 每个心跳都会再打一次。
    fn allow(&self, kind: AlertKind, target: &str, cooldown: Duration) -> bool {
        allow_in(&self.debounce, kind, target, cooldown)
    }

    /// 异常检测的 30 分钟冷却：同服务器 + 同类异常只提醒一次。
    ///
    /// 仅由 [`crate::scheduler`] 的异常检测调用；与 [`Self::allow`] 分开记账，
    /// 所以管理员把 `alert_cooldown_secs` 调成 0 也不会让检测每轮重复告警。
    /// 状态只在内存里，重启后丢失是可接受的——重启最多让一条告警多发一次。
    pub fn allow_detection(&self, kind: AlertKind, target: &str, cooldown: Duration) -> bool {
        allow_in(&self.detection, kind, target, cooldown)
    }
}

/// 一张冷却表的公共实现：窗口内命中返回 `false`，否则写入当前时刻并返回 `true`。
fn allow_in(
    seen: &Mutex<HashMap<(AlertKind, String), Instant>>,
    kind: AlertKind,
    target: &str,
    cooldown: Duration,
) -> bool {
    if cooldown.is_zero() {
        return true;
    }
    let now = Instant::now();
    let mut seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if seen
        .get(&(kind, target.to_string()))
        .is_some_and(|at| now.saturating_duration_since(*at) < cooldown)
    {
        return false;
    }
    // 目标对象会增删，长时间运行后 map 需要收敛；超过阈值时清掉过期项。
    if seen.len() >= 1024 {
        seen.retain(|_, at| now.saturating_duration_since(*at) < cooldown);
    }
    seen.insert((kind, target.to_string()), now);
    true
}

/// 一个已配置渠道及其连接参数。
#[derive(Debug, Clone)]
struct ChannelConfig {
    channel: Channel,
    chat_id: String,
    url: String,
}

fn configured_channels(settings: &Settings) -> Vec<ChannelConfig> {
    let mut channels = Vec::new();
    if !settings.telegram_bot_token.is_empty() && !settings.telegram_chat_id.is_empty() {
        channels.push(ChannelConfig {
            channel: Channel::Telegram,
            chat_id: settings.telegram_chat_id.clone(),
            url: format!(
                "https://api.telegram.org/bot{}/sendMessage",
                settings.telegram_bot_token
            ),
        });
    }
    // 旧库遗留的 http:// 等非法地址只用于设置页展示/修改：保留原值，
    // 但不能拿它投递真实告警（与写路径只收 https 的约束一致）。
    if !settings.webhook_url.is_empty() && !settings.webhook_url_invalid {
        channels.push(ChannelConfig {
            channel: Channel::Webhook,
            chat_id: String::new(),
            url: settings.webhook_url.clone(),
        });
    }
    channels
}

/// 某个事件是否在 `alert_events` 白名单里。
///
/// 版本更新的「发现新版本」也走这里：`alert_events` 是事件开关的唯一事实来源。
pub fn event_enabled(settings: &Settings, kind: AlertKind) -> bool {
    parse_alert_events(&settings.alert_events)
        .map(|events| events.contains(&kind))
        .unwrap_or(false)
}

/// 发一条告警。任何失败都只 `warn`，不返回错误，也不阻塞调用方。
///
/// 去抖、开关判断在调用任务里同步完成；真正的网络投递丢到独立任务里。
pub async fn notify(state: &AppState, kind: AlertKind, target_id: &str, title: &str, body: &str) {
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) => {
            // 某个渠道的秘密坏了不代表所有渠道都不可用：记 error 后继续用
            // 仍可读的字段（例如 WebDAV 密码坏了，Telegram 仍应能收到告警）。
            tracing::error!(
                keys = ?error.keys,
                "告警渠道的秘密设置无法解密；只使用仍可读的渠道"
            );
            state.settings.get_or_load(&state.db).await
        }
    };
    let channels = configured_channels(&settings);
    if channels.is_empty() {
        return;
    }
    if !event_enabled(&settings, kind) {
        return;
    }
    let cooldown = u64::try_from(settings.alert_cooldown_secs).unwrap_or(0);
    if !state
        .alerts
        .allow(kind, target_id, Duration::from_secs(cooldown))
    {
        return;
    }

    deliver(
        state,
        channels,
        kind.as_str(),
        target_id,
        title,
        body,
        time::now(),
    );
}

/// 发一条不去抖的通知，返回是否真的投递了。
///
/// 事件开关由调用方先用 [`event_enabled`] 判断（版本更新读 `update_available`
/// 事件）；「同一版本只发一次」由调用方把版本号落库保证，这里不需要冷却窗口。
/// 返回 `true` 表示至少配置了一个渠道并已投递——没有渠道时调用方不应记
/// 「已通知」，否则管理员之后配置好渠道就永远收不到这条更新了。
pub async fn notify_custom(
    state: &AppState,
    kind: &str,
    target: &str,
    title: &str,
    body: &str,
) -> bool {
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) => {
            tracing::error!(
                keys = ?error.keys,
                "告警渠道的秘密设置无法解密；只使用仍可读的渠道"
            );
            state.settings.get_or_load(&state.db).await
        }
    };
    let channels = configured_channels(&settings);
    if channels.is_empty() {
        return false;
    }
    // 版本更新通知的去重依赖这里的返回值：只有真正投递成功（至少一个渠道
    // 成功）才允许调用方落「已通知」。不能像普通告警那样丢进后台任务后
    // 直接返回已配置，否则网络失败会被永久当成已通知。
    deliver_now(state, channels, kind, target, title, body, time::now()).await
}

/// 告警投递失败后的一次短延迟重试间隔（在独立任务里，不阻塞调用方）。
const ALERT_RETRY_DELAY: Duration = Duration::from_millis(500);

/// 真正把一条通知丢给所有渠道；网络投递与调用方解耦。
fn deliver(
    state: &AppState,
    channels: Vec<ChannelConfig>,
    kind: &str,
    target: &str,
    title: &str,
    body: &str,
    at: i64,
) {
    let payload = OwnedPayload {
        kind: kind.to_string(),
        target: target.to_string(),
        title: title.to_string(),
        body: body.to_string(),
        at,
    };
    let transport = state.alerts.transport.clone();
    // curl 最坏要等到 max-time，不能卡住 WS/心跳/断流/更新检测。
    tokio::spawn(async move {
        deliver_each(transport, channels, payload).await;
    });
}

/// 等待投递完成并返回「是否至少有一个渠道成功」。
async fn deliver_now(
    state: &AppState,
    channels: Vec<ChannelConfig>,
    kind: &str,
    target: &str,
    title: &str,
    body: &str,
    at: i64,
) -> bool {
    let payload = OwnedPayload {
        kind: kind.to_string(),
        target: target.to_string(),
        title: title.to_string(),
        body: body.to_string(),
        at,
    };
    deliver_each(state.alerts.transport.clone(), channels, payload).await
}

/// 依次给每个渠道投递；单个渠道失败后短延迟重试一次。返回是否至少一个
/// 渠道成功（所有渠道都失败 = false，调用方据此决定是否记「已通知」）。
async fn deliver_each(
    transport: Arc<dyn AlertTransport>,
    channels: Vec<ChannelConfig>,
    payload: OwnedPayload,
) -> bool {
    let mut delivered = false;
    for channel in channels {
        // 冷却在投递之前就记了；一次瞬时的 curl / 网络失败不能让真实
        // 告警在冷却期内彻底丢失。失败后短延迟重试一次。
        for attempt in 0..=1 {
            let alert = OutgoingAlert {
                channel: channel.channel,
                chat_id: &channel.chat_id,
                url: &channel.url,
                kind: &payload.kind,
                target: &payload.target,
                title: &payload.title,
                body: &payload.body,
                at: payload.at,
            };
            match transport.send(alert).await {
                Ok(()) => {
                    delivered = true;
                    break;
                }
                Err(error) if attempt == 0 => {
                    tracing::warn!(
                        channel = channel.channel.as_str(),
                        kind = payload.kind,
                        target = payload.target,
                        error = %error,
                        "告警投递失败，短延迟后重试一次"
                    );
                    tokio::time::sleep(ALERT_RETRY_DELAY).await;
                }
                Err(error) => {
                    tracing::warn!(
                        channel = channel.channel.as_str(),
                        kind = payload.kind,
                        target = payload.target,
                        error = %error,
                        "告警投递重试仍失败"
                    );
                }
            }
        }
    }
    delivered
}

struct OwnedPayload {
    kind: String,
    target: String,
    title: String,
    body: String,
    at: i64,
}

/// 单个渠道的测试结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelResult {
    pub channel: Channel,
    pub ok: bool,
    pub error: Option<String>,
}

/// 测试接口的返回；`message` 只在没有任何渠道时出现。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestReport {
    pub configured: usize,
    pub results: Vec<ChannelResult>,
    pub message: Option<String>,
}

impl TestReport {
    pub fn as_json(&self) -> serde_json::Value {
        let results: Vec<serde_json::Value> = self
            .results
            .iter()
            .map(|result| {
                json!({
                    "channel": result.channel.as_str(),
                    "ok": result.ok,
                    "error": result.error,
                })
            })
            .collect();
        let mut body = json!({
            "configured": self.configured,
            "results": results,
        });
        if let Some(message) = &self.message {
            body["message"] = json!(message);
        }
        body
    }
}

/// 向所有已配置渠道各发一条测试消息；不进行去抖与 `alert_events` 过滤。
pub async fn test_delivery(state: &AppState) -> TestReport {
    let (settings, secret_warning) =
        match state.settings.get_or_load_for_background(&state.db).await {
            Ok(settings) => (settings, None),
            Err(error) => {
                tracing::error!(
                    keys = ?error.keys,
                    "告警测试无法读取秘密设置：秘密无法用当前主密钥解密"
                );
                let partial = state.settings.get_or_load(&state.db).await;
                // 没有任何仍可读的渠道时才整体报错；否则测试可读渠道，并在
                // `message` 里说明哪部分秘密坏了（B12：可读渠道继续）。
                if configured_channels(&partial).is_empty() {
                    return TestReport {
                        configured: 0,
                        results: Vec::new(),
                        message: Some(error.message),
                    };
                }
                (partial, Some(error.message))
            }
        };
    let channels = configured_channels(&settings);
    if channels.is_empty() {
        let message = if settings.webhook_url_invalid {
            "已保存的 Webhook 地址不符合 https:// 要求，未用作告警渠道；请改成 https:// 后重新保存 / \
             The saved Webhook URL does not meet the https:// requirement and is not used as an \
             alert channel; change it to an https:// URL and save again"
                .to_string()
        } else {
            "未配置任何告警渠道：请填写 telegram_bot_token + telegram_chat_id 或 webhook_url / \
             No alert channel configured"
                .to_string()
        };
        return TestReport {
            configured: 0,
            results: Vec::new(),
            message: Some(message),
        };
    }

    let at = time::now();
    let title = "测试告警 / Test alert";
    let body = "这是一条来自 PierWave 的测试消息 / This is a test message from PierWave";
    let mut results = Vec::with_capacity(channels.len());
    for channel in &channels {
        let alert = OutgoingAlert {
            channel: channel.channel,
            chat_id: &channel.chat_id,
            url: &channel.url,
            kind: "test",
            target: "test",
            title,
            body,
            at,
        };
        let result =
            match tokio::time::timeout(Duration::from_secs(20), state.alerts.transport.send(alert))
                .await
            {
                Ok(Ok(())) => ChannelResult {
                    channel: channel.channel,
                    ok: true,
                    error: None,
                },
                Ok(Err(error)) => ChannelResult {
                    channel: channel.channel,
                    ok: false,
                    error: Some(error),
                },
                Err(_) => ChannelResult {
                    channel: channel.channel,
                    ok: false,
                    error: Some("投递超时".to_string()),
                },
            };
        results.push(result);
    }
    TestReport {
        configured: results.len(),
        results,
        message: secret_warning.map(|error| {
            format!(
                "部分秘密无法用当前主密钥解密，仅测试了仍可读的渠道：{error} / Some secrets \
                 cannot be decrypted with the current master key; only readable channels were \
                 tested: {error}"
            )
        }),
    }
}

// 供其它模块的测试复用：记录投递内容，绝不联网。
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedAlert {
    pub channel: Channel,
    pub kind: String,
    pub target: String,
    pub title: String,
    pub body: String,
    pub at: i64,
    pub chat_id: String,
    pub url: String,
}

#[cfg(test)]
#[derive(Clone, Default)]
pub struct RecordingTransport {
    sent: Arc<Mutex<Vec<RecordedAlert>>>,
    failing: Arc<Mutex<Vec<Channel>>>,
    /// 仅让接下来 N 次投递失败；用于测试「失败后重试成功」。
    failing_once: Arc<Mutex<Vec<Channel>>>,
}

#[cfg(test)]
impl RecordingTransport {
    pub fn fail(&self, channel: Channel) {
        self.failing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(channel);
    }

    /// 让这个渠道接下来的 `times` 次投递各失败一次（之后恢复成功）。
    pub fn fail_n(&self, channel: Channel, times: usize) {
        let mut queue = self
            .failing_once
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for _ in 0..times {
            queue.push(channel);
        }
    }

    pub fn sent(&self) -> Vec<RecordedAlert> {
        self.sent
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// 等待至少 `expected` 条投递；投递在独立任务里，测试需要短暂等待。
    pub async fn wait_for(&self, expected: usize) -> Vec<RecordedAlert> {
        for _ in 0..500 {
            let sent = self.sent();
            if sent.len() >= expected {
                return sent;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let sent = self.sent();
        panic!(
            "等待告警投递超时：期望 {expected} 条，实际 {} 条",
            sent.len()
        );
    }

    /// 确认在 `window` 内没有新增投递。
    pub async fn assert_no_more(&self, expected: usize, window: Duration) {
        tokio::time::sleep(window).await;
        let sent = self.sent();
        assert_eq!(sent.len(), expected, "不应再有新的告警投递：{sent:?}");
    }
}

#[cfg(test)]
impl AlertTransport for RecordingTransport {
    fn send<'a>(&'a self, alert: OutgoingAlert<'a>) -> DeliveryFuture<'a> {
        Box::pin(async move {
            self.sent
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(RecordedAlert {
                    channel: alert.channel,
                    kind: alert.kind.to_string(),
                    target: alert.target.to_string(),
                    title: alert.title.to_string(),
                    body: alert.body.to_string(),
                    at: alert.at,
                    chat_id: alert.chat_id.to_string(),
                    url: alert.url.to_string(),
                });
            let transient = {
                let mut queue = self
                    .failing_once
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                match queue.iter().position(|item| *item == alert.channel) {
                    Some(index) => {
                        queue.remove(index);
                        true
                    }
                    None => false,
                }
            };
            let failing = transient
                || self
                    .failing
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .contains(&alert.channel);
            if failing {
                Err("模拟投递失败".to_string())
            } else {
                Ok(())
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use pierwave_domain::{repo, Db};

    const TOKEN: &str = "123456:ABC-def_ghi";
    const CHAT_ID: &str = "-1001234567890";
    const WEBHOOK: &str = "https://example.test/hooks/pierwave";

    async fn setup() -> (AppState, Arc<RecordingTransport>) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        (state, transport)
    }

    async fn configure(state: &AppState, keys: &[(&str, &str)]) {
        for (key, value) in keys {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
    }

    async fn webhook_only(state: &AppState) {
        configure(
            state,
            &[
                ("webhook_url", WEBHOOK),
                (
                    "alert_events",
                    "server_offline,user_exhausted,chain_degraded,upgrade_failed",
                ),
                ("alert_cooldown_secs", "600"),
            ],
        )
        .await;
    }

    #[tokio::test]
    async fn same_kind_and_target_is_debounced_within_cooldown() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        transport.wait_for(1).await;
        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down again",
        )
        .await;
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;
    }

    #[tokio::test]
    async fn different_targets_are_not_debounced_against_each_other() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        notify(
            &state,
            AlertKind::ServerOffline,
            "server-2",
            "offline",
            "down",
        )
        .await;

        let sent = transport.wait_for(2).await;
        let targets: Vec<&str> = sent.iter().map(|item| item.target.as_str()).collect();
        assert_eq!(targets, vec!["server-1", "server-2"]);
    }

    #[tokio::test]
    async fn zero_cooldown_sends_every_time() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;
        configure(&state, &[("alert_cooldown_secs", "0")]).await;

        for _ in 0..2 {
            notify(
                &state,
                AlertKind::ServerOffline,
                "server-1",
                "offline",
                "down",
            )
            .await;
        }
        let sent = transport.wait_for(2).await;
        assert_eq!(sent.len(), 2, "冷却为 0 时不去抖");
    }

    #[tokio::test]
    async fn unconfigured_channels_are_noop() {
        let (state, transport) = setup().await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;
    }

    /// 升级前遗留的 http:// Webhook 保留在设置里但不再投递真实告警。
    #[tokio::test]
    async fn legacy_http_webhook_is_not_used_for_delivery() {
        let (state, transport) = setup().await;
        configure(
            &state,
            &[
                ("webhook_url", "http://legacy.example.test/hook"),
                ("alert_events", "server_offline"),
                ("alert_cooldown_secs", "0"),
            ],
        )
        .await;
        let settings = state.settings.get_or_load(&state.db).await;
        assert!(settings.webhook_url_invalid);
        assert!(!settings.webhook_url.is_empty(), "原值仍保留给管理员展示");
        assert!(configured_channels(&settings).is_empty());

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;
        let report = test_delivery(&state).await;
        assert_eq!(report.configured, 0, "{report:?}");
        let message = report.message.as_deref().unwrap_or_default();
        assert!(
            message.contains("Webhook") && message.contains("https://"),
            "提示要说清是旧 Webhook 地址无效，而不是「未配置任何告警渠道」：{message}"
        );
    }

    #[tokio::test]
    async fn telegram_only_uses_telegram() {
        let (state, transport) = setup().await;
        configure(
            &state,
            &[
                ("telegram_bot_token", TOKEN),
                ("telegram_chat_id", CHAT_ID),
                ("alert_events", "server_offline"),
                ("alert_cooldown_secs", "0"),
            ],
        )
        .await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].channel, Channel::Telegram);
        assert_eq!(sent[0].chat_id, CHAT_ID);
        assert!(sent[0].url.contains(TOKEN), "Telegram URL 必须带 token");
    }

    #[tokio::test]
    async fn webhook_only_uses_webhook() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].channel, Channel::Webhook);
        assert_eq!(sent[0].url, WEBHOOK);
    }

    #[tokio::test]
    async fn both_channels_are_delivered() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;
        configure(
            &state,
            &[
                ("telegram_bot_token", TOKEN),
                ("telegram_chat_id", CHAT_ID),
                ("alert_cooldown_secs", "0"),
            ],
        )
        .await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;

        let sent = transport.wait_for(2).await;
        let channels: Vec<Channel> = sent.iter().map(|item| item.channel).collect();
        assert!(channels.contains(&Channel::Telegram));
        assert!(channels.contains(&Channel::Webhook));
    }

    #[tokio::test]
    async fn disabled_event_is_not_delivered() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;
        configure(&state, &[("alert_events", "server_offline,chain_degraded")]).await;

        notify(
            &state,
            AlertKind::UserExhausted,
            "user-1",
            "exhausted",
            "quota",
        )
        .await;
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;

        // 同一渠道下，开启的事件仍要发。
        notify(
            &state,
            AlertKind::ChainDegraded,
            "chain-1",
            "degraded",
            "hop down",
        )
        .await;
        transport.wait_for(1).await;
    }

    #[tokio::test]
    async fn test_report_without_channels_explains_why() {
        let (state, transport) = setup().await;

        let report = test_delivery(&state).await;
        assert_eq!(report.configured, 0);
        assert!(report.results.is_empty());
        let message = report.message.expect("无渠道时必须有提示");
        assert!(message.contains("未配置"), "{message}");
        transport.assert_no_more(0, Duration::from_millis(50)).await;
    }

    /// 短延迟重试一次：第一次失败、第二次成功的瞬时故障仍能送达。
    #[tokio::test]
    async fn transient_delivery_failure_is_retried_once() {
        struct FlakyTransport {
            attempts: Arc<Mutex<u32>>,
        }
        impl AlertTransport for FlakyTransport {
            fn send<'a>(&'a self, _alert: OutgoingAlert<'a>) -> DeliveryFuture<'a> {
                Box::pin(async move {
                    let mut attempts = self
                        .attempts
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    *attempts += 1;
                    if *attempts == 1 {
                        Err("瞬时失败".to_string())
                    } else {
                        Ok(())
                    }
                })
            }
        }

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let attempts = Arc::new(Mutex::new(0_u32));
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(Arc::new(FlakyTransport {
            attempts: attempts.clone(),
        }));
        webhook_only(&state).await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-retry",
            "offline",
            "down",
        )
        .await;
        for _ in 0..300 {
            if *attempts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                >= 2
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("告警应在短延迟后重试一次");
    }

    #[tokio::test]
    async fn test_report_calls_every_configured_channel_and_reports_failures() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;
        configure(
            &state,
            &[("telegram_bot_token", TOKEN), ("telegram_chat_id", CHAT_ID)],
        )
        .await;
        transport.fail(Channel::Webhook);

        let report = test_delivery(&state).await;
        assert_eq!(report.configured, 2);
        assert_eq!(report.results.len(), 2);
        assert!(report.message.is_none());

        let telegram = report
            .results
            .iter()
            .find(|result| result.channel == Channel::Telegram)
            .unwrap();
        assert!(telegram.ok, "Telegram 应成功：{telegram:?}");
        assert!(telegram.error.is_none());

        let webhook = report
            .results
            .iter()
            .find(|result| result.channel == Channel::Webhook)
            .unwrap();
        assert!(!webhook.ok);
        assert!(webhook
            .error
            .as_deref()
            .unwrap_or("")
            .contains("模拟投递失败"));

        let sent = transport.sent();
        assert_eq!(sent.len(), 2, "两个渠道各发一条");
        assert!(sent.iter().all(|item| item.kind == "test"));
    }

    #[test]
    fn event_names_round_trip_and_unknown_names_are_rejected() {
        assert_eq!(
            AlertKind::from_name("server_offline"),
            Some(AlertKind::ServerOffline)
        );
        assert_eq!(
            AlertKind::from_name("upgrade_failed"),
            Some(AlertKind::UpgradeFailed)
        );
        assert_eq!(
            AlertKind::from_name("update_available"),
            Some(AlertKind::UpdateAvailable),
            "版本更新通知也是 alert_events 里的一个事件"
        );
        assert_eq!(
            AlertKind::from_name("backup_failed"),
            Some(AlertKind::BackupFailed),
            "异地备份连续失败是新增的告警事件"
        );
        assert_eq!(AlertKind::from_name("nope"), None);

        let parsed =
            parse_alert_events(" server_offline, chain_degraded,server_offline, ").unwrap();
        assert_eq!(
            parsed,
            vec![AlertKind::ServerOffline, AlertKind::ChainDegraded]
        );
        assert_eq!(
            format_alert_events(&parsed),
            "server_offline,chain_degraded"
        );
        assert!(parse_alert_events("server_offline,wat").is_err());
        assert!(parse_alert_events("").unwrap().is_empty());

        // 未知名字的报错要把新事件也列出来，否则管理员不知道为什么存不进去。
        let error = parse_alert_events("wat").unwrap_err();
        assert!(error.contains("update_available"), "{error}");
    }

    #[test]
    fn events_keep_a_stable_append_only_order() {
        assert_eq!(
            AlertKind::ALL.last().copied(),
            Some(AlertKind::ConnSpike),
            "序列化顺序必须与前端 ALERT_EVENTS 一致（新事件排最后）"
        );
        assert_eq!(AlertKind::ALL.len(), 11, "9 个旧事件 + 2 个异常检测事件");
        let all = format_alert_events(&AlertKind::ALL);
        assert_eq!(
            all,
            "server_offline,user_exhausted,chain_degraded,upgrade_failed,backup_failed,update_available,login_failed,login_new_ip,subscription_new_client,server_cpu_sustained,server_conn_spike"
        );
        assert_eq!(parse_alert_events(&all).unwrap(), AlertKind::ALL.to_vec());
    }

    /// 新装实例的默认串必须覆盖全部事件（含 `upgrade_failed`），且顺序与白名单
    /// 完全一致；否则「默认开启」与设置页回显会对不上。
    #[test]
    fn default_alert_events_enable_every_known_event() {
        let default = crate::routes::settings::DEFAULT_ALERT_EVENTS;
        assert_eq!(default, format_alert_events(&AlertKind::ALL));
        let parsed = parse_alert_events(default).expect("默认串必须是合法的告警事件列表");
        assert!(parsed.contains(&AlertKind::UpgradeFailed), "{default}");
        assert_eq!(parsed.len(), AlertKind::ALL.len(), "{default}");
    }

    /// 两个异常检测事件：名字、默认开关与「排最后」的顺序。
    #[test]
    fn anomaly_alert_events_are_recognised_and_enabled_by_default() {
        assert_eq!(
            AlertKind::from_name("server_cpu_sustained"),
            Some(AlertKind::CpuSustained)
        );
        assert_eq!(
            AlertKind::from_name("server_conn_spike"),
            Some(AlertKind::ConnSpike)
        );
        let settings = Settings::default();
        assert!(event_enabled(&settings, AlertKind::CpuSustained));
        assert!(event_enabled(&settings, AlertKind::ConnSpike));
        // 默认串必须与前端白名单顺序一致：两个新事件在最后。
        assert!(
            settings
                .alert_events
                .ends_with(",server_cpu_sustained,server_conn_spike"),
            "{}",
            settings.alert_events
        );
        // 显式关掉后不再发送。
        let settings = Settings {
            alert_events: "server_offline".to_string(),
            ..Settings::default()
        };
        assert!(!event_enabled(&settings, AlertKind::CpuSustained));
        assert!(!event_enabled(&settings, AlertKind::ConnSpike));
    }

    #[test]
    fn login_alert_names_are_recognised() {
        assert_eq!(
            AlertKind::from_name("login_failed"),
            Some(AlertKind::LoginFailed)
        );
        assert_eq!(
            AlertKind::from_name("login_new_ip"),
            Some(AlertKind::LoginNewIp)
        );
        assert_eq!(
            AlertKind::from_name("subscription_new_client"),
            Some(AlertKind::SubscriptionNewClient)
        );
        let mut settings = Settings::default();
        assert!(
            event_enabled(&settings, AlertKind::SubscriptionNewClient),
            "新客户端拉订阅默认开启"
        );
        settings.alert_events = "server_offline".to_string();
        assert!(!event_enabled(&settings, AlertKind::SubscriptionNewClient));
    }

    #[test]
    fn event_enabled_reads_only_the_event_list() {
        let mut settings = Settings::default();
        assert!(
            event_enabled(&settings, AlertKind::UpdateAvailable),
            "默认开启：新事件默认勾选"
        );

        settings.alert_events = "server_offline".to_string();
        assert!(!event_enabled(&settings, AlertKind::UpdateAvailable));

        // 旧开关不再参与判断：事件列表是唯一事实来源。
        settings.update_check_notify = false;
        settings.alert_events = "update_available".to_string();
        assert!(event_enabled(&settings, AlertKind::UpdateAvailable));
    }

    #[test]
    fn telegram_config_keeps_the_token_out_of_argv() {
        let url = format!("https://api.telegram.org/bot{TOKEN}/sendMessage");
        let alert = OutgoingAlert {
            channel: Channel::Telegram,
            chat_id: CHAT_ID,
            url: &url,
            kind: "server_offline",
            target: "server-1",
            title: "t",
            body: "b",
            at: 1,
        };
        let config = build_curl_config(&alert);
        assert!(config.contains(TOKEN), "token 必须在 stdin 配置里");
        assert!(config.contains(CHAT_ID));
        assert!(
            !CURL_ARGS.iter().any(|arg| arg.contains(TOKEN)),
            "token 不能出现在 argv：{CURL_ARGS:?}"
        );
    }

    #[test]
    fn webhook_config_is_json_with_expected_fields() {
        let alert = OutgoingAlert {
            channel: Channel::Webhook,
            chat_id: "",
            url: WEBHOOK,
            kind: "user_exhausted",
            target: "user-1",
            title: "alert-title",
            body: "alert-body",
            at: 42,
        };
        let config = build_curl_config(&alert);
        assert!(config.contains("url = \"https://example.test/hooks/pierwave\""));
        assert!(config.contains("Content-Type: application/json"));
        assert!(config.contains("\\\"kind\\\":\\\"user_exhausted\\\""));
        assert!(config.contains("\\\"target\\\":\\\"user-1\\\""));
        assert!(config.contains("\\\"title\\\":\\\"alert-title\\\""));
        assert!(config.contains("\\\"at\\\":42"));
    }

    #[test]
    fn escapes_curl_config_strings() {
        assert_eq!(escape_curl_config("abc"), "abc");
        assert_eq!(escape_curl_config(r#"a"b\c"#), r#"a\"b\\c"#);
        assert_eq!(escape_curl_config("a\nb"), "a\\nb");
    }

    /// 一个渠道的秘密坏了，不能把所有渠道都静默丢掉。
    #[tokio::test]
    async fn broken_telegram_secret_does_not_drop_readable_webhook_alerts() {
        let (state, transport) = setup().await;
        webhook_only(&state).await;
        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        let canary = "123456:BROKEN-TOKEN";
        configure(
            &state,
            &[
                (
                    "telegram_bot_token",
                    &pierwave_domain::secret_box::encrypt_setting(&other, canary),
                ),
                ("telegram_chat_id", CHAT_ID),
            ],
        )
        .await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent.len(), 1, "可读的 webhook 仍应收到告警：{sent:?}");
        assert_eq!(sent[0].channel, Channel::Webhook);
        assert!(!sent[0].body.contains(canary));
    }

    /// B12：Webhook 秘密坏了，不能把可读的 Telegram 渠道一起丢掉。
    #[tokio::test]
    async fn broken_webhook_secret_does_not_drop_readable_telegram_alerts() {
        let (state, transport) = setup().await;
        configure(
            &state,
            &[
                ("telegram_bot_token", TOKEN),
                ("telegram_chat_id", CHAT_ID),
                ("alert_events", "server_offline"),
                ("alert_cooldown_secs", "0"),
            ],
        )
        .await;
        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        configure(
            &state,
            &[(
                "webhook_url",
                &pierwave_domain::secret_box::encrypt_setting(
                    &other,
                    "https://hooks.test/BROKEN-path",
                ),
            )],
        )
        .await;

        notify(
            &state,
            AlertKind::ServerOffline,
            "server-1",
            "offline",
            "down",
        )
        .await;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent.len(), 1, "可读的 Telegram 仍应收到告警：{sent:?}");
        assert_eq!(sent[0].channel, Channel::Telegram);
    }

    /// B12：部分秘密坏了时，告警测试仍应测试可读渠道，而不是整体报错。
    #[tokio::test]
    async fn alert_test_continues_with_readable_channels_when_another_secret_is_broken() {
        let (state, _transport) = setup().await;
        configure(
            &state,
            &[("telegram_bot_token", TOKEN), ("telegram_chat_id", CHAT_ID)],
        )
        .await;
        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        configure(
            &state,
            &[(
                "webhook_url",
                &pierwave_domain::secret_box::encrypt_setting(&other, "https://hooks.test/BROKEN"),
            )],
        )
        .await;

        let report = test_delivery(&state).await;
        assert_eq!(report.configured, 1, "{report:?}");
        assert_eq!(report.results[0].channel, Channel::Telegram);
        assert!(report.results[0].ok, "{report:?}");
        let message = report.message.unwrap();
        assert!(message.contains("主密钥"), "{message}");
        assert!(
            message.contains("仍可读") || message.contains("readable"),
            "{message}"
        );
    }

    /// 测试连接不能说「未配置」，要明确告诉管理员秘密解不开。
    #[tokio::test]
    async fn alert_test_reports_secret_decrypt_failure_instead_of_no_channels() {
        let (state, _transport) = setup().await;
        let other = pierwave_domain::secret_box::SecretKey::generate().unwrap();
        configure(
            &state,
            &[
                (
                    "telegram_bot_token",
                    &pierwave_domain::secret_box::encrypt_setting(&other, "123456:BROKEN"),
                ),
                ("telegram_chat_id", CHAT_ID),
            ],
        )
        .await;

        let report = test_delivery(&state).await;
        assert_eq!(report.configured, 0);
        assert!(report.results.is_empty());
        let message = report.message.unwrap();
        assert!(message.contains("主密钥"), "{message}");
        assert!(!message.contains("未配置"), "{message}");
    }

    /// curl stderr 里的 Telegram token 必须打码后再进入日志/错误。
    #[test]
    fn telegram_token_is_redacted_from_delivery_errors() {
        let url = "https://api.telegram.org/bot123456:ABC-secret/sendMessage";
        assert_eq!(telegram_token_from_url(url), "123456:ABC-secret");
        let detail =
            format!("curl: (22) The requested URL returned error: 401 for {url}?chat_id=1");
        let redacted = redact_delivery_error(Channel::Telegram, url, &detail);
        assert!(!redacted.contains("123456:ABC-secret"), "{redacted}");
        assert!(redacted.contains("***"), "{redacted}");
        assert_eq!(
            redact_delivery_error(Channel::Webhook, WEBHOOK, "boom"),
            "boom",
            "webhook 错误不应被整体替换"
        );
    }

    /// B13：webhook URL 的 path / query 常带 token，错误细节只能保留 scheme+host。
    #[test]
    fn webhook_path_and_query_are_masked_from_delivery_errors() {
        let url = "https://hooks.example.test/services/T0KEN-path?key=query-secret";
        assert_eq!(masked_webhook_url(url), "https://hooks.example.test/***");
        let detail =
            format!("curl: (22) 404 for {url} (retry path /services/T0KEN-path?key=query-secret)");
        let redacted = redact_delivery_error(Channel::Webhook, url, &detail);
        assert!(
            redacted.contains("https://hooks.example.test/***"),
            "{redacted}"
        );
        for secret in ["T0KEN-path", "query-secret", "/services"] {
            assert!(
                !redacted.contains(secret),
                "错误泄露了 {secret}：{redacted}"
            );
        }
        assert_eq!(masked_webhook_url("not a url"), "***", "无法解析时整体打码");
    }

    /// 历史 URL 带 Basic 凭据：打码与投递错误都不能泄露用户名/密码。
    #[test]
    fn webhook_userinfo_is_stripped_from_masked_urls_and_delivery_errors() {
        let url = "https://alice:s3cr3t-pass@hooks.example.test/secret-path?token=t0ken";
        let masked = masked_webhook_url(url);
        assert_eq!(masked, "https://hooks.example.test/***", "{masked}");
        for secret in ["alice", "s3cr3t-pass", "secret-path", "t0ken"] {
            assert!(
                !masked.contains(secret),
                "打码结果泄露了 {secret}：{masked}"
            );
        }

        // curl stderr 回显完整 URL、只回显 user:pass@host、或只回显密码。
        let details = [
            format!("curl: (22) The requested URL returned error: 401 for {url}"),
            "curl: (6) Could not resolve host: alice:s3cr3t-pass@hooks.example.test".to_string(),
            "curl: (22) auth failed for user alice with password s3cr3t-pass".to_string(),
            format!("curl: (22) 404 for {url} (retry path /secret-path?token=t0ken)"),
        ];
        for detail in details {
            let redacted = redact_delivery_error(Channel::Webhook, url, &detail);
            for secret in ["alice", "s3cr3t-pass", "secret-path", "t0ken"] {
                assert!(
                    !redacted.contains(secret),
                    "投递错误泄露了 {secret}：{redacted}（原始：{detail}）"
                );
            }
            assert!(
                redacted.contains("hooks.example.test") || redacted.contains("***"),
                "仍应保留可排障的主机/打码标记：{redacted}"
            );
        }

        // 无 userinfo 的普通 URL 行为不变。
        assert_eq!(
            masked_webhook_url("https://hooks.example.test/x"),
            "https://hooks.example.test/***"
        );
        assert_eq!(masked_webhook_url("not a url"), "***");
    }
}
