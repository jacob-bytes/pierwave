//! 面向用户的通知：可翻译的消息模板、打码、去重键与续费阈值。
//!
//! 这里只做纯函数，不碰数据库、HTTP 或时钟：事件入队、outbox 重试与 Telegram
//! 长轮询都在 `pierwave-master`。把模板放在领域层是为了让中英两种文案能被
//! 单元测试直接覆盖，并保证消息里永远不出现订阅 URL、密码、完整 IP 或 chat id。
//!
//! English: pure user-notification rules: localized message templates, masking,
//! dedupe keys and renewal thresholds. No DB, HTTP or clock access lives here;
//! enqueueing, retries and Telegram polling are in `pierwave-master`. Keeping the
//! templates in the domain layer lets both Chinese and English output be tested
//! directly and guarantees messages never contain subscription URLs, passwords,
//! full IPs or chat ids.

use serde_json::Value;

use crate::time::SECONDS_PER_DAY;

/// 绑定码有效期：10 分钟。
pub const BIND_CODE_TTL_SECS: i64 = 10 * 60;

/// 续费提醒的三个阈值（天）。
pub const RENEWAL_THRESHOLDS: [i64; 3] = [7, 3, 1];

/// 用户通知事件类型；`as_str` 的值同时是数据库 `kind` 与设置/API 的键。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NotificationKind {
    /// 套餐即将到期。
    Renewal,
    /// 从新 IP 登录成功。
    LoginNewIp,
    /// 断流 / 恢复。
    Enforcement,
    /// 订阅链接可能在多处使用。
    Leak,
}

impl NotificationKind {
    pub const ALL: [NotificationKind; 4] = [
        NotificationKind::Renewal,
        NotificationKind::LoginNewIp,
        NotificationKind::Enforcement,
        NotificationKind::Leak,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            NotificationKind::Renewal => "renewal",
            NotificationKind::LoginNewIp => "login_new_ip",
            NotificationKind::Enforcement => "enforcement",
            NotificationKind::Leak => "leak",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|kind| kind.as_str() == name.trim())
    }

    /// 未显式保存偏好时是否默认开启。泄露预警默认关闭，避免把「可能」当事实推送。
    pub fn default_enabled(self) -> bool {
        !matches!(self, NotificationKind::Leak)
    }
}

/// 用户消息语言。只支持简体中文与英文；未知/空值回落 `zh-CN`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Locale {
    #[default]
    ZhCn,
    En,
}

impl Locale {
    pub fn as_str(self) -> &'static str {
        match self {
            Locale::ZhCn => "zh-CN",
            Locale::En => "en",
        }
    }

    /// 从设置/Telegram `language_code` 解析。
    ///
    /// Telegram 会给出 `zh-hans` / `zh-CN` / `en-US` 这类标签；只取语言前缀，
    /// 任何无法识别或空值一律回落中文（产品默认语言）。
    pub fn from_tag(raw: Option<&str>) -> Self {
        let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Locale::ZhCn;
        };
        let lower = raw.to_ascii_lowercase();
        if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") {
            Locale::En
        } else {
            Locale::ZhCn
        }
    }
}

/// 生成一次性绑定码：128 位随机 UUID 的 32 位小写十六进制形式。
///
/// 只允许 `[0-9a-f]`，既满足 Telegram `start` 参数允许的字符集，又足够不可枚举。
/// 不使用递增 id、时间戳或用户名等可预测输入。
pub fn generate_bind_code() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 绑定码是否已过期（`expires_at <= now`）。消费 SQL 也用同一比较。
pub fn bind_code_expired(expires_at: i64, now: i64) -> bool {
    expires_at <= now
}

/// 拼接 Telegram 深链；用户名去掉前导 `@`。
pub fn bind_deep_link(bot_username: &str, code: &str) -> String {
    let username = bot_username.trim().trim_start_matches('@');
    format!("https://t.me/{username}?start={code}")
}

/// IP 打码：只保留网段，最后一段替换成 `*`。
///
/// IPv4 去掉最后一段（`203.0.113.9` → `203.0.113.*`）；IPv6 去掉最后一个
/// hextet（`2001:db8::1` → `2001:db8::*`）；无法识别时整体变成 `*`。
/// 空值与 `unknown` 保持 `unknown`，避免消息里出现空括号。
pub fn mask_ip(ip: &str) -> String {
    let ip = ip.trim();
    if ip.is_empty() || ip.eq_ignore_ascii_case("unknown") {
        return "unknown".to_string();
    }
    // IPv4-mapped IPv6（`::ffff:203.0.113.9`）按 IPv4 规则打码更直观。
    if ip.contains(':') {
        if let Some((head, last)) = ip.rsplit_once('.') {
            if last.chars().all(|character| character.is_ascii_digit()) && !head.is_empty() {
                return format!("{head}.*");
            }
        }
        return match ip.rsplit_once(':') {
            Some((head, _)) if !head.is_empty() => format!("{head}:*"),
            _ => "*".to_string(),
        };
    }
    match ip.rsplit_once('.') {
        Some((head, _)) if !head.is_empty() => format!("{head}.*"),
        _ => "*".to_string(),
    }
}

/// chat id 打码：保留前 2–3 位与后 2 位，中间固定 `***`。
///
/// 负数（群/频道 id）保留负号与一位前缀；短 id 整体打码，避免「打码后仍等于原文」。
pub fn mask_chat_id(chat_id: &str) -> String {
    let chars: Vec<char> = chat_id.trim().chars().collect();
    if chars.len() <= 5 {
        return "***".to_string();
    }
    let head_len = if chars[0] == '-' { 3 } else { 2 };
    if chars.len() <= head_len + 2 {
        return "***".to_string();
    }
    let head: String = chars[..head_len].iter().collect();
    let tail: String = chars[chars.len() - 2..].iter().collect();
    format!("{head}***{tail}")
}

/// 续费去重键：`renewal:<user>:<package-instance>:<threshold>`。
pub fn renewal_dedupe_key(user_id: &str, instance_id: &str, threshold: i64) -> String {
    format!("renewal:{user_id}:{instance_id}:{threshold}")
}

/// 新 IP 登录去重键：`login:<login-event-id>`。
pub fn login_dedupe_key(event_id: &str) -> String {
    format!("login:{event_id}")
}

/// 旧版断流/恢复去重键：`enforcement:<enforcement-event-id>`（兼容旧队列行的
/// 读取 / 渲染；新入队改用用户级键）。
pub fn enforcement_dedupe_key(event_id: &str) -> String {
    format!("enforcement:{event_id}")
}

/// 用户级断流/恢复去重键：同一天、同一用户、同一方向（removed / restored）
/// 只保留一条 outbox —— 多台服务器同时断流不会给用户刷 N 条消息。
pub fn enforcement_user_dedupe_key(user_id: &str, event_kind: &str, business_date: &str) -> String {
    format!("enforcement:{user_id}:{event_kind}:{business_date}")
}

/// 泄露预警去重键：`leak:<user>:<business-date>`，同一自然日只提醒一次。
pub fn leak_dedupe_key(user_id: &str, business_date: &str) -> String {
    format!("leak:{user_id}:{business_date}")
}

/// 剩余天数 → 续费提醒阈值。
///
/// 不足一天按 1 天算；已过期/超过 7 天不提醒。落在两个阈值之间时取较大的
/// 那个（例如剩 5 天按「7 天」提醒），这样每日扫描即使错过某一天也只会
/// 晚一天提醒，不会因为跨过阈值而彻底漏发；`dedupe_key` 用阈值而不是精确
/// 天数，保证同一个阈值只发一次。
pub fn renewal_threshold(days_left: i64) -> Option<i64> {
    match days_left {
        1..=3 => Some(if days_left == 1 { 1 } else { 3 }),
        4..=7 => Some(7),
        _ => None,
    }
}

/// 距离到期还有多少天（向上取整）；已过期返回 0。
pub fn days_left(expires_at: i64, now: i64) -> i64 {
    let remaining = expires_at.saturating_sub(now);
    if remaining <= 0 {
        0
    } else {
        (remaining - 1) / SECONDS_PER_DAY + 1
    }
}

fn text<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
}

fn number(payload: &Value, key: &str) -> i64 {
    payload.get(key).and_then(Value::as_i64).unwrap_or(0)
}

/// 把断流原因码翻译成面向用户的中文短语。
fn reason_text_zh(reason: &str) -> String {
    let labels: Vec<&str> = reason
        .split(',')
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(|code| match code {
            "expired" => "套餐已到期",
            "exhausted" => "流量额度用尽",
            "over_total_quota" => "账户总额度已用完",
            "disabled" => "套餐已停用",
            "inactive" => "账号或套餐不可用",
            "recovered" => "套餐已恢复",
            other => other,
        })
        .collect();
    if labels.is_empty() {
        "套餐不可用".to_string()
    } else {
        labels.join("、")
    }
}

/// 把断流原因码翻译成面向用户的英文短语。
fn reason_text_en(reason: &str) -> String {
    let labels: Vec<&str> = reason
        .split(',')
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(|code| match code {
            "expired" => "the package expired",
            "exhausted" => "the traffic quota is exhausted",
            "over_total_quota" => "the account quota is exhausted",
            "disabled" => "the package was disabled",
            "inactive" => "the account or package is unavailable",
            "recovered" => "the package is usable again",
            other => other,
        })
        .collect();
    if labels.is_empty() {
        "the package is unavailable".to_string()
    } else {
        labels.join(", ")
    }
}

/// 续费提醒正文。`payload` 字段：`package_name`、`days_left`、`expires_on`。
fn renewal_text(locale: Locale, payload: &Value) -> String {
    let package = text(payload, "package_name");
    let package = if package.is_empty() { "-" } else { package };
    let days = number(payload, "days_left").max(1);
    let expires_on = text(payload, "expires_on");
    match locale {
        Locale::ZhCn => {
            if expires_on.is_empty() {
                format!("你的套餐「{package}」将在 {days} 天后到期。如需继续使用，请及时续费。")
            } else {
                format!(
                    "你的套餐「{package}」将在 {days} 天后到期（{expires_on}）。如需继续使用，请及时续费。"
                )
            }
        }
        Locale::En => {
            if expires_on.is_empty() {
                format!(
                    "Your package \"{package}\" expires in {days} day(s). Please renew to keep using it."
                )
            } else {
                format!(
                    "Your package \"{package}\" expires in {days} day(s) on {expires_on}. Please renew to keep using it."
                )
            }
        }
    }
}

/// 新 IP 登录正文。`payload` 字段：`ip`（已打码）、`browser`、`os`。
fn login_text(locale: Locale, payload: &Value) -> String {
    let ip = mask_ip(text(payload, "ip"));
    let browser = text(payload, "browser");
    let os = text(payload, "os");
    let device = match (browser.is_empty(), os.is_empty()) {
        (false, false) => Some(format!("{browser} / {os}")),
        (false, true) => Some(browser.to_string()),
        (true, false) => Some(os.to_string()),
        (true, true) => None,
    };
    match (locale, device) {
        (Locale::ZhCn, Some(device)) => format!(
            "你的账号刚刚从新 IP {ip} 登录（{device}）。如非本人操作，请立即修改密码。"
        ),
        (Locale::ZhCn, None) => {
            format!("你的账号刚刚从新 IP {ip} 登录。如非本人操作，请立即修改密码。")
        }
        (Locale::En, Some(device)) => format!(
            "Your account just signed in from a new IP {ip} ({device}). If this was not you, change your password immediately."
        ),
        (Locale::En, None) => format!(
            "Your account just signed in from a new IP {ip}. If this was not you, change your password immediately."
        ),
    }
}

/// 断流正文里的服务器清单：优先新版的 `server_names`（多台聚合），
/// 回退旧队列行的单个 `server_name`。去空、去重并保持顺序。
fn enforcement_server_names(payload: &Value) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if let Some(list) = payload.get("server_names").and_then(Value::as_array) {
        for name in list {
            if let Some(name) = name.as_str() {
                let name = name.trim();
                if !name.is_empty() && !names.iter().any(|existing| existing == name) {
                    names.push(name.to_string());
                }
            }
        }
    }
    if names.is_empty() {
        let single = text(payload, "server_name");
        names.push(if single.is_empty() { "-" } else { single }.to_string());
    }
    names
}

/// 断流 / 恢复正文。`payload` 字段：`event_kind`（removed|restored）、
/// `server_names`（同用户当天多台服务器聚合）或旧队列的 `server_name`、
/// `reason`（原因码，逗号分隔）。旧版单服务器 payload 保持原文案不变。
fn enforcement_text(locale: Locale, payload: &Value) -> String {
    let names = enforcement_server_names(payload);
    let reason = text(payload, "reason");
    let restored = text(payload, "event_kind") == "restored";
    if names.len() == 1 {
        let server = names[0].as_str();
        return match (locale, restored) {
            (Locale::ZhCn, false) => format!(
                "你的账号在服务器「{server}」被暂停（原因：{}）。套餐恢复可用后会自动恢复。",
                reason_text_zh(reason)
            ),
            (Locale::ZhCn, true) => format!(
                "你的账号在服务器「{server}」已恢复（原因：{}）。",
                reason_text_zh(reason)
            ),
            (Locale::En, false) => format!(
                "Your account was suspended on server \"{server}\" ({}). It will be restored automatically once the package is usable again.",
                reason_text_en(reason)
            ),
            (Locale::En, true) => format!(
                "Your account was restored on server \"{server}\" ({}).",
                reason_text_en(reason)
            ),
        };
    }
    let count = names.len();
    let joined_zh = names.join("、");
    let joined_en = names.join(", ");
    match (locale, restored) {
        (Locale::ZhCn, false) => format!(
            "你的账号在 {count} 台服务器上被暂停（原因：{}）：{joined_zh}。套餐恢复可用后会自动恢复。",
            reason_text_zh(reason)
        ),
        (Locale::ZhCn, true) => format!(
            "你的账号在 {count} 台服务器上已恢复（原因：{}）：{joined_zh}。",
            reason_text_zh(reason)
        ),
        (Locale::En, false) => format!(
            "Your account was suspended on {count} servers ({}): {joined_en}. It will be restored automatically once the package is usable again.",
            reason_text_en(reason)
        ),
        (Locale::En, true) => format!(
            "Your account was restored on {count} servers ({}): {joined_en}.",
            reason_text_en(reason)
        ),
    }
}

/// 泄露预警正文。`payload` 字段：`distinct_ips`、`reasons`（数组，可选）。
fn leak_text(locale: Locale, payload: &Value) -> String {
    let ips = number(payload, "distinct_ips").max(1);
    match locale {
        Locale::ZhCn => format!(
            "检测到你的订阅链接可能在 {ips} 个不同 IP 上使用。如果不是你本人，请尽快在面板中重置订阅链接。"
        ),
        Locale::En => format!(
            "Your subscription link may be used from {ips} different IPs. If this was not you, reset the subscription link in the panel."
        ),
    }
}

/// 按事件类型与语言渲染用户消息。未知 kind 返回空串，调用方应跳过发送。
pub fn render_notification(kind: NotificationKind, locale: Locale, payload: &Value) -> String {
    match kind {
        NotificationKind::Renewal => renewal_text(locale, payload),
        NotificationKind::LoginNewIp => login_text(locale, payload),
        NotificationKind::Enforcement => enforcement_text(locale, payload),
        NotificationKind::Leak => leak_text(locale, payload),
    }
}

/// Bot 对 `/start <code>` 成功绑定的回执。
pub fn render_bind_success(locale: Locale) -> String {
    match locale {
        Locale::ZhCn => {
            "绑定成功。你会在这里收到续费提醒与安全通知；发送 /stop 可以停止接收。"
                .to_string()
        }
        Locale::En => {
            "Bound successfully. You will receive renewal reminders and security notices here; send /stop to unsubscribe."
                .to_string()
        }
    }
}

/// 绑定码无效 / 过期 / 已被使用的统一回执；不区分具体原因，避免被枚举。
pub fn render_bind_invalid(locale: Locale) -> String {
    match locale {
        Locale::ZhCn => "绑定码无效或已过期，请在面板中重新获取。".to_string(),
        Locale::En => "The bind code is invalid or expired. Please request a new one in the panel."
            .to_string(),
    }
}

/// 只发 `/start` 没带 code 时的引导。
pub fn render_bind_hint(locale: Locale) -> String {
    match locale {
        Locale::ZhCn => {
            "请在面板的「Telegram 通知」中生成绑定码，然后发送 /start <绑定码>。".to_string()
        }
        Locale::En => {
            "Generate a bind code in the panel's Telegram notifications section, then send /start <code>."
                .to_string()
        }
    }
}

/// `/stop` 成功解绑的回执。
pub fn render_stopped(locale: Locale) -> String {
    match locale {
        Locale::ZhCn => "已停止接收通知，绑定已解除。".to_string(),
        Locale::En => "Notifications stopped and the binding was removed.".to_string(),
    }
}

/// `/stop` 但当前 chat 没有绑定时回执。
pub fn render_not_bound(locale: Locale) -> String {
    match locale {
        Locale::ZhCn => "当前未绑定任何账号。".to_string(),
        Locale::En => "No account is bound to this chat.".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn kinds_round_trip_and_defaults_match_the_product_rule() {
        for kind in NotificationKind::ALL {
            assert_eq!(NotificationKind::from_name(kind.as_str()), Some(kind));
        }
        assert_eq!(NotificationKind::from_name("nope"), None);
        assert!(NotificationKind::Renewal.default_enabled());
        assert!(NotificationKind::LoginNewIp.default_enabled());
        assert!(NotificationKind::Enforcement.default_enabled());
        assert!(
            !NotificationKind::Leak.default_enabled(),
            "泄露预警默认关闭，避免把可能误报当事实推送"
        );
    }

    #[test]
    fn locale_parses_telegram_language_tags() {
        assert_eq!(Locale::from_tag(None), Locale::ZhCn);
        assert_eq!(Locale::from_tag(Some("")), Locale::ZhCn);
        assert_eq!(Locale::from_tag(Some("zh-CN")), Locale::ZhCn);
        assert_eq!(Locale::from_tag(Some("zh-hans")), Locale::ZhCn);
        assert_eq!(Locale::from_tag(Some("en-US")), Locale::En);
        assert_eq!(Locale::from_tag(Some("en")), Locale::En);
        assert_eq!(Locale::from_tag(Some("fr")), Locale::ZhCn);
        assert_eq!(Locale::ZhCn.as_str(), "zh-CN");
        assert_eq!(Locale::En.as_str(), "en");
    }

    #[test]
    fn bind_codes_are_unguessable_and_telegram_safe() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            let code = generate_bind_code();
            assert_eq!(code.len(), 32);
            assert!(
                code.chars()
                    .all(|character| character.is_ascii_hexdigit()
                        && !character.is_ascii_uppercase()),
                "{code}"
            );
            assert!(seen.insert(code), "绑定码不能重复");
        }
        assert_eq!(
            bind_deep_link("@PierWaveBot", "abc"),
            "https://t.me/PierWaveBot?start=abc"
        );
        assert_eq!(
            bind_deep_link("PierWaveBot", "abc"),
            "https://t.me/PierWaveBot?start=abc"
        );
        assert!(!bind_code_expired(1_600, 1_000));
        assert!(bind_code_expired(1_000, 1_000));
        assert!(bind_code_expired(999, 1_000));
    }

    #[test]
    fn ips_are_masked_to_the_last_segment() {
        assert_eq!(mask_ip("203.0.113.9"), "203.0.113.*");
        assert_eq!(mask_ip("2001:db8::1"), "2001:db8::*");
        assert_eq!(mask_ip("::ffff:203.0.113.9"), "::ffff:203.0.113.*");
        assert_eq!(mask_ip(""), "unknown");
        assert_eq!(mask_ip("unknown"), "unknown");
        assert_eq!(mask_ip("not-an-ip"), "*");
    }

    #[test]
    fn chat_ids_are_masked_and_never_equal_the_original() {
        assert_eq!(mask_chat_id("-1001234567890"), "-10***90");
        assert_eq!(mask_chat_id("12345678"), "12***78");
        assert_eq!(mask_chat_id("1234"), "***");
        assert_eq!(mask_chat_id(""), "***");
        assert_ne!(mask_chat_id("12345678"), "12345678");
    }

    #[test]
    fn renewal_thresholds_cover_7_3_1_and_reject_other_windows() {
        assert_eq!(renewal_threshold(0), None);
        assert_eq!(renewal_threshold(1), Some(1));
        assert_eq!(renewal_threshold(2), Some(3));
        assert_eq!(renewal_threshold(3), Some(3));
        assert_eq!(renewal_threshold(4), Some(7));
        assert_eq!(renewal_threshold(7), Some(7));
        assert_eq!(renewal_threshold(8), None);
        assert_eq!(days_left(1_000 + SECONDS_PER_DAY, 1_000), 1);
        assert_eq!(days_left(1_000 + SECONDS_PER_DAY + 1, 1_000), 2);
        assert_eq!(days_left(1_000 + 1, 1_000), 1);
        assert_eq!(days_left(1_000, 1_000), 0);
        assert_eq!(days_left(1, 1_000), 0);
    }

    #[test]
    fn dedupe_keys_are_stable_and_namespaced() {
        assert_eq!(renewal_dedupe_key("u1", "p1", 7), "renewal:u1:p1:7");
        assert_eq!(login_dedupe_key("e1"), "login:e1");
        assert_eq!(enforcement_dedupe_key("e2"), "enforcement:e2");
        assert_eq!(leak_dedupe_key("u1", "2026-12-05"), "leak:u1:2026-12-05");
    }

    #[test]
    fn renewal_messages_are_localized_and_have_no_url() {
        let payload = json!({
            "package_name": "月卡",
            "days_left": 3,
            "expires_on": "2026-12-08",
        });
        let zh = render_notification(NotificationKind::Renewal, Locale::ZhCn, &payload);
        assert!(zh.contains("月卡"), "{zh}");
        assert!(zh.contains("3 天"), "{zh}");
        assert!(zh.contains("2026-12-08"), "{zh}");
        assert!(!zh.contains("http"), "{zh}");

        let en = render_notification(NotificationKind::Renewal, Locale::En, &payload);
        assert!(en.contains("月卡"), "{en}");
        assert!(en.contains("3 day"), "{en}");
        assert!(en.contains("2026-12-08"), "{en}");
        assert!(!en.contains("http"), "{en}");
    }

    #[test]
    fn login_messages_contain_only_the_masked_ip() {
        let payload = json!({
            "ip": "203.0.113.9",
            "browser": "Chrome",
            "os": "macOS",
        });
        let zh = render_notification(NotificationKind::LoginNewIp, Locale::ZhCn, &payload);
        assert!(zh.contains("203.0.113.*"), "{zh}");
        assert!(!zh.contains("203.0.113.9"), "{zh}");
        assert!(zh.contains("Chrome / macOS"), "{zh}");
        assert!(zh.contains("修改密码"), "{zh}");

        let en = render_notification(NotificationKind::LoginNewIp, Locale::En, &payload);
        assert!(en.contains("203.0.113.*"), "{en}");
        assert!(!en.contains("203.0.113.9"), "{en}");
        assert!(en.contains("change your password"), "{en}");
    }

    #[test]
    fn enforcement_messages_include_server_and_reason_in_both_languages() {
        let removed = json!({
            "event_kind": "removed",
            "server_name": "hk-1",
            "reason": "expired,exhausted",
        });
        let zh = render_notification(NotificationKind::Enforcement, Locale::ZhCn, &removed);
        assert!(zh.contains("hk-1"), "{zh}");
        assert!(zh.contains("套餐已到期"), "{zh}");
        assert!(zh.contains("流量额度用尽"), "{zh}");

        let en = render_notification(NotificationKind::Enforcement, Locale::En, &removed);
        assert!(en.contains("hk-1"), "{en}");
        assert!(en.contains("the package expired"), "{en}");
        assert!(en.contains("traffic quota is exhausted"), "{en}");

        let restored = json!({
            "event_kind": "restored",
            "server_name": "hk-1",
            "reason": "recovered",
        });
        let zh = render_notification(NotificationKind::Enforcement, Locale::ZhCn, &restored);
        assert!(zh.contains("已恢复"), "{zh}");
        let en = render_notification(NotificationKind::Enforcement, Locale::En, &restored);
        assert!(en.contains("was restored"), "{en}");
    }

    #[test]
    fn enforcement_messages_aggregate_multiple_servers_and_keep_old_payload_compat() {
        let removed = json!({
            "event_kind": "removed",
            "server_names": ["hk-1", "jp-1", "us-1"],
            "server_name": "hk-1",
            "reason": "expired,exhausted",
        });
        let zh = render_notification(NotificationKind::Enforcement, Locale::ZhCn, &removed);
        assert!(zh.contains("3 台服务器"), "{zh}");
        assert!(
            zh.contains("hk-1") && zh.contains("jp-1") && zh.contains("us-1"),
            "{zh}"
        );
        assert!(
            zh.contains("套餐已到期") && zh.contains("流量额度用尽"),
            "{zh}"
        );
        let en = render_notification(NotificationKind::Enforcement, Locale::En, &removed);
        assert!(en.contains("3 servers"), "{en}");
        assert!(
            en.contains("hk-1") && en.contains("jp-1") && en.contains("us-1"),
            "{en}"
        );

        let restored = json!({
            "event_kind": "restored",
            "server_names": ["hk-1", "jp-1"],
            "reason": "recovered",
        });
        let zh = render_notification(NotificationKind::Enforcement, Locale::ZhCn, &restored);
        assert!(zh.contains("2 台服务器") && zh.contains("已恢复"), "{zh}");
        let en = render_notification(NotificationKind::Enforcement, Locale::En, &restored);
        assert!(
            en.contains("2 servers") && en.contains("was restored"),
            "{en}"
        );

        // 旧队列行的单服务器 payload（只有 server_name）仍能渲染原文案。
        let old = json!({
            "event_kind": "removed",
            "server_name": "hk-old",
            "reason": "expired",
        });
        let old_zh = render_notification(NotificationKind::Enforcement, Locale::ZhCn, &old);
        assert!(old_zh.contains("服务器「hk-old」"), "{old_zh}");
        assert!(!old_zh.contains("台服务器"), "旧单机文案保持不变：{old_zh}");
    }

    #[test]
    fn leak_messages_are_localized_and_never_include_a_link() {
        let payload = json!({"distinct_ips": 3, "reasons": ["multiple_ips"]});
        let zh = render_notification(NotificationKind::Leak, Locale::ZhCn, &payload);
        assert!(zh.contains("3 个不同 IP"), "{zh}");
        assert!(zh.contains("重置订阅链接"), "{zh}");
        assert!(!zh.contains("http"), "{zh}");

        let en = render_notification(NotificationKind::Leak, Locale::En, &payload);
        assert!(en.contains("3 different IPs"), "{en}");
        assert!(en.contains("reset the subscription link"), "{en}");
        assert!(!en.contains("http"), "{en}");
    }

    #[test]
    fn bot_replies_are_localized_and_do_not_leak_codes() {
        assert!(render_bind_success(Locale::ZhCn).contains("绑定成功"));
        assert!(render_bind_success(Locale::En).contains("Bound successfully"));
        assert!(render_bind_invalid(Locale::ZhCn).contains("无效或已过期"));
        assert!(render_bind_invalid(Locale::En).contains("invalid or expired"));
        assert!(render_bind_hint(Locale::ZhCn).contains("/start"));
        assert!(render_bind_hint(Locale::En).contains("/start"));
        assert!(render_stopped(Locale::ZhCn).contains("已停止"));
        assert!(render_stopped(Locale::En).contains("stopped"));
        assert!(render_not_bound(Locale::ZhCn).contains("未绑定"));
        assert!(render_not_bound(Locale::En).contains("No account"));
    }
}
