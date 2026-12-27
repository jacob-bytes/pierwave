//! 迁移 0084：采样行带上 `sample_secs`，rollup 带上 `offline_secs`。
//!
//! 这里停在第 83 版写入「升级前」的 300 秒采样与 rollup 旧行，再只应用 0084，
//! 验证：
//! * 存量 `server_samples` 行由默认值标成 300 秒；新 `record_round` 写 60；
//! * 存量 rollup 行 `offline_secs = 0`（时长未知，不能当成 0 分钟）；
//! * 下一轮 rollup 从原始表按 `sample_secs` 回填 5m / 60m 的离线秒数。
//!
//! English: migration 0084 records each sample's duration and each rollup's
//! offline seconds. The test stops at version 83, writes pre-upgrade 300-second
//! samples and legacy rollup rows, then applies only 0084: legacy samples get
//! 300 from the column default, new `record_round` rows write 60, legacy rollups
//! keep `offline_secs = 0` (unknown), and the next rollup round backfills real
//! durations from the raw table.

use pierwave_domain::{repo, Db, MIGRATOR};

const LATEST_BEFORE_DURATIONS: i64 = 83;
const DURATIONS_MIGRATION: i64 = 84;
const LEGACY_SAMPLE_SECS: i64 = 300;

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
async fn migration_0084_marks_legacy_samples_and_backfills_offline_seconds() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_DURATIONS).await;
    // 当前 `repo::servers::create` 会写迁移 0107 的配置时间戳列；先补上它。
    apply_version(&db, 107).await;

    let (server, _) = repo::servers::create(&db.pool, "duration-legacy", "203.0.113.8", "external")
        .await
        .unwrap();
    let now = repo::now();
    // 固定放在「上一小时的最后一个 5 分钟桶」，新采样落在当前小时，避免两条
    // 离线行进入同一个 60m 桶让断言依赖测试运行时刻。
    let legacy_ts = now - now.rem_euclid(3_600) - 300;
    let hour = legacy_ts - legacy_ts.rem_euclid(3_600);
    assert_eq!(legacy_ts % 300, 0);

    // 升级前的 300 秒采样 + 对应的旧 rollup 行（只有 counts，没有时长）。
    sqlx::query(
        "INSERT INTO server_samples (server_id, ts, online)
         VALUES (?, ?, 0)",
    )
    .bind(&server.id)
    .bind(legacy_ts)
    .execute(&db.pool)
    .await
    .unwrap();
    for (step, ts) in [(300_i64, legacy_ts), (3_600, hour)] {
        sqlx::query(
            "INSERT INTO server_metric_rollups
                (server_id, step_secs, ts, samples, online_samples)
             VALUES (?, ?, ?, 1, 0)",
        )
        .bind(&server.id)
        .bind(step)
        .bind(ts)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    apply_version(&db, DURATIONS_MIGRATION).await;

    let legacy = repo::server_samples::list(&db.pool, &server.id, 0)
        .await
        .unwrap();
    assert_eq!(legacy.len(), 1);
    assert_eq!(
        legacy[0].sample_secs, LEGACY_SAMPLE_SECS,
        "存量行必须由 DEFAULT 标成 300 秒"
    );

    let legacy_rollup: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT step_secs, offline_secs FROM server_metric_rollups
          WHERE server_id = ? ORDER BY step_secs",
    )
    .bind(&server.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        legacy_rollup,
        vec![(300, 0), (3_600, 0)],
        "旧 rollup 行的离线秒数默认 0（未知），不是 0 分钟"
    );

    // 新采样：服务器离线时 `record_round` 写 60 秒。
    repo::servers::mark_offline(&db.pool, &server.id)
        .await
        .unwrap();
    repo::server_samples::record_round(&db.pool, now)
        .await
        .unwrap();
    let samples = repo::server_samples::list(&db.pool, &server.id, 0)
        .await
        .unwrap();
    let newest = samples.last().expect("新采样必须落库");
    assert_eq!(newest.sample_secs, 60, "新采样固定 60 秒");
    assert!(!newest.online);

    // 下一轮 rollup 按 sample_secs 回填旧 5m / 60m 行。当前写路径还会写
    // 迁移 0085 的 `load1_online`，先补上该迁移，让 `rollup_round` 与生产
    // 表结构一致；0085 只追加一列，不改变 0084 的时长语义。
    apply_version(&db, 85).await;
    // 当前写路径还写 0089 的 `disk_ratio_max`；补齐 0086–0089，让测试的
    // 表结构与生产迁移一致（这些迁移不改变 0084 的时长语义）。
    for version in 86..=89 {
        apply_version(&db, version).await;
    }
    repo::server_metrics::rollup_round(&db.pool, now)
        .await
        .unwrap();
    let five: i64 = sqlx::query_scalar(
        "SELECT offline_secs FROM server_metric_rollups
          WHERE server_id = ? AND step_secs = 300 AND ts = ?",
    )
    .bind(&server.id)
    .bind(legacy_ts)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(five, 300, "旧 5 分钟行回填为 300 秒");

    let sixty: i64 = sqlx::query_scalar(
        "SELECT offline_secs FROM server_metric_rollups
          WHERE server_id = ? AND step_secs = 3600 AND ts = ?",
    )
    .bind(&server.id)
    .bind(hour)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(sixty, 300, "60m 行由 5m 的离线秒数累加");

    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM server_metric_rollups
          WHERE offline_secs = 0 AND samples > online_samples",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending, 0, "回填后不应再有「有时长未知」的旧行");
}
