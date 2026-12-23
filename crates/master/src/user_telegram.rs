//! 面向用户的独立 Telegram Bot：绑定 / 解绑 + 通知 outbox 投递。
//!
//! 与管理员 Bot（`crate::telegram_bot`）完全分离：这里不读任何管理数据，只处理
//! 用户自己的 chat。两条后台任务：
//!
//! * **poll worker**：`user_bot_enabled && user_bot_token` 时启动，长轮询
//!   `getUpdates`；只认 `/start <code>` 与 `/stop`，其它消息一律忽略。
//! * **outbox worker**：每 15 秒取一批到期的 `notification_outbox` 行，用
//!   `sendMessage` 投递；成功 `sent`，失败 `attempts+1` 并指数退避，最多 12 次
//!   （退避 30s 起、上限 6h，约 14.5 小时窗口）；
//!   Telegram 明确返回 400/403（chat 不存在 / 被拉黑）时解绑并判 `failed`。
//!
//! 安全约定：
//! * bot token 只出现在 stdin 的 curl config 里，不进 argv / 日志；错误里的 token
//!   会被替换成 `<redacted>`；
//! * 正文不含订阅 URL、密码或完整 IP（`pierwave_domain::user_telegram::mask_ip`）；
//! * 绑定码单次、10 分钟、32 位随机十六进制；消费是原子的 `DELETE ... RETURNING`；
//! * 用户 API 只操作会话用户自己的绑定；管理端只看到 `chat_masked`。
//!
//! English: user-facing Telegram bot, fully separate from the admin bot. A poll
//! worker long-polls `getUpdates` and only handles `/start <code>` and `/stop`;
//! an outbox worker delivers queued notifications every 15 seconds with
//! exponential retries (12 attempts, 30s base, 6h cap, ~14.5h window). Telegram
//! 400/403 responses unbind the chat and mark the row failed. The token lives
//! only in the curl config passed on stdin (never argv or logs), and messages
//! never contain subscription URLs, passwords or full IPs.

use std::collections::hash_map::DefaultHasher;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command as TokioCommand;
use tokio::task::JoinHandle;

use pierwave_domain::models::EnforcementEvent;
use pierwave_domain::user_telegram::{self as rules, Locale, NotificationKind};
use pierwave_domain::{repo, time};

use crate::alerts::escape_curl_config;
use crate::routes::settings;
use crate::state::AppState;

/// `getUpdates` 长轮询等待秒数（与管理员 Bot 一致）。
pub const POLL_TIMEOUT_SECS: u64 = 30;

/// supervisor 读取设置的间隔。
pub const CONFIG_REFRESH: Duration = Duration::from_secs(30);

/// outbox 扫描间隔。
pub const OUTBOX_TICK: Duration = Duration::from_secs(15);

/// 失败最多尝试的次数（含第一次发送）。
///
/// 旧策略 5 次、约 7.5 分钟就放弃，对一次短暂的 Telegram / 网络故障太短。
/// 现在 12 次 × 指数退避（上限 6 小时），总窗口约 14.5 小时；投递是异步
/// outbox，失败只改自己的行，不参与任何计费/流量事务。
pub const MAX_ATTEMPTS: i64 = 12;

/// 第一次失败后的等待秒数；之后每次翻倍。
pub const BASE_BACKOFF_SECS: i64 = 30;

/// 退避上限，避免长时间离线后等到天荒地老。
pub const MAX_BACKOFF_SECS: i64 = 6 * 3_600;

/// 单轮最多处理的 outbox 行数。
pub const OUTBOX_BATCH: i64 = 50;

/// 记录缓存用户名对应的 Bot Token 指纹。只用于判断缓存是否过期，
/// 不保存明文；旧数据没有这一项时按「管理员手工设置的用户名」继续信任。
pub(crate) const USER_BOT_USERNAME_TOKEN_KEY: &str = "user_bot_username_token";

pub(crate) fn token_fingerprint(token: &str) -> String {
    let mut hasher = DefaultHasher::new();
    token.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

pub type BotFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, BotError>> + Send + 'a>>;

/// 一次 Telegram 调用的失败。`gone` 表示 chat 不存在 / 被拉黑（400/403）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotError {
    pub gone: bool,
    pub detail: String,
}

impl BotError {
    pub fn retryable(detail: impl Into<String>) -> Self {
        Self {
            gone: false,
            detail: detail.into(),
        }
    }

    pub fn gone(detail: impl Into<String>) -> Self {
        Self {
            gone: true,
            detail: detail.into(),
        }
    }
}

impl std::fmt::Display for BotError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}

/// 一条更新里我们关心的部分；没有 text 的更新也会返回（只推进 offset）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingMessage {
    pub chat_id: String,
    pub username: Option<String>,
    pub language_code: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingUpdate {
    pub update_id: i64,
    pub message: Option<IncomingMessage>,
}

/// `getMe` 的结果；只保留用户名。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotIdentity {
    pub username: String,
}

/// 投递抽象：生产是 curl，测试注入脚本化更新 / 记录型发送（绝不联网）。
pub trait UserBotTransport: Send + Sync {
    fn get_updates<'a>(
        &'a self,
        token: &'a str,
        offset: i64,
        timeout_secs: u64,
    ) -> BotFuture<'a, Vec<IncomingUpdate>>;

    fn send_message<'a>(
        &'a self,
        token: &'a str,
        chat_id: &'a str,
        text: &'a str,
    ) -> BotFuture<'a, ()>;

    fn get_me<'a>(&'a self, token: &'a str) -> BotFuture<'a, BotIdentity>;
}

/// 生产投递器：全部走系统 `curl`，token 只在 stdin 的 config 里。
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

pub fn get_me_url(token: &str) -> String {
    format!("https://api.telegram.org/bot{token}/getMe")
}

/// `getMe` 的 curl config；没有正文，token 仍只出现在这里。
pub fn build_get_me_config(token: &str) -> String {
    format!("url = \"{}\"\n", escape_curl_config(&get_me_url(token)))
}

/// Telegram 响应体是否明确表示 chat 不存在 / 被拉黑。
///
/// 只解析 JSON 的 `error_code`（400 / 403），**不再**用 stderr 子串匹配：
/// `curl: (28) Operation timed out after 40001 milliseconds` 里也含 `" 400"`，
/// 旧实现会把一次超时误判成 chat 失效并解绑。响应体不是合法 JSON（网络错误、
/// 空 body）时一律返回 `false`，交给指数退避重试。
pub fn http_status_is_gone(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| value.get("error_code").and_then(Value::as_i64))
        .is_some_and(|code| matches!(code, 400 | 403))
}

async fn run_curl(program: &str, token: &str, config: String) -> Result<Vec<u8>, BotError> {
    let mut child = TokioCommand::new(program)
        .args(crate::telegram_bot::CURL_ARGS)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        // supervisor 停止 / 重启长轮询时会 abort 任务；顺手杀掉 curl，避免孤儿进程
        // 继续占着 30 秒长轮询。
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| BotError::retryable(format!("无法执行 `{program}`：{error}")))?;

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
        return Err(BotError::retryable(format!(
            "向 curl 写入配置失败：{error}"
        )));
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|error| BotError::retryable(format!("等待 curl 退出失败：{error}")))?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    let detail = String::from_utf8_lossy(&output.stderr);
    // token 在 URL 里，curl 的 stderr / body 可能原样回显：先打码再进错误 / 日志。
    let detail = detail.trim().replace(token, "<redacted>");
    let detail: String = detail.chars().take(300).collect();
    let detail = if detail.is_empty() {
        format!("curl 退出码 {:?}", output.status.code())
    } else {
        format!("curl 退出码 {:?}：{detail}", output.status.code())
    };

    // `--fail-with-body` 把 Telegram 的 JSON 错误留在 stdout。只有明确带
    // `error_code: 400/403` 才解绑；超时 / 网络错误 / 5xx 都走重试。
    if http_status_is_gone(&output.stdout) {
        let description = serde_json::from_slice::<Value>(&output.stdout)
            .ok()
            .and_then(|value| {
                value
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .filter(|text| !text.trim().is_empty())
            .unwrap_or(detail);
        return Err(BotError::gone(description));
    }
    Err(BotError::retryable(detail))
}

impl UserBotTransport for CurlTransport {
    fn get_updates<'a>(
        &'a self,
        token: &'a str,
        offset: i64,
        timeout_secs: u64,
    ) -> BotFuture<'a, Vec<IncomingUpdate>> {
        Box::pin(async move {
            let config = crate::telegram_bot::build_get_updates_config(token, offset, timeout_secs);
            let bytes = run_curl(&self.program, token, config).await?;
            parse_updates_response(&bytes)
        })
    }

    fn send_message<'a>(
        &'a self,
        token: &'a str,
        chat_id: &'a str,
        text: &'a str,
    ) -> BotFuture<'a, ()> {
        Box::pin(async move {
            let config = crate::telegram_bot::build_send_message_config(token, chat_id, text);
            let bytes = run_curl(&self.program, token, config).await?;
            parse_send_response(&bytes)
        })
    }

    fn get_me<'a>(&'a self, token: &'a str) -> BotFuture<'a, BotIdentity> {
        Box::pin(async move {
            let config = build_get_me_config(token);
            let bytes = run_curl(&self.program, token, config).await?;
            parse_me_response(&bytes)
        })
    }
}

#[derive(Deserialize)]
struct ApiEnvelope<T> {
    ok: bool,
    #[serde(default)]
    result: Option<T>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    error_code: Option<i64>,
}

#[derive(Deserialize)]
struct RawUpdate {
    update_id: i64,
    #[serde(default)]
    message: Option<RawMessage>,
}

#[derive(Deserialize)]
struct RawMessage {
    chat: RawChat,
    #[serde(default)]
    from: Option<RawFrom>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Deserialize)]
struct RawChat {
    id: Value,
    #[serde(default)]
    username: Option<String>,
}

#[derive(Deserialize)]
struct RawFrom {
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    language_code: Option<String>,
}

#[derive(Deserialize, Default)]
struct RawMe {
    username: Option<String>,
}

fn chat_id_string(value: &Value) -> Option<String> {
    match value {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

fn envelope_error<T>(envelope: &ApiEnvelope<T>) -> Option<BotError> {
    if envelope.ok {
        return None;
    }
    let description = envelope
        .description
        .clone()
        .unwrap_or_else(|| "Telegram API 返回 ok=false".to_string());
    let gone = matches!(envelope.error_code, Some(400) | Some(403));
    Some(if gone {
        BotError::gone(description)
    } else {
        BotError::retryable(description)
    })
}

/// 解析 `getUpdates` 响应；非文本更新返回 `message: None`，调用方仍需推进 offset。
pub fn parse_updates_response(bytes: &[u8]) -> Result<Vec<IncomingUpdate>, BotError> {
    let envelope: ApiEnvelope<Vec<RawUpdate>> = serde_json::from_slice(bytes)
        .map_err(|error| BotError::retryable(format!("解析 getUpdates 响应失败：{error}")))?;
    if let Some(error) = envelope_error(&envelope) {
        return Err(error);
    }
    Ok(envelope
        .result
        .unwrap_or_default()
        .into_iter()
        .map(|update| IncomingUpdate {
            update_id: update.update_id,
            message: update.message.and_then(|message| {
                let chat_id = chat_id_string(&message.chat.id)?;
                let text = message.text?;
                let username = message
                    .from
                    .as_ref()
                    .and_then(|from| from.username.clone())
                    .or(message.chat.username);
                let language_code = message.from.and_then(|from| from.language_code);
                Some(IncomingMessage {
                    chat_id,
                    username,
                    language_code,
                    text,
                })
            }),
        })
        .collect())
}

fn parse_send_response(bytes: &[u8]) -> Result<(), BotError> {
    let envelope: ApiEnvelope<Value> = serde_json::from_slice(bytes)
        .map_err(|error| BotError::retryable(format!("解析 sendMessage 响应失败：{error}")))?;
    match envelope_error(&envelope) {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn parse_me_response(bytes: &[u8]) -> Result<BotIdentity, BotError> {
    let envelope: ApiEnvelope<RawMe> = serde_json::from_slice(bytes)
        .map_err(|error| BotError::retryable(format!("解析 getMe 响应失败：{error}")))?;
    if let Some(error) = envelope_error(&envelope) {
        return Err(error);
    }
    let username = envelope
        .result
        .and_then(|me| me.username)
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| BotError::retryable("getMe 没有返回 username"))?;
    Ok(BotIdentity { username })
}

/// 一轮长轮询所需的配置；`PartialEq` 用来判断设置是否真的变了。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotConfig {
    pub token: String,
}

/// 从设置表推导应运行的 Bot 配置；`None` = 当前不应有长轮询任务。
async fn desired_config(state: &AppState) -> Option<BotConfig> {
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) if error.has(settings::USER_BOT_TOKEN_KEY) => {
            tracing::error!(
                keys = ?error.keys,
                "用户 Bot Token 无法解密，停止长轮询"
            );
            return None;
        }
        Err(error) => {
            tracing::warn!(
                keys = ?error.keys,
                "其它秘密无法解密，但用户 Bot Token 可读；Bot 继续运行"
            );
            state.settings.get_or_load(&state.db).await
        }
    };
    if !settings.user_bot_enabled || settings.user_bot_token.is_empty() {
        return None;
    }
    Some(BotConfig {
        token: settings.user_bot_token,
    })
}

/// 解析并缓存 `getMe` 返回的 bot 用户名；已有缓存时直接返回，不联网。
///
/// 供 supervisor（启动时补齐缓存）与 `bind-code` 接口（拼深链）共用。
pub async fn cache_bot_username(state: &AppState, token: &str) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    if let Ok(Some(raw)) =
        repo::settings::get(&state.db.pool, settings::USER_BOT_USERNAME_KEY).await
    {
        if let Ok(name) = settings::normalize_user_bot_username(&raw) {
            if !name.is_empty() {
                // 有指纹且与当前 token 不一致 → 缓存属于旧 Bot，清掉并重新
                // 调 getMe。没有指纹的旧缓存（或管理员手工填写的用户名）
                // 保持原样，避免升级后把现有配置判成过期。
                let stored = repo::settings::get(&state.db.pool, USER_BOT_USERNAME_TOKEN_KEY)
                    .await
                    .ok()
                    .flatten();
                let fresh = stored.as_deref() == Some(token_fingerprint(token).as_str());
                if stored.is_none() || fresh {
                    return Some(name);
                }
                let _ =
                    repo::settings::set(&state.db.pool, settings::USER_BOT_USERNAME_KEY, "").await;
                let _ = repo::settings::set(&state.db.pool, USER_BOT_USERNAME_TOKEN_KEY, "").await;
                state.settings.invalidate();
            }
        }
    }
    let identity = match tokio::time::timeout(
        Duration::from_secs(10),
        state.user_bot_transport.get_me(token),
    )
    .await
    {
        Ok(Ok(identity)) => identity,
        Ok(Err(error)) => {
            tracing::warn!(error = %error, "用户 Bot getMe 失败，暂不缓存用户名");
            return None;
        }
        Err(_) => {
            tracing::warn!("用户 Bot getMe 超时，暂不缓存用户名");
            return None;
        }
    };
    let name = match settings::normalize_user_bot_username(&identity.username) {
        Ok(name) if !name.is_empty() => name,
        _ => {
            tracing::warn!("用户 Bot getMe 返回了非法用户名，忽略");
            return None;
        }
    };
    let stored_name =
        repo::settings::set(&state.db.pool, settings::USER_BOT_USERNAME_KEY, &name).await;
    let stored_fingerprint = repo::settings::set(
        &state.db.pool,
        USER_BOT_USERNAME_TOKEN_KEY,
        &token_fingerprint(token),
    )
    .await;
    if let Err(error) = stored_name.and(stored_fingerprint) {
        tracing::warn!(error = %error, "缓存用户 Bot 用户名失败");
    } else {
        state.settings.invalidate();
    }
    Some(name)
}

struct RunningBot {
    config: BotConfig,
    handle: JoinHandle<()>,
}

/// 用户 Bot 的 update offset 同样按 token 区分：换 token 后必须从 0 开始。
#[derive(Debug, Default)]
struct UpdateCursor {
    token_fingerprint: String,
    offset: i64,
}

impl UpdateCursor {
    fn offset_for(&mut self, token: &str) -> i64 {
        let fingerprint = token_fingerprint(token);
        if self.token_fingerprint != fingerprint {
            self.token_fingerprint = fingerprint;
            self.offset = 0;
        }
        self.offset
    }

    fn advance(&mut self, token: &str, next: i64) {
        if self.token_fingerprint == token_fingerprint(token) {
            self.offset = self.offset.max(next);
        }
    }
}

fn lock_cursor(cursor: &Mutex<UpdateCursor>) -> std::sync::MutexGuard<'_, UpdateCursor> {
    cursor
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl RunningBot {
    async fn stop(mut self) {
        self.handle.abort();
        let _ = (&mut self.handle).await;
    }
}

impl Drop for RunningBot {
    fn drop(&mut self) {
        // supervisor 自己被 abort 时也要带走长轮询任务。
        self.handle.abort();
    }
}

/// 主控启动时调用：起 poll supervisor 与 outbox worker 两条后台任务。
pub fn spawn(state: AppState) -> JoinHandle<()> {
    tokio::spawn(outbox_loop(state.clone(), OUTBOX_TICK));
    spawn_bot(state, CONFIG_REFRESH)
}

/// 只起 poll supervisor；outbox 由 [`spawn`] 单独起。测试用更短的 refresh。
pub(crate) fn spawn_bot(state: AppState, refresh: Duration) -> JoinHandle<()> {
    tokio::spawn(async move {
        let cursor = Arc::new(Mutex::new(UpdateCursor::default()));
        let mut running: Option<RunningBot> = None;
        loop {
            let desired = desired_config(&state).await;
            if let Some(config) = &desired {
                // 用户名只用于拼深链；失败不影响长轮询，下一轮再试。
                cache_bot_username(&state, &config.token).await;
            }
            let changed = match (&running, &desired) {
                (None, None) => false,
                (Some(_), None) | (None, Some(_)) => true,
                (Some(running), Some(desired)) => running.config != *desired,
            };
            if changed {
                if let Some(running) = running.take() {
                    running.stop().await;
                }
                if let Some(config) = desired {
                    let handle =
                        tokio::spawn(poll_loop(state.clone(), config.clone(), cursor.clone()));
                    running = Some(RunningBot { config, handle });
                }
            }
            tokio::time::sleep(refresh).await;
        }
    })
}

async fn poll_loop(state: AppState, config: BotConfig, cursor: Arc<Mutex<UpdateCursor>>) {
    loop {
        let current = lock_cursor(&cursor).offset_for(&config.token);
        match state
            .user_bot_transport
            .get_updates(&config.token, current, POLL_TIMEOUT_SECS)
            .await
        {
            Ok(updates) => {
                for update in updates {
                    // 先推进 offset 再处理：处理失败也不会重复拉同一条更新。
                    lock_cursor(&cursor).advance(&config.token, update.update_id.saturating_add(1));
                    let Some(message) = update.message else {
                        continue;
                    };
                    let Some(reply) = dispatch(&state, &message).await else {
                        // 其它消息忽略：不读库、不回复。
                        continue;
                    };
                    if let Err(error) = state
                        .user_bot_transport
                        .send_message(&config.token, &message.chat_id, &reply)
                        .await
                    {
                        tracing::warn!(error = %error, "用户 Bot sendMessage 失败");
                    }
                }
            }
            Err(error) => {
                tracing::warn!(error = %error, "用户 Bot getUpdates 失败");
                // token 错误 / 网络中断时不要打爆 Telegram API。
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Command {
    Start(Option<String>),
    Stop,
}

/// 解析命令：大小写不敏感，支持群聊里的 `/start@botname`。
///
/// 只认 `/start` 与 `/stop`；其它文本返回 `None`（静默忽略）。
fn parse_command(text: &str) -> Option<Command> {
    let mut parts = text.split_whitespace();
    let raw = parts.next()?;
    let name = raw
        .split_once('@')
        .map(|(name, _)| name)
        .unwrap_or(raw)
        .to_ascii_lowercase();
    match name.as_str() {
        "/start" => Some(Command::Start(
            parts
                .next()
                .map(str::trim)
                .filter(|code| !code.is_empty())
                .map(str::to_string),
        )),
        "/stop" => Some(Command::Stop),
        _ => None,
    }
}

/// 处理一条用户消息；返回 `None` 表示忽略（不回复）。
///
/// 只有绑定/解绑会读写数据库，且永远只操作消息里的 chat。
pub async fn dispatch(state: &AppState, message: &IncomingMessage) -> Option<String> {
    let fallback_locale = Locale::from_tag(message.language_code.as_deref());
    match parse_command(&message.text)? {
        Command::Start(code) => {
            let Some(code) = code else {
                return Some(rules::render_bind_hint(fallback_locale));
            };
            let now = time::now();
            let consumed =
                match repo::user_telegram::consume_bind_code(&state.db.pool, &code, now).await {
                    Ok(consumed) => consumed,
                    Err(error) => {
                        tracing::warn!(error = %error, "消费 Telegram 绑定码失败");
                        return Some(rules::render_bind_invalid(fallback_locale));
                    }
                };
            let Some(consumed) = consumed else {
                return Some(rules::render_bind_invalid(fallback_locale));
            };
            // 面板显式指定的语言优先；否则用 Telegram 用户的语言，最后回落中文。
            let locale = Locale::from_tag(
                consumed
                    .locale
                    .as_deref()
                    .or(message.language_code.as_deref()),
            );
            if let Err(error) = repo::user_telegram::bind(
                &state.db.pool,
                &consumed.user_id,
                &message.chat_id,
                message.username.as_deref(),
                locale.as_str(),
                now,
            )
            .await
            {
                tracing::warn!(error = %error, "绑定 Telegram chat 失败");
                return Some(rules::render_bind_invalid(fallback_locale));
            }
            Some(rules::render_bind_success(locale))
        }
        Command::Stop => {
            let locale = match repo::user_telegram::binding_by_chat(
                &state.db.pool,
                &message.chat_id,
            )
            .await
            {
                Ok(Some(binding)) => Locale::from_tag(Some(&binding.locale)),
                Ok(None) => fallback_locale,
                Err(error) => {
                    tracing::warn!(error = %error, "查询 Telegram 绑定失败");
                    fallback_locale
                }
            };
            match repo::user_telegram::unbind_by_chat(&state.db.pool, &message.chat_id).await {
                Ok(Some(_)) => Some(rules::render_stopped(locale)),
                Ok(None) => Some(rules::render_not_bound(locale)),
                Err(error) => {
                    tracing::warn!(error = %error, "解绑 Telegram chat 失败");
                    Some(rules::render_not_bound(locale))
                }
            }
        }
    }
}

/// 入队一条用户通知；未绑定 / 偏好关闭 / 重复 dedupe 都返回 `false`。
///
/// 写库失败只 warn：通知是旁路，绝不能反过来让登录 / 断流 / 续费扫描失败。
pub async fn enqueue(
    state: &AppState,
    user_id: &str,
    kind: NotificationKind,
    dedupe_key: String,
    payload: Value,
) -> bool {
    match repo::user_telegram::enqueue_for_bound_user(
        &state.db.pool,
        user_id,
        kind.as_str(),
        &dedupe_key,
        &payload.to_string(),
        time::now(),
    )
    .await
    {
        Ok(inserted) => inserted,
        Err(error) => {
            tracing::warn!(
                user_id,
                kind = kind.as_str(),
                error = %error,
                "用户通知入队失败（已忽略）"
            );
            false
        }
    }
}

/// 断流 / 恢复事件入队；正文包含服务器名与原因码。
///
/// 同用户同 business day 同方向（removed / restored）聚合为一条：多台服务器
/// 同时断流时，已有 pending 行的 payload 会把服务器名 / 原因合并进去，而不是
/// 每台服务器各发一条。dedupe key 是用户级的，不再依赖单条 event id；旧队列
/// 行仍用旧 key / 旧 payload 渲染，无需迁移。
pub async fn enqueue_enforcement(state: &AppState, event: &EnforcementEvent) {
    let dedupe_key = rules::enforcement_user_dedupe_key(
        &event.user_id,
        &event.kind,
        &time::business_date(event.created_at),
    );
    let payload = json!({
        "event_kind": event.kind,
        "server_name": event.server_name,
        "server_names": [event.server_name],
        "reason": event.reason,
    });
    match repo::user_telegram::enqueue_or_merge_enforcement(
        &state.db.pool,
        &event.user_id,
        NotificationKind::Enforcement.as_str(),
        &dedupe_key,
        &payload.to_string(),
        time::now(),
    )
    .await
    {
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(
                user_id = %event.user_id,
                kind = event.kind,
                error = %error,
                "用户断流通知聚合入队失败（已忽略）"
            );
        }
    }
}

/// 首次失败后等待的秒数：`30, 60, 120, 240, ...`，上限 6 小时。
pub fn backoff_secs(attempts_after_failure: i64) -> i64 {
    if attempts_after_failure <= 1 {
        return BASE_BACKOFF_SECS;
    }
    let shift = u32::try_from(attempts_after_failure - 1)
        .unwrap_or(u32::MAX)
        .min(16);
    BASE_BACKOFF_SECS
        .saturating_mul(1_i64 << shift)
        .min(MAX_BACKOFF_SECS)
}

/// 从第一次失败到第 [`MAX_ATTEMPTS`] 次失败（判 `failed`）之间的总等待秒数。
///
/// 文档与测试都用它描述「重试窗口」，避免把次数和退避参数分开抄一遍后漂移。
pub fn retry_window_secs() -> i64 {
    (1..MAX_ATTEMPTS).map(backoff_secs).sum()
}

/// 一轮 outbox 投递的统计。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OutboxReport {
    pub sent: usize,
    pub failed: usize,
    pub retried: usize,
}

/// 处理一轮到期的 outbox 行；`now` 由调用方给，测试可精确控制退避时间。
///
/// 未启用 / 没有 token 时什么都不做（行保持 pending，等配置好后继续发）。
pub async fn run_outbox_round(state: &AppState, now: i64) -> OutboxReport {
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) if error.has(settings::USER_BOT_TOKEN_KEY) => {
            tracing::error!(
                keys = ?error.keys,
                "用户 Bot Token 无法解密，暂停 outbox 投递"
            );
            return OutboxReport::default();
        }
        Err(error) => {
            tracing::warn!(
                keys = ?error.keys,
                "其它秘密无法解密，但用户 Bot Token 可读；outbox 继续运行"
            );
            state.settings.get_or_load(&state.db).await
        }
    };
    if !settings.user_bot_enabled || settings.user_bot_token.is_empty() {
        return OutboxReport::default();
    }

    let mut report = OutboxReport::default();
    let rows = match repo::user_telegram::list_due(&state.db.pool, now, OUTBOX_BATCH).await {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(error = %error, "读取通知 outbox 失败");
            return report;
        }
    };

    for row in rows {
        let Some(kind) = NotificationKind::from_name(&row.kind) else {
            tracing::warn!(kind = %row.kind, id = %row.id, "未知的通知类型，标记失败");
            if let Err(error) =
                repo::user_telegram::mark_failed(&state.db.pool, &row.id, row.attempts).await
            {
                tracing::warn!(error = %error, "标记 outbox 失败时出错");
            }
            report.failed += 1;
            continue;
        };
        let binding = match repo::user_telegram::binding(&state.db.pool, &row.user_id).await {
            Ok(Some(binding)) => binding,
            Ok(None) => {
                // 入队后解绑了：没有投递目标，直接判失败，避免永久 pending。
                tracing::warn!(id = %row.id, user_id = %row.user_id, "通知目标已解绑，标记失败");
                if let Err(error) =
                    repo::user_telegram::mark_failed(&state.db.pool, &row.id, row.attempts).await
                {
                    tracing::warn!(error = %error, "标记 outbox 失败时出错");
                }
                report.failed += 1;
                continue;
            }
            Err(error) => {
                tracing::warn!(error = %error, "读取通知绑定失败");
                report.retried += 1;
                continue;
            }
        };
        let enabled = match repo::user_telegram::pref_enabled(
            &state.db.pool,
            &row.user_id,
            kind.as_str(),
            kind.default_enabled(),
        )
        .await
        {
            Ok(enabled) => enabled,
            Err(error) => {
                tracing::warn!(error = %error, "读取通知偏好失败，按默认值处理");
                kind.default_enabled()
            }
        };
        if !enabled {
            // 用户已关闭：不发送，但也算处理完，不能留在 pending 里反复扫。
            if let Err(error) = repo::user_telegram::mark_sent(&state.db.pool, &row.id, now).await {
                tracing::warn!(error = %error, "跳过 outbox 行时出错");
            }
            report.sent += 1;
            continue;
        }
        let payload: Value = match serde_json::from_str(&row.payload_json) {
            Ok(payload) => payload,
            Err(error) => {
                tracing::warn!(id = %row.id, error = %error, "通知 payload 不是合法 JSON，标记失败");
                if let Err(error) =
                    repo::user_telegram::mark_failed(&state.db.pool, &row.id, row.attempts).await
                {
                    tracing::warn!(error = %error, "标记 outbox 失败时出错");
                }
                report.failed += 1;
                continue;
            }
        };
        let locale = Locale::from_tag(Some(&binding.locale));
        let text = rules::render_notification(kind, locale, &payload);
        if text.is_empty() {
            if let Err(error) =
                repo::user_telegram::mark_failed(&state.db.pool, &row.id, row.attempts).await
            {
                tracing::warn!(error = %error, "标记 outbox 失败时出错");
            }
            report.failed += 1;
            continue;
        }

        match state
            .user_bot_transport
            .send_message(&settings.user_bot_token, &binding.chat_id, &text)
            .await
        {
            Ok(()) => {
                if let Err(error) =
                    repo::user_telegram::mark_sent(&state.db.pool, &row.id, now).await
                {
                    tracing::warn!(error = %error, "标记 outbox 已发送时出错");
                }
                report.sent += 1;
            }
            Err(error) => {
                let attempts = row.attempts.saturating_add(1);
                if error.gone {
                    tracing::warn!(
                        id = %row.id,
                        user_id = %row.user_id,
                        error = %error,
                        "Telegram 判定 chat 不存在，解绑并标记失败"
                    );
                    if let Err(error) =
                        repo::user_telegram::unbind(&state.db.pool, &row.user_id).await
                    {
                        tracing::warn!(error = %error, "解绑失效 chat 失败");
                    }
                    if let Err(error) =
                        repo::user_telegram::mark_failed(&state.db.pool, &row.id, attempts).await
                    {
                        tracing::warn!(error = %error, "标记 outbox 失败时出错");
                    }
                    report.failed += 1;
                } else if attempts >= MAX_ATTEMPTS {
                    tracing::warn!(
                        id = %row.id,
                        attempts,
                        error = %error,
                        "通知重试次数用尽，标记失败"
                    );
                    if let Err(error) =
                        repo::user_telegram::mark_failed(&state.db.pool, &row.id, attempts).await
                    {
                        tracing::warn!(error = %error, "标记 outbox 失败时出错");
                    }
                    report.failed += 1;
                } else {
                    let next = now.saturating_add(backoff_secs(attempts));
                    tracing::warn!(
                        id = %row.id,
                        attempts,
                        next_attempt_at = next,
                        error = %error,
                        "通知发送失败，稍后重试"
                    );
                    if let Err(error) =
                        repo::user_telegram::mark_retry(&state.db.pool, &row.id, attempts, next)
                            .await
                    {
                        tracing::warn!(error = %error, "写入 outbox 重试时间失败");
                    }
                    report.retried += 1;
                }
            }
        }
    }
    report
}

async fn outbox_loop(state: AppState, tick: Duration) {
    tracing::info!(
        max_attempts = MAX_ATTEMPTS,
        window_secs = retry_window_secs(),
        "用户通知 outbox 重试策略"
    );
    let mut ticker = tokio::time::interval(tick);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let report = run_outbox_round(&state, time::now()).await;
        if report != OutboxReport::default() {
            tracing::debug!(
                sent = report.sent,
                failed = report.failed,
                retried = report.retried,
                "用户通知 outbox 一轮完成"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use pierwave_domain::models::Package;
    use pierwave_domain::Db;

    use pierwave_domain::repo::{
        packages as packages_repo, user_packages as user_packages_repo, users as users_repo,
    };

    const TOKEN: &str = "123456:USER-BOT";
    const CHAT: &str = "-1001234567890";

    #[derive(Default)]
    struct FakeTransport {
        queued: Mutex<VecDeque<Vec<IncomingUpdate>>>,
        sent: Mutex<Vec<(String, String)>>,
        failures: Mutex<VecDeque<BotError>>,
        identity: Mutex<Option<String>>,
        polls: AtomicUsize,
    }

    impl FakeTransport {
        fn push(&self, updates: Vec<IncomingUpdate>) {
            self.queued
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push_back(updates);
        }

        fn fail_next(&self, error: BotError) {
            self.failures
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push_back(error);
        }

        fn sent(&self) -> Vec<(String, String)> {
            self.sent
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }

        fn polls(&self) -> usize {
            self.polls.load(Ordering::Relaxed)
        }
    }

    impl UserBotTransport for FakeTransport {
        fn get_updates<'a>(
            &'a self,
            _token: &'a str,
            _offset: i64,
            _timeout_secs: u64,
        ) -> BotFuture<'a, Vec<IncomingUpdate>> {
            Box::pin(async move {
                self.polls.fetch_add(1, Ordering::Relaxed);
                let next = self
                    .queued
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .pop_front();
                match next {
                    Some(updates) => Ok(updates),
                    None => {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        Ok(Vec::new())
                    }
                }
            })
        }

        fn send_message<'a>(
            &'a self,
            _token: &'a str,
            chat_id: &'a str,
            text: &'a str,
        ) -> BotFuture<'a, ()> {
            Box::pin(async move {
                let failure = self
                    .failures
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .pop_front();
                if let Some(error) = failure {
                    return Err(error);
                }
                self.sent
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push((chat_id.to_string(), text.to_string()));
                Ok(())
            })
        }

        fn get_me<'a>(&'a self, _token: &'a str) -> BotFuture<'a, BotIdentity> {
            Box::pin(async move {
                self.identity
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone()
                    .map(|username| BotIdentity { username })
                    .ok_or_else(|| BotError::retryable("模拟 getMe 失败"))
            })
        }
    }

    async fn setup() -> (AppState, Arc<FakeTransport>, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let mut state = AppState::new(db, "web/dist");
        let transport = Arc::new(FakeTransport::default());
        state.user_bot_transport = transport.clone();
        let user = users_repo::create(
            &state.db.pool,
            users_repo::NewUser {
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
        (state, transport, user.id)
    }

    async fn configure_bot(state: &AppState) {
        repo::settings::set(&state.db.pool, settings::USER_BOT_TOKEN_KEY, TOKEN)
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, settings::USER_BOT_ENABLED_KEY, "1")
            .await
            .unwrap();
    }

    fn message(chat: &str, text: &str, language: Option<&str>) -> IncomingMessage {
        IncomingMessage {
            chat_id: chat.into(),
            username: Some("alice".into()),
            language_code: language.map(str::to_string),
            text: text.into(),
        }
    }

    async fn enqueue_renewal(state: &AppState, user_id: &str, dedupe: &str) {
        repo::user_telegram::enqueue_for_bound_user(
            &state.db.pool,
            user_id,
            "renewal",
            dedupe,
            &json!({"package_name": "月卡", "days_left": 3, "expires_on": "2026-12-08"})
                .to_string(),
            100,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn start_consumes_the_code_once_and_binds_the_chat() {
        let (state, transport, user_id) = setup().await;
        let code = "code-1";
        repo::user_telegram::create_bind_code(
            &state.db.pool,
            code,
            &user_id,
            Some("en"),
            time::now(),
            time::now() + 600,
        )
        .await
        .unwrap();

        let reply = dispatch(&state, &message(CHAT, "/start code-1", Some("zh-hans")))
            .await
            .expect("合法 code 必须回复");
        assert!(reply.contains("Bound successfully"), "{reply}");
        let binding = repo::user_telegram::binding(&state.db.pool, &user_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(binding.chat_id, CHAT);
        assert_eq!(binding.locale, "en", "面板指定的语言优先");
        assert_eq!(binding.username.as_deref(), Some("alice"));

        let again = dispatch(&state, &message(CHAT, "/start code-1", Some("en")))
            .await
            .unwrap();
        assert!(again.contains("invalid or expired"), "{again}");
        assert_eq!(
            transport.sent().len(),
            0,
            "dispatch 本身不发送，由 poll loop 发送"
        );
    }

    #[tokio::test]
    async fn start_without_code_and_unknown_messages_behave_differently() {
        let (state, _transport, _user_id) = setup().await;
        let hint = dispatch(&state, &message(CHAT, "/start", Some("en")))
            .await
            .unwrap();
        assert!(hint.contains("/start <code>"), "{hint}");

        assert!(
            dispatch(&state, &message(CHAT, "hello", None))
                .await
                .is_none(),
            "其它消息必须忽略"
        );
        assert!(
            dispatch(&state, &message(CHAT, "/help", None))
                .await
                .is_none(),
            "用户 Bot 不提供管理员命令"
        );
    }

    #[tokio::test]
    async fn stop_unbinds_only_the_message_chat() {
        let (state, _transport, user_id) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, Some("alice"), "zh-CN", 10)
            .await
            .unwrap();
        let reply = dispatch(&state, &message(CHAT, "/stop", None))
            .await
            .unwrap();
        assert!(reply.contains("已停止"), "{reply}");
        assert!(repo::user_telegram::binding(&state.db.pool, &user_id)
            .await
            .unwrap()
            .is_none());

        // 再发一次 /stop：不再访问任何用户数据，只回「未绑定」。
        let again = dispatch(&state, &message(CHAT, "/stop", None))
            .await
            .unwrap();
        assert!(again.contains("未绑定"), "{again}");
    }

    #[tokio::test]
    async fn poll_worker_dispatches_a_fake_update_without_network() {
        let (state, transport, user_id) = setup().await;
        configure_bot(&state).await;
        let code = "poll-code";
        repo::user_telegram::create_bind_code(
            &state.db.pool,
            code,
            &user_id,
            None,
            time::now(),
            time::now() + 600,
        )
        .await
        .unwrap();
        transport.push(vec![IncomingUpdate {
            update_id: 7,
            message: Some(message(CHAT, "/start poll-code", Some("en-US"))),
        }]);

        let handle = spawn_bot(state.clone(), Duration::from_millis(10));
        for _ in 0..300 {
            if !transport.sent().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        handle.abort();
        let sent = transport.sent();
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].0, CHAT);
        assert!(sent[0].1.contains("Bound successfully"), "{sent:?}");
        let binding = repo::user_telegram::binding(&state.db.pool, &user_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(binding.locale, "en");
        assert!(transport.polls() >= 1);
    }

    #[tokio::test]
    async fn disabled_or_missing_token_does_not_start_polling() {
        let (state, _transport, _user_id) = setup().await;
        assert!(desired_config(&state).await.is_none());
        repo::settings::set(&state.db.pool, settings::USER_BOT_ENABLED_KEY, "1")
            .await
            .unwrap();
        assert!(desired_config(&state).await.is_none(), "缺 token 不应启动");
        configure_bot(&state).await;
        assert_eq!(desired_config(&state).await.unwrap().token, TOKEN);
    }

    #[tokio::test]
    async fn get_me_username_is_cached_for_deep_links() {
        let (state, transport, _user_id) = setup().await;
        *transport
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some("@PierWaveUserBot".into());
        let name = cache_bot_username(&state, TOKEN).await.unwrap();
        assert_eq!(name, "PierWaveUserBot");
        assert_eq!(
            repo::settings::get(&state.db.pool, settings::USER_BOT_USERNAME_KEY)
                .await
                .unwrap()
                .as_deref(),
            Some("PierWaveUserBot")
        );
        // 第二次走缓存，不再调 getMe。
        let again = cache_bot_username(&state, TOKEN).await.unwrap();
        assert_eq!(again, "PierWaveUserBot");
    }

    #[tokio::test]
    async fn changing_the_user_bot_token_invalidates_the_username_cache() {
        let (state, transport, _user_id) = setup().await;
        *transport
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some("@OldUserBot".into());
        assert_eq!(
            cache_bot_username(&state, TOKEN).await.as_deref(),
            Some("OldUserBot")
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, settings::USER_BOT_USERNAME_KEY)
                .await
                .unwrap()
                .as_deref(),
            Some("OldUserBot")
        );

        // 只换 Token：缓存指纹不匹配，必须重新 getMe，不能继续把深链指向旧 Bot。
        *transport
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some("@NewUserBot".into());
        assert_eq!(
            cache_bot_username(&state, "987654:NEW-token")
                .await
                .as_deref(),
            Some("NewUserBot")
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, settings::USER_BOT_USERNAME_KEY)
                .await
                .unwrap()
                .as_deref(),
            Some("NewUserBot")
        );

        // 同一 Token 再取走缓存，不再依赖 getMe 的返回值。
        *transport
            .identity
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some("@ShouldNotBeUsed".into());
        assert_eq!(
            cache_bot_username(&state, "987654:NEW-token")
                .await
                .as_deref(),
            Some("NewUserBot")
        );
    }

    #[tokio::test]
    async fn outbox_sends_a_localized_message_and_marks_it_sent() {
        let (state, transport, user_id) = setup().await;
        configure_bot(&state).await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        enqueue_renewal(&state, &user_id, "d1").await;

        let report = run_outbox_round(&state, 100).await;
        assert_eq!(
            report,
            OutboxReport {
                sent: 1,
                failed: 0,
                retried: 0
            }
        );
        let sent = transport.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, CHAT);
        assert!(sent[0].1.contains("月卡"), "{}", sent[0].1);
        assert!(sent[0].1.contains("3 天"), "{}", sent[0].1);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap();
        assert_eq!(rows[0].status, "sent");
        assert_eq!(rows[0].sent_at, Some(100));
    }

    #[tokio::test]
    async fn outbox_retries_with_exponential_backoff_then_fails_after_max_attempts() {
        let (state, transport, user_id) = setup().await;
        configure_bot(&state).await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        enqueue_renewal(&state, &user_id, "d1").await;
        for _ in 0..MAX_ATTEMPTS {
            transport.fail_next(BotError::retryable("network down"));
        }

        let mut now = 100;
        let report = run_outbox_round(&state, now).await;
        assert_eq!(report.retried, 1);
        let row = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(row.status, "pending");
        assert_eq!(row.attempts, 1);
        assert_eq!(row.next_attempt_at, now + 30);

        // 未到 next_attempt_at：不取、不发送。
        assert_eq!(
            run_outbox_round(&state, now + 29).await,
            OutboxReport::default()
        );
        now = row.next_attempt_at;
        run_outbox_round(&state, now).await;
        let mut row = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(row.attempts, 2);
        assert_eq!(row.next_attempt_at, now + 60);

        for expected_attempt in 3..=MAX_ATTEMPTS {
            now = row.next_attempt_at;
            run_outbox_round(&state, now).await;
            row = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
                .await
                .unwrap()
                .remove(0);
            assert_eq!(row.attempts, expected_attempt);
            if expected_attempt == MAX_ATTEMPTS {
                assert_eq!(row.status, "failed");
            } else {
                assert_eq!(row.status, "pending");
            }
        }
        assert_eq!(transport.sent().len(), 0);
    }

    #[tokio::test]
    async fn chat_gone_unbinds_and_marks_failed() {
        let (state, transport, user_id) = setup().await;
        configure_bot(&state).await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        enqueue_renewal(&state, &user_id, "d1").await;
        transport.fail_next(BotError::gone("Forbidden: bot was blocked by the user"));

        let report = run_outbox_round(&state, 100).await;
        assert_eq!(report.failed, 1);
        assert!(repo::user_telegram::binding(&state.db.pool, &user_id)
            .await
            .unwrap()
            .is_none());
        let row = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(row.status, "failed");
        assert_eq!(row.attempts, 1);
        assert_eq!(run_outbox_round(&state, 200).await.sent, 0, "不应再投递");
    }

    #[tokio::test]
    async fn preference_off_enqueues_but_never_sends() {
        let (state, transport, user_id) = setup().await;
        configure_bot(&state).await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        // leak 默认关闭：事件仍会入队（按天去重），但 outbox 不会真的发送。
        assert!(
            enqueue(
                &state,
                &user_id,
                NotificationKind::Leak,
                "leak:d1".into(),
                json!({"distinct_ips": 3}),
            )
            .await
        );
        let report = run_outbox_round(&state, time::now()).await;
        assert_eq!(report.sent, 1);
        assert!(transport.sent().is_empty(), "偏好关闭时不能发消息");
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, "sent", "跳过也必须离开 pending");

        // 开启后新的 dedupe 事件正常发送。
        repo::user_telegram::set_pref(&state.db.pool, &user_id, "leak", true)
            .await
            .unwrap();
        assert!(
            enqueue(
                &state,
                &user_id,
                NotificationKind::Leak,
                "leak:d2".into(),
                json!({"distinct_ips": 3}),
            )
            .await
        );
        assert_eq!(run_outbox_round(&state, time::now()).await.sent, 1);
        assert_eq!(transport.sent().len(), 1);
    }

    #[tokio::test]
    async fn enforcement_event_payload_contains_server_and_reason() {
        let (state, _transport, user_id) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        let event = EnforcementEvent {
            id: "event-1".into(),
            kind: "removed".into(),
            user_id: user_id.clone(),
            username: "alice".into(),
            server_id: "server-1".into(),
            server_name: "hk-1".into(),
            reason: "expired".into(),
            message: "removed".into(),
            created_at: 100,
        };
        enqueue_enforcement(&state, &event).await;
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        let payload: Value = serde_json::from_str(&rows[0].payload_json).unwrap();
        assert_eq!(payload["server_name"], "hk-1");
        assert_eq!(payload["reason"], "expired");
        assert_eq!(payload["event_kind"], "removed");

        // 同一事件重复入队不会产生第二条。
        enqueue_enforcement(&state, &event).await;
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    /// C4：同用户同 business day 多台服务器的断流 / 恢复各聚合成一条，
    /// 不同用户互不影响；旧队列行仍按单服务器 payload 兼容。
    #[tokio::test]
    async fn enforcement_notifications_aggregate_per_user_and_business_day() {
        let (state, _transport, alice) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &alice, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        let make_event =
            |id: &str, server: &str, kind: &str, reason: &str, created_at: i64| EnforcementEvent {
                id: id.into(),
                kind: kind.into(),
                user_id: alice.clone(),
                username: "alice".into(),
                server_id: format!("server-{server}"),
                server_name: server.into(),
                reason: reason.into(),
                message: "message".into(),
                created_at,
            };

        // 同一天 3 台服务器断流：只入一条，payload 列出 3 台并合并原因。
        enqueue_enforcement(&state, &make_event("e1", "hk-1", "removed", "expired", 100)).await;
        enqueue_enforcement(&state, &make_event("e2", "jp-1", "removed", "expired", 101)).await;
        enqueue_enforcement(
            &state,
            &make_event("e3", "us-1", "removed", "exhausted", 102),
        )
        .await;
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "同用户 3 台只允许一条 outbox");
        assert_eq!(
            rows[0].dedupe_key,
            rules::enforcement_user_dedupe_key(&alice, "removed", &time::business_date(100)),
            "dedupe key 必须是用户 + 方向 + business day 粒度"
        );
        let payload: Value = serde_json::from_str(&rows[0].payload_json).unwrap();
        let names = payload["server_names"].as_array().unwrap();
        assert_eq!(names.len(), 3, "{payload}");
        for expected in ["hk-1", "jp-1", "us-1"] {
            assert!(names.iter().any(|name| name == expected), "{payload}");
        }
        assert_eq!(payload["reason"], "expired,exhausted", "{payload}");

        // 恢复方向与断流分开聚合：两台服务器恢复也只入一条。
        enqueue_enforcement(
            &state,
            &make_event("e4", "hk-1", "restored", "recovered", 103),
        )
        .await;
        enqueue_enforcement(
            &state,
            &make_event("e5", "jp-1", "restored", "recovered", 104),
        )
        .await;
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 2, "removed 与 restored 各一条：{rows:?}");

        // 不同用户各自一条，不共用去重键。
        let bob = users_repo::create(
            &state.db.pool,
            users_repo::NewUser {
                username: "bob-enforcement".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id;
        repo::user_telegram::bind(&state.db.pool, &bob, "-1009999999999", None, "en", 1)
            .await
            .unwrap();
        let mut bob_event = make_event("e6", "hk-2", "removed", "expired", 105);
        bob_event.user_id = bob.clone();
        bob_event.username = "bob-enforcement".into();
        enqueue_enforcement(&state, &bob_event).await;
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &bob, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice, 10)
                .await
                .unwrap()
                .len(),
            2,
            "bob 的通知不能占用 alice 的去重键"
        );
    }

    /// 同一天「断流 → 恢复 → 再断流」必须产生第二次断流通知（旧 key 只有
    /// user+kind+business day，会把第二次吞掉），但同一段断流仍只通知一次。
    #[tokio::test]
    async fn enforcement_notifications_repeat_after_restore_and_still_aggregate() {
        let (state, _transport, alice) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &alice, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        let make_event = |id: &str, server: &str, kind: &str, created_at: i64| EnforcementEvent {
            id: id.into(),
            kind: kind.into(),
            user_id: alice.clone(),
            username: "alice".into(),
            server_id: format!("server-{server}"),
            server_name: server.into(),
            reason: if kind == "removed" {
                "expired"
            } else {
                "recovered"
            }
            .into(),
            message: "message".into(),
            created_at,
        };
        let count = || async {
            repo::user_telegram::list_outbox(&state.db.pool, &alice, 20)
                .await
                .unwrap()
                .len()
        };

        // 第一段断流：两台服务器聚合为一条。
        enqueue_enforcement(&state, &make_event("e1", "hk-1", "removed", 100)).await;
        enqueue_enforcement(&state, &make_event("e2", "jp-1", "removed", 101)).await;
        assert_eq!(count().await, 1);

        // 恢复：也是一条。
        enqueue_enforcement(&state, &make_event("e3", "hk-1", "restored", 102)).await;
        enqueue_enforcement(&state, &make_event("e4", "jp-1", "restored", 103)).await;
        assert_eq!(count().await, 2);

        // 同一天第二次断流：必须是新的一条，不能被白天的旧 key 吃掉。
        enqueue_enforcement(&state, &make_event("e5", "hk-1", "removed", 104)).await;
        assert_eq!(count().await, 3, "恢复后再次断流必须产生第二次断流通知");
        // 同一段第二次断流的其它服务器仍聚合进同一条。
        enqueue_enforcement(&state, &make_event("e6", "jp-1", "removed", 105)).await;
        assert_eq!(count().await, 3);
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice, 20)
            .await
            .unwrap();
        let second_removed = rows.iter().find(|row| {
            let payload: Value = serde_json::from_str(&row.payload_json).unwrap();
            payload["event_kind"] == "removed"
                && payload["server_names"]
                    .as_array()
                    .is_some_and(|names| names.len() == 2)
        });
        assert!(
            second_removed.is_some(),
            "第二段断流应聚合两台服务器：{rows:?}"
        );

        // 同一事件重复入队不会新增行。
        enqueue_enforcement(&state, &make_event("e5", "hk-1", "removed", 104)).await;
        assert_eq!(count().await, 3, "同一次断流不能重复通知");

        // 恢复通知也按代次对应：第二段断流后的恢复仍是新的一条。
        enqueue_enforcement(&state, &make_event("e7", "hk-1", "restored", 106)).await;
        assert_eq!(count().await, 4, "第二次恢复必须也是新的一条");
    }

    /// 旧队列 key（无代次后缀）仍兼容：同一天同一方向的旧行会照旧去重。
    #[tokio::test]
    async fn legacy_enforcement_dedupe_key_still_dedupes() {
        let (state, _transport, alice) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &alice, CHAT, None, "zh-CN", 1)
            .await
            .unwrap();
        let legacy_key =
            rules::enforcement_user_dedupe_key(&alice, "removed", &time::business_date(100));
        let inserted = repo::user_telegram::enqueue_for_bound_user(
            &state.db.pool,
            &alice,
            "enforcement",
            &legacy_key,
            &json!({
                "event_kind": "removed",
                "server_name": "old-server",
                "reason": "expired",
            })
            .to_string(),
            100,
        )
        .await
        .unwrap();
        assert!(inserted);
        enqueue_enforcement(
            &state,
            &EnforcementEvent {
                id: "legacy-1".into(),
                kind: "removed".into(),
                user_id: alice.clone(),
                username: "alice".into(),
                server_id: "server-1".into(),
                server_name: "hk-1".into(),
                reason: "expired".into(),
                message: "message".into(),
                created_at: 100,
            },
        )
        .await;
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice, 20)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "旧 key 行仍然参与去重");
        assert_eq!(rows[0].dedupe_key, legacy_key);
    }

    /// 续费提醒的端到端入队：绑定用户 + 3 天后到期的实例 → 一条 renewal。
    #[tokio::test]
    async fn renewal_event_payload_has_package_days_and_no_url() {
        let (state, _transport, user_id) = setup().await;
        repo::user_telegram::bind(&state.db.pool, &user_id, CHAT, None, "en", 1)
            .await
            .unwrap();
        let package: Package = packages_repo::create(
            &state.db.pool,
            packages_repo::NewPackage {
                name: "Monthly".into(),
                quota_bytes: None,
                period_days: Some(30),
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
        let expires_at = time::now() + 3 * 24 * 3600;
        user_packages_repo::create(
            &state.db.pool,
            &user_id,
            user_packages_repo::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: Some(expires_at),
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap();
        let expiring = repo::user_packages::list_expiring(
            &state.db.pool,
            time::now(),
            time::now() + 7 * 24 * 3600,
        )
        .await
        .unwrap();
        assert_eq!(expiring.len(), 1);
        let days = rules::days_left(expiring[0].expires_at, time::now());
        assert_eq!(days, 3);
        let threshold = rules::renewal_threshold(days).unwrap();
        assert_eq!(threshold, 3);
        assert!(
            enqueue(
                &state,
                &user_id,
                NotificationKind::Renewal,
                rules::renewal_dedupe_key(&user_id, &expiring[0].instance_id, threshold),
                json!({
                    "package_name": expiring[0].package_name,
                    "days_left": days,
                    "expires_on": time::business_date(expiring[0].expires_at),
                }),
            )
            .await
        );
        let rows = repo::user_telegram::list_outbox(&state.db.pool, &user_id, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, "renewal");
        assert!(rows[0].payload_json.contains("Monthly"));
        assert!(!rows[0].payload_json.contains("http"));
    }

    #[test]
    fn backoff_is_exponential_and_capped() {
        assert_eq!(backoff_secs(1), 30);
        assert_eq!(backoff_secs(2), 60);
        assert_eq!(backoff_secs(3), 120);
        assert_eq!(backoff_secs(4), 240);
        assert_eq!(backoff_secs(5), 480);
        assert_eq!(backoff_secs(16), MAX_BACKOFF_SECS);
        assert_eq!(backoff_secs(100), MAX_BACKOFF_SECS);
    }

    /// 重试窗口必须明显长于旧的 ~7.5 分钟，且次数/窗口有单一事实来源。
    #[test]
    fn retry_window_is_at_least_half_a_day() {
        let window = retry_window_secs();
        assert_eq!(window, 52_290, "12 次 × 上述退避的总窗口");
        assert!(window >= 12 * 3_600, "窗口 {window} 秒不足 12 小时");
    }

    #[test]
    fn token_stays_out_of_argv_and_is_only_in_stdin_configs() {
        let updates = crate::telegram_bot::build_get_updates_config(TOKEN, 7, POLL_TIMEOUT_SECS);
        assert!(updates.contains(TOKEN));
        let send = crate::telegram_bot::build_send_message_config(TOKEN, CHAT, "hi");
        assert!(send.contains(TOKEN));
        let me = build_get_me_config(TOKEN);
        assert!(me.contains(TOKEN));
        assert!(
            !crate::telegram_bot::CURL_ARGS
                .iter()
                .any(|arg| arg.contains(TOKEN)),
            "token 不能出现在 argv"
        );
    }

    /// 400 / 403 必须来自 Telegram JSON 的 `error_code`；curl 超时文本虽然
    /// 含 `" 400"`，也不能解绑 chat（旧实现的误判来源）。
    #[test]
    fn only_json_error_code_400_or_403_is_gone() {
        assert!(http_status_is_gone(
            br#"{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}"#
        ));
        assert!(http_status_is_gone(
            br#"{"ok":false,"error_code":403,"description":"Forbidden: bot was blocked by the user"}"#
        ));
        assert!(
            !http_status_is_gone(
                b"curl: (28) Operation timed out after 40001 milliseconds with 0 bytes received"
            ),
            "超时文本不能当成 chat 失效"
        );
        assert!(!http_status_is_gone(
            br#"{"ok":false,"error_code":401,"description":"Unauthorized"}"#
        ));
        assert!(!http_status_is_gone(b""), "空 body 必须重试");
        assert!(!http_status_is_gone(b"not json"), "非 JSON 必须重试");
    }

    #[test]
    fn updates_response_parses_username_language_and_non_text_updates() {
        let raw = br#"{
            "ok": true,
            "result": [
                {"update_id": 10, "message": {
                    "chat": {"id": -100123, "username": "channel"},
                    "from": {"username": "alice", "language_code": "en-US"},
                    "text": "/start abc"
                }},
                {"update_id": 11, "message": {"chat": {"id": 42}}},
                {"update_id": 12}
            ]
        }"#;
        let updates = parse_updates_response(raw).unwrap();
        assert_eq!(updates.len(), 3);
        assert_eq!(
            updates[0].message,
            Some(IncomingMessage {
                chat_id: "-100123".into(),
                username: Some("alice".into()),
                language_code: Some("en-US".into()),
                text: "/start abc".into(),
            })
        );
        assert!(updates[1].message.is_none());
        assert!(updates[2].message.is_none());

        let forbidden = br#"{"ok": false, "error_code": 403, "description": "Forbidden: bot was blocked by the user"}"#;
        let error = parse_updates_response(forbidden).unwrap_err();
        assert!(error.gone);

        let failed = br#"{"ok": false, "description": "Unauthorized"}"#;
        assert!(!parse_updates_response(failed).unwrap_err().gone);
    }

    #[test]
    fn get_me_response_requires_a_username() {
        let ok = br#"{"ok": true, "result": {"id": 1, "username": "PierWaveUserBot"}}"#;
        assert_eq!(
            parse_me_response(ok).unwrap(),
            BotIdentity {
                username: "PierWaveUserBot".into()
            }
        );
        let missing = br#"{"ok": true, "result": {"id": 1}}"#;
        assert!(parse_me_response(missing).is_err());
        let rejected = br#"{"ok": false, "error_code": 401, "description": "Unauthorized"}"#;
        let error = parse_me_response(rejected).unwrap_err();
        assert!(!error.gone, "401 是 token 问题，不应解绑 chat");
    }

    #[test]
    fn command_parsing_only_recognises_start_and_stop() {
        assert_eq!(
            parse_command("/start abc"),
            Some(Command::Start(Some("abc".into())))
        );
        assert_eq!(parse_command("/start"), Some(Command::Start(None)));
        assert_eq!(
            parse_command("/START@PierWaveBot abc"),
            Some(Command::Start(Some("abc".into())))
        );
        assert_eq!(parse_command("/stop"), Some(Command::Stop));
        assert_eq!(parse_command("/help"), None);
        assert_eq!(parse_command("hello"), None);
        assert_eq!(parse_command(""), None);
    }
}
