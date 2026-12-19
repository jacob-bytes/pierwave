//! 迁移 0094：`servers` 追加三个可空 Agent 身份列，旧行保持 NULL。
//!
//! 迁移器通常一次跑完；这里手工停在 0093，插入一台升级前的服务器，再单独执行
//! 0094，确认历史行不受影响、三列可为空且可读可写。

use pierwave_domain::{Db, MIGRATOR};

const IDENTITY_COLUMNS: [&str; 3] = ["agent_hostname", "agent_instance_id", "agent_boot_id"];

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

async fn server_columns(db: &Db) -> Vec<String> {
    sqlx::query_scalar("SELECT name FROM pragma_table_info('servers')")
        .fetch_all(&db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn agent_identity_columns_are_added_nullable_and_legacy_rows_stay_null() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, 93).await;

    sqlx::query(
        "INSERT INTO servers (id, name, address, token_hash, created_at)
         VALUES ('legacy-1', 'hk-1', '10.0.0.1', 'hash-1', 100)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let before = server_columns(&db).await;
    for column in IDENTITY_COLUMNS {
        assert!(
            !before.contains(&column.to_string()),
            "0094 之前不应有 {column} 列"
        );
    }

    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == 94)
        .expect("必须存在 0094 迁移");
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .unwrap();

    let after = server_columns(&db).await;
    for column in IDENTITY_COLUMNS {
        assert!(after.contains(&column.to_string()), "缺少 {column} 列");
    }

    let nullable: Vec<(String, i64)> = sqlx::query_as(
        "SELECT name, \"notnull\" FROM pragma_table_info('servers')
         WHERE name IN ('agent_hostname', 'agent_instance_id', 'agent_boot_id')",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(nullable.len(), 3);
    for (column, notnull) in nullable {
        assert_eq!(notnull, 0, "{column} 必须可空，旧 Agent / 历史行保持 NULL");
    }

    let legacy: (Option<String>, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT agent_hostname, agent_instance_id, agent_boot_id
         FROM servers WHERE id = 'legacy-1'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(legacy, (None, None, None), "历史服务器三列必须都是 NULL");

    sqlx::query(
        "UPDATE servers
         SET agent_hostname = 'hk-node', agent_instance_id = 'inst-1', agent_boot_id = 'boot-1'
         WHERE id = 'legacy-1'",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let stored: (Option<String>, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT agent_hostname, agent_instance_id, agent_boot_id
         FROM servers WHERE id = 'legacy-1'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        stored,
        (
            Some("hk-node".to_string()),
            Some("inst-1".to_string()),
            Some("boot-1".to_string())
        )
    );
}
