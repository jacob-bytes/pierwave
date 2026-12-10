//! 迁移 0079：连接数 / 进程数（`servers`）与 CPU / 连接数 / 进程数采样
//! （`server_samples`）只追加、可空，存量行保持 NULL。
//!
//! 这里停在第 78 版建一行服务器和一条采样，再只应用 0079，验证：
//! * 存量 `servers.conn_count` / `process_count` 是 NULL（未知），不是 0；
//! * 存量 `server_samples.cpu_percent` / `conn_count` / `process_count` 是 NULL；
//! * 新列可以写入并原样读回（`update_health` → `record_round`）；
//! * 旧 Agent 的默认心跳把连接数 / 进程数写回 NULL。
//!
//! English: migration 0079 appends nullable conn/process columns to `servers`
//! and cpu/conn/process columns to `server_samples`. Rows created before the
//! migration keep NULL (unknown, never 0), the new columns round-trip through
//! `update_health` + `record_round`, and an old agent's default heartbeat writes
//! NULL again.

use pierwave_domain::{repo, Db, MIGRATOR};

/// 连接数 / 进程数之前的最后一版迁移。
const LATEST_BEFORE_METRICS: i64 = 78;
/// 新增连接数 / 进程数的迁移。
const METRICS_MIGRATION: i64 = 79;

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
async fn conn_process_columns_are_nullable_and_roundtrip() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_METRICS).await;

    // 升级前的行：没有新列，只写基础列 / 建表时就存在的必填列。
    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, xray_mode, status, config_version, created_at)
         VALUES ('legacy-1', 'legacy', '203.0.113.9', 'hash', 'external', 'online', 0, 1)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO server_samples (server_id, ts, online)
         VALUES ('legacy-1', 60, 1)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    apply_version(&db, METRICS_MIGRATION).await;
    // `record_round` / `ServerSample` 现在还会写、读迁移 0084 的 `sample_secs`；
    // 本测试只关心 0079 的存量语义，补上后续迁移即可（它们不触碰这些列）。
    // 0084 依赖 0080 的 rollup 表，所以从 0080 起按顺序补齐到 0084。
    for migration in MIGRATOR
        .iter()
        .filter(|migration| migration.version > METRICS_MIGRATION && migration.version <= 84)
    {
        sqlx::raw_sql(&migration.sql)
            .execute(&db.pool)
            .await
            .unwrap_or_else(|error| panic!("执行迁移 {} 失败：{error}", migration.version));
    }

    // 存量 `servers` 行：两个新列必须是 NULL（未知），不能默认成 0。
    let server = repo::servers::find_by_id(&db.pool, "legacy-1")
        .await
        .unwrap();
    assert_eq!(server.conn_count, None, "存量服务器升级后必须是 NULL");
    assert_eq!(server.process_count, None, "存量服务器升级后必须是 NULL");

    // 存量 `server_samples` 行：三个新采样列同样是 NULL，不是 0。
    let samples = repo::server_samples::list(&db.pool, "legacy-1", 0)
        .await
        .unwrap();
    assert_eq!(samples.len(), 1);
    assert_eq!(samples[0].cpu_percent, None, "存量采样升级后必须是 NULL");
    assert_eq!(samples[0].conn_count, None, "存量采样升级后必须是 NULL");
    assert_eq!(samples[0].process_count, None, "存量采样升级后必须是 NULL");

    // 新 Agent 上报后：`update_health` 落 servers，`record_round` 抄进样本。
    repo::servers::update_health(
        &db.pool,
        "legacy-1",
        "0.9.0",
        &repo::servers::HealthSnapshot {
            cpu_percent: Some(56.5),
            conn_count: Some(12),
            process_count: Some(34),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    repo::server_samples::record_round(&db.pool, 120)
        .await
        .unwrap();

    let server = repo::servers::find_by_id(&db.pool, "legacy-1")
        .await
        .unwrap();
    assert_eq!(server.cpu_percent, Some(56.5));
    assert_eq!(server.conn_count, Some(12));
    assert_eq!(server.process_count, Some(34));

    let samples = repo::server_samples::list(&db.pool, "legacy-1", 0)
        .await
        .unwrap();
    let latest = samples.last().unwrap();
    assert_eq!(latest.ts, 120);
    assert_eq!(latest.cpu_percent, Some(56.5));
    assert_eq!(latest.conn_count, Some(12));
    assert_eq!(latest.process_count, Some(34));

    // 旧 Agent 的默认心跳没有这三个字段：servers 写回 NULL（与 cpu 一致）。
    repo::servers::update_health(
        &db.pool,
        "legacy-1",
        "0.7.0",
        &repo::servers::HealthSnapshot::default(),
    )
    .await
    .unwrap();
    let server = repo::servers::find_by_id(&db.pool, "legacy-1")
        .await
        .unwrap();
    assert_eq!(server.cpu_percent, None);
    assert_eq!(server.conn_count, None);
    assert_eq!(server.process_count, None);
}
