//! 限流登录审计的进程内去重。
//!
//! 登录被限流（429）时，旧实现每个请求都写一条 `auth.login_failed`
//! （`reason = rate_limited`）。攻击者只要持续打一个已被锁定的
//! `(username, ip)`，就能把审计表按请求速率写满，既放大磁盘也淹没真正的
//! 失败记录。
//!
//! 规则：
//! * 同一 `(username, 限流 IP 键)` 的 `rate_limited` 审计在 **5 分钟**窗口内
//!   只写第一行；窗口内后续请求只在这里计数，不再落库；
//! * 窗口到期后的第一次限流重新写一行；
//! * 不同用户名、不同 IP 键各自独立；
//! * 状态只在进程内：多实例部署各自去重，重启最多多写一行。这与登录限流
//!   （[`crate::throttle::LoginThrottle`]）的取舍一致，不为可丢弃的审计去重
//!   引入一张热写表。
//!
//! IP 键使用登录限流同一套 `/64` 聚合（[`ThrottleKey`]）：攻击者在 IPv6
//! `/64` 内轮换单地址仍算同一个键，不能靠换地址绕过审计去重；审计 detail
//! 里的 `ip` 仍是第一条请求的完整地址。
//!
//! 只对 `reason = rate_limited` 生效。`bad_password` / `disabled` 仍然每次
//! 失败写一条：这些请求在进入 Argon2 之前已经被 `LoginThrottle` 限次，单个
//! 键在一个锁定窗口内最多 `login_max_attempts` 条，不会被无限放大，同时它
//! 们是判断「撞库 / 密码喷洒」的关键证据，不能被去重掉。
//!
//! 不存在的用户名（`unknown_user`）自第 16 轮起完全不写审计、不发告警：
//! 由独立的 IP 级 unknown-user 桶限流（换用户名也会累计），超限直接 429。

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::throttle::ThrottleKey;

/// 同一 `(username, ip_key)` 的 `rate_limited` 审计去重窗口：5 分钟。
pub const RATE_LIMITED_AUDIT_WINDOW: Duration = Duration::from_secs(5 * 60);

/// map 条目硬上限。
///
/// 登录限流本身最多跟踪 [`crate::throttle`] 里的 4096 个键；这里按同样的
/// 量级设上限，攻击者换用户名 / IP 只能把内存推到上限，不会无界增长。
const MAX_TRACKED_KEYS: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Key {
    username: String,
    ip: ThrottleKey,
}

#[derive(Debug, Clone, Copy)]
struct Window {
    started: Instant,
    /// 本窗口内被去重掉的请求数（不含写下第一行的那次）。
    suppressed: u32,
}

/// 一次限流审计的判定结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitedAudit {
    /// 本窗口第一次：调用方写一条 `auth.login_failed` 审计。
    Record,
    /// 本窗口内后续请求：只计数，不写库。
    Suppressed { attempts: u32 },
}

/// 登录限流审计去重器；放在 [`crate::state::AppState`] 里，每个进程一份。
#[derive(Clone, Default)]
pub struct LoginAuditDeduper {
    windows: Arc<Mutex<HashMap<Key, Window>>>,
}

impl LoginAuditDeduper {
    /// 记录一次 `rate_limited`，返回是否应该写审计行。
    pub fn record_rate_limited(&self, username: &str, ip: ThrottleKey) -> RateLimitedAudit {
        self.record_rate_limited_at(username, ip, Instant::now(), RATE_LIMITED_AUDIT_WINDOW)
    }

    /// 内部/测试入口：显式传入当前时刻与窗口，便于验证 5 分钟边界。
    fn record_rate_limited_at(
        &self,
        username: &str,
        ip: ThrottleKey,
        now: Instant,
        window: Duration,
    ) -> RateLimitedAudit {
        let key = Key {
            username: username.to_string(),
            ip,
        };
        let mut windows = self
            .windows
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if windows.len() >= MAX_TRACKED_KEYS && !windows.contains_key(&key) {
            windows.clear();
        }

        let entry = match windows.entry(key) {
            Entry::Vacant(vacant) => {
                vacant.insert(Window {
                    started: now,
                    suppressed: 0,
                });
                return RateLimitedAudit::Record;
            }
            Entry::Occupied(occupied) => occupied.into_mut(),
        };
        if now.saturating_duration_since(entry.started) >= window {
            // 新窗口：保留旧窗口的计数没有意义，但窗口结束后的第一次请求
            // 必须重新落一行，否则攻击者只要持续请求就再也看不到审计。
            *entry = Window {
                started: now,
                suppressed: 0,
            };
            return RateLimitedAudit::Record;
        }

        entry.suppressed = entry.suppressed.saturating_add(1);
        RateLimitedAudit::Suppressed {
            attempts: entry.suppressed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::net::{IpAddr, Ipv6Addr};

    fn ip(raw: &str) -> ThrottleKey {
        ThrottleKey::from_ip(raw.parse::<IpAddr>().unwrap())
    }

    #[test]
    fn twenty_rate_limited_attempts_write_only_one_row() {
        let deduper = LoginAuditDeduper::default();
        let now = Instant::now();
        let key = ip("203.0.113.10");

        assert_eq!(
            deduper.record_rate_limited_at("alice", key, now, RATE_LIMITED_AUDIT_WINDOW),
            RateLimitedAudit::Record
        );
        for attempt in 1..20 {
            assert_eq!(
                deduper.record_rate_limited_at("alice", key, now, RATE_LIMITED_AUDIT_WINDOW),
                RateLimitedAudit::Suppressed { attempts: attempt },
                "第 {attempt} 次后续限流只能计数"
            );
        }
    }

    #[test]
    fn window_expiry_writes_another_row_at_five_minutes() {
        let deduper = LoginAuditDeduper::default();
        let start = Instant::now();
        let key = ip("203.0.113.11");

        assert_eq!(
            deduper.record_rate_limited_at("alice", key, start, RATE_LIMITED_AUDIT_WINDOW),
            RateLimitedAudit::Record
        );
        let just_before = start + RATE_LIMITED_AUDIT_WINDOW - Duration::from_secs(1);
        assert!(matches!(
            deduper.record_rate_limited_at("alice", key, just_before, RATE_LIMITED_AUDIT_WINDOW),
            RateLimitedAudit::Suppressed { .. }
        ));
        let at_boundary = start + RATE_LIMITED_AUDIT_WINDOW;
        assert_eq!(
            deduper.record_rate_limited_at("alice", key, at_boundary, RATE_LIMITED_AUDIT_WINDOW),
            RateLimitedAudit::Record,
            "窗口结束后必须重新写一行"
        );
        assert!(matches!(
            deduper.record_rate_limited_at(
                "alice",
                key,
                at_boundary + Duration::from_secs(1),
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Suppressed { .. }
        ));
    }

    #[test]
    fn different_username_or_ip_is_independent() {
        let deduper = LoginAuditDeduper::default();
        let now = Instant::now();

        for (username, address) in [
            ("alice", "203.0.113.20"),
            ("bob", "203.0.113.20"),
            ("alice", "203.0.113.21"),
        ] {
            assert_eq!(
                deduper.record_rate_limited_at(
                    username,
                    ip(address),
                    now,
                    RATE_LIMITED_AUDIT_WINDOW
                ),
                RateLimitedAudit::Record,
                "{username} / {address} 必须是独立的窗口"
            );
        }
    }

    #[test]
    fn ipv6_uses_the_same_slash_64_throttle_key_as_login_limiting() {
        let deduper = LoginAuditDeduper::default();
        let now = Instant::now();
        let first: Ipv6Addr = "2001:db8:1:2::1".parse().unwrap();
        let second: Ipv6Addr = "2001:db8:1:2::ffff".parse().unwrap();
        let outside: Ipv6Addr = "2001:db8:1:3::1".parse().unwrap();

        assert_eq!(
            deduper.record_rate_limited_at(
                "alice",
                ThrottleKey::from_ip(IpAddr::V6(first)),
                now,
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Record
        );
        assert!(matches!(
            deduper.record_rate_limited_at(
                "alice",
                ThrottleKey::from_ip(IpAddr::V6(second)),
                now,
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Suppressed { .. }
        ));
        assert_eq!(
            deduper.record_rate_limited_at(
                "alice",
                ThrottleKey::from_ip(IpAddr::V6(outside)),
                now,
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Record
        );
    }

    #[test]
    fn unknown_client_address_is_its_own_key() {
        let deduper = LoginAuditDeduper::default();
        let now = Instant::now();
        assert_eq!(
            deduper.record_rate_limited_at(
                "alice",
                ThrottleKey::Unknown,
                now,
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Record
        );
        assert!(matches!(
            deduper.record_rate_limited_at(
                "alice",
                ThrottleKey::Unknown,
                now,
                RATE_LIMITED_AUDIT_WINDOW
            ),
            RateLimitedAudit::Suppressed { .. }
        ));
    }
}
