//! 迁移 0073：链入口流量日表 + 按入口成员存的采样基线。
//!
//! 迁移器把全部迁移一次跑完，无法直接构造「升级前」的库；这里手工执行
//! 0001..0072，写入升级前的链 / 组 / 成员，再单独执行 0073，断言：
//!
//! * 旧的链、组、成员与 owner 原样保留；
//! * 升级前的链**没有**基线行（首次采样只对齐，不回填历史流量）；
//! * `chain_traffic_daily` 是独立日表，`(day, chain_id)` 唯一；
//! * 基线按 `(chain_id, server_id)` 唯一，且随链 / 服务器删除级联清理。

use pierwave_domain::{Db, MIGRATOR};

async fn apply_through(db: &Db, max_version: i64) {
    for migration in MIGRATOR
        .iter()
        .filter(|migration| migration.version <= max_version)
    {
        sqlx::raw_sql(&migration.sql)
            .execute(&db.pool)
            .await
            .unwrap_or_else(|error| panic!("执行迁移 {} 失败: {error}", migration.version));
    }
}

async fn apply_73(db: &Db) {
    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == 73)
        .expect("必须存在 0073 迁移");
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn existing_chains_get_no_baseline_and_daily_rows_are_per_chain() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, 72).await;

    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, created_at)
         VALUES ('srv-entry', 'entry', '10.0.0.1', 'token-1', 100),
                ('srv-exit', 'exit', '10.0.0.2', 'token-2', 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chains
            (id, name, target_host, target_port, owner_user_id, created_at, updated_at)
         VALUES ('chain-old', 'old', '1.1.1.1', 443, 'user-1', 100, 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chain_groups (id, chain_id, seq, strategy)
         VALUES ('grp-0', 'chain-old', 0, 'round_robin'),
                ('grp-1', 'chain-old', 1, 'round_robin')",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chain_group_members (group_id, server_id, listen_port, priority, weight)
         VALUES ('grp-0', 'srv-entry', 20000, 0, 1),
                ('grp-1', 'srv-exit', 20001, 0, 1)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    apply_73(&db).await;

    // 升级前的链不能凭空多出基线：首轮采样只对齐当前计数器、不补记。
    let baselines: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chain_traffic_baseline")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(baselines, 0, "历史链升级后不能有基线行");

    // owner / 组成员关系原样保留。
    let owner: String =
        sqlx::query_scalar("SELECT owner_user_id FROM chains WHERE id = 'chain-old'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(owner, "user-1");
    let members: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM chain_group_members WHERE group_id LIKE 'grp-%'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(members, 2);

    // 日表按 (day, chain_id) 唯一，原始/加权两列都能写。
    sqlx::query(
        "INSERT INTO chain_traffic_daily (day, chain_id, user_id, bytes, weighted)
         VALUES ('2026-11-15', 'chain-old', 'user-1', 100, 120)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let duplicate = sqlx::query(
        "INSERT INTO chain_traffic_daily (day, chain_id, user_id, bytes, weighted)
         VALUES ('2026-11-15', 'chain-old', 'user-1', 1, 1)",
    )
    .execute(&db.pool)
    .await;
    assert!(duplicate.is_err(), "同一天同一条链只能有一行");

    // 基线按入口成员唯一；同一服务器在两条链上可以各存一份。
    sqlx::query(
        "INSERT INTO chain_traffic_baseline
            (chain_id, server_id, last_traffic_in, last_traffic_out, last_sampled_at)
         VALUES ('chain-old', 'srv-entry', 5000, 2500, 200)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let duplicate_member = sqlx::query(
        "INSERT INTO chain_traffic_baseline
            (chain_id, server_id, last_traffic_in, last_traffic_out, last_sampled_at)
         VALUES ('chain-old', 'srv-entry', 1, 1, 1)",
    )
    .execute(&db.pool)
    .await;
    assert!(
        duplicate_member.is_err(),
        "同一链同一入口成员只能有一个基线"
    );

    // 删除链：历史日表保留，基线级联清掉。
    sqlx::query("DELETE FROM chains WHERE id = 'chain-old'")
        .execute(&db.pool)
        .await
        .unwrap();
    let baselines: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chain_traffic_baseline")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(baselines, 0, "链删除后基线必须级联清理");
    let daily: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chain_traffic_daily")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(daily, 1, "历史日表不能被链删除带走");
}

#[tokio::test]
async fn deleting_a_server_cascades_its_baseline() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    db.migrate().await.unwrap();

    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, created_at)
         VALUES ('srv-1', 'hk', '10.0.0.1', 'token-1', 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chains
            (id, name, target_host, target_port, created_at, updated_at)
         VALUES ('chain-1', 'c1', '1.1.1.1', 443, 100, 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chain_traffic_baseline
            (chain_id, server_id, last_traffic_in, last_traffic_out, last_sampled_at)
         VALUES ('chain-1', 'srv-1', 10, 20, 30)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    sqlx::query("DELETE FROM servers WHERE id = 'srv-1'")
        .execute(&db.pool)
        .await
        .unwrap();
    let baselines: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chain_traffic_baseline")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(baselines, 0, "服务器删除后基线必须级联清理");
}
