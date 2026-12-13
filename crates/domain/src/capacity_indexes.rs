//! 迁移 0088 的容量索引：大库首次升级时推迟到监听之后构建。
//!
//! 背景：0088 在 992 万行的库上建 3 条索引要 7.15s，而且是在
//! [`crate::Db::migrate`] 的 `MIGRATOR.run` 里、监听端口之前完成。
//! SQLite 没有 PostgreSQL 的 `CREATE INDEX CONCURRENTLY`：`CREATE INDEX`
//! 是一条 DDL，整个构建期间占住唯一的写锁。单纯把这条迁移挪到后台并不
//! 会消除写锁，只会把「启动被阻塞」换成「监听后写请求排队」；但后者至少
//! 让进程先起来、健康检查与读取先可用。
//!
//! 追加迁移（0090 DROP / 0091 后台 CREATE）解决不了真正的目标升级路径：
//! 从 0087 以前的库升级时，0088 仍然会在 0090 之前同步执行，7.15s 照样
//! 挡在监听前面；而对已经应用过 0088 的库（v0.19.13 起），索引本来就在，
//! 先 DROP 再重建只会让每次升级都多付一次 7.15s。因此这里**不改历史迁移、
//! 也不新增 DROP 迁移**，只在启动路径上对「0088 尚未应用且库足够大」的
//! 情况跳过它：
//!
//! 1. 同步迁移集合排除 0088，先跑完其它待应用迁移（0089 等）；
//! 2. 监听端口之后，后台逐条执行 0088 的 `CREATE INDEX IF NOT EXISTS`；
//! 3. 三条索引都建好后，把 0088 记为已应用（checksum 仍用迁移文件的真实
//!    值，下一次 `MIGRATOR.run` 校验通过）；
//! 4. 保留期清理等索引就绪后再跑（见 master 的启动任务），避免在缺少
//!    `traffic_reports(received_at)` 的库上从表头扫每个删除块。
//!
//! 逐条执行 + `IF NOT EXISTS` 让构建是「增量」的：每条索引一个自动提交
//! 事务，条与条之间释放写锁；进程中途退出后下一次启动会跳过已建好的索引，
//! 从没建完的那条继续。已经应用过 0088 的库不会走到这里（`ensure` 只做
//! 一次 `sqlite_master` 检查）。

use std::borrow::Cow;
use std::time::{Duration, Instant};

use anyhow::Context;
use sqlx::migrate::{Migration, Migrator};
use sqlx::SqlitePool;

/// 被推迟的迁移版本（0088 容量索引）。
pub const DEFERRED_VERSION: i64 = 88;

/// 只有大于该体积的库才值得推迟：小库建这三条索引不到 100ms，没必要让
/// 启动路径多一次后台写锁和一次 `_sqlx_migrations` 记账。
///
/// 64 MiB 是保守下限：审计库（992 万行）远大于它；空库 / 测试内存库不会
/// 触发推迟。
pub const DEFER_MIN_DB_BYTES: u64 = 64 * 1024 * 1024;

/// 两条索引之间的让步。单条索引在 992 万行上约 2–3s，条与条之间让出
/// 50ms 不能把构建变快，只是给心跳 / 审计 / 流量写入一个插入窗口，避免
/// 连续三条 DDL 首尾相接把写队列一直压到 `busy_timeout`。
pub const INDEX_BUILD_YIELD: Duration = Duration::from_millis(50);

/// 0088 建的三条索引名；`sqlite_master` 存在性检查与测试都用它。
pub const INDEX_NAMES: [&str; 3] = [
    "idx_traffic_node_daily_user_day",
    "idx_enforcement_events_user_created",
    "idx_traffic_reports_received_at",
];

/// 一次后台补齐的结果：`built` = 本轮真的执行了建索引语句；`recorded` =
/// 本轮把 0088 补记为已应用。正常启动两者都是 false。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct EnsureReport {
    pub built: bool,
    pub recorded: bool,
}

/// 是否应该把 0088 推迟到监听之后。
///
/// 条件缺一不可：
/// * `_sqlx_migrations` 已存在（不是全新库；全新库迁移很快，直接跑）；
/// * 0088 尚未成功应用；
/// * 库体积达到 `min_db_bytes`。
pub async fn should_defer(pool: &SqlitePool, min_db_bytes: u64) -> anyhow::Result<bool> {
    Ok(migration_pending(pool).await? && database_bytes(pool).await? >= min_db_bytes)
}

/// 0088 是否仍未应用。全新库（还没有 `_sqlx_migrations`）返回 false：
/// 调用方应走完整的同步迁移。
pub async fn migration_pending(pool: &SqlitePool) -> anyhow::Result<bool> {
    if !migration_table_exists(pool).await? {
        return Ok(false);
    }
    let applied: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM _sqlx_migrations
          WHERE version = ? AND success = 1",
    )
    .bind(DEFERRED_VERSION)
    .fetch_one(pool)
    .await?;
    Ok(applied == 0)
}

/// 当前库的页数 × 页大小。用 PRAGMA 而不是文件元数据：内存库也能判断，
/// 且 WAL 里已提交但未 checkpoint 的页同样算进去。
pub async fn database_bytes(pool: &SqlitePool) -> anyhow::Result<u64> {
    let pages: i64 = sqlx::query_scalar("PRAGMA page_count")
        .fetch_one(pool)
        .await?;
    let page_size: i64 = sqlx::query_scalar("PRAGMA page_size")
        .fetch_one(pool)
        .await?;
    let pages = u64::try_from(pages.max(0)).unwrap_or_default();
    let page_size = u64::try_from(page_size.max(0)).unwrap_or_default();
    Ok(pages.saturating_mul(page_size))
}

/// 0088 的三条索引是否都在。
pub async fn indexes_present(pool: &SqlitePool) -> anyhow::Result<bool> {
    let found: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT name) FROM sqlite_master
          WHERE type = 'index' AND name IN (?, ?, ?)",
    )
    .bind(INDEX_NAMES[0])
    .bind(INDEX_NAMES[1])
    .bind(INDEX_NAMES[2])
    .fetch_one(pool)
    .await?;
    Ok(found == i64::try_from(INDEX_NAMES.len()).unwrap_or(0))
}

/// 把 0088 推迟后同步执行的迁移集合：除 0088 外的全部迁移，保持原顺序。
///
/// 直接用 sqlx 的公开字段构造 `Migrator`：`migrate!()` 宏本身也是这么构造
/// 的。这些字段标注为 semver-exempt，升级 sqlx 时编译会提醒我们复核；当前
/// 锁定的 0.8.6 里没有公开的「过滤迁移」构造器。
///
/// 只在新 0088 尚未应用的库上调用。若 0088 已被应用，过滤掉它会让
/// `validate_applied_migrations` 报 `VersionMissing(88)`。
pub(crate) fn migrator_without_deferred() -> Migrator {
    let migrations: Vec<Migration> = crate::MIGRATOR
        .iter()
        .filter(|migration| migration.version != DEFERRED_VERSION)
        .cloned()
        .collect();
    Migrator {
        migrations: Cow::Owned(migrations),
        ignore_missing: false,
        locking: true,
        no_tx: false,
    }
}

/// 把 0088 记为已应用：SQL 换成空串，checksum 保留迁移文件的真实值。
///
/// 只应在 `ensure` 已经确认三条索引都存在之后调用。`Migrator::run` 会把
/// 空 SQL 和记账放进同一个事务；下一次完整 `MIGRATOR.run` 用真实 checksum
/// 校验，不会报 `VersionMismatch`。
fn record_as_applied() -> Migrator {
    let migrations: Vec<Migration> = crate::MIGRATOR
        .iter()
        .cloned()
        .map(|mut migration| {
            if migration.version == DEFERRED_VERSION {
                migration.sql = Cow::Borrowed("");
            }
            migration
        })
        .collect();
    Migrator {
        migrations: Cow::Owned(migrations),
        // 不在完整迁移集合里，不存在 ignore_missing 的需求；保持严格校验。
        ignore_missing: false,
        locking: true,
        no_tx: false,
    }
}

/// 监听后调用：补齐 0088 的三条索引（如果缺），并把 0088 记为已应用。
///
/// 幂等：索引都在且 0088 已应用时只做一次 `sqlite_master` / `_sqlx_migrations`
/// 查询；上次建到一半的索引会被 `IF NOT EXISTS` 跳过。
pub async fn ensure(pool: &SqlitePool) -> anyhow::Result<EnsureReport> {
    let mut report = EnsureReport::default();
    if !indexes_present(pool).await? {
        let statements = index_statements()?;
        let total = statements.len();
        for (position, statement) in statements.iter().enumerate() {
            let started = Instant::now();
            sqlx::raw_sql(statement)
                .execute(pool)
                .await
                .with_context(|| format!("后台构建容量索引 {}/{} 失败", position + 1, total))?;
            tracing::info!(
                index = position + 1,
                total,
                elapsed_ms = started.elapsed().as_millis(),
                "容量索引构建完成 / capacity index built"
            );
            if position + 1 < total {
                tokio::time::sleep(INDEX_BUILD_YIELD).await;
            }
        }
        report.built = true;
    }
    if migration_pending(pool).await? {
        record_as_applied()
            .run(pool)
            .await
            .context("把迁移 0088 记为已应用失败")?;
        report.recorded = true;
    }
    Ok(report)
}

/// 从 0088 的迁移 SQL 里取出逐条 `CREATE INDEX` 语句，并改成 `IF NOT EXISTS`。
///
/// 不复制一份索引定义：迁移文件仍是唯一事实来源。只接受纯注释 + `CREATE
/// INDEX` 的语句；如果 0088 以后被追加了别的 SQL，这里会报错而不是在后台
/// 悄悄执行未知 DDL。
fn index_statements() -> anyhow::Result<Vec<String>> {
    let migration = deferred_migration()?;
    // 先去掉整行 `--` 注释再按分号切：0088 的注释里出现过 `);`，直接在
    // 原文上按 `;` 切会把一句英文注释当成 SQL。
    let sql_without_comments = migration
        .sql
        .lines()
        .filter(|line| !line.trim_start().starts_with("--"))
        .collect::<Vec<_>>()
        .join("\n");
    let rewritten = sql_without_comments.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ");
    anyhow::ensure!(
        rewritten != sql_without_comments,
        "迁移 0088 里没有 `CREATE INDEX`，无法生成后台构建语句"
    );
    let mut statements = Vec::new();
    for chunk in rewritten
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        anyhow::ensure!(
            chunk.contains("CREATE INDEX IF NOT EXISTS"),
            "迁移 0088 含非索引语句，拒绝在后台执行：{chunk}"
        );
        statements.push(chunk.to_string());
    }
    anyhow::ensure!(!statements.is_empty(), "迁移 0088 没有索引语句");
    Ok(statements)
}

fn deferred_migration() -> anyhow::Result<&'static Migration> {
    crate::MIGRATOR
        .iter()
        .find(|migration| migration.version == DEFERRED_VERSION)
        .ok_or_else(|| anyhow::anyhow!("缺少迁移 {DEFERRED_VERSION}"))
}

async fn migration_table_exists(pool: &SqlitePool) -> anyhow::Result<bool> {
    let found: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master
          WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(pool)
    .await?;
    Ok(found > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 后台构建语句必须和 0088 的真实索引一一对应：三条、名字对得上、
    /// 都带 `IF NOT EXISTS`（进程中断后可以续跑）。
    #[test]
    fn index_statements_cover_the_three_migration_indexes() {
        let statements = index_statements().expect("0088 必须能生成后台索引语句");
        assert_eq!(statements.len(), 3, "0088 只有三条索引：{statements:?}");
        for name in INDEX_NAMES {
            assert!(
                statements.iter().any(|statement| statement.contains(name)),
                "后台语句缺少索引 {name}：{statements:?}"
            );
        }
        for statement in &statements {
            assert!(
                statement.contains("CREATE INDEX IF NOT EXISTS"),
                "后台索引必须幂等：{statement}"
            );
        }
    }

    /// `should_defer` 只在「0088 未应用 + 库足够大」时为 true。
    #[tokio::test]
    async fn deferral_requires_a_pending_migration_and_a_large_database() {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        // 全新库：还没有迁移表，不能推迟。
        assert!(!should_defer(&db.pool, 0).await.unwrap());

        db.migrate().await.unwrap();
        // 0088 已应用：即使体积阈值是 0 也不再推迟。
        assert!(!should_defer(&db.pool, 0).await.unwrap());
        assert!(!migration_pending(&db.pool).await.unwrap());
        assert!(indexes_present(&db.pool).await.unwrap());

        // 模拟「0088 尚未应用」：删掉记账行与索引。
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
            .bind(DEFERRED_VERSION)
            .execute(&db.pool)
            .await
            .unwrap();
        for name in INDEX_NAMES {
            sqlx::query(&format!("DROP INDEX {name}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        assert!(migration_pending(&db.pool).await.unwrap());
        assert!(!indexes_present(&db.pool).await.unwrap());
        assert!(should_defer(&db.pool, 0).await.unwrap());
        assert!(!should_defer(&db.pool, u64::MAX).await.unwrap());
    }

    /// `ensure` 补齐索引、补记账，重复调用与完整迁移都不会报版本漂移。
    #[tokio::test]
    async fn ensure_builds_indexes_records_and_is_idempotent() {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
            .bind(DEFERRED_VERSION)
            .execute(&db.pool)
            .await
            .unwrap();
        for name in INDEX_NAMES {
            sqlx::query(&format!("DROP INDEX {name}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }

        let first = ensure(&db.pool).await.unwrap();
        assert_eq!(
            first,
            EnsureReport {
                built: true,
                recorded: true
            }
        );
        assert!(indexes_present(&db.pool).await.unwrap());
        assert!(!migration_pending(&db.pool).await.unwrap());

        let second = ensure(&db.pool).await.unwrap();
        assert_eq!(second, EnsureReport::default(), "第二轮不应再建 / 再记账");

        // 完整迁移仍能通过 checksum 校验（记的是 0088 的真实 checksum）。
        db.migrate().await.unwrap();
        assert!(indexes_present(&db.pool).await.unwrap());
    }

    /// 启动入口：只有「0088 待应用 + 库达到阈值」才推迟；其它迁移照常先跑完，
    /// 补齐索引后再走完整迁移不会触发 checksum 漂移。
    #[tokio::test]
    async fn migrate_deferring_large_indexes_only_skips_a_pending_0088() {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        // 模拟从 v0.19.12 升级：0088 还没应用，索引也还没建。
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
            .bind(DEFERRED_VERSION)
            .execute(&db.pool)
            .await
            .unwrap();
        for name in INDEX_NAMES {
            sqlx::query(&format!("DROP INDEX {name}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }

        let deferred = db.migrate_deferring_large_indexes(0).await.unwrap();
        assert!(deferred);
        assert!(migration_pending(&db.pool).await.unwrap());
        assert!(!indexes_present(&db.pool).await.unwrap());
        // 0088 之后的迁移已经同步应用；schema 在监听前是完整的，缺的只有索引。
        let latest: i64 = sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(latest, crate::latest_migration_version());

        ensure(&db.pool).await.unwrap();
        assert!(!migration_pending(&db.pool).await.unwrap());
        assert!(indexes_present(&db.pool).await.unwrap());
        let again = db.migrate_deferring_large_indexes(0).await.unwrap();
        assert!(!again, "0088 已应用后不能再推迟");

        // 小库（阈值高于库体积）直接同步跑完整迁移，索引不需要后台补。
        let small = crate::Db::connect("sqlite::memory:").await.unwrap();
        let deferred = small
            .migrate_deferring_large_indexes(u64::MAX)
            .await
            .unwrap();
        assert!(!deferred);
        assert!(indexes_present(&small.pool).await.unwrap());
        assert!(!migration_pending(&small.pool).await.unwrap());
    }

    /// 三条索引都已建好、但进程在记账前退出：`ensure` 只补记账，不重建。
    #[tokio::test]
    async fn ensure_records_a_fully_built_but_unrecorded_migration() {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
            .bind(DEFERRED_VERSION)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(indexes_present(&db.pool).await.unwrap());
        assert!(migration_pending(&db.pool).await.unwrap());

        let report = ensure(&db.pool).await.unwrap();
        assert_eq!(
            report,
            EnsureReport {
                built: false,
                recorded: true
            }
        );
        assert!(!migration_pending(&db.pool).await.unwrap());
    }

    /// 上次只建了一部分：`IF NOT EXISTS` 跳过已有的，剩下的继续建。
    #[tokio::test]
    async fn ensure_resumes_after_a_partial_index_build() {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?")
            .bind(DEFERRED_VERSION)
            .execute(&db.pool)
            .await
            .unwrap();
        for name in INDEX_NAMES {
            sqlx::query(&format!("DROP INDEX {name}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        // 先手工建第一条（模拟进程在第二条之前退出）。
        let first = index_statements().unwrap().remove(0);
        sqlx::raw_sql(&first).execute(&db.pool).await.unwrap();

        let report = ensure(&db.pool).await.unwrap();
        assert!(report.built && report.recorded);
        assert!(indexes_present(&db.pool).await.unwrap());
        assert!(!migration_pending(&db.pool).await.unwrap());
    }
}
