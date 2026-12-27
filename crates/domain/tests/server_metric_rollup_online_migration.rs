//! 迁移 0083：rollup 追加在线速率 / 延迟列与写入口径标记。
//!
//! 这里停在第 82 版写入旧 rollup 行，再只应用 0083，验证：
//! * 三列 `rx_bps_online` / `tx_bps_online` / `latency_ms` 对旧行保持 NULL；
//! * `metrics_version` 只把 7 天原始保留期内的旧行标成 `2`（待补），更早的
//!   行保持 `0`；
//! * 下一轮 rollup 从待补行回填在线速率 / 延迟，完成后是 `1`，更早的行
//!   仍是 `0`，公开 24h 趋势可按小时回退。
//!
//! English: migration 0083 appends the online-only rate/latency columns and the
//! `metrics_version` write marker. Rows written before the migration keep NULL
//! values; only rows inside the 7-day raw retention are marked `2` (pending
//! backfill), older rows stay `0`, and the next rollup round backfills the
//! pending rows to `1` with the online values.

use pierwave_domain::{repo, Db, MIGRATOR};

const LATEST_BEFORE_ONLINE_RATES: i64 = 82;
const ONLINE_RATES_MIGRATION: i64 = 83;

/// `(ts/step_secs, metrics_version, rx_bps_online, tx_bps_online, latency_ms)`。
type RollupRow = (i64, i64, Option<f64>, Option<f64>, Option<f64>);

async fn apply_through(db: &Db, max_version: i64) {
    for migration in MIGRATOR
        .iter()
        .filter(|migration| migration.version <= max_version)
    {
        sqlx::raw_sql(&migration.sql)
            .execute(&db.pool)
            .await
            .unwrap_or_else(|error| panic!("执行迁移 {} 失败：{error}", migration.version));
    }
}

async fn apply_version(db: &Db, version: i64) {
    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == version)
        .unwrap_or_else(|| panic!("必须存在 {version:04} 迁移"));
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .unwrap_or_else(|error| panic!("执行迁移 {version} 失败：{error}"));
}

#[tokio::test]
async fn migration_0083_marks_only_the_retained_rows_and_backfills_them() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_ONLINE_RATES).await;
    // 当前 `repo::servers::create` 会写迁移 0107 的配置时间戳列；先补上它。
    apply_version(&db, 107).await;

    let (server, _) = repo::servers::create(&db.pool, "rollup-legacy", "203.0.113.7", "external")
        .await
        .unwrap();
    let now = pierwave_domain::time::now();
    let recent_60m = now - now.rem_euclid(3_600) - 3_600;
    let recent_5m = recent_60m;
    let old_60m = now - 8 * 86_400 - now.rem_euclid(3_600);
    let old_5m = old_60m;

    for (step, ts) in [
        (300_i64, recent_5m),
        (3_600, recent_60m),
        (300, old_5m),
        (3_600, old_60m),
    ] {
        sqlx::query(
            "INSERT INTO server_metric_rollups
                (server_id, step_secs, ts, samples, online_samples,
                 cpu_percent, rx_bps, tx_bps)
             VALUES (?, ?, ?, 2, 1, 10.0, 999.0, 888.0)",
        )
        .bind(&server.id)
        .bind(step)
        .bind(ts)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    apply_version(&db, ONLINE_RATES_MIGRATION).await;
    // 当前 `rollup_round` 还会写迁移 0084 的 `offline_secs` 和迁移 0085 的
    // `load1_online`；补上这两条迁移，让本测试的写入路径与生产一致。
    // 0084 / 0085 都不改 `metrics_version` 的「<1 回退」语义。
    apply_version(&db, 84).await;
    apply_version(&db, 85).await;
    // 当前 `rollup_round` 还会写 0089 的 `disk_ratio_max`；把 0086–0089
    // 一起补上，保证测试里的写路径与生产迁移完全一致。
    for version in 86..=89 {
        apply_version(&db, version).await;
    }

    let rows: Vec<RollupRow> = sqlx::query_as(
        "SELECT ts, metrics_version, rx_bps_online, tx_bps_online, latency_ms
           FROM server_metric_rollups
          WHERE server_id = ?
          ORDER BY step_secs, ts",
    )
    .bind(&server.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 4);
    for (ts, version, rx, tx, latency) in &rows {
        assert_eq!(*rx, None, "旧行不能凭空产生在线速率：ts={ts}");
        assert_eq!(*tx, None, "旧行不能凭空产生在线速率：ts={ts}");
        assert_eq!(*latency, None, "旧行不能凭空产生延迟：ts={ts}");
        if *ts >= now - 7 * 86_400 {
            assert_eq!(*version, 2, "7 天保留期内的旧行必须标记待补：ts={ts}");
        } else {
            assert_eq!(*version, 0, "超出原始保留期的旧行保持 0：ts={ts}");
        }
    }

    // 给待补的那一小时写一条在线原始采样，下一轮 rollup 应回填三列。
    sqlx::query(
        "INSERT INTO server_samples
            (server_id, ts, online, rx_bps, tx_bps, latency_ms)
         VALUES (?, ?, 1, 1000.0, 500.0, 50)",
    )
    .bind(&server.id)
    .bind(recent_60m + 60)
    .execute(&db.pool)
    .await
    .unwrap();

    repo::server_metrics::rollup_round(&db.pool, now)
        .await
        .unwrap();

    let backfilled: Vec<RollupRow> = sqlx::query_as(
        "SELECT step_secs, metrics_version, rx_bps_online, tx_bps_online, latency_ms
           FROM server_metric_rollups
          WHERE server_id = ? AND ts = ?
          ORDER BY step_secs",
    )
    .bind(&server.id)
    .bind(recent_60m)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(backfilled.len(), 2, "{backfilled:?}");
    for (step, version, rx, tx, latency) in backfilled {
        assert_eq!(version, 1, "step={step} 回填后必须是新口径");
        assert_eq!(rx, Some(1_000.0), "step={step} 在线接收速率");
        assert_eq!(tx, Some(500.0), "step={step} 在线发送速率");
        assert_eq!(latency, Some(50.0), "step={step} 在线延迟");
    }

    let old_versions: Vec<i64> = sqlx::query_scalar(
        "SELECT metrics_version FROM server_metric_rollups
          WHERE server_id = ? AND ts = ? ORDER BY step_secs",
    )
    .bind(&server.id)
    .bind(old_60m)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(old_versions, vec![0, 0], "超出保留期的旧行不能被回填");
}
