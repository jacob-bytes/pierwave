//! 迁移 0070 / 0071 / 0072 / 0074 的兼容性测试。
//!
//! 两张表都是「只追加」：升级前已有的用户、会话、审计与 `login_ips` 必须原样
//! 可读；新表为空且可写；已保存的 `alert_events` 列表按 0057 的同一套规则追加
//! 新事件，显式空列表保持为空。0072 追加 `is_new_client` 列并回填「每个
//! (user_id, client) 的首行」，0074 追加 `is_new_device` 列并回填「每个
//! (user_id, 归一化 UA) 的首行」。
//!
//! English: compatibility tests for migrations 0070/0071/0072/0074. Both tables
//! are append-only: pre-existing users, sessions, audit rows and `login_ips`
//! stay readable, the new tables start empty and accept writes, and a stored
//! `alert_events` list gets the new event appended while an explicitly empty
//! list stays empty. Migration 0072 appends `is_new_client` and backfills the
//! first row per `(user_id, client)`; 0074 appends `is_new_device` and backfills
//! the first row per `(user_id, normalized user agent)`.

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
    // 当前仓储写函数会写迁移 0107 的配置时间戳列/表；旧版本 schema 测试先补上它。
    apply_version(&db, 107).await;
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
    apply_version(&db, 72).await;
    apply_version(&db, 74).await;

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

async fn insert_legacy_fetch(db: &Db, id: &str, user_id: &str, client: &str, fetched_at: i64) {
    sqlx::query(
        "INSERT INTO subscription_fetches
             (id, user_id, short_code, ip, user_agent, client, target, fetched_at)
         VALUES (?, ?, 'legacy-code', '203.0.113.7', 'legacy/1.0', ?, ?, ?)",
    )
    .bind(id)
    .bind(user_id)
    .bind(client)
    .bind(client)
    .bind(fetched_at)
    .execute(&db.pool)
    .await
    .unwrap();
}

/// 迁移 0072：为 0071 时期的数据回填 `is_new_client`。
///
/// 「首行」按 `(user_id, client)` 分组内的 `(fetched_at, rowid)` 排序确定：
/// 同一秒的两行由 rowid 决胜；不同 client / 不同用户各自有且只有一行置 1。
#[tokio::test]
async fn migration_0072_backfills_the_first_row_per_client() {
    let (db, user) = legacy_db().await;
    apply_version(&db, 70).await;
    apply_version(&db, 71).await;

    // 0071 时期的数据：clash 乱序插入、含同一秒的两行；singbox 同一秒两行；
    // browser 只有一行。
    insert_legacy_fetch(&db, "clash-100", &user.id, "clash", 100).await;
    insert_legacy_fetch(&db, "clash-90", &user.id, "clash", 90).await;
    insert_legacy_fetch(&db, "clash-100b", &user.id, "clash", 100).await;
    insert_legacy_fetch(&db, "singbox-50", &user.id, "singbox", 50).await;
    insert_legacy_fetch(&db, "singbox-50b", &user.id, "singbox", 50).await;
    insert_legacy_fetch(&db, "browser-200", &user.id, "browser", 200).await;

    // 升级前表里没有该列。
    let columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('subscription_fetches')")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert!(!columns.iter().any(|name| name == "is_new_client"));

    apply_version(&db, 72).await;

    let rows: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT client, fetched_at, is_new_client
         FROM subscription_fetches
         ORDER BY client, fetched_at, rowid",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![
            ("browser".into(), 200, 1),
            ("clash".into(), 90, 1),
            ("clash".into(), 100, 0),
            ("clash".into(), 100, 0),
            ("singbox".into(), 50, 1),
            ("singbox".into(), 50, 0),
        ],
        "每个 (user_id, client) 只有 (fetched_at, rowid) 首行是首次"
    );

    // 列表接口直接读回填后的列，不再按当前历史反推。
    let items = repo::subscription_fetches::list_for_user(&db.pool, &user.id, 10)
        .await
        .unwrap();
    assert_eq!(items.len(), 6);
    let flags: Vec<bool> = items.iter().map(|item| item.is_new_client).collect();
    // 最新在前：browser 200、clash 100(rowid 大)、clash 100、clash 90、singbox 50、singbox 50。
    assert_eq!(flags, vec![true, false, false, true, false, true]);

    // 升级后写入路径复用同一列：已出现过的 client 不是首次，新 client 是首次。
    assert!(!repo::subscription_fetches::record(
        &db.pool,
        repo::subscription_fetches::NewSubscriptionFetch {
            user_id: &user.id,
            short_code: &user.short_code,
            ip: Some("203.0.113.7"),
            user_agent: Some("clash/1.0"),
            client: "clash",
            target: "clash",
            fetched_at: 500,
        },
    )
    .await
    .unwrap());
    assert!(repo::subscription_fetches::record(
        &db.pool,
        repo::subscription_fetches::NewSubscriptionFetch {
            user_id: &user.id,
            short_code: &user.short_code,
            ip: Some("203.0.113.7"),
            user_agent: Some("v2rayN/6.0"),
            client: "v2rayn",
            target: "v2ray",
            fetched_at: 501,
        },
    )
    .await
    .unwrap());
}

async fn insert_legacy_login_event(
    db: &Db,
    id: &str,
    user_id: &str,
    user_agent: Option<&str>,
    created_at: i64,
) {
    sqlx::query(
        "INSERT INTO login_events
             (id, user_id, ip, user_agent, browser, os, is_new_ip, created_at)
         VALUES (?, ?, '203.0.113.7', ?, 'other', 'other', 0, ?)",
    )
    .bind(id)
    .bind(user_id)
    .bind(user_agent)
    .bind(created_at)
    .execute(&db.pool)
    .await
    .unwrap();
}

/// 迁移 0074：为 0071 时期的数据回填 `is_new_device`。
///
/// 「首见」按 `(user_id, 归一化 UA)` 分组内的 `(created_at, rowid)` 排序确定；
/// 大小写与连续空白归一后相同算同一设备；空 UA / NULL 不置 1；不同用户互不
/// 影响。升级后的写入路径复用同一判定。
#[tokio::test]
async fn migration_0074_backfills_new_device_per_normalized_user_agent() {
    let (db, user) = legacy_db().await;
    let bob = repo::users::create(
        &db.pool,
        repo::users::NewUser {
            username: "bob".into(),
            password: "password123".into(),
            role: "user".into(),
            quota_bytes: None,
            rule_template_id: None,
            subscription_template_id: None,
        },
    )
    .await
    .unwrap();
    apply_version(&db, 71).await;

    let chrome = "Mozilla/5.0 (Macintosh) Chrome/122.0";
    // 0071 时期的数据：首行、大小写变体、空白变体、同一秒的第二行、空 UA、
    // NULL UA、另一个 UA，以及另一个用户的相同 UA。
    insert_legacy_login_event(&db, "chrome-100", &user.id, Some(chrome), 100).await;
    insert_legacy_login_event(
        &db,
        "chrome-100b",
        &user.id,
        Some("mozilla/5.0 (macintosh) chrome/122.0"),
        100,
    )
    .await;
    insert_legacy_login_event(
        &db,
        "chrome-200",
        &user.id,
        Some("  Mozilla/5.0   (Macintosh)   Chrome/122.0 "),
        200,
    )
    .await;
    insert_legacy_login_event(&db, "empty-300", &user.id, Some(""), 300).await;
    insert_legacy_login_event(&db, "blank-400", &user.id, Some("   "), 400).await;
    insert_legacy_login_event(&db, "null-500", &user.id, None, 500).await;
    insert_legacy_login_event(&db, "curl-600", &user.id, Some("curl/8.5.0"), 600).await;
    insert_legacy_login_event(&db, "bob-700", &bob.id, Some(chrome), 700).await;

    // 升级前表里没有该列。
    let columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('login_events')")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert!(!columns.iter().any(|name| name == "is_new_device"));

    apply_version(&db, 74).await;

    let rows: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT id, created_at, is_new_device
         FROM login_events
         WHERE user_id = ?
         ORDER BY created_at, rowid",
    )
    .bind(&user.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![
            ("chrome-100".into(), 100, 1),
            ("chrome-100b".into(), 100, 0),
            ("chrome-200".into(), 200, 0),
            ("empty-300".into(), 300, 0),
            ("blank-400".into(), 400, 0),
            ("null-500".into(), 500, 0),
            ("curl-600".into(), 600, 1),
        ],
        "只有归一化后首次出现的非空 UA 是新设备，空 UA 一律不置"
    );

    let bob_rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT id, is_new_device FROM login_events WHERE user_id = ? ORDER BY created_at",
    )
    .bind(&bob.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        bob_rows,
        vec![("bob-700".into(), 1)],
        "同一 UA 在别的用户那里出现过，不影响本人首见"
    );

    // 升级后写入路径复用同一判定：已出现过的 UA 不再是新设备，新 UA 是。
    repo::login_events::record(
        &db.pool,
        repo::login_events::NewLoginEvent {
            user_id: &user.id,
            ip: Some("203.0.113.7"),
            user_agent: Some("MOZILLA/5.0 (MACINTOSH) CHROME/122.0"),
            browser: "Chrome",
            os: "other",
            is_new_ip: false,
            created_at: 800,
        },
    )
    .await
    .unwrap();
    repo::login_events::record(
        &db.pool,
        repo::login_events::NewLoginEvent {
            user_id: &user.id,
            ip: Some("203.0.113.7"),
            user_agent: Some("Safari/17.0"),
            browser: "Safari",
            os: "other",
            is_new_ip: false,
            created_at: 801,
        },
    )
    .await
    .unwrap();
    repo::login_events::record(
        &db.pool,
        repo::login_events::NewLoginEvent {
            user_id: &user.id,
            ip: Some("203.0.113.7"),
            user_agent: None,
            browser: "other",
            os: "other",
            is_new_ip: false,
            created_at: 802,
        },
    )
    .await
    .unwrap();

    let items = repo::login_events::list_for_user(&db.pool, &user.id, 10)
        .await
        .unwrap();
    let flags: Vec<(i64, bool)> = items
        .iter()
        .map(|item| (item.created_at, item.is_new_device))
        .collect();
    assert_eq!(
        flags,
        vec![
            (802, false),
            (801, true),
            (800, false),
            (600, true),
            (500, false),
            (400, false),
            (300, false),
            (200, false),
            (100, false),
            (100, true),
        ],
        "写入路径与回填口径一致：重复 UA / 空 UA 不是新设备"
    );
}
