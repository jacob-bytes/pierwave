//! 迁移 0093：节点监听端口唯一索引 + 历史重复行的归档口径。
//!
//! 应用层的「查冲突 + 插入」不是原子的，历史库里可能已有同一
//! `(server_id, port)` 的多行。唯一索引无法在保留全部行的前提下建立；
//! 迁移优先保留启用中的那一行（其次最早插入），其余行归档到
//! `_migration_0093_node_port_duplicates`，再建唯一索引覆盖停用节点。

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

async fn insert_node(
    pool: &sqlx::SqlitePool,
    id: &str,
    server_id: &str,
    port: i64,
    enabled: i64,
    created_at: i64,
) {
    sqlx::query(
        "INSERT INTO nodes
            (id, server_id, tag, name, protocol, transport, security, port,
             config_json, enabled, created_at)
         VALUES (?, ?, ?, ?, 'vless', 'tcp', 'none', ?, '{}', ?, ?)",
    )
    .bind(id)
    .bind(server_id)
    .bind(id)
    .bind(id)
    .bind(port)
    .bind(enabled)
    .bind(created_at)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn migration_archives_duplicates_then_enforces_unique_node_ports() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, 92).await;

    for (id, name, address) in [("srv-a", "hk-a", "10.0.0.1"), ("srv-b", "jp-b", "10.0.0.2")] {
        sqlx::query(
            "INSERT INTO servers (id, name, address, token_hash, created_at)
             VALUES (?, ?, ?, ?, 100)",
        )
        .bind(id)
        .bind(name)
        .bind(address)
        .bind(format!("token-{id}"))
        .execute(&db.pool)
        .await
        .unwrap();
    }

    // 同一端口：先插入的是停用节点、后插入的是启用节点 → 保留启用节点。
    insert_node(&db.pool, "n-disabled-old", "srv-a", 20000, 0, 100).await;
    insert_node(&db.pool, "n-enabled", "srv-a", 20000, 1, 200).await;
    // 两个都是停用节点 → 保留最早插入的那条（停用节点仍占端口）。
    insert_node(&db.pool, "n-disabled-keep", "srv-a", 20001, 0, 100).await;
    insert_node(&db.pool, "n-disabled-dup", "srv-a", 20001, 0, 200).await;
    // 不同服务器的同一端口不冲突。
    insert_node(&db.pool, "n-other-server", "srv-b", 20000, 1, 100).await;

    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == 93)
        .expect("必须存在 0093 迁移");
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .expect("有历史重复行时迁移也必须能成功执行");

    let remaining: Vec<String> =
        sqlx::query_scalar("SELECT id FROM nodes ORDER BY server_id, port, id")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        remaining,
        vec![
            "n-enabled".to_string(),
            "n-disabled-keep".to_string(),
            "n-other-server".to_string(),
        ],
        "每 (server, port) 只保留一行：启用优先，其次最早插入"
    );

    let archived: Vec<String> =
        sqlx::query_scalar("SELECT id FROM _migration_0093_node_port_duplicates ORDER BY id")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        archived,
        vec!["n-disabled-dup".to_string(), "n-disabled-old".to_string()],
        "被清理的重复行先归档，不能悄悄丢掉配置"
    );

    let duplicate = sqlx::query(
        "INSERT INTO nodes
            (id, server_id, tag, name, protocol, transport, security, port,
             config_json, enabled, created_at)
         VALUES ('n-dup', 'srv-a', 'n-dup', 'dup', 'vless', 'tcp', 'none', 20000,
                 '{}', 0, 300)",
    )
    .execute(&db.pool)
    .await;
    assert!(
        duplicate.is_err(),
        "同一 (server, port) 的第二个节点必须被 DB 唯一索引拒绝（含停用节点）"
    );

    let index: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master
          WHERE type = 'index'
            AND name = 'idx_nodes_server_port'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(index, 1, "唯一索引必须落库");
}
