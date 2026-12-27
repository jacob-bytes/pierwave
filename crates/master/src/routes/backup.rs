//! 备份与恢复（管理员）。
//!
//! 导出用 `VACUUM INTO` 生成一致性快照，gzip 后再用主密钥 AES-256-GCM 加密
//! （设置项 `backup_encrypt` 可关闭）；恢复只把校验通过的文件落盘为
//! `<db>.restore-pending`，真正替换发生在下次启动、打开连接池之前
//! （见 `pierwave_domain::backup::apply_pending_restore`）。

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Json;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use pierwave_domain::backup;
use pierwave_domain::error::DomainError;
use pierwave_domain::fs_security;
use pierwave_domain::repo;
use pierwave_domain::secret_box::{self, SecretKey};

use crate::audit;
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

/// 已压缩好的一份备份；`_guard` 在 Drop 时删除临时文件。
pub(crate) struct BackupArchive {
    pub(crate) path: PathBuf,
    pub(crate) bytes: u64,
    pub(crate) db_bytes: u64,
    pub(crate) filename: String,
    /// true = `.db.gz.enc`（默认）；false = 关闭加密后的明文 `.db.gz`。
    pub(crate) encrypted: bool,
    _guard: TempFile,
}

impl BackupArchive {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn bytes(&self) -> u64 {
        self.bytes
    }

    pub(crate) fn filename(&self) -> &str {
        &self.filename
    }

    pub(crate) fn encrypted(&self) -> bool {
        self.encrypted
    }
}

/// 生成一份 gzip 压缩的一致性快照并落盘（默认再加密成 `.db.gz.enc`）。
///
/// 下载与异地上传共用同一条路径：`VACUUM INTO` 临时快照 → gzip 临时文件 →
/// （默认）AES-256-GCM 加密。关闭设置项 `backup_encrypt` 时跳过最后一步，
/// 输出历史兼容的明文 `.db.gz`。
/// 返回的 [`BackupArchive`] 持有临时文件守卫，调用方用完即自动清理。
pub(crate) async fn create_backup_archive(state: &AppState) -> AppResult<BackupArchive> {
    let db_path = backup_db_path(state)?;
    let dir = parent_dir(&db_path);
    // 备份目录（与数据库同目录）只允许属主进入；已存在的宽权限会被 warn + 收紧。
    fs_security::create_private_dir(dir)?;
    // 先量再快照：超限时不要先写一份同样大的临时库，既慢又可能把磁盘打满。
    // `database_bytes` 含 WAL 中已提交的页，与 `VACUUM INTO` 的产物同量级。
    let logical_bytes = repo::backup::database_bytes(&state.db.pool).await?;
    if logical_bytes > state.max_backup_bytes {
        return Err(backup_too_large_error(
            logical_bytes,
            state.max_backup_bytes,
        ));
    }
    // 预检可用磁盘：峰值约为「快照 + gzip/密文」≈ 2 倍逻辑大小，再留 64 MiB
    // 余量。预计不足时直接给出可读错误，不先写满磁盘再失败。
    let required_disk = logical_bytes
        .saturating_mul(2)
        .saturating_add(64 * 1024 * 1024);
    if let Some(available) = available_disk_bytes(dir) {
        if available < required_disk {
            return Err(backup_disk_space_error(available, required_disk));
        }
    }
    let settings = state.settings.get_or_load(&state.db).await;
    let encrypted = settings.backup_encrypt;
    let timestamp = backup::filename_timestamp();
    let token = uuid::Uuid::new_v4();
    let snapshot = dir.join(format!(".pierwave-backup-{timestamp}-{token}.tmp"));
    let snapshot_guard = TempFile::new(snapshot.clone());

    backup::create_snapshot(&state.db.pool, &snapshot).await?;
    let db_bytes = std::fs::metadata(&snapshot)?.len();
    // 快照前只查了逻辑大小；`VACUUM INTO` 会把 WAL / 空闲页的实际情况落成
    // 真实文件。这里复查实际大小，超限就清理快照并报错，绝不继续压缩 / 加密
    // 一份超过上限的备份。
    if db_bytes > state.max_backup_bytes {
        drop(snapshot_guard);
        return Err(backup_too_large_error(db_bytes, state.max_backup_bytes));
    }

    let gz_path = dir.join(format!(".pierwave-backup-{timestamp}-{token}.db.gz.tmp"));
    let gz_guard = TempFile::new(gz_path.clone());
    let gzip_source = snapshot.clone();
    let gzip_target = gz_path.clone();
    tokio::task::spawn_blocking(move || gzip_file_to(&gzip_source, &gzip_target))
        .await
        .map_err(|error| AppError::Internal(anyhow::anyhow!("压缩备份失败：{error}")))??;
    // 快照只用于生成 gzip，落盘完成后立刻删掉（不依赖后续执行流）。
    drop(snapshot_guard);

    let prefix = pierwave_domain::remote_backup::REMOTE_BACKUP_PREFIX;
    if encrypted {
        let enc_path = dir.join(format!(
            ".pierwave-backup-{timestamp}-{token}.db.gz.enc.tmp"
        ));
        let guard = TempFile::new(enc_path.clone());
        let key = state.db.secret_key().clone();
        let source = gz_path.clone();
        let target = enc_path.clone();
        tokio::task::spawn_blocking(move || seal_file_to(&source, &target, &key))
            .await
            .map_err(|error| AppError::Internal(anyhow::anyhow!("加密备份失败：{error}")))??;
        drop(gz_guard);

        let bytes = std::fs::metadata(&enc_path)?.len();
        Ok(BackupArchive {
            path: enc_path,
            bytes,
            db_bytes,
            filename: pierwave_domain::remote_backup::remote_file_name(prefix, &timestamp, true),
            encrypted: true,
            _guard: guard,
        })
    } else {
        let bytes = std::fs::metadata(&gz_path)?.len();
        Ok(BackupArchive {
            path: gz_path,
            bytes,
            db_bytes,
            filename: pierwave_domain::remote_backup::remote_file_name(prefix, &timestamp, false),
            encrypted: false,
            _guard: gz_guard,
        })
    }
}

/// 数据库超过导出上限：可读错误 + 稳定 code + 供前端插值的字节/上限。
fn backup_too_large_error(db_bytes: u64, max_bytes: u64) -> AppError {
    let max_text = if max_bytes >= 1024 * 1024 {
        format!("{max_bytes} 字节（{} MB）", max_bytes / (1024 * 1024))
    } else {
        format!("{max_bytes} 字节")
    };
    AppError::coded(
        "backup.export_too_large",
        Some(json!({
            "db_bytes": db_bytes,
            "max_bytes": max_bytes,
            "max_mb": max_bytes / (1024 * 1024),
        })),
        format!(
            "当前数据库 {db_bytes} 字节，超过导出/异地备份上限 {max_text}；请先清理数据或调大 \
             PIERWAVE_BACKUP_MAX_BYTES / PIERWAVE_MAX_BACKUP_MB 后重试 / The database is \
             {db_bytes} bytes, above the export limit of {max_text}; clean up data or raise \
             PIERWAVE_BACKUP_MAX_BYTES / PIERWAVE_MAX_BACKUP_MB and retry"
        ),
    )
}

/// 备份目录所在文件系统当前可用字节数；非 Unix 或 `df` 不可用时返回 `None`
/// （预检是尽力而为，不影响导出主流程）。
fn available_disk_bytes(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        let output = std::process::Command::new("df")
            .args(["-Pk", &dir.to_string_lossy()])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_df_available_bytes(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

/// 解析 `df -Pk` 输出里第二行的 `Available` 列（KiB）并换算成字节。
fn parse_df_available_bytes(output: &str) -> Option<u64> {
    let mut lines = output.lines();
    // 第一行是表头；某些系统会先输出挂载告警，这里跳过非表头行。
    let header = lines.find(|line| line.contains("Available") || line.contains("Avail"))?;
    let _ = header;
    let fields: Vec<&str> = lines
        .find(|line| !line.trim().is_empty())?
        .split_whitespace()
        .collect();
    // POSIX `df -Pk`：Filesystem 1024-blocks Used Available Capacity Mounted-on
    // 挂载点可能包含空格，所以可用列取倒数第三列之前的固定第 4 列。
    if fields.len() < 4 {
        return None;
    }
    fields
        .get(3)?
        .parse::<u64>()
        .ok()
        .map(|kib| kib.saturating_mul(1024))
}

fn backup_disk_space_error(available: u64, required: u64) -> AppError {
    AppError::coded(
        "backup.disk_space_insufficient",
        Some(json!({
            "available_bytes": available,
            "required_bytes": required,
        })),
        format!(
            "备份目录可用磁盘空间不足：需要约 {}，当前可用 {}；请清理磁盘后重试 / \
             Not enough free disk space for the backup: about {} required, {} available; \
             free some space and retry",
            backup_bytes_text(required),
            backup_bytes_text(available),
            backup_bytes_text(required),
            backup_bytes_text(available),
        ),
    )
}

fn backup_bytes_text(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{} MB", bytes / (1024 * 1024))
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} B")
    }
}

/// `GET /api/v1/backup`：下载加密（默认）或明文 gzip 的一致性快照。
pub async fn export(State(state): State<AppState>, user: CurrentUser) -> AppResult<Response> {
    user.require_admin()?;
    // 与异地备份 / 恢复共享并发闸门：同一时间只跑一个大备份或恢复。
    let _backup_guard = state.backup_gate.clone().lock_owned().await;
    let archive = create_backup_archive(&state).await?;
    let filename = archive.filename().to_string();
    let db_bytes = archive.db_bytes;
    let encrypted = archive.encrypted();
    let bytes = archive.bytes();

    // 流式发送文件，不再把整个备份（默认上限 2 GiB）读进内存。
    let file = tokio::fs::File::open(archive.path()).await?;
    // 把归档守卫（临时文件）移进流状态：响应发送完毕 / 客户端断开时才删除。
    let stream = futures_util::stream::unfold((archive, file), |(archive, mut file)| async move {
        let mut buffer = vec![0u8; 64 * 1024];
        match file.read(&mut buffer).await {
            Ok(0) => {
                drop(archive);
                None
            }
            Ok(read) => {
                buffer.truncate(read);
                Some((
                    Ok::<Bytes, std::io::Error>(Bytes::from(buffer)),
                    (archive, file),
                ))
            }
            Err(error) => Some((Err(error), (archive, file))),
        }
    });

    audit::record(
        &state,
        &user.0,
        "backup.export",
        "backup",
        json!({ "bytes": bytes, "db_bytes": db_bytes, "encrypted": encrypted }),
    )
    .await;

    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(if encrypted {
            "application/octet-stream"
        } else {
            "application/gzip"
        }),
    );
    let disposition = format!("attachment; filename=\"{filename}\"");
    let disposition =
        HeaderValue::from_str(&disposition).map_err(|error| AppError::Internal(error.into()))?;
    response
        .headers_mut()
        .insert(header::CONTENT_DISPOSITION, disposition);
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&bytes.to_string())
            .map_err(|error| AppError::Internal(error.into()))?,
    );
    Ok(response)
}

/// 恢复请求的查询参数。
///
/// 上传体是原始文件字节，不能同时是 JSON，所以 `force` 只能走查询串：
/// `POST /api/v1/backup/restore?force=true`。
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct RestoreOptions {
    #[serde(default)]
    pub force: bool,
    /// 已有 `.restore-pending` 时是否允许覆盖。默认 `false`（返回 409
    /// `backup.restore_pending_exists`），避免两个管理员并发恢复时后者静默
    /// 替换前者排定的备份。
    #[serde(default)]
    pub overwrite: bool,
}

/// `POST /api/v1/backup/restore`：上传 `.db` / `.db.gz` / `.db.gz.enc`，落盘为待恢复文件。
pub async fn restore(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(options): Query<RestoreOptions>,
    body: Body,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    // 与导出 / 异地备份共享并发闸门：避免恢复上传与另一个大备份同时占用
    // 内存 / 临时磁盘。先拿共享闸门，再拿恢复专属锁，保持全局一致的顺序。
    let _backup_guard = state.backup_gate.clone().lock_owned().await;
    // 恢复预览、上传落位与取消共用同一把进程内互斥：两个管理员并发恢复
    // 不同备份时串行执行，后者会看到前者落位的 pending（默认 409，显式
    // overwrite=true 才覆盖），响应/审计与实际 pending 始终一致。
    let _guard = state.restore_lock.clone().lock_owned().await;
    let db_path = backup_db_path(&state)?;
    let dir = parent_dir(&db_path);
    fs_security::create_private_dir(dir)?;
    let pending = backup::pending_path(&db_path);
    let overwritten = pending.exists();
    if overwritten && !options.overwrite {
        return Err(restore_pending_exists_error());
    }
    let token = uuid::Uuid::new_v4();
    // 恢复与导出 / `/backup/info` 使用同一个 state 上限（默认 2 GiB，可配置）。
    // 这里只读一次，上传、解压、结构校验三条路径都用同一个值。
    let max_bytes = state.max_backup_bytes;

    // 原始上传体（可能是 gzip，也可能直接是 .db）。
    let upload = dir.join(format!(".pierwave-restore-upload-{token}.tmp"));
    let _upload_guard = TempFile::new(upload.clone());
    save_body(body, &upload, max_bytes).await?;
    // 上传归档（解密/解压前）的摘要也写进 sidecar，便于事后核对管理员上传的
    // 到底是哪一份文件；待恢复数据库本身的摘要见下面的 `identity`。
    let archive_sha256 = backup::sha256_file(&upload)
        .await
        .map_err(|error| AppError::Internal(error.context("计算上传归档摘要失败")))?
        .0;

    // 按内容判断：加密信封 / gzip / 裸 SQLite。历史明文备份继续可用。
    let format = upload_format(&upload)?;
    let compressed = format != UploadFormat::Raw;
    let raw_path: PathBuf;
    let _raw_guard: Option<TempFile>;
    match format {
        UploadFormat::Encrypted => {
            let blob = std::fs::read(&upload)?;
            // `open_owned` 原地解密，避免「整读密文 + 切片 to_vec + 明文 to_vec」
            // 的多份大内存拷贝。
            let gzip_bytes = secret_box::open_owned(state.db.secret_key(), blob)
                .map_err(|_| restore_decrypt_error())?;
            // 解密后的内容是本产品写下的 gzip；先落盘再流式解压，避免把
            // 解压后的数据库整个读进内存。
            let gz_path = dir.join(format!(".pierwave-restore-gz-{token}.db.gz"));
            let _gz_guard = TempFile::new(gz_path.clone());
            write_private_bytes(&gz_path, &gzip_bytes)?;

            let raw = dir.join(format!(".pierwave-restore-raw-{token}.db"));
            // 守卫必须先于解压创建：坏 gzip / 超限会在写出半截文件后失败，
            // 事后才建守卫就永远删不到它（明文业务数据留在磁盘上）。
            _raw_guard = Some(TempFile::new(raw.clone()));
            let source = gz_path.clone();
            let target = raw.clone();
            tokio::task::spawn_blocking(move || gunzip_file(&source, &target, max_bytes))
                .await
                .map_err(|error| AppError::Internal(anyhow::anyhow!("解压备份失败：{error}")))?
                .map_err(|message| restore_gunzip_error(message, max_bytes))?;
            raw_path = raw;
        }
        UploadFormat::Gzip => {
            let raw = dir.join(format!(".pierwave-restore-raw-{token}.db"));
            _raw_guard = Some(TempFile::new(raw.clone()));
            let source = upload.clone();
            let target = raw.clone();
            tokio::task::spawn_blocking(move || gunzip_file(&source, &target, max_bytes))
                .await
                .map_err(|error| AppError::Internal(anyhow::anyhow!("解压备份失败：{error}")))?
                .map_err(|message| restore_gunzip_error(message, max_bytes))?;
            raw_path = raw;
        }
        UploadFormat::Raw => {
            _raw_guard = None;
            raw_path = upload.clone();
        }
    }

    let raw_bytes = backup::validate_backup_file_with_limit(&raw_path, max_bytes)
        .await
        .map_err(|error| restore_validation_error(error, max_bytes))?;

    // 结构校验通过后、rename 成 pending 之前，再校验秘密值能否被**当前主密钥**
    // 解开。否则恢复会“成功”，但重启后设置页 / WebDAV / 告警 / 订阅全部坏掉。
    // `force` 是管理员的显式覆盖：允许丢弃旧秘密，但响应必须带 warning。
    let unreadable = backup::unreadable_encrypted_settings(&raw_path, state.db.secret_key())
        .await
        .map_err(|error| AppError::Internal(error.context("扫描备份中的秘密设置失败")))?;
    if !unreadable.is_empty() && !options.force {
        return Err(restore_key_mismatch_error(unreadable));
    }
    let secrets_match_current_key = unreadable.is_empty();
    if options.force && !secrets_match_current_key {
        // force = 丢弃旧秘密：删掉解不开的行，避免恢复后设置页 400 / 订阅 500，
        // 同时让内部 hmac_secret_v1 在首次使用时重新生成（所有客户端需重新拉取订阅）。
        let discarded = backup::discard_unreadable_settings(&raw_path, state.db.secret_key())
            .await
            .map_err(|error| AppError::Internal(error.context("丢弃无法解密的旧秘密失败")))?;
        debug_assert_eq!(discarded, unreadable);
    }

    // 恢复会整体替换 settings / servers。在落位前算好「会回退到什么」：
    // 响应只提示秘密远远不够，管理员需要知道备份加密、公开页、Bot 等开关
    // 也会被旧库覆盖；现场 Agent 的 token 也可能与恢复后的哈希不一致。
    let preview = restore_preview(&state, &raw_path).await?;

    // 待恢复文件的身份摘要：在落位前对（已解密/已解压/已按 force 丢弃旧秘密的）
    // 候选数据库计算，随 sidecar 一起落位；响应把同一摘要返回给管理员。
    // 启动应用前会再次核对 pending 文件的 SHA-256。
    let (pending_sha256, pending_bytes) = backup::sha256_file(&raw_path)
        .await
        .map_err(|error| AppError::Internal(error.context("计算待恢复备份摘要失败")))?;
    let identity = backup::PendingIdentity {
        sha256: pending_sha256,
        bytes: pending_bytes,
        archive_sha256: Some(archive_sha256.clone()),
        phase: backup::PendingPhase::Landed,
    };

    // 原子写：校验通过的完整文件已经写盘并 sync，落位只做同目录 rename，
    // 随后 fsync 父目录；同步失败会撤销落位并返回可读错误。
    let identity = backup::land_pending_restore_checked(
        &raw_path,
        &pending,
        options.overwrite,
        Some(&identity),
        &*state.restore_fsync,
    )
    .map_err(|error| restore_landing_error(error, dir))?;
    // 恢复要重启才真正替换数据库；先清掉概览/服务器态势短缓存，避免管理员在
    // 重启前看到旧流量数字与旧健康聚合。
    state.overview_traffic.clear();
    state.server_health.clear();
    // 恢复后设置表整体被替换；缓存若不清，最多 5 秒内仍会读到恢复前的值。
    state.settings.invalidate();

    audit::record(
        &state,
        &user.0,
        "backup.restore.schedule",
        "backup",
        json!({
            "bytes": raw_bytes,
            "compressed": compressed,
            "encrypted": format == UploadFormat::Encrypted,
            "forced": options.force,
            "overwritten": overwritten,
            "sha256": identity.sha256.clone(),
            "archive_sha256": identity.archive_sha256.clone(),
            "unreadable_secrets": unreadable,
            "settings_changed": preview.settings_diff.len(),
            "servers_needing_token_refresh": preview.servers_needing_token_refresh.len(),
            "servers_removed_by_restore": preview.servers_removed_by_restore.len(),
        }),
    )
    .await;

    let mut response = json!({
        "restart_required": true,
        "pending": {
            "uploaded_at": uploaded_at(&pending),
            "bytes": identity.bytes,
            "sha256": identity.sha256,
            "archive_sha256": identity.archive_sha256,
        },
        // 本次是否覆盖了此前已经排定的待恢复备份。
        "overwritten": overwritten,
        // 只列值不同（或秘密键名不同）的设置；无差异时是空数组。
        "settings_diff": preview.settings_diff,
        // 只给数量与名称，绝不返回 token_hash。
        "servers_needing_token_refresh": {
            "count": preview.servers_needing_token_refresh.len(),
            "names": preview.servers_needing_token_refresh,
        },
        // 当前库里有、备份里没有的服务器：恢复后会从库中消失，Agent 下次
        // 注册/重连会因 token 不存在被拒（invalid token），现场进程随之停掉
        // Xray。必须让管理员在重启前看到会消失的服务器，而不是恢复后才发现。
        "servers_removed_by_restore": {
            "count": preview.servers_removed_by_restore.len(),
            "items": preview.servers_removed_by_restore,
        },
    });
    if options.force {
        response["warning"] = if secrets_match_current_key {
            json!(
                "已使用 force=true 恢复备份；备份中的秘密与当前主密钥一致，无需重新配置。 / \
                 Restored with force=true; the backup secrets match the current master key."
            )
        } else {
            json!(
                "已按 force=true 恢复并丢弃了无法解密的旧秘密：恢复后 Telegram Token、\
                 WebDAV 密码、Webhook 地址需要重新填写，订阅派生 secret 会重新生成\
                 （所有客户端需重新拉取订阅，旧凭据失效）。 / Restored with force=true and \
                 discarded unreadable secrets: re-enter the Telegram token, WebDAV password \
                 and webhook URL; the subscription derivation secret is regenerated, so every \
                 client must fetch its subscription again and old credentials no longer work."
            )
        };
    }
    Ok(Json(response))
}

/// 恢复前预览：会回退的设置项 + token 与当前库不一致的服务器。
struct RestorePreview {
    settings_diff: Vec<Value>,
    servers_needing_token_refresh: Vec<String>,
    servers_removed_by_restore: Vec<RemovedServerPreview>,
}

/// 恢复后将从当前库消失的服务器（备份里不存在）。
///
/// `reason` 是稳定原因码，前端用 i18n 词典翻译；不把整段用户文案塞进 API。
#[derive(Debug, Clone, serde::Serialize)]
struct RemovedServerPreview {
    id: String,
    name: String,
    reason: &'static str,
}

/// 在落位 pending 之前读取候选库，算出恢复后会变化的设置与需要刷新 token 的服务器。
///
/// 只读候选库安全打开（WAL 裸库用 immutable 或私有副本，不改原文件）；
/// 任何失败都让恢复请求失败（此时还没落位，管理员可以重新上传），
/// 而不是先落位、再因为预览失败返回 500。
async fn restore_preview(state: &AppState, raw_path: &Path) -> AppResult<RestorePreview> {
    let restored = backup::open_candidate_pool(raw_path).await?;
    let result = async {
        let before = state.settings.get_or_load(&state.db).await;
        let after =
            crate::routes::settings::load_from_pool(restored.pool(), state.db.secret_key()).await;
        let mut settings_diff = crate::routes::settings::restore_diff(&before, &after);

        // 公开状态白名单不是 settings 表里的键：只比数量，并用「公开 N 台」展示，
        // 不把服务器 id 列表塞进响应。
        let visible_before = repo::servers::public_visible_count(&state.db.pool).await?;
        let visible_after = repo::servers::public_visible_count(restored.pool()).await?;
        if visible_before != visible_after {
            settings_diff.push(json!({
                "key": "public_status_servers",
                "before": public_visible_label(visible_before),
                "after": public_visible_label(visible_after),
            }));
        }

        // 当前库里的 token_hash 就是现场 Agent 正在使用的 token 的哈希
        // （重置 token 会主动断开旧连接）。恢复后哈希变了，现场 Agent 就无法
        // 再注册；只报名称与数量，不报 hash。
        let current_servers = repo::servers::list(&state.db.pool).await?;
        let restored_servers = repo::servers::list(restored.pool()).await?;
        let current_hashes: HashMap<&str, &str> = current_servers
            .iter()
            .map(|server| (server.id.as_str(), server.token_hash.as_str()))
            .collect();
        let mut names: Vec<String> = restored_servers
            .iter()
            .filter(|server| {
                current_hashes
                    .get(server.id.as_str())
                    .is_some_and(|hash| *hash != server.token_hash)
            })
            .map(|server| server.name.clone())
            .collect();
        names.sort();
        names.dedup();

        let restored_ids: HashSet<&str> = restored_servers
            .iter()
            .map(|server| server.id.as_str())
            .collect();
        let mut removed: Vec<RemovedServerPreview> = current_servers
            .iter()
            .filter(|server| !restored_ids.contains(server.id.as_str()))
            .map(|server| RemovedServerPreview {
                id: server.id.clone(),
                name: server.name.clone(),
                reason: "not_in_backup",
            })
            .collect();
        removed.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));

        Ok::<RestorePreview, anyhow::Error>(RestorePreview {
            settings_diff,
            servers_needing_token_refresh: names,
            servers_removed_by_restore: removed,
        })
    }
    .await;
    restored.close().await;
    Ok(result?)
}

/// 白名单数量的展示文案（中英双语）。
fn public_visible_label(count: i64) -> String {
    format!("公开 {count} 台 / {count} public")
}

/// `GET /api/v1/backup/info`：当前库大小与待恢复状态。
///
/// `db_bytes` 必须反映真实数据量：WAL 模式下主库文件可能只有 4 KB，直接
/// `stat` 主库会把几百 KB 的数据报成 4 KB。这里用
/// `PRAGMA page_count * page_size`（含 WAL 中已提交的页），口径与下载的
/// `VACUUM INTO` 快照一致。
pub async fn info(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let db_path = backup_db_path(&state)?;
    let db_bytes = repo::backup::database_bytes(&state.db.pool).await?;
    Ok(Json(json!({
        "db_bytes": db_bytes,
        "too_large": db_bytes > state.max_backup_bytes,
        // 实际上限：默认 2 GiB，可被 PIERWAVE_BACKUP_MAX_BYTES 覆盖。
        // 前端据此在管理员点导出前提示，不写死 512 MB。
        "max_bytes": state.max_backup_bytes,
        "max_mb": state.max_backup_bytes / (1024 * 1024),
        "pending": pending_info(&db_path),
    })))
}

/// `DELETE /api/v1/backup/restore`：取消待恢复文件。
pub async fn cancel_restore(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    // 与上传落位/恢复预览共用同一把锁：取消不会插进正在落位的上传中间。
    let _guard = state.restore_lock.clone().lock_owned().await;
    let db_path = backup_db_path(&state)?;
    let pending = backup::pending_path(&db_path);
    if !pending.exists() {
        return Err(AppError::coded(
            "backup.restore_no_pending",
            None,
            "没有待恢复的备份",
        ));
    }
    let bytes = std::fs::metadata(&pending)
        .map(|meta| meta.len())
        .unwrap_or(0);
    let identity = backup::load_pending_identity(&db_path);
    std::fs::remove_file(&pending)?;
    // 主文件删除后，身份 sidecar 与可能存在的旁路文件一并清掉，避免下一次
    // 落位或旧 pending 兼容逻辑读到过期记录。
    let meta = backup::pending_identity_path(&db_path);
    for sidecar in [
        meta,
        append_path_suffix(&pending, "-wal"),
        append_path_suffix(&pending, "-shm"),
        append_path_suffix(&pending, "-journal"),
    ] {
        if sidecar.exists() {
            if let Err(error) = std::fs::remove_file(&sidecar) {
                tracing::warn!(
                    path = %sidecar.display(),
                    %error,
                    "清理待恢复备份的旁路/身份文件失败"
                );
            }
        }
    }
    audit::record(
        &state,
        &user.0,
        "backup.restore.cancel",
        "backup",
        json!({
            "bytes": bytes,
            "sha256": identity.as_ref().map(|identity| identity.sha256.clone()),
        }),
    )
    .await;
    Ok(Json(json!({
        "cancelled": true,
        "sha256": identity.map(|identity| identity.sha256),
    })))
}

/// `GET /api/v1/backup/remote`：异地备份状态与最近文件列表。
///
/// `last_success_at` / `last_error` 来自持久化状态；`files` 实时 PROPFIND，
/// 远端不可达时返回空列表而不是让整个设置卡报错。
pub async fn remote_status(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let settings = state.settings.get_or_load(&state.db).await;
    let meta = crate::remote_backup::load_meta(&state.db.pool).await;
    let files = crate::remote_backup::list_managed_files(&settings).await;
    Ok(Json(remote_status_json(&meta, &files)))
}

fn remote_status_json(
    meta: &crate::remote_backup::RemoteBackupMeta,
    files: &[pierwave_domain::remote_backup::RemoteFile],
) -> Value {
    let files: Vec<Value> = files
        .iter()
        .map(|file| {
            json!({
                "name": file.name,
                "size": file.size,
                "modified": file.modified,
            })
        })
        .collect();
    json!({
        "last_success_at": meta.last_success_at,
        "last_failure_at": meta.last_failure_at,
        "last_error": if meta.last_error.is_empty() {
            Value::Null
        } else {
            Value::String(meta.last_error.clone())
        },
        "files": files,
    })
}

/// `POST /api/v1/backup/remote/test`：测试已保存的 WebDAV 配置。
///
/// 连接失败是**业务结果**（200 + `ok: false`），不是接口错误：卡片要显示原因。
pub async fn remote_test(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    // 秘密解不开时不能回落成「未配置」：那会把密钥问题误导成填表问题。
    // 但只有 WebDAV 密码与这次测试有关；Webhook / Telegram 坏了仍应能测连接。
    let settings = match state.settings.get_or_load_for_background(&state.db).await {
        Ok(settings) => settings,
        Err(error) if !error.has(crate::routes::settings::BACKUP_WEBDAV_PASSWORD_KEY) => {
            state.settings.get_or_load(&state.db).await
        }
        Err(error) => {
            return Err(crate::remote_backup::RunError::Secret(error).into_app_error());
        }
    };
    match crate::remote_backup::test_connection(&settings).await {
        Ok(()) => Ok(Json(json!({ "ok": true, "error": Value::Null }))),
        Err(crate::remote_backup::RunError::NotConfigured(message)) => Err(AppError::coded(
            "backup.remote_not_configured",
            None,
            message,
        )),
        Err(crate::remote_backup::RunError::Failed(message)) => {
            Ok(Json(json!({ "ok": false, "error": message })))
        }
        Err(crate::remote_backup::RunError::Secret(error)) => {
            Err(crate::remote_backup::RunError::Secret(error).into_app_error())
        }
        Err(error @ crate::remote_backup::RunError::TooLarge { .. }) => {
            // `test_connection` 不会产生这个分支，但保持映射完整：真出现时
            // 也应是 400 超限，而不是逐层手写一个 500。
            Err(error.into_app_error())
        }
        Err(crate::remote_backup::RunError::Busy) => Err(AppError::conflict(
            "backup.remote_busy",
            None,
            "已有备份正在上传，请稍后重试 / An upload is already running",
        )),
    }
}

/// `POST /api/v1/backup/remote/run`：立即生成并上传一次备份。
pub async fn remote_run(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let outcome = crate::remote_backup::run_now(&state, crate::remote_backup::Trigger::Manual)
        .await
        .map_err(crate::remote_backup::RunError::into_app_error)?;

    audit::record(
        &state,
        &user.0,
        "backup.remote.upload",
        "backup",
        json!({
            "file": outcome.file_name,
            "bytes": outcome.bytes,
            "deleted": outcome.deleted.len(),
        }),
    )
    .await;

    Ok(Json(json!({
        "ok": true,
        "file": {
            "name": outcome.file_name,
            "size": outcome.bytes,
            "uploaded_at": outcome.uploaded_at,
        },
        "deleted": outcome.deleted,
        "files": outcome.files.iter().map(|file| json!({
            "name": file.name,
            "size": file.size,
            "modified": file.modified,
        })).collect::<Vec<Value>>(),
    })))
}

fn backup_db_path(state: &AppState) -> AppResult<PathBuf> {
    state.db.file_path().map(Path::to_path_buf).ok_or_else(|| {
        AppError::coded(
            "backup.in_memory_unsupported",
            None,
            "当前数据库是内存库，不支持备份与恢复",
        )
    })
}

/// 备份里的秘密值来自另一把主密钥：拒绝恢复，并告诉管理员怎么带上原密钥。
fn restore_key_mismatch_error(keys: Vec<String>) -> AppError {
    let keys_text = keys.join(", ");
    AppError::coded(
        "backup.key_mismatch",
        Some(json!({ "keys": keys })),
        format!(
            "备份来自另一把主密钥（无法解密：{keys_text}）。请同时提供原实例的 secret.key，\
             或设置相同的 PIERWAVE_SECRET_KEY 后重试；确认要丢弃旧秘密可加 ?force=true。 / \
             The backup was encrypted with another master key ({keys_text}). Provide the \
             original secret.key or the same PIERWAVE_SECRET_KEY, or append ?force=true to \
             discard the old secrets."
        ),
    )
}

/// 恢复校验失败的错误码：文案保持原样（便于排障），只按原因归类。
///
/// 领域层现在会直接给出 `DomainError`（优先使用其 code/params）；字符串匹配
/// 只作为旧错误链的兜底，行为与以前一致。
fn restore_validation_error(error: anyhow::Error, max_bytes: u64) -> AppError {
    if let Some(domain) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<DomainError>())
    {
        return AppError::coded(
            domain.code,
            domain.params_option(),
            format!("备份文件校验失败：{}", domain.message),
        );
    }
    let message = format!("备份文件校验失败：{error:#}");
    if message.contains("文件头不是 SQLite format 3") {
        AppError::coded("backup.restore_bad_header", None, message)
    } else if message.contains("备份缺少必需的表") {
        AppError::coded("backup.restore_missing_tables", None, message)
    } else if message.contains("迁移版本") {
        let numbers: Vec<i64> = message
            .split(|c: char| !c.is_ascii_digit())
            .filter_map(|part| part.parse::<i64>().ok())
            .collect();
        // 前端要按 params 插值，缺了就只能回落中文原文
        AppError::coded(
            "backup.restore_migration_too_new",
            Some(json!({
                "version": numbers.first().copied().unwrap_or_default(),
                "supported": numbers.get(1).copied().unwrap_or_default(),
            })),
            message,
        )
    } else if message.contains("超过") && message.contains("上限") {
        restore_too_large_error(max_bytes, message)
    } else {
        AppError::coded("backup.restore_invalid", None, message)
    }
}

/// gzip 解压失败：超过上限与坏包分开，其余归入解压失败。
fn restore_gunzip_error(message: String, max_bytes: u64) -> AppError {
    if message.contains("超过") && message.contains("上限") {
        restore_too_large_error(max_bytes, message)
    } else {
        AppError::coded("backup.restore_bad_gzip", None, message)
    }
}

/// 上限的人类可读形式；与领域层 `backup::max_bytes_text` 保持一致。
fn max_bytes_text(max_bytes: u64) -> String {
    if max_bytes >= 1024 * 1024 {
        format!("{} MB", max_bytes / (1024 * 1024))
    } else {
        format!("{max_bytes} 字节")
    }
}

/// 恢复超限的统一错误：`max_bytes` / `max_mb` 必须与 `/backup/info` 和导出
/// 使用同一个 state 配置，前端才能插值出正确上限。
fn restore_too_large_error(max_bytes: u64, message: String) -> AppError {
    AppError::coded(
        "backup.restore_too_large",
        Some(json!({
            "max_bytes": max_bytes,
            "max_mb": max_bytes / (1024 * 1024),
        })),
        message,
    )
}

fn parent_dir(db_path: &Path) -> &Path {
    db_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn append_path_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// 已有待恢复备份且未显式 `overwrite=true`：409，不覆盖已有 pending。
fn restore_pending_exists_error() -> AppError {
    AppError::conflict(
        "backup.restore_pending_exists",
        None,
        "已有一个待恢复的备份尚未应用；如确认覆盖请加 ?overwrite=true / \
         A restore is already pending; append ?overwrite=true to replace it",
    )
}

/// 恢复落位错误：已有 pending 的竞争返回 409；同步失败保留 500
/// `backup.restore_sync_failed`；其它落位/权限错误也带可读原因，不误报成功。
fn restore_landing_error(error: anyhow::Error, parent: &Path) -> AppError {
    if let Some(domain) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<DomainError>())
    {
        if domain.code == "backup.restore_pending_exists" {
            return AppError::conflict(domain.code, domain.params_option(), domain.message.clone());
        }
        if domain.code == "backup.restore_sync_failed" {
            return AppError::internal_coded(
                domain.code,
                domain.params_option(),
                domain.message.clone(),
            );
        }
    }
    AppError::internal_coded(
        "backup.restore_sync_failed",
        Some(json!({ "path": parent.display().to_string() })),
        format!("{error:#}"),
    )
}

fn pending_info(db_path: &Path) -> Value {
    let pending = backup::pending_path(db_path);
    match std::fs::metadata(&pending) {
        Ok(meta) if meta.is_file() => {
            // sidecar 缺失（旧版本落位的 pending / 手工放置）时摘要为 null，
            // 但仍正常报告 pending 状态；启动应用阶段同样兼容这类旧 pending。
            let identity = backup::load_pending_identity(db_path);
            json!({
                "uploaded_at": uploaded_at(&pending),
                "bytes": meta.len(),
                "sha256": identity.as_ref().map(|identity| identity.sha256.clone()),
                "archive_sha256": identity
                    .as_ref()
                    .and_then(|identity| identity.archive_sha256.clone()),
            })
        }
        _ => Value::Null,
    }
}

fn uploaded_at(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

/// 上传体的真实格式；按内容判断，不看扩展名。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UploadFormat {
    /// 本产品的 `MAGIC | VERSION | NONCE | CIPHERTEXT` 信封（默认导出格式）。
    Encrypted,
    /// 历史明文备份：gzip 压缩的 SQLite。
    Gzip,
    /// 更早的裸 `.db` 上传。
    Raw,
}

fn upload_format(path: &Path) -> AppResult<UploadFormat> {
    let mut header = [0u8; 4];
    let mut file = std::fs::File::open(path)?;
    let read = file.read(&mut header)?;
    if read == header.len() && header == secret_box::MAGIC {
        return Ok(UploadFormat::Encrypted);
    }
    if read >= backup::GZIP_MAGIC.len() && header[..2] == backup::GZIP_MAGIC {
        return Ok(UploadFormat::Gzip);
    }
    Ok(UploadFormat::Raw)
}

/// 解密失败对外的统一错误：不透露主密钥、密文细节或具体失败原因。
fn restore_decrypt_error() -> AppError {
    AppError::coded(
        "backup.restore_decrypt_failed",
        None,
        "备份解密失败：主密钥与备份不匹配，或文件已损坏 / \
         The backup cannot be decrypted: the master key does not match, or the file is corrupted",
    )
}

/// 一次写入并 sync，权限走 `open_private_file`（0600）。
fn write_private_bytes(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let mut file = fs_security::open_private_file(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

/// 读取 gzip 产物并封装成信封；只在 `spawn_blocking` 里调用。
///
/// 原地加密整份明文并直接写「头部 + 密文」，避免 `seal()` 之外的整份密文
/// 再分配；信封格式与 `secret_box::seal` 逐字节一致。
fn seal_file_to(source: &Path, target: &Path, key: &SecretKey) -> AppResult<()> {
    let mut plaintext = std::fs::read(source)?;
    let header = secret_box::seal_in_place(key, &mut plaintext);
    let mut file = fs_security::open_private_file(target)?;
    file.write_all(&header)?;
    file.write_all(&plaintext)?;
    file.sync_all()?;
    Ok(())
}

/// gzip 到目标文件并 sync；失败时把半成品删掉，避免残留临时文件。
fn gzip_file_to(source: &Path, target: &Path) -> AppResult<()> {
    let result = (|| -> std::io::Result<()> {
        let mut input = std::fs::File::open(source)?;
        let output = fs_security::open_private_file(target)?;
        let mut encoder = GzEncoder::new(output, Compression::default());
        std::io::copy(&mut input, &mut encoder)?;
        let output = encoder.finish()?;
        output.sync_all()?;
        Ok(())
    })();
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = std::fs::remove_file(target);
            Err(error.into())
        }
    }
}

/// gzip 解压到临时文件，返回解压后字节数；超过上限直接拒绝（防 zip bomb）。
///
/// `max_bytes` 由调用方传入，与导出 / `/backup/info` 共用 state 配置；测试可
/// 注入很小的值覆盖超限路径。任何失败都删除 `target`：调用方即便忘了守卫，
/// 也不能把解压到一半的明文业务数据库留在磁盘上。
fn gunzip_file(source: &Path, target: &Path, max_bytes: u64) -> Result<u64, String> {
    let result = (|| -> Result<u64, String> {
        let input =
            std::fs::File::open(source).map_err(|error| format!("打开上传文件失败：{error}"))?;
        let mut decoder = GzDecoder::new(input);
        let mut output = fs_security::open_private_file(target)
            .map_err(|error| format!("创建临时文件失败：{error}"))?;
        let mut limited = (&mut decoder).take(max_bytes.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut output)
            .map_err(|error| format!("gzip 解压失败：{error}"))?;
        output
            .sync_all()
            .map_err(|error| format!("写入临时文件失败：{error}"))?;
        if copied > max_bytes {
            return Err(format!(
                "解压后的数据库超过 {} MB 上限",
                max_bytes / (1024 * 1024)
            ));
        }
        Ok(copied)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(target);
    }
    result
}

/// 流式落盘，边写边计数并计算摘要，避免把整个上传体（最大 2 GiB）读进内存。
async fn save_body(body: Body, target: &Path, max_bytes: u64) -> AppResult<u64> {
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        options.mode(fs_security::PRIVATE_FILE_MODE);
    }
    let mut file = options.open(target).await?;
    // `create(true)` 不会修改已存在文件的权限；落盘前先收紧，避免窗口期可读。
    fs_security::ensure_private_file(target)?;
    let mut stream = body.into_data_stream();
    let mut total: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk
            .map_err(|_| AppError::coded("backup.restore_read_failed", None, "读取上传内容失败"))?;
        total = total.saturating_add(chunk.len() as u64);
        if total > max_bytes {
            return Err(restore_too_large_error(
                max_bytes,
                format!("备份文件超过 {} 上限", max_bytes_text(max_bytes)),
            ));
        }
        file.write_all(&chunk)
            .await
            .map_err(|error| AppError::Internal(error.into()))?;
    }
    file.flush()
        .await
        .map_err(|error| AppError::Internal(error.into()))?;
    file.sync_all()
        .await
        .map_err(|error| AppError::Internal(error.into()))?;
    Ok(total)
}

/// 临时文件守卫：无论成功、失败还是 panic 展开都尽量删掉半成品。
struct TempFile {
    path: PathBuf,
}

impl TempFile {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::repo;
    use pierwave_domain::repo::users::{self, NewUser};
    use pierwave_domain::Db;
    use sha2::{Digest, Sha256};

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "pierwave-route-backup-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn db_path(&self) -> PathBuf {
            self.path.join("pierwave.db")
        }

        fn file(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    async fn setup(tag: &str) -> (TestDir, Router, AppState, String) {
        setup_with_limit(tag, u64::MAX).await
    }

    /// 上限可注入：测试用很小的值覆盖超限路径，不必真的造 512 MB 的库。
    async fn setup_with_limit(
        tag: &str,
        max_backup_bytes: u64,
    ) -> (TestDir, Router, AppState, String) {
        let dir = TestDir::new(tag);
        let db = Db::connect(&format!("sqlite://{}?mode=rwc", dir.db_path().display()))
            .await
            .unwrap();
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
        let mut state = AppState::new(db, "web/dist");
        state.max_backup_bytes = max_backup_bytes;
        // 重试退避压到毫秒级：单测不真的等 2s + 4s。
        state.remote_backup = crate::state::RemoteBackupRuntime::default().fast_retry();
        let app = crate::app::router(state.clone());
        (
            dir,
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
        body: Vec<u8>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 32 * 1024 * 1024)
            .await
            .unwrap()
            .to_vec();
        (status, headers, bytes)
    }

    fn json(bytes: &[u8]) -> Value {
        serde_json::from_slice(bytes).unwrap()
    }

    fn gunzip(bytes: &[u8]) -> Vec<u8> {
        let mut decoder = GzDecoder::new(bytes);
        let mut raw = Vec::new();
        decoder.read_to_end(&mut raw).unwrap();
        raw
    }

    /// 临时文件都以 `.pierwave-` 开头；正常路径结束后不应残留。
    fn leftover_temp_files(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".pierwave-"))
            .collect()
    }

    async fn export_bytes(app: &Router, cookie: &str) -> Vec<u8> {
        let (status, _, body) =
            request(app, Some(cookie), Method::GET, "/api/v1/backup", Vec::new()).await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        body
    }

    /// 默认导出必须是加密信封：不能是 gzip，更不能是明文 SQLite。
    #[tokio::test]
    async fn export_returns_encrypted_gzipped_sqlite_snapshot() {
        let (dir, app, state, cookie) = setup("export").await;
        let (status, headers, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap(),
            "application/octet-stream"
        );
        let disposition = headers
            .get(header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            disposition.starts_with("attachment; filename=\"pierwave-backup-"),
            "实际：{disposition}"
        );
        assert!(
            disposition.ends_with(".db.gz.enc\""),
            "默认必须输出加密备份：{disposition}"
        );
        assert!(
            body.starts_with(&secret_box::MAGIC),
            "导出内容必须是加密信封"
        );
        assert!(
            !gzip_magic(&body),
            "加密备份不能以 gzip 魔数开头（那说明没加密）"
        );
        assert!(
            !body.starts_with(backup::SQLITE_MAGIC),
            "加密备份不能是明文 SQLite"
        );

        // 用服务端主密钥解密后，得到 gzip → SQLite。
        let gz = secret_box::open(state.db.secret_key(), &body).unwrap();
        assert!(gzip_magic(&gz));
        let raw = gunzip(&gz);
        assert!(raw.starts_with(backup::SQLITE_MAGIC));
        assert!(
            leftover_temp_files(&dir.path).is_empty(),
            "导出后临时快照应被删除：{:?}",
            leftover_temp_files(&dir.path)
        );
        let snapshot = dir.file("downloaded.db");
        std::fs::write(&snapshot, &raw).unwrap();
        let db = Db::connect(&format!("sqlite://{}?mode=rwc", snapshot.display()))
            .await
            .unwrap();
        assert!(repo::backup::table_exists(&db.pool, "users").await.unwrap());
        db.pool.close().await;
    }

    /// 备份链路上的临时文件都含完整业务数据：上传临时体、gzip 产物、待恢复文件。
    #[cfg(unix)]
    #[tokio::test]
    async fn backup_temp_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("temp-perm");
        let upload = dir.file("upload.tmp");
        save_body(Body::from("payload"), &upload, u64::MAX)
            .await
            .unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&upload), 0o600, "上传临时文件必须是 0600");

        let gz = dir.file("backup.db.gz");
        gzip_file_to(&upload, &gz).unwrap();
        assert_eq!(mode(&gz), 0o600, "gzip 产物必须是 0600");
    }

    #[tokio::test]
    async fn rejects_bad_uploads_with_specific_reasons() {
        let (dir, app, _state, cookie) = setup("reject").await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            b"this is not a database".to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("SQLite format 3"), "实际：{message}");
        assert_eq!(json(&body)["code"], "backup.restore_bad_header");

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("为空"), "实际：{message}");
        assert_eq!(json(&body)["code"], "backup.restore_invalid");

        // 合法 SQLite，但没有 users / _sqlx_migrations。
        let tableless_path = dir.file("tableless.db");
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&tableless_path)
            .create_if_missing(true);
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE dummy (id INTEGER PRIMARY KEY)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            std::fs::read(&tableless_path).unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("users"), "实际：{message}");
        assert!(message.contains("_sqlx_migrations"), "实际：{message}");
        assert_eq!(json(&body)["code"], "backup.restore_missing_tables");

        assert!(
            !backup::pending_path(&dir.db_path()).exists(),
            "失败的上传不能留下待恢复文件"
        );
    }

    /// B18：缺 `settings` 等必需表要在恢复校验阶段返回 400 + code，
    /// 而不是等秘密扫描 / 启动后才 500。
    #[tokio::test]
    async fn restore_rejects_backup_missing_settings_table() {
        let (dir, app, _state, cookie) = setup("missing-settings").await;
        let path = dir.file("missing-settings.db");
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        for sql in [
            "CREATE TABLE users (id TEXT PRIMARY KEY)",
            "CREATE TABLE servers (id TEXT PRIMARY KEY)",
            "CREATE TABLE _sqlx_migrations (
                 version INTEGER PRIMARY KEY, description TEXT, success INTEGER,
                 checksum BLOB, execution_time INTEGER)",
        ] {
            sqlx::query(sql).execute(&pool).await.unwrap();
        }
        pool.close().await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            std::fs::read(&path).unwrap(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "{}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(json(&body)["code"], "backup.restore_missing_tables");
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("settings"), "实际：{message}");
        assert!(!backup::pending_path(&dir.db_path()).exists());
    }

    #[tokio::test]
    async fn rejects_backup_with_future_migration_version() {
        let (dir, app, _state, cookie) = setup("future").await;
        let future_path = dir.file("future.db");
        let db = Db::connect(&format!("sqlite://{}?mode=rwc", future_path.display()))
            .await
            .unwrap();
        db.migrate().await.unwrap();
        sqlx::query(
            "INSERT INTO _sqlx_migrations
                (version, description, success, checksum, execution_time)
             VALUES (?, 'from the future', 1, ?, 0)",
        )
        .bind(pierwave_domain::latest_migration_version() + 1)
        .bind(Vec::<u8>::new())
        .execute(&db.pool)
        .await
        .unwrap();
        // 走和真实备份相同的 VACUUM INTO 路径，避免 WAL 旁路文件干扰测试。
        let future_snapshot = dir.file("future-snapshot.db");
        backup::create_snapshot(&db.pool, &future_snapshot)
            .await
            .unwrap();
        db.pool.close().await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            std::fs::read(&future_snapshot).unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("迁移版本"), "实际：{message}");
        assert!(message.contains("高于当前程序支持"), "实际：{message}");
        assert_eq!(json(&body)["code"], "backup.restore_migration_too_new");
    }

    #[tokio::test]
    async fn gzip_upload_creates_pending_info_and_cancel() {
        let (dir, app, state, cookie) = setup("pending").await;
        let gz = export_bytes(&app, &cookie).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            gz,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert_eq!(json(&body)["restart_required"], true);

        let pending = backup::pending_path(&dir.db_path());
        assert!(pending.exists(), "上传成功后应生成待恢复文件");
        assert!(std::fs::read(&pending)
            .unwrap()
            .starts_with(backup::SQLITE_MAGIC));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&pending).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, ".restore-pending 必须是 0600");
        }

        assert!(
            leftover_temp_files(&dir.path).is_empty(),
            "上传落位后临时文件应被删除：{:?}",
            leftover_temp_files(&dir.path)
        );

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);
        assert!(info["db_bytes"].as_u64().unwrap() > 0);
        assert!(info["pending"].is_object(), "info：{info}");
        assert_eq!(
            info["pending"]["bytes"].as_u64().unwrap(),
            std::fs::metadata(&pending).unwrap().len()
        );
        assert!(info["pending"]["uploaded_at"].as_i64().unwrap() > 0);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            "/api/v1/backup/restore",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert_eq!(json(&body)["cancelled"], true);
        assert!(!pending.exists(), "取消后待恢复文件应被删除");

        let (_, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert!(json(&body)["pending"].is_null());

        let actions: Vec<String> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect();
        for action in [
            "backup.export",
            "backup.restore.schedule",
            "backup.restore.cancel",
        ] {
            assert!(actions.contains(&action.to_string()), "缺少审计：{action}");
        }
    }

    /// 解压超限与解压失败走同一套清理逻辑：半成品临时库必须删掉。
    #[test]
    fn oversized_gunzip_removes_partial_target() {
        let dir = TestDir::new("gunzip-limit");
        let source = dir.file("bomb.gz");
        let target = dir.file("raw.db");
        {
            let file = std::fs::File::create(&source).unwrap();
            let mut encoder = GzEncoder::new(file, Compression::default());
            encoder.write_all(&[0u8; 64]).unwrap();
            encoder.finish().unwrap();
        }

        let error = gunzip_file(&source, &target, 8).unwrap_err();
        assert!(error.contains("超过"), "{error}");
        assert!(!target.exists(), "超限时不能留下解压到一半的临时库");
    }

    /// 坏 gzip 在解压时就会失败：写了一半的明文临时库必须被守卫删掉。
    #[tokio::test]
    async fn failed_gzip_restore_leaves_no_temp_files() {
        let (dir, app, _state, cookie) = setup("bad-gzip").await;
        let malformed = vec![0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff];

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            malformed,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "{}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(json(&body)["code"], "backup.restore_bad_gzip");
        assert!(
            leftover_temp_files(&dir.path).is_empty(),
            "解压失败后不能留下明文临时库：{:?}",
            leftover_temp_files(&dir.path)
        );
        assert!(!backup::pending_path(&dir.db_path()).exists());
    }

    #[tokio::test]
    async fn raw_database_upload_is_accepted() {
        let (dir, app, state, cookie) = setup("raw").await;
        let encrypted = export_bytes(&app, &cookie).await;
        let gz = secret_box::open(state.db.secret_key(), &encrypted).unwrap();
        let raw = gunzip(&gz);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            raw,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert!(backup::pending_path(&dir.db_path()).exists());
    }

    /// 恢复别的实例导出的库（秘密用另一把密钥加密）必须在 rename 前拒绝；
    /// `?force=true` 是显式覆盖，允许丢弃旧秘密但响应必须带 warning。
    #[tokio::test]
    async fn restore_rejects_another_master_key_and_force_is_explicit() {
        let (dir, app, state, cookie) = setup("key-mismatch").await;

        // 另一个目录里的实例：它有自己的 secret.key 和加密设置。
        let other_dir = TestDir::new("key-mismatch-other");
        let other = Db::connect(&format!(
            "sqlite://{}?mode=rwc",
            other_dir.db_path().display()
        ))
        .await
        .unwrap();
        other.migrate().await.unwrap();
        let secret = "123456:belongs-to-another-instance";
        for (key, value) in [
            ("telegram_bot_token", secret),
            ("hmac_secret_v1", "other-instance-hmac"),
        ] {
            repo::settings::set(
                &other.pool,
                key,
                &secret_box::encrypt_setting(other.secret_key(), value),
            )
            .await
            .unwrap();
        }
        let foreign = dir.file("foreign.db");
        backup::create_snapshot(&other.pool, &foreign)
            .await
            .unwrap();
        other.pool.close().await;
        let bytes = std::fs::read(&foreign).unwrap();

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            bytes.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.key_mismatch");
        assert_eq!(
            payload["params"]["keys"],
            json!(["hmac_secret_v1", "telegram_bot_token"])
        );
        let message = payload["error"].as_str().unwrap();
        assert!(
            message.contains("另一把主密钥"),
            "错误要说明原因：{message}"
        );
        assert!(
            message.contains("secret.key") && message.contains("PIERWAVE_SECRET_KEY"),
            "错误要给出可操作指引：{message}"
        );
        assert!(!message.contains(secret), "错误不能泄露旧秘密：{message}");
        assert!(
            !backup::pending_path(&dir.db_path()).exists(),
            "校验失败不能留下待恢复文件"
        );

        // force：管理员确认丢弃旧秘密。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore?force=true",
            bytes,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        let payload = json(&body);
        assert_eq!(payload["restart_required"], true);
        assert!(
            payload["warning"].as_str().unwrap().contains("force=true"),
            "force 必须在响应里带 warning：{payload}"
        );
        let pending = backup::pending_path(&dir.db_path());
        assert!(pending.exists());
        // force = 丢弃旧秘密：待恢复库里不应再有解不开的 enc:v1 行（含 hmac）。
        assert!(
            backup::unreadable_encrypted_settings(&pending, state.db.secret_key())
                .await
                .unwrap()
                .is_empty(),
            "force 后仍存在无法解密的秘密行"
        );
    }

    /// T1：恢复审计只列「解不开的秘密键名」，不落旧秘密的明文或密文。
    ///
    /// 用另一把主密钥加密的备份来触发非空的 `unreadable_secrets`：这是恢复
    /// 审计里唯一会带秘密相关内容的字段，必须只有键名。
    #[tokio::test]
    async fn restore_audit_detail_lists_secret_keys_without_values() {
        let (dir, app, state, cookie) = setup("restore-audit").await;

        let other_dir = TestDir::new("restore-audit-other");
        let other = Db::connect(&format!(
            "sqlite://{}?mode=rwc",
            other_dir.db_path().display()
        ))
        .await
        .unwrap();
        other.migrate().await.unwrap();
        let token_canary = "123456:tok-canary";
        let hmac_canary = "hmac-canary";
        for (key, value) in [
            ("telegram_bot_token", token_canary),
            ("hmac_secret_v1", hmac_canary),
        ] {
            repo::settings::set(
                &other.pool,
                key,
                &secret_box::encrypt_setting(other.secret_key(), value),
            )
            .await
            .unwrap();
        }
        let foreign = dir.file("foreign.db");
        backup::create_snapshot(&other.pool, &foreign)
            .await
            .unwrap();
        other.pool.close().await;
        let bytes = std::fs::read(&foreign).unwrap();
        let uploaded_bytes = bytes.len() as u64;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore?force=true",
            bytes,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

        let entry = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.action == "backup.restore.schedule")
            .expect("恢复必须写审计");
        assert_eq!(entry.target.as_deref(), Some("backup"));
        let detail = entry.detail.expect("backup.restore.schedule 必须带 detail");
        assert_eq!(detail["bytes"].as_u64(), Some(uploaded_bytes));
        assert_eq!(detail["compressed"], false, "裸 SQLite 上传：{detail}");
        assert_eq!(detail["encrypted"], false, "裸 SQLite 上传：{detail}");
        assert_eq!(detail["forced"], true);
        assert_eq!(
            detail["unreadable_secrets"],
            json!(["hmac_secret_v1", "telegram_bot_token"]),
            "只能记录键名：{detail}"
        );
        assert!(
            detail["settings_changed"].is_u64(),
            "只记录变化数量：{detail}"
        );
        assert!(
            detail["servers_needing_token_refresh"].is_u64(),
            "只记录需要刷新的服务器数量：{detail}"
        );
        // 除上述字段外不能夹带别的内容（键名不许变成「键: 值」）。
        assert_eq!(
            detail
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec![
                "archive_sha256",
                "bytes",
                "compressed",
                "encrypted",
                "forced",
                "overwritten",
                "servers_needing_token_refresh",
                "servers_removed_by_restore",
                "settings_changed",
                "sha256",
                "unreadable_secrets",
            ],
            "{detail}"
        );
        assert_eq!(detail["overwritten"], false);
        assert_eq!(
            detail["sha256"].as_str().unwrap().len(),
            64,
            "待恢复数据库摘要应为 SHA-256 十六进制：{detail}"
        );
        assert_eq!(detail["archive_sha256"].as_str().unwrap().len(), 64);
        let rendered = detail.to_string();
        assert!(
            !rendered.contains(token_canary),
            "审计泄露了 Token：{rendered}"
        );
        assert!(
            !rendered.contains(hmac_canary),
            "审计泄露了 hmac：{rendered}"
        );
        assert!(
            !rendered.contains("enc:v1:"),
            "审计混入了可逆密文：{rendered}"
        );
    }

    /// 手动异地备份 / 测试连接遇到秘密解不开：400 + 明确错误码，不是 502/「未配置」。
    #[tokio::test]
    async fn remote_backup_secret_errors_are_not_misreported() {
        let (_dir, app, state, cookie) = setup("remote-secret-error").await;
        let other = SecretKey::generate().unwrap();
        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            (
                "backup_webdav_url",
                "https://dav.example.test/dav".to_string(),
            ),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }
        repo::settings::set(
            &state.db.pool,
            "backup_webdav_password",
            &secret_box::encrypt_setting(&other, "webdav-secret-canary"),
        )
        .await
        .unwrap();

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/test",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(json(&body)["code"], "settings.secret_decrypt_failed");
        let message = json(&body)["error"].as_str().unwrap().to_string();
        assert!(message.contains("主密钥"), "{message}");
        assert!(!message.contains("未配置"), "不能误导成未配置：{message}");
        assert!(!message.contains("webdav-secret-canary"));

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(json(&body)["code"], "settings.secret_decrypt_failed");
        assert_ne!(status, StatusCode::BAD_GATEWAY, "秘密问题不能报 502");
    }

    /// 篡改加密备份的任意一字节：解密必须失败，错误可读且不泄露细节。
    #[tokio::test]
    async fn tampered_encrypted_backup_is_rejected_with_readable_error() {
        let (dir, app, _state, cookie) = setup("tamper").await;
        let mut body = export_bytes(&app, &cookie).await;
        assert!(body.starts_with(&secret_box::MAGIC));
        let last = body.len() - 1;
        body[last] ^= 0x01;

        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            body,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let payload = json(&response);
        assert_eq!(payload["code"], "backup.restore_decrypt_failed");
        let message = payload["error"].as_str().unwrap();
        assert!(message.contains("解密失败"), "错误要可读：{message}");
        assert!(
            message.contains("主密钥") || message.contains("损坏"),
            "错误要说明可能原因：{message}"
        );
        assert!(
            !message.contains("PWSB") && !message.contains("tag"),
            "错误不能透露密文/实现细节：{message}"
        );
        assert!(
            !backup::pending_path(&dir.db_path()).exists(),
            "解密失败不能留下待恢复文件"
        );
    }

    /// 关闭 `backup_encrypt` 后：导出是明文 `.db.gz`，且这份旧格式仍可恢复。
    #[tokio::test]
    async fn disabling_backup_encryption_outputs_plaintext_and_still_restores() {
        let (dir, app, state, cookie) = setup("plain-export").await;
        repo::settings::set(&state.db.pool, "backup_encrypt", "0")
            .await
            .unwrap();

        let (status, headers, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap(),
            "application/gzip"
        );
        let disposition = headers
            .get(header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            disposition.ends_with(".db.gz\""),
            "关闭加密后必须是 .db.gz：{disposition}"
        );
        assert!(gzip_magic(&body), "关闭加密后必须是明文 gzip");
        assert!(!body.starts_with(&secret_box::MAGIC));

        // 旧的明文 .db.gz 备份（这里就是关闭加密后的导出）仍然可以恢复。
        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        assert!(backup::pending_path(&dir.db_path()).exists());
    }

    /// R2/R3：恢复响应必须给出设置回退摘要（秘密只出键名）和需要刷新 token
    /// 的服务器数量/名称（不含 hash）。
    #[tokio::test]
    async fn restore_response_reports_settings_rollback_and_token_refresh() {
        let (dir, app, state, cookie) = setup("restore-preview").await;

        let (hk1, _) = repo::servers::create(&state.db.pool, "hk-1", "1.1.1.1", "external")
            .await
            .unwrap();
        let (hk2, _) = repo::servers::create(&state.db.pool, "hk-2", "2.2.2.2", "external")
            .await
            .unwrap();
        // 备份里的白名单：只公开 1 台。
        repo::servers::replace_public_visible(&state.db.pool, std::slice::from_ref(&hk1.id))
            .await
            .unwrap();
        // 备份里的设置（故意与当前值不同）。
        for (key, value) in [
            ("panel_name", "BeforeRestore"),
            ("public_status_enabled", "0"),
            ("public_billing_visible", "0"),
            ("telegram_bot_enabled", "1"),
            ("backup_webdav_enabled", "1"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        repo::settings::set(
            &state.db.pool,
            "telegram_bot_token",
            &secret_box::encrypt_setting(state.db.secret_key(), "old-secret-canary"),
        )
        .await
        .unwrap();

        let backup = export_bytes(&app, &cookie).await;

        // 导出后把当前库改成另一套值：恢复这份备份就会把它们回退。
        for (key, value) in [
            ("panel_name", "AfterRestore"),
            ("backup_encrypt", "0"),
            ("public_status_enabled", "1"),
            ("public_billing_visible", "1"),
            ("telegram_bot_enabled", "0"),
            ("backup_webdav_enabled", "0"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        // hk-1 的 token 轮换过：现场 Agent 用的新 token 在备份里不存在。
        repo::servers::rotate_token(&state.db.pool, &hk1.id)
            .await
            .unwrap();
        // 备份之后新建的服务器不在备份里：恢复后会从库中消失，必须在预览里列出。
        let (newer, _) = repo::servers::create(
            &state.db.pool,
            "created-after-backup",
            "3.3.3.3",
            "external",
        )
        .await
        .unwrap();
        // 当前白名单只含 hk-1 / hk-2（新建的 newer 不在公开白名单里），与备份
        // 里的公开数量差异仍只是 2 → 1。
        repo::servers::replace_public_visible(&state.db.pool, &[hk1.id.clone(), hk2.id.clone()])
            .await
            .unwrap();
        repo::settings::set(
            &state.db.pool,
            "telegram_bot_token",
            &secret_box::encrypt_setting(state.db.secret_key(), "new-secret-canary"),
        )
        .await
        .unwrap();

        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        let payload = json(&response);
        let diff = payload["settings_diff"]
            .as_array()
            .unwrap_or_else(|| panic!("settings_diff 必须是数组：{payload}"));
        let find = |key: &str| {
            diff.iter()
                .find(|entry| entry["key"] == key)
                .unwrap_or_else(|| panic!("缺少 {key}：{payload}"))
        };

        // before = 当前值，after = 恢复后将生效的值（备份里的值）。
        assert_eq!(find("backup_encrypt")["before"], false);
        assert_eq!(find("backup_encrypt")["after"], true);
        assert_eq!(find("public_status_enabled")["before"], 1);
        assert_eq!(find("public_status_enabled")["after"], 0);
        assert_eq!(find("public_billing_visible")["before"], 1);
        assert_eq!(find("public_billing_visible")["after"], 0);
        assert_eq!(find("telegram_bot_enabled")["before"], false);
        assert_eq!(find("telegram_bot_enabled")["after"], true);
        assert_eq!(find("backup_webdav_enabled")["before"], false);
        assert_eq!(find("backup_webdav_enabled")["after"], true);
        assert_eq!(find("panel_name")["before"], "AfterRestore");
        assert_eq!(find("panel_name")["after"], "BeforeRestore");

        let whitelist = find("public_status_servers");
        assert_eq!(whitelist["before"], "公开 2 台 / 2 public");
        assert_eq!(whitelist["after"], "公开 1 台 / 1 public");
        assert!(
            !whitelist.to_string().contains(&hk1.id) && !whitelist.to_string().contains(&hk2.id),
            "白名单只能报数量，不能出现 id：{whitelist}"
        );

        let secret = find("telegram_bot_token");
        assert_eq!(secret["secret"], true);
        assert!(secret["before"].is_null() && secret["after"].is_null());
        let rendered = String::from_utf8_lossy(&response);
        assert!(!rendered.contains("old-secret-canary"));
        assert!(!rendered.contains("new-secret-canary"));

        let refresh = &payload["servers_needing_token_refresh"];
        assert_eq!(refresh["count"], 1, "{payload}");
        assert_eq!(refresh["names"], json!(["hk-1"]), "{payload}");
        assert!(
            !refresh.to_string().contains(&hk1.token_hash),
            "响应不能出现 token_hash：{refresh}"
        );
        let removed = &payload["servers_removed_by_restore"];
        assert_eq!(removed["count"], 1, "{payload}");
        assert_eq!(removed["items"][0]["id"], newer.id, "{payload}");
        assert_eq!(
            removed["items"][0]["name"], "created-after-backup",
            "{payload}"
        );
        assert_eq!(removed["items"][0]["reason"], "not_in_backup", "{payload}");
        assert!(backup::pending_path(&dir.db_path()).exists());
    }

    /// R2：恢复同一份备份、设置完全没变时 `settings_diff` 必须是空数组。
    #[tokio::test]
    async fn restore_response_settings_diff_is_empty_when_nothing_changed() {
        let (dir, app, state, cookie) = setup("restore-no-diff").await;
        // 有一台 token 未变化的服务器：它不能被误报成需要刷新 token。
        repo::servers::create(&state.db.pool, "hk-1", "1.1.1.1", "external")
            .await
            .unwrap();
        let backup = export_bytes(&app, &cookie).await;

        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        let payload = json(&response);
        assert_eq!(payload["settings_diff"], json!([]));
        assert_eq!(payload["servers_needing_token_refresh"]["count"], 0);
        assert_eq!(payload["servers_needing_token_refresh"]["names"], json!([]));
        assert_eq!(payload["servers_removed_by_restore"]["count"], 0);
        assert_eq!(payload["servers_removed_by_restore"]["items"], json!([]));
        assert!(backup::pending_path(&dir.db_path()).exists());
    }

    /// 恢复会替换数据库：概览与服务器态势的进程内短缓存都必须清空，
    /// 避免管理员在重启前看到旧库的流量数字 / 健康聚合。
    #[tokio::test]
    async fn successful_restore_clears_overview_and_server_health_caches() {
        let (_dir, app, state, cookie) = setup("restore-clears-caches").await;
        let backup = export_bytes(&app, &cookie).await;

        state.overview_traffic.put(7, None, Default::default());
        state
            .server_health
            .put(24, 3600, false, None, json!({ "generated_at": 1 }));
        assert!(state.overview_traffic.get(7, None).is_some());
        assert!(state.server_health.get(24, 3600, false, None).is_some());

        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );

        assert!(
            state.overview_traffic.get(7, None).is_none(),
            "恢复后概览缓存必须清空"
        );
        assert!(
            state.server_health.get(24, 3600, false, None).is_none(),
            "恢复后服务器态势缓存必须清空"
        );
    }

    /// R1：落位阶段的目录 fsync 失败必须返回可读错误且不留下 pending；
    /// 成功路径恰好调用一次注入的 sync。
    #[tokio::test]
    async fn restore_fsync_failure_is_reported_and_success_calls_sync_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let (dir, app, mut state, cookie) = setup("restore-fsync").await;
        let backup = export_bytes(&app, &cookie).await;
        let pending = backup::pending_path(&dir.db_path());

        let failed_calls = Arc::new(AtomicUsize::new(0));
        let calls = failed_calls.clone();
        state.restore_fsync = Arc::new(move |_: &Path| {
            calls.fetch_add(1, Ordering::SeqCst);
            Err(std::io::Error::other("injected fsync failure"))
        });
        let failing_app = crate::app::router(state.clone());
        let (status, _, response) = request(
            &failing_app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "{}",
            String::from_utf8_lossy(&response)
        );
        let payload = json(&response);
        assert_eq!(payload["code"], "backup.restore_sync_failed");
        let message = payload["error"].as_str().unwrap();
        assert!(
            message.contains("同步目录") || message.contains("fsync"),
            "错误要可读并指出同步失败：{message}"
        );
        assert!(!pending.exists(), "fsync 失败不能留下 pending");
        assert!(
            failed_calls.load(Ordering::SeqCst) >= 1,
            "失败路径必须真的尝试过 fsync"
        );

        // 成功路径：注入计数 + 真实 sync，断言恰好一次。
        let ok_calls = Arc::new(AtomicUsize::new(0));
        let calls = ok_calls.clone();
        state.restore_fsync = Arc::new(move |path: &Path| {
            calls.fetch_add(1, Ordering::SeqCst);
            fs_security::sync_dir(path)
        });
        let ok_app = crate::app::router(state);
        let (status, _, response) = request(
            &ok_app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        assert_eq!(ok_calls.load(Ordering::SeqCst), 1);
        assert!(pending.exists());
    }

    /// 默认导出再原样上传：加密往返成功，落位文件是明文 SQLite。
    #[tokio::test]
    async fn encrypted_export_round_trips_through_restore() {
        let (dir, app, _state, cookie) = setup("enc-roundtrip").await;
        let body = export_bytes(&app, &cookie).await;

        let (status, _, response) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            body,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response)
        );
        let pending = backup::pending_path(&dir.db_path());
        assert!(pending.exists());
        assert!(std::fs::read(&pending)
            .unwrap()
            .starts_with(backup::SQLITE_MAGIC));
    }

    /// 刚初始化（迁移 + 建管理员）的库：数值不为 0，也不能是几十 MB。
    #[tokio::test]
    async fn info_reports_sane_size_for_fresh_database() {
        let (_dir, app, _state, cookie) = setup("info-fresh").await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let db_bytes = json(&body)["db_bytes"].as_u64().unwrap();
        assert!(db_bytes > 0, "刚初始化的库不应报 0：{db_bytes}");
        assert!(
            db_bytes < 64 * 1024 * 1024,
            "刚初始化的库不应有几十 MB：{db_bytes}"
        );
    }

    /// B14：数据库超过上限时导出必须可读地拒绝，`/backup/info` 要提前标记；
    /// 异地备份走同一条快照路径，同样先被大小检查拦住（不联网）。
    #[tokio::test]
    async fn export_and_remote_backup_reject_oversized_database() {
        let (_dir, app, state, cookie) = setup_with_limit("too-large", 1).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);
        assert_eq!(info["too_large"], true, "{info}");
        assert_eq!(info["max_bytes"], 1);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.export_too_large", "{payload}");
        let message = payload["error"].as_str().unwrap();
        assert!(message.contains("超过"), "{message}");
        assert!(message.contains("上限"), "{message}");
        assert!(payload["params"]["max_bytes"].as_u64().is_some());

        configure_webdav(&state, "https://dav.example.test/dav", "pass", 3).await;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "超限与导出路径一致，必须是 400：{body:?}"
        );
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.export_too_large", "{payload}");
        assert_eq!(payload["params"]["max_bytes"], 1);
        assert!(
            payload["error"].as_str().unwrap().contains("超过"),
            "异地备份也要给出大小原因：{payload}"
        );
        assert_ne!(status, StatusCode::BAD_GATEWAY, "超限不能报成 502");
    }

    /// 未超限：`/backup/info` 报的必须是**实际生效**的上限（不是写死 512 MB），
    /// 918 MB 的库在默认 2 GiB 下可用；这里注入同一量级验证可配置路径。
    #[tokio::test]
    async fn info_reports_the_effective_limit_and_marks_undersized_database_ok() {
        let limit = 918 * 1024 * 1024;
        let (_dir, app, state, cookie) = setup_with_limit("limit-info", limit).await;
        assert_eq!(state.max_backup_bytes, limit);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);
        assert_eq!(info["max_bytes"], limit, "{info}");
        assert_eq!(info["max_mb"], 918, "{info}");
        assert_eq!(info["too_large"], false, "小库不能报超限：{info}");
        assert!(
            info["db_bytes"].as_u64().unwrap() < limit,
            "测试库必须小于上限：{info}"
        );
    }

    /// 恢复与导出 / `/backup/info` 共用 `state.max_backup_bytes`：512 与 2048
    /// 两个上限都按同一个值判定，超限错误里的 `max_bytes` / `max_mb` 必须与
    /// info 返回的一致，不再写死 512 MB。
    #[tokio::test]
    async fn restore_shares_the_export_and_info_size_limit() {
        // 512 字节上限：513 字节上传必须在流式落盘阶段被拦下。
        let (_dir, app, _state, cookie) = setup_with_limit("restore-limit-512", 512).await;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json(&body)["max_bytes"], 512);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            vec![0u8; 513],
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.restore_too_large", "{payload}");
        assert_eq!(payload["params"]["max_bytes"], 512, "{payload}");
        assert_eq!(payload["params"]["max_mb"], 0, "{payload}");
        assert!(
            payload["error"].as_str().unwrap().contains("512 字节"),
            "{payload}"
        );

        // 2048 字节上限：同样的 1 KiB 上传通过大小检查（报文件头错误，不报超限），
        // 2049 字节才超限。证明恢复确实用了 state 配置，而不是 512。
        let (_dir, app, _state, cookie) = setup_with_limit("restore-limit-2048", 2048).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            vec![0u8; 1024],
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(
            json(&body)["code"],
            "backup.restore_bad_header",
            "1 KiB < 2048 上限，不能报超限：{body:?}"
        );

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            vec![0u8; 2049],
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.restore_too_large", "{payload}");
        assert_eq!(payload["params"]["max_bytes"], 2048, "{payload}");
    }

    /// 真正的网络 / 认证 / 磁盘错误仍是 502 `backup.remote_upload_failed`，
    /// 不能因为超限改成 400 就把传输失败也吞成 400。
    #[tokio::test]
    async fn remote_transport_failure_stays_502() {
        let fake = crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState {
            fail_requests: 99,
            fail_status: 500,
            ..Default::default()
        })
        .await;
        let (_dir, app, state, cookie) = setup("remote-502").await;
        configure_webdav(&state, &fake.base_url, "pass", 3).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{body:?}");
        let payload = json(&body);
        assert_eq!(payload["code"], "backup.remote_upload_failed", "{payload}");
        assert!(
            payload["params"]["detail"].as_str().is_some(),
            "传输失败要带 detail：{payload}"
        );
    }

    /// `db_bytes` 必须算上 WAL 里已提交、尚未 checkpoint 的数据。
    ///
    /// 复现路径：写入 1 MB 到 WAL（低于自动 checkpoint 阈值），主库文件仍很小，
    /// 但 `/backup/info` 报的大小要与 `VACUUM INTO` 快照同量级。
    #[tokio::test]
    async fn info_counts_committed_wal_pages() {
        let (dir, app, state, cookie) = setup("info-wal").await;
        // 先把迁移写下的 WAL 合并进主库。迁移数量会浮动，若不先 checkpoint，
        // 累积的 WAL 页可能让下面这 1 MB 恰好跨过自动 checkpoint 阈值，
        // 数据被提前合并回主库，测试就测不到「db_bytes 含 WAL」。
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&state.db.pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE wal_probe (payload BLOB)")
            .execute(&state.db.pool)
            .await
            .unwrap();
        let payload = vec![9u8; 32 * 1024];
        for _ in 0..32 {
            sqlx::query("INSERT INTO wal_probe (payload) VALUES (?)")
                .bind(&payload)
                .execute(&state.db.pool)
                .await
                .unwrap();
        }

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let db_bytes = json(&body)["db_bytes"].as_u64().unwrap();

        let main_bytes = std::fs::metadata(dir.db_path()).unwrap().len();
        let snapshot = dir.file("info-snapshot.db");
        backup::create_snapshot(&state.db.pool, &snapshot)
            .await
            .unwrap();
        let snapshot_bytes = std::fs::metadata(&snapshot).unwrap().len();

        assert!(
            db_bytes > main_bytes,
            "db_bytes={db_bytes} 必须大于主库文件 {main_bytes}"
        );
        assert!(
            db_bytes >= snapshot_bytes,
            "db_bytes={db_bytes} 不应小于备份快照 {snapshot_bytes}"
        );
        assert!(
            db_bytes <= snapshot_bytes * 2,
            "与快照量级相差过大：db_bytes={db_bytes}, 快照={snapshot_bytes}"
        );
        // 1 MB 数据确实在库里：不能只报迁移后的空表页。
        assert!(db_bytes >= 1024 * 1024, "db_bytes={db_bytes}");
    }

    // ---- 异地备份（WebDAV）----

    async fn configure_webdav(state: &AppState, url: &str, password: &str, keep: i64) {
        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            ("backup_webdav_url", url.to_string()),
            ("backup_webdav_username", "pierwave".to_string()),
            ("backup_webdav_password", password.to_string()),
            ("backup_webdav_interval_hours", "24".to_string()),
            ("backup_webdav_keep", keep.to_string()),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }
    }

    fn dav_file(name: &str, size: usize) -> (String, (Vec<u8>, i64)) {
        (name.to_string(), (vec![0u8; size], 1_767_225_600))
    }

    fn gzip_magic(bytes: &[u8]) -> bool {
        bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    #[tokio::test]
    async fn remote_upload_puts_snapshot_and_only_prunes_same_prefix() {
        let fake = crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState {
            files: [
                dav_file("pierwave-backup-20260101-000000.db.gz", 1),
                dav_file("pierwave-backup-20260102-000000.db.gz", 1),
                dav_file("pierwave-backup-20260103-000000.db.gz", 1),
                dav_file("pierwave-backup-20260104-000000.db.gz", 1),
                // 非本产品写入的文件：无论如何都不能删。
                dav_file("notes.txt", 3),
                dav_file("pierwave-backup-manual.db.gz", 5),
            ]
            .into_iter()
            .collect(),
            ..Default::default()
        })
        .await;
        let (dir, app, state, cookie) = setup("remote-upload").await;
        configure_webdav(&state, &fake.base_url, "s3cret", 2).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let payload = json(&body);
        assert_eq!(payload["ok"], true);
        let name = payload["file"]["name"].as_str().unwrap();
        assert!(
            name.starts_with("pierwave-backup-") && name.ends_with(".db.gz.enc"),
            "默认上传的必须是加密备份：{name}"
        );
        assert!(payload["file"]["size"].as_u64().unwrap() > 0);
        assert_eq!(
            payload["deleted"].as_array().unwrap().len(),
            3,
            "4 份旧备份 + 新上传，keep=2 时应删 3 份：{payload}"
        );

        {
            let fake_state = fake.state();
            assert_eq!(
                fake_state.files.len(),
                4,
                "远端应剩 2 份本产品备份 + 2 份别人的文件：{:?}",
                fake_state.files.keys().collect::<Vec<_>>()
            );
            assert!(fake_state.files.contains_key(name), "新备份必须已在远端");
            assert!(fake_state.files.contains_key("notes.txt"));
            assert!(fake_state
                .files
                .contains_key("pierwave-backup-manual.db.gz"));
            for deleted in [
                "pierwave-backup-20260101-000000.db.gz",
                "pierwave-backup-20260102-000000.db.gz",
                "pierwave-backup-20260103-000000.db.gz",
            ] {
                assert!(
                    !fake_state.files.contains_key(deleted),
                    "旧备份应被删除：{deleted}"
                );
            }
            assert!(fake_state
                .files
                .contains_key("pierwave-backup-20260104-000000.db.gz"));
            let uploaded = &fake_state.files[name].0;
            // 上传到假 WebDAV 的内容必须是密文：不是 gzip，也不是明文 SQLite。
            assert!(
                uploaded.starts_with(&secret_box::MAGIC),
                "上传的必须是加密信封"
            );
            assert!(!gzip_magic(uploaded), "上传内容不能是明文 gzip");
            assert!(
                !uploaded.starts_with(backup::SQLITE_MAGIC),
                "上传内容不能是明文 SQLite"
            );
            let gz = secret_box::open(state.db.secret_key(), uploaded).unwrap();
            assert!(gzip_magic(&gz), "解密后应是本产品的 gzip");
            let raw = gunzip(&gz);
            assert!(
                raw.starts_with(backup::SQLITE_MAGIC),
                "解压后必须是 SQLite 数据库"
            );
        }

        // 状态接口：成功时间、无错误、最近文件不超过 30 条。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/remote",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let status_payload = json(&body);
        assert!(status_payload["last_success_at"].as_i64().unwrap() > 0);
        assert!(status_payload["last_error"].is_null());
        let files = status_payload["files"].as_array().unwrap();
        assert_eq!(files.len(), 2, "只列本产品的备份：{status_payload}");
        assert!(files.iter().all(|file| file["name"]
            .as_str()
            .unwrap()
            .starts_with("pierwave-backup-")));
        assert!(files[0]["size"].as_u64().unwrap() > 0);
        assert!(files[0]["modified"].as_i64().is_some());

        assert!(
            leftover_temp_files(&dir.path).is_empty(),
            "上传结束后不能留下临时文件：{:?}",
            leftover_temp_files(&dir.path)
        );

        let actions: Vec<String> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect();
        assert!(
            actions.contains(&"backup.remote.upload".to_string()),
            "立即备份要进审计：{actions:?}"
        );
    }

    /// T1：异地备份上传的审计只带文件名 / 字节数 / 删除数量。
    ///
    /// 上传过程会用到 WebDAV 密码等秘密；审计 detail 不能带出它们的明文或
    /// `enc:v1:` 密文。
    #[tokio::test]
    async fn remote_upload_audit_detail_has_metadata_only() {
        let fake =
            crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState::default()).await;
        let (_dir, app, state, cookie) = setup("remote-audit").await;

        let canaries = [
            ("webhook_url", "https://hooks.example/T0KEN-canary"),
            ("backup_webdav_password", "pass-canary"),
            ("telegram_bot_token", "tok-canary"),
        ];
        for (key, value) in canaries {
            repo::settings::set(
                &state.db.pool,
                key,
                &secret_box::encrypt_setting(state.db.secret_key(), value),
            )
            .await
            .unwrap();
        }
        for (key, value) in [
            ("backup_webdav_enabled", "1".to_string()),
            ("backup_webdav_url", fake.base_url.clone()),
            ("backup_webdav_username", "pierwave".to_string()),
            ("backup_webdav_interval_hours", "24".to_string()),
            ("backup_webdav_keep", "2".to_string()),
        ] {
            repo::settings::set(&state.db.pool, key, &value)
                .await
                .unwrap();
        }

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

        let entry = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.action == "backup.remote.upload")
            .expect("立即备份必须写审计");
        assert_eq!(entry.target.as_deref(), Some("backup"));
        let detail = entry.detail.expect("backup.remote.upload 必须带 detail");
        assert_eq!(
            detail
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["bytes", "deleted", "file"],
            "detail 只能有元数据：{detail}"
        );
        assert!(
            detail["file"]
                .as_str()
                .unwrap()
                .starts_with("pierwave-backup-"),
            "{detail}"
        );
        assert!(detail["bytes"].as_u64().unwrap() > 0, "{detail}");
        assert!(detail["deleted"].is_u64(), "{detail}");
        let rendered = detail.to_string();
        for (_, canary) in canaries {
            assert!(!rendered.contains(canary), "审计泄露了明文：{rendered}");
        }
        assert!(
            !rendered.contains("enc:v1:"),
            "审计混入了可逆密文：{rendered}"
        );
    }

    #[tokio::test]
    async fn remote_test_connection_reports_success_and_failure_safely() {
        let fake =
            crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState::default()).await;
        let (_dir, app, state, cookie) = setup("remote-test").await;

        // 未配置：返回可读的 400，而不是 500。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/test",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json(&body)["code"], "backup.remote_not_configured");

        configure_webdav(&state, &fake.base_url, "hunter2-secret", 7).await;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/test",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json(&body)["ok"], true);

        // 认证失败：200 + ok:false + 打码原因（测试连接失败是业务结果）。
        fake.state().fail_requests = 1;
        fake.state().fail_status = 401;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/test",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let payload = json(&body);
        assert_eq!(payload["ok"], false);
        let error = payload["error"].as_str().unwrap();
        assert!(error.contains("401"), "{error}");
        assert!(
            !error.contains("hunter2-secret"),
            "错误信息不能泄露密码：{error}"
        );
    }

    #[tokio::test]
    async fn remote_upload_retries_with_backoff_then_succeeds() {
        let fake = crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState {
            fail_requests: 2,
            fail_status: 500,
            ..Default::default()
        })
        .await;
        let (_dir, app, state, cookie) = setup("remote-retry").await;
        configure_webdav(&state, &fake.base_url, "pass", 7).await;

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let put_attempts = fake
            .state()
            .requests
            .iter()
            .filter(|line| line.starts_with("PUT "))
            .count();
        assert_eq!(put_attempts, 3, "失败两次后第三次成功，共 3 次尝试");
    }

    #[tokio::test]
    async fn remote_upload_failure_records_status_and_alerts() {
        let fake = crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState {
            fail_requests: 99,
            fail_status: 500,
            ..Default::default()
        })
        .await;
        let (_dir, _app, mut state, _cookie) = setup("remote-fail").await;
        configure_webdav(&state, &fake.base_url, "very-secret-pass", 7).await;
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_events", "backup_failed")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let transport = std::sync::Arc::new(crate::alerts::RecordingTransport::default());
        state.alerts = crate::alerts::Alerts::new(transport.clone());

        let round = crate::scheduler::run_remote_backup_round(&state)
            .await
            .unwrap();
        match round {
            crate::scheduler::RemoteBackupRound::Failed(message) => {
                assert!(message.contains("500"), "{message}");
                assert!(
                    !message.contains("very-secret-pass"),
                    "失败原因不能泄露密码：{message}"
                );
            }
            other => panic!("应失败，实际 {other:?}"),
        }

        let meta = crate::remote_backup::load_meta(&state.db.pool).await;
        assert!(meta.last_failure_at.unwrap() > 0, "失败时间要落库");
        assert!(
            meta.last_attempt_at.unwrap() > 0,
            "尝试时间要落库，避免间隔内反复重试"
        );
        assert!(meta.last_success_at.is_none());
        assert!(meta.last_error.contains("500"), "{}", meta.last_error);
        assert!(!meta.last_error.contains("very-secret-pass"));

        // 最多 3 次尝试。
        let put_attempts = fake
            .state()
            .requests
            .iter()
            .filter(|line| line.starts_with("PUT "))
            .count();
        assert_eq!(put_attempts, 3);

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "backup_failed");
        assert_eq!(sent[0].target, "backup");
        assert!(
            !sent[0].body.contains("very-secret-pass"),
            "告警正文不能泄露密码：{}",
            sent[0].body
        );
    }

    #[tokio::test]
    async fn remote_upload_is_mutually_exclusive() {
        let fake = crate::webdav_fake::FakeDav::start(crate::webdav_fake::FakeState {
            delay: std::time::Duration::from_millis(300),
            ..Default::default()
        })
        .await;
        let (_dir, app, state, cookie) = setup("remote-busy").await;
        configure_webdav(&state, &fake.base_url, "pass", 7).await;

        let first = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        );
        let second = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/remote/run",
            Vec::new(),
        );
        let ((first_status, _, first_body), (second_status, _, second_body)) =
            tokio::join!(first, second);

        let statuses = [first_status, second_status];
        assert!(
            statuses.contains(&StatusCode::OK),
            "两个并发请求必须有一个成功：{} / {}",
            String::from_utf8_lossy(&first_body),
            String::from_utf8_lossy(&second_body)
        );
        let busy = if first_status == StatusCode::CONFLICT {
            &first_body
        } else {
            assert_eq!(
                second_status,
                StatusCode::CONFLICT,
                "另一个必须被互斥挡住：{}",
                String::from_utf8_lossy(&second_body)
            );
            &second_body
        };
        assert_eq!(json(busy)["code"], "backup.remote_busy");
    }

    #[tokio::test]
    async fn remote_status_is_admin_only() {
        let (_dir, app, state, _cookie) = setup("remote-auth").await;
        let (status, _, _) =
            request(&app, None, Method::GET, "/api/v1/backup/remote", Vec::new()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let bob = repo::users::create(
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
        let (token, _) = repo::sessions::create(&state.db.pool, &bob.id, 3600, None)
            .await
            .unwrap();
        let bob_cookie = format!("{}={token}", crate::auth::SESSION_COOKIE);
        let (status, _, body) = request(
            &app,
            Some(&bob_cookie),
            Method::GET,
            "/api/v1/backup/remote",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(json(&body)["code"], "auth.forbidden");
    }

    #[tokio::test]
    async fn cancel_without_pending_is_rejected() {
        let (_dir, app, _state, cookie) = setup("no-pending").await;
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            "/api/v1/backup/restore",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(json(&body)["error"]
            .as_str()
            .unwrap()
            .contains("没有待恢复"));
    }

    /// 第4轮：WAL journal_mode 的裸 `.db`（无 `-wal` / `-shm` 旁路）既能直接
    /// 上传，也能 gzip 后上传：校验、秘密扫描、恢复预览与 `/backup/info` 摘要
    /// 都必须可用。
    #[tokio::test]
    async fn wal_mode_raw_and_gzip_uploads_are_accepted_with_preview_and_digest() {
        let (dir, app, state, cookie) = setup("wal-upload").await;
        // 备份里有当前密钥加密的秘密设置，确保秘密扫描路径真的被执行。
        repo::settings::set(
            &state.db.pool,
            "telegram_bot_token",
            &secret_box::encrypt_setting(state.db.secret_key(), "123456:wal-route-token"),
        )
        .await
        .unwrap();
        repo::servers::create(&state.db.pool, "wal-srv", "4.4.4.4", "external")
            .await
            .unwrap();
        // 让主库文件包含全部已提交数据，再只复制主文件（无旁路）。
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&state.db.pool)
            .await
            .unwrap();
        let raw_path = dir.file("wal-route-raw.db");
        std::fs::copy(dir.db_path(), &raw_path).unwrap();
        assert!(!dir.file("wal-route-raw.db-wal").exists());
        assert!(!dir.file("wal-route-raw.db-shm").exists());
        let raw_bytes = std::fs::read(&raw_path).unwrap();
        assert_eq!(
            &raw_bytes[18..20],
            &[2, 2],
            "上传体必须是 WAL journal_mode 的裸库"
        );
        let raw_sha = sha256_hex(&raw_bytes);

        // 1) 裸 `.db` 上传。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            raw_bytes.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "WAL 裸库上传不能因只读校验被拒：{}",
            String::from_utf8_lossy(&body)
        );
        let payload = json(&body);
        assert_eq!(payload["restart_required"], true);
        assert_eq!(payload["pending"]["sha256"], raw_sha, "{payload}");
        assert_eq!(payload["pending"]["archive_sha256"], raw_sha, "{payload}");
        assert_eq!(
            payload["pending"]["bytes"].as_u64(),
            Some(raw_bytes.len() as u64),
            "{payload}"
        );
        assert!(
            payload["settings_diff"].is_array(),
            "恢复预览必须成功：{payload}"
        );
        assert_eq!(payload["overwritten"], false);

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);
        assert_eq!(info["pending"]["sha256"], raw_sha, "{info}");
        assert_eq!(info["pending"]["archive_sha256"], raw_sha, "{info}");

        // 清掉 pending 后测试 gzip 上传。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            "/api/v1/backup/restore",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw_bytes).unwrap();
        let gz = encoder.finish().unwrap();
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            gz.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "WAL 裸库 gzip 上传不能因只读校验被拒：{}",
            String::from_utf8_lossy(&body)
        );
        let payload = json(&body);
        assert_eq!(payload["pending"]["sha256"], raw_sha, "{payload}");
        assert_eq!(
            payload["pending"]["archive_sha256"],
            sha256_hex(&gz),
            "归档摘要应记录上传的 gzip 字节：{payload}"
        );
        let pending = backup::pending_path(&dir.db_path());
        assert!(std::fs::read(&pending)
            .unwrap()
            .starts_with(backup::SQLITE_MAGIC));
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);
        assert_eq!(info["pending"]["sha256"], raw_sha, "{info}");
    }

    /// 已有 pending 时默认 409，不覆盖；显式 `overwrite=true` 才覆盖，且响应、
    /// `/backup/info`、审计与实际 pending 文件摘要一致。
    #[tokio::test]
    async fn restore_rejects_existing_pending_unless_overwrite_and_updates_digest() {
        let (dir, app, state, cookie) = setup("restore-overwrite").await;

        let backup1 = export_bytes(&app, &cookie).await;
        let raw1 = gunzip(&secret_box::open(state.db.secret_key(), &backup1).unwrap());
        // 让第二份备份包含不同的数据，确保两份待恢复文件摘要不同。
        users::create(
            &state.db.pool,
            NewUser {
                username: "second-admin".into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let backup2 = export_bytes(&app, &cookie).await;
        let raw2 = gunzip(&secret_box::open(state.db.secret_key(), &backup2).unwrap());
        let sha1 = sha256_hex(&raw1);
        let sha2 = sha256_hex(&raw2);
        assert_ne!(sha1, sha2, "两份备份必须不同");

        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup1.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let first = json(&body);
        assert_eq!(first["pending"]["sha256"], sha1, "{first}");
        assert_eq!(first["pending"]["archive_sha256"], sha256_hex(&backup1));
        assert_eq!(first["overwritten"], false);

        // 不改 overwrite：409，已有 pending 不能被静默覆盖。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore",
            backup2.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CONFLICT,
            "已有 pending 默认必须 409：{}",
            String::from_utf8_lossy(&body)
        );
        let payload = json(&body);
        assert_eq!(
            payload["code"], "backup.restore_pending_exists",
            "{payload}"
        );
        let (_, _, info_body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        let info = json(&info_body);
        assert_eq!(
            info["pending"]["sha256"], sha1,
            "拒绝覆盖后 pending 仍是第一份"
        );

        // 显式 overwrite=true：覆盖成功，响应/info/实际文件摘要一致。
        let (status, _, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/backup/restore?overwrite=true",
            backup2.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let second = json(&body);
        assert_eq!(second["overwritten"], true, "{second}");
        assert_eq!(second["pending"]["sha256"], sha2, "{second}");
        assert_eq!(
            second["pending"]["archive_sha256"],
            sha256_hex(&backup2),
            "{second}"
        );
        let pending = backup::pending_path(&dir.db_path());
        let (pending_sha, _) = backup::sha256_file(&pending).await.unwrap();
        assert_eq!(pending_sha, sha2, "实际 pending 文件摘要必须与响应一致");
        assert_eq!(std::fs::read(&pending).unwrap(), raw2);
        let (_, _, info_body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        let info = json(&info_body);
        assert_eq!(info["pending"]["sha256"], sha2, "{info}");
        assert_eq!(info["pending"]["bytes"], raw2.len() as u64, "{info}");

        let entry = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.action == "backup.restore.schedule")
            .expect("恢复必须写审计");
        let detail = entry.detail.expect("backup.restore.schedule 必须带 detail");
        assert_eq!(detail["overwritten"], true, "{detail}");
        assert_eq!(detail["sha256"], sha2, "{detail}");
        assert_eq!(detail["archive_sha256"], sha256_hex(&backup2), "{detail}");
    }

    /// 两个并发恢复请求被进程内互斥串行化：先前一个持锁落位，后一个看到
    /// pending 后返回 409，不会出现「响应 A 但 pending 是 B」。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_restores_serialize_and_only_one_is_accepted() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let (dir, app, mut state, cookie) = setup("restore-concurrent").await;
        let backup = export_bytes(&app, &cookie).await;
        let entered = Arc::new(AtomicBool::new(false));
        let entered_in_sync = entered.clone();
        state.restore_fsync = Arc::new(move |path: &Path| {
            entered_in_sync.store(true, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(250));
            fs_security::sync_dir(path)
        });
        let app = crate::app::router(state);

        let first = {
            let app = app.clone();
            let cookie = cookie.clone();
            let body = backup.clone();
            tokio::spawn(async move {
                request(
                    &app,
                    Some(&cookie),
                    Method::POST,
                    "/api/v1/backup/restore",
                    body,
                )
                .await
            })
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !entered.load(Ordering::SeqCst) {
            assert!(
                std::time::Instant::now() < deadline,
                "第一个恢复请求未进入落位 fsync 阶段"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let second = {
            let app = app.clone();
            let cookie = cookie.clone();
            let body = backup.clone();
            tokio::spawn(async move {
                request(
                    &app,
                    Some(&cookie),
                    Method::POST,
                    "/api/v1/backup/restore",
                    body,
                )
                .await
            })
        };
        let (first_status, _, first_body) = first.await.unwrap();
        let (second_status, _, second_body) = second.await.unwrap();
        assert_eq!(
            first_status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&first_body)
        );
        assert_eq!(
            second_status,
            StatusCode::CONFLICT,
            "并发第二个恢复必须 409：{}",
            String::from_utf8_lossy(&second_body)
        );
        assert_eq!(json(&second_body)["code"], "backup.restore_pending_exists");
        let pending = backup::pending_path(&dir.db_path());
        assert!(pending.exists());
        let (pending_sha, _) = backup::sha256_file(&pending).await.unwrap();
        let payload = json(&first_body);
        assert_eq!(
            payload["pending"]["sha256"], pending_sha,
            "成功响应的摘要必须与实际 pending 一致"
        );
        let (_, _, info_body) = request(
            &app,
            Some(&cookie.clone()),
            Method::GET,
            "/api/v1/backup/info",
            Vec::new(),
        )
        .await;
        assert_eq!(json(&info_body)["pending"]["sha256"], pending_sha);
    }

    /// 取消与上传落位共用同一把锁：上传还在 fsync 期间，取消必须等它释放锁
    /// 后再执行，不会把刚落位的 pending 在恢复响应前删掉。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancel_waits_for_inflight_restore_landing_lock() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let (dir, app, mut state, cookie) = setup("restore-cancel-lock").await;
        let backup = export_bytes(&app, &cookie).await;
        let entered = Arc::new(AtomicBool::new(false));
        let sync_finished = Arc::new(AtomicBool::new(false));
        let entered_in_sync = entered.clone();
        let finished = sync_finished.clone();
        state.restore_fsync = Arc::new(move |path: &Path| {
            entered_in_sync.store(true, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(250));
            let result = fs_security::sync_dir(path);
            finished.store(true, Ordering::SeqCst);
            result
        });
        let app = crate::app::router(state);

        let restore = {
            let app = app.clone();
            let cookie = cookie.clone();
            tokio::spawn(async move {
                request(
                    &app,
                    Some(&cookie),
                    Method::POST,
                    "/api/v1/backup/restore",
                    backup,
                )
                .await
            })
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !entered.load(Ordering::SeqCst) {
            assert!(
                std::time::Instant::now() < deadline,
                "恢复请求未进入落位 fsync 阶段"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let cancel = {
            let app = app.clone();
            let cookie = cookie.clone();
            let sync_finished = sync_finished.clone();
            tokio::spawn(async move {
                let response = request(
                    &app,
                    Some(&cookie),
                    Method::DELETE,
                    "/api/v1/backup/restore",
                    Vec::new(),
                )
                .await;
                (response, sync_finished.load(Ordering::SeqCst))
            })
        };
        let (restore_status, _, restore_body) = restore.await.unwrap();
        let ((cancel_status, _, cancel_body), cancel_saw_sync_finished) = cancel.await.unwrap();
        assert_eq!(
            restore_status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&restore_body)
        );
        assert_eq!(
            cancel_status,
            StatusCode::OK,
            "取消应等落位完成后删除 pending：{}",
            String::from_utf8_lossy(&cancel_body)
        );
        assert!(
            cancel_saw_sync_finished,
            "取消不能在恢复落位 fsync 完成前插进来（说明未共用同一把锁）"
        );
        assert!(
            !backup::pending_path(&dir.db_path()).exists(),
            "取消完成后 pending 应被删除"
        );
    }

    /// Round6 P1-6：导出前可用磁盘预检解析 `df -Pk` 输出；异常输出返回 None
    /// （预检是尽力而为，不能因为解析失败阻断导出）。
    #[test]
    fn disk_precheck_parses_df_output_and_error_code_is_stable() {
        let output = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n\
                      /dev/disk1s1       1000000    400000    600000      40% /\n";
        assert_eq!(parse_df_available_bytes(output), Some(600_000 * 1024));
        assert_eq!(parse_df_available_bytes(""), None);
        assert_eq!(parse_df_available_bytes("Filesystem\n"), None);
        assert_eq!(
            parse_df_available_bytes("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 1 2 not-a-number 1% /\n"),
            None
        );
        match backup_disk_space_error(100 * 1024 * 1024, 500 * 1024 * 1024) {
            AppError::Coded {
                status,
                code,
                params,
                ..
            } => {
                assert_eq!(status, StatusCode::BAD_REQUEST);
                assert_eq!(code, "backup.disk_space_insufficient");
                let params = params.unwrap();
                assert_eq!(params["available_bytes"], 100 * 1024 * 1024);
                assert_eq!(params["required_bytes"], 500 * 1024 * 1024);
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
