//! 迁移 0075：`traffic_node_daily.node_id` 的回填与稳定节点身份。
//!
//! 迁移器一次性跑完全部迁移，无法直接构造「升级前」的库；这里手工执行
//! 0001..0074，写入升级前的节点日账本，再单独执行 0075，断言：
//!
//! * 能按 `(server_id, node_tag)` 匹配到节点的历史行回填出 `node_id`；
//! * 匹配不到的历史行保持 NULL，聚合时回退按 `(server_id, node_tag)` 分组；
//! * 升级后写入路径按当前 `nodes.id` 落库，节点删除后写 NULL；
//! * 同 server 同 tag 重建后，旧节点的历史与新节点的流量不合并。
//!
//! English: migration 0075 adds and backfills `traffic_node_daily.node_id`.
//! Because the migrator runs every migration at once, the test applies
//! 0001..0074 manually, seeds pre-upgrade rows, then applies 0075 alone. It
//! asserts that rows matching a current `(server_id, node_tag)` get the node id,
//! orphan rows stay NULL and aggregate by `(server_id, node_tag)`, writes after
//! the upgrade store the current node id (NULL after node deletion), and a
//! same-tag rebuild keeps the old node's history separate from the new node.

use pierwave_domain::{repo, time, Db, MIGRATOR};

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

async fn apply_version(db: &Db, version: i64) {
    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == version)
        .unwrap_or_else(|| panic!("必须存在 {version:04} 迁移"));
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .unwrap_or_else(|error| panic!("执行迁移 {version} 失败: {error}"));
}

async fn insert_server_and_node(db: &Db, node_id: &str, tag: &str) {
    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, created_at)
         VALUES ('srv-1', 'hk-a', '203.0.113.77', 'token-1', 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO nodes
            (id, server_id, tag, name, protocol, transport, security, port,
             config_json, enabled, created_at)
         VALUES (?, 'srv-1', ?, ?, 'vless', 'tcp', 'none', 443, '{}', 1, 100)",
    )
    .bind(node_id)
    .bind(tag)
    .bind(tag)
    .execute(&db.pool)
    .await
    .unwrap();
}

async fn seed_legacy_row(db: &Db, day: &str, tag: &str, weighted: i64) {
    sqlx::query(
        "INSERT INTO traffic_node_daily
            (day, server_id, node_tag, user_id, uplink, downlink, weighted)
         VALUES (?, 'srv-1', ?, 'user-1', 0, 0, ?)",
    )
    .bind(day)
    .bind(tag)
    .bind(weighted)
    .execute(&db.pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn migration_0075_backfills_node_id_and_leaves_orphans_null() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, 74).await;
    insert_server_and_node(&db, "node-old", "hk-01").await;
    seed_legacy_row(&db, "2026-11-01", "hk-01", 100).await;
    seed_legacy_row(&db, "2026-11-02", "gone-01", 50).await;

    apply_version(&db, 75).await;

    let matched: Option<String> = sqlx::query_scalar(
        "SELECT node_id FROM traffic_node_daily WHERE day = '2026-11-01' AND node_tag = 'hk-01'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(matched.as_deref(), Some("node-old"));

    let orphan: Option<String> = sqlx::query_scalar(
        "SELECT node_id FROM traffic_node_daily WHERE day = '2026-11-02' AND node_tag = 'gone-01'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(orphan.is_none(), "匹配不到节点的历史行必须保持 NULL");
}

#[tokio::test]
async fn accumulate_resolves_current_node_and_keeps_rebuilt_history_separate() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    db.migrate().await.unwrap();
    let (server, _token) = repo::servers::create(&db.pool, "hk-a", "203.0.113.77", "external")
        .await
        .unwrap();
    let old = repo::nodes::create(
        &db.pool,
        &server.id,
        repo::nodes::NewNode {
            tag: Some("reuse-01".into()),
            name: "reuse-01".into(),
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
    .unwrap();

    let now = repo::now();
    let older = time::business_date(now - 2 * 86_400);
    let yesterday = time::business_date(now - 86_400);
    let today = time::business_date(now);
    async fn seed(pool: &sqlx::SqlitePool, server_id: &str, day: &str, weighted: u64) {
        repo::traffic::accumulate_node_daily(
            pool,
            day,
            server_id,
            repo::traffic::NodeTrafficDelta {
                node_tag: "reuse-01",
                user_id: "user-1",
                uplink: 0,
                downlink: 0,
                weighted,
            },
        )
        .await
        .unwrap();
    }
    // 先有一条旧节点流量；再在节点删除后写入一条无法归因的；最后重建同 tag。
    seed(&db.pool, &server.id, &older, 100).await;
    assert!(repo::nodes::delete(&db.pool, &old.id).await.unwrap());
    // 删除后同 tag 再上报：node_id 必须是 NULL。
    seed(&db.pool, &server.id, &yesterday, 50).await;
    let new = repo::nodes::create(
        &db.pool,
        &server.id,
        repo::nodes::NewNode {
            tag: Some("reuse-01".into()),
            name: "reuse-01".into(),
            protocol: "vless".into(),
            transport: "tcp".into(),
            security: "none".into(),
            port: 8443,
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
    seed(&db.pool, &server.id, &today, 300).await;

    let ids: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT node_id FROM traffic_node_daily
         WHERE server_id = ? AND node_tag = 'reuse-01'
         ORDER BY day",
    )
    .bind(&server.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        ids,
        vec![Some(old.id.clone()), None, Some(new.id.clone())],
        "旧节点 / 删除后 / 重建后的 node_id 必须分别落库"
    );

    let rows = repo::traffic::node_usage_for_user(&db.pool, "user-1", now, 7)
        .await
        .unwrap();
    // 旧节点行带非空 node_id，仍独立且判为已删除（100）；删除后写入的 NULL 行
    // 在查询时按 (server_id, node_tag) 解析到重建后的新节点，和新节点当天的
    // 300 合并成一行（350）。这是 NULL 无法归因时接受的代价。
    assert_eq!(
        rows.len(),
        2,
        "带 id 的旧历史必须独立，NULL 行并入同 tag 节点：{rows:?}"
    );
    assert_eq!(rows[0].node_id.as_deref(), Some(new.id.as_str()));
    assert_eq!(
        rows[0].bytes, 350,
        "NULL 行按 tag 解析后与现役行合并：{rows:?}"
    );
    assert!(rows[1].node_id.is_none(), "旧节点已删除：{rows:?}");
    assert_eq!(rows[1].bytes, 100);
    let total: i64 = rows.iter().map(|row| row.bytes).sum();
    assert_eq!(total, 450);
}

/// seed / 迁移前形态：`traffic_node_daily` 行没有 `node_id`，但 `nodes` 里
/// 有同 `(server_id, node_tag)` 的节点。聚合必须按 tag 解析到现有节点，
/// 返回真实 id / 名字，而不是 `node_deleted`。
#[tokio::test]
async fn seed_rows_without_node_id_resolve_by_server_tag() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    db.migrate().await.unwrap();
    insert_server_and_node(&db, "node-seed", "seed-01").await;
    let now = repo::now();
    let today = time::business_date(now);
    let yesterday = time::business_date(now - 86_400);
    // 直接按迁移前的列清单写入：node_id 留空，模拟 seed 数据。
    sqlx::query(
        "INSERT INTO traffic_node_daily
            (day, server_id, node_tag, user_id, uplink, downlink, weighted)
         VALUES (?, 'srv-1', 'seed-01', 'user-1', 0, 0, 120),
                (?, 'srv-1', 'seed-01', 'user-1', 0, 0, 80)",
    )
    .bind(&yesterday)
    .bind(&today)
    .execute(&db.pool)
    .await
    .unwrap();

    let rows = repo::traffic::node_usage_for_user(&db.pool, "user-1", now, 7)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1, "无 node_id 的同节点行必须合并：{rows:?}");
    assert_eq!(rows[0].node_id.as_deref(), Some("node-seed"));
    assert_eq!(rows[0].node_name.as_deref(), Some("seed-01"));
    assert_eq!(rows[0].server_name.as_deref(), Some("hk-a"));
    assert_eq!(rows[0].bytes, 200);
}
