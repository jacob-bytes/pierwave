//! 备份与离线恢复：一致性快照、备份文件校验、启动时应用待恢复文件。
//!
//! 恢复**不在线替换**正在使用的 SQLite 文件：上传阶段只落盘为
//! `<db>.restore-pending`，由 `main` 在**打开连接池之前**调用
//! [`apply_pending_restore`] 完成替换。这样连接池不会持有被换掉的旧 inode。
//!
//! 这里只处理「文件」层面的事情，不依赖 axum；gzip 压缩与 HTTP 响应在
//! `crates/master` 里做。

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context};
use serde_json::json;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;

use crate::error::DomainError;
use crate::repo;

/// 备份文件大小上限的**兼容默认值**（512 MiB）。
///
/// 主控的导入 / 导出统一使用 `AppState.max_backup_bytes`（默认 2 GiB，
/// `PIERWAVE_BACKUP_MAX_BYTES` / `PIERWAVE_MAX_BACKUP_MB` 可覆盖）。这个常量
/// 只保留给直接调用领域层、没有传上限的旧入口，避免它们在升级后失去保护；
/// HTTP 恢复路径必须显式传入与 `/backup/info` / 导出一致的值。
pub const MAX_BACKUP_BYTES: u64 = 512 * 1024 * 1024;

/// 上限的人类可读形式：>= 1 MiB 用 MB，小上限用字节（测试会注入小值）。
fn max_bytes_text(max_bytes: u64) -> String {
    if max_bytes >= 1024 * 1024 {
        format!("{} MB", max_bytes / (1024 * 1024))
    } else {
        format!("{max_bytes} 字节")
    }
}

/// 大小超限的稳定错误；`max_bytes` / `max_mb` 供前端插值，避免文案里写死
/// 512 MB。恢复与导出共用同一个 `max_bytes`（来自 state 配置）。
fn too_large_error(len: u64, max_bytes: u64) -> DomainError {
    DomainError::with_params(
        "backup.restore_too_large",
        json!({
            "max_bytes": max_bytes,
            "max_mb": max_bytes / (1024 * 1024),
        }),
        format!(
            "备份文件大小 {} 超过 {} 上限",
            max_bytes_text(len),
            max_bytes_text(max_bytes)
        ),
    )
}

/// SQLite 文件头，必须是文件最开头的 16 个字节。
pub const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";

/// gzip 魔数；上传时按内容判断，而不是看扩展名。
pub const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

/// 恢复前必须存在的表；`_sqlx_migrations` 用来判断备份的迁移版本。
///
/// 只要求「没有它就无法作为一个 PierWave 库使用」的表：缺 `settings` 时
/// 设置页/秘密扫描会直接炸；缺 `servers` / `users` 时核心列表与鉴权不可用。
/// 版本较老的合法备份仍然包含这些表（迁移 0001 起就有），因此提高要求不会
/// 误伤同产品的旧备份。
pub const REQUIRED_TABLES: [&str; 4] = ["users", "servers", "settings", "_sqlx_migrations"];

/// 待恢复文件后缀，直接拼在主库文件名后面。
pub const PENDING_SUFFIX: &str = ".restore-pending";

const PRE_RESTORE_INFIX: &str = ".pre-restore-";

/// 一次启动检查的结果。
#[derive(Debug, PartialEq, Eq)]
pub enum RestoreOutcome {
    /// 没有 `<db>.restore-pending`，正常启动。
    NoPending,
    /// 校验通过并已替换；`previous` 是旧库的回滚副本（首次建库时可能没有）。
    Applied {
        pending: PathBuf,
        previous: Option<PathBuf>,
        /// 恢复应用时统一写入的 `config_version`；备份里没有服务器时为 `None`。
        ///
        /// 取 `max(恢复前主库, 备份库) + 1`：Agent 只接受**更大**的版本，
        /// 只按备份库的版本 +1 可能仍小于现场 Agent 已应用的版本。
        config_version: Option<i64>,
        /// 本次被提升版本号的服务器数量。
        servers_bumped: u64,
    },
    /// 文件存在但校验不通过：**不替换**，保留现场，由调用方记录日志/审计。
    Rejected { reason: String },
}

/// `.../pierwave.db` -> `.../pierwave.db.restore-pending`。
pub fn pending_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, PENDING_SUFFIX)
}

/// `.../pierwave.db` -> `.../pierwave.db.pre-restore-20260101-000000`。
pub fn pre_restore_path(db_path: &Path, timestamp: &str) -> PathBuf {
    append_suffix(db_path, &format!("{PRE_RESTORE_INFIX}{timestamp}"))
}

/// 备份文件名里的时间戳（UTC，`YYYYmmdd-HHMMSS`）。
pub fn filename_timestamp() -> String {
    chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string()
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// 用 `VACUUM INTO` 在 `target` 生成一致性快照。
///
/// 调用方负责在用完后删除 `target`；目标已存在时直接报错（SQLite 的
/// `VACUUM INTO` 不会覆盖已有文件）。
pub async fn create_snapshot(pool: &SqlitePool, target: &Path) -> anyhow::Result<()> {
    if target.exists() {
        bail!("临时快照文件已存在：{}", target.display());
    }
    let target = target
        .to_str()
        .context("临时快照路径不是合法 UTF-8，无法交给 SQLite")?;
    repo::backup::vacuum_into(pool, target)
        .await
        .with_context(|| format!("生成数据库快照失败：{target}"))?;
    // 快照就是完整业务数据：生成后立刻收紧，避免默认 umask 落成 0644。
    crate::fs_security::ensure_private_file(Path::new(target))
        .with_context(|| format!("收紧快照权限失败：{target}"))?;
    Ok(())
}

/// 校验一个**未压缩**的 SQLite 备份文件，返回文件字节数。
///
/// 失败信息是面向用户的中文，直接展示在 400 响应里。校验顺序：
/// 大小 -> 文件头魔数 -> `PRAGMA quick_check` -> 必需表 -> 迁移版本不高于当前二进制。
pub async fn validate_backup_file(path: &Path) -> anyhow::Result<u64> {
    validate_backup_file_with_limit(path, MAX_BACKUP_BYTES).await
}

/// 同 [`validate_backup_file`]，但大小上限由调用方指定（与导出共用 state 配置）。
pub async fn validate_backup_file_with_limit(path: &Path, max_bytes: u64) -> anyhow::Result<u64> {
    let meta =
        fs::metadata(path).with_context(|| format!("读取备份文件失败：{}", path.display()))?;
    if !meta.is_file() {
        return Err(DomainError::new("backup.restore_invalid", "备份不是普通文件").into());
    }
    if meta.len() == 0 {
        return Err(DomainError::new("backup.restore_invalid", "备份文件为空").into());
    }
    if meta.len() > max_bytes {
        return Err(too_large_error(meta.len(), max_bytes).into());
    }

    let mut header = [0u8; 16];
    let read = File::open(path)
        .and_then(|mut file| file.read(&mut header))
        .with_context(|| format!("读取备份文件头失败：{}", path.display()))?;
    if read < header.len() || &header[..] != SQLITE_MAGIC {
        return Err(DomainError::new(
            "backup.restore_bad_header",
            "文件头不是 SQLite format 3（不是有效的 SQLite 数据库）",
        )
        .into());
    }

    // 只读打开：校验过程绝不能修改备份文件。
    let pool = open_readonly(path).await?;
    let result = inspect(&pool).await;
    pool.close().await;
    result?;
    Ok(meta.len())
}

/// 扫描备份库 `settings` 里所有 `enc:v1:` 值，返回**当前主密钥解不开**的键名。
///
/// 恢复接口在把上传文件 rename 成 `.restore-pending` 之前调用；返回空表示
/// 备份里的秘密都能被当前实例读取。只读打开，不修改备份文件。
pub async fn unreadable_encrypted_settings(
    path: &Path,
    key: &crate::secret_box::SecretKey,
) -> anyhow::Result<Vec<String>> {
    let pool = open_readonly(path).await?;
    let result = crate::secret_box::find_unreadable_settings(&pool, key).await;
    pool.close().await;
    result
}

/// `force` 覆盖恢复时丢弃候选库里无法解密的秘密行。
///
/// 管理员已确认「丢弃旧秘密」：这些行留着只会让恢复后的设置页 400、订阅 500，
/// 且没有任何入口能修复内部 `hmac_secret_v1`。只删**解不开**的 `enc:v1:` 行；
/// 能解开的历史密文和所有非秘密设置原样保留。
pub async fn discard_unreadable_settings(
    path: &Path,
    key: &crate::secret_box::SecretKey,
) -> anyhow::Result<Vec<String>> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .busy_timeout(std::time::Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .with_context(|| format!("无法打开待恢复数据库以丢弃旧秘密：{}", path.display()))?;
    let result: anyhow::Result<Vec<String>> = async {
        // 写下去的秘密删除/开关修改必须落在主文件里：候选库随后只会被 rename，
        // 如果提交停在 `-wal`，换库后这些修改就丢了。
        repo::backup::use_rollback_journal(&pool).await?;
        let unreadable = crate::secret_box::find_unreadable_settings(&pool, key).await?;
        for name in &unreadable {
            repo::settings::delete(&pool, name).await?;
            // 依赖该秘密的开关必须一起关掉：否则恢复后会出现
            // 「backup_webdav_enabled=1 但密码为空」这种悬空状态，任务只在
            // 日志里静默失败，管理员以为备份还开着。
            let dependent_switch = match name.as_str() {
                "backup_webdav_password" => Some("backup_webdav_enabled"),
                "telegram_bot_token" => Some("telegram_bot_enabled"),
                _ => None,
            };
            if let Some(switch) = dependent_switch {
                repo::settings::set(&pool, switch, "0").await?;
            }
        }
        Ok(unreadable)
    }
    .await;
    pool.close().await;
    let unreadable: Vec<String> = result?;
    for suffix in ["-wal", "-shm"] {
        let sidecar = append_suffix(path, suffix);
        if sidecar.exists() {
            bail!(
                "丢弃旧秘密后仍残留旁路文件 {}，拒绝换库（可能丢失修改）",
                sidecar.display()
            );
        }
    }
    Ok(unreadable)
}

async fn inspect(pool: &SqlitePool) -> anyhow::Result<()> {
    // 先做完整性检查：截断/损坏的库可能在 sqlite_master 里仍有表名，
    // 但页链已经断了；直接往下查表会得到难以理解的 SQLite 内部错误。
    let problems = match repo::backup::quick_check(pool).await {
        Ok(problems) => problems,
        Err(error) => {
            return Err(DomainError::new(
                "backup.restore_corrupt",
                format!(
                    "备份数据库完整性校验失败（文件可能被截断或损坏）：{error} / \
                     The backup database failed its integrity check and may be truncated or corrupted"
                ),
            )
            .into());
        }
    };
    if problems.len() != 1 || problems[0].trim() != "ok" {
        let detail: String = problems.join("; ").chars().take(300).collect();
        return Err(DomainError::with_params(
            "backup.restore_corrupt",
            json!({ "detail": detail }),
            format!(
                "备份数据库完整性校验未通过（文件可能被截断或损坏）：{detail} / \
                 The backup database failed its integrity check and may be truncated or corrupted"
            ),
        )
        .into());
    }

    let mut missing = Vec::new();
    for table in REQUIRED_TABLES {
        let exists = repo::backup::table_exists(pool, table)
            .await
            .with_context(|| format!("读取备份数据库失败（检查表 {table}）"))?;
        if !exists {
            missing.push(table);
        }
    }
    if !missing.is_empty() {
        return Err(DomainError::new(
            "backup.restore_missing_tables",
            format!("备份缺少必需的表：{}", missing.join("、")),
        )
        .into());
    }

    let version = repo::backup::max_migration_version(pool)
        .await
        .context("读取备份的迁移版本失败（_sqlx_migrations 结构异常）")?;
    let supported = crate::latest_migration_version();
    if let Some(version) = version.filter(|version| *version > supported) {
        return Err(DomainError::with_params(
            "backup.restore_migration_too_new",
            json!({ "version": version, "supported": supported }),
            format!(
                "备份的迁移版本 {version} 高于当前程序支持的版本 {supported}，\
                 请使用不低于该版本的程序恢复"
            ),
        )
        .into());
    }
    Ok(())
}

async fn open_readonly(path: &Path) -> anyhow::Result<SqlitePool> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .busy_timeout(std::time::Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .with_context(|| format!("无法打开备份数据库：{}", path.display()))
}

/// 只读打开一个数据库文件；恢复预览（设置差异 / token 对比）也用它。
///
/// 调用方用完必须 `pool.close().await`，否则文件会一直被占用。
pub async fn open_readonly_pool(path: &Path) -> anyhow::Result<SqlitePool> {
    open_readonly(path).await
}

/// `rename` 之后用于 `fsync` 父目录的函数；生产用
/// [`crate::fs_security::sync_dir`]，测试可以注入失败或计数。
pub type SyncDirFn<'a> = &'a (dyn Fn(&Path) -> std::io::Result<()> + Send + Sync);

/// 把校验通过的上传文件原子落位为 `<db>.restore-pending`，并 `fsync` 父目录。
///
/// 只做同目录 `rename`：崩溃窗口内要么看到旧文件名，要么看到 pending。
/// `rename` 本身不保证目录项落盘，所以成功后必须 `sync_dir`；同步失败时
/// **撤销这次落位**（删除 pending 并再次尝试同步），避免出现「接口报失败、
/// 重启却真的恢复了」的半成功状态。
pub fn land_pending_restore(raw: &Path, pending: &Path) -> anyhow::Result<()> {
    land_pending_restore_with_sync(raw, pending, &crate::fs_security::sync_dir)
}

/// 同 [`land_pending_restore`]，但由调用方提供目录 `fsync` 实现（测试注入用）。
pub fn land_pending_restore_with_sync(
    raw: &Path,
    pending: &Path,
    sync_dir: SyncDirFn<'_>,
) -> anyhow::Result<()> {
    fs::rename(raw, pending).with_context(|| {
        format!(
            "把上传的备份落位为待恢复文件失败：{} -> {}",
            raw.display(),
            pending.display()
        )
    })?;

    let parent = pending
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    // 待恢复文件里是完整业务数据；上传临时文件已是 0600，这里再兜底一次。
    if let Err(error) = crate::fs_security::ensure_private_file(pending) {
        // 落位后的任何失败都不能留下「接口报错但重启会恢复」的文件。
        rollback_landing(pending, parent, sync_dir);
        return Err(error)
            .with_context(|| format!("收紧待恢复文件权限失败：{}", pending.display()));
    }

    if let Err(error) = sync_dir(parent) {
        // 同步失败 = 这次落位能否在崩溃后活下来未知。撤销 pending（best effort）
        // 并再同步一次目录，把「没有待恢复文件」这个事实尽量持久化。
        rollback_landing(pending, parent, sync_dir);
        return Err(sync_failed_error(parent, &error));
    }
    Ok(())
}

/// 落位后失败时撤销 pending 并尽量把「没有待恢复文件」同步下去。
fn rollback_landing(pending: &Path, parent: &Path, sync_dir: SyncDirFn<'_>) {
    let _ = fs::remove_file(pending);
    let _ = sync_dir(parent);
}

/// 目录 `fsync` 失败的可读错误（键名/路径，不含备份内容）。
fn sync_failed_error(parent: &Path, error: &std::io::Error) -> anyhow::Error {
    DomainError::with_params(
        "backup.restore_sync_failed",
        json!({ "path": parent.display().to_string() }),
        format!(
            "备份文件已落位，但同步目录 {} 失败（{error}），本次恢复未生效；\
             请检查磁盘空间、挂载与文件系统状态后重试 / The backup file was moved into \
             place but syncing its parent directory {} failed ({error}); this restore is not \
             in effect. Check disk space, mounts and the filesystem, then retry.",
            parent.display(),
            parent.display(),
        ),
    )
    .into()
}

/// 本产品在数据库目录写下的临时文件前缀。
pub const TEMP_FILE_PREFIXES: [&str; 2] = [".pierwave-restore-", ".pierwave-backup-"];

/// 启动清理只删超过这个年龄的临时文件：1 小时足够覆盖 512 MB 上传/解压，
/// 又不会误删另一个仍在进行中的请求写下的半成品。
pub const STALE_TEMP_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3_600);

/// `.pre-restore-*` 回滚副本的默认保留期：7 天。
///
/// 这些文件是**完整的旧业务库**，可能含证书私钥、用户密码哈希与已加密设置；
/// 恢复成功后它们只用于短期回滚，长时间堆在磁盘上既是泄露面也是空间浪费。
pub const PRE_RESTORE_MAX_AGE: std::time::Duration =
    std::time::Duration::from_secs(7 * 24 * 60 * 60);

/// 启动时清理超过 `max_age` 的 `<db>.pre-restore-*` 回滚副本，返回删除的路径。
///
/// - 只匹配主库文件名 + `.pre-restore-` 前缀的普通文件；
/// - 主文件与它的 `-wal` / `-shm` 旁路文件一起删除；
/// - 删除失败只记 `warn`，不影响启动；
/// - mtime 在「未来」（时钟回拨）时不当作过期。
pub fn cleanup_stale_pre_restore_files(
    db_path: &Path,
    max_age: std::time::Duration,
) -> Vec<PathBuf> {
    let dir = db_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let db_name = db_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if db_name.is_empty() {
        return Vec::new();
    }
    let prefix = format!("{db_name}{PRE_RESTORE_INFIX}");
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let now = std::time::SystemTime::now();
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(&prefix) {
            continue;
        }
        // 旁路文件由主文件那次删除一起处理，避免重复或只删一半。
        if name.ends_with("-wal") || name.ends_with("-shm") {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age <= max_age {
            continue;
        }
        for suffix in ["-wal", "-shm"] {
            let sidecar = append_suffix(&path, suffix);
            if sidecar.exists() {
                if let Err(error) = fs::remove_file(&sidecar) {
                    tracing::warn!(
                        path = %sidecar.display(),
                        %error,
                        "清理过期 pre-restore 旁路文件失败（继续启动）"
                    );
                }
            }
        }
        match fs::remove_file(&path) {
            Ok(()) => removed.push(path),
            Err(error) => tracing::warn!(
                path = %path.display(),
                %error,
                "清理过期 pre-restore 回滚副本失败（继续启动）"
            ),
        }
    }
    removed
}

/// 启动时清理上次崩溃/断电流下的临时文件，返回实际删除的路径。
///
/// 只处理 [`TEMP_FILE_PREFIXES`] 开头、且修改时间早于 `max_age` 的**普通文件**；
/// 正在上传/解压的临时文件（mtime 很新）与其它文件一律不动。删除失败只记
/// `warn`，不影响启动。
pub fn cleanup_stale_temp_files(db_path: &Path, max_age: std::time::Duration) -> Vec<PathBuf> {
    let dir = db_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let now = std::time::SystemTime::now();
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !TEMP_FILE_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
        {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        // 时钟回拨（mtime 在“未来”）时 `duration_since` 返回 Err：不要当成过期。
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age <= max_age {
            continue;
        }
        match fs::remove_file(&path) {
            Ok(()) => removed.push(path),
            Err(error) => tracing::warn!(
                path = %path.display(),
                %error,
                "清理启动残留临时文件失败（继续启动）"
            ),
        }
    }
    removed
}

/// 启动时应用 `<db>.restore-pending`，用数据库同目录/环境变量推导出的当前
/// 主密钥复核候选库。便捷入口；需要显式指定密钥（例如测试）时用
/// [`apply_pending_restore_with_key`]。
pub async fn apply_pending_restore(db_path: &Path) -> anyhow::Result<RestoreOutcome> {
    if !pending_path(db_path).exists() {
        return Ok(RestoreOutcome::NoPending);
    }
    let key = crate::secret_box::SecretKey::for_database(Some(db_path))?;
    apply_pending_restore_with_key(db_path, &key).await
}

/// 同 [`apply_pending_restore`]，但由调用方提供**当前主密钥**。
///
/// 上传时已经用当时的密钥校验过；但管理员可能在文件落成 `.restore-pending`
/// **之后**更换 `secret.key` / `PIERWAVE_SECRET_KEY`（手工放文件也会绕过上传
/// 校验）。因此启动换库前必须再用**当前**主密钥扫一遍候选库：解不开就保留
/// pending、拒绝应用，让主控带着可读原因继续启动，而不是换进一个秘密全部
/// 报废的库。
///
/// - 没有待恢复文件：返回 [`RestoreOutcome::NoPending`]；
/// - 校验不通过（含秘密解不开）：返回 [`RestoreOutcome::Rejected`]，
///   **不替换**、文件保留；
/// - 校验通过：当前库（含 `-wal`/`-shm` 旁路文件）改名为
///   `<db>.pre-restore-<ts>`，待恢复文件改名为正式库。
///
/// 任一步改名失败都会尽量回滚已经移动的文件并返回错误，避免出现
/// 「主库没了、旧库也不知道在哪」的半完成状态。
pub async fn apply_pending_restore_with_key(
    db_path: &Path,
    key: &crate::secret_box::SecretKey,
) -> anyhow::Result<RestoreOutcome> {
    apply_pending_restore_with_sync(db_path, key, &crate::fs_security::sync_dir).await
}

/// 同 [`apply_pending_restore_with_key`]，但使用与导出 / `/backup/info` 相同的
/// 大小上限（主控传入 `AppState.max_backup_bytes`）。
///
/// 上传阶段允许 2 GiB 的备份，如果启动复核仍用旧的 512 MiB 常量，会在换库前
/// 把一份合法 pending 判成超限，恢复「成功上传、重启被拒」。因此这两个入口
/// 必须使用同一个上限。
pub async fn apply_pending_restore_with_key_and_limit(
    db_path: &Path,
    key: &crate::secret_box::SecretKey,
    max_bytes: u64,
) -> anyhow::Result<RestoreOutcome> {
    apply_pending_restore_with_sync_and_limit(
        db_path,
        key,
        &crate::fs_security::sync_dir,
        max_bytes,
    )
    .await
}

/// 同 [`apply_pending_restore_with_key`]，但由调用方提供目录 `fsync` 实现。
///
/// 换库是**两次**关键 `rename` 之一（另一次是上传落位）；`rename` 只保证
/// 同一时刻能看到哪个名字，不保证目录项在崩溃后仍然存在，所以换库成功后
/// 必须 `fsync` 父目录。同步失败会回滚本次换库并返回可读的 `Rejected`，
/// 不能把「可能没落盘」报成已应用。
pub async fn apply_pending_restore_with_sync(
    db_path: &Path,
    key: &crate::secret_box::SecretKey,
    sync_dir: SyncDirFn<'_>,
) -> anyhow::Result<RestoreOutcome> {
    apply_pending_restore_with_sync_and_limit(db_path, key, sync_dir, MAX_BACKUP_BYTES).await
}

/// [`apply_pending_restore_with_sync`] 的可注入上限版本；主控启动时用
/// `PIERWAVE_BACKUP_MAX_BYTES` / `PIERWAVE_MAX_BACKUP_MB` 推导出的值调用。
pub async fn apply_pending_restore_with_sync_and_limit(
    db_path: &Path,
    key: &crate::secret_box::SecretKey,
    sync_dir: SyncDirFn<'_>,
    max_bytes: u64,
) -> anyhow::Result<RestoreOutcome> {
    let pending = pending_path(db_path);
    if !pending.exists() {
        return Ok(RestoreOutcome::NoPending);
    }

    // 先收紧：即使随后校验失败、文件被保留，也不该让 group/other 读到其中的数据。
    if let Err(error) = crate::fs_security::ensure_private_file(&pending) {
        tracing::warn!(
            path = %pending.display(),
            %error,
            "收紧待恢复文件权限失败（继续校验）"
        );
    }

    if let Err(error) = validate_backup_file_with_limit(&pending, max_bytes).await {
        return Ok(RestoreOutcome::Rejected {
            reason: format!("{error:#}"),
        });
    }

    // 结构合法还不够：恢复后主控会用当前主密钥解密 settings。若候选库里的
    // enc:v1 值是用另一把密钥写的，换库就等于把设置页、WebDAV、告警、订阅
    // 一起换坏。这里只报键名，不输出密文/明文。
    match unreadable_encrypted_settings(&pending, key).await {
        Ok(unreadable) if unreadable.is_empty() => {}
        Ok(unreadable) => {
            return Ok(RestoreOutcome::Rejected {
                reason: format!(
                    "待恢复备份中的秘密设置无法用当前主密钥解密（{}）；已保留 {}，未替换当前\
                     数据库。请恢复写入该备份时使用的 secret.key 或 PIERWAVE_SECRET_KEY 后重启。 / \
                     The pending backup contains secrets that the current master key cannot \
                     decrypt ({}); the pending file was kept and the current database was not \
                     replaced. Restore the original secret.key / PIERWAVE_SECRET_KEY and restart.",
                    unreadable.join("、"),
                    pending.display(),
                    unreadable.join(", "),
                ),
            });
        }
        Err(error) => {
            // 扫描失败同样不能赌运气换库：保留现场，由管理员处理。
            return Ok(RestoreOutcome::Rejected {
                reason: format!(
                    "无法扫描待恢复备份中的秘密设置（{}），未替换当前数据库；请检查文件后重试。 / \
                     Failed to scan secrets in the pending backup ({}); the current database was \
                     not replaced.",
                    error, error
                ),
            });
        }
    }

    // R3：恢复旧库后 `config_version` 可能低于现场 Agent 已应用的版本，
    // Agent 只接受更大的版本。把所有服务器提升到 `max(旧主库, 备份库) + 1`，
    // 保证**每台**恢复后的服务器都严格大于恢复前的任何版本。
    let current_max = max_config_version_on_disk(db_path).await?;
    let restored_max = max_config_version_on_disk(&pending).await?;
    let applied_version = match restored_max {
        Some(restored) => {
            let current = current_max.unwrap_or(restored).max(restored);
            Some(
                current
                    .checked_add(1)
                    .context("恢复后提升 config_version 溢出 i64 上限")?,
            )
        }
        None => None,
    };
    let servers_bumped = match applied_version {
        Some(version) => bump_pending_config_versions(&pending, version).await?,
        None => 0,
    };

    let previous = move_current_aside(db_path)?;
    if let Err(error) = fs::rename(&pending, db_path) {
        rollback_previous(db_path, previous.as_deref());
        return Err(error).with_context(|| {
            format!(
                "用待恢复文件替换数据库失败：{} -> {}",
                pending.display(),
                db_path.display()
            )
        });
    }

    // R1：换库 rename 只改目录项，不保证崩溃后仍可见；必须 fsync 父目录。
    let parent = db_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if let Err(error) = sync_dir(parent) {
        // 不能把「可能没落盘」报成已应用：把候选库放回 pending、旧库搬回原位，
        // 然后返回可读的 Rejected，让主控继续用旧库启动。
        let rollback = rollback_applied_swap(db_path, &pending, previous.as_deref());
        let mut reason = format!("{:#}", sync_failed_error(parent, &error));
        if let Err(problems) = rollback {
            reason.push_str(&format!(
                " 回滚也未完全成功（{problems}），请人工检查 {} 与 pending 文件 / \
                 rollback was incomplete ({problems}); inspect {} and the pending file manually",
                db_path.display(),
                db_path.display(),
            ));
        }
        return Ok(RestoreOutcome::Rejected { reason });
    }

    // 待恢复文件可能是旧版本上传的 0644 副本；落位后主库必须立即收紧。
    crate::fs_security::ensure_private_file(db_path)
        .with_context(|| format!("收紧恢复后的数据库权限失败：{}", db_path.display()))?;

    Ok(RestoreOutcome::Applied {
        pending,
        previous,
        config_version: if servers_bumped > 0 {
            applied_version
        } else {
            None
        },
        servers_bumped,
    })
}

/// 读取一个数据库文件里所有服务器的最大 `config_version`；文件不存在返回 `None`。
///
/// 用可写连接打开：旧主库可能处于 WAL 模式且带着 `-wal`，只读打开在缺少
/// `-shm` 时会失败；这里只读一列，不会修改业务数据。
async fn max_config_version_on_disk(path: &Path) -> anyhow::Result<Option<i64>> {
    if !path.exists() {
        return Ok(None);
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .busy_timeout(std::time::Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .with_context(|| format!("无法打开数据库读取配置版本：{}", path.display()))?;
    let result = repo::servers::max_config_version(&pool)
        .await
        .with_context(|| format!("读取配置版本失败：{}", path.display()));
    pool.close().await;
    result
}

/// 在换库之前把待恢复库里所有服务器的 `config_version` 统一提升。
async fn bump_pending_config_versions(pending: &Path, target: i64) -> anyhow::Result<u64> {
    let options = SqliteConnectOptions::new()
        .filename(pending)
        .busy_timeout(std::time::Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .with_context(|| format!("无法打开待恢复数据库以提升配置版本：{}", pending.display()))?;
    let result = async {
        // 必须切回回滚日志：否则提交停在 `-wal` 里，换库只 rename 主文件会把
        // 这次版本提升丢掉（甚至让恢复后的库缺页）。
        repo::backup::use_rollback_journal(&pool).await?;
        repo::servers::set_all_config_versions(&pool, target).await
    }
    .await;
    pool.close().await;
    let bumped =
        result.with_context(|| format!("提升待恢复数据库的配置版本失败：{}", pending.display()))?;
    for suffix in ["-wal", "-shm"] {
        let sidecar = append_suffix(pending, suffix);
        if sidecar.exists() {
            bail!(
                "提升配置版本后仍残留旁路文件 {}，拒绝换库（可能丢失提交）",
                sidecar.display()
            );
        }
    }
    Ok(bumped)
}

/// 换库并 `fsync` 失败后的回滚：候选库改回 pending，旧库搬回主库位置。
fn rollback_applied_swap(
    db_path: &Path,
    pending: &Path,
    previous: Option<&Path>,
) -> Result<(), String> {
    fs::rename(db_path, pending).map_err(|error| format!("把候选库改回 pending 失败：{error}"))?;
    if let Some(previous) = previous {
        for suffix in ["-wal", "-shm"] {
            let source = append_suffix(previous, suffix);
            if source.exists() {
                let _ = fs::rename(&source, append_suffix(db_path, suffix));
            }
        }
        fs::rename(previous, db_path).map_err(|error| format!("把旧库搬回原位失败：{error}"))?;
    }
    Ok(())
}

/// 把当前主库与 WAL/SHM 旁路文件一起改名，返回回滚副本路径。
fn move_current_aside(db_path: &Path) -> anyhow::Result<Option<PathBuf>> {
    if !db_path.exists() {
        return Ok(None);
    }

    // 同一秒内重复调用时不要让 rename 覆盖已有的回滚副本。
    let timestamp = filename_timestamp();
    let mut previous = pre_restore_path(db_path, &timestamp);
    let mut serial = 1;
    while previous.exists() {
        previous = pre_restore_path(db_path, &format!("{timestamp}-{serial}"));
        serial += 1;
    }

    fs::rename(db_path, &previous)
        .with_context(|| format!("把当前数据库改名为 {} 失败", previous.display()))?;

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["-wal", "-shm"] {
        let source = append_suffix(db_path, suffix);
        if !source.exists() {
            continue;
        }
        let target = append_suffix(&previous, suffix);
        if let Err(error) = fs::rename(&source, &target) {
            for (source, target) in moved.iter().rev() {
                let _ = fs::rename(target, source);
            }
            let _ = fs::rename(&previous, db_path);
            return Err(error)
                .with_context(|| format!("把数据库旁路文件改名为 {} 失败", target.display()));
        }
        moved.push((source, target));
    }
    Ok(Some(previous))
}

/// 替换失败时把旧库（含旁路文件）搬回原位；尽力而为，不覆盖原始错误。
fn rollback_previous(db_path: &Path, previous: Option<&Path>) {
    let Some(previous) = previous else {
        return;
    };
    for suffix in ["-wal", "-shm"] {
        let source = append_suffix(previous, suffix);
        if source.exists() {
            let _ = fs::rename(&source, append_suffix(db_path, suffix));
        }
    }
    if previous.exists() {
        let _ = fs::rename(previous, db_path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::User;
    use crate::repo::users::{self, NewUser};
    use crate::Db;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "pierwave-domain-backup-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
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
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    async fn open_db(path: &Path) -> Db {
        Db::connect(&format!("sqlite://{}?mode=rwc", path.display()))
            .await
            .unwrap()
    }

    async fn create_user(db: &Db, username: &str) -> User {
        users::create(
            &db.pool,
            NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
    }

    fn domain_error(error: &anyhow::Error) -> &DomainError {
        error
            .chain()
            .find_map(|cause| cause.downcast_ref::<DomainError>())
            .expect("备份校验错误必须携带 DomainError")
    }

    #[tokio::test]
    async fn snapshot_is_a_readable_database_with_required_tables() {
        let dir = TestDir::new("snapshot");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        create_user(&db, "admin").await;

        let target = dir.file("snapshot.db");
        create_snapshot(&db.pool, &target).await.unwrap();
        validate_backup_file(&target).await.unwrap();

        let snapshot = open_db(&target).await;
        assert!(repo::backup::table_exists(&snapshot.pool, "users")
            .await
            .unwrap());
        assert_eq!(users::count(&snapshot.pool).await.unwrap(), 1);
        assert_eq!(
            users::find_by_username(&snapshot.pool, "admin")
                .await
                .unwrap()
                .unwrap()
                .username,
            "admin"
        );
        snapshot.pool.close().await;
    }

    /// 恢复前必须能用当前主密钥解开备份里的每一个 `enc:v1:` 值。
    #[tokio::test]
    async fn detects_secret_settings_written_with_another_master_key() {
        let dir = TestDir::new("key-mismatch");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        let other = crate::secret_box::SecretKey::from_bytes([0x5A; crate::secret_box::KEY_LEN]);
        repo::settings::set(
            &db.pool,
            "telegram_bot_token",
            &crate::secret_box::encrypt_setting(&other, "123456:other-instance"),
        )
        .await
        .unwrap();
        let snapshot = dir.file("other-key.db");
        create_snapshot(&db.pool, &snapshot).await.unwrap();

        let unreadable = unreadable_encrypted_settings(&snapshot, db.secret_key())
            .await
            .unwrap();
        assert_eq!(unreadable, vec!["telegram_bot_token".to_string()]);
        assert!(!format!("{unreadable:?}").contains("other-instance"));

        assert!(
            unreadable_encrypted_settings(&snapshot, &other)
                .await
                .unwrap()
                .is_empty(),
            "同一把密钥不应报告任何问题"
        );

        // force = 丢弃旧秘密：只删解不开的行，之后扫描为空。
        let discarded = discard_unreadable_settings(&snapshot, db.secret_key())
            .await
            .unwrap();
        assert_eq!(discarded, unreadable);
        assert!(unreadable_encrypted_settings(&snapshot, db.secret_key())
            .await
            .unwrap()
            .is_empty());
        db.pool.close().await;
    }

    /// force 丢弃依赖秘密时，依赖它的开关必须一起关掉，不能留下悬空状态。
    #[tokio::test]
    async fn discarding_unreadable_secrets_turns_off_dependent_switches() {
        let dir = TestDir::new("force-switches");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("telegram_bot_enabled", "1"),
        ] {
            repo::settings::set(&db.pool, key, value).await.unwrap();
        }
        let other = crate::secret_box::SecretKey::generate().unwrap();
        for key in [
            "backup_webdav_password",
            "telegram_bot_token",
            "hmac_secret_v1",
        ] {
            repo::settings::set(
                &db.pool,
                key,
                &crate::secret_box::encrypt_setting(&other, "other-instance"),
            )
            .await
            .unwrap();
        }
        let snapshot = dir.file("force-switches.db");
        create_snapshot(&db.pool, &snapshot).await.unwrap();
        db.pool.close().await;

        let discarded = discard_unreadable_settings(&snapshot, db.secret_key())
            .await
            .unwrap();
        assert_eq!(
            discarded,
            vec![
                "backup_webdav_password".to_string(),
                "hmac_secret_v1".to_string(),
                "telegram_bot_token".to_string(),
            ]
        );

        let restored = open_db(&snapshot).await;
        for key in ["backup_webdav_enabled", "telegram_bot_enabled"] {
            assert_eq!(
                repo::settings::get(&restored.pool, key)
                    .await
                    .unwrap()
                    .as_deref(),
                Some("0"),
                "丢弃凭据后 {key} 必须关闭，不能留下 enabled=1 的悬空开关"
            );
        }
        restored.pool.close().await;
    }

    /// 快照会被 gzip 后下载/上传到远端：文件本身必须只有属主可读。
    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("snapshot-perm");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();

        let target = dir.file("snapshot.db");
        create_snapshot(&db.pool, &target).await.unwrap();
        let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "VACUUM INTO 产物必须是 0600");
        db.pool.close().await;
    }

    /// 待恢复文件同样含完整业务数据，落位后必须是 0600。
    #[cfg(unix)]
    #[tokio::test]
    async fn pending_restore_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("pending-perm");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        current.pool.close().await;

        // 用一份合法快照冒充上传成功后的落盘结果。
        let source_path = dir.file("source.db");
        let source = open_db(&source_path).await;
        source.migrate().await.unwrap();
        let snapshot = dir.file("snapshot.db");
        create_snapshot(&source.pool, &snapshot).await.unwrap();
        source.pool.close().await;

        let pending = pending_path(&db_path);
        std::fs::copy(&snapshot, &pending).unwrap();
        let mode_before = std::fs::metadata(&pending).unwrap().permissions().mode() & 0o777;
        // 模拟上传临时文件之前可能过宽的历史状态；启动应用恢复时必须收紧。
        std::fs::set_permissions(&pending, std::fs::Permissions::from_mode(0o644)).unwrap();
        let outcome = apply_pending_restore(&db_path).await.unwrap();
        assert!(
            matches!(outcome, RestoreOutcome::Applied { .. }),
            "{outcome:?}"
        );
        let mode = std::fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "恢复后的主库必须是 0600（之前是 {mode_before:04o} 的副本）"
        );
    }

    #[tokio::test]
    async fn rejects_non_sqlite_empty_and_tableless_files() {
        let dir = TestDir::new("invalid");

        let text = dir.file("text.db");
        fs::write(&text, b"this is not a database").unwrap();
        let error = validate_backup_file(&text).await.unwrap_err();
        assert_eq!(domain_error(&error).code, "backup.restore_bad_header");
        let reason = error.to_string();
        assert!(reason.contains("SQLite format 3"), "实际：{reason}");

        let empty = dir.file("empty.db");
        fs::write(&empty, b"").unwrap();
        let error = validate_backup_file(&empty).await.unwrap_err();
        assert_eq!(domain_error(&error).code, "backup.restore_invalid");
        let reason = error.to_string();
        assert!(reason.contains("为空"), "实际：{reason}");

        // 合法 SQLite 文件，但没有业务表。
        let tableless = dir.file("tableless.db");
        let db = open_db(&tableless).await;
        sqlx::query("CREATE TABLE dummy (id INTEGER PRIMARY KEY)")
            .execute(&db.pool)
            .await
            .unwrap();
        db.pool.close().await;
        let error = validate_backup_file(&tableless).await.unwrap_err();
        assert_eq!(domain_error(&error).code, "backup.restore_missing_tables");
        let reason = error.to_string();
        assert!(reason.contains("users"), "实际：{reason}");
        assert!(reason.contains("settings"), "实际：{reason}");
        assert!(reason.contains("servers"), "实际：{reason}");
        assert!(reason.contains("_sqlx_migrations"), "实际：{reason}");
    }

    /// 截断一页的 SQLite 文件：表还在 sqlite_master 里，但页链已经不完整。
    /// 恢复前必须靠完整性校验拒绝，而不是等启动后查询才炸。
    #[tokio::test]
    async fn rejects_truncated_sqlite_backup() {
        let dir = TestDir::new("truncated");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        create_user(&db, "admin").await;

        let target = dir.file("truncated.db");
        create_snapshot(&db.pool, &target).await.unwrap();
        db.pool.close().await;

        let len = fs::metadata(&target).unwrap().len();
        assert!(len > 4096, "迁移后的库不止一页，才有截断空间");
        let file = fs::OpenOptions::new().write(true).open(&target).unwrap();
        file.set_len(len - 4096).unwrap();
        drop(file);

        let error = validate_backup_file(&target).await.unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(
            domain.code, "backup.restore_corrupt",
            "截断的备份必须被判为损坏：{domain}"
        );
        let reason = error.to_string();
        assert!(
            reason.contains("完整性") || reason.contains("损坏") || reason.contains("截断"),
            "错误要可读：{reason}"
        );
    }

    /// quick_check 的耗时口径：在 ~20 MB 的合成库上测 `validate_backup_file`
    /// 的墙钟时间。阈值刻意放宽到 10 秒，只防「随库大小爆炸」的回归，不做性能基准。
    #[tokio::test]
    async fn integrity_check_stays_fast_on_a_moderate_database() {
        let dir = TestDir::new("integrity-perf");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        create_user(&db, "admin").await;
        sqlx::query("CREATE TABLE synthetic (id INTEGER PRIMARY KEY, payload BLOB)")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "WITH RECURSIVE seq(x) AS (
                 SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 10000
             )
             INSERT INTO synthetic (payload) SELECT randomblob(2048) FROM seq",
        )
        .execute(&db.pool)
        .await
        .unwrap();

        let target = dir.file("moderate.db");
        create_snapshot(&db.pool, &target).await.unwrap();
        db.pool.close().await;

        let started = std::time::Instant::now();
        validate_backup_file(&target).await.unwrap();
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(10),
            "~20 MB 备份的校验耗时 {elapsed:?} 超出预期"
        );
    }

    #[tokio::test]
    async fn rejects_non_file_and_oversized_backups() {
        let dir = TestDir::new("size");

        // 目录不是普通文件：不能交给 SQLite。
        let error = validate_backup_file(&dir.path).await.unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_invalid");
        assert!(domain.message.contains("普通文件"), "{domain}");

        // 稀疏文件只占元数据，足以触发大小检查而不真的写 512 MB。
        let oversized = dir.file("oversized.db");
        let file = File::create(&oversized).unwrap();
        file.set_len(MAX_BACKUP_BYTES + 1).unwrap();
        drop(file);
        let error = validate_backup_file(&oversized).await.unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_too_large");
        assert_eq!(
            domain.params,
            json!({ "max_bytes": MAX_BACKUP_BYTES, "max_mb": 512 })
        );
        assert!(domain.message.contains("超过 512 MB"), "{domain}");
    }

    /// 恢复的大小上限由调用方传入：512 / 2048 两个量级都按同一份参数报错，
    /// 不再写死 512 MB。小上限用字节（测试无需造大文件）。
    #[tokio::test]
    async fn restore_size_limit_is_injectable_and_reported_in_params() {
        let dir = TestDir::new("custom-size");

        let over_512 = dir.file("over-512.db");
        let file = File::create(&over_512).unwrap();
        file.set_len(513).unwrap();
        drop(file);
        let error = validate_backup_file_with_limit(&over_512, 512)
            .await
            .unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_too_large");
        assert_eq!(
            domain.params,
            json!({ "max_bytes": 512, "max_mb": 0 }),
            "报错必须带实际生效的 512 字节上限"
        );
        assert!(domain.message.contains("512 字节"), "{domain}");

        // 2048 上限下 1 KiB 文件通过大小检查，继续走到文件头校验。
        let under_2048 = dir.file("under-2048.db");
        let file = File::create(&under_2048).unwrap();
        file.set_len(1024).unwrap();
        drop(file);
        let error = validate_backup_file_with_limit(&under_2048, 2048)
            .await
            .unwrap_err();
        assert_eq!(
            domain_error(&error).code,
            "backup.restore_bad_header",
            "1 KiB < 2048 上限，不能报超限"
        );

        let over_2048 = dir.file("over-2048.db");
        let file = File::create(&over_2048).unwrap();
        file.set_len(2049).unwrap();
        drop(file);
        let error = validate_backup_file_with_limit(&over_2048, 2048)
            .await
            .unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_too_large");
        assert_eq!(domain.params, json!({ "max_bytes": 2048, "max_mb": 0 }));
        assert!(domain.message.contains("2048 字节"), "{domain}");

        // 生产量级：512 MiB 与 2048 MiB 的上限也必须按传入值报错。
        let mib = 1024 * 1024;
        let at_512 = dir.file("over-512mib.db");
        let file = File::create(&at_512).unwrap();
        file.set_len(512 * mib + 1).unwrap();
        drop(file);
        let error = validate_backup_file_with_limit(&at_512, 512 * mib)
            .await
            .unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_too_large");
        assert_eq!(
            domain.params,
            json!({ "max_bytes": 512 * mib, "max_mb": 512 })
        );

        // 同一个 512 MiB + 1 文件在 2048 MiB 上限下通过大小检查，继续走到
        // 文件头校验（稀疏文件只有元数据，不会真的读 512 MiB）。
        let error = validate_backup_file_with_limit(&at_512, 2048 * mib)
            .await
            .unwrap_err();
        assert_eq!(domain_error(&error).code, "backup.restore_bad_header");

        let at_2048 = dir.file("over-2048mib.db");
        let file = File::create(&at_2048).unwrap();
        file.set_len(2048 * mib + 1).unwrap();
        drop(file);
        let error = validate_backup_file_with_limit(&at_2048, 2048 * mib)
            .await
            .unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_too_large");
        assert_eq!(
            domain.params,
            json!({ "max_bytes": 2048 * mib, "max_mb": 2048 })
        );
    }

    #[tokio::test]
    async fn rejects_migration_version_newer_than_this_binary() {
        let dir = TestDir::new("future");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();
        create_user(&db, "admin").await;
        sqlx::query(
            "INSERT INTO _sqlx_migrations
                (version, description, success, checksum, execution_time)
             VALUES (?, 'from the future', 1, ?, 0)",
        )
        .bind(crate::latest_migration_version() + 1)
        .bind(Vec::<u8>::new())
        .execute(&db.pool)
        .await
        .unwrap();

        let target = dir.file("future.db");
        create_snapshot(&db.pool, &target).await.unwrap();
        let error = validate_backup_file(&target).await.unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_migration_too_new");
        assert_eq!(
            domain.params,
            json!({
                "version": crate::latest_migration_version() + 1,
                "supported": crate::latest_migration_version(),
            })
        );
        let reason = error.to_string();
        assert!(reason.contains("迁移版本"), "实际：{reason}");
        assert!(reason.contains("高于当前程序支持"), "实际：{reason}");
        db.pool.close().await;
    }

    /// 把一份带指定用户的合法快照复制成 `.restore-pending`。
    async fn stage_pending_with_user(dir: &TestDir, db_path: &Path, username: &str) {
        let source_path = dir.file(&format!("source-{username}.db"));
        let source = open_db(&source_path).await;
        source.migrate().await.unwrap();
        create_user(&source, username).await;
        let snapshot = dir.file(&format!("snapshot-{username}.db"));
        create_snapshot(&source.pool, &snapshot).await.unwrap();
        source.pool.close().await;
        fs::copy(&snapshot, pending_path(db_path)).unwrap();
    }

    /// R1：pending 落位后必须 `fsync` 父目录；失败要回滚落位并返回可读错误。
    #[test]
    fn landing_pending_fsyncs_parent_and_rolls_back_on_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        static CALLS: AtomicUsize = AtomicUsize::new(0);

        fn counting_sync(path: &Path) -> std::io::Result<()> {
            CALLS.fetch_add(1, Ordering::SeqCst);
            crate::fs_security::sync_dir(path)
        }

        let dir = TestDir::new("land-fsync");
        let raw = dir.file("upload.tmp");
        fs::write(&raw, b"sqlite").unwrap();
        let pending = pending_path(&dir.db_path());
        land_pending_restore_with_sync(&raw, &pending, &counting_sync).unwrap();
        assert!(pending.exists(), "成功落位后必须存在 pending");
        assert_eq!(
            CALLS.load(Ordering::SeqCst),
            1,
            "pending 落位后必须恰好 fsync 一次父目录"
        );

        let raw_fail = dir.file("upload-fail.tmp");
        fs::write(&raw_fail, b"sqlite").unwrap();
        let pending_fail = dir.file("failed.db.restore-pending");
        let error = land_pending_restore_with_sync(&raw_fail, &pending_fail, &|_: &Path| {
            Err(std::io::Error::other("injected fsync failure"))
        })
        .unwrap_err();
        let message = format!("{error:#}");
        assert!(
            message.contains("同步目录") || message.contains("fsync"),
            "错误要可读并指出同步失败：{message}"
        );
        assert!(
            !pending_fail.exists(),
            "fsync 失败必须撤销落位，不能留下一个可能未落盘的 pending"
        );
    }

    /// R1：换库 rename 之后必须 `fsync` 父目录；成功路径恰好一次。
    #[tokio::test]
    async fn apply_pending_restore_fsyncs_parent_and_rolls_back_on_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        static CALLS: AtomicUsize = AtomicUsize::new(0);

        fn counting_sync(path: &Path) -> std::io::Result<()> {
            CALLS.fetch_add(1, Ordering::SeqCst);
            crate::fs_security::sync_dir(path)
        }

        let dir = TestDir::new("apply-fsync");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        create_user(&current, "old-admin").await;
        current.pool.close().await;
        stage_pending_with_user(&dir, &db_path, "restored-admin").await;

        let key = crate::secret_box::SecretKey::for_database(Some(&db_path)).unwrap();
        let outcome = apply_pending_restore_with_sync(&db_path, &key, &counting_sync)
            .await
            .unwrap();
        assert!(
            matches!(outcome, RestoreOutcome::Applied { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            CALLS.load(Ordering::SeqCst),
            1,
            "换库 rename 后必须恰好 fsync 一次父目录"
        );
        let restored = open_db(&db_path).await;
        assert!(users::find_by_username(&restored.pool, "restored-admin")
            .await
            .unwrap()
            .is_some());
        restored.pool.close().await;

        // 失败路径：sync 失败必须回滚换库，主库仍是旧库，pending 保留。
        let dir = TestDir::new("apply-fsync-fail");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        create_user(&current, "old-admin").await;
        current.pool.close().await;
        stage_pending_with_user(&dir, &db_path, "restored-admin").await;

        let key = crate::secret_box::SecretKey::for_database(Some(&db_path)).unwrap();
        let outcome = apply_pending_restore_with_sync(&db_path, &key, &|_: &Path| {
            Err(std::io::Error::other("injected fsync failure"))
        })
        .await
        .unwrap();
        let reason = match outcome {
            RestoreOutcome::Rejected { reason } => reason,
            other => panic!("fsync 失败不能报成功，实际 {other:?}"),
        };
        assert!(
            reason.contains("同步目录") || reason.contains("fsync"),
            "拒绝原因要可读并指出同步失败：{reason}"
        );
        assert!(pending_path(&db_path).exists(), "回滚后必须保留 pending");
        let current = open_db(&db_path).await;
        assert!(
            users::find_by_username(&current.pool, "old-admin")
                .await
                .unwrap()
                .is_some(),
            "fsync 失败后必须回滚到旧库"
        );
        assert!(
            users::find_by_username(&current.pool, "restored-admin")
                .await
                .unwrap()
                .is_none(),
            "fsync 失败后候选库不能生效"
        );
        current.pool.close().await;
    }

    /// R3：恢复应用时把所有服务器的 `config_version` 提升到
    /// `max(恢复前主库, 备份库) + 1`，保证现场 Agent 收到更大的版本。
    #[tokio::test]
    async fn apply_pending_restore_bumps_config_versions_above_both_databases() {
        let dir = TestDir::new("apply-bump");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        for name in ["live-a", "live-b"] {
            create_user(&current, name).await;
        }
        let (live_server, _) =
            repo::servers::create(&current.pool, "live-1", "1.1.1.1", "external")
                .await
                .unwrap();
        repo::servers::set_all_config_versions(&current.pool, 11)
            .await
            .unwrap();
        current.pool.close().await;

        // 备份库里的版本更低（旧库），但现场 Agent 可能已经应用过 11。
        let source_path = dir.file("source-bump.db");
        let source = open_db(&source_path).await;
        source.migrate().await.unwrap();
        for name in ["backup-a", "backup-b", "backup-c"] {
            let (server, _) = repo::servers::create(&source.pool, name, "2.2.2.2", "external")
                .await
                .unwrap();
            let _ = server;
        }
        repo::servers::set_all_config_versions(&source.pool, 8)
            .await
            .unwrap();
        let snapshot = dir.file("snapshot-bump.db");
        create_snapshot(&source.pool, &snapshot).await.unwrap();
        source.pool.close().await;
        fs::copy(&snapshot, pending_path(&db_path)).unwrap();

        let outcome = apply_pending_restore(&db_path).await.unwrap();
        let (bumped_to, servers) = match outcome {
            RestoreOutcome::Applied {
                config_version,
                servers_bumped,
                ..
            } => (config_version, servers_bumped),
            other => panic!("应已应用，实际 {other:?}"),
        };
        assert_eq!(
            bumped_to,
            Some(12),
            "必须是 max(恢复前 11, 备份 8) + 1 = 12"
        );
        assert_eq!(servers, 3, "备份库里的 3 台服务器都要提升");

        let restored = open_db(&db_path).await;
        let rows = repo::servers::list(&restored.pool).await.unwrap();
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert_eq!(
                row.config_version, 12,
                "服务器 {} 的版本必须严格大于 11",
                row.name
            );
        }
        assert!(
            rows.iter().all(|row| row.id != live_server.id),
            "恢复后应是备份库的服务器集合"
        );
        restored.pool.close().await;
    }

    #[tokio::test]
    async fn applies_valid_pending_and_keeps_previous_database() {
        let dir = TestDir::new("apply");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        create_user(&current, "old-admin").await;

        // 另建一个「备份库」，里面是恢复后应出现的数据。
        let source_path = dir.file("source.db");
        let source = open_db(&source_path).await;
        source.migrate().await.unwrap();
        create_user(&source, "restored-admin").await;
        let snapshot = dir.file("snapshot.db");
        create_snapshot(&source.pool, &snapshot).await.unwrap();
        source.pool.close().await;

        fs::copy(&snapshot, pending_path(&db_path)).unwrap();
        current.pool.close().await;

        let outcome = apply_pending_restore(&db_path).await.unwrap();
        let previous = match outcome {
            RestoreOutcome::Applied { previous, .. } => previous.expect("应保留旧库"),
            other => panic!("应已应用，实际 {other:?}"),
        };
        assert!(!pending_path(&db_path).exists());
        assert!(previous.exists(), "旧库必须保留用于回滚");

        let restored = open_db(&db_path).await;
        assert!(users::find_by_username(&restored.pool, "restored-admin")
            .await
            .unwrap()
            .is_some());
        assert!(users::find_by_username(&restored.pool, "old-admin")
            .await
            .unwrap()
            .is_none());
        restored.pool.close().await;

        let old = open_db(&previous).await;
        assert!(users::find_by_username(&old.pool, "old-admin")
            .await
            .unwrap()
            .is_some());
        old.pool.close().await;
    }

    #[tokio::test]
    async fn rejects_invalid_pending_without_touching_current_database() {
        let dir = TestDir::new("reject");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        create_user(&current, "old-admin").await;
        current.pool.close().await;

        fs::write(pending_path(&db_path), b"broken").unwrap();
        let outcome = apply_pending_restore(&db_path).await.unwrap();
        match outcome {
            RestoreOutcome::Rejected { reason } => {
                assert!(reason.contains("SQLite format 3"), "实际：{reason}");
            }
            other => panic!("应被拒绝，实际 {other:?}"),
        }
        assert!(pending_path(&db_path).exists(), "失败时保留待恢复文件");

        let current = open_db(&db_path).await;
        assert!(users::find_by_username(&current.pool, "old-admin")
            .await
            .unwrap()
            .is_some());
        current.pool.close().await;
    }

    /// 启动清理只删「超时的本产品临时文件」，正在上传的文件与无关文件不能动。
    #[test]
    fn startup_cleanup_removes_only_stale_pierwave_temp_files() {
        let dir = TestDir::new("stale-temp");
        let db_path = dir.db_path();
        let stale_restore = dir.file(".pierwave-restore-upload-old.tmp");
        let stale_backup = dir.file(".pierwave-backup-20260101-000000-old.tmp");
        let fresh_restore = dir.file(".pierwave-restore-upload-active.tmp");
        let unrelated = dir.file("other.tmp");
        for path in [&stale_restore, &stale_backup, &fresh_restore, &unrelated] {
            fs::write(path, b"x").unwrap();
        }

        let two_hours_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(7_200);
        for path in [&stale_restore, &stale_backup, &unrelated] {
            let file = fs::OpenOptions::new().write(true).open(path).unwrap();
            file.set_times(
                std::fs::FileTimes::new()
                    .set_modified(two_hours_ago)
                    .set_accessed(two_hours_ago),
            )
            .unwrap();
        }

        let removed = cleanup_stale_temp_files(&db_path, std::time::Duration::from_secs(3_600));
        let mut removed: Vec<String> = removed
            .iter()
            .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        removed.sort();
        assert_eq!(
            removed,
            vec![
                ".pierwave-backup-20260101-000000-old.tmp".to_string(),
                ".pierwave-restore-upload-old.tmp".to_string(),
            ],
            "只能清理超时的本产品临时文件"
        );
        assert!(!stale_restore.exists());
        assert!(!stale_backup.exists());
        assert!(fresh_restore.exists(), "正在上传的临时文件不能被删");
        assert!(unrelated.exists(), "无关文件不能被删");
    }

    #[tokio::test]
    async fn no_pending_file_is_a_noop() {
        let dir = TestDir::new("none");
        let outcome = apply_pending_restore(&dir.db_path()).await.unwrap();
        assert_eq!(outcome, RestoreOutcome::NoPending);
    }

    /// B11：手工放进去的 pending（或上传后换过密钥）在启动时必须被当前主密钥
    /// 复核；解不开就拒绝换库，主库保持原样，pending 留给人工处理。
    #[tokio::test]
    async fn apply_rejects_pending_whose_secrets_need_another_master_key() {
        let dir = TestDir::new("apply-key-mismatch");
        let db_path = dir.db_path();
        let current = open_db(&db_path).await;
        current.migrate().await.unwrap();
        create_user(&current, "old-admin").await;
        current.pool.close().await;

        let other_dir = TestDir::new("apply-key-mismatch-source");
        let source = open_db(&other_dir.db_path()).await;
        source.migrate().await.unwrap();
        create_user(&source, "restored-admin").await;
        let canary = "123456:from-another-instance";
        repo::settings::set(
            &source.pool,
            "telegram_bot_token",
            &crate::secret_box::encrypt_setting(source.secret_key(), canary),
        )
        .await
        .unwrap();
        let snapshot = other_dir.file("foreign.db");
        create_snapshot(&source.pool, &snapshot).await.unwrap();
        source.pool.close().await;

        fs::copy(&snapshot, pending_path(&db_path)).unwrap();

        let outcome = apply_pending_restore(&db_path).await.unwrap();
        match outcome {
            RestoreOutcome::Rejected { reason } => {
                assert!(reason.contains("telegram_bot_token"), "实际：{reason}");
                assert!(reason.contains("主密钥"), "实际：{reason}");
                assert!(reason.contains("未替换当前数据库"), "实际：{reason}");
                assert!(!reason.contains(canary), "原因不能泄露秘密：{reason}");
            }
            other => panic!("必须拒绝换库，实际 {other:?}"),
        }

        assert!(pending_path(&db_path).exists(), "拒绝时必须保留 pending");
        let current = open_db(&db_path).await;
        assert!(
            users::find_by_username(&current.pool, "old-admin")
                .await
                .unwrap()
                .is_some(),
            "主库不能被换掉"
        );
        assert!(
            users::find_by_username(&current.pool, "restored-admin")
                .await
                .unwrap()
                .is_none(),
            "候选库的数据不能出现"
        );
        current.pool.close().await;
    }

    /// B18：缺 settings / servers 这类必需表的库要在校验阶段拒绝，不能等扫描
    /// 秘密或启动后才 500。
    #[tokio::test]
    async fn rejects_backup_without_settings_table() {
        let dir = TestDir::new("missing-settings");
        let path = dir.file("missing-settings.db");
        let db = open_db(&path).await;
        sqlx::query("CREATE TABLE users (id TEXT PRIMARY KEY)")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE servers (id TEXT PRIMARY KEY)")
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE _sqlx_migrations (
                 version INTEGER PRIMARY KEY, description TEXT, success INTEGER,
                 checksum BLOB, execution_time INTEGER)",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        db.pool.close().await;

        let error = validate_backup_file(&path).await.unwrap_err();
        let domain = domain_error(&error);
        assert_eq!(domain.code, "backup.restore_missing_tables");
        assert!(domain.message.contains("settings"), "{domain}");
        assert!(domain.message.contains("必需的表"), "{domain}");
    }

    /// B15：启动清理只删超过保留期的 `.pre-restore-*`，新副本与无关文件不动。
    #[test]
    fn startup_cleanup_removes_expired_pre_restore_copies() {
        let dir = TestDir::new("pre-restore-retention");
        let db_path = dir.db_path();
        let old = pre_restore_path(&db_path, "20200101-000000");
        let new = pre_restore_path(&db_path, "20990101-000000");
        let old_wal = append_suffix(&old, "-wal");
        let unrelated = dir.file("notes.txt");
        for path in [&old, &new, &old_wal, &unrelated] {
            fs::write(path, b"x").unwrap();
        }
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 86_400);
        for path in [&old, &old_wal, &unrelated] {
            let file = fs::OpenOptions::new().write(true).open(path).unwrap();
            file.set_times(
                std::fs::FileTimes::new()
                    .set_modified(long_ago)
                    .set_accessed(long_ago),
            )
            .unwrap();
        }

        let removed = cleanup_stale_pre_restore_files(&db_path, PRE_RESTORE_MAX_AGE);
        assert_eq!(removed, vec![old.clone()], "只删过期的回滚主文件");
        assert!(!old.exists(), "过期的 pre-restore 主文件必须删除");
        assert!(!old_wal.exists(), "旁路文件要跟主文件一起删除");
        assert!(new.exists(), "未过期的新副本必须保留");
        assert!(unrelated.exists(), "无关文件不能被删");
    }

    /// 刚初始化（只跑完迁移）的库不是 0 字节，也不该是几十 MB。
    #[tokio::test]
    async fn database_bytes_is_sane_for_freshly_migrated_database() {
        let dir = TestDir::new("fresh-bytes");
        let db = open_db(&dir.db_path()).await;
        db.migrate().await.unwrap();

        let bytes = repo::backup::database_bytes(&db.pool).await.unwrap();
        db.pool.close().await;

        assert!(bytes > 0, "刚初始化的库不应报 0");
        assert!(bytes >= 4096, "至少一个 SQLite 页：{bytes}");
        assert!(
            bytes < 64 * 1024 * 1024,
            "刚初始化的库不应有几十 MB：{bytes}"
        );
    }

    /// WAL 里已提交但未 checkpoint 的数据必须算进 `db_bytes`。
    ///
    /// 主库文件可能停在 4 KB，真实数据在 `-wal` 里；`page_count * page_size`
    /// 要跟着数据走，并与 `VACUUM INTO` 快照（= 真正备份出去的内容）同量级。
    #[tokio::test]
    async fn database_bytes_includes_pages_committed_in_wal() {
        let dir = TestDir::new("wal-bytes");
        let db_path = dir.db_path();
        let db = open_db(&db_path).await;
        db.migrate().await.unwrap();

        // 每行 32 KB，合计约 1 MB：低于 SQLite 默认 1000 页（4 MB）的
        // 自动 checkpoint 阈值，所以这些页停留在 WAL 里，主库文件不长大。
        sqlx::query("CREATE TABLE wal_probe (payload BLOB)")
            .execute(&db.pool)
            .await
            .unwrap();
        let payload = vec![7u8; 32 * 1024];
        for _ in 0..32 {
            sqlx::query("INSERT INTO wal_probe (payload) VALUES (?)")
                .bind(&payload)
                .execute(&db.pool)
                .await
                .unwrap();
        }

        let main_bytes = fs::metadata(&db_path).unwrap().len();
        let wal_bytes = fs::metadata(dir.file("pierwave.db-wal"))
            .map(|meta| meta.len())
            .unwrap_or(0);
        let logical = repo::backup::database_bytes(&db.pool).await.unwrap();

        let snapshot = dir.file("wal-snapshot.db");
        create_snapshot(&db.pool, &snapshot).await.unwrap();
        let snapshot_bytes = fs::metadata(&snapshot).unwrap().len();
        db.pool.close().await;

        assert!(wal_bytes > 0, "写入应停留在 WAL 里");
        assert!(
            logical > main_bytes,
            "db_bytes 必须大于主库文件：db_bytes={logical}, main={main_bytes}"
        );
        // 数据量下限：至少和备份出去的单文件快照一样大。
        assert!(
            logical >= snapshot_bytes,
            "db_bytes 不应小于快照：db_bytes={logical}, snapshot={snapshot_bytes}"
        );
        // 量级一致：不能把 WAL 的历史版本全算进来（那会是 2 倍以上）。
        assert!(
            logical <= snapshot_bytes * 2,
            "db_bytes 与快照量级相差过大：db_bytes={logical}, snapshot={snapshot_bytes}"
        );
    }
}
