//! 异地备份（WebDAV）：把一致性快照 gzip +（默认）AES-256-GCM 加密后，
//! 按保留策略上传到远端；上传产物与下载导出完全一致，绝不单独上传明文。
//!
//! 职责边界：
//! * 生成备份 → `crate::routes::backup::create_backup_archive`（与下载共用）；
//! * 远端读写 → [`crate::webdav`]；
//! * 「哪些文件算本产品的、该删哪几份」→ `pierwave_domain::remote_backup`；
//! * 本模块只负责流程编排、重试/退避、状态落库与失败告警。
//!
//! 并发：进程内 [`crate::state::RemoteBackupRuntime`] 的互斥锁保证同一时刻
//! 只有一次上传（定时任务与「立即备份」互斥）。拿不到锁返回 [`RunError::Busy`]，
//! 不排队——排队只会在按钮上堆出一串迟到的上传。

use sqlx::SqlitePool;

use pierwave_domain::remote_backup::{self, RemoteFile};
use pierwave_domain::{repo, time};

use crate::alerts::AlertKind;
use crate::error::AppError;
use crate::routes::backup;
use crate::routes::settings::{self, Settings};
use crate::state::AppState;
use crate::webdav::WebDavClient;

/// 最近一次**成功**上传的 Unix 秒（内部键，不在设置白名单里）。
pub const LAST_SUCCESS_KEY: &str = "backup_webdav_last_success_at";
/// 最近一次**失败**上传的 Unix 秒。
pub const LAST_FAILURE_KEY: &str = "backup_webdav_last_failure_at";
/// 最近一次失败原因（已对密码打码）。
pub const LAST_ERROR_KEY: &str = "backup_webdav_last_error";
/// 最近一次尝试的 Unix 秒；调度器用它判断是否到间隔。
pub const LAST_ATTEMPT_KEY: &str = "backup_webdav_last_attempt_at";
/// 连续失败次数（成功归零）；调度器据此缩短失败后的重试等待。
pub const CONSECUTIVE_FAILURES_KEY: &str = "backup_webdav_consecutive_failures";

/// 异地备份失败后的重试退避（秒）：1m → 5m → 15m → 1h → 6h，之后保持 6h。
/// 成功（或新的成功备份）归零；实际等待不超过用户配置的备份间隔。
pub const REMOTE_BACKUP_RETRY_BACKOFF_SECS: [i64; 5] = [60, 300, 900, 3600, 21_600];

/// 连续失败 `failures` 次后、下一次调度重试前的等待秒数。
pub fn failure_retry_backoff_secs(failures: u32) -> i64 {
    if failures == 0 {
        return 0;
    }
    REMOTE_BACKUP_RETRY_BACKOFF_SECS
        [(failures as usize - 1).min(REMOTE_BACKUP_RETRY_BACKOFF_SECS.len() - 1)]
}

/// 一次上传的触发来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    Schedule,
    Manual,
}

/// 远端备份的持久化状态（不含密码等配置）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteBackupMeta {
    pub last_success_at: Option<i64>,
    pub last_failure_at: Option<i64>,
    pub last_error: String,
    pub last_attempt_at: Option<i64>,
    /// 连续失败次数；0 表示最近一次尝试成功（或还没试过）。
    pub consecutive_failures: u32,
}

/// 一次成功上传的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadOutcome {
    pub file_name: String,
    pub bytes: u64,
    pub uploaded_at: i64,
    pub deleted: Vec<String>,
    pub files: Vec<RemoteFile>,
}

/// 上传失败的原因；路由层把它映射成稳定的错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunError {
    /// 已有上传在进行。
    Busy,
    /// 没有配置地址或密码。
    NotConfigured(&'static str),
    /// 秘密设置（WebDAV 密码、Token 等）解不开：不是「未配置」，不能用 502 误导。
    Secret(settings::SecretError),
    /// 数据库超过导出/异地备份上限：与导出路径同一个 400 错误码，不是传输失败。
    TooLarge {
        db_bytes: u64,
        max_bytes: u64,
        message: String,
    },
    /// 生成本地备份或远端写入失败（消息已对密码打码）。
    Failed(String),
}

impl RunError {
    pub fn into_app_error(self) -> AppError {
        match self {
            RunError::Busy => AppError::conflict(
                "backup.remote_busy",
                None,
                "已有备份正在上传，请稍后重试 / An upload is already running",
            ),
            RunError::NotConfigured(message) => AppError::coded(
                "backup.remote_not_configured",
                None,
                format!("{message} / WebDAV backup is not configured"),
            ),
            RunError::Secret(error) => AppError::coded(
                "settings.secret_decrypt_failed",
                Some(serde_json::json!({ "keys": error.keys })),
                error.message,
            ),
            // 超限是「请求前置条件不满足」，与导出路径统一成 400；只有真正的
            // 传输/认证/磁盘失败才走下面的 502。
            RunError::TooLarge {
                db_bytes,
                max_bytes,
                message,
            } => AppError::coded(
                "backup.export_too_large",
                Some(serde_json::json!({
                    "db_bytes": db_bytes,
                    "max_bytes": max_bytes,
                    "max_mb": max_bytes / (1024 * 1024),
                })),
                message,
            ),
            RunError::Failed(message) => AppError::bad_gateway(
                "backup.remote_upload_failed",
                Some(serde_json::json!({ "detail": message })),
                format!("异地备份上传失败：{message}"),
            ),
        }
    }
}

/// 把「生成本地备份」阶段的错误分类：超限保留 400 错误码，其余仍是传输失败。
fn archive_error(error: AppError) -> RunError {
    if let AppError::Coded {
        code,
        params,
        message,
        ..
    } = &error
    {
        if *code == "backup.export_too_large" {
            let number = |name: &str| {
                params
                    .as_ref()
                    .and_then(|params| params.get(name))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0)
            };
            return RunError::TooLarge {
                db_bytes: number("db_bytes"),
                max_bytes: number("max_bytes"),
                message: message.clone(),
            };
        }
    }
    RunError::Failed(format!("生成本地备份失败：{error}"))
}

/// 读取持久化状态；任何单键读取失败都按缺省处理，不影响设置页其它内容。
pub async fn load_meta(pool: &SqlitePool) -> RemoteBackupMeta {
    let last_success_at = read_timestamp(pool, LAST_SUCCESS_KEY).await;
    let last_failure_at = read_timestamp(pool, LAST_FAILURE_KEY).await;
    let stored = read_text(pool, CONSECUTIVE_FAILURES_KEY)
        .await
        .trim()
        .parse::<u32>()
        .unwrap_or(0);
    // 旧版本只有 last_failure_at / last_success_at：最近一次是失败时按 1 次
    // 失败处理，升级后立即按 1m 退避重试，而不是继续等满整周期。
    let consecutive_failures = if stored > 0 {
        stored
    } else if last_failure_at
        .is_some_and(|failure| last_success_at.is_none_or(|success| failure > success))
    {
        1
    } else {
        0
    };
    RemoteBackupMeta {
        last_success_at,
        last_failure_at,
        last_error: read_text(pool, LAST_ERROR_KEY).await,
        last_attempt_at: read_timestamp(pool, LAST_ATTEMPT_KEY).await,
        consecutive_failures,
    }
}

async fn read_timestamp(pool: &SqlitePool, key: &str) -> Option<i64> {
    repo::settings::get(pool, key)
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .filter(|value| *value > 0)
}

async fn read_text(pool: &SqlitePool, key: &str) -> String {
    repo::settings::get(pool, key)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

async fn persist(pool: &SqlitePool, pairs: &[(&str, String)]) {
    for (key, value) in pairs {
        if let Err(error) = repo::settings::set(pool, key, value).await {
            // 状态写入失败不能让上传结果被误报成失败；下一次成功会覆盖。
            tracing::error!(key, error = %error, "写入异地备份状态失败");
        }
    }
}

/// 库里保存的 WebDAV 地址不符合当前 `https://` 校验时的可读原因。
pub const INVALID_URL_MESSAGE: &str = "已保存的 WebDAV 地址不符合 https:// 要求，请到设置中改为 https:// 地址 / The saved WebDAV URL does not meet the https:// requirement; change it to an https:// URL in settings";

/// 当前设置对应的客户端；地址或密码缺失时返回 `None`。
pub fn client_for(settings: &Settings) -> Option<WebDavClient> {
    if settings.backup_webdav_url.is_empty()
        || settings.backup_webdav_password.is_empty()
        || settings.backup_webdav_url_invalid
    {
        return None;
    }
    // 防御性复核：即使设置绕过校验写进库，明文 http（含回环）也绝不上传。
    let url = remote_backup::normalize_webdav_url(&settings.backup_webdav_url).ok()?;
    if !url.starts_with("https://") {
        return None;
    }
    Some(WebDavClient::new(
        url,
        settings.backup_webdav_username.clone(),
        settings.backup_webdav_password.clone(),
    ))
}

/// 只读列出远端本产品备份（最新在前，最多 30 条）。
///
/// 远端不可达时返回空列表：状态接口不能因此 500，卡片保留上次错误即可。
pub async fn list_managed_files(settings: &Settings) -> Vec<RemoteFile> {
    let Some(client) = client_for(settings) else {
        return Vec::new();
    };
    match client.list().await {
        Ok(files) => managed_files(files),
        Err(error) => {
            tracing::warn!(error = %error, "读取 WebDAV 目录失败");
            Vec::new()
        }
    }
}

/// 过滤成「本产品写入的备份」并按文件名倒序（时间戳格式可字典序比较）。
pub fn managed_files(files: Vec<RemoteFile>) -> Vec<RemoteFile> {
    let mut managed: Vec<RemoteFile> = files
        .into_iter()
        .filter(|file| {
            remote_backup::is_managed_backup_name(&file.name, remote_backup::REMOTE_BACKUP_PREFIX)
        })
        .collect();
    managed.sort_by(|left, right| right.name.cmp(&left.name));
    managed.truncate(remote_backup::MAX_STATUS_FILES);
    managed
}

/// 测试连接：只做一次 Depth: 0 的 PROPFIND。
pub async fn test_connection(settings: &Settings) -> Result<(), RunError> {
    if settings.backup_webdav_url_invalid {
        return Err(RunError::NotConfigured(INVALID_URL_MESSAGE));
    }
    let Some(client) = client_for(settings) else {
        return Err(RunError::NotConfigured(
            "请先保存 WebDAV 地址与密码 / WebDAV URL and password are required",
        ));
    };
    client
        .test_connection()
        .await
        .map_err(|error| RunError::Failed(error.message().to_string()))
}

/// 把一次失败写进任务状态（`last_failure_at` / `last_attempt_at` / `last_error`）。
///
/// 设置页（`/backup/remote`）读的就是这几个键；只写日志会让管理员在界面上
/// 看不到任何失败迹象。消息不得含秘密值。
pub(crate) async fn record_failure(pool: &SqlitePool, message: &str) {
    let now = time::now();
    let failures = load_meta(pool).await.consecutive_failures.saturating_add(1);
    persist(
        pool,
        &[
            (LAST_FAILURE_KEY, now.to_string()),
            (LAST_ATTEMPT_KEY, now.to_string()),
            (LAST_ERROR_KEY, truncate(message)),
            (CONSECUTIVE_FAILURES_KEY, failures.to_string()),
        ],
    )
    .await;
}

/// 记录一次成功：清空连续失败计数，让下一次调度回到正常间隔。
pub(crate) async fn record_success(pool: &SqlitePool, now: i64) {
    persist(
        pool,
        &[
            (LAST_SUCCESS_KEY, now.to_string()),
            (LAST_ATTEMPT_KEY, now.to_string()),
            (LAST_ERROR_KEY, String::new()),
            (CONSECUTIVE_FAILURES_KEY, "0".to_string()),
        ],
    )
    .await;
}

/// 把一次「秘密解不开」记为任务失败状态，返回给调用方继续处理。
pub(crate) async fn record_secret_failure(pool: &SqlitePool, message: &str) {
    record_failure(pool, message).await;
}

/// 失败统一收尾：写任务状态；只在定时触发时按现有冷却/渠道发一条 `BackupFailed`。
///
/// 手动触发只把错误返回给管理员，不告警。归档失败与上传失败都必须走这里，
/// 不能在 `?` 处提前返回而漏掉 `last_failure_at` / `last_error` 或告警；
/// 各失败路径只调用一次，避免同一次失败写两条状态 / 发两条告警。
async fn finish_failure(
    state: &AppState,
    trigger: Trigger,
    message: &str,
    title: &str,
    body: &str,
) {
    record_failure(&state.db.pool, message).await;
    if trigger == Trigger::Schedule {
        crate::alerts::notify(state, AlertKind::BackupFailed, "backup", title, body).await;
    }
}

/// 立即执行一次上传（定时与手动共用）。
///
/// 失败时：
/// * 记录 `last_failure_at` / `last_attempt_at` / `last_error`；
/// * 定时触发时走现有告警渠道（`backup_failed`）；手动触发只返回错误，
///   避免管理员点一下按钮就收到一条告警。
pub async fn run_now(state: &AppState, trigger: Trigger) -> Result<UploadOutcome, RunError> {
    // 进程内互斥：拿不到就立刻返回 busy，不排队。
    let _guard = state.remote_backup.try_acquire().ok_or(RunError::Busy)?;
    // 与下载导出 / 恢复共享并发闸门：同一时间只跑一个大备份 / 恢复，
    // 避免多份快照 + 压缩 + 加密同时占用内存与临时磁盘。
    let _backup_guard = state.backup_gate.clone().lock_owned().await;

    // 只有 WebDAV 密码解不开才是异地备份的故障；Webhook / Telegram / hmac
    // 坏了不能把备份判死，用仍可读的设置继续。
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) if error.has(settings::BACKUP_WEBDAV_PASSWORD_KEY) => {
            record_secret_failure(&state.db.pool, &error.message).await;
            return Err(RunError::Secret(error));
        }
        Err(error) => {
            tracing::warn!(
                keys = ?error.keys,
                "其它秘密无法解密，但 WebDAV 密码可读；异地备份继续"
            );
            state.settings.get_or_load(&state.db).await
        }
    };
    // 解不开时不要误报成「未配置」：那是两件不同的事。
    if settings.backup_webdav_url_invalid {
        return Err(RunError::NotConfigured(INVALID_URL_MESSAGE));
    }
    let Some(client) = client_for(&settings) else {
        return Err(RunError::NotConfigured(
            "请先保存 WebDAV 地址与密码 / WebDAV URL and password are required",
        ));
    };
    // 配置可用：清掉调度器「非法地址已提示」标记，之后若再变非法会重新提示。
    state.remote_backup.clear_invalid_url_report();

    // 本地归档失败（数据库超过上限，或快照/压缩/加密失败）同样是一次异地
    // 备份失败：必须走统一收尾写状态，并在定时触发时告警，不能在这里 `?`
    // 提前返回。返回给调用方的 RunError 类型与错误码保持不变。
    let archive = match backup::create_backup_archive(state).await {
        Ok(archive) => archive,
        Err(error) => {
            let run_error = archive_error(error);
            let (record_message, alert_body) = match &run_error {
                RunError::TooLarge { message, .. } => (
                    remote_backup::redact_secret(message, &settings.backup_webdav_password),
                    format!(
                        "数据库超过异地备份上限，备份未生成：{message} / The database exceeds \
                         the off-site backup limit and no backup was created: {message}"
                    ),
                ),
                RunError::Failed(message) => {
                    let message =
                        remote_backup::redact_secret(message, &settings.backup_webdav_password);
                    let body = format!(
                        "生成本地备份失败，未执行上传：{message} / Local backup archive failed; \
                         upload skipped: {message}"
                    );
                    (message, body)
                }
                _ => unreachable!("archive_error 只返回 TooLarge 或 Failed"),
            };
            tracing::error!(
                error = %record_message,
                "生成本地备份归档失败，已记录失败状态"
            );
            finish_failure(
                state,
                trigger,
                &record_message,
                "异地备份失败 / Off-site backup failed",
                &alert_body,
            )
            .await;
            return Err(run_error);
        }
    };

    let mut last_error = String::new();
    let mut uploaded = false;
    for attempt in 0..state.remote_backup.max_attempts {
        match client.put_file(archive.filename(), archive.path()).await {
            Ok(()) => {
                uploaded = true;
                break;
            }
            Err(error) => {
                last_error = error.message().to_string();
                let remaining = state.remote_backup.max_attempts - attempt - 1;
                if remaining > 0 {
                    // 指数退避：base, 2×base, 4×base…（最多 3 次尝试）。
                    let delay = state.remote_backup.retry_delay * (1u32 << attempt);
                    tracing::warn!(
                        attempt = attempt + 1,
                        max = state.remote_backup.max_attempts,
                        delay_ms = delay.as_millis() as u64,
                        file = archive.filename(),
                        error = %last_error,
                        "异地备份上传失败，准备重试"
                    );
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }

    if !uploaded {
        let message = remote_backup::redact_secret(&last_error, &settings.backup_webdav_password);
        let body = format!(
            "WebDAV 备份连续 {} 次上传失败：{message} / \
             WebDAV backup failed after {} attempts: {message}",
            state.remote_backup.max_attempts, state.remote_backup.max_attempts
        );
        finish_failure(
            state,
            trigger,
            &message,
            "异地备份失败 / Off-site backup failed",
            &body,
        )
        .await;
        return Err(RunError::Failed(message));
    }

    let now = time::now();
    let mut deleted = Vec::new();
    let mut files = Vec::new();
    match client.list().await {
        Ok(list) => {
            let plan = remote_backup::plan_retention(
                &list,
                remote_backup::REMOTE_BACKUP_PREFIX,
                settings.backup_webdav_keep,
            );
            for name in plan {
                match client.delete(&name).await {
                    Ok(()) => deleted.push(name),
                    Err(error) => {
                        // 保留策略失败不影响「本次备份已成功」。
                        tracing::warn!(file = %name, error = %error, "删除远端旧备份失败");
                    }
                }
            }
            files = managed_files(list)
                .into_iter()
                .filter(|file| !deleted.iter().any(|name| name == &file.name))
                .collect();
        }
        Err(error) => {
            tracing::warn!(error = %error, "备份已上传，但读取远端目录失败");
        }
    }

    record_success(&state.db.pool, now).await;

    tracing::info!(
        file = archive.filename(),
        bytes = archive.bytes(),
        deleted = deleted.len(),
        "异地备份上传成功"
    );

    Ok(UploadOutcome {
        file_name: archive.filename().to_string(),
        bytes: archive.bytes(),
        uploaded_at: now,
        deleted,
        files,
    })
}

/// 状态接口的错误文案也会进日志，长度兜底避免把整段 curl 输出写进设置表。
fn truncate(message: &str) -> String {
    message.chars().take(1000).collect()
}

/// 是否到了下一次上传时间。
///
/// `last_attempt_at` 缺失（刚开启）视为立即到期；成功按完整间隔计时，失败
/// 按 [`REMOTE_BACKUP_RETRY_BACKOFF_SECS`] 退避（1m → 5m → …，成功重置），
/// 且不会超过用户设置的完整间隔。
pub fn is_due(meta: &RemoteBackupMeta, interval_hours: i64, now: i64) -> bool {
    let interval = interval_hours.max(remote_backup::MIN_INTERVAL_HOURS) * 3600;
    match meta.last_attempt_at {
        Some(last) => {
            // 兼容只写了 last_failure_at 的旧数据 / 手工构造的 Meta。
            let failures = if meta.consecutive_failures > 0 {
                meta.consecutive_failures
            } else if meta
                .last_failure_at
                .is_some_and(|failure| meta.last_success_at.is_none_or(|success| failure > success))
            {
                1
            } else {
                0
            };
            let wait = if failures > 0 {
                failure_retry_backoff_secs(failures).min(interval)
            } else {
                interval
            };
            now.saturating_sub(last) >= wait
        }
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Arc;

    use pierwave_domain::Db;

    use crate::alerts::{Alerts, RecordingTransport};
    use crate::scheduler::{run_remote_backup_round, RemoteBackupRound};
    use crate::state::AppState;

    use pierwave_domain::remote_backup::RemoteFile;

    fn file(name: &str) -> RemoteFile {
        RemoteFile {
            name: name.to_string(),
            size: 1,
            modified: None,
        }
    }

    /// 已开启 WebDAV 且告警渠道可用的状态；归档在联网前就会失败。
    async fn archive_failure_state() -> (AppState, Arc<RecordingTransport>) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        archive_failure_state_with(db).await
    }

    async fn archive_failure_state_with(db: Db) -> (AppState, Arc<RecordingTransport>) {
        let transport = Arc::new(RecordingTransport::default());
        let mut state = AppState::new(db, "web/dist");
        state.alerts = Alerts::new(transport.clone());
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "https://dav.example.test/dav"),
            ("backup_webdav_password", "very-secret-pass"),
            ("backup_webdav_interval_hours", "24"),
            ("webhook_url", "https://hooks.example.test/alert"),
            ("alert_events", "backup_failed"),
            ("alert_cooldown_secs", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        (state, transport)
    }

    /// 手动归档失败：返回原有错误类型、写失败状态，但不发告警。
    ///
    /// 内存库在 `create_backup_archive` 内就会以 `backup.in_memory_unsupported`
    /// 失败——这是真实归档失败路径，不需要测试后门。
    #[tokio::test]
    async fn manual_archive_failure_records_status_without_alert() {
        let (state, transport) = archive_failure_state().await;
        let error = run_now(&state, Trigger::Manual)
            .await
            .expect_err("内存库不能生成备份归档");
        match &error {
            RunError::Failed(message) => {
                assert!(message.contains("生成本地备份失败"), "{message}");
                assert!(
                    message.contains("内存库"),
                    "错误要说明真实归档原因：{message}"
                );
                assert!(!message.contains("very-secret-pass"), "{message}");
            }
            other => panic!("归档失败应仍是 RunError::Failed，实际 {other:?}"),
        }

        let meta = load_meta(&state.db.pool).await;
        assert!(
            meta.last_failure_at.unwrap() > 0,
            "归档失败必须写 last_failure_at"
        );
        assert!(
            meta.last_attempt_at.unwrap() > 0,
            "归档失败必须写 last_attempt_at"
        );
        assert_eq!(meta.consecutive_failures, 1, "一次失败只计一次");
        assert!(
            meta.last_error.contains("生成本地备份失败"),
            "last_error 要记录归档失败原因：{}",
            meta.last_error
        );
        assert!(!meta.last_error.contains("very-secret-pass"));
        transport
            .assert_no_more(0, std::time::Duration::from_millis(120))
            .await;
    }

    /// 定时归档失败：写失败状态并只发一条 BackupFailed（不重复记录/告警）。
    #[tokio::test]
    async fn scheduled_archive_failure_records_status_and_alerts_once() {
        let (state, transport) = archive_failure_state().await;
        let round = run_remote_backup_round(&state).await.unwrap();
        match round {
            RemoteBackupRound::Failed(message) => {
                assert!(message.contains("生成本地备份失败"), "{message}");
                assert!(message.contains("内存库"), "{message}");
            }
            other => panic!("归档失败必须判 Failed，实际 {other:?}"),
        }

        let meta = load_meta(&state.db.pool).await;
        assert!(meta.last_failure_at.unwrap() > 0, "失败时间要落库");
        assert!(meta.last_attempt_at.unwrap() > 0);
        assert_eq!(meta.consecutive_failures, 1, "同一次失败不能写两次");
        assert!(
            meta.last_error.contains("生成本地备份失败"),
            "{}",
            meta.last_error
        );

        let sent = transport.wait_for(1).await;
        assert_eq!(sent.len(), 1, "定时归档失败只发一条告警：{sent:?}");
        assert_eq!(sent[0].kind, "backup_failed");
        assert_eq!(sent[0].target, "backup");
        assert!(
            sent[0].body.contains("生成本地备份失败") && sent[0].body.contains("未执行上传"),
            "{}",
            sent[0].body
        );
        assert!(!sent[0].body.contains("very-secret-pass"));
        transport
            .assert_no_more(1, std::time::Duration::from_millis(120))
            .await;
        assert_eq!(
            load_meta(&state.db.pool).await.consecutive_failures,
            1,
            "告警后不能再次写失败状态"
        );
    }

    /// 手动触发超限归档：仍返回 `RunError::TooLarge`（API 映射为 400
    /// backup.export_too_large），写状态但不发告警。
    #[tokio::test]
    async fn manual_oversized_archive_failure_records_status_without_alert() {
        let dir = std::env::temp_dir().join(format!(
            "pierwave-remote-too-large-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::connect(&format!(
            "sqlite://{}?mode=rwc",
            dir.join("pierwave.db").display()
        ))
        .await
        .unwrap();
        db.migrate().await.unwrap();
        let (mut state, transport) = archive_failure_state_with(db).await;
        state.max_backup_bytes = 1;

        let error = run_now(&state, Trigger::Manual)
            .await
            .expect_err("超过 1 字节上限必须失败");
        match &error {
            RunError::TooLarge {
                db_bytes,
                max_bytes,
                message,
            } => {
                assert_eq!(*max_bytes, 1);
                assert!(*db_bytes > 1, "应报告真实库大小：{db_bytes}");
                assert!(message.contains("超过"), "{message}");
            }
            other => panic!("超限仍应是 RunError::TooLarge，实际 {other:?}"),
        }

        let meta = load_meta(&state.db.pool).await;
        assert!(meta.last_failure_at.unwrap() > 0);
        assert_eq!(meta.consecutive_failures, 1);
        assert!(meta.last_error.contains("超过"), "{}", meta.last_error);
        assert!(!meta.last_error.contains("very-secret-pass"));
        transport
            .assert_no_more(0, std::time::Duration::from_millis(120))
            .await;

        state.db.pool.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn due_check_uses_last_attempt_and_honours_interval() {
        let meta = RemoteBackupMeta {
            last_attempt_at: Some(1_000),
            ..Default::default()
        };
        assert!(!is_due(&meta, 24, 1_000));
        assert!(!is_due(&meta, 24, 1_000 + 24 * 3600 - 1));
        assert!(is_due(&meta, 24, 1_000 + 24 * 3600));
        assert!(is_due(&RemoteBackupMeta::default(), 24, 1_000));
        // 时钟回拨（last 在未来）不应把任务饿死到负数区间。
        assert!(!is_due(&meta, 1, 0));
        // 间隔被手工写成 0 时按最小值 1 小时处理，避免轮询风暴。
        assert!(!is_due(&meta, 0, 1_000 + 60));
    }

    #[test]
    fn failed_backups_retry_with_escalating_backoff_and_success_resets() {
        // 第 1 次失败后 1m 就重试，不再等满 24h 间隔。
        let mut meta = RemoteBackupMeta {
            last_attempt_at: Some(1_000),
            consecutive_failures: 1,
            ..Default::default()
        };
        assert!(!is_due(&meta, 24, 1_000 + 59));
        assert!(is_due(&meta, 24, 1_000 + 60));

        // 连续失败：5m → 15m → 1h → 6h，之后封顶 6h。
        for (failures, wait) in [
            (2, 300_i64),
            (3, 900),
            (4, 3_600),
            (5, 21_600),
            (10, 21_600),
        ] {
            meta.consecutive_failures = failures;
            assert!(!is_due(&meta, 24, 1_000 + wait - 1), "failures={failures}");
            assert!(is_due(&meta, 24, 1_000 + wait), "failures={failures}");
        }

        // 退避不会超过用户配置的完整间隔（例如间隔 1h 时 6h 退避封顶 1h）。
        meta.consecutive_failures = 5;
        assert!(!is_due(&meta, 1, 1_000 + 3_599));
        assert!(is_due(&meta, 1, 1_000 + 3_600));

        // 成功会清空失败计数，下一次仍按完整间隔。
        meta.consecutive_failures = 0;
        assert!(!is_due(&meta, 24, 1_000 + 21_600));
        assert!(is_due(&meta, 24, 1_000 + 24 * 3600));

        // 旧数据只有 last_failure_at（没有计数）：按第 1 次失败退避 1m。
        let legacy = RemoteBackupMeta {
            last_attempt_at: Some(1_000),
            last_failure_at: Some(1_000),
            ..Default::default()
        };
        assert!(!is_due(&legacy, 24, 1_000 + 59));
        assert!(is_due(&legacy, 24, 1_000 + 60));
    }

    #[tokio::test]
    async fn failure_count_is_persisted_and_success_resets_it() {
        let db = pierwave_domain::Db::connect("sqlite::memory:")
            .await
            .unwrap();
        db.migrate().await.unwrap();
        record_failure(&db.pool, "first").await;
        let meta = load_meta(&db.pool).await;
        assert_eq!(meta.consecutive_failures, 1);
        assert_eq!(meta.last_error, "first");
        record_failure(&db.pool, "second").await;
        let meta = load_meta(&db.pool).await;
        assert_eq!(meta.consecutive_failures, 2);
        assert_eq!(meta.last_error, "second");
        record_success(&db.pool, 1_800_000_000).await;
        let meta = load_meta(&db.pool).await;
        assert_eq!(meta.consecutive_failures, 0, "成功必须重置失败退避");
        assert_eq!(meta.last_error, "");
        assert_eq!(meta.last_success_at, Some(1_800_000_000));
    }

    #[test]
    fn managed_files_are_sorted_and_limited() {
        let mut files = vec![
            file("notes.txt"),
            file("pierwave-backup-20260101-000000.db.gz"),
            file("pierwave-backup-20260103-000000.db.gz"),
            file("pierwave-backup-20260102-000000.db.gz"),
        ];
        for index in 0..40 {
            files.push(file(&format!(
                "pierwave-backup-202601{:02}-000000.db.gz",
                index + 1
            )));
        }
        let managed = managed_files(files);
        assert_eq!(managed.len(), remote_backup::MAX_STATUS_FILES);
        assert_eq!(managed[0].name, "pierwave-backup-20260140-000000.db.gz");
        assert!(managed
            .iter()
            .all(|entry| entry.name.starts_with("pierwave-backup-")));
    }

    #[test]
    fn client_requires_url_and_password() {
        let mut settings = Settings::default();
        assert!(client_for(&settings).is_none());

        settings.backup_webdav_url = "https://dav.example.com/dav".into();
        assert!(client_for(&settings).is_none(), "缺密码不算配置完成");

        settings.backup_webdav_password = "secret".into();
        assert!(client_for(&settings).is_some());
    }
}
