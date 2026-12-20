//! 仓储：所有 SQL 都在这一层，函数签名只吃 `&SqlitePool`。

use sqlx::SqlitePool;
use uuid::Uuid;

use crate::models::*;

pub fn now() -> i64 {
    crate::time::now()
}

/// 「有效套餐实例」的唯一 SQL 条件（要求 `user_packages` 别名为 `up`）。
///
/// 有效 = 原始状态 `active` 且**未过期**。`expires_at` 是 Unix 秒（写入时按
/// UTC+8 自然日换算，比较本身是绝对时刻），边界严格为 `expires_at > now`：
/// `expires_at == now` 已经过期。`status` 列在到期后不会自动改写，所以扣费、
/// 月度重置、额度 / 授权等所有把实例当作「可用」的查询都必须显式带上时间条件，
/// 不能只过滤 `status = 'active'`。
///
/// 含一个 `?` 占位符，调用方按 SQL 出现顺序绑定当前时刻。
pub(crate) const ACTIVE_USER_PACKAGE_SQL: &str =
    "up.status = 'active' AND (up.expires_at IS NULL OR up.expires_at > ?)";

/// 显式 `BEGIN IMMEDIATE` 写事务。
///
/// 用于「先查后写」必须原子化的场景：端口分配 + 插入、配额复核 + 插入。
/// 调用方（master）可以在事务内继续用 `&SqlitePool` 做只读查询（WAL 下读
/// 不被阻塞，其它写会被本事务的写锁挡在 COMMIT 之后），最后用 [`Self::conn`]
/// 把插入交给仓储函数；SQL 仍然全部留在这一层。
pub struct WriteTx {
    tx: sqlx::Transaction<'static, sqlx::Sqlite>,
}

impl WriteTx {
    pub async fn begin(pool: &SqlitePool) -> anyhow::Result<Self> {
        Ok(Self {
            tx: pool.begin_with("BEGIN IMMEDIATE").await?,
        })
    }

    /// 事务连接：只给本模块的 `*_in` 函数使用。
    pub fn conn(&mut self) -> &mut sqlx::SqliteConnection {
        &mut self.tx
    }

    pub async fn commit(self) -> anyhow::Result<()> {
        self.tx.commit().await?;
        Ok(())
    }
}

/// 数据库维护：WAL checkpoint。
pub mod maintenance {
    use super::*;

    /// 一次 `PRAGMA wal_checkpoint(PASSIVE)` 的返回值。
    ///
    /// `busy` 非零表示有连接占着旧 WAL 页，checkpoint 没有完整完成；这不是
    /// 错误，下一轮再试。`log` / `checkpointed` 是 WAL 帧数与已回写帧数；内存
    /// 库或非 WAL 模式下 SQLite 返回 `-1`，原样保留便于测试与日志。
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct WalCheckpoint {
        pub busy: i64,
        pub log: i64,
        pub checkpointed: i64,
    }

    /// 被动 checkpoint：把当前可回写的 WAL 页写回主库，不阻塞其它连接，也
    /// 不截断 WAL 文件。
    ///
    /// 调度器每 5 分钟调用一次，避免 `synchronous=NORMAL` 下已提交页因低写入
    /// 或读者占用而长期留在 WAL。它不改变断电时的持久性窗口：最近一次
    /// checkpoint 之后提交的事务在断电时仍可能丢失，详见 `docs/RETENTION.md`。
    pub async fn wal_checkpoint_passive(pool: &SqlitePool) -> anyhow::Result<WalCheckpoint> {
        let (busy, log, checkpointed): (i64, i64, i64) =
            sqlx::query_as("PRAGMA wal_checkpoint(PASSIVE)")
                .fetch_one(pool)
                .await?;
        Ok(WalCheckpoint {
            busy,
            log,
            checkpointed,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        struct TempDir(std::path::PathBuf);

        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        /// 文件库写完但未触发自动 checkpoint 时，被动 checkpoint 要把 WAL
        /// 里已提交的页写回主库；内存库调用也不能报错。
        #[tokio::test]
        async fn passive_checkpoint_flushes_committed_wal_pages() {
            let dir = std::env::temp_dir()
                .join(format!("pierwave-wal-checkpoint-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let dir = TempDir(dir);
            let path = dir.0.join("pierwave.db");
            let url = format!("sqlite://{}?mode=rwc", path.display());
            let db = crate::Db::connect(&url).await.unwrap();
            db.migrate().await.unwrap();
            // 先清掉迁移写下的 WAL，确保后面的断言只看到本轮写入。
            wal_checkpoint_passive(&db.pool).await.unwrap();

            super::super::settings::set(&db.pool, "wal_probe", &"x".repeat(4_096))
                .await
                .unwrap();
            let report = wal_checkpoint_passive(&db.pool).await.unwrap();
            assert_eq!(report.busy, 0, "没有并发读者时应能完成：{report:?}");
            assert!(report.log > 0, "写入后 WAL 里应有待回写的帧：{report:?}");
            assert!(
                report.checkpointed > 0,
                "被动 checkpoint 必须真的回写已提交页：{report:?}"
            );

            let memory = crate::Db::connect("sqlite::memory:").await.unwrap();
            memory.migrate().await.unwrap();
            let memory_report = wal_checkpoint_passive(&memory.pool).await.unwrap();
            assert_eq!(memory_report.busy, 0, "内存库也要能安全调用");
        }
    }
}

/// 键值配置：订阅凭据派生的 master secret 等。
pub mod settings {
    use super::*;

    pub async fn get(pool: &SqlitePool, key: &str) -> anyhow::Result<Option<String>> {
        Ok(
            sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
                .bind(key)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 全量读取（按 key 升序）；恢复校验与迁移巡检需要扫描所有 `enc:v1:` 值。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<(String, String)>> {
        let rows = sqlx::query_as::<_, (String, String)>(
            "SELECT key, value FROM settings ORDER BY key ASC",
        )
        .fetch_all(pool)
        .await?;
        Ok(rows)
    }

    /// 覆盖写入（设置页用）。
    pub async fn set(pool: &SqlitePool, key: &str, value: &str) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        set_in(&mut conn, key, value).await
    }

    /// [`set`] 的事务内版本：调用方可以在同一个写事务里连续写多个设置项，
    /// 任一项失败时整体回滚，不会留下半份设置。
    pub async fn set_in(
        conn: &mut sqlx::SqliteConnection,
        key: &str,
        value: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .bind(key)
        .bind(value)
        .execute(&mut *conn)
        .await?;
        Ok(())
    }

    /// 删除一个设置项；恢复的 `force` 路径用它丢弃无法解密的旧秘密。
    pub async fn delete(pool: &SqlitePool, key: &str) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM settings WHERE key = ?")
            .bind(key)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 不存在则写入，返回最终生效值。
    ///
    /// 首启时两个请求可能同时生成 secret，用 `ON CONFLICT DO NOTHING` 让先写入者胜出，
    /// 再统一读回，保证所有进程/连接看到的都是同一份。
    pub async fn get_or_init(pool: &SqlitePool, key: &str, value: &str) -> anyhow::Result<String> {
        sqlx::query(
            "INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO NOTHING",
        )
        .bind(key)
        .bind(value)
        .execute(pool)
        .await?;
        get(pool, key)
            .await?
            .ok_or_else(|| anyhow::anyhow!("settings 写入后读取失败：{key}"))
    }
}

/// 容量保留期清理：过期的上报回执、审计日志与日账本。
///
/// 保留期按「容量批次」定：`traffic_reports` 只是幂等回执，已经没有历史
/// 查询路径，保留 24 小时即可覆盖正常重连 / 重放；长期离线后重放同一个
/// 已提交 `seq` 的边界见 `docs/METERING.md`；`audit_log` 保留 180 天供安全
/// 审计；`traffic_daily` /
/// `traffic_node_daily` 是计费与历史报表的事实来源，保留 730 天（两年）。
/// `traffic_daily_rollup` 是它们的派生读模型，同一截止日一起清理，否则原始
/// 行删掉后汇总会永远留着一条越积越多的零行。
///
/// 清理按 [`CHUNK_ROWS`] 行一块执行，**每块一条独立的自动提交语句**，不包在
/// 一个大事务里：SQLite 只有一个写者，整天量级的 DELETE 如果一直占着写锁，
/// 心跳、流量上报、采样都会排队到 `busy_timeout`。块与块之间不仅释放写锁，
/// 还主动 [`tokio::time::sleep`] [`CHUNK_YIELD`]：审计实测首轮 648 块跑了
/// 43s，单行写等 1.3–2.4s——写锁刚释放就被下一块 DELETE 抢回去，排队者没有
/// 插入窗口。每轮还有块数 / 时间预算（[`ROUND_CHUNK_BUDGET`] 块或
/// [`ROUND_TIME_BUDGET`]，先到先停），未清完由调度器隔几秒再开一轮，不会
/// 一次跑满 43s。
///
/// 顺序：先删原始日账本（触发器会把对应汇总减成 0），再删派生汇总。反过来
/// 先删汇总的话，原始行删除触发器会重新插入一条负值行，清理就永远追不上。
pub mod retention {
    use std::time::{Duration, Instant};

    use super::*;

    /// `traffic_reports` 保留小时数：只用于上报幂等去重。
    ///
    /// Agent 的 pending 报告只存在内存里，正常断线 / 确认丢失会在重连后
    /// 尽快重发；24 小时覆盖正常重试窗口，避免 30 天的高频写表长期占空间。
    /// 主控已提交但确认丢失、且超过 24 小时后才重放同一个 `seq` 时，回执
    /// 已被清理，可能重复入账一次——这是有意的容量 / 长期离线边界权衡。
    pub const TRAFFIC_REPORTS_RETENTION_HOURS: i64 = 24;
    /// `audit_log` 保留天数。
    pub const AUDIT_LOG_RETENTION_DAYS: i64 = 180;
    /// `traffic_daily` / `traffic_node_daily` 保留天数（两年）。
    pub const TRAFFIC_DAILY_RETENTION_DAYS: i64 = 730;

    /// 单块删除行数。5000 行在 4 KiB/页的库上通常只占几百页，写锁窗口在
    /// 毫秒级；再小会让清理轮次变多，再大则容易在慢盘上顶到 `busy_timeout`。
    pub const CHUNK_ROWS: i64 = 5_000;

    /// 块间让步默认值。审计给出的安全区间是 20–50ms：单块 5000 行约几十
    /// 毫秒，30ms 足够让排队的心跳 / 审计 / 流量写入拿到写锁，又不至于把
    /// 648 块的清理拖成分钟级。
    pub const CHUNK_YIELD: Duration = Duration::from_millis(30);

    /// 一轮最多提交的块数（所有表合计）。
    pub const ROUND_CHUNK_BUDGET: u64 = 100;

    /// 一轮最多持续的时间（含块间让步）。5s 让 HTTP 写请求最多排一两轮；
    /// 未清完的批次由 master 调度器间隔几秒续跑。
    pub const ROUND_TIME_BUDGET: Duration = Duration::from_secs(5);

    /// 一轮清理的配额。时间与块数先到先停；`max_elapsed = None` 表示不设
    /// 时间上限（测试用），`max_chunks = u64::MAX` 表示不限块数。
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Budget {
        pub chunk_rows: i64,
        pub chunk_delay: Duration,
        pub max_chunks: u64,
        pub max_elapsed: Option<Duration>,
    }

    impl Budget {
        pub const DEFAULT: Self = Self {
            chunk_rows: CHUNK_ROWS,
            chunk_delay: CHUNK_YIELD,
            max_chunks: ROUND_CHUNK_BUDGET,
            max_elapsed: Some(ROUND_TIME_BUDGET),
        };

        /// 测试 / 手工维护用：不限时间与块数，块间不等待。
        pub const fn unbounded(chunk_rows: i64) -> Self {
            Self {
                chunk_rows,
                chunk_delay: Duration::ZERO,
                max_chunks: u64::MAX,
                max_elapsed: None,
            }
        }
    }

    /// 本轮使用的三个截止点。时间戳列用「早于 `<`」，日账本用「日期早于」。
    ///
    /// 边界语义：**恰好等于截止点**的行保留。例如 24 小时回执保留期在 `now`
    /// 这一刻删 `received_at < now - 24h`，不会把刚满 24 小时的那条提前删掉。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct Cutoffs {
        pub traffic_reports_before: i64,
        pub audit_log_before: i64,
        /// `YYYY-MM-DD`；`day < daily_before` 的行被删除。
        pub daily_before: String,
    }

    pub fn cutoffs(now: i64) -> Cutoffs {
        let current_day = crate::time::business_day(now);
        let first_kept_day = current_day - TRAFFIC_DAILY_RETENTION_DAYS;
        Cutoffs {
            traffic_reports_before: now - TRAFFIC_REPORTS_RETENTION_HOURS * 3_600,
            audit_log_before: now - AUDIT_LOG_RETENTION_DAYS * 86_400,
            daily_before: crate::time::business_date(crate::time::business_day_start(
                first_kept_day,
            )),
        }
    }

    /// 一轮清理的结果；`chunks` 是所有表合计提交的删除块数，便于日志与测试
    /// 判断「确实分块了」，而不是吞成一条大 DELETE。
    #[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
    pub struct RetentionReport {
        pub traffic_reports: u64,
        pub audit_log: u64,
        pub traffic_daily: u64,
        pub traffic_node_daily: u64,
        pub traffic_daily_rollup: u64,
        pub chunks: u64,
        /// 本轮先撞到时间 / 块数预算，后面的阶段还没轮到。下一轮会从头重新
        /// 扫描（已完成阶段只删 0 行，索引探测很便宜），所以不需要持久化游标。
        /// 刚好在最后一块撞上预算时这里也可能为 true，下一轮空跑一次后恢复。
        pub incomplete: bool,
    }

    impl RetentionReport {
        pub fn total(&self) -> u64 {
            self.traffic_reports
                + self.audit_log
                + self.traffic_daily
                + self.traffic_node_daily
                + self.traffic_daily_rollup
        }

        fn add(&mut self, stage: Stage, deleted: u64) {
            match stage {
                Stage::TrafficReports => self.traffic_reports += deleted,
                Stage::AuditLog => self.audit_log += deleted,
                Stage::TrafficDaily => self.traffic_daily += deleted,
                Stage::TrafficNodeDaily => self.traffic_node_daily += deleted,
                Stage::Rollup(_) => self.traffic_daily_rollup += deleted,
            }
        }
    }

    /// 清理阶段。顺序固定：原始日账本在派生汇总之前；`traffic_daily_rollup`
    /// 按 scope 分开删，带 scope 才能走 `(scope, day, key)` 主键的日期区间。
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Stage {
        TrafficReports,
        AuditLog,
        TrafficDaily,
        TrafficNodeDaily,
        Rollup(&'static str),
    }

    const STAGES: [Stage; 8] = [
        Stage::TrafficReports,
        Stage::AuditLog,
        Stage::TrafficDaily,
        Stage::TrafficNodeDaily,
        Stage::Rollup("subject"),
        Stage::Rollup("server"),
        Stage::Rollup("legacy"),
        Stage::Rollup("node"),
    ];

    /// 每日清理入口：使用默认预算（5000 行/块、30ms 让步、5s / 100 块）。
    pub async fn run_round(pool: &SqlitePool, now: i64) -> anyhow::Result<RetentionReport> {
        run_round_with_budget(pool, now, Budget::DEFAULT).await
    }

    /// 带预算与块间让步的清理入口。
    ///
    /// 预算只限制「本轮的删除量」，不改变截止点：每轮都用同一个 `now` 计算
    /// 截止点，重复调用天然幂等。返回的 [`RetentionReport::incomplete`]
    /// 告诉调度器是否要尽快续跑。
    pub async fn run_round_with_budget(
        pool: &SqlitePool,
        now: i64,
        budget: Budget,
    ) -> anyhow::Result<RetentionReport> {
        let budget = Budget {
            chunk_rows: budget.chunk_rows.max(1),
            ..budget
        };
        let cutoffs = cutoffs(now);
        let mut report = RetentionReport::default();
        let started = Instant::now();
        let deadline = budget.max_elapsed.map(|duration| started + duration);
        let mut stage = 0;

        while stage < STAGES.len() {
            if report.chunks >= budget.max_chunks
                || deadline.is_some_and(|deadline| Instant::now() >= deadline)
            {
                report.incomplete = true;
                break;
            }
            let deleted = delete_chunk(pool, &cutoffs, STAGES[stage], budget.chunk_rows).await?;
            if deleted == 0 {
                stage += 1;
                continue;
            }
            report.add(STAGES[stage], deleted);
            report.chunks += 1;
            // 关键：让出写锁。放在删除之后、下一次探测之前，其它写请求就能
            // 在块间拿到锁；最后一块之后多睡一次只多几十毫秒。
            if !budget.chunk_delay.is_zero() {
                tokio::time::sleep(budget.chunk_delay).await;
            }
        }

        Ok(report)
    }

    /// 测试用：较小的块宽 + 不限预算，验证「分块 + 逐块提交」而不是一次大删除。
    #[cfg(test)]
    async fn run_round_with_chunk(
        pool: &SqlitePool,
        now: i64,
        chunk_rows: i64,
    ) -> anyhow::Result<RetentionReport> {
        run_round_with_budget(pool, now, Budget::unbounded(chunk_rows)).await
    }

    async fn delete_chunk(
        pool: &SqlitePool,
        cutoffs: &Cutoffs,
        stage: Stage,
        chunk_rows: i64,
    ) -> anyhow::Result<u64> {
        let deleted = match stage {
            // 1. 上报回执。received_at 上没有索引时，按 rowid 子查询仍会从表头
            //    开始找旧行；旧行通常就在开头，且每块删除后扫描范围越来越小。
            Stage::TrafficReports => sqlx::query(
                "DELETE FROM traffic_reports
                  WHERE rowid IN (
                      SELECT rowid FROM traffic_reports
                       WHERE received_at < ? LIMIT ?
                  )",
            )
            .bind(cutoffs.traffic_reports_before)
            .bind(chunk_rows)
            .execute(pool)
            .await?
            .rows_affected(),
            // 2. 审计日志：`(created_at, id)` 既有索引可以直接定位旧行。
            Stage::AuditLog => sqlx::query(
                "DELETE FROM audit_log
                  WHERE rowid IN (
                      SELECT rowid FROM audit_log
                       WHERE created_at < ? LIMIT ?
                  )",
            )
            .bind(cutoffs.audit_log_before)
            .bind(chunk_rows)
            .execute(pool)
            .await?
            .rows_affected(),
            // 3. 流量日账本。主键以 day 开头，日期区间可以直接走索引。
            Stage::TrafficDaily => sqlx::query(
                "DELETE FROM traffic_daily
                  WHERE rowid IN (
                      SELECT rowid FROM traffic_daily WHERE day < ? LIMIT ?
                  )",
            )
            .bind(&cutoffs.daily_before)
            .bind(chunk_rows)
            .execute(pool)
            .await?
            .rows_affected(),
            Stage::TrafficNodeDaily => sqlx::query(
                "DELETE FROM traffic_node_daily
                  WHERE rowid IN (
                      SELECT rowid FROM traffic_node_daily WHERE day < ? LIMIT ?
                  )",
            )
            .bind(&cutoffs.daily_before)
            .bind(chunk_rows)
            .execute(pool)
            .await?
            .rows_affected(),
            // 4. 派生日汇总。WITHOUT ROWID 表用 (day, key) 行值删；按 scope
            //    分开是因为主键是 `(scope, day, key)`，带 scope 才能走主键日期
            //    区间。必须在原始表之后执行，见模块注释。
            Stage::Rollup(scope) => sqlx::query(
                "DELETE FROM traffic_daily_rollup
                  WHERE scope = ?
                    AND (day, key) IN (
                        SELECT day, key FROM traffic_daily_rollup
                         WHERE scope = ? AND day < ? LIMIT ?
                    )",
            )
            .bind(scope)
            .bind(scope)
            .bind(&cutoffs.daily_before)
            .bind(chunk_rows)
            .execute(pool)
            .await?
            .rows_affected(),
        };
        Ok(deleted)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        fn day_offset(now: i64, offset_days: i64) -> String {
            let day = crate::time::business_day(now) + offset_days;
            crate::time::business_date(crate::time::business_day_start(day))
        }

        async fn insert_audit(pool: &SqlitePool, id: &str, created_at: i64) {
            sqlx::query(
                "INSERT INTO audit_log (id, actor_id, action, target, detail, created_at)
                 VALUES (?, 'u1', 'auth.login', 'u1', '{}', ?)",
            )
            .bind(id)
            .bind(created_at)
            .execute(pool)
            .await
            .unwrap();
        }

        async fn audit_count(pool: &SqlitePool) -> i64 {
            sqlx::query_scalar("SELECT COUNT(*) FROM audit_log")
                .fetch_one(pool)
                .await
                .unwrap()
        }

        /// 四张表各插入「截止点前一秒/一天、正好截止、截止点后」三行，
        /// 一轮清理后只删最老的一行；分块调用也必须逐块提交。
        #[tokio::test]
        async fn retention_keeps_the_boundary_and_deletes_only_expired_rows() {
            let pool = setup().await;
            let now = 1_800_000_000_i64;
            let cutoffs = cutoffs(now);
            let old_day = day_offset(now, -(TRAFFIC_DAILY_RETENTION_DAYS + 1));
            let keep_day = day_offset(now, -(TRAFFIC_DAILY_RETENTION_DAYS - 1));

            for (server_id, boot_id, seq, received_at) in [
                ("s1", "b1", 1_i64, cutoffs.traffic_reports_before - 1),
                ("s1", "b1", 2, cutoffs.traffic_reports_before),
                ("s1", "b1", 3, cutoffs.traffic_reports_before + 1),
            ] {
                sqlx::query(
                    "INSERT INTO traffic_reports (server_id, boot_id, seq, received_at)
                     VALUES (?, ?, ?, ?)",
                )
                .bind(server_id)
                .bind(boot_id)
                .bind(seq)
                .bind(received_at)
                .execute(&pool)
                .await
                .unwrap();
            }

            for (id, created_at) in [
                ("a-old", cutoffs.audit_log_before - 1),
                ("a-boundary", cutoffs.audit_log_before),
                ("a-keep", cutoffs.audit_log_before + 1),
            ] {
                insert_audit(&pool, id, created_at).await;
            }

            for (day, subject) in [
                (old_day.as_str(), "old-user"),
                (cutoffs.daily_before.as_str(), "boundary-user"),
                (keep_day.as_str(), "keep-user"),
            ] {
                sqlx::query(
                    "INSERT INTO traffic_daily (day, server_id, subject, uplink, downlink, weighted)
                     VALUES (?, 's1', ?, 1, 2, 3)",
                )
                .bind(day)
                .bind(subject)
                .execute(&pool)
                .await
                .unwrap();
                sqlx::query(
                    "INSERT INTO traffic_node_daily
                        (day, server_id, node_tag, user_id, uplink, downlink, weighted)
                     VALUES (?, 's1', 'node', ?, 1, 2, 3)",
                )
                .bind(day)
                .bind(subject)
                .execute(&pool)
                .await
                .unwrap();
            }

            // 只存在于汇总里的旧行（原始行早被删过）：也必须一起清掉，
            // 否则派生日汇总会永久保留一条零行。
            sqlx::query(
                "INSERT INTO traffic_daily_rollup (scope, day, key, uplink, downlink, weighted)
                 VALUES ('subject', ?, 'orphan', 0, 0, 0)",
            )
            .bind(&old_day)
            .execute(&pool)
            .await
            .unwrap();

            let report = run_round_with_chunk(&pool, now, 2).await.unwrap();
            assert_eq!(report.traffic_reports, 1);
            assert_eq!(report.audit_log, 1);
            // 两张日表各一行旧数据；汇总删除包括触发器产生的旧行与 orphan。
            assert_eq!(report.traffic_daily, 1);
            assert_eq!(report.traffic_node_daily, 1);
            assert!(report.traffic_daily_rollup >= 1);
            assert!(report.chunks >= 3, "必须按 2 行一块分块删除：{report:?}");
            assert!(!report.incomplete, "不限预算时一轮必须跑完：{report:?}");

            let reports: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM traffic_reports")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(reports, 2, "截止点与截止点之后的行必须保留");

            let audits = audit_count(&pool).await;
            assert_eq!(audits, 2);

            for table in ["traffic_daily", "traffic_node_daily"] {
                let old: i64 =
                    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE day = ?"))
                        .bind(&old_day)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(old, 0, "{table} 必须删掉过期日");
                let boundary: i64 =
                    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE day = ?"))
                        .bind(&cutoffs.daily_before)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(boundary, 1, "{table} 必须保留截止日的行");
                let kept: i64 =
                    sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE day = ?"))
                        .bind(&keep_day)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(kept, 1, "{table} 必须保留截止日之后的行");
            }

            let old_rollup: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM traffic_daily_rollup WHERE day < ?")
                    .bind(&cutoffs.daily_before)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(old_rollup, 0, "过期汇总行必须清空");

            // 幂等：同一时刻再跑一轮不会重复计数。
            let second = run_round_with_chunk(&pool, now, 2).await.unwrap();
            assert_eq!(second.total(), 0, "第二轮不应再删任何行：{second:?}");
            assert_eq!(second.chunks, 0);
            assert!(!second.incomplete);
        }

        /// 保留期常量是产品承诺，改动必须同时改文档与迁移说明。
        #[test]
        fn retention_constants_are_the_agreed_capacity_policy() {
            assert_eq!(TRAFFIC_REPORTS_RETENTION_HOURS, 24);
            assert_eq!(AUDIT_LOG_RETENTION_DAYS, 180);
            assert_eq!(TRAFFIC_DAILY_RETENTION_DAYS, 730);
            assert_eq!(CHUNK_ROWS, 5_000);
            assert_eq!(CHUNK_YIELD, Duration::from_millis(30));
            assert_eq!(ROUND_CHUNK_BUDGET, 100);
            assert_eq!(ROUND_TIME_BUDGET, Duration::from_secs(5));
        }

        /// 预算撞线就停：第一轮只删 5 块；下一轮从已完成阶段之后继续，
        /// 最终删完且不重复计数。
        #[tokio::test]
        async fn budget_stops_the_round_and_the_next_round_resumes() {
            let pool = setup().await;
            let now = 1_800_000_000_i64;
            let cutoffs = cutoffs(now);
            for index in 0..23_i64 {
                insert_audit(
                    &pool,
                    &format!("old-{index}"),
                    cutoffs.audit_log_before - 1 - index,
                )
                .await;
            }
            let budget = Budget {
                chunk_rows: 1,
                chunk_delay: Duration::ZERO,
                max_chunks: 5,
                max_elapsed: None,
            };

            let first = run_round_with_budget(&pool, now, budget).await.unwrap();
            assert_eq!(first.audit_log, 5, "第一轮只允许 5 块：{first:?}");
            assert_eq!(first.chunks, 5);
            assert!(first.incomplete, "撞到块数预算必须标记未完成");
            assert_eq!(audit_count(&pool).await, 18);

            let mut deleted = first.audit_log;
            let mut rounds = 1;
            loop {
                let report = run_round_with_budget(&pool, now, budget).await.unwrap();
                deleted += report.audit_log;
                rounds += 1;
                if !report.incomplete {
                    break;
                }
                assert!(rounds < 10, "预算续跑必须能收敛：{report:?}");
            }
            assert_eq!(deleted, 23, "续跑必须删完且不重复计数");
            assert!(rounds > 1, "23 行 / 每轮 5 块至少需要两轮");
            assert_eq!(audit_count(&pool).await, 0);

            // 清完后恢复每日节奏：再跑一轮是空轮。
            let done = run_round_with_budget(&pool, now, budget).await.unwrap();
            assert_eq!(done.total(), 0);
            assert_eq!(done.chunks, 0);
            assert!(!done.incomplete);
        }

        /// 时间预算与块数预算等价：已经过期就直接停，下一轮还能继续。
        #[tokio::test]
        async fn time_budget_stops_the_round_and_the_next_round_resumes() {
            let pool = setup().await;
            let now = 1_800_000_000_i64;
            let cutoffs = cutoffs(now);
            for index in 0..3_i64 {
                insert_audit(
                    &pool,
                    &format!("old-{index}"),
                    cutoffs.audit_log_before - 1 - index,
                )
                .await;
            }
            let report = run_round_with_budget(
                &pool,
                now,
                Budget {
                    chunk_rows: 1,
                    chunk_delay: Duration::ZERO,
                    max_chunks: u64::MAX,
                    max_elapsed: Some(Duration::ZERO),
                },
            )
            .await
            .unwrap();
            assert_eq!(report.total(), 0, "时间预算已耗尽，本轮不能删任何行");
            assert!(report.incomplete);
            assert_eq!(audit_count(&pool).await, 3);

            let resumed = run_round_with_budget(&pool, now, Budget::unbounded(1))
                .await
                .unwrap();
            assert_eq!(resumed.audit_log, 3);
            assert!(!resumed.incomplete);
            assert_eq!(audit_count(&pool).await, 0);
        }

        /// 块间让步必须真的发生：20 块 × 50ms 的轮次至少持续 1s；同时在
        /// 块间插入的写操作要能成功，且新行不会被清理误删。
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn writes_succeed_between_chunks() {
            let pool = setup().await;
            let now = 1_800_000_000_i64;
            let cutoffs = cutoffs(now);
            for index in 0..20_i64 {
                insert_audit(
                    &pool,
                    &format!("old-{index}"),
                    cutoffs.audit_log_before - 1 - index,
                )
                .await;
            }

            let writer_pool = pool.clone();
            let writer_cutoff = cutoffs.audit_log_before;
            let writer = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(25)).await;
                let started = Instant::now();
                sqlx::query(
                    "INSERT INTO audit_log (id, actor_id, action, target, detail, created_at)
                     VALUES ('during-cleanup', 'u1', 'auth.login', 'u1', '{}', ?)",
                )
                .bind(writer_cutoff + 60)
                .execute(&writer_pool)
                .await
                .expect("块间写必须成功");
                started.elapsed()
            });

            // 21 而不是 20：第 20 块删完后还要再探测一次 0 行，预算留一格
            // 才能让本轮自然结束、`incomplete = false`。
            let budget = Budget {
                chunk_rows: 1,
                chunk_delay: Duration::from_millis(50),
                max_chunks: 21,
                max_elapsed: None,
            };
            let cleanup_started = Instant::now();
            let report = run_round_with_budget(&pool, now, budget).await.unwrap();
            let cleanup_elapsed = cleanup_started.elapsed();
            let write_elapsed = writer.await.unwrap();

            assert_eq!(report.audit_log, 20);
            assert!(!report.incomplete);
            assert!(
                cleanup_elapsed >= Duration::from_millis(20 * 50),
                "块间让步必须真实生效，实际 {cleanup_elapsed:?}"
            );
            assert!(
                write_elapsed < Duration::from_millis(800),
                "写请求应在块间插入，实际等了 {write_elapsed:?}"
            );
            // 新写入的行时间在截止点之后，不能被清理删掉。
            let kept: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM audit_log WHERE id = 'during-cleanup'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(kept, 1);
        }

        /// 顺序：预算在第一块就撞线时，原始日账本先删，派生汇总留到下一轮。
        #[tokio::test]
        async fn raw_daily_tables_still_go_before_the_rollup_under_a_budget() {
            let pool = setup().await;
            let now = 1_800_000_000_i64;
            let cutoffs = cutoffs(now);
            let old_day = day_offset(now, -(TRAFFIC_DAILY_RETENTION_DAYS + 1));
            sqlx::query(
                "INSERT INTO traffic_daily (day, server_id, subject, uplink, downlink, weighted)
                 VALUES (?, 's1', 'old-user', 1, 2, 3)",
            )
            .bind(&old_day)
            .execute(&pool)
            .await
            .unwrap();

            let budget = Budget {
                chunk_rows: 1,
                chunk_delay: Duration::ZERO,
                max_chunks: 1,
                max_elapsed: None,
            };
            let first = run_round_with_budget(&pool, now, budget).await.unwrap();
            assert_eq!(first.traffic_daily, 1);
            assert!(first.incomplete);
            let rollup_before: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM traffic_daily_rollup WHERE day < ?")
                    .bind(&cutoffs.daily_before)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            // INSERT 触发器会同时写 subject 与 server 两个 scope。
            assert!(
                rollup_before >= 1,
                "第一轮预算只够删原始日账本，汇总留到下一轮"
            );

            let second = run_round_with_budget(&pool, now, Budget::unbounded(1))
                .await
                .unwrap();
            let rollup_after: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM traffic_daily_rollup WHERE day < ?")
                    .bind(&cutoffs.daily_before)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(rollup_after, 0, "下一轮继续删派生汇总：{second:?}");
        }
    }
}

pub mod tunnel {
    use super::*;
    use sqlx::FromRow;

    /// 单例 CA（`tunnel_ca.id = 1`）。
    #[derive(Debug, Clone, FromRow)]
    pub struct TunnelCa {
        pub cert_pem: String,
        pub key_pem: String,
        pub created_at: i64,
    }

    /// 一台服务器的属证书。
    #[derive(Debug, Clone, FromRow)]
    pub struct TunnelServerCert {
        pub server_id: String,
        pub cert_pem: String,
        pub key_pem: String,
        /// 签发时的服务器地址（IP 或域名）；地址变化时重签。
        pub subject: String,
        pub not_after: i64,
        pub issued_at: i64,
    }

    pub async fn get_ca(pool: &SqlitePool) -> anyhow::Result<Option<TunnelCa>> {
        Ok(sqlx::query_as::<_, TunnelCa>(
            "SELECT cert_pem, key_pem, created_at FROM tunnel_ca WHERE id = 1",
        )
        .fetch_optional(pool)
        .await?)
    }

    /// 写入 CA；已存在时保持不变（先写入者胜出，避免并发签发两套互不认的 CA）。
    pub async fn put_ca_if_absent(
        pool: &SqlitePool,
        cert_pem: &str,
        key_pem: &str,
    ) -> anyhow::Result<TunnelCa> {
        sqlx::query(
            "INSERT INTO tunnel_ca (id, cert_pem, key_pem, created_at)
             VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING",
        )
        .bind(cert_pem)
        .bind(key_pem)
        .bind(now())
        .execute(pool)
        .await?;
        get_ca(pool)
            .await?
            .ok_or_else(|| anyhow::anyhow!("tunnel_ca 写入后读取失败"))
    }

    pub async fn get_server_cert(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Option<TunnelServerCert>> {
        Ok(sqlx::query_as::<_, TunnelServerCert>(
            "SELECT server_id, cert_pem, key_pem, subject, not_after, issued_at
             FROM tunnel_server_certs WHERE server_id = ?",
        )
        .bind(server_id)
        .fetch_optional(pool)
        .await?)
    }

    pub async fn put_server_cert(
        pool: &SqlitePool,
        server_id: &str,
        cert_pem: &str,
        key_pem: &str,
        subject: &str,
        not_after: i64,
    ) -> anyhow::Result<TunnelServerCert> {
        sqlx::query(
            "INSERT INTO tunnel_server_certs
                (server_id, cert_pem, key_pem, subject, not_after, issued_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(server_id) DO UPDATE SET
                cert_pem = excluded.cert_pem,
                key_pem = excluded.key_pem,
                subject = excluded.subject,
                not_after = excluded.not_after,
                issued_at = excluded.issued_at",
        )
        .bind(server_id)
        .bind(cert_pem)
        .bind(key_pem)
        .bind(subject)
        .bind(not_after)
        .bind(now())
        .execute(pool)
        .await?;
        get_server_cert(pool, server_id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("tunnel_server_certs 写入后读取失败"))
    }
}

pub mod users {
    use super::*;

    pub struct NewUser {
        pub username: String,
        pub password: String,
        pub role: String,
        pub quota_bytes: Option<i64>,
        /// 用户级规则模板绑定；`None` = 跟随套餐 / 全局默认。
        pub rule_template_id: Option<String>,
        /// 用户级订阅模板绑定；`None` = 跟随套餐 / 硬编码分组。
        pub subscription_template_id: Option<String>,
    }

    #[derive(Debug, Default)]
    pub struct UpdateUser {
        pub role: Option<String>,
        pub status: Option<String>,
        /// 缺失 = 不改；`Patch::Null` = 不限；`Patch::Value` = 具体额度。
        pub quota_bytes: Patch<i64>,
        /// 缺失 = 不改；`Patch::Null` = 解绑（跟随套餐 / 默认）；`Patch::Value` = 绑定。
        pub rule_template_id: Patch<String>,
        /// 缺失 = 不改；`Patch::Null` = 解绑（跟随套餐 / 无模板）；`Patch::Value` = 绑定。
        pub subscription_template_id: Patch<String>,
    }

    pub async fn create(pool: &SqlitePool, input: NewUser) -> anyhow::Result<User> {
        let id = Uuid::new_v4().to_string();
        let hash = crate::password::hash(&input.password)?;
        let short_code = new_short_code();
        let ts = now();
        sqlx::query(
            "INSERT INTO users
                (id, username, password_hash, role, status, short_code, short_code_updated_at,
                 quota_bytes, rule_template_id, subscription_template_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&input.username)
        .bind(&hash)
        .bind(&input.role)
        .bind(&short_code)
        .bind(ts)
        .bind(input.quota_bytes)
        .bind(input.rule_template_id)
        .bind(input.subscription_template_id)
        .bind(ts)
        .bind(ts)
        .execute(pool)
        .await?;
        find_by_id(pool, &id).await
    }

    /// 订阅短码：10 位十六进制（与建号时一致）。
    ///
    /// 短码不是密钥，但泄漏等于送人流量；长度只要求「难以枚举」，不需要可读性。
    fn new_short_code() -> String {
        Uuid::new_v4().simple().to_string()[..10].to_string()
    }

    /// 用户自助重置订阅：只改 `id` 指定的这一行，返回新短码与时间戳。
    ///
    /// 唯一索引冲突理论上只有 16^10 分之一，但并发/倒霉时不能 500：
    /// 换一个短码重试，最多 5 次。**不接受任何调用方传入的用户 id 之外的过滤条件**，
    /// 越权由路由层取会话用户保证。
    pub async fn reset_short_code(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<(String, i64)>> {
        for _ in 0..5 {
            let short_code = new_short_code();
            let ts = now();
            let result = sqlx::query(
                "UPDATE users
                 SET short_code = ?, short_code_updated_at = ?, updated_at = ?
                 WHERE id = ?",
            )
            .bind(&short_code)
            .bind(ts)
            .bind(ts)
            .bind(id)
            .execute(pool)
            .await;

            match result {
                Ok(res) if res.rows_affected() > 0 => return Ok(Some((short_code, ts))),
                Ok(_) => return Ok(None),
                Err(sqlx::Error::Database(error)) if error.is_unique_violation() => continue,
                Err(error) => return Err(error.into()),
            }
        }
        anyhow::bail!("生成订阅短码连续冲突")
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<User> {
        find_by_id_opt(pool, id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound.into())
    }

    /// 一批用户里哪些是管理员（`role = 'admin'`）。
    ///
    /// 期望态对成员规则做 DNS 复查时需要区分「管理员创建 / 归属管理员账号」
    /// 的规则：管理员不受 SSRF 限制。固定一条 `IN (...)`，空输入不查库。
    pub async fn admin_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<std::collections::HashSet<String>> {
        if ids.is_empty() {
            return Ok(std::collections::HashSet::new());
        }
        let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT id FROM users WHERE role = 'admin' AND id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        Ok(builder
            .build_query_scalar::<String>()
            .fetch_all(pool)
            .await?
            .into_iter()
            .collect())
    }

    pub async fn find_by_id_opt(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<User>> {
        Ok(
            sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// [`find_by_id_opt`] 的事务内版本：流量上报在同一事务里先写用户总量、
    /// 再处理下一条 delta 时，必须读到刚写入的值。
    pub async fn find_by_id_opt_in(
        conn: &mut sqlx::SqliteConnection,
        id: &str,
    ) -> anyhow::Result<Option<User>> {
        Ok(
            sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *conn)
                .await?,
        )
    }

    /// 一批用户的 `id -> username`：概览洞察里给 tooltip 补名字，一次 `IN (...)`
    /// 查完，不在循环里按用户查库。不存在的 id 不出现在结果里。
    pub async fn names_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<std::collections::HashMap<String, String>> {
        if ids.is_empty() {
            return Ok(std::collections::HashMap::new());
        }
        let mut builder = sqlx::QueryBuilder::new("SELECT id, username FROM users WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let rows: Vec<(String, String)> = builder.build_query_as().fetch_all(pool).await?;
        Ok(rows.into_iter().collect())
    }

    pub async fn find_by_username(
        pool: &SqlitePool,
        username: &str,
    ) -> anyhow::Result<Option<User>> {
        Ok(
            sqlx::query_as::<_, User>("SELECT * FROM users WHERE username = ?")
                .bind(username)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 订阅入口：短码不是密钥，但泄漏等于送人流量，所以查询只按短码精确匹配。
    pub async fn find_by_short_code(
        pool: &SqlitePool,
        short_code: &str,
    ) -> anyhow::Result<Option<User>> {
        Ok(
            sqlx::query_as::<_, User>("SELECT * FROM users WHERE short_code = ?")
                .bind(short_code)
                .fetch_optional(pool)
                .await?,
        )
    }

    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<User>> {
        Ok(
            sqlx::query_as::<_, User>("SELECT * FROM users ORDER BY created_at DESC")
                .fetch_all(pool)
                .await?,
        )
    }

    /// 列表搜索的 LIKE 模式：`trim` 后为空 = 不搜索。分页查询与 `total` 计数
    /// 共用同一个模式，保证「翻页看到的集合」与「total」是同一个 `WHERE`。
    fn search_pattern(q: Option<&str>) -> Option<String> {
        q.map(str::trim)
            .filter(|q| !q.is_empty())
            .map(|q| format!("%{q}%"))
    }

    /// 管理端列表第一页（兼容旧调用方）：等价于 `offset = 0`。
    pub async fn list_with_query(
        pool: &SqlitePool,
        q: Option<&str>,
        limit: i64,
    ) -> anyhow::Result<Vec<User>> {
        list_with_query_page(pool, q, limit, 0).await
    }

    /// 管理端列表：按用户名/订阅短码模糊搜索，`created_at DESC, rowid DESC`
    /// 稳定排序后取 `limit` 条、跳过 `offset` 条。
    ///
    /// 范围校验在路由层（1..=200 / `offset >= 0`，越界 400）；仓储层只做防御性
    /// 夹取，避免别处直接调用时把负 offset 传进 SQL。
    pub async fn list_with_query_page(
        pool: &SqlitePool,
        q: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> anyhow::Result<Vec<User>> {
        let pattern = search_pattern(q);
        Ok(sqlx::query_as::<_, User>(
            "SELECT * FROM users
             WHERE (? IS NULL OR username LIKE ? OR short_code LIKE ?)
             ORDER BY created_at DESC, rowid DESC
             LIMIT ? OFFSET ?",
        )
        .bind(pattern.as_deref())
        .bind(pattern.as_deref())
        .bind(pattern.as_deref())
        .bind(limit.clamp(1, 500))
        .bind(offset.max(0))
        .fetch_all(pool)
        .await?)
    }

    /// 与 [`list_with_query_page`] 完全相同的 `WHERE`，返回命中总数（忽略分页）。
    pub async fn count_with_query(pool: &SqlitePool, q: Option<&str>) -> anyhow::Result<i64> {
        let pattern = search_pattern(q);
        Ok(sqlx::query_scalar(
            "SELECT COUNT(*) FROM users
             WHERE (? IS NULL OR username LIKE ? OR short_code LIKE ?)",
        )
        .bind(pattern.as_deref())
        .bind(pattern.as_deref())
        .bind(pattern.as_deref())
        .fetch_one(pool)
        .await?)
    }

    /// 只更新传入的字段；返回更新后的用户，不存在返回 `None`。
    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateUser,
    ) -> anyhow::Result<Option<User>> {
        let quota_set = input.quota_bytes.is_set();
        let quota = input.quota_bytes.value();
        let rule_set = input.rule_template_id.is_set();
        let rule = input.rule_template_id.value();
        let sub_set = input.subscription_template_id.is_set();
        let sub = input.subscription_template_id.value();
        let disabled = input
            .status
            .as_deref()
            .is_some_and(|status| status != "active");
        let ts = now();
        let mut tx = WriteTx::begin(pool).await?;
        // 记录变更前的角色：管理员被停用/降级时也要清掉全部无属主 token。
        let was_admin: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx.conn())
            .await?;
        let res = sqlx::query(
            "UPDATE users SET
                role = COALESCE(?, role),
                status = COALESCE(?, status),
                quota_bytes = CASE WHEN ? THEN ? ELSE quota_bytes END,
                rule_template_id = CASE WHEN ? THEN ? ELSE rule_template_id END,
                subscription_template_id = CASE WHEN ? THEN ? ELSE subscription_template_id END,
                updated_at = ?
             WHERE id = ?",
        )
        .bind(input.role)
        .bind(input.status)
        .bind(quota_set)
        .bind(quota)
        .bind(rule_set)
        .bind(rule)
        .bind(sub_set)
        .bind(sub)
        .bind(ts)
        .bind(id)
        .execute(&mut *tx.conn())
        .await?;

        if res.rows_affected() == 0 {
            tx.commit().await?;
            return Ok(None);
        }
        // 停用账号（status 变为非 active）时，同一事务里吊销它名下的 API Token：
        // 之后即使重新启用，旧 token 也不会复活。
        // 无属主旧 token 无法归属到账号：管理员被停用（或被降级）时保守地吊销
        // 全部无属主 token（read + admin）；其它用户 token 保留。
        if disabled {
            super::api_tokens::revoke_all_for_owner_in(tx.conn(), id, ts).await?;
        }
        let now_role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx.conn())
            .await?;
        let was_admin = was_admin.as_deref() == Some("admin");
        let is_admin = now_role.as_deref() == Some("admin");
        // 管理员降级为普通用户：吊销其名下仍生效的 admin scope token。
        // 普通用户自己的 read token 保留；重新升回管理员也不会让这些已吊销的
        // admin token 复活（revoked_at 是永久的）。
        if was_admin && !is_admin {
            super::api_tokens::revoke_admin_for_owner_in(tx.conn(), id, ts).await?;
        }
        if (was_admin && (disabled || !is_admin)) || (disabled && is_admin) {
            super::api_tokens::revoke_all_unowned_in(tx.conn(), ts).await?;
        }
        tx.commit().await?;
        find_by_id_opt(pool, id).await
    }

    /// 「超额用户」的唯一判定，供预检计数与批量停用共用。
    ///
    /// 账户总额度：`quota_bytes` 非空且 `used_bytes >= quota_bytes`。
    ///
    /// 套餐实例复用断流口径 [`crate::models::package_status_at`]：只有
    /// **当前所有仍然有效的实例都已耗尽（没有任何可用实例）** 才命中，
    /// 与 `repo::enforcement::list_unusable_users`「只要还有一张可用卡就保留」
    /// 一致。旧卡用尽但新卡还有剩余额度、未过期、仍可用的用户不会被批量停用；
    /// 已过期实例仍按 expired 处理（不算用尽），额度 0 = 不限。
    ///
    /// 只匹配非 disabled 账号：重复 / 并发执行不会把同一个人算两次。
    const OVER_QUOTA_PREDICATE: &str = "users.status <> 'disabled'
         AND (
             (users.quota_bytes IS NOT NULL AND users.used_bytes >= users.quota_bytes)
             OR EXISTS (
                 SELECT 1
                 FROM user_packages up
                 JOIN packages p ON p.id = up.package_id
                 WHERE up.user_id = users.id
                   AND up.status = 'active'
                   AND (up.expires_at IS NULL OR up.expires_at > ?)
                   AND COALESCE(up.quota_override, p.quota_bytes) > 0
                 AND up.used_bytes >= COALESCE(up.quota_override, p.quota_bytes)
             )
         )
         AND NOT EXISTS (
             SELECT 1
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = users.id
               AND up.status = 'active'
               AND (up.expires_at IS NULL OR up.expires_at > ?)
               AND (
                   COALESCE(up.quota_override, p.quota_bytes) IS NULL
                   OR COALESCE(up.quota_override, p.quota_bytes) <= 0
                   OR up.used_bytes < COALESCE(up.quota_override, p.quota_bytes)
               )
         )";

    /// 当前超额且仍未停用的用户数；批量停用对话框用它展示影响范围。
    pub async fn count_over_quota(pool: &SqlitePool, now: i64) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM users WHERE {OVER_QUOTA_PREDICATE}"
        ))
        .bind(now)
        .bind(now)
        .fetch_one(pool)
        .await?)
    }

    /// 把所有当前超额的用户标记为 `disabled`，返回实际停用的人数。
    ///
    /// 单条条件 `UPDATE`：`WHERE status <> 'disabled'` 在写入时重新求值，
    /// SQLite 会为同一条语句串行化写锁，所以并发两次只有一个请求能命中同一行，
    /// 第二个请求看到的是已停用状态，计数为 0（幂等）。
    ///
    /// 停用与「删除这些账号的全部会话」在同一个 `BEGIN IMMEDIATE` 事务里提交：
    /// 停用后旧 Cookie 立即失效，且以后重新启用也不会复活。只有在真的停用了
    /// 至少一个账号时才清理，避免空跑时做无意义的全表删除。
    pub async fn disable_over_quota(pool: &SqlitePool, now: i64) -> anyhow::Result<u64> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        // 这次批量停用是否包含管理员：包含时也要清掉全部无属主 token。
        let admin_over_quota: Option<String> = sqlx::query_scalar(&format!(
            "SELECT id FROM users WHERE role = 'admin' AND {OVER_QUOTA_PREDICATE} LIMIT 1"
        ))
        .bind(now)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;
        let res = sqlx::query(&format!(
            "UPDATE users SET status = 'disabled', updated_at = ?
             WHERE {OVER_QUOTA_PREDICATE}"
        ))
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        let disabled = res.rows_affected();
        if disabled > 0 {
            // 顺手清掉所有已停用账号的会话：包含本次刚停用的，也包含历史遗留
            // （升级前停用、会话行还在）的账号。
            sqlx::query(
                "DELETE FROM sessions
                 WHERE user_id IN (SELECT id FROM users WHERE status <> 'active')",
            )
            .execute(&mut *tx)
            .await?;
            // 停用账号名下的 API Token 同样吊销：先按属主清理，再在本次
            // 停用了管理员时清掉全部无属主旧 token。
            sqlx::query(
                "UPDATE api_tokens SET revoked_at = ?
                 WHERE revoked_at IS NULL
                   AND owner_user_id IN (SELECT id FROM users WHERE status <> 'active')",
            )
            .bind(now)
            .execute(&mut *tx)
            .await?;
            if admin_over_quota.is_some() {
                super::api_tokens::revoke_all_unowned_in(&mut tx, now).await?;
            }
        }
        tx.commit().await?;
        Ok(disabled)
    }

    /// 流量落库后累加用户总用量。用 SQL 自增而不是先读后写，避免并发上报互相覆盖。
    pub async fn add_used_bytes(pool: &SqlitePool, id: &str, delta: i64) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        add_used_bytes_in(&mut conn, id, delta).await
    }

    /// [`add_used_bytes`] 的事务内版本：与 `traffic_reports` 去重记录、日账本、
    /// 套餐实例扣费共用同一个事务，任一步失败时一起回滚。
    pub async fn add_used_bytes_in(
        conn: &mut sqlx::SqliteConnection,
        id: &str,
        delta: i64,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE users SET used_bytes = used_bytes + ?, updated_at = ? WHERE id = ?")
            .bind(delta.max(0))
            .bind(now())
            .bind(id)
            .execute(&mut *conn)
            .await?;
        Ok(())
    }

    /// 返回是否真的改到了行。
    pub async fn set_password(pool: &SqlitePool, id: &str, password: &str) -> anyhow::Result<bool> {
        let hash = crate::password::hash(password)?;
        let ts = now();
        let mut tx = WriteTx::begin(pool).await?;
        let target_role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx.conn())
            .await?;
        let res = sqlx::query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
            .bind(hash)
            .bind(ts)
            .bind(id)
            .execute(&mut *tx.conn())
            .await?;
        let updated = res.rows_affected() > 0;
        // 改密后该用户名下的全部 API Token 立即失效（包括 admin scope token）。
        // 同一事务提交，避免「密码已换、token 还能用」的窗口。
        if updated {
            super::api_tokens::revoke_all_for_owner_in(tx.conn(), id, ts).await?;
            // 无属主旧 token 无法归属：管理员改密时一并吊销全部（read + admin）。
            if target_role.as_deref() == Some("admin") {
                super::api_tokens::revoke_all_unowned_in(tx.conn(), ts).await?;
            }
        }
        tx.commit().await?;
        Ok(updated)
    }

    /// 删除用户，并在**同一个 BEGIN IMMEDIATE 事务**里清理该用户名下的
    /// 自助转发与链（它们只有 `owner_user_id` 逻辑归属，没有外键级联）。
    ///
    /// 返回受影响的服务器：调用方据此标脏并立即下发，否则 Agent 会一直
    /// 保留已删除用户的转发监听，直到下一次全量对账。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<UserDeleteOutcome> {
        let mut tx = WriteTx::begin(pool).await?;
        // 删除管理员时也要清理全部无属主 token（角色必须在删除前读）。
        let target_role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx.conn())
            .await?;

        let affected_servers: Vec<String> = sqlx::query_scalar(
            "SELECT server_id FROM forwards WHERE owner_user_id = ?
             UNION
             SELECT m.server_id
               FROM chain_group_members m
               JOIN chain_groups g ON g.id = m.group_id
               JOIN chains c ON c.id = g.chain_id
              WHERE c.owner_user_id = ?",
        )
        .bind(id)
        .bind(id)
        .fetch_all(&mut *tx.conn())
        .await?;

        // 先清运行状态：Agent 可能离线，forward_status 不会自己消失。
        let forward_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM forwards WHERE owner_user_id = ?")
                .bind(id)
                .fetch_all(&mut *tx.conn())
                .await?;
        for forward_id in &forward_ids {
            sqlx::query("DELETE FROM forward_status WHERE forward_id IN (?, ?)")
                .bind(crate::forwards::desired_id(forward_id))
                .bind(forward_id)
                .execute(&mut *tx.conn())
                .await?;
        }
        sqlx::query("DELETE FROM forwards WHERE owner_user_id = ?")
            .bind(id)
            .execute(&mut *tx.conn())
            .await?;

        let chain_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM chains WHERE owner_user_id = ?")
                .bind(id)
                .fetch_all(&mut *tx.conn())
                .await?;
        for chain_id in &chain_ids {
            sqlx::query("DELETE FROM forward_status WHERE forward_id LIKE ?")
                .bind(format!("chain-{chain_id}-%"))
                .execute(&mut *tx.conn())
                .await?;
        }
        sqlx::query("DELETE FROM chains WHERE owner_user_id = ?")
            .bind(id)
            .execute(&mut *tx.conn())
            .await?;

        let removed = sqlx::query("DELETE FROM users WHERE id = ?")
            .bind(id)
            .execute(&mut *tx.conn())
            .await?
            .rows_affected()
            > 0;
        // 删除账号时把名下 token 标记为已吊销（保留行做审计/追溯，而不是级联删除）。
        // 鉴权侧还会校验属主存在，形成双保险。
        if removed {
            let ts = now();
            super::api_tokens::revoke_all_for_owner_in(tx.conn(), id, ts).await?;
            if target_role.as_deref() == Some("admin") {
                super::api_tokens::revoke_all_unowned_in(tx.conn(), ts).await?;
            }
        }
        tx.commit().await?;

        Ok(UserDeleteOutcome {
            deleted: removed,
            affected_servers,
        })
    }

    pub async fn count(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(pool)
            .await?)
    }

    /// 当前仍然可登录的管理员数量（`role = 'admin'` 且 `status = 'active'`）。
    ///
    /// 当前可以登录的管理员数量（`role = 'admin'` 且 `status = 'active'`）。
    ///
    /// 登录限流现在对所有管理员都只用来源桶（不做跨 IP 账号锁），不再依赖
    /// 这个数量；保留它用于统计/运维查询。禁用/非 active 的管理员不算。
    pub async fn count_active_admins(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active'",
        )
        .fetch_one(pool)
        .await?)
    }

    /// 单个用户的完整视图（含套餐实例）。
    pub async fn view_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<UserView>> {
        let Some(user) = find_by_id_opt(pool, id).await? else {
            return Ok(None);
        };
        let packages = super::user_packages::list_views_by_user(pool, id).await?;
        Ok(Some(UserView::from((user, packages))))
    }

    /// 列表视图：先查用户页，再用一次 IN 查询把套餐实例装配进来（无 N+1）。
    pub async fn list_views(
        pool: &SqlitePool,
        q: Option<&str>,
        limit: i64,
    ) -> anyhow::Result<Vec<UserView>> {
        list_views_page(pool, q, limit, 0).await
    }

    /// 分页版列表视图：先查当前页用户，再用一次 IN 查询把套餐实例装配进来
    /// （无 N+1；IN 的绑定数 = 本页条数，最多 200）。
    pub async fn list_views_page(
        pool: &SqlitePool,
        q: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> anyhow::Result<Vec<UserView>> {
        let users = list_with_query_page(pool, q, limit, offset).await?;
        let ids: Vec<String> = users.iter().map(|user| user.id.clone()).collect();
        let mut grouped = super::user_packages::group_views_by_users(pool, &ids).await?;
        Ok(users
            .into_iter()
            .map(|user| {
                let packages = grouped.remove(&user.id).unwrap_or_default();
                UserView::from((user, packages))
            })
            .collect())
    }
}

pub mod rule_templates {
    use std::collections::{HashMap, HashSet};

    use sqlx::QueryBuilder;

    use super::*;
    use crate::models::{RuleTemplate, RuleTemplateRow};

    pub struct NewRuleTemplate {
        pub name: String,
        pub description: String,
        pub rules: Vec<String>,
        pub is_default: bool,
    }

    #[derive(Debug, Default)]
    pub struct UpdateRuleTemplate {
        pub name: Option<String>,
        pub description: Option<String>,
        pub rules: Option<Vec<String>>,
        pub is_default: Option<bool>,
    }

    /// 删除结果：默认模板由仓储拒绝，调用方据此回 400 中文。
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum DeleteOutcome {
        Deleted,
        NotFound,
        IsDefault,
    }

    fn encode_rules(rules: &[String]) -> anyhow::Result<String> {
        Ok(serde_json::to_string(rules)?)
    }

    fn from_rows(rows: Vec<RuleTemplateRow>) -> Vec<RuleTemplate> {
        rows.into_iter().map(RuleTemplate::from).collect()
    }

    /// 默认模板排在最前，其余按创建顺序；顺序稳定，前端不需要再排。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<RuleTemplate>> {
        let rows = sqlx::query_as::<_, RuleTemplateRow>(
            "SELECT id, name, description, rules, is_default, created_at, updated_at
             FROM rule_templates
             ORDER BY is_default DESC, created_at ASC, rowid ASC",
        )
        .fetch_all(pool)
        .await?;
        Ok(from_rows(rows))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<RuleTemplate>> {
        let row = sqlx::query_as::<_, RuleTemplateRow>(
            "SELECT id, name, description, rules, is_default, created_at, updated_at
             FROM rule_templates WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(RuleTemplate::from))
    }

    /// 名称唯一性预检：返回已有行，路由据此给出 400 而不是等数据库报错。
    pub async fn find_by_name(
        pool: &SqlitePool,
        name: &str,
    ) -> anyhow::Result<Option<RuleTemplate>> {
        let row = sqlx::query_as::<_, RuleTemplateRow>(
            "SELECT id, name, description, rules, is_default, created_at, updated_at
             FROM rule_templates WHERE name = ?",
        )
        .bind(name)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(RuleTemplate::from))
    }

    /// 订阅端未指定 `?rule=` 时用它；理论上迁移保证存在，但仍返回 `Option`
    /// 以便调用方回落到内置规则。
    pub async fn find_default(pool: &SqlitePool) -> anyhow::Result<Option<RuleTemplate>> {
        let row = sqlx::query_as::<_, RuleTemplateRow>(
            "SELECT id, name, description, rules, is_default, created_at, updated_at
             FROM rule_templates WHERE is_default = 1 LIMIT 1",
        )
        .fetch_optional(pool)
        .await?;
        Ok(row.map(RuleTemplate::from))
    }

    /// 一次取多个模板（订阅列表批量解析用，避免每行一次查询）。
    pub async fn find_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<HashMap<String, RuleTemplate>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut builder = QueryBuilder::new(
            "SELECT id, name, description, rules, is_default, created_at, updated_at
             FROM rule_templates WHERE id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let rows = builder
            .build_query_as::<RuleTemplateRow>()
            .fetch_all(pool)
            .await?;
        Ok(from_rows(rows)
            .into_iter()
            .map(|template| (template.id.clone(), template))
            .collect())
    }

    /// 解析一个用户实际生效的规则模板。
    ///
    /// 顺序与订阅端点一致：用户绑定 → 当前套餐绑定 → 全局默认 → `None`（内置规则）。
    /// 绑定指向不存在的模板时视为未绑定继续回落——外键 `SET NULL` 已经会清列，
    /// 这里再兜一层，兼容外键关闭期间留下的脏 id。
    pub async fn resolve_for_user(
        pool: &SqlitePool,
        user_id: &str,
        user_binding: Option<&str>,
    ) -> anyhow::Result<Option<RuleTemplate>> {
        let resolved = resolve_for_users(
            pool,
            &[(user_id.to_string(), user_binding.map(str::to_string))],
        )
        .await?;
        Ok(resolved.get(user_id).cloned().flatten())
    }

    /// 批量解析多个用户的生效模板；返回每个用户对应的模板（`None` = 内置规则）。
    ///
    /// 用户绑定从调用方传入（`UserView.rule_template_id`），因此这里只需要一次
    /// 「每个用户当前套餐绑定」查询 + 一次模板查询，订阅列表不会 N+1。
    pub async fn resolve_for_users(
        pool: &SqlitePool,
        users: &[(String, Option<String>)],
    ) -> anyhow::Result<HashMap<String, Option<RuleTemplate>>> {
        let mut resolved: HashMap<String, Option<RuleTemplate>> = HashMap::new();
        if users.is_empty() {
            return Ok(resolved);
        }

        let user_ids: Vec<String> = users.iter().map(|(id, _)| id.clone()).collect();
        let package_bindings =
            super::user_packages::current_rule_template_ids(pool, &user_ids).await?;
        let default = find_default(pool).await?;

        // 所有可能命中的模板一次查完：用户绑定 + 套餐绑定 + 默认。
        let mut candidates: HashSet<String> = users
            .iter()
            .filter_map(|(_, binding)| binding.clone())
            .collect();
        candidates.extend(package_bindings.values().cloned());
        if let Some(default) = &default {
            candidates.insert(default.id.clone());
        }
        let templates: HashMap<String, RuleTemplate> =
            find_by_ids(pool, &candidates.into_iter().collect::<Vec<_>>()).await?;

        for (user_id, binding) in users {
            let chosen = binding
                .as_ref()
                .and_then(|id| templates.get(id))
                .or_else(|| {
                    package_bindings
                        .get(user_id)
                        .and_then(|id| templates.get(id))
                })
                .or(default.as_ref());
            resolved.insert(user_id.clone(), chosen.cloned());
        }
        Ok(resolved)
    }

    /// 创建模板；`is_default = true` 时在**同一事务**里先清掉旧的默认标记。
    pub async fn create(pool: &SqlitePool, input: NewRuleTemplate) -> anyhow::Result<RuleTemplate> {
        let id = Uuid::new_v4().to_string();
        let rules = encode_rules(&input.rules)?;
        let ts = now();
        let mut tx = pool.begin().await?;
        if input.is_default {
            sqlx::query("UPDATE rule_templates SET is_default = 0 WHERE is_default = 1")
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "INSERT INTO rule_templates
                (id, name, description, rules, is_default, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&input.name)
        .bind(&input.description)
        .bind(&rules)
        .bind(i64::from(input.is_default))
        .bind(ts)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("规则模板创建后读取失败"))
    }

    /// 只更新传入的字段。设新默认时在同一事务里先清掉其它行，保证不会出现两个 1。
    ///
    /// 先确认目标行存在再清默认，避免 `PATCH` 一个不存在的 id 把全站默认清空。
    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateRuleTemplate,
    ) -> anyhow::Result<Option<RuleTemplate>> {
        let rules = input.rules.as_deref().map(encode_rules).transpose()?;
        let (default_set, default_value) = match input.is_default {
            Some(value) => (true, i64::from(value)),
            None => (false, 0),
        };
        let mut tx = pool.begin().await?;
        let exists: Option<i64> =
            sqlx::query_scalar("SELECT is_default FROM rule_templates WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
        if exists.is_none() {
            return Ok(None);
        }
        if input.is_default == Some(true) {
            sqlx::query("UPDATE rule_templates SET is_default = 0 WHERE id <> ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "UPDATE rule_templates SET
                name = COALESCE(?, name),
                description = COALESCE(?, description),
                rules = COALESCE(?, rules),
                is_default = CASE WHEN ? THEN ? ELSE is_default END,
                updated_at = ?
             WHERE id = ?",
        )
        .bind(input.name)
        .bind(input.description)
        .bind(rules)
        .bind(default_set)
        .bind(default_value)
        .bind(now())
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        find_by_id(pool, id).await
    }

    /// 删除非默认模板。默认模板不允许删，否则订阅会失去当前策略。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<DeleteOutcome> {
        let mut tx = pool.begin().await?;
        let is_default: Option<i64> =
            sqlx::query_scalar("SELECT is_default FROM rule_templates WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
        match is_default {
            None => Ok(DeleteOutcome::NotFound),
            Some(1) => Ok(DeleteOutcome::IsDefault),
            Some(_) => {
                let removed = sqlx::query("DELETE FROM rule_templates WHERE id = ?")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
                tx.commit().await?;
                Ok(if removed > 0 {
                    DeleteOutcome::Deleted
                } else {
                    DeleteOutcome::NotFound
                })
            }
        }
    }
}

pub mod subscription_templates {
    use std::collections::{HashMap, HashSet};

    use sqlx::QueryBuilder;

    use super::*;
    use crate::models::{SubscriptionTemplate, SubscriptionTemplateRow};

    pub struct NewSubscriptionTemplate {
        pub name: String,
        /// 已过 [`crate::subscription_template::normalize_groups`] 的规范形态。
        pub groups: Vec<crate::subscription_template::SubscriptionGroup>,
    }

    #[derive(Debug, Default)]
    pub struct UpdateSubscriptionTemplate {
        pub name: Option<String>,
        pub groups: Option<Vec<crate::subscription_template::SubscriptionGroup>>,
    }

    fn encode_groups(
        groups: &[crate::subscription_template::SubscriptionGroup],
    ) -> anyhow::Result<String> {
        Ok(serde_json::to_string(groups)?)
    }

    fn from_rows(rows: Vec<SubscriptionTemplateRow>) -> Vec<SubscriptionTemplate> {
        rows.into_iter().map(SubscriptionTemplate::from).collect()
    }

    /// 按名称排序，顺序稳定；前端不需要再排。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<SubscriptionTemplate>> {
        let rows = sqlx::query_as::<_, SubscriptionTemplateRow>(
            "SELECT id, name, groups_json, created_at, updated_at
             FROM subscription_templates
             ORDER BY created_at ASC, rowid ASC",
        )
        .fetch_all(pool)
        .await?;
        Ok(from_rows(rows))
    }

    pub async fn find_by_id(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<SubscriptionTemplate>> {
        let row = sqlx::query_as::<_, SubscriptionTemplateRow>(
            "SELECT id, name, groups_json, created_at, updated_at
             FROM subscription_templates WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(SubscriptionTemplate::from))
    }

    /// 名称唯一性预检：返回已有行，路由据此给出 400 而不是等数据库报错。
    pub async fn find_by_name(
        pool: &SqlitePool,
        name: &str,
    ) -> anyhow::Result<Option<SubscriptionTemplate>> {
        let row = sqlx::query_as::<_, SubscriptionTemplateRow>(
            "SELECT id, name, groups_json, created_at, updated_at
             FROM subscription_templates WHERE name = ?",
        )
        .bind(name)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(SubscriptionTemplate::from))
    }

    async fn find_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<HashMap<String, SubscriptionTemplate>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut builder = QueryBuilder::new(
            "SELECT id, name, groups_json, created_at, updated_at
             FROM subscription_templates WHERE id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let rows = builder
            .build_query_as::<SubscriptionTemplateRow>()
            .fetch_all(pool)
            .await?;
        Ok(from_rows(rows)
            .into_iter()
            .map(|template| (template.id.clone(), template))
            .collect())
    }

    /// 解析一个用户实际生效的订阅模板。
    ///
    /// 优先级：用户绑定 → **最新创建的、绑定了模板的生效套餐** → `None`（硬编码分组）。
    ///
    /// 与规则模板不同，这里没有全局默认模板：没有模板就必须输出与升级前逐字节
    /// 一致的硬编码分组，所以「无模板」是正常状态而不是回落目标。
    ///
    /// 绑定指向不存在的模板时视为未绑定继续回落——外键 `SET NULL` 已经会清列，
    /// 这里再兜一层，兼容外键关闭期间留下的脏 id。
    pub async fn resolve_for_user(
        pool: &SqlitePool,
        user_id: &str,
        user_binding: Option<&str>,
    ) -> anyhow::Result<Option<SubscriptionTemplate>> {
        let package_binding =
            super::user_packages::current_subscription_template_ids(pool, &[user_id.to_string()])
                .await?
                .remove(user_id);

        let mut candidates: HashSet<String> = HashSet::new();
        if let Some(binding) = user_binding {
            candidates.insert(binding.to_string());
        }
        if let Some(binding) = &package_binding {
            candidates.insert(binding.clone());
        }
        let templates = find_by_ids(pool, &candidates.into_iter().collect::<Vec<_>>()).await?;

        // 用户绑定优先；用户绑定指向不存在的模板时继续看套餐（视为未绑定）。
        if let Some(template) = user_binding.and_then(|id| templates.get(id)) {
            return Ok(Some(template.clone()));
        }
        if let Some(template) = package_binding.and_then(|id| templates.get(&id).cloned()) {
            return Ok(Some(template));
        }
        Ok(None)
    }

    pub async fn create(
        pool: &SqlitePool,
        input: NewSubscriptionTemplate,
    ) -> anyhow::Result<SubscriptionTemplate> {
        let id = Uuid::new_v4().to_string();
        let groups = encode_groups(&input.groups)?;
        let ts = now();
        sqlx::query(
            "INSERT INTO subscription_templates
                (id, name, groups_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&input.name)
        .bind(&groups)
        .bind(ts)
        .bind(ts)
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("订阅模板创建后读取失败"))
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateSubscriptionTemplate,
    ) -> anyhow::Result<Option<SubscriptionTemplate>> {
        let groups = input.groups.as_deref().map(encode_groups).transpose()?;
        let res = sqlx::query(
            "UPDATE subscription_templates SET
                name = COALESCE(?, name),
                groups_json = COALESCE(?, groups_json),
                updated_at = ?
             WHERE id = ?",
        )
        .bind(input.name)
        .bind(groups)
        .bind(now())
        .bind(id)
        .execute(pool)
        .await?;
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    /// 删除模板；绑定列由外键 `ON DELETE SET NULL` 自动清空，订阅回落硬编码分组。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let removed = sqlx::query("DELETE FROM subscription_templates WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?
            .rows_affected();
        Ok(removed > 0)
    }

    /// 模板的引用计数：多少用户 / 多少套餐正绑定它。
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
    pub struct TemplateUsage {
        pub users: i64,
        pub packages: i64,
    }

    /// 一次聚合查出所有模板的引用计数（列表接口用，避免每行两条 COUNT）。
    ///
    /// 删除时外键 `ON DELETE SET NULL` 会自动解绑，但管理员需要先看到影响面，
    /// 所以计数必须和列表一起返回；不存在的模板不会出现在结果里。
    pub async fn usage_counts(pool: &SqlitePool) -> anyhow::Result<HashMap<String, TemplateUsage>> {
        let rows = sqlx::query_as::<_, (String, i64, i64)>(
            "SELECT t.id,
                    (SELECT COUNT(*) FROM users u
                     WHERE u.subscription_template_id = t.id),
                    (SELECT COUNT(*) FROM packages p
                     WHERE p.subscription_template_id = t.id)
             FROM subscription_templates t",
        )
        .fetch_all(pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, users, packages)| (id, TemplateUsage { users, packages }))
            .collect())
    }
}

pub mod sessions {
    use super::*;

    /// 返回 (明文 token, 过期时间)。明文只出现在 Set-Cookie 里。
    ///
    /// 保留四参数签名给既有调用方（测试、内部签发）；登录路径改用
    /// [`create_with_client`] 把 UA 与 IP 一起落库。
    pub async fn create(
        pool: &SqlitePool,
        user_id: &str,
        ttl_secs: i64,
        user_agent: Option<&str>,
    ) -> anyhow::Result<(String, i64)> {
        create_with_client(pool, user_id, ttl_secs, user_agent, None).await
    }

    /// 签发会话并记录客户端信息；`last_seen_at` 初值 = 创建时间。
    pub async fn create_with_client(
        pool: &SqlitePool,
        user_id: &str,
        ttl_secs: i64,
        user_agent: Option<&str>,
        ip: Option<&str>,
    ) -> anyhow::Result<(String, i64)> {
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let token_hash = crate::password::sha256_hex(&token);
        let ts = now();
        let expires_at = ts + ttl_secs;
        sqlx::query(
            "INSERT INTO sessions
                 (id, user_id, token_hash, expires_at, created_at, user_agent, ip, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(&token_hash)
        .bind(expires_at)
        .bind(ts)
        .bind(user_agent)
        .bind(ip)
        .bind(ts)
        .execute(pool)
        .await?;
        Ok((token, expires_at))
    }

    /// 按 token 查出用户与会话身份（会话 id、最近活跃时间）。
    ///
    /// 主控鉴权提取器用它判断「当前会话是哪一条」，并按低频节流写回
    /// `last_seen_at`。查询不返回 token_hash，避免把哈希带进请求上下文。
    pub async fn authenticate(
        pool: &SqlitePool,
        token: &str,
    ) -> anyhow::Result<Option<SessionAuth>> {
        let hash = crate::password::sha256_hex(token);
        Ok(sqlx::query_as::<_, SessionAuth>(
            "SELECT u.*, s.id AS session_id, s.last_seen_at AS session_last_seen_at
             FROM users u
             JOIN sessions s ON s.user_id = u.id
             WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'",
        )
        .bind(hash)
        .bind(now())
        .fetch_optional(pool)
        .await?)
    }

    pub async fn user_for_token(pool: &SqlitePool, token: &str) -> anyhow::Result<Option<User>> {
        Ok(authenticate(pool, token).await?.map(|row| row.user))
    }

    /// 低频写回最近活跃时间；调用方负责节流（默认 60 秒一次）。
    pub async fn touch(pool: &SqlitePool, session_id: &str, at: i64) -> anyhow::Result<()> {
        sqlx::query("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
            .bind(at)
            .bind(session_id)
            .execute(pool)
            .await?;
        Ok(())
    }

    pub async fn delete_by_token(pool: &SqlitePool, token: &str) -> anyhow::Result<()> {
        let hash = crate::password::sha256_hex(token);
        sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
            .bind(hash)
            .execute(pool)
            .await?;
        Ok(())
    }

    pub async fn purge_expired(pool: &SqlitePool) -> anyhow::Result<u64> {
        let res = sqlx::query("DELETE FROM sessions WHERE expires_at < ?")
            .bind(now())
            .execute(pool)
            .await?;
        Ok(res.rows_affected())
    }

    /// 删除某用户的**全部**会话。
    ///
    /// 管理员重置密码 / 停用账号时使用：目标用户在所有设备上的 Cookie 立即失效，
    /// 之后即使账号被重新启用，旧 Cookie 也不会复活（会话行已经不存在）。
    /// 会员自助改密仍走 [`delete_others`]，保留当前会话。
    pub async fn delete_all_for_user(pool: &SqlitePool, user_id: &str) -> anyhow::Result<u64> {
        let res = sqlx::query("DELETE FROM sessions WHERE user_id = ?")
            .bind(user_id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected())
    }

    /// 改密码后吊销该用户的其它会话，保留当前 token 对应的那条。
    ///
    /// 按 token 哈希比对而不是 token 明文，库里本来也不存明文。
    pub async fn delete_others(
        pool: &SqlitePool,
        user_id: &str,
        keep_token: &str,
    ) -> anyhow::Result<u64> {
        let keep_hash = crate::password::sha256_hex(keep_token);
        let res = sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?")
            .bind(user_id)
            .bind(keep_hash)
            .execute(pool)
            .await?;
        Ok(res.rows_affected())
    }

    /// 某用户的全部会话，按创建时间正序（最新一条在最后）。
    pub async fn list_for_user(pool: &SqlitePool, user_id: &str) -> anyhow::Result<Vec<Session>> {
        Ok(sqlx::query_as::<_, Session>(
            "SELECT id, user_id, token_hash, expires_at, created_at, user_agent, ip, last_seen_at
             FROM sessions WHERE user_id = ? ORDER BY created_at ASC, rowid ASC",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?)
    }

    /// 按会话 id 查一行；用于踢出前判断归属与「是否为当前会话」。
    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Session>> {
        Ok(sqlx::query_as::<_, Session>(
            "SELECT id, user_id, token_hash, expires_at, created_at, user_agent, ip, last_seen_at
             FROM sessions WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?)
    }

    /// 删除指定会话；返回是否真的删掉了一行。
    pub async fn delete_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM sessions WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 只删除属于 `user_id` 的会话；用于普通用户的越权保护（别人的 id 返回 0）。
    pub async fn delete_for_user(
        pool: &SqlitePool,
        id: &str,
        user_id: &str,
    ) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM sessions WHERE id = ? AND user_id = ?")
            .bind(id)
            .bind(user_id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 会话总行数（调度器清理的测试用）。
    pub async fn count(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM sessions")
            .fetch_one(pool)
            .await?)
    }
}

/// 用户成功登录过的 IP（迁移 0057）；「新 IP 登录」告警靠它去重。
pub mod login_ips {
    use super::*;

    /// 记录一次成功登录的 IP；返回 `true` 表示这是该用户第一次从这个 IP 登录。
    pub async fn record(
        pool: &SqlitePool,
        user_id: &str,
        ip: &str,
        at: i64,
    ) -> anyhow::Result<bool> {
        let res = sqlx::query(
            "INSERT OR IGNORE INTO login_ips (user_id, ip, first_seen_at) VALUES (?, ?, ?)",
        )
        .bind(user_id)
        .bind(ip)
        .bind(at)
        .execute(pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }
}

/// 成功登录的明细历史（迁移 0071）；与 `login_ips` / `sessions` 各司其职。
///
/// 写入失败只应由调用方记日志并忽略：登录历史是旁路，不能反过来阻断登录。
pub mod login_events {
    use super::*;

    /// 每用户保留的最近条数。
    pub const MAX_PER_USER: i64 = 200;

    /// 一条待写入的登录明细；字段语义见 [`LoginEvent`]。
    pub struct NewLoginEvent<'a> {
        pub user_id: &'a str,
        pub ip: Option<&'a str>,
        pub user_agent: Option<&'a str>,
        pub browser: &'a str,
        pub os: &'a str,
        /// 由调用方从 [`super::login_ips::record`] 的返回值传入，不做二次推断。
        pub is_new_ip: bool,
        pub created_at: i64,
    }

    /// 写一条登录明细并裁剪旧记录；返回新行的 id。
    ///
    /// `is_new_ip` 由调用方从 [`super::login_ips::record`] 的返回值传入，
    /// 这里不做二次推断——裁剪后历史里可能已经找不到首次出现的那条。
    ///
    /// `is_new_device` 在写入事务里判定：把该用户已有历史中的 UA 与本次 UA 都
    /// 归一化（大小写 / 空白）后比较，此前没出现过才算新设备。空 UA / 仅空白
    /// 永远不算——否则所有无 UA 的登录都会被标成新设备。判定只看保留中的历史
    /// （每用户最近 [`MAX_PER_USER`] 条），更早的记录被裁掉后同一 UA 可能再次
    /// 被判为首见，这与 `is_new_ip` 由 `login_ips` 永久去重的口径不同。
    pub async fn record(pool: &SqlitePool, input: NewLoginEvent<'_>) -> anyhow::Result<String> {
        let id = Uuid::now_v7().to_string();
        let mut tx = WriteTx::begin(pool).await?;
        let is_new_device = match crate::user_agent::comparison_key(input.user_agent) {
            None => false,
            Some(key) => {
                let seen: Vec<Option<String>> =
                    sqlx::query_scalar("SELECT user_agent FROM login_events WHERE user_id = ?")
                        .bind(input.user_id)
                        .fetch_all(tx.conn())
                        .await?;
                !seen.iter().any(|stored| {
                    crate::user_agent::comparison_key(stored.as_deref()).as_deref()
                        == Some(key.as_str())
                })
            }
        };
        sqlx::query(
            "INSERT INTO login_events
                 (id, user_id, ip, user_agent, browser, os, is_new_ip, is_new_device,
                  created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(input.user_id)
        .bind(input.ip)
        .bind(input.user_agent)
        .bind(input.browser)
        .bind(input.os)
        .bind(input.is_new_ip)
        .bind(is_new_device)
        .bind(input.created_at)
        .execute(tx.conn())
        .await?;
        prune(tx.conn(), input.user_id).await?;
        tx.commit().await?;
        Ok(id)
    }

    /// 只保留该用户最近 [`MAX_PER_USER`] 条；单用户行数很小，NOT IN 子查询足够。
    async fn prune(conn: &mut sqlx::SqliteConnection, user_id: &str) -> anyhow::Result<u64> {
        let res = sqlx::query(
            "DELETE FROM login_events
             WHERE user_id = ?
               AND rowid NOT IN (
                   SELECT rowid FROM login_events
                   WHERE user_id = ?
                   ORDER BY created_at DESC, rowid DESC
                   LIMIT ?
               )",
        )
        .bind(user_id)
        .bind(user_id)
        .bind(MAX_PER_USER)
        .execute(conn)
        .await?;
        Ok(res.rows_affected())
    }

    /// 某用户的登录明细，最新在前；`limit` 由调用方夹在 1..=[`MAX_PER_USER`]。
    pub async fn list_for_user(
        pool: &SqlitePool,
        user_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<LoginEvent>> {
        let limit = limit.clamp(1, MAX_PER_USER);
        Ok(sqlx::query_as::<_, LoginEvent>(
            "SELECT id, user_id, ip, user_agent, browser, os, is_new_ip,
                    is_new_device, created_at
             FROM login_events
             WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(user_id)
        .bind(limit)
        .fetch_all(pool)
        .await?)
    }

    /// 行数（裁剪测试用）。
    pub async fn count(pool: &SqlitePool, user_id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM login_events WHERE user_id = ?")
                .bind(user_id)
                .fetch_one(pool)
                .await?,
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> (SqlitePool, String, String) {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let pool = db.pool;
            let alice = crate::repo::users::create(
                &pool,
                crate::repo::users::NewUser {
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
            let bob = crate::repo::users::create(
                &pool,
                crate::repo::users::NewUser {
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
            (pool, alice.id, bob.id)
        }

        #[tokio::test]
        async fn records_fields_and_keeps_newest_first() {
            let (pool, alice, _bob) = setup().await;
            record(
                &pool,
                NewLoginEvent {
                    user_id: &alice,
                    ip: Some("203.0.113.7"),
                    user_agent: Some("Mozilla/5.0 Chrome/122.0"),
                    browser: "Chrome",
                    os: "macOS",
                    is_new_ip: false,
                    created_at: 100,
                },
            )
            .await
            .unwrap();
            record(
                &pool,
                NewLoginEvent {
                    user_id: &alice,
                    ip: Some("198.51.100.9"),
                    user_agent: Some("curl/8.5.0"),
                    browser: "curl",
                    os: "other",
                    is_new_ip: true,
                    created_at: 101,
                },
            )
            .await
            .unwrap();

            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 2);
            assert_eq!(items[0].created_at, 101, "最新在前");
            assert_eq!(items[0].ip.as_deref(), Some("198.51.100.9"));
            assert_eq!(items[0].browser, "curl");
            assert_eq!(items[0].os, "other");
            assert!(items[0].is_new_ip);
            assert_eq!(items[1].browser, "Chrome");
            assert!(!items[1].is_new_ip);
        }

        #[tokio::test]
        async fn marks_new_device_once_per_normalized_user_agent() {
            let (pool, alice, _bob) = setup().await;
            let chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/122.0";
            for (user_agent, at) in [
                // 首次出现 → 新设备。
                (Some(chrome), 100_i64),
                // 大小写与首尾 / 连续空白不同，归一后仍是同一设备。
                (
                    Some("  mozilla/5.0   (macintosh; intel mac os x 10_15_7) chrome/122.0 "),
                    101,
                ),
                // 不同 UA → 新设备。
                (Some("curl/8.5.0"), 102),
                // 空 UA / 仅空白 / NULL 永远不算新设备。
                (Some(""), 103),
                (Some("   "), 104),
                (None, 105),
            ] {
                record(
                    &pool,
                    NewLoginEvent {
                        user_id: &alice,
                        ip: None,
                        user_agent,
                        browser: "other",
                        os: "other",
                        is_new_ip: false,
                        created_at: at,
                    },
                )
                .await
                .unwrap();
            }

            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            let flags: Vec<(i64, bool)> = items
                .iter()
                .map(|item| (item.created_at, item.is_new_device))
                .collect();
            assert_eq!(
                flags,
                vec![
                    (105, false),
                    (104, false),
                    (103, false),
                    (102, true),
                    (101, false),
                    (100, true),
                ],
                "只有首次出现的非空 UA 是新设备"
            );
        }

        #[tokio::test]
        async fn new_device_flag_is_scoped_to_one_user() {
            let (pool, alice, bob) = setup().await;
            let chrome = "Mozilla/5.0 Chrome/122.0";
            for user_id in [&alice, &bob] {
                record(
                    &pool,
                    NewLoginEvent {
                        user_id,
                        ip: None,
                        user_agent: Some(chrome),
                        browser: "Chrome",
                        os: "other",
                        is_new_ip: false,
                        created_at: 100,
                    },
                )
                .await
                .unwrap();
            }

            assert!(
                list_for_user(&pool, &alice, 10).await.unwrap()[0].is_new_device,
                "alice 第一次用该 UA"
            );
            assert!(
                list_for_user(&pool, &bob, 10).await.unwrap()[0].is_new_device,
                "bob 自己的首次不能被 alice 的历史影响"
            );

            // bob 自己重复同一 UA（大小写 / 空白归一）不再是新设备；该判定
            // 只读 bob 自己的历史。
            record(
                &pool,
                NewLoginEvent {
                    user_id: &bob,
                    ip: None,
                    user_agent: Some("  MOZILLA/5.0   chrome/122.0 "),
                    browser: "Chrome",
                    os: "other",
                    is_new_ip: false,
                    created_at: 101,
                },
            )
            .await
            .unwrap();
            let bob_items = list_for_user(&pool, &bob, 10).await.unwrap();
            assert!(!bob_items[0].is_new_device);
        }

        #[tokio::test]
        async fn keeps_only_the_latest_200_rows_per_user() {
            let (pool, alice, _bob) = setup().await;
            for index in 0..205_i64 {
                record(
                    &pool,
                    NewLoginEvent {
                        user_id: &alice,
                        ip: None,
                        user_agent: None,
                        browser: "other",
                        os: "other",
                        is_new_ip: false,
                        created_at: index,
                    },
                )
                .await
                .unwrap();
            }
            assert_eq!(count(&pool, &alice).await.unwrap(), MAX_PER_USER);
            let items = list_for_user(&pool, &alice, MAX_PER_USER).await.unwrap();
            assert_eq!(items.first().unwrap().created_at, 204);
            assert_eq!(items.last().unwrap().created_at, 5, "最早的 5 条被裁掉");
        }

        #[tokio::test]
        async fn list_is_scoped_to_one_user() {
            let (pool, alice, bob) = setup().await;
            record(
                &pool,
                NewLoginEvent {
                    user_id: &alice,
                    ip: None,
                    user_agent: None,
                    browser: "Chrome",
                    os: "macOS",
                    is_new_ip: false,
                    created_at: 1,
                },
            )
            .await
            .unwrap();
            record(
                &pool,
                NewLoginEvent {
                    user_id: &bob,
                    ip: None,
                    user_agent: None,
                    browser: "Safari",
                    os: "iOS",
                    is_new_ip: true,
                    created_at: 2,
                },
            )
            .await
            .unwrap();

            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].user_id, alice, "不能返回别人的记录");
            assert_eq!(items[0].browser, "Chrome");
        }
    }
}

/// 成功渲染的订阅拉取记录（迁移 0070 / 0072）。
///
/// 只记「谁、什么时候、用什么客户端、拉到哪种格式」；404 / 禁用 / 渲染失败
/// 都不写。每用户保留最近 [`MAX_PER_USER`] 条。
pub mod subscription_fetches {
    use super::*;

    /// 每用户保留的最近条数。
    pub const MAX_PER_USER: i64 = 200;

    /// 同一 `(user_id, client, ip)` 的重复拉取窗口：窗口内只更新已有行。
    ///
    /// 订阅客户端会按分钟级轮询；如果每次轮询都插一行，列表很快被同一客户端的
    /// 重复记录灌满，`last_fetched_at` 也失去意义。60 秒是评审确定的窗口
    /// （含边界：第 60 秒仍算重复，第 61 秒起新增一行）。
    const DEDUPE_WINDOW_SECS: i64 = 60;

    /// 一条待写入的拉取记录；字段语义见 [`SubscriptionFetch`]。
    pub struct NewSubscriptionFetch<'a> {
        pub user_id: &'a str,
        pub short_code: &'a str,
        pub ip: Option<&'a str>,
        pub user_agent: Option<&'a str>,
        pub client: &'a str,
        pub target: &'a str,
        pub fetched_at: i64,
    }

    /// 写一条拉取记录；同一 `(user_id, client, ip)` 在 [`DEDUPE_WINDOW_SECS`]
    /// 内重复拉取时改为更新已有行（`fetched_at` / `target` / `user_agent`）。
    ///
    /// 返回 `true` 表示该 `client` 在这个用户更早的历史里从未出现过——调用方
    /// 据此发一次「新客户端拉订阅」告警。判定结果在插入时写进
    /// `is_new_client` 列，列表直接读列，裁剪历史不会让徽章漂移。去重更新路径
    /// 恒返回 `false`（该 client 必然已经出现过），也不改写该列的写入时定值。
    ///
    /// 判定、插入 / 更新与裁剪在同一个 `BEGIN IMMEDIATE` 事务里完成：两个并发
    /// 请求不会同时把同一客户端判成首次，也不会因为都判定「窗口内」而各插一行。
    ///
    /// 写入失败由调用方降级成日志：订阅本身已经渲染成功，不能因为日志表异常
    /// 让用户拿不到配置。
    pub async fn record(
        pool: &SqlitePool,
        input: NewSubscriptionFetch<'_>,
    ) -> anyhow::Result<bool> {
        let mut tx = WriteTx::begin(pool).await?;
        let seen: i64 = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM subscription_fetches WHERE user_id = ? AND client = ?
             )",
        )
        .bind(input.user_id)
        .bind(input.client)
        .fetch_one(tx.conn())
        .await?;
        // 同一 (user, client, ip) 的最近一条：窗口内直接更新，不新增行。
        // `ip IS ?` 是 SQLite 的 NULL 安全比较，未知 IP 的重复拉取同样去重。
        let previous: Option<(String, i64)> = sqlx::query_as(
            "SELECT id, fetched_at FROM subscription_fetches
             WHERE user_id = ? AND client = ? AND ip IS ?
             ORDER BY fetched_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(input.user_id)
        .bind(input.client)
        .bind(input.ip)
        .fetch_optional(tx.conn())
        .await?;
        if let Some((id, last_fetched_at)) = previous {
            if input.fetched_at.saturating_sub(last_fetched_at) <= DEDUPE_WINDOW_SECS {
                sqlx::query(
                    "UPDATE subscription_fetches
                     SET fetched_at = ?, target = ?, user_agent = ?
                     WHERE id = ?",
                )
                .bind(input.fetched_at)
                .bind(input.target)
                .bind(input.user_agent)
                .bind(&id)
                .execute(tx.conn())
                .await?;
                prune(tx.conn(), input.user_id).await?;
                tx.commit().await?;
                return Ok(false);
            }
        }
        let is_new_client = seen == 0;
        sqlx::query(
            "INSERT INTO subscription_fetches
                 (id, user_id, short_code, ip, user_agent, client, target, fetched_at,
                  is_new_client)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::now_v7().to_string())
        .bind(input.user_id)
        .bind(input.short_code)
        .bind(input.ip)
        .bind(input.user_agent)
        .bind(input.client)
        .bind(input.target)
        .bind(input.fetched_at)
        .bind(is_new_client)
        .execute(tx.conn())
        .await?;
        prune(tx.conn(), input.user_id).await?;
        tx.commit().await?;
        Ok(is_new_client)
    }

    /// 只保留该用户最近 [`MAX_PER_USER`] 条；单用户行数很小，NOT IN 子查询足够。
    async fn prune(conn: &mut sqlx::SqliteConnection, user_id: &str) -> anyhow::Result<u64> {
        let res = sqlx::query(
            "DELETE FROM subscription_fetches
             WHERE user_id = ?
               AND rowid NOT IN (
                   SELECT rowid FROM subscription_fetches
                   WHERE user_id = ?
                   ORDER BY fetched_at DESC, rowid DESC
                   LIMIT ?
               )",
        )
        .bind(user_id)
        .bind(user_id)
        .bind(MAX_PER_USER)
        .execute(conn)
        .await?;
        Ok(res.rows_affected())
    }

    /// 某用户的拉取记录，最新在前；`limit` 由调用方夹在 1..=[`MAX_PER_USER`]。
    ///
    /// `is_new_client` 直接读迁移 0072 写入时定值的列，不再按当前历史反推：
    /// 首次记录被裁剪后，剩余记录的徽章不会重新变成「首次」。
    pub async fn list_for_user(
        pool: &SqlitePool,
        user_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<SubscriptionFetch>> {
        let limit = limit.clamp(1, MAX_PER_USER);
        Ok(sqlx::query_as::<_, SubscriptionFetch>(
            "SELECT id, user_id, short_code, ip, user_agent, client,
                    target, fetched_at, is_new_client
             FROM subscription_fetches
             WHERE user_id = ?
             ORDER BY fetched_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(user_id)
        .bind(limit)
        .fetch_all(pool)
        .await?)
    }

    /// 某用户在 `since`（含）之后的拉取记录，按时间正序。
    ///
    /// 供订阅泄露启发式在最近 24 小时内做窗口聚合。行数本身已被
    /// [`MAX_PER_USER`] 限制，这里再兜一层 `LIMIT`，避免异常数据把响应撑大。
    /// 兜底时必须保留**最近**的这么多行：先按时间倒序取上限，再翻转成正序，
    /// 否则异常数据会让启发式只看到最旧的一段、漏掉最新的爬虫 / 多 IP 记录。
    pub async fn list_since(
        pool: &SqlitePool,
        user_id: &str,
        since: i64,
    ) -> anyhow::Result<Vec<SubscriptionFetch>> {
        let mut rows = sqlx::query_as::<_, SubscriptionFetch>(
            "SELECT id, user_id, short_code, ip, user_agent, client,
                    target, fetched_at, is_new_client
             FROM subscription_fetches
             WHERE user_id = ? AND fetched_at >= ?
             ORDER BY fetched_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(user_id)
        .bind(since)
        .bind(MAX_PER_USER)
        .fetch_all(pool)
        .await?;
        rows.reverse();
        Ok(rows)
    }

    /// 行数（裁剪测试用）。
    pub async fn count(pool: &SqlitePool, user_id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM subscription_fetches WHERE user_id = ?")
                .bind(user_id)
                .fetch_one(pool)
                .await?,
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> (SqlitePool, String, String) {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let pool = db.pool;
            let alice = crate::repo::users::create(
                &pool,
                crate::repo::users::NewUser {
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
            let bob = crate::repo::users::create(
                &pool,
                crate::repo::users::NewUser {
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
            (pool, alice.id, bob.id)
        }

        async fn record_with(
            pool: &SqlitePool,
            user_id: &str,
            client: &str,
            target: &str,
            ip: Option<&str>,
            user_agent: Option<&str>,
            at: i64,
        ) -> bool {
            record(
                pool,
                NewSubscriptionFetch {
                    user_id,
                    short_code: "code-1",
                    ip,
                    user_agent,
                    client,
                    target,
                    fetched_at: at,
                },
            )
            .await
            .unwrap()
        }

        async fn add(
            pool: &SqlitePool,
            user_id: &str,
            client: &str,
            target: &str,
            at: i64,
        ) -> bool {
            record_with(
                pool,
                user_id,
                client,
                target,
                Some("203.0.113.7"),
                Some("clash-verge/1.7"),
                at,
            )
            .await
        }

        #[tokio::test]
        async fn first_client_is_new_and_repeats_are_not() {
            let (pool, alice, _bob) = setup().await;
            assert!(add(&pool, &alice, "clash", "clash", 100).await);
            assert!(!add(&pool, &alice, "clash", "clash", 1_000).await);
            assert!(add(&pool, &alice, "singbox", "singbox", 1_001).await);

            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 3);
            let flags: Vec<bool> = items.iter().map(|item| item.is_new_client).collect();
            assert_eq!(
                flags,
                vec![true, false, true],
                "最新在前：1001 singbox 首次、1000 clash 重复、100 clash 首次"
            );
            assert_eq!(items[0].target, "singbox");
            assert_eq!(items[0].short_code, "code-1");
            assert_eq!(items[0].ip.as_deref(), Some("203.0.113.7"));
        }

        /// 60 秒（含）内的重复拉取只更新已有行：不新增、不重置首次徽章。
        #[tokio::test]
        async fn repeat_fetch_within_60_seconds_updates_the_same_row() {
            let (pool, alice, _bob) = setup().await;
            assert!(
                record_with(
                    &pool,
                    &alice,
                    "clash",
                    "clash",
                    Some("203.0.113.7"),
                    Some("clash-verge/1.7"),
                    1_000,
                )
                .await
            );
            assert!(
                !record_with(
                    &pool,
                    &alice,
                    "clash",
                    "singbox",
                    Some("203.0.113.7"),
                    Some("mihomo/1.19"),
                    1_060,
                )
                .await,
                "窗口内的重复拉取恒为 false"
            );

            assert_eq!(count(&pool, &alice).await.unwrap(), 1);
            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].fetched_at, 1_060, "fetched_at 更新为最近一次");
            assert_eq!(items[0].target, "singbox", "target 跟随最近一次渲染");
            assert_eq!(items[0].user_agent.as_deref(), Some("mihomo/1.19"));
            assert!(
                items[0].is_new_client,
                "更新路径不改写入时定值：这一行仍是该 client 的首次"
            );
        }

        /// 第 61 秒起新增一行；旧行徽章保持首次，新行徽章为 false。
        #[tokio::test]
        async fn repeat_fetch_after_the_window_inserts_a_new_row() {
            let (pool, alice, _bob) = setup().await;
            assert!(add(&pool, &alice, "clash", "clash", 1_000).await);
            assert!(!add(&pool, &alice, "clash", "clash", 1_061).await);

            assert_eq!(count(&pool, &alice).await.unwrap(), 2);
            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 2);
            assert_eq!(items[0].fetched_at, 1_061);
            assert!(!items[0].is_new_client, "第二次出现的 clash 不是首次");
            assert!(items[1].is_new_client, "首次那条保持为首次");
        }

        /// 不同 IP 各记一条（但同一 client 只有第一条是首次）。
        #[tokio::test]
        async fn different_ip_is_not_deduplicated() {
            let (pool, alice, _bob) = setup().await;
            assert!(
                record_with(
                    &pool,
                    &alice,
                    "clash",
                    "clash",
                    Some("203.0.113.7"),
                    Some("clash-verge/1.7"),
                    1_000,
                )
                .await
            );
            assert!(
                !record_with(
                    &pool,
                    &alice,
                    "clash",
                    "clash",
                    Some("198.51.100.9"),
                    Some("clash-verge/1.7"),
                    1_001,
                )
                .await
            );

            assert_eq!(count(&pool, &alice).await.unwrap(), 2);
            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items[0].ip.as_deref(), Some("198.51.100.9"));
            assert!(!items[0].is_new_client);
            assert_eq!(items[1].ip.as_deref(), Some("203.0.113.7"));
            assert!(items[1].is_new_client);
        }

        /// 不同 client 各记一条，且各自的第一条都是首次。
        #[tokio::test]
        async fn different_client_is_not_deduplicated() {
            let (pool, alice, _bob) = setup().await;
            assert!(add(&pool, &alice, "clash", "clash", 1_000).await);
            assert!(add(&pool, &alice, "singbox", "singbox", 1_001).await);

            assert_eq!(count(&pool, &alice).await.unwrap(), 2);
            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            let flags: Vec<bool> = items.iter().map(|item| item.is_new_client).collect();
            assert_eq!(flags, vec![true, true]);
        }

        /// 未知 IP（NULL）也按 `(user, client, ip)` 去重，不会因为 NULL 比较漏掉。
        #[tokio::test]
        async fn unknown_ip_is_deduplicated_too() {
            let (pool, alice, _bob) = setup().await;
            assert!(record_with(&pool, &alice, "other", "clash", None, None, 1_000).await);
            assert!(
                !record_with(&pool, &alice, "other", "clash", None, None, 1_010).await,
                "NULL IP 的重复拉取仍应更新同一行"
            );
            assert_eq!(count(&pool, &alice).await.unwrap(), 1);
        }

        /// 裁剪后徽章不漂移：首次那条（is_new_client = 1）被裁掉后，剩下同
        /// client 的行仍然是写入时的 false，不会重新变成「首次」。
        #[tokio::test]
        async fn pruned_first_row_does_not_flip_remaining_badges() {
            let (pool, alice, _bob) = setup().await;
            for index in 0..205_i64 {
                // 间隔 61 秒，避开 60 秒去重窗口，确保每次都是一行。
                add(&pool, &alice, "clash", "clash", index * 61).await;
            }
            assert_eq!(count(&pool, &alice).await.unwrap(), MAX_PER_USER);
            let items = list_for_user(&pool, &alice, MAX_PER_USER).await.unwrap();
            assert_eq!(items.first().unwrap().fetched_at, 204 * 61);
            assert_eq!(
                items.last().unwrap().fetched_at,
                5 * 61,
                "最早的 5 条被裁掉"
            );
            assert!(
                items.iter().all(|item| !item.is_new_client),
                "首次那条已被裁剪，剩余行必须保持 false，不能重新变成首次"
            );
        }

        /// 并发两次写入只能产生一条首次记录（两个连接同时开始事务）。
        #[tokio::test]
        async fn concurrent_records_mark_only_one_first_fetch() {
            let (pool, alice, _bob) = setup().await;
            let (first, second) = tokio::join!(
                add(&pool, &alice, "clash", "clash", 1_000),
                add(&pool, &alice, "clash", "clash", 1_000),
            );
            assert!(
                first ^ second,
                "并发写入必须恰好一个拿到首次：{first} / {second}"
            );
            assert_eq!(
                count(&pool, &alice).await.unwrap(),
                1,
                "窗口内的并发重复拉取只能有一行"
            );
            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 1);
            assert!(items[0].is_new_client);
        }

        /// 24h 启发式用的正序查询：只取 `since`（含）之后、只看本人。
        #[tokio::test]
        async fn list_since_is_ordered_scoped_and_inclusive() {
            let (pool, alice, bob) = setup().await;
            add(&pool, &alice, "clash", "clash", 1_000).await;
            add(&pool, &alice, "clash", "clash", 2_000).await;
            add(&pool, &alice, "clash", "clash", 3_000).await;
            add(&pool, &bob, "browser", "uri", 3_000).await;

            let items = list_since(&pool, &alice, 2_000).await.unwrap();
            let times: Vec<i64> = items.iter().map(|item| item.fetched_at).collect();
            assert_eq!(times, vec![2_000, 3_000], "since 含边界且按时间正序");
            assert!(
                items.iter().all(|item| item.user_id == alice),
                "不能返回别人的拉取记录"
            );
        }

        /// 异常数据超过每用户上限时，兜底 LIMIT 必须保留**最近**的行；
        /// 只保留最早的 200 行会让启发式漏掉刚发生的爬虫 / 多 IP 拉取。
        #[tokio::test]
        async fn list_since_keeps_the_newest_rows_when_history_exceeds_the_cap() {
            let (pool, alice, _bob) = setup().await;
            for index in 0..(MAX_PER_USER + 5) {
                sqlx::query(
                    "INSERT INTO subscription_fetches
                        (id, user_id, short_code, ip, user_agent, client, target,
                         fetched_at, is_new_client)
                     VALUES (?, ?, 'code-1', NULL, NULL, 'clash', 'clash', ?, 0)",
                )
                .bind(format!("row-{index}"))
                .bind(&alice)
                .bind(1_000 + index)
                .execute(&pool)
                .await
                .unwrap();
            }

            let items = list_since(&pool, &alice, 0).await.unwrap();
            assert_eq!(items.len() as i64, MAX_PER_USER);
            assert_eq!(
                items.first().unwrap().fetched_at,
                1_000 + 5,
                "最早的 5 行应被上限挤掉"
            );
            assert_eq!(
                items.last().unwrap().fetched_at,
                1_000 + MAX_PER_USER + 4,
                "最新一行必须保留"
            );
            assert!(
                items
                    .windows(2)
                    .all(|pair| pair[0].fetched_at <= pair[1].fetched_at),
                "结果仍须按时间正序"
            );
        }

        #[tokio::test]
        async fn list_is_scoped_to_one_user() {
            let (pool, alice, bob) = setup().await;
            add(&pool, &alice, "clash", "clash", 1).await;
            add(&pool, &bob, "browser", "uri", 2).await;

            let items = list_for_user(&pool, &alice, 10).await.unwrap();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].user_id, alice, "不能返回别人的记录");
        }
    }
}

/// 作用域化 API Token（迁移 0054）。
///
/// 与 Agent token / 会话 token 一致：库里只存 SHA-256 哈希，明文只在创建时
/// 由 [`create`] 返回一次。查询/认证都按哈希比对，任何列表接口都不会带回明文。
pub mod api_tokens {
    use super::*;
    use crate::models::ApiToken;

    /// 明文前缀；鉴权侧只接受带这个前缀的 Bearer。
    pub const PREFIX: &str = "pwt_";
    /// 只读 scope：仅允许 GET/HEAD/OPTIONS。
    pub const SCOPE_READ: &str = "read";
    /// 管理员 scope：等同管理员会话。
    pub const SCOPE_ADMIN: &str = "admin";
    /// 名称长度上限（与设置页其它名称字段一致的小上限）。
    pub const MAX_NAME_CHARS: usize = 64;

    /// 生成明文：`pwt_` + 两个 UUIDv4 的十六进制（64 字符），足够长且无需 rand。
    pub fn generate_plaintext() -> String {
        format!(
            "{PREFIX}{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        )
    }

    /// 落库哈希：SHA-256 十六进制，与 Agent token / 会话 token 同一种方式。
    pub fn hash_token(token: &str) -> String {
        crate::password::sha256_hex(token)
    }

    /// 创建 token；返回 `(行, 明文)`。明文只在这里出现，调用方必须只返回一次。
    ///
    /// 这个入口不绑定属主，仅供迁移前兼容场景与测试创建「无属主旧 token」；
    /// 生产路径必须走 [`create_owned`]，否则改密/停用/删除时无法按属主吊销。
    pub async fn create(
        pool: &SqlitePool,
        name: &str,
        scope: &str,
        expires_at: Option<i64>,
    ) -> anyhow::Result<(ApiToken, String)> {
        create_owned(pool, name, scope, expires_at, None).await
    }

    /// 创建 token 并绑定创建者（`owner_user_id = None` 只会出现在兼容旧行为时）；
    /// 返回 `(行, 明文)`。明文只在这里出现，调用方必须只返回一次。
    pub async fn create_owned(
        pool: &SqlitePool,
        name: &str,
        scope: &str,
        expires_at: Option<i64>,
        owner_user_id: Option<&str>,
    ) -> anyhow::Result<(ApiToken, String)> {
        let plaintext = generate_plaintext();
        let token_hash = hash_token(&plaintext);
        let id = Uuid::new_v4().to_string();
        let ts = now();
        sqlx::query(
            "INSERT INTO api_tokens
                 (id, name, token_hash, scope, owner_user_id,
                  created_at, last_used_at, expires_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)",
        )
        .bind(&id)
        .bind(name)
        .bind(&token_hash)
        .bind(scope)
        .bind(owner_user_id)
        .bind(ts)
        .bind(expires_at)
        .execute(pool)
        .await?;

        let row = get(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("api_tokens 写入后读取失败：{id}"))?;
        Ok((row, plaintext))
    }

    /// 管理端列表：包含已吊销/已过期的行，按创建时间倒序（最新在前）。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<ApiToken>> {
        Ok(sqlx::query_as::<_, ApiToken>(
            "SELECT id, name, token_hash, scope, owner_user_id,
                    created_at, last_used_at, expires_at, revoked_at
             FROM api_tokens
             ORDER BY created_at DESC, rowid DESC",
        )
        .fetch_all(pool)
        .await?)
    }

    pub async fn get(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<ApiToken>> {
        Ok(sqlx::query_as::<_, ApiToken>(
            "SELECT id, name, token_hash, scope, owner_user_id,
                    created_at, last_used_at, expires_at, revoked_at
             FROM api_tokens WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?)
    }

    /// 鉴权：只返回「未吊销、未过期，且属主存在并处于 active」的 token。
    ///
    /// 无属主旧 token（`owner_user_id IS NULL`）保持兼容，不受属主状态影响；
    /// 有属主的 token 一旦属主被删或停用就返回 `None`（路由层映射为 401），
    /// 作为「吊销写库」之外的第二道校验。
    ///
    /// `now` 由 SQLite 绑定为参数，方便测试用固定时间戳构造过期/未过期。
    pub async fn find_active_by_token(
        pool: &SqlitePool,
        token: &str,
        at: i64,
    ) -> anyhow::Result<Option<ApiToken>> {
        let hash = hash_token(token);
        Ok(sqlx::query_as::<_, ApiToken>(
            "SELECT t.id, t.name, t.token_hash, t.scope, t.owner_user_id,
                    t.created_at, t.last_used_at, t.expires_at, t.revoked_at
             FROM api_tokens t
             LEFT JOIN users u ON u.id = t.owner_user_id
             WHERE t.token_hash = ?
               AND t.revoked_at IS NULL
               AND (t.expires_at IS NULL OR t.expires_at > ?)
               AND (
                   t.owner_user_id IS NULL
                   OR (
                       u.id IS NOT NULL
                       AND u.status = 'active'
                       AND (t.scope <> 'admin' OR u.role = 'admin')
                   )
               )",
        )
        .bind(hash)
        .bind(at)
        .fetch_optional(pool)
        .await?)
    }

    /// 吊销：幂等（已吊销的行不重复写 `revoked_at`）。
    /// 返回是否真的从「生效」变成了「吊销」。
    pub async fn revoke(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res =
            sqlx::query("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
                .bind(now())
                .bind(id)
                .execute(pool)
                .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 吊销**所有无属主旧 token**（`owner_user_id IS NULL`，含 read / admin）。
    ///
    /// 两处使用：管理端显式「批量吊销无属主 token」，以及管理员改密 / 停用 /
    /// 删除 / 降级时的保守兜底。这些 token 无法归属到账号，任何管理员凭据
    /// 生命周期变化都可能意味着旧凭据已外泄，因此全部吊销、不再区分 scope；
    /// 有属主的其它用户 token 不受影响。幂等：已吊销的行不重复写 `revoked_at`。
    pub async fn revoke_all_unowned(pool: &SqlitePool) -> anyhow::Result<u64> {
        let mut conn = pool.acquire().await?;
        revoke_all_unowned_in(&mut conn, now()).await
    }

    /// 事务内版本：吊销所有无属主旧 token（含 read / admin）。
    pub(crate) async fn revoke_all_unowned_in(
        conn: &mut sqlx::SqliteConnection,
        at: i64,
    ) -> anyhow::Result<u64> {
        let res = sqlx::query(
            "UPDATE api_tokens SET revoked_at = ?
             WHERE owner_user_id IS NULL AND revoked_at IS NULL",
        )
        .bind(at)
        .execute(&mut *conn)
        .await?;
        Ok(res.rows_affected())
    }

    /// 吊销某个用户名下的全部未吊销 token（改密 / 停用 / 删除账号时调用）。
    ///
    /// 只匹配 `owner_user_id = ?`，因此不会误伤其它用户或无属主旧 token。
    pub async fn revoke_all_for_owner(
        pool: &SqlitePool,
        owner_user_id: &str,
    ) -> anyhow::Result<u64> {
        let mut conn = pool.acquire().await?;
        revoke_all_for_owner_in(&mut conn, owner_user_id, now()).await
    }

    /// 事务内版本：供用户改密/停用/删除的同一事务调用。
    pub(crate) async fn revoke_all_for_owner_in(
        conn: &mut sqlx::SqliteConnection,
        owner_user_id: &str,
        at: i64,
    ) -> anyhow::Result<u64> {
        let res = sqlx::query(
            "UPDATE api_tokens SET revoked_at = ?
             WHERE owner_user_id = ? AND revoked_at IS NULL",
        )
        .bind(at)
        .bind(owner_user_id)
        .execute(&mut *conn)
        .await?;
        Ok(res.rows_affected())
    }

    /// 只吊销某个用户名下 `admin` scope 的未吊销 token。
    ///
    /// 用于管理员降级：普通 token 保留，admin token 立即失效；已吊销的记录
    /// 不会因为重新升回管理员而复活。
    pub(crate) async fn revoke_admin_for_owner_in(
        conn: &mut sqlx::SqliteConnection,
        owner_user_id: &str,
        at: i64,
    ) -> anyhow::Result<u64> {
        let res = sqlx::query(
            "UPDATE api_tokens SET revoked_at = ?
             WHERE owner_user_id = ? AND scope = 'admin' AND revoked_at IS NULL",
        )
        .bind(at)
        .bind(owner_user_id)
        .execute(&mut *conn)
        .await?;
        Ok(res.rows_affected())
    }

    /// 批量写 `last_used_at`：鉴权热路径只在内存里聚合，调度器定期把
    /// `(id, 时间戳)` 批量落库，避免每个请求都写一次库。
    pub async fn touch_many(pool: &SqlitePool, updates: &[(String, i64)]) -> anyhow::Result<()> {
        if updates.is_empty() {
            return Ok(());
        }
        let mut tx = WriteTx::begin(pool).await?;
        for (id, at) in updates {
            sqlx::query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
                .bind(at)
                .bind(id)
                .execute(tx.conn())
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// token 总行数（测试用）。
    pub async fn count(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM api_tokens")
            .fetch_one(pool)
            .await?)
    }
}

pub mod servers {
    use sqlx::QueryBuilder;

    use super::*;

    /// Agent 心跳里与本项目相关的健康指标。
    #[derive(Debug, Clone, Default)]
    pub struct HealthSnapshot {
        /// CPU 架构（`x86_64` / `aarch64`）；空串 = 旧 Agent 没上报。
        pub arch: String,
        /// Agent 编译进去的线协议版本；`None` / `Some(0)` = 旧 Agent 未上报。
        ///
        /// 落库时只有 `> 0` 才覆盖：旧 Agent 的心跳不能让一台曾经由新 Agent
        /// 上报过的服务器退回「未知」，否则已保存的仅 UDP 规则会被误判。
        pub protocol_version: Option<i64>,
        pub xray_running: bool,
        pub nginx_running: bool,
        pub load1: f64,
        /// Agent 上报的 CPU 使用率（0–100）；`None` = 旧 Agent / macOS /
        /// 首次采样 / 读取失败。落库前由
        /// [`crate::telemetry::cpu_percent_for_storage`] 去掉越界与 NaN。
        pub cpu_percent: Option<f64>,
        /// Agent 上报的 TCP ESTABLISHED 连接数；`None` = 旧 Agent / 非 Linux /
        /// 读取失败。**`None` 写 NULL，与 `cpu_percent` 语义一致**：不回填旧值，
        /// 避免把「这一轮没有数据」显示成「连接数没有变化」。`Some(0)` 是真实读数。
        pub conn_count: Option<i64>,
        /// Agent 上报的进程/线程调度实体总数（`/proc/loadavg` 第 4 列
        /// `running/total` 的 total）；NULL 语义同上。
        pub process_count: Option<i64>,
        pub mem_used: i64,
        pub mem_total: i64,
        pub disk_used: i64,
        pub disk_total: i64,
        pub uptime_secs: i64,
        /// Agent 测得并缓存的 TCP 握手 RTT（毫秒）；None = 本轮没有有效结果。
        pub latency_ms: Option<i64>,
        /// `/etc/os-release` 的 NAME；None = 旧 Agent 或读不到。
        pub os_name: Option<String>,
        /// `/etc/os-release` 的 VERSION_ID；None = 旧 Agent 或读不到。
        pub os_version: Option<String>,
        /// 虚拟化类型（kvm / vmware / ...）；None = 裸机或读不到。
        pub virt: Option<String>,
        /// realm 引擎是否可用；None = 旧 Agent 未上报（保持 NULL）。
        pub realm_available: Option<bool>,
        /// realm 是否带 transport feature；None = 旧 Agent 未上报 / 无法判定。
        pub realm_transport: Option<bool>,
        /// nftables 引擎是否可用；None = 旧 Agent 未上报。
        pub nftables_available: Option<bool>,
        /// P16 隧道引擎是否可用；None = 旧 Agent 未上报（按不支持处理）。
        pub tunnel_available: Option<bool>,
        /// 最近一次心跳上报的网卡列表（JSON 数组文本）；`[]` = 上报过但没有网卡。
        pub interfaces_json: String,
        /// 本心跳是否来自支持网卡上报的新 Agent；旧 Agent = false，
        /// 此时不覆盖已有的网卡列表与 `interfaces_reported_at`。
        pub interfaces_reported: bool,
    }

    /// 返回 (服务器, 明文配对 token)。token 只在创建时可见一次。
    pub async fn create(
        pool: &SqlitePool,
        name: &str,
        address: &str,
        xray_mode: &str,
    ) -> anyhow::Result<(Server, String)> {
        create_with_country(pool, name, address, xray_mode, None).await
    }

    /// 同 [`create`]，但允许在创建时直接填写国家/地区代码。
    pub async fn create_with_country(
        pool: &SqlitePool,
        name: &str,
        address: &str,
        xray_mode: &str,
        country_code: Option<&str>,
    ) -> anyhow::Result<(Server, String)> {
        create_with_country_and_group(pool, name, address, xray_mode, country_code, None).await
    }

    /// 同 [`create_with_country`]，但允许在创建时直接填写分组名。
    pub async fn create_with_country_and_group(
        pool: &SqlitePool,
        name: &str,
        address: &str,
        xray_mode: &str,
        country_code: Option<&str>,
        group_name: Option<&str>,
    ) -> anyhow::Result<(Server, String)> {
        let token = new_token();
        let token_hash = crate::password::sha256_hex(&token);
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO servers
                (id, name, address, token_hash, xray_mode, country_code, group_name, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(name)
        .bind(address)
        .bind(&token_hash)
        .bind(xray_mode)
        .bind(country_code)
        .bind(group_name)
        .bind(now())
        .execute(pool)
        .await?;
        let server = find_by_id(pool, &id).await?;
        Ok((server, token))
    }

    /// 生成一台服务器的连接令牌（64 位十六进制，仅创建 / 重置时返回明文）。
    fn new_token() -> String {
        format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
    }

    /// 重置连接令牌：写入新哈希并返回 `(服务器, 新明文 token)`。
    ///
    /// 旧 token 因哈希被覆盖而立即失效；服务器不存在返回 `None`。
    pub async fn rotate_token(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<(Server, String)>> {
        let token = new_token();
        let token_hash = crate::password::sha256_hex(&token);
        let affected = sqlx::query("UPDATE servers SET token_hash = ? WHERE id = ?")
            .bind(&token_hash)
            .bind(id)
            .execute(pool)
            .await?
            .rows_affected();
        if affected == 0 {
            return Ok(None);
        }
        let server = find_by_id(pool, id).await?;
        Ok(Some((server, token)))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Server> {
        Ok(
            sqlx::query_as::<_, Server>("SELECT * FROM servers WHERE id = ?")
                .bind(id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 按 id 查服务器；不存在返回 `None`（不把 `RowNotFound` 当内部错误）。
    pub async fn find_by_id_opt(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Server>> {
        Ok(
            sqlx::query_as::<_, Server>("SELECT * FROM servers WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 该服务器行是否仍然存在。
    ///
    /// 删除服务器会先删行、再断开旧 Agent 连接；旧连接退出时用它区分
    /// 「真的离线」与「已经被管理员删除」，后者不该再发离线告警。
    pub async fn exists(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM servers WHERE id = ?")
            .bind(id)
            .fetch_one(pool)
            .await?;
        Ok(count > 0)
    }

    pub async fn find_by_token(pool: &SqlitePool, token: &str) -> anyhow::Result<Option<Server>> {
        let hash = crate::password::sha256_hex(token);
        Ok(
            sqlx::query_as::<_, Server>("SELECT * FROM servers WHERE token_hash = ?")
                .bind(hash)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 改名 / 改地址 / 改 xray 模式 / 开关 Agent 升级；其他字段一律不动。
    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        name: Option<&str>,
        address: Option<&str>,
        xray_mode: Option<&str>,
        allow_agent_upgrade: Option<bool>,
    ) -> anyhow::Result<Option<Server>> {
        sqlx::query(
            "UPDATE servers SET
                name = COALESCE(?, name),
                address = COALESCE(?, address),
                xray_mode = COALESCE(?, xray_mode),
                allow_agent_upgrade = COALESCE(?, allow_agent_upgrade)
             WHERE id = ?",
        )
        .bind(name)
        .bind(address)
        .bind(xray_mode)
        .bind(allow_agent_upgrade)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(
            sqlx::query_as::<_, Server>("SELECT * FROM servers WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 设置（或清空）国家/地区代码。`None` = 清空为 NULL，与「没传」区分开。
    pub async fn set_country_code(
        pool: &SqlitePool,
        id: &str,
        country_code: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET country_code = ? WHERE id = ?")
            .bind(country_code)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 设置（或清空）服务器分组。`None` = 清空为 NULL，与「没传」区分开。
    pub async fn set_group_name(
        pool: &SqlitePool,
        id: &str,
        group_name: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET group_name = ? WHERE id = ?")
            .bind(group_name)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 设置单台服务器是否出现在公开状态页（迁移 0064）。
    ///
    /// 该列 `NOT NULL`：调用方必须给出明确的 true / false，没有「清空」语义。
    pub async fn set_public_visible(
        pool: &SqlitePool,
        id: &str,
        public_visible: bool,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET public_visible = ? WHERE id = ?")
            .bind(public_visible)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 用白名单整体替换公开可见集合：`ids` 里的设为可见，其余全部隐藏。
    ///
    /// 单事务两条 UPDATE，避免中间态（先全藏、再逐个放开）被公开页读到；
    /// `ids` 为空时就是「全部隐藏」。返回事务提交后的 `(visible, hidden)`
    /// 实际计数，而不是 `ids.len()`——并发删除服务器时以库里的结果为准。
    ///
    /// 未知 id 由调用方先校验：本函数只落库，不做半成功。
    pub async fn replace_public_visible(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<(i64, i64)> {
        let mut tx = pool.begin().await?;
        sqlx::query("UPDATE servers SET public_visible = 0")
            .execute(&mut *tx)
            .await?;
        if !ids.is_empty() {
            let mut builder =
                QueryBuilder::new("UPDATE servers SET public_visible = 1 WHERE id IN (");
            let mut separated = builder.separated(", ");
            for id in ids {
                separated.push_bind(id.clone());
            }
            separated.push_unseparated(")");
            builder.build().execute(&mut *tx).await?;
        }
        let visible: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM servers WHERE public_visible = 1")
                .fetch_one(&mut *tx)
                .await?;
        let hidden: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM servers WHERE public_visible = 0")
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok((visible, hidden))
    }

    /// 公开状态页白名单里的服务器数量（`public_visible = 1`）。
    ///
    /// 恢复预览只需要数量，不下发 id 列表：恢复后的白名单经常与当前不同，
    /// 但把一长串 id 塞进响应既难读、也没必要暴露。
    pub async fn public_visible_count(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM servers WHERE public_visible = 1")
                .fetch_one(pool)
                .await?,
        )
    }

    /// 按列更新「费用与到期」六列（迁移 0061 / 0067）。
    ///
    /// 每个参数是三态：[`Patch::Missing`] = 不改；[`Patch::Null`] = 清空为 NULL；
    /// [`Patch::Value`] = 写入该值。SQL 用 `CASE WHEN ? THEN ? ELSE col END` 逐列
    /// 写入，**只碰调用方声明改动的列**。
    ///
    /// `billing_cycle_count` / `billing_cycle_unit` / `billing_cycle` 是**一组**：
    /// 前两列是事实来源，最后一列是迁移 0067 保留的派生镜像。调用方改动其中
    /// 任意一列时都应把三列一起写，否则会留下「新列说 3 个月、旧列说 monthly」
    /// 的不一致行。
    ///
    /// 这是并发正确性的关键：PATCH 的「读快照 → 合并 → 校验」只用于校验，
    /// 不能拿合并后的整份快照覆盖所有列，否则两个并发的部分更新会互相抹掉，
    /// 且本次没有修改的存量脏值会被顺带清成 NULL。
    ///
    /// 仓储层不重复校验：写路径先经 [`crate::billing::BillingMeta::validated`]，
    /// 读路径由 [`crate::billing::BillingMeta::from_server`] 容错；这里保持与
    /// `set_country_code` 一致的「只落库」职责，也方便测试直接写入非法存量值。
    #[allow(clippy::too_many_arguments)]
    pub async fn set_billing(
        pool: &SqlitePool,
        id: &str,
        paid_until: Patch<Option<&str>>,
        price_cents: Patch<Option<i64>>,
        currency: Patch<Option<&str>>,
        billing_cycle_count: Patch<Option<i64>>,
        billing_cycle_unit: Patch<Option<&str>>,
        billing_cycle: Patch<Option<&str>>,
    ) -> anyhow::Result<()> {
        let paid_until_set = paid_until.is_set();
        let price_cents_set = price_cents.is_set();
        let currency_set = currency.is_set();
        let billing_cycle_count_set = billing_cycle_count.is_set();
        let billing_cycle_unit_set = billing_cycle_unit.is_set();
        let billing_cycle_set = billing_cycle.is_set();
        sqlx::query(
            "UPDATE servers SET
                paid_until = CASE WHEN ? THEN ? ELSE paid_until END,
                price_cents = CASE WHEN ? THEN ? ELSE price_cents END,
                currency = CASE WHEN ? THEN ? ELSE currency END,
                billing_cycle_count = CASE WHEN ? THEN ? ELSE billing_cycle_count END,
                billing_cycle_unit = CASE WHEN ? THEN ? ELSE billing_cycle_unit END,
                billing_cycle = CASE WHEN ? THEN ? ELSE billing_cycle END
              WHERE id = ?",
        )
        .bind(paid_until_set)
        .bind(paid_until.value().flatten())
        .bind(price_cents_set)
        .bind(price_cents.value().flatten())
        .bind(currency_set)
        .bind(currency.value().flatten())
        .bind(billing_cycle_count_set)
        .bind(billing_cycle_count.value().flatten())
        .bind(billing_cycle_unit_set)
        .bind(billing_cycle_unit.value().flatten())
        .bind(billing_cycle_set)
        .bind(billing_cycle.value().flatten())
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 覆盖允许端口策略。`allow_json` 必须是规范化后的 JSON 数组文本
    /// （升序、去重；见 `crate::port_policy::PortPolicy::allow_json`）。
    pub async fn set_port_policy(
        pool: &SqlitePool,
        id: &str,
        port_start: Option<i64>,
        port_end: Option<i64>,
        allow_json: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE servers
                SET port_start = ?, port_end = ?, port_allow_json = ?
              WHERE id = ?",
        )
        .bind(port_start)
        .bind(port_end)
        .bind(allow_json)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 设置（或清空）跳间寻址用的内网地址。`None` = 清空。
    pub async fn set_internal_address(
        pool: &SqlitePool,
        id: &str,
        internal_address: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET internal_address = ? WHERE id = ?")
            .bind(internal_address)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 设置（或清空）限定出入流量的网卡名。`None` = 不限制。
    pub async fn set_nic_name(
        pool: &SqlitePool,
        id: &str,
        nic_name: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET nic_name = ? WHERE id = ?")
            .bind(nic_name)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 设置（或清空）期望的 Agent 版本。`None` = 不升级。
    pub async fn set_agent_target_version(
        pool: &SqlitePool,
        id: &str,
        version: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET agent_target_version = ? WHERE id = ?")
            .bind(version)
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 删除服务器；nodes 由外键级联清理。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let affected = sqlx::query("DELETE FROM servers WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?
            .rows_affected();
        Ok(affected > 0)
    }

    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<Server>> {
        Ok(
            // 第二排序键 id 保证创建时间相同的服务器也有稳定顺序：前端按这个
            // 顺序切页（server-health 的 id 列表来自 /servers），没有 tiebreak
            // 时不同查询可能返回不同顺序，导致分页重复 / 漏行。
            sqlx::query_as::<_, Server>("SELECT * FROM servers ORDER BY created_at DESC, id ASC")
                .fetch_all(pool)
                .await?,
        )
    }

    /// 每台服务器的最近一次 `ApplyResult` 状态：`(server_id, apply_status)`。
    ///
    /// 订阅渲染用它把「应用失败 / 部分成功」的服务器上的节点过滤掉，避免用户
    /// 拿到订阅里存在、服务器却没监听的假节点。只取两列，不读整行服务器。
    pub async fn list_apply_states(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<(String, Option<String>)>> {
        Ok(
            sqlx::query_as::<_, (String, Option<String>)>("SELECT id, apply_status FROM servers")
                .fetch_all(pool)
                .await?,
        )
    }

    /// 当前 `status = 'online'` 的服务器。
    ///
    /// 异常检测只对在线机器跑：离线采样可能停在掉线前的最后一帧，拿它判断
    /// 会把已经断开的服务器误报成「CPU 持续过高 / 连接暴涨」。
    pub async fn list_online(pool: &SqlitePool) -> anyhow::Result<Vec<Server>> {
        Ok(sqlx::query_as::<_, Server>(
            "SELECT * FROM servers WHERE status = 'online' ORDER BY created_at DESC, id ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 公开实时速率源的 id 集合：`public_visible = 1 AND status = 'online'`。
    ///
    /// 只取 id，不读整行：公开 WebSocket 的可见集合最多 5 秒查一次，
    /// 但没必要把健康字段 / token_hash 一起搬进内存。过滤条件与公开 HTTP
    /// 列表保持一致；隐藏或离线的服务器绝不能出现在实时 payload 里。
    pub async fn list_public_online_ids(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT id FROM servers WHERE public_visible = 1 AND status = 'online' ORDER BY id ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 这批服务器 id 里哪些不存在；套餐自助转发白名单校验用。
    ///
    /// 外键会在写入时报错，但业务层需要的是「400 + 中文提示」，所以先查一次。
    pub async fn missing_ids(pool: &SqlitePool, ids: &[String]) -> anyhow::Result<Vec<String>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::new("SELECT id FROM servers WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let found: Vec<String> = builder.build_query_scalar().fetch_all(pool).await?;
        let found: std::collections::HashSet<&str> = found.iter().map(String::as_str).collect();
        Ok(ids
            .iter()
            .filter(|id| !found.contains(id.as_str()))
            .cloned()
            .collect())
    }

    /// 列表页专用：服务器 + 每台的节点统计。
    ///
    /// 一次 `GROUP BY` 查完：`node_count` / `node_enabled_count` 用条件聚合，
    /// `GROUP_CONCAT(protocol)` 只把每个节点的协议名拼起来（在 Rust 里计数排序）。
    /// 不按服务器逐台回表，服务器数量增长时仍是固定一次查询。
    pub async fn list_with_node_stats(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<ServerWithNodeStats>> {
        Ok(sqlx::query_as::<_, ServerWithNodeStats>(
            "SELECT s.*,
                    COUNT(n.id) AS node_count,
                    COUNT(CASE WHEN n.enabled = 1 THEN 1 END) AS node_enabled_count,
                    COALESCE(GROUP_CONCAT(n.protocol, ','), '') AS node_protocols_raw
             FROM servers s
             LEFT JOIN nodes n ON n.server_id = s.id
             GROUP BY s.id
             ORDER BY s.created_at DESC, s.id ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 有启用节点的服务器：只有这些服务器的下发配置里可能出现用户 client。
    ///
    /// 断流标记用它决定「这次不可用要通知哪些服务器」，顺序稳定（创建时间）。
    pub async fn list_ids_with_enabled_nodes(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT s.id
             FROM servers s
             JOIN nodes n ON n.server_id = s.id
             WHERE n.enabled = 1
             ORDER BY s.created_at ASC, s.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 需要收敛期望态的服务器：有启用节点，**或有启用中的成员自助转发/链**。
    ///
    /// 断流/恢复的触发点（流量跨边界、续费、停用、5 分钟对账）都按这里返回的
    /// 集合标记脏。成员规则可能落在没有节点的服务器上；如果只取「有启用节点的
    /// 服务器」，一台只做端口转发的机器在 owner 资格变化后永远不会被 apply。
    pub async fn list_ids_with_desired_config(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT s.id
             FROM servers s
             WHERE EXISTS (SELECT 1 FROM nodes n
                           WHERE n.server_id = s.id AND n.enabled = 1)
                OR EXISTS (SELECT 1 FROM forwards f
                           WHERE f.server_id = s.id AND f.enabled = 1
                             AND f.owner_user_id IS NOT NULL)
                OR EXISTS (SELECT 1 FROM chain_groups g
                           JOIN chain_group_members m ON m.group_id = g.id
                           JOIN chains c ON c.id = g.chain_id
                           WHERE m.server_id = s.id AND c.enabled = 1
                             AND c.owner_user_id IS NOT NULL)
             ORDER BY s.created_at ASC, s.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 有**任何**启用中转发/链的服务器（不看 owner 资格、不限是否管理员）。
    ///
    /// 5 分钟 DNS pin 对账用它：管理员规则和成员规则的目标都可能在两次渲染
    /// 之间改解析，`list_ids_with_desired_config` 只看成员规则与节点，会漏掉
    /// 管理员独占的转发机器。EXISTS 保证一台服务器只返回一行，顺序稳定。
    pub async fn list_ids_with_enabled_forwards(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT s.id
             FROM servers s
             WHERE EXISTS (SELECT 1 FROM forwards f
                           WHERE f.server_id = s.id AND f.enabled = 1)
                OR EXISTS (SELECT 1 FROM chain_groups g
                           JOIN chain_group_members m ON m.group_id = g.id
                           JOIN chains c ON c.id = g.chain_id
                           WHERE m.server_id = s.id AND c.enabled = 1)
             ORDER BY s.created_at ASC, s.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    pub async fn mark_online(pool: &SqlitePool, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET status = 'online', last_seen_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 记录最近一次被接纳的 Agent 握手身份（协议 38，迁移 0094）。
    ///
    /// 只能在连接成功注册后调用：被拒绝的重复实例如调用会把当前连接的身份
    /// 覆盖掉。`hostname` 总是写；`instance_id` / `boot_id` 为 `None`（旧 Agent
    /// 缺字段）时用 COALESCE 保留库里已有的值，绝不清空。
    pub async fn update_agent_identity(
        pool: &SqlitePool,
        id: &str,
        hostname: &str,
        instance_id: Option<&str>,
        boot_id: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE servers SET
                agent_hostname = ?,
                agent_instance_id = COALESCE(?, agent_instance_id),
                agent_boot_id = COALESCE(?, agent_boot_id)
             WHERE id = ?",
        )
        .bind(hostname)
        .bind(instance_id)
        .bind(boot_id)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    pub async fn heartbeat(pool: &SqlitePool, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET last_seen_at = ?, status = 'online' WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 落库一次心跳：健康指标 + agent 版本。`last_seen_at` 由这里一并推进，
    /// 避免心跳和状态写入分成两次事务。
    pub async fn update_health(
        pool: &SqlitePool,
        id: &str,
        agent_version: &str,
        health: &HealthSnapshot,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE servers SET
                status = 'online',
                last_seen_at = ?,
                health_at = ?,
                agent_version = ?,
                arch = ?,
                protocol_version = CASE WHEN ? > 0 THEN ? ELSE protocol_version END,
                os_name = ?,
                os_version = ?,
                virt = ?,
                realm_available = ?,
                realm_transport = ?,
                nftables_available = ?,
                tunnel_available = ?,
                interfaces_json = CASE WHEN ? THEN ? ELSE interfaces_json END,
                interfaces_reported_at = CASE WHEN ? THEN ? ELSE interfaces_reported_at END,
                xray_running = ?,
                nginx_running = ?,
                load1 = ?,
                cpu_percent = ?,
                conn_count = ?,
                process_count = ?,
                mem_used = ?,
                mem_total = ?,
                disk_used = ?,
                disk_total = ?,
                uptime_secs = ?,
                latency_ms = ?
             WHERE id = ?",
        )
        .bind(now())
        .bind(now())
        .bind(agent_version)
        .bind(&health.arch)
        .bind(health.protocol_version)
        .bind(health.protocol_version)
        .bind(&health.os_name)
        .bind(&health.os_version)
        .bind(&health.virt)
        .bind(health.realm_available)
        .bind(health.realm_transport)
        .bind(health.nftables_available)
        .bind(health.tunnel_available)
        .bind(health.interfaces_reported)
        .bind(&health.interfaces_json)
        .bind(health.interfaces_reported)
        .bind(now())
        .bind(health.xray_running)
        .bind(health.nginx_running)
        .bind(health.load1)
        .bind(crate::telemetry::cpu_percent_for_storage(
            health.cpu_percent,
        ))
        .bind(health.conn_count)
        .bind(health.process_count)
        .bind(health.mem_used)
        .bind(health.mem_total)
        .bind(health.disk_used)
        .bind(health.disk_total)
        .bind(health.uptime_secs)
        .bind(health.latency_ms)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 落库 Agent `ApplyResult`：同一 `(server_id, version)` 去重 / 合并。
    ///
    /// 解析在 [`crate::apply::ApplyReport`] 完成：partial 的结构化详情序列化成
    /// JSON；其它错误只存原文，展示层照原样输出。
    ///
    /// 返回 [`crate::apply::ApplyReportDecision`] 告诉调用方要不要广播：
    /// * `Apply`：首次结果或新版本，整体覆盖；
    /// * `MergeDetail`：同版本早期失败之后的最终失败，只更新更完整的错误详情
    ///   （早先失败的事件已经让写请求返回 502，不能重复通知 / 重试计数）；
    /// * `Ignore`：旧版本迟到 / 重复 / 倒退的结果，不写库。
    ///
    /// 读旧值 + 更新在同一个 `BEGIN IMMEDIATE` 事务里，两个连接并发上报时
    /// 不会让旧版本覆盖新版本。
    pub async fn save_apply_report(
        pool: &SqlitePool,
        id: &str,
        report: &crate::apply::ApplyReport,
    ) -> anyhow::Result<crate::apply::ApplyReportDecision> {
        use crate::apply::ApplyReportDecision;

        let partial_json = report
            .partial
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let mut tx = WriteTx::begin(pool).await?;
        let existing: Option<(Option<i64>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT apply_version, apply_status, apply_error FROM servers WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&mut *tx.conn())
        .await?;
        let Some((stored_version, stored_status, stored_error)) = existing else {
            tx.commit().await?;
            return Ok(ApplyReportDecision::Ignore);
        };
        let decision = crate::apply::decide_apply_report(
            stored_version,
            stored_status.as_deref(),
            stored_error.as_deref(),
            report,
        );
        match decision {
            ApplyReportDecision::Apply => {
                sqlx::query(
                    "UPDATE servers SET
                        apply_status = ?,
                        apply_error = ?,
                        apply_version = ?,
                        apply_at = ?,
                        apply_partial_json = ?
                     WHERE id = ?",
                )
                .bind(report.status.as_str())
                .bind(&report.error)
                .bind(report.version)
                .bind(now())
                .bind(partial_json)
                .bind(id)
                .execute(&mut *tx.conn())
                .await?;
            }
            ApplyReportDecision::MergeDetail => {
                // 同版本补充最终失败详情：版本不动、不产生新事件；apply_at 取
                // 最新收到时间，列表里的错误原文换成更完整的最终说明。
                sqlx::query(
                    "UPDATE servers SET
                        apply_status = ?,
                        apply_error = ?,
                        apply_at = ?,
                        apply_partial_json = ?
                     WHERE id = ?",
                )
                .bind(report.status.as_str())
                .bind(&report.error)
                .bind(now())
                .bind(partial_json)
                .bind(id)
                .execute(&mut *tx.conn())
                .await?;
            }
            ApplyReportDecision::Ignore => {}
        }
        tx.commit().await?;
        Ok(decision)
    }

    pub async fn mark_offline(pool: &SqlitePool, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE servers SET status = 'offline' WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 心跳超时判定命中、且本轮真的被标成离线的服务器。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct TimedOutServer {
        pub id: String,
        pub name: String,
    }

    /// 把「在线但 `last_seen_at` 早于 cutoff」的服务器标成离线，返回本轮改动的行。
    ///
    /// * `last_seen_at IS NULL`（从未连过）永远不参与：新服务器不能被判成「超时离线」；
    /// * 只更新 `status = 'online'` 的行，已离线的服务器不会被重复返回，调用方据此
    ///   只发一次告警（幂等）；
    /// * `UPDATE ... RETURNING` 让「改哪些行」与更新是一个原子操作，不存在先查后改
    ///   之间被心跳插队的窗口。
    pub async fn mark_timed_out(
        pool: &SqlitePool,
        cutoff: i64,
    ) -> anyhow::Result<Vec<TimedOutServer>> {
        Ok(sqlx::query_as(
            "UPDATE servers SET status = 'offline'
             WHERE status = 'online' AND last_seen_at IS NOT NULL AND last_seen_at < ?
             RETURNING id, name",
        )
        .bind(cutoff)
        .fetch_all(pool)
        .await?)
    }

    /// 心跳里的网卡累计计数 → 当前速率（只用于展示）。
    ///
    /// 纯计算在 [`crate::telemetry::net_rate`]：这里只负责读上一份基线、
    /// 把新计数写回、并把算出的速率落到 `net_rx_bps / net_tx_bps`。
    ///
    /// * 第一次上报（没有基线）→ 只存基线，速率保持 NULL；
    /// * 计数回绕 / 时间差 `<= 0` / 异常峰值 → **清空**速率（NULL），
    ///   绝不写负数或尖峰；下一次心跳以新计数重新开始；
    /// * 写入失败只返回错误，由调用方记日志，不影响心跳的其它字段。
    pub async fn update_net_counters(
        pool: &SqlitePool,
        id: &str,
        rx_bytes: u64,
        tx_bytes: u64,
        at: i64,
    ) -> anyhow::Result<()> {
        let previous: Option<(Option<i64>, Option<i64>, Option<i64>)> =
            sqlx::query_as("SELECT net_rx_bytes, net_tx_bytes, net_at FROM servers WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?;
        let Some((previous_rx, previous_tx, previous_at)) = previous else {
            return Ok(());
        };
        // 负数只可能来自历史脏数据；按「没有基线」处理，避免 u64 转换回绕。
        let baseline = match (previous_rx, previous_tx, previous_at) {
            (Some(rx), Some(tx), Some(at)) if rx >= 0 && tx >= 0 => {
                Some(crate::telemetry::NetCounters {
                    rx_bytes: rx as u64,
                    tx_bytes: tx as u64,
                    at,
                })
            }
            _ => None,
        };
        let rate = crate::telemetry::net_rate(
            baseline,
            crate::telemetry::NetCounters {
                rx_bytes,
                tx_bytes,
                at,
            },
        );
        sqlx::query(
            "UPDATE servers SET
                net_rx_bytes = ?,
                net_tx_bytes = ?,
                net_at = ?,
                net_rx_bps = ?,
                net_tx_bps = ?
             WHERE id = ?",
        )
        .bind(rx_bytes.min(i64::MAX as u64) as i64)
        .bind(tx_bytes.min(i64::MAX as u64) as i64)
        .bind(at)
        .bind(rate.map(|rate| rate.rx_bps))
        .bind(rate.map(|rate| rate.tx_bps))
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 配置版本原子 +1，返回新版本。apply 时调用。
    pub async fn bump_config_version(pool: &SqlitePool, id: &str) -> anyhow::Result<i64> {
        let version = sqlx::query_scalar::<_, i64>(
            "UPDATE servers SET config_version = config_version + 1
             WHERE id = ?
             RETURNING config_version",
        )
        .bind(id)
        .fetch_one(pool)
        .await?;
        Ok(version)
    }

    /// 当前库里所有服务器的最大 `config_version`；没有服务器时返回 `None`。
    ///
    /// 恢复备份时用来计算「严格大于恢复前任何版本」的新版本号。
    pub async fn max_config_version(pool: &SqlitePool) -> anyhow::Result<Option<i64>> {
        let max: Option<i64> = sqlx::query_scalar("SELECT MAX(config_version) FROM servers")
            .fetch_one(pool)
            .await?;
        Ok(max)
    }

    /// 把所有服务器的 `config_version` 统一写成 `version`，返回受影响行数。
    ///
    /// 只用于恢复备份后的版本提升：Agent 只接受**更大**的版本，恢复旧库后
    /// 必须让每台服务器的新版本都严格大于现场 Agent 已应用的版本。
    pub async fn set_all_config_versions(pool: &SqlitePool, version: i64) -> anyhow::Result<u64> {
        let affected = sqlx::query("UPDATE servers SET config_version = ?")
            .bind(version)
            .execute(pool)
            .await?
            .rows_affected();
        Ok(affected)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn create_server(pool: &SqlitePool, name: &str) -> String {
            let (server, _token) = create(pool, name, "1.2.3.4", "external").await.unwrap();
            server.id
        }

        async fn add_node(
            pool: &SqlitePool,
            server_id: &str,
            protocol: &str,
            port: i64,
            enabled: bool,
        ) {
            crate::repo::nodes::create(
                pool,
                server_id,
                crate::repo::nodes::NewNode {
                    tag: None,
                    name: format!("{protocol}-{port}"),
                    protocol: protocol.into(),
                    transport: "tcp".into(),
                    security: "none".into(),
                    port,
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

        /// 迁移 0094：成功握手写入三项身份；旧 Agent（None）只覆盖 hostname，
        /// instance/boot 用 COALESCE 保留旧值，绝不清空。
        #[tokio::test]
        async fn update_agent_identity_writes_and_preserves_legacy_values() {
            let pool = setup().await;
            let id = create_server(&pool, "hk-1").await;

            let before = find_by_id(&pool, &id).await.unwrap();
            assert!(before.agent_hostname.is_none());
            assert!(before.agent_instance_id.is_none());
            assert!(before.agent_boot_id.is_none());

            update_agent_identity(
                &pool,
                &id,
                "hk-node-a",
                Some("inst-11111111"),
                Some("boot-22222222"),
            )
            .await
            .unwrap();
            let row = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(row.agent_hostname.as_deref(), Some("hk-node-a"));
            assert_eq!(row.agent_instance_id.as_deref(), Some("inst-11111111"));
            assert_eq!(row.agent_boot_id.as_deref(), Some("boot-22222222"));

            // 旧 Agent 不带 instance/boot：hostname 照写，身份不能被清空。
            update_agent_identity(&pool, &id, "hk-legacy", None, None)
                .await
                .unwrap();
            let row = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(row.agent_hostname.as_deref(), Some("hk-legacy"));
            assert_eq!(row.agent_instance_id.as_deref(), Some("inst-11111111"));
            assert_eq!(row.agent_boot_id.as_deref(), Some("boot-22222222"));

            // 全新的旧 Agent：只写 hostname，instance/boot 保持 NULL。
            let legacy = create_server(&pool, "legacy").await;
            update_agent_identity(&pool, &legacy, "legacy-host", None, None)
                .await
                .unwrap();
            let row = find_by_id(&pool, &legacy).await.unwrap();
            assert_eq!(row.agent_hostname.as_deref(), Some("legacy-host"));
            assert!(row.agent_instance_id.is_none());
            assert!(row.agent_boot_id.is_none());
        }

        /// 多协议：按节点数降序、同数按名称升序，最多 4 个；其它服务器的节点不混入。
        #[tokio::test]
        async fn node_stats_rank_protocols_by_count_and_never_mix_servers() {
            let pool = setup().await;
            let hk = create_server(&pool, "hk-1").await;
            let empty = create_server(&pool, "empty").await;

            let counts = [
                ("vless", 2),
                ("vmess", 2),
                ("trojan", 1),
                ("shadowsocks", 1),
                ("socks", 1),
                ("http", 1),
            ];
            let mut port = 10_000;
            for (protocol, count) in counts {
                for _ in 0..count {
                    port += 1;
                    add_node(&pool, &hk, protocol, port, true).await;
                }
            }

            let rows = list_with_node_stats(&pool).await.unwrap();
            assert_eq!(rows.len(), 2, "列表查询不能漏掉没有节点的服务器");
            assert!(rows.iter().any(|row| row.server.id == empty));

            let stats = rows.iter().find(|row| row.server.id == hk).unwrap();
            assert_eq!(stats.node_count, 8);
            assert_eq!(stats.node_enabled_count, 8);
            // 不截断：前端要靠完整列表算「+N」。
            assert_eq!(
                stats.node_protocols,
                vec!["vless", "vmess", "http", "shadowsocks", "socks", "trojan"],
                "按节点数降序，同数按名称升序，返回全部协议"
            );
        }

        /// 没有节点：计数为 0，协议为空数组，不能返回 NULL 或报错。
        #[tokio::test]
        async fn node_stats_are_zero_for_servers_without_nodes() {
            let pool = setup().await;
            create_server(&pool, "empty").await;

            let rows = list_with_node_stats(&pool).await.unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].node_count, 0);
            assert_eq!(rows[0].node_enabled_count, 0);
            assert!(rows[0].node_protocols.is_empty());
        }

        /// 创建时间相同的服务器必须有稳定的第二排序键：分页 / server-health 的
        /// id 顺序都依赖它，否则同一次查询顺序漂移会重复或漏掉行。
        #[tokio::test]
        async fn server_list_order_is_stable_when_created_at_ties() {
            let pool = setup().await;
            let mut ids = Vec::new();
            for name in ["delta", "alpha", "charlie", "bravo"] {
                ids.push(create_server(&pool, name).await);
            }
            // 同一秒创建在真实批量导入里很常见；这里强制完全相同的 created_at。
            sqlx::query("UPDATE servers SET created_at = 1234567890")
                .execute(&pool)
                .await
                .unwrap();
            ids.sort();
            let expected = ids.clone();

            // 反复查询顺序不变，且第二排序键是 id 升序。
            let first: Vec<String> = list(&pool)
                .await
                .unwrap()
                .into_iter()
                .map(|s| s.id)
                .collect();
            assert_eq!(first, expected);
            for _ in 0..5 {
                let again: Vec<String> = list(&pool)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|s| s.id)
                    .collect();
                assert_eq!(again, expected, "相同 created_at 的顺序必须稳定");
            }
            let stats: Vec<String> = list_with_node_stats(&pool)
                .await
                .unwrap()
                .into_iter()
                .map(|row| row.server.id)
                .collect();
            assert_eq!(stats, expected, "列表页查询必须与 list() 同一顺序");

            // 按 2 条分页：拼接后不重不漏。
            let mut paged = Vec::new();
            for chunk in expected.chunks(2) {
                paged.extend_from_slice(chunk);
            }
            assert_eq!(paged, expected, "分页拼接应覆盖全部服务器且不重复");
        }

        /// 心跳里的 Agent 协议版本落库；旧 Agent 的 0 不能把已知值改回未知。
        #[tokio::test]
        async fn heartbeat_protocol_version_is_stored_and_zero_does_not_overwrite() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1").await;
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().protocol_version,
                None,
                "从未上报必须是 NULL（未知），不能编造 0"
            );

            // 新 Agent（协议 22）上报后落库。
            update_health(
                &pool,
                &server,
                "0.9.0",
                &HealthSnapshot {
                    protocol_version: Some(22),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().protocol_version,
                Some(22)
            );

            // 旧 Agent 心跳缺省 0：不能覆盖已经上报过的版本。
            for stale in [Some(0), None] {
                update_health(
                    &pool,
                    &server,
                    "0.7.0",
                    &HealthSnapshot {
                        protocol_version: stale,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                assert_eq!(
                    find_by_id(&pool, &server).await.unwrap().protocol_version,
                    Some(22),
                    "stale={stale:?} 不能把已知版本改回未知"
                );
            }

            // 明确上报的版本 15 是真实值，可以覆盖（用于展示「Agent 过旧」）。
            update_health(
                &pool,
                &server,
                "0.7.0",
                &HealthSnapshot {
                    protocol_version: Some(15),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().protocol_version,
                Some(15)
            );
        }

        /// CPU 使用率落库：旧 Agent 的 None 保持 NULL，有值原样读回；
        /// 0 是「确实空闲」，与未知必须能区分。
        #[tokio::test]
        async fn heartbeat_cpu_percent_is_stored_and_none_stays_null() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1").await;
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().cpu_percent,
                None,
                "从未上报必须是 NULL（未知），不能编造 0"
            );

            // 旧 Agent / macOS / 首次采样：默认快照没有 CPU，保持 NULL。
            update_health(
                &pool,
                &server,
                "0.7.0",
                &HealthSnapshot {
                    load1: 0.5,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().cpu_percent,
                None,
                "旧 Agent 不上报时必须是 NULL"
            );

            // 新 Agent 上报正常值：读回同一个数值。
            update_health(
                &pool,
                &server,
                "0.9.0",
                &HealthSnapshot {
                    cpu_percent: Some(37.5),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let row = find_by_id(&pool, &server).await.unwrap();
            assert_eq!(row.cpu_percent, Some(37.5));
            assert_eq!(row.load1, Some(0.0), "其它健康字段不受影响");

            // 0.0 是「采样成功且完全空闲」，不能被折叠成 NULL。
            update_health(
                &pool,
                &server,
                "0.9.0",
                &HealthSnapshot {
                    cpu_percent: Some(0.0),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                find_by_id(&pool, &server).await.unwrap().cpu_percent,
                Some(0.0),
                "「0%」与「未知」是两件事"
            );

            // 越界 / NaN 等脏值按未知落 NULL，不能 clamp 成 0。
            for bad in [-1.0, 101.0, f64::NAN] {
                update_health(
                    &pool,
                    &server,
                    "0.9.0",
                    &HealthSnapshot {
                        cpu_percent: Some(bad),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                assert_eq!(
                    find_by_id(&pool, &server).await.unwrap().cpu_percent,
                    None,
                    "脏值 {bad:?} 必须落 NULL"
                );
            }

            // 回到旧 Agent 心跳：本轮没有 CPU 数据 → NULL（与其它健康指标一致）。
            update_health(&pool, &server, "0.7.0", &HealthSnapshot::default())
                .await
                .unwrap();
            assert_eq!(find_by_id(&pool, &server).await.unwrap().cpu_percent, None);
        }

        /// 连接数 / 进程数落库：数值与 0 原样读回，旧 Agent 的 None 写 NULL
        /// （与 `cpu_percent` 同一语义，不回填旧值）。
        #[tokio::test]
        async fn heartbeat_conn_and_process_counts_store_values_and_none_stays_null() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1").await;
            let row = find_by_id(&pool, &server).await.unwrap();
            assert_eq!(row.conn_count, None, "从未上报必须是 NULL（未知）");
            assert_eq!(row.process_count, None, "从未上报必须是 NULL（未知）");

            // 新 Agent 上报正常值：读回同一个数值，其它字段不受影响。
            update_health(
                &pool,
                &server,
                "0.9.0",
                &HealthSnapshot {
                    conn_count: Some(321),
                    process_count: Some(654),
                    load1: 0.5,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let row = find_by_id(&pool, &server).await.unwrap();
            assert_eq!(row.conn_count, Some(321));
            assert_eq!(row.process_count, Some(654));
            assert_eq!(row.load1, Some(0.5));

            // 0 是「读取成功且确实为 0」，不能折叠成 NULL。
            update_health(
                &pool,
                &server,
                "0.9.0",
                &HealthSnapshot {
                    conn_count: Some(0),
                    process_count: Some(0),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let row = find_by_id(&pool, &server).await.unwrap();
            assert_eq!(row.conn_count, Some(0), "0 条连接与未知是两件事");
            assert_eq!(row.process_count, Some(0));

            // 旧 Agent 心跳没有这两个字段：写回 NULL，不能保留旧值。
            update_health(&pool, &server, "0.7.0", &HealthSnapshot::default())
                .await
                .unwrap();
            let row = find_by_id(&pool, &server).await.unwrap();
            assert_eq!(row.conn_count, None);
            assert_eq!(row.process_count, None);
        }

        /// 停用节点计入总数与协议统计，但不计入启用数。
        #[tokio::test]
        async fn node_stats_count_disabled_nodes_without_enabling_them() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1").await;
            add_node(&pool, &server, "vless", 10_001, true).await;
            add_node(&pool, &server, "vless", 10_002, false).await;
            add_node(&pool, &server, "vmess", 10_003, false).await;

            let rows = list_with_node_stats(&pool).await.unwrap();
            assert_eq!(rows[0].node_count, 3);
            assert_eq!(
                rows[0].node_enabled_count, 1,
                "两个停用节点不能计入 enabled"
            );
            assert_eq!(
                rows[0].node_protocols,
                vec!["vless", "vmess"],
                "停用节点的协议仍参与统计"
            );
        }

        /// 网速：首次心跳只存基线；第二次算差值；时间差 0 / 计数回绕都丢空。
        #[tokio::test]
        async fn update_net_counters_computes_rate_and_discards_unusable_deltas() {
            let pool = setup().await;
            let id = create_server(&pool, "hk-1").await;

            // 第一次心跳：累计 1000 / 2000，没有基线 → 速率为 NULL。
            update_net_counters(&pool, &id, 1_000, 2_000, 1_000)
                .await
                .unwrap();
            let server = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(server.net_rx_bps, None, "首次上报不能凭空算速率");
            assert_eq!(server.net_tx_bps, None);

            // 60 秒后入 +12.3MB、出 +1.2MB → 205000 / 20000 B/s。
            update_net_counters(&pool, &id, 1_000 + 12_300_000, 2_000 + 1_200_000, 1_060)
                .await
                .unwrap();
            let server = find_by_id(&pool, &id).await.unwrap();
            assert!((server.net_rx_bps.unwrap() - 205_000.0).abs() < 1e-6);
            assert!((server.net_tx_bps.unwrap() - 20_000.0).abs() < 1e-6);

            // 同一秒再来一次：时间差为 0 → 清空速率，而不是除零。
            update_net_counters(&pool, &id, 1_000 + 12_400_000, 2_000 + 1_200_000, 1_060)
                .await
                .unwrap();
            let server = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(server.net_rx_bps, None, "时间差为 0 必须无数据");
            assert_eq!(server.net_tx_bps, None);

            // 机器重启：计数回绕 → 丢弃该次差值，且不能写负数。
            update_net_counters(&pool, &id, 500, 400, 1_120)
                .await
                .unwrap();
            let server = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(server.net_rx_bps, None, "回绕必须丢弃");
            assert_eq!(server.net_tx_bps, None);

            // 回绕后的下一轮：以新计数为基线继续算。
            update_net_counters(&pool, &id, 500 + 6_000, 400 + 3_000, 1_180)
                .await
                .unwrap();
            let server = find_by_id(&pool, &id).await.unwrap();
            assert!((server.net_rx_bps.unwrap() - 100.0).abs() < 1e-6);
            assert!((server.net_tx_bps.unwrap() - 50.0).abs() < 1e-6);
        }

        /// 并发部分更新不能互相覆盖：A 改价格、B 改到期，两者都基于同一份旧快照。
        ///
        /// 旧实现把「读快照 → 合并 → 写四列」当成一次整体覆盖，后写的请求会把
        /// 先写的列抹回旧值。新实现只写本次改动的列；合并值只用于校验。
        #[tokio::test]
        async fn billing_patch_only_writes_columns_it_changed() {
            let pool = setup().await;
            let id = create_server(&pool, "hk-1").await;

            // A 与 B 都先读到「四列为空」的快照；各自只声明自己改动的列。
            set_billing(
                &pool,
                &id,
                Patch::Missing,
                Patch::Value(Some(1200)),
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
            )
            .await
            .unwrap();
            set_billing(
                &pool,
                &id,
                Patch::Value(Some("2027-01-01")),
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
            )
            .await
            .unwrap();

            let server = find_by_id(&pool, &id).await.unwrap();
            assert_eq!(
                server.price_cents,
                Some(1200),
                "B 的 PATCH 不能把 A 写好的价格抹掉"
            );
            assert_eq!(server.paid_until.as_deref(), Some("2027-01-01"));
        }

        /// 本次 PATCH 没改的列必须原样保留：存量脏值不因为「顺带同步」被清成 NULL。
        #[tokio::test]
        async fn billing_patch_leaves_untouched_dirty_columns_alone() {
            let pool = setup().await;
            let id = create_server(&pool, "hk-1").await;
            sqlx::query("UPDATE servers SET billing_cycle = 'weekly' WHERE id = ?")
                .bind(&id)
                .execute(&pool)
                .await
                .unwrap();

            // 只改价格（仓储层不做成对校验，校验在 domain/master）。
            set_billing(
                &pool,
                &id,
                Patch::Missing,
                Patch::Value(Some(1200)),
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
                Patch::Missing,
            )
            .await
            .unwrap();

            let cycle: Option<String> =
                sqlx::query_scalar("SELECT billing_cycle FROM servers WHERE id = ?")
                    .bind(&id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(
                cycle.as_deref(),
                Some("weekly"),
                "没有传 billing_cycle 的 PATCH 不能把存量脏值清成 NULL"
            );
        }
    }
}

/// Agent 自升级尝试：每次触发一条，心跳确认后把 pending 翻成 succeeded。
pub mod agent_upgrades {
    use super::*;

    /// 新建一条 pending 记录。
    pub async fn create(
        pool: &SqlitePool,
        server_id: &str,
        from_version: &str,
        to_version: &str,
    ) -> anyhow::Result<AgentUpgrade> {
        let id = Uuid::new_v4().to_string();
        let ts = now();
        sqlx::query(
            "INSERT INTO agent_upgrades
                (id, server_id, from_version, to_version, status, error, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', '', ?, ?)",
        )
        .bind(&id)
        .bind(server_id)
        .bind(from_version)
        .bind(to_version)
        .bind(ts)
        .bind(ts)
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound.into())
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<AgentUpgrade>> {
        Ok(
            sqlx::query_as::<_, AgentUpgrade>("SELECT * FROM agent_upgrades WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 最近一条升级记录（不论状态）。判断「有没有进行中的升级」用它。
    pub async fn latest(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Option<AgentUpgrade>> {
        Ok(sqlx::query_as::<_, AgentUpgrade>(
            "SELECT * FROM agent_upgrades
             WHERE server_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(server_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 记录「第一次看到目标版本」的时刻，作为稳定窗口的起点。幂等：已有值不覆盖。
    pub async fn mark_confirmed(pool: &SqlitePool, id: &str, ts: i64) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE agent_upgrades SET confirmed_at = ?
             WHERE id = ? AND confirmed_at IS NULL",
        )
        .bind(ts)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 某台服务器仍在 pending 的升级记录。
    pub async fn find_pending(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Option<AgentUpgrade>> {
        Ok(sqlx::query_as::<_, AgentUpgrade>(
            "SELECT * FROM agent_upgrades
             WHERE server_id = ? AND status = 'pending'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(server_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 把超时仍未完成的升级标成 failed，并清空对应服务器的目标版本。
    ///
    /// 没有这一步，Agent 起不来时 `agent_target_version` 会永远挂着，
    /// 前端一直转圈、也无法重新发起升级。
    pub async fn expire_stale(
        pool: &SqlitePool,
        now: i64,
        timeout_secs: i64,
        error: &str,
    ) -> anyhow::Result<Vec<String>> {
        let cutoff = now - timeout_secs;
        let stale: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, server_id FROM agent_upgrades
             WHERE status = 'pending' AND created_at <= ?",
        )
        .bind(cutoff)
        .fetch_all(pool)
        .await?;
        if stale.is_empty() {
            return Ok(Vec::new());
        }
        let mut expired = Vec::new();
        for (id, server_id) in stale {
            mark(pool, &id, "failed", error).await?;
            servers::set_agent_target_version(pool, &server_id, None).await?;
            expired.push(server_id);
        }
        Ok(expired)
    }

    /// 更新状态与错误说明；`updated_at` 一并推进。
    pub async fn mark(
        pool: &SqlitePool,
        id: &str,
        status: &str,
        error: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE agent_upgrades
             SET status = ?, error = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(status)
        .bind(error)
        .bind(now())
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 某台服务器的升级历史，最新在前。
    pub async fn list_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<AgentUpgrade>> {
        Ok(sqlx::query_as::<_, AgentUpgrade>(
            "SELECT * FROM agent_upgrades
             WHERE server_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 100",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }
}

/// 批量 Agent 升级：只排队、只记录状态；真正的升级仍然走 [`agent_upgrades`]。
pub mod upgrade_batches {
    use super::*;

    /// 新建一个 running 批次，并按 `server_ids` 的顺序插入 queued items。
    ///
    /// 批次和 items 在同一个事务里写入：校验通过后不能出现「有批次没条目」。
    pub async fn create(
        pool: &SqlitePool,
        server_ids: &[String],
        to_version: &str,
        stop_on_failure: bool,
        concurrency: i64,
    ) -> anyhow::Result<AgentUpgradeBatch> {
        let id = Uuid::new_v4().to_string();
        let ts = now();
        let mut tx = pool.begin().await?;
        sqlx::query(
            "INSERT INTO agent_upgrade_batches
                (id, from_version, to_version, status, stop_on_failure, concurrency, created_at, updated_at)
             VALUES (?, '', ?, 'running', ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(to_version)
        .bind(stop_on_failure)
        .bind(concurrency)
        .bind(ts)
        .bind(ts)
        .execute(&mut *tx)
        .await?;

        for server_id in server_ids {
            sqlx::query(
                "INSERT INTO agent_upgrade_batch_items
                    (batch_id, server_id, upgrade_id, status, error, updated_at)
                 VALUES (?, ?, NULL, 'queued', '', ?)",
            )
            .bind(&id)
            .bind(server_id)
            .bind(ts)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        find_by_id(pool, &id).await
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<AgentUpgradeBatch> {
        Ok(sqlx::query_as::<_, AgentUpgradeBatch>(
            "SELECT * FROM agent_upgrade_batches WHERE id = ?",
        )
        .bind(id)
        .fetch_one(pool)
        .await?)
    }

    pub async fn find_by_id_opt(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<AgentUpgradeBatch>> {
        Ok(sqlx::query_as::<_, AgentUpgradeBatch>(
            "SELECT * FROM agent_upgrade_batches WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?)
    }

    /// 最近的批次，最新在前。`limit` 夹在 1..=100。
    pub async fn list(pool: &SqlitePool, limit: i64) -> anyhow::Result<Vec<AgentUpgradeBatch>> {
        Ok(sqlx::query_as::<_, AgentUpgradeBatch>(
            "SELECT * FROM agent_upgrade_batches
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(limit.clamp(1, 100))
        .fetch_all(pool)
        .await?)
    }

    /// 批次详情：按插入顺序返回，带服务器名与当前 Agent 版本。
    pub async fn items(
        pool: &SqlitePool,
        batch_id: &str,
    ) -> anyhow::Result<Vec<AgentUpgradeBatchItemView>> {
        Ok(sqlx::query_as::<_, AgentUpgradeBatchItemView>(
            "SELECT i.batch_id, i.server_id, s.name AS server_name,
                    s.agent_version AS agent_version, i.upgrade_id,
                    i.status, i.error, i.updated_at
             FROM agent_upgrade_batch_items i
             JOIN servers s ON s.id = i.server_id
             WHERE i.batch_id = ?
             ORDER BY i.rowid ASC",
        )
        .bind(batch_id)
        .fetch_all(pool)
        .await?)
    }

    /// 更新单个 item 的状态与错误说明。
    pub async fn mark_item(
        pool: &SqlitePool,
        batch_id: &str,
        server_id: &str,
        status: &str,
        error: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE agent_upgrade_batch_items
             SET status = ?, error = ?, updated_at = ?
             WHERE batch_id = ? AND server_id = ?",
        )
        .bind(status)
        .bind(error)
        .bind(now())
        .bind(batch_id)
        .bind(server_id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 触发成功后回填 `upgrade_id` 并把 item 置为 running。
    pub async fn start_item(
        pool: &SqlitePool,
        batch_id: &str,
        server_id: &str,
        upgrade_id: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE agent_upgrade_batch_items
             SET status = 'running', upgrade_id = ?, error = '', updated_at = ?
             WHERE batch_id = ? AND server_id = ?",
        )
        .bind(upgrade_id)
        .bind(now())
        .bind(batch_id)
        .bind(server_id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 只回填 `upgrade_id`（item 已经是 running，用于恢复升级记录）。
    pub async fn set_item_upgrade(
        pool: &SqlitePool,
        batch_id: &str,
        server_id: &str,
        upgrade_id: &str,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE agent_upgrade_batch_items
             SET upgrade_id = ?, updated_at = ?
             WHERE batch_id = ? AND server_id = ?",
        )
        .bind(upgrade_id)
        .bind(now())
        .bind(batch_id)
        .bind(server_id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 把剩余的 queued 全部标成 skipped（遇错即停）；返回受影响条数。
    pub async fn skip_queued(
        pool: &SqlitePool,
        batch_id: &str,
        error: &str,
    ) -> anyhow::Result<u64> {
        Ok(sqlx::query(
            "UPDATE agent_upgrade_batch_items
             SET status = 'skipped', error = ?, updated_at = ?
             WHERE batch_id = ? AND status = 'queued'",
        )
        .bind(error)
        .bind(now())
        .bind(batch_id)
        .execute(pool)
        .await?
        .rows_affected())
    }

    /// 取消时把剩余的 queued 全部标成 cancelled；返回受影响条数。
    pub async fn cancel_queued(
        pool: &SqlitePool,
        batch_id: &str,
        error: &str,
    ) -> anyhow::Result<u64> {
        Ok(sqlx::query(
            "UPDATE agent_upgrade_batch_items
             SET status = 'cancelled', error = ?, updated_at = ?
             WHERE batch_id = ? AND status = 'queued'",
        )
        .bind(error)
        .bind(now())
        .bind(batch_id)
        .execute(pool)
        .await?
        .rows_affected())
    }

    pub async fn mark(pool: &SqlitePool, id: &str, status: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE agent_upgrade_batches SET status = ?, updated_at = ? WHERE id = ?")
            .bind(status)
            .bind(now())
            .bind(id)
            .execute(pool)
            .await?;
        Ok(())
    }

    /// 还有 queued / running item 的批次（runner 每轮扫这些）。
    ///
    /// 不只看 `status = 'running'`：取消或遇错即停后批次可能已经是终态，
    /// 但仍在跑的 item 必须继续同步，否则会永远停在 running。
    pub async fn active(pool: &SqlitePool) -> anyhow::Result<Vec<AgentUpgradeBatch>> {
        Ok(sqlx::query_as::<_, AgentUpgradeBatch>(
            "SELECT b.* FROM agent_upgrade_batches b
             WHERE EXISTS (
                 SELECT 1 FROM agent_upgrade_batch_items i
                 WHERE i.batch_id = b.id AND i.status IN ('queued', 'running')
             )
             ORDER BY b.created_at ASC, b.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 出现在任何未终态 item 里的服务器；用于「同一台不能在两个批次里」校验。
    pub async fn busy_server_ids(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT server_id FROM agent_upgrade_batch_items
             WHERE status IN ('queued', 'running')",
        )
        .fetch_all(pool)
        .await?)
    }
}

/// 最近一次成功下发的期望态快照：断流对账靠它判断「配置有没有真的变化」。
pub mod desired {
    use super::*;

    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct Snapshot {
        pub server_id: String,
        /// 渲染结果（`xray` + `forwards`，含 DNS pin 的 `resolved_ip`）的稳定
        /// 指纹，见 master 的 `routes::desired::desired_fingerprint`。
        pub fingerprint: String,
        pub config_version: i64,
        pub updated_at: i64,
        /// 最近一次下发配置里的用户集合（JSON 数组）。
        ///
        /// `None` = 0005 之前写入的旧快照，无法判断已下发内容；恢复对账必须跳过，
        /// 否则会把「本来就已下发」的用户误判成需要恢复。
        pub granted_users: Option<String>,
        /// 最近一次下发时因 owner 资格不足被临时剔除的成员规则键（JSON 数组）。
        ///
        /// `None` = 0087 之前的旧快照，无法判断已下发的成员规则集合；对账会在
        /// 确实出现「应剔除规则」时补发一次，避免升级后给所有纯节点服务器空转。
        pub suppressed_rules: Option<String>,
    }

    impl Snapshot {
        /// 解析已下发的用户集合；旧快照/脏数据返回 `None`。
        pub fn granted_user_ids(&self) -> Option<Vec<String>> {
            let raw = self.granted_users.as_deref()?;
            serde_json::from_str::<Vec<String>>(raw).ok()
        }

        /// 解析已下发的「被剔除成员规则」集合；旧快照/脏数据返回 `None`。
        pub fn suppressed_rule_ids(&self) -> Option<Vec<String>> {
            let raw = self.suppressed_rules.as_deref()?;
            serde_json::from_str::<Vec<String>>(raw).ok()
        }
    }

    pub async fn get(pool: &SqlitePool, server_id: &str) -> anyhow::Result<Option<Snapshot>> {
        Ok(sqlx::query_as::<_, Snapshot>(
            "SELECT server_id, fingerprint, config_version, updated_at, granted_users,
                    suppressed_rules
             FROM desired_snapshots WHERE server_id = ?",
        )
        .bind(server_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 每次 push 成功后覆盖快照；`server_id` 是主键，天然幂等。
    ///
    /// `suppressed_rules` 必须与本次真正下发的期望态一致（升序、去重）；断流
    /// 对账靠它判断「owner 资格变化有没有真的让成员规则进入/离开配置」。
    pub async fn save(
        pool: &SqlitePool,
        server_id: &str,
        fingerprint: &str,
        config_version: i64,
        granted_users: &[String],
        suppressed_rules: &[String],
        updated_at: i64,
    ) -> anyhow::Result<()> {
        let granted_users = serde_json::to_string(granted_users).unwrap_or_else(|_| "[]".into());
        let suppressed_rules =
            serde_json::to_string(suppressed_rules).unwrap_or_else(|_| "[]".into());
        sqlx::query(
            "INSERT INTO desired_snapshots
                (server_id, fingerprint, config_version, granted_users, suppressed_rules,
                 updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(server_id) DO UPDATE SET
                fingerprint = excluded.fingerprint,
                config_version = excluded.config_version,
                granted_users = excluded.granted_users,
                suppressed_rules = excluded.suppressed_rules,
                updated_at = excluded.updated_at",
        )
        .bind(server_id)
        .bind(fingerprint)
        .bind(config_version)
        .bind(granted_users)
        .bind(suppressed_rules)
        .bind(updated_at)
        .execute(pool)
        .await?;
        Ok(())
    }
}

pub mod traffic {
    use super::*;

    /// 日账本的一行，供落库后自检与测试断言使用。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct DailyRow {
        pub day: String,
        pub server_id: String,
        pub subject: String,
        pub uplink: i64,
        pub downlink: i64,
        pub weighted: i64,
    }

    /// 节点维度日账本的一行（`node_tag` 定位节点，`user_id` 为空串表示无法归因）。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct NodeDailyRow {
        pub day: String,
        pub server_id: String,
        pub node_tag: String,
        pub user_id: String,
        pub uplink: i64,
        pub downlink: i64,
        pub weighted: i64,
    }

    /// 幂等占位：首次见到 `(server_id, boot_id, seq)` 返回 `true`。
    ///
    /// 重复上报直接返回 `false`，调用方必须原样丢弃，不能再次累加账本。
    /// 这里不单独开事务：调用方应把它和后续账本写入放进同一个事务，
    /// 否则中途失败会留下「已认领但未记账」的记录，重试被误判成重复。
    pub async fn claim_report(
        pool: &SqlitePool,
        server_id: &str,
        boot_id: &str,
        seq: u64,
        received_at: i64,
    ) -> anyhow::Result<bool> {
        let mut conn = pool.acquire().await?;
        claim_report_in(&mut conn, server_id, boot_id, seq, received_at).await
    }

    /// [`claim_report`] 的事务内版本。
    pub async fn claim_report_in(
        conn: &mut sqlx::SqliteConnection,
        server_id: &str,
        boot_id: &str,
        seq: u64,
        received_at: i64,
    ) -> anyhow::Result<bool> {
        let inserted = sqlx::query(
            "INSERT OR IGNORE INTO traffic_reports (server_id, boot_id, seq, received_at)
             VALUES (?, ?, ?, ?)",
        )
        .bind(server_id)
        .bind(boot_id)
        .bind(seq as i64)
        .bind(received_at)
        .execute(&mut *conn)
        .await?
        .rows_affected();
        Ok(inserted > 0)
    }

    /// 按 (day, server_id, subject) 累加原始值与加权值。
    pub async fn accumulate_daily(
        pool: &SqlitePool,
        day: &str,
        server_id: &str,
        subject: &str,
        uplink: u64,
        downlink: u64,
        weighted: u64,
    ) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        accumulate_daily_in(
            &mut conn, day, server_id, subject, uplink, downlink, weighted,
        )
        .await
    }

    /// [`accumulate_daily`] 的事务内版本。
    pub async fn accumulate_daily_in(
        conn: &mut sqlx::SqliteConnection,
        day: &str,
        server_id: &str,
        subject: &str,
        uplink: u64,
        downlink: u64,
        weighted: u64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO traffic_daily (day, server_id, subject, uplink, downlink, weighted)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(day, server_id, subject) DO UPDATE SET
                uplink = uplink + excluded.uplink,
                downlink = downlink + excluded.downlink,
                weighted = weighted + excluded.weighted",
        )
        .bind(day)
        .bind(server_id)
        .bind(subject)
        .bind(saturating_i64(uplink))
        .bind(saturating_i64(downlink))
        .bind(saturating_i64(weighted))
        .execute(&mut *conn)
        .await?;
        Ok(())
    }

    /// 一次节点维度累加的入参。
    ///
    /// `weighted` 必须由调用方用**同一个**已按方向×倍率算好的值传入，这里不再加权；
    /// `user_id` 传 `''` 表示无法归因。
    #[derive(Debug, Clone, Copy)]
    pub struct NodeTrafficDelta<'a> {
        pub node_tag: &'a str,
        pub user_id: &'a str,
        pub uplink: u64,
        pub downlink: u64,
        pub weighted: u64,
    }

    /// 按 (day, server_id, node_tag, user_id) 累加节点维度切片。
    ///
    /// `user_id = ''` 的行仍计入节点总量，但不进用户明细。
    ///
    /// 写入时按 `(server_id, node_tag)` 解析**当前** `nodes.id` 存进 `node_id`；
    /// 节点已删除（或 tag 不存在）时写 NULL。这样历史行带的是上报发生时的节点
    /// 身份，而不是查询时的 JOIN 结果。
    ///
    /// 同一日行再次累加时，已有的非空 `node_id` 优先保留：同一天内节点删除后
    /// 用同 tag 重建，旧历史不能被改写挂到新节点。代价是这一天的新流量会并入
    /// 旧节点那一行；跨天的新流量各自成行。主键仍不含 `node_id`，见迁移 0075。
    pub async fn accumulate_node_daily(
        pool: &SqlitePool,
        day: &str,
        server_id: &str,
        delta: NodeTrafficDelta<'_>,
    ) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        accumulate_node_daily_in(&mut conn, day, server_id, delta).await
    }

    /// [`accumulate_node_daily`] 的事务内版本。
    pub async fn accumulate_node_daily_in(
        conn: &mut sqlx::SqliteConnection,
        day: &str,
        server_id: &str,
        delta: NodeTrafficDelta<'_>,
    ) -> anyhow::Result<()> {
        let node_id: Option<String> =
            sqlx::query_scalar("SELECT id FROM nodes WHERE server_id = ? AND tag = ? LIMIT 1")
                .bind(server_id)
                .bind(delta.node_tag)
                .fetch_optional(&mut *conn)
                .await?;
        sqlx::query(
            "INSERT INTO traffic_node_daily
                (day, server_id, node_tag, node_id, user_id, uplink, downlink, weighted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(day, server_id, node_tag, user_id) DO UPDATE SET
                uplink = uplink + excluded.uplink,
                downlink = downlink + excluded.downlink,
                weighted = weighted + excluded.weighted,
                node_id = COALESCE(traffic_node_daily.node_id, excluded.node_id)",
        )
        .bind(day)
        .bind(server_id)
        .bind(delta.node_tag)
        .bind(node_id)
        .bind(delta.user_id)
        .bind(saturating_i64(delta.uplink))
        .bind(saturating_i64(delta.downlink))
        .bind(saturating_i64(delta.weighted))
        .execute(&mut *conn)
        .await?;
        Ok(())
    }

    /// 当前用户在一个窗口内按节点聚合的用量（`traffic_node_daily`）。
    ///
    /// * 只按 `user_id` 过滤，**没有任何可指向他人的入口**；
    /// * `bytes` 取 `weighted` 之和：与 `/me/summary` 的已用流量、配额判定同口径，
    ///   是「按套餐方向 × 节点倍率加权后的字节」，不是原始上下行之和；
    /// * 节点的有效身份优先用写入时解析的稳定 `traffic_node_daily.node_id`
    ///   （迁移 0075）。`node_id` 为 NULL / 空串的行（迁移前数据、seed 数据、
    ///   写入时节点还不存在）**回退按 `(server_id, node_tag)` 查当前 `nodes`**；
    ///   查得到就把该行的有效身份解析成这个节点 id。分组按「有效节点 id」做，
    ///   因此同一节点的新旧行（有 id / 无 id）会合并成一行；
    /// * 有非空 `node_id` 的行**不**回退按 tag 解析：同 tag 删除重建后，旧节点
    ///   的历史仍然属于旧节点，不会被挂到新节点上；这也是迁移 0075 的本意；
    /// * 用 `LEFT JOIN nodes`：节点删除后历史行仍保留，此时 `node_id` 为 `None`，
    ///   调用方按「已删除」展示；节点仍在时由调用方标记是否仍在当前授权范围；
    /// * 按 `bytes` 降序，同值按 `server_id` / `node_tag` 升序保证稳定输出。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct NodeUsageRow {
        pub server_id: String,
        pub node_tag: String,
        /// 解析后的有效节点 id（NULL 行按 tag 回退解析）；节点确实不存在时为 `None`。
        pub node_id: Option<String>,
        /// 节点仍存在时的展示名；节点已删除时为 `None`。
        pub node_name: Option<String>,
        /// 服务器名；服务器也被删除时为 `None`。
        pub server_name: Option<String>,
        /// 窗口内按套餐口径加权的字节数。
        pub bytes: i64,
    }

    pub async fn node_usage_for_user(
        pool: &SqlitePool,
        user_id: &str,
        now: i64,
        days: i64,
    ) -> anyhow::Result<Vec<NodeUsageRow>> {
        let days = days.clamp(1, 30);
        let (start_date, end_date) = super::stats::day_window(now, days);
        Ok(sqlx::query_as::<_, NodeUsageRow>(
            "WITH candidate AS (
                 SELECT t.server_id AS server_id,
                        t.node_tag AS node_tag,
                        t.weighted AS weighted,
                        COALESCE(
                            NULLIF(t.node_id, ''),
                            (SELECT n2.id
                             FROM nodes n2
                             WHERE n2.server_id = t.server_id AND n2.tag = t.node_tag
                             LIMIT 1)
                        ) AS resolved_node_id
                 FROM traffic_node_daily t
                 WHERE t.user_id = ? AND t.day >= ? AND t.day <= ?
             )
             SELECT MIN(c.server_id) AS server_id,
                    MIN(c.node_tag) AS node_tag,
                    n.id AS node_id,
                    n.name AS node_name,
                    s.name AS server_name,
                    COALESCE(SUM(c.weighted), 0) AS bytes
             FROM candidate c
             LEFT JOIN nodes n ON n.id = c.resolved_node_id
             LEFT JOIN servers s ON s.id = c.server_id
             GROUP BY CASE
                          WHEN c.resolved_node_id IS NULL
                              THEN 'p:' || c.server_id || char(31) || c.node_tag
                          ELSE 'n:' || c.resolved_node_id
                      END,
                      n.id, n.name, s.name
             ORDER BY bytes DESC, MIN(c.server_id) ASC, MIN(c.node_tag) ASC",
        )
        .bind(user_id)
        .bind(&start_date)
        .bind(&end_date)
        .fetch_all(pool)
        .await?)
    }

    pub async fn find_node_daily(
        pool: &SqlitePool,
        day: &str,
        server_id: &str,
        node_tag: &str,
        user_id: &str,
    ) -> anyhow::Result<Option<NodeDailyRow>> {
        Ok(sqlx::query_as::<_, NodeDailyRow>(
            "SELECT day, server_id, node_tag, user_id, uplink, downlink, weighted
             FROM traffic_node_daily
             WHERE day = ? AND server_id = ? AND node_tag = ? AND user_id = ?",
        )
        .bind(day)
        .bind(server_id)
        .bind(node_tag)
        .bind(user_id)
        .fetch_optional(pool)
        .await?)
    }

    pub async fn find_daily(
        pool: &SqlitePool,
        day: &str,
        server_id: &str,
        subject: &str,
    ) -> anyhow::Result<Option<DailyRow>> {
        Ok(sqlx::query_as::<_, DailyRow>(
            "SELECT day, server_id, subject, uplink, downlink, weighted
             FROM traffic_daily WHERE day = ? AND server_id = ? AND subject = ?",
        )
        .bind(day)
        .bind(server_id)
        .bind(subject)
        .fetch_optional(pool)
        .await?)
    }

    /// 某台服务器上的上报条数；测试幂等与 e2e 对账用。
    pub async fn count_reports(pool: &SqlitePool, server_id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM traffic_reports WHERE server_id = ?")
                .bind(server_id)
                .fetch_one(pool)
                .await?,
        )
    }
}

/// u64 → SQLite 的 i64：正常流量远小于 i64::MAX，超出时饱和而不是回绕成负数。
fn saturating_i64(value: u64) -> i64 {
    value.min(i64::MAX as u64) as i64
}

/// 流量日汇总（表 `traffic_daily_rollup`）的自愈与一致性校验。
///
/// 汇总由迁移 `0066` 的触发器在**同一条写语句**里维护：`traffic_daily` 的
/// INSERT / UPDATE / DELETE 同步维护 `subject`、`server`、`legacy` 三个 scope，
/// `traffic_node_daily` 维护 `node` scope。概览只读汇总，不再扫 30 天原始行。
///
/// 语义：
/// * 正常上报只追加；显式修正 / 删除历史行时触发器按差值同步（负增量），
///   所以「改一条历史流量」不需要手工重建；
/// * 绕过触发器的大批量导入、或直接改原始表结构后，用 [`rebuild`] 全量重建；
/// * [`ensure_backfilled`] 在主控启动时比较原始表与汇总表的三个字段总和，
///   不一致就重建一次（幂等），因此升级老库、从备份恢复后都会自动补齐。
///
/// English: read model maintenance for the per-day traffic rollup. Triggers in
/// migration 0066 keep it in sync in the same statement as the raw ledgers
/// (including negative deltas for explicit UPDATE/DELETE). `ensure_backfilled`
/// compares checksums at startup and rebuilds once when a bulk import or a
/// manual edit bypassed the triggers.
pub mod traffic_rollup {
    use super::*;

    /// `node` / `legacy` scope 的 key 分隔符：`server_id \x1f node_tag`。
    ///
    /// 控制字符不会出现在服务器 id 或节点 tag 里；查询侧用 `instr()` 拆开。
    pub const KEY_SEP: char = '\u{1f}';

    pub const SCOPE_SUBJECT: &str = "subject";
    pub const SCOPE_SERVER: &str = "server";
    pub const SCOPE_NODE: &str = "node";
    pub const SCOPE_LEGACY: &str = "legacy";

    /// 汇总代际：每次原始表写入（触发器）或全量重建都会 +1。
    ///
    /// 仅用于诊断与测试（例如验证重建确实更新了汇总）；概览缓存是 TTL 语义，
    /// **不再**以它为 key，否则持续上报会让缓存几乎永远 miss。
    pub async fn generation(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT generation FROM traffic_rollup_meta WHERE id = 1")
                .fetch_one(pool)
                .await?,
        )
    }

    /// 原始表与汇总表在 `uplink / downlink / weighted` 三个字段上是否逐项相等。
    ///
    /// 用三个方向的总和做校验和：既能发现漏写的行，也不会被「删除后归零但
    /// 为了保留原始行存在性而留下的 0 行」误判（0 不影响总和）。
    pub async fn is_consistent(pool: &SqlitePool) -> anyhow::Result<bool> {
        let consistent: i64 = sqlx::query_scalar(
            "SELECT
                (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'server')
              AND (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'server')
              AND (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                     WHERE scope = 'server')
              AND (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'subject')
              AND (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'subject')
              AND (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily)
                  = (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                     WHERE scope = 'subject')
              AND (SELECT COALESCE(SUM(uplink), 0) FROM traffic_node_daily)
                  = (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'node')
              AND (SELECT COALESCE(SUM(downlink), 0) FROM traffic_node_daily)
                  = (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'node')
              AND (SELECT COALESCE(SUM(weighted), 0) FROM traffic_node_daily)
                  = (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                     WHERE scope = 'node')
              AND (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily
                   WHERE instr(subject, '@') > 0)
                  = (SELECT COALESCE(SUM(uplink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'legacy')
              AND (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily
                   WHERE instr(subject, '@') > 0)
                  = (SELECT COALESCE(SUM(downlink), 0) FROM traffic_daily_rollup
                     WHERE scope = 'legacy')
              AND (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily
                   WHERE instr(subject, '@') > 0)
                  = (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                     WHERE scope = 'legacy')",
        )
        .fetch_one(pool)
        .await?;
        Ok(consistent != 0)
    }

    /// 从两张原始日账本全量重建汇总（幂等：同一份原始数据重建结果相同）。
    ///
    /// 重建在一个事务里完成；成功后 `generation + 1`（诊断/测试用）。
    pub async fn rebuild(pool: &SqlitePool) -> anyhow::Result<()> {
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM traffic_daily_rollup")
            .execute(&mut *tx)
            .await?;

        // 用户维度：`subject` 就是 user_id（历史行可能是 user@tag）。
        sqlx::query(
            "INSERT INTO traffic_daily_rollup (scope, day, key, uplink, downlink, weighted)
             SELECT 'subject', day, subject,
                    COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                    COALESCE(SUM(weighted), 0)
             FROM traffic_daily
             GROUP BY day, subject",
        )
        .execute(&mut *tx)
        .await?;

        // 服务器维度：Top 服务器卡与 KPI 的今日/本月都读这个 scope。
        sqlx::query(
            "INSERT INTO traffic_daily_rollup (scope, day, key, uplink, downlink, weighted)
             SELECT 'server', day, server_id,
                    COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                    COALESCE(SUM(weighted), 0)
             FROM traffic_daily
             GROUP BY day, server_id",
        )
        .execute(&mut *tx)
        .await?;

        // 历史归因兜底：subject 里带 `@` 的行，按 `server_id\x1fnode_tag` 聚合，
        // 与协议归属查询的 `legacy` scope 同一口径。
        sqlx::query(
            "INSERT INTO traffic_daily_rollup (scope, day, key, uplink, downlink, weighted)
             SELECT 'legacy', day,
                    server_id || char(31) || substr(subject, instr(subject, '@') + 1),
                    COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                    COALESCE(SUM(weighted), 0)
             FROM traffic_daily
             WHERE instr(subject, '@') > 0
             GROUP BY day, server_id, substr(subject, instr(subject, '@') + 1)",
        )
        .execute(&mut *tx)
        .await?;

        // 节点维度：同一节点下多个用户的切片先合并，Top 节点/协议归属再 JOIN nodes。
        sqlx::query(
            "INSERT INTO traffic_daily_rollup (scope, day, key, uplink, downlink, weighted)
             SELECT 'node', day, server_id || char(31) || node_tag,
                    COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                    COALESCE(SUM(weighted), 0)
             FROM traffic_node_daily
             GROUP BY day, server_id, node_tag",
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE traffic_rollup_meta
             SET generation = generation + 1, rebuilt_at = ?
             WHERE id = 1",
        )
        .bind(crate::time::now())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// 启动时调用：汇总一致返回 `false`，否则重建一次并返回 `true`。
    ///
    /// 重建后再校验一次，仍然不一致就报错让主控启动失败——概览宁可起不来，
    /// 也不能长期展示错误的账单数字。
    pub async fn ensure_backfilled(pool: &SqlitePool) -> anyhow::Result<bool> {
        if is_consistent(pool).await? {
            return Ok(false);
        }
        tracing::warn!(
            "流量日汇总与原始账本不一致，执行全量重建 / traffic rollup is stale, rebuilding"
        );
        rebuild(pool).await?;
        if !is_consistent(pool).await? {
            anyhow::bail!(
                "流量日汇总重建后仍与原始账本不一致 / traffic rollup still inconsistent after rebuild"
            );
        }
        Ok(true)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        use crate::Db;

        #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, sqlx::FromRow)]
        struct Totals {
            uplink: i64,
            downlink: i64,
            weighted: i64,
        }

        async fn setup() -> SqlitePool {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn seed(
            pool: &SqlitePool,
            day: &str,
            server: &str,
            subject: &str,
            bytes: (u64, u64, u64),
        ) {
            super::super::traffic::accumulate_daily(
                pool, day, server, subject, bytes.0, bytes.1, bytes.2,
            )
            .await
            .unwrap();
        }

        async fn seed_node(
            pool: &SqlitePool,
            day: &str,
            server: &str,
            tag: &str,
            user_id: &str,
            bytes: (u64, u64, u64),
        ) {
            super::super::traffic::accumulate_node_daily(
                pool,
                day,
                server,
                super::super::traffic::NodeTrafficDelta {
                    node_tag: tag,
                    user_id,
                    uplink: bytes.0,
                    downlink: bytes.1,
                    weighted: bytes.2,
                },
            )
            .await
            .unwrap();
        }

        async fn raw_totals(pool: &SqlitePool, day: &str) -> Totals {
            sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0) AS uplink,
                        COALESCE(SUM(downlink), 0) AS downlink,
                        COALESCE(SUM(weighted), 0) AS weighted
                 FROM traffic_daily WHERE day = ?",
            )
            .bind(day)
            .fetch_one(pool)
            .await
            .unwrap()
        }

        async fn raw_node_totals(pool: &SqlitePool, day: &str) -> Totals {
            sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0) AS uplink,
                        COALESCE(SUM(downlink), 0) AS downlink,
                        COALESCE(SUM(weighted), 0) AS weighted
                 FROM traffic_node_daily WHERE day = ?",
            )
            .bind(day)
            .fetch_one(pool)
            .await
            .unwrap()
        }

        async fn raw_legacy_totals(pool: &SqlitePool, day: &str) -> Totals {
            sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0) AS uplink,
                        COALESCE(SUM(downlink), 0) AS downlink,
                        COALESCE(SUM(weighted), 0) AS weighted
                 FROM traffic_daily WHERE day = ? AND instr(subject, '@') > 0",
            )
            .bind(day)
            .fetch_one(pool)
            .await
            .unwrap()
        }

        async fn rollup_totals(pool: &SqlitePool, scope: &str, day: &str) -> Totals {
            sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0) AS uplink,
                        COALESCE(SUM(downlink), 0) AS downlink,
                        COALESCE(SUM(weighted), 0) AS weighted
                 FROM traffic_daily_rollup WHERE scope = ? AND day = ?",
            )
            .bind(scope)
            .bind(day)
            .fetch_one(pool)
            .await
            .unwrap()
        }

        type RollupRow = (String, i64, i64, i64);

        /// 汇总表里某个 scope 的逐行数据：`(key, uplink, downlink, weighted)`。
        async fn rollup_rows(pool: &SqlitePool, scope: &str, day: &str) -> Vec<RollupRow> {
            sqlx::query_as(
                "SELECT key, uplink, downlink, weighted
                 FROM traffic_daily_rollup
                 WHERE scope = ? AND day = ?
                 ORDER BY key",
            )
            .bind(scope)
            .bind(day)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 直接聚合 `traffic_daily`，key 就是 subject。
        async fn raw_subject_rows(pool: &SqlitePool, day: &str) -> Vec<RollupRow> {
            sqlx::query_as(
                "SELECT subject AS key,
                        COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_daily WHERE day = ?
                 GROUP BY subject ORDER BY subject",
            )
            .bind(day)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 直接聚合 `traffic_daily`，key 就是 server_id。
        async fn raw_server_rows(pool: &SqlitePool, day: &str) -> Vec<RollupRow> {
            sqlx::query_as(
                "SELECT server_id AS key,
                        COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_daily WHERE day = ?
                 GROUP BY server_id ORDER BY server_id",
            )
            .bind(day)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 直接聚合 `traffic_node_daily`，key 必须与触发器拼法一致。
        async fn raw_node_rows(pool: &SqlitePool, day: &str) -> Vec<RollupRow> {
            sqlx::query_as(
                "SELECT server_id || char(31) || node_tag AS key,
                        COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_node_daily WHERE day = ?
                 GROUP BY server_id, node_tag ORDER BY key",
            )
            .bind(day)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 直接聚合带 `@` 的历史行，key 必须与 `legacy` scope 一致。
        async fn raw_legacy_rows(pool: &SqlitePool, day: &str) -> Vec<RollupRow> {
            sqlx::query_as(
                "SELECT server_id || char(31) ||
                        substr(subject, instr(subject, '@') + 1) AS key,
                        COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_daily
                 WHERE day = ? AND instr(subject, '@') > 0
                 GROUP BY server_id, substr(subject, instr(subject, '@') + 1)
                 ORDER BY key",
            )
            .bind(day)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        async fn rollup_snapshot(
            pool: &SqlitePool,
        ) -> Vec<(String, String, String, i64, i64, i64)> {
            sqlx::query_as(
                "SELECT scope, day, key, uplink, downlink, weighted
                 FROM traffic_daily_rollup ORDER BY scope, day, key",
            )
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 随机 5 天：每个 scope 的逐字段总和必须与直接聚合原始表完全相等。
        /// 同时覆盖历史 `user@tag` 行的 `legacy` 兜底口径。
        #[tokio::test]
        async fn rollup_matches_raw_aggregates_for_five_days() {
            let pool = setup().await;
            let days = [
                "2026-10-01",
                "2026-10-17",
                "2026-11-08",
                "2026-11-20",
                "2026-11-21",
            ];
            for (index, day) in days.iter().enumerate() {
                let base = index as u64;
                seed(&pool, day, "s-1", "u-1", (10 + base, 20 + base, 30 + base)).await;
                seed(&pool, day, "s-1", "u-2", (1, 2, 3)).await;
                // 历史格式：subject 带 @，用于 legacy scope。
                seed(
                    &pool,
                    day,
                    "s-1",
                    "legacy@node-a",
                    (5 + base, 6 + base, 11 + base),
                )
                .await;
                seed(&pool, day, "s-2", "u-1", (7, 8, 9)).await;
                seed_node(&pool, day, "s-1", "node-a", "u-1", (3, 4, 5)).await;
                seed_node(&pool, day, "s-1", "node-a", "", (6, 7, 8)).await;
                seed_node(&pool, day, "s-2", "node-b", "u-1", (9, 10, 11)).await;
            }

            for day in days {
                let raw = raw_totals(&pool, day).await;
                assert_eq!(
                    rollup_totals(&pool, SCOPE_SERVER, day).await,
                    raw,
                    "server scope 必须等于 traffic_daily 总和（{day}）"
                );
                assert_eq!(
                    rollup_totals(&pool, SCOPE_SUBJECT, day).await,
                    raw,
                    "subject scope 必须等于 traffic_daily 总和（{day}）"
                );
                assert_eq!(
                    rollup_totals(&pool, SCOPE_NODE, day).await,
                    raw_node_totals(&pool, day).await,
                    "node scope 必须等于 traffic_node_daily 总和（{day}）"
                );
                assert_eq!(
                    rollup_totals(&pool, SCOPE_LEGACY, day).await,
                    raw_legacy_totals(&pool, day).await,
                    "legacy scope 必须等于带 @ 的历史行总和（{day}）"
                );

                // 「逐字段」不只是总和：逐个 key 的 3 个字段也要与直接聚合相等。
                assert_eq!(
                    rollup_rows(&pool, SCOPE_SUBJECT, day).await,
                    raw_subject_rows(&pool, day).await,
                    "subject scope 逐 key 必须相等（{day}）"
                );
                assert_eq!(
                    rollup_rows(&pool, SCOPE_SERVER, day).await,
                    raw_server_rows(&pool, day).await,
                    "server scope 逐 key 必须相等（{day}）"
                );
                assert_eq!(
                    rollup_rows(&pool, SCOPE_NODE, day).await,
                    raw_node_rows(&pool, day).await,
                    "node scope 逐 key 必须相等（{day}）"
                );
                assert_eq!(
                    rollup_rows(&pool, SCOPE_LEGACY, day).await,
                    raw_legacy_rows(&pool, day).await,
                    "legacy scope 逐 key 必须相等（{day}）"
                );
            }
            assert!(is_consistent(&pool).await.unwrap());
        }

        /// 显式修正 / 删除历史流量后，汇总用负增量跟上；不需要手工重建。
        #[tokio::test]
        async fn rollup_follows_explicit_history_updates_and_deletes() {
            let pool = setup().await;
            let day = "2026-11-21";
            seed(&pool, day, "s-1", "u-1", (10, 20, 30)).await;
            seed(&pool, day, "s-1", "legacy@node-a", (5, 6, 11)).await;
            seed_node(&pool, day, "s-1", "node-a", "u-1", (3, 4, 5)).await;
            seed_node(&pool, day, "s-1", "node-a", "", (6, 7, 8)).await;

            // 修正一条历史用户流量。
            sqlx::query(
                "UPDATE traffic_daily
                 SET uplink = 100, downlink = 200, weighted = 300
                 WHERE day = ? AND server_id = 's-1' AND subject = 'u-1'",
            )
            .bind(day)
            .execute(&pool)
            .await
            .unwrap();
            assert_eq!(
                rollup_totals(&pool, SCOPE_SUBJECT, day).await,
                raw_totals(&pool, day).await
            );

            // 删除节点切片：node 汇总行归零后必须被删除，否则协议归属的
            // NOT EXISTS 会把历史 legacy 行误判成「已有节点切片」。
            sqlx::query("DELETE FROM traffic_node_daily WHERE day = ?")
                .bind(day)
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                rollup_totals(&pool, SCOPE_NODE, day).await,
                Totals::default()
            );
            let node_rows: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM traffic_daily_rollup WHERE scope = 'node' AND day = ?",
            )
            .bind(day)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(node_rows, 0, "原始节点行全部删除后不能留下 0 汇总行");
            assert_eq!(
                rollup_totals(&pool, SCOPE_LEGACY, day).await,
                raw_legacy_totals(&pool, day).await
            );

            // 删除用户日账本后，server/subject/legacy 三个 scope 都要随之回退。
            sqlx::query("DELETE FROM traffic_daily WHERE day = ? AND subject = 'u-1'")
                .bind(day)
                .execute(&pool)
                .await
                .unwrap();
            let raw = raw_totals(&pool, day).await;
            assert_eq!(rollup_totals(&pool, SCOPE_SERVER, day).await, raw);
            assert_eq!(rollup_totals(&pool, SCOPE_SUBJECT, day).await, raw);
            assert_eq!(
                rollup_totals(&pool, SCOPE_LEGACY, day).await,
                raw_legacy_totals(&pool, day).await
            );
            assert!(is_consistent(&pool).await.unwrap());
        }

        /// 回填幂等：同一份原始数据重建两次，汇总逐行相同；损坏后能自动修复。
        #[tokio::test]
        async fn rebuild_is_idempotent_and_repairs_a_damaged_rollup() {
            let pool = setup().await;
            for (index, day) in ["2026-11-19", "2026-11-20", "2026-11-21"]
                .iter()
                .enumerate()
            {
                let base = index as u64;
                seed(&pool, day, "s-1", "u-1", (10 + base, 20 + base, 30 + base)).await;
                seed(&pool, day, "s-2", "legacy@node-b", (1, 2, 3)).await;
                seed_node(&pool, day, "s-2", "node-b", "u-1", (4, 5, 6)).await;
            }

            let expected = rollup_snapshot(&pool).await;
            let generation_before = generation(&pool).await.unwrap();
            assert!(!ensure_backfilled(&pool).await.unwrap(), "一致时不应重建");
            assert_eq!(rollup_snapshot(&pool).await, expected);

            // 人为破坏汇总，模拟绕过触发器的大批量导入 / 恢复后缺数据。
            sqlx::query("UPDATE traffic_daily_rollup SET uplink = 0, downlink = 0, weighted = 0")
                .execute(&pool)
                .await
                .unwrap();
            assert!(!is_consistent(&pool).await.unwrap());
            assert!(ensure_backfilled(&pool).await.unwrap(), "不一致时必须重建");
            assert!(is_consistent(&pool).await.unwrap());
            assert_eq!(
                rollup_snapshot(&pool).await,
                expected,
                "重建结果必须与触发器维护的结果逐行相等"
            );
            assert!(
                generation(&pool).await.unwrap() > generation_before,
                "重建必须递增代际（诊断/测试）"
            );

            rebuild(&pool).await.unwrap();
            assert_eq!(rollup_snapshot(&pool).await, expected, "重复重建必须幂等");
        }

        /// 跨日边界按 UTC+8 业务日切：UTC 15:59:59 仍算当天，16:00:00 进下一天。
        #[tokio::test]
        async fn rollup_days_follow_the_utc8_business_boundary() {
            let pool = setup().await;
            let before = chrono::DateTime::parse_from_rfc3339("2026-11-21T15:59:59Z")
                .unwrap()
                .timestamp();
            let after = chrono::DateTime::parse_from_rfc3339("2026-11-21T16:00:00Z")
                .unwrap()
                .timestamp();
            let before_day = crate::time::business_date(before);
            let after_day = crate::time::business_date(after);
            assert_eq!(before_day, "2026-11-21");
            assert_eq!(after_day, "2026-11-22");

            seed(&pool, &before_day, "s-1", "u-1", (1, 2, 3)).await;
            seed(&pool, &after_day, "s-1", "u-1", (10, 20, 30)).await;

            assert_eq!(
                rollup_totals(&pool, SCOPE_SERVER, &before_day).await,
                Totals {
                    uplink: 1,
                    downlink: 2,
                    weighted: 3
                }
            );
            assert_eq!(
                rollup_totals(&pool, SCOPE_SERVER, &after_day).await,
                Totals {
                    uplink: 10,
                    downlink: 20,
                    weighted: 30
                }
            );
            assert_eq!(
                rollup_snapshot(&pool).await.len(),
                4,
                "两天 × (server + subject) 共 4 行，不能跨日串账"
            );
            assert!(is_consistent(&pool).await.unwrap());
        }
    }
}

pub mod nodes {
    use std::collections::HashSet;

    use serde::Serialize;
    use sqlx::QueryBuilder;

    use super::*;

    /// 同一 `servers.address` 上重复的显式对外端口；用于 400 提示冲突的服务器名。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct PublicPortConflict {
        pub node_id: String,
        pub node_name: String,
        pub node_tag: String,
        pub server_id: String,
        pub server_name: String,
    }

    pub struct NewNode {
        /// 留空时自动生成 `<protocol>-<随机后缀>`。
        pub tag: Option<String>,
        pub name: String,
        pub protocol: String,
        pub transport: String,
        pub security: String,
        pub port: i64,
        /// 订阅里的对外端口；`None` = 与 `port` 相同。
        pub public_port: Option<i64>,
        pub config_json: String,
        pub enabled: bool,
        pub cert_id: Option<String>,
        /// 带宽上限（kbps）；`None` / 0 = 不限。
        pub bandwidth_kbps: Option<i64>,
        /// 标签（已 trim/去重/校验），落库为 JSON 数组文本。
        pub tags: Vec<String>,
        /// 地区单值；`None` = 未设置。
        pub region: Option<String>,
    }

    #[derive(Default)]
    pub struct UpdateNode {
        pub tag: Option<String>,
        pub name: Option<String>,
        pub protocol: Option<String>,
        pub transport: Option<String>,
        pub security: Option<String>,
        pub port: Option<i64>,
        /// 三态：缺失 = 不改，`Null` = 恢复与 `port` 相同，`Value` = 指定对外端口。
        pub public_port: Patch<i64>,
        pub config_json: Option<String>,
        pub enabled: Option<bool>,
        /// 三态：缺失 = 不改，`Null` = 解绑，`Value` = 绑定指定证书。
        pub cert_id: Patch<String>,
        /// `None` = 不改；`Some(0)` = 取消限速。
        pub bandwidth_kbps: Option<i64>,
        /// `None` = 不改；`Some([])` = 清空标签。
        pub tags: Option<Vec<String>>,
        /// 三态：缺失 = 不改，`Null` = 清空地区，`Value` = 设置地区。
        pub region: Patch<String>,
    }

    pub async fn create(
        pool: &SqlitePool,
        server_id: &str,
        input: NewNode,
    ) -> anyhow::Result<Node> {
        let id = Uuid::new_v4().to_string();
        let tag = match input.tag.as_deref().map(str::trim) {
            Some(tag) if !tag.is_empty() => tag.to_string(),
            _ => {
                let suffix = &Uuid::new_v4().simple().to_string()[..8];
                format!("{}-{suffix}", input.protocol.trim().to_ascii_lowercase())
            }
        };
        // `@` 是 stats email 的用户/节点分隔符，含 `@` 的 tag 会让旧流量归因错位。
        validate_node_tag(&tag)?;
        sqlx::query(
            "INSERT INTO nodes
                (id, server_id, tag, name, protocol, transport, security, port, public_port,
                 config_json, enabled, cert_id, bandwidth_kbps, tags, region, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(server_id)
        .bind(&tag)
        .bind(&input.name)
        .bind(input.protocol.trim().to_ascii_lowercase())
        .bind(input.transport.trim().to_ascii_lowercase())
        .bind(input.security.trim().to_ascii_lowercase())
        .bind(input.port)
        .bind(input.public_port)
        .bind(&input.config_json)
        .bind(i64::from(input.enabled))
        .bind(&input.cert_id)
        .bind(input.bandwidth_kbps)
        .bind(serde_json::to_string(&input.tags)?)
        .bind(input.region)
        .bind(now())
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("节点创建后读取失败"))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Node>> {
        Ok(
            sqlx::query_as::<_, Node>("SELECT * FROM nodes WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 同一服务器上占用该端口的节点（含已停用节点）。
    ///
    /// 转发监听端口不能与节点端口冲突；停用节点也算占用，因为随时可能被重新启用，
    /// 若允许共用端口，恢复节点时才会暴露冲突。
    pub async fn find_by_port(
        pool: &SqlitePool,
        server_id: &str,
        port: i64,
    ) -> anyhow::Result<Option<Node>> {
        Ok(sqlx::query_as::<_, Node>(
            "SELECT * FROM nodes WHERE server_id = ? AND port = ? LIMIT 1",
        )
        .bind(server_id)
        .bind(port)
        .fetch_optional(pool)
        .await?)
    }

    /// 同一服务器上占用该端口的**其它**节点（含停用节点）。
    ///
    /// `exclude_node_id` 用于 PATCH：节点自身的端口不算冲突。节点唯一性以
    /// 入站监听端口 `nodes.port` 为准，与协议 / 传输 / 安全层无关——同一台
    /// 机器的同一个端口只能被一个入站监听。
    pub async fn find_by_port_excluding(
        pool: &SqlitePool,
        server_id: &str,
        port: i64,
        exclude_node_id: Option<&str>,
    ) -> anyhow::Result<Option<Node>> {
        Ok(sqlx::query_as::<_, Node>(
            "SELECT * FROM nodes
             WHERE server_id = ? AND port = ? AND id <> COALESCE(?, '')
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1",
        )
        .bind(server_id)
        .bind(port)
        .bind(exclude_node_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 同一公网地址上，另一个节点是否已经占用了这个**显式**对外端口。
    ///
    /// NAT 共用 IP 时，两台服务器上的节点可能把不同的内网端口映射到同一个公网端口，
    /// 用户侧最终连的是同一个 `address:public_port`，必须提前拒绝。
    ///
    /// 只比较显式写入的 `public_port`：`NULL` 表示「与自己的 `port` 相同」，
    /// 它属于各自主机的端口空间，本轮不拿它和别的节点的显式对外端口比较
    /// （不同主机、端口空间不同）。
    ///
    /// `exclude_node_id` 用于 PATCH：节点自己的值不算冲突。
    pub async fn find_public_port_conflict(
        pool: &SqlitePool,
        address: &str,
        public_port: i64,
        exclude_node_id: Option<&str>,
    ) -> anyhow::Result<Option<PublicPortConflict>> {
        Ok(sqlx::query_as::<_, PublicPortConflict>(
            "SELECT n.id AS node_id, n.name AS node_name, n.tag AS node_tag,
                    s.id AS server_id, s.name AS server_name
             FROM nodes n
             JOIN servers s ON s.id = n.server_id
             WHERE s.address = ?
               AND n.public_port = ?
               AND n.id <> COALESCE(?, '')
             ORDER BY s.created_at ASC, s.rowid ASC, n.created_at ASC, n.rowid ASC
             LIMIT 1",
        )
        .bind(address.trim())
        .bind(public_port)
        .bind(exclude_node_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 节点总数（含停用）。管理端口径；公开状态页只统计可见服务器的节点，
    /// 见 [`super::stats::public_summary`] 内的 JOIN。
    pub async fn count(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM nodes")
            .fetch_one(pool)
            .await?)
    }

    /// 每台服务器上**启用**的入站数量（公开节点详情页 `inbound_count`）。
    ///
    /// 一次 `GROUP BY server_id` 查完所有服务器（没有 N+1）；只读计数，
    /// 不读协议 / 端口 / tag / 配置，公开页拿不到任何拓扑细节。
    /// 命中 `idx_nodes_server_created(server_id)` 的前缀扫描，不做整表全扫。
    pub async fn enabled_counts_by_server(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<ServerInboundCount>> {
        Ok(sqlx::query_as::<_, ServerInboundCount>(
            "SELECT server_id, COUNT(*) AS inbound_count
             FROM nodes
             WHERE enabled = 1
             GROUP BY server_id",
        )
        .fetch_all(pool)
        .await?)
    }

    pub async fn list_by_server(pool: &SqlitePool, server_id: &str) -> anyhow::Result<Vec<Node>> {
        Ok(sqlx::query_as::<_, Node>(
            "SELECT * FROM nodes WHERE server_id = ? ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    pub async fn list_enabled_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<Node>> {
        Ok(sqlx::query_as::<_, Node>(
            "SELECT * FROM nodes WHERE server_id = ? AND enabled = 1
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 订阅用：所有服务器下启用的节点，并带出服务器地址。
    ///
    /// JOIN 天然满足「所属服务器必须存在」；否则节点在库里就是孤儿，不该出现在订阅里。
    /// 全局节点列表（跨服务器），供管理端的选择器使用。
    ///
    /// `server_address` 只读、随查询 JOIN 带出：建链时可直接用它回填目标地址，
    /// 不需要再加一次服务器列表查询。
    pub async fn list_all(pool: &SqlitePool) -> anyhow::Result<Vec<crate::models::NodeListItem>> {
        Ok(sqlx::query_as::<_, crate::models::NodeListItem>(
            "SELECT n.*, s.name AS server_name, s.address AS server_address
             FROM nodes n
             JOIN servers s ON s.id = n.server_id
             ORDER BY s.created_at ASC, s.rowid ASC,
                      n.created_at ASC, n.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 节点列表筛选条件；全部为 `None` 表示不过滤（旧行为）。
    ///
    /// 值由调用方先做 trim / 小写归一；凭证比较规则固定：
    /// * `tag`：命中节点 `tags` 数组中的某一项（精确匹配，大小写敏感）；
    /// * `region`：精确匹配且大小写不敏感（与旧版前端过滤一致）；
    /// * `protocol`：大小写不敏感；
    /// * `enabled`：按启用状态精确匹配，停用节点不会被漏掉。
    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct NodeFilter {
        pub server_id: Option<String>,
        pub tag: Option<String>,
        pub region: Option<String>,
        pub protocol: Option<String>,
        pub enabled: Option<bool>,
    }

    impl NodeFilter {
        /// 单条节点是否满足全部筛选条件（条件之间是 AND）。
        pub fn matches(&self, node: &Node) -> bool {
            if let Some(server_id) = &self.server_id {
                if node.server_id != *server_id {
                    return false;
                }
            }
            if let Some(protocol) = &self.protocol {
                if !node.protocol.eq_ignore_ascii_case(protocol) {
                    return false;
                }
            }
            if let Some(tag) = &self.tag {
                if !node.tag_list().iter().any(|item| item == tag) {
                    return false;
                }
            }
            if let Some(region) = &self.region {
                if !node
                    .region
                    .as_deref()
                    .is_some_and(|item| item.eq_ignore_ascii_case(region))
                {
                    return false;
                }
            }
            if let Some(enabled) = self.enabled {
                if (node.enabled != 0) != enabled {
                    return false;
                }
            }
            true
        }
    }

    /// 一页节点；`total` 是筛选后的总条数（不是本页条数）。
    #[derive(Debug, Clone, PartialEq, Serialize)]
    pub struct NodePage<T> {
        pub items: Vec<T>,
        pub total: i64,
        pub page: i64,
        pub per_page: i64,
    }

    /// 对已筛选的完整集合做内存分页：page 从 1 开始，越界页返回空 `items`
    /// 但保留正确的 `total`。`per_page` 在这里再夹一次；HTTP 层负责拒绝非法值。
    fn paginate<T>(items: Vec<T>, page: i64, per_page: i64) -> NodePage<T> {
        let total = items.len() as i64;
        let page = page.max(1);
        let per_page = per_page.clamp(1, 200);
        let skip = usize::try_from((page - 1).saturating_mul(per_page)).unwrap_or(usize::MAX);
        NodePage {
            items: items
                .into_iter()
                .skip(skip)
                .take(per_page as usize)
                .collect(),
            total,
            page,
            per_page,
        }
    }

    /// 单台服务器（或某台服务器下）的节点分页。
    ///
    /// 条件分成两段处理：
    /// * `server_id` / `protocol` / `enabled` 能直接下推到 SQL，交给
    ///   `nodes(server_id, created_at)` 等索引，避免每页都把整张 `nodes`
    ///   读出来再丢；
    /// * `tag`（`tags` 是 JSON 数组文本，需要 JSON1 解析）与 `region`
    ///   （大小写不敏感）仍在内存里判断，保持与旧版 `matches_filter` 完全
    ///   一致的语义，也不引入 JSON1 依赖。
    ///
    /// `total` 仍由同一份筛选结果 `len()` 得到：列表和 total 永远共用条件，
    /// 不会出现「total 走 COUNT 另一套 WHERE」的偏差。分页是内存里的
    /// `skip/take`，SQL 没有 `OFFSET`，所以翻到第 20 页和第一页的库内代价相同。
    pub async fn list_page(
        pool: &SqlitePool,
        filter: &NodeFilter,
        page: i64,
        per_page: i64,
    ) -> anyhow::Result<NodePage<Node>> {
        let rows = fetch_nodes(pool, filter).await?;
        let matched: Vec<Node> = rows
            .into_iter()
            .filter(|node| filter.matches(node))
            .collect();
        Ok(paginate(matched, page, per_page))
    }

    /// 把能下推的条件拼进 WHERE；片段全是静态字符串，值一律走绑定参数
    /// （`enabled` 只拼 `0` / `<> 0` 两个字面量，没有用户输入）。
    fn push_node_sql_filters(sql: &mut String, filter: &NodeFilter, alias: &str) {
        if filter.server_id.is_some() {
            sql.push_str(&format!(" AND {alias}.server_id = ?"));
        }
        if filter.protocol.is_some() {
            sql.push_str(&format!(" AND {alias}.protocol = ?"));
        }
        if let Some(enabled) = filter.enabled {
            // 与 NodeFilter::matches 的 `(enabled != 0) == enabled` 完全等价：
            // 旧数据里万一出现 2 之类的非 0 值，仍按「启用」处理。
            sql.push_str(" AND ");
            sql.push_str(alias);
            sql.push_str(if enabled {
                ".enabled <> 0"
            } else {
                ".enabled = 0"
            });
        }
    }

    async fn fetch_nodes(pool: &SqlitePool, filter: &NodeFilter) -> anyhow::Result<Vec<Node>> {
        let mut sql = String::from("SELECT * FROM nodes WHERE 1 = 1");
        push_node_sql_filters(&mut sql, filter, "nodes");
        sql.push_str(" ORDER BY created_at ASC, rowid ASC");
        let mut query = sqlx::query_as::<_, Node>(&sql);
        if let Some(server_id) = &filter.server_id {
            query = query.bind(server_id);
        }
        if let Some(protocol) = &filter.protocol {
            query = query.bind(protocol.to_ascii_lowercase());
        }
        Ok(query.fetch_all(pool).await?)
    }

    /// 跨服务器全局列表分页；每行额外带 `server_name` / `server_address`。
    pub async fn list_all_page(
        pool: &SqlitePool,
        filter: &NodeFilter,
        page: i64,
        per_page: i64,
    ) -> anyhow::Result<NodePage<crate::models::NodeListItem>> {
        let mut sql = String::from(
            "SELECT n.*, s.name AS server_name, s.address AS server_address
             FROM nodes n
             JOIN servers s ON s.id = n.server_id
             WHERE 1 = 1",
        );
        push_node_sql_filters(&mut sql, filter, "n");
        sql.push_str(
            " ORDER BY s.created_at ASC, s.rowid ASC,
                      n.created_at ASC, n.rowid ASC",
        );
        let mut query = sqlx::query_as::<_, crate::models::NodeListItem>(&sql);
        if let Some(server_id) = &filter.server_id {
            query = query.bind(server_id);
        }
        if let Some(protocol) = &filter.protocol {
            query = query.bind(protocol.to_ascii_lowercase());
        }
        let rows = query.fetch_all(pool).await?;
        let matched: Vec<crate::models::NodeListItem> = rows
            .into_iter()
            .filter(|item| filter.matches(&item.node))
            .collect();
        Ok(paginate(matched, page, per_page))
    }

    pub async fn list_enabled_with_server(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<NodeWithServer>> {
        Ok(sqlx::query_as::<_, NodeWithServer>(
            "SELECT n.*, s.address AS server_address
             FROM nodes n
             JOIN servers s ON s.id = n.server_id
             WHERE n.enabled = 1
             ORDER BY n.created_at ASC, n.rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 只更新传入的字段；返回更新后的节点，不存在返回 `None`。
    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateNode,
    ) -> anyhow::Result<Option<Node>> {
        if let Some(tag) = input.tag.as_deref() {
            validate_node_tag(tag)?;
        }
        let res = sqlx::query(
            "UPDATE nodes SET
                tag = COALESCE(?, tag),
                name = COALESCE(?, name),
                protocol = COALESCE(?, protocol),
                transport = COALESCE(?, transport),
                security = COALESCE(?, security),
                port = COALESCE(?, port),
                public_port = CASE WHEN ? THEN ? ELSE public_port END,
                config_json = COALESCE(?, config_json),
                enabled = COALESCE(?, enabled),
                cert_id = CASE WHEN ? THEN ? ELSE cert_id END,
                bandwidth_kbps = COALESCE(?, bandwidth_kbps),
                tags = COALESCE(?, tags),
                region = CASE WHEN ? THEN ? ELSE region END
             WHERE id = ?",
        )
        .bind(input.tag)
        .bind(input.name)
        .bind(input.protocol)
        .bind(input.transport)
        .bind(input.security)
        .bind(input.port)
        .bind(i64::from(input.public_port.is_set()))
        .bind(input.public_port.value())
        .bind(input.config_json)
        .bind(input.enabled.map(i64::from))
        .bind(i64::from(input.cert_id.is_set()))
        .bind(input.cert_id.value())
        .bind(input.bandwidth_kbps)
        .bind(
            input
                .tags
                .as_deref()
                .map(serde_json::to_string)
                .transpose()?,
        )
        .bind(i64::from(input.region.is_set()))
        .bind(input.region.value())
        .bind(id)
        .execute(pool)
        .await?;

        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    /// 这批 id 里哪些在库里不存在；套餐节点范围校验用。
    ///
    /// 外键会在写入时报错，但业务层需要的是「400 + 中文提示」，所以先查一次。
    pub async fn missing_ids(pool: &SqlitePool, ids: &[String]) -> anyhow::Result<Vec<String>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::new("SELECT id FROM nodes WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let found: Vec<String> = builder.build_query_scalar().fetch_all(pool).await?;
        let found: HashSet<&str> = found.iter().map(String::as_str).collect();
        Ok(ids
            .iter()
            .filter(|id| !found.contains(id.as_str()))
            .cloned()
            .collect())
    }

    /// 返回是否真的删掉了一行。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM nodes WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn create_server(pool: &SqlitePool, name: &str, address: &str) -> String {
            super::super::servers::create(pool, name, address, "external")
                .await
                .unwrap()
                .0
                .id
        }

        async fn create_node(
            pool: &SqlitePool,
            server_id: &str,
            port: i64,
            public_port: Option<i64>,
        ) -> Node {
            create(
                pool,
                server_id,
                NewNode {
                    tag: Some(format!("n-{port}")),
                    name: format!("节点-{port}"),
                    protocol: "vless".into(),
                    transport: "tcp".into(),
                    security: "none".into(),
                    port,
                    public_port,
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
        }

        #[tokio::test]
        async fn tag_with_at_is_rejected_on_create_and_update() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1", "1.2.3.4").await;

            let error = create(
                &pool,
                &server,
                NewNode {
                    tag: Some("legacy@node".into()),
                    name: "历史节点".into(),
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
            .unwrap_err();
            let domain = error
                .downcast_ref::<crate::error::DomainError>()
                .expect("必须带可翻译错误码");
            assert_eq!(domain.code, "node.tag_invalid");
            assert_eq!(domain.params["tag"], "legacy@node");

            // 更新路径同样拒绝，且不影响既有节点本身。
            let node = create_node(&pool, &server, 8443, None).await;
            let error = update(
                &pool,
                &node.id,
                UpdateNode {
                    tag: Some("new@tag".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                error
                    .downcast_ref::<crate::error::DomainError>()
                    .unwrap()
                    .code,
                "node.tag_invalid"
            );
            assert_eq!(
                find_by_id(&pool, &node.id).await.unwrap().unwrap().tag,
                node.tag,
                "拒绝后不能改掉原 tag"
            );

            // 正常 tag 的更新不受影响。
            let renamed = update(
                &pool,
                &node.id,
                UpdateNode {
                    tag: Some("new-tag".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(renamed.tag, "new-tag");
        }

        #[tokio::test]
        async fn public_port_round_trips_and_can_be_cleared() {
            let pool = setup().await;
            let server = create_server(&pool, "hk-1", "1.2.3.4").await;

            // NULL：旧行为，必须原样读回 None。
            let node = create_node(&pool, &server, 443, None).await;
            assert_eq!(node.public_port, None);
            let read = find_by_id(&pool, &node.id).await.unwrap().unwrap();
            assert_eq!(read.public_port, None, "NULL 落库后必须仍是 NULL");

            // 设置对外端口。
            let updated = update(
                &pool,
                &node.id,
                UpdateNode {
                    public_port: Patch::Value(40001),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(updated.public_port, Some(40001));
            assert_eq!(updated.port, 443, "监听端口不能被对外端口覆盖");
            assert_eq!(
                find_by_id(&pool, &node.id)
                    .await
                    .unwrap()
                    .unwrap()
                    .public_port,
                Some(40001)
            );

            // Null = 恢复与 port 相同。
            let cleared = update(
                &pool,
                &node.id,
                UpdateNode {
                    public_port: Patch::Null,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(cleared.public_port, None);
        }

        #[tokio::test]
        async fn public_port_conflict_is_scoped_to_the_same_address() {
            let pool = setup().await;
            let a = create_server(&pool, "nat-a", "203.0.113.9").await;
            let b = create_server(&pool, "nat-b", "203.0.113.9").await;
            let other = create_server(&pool, "other", "198.51.100.1").await;

            let first = create_node(&pool, &a, 443, Some(40001)).await;
            let second = create_node(&pool, &b, 8443, Some(40001)).await;
            create_node(&pool, &other, 443, Some(40001)).await;

            let conflict = find_public_port_conflict(&pool, "203.0.113.9", 40001, None)
                .await
                .unwrap()
                .expect("同一公网地址 + 同一显式对外端口必须冲突");
            assert_eq!(conflict.node_id, first.id, "按创建顺序返回第一个冲突");
            assert_eq!(conflict.server_name, "nat-a");

            // 排除自己后仍能找到另一个冲突节点。
            let conflict = find_public_port_conflict(&pool, "203.0.113.9", 40001, Some(&first.id))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(conflict.node_id, second.id);

            // 不同地址的同名端口不冲突。
            assert!(
                find_public_port_conflict(&pool, "198.51.100.2", 40001, None)
                    .await
                    .unwrap()
                    .is_none()
            );

            // NULL 不参与显式对外端口冲突。
            let null_node = create_node(&pool, &a, 9000, None).await;
            assert!(find_public_port_conflict(&pool, "203.0.113.9", 9000, None)
                .await
                .unwrap()
                .is_none());
            assert_eq!(null_node.public_port, None);
        }
    }
}

/// 单跳 TCP 端口转发：规则 CRUD + 心跳运行状态缓存。
///
/// 规则和运行状态分两张表：规则是管理员写的期望态，状态是 Agent 每轮心跳
/// 覆盖的观测值。列表接口在 [`list_with_status`] 里按 `forward_id` 合并。
pub mod forwards {
    use std::collections::HashMap;

    use serde::Serialize;
    use sqlx::QueryBuilder;

    use super::*;

    /// 「待对齐」基线：计费在服务器离线时打开，下一次采样只把基线对齐到
    /// 新鲜心跳，不把离线期间的累计增量补记进套餐。
    pub const PENDING_TRAFFIC_BASELINE: i64 = -1;

    pub struct NewForward {
        pub name: String,
        pub listen_port: i64,
        pub target_host: String,
        pub target_port: i64,
        pub enabled: bool,
        /// 是否把流量计入创建者套餐；管理员创建（无 owner）时置 1 也不会计费。
        pub count_traffic: bool,
        /// 已通过 `engine::normalize` 校验的引擎名（`native` / `realm` / `nftables`）。
        pub engine: String,
        /// 已通过 `protocol::normalize_forward` 校验的协议名（`tcp` / `udp` / `both`）。
        ///
        /// 旧的 `udp` 列由仓储按它同步写成镜像值，只用于兼容旧 API/旧 Agent。
        pub protocol: String,
        /// 是否在连上目标后先写 PROXY protocol v2 头（协议 28）。
        pub proxy_protocol: bool,
    }

    #[derive(Default)]
    pub struct UpdateForward {
        pub name: Option<String>,
        pub listen_port: Option<i64>,
        pub target_host: Option<String>,
        pub target_port: Option<i64>,
        pub enabled: Option<bool>,
        /// `None` = 不改；`Some` 直接覆盖计费开关。
        pub count_traffic: Option<bool>,
        /// `None` = 不改；`Some` 必须已通过 `engine::normalize` 校验。
        pub engine: Option<String>,
        /// `None` = 不改；`Some` 必须已通过 `protocol::normalize_forward` 校验。
        /// 改动时仓储会同步旧的 `udp` 镜像列。
        pub protocol: Option<String>,
        /// `None` = 不改；`Some` 直接覆盖 PROXY protocol v2 开关。
        pub proxy_protocol: Option<bool>,
    }

    /// 心跳里一条转发状态落库前的形态（领域层不依赖 proto）。
    pub struct NewForwardStatus {
        pub forward_id: String,
        pub listening: bool,
        pub error: String,
        /// 目标可达性；`None` = 本轮没探测 / 旧 Agent 没上报。
        pub target_ok: Option<bool>,
        /// 加密链握手失败原因码；`None` = 未探测 / 成功 / 旧 Agent 没上报。
        pub target_error: Option<String>,
        /// 逐目标探测结果；空 = 未探测（存 NULL），不能写成 0ms。
        pub targets: Vec<NewTargetProbe>,
        /// Agent 统计的入方向累计字节；`None` = 没有数据源 / 旧 Agent。
        pub traffic_in: Option<u64>,
        /// Agent 统计的出方向累计字节；nftables / realm 为 `None`。
        pub traffic_out: Option<u64>,
        /// 自监听启动以来累计的目标探测次数；`None` = 未探测 / 旧 Agent。
        pub probe_attempts: Option<u64>,
        /// 上述探测中失败的累计次数；`None` = 未知（绝不是 0）。
        pub probe_failures: Option<u64>,
    }

    /// 心跳里一个 target 的探测结果（与线协议的 `TargetProbe` 同形，
    /// 但领域层不依赖 proto，所以单独定义）。
    #[derive(Debug, Clone, Serialize)]
    pub struct NewTargetProbe {
        pub server_id: String,
        pub ok: bool,
        pub latency_ms: Option<u32>,
        /// Agent 上报的「当前选中」（协议 30）。
        ///
        /// `None` 不输出键：旧 Agent / 没有单一选中项时，落库 JSON 与协议 29
        /// 逐字节一致；`Some(true/false)` 才多出 `"active"` 字段。
        #[serde(skip_serializing_if = "Option::is_none")]
        pub active: Option<bool>,
    }

    /// 在调用方已开启的 `BEGIN IMMEDIATE` 事务里插入规则。
    ///
    /// `quota_limit`：用户自助转发传 `Some`，在同一事务里复核配额；管理员
    /// 创建传 `None`。返回新规则 id，由调用方 COMMIT 后再读回。
    pub async fn create_in(
        tx: &mut WriteTx,
        server_id: &str,
        input: NewForward,
        owner_user_id: Option<&str>,
        quota_limit: Option<i64>,
    ) -> anyhow::Result<String> {
        if let (Some(limit), Some(owner)) = (quota_limit, owner_user_id) {
            let used: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM forwards WHERE owner_user_id = ?")
                    .bind(owner)
                    .fetch_one(&mut *tx.conn())
                    .await?;
            if used >= limit.max(0) {
                let message = if limit <= 0 {
                    "当前套餐没有开通自助转发配额".to_string()
                } else {
                    format!("转发规则数量已达套餐上限（{used}/{limit}）")
                };
                return Err(crate::error::DomainError::with_params(
                    "me.forward_quota_exceeded",
                    serde_json::json!({ "limit": limit.max(0), "used": used }),
                    message,
                )
                .into());
            }
        }
        insert_in_tx(tx.conn(), server_id, input, owner_user_id).await
    }

    pub async fn create(
        pool: &SqlitePool,
        server_id: &str,
        input: NewForward,
    ) -> anyhow::Result<Forward> {
        // BEGIN IMMEDIATE：端口校验与插入必须在同一个写事务里，否则两个并发
        // 请求会各自看到「端口空闲」，最后一个被唯一索引拒绝成 500。
        let mut tx = WriteTx::begin(pool).await?;
        let id = create_in(&mut tx, server_id, input, None, None).await?;
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("转发规则创建后读取失败"))
    }

    /// 用户自助创建：`owner_user_id` 落到规则上，并在同一事务里复核配额。
    ///
    /// 配额在事务内重新数一遍（而不是只信调用方的预检），避免并发创建
    /// 各自都看到「还差一条」而多建。`quota_limit <= 0` 与「已满」都返回
    /// `me.forward_quota_exceeded`（400），由 master 的错误链原样带给前端。
    /// 用 `BEGIN IMMEDIATE` 提前拿写锁，第二个请求会等第一个提交后再数配额。
    pub async fn create_owned(
        pool: &SqlitePool,
        server_id: &str,
        input: NewForward,
        owner_user_id: &str,
        quota_limit: i64,
    ) -> anyhow::Result<Forward> {
        let mut tx = WriteTx::begin(pool).await?;
        let id = create_in(
            &mut tx,
            server_id,
            input,
            Some(owner_user_id),
            Some(quota_limit),
        )
        .await?;
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("转发规则创建后读取失败"))
    }

    async fn insert_in_tx(
        conn: &mut sqlx::SqliteConnection,
        server_id: &str,
        input: NewForward,
        owner_user_id: Option<&str>,
    ) -> anyhow::Result<String> {
        let id = Uuid::new_v4().to_string();
        let ts = now();
        // 创建时 count_traffic=true 也要显式写基线：新规则正常从 0 开始，
        // 若心跳里已经出现同 id（手工改库 / 旧数据）则对齐当前计数，
        // 绝不把历史累计当成新规则的流量补记。
        let (last_in, last_out) = if input.count_traffic {
            current_counters(conn, server_id, &id)
                .await?
                .unwrap_or((0, 0))
        } else {
            (0, 0)
        };
        sqlx::query(
            "INSERT INTO forwards
                (id, server_id, name, listen_port, target_host, target_port, enabled, engine,
                 protocol, udp, proxy_protocol, owner_user_id, count_traffic, last_traffic_in,
                 last_traffic_out, last_sampled_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(server_id)
        .bind(input.name.trim())
        .bind(input.listen_port)
        .bind(input.target_host.trim())
        .bind(input.target_port)
        .bind(i64::from(input.enabled))
        .bind(crate::engine::from_db(&input.engine))
        .bind(crate::protocol::from_db(&input.protocol))
        // 旧 udp 列只作镜像：读路径以 protocol 为准。
        .bind(i64::from(crate::protocol::is_both(&input.protocol)))
        .bind(i64::from(input.proxy_protocol))
        .bind(owner_user_id)
        .bind(i64::from(input.count_traffic))
        .bind(last_in)
        .bind(last_out)
        // 采样窗口从创建时刻算起：新规则的累计计数器从 0 开始（或已对齐到
        // 当前计数），窗口不应该回溯到规则存在之前。
        .bind(if input.count_traffic { ts } else { 0 })
        .bind(ts)
        .bind(ts)
        .execute(&mut *conn)
        .await?;
        Ok(id)
    }

    /// 心跳里某条规则当前的累计计数器；没有数据源时 `None`。
    async fn current_counters(
        conn: &mut sqlx::SqliteConnection,
        server_id: &str,
        forward_id: &str,
    ) -> anyhow::Result<Option<(i64, i64)>> {
        let desired = crate::forwards::desired_id(forward_id);
        let row: Option<(i64, i64)> = sqlx::query_as(
            "SELECT COALESCE(traffic_in, 0), COALESCE(traffic_out, 0)
               FROM forward_status
              WHERE server_id = ? AND forward_id IN (?, ?)
              ORDER BY CASE WHEN forward_id = ? THEN 0 ELSE 1 END
              LIMIT 1",
        )
        .bind(server_id)
        .bind(&desired)
        .bind(forward_id)
        .bind(&desired)
        .fetch_optional(&mut *conn)
        .await?;
        Ok(row)
    }

    async fn server_is_online(
        conn: &mut sqlx::SqliteConnection,
        server_id: &str,
    ) -> anyhow::Result<bool> {
        let status: Option<String> = sqlx::query_scalar("SELECT status FROM servers WHERE id = ?")
            .bind(server_id)
            .fetch_optional(&mut *conn)
            .await?;
        Ok(status.as_deref() == Some("online"))
    }

    /// 开启计费时的基线：
    /// * 服务器在线（心跳可信）→ 对齐到当前累计计数，关闭期间的增量不计；
    /// * 服务器离线 → 旧计数不可信，写「待对齐」标记，等重连后的第一轮
    ///   采样再对齐；离线期间的累计增量绝不补记。
    async fn baseline_when_enabling(
        conn: &mut sqlx::SqliteConnection,
        forward: &Forward,
    ) -> anyhow::Result<(i64, i64)> {
        if server_is_online(conn, &forward.server_id).await? {
            Ok(current_counters(conn, &forward.server_id, &forward.id)
                .await?
                .unwrap_or((0, 0)))
        } else {
            Ok((PENDING_TRAFFIC_BASELINE, PENDING_TRAFFIC_BASELINE))
        }
    }

    /// 某用户创建的转发条数（配额判定与列表页 quota 展示共用）。
    pub async fn count_by_owner(pool: &SqlitePool, owner_user_id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM forwards WHERE owner_user_id = ?")
                .bind(owner_user_id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 用户自助列表：只按 `owner_user_id` 过滤，排序与管理员列表一致。
    pub async fn list_by_owner(
        pool: &SqlitePool,
        owner_user_id: &str,
    ) -> anyhow::Result<Vec<Forward>> {
        Ok(sqlx::query_as::<_, Forward>(
            "SELECT * FROM forwards WHERE owner_user_id = ?
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(owner_user_id)
        .fetch_all(pool)
        .await?)
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Forward>> {
        Ok(
            sqlx::query_as::<_, Forward>("SELECT * FROM forwards WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    pub async fn list_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<Forward>> {
        Ok(sqlx::query_as::<_, Forward>(
            "SELECT * FROM forwards WHERE server_id = ?
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 期望态只下发启用的规则；排序与列表一致，保证每次渲染结果确定。
    pub async fn list_enabled_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<Forward>> {
        Ok(sqlx::query_as::<_, Forward>(
            "SELECT * FROM forwards WHERE server_id = ? AND enabled = 1
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 同一服务器上是否已有转发占用该端口。
    ///
    /// `exclude_id` 用于 PATCH：规则自身不算冲突。
    pub async fn find_by_listen_port(
        pool: &SqlitePool,
        server_id: &str,
        listen_port: i64,
        exclude_id: Option<&str>,
    ) -> anyhow::Result<Option<Forward>> {
        Ok(sqlx::query_as::<_, Forward>(
            "SELECT * FROM forwards
             WHERE server_id = ? AND listen_port = ? AND id <> COALESCE(?, '')
             LIMIT 1",
        )
        .bind(server_id)
        .bind(listen_port)
        .bind(exclude_id)
        .fetch_optional(pool)
        .await?)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateForward,
    ) -> anyhow::Result<Option<Forward>> {
        // 计费开关 + 基线放在同一个 BEGIN IMMEDIATE 事务里：中途失败不会留下
        // 「count_traffic=1 但基线仍是旧值」的窗口，也避免与采样器互相覆盖。
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing = sqlx::query_as::<_, Forward>("SELECT * FROM forwards WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(existing) = existing else {
            tx.rollback().await?;
            return Ok(None);
        };

        let enabling = input.count_traffic == Some(true) && !existing.count_traffic;
        let (last_in, last_out) = if enabling {
            baseline_when_enabling(&mut tx, &existing).await?
        } else {
            (existing.last_traffic_in, existing.last_traffic_out)
        };
        let ts = now();
        // 开启计费时窗口从这一刻算起：关闭期间可能已经过去很久，绝不能把
        // 重新开启后的第一段增量回溯摊到关闭期间的那些天。
        let last_sampled_at = if enabling {
            ts
        } else {
            existing.last_sampled_at
        };

        let res = sqlx::query(
            "UPDATE forwards SET
                name = COALESCE(?, name),
                listen_port = COALESCE(?, listen_port),
                target_host = COALESCE(?, target_host),
                target_port = COALESCE(?, target_port),
                enabled = COALESCE(?, enabled),
                count_traffic = COALESCE(?, count_traffic),
                engine = COALESCE(?, engine),
                protocol = COALESCE(?, protocol),
                udp = COALESCE(?, udp),
                proxy_protocol = COALESCE(?, proxy_protocol),
                last_traffic_in = ?,
                last_traffic_out = ?,
                last_sampled_at = ?,
                updated_at = ?
             WHERE id = ?",
        )
        .bind(input.name.map(|name| name.trim().to_string()))
        .bind(input.listen_port)
        .bind(input.target_host.map(|host| host.trim().to_string()))
        .bind(input.target_port)
        .bind(input.enabled.map(i64::from))
        .bind(input.count_traffic.map(i64::from))
        .bind(input.engine.as_deref().map(crate::engine::from_db))
        .bind(input.protocol.as_deref().map(crate::protocol::from_db))
        .bind(
            input
                .protocol
                .as_deref()
                .map(|protocol| i64::from(crate::protocol::is_both(protocol))),
        )
        .bind(input.proxy_protocol.map(i64::from))
        .bind(last_in)
        .bind(last_out)
        .bind(last_sampled_at)
        .bind(ts)
        .bind(id)
        .execute(&mut *tx)
        .await?;

        if res.rows_affected() == 0 {
            tx.rollback().await?;
            return Ok(None);
        }
        tx.commit().await?;
        find_by_id(pool, id).await
    }

    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        // 同事务清掉运行状态：否则 Agent 长期离线时，删除的规则会在
        // forward_status 里留下永远没人再覆盖的旧行（列表虽然会过滤，但会积灰）。
        let mut tx = pool.begin().await?;
        let res = sqlx::query("DELETE FROM forwards WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM forward_status WHERE forward_id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(res.rows_affected() > 0)
    }

    /// 列表 + 心跳状态。状态按 `forward_id` 合并；心跳里没有的规则 `runtime = None`。
    ///
    /// 只 JOIN 内存里的现存规则：规则被删除后，`forward_status` 里可能还有
    /// 一条 Agent 尚未收敛的旧状态，它不会出现在结果里。
    pub async fn list_with_status(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<ForwardView>> {
        let forwards = list_by_server(pool, server_id).await?;
        let statuses = list_status_by_server(pool, server_id).await?;
        let mut by_id: HashMap<String, ForwardStatusRow> = statuses
            .into_iter()
            .map(|status| (status.forward_id.clone(), status))
            .collect();

        Ok(forwards
            .into_iter()
            .map(|forward| {
                // 新 Agent 上报的是期望态 id（`fwd-<uuid>`）；旧 Agent 可能还在报
                // 裸 uuid。两种都要能合并，优先认前缀形式。
                let runtime = by_id
                    .remove(&crate::forwards::desired_id(&forward.id))
                    .or_else(|| by_id.remove(&forward.id))
                    .map(|status| ForwardRuntime {
                        listening: status.listening,
                        error: status.error,
                        target_ok: status.target_ok,
                        target_error: status.target_error,
                        degraded: crate::chains::is_degraded(status.target_fail_count),
                        updated_at: status.updated_at,
                    });
                ForwardView {
                    forward,
                    runtime,
                    // blocked_code / blocked_reason 由 master 按服务器能力补；
                    // 仓储只负责拼规则与运行态，不查服务器表。
                    blocked_code: None,
                    blocked_reason: None,
                }
            })
            .collect())
    }

    /// 某台服务器的全部转发运行状态；链视图按 forward_id 合并时也用它。
    pub async fn list_status_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<ForwardStatusRow>> {
        Ok(sqlx::query_as::<_, ForwardStatusRow>(
            "SELECT * FROM forward_status WHERE server_id = ?",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 按 `forward_id` 批量读运行状态。
    ///
    /// 链视图需要「这些成员上一轮是否连续探测失败」，成员可能分散在多台服务器；
    /// 按服务器循环查会变成 N+1，这里固定一条 `IN (...)`。空列表不查库。
    pub async fn list_status_by_ids(
        pool: &SqlitePool,
        forward_ids: &[String],
    ) -> anyhow::Result<Vec<ForwardStatusRow>> {
        if forward_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT * FROM forward_status WHERE forward_id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in forward_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        Ok(builder
            .build_query_as::<ForwardStatusRow>()
            .fetch_all(pool)
            .await?)
    }

    /// 按 `forward_id` 取最近一轮心跳里的逐目标探测 JSON。
    ///
    /// 只取 `forward_id` / `targets_json` 两列；空列表直接返回，不生成 `IN ()`。
    /// 解析 JSON 是调用方的事，仓储不解释 `active` 等字段。
    pub async fn latest_targets(
        pool: &SqlitePool,
        forward_ids: &[String],
    ) -> anyhow::Result<Vec<ForwardTargetsRow>> {
        if forward_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::new(
            "SELECT forward_id, targets_json FROM forward_status WHERE forward_id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in forward_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        Ok(builder
            .build_query_as::<ForwardTargetsRow>()
            .fetch_all(pool)
            .await?)
    }

    /// 用一次心跳里的 `forwards` 整体替换该服务器的状态缓存。
    ///
    /// 整体替换而不是 upsert：Agent 已经从期望态里删掉的规则不会再上报，
    /// 只有先 DELETE 才能把上一轮的旧状态清掉。事务保证读不到中间态。
    ///
    /// `target_fail_count` 是**连续** false 的计数：本轮 `Some(false)` 在上一轮
    /// 计数上 +1，其余情况（`Some(true)` / `None`）一律清零。
    pub async fn save_status(
        pool: &SqlitePool,
        server_id: &str,
        statuses: &[NewForwardStatus],
    ) -> anyhow::Result<()> {
        // 先读出上一轮计数，再整体删除；否则「连续」信息会随 DELETE 一起丢掉。
        let previous: HashMap<String, i64> = sqlx::query_as::<_, (String, i64)>(
            "SELECT forward_id, target_fail_count FROM forward_status WHERE server_id = ?",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();

        // 探测计数的上一轮基线：保存的是 Agent 自监听启动以来的**累计值**，
        // 本函数负责差分（`super::chain_probe::record_sample`）。
        let probe_baseline: HashMap<String, (i64, i64)> = sqlx::query_as(
            "SELECT forward_id, attempts, failures FROM forward_probe_counters
             WHERE server_id = ?",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|(id, attempts, failures)| (id, (attempts, failures)))
        .collect();

        let ts = now();
        let mut tx = pool.begin().await?;
        sqlx::query("DELETE FROM forward_status WHERE server_id = ?")
            .bind(server_id)
            .execute(&mut *tx)
            .await?;
        for status in statuses {
            let fail_count = if status.target_ok == Some(false) {
                previous.get(&status.forward_id).copied().unwrap_or(0) + 1
            } else {
                0
            };
            // 空数组 = 本轮没探测：存 NULL，读路径保持「无数据」而不是「0ms」。
            let targets_json = if status.targets.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&status.targets)?)
            };
            sqlx::query(
                "INSERT INTO forward_status
                    (server_id, forward_id, listening, error, target_ok, target_error,
                     target_fail_count, targets_json, traffic_in, traffic_out, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(server_id, forward_id) DO UPDATE SET
                    listening = excluded.listening,
                    error = excluded.error,
                    target_ok = excluded.target_ok,
                    target_error = excluded.target_error,
                    target_fail_count = excluded.target_fail_count,
                    targets_json = excluded.targets_json,
                    traffic_in = excluded.traffic_in,
                    traffic_out = excluded.traffic_out,
                    updated_at = excluded.updated_at",
            )
            .bind(server_id)
            .bind(&status.forward_id)
            .bind(i64::from(status.listening))
            .bind(&status.error)
            .bind(status.target_ok)
            .bind(&status.target_error)
            .bind(fail_count)
            .bind(&targets_json)
            // u64 → INTEGER：真实流量不可能接近 i64::MAX；截断只发生在脏数据上。
            .bind(
                status
                    .traffic_in
                    .map(|value| value.min(i64::MAX as u64) as i64),
            )
            .bind(
                status
                    .traffic_out
                    .map(|value| value.min(i64::MAX as u64) as i64),
            )
            .bind(ts)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        // 延迟历史是观测数据，写入失败不能反过来把心跳状态判成失败：
        // 状态已经提交，这里只 warn，下一轮心跳会带来新的样本。
        let mut recorded = false;
        for status in statuses {
            for probe in &status.targets {
                if !probe.ok {
                    // 失败探测无论带没带 latency 都不进历史。
                    continue;
                }
                let Some(latency_ms) = probe.latency_ms else {
                    // 成功但没有延迟值：没有可用样本，绝不写成 0ms。
                    continue;
                };
                match super::latency::record_sample(
                    pool,
                    ts,
                    server_id,
                    &status.forward_id,
                    &probe.server_id,
                    i64::from(latency_ms),
                )
                .await
                {
                    Ok(()) => recorded = true,
                    Err(error) => {
                        tracing::warn!(error = %error, "写入延迟样本失败（不影响心跳状态）")
                    }
                }
            }
        }
        if recorded {
            // 保留 7 天：写入时顺带清理，避免额外调度器；ts 上有索引，代价很小。
            if let Err(error) =
                super::latency::purge_before(pool, ts - super::latency::RETENTION_SECS).await
            {
                tracing::warn!(error = %error, "清理过期延迟样本失败");
            }
        }

        // 探测窗口计数：同样属于观测数据，失败只 warn，不影响心跳状态。
        //
        // 累计值 → 增量：第一次观测只记基线（0 次），Agent 重启导致计数变小时
        // 也只换基线。这样「回绕」不会被记成负数或巨大的失败数。
        let mut probe_recorded = false;
        for status in statuses {
            let (Some(attempts), Some(failures)) = (status.probe_attempts, status.probe_failures)
            else {
                continue;
            };
            let attempts = attempts.min(i64::MAX as u64) as i64;
            let failures = failures.min(i64::MAX as u64) as i64;
            if failures < 0 || failures > attempts {
                tracing::warn!(
                    forward_id = %status.forward_id,
                    attempts,
                    failures,
                    "探测计数不自洽，跳过这一轮的可用率样本"
                );
                continue;
            }
            let (delta_attempts, delta_failures) = match probe_baseline.get(&status.forward_id) {
                Some((previous_attempts, previous_failures))
                    if attempts >= *previous_attempts && failures >= *previous_failures =>
                {
                    (attempts - previous_attempts, failures - previous_failures)
                }
                // 第一次观测 / 计数器回绕（Agent 重启、规则重建）：只换基线。
                _ => (0, 0),
            };
            if delta_attempts > 0 || delta_failures > 0 {
                match super::chain_probe::record_sample(
                    pool,
                    ts,
                    server_id,
                    &status.forward_id,
                    delta_attempts,
                    delta_failures,
                )
                .await
                {
                    Ok(()) => probe_recorded = true,
                    Err(error) => {
                        tracing::warn!(error = %error, "写入探测样本失败（不影响心跳状态）")
                    }
                }
            }
            if let Err(error) = super::chain_probe::save_counters(
                pool,
                server_id,
                &status.forward_id,
                attempts,
                failures,
                ts,
            )
            .await
            {
                tracing::warn!(error = %error, "更新探测计数基线失败");
            }
        }
        if probe_recorded {
            if let Err(error) =
                super::chain_probe::purge_before(pool, ts - crate::telemetry::PROBE_RETENTION_SECS)
                    .await
            {
                tracing::warn!(error = %error, "清理过期探测样本失败");
            }
        }
        Ok(())
    }
    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        fn status(forward_id: &str, targets: Vec<NewTargetProbe>) -> NewForwardStatus {
            NewForwardStatus {
                forward_id: forward_id.into(),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: None,
                targets,
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }
        }

        /// `latest_targets` 只取请求的 forward；空列表不查库；NULL JSON 原样保留。
        #[tokio::test]
        async fn latest_targets_reads_the_requested_rows_and_keeps_null_json() {
            let pool = setup().await;
            let server = super::super::servers::create(&pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap()
                .0
                .id;
            save_status(
                &pool,
                &server,
                &[
                    status(
                        "fwd-a",
                        vec![NewTargetProbe {
                            server_id: "srv-next".into(),
                            ok: true,
                            latency_ms: Some(17),
                            active: Some(true),
                        }],
                    ),
                    status("fwd-b", Vec::new()),
                ],
            )
            .await
            .unwrap();

            let rows = latest_targets(&pool, &["fwd-a".to_string(), "fwd-b".to_string()])
                .await
                .unwrap();
            assert_eq!(rows.len(), 2);
            let a = rows.iter().find(|row| row.forward_id == "fwd-a").unwrap();
            let json: serde_json::Value =
                serde_json::from_str(a.targets_json.as_deref().expect("fwd-a 必须有 JSON"))
                    .unwrap();
            assert_eq!(json[0]["server_id"], "srv-next");
            assert_eq!(json[0]["active"], true);
            let b = rows.iter().find(|row| row.forward_id == "fwd-b").unwrap();
            assert!(
                b.targets_json.is_none(),
                "空 targets 落 NULL，读取时保持 NULL"
            );

            let only_a = latest_targets(&pool, &["fwd-a".to_string()]).await.unwrap();
            assert_eq!(only_a.len(), 1, "不请求的 forward 不能带出来");
            assert_eq!(only_a[0].forward_id, "fwd-a");

            assert!(latest_targets(&pool, &[]).await.unwrap().is_empty());
        }
    }
}

/// 转发流量采样（迁移 0045）：把 Agent 心跳里的累计计数器转成日账本与套餐用量。
///
/// 与 Xray 流量**分账存储**：这里只写 `forward_traffic_daily`，`traffic_daily`
/// 一行都不碰；两者最终都汇总到 `user_packages.used_bytes`，配额判定口径不变。
///
/// **计费口径与 Xray 路径完全一致**：先取生效套餐实例的 `billing_terms`
/// （方向, 节点倍率），再用同一个 `metering::weighted_bytes` 把上下行增量换算
/// 成计费字节，最后才做瀑布累加。日表里 `bytes` 记原始上下行之和（对账用，
/// 迁移 0048），`weighted` 记换算后的值（参与配额）。
///
/// 并发安全由两层保证：
/// 1. 每条规则的计算 + 落库是一个 `BEGIN IMMEDIATE` 事务（SQLite 写锁串行化），
///    不会出现「读到旧 last → 两个采样器都写日表」；
/// 2. 更新 `last_traffic_*` 时带旧值做条件（CAS），即使外层快照过期，
///    同一份增量也只会被一个事务认领（`rows_affected == 0` 直接放弃）。
pub mod forward_traffic {
    use std::collections::HashMap;

    use super::forwards::PENDING_TRAFFIC_BASELINE;
    use super::*;

    use crate::metering;

    /// 一轮采样的结果，调度器据此打日志/测试断言。
    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    pub struct SampleReport {
        /// 本轮实际检查过的规则数（含增量为 0、被 CAS 跳过的）。
        pub rules: usize,
        /// 本轮认领的**原始**字节总数（上行 + 下行，未加权）。对账口径，
        /// 与 `forward_traffic_daily.bytes` 的增量一致。
        pub bytes: i64,
        /// 本轮按套餐口径（方向 × 节点倍率）换算后**计入配额**的字节总数。
        /// 与 Xray 路径同一实现：`metering::billing_terms` + `weighted_bytes`。
        pub weighted: i64,
        /// 读取或写入失败、被跳过的规则数；单条失败不影响其它规则。
        pub failed: usize,
        /// 本轮实际检查过的**链入口成员**数（含增量为 0、被 CAS 跳过的）。
        ///
        /// 与 `rules` 分开计数：普通转发与链入口是两条独立的采样线，
        /// 调度日志与测试需要分别看清。
        pub chain_entries: usize,
        /// 本轮认领的链入口**原始**字节总数（上行 + 下行，未加权）。
        /// 对账口径，与 `chain_traffic_daily.bytes` 的增量一致。
        pub chain_bytes: i64,
        /// 本轮链入口按套餐口径换算后**计入配额**的字节总数。
        pub chain_weighted: i64,
        /// 链入口采样中读取/写入失败、被跳过的人数（个成员）。
        pub chain_failed: usize,
    }

    /// 首次采样（`last_sampled_at = 0`，或时间戳不可用）时假设的窗口长度，
    /// 同时是调度器 `FORWARD_TRAFFIC_SAMPLE_INTERVAL` 的来源（60 秒）。
    ///
    /// 窗口只影响「这段增量摊到哪几天」，不影响增量总额。
    pub const SAMPLE_PERIOD_SECS: i64 = 60;

    /// 窗口超过 7 天时记一次 warn：秒数比例是「均匀速率」估算，窗口越长，
    /// 把全部流量摊到每一天的误差越大。
    pub const LONG_WINDOW_SECS: i64 = 7 * crate::time::SECONDS_PER_DAY;

    /// 窗口的兜底上限（天）。正常离线不会超过这个量级；只可能来自脏数据
    /// 或极端时钟跳变。裁剪只改变「摊到哪几天」，总和仍是原增量。
    pub const MAX_WINDOW_DAYS: i64 = 400;

    /// 一条待采样规则：规则侧的旧基线与心跳侧的当前计数。
    #[derive(Debug, Clone)]
    struct Candidate {
        forward_id: String,
        user_id: String,
        last_in: i64,
        last_out: i64,
        /// 上一次成功认领增量时的 Unix 秒；0 = 从未采样。
        last_sampled_at: i64,
        current_in: Option<i64>,
        current_out: Option<i64>,
        /// 采样时服务器是否在线；离线时「待对齐」标记必须保持，不能用旧心跳对齐。
        server_online: bool,
    }

    /// 列出所有「需要计费且本轮有计数器」的规则。
    ///
    /// 只处理 `owner_user_id IS NOT NULL AND count_traffic = 1 AND enabled = 1`。
    /// 心跳 id 可能是期望态前缀 `fwd-<uuid>`，也可能是旧 Agent 上报的裸 uuid；
    /// 与 `list_with_status` 同口径，优先认前缀形式。
    async fn candidates(pool: &SqlitePool) -> anyhow::Result<Vec<Candidate>> {
        #[derive(sqlx::FromRow)]
        struct ForwardRow {
            id: String,
            server_id: String,
            owner_user_id: String,
            last_traffic_in: i64,
            last_traffic_out: i64,
            last_sampled_at: i64,
            server_online: bool,
        }

        let forwards = sqlx::query_as::<_, ForwardRow>(
            "SELECT f.id, f.server_id, f.owner_user_id, f.last_traffic_in, f.last_traffic_out,
                    f.last_sampled_at, s.status = 'online' AS server_online
             FROM forwards f
             JOIN servers s ON s.id = f.server_id
             WHERE f.owner_user_id IS NOT NULL AND f.count_traffic = 1 AND f.enabled = 1
             ORDER BY f.server_id ASC, f.created_at ASC, f.rowid ASC",
        )
        .fetch_all(pool)
        .await?;
        if forwards.is_empty() {
            return Ok(Vec::new());
        }

        #[derive(sqlx::FromRow)]
        struct StatusRow {
            server_id: String,
            forward_id: String,
            traffic_in: Option<i64>,
            traffic_out: Option<i64>,
        }

        // 计数只有 native 引擎才有；realm / nftables 上报 NULL，自然不在候选里。
        let statuses = sqlx::query_as::<_, StatusRow>(
            "SELECT server_id, forward_id, traffic_in, traffic_out
             FROM forward_status
             WHERE traffic_in IS NOT NULL OR traffic_out IS NOT NULL",
        )
        .fetch_all(pool)
        .await?;
        let mut by_key: HashMap<(String, String), (Option<i64>, Option<i64>)> = statuses
            .into_iter()
            .map(|row| {
                (
                    (row.server_id, row.forward_id),
                    (row.traffic_in, row.traffic_out),
                )
            })
            .collect();

        Ok(forwards
            .into_iter()
            .filter_map(|row| {
                let status = by_key
                    .remove(&(row.server_id.clone(), crate::forwards::desired_id(&row.id)))
                    .or_else(|| by_key.remove(&(row.server_id.clone(), row.id.clone())))?;
                Some(Candidate {
                    forward_id: row.id,
                    user_id: row.owner_user_id,
                    last_in: row.last_traffic_in,
                    last_out: row.last_traffic_out,
                    last_sampled_at: row.last_sampled_at,
                    current_in: status.0,
                    current_out: status.1,
                    server_online: row.server_online,
                })
            })
            .collect())
    }

    /// 跑一轮采样；单条规则的失败只记日志并计入 `failed`，不中断整轮。
    ///
    /// **同一轮同时处理普通转发与转发链入口**：链入口在 Agent 侧是合成
    /// forward 规则，但归属的是链而不是 `forwards` 行，所以由
    /// [`super::chain_traffic`] 单独采样；两条线互不覆盖，但共用同一套
    /// 窗口/分摊/套餐口径。
    ///
    /// 链采样顶层失败（例如候选查询失败）不会回滚已经提交的普通转发采样，
    /// 只把它记进 `chain_failed` 并打 error：让下一轮继续，而不是整轮失败。
    ///
    /// `now` 是业务日、采样窗口终点与 `users.updated_at` 的唯一来源
    /// （测试可注入历史时间）。
    pub async fn run_round(pool: &SqlitePool, now: i64) -> anyhow::Result<SampleReport> {
        let mut report = SampleReport::default();
        for candidate in candidates(pool).await? {
            match sample_one(pool, &candidate, now).await {
                Ok((bytes, weighted)) => {
                    report.rules += 1;
                    report.bytes = report.bytes.saturating_add(bytes);
                    report.weighted = report.weighted.saturating_add(weighted);
                }
                Err(error) => {
                    report.failed += 1;
                    tracing::warn!(
                        forward_id = %candidate.forward_id,
                        user_id = %candidate.user_id,
                        error = %error,
                        "转发流量采样失败，已跳过该规则"
                    );
                }
            }
        }

        match super::chain_traffic::run_round(pool, now).await {
            Ok(chains) => {
                report.chain_entries = chains.entries;
                report.chain_bytes = chains.bytes;
                report.chain_weighted = chains.weighted;
                report.chain_failed = chains.failed;
            }
            Err(error) => {
                report.chain_failed += 1;
                tracing::error!(
                    error = %error,
                    "转发链入口流量采样失败，本轮已跳过链入口"
                );
            }
        }
        Ok(report)
    }

    /// 读用户当前生效的套餐实例（按 `created_at` 瀑布顺序）。
    ///
    /// 采样路径（普通转发 / 链入口）共用：两边的计费口径必须完全一致，
    /// 不允许任何一条采样线自己复制一份 SQL。
    pub(super) async fn billable_instances(
        conn: &mut sqlx::SqliteConnection,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<Vec<metering::BillableInstance>> {
        #[derive(sqlx::FromRow)]
        struct BillableRow {
            id: String,
            used_bytes: i64,
            quota_bytes: Option<i64>,
            direction: String,
            node_ratio: f64,
        }

        let rows = sqlx::query_as::<_, BillableRow>(&format!(
            "SELECT up.id, up.used_bytes,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.direction, up.node_ratio
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ? AND {ACTIVE_USER_PACKAGE_SQL}
             ORDER BY up.created_at ASC, up.rowid ASC"
        ))
        .bind(user_id)
        .bind(now)
        .fetch_all(conn)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| metering::BillableInstance {
                id: row.id,
                used_bytes: row.used_bytes,
                quota_bytes: row.quota_bytes,
                direction: row.direction,
                node_ratio: row.node_ratio,
            })
            .collect())
    }

    /// 把一笔**已加权**的用量累加到用户总量与生效套餐实例上。
    ///
    /// 普通转发与链入口共用同一实现；没有实例或 `weighted <= 0` 时什么都不做
    /// （日表仍由调用方写入）。调用方必须已经在本事务内读到了 `instances`，
    /// 瀑布顺序与 Xray 路径一致。
    pub(super) async fn credit_weighted_usage(
        conn: &mut sqlx::SqliteConnection,
        user_id: &str,
        weighted: i64,
        instances: &[metering::BillableInstance],
        now: i64,
    ) -> anyhow::Result<()> {
        if weighted <= 0 || instances.is_empty() {
            return Ok(());
        }
        sqlx::query("UPDATE users SET used_bytes = used_bytes + ?, updated_at = ? WHERE id = ?")
            .bind(weighted)
            .bind(now)
            .bind(user_id)
            .execute(&mut *conn)
            .await?;

        let allocations = metering::waterfall(u64::try_from(weighted).unwrap_or(0), instances);
        for (instance_id, amount) in &allocations {
            let amount = i64::try_from(*amount).unwrap_or(i64::MAX);
            sqlx::query("UPDATE user_packages SET used_bytes = used_bytes + ? WHERE id = ?")
                .bind(amount)
                .bind(instance_id)
                .execute(&mut *conn)
                .await?;
        }
        Ok(())
    }

    /// 单条规则：一个写事务里完成「认领增量 → 按套餐口径换算 →
    /// 窗口内按天分摊 → 日表 upsert（原始 + 加权）→ 用户/套餐累加」。
    ///
    /// 返回 `(原始字节, 加权字节)`；两者都为正的增量对应日表多行的两列之和。
    async fn sample_one(
        pool: &SqlitePool,
        candidate: &Candidate,
        now: i64,
    ) -> anyhow::Result<(i64, i64)> {
        let mut conn = pool.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let result = sample_in(&mut conn, candidate, now).await;
        match result {
            Ok(sample) => {
                if let Err(error) = sqlx::query("COMMIT").execute(&mut *conn).await {
                    let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                    return Err(error.into());
                }
                Ok(sample)
            }
            Err(error) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                Err(error)
            }
        }
    }

    async fn sample_in(
        conn: &mut sqlx::SqliteConnection,
        candidate: &Candidate,
        now: i64,
    ) -> anyhow::Result<(i64, i64)> {
        let pending_in = candidate.last_in == PENDING_TRAFFIC_BASELINE;
        let pending_out = candidate.last_out == PENDING_TRAFFIC_BASELINE;
        // 服务器离线时心跳里的累计值是旧的；此时绝不能把「待对齐」消耗成
        // 旧计数，否则重连后仍会把整段离线流量补记进来。
        if (pending_in || pending_out) && !candidate.server_online {
            return Ok((0, 0));
        }

        // 没有计数器的一侧保持旧基线不变；有计数器的一侧取非负当前值。
        // 「待对齐」的一侧本轮只写基线、不产生增量：离线期间从旧计数涨到
        // 当前计数的这段流量发生在计费开启之前，无法与开启后的部分区分，
        // 宁可保守不补记，也不能把 1000→9000 全部算给用户。
        let current_in = candidate.current_in.map(|value| value.max(0));
        let current_out = candidate.current_out.map(|value| value.max(0));
        let last_in = current_in.unwrap_or(candidate.last_in);
        let last_out = current_out.unwrap_or(candidate.last_out);
        if last_in == candidate.last_in && last_out == candidate.last_out {
            // 计数器没动：**不推进** `last_sampled_at`。离线 / 空闲期间窗口
            // 起点必须停在最后一次真正认领增量的时刻，这样重连后的那段增量
            // 才会按实际覆盖的天数分摊，而不是全记到重连当天。
            return Ok((0, 0));
        }

        // 条件更新（CAS）：旧基线必须还是我们读到的值，否则说明另一轮已经认领。
        // `last_sampled_at` 与计数器一起推进：窗口的终点就是本轮 `now`。
        let updated = sqlx::query(
            "UPDATE forwards
                SET last_traffic_in = ?, last_traffic_out = ?, last_sampled_at = ?
              WHERE id = ? AND last_traffic_in = ? AND last_traffic_out = ?
                AND last_sampled_at = ?",
        )
        .bind(last_in)
        .bind(last_out)
        .bind(now)
        .bind(&candidate.forward_id)
        .bind(candidate.last_in)
        .bind(candidate.last_out)
        .bind(candidate.last_sampled_at)
        .execute(&mut *conn)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok((0, 0));
        }

        // `traffic_in` 是客户端 → 目标（上行），`traffic_out` 是目标 → 客户端
        // （下行），与 Xray 的 uplink / downlink 同方向。
        let delta_in = if pending_in {
            0
        } else {
            current_in
                .map(|current| crate::forwards::traffic_delta(candidate.last_in, current))
                .unwrap_or(0)
        };
        let delta_out = if pending_out {
            0
        } else {
            current_out
                .map(|current| crate::forwards::traffic_delta(candidate.last_out, current))
                .unwrap_or(0)
        };
        let delta = delta_in.saturating_add(delta_out);
        if delta <= 0 {
            return Ok((0, 0));
        }

        // 套餐实例：按 created_at 顺序瀑布分配，与 Xray 流量完全一致。
        // 口径也必须一致：先 `billing_terms` 取方向/倍率，再交给**同一个**
        // `metering::weighted_bytes` 换算；这里不复制换算逻辑。
        let instances = billable_instances(&mut *conn, &candidate.user_id, now).await?;

        let (direction, node_ratio) = metering::billing_terms(&instances);
        let weighted = metering::weighted_bytes(
            u64::try_from(delta_in).unwrap_or(0),
            u64::try_from(delta_out).unwrap_or(0),
            direction,
            node_ratio,
        );
        let weighted = i64::try_from(weighted).unwrap_or(i64::MAX);

        // 采样窗口 `[last_sampled_at, now)`；首次采样按一个采样周期。
        let (window_start, window_end, first_sample, clamped) =
            sampling_window(candidate.last_sampled_at, now);
        let window_secs = window_end - window_start;
        if first_sample {
            tracing::debug!(
                forward_id = %candidate.forward_id,
                window_secs = window_secs,
                "转发流量首次采样：窗口按一个采样周期估算"
            );
        }
        if clamped {
            tracing::warn!(
                forward_id = %candidate.forward_id,
                window_start = window_start,
                window_days = MAX_WINDOW_DAYS,
                "转发流量采样窗口超过兜底上限，已裁剪到最近 {} 天（总量不变）",
                MAX_WINDOW_DAYS
            );
        }
        if window_secs > LONG_WINDOW_SECS {
            // 「一次增量按窗口均速摊到每天」只是估算：Agent 只上报累计值，
            // 真实的字节发生在窗口内的哪一秒不可观测。
            tracing::warn!(
                forward_id = %candidate.forward_id,
                user_id = %candidate.user_id,
                window_start = window_start,
                window_end = window_end,
                window_days = window_secs / crate::time::SECONDS_PER_DAY,
                "转发流量采样窗口超过 7 天：按均匀速率估算分摊到每天，不是真实时间归因"
            );
        }

        let shares = split_across_days(window_start, window_end, delta, weighted);
        if shares.len() > 1 {
            tracing::debug!(
                forward_id = %candidate.forward_id,
                days = shares.len(),
                "转发流量增量跨天，已按秒数比例分摊"
            );
        }

        // 日账本按 (day, forward_id) 累加：同一增量只会被一个事务认领，
        // 因此这里的 upsert 不会把同一段流量重复计两次。
        // `bytes` 永远记原始上下行之和（对账），`weighted` 才是配额口径；
        // 两个总量分别按同一组秒数权重切分，各天之和严格等于认领的增量。
        for share in &shares {
            upsert_daily(
                conn,
                &share.day,
                &candidate.forward_id,
                &candidate.user_id,
                share.bytes,
                share.weighted,
            )
            .await?;
        }

        // 没有生效套餐时只记日表，不往用户总量或任何实例上累加。
        if instances.is_empty() {
            tracing::debug!(
                user_id = %candidate.user_id,
                forward_id = %candidate.forward_id,
                "用户没有生效套餐，转发流量只记日表"
            );
            return Ok((delta, weighted));
        }

        // 账户总用量与 Xray 同口径：累加**加权后**的字节。每日重置扣减时
        // 不会出现「套餐扣了、用户总量没加」的不一致。
        credit_weighted_usage(&mut *conn, &candidate.user_id, weighted, &instances, now).await?;

        Ok((delta, weighted))
    }

    /// 一次增量按 UTC+8 自然日分摊后的一天。
    ///
    /// 链入口采样复用同一套窗口/分摊逻辑，因此对兄弟模块可见。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct DayIncrement {
        pub(super) day: String,
        /// 原始字节（日表 `bytes` 的增量）。
        pub(super) bytes: i64,
        /// 加权字节（日表 `weighted` 的增量）。
        pub(super) weighted: i64,
    }

    /// 解析采样窗口，返回 `(start, end, 是否按首次采样处理, 是否被兜底裁剪)`。
    ///
    /// * `0 < last_sampled_at < now` → `[last_sampled_at, now)`；
    /// * `0`（从未采样）/ 未来时间（时钟回拨）/ 等于 `now` →
    ///   `[now - 采样周期, now)`，绝不让窗口变成 0 或负数；
    /// * 超过 [`MAX_WINDOW_DAYS`] 的窗口裁剪到最近这么多天：只影响「摊到哪
    ///   几天」，认领的增量总量不变。
    pub(super) fn sampling_window(last_sampled_at: i64, now: i64) -> (i64, i64, bool, bool) {
        if last_sampled_at <= 0 || last_sampled_at >= now {
            return (now - SAMPLE_PERIOD_SECS, now, true, false);
        }
        let floor = now - MAX_WINDOW_DAYS * crate::time::SECONDS_PER_DAY;
        if last_sampled_at < floor {
            return (floor, now, false, true);
        }
        (last_sampled_at, now, false, false)
    }

    /// 窗口覆盖的每个 UTC+8 自然日及落在其中的秒数（升序）。
    fn window_day_weights(start: i64, end: i64) -> Vec<(String, i64)> {
        let mut days = Vec::new();
        let mut cursor = start;
        while cursor < end {
            let day = crate::time::business_day(cursor);
            let day_end = crate::time::business_day_start(day + 1);
            let segment_end = end.min(day_end);
            let seconds = segment_end - cursor;
            if seconds > 0 {
                days.push((crate::time::business_date(cursor), seconds));
            }
            cursor = segment_end;
        }
        days
    }

    /// 按权重把 `total` 分成整数份：前 n-1 份四舍五入，余数补给最后一份。
    ///
    /// 权重是各天落在窗口内的秒数，所以结果就是「按秒数占比四舍五入」。
    /// 正常数据下最后一份总是 >= 0；极端舍入（窗口末日只有几秒、前面的
    /// 份额恰好都进位）可能让「补余数」变成负数，此时从当前最大的一份里
    /// 借回来——仍然保证 `sum == total` 且没有负数，不丢字节、不造字节。
    fn allocate_by_weight(total: i64, weights: &[i64]) -> Vec<i64> {
        if weights.is_empty() {
            return Vec::new();
        }
        let total = total.max(0);
        let sum: i128 = weights.iter().map(|weight| *weight as i128).sum();
        if sum <= 0 {
            let mut parts = vec![0; weights.len()];
            parts[weights.len() - 1] = total;
            return parts;
        }

        let mut parts = Vec::with_capacity(weights.len());
        let mut allocated: i128 = 0;
        for weight in &weights[..weights.len() - 1] {
            // 正数四舍五入：(a + sum/2) / sum；用 i128 避免 total × 秒数溢出。
            let share = (total as i128 * *weight as i128 + sum / 2) / sum;
            let share = share as i64;
            parts.push(share);
            allocated += share as i128;
        }

        let mut last = total - allocated as i64;
        if last < 0 {
            let mut deficit = -last;
            while deficit > 0 {
                let Some((index, value)) = parts
                    .iter()
                    .enumerate()
                    .max_by_key(|(_, value)| **value)
                    .map(|(index, value)| (index, *value))
                else {
                    break;
                };
                if value == 0 {
                    break;
                }
                let take = value.min(deficit);
                parts[index] -= take;
                deficit -= take;
            }
            last = 0;
        }
        parts.push(last);
        parts
    }

    /// 把一次增量按窗口落在各天的秒数比例切分。
    ///
    /// `bytes` 与 `weighted` 用**同一组**秒数权重分别切分：两个总量各自严格
    /// 等于认领值（日表各天之和 == 采样增量），且逐天比例一致。加权值不逐天
    /// 重新乘倍率，避免每天各舍入一次后总和与配额累加值对不上。
    pub(super) fn split_across_days(
        start: i64,
        end: i64,
        bytes: i64,
        weighted: i64,
    ) -> Vec<DayIncrement> {
        let weights = window_day_weights(start, end);
        if weights.is_empty() {
            return vec![DayIncrement {
                day: crate::time::business_date(end.max(start)),
                bytes,
                weighted,
            }];
        }
        let seconds: Vec<i64> = weights.iter().map(|(_, seconds)| *seconds).collect();
        let byte_parts = allocate_by_weight(bytes, &seconds);
        let weighted_parts = allocate_by_weight(weighted, &seconds);
        weights
            .into_iter()
            .zip(byte_parts)
            .zip(weighted_parts)
            .map(|(((day, _), bytes), weighted)| DayIncrement {
                day,
                bytes,
                weighted,
            })
            .collect()
    }

    /// 某天某条规则累计的**原始**转发字节（上下行之和，未加权）；对账用。
    pub async fn daily_bytes(
        pool: &SqlitePool,
        day: &str,
        forward_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT bytes FROM forward_traffic_daily WHERE day = ? AND forward_id = ?",
        )
        .bind(day)
        .bind(forward_id)
        .fetch_optional(pool)
        .await?
        .unwrap_or(0))
    }

    /// 某天某条规则累计的**加权**转发字节（方向 × 节点倍率）；配额口径。
    pub async fn daily_weighted(
        pool: &SqlitePool,
        day: &str,
        forward_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT weighted FROM forward_traffic_daily WHERE day = ? AND forward_id = ?",
        )
        .bind(day)
        .bind(forward_id)
        .fetch_optional(pool)
        .await?
        .unwrap_or(0))
    }

    /// 某用户某天的**原始**转发字节合计；用户侧对账用。
    pub async fn daily_bytes_for_user(
        pool: &SqlitePool,
        day: &str,
        user_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(SUM(bytes), 0) FROM forward_traffic_daily
             WHERE day = ? AND user_id = ?",
        )
        .bind(day)
        .bind(user_id)
        .fetch_one(pool)
        .await?)
    }

    /// 某用户某天的**加权**转发字节合计；与配额累加口径一致。
    pub async fn daily_weighted_for_user(
        pool: &SqlitePool,
        day: &str,
        user_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM forward_traffic_daily
             WHERE day = ? AND user_id = ?",
        )
        .bind(day)
        .bind(user_id)
        .fetch_one(pool)
        .await?)
    }

    /// 转发/用户被删除后，历史行里名字的占位文案。
    ///
    /// 行必须保留（对账要能解释历史字节），所以不 COPY 名字、也不丢行；
    /// 响应同时带 `forward_deleted` / `user_deleted`，前端按当前语言显示。
    pub const DELETED_LABEL: &str = "已删除";

    /// 对账窗口过滤器；`None` 与空串都表示不限制（与 HTTP 层留空一致）。
    #[derive(Debug, Clone, Copy, Default)]
    pub struct SummaryFilter<'a> {
        pub user_id: Option<&'a str>,
        pub forward_id: Option<&'a str>,
    }

    /// 直接 upsert 一天的一行（测试 / 运维脚本用；采样路径在事务里复用同一段 SQL）。
    pub async fn accumulate_daily(
        pool: &SqlitePool,
        day: &str,
        forward_id: &str,
        user_id: &str,
        bytes: i64,
        weighted: i64,
    ) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        upsert_daily(&mut conn, day, forward_id, user_id, bytes, weighted).await
    }

    async fn upsert_daily(
        conn: &mut sqlx::SqliteConnection,
        day: &str,
        forward_id: &str,
        user_id: &str,
        bytes: i64,
        weighted: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO forward_traffic_daily (day, forward_id, user_id, bytes, weighted)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(day, forward_id) DO UPDATE SET
                bytes = forward_traffic_daily.bytes + excluded.bytes,
                weighted = forward_traffic_daily.weighted + excluded.weighted",
        )
        .bind(day)
        .bind(forward_id)
        .bind(user_id)
        .bind(bytes)
        .bind(weighted)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// 对账视图：窗口合计 + 每日明细 + 按转发聚合。
    ///
    /// * 窗口是 UTC+8 自然日的闭区间 `[today-(days-1), today]`，`days` 夹到 1..=90；
    /// * `days` 缺失的日期补 0（升序），前端不用自己补；
    /// * 已删除的转发 / 用户仍保留行，名字回落为 [`DELETED_LABEL`]；
    /// * `by_forward` 按 `weighted`、`bytes` 降序，最后按 id 稳定排序。
    pub async fn summary(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        filter: SummaryFilter<'_>,
    ) -> anyhow::Result<ForwardTrafficSummary> {
        let days = days.clamp(1, 90);
        let (start, end) = super::stats::day_window(now, days);
        let user_id = filter.user_id.filter(|value| !value.is_empty());
        let forward_id = filter.forward_id.filter(|value| !value.is_empty());

        // 条件动态拼接：`(? IS NULL OR col = ?)` 会让 SQLite 放弃
        // `forward_traffic_daily(user_id, day)` 索引，改为扫描整个日期窗口。
        // 片段全是静态字符串，值仍走绑定参数。
        let mut total_sql = String::from(
            "SELECT COALESCE(SUM(bytes), 0), COALESCE(SUM(weighted), 0)
             FROM forward_traffic_daily
             WHERE day >= ? AND day <= ?",
        );
        if user_id.is_some() {
            total_sql.push_str(" AND user_id = ?");
        }
        if forward_id.is_some() {
            total_sql.push_str(" AND forward_id = ?");
        }
        let mut total_query = sqlx::query_as::<_, (i64, i64)>(&total_sql)
            .bind(&start)
            .bind(&end);
        if let Some(value) = user_id {
            total_query = total_query.bind(value);
        }
        if let Some(value) = forward_id {
            total_query = total_query.bind(value);
        }
        let (total_bytes, total_weighted) = total_query.fetch_one(pool).await?;

        #[derive(sqlx::FromRow)]
        struct DayRow {
            day: String,
            bytes: i64,
            weighted: i64,
        }

        let mut day_sql = String::from(
            "SELECT day, COALESCE(SUM(bytes), 0) AS bytes,
                    COALESCE(SUM(weighted), 0) AS weighted
             FROM forward_traffic_daily
             WHERE day >= ? AND day <= ?",
        );
        if user_id.is_some() {
            day_sql.push_str(" AND user_id = ?");
        }
        if forward_id.is_some() {
            day_sql.push_str(" AND forward_id = ?");
        }
        day_sql.push_str(" GROUP BY day ORDER BY day ASC");
        let mut day_query = sqlx::query_as::<_, DayRow>(&day_sql)
            .bind(&start)
            .bind(&end);
        if let Some(value) = user_id {
            day_query = day_query.bind(value);
        }
        if let Some(value) = forward_id {
            day_query = day_query.bind(value);
        }
        let day_rows = day_query.fetch_all(pool).await?;
        let mut by_day: HashMap<String, (i64, i64)> = day_rows
            .into_iter()
            .map(|row| (row.day, (row.bytes, row.weighted)))
            .collect();

        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        let mut filled = Vec::with_capacity(days as usize);
        for offset in 0..days {
            let date = crate::time::business_date(crate::time::business_day_start(first + offset));
            let (bytes, weighted) = by_day.remove(&date).unwrap_or((0, 0));
            filled.push(ForwardTrafficDay {
                day: date,
                bytes,
                weighted,
            });
        }

        #[derive(sqlx::FromRow)]
        struct GroupRow {
            forward_id: String,
            forward_name: Option<String>,
            user_id: String,
            user_name: Option<String>,
            bytes: i64,
            weighted: i64,
        }

        let mut group_sql = String::from(
            "SELECT t.forward_id AS forward_id,
                    f.name AS forward_name,
                    t.user_id AS user_id,
                    u.username AS user_name,
                    COALESCE(SUM(t.bytes), 0) AS bytes,
                    COALESCE(SUM(t.weighted), 0) AS weighted
             FROM forward_traffic_daily t
             LEFT JOIN forwards f ON f.id = t.forward_id
             LEFT JOIN users u ON u.id = t.user_id
             WHERE t.day >= ? AND t.day <= ?",
        );
        if user_id.is_some() {
            group_sql.push_str(" AND t.user_id = ?");
        }
        if forward_id.is_some() {
            group_sql.push_str(" AND t.forward_id = ?");
        }
        group_sql.push_str(
            " GROUP BY t.forward_id, t.user_id
              ORDER BY SUM(t.weighted) DESC, SUM(t.bytes) DESC,
                       t.forward_id ASC, t.user_id ASC",
        );
        let mut group_query = sqlx::query_as::<_, GroupRow>(&group_sql)
            .bind(&start)
            .bind(&end);
        if let Some(value) = user_id {
            group_query = group_query.bind(value);
        }
        if let Some(value) = forward_id {
            group_query = group_query.bind(value);
        }
        let group_rows = group_query.fetch_all(pool).await?;

        let by_forward = group_rows
            .into_iter()
            .map(|row| {
                let forward_deleted = row.forward_name.is_none();
                let user_deleted = row.user_name.is_none();
                ForwardTrafficRow {
                    forward_id: row.forward_id,
                    name: row
                        .forward_name
                        .unwrap_or_else(|| DELETED_LABEL.to_string()),
                    forward_deleted,
                    user_id: row.user_id,
                    user_name: row.user_name.unwrap_or_else(|| DELETED_LABEL.to_string()),
                    user_deleted,
                    bytes: row.bytes,
                    weighted: row.weighted,
                }
            })
            .collect();

        Ok(ForwardTrafficSummary {
            totals: ForwardTrafficTotals {
                bytes: total_bytes,
                weighted: total_weighted,
            },
            days: filled,
            by_forward,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn create_server(pool: &SqlitePool) -> String {
            super::super::servers::create(pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap()
                .0
                .id
        }

        async fn create_user(pool: &SqlitePool, username: &str) -> String {
            super::super::users::create(
                pool,
                super::super::users::NewUser {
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

        async fn bind_package(
            pool: &SqlitePool,
            user_id: &str,
            quota_bytes: Option<i64>,
        ) -> String {
            bind_package_with(pool, user_id, quota_bytes, "both", 1.0).await
        }

        async fn bind_package_with(
            pool: &SqlitePool,
            user_id: &str,
            quota_bytes: Option<i64>,
            direction: &str,
            node_ratio: f64,
        ) -> String {
            let package = super::super::packages::create(
                pool,
                super::super::packages::NewPackage {
                    name: "日卡".into(),
                    quota_bytes,
                    period_days: None,
                    direction: direction.into(),
                    node_ratio,
                    rule_template_id: None,
                    subscription_template_id: None,
                    speed_limit_kbps: None,
                    node_ids: None,
                },
            )
            .await
            .unwrap();
            super::super::user_packages::create(
                pool,
                user_id,
                super::super::user_packages::NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at: None,
                    reset_day: None,
                },
                &package,
            )
            .await
            .unwrap()
            .id
        }

        async fn create_forward(
            pool: &SqlitePool,
            server_id: &str,
            owner: Option<&str>,
            count_traffic: bool,
            listen_port: i64,
        ) -> crate::models::Forward {
            let input = super::super::forwards::NewForward {
                name: format!("fwd-{listen_port}"),
                listen_port,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            };
            match owner {
                Some(owner) => {
                    super::super::forwards::create_owned(pool, server_id, input, owner, 10)
                        .await
                        .unwrap()
                }
                None => super::super::forwards::create(pool, server_id, input)
                    .await
                    .unwrap(),
            }
        }

        async fn save_counters(
            pool: &SqlitePool,
            server_id: &str,
            forward_id: &str,
            traffic_in: Option<u64>,
            traffic_out: Option<u64>,
        ) {
            super::super::forwards::save_status(
                pool,
                server_id,
                &[super::super::forwards::NewForwardStatus {
                    forward_id: crate::forwards::desired_id(forward_id),
                    listening: true,
                    error: String::new(),
                    target_ok: Some(true),
                    target_error: None,
                    targets: Vec::new(),
                    traffic_in,
                    traffic_out,
                    probe_attempts: None,
                    probe_failures: None,
                }],
            )
            .await
            .unwrap();
        }

        /// 人为指定上一轮采样的计数器与窗口起点（模拟跨零点 / 离线多天）。
        ///
        /// 直接改库是为了精确控制窗口：正常路径下 `last_sampled_at` 只会由
        /// 采样器推进，测试不需要真的等上几天。
        async fn set_sampling_window(
            pool: &SqlitePool,
            forward_id: &str,
            last_in: i64,
            last_out: i64,
            last_sampled_at: i64,
        ) {
            sqlx::query(
                "UPDATE forwards
                    SET last_traffic_in = ?, last_traffic_out = ?, last_sampled_at = ?
                  WHERE id = ?",
            )
            .bind(last_in)
            .bind(last_out)
            .bind(last_sampled_at)
            .bind(forward_id)
            .execute(pool)
            .await
            .unwrap();
        }

        async fn package_used(pool: &SqlitePool, instance_id: &str) -> i64 {
            super::super::user_packages::find_view_by_id(pool, instance_id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes
        }

        async fn user_used(pool: &SqlitePool, user_id: &str) -> i64 {
            super::super::users::find_by_id(pool, user_id)
                .await
                .unwrap()
                .used_bytes
        }

        async fn forward(pool: &SqlitePool, id: &str) -> crate::models::Forward {
            super::super::forwards::find_by_id(pool, id)
                .await
                .unwrap()
                .unwrap()
        }

        /// 计费开关重新打开（服务器在线）时，基线必须对齐当前计数，
        /// 不能补记关闭期间的流量。
        #[tokio::test]
        async fn enabling_metering_while_online_aligns_to_the_current_counter() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "bob").await;
            let _package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), false, 20001).await;

            super::super::servers::mark_online(&pool, &server)
                .await
                .unwrap();
            // 关闭计费期间，Agent 的累计计数已经涨到 500；此时用户重新打开计费。
            save_counters(&pool, &server, &fwd.id, Some(500), Some(0)).await;
            super::super::forwards::update(
                &pool,
                &fwd.id,
                super::super::forwards::UpdateForward {
                    count_traffic: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();

            assert_eq!(
                forward(&pool, &fwd.id).await.last_traffic_in,
                500,
                "开启计费时基线应等于当前计数"
            );

            let now = 1_700_000_000;
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 0, "关闭期间的历史流量不能被补记");

            // 之后的新增量仍要照常计费。
            save_counters(&pool, &server, &fwd.id, Some(560), Some(0)).await;
            let report = run_round(&pool, now + 60).await.unwrap();
            assert_eq!(report.bytes, 60);
        }

        /// 开启计费时服务器离线：基线必须是「待对齐」，离线期间的流量不能补记。
        ///
        /// 旧行为：基线直接取 forward_status 里的旧值 1000；服务器重连后累计
        /// 计数器已经是 9000，下一次采样会把 8000 全部记进套餐。
        #[tokio::test]
        async fn enabling_metering_while_the_server_is_offline_waits_for_fresh_counters() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), false, 20000).await;

            // 离线前最后一次心跳：累计 1000。
            super::super::servers::mark_online(&pool, &server)
                .await
                .unwrap();
            save_counters(&pool, &server, &fwd.id, Some(1000), Some(0)).await;
            super::super::servers::mark_offline(&pool, &server)
                .await
                .unwrap();

            // 离线期间开启计费：此刻的 1000 是旧心跳，不能当作基线。
            let updated = super::super::forwards::update(
                &pool,
                &fwd.id,
                super::super::forwards::UpdateForward {
                    count_traffic: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert!(updated.count_traffic);
            assert_eq!(
                forward(&pool, &fwd.id).await.last_traffic_in,
                super::super::forwards::PENDING_TRAFFIC_BASELINE,
                "离线时开启计费应标记为待对齐"
            );

            // 离线期间的采样不能把旧计数对齐成基线。
            let now = 1_700_000_000;
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 0);
            assert_eq!(
                forward(&pool, &fwd.id).await.last_traffic_in,
                super::super::forwards::PENDING_TRAFFIC_BASELINE
            );

            // 重连：累计计数器已经到 9000。第一轮只对齐，不补记 1000→9000。
            super::super::servers::mark_online(&pool, &server)
                .await
                .unwrap();
            save_counters(&pool, &server, &fwd.id, Some(9000), Some(0)).await;
            let report = run_round(&pool, now + 60).await.unwrap();
            assert_eq!(report.bytes, 0, "重连后的第一轮只对齐基线");
            assert_eq!(forward(&pool, &fwd.id).await.last_traffic_in, 9000);
            assert_eq!(package_used(&pool, &package).await, 0);

            // 之后的增量照常计费。
            save_counters(&pool, &server, &fwd.id, Some(13_000), Some(0)).await;
            let report = run_round(&pool, now + 120).await.unwrap();
            assert_eq!(report.bytes, 4000);
            assert_eq!(package_used(&pool, &package).await, 4000);
        }

        /// 首次采样：last=0、current=100 → 计 100，并推进基线。
        #[tokio::test]
        async fn first_sample_counts_the_whole_counter() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(100), Some(0)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 100);
            assert_eq!(report.rules, 1);
            assert_eq!(report.failed, 0);

            let refreshed = forward(&pool, &fwd.id).await;
            assert_eq!(refreshed.last_traffic_in, 100);
            assert_eq!(refreshed.last_traffic_out, 0);
            assert_eq!(
                refreshed.last_sampled_at, now,
                "首次采样（last_sampled_at=0）必须把窗口推进到本轮 now"
            );
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 100);
            assert_eq!(package_used(&pool, &package).await, 100);
            assert_eq!(user_used(&pool, &user).await, 100);
        }

        /// 增量采样：last=100、current=250 → 计 150；同一行 upsert 累加。
        #[tokio::test]
        async fn later_samples_count_only_the_increment_into_one_daily_row() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            let now = 1_700_000_000;
            let day = crate::time::business_date(now);

            save_counters(&pool, &server, &fwd.id, Some(100), Some(0)).await;
            assert_eq!(run_round(&pool, now).await.unwrap().bytes, 100);

            save_counters(&pool, &server, &fwd.id, Some(250), Some(40)).await;
            assert_eq!(run_round(&pool, now).await.unwrap().bytes, 190);

            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 290);
            assert_eq!(daily_bytes_for_user(&pool, &day, &user).await.unwrap(), 290);
            let rows: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM forward_traffic_daily WHERE day = ? AND forward_id = ?",
            )
            .bind(day)
            .bind(&fwd.id)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(rows, 1, "同一天同一规则只能有一行");
            assert_eq!(package_used(&pool, &package).await, 290);
            let refreshed = forward(&pool, &fwd.id).await;
            assert_eq!(refreshed.last_traffic_in, 250);
            assert_eq!(refreshed.last_traffic_out, 40);
        }

        /// 计数器重置：last=250、current=30 → 计 30（不是 -220），基线跟着回退。
        #[tokio::test]
        async fn counter_reset_counts_current_instead_of_a_negative_delta() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            let now = 1_700_000_000;
            let day = crate::time::business_date(now);

            save_counters(&pool, &server, &fwd.id, Some(250), Some(0)).await;
            assert_eq!(run_round(&pool, now).await.unwrap().bytes, 250);

            // Agent 重启：累计计数器从 0 重新开始，此时读到 30。
            save_counters(&pool, &server, &fwd.id, Some(30), Some(0)).await;
            assert_eq!(run_round(&pool, now).await.unwrap().bytes, 30);

            let refreshed = forward(&pool, &fwd.id).await;
            assert_eq!(refreshed.last_traffic_in, 30, "重置后基线必须回退到新计数");
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 280);
            assert_eq!(package_used(&pool, &package).await, 280);
        }

        /// count_traffic=0 与管理员创建（无 owner）都不计：日表与用量都不动。
        #[tokio::test]
        async fn unmetered_and_admin_rules_are_skipped() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;

            let off = create_forward(&pool, &server, Some(&user), false, 20000).await;
            save_counters(&pool, &server, &off.id, Some(500), Some(500)).await;
            let admin = create_forward(&pool, &server, None, true, 20001).await;
            save_counters(&pool, &server, &admin.id, Some(500), Some(500)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 0);
            assert_eq!(report.rules, 0, "两条规则都不在候选里");
            assert_eq!(daily_bytes(&pool, &day, &off.id).await.unwrap(), 0);
            assert_eq!(daily_bytes(&pool, &day, &admin.id).await.unwrap(), 0);
            assert_eq!(package_used(&pool, &package).await, 0);
            assert_eq!(user_used(&pool, &user).await, 0);
            assert_eq!(forward(&pool, &off.id).await.last_traffic_in, 0);
            assert_eq!(forward(&pool, &admin.id).await.last_traffic_in, 0);
        }

        /// 无生效套餐：只记日表（bytes + weighted），不累计到用户总量
        /// 或任何套餐实例（没有可归属的额度）。
        #[tokio::test]
        async fn traffic_without_an_active_package_only_lands_in_the_daily_table() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(100), Some(0)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 100);
            // 没有实例时 billing_terms 退回 1 倍双向，加权值与原始值相等。
            assert_eq!(report.weighted, 100);
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 100);
            assert_eq!(daily_weighted(&pool, &day, &fwd.id).await.unwrap(), 100);
            assert_eq!(user_used(&pool, &user).await, 0);
        }

        /// direction=download：只计下行；上行只进日表 `bytes`（对账），
        /// 不进 `weighted`、不占额度。
        #[tokio::test]
        async fn download_direction_bills_only_downlink() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "download", 1.0).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(1000), Some(400)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1400, "原始字节 = 上行 + 下行");
            assert_eq!(report.weighted, 400, "只计下行");
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 1400);
            assert_eq!(daily_weighted(&pool, &day, &fwd.id).await.unwrap(), 400);
            assert_eq!(
                daily_bytes_for_user(&pool, &day, &user).await.unwrap(),
                1400
            );
            assert_eq!(
                daily_weighted_for_user(&pool, &day, &user).await.unwrap(),
                400
            );
            assert_eq!(package_used(&pool, &package).await, 400);
            assert_eq!(user_used(&pool, &user).await, 400);
        }

        /// direction=upload：只计上行；下行只进日表 `bytes`。
        #[tokio::test]
        async fn upload_direction_bills_only_uplink() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "upload", 1.0).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(1000), Some(400)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1400);
            assert_eq!(report.weighted, 1000, "只计上行");
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 1400);
            assert_eq!(daily_weighted(&pool, &day, &fwd.id).await.unwrap(), 1000);
            assert_eq!(package_used(&pool, &package).await, 1000);
            assert_eq!(user_used(&pool, &user).await, 1000);
        }

        /// direction=both + ratio=1：回归——加权值必须与原始值逐字节相等。
        #[tokio::test]
        async fn both_direction_with_ratio_one_keeps_weighted_equal_to_bytes() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "both", 1.0).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(1000), Some(400)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1400, "上下行之和");
            assert_eq!(report.weighted, report.bytes, "1 倍双向：加权即原始值");
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 1400);
            assert_eq!(daily_weighted(&pool, &day, &fwd.id).await.unwrap(), 1400);
            assert_eq!(package_used(&pool, &package).await, 1400);
            assert_eq!(user_used(&pool, &user).await, 1400);
        }

        /// node_ratio=2.0：加权后翻倍；日表 `bytes` 仍是原始值（对账不被污染）。
        #[tokio::test]
        async fn node_ratio_doubles_the_weighted_value_but_not_daily_bytes() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "both", 2.0).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(1000), Some(400)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1400, "原始值不受倍率影响");
            assert_eq!(report.weighted, 2800, "1400 × 2.0");
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 1400);
            assert_eq!(daily_weighted(&pool, &day, &fwd.id).await.unwrap(), 2800);
            assert_eq!(package_used(&pool, &package).await, 2800);
            assert_eq!(user_used(&pool, &user).await, 2800);
        }

        /// 与 Xray 路径**同一实现**：用 Xray 路径的 `billing_terms` +
        /// `weighted_bytes` 对同一组输入求值，结果必须与转发采样落库的
        /// `weighted` 与套餐用量完全相等。
        #[tokio::test]
        async fn forward_weighting_matches_the_xray_path_functions() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "download", 2.5).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            let (uplink, downlink) = (1000_u64, 400_u64);
            save_counters(&pool, &server, &fwd.id, Some(uplink), Some(downlink)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            run_round(&pool, now).await.unwrap();

            // 这段就是 crates/master/src/routes/agent.rs::record_delta 的换算：
            let instances = super::super::user_packages::list_billable(&pool, &user, now)
                .await
                .unwrap();
            let (direction, node_ratio) = metering::billing_terms(&instances);
            let xray_weighted = metering::weighted_bytes(uplink, downlink, direction, node_ratio);
            assert_eq!(xray_weighted, 1000, "下行 400 × 2.5");

            assert_eq!(
                daily_weighted(&pool, &day, &fwd.id).await.unwrap(),
                i64::try_from(xray_weighted).unwrap(),
                "转发路径与 Xray 路径必须共用同一换算实现"
            );
            assert_eq!(package_used(&pool, &package).await, 1000);
            assert_eq!(user_used(&pool, &user).await, 1000);
        }

        /// 迁移 0048：升级前写入的历史行没有加权数据，`weighted` 默认 0，
        /// 不追算（否则会把今天的套餐口径套到过去的流量上）。
        #[tokio::test]
        async fn historical_rows_default_weighted_to_zero() {
            let pool = setup().await;
            sqlx::query(
                "INSERT INTO forward_traffic_daily (day, forward_id, user_id, bytes)
                 VALUES ('2025-01-01', 'fwd-old', 'user-old', 900)",
            )
            .execute(&pool)
            .await
            .unwrap();

            assert_eq!(
                daily_bytes(&pool, "2025-01-01", "fwd-old").await.unwrap(),
                900
            );
            assert_eq!(
                daily_weighted(&pool, "2025-01-01", "fwd-old")
                    .await
                    .unwrap(),
                0
            );
        }

        /// 并发两轮采样只能认领同一份增量一次（事务 + 条件更新）。
        #[tokio::test]
        async fn concurrent_rounds_do_not_double_count() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;
            save_counters(&pool, &server, &fwd.id, Some(100), Some(0)).await;

            let now = 1_700_000_000;
            let day = crate::time::business_date(now);
            let (first, second) = tokio::join!(run_round(&pool, now), run_round(&pool, now));
            let first = first.unwrap();
            let second = second.unwrap();
            assert_eq!(
                first.bytes + second.bytes,
                100,
                "同一份 100 字节只能被认领一次：{first:?} / {second:?}"
            );
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 100);
            assert_eq!(package_used(&pool, &package).await, 100);
            assert_eq!(forward(&pool, &fwd.id).await.last_traffic_in, 100);

            // 再跑一轮：没有新流量，什么都不变。
            assert_eq!(run_round(&pool, now).await.unwrap().bytes, 0);
            assert_eq!(daily_bytes(&pool, &day, &fwd.id).await.unwrap(), 100);
            assert_eq!(package_used(&pool, &package).await, 100);
        }

        /// 纯逻辑：按秒数比例四舍五入，余数补给最后一天，总和严格不变。
        #[test]
        fn weight_allocation_rounds_and_puts_the_remainder_last() {
            assert_eq!(allocate_by_weight(1201, &[600, 600]), vec![601, 600]);
            assert_eq!(
                allocate_by_weight(1003, &[43200, 86400, 86400, 43200]),
                vec![167, 334, 334, 168]
            );
            assert_eq!(allocate_by_weight(0, &[10, 20]), vec![0, 0]);
            assert_eq!(allocate_by_weight(7, &[]), Vec::<i64>::new());
        }

        /// 极端舍入：「补余数」为负时从最大的一份借回，仍然不丢字节、不造字节。
        #[test]
        fn weight_allocation_never_loses_or_invents_bytes() {
            let parts = allocate_by_weight(2, &[1001, 1001, 997, 1]);
            assert_eq!(parts.iter().sum::<i64>(), 2);
            assert!(parts.iter().all(|part| *part >= 0));
        }

        /// 窗口解析：0 / 未来时间 / 等于 now 都退回一个采样周期；
        /// 超长窗口裁剪到兜底上限，但终点仍是 now。
        #[test]
        fn sampling_window_handles_first_sample_clock_skew_and_huge_spans() {
            let now = 1_700_000_000;
            assert_eq!(
                sampling_window(0, now),
                (now - SAMPLE_PERIOD_SECS, now, true, false)
            );
            assert_eq!(
                sampling_window(now + 10, now),
                (now - SAMPLE_PERIOD_SECS, now, true, false),
                "时钟回拨不能产生反向窗口"
            );
            assert_eq!(
                sampling_window(now, now),
                (now - SAMPLE_PERIOD_SECS, now, true, false)
            );
            assert_eq!(
                sampling_window(now - 60, now),
                (now - 60, now, false, false)
            );

            let too_old = now - (MAX_WINDOW_DAYS + 1) * crate::time::SECONDS_PER_DAY;
            let (start, end, first, clamped) = sampling_window(too_old, now);
            assert!(!first && clamped);
            assert_eq!(end, now);
            assert_eq!(start, now - MAX_WINDOW_DAYS * crate::time::SECONDS_PER_DAY);
        }

        /// 窗口覆盖的 UTC+8 天数：23:50 → 00:10 是两天各 600 秒。
        #[test]
        fn window_day_weights_cover_utc_plus_eight_days() {
            let start = at("2026-11-14T23:50:00+08:00");
            let end = at("2026-11-15T00:10:00+08:00");
            assert_eq!(
                window_day_weights(start, end),
                vec![
                    ("2026-11-14".to_string(), 600),
                    ("2026-11-15".to_string(), 600)
                ]
            );
        }

        /// 回归：窗口完全落在某一天内 → 全部记该天，不产生相邻天的行。
        #[tokio::test]
        async fn window_inside_one_business_day_keeps_everything_there() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;

            let start = at("2026-11-15T09:00:00+08:00");
            let now = at("2026-11-15T09:01:00+08:00");
            set_sampling_window(&pool, &fwd.id, 0, 0, start).await;
            save_counters(&pool, &server, &fwd.id, Some(1234), Some(0)).await;

            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1234);
            assert_eq!(report.weighted, 1234);
            assert_eq!(
                daily_bytes(&pool, "2026-11-15", &fwd.id).await.unwrap(),
                1234
            );
            assert_eq!(
                daily_weighted(&pool, "2026-11-15", &fwd.id).await.unwrap(),
                1234
            );
            assert_eq!(
                daily_bytes(&pool, "2026-11-14", &fwd.id).await.unwrap(),
                0,
                "窗口之外的天不能凭空多出行"
            );
            assert_eq!(package_used(&pool, &package).await, 1234);
            assert_eq!(user_used(&pool, &user).await, 1234);
            assert_eq!(forward(&pool, &fwd.id).await.last_sampled_at, now);
        }

        /// 跨 UTC+8 零点的一次采样：23:50 → 00:10 各占 600 秒，
        /// 1201 字节拆成 601 / 600（四舍五入 + 余数补最后一天），
        /// `weighted` 用同一组秒数比例，两天之和都等于原增量。
        #[tokio::test]
        async fn crossing_midnight_splits_the_increment_by_seconds() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;

            let start = at("2026-11-14T23:50:00+08:00");
            let now = at("2026-11-15T00:10:00+08:00");
            set_sampling_window(&pool, &fwd.id, 0, 0, start).await;
            save_counters(&pool, &server, &fwd.id, Some(1201), Some(0)).await;

            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1201);
            let first = daily_bytes(&pool, "2026-11-14", &fwd.id).await.unwrap();
            let second = daily_bytes(&pool, "2026-11-15", &fwd.id).await.unwrap();
            assert_eq!((first, second), (601, 600), "按秒数占比四舍五入");
            assert_eq!(
                first + second,
                report.bytes,
                "两天之和必须等于原增量，不丢不造"
            );
            // both + ratio=1：同一组权重切分，weighted 与 bytes 逐天相等。
            assert_eq!(
                daily_weighted(&pool, "2026-11-14", &fwd.id).await.unwrap(),
                first
            );
            assert_eq!(
                daily_weighted(&pool, "2026-11-15", &fwd.id).await.unwrap(),
                second
            );
            assert_eq!(package_used(&pool, &package).await, 1201);
            assert_eq!(user_used(&pool, &user).await, 1201);
            assert_eq!(forward(&pool, &fwd.id).await.last_sampled_at, now);
        }

        /// 离线 3 天后重连：窗口跨 4 个 UTC+8 自然日（各 12h / 24h / 24h / 12h），
        /// 1003 字节按秒数比例分成 167 / 334 / 334 / 168，余数落在最后一天。
        /// `weighted`（ratio=2.0）用同一组比例：334 / 669 / 669 / 334。
        #[tokio::test]
        async fn offline_three_days_spreads_the_increment_over_four_days() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package_with(&pool, &user, Some(10_000), "both", 2.0).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;

            let start = at("2026-11-14T12:00:00+08:00");
            let now = at("2026-11-17T12:00:00+08:00");
            set_sampling_window(&pool, &fwd.id, 0, 0, start).await;
            save_counters(&pool, &server, &fwd.id, Some(1003), Some(0)).await;

            let report = run_round(&pool, now).await.unwrap();
            assert_eq!(report.bytes, 1003);
            assert_eq!(report.weighted, 2006, "1003 × 2.0");

            let expected = [
                ("2026-11-14", 167_i64, 334_i64),
                ("2026-11-15", 334, 669),
                ("2026-11-16", 334, 669),
                ("2026-11-17", 168, 334),
            ];
            let mut bytes_sum = 0;
            let mut weighted_sum = 0;
            for (day, bytes, weighted) in expected {
                let actual_bytes = daily_bytes(&pool, day, &fwd.id).await.unwrap();
                let actual_weighted = daily_weighted(&pool, day, &fwd.id).await.unwrap();
                assert_eq!(actual_bytes, bytes, "{day} 原始字节");
                assert_eq!(actual_weighted, weighted, "{day} 加权字节");
                bytes_sum += actual_bytes;
                weighted_sum += actual_weighted;
            }
            assert_eq!(bytes_sum, 1003, "四天之和必须等于原增量");
            assert_eq!(weighted_sum, 2006, "加权值也不能在分摊中丢失");
            assert_eq!(
                daily_bytes(&pool, "2026-11-17", &fwd.id).await.unwrap(),
                168,
                "余数补给最后一天"
            );
            // 用户/套餐总量与拆分前一致：只累加一次总 weighted。
            assert_eq!(package_used(&pool, &package).await, 2006);
            assert_eq!(user_used(&pool, &user).await, 2006);
            assert_eq!(forward(&pool, &fwd.id).await.last_sampled_at, now);
        }

        /// 没有新流量时不推进窗口起点：离线 / 空闲期间窗口保持打开，
        /// 重连后的增量才能按实际覆盖的天数分摊。
        #[tokio::test]
        async fn a_zero_delta_round_keeps_the_window_start() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let _package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;

            let start = at("2026-11-14T12:00:00+08:00");
            set_sampling_window(&pool, &fwd.id, 0, 0, start).await;
            save_counters(&pool, &server, &fwd.id, Some(0), Some(0)).await;

            let report = run_round(&pool, start + 3600).await.unwrap();
            assert_eq!(report.bytes, 0);
            assert_eq!(
                forward(&pool, &fwd.id).await.last_sampled_at,
                start,
                "没有认领增量就不能把窗口往前推"
            );
        }

        /// 并发两轮采样：跨天分摊也只认领一次，不会把同一段增量摊两遍。
        #[tokio::test]
        async fn concurrent_rounds_do_not_duplicate_a_multi_day_split() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, Some(10_000)).await;
            let fwd = create_forward(&pool, &server, Some(&user), true, 20000).await;

            let start = at("2026-11-14T12:00:00+08:00");
            let now = at("2026-11-17T12:00:00+08:00");
            set_sampling_window(&pool, &fwd.id, 0, 0, start).await;
            save_counters(&pool, &server, &fwd.id, Some(1003), Some(0)).await;

            let (first, second) = tokio::join!(run_round(&pool, now), run_round(&pool, now));
            let first = first.unwrap();
            let second = second.unwrap();
            assert_eq!(
                first.bytes + second.bytes,
                1003,
                "跨天分摊同样只能被一个事务认领：{first:?} / {second:?}"
            );

            let mut total = 0;
            for day in ["2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"] {
                total += daily_bytes(&pool, day, &fwd.id).await.unwrap();
            }
            assert_eq!(total, 1003);
            assert_eq!(
                daily_bytes(&pool, "2026-11-17", &fwd.id).await.unwrap(),
                168
            );
            assert_eq!(package_used(&pool, &package).await, 1003);
            assert_eq!(user_used(&pool, &user).await, 1003);
            assert_eq!(forward(&pool, &fwd.id).await.last_sampled_at, now);
        }

        fn at(rfc3339: &str) -> i64 {
            chrono::DateTime::parse_from_rfc3339(rfc3339)
                .unwrap()
                .timestamp()
        }

        /// 窗口过滤、补零、合计与两种过滤器必须一致。
        #[tokio::test]
        async fn summary_filters_window_and_both_dimensions() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let alice = create_user(&pool, "alice").await;
            let bob = create_user(&pool, "bob").await;
            let alice_fwd = create_forward(&pool, &server, Some(&alice), true, 20000).await;
            let bob_fwd = create_forward(&pool, &server, Some(&bob), true, 20001).await;

            let now = at("2026-11-15T12:00:00+08:00");
            let today = "2026-11-15";
            let yesterday = "2026-11-14";
            let outside = "2026-11-10";
            accumulate_daily(&pool, today, &alice_fwd.id, &alice, 100, 120)
                .await
                .unwrap();
            accumulate_daily(&pool, yesterday, &alice_fwd.id, &alice, 50, 60)
                .await
                .unwrap();
            accumulate_daily(&pool, today, &bob_fwd.id, &bob, 7, 8)
                .await
                .unwrap();
            // 窗口外（3 天从 11-13 起）的数据不能被带进来。
            accumulate_daily(&pool, outside, &alice_fwd.id, &alice, 999, 999)
                .await
                .unwrap();

            let report = summary(&pool, now, 3, SummaryFilter::default())
                .await
                .unwrap();
            assert_eq!(
                report
                    .days
                    .iter()
                    .map(|row| row.day.as_str())
                    .collect::<Vec<_>>(),
                ["2026-11-13", yesterday, today]
            );
            assert_eq!(report.totals.bytes, 157);
            assert_eq!(report.totals.weighted, 188);
            assert_eq!(report.by_forward.len(), 2);
            assert_eq!(report.by_forward[0].forward_id, alice_fwd.id);
            assert_eq!(report.by_forward[0].bytes, 150);
            assert_eq!(report.by_forward[0].weighted, 180);
            assert_eq!(report.by_forward[1].forward_id, bob_fwd.id);

            let scoped = summary(
                &pool,
                now,
                3,
                SummaryFilter {
                    user_id: Some(&alice),
                    forward_id: None,
                },
            )
            .await
            .unwrap();
            assert_eq!(scoped.totals.bytes, 150);
            assert_eq!(scoped.totals.weighted, 180);
            assert_eq!(scoped.by_forward.len(), 1);
            assert_eq!(scoped.by_forward[0].user_id, alice);
            assert_eq!(scoped.days[1].bytes, 50);
            assert_eq!(scoped.days[1].weighted, 60);
            assert_eq!(scoped.days[2].bytes, 100);
            assert_eq!(scoped.days[2].weighted, 120);

            let by_forward = summary(
                &pool,
                now,
                3,
                SummaryFilter {
                    user_id: None,
                    forward_id: Some(&bob_fwd.id),
                },
            )
            .await
            .unwrap();
            assert_eq!(by_forward.totals.bytes, 7);
            assert_eq!(by_forward.by_forward.len(), 1);
            assert_eq!(by_forward.by_forward[0].user_name, "bob");

            // 空过滤器传空串等同不限制；空窗口仍补齐所有日期。
            let empty = summary(
                &pool,
                now,
                3,
                SummaryFilter {
                    user_id: Some(""),
                    forward_id: Some(""),
                },
            )
            .await
            .unwrap();
            assert_eq!(empty.totals.bytes, 157);
        }

        /// 没有任何采样：合计 0、日期补齐、按转发为空。
        #[tokio::test]
        async fn summary_without_data_is_zero_filled() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let report = summary(&pool, now, 7, SummaryFilter::default())
                .await
                .unwrap();

            assert_eq!(report.totals, ForwardTrafficTotals::default());
            assert_eq!(report.days.len(), 7);
            assert!(report
                .days
                .iter()
                .all(|row| row.bytes == 0 && row.weighted == 0));
            assert!(report.by_forward.is_empty());
        }

        /// 已删除的转发 / 用户不能让历史行消失：保留行并标记 deleted。
        #[tokio::test]
        async fn summary_keeps_rows_for_deleted_forwards_and_users() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let alice = create_user(&pool, "alice").await;
            let bob = create_user(&pool, "bob").await;
            let alice_fwd = create_forward(&pool, &server, Some(&alice), true, 20000).await;
            let bob_fwd = create_forward(&pool, &server, Some(&bob), true, 20001).await;

            let now = at("2026-11-15T12:00:00+08:00");
            accumulate_daily(&pool, "2026-11-15", &alice_fwd.id, &alice, 10, 20)
                .await
                .unwrap();
            accumulate_daily(&pool, "2026-11-15", &bob_fwd.id, &bob, 30, 40)
                .await
                .unwrap();

            // 只删转发：用户仍在。
            assert!(super::super::forwards::delete(&pool, &alice_fwd.id)
                .await
                .unwrap());
            // 删用户：该用户名下的转发也会一并删除。
            assert!(
                super::super::users::delete(&pool, &bob)
                    .await
                    .unwrap()
                    .deleted
            );

            let report = summary(&pool, now, 7, SummaryFilter::default())
                .await
                .unwrap();
            assert_eq!(report.totals.bytes, 40, "删除不能让历史字节消失");
            assert_eq!(report.by_forward.len(), 2);

            let alice_row = report
                .by_forward
                .iter()
                .find(|row| row.user_id == alice)
                .expect("转发行必须保留");
            assert!(alice_row.forward_deleted);
            assert!(!alice_row.user_deleted);
            assert_eq!(alice_row.name, DELETED_LABEL);
            assert_eq!(alice_row.user_name, "alice");

            let bob_row = report
                .by_forward
                .iter()
                .find(|row| row.user_id == bob)
                .expect("已删用户的行必须保留");
            assert!(bob_row.forward_deleted);
            assert!(bob_row.user_deleted);
            assert_eq!(bob_row.name, DELETED_LABEL);
            assert_eq!(bob_row.user_name, DELETED_LABEL);
        }

        /// 探测窗口计数：累计值差分成 5 分钟桶；首次观测 / 计数回绕都不记增量。
        #[tokio::test]
        async fn save_status_records_probe_deltas_and_discards_wraps() {
            let pool = setup().await;
            let server = create_server(&pool).await;
            let forward_id = "chain-demo-0-srv-a".to_string();
            let status = |attempts: Option<u64>, failures: Option<u64>| {
                super::super::forwards::NewForwardStatus {
                    forward_id: forward_id.clone(),
                    listening: true,
                    error: String::new(),
                    target_ok: Some(true),
                    target_error: None,
                    targets: Vec::new(),
                    traffic_in: None,
                    traffic_out: None,
                    probe_attempts: attempts,
                    probe_failures: failures,
                }
            };

            // 第一次观测：只有累计值，没有基线 → 不写样本（不能把历史全算进一个桶）。
            super::super::forwards::save_status(&pool, &server, &[status(Some(40), Some(2))])
                .await
                .unwrap();
            let now = super::super::now();
            let totals = super::super::chain_probe::totals_for_forwards(
                &pool,
                std::slice::from_ref(&forward_id),
                0,
                now + 1_000,
            )
            .await
            .unwrap();
            assert!(totals.is_empty(), "首次上报只建立基线");

            // 第二次：40 → 60、2 → 3，增量 20 / 1。
            super::super::forwards::save_status(&pool, &server, &[status(Some(60), Some(3))])
                .await
                .unwrap();
            let totals = super::super::chain_probe::totals_for_forwards(
                &pool,
                std::slice::from_ref(&forward_id),
                0,
                now + 1_000,
            )
            .await
            .unwrap();
            let counts = totals.get(&forward_id).copied().unwrap();
            assert_eq!((counts.attempts, counts.failures), (20, 1));

            // 回绕（Agent 重启）：计数变小 → 不记负数，只换基线。
            super::super::forwards::save_status(&pool, &server, &[status(Some(5), Some(0))])
                .await
                .unwrap();
            let totals = super::super::chain_probe::totals_for_forwards(
                &pool,
                std::slice::from_ref(&forward_id),
                0,
                now + 1_000,
            )
            .await
            .unwrap();
            assert_eq!(totals.get(&forward_id).copied().unwrap().attempts, 20);

            // 回绕后继续累计：5 → 15、0 → 1，增量 10 / 1。
            super::super::forwards::save_status(&pool, &server, &[status(Some(15), Some(1))])
                .await
                .unwrap();
            let totals = super::super::chain_probe::totals_for_forwards(
                &pool,
                std::slice::from_ref(&forward_id),
                0,
                now + 1_000,
            )
            .await
            .unwrap();
            let counts = totals.get(&forward_id).copied().unwrap();
            assert_eq!((counts.attempts, counts.failures), (30, 2));

            // 旧 Agent（None）不产生样本，也不能把已有基线清掉。
            super::super::forwards::save_status(&pool, &server, &[status(None, None)])
                .await
                .unwrap();
            let totals = super::super::chain_probe::totals_for_forwards(
                &pool,
                std::slice::from_ref(&forward_id),
                0,
                now + 1_000,
            )
            .await
            .unwrap();
            assert_eq!(totals.get(&forward_id).copied().unwrap().attempts, 30);
        }
    }
}

/// 迁移 0091：历史成员转发的 `count_traffic` 回填与管理员隔离。
#[cfg(test)]
mod legacy_forward_billing_migration_tests {
    use super::*;

    async fn migrate_to_90() -> SqlitePool {
        let db = crate::Db::connect("sqlite::memory:").await.unwrap();
        for migration in crate::MIGRATOR
            .iter()
            .filter(|migration| migration.version <= 90)
        {
            sqlx::raw_sql(&migration.sql)
                .execute(&db.pool)
                .await
                .unwrap_or_else(|error| panic!("执行迁移 {} 失败：{error}", migration.version));
        }
        db.pool
    }

    fn input(name: &str, port: i64, count_traffic: bool) -> forwards::NewForward {
        forwards::NewForward {
            name: name.into(),
            listen_port: port,
            target_host: "10.0.0.8".into(),
            target_port: 443,
            enabled: true,
            count_traffic,
            engine: "native".into(),
            protocol: "tcp".into(),
            proxy_protocol: false,
        }
    }

    #[tokio::test]
    async fn migration_0091_backfills_only_member_forwards_and_is_idempotent() {
        let pool = migrate_to_90().await;
        let server = servers::create(&pool, "hk-1", "203.0.113.7", "external")
            .await
            .unwrap()
            .0
            .id;
        let member = users::create(
            &pool,
            users::NewUser {
                username: "member".into(),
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
        let admin = users::create(
            &pool,
            users::NewUser {
                username: "admin".into(),
                password: "devpass123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id;

        // 需要回填：成员拥有的旧规则，count_traffic = 0。
        let member_off = forwards::create_owned(
            &pool,
            &server,
            input("member-off", 23001, false),
            &member,
            10,
        )
        .await
        .unwrap();
        // 正常数据：成员规则已开启计费，且已有自定义基线 → 必须原样保留。
        let member_on =
            forwards::create_owned(&pool, &server, input("member-on", 23002, true), &member, 10)
                .await
                .unwrap();
        sqlx::query(
            "UPDATE forwards SET last_traffic_in = 111, last_traffic_out = 222,
                    last_sampled_at = 333 WHERE id = ?",
        )
        .bind(&member_on.id)
        .execute(&pool)
        .await
        .unwrap();
        // 管理员账号拥有的规则（用户端接口理论上不会产生，但必须保留原值）。
        let admin_owned = forwards::create_owned(
            &pool,
            &server,
            input("admin-owned", 23003, false),
            &admin,
            10,
        )
        .await
        .unwrap();
        // 管理员创建（无属主）的历史规则。
        let ownerless = forwards::create(&pool, &server, input("ownerless", 23004, false))
            .await
            .unwrap();
        // 无属主旧 API Token：迁移不得猜测创建者。
        sqlx::query(
            "INSERT INTO api_tokens (id, name, token_hash, scope, created_at)
             VALUES ('legacy-token', 'legacy', 'hash', 'admin', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let migration = crate::MIGRATOR
            .iter()
            .find(|migration| migration.version == 91)
            .expect("必须存在 0091 成员转发计费回填迁移");
        // 连跑两次验证幂等。
        for _ in 0..2 {
            sqlx::raw_sql(&migration.sql).execute(&pool).await.unwrap();
        }

        let backfilled = forwards::find_by_id(&pool, &member_off.id)
            .await
            .unwrap()
            .unwrap();
        assert!(backfilled.count_traffic, "旧成员转发必须补开计费");
        assert_eq!(
            backward_baseline(&backfilled),
            (-1, -1),
            "补开计费必须写待对齐基线，不能补记历史流量"
        );
        assert!(
            backfilled.last_sampled_at > 0,
            "补开计费时采样窗口从迁移时刻开始"
        );

        let untouched = forwards::find_by_id(&pool, &member_on.id)
            .await
            .unwrap()
            .unwrap();
        assert!(untouched.count_traffic);
        assert_eq!(backward_baseline(&untouched), (111, 222));
        assert_eq!(untouched.last_sampled_at, 333, "正常数据必须保持不变");

        for forward in [&admin_owned, &ownerless] {
            let row = forwards::find_by_id(&pool, &forward.id)
                .await
                .unwrap()
                .unwrap();
            assert!(
                !row.count_traffic,
                "管理员（含无属主）规则必须保持原值：{}",
                row.name
            );
            assert_eq!(
                backward_baseline(&row),
                (0, 0),
                "管理员规则基线不能被回填改写"
            );
        }

        let token = api_tokens::get(&pool, "legacy-token")
            .await
            .unwrap()
            .unwrap();
        assert!(
            token.owner_user_id.is_none(),
            "无属主旧 API Token 不能被猜测归属"
        );
    }

    fn backward_baseline(forward: &crate::models::Forward) -> (i64, i64) {
        (forward.last_traffic_in, forward.last_traffic_out)
    }
}

/// 转发链入口流量采样（迁移 0073）。
///
/// 链在 Agent 侧被推导成**合成的 forward 规则**（`chain-<id>-<seq>[-<server>]`），
/// 只出现在 `forward_status` 里，没有 `forwards` 行，因此 [`super::forward_traffic`]
/// 的候选查询永远看不到它们。本模块把链入口的累计计数器转成
/// `chain_traffic_daily`，并复用普通转发的窗口/分摊/套餐口径：
///
/// * **只采样入口组**（`chain_groups.seq = MIN(seq)`，即第 1 跳）。客户端流量
///   从入口进入链，后续跳转发的是同一份流量的再转发；把每一跳都记一遍会把
///   一段流量按跳数重复计费。入口组有多台成员服务器时逐台累加，它们各自
///   承担一部分入口流量（多入口 / 多路径），不是重复。
/// * **基线按入口成员存**（`chain_traffic_baseline(chain_id, server_id)`）：
///   每台 Agent 有独立计数器，聚合基线会在成员增删 / 计数器归零时跳变。
/// * **归属用户**：`chains` 没有 `count_traffic` 字段，语义定为「链归属用户
///   即计费对象」——`owner_user_id IS NOT NULL AND enabled = 1` 的链全部计入
///   所属用户；管理员链（owner = NULL）没有可归属的套餐，与管理员转发一样
///   不采样。要停止计量就停用链（Agent 会移除规则、`forward_status` 随之消失），
///   与普通转发的 `enabled` 语义一致。
/// * **旧数据不回归**：基线表初始为空，第一次看到某成员时只把基线对齐到
///   当前累计值、不补记；升级前的链流量不会被回填。
///
/// 并发安全与普通转发相同：每个成员的「认领增量 + 日表 upsert + 用户/套餐
/// 累加」在一个 `BEGIN IMMEDIATE` 事务里完成，基线用旧值做 CAS；两条采样线
/// 写不同的日表，互不覆盖。
pub mod chain_traffic {
    use std::collections::HashMap;

    use super::forward_traffic::{
        billable_instances, credit_weighted_usage, sampling_window, split_across_days,
        LONG_WINDOW_SECS, MAX_WINDOW_DAYS,
    };
    use super::forwards::PENDING_TRAFFIC_BASELINE;
    use super::*;

    use crate::metering;

    /// 一轮链入口采样的结果。
    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    pub struct SampleReport {
        /// 本轮实际检查过的入口成员数（含增量为 0、被 CAS 跳过的）。
        pub entries: usize,
        /// 本轮认领的**原始**字节总数（上行 + 下行，未加权）。
        pub bytes: i64,
        /// 本轮按套餐口径换算后**计入配额**的字节总数。
        pub weighted: i64,
        /// 读取/写入失败、被跳过的入口成员数；单个失败不影响其它成员。
        pub failed: usize,
    }

    /// 一个待采样的链入口成员：基线（按成员存）与心跳当前计数。
    #[derive(Debug, Clone)]
    struct Candidate {
        chain_id: String,
        user_id: String,
        server_id: String,
        /// 与 Agent 下发一致的合成 forward id。
        forward_id: String,
        /// 基线行是否已存在；第一次看到该入口成员时为 `false`。
        baseline_present: bool,
        last_in: i64,
        last_out: i64,
        /// 上一次成功认领增量时的 Unix 秒；0 = 从未采样。
        last_sampled_at: i64,
        current_in: Option<i64>,
        current_out: Option<i64>,
        /// 采样时服务器是否在线；离线时「待对齐」标记必须保持。
        server_online: bool,
    }

    /// 列出所有「已启用、有归属用户、入口组有计数器」的链入口成员。
    ///
    /// 入口组取 `MIN(seq)`（正常就是 0）；只 JOIN 该组的成员，因此
    /// 中转 / 出口跳的状态行不会被候选查询带进来。
    async fn candidates(pool: &SqlitePool) -> anyhow::Result<Vec<Candidate>> {
        #[derive(sqlx::FromRow)]
        struct EntryRow {
            chain_id: String,
            user_id: String,
            entry_seq: i64,
            server_id: String,
            member_count: i64,
            server_online: bool,
            baseline_present: bool,
            last_traffic_in: i64,
            last_traffic_out: i64,
            last_sampled_at: i64,
        }

        let entries = sqlx::query_as::<_, EntryRow>(
            "SELECT c.id AS chain_id,
                    c.owner_user_id AS user_id,
                    g.seq AS entry_seq,
                    m.server_id AS server_id,
                    (SELECT COUNT(*) FROM chain_group_members cm
                      WHERE cm.group_id = g.id) AS member_count,
                    s.status = 'online' AS server_online,
                    b.chain_id IS NOT NULL AS baseline_present,
                    COALESCE(b.last_traffic_in, 0) AS last_traffic_in,
                    COALESCE(b.last_traffic_out, 0) AS last_traffic_out,
                    COALESCE(b.last_sampled_at, 0) AS last_sampled_at
             FROM chains c
             JOIN chain_groups g
               ON g.chain_id = c.id
              AND g.seq = (SELECT MIN(g2.seq) FROM chain_groups g2
                            WHERE g2.chain_id = c.id)
             JOIN chain_group_members m ON m.group_id = g.id
             JOIN servers s ON s.id = m.server_id
             LEFT JOIN chain_traffic_baseline b
               ON b.chain_id = c.id AND b.server_id = m.server_id
             WHERE c.enabled = 1 AND c.owner_user_id IS NOT NULL
             ORDER BY c.id ASC, m.server_id ASC",
        )
        .fetch_all(pool)
        .await?;
        if entries.is_empty() {
            return Ok(Vec::new());
        }

        #[derive(sqlx::FromRow)]
        struct StatusRow {
            server_id: String,
            forward_id: String,
            traffic_in: Option<i64>,
            traffic_out: Option<i64>,
        }

        // 计数只有 native 引擎才有；realm / nftables 上报 NULL，自然不在候选里。
        let statuses = sqlx::query_as::<_, StatusRow>(
            "SELECT server_id, forward_id, traffic_in, traffic_out
             FROM forward_status
             WHERE traffic_in IS NOT NULL OR traffic_out IS NOT NULL",
        )
        .fetch_all(pool)
        .await?;
        let mut by_key: HashMap<(String, String), (Option<i64>, Option<i64>)> = statuses
            .into_iter()
            .map(|row| {
                (
                    (row.server_id, row.forward_id),
                    (row.traffic_in, row.traffic_out),
                )
            })
            .collect();

        Ok(entries
            .into_iter()
            .filter_map(|row| {
                let member_count = usize::try_from(row.member_count.max(0)).unwrap_or(usize::MAX);
                let forward_id = crate::chains::forward_id(
                    &row.chain_id,
                    row.entry_seq,
                    &row.server_id,
                    member_count,
                );
                // 与转发列表同口径：优先认当前合成 id，再退回旧格式（单成员组
                // 两者相同；多成员组只可能来自更早的主控）。
                let legacy = crate::chains::legacy_forward_id(&row.chain_id, row.entry_seq);
                let status = by_key
                    .remove(&(row.server_id.clone(), forward_id.clone()))
                    .or_else(|| by_key.remove(&(row.server_id.clone(), legacy)))?;
                Some(Candidate {
                    chain_id: row.chain_id,
                    user_id: row.user_id,
                    server_id: row.server_id,
                    forward_id,
                    baseline_present: row.baseline_present,
                    last_in: row.last_traffic_in,
                    last_out: row.last_traffic_out,
                    last_sampled_at: row.last_sampled_at,
                    current_in: status.0,
                    current_out: status.1,
                    server_online: row.server_online,
                })
            })
            .collect())
    }

    /// 跑一轮链入口采样；单个成员的失败只记日志并计入 `failed`。
    pub async fn run_round(pool: &SqlitePool, now: i64) -> anyhow::Result<SampleReport> {
        let mut report = SampleReport::default();
        for candidate in candidates(pool).await? {
            match sample_one(pool, &candidate, now).await {
                Ok((bytes, weighted)) => {
                    report.entries += 1;
                    report.bytes = report.bytes.saturating_add(bytes);
                    report.weighted = report.weighted.saturating_add(weighted);
                }
                Err(error) => {
                    report.failed += 1;
                    tracing::warn!(
                        chain_id = %candidate.chain_id,
                        server_id = %candidate.server_id,
                        forward_id = %candidate.forward_id,
                        error = %error,
                        "转发链入口流量采样失败，已跳过该成员"
                    );
                }
            }
        }
        Ok(report)
    }

    /// 单成员：一个写事务里完成「对齐/认领基线 → 换算 → 按天分摊 →
    /// 链日表 upsert → 用户/套餐累加」。
    async fn sample_one(
        pool: &SqlitePool,
        candidate: &Candidate,
        now: i64,
    ) -> anyhow::Result<(i64, i64)> {
        let mut conn = pool.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let result = sample_in(&mut conn, candidate, now).await;
        match result {
            Ok(sample) => {
                if let Err(error) = sqlx::query("COMMIT").execute(&mut *conn).await {
                    let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                    return Err(error.into());
                }
                Ok(sample)
            }
            Err(error) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                Err(error)
            }
        }
    }

    async fn sample_in(
        conn: &mut sqlx::SqliteConnection,
        candidate: &Candidate,
        now: i64,
    ) -> anyhow::Result<(i64, i64)> {
        // 第一次看到这个入口成员：只对齐基线，不补记。
        //
        // * 服务器在线：基线 = 当前累计计数，窗口从本轮开始；
        // * 服务器离线：旧心跳不可信，写「待对齐」哨兵，等重连后的第一轮
        //   再对齐——与普通转发开启计费时的离线规则一致。
        if !candidate.baseline_present {
            let (last_in, last_out) = if candidate.server_online {
                (
                    candidate.current_in.unwrap_or(0).max(0),
                    candidate.current_out.unwrap_or(0).max(0),
                )
            } else {
                (PENDING_TRAFFIC_BASELINE, PENDING_TRAFFIC_BASELINE)
            };
            // `INSERT OR IGNORE` 同时兜住并发：另一轮已经建好基线时，
            // 这一轮不认领增量，避免同一段流量被两轮各自从 0 开始算。
            let inserted = sqlx::query(
                "INSERT OR IGNORE INTO chain_traffic_baseline
                    (chain_id, server_id, last_traffic_in, last_traffic_out, last_sampled_at)
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(&candidate.chain_id)
            .bind(&candidate.server_id)
            .bind(last_in)
            .bind(last_out)
            .bind(now)
            .execute(&mut *conn)
            .await?;
            if inserted.rows_affected() > 0 {
                tracing::debug!(
                    chain_id = %candidate.chain_id,
                    server_id = %candidate.server_id,
                    online = candidate.server_online,
                    "链入口首次采样：只对齐基线，不补记历史流量"
                );
            }
            return Ok((0, 0));
        }

        let pending_in = candidate.last_in == PENDING_TRAFFIC_BASELINE;
        let pending_out = candidate.last_out == PENDING_TRAFFIC_BASELINE;
        if (pending_in || pending_out) && !candidate.server_online {
            return Ok((0, 0));
        }

        let current_in = candidate.current_in.map(|value| value.max(0));
        let current_out = candidate.current_out.map(|value| value.max(0));
        let last_in = current_in.unwrap_or(candidate.last_in);
        let last_out = current_out.unwrap_or(candidate.last_out);
        if last_in == candidate.last_in && last_out == candidate.last_out {
            // 计数器没动：不推进窗口起点，离线/空闲期间窗口保持打开。
            return Ok((0, 0));
        }

        // 条件更新（CAS）：旧基线必须还是我们读到的值，否则另一轮已经认领。
        let updated = sqlx::query(
            "UPDATE chain_traffic_baseline
                SET last_traffic_in = ?, last_traffic_out = ?, last_sampled_at = ?
              WHERE chain_id = ? AND server_id = ?
                AND last_traffic_in = ? AND last_traffic_out = ? AND last_sampled_at = ?",
        )
        .bind(last_in)
        .bind(last_out)
        .bind(now)
        .bind(&candidate.chain_id)
        .bind(&candidate.server_id)
        .bind(candidate.last_in)
        .bind(candidate.last_out)
        .bind(candidate.last_sampled_at)
        .execute(&mut *conn)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok((0, 0));
        }

        let delta_in = if pending_in {
            0
        } else {
            current_in
                .map(|current| crate::forwards::traffic_delta(candidate.last_in, current))
                .unwrap_or(0)
        };
        let delta_out = if pending_out {
            0
        } else {
            current_out
                .map(|current| crate::forwards::traffic_delta(candidate.last_out, current))
                .unwrap_or(0)
        };
        let delta = delta_in.saturating_add(delta_out);
        if delta <= 0 {
            return Ok((0, 0));
        }

        // 套餐实例与普通转发共用同一份查询；口径完全一致。
        let instances = billable_instances(&mut *conn, &candidate.user_id, now).await?;
        let (direction, node_ratio) = metering::billing_terms(&instances);
        let weighted = metering::weighted_bytes(
            u64::try_from(delta_in).unwrap_or(0),
            u64::try_from(delta_out).unwrap_or(0),
            direction,
            node_ratio,
        );
        let weighted = i64::try_from(weighted).unwrap_or(i64::MAX);

        // 采样窗口与跨天分摊复用普通转发的实现，保证两条线同口径。
        let (window_start, window_end, first_sample, clamped) =
            sampling_window(candidate.last_sampled_at, now);
        let window_secs = window_end - window_start;
        if first_sample {
            tracing::debug!(
                chain_id = %candidate.chain_id,
                server_id = %candidate.server_id,
                window_secs = window_secs,
                "转发链入口首次采样：窗口按一个采样周期估算"
            );
        }
        if clamped {
            tracing::warn!(
                chain_id = %candidate.chain_id,
                server_id = %candidate.server_id,
                window_start = window_start,
                window_days = MAX_WINDOW_DAYS,
                "转发链入口采样窗口超过兜底上限，已裁剪到最近 {} 天（总量不变）",
                MAX_WINDOW_DAYS
            );
        }
        if window_secs > LONG_WINDOW_SECS {
            tracing::warn!(
                chain_id = %candidate.chain_id,
                user_id = %candidate.user_id,
                window_start = window_start,
                window_end = window_end,
                window_days = window_secs / crate::time::SECONDS_PER_DAY,
                "转发链入口采样窗口超过 7 天：按均匀速率估算分摊到每天，不是真实时间归因"
            );
        }

        let shares = split_across_days(window_start, window_end, delta, weighted);
        if shares.len() > 1 {
            tracing::debug!(
                chain_id = %candidate.chain_id,
                server_id = %candidate.server_id,
                days = shares.len(),
                "转发链入口增量跨天，已按秒数比例分摊"
            );
        }

        for share in &shares {
            upsert_daily(
                conn,
                &share.day,
                &candidate.chain_id,
                &candidate.user_id,
                share.bytes,
                share.weighted,
            )
            .await?;
        }

        if instances.is_empty() {
            tracing::debug!(
                user_id = %candidate.user_id,
                chain_id = %candidate.chain_id,
                "用户没有生效套餐，链入口流量只记日表"
            );
            return Ok((delta, weighted));
        }

        credit_weighted_usage(&mut *conn, &candidate.user_id, weighted, &instances, now).await?;
        Ok((delta, weighted))
    }

    /// 某天某条链累计的**原始**入口字节（上下行之和，未加权）；对账用。
    pub async fn daily_bytes(pool: &SqlitePool, day: &str, chain_id: &str) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT bytes FROM chain_traffic_daily WHERE day = ? AND chain_id = ?",
        )
        .bind(day)
        .bind(chain_id)
        .fetch_optional(pool)
        .await?
        .unwrap_or(0))
    }

    /// 某天某条链累计的**加权**入口字节；配额口径。
    pub async fn daily_weighted(
        pool: &SqlitePool,
        day: &str,
        chain_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT weighted FROM chain_traffic_daily WHERE day = ? AND chain_id = ?",
        )
        .bind(day)
        .bind(chain_id)
        .fetch_optional(pool)
        .await?
        .unwrap_or(0))
    }

    /// 某用户某天的**原始**链入口字节合计；用户侧对账用。
    pub async fn daily_bytes_for_user(
        pool: &SqlitePool,
        day: &str,
        user_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(SUM(bytes), 0) FROM chain_traffic_daily
             WHERE day = ? AND user_id = ?",
        )
        .bind(day)
        .bind(user_id)
        .fetch_one(pool)
        .await?)
    }

    /// 某用户某天的**加权**链入口字节合计；与配额累加口径一致。
    pub async fn daily_weighted_for_user(
        pool: &SqlitePool,
        day: &str,
        user_id: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM chain_traffic_daily
             WHERE day = ? AND user_id = ?",
        )
        .bind(day)
        .bind(user_id)
        .fetch_one(pool)
        .await?)
    }

    /// 直接 upsert 一天的一行（测试 / 运维脚本用；采样路径复用同一段 SQL）。
    pub async fn accumulate_daily(
        pool: &SqlitePool,
        day: &str,
        chain_id: &str,
        user_id: &str,
        bytes: i64,
        weighted: i64,
    ) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        upsert_daily(&mut conn, day, chain_id, user_id, bytes, weighted).await
    }

    async fn upsert_daily(
        conn: &mut sqlx::SqliteConnection,
        day: &str,
        chain_id: &str,
        user_id: &str,
        bytes: i64,
        weighted: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO chain_traffic_daily (day, chain_id, user_id, bytes, weighted)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(day, chain_id) DO UPDATE SET
                bytes = chain_traffic_daily.bytes + excluded.bytes,
                weighted = chain_traffic_daily.weighted + excluded.weighted",
        )
        .bind(day)
        .bind(chain_id)
        .bind(user_id)
        .bind(bytes)
        .bind(weighted)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// 链入口对账视图：窗口合计 + 每日明细。
    ///
    /// * 窗口是 UTC+8 自然日的闭区间 `[today-(days-1), today]`，`days` 夹到 1..=90；
    /// * `days` 缺失的日期补 0（升序），前端可以直接画两条线；
    /// * `user_id` 为空 / `None` 表示不限制（管理员视角预留）；用户端永远传会话用户。
    pub async fn summary(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        user_id: Option<&str>,
    ) -> anyhow::Result<ChainTrafficSummary> {
        let days = days.clamp(1, 90);
        let (start, end) = super::stats::day_window(now, days);
        let user_id = user_id.filter(|value| !value.is_empty());

        let mut total_sql = String::from(
            "SELECT COALESCE(SUM(bytes), 0), COALESCE(SUM(weighted), 0)
             FROM chain_traffic_daily
             WHERE day >= ? AND day <= ?",
        );
        if user_id.is_some() {
            total_sql.push_str(" AND user_id = ?");
        }
        let mut total_query = sqlx::query_as::<_, (i64, i64)>(&total_sql)
            .bind(&start)
            .bind(&end);
        if let Some(value) = user_id {
            total_query = total_query.bind(value);
        }
        let (total_bytes, total_weighted) = total_query.fetch_one(pool).await?;

        #[derive(sqlx::FromRow)]
        struct DayRow {
            day: String,
            bytes: i64,
            weighted: i64,
        }

        let mut day_sql = String::from(
            "SELECT day, COALESCE(SUM(bytes), 0) AS bytes,
                    COALESCE(SUM(weighted), 0) AS weighted
             FROM chain_traffic_daily
             WHERE day >= ? AND day <= ?",
        );
        if user_id.is_some() {
            day_sql.push_str(" AND user_id = ?");
        }
        day_sql.push_str(" GROUP BY day ORDER BY day ASC");
        let mut day_query = sqlx::query_as::<_, DayRow>(&day_sql)
            .bind(&start)
            .bind(&end);
        if let Some(value) = user_id {
            day_query = day_query.bind(value);
        }
        let day_rows = day_query.fetch_all(pool).await?;
        let by_day: HashMap<String, (i64, i64)> = day_rows
            .into_iter()
            .map(|row| (row.day, (row.bytes, row.weighted)))
            .collect();

        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        let mut filled = Vec::with_capacity(days as usize);
        for offset in 0..days {
            let date = crate::time::business_date(crate::time::business_day_start(first + offset));
            let (bytes, weighted) = by_day.get(&date).copied().unwrap_or((0, 0));
            filled.push(ChainTrafficDay {
                day: date,
                bytes,
                weighted,
            });
        }

        Ok(ChainTrafficSummary {
            totals: ChainTrafficTotals {
                bytes: total_bytes,
                weighted: total_weighted,
            },
            days: filled,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        /// 生产调度器入口：同一轮同时采样普通转发与链入口，返回合并报告。
        async fn round(pool: &SqlitePool, now: i64) -> super::super::forward_traffic::SampleReport {
            super::super::forward_traffic::run_round(pool, now)
                .await
                .unwrap()
        }

        async fn create_server(pool: &SqlitePool, name: &str) -> String {
            super::super::servers::create(pool, name, "1.2.3.4", "external")
                .await
                .unwrap()
                .0
                .id
        }

        async fn create_user(pool: &SqlitePool, username: &str) -> String {
            super::super::users::create(
                pool,
                super::super::users::NewUser {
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

        async fn bind_package(
            pool: &SqlitePool,
            user_id: &str,
            direction: &str,
            node_ratio: f64,
        ) -> String {
            let package = super::super::packages::create(
                pool,
                super::super::packages::NewPackage {
                    name: "链计费卡".into(),
                    quota_bytes: Some(10_000),
                    period_days: None,
                    direction: direction.into(),
                    node_ratio,
                    rule_template_id: None,
                    subscription_template_id: None,
                    speed_limit_kbps: None,
                    node_ids: None,
                },
            )
            .await
            .unwrap();
            super::super::user_packages::create(
                pool,
                user_id,
                super::super::user_packages::NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at: None,
                    reset_day: None,
                },
                &package,
            )
            .await
            .unwrap()
            .id
        }

        /// 建一条链；`groups[seq]` 是该跳的成员服务器 id。
        async fn create_chain(
            pool: &SqlitePool,
            name: &str,
            owner: Option<&str>,
            groups: &[&[&str]],
            port_base: i64,
        ) -> String {
            let input = super::super::chains::NewChain {
                name: name.into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: groups
                    .iter()
                    .enumerate()
                    .map(|(seq, members)| super::super::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: members
                            .iter()
                            .enumerate()
                            .map(|(priority, server_id)| {
                                super::super::chains::NewChainGroupMember {
                                    server_id: (*server_id).into(),
                                    listen_port: port_base + seq as i64 * 10 + priority as i64,
                                    priority: priority as i64,
                                    weight: 1,
                                }
                            })
                            .collect(),
                    })
                    .collect(),
            };
            match owner {
                Some(owner) => {
                    super::super::chains::create_owned(pool, input, "tpl-test", owner, 100)
                        .await
                        .unwrap()
                }
                None => super::super::chains::create(pool, input).await.unwrap(),
            }
            .chain
            .id
        }

        async fn create_owned_forward(
            pool: &SqlitePool,
            server_id: &str,
            owner: &str,
            listen_port: i64,
        ) -> String {
            super::super::forwards::create_owned(
                pool,
                server_id,
                super::super::forwards::NewForward {
                    name: format!("fwd-{listen_port}"),
                    listen_port,
                    target_host: "10.0.0.8".into(),
                    target_port: 443,
                    enabled: true,
                    count_traffic: true,
                    engine: "native".into(),
                    protocol: "tcp".into(),
                    proxy_protocol: false,
                },
                owner,
                10,
            )
            .await
            .unwrap()
            .id
        }

        fn entry_forward_id(chain_id: &str, seq: i64, server_id: &str, members: usize) -> String {
            crate::chains::forward_id(chain_id, seq, server_id, members)
        }

        async fn save_counters(
            pool: &SqlitePool,
            server_id: &str,
            forward_id: &str,
            traffic_in: u64,
            traffic_out: u64,
        ) {
            super::super::forwards::save_status(
                pool,
                server_id,
                &[super::super::forwards::NewForwardStatus {
                    forward_id: forward_id.into(),
                    listening: true,
                    error: String::new(),
                    target_ok: Some(true),
                    target_error: None,
                    targets: Vec::new(),
                    traffic_in: Some(traffic_in),
                    traffic_out: Some(traffic_out),
                    probe_attempts: None,
                    probe_failures: None,
                }],
            )
            .await
            .unwrap();
        }

        async fn baseline(
            pool: &SqlitePool,
            chain_id: &str,
            server_id: &str,
        ) -> Option<(i64, i64, i64)> {
            sqlx::query_as(
                "SELECT last_traffic_in, last_traffic_out, last_sampled_at
                   FROM chain_traffic_baseline
                  WHERE chain_id = ? AND server_id = ?",
            )
            .bind(chain_id)
            .bind(server_id)
            .fetch_optional(pool)
            .await
            .unwrap()
        }

        async fn set_baseline(
            pool: &SqlitePool,
            chain_id: &str,
            server_id: &str,
            last_in: i64,
            last_out: i64,
            last_sampled_at: i64,
        ) {
            let res = sqlx::query(
                "UPDATE chain_traffic_baseline
                    SET last_traffic_in = ?, last_traffic_out = ?, last_sampled_at = ?
                  WHERE chain_id = ? AND server_id = ?",
            )
            .bind(last_in)
            .bind(last_out)
            .bind(last_sampled_at)
            .bind(chain_id)
            .bind(server_id)
            .execute(pool)
            .await
            .unwrap();
            assert_eq!(res.rows_affected(), 1, "基线行必须已由首轮采样创建");
        }

        async fn package_used(pool: &SqlitePool, instance_id: &str) -> i64 {
            super::super::user_packages::find_view_by_id(pool, instance_id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes
        }

        async fn user_used(pool: &SqlitePool, user_id: &str) -> i64 {
            super::super::users::find_by_id(pool, user_id)
                .await
                .unwrap()
                .used_bytes
        }

        fn at(rfc3339: &str) -> i64 {
            chrono::DateTime::parse_from_rfc3339(rfc3339)
                .unwrap()
                .timestamp()
        }

        /// 入口 0 → 基线对齐 → 增量落链日表；中转跳的计数器一个字节都不算。
        #[tokio::test]
        async fn entry_traffic_is_sampled_and_hops_are_not_double_counted() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            let hop = create_server(&pool, "hop").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            super::super::servers::mark_online(&pool, &hop)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 2.0).await;
            let chain = create_chain(
                &pool,
                "two-hop",
                Some(&user),
                &[&[entry.as_str()], &[hop.as_str()]],
                21_000,
            )
            .await;

            let entry_id = entry_forward_id(&chain, 0, &entry, 1);
            let hop_id = entry_forward_id(&chain, 1, &hop, 1);
            // 入口已经是 5000：旧的（升级前 / 首轮之前的）累计值不能被补记。
            save_counters(&pool, &entry, &entry_id, 5_000, 0).await;
            // 中转跳的累计值很大，但它不是入口，绝不能被计入。
            save_counters(&pool, &hop, &hop_id, 999_999, 999_999).await;

            let now = at("2026-11-15T09:00:00+08:00");
            let first = round(&pool, now).await;
            assert_eq!(first.chain_entries, 1, "只有入口成员进候选");
            assert_eq!(first.chain_bytes, 0, "首轮只对齐，不补记");
            assert_eq!(
                baseline(&pool, &chain, &entry).await,
                Some((5_000, 0, now)),
                "首次采样把基线对齐到当前计数"
            );

            save_counters(&pool, &entry, &entry_id, 6_000, 400).await;
            let report = round(&pool, now + 60).await;
            assert_eq!(report.bytes, 0, "普通转发线不能被链流量污染");
            assert_eq!(report.chain_entries, 1);
            assert_eq!(report.chain_bytes, 1_400, "只算入口增量 1000 + 400");
            assert_eq!(report.chain_weighted, 2_800, "1400 × 2.0");

            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_400);
            assert_eq!(daily_weighted(&pool, &day, &chain).await.unwrap(), 2_800);
            assert_eq!(
                daily_bytes_for_user(&pool, &day, &user).await.unwrap(),
                1_400
            );
            assert_eq!(
                daily_weighted_for_user(&pool, &day, &user).await.unwrap(),
                2_800
            );
            assert_eq!(package_used(&pool, &package).await, 2_800);
            assert_eq!(user_used(&pool, &user).await, 2_800);

            // 再跑一轮：没有新流量，日表与套餐都不再增长。
            let idle = round(&pool, now + 120).await;
            assert_eq!(idle.chain_bytes, 0);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_400);
            assert_eq!(package_used(&pool, &package).await, 2_800);
        }

        /// 同一用户的普通转发与链入口在一轮里各记各的，合计正好是两者之和。
        #[tokio::test]
        async fn forwards_and_chain_entries_stay_separate_but_add_up_for_the_same_user() {
            let pool = setup().await;
            let server = create_server(&pool, "shared").await;
            super::super::servers::mark_online(&pool, &server)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let forward = create_owned_forward(&pool, &server, &user, 29_000).await;
            let chain = create_chain(
                &pool,
                "same-user",
                Some(&user),
                &[&[server.as_str()]],
                29_100,
            )
            .await;
            let chain_id = entry_forward_id(&chain, 0, &server, 1);

            // 同一台服务器的一次心跳会同时上报普通转发与链入口；`save_status`
            // 整体覆盖该服务器的状态，因此必须放在同一次调用里。
            let status =
                |forward_id: String, traffic_in: u64| super::super::forwards::NewForwardStatus {
                    forward_id,
                    listening: true,
                    error: String::new(),
                    target_ok: Some(true),
                    target_error: None,
                    targets: Vec::new(),
                    traffic_in: Some(traffic_in),
                    traffic_out: Some(0),
                    probe_attempts: None,
                    probe_failures: None,
                };
            super::super::forwards::save_status(
                &pool,
                &server,
                &[
                    status(crate::forwards::desired_id(&forward), 0),
                    status(chain_id.clone(), 0),
                ],
            )
            .await
            .unwrap();

            let now = at("2026-11-15T15:00:00+08:00");
            let first = round(&pool, now).await;
            assert_eq!((first.rules, first.chain_entries), (1, 1));
            assert_eq!((first.bytes, first.chain_bytes), (0, 0));

            super::super::forwards::save_status(
                &pool,
                &server,
                &[
                    status(crate::forwards::desired_id(&forward), 300),
                    status(chain_id.clone(), 100),
                ],
            )
            .await
            .unwrap();
            let report = round(&pool, now + 60).await;
            assert_eq!(report.bytes, 300, "普通转发只算 forward 的增量");
            assert_eq!(report.chain_bytes, 100, "链入口只算链的增量");
            assert_eq!(report.weighted, 300);
            assert_eq!(report.chain_weighted, 100);

            let day = crate::time::business_date(now + 60);
            assert_eq!(
                super::super::forward_traffic::daily_bytes(&pool, &day, &forward)
                    .await
                    .unwrap(),
                300
            );
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 100);
            // 两类流量最终都汇总到同一用户/套餐：300 + 100 = 400。
            assert_eq!(package_used(&pool, &package).await, 400);
            assert_eq!(user_used(&pool, &user).await, 400);
        }

        /// 多入口成员：每台各自计数，逐台认领后按链聚合；同一天只有一行。
        #[tokio::test]
        async fn multiple_entry_members_are_summed_into_one_chain_row() {
            let pool = setup().await;
            let a = create_server(&pool, "entry-a").await;
            let b = create_server(&pool, "entry-b").await;
            let exit = create_server(&pool, "exit").await;
            for server in [&a, &b, &exit] {
                super::super::servers::mark_online(&pool, server)
                    .await
                    .unwrap();
            }
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let chain = create_chain(
                &pool,
                "multi-entry",
                Some(&user),
                &[&[a.as_str(), b.as_str()], &[exit.as_str()]],
                22_000,
            )
            .await;

            // 入口组两家成员，合成 id 必须带 server 后缀。
            let a_id = entry_forward_id(&chain, 0, &a, 2);
            let b_id = entry_forward_id(&chain, 0, &b, 2);
            assert_ne!(a_id, b_id, "多入口成员不能共用一个 forward id");
            save_counters(&pool, &a, &a_id, 0, 0).await;
            save_counters(&pool, &b, &b_id, 0, 0).await;

            let now = at("2026-11-15T10:00:00+08:00");
            assert_eq!(round(&pool, now).await.chain_entries, 2);

            save_counters(&pool, &a, &a_id, 1_000, 0).await;
            save_counters(&pool, &b, &b_id, 500, 0).await;
            let report = round(&pool, now + 60).await;
            assert_eq!(report.chain_entries, 2);
            assert_eq!(report.chain_bytes, 1_500, "两台入口增量相加，不重复");

            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_500);
            let rows: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM chain_traffic_daily WHERE day = ? AND chain_id = ?",
            )
            .bind(&day)
            .bind(&chain)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(rows, 1, "一条链同一天只能有一行");
            assert_eq!(package_used(&pool, &package).await, 1_500);
        }

        /// 跨 UTC+8 零点/离线多天：复用转发的秒数分摊，余数补最后一天。
        #[tokio::test]
        async fn entry_increment_splits_across_business_days() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 2.0).await;
            let chain = create_chain(
                &pool,
                "multi-day",
                Some(&user),
                &[&[entry.as_str()]],
                23_000,
            )
            .await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            let align = at("2026-11-14T12:00:00+08:00");
            assert_eq!(round(&pool, align).await.chain_entries, 1);

            set_baseline(&pool, &chain, &entry, 0, 0, align).await;
            save_counters(&pool, &entry, &entry_id, 1_003, 0).await;
            let now = at("2026-11-17T12:00:00+08:00");
            let report = round(&pool, now).await;
            assert_eq!(report.chain_bytes, 1_003);
            assert_eq!(report.chain_weighted, 2_006);

            let expected = [
                ("2026-11-14", 167_i64, 334_i64),
                ("2026-11-15", 334, 669),
                ("2026-11-16", 334, 669),
                ("2026-11-17", 168, 334),
            ];
            let mut bytes_sum = 0;
            let mut weighted_sum = 0;
            for (day, bytes, weighted) in expected {
                assert_eq!(daily_bytes(&pool, day, &chain).await.unwrap(), bytes);
                assert_eq!(daily_weighted(&pool, day, &chain).await.unwrap(), weighted);
                bytes_sum += bytes;
                weighted_sum += weighted;
            }
            assert_eq!(bytes_sum, 1_003, "四天之和必须等于原增量");
            assert_eq!(weighted_sum, 2_006);
            assert_eq!(package_used(&pool, &package).await, 2_006);
            assert_eq!(
                baseline(&pool, &chain, &entry).await.map(|row| row.2),
                Some(now)
            );
        }

        /// 停用 / 删除 / 管理员链都不产生新流量；删除时基线随外键清理。
        #[tokio::test]
        async fn disabled_deleted_and_admin_chains_are_not_counted() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let _package = bind_package(&pool, &user, "both", 1.0).await;
            let chain =
                create_chain(&pool, "toggle", Some(&user), &[&[entry.as_str()]], 24_000).await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            let now = at("2026-11-15T11:00:00+08:00");
            assert_eq!(round(&pool, now).await.chain_entries, 1);
            save_counters(&pool, &entry, &entry_id, 100, 0).await;
            assert_eq!(round(&pool, now + 60).await.chain_bytes, 100);

            // 停用：整条链退出候选，计数器再怎么涨都不记。
            super::super::chains::update(
                &pool,
                &chain,
                super::super::chains::UpdateChain {
                    enabled: Some(false),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            save_counters(&pool, &entry, &entry_id, 9_000, 0).await;
            assert_eq!(round(&pool, now + 120).await.chain_entries, 0);
            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 100);
            assert_eq!(
                baseline(&pool, &chain, &entry).await,
                None,
                "停用后基线必须清掉，重启用才能重新对齐"
            );

            // 重新启用：计数器从 0 重来；首轮只对齐，不能把停用期间的 9000 补记。
            super::super::chains::update(
                &pool,
                &chain,
                super::super::chains::UpdateChain {
                    enabled: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            let resumed = round(&pool, now + 180).await;
            assert_eq!(resumed.chain_entries, 1);
            assert_eq!(resumed.chain_bytes, 0, "重启用首轮只对齐");
            save_counters(&pool, &entry, &entry_id, 200, 0).await;
            assert_eq!(round(&pool, now + 240).await.chain_bytes, 200);
            let resumed_day = crate::time::business_date(now + 240);
            assert_eq!(
                daily_bytes(&pool, &resumed_day, &chain).await.unwrap(),
                300,
                "停用期间不记，重启用后只记新增"
            );

            // 删除：历史日表保留，基线随 chains 外键级联清掉。
            assert!(super::super::chains::delete(&pool, &chain).await.unwrap());
            assert_eq!(
                baseline(&pool, &chain, &entry).await,
                None,
                "链删除后基线不能残留"
            );
            assert_eq!(round(&pool, now + 300).await.chain_entries, 0);
            assert_eq!(daily_bytes(&pool, &resumed_day, &chain).await.unwrap(), 300);

            // 管理员链（owner = NULL）没有可归属用户，不采样。
            let admin_chain =
                create_chain(&pool, "admin", None, &[&[entry.as_str()]], 25_000).await;
            let admin_id = entry_forward_id(&admin_chain, 0, &entry, 1);
            save_counters(&pool, &entry, &admin_id, 5_000, 5_000).await;
            let report = round(&pool, now + 360).await;
            assert_eq!(report.chain_entries, 0);
            assert_eq!(
                daily_bytes(&pool, &crate::time::business_date(now + 360), &admin_chain)
                    .await
                    .unwrap(),
                0
            );
        }

        /// 离线：首轮写「待对齐」，重连后第一轮只对齐，不补记离线期间的增量。
        #[tokio::test]
        async fn offline_entry_waits_for_fresh_counters() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let chain =
                create_chain(&pool, "offline", Some(&user), &[&[entry.as_str()]], 26_000).await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            // 离线前最后一次心跳是 1000。
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            save_counters(&pool, &entry, &entry_id, 1_000, 0).await;
            super::super::servers::mark_offline(&pool, &entry)
                .await
                .unwrap();

            let now = at("2026-11-15T12:00:00+08:00");
            let report = round(&pool, now).await;
            assert_eq!(report.chain_entries, 1, "有计数器就进候选，但要等对齐");
            assert_eq!(report.chain_bytes, 0);
            assert_eq!(
                baseline(&pool, &chain, &entry).await,
                Some((PENDING_TRAFFIC_BASELINE, PENDING_TRAFFIC_BASELINE, now)),
                "离线首轮必须写待对齐哨兵"
            );
            assert_eq!(round(&pool, now + 60).await.chain_bytes, 0);

            // 重连：累计已经到 9000。第一轮只对齐。
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            save_counters(&pool, &entry, &entry_id, 9_000, 0).await;
            assert_eq!(round(&pool, now + 120).await.chain_bytes, 0);
            assert_eq!(
                baseline(&pool, &chain, &entry).await,
                Some((9_000, 0, now + 120))
            );
            assert_eq!(package_used(&pool, &package).await, 0);

            // 之后的新增量照常计费。
            save_counters(&pool, &entry, &entry_id, 13_000, 0).await;
            assert_eq!(round(&pool, now + 180).await.chain_bytes, 4_000);
            assert_eq!(package_used(&pool, &package).await, 4_000);
        }

        /// 并发两轮只能认领同一份入口增量一次。
        #[tokio::test]
        async fn concurrent_rounds_claim_each_entry_increment_once() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let chain =
                create_chain(&pool, "race", Some(&user), &[&[entry.as_str()]], 27_000).await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            let now = at("2026-11-15T13:00:00+08:00");
            round(&pool, now).await;
            save_counters(&pool, &entry, &entry_id, 1_000, 0).await;

            let (first, second) = tokio::join!(round(&pool, now + 60), round(&pool, now + 60));
            assert_eq!(
                first.chain_bytes + second.chain_bytes,
                1_000,
                "同一份增量只能被一个事务认领：{first:?} / {second:?}"
            );
            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_000);
            assert_eq!(package_used(&pool, &package).await, 1_000);
        }

        /// 计数器归零：delta = current，不是负数。
        #[tokio::test]
        async fn counter_reset_counts_current_instead_of_a_negative_delta() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let _package = bind_package(&pool, &user, "both", 1.0).await;
            let chain =
                create_chain(&pool, "reset", Some(&user), &[&[entry.as_str()]], 28_000).await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            let now = at("2026-11-15T14:00:00+08:00");
            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            round(&pool, now).await;
            save_counters(&pool, &entry, &entry_id, 250, 0).await;
            assert_eq!(round(&pool, now + 60).await.chain_bytes, 250);
            // Agent 重启：累计从 0 开始，此刻读到 30。
            save_counters(&pool, &entry, &entry_id, 30, 0).await;
            assert_eq!(round(&pool, now + 120).await.chain_bytes, 30);
            let day = crate::time::business_date(now + 120);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 280);
            assert_eq!(
                baseline(&pool, &chain, &entry).await.map(|row| row.0),
                Some(30)
            );
        }

        /// 汇总按用户隔离、按天补零、窗口外不计。
        #[tokio::test]
        async fn summary_filters_window_and_user_with_zero_fill() {
            let pool = setup().await;
            let alice = create_user(&pool, "alice").await;
            let bob = create_user(&pool, "bob").await;
            accumulate_daily(&pool, "2026-11-15", "chain-a", &alice, 100, 120)
                .await
                .unwrap();
            accumulate_daily(&pool, "2026-11-14", "chain-a", &alice, 50, 60)
                .await
                .unwrap();
            accumulate_daily(&pool, "2026-11-15", "chain-b", &bob, 7, 8)
                .await
                .unwrap();
            accumulate_daily(&pool, "2026-11-10", "chain-a", &alice, 999, 999)
                .await
                .unwrap();

            let now = at("2026-11-15T12:00:00+08:00");
            let scoped = summary(&pool, now, 3, Some(&alice)).await.unwrap();
            assert_eq!(scoped.totals.bytes, 150);
            assert_eq!(scoped.totals.weighted, 180);
            assert_eq!(
                scoped
                    .days
                    .iter()
                    .map(|row| row.day.as_str())
                    .collect::<Vec<_>>(),
                ["2026-11-13", "2026-11-14", "2026-11-15"]
            );
            assert_eq!((scoped.days[0].bytes, scoped.days[0].weighted), (0, 0));
            assert_eq!((scoped.days[1].bytes, scoped.days[1].weighted), (50, 60));
            assert_eq!((scoped.days[2].bytes, scoped.days[2].weighted), (100, 120));

            let all = summary(&pool, now, 3, None).await.unwrap();
            assert_eq!(all.totals.bytes, 157, "不传用户 = 管理员视角");
            assert_eq!(all.totals.weighted, 188);
            let empty = summary(&pool, now, 3, Some("")).await.unwrap();
            assert_eq!(empty.totals.bytes, 157, "空串等同不限制");

            let bob_only = summary(&pool, now, 3, Some(&bob)).await.unwrap();
            assert_eq!(bob_only.totals.bytes, 7);
        }

        /// 多成员入口 + 旧格式合成 id：候选查询必须先认新 id，再退回
        /// `chain-<id>-<seq>`，否则升级窗口内整条链的入口流量都会漏采。
        #[tokio::test]
        async fn legacy_forward_id_for_multi_member_entries_is_matched() {
            let pool = setup().await;
            let a = create_server(&pool, "entry-a").await;
            let b = create_server(&pool, "entry-b").await;
            let exit = create_server(&pool, "exit").await;
            for server in [&a, &b, &exit] {
                super::super::servers::mark_online(&pool, server)
                    .await
                    .unwrap();
            }
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let chain = create_chain(
                &pool,
                "legacy-entry",
                Some(&user),
                &[&[a.as_str(), b.as_str()], &[exit.as_str()]],
                31_000,
            )
            .await;

            // 旧主控/旧 Agent 的合成 id 只有 `chain-<id>-<seq>`，不带服务器后缀。
            let legacy = crate::chains::legacy_forward_id(&chain, 0);
            save_counters(&pool, &a, &legacy, 0, 0).await;
            save_counters(&pool, &b, &legacy, 0, 0).await;

            let now = at("2026-11-15T09:30:00+08:00");
            assert_eq!(round(&pool, now).await.chain_entries, 2);

            save_counters(&pool, &a, &legacy, 400, 0).await;
            save_counters(&pool, &b, &legacy, 600, 100).await;
            let report = round(&pool, now + 60).await;
            assert_eq!(report.chain_bytes, 1_100, "两个旧格式入口成员都要认");
            assert_eq!(report.chain_weighted, 1_100);
            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_100);
            assert_eq!(package_used(&pool, &package).await, 1_100);
        }

        /// 链入口与普通转发共用套餐口径：方向（只算上行）+ 倍率都生效。
        #[tokio::test]
        async fn chain_entry_uses_the_package_direction_and_ratio() {
            let pool = setup().await;
            let entry = create_server(&pool, "entry").await;
            super::super::servers::mark_online(&pool, &entry)
                .await
                .unwrap();
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "upload", 2.0).await;
            let chain = create_chain(
                &pool,
                "upload-only",
                Some(&user),
                &[&[entry.as_str()]],
                32_500,
            )
            .await;
            let entry_id = entry_forward_id(&chain, 0, &entry, 1);

            let now = at("2026-11-15T10:30:00+08:00");
            save_counters(&pool, &entry, &entry_id, 0, 0).await;
            round(&pool, now).await;
            save_counters(&pool, &entry, &entry_id, 1_000, 500).await;
            let report = round(&pool, now + 60).await;
            assert_eq!(report.chain_bytes, 1_500, "原始口径仍是上下行之和");
            assert_eq!(report.chain_weighted, 2_000, "只算上行 1000 × 2.0");
            let day = crate::time::business_date(now + 60);
            assert_eq!(daily_weighted(&pool, &day, &chain).await.unwrap(), 2_000);
            assert_eq!(package_used(&pool, &package).await, 2_000);
            assert_eq!(user_used(&pool, &user).await, 2_000);
        }

        /// 重建入口拓扑会清掉基线（计数器从 0 重来），首轮只对齐、不补记。
        #[tokio::test]
        async fn rebuilding_the_entry_group_resets_the_baseline_without_backfill() {
            let pool = setup().await;
            let old_entry = create_server(&pool, "old-entry").await;
            let new_entry = create_server(&pool, "new-entry").await;
            let exit = create_server(&pool, "exit").await;
            for server in [&old_entry, &new_entry, &exit] {
                super::super::servers::mark_online(&pool, server)
                    .await
                    .unwrap();
            }
            let user = create_user(&pool, "alice").await;
            let package = bind_package(&pool, &user, "both", 1.0).await;
            let chain = create_chain(
                &pool,
                "rebuild",
                Some(&user),
                &[&[old_entry.as_str()], &[exit.as_str()]],
                33_000,
            )
            .await;
            let old_id = entry_forward_id(&chain, 0, &old_entry, 1);

            let now = at("2026-11-15T11:30:00+08:00");
            save_counters(&pool, &old_entry, &old_id, 0, 0).await;
            round(&pool, now).await;
            save_counters(&pool, &old_entry, &old_id, 1_000, 0).await;
            assert_eq!(round(&pool, now + 60).await.chain_bytes, 1_000);

            // 把入口成员从 old-entry 换成 new-entry：Agent 会重建监听、计数器归零。
            let group = |server_id: &str, port: i64| super::super::chains::NewChainGroup {
                name: None,
                strategy: "round_robin".into(),
                cert_id: None,
                public_port: None,
                use_internal_address: false,
                members: vec![super::super::chains::NewChainGroupMember {
                    server_id: server_id.into(),
                    listen_port: port,
                    priority: 0,
                    weight: 1,
                }],
            };
            super::super::chains::update(
                &pool,
                &chain,
                super::super::chains::UpdateChain {
                    groups: Some(vec![group(&new_entry, 33_100), group(&exit, 33_110)]),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(
                baseline(&pool, &chain, &old_entry).await,
                None,
                "重建拓扑后旧基线必须清掉"
            );

            let new_id = entry_forward_id(&chain, 0, &new_entry, 1);
            save_counters(&pool, &new_entry, &new_id, 0, 0).await;
            let resumed = round(&pool, now + 120).await;
            assert_eq!(resumed.chain_entries, 1);
            assert_eq!(resumed.chain_bytes, 0, "新拓扑首轮只对齐，不补记");
            save_counters(&pool, &new_entry, &new_id, 500, 0).await;
            assert_eq!(round(&pool, now + 180).await.chain_bytes, 500);
            let day = crate::time::business_date(now + 180);
            assert_eq!(daily_bytes(&pool, &day, &chain).await.unwrap(), 1_500);
            assert_eq!(package_used(&pool, &package).await, 1_500);
        }
    }
}

/// 链路延迟历史样本（迁移 0036）。
///
/// 只存**成功**的探测（`ok = true` 且 `latency_ms` 非空）；失败/未探测不落
/// 样本，历史里因此不会出现「0ms」这种把不可达伪装成极快的脏点。
pub mod latency {
    use super::*;

    /// 保留 7 天。链视图按 `hours` 查询时最多也就回看 168 小时。
    pub const RETENTION_SECS: i64 = 7 * 24 * 60 * 60;

    /// 同一 `(forward_id, target_server_id)` 30 秒内只保留一行：
    /// 心跳默认 15 秒一次，不去重会写成两倍的行数。
    pub const DEDUP_SECS: i64 = 30;

    #[derive(Debug, Clone, sqlx::FromRow, serde::Serialize)]
    pub struct LatencySample {
        pub ts: i64,
        pub server_id: String,
        pub forward_id: String,
        pub target_server_id: String,
        pub latency_ms: i64,
    }

    /// 写一条样本；`ts` 由调用方传入（生产是当前时间，测试可造历史数据）。
    ///
    /// 去重口径：同 `(forward_id, target_server_id)` 已有一行落在
    /// `(ts - 30s, ts]` 内时，更新那一行的值（保留窗口起点的时间戳），
    /// 否则插入新行。这样「30 秒内重复」不会产生第二条，而超过 30 秒的
    /// 新样本仍然保留。
    pub async fn record_sample(
        pool: &SqlitePool,
        ts: i64,
        server_id: &str,
        forward_id: &str,
        target_server_id: &str,
        latency_ms: i64,
    ) -> anyhow::Result<()> {
        // 只更新值，**不动 ts**：ts 是这个 30 秒窗口的第一条样本时刻。
        // 如果连 ts 一起推到当前时间，15 秒一次的心跳会让同一行永远「在 30 秒内」，
        // 于是永远只更新这一行、再也不产生新样本。
        let updated = sqlx::query(
            "UPDATE forward_latency_samples
                SET server_id = ?, latency_ms = ?
              WHERE rowid = (
                    SELECT rowid FROM forward_latency_samples
                     WHERE forward_id = ? AND target_server_id = ?
                       AND ts <= ? AND ts > ?
                     ORDER BY ts DESC LIMIT 1
              )",
        )
        .bind(server_id)
        .bind(latency_ms)
        .bind(forward_id)
        .bind(target_server_id)
        .bind(ts)
        .bind(ts - DEDUP_SECS)
        .execute(pool)
        .await?;
        if updated.rows_affected() == 0 {
            sqlx::query(
                "INSERT INTO forward_latency_samples
                    (ts, server_id, forward_id, target_server_id, latency_ms)
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(ts)
            .bind(server_id)
            .bind(forward_id)
            .bind(target_server_id)
            .bind(latency_ms)
            .execute(pool)
            .await?;
        }
        Ok(())
    }

    /// 读取一批 forward 在 `since`（含）之后的样本，按时间升序。
    ///
    /// 链视图一次最多 6×8 条 forward，`IN (...)` 一次查完，不在循环里查库。
    pub async fn list_for_forwards(
        pool: &SqlitePool,
        forward_ids: &[String],
        since: i64,
    ) -> anyhow::Result<Vec<LatencySample>> {
        if forward_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT ts, server_id, forward_id, target_server_id, latency_ms
               FROM forward_latency_samples
              WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND forward_id IN (");
        let mut separated = builder.separated(", ");
        for id in forward_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        builder.push(" ORDER BY ts ASC, forward_id ASC, target_server_id ASC");
        Ok(builder
            .build_query_as::<LatencySample>()
            .fetch_all(pool)
            .await?)
    }

    /// 删除早于 `cutoff` 的样本，返回删除行数。
    ///
    /// 由 [`super::forwards::save_status`] 在写入样本后顺带调用；单独暴露
    /// 是为了测试和将来的维护工具。
    pub async fn purge_before(pool: &SqlitePool, cutoff: i64) -> anyhow::Result<u64> {
        let result = sqlx::query("DELETE FROM forward_latency_samples WHERE ts < ?")
            .bind(cutoff)
            .execute(pool)
            .await?;
        Ok(result.rows_affected())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        async fn setup() -> SqlitePool {
            let db = crate::Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        #[tokio::test]
        async fn samples_roundtrip_and_dedup_within_thirty_seconds() {
            let pool = setup().await;
            record_sample(&pool, 1_000, "hop-a", "fwd-1", "srv-b", 10)
                .await
                .unwrap();
            // 15 秒内的重复心跳：更新同一行，不再插入。
            record_sample(&pool, 1_015, "hop-a", "fwd-1", "srv-b", 20)
                .await
                .unwrap();
            let rows = list_for_forwards(&pool, &["fwd-1".to_string()], 0)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1, "30 秒内只能有一行");
            assert_eq!(
                rows[0].ts, 1_000,
                "ts 锚定窗口第一条样本，不能被后续心跳推走"
            );
            assert_eq!(rows[0].latency_ms, 20);

            // 超过 30 秒：新样本保留。
            record_sample(&pool, 1_050, "hop-a", "fwd-1", "srv-b", 30)
                .await
                .unwrap();
            let rows = list_for_forwards(&pool, &["fwd-1".to_string()], 0)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2);
            assert_eq!(
                rows.iter().map(|row| row.ts).collect::<Vec<_>>(),
                vec![1_000, 1_050],
                "读数按时间升序"
            );
        }

        #[tokio::test]
        async fn window_filter_and_purge_are_independent() {
            let pool = setup().await;
            record_sample(&pool, 1_000, "a", "fwd-1", "srv-b", 10)
                .await
                .unwrap();
            record_sample(&pool, 2_000, "a", "fwd-1", "srv-b", 20)
                .await
                .unwrap();
            record_sample(&pool, 2_000, "a", "fwd-2", "srv-c", 30)
                .await
                .unwrap();

            let rows = list_for_forwards(&pool, &["fwd-1".to_string(), "fwd-2".to_string()], 1_500)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2, "窗口外（1000）的样本必须被过滤");
            assert!(rows.iter().all(|row| row.ts >= 1_500));

            assert!(
                list_for_forwards(&pool, &[], 0).await.unwrap().is_empty(),
                "空 forward 列表直接返回空数组，不发 SQL"
            );

            assert_eq!(purge_before(&pool, 1_500).await.unwrap(), 1);
            assert_eq!(
                list_for_forwards(&pool, &["fwd-1".to_string()], 0)
                    .await
                    .unwrap()
                    .len(),
                1,
                "只删早于 cutoff 的行"
            );
        }

        #[tokio::test]
        async fn recording_an_older_sample_does_not_overwrite_a_newer_one() {
            let pool = setup().await;
            record_sample(&pool, 2_000, "a", "fwd-1", "srv-b", 20)
                .await
                .unwrap();
            // 回填历史不能被 30 秒去重逻辑当成「更新最新值」。
            record_sample(&pool, 1_000, "a", "fwd-1", "srv-b", 10)
                .await
                .unwrap();
            let rows = list_for_forwards(&pool, &["fwd-1".to_string()], 0)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].latency_ms, 10);
            assert_eq!(rows[1].latency_ms, 20);
        }
    }
}

/// 转发链可用率 / 丢包近似的观测存储。
///
/// 口径见 `crate::telemetry`：样本是 Agent 上报的**目标探测**次数与失败次数，
/// 5 分钟一个桶、只存增量。「丢包率」是探测失败率，不是业务报文丢包率。
///
/// 写入入口是 [`super::forwards::save_status`]（心跳路径），读接口被链列表 /
/// 链详情 / 告警共用。观测写入失败绝不能反过来把心跳判成失败。
pub mod chain_probe {
    use std::collections::HashMap;

    use super::*;

    /// 5 分钟桶的探测增量。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct ProbeBucketRow {
        pub forward_id: String,
        pub ts: i64,
        pub attempts: i64,
        pub failures: i64,
    }

    /// 记录一条 forward 在 5 分钟桶里的探测增量。
    ///
    /// 同一 `(ts, server_id, forward_id)` 的心跳增量累加（upsert），所以
    /// 每秒来一次心跳也不会丢数据。`ts` 由调用方传入（生产是当前时间）。
    pub async fn record_sample(
        pool: &SqlitePool,
        ts: i64,
        server_id: &str,
        forward_id: &str,
        attempts: i64,
        failures: i64,
    ) -> anyhow::Result<()> {
        if attempts <= 0 && failures <= 0 {
            return Ok(());
        }
        let bucket = ts - ts.rem_euclid(crate::telemetry::PROBE_BUCKET_SECS);
        sqlx::query(
            "INSERT INTO forward_probe_samples (ts, server_id, forward_id, attempts, failures)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(ts, server_id, forward_id) DO UPDATE SET
                attempts = forward_probe_samples.attempts + excluded.attempts,
                failures = forward_probe_samples.failures + excluded.failures",
        )
        .bind(bucket)
        .bind(server_id)
        .bind(forward_id)
        .bind(attempts.max(0))
        .bind(failures.max(0))
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 保存 Agent 上报的累计探测计数（下一轮差分用）。
    pub async fn save_counters(
        pool: &SqlitePool,
        server_id: &str,
        forward_id: &str,
        attempts: i64,
        failures: i64,
        at: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO forward_probe_counters
                (server_id, forward_id, attempts, failures, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(server_id, forward_id) DO UPDATE SET
                attempts = excluded.attempts,
                failures = excluded.failures,
                updated_at = excluded.updated_at",
        )
        .bind(server_id)
        .bind(forward_id)
        .bind(attempts.max(0))
        .bind(failures.max(0))
        .bind(at)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 一批 forward 在 `[since, until)` 内的探测总数，按 forward 聚合。
    ///
    /// 一次 `IN (...)` 查完；没有样本的 forward 不出现在结果里（读路径据此
    /// 输出 `None`，绝不补 0）。
    pub async fn totals_for_forwards(
        pool: &SqlitePool,
        forward_ids: &[String],
        since: i64,
        until: i64,
    ) -> anyhow::Result<HashMap<String, crate::telemetry::ProbeCounts>> {
        if forward_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT forward_id, SUM(attempts) AS attempts, SUM(failures) AS failures
               FROM forward_probe_samples
              WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts < ");
        builder.push_bind(until);
        builder.push(" AND forward_id IN (");
        let mut separated = builder.separated(", ");
        for id in forward_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        builder.push(" GROUP BY forward_id");
        let rows: Vec<(String, i64, i64)> = builder.build_query_as().fetch_all(pool).await?;
        Ok(rows
            .into_iter()
            .map(|(forward_id, attempts, failures)| {
                (
                    forward_id,
                    crate::telemetry::ProbeCounts { attempts, failures },
                )
            })
            .collect())
    }

    /// 一批 forward 在 `[since, until)` 内的 5 分钟桶。
    pub async fn buckets_for_forwards(
        pool: &SqlitePool,
        forward_ids: &[String],
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ProbeBucketRow>> {
        if forward_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT forward_id, ts, attempts, failures
               FROM forward_probe_samples
              WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts < ");
        builder.push_bind(until);
        builder.push(" AND forward_id IN (");
        let mut separated = builder.separated(", ");
        for id in forward_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        builder.push(" ORDER BY ts ASC, forward_id ASC");
        Ok(builder.build_query_as().fetch_all(pool).await?)
    }

    /// 删除早于 `cutoff` 的探测桶，返回删除行数。
    pub async fn purge_before(pool: &SqlitePool, cutoff: i64) -> anyhow::Result<u64> {
        let result = sqlx::query("DELETE FROM forward_probe_samples WHERE ts < ?")
            .bind(cutoff)
            .execute(pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// 读取一条链的降级状态机状态；从未观测过 = 默认状态。
    pub async fn degradation(
        pool: &SqlitePool,
        chain_id: &str,
    ) -> anyhow::Result<crate::telemetry::DegradationState> {
        let row: Option<(i64, i64)> = sqlx::query_as(
            "SELECT consecutive_below, alerted FROM chain_degradation WHERE chain_id = ?",
        )
        .bind(chain_id)
        .fetch_optional(pool)
        .await?;
        Ok(degradation_state(row))
    }

    /// 批量读多条链的降级状态机状态，返回 `chain_id -> state`。
    ///
    /// 心跳的可用率告警每轮只看这台服务器参与的链；逐链 [`degradation`] 会让
    /// 查询次数随链数增长。这里固定一条 `IN (...)`；没有记录的链不在 map 里，
    /// 调用方按 [`Default`] 补齐。空列表不查库。
    pub async fn degradations(
        pool: &SqlitePool,
        chain_ids: &[String],
    ) -> anyhow::Result<HashMap<String, crate::telemetry::DegradationState>> {
        if chain_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT chain_id, consecutive_below, alerted
               FROM chain_degradation
              WHERE chain_id IN (",
        );
        let mut separated = builder.separated(", ");
        for id in chain_ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let rows: Vec<(String, i64, i64)> = builder.build_query_as().fetch_all(pool).await?;
        Ok(rows
            .into_iter()
            .map(|(chain_id, consecutive_below, alerted)| {
                (
                    chain_id,
                    crate::telemetry::DegradationState {
                        consecutive_below,
                        alerted: alerted != 0,
                    },
                )
            })
            .collect())
    }

    fn degradation_state(row: Option<(i64, i64)>) -> crate::telemetry::DegradationState {
        row.map(
            |(consecutive_below, alerted)| crate::telemetry::DegradationState {
                consecutive_below,
                alerted: alerted != 0,
            },
        )
        .unwrap_or_default()
    }

    /// 写回降级状态机状态。
    pub async fn save_degradation(
        pool: &SqlitePool,
        chain_id: &str,
        state: crate::telemetry::DegradationState,
        at: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO chain_degradation (chain_id, consecutive_below, alerted, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(chain_id) DO UPDATE SET
                consecutive_below = excluded.consecutive_below,
                alerted = excluded.alerted,
                updated_at = excluded.updated_at",
        )
        .bind(chain_id)
        .bind(state.consecutive_below)
        .bind(i64::from(state.alerted))
        .bind(at)
        .execute(pool)
        .await?;
        Ok(())
    }
}

/// 线性多跳链：组的 CRUD + 端口冲突查询。
///
/// 链只是「组/成员的配置」；期望态由 master 用 groups + 服务器 address
/// 推导成每台服务器上的 `DesiredForward`，存储层不负责推导。
///
/// 读接口总是把成员按 `priority ASC, rowid ASC` 排好：priority 小的优先（主备），
/// 同优先级保持创建顺序（轮询）。推导层直接复用这个顺序，不再二次排序。
pub mod chains {
    use std::collections::{HashMap, HashSet};

    use super::*;

    pub struct NewChainGroupMember {
        pub server_id: String,
        pub listen_port: i64,
        pub priority: i64,
        pub weight: i64,
    }

    pub struct NewChainGroup {
        pub name: Option<String>,
        /// 规范化的 snake_case 策略串（`round_robin` 等）。
        pub strategy: String,
        /// 该组监听证书 id；入口组（seq = 0）必须为 `None`。
        pub cert_id: Option<String>,
        /// 入口组的公网展示端口；`None` = 与入口成员 `listen_port` 相同。
        pub public_port: Option<i64>,
        /// 该组是否用成员服务器的内网地址被上一跳寻址（每组一个开关）。
        pub use_internal_address: bool,
        pub members: Vec<NewChainGroupMember>,
    }

    pub struct NewChain {
        pub name: String,
        pub target_host: String,
        pub target_port: i64,
        pub enabled: bool,
        /// 已通过 `engine::normalize` 校验的引擎名（`native` / `realm` / `nftables`）。
        pub engine: String,
        /// 已通过 `protocol::normalize_chain` 校验的协议名（`tcp` / `udp` / `both`）。
        ///
        /// 旧的 `udp` 列由仓储按它同步写成镜像值，只用于兼容旧 API/旧 Agent。
        pub protocol: String,
        /// 是否让最后一跳写 PROXY protocol v2 头（协议 28）。
        pub proxy_protocol: bool,
        /// 已通过 `hop_transport::normalize` 校验的加密模式（`none` / `tls`）。
        pub transport: String,
        /// 已通过 `tunnel_security::normalize` 校验的隧道安全模式（`tls` / `noise`）。
        pub tunnel_security: String,
        pub groups: Vec<NewChainGroup>,
    }

    #[derive(Default)]
    pub struct UpdateChain {
        pub name: Option<String>,
        pub target_host: Option<String>,
        pub target_port: Option<i64>,
        pub enabled: Option<bool>,
        /// `None` = 不改；`Some` 必须已通过 `engine::normalize` 校验。
        pub engine: Option<String>,
        /// `None` = 不改；`Some` 必须已通过 `protocol::normalize_chain` 校验。
        /// 改动时仓储会同步旧的 `udp` 镜像列。
        pub protocol: Option<String>,
        /// `None` = 不改；`Some` 直接覆盖最后一跳的 PROXY protocol v2 开关。
        pub proxy_protocol: Option<bool>,
        /// `None` = 不改；`Some` 必须已通过 `hop_transport::normalize` 校验。
        pub transport: Option<String>,
        /// `None` = 不改；`Some` 必须已通过 `tunnel_security::normalize` 校验。
        pub tunnel_security: Option<String>,
        /// `None` = 不改组；`Some` = 整体替换。
        pub groups: Option<Vec<NewChainGroup>>,
        /// 停用时的组形态快照（JSON）；`None` = 不改。
        ///
        /// 用户自助链停用会删掉组与成员以释放端口，启用时靠这份快照重建
        /// 拓扑并重新分配端口。管理员启用一条组为空的链时也读取它；启用成功
        /// 后由 `clear_disabled_groups` 清空。
        pub disabled_groups_json: Option<String>,
        /// 启用成功后清空快照（写 NULL），避免陈旧快照在下次停用前被复活。
        ///
        /// 与 `disabled_groups_json` 同时给出时以「清空」为准。
        pub clear_disabled_groups: bool,
    }

    async fn load_groups(
        pool: &SqlitePool,
        chain_id: &str,
    ) -> anyhow::Result<Vec<ChainGroupWithMembers>> {
        let groups = sqlx::query_as::<_, ChainGroup>(
            "SELECT id, chain_id, seq, name, strategy, cert_id, public_port,
                    use_internal_address
             FROM chain_groups
             WHERE chain_id = ?
             ORDER BY seq ASC, rowid ASC",
        )
        .bind(chain_id)
        .fetch_all(pool)
        .await?;
        if groups.is_empty() {
            return Ok(Vec::new());
        }

        let members = sqlx::query_as::<_, ChainGroupMember>(
            "SELECT m.group_id, g.chain_id, g.seq, g.strategy,
                    m.server_id, s.name AS server_name, s.status AS server_status,
                    s.address AS server_address,
                    s.internal_address AS server_internal_address,
                    m.listen_port, m.priority, m.weight, s.realm_transport,
                    s.nftables_available, s.tunnel_available,
                    s.protocol_version AS server_protocol_version, s.last_seen_at
             FROM chain_group_members m
             JOIN chain_groups g ON g.id = m.group_id
             JOIN servers s ON s.id = m.server_id
             WHERE g.chain_id = ?
             ORDER BY g.seq ASC, m.priority ASC, m.rowid ASC",
        )
        .bind(chain_id)
        .fetch_all(pool)
        .await?;

        let mut by_group: HashMap<String, Vec<ChainGroupMember>> = HashMap::new();
        for member in members {
            by_group
                .entry(member.group_id.clone())
                .or_default()
                .push(member);
        }

        Ok(groups
            .into_iter()
            .map(|group| ChainGroupWithMembers {
                members: by_group.remove(&group.id).unwrap_or_default(),
                group,
            })
            .collect())
    }

    async fn assemble(pool: &SqlitePool, chain: Chain) -> anyhow::Result<ChainWithGroups> {
        let groups = load_groups(pool, &chain.id).await?;
        Ok(ChainWithGroups { chain, groups })
    }

    /// 在一个事务连接里写入全部组和成员（调用方负责先清空旧组）。
    async fn insert_groups(
        conn: &mut sqlx::SqliteConnection,
        chain_id: &str,
        groups: &[NewChainGroup],
    ) -> anyhow::Result<()> {
        for (seq, group) in groups.iter().enumerate() {
            let group_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO chain_groups
                    (id, chain_id, seq, name, strategy, cert_id, public_port,
                     use_internal_address)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&group_id)
            .bind(chain_id)
            .bind(seq as i64)
            .bind(group.name.as_deref())
            .bind(&group.strategy)
            .bind(group.cert_id.as_deref())
            .bind(group.public_port)
            .bind(i64::from(group.use_internal_address))
            .execute(&mut *conn)
            .await?;

            for member in &group.members {
                sqlx::query(
                    "INSERT INTO chain_group_members
                        (group_id, server_id, listen_port, priority, weight)
                     VALUES (?, ?, ?, ?, ?)",
                )
                .bind(&group_id)
                .bind(&member.server_id)
                .bind(member.listen_port)
                .bind(member.priority)
                .bind(member.weight)
                .execute(&mut *conn)
                .await?;
            }
        }
        Ok(())
    }

    /// 在事务里写入链 + 组，返回新链 id。
    ///
    /// `template_id` / `owner_user_id` 只有用户自助建链时才非空；
    /// 管理员手建与历史路径传 `None`，落库形态与升级前一致。
    async fn insert_chain(
        conn: &mut sqlx::SqliteConnection,
        input: NewChain,
        template_id: Option<&str>,
        owner_user_id: Option<&str>,
    ) -> anyhow::Result<String> {
        let id = Uuid::new_v4().to_string();
        let ts = now();
        sqlx::query(
            "INSERT INTO chains
                (id, name, target_host, target_port, enabled, engine, protocol, udp,
                 proxy_protocol, transport, tunnel_security, template_id, owner_user_id,
                 created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(input.name.trim())
        .bind(input.target_host.trim())
        .bind(input.target_port)
        .bind(i64::from(input.enabled))
        .bind(crate::engine::from_db(&input.engine))
        .bind(crate::protocol::from_db(&input.protocol))
        // 旧 udp 列只作镜像：读路径以 protocol 为准。
        .bind(i64::from(crate::protocol::is_both(&input.protocol)))
        .bind(i64::from(input.proxy_protocol))
        .bind(crate::hop_transport::from_db(&input.transport))
        .bind(crate::tunnel_security::from_db(&input.tunnel_security))
        .bind(template_id)
        .bind(owner_user_id)
        .bind(ts)
        .bind(ts)
        .execute(&mut *conn)
        .await?;
        insert_groups(conn, &id, &input.groups).await?;
        Ok(id)
    }

    /// 在调用方已开启的 `BEGIN IMMEDIATE` 事务里插入链与组。
    ///
    /// `quota_limit`：用户自助建链传 `Some`，在同一事务里复核配额；管理员
    /// 建链传 `None`。返回新链 id，由调用方 COMMIT 后再读回完整视图。
    pub async fn create_in(
        tx: &mut WriteTx,
        input: NewChain,
        template_id: Option<&str>,
        owner_user_id: Option<&str>,
        quota_limit: Option<i64>,
    ) -> anyhow::Result<String> {
        if let (Some(limit), Some(owner)) = (quota_limit, owner_user_id) {
            let used: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM chains WHERE owner_user_id = ?")
                    .bind(owner)
                    .fetch_one(&mut *tx.conn())
                    .await?;
            if used >= limit.max(0) {
                let message = if limit <= 0 {
                    "当前套餐没有开通自助建链配额".to_string()
                } else {
                    format!("链路数量已达套餐上限（{used}/{limit}）")
                };
                return Err(crate::error::DomainError::with_params(
                    "me.chain_quota_exceeded",
                    serde_json::json!({ "limit": limit.max(0), "used": used }),
                    message,
                )
                .into());
            }
        }
        insert_chain(tx.conn(), input, template_id, owner_user_id).await
    }

    pub async fn create(pool: &SqlitePool, input: NewChain) -> anyhow::Result<ChainWithGroups> {
        let mut tx = WriteTx::begin(pool).await?;
        let id = create_in(&mut tx, input, None, None, None).await?;
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("链创建后读取失败"))
    }

    /// 用户自助建链：在**同一个 BEGIN IMMEDIATE 事务**里检查配额并写入，
    /// 避免并发请求把 `chain_limit` 撑破。
    ///
    /// 配额口径与 [`super::forwards::create_owned`] 一致：按 `owner_user_id`
    /// 统计所有链（含停用），达到上限返回 `me.chain_quota_exceeded`（400）。
    pub async fn create_owned(
        pool: &SqlitePool,
        input: NewChain,
        template_id: &str,
        owner_user_id: &str,
        quota_limit: i64,
    ) -> anyhow::Result<ChainWithGroups> {
        let mut tx = WriteTx::begin(pool).await?;
        let id = create_in(
            &mut tx,
            input,
            Some(template_id),
            Some(owner_user_id),
            Some(quota_limit),
        )
        .await?;
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("链创建后读取失败"))
    }

    /// 用户自己的链数量（含停用），用于配额展示与预检查。
    pub async fn count_by_owner(pool: &SqlitePool, owner_user_id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM chains WHERE owner_user_id = ?")
                .bind(owner_user_id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 用户自己的链列表：只按 `owner_user_id` 过滤，排序与管理员列表一致。
    pub async fn list_by_owner(
        pool: &SqlitePool,
        owner_user_id: &str,
    ) -> anyhow::Result<Vec<ChainWithGroups>> {
        let chains = sqlx::query_as::<_, Chain>(
            "SELECT * FROM chains WHERE owner_user_id = ?
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(owner_user_id)
        .fetch_all(pool)
        .await?;
        let mut items = Vec::with_capacity(chains.len());
        for chain in chains {
            items.push(assemble(pool, chain).await?);
        }
        Ok(items)
    }

    pub async fn find_by_id(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<ChainWithGroups>> {
        let chain = sqlx::query_as::<_, Chain>("SELECT * FROM chains WHERE id = ?")
            .bind(id)
            .fetch_optional(pool)
            .await?;
        match chain {
            Some(chain) => Ok(Some(assemble(pool, chain).await?)),
            None => Ok(None),
        }
    }

    /// 用户停用链时保存的组形态快照；`None` = 没有快照（管理员停用/历史行）。
    ///
    /// 只读文本，不在这里解析：解析失败由调用方按「没有快照」处理，
    /// 避免一行脏 JSON 把整个 PATCH 变成 500。
    pub async fn disabled_groups_json(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<String>> {
        Ok(
            sqlx::query_scalar("SELECT disabled_groups_json FROM chains WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?
                .flatten(),
        )
    }

    async fn list_where(
        pool: &SqlitePool,
        enabled_only: bool,
    ) -> anyhow::Result<Vec<ChainWithGroups>> {
        let sql = if enabled_only {
            "SELECT * FROM chains WHERE enabled = 1 ORDER BY created_at ASC, rowid ASC"
        } else {
            "SELECT * FROM chains ORDER BY created_at ASC, rowid ASC"
        };
        let chains = sqlx::query_as::<_, Chain>(sql).fetch_all(pool).await?;
        assemble_many(pool, chains).await
    }

    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<ChainWithGroups>> {
        list_where(pool, false).await
    }

    /// 期望态只推导启用的链。
    pub async fn list_enabled(pool: &SqlitePool) -> anyhow::Result<Vec<ChainWithGroups>> {
        list_where(pool, true).await
    }

    /// 一次读出全部链的拓扑（链 + 组 + 成员）。
    ///
    /// 与 [`Self::list`] 的**数据**完全一致，固定 3 条 SQL（链、组、成员
    /// 各一条），查询次数与链数量无关：
    ///
    /// 1. `chains`（按 `created_at, rowid`，与列表顺序一致）；
    /// 2. `chain_groups`（按 `chain_id, seq, rowid`）；
    /// 3. `chain_group_members` JOIN `servers`（按 `chain_id, seq, priority, rowid`）。
    ///
    /// 返回的组与成员顺序与 [`Self::find_by_id`] 相同，调用方可以直接用
    /// `groups[0..]` 做「第 N 组 → 第 N+1 组」的映射。
    pub async fn list_topology(pool: &SqlitePool) -> anyhow::Result<Vec<ChainWithGroups>> {
        list_where(pool, false).await
    }

    /// 只读「包含某台服务器」的链拓扑（链 + 组 + 成员）。
    ///
    /// 心跳每轮都要判断这台服务器参与的链是否降级 / 可用率是否告警。以前调用
    /// [`Self::list`] 三次、每次再逐链 `assemble`，一轮心跳是 `3 × (1 + 2C)`
    /// 条 SQL，链越多越慢，而结果里只用到其中一台服务器的成员。
    ///
    /// 这里固定 3 条 SQL：先按 `chain_group_members.server_id` 选出链，再批量
    /// 读这些链的组与成员。查询次数与链数量、其它服务器数量都无关；返回的
    /// 组/成员顺序与 [`Self::find_by_id`] 一致。
    pub async fn list_for_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<ChainWithGroups>> {
        let chains = sqlx::query_as::<_, Chain>(
            "SELECT * FROM chains
              WHERE id IN (
                    SELECT g.chain_id
                      FROM chain_groups g
                      JOIN chain_group_members m ON m.group_id = g.id
                     WHERE m.server_id = ?
              )
              ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?;
        assemble_many(pool, chains).await
    }

    /// 概览用：被整链阻断的链数。
    ///
    /// blocked 的两种来源都算：
    /// 1. 配置层面无法下发（[`crate::chains::blocked_reason`]：证书过期 /
    ///    能力不足等）；
    /// 2. 任一必需跳没有任何在线成员（空组 / 全部离线，见 [`health_counts`]）。
    ///
    /// `listening = 0` 是运行态健康，不算 blocked。固定 3 条拓扑 SQL + 至多
    /// 1 条证书批量查询，内存归并，查询次数与链数量无关，不存在 N+1。
    pub async fn count_blocked(pool: &SqlitePool, now: i64) -> anyhow::Result<i64> {
        let chains_list = list_topology(pool).await?;
        let config_blocked = blocked_reasons(pool, &chains_list, now).await?;
        Ok(health_counts(&chains_list, &config_blocked).0)
    }

    /// 按跳 + 策略归并出概览的 `(blocked, degraded)` 链数。
    ///
    /// 与 chain-health 的 `status.kind` 共用同一套逐跳规则
    /// （[`crate::chains::hop_state`] / [`crate::chains::member_health`]）：
    /// * `blocked` = 配置不可下发（`config_blocked`）**或**任一必需跳没有在线
    ///   成员（空组 / 全部离线）；
    /// * `degraded` = 非 blocked，且仅均衡类策略的跳有离线成员（容量下降）或
    ///   存在 `abnormal` / `no_data` 成员；单选择策略跳的离线备份成员不计入。
    ///
    /// 入口组没有上一跳执行选路，但多台入口等价分担容量，按其配置的策略会
    /// 被忽略、统一按均衡类判断（与 chain-health 的 `nodes[0].strategy = null`
    /// 同一口径）。
    ///
    /// 复杂度 O(链数 × 组数 × 成员数)：只遍历已经读出的内存拓扑，不逐链查库。
    pub(crate) fn health_counts(
        chains_list: &[ChainWithGroups],
        config_blocked: &HashMap<String, crate::chains::BlockedReason>,
    ) -> (i64, i64) {
        let mut blocked = 0_i64;
        let mut degraded = 0_i64;
        for chain in chains_list {
            let hops = chain.groups.iter().enumerate().map(|(index, group)| {
                // 入口组（index 0）的策略不会被上一跳执行：多台入口等价分担
                // 容量，按均衡类判断；其余组用该组实际策略。
                let strategy = if index == 0 {
                    crate::chains::GroupStrategy::RoundRobin.as_str()
                } else {
                    group.group.strategy.as_str()
                };
                crate::chains::hop_state(
                    strategy,
                    group
                        .members
                        .iter()
                        .map(|member| member.server_status.as_str()),
                )
            });
            let health = crate::chains::member_health(hops);
            if config_blocked.contains_key(&chain.chain.id) || health.blocked {
                blocked += 1;
            } else if health.degraded {
                degraded += 1;
            }
        }
        (blocked, degraded)
    }

    /// 批量算出哪些链 blocked，返回 `chain_id -> 原因`。
    ///
    /// 链列表与概览计数都调用它；证书用一次 `IN (...)` 查完，禁止在循环里
    /// 按链查库。未 blocked 的链不出现在结果里。
    pub async fn blocked_reasons(
        pool: &SqlitePool,
        chains_list: &[ChainWithGroups],
        now: i64,
    ) -> anyhow::Result<HashMap<String, crate::chains::BlockedReason>> {
        let cert_ids: Vec<String> = chains_list
            .iter()
            .flat_map(|chain| chain.groups.iter())
            .filter_map(|group| group.group.cert_id.clone())
            .collect();
        let certificates = super::certificates::find_by_ids(pool, &cert_ids).await?;
        let by_id: HashMap<&str, &Certificate> = certificates
            .iter()
            .map(|cert| (cert.id.as_str(), cert))
            .collect();

        Ok(chains_list
            .iter()
            .filter_map(|chain| {
                crate::chains::blocked_reason(&chain.chain, &chain.groups, &by_id, now)
                    .map(|reason| (chain.chain.id.clone(), reason))
            })
            .collect())
    }

    /// 把一批已读出的链补齐组与成员，一次批量读组、一次批量读成员。
    ///
    /// 查询次数固定为 2（链已由调用方读出），与链数量无关；空输入不查库。
    async fn assemble_many(
        pool: &SqlitePool,
        chains: Vec<Chain>,
    ) -> anyhow::Result<Vec<ChainWithGroups>> {
        if chains.is_empty() {
            return Ok(Vec::new());
        }
        let chain_ids: Vec<String> = chains.iter().map(|chain| chain.id.clone()).collect();
        let mut groups = load_all_groups(pool, Some(&chain_ids)).await?;
        Ok(chains
            .into_iter()
            .map(|chain| ChainWithGroups {
                groups: groups.remove(&chain.id).unwrap_or_default(),
                chain,
            })
            .collect())
    }

    /// 一次性读出链的组与成员，避免逐链查库。
    ///
    /// `chain_ids` 为 `None` 时读全库（概览计数等跨链聚合用）；为 `Some` 时只读
    /// 这些链，且空切片直接返回、不生成 `IN ()`。成员按 `priority ASC, rowid ASC`
    /// 排好，与 [`load_groups`] 的读接口一致，后续判定即使只用到成员数/能力字段，
    /// 也不会出现两种顺序。
    async fn load_all_groups(
        pool: &SqlitePool,
        chain_ids: Option<&[String]>,
    ) -> anyhow::Result<HashMap<String, Vec<ChainGroupWithMembers>>> {
        if chain_ids.is_some_and(<[String]>::is_empty) {
            return Ok(HashMap::new());
        }

        let mut groups_query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT id, chain_id, seq, name, strategy, cert_id, public_port,
                    use_internal_address
             FROM chain_groups",
        );
        if let Some(ids) = chain_ids {
            groups_query.push(" WHERE chain_id IN (");
            let mut separated = groups_query.separated(", ");
            for id in ids {
                separated.push_bind(id.clone());
            }
            separated.push_unseparated(")");
        }
        groups_query.push(" ORDER BY chain_id ASC, seq ASC, rowid ASC");
        let groups = groups_query
            .build_query_as::<ChainGroup>()
            .fetch_all(pool)
            .await?;
        if groups.is_empty() {
            return Ok(HashMap::new());
        }

        let mut members_query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT m.group_id, g.chain_id, g.seq, g.strategy,
                    m.server_id, s.name AS server_name, s.status AS server_status,
                    s.address AS server_address,
                    s.internal_address AS server_internal_address,
                    m.listen_port, m.priority, m.weight, s.realm_transport,
                    s.nftables_available, s.tunnel_available,
                    s.protocol_version AS server_protocol_version, s.last_seen_at
             FROM chain_group_members m
             JOIN chain_groups g ON g.id = m.group_id
             JOIN servers s ON s.id = m.server_id",
        );
        if let Some(ids) = chain_ids {
            members_query.push(" WHERE g.chain_id IN (");
            let mut separated = members_query.separated(", ");
            for id in ids {
                separated.push_bind(id.clone());
            }
            separated.push_unseparated(")");
        }
        members_query.push(" ORDER BY g.chain_id ASC, g.seq ASC, m.priority ASC, m.rowid ASC");
        let members = members_query
            .build_query_as::<ChainGroupMember>()
            .fetch_all(pool)
            .await?;

        let mut by_group: HashMap<String, Vec<ChainGroupMember>> = HashMap::new();
        for member in members {
            by_group
                .entry(member.group_id.clone())
                .or_default()
                .push(member);
        }

        let mut by_chain: HashMap<String, Vec<ChainGroupWithMembers>> = HashMap::new();
        for group in groups {
            let members = by_group.remove(&group.id).unwrap_or_default();
            by_chain
                .entry(group.chain_id.clone())
                .or_default()
                .push(ChainGroupWithMembers { group, members });
        }
        Ok(by_chain)
    }

    /// 在调用方已开启的 `BEGIN IMMEDIATE` 事务里更新链与组。
    ///
    /// 返回 `false` = 链不存在；调用方不要 COMMIT，直接丢弃事务即可回滚。
    pub async fn update_in(tx: &mut WriteTx, id: &str, input: UpdateChain) -> anyhow::Result<bool> {
        let conn = tx.conn();
        let res = sqlx::query(
            "UPDATE chains SET
                name = COALESCE(?, name),
                target_host = COALESCE(?, target_host),
                target_port = COALESCE(?, target_port),
                enabled = COALESCE(?, enabled),
                engine = COALESCE(?, engine),
                protocol = COALESCE(?, protocol),
                udp = COALESCE(?, udp),
                proxy_protocol = COALESCE(?, proxy_protocol),
                transport = COALESCE(?, transport),
                tunnel_security = COALESCE(?, tunnel_security),
                disabled_groups_json = CASE WHEN ? THEN NULL
                    ELSE COALESCE(?, disabled_groups_json) END,
                updated_at = ?
             WHERE id = ?",
        )
        .bind(input.name.map(|name| name.trim().to_string()))
        .bind(input.target_host.map(|host| host.trim().to_string()))
        .bind(input.target_port)
        .bind(input.enabled.map(i64::from))
        .bind(input.engine.as_deref().map(crate::engine::from_db))
        .bind(input.protocol.as_deref().map(crate::protocol::from_db))
        .bind(
            input
                .protocol
                .as_deref()
                .map(|protocol| i64::from(crate::protocol::is_both(protocol))),
        )
        .bind(input.proxy_protocol.map(i64::from))
        .bind(
            input
                .transport
                .as_deref()
                .map(crate::hop_transport::from_db),
        )
        .bind(
            input
                .tunnel_security
                .as_deref()
                .map(crate::tunnel_security::from_db),
        )
        .bind(input.clear_disabled_groups)
        .bind(input.disabled_groups_json)
        .bind(now())
        .bind(id)
        .execute(&mut *conn)
        .await?;
        if res.rows_affected() == 0 {
            return Ok(false);
        }

        // 停用或重建拓扑后，Agent 会移除/重建监听、计数器从 0 重来；旧基线
        // 不能再用来求增量。删掉基线，让下一轮重新对齐，避免把停用期间的
        // 累计值（或新拓扑的初始值）误记成用户流量。
        if input.enabled == Some(false) || input.groups.is_some() {
            sqlx::query("DELETE FROM chain_traffic_baseline WHERE chain_id = ?")
                .bind(id)
                .execute(&mut *conn)
                .await?;
        }

        if let Some(groups) = input.groups {
            sqlx::query("DELETE FROM chain_groups WHERE chain_id = ?")
                .bind(id)
                .execute(&mut *conn)
                .await?;
            insert_groups(conn, id, &groups).await?;
        }
        Ok(true)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateChain,
    ) -> anyhow::Result<Option<ChainWithGroups>> {
        let mut tx = WriteTx::begin(pool).await?;
        if !update_in(&mut tx, id, input).await? {
            return Ok(None);
        }
        tx.commit().await?;
        find_by_id(pool, id).await
    }

    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        // 链删除后 Agent 可能还在线也可能离线；顺手清掉它推导出的状态行，
        // 否则离线机器的 forward_status 里会留下永远没人覆盖的 `chain-<id>-*`。
        let mut tx = pool.begin().await?;
        let res = sqlx::query("DELETE FROM chains WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM forward_status WHERE forward_id LIKE ?")
            .bind(format!("chain-{id}-%"))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(res.rows_affected() > 0)
    }

    /// 链停用 / 重新启用时清掉它推导出的运行态：Agent 不会为已移除的转发
    /// 继续上报，旧行会一直显示成 `listening`。与 [`delete`] 同一口径，
    /// 由调用方放进同一个写事务。
    pub async fn clear_forward_status_in(tx: &mut WriteTx, chain_id: &str) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM forward_status WHERE forward_id LIKE ?")
            .bind(format!("chain-{chain_id}-%"))
            .execute(tx.conn())
            .await?;
        Ok(())
    }

    /// 这台服务器被哪些链的成员引用（删除服务器前的守卫）。
    ///
    /// 同一台服务器在同一条链里只可能出现一次，所以按链去重后给用户看的
    /// 名单不会重复；seq 用于告诉用户是哪一跳。
    pub async fn server_references(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<ChainServerReference>> {
        Ok(sqlx::query_as::<_, ChainServerReference>(
            "SELECT DISTINCT c.id AS chain_id, c.name AS chain_name, g.seq
             FROM chain_group_members m
             JOIN chain_groups g ON g.id = m.group_id
             JOIN chains c ON c.id = g.chain_id
             WHERE m.server_id = ?
             ORDER BY g.seq ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 另一条链是否已经占用了这台服务器的这个监听端口（成员端口，不是组端口）。
    ///
    /// `exclude_chain_id` 用于 PATCH：链自己的成员不算冲突。
    pub async fn find_member_port_conflict(
        pool: &SqlitePool,
        server_id: &str,
        listen_port: i64,
        exclude_chain_id: Option<&str>,
    ) -> anyhow::Result<Option<ChainMemberPortConflict>> {
        Ok(sqlx::query_as::<_, ChainMemberPortConflict>(
            "SELECT g.chain_id, c.name AS chain_name, g.seq, m.listen_port
             FROM chain_group_members m
             JOIN chain_groups g ON g.id = m.group_id
             JOIN chains c ON c.id = g.chain_id
             WHERE m.server_id = ? AND m.listen_port = ?
               AND g.chain_id <> COALESCE(?, '')
             ORDER BY g.seq ASC
             LIMIT 1",
        )
        .bind(server_id)
        .bind(listen_port)
        .bind(exclude_chain_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 一台服务器上所有已占用的监听端口：独立转发、节点、**其它**链的成员。
    ///
    /// 自动分配端口前用它一次性取全集，避免对每个候选端口各查三条：
    /// * `forwards.listen_port`：不管启用与否都占用（恢复时不会再检查一次）；
    /// * `nodes.port`：停用节点同样占用，理由同上；
    /// * `chain_group_members.listen_port`：PATCH 时用 `exclude_chain_id` 把
    ///   当前链自身排除掉，否则它已有的端口会被当成冲突、导致更新失败。
    ///
    /// 返回集合无序；选择端口由 [`crate::chains::allocate_port`] 做（取最小空闲）。
    pub async fn occupied_listen_ports(
        pool: &SqlitePool,
        server_id: &str,
        exclude_chain_id: Option<&str>,
    ) -> anyhow::Result<HashSet<i64>> {
        let ports: Vec<i64> = sqlx::query_scalar(
            "SELECT listen_port FROM forwards WHERE server_id = ?
             UNION
             SELECT port FROM nodes WHERE server_id = ?
             UNION
             SELECT m.listen_port
             FROM chain_group_members m
             JOIN chain_groups g ON g.id = m.group_id
             WHERE m.server_id = ? AND g.chain_id <> COALESCE(?, '')",
        )
        .bind(server_id)
        .bind(server_id)
        .bind(server_id)
        .bind(exclude_chain_id)
        .fetch_all(pool)
        .await?;
        Ok(ports.into_iter().collect())
    }
}

/// 自定义出站：CRUD + 按服务器列表。
///
/// 排序口径固定为 `created_at, rowid`：配置生成要求「按创建顺序」，
/// 同一秒创建的多行再由 rowid 兜底，保证每次渲染顺序一致。
pub mod chain_templates {
    use sqlx::QueryBuilder;

    use super::*;

    pub struct NewChainTemplate {
        pub name: String,
        pub engine: String,
        pub security: String,
        pub transport: String,
        pub protocol: String,
        /// 已规范化（seq 连续、成员不重复）的 `[{ seq, strategy, server_ids }]`。
        pub groups_json: String,
        pub enabled: bool,
    }

    #[derive(Default)]
    pub struct UpdateChainTemplate {
        pub name: Option<String>,
        pub engine: Option<String>,
        pub security: Option<String>,
        pub transport: Option<String>,
        pub protocol: Option<String>,
        pub groups_json: Option<String>,
        pub enabled: Option<bool>,
    }

    pub async fn create(
        pool: &SqlitePool,
        input: NewChainTemplate,
    ) -> anyhow::Result<ChainTemplate> {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO chain_templates
                (id, name, engine, security, transport, protocol, groups_json, enabled,
                 created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(input.name.trim())
        .bind(crate::engine::from_db(&input.engine))
        .bind(crate::tunnel_security::from_db(&input.security))
        .bind(crate::hop_transport::from_db(&input.transport))
        .bind(crate::protocol::from_db(&input.protocol))
        .bind(&input.groups_json)
        .bind(i64::from(input.enabled))
        .bind(now())
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("链模板创建后读取失败"))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<ChainTemplate>> {
        Ok(
            sqlx::query_as::<_, ChainTemplate>("SELECT * FROM chain_templates WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 管理员列表：按创建时间升序，最新创建的排后面（与链列表一致）。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<ChainTemplate>> {
        Ok(sqlx::query_as::<_, ChainTemplate>(
            "SELECT * FROM chain_templates ORDER BY created_at ASC, rowid ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 按 id 批量读取（用户链展示模板名用），不过滤 enabled。
    pub async fn list_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<Vec<ChainTemplate>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::new("SELECT * FROM chain_templates WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(") ORDER BY created_at ASC, rowid ASC");
        Ok(builder
            .build_query_as::<ChainTemplate>()
            .fetch_all(pool)
            .await?)
    }

    /// 用户可见模板：只返回启用的模板，且 id 必须在套餐白名单里。
    ///
    /// 白名单由 [`chain_allowance`] 算出；空列表直接返回空，避免生成
    /// `IN ()` 这种非法 SQL。
    pub async fn list_enabled_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<Vec<ChainTemplate>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder =
            QueryBuilder::new("SELECT * FROM chain_templates WHERE enabled = 1 AND id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(") ORDER BY created_at ASC, rowid ASC");
        Ok(builder
            .build_query_as::<ChainTemplate>()
            .fetch_all(pool)
            .await?)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateChainTemplate,
    ) -> anyhow::Result<Option<ChainTemplate>> {
        let res = sqlx::query(
            "UPDATE chain_templates SET
                name = COALESCE(?, name),
                engine = COALESCE(?, engine),
                security = COALESCE(?, security),
                transport = COALESCE(?, transport),
                protocol = COALESCE(?, protocol),
                groups_json = COALESCE(?, groups_json),
                enabled = COALESCE(?, enabled)
             WHERE id = ?",
        )
        .bind(input.name.map(|name| name.trim().to_string()))
        .bind(input.engine.as_deref().map(crate::engine::from_db))
        .bind(
            input
                .security
                .as_deref()
                .map(crate::tunnel_security::from_db),
        )
        .bind(
            input
                .transport
                .as_deref()
                .map(crate::hop_transport::from_db),
        )
        .bind(input.protocol.as_deref().map(crate::protocol::from_db))
        .bind(input.groups_json)
        .bind(input.enabled.map(i64::from))
        .bind(id)
        .execute(pool)
        .await?;
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    /// 删除模板；`package_chain_templates` 与它的外键级联会自动清理。
    ///
    /// 用户链的 `chains.template_id` 没有外键，删除模板不会连带删除链——
    /// 链仍按已展开的 groups 下发，只是不再关联模板。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM chain_templates WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 批量找出不存在的模板 id（保留输入顺序）。
    pub async fn missing_ids(pool: &SqlitePool, ids: &[String]) -> anyhow::Result<Vec<String>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::new("SELECT id FROM chain_templates WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id.clone());
        }
        separated.push_unseparated(")");
        let found: Vec<String> = builder.build_query_scalar().fetch_all(pool).await?;
        let found: std::collections::HashSet<&str> = found.iter().map(String::as_str).collect();
        Ok(ids
            .iter()
            .filter(|id| !found.contains(id.as_str()))
            .cloned()
            .collect())
    }

    /// 覆盖写套餐的自助建链规则（`chain_limit` + 模板白名单）。
    ///
    /// 调用方负责先校验模板 id 存在；本函数只做写入，返回套餐是否存在。
    /// 与节点范围一样是一次全量替换，`[]` 才是「一个模板都不给」。
    pub async fn set_package_templates(
        pool: &SqlitePool,
        package_id: &str,
        chain_limit: i64,
        template_ids: &[String],
    ) -> anyhow::Result<bool> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let res = sqlx::query("UPDATE packages SET chain_limit = ? WHERE id = ?")
            .bind(chain_limit)
            .bind(package_id)
            .execute(&mut *tx)
            .await?;
        if res.rows_affected() == 0 {
            return Ok(false);
        }
        sqlx::query("DELETE FROM package_chain_templates WHERE package_id = ?")
            .bind(package_id)
            .execute(&mut *tx)
            .await?;
        for template_id in template_ids {
            sqlx::query(
                "INSERT INTO package_chain_templates (package_id, template_id)
                 VALUES (?, ?)",
            )
            .bind(package_id)
            .bind(template_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    /// 用户当前生效的自助建链额度与模板白名单。
    ///
    /// 每次写入都现查，**不缓存**；状态判定复用
    /// [`crate::models::package_status_at`]，停用 / 过期 / 用尽的套餐都不发放。
    /// 语义与 [`super::packages::forward_allowance`] 完全一致。
    pub async fn chain_allowance(
        pool: &SqlitePool,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<crate::chain_templates::ChainTemplateAllowance> {
        let rows = sqlx::query_as::<_, (String, i64, Option<i64>, Option<i64>, i64)>(&format!(
            "SELECT p.id, p.chain_limit, up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ? AND {ACTIVE_USER_PACKAGE_SQL}"
        ))
        .bind(user_id)
        .bind(now)
        .fetch_all(pool)
        .await?;

        let mut grants: Vec<(i64, Vec<String>)> = Vec::new();
        for (package_id, chain_limit, expires_at, quota_bytes, used_bytes) in rows {
            if crate::models::package_status_at("active", expires_at, quota_bytes, used_bytes, now)
                != "active"
            {
                continue;
            }
            // 不发放条数的套餐不需要白名单，省一次查询也避免误放行。
            let template_ids: Vec<String> = if chain_limit > 0 {
                sqlx::query_scalar(
                    "SELECT template_id FROM package_chain_templates
                     WHERE package_id = ? ORDER BY template_id ASC",
                )
                .bind(&package_id)
                .fetch_all(pool)
                .await?
            } else {
                Vec::new()
            };
            grants.push((chain_limit, template_ids));
        }
        Ok(crate::chain_templates::ChainTemplateAllowance::from_grants(
            &grants,
        ))
    }

    /// 批量补齐套餐的模板白名单；与节点/转发白名单分开查，避免 JOIN 放大行数。
    pub(super) async fn fill_package_templates(
        pool: &SqlitePool,
        packages: &mut [Package],
    ) -> anyhow::Result<()> {
        if packages.is_empty() {
            return Ok(());
        }
        let mut builder = QueryBuilder::new(
            "SELECT package_id, template_id FROM package_chain_templates
             WHERE package_id IN (",
        );
        let mut separated = builder.separated(", ");
        for package in packages.iter() {
            separated.push_bind(package.id.clone());
        }
        separated.push_unseparated(") ORDER BY package_id ASC, template_id ASC");
        let rows = builder
            .build_query_as::<(String, String)>()
            .fetch_all(pool)
            .await?;
        let mut by_id: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for (package_id, template_id) in rows {
            by_id.entry(package_id).or_default().push(template_id);
        }
        for package in packages.iter_mut() {
            package.chain_template_ids = by_id.remove(&package.id).unwrap_or_default();
        }
        Ok(())
    }
}

pub mod outbounds {
    use super::*;

    pub struct NewOutbound {
        pub tag: String,
        pub protocol: String,
        pub config_json: String,
        pub enabled: bool,
    }

    #[derive(Default)]
    pub struct UpdateOutbound {
        pub tag: Option<String>,
        pub protocol: Option<String>,
        pub config_json: Option<String>,
        pub enabled: Option<bool>,
    }

    pub async fn create(
        pool: &SqlitePool,
        server_id: &str,
        input: NewOutbound,
    ) -> anyhow::Result<Outbound> {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO server_outbounds
                (id, server_id, tag, protocol, config_json, enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(server_id)
        .bind(input.tag.trim())
        .bind(input.protocol.trim().to_ascii_lowercase())
        .bind(&input.config_json)
        .bind(i64::from(input.enabled))
        .bind(now())
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("出站创建后读取失败"))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Outbound>> {
        Ok(
            sqlx::query_as::<_, Outbound>("SELECT * FROM server_outbounds WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    pub async fn list_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<Outbound>> {
        Ok(sqlx::query_as::<_, Outbound>(
            "SELECT * FROM server_outbounds WHERE server_id = ?
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 只返回启用的出站；配置生成按这个顺序追加到内置出站之后。
    pub async fn list_enabled_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<Outbound>> {
        Ok(sqlx::query_as::<_, Outbound>(
            "SELECT * FROM server_outbounds WHERE server_id = ? AND enabled = 1
             ORDER BY created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateOutbound,
    ) -> anyhow::Result<Option<Outbound>> {
        let res = sqlx::query(
            "UPDATE server_outbounds SET
                tag = COALESCE(?, tag),
                protocol = COALESCE(?, protocol),
                config_json = COALESCE(?, config_json),
                enabled = COALESCE(?, enabled)
             WHERE id = ?",
        )
        .bind(input.tag.map(|tag| tag.trim().to_string()))
        .bind(
            input
                .protocol
                .map(|protocol| protocol.trim().to_ascii_lowercase()),
        )
        .bind(input.config_json)
        .bind(input.enabled.map(i64::from))
        .bind(id)
        .execute(pool)
        .await?;

        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    /// 返回是否真的删掉了一行。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM server_outbounds WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }
}

/// 路由规则：CRUD + 按服务器列表 + 出站引用统计。
pub mod routing_rules {
    use super::*;

    pub struct NewRoutingRule {
        pub sort_order: i64,
        pub inbound_tag: Option<String>,
        pub domain: Option<String>,
        pub ip: Option<String>,
        pub outbound_tag: String,
        pub enabled: bool,
    }

    #[derive(Default)]
    pub struct UpdateRoutingRule {
        pub sort_order: Option<i64>,
        /// 三态：缺失 = 不改，`Null` = 清空，`Value` = 设置。
        pub inbound_tag: Patch<String>,
        pub domain: Patch<String>,
        pub ip: Patch<String>,
        pub outbound_tag: Option<String>,
        pub enabled: Option<bool>,
    }

    pub async fn create(
        pool: &SqlitePool,
        server_id: &str,
        input: NewRoutingRule,
    ) -> anyhow::Result<RoutingRule> {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO server_routing_rules
                (id, server_id, sort_order, inbound_tag, domain, ip, outbound_tag, enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(server_id)
        .bind(input.sort_order)
        .bind(&input.inbound_tag)
        .bind(&input.domain)
        .bind(&input.ip)
        .bind(input.outbound_tag.trim())
        .bind(i64::from(input.enabled))
        .bind(now())
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("路由规则创建后读取失败"))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<RoutingRule>> {
        Ok(
            sqlx::query_as::<_, RoutingRule>("SELECT * FROM server_routing_rules WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    pub async fn list_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<RoutingRule>> {
        Ok(sqlx::query_as::<_, RoutingRule>(
            "SELECT * FROM server_routing_rules WHERE server_id = ?
             ORDER BY sort_order ASC, created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    /// 配置生成只取启用的规则，顺序与列表一致。
    pub async fn list_enabled_by_server(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<RoutingRule>> {
        Ok(sqlx::query_as::<_, RoutingRule>(
            "SELECT * FROM server_routing_rules WHERE server_id = ? AND enabled = 1
             ORDER BY sort_order ASC, created_at ASC, rowid ASC",
        )
        .bind(server_id)
        .fetch_all(pool)
        .await?)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateRoutingRule,
    ) -> anyhow::Result<Option<RoutingRule>> {
        let res = sqlx::query(
            "UPDATE server_routing_rules SET
                sort_order = COALESCE(?, sort_order),
                inbound_tag = CASE WHEN ? THEN ? ELSE inbound_tag END,
                domain = CASE WHEN ? THEN ? ELSE domain END,
                ip = CASE WHEN ? THEN ? ELSE ip END,
                outbound_tag = COALESCE(?, outbound_tag),
                enabled = COALESCE(?, enabled)
             WHERE id = ?",
        )
        .bind(input.sort_order)
        .bind(i64::from(input.inbound_tag.is_set()))
        .bind(input.inbound_tag.value())
        .bind(i64::from(input.domain.is_set()))
        .bind(input.domain.value())
        .bind(i64::from(input.ip.is_set()))
        .bind(input.ip.value())
        .bind(input.outbound_tag.map(|tag| tag.trim().to_string()))
        .bind(input.enabled.map(i64::from))
        .bind(id)
        .execute(pool)
        .await?;

        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM server_routing_rules WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 该服务器下有多少条规则（含已停用的）指向这个出站 tag。
    ///
    /// 删除出站前用它给出「被 N 条规则引用」的中文提示；停用的规则也算引用，
    /// 因为重新启用后会立刻变成悬挂引用。
    pub async fn count_by_outbound(
        pool: &SqlitePool,
        server_id: &str,
        outbound_tag: &str,
    ) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COUNT(*) FROM server_routing_rules
             WHERE server_id = ? AND outbound_tag = ?",
        )
        .bind(server_id)
        .bind(outbound_tag)
        .fetch_one(pool)
        .await?)
    }
}

pub mod packages {
    use std::collections::HashMap;

    use sqlx::QueryBuilder;

    use super::*;

    pub struct NewPackage {
        pub name: String,
        pub quota_bytes: Option<i64>,
        pub period_days: Option<i64>,
        pub direction: String,
        pub node_ratio: f64,
        /// 限速档位（kbps）；`None` / 0 = 不限。
        pub speed_limit_kbps: Option<i64>,
        /// 套餐级规则模板绑定；`None` = 不绑定（跟随全局默认）。
        pub rule_template_id: Option<String>,
        /// 套餐级订阅模板绑定；`None` = 不绑定（用户未绑定时回落硬编码分组）。
        pub subscription_template_id: Option<String>,
        /// `None` = 未设范围（可见全部节点）；`Some([])` = 显式一个都不给。
        pub node_ids: Option<Vec<String>>,
    }

    #[derive(Debug, Default)]
    pub struct UpdatePackage {
        pub name: Option<String>,
        /// 缺失 = 不改；`Patch::Null` = 不限；`Patch::Value` = 具体额度。
        pub quota_bytes: Patch<i64>,
        /// 缺失 = 不改；`Patch::Null` = 不过期周期；`Patch::Value` = 天数。
        pub period_days: Patch<i64>,
        pub direction: Option<String>,
        pub node_ratio: Option<f64>,
        /// 缺失 = 不改；`Patch::Null` = 取消限速；`Patch::Value` = 档位 kbps。
        pub speed_limit_kbps: Patch<i64>,
        /// 缺失 = 不改；`Patch::Null` = 解绑；`Patch::Value` = 绑定。
        pub rule_template_id: Patch<String>,
        /// 缺失 = 不改；`Patch::Null` = 解绑；`Patch::Value` = 绑定。
        pub subscription_template_id: Patch<String>,
        /// 节点范围三态：缺失 = 不动；`Null` = 恢复全部；`Value([])` = 一个都不给。
        pub node_ids: Patch<Vec<String>>,
    }

    pub async fn create(pool: &SqlitePool, input: NewPackage) -> anyhow::Result<Package> {
        let id = Uuid::new_v4().to_string();
        // 配额/范围写入必须原子：先拿写锁，避免两个创建请求交错写 package_nodes。
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO packages
                (id, name, quota_bytes, period_days, direction, node_ratio, speed_limit_kbps,
                 rule_template_id, subscription_template_id, created_at, node_scope_explicit)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&input.name)
        .bind(input.quota_bytes)
        .bind(input.period_days)
        .bind(&input.direction)
        .bind(input.node_ratio)
        .bind(input.speed_limit_kbps)
        .bind(input.rule_template_id)
        .bind(input.subscription_template_id)
        .bind(now())
        .bind(i64::from(input.node_ids.is_some()))
        .execute(&mut *tx)
        .await?;
        if let Some(node_ids) = &input.node_ids {
            insert_scope(&mut tx, &id, node_ids).await?;
        }
        tx.commit().await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("套餐创建后读取失败"))
    }

    /// 覆盖写 `package_nodes`；调用方负责先用 [`super::nodes::missing_ids`] 校验。
    async fn insert_scope(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        package_id: &str,
        node_ids: &[String],
    ) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM package_nodes WHERE package_id = ?")
            .bind(package_id)
            .execute(&mut **tx)
            .await?;
        for node_id in node_ids {
            sqlx::query("INSERT INTO package_nodes (package_id, node_id) VALUES (?, ?)")
                .bind(package_id)
                .bind(node_id)
                .execute(&mut **tx)
                .await?;
        }
        Ok(())
    }

    /// 批量补齐 `node_ids` / `node_count`，避免列表页每个套餐各查一遍。
    ///
    /// `node_count` 是「实际可见节点数」：未设范围时算上全部节点（含 disabled，
    /// 范围本身与启用状态无关），显式空范围时是 0。两个字段搭配即可区分三种语义。
    async fn fill_scope(pool: &SqlitePool, packages: &mut [Package]) -> anyhow::Result<()> {
        if packages.is_empty() {
            return Ok(());
        }
        let mut builder = QueryBuilder::new(
            "SELECT p.id, p.node_scope_explicit, pn.node_id
             FROM packages p
             LEFT JOIN package_nodes pn ON pn.package_id = p.id
             WHERE p.id IN (",
        );
        let mut separated = builder.separated(", ");
        for package in packages.iter() {
            separated.push_bind(package.id.clone());
        }
        separated.push_unseparated(") ORDER BY p.id ASC, pn.node_id ASC");
        let rows = builder
            .build_query_as::<(String, i64, Option<String>)>()
            .fetch_all(pool)
            .await?;

        let mut by_id: HashMap<String, (bool, Vec<String>)> = HashMap::new();
        for (id, explicit, node_id) in rows {
            let entry = by_id.entry(id).or_insert((explicit != 0, Vec::new()));
            if let Some(node_id) = node_id {
                entry.1.push(node_id);
            }
        }

        let total_nodes = if packages
            .iter()
            .any(|package| by_id.get(&package.id).is_none_or(|(explicit, _)| !explicit))
        {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM nodes")
                .fetch_one(pool)
                .await?
                .max(0) as usize
        } else {
            0
        };

        for package in packages.iter_mut() {
            let (explicit, node_ids) = by_id.remove(&package.id).unwrap_or((false, Vec::new()));
            package.node_count = if explicit {
                node_ids.len()
            } else {
                total_nodes
            };
            package.node_scope = if explicit { "custom" } else { "all" }.to_string();
            package.node_ids = node_ids;
        }
        fill_forward_servers(pool, packages).await?;
        super::chain_templates::fill_package_templates(pool, packages).await
    }

    /// 批量补齐自助转发服务器白名单；与节点范围分开查，避免 JOIN 放大行数。
    async fn fill_forward_servers(
        pool: &SqlitePool,
        packages: &mut [Package],
    ) -> anyhow::Result<()> {
        if packages.is_empty() {
            return Ok(());
        }
        let mut builder = QueryBuilder::new(
            "SELECT package_id, server_id FROM package_forward_servers
             WHERE package_id IN (",
        );
        let mut separated = builder.separated(", ");
        for package in packages.iter() {
            separated.push_bind(package.id.clone());
        }
        separated.push_unseparated(") ORDER BY package_id ASC, server_id ASC");
        let rows = builder
            .build_query_as::<(String, String)>()
            .fetch_all(pool)
            .await?;
        let mut by_id: HashMap<String, Vec<String>> = HashMap::new();
        for (package_id, server_id) in rows {
            by_id.entry(package_id).or_default().push(server_id);
        }
        for package in packages.iter_mut() {
            package.forward_server_ids = by_id.remove(&package.id).unwrap_or_default();
        }
        Ok(())
    }

    /// 覆盖写套餐的自助转发规则（`forward_limit` + 服务器白名单）。
    ///
    /// 调用方负责先校验 server id 存在；本函数只做写入，返回套餐是否存在。
    /// 与节点范围一样是一次全量替换，`[]` 才是「一台都不给」。
    pub async fn set_forward_rules(
        pool: &SqlitePool,
        package_id: &str,
        forward_limit: i64,
        server_ids: &[String],
    ) -> anyhow::Result<bool> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let res = sqlx::query("UPDATE packages SET forward_limit = ? WHERE id = ?")
            .bind(forward_limit)
            .bind(package_id)
            .execute(&mut *tx)
            .await?;
        if res.rows_affected() == 0 {
            return Ok(false);
        }
        sqlx::query("DELETE FROM package_forward_servers WHERE package_id = ?")
            .bind(package_id)
            .execute(&mut *tx)
            .await?;
        for server_id in server_ids {
            sqlx::query(
                "INSERT INTO package_forward_servers (package_id, server_id) VALUES (?, ?)",
            )
            .bind(package_id)
            .bind(server_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    /// 用户当前生效的自助转发额度与服务器白名单。
    ///
    /// 每次写入都现查，**不缓存**：管理员改套餐后下一条请求立即按新值判定。
    /// 状态判定复用 [`crate::models::package_status_at`]：停用 / 过期 / 用尽
    /// 的套餐都不发条数，也不放行服务器。
    pub async fn forward_allowance(
        pool: &SqlitePool,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<crate::forwards::ForwardAllowance> {
        let rows = sqlx::query_as::<_, (String, i64, Option<i64>, Option<i64>, i64)>(&format!(
            "SELECT p.id, p.forward_limit, up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ? AND {ACTIVE_USER_PACKAGE_SQL}"
        ))
        .bind(user_id)
        .bind(now)
        .fetch_all(pool)
        .await?;

        let mut grants: Vec<(i64, Vec<String>)> = Vec::new();
        for (package_id, forward_limit, expires_at, quota_bytes, used_bytes) in rows {
            if crate::models::package_status_at("active", expires_at, quota_bytes, used_bytes, now)
                != "active"
            {
                continue;
            }
            // 只在确实发放条数时才需要白名单，省一次查询也避免误放行。
            let server_ids: Vec<String> = if forward_limit > 0 {
                sqlx::query_scalar(
                    "SELECT server_id FROM package_forward_servers
                     WHERE package_id = ? ORDER BY server_id ASC",
                )
                .bind(&package_id)
                .fetch_all(pool)
                .await?
            } else {
                Vec::new()
            };
            grants.push((forward_limit, server_ids));
        }
        Ok(crate::forwards::ForwardAllowance::from_grants(&grants))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Package>> {
        let package = sqlx::query_as::<_, Package>(
            "SELECT p.*,
                    (SELECT COUNT(*) FROM user_packages up WHERE up.package_id = p.id) AS user_count
             FROM packages p
             WHERE p.id = ?",
        )
        .bind(id)
        .fetch_optional(pool)
        .await?;
        let Some(package) = package else {
            return Ok(None);
        };
        let mut packages = vec![package];
        fill_scope(pool, &mut packages).await?;
        Ok(packages.pop())
    }

    /// 列表用一次 LEFT JOIN 聚合出引用数，避免前端/后端各来一轮 N+1。
    pub async fn list(pool: &SqlitePool) -> anyhow::Result<Vec<Package>> {
        let mut items = sqlx::query_as::<_, Package>(
            "SELECT p.id, p.name, p.quota_bytes, p.period_days, p.direction, p.node_ratio,
                    p.speed_limit_kbps, p.rule_template_id, p.subscription_template_id,
                    p.forward_limit, p.chain_limit,
                    p.store_visible, p.price_cents, p.store_sort, p.store_note,
                    p.created_at, COUNT(up.id) AS user_count
             FROM packages p
             LEFT JOIN user_packages up ON up.package_id = p.id
             GROUP BY p.id
             ORDER BY p.created_at DESC, p.rowid DESC",
        )
        .fetch_all(pool)
        .await?;
        fill_scope(pool, &mut items).await?;
        Ok(items)
    }

    /// 套餐节点范围的原始状态；用于判断一次更新是否真的改了范围。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct NodeScope {
        /// `false` = 未设范围（可见全部节点）。
        pub explicit: bool,
        /// 升序。
        pub node_ids: Vec<String>,
    }

    /// 读范围快照（`None` = 套餐不存在）。调用方用它和更新后的结果比较，
    /// 只有范围真的变了才触发下发，避免无意义 apply。
    pub async fn node_scope(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<NodeScope>> {
        let rows = sqlx::query_as::<_, (i64, Option<String>)>(
            "SELECT p.node_scope_explicit, pn.node_id
             FROM packages p
             LEFT JOIN package_nodes pn ON pn.package_id = p.id
             WHERE p.id = ?
             ORDER BY pn.node_id ASC",
        )
        .bind(id)
        .fetch_all(pool)
        .await?;
        let Some((explicit, _)) = rows.first() else {
            return Ok(None);
        };
        let explicit = *explicit != 0;
        let mut node_ids = Vec::new();
        for (_, node_id) in rows {
            if let Some(node_id) = node_id {
                node_ids.push(node_id);
            }
        }
        Ok(Some(NodeScope { explicit, node_ids }))
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdatePackage,
    ) -> anyhow::Result<Option<Package>> {
        let quota_set = input.quota_bytes.is_set();
        let quota = input.quota_bytes.value();
        let period_set = input.period_days.is_set();
        let period = input.period_days.value();
        let speed_limit_set = input.speed_limit_kbps.is_set();
        let speed_limit = input.speed_limit_kbps.value();
        let rule_set = input.rule_template_id.is_set();
        let rule = input.rule_template_id.value();
        let sub_set = input.subscription_template_id.is_set();
        let sub = input.subscription_template_id.value();
        // Missing = 不动；Null = 恢复全部（explicit=0，清行）；Value = 显式范围（explicit=1）。
        let (scope_set, scope_explicit) = match &input.node_ids {
            Patch::Missing => (false, 0),
            Patch::Null => (true, 0),
            Patch::Value(_) => (true, 1),
        };
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let res = sqlx::query(
            "UPDATE packages SET
                name = COALESCE(?, name),
                quota_bytes = CASE WHEN ? THEN ? ELSE quota_bytes END,
                period_days = CASE WHEN ? THEN ? ELSE period_days END,
                direction = COALESCE(?, direction),
                node_ratio = COALESCE(?, node_ratio),
                speed_limit_kbps = CASE WHEN ? THEN ? ELSE speed_limit_kbps END,
                rule_template_id = CASE WHEN ? THEN ? ELSE rule_template_id END,
                subscription_template_id = CASE WHEN ? THEN ? ELSE subscription_template_id END,
                node_scope_explicit = CASE WHEN ? THEN ? ELSE node_scope_explicit END
             WHERE id = ?",
        )
        .bind(input.name)
        .bind(quota_set)
        .bind(quota)
        .bind(period_set)
        .bind(period)
        .bind(input.direction)
        .bind(input.node_ratio)
        .bind(speed_limit_set)
        .bind(speed_limit)
        .bind(rule_set)
        .bind(rule)
        .bind(sub_set)
        .bind(sub)
        .bind(scope_set)
        .bind(scope_explicit)
        .bind(id)
        .execute(&mut *tx)
        .await?;

        if res.rows_affected() == 0 {
            return Ok(None);
        }
        match &input.node_ids {
            Patch::Missing => {}
            Patch::Null => {
                sqlx::query("DELETE FROM package_nodes WHERE package_id = ?")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
            Patch::Value(node_ids) => insert_scope(&mut tx, id, node_ids).await?,
        }
        tx.commit().await?;
        find_by_id(pool, id).await
    }

    /// 商店上架字段的完整替换（迁移 0076）。
    ///
    /// 单独成一个更新入口而不是塞进 [`UpdatePackage`]：上架状态与价格是一组
    /// 必须同时成立的字段，接口层也把 PATCH 设计成一次提交四个值。
    #[derive(Debug, Clone)]
    pub struct StoreUpdate {
        pub store_visible: bool,
        pub price_cents: Option<i64>,
        pub store_sort: i64,
        pub store_note: Option<String>,
    }

    /// 覆写商店字段；返回 `None` = 套餐不存在。
    ///
    /// 价格 > 0 与币种（恒 CNY）由接口层校验；这里不再重复业务判断，避免
    /// 维护两份规则。SQL 的 CHECK 只兜住币种/状态这类结构性不变量。
    pub async fn set_store(
        pool: &SqlitePool,
        id: &str,
        input: StoreUpdate,
    ) -> anyhow::Result<Option<Package>> {
        let res = sqlx::query(
            "UPDATE packages SET
                store_visible = ?,
                price_cents = ?,
                store_sort = ?,
                store_note = ?
             WHERE id = ?",
        )
        .bind(input.store_visible)
        .bind(input.price_cents)
        .bind(input.store_sort)
        .bind(input.store_note)
        .bind(id)
        .execute(pool)
        .await?;
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        find_by_id(pool, id).await
    }

    /// 用户商店列表：只返回已上架且价格为正的套餐。
    ///
    /// 排序契约：`store_sort DESC, price_cents ASC`；同排序同价格时再用
    /// `created_at DESC, rowid DESC` 兜底，保证分页/快照结果稳定。
    pub async fn list_store(pool: &SqlitePool) -> anyhow::Result<Vec<StorePackage>> {
        Ok(sqlx::query_as::<_, StorePackage>(
            "SELECT id, name, price_cents, period_days, quota_bytes,
                    speed_limit_kbps, forward_limit, chain_limit, store_note
             FROM packages
             WHERE store_visible = 1 AND price_cents IS NOT NULL AND price_cents > 0
             ORDER BY store_sort DESC, price_cents ASC, created_at DESC, rowid DESC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 仍被多少张套餐实例引用；删除前用它给出业务错误而不是外键报错。
    pub async fn count_references(pool: &SqlitePool, id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM user_packages WHERE package_id = ?")
                .bind(id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 返回是否真的删掉了一行。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM packages WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }
}

pub mod user_packages {
    use std::collections::HashMap;

    use sqlx::QueryBuilder;

    use super::*;

    pub struct NewUserPackage {
        pub package_id: String,
        pub quota_override: Option<i64>,
        pub expires_at: Option<i64>,
        pub reset_day: Option<i64>,
    }

    #[derive(Debug, Default)]
    pub struct UpdateUserPackage {
        pub expires_at: Patch<i64>,
        pub quota_override: Patch<i64>,
        pub reset_day: Patch<i64>,
        pub status: Option<String>,
    }

    /// 实例创建时把套餐模板的计费方向/倍率冻结进来，之后改模板不影响已售出的卡。
    pub async fn create(
        pool: &SqlitePool,
        user_id: &str,
        input: NewUserPackage,
        package: &Package,
    ) -> anyhow::Result<UserPackageView> {
        let id = Uuid::new_v4().to_string();
        let mut conn = pool.acquire().await?;
        insert_instance(
            &mut conn,
            &id,
            user_id,
            &input,
            &package.direction,
            package.node_ratio,
        )
        .await?;
        drop(conn);
        find_view_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("套餐实例创建后读取失败"))
    }

    /// 在给定连接/事务上插入一张套餐实例。
    ///
    /// 抽出来是为了让「兑换码兑换」「订单 fulfill」能在自己的 `BEGIN IMMEDIATE`
    /// 事务里复用同一段 INSERT：实例创建、订单状态、兑换码标记必须原子提交。
    /// 调用方负责生成 id、计算 `expires_at` 并保证套餐存在。
    pub(crate) async fn insert_instance(
        conn: &mut sqlx::SqliteConnection,
        id: &str,
        user_id: &str,
        input: &NewUserPackage,
        direction: &str,
        node_ratio: f64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO user_packages
                (id, user_id, package_id, quota_override, used_bytes, direction, node_ratio,
                 expires_at, reset_day, status, created_at)
             VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'active', ?)",
        )
        .bind(id)
        .bind(user_id)
        .bind(&input.package_id)
        .bind(input.quota_override)
        .bind(direction)
        .bind(node_ratio)
        .bind(input.expires_at)
        .bind(input.reset_day)
        .bind(now())
        .execute(conn)
        .await?;
        Ok(())
    }

    /// 视图查询的公共列：原样带出 `quota_override`，同时给出生效额度与原始状态。
    const VIEW_COLUMNS: &str = "up.id, up.user_id, up.package_id, p.name AS package_name,
         up.quota_override,
         COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
         up.used_bytes, up.expires_at, up.reset_day,
         up.status AS raw_status,
         up.direction, up.node_ratio, p.speed_limit_kbps";

    pub async fn find_view_by_id(
        pool: &SqlitePool,
        id: &str,
    ) -> anyhow::Result<Option<UserPackageView>> {
        let now = super::now();
        Ok(sqlx::query_as::<_, UserPackageView>(&format!(
            "SELECT {VIEW_COLUMNS}
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.id = ?"
        ))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .map(|view| view.resolve_status(now)))
    }

    pub async fn list_views_by_user(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<Vec<UserPackageView>> {
        let mut conn = pool.acquire().await?;
        list_views_by_user_in(&mut conn, user_id).await
    }

    /// [`list_views_by_user`] 的事务内版本：流量上报在同一个写事务里连续处理
    /// 多条 delta 时必须看见前面 delta 已写入的 `used_bytes`，否则瀑布分配会
    /// 基于旧快照重复分配。
    pub async fn list_views_by_user_in(
        conn: &mut sqlx::SqliteConnection,
        user_id: &str,
    ) -> anyhow::Result<Vec<UserPackageView>> {
        let now = super::now();
        let rows = sqlx::query_as::<_, UserPackageView>(&format!(
            "SELECT {VIEW_COLUMNS}
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ?
             ORDER BY up.created_at ASC, up.rowid ASC"
        ))
        .bind(user_id)
        .fetch_all(&mut *conn)
        .await?;
        Ok(rows
            .into_iter()
            .map(|view| view.resolve_status(now))
            .collect())
    }

    /// 每个用户「当前套餐」的规则模板绑定。
    ///
    /// 当前套餐 = 最近一次绑定的、未过期的实例；多个实例按创建时间取最新一条
    /// （同秒创建时用 rowid 兜底）。当前实例没有绑定（或绑定列被 SET NULL）时
    /// 不返回该用户，调用方按「未绑定套餐」继续回落到全局默认。
    pub async fn current_rule_template_ids(
        pool: &SqlitePool,
        user_ids: &[String],
    ) -> anyhow::Result<HashMap<String, String>> {
        if user_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let now = super::now();
        let mut builder = QueryBuilder::new(
            "SELECT user_id, rule_template_id FROM (
                SELECT up.user_id AS user_id,
                       p.rule_template_id AS rule_template_id,
                       ROW_NUMBER() OVER (
                           PARTITION BY up.user_id
                           ORDER BY up.created_at DESC, up.rowid DESC
                       ) AS rn
                FROM user_packages up
                JOIN packages p ON p.id = up.package_id
                WHERE up.status = 'active'
                  AND (up.expires_at IS NULL OR up.expires_at > ",
        );
        builder.push_bind(now);
        builder.push(") AND up.user_id IN (");
        let mut separated = builder.separated(", ");
        for user_id in user_ids {
            separated.push_bind(user_id.clone());
        }
        separated.push_unseparated(")) WHERE rn = 1 AND rule_template_id IS NOT NULL");
        let rows = builder
            .build_query_as::<(String, String)>()
            .fetch_all(pool)
            .await?;
        Ok(rows.into_iter().collect())
    }

    /// 每个用户「最近一个绑定了订阅模板的生效套餐」的绑定。
    ///
    /// 与规则模板不同：规则模板取「当前套餐」再看它有没有绑定；订阅模板直接在所有
    /// 生效实例里找 `subscription_template_id` 非空的最新一条。理由是用户可能同时持有
    /// 新旧两张卡，新卡没配模板、旧卡配了——模板是「分组长相」，沿用旧卡上明确配置过的
    /// 那套比突然回落硬编码更符合预期。同一时刻只返回一条，避免结果依赖套餐顺序。
    pub async fn current_subscription_template_ids(
        pool: &SqlitePool,
        user_ids: &[String],
    ) -> anyhow::Result<HashMap<String, String>> {
        if user_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let now = super::now();
        let mut builder = QueryBuilder::new(
            "SELECT user_id, subscription_template_id FROM (
                SELECT up.user_id AS user_id,
                       p.subscription_template_id AS subscription_template_id,
                       ROW_NUMBER() OVER (
                           PARTITION BY up.user_id
                           ORDER BY up.created_at DESC, up.rowid DESC
                       ) AS rn
                FROM user_packages up
                JOIN packages p ON p.id = up.package_id
                WHERE up.status = 'active'
                  AND (up.expires_at IS NULL OR up.expires_at > ",
        );
        builder.push_bind(now);
        builder.push(") AND p.subscription_template_id IS NOT NULL AND up.user_id IN (");
        let mut separated = builder.separated(", ");
        for user_id in user_ids {
            separated.push_bind(user_id.clone());
        }
        separated.push_unseparated(")) WHERE rn = 1");
        let rows = builder
            .build_query_as::<(String, String)>()
            .fetch_all(pool)
            .await?;
        Ok(rows.into_iter().collect())
    }

    /// 一次查询取出一页用户的所有套餐实例，再按 user_id 分组（避免 N+1）。
    pub async fn group_views_by_users(
        pool: &SqlitePool,
        user_ids: &[String],
    ) -> anyhow::Result<HashMap<String, Vec<UserPackageView>>> {
        let mut grouped: HashMap<String, Vec<UserPackageView>> = HashMap::new();
        if user_ids.is_empty() {
            return Ok(grouped);
        }

        let mut builder = QueryBuilder::new(format!(
            "SELECT {VIEW_COLUMNS}
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id IN ("
        ));
        let mut separated = builder.separated(", ");
        for user_id in user_ids {
            separated.push_bind(user_id.clone());
        }
        separated.push_unseparated(") ORDER BY up.created_at ASC, up.rowid ASC");

        let now = super::now();
        let rows = builder
            .build_query_as::<UserPackageView>()
            .fetch_all(pool)
            .await?;
        for row in rows {
            let row = row.resolve_status(now);
            grouped.entry(row.user_id.clone()).or_default().push(row);
        }
        Ok(grouped)
    }

    pub async fn update(
        pool: &SqlitePool,
        id: &str,
        input: UpdateUserPackage,
    ) -> anyhow::Result<Option<UserPackageView>> {
        update_at(pool, id, input, now()).await
    }

    /// [`update`] 的显式时刻版本：测试用它把「修改 `reset_day`」「到期扫描」
    /// 放在同一时间轴上，生产路径统一走 [`update`]。
    ///
    /// 修改 `reset_day` 与同步 `last_reset_at` 水位在同一个 `BEGIN IMMEDIATE`
    /// 事务里完成：补跑扫描看到的要么是旧重置日 + 旧水位，要么是新重置日 +
    /// 新水位，不会出现「新重置日已经生效、水位还是旧的」而立即补清用量。
    pub async fn update_at(
        pool: &SqlitePool,
        id: &str,
        input: UpdateUserPackage,
        now: i64,
    ) -> anyhow::Result<Option<UserPackageView>> {
        let expires_set = input.expires_at.is_set();
        let expires = input.expires_at.value();
        let quota_set = input.quota_override.is_set();
        let quota = input.quota_override.value();
        let reset_set = input.reset_day.is_set();
        let reset = input.reset_day.value();
        let mut tx = WriteTx::begin(pool).await?;

        let watermark = if reset_set {
            let current: Option<(Option<i64>, Option<i64>)> =
                sqlx::query_as("SELECT reset_day, last_reset_at FROM user_packages WHERE id = ?")
                    .bind(id)
                    .fetch_optional(&mut *tx.conn())
                    .await?;
            current.and_then(|(previous_reset_day, last_reset_at)| {
                crate::reset::reset_day_change_watermark(
                    previous_reset_day,
                    reset,
                    last_reset_at,
                    now,
                )
            })
        } else {
            None
        };

        let res = sqlx::query(
            "UPDATE user_packages SET
                expires_at = CASE WHEN ? THEN ? ELSE expires_at END,
                quota_override = CASE WHEN ? THEN ? ELSE quota_override END,
                reset_day = CASE WHEN ? THEN ? ELSE reset_day END,
                last_reset_at = CASE WHEN ? THEN ? ELSE last_reset_at END,
                status = COALESCE(?, status)
             WHERE id = ?",
        )
        .bind(expires_set)
        .bind(expires)
        .bind(quota_set)
        .bind(quota)
        .bind(reset_set)
        .bind(reset)
        .bind(watermark.is_some())
        .bind(watermark.unwrap_or(0))
        .bind(input.status)
        .bind(id)
        .execute(&mut *tx.conn())
        .await?;

        if res.rows_affected() == 0 {
            tx.commit().await?;
            return Ok(None);
        }
        tx.commit().await?;
        find_view_by_id(pool, id).await
    }

    /// 批量续期所有**已过期**的实例，返回实际改动的行数。
    ///
    /// 到期时间统一按 `now + days×86400` 计算：基准是「现在」，不是原到期
    /// 时间（`expires_at + days×86400` 会让过期很久的卡仍然过期）。
    ///
    /// 并发保证：条件 `expires_at <= now` 在写入时重新求值，单条 `UPDATE`
    /// 在 SQLite 里是原子的；再加 `BEGIN IMMEDIATE` 提前拿写锁，第二个请求
    /// 会等第一个提交后再读，看到的是已经顺延的新值，因此同一实例只会顺延
    /// 一次，而不是把两次请求的天数叠加。
    pub async fn batch_renew_expired(
        pool: &SqlitePool,
        days: i64,
        now: i64,
    ) -> anyhow::Result<u64> {
        let extension = days.max(0).saturating_mul(crate::time::SECONDS_PER_DAY);
        let new_expires_at = now.saturating_add(extension);

        let mut conn = pool.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let updated = match sqlx::query(
            "UPDATE user_packages
             SET expires_at = ?
             WHERE status = 'active'
               AND expires_at IS NOT NULL
               AND expires_at <= ?",
        )
        .bind(new_expires_at)
        .bind(now)
        .execute(&mut *conn)
        .await
        {
            Ok(result) => result.rows_affected(),
            Err(error) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                return Err(error.into());
            }
        };
        if let Err(error) = sqlx::query("COMMIT").execute(&mut *conn).await {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            return Err(error.into());
        }
        Ok(updated)
    }

    /// 流量采集落库后更新实例用量；`exhausted` 判定与订阅授权都依赖它。
    pub async fn set_used_bytes(
        pool: &SqlitePool,
        id: &str,
        used_bytes: i64,
    ) -> anyhow::Result<bool> {
        let res = sqlx::query("UPDATE user_packages SET used_bytes = ? WHERE id = ?")
            .bind(used_bytes.max(0))
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 瀑布扣费用：按创建顺序列出用户所有**有效**实例（`active` 且未过期）。
    ///
    /// 过期卡即使库里仍是 `active` 也不参与扣费 / 余额，避免它继续消耗用户
    /// 的额度；`now` 由调用方传入，保证同一轮扣费使用同一个时刻。
    /// `quota_bytes` 是生效额度（实例覆写优先，其次模板兜底）；`0`/NULL 由
    /// [`crate::metering::BillableInstance::remaining`] 解释为不限。
    pub async fn list_billable(
        pool: &SqlitePool,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<Vec<crate::metering::BillableInstance>> {
        let mut conn = pool.acquire().await?;
        list_billable_in(&mut conn, user_id, now).await
    }

    /// [`list_billable`] 的事务内版本。流量上报必须与后续扣费在同一个连接上
    /// 读，才能看到同报告里前一条 delta 刚写入的实例用量。
    pub async fn list_billable_in(
        conn: &mut sqlx::SqliteConnection,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<Vec<crate::metering::BillableInstance>> {
        #[derive(sqlx::FromRow)]
        struct BillableRow {
            id: String,
            used_bytes: i64,
            quota_bytes: Option<i64>,
            direction: String,
            node_ratio: f64,
        }

        let rows = sqlx::query_as::<_, BillableRow>(&format!(
            "SELECT up.id, up.used_bytes,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.direction, up.node_ratio
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ? AND {ACTIVE_USER_PACKAGE_SQL}
             ORDER BY up.created_at ASC, up.rowid ASC"
        ))
        .bind(user_id)
        .bind(now)
        .fetch_all(&mut *conn)
        .await?;

        Ok(rows
            .into_iter()
            .map(|row| crate::metering::BillableInstance {
                id: row.id,
                used_bytes: row.used_bytes,
                quota_bytes: row.quota_bytes,
                direction: row.direction,
                node_ratio: row.node_ratio,
            })
            .collect())
    }

    /// 瀑布分配后按增量累加，避免覆盖同报告里多张实例的连续扣费。
    pub async fn add_used_bytes(pool: &SqlitePool, id: &str, delta: i64) -> anyhow::Result<bool> {
        let mut conn = pool.acquire().await?;
        add_used_bytes_in(&mut conn, id, delta).await
    }

    /// [`add_used_bytes`] 的事务内版本；与流量去重记录、日账本、用户总量同事务。
    pub async fn add_used_bytes_in(
        conn: &mut sqlx::SqliteConnection,
        id: &str,
        delta: i64,
    ) -> anyhow::Result<bool> {
        let res = sqlx::query("UPDATE user_packages SET used_bytes = used_bytes + ? WHERE id = ?")
            .bind(delta.max(0))
            .bind(id)
            .execute(&mut *conn)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 日重置候选：`reset_day` 命中今天、且今天还没重置过的 active 实例。
    ///
    /// `reset_days` 是「今天该触发的 reset_day 集合」——29/30/31 在小月会压到
    /// 当月最后一天，所以月末最后一天可能同时命中多个值；这段日历换算留在
    /// 领域层（[`crate::reset`]），这里只按集合过滤。
    ///
    /// 「今天还没重置过」= `last_reset_at` 为空，或落在今天（UTC+8）之外。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct ResetCandidate {
        pub id: String,
        pub user_id: String,
    }

    pub async fn list_reset_candidates(
        pool: &SqlitePool,
        reset_days: &[i64],
        now: i64,
        day_start: i64,
        day_end: i64,
    ) -> anyhow::Result<Vec<ResetCandidate>> {
        if reset_days.is_empty() {
            return Ok(Vec::new());
        }

        // 过期卡不参与重置：否则「过期卡 + 新卡」并存时，过期卡的用量会被
        // 每月清零，继续占用用户总额度，看起来像余额还能用。
        let mut builder = QueryBuilder::new(
            "SELECT up.id, up.user_id FROM user_packages up
             WHERE up.status = 'active'
               AND (up.expires_at IS NULL OR up.expires_at > ",
        );
        // 与 ACTIVE_USER_PACKAGE_SQL 同一口径；QueryBuilder 的占位符必须由
        // `push_bind` 追加，不能把带 `?` 的常量拼进初始 SQL。
        builder.push_bind(now);
        builder.push(") AND up.reset_day IN (");
        {
            let mut separated = builder.separated(", ");
            for day in reset_days {
                separated.push_bind(*day);
            }
        }
        builder
            .push(") AND (up.last_reset_at IS NULL OR up.last_reset_at < ")
            .push_bind(day_start)
            .push(" OR up.last_reset_at >= ")
            .push_bind(day_end)
            .push(") ORDER BY up.created_at ASC, up.rowid ASC");

        Ok(builder
            .build_query_as::<ResetCandidate>()
            .fetch_all(pool)
            .await?)
    }

    /// 当前仍有 active 实例的 `reset_day` 去重集合（只含 1–31）。
    ///
    /// 启动补跑按每个 `reset_day` 计算「最近一次应触发日」；不在这里做日历换算，
    /// 日历口径统一留在 [`crate::reset`]。
    pub async fn distinct_reset_days(pool: &SqlitePool) -> anyhow::Result<Vec<i64>> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT reset_day FROM user_packages
             WHERE status = 'active' AND reset_day BETWEEN 1 AND 31
             ORDER BY reset_day ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 补跑候选：`reset_day` 对应的最近一次重置日已经过去，且该实例的水位仍
    /// 早于那个重置日。
    ///
    /// * `last_reset_at < due_start` 才算错过；水位落在 due 当天或之后都说明
    ///   这一轮已经处理过（或已被后续重置覆盖）；
    /// * `last_reset_at` 为空时要求实例在 due 日之前就已创建，避免把重置日之后
    ///   才绑定的新卡当成「错过」而立刻清零；
    /// * 过期卡与常规重置同一口径，不参与。
    pub async fn list_missed_reset_candidates(
        pool: &SqlitePool,
        reset_day: i64,
        now: i64,
        due_start: i64,
    ) -> anyhow::Result<Vec<ResetCandidate>> {
        Ok(sqlx::query_as::<_, ResetCandidate>(
            "SELECT up.id, up.user_id FROM user_packages up
             WHERE up.status = 'active'
               AND (up.expires_at IS NULL OR up.expires_at > ?)
               AND up.reset_day = ?
               AND (up.last_reset_at IS NULL OR up.last_reset_at < ?)
               AND (up.last_reset_at IS NOT NULL OR up.created_at < ?)
             ORDER BY up.created_at ASC, up.rowid ASC",
        )
        .bind(now)
        .bind(reset_day)
        .bind(due_start)
        .bind(due_start)
        .fetch_all(pool)
        .await?)
    }

    /// 对候选实例执行日重置：清零、写 `last_reset_at`、从用户总量饱和扣减。
    ///
    /// 返回 `(实际重置的实例数, 扣减的总字节数)`。整批在一个事务里完成；
    /// `UPDATE` 里重复带上「本轮还没重置」的条件，所以即使两个调度器/测试同时
    /// 调用，同一轮也只有一次能清零（`rows_affected == 0` 的会被跳过）。
    pub async fn apply_daily_reset(
        pool: &SqlitePool,
        candidates: &[ResetCandidate],
        now: i64,
        day_start: i64,
        day_end: i64,
    ) -> anyhow::Result<(i64, i64)> {
        apply_reset(pool, candidates, now, day_start, Some(day_end)).await
    }

    /// 补跑一次「最近一次已错过的重置日」。
    ///
    /// 与 [`apply_daily_reset`] 复用同一段事务逻辑，只是水位的判定区间不同：
    /// 补跑只关心「水位是否早于错过的重置日」，因此不把 due 日之后的水位重新
    /// 当成「今天还没重置」。条件 UPDATE + 事务保证重复启动不会二次扣减。
    pub async fn apply_missed_reset(
        pool: &SqlitePool,
        candidates: &[ResetCandidate],
        now: i64,
        due_start: i64,
    ) -> anyhow::Result<(i64, i64)> {
        apply_reset(pool, candidates, now, due_start, None).await
    }

    /// 重置事务的公共实现。
    ///
    /// `day_end = Some(end)` 是常规日重置的「当天窗口」；
    /// `day_end = None` 是补跑的「水位早于 due_start」判定。
    async fn apply_reset(
        pool: &SqlitePool,
        candidates: &[ResetCandidate],
        now: i64,
        day_start: i64,
        day_end: Option<i64>,
    ) -> anyhow::Result<(i64, i64)> {
        let guard = match day_end {
            Some(_) => {
                "(up.last_reset_at IS NULL OR up.last_reset_at < ? OR up.last_reset_at >= ?)"
            }
            None => "(up.last_reset_at IS NULL OR up.last_reset_at < ?)",
        };
        let select_sql = format!(
            "SELECT up.used_bytes FROM user_packages up
             WHERE up.id = ? AND {ACTIVE_USER_PACKAGE_SQL} AND {guard}"
        );
        let update_sql = format!(
            "UPDATE user_packages AS up SET used_bytes = 0, last_reset_at = ?
             WHERE up.id = ? AND {ACTIVE_USER_PACKAGE_SQL} AND {guard}"
        );

        let mut tx = pool.begin().await?;
        let mut instances = 0i64;
        let mut deducted_bytes = 0i64;

        for candidate in candidates {
            // 事务内重读旧用量：扣减的必须是这次真正清零的那部分。
            let mut select = sqlx::query_scalar::<_, i64>(&select_sql)
                .bind(&candidate.id)
                .bind(now)
                .bind(day_start);
            if let Some(day_end) = day_end {
                select = select.bind(day_end);
            }
            let Some(used) = select.fetch_optional(&mut *tx).await? else {
                continue;
            };

            let mut reset = sqlx::query(&update_sql)
                .bind(now)
                .bind(&candidate.id)
                .bind(now)
                .bind(day_start);
            if let Some(day_end) = day_end {
                reset = reset.bind(day_end);
            }
            if reset.execute(&mut *tx).await?.rows_affected() == 0 {
                continue;
            }

            let deduction = used.max(0);
            if deduction > 0 {
                // MAX(..., 0) 就是 saturating_sub：用户总量不够扣时只扣到 0，不出负数。
                sqlx::query(
                    "UPDATE users SET used_bytes = MAX(used_bytes - ?, 0), updated_at = ?
                     WHERE id = ?",
                )
                .bind(deduction)
                .bind(now)
                .bind(&candidate.user_id)
                .execute(&mut *tx)
                .await?;
            }

            instances += 1;
            deducted_bytes = deducted_bytes.saturating_add(deduction);
        }

        tx.commit().await?;
        Ok((instances, deducted_bytes))
    }

    /// 读取实例的重置水位（测试与运维排查用）。
    pub async fn last_reset_at(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<i64>> {
        let row: Option<Option<i64>> =
            sqlx::query_scalar("SELECT last_reset_at FROM user_packages WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?;
        Ok(row.flatten())
    }

    /// 返回是否真的删掉了一行。
    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM user_packages WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    /// 一个即将到期的套餐实例（续费提醒扫描用）。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct ExpiringInstance {
        pub instance_id: String,
        pub user_id: String,
        pub package_id: String,
        pub package_name: String,
        pub expires_at: i64,
    }

    /// 扫描 `(now, until]` 内到期、且用户与实例都启用的套餐实例。
    ///
    /// 只做「候选」：7/3/1 天阈值与去重由调用方（领域层纯函数 + outbox 唯一键）
    /// 决定。`expires_at > now` 排除已过期实例——过期后再提醒没有意义，而且
    /// 断流事件已经覆盖了「已不可用」。没有 `expires_at` 的实例永不到期，不参与。
    pub async fn list_expiring(
        pool: &SqlitePool,
        now: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ExpiringInstance>> {
        Ok(sqlx::query_as::<_, ExpiringInstance>(
            "SELECT up.id AS instance_id, up.user_id, up.package_id,
                    p.name AS package_name, up.expires_at
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             JOIN users u ON u.id = up.user_id
             WHERE up.status = 'active'
               AND u.status = 'active'
               AND up.expires_at IS NOT NULL
               AND up.expires_at > ?
               AND up.expires_at <= ?
             ORDER BY up.expires_at ASC, up.id ASC",
        )
        .bind(now)
        .bind(until)
        .fetch_all(pool)
        .await?)
    }
}

/// 自助商店：订单与兑换码（迁移 0076，契约见 `docs/STORE.md`）。
///
/// 状态机为 `pending -> paid -> fulfilled` 与用户自助取消的
/// `pending -> cancelled`；`mark_paid` 只接受 pending，`fulfill` 只接受 paid，
/// 但 fulfilled 重复调用会**幂等**返回既有实例，取消已 cancelled 的订单也
/// **幂等**返回当前订单（`already_cancelled`）。`cancelled` 是终态。
///
/// 并发不变量全部靠 `BEGIN IMMEDIATE` + 条件 UPDATE 实现：
///
/// * 同一用户同一套餐最多一条 pending（另有部分唯一索引兜底）；取消后该
///   索引不再命中，用户可以对同套餐重新下单；
/// * 兑换码 `UPDATE ... WHERE used_at IS NULL` 保证一个码只成功一次；
/// * fulfill 的实例创建、订单状态与 `assigned_package_instance_id` 同一事务提交，
///   重复调用不会开出第二张卡。
pub mod store {
    use super::*;

    pub const ORDER_STATUSES: [&str; 4] = ["pending", "paid", "fulfilled", "cancelled"];

    /// 下单结果：`Duplicate` 时把已有 pending 订单带回给接口层，用于 409 响应。
    #[derive(Debug)]
    pub enum CreateOrderOutcome {
        Created(Order),
        Duplicate(Order),
    }

    #[derive(Debug)]
    pub enum MarkPaidOutcome {
        Paid(Order),
        NotFound,
        /// 订单存在但当前状态不是 pending。
        Conflict(Order),
    }

    /// 用户自助取消：只有 pending 能迁移到 cancelled；已 cancelled 幂等返回
    /// 当前订单；paid / fulfilled 返回 `Conflict`；不存在或不属于本人统一
    /// 返回 `NotFound`（不泄露别人的订单是否存在）。
    #[derive(Debug)]
    pub enum CancelOrderOutcome {
        Cancelled(Order),
        AlreadyCancelled(Order),
        NotFound,
        Conflict(Order),
    }

    #[derive(Debug)]
    pub enum FulfillOutcome {
        Fulfilled {
            order: Order,
            package_instance_id: String,
        },
        /// 已 fulfilled：直接复用 `assigned_package_instance_id`。
        AlreadyFulfilled {
            order: Order,
            package_instance_id: String,
        },
        NotFound,
        /// 订单不是 paid（pending / cancelled），或者 fulfilled 却缺实例 id。
        Conflict(Order),
        /// 订单引用的套餐已被删除，无法开通。
        MissingPackage(Order),
    }

    /// 兑换结果。`Invalid` 的 reason 只用于服务端日志，响应一律同一个错误码，
    /// 避免把「不存在 / 已用 / 过期」暴露给枚举者。
    #[derive(Debug)]
    pub enum RedeemOutcome {
        Redeemed(Redeemed),
        Invalid(&'static str),
    }

    #[derive(Debug, Clone)]
    pub struct Redeemed {
        pub package_instance_id: String,
        pub package_name: String,
        pub expires_at: Option<i64>,
        pub period_days: Option<i64>,
        /// 用户兑换前已有可用套餐 → 新实例与旧的并存（用量按瀑布扣减）。
        pub stacked: bool,
    }

    pub async fn find_order(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Order>> {
        Ok(
            sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 管理端订单列表；`status = None` 返回全部。
    pub async fn list_orders(
        pool: &SqlitePool,
        status: Option<&str>,
    ) -> anyhow::Result<Vec<Order>> {
        match status {
            Some(status) => Ok(sqlx::query_as::<_, Order>(
                "SELECT * FROM orders WHERE status = ?
                 ORDER BY created_at DESC, rowid DESC",
            )
            .bind(status)
            .fetch_all(pool)
            .await?),
            None => Ok(sqlx::query_as::<_, Order>(
                "SELECT * FROM orders ORDER BY created_at DESC, rowid DESC",
            )
            .fetch_all(pool)
            .await?),
        }
    }

    /// 用户自己的全部订单（含 pending / fulfilled / cancelled），倒序。
    pub async fn list_orders_by_user(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<Vec<Order>> {
        Ok(sqlx::query_as::<_, Order>(
            "SELECT * FROM orders WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?)
    }

    pub async fn list_pending_orders_by_user(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<Vec<Order>> {
        Ok(sqlx::query_as::<_, Order>(
            "SELECT * FROM orders WHERE user_id = ? AND status = 'pending'
             ORDER BY created_at DESC, rowid DESC",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?)
    }

    /// 用户「当前持有」的套餐模板 id：原始状态 active 且未过期。
    ///
    /// 已用尽（quota exhausted）的实例仍算持有，因此这里不按用量过滤；是否
    /// 可用由套餐视图的 `status` 另行计算。结果去重并升序，便于前端做集合比较。
    pub async fn current_package_ids(
        pool: &SqlitePool,
        user_id: &str,
        now: i64,
    ) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT package_id FROM user_packages
             WHERE user_id = ? AND status = 'active'
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY package_id ASC",
        )
        .bind(user_id)
        .bind(now)
        .fetch_all(pool)
        .await?)
    }

    /// 创建 pending 订单；同一用户同一套餐已经 pending 时返回 `Duplicate`。
    ///
    /// 价格与套餐名由调用方从服务端数据读出后传入，客户端无法指定金额。
    /// 事务内先查后插，另外迁移里的部分唯一索引做最后一道保险。
    pub async fn create_pending_order(
        pool: &SqlitePool,
        user_id: &str,
        package_id: &str,
        package_name_snapshot: &str,
        amount_cents: i64,
        note: Option<&str>,
    ) -> anyhow::Result<CreateOrderOutcome> {
        anyhow::ensure!(amount_cents > 0, "订单金额必须为正");
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(existing) = sqlx::query_as::<_, Order>(
            "SELECT * FROM orders
             WHERE user_id = ? AND package_id = ? AND status = 'pending'
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .bind(user_id)
        .bind(package_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            return Ok(CreateOrderOutcome::Duplicate(existing));
        }

        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders
                (id, user_id, package_id, package_name_snapshot, amount_cents, currency,
                 status, note, provider, created_at)
             VALUES (?, ?, ?, ?, ?, 'CNY', 'pending', ?, 'manual', ?)",
        )
        .bind(&id)
        .bind(user_id)
        .bind(package_id)
        .bind(package_name_snapshot)
        .bind(amount_cents)
        .bind(note)
        .bind(now())
        .execute(&mut *tx)
        .await?;

        let order = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(CreateOrderOutcome::Created(order))
    }

    /// pending → paid。不是 pending（含已 paid）一律返回 `Conflict`。
    pub async fn mark_paid(
        pool: &SqlitePool,
        id: &str,
        at: i64,
    ) -> anyhow::Result<MarkPaidOutcome> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(order) = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            return Ok(MarkPaidOutcome::NotFound);
        };
        if order.status != "pending" {
            return Ok(MarkPaidOutcome::Conflict(order));
        }
        sqlx::query(
            "UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending'",
        )
        .bind(at)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        let updated = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(MarkPaidOutcome::Paid(updated))
    }

    /// 用户自助取消：pending → cancelled，写入 `cancelled_at`。
    ///
    /// 归属校验在事务内完成：订单不存在或 `user_id` 不匹配都返回 `NotFound`，
    /// 接口层统一 404，避免用状态码探测别人的订单。已 cancelled 的订单直接
    /// 返回 `AlreadyCancelled`（不重复写 `cancelled_at`、不重复审计），使重复
    /// 取消成为幂等操作；paid / fulfilled 返回 `Conflict`。
    pub async fn cancel_order_by_user(
        pool: &SqlitePool,
        id: &str,
        user_id: &str,
        at: i64,
    ) -> anyhow::Result<CancelOrderOutcome> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(order) = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            return Ok(CancelOrderOutcome::NotFound);
        };
        if order.user_id != user_id {
            return Ok(CancelOrderOutcome::NotFound);
        }
        match order.status.as_str() {
            "pending" => {}
            "cancelled" => return Ok(CancelOrderOutcome::AlreadyCancelled(order)),
            _ => return Ok(CancelOrderOutcome::Conflict(order)),
        }
        let updated_rows = sqlx::query(
            "UPDATE orders SET status = 'cancelled', cancelled_at = ?
             WHERE id = ? AND user_id = ? AND status = 'pending'",
        )
        .bind(at)
        .bind(id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        if updated_rows.rows_affected() != 1 {
            anyhow::bail!("订单取消状态更新失败：{id}");
        }
        let updated = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(CancelOrderOutcome::Cancelled(updated))
    }

    /// 管理端取消：`pending -> cancelled`，与用户自助取消共用状态机语义。
    ///
    /// 不校验归属（管理端能看到全部订单）；已 cancelled 幂等返回当前订单，
    /// paid / fulfilled 返回 `Conflict`，不存在返回 `NotFound`。
    pub async fn cancel_order(
        pool: &SqlitePool,
        id: &str,
        at: i64,
    ) -> anyhow::Result<CancelOrderOutcome> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(order) = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            return Ok(CancelOrderOutcome::NotFound);
        };
        match order.status.as_str() {
            "pending" => {}
            "cancelled" => return Ok(CancelOrderOutcome::AlreadyCancelled(order)),
            _ => return Ok(CancelOrderOutcome::Conflict(order)),
        }
        let updated_rows = sqlx::query(
            "UPDATE orders SET status = 'cancelled', cancelled_at = ?
             WHERE id = ? AND status = 'pending'",
        )
        .bind(at)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if updated_rows.rows_affected() != 1 {
            anyhow::bail!("订单取消状态更新失败：{id}");
        }
        let updated = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(CancelOrderOutcome::Cancelled(updated))
    }

    /// paid → fulfilled：创建套餐实例并写入 `assigned_package_instance_id`。
    ///
    /// 已 fulfilled 的订单直接返回既有实例（幂等）；pending / cancelled 返回
    /// `Conflict`。整个操作在一个 `BEGIN IMMEDIATE` 事务里完成，因此重复调用
    /// 或并发调用都不会开出第二张卡。
    pub async fn fulfill_order(
        pool: &SqlitePool,
        id: &str,
        at: i64,
    ) -> anyhow::Result<FulfillOutcome> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(order) = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            return Ok(FulfillOutcome::NotFound);
        };
        match order.status.as_str() {
            "fulfilled" => {
                return match order.assigned_package_instance_id.clone() {
                    Some(package_instance_id) => Ok(FulfillOutcome::AlreadyFulfilled {
                        order,
                        package_instance_id,
                    }),
                    // 理论上不会出现；宁可报冲突也不要再开一张卡。
                    None => Ok(FulfillOutcome::Conflict(order)),
                };
            }
            "paid" => {}
            _ => return Ok(FulfillOutcome::Conflict(order)),
        }

        let package = sqlx::query_as::<_, (Option<i64>, String, f64)>(
            "SELECT period_days, direction, node_ratio FROM packages WHERE id = ?",
        )
        .bind(&order.package_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((period_days, direction, node_ratio)) = package else {
            return Ok(FulfillOutcome::MissingPackage(order));
        };

        let package_instance_id = Uuid::new_v4().to_string();
        let expires_at = period_days.map(|days| crate::time::end_of_business_day_after(at, days));
        user_packages::insert_instance(
            &mut tx,
            &package_instance_id,
            &order.user_id,
            &user_packages::NewUserPackage {
                package_id: order.package_id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &direction,
            node_ratio,
        )
        .await?;

        let updated = sqlx::query(
            "UPDATE orders
             SET status = 'fulfilled', fulfilled_at = ?, assigned_package_instance_id = ?
             WHERE id = ? AND status = 'paid'",
        )
        .bind(at)
        .bind(&package_instance_id)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            anyhow::bail!("订单 fulfill 状态更新失败：{id}");
        }
        let order = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = ?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(FulfillOutcome::Fulfilled {
            order,
            package_instance_id,
        })
    }

    /// 批量生成兑换码，返回明文（唯一一次返回明文的机会）。
    ///
    /// `INSERT OR IGNORE` + 重试处理极小概率的随机碰撞；整批同一事务提交，
    /// 失败不会留下半批码。
    pub async fn create_redeem_codes(
        pool: &SqlitePool,
        package_id: &str,
        created_by: &str,
        count: i64,
        expires_at: Option<i64>,
        at: i64,
    ) -> anyhow::Result<Vec<String>> {
        anyhow::ensure!((1..=100).contains(&count), "兑换码数量必须在 1-100 之间");
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut codes = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let mut inserted = false;
            for _ in 0..16 {
                let code = crate::redeem_code::generate();
                let result = sqlx::query(
                    "INSERT OR IGNORE INTO redeem_codes
                        (code, package_id, created_by, created_at, expires_at)
                     VALUES (?, ?, ?, ?, ?)",
                )
                .bind(&code)
                .bind(package_id)
                .bind(created_by)
                .bind(at)
                .bind(expires_at)
                .execute(&mut *tx)
                .await?;
                if result.rows_affected() == 1 {
                    codes.push(code);
                    inserted = true;
                    break;
                }
            }
            if !inserted {
                anyhow::bail!("兑换码生成失败：随机码连续碰撞");
            }
        }
        tx.commit().await?;
        Ok(codes)
    }

    /// 管理端兑换码列表；`unused` 三态：`None` = 全部，`Some(true)` = 未用，
    /// `Some(false)` = 已用。按创建时间倒序。
    pub async fn list_redeem_codes(
        pool: &SqlitePool,
        package_id: Option<&str>,
        unused: Option<bool>,
    ) -> anyhow::Result<Vec<RedeemCode>> {
        let mut sql = String::from("SELECT * FROM redeem_codes WHERE 1 = 1");
        if package_id.is_some() {
            sql.push_str(" AND package_id = ?");
        }
        match unused {
            Some(true) => sql.push_str(" AND used_at IS NULL"),
            Some(false) => sql.push_str(" AND used_at IS NOT NULL"),
            None => {}
        }
        sql.push_str(" ORDER BY created_at DESC, rowid DESC");

        let mut query = sqlx::query_as::<_, RedeemCode>(&sql);
        if let Some(package_id) = package_id {
            query = query.bind(package_id);
        }
        Ok(query.fetch_all(pool).await?)
    }

    /// 兑换：校验码、创建套餐实例、标记已用、写一条 provider=redeem 的订单，
    /// 全部在同一事务里提交。
    ///
    /// 任何校验失败都返回同一个 `Invalid`（接口层映射成 `store.redeem_invalid`），
    /// reason 只写日志，防止通过错误差异枚举「哪些码存在 / 已用 / 过期」。
    pub async fn redeem(
        pool: &SqlitePool,
        user_id: &str,
        raw_code: &str,
        at: i64,
    ) -> anyhow::Result<RedeemOutcome> {
        let Some(code) = crate::redeem_code::normalize(raw_code) else {
            return Ok(RedeemOutcome::Invalid("malformed"));
        };

        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(row) =
            sqlx::query_as::<_, RedeemCode>("SELECT * FROM redeem_codes WHERE code = ?")
                .bind(&code)
                .fetch_optional(&mut *tx)
                .await?
        else {
            return Ok(RedeemOutcome::Invalid("not_found"));
        };
        if row.used_at.is_some() {
            return Ok(RedeemOutcome::Invalid("used"));
        }
        if row.expires_at.is_some_and(|expires_at| expires_at <= at) {
            return Ok(RedeemOutcome::Invalid("expired"));
        }

        let package = sqlx::query_as::<_, (String, Option<i64>, String, f64)>(
            "SELECT name, period_days, direction, node_ratio FROM packages WHERE id = ?",
        )
        .bind(&row.package_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((package_name, period_days, direction, node_ratio)) = package else {
            return Ok(RedeemOutcome::Invalid("package_missing"));
        };

        // 兑换前是否已有可用套餐：只看「active 且未过期且未用尽」，与订阅
        // 授权口径一致。有则返回 stacked=true，前端提示用量瀑布扣减。
        let existing = sqlx::query_as::<_, (Option<i64>, Option<i64>, i64)>(&format!(
            "SELECT up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.user_id = ? AND {ACTIVE_USER_PACKAGE_SQL}"
        ))
        .bind(user_id)
        .bind(at)
        .fetch_all(&mut *tx)
        .await?;
        let stacked = existing
            .iter()
            .any(|(expires_at, quota_bytes, used_bytes)| {
                crate::models::package_status_at(
                    "active",
                    *expires_at,
                    *quota_bytes,
                    *used_bytes,
                    at,
                ) == "active"
            });

        let package_instance_id = Uuid::new_v4().to_string();
        let expires_at = period_days.map(|days| crate::time::end_of_business_day_after(at, days));
        user_packages::insert_instance(
            &mut tx,
            &package_instance_id,
            user_id,
            &user_packages::NewUserPackage {
                package_id: row.package_id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &direction,
            node_ratio,
        )
        .await?;

        let marked = sqlx::query(
            "UPDATE redeem_codes SET used_by = ?, used_at = ?
             WHERE code = ? AND used_at IS NULL",
        )
        .bind(user_id)
        .bind(at)
        .bind(&code)
        .execute(&mut *tx)
        .await?;
        if marked.rows_affected() != 1 {
            // BEGIN IMMEDIATE 下不应发生；保留兜底并回滚，绝不重复开卡。
            return Ok(RedeemOutcome::Invalid("used"));
        }

        // provider=redeem 的开通记录：金额 0（兑换码视为预付），状态直接
        // fulfilled；不参与用户端 pending_orders，但管理端订单列表可见。
        sqlx::query(
            "INSERT INTO orders
                (id, user_id, package_id, package_name_snapshot, amount_cents, currency,
                 status, note, provider, created_at, paid_at, fulfilled_at,
                 assigned_package_instance_id)
             VALUES (?, ?, ?, ?, 0, 'CNY', 'fulfilled', NULL, 'redeem', ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(&row.package_id)
        .bind(&package_name)
        .bind(at)
        .bind(at)
        .bind(at)
        .bind(&package_instance_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(RedeemOutcome::Redeemed(Redeemed {
            package_instance_id,
            package_name,
            expires_at,
            period_days,
            stacked,
        }))
    }
}

/// 历史成员规则的目标清理（一次性回填 / 启动任务用）。
///
/// 只扫描**成员**（`owner_user_id` 指向非管理员账号）且仍启用的转发/链；
/// 管理员创建（owner 为空）或管理员账号拥有的规则不返回，也永远不会被
/// [`disable_member_rule`] 命中——清理历史违规目标时必须保留管理员。
pub mod legacy_member_targets {
    use super::*;

    /// 一条待检查的成员规则目标。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct MemberTarget {
        /// `forward` 或 `chain`。
        pub kind: String,
        pub rule_id: String,
        pub name: String,
        pub target_host: String,
        pub target_port: i64,
        pub owner_user_id: String,
    }

    /// 所有启用的成员规则（转发 + 链），按 `kind, rule_id` 稳定排序。
    ///
    /// 归属查询用 `JOIN users`：属主已删除的孤儿行不会返回（用户删除流程会
    /// 级联清掉它们；这里保守跳过，不把无法判断归属的行当作成员规则处理）。
    pub async fn list_enabled_member_targets(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<MemberTarget>> {
        Ok(sqlx::query_as::<_, MemberTarget>(
            "SELECT rule.kind AS kind, rule.rule_id AS rule_id, rule.name AS name,
                    rule.target_host AS target_host, rule.target_port AS target_port,
                    rule.owner_user_id AS owner_user_id
               FROM (
                    SELECT 'forward' AS kind, f.id AS rule_id, f.name AS name,
                           f.target_host AS target_host, f.target_port AS target_port,
                           f.owner_user_id AS owner_user_id
                      FROM forwards f
                     WHERE f.enabled = 1 AND f.owner_user_id IS NOT NULL
                    UNION ALL
                    SELECT 'chain' AS kind, c.id AS rule_id, c.name AS name,
                           c.target_host AS target_host, c.target_port AS target_port,
                           c.owner_user_id AS owner_user_id
                      FROM chains c
                     WHERE c.enabled = 1 AND c.owner_user_id IS NOT NULL
               ) AS rule
               JOIN users u ON u.id = rule.owner_user_id
              WHERE u.role <> 'admin'
              ORDER BY rule.kind ASC, rule.rule_id ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 停用一条历史违规的成员规则；返回是否真的改了一行。
    ///
    /// 条件里再次限定「仍启用、属主存在且不是管理员」，即使调用方传错 id
    /// 也不会误伤管理员规则；重复调用是幂等的（已停用时返回 `false`）。
    pub async fn disable_member_rule(
        pool: &SqlitePool,
        kind: &str,
        rule_id: &str,
        target_host: &str,
        target_port: i64,
        now: i64,
    ) -> anyhow::Result<bool> {
        let sql = match kind {
            "forward" => {
                "UPDATE forwards
                    SET enabled = 0, updated_at = ?
                  WHERE id = ?
                    AND enabled = 1
                    AND target_host = ?
                    AND target_port = ?
                    AND owner_user_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM users u
                         WHERE u.id = forwards.owner_user_id
                           AND u.role <> 'admin'
                    )"
            }
            "chain" => {
                "UPDATE chains
                    SET enabled = 0, updated_at = ?
                  WHERE id = ?
                    AND enabled = 1
                    AND target_host = ?
                    AND target_port = ?
                    AND owner_user_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM users u
                         WHERE u.id = chains.owner_user_id
                           AND u.role <> 'admin'
                    )"
            }
            other => anyhow::bail!("unknown member rule kind: {other}"),
        };
        let result = sqlx::query(sql)
            .bind(now)
            .bind(rule_id)
            .bind(target_host)
            .bind(target_port)
            .execute(pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }
}

/// 订阅授权：谁有资格用哪些节点（`docs/SUBSCRIBE.md` §7.1）。
///
/// 「有资格」的口径只有一处：用户 `status='active'`，且至少有一张
/// [`crate::models::package_is_usable_at`] 判定可用的套餐实例。
/// apply（服务端注入 client）和公开订阅端点共用它，避免两处各自写一套
/// 「未过期 / 没用尽」条件后慢慢漂移。
pub mod authorization {
    use std::collections::{HashMap, HashSet};

    use super::*;

    /// 一条「用户 × 节点」授权对。跨服务器/跨用户一次算好，避免 master 里写 SQL。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct EligiblePair {
        pub user_id: String,
        pub node_id: String,
        /// 该用户在该节点上的近似限速档位（kbps）；`None` = 不限。
        ///
        /// 同一用户可能有多张可用套餐都覆盖这个节点，取**最严格**的一档
        /// （最小的正数）；全部不限时才为 `None`。
        pub speed_limit_kbps: Option<i64>,
    }

    /// 候选行的扁平形态：同一个人可能有多张卡，只要有一张可用就保留。
    #[derive(Debug, Clone, sqlx::FromRow)]
    struct Candidate {
        user_id: String,
        node_id: String,
        package_status: String,
        expires_at: Option<i64>,
        quota_bytes: Option<i64>,
        used_bytes: i64,
        speed_limit_kbps: Option<i64>,
    }

    /// 给定服务器：enabled 节点 × 有资格用户的笛卡尔集，顺序稳定。
    ///
    /// 返回的 pair 只是「谁可以用谁」；凭据仍由调用方用 master secret 派生，
    /// 保证这一层不接触任何密钥材料。
    pub async fn eligible_pairs(
        pool: &SqlitePool,
        server_id: &str,
    ) -> anyhow::Result<Vec<EligiblePair>> {
        eligible_pairs_matching(pool, server_id, None).await
    }

    /// 单用户的授权对：与 [`eligible_pairs`] 同一条 SQL，只是多一个用户过滤。
    ///
    /// 订阅端只需要一个人的节点，不能把全站授权都拉出来再筛。
    pub async fn eligible_pairs_for_user(
        pool: &SqlitePool,
        server_id: &str,
        user_id: &str,
    ) -> anyhow::Result<Vec<EligiblePair>> {
        eligible_pairs_matching(pool, server_id, Some(user_id)).await
    }

    async fn eligible_pairs_matching(
        pool: &SqlitePool,
        server_id: &str,
        user_id: Option<&str>,
    ) -> anyhow::Result<Vec<EligiblePair>> {
        let rows = sqlx::query_as::<_, Candidate>(
            "SELECT u.id AS user_id, n.id AS node_id,
                    up.status AS package_status,
                    up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes,
                    p.speed_limit_kbps
             FROM users u
             CROSS JOIN nodes n
             JOIN user_packages up ON up.user_id = u.id
             JOIN packages p ON p.id = up.package_id
             WHERE n.server_id = ? AND n.enabled = 1
               AND u.status = 'active'
               -- 账户总额度：NULL = 不限；达到或超过即全站失去资格
               AND (u.quota_bytes IS NULL OR u.used_bytes < u.quota_bytes)
               AND (? IS NULL OR u.id = ?)
               AND (p.node_scope_explicit = 0
                    OR EXISTS (SELECT 1 FROM package_nodes pn
                               WHERE pn.package_id = p.id AND pn.node_id = n.id))
             ORDER BY u.created_at ASC, u.rowid ASC,
                      n.created_at ASC, n.rowid ASC,
                      up.created_at ASC, up.rowid ASC",
        )
        .bind(server_id)
        .bind(user_id)
        .bind(user_id)
        .fetch_all(pool)
        .await?;

        let now = super::now();
        let mut seen: std::collections::HashMap<(String, String), usize> =
            std::collections::HashMap::new();
        let mut pairs = Vec::new();
        for row in rows {
            if !crate::models::package_is_usable_at(
                &row.package_status,
                row.expires_at,
                row.quota_bytes,
                row.used_bytes,
                now,
            ) {
                continue;
            }
            let key = (row.user_id.clone(), row.node_id.clone());
            let limit = row.speed_limit_kbps.filter(|kbps| *kbps > 0);
            if let Some(&index) = seen.get(&key) {
                // 多张卡都覆盖同一节点时取最严格的一档，避免「贵的卡被便宜卡放松」。
                let existing: &mut EligiblePair = &mut pairs[index];
                existing.speed_limit_kbps = strictest_limit(existing.speed_limit_kbps, limit);
                continue;
            }
            seen.insert(key, pairs.len());
            pairs.push(EligiblePair {
                user_id: row.user_id,
                node_id: row.node_id,
                speed_limit_kbps: limit,
            });
        }
        Ok(pairs)
    }

    /// 两档限速取更严格的一档：`None` 表示不限，任何正数都比 `None` 严格。
    fn strictest_limit(a: Option<i64>, b: Option<i64>) -> Option<i64> {
        match (a, b) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    /// 成员规则（自助转发/链）owner 的资格候选行。
    ///
    /// `user_packages` 用 LEFT JOIN：没有套餐的 active 用户也要出现在结果里，
    /// 由 Rust 用 [`crate::models::package_is_usable_at`] 判成「无资格」，而不是
    /// 在 SQL 里另写一套「未过期 / 没用尽」条件。
    #[derive(Debug, Clone, sqlx::FromRow)]
    struct OwnerCandidate {
        user_id: String,
        role: String,
        package_status: Option<String>,
        expires_at: Option<i64>,
        quota_bytes: Option<i64>,
        used_bytes: Option<i64>,
    }

    /// 批量判定「成员规则 owner」是否仍有资格。
    ///
    /// 资格 = 账号 `active`、未超出账户总额度，且至少一张套餐实例
    /// [`crate::models::package_is_usable_at`]（原始状态 active、未过期、未用尽）。
    /// 这与订阅/apply 注入用户的判定同一口径，但**不看节点范围**：自助转发/链
    /// 是整台服务器上的规则，不是节点授权。
    ///
    /// 管理员账号（`role = 'admin'`）直接视为有资格：管理员通过自助入口创建的
    /// 规则不应该因为「管理员本来就没有套餐」而被剔除。
    ///
    /// 一次 `IN (...)` 查完全部候选；调用方（每台服务器的期望态装配）只查一次，
    /// 不会按规则 N+1。空输入直接返回空集合，不查库。
    pub async fn eligible_owner_ids(
        pool: &SqlitePool,
        owner_ids: &[String],
    ) -> anyhow::Result<HashSet<String>> {
        if owner_ids.is_empty() {
            return Ok(HashSet::new());
        }
        let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT u.id AS user_id, u.role AS role,
                    up.status AS package_status, up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes
             FROM users u
             LEFT JOIN user_packages up ON up.user_id = u.id
             LEFT JOIN packages p ON p.id = up.package_id
             WHERE u.id IN (",
        );
        let mut separated = builder.separated(", ");
        for owner_id in owner_ids {
            separated.push_bind(owner_id);
        }
        separated.push_unseparated(
            ")
             AND (u.role = 'admin'
                  OR (u.status = 'active'
                      AND (u.quota_bytes IS NULL OR u.used_bytes < u.quota_bytes)))",
        );
        let rows = builder
            .build_query_as::<OwnerCandidate>()
            .fetch_all(pool)
            .await?;

        let now = super::now();
        let mut eligible = HashSet::new();
        for row in rows {
            if row.role == "admin" {
                eligible.insert(row.user_id);
                continue;
            }
            let (Some(status), Some(used_bytes)) = (row.package_status.as_deref(), row.used_bytes)
            else {
                continue;
            };
            if crate::models::package_is_usable_at(
                status,
                row.expires_at,
                row.quota_bytes,
                used_bytes,
                now,
            ) {
                eligible.insert(row.user_id);
            }
        }
        Ok(eligible)
    }

    /// 一条启用中的成员规则落在哪台服务器上（对账用）。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct MemberRulePlacement {
        pub server_id: String,
        pub rule_id: String,
        pub owner_user_id: String,
        /// `forward` | `chain`
        pub kind: String,
    }

    /// 所有启用中的成员规则：一条转发 = 一条；一条链按**每个成员服务器**展开。
    ///
    /// 一次 `UNION ALL` 查完；对账按服务器批量比较 owner 资格，不做 N+1。
    pub async fn list_enabled_member_rule_placements(
        pool: &SqlitePool,
    ) -> anyhow::Result<Vec<MemberRulePlacement>> {
        Ok(sqlx::query_as::<_, MemberRulePlacement>(
            "SELECT f.server_id AS server_id, f.id AS rule_id,
                    f.owner_user_id AS owner_user_id, 'forward' AS kind
             FROM forwards f
             WHERE f.enabled = 1 AND f.owner_user_id IS NOT NULL
             UNION ALL
             SELECT m.server_id AS server_id, c.id AS rule_id,
                    c.owner_user_id AS owner_user_id, 'chain' AS kind
             FROM chains c
             JOIN chain_groups g ON g.chain_id = c.id
             JOIN chain_group_members m ON m.group_id = g.id
             WHERE c.enabled = 1 AND c.owner_user_id IS NOT NULL
             ORDER BY server_id ASC, kind ASC, rule_id ASC",
        )
        .fetch_all(pool)
        .await?)
    }

    /// 规则在期望态快照里的稳定键（`forward:<id>` / `chain:<id>`）。
    ///
    /// 渲染与对账必须用同一个函数生成，否则「剔除集合」永远对不上、每次对账
    /// 都会误判成变化。
    pub fn member_rule_key(kind: &str, rule_id: &str) -> String {
        format!("{kind}:{rule_id}")
    }

    /// 成员规则 owner 资格的批量对账结果。
    #[derive(Debug, Clone, Default)]
    pub struct MemberRuleSuppression {
        /// 有启用成员规则的服务器（即使当前所有 owner 都可用）。
        pub servers: HashSet<String>,
        /// `server_id` -> 当前应被临时剔除的规则键（升序、去重）。
        pub suppressed_by_server: HashMap<String, Vec<String>>,
        /// `server_id` -> 被剔除规则的 owner 用户 id（去重）。
        pub owners_by_server: HashMap<String, Vec<String>>,
        /// `server_id` -> 该服务器上全部启用成员规则的 owner（去重）。
        ///
        /// 恢复方向没有「被剔除 owner」可用，对账用它把「谁被关注到」算全；
        /// 也让日志里的用户数在过期与续费两个方向都非零。
        pub all_owners_by_server: HashMap<String, Vec<String>>,
    }

    /// 一次算出「哪些成员规则当前应被剔除、分别在哪台服务器上」。
    ///
    /// 两条查询：全部启用成员规则的归属 + 全部候选 owner 的资格；不按规则/服务器
    /// 循环查库。判定口径与 `desired::render` 的过滤完全一致。
    pub async fn member_rule_suppression(
        pool: &SqlitePool,
    ) -> anyhow::Result<MemberRuleSuppression> {
        let placements = list_enabled_member_rule_placements(pool).await?;
        let mut owner_ids: Vec<String> = placements
            .iter()
            .map(|placement| placement.owner_user_id.clone())
            .collect();
        owner_ids.sort();
        owner_ids.dedup();
        let eligible = eligible_owner_ids(pool, &owner_ids).await?;

        let mut result = MemberRuleSuppression::default();
        for placement in placements {
            result.servers.insert(placement.server_id.clone());
            result
                .all_owners_by_server
                .entry(placement.server_id.clone())
                .or_default()
                .push(placement.owner_user_id.clone());
            if eligible.contains(&placement.owner_user_id) {
                continue;
            }
            result
                .suppressed_by_server
                .entry(placement.server_id.clone())
                .or_default()
                .push(member_rule_key(&placement.kind, &placement.rule_id));
            result
                .owners_by_server
                .entry(placement.server_id)
                .or_default()
                .push(placement.owner_user_id);
        }
        for rules in result.suppressed_by_server.values_mut() {
            rules.sort();
            rules.dedup();
        }
        for owners in result.owners_by_server.values_mut() {
            owners.sort();
            owners.dedup();
        }
        for owners in result.all_owners_by_server.values_mut() {
            owners.sort();
            owners.dedup();
        }
        Ok(result)
    }

    /// 单个用户在所有服务器上的可见节点 id（订阅导出用）。
    ///
    /// 这里不另写过滤条件，复用 [`eligible_pairs_for_user`]：下发配置
    /// （`desired::render`）和订阅导出走同一套 SQL，套餐节点范围不会两处漂移。
    pub async fn eligible_node_ids_for_user(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<HashSet<String>> {
        let mut node_ids = HashSet::new();
        for server_id in super::servers::list_ids_with_enabled_nodes(pool).await? {
            for pair in eligible_pairs_for_user(pool, &server_id, user_id).await? {
                node_ids.insert(pair.node_id);
            }
        }
        Ok(node_ids)
    }

    /// 当前用户在所有授权节点上**实际生效的最严档位**（kbps）。
    ///
    /// 同一节点多张卡覆盖时 [`eligible_pairs_for_user`] 已经取最小正数；这里再
    /// 跨节点取一次最小正数，回答「这个账号最坏情况会被限到多少」。`None` 表示
    /// 所有当前可用节点都不限速，或者用户此刻没有任何可用节点——两种情况都
    /// 没有正数档位，调用方只能按「不限 / 无」展示，不能编造 0。
    ///
    /// 口径与 `/me/summary` 的 `package.speed_limit_kbps` 不同：后者只看主套餐
    /// 模板自身的档位，本函数看授权结果（含全部可用套餐与节点范围）。
    pub async fn strictest_speed_limit_for_user(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<Option<i64>> {
        let mut strictest: Option<i64> = None;
        for server_id in super::servers::list_ids_with_enabled_nodes(pool).await? {
            for pair in eligible_pairs_for_user(pool, &server_id, user_id).await? {
                let Some(limit) = pair.speed_limit_kbps else {
                    continue;
                };
                strictest = Some(strictest.map_or(limit, |current: i64| current.min(limit)));
            }
        }
        Ok(strictest)
    }

    /// 单个用户是否有任何可用套餐实例（不涉及节点范围）。
    ///
    /// 订阅导出现在按 [`eligible_node_ids_for_user`] 的节点集合判断，本函数保留
    /// 给只需要「套餐是否可用」的调用方。
    pub async fn is_eligible(pool: &SqlitePool, user_id: &str) -> anyhow::Result<bool> {
        let Some(user) = super::users::find_by_id_opt(pool, user_id).await? else {
            return Ok(false);
        };
        if user.status != "active" {
            return Ok(false);
        }
        let packages = super::user_packages::list_views_by_user(pool, user_id).await?;
        let now = super::now();
        Ok(packages.iter().any(|item| item.is_usable_at(now)))
    }

    /// 单个套餐覆盖的 enabled 节点 id（按套餐预览用）。
    ///
    /// 节点范围条件与 [`eligible_pairs_for_user`] 完全一致：`node_scope_explicit = 0`
    /// 表示全部 enabled 节点，否则只取 `package_nodes` 里显式列出的节点。这里刻意
    /// 不涉及用户账户额度 / 套餐有效期：预览回答的是「这个套餐覆盖哪些节点」。
    pub async fn eligible_node_ids_for_package(
        pool: &SqlitePool,
        package_id: &str,
    ) -> anyhow::Result<HashSet<String>> {
        let rows = sqlx::query_as::<_, (String,)>(
            "SELECT n.id
             FROM nodes n
             JOIN packages p ON p.id = ?
             WHERE n.enabled = 1
               AND (p.node_scope_explicit = 0
                    OR EXISTS (SELECT 1 FROM package_nodes pn
                               WHERE pn.package_id = p.id AND pn.node_id = n.id))",
        )
        .bind(package_id)
        .fetch_all(pool)
        .await?;
        Ok(rows.into_iter().map(|(id,)| id).collect())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::Db;

        async fn setup() -> SqlitePool {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn add_user(pool: &SqlitePool, username: &str, role: &str) -> String {
            super::super::users::create(
                pool,
                super::super::users::NewUser {
                    username: username.into(),
                    password: "password123".into(),
                    role: role.into(),
                    quota_bytes: None,
                    rule_template_id: None,
                    subscription_template_id: None,
                },
            )
            .await
            .unwrap()
            .id
        }

        async fn add_package(
            pool: &SqlitePool,
            user_id: &str,
            quota_bytes: Option<i64>,
            expires_at: Option<i64>,
        ) -> String {
            let package = super::super::packages::create(
                pool,
                super::super::packages::NewPackage {
                    name: "测试卡".into(),
                    quota_bytes,
                    period_days: None,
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
            super::super::user_packages::create(
                pool,
                user_id,
                super::super::user_packages::NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at,
                    reset_day: None,
                },
                &package,
            )
            .await
            .unwrap()
            .id
        }

        async fn add_owned_forward(
            pool: &SqlitePool,
            server_id: &str,
            owner: &str,
            port: i64,
        ) -> String {
            super::super::forwards::create_owned(
                pool,
                server_id,
                super::super::forwards::NewForward {
                    name: format!("{owner}-{port}"),
                    listen_port: port,
                    target_host: "10.0.0.8".into(),
                    target_port: 443,
                    enabled: true,
                    count_traffic: true,
                    engine: "native".into(),
                    protocol: "tcp".into(),
                    proxy_protocol: false,
                },
                owner,
                10,
            )
            .await
            .unwrap()
            .id
        }

        async fn add_owned_chain(pool: &SqlitePool, server_id: &str, owner: &str) {
            super::super::chains::create_owned(
                pool,
                super::super::chains::NewChain {
                    name: format!("{owner}-chain"),
                    target_host: "1.1.1.1".into(),
                    target_port: 443,
                    enabled: true,
                    engine: "native".into(),
                    protocol: "tcp".into(),
                    transport: "none".into(),
                    tunnel_security: "tls".into(),
                    groups: vec![super::super::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![super::super::chains::NewChainGroupMember {
                            server_id: server_id.to_string(),
                            listen_port: 19001,
                            priority: 0,
                            weight: 1,
                        }],
                    }],
                    proxy_protocol: false,
                },
                "tpl-test",
                owner,
                100,
            )
            .await
            .unwrap();
        }

        /// 资格口径：active + 至少一张未过期/未用尽的套餐；管理员豁免；
        /// 不在候选里的用户不会被顺手返回。
        #[tokio::test]
        async fn owner_eligibility_requires_active_account_and_usable_package() {
            let pool = setup().await;
            let alice = add_user(&pool, "alice", "user").await;
            add_package(&pool, &alice, Some(10_000), None).await;

            let no_package = add_user(&pool, "no-package", "user").await;

            let expired = add_user(&pool, "expired", "user").await;
            add_package(&pool, &expired, Some(10_000), Some(crate::time::now() - 1)).await;

            let exhausted = add_user(&pool, "exhausted", "user").await;
            let exhausted_instance = add_package(&pool, &exhausted, Some(100), None).await;
            super::super::user_packages::set_used_bytes(&pool, &exhausted_instance, 100)
                .await
                .unwrap();

            let disabled = add_user(&pool, "disabled", "user").await;
            add_package(&pool, &disabled, Some(10_000), None).await;
            super::super::users::update(
                &pool,
                &disabled,
                super::super::users::UpdateUser {
                    status: Some("disabled".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

            // 管理员没有套餐也应视为有资格：管理员通过自助入口创建的规则不剔除。
            let admin = add_user(&pool, "root", "admin").await;

            let candidates = vec![
                alice.clone(),
                no_package.clone(),
                expired.clone(),
                exhausted.clone(),
                disabled.clone(),
                admin.clone(),
            ];
            let eligible = eligible_owner_ids(&pool, &candidates).await.unwrap();
            assert_eq!(
                eligible,
                HashSet::from([alice.clone(), admin.clone()]),
                "只有 alice（有效套餐）与管理员应保留"
            );

            // 只查子集：不能把未请求的可用用户带出来。
            let subset = eligible_owner_ids(&pool, &[no_package]).await.unwrap();
            assert!(subset.is_empty(), "无套餐用户不是有资格 owner");
            assert!(
                eligible_owner_ids(&pool, &[]).await.unwrap().is_empty(),
                "空输入不查库"
            );
        }

        /// 成员规则对账：按服务器归并、续费后恢复；管理员规则不计入剔除集合。
        #[tokio::test]
        async fn member_rule_suppression_is_grouped_per_server_and_recovers() {
            let pool = setup().await;
            let (server_a, _) =
                super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                    .await
                    .unwrap();
            let (server_b, _) =
                super::super::servers::create(&pool, "jp-1", "10.0.0.2", "external")
                    .await
                    .unwrap();

            let alice = add_user(&pool, "alice", "user").await;
            add_package(&pool, &alice, Some(10_000), None).await;
            add_owned_forward(&pool, &server_a.id, &alice, 21001).await;
            add_owned_chain(&pool, &server_b.id, &alice).await;

            let bob = add_user(&pool, "bob", "user").await;
            let bob_instance =
                add_package(&pool, &bob, Some(10_000), Some(crate::time::now() - 1)).await;
            let bob_forward = add_owned_forward(&pool, &server_a.id, &bob, 21002).await;

            // 管理员（role=admin）无套餐，规则仍不下线。
            let admin = add_user(&pool, "root", "admin").await;
            add_owned_forward(&pool, &server_b.id, &admin, 21003).await;

            let suppression = member_rule_suppression(&pool).await.unwrap();
            assert!(suppression.servers.contains(&server_a.id));
            assert!(suppression.servers.contains(&server_b.id));
            let expected_suppressed = vec![member_rule_key("forward", &bob_forward)];
            assert_eq!(
                suppression.suppressed_by_server.get(&server_a.id),
                Some(&expected_suppressed),
                "bob 到期后只有他的转发被剔除"
            );
            assert!(
                !suppression.suppressed_by_server.contains_key(&server_b.id),
                "服务器 B 的链与管理员转发都有效"
            );
            let expected_owners = vec![bob.clone()];
            assert_eq!(
                suppression.owners_by_server.get(&server_a.id),
                Some(&expected_owners)
            );

            // 续费：同一套查询立即恢复，不需要改规则本身。
            super::super::user_packages::update(
                &pool,
                &bob_instance,
                super::super::user_packages::UpdateUserPackage {
                    expires_at: crate::models::Patch::Value(crate::time::now() + 3600),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let suppression = member_rule_suppression(&pool).await.unwrap();
            assert!(
                suppression.suppressed_by_server.is_empty(),
                "续费后不应再有被剔除的成员规则"
            );
        }
    }
}

/// 断流事件与过期对账。
///
/// 「谁已经不可用」的口径复用 [`crate::models::package_status_at`]，和订阅/apply
/// 注入完全一致；这里只负责把候选用户捞出来、把事件落库。
pub mod enforcement {
    use std::collections::HashMap;

    use super::*;

    /// 一条待写库的断流事件；`message` 由调用方用 [`crate::enforcement`] 生成。
    pub struct NewEvent<'a> {
        /// `removed` | `restored`。
        pub kind: &'a str,
        pub user_id: &'a str,
        pub username: &'a str,
        pub server_id: &'a str,
        pub server_name: &'a str,
        pub reason: &'a str,
        pub message: &'a str,
    }

    pub async fn insert_event(
        pool: &SqlitePool,
        input: NewEvent<'_>,
    ) -> anyhow::Result<EnforcementEvent> {
        insert_event_at(pool, input, now()).await
    }

    /// 指定事件时间的写入入口：测试构造历史记录、运维回填使用。
    ///
    /// 生产路径统一走 [`insert_event`]（取当前时间）；这里显式接收
    /// `created_at`，避免测试为了造「N 天以前」的数据去 sleep 或直接写 SQL。
    pub async fn insert_event_at(
        pool: &SqlitePool,
        input: NewEvent<'_>,
        created_at: i64,
    ) -> anyhow::Result<EnforcementEvent> {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO enforcement_events
                (id, kind, user_id, username, server_id, server_name, reason, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(input.kind)
        .bind(input.user_id)
        .bind(input.username)
        .bind(input.server_id)
        .bind(input.server_name)
        .bind(input.reason)
        .bind(input.message)
        .bind(created_at)
        .execute(pool)
        .await?;

        Ok(EnforcementEvent {
            id,
            kind: input.kind.to_string(),
            user_id: input.user_id.to_string(),
            username: input.username.to_string(),
            server_id: input.server_id.to_string(),
            server_name: input.server_name.to_string(),
            reason: input.reason.to_string(),
            message: input.message.to_string(),
            created_at,
        })
    }

    /// 批量删除断流/恢复事件，返回删除条数。`cutoff = None` 表示全部删除。
    ///
    /// `DELETE` 条件只依赖已落库的 `created_at`，重复调用天然幂等：第二次
    /// 找不到同一行就返回 0，不会因为并发点两次而多删或报错。
    pub async fn delete_events_before(
        pool: &SqlitePool,
        cutoff: Option<i64>,
    ) -> anyhow::Result<u64> {
        let result = match cutoff {
            Some(cutoff) => {
                sqlx::query("DELETE FROM enforcement_events WHERE created_at < ?")
                    .bind(cutoff)
                    .execute(pool)
                    .await?
            }
            None => {
                sqlx::query("DELETE FROM enforcement_events")
                    .execute(pool)
                    .await?
            }
        };
        Ok(result.rows_affected())
    }

    pub async fn list_events(
        pool: &SqlitePool,
        limit: i64,
    ) -> anyhow::Result<Vec<EnforcementEvent>> {
        Ok(sqlx::query_as::<_, EnforcementEvent>(
            "SELECT id, kind, user_id, username, server_id, server_name, reason, message, created_at
             FROM enforcement_events
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(limit.clamp(1, 200))
        .fetch_all(pool)
        .await?)
    }

    /// 单个用户自己的断流/恢复事件（用户自助页用）。
    ///
    /// 过滤条件只有 `user_id = ?`：调用方必须传会话用户，绝不能把请求参数透传进来。
    pub async fn list_events_for_user(
        pool: &SqlitePool,
        user_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<EnforcementEvent>> {
        Ok(sqlx::query_as::<_, EnforcementEvent>(
            "SELECT id, kind, user_id, username, server_id, server_name, reason, message, created_at
             FROM enforcement_events
             WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(user_id)
        .bind(limit.clamp(1, 200))
        .fetch_all(pool)
        .await?)
    }

    pub async fn count_events(pool: &SqlitePool) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM enforcement_events")
                .fetch_one(pool)
                .await?,
        )
    }

    /// 对账候选：有原始 active 实例、但全部不可用的用户。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct UnusableUser {
        pub user_id: String,
        pub username: String,
        /// 逗号分隔的原因码，例如 `expired,exhausted`。
        pub reason: String,
    }

    #[derive(sqlx::FromRow)]
    struct CandidateRow {
        user_id: String,
        username: String,
        package_status: String,
        expires_at: Option<i64>,
        quota_bytes: Option<i64>,
        used_bytes: i64,
    }

    /// 扫出「有 active 实例但全部不可用」的 active 用户。
    ///
    /// 只扫原始状态为 `active` 的实例：被管理员停用的实例不属于「跑满/过期」，
    /// 这类用户本来就不会被注入。判断是否可用统一走 [`crate::models::package_status_at`]。
    pub async fn list_unusable_users(
        pool: &SqlitePool,
        now: i64,
    ) -> anyhow::Result<Vec<UnusableUser>> {
        let rows = sqlx::query_as::<_, CandidateRow>(
            "SELECT u.id AS user_id, u.username,
                    up.status AS package_status, up.expires_at,
                    COALESCE(up.quota_override, p.quota_bytes) AS quota_bytes,
                    up.used_bytes
             FROM users u
             JOIN user_packages up ON up.user_id = u.id
             JOIN packages p ON p.id = up.package_id
             WHERE u.status = 'active' AND up.status = 'active'
             ORDER BY u.created_at ASC, u.rowid ASC,
                      up.created_at ASC, up.rowid ASC",
        )
        .fetch_all(pool)
        .await?;

        // 按用户分组；顺序保持 SQL 的稳定顺序，方便日志与测试断言。
        let mut order: Vec<String> = Vec::new();
        let mut grouped: HashMap<String, (String, bool, Vec<&'static str>)> = HashMap::new();
        for row in rows {
            let status = crate::models::package_status_at(
                &row.package_status,
                row.expires_at,
                row.quota_bytes,
                row.used_bytes,
                now,
            );
            let entry = grouped.entry(row.user_id.clone()).or_insert_with(|| {
                order.push(row.user_id.clone());
                (row.username.clone(), false, Vec::new())
            });
            if status == "active" {
                entry.1 = true;
            } else if !entry.2.contains(&status) {
                entry.2.push(status);
            }
        }

        let mut candidates = Vec::new();
        for user_id in order {
            let Some((username, any_usable, reasons)) = grouped.remove(&user_id) else {
                continue;
            };
            // 只要还有一张可用卡就保留；reasons 为空说明没有可判断的实例。
            if any_usable || reasons.is_empty() {
                continue;
            }
            candidates.push(UnusableUser {
                user_id,
                username,
                reason: crate::enforcement::merge_reasons(reasons),
            });
        }
        Ok(candidates)
    }
}

/// 管理端概览与趋势：全部走聚合 SQL，不把明细行拉进内存。
///
/// 每个数字一条聚合查询（`COUNT` / `SUM`），避免 N+1；趋势只取请求窗口内的
/// 日聚合，再在内存里给缺失日期补 0（窗口最大 90 行，不构成全表扫描）。
pub mod certificates {
    use sqlx::{QueryBuilder, Sqlite};

    use super::*;

    pub struct NewCertificate {
        pub name: String,
        pub domains: Vec<String>,
        pub cert_pem: String,
        pub key_pem: String,
        pub not_before: i64,
        pub not_after: i64,
    }

    pub async fn create(pool: &SqlitePool, input: NewCertificate) -> anyhow::Result<Certificate> {
        let id = Uuid::new_v4().to_string();
        let domains = serde_json::to_string(&input.domains)?;
        sqlx::query(
            "INSERT INTO certificates
                (id, name, domains, cert_pem, key_pem, not_before, not_after, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&input.name)
        .bind(&domains)
        .bind(&input.cert_pem)
        .bind(&input.key_pem)
        .bind(input.not_before)
        .bind(input.not_after)
        .bind(now())
        .execute(pool)
        .await?;
        find_by_id(pool, &id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("证书创建后读取失败"))
    }

    pub async fn find_by_id(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<Certificate>> {
        Ok(
            sqlx::query_as::<_, Certificate>("SELECT * FROM certificates WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 一次取回多张证书（下发时按 id 去重后调用，避免 N+1）。
    pub async fn find_by_ids(
        pool: &SqlitePool,
        ids: &[String],
    ) -> anyhow::Result<Vec<Certificate>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = QueryBuilder::<Sqlite>::new("SELECT * FROM certificates WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in ids {
            separated.push_bind(id);
        }
        separated.push_unseparated(") ORDER BY id ASC");
        Ok(builder
            .build_query_as::<Certificate>()
            .fetch_all(pool)
            .await?)
    }

    #[derive(sqlx::FromRow)]
    struct ViewRow {
        id: String,
        name: String,
        domains: String,
        not_before: i64,
        not_after: i64,
        created_at: i64,
    }

    impl ViewRow {
        fn into_view(self, now: i64) -> CertificateView {
            CertificateView {
                id: self.id,
                name: self.name,
                domains: serde_json::from_str(&self.domains).unwrap_or_default(),
                not_before: self.not_before,
                not_after: self.not_after,
                days_left: crate::certificate::days_left(self.not_after, now),
                has_key: true,
                created_at: self.created_at,
            }
        }
    }

    const VIEW_COLUMNS: &str =
        "SELECT id, name, domains, not_before, not_after, created_at FROM certificates";

    /// 列表只取元数据列：私钥与证书正文永远不离开仓储。
    pub async fn list_views(pool: &SqlitePool, now: i64) -> anyhow::Result<Vec<CertificateView>> {
        let rows = sqlx::query_as::<_, ViewRow>(&format!(
            "{VIEW_COLUMNS} ORDER BY created_at ASC, rowid ASC"
        ))
        .fetch_all(pool)
        .await?;
        Ok(rows.into_iter().map(|row| row.into_view(now)).collect())
    }

    pub async fn view_by_id(
        pool: &SqlitePool,
        id: &str,
        now: i64,
    ) -> anyhow::Result<Option<CertificateView>> {
        let row = sqlx::query_as::<_, ViewRow>(&format!("{VIEW_COLUMNS} WHERE id = ?"))
            .bind(id)
            .fetch_optional(pool)
            .await?;
        Ok(row.map(|row| row.into_view(now)))
    }

    pub async fn count_node_references(pool: &SqlitePool, id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM nodes WHERE cert_id = ?")
                .bind(id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 仍被多少个链组引用（`chain_groups.cert_id`）。删除证书前必须一起检查，
    /// 否则删完下一次 apply 会因为「组缺证书」把整条 TLS 链停掉。
    pub async fn count_chain_references(pool: &SqlitePool, id: &str) -> anyhow::Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM chain_groups WHERE cert_id = ?")
                .bind(id)
                .fetch_one(pool)
                .await?,
        )
    }

    /// 概览告警口径：`not_after - now <= 30 天`（含已过期）。
    pub async fn count_expiring(pool: &SqlitePool, now: i64) -> anyhow::Result<i64> {
        let deadline = now + crate::certificate::EXPIRING_DAYS * 86_400;
        Ok(
            sqlx::query_scalar("SELECT COUNT(*) FROM certificates WHERE not_after <= ?")
                .bind(deadline)
                .fetch_one(pool)
                .await?,
        )
    }

    pub async fn delete(pool: &SqlitePool, id: &str) -> anyhow::Result<bool> {
        let res = sqlx::query("DELETE FROM certificates WHERE id = ?")
            .bind(id)
            .execute(pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }
}

/// 探针采样：把 `servers` 的当前状态与健康字段按 1 分钟粒度落成历史。
///
/// 这里只负责「抄一份 + 按窗口聚合」，不判断公开页是否开启（那是接口层的事）。
/// 采样时间由调用方传入，调度器与测试共用同一套逻辑。
pub mod server_samples {
    use super::*;

    /// 采样粒度：1 分钟。调度器按这个常量起 ticker；`record_round` 把同一
    /// 数值写进 `server_samples.sample_secs`（迁移 0084），中断分钟按它加权。
    /// 0.19.9 及更早的存量行是 300 秒，由迁移默认值标记。
    pub const SAMPLE_INTERVAL_SECS: i64 = 60;
    /// 采样保留 7 天；每轮写入时顺带清掉更早的行。
    pub const RETENTION_SECS: i64 = 7 * 86_400;

    /// 一轮采样的结果，便于调度器记日志与测试断言。
    #[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
    pub struct SampleRound {
        /// 写入（或覆盖）的服务器行数。
        pub recorded: u64,
        /// 清理掉的过期行数。
        pub pruned: u64,
    }

    /// 把时间对齐到 1 分钟整点。
    ///
    /// 调度器启动/重启时刻不一定落在整分钟上，对齐后同一时间窗只会有一行；
    /// 重复执行用 upsert 覆盖，不会把可用率的分母算重。
    pub fn align_ts(ts: i64) -> i64 {
        ts - ts.rem_euclid(SAMPLE_INTERVAL_SECS)
    }

    /// 写一轮采样并清理 7 天前的行。
    ///
    /// 数据来自 `servers` 的当前状态：离线服务器也会写 `online = 0`，
    /// 否则离线时段不进入分母，可用率会永远显示 100%。
    ///
    /// 新行写入 `sample_secs = SAMPLE_INTERVAL_SECS`（60）；upsert 同步更新
    /// 这一列。升级时 300 秒旧行与 60 秒新行会在同一时间窗并存，读路径按
    /// 各自的 `sample_secs` 加权，不会把旧行当成 1 分钟（迁移 0084）。
    ///
    /// 离线行的 `cpu_percent` / `conn_count` / `process_count` **一律写 NULL**：
    /// `servers` 里保留的是掉线前最后一帧，抄进历史会把残值画成假平线、混进
    /// rollup 均值，并让重连后的异常检测误以为「连续高负载」。`online` 列仍按
    /// 真实状态写；`load1` / 内存 / 硬盘 / 延迟 / 速率保持既有 `COALESCE` 口径。
    pub async fn record_round(pool: &SqlitePool, now: i64) -> anyhow::Result<SampleRound> {
        let ts = align_ts(now);
        let mut tx = pool.begin().await?;

        let recorded = sqlx::query(
            "INSERT INTO server_samples
                (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                 disk_used, disk_total, cpu_percent, conn_count, process_count,
                 latency_ms, rx_bps, tx_bps)
             SELECT id, ?, ?, CASE WHEN status = 'online' THEN 1 ELSE 0 END,
                    COALESCE(load1, 0), COALESCE(mem_used, 0), COALESCE(mem_total, 0),
                    COALESCE(disk_used, 0), COALESCE(disk_total, 0),
                    CASE WHEN status = 'online' THEN cpu_percent ELSE NULL END,
                    CASE WHEN status = 'online' THEN conn_count ELSE NULL END,
                    CASE WHEN status = 'online' THEN process_count ELSE NULL END,
                    latency_ms, net_rx_bps, net_tx_bps
             FROM servers
             WHERE true
             ON CONFLICT(server_id, ts) DO UPDATE SET
                sample_secs = excluded.sample_secs,
                online = excluded.online,
                load1 = excluded.load1,
                mem_used = excluded.mem_used,
                mem_total = excluded.mem_total,
                disk_used = excluded.disk_used,
                disk_total = excluded.disk_total,
                cpu_percent = excluded.cpu_percent,
                conn_count = excluded.conn_count,
                process_count = excluded.process_count,
                latency_ms = excluded.latency_ms,
                rx_bps = excluded.rx_bps,
                tx_bps = excluded.tx_bps",
        )
        .bind(ts)
        .bind(SAMPLE_INTERVAL_SECS)
        .execute(&mut *tx)
        .await?
        .rows_affected();

        let pruned = sqlx::query("DELETE FROM server_samples WHERE ts < ?")
            .bind(ts - RETENTION_SECS)
            .execute(&mut *tx)
            .await?
            .rows_affected();

        tx.commit().await?;
        Ok(SampleRound { recorded, pruned })
    }

    /// 某台服务器自 `since` 起的采样，按时间升序（测试与排障用）。
    pub async fn list(
        pool: &SqlitePool,
        server_id: &str,
        since: i64,
    ) -> anyhow::Result<Vec<ServerSample>> {
        Ok(sqlx::query_as::<_, ServerSample>(
            "SELECT * FROM server_samples
             WHERE server_id = ? AND ts >= ?
             ORDER BY ts ASC",
        )
        .bind(server_id)
        .bind(since)
        .fetch_all(pool)
        .await?)
    }

    /// 每台服务器最近一条采样（`ts >= since`），按 `server_id` 升序。
    ///
    /// 管理员「服务器态势」的**当前资源**用它，不再拿最后一个小时桶的均值
    /// 当当前值：返回的 `ts` 是真实采样时间（前端据此判断是否过期），
    /// `online` 是采样时刻的在线状态。`server_ids = None` = 全站；
    /// `Some([])` = 筛选到空集（不查库）。
    ///
    /// 走 `(server_id, ts)` 主键索引的 `MAX(ts)` 分组，不按服务器循环。
    pub async fn latest_filtered(
        pool: &SqlitePool,
        since: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerSample>> {
        if server_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(Vec::new());
        }
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT s.* FROM server_samples s
             JOIN (
                 SELECT server_id, MAX(ts) AS ts FROM server_samples WHERE ts >= ",
        );
        builder.push_bind(since);
        if let Some(ids) = server_ids {
            push_server_filter(&mut builder, ids);
        }
        builder.push(
            " GROUP BY server_id
             ) latest
               ON latest.server_id = s.server_id AND latest.ts = s.ts
             ORDER BY s.server_id ASC",
        );
        Ok(builder
            .build_query_as::<ServerSample>()
            .fetch_all(pool)
            .await?)
    }

    /// 最近 `limit` 个**在线** 1 分钟采样的 CPU 值，**新 → 旧**。
    ///
    /// 只给 [`crate::server_anomaly::cpu_sustained`] 用：NULL 原样返回，规则层
    /// 据此判断「样本缺失」而不是把 NULL 当成 0。
    ///
    /// `online = 1` 是防御条件：升级前写入的离线行仍可能带着掉线前的 CPU 残值，
    /// 只靠「离线写 NULL」无法清理存量；把离线行排除在外，重连后不会把残值
    /// 当成连续高负载样本。命中主键前缀 `(server_id, ts)`，`LIMIT` 是窗口大小，
    /// 不会扫全表。
    pub async fn recent_cpu(
        pool: &SqlitePool,
        server_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<Option<f64>>> {
        if limit <= 0 {
            return Ok(Vec::new());
        }
        Ok(sqlx::query_scalar(
            "SELECT cpu_percent FROM server_samples
             WHERE server_id = ? AND online = 1
             ORDER BY ts DESC
             LIMIT ?",
        )
        .bind(server_id)
        .bind(limit)
        .fetch_all(pool)
        .await?)
    }

    /// 最近 `limit` 个**在线** 1 分钟采样的连接数与时间戳，**新 → 旧**。
    ///
    /// 与 [`recent_cpu`] 同一套窗口语义，供
    /// [`crate::server_anomaly::conn_spike`] 判断「连续 3 个样本」；同时把 `ts`
    /// 带回规则层，让基线窗口锚定**最新样本**而不是墙钟。NULL 原样返回。
    pub async fn recent_conn(
        pool: &SqlitePool,
        server_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<crate::server_anomaly::ConnSample>> {
        if limit <= 0 {
            return Ok(Vec::new());
        }
        let rows: Vec<(i64, Option<i64>)> = sqlx::query_as(
            "SELECT ts, conn_count FROM server_samples
             WHERE server_id = ? AND online = 1
             ORDER BY ts DESC
             LIMIT ?",
        )
        .bind(server_id)
        .bind(limit)
        .fetch_all(pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(ts, conn_count)| crate::server_anomaly::ConnSample { ts, conn_count })
            .collect())
    }

    /// `[since, until)` 内的在线连接数均值；没有采样 / 全为 NULL 时返回 `None`。
    ///
    /// 窗口由 [`crate::server_anomaly::conn_baseline_window`] 按**最新连接样本的
    /// 时间戳**计算：它落在 3 个暴涨样本之前，不把尖峰算进基线，也不受检测
    /// 晚 1–2 分钟的墙钟相位影响。`online = 1` 排除升级前的离线残值；`AVG`
    /// 自动跳过 NULL，窗口无行时返回一行 NULL，`fetch_one` 得到 `None`。
    pub async fn conn_baseline(
        pool: &SqlitePool,
        server_id: &str,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Option<f64>> {
        Ok(sqlx::query_scalar(
            "SELECT AVG(conn_count) FROM server_samples
             WHERE server_id = ? AND online = 1 AND ts >= ? AND ts < ?",
        )
        .bind(server_id)
        .bind(since)
        .bind(until)
        .fetch_one(pool)
        .await?)
    }

    /// 在 `[since, until]`（`inclusive_until = true`）或 `[since, until)` 内
    /// 没有任何**可用 counts** 的公开服务器 id；`step_secs` 选择 5m（300）或
    /// 60m（3600）rollup。
    ///
    /// 迁移 0082 之前的 rollup 旧行 `samples = 0`，表示「有指标均值、但没有
    /// 可用率数据」；这些服务器必须回退到 1 分钟原始表，公开页升级后才不会
    /// 空白。`NOT EXISTS` 每台服务器命中一次 `(server_id, step_secs, ts)` 主键，
    /// 不扫 rollup 全表；返回空数组时调用方连原始表查询都省掉。
    async fn servers_missing_rollup_samples(
        pool: &SqlitePool,
        step_secs: i64,
        since: i64,
        until: i64,
        inclusive_until: bool,
    ) -> anyhow::Result<Vec<String>> {
        let sql = if inclusive_until {
            "SELECT s.id FROM servers s
              WHERE s.public_visible = 1
                AND NOT EXISTS (
                    SELECT 1 FROM server_metric_rollups r
                     WHERE r.server_id = s.id AND r.step_secs = ?
                       AND r.samples > 0 AND r.ts >= ? AND r.ts <= ?
                )
              ORDER BY s.id"
        } else {
            "SELECT s.id FROM servers s
              WHERE s.public_visible = 1
                AND NOT EXISTS (
                    SELECT 1 FROM server_metric_rollups r
                     WHERE r.server_id = s.id AND r.step_secs = ?
                       AND r.samples > 0 AND r.ts >= ? AND r.ts < ?
                )
              ORDER BY s.id"
        };
        Ok(sqlx::query_scalar(sql)
            .bind(step_secs)
            .bind(since)
            .bind(until)
            .fetch_all(pool)
            .await?)
    }

    /// 一台服务器在一个窗口内的原始采样计数（`online_samples / samples`）。
    #[derive(Debug, sqlx::FromRow)]
    struct ServerSampleCounts {
        server_id: String,
        samples: i64,
        online_samples: i64,
    }

    /// `server_metric_rollups` 按服务器的 counts 汇总；`step_secs` = 300 / 3600。
    async fn rollup_counts_by_server(
        pool: &SqlitePool,
        step_secs: i64,
        since: i64,
        until: i64,
        inclusive_until: bool,
    ) -> anyhow::Result<Vec<ServerSampleCounts>> {
        let sql = if inclusive_until {
            "SELECT server_id, SUM(samples) AS samples, SUM(online_samples) AS online_samples
               FROM server_metric_rollups
              WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts <= ?
                AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
              GROUP BY server_id"
        } else {
            "SELECT server_id, SUM(samples) AS samples, SUM(online_samples) AS online_samples
               FROM server_metric_rollups
              WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts < ?
                AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
              GROUP BY server_id"
        };
        Ok(sqlx::query_as(sql)
            .bind(step_secs)
            .bind(since)
            .bind(until)
            .fetch_all(pool)
            .await?)
    }

    /// 指定服务器在 `[since, until]` 内的原始采样计数；rollup 缺口回退用。
    async fn raw_counts_by_server(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        server_ids: &[String],
    ) -> anyhow::Result<Vec<ServerSampleCounts>> {
        if server_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id, COUNT(*) AS samples, SUM(online) AS online_samples
               FROM server_samples
              WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(until);
        push_server_ids(&mut builder, server_ids);
        builder.push(" GROUP BY server_id");
        Ok(builder.build_query_as().fetch_all(pool).await?)
    }

    /// 概览 KPI 的 24h 可用率：每台**有采样**的服务器先算自己的
    /// `online_samples / samples`，再对服务器取平均（不是把所有采样混在一起
    /// 加权，采样多的服务器不会把采样少的服务器淹没）。空集合回落 `0.0`。
    ///
    /// 快路径：24h 窗口读 5m rollup counts，每台最多 288 行；窗口起点对齐到
    /// 5 分钟桶（[`uptime_window_start`]），与 [`uptime_metrics`] 同口径。
    ///
    /// 回退：窗口内完全没有可用 rollup counts 的服务器（升级首轮 / 旧行
    /// `samples = 0`）逐台回退 `server_samples`，且只读这些服务器。全站
    /// （`server_ids = None`）时用 `servers` 表找出缺口；筛选时直接用筛选
    /// 列表减去已覆盖集合。`Some([])` 表示筛选到空集，直接返回 `0.0`。
    ///
    /// 这条查询是概览 P1（每次请求扫 7 天原始采样）的替代：旧 SQL 的
    /// `WHERE ts >= now - 7d` 会让索引扫完 7 天行，再在 `CASE` 里只算 24h。
    pub(super) async fn uptime_24h_average(
        pool: &SqlitePool,
        now: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<f64> {
        use std::collections::{BTreeMap, HashSet};

        if server_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(0.0);
        }
        let since = uptime_window_start(now);

        // 先读 5m rollup；同窗口的原始表回退只针对没有完整 counts 的服务器。
        // `first_ts > since` 表示 rollup 从窗口中途才开始（刚回填 / 新库），
        // 继续用它会把半窗可用率冒充 24h；这类服务器同样走原始表回退。
        let mut counts: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        for row in rollup_counts_for_overview(pool, since, now, server_ids).await? {
            if row.first_ts <= since {
                counts.insert(row.server_id, (row.samples, row.online_samples));
            }
        }

        let covered: HashSet<String> = counts.keys().cloned().collect();
        let missing: Vec<String> = match server_ids {
            Some(ids) => ids
                .iter()
                .filter(|id| !covered.contains(id.as_str()))
                .cloned()
                .collect(),
            None => sqlx::query_scalar::<_, String>("SELECT id FROM servers")
                .fetch_all(pool)
                .await?
                .into_iter()
                .filter(|id| !covered.contains(id))
                .collect(),
        };
        if !missing.is_empty() {
            for row in raw_counts_by_server(pool, since, now, &missing).await? {
                counts.insert(row.server_id, (row.samples, row.online_samples));
            }
        }

        let mut total = 0.0;
        let mut servers = 0_i64;
        for (samples, online_samples) in counts.values() {
            if *samples > 0 {
                total += *online_samples as f64 / *samples as f64;
                servers += 1;
            }
        }
        Ok(if servers == 0 {
            0.0
        } else {
            total / servers as f64
        })
    }

    /// 概览用的 5m rollup counts（不限制 `public_visible`，与 KPI 的
    /// `servers_total` / `servers_online` 同口径）。
    async fn rollup_counts_for_overview(
        pool: &SqlitePool,
        since: i64,
        now: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<OverviewUptimeCounts>> {
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id, SUM(samples) AS samples,
                    SUM(online_samples) AS online_samples,
                    MIN(ts) AS first_ts
               FROM server_metric_rollups
              WHERE step_secs = 300 AND samples > 0 AND ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(now);
        if let Some(ids) = server_ids {
            push_server_ids(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id");
        Ok(builder.build_query_as().fetch_all(pool).await?)
    }

    /// 概览 24h 的 rollup 计数；`first_ts` 用来判断 rollup 是否覆盖完整窗口。
    #[derive(Debug, sqlx::FromRow)]
    struct OverviewUptimeCounts {
        server_id: String,
        samples: i64,
        online_samples: i64,
        first_ts: i64,
    }

    /// 给回退到 `server_samples` 的查询追加 `server_id IN (...)`。
    ///
    /// 只对确实缺少 rollup counts 的服务器回退，所以升级后的第一次查询（全部
    /// 服务器都缺）等价于原来的全站扫描，之后的每轮只重扫缺口，不会把白名单
    /// 内的原始表重复读一遍。
    fn push_server_ids<'a>(
        builder: &mut sqlx::QueryBuilder<'a, sqlx::Sqlite>,
        server_ids: &'a [String],
    ) {
        builder.push(" AND server_id IN (");
        let mut separated = builder.separated(", ");
        for id in server_ids {
            separated.push_bind(id.as_str());
        }
        separated.push_unseparated(")");
    }

    /// 所有**公开可见**服务器在 24h / 7d 窗口内的可用率（0..1）；没有采样的
    /// 服务器不会出现在结果里。
    ///
    /// **24h 读 5 分钟 rollup，7d 主体读 60 分钟 rollup**：counts 的
    /// `SUM(online_samples) / NULLIF(SUM(samples), 0)` 按原始 1 分钟采样计数
    /// 加权，与 `AVG(online)` 同口径；7d 窗口首尾不足一小时的零头仍用 5m，
    /// 避免 60m 桶把窗口前的采样算进来。整点主体没有可用 60m counts 的
    /// 服务器整窗回退原始表，只有零头缺 5m 的服务器只回退零头。
    /// 时间边界精度仍为 5 分钟；窗口内部没有误差。
    pub async fn uptime_all(pool: &SqlitePool, now: i64) -> anyhow::Result<Vec<ServerUptime>> {
        use std::collections::{BTreeMap, BTreeSet};

        let since_7d = now - RETENTION_SECS;
        let cutoff_24h = now - 86_400;

        /// 一个窗口的 `(samples, online_samples)` 计数。
        fn add(
            map: &mut BTreeMap<String, (i64, i64)>,
            server_id: String,
            samples: i64,
            online_samples: i64,
        ) {
            let entry = map.entry(server_id).or_insert((0, 0));
            entry.0 += samples;
            entry.1 += online_samples;
        }

        // 24h 仍读 5 分钟 rollup：窗口起点不需要对齐到整小时，精度与既有
        // `uptime_24h` 完全一致（桶起点口径，误差 ≤ 5 分钟）。
        let mut counts_24h: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        for row in rollup_counts_by_server(pool, 300, cutoff_24h, now, true).await? {
            add(
                &mut counts_24h,
                row.server_id,
                row.samples,
                row.online_samples,
            );
        }
        let missing_24h = servers_missing_rollup_samples(pool, 300, cutoff_24h, now, true).await?;
        if !missing_24h.is_empty() {
            for id in &missing_24h {
                counts_24h.remove(id);
            }
            for row in raw_counts_by_server(pool, cutoff_24h, now, &missing_24h).await? {
                add(
                    &mut counts_24h,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }

        // 7d 读 60 分钟 rollup（每台 168 行），窗口首尾不足一小时的片段仍用
        // 5 分钟 rollup 补齐：60m 桶会把 `since_7d` 之前的采样算进来，直接
        // 用它会让 uptime_7d 与原始表 / 5m 路径出现最多 1 小时的口径差。
        let body_start = ceil_to(now - RETENTION_SECS, 3_600);
        let body_end = now - now.rem_euclid(3_600);
        let has_body = body_start < body_end;
        let mut counts_7d: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        if has_body {
            for row in rollup_counts_by_server(pool, 3_600, body_start, body_end, false).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }
        // 窗口首尾（不足一小时的片段）用 5m 补齐；窗口短于 1 小时时只有
        // 一段零头，绝不能同时算 head 和 tail 造成重复计数。
        let (head_range, tail_range) = if has_body {
            (
                (since_7d < body_start).then_some((since_7d, body_start, false)),
                Some((body_end, now, true)),
            )
        } else {
            ((since_7d < now).then_some((since_7d, now, true)), None)
        };
        if let Some((from, to, inclusive)) = head_range {
            for row in rollup_counts_by_server(pool, 300, from, to, inclusive).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            for row in rollup_counts_by_server(pool, 300, from, to, inclusive).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }

        // 整点主体没有 60m counts 的服务器整窗回退原始表；首尾零头则只回退
        // 该零头（≤1 小时），不把已经命中 60m 的服务器重扫 7 天。
        let mut body_missing: BTreeSet<String> = BTreeSet::new();
        if has_body {
            body_missing.extend(
                servers_missing_rollup_samples(pool, 3_600, body_start, body_end, false).await?,
            );
        }
        if !body_missing.is_empty() {
            let missing: Vec<String> = body_missing.iter().cloned().collect();
            for id in &missing {
                counts_7d.remove(id);
            }
            for row in raw_counts_by_server(pool, since_7d, now, &missing).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }
        let edge_missing = |ids: Vec<String>| -> Vec<String> {
            ids.into_iter()
                .filter(|id| !body_missing.contains(id))
                .collect()
        };
        if let Some((from, to, inclusive)) = head_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_counts_by_server(pool, from, to, &missing).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_counts_by_server(pool, from, to, &missing).await? {
                add(
                    &mut counts_7d,
                    row.server_id,
                    row.samples,
                    row.online_samples,
                );
            }
        }

        let ratio = |counts: Option<&(i64, i64)>| {
            counts.and_then(|(samples, online_samples)| {
                (*samples > 0).then(|| *online_samples as f64 / *samples as f64)
            })
        };
        let mut server_ids: BTreeSet<&str> = BTreeSet::new();
        server_ids.extend(counts_7d.keys().map(String::as_str));
        server_ids.extend(counts_24h.keys().map(String::as_str));
        Ok(server_ids
            .into_iter()
            .map(|server_id| ServerUptime {
                server_id: server_id.to_string(),
                uptime_24h: ratio(counts_24h.get(server_id)),
                uptime_7d: ratio(counts_7d.get(server_id)),
            })
            .collect())
    }

    /// 24h 窗口内每台服务器的采样数与在线采样延迟，供「我的节点状态」用。
    ///
    /// 一次 `GROUP BY server_id` 查完，不按服务器循环；没有采样的服务器不会
    /// 出现在结果里（调用方据此给 `has_data = false`，而不是编造 0% / 0ms）。
    /// 延迟只取**在线采样**的 `AVG(latency_ms)`：离线样本带的是掉线前最后一帧，
    /// 算进去会给出一个已经过期的 RTT；`AVG` 自动跳过 NULL，因此旧 Agent /
    /// 探测失败不会被混成 0。`CAST(ROUND(...))` 与公开页的毫秒取整一致。
    ///
    /// 24h **优先读 5 分钟 rollup**（迁移 0082 的 `samples` /
    /// `online_samples`）：`SUM(online_samples) / SUM(samples)` 与原始表逐条
    /// 计数同口径，`latency_ms` 按 5m 桶的在线采样数加权后再四舍五入；整窗
    /// 只读 288 个桶 / 台，不再扫 1440 条 1 分钟原始采样。
    ///
    /// 窗口起点对齐到 5 分钟桶（[`uptime_window_start`]）：rollup 行是该桶
    /// 全部 1 分钟采样的汇总，只有把原始表也按同一个桶起点读，两条路径才
    /// 能逐字段相等。代价是窗口起点最多提前 299 秒，与公开页
    /// [`uptime_all`] 的 5 分钟边界口径一致。
    ///
    /// 回退：窗口内没有可用 rollup counts（升级首轮 / 旧行 `samples = 0`），
    /// 或 rollup 从窗口中途才开始（只覆盖部分窗口）的服务器，逐台回退
    /// `server_samples`；已有完整 rollup 的服务器不重扫。延迟加权假设
    /// 「在线采样都有延迟值」（当前 Agent 的心跳语义）；旧 Agent 的部分在线
    /// 采样没有延迟时，rollup 路径得到的是按在线采样数加权的近似值，计数 /
    /// 可用率仍严格一致。
    pub async fn uptime_metrics(
        pool: &SqlitePool,
        now: i64,
    ) -> anyhow::Result<Vec<ServerUptimeMetrics>> {
        uptime_metrics_filtered(pool, now, None).await
    }

    /// 同 [`uptime_metrics`]，但只统计 `server_ids` 里的服务器。
    ///
    /// `/me/node-status` 只关心当前用户可渲染节点涉及的服务器，传 `Some(&ids)`
    /// 后连 rollup / 原始表都只扫这些服务器。`Some([])` 直接返回空数组，不回落
    /// 到全站；`None` = 全站。
    pub async fn uptime_metrics_filtered(
        pool: &SqlitePool,
        now: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerUptimeMetrics>> {
        if server_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(Vec::new());
        }

        let since = uptime_window_start(now);
        let rollup_rows = rollup_uptime_metrics(pool, since, now, server_ids).await?;
        if rollup_rows.is_empty() {
            return raw_uptime_metrics(pool, since, now, server_ids).await;
        }

        let covered: std::collections::HashSet<String> = rollup_rows
            .iter()
            .map(|row| row.server_id.clone())
            .collect();
        // rollup 从窗口中途才开始 = 只覆盖部分窗口：该服务器回退原始表，
        // 避免用半窗 counts 冒充 24h 可用率。
        let mut fallback: Vec<String> = rollup_rows
            .iter()
            .filter(|row| row.first_ts > since)
            .map(|row| row.server_id.clone())
            .collect();
        let mut rows: Vec<ServerUptimeMetrics> = rollup_rows
            .into_iter()
            .filter(|row| row.first_ts <= since)
            .map(|row| ServerUptimeMetrics {
                server_id: row.server_id,
                samples: row.samples,
                online_samples: row.online_samples,
                latency_ms: row.latency_ms,
            })
            .collect();

        let uncovered: Vec<String> = match server_ids {
            Some(ids) => ids
                .iter()
                .filter(|id| !covered.contains(id.as_str()))
                .cloned()
                .collect(),
            None => sqlx::query_scalar("SELECT id FROM servers ORDER BY id")
                .fetch_all(pool)
                .await?
                .into_iter()
                .filter(|id: &String| !covered.contains(id.as_str()))
                .collect(),
        };
        fallback.extend(uncovered);
        fallback.sort_unstable();
        fallback.dedup();
        if !fallback.is_empty() {
            rows.extend(raw_uptime_metrics(pool, since, now, Some(&fallback)).await?);
        }
        rows.sort_by(|left, right| left.server_id.cmp(&right.server_id));
        Ok(rows)
    }

    /// 把时间戳向上对齐到 `step` 秒；`body_start` 用它跳过第一个不完整的
    /// 60 分钟桶，窗口首尾的零头留给 5 分钟 rollup。
    fn ceil_to(ts: i64, step: i64) -> i64 {
        ts + (step - ts.rem_euclid(step)).rem_euclid(step)
    }

    /// 「我的节点状态」24h 窗口起点：`now - 86400` 向下对齐到 5 分钟。
    ///
    /// rollup 桶宽是 300 秒，窗口边界必须与桶边界一致，否则同一个桶里
    /// `since` 之前的采样会被 rollup 计入、被原始表排除，两条读路径的结果
    /// 就不相等。
    fn uptime_window_start(now: i64) -> i64 {
        super::server_metrics::align_ts(now - 86_400, super::server_metrics::STEP_5M)
    }

    /// [`RollupUptimeRow`] 的查询结果（比公开模型多一个 `first_ts`）。
    #[derive(sqlx::FromRow)]
    struct RollupUptimeRow {
        server_id: String,
        samples: i64,
        online_samples: i64,
        latency_ms: Option<i64>,
        /// 该服务器在窗口内的第一行 rollup 桶起点。
        first_ts: i64,
    }

    /// `server_samples` 版本的 24h 采样汇总（rollup 缺失时的回退路径）。
    async fn raw_uptime_metrics(
        pool: &SqlitePool,
        since: i64,
        now: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerUptimeMetrics>> {
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id,
                    COUNT(*) AS samples,
                    SUM(online) AS online_samples,
                    CAST(ROUND(AVG(CASE WHEN online = 1 THEN latency_ms END)) AS INTEGER)
                        AS latency_ms
               FROM server_samples
              WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(now);
        if let Some(ids) = server_ids {
            push_server_ids(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id");
        Ok(builder
            .build_query_as::<ServerUptimeMetrics>()
            .fetch_all(pool)
            .await?)
    }

    /// `server_metric_rollups` 版本的 24h 采样汇总。
    ///
    /// 延迟按 5m 桶的 `online_samples` 加权（与 0083 的 60m 写入同一口径）；
    /// 整窗没有非 NULL 延迟时保持 NULL，绝不写 0。只读
    /// `step_secs = 300 AND samples > 0`，旧行 / 未回填行由调用方回退原始表。
    async fn rollup_uptime_metrics(
        pool: &SqlitePool,
        since: i64,
        now: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<RollupUptimeRow>> {
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id,
                    SUM(samples) AS samples,
                    SUM(online_samples) AS online_samples,
                    CAST(ROUND(
                        CASE WHEN SUM(CASE WHEN latency_ms IS NOT NULL
                                           THEN online_samples ELSE 0 END) > 0
                             THEN SUM(latency_ms * online_samples)
                                  / SUM(CASE WHEN latency_ms IS NOT NULL
                                             THEN online_samples ELSE 0 END)
                        END
                    ) AS INTEGER) AS latency_ms,
                    MIN(ts) AS first_ts
               FROM server_metric_rollups
              WHERE step_secs = 300 AND samples > 0 AND ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(now);
        if let Some(ids) = server_ids {
            push_server_ids(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id");
        Ok(builder
            .build_query_as::<RollupUptimeRow>()
            .fetch_all(pool)
            .await?)
    }

    /// `[since, until)` 内按小时聚合的在线比例，只返回有采样的 (server, 小时)。
    ///
    /// 公开页的 24 个 `buckets_24h` 用它。优先读 5 分钟 rollup（按 counts
    /// 加权），缺少可用 counts 的服务器才回退原始表；只统计
    /// `servers.public_visible = 1`。
    pub async fn hourly_buckets(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerHourlyBucket>> {
        let mut rows = sqlx::query_as::<_, ServerHourlyBucket>(
            "SELECT server_id,
                    (ts / 3600) * 3600 AS ts,
                    SUM(online_samples) * 1.0 / NULLIF(SUM(samples), 0) AS online_ratio
               FROM server_metric_rollups
              WHERE step_secs = 300 AND samples > 0 AND ts >= ? AND ts < ?
                AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
              GROUP BY server_id, (ts / 3600) * 3600",
        )
        .bind(since)
        .bind(until)
        .fetch_all(pool)
        .await?;

        let missing = servers_missing_rollup_samples(pool, 300, since, until, false).await?;
        if !missing.is_empty() {
            let mut builder = sqlx::QueryBuilder::new(
                "SELECT server_id,
                        (ts / 3600) * 3600 AS ts,
                        AVG(online) AS online_ratio
                   FROM server_samples
                  WHERE ts >= ",
            );
            builder.push_bind(since);
            builder.push(" AND ts < ");
            builder.push_bind(until);
            push_server_ids(&mut builder, &missing);
            builder.push(" GROUP BY server_id, (ts / 3600) * 3600");
            rows.extend(
                builder
                    .build_query_as::<ServerHourlyBucket>()
                    .fetch_all(pool)
                    .await?,
            );
        }
        Ok(rows)
    }

    /// 把 `server_id IN (...)` 追加到已有 `WHERE`；调用方保证 `server_ids` 非空。
    ///
    /// SQLite 的 `IN ()` 不是合法语法，所以「筛选到空集」在入口直接返回空结果
    /// （见 [`health_summary_filtered`] / [`health_buckets_filtered`]），不拼
    /// `IN (NULL)` 这种隐式写法。
    fn push_server_filter<'a>(
        builder: &mut sqlx::QueryBuilder<'a, sqlx::Sqlite>,
        server_ids: &'a [String],
    ) {
        builder.push(" AND server_id IN (");
        let mut separated = builder.separated(", ");
        for id in server_ids {
            separated.push_bind(id.as_str());
        }
        separated.push_unseparated(")");
    }

    /// 管理员「服务器态势」的 24h 汇总：**一次 GROUP BY 跨服务器**算完，
    /// 不按服务器循环（没有 N+1）。
    ///
    /// `[since, until]` 是 24h 窗口（含两端采样）；磁盘最坏值只统计
    /// `disk_total > 0` 的采样，分母为 0 / NULL 的旧 Agent 不参与平均，
    /// 也不会被误判成 0% 占用。
    pub async fn health_summary(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerHealthSummaryRow>> {
        health_summary_filtered(pool, since, until, None).await
    }

    /// 同 [`health_summary`]，但只统计 `server_ids` 里的服务器。
    ///
    /// `None` = 全站；`Some([])` = 筛选到空集，直接返回空数组（不查库）。
    /// 汇总（加权可用率、最坏磁盘、异常台数）由调用方基于返回行重算，
    /// 因此筛选后天然只覆盖选中的服务器。
    ///
    /// **24h 可用率优先读 5 分钟 rollup**：`samples` / `online_samples` 取
    /// `server_metric_rollups` 的 `SUM`，与原始表逐条计数同口径（迁移 0082）；
    /// `worst_disk_ratio` 取迁移 0089 的 `MAX(disk_ratio_max)`，与原始表单次
    /// 采样的最坏值完全等价。整窗都有可用 rollup 时不再读 `server_samples`。
    ///
    /// 回退：窗口内没有 rollup counts（升级首轮、旧行 `samples = 0`）、rollup
    /// 只覆盖了部分窗口、或旧行缺少 `disk_ratio_max`（迁移 0089 之前）时，
    /// 该服务器回退原始表；已有完整 rollup 的服务器不重扫原始表。
    pub async fn health_summary_filtered(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerHealthSummaryRow>> {
        if server_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(Vec::new());
        }

        let rollup_rows = rollup_health_summary(pool, since, until, server_ids).await?;
        if rollup_rows.is_empty() {
            return raw_health_summary(pool, since, until, server_ids).await;
        }

        let mut rows: std::collections::HashMap<String, ServerHealthSummaryRow> =
            std::collections::HashMap::new();
        let covered: std::collections::HashSet<String> = rollup_rows
            .iter()
            .map(|row| row.server_id.clone())
            .collect();
        let mut fallback: Vec<String> = Vec::new();
        for row in rollup_rows {
            let complete_disk = row.null_disk_rows == 0;
            if !complete_disk {
                fallback.push(row.server_id.clone());
            }
            rows.insert(
                row.server_id.clone(),
                ServerHealthSummaryRow {
                    server_id: row.server_id,
                    samples: row.samples,
                    online_samples: row.online_samples,
                    worst_disk_ratio: if complete_disk {
                        row.worst_disk_ratio
                    } else {
                        None
                    },
                },
            );
        }

        // 没有 rollup 的服务器（通常只在升级首轮出现）回退原始表。
        let all_ids: Vec<String> = match server_ids {
            Some(ids) => ids.to_vec(),
            None => {
                sqlx::query_scalar("SELECT id FROM servers ORDER BY id")
                    .fetch_all(pool)
                    .await?
            }
        };
        for server_id in all_ids {
            if !covered.contains(&server_id) {
                fallback.push(server_id);
            }
        }

        if !fallback.is_empty() {
            for raw in raw_health_summary(pool, since, until, Some(&fallback)).await? {
                match rows.get_mut(&raw.server_id) {
                    Some(row) => {
                        // 旧 rollup 行只缺磁盘峰值：计数仍用 rollup（不重扫），
                        // 只有原始计数更多时才整体改用原始表（回填未完成）。
                        row.worst_disk_ratio = raw.worst_disk_ratio;
                        if raw.samples > row.samples {
                            row.samples = raw.samples;
                            row.online_samples = raw.online_samples;
                        }
                    }
                    None => {
                        rows.insert(raw.server_id.clone(), raw);
                    }
                }
            }
        }

        let mut rows: Vec<_> = rows.into_values().collect();
        rows.sort_by(|left, right| left.server_id.cmp(&right.server_id));
        Ok(rows)
    }

    /// 原始表版本的 24h 汇总（rollup 缺失 / 旧行缺磁盘峰值时的回退路径）。
    async fn raw_health_summary(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerHealthSummaryRow>> {
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id,
                    COUNT(*) AS samples,
                    SUM(online) AS online_samples,
                    MAX(CASE WHEN disk_total > 0
                             THEN CAST(disk_used AS REAL) / disk_total
                        END) AS worst_disk_ratio
             FROM server_samples
             WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(until);
        if let Some(ids) = server_ids {
            push_server_filter(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id");
        Ok(builder
            .build_query_as::<ServerHealthSummaryRow>()
            .fetch_all(pool)
            .await?)
    }

    /// `server_metric_rollups` 的 5 分钟 counts + 最坏磁盘。
    ///
    /// `null_disk_rows` 统计缺少迁移 0089 `disk_ratio_max` 的旧行数量；只要
    /// 有一行缺失，调用方就回退原始表算该服务器的最坏磁盘，避免用不完整
    /// 窗口的 MAX 冒充全窗口峰值。
    struct RollupHealthSummaryRow {
        server_id: String,
        samples: i64,
        online_samples: i64,
        worst_disk_ratio: Option<f64>,
        null_disk_rows: i64,
    }

    async fn rollup_health_summary(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<RollupHealthSummaryRow>> {
        let mut builder = sqlx::QueryBuilder::new(
            "SELECT server_id,
                    SUM(samples) AS samples,
                    SUM(online_samples) AS online_samples,
                    MAX(disk_ratio_max) AS worst_disk_ratio,
                    SUM(CASE WHEN disk_ratio_max IS NULL THEN 1 ELSE 0 END)
                        AS null_disk_rows
               FROM server_metric_rollups
              WHERE step_secs = 300 AND samples > 0 AND ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts <= ");
        builder.push_bind(until);
        if let Some(ids) = server_ids {
            push_server_filter(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id");
        let rows: Vec<(String, i64, i64, Option<f64>, i64)> =
            builder.build_query_as().fetch_all(pool).await?;
        Ok(rows
            .into_iter()
            .map(
                |(server_id, samples, online_samples, worst_disk_ratio, null_disk_rows)| {
                    RollupHealthSummaryRow {
                        server_id,
                        samples,
                        online_samples,
                        worst_disk_ratio,
                        null_disk_rows,
                    }
                },
            )
            .collect())
    }

    /// 管理员「服务器态势」的窗口桶：按 `bucket` 秒聚合，**一次 GROUP BY
    /// 跨服务器**算完；只返回有采样的 `(server, bucket)`，空桶由接口层补
    /// `null`。
    ///
    /// `bucket >= 300` 且是 300 的整数倍时（接口层强制，见
    /// `parse_health_bucket`），优先读 5 分钟 rollup：可用率按
    /// `SUM(online_samples) / SUM(samples)` 加权；负载 / 内存 / 磁盘取 5 分钟
    /// 桶均值的样本数加权平均（与 rollup 的写入口径一致）。rollup 尚无 counts
    /// 的服务器按服务器回退 `server_samples`，升级首轮不会出现空白。
    ///
    /// 原始表路径命中 `idx_server_samples_ts`；rollup 路径命中
    /// `idx_server_metric_rollups_step_ts`。
    pub async fn health_buckets(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        bucket: i64,
    ) -> anyhow::Result<Vec<ServerHealthBucketRow>> {
        health_buckets_filtered(pool, since, until, bucket, None).await
    }

    /// 同 [`health_buckets`]，但只统计 `server_ids` 里的服务器。
    ///
    /// `None` = 全站；`Some([])` = 筛选到空集，直接返回空数组（不查库）。
    pub async fn health_buckets_filtered(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        bucket: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerHealthBucketRow>> {
        if server_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(Vec::new());
        }
        // 低于 5 分钟、不是 5 分钟整数倍、或窗口边界没有对齐到 5 分钟的桶
        // 无法与 rollup 桶一一对应（会把同一个 5m 桶拆到两个输出桶里），
        // 只能用原始表。概览接口传进来的窗口总是对齐的。
        if bucket < 300
            || bucket % 300 != 0
            || since.rem_euclid(300) != 0
            || until.rem_euclid(300) != 0
        {
            return raw_health_buckets(pool, since, until, bucket, server_ids).await;
        }

        let mut rows = rollup_health_buckets(pool, since, until, bucket, server_ids).await?;
        if rows.is_empty() {
            // 全新升级 / rollup 尚未回填：整窗回退原始表，保持升级前后一致。
            return raw_health_buckets(pool, since, until, bucket, server_ids).await;
        }

        // 只回退「窗口内没有任何可用 rollup counts」的服务器；已有的服务器
        // 不重扫原始表，升级后的稳态查询不再碰 server_samples。
        let covered: std::collections::HashSet<&str> =
            rows.iter().map(|row| row.server_id.as_str()).collect();
        let missing: Vec<String> = match server_ids {
            Some(ids) => ids
                .iter()
                .filter(|id| !covered.contains(id.as_str()))
                .cloned()
                .collect(),
            None => sqlx::query_scalar("SELECT id FROM servers ORDER BY id")
                .fetch_all(pool)
                .await?
                .into_iter()
                .filter(|id: &String| !covered.contains(id.as_str()))
                .collect(),
        };
        if !missing.is_empty() {
            rows.extend(raw_health_buckets(pool, since, until, bucket, Some(&missing)).await?);
        }
        rows.sort_by(|left, right| {
            left.server_id
                .cmp(&right.server_id)
                .then(left.ts.cmp(&right.ts))
        });
        Ok(rows)
    }

    /// 原始 `server_samples` 的窗口桶（rollup 缺失 / 桶宽不兼容时的回退）。
    async fn raw_health_buckets(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        bucket: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerHealthBucketRow>> {
        let mut builder = sqlx::QueryBuilder::new("SELECT server_id, (ts / ");
        builder.push_bind(bucket);
        builder.push(") * ");
        builder.push_bind(bucket);
        builder.push(
            " AS ts,
                    COUNT(*) AS samples,
                    SUM(online) AS online_samples,
                    AVG(load1) AS load1,
                    AVG(CASE WHEN mem_total > 0
                             THEN CAST(mem_used AS REAL) / mem_total
                        END) AS mem_ratio,
                    AVG(CASE WHEN disk_total > 0
                             THEN CAST(disk_used AS REAL) / disk_total
                        END) AS disk_ratio
             FROM server_samples
             WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts < ");
        builder.push_bind(until);
        if let Some(ids) = server_ids {
            push_server_filter(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id, (ts / ");
        builder.push_bind(bucket);
        builder.push(") * ");
        builder.push_bind(bucket);
        Ok(builder
            .build_query_as::<ServerHealthBucketRow>()
            .fetch_all(pool)
            .await?)
    }

    /// 5 分钟 rollup 的窗口桶。`bucket` 必须是 300 的整数倍，由调用方保证。
    async fn rollup_health_buckets(
        pool: &SqlitePool,
        since: i64,
        until: i64,
        bucket: i64,
        server_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<ServerHealthBucketRow>> {
        let mut builder = sqlx::QueryBuilder::new("SELECT server_id, (ts / ");
        builder.push_bind(bucket);
        builder.push(") * ");
        builder.push_bind(bucket);
        builder.push(
            " AS ts,
                    SUM(samples) AS samples,
                    SUM(online_samples) AS online_samples,
                    CASE WHEN SUM(CASE WHEN load1 IS NOT NULL
                                       THEN samples ELSE 0 END) > 0
                         THEN SUM(load1 * CASE WHEN load1 IS NOT NULL
                                              THEN samples ELSE 0 END)
                              / SUM(CASE WHEN load1 IS NOT NULL
                                         THEN samples ELSE 0 END)
                    END AS load1,
                    CASE WHEN SUM(CASE WHEN mem_total > 0
                                       THEN samples ELSE 0 END) > 0
                         THEN SUM(CASE WHEN mem_total > 0
                                       THEN (CAST(mem_used AS REAL) / mem_total) * samples
                                       ELSE 0 END)
                              / SUM(CASE WHEN mem_total > 0
                                         THEN samples ELSE 0 END)
                    END AS mem_ratio,
                    CASE WHEN SUM(CASE WHEN disk_total > 0
                                       THEN samples ELSE 0 END) > 0
                         THEN SUM(CASE WHEN disk_total > 0
                                       THEN (CAST(disk_used AS REAL) / disk_total) * samples
                                       ELSE 0 END)
                              / SUM(CASE WHEN disk_total > 0
                                         THEN samples ELSE 0 END)
                    END AS disk_ratio
               FROM server_metric_rollups
              WHERE step_secs = 300 AND samples > 0 AND ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND ts < ");
        builder.push_bind(until);
        if let Some(ids) = server_ids {
            push_server_filter(&mut builder, ids);
        }
        builder.push(" GROUP BY server_id, (ts / ");
        builder.push_bind(bucket);
        builder.push(") * ");
        builder.push_bind(bucket);
        Ok(builder
            .build_query_as::<ServerHealthBucketRow>()
            .fetch_all(pool)
            .await?)
    }

    /// `[since, until)` 内按 5 分钟桶聚合的公开迷你图数据，只返回有在线采样的桶。
    ///
    /// 采样是 1 分钟一行，公开图表仍是 5 分钟分辨率：先把同一台服务器在桶内的
    /// 多分钟采样取平均（速率 / 延迟），再跨服务器汇总，避免 5 条 1 分钟采样
    /// 把速率 `SUM` 成 5 倍。
    ///
    /// * 只统计 `servers.public_visible = 1` 的服务器：白名单之外的服务器
    ///   不能通过“全站汇总”泄漏速率或延迟；
    /// * 速率：同一桶内每台在线服务器先 `AVG(rx_bps)`，再对所有服务器 `SUM`；
    ///   NULL 不参与平均，全为 NULL（旧 Agent、首次心跳、回绕被丢弃）时结果
    ///   是 NULL，接口层按「无数据」处理；
    /// * 延迟：桶内**所有在线采样**（跨服务器）的加权平均，NULL 不参与，
    ///   四舍五入成整数毫秒；全为 NULL 时结果也是 NULL；
    /// * 离线采样不参与：它的 `rx_bps` 只是掉线前的最后一帧，算进去会画出一条
    ///   不存在的「离线机器仍在跑流量」；
    /// * 一次 `GROUP BY` 查完整个窗口，不按服务器循环（没有 N+1）。缺桶由
    ///   接口层补 `null`，这里不伪造空桶。
    pub async fn series_buckets(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerSeriesBucket>> {
        Ok(sqlx::query_as::<_, ServerSeriesBucket>(
            "SELECT bucket AS ts,
                    SUM(rx_bps) AS rate_rx_bps,
                    SUM(tx_bps) AS rate_tx_bps,
                    CAST(ROUND(SUM(latency_sum) * 1.0 / NULLIF(SUM(latency_count), 0))
                         AS INTEGER) AS latency_ms
             FROM (
                SELECT (ts / 300) * 300 AS bucket,
                       server_id,
                       AVG(rx_bps) AS rx_bps,
                       AVG(tx_bps) AS tx_bps,
                       SUM(latency_ms) AS latency_sum,
                       COUNT(latency_ms) AS latency_count
                 FROM server_samples
                 WHERE ts >= ? AND ts < ? AND online = 1
                   AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                 GROUP BY server_id, (ts / 300) * 300
             )
             GROUP BY bucket
             ORDER BY bucket ASC",
        )
        .bind(since)
        .bind(until)
        .fetch_all(pool)
        .await?)
    }

    /// `[since, until]` 内每台服务器按 UTC+8 自然日聚合的公开可用率。
    ///
    /// 一次 `GROUP BY server_id, 日` 查完整个窗口，不按服务器循环（没有 N+1）；
    /// 只返回**有采样**的 (server, day)，空日子由接口层补 `null`。日期用
    /// `date(ts + 28800, 'unixepoch')` 换算成 UTC+8，与 `traffic_daily.day`
    /// 同口径（固定偏移，不引入 `chrono-tz`）。
    ///
    /// 完整的整点小时优先读 **60 分钟 rollup**（每台 168 行），窗口首尾不足
    /// 一小时的零头用 5 分钟 rollup；counts 按原始采样计数加权
    /// （`SUM(online_samples) / NULLIF(SUM(samples), 0)`），`samples` 仍是
    /// `SUM(samples)`（1 分钟采样条数），与原始表 `COUNT(*)` 同口径。只统计
    /// `public_visible = 1`；主体缺 60m counts 的服务器整窗回退原始表，零头
    /// 缺 5m 的只回退零头。
    pub async fn daily_buckets_all(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerDailyBucket>> {
        use std::collections::{BTreeMap, BTreeSet};

        #[derive(sqlx::FromRow)]
        struct DailyCounts {
            server_id: String,
            day: String,
            samples: i64,
            online_samples: i64,
        }

        /// 60 分钟 / 5 分钟 rollup 按自然日汇总 counts。
        async fn rollup_days(
            pool: &SqlitePool,
            step_secs: i64,
            since: i64,
            until: i64,
            inclusive_until: bool,
        ) -> anyhow::Result<Vec<DailyCounts>> {
            let sql = if inclusive_until {
                "SELECT server_id, date(ts + 28800, 'unixepoch') AS day,
                        SUM(samples) AS samples, SUM(online_samples) AS online_samples
                   FROM server_metric_rollups
                  WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts <= ?
                    AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                  GROUP BY server_id, date(ts + 28800, 'unixepoch')"
            } else {
                "SELECT server_id, date(ts + 28800, 'unixepoch') AS day,
                        SUM(samples) AS samples, SUM(online_samples) AS online_samples
                   FROM server_metric_rollups
                  WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts < ?
                    AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                  GROUP BY server_id, date(ts + 28800, 'unixepoch')"
            };
            Ok(sqlx::query_as(sql)
                .bind(step_secs)
                .bind(since)
                .bind(until)
                .fetch_all(pool)
                .await?)
        }

        /// 原始 1 分钟表按自然日汇总 counts（缺口服务器回退用）。
        async fn raw_days(
            pool: &SqlitePool,
            since: i64,
            until: i64,
            server_ids: &[String],
        ) -> anyhow::Result<Vec<DailyCounts>> {
            if server_ids.is_empty() {
                return Ok(Vec::new());
            }
            let mut builder = sqlx::QueryBuilder::new(
                "SELECT server_id, date(ts + 28800, 'unixepoch') AS day,
                        COUNT(*) AS samples, SUM(online) AS online_samples
                   FROM server_samples
                  WHERE ts >= ",
            );
            builder.push_bind(since);
            builder.push(" AND ts <= ");
            builder.push_bind(until);
            push_server_ids(&mut builder, server_ids);
            builder.push(" GROUP BY server_id, date(ts + 28800, 'unixepoch')");
            Ok(builder.build_query_as().fetch_all(pool).await?)
        }

        let body_start = ceil_to(since, 3_600);
        let body_end = until - until.rem_euclid(3_600);
        let has_body = body_start < body_end;
        fn add(counts: &mut BTreeMap<(String, String), (i64, i64)>, row: DailyCounts) {
            let entry = counts.entry((row.server_id, row.day)).or_insert((0, 0));
            entry.0 += row.samples;
            entry.1 += row.online_samples;
        }

        let mut counts: BTreeMap<(String, String), (i64, i64)> = BTreeMap::new();

        // 7d 窗口内完整的整点小时读 60m rollup（168 行/台）；窗口首尾不足
        // 一小时的零头仍读 5m rollup，保证与原始表 / 旧 5m 路径逐日相等。
        if has_body {
            for row in rollup_days(pool, 3_600, body_start, body_end, false).await? {
                add(&mut counts, row);
            }
        }
        // 窗口短于 1 小时时只有一段零头；head / tail 不能重叠，否则同一批
        // 采样会被计两次。
        let (head_range, tail_range) = if has_body {
            (
                (since < body_start).then_some((since, body_start, false)),
                Some((body_end, until, true)),
            )
        } else {
            ((since < until).then_some((since, until, true)), None)
        };
        if let Some((from, to, inclusive)) = head_range {
            for row in rollup_days(pool, 300, from, to, inclusive).await? {
                add(&mut counts, row);
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            for row in rollup_days(pool, 300, from, to, inclusive).await? {
                add(&mut counts, row);
            }
        }

        // 整点主体没有 60m counts 的服务器整窗回退原始表；窗口首尾零头只让
        // 缺 5m 的那几台回退该零头，不把已命中 60m 的服务器重扫 7 天。
        let mut body_missing: BTreeSet<String> = BTreeSet::new();
        if has_body {
            body_missing.extend(
                servers_missing_rollup_samples(pool, 3_600, body_start, body_end, false).await?,
            );
        }
        if !body_missing.is_empty() {
            let missing: Vec<String> = body_missing.iter().cloned().collect();
            counts.retain(|(server_id, _), _| !missing.contains(server_id));
            for row in raw_days(pool, since, until, &missing).await? {
                add(&mut counts, row);
            }
        }
        let edge_missing = |ids: Vec<String>| -> Vec<String> {
            ids.into_iter()
                .filter(|id| !body_missing.contains(id))
                .collect()
        };
        if let Some((from, to, inclusive)) = head_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_days(pool, from, to, &missing).await? {
                add(&mut counts, row);
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_days(pool, from, to, &missing).await? {
                add(&mut counts, row);
            }
        }

        Ok(counts
            .into_iter()
            .map(
                |((server_id, day), (samples, online_samples))| ServerDailyBucket {
                    server_id,
                    day,
                    online_ratio: (samples > 0).then(|| online_samples as f64 / samples as f64),
                    samples,
                },
            )
            .collect())
    }

    /// `[since, until]` 内每台服务器按 UTC+8 自然日的 **6 小时段**聚合的公开可用率。
    ///
    /// 一次 `GROUP BY server_id, (ts + 28800) / 21600` 查完整个窗口，不按服务器
    /// 循环（没有 N+1）；只返回**有采样**的 `(server, 段)`，空段由接口层补
    /// `null` + `samples: 0`。
    ///
    /// * 段按 UTC+8 的 00–06 / 06–12 / 12–18 / 18–24 切分：先把时间戳加 8 小时
    ///   换成「本地秒」，整除 21600（6 小时）得到段序号，再乘回去并减 8 小时，
    ///   得到段起点的 UTC Unix 秒（与 `traffic_daily.day` 同一个固定偏移，
    ///   不引入 `chrono-tz`）；
    /// * `online_ratio = AVG(online)`，0..1；`samples` 是段内采样行数；
    /// * 与 `daily_buckets_all` 同窗口 `[since, until]`，因此 7 个自然日的
    ///   4 段之和正好等于对应日桶的样本数。
    ///
    /// 完整整点小时优先读 **60 分钟 rollup**（按 counts 加权），窗口首尾
    /// 零头用 5 分钟 rollup；主体缺 60m counts 的服务器整窗回退原始表，零头
    /// 缺 5m 的只回退零头。只统计 `public_visible = 1`。6 小时段与 60m 桶
    /// 边界对齐，段起点与原始表完全一致。
    pub async fn six_hour_buckets_all(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerSixHourBucket>> {
        use std::collections::{BTreeMap, BTreeSet};

        #[derive(sqlx::FromRow)]
        struct SixHourCounts {
            server_id: String,
            start_ts: i64,
            samples: i64,
            online_samples: i64,
        }

        /// 60 分钟 / 5 分钟 rollup 按 UTC+8 6 小时段汇总 counts。
        async fn rollup_segments(
            pool: &SqlitePool,
            step_secs: i64,
            since: i64,
            until: i64,
            inclusive_until: bool,
        ) -> anyhow::Result<Vec<SixHourCounts>> {
            let sql = if inclusive_until {
                "SELECT server_id,
                        (((ts + 28800) / 21600) * 21600) - 28800 AS start_ts,
                        SUM(samples) AS samples, SUM(online_samples) AS online_samples
                   FROM server_metric_rollups
                  WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts <= ?
                    AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                  GROUP BY server_id, (ts + 28800) / 21600"
            } else {
                "SELECT server_id,
                        (((ts + 28800) / 21600) * 21600) - 28800 AS start_ts,
                        SUM(samples) AS samples, SUM(online_samples) AS online_samples
                   FROM server_metric_rollups
                  WHERE step_secs = ? AND samples > 0 AND ts >= ? AND ts < ?
                    AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                  GROUP BY server_id, (ts + 28800) / 21600"
            };
            Ok(sqlx::query_as(sql)
                .bind(step_secs)
                .bind(since)
                .bind(until)
                .fetch_all(pool)
                .await?)
        }

        /// 原始 1 分钟表按 6 小时段汇总 counts（缺口服务器回退用）。
        async fn raw_segments(
            pool: &SqlitePool,
            since: i64,
            until: i64,
            server_ids: &[String],
        ) -> anyhow::Result<Vec<SixHourCounts>> {
            if server_ids.is_empty() {
                return Ok(Vec::new());
            }
            let mut builder = sqlx::QueryBuilder::new(
                "SELECT server_id,
                        (((ts + 28800) / 21600) * 21600) - 28800 AS start_ts,
                        COUNT(*) AS samples, SUM(online) AS online_samples
                   FROM server_samples
                  WHERE ts >= ",
            );
            builder.push_bind(since);
            builder.push(" AND ts <= ");
            builder.push_bind(until);
            push_server_ids(&mut builder, server_ids);
            builder.push(" GROUP BY server_id, (ts + 28800) / 21600");
            Ok(builder.build_query_as().fetch_all(pool).await?)
        }

        let body_start = ceil_to(since, 3_600);
        let body_end = until - until.rem_euclid(3_600);
        let has_body = body_start < body_end;
        fn add(counts: &mut BTreeMap<(String, i64), (i64, i64)>, row: SixHourCounts) {
            let entry = counts
                .entry((row.server_id, row.start_ts))
                .or_insert((0, 0));
            entry.0 += row.samples;
            entry.1 += row.online_samples;
        }

        let mut counts: BTreeMap<(String, i64), (i64, i64)> = BTreeMap::new();

        if has_body {
            for row in rollup_segments(pool, 3_600, body_start, body_end, false).await? {
                add(&mut counts, row);
            }
        }
        let (head_range, tail_range) = if has_body {
            (
                (since < body_start).then_some((since, body_start, false)),
                Some((body_end, until, true)),
            )
        } else {
            ((since < until).then_some((since, until, true)), None)
        };
        if let Some((from, to, inclusive)) = head_range {
            for row in rollup_segments(pool, 300, from, to, inclusive).await? {
                add(&mut counts, row);
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            for row in rollup_segments(pool, 300, from, to, inclusive).await? {
                add(&mut counts, row);
            }
        }

        let mut body_missing: BTreeSet<String> = BTreeSet::new();
        if has_body {
            body_missing.extend(
                servers_missing_rollup_samples(pool, 3_600, body_start, body_end, false).await?,
            );
        }
        if !body_missing.is_empty() {
            let missing: Vec<String> = body_missing.iter().cloned().collect();
            counts.retain(|(server_id, _), _| !missing.contains(server_id));
            for row in raw_segments(pool, since, until, &missing).await? {
                add(&mut counts, row);
            }
        }
        let edge_missing = |ids: Vec<String>| -> Vec<String> {
            ids.into_iter()
                .filter(|id| !body_missing.contains(id))
                .collect()
        };
        if let Some((from, to, inclusive)) = head_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_segments(pool, from, to, &missing).await? {
                add(&mut counts, row);
            }
        }
        if let Some((from, to, inclusive)) = tail_range {
            let missing =
                edge_missing(servers_missing_rollup_samples(pool, 300, from, to, inclusive).await?);
            for row in raw_segments(pool, from, to, &missing).await? {
                add(&mut counts, row);
            }
        }

        Ok(counts
            .into_iter()
            .map(
                |((server_id, start_ts), (samples, online_samples))| ServerSixHourBucket {
                    server_id,
                    start_ts,
                    online_ratio: (samples > 0).then(|| online_samples as f64 / samples as f64),
                    samples,
                },
            )
            .collect())
    }

    /// `[since, until]` 内每台服务器按整点小时聚合的公开趋势 + 中断采样数。
    ///
    /// **读路径**：优先读 60 分钟 rollup（迁移 0083 的在线口径列），一次
    /// `WHERE step_secs = 3600 AND ts >= ? AND ts <= ?` 查完整个窗口，不按
    /// 服务器循环（没有 N+1）；只返回**有数据**的 (server, 小时)，空小时由
    /// 接口层补 `null`。60 分钟桶与接口层的 24 个整点桶逐项对齐，不需要再
    /// 分组。
    ///
    /// * 速率取该小时**在线采样**的 `AVG(rx_bps)` / `AVG(tx_bps)`：rollup 的
    ///   `rx_bps_online` / `tx_bps_online` 就是 5 分钟在线均值按在线采样数
    ///   加权到整小时的结果，SQLite 的 `AVG` 自动跳过 NULL，因此旧 Agent 不会
    ///   把均值拉低成 0；离线采样不参与——它带的是掉线前最后一帧，算进去会
    ///   画出「机器已离线、曲线还在跑流量」，与全局 `series`（只统计
    ///   `online = 1`）保持同一口径；
    /// * 延迟取 `ROUND(latency_ms)`，NULL 不参与平均；
    /// * `outage_secs = offline_secs`（60m 行由 5m 行的 `sample_secs` 累加），
    ///   调用方除以 60 得到中断分钟数。旧 300 秒行按 5 分钟、新 60 秒行按
    ///   1 分钟计，与原始表按真实时长统计同口径。
    ///
    /// **按小时回退**：`metrics_version < 1` 的旧行（0083 之前写入）、
    /// `samples > online_samples` 但 `offline_secs = 0` 的迁移 0084 旧行，
    /// 或没有 60m 行的一小时，只有这一小时回退到 1 分钟原始表并按
    /// `sample_secs` 求和；60m 行存在且口径完整时，即使三列都是 NULL（旧
    /// Agent 没有上报）也直接用 rollup 结果，不再回退。回退只查「确实有缺口
    /// 的服务器」，并按 `(server_id, 小时)` 精确合并，不会用原始表覆盖已有
    /// rollup 的小时。
    pub async fn hourly_series_all(
        pool: &SqlitePool,
        since: i64,
        until: i64,
    ) -> anyhow::Result<Vec<ServerHourlySeriesBucket>> {
        use std::collections::{BTreeMap, BTreeSet};

        #[derive(sqlx::FromRow)]
        struct RollupRow {
            server_id: String,
            ts: i64,
            rate_rx_bps: Option<f64>,
            rate_tx_bps: Option<f64>,
            latency_ms: Option<f64>,
            samples: i64,
            online_samples: i64,
            offline_secs: i64,
            metrics_version: i64,
        }

        #[derive(sqlx::FromRow)]
        struct RawRow {
            server_id: String,
            ts: i64,
            rate_rx_bps: Option<f64>,
            rate_tx_bps: Option<f64>,
            latency_ms: Option<i64>,
            outage_secs: i64,
        }

        /// 旧 rollup 行（迁移 0084 之前）没有离线时长：`offline_secs = 0`
        /// 但确实有离线采样。它不能被当成「0 分钟中断」，必须回退原始表。
        fn has_unknown_offline_secs(samples: i64, online_samples: i64, offline_secs: i64) -> bool {
            offline_secs == 0 && samples > online_samples
        }

        let mut buckets: BTreeMap<(String, i64), ServerHourlySeriesBucket> = BTreeMap::new();

        // 窗口覆盖的整点桶（两端向下对齐）。`since` 不在整点时，第一桶只
        // 覆盖窗口内的后半段：这一小时必须先回退原始表，因为 60m rollup 行
        // 会把 `since` 之前的采样也算进 outage，导致 24h 中断分钟数偏大。
        let first_hour = since - since.rem_euclid(3_600);
        let last_hour = until - until.rem_euclid(3_600);
        let has_leading_partial = first_hour < since;

        let mut covered: BTreeSet<(String, i64)> = BTreeSet::new();
        for row in sqlx::query_as::<_, RollupRow>(
            "SELECT server_id, ts,
                    rx_bps_online AS rate_rx_bps,
                    tx_bps_online AS rate_tx_bps,
                    latency_ms,
                    samples, online_samples, offline_secs, metrics_version
               FROM server_metric_rollups
              WHERE step_secs = 3600 AND ts >= ? AND ts <= ?
                AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)",
        )
        .bind(first_hour)
        .bind(last_hour)
        .fetch_all(pool)
        .await?
        {
            if row.metrics_version < 1
                || row.samples <= 0
                || has_unknown_offline_secs(row.samples, row.online_samples, row.offline_secs)
            {
                continue;
            }
            covered.insert((row.server_id.clone(), row.ts));
            if has_leading_partial && row.ts == first_hour {
                // 首桶只覆盖窗口的一部分，交给原始表按 `ts >= since` 精确统计。
                continue;
            }
            buckets.insert(
                (row.server_id.clone(), row.ts),
                ServerHourlySeriesBucket {
                    server_id: row.server_id,
                    ts: row.ts,
                    rate_rx_bps: row.rate_rx_bps,
                    rate_tx_bps: row.rate_tx_bps,
                    latency_ms: row.latency_ms.map(|value| value.round() as i64),
                    outage_secs: row.offline_secs.max(0),
                },
            );
        }

        // 每台公开服务器 × 窗口内每个整点桶：没有「新口径 rollup 行」的小时
        // 才回退原始表。这样 rollup 表为空 / 刚升级 / 某台服务器缺行时，
        // 只有缺失的小时走原始查询，已有 rollup 的小时不会被覆盖。
        let visible: Vec<String> =
            sqlx::query_scalar("SELECT id FROM servers WHERE public_visible = 1 ORDER BY id")
                .fetch_all(pool)
                .await?;
        let mut fallback_servers: BTreeSet<String> = BTreeSet::new();
        let mut fallback_keys: BTreeSet<(String, i64)> = BTreeSet::new();

        // 窗口首小时只占一部分（`since` 不在整点）：60m 行会把 `since` 之前的
        // 采样也算进 outage。这里改用 5m rollup 只统计 `[since, 小时末]` 的
        // 桶，既保持 5 分钟桶起点精度，又不必为 1000 台服务器扫一遍 24h 原始
        // 表。首小时不在公开页的 24 个整点桶里，速率 / 延迟只用于保持仓储层
        // 输出完整。5m 行缺失或仍是 0083 之前的旧行时，这一小时回退原始表。
        let mut leading_covered: BTreeSet<String> = BTreeSet::new();
        if has_leading_partial && first_hour <= last_hour {
            #[derive(sqlx::FromRow)]
            struct LeadingRow {
                server_id: String,
                samples: i64,
                online_samples: i64,
                offline_secs: i64,
                rate_rx_bps: Option<f64>,
                rate_tx_bps: Option<f64>,
                latency_ms: Option<f64>,
                metrics_version: i64,
            }

            let leading: Vec<LeadingRow> = sqlx::query_as(
                "SELECT server_id,
                        SUM(samples) AS samples,
                        SUM(online_samples) AS online_samples,
                        SUM(offline_secs) AS offline_secs,
                        CASE WHEN SUM(CASE WHEN rx_bps_online IS NOT NULL
                                            THEN online_samples ELSE 0 END) > 0
                             THEN SUM(rx_bps_online * online_samples)
                                  / SUM(CASE WHEN rx_bps_online IS NOT NULL
                                             THEN online_samples ELSE 0 END)
                        END AS rate_rx_bps,
                        CASE WHEN SUM(CASE WHEN tx_bps_online IS NOT NULL
                                            THEN online_samples ELSE 0 END) > 0
                             THEN SUM(tx_bps_online * online_samples)
                                  / SUM(CASE WHEN tx_bps_online IS NOT NULL
                                             THEN online_samples ELSE 0 END)
                        END AS rate_tx_bps,
                        CASE WHEN SUM(CASE WHEN latency_ms IS NOT NULL
                                            THEN online_samples ELSE 0 END) > 0
                             THEN SUM(latency_ms * online_samples)
                                  / SUM(CASE WHEN latency_ms IS NOT NULL
                                             THEN online_samples ELSE 0 END)
                        END AS latency_ms,
                        MAX(metrics_version) AS metrics_version
                   FROM server_metric_rollups
                  WHERE step_secs = 300 AND ts >= ? AND ts <= ? AND ts < ?
                    AND server_id IN (SELECT id FROM servers WHERE public_visible = 1)
                  GROUP BY server_id",
            )
            .bind(since)
            .bind(until)
            .bind(first_hour + 3_600)
            .fetch_all(pool)
            .await?;
            for row in leading {
                if row.metrics_version < 1
                    || row.samples <= 0
                    || has_unknown_offline_secs(row.samples, row.online_samples, row.offline_secs)
                {
                    continue;
                }
                leading_covered.insert(row.server_id.clone());
                buckets.insert(
                    (row.server_id.clone(), first_hour),
                    ServerHourlySeriesBucket {
                        server_id: row.server_id,
                        ts: first_hour,
                        rate_rx_bps: row.rate_rx_bps,
                        rate_tx_bps: row.rate_tx_bps,
                        latency_ms: row.latency_ms.map(|value| value.round() as i64),
                        outage_secs: row.offline_secs.max(0),
                    },
                );
            }
            for server_id in &visible {
                if !leading_covered.contains(server_id) {
                    fallback_servers.insert(server_id.clone());
                    fallback_keys.insert((server_id.clone(), first_hour));
                }
            }
        }

        if first_hour <= last_hour {
            let first_full_hour = if has_leading_partial {
                first_hour + 3_600
            } else {
                first_hour
            };
            for server_id in &visible {
                let mut hour = first_full_hour;
                while hour <= last_hour {
                    if !covered.contains(&(server_id.clone(), hour)) {
                        fallback_servers.insert(server_id.clone());
                        fallback_keys.insert((server_id.clone(), hour));
                    }
                    hour += 3_600;
                }
            }
        }

        // 只对「有缺口的小时」回退原始表：先按服务器过滤，再在内存里按
        // `(server_id, 小时)` 精确挑出缺失的桶。已有 rollup 的小时不会被覆盖。
        if !fallback_keys.is_empty() {
            let server_ids: Vec<String> = fallback_servers.into_iter().collect();
            let mut builder = sqlx::QueryBuilder::new(
                "SELECT server_id,
                        (ts / 3600) * 3600 AS ts,
                        AVG(CASE WHEN online = 1 THEN rx_bps END) AS rate_rx_bps,
                        AVG(CASE WHEN online = 1 THEN tx_bps END) AS rate_tx_bps,
                        CAST(ROUND(AVG(CASE WHEN online = 1 THEN latency_ms END)) AS INTEGER) AS latency_ms,
                        SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END) AS outage_secs
                   FROM server_samples
                  WHERE ts >= ",
            );
            builder.push_bind(since);
            builder.push(" AND ts <= ");
            builder.push_bind(until);
            push_server_ids(&mut builder, &server_ids);
            builder.push(" GROUP BY server_id, (ts / 3600) * 3600");
            for row in builder.build_query_as::<RawRow>().fetch_all(pool).await? {
                if fallback_keys.remove(&(row.server_id.clone(), row.ts)) {
                    buckets.insert(
                        (row.server_id.clone(), row.ts),
                        ServerHourlySeriesBucket {
                            server_id: row.server_id,
                            ts: row.ts,
                            rate_rx_bps: row.rate_rx_bps,
                            rate_tx_bps: row.rate_tx_bps,
                            latency_ms: row.latency_ms,
                            outage_secs: row.outage_secs,
                        },
                    );
                }
            }
        }

        Ok(buckets.into_values().collect())
    }

    #[cfg(test)]
    mod tests {
        use super::super::server_metrics;
        use super::super::servers;
        use super::*;
        use crate::Db;

        async fn setup() -> (SqlitePool, String) {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let (server, _) = servers::create(&db.pool, "香港-01", "10.0.0.1", "external")
                .await
                .unwrap();
            (db.pool, server.id)
        }

        async fn sample(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            online: bool,
            load1: f64,
            mem: (i64, i64),
            disk: (i64, i64),
        ) {
            // `update_health` 本身会把服务器标成 online（心跳语义），所以离线
            // 样本必须放在它之后再改状态，否则永远采不到 online = 0。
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
            record_round(pool, ts).await.unwrap();
        }

        /// 直接写一条指定服务器 / 时间 / 在线状态的采样。
        ///
        /// 公开聚合测试需要给不同服务器写不同历史，不能走 `record_round`
        /// （它会按 `servers` 当前状态把所有服务器都抄一行）。默认按**新采样**
        /// 写 60 秒；模拟 0.19.9 的 300 秒旧行用 [`insert_legacy_sample`]。
        async fn insert_sample(pool: &SqlitePool, server_id: &str, ts: i64, online: bool) {
            insert_sample_with_secs(pool, server_id, ts, online, SAMPLE_INTERVAL_SECS).await;
        }

        /// 写一条 0.19.9 及更早版本的 300 秒旧采样（升级首日混合窗口用）。
        async fn insert_legacy_sample(pool: &SqlitePool, server_id: &str, ts: i64, online: bool) {
            insert_sample_with_secs(pool, server_id, ts, online, 300).await;
        }

        async fn insert_sample_with_secs(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            online: bool,
            sample_secs: i64,
        ) {
            sqlx::query(
                "INSERT INTO server_samples
                    (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                     disk_used, disk_total, rx_bps, tx_bps)
                 VALUES (?, ?, ?, ?, 1.0, 100, 200, 10, 100, 1000, 500)
                 ON CONFLICT(server_id, ts) DO UPDATE SET
                    sample_secs = excluded.sample_secs,
                    online = excluded.online",
            )
            .bind(server_id)
            .bind(ts)
            .bind(sample_secs)
            .bind(i64::from(online))
            .execute(pool)
            .await
            .unwrap();
        }

        /// 采样对齐到 1 分钟；同一分钟重复执行只覆盖一行。
        #[tokio::test]
        async fn record_round_aligns_to_one_minute_and_upserts_the_same_bucket() {
            let (pool, server_id) = setup().await;
            assert_eq!(SAMPLE_INTERVAL_SECS, 60, "1 分钟采样是产品口径");
            assert_eq!(align_ts(0), 0);
            assert_eq!(align_ts(59), 0);
            assert_eq!(align_ts(60), 60);
            assert_eq!(align_ts(179), 120, "向下对齐，不四舍五入");

            record_round(&pool, 61).await.unwrap();
            record_round(&pool, 119).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            assert_eq!(rows.len(), 1, "同一 60 秒窗口只能有一行（upsert）");
            assert_eq!(rows[0].ts, 60, "ts 必须对齐到整分钟");
        }

        /// 新采样写 60 秒；升级时同一时间戳若已有 300 秒旧行，upsert 必须把
        /// `sample_secs` 同步成 60，不能留下旧时长。
        #[tokio::test]
        async fn record_round_writes_and_upserts_sample_secs_to_one_minute() {
            let (pool, server_id) = setup().await;

            // 新行：60 秒。
            record_round(&pool, 60).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            assert_eq!(rows[0].sample_secs, 60);

            // 模拟升级现场：同一 ts 上已有一条 300 秒旧行。
            sqlx::query(
                "UPDATE server_samples SET sample_secs = 300 WHERE server_id = ? AND ts = 60",
            )
            .bind(&server_id)
            .execute(&pool)
            .await
            .unwrap();
            record_round(&pool, 90).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].ts, 60);
            assert_eq!(rows[0].sample_secs, 60, "upsert 必须同步时长");
        }

        /// `record_round` 把 `servers` 当前的 CPU / 连接数 / 进程数抄进样本；
        /// NULL 原样保留，**绝不写 0**。
        #[tokio::test]
        async fn record_round_copies_cpu_conn_process_and_keeps_unknown_null() {
            let (pool, server_id) = setup().await;

            // 旧 Agent：三个字段都是 NULL。
            record_round(&pool, 120).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].cpu_percent, None);
            assert_eq!(rows[0].conn_count, None);
            assert_eq!(rows[0].process_count, None);

            // 新 Agent 上报数值（含真实的 0）：下一分钟原样抄进样本。
            servers::update_health(
                &pool,
                &server_id,
                "0.9.0",
                &servers::HealthSnapshot {
                    cpu_percent: Some(42.5),
                    conn_count: Some(0),
                    process_count: Some(512),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            record_round(&pool, 180).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            let latest = rows.last().unwrap();
            assert_eq!(latest.ts, 180);
            assert_eq!(latest.cpu_percent, Some(42.5));
            assert_eq!(
                latest.conn_count,
                Some(0),
                "0 条连接是真实读数，采样不能写成 NULL 或其它值"
            );
            assert_eq!(latest.process_count, Some(512));
        }

        /// 在线 → 离线：离线行仍写 `online = 0`，但 CPU / 连接数 / 进程数必须
        /// 为 NULL，不能把掉线前的残值抄进历史；load / 内存 / 硬盘保持原口径。
        #[tokio::test]
        async fn record_round_nulls_cpu_conn_process_when_offline() {
            let (pool, server_id) = setup().await;
            let health = servers::HealthSnapshot {
                load1: 1.5,
                cpu_percent: Some(55.0),
                conn_count: Some(42),
                process_count: Some(300),
                mem_used: 100,
                mem_total: 200,
                disk_used: 10,
                disk_total: 100,
                ..Default::default()
            };

            // 在线：三个指标原样抄进采样。
            servers::update_health(&pool, &server_id, "1.0.0", &health)
                .await
                .unwrap();
            servers::mark_online(&pool, &server_id).await.unwrap();
            record_round(&pool, 120).await.unwrap();
            let online = list(&pool, &server_id, 0).await.unwrap();
            assert_eq!(online[0].cpu_percent, Some(55.0));
            assert_eq!(online[0].conn_count, Some(42));
            assert_eq!(online[0].process_count, Some(300));

            // 离线：servers 里仍是掉线前的 55% / 42 / 300，采样行必须是 NULL。
            servers::mark_offline(&pool, &server_id).await.unwrap();
            record_round(&pool, 180).await.unwrap();
            let rows = list(&pool, &server_id, 0).await.unwrap();
            let offline = rows.last().unwrap();
            assert!(!offline.online, "离线时段仍要落 online = 0：{offline:?}");
            assert_eq!(offline.cpu_percent, None, "CPU 残值不能进入离线行");
            assert_eq!(offline.conn_count, None, "连接数残值不能进入离线行");
            assert_eq!(offline.process_count, None, "进程数残值不能进入离线行");
            assert!(
                (offline.load1 - 1.5).abs() < f64::EPSILON
                    && offline.mem_used == 100
                    && offline.disk_used == 10,
                "load / 内存 / 硬盘保持既有 COALESCE 口径：{offline:?}"
            );
        }

        /// 异常检测读样本时排除 `online = 0`：升级前存量离线行仍可能带残值，
        /// 不能靠 `record_round` 的新写法兜底。`recent_conn` 同时带回 ts，供
        /// 规则层锚定基线窗口。
        #[tokio::test]
        async fn recent_samples_skip_offline_residual_rows_and_keep_conn_ts() {
            let (pool, server_id) = setup().await;
            for (ts, online, cpu, conn) in [
                (60_i64, 0_i64, Some(99.0), Some(999_i64)),
                (120, 1, Some(10.0), Some(10)),
                (180, 0, Some(98.0), Some(998)),
                (240, 1, Some(20.0), Some(20)),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples
                        (server_id, ts, online, load1, mem_used, mem_total,
                         disk_used, disk_total, cpu_percent, conn_count, process_count)
                     VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?)",
                )
                .bind(&server_id)
                .bind(ts)
                .bind(online)
                .bind(cpu)
                .bind(conn)
                .bind(conn)
                .execute(&pool)
                .await
                .unwrap();
            }

            assert_eq!(
                recent_cpu(&pool, &server_id, 10).await.unwrap(),
                vec![Some(20.0), Some(10.0)],
                "离线残值不能进入 CPU 窗口"
            );
            let conns = recent_conn(&pool, &server_id, 10).await.unwrap();
            assert_eq!(
                conns,
                vec![
                    crate::server_anomaly::ConnSample {
                        ts: 240,
                        conn_count: Some(20)
                    },
                    crate::server_anomaly::ConnSample {
                        ts: 120,
                        conn_count: Some(10)
                    },
                ],
                "连接窗口只含在线样本，且 ts 必须保留"
            );
            assert_eq!(
                conn_baseline(&pool, &server_id, 0, 200).await.unwrap(),
                Some(10.0),
                "基线查询同样排除离线残值"
            );
        }

        /// 公开迷你图仍是 5 分钟桶：桶内 5 条 1 分钟采样先按服务器取平均，
        /// 再跨服务器求和，速率不能被 SUM 成 5 倍；延迟按采样数加权。
        #[tokio::test]
        async fn series_buckets_average_minute_samples_within_five_minute_buckets() {
            let (pool, server_id) = setup().await;
            for (index, latency) in [10, 20, 30, 40, 50].into_iter().enumerate() {
                sqlx::query(
                    "INSERT INTO server_samples
                        (server_id, ts, online, load1, rx_bps, tx_bps, latency_ms)
                     VALUES (?, ?, 1, 0, 1000, 500, ?)",
                )
                .bind(&server_id)
                .bind(index as i64 * 60)
                .bind(latency)
                .execute(&pool)
                .await
                .unwrap();
            }

            let rows = series_buckets(&pool, 0, 300).await.unwrap();
            assert_eq!(rows.len(), 1, "{rows:?}");
            assert_eq!(rows[0].ts, 0, "ts 对齐到 5 分钟桶起点");
            assert_eq!(
                rows[0].rate_rx_bps,
                Some(1000.0),
                "5 条同值采样取平均后仍是 1000，不能 SUM 成 5000"
            );
            assert_eq!(rows[0].rate_tx_bps, Some(500.0));
            assert_eq!(rows[0].latency_ms, Some(30), "延迟按采样数加权平均");
        }

        /// 桶按请求宽度聚合；`online` 用多数（平局算在线）；空桶由接口层补
        /// `null`，仓储不伪造 0；分母为 0 的 mem/disk 返回 NULL 而不是 0。
        #[tokio::test]
        async fn health_buckets_aggregate_levels_and_leave_zero_denominators_null() {
            let (pool, server_id) = setup().await;
            let now = crate::time::now();
            let hour_a = now - now.rem_euclid(3600) - 7200;
            let hour_b = hour_a + 3600;
            let hour_c = hour_b + 3600;

            // A：1 在线 + 1 离线 = 平局，按「在线」处理；load / mem / disk 取平均。
            sample(
                &pool,
                &server_id,
                hour_a + 300,
                true,
                1.0,
                (50, 100),
                (20, 100),
            )
            .await;
            sample(
                &pool,
                &server_id,
                hour_a + 600,
                false,
                3.0,
                (25, 100),
                (40, 100),
            )
            .await;
            // B：1 在线 + 2 离线 = 少数，判离线；一次 mem_total=0 不参与平均。
            sample(
                &pool,
                &server_id,
                hour_b + 300,
                true,
                2.0,
                (30, 100),
                (60, 100),
            )
            .await;
            sample(&pool, &server_id, hour_b + 600, false, 2.0, (0, 0), (0, 0)).await;
            sample(
                &pool,
                &server_id,
                hour_b + 900,
                false,
                2.0,
                (40, 100),
                (80, 100),
            )
            .await;

            let rows = health_buckets(&pool, hour_a, hour_c, 3600).await.unwrap();
            assert_eq!(rows.len(), 2, "只返回有采样的桶：{rows:?}");
            assert_eq!(rows[0].server_id, server_id);
            assert_eq!(rows[0].ts, hour_a);
            assert_eq!(rows[0].samples, 2);
            assert_eq!(rows[0].online_samples, 1, "1/2 平局在接口层算在线");
            assert!((rows[0].load1 - 2.0).abs() < 1e-9);
            assert!((rows[0].mem_ratio.unwrap() - 0.375).abs() < 1e-9);
            assert!((rows[0].disk_ratio.unwrap() - 0.30).abs() < 1e-9);

            assert_eq!(rows[1].ts, hour_b);
            assert_eq!(rows[1].samples, 3);
            assert_eq!(rows[1].online_samples, 1);
            assert!((rows[1].mem_ratio.unwrap() - 0.35).abs() < 1e-9);
            assert!((rows[1].disk_ratio.unwrap() - 0.70).abs() < 1e-9);
        }

        /// 24h 概览优先读 5 分钟 rollup：计数 / 可用率与原始表一致；rollup
        /// 缺失（升级首轮、旧行 samples=0）时逐台回退原始表。
        #[tokio::test]
        async fn health_queries_prefer_rollup_counts_and_fall_back_to_raw() {
            let (pool, server_id) = setup().await;
            let base = 1_800_000_000_i64; // 可被 3600 整除
            let now = base + 3_600;
            for minute in 0..12_i64 {
                insert_sample(
                    &pool,
                    &server_id,
                    base + minute * SAMPLE_INTERVAL_SECS,
                    true,
                )
                .await;
            }

            // rollup 还没有行：两条查询都读原始表。
            let raw_summary = health_summary_filtered(&pool, base, now, None)
                .await
                .unwrap();
            let raw_buckets = health_buckets_filtered(&pool, base, now, 3_600, None)
                .await
                .unwrap();

            server_metrics::rollup_round(&pool, now).await.unwrap();

            // rollup 已有 counts：bucket 路径完全不读原始表，结果与原始表一致。
            let rolled_summary = health_summary_filtered(&pool, base, now, None)
                .await
                .unwrap();
            let rolled_buckets = health_buckets_filtered(&pool, base, now, 3_600, None)
                .await
                .unwrap();
            assert_eq!(rolled_summary, raw_summary);
            assert_eq!(rolled_buckets.len(), raw_buckets.len());
            for (rolled, raw) in rolled_buckets.iter().zip(raw_buckets.iter()) {
                assert_eq!(rolled.server_id, raw.server_id);
                assert_eq!(rolled.ts, raw.ts);
                assert_eq!(rolled.samples, raw.samples);
                assert_eq!(rolled.online_samples, raw.online_samples);
                assert!((rolled.load1 - raw.load1).abs() < 1e-9);
                assert!((rolled.mem_ratio.unwrap() - raw.mem_ratio.unwrap()).abs() < 1e-9);
                assert!((rolled.disk_ratio.unwrap() - raw.disk_ratio.unwrap()).abs() < 1e-9);
            }

            // 筛选只覆盖选中的服务器。
            let only = vec![server_id.clone()];
            let filtered = health_buckets_filtered(&pool, base, now, 3_600, Some(&only))
                .await
                .unwrap();
            assert_eq!(filtered, rolled_buckets);

            // 旧 rollup 行（samples = 0）不能当成可用数据：该服务器回退原始表。
            sqlx::query("UPDATE server_metric_rollups SET samples = 0, online_samples = 0")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                health_buckets_filtered(&pool, base, now, 3_600, None)
                    .await
                    .unwrap(),
                raw_buckets
            );
            assert_eq!(
                health_summary_filtered(&pool, base, now, None)
                    .await
                    .unwrap(),
                raw_summary
            );
        }

        /// 迁移 0089：rollup 的 `disk_ratio_max` 是桶内单条采样的最坏比例，
        /// 窗口 MAX 必须与原始表完全一致；旧行缺这一列时回退原始表。
        #[tokio::test]
        async fn health_summary_rollup_keeps_the_raw_worst_disk_semantics() {
            let (pool, server_id) = setup().await;
            let base = 1_800_000_000_i64; // 可被 3600 整除
            let now = base + 3_600;
            for (minute, disk_used, disk_total) in [
                (0_i64, 10_i64, 100_i64),
                (60, 90, 100),
                (120, 95, 100),
                (180, 0, 0), // 分母为 0：既不参与，也不能把最坏值拉回 0。
                (240, 50, 100),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples
                        (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                         disk_used, disk_total)
                     VALUES (?, ?, 60, 1, 1.0, 100, 200, ?, ?)",
                )
                .bind(&server_id)
                .bind(base + minute)
                .bind(disk_used)
                .bind(disk_total)
                .execute(&pool)
                .await
                .unwrap();
            }

            let raw = health_summary_filtered(&pool, base, now, None)
                .await
                .unwrap();
            server_metrics::rollup_round(&pool, now).await.unwrap();
            let rolled = health_summary_filtered(&pool, base, now, None)
                .await
                .unwrap();
            assert_eq!(rolled, raw, "rollup 的可用率 + 磁盘峰值必须与原始表一致");
            assert!((raw[0].worst_disk_ratio.unwrap() - 0.95).abs() < 1e-9);

            // 0089 之前的旧行没有 disk_ratio_max：该服务器回退原始表。
            sqlx::query("UPDATE server_metric_rollups SET disk_ratio_max = NULL")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                health_summary_filtered(&pool, base, now, None)
                    .await
                    .unwrap(),
                raw
            );
        }

        /// 24h 汇总一次 GROUP BY 算完：样本数用于加权，最坏磁盘取单次采样最大值。
        #[tokio::test]
        async fn health_summary_keeps_sample_counts_and_worst_disk() {
            let (pool, server_id) = setup().await;
            let now = crate::time::now();
            let hour = now - now.rem_euclid(3600);
            sample(
                &pool,
                &server_id,
                hour - 3600 + 300,
                true,
                1.0,
                (10, 100),
                (10, 100),
            )
            .await;
            sample(
                &pool,
                &server_id,
                hour - 3600 + 600,
                true,
                2.0,
                (20, 100),
                (91, 100),
            )
            .await;
            sample(
                &pool,
                &server_id,
                hour - 3600 + 900,
                false,
                3.0,
                (30, 100),
                (0, 0),
            )
            .await;

            let rows = health_summary(&pool, now - 86_400, now).await.unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].samples, 3);
            assert_eq!(rows[0].online_samples, 2);
            assert!(
                (rows[0].worst_disk_ratio.unwrap() - 0.91).abs() < 1e-9,
                "分母为 0 的采样不能把最坏值拉回 0：{rows:?}"
            );

            let empty = health_summary(&pool, 0, 1).await.unwrap();
            assert!(empty.is_empty(), "窗口内没有采样时返回空数组");
        }

        /// 带服务器筛选的两条查询：只返回选中服务器；空数组不查库、直接空结果。
        #[tokio::test]
        async fn health_queries_filter_by_server_ids_and_empty_filter_is_empty() {
            let (pool, first) = setup().await;
            let (second, _) = servers::create(&pool, "日本-01", "10.0.0.2", "external")
                .await
                .unwrap();
            let now = crate::time::now();
            let hour = now - now.rem_euclid(3600);
            // 两台在同一个小时各一条采样，在线状态与磁盘不同。
            sample(&pool, &first, hour - 3600, true, 1.0, (10, 100), (10, 100)).await;
            sample(
                &pool,
                &second.id,
                hour - 3600,
                false,
                2.0,
                (20, 100),
                (95, 100),
            )
            .await;

            let only_first = vec![first.clone()];
            let summary = health_summary_filtered(&pool, now - 86_400, now, Some(&only_first))
                .await
                .unwrap();
            assert_eq!(summary.len(), 1, "只返回选中服务器：{summary:?}");
            assert_eq!(summary[0].server_id, first);
            assert_eq!(summary[0].samples, 1);
            assert_eq!(summary[0].online_samples, 1);

            let both = vec![first.clone(), second.id.clone()];
            let summary = health_summary_filtered(&pool, now - 86_400, now, Some(&both))
                .await
                .unwrap();
            assert_eq!(summary.len(), 2);
            let buckets =
                health_buckets_filtered(&pool, hour - 3600, hour, 3600, Some(&only_first))
                    .await
                    .unwrap();
            assert!(
                buckets.iter().all(|row| row.server_id == first),
                "桶查询也必须只返回选中服务器：{buckets:?}"
            );

            let empty: &[String] = &[];
            let summary = health_summary_filtered(&pool, now - 86_400, now, Some(empty))
                .await
                .unwrap();
            assert!(summary.is_empty(), "空筛选 = 空结果，不回落全站");
            let buckets = health_buckets_filtered(&pool, hour - 3600, hour, 3600, Some(empty))
                .await
                .unwrap();
            assert!(buckets.is_empty(), "空筛选 = 空结果，不回落全站");
        }

        /// 直接写一条带延迟的 1 分钟采样（`uptime_metrics` 测试用）。
        async fn insert_latency_sample(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            online: bool,
            latency_ms: Option<i64>,
        ) {
            sqlx::query(
                "INSERT INTO server_samples
                    (server_id, ts, sample_secs, online, latency_ms)
                 VALUES (?, ?, 60, ?, ?)
                 ON CONFLICT(server_id, ts) DO UPDATE SET
                    online = excluded.online,
                    latency_ms = excluded.latency_ms",
            )
            .bind(server_id)
            .bind(ts)
            .bind(i64::from(online))
            .bind(latency_ms)
            .execute(pool)
            .await
            .unwrap();
        }

        /// 「我的节点状态」的 24h 指标优先读 5 分钟 rollup：计数 / 可用率 /
        /// 在线延迟都与原始表一致；没有 rollup 时回退原始表，空筛选不查库。
        #[tokio::test]
        async fn uptime_metrics_prefers_rollup_and_matches_raw() {
            let (pool, server_id) = setup().await;
            let base = 1_800_000_000_i64; // 可被 300 整除
            let now = base + 3_600;
            for (offset, online, latency) in [
                (0_i64, true, Some(30_i64)),
                (60, true, Some(50)),
                (120, true, Some(70)),
                // 在线但探测失败：延迟 NULL，仍进入 online_samples 分母。
                (300, true, None),
                (360, false, Some(999)),
                (600, true, Some(100)),
            ] {
                insert_latency_sample(&pool, &server_id, base + offset, online, latency).await;
            }

            let raw = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(raw.len(), 1, "{raw:?}");
            assert_eq!(raw[0].samples, 6);
            assert_eq!(raw[0].online_samples, 5);
            assert_eq!(raw[0].latency_ms, Some(63), "在线采样平均 62.5 → 63");

            server_metrics::rollup_round(&pool, now).await.unwrap();
            let rolled = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(rolled, raw, "rollup 的计数 / 延迟必须与原始表一致");

            let only = vec![server_id.clone()];
            assert_eq!(
                uptime_metrics_filtered(&pool, now, Some(&only))
                    .await
                    .unwrap(),
                raw,
                "带服务器筛选时结果不变"
            );

            let empty: &[String] = &[];
            assert!(
                uptime_metrics_filtered(&pool, now, Some(empty))
                    .await
                    .unwrap()
                    .is_empty(),
                "空筛选 = 空结果，不能回落全站"
            );
            assert!(
                uptime_metrics(&pool, 0).await.unwrap().is_empty(),
                "窗口内没有采样时返回空数组"
            );
        }

        /// 24h 窗口起点按 5 分钟桶对齐：rollup 是整桶汇总，只有原始表也从
        /// 同一个桶起点读，边界处的采样才不会一边计入、一边排除。
        /// rollup 从窗口中途才开始（只覆盖部分窗口）时必须回退该服务器。
        #[tokio::test]
        async fn uptime_metrics_aligns_the_window_and_falls_back_for_partial_rollup() {
            let (pool, server_id) = setup().await;
            let now = 1_800_000_123_i64; // 不对齐 5 分钟
            let since = (now - 86_400) - (now - 86_400).rem_euclid(300);
            assert!(since < now - 86_400, "窗口起点向下对齐到 5 分钟桶");

            // 窗口前 60 秒的采样不能计入；窗口内跨 3 个 5m 桶。
            for (offset, online, latency) in [
                (-60_i64, true, Some(7_i64)),
                (0, true, Some(10)),
                (300, false, None),
                (600, true, Some(30)),
                (900, true, Some(50)),
            ] {
                insert_latency_sample(&pool, &server_id, since + offset, online, latency).await;
            }

            let raw = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(raw.len(), 1, "{raw:?}");
            assert_eq!(raw[0].samples, 4, "窗口前的采样不能计入");
            assert_eq!(raw[0].online_samples, 3);
            assert_eq!(raw[0].latency_ms, Some(30));

            server_metrics::rollup_round(&pool, now).await.unwrap();
            let rolled = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(rolled, raw, "对齐窗口后 rollup 必须与原始表一致");

            // 删掉窗口首个 5m 桶的 rollup：first_ts 晚于 since，必须整台回退
            // 原始表，不能用剩余 3 个桶冒充整窗。
            sqlx::query(
                "DELETE FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 AND ts = ?",
            )
            .bind(&server_id)
            .bind(since)
            .execute(&pool)
            .await
            .unwrap();
            let partial = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(partial, raw, "部分窗口 rollup 必须回退原始表");
        }

        /// rollup 只覆盖一部分服务器时逐台回退：有 counts 的继续读 rollup，
        /// 没有 counts（升级首轮 / 旧行 `samples = 0`）的只回退自己。
        #[tokio::test]
        async fn uptime_metrics_falls_back_per_server_without_rollup() {
            let (pool, first) = setup().await;
            let (second, _) = servers::create(&pool, "日本-01", "10.0.0.2", "external")
                .await
                .unwrap();
            let second_id = second.id.clone();
            let now = 1_800_000_000_i64;
            for (server, ts, online, latency) in [
                (&first, now - 600, true, Some(10_i64)),
                (&first, now - 540, false, Some(20)),
                (&second_id, now - 600, true, Some(30)),
                (&second_id, now - 540, true, Some(50)),
            ] {
                insert_latency_sample(&pool, server, ts, online, latency).await;
            }
            // 两台各补一条不同时间的采样，避免同一主键互相覆盖。
            insert_latency_sample(&pool, &first, now - 60, true, Some(40)).await;
            insert_latency_sample(&pool, &second_id, now - 60, true, Some(70)).await;

            let raw = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(raw.len(), 2, "{raw:?}");
            server_metrics::rollup_round(&pool, now).await.unwrap();

            // 删掉第二台的 rollup：第一台读 rollup，第二台回退原始表。
            sqlx::query("DELETE FROM server_metric_rollups WHERE server_id = ?")
                .bind(&second_id)
                .execute(&pool)
                .await
                .unwrap();
            let partial = uptime_metrics(&pool, now).await.unwrap();
            assert_eq!(partial, raw, "逐台回退必须与原始表一致：{partial:?}");

            let only_second = vec![second_id.clone()];
            assert_eq!(
                uptime_metrics_filtered(&pool, now, Some(&only_second))
                    .await
                    .unwrap(),
                raw.into_iter()
                    .filter(|row| row.server_id == second_id)
                    .collect::<Vec<_>>(),
                "筛选后只回退选中的服务器"
            );
        }

        /// 200 台 × 24h 的 `/me/node-status` 指标基准：原始 1 分钟表 vs
        /// 5 分钟 rollup。默认 `#[ignore]`，手动运行：
        ///
        /// ```text
        /// PIERWAVE_BENCH_SERVERS=200 cargo test -p pierwave-domain \
        ///   node_status_uptime_rollup_benchmark -- --ignored --nocapture
        /// ```
        #[ignore = "manual benchmark; run with --ignored --nocapture"]
        #[tokio::test]
        async fn node_status_uptime_rollup_benchmark() {
            use std::time::{Duration, Instant};

            let servers_count: i64 = std::env::var("PIERWAVE_BENCH_SERVERS")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(200);
            let path = std::env::temp_dir().join(format!(
                "pierwave-node-status-bench-{}-{servers_count}.db",
                std::process::id()
            ));
            let url = format!("sqlite://{}?mode=rwc", path.display());
            let db = Db::connect(&url).await.unwrap();
            db.migrate().await.unwrap();
            for index in 0..servers_count {
                servers::create(
                    &db.pool,
                    &format!("node-status-bench-{index:04}"),
                    &format!(
                        "10.{}.{}.{}",
                        index / 65_536,
                        (index / 256) % 256,
                        index % 256
                    ),
                    "external",
                )
                .await
                .unwrap();
            }

            // now 对齐到 5 分钟；24h = 1440 条 / 台，每 13 条 1 条离线。
            let now = 1_800_000_000_i64;
            assert_eq!(now % 300, 0);
            let since = now - 86_400;
            sqlx::query(
                "WITH RECURSIVE nums(n) AS (
                     SELECT 0 UNION ALL SELECT n + 1 FROM nums WHERE n < 1439
                 )
                 INSERT INTO server_samples
                     (server_id, ts, sample_secs, online, latency_ms)
                 SELECT s.id, ? + n * 60, 60,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN 0 ELSE 1 END,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN NULL
                             ELSE 40 + (n % 50) END
                   FROM servers s CROSS JOIN nums",
            )
            .bind(since)
            .execute(&db.pool)
            .await
            .unwrap();

            async fn timed<F, T>(future: F) -> (T, Duration)
            where
                F: std::future::Future<Output = T>,
            {
                let start = Instant::now();
                let value = future.await;
                (value, start.elapsed())
            }

            let (raw, raw_dur) =
                timed(async { uptime_metrics(&db.pool, now).await.unwrap() }).await;
            assert_eq!(raw.len() as i64, servers_count);

            let rollup_start = Instant::now();
            server_metrics::rollup_round(&db.pool, now).await.unwrap();
            let rollup_dur = rollup_start.elapsed();

            let (rolled, rolled_dur) =
                timed(async { uptime_metrics(&db.pool, now).await.unwrap() }).await;
            assert_eq!(rolled, raw, "node-status 的 rollup 结果必须与原始表一致");

            let speedup = raw_dur.as_secs_f64() / rolled_dur.as_secs_f64();
            println!(
                "[node-status-bench] servers={servers_count} samples={} \
                 rollup_round={rollup_dur:?}",
                servers_count * 1440
            );
            println!(
                "[node-status-bench] uptime_metrics: raw={raw_dur:?} rollup={rolled_dur:?} \
                 speedup={speedup:.1}x"
            );
            assert!(
                rolled_dur < raw_dur,
                "rollup 必须快于原始表：raw={raw_dur:?} rollup={rolled_dur:?}"
            );

            drop(db);
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
            }
        }

        /// 健康查询必须走索引，不能全表扫描：未筛选走 `idx_server_samples_ts`，
        /// 带 `server_ids` 走 `(server_id, ts)` 主键前缀。
        #[tokio::test]
        async fn health_queries_use_the_timestamp_index() {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();

            for sql in [
                "EXPLAIN QUERY PLAN
                 SELECT server_id, COUNT(*), SUM(online),
                        MAX(CASE WHEN disk_total > 0
                                 THEN CAST(disk_used AS REAL) / disk_total END)
                 FROM server_samples
                 WHERE ts >= 0 AND ts <= 3600
                 GROUP BY server_id",
                "EXPLAIN QUERY PLAN
                 SELECT server_id, (ts / 3600) * 3600, COUNT(*), SUM(online),
                        AVG(load1)
                 FROM server_samples
                 WHERE ts >= 0 AND ts < 3600
                 GROUP BY server_id, (ts / 3600) * 3600",
                "EXPLAIN QUERY PLAN
                 SELECT server_id, COUNT(*), SUM(online),
                        MAX(CASE WHEN disk_total > 0
                                 THEN CAST(disk_used AS REAL) / disk_total END)
                 FROM server_samples
                 WHERE ts >= 0 AND ts <= 3600
                   AND server_id IN ('a', 'b')
                 GROUP BY server_id",
            ] {
                let plan: Vec<(i64, i64, i64, String)> =
                    sqlx::query_as(sql).fetch_all(&db.pool).await.unwrap();
                let detail = plan
                    .iter()
                    .map(|(_, _, _, detail)| detail.as_str())
                    .collect::<Vec<_>>()
                    .join(" | ");
                assert!(
                    detail.contains("idx_server_samples_ts")
                        || detail.contains("sqlite_autoindex_server_samples_1"),
                    "必须命中时间索引或 (server_id, ts) 主键索引：{detail}"
                );
                assert!(
                    !detail.contains("SCAN server_samples") || detail.contains("USING INDEX"),
                    "不能全表扫描：{detail}"
                );
            }
        }

        /// 6 小时段按 UTC+8 的 00/06/12/18 切分：段起点是固定 +8 偏移，
        /// 不按 UTC 切；跨日、跨段边界各归各段。
        #[tokio::test]
        async fn six_hour_buckets_split_at_utc8_segment_boundaries() {
            let (pool, server_id) = setup().await;
            // 2024-01-02 00:00 UTC+8 = 2024-01-01 16:00 UTC
            let day_start = 1_704_067_200 + 16 * 3_600;

            // 前一天 23:55 在线；当天 00:00、05:55（在线）、06:00 各一条。
            sample(
                &pool,
                &server_id,
                day_start - 300,
                true,
                1.0,
                (1, 2),
                (1, 2),
            )
            .await;
            sample(&pool, &server_id, day_start, false, 1.0, (1, 2), (1, 2)).await;
            sample(
                &pool,
                &server_id,
                day_start + 6 * 3_600 - 300,
                true,
                1.0,
                (1, 2),
                (1, 2),
            )
            .await;
            sample(
                &pool,
                &server_id,
                day_start + 6 * 3_600,
                true,
                1.0,
                (1, 2),
                (1, 2),
            )
            .await;

            let mut rows = six_hour_buckets_all(&pool, day_start - 6 * 3_600, day_start + 86_400)
                .await
                .unwrap();
            assert_eq!(rows.len(), 3, "只返回有采样的段：{rows:?}");
            // SQL 不保证 GROUP BY 的输出顺序，这里按段起点升序断言。
            rows.sort_by_key(|row| row.start_ts);
            assert_eq!(
                rows[0].start_ts,
                day_start - 6 * 3_600,
                "23:55 属于前一天的 18–24 段：{rows:?}"
            );
            assert_eq!(rows[0].samples, 1);
            assert_eq!(rows[0].online_ratio, Some(1.0));
            assert_eq!(
                rows[1].start_ts, day_start,
                "00:00 与 05:55 同属 00–06 段：{rows:?}"
            );
            assert_eq!(rows[1].samples, 2);
            assert_eq!(rows[1].online_ratio, Some(0.5));
            assert_eq!(
                rows[2].start_ts,
                day_start + 6 * 3_600,
                "06:00 属于 06–12 段：{rows:?}"
            );
            assert_eq!(rows[2].samples, 1);
            assert_eq!(rows[2].online_ratio, Some(1.0));
        }

        fn assert_ratio(actual: Option<f64>, expected: Option<f64>) {
            match (actual, expected) {
                (None, None) => {}
                (Some(actual), Some(expected)) => assert!(
                    (actual - expected).abs() < 1e-9,
                    "可用率不一致：{actual} vs {expected}"
                ),
                _ => panic!("可用率一边有值一边为空：{actual:?} vs {expected:?}"),
            }
        }

        /// 公开页优先读 5m rollup 后，可用率 / 日桶 / 6h 桶 / 24h 小时桶必须与
        /// 原始表聚合逐项一致；同时覆盖部分采样（一个 5m 桶只有 1–3 条）、
        /// 全离线日、空日，以及 `public_visible = 0` 的服务器不出现。
        #[tokio::test]
        async fn public_rollup_reads_match_raw_and_skip_hidden_servers() {
            use std::collections::BTreeMap;

            let (pool, visible) = setup().await;
            let (hidden, _) = servers::create(&pool, "隐藏-01", "10.0.0.2", "external")
                .await
                .unwrap();
            servers::set_public_visible(&pool, &hidden.id, false)
                .await
                .unwrap();

            // 固定在一个 5 分钟对齐的「现在」，让 24h / 7d 窗口与桶边界可复现。
            let now = 1_700_000_400;
            assert_eq!(now % 300, 0);
            let today = crate::time::business_day_start(crate::time::business_day(now));
            let week_start = crate::time::business_day_start(crate::time::business_day(now) - 6);
            let day1 = week_start + 86_400;
            let day2 = week_start + 2 * 86_400;

            // 可见服务器：
            //   第 1 天：4 条采样（2 在线 / 2 离线），分布在两个 5m 桶（部分采样）；
            //   第 2 天：2 条全离线；
            //   第 3 天：空日；
            //   今天：1 条在线 + 1 条离线，都在 24h 窗口内。
            for (ts, online) in [
                (week_start, true),
                (week_start + 60, false),
                (week_start + 120, false),
                (week_start + 300, true),
                (day1 + 60, false),
                (day1 + 120, false),
                (now - 120, false),
                (now - 60, true),
            ] {
                insert_sample(&pool, &visible, ts, online).await;
            }
            // 隐藏服务器有大量在线采样：任何聚合如果漏掉白名单过滤都会被它抬高。
            for index in 0..24 {
                insert_sample(&pool, &hidden.id, week_start + index * 60, true).await;
            }
            insert_sample(&pool, &hidden.id, now - 60, true).await;

            let rollup_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM server_metric_rollups")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(rollup_rows, 0, "测试前提：先验证 rollup 为空时的回退路径");

            // ---------- rollup 为空：回退 1 分钟原始表 ----------
            let raw_uptime = uptime_all(&pool, now).await.unwrap();
            assert_eq!(raw_uptime.len(), 1, "隐藏服务器不能出现：{raw_uptime:?}");
            assert_eq!(raw_uptime[0].server_id, visible);
            assert_ratio(raw_uptime[0].uptime_24h, Some(0.5));
            assert_ratio(raw_uptime[0].uptime_7d, Some(3.0 / 8.0));

            let raw_daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let mut raw_six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            let raw_hourly = hourly_buckets(&pool, now - 86_400, now + 300)
                .await
                .unwrap();
            let raw_series = hourly_series_all(&pool, now - 86_400, now).await.unwrap();
            for rows in [
                raw_daily
                    .iter()
                    .map(|row| row.server_id.as_str())
                    .collect::<Vec<_>>(),
                raw_six
                    .iter()
                    .map(|row| row.server_id.as_str())
                    .collect::<Vec<_>>(),
                raw_hourly
                    .iter()
                    .map(|row| row.server_id.as_str())
                    .collect::<Vec<_>>(),
                raw_series
                    .iter()
                    .map(|row| row.server_id.as_str())
                    .collect::<Vec<_>>(),
            ] {
                assert!(
                    rows.iter().all(|id| *id == visible),
                    "白名单外服务器泄漏：{rows:?}"
                );
            }

            let day_key = |day: &str| format!("{visible}|{day}");
            let raw_daily_map: BTreeMap<String, (Option<f64>, i64)> = raw_daily
                .iter()
                .map(|row| (day_key(&row.day), (row.online_ratio, row.samples)))
                .collect();
            let day0 = crate::time::business_date(week_start);
            let day1_key = crate::time::business_date(day1);
            assert_eq!(
                raw_daily_map.get(&day_key(&day0)),
                Some(&(Some(0.5), 4)),
                "部分采样的日桶必须按原始条数计：{raw_daily:?}"
            );
            assert_eq!(
                raw_daily_map.get(&day_key(&day1_key)),
                Some(&(Some(0.0), 2)),
                "全离线日不能用 null 冒充：{raw_daily:?}"
            );
            assert!(
                !raw_daily_map.contains_key(&day_key(&crate::time::business_date(day2))),
                "空日不应出现：{raw_daily:?}"
            );
            assert!(
                raw_daily_map.contains_key(&day_key(&crate::time::business_date(today))),
                "今天有采样：{raw_daily:?}"
            );

            // 6h 桶与日桶同窗口：每天的 4 段样本数之和 = 日桶 samples。
            let mut six_by_day: BTreeMap<String, i64> = BTreeMap::new();
            for row in &raw_six {
                *six_by_day
                    .entry(crate::time::business_date(row.start_ts))
                    .or_default() += row.samples;
            }
            assert_eq!(six_by_day.get(&day0).copied(), Some(4));
            assert_eq!(six_by_day.get(&day1_key).copied(), Some(2));

            let raw_hourly_map: BTreeMap<String, f64> = raw_hourly
                .iter()
                .map(|row| (format!("{}|{}", row.server_id, row.ts), row.online_ratio))
                .collect();
            let current_hour = now - now.rem_euclid(3_600);
            assert!(
                (raw_hourly_map[&format!("{visible}|{current_hour}")] - 0.5).abs() < 1e-9,
                "今天当前小时 1 在线 / 1 离线：{raw_hourly:?}"
            );
            assert_eq!(
                raw_series.iter().map(|row| row.outage_secs).sum::<i64>(),
                60,
                "24h 内只有 1 条 60 秒离线采样：{raw_series:?}"
            );

            // ---------- 写 5m / 60m rollup，再读一次 ----------
            server_metrics::rollup_round(&pool, now).await.unwrap();
            let rolled_uptime = uptime_all(&pool, now).await.unwrap();
            assert_eq!(
                rolled_uptime.len(),
                1,
                "隐藏服务器不能出现：{rolled_uptime:?}"
            );
            assert_ratio(rolled_uptime[0].uptime_24h, raw_uptime[0].uptime_24h);
            assert_ratio(rolled_uptime[0].uptime_7d, raw_uptime[0].uptime_7d);

            let rolled_daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            assert_eq!(rolled_daily, raw_daily, "日桶必须与原始表逐行一致");
            let mut rolled_six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            rolled_six.sort_by_key(|row| (row.server_id.clone(), row.start_ts));
            raw_six.sort_by_key(|row| (row.server_id.clone(), row.start_ts));
            assert_eq!(rolled_six, raw_six, "6h 桶必须与原始表逐行一致");

            let rolled_hourly = hourly_buckets(&pool, now - 86_400, now + 300)
                .await
                .unwrap();
            let mut rolled_hourly_map: BTreeMap<String, f64> = rolled_hourly
                .iter()
                .map(|row| (format!("{}|{}", row.server_id, row.ts), row.online_ratio))
                .collect();
            for (key, expected) in raw_hourly_map {
                let actual = rolled_hourly_map.remove(&key).expect("小时桶缺失");
                assert!(
                    (actual - expected).abs() < 1e-9,
                    "{key}: {actual} vs {expected}"
                );
            }
            assert!(
                rolled_hourly_map.is_empty(),
                "多出小时桶：{rolled_hourly_map:?}"
            );

            let rolled_series = hourly_series_all(&pool, now - 86_400, now).await.unwrap();
            assert_eq!(
                rolled_series, raw_series,
                "24h 趋势读 60m rollup 后必须与原始表逐小时一致"
            );
            assert_eq!(
                rolled_series.iter().map(|row| row.outage_secs).sum::<i64>(),
                60,
                "中断秒数来自 rollup 的 offline_secs，仍与原始表一致：{rolled_series:?}"
            );
            assert!(rolled_series.iter().all(|row| row.server_id == visible));
        }

        /// 7d 日桶 / 6h 桶 / uptime_7d 优先读 60m rollup：删掉 5m 行和原始
        /// 表后仍能出同样的数字，证明快路径确实来自 168 行/台的 60m 行。
        #[tokio::test]
        async fn daily_six_hour_and_uptime_7d_read_60m_rollup() {
            let (pool, server_id) = setup().await;
            // 整点 now：窗口主体恰好覆盖所有完整小时，尾部没有当前小时的零头。
            let now = 1_800_000_000_i64;
            assert_eq!(now % 3_600, 0);
            let week_start = crate::time::business_day_start(crate::time::business_day(now) - 6);
            for (ts, online) in [
                (week_start, true),
                (week_start + 60, false),
                (week_start + 24 * 3_600 + 300, false),
                (week_start + 24 * 3_600 + 360, true),
                (now - 7_200, true),
                (now - 7_140, true),
                (now - 3_600, false),
            ] {
                insert_sample(&pool, &server_id, ts, online).await;
            }

            server_metrics::rollup_round(&pool, now).await.unwrap();
            let expected_daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let expected_six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            let expected_uptime = uptime_all(&pool, now).await.unwrap();
            assert!(!expected_daily.is_empty() && !expected_six.is_empty());
            assert_eq!(expected_uptime.len(), 1);
            let expected_7d = expected_uptime[0].uptime_7d;
            assert!(expected_7d.is_some(), "{expected_uptime:?}");

            // 只留 60m 行：日 / 6h / 7d 必须完全一致；24h 仍读 5m，缺 5m
            // 且原始表也被删除时只能是 null（不伪造 0）。
            sqlx::query("DELETE FROM server_metric_rollups WHERE step_secs = 300")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("DELETE FROM server_samples")
                .execute(&pool)
                .await
                .unwrap();

            let daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            assert_eq!(daily, expected_daily, "7d 日桶必须读 60m rollup");
            assert_eq!(six, expected_six, "7d 6h 桶必须读 60m rollup");

            let uptime = uptime_all(&pool, now).await.unwrap();
            assert_eq!(uptime.len(), 1, "{uptime:?}");
            assert_ratio(uptime[0].uptime_7d, expected_7d);
            assert_eq!(
                uptime[0].uptime_24h, None,
                "24h 仍读 5m：5m 与原始表都没了就不能编造可用率"
            );
        }

        /// 60m 缺失 / 只有旧 `samples = 0` 行时，日桶 / 6h 桶 / uptime_7d
        /// 回退原始表，结果与 rollup 快路径逐项一致。
        #[tokio::test]
        async fn daily_six_hour_and_uptime_7d_fall_back_when_60m_is_missing() {
            let (pool, server_id) = setup().await;
            let now = 1_800_000_000_i64;
            let week_start = crate::time::business_day_start(crate::time::business_day(now) - 6);
            for (ts, online) in [
                (week_start + 120, true),
                (week_start + 180, false),
                (week_start + 24 * 3_600 + 60, false),
                (now - 7_200, true),
                (now - 60, true),
            ] {
                insert_sample(&pool, &server_id, ts, online).await;
            }
            server_metrics::rollup_round(&pool, now).await.unwrap();
            let expected_daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let expected_six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            let expected_uptime = uptime_all(&pool, now).await.unwrap();
            assert_eq!(expected_uptime.len(), 1);

            // 只留旧 60m 行（counts = 0，迁移 0082 之前的形状）：必须整窗回退。
            sqlx::query(
                "UPDATE server_metric_rollups SET samples = 0, online_samples = 0
                  WHERE step_secs = 3600",
            )
            .execute(&pool)
            .await
            .unwrap();
            let daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            assert_eq!(daily, expected_daily, "旧 60m 行必须回退原始表");
            assert_eq!(six, expected_six, "旧 60m 行必须回退原始表");
            let uptime = uptime_all(&pool, now).await.unwrap();
            assert_ratio(uptime[0].uptime_7d, expected_uptime[0].uptime_7d);

            // 删掉 60m 行：仍然回退原始表，结果不变。
            sqlx::query("DELETE FROM server_metric_rollups WHERE step_secs = 3600")
                .execute(&pool)
                .await
                .unwrap();
            let daily = daily_buckets_all(&pool, week_start, now).await.unwrap();
            let six = six_hour_buckets_all(&pool, week_start, now).await.unwrap();
            assert_eq!(daily, expected_daily, "没有 60m 行必须回退原始表");
            assert_eq!(six, expected_six, "没有 60m 行必须回退原始表");
        }

        /// 窗口短于 1 小时且两端都不在整点时，head / tail 不能同时覆盖同一段，
        /// 否则同一条采样会被日桶 / 6h 桶计两次。
        #[tokio::test]
        async fn short_windows_do_not_double_count_edges() {
            let (pool, server_id) = setup().await;
            let now = 1_800_000_300_i64;
            let since = now - 200;
            for ts in [now - 150, now - 90, now] {
                insert_sample(&pool, &server_id, ts, true).await;
            }

            let daily = daily_buckets_all(&pool, since, now).await.unwrap();
            assert_eq!(daily.len(), 1, "{daily:?}");
            assert_eq!(daily[0].samples, 3, "短窗口不能重复计数：{daily:?}");
            assert_eq!(daily[0].online_ratio, Some(1.0));

            let six = six_hour_buckets_all(&pool, since, now).await.unwrap();
            assert_eq!(six.len(), 1, "{six:?}");
            assert_eq!(six[0].samples, 3, "短窗口不能重复计数：{six:?}");
        }

        /// 窗口首小时只覆盖一部分时，不能用 60m 整小时行：`since` 之前的采样
        /// 不属于请求窗口，不能计进 `outage_secs`。首小时改用 5m rollup
        /// 按 `[since, 小时末]` 统计。
        #[tokio::test]
        async fn hourly_series_leading_partial_hour_only_counts_the_requested_window() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_400_i64;
            let since = now - 86_400;
            let leading_hour = since - since.rem_euclid(3_600);
            assert!(leading_hour < since, "测试前提：since 不在整点");
            assert_eq!(since % 300, 0);

            // 窗口前 1 条离线 + 窗口内 1 条离线 + 1 条在线。
            insert_sample(&pool, &server_id, leading_hour + 60, false).await;
            insert_sample(&pool, &server_id, since + 60, false).await;
            insert_sample(&pool, &server_id, since + 120, true).await;

            server_metrics::rollup_round(&pool, now).await.unwrap();
            let sixty: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(leading_hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(sixty, (3, 1), "60m 行覆盖整个小时，含窗口外采样");

            let rows = hourly_series_all(&pool, since, now).await.unwrap();
            let leading = rows
                .iter()
                .find(|row| row.ts == leading_hour)
                .unwrap_or_else(|| panic!("首小时必须有行：{rows:?}"));
            assert_eq!(
                leading.outage_secs, 60,
                "窗口外的离线采样不能计入 24h 中断：{leading:?}"
            );
            assert_eq!(leading.rate_rx_bps, Some(1_000.0));
        }

        /// 24h 趋势优先读 60m rollup：速率 / 延迟 / 中断数都直接取 rollup 行；
        /// 某一小时没有「新口径」行（旧行 `metrics_version = 0` 或完全没有行）
        /// 时，只有这一小时回退原始表，已有 rollup 的小时不会被覆盖。
        #[tokio::test]
        async fn hourly_series_reads_60m_rollup_and_falls_back_per_hour() {
            let (pool, server_id) = setup().await;
            let first_hour = 1_700_000_400 - (1_700_000_400 % 3_600);
            let second_hour = first_hour + 3_600;

            // 第一小时：rollup 已按新口径写入，原始表的脏值不能被采用。
            insert_sample(&pool, &server_id, first_hour, false).await;
            sqlx::query(
                "INSERT INTO server_metric_rollups
                    (server_id, step_secs, ts, samples, online_samples, offline_secs,
                     rx_bps, tx_bps, latency_ms, metrics_version,
                     rx_bps_online, tx_bps_online)
                 VALUES (?, 3600, ?, 10, 7, 180, 999.0, 888.0, 33.4, 1, 111.0, 222.0)",
            )
            .bind(&server_id)
            .bind(first_hour)
            .execute(&pool)
            .await
            .unwrap();

            // 第二小时：迁移 0083 之前的旧行（metrics_version = 0），三列为
            // NULL，必须整小时回退原始表。
            for (offset, online, rx, tx, latency) in [
                (0_i64, false, 7777.0, 777.0, 700_i64),
                (60, true, 1000.0, 500.0, 50),
                (120, true, 2000.0, 1000.0, 100),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples
                        (server_id, ts, sample_secs, online, rx_bps, tx_bps, latency_ms)
                     VALUES (?, ?, 60, ?, ?, ?, ?)",
                )
                .bind(&server_id)
                .bind(second_hour + offset)
                .bind(i64::from(online))
                .bind(rx)
                .bind(tx)
                .bind(latency)
                .execute(&pool)
                .await
                .unwrap();
            }
            sqlx::query(
                "INSERT INTO server_metric_rollups
                    (server_id, step_secs, ts, samples, online_samples,
                     rx_bps, tx_bps, metrics_version)
                 VALUES (?, 3600, ?, 3, 2, 999.0, 888.0, 0)",
            )
            .bind(&server_id)
            .bind(second_hour)
            .execute(&pool)
            .await
            .unwrap();

            let rows = hourly_series_all(&pool, first_hour, second_hour + 3_600)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2, "{rows:?}");

            assert_eq!(rows[0].ts, first_hour);
            assert_eq!(rows[0].rate_rx_bps, Some(111.0));
            assert_eq!(rows[0].rate_tx_bps, Some(222.0));
            assert_eq!(rows[0].latency_ms, Some(33), "rollup 延迟四舍五入到整数");
            assert_eq!(rows[0].outage_secs, 180, "3 条离线 × 60 秒");

            assert_eq!(rows[1].ts, second_hour);
            assert_eq!(
                rows[1].rate_rx_bps,
                Some(1_500.0),
                "旧行不能让离线残值 7777 进入趋势：{rows:?}"
            );
            assert_eq!(rows[1].rate_tx_bps, Some(750.0));
            assert_eq!(rows[1].latency_ms, Some(75), "离线延迟 700 不参与平均");
            assert_eq!(rows[1].outage_secs, 60, "1 条 60 秒离线采样");
        }

        /// 完全没有 60m 行时（首次部署 / 刚升级尚未回填），趋势整窗回退原始
        /// 表，行为与升级前一致；空小时仍然不产生行。
        #[tokio::test]
        async fn hourly_series_falls_back_to_raw_when_no_60m_rows_exist() {
            let (pool, server_id) = setup().await;
            let hour = 1_700_000_400 - (1_700_000_400 % 3_600);
            for (offset, online) in [(0, true), (60, false), (120, true)] {
                insert_sample(&pool, &server_id, hour + offset, online).await;
            }

            let rows = hourly_series_all(&pool, hour, hour + 3_600).await.unwrap();
            assert_eq!(rows.len(), 1, "{rows:?}");
            assert_eq!(rows[0].rate_rx_bps, Some(1_000.0));
            assert_eq!(rows[0].rate_tx_bps, Some(500.0));
            assert_eq!(rows[0].outage_secs, 60);

            let empty = hourly_series_all(&pool, hour + 3_600, hour + 7_200)
                .await
                .unwrap();
            assert!(empty.is_empty(), "无数据小时不能伪造行：{empty:?}");
        }

        /// 没有 rollup 时回退原始表，中断秒数按每行的 `sample_secs` 加权：
        /// 一条 300 秒旧行 = 5 分钟，一条 60 秒新行 = 1 分钟，不能把旧行当成
        /// 1 分钟（升级首日低估的根因）。
        #[tokio::test]
        async fn hourly_series_raw_fallback_weights_legacy_and_new_samples() {
            let (pool, server_id) = setup().await;
            let hour = 1_700_000_400 - (1_700_000_400 % 3_600);

            insert_legacy_sample(&pool, &server_id, hour, false).await;
            insert_sample(&pool, &server_id, hour + 300, false).await;
            insert_sample(&pool, &server_id, hour + 360, true).await;

            let rows = hourly_series_all(&pool, hour, hour + 3_600).await.unwrap();
            assert_eq!(rows.len(), 1, "{rows:?}");
            assert_eq!(
                rows[0].outage_secs, 360,
                "300 秒旧行 + 60 秒新行 = 360 秒（6 分钟），不能算成 2 分钟"
            );
        }

        /// 迁移 0084 之前的 rollup 行（`offline_secs = 0` 但 `samples >
        /// online_samples`）时长未知，不能当成 0 分钟：该小时必须回退原始表，
        /// 按 `sample_secs` 得到 300 秒。
        #[tokio::test]
        async fn hourly_series_falls_back_for_rollup_rows_without_offline_secs() {
            let (pool, server_id) = setup().await;
            let hour = 1_700_000_400 - (1_700_000_400 % 3_600);
            insert_legacy_sample(&pool, &server_id, hour, false).await;

            // 0084 之前的 60m 行：counts 齐全、metrics_version 也是新口径，
            // 但没有 `offline_secs`（默认 0）。
            sqlx::query(
                "INSERT INTO server_metric_rollups
                    (server_id, step_secs, ts, samples, online_samples, metrics_version,
                     rx_bps_online, tx_bps_online)
                 VALUES (?, 3600, ?, 1, 0, 1, 1000.0, 500.0)",
            )
            .bind(&server_id)
            .bind(hour)
            .execute(&pool)
            .await
            .unwrap();

            let rows = hourly_series_all(&pool, hour, hour + 3_600).await.unwrap();
            assert_eq!(rows.len(), 1, "{rows:?}");
            assert_eq!(
                rows[0].outage_secs, 300,
                "旧 rollup 行不能被当成 0 分钟：必须回退原始表"
            );
        }

        /// 混合窗口写 rollup：5m / 60m 的 `offline_secs` 都按真实时长累加，
        /// 重复执行幂等。
        #[tokio::test]
        async fn rollup_offline_secs_sums_mixed_durations_and_is_idempotent() {
            let (pool, server_id) = setup().await;
            let hour = 1_700_000_400 - (1_700_000_400 % 3_600);

            insert_legacy_sample(&pool, &server_id, hour, false).await;
            insert_legacy_sample(&pool, &server_id, hour + 300, false).await;
            insert_sample(&pool, &server_id, hour + 600, false).await;
            insert_sample(&pool, &server_id, hour + 660, true).await;

            server_metrics::rollup_round(&pool, hour + 3_600)
                .await
                .unwrap();
            let five: Vec<(i64, i64, i64)> = sqlx::query_as(
                "SELECT ts, offline_secs, samples
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300
                  ORDER BY ts",
            )
            .bind(&server_id)
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(
                five,
                vec![(hour, 300, 1), (hour + 300, 300, 1), (hour + 600, 60, 2)],
                "每行按自己的 sample_secs 计：旧 300 秒、新 60 秒"
            );

            let sixty: (i64, i64, i64) = sqlx::query_as(
                "SELECT offline_secs, samples, online_samples
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(sixty, (660, 4, 1), "60m 由 5m 的离线秒数直接累加");

            let series = hourly_series_all(&pool, hour, hour + 3_600).await.unwrap();
            assert_eq!(series[0].outage_secs, 660);

            // 幂等：同一窗口再跑一轮，秒数不变，也不产生重复行。
            server_metrics::rollup_round(&pool, hour + 3_600)
                .await
                .unwrap();
            let again: (i64, i64) = sqlx::query_as(
                "SELECT offline_secs, samples
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(again, (660, 4), "重复 rollup 必须幂等");
        }

        /// 迁移 0084 的旧 rollup 行（`offline_secs = 0` 但有离线采样）会在
        /// 下一轮从原始表回填；回填后触发条件清空，稳态轮不再重扫 7 天。
        #[tokio::test]
        async fn rollup_backfills_legacy_offline_secs_once() {
            let (pool, server_id) = setup().await;
            let now: i64 = 1_700_000_400;
            let hour = now - now.rem_euclid(3_600);

            // 原始源：一条 300 秒旧离线行 + 一条 60 秒新离线行。
            insert_legacy_sample(&pool, &server_id, hour, false).await;
            insert_sample(&pool, &server_id, hour + 300, false).await;

            // 迁移前的 rollup 行：有 counts，但没有时长；`offline_secs = 0`。
            for (step, ts) in [(300_i64, hour), (300, hour + 300), (3_600, hour)] {
                sqlx::query(
                    "INSERT INTO server_metric_rollups
                        (server_id, step_secs, ts, samples, online_samples)
                     VALUES (?, ?, ?, 1, 0)",
                )
                .bind(&server_id)
                .bind(step)
                .bind(ts)
                .execute(&pool)
                .await
                .unwrap();
            }

            let report = server_metrics::rollup_round(&pool, now).await.unwrap();
            assert_eq!(report.chunks, 1, "同一小时只提交一个块：{report:?}");

            let pending: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM server_metric_rollups
                  WHERE offline_secs = 0 AND samples > online_samples",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(pending, 0, "旧行必须全部回填出离线秒数");

            let five: Vec<(i64, i64)> = sqlx::query_as(
                "SELECT ts, offline_secs FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 ORDER BY ts",
            )
            .bind(&server_id)
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(five, vec![(hour, 300), (hour + 300, 60)]);

            let sixty: i64 = sqlx::query_scalar(
                "SELECT offline_secs FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(sixty, 360, "60m 回填为 300 + 60 秒");

            // 回填完成后稳态轮只重算尾部，不再回扫整个 7 天。
            let steady = server_metrics::rollup_round(&pool, now).await.unwrap();
            assert!(steady.chunks <= 2, "回填完成后不能重扫 7 天：{steady:?}");
        }
    }
}

/// 服务器指标 rollup（迁移 0080）：把 1 分钟采样压成 5 分钟 / 60 分钟行，
/// 供管理端 metrics 接口查询 30 天 / 90 天历史。
///
/// 口径：
/// * 每个值都取桶内 `AVG`，NULL 不参与；整桶没有有效值时保持 NULL，**不写 0**；
/// * `samples` = 桶内 1 分钟采样条数，`online_samples` = 其中 `online = 1`
///   的条数（迁移 0082）：公开页用它们加权算可用率，口径与原始表
///   `AVG(online)` 相同；60m 行对这些 counts 取**和**而不是平均；
/// * `offline_secs`（迁移 0084）= 桶内 `online = 0` 的 `sample_secs` 之和，
///   用于中断分钟数。它按真实时长（旧行 300 / 新行 60）累加，与按条数加权
///   的可用率比例是两种口径；60m 行对 5m 的秒数取**和**；
/// * `cpu_percent` / `conn_count` / `process_count` 只聚合 `online = 1` 的原始
///   采样：离线行现在是 NULL，升级前遗留的离线残值也不会混进 5 分钟均值；
///   内存 / 硬盘 / 负载 / 速率仍按原有口径聚合；
/// * 5 分钟行保留 30 天，60 分钟行保留 90 天；原始 1 分钟仍由
///   [`server_samples::RETENTION_SECS`] 保留 7 天；
/// * 写入是 `ON CONFLICT(server_id, step_secs, ts) DO UPDATE`，同一时间窗
///   重复执行或两个进程并发执行都只会得到同一行、同一组值；
/// * 每次只重算「上次水位之后的尾部桶」：吸收迟到写入，也能在调度器停摆后
///   从上次写入位置追平，不必每轮重扫 7 天原始表；首次运行从原始表保留期
///   起点开始回填。迁移 0082 之前的旧行 counts 为 0，会触发一轮 7 天窗口的
///   counts 回填（原始表只有 7 天源数据）；更早的旧行保持 0，公开页不读。
///
/// **分块提交**：首轮回填 / 停摆追平不再用一个覆盖 7 天 × 全部服务器的大事务，
/// 而是按 **1 小时** 对齐切块，从最老到最新逐块提交（见 [`rollup_round`]）。
/// 每块先写该小时的 5m 行、再写该小时的 60m 行，然后提交；块与块之间其它写
/// （心跳、流量 delta、1 分钟采样）可以插入。稳态每轮只覆盖最近几个 5m 桶，
/// 通常落在 1–2 个小时块里；清理始终是独立的短事务。
pub mod server_metrics {
    use super::*;

    /// 5 分钟 rollup 的桶宽（秒）。
    pub const STEP_5M: i64 = 300;
    /// 60 分钟 rollup 的桶宽（秒）。
    pub const STEP_60M: i64 = 3_600;
    /// 5 分钟 rollup 保留 30 天。
    pub const RETENTION_5M: i64 = 30 * 86_400;
    /// 60 分钟 rollup 保留 90 天。
    pub const RETENTION_60M: i64 = 90 * 86_400;
    /// 回填块宽：1 小时。每块 12 个 5m 桶、1 个 60m 桶。
    ///
    /// 3600 整除 24 小时（也整除 UTC+8 的 8 小时偏移），因此块边界与 5m / 60m
    /// 桶边界完全对齐，任何桶都不会被块边界切开：既不会重复计数，也不会漏桶。
    pub const CHUNK_SECS: i64 = 3_600;

    /// 每轮在「最后一行」之后额外重算的桶数（含当前桶）。
    ///
    /// 只重算最后 2 个桶就够了：调度器 5 分钟一轮，迟到写入通常发生在当前桶；
    /// 如果进程停摆，`MAX(ts)` 本身会退到停摆前，窗口自然从那里追平。
    const RECOMPUTE_TAIL_BUCKETS: i64 = 2;

    /// 一轮 rollup 的结果，便于调度器记日志与测试断言。
    ///
    /// `upserted_*` 是 SQLite 报告的插入/更新行数（同值覆盖也算更新），不是
    /// 净新增行数；测试要看真实行数请直接查表。
    #[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
    pub struct MetricRollupRound {
        pub upserted_5m: u64,
        pub upserted_60m: u64,
        pub pruned_5m: u64,
        pub pruned_60m: u64,
        /// 本轮提交的 1 小时回填块数（每块一个事务，不含清理）。
        pub chunks: u64,
        /// 清理事务数：正常一轮为 1；测试模拟中途停止时为 0。
        pub prune_transactions: u64,
    }

    /// 把时间戳向下对齐到 `step` 秒（Unix epoch 对齐）。
    ///
    /// 只用于 300 / 3600 这样整除 24 小时的步长；它们与 UTC+8 对齐完全等价
    /// （8 小时偏移是步长的整数倍）。管理端 30d / 90d 的桶宽 21600 / 86400
    /// 必须走 [`align_bucket_ts`]。
    pub fn align_ts(ts: i64, step: i64) -> i64 {
        ts - ts.rem_euclid(step)
    }

    /// 把时间戳向下对齐到 `bucket` 秒，**按 UTC+8 本地边界**。
    ///
    /// 6 小时（21600）与 1 天（86400）桶与公开页的 UTC+8 日 / 6h 口径一致：
    /// 先加 8 小时偏移再整除，得到本地桶序号，乘回去后减偏移。300 / 3600
    /// 因为整除 8 小时，结果与 epoch 对齐相同，调用方可以统一用它。
    pub fn align_bucket_ts(ts: i64, bucket: i64) -> i64 {
        debug_assert!(bucket > 0, "bucket must be positive");
        let offset = crate::time::BUSINESS_UTC_OFFSET_SECS;
        (ts + offset).div_euclid(bucket) * bucket - offset
    }

    /// 从原始 1 分钟采样聚合到 5 分钟行。
    ///
    /// `samples = COUNT(*)`、`online_samples = SUM(online)` 是**原始采样计数**
    /// （不是 5 分钟桶数）：公开页按 counts 加权得到的可用率与 `AVG(online)`
    /// 完全同口径，`buckets_7d` 的 `samples` 也仍然是一天 1440 条 1 分钟采样。
    ///
    /// `WHERE ts >= ? AND ts < ?` 在 `ON CONFLICT` 之前，既限定了窗口，也避免
    /// SQLite 把 `ON` 解析成 `SELECT` 的 join 约束（与 [`server_samples`] 的
    /// 写法一致）。所有值列都不 CAST、不 ROUND：rollup 列是 REAL，`AVG` 的
    /// 小数精度会保留下来，显示层再决定整数外观。CPU / 连接数 / 进程数带
    /// `online = 1` 条件，离线残值不参与均值。
    ///
    /// 迁移 0083 / 0085 的在线列同样只取在线采样：`rx_bps_online` /
    /// `tx_bps_online` / `latency_ms` / `load1_online`。原有的 `load1` /
    /// `rx_bps` / `tx_bps` 仍是**全部采样**的平均，继续服务管理端 30d / 90d，
    /// 口径不变。`metrics_version = 1` 表示这一行已经按 0083 口径算过：即使
    /// 在线速率 / 延迟三列都是 NULL（旧 Agent 没有上报），读路径也不再回退
    /// 原始表；`load1_online` 的 NULL 另有语义，公开读路径在它为空时按桶回退。
    ///
    /// 迁移 0084 的 `offline_secs` 按**真实时长**累加：
    /// `SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END)`。它和 counts 的
    /// 口径不同——counts 一行算一条，用于可用率比例；`offline_secs` 一行按
    /// 300 / 60 秒计，用于中断分钟数，升级首日混合窗口也不会低估。
    const UPSERT_5M_SQL: &str = r#"
        INSERT INTO server_metric_rollups
            (server_id, step_secs, ts, samples, online_samples, offline_secs,
             cpu_percent, load1, load1_online, mem_used, mem_total,
             disk_used, disk_total, disk_ratio_max,
             rx_bps, tx_bps, conn_count, process_count,
             rx_bps_online, tx_bps_online, latency_ms, metrics_version)
        SELECT server_id, 300, (ts / 300) * 300,
               COUNT(*), SUM(online),
               SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END),
               AVG(CASE WHEN online = 1 THEN cpu_percent END),
               AVG(load1),
               AVG(CASE WHEN online = 1 THEN load1 END),
               AVG(mem_used),
               AVG(mem_total),
               AVG(disk_used),
               AVG(disk_total),
               MAX(CASE WHEN disk_total > 0
                        THEN CAST(disk_used AS REAL) / disk_total
                   END),
               AVG(rx_bps),
               AVG(tx_bps),
               AVG(CASE WHEN online = 1 THEN conn_count END),
               AVG(CASE WHEN online = 1 THEN process_count END),
               AVG(CASE WHEN online = 1 THEN rx_bps END),
               AVG(CASE WHEN online = 1 THEN tx_bps END),
               AVG(CASE WHEN online = 1 THEN latency_ms END),
               1
          FROM server_samples
         WHERE ts >= ? AND ts < ?
         GROUP BY server_id, (ts / 300) * 300
        ON CONFLICT(server_id, step_secs, ts) DO UPDATE SET
            samples = excluded.samples,
            online_samples = excluded.online_samples,
            offline_secs = excluded.offline_secs,
            cpu_percent = excluded.cpu_percent,
            load1 = excluded.load1,
            load1_online = excluded.load1_online,
            mem_used = excluded.mem_used,
            mem_total = excluded.mem_total,
            disk_used = excluded.disk_used,
            disk_total = excluded.disk_total,
            disk_ratio_max = excluded.disk_ratio_max,
            rx_bps = excluded.rx_bps,
            tx_bps = excluded.tx_bps,
            conn_count = excluded.conn_count,
            process_count = excluded.process_count,
            rx_bps_online = excluded.rx_bps_online,
            tx_bps_online = excluded.tx_bps_online,
            latency_ms = excluded.latency_ms,
            metrics_version = excluded.metrics_version
    "#;

    /// 从 5 分钟行聚合到 60 分钟行。
    ///
    /// 源桶是 5 分钟平均值，已经是同一窗口内的均值；再对 12 个（或更少，
    /// 取决于缺失）5 分钟行取平均。桶完整时与直接对 60 条 1 分钟采样取平均
    /// 等价；有缺桶时按存在的 5 分钟桶等权，而不是按原始采样数加权。
    ///
    /// counts 例外：`samples` / `online_samples` **累加**而不是平均，这样 60m
    /// 行也能给出与原始表同口径的加权可用率。5m 行本身是原始 1 分钟采样计数，
    /// 所以 60m 的 counts 就是该小时内所有原始采样的计数。
    ///
    /// 迁移 0083 / 0085 的在线列按 5m 行的 `online_samples` **加权平均**
    /// （只统计该列非 NULL 的 5m 行）：5m 桶可能只覆盖部分采样，等权平均会让
    /// 「1 条采样的桶」和「12 条采样的桶」权重相同；按在线采样数加权后，完整
    /// 小时的结果与直接对原始在线采样求平均一致。整小时没有任何非 NULL 值时
    /// 保持 NULL。`metrics_version = 1` 的写入口径与 5m 相同。
    ///
    /// 迁移 0084 的 `offline_secs` 与 counts 一样**累加**：5m 行已经按各自的
    /// `sample_secs` 算好离线秒数，60m 只是把该小时 12 个桶的秒数相加。
    const UPSERT_60M_SQL: &str = r#"
        INSERT INTO server_metric_rollups
            (server_id, step_secs, ts, samples, online_samples, offline_secs,
             cpu_percent, load1, load1_online, mem_used, mem_total,
             disk_used, disk_total, disk_ratio_max,
             rx_bps, tx_bps, conn_count, process_count,
             rx_bps_online, tx_bps_online, latency_ms, metrics_version)
        SELECT server_id, 3600, (ts / 3600) * 3600,
               SUM(samples), SUM(online_samples), SUM(offline_secs),
               AVG(cpu_percent),
               AVG(load1),
               CASE WHEN SUM(CASE WHEN load1_online IS NOT NULL
                                   THEN online_samples ELSE 0 END) > 0
                    THEN SUM(load1_online * online_samples)
                         / SUM(CASE WHEN load1_online IS NOT NULL
                                    THEN online_samples ELSE 0 END)
               END,
               AVG(mem_used),
               AVG(mem_total),
               AVG(disk_used),
               AVG(disk_total),
               MAX(disk_ratio_max),
               AVG(rx_bps),
               AVG(tx_bps),
               AVG(conn_count),
               AVG(process_count),
               CASE WHEN SUM(CASE WHEN rx_bps_online IS NOT NULL
                                   THEN online_samples ELSE 0 END) > 0
                    THEN SUM(rx_bps_online * online_samples)
                         / SUM(CASE WHEN rx_bps_online IS NOT NULL
                                    THEN online_samples ELSE 0 END)
               END,
               CASE WHEN SUM(CASE WHEN tx_bps_online IS NOT NULL
                                   THEN online_samples ELSE 0 END) > 0
                    THEN SUM(tx_bps_online * online_samples)
                         / SUM(CASE WHEN tx_bps_online IS NOT NULL
                                    THEN online_samples ELSE 0 END)
               END,
               CASE WHEN SUM(CASE WHEN latency_ms IS NOT NULL
                                   THEN online_samples ELSE 0 END) > 0
                    THEN SUM(latency_ms * online_samples)
                         / SUM(CASE WHEN latency_ms IS NOT NULL
                                    THEN online_samples ELSE 0 END)
               END,
               -- 只有参与本小时的 5m 行都已是新口径，60m 行才是最终值；
               -- 混合了 0083 之前的旧行时保持 0，让读路径按小时回退原始表。
               CASE WHEN MIN(metrics_version) >= 1 THEN 1 ELSE 0 END
          FROM server_metric_rollups
         WHERE step_secs = 300 AND ts >= ? AND ts < ?
         GROUP BY server_id, (ts / 3600) * 3600
        ON CONFLICT(server_id, step_secs, ts) DO UPDATE SET
            samples = excluded.samples,
            online_samples = excluded.online_samples,
            offline_secs = excluded.offline_secs,
            cpu_percent = excluded.cpu_percent,
            load1 = excluded.load1,
            load1_online = excluded.load1_online,
            mem_used = excluded.mem_used,
            mem_total = excluded.mem_total,
            disk_used = excluded.disk_used,
            disk_total = excluded.disk_total,
            disk_ratio_max = excluded.disk_ratio_max,
            rx_bps = excluded.rx_bps,
            tx_bps = excluded.tx_bps,
            conn_count = excluded.conn_count,
            process_count = excluded.process_count,
            rx_bps_online = excluded.rx_bps_online,
            tx_bps_online = excluded.tx_bps_online,
            latency_ms = excluded.latency_ms,
            metrics_version = excluded.metrics_version
    "#;

    const PRUNE_5M_SQL: &str = "DELETE FROM server_metric_rollups WHERE step_secs = 300 AND ts < ?";
    const PRUNE_60M_SQL: &str =
        "DELETE FROM server_metric_rollups WHERE step_secs = 3600 AND ts < ?";

    /// 计算本轮要重算的 `[since, until)`。
    ///
    /// * `last` = 该步长已有的最大 `ts`；没有行时从 `source_retention` 起点回填。
    /// * 有 `last` 时从 `last - RECOMPUTE_TAIL_BUCKETS * step` 开始，夹在
    ///   `[now - source_retention, 当前桶]` 之间：既不越过源的保留期（源数据
    ///   已经不在），也不从未来开始（时钟回拨时不会产生负窗口）。
    /// * `until` 是当前桶的下一格，覆盖正在写入的当前桶；下一轮会覆盖更新。
    fn recompute_window(
        last: Option<i64>,
        now: i64,
        step: i64,
        source_retention: i64,
    ) -> (i64, i64) {
        let current = align_ts(now, step);
        let earliest = now.saturating_sub(source_retention);
        let since = match last {
            Some(last) => (last - RECOMPUTE_TAIL_BUCKETS * step)
                .max(earliest)
                .min(current),
            None => earliest,
        };
        (since, current + step)
    }

    /// `[since, until)` 覆盖的整小时区间 `[first_hour, last_hour_end)`。
    ///
    /// 调用方保证 `since < until` 且两者都已对齐到 5 分钟；块边界按 epoch 整点
    /// 对齐，3600 整除 8 小时，所以也等价于 UTC+8 整点。任何 5m / 60m 桶都
    /// 不会跨块：5m 桶宽整除 1 小时，60m 桶宽正好等于块宽。
    fn hour_range(since: i64, until: i64) -> (i64, i64) {
        debug_assert!(since < until, "rollup window must not be empty");
        (
            align_ts(since, STEP_60M),
            align_ts(until - 1, STEP_60M) + STEP_60M,
        )
    }

    /// `(MIN(ts), MAX(ts))` → `Some((min, max))`；空表 / 全 NULL 返回 `None`。
    fn ts_range(range: (Option<i64>, Option<i64>)) -> Option<(i64, i64)> {
        match range {
            (Some(min), Some(max)) => Some((min, max)),
            _ => None,
        }
    }

    /// 执行一轮 rollup：按 1 小时分块，从最老到最新提交 5m → 60m，最后独立清理。
    ///
    /// * **块宽** [`CHUNK_SECS`] = 1 小时：每块 12 个 5m 桶、1 个 60m 桶，块边界
    ///   与桶边界对齐，不会把同一个桶拆到两个事务里；
    /// * **顺序**：从最老到最新。每块先 `UPSERT_5M`（该小时的 1 分钟采样），
    ///   再 `UPSERT_60M`（该小时已可见的 5m 行）。60m 依赖的 5m 行要么在同一
    ///   事务里先写，要么来自更早提交的块，因此不会读到半截数据；
    /// * **幂等 / 续跑**：每块都是 `ON CONFLICT ... DO UPDATE`，失败或进程退出
    ///   只会留下已提交的整块；下一轮从 `MAX(ts)` 往前 2 个桶继续，更早的块
    ///   不会重做，尾部所在的小时会幂等重算，未完成的块不会跳过；
    /// * **锁窗口**：一个事务只覆盖 1 小时 × 全部服务器，提交即释放写锁，
    ///   心跳、流量 delta、1 分钟采样可以在块间写入，不再等整个 7 天回填；
    /// * **稳态**：5m 窗口只覆盖最近 2 个桶到当前桶，通常落在 1–2 个小时块里，
    ///   不会退化成 168 次小事务；
    /// * **清理**：全部块提交后，5m / 60m 清理在一个独立的短事务里完成。
    pub async fn rollup_round(pool: &SqlitePool, now: i64) -> anyhow::Result<MetricRollupRound> {
        rollup_round_bounded(pool, now, None).await
    }

    /// [`rollup_round`] 的实现。`max_chunks` 只给测试模拟「回填中途停止」：
    /// 达到上限立即返回且**不执行清理**，已提交的块保持有效，下一次正常调用
    /// 会从水位继续。
    async fn rollup_round_bounded(
        pool: &SqlitePool,
        now: i64,
        max_chunks: Option<usize>,
    ) -> anyhow::Result<MetricRollupRound> {
        let mut report = MetricRollupRound::default();

        // ---------- 1. 水位 → 5m / 60m 的整小时窗口 ----------
        let last_5m: Option<i64> =
            sqlx::query_scalar("SELECT MAX(ts) FROM server_metric_rollups WHERE step_secs = 300")
                .fetch_one(pool)
                .await?;
        // 迁移 0082 之前的 5m 行没有计数（默认 0）。它们意味着「有指标均值、
        // 但没有可用率数据」，必须从原始 1 分钟表补算，否则公开页升级后只剩
        // 最近两个桶的 counts。原始表只保留 7 天，补算窗口也限定 7 天；更早的
        // 旧行保留 0，公开页不读它们。
        let legacy_5m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 300 AND samples = 0 AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        let (mut since_5m, until_5m) =
            recompute_window(last_5m, now, STEP_5M, server_samples::RETENTION_SECS);
        if let Some(ts) = legacy_5m {
            since_5m = since_5m.min(align_ts(ts, STEP_5M));
        }
        // 迁移 0083 的旧行：迁移把 7 天原始保留期内的行标成 `metrics_version = 2`
        // （待补）。从最早的那一行起重算，才能让升级后立刻享受 24h 快路径，
        // 而不是等 24 小时自然滚过去。回填完成后这些行变成 1，部分索引清空。
        let legacy_rates_5m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 300 AND metrics_version = 2 AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        if let Some(ts) = legacy_rates_5m {
            since_5m = since_5m.min(align_ts(ts, STEP_5M));
        }
        // 迁移 0084：`offline_secs = 0` 但有离线采样的 5m 行是旧行（迁移前
        // 没有时长数据）。从最早的一条起重算，回填出真实离线秒数；回填后
        // `offline_secs > 0`，条件自然不再命中。全程在线的桶 `samples =
        // online_samples`，本来就不需要时长，不会被反复回填。
        let legacy_secs_5m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 300 AND offline_secs = 0
                AND samples > online_samples AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        if let Some(ts) = legacy_secs_5m {
            since_5m = since_5m.min(align_ts(ts, STEP_5M));
        }
        let (first_hour_5m, last_hour_5m_end) = hour_range(since_5m, until_5m);

        // 60m 是 5m 的纯函数：只有 5m 行变化的小时才需要重算。因此 60m 的块
        // 区间从 5m 窗口所在小时出发；迁移 0082 的 60m 旧行（counts = 0）可能
        // 更早，单独把起点提前，用已存在的 5m 行补 counts。迁移 0083 的 60m
        // 旧行同理（`metrics_version = 2`）。
        let legacy_60m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 3600 AND samples = 0 AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        let legacy_rates_60m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 3600 AND metrics_version = 2 AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        // 迁移 0084：60m 旧行的 `offline_secs` 也可能是 0。正常情况下 5m 触发
        // 已经覆盖同一小时；这里单独再查一次，防止 5m 行已回填而 60m 行仍停在
        // 旧值的边界情况（例如中途升级 / 手工修库）。60m 行由 5m 行累加，
        // 所以仍然是从 5m 重算，不读原始表。
        let legacy_secs_60m: Option<i64> = sqlx::query_scalar(
            "SELECT MIN(ts) FROM server_metric_rollups
              WHERE step_secs = 3600 AND offline_secs = 0
                AND samples > online_samples AND ts >= ?",
        )
        .bind(now - server_samples::RETENTION_SECS)
        .fetch_one(pool)
        .await?;
        let mut since_60m = first_hour_5m;
        if let Some(ts) = legacy_60m {
            since_60m = since_60m.min(align_ts(ts, STEP_60M));
        }
        if let Some(ts) = legacy_rates_60m {
            since_60m = since_60m.min(align_ts(ts, STEP_60M));
        }
        if let Some(ts) = legacy_secs_60m {
            since_60m = since_60m.min(align_ts(ts, STEP_60M));
        }
        let until_60m = last_hour_5m_end;

        // ---------- 2. 用「真正有数据的小时」收紧块区间 ----------
        // 没有源数据时不能每轮空跑 168 个事务（首次安装、原始表为空、或水位
        // 停在 7 天前）。5m 源取本轮窗口内的原始采样范围；60m 源取 60m 窗口
        // 内已有的 5m 行范围。
        let raw: (Option<i64>, Option<i64>) =
            sqlx::query_as("SELECT MIN(ts), MAX(ts) FROM server_samples WHERE ts >= ? AND ts < ?")
                .bind(since_5m)
                .bind(until_5m)
                .fetch_one(pool)
                .await?;
        let five: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT MIN(ts), MAX(ts) FROM server_metric_rollups
              WHERE step_secs = 300 AND ts >= ? AND ts < ?",
        )
        .bind(since_60m)
        .bind(until_60m)
        .fetch_one(pool)
        .await?;

        let mut first_work_hour: Option<i64> = None;
        let mut last_work_hour_end: Option<i64> = None;
        for (min_ts, max_ts) in [ts_range(raw), ts_range(five)].into_iter().flatten() {
            let first = align_ts(min_ts, STEP_60M);
            let last_end = align_ts(max_ts, STEP_60M) + STEP_60M;
            first_work_hour = Some(first_work_hour.map_or(first, |hour| hour.min(first)));
            last_work_hour_end =
                Some(last_work_hour_end.map_or(last_end, |hour| hour.max(last_end)));
        }
        let first_work_hour = first_work_hour.map(|hour| hour.max(since_60m));
        let last_work_hour_end = last_work_hour_end.map(|hour| hour.min(until_60m));

        // ---------- 3. 从最老到最新逐块提交 ----------
        if let (Some(mut hour), Some(end_hour)) = (first_work_hour, last_work_hour_end) {
            while hour < end_hour {
                if let Some(limit) = max_chunks {
                    if report.chunks as usize >= limit {
                        // 模拟进程在中途退出：不清理，让水位停在已提交的块。
                        return Ok(report);
                    }
                }
                let chunk_end = hour + CHUNK_SECS;
                let five_start = hour.max(since_5m);
                let five_end = chunk_end.min(until_5m);
                let (upserted_5m, upserted_60m) =
                    rollup_chunk(pool, five_start, five_end, hour).await?;
                report.upserted_5m += upserted_5m;
                report.upserted_60m += upserted_60m;
                report.chunks += 1;
                hour = chunk_end;
            }
        }

        // ---------- 4. 清理：独立短事务（先聚合后清理） ----------
        let (pruned_5m, pruned_60m) = prune_rollups(pool, now).await?;
        report.pruned_5m = pruned_5m;
        report.pruned_60m = pruned_60m;
        report.prune_transactions = 1;
        Ok(report)
    }

    /// 在一个 `BEGIN IMMEDIATE` 事务里写一个 1 小时块：先 5m，再 60m。
    ///
    /// `[five_start, five_end)` 是该块与本轮 5m 窗口的交集；60m 始终覆盖完整的
    /// `[hour, hour + 3600)`，因为 60m 桶就是整小时，且块边界与桶边界对齐。
    /// 返回 `(5m upsert 行数, 60m upsert 行数)`。
    async fn rollup_chunk(
        pool: &SqlitePool,
        five_start: i64,
        five_end: i64,
        hour: i64,
    ) -> anyhow::Result<(u64, u64)> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let upserted_5m = if five_start < five_end {
            sqlx::query(UPSERT_5M_SQL)
                .bind(five_start)
                .bind(five_end)
                .execute(&mut *tx)
                .await?
                .rows_affected()
        } else {
            0
        };
        let upserted_60m = sqlx::query(UPSERT_60M_SQL)
            .bind(hour)
            .bind(hour + STEP_60M)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok((upserted_5m, upserted_60m))
    }

    /// 清理过期行：独立短事务，先删 5m 再删 60m。
    async fn prune_rollups(pool: &SqlitePool, now: i64) -> anyhow::Result<(u64, u64)> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let pruned_5m = sqlx::query(PRUNE_5M_SQL)
            .bind(now - RETENTION_5M)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        let pruned_60m = sqlx::query(PRUNE_60M_SQL)
            .bind(now - RETENTION_60M)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok((pruned_5m, pruned_60m))
    }

    /// 管理端指标查询：把源表（原始 1 分钟或 rollup）按 `bucket` 秒再聚合一次。
    ///
    /// * `source_step = 0`：读 `server_samples`（1 分钟原始）；
    /// * `source_step > 0`：读 `server_metric_rollups` 中该步长的行；
    /// * `[since, until)` 与桶起点都按 `bucket` 秒对齐，且按 **UTC+8 本地边界**
    ///   （见 [`align_bucket_ts`]）：30d / 90d 的 6h / 1d 桶与公开页日 / 6h 口径
    ///   一致；
    /// * 只返回**有源行**的桶；空桶由接口层补 `null`。所有值列都是 `AVG`，
    ///   NULL 不参与，整桶全 NULL 时该列是 `None`；
    /// * 原始表的 CPU / 连接数 / 进程数只聚合 `online = 1` 的行：离线行现在是
    ///   NULL，升级前的离线残值也不会进入曲线；rollup 源在写入时已做过过滤。
    ///
    /// 两个查询的 `WHERE` 都命中主键前缀（`server_samples` 的
    /// `(server_id, ts)`、rollup 的 `(server_id, step_secs, ts)`），不会扫全表。
    pub async fn series(
        pool: &SqlitePool,
        server_id: &str,
        since: i64,
        until: i64,
        source_step: i64,
        bucket: i64,
    ) -> anyhow::Result<Vec<ServerMetricPoint>> {
        if bucket <= 0 {
            anyhow::bail!("指标聚合步长必须为正数 / metric bucket must be positive");
        }
        let offset = crate::time::BUSINESS_UTC_OFFSET_SECS;
        let sql = if source_step == 0 {
            r#"
            SELECT ((ts + ?) / ?) * ? - ? AS ts,
                   AVG(CASE WHEN online = 1 THEN cpu_percent END) AS cpu_percent,
                   AVG(load1) AS load1,
                   AVG(mem_used) AS mem_used,
                   AVG(mem_total) AS mem_total,
                   AVG(disk_used) AS disk_used,
                   AVG(disk_total) AS disk_total,
                   AVG(rx_bps) AS rx_bps,
                   AVG(tx_bps) AS tx_bps,
                   AVG(CASE WHEN online = 1 THEN conn_count END) AS conn_count,
                   AVG(CASE WHEN online = 1 THEN process_count END) AS process_count
              FROM server_samples
             WHERE server_id = ? AND ts >= ? AND ts < ?
             GROUP BY ((ts + ?) / ?) * ? - ?
             ORDER BY 1 ASC
            "#
        } else {
            r#"
            SELECT ((ts + ?) / ?) * ? - ? AS ts,
                   AVG(cpu_percent) AS cpu_percent,
                   AVG(load1) AS load1,
                   AVG(mem_used) AS mem_used,
                   AVG(mem_total) AS mem_total,
                   AVG(disk_used) AS disk_used,
                   AVG(disk_total) AS disk_total,
                   AVG(rx_bps) AS rx_bps,
                   AVG(tx_bps) AS tx_bps,
                   AVG(conn_count) AS conn_count,
                   AVG(process_count) AS process_count
              FROM server_metric_rollups
             WHERE server_id = ? AND step_secs = ? AND ts >= ? AND ts < ?
             GROUP BY ((ts + ?) / ?) * ? - ?
             ORDER BY 1 ASC
            "#
        };

        let mut query = sqlx::query_as::<_, ServerMetricPoint>(sql)
            .bind(offset)
            .bind(bucket)
            .bind(bucket)
            .bind(offset)
            .bind(server_id);
        if source_step != 0 {
            query = query.bind(source_step);
        }
        Ok(query
            .bind(since)
            .bind(until)
            .bind(offset)
            .bind(bucket)
            .bind(bucket)
            .bind(offset)
            .fetch_all(pool)
            .await?)
    }

    /// 公开详情 24h 资源趋势专用的原始表聚合：与 [`series`] 的
    /// `source_step = 0` 分支同样的桶内 `AVG`，但 `load1` / `rx_bps` /
    /// `tx_bps` **也只聚合 `online = 1` 的采样**。
    ///
    /// 管理端 [`series`] 的这三列按**全部采样**平均（与 30d / 90d rollup 的
    /// `rx_bps` / `tx_bps` 口径一致），公开页不能复用：离线行可能带着掉线前
    /// 的速率残值，混进 24h 曲线会画出「机器已离线、流量还在跑」。CPU /
    /// 连接数 / 进程数在两个函数里都只取在线采样；内存 / 硬盘保持既有
    /// `COALESCE` 口径（`record_round` 写的是 0 兜底，不是残值）。
    ///
    /// NULL 语义与 [`series`] 相同：桶内没有任何在线采样、或该列全为 NULL
    /// 时结果就是 `None`，接口层序列化成 `null`，绝不补 0。只查询这一台
    /// 服务器，命中 `(server_id, ts)` 主键，不带地址或进程名。
    pub async fn series_online(
        pool: &SqlitePool,
        server_id: &str,
        since: i64,
        until: i64,
        bucket: i64,
    ) -> anyhow::Result<Vec<ServerMetricPoint>> {
        if bucket <= 0 {
            anyhow::bail!("指标聚合步长必须为正数 / metric bucket must be positive");
        }
        let offset = crate::time::BUSINESS_UTC_OFFSET_SECS;
        Ok(sqlx::query_as::<_, ServerMetricPoint>(
            r#"
            SELECT ((ts + ?) / ?) * ? - ? AS ts,
                   AVG(CASE WHEN online = 1 THEN cpu_percent END) AS cpu_percent,
                   AVG(CASE WHEN online = 1 THEN load1 END) AS load1,
                   AVG(mem_used) AS mem_used,
                   AVG(mem_total) AS mem_total,
                   AVG(disk_used) AS disk_used,
                   AVG(disk_total) AS disk_total,
                   AVG(CASE WHEN online = 1 THEN rx_bps END) AS rx_bps,
                   AVG(CASE WHEN online = 1 THEN tx_bps END) AS tx_bps,
                   AVG(CASE WHEN online = 1 THEN conn_count END) AS conn_count,
                   AVG(CASE WHEN online = 1 THEN process_count END) AS process_count
              FROM server_samples
             WHERE server_id = ? AND ts >= ? AND ts < ?
             GROUP BY ((ts + ?) / ?) * ? - ?
             ORDER BY 1 ASC
            "#,
        )
        .bind(offset)
        .bind(bucket)
        .bind(bucket)
        .bind(offset)
        .bind(server_id)
        .bind(since)
        .bind(until)
        .bind(offset)
        .bind(bucket)
        .bind(bucket)
        .bind(offset)
        .fetch_all(pool)
        .await?)
    }

    /// 公开详情资源趋势的读路径：按 `source_step` 选源，并**按桶**回退原始表。
    ///
    /// * `source_step = 0` 直接走 [`series_online`]（1 分钟原始采样，桶内只统计
    ///   `online = 1` 的 CPU / 负载 / 速率 / 连接数 / 进程数）；
    /// * `source_step > 0` 先读 `server_metric_rollups` 中该步长的行，按请求
    ///   桶宽再聚合。在线列（`cpu_percent` / `load1_online` / `rx_bps_online` /
    ///   `tx_bps_online` / `conn_count` / `process_count`）按 `online_samples`
    ///   加权，内存 / 硬盘按 `samples` 加权：桶完整时与直接对原始采样取平均
    ///   一致，5 分钟桶只覆盖部分采样时也不会让「1 条采样」和「12 条采样」
    ///   等权。所有列都跳过 NULL，整桶没有有效值时保持 `None`（接口层写
    ///   `null`，绝不写 0）。
    /// * **缺数据回退**：某个桶没有 rollup 行、`samples = 0`（0082 之前的旧行）
    ///   或没有任何 `load1_online`（0085 之前写入 / 原始表还能补）时，该桶改读
    ///   [`series_online`]；原始表里也没有这一桶时，保留 rollup 值（历史负载
    ///   可能因此是 `null`，但不会把离线残值画成在线负载）。
    ///
    /// 只查询一台服务器，命中 `(server_id, step_secs, ts)` / `(server_id, ts)`
    /// 主键，不带地址、token 或进程名。
    pub async fn series_public(
        pool: &SqlitePool,
        server_id: &str,
        since: i64,
        until: i64,
        source_step: i64,
        bucket: i64,
    ) -> anyhow::Result<Vec<ServerMetricPoint>> {
        if bucket <= 0 {
            anyhow::bail!("指标聚合步长必须为正数 / metric bucket must be positive");
        }
        if source_step == 0 {
            return series_online(pool, server_id, since, until, bucket).await;
        }

        /// rollup 聚合成请求桶之后的一行；`load1_online_rows` 只用于判断该桶
        /// 是否需要回退原始表，不进入 API 响应。
        #[derive(sqlx::FromRow)]
        struct RollupPoint {
            ts: i64,
            cpu_percent: Option<f64>,
            load1: Option<f64>,
            mem_used: Option<f64>,
            mem_total: Option<f64>,
            disk_used: Option<f64>,
            disk_total: Option<f64>,
            rx_bps: Option<f64>,
            tx_bps: Option<f64>,
            conn_count: Option<f64>,
            process_count: Option<f64>,
            load1_online_rows: i64,
        }

        impl From<ServerMetricPoint> for RollupPoint {
            fn from(point: ServerMetricPoint) -> Self {
                Self {
                    ts: point.ts,
                    cpu_percent: point.cpu_percent,
                    load1: point.load1,
                    mem_used: point.mem_used,
                    mem_total: point.mem_total,
                    disk_used: point.disk_used,
                    disk_total: point.disk_total,
                    rx_bps: point.rx_bps,
                    tx_bps: point.tx_bps,
                    conn_count: point.conn_count,
                    process_count: point.process_count,
                    load1_online_rows: i64::from(point.load1.is_some()),
                }
            }
        }

        impl From<RollupPoint> for ServerMetricPoint {
            fn from(point: RollupPoint) -> Self {
                Self {
                    ts: point.ts,
                    cpu_percent: point.cpu_percent,
                    load1: point.load1,
                    mem_used: point.mem_used,
                    mem_total: point.mem_total,
                    disk_used: point.disk_used,
                    disk_total: point.disk_total,
                    rx_bps: point.rx_bps,
                    tx_bps: point.tx_bps,
                    conn_count: point.conn_count,
                    process_count: point.process_count,
                }
            }
        }

        let offset = crate::time::BUSINESS_UTC_OFFSET_SECS;
        let rows: Vec<RollupPoint> = sqlx::query_as(
            r#"
            SELECT ((ts + ?) / ?) * ? - ? AS ts,
                   CASE WHEN SUM(CASE WHEN cpu_percent IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(cpu_percent * online_samples)
                             / SUM(CASE WHEN cpu_percent IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS cpu_percent,
                   CASE WHEN SUM(CASE WHEN load1_online IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(load1_online * online_samples)
                             / SUM(CASE WHEN load1_online IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS load1,
                   CASE WHEN SUM(CASE WHEN mem_used IS NOT NULL
                                       THEN samples ELSE 0 END) > 0
                        THEN SUM(mem_used * samples)
                             / SUM(CASE WHEN mem_used IS NOT NULL
                                        THEN samples ELSE 0 END)
                   END AS mem_used,
                   CASE WHEN SUM(CASE WHEN mem_total IS NOT NULL
                                       THEN samples ELSE 0 END) > 0
                        THEN SUM(mem_total * samples)
                             / SUM(CASE WHEN mem_total IS NOT NULL
                                        THEN samples ELSE 0 END)
                   END AS mem_total,
                   CASE WHEN SUM(CASE WHEN disk_used IS NOT NULL
                                       THEN samples ELSE 0 END) > 0
                        THEN SUM(disk_used * samples)
                             / SUM(CASE WHEN disk_used IS NOT NULL
                                        THEN samples ELSE 0 END)
                   END AS disk_used,
                   CASE WHEN SUM(CASE WHEN disk_total IS NOT NULL
                                       THEN samples ELSE 0 END) > 0
                        THEN SUM(disk_total * samples)
                             / SUM(CASE WHEN disk_total IS NOT NULL
                                        THEN samples ELSE 0 END)
                   END AS disk_total,
                   CASE WHEN SUM(CASE WHEN rx_bps_online IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(rx_bps_online * online_samples)
                             / SUM(CASE WHEN rx_bps_online IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS rx_bps,
                   CASE WHEN SUM(CASE WHEN tx_bps_online IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(tx_bps_online * online_samples)
                             / SUM(CASE WHEN tx_bps_online IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS tx_bps,
                   CASE WHEN SUM(CASE WHEN conn_count IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(conn_count * online_samples)
                             / SUM(CASE WHEN conn_count IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS conn_count,
                   CASE WHEN SUM(CASE WHEN process_count IS NOT NULL
                                       THEN online_samples ELSE 0 END) > 0
                        THEN SUM(process_count * online_samples)
                             / SUM(CASE WHEN process_count IS NOT NULL
                                        THEN online_samples ELSE 0 END)
                   END AS process_count,
                   SUM(CASE WHEN load1_online IS NOT NULL THEN 1 ELSE 0 END)
                       AS load1_online_rows
              FROM server_metric_rollups
             WHERE server_id = ? AND step_secs = ? AND ts >= ? AND ts < ?
               AND samples > 0
             GROUP BY ((ts + ?) / ?) * ? - ?
             ORDER BY 1 ASC
            "#,
        )
        .bind(offset)
        .bind(bucket)
        .bind(bucket)
        .bind(offset)
        .bind(server_id)
        .bind(source_step)
        .bind(since)
        .bind(until)
        .bind(offset)
        .bind(bucket)
        .bind(bucket)
        .bind(offset)
        .fetch_all(pool)
        .await?;

        let mut by_ts: std::collections::HashMap<i64, RollupPoint> =
            std::collections::HashMap::with_capacity(rows.len());
        for row in rows {
            by_ts.insert(row.ts, row);
        }

        // 请求窗口内的每个桶：没有 rollup 行、旧行 counts 缺失、或没有在线
        // 负载时，都改读原始表。窗口外的行即使被查询带出来也不会参与。
        let mut fallback: Vec<i64> = Vec::new();
        // 桶起点按 **UTC+8** 对齐（30d 的 6h 桶与公开可用率同口径）；不能
        // 用 epoch 取余，否则 6h / 1d 桶会和 SQL 的 GROUP BY 错开 8 小时。
        let mut ts = align_bucket_ts(since, bucket);
        while ts < until {
            match by_ts.get(&ts) {
                Some(row) if row.load1_online_rows > 0 => {}
                _ => fallback.push(ts),
            }
            ts += bucket;
        }
        if let (Some(first), Some(last)) = (fallback.first().copied(), fallback.last().copied()) {
            let raw = series_online(pool, server_id, first, last + bucket, bucket).await?;
            let mut raw_by_ts: std::collections::HashMap<i64, ServerMetricPoint> =
                std::collections::HashMap::with_capacity(raw.len());
            for point in raw {
                raw_by_ts.insert(point.ts, point);
            }
            for ts in fallback {
                if let Some(point) = raw_by_ts.remove(&ts) {
                    by_ts.insert(ts, RollupPoint::from(point));
                }
            }
        }

        let mut points: Vec<ServerMetricPoint> =
            by_ts.into_values().map(ServerMetricPoint::from).collect();
        points.sort_unstable_by_key(|point| point.ts);
        Ok(points)
    }

    #[cfg(test)]
    mod tests {
        use super::super::server_samples;
        use super::super::servers;
        use super::*;
        use crate::Db;

        async fn setup() -> (SqlitePool, String) {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let (server, _) = servers::create(&db.pool, "香港-01", "10.0.0.1", "external")
                .await
                .unwrap();
            (db.pool, server.id)
        }

        /// 直接写一条原始采样；生产路径是 `record_round`，这里需要指定历史时间
        /// 与任意 NULL 组合，所以测试里直接插入。
        #[allow(clippy::too_many_arguments)]
        async fn raw(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            cpu: Option<f64>,
            load1: f64,
            mem: (i64, i64),
            disk: (i64, i64),
            rx: Option<f64>,
            tx: Option<f64>,
            conn: Option<i64>,
            process: Option<i64>,
        ) {
            sqlx::query(
                "INSERT INTO server_samples
                    (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                     disk_used, disk_total, cpu_percent, conn_count,
                     process_count, rx_bps, tx_bps)
                 VALUES (?, ?, 60, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(server_id)
            .bind(ts)
            .bind(load1)
            .bind(mem.0)
            .bind(mem.1)
            .bind(disk.0)
            .bind(disk.1)
            .bind(cpu)
            .bind(conn)
            .bind(process)
            .bind(rx)
            .bind(tx)
            .execute(pool)
            .await
            .unwrap();
        }

        /// 直接写一条 `online = 0` 的离线采样，用来验证在线过滤；生产路径
        /// 现在会把 CPU / 连接数 / 进程数写成 NULL，这里仍允许填残值。
        #[allow(clippy::too_many_arguments)]
        async fn raw_offline(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            cpu: Option<f64>,
            load1: f64,
            mem: (i64, i64),
            disk: (i64, i64),
            rx: Option<f64>,
            tx: Option<f64>,
            conn: Option<i64>,
            process: Option<i64>,
        ) {
            sqlx::query(
                "INSERT INTO server_samples
                    (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                     disk_used, disk_total, cpu_percent, conn_count,
                     process_count, rx_bps, tx_bps)
                 VALUES (?, ?, 60, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(server_id)
            .bind(ts)
            .bind(load1)
            .bind(mem.0)
            .bind(mem.1)
            .bind(disk.0)
            .bind(disk.1)
            .bind(cpu)
            .bind(conn)
            .bind(process)
            .bind(rx)
            .bind(tx)
            .execute(pool)
            .await
            .unwrap();
        }

        /// 直接写一条 rollup 行（用于构造 5m→60m 与保留期场景）。
        #[allow(clippy::too_many_arguments)]
        async fn rollup_row(
            pool: &SqlitePool,
            server_id: &str,
            step_secs: i64,
            ts: i64,
            cpu: Option<f64>,
            load1: Option<f64>,
            mem: (Option<i64>, Option<i64>),
            disk: (Option<i64>, Option<i64>),
            rx: Option<f64>,
            tx: Option<f64>,
            conn: Option<i64>,
            process: Option<i64>,
        ) {
            sqlx::query(
                "INSERT INTO server_metric_rollups
                    (server_id, step_secs, ts, cpu_percent, load1, mem_used,
                     mem_total, disk_used, disk_total, rx_bps, tx_bps,
                     conn_count, process_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(server_id)
            .bind(step_secs)
            .bind(ts)
            .bind(cpu)
            .bind(load1)
            .bind(mem.0)
            .bind(mem.1)
            .bind(disk.0)
            .bind(disk.1)
            .bind(rx)
            .bind(tx)
            .bind(conn)
            .bind(process)
            .execute(pool)
            .await
            .unwrap();
        }

        async fn rollup_values(
            pool: &SqlitePool,
            server_id: &str,
            step_secs: i64,
        ) -> Vec<ServerMetricPoint> {
            sqlx::query_as::<_, ServerMetricPoint>(
                "SELECT ts, cpu_percent, load1, mem_used, mem_total, disk_used,
                        disk_total, rx_bps, tx_bps, conn_count, process_count
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = ?
                  ORDER BY ts ASC",
            )
            .bind(server_id)
            .bind(step_secs)
            .fetch_all(pool)
            .await
            .unwrap()
        }

        fn base_5m(now: i64) -> i64 {
            align_ts(now, STEP_5M)
        }

        /// 5 分钟桶内取平均；NULL 不参与，整桶全 NULL 的列保持 NULL。
        #[tokio::test]
        async fn rollup_averages_five_minute_buckets_and_preserves_null() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let base = base_5m(now);

            // 同一桶 3 条：cpu 10 / NULL / 20 → 15；tx 全 NULL → NULL；
            // conn 0 / 4 / NULL → 2（0 是真实读数，必须参与平均）。
            raw(
                &pool,
                &server_id,
                base,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                Some(1_000.0),
                None,
                Some(0),
                None,
            )
            .await;
            raw(
                &pool,
                &server_id,
                base + 60,
                None,
                2.0,
                (300, 1_000),
                (20, 100),
                None,
                None,
                Some(4),
                None,
            )
            .await;
            raw(
                &pool,
                &server_id,
                base + 120,
                Some(20.0),
                3.0,
                (200, 1_000),
                (30, 100),
                Some(3_000.0),
                None,
                None,
                None,
            )
            .await;
            // 另一个桶：只验证 5m 分桶边界，以及非 NULL 的 process。
            raw(
                &pool,
                &server_id,
                base + 300,
                None,
                4.0,
                (0, 0),
                (0, 0),
                None,
                Some(500.0),
                None,
                Some(9),
            )
            .await;

            rollup_round(&pool, base + 600).await.unwrap();
            let rows = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(rows.len(), 2, "只返回有原始采样的 5 分钟桶：{rows:?}");
            assert_eq!(rows[0].ts, base, "桶起点必须对齐到 300 秒");
            assert_eq!(rows[0].cpu_percent, Some(15.0));
            assert_eq!(rows[0].load1, Some(2.0));
            assert_eq!(rows[0].mem_used, Some(200.0));
            assert_eq!(rows[0].mem_total, Some(1_000.0));
            assert_eq!(rows[0].disk_used, Some(20.0));
            assert_eq!(rows[0].disk_total, Some(100.0));
            assert_eq!(rows[0].rx_bps, Some(2_000.0));
            assert_eq!(
                rows[0].tx_bps, None,
                "整桶 tx 都是 NULL 时必须保持 NULL，不能写 0"
            );
            assert_eq!(rows[0].conn_count, Some(2.0), "0 条连接是真实读数");
            assert_eq!(
                rows[0].process_count, None,
                "整桶 process 都是 NULL 时必须保持 NULL"
            );

            assert_eq!(rows[1].ts, base + 300);
            assert_eq!(rows[1].cpu_percent, None);
            assert_eq!(rows[1].tx_bps, Some(500.0));
            assert_eq!(rows[1].process_count, Some(9.0));
        }

        /// 离线采样的 CPU / 连接数 / 进程数是 NULL，rollup 的 AVG 会跳过它们，
        /// 不能把掉线前残值混进 5 分钟 / 60 分钟均值。
        #[tokio::test]
        async fn rollup_ignores_offline_residual_metrics() {
            let (pool, server_id) = setup().await;
            let base = align_ts(1_700_000_000, STEP_5M);

            // 在线：10% / 10 连接 / 10 进程。
            servers::update_health(
                &pool,
                &server_id,
                "1.0.0",
                &servers::HealthSnapshot {
                    load1: 1.0,
                    cpu_percent: Some(10.0),
                    conn_count: Some(10),
                    process_count: Some(10),
                    mem_used: 100,
                    mem_total: 200,
                    disk_used: 10,
                    disk_total: 100,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            servers::mark_online(&pool, &server_id).await.unwrap();
            server_samples::record_round(&pool, base).await.unwrap();

            // 掉线：servers 里仍是 90% / 990 / 990 的残值，采样行必须是 NULL。
            servers::update_health(
                &pool,
                &server_id,
                "1.0.0",
                &servers::HealthSnapshot {
                    load1: 2.0,
                    cpu_percent: Some(90.0),
                    conn_count: Some(990),
                    process_count: Some(990),
                    mem_used: 200,
                    mem_total: 200,
                    disk_used: 20,
                    disk_total: 100,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            servers::mark_offline(&pool, &server_id).await.unwrap();
            server_samples::record_round(&pool, base + 60)
                .await
                .unwrap();

            rollup_round(&pool, base + STEP_5M).await.unwrap();
            let rows = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(rows.len(), 1, "同一 5 分钟桶只有一行：{rows:?}");
            assert_eq!(rows[0].cpu_percent, Some(10.0), "离线残值 90% 不能混进均值");
            assert_eq!(
                rows[0].conn_count,
                Some(10.0),
                "离线残值 990 不能混进连接均值"
            );
            assert_eq!(
                rows[0].process_count,
                Some(10.0),
                "离线残值 990 不能混进进程均值"
            );
        }

        /// 重复执行幂等；同一桶迟到的原始采样会被重新平均并覆盖。
        #[tokio::test]
        async fn rollup_is_idempotent_and_updates_late_samples() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let base = base_5m(now);

            raw(
                &pool,
                &server_id,
                base,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                Some(100.0),
                Some(50.0),
                Some(1),
                Some(10),
            )
            .await;
            rollup_round(&pool, base + STEP_5M).await.unwrap();
            let first = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(first.len(), 1);
            assert_eq!(first[0].cpu_percent, Some(10.0));

            // 同一窗口再跑：行数不变，值不变。
            rollup_round(&pool, base + STEP_5M).await.unwrap();
            let again = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(again.len(), 1, "upsert 不能产生第二行");
            assert_eq!(again[0], first[0], "重复执行必须幂等");

            // 迟到的同一桶采样：重算后取 (10 + 30) / 2 = 20。
            raw(
                &pool,
                &server_id,
                base + 60,
                Some(30.0),
                3.0,
                (300, 1_000),
                (30, 100),
                Some(300.0),
                None,
                Some(3),
                Some(30),
            )
            .await;
            rollup_round(&pool, base + STEP_5M).await.unwrap();
            let updated = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(updated.len(), 1);
            assert_eq!(updated[0].cpu_percent, Some(20.0));
            assert_eq!(updated[0].load1, Some(2.0));
            assert_eq!(updated[0].mem_used, Some(200.0));
            assert_eq!(
                updated[0].tx_bps,
                Some(50.0),
                "新增行 tx 为 NULL 时，平均值只由旧的非 NULL 值决定"
            );
        }

        /// 两个进程 / 两次调用同时 rollup：`BEGIN IMMEDIATE` 串行化写事务，
        /// 后到的一轮看到前一轮的行再覆盖，不会报错或写出重复桶。
        #[tokio::test]
        async fn rollup_round_is_safe_under_concurrent_calls() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let base = base_5m(now);
            raw(
                &pool,
                &server_id,
                base,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                Some(1_000.0),
                Some(500.0),
                Some(1),
                Some(10),
            )
            .await;
            raw(
                &pool,
                &server_id,
                base + 60,
                Some(30.0),
                3.0,
                (300, 1_000),
                (30, 100),
                Some(3_000.0),
                None,
                Some(3),
                Some(30),
            )
            .await;

            let (first, second) = tokio::join!(
                rollup_round(&pool, base + STEP_5M),
                rollup_round(&pool, base + STEP_5M)
            );
            first.unwrap();
            second.unwrap();

            let rows = rollup_values(&pool, &server_id, STEP_5M).await;
            assert_eq!(rows.len(), 1, "并发执行不能产生重复桶：{rows:?}");
            assert_eq!(rows[0].ts, base);
            assert_eq!(rows[0].cpu_percent, Some(20.0));

            let sixty = rollup_values(&pool, &server_id, STEP_60M).await;
            assert_eq!(sixty.len(), 1, "60m 行同样只能有一行：{sixty:?}");
            assert_eq!(sixty[0].cpu_percent, Some(20.0));
        }

        /// 60 分钟行由 12 个 5 分钟行取平均；空桶不补行。
        #[tokio::test]
        async fn rollup_builds_sixty_minute_rows_from_five_minute_rows() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let hour = align_ts(now, STEP_60M);
            for index in 0..12 {
                rollup_row(
                    &pool,
                    &server_id,
                    STEP_5M,
                    hour + index * STEP_5M,
                    Some(index as f64),
                    Some(index as f64 / 2.0),
                    (Some(100 + index), Some(1_000)),
                    (Some(10), Some(100)),
                    Some(index as f64 * 100.0),
                    None,
                    Some(index),
                    Some(100 + index),
                )
                .await;
            }

            rollup_round(&pool, hour + STEP_60M).await.unwrap();
            let rows = rollup_values(&pool, &server_id, STEP_60M).await;
            assert_eq!(rows.len(), 1, "12 个 5m 桶应合成一行 60m：{rows:?}");
            assert_eq!(rows[0].ts, hour);
            assert_eq!(rows[0].cpu_percent, Some(5.5), "0..=11 的平均");
            assert_eq!(rows[0].load1, Some(2.75));
            assert_eq!(rows[0].mem_used, Some(105.5));
            assert_eq!(rows[0].rx_bps, Some(550.0));
            assert_eq!(rows[0].tx_bps, None, "12 个源桶都没有 tx 时保持 NULL");
            assert_eq!(rows[0].conn_count, Some(5.5));
        }

        /// 迁移 0083：5m 只平均在线采样的速率 / 延迟；60m 再按 5m 行的
        /// `online_samples` 加权平均。离线残值不参与，全离线桶保持 NULL。
        #[tokio::test]
        async fn rollup_online_rates_and_latency_exclude_offline_and_weight_sixty() {
            let (pool, server_id) = setup().await;
            let hour = align_ts(1_700_000_000, STEP_60M);

            // 桶 A：1 在线 + 1 离线；离线残值很大，不能进入均值。
            // 桶 B：3 在线 + 1 离线；在线采样数是 A 的 3 倍，60m 加权后是 3000。
            // 桶 C：全离线；新列必须保持 NULL，但 counts 仍计入分母。
            for (ts, online, rx, tx, latency) in [
                (hour, false, 99_000.0, 88_000.0, 900_i64),
                (hour + 60, true, 1_000.0, 500.0, 100),
                (hour + 300, false, 77_000.0, 66_000.0, 800),
                (hour + 360, true, 3_000.0, 1_500.0, 200),
                (hour + 420, true, 3_000.0, 1_500.0, 200),
                (hour + 480, true, 3_000.0, 1_500.0, 200),
                (hour + 600, false, 55_000.0, 44_000.0, 700),
                (hour + 660, false, 55_000.0, 44_000.0, 700),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples
                        (server_id, ts, sample_secs, online, rx_bps, tx_bps, latency_ms)
                     VALUES (?, ?, 60, ?, ?, ?, ?)",
                )
                .bind(&server_id)
                .bind(ts)
                .bind(i64::from(online))
                .bind(rx)
                .bind(tx)
                .bind(latency)
                .execute(&pool)
                .await
                .unwrap();
            }

            rollup_round(&pool, hour + STEP_60M).await.unwrap();

            type FiveRow = (i64, i64, Option<f64>, Option<f64>, Option<f64>, i64);
            let five: Vec<FiveRow> = sqlx::query_as(
                "SELECT ts, offline_secs, rx_bps_online, tx_bps_online, latency_ms,
                        metrics_version
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300
                  ORDER BY ts",
            )
            .bind(&server_id)
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(five.len(), 3, "{five:?}");
            assert_eq!(
                five[0],
                (hour, 60, Some(1_000.0), Some(500.0), Some(100.0), 1),
                "离线残值 99000 / 900 不能混进在线均值；离线 60 秒仍要计入"
            );
            assert_eq!(
                five[1],
                (hour + 300, 60, Some(3_000.0), Some(1_500.0), Some(200.0), 1)
            );
            assert_eq!(
                five[2],
                (hour + 600, 120, None, None, None, 1),
                "全离线桶三列必须保持 NULL，但 offline_secs 要累计 2 × 60 秒"
            );

            let sixty: (i64, Option<f64>, Option<f64>, Option<f64>, i64, i64) = sqlx::query_as(
                "SELECT offline_secs, rx_bps_online, tx_bps_online, latency_ms,
                            samples, online_samples
                       FROM server_metric_rollups
                      WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(
                sixty,
                (240, Some(2_500.0), Some(1_250.0), Some(175.0), 8, 4),
                "60m 必须按在线采样数加权（等权会得到 2000 / 150），离线秒数直接累加"
            );
        }

        /// 迁移 0083 标记的 7 天待补行会在下一轮按小时块回填；回填完成后
        /// `metrics_version = 2` 清空，稳态轮不再重扫这 7 天。
        #[tokio::test]
        async fn migration_0083_pending_rows_are_backfilled_and_not_repeated() {
            let (pool, server_id) = setup().await;
            let now = align_ts(1_700_000_400, STEP_60M);
            let start = now - 3 * 3_600;
            seed_minutes(&pool, &server_id, start, 3 * 60).await;
            for index in 0..3 {
                let ts = start + index * 3_600;
                rollup_row(
                    &pool,
                    &server_id,
                    STEP_5M,
                    ts,
                    Some(1.0),
                    Some(1.0),
                    (Some(1), Some(1)),
                    (Some(1), Some(1)),
                    Some(1.0),
                    Some(1.0),
                    Some(1),
                    Some(1),
                )
                .await;
                rollup_row(
                    &pool,
                    &server_id,
                    STEP_60M,
                    ts,
                    Some(1.0),
                    Some(1.0),
                    (Some(1), Some(1)),
                    (Some(1), Some(1)),
                    Some(1.0),
                    Some(1.0),
                    Some(1),
                    Some(1),
                )
                .await;
            }
            // 迁移 0083 对 7 天内的旧行做的事：打上待补标记。
            sqlx::query("UPDATE server_metric_rollups SET metrics_version = 2")
                .execute(&pool)
                .await
                .unwrap();

            let report = rollup_round(&pool, now).await.unwrap();
            assert_eq!(report.chunks, 3, "3 小时待补 = 3 个块");
            let pending: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM server_metric_rollups WHERE metrics_version = 2",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(pending, 0, "待补行必须全部变成 metrics_version = 1");
            let backfilled: (Option<f64>, Option<f64>, i64) = sqlx::query_as(
                "SELECT rx_bps_online, tx_bps_online, metrics_version
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(start)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(backfilled.2, 1);
            assert!(
                backfilled.0.is_some() && backfilled.1.is_some(),
                "回填后在线速率不能为空：{backfilled:?}"
            );

            let steady = rollup_round(&pool, now).await.unwrap();
            assert!(
                steady.chunks <= 2,
                "回填完成后稳态轮不能重扫 7 天：{steady:?}"
            );
        }

        /// 保留期：5m > 30 天、60m > 90 天清理；未过期行保留。
        #[tokio::test]
        async fn rollup_prunes_rows_past_retention() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let old_5m = now - RETENTION_5M - 86_400;
            let keep_5m = now - RETENTION_5M + 86_400;
            let old_60m = now - RETENTION_60M - 86_400;
            let keep_60m = now - RETENTION_60M + 86_400;

            rollup_row(
                &pool,
                &server_id,
                STEP_5M,
                old_5m,
                Some(1.0),
                Some(1.0),
                (Some(1), Some(1)),
                (Some(1), Some(1)),
                Some(1.0),
                Some(1.0),
                Some(1),
                Some(1),
            )
            .await;
            rollup_row(
                &pool,
                &server_id,
                STEP_5M,
                keep_5m,
                Some(2.0),
                Some(2.0),
                (Some(2), Some(2)),
                (Some(2), Some(2)),
                Some(2.0),
                Some(2.0),
                Some(2),
                Some(2),
            )
            .await;
            rollup_row(
                &pool,
                &server_id,
                STEP_60M,
                old_60m,
                Some(3.0),
                Some(3.0),
                (Some(3), Some(3)),
                (Some(3), Some(3)),
                Some(3.0),
                Some(3.0),
                Some(3),
                Some(3),
            )
            .await;
            rollup_row(
                &pool,
                &server_id,
                STEP_60M,
                keep_60m,
                Some(4.0),
                Some(4.0),
                (Some(4), Some(4)),
                (Some(4), Some(4)),
                Some(4.0),
                Some(4.0),
                Some(4),
                Some(4),
            )
            .await;

            let report = rollup_round(&pool, now).await.unwrap();
            assert_eq!(report.pruned_5m, 1, "只删除 30 天前的 5m 行");
            assert_eq!(report.pruned_60m, 1, "只删除 90 天前的 60m 行");

            let five = rollup_values(&pool, &server_id, STEP_5M).await;
            assert!(
                five.iter().all(|row| row.ts != old_5m),
                "30 天前的 5m 行必须删除：{five:?}"
            );
            assert!(
                five.iter().any(|row| row.ts == keep_5m),
                "29 天前的 5m 行必须保留：{five:?}"
            );
            let sixty = rollup_values(&pool, &server_id, STEP_60M).await;
            assert!(
                sixty.iter().all(|row| row.ts != old_60m),
                "90 天前的 60m 行必须删除：{sixty:?}"
            );
            assert!(
                sixty.iter().any(|row| row.ts == keep_60m),
                "89 天前的 60m 行必须保留：{sixty:?}"
            );
        }

        /// 30d / 90d 的 6 小时与 1 天桶按 UTC+8 本地边界对齐：UTC+8 的
        /// 00:00 前 1 分钟属于前一桶，00:00 起属于新桶；epoch 对齐会把这两条
        /// 采样合并到同一个桶，测试会因此失败。
        #[tokio::test]
        async fn series_buckets_follow_utc8_day_and_six_hour_boundaries() {
            let (pool, server_id) = setup().await;
            let day_start = crate::time::business_day_start(20_000);
            // 本地 23:59 一条、次日 00:01 一条。
            raw(
                &pool,
                &server_id,
                day_start - 60,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                None,
                None,
                Some(10),
                Some(100),
            )
            .await;
            raw(
                &pool,
                &server_id,
                day_start + 60,
                Some(20.0),
                1.0,
                (100, 1_000),
                (10, 100),
                None,
                None,
                Some(10),
                Some(100),
            )
            .await;

            let six = series(
                &pool,
                &server_id,
                day_start - 21_600,
                day_start + 21_600,
                0,
                21_600,
            )
            .await
            .unwrap();
            assert_eq!(six.len(), 2, "UTC+8 6h 桶必须把跨午夜样本分开：{six:?}");
            assert_eq!(six[0].ts, day_start - 21_600);
            assert_eq!(six[0].cpu_percent, Some(10.0));
            assert_eq!(six[1].ts, day_start);
            assert_eq!(six[1].cpu_percent, Some(20.0));

            let daily = series(
                &pool,
                &server_id,
                day_start - 86_400,
                day_start + 86_400,
                0,
                86_400,
            )
            .await
            .unwrap();
            assert_eq!(daily.len(), 2, "UTC+8 日桶必须把跨午夜样本分开：{daily:?}");
            assert_eq!(daily[0].ts, day_start - 86_400);
            assert_eq!(daily[0].cpu_percent, Some(10.0));
            assert_eq!(daily[1].ts, day_start);
            assert_eq!(daily[1].cpu_percent, Some(20.0));
        }

        /// 查询接口：按步长分桶、只返回有源的桶、NULL 保持为 None；
        /// 原始表与 rollup 表都走同一条路径。
        #[tokio::test]
        async fn series_rebuckets_raw_and_rollup_sources() {
            let (pool, server_id) = setup().await;
            let now = 1_700_000_000;
            let base = base_5m(now);
            raw(
                &pool,
                &server_id,
                base,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                Some(1_000.0),
                None,
                Some(1),
                None,
            )
            .await;
            raw(
                &pool,
                &server_id,
                base + 60,
                Some(30.0),
                3.0,
                (300, 1_000),
                (30, 100),
                None,
                Some(500.0),
                Some(3),
                None,
            )
            .await;
            raw(
                &pool,
                &server_id,
                base + 300,
                None,
                2.0,
                (200, 1_000),
                (20, 100),
                None,
                None,
                None,
                None,
            )
            .await;

            let rows = series(&pool, &server_id, base, base + 600, 0, 300)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2, "base+600 无采样，不能补行：{rows:?}");
            assert_eq!(rows[0].ts, base);
            assert_eq!(rows[0].cpu_percent, Some(20.0));
            assert_eq!(rows[0].tx_bps, Some(500.0));
            assert_eq!(rows[1].ts, base + 300);
            assert_eq!(rows[1].cpu_percent, None);
            assert_eq!(rows[1].load1, Some(2.0));
            assert_eq!(rows[1].rx_bps, None);

            // rollup 源：两个 5m 行在 10 分钟桶里取平均。
            rollup_row(
                &pool,
                &server_id,
                STEP_5M,
                base,
                Some(10.0),
                Some(1.0),
                (Some(100), Some(1_000)),
                (Some(10), Some(100)),
                Some(1_000.0),
                None,
                Some(1),
                None,
            )
            .await;
            rollup_row(
                &pool,
                &server_id,
                STEP_5M,
                base + 300,
                Some(30.0),
                Some(3.0),
                (Some(300), Some(1_000)),
                (Some(30), Some(100)),
                Some(3_000.0),
                None,
                Some(3),
                None,
            )
            .await;
            let rows = series(&pool, &server_id, base, base + 600, STEP_5M, 600)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].ts, base);
            assert_eq!(rows[0].cpu_percent, Some(20.0));
            assert_eq!(rows[0].rx_bps, Some(2_000.0));
            assert_eq!(rows[0].conn_count, Some(2.0));
            assert_eq!(rows[0].tx_bps, None);
        }

        /// 公开详情专用读路径：`load1` / `rx_bps` / `tx_bps` 只聚合在线采样，
        /// 离线残值不参与；只有离线采样的桶这些列保持 NULL，而内存 / 硬盘
        /// 仍按既有 `COALESCE` 口径参与平均。
        #[tokio::test]
        async fn series_online_excludes_offline_residual_load_and_rates() {
            let (pool, server_id) = setup().await;
            let base = base_5m(1_700_000_000);

            // 在线：CPU 10、负载 1、rx 100、tx NULL、2 连接、100 进程。
            raw(
                &pool,
                &server_id,
                base,
                Some(10.0),
                1.0,
                (100, 1_000),
                (10, 100),
                Some(100.0),
                None,
                Some(2),
                Some(100),
            )
            .await;
            // 离线：升级前残留的 90% / 负载 9 / 速率 900 / 900 连接 / 900 进程。
            raw_offline(
                &pool,
                &server_id,
                base + 60,
                Some(90.0),
                9.0,
                (200, 1_000),
                (20, 100),
                Some(900.0),
                Some(900.0),
                Some(900),
                Some(900),
            )
            .await;
            // 另一个桶只有离线采样：在线列必须全是 NULL。
            raw_offline(
                &pool,
                &server_id,
                base + 300,
                Some(90.0),
                9.0,
                (300, 1_000),
                (30, 100),
                Some(900.0),
                Some(900.0),
                Some(900),
                Some(900),
            )
            .await;

            let rows = series_online(&pool, &server_id, base, base + 600, 300)
                .await
                .unwrap();
            assert_eq!(rows.len(), 2, "只返回有采样的桶：{rows:?}");
            assert_eq!(rows[0].ts, base);
            assert_eq!(
                rows[0].cpu_percent,
                Some(10.0),
                "离线残值 90% 不能进入 CPU 均值"
            );
            assert_eq!(
                rows[0].load1,
                Some(1.0),
                "离线残值负载 9 不能进入 load1 均值"
            );
            assert_eq!(rows[0].rx_bps, Some(100.0), "离线残值 900 不能进入 rx 均值");
            assert_eq!(
                rows[0].tx_bps, None,
                "在线采样的 tx 为 NULL 时整桶保持 NULL，不能写 0"
            );
            assert_eq!(rows[0].conn_count, Some(2.0));
            assert_eq!(rows[0].process_count, Some(100.0));
            assert_eq!(
                rows[0].mem_used,
                Some(150.0),
                "内存仍按既有 COALESCE 口径平均 100/200"
            );
            assert_eq!(rows[0].disk_used, Some(15.0));

            assert_eq!(rows[1].ts, base + 300);
            for (name, value) in [
                ("cpu_percent", rows[1].cpu_percent),
                ("load1", rows[1].load1),
                ("rx_bps", rows[1].rx_bps),
                ("tx_bps", rows[1].tx_bps),
                ("conn_count", rows[1].conn_count),
                ("process_count", rows[1].process_count),
            ] {
                assert_eq!(
                    value, None,
                    "只有离线采样的桶 {name} 必须是 NULL，不能沿用残值"
                );
            }
            assert_eq!(rows[1].mem_used, Some(300.0));
            assert_eq!(rows[1].disk_used, Some(30.0));
        }

        /// 查询必须走索引：单服务器时间窗命中主键；跨服务器 rollup / 清理
        /// 命中 `(step_secs, ts)` 索引。
        #[tokio::test]
        async fn metric_queries_use_indexes() {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();

            for sql in [
                "EXPLAIN QUERY PLAN
                 SELECT (ts / 3600) * 3600, AVG(cpu_percent), AVG(load1)
                   FROM server_metric_rollups
                  WHERE server_id = 'a' AND step_secs = 300
                    AND ts >= 0 AND ts < 3600
                  GROUP BY (ts / 3600) * 3600",
                "EXPLAIN QUERY PLAN
                 SELECT (ts / 300) * 300, AVG(cpu_percent), AVG(load1)
                   FROM server_samples
                  WHERE server_id = 'a' AND ts >= 0 AND ts < 3600
                  GROUP BY (ts / 300) * 300",
            ] {
                let plan: Vec<(i64, i64, i64, String)> =
                    sqlx::query_as(sql).fetch_all(&db.pool).await.unwrap();
                let detail = plan
                    .iter()
                    .map(|(_, _, _, detail)| detail.as_str())
                    .collect::<Vec<_>>()
                    .join(" | ");
                assert!(
                    detail.contains("sqlite_autoindex_server_metric_rollups_1")
                        || detail.contains("sqlite_autoindex_server_samples_1"),
                    "单服务器查询必须命中主键索引：{detail}"
                );
                assert!(
                    !detail.contains("SCAN server_metric_rollups")
                        && !detail.contains("SCAN server_samples"),
                    "单服务器查询不能全表扫描：{detail}"
                );
            }

            for sql in [
                "EXPLAIN QUERY PLAN
                 SELECT server_id, (ts / 300) * 300, AVG(cpu_percent)
                   FROM server_samples
                  WHERE ts >= 0 AND ts < 3600
                  GROUP BY server_id, (ts / 300) * 300",
                "EXPLAIN QUERY PLAN
                 SELECT server_id, (ts / 3600) * 3600, AVG(cpu_percent)
                   FROM server_metric_rollups
                  WHERE step_secs = 300 AND ts >= 0 AND ts < 3600
                  GROUP BY server_id, (ts / 3600) * 3600",
                "EXPLAIN QUERY PLAN
                 DELETE FROM server_metric_rollups
                  WHERE step_secs = 300 AND ts < 0",
            ] {
                let plan: Vec<(i64, i64, i64, String)> =
                    sqlx::query_as(sql).fetch_all(&db.pool).await.unwrap();
                let detail = plan
                    .iter()
                    .map(|(_, _, _, detail)| detail.as_str())
                    .collect::<Vec<_>>()
                    .join(" | ");
                assert!(
                    detail.contains("idx_server_metric_rollups_step_ts")
                        || detail.contains("idx_server_samples_ts"),
                    "跨服务器 rollup / 清理必须命中时间索引：{detail}"
                );
                assert!(
                    !detail.contains("SCAN server_metric_rollups")
                        || detail.contains("USING INDEX"),
                    "跨服务器 rollup / 清理不能全表扫描：{detail}"
                );
            }
        }

        #[test]
        fn align_and_recompute_window_stay_bounded() {
            // SQL 常量里写死了 300 / 3600；这里锁住 Rust 常量，避免两边漂移。
            assert_eq!(STEP_5M, 300);
            assert_eq!(STEP_60M, 3_600);
            assert_eq!(CHUNK_SECS, 3_600, "回填块 = 1 小时 = 12 个 5m 桶");
            assert_eq!(RETENTION_5M, 30 * 86_400);
            assert_eq!(RETENTION_60M, 90 * 86_400);

            assert_eq!(align_ts(0, 300), 0);
            assert_eq!(align_ts(299, 300), 0);
            assert_eq!(align_ts(300, 300), 300);
            assert_eq!(align_ts(599, 300), 300);

            // UTC+8 边界：本地午夜/6h 边界与 epoch 边界不同。
            let day_start = crate::time::business_day_start(20_000);
            assert_eq!(align_bucket_ts(day_start, 86_400), day_start);
            assert_eq!(align_bucket_ts(day_start - 1, 86_400), day_start - 86_400);
            assert_eq!(align_bucket_ts(day_start + 300, 21_600), day_start);
            assert_eq!(align_bucket_ts(day_start - 1, 21_600), day_start - 21_600);
            // 1h 及更小步长整除 8 小时，与 epoch 对齐等价。
            for step in [60, 300, 3_600] {
                assert_eq!(
                    align_bucket_ts(1_700_000_123, step),
                    align_ts(1_700_000_123, step)
                );
            }

            let now = 1_700_000_123;
            let (since, until) =
                recompute_window(None, now, STEP_5M, server_samples::RETENTION_SECS);
            assert_eq!(since, now - server_samples::RETENTION_SECS);
            assert_eq!(until, align_ts(now, STEP_5M) + STEP_5M);

            let last = align_ts(now, STEP_5M) - 5 * STEP_5M;
            let (since, until) =
                recompute_window(Some(last), now, STEP_5M, server_samples::RETENTION_SECS);
            assert_eq!(since, last - 2 * STEP_5M);
            assert_eq!(until, align_ts(now, STEP_5M) + STEP_5M);

            // 水位在 7 天前：窗口夹到原始表保留期起点，不越过源数据。
            let (since, _) = recompute_window(
                Some(now - server_samples::RETENTION_SECS - 86_400),
                now,
                STEP_5M,
                server_samples::RETENTION_SECS,
            );
            assert_eq!(since, now - server_samples::RETENTION_SECS);
        }

        /// 1 小时块边界：整点内窗口 = 1 块；跨整点窗口 = 2 块；块边界永远对齐
        /// 5m / 60m 桶，不会切桶。
        #[test]
        fn hour_range_splits_windows_on_hour_boundaries() {
            let hour = align_ts(1_700_000_400, STEP_60M);
            assert_eq!(
                hour_range(hour, hour + STEP_5M),
                (hour, hour + STEP_60M),
                "整点内的窗口只占一个块"
            );
            assert_eq!(
                hour_range(hour - STEP_5M, hour + STEP_5M),
                (hour - STEP_60M, hour + STEP_60M),
                "跨整点的窗口占两个块，块边界与整点对齐"
            );
            // 块起点 / 终点都是 60m 桶的整数倍，任何 5m / 60m 桶都不会被切开。
            for (since, until) in [
                (hour - STEP_5M, hour + STEP_5M),
                (hour - 7 * 86_400, hour + STEP_5M),
            ] {
                let (first, end) = hour_range(since, until);
                assert_eq!(first % STEP_60M, 0);
                assert_eq!(end % STEP_60M, 0);
                assert!(first <= since);
                assert!(end >= until);
            }
        }

        /// 5 分钟行必须记录桶内原始 1 分钟采样的总条数与在线条数，离线采样
        /// 计入分母但不计入分子。
        #[tokio::test]
        async fn five_minute_rollup_counts_online_and_total_samples() {
            let (pool, server_id) = setup().await;
            // 2023-11-14T22:13:20Z 向下的 5 分钟桶。
            let base = align_ts(1_700_000_000, STEP_5M);
            for (index, online) in [true, false, true, false, true].into_iter().enumerate() {
                sqlx::query(
                    "INSERT INTO server_samples (server_id, ts, online)
                     VALUES (?, ?, ?)",
                )
                .bind(&server_id)
                .bind(base + index as i64 * 60)
                .bind(i64::from(online))
                .execute(&pool)
                .await
                .unwrap();
            }

            rollup_round(&pool, base + STEP_5M).await.unwrap();
            let counts: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 AND ts = ?",
            )
            .bind(&server_id)
            .bind(base)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(counts, (5, 3), "5 条采样里 3 条在线");
        }

        /// 60 分钟行累加 5 分钟行的 counts（不平均）：7 条采样 / 4 条在线。
        #[tokio::test]
        async fn sixty_minute_rollup_counts_accumulate_five_minute_counts() {
            let (pool, server_id) = setup().await;
            let hour = align_ts(1_700_000_000, STEP_60M);
            for (offset, online) in [
                (0_i64, true),
                (60, true),
                (120, true),
                (180, false),
                (300, true),
                (360, false),
                (420, false),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples (server_id, ts, online)
                     VALUES (?, ?, ?)",
                )
                .bind(&server_id)
                .bind(hour + offset)
                .bind(i64::from(online))
                .execute(&pool)
                .await
                .unwrap();
            }

            rollup_round(&pool, hour + STEP_60M).await.unwrap();
            let five: Vec<(i64, i64, i64)> = sqlx::query_as(
                "SELECT ts, samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 ORDER BY ts",
            )
            .bind(&server_id)
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(five, vec![(hour, 4, 3), (hour + 300, 3, 1)]);

            let sixty: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(sixty, (7, 4), "60m counts 是 5m counts 之和");
        }

        /// 迁移 0082 之前写入的 rollup 行 counts 默认 0；下一轮 rollup 从 7 天
        /// 原始表回填，公开页在这之前回退原始表、之后读 rollup，结果一致。
        #[tokio::test]
        async fn legacy_zero_count_rows_are_backfilled_and_public_reads_recover() {
            let (pool, server_id) = setup().await;
            let now = align_ts(1_700_000_400, STEP_5M);
            let base = now - 3_600;
            let hour = align_ts(base, STEP_60M);
            // 一个 5m 桶：1 在线 + 1 离线。
            for (offset, online) in [(0_i64, true), (60, false)] {
                sqlx::query(
                    "INSERT INTO server_samples (server_id, ts, online)
                     VALUES (?, ?, ?)",
                )
                .bind(&server_id)
                .bind(base + offset)
                .bind(i64::from(online))
                .execute(&pool)
                .await
                .unwrap();
            }
            // 旧 5m / 60m 行：不带 counts 列，默认 0（就是迁移 0082 之后的存量形状）。
            rollup_row(
                &pool,
                &server_id,
                STEP_5M,
                base,
                Some(10.0),
                Some(1.0),
                (Some(100), Some(1_000)),
                (Some(10), Some(100)),
                Some(1_000.0),
                Some(500.0),
                Some(1),
                Some(100),
            )
            .await;
            rollup_row(
                &pool,
                &server_id,
                STEP_60M,
                hour,
                Some(10.0),
                Some(1.0),
                (Some(100), Some(1_000)),
                (Some(10), Some(100)),
                Some(1_000.0),
                Some(500.0),
                Some(1),
                Some(100),
            )
            .await;

            let legacy: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 AND ts = ?",
            )
            .bind(&server_id)
            .bind(base)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(legacy, (0, 0), "旧行 counts 默认 0 = 没有可用率数据");

            // 旧行存在但 counts 全是 0：公开读路径必须回退原始表，而不是返回空。
            let before = server_samples::uptime_all(&pool, now).await.unwrap();
            assert_eq!(before.len(), 1);
            assert_eq!(before[0].uptime_7d, Some(0.5));

            rollup_round(&pool, now).await.unwrap();
            let backfilled: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300 AND ts = ?",
            )
            .bind(&server_id)
            .bind(base)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(backfilled, (2, 1), "从原始表补回 counts");
            let sixty: (i64, i64) = sqlx::query_as(
                "SELECT samples, online_samples FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
            )
            .bind(&server_id)
            .bind(hour)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(sixty, (2, 1), "60m 旧行同样从 5m 补 counts");

            let after = server_samples::uptime_all(&pool, now).await.unwrap();
            assert_eq!(after.len(), 1);
            assert_eq!(after[0].uptime_7d, before[0].uptime_7d);
        }

        /// 一次插入 `minutes` 条 1 分钟采样，`ts` 从 `start` 起每分钟一条。
        ///
        /// 用 digits 交叉连接生成序号（最多 10000 条），避免测试里逐条 INSERT。
        /// 数据刻意让 CPU / 负载 / 在线状态随时间变化，便于比较 AVG 与 counts。
        async fn seed_minutes(pool: &SqlitePool, server_id: &str, start: i64, minutes: i64) {
            assert!(minutes <= 10_000, "测试种子最多 10000 分钟");
            sqlx::query(
                "WITH digits(d) AS (
                     VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)
                 ),
                 nums(n) AS (
                     SELECT d1.d + 10*d2.d + 100*d3.d + 1000*d4.d
                       FROM digits d1, digits d2, digits d3, digits d4
                 )
                 INSERT INTO server_samples
                     (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                      disk_used, disk_total, cpu_percent, conn_count,
                      process_count, rx_bps, tx_bps)
                 SELECT ?, ? + n * 60, 60,
                        CASE WHEN n % 7 = 0 THEN 0 ELSE 1 END,
                        (n % 10) * 0.5,
                        100 + (n % 50),
                        1_000,
                        10 + (n % 20),
                        100,
                        CASE WHEN n % 7 = 0 THEN NULL ELSE (n % 90) END,
                        CASE WHEN n % 7 = 0 THEN NULL ELSE (n % 30) END,
                        CASE WHEN n % 7 = 0 THEN NULL ELSE 100 + (n % 40) END,
                        (n % 11) * 100.0,
                        (n % 13) * 50.0
                   FROM nums
                  WHERE n < ?",
            )
            .bind(server_id)
            .bind(start)
            .bind(minutes)
            .execute(pool)
            .await
            .unwrap();
        }

        /// rollup 表的完整快照（含 counts / 所有值列），按主键排序。
        ///
        /// 分块与单事务、不同重启路径之间都用它逐行对拍。
        #[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
        struct RollupSnapshotRow {
            server_id: String,
            step_secs: i64,
            ts: i64,
            samples: i64,
            online_samples: i64,
            cpu_percent: Option<f64>,
            load1: Option<f64>,
            mem_used: Option<f64>,
            mem_total: Option<f64>,
            disk_used: Option<f64>,
            disk_total: Option<f64>,
            rx_bps: Option<f64>,
            tx_bps: Option<f64>,
            conn_count: Option<f64>,
            process_count: Option<f64>,
            rx_bps_online: Option<f64>,
            tx_bps_online: Option<f64>,
            latency_ms: Option<f64>,
            metrics_version: i64,
        }

        async fn rollup_snapshot(pool: &SqlitePool) -> Vec<RollupSnapshotRow> {
            sqlx::query_as::<_, RollupSnapshotRow>(
                "SELECT server_id, step_secs, ts, samples, online_samples,
                        cpu_percent, load1, mem_used, mem_total, disk_used,
                        disk_total, rx_bps, tx_bps, conn_count, process_count,
                        rx_bps_online, tx_bps_online, latency_ms, metrics_version
                   FROM server_metric_rollups
                  ORDER BY server_id, step_secs, ts",
            )
            .fetch_all(pool)
            .await
            .unwrap()
        }

        /// 旧实现（单事务覆盖整个窗口）的等价逻辑，只用于对拍。
        ///
        /// 分块版本必须与它逐行一致：5m / 60m 的所有 AVG 与 counts 都不能因为
        /// 换了提交边界而改变。
        async fn reference_single_transaction_rollup(pool: &SqlitePool, now: i64) {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            let last_5m: Option<i64> = sqlx::query_scalar(
                "SELECT MAX(ts) FROM server_metric_rollups WHERE step_secs = 300",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let legacy_5m: Option<i64> = sqlx::query_scalar(
                "SELECT MIN(ts) FROM server_metric_rollups
                  WHERE step_secs = 300 AND samples = 0 AND ts >= ?",
            )
            .bind(now - server_samples::RETENTION_SECS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let (mut since_5m, until_5m) =
                recompute_window(last_5m, now, STEP_5M, server_samples::RETENTION_SECS);
            if let Some(ts) = legacy_5m {
                since_5m = since_5m.min(align_ts(ts, STEP_5M));
            }
            let legacy_rates_5m: Option<i64> = sqlx::query_scalar(
                "SELECT MIN(ts) FROM server_metric_rollups
                  WHERE step_secs = 300 AND metrics_version = 2 AND ts >= ?",
            )
            .bind(now - server_samples::RETENTION_SECS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            if let Some(ts) = legacy_rates_5m {
                since_5m = since_5m.min(align_ts(ts, STEP_5M));
            }
            sqlx::query(UPSERT_5M_SQL)
                .bind(since_5m)
                .bind(until_5m)
                .execute(&mut *tx)
                .await
                .unwrap();

            let last_60m: Option<i64> = sqlx::query_scalar(
                "SELECT MAX(ts) FROM server_metric_rollups WHERE step_secs = 3600",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let legacy_60m: Option<i64> = sqlx::query_scalar(
                "SELECT MIN(ts) FROM server_metric_rollups
                  WHERE step_secs = 3600 AND samples = 0 AND ts >= ?",
            )
            .bind(now - server_samples::RETENTION_SECS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            let (mut since_60m, until_60m) =
                recompute_window(last_60m, now, STEP_60M, RETENTION_5M);
            if let Some(ts) = legacy_60m {
                since_60m = since_60m.min(align_ts(ts, STEP_60M));
            }
            let legacy_rates_60m: Option<i64> = sqlx::query_scalar(
                "SELECT MIN(ts) FROM server_metric_rollups
                  WHERE step_secs = 3600 AND metrics_version = 2 AND ts >= ?",
            )
            .bind(now - server_samples::RETENTION_SECS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            if let Some(ts) = legacy_rates_60m {
                since_60m = since_60m.min(align_ts(ts, STEP_60M));
            }
            sqlx::query(UPSERT_60M_SQL)
                .bind(since_60m)
                .bind(until_60m)
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }

        /// 分块回填必须与旧单事务实现逐行一致（5m / 60m 的 AVG 与 counts）。
        ///
        /// 数据跨 UTC+8 本地午夜，覆盖「块边界与小时 / 日边界重合」的情况。
        #[tokio::test]
        async fn chunked_backfill_matches_single_transaction_across_midnight() {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let mut server_ids = Vec::new();
            for index in 0..3 {
                let (server, _) = servers::create(
                    &db.pool,
                    &format!("跨午夜-{index}"),
                    &format!("10.0.0.{}", index + 1),
                    "external",
                )
                .await
                .unwrap();
                server_ids.push(server.id);
            }

            // UTC+8 本地 10:00 往前 25 小时：数据跨一个本地午夜。
            let now = crate::time::business_day_start(20_000) + 10 * 3_600;
            for server_id in &server_ids {
                seed_minutes(&db.pool, server_id, now - 25 * 3_600, 25 * 60).await;
            }

            rollup_round(&db.pool, now).await.unwrap();
            let chunked = rollup_snapshot(&db.pool).await;
            assert!(!chunked.is_empty(), "分块回填必须写入行");

            // 每台服务器：5m 行数 / counts 总和与原始表一致。
            for server_id in &server_ids {
                let raw: (i64, i64) = sqlx::query_as(
                    "SELECT COUNT(*), COALESCE(SUM(online), 0) FROM server_samples
                      WHERE server_id = ?",
                )
                .bind(server_id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
                let five: (i64, i64, i64) = sqlx::query_as(
                    "SELECT COUNT(*), COALESCE(SUM(samples), 0),
                            COALESCE(SUM(online_samples), 0)
                       FROM server_metric_rollups
                      WHERE server_id = ? AND step_secs = 300",
                )
                .bind(server_id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
                assert_eq!(five.0, 25 * 12, "25 小时 × 12 个 5m 桶");
                assert_eq!((five.1, five.2), raw, "5m counts 必须等于原始采样计数");
                let sixty: (i64, i64, i64) = sqlx::query_as(
                    "SELECT COUNT(*), COALESCE(SUM(samples), 0),
                            COALESCE(SUM(online_samples), 0)
                       FROM server_metric_rollups
                      WHERE server_id = ? AND step_secs = 3600",
                )
                .bind(server_id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
                assert_eq!(sixty.0, 25);
                assert_eq!((sixty.1, sixty.2), raw, "60m counts 是 5m counts 之和");
            }

            // 同样的原始数据，删掉 rollup 后用旧单事务实现重算，逐行对拍。
            sqlx::query("DELETE FROM server_metric_rollups")
                .execute(&db.pool)
                .await
                .unwrap();
            reference_single_transaction_rollup(&db.pool, now).await;
            let single = rollup_snapshot(&db.pool).await;
            assert_eq!(chunked, single, "分块结果必须与单事务逐行一致");
        }

        /// 块边界不能切开桶：整点 / UTC+8 午夜两侧的采样必须落在相邻桶里，
        /// 每个桶恰好一行，值各自独立。
        #[tokio::test]
        async fn chunk_boundaries_do_not_split_or_duplicate_buckets() {
            let (pool, server_id) = setup().await;
            let day_start = crate::time::business_day_start(20_000);
            let hour = day_start - 3 * 3_600;
            for (ts, cpu) in [
                (hour - 60, 10.0),
                (hour + 60, 20.0),
                (day_start - 60, 30.0),
                (day_start + 60, 40.0),
            ] {
                raw(
                    &pool,
                    &server_id,
                    ts,
                    Some(cpu),
                    1.0,
                    (100, 1_000),
                    (10, 100),
                    Some(100.0),
                    Some(50.0),
                    Some(1),
                    Some(10),
                )
                .await;
            }

            let report = rollup_round(&pool, day_start + 3_600).await.unwrap();
            assert_eq!(report.chunks, 5, "20:00–00:00 共 5 个小时块");

            let five = rollup_values(&pool, &server_id, STEP_5M).await;
            let five_pairs: Vec<(i64, Option<f64>)> =
                five.iter().map(|row| (row.ts, row.cpu_percent)).collect();
            assert_eq!(
                five_pairs,
                vec![
                    (hour - 300, Some(10.0)),
                    (hour, Some(20.0)),
                    (day_start - 300, Some(30.0)),
                    (day_start, Some(40.0)),
                ],
                "5m 桶不能被块边界切开，也不能合并"
            );

            let sixty = rollup_values(&pool, &server_id, STEP_60M).await;
            let sixty_pairs: Vec<(i64, Option<f64>)> =
                sixty.iter().map(|row| (row.ts, row.cpu_percent)).collect();
            assert_eq!(
                sixty_pairs,
                vec![
                    (hour - 3_600, Some(10.0)),
                    (hour, Some(20.0)),
                    (day_start - 3_600, Some(30.0)),
                    (day_start, Some(40.0)),
                ],
                "60m 桶必须在整点 / 午夜边界分开"
            );

            let counts: (i64, i64) = sqlx::query_as(
                "SELECT COALESCE(SUM(samples), 0), COALESCE(SUM(online_samples), 0)
                   FROM server_metric_rollups
                  WHERE server_id = ? AND step_secs = 300",
            )
            .bind(&server_id)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(counts, (4, 4), "四条采样只能各计一次");
        }

        /// 全量回填每 1 小时提交一个事务；中途停止后重启继续，结果与一次跑完
        /// 完全一致（不重复、不漏桶）。
        #[tokio::test]
        async fn backfill_commits_hour_blocks_and_resumes_after_partial_stop() {
            let (pool, server_id) = setup().await;
            let now = align_ts(1_700_000_400, STEP_60M);
            let start = now - 25 * 3_600;
            seed_minutes(&pool, &server_id, start, 25 * 60).await;

            // 中途停止：只提交前 3 个小时块，不清理。
            let partial = rollup_round_bounded(&pool, now, Some(3)).await.unwrap();
            assert_eq!(partial.chunks, 3, "预算 = 3 个 1 小时块");
            assert_eq!(partial.prune_transactions, 0, "中途停止不能执行清理");
            let max_after: Option<i64> = sqlx::query_scalar(
                "SELECT MAX(ts) FROM server_metric_rollups WHERE step_secs = 300",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(
                max_after.unwrap() < align_ts(now, STEP_5M) - STEP_5M,
                "只完成了最老的几块"
            );
            let (first_ts, first_samples): (i64, i64) = sqlx::query_as(
                "SELECT MIN(ts), COALESCE(SUM(samples), 0)
                   FROM server_metric_rollups WHERE step_secs = 300",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(first_ts, start, "从最老的一小时开始回填");
            assert_eq!(first_samples, 3 * 60, "已提交的块必须是完整小时");
            assert!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM server_metric_rollups WHERE step_secs = 3600",
                )
                .fetch_one(&pool)
                .await
                .unwrap()
                    == 3,
                "60m 行随同 5m 一起提交"
            );

            // 重启继续：一轮正常调用从水位补齐。
            let resumed = rollup_round(&pool, now).await.unwrap();
            assert!(
                resumed.chunks >= 1 && resumed.chunks < 25,
                "续跑只补剩余块：{resumed:?}"
            );
            assert_eq!(resumed.prune_transactions, 1);
            let resumed_snapshot = rollup_snapshot(&pool).await;

            // 清空后从头一次跑完，作为对照。
            sqlx::query("DELETE FROM server_metric_rollups")
                .execute(&pool)
                .await
                .unwrap();
            let full = rollup_round(&pool, now).await.unwrap();
            assert_eq!(full.chunks, 25, "25 小时原始数据 = 25 个 1 小时事务");
            assert_eq!(full.prune_transactions, 1);
            assert_eq!(full.upserted_5m, 25 * 12, "每小时 12 个 5m 桶");
            assert_eq!(full.upserted_60m, 25, "每小时 1 个 60m 桶");
            let full_snapshot = rollup_snapshot(&pool).await;
            assert_eq!(
                resumed_snapshot, full_snapshot,
                "中途停止再重启必须与一次跑完逐行一致"
            );
        }

        /// 迁移 0082 的 7 天 counts 回填同样按小时块提交：中途停止后重启，
        /// 已回填的旧行不重做，剩余 `samples = 0` 行从最早的旧行继续补齐。
        #[tokio::test]
        async fn legacy_counts_backfill_is_chunked_and_resumes_after_partial_stop() {
            let (pool, server_id) = setup().await;
            let now = align_ts(1_700_000_400, STEP_60M);
            let start = now - 7 * 3_600;
            seed_minutes(&pool, &server_id, start, 7 * 60).await;
            // 迁移 0082 之前的存量形状：每小时一条 5m / 60m 行，counts 默认 0。
            for index in 0..7 {
                let ts = start + index * STEP_60M;
                rollup_row(
                    &pool,
                    &server_id,
                    STEP_5M,
                    ts,
                    Some(1.0),
                    Some(1.0),
                    (Some(1), Some(1)),
                    (Some(1), Some(1)),
                    Some(1.0),
                    Some(1.0),
                    Some(1),
                    Some(1),
                )
                .await;
                rollup_row(
                    &pool,
                    &server_id,
                    STEP_60M,
                    ts,
                    Some(1.0),
                    Some(1.0),
                    (Some(1), Some(1)),
                    (Some(1), Some(1)),
                    Some(1.0),
                    Some(1.0),
                    Some(1),
                    Some(1),
                )
                .await;
            }

            // 只回填最老的前 2 个小时块。
            let partial = rollup_round_bounded(&pool, now, Some(2)).await.unwrap();
            assert_eq!(partial.chunks, 2);
            let legacy_left: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM server_metric_rollups WHERE samples = 0")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(
                legacy_left, 10,
                "7 个小时各 1 条 5m + 1 条 60m，回填 2 组后剩 10"
            );

            // 重启继续：从最早的剩余旧行（第 3 小时）补到最新。
            let resumed = rollup_round(&pool, now).await.unwrap();
            assert!(resumed.chunks >= 5, "剩余 5 个小时块：{resumed:?}");
            let legacy_left: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM server_metric_rollups WHERE samples = 0")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(legacy_left, 0, "7 天窗口内不能再有 samples = 0 的行");

            let raw: (i64, i64) = sqlx::query_as(
                "SELECT COUNT(*), COALESCE(SUM(online), 0) FROM server_samples
                  WHERE server_id = ?",
            )
            .bind(&server_id)
            .fetch_one(&pool)
            .await
            .unwrap();
            for step in [STEP_5M, STEP_60M] {
                let counts: (i64, i64) = sqlx::query_as(
                    "SELECT COALESCE(SUM(samples), 0), COALESCE(SUM(online_samples), 0)
                       FROM server_metric_rollups WHERE server_id = ? AND step_secs = ?",
                )
                .bind(&server_id)
                .bind(step)
                .fetch_one(&pool)
                .await
                .unwrap();
                assert_eq!(counts, raw, "step={step} 的 counts 必须与原始表一致");
            }
        }

        /// 稳态一轮只覆盖最近几个 5m 桶：最多 2 个小时块 + 1 个清理事务，
        /// 不能退化成 168 次小事务。迟到采样仍在 2 个桶的重算窗口内被吸收。
        #[tokio::test]
        async fn steady_state_round_uses_at_most_two_hour_blocks_and_one_prune() {
            let (pool, server_id) = setup().await;
            let hour = align_ts(1_700_000_400, STEP_60M);
            // 首轮：整点前 5 分钟、整点后 5 分钟各一条 → 跨 2 个小时块。
            for (ts, cpu) in [(hour - 300, 10.0), (hour + 300, 20.0)] {
                raw(
                    &pool,
                    &server_id,
                    ts,
                    Some(cpu),
                    1.0,
                    (100, 1_000),
                    (10, 100),
                    Some(1_000.0),
                    Some(500.0),
                    Some(1),
                    Some(10),
                )
                .await;
            }
            let first = rollup_round(&pool, hour + 900).await.unwrap();
            assert_eq!(first.chunks, 2, "跨整点的首轮 = 2 个小时块");
            assert_eq!(first.prune_transactions, 1);

            // 稳态：给整点后的 5m 桶补一条迟到采样，再跑一轮。
            raw(
                &pool,
                &server_id,
                hour + 360,
                Some(40.0),
                3.0,
                (300, 1_000),
                (30, 100),
                Some(3_000.0),
                None,
                Some(3),
                Some(30),
            )
            .await;
            let steady = rollup_round(&pool, hour + 900).await.unwrap();
            assert!(
                steady.chunks <= 2,
                "稳态最多 2 个小时块，不能退化成 168 次：{steady:?}"
            );
            assert_eq!(steady.prune_transactions, 1);

            let five = rollup_values(&pool, &server_id, STEP_5M).await;
            let bucket = five
                .iter()
                .find(|row| row.ts == hour + 300)
                .expect("整点后的 5m 桶");
            assert_eq!(
                bucket.cpu_percent,
                Some(30.0),
                "迟到采样必须在 2 个桶的重算窗口内被吸收"
            );
        }

        /// 回填块进行时，心跳 / 流量 delta / 1 分钟采样仍能写入：
        /// 每块一个短事务，不会像 7 天单事务那样把写锁占满 5s 以上。
        ///
        /// 任何一次 `SQLITE_BUSY` 都会让对应的 `unwrap()` 立即失败；流量是
        /// 累加型 upsert，丢一次 delta 最终总额就会少一截。
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn backfill_chunks_keep_heartbeat_traffic_and_record_writes_alive() {
            use std::sync::Arc;
            use std::time::{Duration, Instant};
            use tokio::sync::Barrier;

            let (pool, server_id) = setup().await;
            let now = align_ts(1_700_000_400, STEP_60M) + 12 * 3_600;
            let start = now - 6 * 86_400;
            // 6 天 = 144 个 1 小时块，给并发写留出足够的回填窗口。
            seed_minutes(&pool, &server_id, start, 6 * 24 * 60).await;

            let day = "2026-12-10";
            let subject = "concurrent-traffic";
            let write_delta = 250_i64;
            let writes = 40_usize;

            let barrier = Arc::new(Barrier::new(2));
            let rollup = tokio::spawn({
                let pool = pool.clone();
                let barrier = Arc::clone(&barrier);
                async move {
                    barrier.wait().await;
                    rollup_round(&pool, now).await
                }
            });
            let writer = tokio::spawn({
                let pool = pool.clone();
                let barrier = Arc::clone(&barrier);
                let server_id = server_id.clone();
                async move {
                    barrier.wait().await;
                    let mut max_wait = Duration::ZERO;
                    for index in 0..writes {
                        let started = Instant::now();
                        let at = start + index as i64 * 60;
                        // 心跳：健康字段 + 网卡计数（at 递增才会算出速率）。
                        servers::update_health(
                            &pool,
                            &server_id,
                            "1.0.0",
                            &servers::HealthSnapshot {
                                load1: 1.0,
                                cpu_percent: Some(10.0),
                                conn_count: Some(3),
                                process_count: Some(30),
                                mem_used: 100,
                                mem_total: 200,
                                disk_used: 10,
                                disk_total: 100,
                                ..Default::default()
                            },
                        )
                        .await
                        .unwrap();
                        servers::update_net_counters(
                            &pool,
                            &server_id,
                            1_000_000 + index as u64 * 1_000,
                            500_000 + index as u64 * 500,
                            at,
                        )
                        .await
                        .unwrap();
                        // 流量 delta：累加型 upsert，丢一次最终总额就会少一截。
                        crate::repo::traffic::accumulate_daily(
                            &pool,
                            day,
                            &server_id,
                            subject,
                            100,
                            150,
                            write_delta as u64,
                        )
                        .await
                        .unwrap();
                        // 1 分钟采样写入（与 rollup 读同一张源表）。
                        server_samples::record_round(&pool, at).await.unwrap();
                        max_wait = max_wait.max(started.elapsed());
                    }
                    max_wait
                }
            });

            let report = rollup.await.unwrap().unwrap();
            let max_wait = writer.await.unwrap();
            assert_eq!(report.chunks, 144, "6 天 = 144 个 1 小时块：{report:?}");
            assert_eq!(report.upserted_5m, 144 * 12, "每小时 12 个 5m 桶");
            assert_eq!(report.upserted_60m, 144, "每小时 1 个 60m 桶");
            assert!(
                max_wait < Duration::from_secs(10),
                "单次写入最多等 busy_timeout（10s），实测 {max_wait:?}"
            );
            let stored: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily
                  WHERE day = ? AND server_id = ? AND subject = ?",
            )
            .bind(day)
            .bind(&server_id)
            .bind(subject)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(
                stored,
                write_delta * writes as i64,
                "回填期间流量 delta 不能丢"
            );
        }

        /// 真实 1 分钟密度的查询基准：200 / 1000 台服务器 × 7 天 = 每台 10080
        /// 条原始采样。默认 `#[ignore]`，需要手动跑：
        ///
        /// ```text
        /// PIERWAVE_BENCH_SERVERS=200  cargo test -p pierwave-domain \
        ///   public_status_rollup_benchmark_is_faster_than_raw -- --ignored --nocapture
        /// PIERWAVE_BENCH_SERVERS=1000 cargo test -p pierwave-domain \
        ///   public_status_rollup_benchmark_is_faster_than_raw -- --ignored --nocapture
        /// ```
        ///
        /// 断言 5m rollup 的 7d 可用率查询至少比原始 1 分钟扫描快 2 倍，并打印
        /// 四类 7d/24h 聚合与 24h 趋势的读数。24h 趋势也读 60m rollup，所以
        /// 「7d 快路径 + 24h 趋势」总耗时必须 < 5 秒（release 基准的验收条件；
        /// debug 构建绝对耗时偏高，只看相对关系）。
        #[ignore = "manual benchmark; run with --ignored --nocapture"]
        #[tokio::test]
        async fn public_status_rollup_benchmark_is_faster_than_raw() {
            use std::time::{Duration, Instant};

            let servers_count: i64 = std::env::var("PIERWAVE_BENCH_SERVERS")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(200);
            let path = std::env::temp_dir().join(format!(
                "pierwave-rollup-bench-{}-{servers_count}.db",
                std::process::id()
            ));
            let url = format!("sqlite://{}?mode=rwc", path.display());
            let db = Db::connect(&url).await.unwrap();
            db.migrate().await.unwrap();

            for index in 0..servers_count {
                servers::create(
                    &db.pool,
                    &format!("bench-{index:04}"),
                    &format!(
                        "10.{}.{}.{}",
                        index / 65_536,
                        (index / 256) % 256,
                        index % 256
                    ),
                    "external",
                )
                .await
                .unwrap();
            }

            // 7 天 × 1440 = 10080 条 / 台，1 分钟一条；每 13 条里 1 条离线，
            // 让可用率既不是 1.0 也不是 0.0。
            let now = 1_700_000_400;
            assert_eq!(now % 300, 0);
            let since = now - 7 * 86_400;
            let seed = Instant::now();
            sqlx::query(
                "WITH digits(d) AS (
                     VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)
                 ),
                 nums(n) AS (
                     SELECT d1.d + 10*d2.d + 100*d3.d + 1000*d4.d
                       FROM digits d1, digits d2, digits d3, digits d4
                     UNION ALL
                     SELECT 10000 + d1.d + 10*d2.d + 100*d3.d
                       FROM digits d1, digits d2, digits d3
                      WHERE d1.d + 10*d2.d + 100*d3.d < 80
                 )
                 INSERT INTO server_samples
                     (server_id, ts, online, load1, mem_used, mem_total,
                      disk_used, disk_total, rx_bps, tx_bps, latency_ms)
                 SELECT s.id, ? + n * 60,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN 0 ELSE 1 END,
                        1.0, 100, 200, 10, 100, 1000.0, 500.0,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN NULL
                             ELSE (n + s.rowid) % 100 END
                   FROM servers s CROSS JOIN nums
                  WHERE n < 10080",
            )
            .bind(since)
            .execute(&db.pool)
            .await
            .unwrap();
            let seed_secs = seed.elapsed();
            let samples: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM server_samples")
                .fetch_one(&db.pool)
                .await
                .unwrap();
            assert_eq!(samples, servers_count * 10_080);

            async fn timed<F, T>(future: F) -> (T, Duration)
            where
                F: std::future::Future<Output = T>,
            {
                let start = Instant::now();
                let value = future.await;
                (value, start.elapsed())
            }

            // rollup 为空：四条公开聚合都走原始 1 分钟表。
            let (raw_uptime, raw_uptime_dur) =
                timed(async { server_samples::uptime_all(&db.pool, now).await.unwrap() }).await;
            let (raw_daily, raw_daily_dur) = timed(async {
                server_samples::daily_buckets_all(&db.pool, since, now)
                    .await
                    .unwrap()
            })
            .await;
            let (raw_six, raw_six_dur) = timed(async {
                server_samples::six_hour_buckets_all(&db.pool, since, now)
                    .await
                    .unwrap()
            })
            .await;
            let (raw_hourly, raw_hourly_dur) = timed(async {
                server_samples::hourly_buckets(&db.pool, now - 86_400, now)
                    .await
                    .unwrap()
            })
            .await;
            let (raw_series, raw_series_dur) = timed(async {
                server_samples::hourly_series_all(&db.pool, now - 86_400, now)
                    .await
                    .unwrap()
            })
            .await;

            let rollup_start = Instant::now();
            let rollup_report = rollup_round(&db.pool, now).await.unwrap();
            let rollup_dur = rollup_start.elapsed();

            // 稳态一轮：没有新的 7 天回填，只重算尾部 2 个桶 + 对应 60m。
            let steady_start = Instant::now();
            let steady_report = rollup_round(&db.pool, now + STEP_5M).await.unwrap();
            let steady_dur = steady_start.elapsed();

            let (rolled_uptime, rolled_uptime_dur) =
                timed(async { server_samples::uptime_all(&db.pool, now).await.unwrap() }).await;
            let (rolled_daily, rolled_daily_dur) = timed(async {
                server_samples::daily_buckets_all(&db.pool, since, now)
                    .await
                    .unwrap()
            })
            .await;
            let (rolled_six, rolled_six_dur) = timed(async {
                server_samples::six_hour_buckets_all(&db.pool, since, now)
                    .await
                    .unwrap()
            })
            .await;
            let (rolled_hourly, rolled_hourly_dur) = timed(async {
                server_samples::hourly_buckets(&db.pool, now - 86_400, now)
                    .await
                    .unwrap()
            })
            .await;
            let (rolled_series, rolled_series_dur) = timed(async {
                server_samples::hourly_series_all(&db.pool, now - 86_400, now)
                    .await
                    .unwrap()
            })
            .await;

            assert_eq!(rolled_uptime.len(), raw_uptime.len());
            assert_eq!(rolled_daily, raw_daily);
            let mut rolled_six = rolled_six;
            let mut raw_six = raw_six;
            rolled_six.sort_by_key(|row| (row.server_id.clone(), row.start_ts));
            raw_six.sort_by_key(|row| (row.server_id.clone(), row.start_ts));
            assert_eq!(rolled_six, raw_six);
            let mut rolled_hourly = rolled_hourly;
            let mut raw_hourly = raw_hourly;
            rolled_hourly.sort_by_key(|row| (row.server_id.clone(), row.ts));
            raw_hourly.sort_by_key(|row| (row.server_id.clone(), row.ts));
            assert_eq!(rolled_hourly, raw_hourly);
            let outage = |rows: &[crate::models::ServerHourlySeriesBucket]| {
                rows.iter().map(|row| row.outage_secs).sum::<i64>()
            };
            assert_eq!(outage(&rolled_series), outage(&raw_series));
            assert_eq!(
                rolled_series, raw_series,
                "24h 趋势读 60m rollup 后必须与原始表逐小时一致"
            );

            // 公开页一次快照要重建的 7d/24h 聚合：4 条可用率 + 24h 趋势。
            let raw_total =
                raw_uptime_dur + raw_daily_dur + raw_six_dur + raw_hourly_dur + raw_series_dur;
            let rolled_total = rolled_uptime_dur
                + rolled_daily_dur
                + rolled_six_dur
                + rolled_hourly_dur
                + rolled_series_dur;

            let speedup = raw_uptime_dur.as_secs_f64() / rolled_uptime_dur.as_secs_f64();
            let chunk_secs = if rollup_report.chunks > 0 {
                rollup_dur.as_secs_f64() / rollup_report.chunks as f64
            } else {
                0.0
            };
            println!(
                "[rollup-bench] servers={servers_count} samples={samples} seed={seed_secs:?} \
                 rollup_round={rollup_dur:?} chunks={} chunk={chunk_secs:.3}s \
                 prune_transactions={}",
                rollup_report.chunks, rollup_report.prune_transactions
            );
            println!(
                "[rollup-bench] steady_round={steady_dur:?} chunks={} \
                 prune_transactions={}",
                steady_report.chunks, steady_report.prune_transactions
            );
            println!(
                "[rollup-bench] uptime_all: raw={raw_uptime_dur:?} rollup={rolled_uptime_dur:?} \
                 speedup={speedup:.1}x"
            );
            println!(
                "[rollup-bench] daily_buckets_all: raw={raw_daily_dur:?} \
                 rollup={rolled_daily_dur:?}"
            );
            println!(
                "[rollup-bench] six_hour_buckets_all: raw={raw_six_dur:?} \
                 rollup={rolled_six_dur:?}"
            );
            println!(
                "[rollup-bench] hourly_buckets: raw={raw_hourly_dur:?} \
                 rollup={rolled_hourly_dur:?}"
            );
            println!(
                "[rollup-bench] hourly_series_all: raw={raw_series_dur:?} \
                 rollup={rolled_series_dur:?} (trend 读 60m rollup)"
            );
            println!(
                "[rollup-bench] public_snapshot_total (7d + 24h trend): \
                 raw={raw_total:?} rollup={rolled_total:?}"
            );
            assert!(
                rolled_uptime_dur * 2 < raw_uptime_dur,
                "5m rollup 必须显著快于原始表：raw={raw_uptime_dur:?} \
                 rollup={rolled_uptime_dur:?}"
            );
            assert!(
                rolled_total < Duration::from_secs(5),
                "7d 快路径 + 24h 趋势总重建必须 < 5s（release 基准）：{rolled_total:?}"
            );

            drop(db);
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
            }
        }

        /// 200 台 × 24h 的概览服务器态势基准：对比原始 1 分钟表与 5 分钟
        /// rollup 的汇总 / 窗口桶。默认 `#[ignore]`，手动运行：
        ///
        /// ```text
        /// PIERWAVE_BENCH_SERVERS=200 cargo test -p pierwave-domain         ///   server_health_rollup_benchmark_200_servers -- --ignored --nocapture
        /// ```
        #[ignore = "manual benchmark; run with --ignored --nocapture"]
        #[tokio::test]
        async fn server_health_rollup_benchmark_200_servers() {
            use std::time::{Duration, Instant};

            let servers_count: i64 = std::env::var("PIERWAVE_BENCH_SERVERS")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(200);
            let path = std::env::temp_dir().join(format!(
                "pierwave-health-bench-{}-{servers_count}.db",
                std::process::id()
            ));
            let url = format!("sqlite://{}?mode=rwc", path.display());
            let db = Db::connect(&url).await.unwrap();
            db.migrate().await.unwrap();
            for index in 0..servers_count {
                servers::create(
                    &db.pool,
                    &format!("health-bench-{index:04}"),
                    &format!(
                        "10.{}.{}.{}",
                        index / 65_536,
                        (index / 256) % 256,
                        index % 256
                    ),
                    "external",
                )
                .await
                .unwrap();
            }

            // now 对齐到 5 分钟；24h = 1440 条 / 台，每 13 条 1 条离线。
            let now = 1_800_000_000_i64;
            assert_eq!(now % 300, 0);
            let since = now - 86_400;
            sqlx::query(
                "WITH digits(d) AS (
                     VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)
                 ),
                 nums(n) AS (
                     SELECT d1.d + 10*d2.d + 100*d3.d + 1000*d4.d
                       FROM digits d1, digits d2, digits d3, digits d4
                     UNION ALL
                     SELECT 10000 + d1.d + 10*d2.d + 100*d3.d
                       FROM digits d1, digits d2, digits d3
                      WHERE d1.d + 10*d2.d + 100*d3.d < 440
                 )
                 INSERT INTO server_samples
                     (server_id, ts, sample_secs, online, load1, mem_used, mem_total,
                      disk_used, disk_total, rx_bps, tx_bps)
                 SELECT s.id, ? + n * 60, 60,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN 0 ELSE 1 END,
                        1.0, 100, 200, 10, 100, 1000.0, 500.0
                   FROM servers s CROSS JOIN nums
                  WHERE n < 1440",
            )
            .bind(since)
            .execute(&db.pool)
            .await
            .unwrap();

            async fn timed<F, T>(future: F) -> (T, Duration)
            where
                F: std::future::Future<Output = T>,
            {
                let start = Instant::now();
                let value = future.await;
                (value, start.elapsed())
            }

            let (raw_summary, raw_summary_dur) = timed(async {
                server_samples::health_summary_filtered(&db.pool, since, now, None)
                    .await
                    .unwrap()
            })
            .await;
            let (raw_buckets, raw_buckets_dur) = timed(async {
                server_samples::health_buckets_filtered(&db.pool, since, now, 3_600, None)
                    .await
                    .unwrap()
            })
            .await;

            let rollup_start = Instant::now();
            server_metrics::rollup_round(&db.pool, now).await.unwrap();
            let rollup_dur = rollup_start.elapsed();

            let (rolled_summary, rolled_summary_dur) = timed(async {
                server_samples::health_summary_filtered(&db.pool, since, now, None)
                    .await
                    .unwrap()
            })
            .await;
            let (rolled_buckets, rolled_buckets_dur) = timed(async {
                server_samples::health_buckets_filtered(&db.pool, since, now, 3_600, None)
                    .await
                    .unwrap()
            })
            .await;

            assert_eq!(rolled_summary, raw_summary, "24h 汇总必须与原始表一致");
            assert_eq!(rolled_buckets, raw_buckets, "窗口桶必须与原始表一致");
            let bucket_speedup = raw_buckets_dur.as_secs_f64() / rolled_buckets_dur.as_secs_f64();
            println!(
                "[health-bench] servers={servers_count} samples={} rollup_round={rollup_dur:?}",
                servers_count * 1440
            );
            println!(
                "[health-bench] summary: raw={raw_summary_dur:?} rollup_counts={rolled_summary_dur:?}"
            );
            println!(
                "[health-bench] buckets: raw={raw_buckets_dur:?} rollup={rolled_buckets_dur:?}                  speedup={bucket_speedup:.1}x"
            );
            assert!(
                rolled_buckets_dur < raw_buckets_dur,
                "rollup 窗口桶必须快于原始表：raw={raw_buckets_dur:?} rollup={rolled_buckets_dur:?}"
            );

            drop(db);
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
            }
        }
    }
}

pub mod stats {
    use std::collections::HashMap;

    use super::*;

    /// 公开状态页的汇总：只查可公开的数字，不触碰用户/套餐/证书表。
    ///
    /// 服务器数、在线数与节点数只统计 `servers.public_visible = 1` 的服务器，
    /// 与公开页的 `servers` / `groups` 是同一个集合——否则会出现「汇总 5 台、
    /// 列表只有 3 台」的错位。流量是账号维度的全局数字（`traffic_daily` 没有
    /// 服务器列），无法按服务器拆分，因此保持全站口径，不受白名单影响。
    pub async fn public_summary(pool: &SqlitePool, now: i64) -> anyhow::Result<PublicSummary> {
        let (servers_total, servers_online): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END), 0)
             FROM servers
             WHERE public_visible = 1",
        )
        .fetch_one(pool)
        .await?;

        let nodes_total: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)
             FROM nodes n
             JOIN servers s ON s.id = n.server_id
             WHERE s.public_visible = 1",
        )
        .fetch_one(pool)
        .await?;

        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let today_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily WHERE day = ?",
        )
        .bind(&today)
        .fetch_one(pool)
        .await?;
        let month_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily
             WHERE day >= ? AND day <= ?",
        )
        .bind(&month_start)
        .bind(&month_end)
        .fetch_one(pool)
        .await?;

        Ok(PublicSummary {
            servers_total,
            servers_online,
            nodes_total,
            traffic_today: today_bytes,
            traffic_month: month_bytes,
            // 主控位置来自 `settings`，仓储层不读设置；由调用方（公开状态页）
            // 按 `public_master_location` 决定是否填充。
            master_country_code: None,
        })
    }

    /// 概览一次查齐所有卡片数字。`now` 由调用方传入，测试可以固定时间。
    pub async fn overview(pool: &SqlitePool, now: i64) -> anyhow::Result<Overview> {
        let (servers_total, servers_online): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END), 0)
             FROM servers",
        )
        .fetch_one(pool)
        .await?;

        let (users_total, users_active): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0)
             FROM users",
        )
        .fetch_one(pool)
        .await?;

        let packages_total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM packages")
            .fetch_one(pool)
            .await?;
        let package_instances: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM user_packages")
            .fetch_one(pool)
            .await?;

        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        // 与 `/api/v1/overview` 同一份读模型：`server` scope 的总和恒等于
        // `traffic_daily` 全表同日总和，但只扫「服务器数 × 天数」行。
        let today_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
             WHERE scope = 'server' AND day = ?",
        )
        .bind(&today)
        .fetch_one(pool)
        .await?;
        let month_bytes: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
             WHERE scope = 'server' AND day >= ? AND day <= ?",
        )
        .bind(&month_start)
        .bind(&month_end)
        .fetch_one(pool)
        .await?;

        // 告警口径与 UserPackageView.status 一致：disabled 不算过期/用尽；
        // 已过期的实例只计入 expired，不重复计入 exhausted。
        let expired_instances: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.status = 'active'
               AND up.expires_at IS NOT NULL AND up.expires_at <= ?",
        )
        .bind(now)
        .fetch_one(pool)
        .await?;
        let exhausted_instances: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)
             FROM user_packages up
             JOIN packages p ON p.id = up.package_id
             WHERE up.status = 'active'
               AND (up.expires_at IS NULL OR up.expires_at > ?)
               AND COALESCE(up.quota_override, p.quota_bytes) > 0
               AND up.used_bytes >= COALESCE(up.quota_override, p.quota_bytes)",
        )
        .bind(now)
        .fetch_one(pool)
        .await?;
        let offline_servers: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM servers WHERE status <> 'online'")
                .fetch_one(pool)
                .await?;
        let expiring_certs = super::certificates::count_expiring(pool, now).await?;

        Ok(Overview {
            servers: ServerStats {
                total: servers_total,
                online: servers_online,
            },
            users: UserStats {
                total: users_total,
                active: users_active,
            },
            packages: PackageStats {
                total: packages_total,
                instances: package_instances,
            },
            traffic: TrafficStats {
                today_bytes,
                month_bytes,
            },
            alerts: AlertStats {
                expired_instances,
                exhausted_instances,
                offline_servers,
                expiring_certs,
            },
        })
    }

    /// 最近 `days` 天（含今天）的日趋势，升序返回。
    ///
    /// SQL 只做 `GROUP BY day`；缺失日期在内存里补 0，保证前端拿到连续的
    /// `days` 个点。`days` 在这里再夹一次，防止调用方绕过校验。
    pub async fn traffic_trend(
        pool: &SqlitePool,
        now: i64,
        days: i64,
    ) -> anyhow::Result<Vec<TrafficDay>> {
        traffic_trend_scoped(pool, now, days, None).await
    }

    /// 单个用户（`traffic_daily.subject == user_id`）的日趋势，形状与全局一致。
    pub async fn traffic_trend_for_subject(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        subject: &str,
    ) -> anyhow::Result<Vec<TrafficDay>> {
        traffic_trend_scoped(pool, now, days, Some(subject)).await
    }

    /// 单用户今日/本月计费流量（`weighted` 之和）。
    pub async fn subject_totals(
        pool: &SqlitePool,
        subject: &str,
        now: i64,
    ) -> anyhow::Result<(i64, i64)> {
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let row: (i64, i64) = sqlx::query_as(
            "SELECT COALESCE(SUM(CASE WHEN day = ? THEN weighted ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN weighted ELSE 0 END), 0)
             FROM traffic_daily WHERE subject = ?",
        )
        .bind(&today)
        .bind(&month_start)
        .bind(&month_end)
        .bind(subject)
        .fetch_one(pool)
        .await?;
        Ok(row)
    }

    /// 节点维度流量：`days` 窗口内按节点汇总，按 `weighted` 降序。
    ///
    /// 节点由 `(server_id, node_tag)` 定位——tag 只在单个服务器内唯一，必须 JOIN
    /// `nodes` 的复合唯一键。节点删除后 `traffic_node_daily` 里的历史行仍在，
    /// 但 JOIN 不到就不再出现在这里（总量仍由 `traffic_daily` 兜底）。
    pub async fn node_traffic(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        server_id: Option<&str>,
    ) -> anyhow::Result<Vec<NodeTrafficRow>> {
        let days = days.clamp(1, 90);
        let (start_date, end_date) = day_window(now, days);
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        // 今日/本月要覆盖窗口以外的本月数据，所以扫描下界取两者更早的那个。
        let scan_from = start_date.as_str().min(month_start.as_str());
        let rows = sqlx::query_as::<_, NodeTrafficRow>(
            "SELECT n.id AS node_id, n.tag AS node_tag, n.name AS name,
                    n.server_id AS server_id, s.name AS server_name,
                    n.protocol AS protocol, n.transport AS transport, n.security AS security,
                    COALESCE(SUM(CASE WHEN t.day >= ? AND t.day <= ? THEN t.uplink ELSE 0 END), 0)
                        AS uplink,
                    COALESCE(SUM(CASE WHEN t.day >= ? AND t.day <= ? THEN t.downlink ELSE 0 END), 0)
                        AS downlink,
                    COALESCE(SUM(CASE WHEN t.day >= ? AND t.day <= ? THEN t.weighted ELSE 0 END), 0)
                        AS weighted,
                    COALESCE(SUM(CASE WHEN t.day = ? THEN t.weighted ELSE 0 END), 0)
                        AS today_bytes,
                    COALESCE(SUM(CASE WHEN t.day >= ? AND t.day <= ? THEN t.weighted ELSE 0 END), 0)
                        AS month_bytes
             FROM traffic_node_daily t
             JOIN nodes n ON n.server_id = t.server_id AND n.tag = t.node_tag
             JOIN servers s ON s.id = n.server_id
             WHERE t.day >= ? AND t.day <= ? AND (? IS NULL OR t.server_id = ?)
             GROUP BY n.id, n.tag, n.name, n.server_id, s.name,
                      n.protocol, n.transport, n.security
             ORDER BY SUM(CASE WHEN t.day >= ? AND t.day <= ? THEN t.weighted ELSE 0 END) DESC,
                      n.id ASC",
        )
        .bind(&start_date)
        .bind(&end_date)
        .bind(&start_date)
        .bind(&end_date)
        .bind(&start_date)
        .bind(&end_date)
        .bind(&today)
        .bind(&month_start)
        .bind(&month_end)
        .bind(scan_from)
        .bind(&end_date)
        .bind(server_id)
        .bind(server_id)
        .bind(&start_date)
        .bind(&end_date)
        .fetch_all(pool)
        .await?;
        Ok(rows)
    }

    /// 单个节点的流量详情：节点汇总 + 日趋势 + Top N 用户。
    pub type NodeTrafficDetail = (NodeTrafficRow, Vec<TrafficDay>, Vec<NodeUserRow>);

    /// 节点不存在返回 `None`（接口层转 404）；节点存在但窗口内没有流量时，
    /// 汇总为零、趋势全是 0（缺失日补 0），`users` 为空。
    pub async fn node_traffic_detail(
        pool: &SqlitePool,
        node_id: &str,
        now: i64,
        days: i64,
        top: i64,
    ) -> anyhow::Result<Option<NodeTrafficDetail>> {
        let days = days.clamp(1, 90);
        let top = top.clamp(1, 50);
        let Some(node) = super::nodes::find_by_id(pool, node_id).await? else {
            return Ok(None);
        };
        let server_name: String = sqlx::query_scalar("SELECT name FROM servers WHERE id = ?")
            .bind(&node.server_id)
            .fetch_one(pool)
            .await?;

        let (start_date, end_date) = day_window(now, days);
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let scan_from = start_date.as_str().min(month_start.as_str());

        #[derive(sqlx::FromRow)]
        struct Totals {
            uplink: i64,
            downlink: i64,
            weighted: i64,
            today_bytes: i64,
            month_bytes: i64,
        }
        let totals = sqlx::query_as::<_, Totals>(
            "SELECT
                COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN uplink ELSE 0 END), 0)
                    AS uplink,
                COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN downlink ELSE 0 END), 0)
                    AS downlink,
                COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN weighted ELSE 0 END), 0)
                    AS weighted,
                COALESCE(SUM(CASE WHEN day = ? THEN weighted ELSE 0 END), 0) AS today_bytes,
                COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN weighted ELSE 0 END), 0)
                    AS month_bytes
             FROM traffic_node_daily
             WHERE server_id = ? AND node_tag = ? AND day >= ? AND day <= ?",
        )
        .bind(&start_date)
        .bind(&end_date)
        .bind(&start_date)
        .bind(&end_date)
        .bind(&start_date)
        .bind(&end_date)
        .bind(&today)
        .bind(&month_start)
        .bind(&month_end)
        .bind(&node.server_id)
        .bind(&node.tag)
        .bind(scan_from)
        .bind(&end_date)
        .fetch_one(pool)
        .await?;

        let row = NodeTrafficRow {
            node_id: node.id.clone(),
            node_tag: node.tag.clone(),
            name: node.name.clone(),
            server_id: node.server_id.clone(),
            server_name,
            protocol: node.protocol.clone(),
            transport: node.transport.clone(),
            security: node.security.clone(),
            uplink: totals.uplink,
            downlink: totals.downlink,
            weighted: totals.weighted,
            today_bytes: totals.today_bytes,
            month_bytes: totals.month_bytes,
        };

        let trend = node_trend(pool, &node.server_id, &node.tag, now, days).await?;

        // `user_id = ''` 是无法归因的流量：计入上面的节点总量，但不进用户明细。
        // 用户后来被删时用 user_id 兜底展示，避免整行消失。
        let users = sqlx::query_as::<_, NodeUserRow>(
            "SELECT t.user_id AS user_id,
                    COALESCE(u.username, t.user_id) AS username,
                    COALESCE(SUM(t.uplink), 0) AS uplink,
                    COALESCE(SUM(t.downlink), 0) AS downlink,
                    COALESCE(SUM(t.weighted), 0) AS weighted
             FROM traffic_node_daily t
             LEFT JOIN users u ON u.id = t.user_id
             WHERE t.server_id = ? AND t.node_tag = ?
               AND t.day >= ? AND t.day <= ? AND t.user_id <> ''
             GROUP BY t.user_id
             ORDER BY SUM(t.weighted) DESC, t.user_id ASC
             LIMIT ?",
        )
        .bind(&node.server_id)
        .bind(&node.tag)
        .bind(&start_date)
        .bind(&end_date)
        .bind(top)
        .fetch_all(pool)
        .await?;

        Ok(Some((row, trend, users)))
    }

    async fn traffic_trend_scoped(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        subject: Option<&str>,
    ) -> anyhow::Result<Vec<TrafficDay>> {
        let days = days.clamp(1, 90);
        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        let start_date = crate::time::business_date(crate::time::business_day_start(first));
        let end_date = crate::time::business_date(crate::time::business_day_start(today));

        let sql = if subject.is_some() {
            "SELECT day,
                    COALESCE(SUM(uplink), 0) AS uplink,
                    COALESCE(SUM(downlink), 0) AS downlink,
                    COALESCE(SUM(weighted), 0) AS weighted
             FROM traffic_daily_rollup
             WHERE scope = 'subject' AND day >= ? AND day <= ? AND key = ?
             GROUP BY day"
        } else {
            "SELECT day,
                    COALESCE(SUM(uplink), 0) AS uplink,
                    COALESCE(SUM(downlink), 0) AS downlink,
                    COALESCE(SUM(weighted), 0) AS weighted
             FROM traffic_daily_rollup
             WHERE scope = 'server' AND day >= ? AND day <= ?
             GROUP BY day"
        };
        let mut query = sqlx::query_as::<_, DayRow>(sql)
            .bind(&start_date)
            .bind(&end_date);
        if let Some(subject) = subject {
            query = query.bind(subject);
        }
        let rows = query.fetch_all(pool).await?;
        Ok(fill_days(now, days, rows))
    }

    /// `days` 窗口的起止日期（UTC+8，闭区间）。
    pub(crate) fn day_window(now: i64, days: i64) -> (String, String) {
        let days = days.clamp(1, 90);
        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        (
            crate::time::business_date(crate::time::business_day_start(first)),
            crate::time::business_date(crate::time::business_day_start(today)),
        )
    }

    #[derive(sqlx::FromRow)]
    struct DayRow {
        day: String,
        uplink: i64,
        downlink: i64,
        weighted: i64,
    }

    /// 把稀疏的 `GROUP BY day` 结果补成连续 `days` 个点（升序）。
    fn fill_days(now: i64, days: i64, rows: Vec<DayRow>) -> Vec<TrafficDay> {
        let days = days.clamp(1, 90);
        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        let mut by_day: HashMap<String, (i64, i64, i64)> = rows
            .into_iter()
            .map(|row| (row.day, (row.uplink, row.downlink, row.weighted)))
            .collect();

        let mut points = Vec::with_capacity(days as usize);
        for offset in 0..days {
            let date = crate::time::business_date(crate::time::business_day_start(first + offset));
            let (uplink, downlink, weighted) = by_day.remove(&date).unwrap_or((0, 0, 0));
            points.push(TrafficDay {
                date,
                uplink,
                downlink,
                weighted,
            });
        }
        points
    }

    /// 单节点日趋势，形状与全局趋势一致。
    async fn node_trend(
        pool: &SqlitePool,
        server_id: &str,
        node_tag: &str,
        now: i64,
        days: i64,
    ) -> anyhow::Result<Vec<TrafficDay>> {
        let days = days.clamp(1, 90);
        let (start_date, end_date) = day_window(now, days);
        let rows = sqlx::query_as::<_, DayRow>(
            "SELECT day,
                    COALESCE(SUM(uplink), 0) AS uplink,
                    COALESCE(SUM(downlink), 0) AS downlink,
                    COALESCE(SUM(weighted), 0) AS weighted
             FROM traffic_node_daily
             WHERE server_id = ? AND node_tag = ? AND day >= ? AND day <= ?
             GROUP BY day",
        )
        .bind(server_id)
        .bind(node_tag)
        .bind(&start_date)
        .bind(&end_date)
        .fetch_all(pool)
        .await?;
        Ok(fill_days(now, days, rows))
    }
}

#[cfg(test)]
mod stats_rollup_tests {
    use super::stats::{overview, traffic_trend, traffic_trend_for_subject};
    use super::traffic;
    use crate::Db;

    /// `/stats/overview` 与 `/stats/traffic` 改读日汇总后，三个字段必须与
    /// 原始账本逐字段相等（至少覆盖 3 天）。
    #[tokio::test]
    async fn stats_read_model_matches_raw_ledger_for_at_least_three_days() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let pool = db.pool;
        let now = crate::time::now();
        let days: Vec<String> = (0..3)
            .map(|offset| crate::time::business_date(now - offset * 86_400))
            .collect();

        for (index, day) in days.iter().enumerate() {
            let value = index as u64 + 1;
            traffic::accumulate_daily(
                &pool,
                day,
                "server-a",
                "user-a",
                100 * value,
                200 * value,
                300 * value,
            )
            .await
            .unwrap();
            traffic::accumulate_daily(
                &pool,
                day,
                "server-b",
                "user-b",
                10 * value,
                20 * value,
                30 * value,
            )
            .await
            .unwrap();
            traffic::accumulate_daily(&pool, day, "server-a", "user-b", 1, 2, 3)
                .await
                .unwrap();
        }

        let trend = traffic_trend(&pool, now, 7).await.unwrap();
        assert_eq!(trend.len(), 7, "缺失日仍要补 0");
        for day in &days {
            let raw: (i64, i64, i64) = sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_daily WHERE day = ?",
            )
            .bind(day)
            .fetch_one(&pool)
            .await
            .unwrap();
            let point = trend.iter().find(|point| &point.date == day).unwrap();
            assert_eq!(
                (point.uplink, point.downlink, point.weighted),
                raw,
                "{day} 的汇总与原始账本不一致"
            );
        }

        let overview = overview(&pool, now).await.unwrap();
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let raw_today: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily WHERE day = ?",
        )
        .bind(&today)
        .fetch_one(&pool)
        .await
        .unwrap();
        let raw_month: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily
             WHERE day >= ? AND day <= ?",
        )
        .bind(&month_start)
        .bind(&month_end)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(overview.traffic.today_bytes, raw_today);
        assert_eq!(overview.traffic.month_bytes, raw_month);

        // 单用户趋势同样来自 `subject` scope，逐字段一致。
        let subject = traffic_trend_for_subject(&pool, now, 7, "user-a")
            .await
            .unwrap();
        for day in &days {
            let raw: (i64, i64, i64) = sqlx::query_as(
                "SELECT COALESCE(SUM(uplink), 0), COALESCE(SUM(downlink), 0),
                        COALESCE(SUM(weighted), 0)
                 FROM traffic_daily WHERE day = ? AND subject = 'user-a'",
            )
            .bind(day)
            .fetch_one(&pool)
            .await
            .unwrap();
            let point = subject.iter().find(|point| &point.date == day).unwrap();
            assert_eq!(
                (point.uplink, point.downlink, point.weighted),
                raw,
                "{day} 的用户趋势与原始账本不一致"
            );
        }
    }
}

/// 概览页一次拉齐的只读聚合（`GET /api/v1/overview`）。
///
/// 字段名是前端契约的一部分，改名视为破坏性变更。所有 SQL 都在这里，
/// master 只做参数解析与序列化。
///
/// 口径：
/// * `kpi.traffic_today/month` 与 `/api/v1/stats/overview` 一致，用 `weighted`
///   （计费口径）；
/// * `series` 直接复用 `stats::traffic_trend`：同一时间窗、同一「缺失日补 0」规则，
///   只保留契约要求的 `day/uplink/downlink`；
/// * `protocols.traffic_7d` / `top.traffic_7d` 用原始上下行之和（与趋势图同口径），
///   窗口长度 = `days`（默认 7，故字段名固定为 `traffic_7d`）；
/// * 协议归属**不能**拆 `traffic_daily.subject`：新写入的 subject 是纯 `user_id`
///   （见 `routes/agent.rs`），没有节点 tag。归属从节点切片
///   `traffic_node_daily` 的 `(server_id, node_tag)` JOIN `nodes` 得到；只有迁移
///   前的历史行（subject 仍为 `"{user_id}@{node_tag}"` 且没有对应节点切片）才按
///   `@` 拆 tag 兜底。删掉的节点 JOIN 不到，流量归入 `unknown` 而不是丢弃；
///   `protocol_series` 与 `protocols` 复用同一次聚合，两个卡片的口径必然一致；
/// * `chains.blocked` / `chains.degraded` 与 chain-health 的 `status.kind` **同
///   一套「按跳 + 策略」口径**（[`crate::chains::hop_state`]）：
///   * `blocked` = 配置层面无法下发（nftables 能力不足 / 多目标不支持 / TLS
///     证书或跳间能力不满足，走 [`crate::chains::blocked_reason`]）**或**任一
///     必需跳没有在线成员；
///   * `degraded` = 非 blocked，且仅均衡类策略的跳存在离线成员（容量下降）
///     或存在 `abnormal` / `no_data` 成员；
///   * 不再使用 `forward_status.target_fail_count` 阈值（那是运行态健康，不是
///     成员可用性）；`listening = 0` 同样不计入；
///   * `chains.forwards_*` 只统计独立端口转发规则，不含链推导出的转发。
pub mod overview {
    use std::collections::HashMap;

    use serde::Serialize;
    use sqlx::QueryBuilder;

    use super::*;

    /// Top 卡片最多返回的服务器数。
    const TOP_SERVERS: i64 = 5;
    /// 每台 Top 服务器返回的网速采样点数：1 分钟一个点，12 个点 = 最近 12 分钟。
    ///
    /// 与 `server_samples::SAMPLE_INTERVAL_SECS` 对齐；只给 mini 折线用，
    /// 不足 3 个有效点时前端不画线（显示 `—`）。
    const RATE_SERIES_POINTS: usize = 12;
    /// Top 用户卡片最多返回的行数。
    const TOP_USERS: i64 = 5;
    /// 节点流量 Top 卡片最多返回的节点数。
    const TOP_NODES: i64 = 5;
    /// 套餐用量分布最多返回的套餐数。
    const TOP_PACKAGES: i64 = 5;
    /// 协议趋势最多单独画几条线；其余协议合并成 `other`。
    const TOP_PROTOCOLS: usize = 4;
    /// 超出 [`TOP_PROTOCOLS`] 的协议合并到这个桶。
    const OTHER_PROTOCOL: &str = "other";

    /// 概览的服务器筛选：只统计选中的服务器。
    ///
    /// 与 `Option<ServerFilter>` 配合表达三种语义：
    /// * `None`：不筛选（全站）；
    /// * `Some(filter)` 且 [`Self::is_empty`]：筛选后没有任何服务器——所有
    ///   服务器/流量维度都必须是 0 或空数组，不能回落到全站数字；
    /// * `Some(filter)` 非空：只统计 `ids` 里的服务器（`IN (...)`，不按 id 循环）。
    ///
    /// `ids` 由调用方规范化（UUID 小写连字符形式）后传入，构造时再去重排序，
    /// 保证「同样的集合」只有一个缓存 key。
    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct ServerFilter {
        ids: Vec<String>,
    }

    impl ServerFilter {
        pub fn new(mut ids: Vec<String>) -> Self {
            ids.sort_unstable();
            ids.dedup();
            Self { ids }
        }

        pub fn ids(&self) -> &[String] {
            &self.ids
        }

        pub fn len(&self) -> usize {
            self.ids.len()
        }

        pub fn is_empty(&self) -> bool {
            self.ids.is_empty()
        }
    }

    #[derive(Debug, Clone, PartialEq, Serialize)]
    pub struct Kpi {
        pub servers_online: i64,
        pub servers_total: i64,
        pub nodes: i64,
        pub traffic_today: i64,
        pub traffic_month: i64,
        /// 0..1；没有可用采样的服务器不参与均值，全都没有时为 0。
        pub uptime_24h: f64,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct SeriesPoint {
        pub day: String,
        pub uplink: i64,
        pub downlink: i64,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct ProtocolRow {
        pub protocol: String,
        /// 该协议配置的节点数（含停用节点；与 KPI 的 `nodes` 同口径）。
        pub nodes: i64,
        /// 窗口内原始上下行之和；已删除节点归入 `protocol = "unknown"`。
        pub traffic_7d: i64,
    }

    /// 协议趋势里的单日点：某协议当天的**下行**原始字节。
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct ProtocolDayPoint {
        pub day: String,
        pub bytes: i64,
    }

    /// 一条协议的逐日下行趋势；`days` 升序且补齐窗口内的所有自然日。
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct ProtocolSeriesRow {
        pub protocol: String,
        pub days: Vec<ProtocolDayPoint>,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct TopUserRow {
        /// `traffic_daily.subject` 本身就是用户 id（不是 `user@tag`）。
        pub user_id: String,
        pub username: String,
        /// 窗口内原始上下行之和（与 `top.traffic_7d` 同口径）。
        pub traffic_7d: i64,
    }

    /// 节点流量 Top：窗口内按 `(server_id, node_tag)` 聚合，JOIN `nodes` 补齐
    /// 名称/协议、JOIN `servers` 补齐服务器名。已删除节点 JOIN 不到，自然不进榜。
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct TopNodeRow {
        pub node_id: String,
        pub name: String,
        pub protocol: String,
        pub server_name: String,
        /// 窗口内原始上下行之和；没有流量的节点不进榜（不补 0）。
        pub traffic_7d: i64,
    }

    /// 套餐用量分布：`traffic_daily.subject` 是用户 id，按用户当前套餐实例归集到
    /// 套餐模板。`users` 是该套餐下窗口内有流量的用户数，`traffic_7d` 为原始
    /// 上下行之和。没有任何流量的套餐不进榜（不补 0）。
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct PackageSplitRow {
        pub package_id: String,
        pub name: String,
        pub users: i64,
        pub traffic_7d: i64,
    }

    #[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
    pub struct ChainRow {
        pub total: i64,
        pub degraded: i64,
        pub blocked: i64,
        pub forwards_total: i64,
        pub forwards_failing: i64,
        /// `forward_status.target_error IS NOT NULL` 的行数。
        pub handshake_failures: i64,
    }

    #[derive(Debug, Clone, PartialEq, Serialize)]
    pub struct TopRow {
        /// 服务器 id；前端用它做稳定 key，也便于后续按服务器追问更多采样。
        pub server_id: String,
        /// 目前只有 `server`；保留字段供后续扩展节点维度。
        pub kind: &'static str,
        pub name: String,
        pub traffic_7d: i64,
        pub load1: Option<f64>,
        pub online: bool,
        /// 最近 [`RATE_SERIES_POINTS`] 个网速采样点，按 `ts` 升序；
        /// 没有可用采样时是空数组（前端显示 `—`，不画 0）。
        pub rates: Vec<RatePoint>,
    }

    /// 一个网速采样点：上行 / 下行都是字节/秒；某一侧可能为 NULL。
    #[derive(Debug, Clone, PartialEq, Serialize)]
    pub struct RatePoint {
        pub ts: i64,
        pub rx_bps: Option<f64>,
        pub tx_bps: Option<f64>,
    }

    /// 全局口径计数：**不受 `server_ids` 筛选影响**，永远统计全站。
    ///
    /// 概览页把这三张卡标成「全局」（响应里 `scope.global = true`），避免管理员
    /// 选了某台服务器后误以为用户/套餐数也被筛掉了。字段与
    /// `/api/v1/stats/overview` 的 `users.total` / `packages.instances` /
    /// `packages.total` 同口径。
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
    pub struct GlobalCounts {
        pub users_total: i64,
        /// 套餐实例数（`user_packages` 行数）。
        pub package_instances: i64,
        /// 套餐模板数（`packages` 行数）。
        pub package_templates: i64,
    }

    #[derive(Debug, Clone, PartialEq, Serialize)]
    pub struct OverviewSnapshot {
        pub kpi: Kpi,
        pub series: Vec<SeriesPoint>,
        /// 按天的协议下行趋势：最多 4 个协议 + `other`（没有第 5 个协议时不出现）。
        pub protocol_series: Vec<ProtocolSeriesRow>,
        pub protocols: Vec<ProtocolRow>,
        pub chains: ChainRow,
        pub top: Vec<TopRow>,
        /// Top 用户（最多 5 条）；`traffic_daily.subject` 直接按用户 id 关联，不拆 `@`。
        pub top_users: Vec<TopUserRow>,
        /// 节点流量 Top（最多 5 条）；没有 `traffic_node_daily` 数据时是空数组。
        pub top_nodes: Vec<TopNodeRow>,
        /// 套餐用量分布（最多 5 条，按流量降序）；没有任何套餐流量时是空数组。
        pub package_split: Vec<PackageSplitRow>,
        /// 全局计数：带 `server_ids` 时**不变**。
        pub global: GlobalCounts,
    }

    /// 一次 `traffic_node_daily` + 历史兜底的聚合结果（按天、按协议）。
    ///
    /// 只在这里拼一次「协议归属」的 SQL：`protocols` 与 `protocol_series`
    /// 都消费它，避免两张卡各写一套口径而在页面上对不上。
    #[derive(Debug, Clone, sqlx::FromRow)]
    pub struct ProtocolTrafficRow {
        pub day: String,
        pub protocol: String,
        pub uplink: i64,
        pub downlink: i64,
    }

    /// 概览里**只由流量派生**的那部分结果（趋势、协议、Top 卡、KPI 流量）。
    ///
    /// 拆出来是为了让 master 做短缓存：服务器/节点计数、链路健康、24h 可用率
    /// 这些查询又便宜又与流量无关，不应该因为缓存而晚 10 秒生效。
    ///
    /// 所有查询都只读 `traffic_daily_rollup`（迁移 0066 的日汇总），不再扫
    /// 30 天原始账本；`uplink/downlink` 是原始上下行之和，`weighted` 是计费口径。
    #[derive(Debug, Clone, Default)]
    pub struct TrafficSnapshot {
        pub traffic_today: i64,
        pub traffic_month: i64,
        pub series: Vec<SeriesPoint>,
        /// 按天 × 协议的原始流量；`protocols` 与 `protocol_series` 共用。
        pub protocol_traffic: Vec<ProtocolTrafficRow>,
        pub protocol_series: Vec<ProtocolSeriesRow>,
        pub top_users: Vec<TopUserRow>,
        pub top_nodes: Vec<TopNodeRow>,
        pub package_split: Vec<PackageSplitRow>,
    }

    /// 完整的概览响应（无缓存路径；测试与内部调用用）。
    ///
    /// 请求路径见 `routes/overview.rs`：它把 [`traffic_snapshot_filtered`] 放进
    /// 短缓存，再调用 [`compose_filtered`] 拼上非流量部分。
    pub async fn snapshot(
        pool: &SqlitePool,
        now: i64,
        days: i64,
    ) -> anyhow::Result<OverviewSnapshot> {
        snapshot_filtered(pool, now, days, None).await
    }

    /// 同 [`snapshot`]，但只统计 `filter` 选中的服务器（`None` = 全站）。
    pub async fn snapshot_filtered(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<OverviewSnapshot> {
        let traffic = traffic_snapshot_filtered(pool, now, days, filter).await?;
        compose_filtered(pool, now, days, traffic, filter).await
    }

    /// 只聚合流量派生的部分（**全站口径**；带筛选的入口见
    /// [`traffic_snapshot_filtered`]）。
    ///
    /// 查询次数固定（与数据量无关）：KPI 标量 1 条、趋势 1 条、协议归属 1 条、
    /// Top 卡 1 条，共 **4 条**；Top 服务器与网速采样在 [`compose`] 里现算。
    pub async fn traffic_snapshot(
        pool: &SqlitePool,
        now: i64,
        days: i64,
    ) -> anyhow::Result<TrafficSnapshot> {
        traffic_snapshot_all(pool, now, days).await
    }

    /// 带服务器筛选的流量快照：`None` = 全站，`Some`（含空数组）= 只统计选中服务器。
    ///
    /// 空数组直接返回「窗口内全 0 + 空列表」，不查库：这是「筛选后没有数据」的
    /// 明确表达。响应里的 `scope.filtered = true` / `servers_matched = 0` 与之配套，
    /// 前端据此显示空态，而不是把全站数字当成筛选结果。
    pub async fn traffic_snapshot_filtered(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<TrafficSnapshot> {
        match filter {
            None => traffic_snapshot_all(pool, now, days).await,
            Some(filter) if filter.is_empty() => Ok(empty_traffic_snapshot(now, days)),
            Some(filter) => traffic_snapshot_scoped(pool, now, days, filter).await,
        }
    }

    /// 「筛选后没有任何服务器」的流量快照：数字全 0、列表全空，日期仍然补齐。
    fn empty_traffic_snapshot(now: i64, days: i64) -> TrafficSnapshot {
        TrafficSnapshot {
            series: window_days(now, days)
                .into_iter()
                .map(|day| SeriesPoint {
                    day,
                    uplink: 0,
                    downlink: 0,
                })
                .collect(),
            ..Default::default()
        }
    }

    /// 全站流量快照（旧路径：读日汇总 `traffic_daily_rollup`）。
    async fn traffic_snapshot_all(
        pool: &SqlitePool,
        now: i64,
        days: i64,
    ) -> anyhow::Result<TrafficSnapshot> {
        let days = days.clamp(1, 90);
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let (start_date, end_date) = super::stats::day_window(now, days);

        // 今日/本月只读 `server` scope：它的总和恒等于 `traffic_daily` 全表
        // 同日总和（触发器与全量重建都保证这一点），但只有「服务器数 × 天数」行。
        let (traffic_today, traffic_month): (i64, i64) = sqlx::query_as(
            "SELECT
                (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                  WHERE scope = 'server' AND day = ?),
                (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                  WHERE scope = 'server' AND day >= ? AND day <= ?)",
        )
        .bind(&today)
        .bind(&month_start)
        .bind(&month_end)
        .fetch_one(pool)
        .await?;

        // 日趋势：同一 scope 的日期区间是聚簇主键（scope, day, key）上的一段
        // 连续区间，扫描行数 = 服务器数 × 天数，而不是用户数 × 天数。
        let rows: Vec<(String, i64, i64)> = sqlx::query_as(
            "SELECT day,
                    COALESCE(SUM(uplink), 0),
                    COALESCE(SUM(downlink), 0)
             FROM traffic_daily_rollup
             WHERE scope = 'server' AND day >= ? AND day <= ?
             GROUP BY day",
        )
        .bind(&start_date)
        .bind(&end_date)
        .fetch_all(pool)
        .await?;
        let mut by_day: HashMap<String, (i64, i64)> = rows
            .into_iter()
            .map(|(day, uplink, downlink)| (day, (uplink, downlink)))
            .collect();
        let series = window_days(now, days)
            .into_iter()
            .map(|day| {
                let (uplink, downlink) = by_day.remove(&day).unwrap_or((0, 0));
                SeriesPoint {
                    day,
                    uplink,
                    downlink,
                }
            })
            .collect();

        // 协议归属只聚合一次：分布卡（窗口合计）与趋势卡（按天）共用。
        let protocol_traffic = protocol_traffic(pool, &start_date, &end_date).await?;
        let protocol_series = protocol_series(&protocol_traffic, now, days);
        let (top_users, top_nodes, package_split) =
            top_cards(pool, &start_date, &end_date, None).await?;

        Ok(TrafficSnapshot {
            traffic_today,
            traffic_month,
            series,
            protocol_traffic,
            protocol_series,
            top_users,
            top_nodes,
            package_split,
        })
    }

    /// 把 `id` 列表拼成 `IN (...)` 并绑定参数（不拼接字符串，避免注入）。
    ///
    /// 空列表拼成 `(NULL)`：`x IN (NULL)` 永远不为真，于是所有查询自然得到
    /// 「没有匹配行」的结果，不需要为「筛选到空集」写第二套 SQL。
    fn push_in_list(builder: &mut QueryBuilder<'_, sqlx::Sqlite>, ids: &[String]) {
        if ids.is_empty() {
            builder.push("(NULL)");
            return;
        }
        builder.push("(");
        for (index, id) in ids.iter().enumerate() {
            if index > 0 {
                builder.push(", ");
            }
            builder.push_bind(id.clone());
        }
        builder.push(")");
    }

    /// 只统计选中服务器的流量快照。
    ///
    /// 索引选择（`EXPLAIN QUERY PLAN` 见 `crates/domain/tests/query_plan.rs`）：
    /// * KPI 与日趋势读 `server` scope：`(scope, day)` 主键上的日期区间 +
    ///   `key IN (...)` 过滤，行数上限仍是「服务器数 × 天数」，与全站口径同阶
    ///   （不会退化成「用户数 × 天数」）；有 `ANALYZE` 统计信息时规划器会改走
    ///   `idx_traffic_daily_rollup_key_day`，只扫选中服务器的日区间；
    /// * Top 用户/套餐与协议归属必须回原始账本：`subject` scope 没有服务器维度，
    ///   `node` / `legacy` scope 的 key 是 `server_id\x1fnode_tag`（前缀无法用
    ///   `IN` 表达），只有原始表的 `(server_id, day)` 索引能直接命中。
    ///
    /// 两条路径的数字在触发器维护下逐字段一致（未筛选时已有
    /// `traffic_daily_rollup` 一致性校验）。
    async fn traffic_snapshot_scoped(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        filter: &ServerFilter,
    ) -> anyhow::Result<TrafficSnapshot> {
        let days = days.clamp(1, 90);
        let today = crate::time::business_date(now);
        let (month_start, month_end) = crate::time::business_month_bounds(now);
        let (start_date, end_date) = super::stats::day_window(now, days);

        // 今日/本月：与全站口径同一个 scope，只是 key 限定在选中的服务器上。
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT
                (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                  WHERE scope = 'server' AND day = ",
        );
        qb.push_bind(&today);
        qb.push(" AND key IN ");
        push_in_list(&mut qb, filter.ids());
        qb.push(
            "),
                (SELECT COALESCE(SUM(weighted), 0) FROM traffic_daily_rollup
                  WHERE scope = 'server' AND day >= ",
        );
        qb.push_bind(&month_start);
        qb.push(" AND day <= ");
        qb.push_bind(&month_end);
        qb.push(" AND key IN ");
        push_in_list(&mut qb, filter.ids());
        qb.push(")");
        let (traffic_today, traffic_month): (i64, i64) =
            qb.build_query_as().fetch_one(pool).await?;

        // 日趋势：同样按 `(scope, key, day)` 逐台取日期区间，再按天汇总。
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT day,
                    COALESCE(SUM(uplink), 0),
                    COALESCE(SUM(downlink), 0)
             FROM traffic_daily_rollup
             WHERE scope = 'server' AND day >= ",
        );
        qb.push_bind(&start_date);
        qb.push(" AND day <= ");
        qb.push_bind(&end_date);
        qb.push(" AND key IN ");
        push_in_list(&mut qb, filter.ids());
        qb.push(" GROUP BY day");
        let rows: Vec<(String, i64, i64)> = qb.build_query_as().fetch_all(pool).await?;
        let mut by_day: HashMap<String, (i64, i64)> = rows
            .into_iter()
            .map(|(day, uplink, downlink)| (day, (uplink, downlink)))
            .collect();
        let series = window_days(now, days)
            .into_iter()
            .map(|day| {
                let (uplink, downlink) = by_day.remove(&day).unwrap_or((0, 0));
                SeriesPoint {
                    day,
                    uplink,
                    downlink,
                }
            })
            .collect();

        let protocol_traffic =
            protocol_traffic_scoped(pool, &start_date, &end_date, filter).await?;
        let protocol_series = protocol_series(&protocol_traffic, now, days);
        let (top_users, top_nodes, package_split) =
            top_cards(pool, &start_date, &end_date, Some(filter)).await?;

        Ok(TrafficSnapshot {
            traffic_today,
            traffic_month,
            series,
            protocol_traffic,
            protocol_series,
            top_users,
            top_nodes,
            package_split,
        })
    }

    /// 带服务器筛选的「按天 × 协议」流量；口径与 [`protocol_traffic`] 逐条对齐，
    /// 只是数据源换成原始账本（`server_id IN (...)` 走 `(server_id, day)` 索引）。
    ///
    /// 历史兜底（`subject` 里带 `@` 的旧行）仍然保留：用「同一天同一
    /// `(server_id, node_tag)` 是否已有节点切片」判重，与汇总表的
    /// `NOT EXISTS(node)` 语义一致，避免把归因失败的原始 email 算两次。
    async fn protocol_traffic_scoped(
        pool: &SqlitePool,
        start_date: &str,
        end_date: &str,
        filter: &ServerFilter,
    ) -> anyhow::Result<Vec<ProtocolTrafficRow>> {
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new(
            "WITH effective AS (
                 SELECT t.day AS day,
                        COALESCE(n.protocol, 'unknown') AS protocol,
                        t.uplink AS uplink,
                        t.downlink AS downlink
                 FROM traffic_node_daily t
                 LEFT JOIN nodes n
                   ON n.server_id = t.server_id AND n.tag = t.node_tag
                 WHERE t.server_id IN ",
        );
        push_in_list(&mut qb, filter.ids());
        qb.push(" AND t.day >= ");
        qb.push_bind(start_date);
        qb.push(" AND t.day <= ");
        qb.push_bind(end_date);
        qb.push(
            "
                 UNION ALL
                 SELECT td.day,
                        COALESCE(n.protocol, 'unknown'),
                        td.uplink,
                        td.downlink
                 FROM traffic_daily td
                 LEFT JOIN nodes n
                   ON n.server_id = td.server_id
                  AND n.tag = substr(td.subject, instr(td.subject, '@') + 1)
                 WHERE td.server_id IN ",
        );
        push_in_list(&mut qb, filter.ids());
        qb.push(" AND td.day >= ");
        qb.push_bind(start_date);
        qb.push(" AND td.day <= ");
        qb.push_bind(end_date);
        qb.push(
            " AND instr(td.subject, '@') > 0
                   AND NOT EXISTS (
                     SELECT 1 FROM traffic_node_daily nd
                     WHERE nd.day = td.day
                       AND nd.server_id = td.server_id
                       AND nd.node_tag = substr(td.subject, instr(td.subject, '@') + 1)
                   )
             )
             SELECT day, protocol,
                    COALESCE(SUM(uplink), 0) AS uplink,
                    COALESCE(SUM(downlink), 0) AS downlink
             FROM effective
             GROUP BY day, protocol",
        );
        Ok(qb
            .build_query_as::<ProtocolTrafficRow>()
            .fetch_all(pool)
            .await?)
    }

    /// 把缓存好的流量快照与非流量部分拼成完整响应（全站口径）。
    ///
    /// 非流量部分每次现算：服务器/节点计数、24h 可用率、协议节点数、链路健康。
    /// 它们不随流量写入变化，又都很便宜，缓存它们只会让「新建节点/链路状态」
    /// 晚生效。
    pub async fn compose(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        traffic: TrafficSnapshot,
    ) -> anyhow::Result<OverviewSnapshot> {
        compose_filtered(pool, now, days, traffic, None).await
    }

    /// 同 [`compose`]，但服务器相关部分只统计 `filter` 选中的服务器。
    ///
    /// 过滤范围（与 `docs/OVERVIEW-SERVER-FILTER.md` 的语义表一致）：
    /// * 受影响：在线/总数、节点数、24h 可用率、协议分布里的节点数、Top 服务器；
    /// * 不受影响：`chains`（链可跨多台服务器，按服务器切分会重复计数）与
    ///   `global`（用户/套餐模板/套餐实例）；
    /// * 流量部分已经在 [`traffic_snapshot_filtered`] 里按服务器算好了。
    pub async fn compose_filtered(
        pool: &SqlitePool,
        now: i64,
        days: i64,
        traffic: TrafficSnapshot,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<OverviewSnapshot> {
        let (servers_total, servers_online, nodes, uptime_24h) =
            server_counts(pool, now, filter).await?;
        let global = global_counts(pool).await?;

        let protocols = protocol_rows(pool, &traffic.protocol_traffic, filter).await?;
        // 链路健康是全局口径：一条链的成员可以分布在多台服务器上，
        // 「按服务器过滤链」没有唯一答案，本轮不筛。
        let chains = chain_row(pool, now).await?;
        // Top 服务器卡带实时在线状态与网速采样，不进缓存：日汇总让它变成
        // 「服务器数 × 天数」行的聚合，现算成本可以忽略。
        let (start_date, end_date) = super::stats::day_window(now, days.clamp(1, 90));
        let top = top_servers(pool, &start_date, &end_date, now, filter).await?;

        Ok(OverviewSnapshot {
            kpi: Kpi {
                servers_online,
                servers_total,
                nodes,
                traffic_today: traffic.traffic_today,
                traffic_month: traffic.traffic_month,
                uptime_24h,
            },
            series: traffic.series,
            protocol_series: traffic.protocol_series,
            protocols,
            chains,
            top,
            top_users: traffic.top_users,
            top_nodes: traffic.top_nodes,
            package_split: traffic.package_split,
            global,
        })
    }

    /// 全局计数（用户数 / 套餐实例数 / 套餐模板数）；**不接收筛选**，
    /// 保证管理员选了服务器后这三张卡仍然是全站数字。
    async fn global_counts(pool: &SqlitePool) -> anyhow::Result<GlobalCounts> {
        let (users_total, package_instances, package_templates): (i64, i64, i64) = sqlx::query_as(
            "SELECT
                (SELECT COUNT(*) FROM users),
                (SELECT COUNT(*) FROM user_packages),
                (SELECT COUNT(*) FROM packages)",
        )
        .fetch_one(pool)
        .await?;
        Ok(GlobalCounts {
            users_total,
            package_instances,
            package_templates,
        })
    }

    /// 服务器数 / 在线数 / 节点数 / 24h 可用率。
    ///
    /// `filter = None` 是全站口径；`Some` 时三个标量与可用率都限定在选中的
    /// 服务器上。24h 可用率优先读 5m rollup，缺失的服务器逐台回退原始表
    /// （见 [`super::server_samples::uptime_24h_average`]）；筛选到空集时
    /// `IN (NULL)` 让三个标量归零，可用率也直接返回 0，不会回落到全站数字。
    ///
    /// 标量与可用率分成两条查询：可用率在 rollup 可用时最多读「服务器数 ×
    /// 288」行，旧实现把 WHERE 写成 7 天再在 CASE 里只算 24h，导致每次概览
    /// 都扫 7 天原始采样（200 台约 200 万行）。
    async fn server_counts(
        pool: &SqlitePool,
        now: i64,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<(i64, i64, i64, f64)> {
        let counts: (i64, i64, i64) = match filter {
            None => {
                sqlx::query_as(
                    "SELECT
                    (SELECT COUNT(*) FROM servers),
                    (SELECT COUNT(*) FROM servers WHERE status = 'online'),
                    (SELECT COUNT(*) FROM nodes)",
                )
                .fetch_one(pool)
                .await?
            }
            Some(filter) => {
                let mut qb = QueryBuilder::<sqlx::Sqlite>::new(
                    "SELECT
                        (SELECT COUNT(*) FROM servers WHERE id IN ",
                );
                push_in_list(&mut qb, filter.ids());
                qb.push(
                    "),
                        (SELECT COUNT(*) FROM servers WHERE status = 'online' AND id IN ",
                );
                push_in_list(&mut qb, filter.ids());
                qb.push(
                    "),
                        (SELECT COUNT(*) FROM nodes WHERE server_id IN ",
                );
                push_in_list(&mut qb, filter.ids());
                qb.push(")");
                qb.build_query_as().fetch_one(pool).await?
            }
        };

        let uptime_24h =
            super::server_samples::uptime_24h_average(pool, now, filter.map(ServerFilter::ids))
                .await?;
        Ok((counts.0, counts.1, counts.2, uptime_24h))
    }

    /// 窗口内「按天 × 协议」的原始流量，供协议分布与协议趋势共用。
    ///
    /// 归属规则（重要）：
    /// * 新数据：`node` scope 的 key 是 `server_id\x1fnode_tag`，JOIN `nodes`
    ///   得到协议。`traffic_daily.subject` 是纯 `user_id`，反推不出协议；
    /// * 历史数据：迁移前写入的 `subject` 还是 `"{user_id}@{node_tag}"` 且没有
    ///   对应的节点切片时，按 `@` 拆 tag 兜底，读的是 `legacy` scope；
    /// * `NOT EXISTS` 防止「归因失败但带 @ 的原始 email」被算两次——那条路径
    ///   同时写了 `traffic_daily` 和 `user_id = ''` 的节点切片；汇总侧用
    ///   `node` scope 是否存在同一 key 来判断，语义与原始表完全一致（原始节点行
    ///   被删时触发器会把归零的 node 汇总行一起删掉）。
    async fn protocol_traffic(
        pool: &SqlitePool,
        start_date: &str,
        end_date: &str,
    ) -> anyhow::Result<Vec<ProtocolTrafficRow>> {
        Ok(sqlx::query_as::<_, ProtocolTrafficRow>(
            "WITH effective AS (
                 SELECT r.day AS day,
                        COALESCE(n.protocol, 'unknown') AS protocol,
                        r.uplink AS uplink,
                        r.downlink AS downlink
                 FROM traffic_daily_rollup r
                 LEFT JOIN nodes n
                   ON n.server_id = substr(r.key, 1, instr(r.key, char(31)) - 1)
                  AND n.tag = substr(r.key, instr(r.key, char(31)) + 1)
                 WHERE r.scope = 'node' AND r.day >= ? AND r.day <= ?
                 UNION ALL
                 SELECT r.day,
                        COALESCE(n.protocol, 'unknown'),
                        r.uplink,
                        r.downlink
                 FROM traffic_daily_rollup r
                 LEFT JOIN nodes n
                   ON n.server_id = substr(r.key, 1, instr(r.key, char(31)) - 1)
                  AND n.tag = substr(r.key, instr(r.key, char(31)) + 1)
                 WHERE r.scope = 'legacy' AND r.day >= ? AND r.day <= ?
                   AND NOT EXISTS (
                     SELECT 1 FROM traffic_daily_rollup nd
                     WHERE nd.scope = 'node' AND nd.day = r.day AND nd.key = r.key
                   )
             )
             SELECT day, protocol,
                    COALESCE(SUM(uplink), 0) AS uplink,
                    COALESCE(SUM(downlink), 0) AS downlink
             FROM effective
             GROUP BY day, protocol",
        )
        .bind(start_date)
        .bind(end_date)
        .bind(start_date)
        .bind(end_date)
        .fetch_all(pool)
        .await?)
    }

    /// 协议分布：节点数来自 `nodes`，流量来自 [`protocol_traffic`]。
    /// 两者在 Rust 里按协议合并，保证「配了但没流量」的协议以
    /// `traffic_7d = 0` 出现，已删节点的流量落到 `unknown`。
    ///
    /// `filter` 只影响节点数（`nodes.server_id IN (...)`）：流量行已经由调用方
    /// 按服务器筛过。筛选到空集时节点数为 0，协议列表只由流量行决定（也是空）。
    async fn protocol_rows(
        pool: &SqlitePool,
        traffic: &[ProtocolTrafficRow],
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<Vec<ProtocolRow>> {
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new("SELECT protocol, COUNT(*) FROM nodes");
        if let Some(filter) = filter {
            qb.push(" WHERE server_id IN ");
            push_in_list(&mut qb, filter.ids());
        }
        qb.push(" GROUP BY protocol");
        let node_counts: Vec<(String, i64)> = qb.build_query_as().fetch_all(pool).await?;

        let mut by_protocol: HashMap<String, ProtocolRow> = node_counts
            .into_iter()
            .map(|(protocol, nodes)| {
                (
                    protocol.clone(),
                    ProtocolRow {
                        protocol,
                        nodes,
                        traffic_7d: 0,
                    },
                )
            })
            .collect();
        for row in traffic {
            let bytes = row.uplink.saturating_add(row.downlink);
            by_protocol
                .entry(row.protocol.clone())
                .and_modify(|entry| entry.traffic_7d += bytes)
                .or_insert(ProtocolRow {
                    protocol: row.protocol.clone(),
                    nodes: 0,
                    traffic_7d: bytes,
                });
        }
        let mut rows: Vec<ProtocolRow> = by_protocol.into_values().collect();
        rows.sort_by(|a, b| {
            b.traffic_7d
                .cmp(&a.traffic_7d)
                .then_with(|| a.protocol.cmp(&b.protocol))
        });
        Ok(rows)
    }

    /// 协议趋势：按协议汇总窗口内下行，取前 [`TOP_PROTOCOLS`] 个；其余合并成
    /// `other`（只有真的存在第 5 个协议时才出现）。每条线补齐窗口内每一天。
    ///
    /// 只有上行、没有下行的协议不会画线：趋势图画的是下行，全 0 的线只是噪音。
    fn protocol_series(
        traffic: &[ProtocolTrafficRow],
        now: i64,
        days: i64,
    ) -> Vec<ProtocolSeriesRow> {
        let mut totals: HashMap<String, i64> = HashMap::new();
        let mut daily: HashMap<String, HashMap<String, i64>> = HashMap::new();
        for row in traffic {
            if row.downlink <= 0 {
                continue;
            }
            *totals.entry(row.protocol.clone()).or_default() += row.downlink;
            *daily
                .entry(row.protocol.clone())
                .or_default()
                .entry(row.day.clone())
                .or_default() += row.downlink;
        }
        if totals.is_empty() {
            return Vec::new();
        }

        let mut ranked: Vec<(String, i64)> = totals.into_iter().collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let window = window_days(now, days);
        let point = |by_day: &HashMap<String, i64>| {
            window
                .iter()
                .map(|day| ProtocolDayPoint {
                    day: day.clone(),
                    bytes: *by_day.get(day).unwrap_or(&0),
                })
                .collect::<Vec<_>>()
        };

        let mut rows = Vec::new();
        for (protocol, _) in ranked.iter().take(TOP_PROTOCOLS) {
            // `other` 是保留桶，统一在下面追加，避免出现两条 other。
            if protocol.as_str() == OTHER_PROTOCOL {
                continue;
            }
            rows.push(ProtocolSeriesRow {
                protocol: protocol.clone(),
                days: point(&daily.remove(protocol).unwrap_or_default()),
            });
        }

        let overflow: Vec<&(String, i64)> = ranked.iter().skip(TOP_PROTOCOLS).collect();
        let has_other = !overflow.is_empty()
            || ranked
                .iter()
                .take(TOP_PROTOCOLS)
                .any(|(protocol, _)| protocol.as_str() == OTHER_PROTOCOL);
        if has_other {
            let mut other = daily.remove(OTHER_PROTOCOL).unwrap_or_default();
            for (protocol, _) in overflow {
                if let Some(by_day) = daily.remove(protocol) {
                    for (day, bytes) in by_day {
                        *other.entry(day).or_default() += bytes;
                    }
                }
            }
            rows.push(ProtocolSeriesRow {
                protocol: OTHER_PROTOCOL.into(),
                days: point(&other),
            });
        }
        rows
    }

    /// 窗口内的 UTC+8 自然日（升序），与 `stats::fill_days` 的补齐顺序一致。
    fn window_days(now: i64, days: i64) -> Vec<String> {
        let days = days.clamp(1, 90);
        let today = crate::time::business_day(now);
        let first = today - (days - 1);
        (0..days)
            .map(|offset| {
                crate::time::business_date(crate::time::business_day_start(first + offset))
            })
            .collect()
    }

    /// Top 用户 / Top 节点 / 套餐分布：三者时间窗相同，合并成一条 CTE。
    ///
    /// 每个分支各自 `ORDER BY ... LIMIT ?` 取前 N 条，再 UNION ALL；Rust 侧按
    /// `kind` 拆回三个数组。顺序 / 截断 / `HAVING > 0` 语义与拆开查时一致。
    ///
    /// * user：`subject` scope 的 key 就是用户 id（不是 `user@tag`），JOIN
    ///   `users`；归因失败的原始 email JOIN 不到，自然不参与排名；
    /// * node：`node` scope 的 key 是 `server_id\x1fnode_tag`，JOIN `nodes` /
    ///   `servers`，已删除节点不进榜；
    /// * package：复用 `user_traffic`（用户合计只算一次），把每个用户归到
    ///   「当前套餐实例」（同一用户多张卡只取最近一条生效实例）再按套餐汇总，
    ///   保证同一份流量只归一个套餐。
    ///
    /// 用户合计与 Top 用户共用同一个 CTE：早期版本在 `top_user` 里又扫了一遍
    /// 原始日账本，实测占概览冷查询的一半。
    ///
    /// `filter = Some` 时只把 `user_traffic` 与 `top_node` 的数据源换成按
    /// `traffic_daily.server_id` / `traffic_node_daily.server_id` 过滤的原始表
    /// （`subject` scope 没有服务器维度，汇总表过滤不了），其余 CTE 完全复用。
    async fn top_cards(
        pool: &SqlitePool,
        start_date: &str,
        end_date: &str,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<(Vec<TopUserRow>, Vec<TopNodeRow>, Vec<PackageSplitRow>)> {
        #[derive(sqlx::FromRow)]
        struct Row {
            kind: String,
            id: String,
            name: String,
            sub: String,
            protocol: String,
            users: i64,
            traffic: i64,
        }

        // 每个分支在子查询里 `ORDER BY ... LIMIT ?`（top-N 排序），再把三个
        // 小结果 UNION ALL。这样既只发一条 SQL，又保留原来「只排序前 5 条」
        // 的代价；用 `ROW_NUMBER()` 排名会强制窗口函数处理全部分组，实测慢 3 倍。
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new("WITH user_traffic AS (");
        match filter {
            None => {
                qb.push(
                    "SELECT key AS user_id,
                            COALESCE(SUM(uplink + downlink), 0) AS bytes
                     FROM traffic_daily_rollup
                     WHERE scope = 'subject' AND day >= ",
                );
                qb.push_bind(start_date);
                qb.push(" AND day <= ");
                qb.push_bind(end_date);
                qb.push(" GROUP BY key");
            }
            Some(filter) => {
                qb.push(
                    "SELECT subject AS user_id,
                            COALESCE(SUM(uplink + downlink), 0) AS bytes
                     FROM traffic_daily
                     WHERE server_id IN ",
                );
                push_in_list(&mut qb, filter.ids());
                qb.push(" AND day >= ");
                qb.push_bind(start_date);
                qb.push(" AND day <= ");
                qb.push_bind(end_date);
                qb.push(" GROUP BY subject");
            }
        }
        qb.push(
            " HAVING SUM(uplink + downlink) > 0
             ),
             current_instance AS (
                 SELECT up.user_id AS user_id,
                        up.package_id AS package_id,
                        ROW_NUMBER() OVER (
                            PARTITION BY up.user_id
                            ORDER BY (up.status = 'active') DESC,
                                     up.created_at DESC,
                                     up.rowid DESC
                        ) AS rn
                 FROM user_packages up
             ),
             top_user AS (
                 SELECT 'user' AS kind, u.id AS id, u.username AS name,
                        '' AS sub, '' AS protocol, 0 AS users, ut.bytes AS traffic
                 FROM user_traffic ut
                 JOIN users u ON u.id = ut.user_id
                 ORDER BY ut.bytes DESC, u.id ASC
                 LIMIT ",
        );
        qb.push_bind(TOP_USERS);
        qb.push(
            "),
             top_node AS (
                 SELECT 'node' AS kind, n.id AS id, n.name AS name,
                        s.name AS sub, n.protocol AS protocol, 0 AS users,
                        COALESCE(SUM(t.uplink + t.downlink), 0) AS traffic
                 FROM ",
        );
        match filter {
            None => {
                qb.push(
                    "traffic_daily_rollup t
                     JOIN nodes n
                       ON n.server_id = substr(t.key, 1, instr(t.key, char(31)) - 1)
                      AND n.tag = substr(t.key, instr(t.key, char(31)) + 1)
                     JOIN servers s ON s.id = n.server_id
                     WHERE t.scope = 'node' AND t.day >= ",
                );
                qb.push_bind(start_date);
                qb.push(" AND t.day <= ");
                qb.push_bind(end_date);
            }
            Some(filter) => {
                qb.push(
                    "traffic_node_daily t
                     JOIN nodes n
                       ON n.server_id = t.server_id AND n.tag = t.node_tag
                     JOIN servers s ON s.id = n.server_id
                     WHERE t.server_id IN ",
                );
                push_in_list(&mut qb, filter.ids());
                qb.push(" AND t.day >= ");
                qb.push_bind(start_date);
                qb.push(" AND t.day <= ");
                qb.push_bind(end_date);
            }
        }
        qb.push(
            " GROUP BY n.id, n.name, n.protocol, s.name
                 HAVING SUM(t.uplink + t.downlink) > 0
                 ORDER BY traffic DESC, n.id ASC
                 LIMIT ",
        );
        qb.push_bind(TOP_NODES);
        qb.push(
            "),
             top_package AS (
                 SELECT 'package' AS kind, p.id AS id, p.name AS name,
                        '' AS sub, '' AS protocol, COUNT(*) AS users,
                        COALESCE(SUM(ut.bytes), 0) AS traffic
                 FROM packages p
                 JOIN current_instance c
                   ON c.package_id = p.id AND c.rn = 1
                 JOIN user_traffic ut ON ut.user_id = c.user_id
                 GROUP BY p.id, p.name
                 HAVING SUM(ut.bytes) > 0
                 ORDER BY traffic DESC, p.id ASC
                 LIMIT ",
        );
        qb.push_bind(TOP_PACKAGES);
        qb.push(
            ")
             SELECT kind, id, name, sub, protocol, users, traffic FROM top_user
             UNION ALL
             SELECT kind, id, name, sub, protocol, users, traffic FROM top_node
             UNION ALL
             SELECT kind, id, name, sub, protocol, users, traffic FROM top_package
             ORDER BY kind ASC, traffic DESC, id ASC",
        );
        let rows = qb.build_query_as::<Row>().fetch_all(pool).await?;

        let mut top_users = Vec::new();
        let mut top_nodes = Vec::new();
        let mut package_split = Vec::new();
        for row in rows {
            match row.kind.as_str() {
                "user" if top_users.len() < TOP_USERS as usize => top_users.push(TopUserRow {
                    user_id: row.id,
                    username: row.name,
                    traffic_7d: row.traffic,
                }),
                "node" if top_nodes.len() < TOP_NODES as usize => top_nodes.push(TopNodeRow {
                    node_id: row.id,
                    name: row.name,
                    protocol: row.protocol,
                    server_name: row.sub,
                    traffic_7d: row.traffic,
                }),
                "package" if package_split.len() < TOP_PACKAGES as usize => {
                    package_split.push(PackageSplitRow {
                        package_id: row.id,
                        name: row.name,
                        users: row.users,
                        traffic_7d: row.traffic,
                    })
                }
                _ => {}
            }
        }
        Ok((top_users, top_nodes, package_split))
    }

    /// 链路健康卡片：`total` / `blocked` / `degraded` 与 chain-health 同一套
    /// 「按跳 + 策略」口径，`forwards_*` / `handshake_failures` 是一次标量
    /// 子查询取回的运行态计数。
    ///
    /// `blocked` / `degraded` 走内存归并（[`super::chains::health_counts`]），复用
    /// [`crate::chains::blocked_reason`] 与 [`crate::chains::hop_state`]，不再用
    /// `forward_status.target_fail_count` 阈值；也不在 SQL 里另写一套规则。
    ///
    /// 查询次数固定：拓扑 3 条 + 证书至多 1 条 + 下面这 1 条，与链数无关；
    /// 内存复杂度 O(链数 × 组数 × 成员数)。
    async fn chain_row(pool: &SqlitePool, now: i64) -> anyhow::Result<ChainRow> {
        #[derive(sqlx::FromRow)]
        struct Health {
            forwards_total: i64,
            forwards_failing: i64,
            handshake_failures: i64,
        }
        let health = sqlx::query_as::<_, Health>(
            "SELECT (SELECT COUNT(*) FROM forwards) AS forwards_total,
                    (SELECT COUNT(*)
                     FROM forwards f
                     JOIN forward_status ffs
                       ON ffs.server_id = f.server_id AND ffs.forward_id = f.id
                     WHERE ffs.listening = 0) AS forwards_failing,
                    (SELECT COUNT(*) FROM forward_status
                     WHERE target_error IS NOT NULL) AS handshake_failures",
        )
        .fetch_one(pool)
        .await?;

        let chains_list = super::chains::list_topology(pool).await?;
        let config_blocked = super::chains::blocked_reasons(pool, &chains_list, now).await?;
        let (blocked, degraded) = super::chains::health_counts(&chains_list, &config_blocked);

        Ok(ChainRow {
            total: chains_list.len() as i64,
            degraded,
            blocked,
            forwards_total: health.forwards_total,
            forwards_failing: health.forwards_failing,
            handshake_failures: health.handshake_failures,
        })
    }

    /// Top 服务器：窗口内原始上下行之和降序。LEFT JOIN 保证零流量服务器也参与
    /// 排序（服务器少于 5 台时它们会出现在列表尾部），但不会为了凑数硬填。
    ///
    /// 每行附带最近 12 分钟（12 个 1 分钟采样）的网速（`rates`），供概览页的
    /// mini 折线使用：
    /// 固定再加 1 条 SQL（按 top 的 server id 批量查），不做 N+1。
    ///
    /// 流量来自 `server` scope（每台服务器每天一行）；`idx_..._key_day` 让每台
    /// 服务器只取窗口内的几十行，而不是 30 天的全部用户行。
    ///
    /// `filter = Some` 时 `WHERE s.id IN (...)` 把候选集缩到选中的服务器；
    /// 筛选到空集时 `IN (NULL)` 返回空数组（不是「全站 Top 5」）。
    async fn top_servers(
        pool: &SqlitePool,
        start_date: &str,
        end_date: &str,
        now: i64,
        filter: Option<&ServerFilter>,
    ) -> anyhow::Result<Vec<TopRow>> {
        #[derive(sqlx::FromRow)]
        struct Row {
            id: String,
            name: String,
            traffic_7d: i64,
            load1: Option<f64>,
            online: bool,
        }
        let mut qb = QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT s.id AS id,
                    s.name AS name,
                    COALESCE(SUM(t.uplink + t.downlink), 0) AS traffic_7d,
                    s.load1 AS load1,
                    s.status = 'online' AS online
             FROM servers s
             LEFT JOIN traffic_daily_rollup t
               ON t.scope = 'server' AND t.key = s.id
              AND t.day >= ",
        );
        qb.push_bind(start_date);
        qb.push(" AND t.day <= ");
        qb.push_bind(end_date);
        if let Some(filter) = filter {
            qb.push(" WHERE s.id IN ");
            push_in_list(&mut qb, filter.ids());
        }
        qb.push(
            " GROUP BY s.id, s.name, s.load1, s.status, s.created_at
             ORDER BY traffic_7d DESC, s.created_at ASC, s.id ASC
             LIMIT ",
        );
        qb.push_bind(TOP_SERVERS);
        let rows = qb.build_query_as::<Row>().fetch_all(pool).await?;

        let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
        let mut rates = load_rate_series(pool, &ids, now).await?;

        Ok(rows
            .into_iter()
            .map(|row| TopRow {
                server_id: row.id.clone(),
                kind: "server",
                name: row.name,
                traffic_7d: row.traffic_7d,
                load1: row.load1,
                online: row.online,
                rates: rates.remove(&row.id).unwrap_or_default(),
            })
            .collect())
    }

    /// 批量取若干服务器最近 [`RATE_SERIES_POINTS`] 个网速采样。
    ///
    /// - 只查 `server_samples`，不碰 `servers` 的瞬时速率；
    /// - 两个方向都为 NULL 的采样点是「当时没有数据」，直接跳过，
    ///   避免前端把未知画成 0；
    /// - 结果按 `ts` 升序，最多保留最后 N 个点（窗口多取 2 个采样周期，
    ///   防止整分钟对齐造成少一个点）。
    async fn load_rate_series(
        pool: &SqlitePool,
        server_ids: &[String],
        now: i64,
    ) -> anyhow::Result<HashMap<String, Vec<RatePoint>>> {
        if server_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let since =
            now - (RATE_SERIES_POINTS as i64 + 2) * super::server_samples::SAMPLE_INTERVAL_SECS;

        #[derive(sqlx::FromRow)]
        struct Row {
            server_id: String,
            ts: i64,
            rx_bps: Option<f64>,
            tx_bps: Option<f64>,
        }

        // id 来自库内（不是用户输入）；仍走绑定参数，避免拼接注入。
        let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT server_id, ts, rx_bps, tx_bps FROM server_samples WHERE ts >= ",
        );
        builder.push_bind(since);
        builder.push(" AND server_id IN (");
        let mut separated = builder.separated(", ");
        for id in server_ids {
            separated.push_bind(id);
        }
        separated.push_unseparated(") ORDER BY server_id ASC, ts ASC");

        let rows = builder.build_query_as::<Row>().fetch_all(pool).await?;
        let mut by_server: HashMap<String, Vec<RatePoint>> = HashMap::new();
        for row in rows {
            if row.rx_bps.is_none() && row.tx_bps.is_none() {
                continue;
            }
            by_server.entry(row.server_id).or_default().push(RatePoint {
                ts: row.ts,
                rx_bps: row.rx_bps,
                tx_bps: row.tx_bps,
            });
        }
        for points in by_server.values_mut() {
            if points.len() > RATE_SERIES_POINTS {
                let excess = points.len() - RATE_SERIES_POINTS;
                points.drain(0..excess);
            }
        }
        Ok(by_server)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        use crate::Db;

        fn at(rfc3339: &str) -> i64 {
            chrono::DateTime::parse_from_rfc3339(rfc3339)
                .unwrap()
                .timestamp()
        }

        async fn setup() -> SqlitePool {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        async fn add_node(pool: &SqlitePool, server_id: &str, tag: &str, protocol: &str) {
            static NEXT_PORT: std::sync::atomic::AtomicI64 =
                std::sync::atomic::AtomicI64::new(33000);
            let port = NEXT_PORT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            super::super::nodes::create(
                pool,
                server_id,
                super::super::nodes::NewNode {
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
            .unwrap();
        }

        async fn seed(
            pool: &SqlitePool,
            day: &str,
            server_id: &str,
            subject: &str,
            bytes: (u64, u64, u64),
        ) {
            super::super::traffic::accumulate_daily(
                pool, day, server_id, subject, bytes.0, bytes.1, bytes.2,
            )
            .await
            .unwrap();
        }

        /// 现代上报路径同时写两张表：`traffic_daily.subject = user_id`，
        /// `traffic_node_daily` 带 `(node_tag, user_id)`。
        async fn seed_node(
            pool: &SqlitePool,
            day: &str,
            server_id: &str,
            node_tag: &str,
            user_id: &str,
            bytes: (u64, u64, u64),
        ) {
            super::super::traffic::accumulate_node_daily(
                pool,
                day,
                server_id,
                super::super::traffic::NodeTrafficDelta {
                    node_tag,
                    user_id,
                    uplink: bytes.0,
                    downlink: bytes.1,
                    weighted: bytes.2,
                },
            )
            .await
            .unwrap();
        }

        async fn add_user(pool: &SqlitePool, username: &str) -> String {
            super::super::users::create(
                pool,
                super::super::users::NewUser {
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

        /// 直接写一条网速采样：`record_round` 只能抄 `servers` 的当前速率，
        /// 测「最近 N 个点」需要构造一条时间序列。
        async fn add_rate_sample(
            pool: &SqlitePool,
            server_id: &str,
            ts: i64,
            rx_bps: Option<f64>,
            tx_bps: Option<f64>,
        ) {
            sqlx::query(
                "INSERT INTO server_samples
                    (server_id, ts, online, load1, mem_used, mem_total, disk_used, disk_total,
                     rx_bps, tx_bps)
                 VALUES (?, ?, 1, 0, 0, 0, 0, 0, ?, ?)",
            )
            .bind(server_id)
            .bind(ts)
            .bind(rx_bps)
            .bind(tx_bps)
            .execute(pool)
            .await
            .unwrap();
        }

        #[tokio::test]
        async fn protocols_group_by_protocol_and_bucket_deleted_nodes_as_unknown() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            add_node(&pool, &server.id, "v1", "vless").await;
            add_node(&pool, &server.id, "t1", "trojan").await;
            add_node(&pool, &server.id, "m1", "vmess").await;

            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);
            seed(&pool, &today, &server.id, "alice@v1", (10, 20, 30)).await;
            seed(&pool, &today, &server.id, "alice@t1", (1, 2, 3)).await;
            // 节点已删除：subject 里的 tag 在 nodes 里找不到。
            seed(&pool, &today, &server.id, "bob@gone", (5, 5, 10)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            let rows: Vec<(&str, i64, i64)> = snapshot
                .protocols
                .iter()
                .map(|row| (row.protocol.as_str(), row.nodes, row.traffic_7d))
                .collect();
            assert_eq!(
                rows,
                vec![
                    ("vless", 1, 30),
                    ("unknown", 0, 10),
                    ("trojan", 1, 3),
                    // 配了但窗口内没有流量：仍然返回，流量为 0。
                    ("vmess", 1, 0),
                ]
            );
        }

        /// 现代数据：`traffic_daily.subject` 是纯 `user_id`，协议只能从节点切片
        /// `traffic_node_daily` 归因；迁移前的 `user@tag` 历史行走兜底，且不能被
        /// 「归因失败同时写两张表」的路径算两次。
        #[tokio::test]
        async fn protocol_series_uses_node_slice_and_keeps_legacy_fallback() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            add_node(&pool, &server.id, "v1", "vless").await;
            add_node(&pool, &server.id, "t1", "trojan").await;
            let alice = add_user(&pool, "alice").await;

            let now = at("2026-11-15T12:00:00+08:00");
            // 现代：subject 是 user_id，节点切片带 tag。
            seed(&pool, "2026-11-15", &server.id, &alice, (100, 0, 100)).await;
            seed_node(&pool, "2026-11-15", &server.id, "v1", &alice, (100, 0, 100)).await;
            seed(&pool, "2026-11-14", &server.id, &alice, (0, 7, 7)).await;
            seed_node(&pool, "2026-11-14", &server.id, "t1", &alice, (0, 7, 7)).await;
            // 历史：只有 traffic_daily（subject 带 @），没有节点切片。
            seed(&pool, "2026-11-13", &server.id, "bob@v1", (0, 3, 3)).await;
            // 归因失败路径：原始 email 与 user_id='' 的节点切片同时存在，只算一次。
            seed(&pool, "2026-11-12", &server.id, "carol@v1", (0, 11, 11)).await;
            seed_node(&pool, "2026-11-12", &server.id, "v1", "", (0, 11, 11)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();

            let protocols: Vec<(&str, i64)> = snapshot
                .protocols
                .iter()
                .map(|row| (row.protocol.as_str(), row.traffic_7d))
                .collect();
            assert_eq!(
                protocols,
                vec![("vless", 114), ("trojan", 7)],
                "现代 + 历史兜底都归到真实协议；unknown 不应出现"
            );

            let rows: Vec<(&str, Vec<(&str, i64)>)> = snapshot
                .protocol_series
                .iter()
                .map(|row| {
                    (
                        row.protocol.as_str(),
                        row.days
                            .iter()
                            .map(|day| (day.day.as_str(), day.bytes))
                            .collect(),
                    )
                })
                .collect();
            assert_eq!(
                rows.iter().map(|(p, _)| *p).collect::<Vec<_>>(),
                vec!["vless", "trojan"],
                "下行总量降序"
            );
            assert_eq!(
                rows[0].1,
                vec![
                    ("2026-11-09", 0),
                    ("2026-11-10", 0),
                    ("2026-11-11", 0),
                    ("2026-11-12", 11),
                    ("2026-11-13", 3),
                    ("2026-11-14", 0),
                    // 11-15 只有上行：趋势按 0 计，但分布卡仍计入上行。
                    ("2026-11-15", 0),
                ]
            );
            assert_eq!(
                rows[1].1,
                vec![
                    ("2026-11-09", 0),
                    ("2026-11-10", 0),
                    ("2026-11-11", 0),
                    ("2026-11-12", 0),
                    ("2026-11-13", 0),
                    ("2026-11-14", 7),
                    ("2026-11-15", 0),
                ]
            );
        }

        #[tokio::test]
        async fn protocol_series_keeps_four_protocols_and_buckets_the_rest_into_other() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            let alice = add_user(&pool, "alice").await;
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            let protocols = ["vless", "vmess", "trojan", "ss", "socks", "http"];
            for (index, protocol) in protocols.iter().enumerate() {
                let tag = format!("n{index}");
                add_node(&pool, &server.id, &tag, protocol).await;
                let downlink = (protocols.len() - index) as u64 * 10;
                seed_node(
                    &pool,
                    &today,
                    &server.id,
                    &tag,
                    &alice,
                    (0, downlink, downlink),
                )
                .await;
            }

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();

            let rows: Vec<(&str, i64)> = snapshot
                .protocol_series
                .iter()
                .map(|row| {
                    (
                        row.protocol.as_str(),
                        row.days.last().map(|day| day.bytes).unwrap_or(0),
                    )
                })
                .collect();
            assert_eq!(
                rows,
                vec![
                    ("vless", 60),
                    ("vmess", 50),
                    ("trojan", 40),
                    ("ss", 30),
                    // 其余两个协议合并：socks 20 + http 10。
                    ("other", 30),
                ]
            );
            assert!(snapshot
                .protocol_series
                .iter()
                .all(|row| row.days.len() == 7));
            assert_eq!(snapshot.protocol_series.len(), 5, "最多 4 个协议 + other");
            // 分布卡仍然逐协议展开，不合并 other。
            assert_eq!(snapshot.protocols.len(), 6);
        }

        #[tokio::test]
        async fn top_users_join_subject_as_user_id_and_keep_five() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            let mut ids = Vec::new();
            for index in 1..=6 {
                let id = add_user(&pool, &format!("u{index}")).await;
                seed(
                    &pool,
                    &today,
                    &server.id,
                    &id,
                    (index as u64 * 10, 0, index as u64 * 10),
                )
                .await;
                ids.push(id);
            }
            // 归因失败的原始 email 不是 user id：JOIN 不到，不能进 Top。
            seed(&pool, &today, &server.id, "ghost@node", (999, 999, 1998)).await;
            // 窗口外不计。
            seed(&pool, "2026-10-01", &server.id, &ids[0], (999, 999, 1998)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            let rows: Vec<(&str, &str, i64)> = snapshot
                .top_users
                .iter()
                .map(|row| (row.user_id.as_str(), row.username.as_str(), row.traffic_7d))
                .collect();

            assert_eq!(rows.len(), 5);
            assert_eq!(rows[0], (ids[5].as_str(), "u6", 60), "按 7 天原始流量降序");
            assert_eq!(rows[4], (ids[1].as_str(), "u2", 20));
            assert!(
                rows.iter().all(|(user_id, _, _)| *user_id != "ghost@node"),
                "原始 email 不能当成用户"
            );
        }

        #[tokio::test]
        async fn window_includes_boundary_day_and_excludes_future_days() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            add_node(&pool, &server.id, "v1", "vless").await;

            let now = at("2026-11-15T12:00:00+08:00");
            // days = 7 → 窗口 11-09..11-15（含两端）。
            seed(&pool, "2026-11-09", &server.id, "alice@v1", (1, 2, 3)).await;
            seed(&pool, "2026-11-08", &server.id, "alice@v1", (100, 100, 200)).await;
            seed(&pool, "2026-11-16", &server.id, "alice@v1", (200, 200, 400)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.series.len(), 7);
            assert_eq!(snapshot.series[0].day, "2026-11-09");
            assert_eq!(
                (snapshot.series[0].uplink, snapshot.series[0].downlink),
                (1, 2)
            );
            assert_eq!(snapshot.series[6].day, "2026-11-15");
            assert_eq!(
                (snapshot.series[6].uplink, snapshot.series[6].downlink),
                (0, 0),
                "未来日期的数据不能进入窗口"
            );
            assert_eq!(snapshot.protocols[0].traffic_7d, 3);
            assert_eq!(snapshot.top[0].traffic_7d, 3);

            // days = 1 只含今天：昨天与边界日都排除。
            let snapshot = super::snapshot(&pool, now, 1).await.unwrap();
            assert_eq!(snapshot.series.len(), 1);
            assert_eq!(snapshot.series[0].day, "2026-11-15");
            assert_eq!(snapshot.protocols[0].traffic_7d, 0);
            assert_eq!(snapshot.top[0].traffic_7d, 0);
        }

        #[tokio::test]
        async fn top_servers_are_sorted_by_traffic_and_truncated_to_five() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            for index in 1..=6 {
                let (server, _) = super::super::servers::create(
                    &pool,
                    &format!("s{index}"),
                    &format!("10.0.0.{index}"),
                    "external",
                )
                .await
                .unwrap();
                seed(
                    &pool,
                    &today,
                    &server.id,
                    "alice@x",
                    (index * 10, 0, index * 10),
                )
                .await;
            }

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            let names: Vec<&str> = snapshot.top.iter().map(|row| row.name.as_str()).collect();
            assert_eq!(names, vec!["s6", "s5", "s4", "s3", "s2"]);
            assert_eq!(snapshot.top.len(), 5);
            assert_eq!(snapshot.top[0].traffic_7d, 60);
            assert_eq!(snapshot.top[0].kind, "server");
            assert!(!snapshot.top[0].online);
            assert_eq!(snapshot.top[0].load1, None);
        }

        #[tokio::test]
        async fn top_includes_zero_traffic_servers_when_under_five() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            let (busy, _) = super::super::servers::create(&pool, "busy", "10.0.0.1", "external")
                .await
                .unwrap();
            let (_, _) = super::super::servers::create(&pool, "idle", "10.0.0.2", "external")
                .await
                .unwrap();
            super::super::servers::update_health(
                &pool,
                &busy.id,
                "0.1.0",
                &super::super::servers::HealthSnapshot {
                    load1: 0.4,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            super::super::servers::mark_online(&pool, &busy.id)
                .await
                .unwrap();
            seed(&pool, &today, &busy.id, "alice@x", (90, 10, 100)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.top.len(), 2);
            assert_eq!(snapshot.top[0].name, "busy");
            assert_eq!(snapshot.top[0].traffic_7d, 100);
            assert_eq!(snapshot.top[0].load1, Some(0.4));
            assert!(snapshot.top[0].online);
            assert_eq!(snapshot.top[1].name, "idle");
            assert_eq!(snapshot.top[1].traffic_7d, 0);
            assert!(!snapshot.top[1].online);

            // 零流量服务器也参与排序：再建一台有流量的会排到它前面。
            let (other, _) = super::super::servers::create(&pool, "other", "10.0.0.3", "external")
                .await
                .unwrap();
            seed(&pool, &today, &other.id, "alice@x", (5, 5, 10)).await;
            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            let names: Vec<&str> = snapshot.top.iter().map(|row| row.name.as_str()).collect();
            assert_eq!(names, vec!["busy", "other", "idle"]);
            assert_eq!(snapshot.top[2].name, "idle");
            assert_eq!(snapshot.top[2].traffic_7d, 0);
        }

        /// Top 服务器的 sparkline 序列：最近 12 个有效点、时间升序、
        /// 两侧都为 NULL 的采样点跳过（不能把「没有数据」画成 0）。
        #[tokio::test]
        async fn top_servers_include_recent_rate_series_in_time_order() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();

            // 15 个有效点（1 分钟一个）+ 1 个两侧都是 NULL 的点（应被跳过）。
            for index in 0..15_i64 {
                let ts = now - (14 - index) * 60;
                add_rate_sample(
                    &pool,
                    &server.id,
                    ts,
                    Some(index as f64 * 1_000.0),
                    Some(index as f64 * 500.0),
                )
                .await;
            }
            add_rate_sample(&pool, &server.id, now - 7 * 60 + 30, None, None).await;
            // 窗口外的老点不参与。
            add_rate_sample(
                &pool,
                &server.id,
                now - 18_000,
                Some(9_999.0),
                Some(9_999.0),
            )
            .await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.top.len(), 1);
            let rates = &snapshot.top[0].rates;
            assert_eq!(rates.len(), 12, "最多返回 12 个点");
            assert!(
                rates.windows(2).all(|pair| pair[0].ts < pair[1].ts),
                "必须按时间升序"
            );
            // 15 个点里保留最后 12 个：index 3..=14，最早一个的 rx = 3000。
            assert_eq!(rates[0].rx_bps, Some(3_000.0));
            assert_eq!(rates[0].tx_bps, Some(1_500.0));
            assert_eq!(rates[11].rx_bps, Some(14_000.0));
            assert_eq!(rates[11].ts, now);
        }

        /// 没有任何采样时 `rates` 是空数组，不是 12 个 0。
        #[tokio::test]
        async fn top_servers_rate_series_is_empty_without_samples() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.top.len(), 1);
            assert!(snapshot.top[0].rates.is_empty(), "没有采样时必须是空数组");
        }

        #[tokio::test]
        async fn handshake_failures_count_only_rows_with_target_error() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            let forward = super::super::forwards::create(
                &pool,
                &server.id,
                super::super::forwards::NewForward {
                    name: "web".into(),
                    listen_port: 8443,
                    target_host: "1.1.1.1".into(),
                    target_port: 443,
                    enabled: true,
                    count_traffic: false,
                    engine: "native".into(),
                    protocol: "tcp".into(),
                    proxy_protocol: false,
                },
            )
            .await
            .unwrap();

            super::super::forwards::save_status(
                &pool,
                &server.id,
                &[
                    super::super::forwards::NewForwardStatus {
                        forward_id: forward.id.clone(),
                        listening: false,
                        error: "监听失败".into(),
                        target_ok: None,
                        target_error: None,
                        targets: Vec::new(),
                        traffic_in: None,
                        traffic_out: None,
                        probe_attempts: None,
                        probe_failures: None,
                    },
                    super::super::forwards::NewForwardStatus {
                        forward_id: "fwd-a".into(),
                        listening: true,
                        error: String::new(),
                        target_ok: Some(false),
                        target_error: Some("cert_expired".into()),
                        targets: Vec::new(),
                        traffic_in: None,
                        traffic_out: None,
                        probe_attempts: None,
                        probe_failures: None,
                    },
                    super::super::forwards::NewForwardStatus {
                        forward_id: "fwd-b".into(),
                        listening: true,
                        error: String::new(),
                        target_ok: Some(false),
                        target_error: Some("timeout".into()),
                        targets: Vec::new(),
                        traffic_in: None,
                        traffic_out: None,
                        probe_attempts: None,
                        probe_failures: None,
                    },
                    super::super::forwards::NewForwardStatus {
                        forward_id: "fwd-c".into(),
                        listening: true,
                        error: String::new(),
                        target_ok: None,
                        target_error: None,
                        targets: Vec::new(),
                        traffic_in: None,
                        traffic_out: None,
                        probe_attempts: None,
                        probe_failures: None,
                    },
                ],
            )
            .await
            .unwrap();

            let snapshot = super::snapshot(&pool, at("2026-11-15T12:00:00+08:00"), 7)
                .await
                .unwrap();
            assert_eq!(
                snapshot.chains.handshake_failures, 2,
                "只有 target_error 非 NULL 的两行计入"
            );
            assert_eq!(snapshot.chains.forwards_total, 1);
            assert_eq!(snapshot.chains.forwards_failing, 1);
            assert_eq!(snapshot.chains.total, 0);
            assert_eq!(snapshot.chains.degraded, 0);
            assert_eq!(snapshot.chains.blocked, 0);
        }

        /// 概览的 `blocked` / `degraded` 按「跳 + 策略」计数：
        /// * failover / lowest_latency 组部分离线 → 不降级（备用成员离线）；
        /// * 均衡类组部分离线 → degraded；
        /// * 任一组全离线 → blocked；
        /// * abnormal 成员 → degraded；
        /// * `target_fail_count` 不再参与（它只是运行态健康，不是成员可用性）。
        #[tokio::test]
        async fn chain_row_counts_member_state_by_hop_strategy_not_target_failures() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            async fn server(pool: &SqlitePool, name: &str, address: &str) -> String {
                let (server, _) = super::super::servers::create(pool, name, address, "external")
                    .await
                    .unwrap();
                server.id
            }
            let entry = server(&pool, "entry", "10.0.0.1").await;
            let failover_on = server(&pool, "failover-on", "10.0.0.2").await;
            let failover_off = server(&pool, "failover-off", "10.0.0.3").await;
            let balanced_on = server(&pool, "balanced-on", "10.0.0.4").await;
            let balanced_off = server(&pool, "balanced-off", "10.0.0.5").await;
            let offline1 = server(&pool, "offline-1", "10.0.0.6").await;
            let offline2 = server(&pool, "offline-2", "10.0.0.7").await;
            let abnormal = server(&pool, "abnormal", "10.0.0.8").await;
            for id in [&entry, &failover_on, &balanced_on] {
                super::super::servers::mark_online(&pool, id).await.unwrap();
            }
            super::super::servers::mark_offline(&pool, &failover_off)
                .await
                .unwrap();
            super::super::servers::mark_offline(&pool, &balanced_off)
                .await
                .unwrap();
            super::super::servers::mark_offline(&pool, &offline1)
                .await
                .unwrap();
            super::super::servers::mark_offline(&pool, &offline2)
                .await
                .unwrap();
            // 仓储没有 abnormal 的公开 setter；直接改库模拟历史脏数据。
            sqlx::query("UPDATE servers SET status = 'abnormal' WHERE id = ?")
                .bind(&abnormal)
                .execute(&pool)
                .await
                .unwrap();

            async fn add_chain(
                pool: &SqlitePool,
                name: &str,
                port_base: i64,
                groups: &[(&str, &[&str])],
            ) -> String {
                let chain = super::super::chains::create(
                    pool,
                    super::super::chains::NewChain {
                        name: name.into(),
                        target_host: "1.1.1.1".into(),
                        target_port: 443,
                        enabled: true,
                        engine: "native".into(),
                        protocol: "tcp".into(),
                        proxy_protocol: false,
                        transport: "none".into(),
                        tunnel_security: "tls".into(),
                        groups: groups
                            .iter()
                            .enumerate()
                            .map(
                                |(seq, (strategy, members))| super::super::chains::NewChainGroup {
                                    name: None,
                                    strategy: (*strategy).into(),
                                    cert_id: None,
                                    public_port: None,
                                    use_internal_address: false,
                                    members: members
                                        .iter()
                                        .enumerate()
                                        .map(|(priority, server_id)| {
                                            super::super::chains::NewChainGroupMember {
                                                server_id: (*server_id).into(),
                                                listen_port: port_base
                                                    + seq as i64 * 10
                                                    + priority as i64,
                                                priority: priority as i64,
                                                weight: 1,
                                            }
                                        })
                                        .collect(),
                                },
                            )
                            .collect(),
                    },
                )
                .await
                .unwrap();
                chain.chain.id
            }

            let failover_chain = add_chain(
                &pool,
                "failover 部分离线",
                9001,
                &[
                    ("round_robin", &[entry.as_str()]),
                    ("failover", &[failover_on.as_str(), failover_off.as_str()]),
                ],
            )
            .await;
            add_chain(
                &pool,
                "均衡类部分离线",
                9101,
                &[
                    ("round_robin", &[entry.as_str()]),
                    (
                        "round_robin",
                        &[balanced_on.as_str(), balanced_off.as_str()],
                    ),
                ],
            )
            .await;
            add_chain(
                &pool,
                "整组离线",
                9201,
                &[
                    ("round_robin", &[entry.as_str()]),
                    ("failover", &[offline1.as_str(), offline2.as_str()]),
                ],
            )
            .await;
            add_chain(
                &pool,
                "abnormal 成员",
                9301,
                &[
                    ("round_robin", &[entry.as_str()]),
                    ("failover", &[abnormal.as_str()]),
                ],
            )
            .await;

            // failover 链即便连续目标失败（旧口径会判 degraded），成员状态仍是 ok。
            let forward_id = crate::chains::forward_id(&failover_chain, 0, &entry, 1);
            let failing = || super::super::forwards::NewForwardStatus {
                forward_id: forward_id.clone(),
                listening: true,
                error: String::new(),
                target_ok: Some(false),
                target_error: Some("cert_expired".into()),
                targets: Vec::new(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            };
            for _ in 0..2 {
                super::super::forwards::save_status(&pool, &entry, &[failing()])
                    .await
                    .unwrap();
            }

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.chains.total, 4);
            assert_eq!(
                snapshot.chains.degraded, 2,
                "均衡类部分离线 + abnormal 成员，failover 部分离线不算"
            );
            assert_eq!(snapshot.chains.blocked, 1, "整组离线 → blocked");
            assert_eq!(
                snapshot.chains.handshake_failures, 1,
                "同一 forward 目标失败只落一行"
            );
            assert_eq!(snapshot.chains.forwards_total, 0);
            assert_eq!(snapshot.chains.forwards_failing, 0);

            // 监听失败仍是运行态健康：既不计 blocked，也不改变成员状态计数。
            super::super::forwards::save_status(
                &pool,
                &entry,
                &[super::super::forwards::NewForwardStatus {
                    forward_id,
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
            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.chains.degraded, 2);
            assert_eq!(
                snapshot.chains.blocked, 1,
                "listening=0 不计入 blocked，与链列表 blocked_reason 一致"
            );
            assert_eq!(snapshot.chains.handshake_failures, 0);
        }

        #[tokio::test]
        async fn uptime_average_reuses_public_status_semantics() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let (a, _) = super::super::servers::create(&pool, "a", "10.0.0.1", "external")
                .await
                .unwrap();
            let (b, _) = super::super::servers::create(&pool, "b", "10.0.0.2", "external")
                .await
                .unwrap();
            super::super::servers::mark_online(&pool, &a.id)
                .await
                .unwrap();
            super::super::server_samples::record_round(&pool, now - 300)
                .await
                .unwrap();

            // 一台在线、一台离线：均值 0.5。
            super::super::servers::mark_offline(&pool, &b.id)
                .await
                .unwrap();
            super::super::server_samples::record_round(&pool, now)
                .await
                .unwrap();
            // 没有采样的服务器不参与均值。
            super::super::servers::create(&pool, "c", "10.0.0.3", "external")
                .await
                .unwrap();
            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert!((snapshot.kpi.uptime_24h - 0.5).abs() < 1e-9);
            assert_eq!(snapshot.kpi.servers_total, 3);
            assert_eq!(snapshot.kpi.servers_online, 1);
        }

        /// 概览 24h 可用率优先读 5m rollup，且按服务器逐台回退原始表：
        /// * 有 rollup 的服务器即使原始采样被清掉，数字仍来自 rollup；
        /// * 缺 rollup 的服务器只回退它自己的原始行，不会拖累/重扫其它服务器；
        /// * 筛选（单台 / 两台 / 空集）与全站口径一致。
        #[tokio::test]
        async fn overview_uptime_reads_rollup_and_falls_back_per_server() {
            let pool = setup().await;
            let now = 1_700_000_400_i64;
            assert_eq!(now % 300, 0, "now 必须与 5 分钟桶对齐");
            let (a, _) = super::super::servers::create(&pool, "a", "10.0.0.1", "external")
                .await
                .unwrap();
            let (b, _) = super::super::servers::create(&pool, "b", "10.0.0.2", "external")
                .await
                .unwrap();
            for (server_id, offset, online) in [
                // 窗口起点各一条 + 窗口尾部各一条：rollup 的 MIN(ts) 必须等于
                // since，否则会被判成「只覆盖部分窗口」而回退原始表。
                (a.id.as_str(), 86_400_i64, true),
                (a.id.as_str(), 86_340, false),
                (a.id.as_str(), 300, true),
                (a.id.as_str(), 60, false),
                (b.id.as_str(), 86_400, true),
                (b.id.as_str(), 86_340, true),
                (b.id.as_str(), 300, true),
                (b.id.as_str(), 60, true),
            ] {
                sqlx::query(
                    "INSERT INTO server_samples (server_id, ts, sample_secs, online)
                     VALUES (?, ?, 60, ?)",
                )
                .bind(server_id)
                .bind(now - offset)
                .bind(online)
                .execute(&pool)
                .await
                .unwrap();
            }

            // rollup 为空：两台都走原始表 → a = 1/2、b = 2/2，平均 0.75。
            let (_, _, _, raw_uptime) = super::server_counts(&pool, now, None).await.unwrap();
            assert!((raw_uptime - 0.75).abs() < 1e-9, "{raw_uptime}");

            super::super::server_metrics::rollup_round(&pool, now)
                .await
                .unwrap();

            // 删掉 a 的原始行（证明 a 走 rollup），删掉 b 的 5m rollup
            // （证明 b 逐台回退原始表）。混合路径必须仍是 0.75。
            sqlx::query("DELETE FROM server_samples WHERE server_id = ?")
                .bind(&a.id)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "DELETE FROM server_metric_rollups WHERE server_id = ? AND step_secs = 300",
            )
            .bind(&b.id)
            .execute(&pool)
            .await
            .unwrap();

            let (total, online, nodes, mixed) =
                super::server_counts(&pool, now, None).await.unwrap();
            assert_eq!((total, online, nodes), (2, 0, 0));
            assert!((mixed - 0.75).abs() < 1e-9, "{mixed}");

            let only_a = ServerFilter::new(vec![a.id.clone()]);
            let (_, _, _, uptime_a) = super::server_counts(&pool, now, Some(&only_a))
                .await
                .unwrap();
            assert!((uptime_a - 0.5).abs() < 1e-9, "{uptime_a}");

            let only_b = ServerFilter::new(vec![b.id.clone()]);
            let (_, _, _, uptime_b) = super::server_counts(&pool, now, Some(&only_b))
                .await
                .unwrap();
            assert!((uptime_b - 1.0).abs() < 1e-9, "{uptime_b}");

            let both = ServerFilter::new(vec![a.id.clone(), b.id.clone()]);
            let (_, _, _, uptime_both) =
                super::server_counts(&pool, now, Some(&both)).await.unwrap();
            assert!((uptime_both - 0.75).abs() < 1e-9, "{uptime_both}");

            let (_, _, _, uptime_empty) =
                super::server_counts(&pool, now, Some(&ServerFilter::default()))
                    .await
                    .unwrap();
            assert_eq!(uptime_empty, 0.0, "筛选到空集不能回落到全站");

            // rollup 只覆盖窗口尾部（MIN(ts) > since）时不能把半窗当 24h：
            // c 只有当前 5m 桶的在线采样。删掉原始行后，c 必须因回退无数据
            // 而退出均值；若误用半窗 rollup，均值会从 0.75 变成 0.833。
            let (c, _) = super::super::servers::create(&pool, "c", "10.0.0.3", "external")
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO server_samples (server_id, ts, sample_secs, online)
                 VALUES (?, ?, 60, 1)",
            )
            .bind(&c.id)
            .bind(now - 60)
            .execute(&pool)
            .await
            .unwrap();
            super::super::server_metrics::rollup_round(&pool, now)
                .await
                .unwrap();
            sqlx::query("DELETE FROM server_samples WHERE server_id = ?")
                .bind(&c.id)
                .execute(&pool)
                .await
                .unwrap();
            let (_, _, _, partial_rollup) = super::server_counts(&pool, now, None).await.unwrap();
            assert!(
                (partial_rollup - 0.75).abs() < 1e-9,
                "部分覆盖的 rollup 必须回退，不能改变均值：{partial_rollup}"
            );
        }

        /// 200 台 × 7 天（每台 10080 条 1 分钟采样）的概览 `server_counts`
        /// 基准：对比旧 SQL（WHERE 7 天、CASE 只算 24h）与新快路径。
        ///
        /// 默认 `#[ignore]`，手动运行：
        ///
        /// ```text
        /// PIERWAVE_BENCH_SERVERS=200 cargo test -p pierwave-domain \
        ///   overview_server_counts_rollup_benchmark_200_servers -- --ignored --nocapture
        /// ```
        #[ignore = "manual benchmark; run with --ignored --nocapture"]
        #[tokio::test]
        async fn overview_server_counts_rollup_benchmark_200_servers() {
            use std::time::{Duration, Instant};

            let servers_count: i64 = std::env::var("PIERWAVE_BENCH_SERVERS")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(200);
            let path = std::env::temp_dir().join(format!(
                "pierwave-overview-counts-bench-{}-{servers_count}.db",
                std::process::id()
            ));
            let url = format!("sqlite://{}?mode=rwc", path.display());
            let db = Db::connect(&url).await.unwrap();
            db.migrate().await.unwrap();
            for index in 0..servers_count {
                super::super::servers::create(
                    &db.pool,
                    &format!("overview-bench-{index:04}"),
                    &format!(
                        "10.{}.{}.{}",
                        index / 65_536,
                        (index / 256) % 256,
                        index % 256
                    ),
                    "external",
                )
                .await
                .unwrap();
            }

            // 7 天 × 1440 = 10080 条 / 台；每 13 条离线 1 条，避免 100% / 0%。
            let now = 1_700_000_400_i64;
            assert_eq!(now % 300, 0);
            let since_7d = now - 7 * 86_400;
            let seed = Instant::now();
            sqlx::query(
                "WITH digits(d) AS (
                     VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)
                 ),
                 nums(n) AS (
                     SELECT d1.d + 10*d2.d + 100*d3.d + 1000*d4.d
                       FROM digits d1, digits d2, digits d3, digits d4
                     UNION ALL
                     SELECT 10000 + d1.d + 10*d2.d + 100*d3.d
                       FROM digits d1, digits d2, digits d3
                      WHERE d1.d + 10*d2.d + 100*d3.d < 80
                 )
                 INSERT INTO server_samples
                     (server_id, ts, sample_secs, online)
                 SELECT s.id, ? + n * 60, 60,
                        CASE WHEN (n + s.rowid) % 13 = 0 THEN 0 ELSE 1 END
                   FROM servers s CROSS JOIN nums
                  WHERE n < 10080",
            )
            .bind(since_7d)
            .execute(&db.pool)
            .await
            .unwrap();
            let seed_dur = seed.elapsed();

            async fn timed<F, T>(future: F) -> (T, Duration)
            where
                F: std::future::Future<Output = T>,
            {
                let start = Instant::now();
                let value = future.await;
                (value, start.elapsed())
            }

            // 旧 SQL：索引从 7 天前开始扫，24h 只是 CASE 过滤。
            let old_start = Instant::now();
            let (old_avg,): (f64,) = sqlx::query_as(
                "SELECT COALESCE(AVG(u), 0.0) FROM (
                     SELECT AVG(CASE WHEN ts >= ? THEN online END) AS u
                       FROM server_samples
                      WHERE ts >= ? AND ts <= ?
                      GROUP BY server_id
                 )",
            )
            .bind(now - 86_400)
            .bind(since_7d)
            .bind(now)
            .fetch_one(&db.pool)
            .await
            .unwrap();
            let old_dur = old_start.elapsed();

            // rollup 为空：逐台回退原始表，但窗口已收窄到 24h。
            let ((_, _, _, raw_avg), raw_dur) =
                timed(async { super::server_counts(&db.pool, now, None).await.unwrap() }).await;

            let rollup_start = Instant::now();
            super::super::server_metrics::rollup_round(&db.pool, now)
                .await
                .unwrap();
            let rollup_dur = rollup_start.elapsed();

            let ((_, _, _, rolled_avg), rolled_dur) =
                timed(async { super::server_counts(&db.pool, now, None).await.unwrap() }).await;

            let samples = servers_count * 10_080;
            println!(
                "[overview-counts-bench] servers={servers_count} samples={samples} \
                 seed={seed_dur:?} rollup_round={rollup_dur:?}"
            );
            println!(
                "[overview-counts-bench] old_sql(7d scan)={old_dur:?} \
                 raw_fallback(24h)={raw_dur:?} rollup={rolled_dur:?}"
            );
            assert!(
                (old_avg - raw_avg).abs() < 1e-9,
                "回退路径必须与旧 SQL 一致：{old_avg} vs {raw_avg}"
            );
            assert!(
                (old_avg - rolled_avg).abs() < 1e-9,
                "rollup 路径必须与旧 SQL 一致：{old_avg} vs {rolled_avg}"
            );
            assert!(
                rolled_dur < Duration::from_millis(100),
                "200 台 debug 下概览 server_counts 必须 < 100ms：{rolled_dur:?}"
            );
            assert!(
                rolled_dur < old_dur,
                "rollup 必须快于旧 SQL：old={old_dur:?} rollup={rolled_dur:?}"
            );

            drop(db);
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
            }
        }

        #[tokio::test]
        async fn empty_database_returns_zeroes_and_empty_lists_without_panicking() {
            let pool = setup().await;
            let snapshot = super::snapshot(&pool, at("2026-11-15T12:00:00+08:00"), 7)
                .await
                .unwrap();
            assert_eq!(
                snapshot.kpi,
                Kpi {
                    servers_online: 0,
                    servers_total: 0,
                    nodes: 0,
                    traffic_today: 0,
                    traffic_month: 0,
                    uptime_24h: 0.0,
                }
            );
            assert_eq!(snapshot.series.len(), 7);
            assert!(snapshot
                .series
                .iter()
                .all(|point| point.uplink == 0 && point.downlink == 0));
            assert!(snapshot.protocols.is_empty());
            assert!(snapshot.protocol_series.is_empty());
            assert!(snapshot.top.is_empty());
            assert!(snapshot.top_users.is_empty());
            assert_eq!(snapshot.chains, ChainRow::default());
        }

        #[tokio::test]
        async fn kpi_traffic_uses_weighted_and_month_bounds() {
            let pool = setup().await;
            let (server, _) = super::super::servers::create(&pool, "hk-1", "10.0.0.1", "external")
                .await
                .unwrap();
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);
            seed(&pool, &today, &server.id, "alice@x", (10, 20, 300)).await;
            seed(&pool, "2026-11-01", &server.id, "alice@x", (1, 1, 50)).await;
            seed(&pool, "2026-10-31", &server.id, "alice@x", (2, 2, 70)).await;

            let snapshot = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(snapshot.kpi.traffic_today, 300, "today 用 weighted");
            assert_eq!(
                snapshot.kpi.traffic_month, 350,
                "month 覆盖 11-01..11-15，不含 10-31"
            );
        }

        // ---- 服务器筛选（`?server_ids=`） ----
        //
        // 语义见 `docs/OVERVIEW-SERVER-FILTER.md`：服务器/流量相关字段只统计
        // 选中服务器；`global` 与 `chains` 是全局口径，不随筛选变化。

        async fn create_package(pool: &SqlitePool, name: &str) -> crate::models::Package {
            super::super::packages::create(
                pool,
                super::super::packages::NewPackage {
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

        async fn bind_package(pool: &SqlitePool, user_id: &str, package: &crate::models::Package) {
            super::super::user_packages::create(
                pool,
                user_id,
                super::super::user_packages::NewUserPackage {
                    package_id: package.id.clone(),
                    quota_override: None,
                    expires_at: None,
                    reset_day: None,
                },
                package,
            )
            .await
            .unwrap();
        }

        #[test]
        fn server_filter_normalizes_and_deduplicates_ids() {
            let filter = ServerFilter::new(vec!["b".into(), "a".into(), "b".into()]);
            assert_eq!(filter.ids(), ["a", "b"]);
            assert_eq!(filter.len(), 2);
            assert!(!filter.is_empty());
            assert!(ServerFilter::default().is_empty());
        }

        /// 按服务器筛选：服务器相关与流量相关字段只统计选中服务器；
        /// 用户/套餐这些全局计数不受影响。
        #[tokio::test]
        async fn server_filter_scopes_server_and_traffic_but_not_global_counts() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            let (hk, _) = super::super::servers::create(&pool, "hk", "10.0.0.1", "external")
                .await
                .unwrap();
            let (jp, _) = super::super::servers::create(&pool, "jp", "10.0.0.2", "external")
                .await
                .unwrap();
            add_node(&pool, &hk.id, "hk-vless", "vless").await;
            add_node(&pool, &hk.id, "hk-trojan", "trojan").await;
            add_node(&pool, &jp.id, "jp-vless", "vless").await;

            let alice = add_user(&pool, "alice").await;
            let bob = add_user(&pool, "bob").await;
            let hk_package = create_package(&pool, "香港套餐").await;
            let jp_package = create_package(&pool, "日本套餐").await;
            bind_package(&pool, &alice, &hk_package).await;
            bind_package(&pool, &bob, &jp_package).await;

            // 两台各 100（原始上下行合计），weighted 同值。
            seed(&pool, &today, &hk.id, &alice, (40, 60, 100)).await;
            seed_node(&pool, &today, &hk.id, "hk-vless", &alice, (40, 60, 100)).await;
            seed(&pool, &today, &jp.id, &bob, (40, 60, 100)).await;
            seed_node(&pool, &today, &jp.id, "jp-vless", &bob, (40, 60, 100)).await;

            super::super::servers::mark_online(&pool, &hk.id)
                .await
                .unwrap();
            super::super::servers::mark_online(&pool, &jp.id)
                .await
                .unwrap();
            super::super::server_samples::record_round(&pool, now - 300)
                .await
                .unwrap();
            super::super::servers::mark_offline(&pool, &jp.id)
                .await
                .unwrap();
            super::super::server_samples::record_round(&pool, now)
                .await
                .unwrap();

            let all = super::snapshot(&pool, now, 7).await.unwrap();
            assert_eq!(all.kpi.traffic_today, 200);
            assert_eq!(all.kpi.nodes, 3);
            assert_eq!(all.kpi.uptime_24h, 0.75, "香港 1.0、日本 0.5");
            assert_eq!(all.global.users_total, 2, "alice + bob");
            assert_eq!(all.global.package_instances, 2);
            assert_eq!(all.global.package_templates, 2);

            let filter = ServerFilter::new(vec![hk.id.clone()]);
            let hk_view = super::snapshot_filtered(&pool, now, 7, Some(&filter))
                .await
                .unwrap();

            // 服务器相关：只算香港。
            assert_eq!(hk_view.kpi.servers_total, 1);
            assert_eq!(hk_view.kpi.servers_online, 1);
            assert_eq!(hk_view.kpi.nodes, 2);
            assert_eq!(hk_view.kpi.uptime_24h, 1.0);
            assert_eq!(hk_view.top.len(), 1);
            assert_eq!(hk_view.top[0].server_id, hk.id);
            assert_eq!(hk_view.top[0].traffic_7d, 100);

            // 流量相关：今日/本月/趋势/协议/四张 Top 卡都只算香港的 100。
            assert_eq!(hk_view.kpi.traffic_today, 100);
            assert_eq!(hk_view.kpi.traffic_month, 100);
            let last = hk_view.series.last().unwrap();
            assert_eq!((last.uplink, last.downlink), (40, 60));
            let protocols: Vec<(&str, i64, i64)> = hk_view
                .protocols
                .iter()
                .map(|row| (row.protocol.as_str(), row.nodes, row.traffic_7d))
                .collect();
            assert_eq!(protocols, vec![("vless", 1, 100), ("trojan", 1, 0)]);
            assert_eq!(hk_view.top_users.len(), 1);
            assert_eq!(hk_view.top_users[0].username, "alice");
            assert_eq!(hk_view.top_users[0].traffic_7d, 100);
            assert_eq!(hk_view.top_nodes.len(), 1);
            assert_eq!(hk_view.top_nodes[0].name, "hk-vless");
            assert_eq!(hk_view.package_split.len(), 1);
            assert_eq!(hk_view.package_split[0].name, "香港套餐");
            assert_eq!(hk_view.package_split[0].traffic_7d, 100);

            // 全局：用户/套餐计数与链路健康完全不变。
            assert_eq!(hk_view.global, all.global);
            assert_eq!(hk_view.chains, all.chains);

            // 多台：两台都选中 → 数字回到全站。
            let both = ServerFilter::new(vec![hk.id.clone(), jp.id.clone()]);
            let both_view = super::snapshot_filtered(&pool, now, 7, Some(&both))
                .await
                .unwrap();
            assert_eq!(both_view.kpi.traffic_today, 200);
            assert_eq!(both_view.kpi.servers_total, 2);
            assert_eq!(both_view.kpi.nodes, 3);
            assert_eq!(both_view.top.len(), 2);
            assert_eq!(both_view.top_users.len(), 2);
        }

        /// 筛选到空集：空结果 + 全 0，不是「回落到全站」。
        #[tokio::test]
        async fn empty_server_filter_returns_empty_result_but_keeps_global_counts() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let today = crate::time::business_date(now);

            let (hk, _) = super::super::servers::create(&pool, "hk", "10.0.0.1", "external")
                .await
                .unwrap();
            let alice = add_user(&pool, "alice").await;
            let package = create_package(&pool, "月卡").await;
            bind_package(&pool, &alice, &package).await;
            seed(&pool, &today, &hk.id, &alice, (40, 60, 100)).await;

            let all = super::snapshot(&pool, now, 7).await.unwrap();
            let empty = super::snapshot_filtered(&pool, now, 7, Some(&ServerFilter::default()))
                .await
                .unwrap();

            assert_eq!(empty.kpi.servers_total, 0);
            assert_eq!(empty.kpi.servers_online, 0);
            assert_eq!(empty.kpi.nodes, 0);
            assert_eq!(empty.kpi.traffic_today, 0);
            assert_eq!(empty.kpi.traffic_month, 0);
            assert_eq!(empty.kpi.uptime_24h, 0.0);
            assert_eq!(empty.series.len(), 7, "日期仍然补齐，值为 0");
            assert!(empty
                .series
                .iter()
                .all(|point| point.uplink == 0 && point.downlink == 0));
            assert!(empty.protocols.is_empty());
            assert!(empty.protocol_series.is_empty());
            assert!(empty.top.is_empty());
            assert!(empty.top_users.is_empty());
            assert!(empty.top_nodes.is_empty());
            assert!(empty.package_split.is_empty());

            // 全局项与链路健康不受筛选影响。
            assert_eq!(empty.global, all.global);
            assert_eq!(empty.global.users_total, 1, "alice");
            assert_eq!(empty.global.package_instances, 1);
            assert_eq!(empty.global.package_templates, 1);
            assert_eq!(empty.chains, all.chains);
        }

        /// 只有一台服务器时，「筛选到这台」必须与「不筛选」逐字段一致——
        /// 包括历史 `user@tag` 行的兜底归因与已删节点的 `unknown` 归属，
        /// 这是「汇总表路径」与「原始账本路径」口径对齐的回归测试。
        #[tokio::test]
        async fn filtering_to_the_only_server_matches_the_unfiltered_snapshot() {
            let pool = setup().await;
            let now = at("2026-11-15T12:00:00+08:00");
            let (hk, _) = super::super::servers::create(&pool, "hk", "10.0.0.1", "external")
                .await
                .unwrap();
            add_node(&pool, &hk.id, "hk-vless", "vless").await;
            add_node(&pool, &hk.id, "hk-trojan", "trojan").await;
            let alice = add_user(&pool, "alice").await;

            // 现代数据：subject 是 user_id + 节点切片。
            seed(&pool, "2026-11-15", &hk.id, &alice, (100, 0, 100)).await;
            seed_node(
                &pool,
                "2026-11-15",
                &hk.id,
                "hk-vless",
                &alice,
                (100, 0, 100),
            )
            .await;
            seed(&pool, "2026-11-14", &hk.id, &alice, (0, 7, 7)).await;
            seed_node(&pool, "2026-11-14", &hk.id, "hk-trojan", &alice, (0, 7, 7)).await;
            // 历史兜底：只有 traffic_daily，subject 带 @，没有节点切片。
            seed(&pool, "2026-11-13", &hk.id, "bob@hk-vless", (0, 3, 3)).await;
            // 归因失败路径：原始 email 与 user_id='' 的节点切片同时存在，只算一次。
            seed(&pool, "2026-11-12", &hk.id, "carol@hk-vless", (0, 11, 11)).await;
            seed_node(&pool, "2026-11-12", &hk.id, "hk-vless", "", (0, 11, 11)).await;
            // 已删除节点（tag 不在 nodes 里）：归到 unknown。
            seed(&pool, "2026-11-11", &hk.id, "dave@gone", (0, 5, 5)).await;

            let all = super::snapshot(&pool, now, 7).await.unwrap();
            let filter = ServerFilter::new(vec![hk.id.clone()]);
            let scoped = super::snapshot_filtered(&pool, now, 7, Some(&filter))
                .await
                .unwrap();
            assert_eq!(scoped, all, "唯一服务器的筛选结果必须与全站一致");
        }
    }
}

/// 审计日志：所有管理端写操作的留痕。表在 `0001_init.sql` 里就已存在。
/// 备份/恢复的只读查询与一致性快照。
pub mod backup {
    use super::*;

    /// `VACUUM INTO` 生成独立、一致的单文件快照。
    ///
    /// 目标由调用方保证不存在；这里不用字符串拼接，路径走参数绑定。
    pub async fn vacuum_into(pool: &SqlitePool, target: &str) -> anyhow::Result<()> {
        sqlx::query("VACUUM INTO ?")
            .bind(target)
            .execute(pool)
            .await?;
        Ok(())
    }

    pub async fn table_exists(pool: &SqlitePool, name: &str) -> anyhow::Result<bool> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .bind(name)
        .fetch_one(pool)
        .await?;
        Ok(count > 0)
    }

    /// `PRAGMA quick_check`：逐页读取并检查页结构 / 行格式，但跳过索引与表内容的交叉校验。
    ///
    /// 返回 SQLite 的检查结果行；正常库返回单行 `ok`，损坏时返回若干可读问题描述。
    /// 用 `quick_check` 而不是 `integrity_check`：前者同样能发现截断与页级损坏，
    /// 而恢复前的目标是「能打开、读完不炸」，不需要为索引一致性多花数倍时间。
    pub async fn quick_check(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
        Ok(sqlx::query_scalar("PRAGMA quick_check")
            .fetch_all(pool)
            .await?)
    }

    /// 把日志模式切回回滚日志（DELETE），并确认切换成功。
    ///
    /// 恢复应用前会短暂写一次待恢复文件（提升 `config_version`）；如果它仍处于
    /// WAL 模式，换库时只 rename 主文件会把 `-wal` / `-shm` 丢在原文件名上，
    /// 恢复后的库就少了最后那次提交。切到 DELETE 后提交直接落在主文件里。
    pub async fn use_rollback_journal(pool: &SqlitePool) -> anyhow::Result<()> {
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode = DELETE")
            .fetch_one(pool)
            .await?;
        if !mode.eq_ignore_ascii_case("delete") {
            anyhow::bail!("切换回滚日志模式失败（当前 {mode}）");
        }
        Ok(())
    }

    /// 备份里最高的迁移版本；表为空时返回 `None`。
    pub async fn max_migration_version(pool: &SqlitePool) -> anyhow::Result<Option<i64>> {
        Ok(
            sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations")
                .fetch_one(pool)
                .await?,
        )
    }

    /// 数据库的逻辑大小（字节）= `page_count * page_size`。
    ///
    /// WAL 模式下主库文件可能停在 4 KB，已提交的数据还在 `-wal` 里；而
    /// `PRAGMA page_count` 返回的是**当前连接可见的页数**（含 WAL 中已提交、
    /// 尚未 checkpoint 的页），所以它才是「真实数据量」，与 `VACUUM INTO`
    /// 快照的大小同一量级。
    ///
    /// 不用「主库 + `-wal` 文件大小」：WAL 会保留同一页的多个版本，直到
    /// checkpoint 才回收，删数据后还会虚高，不能当作数据量展示。
    pub async fn database_bytes(pool: &SqlitePool) -> anyhow::Result<u64> {
        let page_count: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(pool)
            .await?;
        let page_size: i64 = sqlx::query_scalar("PRAGMA page_size")
            .fetch_one(pool)
            .await?;
        Ok(u64::try_from(page_count).unwrap_or(0) * u64::try_from(page_size).unwrap_or(0))
    }
}

pub mod audit {
    use serde_json::Value;

    use super::*;
    use crate::models::{AuditEntry, AuditRow};

    /// 稳定翻页游标：排序键是 `(created_at, id)`，同一秒有多条记录时靠 id 决胜负。
    ///
    /// `id = None` 表示调用方只给了时间戳；此时按「不晚于该秒」翻页，
    /// 不会漏掉同一秒里的其它记录。
    #[derive(Debug, Clone)]
    pub struct Cursor {
        pub created_at: i64,
        pub id: Option<String>,
    }

    /// 审计列表筛选条件；全部为空时等价于旧的「取最新 N 条」。
    #[derive(Debug, Default, Clone)]
    pub struct Filter {
        /// 动作前缀；多个前缀之间是 OR（前端的「系统」分类覆盖好几类动作）。
        pub action_prefixes: Vec<String>,
        /// 操作者用户名子串。
        pub actor: Option<String>,
        /// 目标 id / 固定名字串。
        pub target: Option<String>,
    }

    pub struct Page {
        pub items: Vec<AuditEntry>,
        /// 下一页游标；`None` 表示已经翻到底。
        pub next_before: Option<String>,
    }

    /// 写一条审计记录。
    ///
    /// 调用方负责把这里的失败降级成日志：审计是旁路，**不能**回滚或阻断主操作。
    /// `target` 是被操作对象的 id（设置类操作用固定名，如 `settings`）。
    ///
    /// **id 必须用 UUID v7，不要改回 v4。** `created_at` 只到秒，同秒多条记录谁先谁后
    /// 完全由第二个排序键 `id` 决定：v7 的字符串字典序 = 创建顺序，所以
    /// `ORDER BY created_at DESC, id DESC` 在同一秒内也能稳定地「新记录在前」，
    /// 旧的 `rowid DESC` 行为因此不变；而 v4 是随机的，同秒顺序会变成随机结果——
    /// 既让 `(created_at, id)` 游标翻页的顺序看起来忽上忽下，也会让
    /// 「连续写三条、最新一条排最前」的既有测试间歇性失败。
    ///
    /// 历史遗留的 v4 记录不受影响：跨秒顺序由 `created_at` 决定，只有「同一秒内
    /// 新旧记录混排」这个边界会呈现任意顺序，属于已定型的历史数据。
    pub async fn record(
        pool: &SqlitePool,
        actor_id: Option<&str>,
        action: &str,
        target: Option<&str>,
        detail: &Value,
    ) -> anyhow::Result<()> {
        let mut conn = pool.acquire().await?;
        record_in(&mut conn, actor_id, action, target, detail).await
    }

    /// [`record`] 的事务内版本。
    ///
    /// 与 [`record`] 不同：错误**向上传播**。设置保存这类要求「有变更就有审计」
    /// 的调用方把审计和主写入放进同一个事务，审计写失败时主写入一起回滚；
    /// 旁路审计请继续使用会忽略失败的薄封装。
    pub async fn record_in(
        conn: &mut sqlx::SqliteConnection,
        actor_id: Option<&str>,
        action: &str,
        target: Option<&str>,
        detail: &Value,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO audit_log (id, actor_id, action, target, detail, created_at)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::now_v7().to_string())
        .bind(actor_id)
        .bind(action)
        .bind(target)
        .bind(detail.to_string())
        .bind(now())
        .execute(&mut *conn)
        .await?;
        Ok(())
    }

    /// LIKE 模式里的 `%` / `_` / `\` 必须转义，否则用户搜 `%` 会命中全部记录。
    fn escape_like(raw: &str) -> String {
        let mut escaped = String::with_capacity(raw.len() + 4);
        for ch in raw.chars() {
            if matches!(ch, '\\' | '%' | '_') {
                escaped.push('\\');
            }
            escaped.push(ch);
        }
        escaped
    }

    fn contains_pattern(raw: &str) -> String {
        format!("%{}%", escape_like(raw))
    }

    fn prefix_pattern(raw: &str) -> String {
        format!("{}%", escape_like(raw))
    }

    /// 按 `(created_at, id)` 倒序翻页，最多返回 `limit` 条。
    ///
    /// 排序键唯一，所以翻页不重不漏；历史 v4 记录在同一秒内的相对顺序是任意的，
    /// 但 `(created_at, id)` 仍然是确定的全序，翻页依旧稳定。
    ///
    /// `limit` 由调用方夹在 1..=500；这里多取一条用来判断「还有没有下一页」，
    /// 而不是让前端在最后一页多发一次空请求。
    pub async fn page(
        pool: &SqlitePool,
        filter: &Filter,
        cursor: Option<&Cursor>,
        limit: i64,
    ) -> anyhow::Result<Page> {
        let limit = limit.clamp(1, 500);
        let action_patterns: Vec<String> = filter
            .action_prefixes
            .iter()
            .map(|prefix| prefix.trim())
            .filter(|prefix| !prefix.is_empty())
            .map(prefix_pattern)
            .collect();
        let actor_pattern = filter
            .actor
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(contains_pattern);
        let target_pattern = filter
            .target
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(contains_pattern);

        // SQL 片段都是静态字符串，筛选值一律走绑定参数。
        let mut sql = String::from(
            "SELECT a.id, a.actor_id, u.username AS actor_name, a.action, a.target,
                    a.detail, a.created_at
             FROM audit_log a
             LEFT JOIN users u ON u.id = a.actor_id
             WHERE 1 = 1",
        );
        if !action_patterns.is_empty() {
            sql.push_str(" AND (");
            for index in 0..action_patterns.len() {
                if index > 0 {
                    sql.push_str(" OR ");
                }
                sql.push_str("a.action LIKE ? ESCAPE '\\'");
            }
            sql.push(')');
        }
        if actor_pattern.is_some() {
            sql.push_str(" AND u.username LIKE ? ESCAPE '\\'");
        }
        if target_pattern.is_some() {
            sql.push_str(" AND a.target LIKE ? ESCAPE '\\'");
        }
        match cursor {
            Some(Cursor { id: Some(_), .. }) => {
                sql.push_str(" AND (a.created_at, a.id) < (?, ?)");
            }
            Some(_) => sql.push_str(" AND a.created_at <= ?"),
            None => {}
        }
        sql.push_str(" ORDER BY a.created_at DESC, a.id DESC LIMIT ?");

        let mut query = sqlx::query_as::<_, AuditRow>(&sql);
        for pattern in &action_patterns {
            query = query.bind(pattern);
        }
        if let Some(pattern) = &actor_pattern {
            query = query.bind(pattern);
        }
        if let Some(pattern) = &target_pattern {
            query = query.bind(pattern);
        }
        if let Some(cursor) = cursor {
            query = query.bind(cursor.created_at);
            if let Some(id) = &cursor.id {
                query = query.bind(id);
            }
        }
        let mut rows = query.bind(limit + 1).fetch_all(pool).await?;

        let has_more = rows.len() as i64 > limit;
        if has_more {
            rows.truncate(limit as usize);
        }
        let next_before = if has_more {
            rows.last().map(|row| row.id.clone())
        } else {
            None
        };
        Ok(Page {
            items: rows.into_iter().map(AuditEntry::from).collect(),
            next_before,
        })
    }

    /// 游标只给 id 时，用一次主键查询还原它的 `created_at`。
    pub async fn find_created_at(pool: &SqlitePool, id: &str) -> anyhow::Result<Option<i64>> {
        Ok(
            sqlx::query_scalar("SELECT created_at FROM audit_log WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?,
        )
    }

    /// 旧的「取最新 `limit` 条」入口，保持给既有调用方使用。
    pub async fn list(pool: &SqlitePool, limit: i64) -> anyhow::Result<Vec<AuditEntry>> {
        Ok(page(pool, &Filter::default(), None, limit).await?.items)
    }

    /// 用户端「最近登录」：只取本人成功登录的审计行，最新在前。
    ///
    /// IP / UA 存在 `detail` JSON 里；这里解析成结构化字段返回，前端不需要
    /// 二次 parse。筛选条件固定为 `actor_id = 本人 AND action = 'auth.login'`，
    /// 不接受任何身份参数。
    pub async fn recent_logins(
        pool: &SqlitePool,
        user_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<LoginRecord>> {
        let limit = limit.clamp(1, 50);
        let rows = sqlx::query_as::<_, (String, Option<String>, i64)>(
            "SELECT id, detail, created_at FROM audit_log
             WHERE actor_id = ? AND action = 'auth.login'
             ORDER BY created_at DESC, id DESC LIMIT ?",
        )
        .bind(user_id)
        .bind(limit)
        .fetch_all(pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|(id, detail, created_at)| {
                let detail = detail
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .unwrap_or(Value::Null);
                let field =
                    |name: &str| detail.get(name).and_then(Value::as_str).map(str::to_string);
                LoginRecord {
                    id,
                    ip: field("ip"),
                    user_agent: field("user_agent"),
                    created_at,
                }
            })
            .collect())
    }
}

/// 更新检测结果：单行表 `update_check`（id = 1）。
///
/// 只存「上一次检测」这一份快照；失败时保留 `latest_version` / `release_url` /
/// `released_at`，界面上的「最新版本」不会因为一次网络抖动变空。
pub mod updates {
    use super::*;

    /// `update_check` 的一行；没有记录时返回全默认值（等价于「从未检测」）。
    #[derive(Debug, Clone, Default, PartialEq, Eq, sqlx::FromRow)]
    pub struct UpdateCheck {
        /// 最近一次成功解析到的版本号（不含 `v` 前缀）；空串 = 从未成功。
        pub latest_version: String,
        pub release_url: String,
        pub released_at: Option<i64>,
        /// 最近一次检测时间（成功或失败都会写）。
        pub checked_at: Option<i64>,
        /// 最近一次失败的中英双语原因；空串 = 最近一次成功。
        pub error: String,
        /// 已经通过告警渠道通知过的版本；空串 = 还没通知过。
        pub notified_version: String,
    }

    /// 某个 Agent 版本的服务器台数。
    #[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
    pub struct AgentVersionCount {
        pub version: String,
        pub count: i64,
    }

    /// 读取当前快照；表里没有行时返回默认值，不报错。
    pub async fn load(pool: &SqlitePool) -> anyhow::Result<UpdateCheck> {
        let row = sqlx::query_as::<_, UpdateCheck>(
            "SELECT latest_version, release_url, released_at, checked_at, error, notified_version
             FROM update_check WHERE id = 1",
        )
        .fetch_optional(pool)
        .await?;
        Ok(row.unwrap_or_default())
    }

    /// 写入一次成功检测；`notified_version` 保持原值，避免同一版本重复通知。
    pub async fn save_success(
        pool: &SqlitePool,
        version: &str,
        release_url: &str,
        released_at: Option<i64>,
        checked_at: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO update_check
                 (id, latest_version, release_url, released_at, checked_at, error, notified_version, updated_at)
             VALUES (1, ?, ?, ?, ?, '', '', ?)
             ON CONFLICT(id) DO UPDATE SET
                 latest_version = excluded.latest_version,
                 release_url = excluded.release_url,
                 released_at = excluded.released_at,
                 checked_at = excluded.checked_at,
                 error = '',
                 updated_at = excluded.updated_at",
        )
        .bind(version)
        .bind(release_url)
        .bind(released_at)
        .bind(checked_at)
        .bind(checked_at)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 写入一次失败检测：只更新 `checked_at` / `error`，成功值原样保留。
    pub async fn save_failure(
        pool: &SqlitePool,
        error: &str,
        checked_at: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO update_check (id, checked_at, error, updated_at)
             VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 checked_at = excluded.checked_at,
                 error = excluded.error,
                 updated_at = excluded.updated_at",
        )
        .bind(checked_at)
        .bind(error)
        .bind(checked_at)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 记下已经通知过的版本；下一轮同样的版本不再发送。
    pub async fn mark_notified(pool: &SqlitePool, version: &str, at: i64) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO update_check (id, notified_version, updated_at) VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 notified_version = excluded.notified_version,
                 updated_at = excluded.updated_at",
        )
        .bind(version)
        .bind(at)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 心跳上报的 Agent 版本分布；空版本与从未上报的服务器不计入。
    ///
    /// 排序：台数降序、版本号降序（版本号按数字段比较，`0.11.10 > 0.11.9`）。
    pub async fn agent_versions(pool: &SqlitePool) -> anyhow::Result<Vec<AgentVersionCount>> {
        let mut rows = sqlx::query_as::<_, AgentVersionCount>(
            "SELECT agent_version AS version, COUNT(*) AS count
             FROM servers
             WHERE agent_version IS NOT NULL AND TRIM(agent_version) <> ''
             GROUP BY agent_version",
        )
        .fetch_all(pool)
        .await?;
        rows.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| crate::updates::compare_versions(&b.version, &a.version).cmp(&0))
        });
        Ok(rows)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        use crate::Db;

        async fn setup() -> SqlitePool {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            db.pool
        }

        #[tokio::test]
        async fn failure_keeps_the_last_success_values() {
            let pool = setup().await;
            assert_eq!(load(&pool).await.unwrap(), UpdateCheck::default());

            save_success(
                &pool,
                "0.12.0",
                "https://example.test/v0.12.0",
                Some(100),
                1_000,
            )
            .await
            .unwrap();
            save_failure(&pool, "网络失败 / network failed", 2_000)
                .await
                .unwrap();

            let check = load(&pool).await.unwrap();
            assert_eq!(check.latest_version, "0.12.0", "失败不能清掉上次成功值");
            assert_eq!(check.release_url, "https://example.test/v0.12.0");
            assert_eq!(check.released_at, Some(100));
            assert_eq!(check.checked_at, Some(2_000), "失败也必须更新检测时间");
            assert_eq!(check.error, "网络失败 / network failed");
        }

        #[tokio::test]
        async fn success_clears_the_error_but_keeps_notified_version() {
            let pool = setup().await;
            save_success(&pool, "0.12.0", "u", None, 1_000)
                .await
                .unwrap();
            mark_notified(&pool, "0.12.0", 1_000).await.unwrap();
            save_failure(&pool, "boom / boom", 1_100).await.unwrap();
            save_success(&pool, "0.13.0", "u2", None, 1_200)
                .await
                .unwrap();

            let check = load(&pool).await.unwrap();
            assert_eq!(check.latest_version, "0.13.0");
            assert_eq!(check.error, "", "成功检测必须清掉上一次的错误");
            assert_eq!(
                check.notified_version, "0.12.0",
                "成功检测不能重置通知记录，否则会重复发"
            );
        }

        #[tokio::test]
        async fn agent_versions_group_heartbeat_values() {
            let pool = setup().await;
            for (name, version) in [
                ("a", Some("0.11.3")),
                ("b", Some("0.11.3")),
                ("c", Some("0.11.9")),
                ("d", Some("0.11.10")),
                ("e", None),
                ("f", Some("  ")),
            ] {
                let (server, _token) =
                    super::super::servers::create(&pool, name, "10.0.0.1", "external")
                        .await
                        .unwrap();
                if let Some(version) = version {
                    super::super::servers::update_health(
                        &pool,
                        &server.id,
                        version,
                        &super::super::servers::HealthSnapshot::default(),
                    )
                    .await
                    .unwrap();
                }
            }

            let rows = agent_versions(&pool).await.unwrap();
            assert_eq!(
                rows,
                vec![
                    AgentVersionCount {
                        version: "0.11.3".into(),
                        count: 2
                    },
                    AgentVersionCount {
                        version: "0.11.10".into(),
                        count: 1
                    },
                    AgentVersionCount {
                        version: "0.11.9".into(),
                        count: 1
                    },
                ],
                "空版本不计入；台数降序后按版本号数字段降序"
            );
        }
    }
}
/// 面向用户的 Telegram 绑定、一次性绑定码、通知 outbox 与偏好。
///
/// 所有 SQL 都留在这里；master 只负责 HTTP / bot 长轮询 / 重试节奏。
/// 绑定表 `user_id` 是主键、`chat_id` 唯一：重复绑定覆盖旧 chat，同一个 chat
/// 被换绑时旧账号的绑定行会被删掉（由 [`bind`] 在一个写事务里完成）。
pub mod user_telegram {
    use super::*;

    /// 一条用户绑定。`chat_id` 只允许在 bot worker / 用户自己的 API 里使用，
    /// 管理端接口不得回显明文（用 [`crate::user_telegram::mask_chat_id`]）。
    #[derive(Debug, Clone, sqlx::FromRow, PartialEq, Eq)]
    pub struct Binding {
        pub user_id: String,
        pub chat_id: String,
        pub username: Option<String>,
        pub locale: String,
        pub bound_at: i64,
    }

    /// 一次绑定码消费的结果：归属用户 + 面板请求时指定的语言（NULL = 自动）。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ConsumedCode {
        pub user_id: String,
        pub locale: Option<String>,
    }

    /// 一条待发送通知。
    #[derive(Debug, Clone, sqlx::FromRow, PartialEq, Eq)]
    pub struct OutboxRow {
        pub id: String,
        pub user_id: String,
        pub kind: String,
        pub payload_json: String,
        pub dedupe_key: String,
        pub status: String,
        pub attempts: i64,
        pub next_attempt_at: i64,
        pub created_at: i64,
        pub sent_at: Option<i64>,
    }

    /// 写入一次性绑定码。顺带清掉所有已过期 code，避免表随请求次数增长。
    pub async fn create_bind_code(
        pool: &SqlitePool,
        code: &str,
        user_id: &str,
        locale: Option<&str>,
        created_at: i64,
        expires_at: i64,
    ) -> anyhow::Result<()> {
        let mut tx = WriteTx::begin(pool).await?;
        sqlx::query("DELETE FROM telegram_bind_codes WHERE expires_at <= ?")
            .bind(created_at)
            .execute(tx.conn())
            .await?;
        sqlx::query(
            "INSERT INTO telegram_bind_codes (code, user_id, locale, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(code)
        .bind(user_id)
        .bind(locale)
        .bind(created_at)
        .bind(expires_at)
        .execute(tx.conn())
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// 消费绑定码：删除并返回归属用户；不存在 / 已过期 / 已用过都返回 `None`。
    ///
    /// `DELETE ... RETURNING` 是单条原子语句，两个请求同时提交同一 code 时
    /// 最多一个能拿到行。
    pub async fn consume_bind_code(
        pool: &SqlitePool,
        code: &str,
        now: i64,
    ) -> anyhow::Result<Option<ConsumedCode>> {
        let row = sqlx::query_as::<_, (String, Option<String>)>(
            "DELETE FROM telegram_bind_codes
             WHERE code = ? AND expires_at > ?
             RETURNING user_id, locale",
        )
        .bind(code)
        .bind(now)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(|(user_id, locale)| ConsumedCode { user_id, locale }))
    }

    /// 绑定 chat；同一用户重复绑定会覆盖旧 chat，同一个 chat 被换绑时旧账号失效。
    pub async fn bind(
        pool: &SqlitePool,
        user_id: &str,
        chat_id: &str,
        username: Option<&str>,
        locale: &str,
        at: i64,
    ) -> anyhow::Result<()> {
        let mut tx = WriteTx::begin(pool).await?;
        sqlx::query("DELETE FROM user_telegram_bindings WHERE chat_id = ? AND user_id <> ?")
            .bind(chat_id)
            .bind(user_id)
            .execute(tx.conn())
            .await?;
        sqlx::query(
            "INSERT INTO user_telegram_bindings (user_id, chat_id, username, locale, bound_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
                 chat_id = excluded.chat_id,
                 username = excluded.username,
                 locale = excluded.locale,
                 bound_at = excluded.bound_at",
        )
        .bind(user_id)
        .bind(chat_id)
        .bind(username)
        .bind(locale)
        .bind(at)
        .execute(tx.conn())
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn unbind(pool: &SqlitePool, user_id: &str) -> anyhow::Result<bool> {
        let result = sqlx::query("DELETE FROM user_telegram_bindings WHERE user_id = ?")
            .bind(user_id)
            .execute(pool)
            .await?;
        Ok(result.rows_affected() == 1)
    }

    /// 按 chat 解绑（`/stop`）；返回被解绑的用户 id。
    pub async fn unbind_by_chat(
        pool: &SqlitePool,
        chat_id: &str,
    ) -> anyhow::Result<Option<String>> {
        let row = sqlx::query_as::<_, (String,)>(
            "DELETE FROM user_telegram_bindings WHERE chat_id = ? RETURNING user_id",
        )
        .bind(chat_id)
        .fetch_optional(pool)
        .await?;
        Ok(row.map(|(user_id,)| user_id))
    }

    pub async fn binding(pool: &SqlitePool, user_id: &str) -> anyhow::Result<Option<Binding>> {
        Ok(sqlx::query_as::<_, Binding>(
            "SELECT user_id, chat_id, username, locale, bound_at
             FROM user_telegram_bindings WHERE user_id = ?",
        )
        .bind(user_id)
        .fetch_optional(pool)
        .await?)
    }

    pub async fn binding_by_chat(
        pool: &SqlitePool,
        chat_id: &str,
    ) -> anyhow::Result<Option<Binding>> {
        Ok(sqlx::query_as::<_, Binding>(
            "SELECT user_id, chat_id, username, locale, bound_at
             FROM user_telegram_bindings WHERE chat_id = ?",
        )
        .bind(chat_id)
        .fetch_optional(pool)
        .await?)
    }

    /// 该用户显式保存过的偏好（只含落过行的 kind）。
    pub async fn pref_rows(
        pool: &SqlitePool,
        user_id: &str,
    ) -> anyhow::Result<Vec<(String, bool)>> {
        let rows = sqlx::query_as::<_, (String, i64)>(
            "SELECT kind, enabled FROM user_notification_prefs WHERE user_id = ? ORDER BY kind",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(kind, enabled)| (kind, enabled != 0))
            .collect())
    }

    /// 单个 kind 的生效开关：没有落行时用 `default_enabled`。
    pub async fn pref_enabled(
        pool: &SqlitePool,
        user_id: &str,
        kind: &str,
        default_enabled: bool,
    ) -> anyhow::Result<bool> {
        let value: Option<i64> = sqlx::query_scalar(
            "SELECT enabled FROM user_notification_prefs WHERE user_id = ? AND kind = ?",
        )
        .bind(user_id)
        .bind(kind)
        .fetch_optional(pool)
        .await?;
        Ok(value.map(|enabled| enabled != 0).unwrap_or(default_enabled))
    }

    pub async fn set_pref(
        pool: &SqlitePool,
        user_id: &str,
        kind: &str,
        enabled: bool,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO user_notification_prefs (user_id, kind, enabled)
             VALUES (?, ?, ?)
             ON CONFLICT(user_id, kind) DO UPDATE SET enabled = excluded.enabled",
        )
        .bind(user_id)
        .bind(kind)
        .bind(i64::from(enabled))
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 入队一条通知；返回是否真的插入了新行。
    ///
    /// 前置条件：
    /// * 用户已绑定 chat——未绑定就没有投递目标，不占用 outbox；
    /// * `dedupe_key` 未出现过（唯一索引 + `INSERT OR IGNORE`）。
    ///
    /// **偏好不在这里判断**：泄露预警这类默认关闭的事件也需要先入队，由 outbox
    /// worker 在发送时读取偏好；关闭时置 `sent`（不发送），避免用户开启后补发
    /// 陈旧的「可能泄露」提醒。发送失败不影响调用方：这里只写库。
    pub async fn enqueue_for_bound_user(
        pool: &SqlitePool,
        user_id: &str,
        kind: &str,
        dedupe_key: &str,
        payload_json: &str,
        at: i64,
    ) -> anyhow::Result<bool> {
        let id = Uuid::now_v7().to_string();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO notification_outbox
                 (id, user_id, kind, payload_json, dedupe_key, status, attempts,
                  next_attempt_at, created_at, sent_at)
             SELECT ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL
             WHERE EXISTS (SELECT 1 FROM user_telegram_bindings WHERE user_id = ?)",
        )
        .bind(&id)
        .bind(user_id)
        .bind(kind)
        .bind(payload_json)
        .bind(dedupe_key)
        .bind(at)
        .bind(at)
        .bind(user_id)
        .execute(pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// 到期待发送的行（按到期时间、插入顺序）。
    pub async fn list_due(
        pool: &SqlitePool,
        now: i64,
        limit: i64,
    ) -> anyhow::Result<Vec<OutboxRow>> {
        Ok(sqlx::query_as::<_, OutboxRow>(
            "SELECT id, user_id, kind, payload_json, dedupe_key, status, attempts,
                    next_attempt_at, created_at, sent_at
             FROM notification_outbox
             WHERE status = 'pending' AND next_attempt_at <= ?
             ORDER BY next_attempt_at ASC, rowid ASC
             LIMIT ?",
        )
        .bind(now)
        .bind(limit.clamp(1, 200))
        .fetch_all(pool)
        .await?)
    }

    /// 用户自己的 outbox 行（运维/测试观察用；管理端不暴露 chat 明文）。
    pub async fn list_outbox(
        pool: &SqlitePool,
        user_id: &str,
        limit: i64,
    ) -> anyhow::Result<Vec<OutboxRow>> {
        Ok(sqlx::query_as::<_, OutboxRow>(
            "SELECT id, user_id, kind, payload_json, dedupe_key, status, attempts,
                    next_attempt_at, created_at, sent_at
             FROM notification_outbox
             WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(user_id)
        .bind(limit.clamp(1, 200))
        .fetch_all(pool)
        .await?)
    }

    pub async fn mark_sent(pool: &SqlitePool, id: &str, at: i64) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE notification_outbox
             SET status = 'sent', sent_at = ?, next_attempt_at = 0
             WHERE id = ?",
        )
        .bind(at)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// 失败后继续等待：`attempts` 已是本次失败后的次数，`next_attempt_at` 由调用方算。
    pub async fn mark_retry(
        pool: &SqlitePool,
        id: &str,
        attempts: i64,
        next_attempt_at: i64,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE notification_outbox
             SET attempts = ?, next_attempt_at = ?
             WHERE id = ? AND status = 'pending'",
        )
        .bind(attempts)
        .bind(next_attempt_at)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    pub async fn mark_failed(pool: &SqlitePool, id: &str, attempts: i64) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE notification_outbox
             SET status = 'failed', attempts = ?
             WHERE id = ?",
        )
        .bind(attempts)
        .bind(id)
        .execute(pool)
        .await?;
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::Db;

        async fn setup() -> (SqlitePool, String, String) {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let alice = super::super::users::create(
                &db.pool,
                super::super::users::NewUser {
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
            let bob = super::super::users::create(
                &db.pool,
                super::super::users::NewUser {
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
            (db.pool, alice.id, bob.id)
        }

        #[tokio::test]
        async fn bind_codes_are_single_use_and_expire() {
            let (pool, alice, _bob) = setup().await;
            create_bind_code(&pool, "code-1", &alice, Some("en"), 1_000, 1_600)
                .await
                .unwrap();

            let consumed = consume_bind_code(&pool, "code-1", 1_001).await.unwrap();
            assert_eq!(
                consumed,
                Some(ConsumedCode {
                    user_id: alice.clone(),
                    locale: Some("en".into())
                })
            );
            assert_eq!(
                consume_bind_code(&pool, "code-1", 1_002).await.unwrap(),
                None,
                "同一个 code 第二次必须无效"
            );

            create_bind_code(&pool, "code-2", &alice, None, 2_000, 2_100)
                .await
                .unwrap();
            assert_eq!(
                consume_bind_code(&pool, "code-2", 2_100).await.unwrap(),
                None,
                "expires_at == now 视为过期"
            );
            assert_eq!(
                consume_bind_code(&pool, "missing", 2_050).await.unwrap(),
                None
            );
        }

        #[tokio::test]
        async fn create_code_cleans_expired_rows() {
            let (pool, alice, _bob) = setup().await;
            create_bind_code(&pool, "old", &alice, None, 100, 200)
                .await
                .unwrap();
            create_bind_code(&pool, "new", &alice, None, 300, 900)
                .await
                .unwrap();
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM telegram_bind_codes")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 1, "过期 code 应被清掉");
        }

        #[tokio::test]
        async fn binding_overwrites_the_users_old_chat_and_transfers_a_shared_chat() {
            let (pool, alice, bob) = setup().await;
            bind(&pool, &alice, "chat-a", Some("alice"), "zh-CN", 10)
                .await
                .unwrap();
            bind(&pool, &alice, "chat-b", Some("alice2"), "en", 20)
                .await
                .unwrap();
            let bound = binding(&pool, &alice).await.unwrap().unwrap();
            assert_eq!(bound.chat_id, "chat-b");
            assert_eq!(bound.username.as_deref(), Some("alice2"));
            assert_eq!(bound.locale, "en");

            // bob 用 alice 刚才的 chat 绑定：旧行被删，一个 chat 只属于一个账号。
            bind(&pool, &bob, "chat-b", Some("bob"), "zh-CN", 30)
                .await
                .unwrap();
            assert!(binding(&pool, &alice).await.unwrap().is_none());
            assert_eq!(
                binding(&pool, &bob).await.unwrap().unwrap().chat_id,
                "chat-b"
            );

            assert!(unbind_by_chat(&pool, "chat-b").await.unwrap().is_some());
            assert!(binding_by_chat(&pool, "chat-b").await.unwrap().is_none());
            assert!(!unbind(&pool, &bob).await.unwrap(), "已经解绑过了");
        }

        #[tokio::test]
        async fn enqueue_needs_a_binding_and_a_fresh_dedupe_key() {
            let (pool, alice, _bob) = setup().await;
            let at = 1_000;
            assert!(
                !enqueue_for_bound_user(&pool, &alice, "renewal", "d1", "{}", at)
                    .await
                    .unwrap(),
                "没绑定 chat 时不应入队"
            );

            bind(&pool, &alice, "chat-a", None, "zh-CN", at)
                .await
                .unwrap();
            assert!(
                enqueue_for_bound_user(&pool, &alice, "renewal", "d1", "{}", at)
                    .await
                    .unwrap()
            );
            assert!(
                !enqueue_for_bound_user(&pool, &alice, "renewal", "d1", "{}", at)
                    .await
                    .unwrap(),
                "同一 dedupe_key 只能入队一次"
            );

            // leak 默认关闭也先入队；偏好只决定 outbox 是否真的发送。
            assert!(
                enqueue_for_bound_user(&pool, &alice, "leak", "d2", "{}", at)
                    .await
                    .unwrap()
            );
            assert!(!pref_enabled(&pool, &alice, "leak", false).await.unwrap());
            assert!(
                !enqueue_for_bound_user(&pool, &alice, "leak", "d2", "{}", at)
                    .await
                    .unwrap(),
                "dedupe 与偏好无关"
            );
            set_pref(&pool, &alice, "leak", true).await.unwrap();
            assert!(pref_enabled(&pool, &alice, "leak", false).await.unwrap());
            assert_eq!(
                pref_rows(&pool, &alice).await.unwrap(),
                vec![("leak".to_string(), true)]
            );
        }

        #[tokio::test]
        async fn outbox_respects_next_attempt_and_records_final_states() {
            let (pool, alice, _bob) = setup().await;
            bind(&pool, &alice, "chat-a", None, "zh-CN", 100)
                .await
                .unwrap();
            enqueue_for_bound_user(&pool, &alice, "renewal", "d1", "{}", 100)
                .await
                .unwrap();

            assert!(list_due(&pool, 99, 10).await.unwrap().is_empty());
            let due = list_due(&pool, 100, 10).await.unwrap();
            assert_eq!(due.len(), 1);
            let row = &due[0];
            assert_eq!(row.status, "pending");
            assert_eq!(row.attempts, 0);

            mark_retry(&pool, &row.id, 1, 130).await.unwrap();
            assert!(list_due(&pool, 110, 10).await.unwrap().is_empty());
            let due = list_due(&pool, 130, 10).await.unwrap();
            assert_eq!(due[0].attempts, 1);

            mark_failed(&pool, &row.id, 5).await.unwrap();
            assert!(list_due(&pool, 10_000, 10).await.unwrap().is_empty());
            let rows = list_outbox(&pool, &alice, 10).await.unwrap();
            assert_eq!(rows[0].status, "failed");
            assert_eq!(rows[0].attempts, 5);
        }

        #[tokio::test]
        async fn sent_rows_are_not_due_again() {
            let (pool, alice, _bob) = setup().await;
            bind(&pool, &alice, "chat-a", None, "zh-CN", 100)
                .await
                .unwrap();
            enqueue_for_bound_user(&pool, &alice, "renewal", "d1", "{}", 100)
                .await
                .unwrap();
            let row = list_due(&pool, 100, 10).await.unwrap().remove(0);
            mark_sent(&pool, &row.id, 200).await.unwrap();
            assert!(list_due(&pool, 10_000, 10).await.unwrap().is_empty());
            let rows = list_outbox(&pool, &alice, 10).await.unwrap();
            assert_eq!(rows[0].status, "sent");
            assert_eq!(rows[0].sent_at, Some(200));
        }
    }
}
