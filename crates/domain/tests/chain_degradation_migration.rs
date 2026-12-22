//! 迁移 0103：链可用率告警的迟滞恢复列只追加；升级前的 alerted 状态
//! 必须原样保留，不能在升级瞬间把正在告警的链静默重新武装。

use pierwave_domain::telemetry::DegradationState;
use pierwave_domain::{Db, MIGRATOR};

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

#[tokio::test]
async fn chain_degradation_state_survives_the_hysteresis_migration() {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, 102).await;

    // 升级前已经在告警（alerted=1），并累计了 2 次低于阈值。
    sqlx::query(
        "INSERT INTO chains
             (id, name, target_host, target_port, enabled, created_at, updated_at)
         VALUES ('legacy-chain', 'legacy-chain', '203.0.113.9', 443, 1, 1, 1)",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO chain_degradation
             (chain_id, consecutive_below, alerted, updated_at)
         VALUES ('legacy-chain', 2, 1, 123)",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let migration = MIGRATOR
        .iter()
        .find(|migration| migration.version == 103)
        .expect("必须存在 0103 迟滞迁移");
    sqlx::raw_sql(&migration.sql)
        .execute(&db.pool)
        .await
        .unwrap();

    let state = pierwave_domain::repo::chain_probe::degradation(&db.pool, "legacy-chain")
        .await
        .unwrap();
    assert_eq!(
        state,
        DegradationState {
            consecutive_below: 2,
            alerted: true,
            consecutive_healthy: 0,
        },
        "升级必须保留已有告警与连续次数，只把新的恢复计数置 0"
    );

    // 新列可写可读（恢复进度持久化）。
    let next = DegradationState {
        consecutive_below: 2,
        alerted: true,
        consecutive_healthy: 2,
    };
    pierwave_domain::repo::chain_probe::save_degradation(&db.pool, "legacy-chain", next, 456)
        .await
        .unwrap();
    assert_eq!(
        pierwave_domain::repo::chain_probe::degradation(&db.pool, "legacy-chain")
            .await
            .unwrap(),
        next
    );
}
