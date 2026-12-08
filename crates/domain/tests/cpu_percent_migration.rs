//! 迁移 0078：`servers.cpu_percent` 只追加、可空，存量行保持 NULL。
//!
//! 这里停在第 77 版建一行「升级前」的服务器，再只应用 0078，验证：
//! * 存量行的 `cpu_percent` 是 NULL（未知），不是 0；
//! * 新值可以落库并原样读回；
//! * 旧 Agent 的默认心跳仍把该列写成 NULL。
//!
//! English: migration 0078 appends a nullable `servers.cpu_percent`. A row
//! created before the migration keeps NULL (unknown), a reported value
//! round-trips, and an old agent's default heartbeat writes NULL.

use pierwave_domain::{repo, Db, MIGRATOR};

/// CPU 列之前的最后一版迁移。
const LATEST_BEFORE_CPU: i64 = 77;
/// 新增 CPU 使用率列的迁移。
const CPU_MIGRATION: i64 = 78;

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
async fn cpu_percent_is_nullable_and_roundtrips() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_CPU).await;

    // 升级前的行：没有 cpu_percent 列，只写基础列。
    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, xray_mode, status, config_version, created_at)
         VALUES ('legacy-1', 'legacy', '203.0.113.9', 'hash', 'external', 'online', 0, 1)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    apply_version(&db, CPU_MIGRATION).await;
    // `Server` 现在还会读取 0079 追加的 conn_count / process_count 列；
    // 本测试只关心 0078 的存量语义，补上后续迁移即可（它们不触碰 cpu_percent）。
    apply_version(&db, 79).await;

    // 存量行升级后必须是 NULL（未知），不能默认成 0%。
    let server = repo::servers::find_by_id(&db.pool, "legacy-1")
        .await
        .unwrap();
    assert_eq!(server.cpu_percent, None, "存量行升级后必须是 NULL");

    // 新 Agent 上报后落库并读回同一个值。
    repo::servers::update_health(
        &db.pool,
        "legacy-1",
        "0.9.0",
        &repo::servers::HealthSnapshot {
            cpu_percent: Some(64.25),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        repo::servers::find_by_id(&db.pool, "legacy-1")
            .await
            .unwrap()
            .cpu_percent,
        Some(64.25)
    );

    // 旧 Agent 的默认心跳没有 CPU 数据：写回 NULL，不能保留旧值也不能写 0。
    repo::servers::update_health(
        &db.pool,
        "legacy-1",
        "0.7.0",
        &repo::servers::HealthSnapshot::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        repo::servers::find_by_id(&db.pool, "legacy-1")
            .await
            .unwrap()
            .cpu_percent,
        None
    );
}
