//! 公开状态页的实时速率聚合（协议 33）。
//!
//! Agent 在原有 WebSocket 上每秒发送一帧 [`pierwave_proto::AgentMessage::NetSample`]，
//! 主控在这里用**内存**做差分，**不写数据库**：
//!
//! * 每台服务器保存上一帧 `(at, rx_bytes, tx_bytes)` 与收到时刻；
//! * 时间差必须落在 [`RATE_WINDOW_MIN_SECS`]..=[`RATE_WINDOW_MAX_SECS`] 秒；
//! * 计数器回退（内核 / 网卡重置）或时间差越界 → 丢弃本次速率并重置基线；
//! * 第一帧只建立基线，不产生速率；
//! * 超过 [`RATE_STALE_AFTER`] 没有新帧 → 从实时结果里移除。
//!
//! 公开 WebSocket 只广播 `public_visible = 1 AND status = 'online'` 的服务器。
//! 可见集合缓存 [`VISIBLE_SET_TTL`] 秒，避免每秒查库；白名单 / 在线状态的变化
//! 最迟 5 秒生效，管理端写操作会调用
//! [`PublicRateService::invalidate_visible`] 让它立刻生效。15 秒心跳仍然照旧
//! 落库，HTTP 快照永远是权威列表；WS 只负责把速率刷新得更快。
//!
//! 没有引入新依赖：聚合用 `std::collections`，广播用 `tokio::sync::broadcast`，
//! 连接上限用 `tokio::sync::Semaphore`（全局 + 每 IP 两级）。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::{broadcast, watch, Semaphore};
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit};

use pierwave_domain::repo;
use pierwave_domain::telemetry::MAX_PLAUSIBLE_NET_BPS;
use pierwave_proto::NetSample;

use crate::state::AppState;
use crate::throttle::ThrottleKey;

/// 公开 WebSocket 的全局并发连接上限（含正在升级的连接）。
///
/// 这只是第一道闸：单 IP 还有 [`PUBLIC_WS_MAX_CONNECTIONS_PER_IP`]，避免一个
/// 客户端把 128 个名额全部占满。
pub const PUBLIC_WS_MAX_CONNECTIONS: usize = 128;

/// 单个客户端 IP 的并发连接上限。
///
/// 默认 8：一个公网 IP（NAT / 公司出口）通常只有个位数标签页，8 条足够；
/// 同时保证单 IP 最多只能占全局 128 个名额的 8 条。**回环地址不豁免**——
/// 反代 / 本机测试同样受限，否则本地一条脚本就能打满全局。
pub const PUBLIC_WS_MAX_CONNECTIONS_PER_IP: usize = 8;

/// 变化事件的广播缓冲。慢客户端读不及时会得到 `Lagged` 并跳过旧帧，
/// 绝不反过来阻塞后台广播或其它连接。
pub const PUBLIC_WS_BROADCAST_CAPACITY: usize = 64;

/// 公开 WS 的 ping 间隔；客户端回 pong 即证明链路可用。
pub const PUBLIC_WS_PING_INTERVAL: Duration = Duration::from_secs(30);

/// 空闲超时：这么久没有收到任何客户端帧（尤其是 pong）就关闭连接并释放名额。
///
/// ping 每 30 秒一次，所以正常客户端最迟 60 秒内一定会回一次 pong；连续两个
/// ping 都没有回应，说明链路已死或客户端不读，继续占着名额没有意义。
pub const PUBLIC_WS_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// 单次 `socket.send` 的写超时。慢客户端不读时 TCP 发送缓冲会填满，
/// `send` 会一直等待；超过这个时间就断开，把 permit 让给别人。
pub const PUBLIC_WS_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// 单条连接的时间参数；生产用默认值，测试注入毫秒级值避免真的等 60 秒。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublicWsTimeouts {
    pub ping: Duration,
    pub idle: Duration,
    pub write: Duration,
}

impl Default for PublicWsTimeouts {
    fn default() -> Self {
        Self {
            ping: PUBLIC_WS_PING_INTERVAL,
            idle: PUBLIC_WS_IDLE_TIMEOUT,
            write: PUBLIC_WS_WRITE_TIMEOUT,
        }
    }
}

/// 实时速率的计算窗口：`0.2s <= elapsed <= 5s`。
pub const RATE_WINDOW_MIN_SECS: f64 = 0.2;
pub const RATE_WINDOW_MAX_SECS: f64 = 5.0;

/// 多久没有新帧就从实时结果里移除（公开页显示离线 / 旧值由 HTTP 兜底）。
pub const RATE_STALE_AFTER: Duration = Duration::from_secs(5);

/// 可见集合缓存时长：`public_visible` / `status` 变化最迟 5 秒生效。
pub const VISIBLE_SET_TTL: Duration = Duration::from_secs(5);

/// 后台每秒聚合一次的节奏。
pub const RATE_TICK: Duration = Duration::from_secs(1);

/// 一次差分得到的速率（字节/秒）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LinkRate {
    pub rx_bps: f64,
    pub tx_bps: f64,
}

/// 公开 WS 里的一台服务器。只含公开 id 与速率，不含地址 / token / 私有 id。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RateRow {
    pub id: String,
    pub rx_bps: f64,
    pub tx_bps: f64,
}

/// 公开 WS 的线消息。`type` 与其它公开接口一样是稳定字符串。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PublicRateEvent {
    /// 首帧全量快照，或每秒的**变化**列表（无变化时不会发送）。
    Rates { at: i64, servers: Vec<RateRow> },
    /// 服务器下线 / 被隐藏 / 速率过期：从客户端列表里移除。
    Removed { ids: Vec<String> },
}

/// `watch` 里保存的当前全量快照，带单调递增的序号。
///
/// 序号用于消除「先订阅、再拿快照」的竞态：客户端只转发序号大于首帧的
/// 广播事件，不会在首帧之后又收到一帧更旧的速率。
#[derive(Debug, Clone, Default)]
pub struct RateSnapshot {
    pub seq: u64,
    pub at: i64,
    pub servers: Vec<RateRow>,
}

/// 广播事件 + 序号（序号不进入 JSON）。
#[derive(Debug, Clone)]
pub struct RateEventEnvelope {
    pub seq: u64,
    pub event: PublicRateEvent,
}

/// 每台服务器上一帧的基线与最近一次算出的速率。
#[derive(Debug, Clone, Copy)]
struct Baseline {
    sample: NetSample,
    /// 收到这一帧的本地时刻；用 `Instant` 而不是 `at` 判断过期，
    /// 不受主控与 Agent 时钟偏差影响。
    received_at: Instant,
}

#[derive(Debug, Clone, Copy)]
struct RateEntry {
    baseline: Baseline,
    rate: Option<LinkRate>,
}

/// 纯内存的每服务器差分器。
#[derive(Debug, Default)]
pub struct RateAggregator {
    entries: Mutex<HashMap<String, RateEntry>>,
}

impl RateAggregator {
    pub fn new() -> Self {
        Self::default()
    }

    /// 收到一帧：计算速率并把它作为下一次的基线。
    ///
    /// 返回 `None` 表示这一次没有可信速率（首帧 / 回退 / 窗口越界），
    /// 调用方不得把它当成 0。
    pub(crate) fn observe_at(
        &self,
        server_id: &str,
        sample: NetSample,
        received_at: Instant,
    ) -> Option<LinkRate> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let rate = entries
            .get(server_id)
            .and_then(|entry| link_rate(entry.baseline.sample, sample));
        entries.insert(
            server_id.to_string(),
            RateEntry {
                baseline: Baseline {
                    sample,
                    received_at,
                },
                rate,
            },
        );
        rate
    }

    /// 当前所有未过期且已有速率的条目。
    ///
    /// 过期条目在读取时顺手删除：没有新帧的服务器不会永久占用内存，也不会
    /// 继续出现在公开 WS 里。`at` 用本地 `Instant` 判断。
    pub(crate) fn rates_at(&self, now: Instant) -> HashMap<String, LinkRate> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.retain(|_, entry| {
            now.checked_duration_since(entry.baseline.received_at)
                .map(|age| age <= RATE_STALE_AFTER)
                .unwrap_or(false)
        });
        entries
            .iter()
            .filter_map(|(id, entry)| entry.rate.map(|rate| (id.clone(), rate)))
            .collect()
    }

    /// 测试 / 运维观测用：当前保存的服务器数量（含首帧尚未算出速率的条目）。
    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

/// 只做纯计算的差分：返回 `None` 的四种情况见模块文档。
///
/// 抽成自由函数是为了单测能固定输入输出，不必构造聚合器。
pub(crate) fn link_rate(previous: NetSample, current: NetSample) -> Option<LinkRate> {
    let elapsed = current.at.saturating_sub(previous.at) as f64;
    if !elapsed_in_window(elapsed) {
        return None;
    }
    // 计数器回退：内核重启 / 网卡重置。本次差值不可信，基线由调用方重置。
    if current.rx_bytes < previous.rx_bytes || current.tx_bytes < previous.tx_bytes {
        return None;
    }
    let seconds = elapsed;
    let rx_bps = (current.rx_bytes - previous.rx_bytes) as f64 / seconds;
    let tx_bps = (current.tx_bytes - previous.tx_bytes) as f64 / seconds;
    // 与落库路径（`domain::telemetry::net_rate`）共用同一个可信上限：
    // 计数器重置成奇怪值时，差值除以 0.2 秒会算出天文数字。公开页宁可
    // 不显示这一帧，也不能画一根 1 Tbps 的假尖峰。
    plausible_link_rate(LinkRate { rx_bps, tx_bps })
}

/// 只保留有限且在 [`MAX_PLAUSIBLE_NET_BPS`] 以内的速率。
fn plausible_link_rate(rate: LinkRate) -> Option<LinkRate> {
    (rate.rx_bps.is_finite()
        && rate.tx_bps.is_finite()
        && rate.rx_bps <= MAX_PLAUSIBLE_NET_BPS
        && rate.tx_bps <= MAX_PLAUSIBLE_NET_BPS
        && rate.rx_bps >= 0.0
        && rate.tx_bps >= 0.0)
        .then_some(rate)
}

/// 计算窗口：闭区间 `0.2s..=5.0s`。NaN / 无穷不算有效。
fn elapsed_in_window(elapsed: f64) -> bool {
    elapsed.is_finite() && (RATE_WINDOW_MIN_SECS..=RATE_WINDOW_MAX_SECS).contains(&elapsed)
}

/// 每 IP 当前连接数：permit 释放时同步减一，0 时删 key，表不会无限增长。
type PerIpCounts = Arc<Mutex<HashMap<ThrottleKey, usize>>>;

#[derive(Debug, Default)]
struct VisibleCache {
    ids: HashSet<String>,
    fetched_at: Option<Instant>,
}

#[derive(Debug, Default)]
struct PublishedState {
    seq: u64,
    rates: BTreeMap<String, LinkRate>,
}

/// 公开实时速率服务：聚合器 + 可见集合缓存 + 广播。
#[derive(Clone)]
pub struct PublicRateService {
    aggregator: Arc<RateAggregator>,
    visible: Arc<Mutex<VisibleCache>>,
    published: Arc<Mutex<PublishedState>>,
    snapshot: watch::Sender<RateSnapshot>,
    events: broadcast::Sender<RateEventEnvelope>,
    connections: Arc<Semaphore>,
    connections_per_ip: PerIpCounts,
    max_connections: usize,
    max_connections_per_ip: usize,
    timeouts: PublicWsTimeouts,
    /// 因写超时被断开的连接数；只用于测试与日志观测。
    write_timeouts: Arc<AtomicU64>,
    /// 串行化「刷新可见集合 + 计算变化 + 更新状态」，避免后台任务与
    /// 新连接的首帧刷新同时跑、产生重复 / 乱序事件。
    refresh: Arc<AsyncMutex<()>>,
}

/// 连接被拒绝时命中的上限，决定 handler 返回哪个错误码 / `params`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicWsLimit {
    /// 全局并发连接已满。
    Global,
    /// 单 IP 并发连接已满。
    PerIp,
}

/// 一条公开 WS 连接占用的名额。Drop 时同时归还全局信号量与每 IP 计数。
///
/// 把它直接交给 `handle`，连接结束（正常关闭 / 空闲超时 / 写超时 / 大帧
/// 被拒）都会在函数返回时释放，不依赖 handler 记得手动清理。
pub struct PublicWsPermit {
    _global: OwnedSemaphorePermit,
    per_ip: Option<(PerIpCounts, ThrottleKey)>,
}

impl Drop for PublicWsPermit {
    fn drop(&mut self) {
        let Some((counts, key)) = self.per_ip.take() else {
            return;
        };
        let mut counts = counts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = counts.get_mut(&key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                counts.remove(&key);
            }
        }
    }
}

impl Default for PublicRateService {
    fn default() -> Self {
        Self::with_limits(PUBLIC_WS_MAX_CONNECTIONS, PUBLIC_WS_MAX_CONNECTIONS_PER_IP)
    }
}

impl PublicRateService {
    /// 全局 + 每 IP 两级连接上限；0 / 非法值兜底成 1，避免服务永久拒绝所有连接。
    pub fn with_limits(max_connections: usize, max_connections_per_ip: usize) -> Self {
        let (snapshot, _) = watch::channel(RateSnapshot::default());
        let (events, _) = broadcast::channel(PUBLIC_WS_BROADCAST_CAPACITY);
        let max_connections = max_connections.max(1);
        let max_connections_per_ip = max_connections_per_ip.max(1);
        Self {
            aggregator: Arc::new(RateAggregator::new()),
            visible: Arc::new(Mutex::new(VisibleCache::default())),
            published: Arc::new(Mutex::new(PublishedState::default())),
            snapshot,
            events,
            connections: Arc::new(Semaphore::new(max_connections)),
            connections_per_ip: Arc::new(Mutex::new(HashMap::new())),
            max_connections,
            max_connections_per_ip,
            timeouts: PublicWsTimeouts::default(),
            write_timeouts: Arc::new(AtomicU64::new(0)),
            refresh: Arc::new(AsyncMutex::new(())),
        }
    }

    /// 测试：把 ping、空闲与写超时压到分钟级以下。
    #[cfg(test)]
    pub fn with_ws_timeouts(mut self, timeouts: PublicWsTimeouts) -> Self {
        self.timeouts = timeouts;
        self
    }

    pub fn ws_timeouts(&self) -> PublicWsTimeouts {
        self.timeouts
    }

    pub fn max_connections(&self) -> usize {
        self.max_connections
    }

    pub fn max_connections_per_ip(&self) -> usize {
        self.max_connections_per_ip
    }

    /// 取一个连接名额；全局或该 IP 超限返回具体的拒绝原因（handler 回 503）。
    ///
    /// 先拿全局名额再记 IP 计数：全局满了直接返回，不会在 IP 表里留下幽灵
    /// 计数。拿不到 IP（生产不会发生）时只受全局上限约束。
    pub fn try_acquire_connection(
        &self,
        ip: Option<ThrottleKey>,
    ) -> Result<PublicWsPermit, PublicWsLimit> {
        let global = self
            .connections
            .clone()
            .try_acquire_owned()
            .map_err(|_| PublicWsLimit::Global)?;
        let per_ip = match ip {
            Some(key) => {
                let mut counts = self
                    .connections_per_ip
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let count = counts.entry(key).or_insert(0);
                if *count >= self.max_connections_per_ip {
                    // `global` 在这里被 drop，名额立即归还。
                    return Err(PublicWsLimit::PerIp);
                }
                *count += 1;
                Some((self.connections_per_ip.clone(), key))
            }
            None => None,
        };
        Ok(PublicWsPermit {
            _global: global,
            per_ip,
        })
    }

    /// 记录一次写超时（慢客户端），供 [`Self::write_timeout_count`] 与日志观测。
    pub(crate) fn note_write_timeout(&self) {
        self.write_timeouts.fetch_add(1, Ordering::Relaxed);
    }

    /// 累计写超时次数；测试用它断言「慢客户端确实是被写超时关闭的」。
    #[cfg(test)]
    pub(crate) fn write_timeout_count(&self) -> u64 {
        self.write_timeouts.load(Ordering::Relaxed)
    }

    /// 当前全局 / 该 IP（已汇总）的连接数；只给测试断言 permit 是否释放。
    #[cfg(test)]
    pub(crate) fn connection_counts(&self) -> (usize, usize) {
        let global = self.max_connections - self.connections.available_permits();
        let per_ip = self
            .connections_per_ip
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .sum();
        (global, per_ip)
    }

    /// 订阅变化事件。
    pub fn subscribe(&self) -> broadcast::Receiver<RateEventEnvelope> {
        self.events.subscribe()
    }

    /// 当前全量快照（含序号）。
    pub fn current_snapshot(&self) -> RateSnapshot {
        self.snapshot.borrow().clone()
    }

    /// Agent 每帧调用。`received_at` 由调用方传入，测试可注入固定时刻。
    pub fn observe_at(&self, server_id: &str, sample: NetSample, received_at: Instant) {
        self.aggregator.observe_at(server_id, sample, received_at);
    }

    /// Agent 每帧调用（生产入口）：收到时刻即当前时刻。
    pub fn observe(&self, server_id: &str, sample: NetSample) {
        self.observe_at(server_id, sample, Instant::now());
    }

    /// 测试：直接注入一条广播事件，验证慢接收者的 `Lagged` 行为。
    #[cfg(test)]
    pub(crate) fn events_for_test(&self, row: RateRow) {
        self.events_for_test_rows(vec![row]);
    }

    /// 测试：注入一条包含多行的广播事件，用来把不读的客户端 TCP 缓冲填满。
    #[cfg(test)]
    pub(crate) fn events_for_test_rows(&self, rows: Vec<RateRow>) {
        let _ = self.events.send(RateEventEnvelope {
            seq: u64::MAX,
            event: PublicRateEvent::Rates {
                at: 0,
                servers: rows,
            },
        });
    }

    /// 主动让可见集合缓存失效（白名单管理动作后调用，让变化更快生效）。
    pub fn invalidate_visible(&self) {
        self.visible
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .fetched_at = None;
    }

    /// 刷新可见集合（缓存 5 秒）。只返回 `public_visible = 1 AND status = 'online'`
    /// 的 id；整页开关关闭时返回空集合。
    async fn visible_ids(&self, state: &AppState, now: Instant) -> HashSet<String> {
        if let Some((fetched_at, ids)) = {
            let cache = self
                .visible
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            cache
                .fetched_at
                .map(|fetched_at| (fetched_at, cache.ids.clone()))
        } {
            if now
                .checked_duration_since(fetched_at)
                .map(|age| age <= VISIBLE_SET_TTL)
                .unwrap_or(false)
            {
                return ids;
            }
        }

        // 整页关闭时没必要暴露速率；默认（没有这个键）与 HTTP 一样视为开启。
        let enabled = match repo::settings::get(&state.db.pool, "public_status_enabled").await {
            Ok(Some(value)) => value != "0",
            Ok(None) => true,
            Err(error) => {
                tracing::warn!(%error, "读取公开页开关失败，实时速率沿用缓存");
                return self.cached_visible_or_empty();
            }
        };
        let ids = if enabled {
            match repo::servers::list_public_online_ids(&state.db.pool).await {
                Ok(ids) => ids.into_iter().collect::<HashSet<_>>(),
                Err(error) => {
                    tracing::warn!(%error, "读取公开实时服务器集合失败，沿用缓存");
                    return self.cached_visible_or_empty();
                }
            }
        } else {
            HashSet::new()
        };

        let mut cache = self
            .visible
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.ids = ids.clone();
        cache.fetched_at = Some(now);
        ids
    }

    fn cached_visible_or_empty(&self) -> HashSet<String> {
        self.visible
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .ids
            .clone()
    }

    /// 公开 WS 的连接首帧：先刷新一次（可见集合有 5 秒缓存），再读全量快照。
    pub async fn initial_snapshot(&self, state: &AppState) -> RateSnapshot {
        if let Err(error) = self.publish_tick(state).await {
            tracing::warn!(%error, "公开实时速率首帧刷新失败，发送现有快照");
        }
        self.current_snapshot()
    }

    /// 生产入口：以当前时刻刷新并广播变化。
    pub async fn publish_tick(&self, state: &AppState) -> anyhow::Result<()> {
        self.publish_tick_at(state, Instant::now()).await
    }

    /// 一秒一次的聚合：刷新可见集合 → 取未过期速率 → 与上次广播比较。
    ///
    /// 无变化时不广播（`changed` 为空），避免空闲时也每秒推一帧。
    /// `now` 可注入，单测用它验证 5 秒过期而不用真的 sleep。
    pub async fn publish_tick_at(&self, state: &AppState, now: Instant) -> anyhow::Result<()> {
        let _refresh = self.refresh.lock().await;
        let visible = self.visible_ids(state, now).await;
        let rates = self.aggregator.rates_at(now);

        let target: BTreeMap<String, LinkRate> = rates
            .into_iter()
            .filter(|(server_id, _)| visible.contains(server_id))
            .collect();

        let (seq, removed, changed) = {
            let mut published = self
                .published
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut removed: Vec<String> = published
                .rates
                .keys()
                .filter(|server_id| !target.contains_key(*server_id))
                .cloned()
                .collect();
            removed.sort_unstable();
            let changed: Vec<RateRow> = target
                .iter()
                .filter(|(server_id, rate)| published.rates.get(*server_id) != Some(*rate))
                .map(|(server_id, rate)| RateRow {
                    id: server_id.clone(),
                    rx_bps: rate.rx_bps,
                    tx_bps: rate.tx_bps,
                })
                .collect();
            published.seq = published.seq.wrapping_add(1);
            published.rates = target.clone();
            (published.seq, removed, changed)
        };

        // 先更新全量快照（新连接的首帧），再发增量事件。两者都带 seq，
        // handler 只用比首帧更新的增量，不会出现「快照之后又收到旧速率」。
        let at = repo::now();
        let servers = target
            .iter()
            .map(|(server_id, rate)| RateRow {
                id: server_id.clone(),
                rx_bps: rate.rx_bps,
                tx_bps: rate.tx_bps,
            })
            .collect::<Vec<_>>();
        // `send_replace` 在没有 receiver 时也会更新值；`send` 会因为当前没有
        // 订阅者而失败，首帧就会一直是默认空快照。
        let _ = self
            .snapshot
            .send_replace(RateSnapshot { seq, at, servers });

        if !removed.is_empty() {
            let _ = self.events.send(RateEventEnvelope {
                seq,
                event: PublicRateEvent::Removed { ids: removed },
            });
        }
        if !changed.is_empty() {
            let _ = self.events.send(RateEventEnvelope {
                seq,
                event: PublicRateEvent::Rates {
                    at,
                    servers: changed,
                },
            });
        }
        Ok(())
    }
}

/// 后台任务：每秒聚合一次。首个 tick 立即执行，启动后很快就有快照。
pub fn spawn(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(RATE_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if let Err(error) = state.public_rates.publish_tick(&state).await {
                tracing::warn!(%error, "公开实时速率聚合失败");
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(at: i64, rx: u64, tx: u64) -> NetSample {
        NetSample {
            at,
            rx_bytes: rx,
            tx_bytes: tx,
        }
    }

    #[test]
    fn first_frame_only_establishes_a_baseline() {
        let aggregator = RateAggregator::new();
        let now = Instant::now();
        assert_eq!(
            aggregator.observe_at("s1", sample(100, 1_000, 2_000), now),
            None
        );
        assert!(
            aggregator.rates_at(now).is_empty(),
            "首帧没有差值，不能编造 0 B/s"
        );
    }

    #[test]
    fn normal_delta_divides_by_elapsed_seconds() {
        let aggregator = RateAggregator::new();
        let now = Instant::now();
        aggregator.observe_at("s1", sample(100, 1_000, 2_000), now);
        let rate = aggregator
            .observe_at("s1", sample(101, 4_000, 3_000), now)
            .expect("1 秒间隔应当算出速率");
        assert_eq!(
            rate,
            LinkRate {
                rx_bps: 3_000.0,
                tx_bps: 1_000.0
            }
        );
    }

    #[test]
    fn counter_rollback_discards_the_delta_and_resets_baseline() {
        assert_eq!(
            link_rate(sample(100, 5_000, 5_000), sample(101, 4_999, 5_000)),
            None,
            "接收计数回退必须丢弃"
        );
        assert_eq!(
            link_rate(sample(100, 5_000, 5_000), sample(101, 5_000, 4_999)),
            None,
            "发送计数回退必须丢弃"
        );

        // 回退那一帧作为新基线；下一帧从新基线继续算，不会一直「无数据」。
        let aggregator = RateAggregator::new();
        let now = Instant::now();
        aggregator.observe_at("s1", sample(100, 5_000, 5_000), now);
        assert_eq!(
            aggregator.observe_at("s1", sample(101, 100, 100), now),
            None
        );
        let recovered = aggregator
            .observe_at("s1", sample(102, 1_100, 1_100), now)
            .expect("回退后应以新基线继续");
        assert_eq!(
            recovered,
            LinkRate {
                rx_bps: 1_000.0,
                tx_bps: 1_000.0
            }
        );
    }

    #[test]
    fn elapsed_outside_the_window_is_discarded() {
        assert!(!elapsed_in_window(0.0));
        assert!(!elapsed_in_window(0.199));
        assert!(elapsed_in_window(0.2));
        assert!(elapsed_in_window(1.0));
        assert!(elapsed_in_window(5.0));
        assert!(!elapsed_in_window(5.001));
        assert!(!elapsed_in_window(f64::NAN));

        assert_eq!(
            link_rate(sample(100, 1_000, 1_000), sample(100, 2_000, 2_000)),
            None,
            "同一秒的重复帧没有分母"
        );
        assert_eq!(
            link_rate(sample(100, 1_000, 1_000), sample(99, 2_000, 2_000)),
            None,
            "时间回拨必须丢弃"
        );
        assert_eq!(
            link_rate(sample(100, 1_000, 1_000), sample(106, 7_000, 7_000)),
            None,
            "超过 5 秒的间隔不叫『实时』"
        );
    }

    #[test]
    fn frames_older_than_five_seconds_are_removed() {
        let aggregator = RateAggregator::new();
        let start = Instant::now();
        aggregator.observe_at("s1", sample(100, 1_000, 1_000), start);
        aggregator.observe_at("s1", sample(101, 2_000, 2_000), start);

        assert_eq!(
            aggregator.rates_at(start + Duration::from_secs(5)),
            HashMap::from([(
                "s1".to_string(),
                LinkRate {
                    rx_bps: 1_000.0,
                    tx_bps: 1_000.0
                }
            )]),
            "恰好 5 秒仍算实时"
        );
        assert!(
            aggregator
                .rates_at(start + Duration::from_secs(5) + Duration::from_millis(1))
                .is_empty(),
            "超过 5 秒必须从实时结果移除"
        );
        assert_eq!(aggregator.len(), 0, "过期条目应顺手清理，避免内存泄漏");
    }

    #[test]
    fn out_of_window_gap_rebases_so_the_next_frame_recovers() {
        let aggregator = RateAggregator::new();
        let now = Instant::now();
        aggregator.observe_at("s1", sample(100, 1_000, 1_000), now);
        // 6 秒空档：这一帧不产生速率，但成为新基线。
        assert_eq!(
            aggregator.observe_at("s1", sample(106, 7_000, 7_000), now),
            None
        );
        let recovered = aggregator
            .observe_at("s1", sample(107, 8_000, 8_500), now)
            .expect("新基线之后应恢复速率");
        assert_eq!(
            recovered,
            LinkRate {
                rx_bps: 1_000.0,
                tx_bps: 1_500.0
            }
        );
    }

    /// 与落库路径共用 1 Tbps 上限：边界值保留，超过即丢弃（不画假尖峰）。
    #[test]
    fn implausible_link_rate_is_discarded() {
        let cap = MAX_PLAUSIBLE_NET_BPS as u64;
        assert_eq!(
            link_rate(sample(100, 0, 0), sample(101, cap, 0)),
            Some(LinkRate {
                rx_bps: MAX_PLAUSIBLE_NET_BPS,
                tx_bps: 0.0
            }),
            "恰好 1 Tbps 仍是合法值"
        );
        assert_eq!(
            link_rate(sample(100, 0, 0), sample(101, cap + 1, 0)),
            None,
            "接收速率超过上限必须丢弃"
        );
        assert_eq!(
            link_rate(sample(100, 0, 0), sample(101, 0, cap + 1)),
            None,
            "发送速率超过上限必须丢弃"
        );

        // 丢弃后基线照常更新：下一帧从异常值继续算，不会永久卡死。
        let aggregator = RateAggregator::new();
        let now = Instant::now();
        aggregator.observe_at("s1", sample(100, 0, 0), now);
        assert_eq!(
            aggregator.observe_at("s1", sample(101, cap + 1, 0), now),
            None
        );
        let recovered = aggregator
            .observe_at("s1", sample(102, cap + 1 + 1_000, 0), now)
            .expect("异常峰值之后应恢复");
        assert_eq!(recovered.rx_bps, 1_000.0);
    }

    /// 全局 / 单 IP 两级 permit：拒绝原因准确，Drop 后两级计数都归还。
    #[test]
    fn connection_permits_enforce_both_limits_and_release() {
        let service = PublicRateService::with_limits(2, 1);
        let first_ip = ThrottleKey::from("203.0.113.1");
        let second_ip = ThrottleKey::from("203.0.113.2");
        let third_ip = ThrottleKey::from("203.0.113.3");

        let first = service
            .try_acquire_connection(Some(first_ip))
            .expect("第一个 IP 的第一个名额");
        assert_eq!(
            service.try_acquire_connection(Some(first_ip)).err(),
            Some(PublicWsLimit::PerIp),
            "同一 IP 的第 2 条必须被单 IP 上限拒绝"
        );
        let second = service
            .try_acquire_connection(Some(second_ip))
            .expect("第二个 IP 的名额");
        assert_eq!(
            service.try_acquire_connection(Some(third_ip)).err(),
            Some(PublicWsLimit::Global),
            "全局已满时必须是 Global，而不是 PerIp"
        );
        assert_eq!(service.connection_counts(), (2, 2));

        drop(first);
        assert_eq!(service.connection_counts(), (1, 1));
        assert!(
            service.try_acquire_connection(Some(first_ip)).is_ok(),
            "释放后该 IP 应能重新连"
        );
        drop(second);
        assert_eq!(service.connection_counts(), (0, 0));
    }

    #[test]
    fn link_rate_never_returns_zero_for_missing_data() {
        // 0 B/s 只可能来自「计数器确实没变」；首帧 / 回退 / 越界都是 None。
        assert_eq!(
            link_rate(sample(100, 1_000, 1_000), sample(101, 1_000, 1_000)),
            Some(LinkRate {
                rx_bps: 0.0,
                tx_bps: 0.0
            })
        );
    }
}
