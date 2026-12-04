//! 订阅链接泄露启发式（**只提醒、不拦截**）。
//!
//! 输入是最近 24 小时的订阅拉取事件，输出一份告警视图；不做 HTTP、不写库、
//! 不触发任何限流或封禁。判定规则刻意保持可解释：
//!
//! - `multiple_ips`：任意一个 10 分钟窗口内出现 **3 个及以上不同 IP**（`NULL`
//!   不计）。窗口以事件为左端点滑动，端点差 `<= 600s` 算同一窗口；
//! - `crawler_ua`：分成两类，阈值不同（响应里都只表现为 `crawler_ua`）：
//!   * 通用 HTTP 库 / 命令行工具（curl、wget、python-requests、okhttp、
//!     axios、go-http-client、java、winhttp 等）：用户用脚本正常拉订阅也会
//!     命中，单独出现**不计入**；只有同一 10 分钟窗口内出现 **2 个及以上不同
//!     IP**（第二个信号）时才计入；
//!   * 真正的爬虫 / 无头浏览器（搜索引擎 bot、HeadlessChrome、Scrapy 等）：
//!     正常用户不会用，单独出现即计入。
//! - `datacenter_ip`：**暂不实现**。仓库没有 GeoIP / ASN 数据源，也不允许用
//!   「私有地址 / 机房网段猜测」硬编码；详见 `docs/SUBSCRIBE.md` 第 9 节。
//!
//! English: pure, explainable subscription-leak heuristics. It only flags; it
//! never blocks, rate-limits or bans. `crawler_ua` splits automation UAs into
//! two classes: generic HTTP libraries (curl, wget, python-requests, okhttp,
//! axios, go-http-client, java, winhttp, ...) only count when the same
//! 10-minute window also contains at least two distinct IPs, while real
//! crawlers / headless browsers (search-engine bots, HeadlessChrome, Scrapy,
//! ...) count on their own. The API still reports the single `crawler_ua`
//! reason. `datacenter_ip` is intentionally not implemented because this
//! repository has no GeoIP/ASN data source.

use std::collections::HashSet;

use crate::user_agent::{self, AutomationKind};

/// 判定窗口：10 分钟。
pub const WINDOW_SECS: i64 = 10 * 60;

/// 回看范围：最近 24 小时。
pub const LOOKBACK_SECS: i64 = 24 * 60 * 60;

/// 同一 10 分钟窗口内触发 `multiple_ips` 的不同 IP 数下限。
pub const MULTIPLE_IPS_THRESHOLD: usize = 3;

/// 一条参与判定的拉取事件（从 `subscription_fetches` 投影而来）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FetchEvent<'a> {
    pub fetched_at: i64,
    pub ip: Option<&'a str>,
    pub user_agent: Option<&'a str>,
}

/// 告警原因；`as_str` 的值直接出现在 API 响应里。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    MultipleIps,
    CrawlerUa,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::MultipleIps => "multiple_ips",
            Reason::CrawlerUa => "crawler_ua",
        }
    }

    /// 原因对应的告警级别。当前两个原因都是 `warning`；`info` 预留给未来
    /// 只作提示、不构成可疑的原因。
    pub fn level(self) -> Level {
        match self {
            Reason::MultipleIps | Reason::CrawlerUa => Level::Warning,
        }
    }
}

/// 告警级别。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warning,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Info => "info",
            Level::Warning => "warning",
        }
    }
}

/// 一次判定的完整结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubscriptionAlert {
    /// `reasons` 非空。
    pub suspected: bool,
    /// 任一原因为 `warning` 即 `warning`，否则 `info`。
    pub level: Level,
    /// 去重后的原因，顺序稳定（`multiple_ips` 在前）。
    pub reasons: Vec<Reason>,
    /// 固定为 [`WINDOW_SECS`]，方便前端展示口径。
    pub window_seconds: i64,
    /// 24h 内任意 10 分钟窗口里的最大不同 IP 数。
    pub distinct_ips: usize,
    /// 24h 内的拉取行数（`subscription_fetches` 行，不是请求次数）。
    pub fetch_count: usize,
    /// 24h 内最近一次拉取时间；没有记录为 `None`。
    pub last_fetched_at: Option<i64>,
}

/// 计算告警视图。`now` 用于截断最近 24 小时（含边界）。
///
/// 时间戳晚于 `now` 的行来自时钟跳变 / 脏数据，不属于「最近 24 小时」，
/// 一律忽略：否则未来的一次拉取会被当成最近记录，`last_fetched_at` 也会
/// 给出一个还没发生的时间。
pub fn evaluate(now: i64, events: &[FetchEvent<'_>]) -> SubscriptionAlert {
    let since = now.saturating_sub(LOOKBACK_SECS);
    let recent: Vec<&FetchEvent<'_>> = events
        .iter()
        .filter(|event| event.fetched_at >= since && event.fetched_at <= now)
        .collect();

    // 每个事件保留时间、非空 IP 与 UA 类别。空 IP 的事件不计入 IP 去重，
    // 但仍落在窗口内、仍可提供 `crawler_ua` 的 UA 信号。
    let mut timed: Vec<(i64, Option<&str>, Option<AutomationKind>)> = recent
        .iter()
        .map(|event| {
            let ip = event.ip.map(str::trim).filter(|ip| !ip.is_empty());
            (
                event.fetched_at,
                ip,
                user_agent::automation_kind(event.user_agent),
            )
        })
        .collect();
    timed.sort_by_key(|(fetched_at, _, _)| *fetched_at);

    // 最多 200 行（每用户保留上限），O(n²) 足够；窗口左端点取事件时间即可
    // 覆盖最优解（任意最优窗口都可以平移到它的第一个事件上）。同时记录
    // 「窗口内是否有通用 HTTP 库 UA」：这类 UA 需要窗口里第二个不同 IP。
    let mut distinct_ips = 0;
    let mut library_with_second_ip = false;
    for (start, &(start_at, _, _)) in timed.iter().enumerate() {
        let mut ips = HashSet::new();
        let mut has_library = false;
        for &(fetched_at, ip, kind) in &timed[start..] {
            if fetched_at - start_at > WINDOW_SECS {
                break;
            }
            if let Some(ip) = ip {
                ips.insert(ip);
            }
            if kind == Some(AutomationKind::Library) {
                has_library = true;
            }
        }
        distinct_ips = distinct_ips.max(ips.len());
        if has_library && ips.len() >= 2 {
            library_with_second_ip = true;
        }
    }

    let has_bot = recent
        .iter()
        .any(|event| user_agent::automation_kind(event.user_agent) == Some(AutomationKind::Bot));

    let mut reasons = Vec::new();
    if distinct_ips >= MULTIPLE_IPS_THRESHOLD {
        reasons.push(Reason::MultipleIps);
    }
    if has_bot || library_with_second_ip {
        reasons.push(Reason::CrawlerUa);
    }

    let level = if reasons
        .iter()
        .any(|reason| reason.level() == Level::Warning)
    {
        Level::Warning
    } else {
        Level::Info
    };

    SubscriptionAlert {
        suspected: !reasons.is_empty(),
        level,
        reasons,
        window_seconds: WINDOW_SECS,
        distinct_ips,
        fetch_count: recent.len(),
        last_fetched_at: recent.iter().map(|event| event.fetched_at).max(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_700_000_000;

    fn event<'a>(fetched_at: i64, ip: Option<&'a str>, ua: Option<&'a str>) -> FetchEvent<'a> {
        FetchEvent {
            fetched_at,
            ip,
            user_agent: ua,
        }
    }

    fn browser_ua() -> Option<&'static str> {
        Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122.0")
    }

    #[test]
    fn empty_history_reports_a_neutral_alert() {
        let alert = evaluate(NOW, &[]);
        assert!(!alert.suspected);
        assert_eq!(alert.level, Level::Info);
        assert!(alert.reasons.is_empty());
        assert_eq!(alert.window_seconds, WINDOW_SECS);
        assert_eq!(alert.distinct_ips, 0);
        assert_eq!(alert.fetch_count, 0);
        assert_eq!(alert.last_fetched_at, None);
    }

    #[test]
    fn three_ips_within_ten_minutes_trigger_multiple_ips() {
        let events = [
            event(NOW - 300, Some("203.0.113.1"), browser_ua()),
            event(NOW - 200, Some("203.0.113.2"), browser_ua()),
            event(NOW - 100, Some("203.0.113.3"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(alert.suspected);
        assert_eq!(alert.level, Level::Warning);
        assert_eq!(alert.reasons, vec![Reason::MultipleIps]);
        assert_eq!(alert.distinct_ips, 3);
        assert_eq!(alert.fetch_count, 3);
        assert_eq!(alert.last_fetched_at, Some(NOW - 100));
    }

    #[test]
    fn two_ips_within_the_window_do_not_trigger() {
        let events = [
            event(NOW - 300, Some("203.0.113.1"), browser_ua()),
            event(NOW - 100, Some("203.0.113.2"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected);
        assert_eq!(alert.level, Level::Info);
        assert!(alert.reasons.is_empty());
        assert_eq!(alert.distinct_ips, 2);
    }

    #[test]
    fn duplicate_and_null_ips_are_not_distinct() {
        let events = [
            event(NOW - 300, Some("203.0.113.1"), browser_ua()),
            event(NOW - 200, Some("203.0.113.1"), browser_ua()),
            event(NOW - 100, Some("203.0.113.1"), browser_ua()),
            event(NOW - 50, None, browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected, "同一个 IP 刷三次不算多 IP");
        assert_eq!(alert.distinct_ips, 1);
        assert_eq!(alert.fetch_count, 4, "NULL IP 的行仍计入拉取次数");
    }

    #[test]
    fn blank_ips_are_not_distinct() {
        let events = [
            event(NOW - 300, Some("203.0.113.1"), browser_ua()),
            event(NOW - 200, Some("   "), browser_ua()),
            event(NOW - 100, Some(""), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected, "空白 IP 不能凑数");
        assert_eq!(alert.distinct_ips, 1);
        assert_eq!(alert.fetch_count, 3, "空白 IP 的拉取仍然是一行");
    }

    #[test]
    fn a_single_generic_library_user_agent_does_not_trigger() {
        for ua in [
            "curl/8.5.0",
            "python-requests/2.31.0",
            "okhttp/4.12.0",
            "  CURL/8.5.0  ",
            "Go-http-client/2.0",
        ] {
            let alert = evaluate(NOW, &[event(NOW - 100, Some("203.0.113.1"), Some(ua))]);
            assert!(
                !alert.suspected,
                "通用 HTTP 库单 IP 不告警（UA={ua}）：{alert:?}"
            );
            assert_eq!(alert.level, Level::Info);
            assert!(alert.reasons.is_empty(), "UA={ua}");
            assert_eq!(alert.distinct_ips, 1);
        }
    }

    #[test]
    fn generic_library_with_a_second_ip_in_the_window_triggers() {
        let events = [
            event(NOW - 300, Some("203.0.113.1"), Some("curl/8.5.0")),
            event(NOW - 100, Some("203.0.113.2"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(alert.suspected);
        assert_eq!(alert.level, Level::Warning);
        assert_eq!(alert.reasons, vec![Reason::CrawlerUa]);
        assert_eq!(alert.distinct_ips, 2);
    }

    #[test]
    fn generic_library_needs_the_second_ip_in_the_same_window() {
        // 两个 IP 相隔 601 秒，任何 10 分钟窗口都只含一个 IP。
        let events = [
            event(NOW - 800, Some("203.0.113.1"), Some("curl/8.5.0")),
            event(NOW - 199, Some("203.0.113.2"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected, "第二个 IP 不在同一窗口内：{alert:?}");
        assert_eq!(alert.distinct_ips, 1);
    }

    #[test]
    fn bot_and_headless_user_agents_trigger_on_their_own() {
        for ua in [
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "bingbot/2.0",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
             (KHTML, like Gecko) HeadlessChrome/122.0.0.0 Safari/537.36",
            "Scrapy/2.11.0 (+https://scrapy.org)",
        ] {
            let alert = evaluate(NOW, &[event(NOW - 100, Some("203.0.113.1"), Some(ua))]);
            assert!(alert.suspected, "爬虫 / 无头浏览器应单独触发：{ua}");
            assert_eq!(alert.level, Level::Warning);
            assert_eq!(
                alert.reasons,
                vec![Reason::CrawlerUa],
                "UA={ua} 应只触发 crawler_ua"
            );
        }
    }

    #[test]
    fn normal_browser_user_agent_does_not_trigger_crawler_ua() {
        let alert = evaluate(NOW, &[event(NOW - 100, Some("203.0.113.1"), browser_ua())]);
        assert!(!alert.suspected);
        assert!(alert.reasons.is_empty());
    }

    #[test]
    fn fetches_outside_the_ten_minute_window_do_not_trigger() {
        // 相邻事件相隔 601 秒：任何 10 分钟窗口最多只含一个 IP。
        let events = [
            event(NOW - 1500, Some("203.0.113.1"), browser_ua()),
            event(NOW - 800, Some("203.0.113.2"), browser_ua()),
            event(NOW - 100, Some("203.0.113.3"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected);
        assert_eq!(alert.distinct_ips, 1);
    }

    #[test]
    fn the_ten_minute_window_includes_its_boundary() {
        // 首尾正好相差 600 秒仍算同一窗口（与拉取日志 60 秒去重的「含边界」一致）。
        let events = [
            event(NOW - 700, Some("203.0.113.1"), browser_ua()),
            event(NOW - 400, Some("203.0.113.2"), browser_ua()),
            event(NOW - 100, Some("203.0.113.3"), browser_ua()),
        ];
        assert!(evaluate(NOW, &events).suspected);

        // 601 秒就出窗口，三行分散时不再触发。
        let events = [
            event(NOW - 701, Some("203.0.113.1"), browser_ua()),
            event(NOW - 400, Some("203.0.113.2"), browser_ua()),
            event(NOW - 100, Some("203.0.113.3"), browser_ua()),
        ];
        assert!(!evaluate(NOW, &events).suspected);
    }

    #[test]
    fn distinct_ips_reports_the_busiest_single_window() {
        let events = [
            event(NOW - 3000, Some("203.0.113.1"), browser_ua()),
            event(NOW - 2900, Some("203.0.113.2"), browser_ua()),
            event(NOW - 2800, Some("203.0.113.3"), browser_ua()),
            event(NOW - 1000, Some("198.51.100.1"), browser_ua()),
            event(NOW - 900, Some("198.51.100.2"), browser_ua()),
            event(NOW - 800, Some("198.51.100.3"), browser_ua()),
            event(NOW - 700, Some("198.51.100.4"), browser_ua()),
        ];
        let alert = evaluate(NOW, &events);
        assert_eq!(alert.distinct_ips, 4, "取所有窗口中的最大值");
        assert_eq!(alert.fetch_count, 7);
        assert_eq!(alert.last_fetched_at, Some(NOW - 700));
    }

    #[test]
    fn multiple_reasons_are_merged_and_deduplicated() {
        let events = [
            event(NOW - 500, Some("203.0.113.1"), browser_ua()),
            event(NOW - 400, Some("203.0.113.2"), browser_ua()),
            event(NOW - 300, Some("203.0.113.3"), browser_ua()),
            // 第二个窗口再凑 3 个 IP，`multiple_ips` 仍然只出现一次。
            event(NOW - 1000, Some("198.51.100.1"), Some("curl/8.5.0")),
            event(NOW - 900, Some("198.51.100.2"), Some("curl/8.5.0")),
            event(NOW - 800, Some("198.51.100.3"), Some("curl/8.5.0")),
            // 多个爬虫 UA 也只产生一个 `crawler_ua`。
            event(NOW - 200, Some("203.0.113.4"), Some("Wget/1.21")),
        ];
        let alert = evaluate(NOW, &events);
        assert_eq!(
            alert.reasons,
            vec![Reason::MultipleIps, Reason::CrawlerUa],
            "原因按固定顺序去重"
        );
        assert!(alert.suspected);
        assert_eq!(alert.level, Level::Warning);
    }

    #[test]
    fn events_older_than_twenty_four_hours_are_ignored() {
        let boundary = [
            event(NOW - LOOKBACK_SECS, Some("203.0.113.1"), Some("curl/8.5.0")),
            event(
                NOW - LOOKBACK_SECS - 1,
                Some("203.0.113.2"),
                Some("curl/8.5.0"),
            ),
        ];
        let alert = evaluate(NOW, &boundary);
        assert_eq!(alert.fetch_count, 1, "恰好 24h 的行仍计入，早 1 秒的截断");
        assert_eq!(alert.last_fetched_at, Some(NOW - LOOKBACK_SECS));

        let expired = [event(
            NOW - LOOKBACK_SECS - 1,
            Some("203.0.113.2"),
            Some("curl/8.5.0"),
        )];
        let alert = evaluate(NOW, &expired);
        assert!(!alert.suspected);
        assert_eq!(alert.fetch_count, 0);
        assert_eq!(alert.last_fetched_at, None);
        assert_eq!(alert.distinct_ips, 0);
    }

    /// 时间戳晚于 `now` 的行（时钟跳变 / 脏数据）不属于最近 24 小时，
    /// 不能触发原因，也不能污染 `last_fetched_at` / `fetch_count`。
    #[test]
    fn events_in_the_future_are_outside_the_window() {
        let events = [
            event(NOW + 600, Some("203.0.113.1"), browser_ua()),
            event(NOW + 601, Some("203.0.113.2"), browser_ua()),
            event(NOW + 602, Some("203.0.113.3"), Some("curl/8.5.0")),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected, "未来行不能触发任何原因");
        assert_eq!(alert.fetch_count, 0);
        assert_eq!(alert.distinct_ips, 0);
        assert_eq!(alert.last_fetched_at, None);

        // 一条合法历史 + 一条未来：未来那只不能把 24h 内的记录顶掉。
        let events = [
            event(NOW - 100, Some("198.51.100.1"), browser_ua()),
            event(NOW + 60, Some("198.51.100.2"), Some("curl/8.5.0")),
        ];
        let alert = evaluate(NOW, &events);
        assert!(!alert.suspected);
        assert_eq!(alert.fetch_count, 1);
        assert_eq!(alert.distinct_ips, 1);
        assert_eq!(alert.last_fetched_at, Some(NOW - 100));

        // `now` 本身仍含在窗口内：只有严格晚于 `now` 才排除。
        let alert = evaluate(NOW, &[event(NOW, Some("203.0.113.9"), Some("curl/8.5.0"))]);
        assert_eq!(alert.fetch_count, 1);
        assert_eq!(alert.last_fetched_at, Some(NOW));
    }
}
