//! 面板设置：白名单键 + 范围校验，全部落 `settings` 表的 key/value。
//!
//! 读取侧统一走 [`load`]：缺省、类型错误、越界、数据库读取失败都回落到默认值，
//! 保证设置表被手工改坏时登录等核心链路仍然可用。

use std::fmt;

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use sqlx::SqlitePool;

use pierwave_domain::credentials;
use pierwave_domain::remote_backup;
use pierwave_domain::repo;
use pierwave_domain::secret_box::{self, SecretKey};
use pierwave_domain::Db;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub const DEFAULT_PANEL_NAME: &str = "PierWave";
pub const DEFAULT_LOGIN_MAX_ATTEMPTS: i64 = 5;
pub const DEFAULT_LOGIN_LOCK_SECS: i64 = 900;
pub const DEFAULT_SESSION_TTL_HOURS: i64 = 720;
/// 批量 Agent 升级并发数：默认 1，上限 5。
pub const DEFAULT_AGENT_UPGRADE_CONCURRENCY: i64 = 1;
pub const MIN_AGENT_UPGRADE_CONCURRENCY: i64 = 1;
pub const MAX_AGENT_UPGRADE_CONCURRENCY: i64 = 5;
/// 公开状态页总开关：默认开启；0 = 关闭（接口返回 404）。
pub const DEFAULT_PUBLIC_STATUS_ENABLED: i64 = 1;
/// 公开状态页是否显示费用与到期：默认公开（兼容旧行为）。
///
/// 0 = 四个费用字段一律返回 `null`，并用 `billing_hidden: true` 标明
/// 「不是没配置，而是不公开」；1 = 正常返回（没配置时仍是 `null`）。
pub const DEFAULT_PUBLIC_BILLING_VISIBLE: i64 = 1;
/// 公开详情是否输出 CPU / 负载 / 内存 / 硬盘 / 网卡速率的 24h 趋势：默认**关闭**。
///
/// 资源占用能反推机器规格与负载，属于运营信息；探针页匿名可读，必须由管理员
/// 显式打开。关闭时详情的整个 `metrics_24h` 是 `null`。
pub const DEFAULT_PUBLIC_SERVER_METRICS: bool = false;
/// 公开详情是否额外输出连接数 / 进程数的 24h 趋势：默认**关闭**。
///
/// 只在 [`DEFAULT_PUBLIC_SERVER_METRICS`] 对应的总开关也打开时生效；单独打开
/// 不会让 `metrics_24h` 变成非 `null`（两个开关是「总开关 + 追加」的关系）。
pub const DEFAULT_PUBLIC_SERVER_CONN_PROCESS: bool = false;
/// 公开探针是否暴露主控所在国家：默认**关闭**。
///
/// 面板/主控所在国家是攻击者做社工、定向扫描与合规判断的第一手信息；
/// 探针页是匿名可读的，默认不公开，管理员显式打开后才输出。
pub const DEFAULT_PUBLIC_MASTER_LOCATION: bool = false;
/// 自动探测主控国家：默认开启；关闭后后台任务不再发起任何出站请求。
pub const DEFAULT_MASTER_GEO_AUTO: bool = true;
/// 默认开启的十一类告警（与后端 `AlertKind::ALL` 一致）。
///
/// `upgrade_failed` 默认开启：静默失败比噪音更贵——升级超时/失败后规则可能
/// 停在旧版本，管理员需要第一时间知道（迁移 0086 给已保存的非空列表追加）。
/// `update_available` 默认开启，与旧的 `update_check_notify` 默认值一致；
/// `backup_failed`（异地备份连续 3 次失败）默认开启——备份是数据安全底线。
/// `login_failed` / `login_new_ip` 也默认开启：前者是撞库的第一信号，后者
/// 是账号被盗用的第一信号；`subscription_new_client` 是订阅链接外泄的第一信号。
/// `server_cpu_sustained` / `server_conn_spike` 是服务器异常检测（规则见
/// `docs/SERVER-ANOMALY.md`），默认开启；顺序与后端 `AlertKind::ALL` 和前端
/// `ALERT_EVENTS` 保持一致。管理员可以在设置页单独关掉。
pub const DEFAULT_ALERT_EVENTS: &str = "server_offline,user_exhausted,chain_degraded,upgrade_failed,backup_failed,update_available,login_failed,login_new_ip,subscription_new_client,server_cpu_sustained,server_conn_spike";
/// 同类告警默认冷却 600 秒；0 = 不去抖。
pub const DEFAULT_ALERT_COOLDOWN_SECS: i64 = 600;
pub const MIN_ALERT_COOLDOWN_SECS: i64 = 0;
pub const MAX_ALERT_COOLDOWN_SECS: i64 = 86_400;
/// 版本更新检测：默认启用、每 6 小时一次；通知开关已迁到 `alert_events`
/// 的 `update_available` 事件（见迁移 0050），这里是新装实例的初值。
pub const DEFAULT_UPDATE_CHECK_ENABLED: bool = true;
/// 间隔范围与调度器共用同一份常量，避免「设置允许 1–168、调度器夹到别的值」。
pub const DEFAULT_UPDATE_CHECK_INTERVAL_HOURS: i64 = crate::updates::DEFAULT_INTERVAL_HOURS;
pub const MIN_UPDATE_CHECK_INTERVAL_HOURS: i64 = crate::updates::MIN_INTERVAL_HOURS;
pub const MAX_UPDATE_CHECK_INTERVAL_HOURS: i64 = crate::updates::MAX_INTERVAL_HOURS;
/// **兼容保留**：只给旧前端读写；通知路径已改用 `update_available` 事件。
pub const DEFAULT_UPDATE_CHECK_NOTIFY: bool = true;

/// 异地备份（WebDAV）：默认关闭；间隔与保留份数复用领域层常量，
/// 保证「设置允许的范围」与「保留策略使用的范围」永远一致。
pub const DEFAULT_BACKUP_WEBDAV_ENABLED: bool = false;
pub const DEFAULT_BACKUP_WEBDAV_INTERVAL_HOURS: i64 = remote_backup::DEFAULT_INTERVAL_HOURS;
pub const MIN_BACKUP_WEBDAV_INTERVAL_HOURS: i64 = remote_backup::MIN_INTERVAL_HOURS;
pub const MAX_BACKUP_WEBDAV_INTERVAL_HOURS: i64 = remote_backup::MAX_INTERVAL_HOURS;
pub const DEFAULT_BACKUP_WEBDAV_KEEP: i64 = remote_backup::DEFAULT_KEEP;
pub const MIN_BACKUP_WEBDAV_KEEP: i64 = remote_backup::MIN_KEEP;
pub const MAX_BACKUP_WEBDAV_KEEP: i64 = remote_backup::MAX_KEEP;
/// 用户名与密码的长度上限来自领域层，保留策略/客户端共用同一份约束。
pub const MAX_BACKUP_WEBDAV_USERNAME_CHARS: usize = remote_backup::MAX_USERNAME_CHARS;
pub const MAX_BACKUP_WEBDAV_PASSWORD_CHARS: usize = remote_backup::MAX_PASSWORD_CHARS;

pub const MAX_TELEGRAM_TOKEN_CHARS: usize = 256;
pub const MAX_TELEGRAM_CHAT_ID_CHARS: usize = 128;
/// 用户 Bot 的用户名：Telegram bot 用户名长度上限 32，去掉 `@` 后存。
pub const MAX_USER_BOT_USERNAME_CHARS: usize = 32;
/// 管理员 Bot 最多授权 10 个 chat id（群 + 个人合计）。
pub const MAX_TELEGRAM_ADMIN_CHAT_IDS: usize = 10;
/// 管理员 chat id 列表的存储上限（逗号分隔的原始串）。
pub const MAX_TELEGRAM_ADMIN_CHAT_IDS_CHARS: usize = 512;
pub const MAX_WEBHOOK_URL_CHARS: usize = 2048;
pub const MAX_ALERT_EVENTS_CHARS: usize = 256;

const PANEL_NAME_KEY: &str = "panel_name";
const LOGIN_MAX_ATTEMPTS_KEY: &str = "login_max_attempts";
const LOGIN_LOCK_SECS_KEY: &str = "login_lock_secs";
const LOGIN_IP_LOCK_ENABLED_KEY: &str = "login_ip_lock_enabled";
pub const DEFAULT_LOGIN_IP_LOCK_ENABLED: bool = false;
const SESSION_TTL_HOURS_KEY: &str = "session_ttl_hours";
const AGENT_UPGRADE_CONCURRENCY_KEY: &str = "agent_upgrade_concurrency";
const PUBLIC_STATUS_ENABLED_KEY: &str = "public_status_enabled";
const PUBLIC_BILLING_VISIBLE_KEY: &str = "public_billing_visible";
/// 公开详情是否输出 CPU / 内存 / 硬盘 24h 趋势；默认关闭。
pub const PUBLIC_SERVER_METRICS_KEY: &str = "public_server_metrics";
/// 公开详情是否追加连接数 / 进程数 24h 趋势；默认关闭，依赖总开关。
pub const PUBLIC_SERVER_CONN_PROCESS_KEY: &str = "public_server_conn_process";
/// 人工指定的主控国家/地区（ISO 3166-1 alpha-2，大写）；空 = 未设置。
pub const MASTER_COUNTRY_OVERRIDE_KEY: &str = "master_country_override";
/// 自动探测到的主控国家/地区；**只读**，由后台探测任务写入。
pub const MASTER_COUNTRY_DETECTED_KEY: &str = "master_country_detected";
/// 是否允许后台任务向外网探测主控国家；默认开启。
pub const MASTER_GEO_AUTO_KEY: &str = "master_geo_auto";
/// 自动探测使用的 trace 端点；空 = 使用内置默认地址。
pub const MASTER_GEO_URL_KEY: &str = "master_geo_url";
/// 公开探针是否暴露主控所在国家；默认关闭（面板所在国家本身是安全信息）。
pub const PUBLIC_MASTER_LOCATION_KEY: &str = "public_master_location";
const AGENT_BASE_URL_KEY: &str = "agent_base_url";
const SUBSCRIPTION_BASE_URL_KEY: &str = "subscription_base_url";
pub const TELEGRAM_BOT_TOKEN_KEY: &str = "telegram_bot_token";
pub const TELEGRAM_CHAT_ID_KEY: &str = "telegram_chat_id";
pub const TELEGRAM_ADMIN_CHAT_IDS_KEY: &str = "telegram_admin_chat_ids";
pub const TELEGRAM_BOT_ENABLED_KEY: &str = "telegram_bot_enabled";
/// 面向用户的独立 Bot Token（与管理员告警 / 命令 Bot 分开，secret）。
pub const USER_BOT_TOKEN_KEY: &str = "user_bot_token";
/// 用户 Bot 的 `@username`（不带 `@`）；空 = 由 worker 调用 getMe 后缓存。
pub const USER_BOT_USERNAME_KEY: &str = "user_bot_username";
/// 用户 Bot 总开关；默认关闭。
pub const USER_BOT_ENABLED_KEY: &str = "user_bot_enabled";
pub const WEBHOOK_URL_KEY: &str = "webhook_url";
pub const ALERT_EVENTS_KEY: &str = "alert_events";
pub const ALERT_COOLDOWN_SECS_KEY: &str = "alert_cooldown_secs";
pub const UPDATE_CHECK_ENABLED_KEY: &str = "update_check_enabled";
pub const UPDATE_CHECK_INTERVAL_HOURS_KEY: &str = "update_check_interval_hours";
pub const UPDATE_CHECK_NOTIFY_KEY: &str = "update_check_notify";
pub const BACKUP_WEBDAV_ENABLED_KEY: &str = "backup_webdav_enabled";
pub const BACKUP_WEBDAV_URL_KEY: &str = "backup_webdav_url";
pub const BACKUP_WEBDAV_USERNAME_KEY: &str = "backup_webdav_username";
pub const BACKUP_WEBDAV_PASSWORD_KEY: &str = "backup_webdav_password";
pub const BACKUP_WEBDAV_INTERVAL_HOURS_KEY: &str = "backup_webdav_interval_hours";
pub const BACKUP_WEBDAV_KEEP_KEY: &str = "backup_webdav_keep";
/// 备份是否加密（默认 true）；关闭后导出/上传明文 `.db.gz`。
pub const BACKUP_ENCRYPT_KEY: &str = "backup_encrypt";
pub const DEFAULT_BACKUP_ENCRYPT: bool = true;
/// 自动汇率缓存键；值是一段 JSON（形状见 [`pierwave_domain::fx::FxRates`]）。
pub const FX_RATES_KEY: &str = pierwave_domain::fx::FX_RATES_KEY;

/// 公开站点信息（联系方式 + 公告）的键；随其它设置一起落 `settings` 表。
pub const CONTACT_TELEGRAM_KEY: &str = "contact_telegram";
pub const CONTACT_EMAIL_KEY: &str = "contact_email";
pub const CONTACT_URL_KEY: &str = "contact_url";
pub const CONTACT_NOTE_KEY: &str = "contact_note";
pub const ANNOUNCEMENT_KEY: &str = "announcement";
pub const ANNOUNCEMENT_LEVEL_KEY: &str = "announcement_level";
/// 公告正文的更新时间（Unix 秒）：只在内容变化时由服务端写入，PATCH 不接受。
pub const ANNOUNCEMENT_UPDATED_AT_KEY: &str = "announcement_updated_at";

/// Telegram 用户名长度范围（不含 `@`）。
pub const MIN_TELEGRAM_USERNAME_CHARS: usize = 5;
pub const MAX_TELEGRAM_USERNAME_CHARS: usize = 32;
pub const MAX_CONTACT_EMAIL_CHARS: usize = 254;
pub const MAX_CONTACT_URL_CHARS: usize = 500;
/// 主控位置探测地址（`master_geo_url`）的长度上限；与联系方式链接同口径。
pub const MAX_MASTER_GEO_URL_CHARS: usize = MAX_CONTACT_URL_CHARS;
/// 联系备注最多 120 个字符。
pub const MAX_CONTACT_NOTE_CHARS: usize = 120;
/// 公告正文最多 2000 个字符。
pub const MAX_ANNOUNCEMENT_CHARS: usize = 2000;
/// 公告等级默认值；公开端点只允许 `info` / `warning`。
pub const DEFAULT_ANNOUNCEMENT_LEVEL: &str = "info";

/// 设置页的白名单键；新增键必须同时改这里和 `docs/PLAN.md`。
#[derive(Clone, PartialEq, Eq)]
pub struct Settings {
    pub panel_name: String,
    pub login_max_attempts: i64,
    pub login_lock_secs: i64,
    /// 同一 IP 跨账号失败是否锁定整个 IP（包含管理员）。默认开启（现有策略）；
    /// 关闭后仍保留账号级与 (用户名, IP) 限制。
    pub login_ip_lock_enabled: bool,
    pub session_ttl_hours: i64,
    pub agent_upgrade_concurrency: i64,
    /// 0 = 关闭公开状态页；1 = 开启。
    pub public_status_enabled: i64,
    /// 0 = 公开页隐藏费用与到期；1 = 公开（默认）。
    pub public_billing_visible: i64,
    /// 是否在公开详情输出 CPU / 负载 / 内存 / 硬盘 / 网卡速率的 24h 趋势；
    /// 默认 `false`。
    ///
    /// 对应 `metrics_24h` 的总开关：关闭时整个 `metrics_24h` 为 `null`，
    /// 连连接数 / 进程数也一并隐藏。
    pub public_server_metrics: bool,
    /// 是否在公开详情的 `metrics_24h` 里追加连接数 / 进程数；默认 `false`。
    ///
    /// 只在 `public_server_metrics = true` 时有意义：总开关关闭时这两个数组
    /// 即使开了也不会出现。
    pub public_server_conn_process: bool,
    /// 人工指定的主控国家/地区代码（ISO 3166-1 alpha-2，统一大写）；空 = 未设置。
    ///
    /// **手动优先**：非空时它的优先级高于自动探测结果；只用于公开探针页的
    /// `summary.master_country_code`，不参与调度、鉴权或服务器筛选。
    pub master_country_override: String,
    /// 自动探测到的主控国家/地区代码；**只读**，由后台任务写入 `settings`。
    ///
    /// 探测失败/离线/响应非法时保留上一次成功的值，绝不覆盖为空。持久化在
    /// `settings` 表里，所以主控重启后仍然保留，不需要重新探测。
    pub master_country_detected: String,
    /// 是否允许后台任务向外网探测主控国家；默认 `true`。
    ///
    /// 关闭后不再发起任何出站请求，已探测到的值保留（作为清除人工 override
    /// 后的回退），不会因为关闭探测而被清空。
    pub master_geo_auto: bool,
    /// 自动探测使用的 trace 端点；空 = 使用内置默认地址。
    ///
    /// 只接受 `https://`；自定义端点同样只发一次 GET，不携带任何本机/用户数据。
    pub master_geo_url: String,
    /// 公开探针页是否输出有效主控国家；默认 `false`。
    ///
    /// 关闭时公开响应的 `summary.master_country_code` 恒为 `null`，即使已经
    /// 配置了 override 或探测到了国家也不泄漏。打开后只在有效国家非空时输出。
    pub public_master_location: bool,
    /// Agent 纳管地址（安装命令、升级包 URL）；空 = 按请求头推导。
    pub agent_base_url: String,
    /// 订阅地址（订阅链接、二维码）；空 = 回退到 `agent_base_url`，再为空才看请求头。
    pub subscription_base_url: String,
    /// 空 = 不启用 Telegram。
    pub telegram_bot_token: String,
    /// 空 = 不启用 Telegram；与 token 必须同时配置。
    pub telegram_chat_id: String,
    /// 管理员 Bot 允许的 chat id，逗号或换行分隔（1..=10 个）；空 = 不授权任何人。
    ///
    /// 只对这里列出的 chat 生效：其它 chat 发来的命令一律回「未授权」，
    /// 不读取任何业务数据。存储的是规范化后的串（trim、去重、逗号连接）。
    pub telegram_admin_chat_ids: String,
    /// 管理员 Bot 长轮询总开关；默认关闭。
    ///
    /// 必须同时满足 `enabled = true`、token 非空、管理员列表非空才会真正拉起
    /// 长轮询任务；三个条件缺一个都按「未启用」处理。
    pub telegram_bot_enabled: bool,
    /// 面向用户的独立 Bot Token。**只在本进程内使用，绝不出现在 `as_json()` /
    /// 日志里**；空 = 未配置。
    pub user_bot_token: String,
    /// 用户 Bot 的 `@username`（不带 `@`）；空 = 尚未通过 getMe 缓存。
    ///
    /// 只用于拼 Telegram 深链；不是凭据。管理员可以读写，用户 API 只通过
    /// `bind-code` 的 `deep_link` 间接使用它。
    pub user_bot_username: String,
    /// 用户 Bot 长轮询 / outbox 发送总开关；默认关闭。
    pub user_bot_enabled: bool,
    /// 空 = 不启用 Webhook。
    ///
    /// 旧版本允许 `http://`，升级后仍原样保留（管理员可在设置页看到打码后的
    /// 原值并改成 https），但 `webhook_url_invalid = true` 时不会投递真实告警。
    pub webhook_url: String,
    /// 库里保存的 Webhook 不符合当前 `https://` 校验（典型：升级前遗留的
    /// `http://`）。保留原值用于展示与修改，但不允许作为告警投递渠道。
    pub webhook_url_invalid: bool,
    /// 逗号分隔的事件名；规范化后存储（去重、固定顺序）。
    pub alert_events: String,
    /// 同类告警冷却秒数；0 = 不去抖。
    pub alert_cooldown_secs: i64,
    /// 版本更新检测总开关；关闭后调度器不再请求 GitHub。
    pub update_check_enabled: bool,
    /// 检测间隔（小时），1–168；默认 6。
    pub update_check_interval_hours: i64,
    /// **兼容保留**：发现新版本是否通知，已迁到 `alert_events` 的
    /// `update_available` 事件（唯一事实来源）。这里仍读写该键，避免旧前端
    /// 报 `settings.unknown_key`；通知路径不再读它，迁移 0050 只读一次。
    pub update_check_notify: bool,
    /// 异地备份（WebDAV）总开关；开启后调度器按间隔上传。
    pub backup_webdav_enabled: bool,
    /// WebDAV 目录地址；空 = 未配置。
    ///
    /// 升级前允许 `http://`，升级后仍**保留原值**供管理员查看与修改，但
    /// `backup_webdav_url_invalid = true` 时不会用于真实备份（也不会被当作
    /// 「未配置」静默吞掉）。
    pub backup_webdav_url: String,
    /// 库里保存的 WebDAV 地址不符合当前 `https://` 校验（典型：升级前遗留的
    /// `http://`）。与 Webhook 同一条安全线：保留原值用于展示与修改。
    pub backup_webdav_url_invalid: bool,
    /// WebDAV 用户名；空 = 匿名（多数服务器会拒绝）。
    pub backup_webdav_username: String,
    /// WebDAV 密码。**只在本进程内使用，绝不出现在 `as_json()` / 日志里。**
    pub backup_webdav_password: String,
    /// 上传间隔（小时），1–168，默认 24。
    pub backup_webdav_interval_hours: i64,
    /// 远端保留份数，1–30，默认 7。
    pub backup_webdav_keep: i64,
    /// 备份产物是否加密；默认 true。关闭后导出与异地备份都是明文 `.db.gz`。
    pub backup_encrypt: bool,
    /// 自动汇率缓存（`fx_rates` 的 JSON 文本）。
    ///
    /// GET 以**字符串**回显（与 `settings` 表其它值同形），前端 `JSON.parse`
    /// 后使用；空串 = 从未抓到过。PATCH 接受对象或 JSON 字符串，统一规范化后
    /// 再落库，并把手动覆盖时间写进 `fetched_at`。
    pub fx_rates: String,
    /// 当前汇率缓存的抓取/覆盖时间（Unix 秒）；0 = 从未抓到过。
    /// 只读：由 `fx_rates.fetched_at` 派生，PATCH 不接受该键。
    pub fx_rates_updated_at: i64,
    /// 对外 Telegram 联系方式，统一存 `@name`；空 = 未填写。
    pub contact_telegram: String,
    /// 对外邮箱；空 = 未填写。
    pub contact_email: String,
    /// 对外链接（必须是 `https://`）；空 = 未填写。
    pub contact_url: String,
    /// 联系方式旁的补充说明（≤120 字符）；空 = 未填写。
    pub contact_note: String,
    /// 公告正文（≤2000 字符）；空 = 没有公告（公开端点返回 `null`）。
    pub announcement: String,
    /// 公告等级：`info` / `warning`；默认 `info`。
    pub announcement_level: String,
    /// 公告正文最近一次变化的时间（Unix 秒）；0 = 从未写过公告。
    ///
    /// 服务端维护：只有 [`ANNOUNCEMENT_KEY`] 的值变化时才更新，内容没变
    /// （例如只改等级或重复保存同一段文字）保持原值。PATCH 不接受该键。
    pub announcement_updated_at: i64,
    /// 只在本进程内使用：秘密设置解密失败时的可读原因（不含密钥/密文）。
    /// 不下发给前端（`as_json` 不包含）；GET /settings 把它转成 `secret_errors`
    /// 标记，后台任务则转成 [`SecretError`]。
    pub secret_error: Option<String>,
    /// 只在本进程内使用：本次读取中解不开的秘密键名（不含值）。
    ///
    /// 设置页的逃生路径用它判断「哪些秘密可以重填」；同样不进 `as_json`。
    pub secret_broken_keys: Vec<&'static str>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            panel_name: DEFAULT_PANEL_NAME.to_string(),
            login_max_attempts: DEFAULT_LOGIN_MAX_ATTEMPTS,
            login_lock_secs: DEFAULT_LOGIN_LOCK_SECS,
            login_ip_lock_enabled: DEFAULT_LOGIN_IP_LOCK_ENABLED,
            session_ttl_hours: DEFAULT_SESSION_TTL_HOURS,
            agent_upgrade_concurrency: DEFAULT_AGENT_UPGRADE_CONCURRENCY,
            public_status_enabled: DEFAULT_PUBLIC_STATUS_ENABLED,
            public_billing_visible: DEFAULT_PUBLIC_BILLING_VISIBLE,
            public_server_metrics: DEFAULT_PUBLIC_SERVER_METRICS,
            public_server_conn_process: DEFAULT_PUBLIC_SERVER_CONN_PROCESS,
            master_country_override: String::new(),
            master_country_detected: String::new(),
            master_geo_auto: DEFAULT_MASTER_GEO_AUTO,
            master_geo_url: String::new(),
            public_master_location: DEFAULT_PUBLIC_MASTER_LOCATION,
            agent_base_url: String::new(),
            subscription_base_url: String::new(),
            telegram_bot_token: String::new(),
            telegram_chat_id: String::new(),
            telegram_admin_chat_ids: String::new(),
            telegram_bot_enabled: false,
            user_bot_token: String::new(),
            user_bot_username: String::new(),
            user_bot_enabled: false,
            webhook_url: String::new(),
            webhook_url_invalid: false,
            alert_events: DEFAULT_ALERT_EVENTS.to_string(),
            alert_cooldown_secs: DEFAULT_ALERT_COOLDOWN_SECS,
            update_check_enabled: DEFAULT_UPDATE_CHECK_ENABLED,
            update_check_interval_hours: DEFAULT_UPDATE_CHECK_INTERVAL_HOURS,
            update_check_notify: DEFAULT_UPDATE_CHECK_NOTIFY,
            backup_webdav_enabled: DEFAULT_BACKUP_WEBDAV_ENABLED,
            backup_webdav_url: String::new(),
            backup_webdav_url_invalid: false,
            backup_webdav_username: String::new(),
            backup_webdav_password: String::new(),
            backup_webdav_interval_hours: DEFAULT_BACKUP_WEBDAV_INTERVAL_HOURS,
            backup_webdav_keep: DEFAULT_BACKUP_WEBDAV_KEEP,
            backup_encrypt: DEFAULT_BACKUP_ENCRYPT,
            fx_rates: String::new(),
            fx_rates_updated_at: 0,
            contact_telegram: String::new(),
            contact_email: String::new(),
            contact_url: String::new(),
            contact_note: String::new(),
            announcement: String::new(),
            announcement_level: DEFAULT_ANNOUNCEMENT_LEVEL.to_string(),
            announcement_updated_at: 0,
            secret_error: None,
            secret_broken_keys: Vec::new(),
        }
    }
}

/// 手写 `Debug`：凭据/授权字段永远不进入日志、panic 信息或测试快照。
impl fmt::Debug for Settings {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        const REDACTED: &str = "<redacted>";
        formatter
            .debug_struct("Settings")
            .field("panel_name", &self.panel_name)
            .field("login_max_attempts", &self.login_max_attempts)
            .field("login_lock_secs", &self.login_lock_secs)
            .field("login_ip_lock_enabled", &self.login_ip_lock_enabled)
            .field("session_ttl_hours", &self.session_ttl_hours)
            .field("agent_upgrade_concurrency", &self.agent_upgrade_concurrency)
            .field("public_status_enabled", &self.public_status_enabled)
            .field("public_billing_visible", &self.public_billing_visible)
            .field("public_server_metrics", &self.public_server_metrics)
            .field(
                "public_server_conn_process",
                &self.public_server_conn_process,
            )
            .field("master_country_override", &self.master_country_override)
            .field("master_country_detected", &self.master_country_detected)
            .field("master_geo_auto", &self.master_geo_auto)
            .field("master_geo_url", &self.master_geo_url)
            .field("public_master_location", &self.public_master_location)
            .field("agent_base_url", &self.agent_base_url)
            .field("subscription_base_url", &self.subscription_base_url)
            // 秘密/授权字段：两个 Bot Token、WebDAV 密码、Webhook 地址（常带
            // token）、管理员 chat id 列表（授权名单）。
            .field("telegram_bot_token", &REDACTED)
            .field("telegram_chat_id", &self.telegram_chat_id)
            .field("telegram_admin_chat_ids", &REDACTED)
            .field("telegram_bot_enabled", &self.telegram_bot_enabled)
            // 用户 Bot Token 与管理员 Token 同为凭据；用户名不是秘密。
            .field("user_bot_token", &REDACTED)
            .field("user_bot_username", &self.user_bot_username)
            .field("user_bot_enabled", &self.user_bot_enabled)
            .field("webhook_url", &REDACTED)
            .field("alert_events", &self.alert_events)
            .field("alert_cooldown_secs", &self.alert_cooldown_secs)
            .field("update_check_enabled", &self.update_check_enabled)
            .field(
                "update_check_interval_hours",
                &self.update_check_interval_hours,
            )
            .field("update_check_notify", &self.update_check_notify)
            .field("backup_webdav_enabled", &self.backup_webdav_enabled)
            .field("backup_webdav_url", &self.backup_webdav_url)
            .field("backup_webdav_url_invalid", &self.backup_webdav_url_invalid)
            .field("backup_webdav_username", &self.backup_webdav_username)
            .field("backup_webdav_password", &REDACTED)
            .field(
                "backup_webdav_interval_hours",
                &self.backup_webdav_interval_hours,
            )
            .field("backup_webdav_keep", &self.backup_webdav_keep)
            .field("backup_encrypt", &self.backup_encrypt)
            .field("fx_rates", &self.fx_rates)
            .field("fx_rates_updated_at", &self.fx_rates_updated_at)
            .field("contact_telegram", &self.contact_telegram)
            .field("contact_email", &self.contact_email)
            .field("contact_url", &self.contact_url)
            .field("contact_note", &self.contact_note)
            .field("announcement", &self.announcement)
            .field("announcement_level", &self.announcement_level)
            .field("announcement_updated_at", &self.announcement_updated_at)
            .field("secret_error", &self.secret_error)
            .field("secret_broken_keys", &self.secret_broken_keys)
            .finish()
    }
}

impl Settings {
    pub fn session_ttl_secs(&self) -> i64 {
        self.session_ttl_hours.saturating_mul(3600)
    }

    /// 当前有效的主控国家：人工 override 优先，否则回退自动探测结果。
    ///
    /// 两个值在读取时都已经过 [`normalize_master_country_code`] 归一（大写/空串），
    /// 这里只做优先级选择；返回 `None` 表示「未设置且未探测到」。
    pub fn effective_master_country_code(&self) -> Option<&str> {
        let manual = self.master_country_override.trim();
        if !manual.is_empty() {
            return Some(manual);
        }
        let detected = self.master_country_detected.trim();
        if detected.is_empty() {
            None
        } else {
            Some(detected)
        }
    }

    pub fn as_json(&self) -> Value {
        json!({
            "panel_name": self.panel_name,
            "login_max_attempts": self.login_max_attempts,
            "login_lock_secs": self.login_lock_secs,
            "login_ip_lock_enabled": self.login_ip_lock_enabled,
            "session_ttl_hours": self.session_ttl_hours,
            "agent_upgrade_concurrency": self.agent_upgrade_concurrency,
            "public_status_enabled": self.public_status_enabled,
            "public_billing_visible": self.public_billing_visible,
            "public_server_metrics": self.public_server_metrics,
            "public_server_conn_process": self.public_server_conn_process,
            // 主控位置：人工 override 与自动探测结果分开展示；`detected`
            // 只读，前端按「override 非空 ? override : detected」得到有效值。
            // 是否对外公开由 `public_master_location` 单独决定。
            "master_country_override": self.master_country_override,
            "master_country_detected": self.master_country_detected,
            "master_geo_auto": self.master_geo_auto,
            "master_geo_url": self.master_geo_url,
            "public_master_location": self.public_master_location,
            "agent_base_url": self.agent_base_url,
            "subscription_base_url": self.subscription_base_url,
            // Token 与 WebDAV 密码同一语义：永远不回显，只告诉前端「已保存」。
            "telegram_bot_token": "",
            "telegram_bot_has_token": !self.telegram_bot_token.is_empty(),
            "telegram_chat_id": self.telegram_chat_id,
            "telegram_admin_chat_ids": self.telegram_admin_chat_ids,
            "telegram_bot_enabled": self.telegram_bot_enabled,
            // 用户 Bot Token 与管理员 Token 同语义：永不回显，只告诉前端「已保存」。
            "user_bot_token": "",
            "user_bot_has_token": !self.user_bot_token.is_empty(),
            "user_bot_username": self.user_bot_username,
            "user_bot_enabled": self.user_bot_enabled,
            // Webhook 地址常把 token 直接放在 path/query 里，和 Token/密码一样
            // 永远不回显；只告诉前端「已保存」，留空保存表示保持不变。
            // 与旧版相同的白名单契约：合法 Webhook 地址永不回显；
            // 旧库里不符合 https:// 的地址保留原值并以打码形式回显，让管理员
            // 能看出是哪一条并就地修改（has_url 仍准确反映「库里有值」）。
            "webhook_url": "",
            "webhook_has_url": !self.webhook_url.is_empty(),
            "webhook_invalid": self.webhook_url_invalid,
            "webhook_needs_https": self.webhook_url_invalid
                && self.webhook_url.trim().to_ascii_lowercase().starts_with("http://"),
            "webhook_url_masked": if self.webhook_url_invalid && !self.webhook_url.trim().is_empty() {
                crate::alerts::masked_webhook_url(self.webhook_url.trim())
            } else {
                String::new()
            },
            "alert_events": self.alert_events,
            "alert_cooldown_secs": self.alert_cooldown_secs,
            "update_check_enabled": self.update_check_enabled,
            "update_check_interval_hours": self.update_check_interval_hours,
            "update_check_notify": self.update_check_notify,
            "backup_webdav_enabled": self.backup_webdav_enabled,
            "backup_webdav_url": self.backup_webdav_url,
            "backup_webdav_url_invalid": self.backup_webdav_url_invalid,
            "backup_webdav_url_needs_https": self.backup_webdav_url_invalid
                && self
                    .backup_webdav_url
                    .trim()
                    .to_ascii_lowercase()
                    .starts_with("http://"),
            "backup_webdav_username": self.backup_webdav_username,
            // 密码永远不回显：只告诉前端「已保存」，留空保存表示保持不变。
            "backup_webdav_password": "",
            "backup_webdav_has_password": !self.backup_webdav_password.is_empty(),
            "backup_webdav_interval_hours": self.backup_webdav_interval_hours,
            "backup_webdav_keep": self.backup_webdav_keep,
            // 关闭加密时前端需要明确提示：产物是明文，泄漏即可读全部业务数据。
            "backup_encrypt": self.backup_encrypt,
            // 汇率缓存用字符串回显（与 settings 表的 key/value TEXT 同形）；
            // `fx_rates_updated_at` 是只读派生值（= fx_rates.fetched_at）。
            "fx_rates": self.fx_rates,
            "fx_rates_updated_at": self.fx_rates_updated_at,
            // 公开站点信息（联系方式 + 公告）：设置页回显当前生效值，
            // `announcement_updated_at` 是服务端维护的只读时间戳。
            "contact_telegram": self.contact_telegram,
            "contact_email": self.contact_email,
            "contact_url": self.contact_url,
            "contact_note": self.contact_note,
            "announcement": self.announcement,
            "announcement_level": self.announcement_level,
            "announcement_updated_at": self.announcement_updated_at,
        })
    }
}

/// 公开站点信息：**只**包含联系方式和公告，不碰任何秘密或 token。
///
/// 公开端点 `GET /api/v1/public/site` 从 SettingsCache 的已加载快照派生
/// [`SiteInfo`]，响应只序列化白名单字段。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteInfo {
    pub contact_telegram: String,
    pub contact_email: String,
    pub contact_url: String,
    pub contact_note: String,
    pub announcement: String,
    pub announcement_level: String,
    pub announcement_updated_at: i64,
}

impl Default for SiteInfo {
    fn default() -> Self {
        Self {
            contact_telegram: String::new(),
            contact_email: String::new(),
            contact_url: String::new(),
            contact_note: String::new(),
            announcement: String::new(),
            announcement_level: DEFAULT_ANNOUNCEMENT_LEVEL.to_string(),
            announcement_updated_at: 0,
        }
    }
}

impl SiteInfo {
    /// 从已加载的 [`Settings`] 派生公开站点信息：字段已经过同样的规范化，
    /// 不额外查库 / 不解密秘密。`GET /api/v1/public/site` 走 SettingsCache。
    pub fn from_settings(settings: &Settings) -> Self {
        Self {
            contact_telegram: settings.contact_telegram.clone(),
            contact_email: settings.contact_email.clone(),
            contact_url: settings.contact_url.clone(),
            contact_note: settings.contact_note.clone(),
            announcement: settings.announcement.clone(),
            announcement_level: settings.announcement_level.clone(),
            announcement_updated_at: settings.announcement_updated_at,
        }
    }
}

/// 读取当前生效设置；任何单个键异常都只影响它自己。
///
/// 秘密设置（`telegram_bot_token` 等）在库里是 `enc:v1:` 密文，这里透明解密；
/// 解密失败不会静默成空串，而是记录到 `secret_error` / `secret_broken_keys`，
/// 由 [`get`] 在 200 响应里标记；后台任务通过
/// [`crate::state::SettingsCache::get_or_load_for_background`] 拿到
/// [`SecretError`]。GET 不能因此整体 400：设置页要能看到并重填坏掉的键。
pub async fn load(db: &Db) -> Settings {
    load_inner(&db.pool, db.secret_key()).await
}

/// 用调用方给的主密钥从任意连接池读设置。
///
/// 恢复预览要在**不替换当前库**的前提下读取候选备份的设置，所以不能走
/// [`load`]（它固定使用主控当前的库）。解密失败仍然只标记键名。
pub async fn load_from_pool(pool: &SqlitePool, key: &SecretKey) -> Settings {
    load_inner(pool, key).await
}

/// 恢复预览：列出恢复后会变化的设置键（只列值不同的键）。
///
/// 秘密键（`telegram_bot_token` / `backup_webdav_password` / `webhook_url`）只
/// 出键名并把 `before` / `after` 置为 `null`，绝不把明文或密文写进响应。
/// `before` = 当前生效值，`after` = 恢复后将生效的值。
pub fn restore_diff(before: &Settings, after: &Settings) -> Vec<Value> {
    let mut changes: Vec<Value> = Vec::new();

    macro_rules! value_change {
        ($key:literal, $field:ident) => {
            if before.$field != after.$field {
                changes.push(json!({
                    "key": $key,
                    "before": before.$field,
                    "after": after.$field,
                }));
            }
        };
    }

    macro_rules! secret_change {
        ($key:literal, $field:ident) => {
            if before.$field != after.$field {
                changes.push(json!({
                    "key": $key,
                    "before": Value::Null,
                    "after": Value::Null,
                    "secret": true,
                }));
            }
        };
    }

    value_change!("panel_name", panel_name);
    value_change!("login_max_attempts", login_max_attempts);
    value_change!("login_lock_secs", login_lock_secs);
    value_change!("login_ip_lock_enabled", login_ip_lock_enabled);
    value_change!("session_ttl_hours", session_ttl_hours);
    value_change!("agent_upgrade_concurrency", agent_upgrade_concurrency);
    value_change!("public_status_enabled", public_status_enabled);
    value_change!("public_billing_visible", public_billing_visible);
    value_change!("public_server_metrics", public_server_metrics);
    value_change!("public_server_conn_process", public_server_conn_process);
    value_change!("master_country_override", master_country_override);
    value_change!("master_country_detected", master_country_detected);
    value_change!("master_geo_auto", master_geo_auto);
    value_change!("master_geo_url", master_geo_url);
    value_change!("public_master_location", public_master_location);
    value_change!("agent_base_url", agent_base_url);
    value_change!("subscription_base_url", subscription_base_url);
    value_change!("telegram_chat_id", telegram_chat_id);
    value_change!("telegram_admin_chat_ids", telegram_admin_chat_ids);
    value_change!("telegram_bot_enabled", telegram_bot_enabled);
    value_change!("user_bot_username", user_bot_username);
    value_change!("user_bot_enabled", user_bot_enabled);
    value_change!("alert_events", alert_events);
    value_change!("alert_cooldown_secs", alert_cooldown_secs);
    value_change!("update_check_enabled", update_check_enabled);
    value_change!("update_check_interval_hours", update_check_interval_hours);
    value_change!("update_check_notify", update_check_notify);
    value_change!("backup_webdav_enabled", backup_webdav_enabled);
    value_change!("backup_webdav_url", backup_webdav_url);
    value_change!("backup_webdav_username", backup_webdav_username);
    value_change!("backup_webdav_interval_hours", backup_webdav_interval_hours);
    value_change!("backup_webdav_keep", backup_webdav_keep);
    value_change!("backup_encrypt", backup_encrypt);
    value_change!("fx_rates", fx_rates);
    value_change!("contact_telegram", contact_telegram);
    value_change!("contact_email", contact_email);
    value_change!("contact_url", contact_url);
    value_change!("contact_note", contact_note);
    value_change!("announcement", announcement);
    value_change!("announcement_level", announcement_level);
    value_change!("announcement_updated_at", announcement_updated_at);

    secret_change!("telegram_bot_token", telegram_bot_token);
    secret_change!("user_bot_token", user_bot_token);
    secret_change!("backup_webdav_password", backup_webdav_password);
    secret_change!("webhook_url", webhook_url);

    changes
}

/// 后台路径的秘密解密错误：带可读文案与**键名**（不含值）。
///
/// 定时备份、告警、Telegram Bot、手动异地备份都统一用它，避免每条路径
/// 各自把「解不开」当成「未配置」或静默跳过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretError {
    pub message: String,
    pub keys: Vec<&'static str>,
}

impl SecretError {
    /// 本次解不开的秘密里是否包含 `key`。
    ///
    /// 后台任务只应因**自己依赖的**键坏掉而失败：例如 Telegram Bot 只关心
    /// `telegram_bot_token`，Webhook 或 WebDAV 密码坏了不该把它停掉。
    pub fn has(&self, key: &str) -> bool {
        self.keys.contains(&key)
    }
}

impl fmt::Display for SecretError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SecretError {}

/// 后台任务读取设置的原始契约（任一秘密解不开就返回 [`SecretError`]）。
///
/// 生产后台任务已统一走 [`crate::state::SettingsCache::get_or_load_for_background`]
/// 共享缓存；这里保留同语义的直接读库版本，供测试对照 SecretError 契约
/// （只含键名、不含值）。需要部分设置做优雅降级时，调用方可以同时用
/// [`load`] 读取仍可用的字段，但必须记录这里的错误。
#[cfg(test)]
pub async fn load_for_background(db: &Db) -> Result<Settings, SecretError> {
    let settings = load_inner(&db.pool, db.secret_key()).await;
    match settings.secret_error.clone() {
        Some(message) => Err(SecretError {
            message,
            keys: settings.secret_broken_keys,
        }),
        None => Ok(settings),
    }
}

/// 一次性读出的 `settings` 键值快照。
///
/// 设置页的公开读取路径原来对每个键各发一条 `SELECT`（约 36 条）；这里在
/// [`load_inner`] 开头只执行一次 `SELECT key, value FROM settings`，之后所有
/// 读取 / 解密都在内存里完成。数据库读失败时退化为空快照（所有键回落默认
/// 值），与原来「单键读失败回落默认值」的可用性语义一致。
struct SettingRows {
    values: std::collections::HashMap<String, String>,
}

impl SettingRows {
    async fn load(pool: &SqlitePool) -> Self {
        match repo::settings::list(pool).await {
            Ok(rows) => Self {
                values: rows.into_iter().collect(),
            },
            Err(error) => {
                tracing::warn!(error = %error, "批量读取设置失败，整份设置回落默认值");
                Self {
                    values: std::collections::HashMap::new(),
                }
            }
        }
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }
}

/// 解密失败的统一文案：只说明「主密钥不匹配或密文损坏」，不包含任何值。
fn secret_decrypt_error() -> String {
    "已保存的秘密设置无法用当前主密钥解密：请恢复写入时使用的 data/secret.key 或 \
     PIERWAVE_SECRET_KEY / Stored secrets cannot be decrypted with the current master \
     key; restore the original data/secret.key or PIERWAVE_SECRET_KEY"
        .to_string()
}

/// 读取当前实例的订阅派生 secret；解不开时映射成可翻译的 503。
///
/// `credentials::master_secret` 只会在 `hmac_secret_v1` 无法用当前主密钥解密
/// （或数据库读写失败）时返回错误。前者是真实故障：订阅、`/me` 与期望态
/// 都依赖它，不能把裸 500 甩给用户。错误里只出现键名，绝不带密文/明文。
pub async fn subscription_secret(state: &AppState) -> AppResult<String> {
    match credentials::master_secret(&state.db.pool, state.db.secret_key()).await {
        Ok(secret) => Ok(secret),
        Err(error) => {
            tracing::error!(
                key = credentials::MASTER_SECRET_KEY,
                error = %error,
                "订阅派生 secret 无法读取"
            );
            Err(AppError::service_unavailable(
                "settings.secret_decrypt_failed",
                Some(json!({ "keys": [credentials::MASTER_SECRET_KEY] })),
                secret_decrypt_error(),
            ))
        }
    }
}

async fn load_inner(pool: &SqlitePool, master: &SecretKey) -> Settings {
    let defaults = Settings::default();
    // 只在这里读一次库；下面所有 helper 都从同一份快照取值。
    let rows = SettingRows::load(pool).await;
    // 三个用户可见秘密需要透明解密。
    let (telegram_bot_token, mut secret_error, token_broken) = read_secret_text(
        &rows,
        master,
        TELEGRAM_BOT_TOKEN_KEY,
        "",
        normalize_telegram_token,
    )
    .await;
    let (webhook_url, webhook_url_invalid, error, webhook_broken) =
        read_webhook_setting(&rows, master).await;
    secret_error = secret_error.or(error);
    // 与 Webhook 同一条安全线：旧版遗留的 `http://`（或其它非法值）必须保留
    // 原值并标记 invalid，不能回落到空串让管理员以为从未配置过。
    let backup_webdav_url = read_webdav_url_setting(&rows).await;
    let (backup_webdav_password, error, password_broken) =
        read_secret_text(&rows, master, BACKUP_WEBDAV_PASSWORD_KEY, "", |raw| {
            Ok(raw.to_string())
        })
        .await;
    secret_error = secret_error.or(error);
    let (user_bot_token, error, user_bot_token_broken) = read_secret_text(
        &rows,
        master,
        USER_BOT_TOKEN_KEY,
        "",
        normalize_telegram_token,
    )
    .await;
    secret_error = secret_error.or(error);
    // 内部 hmac_secret_v1 不返回给前端，但必须参与健康检查：否则它单独坏掉时
    // 设置页显示健康，而订阅 / 用户摘要 / 期望态全部 500。
    let (hmac_broken, error) =
        probe_secret_setting(&rows, master, credentials::MASTER_SECRET_KEY).await;
    secret_error = secret_error.or(error);
    let mut secret_broken_keys = Vec::new();
    for (broken, key) in [
        (token_broken, TELEGRAM_BOT_TOKEN_KEY),
        (webhook_broken, WEBHOOK_URL_KEY),
        (password_broken, BACKUP_WEBDAV_PASSWORD_KEY),
        (hmac_broken, credentials::MASTER_SECRET_KEY),
        (user_bot_token_broken, USER_BOT_TOKEN_KEY),
    ] {
        if broken {
            secret_broken_keys.push(key);
        }
    }

    // 汇率缓存不是秘密，但必须校验形状：手工改库/旧版本残留的坏 JSON 不能
    // 让设置页 500，按「未配置」处理并告警即可。
    let (fx_rates, fx_rates_updated_at) = read_fx_rates(&rows).await;
    let site = read_site_info(&rows).await;

    Settings {
        panel_name: read_panel_name(&rows).await,
        login_max_attempts: read_int(
            &rows,
            LOGIN_MAX_ATTEMPTS_KEY,
            1,
            20,
            defaults.login_max_attempts,
        )
        .await,
        login_lock_secs: read_int(
            &rows,
            LOGIN_LOCK_SECS_KEY,
            60,
            86400,
            defaults.login_lock_secs,
        )
        .await,
        login_ip_lock_enabled: read_bool(
            &rows,
            LOGIN_IP_LOCK_ENABLED_KEY,
            defaults.login_ip_lock_enabled,
        )
        .await,
        session_ttl_hours: read_int(
            &rows,
            SESSION_TTL_HOURS_KEY,
            1,
            720,
            defaults.session_ttl_hours,
        )
        .await,
        agent_upgrade_concurrency: read_int(
            &rows,
            AGENT_UPGRADE_CONCURRENCY_KEY,
            MIN_AGENT_UPGRADE_CONCURRENCY,
            MAX_AGENT_UPGRADE_CONCURRENCY,
            defaults.agent_upgrade_concurrency,
        )
        .await,
        public_status_enabled: read_int(
            &rows,
            PUBLIC_STATUS_ENABLED_KEY,
            0,
            1,
            defaults.public_status_enabled,
        )
        .await,
        public_billing_visible: read_int(
            &rows,
            PUBLIC_BILLING_VISIBLE_KEY,
            0,
            1,
            defaults.public_billing_visible,
        )
        .await,
        public_server_metrics: read_bool(
            &rows,
            PUBLIC_SERVER_METRICS_KEY,
            defaults.public_server_metrics,
        )
        .await,
        public_server_conn_process: read_bool(
            &rows,
            PUBLIC_SERVER_CONN_PROCESS_KEY,
            defaults.public_server_conn_process,
        )
        .await,
        master_country_override: read_text(
            &rows,
            MASTER_COUNTRY_OVERRIDE_KEY,
            "",
            normalize_master_country_code,
        )
        .await,
        master_country_detected: read_text(
            &rows,
            MASTER_COUNTRY_DETECTED_KEY,
            "",
            normalize_master_country_code,
        )
        .await,
        master_geo_auto: read_bool(&rows, MASTER_GEO_AUTO_KEY, defaults.master_geo_auto).await,
        master_geo_url: read_text(&rows, MASTER_GEO_URL_KEY, "", normalize_master_geo_url).await,
        public_master_location: read_bool(
            &rows,
            PUBLIC_MASTER_LOCATION_KEY,
            defaults.public_master_location,
        )
        .await,
        agent_base_url: read_text(&rows, AGENT_BASE_URL_KEY, "", normalize_public_base_url).await,
        subscription_base_url: read_text(
            &rows,
            SUBSCRIPTION_BASE_URL_KEY,
            "",
            normalize_public_base_url,
        )
        .await,
        telegram_bot_token,
        telegram_chat_id: read_text(&rows, TELEGRAM_CHAT_ID_KEY, "", normalize_telegram_chat_id)
            .await,
        telegram_admin_chat_ids: read_text(
            &rows,
            TELEGRAM_ADMIN_CHAT_IDS_KEY,
            "",
            normalize_telegram_admin_chat_ids,
        )
        .await,
        telegram_bot_enabled: read_bool(&rows, TELEGRAM_BOT_ENABLED_KEY, false).await,
        user_bot_token,
        user_bot_username: read_text(
            &rows,
            USER_BOT_USERNAME_KEY,
            "",
            normalize_user_bot_username,
        )
        .await,
        user_bot_enabled: read_bool(&rows, USER_BOT_ENABLED_KEY, false).await,
        webhook_url,
        webhook_url_invalid,
        alert_events: read_text(
            &rows,
            ALERT_EVENTS_KEY,
            DEFAULT_ALERT_EVENTS,
            normalize_alert_events,
        )
        .await,
        alert_cooldown_secs: read_int(
            &rows,
            ALERT_COOLDOWN_SECS_KEY,
            MIN_ALERT_COOLDOWN_SECS,
            MAX_ALERT_COOLDOWN_SECS,
            defaults.alert_cooldown_secs,
        )
        .await,
        update_check_enabled: read_bool(
            &rows,
            UPDATE_CHECK_ENABLED_KEY,
            defaults.update_check_enabled,
        )
        .await,
        update_check_interval_hours: read_int(
            &rows,
            UPDATE_CHECK_INTERVAL_HOURS_KEY,
            MIN_UPDATE_CHECK_INTERVAL_HOURS,
            MAX_UPDATE_CHECK_INTERVAL_HOURS,
            defaults.update_check_interval_hours,
        )
        .await,
        update_check_notify: read_bool(
            &rows,
            UPDATE_CHECK_NOTIFY_KEY,
            defaults.update_check_notify,
        )
        .await,
        backup_webdav_enabled: read_bool(
            &rows,
            BACKUP_WEBDAV_ENABLED_KEY,
            defaults.backup_webdav_enabled,
        )
        .await,
        backup_webdav_url: backup_webdav_url.0,
        backup_webdav_url_invalid: backup_webdav_url.1,
        backup_webdav_username: read_text(
            &rows,
            BACKUP_WEBDAV_USERNAME_KEY,
            "",
            normalize_backup_webdav_username,
        )
        .await,
        // 密码不做任何规范化：用户设置的原样保存，读回也原样使用。
        backup_webdav_password,
        backup_webdav_interval_hours: read_int(
            &rows,
            BACKUP_WEBDAV_INTERVAL_HOURS_KEY,
            MIN_BACKUP_WEBDAV_INTERVAL_HOURS,
            MAX_BACKUP_WEBDAV_INTERVAL_HOURS,
            defaults.backup_webdav_interval_hours,
        )
        .await,
        backup_webdav_keep: read_int(
            &rows,
            BACKUP_WEBDAV_KEEP_KEY,
            MIN_BACKUP_WEBDAV_KEEP,
            MAX_BACKUP_WEBDAV_KEEP,
            defaults.backup_webdav_keep,
        )
        .await,
        backup_encrypt: read_bool(&rows, BACKUP_ENCRYPT_KEY, defaults.backup_encrypt).await,
        fx_rates,
        fx_rates_updated_at,
        contact_telegram: site.contact_telegram,
        contact_email: site.contact_email,
        contact_url: site.contact_url,
        contact_note: site.contact_note,
        announcement: site.announcement,
        announcement_level: site.announcement_level,
        announcement_updated_at: site.announcement_updated_at,
        secret_error,
        secret_broken_keys,
    }
}

/// 读取并校验 `fx_rates`：非法值回落 `("", 0)`，绝不 panic。
async fn read_fx_rates(rows: &SettingRows) -> (String, i64) {
    match rows.get(FX_RATES_KEY) {
        Some(raw) => match pierwave_domain::fx::FxRates::from_stored(raw) {
            Some(rates) => (rates.to_stored(), rates.fetched_at),
            None => {
                tracing::warn!(
                    key = FX_RATES_KEY,
                    "设置中的汇率缓存不是合法 JSON，按未配置处理"
                );
                (String::new(), 0)
            }
        },
        None => (String::new(), 0),
    }
}

async fn read_panel_name(rows: &SettingRows) -> String {
    match rows.get(PANEL_NAME_KEY) {
        Some(raw) => {
            let name = raw.trim();
            if (1..=64).contains(&name.chars().count()) {
                name.to_string()
            } else {
                tracing::warn!("settings.panel_name 越界，使用默认值");
                DEFAULT_PANEL_NAME.to_string()
            }
        }
        None => DEFAULT_PANEL_NAME.to_string(),
    }
}

/// 读取文本设置：缺失用默认值；库里的值不合法时也回落默认值并告警。
async fn read_text(
    rows: &SettingRows,
    key: &str,
    default: &str,
    normalize: fn(&str) -> Result<String, String>,
) -> String {
    match rows.get(key) {
        Some(raw) => normalize(raw).unwrap_or_else(|error| {
            tracing::warn!(key, %error, "settings 值非法，使用默认值");
            default.to_string()
        }),
        None => default.to_string(),
    }
}

/// 读取公开站点信息：七个键都来自同一份快照，坏值回落默认值。
///
/// 与 [`read_text`] 共用同一套规范化函数，保证「设置页看到的」与
/// 「公开端点返回的」口径一致。这里**不读取任何秘密键**。
async fn read_site_info(rows: &SettingRows) -> SiteInfo {
    let defaults = SiteInfo::default();
    SiteInfo {
        contact_telegram: read_text(rows, CONTACT_TELEGRAM_KEY, "", normalize_contact_telegram)
            .await,
        contact_email: read_text(rows, CONTACT_EMAIL_KEY, "", normalize_contact_email).await,
        contact_url: read_text(rows, CONTACT_URL_KEY, "", normalize_contact_url).await,
        contact_note: read_text(rows, CONTACT_NOTE_KEY, "", normalize_contact_note).await,
        announcement: read_text(rows, ANNOUNCEMENT_KEY, "", normalize_announcement).await,
        announcement_level: read_text(
            rows,
            ANNOUNCEMENT_LEVEL_KEY,
            DEFAULT_ANNOUNCEMENT_LEVEL,
            normalize_announcement_level,
        )
        .await,
        announcement_updated_at: read_int(
            rows,
            ANNOUNCEMENT_UPDATED_AT_KEY,
            0,
            i64::MAX,
            defaults.announcement_updated_at,
        )
        .await,
    }
}

/// 读取 Webhook 设置：合法值原样返回；旧版遗留的 `http://` 等非法值**保留**
/// 原值并标记 `invalid`，不能像其它设置那样回落默认空串——静默丢失地址会让
/// 管理员以为从未配置过，真实告警也从此无处可查。解密失败仍走统一错误路径。
async fn read_webhook_setting(
    rows: &SettingRows,
    master: &SecretKey,
) -> (String, bool, Option<String>, bool) {
    match rows.get(WEBHOOK_URL_KEY) {
        Some(raw) => match secret_box::reveal_setting(master, raw) {
            Ok(plain) => match normalize_webhook_url(&plain) {
                Ok(url) => (url, false, None, false),
                Err(error) => {
                    tracing::warn!(
                        key = WEBHOOK_URL_KEY,
                        %error,
                        "已保存的 Webhook 地址不符合 https:// 要求；保留原值但暂停告警投递"
                    );
                    (plain.trim().to_string(), true, None, false)
                }
            },
            Err(error) => {
                tracing::error!(
                    key = WEBHOOK_URL_KEY,
                    error = %error,
                    "设置中的秘密无法用当前主密钥解密"
                );
                (String::new(), false, Some(secret_decrypt_error()), true)
            }
        },
        None => (String::new(), false, None, false),
    }
}

/// 读取 WebDAV 地址：合法值原样返回；旧版遗留的 `http://` 等非法值**保留**
/// 原值并标记 invalid，不能像其它设置那样回落默认空串。空值保持空（不标记）。
///
/// 这里不能每次加载都打 `warn`：`SettingsCache` TTL 是 5 秒，而公开实时速率
/// 聚合每秒 tick、可见集合缓存 5 秒后就会读一次设置，旧 `http://` 地址会让
/// 这条日志每 5–6 秒刷一次（debug 构建默认也会打印 `pierwave_master=debug`）。
/// 因此这里只留 `trace`；非法状态由调度器在首次出现 / 地址变化时提示一次。
async fn read_webdav_url_setting(rows: &SettingRows) -> (String, bool) {
    match rows.get(BACKUP_WEBDAV_URL_KEY) {
        Some(raw) => match remote_backup::normalize_webdav_url(raw) {
            Ok(url) => (url, false),
            Err(error) => {
                tracing::trace!(
                    key = BACKUP_WEBDAV_URL_KEY,
                    %error,
                    "已保存的 WebDAV 地址不符合 https:// 要求；保留原值但暂停真实备份"
                );
                (raw.trim().to_string(), true)
            }
        },
        None => (String::new(), false),
    }
}

/// 读取秘密设置：库里是 `enc:v1:` 密文时透明解密，历史明文原样兼容。
///
/// 返回 `(value, error, broken)`：解密失败返回默认值 + 可读错误 + `true`
/// （不含密钥、密文或明文）；调用方把 `broken` 汇总进
/// [`Settings::secret_broken_keys`]，由 GET 标记、PATCH 走逃生路径。
async fn read_secret_text(
    rows: &SettingRows,
    master: &SecretKey,
    key: &'static str,
    default: &str,
    normalize: fn(&str) -> Result<String, String>,
) -> (String, Option<String>, bool) {
    match rows.get(key) {
        Some(raw) => match secret_box::reveal_setting(master, raw) {
            Ok(plain) => (
                normalize(&plain).unwrap_or_else(|error| {
                    tracing::warn!(key, %error, "settings 值非法，使用默认值");
                    default.to_string()
                }),
                None,
                false,
            ),
            Err(error) => {
                // 日志只说「解不开」，不输出密文/密钥/明文。
                tracing::error!(key, error = %error, "设置中的秘密无法用当前主密钥解密");
                (default.to_string(), Some(secret_decrypt_error()), true)
            }
        },
        None => (default.to_string(), None, false),
    }
}

/// 只探测秘密能否解密，**不保留明文**。
///
/// 给内部 `hmac_secret_v1` 用：它不参与设置页回显，也不需要交给调用方；
/// 这里只回答「能不能解开」，解不开时返回可读原因（不含值）。
async fn probe_secret_setting(
    rows: &SettingRows,
    master: &SecretKey,
    key: &'static str,
) -> (bool, Option<String>) {
    match rows.get(key) {
        Some(raw) => match secret_box::reveal_setting(master, raw) {
            Ok(_) => (false, None),
            Err(error) => {
                tracing::error!(key, error = %error, "设置中的秘密无法用当前主密钥解密");
                (true, Some(secret_decrypt_error()))
            }
        },
        None => (false, None),
    }
}

async fn read_int(rows: &SettingRows, key: &str, min: i64, max: i64, default: i64) -> i64 {
    match rows.get(key) {
        Some(raw) => raw
            .trim()
            .parse::<i64>()
            .ok()
            .filter(|value| (min..=max).contains(value))
            .unwrap_or_else(|| {
                tracing::warn!(key, "settings 值非法，使用默认值 {default}");
                default
            }),
        None => default,
    }
}

/// 读取布尔设置；接受写库用的 `1` / `0` 与更易读的 `true` / `false`。
/// 其它值（含空串）回落到默认值并告警，避免手工改库让主控启动失败。
async fn read_bool(rows: &SettingRows, key: &str, default: bool) -> bool {
    match rows.get(key) {
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" => true,
            "0" | "false" => false,
            _ => {
                tracing::warn!(key, "settings 布尔值非法，使用默认值 {default}");
                default
            }
        },
        None => default,
    }
}

pub async fn get(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    // 秘密解不开时仍然返回 200：设置页要能整体打开，管理员才知道哪些键坏了、
    // 才能重填。坏掉的秘密字段已经是空串（`as_json` 从不回显秘密），这里额外用
    // `secret_errors.keys` 明确标记，不能静默成功。
    // 与其它路由共用 SettingsCache：设置保存后由 PATCH 主动失效。
    let settings = state.settings.get_or_load(&state.db).await;
    let broken_keys = settings.secret_broken_keys.clone();
    if let Some(error) = settings.secret_error.as_deref() {
        tracing::error!(
            keys = ?broken_keys,
            error,
            "设置中的秘密无法解密；GET /settings 返回 200 并标记 secret_errors"
        );
    }
    let mut body = json!({ "items": settings.as_json() });
    if settings.secret_error.is_some() {
        body["secret_errors"] = json!({ "keys": broken_keys });
    }
    Ok(Json(body))
}

/// `POST /api/v1/settings/reset-subscription-secret`：删除内部订阅派生 secret。
///
/// 这是 `hmac_secret_v1` 损坏时唯一的自助入口：下一次读取订阅/摘要/期望态时
/// 会重新生成随机 secret。代价是**所有已派生凭据失效**，客户端必须重新拉取
/// 订阅；因此响应必须给出明确提示，并写审计。
pub async fn reset_subscription_secret(
    State(state): State<AppState>,
    user: CurrentUser,
) -> AppResult<Json<Value>> {
    user.require_admin()?;
    repo::settings::delete(&state.db.pool, credentials::MASTER_SECRET_KEY).await?;
    state.settings.invalidate();

    crate::audit::record(
        &state,
        &user.0,
        "settings.reset_subscription_secret",
        "settings",
        json!({ "key": credentials::MASTER_SECRET_KEY }),
    )
    .await;

    Ok(Json(json!({
        "ok": true,
        "code": "settings.subscription_secret_reset",
        "message": "订阅派生 secret 已重置（下次使用时重新生成）：所有客户端需重新拉取订阅，\
                    旧凭据失效 / The subscription derivation secret was reset (a new one is \
                    generated on next use): every client must fetch its subscription again, \
                    and old credentials no longer work",
    })))
}

/// 把设置键映射成与落库文本同形的当前快照值，用于计算 PATCH 的实际 diff。
///
/// 返回 `None` 表示这个键没有对应的快照字段（例如服务端派生的
/// `announcement_updated_at`，或未知键），调用方按「有变化」处理。
fn setting_snapshot_value(settings: &Settings, key: &str) -> Option<String> {
    let bool_text = |value: bool| if value { "1" } else { "0" }.to_string();
    Some(match key {
        PANEL_NAME_KEY => settings.panel_name.clone(),
        LOGIN_MAX_ATTEMPTS_KEY => settings.login_max_attempts.to_string(),
        LOGIN_LOCK_SECS_KEY => settings.login_lock_secs.to_string(),
        LOGIN_IP_LOCK_ENABLED_KEY => bool_text(settings.login_ip_lock_enabled),
        SESSION_TTL_HOURS_KEY => settings.session_ttl_hours.to_string(),
        AGENT_UPGRADE_CONCURRENCY_KEY => settings.agent_upgrade_concurrency.to_string(),
        PUBLIC_STATUS_ENABLED_KEY => settings.public_status_enabled.to_string(),
        PUBLIC_BILLING_VISIBLE_KEY => settings.public_billing_visible.to_string(),
        PUBLIC_SERVER_METRICS_KEY => bool_text(settings.public_server_metrics),
        PUBLIC_SERVER_CONN_PROCESS_KEY => bool_text(settings.public_server_conn_process),
        MASTER_COUNTRY_OVERRIDE_KEY => settings.master_country_override.clone(),
        MASTER_GEO_AUTO_KEY => bool_text(settings.master_geo_auto),
        MASTER_GEO_URL_KEY => settings.master_geo_url.clone(),
        PUBLIC_MASTER_LOCATION_KEY => bool_text(settings.public_master_location),
        AGENT_BASE_URL_KEY => settings.agent_base_url.clone(),
        SUBSCRIPTION_BASE_URL_KEY => settings.subscription_base_url.clone(),
        TELEGRAM_BOT_TOKEN_KEY => settings.telegram_bot_token.clone(),
        TELEGRAM_CHAT_ID_KEY => settings.telegram_chat_id.clone(),
        TELEGRAM_ADMIN_CHAT_IDS_KEY => settings.telegram_admin_chat_ids.clone(),
        TELEGRAM_BOT_ENABLED_KEY => bool_text(settings.telegram_bot_enabled),
        USER_BOT_TOKEN_KEY => settings.user_bot_token.clone(),
        USER_BOT_USERNAME_KEY => settings.user_bot_username.clone(),
        USER_BOT_ENABLED_KEY => bool_text(settings.user_bot_enabled),
        WEBHOOK_URL_KEY => settings.webhook_url.clone(),
        ALERT_EVENTS_KEY => settings.alert_events.clone(),
        ALERT_COOLDOWN_SECS_KEY => settings.alert_cooldown_secs.to_string(),
        UPDATE_CHECK_ENABLED_KEY => bool_text(settings.update_check_enabled),
        UPDATE_CHECK_INTERVAL_HOURS_KEY => settings.update_check_interval_hours.to_string(),
        UPDATE_CHECK_NOTIFY_KEY => bool_text(settings.update_check_notify),
        BACKUP_WEBDAV_ENABLED_KEY => bool_text(settings.backup_webdav_enabled),
        BACKUP_WEBDAV_URL_KEY => settings.backup_webdav_url.clone(),
        BACKUP_WEBDAV_USERNAME_KEY => settings.backup_webdav_username.clone(),
        BACKUP_WEBDAV_PASSWORD_KEY => settings.backup_webdav_password.clone(),
        BACKUP_ENCRYPT_KEY => bool_text(settings.backup_encrypt),
        BACKUP_WEBDAV_INTERVAL_HOURS_KEY => settings.backup_webdav_interval_hours.to_string(),
        BACKUP_WEBDAV_KEEP_KEY => settings.backup_webdav_keep.to_string(),
        FX_RATES_KEY => settings.fx_rates.clone(),
        CONTACT_TELEGRAM_KEY => settings.contact_telegram.clone(),
        CONTACT_EMAIL_KEY => settings.contact_email.clone(),
        CONTACT_URL_KEY => settings.contact_url.clone(),
        CONTACT_NOTE_KEY => settings.contact_note.clone(),
        ANNOUNCEMENT_KEY => settings.announcement.clone(),
        ANNOUNCEMENT_LEVEL_KEY => settings.announcement_level.clone(),
        ANNOUNCEMENT_UPDATED_AT_KEY => settings.announcement_updated_at.to_string(),
        _ => return None,
    })
}

/// 判断一次 PATCH 对某个键是否实际改变了落库内容。
///
/// * 库里没有这个键：与当前生效值比较；相同说明默认值本来就是它，无需落库；
/// * 普通键：直接比较原始落库文本，能发现手工改坏的旧值；
/// * 秘密键：比较解密后的明文；当前主密钥解不开时一律视为变化，保证重填 /
///   清空可以覆盖坏密文（否则损坏的秘密无法通过保存修复）。
fn setting_update_is_unchanged(
    existing: &Settings,
    raw_settings: &std::collections::HashMap<String, String>,
    key: &str,
    next: &str,
) -> bool {
    match raw_settings.get(key) {
        None => setting_snapshot_value(existing, key).as_deref() == Some(next),
        Some(stored) => {
            if secret_box::is_secret_setting(key) {
                if existing.secret_broken_keys.contains(&key) {
                    return false;
                }
                setting_snapshot_value(existing, key).as_deref() == Some(next)
            } else {
                stored == next
            }
        }
    }
}

pub async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    // 先读一次现有设置（允许部分秘密解不开）：逃生路径要能在主密钥不匹配时
    // 只改非秘密键，或用新值覆盖解不开的秘密键。与 GET 共用 SettingsCache，
    // 保存成功后会由 `invalidate()` 丢弃旧快照。
    let existing = state.settings.get_or_load(&state.db).await;
    let broken_secret_keys = existing.secret_broken_keys.clone();

    let object = body.as_object().ok_or_else(|| {
        AppError::coded("settings.body_not_object", None, "请求体必须是 JSON 对象")
    })?;
    if object.is_empty() {
        return Err(AppError::coded(
            "request.no_update_fields",
            None,
            "至少需要提供一个可更新字段",
        ));
    }

    // 先全量校验再写库：避免一个非法字段导致前面的字段被半截更新。
    let mut updates: Vec<(&'static str, String)> = Vec::new();
    // 非法 WebDAV 地址先挂起：是否能容忍取决于同一请求里最终的 enabled 状态
    // （明确关闭异地备份时允许忽略随请求带来的非法旧地址）。
    let mut deferred_backup_url_error: Option<String> = None;
    for (key, value) in object {
        match key.as_str() {
            PANEL_NAME_KEY => updates.push((PANEL_NAME_KEY, validate_panel_name(value)?)),
            LOGIN_MAX_ATTEMPTS_KEY => updates.push((
                LOGIN_MAX_ATTEMPTS_KEY,
                validate_int("登录失败次数上限", value, 1, 20)?.to_string(),
            )),
            LOGIN_LOCK_SECS_KEY => updates.push((
                LOGIN_LOCK_SECS_KEY,
                validate_int("锁定时长（秒）", value, 60, 86400)?.to_string(),
            )),
            LOGIN_IP_LOCK_ENABLED_KEY => updates.push((
                LOGIN_IP_LOCK_ENABLED_KEY,
                if validate_bool("IP 级登录失败锁定开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            SESSION_TTL_HOURS_KEY => updates.push((
                SESSION_TTL_HOURS_KEY,
                validate_int("会话有效期（小时）", value, 1, 720)?.to_string(),
            )),
            AGENT_UPGRADE_CONCURRENCY_KEY => updates.push((
                AGENT_UPGRADE_CONCURRENCY_KEY,
                validate_int(
                    "Agent 升级并发数",
                    value,
                    MIN_AGENT_UPGRADE_CONCURRENCY,
                    MAX_AGENT_UPGRADE_CONCURRENCY,
                )?
                .to_string(),
            )),
            PUBLIC_STATUS_ENABLED_KEY => updates.push((
                PUBLIC_STATUS_ENABLED_KEY,
                validate_int("公开状态页开关（0 关闭 / 1 开启）", value, 0, 1)?.to_string(),
            )),
            PUBLIC_BILLING_VISIBLE_KEY => updates.push((
                PUBLIC_BILLING_VISIBLE_KEY,
                validate_int("公开费用可见开关（0 隐藏 / 1 公开）", value, 0, 1)?.to_string(),
            )),
            PUBLIC_SERVER_METRICS_KEY => updates.push((
                PUBLIC_SERVER_METRICS_KEY,
                if validate_bool("公开服务器资源趋势开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            PUBLIC_SERVER_CONN_PROCESS_KEY => updates.push((
                PUBLIC_SERVER_CONN_PROCESS_KEY,
                if validate_bool("公开连接数/进程数趋势开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            MASTER_COUNTRY_OVERRIDE_KEY => updates.push((
                MASTER_COUNTRY_OVERRIDE_KEY,
                validate_nullable_text(
                    "主控国家/地区代码",
                    value,
                    "settings.master_country_override_invalid",
                    normalize_master_country_code,
                )?,
            )),
            // `master_country_detected` 只读：不在这里出现，PATCH 会被当作
            // 未知键拒绝，自动探测结果不能由客户端伪造。
            MASTER_GEO_AUTO_KEY => updates.push((
                MASTER_GEO_AUTO_KEY,
                if validate_bool("自动探测主控国家开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            MASTER_GEO_URL_KEY => updates.push((
                MASTER_GEO_URL_KEY,
                validate_nullable_text(
                    "主控位置探测地址",
                    value,
                    "settings.master_geo_url_invalid",
                    normalize_master_geo_url,
                )?,
            )),
            PUBLIC_MASTER_LOCATION_KEY => updates.push((
                PUBLIC_MASTER_LOCATION_KEY,
                if validate_bool("公开主控位置开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            AGENT_BASE_URL_KEY => {
                updates.push((AGENT_BASE_URL_KEY, validate_public_base_url(value)?))
            }
            SUBSCRIPTION_BASE_URL_KEY => {
                updates.push((SUBSCRIPTION_BASE_URL_KEY, validate_public_base_url(value)?))
            }
            // 留空 = 保持不变：不把空串写库，避免一次保存清掉已保存的 Token。
            TELEGRAM_BOT_TOKEN_KEY => {
                if let Some(token) = validate_optional_telegram_token(value)? {
                    updates.push((TELEGRAM_BOT_TOKEN_KEY, token));
                }
            }
            TELEGRAM_CHAT_ID_KEY => updates.push((
                TELEGRAM_CHAT_ID_KEY,
                validate_text(
                    "Telegram Chat ID",
                    value,
                    "settings.telegram_chat_id_invalid",
                    normalize_telegram_chat_id,
                )?,
            )),
            TELEGRAM_ADMIN_CHAT_IDS_KEY => updates.push((
                TELEGRAM_ADMIN_CHAT_IDS_KEY,
                validate_text(
                    "Telegram 管理员 Chat ID 列表",
                    value,
                    "settings.telegram_admin_chat_ids_invalid",
                    normalize_telegram_admin_chat_ids,
                )?,
            )),
            TELEGRAM_BOT_ENABLED_KEY => updates.push((
                TELEGRAM_BOT_ENABLED_KEY,
                if validate_bool("Telegram Bot 开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            // 用户 Bot Token：与管理员 Token 同语义，留空 = 保持不变。
            USER_BOT_TOKEN_KEY => {
                if let Some(token) = validate_optional_telegram_token(value)? {
                    updates.push((USER_BOT_TOKEN_KEY, token));
                }
            }
            USER_BOT_USERNAME_KEY => updates.push((
                USER_BOT_USERNAME_KEY,
                validate_nullable_text(
                    "用户 Bot 用户名",
                    value,
                    "settings.user_bot_username_invalid",
                    normalize_user_bot_username,
                )?,
            )),
            USER_BOT_ENABLED_KEY => updates.push((
                USER_BOT_ENABLED_KEY,
                if validate_bool("用户 Telegram Bot 开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            WEBHOOK_URL_KEY => {
                // GET 不再回显 webhook_url：留空保存必须保持原值，否则设置页
                // 每次保存都会把已配置的告警渠道清掉。显式 null 才表示清空。
                if let Some(next) = validate_optional_webhook_url(value)? {
                    updates.push((WEBHOOK_URL_KEY, next.unwrap_or_default()));
                }
            }
            ALERT_EVENTS_KEY => updates.push((
                ALERT_EVENTS_KEY,
                validate_text(
                    "告警事件列表",
                    value,
                    "settings.alert_events_invalid",
                    normalize_alert_events,
                )?,
            )),
            ALERT_COOLDOWN_SECS_KEY => updates.push((
                ALERT_COOLDOWN_SECS_KEY,
                validate_int(
                    "告警冷却时间（秒）",
                    value,
                    MIN_ALERT_COOLDOWN_SECS,
                    MAX_ALERT_COOLDOWN_SECS,
                )?
                .to_string(),
            )),
            UPDATE_CHECK_ENABLED_KEY => updates.push((
                UPDATE_CHECK_ENABLED_KEY,
                if validate_bool("版本更新检测开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            UPDATE_CHECK_INTERVAL_HOURS_KEY => updates.push((
                UPDATE_CHECK_INTERVAL_HOURS_KEY,
                validate_int(
                    "版本更新检测间隔（小时）",
                    value,
                    MIN_UPDATE_CHECK_INTERVAL_HOURS,
                    MAX_UPDATE_CHECK_INTERVAL_HOURS,
                )?
                .to_string(),
            )),
            UPDATE_CHECK_NOTIFY_KEY => updates.push((
                UPDATE_CHECK_NOTIFY_KEY,
                if validate_bool("版本更新通知开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            BACKUP_WEBDAV_ENABLED_KEY => updates.push((
                BACKUP_WEBDAV_ENABLED_KEY,
                if validate_bool("异地备份开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            BACKUP_WEBDAV_URL_KEY => {
                let raw = value.as_str().ok_or_else(|| {
                    AppError::coded(
                        "settings.backup_webdav_url_invalid",
                        None,
                        "WebDAV 地址必须是字符串 / WebDAV URL must be a string",
                    )
                })?;
                match remote_backup::normalize_webdav_url(raw) {
                    Ok(url) => updates.push((BACKUP_WEBDAV_URL_KEY, url)),
                    Err(message) => deferred_backup_url_error = Some(message),
                }
            }
            BACKUP_WEBDAV_USERNAME_KEY => updates.push((
                BACKUP_WEBDAV_USERNAME_KEY,
                validate_text(
                    "WebDAV 用户名",
                    value,
                    "settings.backup_webdav_username_invalid",
                    normalize_backup_webdav_username,
                )?,
            )),
            // 留空 = 保持不变：不把空串写库，避免一次保存清掉密码。
            BACKUP_WEBDAV_PASSWORD_KEY => {
                if let Some(raw) = validate_optional_password(value)? {
                    updates.push((BACKUP_WEBDAV_PASSWORD_KEY, raw));
                }
            }
            BACKUP_ENCRYPT_KEY => updates.push((
                BACKUP_ENCRYPT_KEY,
                if validate_bool("备份加密开关", value)? {
                    "1".to_string()
                } else {
                    "0".to_string()
                },
            )),
            BACKUP_WEBDAV_INTERVAL_HOURS_KEY => updates.push((
                BACKUP_WEBDAV_INTERVAL_HOURS_KEY,
                validate_int(
                    "异地备份间隔（小时）",
                    value,
                    MIN_BACKUP_WEBDAV_INTERVAL_HOURS,
                    MAX_BACKUP_WEBDAV_INTERVAL_HOURS,
                )?
                .to_string(),
            )),
            BACKUP_WEBDAV_KEEP_KEY => updates.push((
                BACKUP_WEBDAV_KEEP_KEY,
                validate_int(
                    "异地备份保留份数",
                    value,
                    MIN_BACKUP_WEBDAV_KEEP,
                    MAX_BACKUP_WEBDAV_KEEP,
                )?
                .to_string(),
            )),
            FX_RATES_KEY => updates.push((FX_RATES_KEY, validate_fx_rates(value)?)),
            CONTACT_TELEGRAM_KEY => updates.push((
                CONTACT_TELEGRAM_KEY,
                validate_nullable_text(
                    "Telegram 联系方式",
                    value,
                    "settings.contact_telegram_invalid",
                    normalize_contact_telegram,
                )?,
            )),
            CONTACT_EMAIL_KEY => updates.push((
                CONTACT_EMAIL_KEY,
                validate_nullable_text(
                    "联系邮箱",
                    value,
                    "settings.contact_email_invalid",
                    normalize_contact_email,
                )?,
            )),
            CONTACT_URL_KEY => updates.push((
                CONTACT_URL_KEY,
                validate_nullable_text(
                    "联系方式链接",
                    value,
                    "settings.contact_url_invalid",
                    normalize_contact_url,
                )?,
            )),
            CONTACT_NOTE_KEY => updates.push((
                CONTACT_NOTE_KEY,
                validate_nullable_text(
                    "联系备注",
                    value,
                    "settings.contact_note_invalid",
                    normalize_contact_note,
                )?,
            )),
            ANNOUNCEMENT_KEY => updates.push((
                ANNOUNCEMENT_KEY,
                validate_nullable_text(
                    "公告内容",
                    value,
                    "settings.announcement_invalid",
                    normalize_announcement,
                )?,
            )),
            ANNOUNCEMENT_LEVEL_KEY => updates.push((
                ANNOUNCEMENT_LEVEL_KEY,
                validate_nullable_text(
                    "公告等级",
                    value,
                    "settings.announcement_level_invalid",
                    normalize_announcement_level,
                )?,
            )),
            other => {
                return Err(AppError::coded(
                    "settings.unknown_key",
                    Some(json!({ "key": other })),
                    format!("未知的设置项：{other}"),
                ));
            }
        }
    }

    // 公告正文变化时才写 `announcement_updated_at`：重复保存同一段文字、
    // 或只改 `announcement_level` 都保持原时间戳。时间戳只由服务端写，
    // 不接受 PATCH 直接赋值（`announcement_updated_at` 仍是未知键）。
    let announcement_changed = updates
        .iter()
        .any(|(key, value)| *key == ANNOUNCEMENT_KEY && value != &existing.announcement);
    if announcement_changed {
        // 同一秒内连续改两次时，仍保证时间戳严格递增：客户端可以按
        // `updated_at` 判断「是否有新公告」，不会把第二次修改看成旧值。
        let now = pierwave_domain::time::now();
        let updated_at = if existing.announcement_updated_at >= now {
            existing.announcement_updated_at.saturating_add(1)
        } else {
            now
        };
        updates.push((ANNOUNCEMENT_UPDATED_AT_KEY, updated_at.to_string()));
    }

    // 部分更新也要保证「开启时有地址与密码」：用写库前的有效值检查。
    //
    // 关闭异地备份时允许保存其它设置，即使现有或本次提交的 WebDAV 地址非法：
    // 请求明确带 `backup_webdav_enabled=false` 时，非法 URL 被忽略（不写库，
    // 保留库里原值与 invalid 标记），其余字段照常保存。开启备份、或只提交
    // 非法 URL 的请求仍按原校验返回 400，不会把非法地址误当合法。
    let explicitly_disables_backup = updates
        .iter()
        .any(|(key, value)| *key == BACKUP_WEBDAV_ENABLED_KEY && value == "0");
    if deferred_backup_url_error.is_some()
        || updates.iter().any(|(key, _)| {
            matches!(
                *key,
                BACKUP_WEBDAV_ENABLED_KEY | BACKUP_WEBDAV_URL_KEY | BACKUP_WEBDAV_PASSWORD_KEY
            )
        })
    {
        let mut effective = existing.clone();
        for (key, value) in &updates {
            match *key {
                BACKUP_WEBDAV_ENABLED_KEY => effective.backup_webdav_enabled = value == "1",
                BACKUP_WEBDAV_URL_KEY => {
                    effective.backup_webdav_url = value.clone();
                    // PATCH 只接受通过校验的值；写入新地址即修复旧值的 invalid 状态。
                    effective.backup_webdav_url_invalid = false;
                }
                BACKUP_WEBDAV_PASSWORD_KEY => effective.backup_webdav_password = value.clone(),
                _ => {}
            }
        }
        if let Some(message) = deferred_backup_url_error {
            if effective.backup_webdav_enabled || !explicitly_disables_backup {
                return Err(AppError::coded(
                    "settings.backup_webdav_url_invalid",
                    None,
                    message,
                ));
            }
            // 关闭备份时容忍非法 URL：不写入库，也不清除原有的 invalid 状态。
            // 只有用户之后提交合法 https URL（或清空）才会修复该标记。
            tracing::debug!("关闭异地备份时收到非法 WebDAV 地址，已忽略该字段并保存其余设置");
        }
        if effective.backup_webdav_enabled {
            if effective.backup_webdav_url.is_empty() {
                return Err(AppError::coded(
                    "settings.backup_webdav_url_required",
                    None,
                    "开启异地备份前必须填写 WebDAV 地址 / A WebDAV URL is required",
                ));
            }
            if effective.backup_webdav_url_invalid {
                return Err(AppError::coded(
                    "settings.backup_webdav_url_invalid",
                    None,
                    "已保存的 WebDAV 地址不符合 https:// 要求，请先改成 https:// 再开启异地备份 / \
                     The saved WebDAV URL does not meet the https:// requirement; change it to \
                     https:// before enabling off-site backup",
                ));
            }
            if effective.backup_webdav_password.is_empty() {
                if broken_secret_keys.contains(&BACKUP_WEBDAV_PASSWORD_KEY) {
                    return Err(AppError::coded(
                        "settings.secret_overwrite",
                        Some(json!({ "keys": [BACKUP_WEBDAV_PASSWORD_KEY] })),
                        "已保存的 WebDAV 密码无法用当前主密钥解密；请重新填写密码，或关闭异地备份 / \
                         The saved WebDAV password cannot be decrypted with the current master \
                         key; re-enter it, or turn off off-site backup",
                    ));
                }
                return Err(AppError::coded(
                    "settings.backup_webdav_password_required",
                    None,
                    "开启异地备份前必须填写 WebDAV 密码 / A WebDAV password is required",
                ));
            }
        }
    }

    // 开启 Telegram Bot 时如果 Token 解不开，不能当成「没配置」静默成功；
    // 保存新 Token 或在同一次请求里关闭 Bot 都可以自救。
    let enables_telegram_bot = updates
        .iter()
        .any(|(key, value)| *key == TELEGRAM_BOT_ENABLED_KEY && value == "1");
    let provides_telegram_token = updates
        .iter()
        .any(|(key, _)| *key == TELEGRAM_BOT_TOKEN_KEY);
    if enables_telegram_bot
        && !provides_telegram_token
        && broken_secret_keys.contains(&TELEGRAM_BOT_TOKEN_KEY)
    {
        return Err(AppError::coded(
            "settings.secret_overwrite",
            Some(json!({ "keys": [TELEGRAM_BOT_TOKEN_KEY] })),
            "已保存的 Telegram Bot Token 无法用当前主密钥解密；请重新填写 Token，或先关闭 Bot / \
             The saved Telegram Bot token cannot be decrypted with the current master key; \
             re-enter it, or turn the bot off first",
        ));
    }

    // 用户 Bot 与管理员 Bot 同一套逃生路径：Token 解不开时不能「静默开启」。
    let enables_user_bot = updates
        .iter()
        .any(|(key, value)| *key == USER_BOT_ENABLED_KEY && value == "1");
    let provides_user_bot_token = updates.iter().any(|(key, _)| *key == USER_BOT_TOKEN_KEY);
    if enables_user_bot
        && !provides_user_bot_token
        && broken_secret_keys.contains(&USER_BOT_TOKEN_KEY)
    {
        return Err(AppError::coded(
            "settings.secret_overwrite",
            Some(json!({ "keys": [USER_BOT_TOKEN_KEY] })),
            "已保存的用户 Bot Token 无法用当前主密钥解密；请重新填写 Token，或先关闭用户 Bot / \
             The saved user bot token cannot be decrypted with the current master key; re-enter \
            it, or turn the user bot off first",
        ));
    }

    // 用户 Bot 换 Token 后旧用户名缓存立即作废，绑定深链不能再指向旧 Bot。
    // 同一次请求显式给了新用户名（管理员手工配置）时以它为准，并记录它与
    // 当前 Token 的对应指纹，避免 supervisor 把手工值当成旧缓存清掉。
    let effective_user_bot_token = updates
        .iter()
        .rev()
        .find(|(key, _)| *key == USER_BOT_TOKEN_KEY)
        .map(|(_, value)| value.clone())
        .unwrap_or_else(|| existing.user_bot_token.clone());
    let user_bot_token_changed = updates
        .iter()
        .any(|(key, value)| *key == USER_BOT_TOKEN_KEY && *value != existing.user_bot_token);
    let explicit_user_bot_username = updates.iter().any(|(key, _)| *key == USER_BOT_USERNAME_KEY);
    if user_bot_token_changed && !explicit_user_bot_username {
        updates.push((USER_BOT_USERNAME_KEY, String::new()));
    }
    if explicit_user_bot_username && !effective_user_bot_token.is_empty() {
        updates.push((
            crate::user_telegram::USER_BOT_USERNAME_TOKEN_KEY,
            crate::user_telegram::token_fingerprint(&effective_user_bot_token),
        ));
    }

    // 先算出真正的 diff：与库里已有的原始行逐键比较（秘密项比较解密后的明文，
    // 解不开时一律视为变化，保证重填 / 清空能覆盖坏密文）。没变化的键不重写、
    // 不进审计；重复保存同一份请求因此是幂等的。
    let raw_settings: std::collections::HashMap<String, String> =
        repo::settings::list(&state.db.pool)
            .await?
            .into_iter()
            .collect();
    let mut changes: Vec<(&'static str, String)> = Vec::new();
    for (key, value) in updates {
        if !setting_update_is_unchanged(&existing, &raw_settings, key, &value) {
            changes.push((key, value));
        }
    }
    // 审计只记「改了哪些键」；值里可能有面板名等业务信息，一律不落 detail。
    let changed_keys: Vec<&str> = changes.iter().map(|(key, _)| *key).collect();

    if !changes.is_empty() {
        // 秘密项在开启事务前完成加密：校验与加密都不在事务里，失败时既不会
        // 开启事务，也不可能留下任何半份写入。
        let stored_updates: Vec<(&'static str, String)> = changes
            .into_iter()
            .map(|(key, value)| {
                // 空串保持为空（用于清空 webhook_url 这类可清空项）。
                let stored = if secret_box::is_secret_setting(key) && !value.is_empty() {
                    secret_box::encrypt_setting(state.db.secret_key(), &value)
                } else {
                    value
                };
                (key, stored)
            })
            .collect();

        {
            // 手动覆盖与自动抓取共用一把锁：自动任务在持锁期间完成「读缓存 →
            // 判断过期 → 联网 → 写库」，这里在写库前拿锁，保证不会出现「刚保存的
            // 手动值被一轮更早开始的抓取结果盖回去」。锁只覆盖 fx_rates。
            let _fx_guard = if changed_keys.contains(&FX_RATES_KEY) {
                Some(state.fx.lock().await)
            } else {
                None
            };

            // 所有设置键与审计在同一个事务里：任一项写失败（包括审计）都会
            // 整体回滚，不会出现半份设置，也不会出现「设置改了却没有审计」。
            let mut tx = repo::WriteTx::begin(&state.db.pool).await?;
            for (key, stored) in &stored_updates {
                repo::settings::set_in(tx.conn(), key, stored).await?;
            }
            crate::audit::record_in(
                tx.conn(),
                &user.0,
                "settings.update",
                "settings",
                &json!({ "keys": &changed_keys }),
            )
            .await?;
            tx.commit().await?;
        }

        // 只有提交成功后才清缓存：失败回滚时旧缓存仍与旧库一致。
        state.settings.invalidate();
    }

    // 公开页缓存 30 秒：这些项直接改变公开响应，保存后立刻失效，
    // 避免管理员刚关掉费用展示、公开页还能看到旧值。主控位置相关键全清，
    // 因为 override/auto/url 任一变化都可能改变有效国家。
    if changed_keys.iter().any(|key| {
        matches!(
            *key,
            PANEL_NAME_KEY
                | PUBLIC_STATUS_ENABLED_KEY
                | PUBLIC_BILLING_VISIBLE_KEY
                | PUBLIC_SERVER_METRICS_KEY
                | PUBLIC_SERVER_CONN_PROCESS_KEY
                | MASTER_COUNTRY_OVERRIDE_KEY
                | MASTER_COUNTRY_DETECTED_KEY
                | MASTER_GEO_AUTO_KEY
                | MASTER_GEO_URL_KEY
                | PUBLIC_MASTER_LOCATION_KEY
        )
    }) {
        // 这里包含 `public_status_enabled` 本身：关闭整页时 HTTP 快照与 WS
        // 可见集合都要失效，否则 WS 会继续推速率直到 5 秒 TTL。
        state.invalidate_public_visibility();
    }
    // 秘密仍解不开时也返回 200：非秘密键已经保存成功，前端可以用 warning
    // 提示管理员「哪些键需要重填」，而不是把整次保存吞成 400。
    // 上面已经 invalidate，这里重新加载并回填缓存（与后续 GET 同一份快照）。
    let settings = state.settings.get_or_load(&state.db).await;
    let mut response = json!({ "items": settings.as_json() });
    if let Some(error) = settings.secret_error {
        response["warning"] = json!(error);
    }
    Ok(Json(response))
}

/// 汇率手动覆盖：接受对象或 JSON 字符串，用与自动抓取相同的范围/形状校验。
///
/// 服务端重写 `fetched_at = now`、`source = "manual"`：手动覆盖等同于一次成功
/// 抓取，24 小时内自动任务不会覆盖；满 24 小时后自动任务仍会接管（文档已说明）。
fn validate_fx_rates(value: &Value) -> AppResult<String> {
    pierwave_domain::fx::FxRates::from_manual(value, pierwave_domain::time::now())
        .map(|rates| rates.to_stored())
        .map_err(|error| {
            AppError::coded(
                "settings.fx_rates_invalid",
                Some(json!({ "reason": error.code() })),
                format!("汇率配置不合法：{}", error.message()),
            )
        })
}

fn validate_panel_name(value: &Value) -> AppResult<String> {
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded("settings.panel_name_invalid", None, "面板名称必须是字符串")
    })?;
    let name = raw.trim();
    if !(1..=64).contains(&name.chars().count()) {
        return Err(AppError::coded(
            "settings.panel_name_length_invalid",
            Some(json!({ "min": 1, "max": 64 })),
            "面板名称长度必须在 1-64 个字符之间",
        ));
    }
    Ok(name.to_string())
}

fn validate_text(
    label: &str,
    value: &Value,
    code: &'static str,
    normalize: fn(&str) -> Result<String, String>,
) -> AppResult<String> {
    let raw = value
        .as_str()
        .ok_or_else(|| AppError::coded(code, None, format!("{label}必须是字符串")))?;
    normalize(raw).map_err(|message| AppError::coded(code, None, message))
}

/// 可空文本：`null` 与空串都表示「清空」，统一落库为空串。
///
/// 公开联系方式与公告都允许为空：设置页可以发送 `""` 或 `null` 清空，
/// 两种写法等价，避免前端为「清空」到底该发什么而分叉。
fn validate_nullable_text(
    label: &str,
    value: &Value,
    code: &'static str,
    normalize: fn(&str) -> Result<String, String>,
) -> AppResult<String> {
    if value.is_null() {
        // `null` 等价于空串，仍要走规范化：公告等级的空值会回落到 `info`。
        return normalize("").map_err(|message| AppError::coded(code, None, message));
    }
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            code,
            None,
            format!("{label}必须是字符串或 null / {label} must be a string or null"),
        )
    })?;
    normalize(raw).map_err(|message| AppError::coded(code, None, message))
}

/// 空值 = 不启用；非空 token 只约束长度与空白，避免把合法字符集写死。
fn normalize_telegram_token(raw: &str) -> Result<String, String> {
    let token = raw.trim();
    if token.chars().count() > MAX_TELEGRAM_TOKEN_CHARS {
        return Err(format!(
            "Telegram Bot Token 最多 {MAX_TELEGRAM_TOKEN_CHARS} 个字符"
        ));
    }
    if token
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err("Telegram Bot Token 不能包含空白或控制字符".to_string());
    }
    Ok(token.to_string())
}

/// Telegram Bot Token：空串（或纯空白）= 保持原值；否则按原规则规范化。
///
/// 与 WebDAV 密码一致：GET/PATCH 都不回显，留空保存不会清掉已保存的 Token。
fn validate_optional_telegram_token(value: &Value) -> AppResult<Option<String>> {
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            "settings.telegram_bot_token_invalid",
            None,
            "Telegram Bot Token 必须是字符串 / Telegram Bot Token must be a string",
        )
    })?;
    if raw.trim().is_empty() {
        return Ok(None);
    }
    normalize_telegram_token(raw)
        .map(Some)
        .map_err(|message| AppError::coded("settings.telegram_bot_token_invalid", None, message))
}

/// 用户 Bot 的用户名：允许 `@name` 或 `name`，统一存不带 `@` 的形式。
///
/// 空串合法（= 尚未 getMe，缓存前不拼深链）。只允许 ASCII 字母、数字与下划线，
/// 长度 5–32，与 Telegram 用户名规则一致。
pub fn normalize_user_bot_username(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let name = value.strip_prefix('@').unwrap_or(value);
    let valid = (5..=MAX_USER_BOT_USERNAME_CHARS).contains(&name.chars().count())
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_');
    if !valid {
        return Err(format!(
            "用户 Bot 用户名必须是 5-{MAX_USER_BOT_USERNAME_CHARS} 位字母、数字或下划线 / \
             User bot username must be 5-{MAX_USER_BOT_USERNAME_CHARS} letters, digits or \
             underscores"
        ));
    }
    Ok(name.to_string())
}

fn normalize_telegram_chat_id(raw: &str) -> Result<String, String> {
    let chat_id = raw.trim();
    if chat_id.chars().count() > MAX_TELEGRAM_CHAT_ID_CHARS {
        return Err(format!(
            "Telegram Chat ID 最多 {MAX_TELEGRAM_CHAT_ID_CHARS} 个字符"
        ));
    }
    if chat_id
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err("Telegram Chat ID 不能包含空白或控制字符".to_string());
    }
    Ok(chat_id.to_string())
}

/// 解析管理员 chat id 列表：逗号或换行分隔、trim、去重、保持输入顺序。
///
/// 空串是合法值（= 不授权任何人，Bot 不会启动）；非空时最多
/// [`MAX_TELEGRAM_ADMIN_CHAT_IDS`] 个。单个 id 的字符约束与
/// `telegram_chat_id` 完全一致，避免出现两套口径。
pub fn parse_telegram_admin_chat_ids(raw: &str) -> Result<Vec<String>, String> {
    if raw.chars().count() > MAX_TELEGRAM_ADMIN_CHAT_IDS_CHARS {
        return Err(format!(
            "Telegram 管理员 Chat ID 列表最多 {MAX_TELEGRAM_ADMIN_CHAT_IDS_CHARS} 个字符"
        ));
    }
    let mut ids: Vec<String> = Vec::new();
    for part in raw.split([',', '\n', '\r']) {
        let id = part.trim();
        if id.is_empty() {
            continue;
        }
        if id.chars().count() > MAX_TELEGRAM_CHAT_ID_CHARS {
            return Err(format!(
                "Telegram Chat ID 最多 {MAX_TELEGRAM_CHAT_ID_CHARS} 个字符"
            ));
        }
        if id
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        {
            return Err("Telegram Chat ID 不能包含空白或控制字符".to_string());
        }
        if !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_string());
        }
    }
    if ids.len() > MAX_TELEGRAM_ADMIN_CHAT_IDS {
        return Err(format!(
            "Telegram 管理员 Chat ID 最多 {MAX_TELEGRAM_ADMIN_CHAT_IDS} 个"
        ));
    }
    Ok(ids)
}

fn normalize_telegram_admin_chat_ids(raw: &str) -> Result<String, String> {
    Ok(parse_telegram_admin_chat_ids(raw)?.join(","))
}

/// 对外地址：空串合法（= 按请求头推导）；非空必须是纯 `http(s)://host[:port]`。
fn validate_public_base_url(value: &Value) -> AppResult<String> {
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            "settings.base_url_type_invalid",
            None,
            "对外地址必须是字符串 / Public address must be a string",
        )
    })?;
    crate::routes::public_url::parse_public_base_url(raw)
        .map_err(|error| AppError::coded(error.code(), None, error.message()))
}

fn normalize_public_base_url(raw: &str) -> Result<String, String> {
    crate::routes::public_url::parse_public_base_url(raw).map_err(|error| error.message())
}

fn normalize_webhook_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() {
        return Ok(String::new());
    }
    if url.chars().count() > MAX_WEBHOOK_URL_CHARS {
        return Err(format!("Webhook URL 最多 {MAX_WEBHOOK_URL_CHARS} 个字符"));
    }
    // Webhook 正文可能包含告警里的秘密（IP、用户名、错误文本）：只允许
    // 加密传输。回环 http 也不放行——例外会悄悄变成生产绕过口。
    let Some(rest) = url.strip_prefix("https://") else {
        return Err(
            "Webhook URL 必须以 https:// 开头 / Webhook URL must start with https://".to_string(),
        );
    };
    if url
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(
            "Webhook URL 不能包含空白或控制字符 / Webhook URL must not contain whitespace or control characters"
                .to_string(),
        );
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("Webhook URL 缺少主机名 / Webhook URL is missing a host".to_string());
    }
    // 凭据不能出现在 URL 里：curl 的 stderr 会回显目标地址，且设置页/日志
    // 打码稍有不慎就会泄露；https 以外的 scheme 已经在上面拒绝。
    if authority.contains('@') {
        return Err(
            "Webhook URL 不能包含用户名或密码 / Webhook URL must not include a username or password"
                .to_string(),
        );
    }
    // 复用对外地址的 authority 校验：拒绝畸形 IPv6 / 非法端口 / 空主机等。
    if let Err(error) = crate::routes::public_url::validate_authority(authority) {
        let message = match error {
            crate::routes::public_url::BaseUrlError::PortInvalid => {
                "Webhook URL 端口必须是 1-65535 的整数 / Webhook URL port must be an integer from 1 to 65535"
            }
            _ => {
                "Webhook URL 缺少有效主机名或格式非法 / Webhook URL is missing a valid host or is malformed"
            }
        };
        return Err(message.to_string());
    }
    Ok(url.to_string())
}

/// Webhook URL 的三态 PATCH：留空 = 不修改；`null` = 清空；其它按 URL 规则校验。
///
/// 返回值外层 `None` 表示「本次不写这一列」，内层 `Option<String>` 是落库值。
fn validate_optional_webhook_url(value: &Value) -> AppResult<Option<Option<String>>> {
    if value.is_null() {
        return Ok(Some(None));
    }
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            "settings.webhook_url_invalid",
            None,
            "Webhook URL 必须是字符串 / Webhook URL must be a string",
        )
    })?;
    if raw.trim().is_empty() {
        return Ok(None);
    }
    normalize_webhook_url(raw)
        .map(|url| Some(Some(url)))
        .map_err(|message| AppError::coded("settings.webhook_url_invalid", None, message))
}

/// Telegram 联系方式：`@name` 或 `https://t.me/name`，统一存 `@name`。
///
/// 用户名规则与 Telegram 一致：5–32 位，只允许 ASCII 字母、数字与下划线。
/// 空串合法（= 未填写）；不支持 `http://`、`t.me/name`（缺 scheme）等写法，
/// 避免公开页渲染出不可点击或错协议的链接。
pub fn normalize_contact_telegram(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let name = if let Some(name) = value.strip_prefix('@') {
        name
    } else if let Some(name) = value.strip_prefix("https://t.me/") {
        // 允许末尾一个 `/`（`https://t.me/name/` 是常见复制结果）。
        name.strip_suffix('/').unwrap_or(name)
    } else {
        return Err(
            "Telegram 联系方式必须形如 @name 或 https://t.me/name / Telegram contact must be @name or https://t.me/name"
                .to_string(),
        );
    };
    let valid_name = (MIN_TELEGRAM_USERNAME_CHARS..=MAX_TELEGRAM_USERNAME_CHARS)
        .contains(&name.chars().count())
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_');
    if !valid_name {
        return Err(format!(
            "Telegram 用户名必须是 {MIN_TELEGRAM_USERNAME_CHARS}-{MAX_TELEGRAM_USERNAME_CHARS} 位字母、数字或下划线 / Telegram username must be {MIN_TELEGRAM_USERNAME_CHARS}-{MAX_TELEGRAM_USERNAME_CHARS} letters, digits or underscores"
        ));
    }
    Ok(format!("@{name}"))
}

/// 邮箱：基础格式校验（单一 `@`、合法本地部分与域名标签），最多 254 字符。
pub fn normalize_contact_email(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.chars().count() > MAX_CONTACT_EMAIL_CHARS {
        return Err(format!(
            "邮箱最多 {MAX_CONTACT_EMAIL_CHARS} 个字符 / Email must be at most {MAX_CONTACT_EMAIL_CHARS} characters"
        ));
    }
    if value
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(
            "邮箱不能包含空白或控制字符 / Email must not contain whitespace or control characters"
                .to_string(),
        );
    }
    let Some((local, domain)) = value.split_once('@') else {
        return Err("邮箱必须包含且只包含一个 @ / Email must contain exactly one @".to_string());
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return Err("邮箱必须包含且只包含一个 @ / Email must contain exactly one @".to_string());
    }
    if local.starts_with('.')
        || local.ends_with('.')
        || local.contains("..")
        || !local
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._%+-".contains(character))
    {
        return Err(
            "邮箱的 @ 前部分不合法 / The part before @ in the email is invalid".to_string(),
        );
    }
    let mut labels = 0usize;
    for label in domain.split('.') {
        labels += 1;
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '-')
        {
            return Err("邮箱域名不合法 / The email domain is invalid".to_string());
        }
    }
    if labels < 2 {
        return Err("邮箱域名必须包含至少一个点 / The email domain must contain a dot".to_string());
    }
    Ok(value.to_string())
}

/// 对外链接：必须 `https://` 开头、主机与端口合法、最多 500 字符。
///
/// 允许路径、查询与片段（联系方式常指向群组/文档），但不接受空白、控制字符
/// 与 `user:pass@` 凭据。空串合法（= 未填写）。
pub fn normalize_contact_url(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.chars().count() > MAX_CONTACT_URL_CHARS {
        return Err(format!(
            "联系方式链接最多 {MAX_CONTACT_URL_CHARS} 个字符 / Contact URL must be at most {MAX_CONTACT_URL_CHARS} characters"
        ));
    }
    if value
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err("联系方式链接不能包含空白或控制字符 / Contact URL must not contain whitespace or control characters".to_string());
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return Err(
            "联系方式链接必须以 https:// 开头 / Contact URL must start with https://".to_string(),
        );
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("联系方式链接缺少主机名 / Contact URL is missing a host".to_string());
    }
    if authority.contains('@') {
        return Err(
            "联系方式链接不能包含用户名或密码 / Contact URL must not include a username or password"
                .to_string(),
        );
    }

    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        // IPv6：[::1] 或 [::1]:8443。
        let Some((host, tail)) = inner.split_once(']') else {
            return Err(
                "联系方式链接的 IPv6 地址不合法 / Contact URL has an invalid IPv6 host".to_string(),
            );
        };
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(
                "联系方式链接的 IPv6 地址不合法 / Contact URL has an invalid IPv6 host".to_string(),
            );
        }
        let port = if tail.is_empty() {
            None
        } else if let Some(port) = tail.strip_prefix(':') {
            Some(port)
        } else {
            return Err(
                "联系方式链接的主机部分不合法 / Contact URL has an invalid host".to_string(),
            );
        };
        (host.to_string(), port)
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.contains(':') || host.is_empty() {
            return Err(
                "联系方式链接的主机部分不合法 / Contact URL has an invalid host".to_string(),
            );
        }
        (host.to_string(), Some(port))
    } else {
        (authority.to_string(), None)
    };

    if host.is_empty() {
        return Err("联系方式链接缺少主机名 / Contact URL is missing a host".to_string());
    }
    if !host
        .chars()
        .all(|character| character.is_alphanumeric() || matches!(character, '-' | '.' | ':'))
    {
        return Err("联系方式链接的主机部分不合法 / Contact URL has an invalid host".to_string());
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return Err("联系方式链接的主机部分不合法 / Contact URL has an invalid host".to_string());
    }
    if let Some(port) = port {
        let parsed = port
            .parse::<u32>()
            .ok()
            .filter(|port| (1..=65535).contains(port));
        if parsed.is_none() {
            return Err(
                "联系方式链接的端口必须是 1-65535 的整数 / Contact URL port must be an integer from 1 to 65535"
                    .to_string(),
            );
        }
    }
    Ok(value.to_string())
}

/// 联系备注：trim 后最多 120 个字符；空串 = 未填写。
pub fn normalize_contact_note(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.chars().count() > MAX_CONTACT_NOTE_CHARS {
        return Err(format!(
            "联系备注最多 {MAX_CONTACT_NOTE_CHARS} 个字符 / Contact note must be at most {MAX_CONTACT_NOTE_CHARS} characters"
        ));
    }
    Ok(value.to_string())
}

/// 公告正文：trim 后最多 2000 个字符；空串 = 没有公告。
pub fn normalize_announcement(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.chars().count() > MAX_ANNOUNCEMENT_CHARS {
        return Err(format!(
            "公告最多 {MAX_ANNOUNCEMENT_CHARS} 个字符 / Announcement must be at most {MAX_ANNOUNCEMENT_CHARS} characters"
        ));
    }
    Ok(value.to_string())
}

/// 公告等级：只允许 `info` / `warning`；空值按默认 `info` 处理。
pub fn normalize_announcement_level(raw: &str) -> Result<String, String> {
    match raw.trim() {
        "" | "info" => Ok("info".to_string()),
        "warning" => Ok("warning".to_string()),
        _ => Err(
            "公告等级只能是 info 或 warning / Announcement level must be info or warning"
                .to_string(),
        ),
    }
}

/// 主控所在国家/地区代码：ISO 3166-1 alpha-2，统一存大写。
///
/// - 空串（含纯空白）= 未设置，合法；
/// - 非空必须是 **2 位 ASCII 字母**，大小写都接受（`jp` → `JP`）。
///
/// 刻意不枚举真实国家代码：ISO 列表会更新，而且这里只是展示用的标记，
/// 不是鉴权/调度输入；把「是不是真实国家」写死只会误伤新代码。
pub fn normalize_master_country_code(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let valid = value.chars().count() == 2
        && value
            .chars()
            .all(|character| character.is_ascii_alphabetic());
    if !valid {
        return Err(
            "主控国家/地区代码必须是 2 位字母（ISO 3166-1 alpha-2）/ The master country code must be two ASCII letters (ISO 3166-1 alpha-2)"
                .to_string(),
        );
    }
    Ok(value.to_ascii_uppercase())
}

/// 主控位置自动探测端点：空串 = 用内置默认地址；非空必须是合法 `https://`。
///
/// 复用 [`normalize_contact_url`] 的主机/端口/凭据校验，只把错误文案换成
/// 这个字段自己的名字。拒绝 `http://` 是本字段的硬约束：探测会带主控的
/// 出站 IP，明文 HTTP 会让路径上的任何一跳看到响应内容（含 `loc`）。
pub fn normalize_master_geo_url(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.chars().count() > MAX_MASTER_GEO_URL_CHARS {
        return Err(format!(
            "主控位置探测地址最多 {MAX_MASTER_GEO_URL_CHARS} 个字符 / Master geo URL must be at most {MAX_MASTER_GEO_URL_CHARS} characters"
        ));
    }
    normalize_contact_url(value).map_err(|_| {
        "主控位置探测地址必须是合法的 https:// 地址 / Master geo URL must be a valid https:// URL"
            .to_string()
    })
}

fn normalize_alert_events(raw: &str) -> Result<String, String> {
    if raw.chars().count() > MAX_ALERT_EVENTS_CHARS {
        return Err(format!("告警事件列表最多 {MAX_ALERT_EVENTS_CHARS} 个字符"));
    }
    let events = crate::alerts::parse_alert_events(raw)?;
    Ok(crate::alerts::format_alert_events(&events))
}

/// WebDAV 用户名：trim、长度上限、不允许冒号（Basic 认证的分隔符）。
fn normalize_backup_webdav_username(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.chars().count() > MAX_BACKUP_WEBDAV_USERNAME_CHARS {
        return Err(format!(
            "WebDAV 用户名最多 {MAX_BACKUP_WEBDAV_USERNAME_CHARS} 个字符"
        ));
    }
    if value.contains(':') {
        return Err("WebDAV 用户名不能包含冒号".to_string());
    }
    if value.chars().any(char::is_control) {
        return Err("WebDAV 用户名不能包含控制字符".to_string());
    }
    Ok(value.to_string())
}

/// 密码：空串（或纯空白）= 保持原值；否则原样保存。
///
/// 允许空格（密码里可能是短语），只挡换行与控制字符——它们会破坏
/// curl 的 stdin 配置格式。
fn validate_optional_password(value: &Value) -> AppResult<Option<String>> {
    let raw = value.as_str().ok_or_else(|| {
        AppError::coded(
            "settings.backup_webdav_password_invalid",
            None,
            "WebDAV 密码必须是字符串 / WebDAV password must be a string",
        )
    })?;
    if raw.trim().is_empty() {
        return Ok(None);
    }
    if raw.chars().count() > MAX_BACKUP_WEBDAV_PASSWORD_CHARS {
        return Err(AppError::coded(
            "settings.backup_webdav_password_invalid",
            None,
            format!(
                "WebDAV 密码最多 {MAX_BACKUP_WEBDAV_PASSWORD_CHARS} 个字符 / \
                 WebDAV password is too long"
            ),
        ));
    }
    if raw.chars().any(|character| character.is_control()) {
        return Err(AppError::coded(
            "settings.backup_webdav_password_invalid",
            None,
            "WebDAV 密码不能包含控制字符 / WebDAV password cannot contain control characters",
        ));
    }
    Ok(Some(raw.to_string()))
}

fn validate_int(label: &str, value: &Value, min: i64, max: i64) -> AppResult<i64> {
    value
        .as_i64()
        .filter(|number| (min..=max).contains(number))
        .ok_or_else(|| {
            AppError::coded(
                "settings.int_out_of_range",
                Some(json!({ "label": label, "min": min, "max": max })),
                format!("{label}需在 {min}-{max} 之间的整数"),
            )
        })
}

/// 新设置项用 JSON 布尔值；写库统一成 `1` / `0`，方便沿用 key/value TEXT 表。
fn validate_bool(label: &str, value: &Value) -> AppResult<bool> {
    value.as_bool().ok_or_else(|| {
        AppError::coded(
            "settings.bool_invalid",
            Some(json!({ "label": label })),
            format!("{label}必须是布尔值 true / false"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use tower::ServiceExt;

    use pierwave_domain::Db;

    /// 设置读取改成「一次快照」后，值必须与逐键读取一致，秘密仍然透明解密。
    ///
    /// 读取次数由 `state.rs` 的 `SettingsCache` 测试覆盖（TTL 内 10 次请求只
    /// 构建一次）；这里验证批量路径没有改变任何字段语义。
    #[tokio::test]
    async fn bulk_load_matches_individual_reads_and_decrypts_secrets() {
        let (_app, state, _admin, _bob) = setup().await;
        repo::settings::set(&state.db.pool, "panel_name", "Bulk Panel")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "login_max_attempts", "7")
            .await
            .unwrap();
        repo::settings::set(
            &state.db.pool,
            TELEGRAM_BOT_TOKEN_KEY,
            &secret_box::encrypt_setting(state.db.secret_key(), "bot-token-canary"),
        )
        .await
        .unwrap();

        let settings = load(&state.db).await;
        assert_eq!(settings.panel_name, "Bulk Panel");
        assert_eq!(settings.login_max_attempts, 7);
        assert_eq!(
            settings.telegram_bot_token, "bot-token-canary",
            "批量读取不能跳过秘密解密"
        );
        assert_eq!(settings.secret_error, None);

        // 同一时刻的逐键读取必须给出相同值（批量快照没有错位 / 串键）。
        assert_eq!(
            repo::settings::get(&state.db.pool, "panel_name")
                .await
                .unwrap()
                .as_deref(),
            Some(settings.panel_name.as_str())
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "login_max_attempts")
                .await
                .unwrap()
                .as_deref(),
            Some("7")
        );
        // 库里仍是密文，只有读取路径透明解密。
        let stored = repo::settings::get(&state.db.pool, TELEGRAM_BOT_TOKEN_KEY)
            .await
            .unwrap()
            .unwrap();
        assert!(secret_box::is_encrypted_setting(&stored));
        assert!(!stored.contains("bot-token-canary"));
    }

    /// R2：只列值不同的非秘密键；秘密键只出键名，值一律为 null。
    #[test]
    fn restore_diff_lists_changed_keys_and_redacts_secrets() {
        let mut before = Settings::default();
        let mut after = Settings::default();
        assert!(
            restore_diff(&before, &after).is_empty(),
            "设置完全一致时必须返回空数组"
        );

        before.backup_encrypt = false;
        before.public_status_enabled = 1;
        before.public_billing_visible = 1;
        before.telegram_bot_enabled = false;
        before.backup_webdav_enabled = false;
        before.telegram_bot_token = "new-secret-canary".into();

        after.backup_encrypt = true;
        after.public_status_enabled = 0;
        after.public_billing_visible = 0;
        after.telegram_bot_enabled = true;
        after.backup_webdav_enabled = true;
        after.telegram_bot_token = "old-secret-canary".into();

        let diff = restore_diff(&before, &after);
        let find = |key: &str| {
            diff.iter()
                .find(|entry| entry["key"] == key)
                .unwrap_or_else(|| panic!("缺少 {key}：{diff:?}"))
        };

        assert_eq!(find("backup_encrypt")["before"], false);
        assert_eq!(find("backup_encrypt")["after"], true);
        assert_eq!(find("public_status_enabled")["before"], 1);
        assert_eq!(find("public_status_enabled")["after"], 0);
        assert_eq!(find("public_billing_visible")["before"], 1);
        assert_eq!(find("public_billing_visible")["after"], 0);
        assert_eq!(find("telegram_bot_enabled")["before"], false);
        assert_eq!(find("telegram_bot_enabled")["after"], true);
        assert_eq!(find("backup_webdav_enabled")["before"], false);
        assert_eq!(find("backup_webdav_enabled")["after"], true);

        let token = find("telegram_bot_token");
        assert_eq!(token["secret"], true);
        assert!(token["before"].is_null() && token["after"].is_null());

        let rendered = serde_json::to_string(&diff).unwrap();
        assert!(!rendered.contains("new-secret-canary"));
        assert!(!rendered.contains("old-secret-canary"));
        assert!(
            diff.iter().all(|entry| entry["key"] != "panel_name"),
            "值没变的键不能出现：{diff:?}"
        );
    }

    async fn setup() -> (Router, AppState, String, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = repo::users::create(
            &db.pool,
            repo::users::NewUser {
                username: "admin".into(),
                password: "devpass".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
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
        let (admin_token, _) = repo::sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let (bob_token, _) = repo::sessions::create(&db.pool, &bob.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={admin_token}", crate::auth::SESSION_COOKIE),
            format!("{}={bob_token}", crate::auth::SESSION_COOKIE),
        )
    }

    async fn request(
        app: &Router,
        cookie: Option<&str>,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        let body = match body {
            Some(body) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, headers, value)
    }

    #[tokio::test]
    async fn defaults_are_returned_and_valid_patch_round_trips() {
        let (app, _state, admin, _bob) = setup().await;

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["panel_name"], "PierWave");
        assert_eq!(body["items"]["login_max_attempts"], 5);
        assert_eq!(body["items"]["login_lock_secs"], 900);
        assert_eq!(
            body["items"]["login_ip_lock_enabled"], false,
            "IP 级登录失败锁定默认关闭（避免匿名请求锁住共享 IP/管理员）"
        );
        assert_eq!(body["items"]["session_ttl_hours"], 720);
        assert_eq!(
            body["items"]["agent_upgrade_concurrency"], 1,
            "批量升级并发默认必须是 1"
        );

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "panel_name": "  我的面板  ",
                "login_max_attempts": 3,
                "login_lock_secs": 120,
                "login_ip_lock_enabled": false,
                "session_ttl_hours": 2,
                "agent_upgrade_concurrency": 3
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "我的面板", "应该 trim");
        assert_eq!(body["items"]["login_max_attempts"], 3);
        assert_eq!(body["items"]["login_lock_secs"], 120);
        assert_eq!(body["items"]["login_ip_lock_enabled"], false);
        assert_eq!(body["items"]["session_ttl_hours"], 2);
        assert_eq!(body["items"]["agent_upgrade_concurrency"], 3);

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["panel_name"], "我的面板");
        assert_eq!(body["items"]["login_max_attempts"], 3);
        assert_eq!(body["items"]["login_lock_secs"], 120);
        assert_eq!(body["items"]["login_ip_lock_enabled"], false);
        assert_eq!(body["items"]["session_ttl_hours"], 2);
        assert_eq!(body["items"]["agent_upgrade_concurrency"], 3);

        // 部分更新只动传了的键。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"panel_name": "又改了一次"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["panel_name"], "又改了一次");
        assert_eq!(body["items"]["login_max_attempts"], 3, "没传的键保持原值");
        assert_eq!(
            body["items"]["login_ip_lock_enabled"], false,
            "没传的 IP 锁定开关保持关闭"
        );
    }

    /// 设置读取统一走 SettingsCache：TTL 内 health / public site / settings 共用
    /// 同一份快照；PATCH 保存后立即失效，下一个请求看到新值（不用等 TTL）。
    #[tokio::test]
    async fn settings_cache_is_shared_by_routes_and_invalidated_by_patch() {
        let (_app, mut state, admin, _bob) = setup().await;
        // 测试默认 TTL=0；这里显式打开 60 秒缓存来验证失效语义。
        state.settings = crate::state::SettingsCache::with_ttl(std::time::Duration::from_secs(60));
        let app = crate::app::router(state.clone());

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["panel_name"], "PierWave");
        let after_first = state.settings.builds();

        // 其它路由命中同一份缓存：不再构建新快照。
        let (status, _, body) = request(&app, None, Method::GET, "/api/v1/health", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["panel_name"], "PierWave");
        let (status, _, body) = request(&app, None, Method::GET, "/api/v1/public/site", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["announcement"], Value::Null);
        assert_eq!(
            state.settings.builds(),
            after_first,
            "health / public site / settings 必须共用一次构建"
        );

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "panel_name": "CacheBusted",
                "agent_base_url": "https://panel.example.test",
                "announcement": "cache-busted announcement",
                "contact_email": "ops@example.test"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "CacheBusted");
        let after_patch = state.settings.builds();

        // 保存后立即生效：health / public site / settings 都是新值。
        let (status, _, body) = request(&app, None, Method::GET, "/api/v1/health", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["panel_name"], "CacheBusted");
        let (status, _, body) = request(&app, None, Method::GET, "/api/v1/public/site", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["announcement"]["text"], "cache-busted announcement");
        assert_eq!(body["contact"]["email"], "ops@example.test");
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["panel_name"], "CacheBusted");
        assert_eq!(
            state.settings.builds(),
            after_patch,
            "PATCH 失效后重建一次，后续路由继续共用"
        );

        // public_url 也读同一份缓存：新建服务器的安装命令使用刚保存的 base。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "cache-base", "address": "10.0.0.1"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["install_command"]
                .as_str()
                .unwrap()
                .contains("https://panel.example.test"),
            "public_url 必须看到已保存的 agent_base_url：{body}"
        );
    }

    #[tokio::test]
    async fn public_base_urls_default_empty_and_round_trip_trimmed() {
        let (app, _state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["agent_base_url"], "");
        assert_eq!(body["items"]["subscription_base_url"], "");

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "agent_base_url": "  https://panel.example.com:8443  ",
                "subscription_base_url": "  HTTP://sub.example.com  ",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["agent_base_url"],
            "https://panel.example.com:8443"
        );
        assert_eq!(
            body["items"]["subscription_base_url"], "http://sub.example.com",
            "scheme 统一小写，首尾空白 trim"
        );

        // 清空同样合法：回到请求头推导。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"agent_base_url": "   ", "subscription_base_url": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["agent_base_url"], "");
        assert_eq!(body["items"]["subscription_base_url"], "");
    }

    #[tokio::test]
    async fn invalid_public_base_urls_are_rejected_with_bilingual_codes() {
        let (app, _state, admin, _bob) = setup().await;
        let cases = [
            ("agent_base_url", json!("panel.example.com")),
            ("agent_base_url", json!("ftp://panel.example.com")),
            ("agent_base_url", json!("https://panel.example.com/path")),
            ("agent_base_url", json!("https://panel.example.com?x=1")),
            ("agent_base_url", json!("https://panel.example.com#top")),
            ("agent_base_url", json!("http://")),
            ("agent_base_url", json!("http://:8787")),
            ("agent_base_url", json!("http://panel.example.com:0")),
            ("agent_base_url", json!("http://panel.example.com:70000")),
            (
                "agent_base_url",
                json!("https://user:pass@panel.example.com"),
            ),
            ("subscription_base_url", json!("https://sub.example.com/")),
            ("subscription_base_url", json!("sub.example.com")),
            ("subscription_base_url", json!("http://")),
            ("subscription_base_url", json!(123)),
        ];
        for (key, value) in cases {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ key: value })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{key}: {body}");
            let code = body["code"].as_str().unwrap();
            assert!(code.starts_with("settings.base_url_"), "{key}: {body}");
            let message = body["error"].as_str().unwrap();
            assert!(message.contains(" / "), "错误信息必须中英双语：{body}");
        }

        // 全量校验：非法地址不能把同一请求里的合法字段半截写库。
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"panel_name": "临时名字", "agent_base_url": "nope"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["panel_name"], "PierWave");
        assert_eq!(body["items"]["agent_base_url"], "");
    }

    #[tokio::test]
    async fn corrupt_public_base_urls_fall_back_to_empty_on_read() {
        let (app, state, admin, _bob) = setup().await;
        for (key, value) in [
            ("agent_base_url", "https://panel.example.com/path"),
            ("subscription_base_url", "ftp://sub.example.com"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        let settings = load(&state.db).await;
        assert_eq!(settings.agent_base_url, "");
        assert_eq!(settings.subscription_base_url, "");

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["agent_base_url"], "");
        assert_eq!(body["items"]["subscription_base_url"], "");
    }

    #[tokio::test]
    async fn unknown_and_out_of_range_settings_are_rejected() {
        let (app, _state, admin, _bob) = setup().await;

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"unknown_key": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("未知的设置项"));

        let long_name = "x".repeat(65);
        for bad in [
            json!({"panel_name": ""}),
            json!({"panel_name": "   "}),
            json!({"panel_name": long_name}),
            json!({"panel_name": 123}),
            json!({"login_max_attempts": 0}),
            json!({"login_max_attempts": 21}),
            json!({"login_max_attempts": "5"}),
            json!({"login_lock_secs": 59}),
            json!({"login_lock_secs": 86401}),
            json!({"session_ttl_hours": 0}),
            json!({"session_ttl_hours": 721}),
            json!({}),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }

        // 全量校验：非法字段不应让同请求里的合法字段落库。
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"panel_name": "临时名字", "login_max_attempts": 999})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["panel_name"], "PierWave", "不该半截写入");
    }

    /// 并发数只接受 1..=5：写入越界直接 400（不做静默夹紧），
    /// 这样调用方能立刻发现自己传错了值；读取侧仍会把库里被手工改坏的值回落成默认 1。
    #[tokio::test]
    async fn agent_upgrade_concurrency_is_validated_and_read_falls_back() {
        let (app, state, admin, _bob) = setup().await;

        for ok in [1, 5] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"agent_upgrade_concurrency": ok})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["agent_upgrade_concurrency"], ok);
        }

        for bad in [json!(0), json!(6), json!(-1), json!(99), json!("2")] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"agent_upgrade_concurrency": bad.clone()})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("Agent 升级并发数"),
                "错误信息要指出字段：{body}"
            );
        }

        // 直接写库绕过接口（模拟手工改坏）：读取回落到默认值 1，runner 仍能工作。
        repo::settings::set(&state.db.pool, "agent_upgrade_concurrency", "99")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.agent_upgrade_concurrency, 1);
    }

    /// 版本更新检测：三项设置的默认值、范围校验与「手工改坏读取回落」。
    ///
    /// 间隔只接受 1–168 小时（0 会变成轮询风暴）；越界直接 400，不做静默夹紧，
    /// 让调用方立刻发现自己传错了值。
    #[tokio::test]
    async fn update_check_settings_are_validated_and_read_falls_back() {
        let (app, state, admin, _bob) = setup().await;

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["update_check_enabled"], true, "默认启用");
        assert_eq!(
            body["items"]["update_check_interval_hours"], 6,
            "默认 6 小时"
        );
        assert_eq!(
            body["items"]["update_check_notify"], true,
            "兼容保留的旧开关默认仍是 true，与 update_available 事件默认勾选一致"
        );
        assert!(
            body["items"]["alert_events"]
                .as_str()
                .unwrap()
                .split(',')
                .any(|event| event == "update_available"),
            "版本更新通知的唯一开关是 alert_events 里的 update_available：{body}"
        );

        for hours in [1, 6, 168] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"update_check_interval_hours": hours})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["update_check_interval_hours"], hours);
        }

        for bad in [json!(0), json!(169), json!(-1), json!("6")] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"update_check_interval_hours": bad.clone()})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("版本更新检测间隔"),
                "错误信息要指出字段：{body}"
            );
        }

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "update_check_enabled": false,
                "update_check_notify": false,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["update_check_enabled"], false);
        assert_eq!(body["items"]["update_check_notify"], false);

        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"update_check_enabled": "yes"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "布尔项必须是 true / false");

        // 直接写库绕过接口（模拟手工改坏）：读取回落到默认值。
        repo::settings::set(&state.db.pool, "update_check_interval_hours", "0")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "update_check_enabled", "wat")
            .await
            .unwrap();
        let loaded = load(&state.db).await;
        assert_eq!(loaded.update_check_interval_hours, 6);
        assert!(loaded.update_check_enabled);
    }

    #[tokio::test]
    async fn settings_require_admin() {
        let (app, _state, _admin, bob) = setup().await;

        let (status, _, body) =
            request(&app, Some(&bob), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");

        let (status, _, body) = request(
            &app,
            Some(&bob),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"panel_name": "我也想改"})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "权限不足");

        let (status, _, _) = request(&app, None, Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn session_ttl_hours_drives_login_session_and_cookie() {
        let (app, state, admin, _bob) = setup().await;

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"session_ttl_hours": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["session_ttl_hours"], 1);

        let (status, headers, body) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({"username": "admin", "password": "devpass"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let cookie = headers
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(
            cookie.contains("Max-Age=3600"),
            "Cookie 有效期必须跟着 session_ttl_hours：{cookie}"
        );

        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;
        let sessions = repo::sessions::list_for_user(&state.db.pool, &admin_id)
            .await
            .unwrap();
        let latest = sessions.last().unwrap();
        assert_eq!(
            latest.expires_at - latest.created_at,
            3600,
            "服务端会话有效期必须是 1 小时"
        );
    }

    /// 会话有效期调短后，已签发且仍按旧 TTL 有效的会话在下一次请求就失效；
    /// 未到新期限的会话仍可用。
    #[tokio::test]
    async fn shortening_session_ttl_invalidates_already_issued_sessions_on_next_check() {
        let (app, state, admin, _bob) = setup().await;
        let admin_id = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap()
            .id;

        // 模拟 2 小时前签发的会话：原 1 小时 expires_at 已通过（这里保持
        // expires_at 在未来，只把 created_at 回拨，验证的是「当前 TTL」这道新闸）。
        sqlx::query("UPDATE sessions SET created_at = created_at - 7200 WHERE user_id = ?")
            .bind(&admin_id)
            .execute(&state.db.pool)
            .await
            .unwrap();

        // 默认 720h 下仍然有效。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/auth/me", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 调短到 1 小时：同一 Cookie 下一次请求立即 401。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"session_ttl_hours": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _, _) =
            request(&app, Some(&admin), Method::GET, "/api/v1/auth/me", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "旧会话必须按新 TTL 失效");

        // 新签发的会话按新 TTL 正常可用。
        let (status, headers, body) = request(
            &app,
            None,
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({"username": "admin", "password": "devpass"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let fresh = headers
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let (status, _, _) =
            request(&app, Some(&fresh), Method::GET, "/api/v1/auth/me", None).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn alert_settings_default_and_round_trip() {
        let (app, _state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["telegram_bot_token"], "");
        assert_eq!(body["items"]["telegram_chat_id"], "");
        assert_eq!(body["items"]["webhook_url"], "");
        assert_eq!(
            body["items"]["webhook_has_url"], false,
            "没有 webhook 时只给 has_url 标记"
        );
        assert_eq!(
            body["items"]["alert_events"],
            "server_offline,user_exhausted,chain_degraded,upgrade_failed,backup_failed,update_available,login_failed,login_new_ip,subscription_new_client,server_cpu_sustained,server_conn_spike",
            "十一类事件全部默认开启（含升级失败）；管理员可以在设置页单独关掉"
        );
        assert_eq!(body["items"]["alert_cooldown_secs"], 600);

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "telegram_bot_token": "  123456:ABC-def_ghi  ",
                "telegram_chat_id": "  -1001234567890  ",
                "webhook_url": "  https://example.test/hooks/pierwave  ",
                "alert_events": " upgrade_failed, server_offline, server_offline ",
                "alert_cooldown_secs": 0,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["telegram_bot_token"], "",
            "Token 不回显，只给 has_token"
        );
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert!(!body.to_string().contains("123456:ABC-def_ghi"), "{body}");
        assert_eq!(body["items"]["telegram_chat_id"], "-1001234567890");
        assert_eq!(
            body["items"]["webhook_url"], "",
            "Webhook 地址可能带 token，GET 不回显"
        );
        assert_eq!(body["items"]["webhook_has_url"], true);
        assert!(
            !body.to_string().contains("example.test/hooks/pierwave"),
            "响应不能泄露 webhook path：{body}"
        );
        assert_eq!(
            body["items"]["alert_events"], "server_offline,upgrade_failed",
            "事件列表要 trim、去重并固定顺序"
        );
        assert_eq!(body["items"]["alert_cooldown_secs"], 0);

        // 上限 86400 合法；空事件列表表示全部关闭，空渠道表示不启用。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "telegram_bot_token": "",
                "telegram_chat_id": "",
                "webhook_url": "",
                "alert_events": "",
                "alert_cooldown_secs": 86400,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["alert_events"], "");
        assert_eq!(body["items"]["alert_cooldown_secs"], 86400);
        assert_eq!(body["items"]["webhook_url"], "");
        assert_eq!(
            body["items"]["webhook_has_url"], true,
            "webhook_url 留空 = 保持不变，不能被清掉"
        );
        assert_eq!(
            body["items"]["telegram_bot_has_token"], true,
            "留空 = 保持不变，已保存的 Token 不能被清掉"
        );
    }

    /// B13：webhook 地址不再明文回显；留空保存保持原值，显式 null 才清空。
    #[tokio::test]
    async fn webhook_is_never_echoed_and_empty_patch_keeps_it() {
        let (app, state, admin, _bob) = setup().await;
        let webhook = "https://hooks.example.test/services/T0KEN-in-path?key=query-secret";

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": webhook })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_url"], "");
        assert_eq!(body["items"]["webhook_has_url"], true);
        assert!(
            !body.to_string().contains("T0KEN-in-path")
                && !body.to_string().contains("query-secret"),
            "响应不能泄露 path/query：{body}"
        );

        // 不携带 webhook_url 的部分更新：保持原值。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "panel_name": "PierWave" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_has_url"], true);

        // 显式空串 = 留空不改；显式 null = 清空。
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let stored = repo::settings::get(&state.db.pool, WEBHOOK_URL_KEY)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            secret_box::reveal_setting(state.db.secret_key(), &stored).unwrap(),
            webhook,
            "留空不能改写已保存的 webhook"
        );

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_has_url"], false);
        assert_eq!(
            repo::settings::get(&state.db.pool, WEBHOOK_URL_KEY)
                .await
                .unwrap()
                .as_deref(),
            Some(""),
            "null 必须清空 webhook"
        );
    }

    /// 升级前遗留的 http:// Webhook 不能被静默清空：原值保留、标记 invalid、
    /// API 回传打码值，真实告警暂停；保存 https 或清空后恢复正常。
    #[tokio::test]
    async fn legacy_http_webhook_is_preserved_flagged_and_repaired_with_https() {
        let (app, state, admin, _bob) = setup().await;
        let legacy = "http://legacy.example.test/hooks/secret?token=legacy-secret";
        repo::settings::set(&state.db.pool, WEBHOOK_URL_KEY, legacy)
            .await
            .unwrap();

        // 空值保持空：没有配置时不要伪造 invalid。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_has_url"], true);
        assert_eq!(body["items"]["webhook_invalid"], true);
        assert_eq!(body["items"]["webhook_needs_https"], true);
        assert_eq!(
            body["items"]["webhook_url_masked"],
            "http://legacy.example.test/***"
        );
        assert_eq!(
            body["items"]["webhook_url"], "",
            "合法/无效地址都不明文回显"
        );
        assert!(
            !body.to_string().contains("legacy-secret")
                && !body.to_string().contains("/hooks/secret"),
            "打码不能泄露 path/query：{body}"
        );

        let loaded = load(&state.db).await;
        assert_eq!(loaded.webhook_url, legacy, "loader 必须保留库中原值");
        assert!(loaded.webhook_url_invalid);
        // 空串仍是「不修改」，不能因此丢掉原值。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_invalid"], true);
        assert_eq!(body["items"]["webhook_has_url"], true);
        assert_eq!(load(&state.db).await.webhook_url, legacy);

        // 改成合法 https：invalid 清掉，原值被替换，has_url 仍为 true。
        let fixed = "https://hooks.example.test/new-path";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": fixed })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_invalid"], false);
        assert_eq!(body["items"]["webhook_needs_https"], false);
        assert_eq!(body["items"]["webhook_url_masked"], "");
        assert_eq!(body["items"]["webhook_has_url"], true);
        let loaded = load(&state.db).await;
        assert_eq!(loaded.webhook_url, fixed);
        assert!(!loaded.webhook_url_invalid);

        // null 清空后回到真正的空状态（不是 invalid）。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_has_url"], false);
        assert_eq!(body["items"]["webhook_invalid"], false);
        assert_eq!(body["items"]["webhook_url_masked"], "");
        let loaded = load(&state.db).await;
        assert_eq!(loaded.webhook_url, "");
        assert!(!loaded.webhook_url_invalid);
    }

    /// 升级前遗留的 http:// WebDAV 地址不能被静默清空：原值保留、标记 invalid、
    /// API/UI 原样可见，真实备份暂停；改成 https 后修复，空值仍保持空。
    #[tokio::test]
    async fn legacy_http_webdav_url_is_preserved_flagged_and_repaired_with_https() {
        let (app, state, admin, _bob) = setup().await;
        let legacy = "http://dav.legacy.example.test:8080/dav/backup";

        // 空值保持空：没有配置时不要伪造 invalid。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_url"], "");
        assert_eq!(body["items"]["backup_webdav_url_invalid"], false);
        assert_eq!(body["items"]["backup_webdav_url_needs_https"], false);

        repo::settings::set(&state.db.pool, BACKUP_WEBDAV_URL_KEY, legacy)
            .await
            .unwrap();
        // 地址是可见设置（不是秘密），无效值仍原样回显 + 内联警告标记。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_url"], legacy);
        assert_eq!(body["items"]["backup_webdav_url_invalid"], true);
        assert_eq!(body["items"]["backup_webdav_url_needs_https"], true);

        let loaded = load(&state.db).await;
        assert_eq!(loaded.backup_webdav_url, legacy, "loader 必须保留库中原值");
        assert!(loaded.backup_webdav_url_invalid);

        // 无效地址不能被用于真实备份。
        assert!(
            crate::remote_backup::client_for(&loaded).is_none(),
            "旧 http 地址不能用于真实备份"
        );

        // 无效地址 + 开启异地备份：拒绝并给出明确原因（不是清空后说未填写）。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": true,
                "backup_webdav_password": "pass",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "settings.backup_webdav_url_invalid");
        assert!(!load(&state.db).await.backup_webdav_enabled);

        // 改成合法 https：invalid 清掉，原值被替换。
        let fixed = "https://dav.example.test/dav";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "backup_webdav_url": fixed })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_url"], fixed);
        assert_eq!(body["items"]["backup_webdav_url_invalid"], false);
        assert_eq!(body["items"]["backup_webdav_url_needs_https"], false);
        let loaded = load(&state.db).await;
        assert_eq!(loaded.backup_webdav_url, fixed);
        assert!(!loaded.backup_webdav_url_invalid);

        // 空串清空后回到真正的空状态（不是 invalid）。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "backup_webdav_url": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_url"], "");
        assert_eq!(body["items"]["backup_webdav_url_invalid"], false);
    }

    /// 存量 http:// 地址 + 开启异地备份时，管理员仍能关闭备份并保存其它设置：
    /// 前端回传的旧非法 URL 被忽略（保留 invalid 标记），不会被当作合法地址写库。
    #[tokio::test]
    async fn closing_remote_backup_with_invalid_url_still_saves_other_settings() {
        let (app, state, admin, _bob) = setup().await;
        let legacy = "http://dav.legacy.example.test:8080/dav";
        for (key, value) in [
            (BACKUP_WEBDAV_ENABLED_KEY, "1"),
            (BACKUP_WEBDAV_URL_KEY, legacy),
            (BACKUP_WEBDAV_PASSWORD_KEY, "pass"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        // 前端保存表单的形态：明确关闭 + 仍回传已保存的非法 URL + 改其它设置。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": false,
                "backup_webdav_url": legacy,
                "backup_webdav_username": "backup-user",
                "backup_webdav_interval_hours": 12,
                "backup_webdav_keep": 5,
                "panel_name": "Closed Backup Panel",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_enabled"], false);
        assert_eq!(
            body["items"]["backup_webdav_url"], legacy,
            "关闭时保留旧非法地址原值，不能丢掉 invalid 标记"
        );
        assert_eq!(body["items"]["backup_webdav_url_invalid"], true);
        assert_eq!(body["items"]["backup_webdav_username"], "backup-user");
        assert_eq!(body["items"]["backup_webdav_interval_hours"], 12);
        assert_eq!(body["items"]["backup_webdav_keep"], 5);
        assert_eq!(body["items"]["panel_name"], "Closed Backup Panel");
        let loaded = load(&state.db).await;
        assert!(!loaded.backup_webdav_enabled);
        assert_eq!(loaded.backup_webdav_url, legacy);
        assert!(loaded.backup_webdav_url_invalid);
        assert_eq!(loaded.backup_webdav_interval_hours, 12);
        assert_eq!(loaded.backup_webdav_keep, 5);
        assert_eq!(loaded.panel_name, "Closed Backup Panel");

        // 关闭状态下提交一个新的非法 URL：不写库、不当作合法地址，其它字段照常保存。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": false,
                "backup_webdav_url": "http://new-invalid.example.test/dav",
                "backup_webdav_keep": 4,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["backup_webdav_url"], legacy,
            "新的非法 URL 不能写库，更不能当成合法地址"
        );
        assert_eq!(body["items"]["backup_webdav_url_invalid"], true);
        assert_eq!(body["items"]["backup_webdav_keep"], 4);
        let loaded = load(&state.db).await;
        assert_eq!(loaded.backup_webdav_url, legacy);
        assert!(loaded.backup_webdav_url_invalid);

        // 写入合法 https（即使备份仍关闭）才会清除 invalid 标记。
        let fixed = "https://dav.example.test/dav";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": false,
                "backup_webdav_url": fixed,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_url"], fixed);
        assert_eq!(body["items"]["backup_webdav_url_invalid"], false);
        let loaded = load(&state.db).await;
        assert_eq!(loaded.backup_webdav_url, fixed);
        assert!(!loaded.backup_webdav_url_invalid);

        // 开启备份时仍强制合法 https：非法 URL 返回 400，且不落库。
        repo::settings::set(&state.db.pool, BACKUP_WEBDAV_URL_KEY, legacy)
            .await
            .unwrap();
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": true,
                "backup_webdav_url": legacy,
                "backup_webdav_password": "pass",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "settings.backup_webdav_url_invalid");
        let loaded = load(&state.db).await;
        assert!(!loaded.backup_webdav_enabled, "失败请求不能打开异地备份");
        assert_eq!(loaded.backup_webdav_url, legacy);
        assert!(loaded.backup_webdav_url_invalid);
    }

    /// 解密失败仍走既有 secret_errors 路径：坏的 WebDAV 密码不能被当成
    /// 「地址非法」，旧 http 地址仍按自己的 invalid 标记保留。
    #[tokio::test]
    async fn undecryptable_webdav_password_keeps_secret_error_and_url_flag() {
        let (app, state, admin, _bob) = setup().await;
        let legacy = "http://dav.legacy.example.test/dav";
        repo::settings::set(&state.db.pool, BACKUP_WEBDAV_URL_KEY, legacy)
            .await
            .unwrap();
        let other = SecretKey::generate().unwrap();
        repo::settings::set(
            &state.db.pool,
            BACKUP_WEBDAV_PASSWORD_KEY,
            &secret_box::encrypt_setting(&other, "webdav-pass-canary"),
        )
        .await
        .unwrap();
        let loaded = load(&state.db).await;
        assert_eq!(loaded.backup_webdav_url, legacy);
        assert!(loaded.backup_webdav_url_invalid);
        assert_eq!(loaded.backup_webdav_password, "");
        assert!(loaded.secret_error.is_some());
        assert!(loaded
            .secret_broken_keys
            .contains(&BACKUP_WEBDAV_PASSWORD_KEY));
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["secret_errors"]["keys"],
            json!([BACKUP_WEBDAV_PASSWORD_KEY]),
            "{body}"
        );
        assert_eq!(body["items"]["backup_webdav_url"], legacy);
        assert_eq!(body["items"]["backup_webdav_url_invalid"], true);
    }

    /// 解密失败仍按既有 secret_errors 路径处理，不能被误当成旧 http 值保留。
    #[tokio::test]
    async fn undecryptable_webhook_keeps_secret_error_path_not_legacy_value() {
        let (app, state, admin, _bob) = setup().await;
        let other = SecretKey::generate().unwrap();
        repo::settings::set(
            &state.db.pool,
            WEBHOOK_URL_KEY,
            &secret_box::encrypt_setting(&other, "http://legacy.example.test/hook"),
        )
        .await
        .unwrap();
        let loaded = load(&state.db).await;
        assert_eq!(loaded.webhook_url, "");
        assert!(!loaded.webhook_url_invalid, "解密失败不是 http 校验失败");
        assert!(loaded.secret_error.is_some());
        assert!(loaded.secret_broken_keys.contains(&WEBHOOK_URL_KEY));
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["webhook_invalid"], false);
        assert_eq!(body["items"]["webhook_url_masked"], "");
        assert_eq!(
            body["secret_errors"]["keys"],
            json!([WEBHOOK_URL_KEY]),
            "{body}"
        );
    }

    #[tokio::test]
    async fn invalid_alert_settings_are_rejected() {
        let (app, _state, admin, _bob) = setup().await;

        let cases = [
            json!({"telegram_bot_token": "a b"}),
            json!({"telegram_bot_token": "x".repeat(MAX_TELEGRAM_TOKEN_CHARS + 1)}),
            json!({"telegram_bot_token": 123}),
            json!({"telegram_chat_id": "a b"}),
            json!({"telegram_chat_id": "x".repeat(MAX_TELEGRAM_CHAT_ID_CHARS + 1)}),
            json!({"webhook_url": "ftp://example.test/hook"}),
            json!({"webhook_url": "example.test/hook"}),
            json!({"webhook_url": "http://example.test/hook"}),
            json!({"webhook_url": "http://127.0.0.1:8787/hook"}),
            json!({"webhook_url": "http://"}),
            json!({"webhook_url": "https://exa mple.test/hook"}),
            // Basic 凭据不能出现在 webhook URL 里（会进 curl stderr / 日志）。
            json!({"webhook_url": "https://user:pass@hooks.example.test/hook"}),
            json!({"webhook_url": "https://user@hooks.example.test/hook"}),
            json!({"webhook_url": "https://hooks.example.test@evil.example/hook"}),
            // 畸形 / 非法 authority：缺右括号、非法 IPv6、非法端口、空 host。
            json!({"webhook_url": "https://[::1/hook"}),
            json!({"webhook_url": "https://[zzzz::1]/hook"}),
            json!({"webhook_url": "https://[::1]extra/hook"}),
            json!({"webhook_url": "https://hooks.example.test:99999/hook"}),
            json!({"webhook_url": "https://hooks.example.test:notaport/hook"}),
            json!({"webhook_url": "https://hooks.example.test:0/hook"}),
            json!({"webhook_url": "https://:8443/hook"}),
            json!({"webhook_url": "https:///hook"}),
            json!({"webhook_url": "https://hook\ns.example.test/x"}),
            json!({"webhook_url": "https://hooks.example.test/\thook"}),
            json!({"webhook_url": "x".repeat(MAX_WEBHOOK_URL_CHARS + 1)}),
            json!({"alert_events": "server_offline,nope"}),
            json!({"alert_events": "x".repeat(MAX_ALERT_EVENTS_CHARS + 1)}),
            json!({"alert_cooldown_secs": -1}),
            json!({"alert_cooldown_secs": 86401}),
            json!({"alert_cooldown_secs": "600"}),
        ];
        for bad in cases {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }
    }

    /// 合法路径 / 查询 / 端口 / IPv6 字面量仍可保存；新校验只挡凭据与畸形 authority。
    #[tokio::test]
    async fn webhook_url_accepts_valid_path_query_ipv6_but_rejects_credentials() {
        let (app, _state, admin, _bob) = setup().await;
        let valid = [
            "https://hooks.example.test/alert",
            "https://hooks.example.test:8443/services/T0KEN?key=value",
            "https://hooks.example.test/hook?email=a@b.example",
            "https://[2001:db8::1]/hook",
            "https://[2001:db8::1]:8443/hook?x=1",
        ];
        for url in valid {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "webhook_url": url })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "合法 URL 被拒：{url} / {body}");
            assert_eq!(body["items"]["webhook_has_url"], true, "{body}");
        }

        // 带凭据的 URL 直接 400，且错误响应不能回显密码；库中值不被改写。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "webhook_url": "https://user:super-secret@hooks.example.test/hook" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "settings.webhook_url_invalid", "{body}");
        assert!(
            !body.to_string().contains("super-secret") && !body.to_string().contains("user:"),
            "错误响应不能回显凭据：{body}"
        );
    }

    #[tokio::test]
    async fn corrupt_alert_settings_fall_back_to_defaults_on_read() {
        let (app, state, admin, _bob) = setup().await;

        for (key, value) in [
            ("telegram_bot_token", "bad token"),
            ("telegram_chat_id", "bad chat id"),
            ("webhook_url", "ftp://example.test/hook"),
            ("alert_events", "server_offline,wat"),
            ("alert_cooldown_secs", "999999"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }

        let settings = load(&state.db).await;
        assert_eq!(settings.telegram_bot_token, "");
        assert_eq!(settings.telegram_chat_id, "");
        // Webhook 的非法旧值是例外：不能静默清空，保留原值但标记 invalid，
        // 管理员仍能在设置页看到打码后的地址并修改。
        assert_eq!(settings.webhook_url, "ftp://example.test/hook");
        assert!(settings.webhook_url_invalid);
        assert_eq!(settings.alert_events, DEFAULT_ALERT_EVENTS);
        assert_eq!(settings.alert_cooldown_secs, DEFAULT_ALERT_COOLDOWN_SECS);

        // 空事件列表是合法值，不能被回落成默认（否则「全部关闭」失效）。
        repo::settings::set(&state.db.pool, "alert_events", "")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.alert_events, "");

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["alert_events"], "");
    }

    #[tokio::test]
    async fn public_status_enabled_accepts_only_zero_or_one() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(
            body["items"]["public_status_enabled"], 1,
            "公开状态页默认开启"
        );

        for ok in [0, 1] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"public_status_enabled": ok})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["public_status_enabled"], ok);
        }

        for bad in [json!(2), json!(-1), json!("1"), json!(true)] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"public_status_enabled": bad.clone()})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("公开状态页"),
                "错误信息要指出字段：{body}"
            );
        }

        // 直接写库绕过接口（模拟手工改坏）：读取回落到默认值 1。
        repo::settings::set(&state.db.pool, "public_status_enabled", "9")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.public_status_enabled, 1);
    }

    /// 公开费用可见性：默认 1（兼容旧行为）；只接受 0 / 1；手工改坏回落默认。
    #[tokio::test]
    async fn public_billing_visible_accepts_only_zero_or_one() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(
            body["items"]["public_billing_visible"], 1,
            "费用默认公开，保持升级前的行为"
        );

        for ok in [0, 1] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"public_billing_visible": ok})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["public_billing_visible"], ok);
        }

        for bad in [json!(2), json!(-1), json!("0"), json!(true), json!(null)] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({"public_billing_visible": bad.clone()})),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("公开费用"),
                "错误信息要指出字段：{body}"
            );
        }

        // 手工改坏：读取回落默认 1，不能因为一个坏键让设置页整体打不开。
        repo::settings::set(&state.db.pool, "public_billing_visible", "9")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.public_billing_visible, 1);
    }

    /// 人工主控国家代码：默认空串；大小写归一为大写；只接受 2 位字母；
    /// 空串与 `null` 都表示清空；手工改坏的值读取时回落空串。
    #[tokio::test]
    async fn master_country_override_normalizes_case_validates_and_clears() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["master_country_override"], "", "默认未设置");

        for (input, expected) in [(" jp ", "JP"), ("DE", "DE"), ("fr", "FR")] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "master_country_override": input })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(
                body["items"]["master_country_override"], expected,
                "输入 {input:?} 必须归一为大写"
            );
        }

        for bad in [
            json!("J"),
            json!("JPN"),
            json!("J1"),
            json!("1A"),
            json!("日本"),
            json!(12),
            json!(true),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "master_country_override": bad.clone() })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("主控"),
                "错误信息要指出字段：{body}"
            );
            assert_eq!(
                load(&state.db).await.master_country_override,
                "FR",
                "非法请求不能改动已保存的值"
            );
        }

        // 空串清空。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_country_override": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["master_country_override"], "");

        // 重新配置后，`null` 同样表示清空（与公开联系方式同口径）。
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_country_override": "cn" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_country_override": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["master_country_override"], "");

        // 手工改坏（绕过接口）：读取回落空串，小写的存量值则归一。
        repo::settings::set(&state.db.pool, "master_country_override", "bad")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.master_country_override, "");
        repo::settings::set(&state.db.pool, "master_country_override", "gb")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.master_country_override, "GB");
    }

    /// 自动探测开关：默认 `true`；只接受 JSON 布尔值；手工改坏回落 `true`。
    #[tokio::test]
    async fn master_geo_auto_defaults_true_and_accepts_bool() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["master_geo_auto"], true, "自动探测默认开启");

        for ok in [false, true] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "master_geo_auto": ok })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["master_geo_auto"], ok);
        }

        for bad in [json!(1), json!(0), json!("true"), json!(null)] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "master_geo_auto": bad.clone() })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("自动探测"),
                "错误信息要指出字段：{body}"
            );
        }

        // 手工改坏：默认 true，不能因为一个坏键让设置页整体打不开。
        repo::settings::set(&state.db.pool, "master_geo_auto", "maybe")
            .await
            .unwrap();
        assert!(load(&state.db).await.master_geo_auto);
        repo::settings::set(&state.db.pool, "master_geo_auto", "0")
            .await
            .unwrap();
        assert!(!load(&state.db).await.master_geo_auto);
        repo::settings::set(&state.db.pool, "master_geo_auto", "1")
            .await
            .unwrap();
        assert!(load(&state.db).await.master_geo_auto);
    }

    /// 探测端点：空 = 用默认地址；非空只接受合法 https；空串 / null 可清空。
    #[tokio::test]
    async fn master_geo_url_accepts_empty_or_https_only() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["master_geo_url"], "", "默认用内置端点");

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_geo_url": "  https://geo.example.test/trace  " })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["master_geo_url"], "https://geo.example.test/trace",
            "地址要 trim"
        );

        // 空串与 null 都表示恢复默认端点。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_geo_url": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["master_geo_url"], "");

        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_geo_url": "https://geo.example.test/trace" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_geo_url": null })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["master_geo_url"], "");

        for bad in [
            json!("http://geo.example.test/trace"),
            json!("ftp://geo.example.test/trace"),
            json!("geo.example.test/trace"),
            json!("https://"),
            json!("https://user:pass@geo.example.test/trace"),
            json!(12),
            json!(true),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "master_geo_url": bad.clone() })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("探测地址"),
                "错误信息要指出字段：{body}"
            );
        }

        // 手工改坏：读取回落默认端点，不会把非法地址交给后台任务。
        repo::settings::set(&state.db.pool, "master_geo_url", "http://bad.test/trace")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.master_geo_url, "");
    }

    /// `master_country_detected` 是只读字段：PATCH 被拒绝，GET 能回显
    /// 后台写入的值；小写存量值读取时归一。
    #[tokio::test]
    async fn master_country_detected_is_read_only_and_persisted() {
        let (app, state, admin, _bob) = setup().await;

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "master_country_detected": "US" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(load(&state.db).await.master_country_detected, "");

        // 后台探测直接写库（模拟 run_round）；GET 能看到结果。
        repo::settings::set(&state.db.pool, "master_country_detected", "jp")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.master_country_detected, "JP");
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["master_country_detected"], "JP");
    }

    /// 有效国家：人工 override 优先，清空后回退自动探测结果。
    #[test]
    fn effective_master_country_prefers_override_then_detected() {
        let mut settings = Settings::default();
        assert_eq!(settings.effective_master_country_code(), None);

        settings.master_country_detected = "JP".to_string();
        assert_eq!(settings.effective_master_country_code(), Some("JP"));

        settings.master_country_override = "DE".to_string();
        assert_eq!(
            settings.effective_master_country_code(),
            Some("DE"),
            "人工设置必须压过自动探测"
        );

        settings.master_country_override.clear();
        assert_eq!(
            settings.effective_master_country_code(),
            Some("JP"),
            "清空人工设置后回退到探测结果"
        );

        settings.master_country_detected.clear();
        assert_eq!(settings.effective_master_country_code(), None);
    }

    /// 公开主控位置：默认 `false`（安全默认）；只接受 JSON 布尔值；
    /// 手工改坏回落 `false`。
    #[tokio::test]
    async fn public_master_location_defaults_to_false_and_accepts_bool() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(
            body["items"]["public_master_location"], false,
            "默认不公开主控位置"
        );

        for ok in [true, false] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "public_master_location": ok })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["public_master_location"], ok);
        }

        for bad in [json!(1), json!(0), json!("true"), json!(null)] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "public_master_location": bad.clone() })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(
                body["error"].as_str().unwrap().contains("公开主控位置"),
                "错误信息要指出字段：{body}"
            );
        }

        // 手工改坏：默认 false，不能因为一个坏键让设置页整体打不开。
        repo::settings::set(&state.db.pool, "public_master_location", "yes")
            .await
            .unwrap();
        assert!(!load(&state.db).await.public_master_location);
        repo::settings::set(&state.db.pool, "public_master_location", "1")
            .await
            .unwrap();
        assert!(load(&state.db).await.public_master_location);
        repo::settings::set(&state.db.pool, "public_master_location", "0")
            .await
            .unwrap();
        assert!(!load(&state.db).await.public_master_location);
    }

    /// 公开 24h 资源趋势的两个开关：默认 `false`；只接受 JSON 布尔值；
    /// 手工改坏回落 `false`（设置页始终能打开）。
    #[tokio::test]
    async fn public_server_metrics_switches_default_false_and_accept_bool() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(
            body["items"]["public_server_metrics"], false,
            "默认不公开资源趋势"
        );
        assert_eq!(
            body["items"]["public_server_conn_process"], false,
            "默认不公开连接数/进程数趋势"
        );

        for (key, label) in [
            ("public_server_metrics", "公开服务器资源趋势"),
            ("public_server_conn_process", "公开连接数/进程数趋势"),
        ] {
            for ok in [true, false] {
                let mut payload = serde_json::Map::new();
                payload.insert(key.to_string(), json!(ok));
                let (status, _, body) = request(
                    &app,
                    Some(&admin),
                    Method::PATCH,
                    "/api/v1/settings",
                    Some(Value::Object(payload)),
                )
                .await;
                assert_eq!(status, StatusCode::OK, "{body}");
                assert_eq!(body["items"][key], ok, "{body}");
            }

            for bad in [json!(1), json!(0), json!("true"), json!(null)] {
                let mut payload = serde_json::Map::new();
                payload.insert(key.to_string(), bad.clone());
                let (status, _, body) = request(
                    &app,
                    Some(&admin),
                    Method::PATCH,
                    "/api/v1/settings",
                    Some(Value::Object(payload)),
                )
                .await;
                assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {key}={bad}");
                assert!(
                    body["error"].as_str().unwrap().contains(label),
                    "错误信息要指出字段：{body}"
                );
            }
        }

        // 手工改坏（绕过 PATCH）：读取回落 false；写库用的 1/0 与 true/false 都认。
        repo::settings::set(&state.db.pool, PUBLIC_SERVER_METRICS_KEY, "yes")
            .await
            .unwrap();
        assert!(!load(&state.db).await.public_server_metrics);
        repo::settings::set(&state.db.pool, PUBLIC_SERVER_METRICS_KEY, "1")
            .await
            .unwrap();
        assert!(load(&state.db).await.public_server_metrics);
        repo::settings::set(&state.db.pool, PUBLIC_SERVER_CONN_PROCESS_KEY, "true")
            .await
            .unwrap();
        assert!(load(&state.db).await.public_server_conn_process);
        repo::settings::set(&state.db.pool, PUBLIC_SERVER_CONN_PROCESS_KEY, "0")
            .await
            .unwrap();
        assert!(!load(&state.db).await.public_server_conn_process);
    }

    /// 异地备份：默认值、地址规范化、密码不回显、留空保持不变。
    #[tokio::test]
    async fn backup_webdav_settings_never_echo_the_password() {
        let (app, state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["backup_webdav_enabled"], false, "默认关闭");
        assert_eq!(body["items"]["backup_webdav_url"], "");
        assert_eq!(body["items"]["backup_webdav_username"], "");
        assert_eq!(body["items"]["backup_webdav_password"], "");
        assert_eq!(body["items"]["backup_webdav_has_password"], false);
        assert_eq!(body["items"]["backup_webdav_interval_hours"], 24);
        assert_eq!(body["items"]["backup_webdav_keep"], 7);

        let secret = "s3cret-pass";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": true,
                "backup_webdav_url": "  https://dav.example.com/remote.php/dav/files/user/pierwave/  ",
                "backup_webdav_username": "  pierwave  ",
                "backup_webdav_password": secret,
                "backup_webdav_interval_hours": 12,
                "backup_webdav_keep": 3,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["backup_webdav_url"],
            "https://dav.example.com/remote.php/dav/files/user/pierwave",
            "地址要 trim、去掉末尾斜杠"
        );
        assert_eq!(body["items"]["backup_webdav_username"], "pierwave");
        assert_eq!(
            body["items"]["backup_webdav_password"], "",
            "密码绝不能出现在 API 响应里"
        );
        assert_eq!(body["items"]["backup_webdav_has_password"], true);
        assert_eq!(body["items"]["backup_webdav_interval_hours"], 12);
        assert_eq!(body["items"]["backup_webdav_keep"], 3);
        assert!(
            !body.to_string().contains(secret),
            "响应体任何位置都不能出现密码：{body}"
        );

        // 密码已落库（客户端要用），但只存在服务端。
        assert_eq!(load(&state.db).await.backup_webdav_password, secret);

        // 留空保存 = 保持不变，不能把已保存的密码清掉。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"backup_webdav_password": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_has_password"], true);
        assert_eq!(load(&state.db).await.backup_webdav_password, secret);

        // 显式换成新密码才覆盖。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"backup_webdav_password": "new-pass"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!body.to_string().contains("new-pass"), "{body}");
        assert_eq!(load(&state.db).await.backup_webdav_password, "new-pass");
    }

    /// Telegram Token 与 WebDAV 密码同一语义：GET/PATCH 都不回显，留空保持不变。
    #[tokio::test]
    async fn telegram_token_is_masked_and_blank_keeps_the_saved_value() {
        use std::sync::Arc;

        use crate::alerts::{AlertKind, Alerts, RecordingTransport};

        let (app, mut state, admin, _bob) = setup().await;
        let secret = "123456:ABC-secret-token";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "telegram_bot_token": secret,
                "telegram_chat_id": "-1001234567890",
                "alert_cooldown_secs": 0,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["telegram_bot_token"], "",
            "PATCH 响应也不能回显 Token"
        );
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert!(
            !body.to_string().contains(secret),
            "响应体任何位置都不能出现 Token：{body}"
        );

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["telegram_bot_token"], "");
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert!(
            !body.to_string().contains(secret),
            "GET 不能回显 Token：{body}"
        );

        // 留空 = 保持不变（不能把已保存的 Token 清掉）。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"telegram_bot_token": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert_eq!(load(&state.db).await.telegram_bot_token, secret);

        // 告警仍然使用库里的真实值（不是 GET 返回的掩码）。
        let transport = Arc::new(RecordingTransport::default());
        state.alerts = Alerts::new(transport.clone());
        crate::alerts::notify(
            &state,
            AlertKind::LoginFailed,
            "admin",
            "连续登录失败 / Repeated login failures",
            "test",
        )
        .await;
        let sent = transport.wait_for(1).await;
        assert!(
            sent[0].url.contains(secret),
            "Telegram 投递必须用库里的真实 Token：{}",
            sent[0].url
        );

        // 新值生效；响应仍然只给 has_token。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"telegram_bot_token": "654321:NEW-token"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["telegram_bot_token"], "");
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert!(!body.to_string().contains("654321:NEW-token"), "{body}");
        assert_eq!(load(&state.db).await.telegram_bot_token, "654321:NEW-token");
    }

    /// 用户 Bot 的三个设置项：Token 永不回显、用户名规范化、开关默认关闭。
    #[tokio::test]
    async fn user_bot_settings_are_masked_and_default_off() {
        let (app, state, admin, _bob) = setup().await;

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["user_bot_enabled"], false, "默认关闭");
        assert_eq!(body["items"]["user_bot_token"], "");
        assert_eq!(body["items"]["user_bot_has_token"], false);
        assert_eq!(body["items"]["user_bot_username"], "");

        let secret = "987654:USER-BOT-TOKEN";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "user_bot_token": secret,
                "user_bot_username": "@PierWaveUserBot",
                "user_bot_enabled": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["user_bot_token"], "");
        assert_eq!(body["items"]["user_bot_has_token"], true);
        assert_eq!(body["items"]["user_bot_username"], "PierWaveUserBot");
        assert_eq!(body["items"]["user_bot_enabled"], true);
        assert!(
            !body.to_string().contains(secret),
            "响应体不能出现用户 Bot Token：{body}"
        );

        let loaded = load(&state.db).await;
        assert_eq!(loaded.user_bot_token, secret);
        assert_eq!(loaded.user_bot_username, "PierWaveUserBot");
        assert!(loaded.user_bot_enabled);
        assert!(
            pierwave_domain::secret_box::is_encrypted_setting(
                &repo::settings::get(&state.db.pool, USER_BOT_TOKEN_KEY)
                    .await
                    .unwrap()
                    .unwrap()
            ),
            "用户 Bot Token 必须加密落库"
        );

        // 换 Token 必须立刻清掉旧的 Bot 用户名缓存，绑定深链才不会还指向旧 Bot。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"user_bot_token": "111111:ROTATED-BOT-TOKEN"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["user_bot_username"], "", "{body}");
        let loaded = load(&state.db).await;
        assert_eq!(loaded.user_bot_token, "111111:ROTATED-BOT-TOKEN");
        assert_eq!(loaded.user_bot_username, "");
        // 重新设置用户名（管理员手工配置）后再提交空 Token，用户名不能被清掉。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"user_bot_username": "@RotatedUserBot"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["user_bot_username"], "RotatedUserBot");
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"user_bot_token": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(load(&state.db).await.user_bot_username, "RotatedUserBot");

        // 留空 = 保持 Token；非法用户名 / 非布尔开关必须 400。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"user_bot_token": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            load(&state.db).await.user_bot_token,
            "111111:ROTATED-BOT-TOKEN"
        );

        for payload in [
            json!({"user_bot_username": "bad name"}),
            json!({"user_bot_username": "@ab"}),
            json!({"user_bot_enabled": "yes"}),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(payload.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{payload}: {body}");
        }
    }

    /// 异地备份：URL、间隔、保留份数、用户名/密码的校验与「开启前置条件」。
    #[tokio::test]
    async fn backup_webdav_settings_validate_inputs_and_enable_preconditions() {
        let (app, _state, admin, _bob) = setup().await;

        let cases = [
            ("backup_webdav_url", json!("ftp://dav.example.com/dav")),
            ("backup_webdav_url", json!("http://10.0.0.5:8080/dav")),
            ("backup_webdav_url", json!("http://127.0.0.1:8080/dav")),
            ("backup_webdav_url", json!("dav.example.com/dav")),
            (
                "backup_webdav_url",
                json!("https://user:pass@dav.example.com/dav"),
            ),
            (
                "backup_webdav_url",
                json!("https://dav.example.com/dav?x=1"),
            ),
            ("backup_webdav_interval_hours", json!(0)),
            ("backup_webdav_interval_hours", json!(169)),
            ("backup_webdav_interval_hours", json!("24")),
            ("backup_webdav_keep", json!(0)),
            ("backup_webdav_keep", json!(31)),
            ("backup_webdav_keep", json!("7")),
            ("backup_webdav_username", json!("a:b")),
            ("backup_webdav_username", json!(123)),
            ("backup_webdav_password", json!("line\nbreak")),
            ("backup_webdav_password", json!(123)),
            ("backup_webdav_enabled", json!("true")),
        ];
        for (key, value) in cases {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ key: value.clone() })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{key}={value}: {body}");
            assert!(
                body["code"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("settings."),
                "{key}={value}: {body}"
            );
        }

        // 开启时必须同时具备地址与密码。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"backup_webdav_enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "settings.backup_webdav_url_required");

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": true,
                "backup_webdav_url": "https://dav.example.com/dav",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "settings.backup_webdav_password_required");

        // 同一个请求里补齐地址与密码：允许。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "backup_webdav_enabled": true,
                "backup_webdav_url": "https://dav.example.com/dav",
                "backup_webdav_password": "pass",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["backup_webdav_enabled"], true);
        assert_eq!(
            body["items"]["backup_webdav_url"], "https://dav.example.com/dav",
            "只接受 https"
        );
    }

    /// 库里被手工改坏时，读取回落到默认值，不影响主控启动与其它设置。
    #[tokio::test]
    async fn corrupt_backup_webdav_settings_fall_back_to_defaults() {
        let (_app, state, _admin, _bob) = setup().await;
        for (key, value) in [
            ("backup_webdav_enabled", "maybe"),
            ("backup_webdav_url", "ftp://dav.example.com"),
            ("backup_webdav_username", "a:b"),
            ("backup_webdav_interval_hours", "0"),
            ("backup_webdav_keep", "99"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        let settings = load(&state.db).await;
        assert!(!settings.backup_webdav_enabled);
        assert_eq!(
            settings.backup_webdav_url, "ftp://dav.example.com",
            "非法地址保留原值用于展示与修改，不能静默清空"
        );
        assert!(settings.backup_webdav_url_invalid);
        assert_eq!(settings.backup_webdav_username, "");
        assert_eq!(settings.backup_webdav_interval_hours, 24);
        assert_eq!(settings.backup_webdav_keep, 7);
        // 密码不做规范化：手工写入的值仍然原样读回（可能被用于连接）。
        repo::settings::set(&state.db.pool, "backup_webdav_password", "raw-pass")
            .await
            .unwrap();
        assert_eq!(load(&state.db).await.backup_webdav_password, "raw-pass");
    }

    #[tokio::test]
    async fn admin_bot_settings_default_off_and_round_trip() {
        let (app, _state, admin, _bob) = setup().await;

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["telegram_admin_chat_ids"], "");
        assert_eq!(body["items"]["telegram_bot_enabled"], false, "Bot 默认关闭");

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "telegram_admin_chat_ids": " 42,\n -100123\r\n42, ",
                "telegram_bot_enabled": true,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["telegram_admin_chat_ids"], "42,-100123",
            "管理员列表要 trim、去重"
        );
        assert_eq!(body["items"]["telegram_bot_enabled"], true);

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"telegram_bot_enabled": false, "telegram_admin_chat_ids": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["telegram_bot_enabled"], false);
        assert_eq!(body["items"]["telegram_admin_chat_ids"], "");
    }

    #[tokio::test]
    async fn invalid_admin_bot_settings_are_rejected_and_read_falls_back() {
        let (app, state, admin, _bob) = setup().await;

        let too_many = (0..MAX_TELEGRAM_ADMIN_CHAT_IDS + 1)
            .map(|index| index.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let cases = [
            json!({"telegram_admin_chat_ids": too_many.clone()}),
            json!({"telegram_admin_chat_ids": "1 2,3"}),
            json!({"telegram_admin_chat_ids": "x".repeat(MAX_TELEGRAM_CHAT_ID_CHARS + 1)}),
            json!({"telegram_admin_chat_ids": 42}),
            json!({"telegram_bot_enabled": 1}),
            json!({"telegram_bot_enabled": "true"}),
        ];
        for bad in cases {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "payload: {bad}");
            assert!(!body["error"].as_str().unwrap().is_empty());
        }

        // 手工改坏：读取回落默认值，主控仍能启动。
        repo::settings::set(&state.db.pool, "telegram_bot_enabled", "maybe")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "telegram_admin_chat_ids", &too_many)
            .await
            .unwrap();
        let settings = load(&state.db).await;
        assert!(!settings.telegram_bot_enabled);
        assert_eq!(settings.telegram_admin_chat_ids, "");
        assert!(parse_telegram_admin_chat_ids(" 1,2,1 ").unwrap() == vec!["1", "2"]);
        assert!(
            parse_telegram_admin_chat_ids(" 1\n2,1\r\n ").unwrap()
                == vec!["1".to_string(), "2".to_string()]
        );
    }

    /// 新写入的秘密项在库里必须是密文；读取路径透明解密。
    #[tokio::test]
    async fn secret_settings_are_encrypted_at_rest_and_readable() {
        let (app, state, admin, _bob) = setup().await;
        let token = "123456:ABC-at-rest";
        let password = "webdav-pass-at-rest";
        let webhook = "https://hooks.example.test/services/secret-path";

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "telegram_bot_token": token,
                "backup_webdav_password": password,
                "webhook_url": webhook,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 落盘值：带 enc:v1: 前缀、不含明文。
        for (name, plaintext) in [
            ("telegram_bot_token", token),
            ("backup_webdav_password", password),
            ("webhook_url", webhook),
        ] {
            let raw = repo::settings::get(&state.db.pool, name)
                .await
                .unwrap()
                .unwrap();
            assert!(
                secret_box::is_encrypted_setting(&raw),
                "{name} 必须落密文：{raw}"
            );
            assert!(!raw.contains(plaintext), "{name} 明文不能落库：{raw}");
        }

        // 读取路径：内存设置里是明文，API 只对 Token/密码做掩码。
        let loaded = load(&state.db).await;
        assert!(loaded.secret_error.is_none());
        assert_eq!(loaded.telegram_bot_token, token);
        assert_eq!(loaded.backup_webdav_password, password);
        assert_eq!(loaded.webhook_url, webhook);

        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["telegram_bot_token"], "");
        assert_eq!(body["items"]["telegram_bot_has_token"], true);
        assert_eq!(body["items"]["backup_webdav_password"], "");
        assert_eq!(body["items"]["backup_webdav_has_password"], true);
        assert_eq!(body["items"]["webhook_url"], "");
        assert_eq!(body["items"]["webhook_has_url"], true);
        assert!(!body.to_string().contains(token), "{body}");
        assert!(!body.to_string().contains(password), "{body}");
        assert!(
            !body.to_string().contains("secret-path"),
            "webhook path 不能回显：{body}"
        );
    }

    /// 升级前写下的明文秘密（没有前缀）仍然可用；迁移会把它们加密。
    #[tokio::test]
    async fn legacy_plaintext_secret_settings_stay_usable() {
        let (_app, state, _admin, _bob) = setup().await;
        repo::settings::set(&state.db.pool, "telegram_bot_token", "legacy:token")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "backup_webdav_password", "legacy-pass")
            .await
            .unwrap();

        let loaded = load(&state.db).await;
        assert!(loaded.secret_error.is_none());
        assert_eq!(loaded.telegram_bot_token, "legacy:token");
        assert_eq!(loaded.backup_webdav_password, "legacy-pass");

        // 迁移的 Rust 侧：明文就地加密，迁移后仍可读；第二次不改写。
        let changed = secret_box::encrypt_existing_settings(&state.db.pool, state.db.secret_key())
            .await
            .unwrap();
        assert_eq!(changed.len(), 2, "{changed:?}");
        let loaded = load(&state.db).await;
        assert_eq!(loaded.telegram_bot_token, "legacy:token");
        assert_eq!(loaded.backup_webdav_password, "legacy-pass");
        let changed = secret_box::encrypt_existing_settings(&state.db.pool, state.db.secret_key())
            .await
            .unwrap();
        assert!(changed.is_empty(), "迁移必须幂等：{changed:?}");
    }

    /// 主密钥不匹配：GET 仍返回 200（设置页整体可用），坏掉的秘密字段为空，
    /// 并用 `secret_errors.keys` 明确告诉前端哪些键需要重填。
    #[tokio::test]
    async fn wrong_master_key_is_reported_instead_of_silently_empty() {
        let (app, state, admin, _bob) = setup().await;
        let other = SecretKey::generate().unwrap();
        let sealed = secret_box::encrypt_setting(&other, "123456:written-with-another-key");
        repo::settings::set(&state.db.pool, "telegram_bot_token", &sealed)
            .await
            .unwrap();

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "秘密损坏不能让整页不可用：{body}");
        assert_eq!(body["items"]["telegram_bot_token"], "");
        assert_eq!(body["items"]["telegram_bot_has_token"], false);
        assert_eq!(
            body["secret_errors"]["keys"],
            json!(["telegram_bot_token"]),
            "必须列出解不开的键：{body}"
        );
        let rendered = body.to_string();
        assert!(
            !rendered.contains("written-with-another-key") && !rendered.contains(&sealed),
            "响应不能泄露明文或密文：{rendered}"
        );

        // 内部读取仍能工作（空 Token + secret_error），只是 API 明确标记。
        let settings = load(&state.db).await;
        assert_eq!(settings.telegram_bot_token, "");
        assert!(settings.secret_error.is_some());
    }

    /// 备份加密默认开启；关闭/重新开启都能往返，并且原始落库值正确。
    #[tokio::test]
    async fn backup_encrypt_defaults_true_and_round_trips() {
        let (app, state, admin, _bob) = setup().await;
        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(
            body["items"]["backup_encrypt"], true,
            "加密备份必须默认开启"
        );

        for (value, stored) in [(false, "0"), (true, "1")] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "backup_encrypt": value })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"]["backup_encrypt"], value);
            assert_eq!(
                repo::settings::get(&state.db.pool, "backup_encrypt")
                    .await
                    .unwrap()
                    .as_deref(),
                Some(stored)
            );
        }

        // 非布尔值直接 400。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"backup_encrypt": "off"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!body["error"].as_str().unwrap().is_empty());
    }

    /// 主密钥不匹配时，管理员仍能自救：只改非秘密键、或用新值覆盖坏掉的秘密。
    #[tokio::test]
    async fn settings_patch_stays_usable_when_a_secret_cannot_be_decrypted() {
        let (app, state, admin, _bob) = setup().await;
        let other = SecretKey::generate().unwrap();
        let old_secret = "123456:written-with-another-key";
        let sealed = secret_box::encrypt_setting(&other, old_secret);
        repo::settings::set(&state.db.pool, "telegram_bot_token", &sealed)
            .await
            .unwrap();
        // 让 WebDAV 也处于「已开启但密码解不开」：这必须给出明确的覆盖错误。
        for (key, value) in [
            ("backup_webdav_enabled", "1"),
            ("backup_webdav_url", "https://dav.example.test/dav"),
        ] {
            repo::settings::set(&state.db.pool, key, value)
                .await
                .unwrap();
        }
        let password = secret_box::encrypt_setting(&other, "webdav-secret");
        repo::settings::set(&state.db.pool, "backup_webdav_password", &password)
            .await
            .unwrap();

        // 只写非秘密键：200，值保存成功，并带 warning（秘密仍待修复）。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "panel_name": "Rescue Panel" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "Rescue Panel");
        assert!(
            body["warning"].as_str().unwrap().contains("主密钥"),
            "{body}"
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "panel_name")
                .await
                .unwrap()
                .as_deref(),
            Some("Rescue Panel")
        );

        // 开启 WebDAV 却没有提供新密码：给出 secret_overwrite，而不是误导成「未配置」。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "backup_webdav_enabled": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "settings.secret_overwrite");
        assert!(body["error"].as_str().unwrap().contains("WebDAV 密码"));

        // 用新值覆盖坏掉的 Token：200；WebDAV 密码仍坏，所以响应继续带 warning。
        let new_token = "654321:NEW-token";
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "telegram_bot_token": new_token })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body["warning"].as_str().unwrap().contains("主密钥"),
            "{body}"
        );

        // 覆盖后的落盘值必须是新密钥加密的密文，旧明文不再存在。
        let raw = repo::settings::get(&state.db.pool, "telegram_bot_token")
            .await
            .unwrap()
            .unwrap();
        assert!(secret_box::is_encrypted_setting(&raw));
        assert!(!raw.contains(old_secret) && !raw.contains(new_token));
        assert_eq!(
            secret_box::reveal_setting(state.db.secret_key(), &raw).unwrap(),
            new_token
        );

        // 再重填 WebDAV 密码：所有秘密都能解开后，GET 恢复正常。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({ "backup_webdav_password": "new-webdav-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.get("warning").is_none(), "秘密已全部修复：{body}");
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "重填秘密后必须能读取设置：{body}");
    }

    /// 内部 `hmac_secret_v1` 损坏必须可发现、可修：
    /// * GET /settings 的 `secret_errors.keys` 包含它；
    /// * `/me/summary` 返回可翻译的错误码，而不是裸 500；
    /// * 管理员重置后订阅派生 secret 在首次使用时重新生成，摘要恢复 200。
    #[tokio::test]
    async fn broken_hmac_secret_is_reported_and_can_be_reset() {
        let (app, state, admin, bob) = setup().await;
        let other = SecretKey::generate().unwrap();
        let sealed = secret_box::encrypt_setting(&other, "hmac-written-with-another-key");
        repo::settings::set(&state.db.pool, "hmac_secret_v1", &sealed)
            .await
            .unwrap();

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["secret_errors"]["keys"],
            json!(["hmac_secret_v1"]),
            "hmac 单独坏掉也必须被标记：{body}"
        );
        assert!(!body.to_string().contains("hmac-written-with-another-key"));

        // 用户摘要不能是裸 500：带 code + keys，前端可翻译并提示管理员处理。
        let (status, _, body) =
            request(&app, Some(&bob), Method::GET, "/api/v1/me/summary", None).await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "摘要要给出可恢复的错误而不是 500：{body}"
        );
        assert_eq!(body["code"], "settings.secret_decrypt_failed", "{body}");
        assert_eq!(body["params"]["keys"], json!(["hmac_secret_v1"]), "{body}");
        assert!(
            !body.to_string().contains("hmac-written-with-another-key"),
            "错误不能泄露明文：{body}"
        );

        // 订阅端点同样不能 500。
        let bob_user = repo::users::find_by_username(&state.db.pool, "bob")
            .await
            .unwrap()
            .unwrap();
        let (status, _, body) = request(
            &app,
            None,
            Method::GET,
            &format!("/api/v1/sub/{}", bob_user.short_code),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
        assert_eq!(body["code"], "settings.secret_decrypt_failed", "{body}");

        // 普通用户不能重置。
        let (status, _, body) = request(
            &app,
            Some(&bob),
            Method::POST,
            "/api/v1/settings/reset-subscription-secret",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

        // 管理员重置：删行 + 审计 + 明确提示客户端需要重新拉取订阅。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::POST,
            "/api/v1/settings/reset-subscription-secret",
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["code"], "settings.subscription_secret_reset", "{body}");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains("重新拉取订阅"), "{message}");
        assert!(
            repo::settings::get(&state.db.pool, "hmac_secret_v1")
                .await
                .unwrap()
                .is_none(),
            "重置必须删掉旧的 hmac 行"
        );

        // 首次使用重新生成：摘要恢复 200，且新值以密文落库。
        let (status, _, body) =
            request(&app, Some(&bob), Method::GET, "/api/v1/me/summary", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let raw = repo::settings::get(&state.db.pool, "hmac_secret_v1")
            .await
            .unwrap()
            .expect("首次使用必须重新生成 hmac_secret_v1");
        assert!(
            secret_box::is_encrypted_setting(&raw),
            "新 secret 必须加密落库"
        );
        assert!(
            secret_box::reveal_setting(state.db.secret_key(), &raw).is_ok(),
            "新 secret 必须能被当前主密钥解密"
        );

        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            body.get("secret_errors").is_none(),
            "重置后不应再标记秘密错误：{body}"
        );

        let actions: Vec<String> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect();
        assert!(
            actions.contains(&"settings.reset_subscription_secret".to_string()),
            "重置必须进审计：{actions:?}"
        );
    }

    /// 后台路径统一拿 `SecretError`：错误里只有键名，没有值。
    #[tokio::test]
    async fn load_for_background_reports_keys_but_never_values() {
        let (_app, mut state, _admin, _bob) = setup().await;
        let other = SecretKey::generate().unwrap();
        let secret = "123456:background-leak-canary";
        repo::settings::set(
            &state.db.pool,
            "telegram_bot_token",
            &secret_box::encrypt_setting(&other, secret),
        )
        .await
        .unwrap();

        let error = load_for_background(&state.db).await.unwrap_err();
        assert_eq!(error.keys, vec![TELEGRAM_BOT_TOKEN_KEY]);
        assert!(error.message.contains("主密钥"));
        assert!(!error.to_string().contains(secret));
        assert!(!format!("{error:?}").contains(secret));

        // 缓存版本保持同一 SecretError 契约：TTL 内重复后台读取只构建一次，
        // 仍是 Err（不会被当成「未配置」），并且错误里仍然只有键名。
        state.settings = crate::state::SettingsCache::with_ttl(std::time::Duration::from_secs(60));
        let first = state
            .settings
            .get_or_load_for_background(&state.db)
            .await
            .unwrap_err();
        let second = state
            .settings
            .get_or_load_for_background(&state.db)
            .await
            .unwrap_err();
        assert_eq!(first.keys, vec![TELEGRAM_BOT_TOKEN_KEY]);
        assert_eq!(second.keys, vec![TELEGRAM_BOT_TOKEN_KEY]);
        assert!(!second.to_string().contains(secret));
        let partial = state.settings.get_or_load(&state.db).await;
        assert!(partial.secret_error.is_some());
        assert_eq!(
            state.settings.builds(),
            1,
            "后台 SecretError 与部分设置读取共享同一份缓存快照"
        );
    }

    /// `Settings` 的 Debug 不能把凭据带进日志。
    #[test]
    fn settings_debug_redacts_secrets_and_authorization_lists() {
        let settings = Settings {
            telegram_bot_token: "123456:TOKEN-CANARY".into(),
            telegram_admin_chat_ids: "-100999".into(),
            webhook_url: "https://hooks.test/canary".into(),
            backup_webdav_password: "PASSWORD-CANARY".into(),
            user_bot_token: "654321:USER-BOT-CANARY".into(),
            ..Settings::default()
        };
        let debug = format!("{settings:?}");
        for secret in [
            "123456:TOKEN-CANARY",
            "PASSWORD-CANARY",
            "USER-BOT-CANARY",
            "canary",
            "-100999",
        ] {
            assert!(!debug.contains(secret), "Debug 泄露了 {secret}: {debug}");
        }
        assert_eq!(debug.matches("<redacted>").count(), 5, "{debug}");
    }

    /// T1：`settings.update` 的审计 detail 只记「改了哪些键」。
    ///
    /// 设置值里可能带凭据（Webhook URL 常带 token、WebDAV 密码、Bot Token）。
    /// 审计是长期保留的排障数据，detail 里既不能出现明文，也不能出现可逆的
    /// `enc:v1:` 密文——两者都等同于泄露。
    #[tokio::test]
    async fn settings_update_audit_detail_only_has_changed_keys() {
        let (app, state, admin, _bob) = setup().await;
        let canaries = [
            (WEBHOOK_URL_KEY, "https://hooks.example/T0KEN-canary"),
            (BACKUP_WEBDAV_PASSWORD_KEY, "pass-canary"),
            (TELEGRAM_BOT_TOKEN_KEY, "tok-canary"),
        ];
        let (status, _, response) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                WEBHOOK_URL_KEY: canaries[0].1,
                BACKUP_WEBDAV_PASSWORD_KEY: canaries[1].1,
                TELEGRAM_BOT_TOKEN_KEY: canaries[2].1,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{response}");

        // 先证明这次操作真的写入了三个秘密：落库值必须是密文，而不是被当成
        // 空值忽略——否则下面的断言只是「没写过任何东西」的假通过。
        for (key, canary) in canaries {
            let stored = repo::settings::get(&state.db.pool, key)
                .await
                .unwrap()
                .unwrap_or_else(|| panic!("{key} 应该已写入"));
            assert!(
                secret_box::is_encrypted_setting(&stored),
                "{key} 必须以密文落库：{stored}"
            );
            assert!(!stored.contains(canary), "{key} 落库值不能含明文");
        }

        let entry = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.action == "settings.update")
            .expect("保存设置必须写审计");
        assert_eq!(entry.target.as_deref(), Some("settings"));
        let detail = entry.detail.expect("settings.update 必须带 detail");
        assert_eq!(
            detail,
            json!({
                "keys": [
                    BACKUP_WEBDAV_PASSWORD_KEY,
                    TELEGRAM_BOT_TOKEN_KEY,
                    WEBHOOK_URL_KEY,
                ]
            }),
            "detail 必须只有键名，不能带任何值"
        );
        let rendered = detail.to_string();
        for (_, canary) in canaries {
            assert!(!rendered.contains(canary), "审计泄露了明文：{rendered}");
        }
        assert!(
            !rendered.contains("enc:v1:"),
            "审计混入了可逆密文：{rendered}"
        );
    }

    /// 审计写失败必须回滚整次设置保存：设置保持旧值、没有半份写入、没有审计；
    /// 去掉故障后重试成功，写入与审计都存在；重复保存同一请求是幂等的。
    #[tokio::test]
    async fn settings_update_rolls_back_settings_when_audit_write_fails() {
        let (app, state, admin, _bob) = setup().await;
        repo::settings::set(&state.db.pool, "panel_name", "Before")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "login_max_attempts", "4")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER test_fail_settings_audit
             BEFORE INSERT ON audit_log
             BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
        )
        .execute(&state.db.pool)
        .await
        .unwrap();

        let payload = json!({"panel_name": "After", "login_max_attempts": 7});
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(payload.clone()),
        )
        .await;
        assert!(
            status.is_server_error(),
            "审计失败应让保存失败：{status} {body}"
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "panel_name")
                .await
                .unwrap()
                .as_deref(),
            Some("Before"),
            "审计失败时设置必须回滚"
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "login_max_attempts")
                .await
                .unwrap()
                .as_deref(),
            Some("4")
        );
        let audits: Vec<_> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .filter(|entry| entry.action == "settings.update")
            .collect();
        assert!(audits.is_empty(), "失败的保存不能留下审计：{audits:?}");

        sqlx::query("DROP TRIGGER test_fail_settings_audit")
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(payload.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "After");
        assert_eq!(body["items"]["login_max_attempts"], 7);
        let audits: Vec<_> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .filter(|entry| entry.action == "settings.update")
            .collect();
        assert_eq!(audits.len(), 1, "成功保存必须恰好一条审计");
        let keys = audits[0].detail.as_ref().unwrap()["keys"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(keys.len(), 2, "{keys:?}");
        assert!(keys.contains(&json!("panel_name")), "{keys:?}");
        assert!(keys.contains(&json!("login_max_attempts")), "{keys:?}");

        // 同一份请求再存一次：没有变化的键不重写、不重复写审计。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "After");
        assert_eq!(
            repo::audit::list(&state.db.pool, 50)
                .await
                .unwrap()
                .into_iter()
                .filter(|entry| entry.action == "settings.update")
                .count(),
            1,
            "幂等保存不能重复写审计"
        );
    }

    /// 中途某一条设置写入失败：前面已经写过的键一起回滚，且没有孤立审计。
    #[tokio::test]
    async fn settings_update_rolls_back_half_written_settings() {
        let (app, state, admin, _bob) = setup().await;
        repo::settings::set(&state.db.pool, "panel_name", "Before")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "public_status_enabled", "1")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER test_fail_settings_write
             BEFORE UPDATE ON settings
             WHEN NEW.key = 'public_status_enabled'
             BEGIN SELECT RAISE(ABORT, 'settings write failed'); END",
        )
        .execute(&state.db.pool)
        .await
        .unwrap();

        let payload = json!({"panel_name": "After", "public_status_enabled": 0});
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(payload.clone()),
        )
        .await;
        assert!(
            status.is_server_error(),
            "中间写入失败应让保存失败：{status} {body}"
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "panel_name")
                .await
                .unwrap()
                .as_deref(),
            Some("Before"),
            "已经写过的键也必须回滚，不能留下半份设置"
        );
        assert_eq!(
            repo::settings::get(&state.db.pool, "public_status_enabled")
                .await
                .unwrap()
                .as_deref(),
            Some("1")
        );
        assert!(
            repo::audit::list(&state.db.pool, 50)
                .await
                .unwrap()
                .into_iter()
                .all(|entry| entry.action != "settings.update"),
            "回滚后不能留下孤立审计"
        );

        sqlx::query("DROP TRIGGER test_fail_settings_write")
            .execute(&state.db.pool)
            .await
            .unwrap();
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["panel_name"], "After");
        assert_eq!(body["items"]["public_status_enabled"], 0);
        let audits: Vec<_> = repo::audit::list(&state.db.pool, 50)
            .await
            .unwrap()
            .into_iter()
            .filter(|entry| entry.action == "settings.update")
            .collect();
        assert_eq!(audits.len(), 1, "重试成功后恰好一条审计");
    }

    // ---- 自动汇率：GET/PATCH /api/v1/settings ----

    #[tokio::test]
    async fn fx_rates_are_exposed_as_a_json_string_and_survive_a_round_trip() {
        let (app, _state, admin, _bob) = setup().await;

        // 启动即可读：没有缓存时是空串 + 0，不依赖网络。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["fx_rates"], "", "从未抓取时是空串");
        assert_eq!(body["items"]["fx_rates_updated_at"], 0);

        // PATCH 接受对象；落库的是规范化后的 JSON 字符串。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "fx_rates": {
                    "base": "CNY",
                    "rates": {"USD": 7.2, "EUR": 7.8, "JPY": 0.048},
                    "fetched_at": 1,
                    "source": "open.er-api.com"
                }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        assert!(
            body["items"]["fx_rates"].is_string(),
            "与 settings 表的 key/value TEXT 同形：{body}"
        );
        let stored: Value =
            serde_json::from_str(body["items"]["fx_rates"].as_str().unwrap()).unwrap();
        assert_eq!(stored["base"], "CNY");
        assert_eq!(stored["source"], "manual", "手动覆盖不能冒充上游");
        assert_eq!(stored["rates"]["USD"], 7.2);
        let updated_at = body["items"]["fx_rates_updated_at"].as_i64().unwrap();
        assert!(updated_at > 0);
        assert_eq!(stored["fetched_at"], updated_at, "时间戳必须与缓存一致");

        // 再 GET 一次仍是同一份值；PATCH 也接受 JSON 字符串。
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["items"]["fx_rates_updated_at"], updated_at);
        let string_payload = json!({
            "fx_rates": "{\"base\":\"CNY\",\"rates\":{\"USD\":7.15,\"EUR\":7.75,\"JPY\":0.047}}"
        });
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(string_payload),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "body: {body}");
        let stored: Value =
            serde_json::from_str(body["items"]["fx_rates"].as_str().unwrap()).unwrap();
        assert_eq!(stored["rates"]["USD"], 7.15);
    }

    #[tokio::test]
    async fn invalid_fx_rates_are_rejected_without_overwriting_the_old_value() {
        let (app, state, admin, _bob) = setup().await;

        let good = json!({
            "fx_rates": {
                "base": "CNY",
                "rates": {"USD": 7.2, "EUR": 7.8, "JPY": 0.048}
            }
        });
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(good),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let before = repo::settings::get(&state.db.pool, FX_RATES_KEY)
            .await
            .unwrap()
            .unwrap();

        for bad in [
            // 缺 JPY
            json!({"fx_rates": {"base": "CNY", "rates": {"USD": 7.2, "EUR": 7.8}}}),
            // 越界
            json!({"fx_rates": {"base": "CNY", "rates": {"USD": 0, "EUR": 7.8, "JPY": 0.048}}}),
            // base 不是 CNY
            json!({"fx_rates": {"base": "USD", "rates": {"USD": 7.2, "EUR": 7.8, "JPY": 0.048}}}),
            // 不是对象/JSON 字符串
            json!({"fx_rates": 1}),
            // 坏 JSON 字符串
            json!({"fx_rates": "{not json"}),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(bad.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
            assert_eq!(body["code"], "settings.fx_rates_invalid", "{bad}: {body}");
            assert_eq!(
                repo::settings::get(&state.db.pool, FX_RATES_KEY)
                    .await
                    .unwrap()
                    .unwrap(),
                before,
                "非法值不能覆盖旧缓存：{bad}"
            );
        }

        // `fx_rates_updated_at` 是只读派生值，不能作为 PATCH 键。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"fx_rates_updated_at": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "settings.unknown_key");
    }

    #[tokio::test]
    async fn fx_rates_patch_requires_admin() {
        let (app, _state, _admin, bob) = setup().await;
        let (status, _, body) = request(
            &app,
            Some(&bob),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "fx_rates": {"base": "CNY", "rates": {"USD": 7.2, "EUR": 7.8, "JPY": 0.048}}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "body: {body}");
    }

    /// 公开站点字段的默认值：联系方式为空串、等级 info、时间戳 0。
    #[tokio::test]
    async fn contact_and_announcement_defaults_are_exposed_on_get() {
        let (app, _state, admin, _bob) = setup().await;
        let (status, _, body) =
            request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        for key in [
            "contact_telegram",
            "contact_email",
            "contact_url",
            "contact_note",
            "announcement",
        ] {
            assert_eq!(body["items"][key], "", "{key} 默认必须是空串：{body}");
        }
        assert_eq!(body["items"]["announcement_level"], "info");
        assert_eq!(body["items"]["announcement_updated_at"], 0);
    }

    /// 合法值规范化 + 非法值返回可翻译 code；非法项不能半截写库。
    #[tokio::test]
    async fn contact_and_announcement_values_are_validated_and_normalized() {
        let (app, _state, admin, _bob) = setup().await;

        // Telegram：@name 与 https://t.me/name 统一存 @name。
        for (input, expected) in [
            ("@pierwave_contact", "@pierwave_contact"),
            ("https://t.me/pierwave_contact", "@pierwave_contact"),
            ("  https://t.me/abc_123/  ", "@abc_123"),
        ] {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ "contact_telegram": input })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{input}: {body}");
            assert_eq!(body["items"]["contact_telegram"], expected, "{input}");
        }

        // 合法 email / url / note / announcement / level。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "contact_email": "ops@example.com",
                "contact_url": "https://example.com/contact?lang=zh#top",
                "contact_note": "工作日在线",
                "announcement": "  维护通知  ",
                "announcement_level": "warning"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["contact_email"], "ops@example.com");
        assert_eq!(
            body["items"]["contact_url"],
            "https://example.com/contact?lang=zh#top"
        );
        assert_eq!(body["items"]["contact_note"], "工作日在线");
        assert_eq!(body["items"]["announcement"], "维护通知", "公告应 trim");
        assert_eq!(body["items"]["announcement_level"], "warning");

        let long_email = format!("{}@example.com", "a".repeat(250));
        let long_url = format!("https://example.com/{}", "a".repeat(500));
        let cases = [
            // Telegram 非法：太短 / 太长 / 非法字符 / 错 scheme / 缺 scheme / 类型。
            ("contact_telegram", json!("@abc")),
            (
                "contact_telegram",
                json!("@abcdefghijklmnopqrstuvwxyz1234567"),
            ),
            ("contact_telegram", json!("@bad-name")),
            ("contact_telegram", json!("http://t.me/valid_name")),
            ("contact_telegram", json!("t.me/valid_name")),
            ("contact_telegram", json!("abc def")),
            ("contact_telegram", json!(123)),
            // Email 非法：缺 @ / 缺域名点 / 双 @ / 非法字符 / 超长 / 类型。
            ("contact_email", json!("not-an-email")),
            ("contact_email", json!("a@localhost")),
            ("contact_email", json!("a@@example.com")),
            ("contact_email", json!("a b@example.com")),
            ("contact_email", json!("a@exa_mple.com")),
            ("contact_email", json!(long_email)),
            ("contact_email", json!(42)),
            // URL 非法：http / 缺主机 / 空白 / 非数字端口 / 凭据 / 超长 / 类型。
            ("contact_url", json!("http://example.com")),
            ("contact_url", json!("https://")),
            ("contact_url", json!("https://exa mple.com")),
            ("contact_url", json!("https://example.com:0")),
            ("contact_url", json!("https://example.com:70000")),
            ("contact_url", json!("https://user:pass@example.com")),
            ("contact_url", json!(long_url)),
            ("contact_url", json!(true)),
            // 备注与公告超长 / 类型。
            ("contact_note", json!("x".repeat(121))),
            ("contact_note", json!(1)),
            ("announcement", json!("x".repeat(2001))),
            ("announcement", json!(false)),
            // 等级只允许 info / warning。
            ("announcement_level", json!("critical")),
            ("announcement_level", json!(1)),
        ];

        for (key, value) in cases {
            let (status, _, body) = request(
                &app,
                Some(&admin),
                Method::PATCH,
                "/api/v1/settings",
                Some(json!({ key: value })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{key}: {body}");
            let code = body["code"].as_str().unwrap_or_default();
            assert_eq!(
                code,
                format!("settings.{key}_invalid"),
                "{key} 必须有稳定错误码：{body}"
            );
            let message = body["error"].as_str().unwrap_or_default();
            assert!(
                message.contains(" / "),
                "{key} 的错误信息必须中英双语：{body}"
            );
        }

        // 全量校验：非法项不能把同一请求里的合法项半截落库。
        let (status, _, _) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "contact_email": "should-not-save@example.com",
                "contact_telegram": "nope"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (_, _, body) = request(&app, Some(&admin), Method::GET, "/api/v1/settings", None).await;
        assert_eq!(body["items"]["contact_email"], "ops@example.com");

        // null 与空串都表示清空。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({
                "contact_email": null,
                "contact_url": "",
                "contact_note": "   ",
                "announcement": null,
                "announcement_level": ""
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["contact_email"], "");
        assert_eq!(body["items"]["contact_url"], "");
        assert_eq!(body["items"]["contact_note"], "");
        assert_eq!(body["items"]["announcement"], "");
        assert_eq!(body["items"]["announcement_level"], "info", "空等级回默认");
    }

    /// 公告时间戳只在正文变化时更新；同值保存、只改等级都不动它。
    #[tokio::test]
    async fn announcement_updated_at_changes_only_when_text_changes() {
        let (app, state, admin, _bob) = setup().await;

        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement": "第一版公告"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let first = body["items"]["announcement_updated_at"].as_i64().unwrap();
        assert!(first > 0, "首次写入公告必须写上时间戳：{body}");

        // 人为把时间戳改成 111，用来精确判断「同值保存没有重写」。
        repo::settings::set(&state.db.pool, ANNOUNCEMENT_UPDATED_AT_KEY, "111")
            .await
            .unwrap();

        // 完全相同的正文（含首尾空白）→ 时间戳保持 111。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement": "  第一版公告  "})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["announcement_updated_at"], 111,
            "内容没变不能更新时间戳：{body}"
        );

        // 只改等级 → 正文没变，时间戳仍保持 111。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement_level": "warning"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"]["announcement_updated_at"], 111,
            "只改等级不能更新时间戳：{body}"
        );

        // 正文变化 → 时间戳用服务端当前时间覆盖 111。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement": "第二版公告"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let second = body["items"]["announcement_updated_at"].as_i64().unwrap();
        assert!(second > 111, "内容变化必须更新时间戳：{body}");
        assert_eq!(
            repo::settings::get(&state.db.pool, ANNOUNCEMENT_UPDATED_AT_KEY)
                .await
                .unwrap()
                .unwrap(),
            second.to_string()
        );

        // 清空公告也是内容变化，时间戳更新；公开端点会返回 null。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement": ""})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"]["announcement"], "");
        assert!(
            body["items"]["announcement_updated_at"].as_i64().unwrap() >= second,
            "清空公告同样算内容变化：{body}"
        );

        // 时间戳是服务端只读字段，不能直接 PATCH。
        let (status, _, body) = request(
            &app,
            Some(&admin),
            Method::PATCH,
            "/api/v1/settings",
            Some(json!({"announcement_updated_at": 1})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "settings.unknown_key");
    }

    /// 纯函数边界：Telegram / email / URL 的规范化与拒绝路径。
    #[test]
    fn contact_normalizers_cover_boundaries() {
        assert_eq!(
            normalize_contact_telegram("@abcde").unwrap(),
            "@abcde",
            "5 位是下界"
        );
        assert!(normalize_contact_telegram("@abcd").is_err(), "4 位必须拒绝");
        let max = format!("@{}", "a".repeat(MAX_TELEGRAM_USERNAME_CHARS));
        assert_eq!(normalize_contact_telegram(&max).unwrap(), max);
        let too_long = format!("@{}", "a".repeat(MAX_TELEGRAM_USERNAME_CHARS + 1));
        assert!(normalize_contact_telegram(&too_long).is_err());
        assert_eq!(normalize_contact_telegram("").unwrap(), "");

        assert_eq!(
            normalize_contact_email("a.b+c@example.co.uk").unwrap(),
            "a.b+c@example.co.uk"
        );
        assert!(normalize_contact_email("@example.com").is_err());
        assert!(normalize_contact_email("a@-example.com").is_err());
        assert!(normalize_contact_email("a@example..com").is_err());

        assert_eq!(
            normalize_contact_url("https://example.com/a/b?c=d#e").unwrap(),
            "https://example.com/a/b?c=d#e"
        );
        assert_eq!(
            normalize_contact_url("https://[::1]:8443/x").unwrap(),
            "https://[::1]:8443/x"
        );
        assert!(normalize_contact_url("https://example.com:abc").is_err());
        assert!(normalize_contact_url("HTTPS://example.com").is_err());
        assert_eq!(normalize_contact_url("").unwrap(), "");

        assert_eq!(
            normalize_announcement("  多行\n公告  ").unwrap(),
            "多行\n公告"
        );
        assert_eq!(
            normalize_contact_note(&"字".repeat(MAX_CONTACT_NOTE_CHARS)).unwrap(),
            "字".repeat(MAX_CONTACT_NOTE_CHARS)
        );
        assert!(normalize_contact_note(&"字".repeat(MAX_CONTACT_NOTE_CHARS + 1)).is_err());
    }
}
