//! 成员自助转发 / 链目标的 DNS 解析、缓存与内部地址判定。
//!
//! 写路径（创建 / 更新）要求「当前解析结果」必须安全，所以 `fresh = true`
//! 绕过缓存；期望态渲染在每次 apply 前复查，走 5 分钟缓存，避免同一目标在
//! 大量服务器 / 规则之间重复解析。
//!
//! 缓存同时记录解析失败：失败结果保留 5 分钟，渲染期间不会每次 apply 都等
//! 3 秒超时；对账每 5 分钟触发一次复查，正好覆盖「解析恢复后规则回归」。
//! 这是有意的频率边界，TOCTOU 窗口见 `docs/USER-FORWARDS.md`。

use std::collections::HashMap;
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use pierwave_domain::forwards;

/// 期望态复查的解析缓存有效期（秒）。
pub const RESOLVE_CACHE_TTL: Duration = Duration::from_secs(300);

/// 单次 DNS 解析的上限；写路径超时按「解析失败」拒绝。
pub const RESOLVE_TIMEOUT: Duration = Duration::from_secs(3);

type LookupFuture = Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>;
type Lookup = Arc<dyn Fn(String, u16) -> LookupFuture + Send + Sync>;

/// 一次解析结果；失败保留可读原因（只用于日志，不返回给用户）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    Addresses(Vec<IpAddr>),
    Failed(String),
}

impl Resolved {
    #[cfg(test)]
    pub fn addresses(&self) -> Option<&[IpAddr]> {
        match self {
            Self::Addresses(addresses) => Some(addresses),
            Self::Failed(_) => None,
        }
    }

    #[cfg(test)]
    pub fn failure(&self) -> Option<&str> {
        match self {
            Self::Failed(reason) => Some(reason),
            Self::Addresses(_) => None,
        }
    }
}

struct CacheEntry {
    at: Instant,
    result: Resolved,
}

/// 进程内 DNS 缓存；按 host（大小写不敏感）缓存，端口不参与缓存键。
#[derive(Clone)]
pub struct TargetGuard {
    cache: Arc<Mutex<HashMap<String, CacheEntry>>>,
    lookup: Arc<RwLock<Lookup>>,
    ttl: Duration,
    timeout: Duration,
}

impl Default for TargetGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl TargetGuard {
    pub fn new() -> Self {
        Self::with_lookup(|host, port| {
            Box::pin(async move {
                let addresses = tokio::net::lookup_host((host.as_str(), port)).await?;
                Ok(addresses.map(|address| address.ip()).collect())
            })
        })
    }

    /// 测试 / 特殊部署可注入解析器；签名是 `(host, port) -> Vec<IpAddr>`。
    pub fn with_lookup<F>(lookup: F) -> Self
    where
        F: Fn(String, u16) -> LookupFuture + Send + Sync + 'static,
    {
        Self {
            cache: Arc::new(Mutex::new(HashMap::new())),
            lookup: Arc::new(RwLock::new(Arc::new(lookup))),
            ttl: RESOLVE_CACHE_TTL,
            timeout: RESOLVE_TIMEOUT,
        }
    }

    /// 测试：替换解析器；已有缓存一并清空。
    #[cfg(test)]
    pub fn set_lookup<F>(&self, lookup: F)
    where
        F: Fn(String, u16) -> LookupFuture + Send + Sync + 'static,
    {
        *self.lookup.write().expect("target guard lookup poisoned") = Arc::new(lookup);
        self.clear_cache();
    }

    #[cfg(test)]
    pub fn with_ttl(mut self, ttl: Duration) -> Self {
        self.ttl = ttl;
        self
    }

    #[cfg(test)]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    #[cfg(test)]
    pub fn clear_cache(&self) {
        self.cache
            .lock()
            .expect("target guard cache poisoned")
            .clear();
    }

    /// 解析目标主机。
    ///
    /// `fresh = true` 时不读缓存（写路径用），但结果仍会写回缓存；`fresh = false`
    /// 时命中 5 分钟内的结果就直接返回。IP 字面量不查 DNS、也不进缓存。
    pub async fn resolve(&self, host: &str, port: i64, fresh: bool) -> Resolved {
        let bare = host
            .trim()
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(host.trim());
        if bare.is_empty() {
            return Resolved::Failed("empty host".into());
        }
        if let Ok(ip) = bare.parse::<IpAddr>() {
            return Resolved::Addresses(vec![ip]);
        }

        let key = bare.to_ascii_lowercase();
        if !fresh {
            if let Some(entry) = self
                .cache
                .lock()
                .expect("target guard cache poisoned")
                .get(&key)
                .filter(|entry| entry.at.elapsed() < self.ttl)
            {
                return entry.result.clone();
            }
        }

        let port = u16::try_from(port).unwrap_or(0);
        let lookup = self
            .lookup
            .read()
            .expect("target guard lookup poisoned")
            .clone();
        let result = match tokio::time::timeout(self.timeout, lookup(bare.to_string(), port)).await
        {
            Ok(Ok(addresses)) if !addresses.is_empty() => Resolved::Addresses(addresses),
            Ok(Ok(_)) => Resolved::Failed("no addresses".into()),
            Ok(Err(error)) => Resolved::Failed(error.to_string()),
            Err(_) => Resolved::Failed(format!(
                "lookup timed out after {} ms",
                self.timeout.as_millis()
            )),
        };
        self.store(key, result.clone());
        result
    }

    fn store(&self, key: String, result: Resolved) {
        let mut cache = self.cache.lock().expect("target guard cache poisoned");
        // 恶意主机名不能把内存撑爆：过期项先清，仍过大就整体清空（缓存可重建）。
        if cache.len() >= 1024 {
            let ttl = self.ttl;
            cache.retain(|_, entry| entry.at.elapsed() < ttl);
            if cache.len() >= 1024 {
                cache.clear();
            }
        }
        cache.insert(
            key,
            CacheEntry {
                at: Instant::now(),
                result,
            },
        );
    }
}

/// 解析结果里第一个禁止/私有的地址；用于生成错误与日志（不泄露完整解析列表）。
pub fn first_forbidden(addresses: &[IpAddr]) -> Option<IpAddr> {
    addresses
        .iter()
        .copied()
        .find(|ip| forwards::is_forbidden_target_ip(*ip))
}

/// 解析结果里第一个私有 / 共享地址。
pub fn first_private(addresses: &[IpAddr]) -> Option<IpAddr> {
    addresses
        .iter()
        .copied()
        .find(|ip| forwards::is_private_target_ip(*ip))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fixed(address: &'static str) -> impl Fn(String, u16) -> LookupFuture + Send + Sync {
        move |_host, _port| Box::pin(async move { Ok(vec![address.parse().unwrap()]) })
    }

    #[tokio::test]
    async fn cached_resolution_is_reused_but_fresh_bypasses_it() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let guard = TargetGuard::with_lookup(move |_host, _port| {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok(vec!["1.1.1.1".parse().unwrap()]) })
        });

        assert_eq!(
            guard
                .resolve("Example.COM", 443, false)
                .await
                .addresses()
                .unwrap(),
            &["1.1.1.1".parse::<IpAddr>().unwrap()]
        );
        guard.resolve("example.com", 443, false).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "大小写不同应命中同一缓存");

        guard.resolve("example.com", 443, true).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "fresh 必须绕过缓存");
    }

    #[tokio::test]
    async fn expired_cache_entries_are_resolved_again() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let guard = TargetGuard::with_lookup(move |_host, _port| {
            counter.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok(vec!["1.1.1.1".parse().unwrap()]) })
        })
        .with_ttl(Duration::from_millis(10));

        guard.resolve("example.com", 443, false).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        guard.resolve("example.com", 443, false).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "TTL 到期必须重新解析");
    }

    #[tokio::test]
    async fn lookup_failure_and_timeout_are_reported() {
        let failing = TargetGuard::with_lookup(|_host, _port| {
            Box::pin(async move { Err(std::io::Error::other("nxdomain")) })
        });
        assert!(matches!(
            failing.resolve("missing.invalid", 443, true).await,
            Resolved::Failed(_)
        ));

        let slow = TargetGuard::with_lookup(|_host, _port| {
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(200)).await;
                Ok(vec!["1.1.1.1".parse().unwrap()])
            })
        })
        .with_timeout(Duration::from_millis(20));
        let resolved = slow.resolve("slow.example", 443, true).await;
        assert!(resolved
            .failure()
            .is_some_and(|reason| reason.contains("timed out")));
    }

    #[tokio::test]
    async fn classification_helpers_find_forbidden_and_private_ips() {
        let guard = TargetGuard::with_lookup(fixed("10.0.0.1"));
        let result = guard.resolve("internal.example", 443, true).await;
        let addresses = result.addresses().unwrap();
        assert!(first_forbidden(addresses).is_none());
        assert_eq!(first_private(addresses), Some("10.0.0.1".parse().unwrap()));

        let guard = TargetGuard::with_lookup(fixed("169.254.169.254"));
        let result = guard.resolve("metadata.example", 443, true).await;
        let addresses = result.addresses().unwrap();
        assert_eq!(
            first_forbidden(addresses),
            Some("169.254.169.254".parse().unwrap())
        );
    }
}
