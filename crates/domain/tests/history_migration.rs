//! 迁移 0070 / 0071 的兼容性测试。
//!
//! 两张表都是「只追加」：升级前已有的用户、会话、审计与 `login_ips` 必须原样
//! 可读；新表为空且可写；已保存的 `alert_events` 列表按 0057 的同一套规则追加
//! 新事件，显式空列表保持为空。
//!
//! English: compatibility tests for migrations 0070/0071. Both migrations are
//! append-only: pre-existing users, sessions, audit rows and `login_ips` stay
//! readable, the new tables start empty and accept writes, and a stored
//! `alert_events` list gets the new event appended while an explicitly empty
//! list stays empty.

use pierwave_domain::{repo, Db, MIGRATOR};

const LATEST_BEFORE_HISTORY: i64 = 68;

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

async fn legacy_db() -> (Db, pierwave_domain::models::User) {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_HISTORY).await;
    let user = repo::users::create(
        &db.pool,
        repo::users::NewUser {
            username: "legacy".into(),
            password: "password123".into(),
            role: "user".into(),
            quota_bytes: None,
            rule_template_id: None,
            subscription_template_id: None,
        },
    )
    .await
    .unwrap();
    (db, user)
}

#[tokio::test]
async fn upgrade_keeps_existing_rows_readable_and_starts_history_empty() {
    let (db, user) = legacy_db().await;

    // 升级前的既有数据：一条会话、一条登录 IP、一条审计。
    let (token, _) = repo::sessions::create_with_client(
        &db.pool,
        &user.id,
        3600,
        Some("Legacy/1.0"),
        Some("203.0.113.7"),
    )
    .await
    .unwrap();
    assert!(
        repo::login_ips::record(&db.pool, &user.id, "203.0.113.7", 100)
            .await
            .unwrap(),
        "升级前首次出现的 IP"
    );
    repo::audit::record(
        &db.pool,
        Some(&user.id),
        "auth.login",
        Some(&user.id),
        &serde_json::json!({"ip": "203.0.113.7", "user_agent": "Legacy/1.0"}),
    )
    .await
    .unwrap();

    apply_version(&db, 70).await;
    apply_version(&db, 71).await;

    // 旧数据全部仍然可读，且内容没有被迁移改写。
    let loaded = repo::users::find_by_username(&db.pool, "legacy")
        .await
        .unwrap()
        .expect("升级后用户必须仍然存在");
    assert_eq!(loaded.id, user.id);
    assert_eq!(loaded.short_code, user.short_code);

    let sessions = repo::sessions::list_for_user(&db.pool, &user.id)
        .await
        .unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].user_agent.as_deref(), Some("Legacy/1.0"));
    assert!(
        repo::sessions::authenticate(&db.pool, &token)
            .await
            .unwrap()
            .is_some(),
        "升级前的会话仍然有效"
    );

    let logins = repo::audit::recent_logins(&db.pool, &user.id, 5)
        .await
        .unwrap();
    assert_eq!(logins.len(), 1);
    assert_eq!(logins[0].ip.as_deref(), Some("203.0.113.7"));

    // `login_ips` 的去重语义不受迁移影响：同一 IP 仍然不是「新 IP」。
    assert!(
        !repo::login_ips::record(&db.pool, &user.id, "203.0.113.7", 200)
            .await
            .unwrap()
    );

    // 新表为空，但立即可写、可读。
    assert_eq!(
        repo::subscription_fetches::count(&db.pool, &user.id)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        repo::login_events::count(&db.pool, &user.id).await.unwrap(),
        0
    );
    repo::subscription_fetches::record(
        &db.pool,
        repo::subscription_fetches::NewSubscriptionFetch {
            user_id: &user.id,
            short_code: &user.short_code,
            ip: Some("203.0.113.7"),
            user_agent: Some("clash/1.0"),
            client: "clash",
            target: "clash",
            fetched_at: 300,
        },
    )
    .await
    .unwrap();
    repo::login_events::record(
        &db.pool,
        repo::login_events::NewLoginEvent {
            user_id: &user.id,
            ip: Some("203.0.113.7"),
            user_agent: Some("Legacy/1.0"),
            browser: "other",
            os: "other",
            is_new_ip: false,
            created_at: 301,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        repo::subscription_fetches::count(&db.pool, &user.id)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        repo::login_events::count(&db.pool, &user.id).await.unwrap(),
        1
    );
}

async fn settings_after_0070(initial: Option<&str>) -> Option<String> {
    let db = Db::connect("sqlite::memory:").await.unwrap();
    apply_through(&db, LATEST_BEFORE_HISTORY).await;
    if let Some(value) = initial {
        repo::settings::set(&db.pool, "alert_events", value)
            .await
            .unwrap();
    }
    apply_version(&db, 70).await;
    repo::settings::get(&db.pool, "alert_events").await.unwrap()
}

#[tokio::test]
async fn new_client_event_is_appended_without_changing_explicit_choices() {
    // 已有非空列表：追加新事件，原有顺序不变。
    assert_eq!(
        settings_after_0070(Some("server_offline,login_new_ip"))
            .await
            .as_deref(),
        Some("server_offline,login_new_ip,subscription_new_client")
    );

    // 已包含该事件：不重复追加。
    assert_eq!(
        settings_after_0070(Some("subscription_new_client,server_offline"))
            .await
            .as_deref(),
        Some("subscription_new_client,server_offline")
    );

    // 显式空列表 = 关闭全部告警：必须保持为空。
    assert_eq!(settings_after_0070(Some("")).await.as_deref(), Some(""));

    // 从未保存过列表：不写库，读取侧使用包含新事件的默认值。
    assert_eq!(settings_after_0070(None).await, None);
}
