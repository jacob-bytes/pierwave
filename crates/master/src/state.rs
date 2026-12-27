use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use pierwave_domain::repo::overview::TrafficSnapshot;
use pierwave_domain::Db;
use pierwave_proto::MasterMessage;
use serde_json::Value;
use tokio::sync::{broadcast, watch};

use crate::alerts::Alerts;
use crate::api_token::{ApiTokenRateLimiter, ApiTokenUsage};
use crate::enforcement::Enforcer;
use crate::error::{AppError, AppResult};
use crate::login_audit::LoginAuditDeduper;
use crate::login_watch::LoginWatch;
use crate::public_rates::PublicRateService;
use crate::session_touch::SessionTouch;
use crate::tcping::Registry as TcpingRegistry;
use crate::throttle::{
    sub_read_limit_from_env, IpThrottle, LoginRequestThrottle, LoginThrottle, PublicReadThrottle,
};
use crate::updates::UpdateService;
use crate::write_apply::WriteApplyQueue;

/// 每台服务器一条广播通道；没有 Agent 在线时发送方仍在，消息自然丢弃。
const AGENT_CHANNEL_CAPACITY: usize = 64;

/// 同时持有 `BEGIN IMMEDIATE` 连接数的上限。
///
/// SQLite 只有一条写锁，但一个写事务里还会用连接池做只读校验（查端口、
/// 读旧值）。池上限是 8：8 个并发建链/建转发都先各自占住一条写事务连接，
/// 再向池里要第二条连接做校验时就会互相等满 `acquire_timeout` / `busy_timeout`，
/// 所有请求一起卡约 10 秒。把写事务准入限制在 2，剩下 6 条连接留给校验与
/// 正常读请求，避免池耗尽。
///
/// 不是「最多 2 个写请求」的限流：拿不到名额的请求在信号量上排队，
/// 前一个事务提交后立刻继续。
pub const MAX_CONCURRENT_WRITE_TX: usize = 2;

/// 同时对密码做 Argon2 校验的请求上限。
///
/// 每次登录（含未知用户名的 dummy 校验）会占用约 19 MiB 内存与一个 blocking
/// 线程；不设上限时并发撞库能把内存/线程池打满。上限按进程全局计，拿不到
/// 名额的请求直接 429（可重试），不排队堆积。
pub const MAX_CONCURRENT_LOGIN_VERIFY: usize = 8;

/// 写路径「保存即下发」的默认合并窗口：2.5 秒。
///
/// 连续写入同一台服务器时，窗口内只渲染/下发一次（取最后一次写入后的库状态）；
/// 可用 `PIERWAVE_WRITE_APPLY_DEBOUNCE_MS` 覆盖。手动「应用配置」不受影响。
pub const DEFAULT_WRITE_APPLY_WINDOW: Duration = Duration::from_millis(2500);

/// 订阅凭据重置后的「重新下发」合并窗口：30 秒。
///
/// 多个会员在窗口内各自重置订阅时，同一台服务器只按最新凭据版本下发一次，
/// 避免每次重置都触发一次 xray 重启。单会员的 60 秒重置冷却不受影响。
/// 可用 `PIERWAVE_RESET_APPLY_DEBOUNCE_MS` 覆盖；测试默认关闭以便沿用同步断言。
pub const DEFAULT_RESET_APPLY_WINDOW: Duration = Duration::from_secs(30);

fn reset_apply_window_from_env() -> Duration {
    std::env::var("PIERWAVE_RESET_APPLY_DEBOUNCE_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.min(120_000)))
        .unwrap_or(if cfg!(test) {
            Duration::ZERO
        } else {
            DEFAULT_RESET_APPLY_WINDOW
        })
}

/// 等待 Agent 回 `ApplyResult` 的默认上限。超时只代表「尚未确认」，
/// 写接口返回 `applied=false, apply_pending=true`，不会伪装成功。
pub const DEFAULT_APPLY_ACK_TIMEOUT: Duration = Duration::from_secs(30);

/// 批量 / 全服写路径等待所有服务器确认的总上限。
///
/// 前端写请求约 45 秒超时；全服写路径在 20+ 台服务器且部分迟迟不回 ACK 时，
/// 旧实现（全局并发 4 + 无总上限）会超过前端超时且把已提交的写库报成失败。
/// 超过这个上限仍未完成的服务器先按 `pending=true` 返回，后台任务继续等待
/// ACK 并照常落库 / 重试，前端可轮询服务器应用状态。
pub const DEFAULT_APPLY_BATCH_WAIT: Duration = Duration::from_secs(40);

fn apply_batch_wait_from_env() -> Duration {
    std::env::var("PIERWAVE_APPLY_BATCH_WAIT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.clamp(1_000, 120_000)))
        .unwrap_or(DEFAULT_APPLY_BATCH_WAIT)
}

/// 测试进程默认关闭去抖和等待（专门测试用 `with_write_apply_window` /
/// `with_apply_ack_timeout` 显式打开），避免无关用例都等 2.5 秒 + ACK 超时。
fn write_apply_window_from_env() -> Duration {
    std::env::var("PIERWAVE_WRITE_APPLY_DEBOUNCE_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.min(60_000)))
        .unwrap_or(if cfg!(test) {
            Duration::ZERO
        } else {
            DEFAULT_WRITE_APPLY_WINDOW
        })
}

fn apply_ack_timeout_from_env() -> Duration {
    std::env::var("PIERWAVE_APPLY_ACK_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.min(120_000)))
        .unwrap_or(if cfg!(test) {
            Duration::ZERO
        } else {
            DEFAULT_APPLY_ACK_TIMEOUT
        })
}

/// Agent 对某台服务器某个配置版本的 `ApplyResult` 事件，供写路径等待确认。
#[derive(Debug, Clone)]
pub struct ApplyEvent {
    pub server_id: String,
    pub version: i64,
    /// `ok` / `partial` / `failed`（与 `ApplyStatus::as_str` 一致）。
    pub status: String,
    pub error: Option<String>,
}

/// Agent 发布产物的默认回源地址。
///
/// Agent 自 0.19.0 起在独立仓库发布，主控自己的版本仍走 `pierwave` 仓库
/// （见 `domain::updates::LATEST_RELEASE_URL`）。旧主控可用
/// `PIERWAVE_AGENT_RELEASE_SOURCE` 覆盖。
pub const DEFAULT_RELEASE_SOURCE: &str =
    "https://github.com/jacob-bytes/pierwave-agent/releases/download";

/// 查询 Agent 最新版本的默认 GitHub API 地址。
pub const DEFAULT_LATEST_URL: &str =
    "https://api.github.com/repos/jacob-bytes/pierwave-agent/releases/latest";

/// 异地备份的进程内并发保护与重试参数。
///
/// 锁只保护「同一时刻一次上传」；重试次数固定 3 次（指数退避），退避基数
/// 放在这里是为了让测试能把它压到毫秒级，不依赖真实等待。
#[derive(Clone)]
pub struct RemoteBackupRuntime {
    lock: Arc<AsyncMutex<()>>,
    /// 最近一次已提示过的「已开启但 WebDAV 地址非法」状态（非法 URL 原文）。
    ///
    /// 调度器每 60 秒巡检一次；同一个非法地址只在首次出现时写失败状态并告警，
    /// 后续轮次静默跳过，避免每轮刷 `last_error` / 日志 / 告警。地址变化、
    /// 关闭后重新开启时会重新提示一次。
    invalid_url_reported: Arc<Mutex<Option<String>>>,
    /// 最多尝试次数（含首次）。
    pub max_attempts: usize,
    /// 指数退避基数：base, 2×base, 4×base…
    pub retry_delay: Duration,
}

impl Default for RemoteBackupRuntime {
    fn default() -> Self {
        Self {
            lock: Arc::new(AsyncMutex::new(())),
            invalid_url_reported: Arc::new(Mutex::new(None)),
            max_attempts: 3,
            retry_delay: Duration::from_secs(2),
        }
    }
}

impl RemoteBackupRuntime {
    /// 非阻塞取锁：拿到返回 guard，已有上传在进行时返回 `None`。
    pub fn try_acquire(&self) -> Option<OwnedMutexGuard<()>> {
        self.lock.clone().try_lock_owned().ok()
    }

    /// 这个非法地址是否第一次出现（或与上次提示的地址不同）。
    ///
    /// 返回 `true` 时顺带记为已提示；返回 `false` 表示同一个非法状态已经
    /// 提示过，只需静默跳过。
    pub(crate) fn should_report_invalid_url(&self, url: &str) -> bool {
        let mut reported = self
            .invalid_url_reported
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if reported.as_deref() == Some(url) {
            return false;
        }
        *reported = Some(url.to_string());
        true
    }

    /// 关闭异地备份或地址恢复合法：清掉一次性提示标记，下次非法状态再提示。
    pub(crate) fn clear_invalid_url_report(&self) {
        *self
            .invalid_url_reported
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    /// 测试：把退避压到毫秒级，避免单测真的等 2s + 4s。
    #[cfg(test)]
    pub fn fast_retry(mut self) -> Self {
        self.retry_delay = Duration::from_millis(1);
        self
    }
}

/// 最新版本缓存 5 分钟：前端「留空 = 最新」不应该每次点击都打 GitHub。
const LATEST_VERSION_TTL: Duration = Duration::from_secs(300);

/// 主控缓存/中转 Agent 发布产物所需的配置。
///
/// `cache_dir` 与 `source` 都允许通过环境变量覆盖；`source` 还允许是本地目录，
/// 便于离线镜像与测试（测试里绝不真的打 GitHub）。
#[derive(Clone, Debug)]
pub struct AgentReleaseConfig {
    pub cache_dir: PathBuf,
    /// `https://...` / `http://...` = 回源下载；其它值按本地目录处理。
    pub source: String,
    /// 下发计划里使用的发布目标三元组（决定下载哪个架构的二进制）。
    pub target: String,
    /// 查询最新 Release 的 URL（生产是 GitHub API；测试/离线可指向本地 JSON 文件）。
    pub latest_url: String,
}

pub const DEFAULT_AGENT_TARGET: &str = "x86_64-unknown-linux-musl";

impl AgentReleaseConfig {
    pub fn from_env() -> Self {
        Self {
            cache_dir: env_nonempty("PIERWAVE_AGENT_CACHE")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("data/agent-cache")),
            source: env_nonempty("PIERWAVE_AGENT_RELEASE_SOURCE")
                .unwrap_or_else(|| DEFAULT_RELEASE_SOURCE.to_string()),
            target: env_nonempty("PIERWAVE_AGENT_TARGET")
                .unwrap_or_else(|| DEFAULT_AGENT_TARGET.to_string()),
            latest_url: env_nonempty("PIERWAVE_AGENT_LATEST_URL")
                .unwrap_or_else(|| DEFAULT_LATEST_URL.to_string()),
        }
    }

    /// 本地缓存路径：`{cache_dir}/{version}/{file}`。
    pub fn cache_path(&self, version: &str, file: &str) -> PathBuf {
        self.cache_dir.join(version).join(file)
    }
}

/// 安装专用分发配置：本地目录 + 发布验签公钥。
///
/// 与 [`AgentReleaseConfig`] 分开：升级走 GitHub 回源，安装只认
/// `PIERWAVE_AGENT_DIST` 里**已经签名**的本地产物，绝不回退到明文下载。
/// 测试可以直接替换本结构，注入临时公钥与目录，避免改动进程级环境变量。
#[derive(Clone, Debug)]
pub struct AgentInstallConfig {
    /// `PIERWAVE_AGENT_DIST`；`None` = 未配置安装分发包。
    pub dist_dir: Option<PathBuf>,
    /// Ed25519 公钥（base64）；默认编译期内置，测试可注入临时密钥。
    pub public_key: String,
}

impl AgentInstallConfig {
    pub fn from_env() -> Self {
        Self {
            dist_dir: env_nonempty("PIERWAVE_AGENT_DIST").map(PathBuf::from),
            public_key: pierwave_domain::release::embedded_public_key().to_string(),
        }
    }
}

fn env_nonempty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 「最新版本」的进程内缓存；过期后由下一次请求重新解析。
#[derive(Clone, Default)]
pub struct LatestVersionCache {
    inner: Arc<Mutex<Option<(Instant, String)>>>,
}

impl LatestVersionCache {
    pub fn get(&self) -> Option<String> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .filter(|(at, _)| at.elapsed() < LATEST_VERSION_TTL)
            .map(|(_, version)| version.clone())
    }

    pub fn put(&self, version: &str) {
        *self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some((Instant::now(), version.to_string()));
    }
}

/// 概览「流量快照」的短缓存：默认 12 秒，与前端轮询同一量级。
///
/// 只缓存由 `traffic_daily` / `traffic_node_daily` 派生的部分（趋势、协议、
/// Top 用户/节点/套餐、KPI 流量）；服务器/节点计数、链路健康、24h 可用率
/// 与带实时状态/网速采样的 Top 服务器每次现算，所以新建节点或链路状态变化
/// 不会被缓存拖慢。
///
/// **缓存是 TTL 语义，不做写穿透**：key 只有 `days`，计费入账不会让缓存
/// 失效，最坏情况下概览流量数字比账本晚 12 秒。这样做是为了避免生产里
/// Agent 持续上报（每秒都有 `traffic_daily` 写入）导致缓存永远 miss；
/// 计费与账单始终读原始账本，不受影响。
///
/// `PIERWAVE_OVERVIEW_CACHE_SECS=0` 可关闭缓存（基准脚本用它测冷查询）。
pub const OVERVIEW_TRAFFIC_CACHE_TTL: Duration = Duration::from_secs(12);

#[derive(Debug, Default)]
struct OverviewTrafficStats {
    hits: AtomicU64,
    misses: AtomicU64,
}

/// 概览流量快照的缓存 key。
///
/// 生产 key 是**天数 + 规范化后的服务器筛选**：不带 `server_ids` 与
/// `?server_ids=a,b` 的结果必须分开，否则先请求全量、再筛选时会拿到全站数字。
/// `server_ids = None`（不筛选）与 `Some(vec![])`（筛选到空集）也是不同的 key。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum OverviewTrafficKey {
    Snapshot {
        days: i64,
        /// 已排序、去重的服务器 id；`None` = 不筛选。
        server_ids: Option<Vec<String>>,
    },
    /// 测试专用：复现旧的 `(days, generation)` 策略，用来证明持续写入下
    /// 命中率会接近 0。生产路径不会构造这个 key。
    #[cfg(test)]
    Generation { days: i64, generation: i64 },
}

/// 缓存条目：写入时刻 + 流量快照。
type OverviewTrafficEntry = (Instant, TrafficSnapshot);

/// 缓存条目上限：`server_ids` 的组合可能远多于 `days`。TTL 只有 12 秒，
/// 超过上限时先清过期条目、再淘汰最早写入的那条即可，不需要引入 LRU。
const OVERVIEW_TRAFFIC_MAX_ENTRIES: usize = 64;

/// 概览流量快照缓存，按 `(days, server_ids)` 命中，TTL 12 秒。
///
/// 命中条件必须包含服务器筛选：否则管理员先看全量、再按某台服务器筛选时，
/// 会拿到 12 秒内的全站数字（缓存串数据）。筛选 id 由调用方规范化
/// （排序 + 去重），同一组服务器无论参数顺序都命中同一条缓存。
///
/// 显式的 [`Self::clear`] 只用于管理员动作（恢复备份等）要求立即失效的场景；
/// 常规计费入账**不**清缓存，否则持续上报会让缓存失去意义。
///
/// 放在 `AppState` 里而不是全局静态变量：每个进程/测试实例各自独立，
/// 测试之间不会互相污染。
#[derive(Clone)]
pub struct OverviewTrafficCache {
    inner: Arc<Mutex<HashMap<OverviewTrafficKey, OverviewTrafficEntry>>>,
    ttl: Duration,
    stats: Arc<OverviewTrafficStats>,
}

impl Default for OverviewTrafficCache {
    fn default() -> Self {
        Self::with_ttl(OVERVIEW_TRAFFIC_CACHE_TTL)
    }
}

impl OverviewTrafficCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            ttl,
            stats: Arc::new(OverviewTrafficStats::default()),
        }
    }

    /// 缓存有效期；`0` 表示禁用（不发缓存内容，直接走冷查询）。
    #[cfg(test)]
    pub fn ttl(&self) -> Duration {
        self.ttl
    }

    fn lookup(&self, key: OverviewTrafficKey) -> Option<TrafficSnapshot> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let hit = guard
            .get(&key)
            .filter(|(at, _)| at.elapsed() < self.ttl)
            .map(|(_, snapshot)| snapshot.clone());
        if hit.is_some() {
            self.stats.hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.stats.misses.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    fn store(&self, key: OverviewTrafficKey, snapshot: TrafficSnapshot) {
        if self.ttl.is_zero() {
            return;
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // 筛选组合可能很多：超过上限时先清过期条目，仍超就淘汰最早写入的一条。
        if guard.len() >= OVERVIEW_TRAFFIC_MAX_ENTRIES && !guard.contains_key(&key) {
            guard.retain(|_, (at, _)| at.elapsed() < self.ttl);
            while guard.len() >= OVERVIEW_TRAFFIC_MAX_ENTRIES {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone());
                match oldest {
                    Some(oldest) => {
                        guard.remove(&oldest);
                    }
                    None => break,
                }
            }
        }
        guard.insert(key, (Instant::now(), snapshot));
    }

    /// 命中返回快照；`days` 或服务器筛选不同都是不同的 key。
    pub fn get(&self, days: i64, server_ids: Option<&[String]>) -> Option<TrafficSnapshot> {
        self.lookup(OverviewTrafficKey::Snapshot {
            days,
            server_ids: server_ids.map(<[String]>::to_vec),
        })
    }

    /// 写入快照；同一 `(days, server_ids)` 覆盖旧条目。
    pub fn put(&self, days: i64, server_ids: Option<&[String]>, snapshot: TrafficSnapshot) {
        self.store(
            OverviewTrafficKey::Snapshot {
                days,
                server_ids: server_ids.map(<[String]>::to_vec),
            },
            snapshot,
        );
    }

    /// 测试专用：复现旧的 `(days, generation)` key，用来证明持续写入下
    /// 命中率会接近 0。生产路径不会调用。
    #[cfg(test)]
    pub(crate) fn get_generation_keyed(
        &self,
        days: i64,
        generation: i64,
    ) -> Option<TrafficSnapshot> {
        self.lookup(OverviewTrafficKey::Generation { days, generation })
    }

    /// 测试专用：与 [`Self::get_generation_keyed`] 配对。
    #[cfg(test)]
    pub(crate) fn put_generation_keyed(
        &self,
        days: i64,
        generation: i64,
        snapshot: TrafficSnapshot,
    ) {
        self.store(
            OverviewTrafficKey::Generation { days, generation },
            snapshot,
        );
    }

    /// 立刻失效：只给管理员动作（例如恢复备份）用，常规流量写入不要调用。
    pub fn clear(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    /// (hits, misses)；只给测试断言用。
    #[cfg(test)]
    pub(crate) fn stats(&self) -> (u64, u64) {
        (
            self.stats.hits.load(Ordering::Relaxed),
            self.stats.misses.load(Ordering::Relaxed),
        )
    }
}

/// `PIERWAVE_OVERVIEW_CACHE_SECS`：缺省用 [`OVERVIEW_TRAFFIC_CACHE_TTL`]，
/// 显式 `0` 关闭缓存。非法值忽略，避免拼错环境变量把线上缓存意外关掉。
fn overview_cache_ttl_from_env() -> Duration {
    std::env::var("PIERWAVE_OVERVIEW_CACHE_SECS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(OVERVIEW_TRAFFIC_CACHE_TTL)
}

/// 管理员「服务器态势」快照的短缓存：30 秒。
///
/// 采样本身 1 分钟才写一行，30 秒缓存不会让页面明显滞后，却能把「多个管理员
/// 同时刷新」从 N 次 7 天窗口聚合压成 1 次。key 是
/// `(hours, bucket, summary_only, (命中的 id, 未知的 id))`：不同窗口 / 桶宽 /
/// 是否只要汇总 / 筛选集合的结果不能互相复用。`summary_only` 必须进 key：
/// 同一个筛选集合的「全量桶」与「只要 24h 汇总」是两份完全不同的 body。
///
/// 命中的与未知的分开存（见 [`ScopeCacheKey`]）：`warnings.unknown_ids` 与
/// `scope` 一起缓存在 body 里，合并成一个集合会让「X 未知」与「X 存在」共用
/// 同一个 key，在 X 出现后继续返回旧响应。
/// `None`（不筛选）与 `Some(([], []))`（筛选到空集）是不同 key。
///
/// **不做写穿透**：新采样最多晚 30 秒出现在响应里；`generated_at` 也随快照
/// 一起缓存（同一份数据的时间戳必须一致）。轮询频率远高于 30 秒时命中率接近 1。
pub const SERVER_HEALTH_CACHE_TTL: Duration = Duration::from_secs(30);

/// 筛选组合可能很多：条目上限与概览缓存一致，超过时先清过期、再淘汰最早写入。
const SERVER_HEALTH_CACHE_MAX_ENTRIES: usize = 64;

/// 服务器筛选的缓存 key：`(命中的 id, 未知的 id)`，两组都已排序去重。
///
/// 必须分成两组而不是合并成一个集合：同一个 id 从「未知」变成「存在」时，
/// 合并后的集合完全相同，缓存会返回旧响应（`scope` 里没有它、`warnings`
/// 里却还挂着「未知」）。`None`（不筛选）与 `Some(([], []))`（筛选到空集）
/// 也是不同 key。
pub type ScopeCacheKey = (Vec<String>, Vec<String>);

type ServerHealthKey = (i64, i64, bool, Option<ScopeCacheKey>);
type ServerHealthEntry = (Instant, Value);

#[derive(Debug, Default)]
struct ServerHealthStats {
    hits: AtomicU64,
    misses: AtomicU64,
}

/// `GET /api/v1/overview/server-health` 的 30 秒结果缓存。
///
/// 放在 `AppState` 里而不是全局静态变量：每个进程/测试实例各自独立。
#[derive(Clone)]
pub struct ServerHealthCache {
    inner: Arc<Mutex<HashMap<ServerHealthKey, ServerHealthEntry>>>,
    ttl: Duration,
    stats: Arc<ServerHealthStats>,
}

impl Default for ServerHealthCache {
    fn default() -> Self {
        Self::with_ttl(SERVER_HEALTH_CACHE_TTL)
    }
}

impl ServerHealthCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            ttl,
            stats: Arc::new(ServerHealthStats::default()),
        }
    }

    /// 命中返回整份响应；`hours` / `bucket` / `summary_only` / 筛选 key 任一
    /// 不同都是不同的 key。`None` = 不筛选，`Some(([], []))` = 筛选到空集。
    pub fn get(
        &self,
        hours: i64,
        bucket: i64,
        summary_only: bool,
        scope: Option<&ScopeCacheKey>,
    ) -> Option<Value> {
        let key = (hours, bucket, summary_only, scope.cloned());
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let hit = guard
            .get(&key)
            .filter(|(at, _)| self.ttl > Duration::ZERO && at.elapsed() < self.ttl)
            .map(|(_, value)| value.clone());
        if hit.is_some() {
            self.stats.hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.stats.misses.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    /// 写入整份响应；同一 key 覆盖旧条目。
    ///
    /// 筛选组合可能很多（每台服务器一种），超过上限时先清过期条目，仍超就
    /// 淘汰最早写入的一条：30 秒 TTL 下不值得引入 LRU。
    pub fn put(
        &self,
        hours: i64,
        bucket: i64,
        summary_only: bool,
        scope: Option<&ScopeCacheKey>,
        value: Value,
    ) {
        if self.ttl.is_zero() {
            return;
        }
        let key = (hours, bucket, summary_only, scope.cloned());
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= SERVER_HEALTH_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
            guard.retain(|_, (at, _)| at.elapsed() < self.ttl);
            while guard.len() >= SERVER_HEALTH_CACHE_MAX_ENTRIES {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone());
                match oldest {
                    Some(oldest) => {
                        guard.remove(&oldest);
                    }
                    None => break,
                }
            }
        }
        guard.insert(key, (Instant::now(), value));
    }

    /// 立刻失效：只给管理员动作（恢复备份等）用，采样写入不要调用。
    pub fn clear(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    /// (hits, misses)；只给测试断言用。
    #[cfg(test)]
    pub(crate) fn stats(&self) -> (u64, u64) {
        (
            self.stats.hits.load(Ordering::Relaxed),
            self.stats.misses.load(Ordering::Relaxed),
        )
    }
}

/// 管理员「链路时延」聚合的 30 秒缓存。
///
/// 与 [`ServerHealthCache`] 同一策略：聚合结果整份缓存，key 是
/// `(hours, bucket, 规范化后的请求 server_ids)`。链路样本 15 秒一条、桶宽
/// 至少 5 分钟，30 秒陈旧不会让页面明显滞后，却能把多个管理员的重复刷新
/// 压成一次跨链聚合。
///
/// key 里的筛选部分是 `(命中的 id, 未知的 id)`两组（见 [`ScopeCacheKey`]）：
/// `scope` 与 `warnings.unknown_ids` 和 body 一起缓存，必须能区分「X 存在」
/// 与「X 未知」，否则 X 出现后仍会返回旧响应。`None`（不筛选）与
/// `Some(([], []))`（筛选到空集）是不同 key。
pub const CHAIN_HEALTH_CACHE_TTL: Duration = Duration::from_secs(30);

const CHAIN_HEALTH_CACHE_MAX_ENTRIES: usize = 64;

type ChainHealthKey = (i64, i64, Option<ScopeCacheKey>);
type ChainHealthEntry = (Instant, Value);

#[derive(Debug, Default)]
struct ChainHealthStats {
    hits: AtomicU64,
    misses: AtomicU64,
}

/// `GET /api/v1/overview/chain-health` 的 30 秒结果缓存。
#[derive(Clone)]
pub struct ChainHealthCache {
    inner: Arc<Mutex<HashMap<ChainHealthKey, ChainHealthEntry>>>,
    ttl: Duration,
    stats: Arc<ChainHealthStats>,
}

impl Default for ChainHealthCache {
    fn default() -> Self {
        Self::with_ttl(CHAIN_HEALTH_CACHE_TTL)
    }
}

impl ChainHealthCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            ttl,
            stats: Arc::new(ChainHealthStats::default()),
        }
    }

    /// 命中返回整份响应；任一 key 维度不同都必须 miss。
    pub fn get(&self, hours: i64, bucket: i64, scope: Option<&ScopeCacheKey>) -> Option<Value> {
        let key = (hours, bucket, scope.cloned());
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let hit = guard
            .get(&key)
            .filter(|(at, _)| self.ttl > Duration::ZERO && at.elapsed() < self.ttl)
            .map(|(_, value)| value.clone());
        if hit.is_some() {
            self.stats.hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.stats.misses.fetch_add(1, Ordering::Relaxed);
        }
        hit
    }

    /// 服务器状态 / 链拓扑 / 探测数据变化后丢弃缓存，避免列表、详情与
    /// 总览在 30 秒 TTL 内继续看到旧的 status.kind。
    pub fn invalidate(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    pub fn put(&self, hours: i64, bucket: i64, scope: Option<&ScopeCacheKey>, value: Value) {
        if self.ttl.is_zero() {
            return;
        }
        let key = (hours, bucket, scope.cloned());
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= CHAIN_HEALTH_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
            guard.retain(|_, (at, _)| at.elapsed() < self.ttl);
            while guard.len() >= CHAIN_HEALTH_CACHE_MAX_ENTRIES {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone());
                match oldest {
                    Some(oldest) => {
                        guard.remove(&oldest);
                    }
                    None => break,
                }
            }
        }
        guard.insert(key, (Instant::now(), value));
    }

    #[cfg(test)]
    pub(crate) fn stats(&self) -> (u64, u64) {
        (
            self.stats.hits.load(Ordering::Relaxed),
            self.stats.misses.load(Ordering::Relaxed),
        )
    }
}

/// 「转发链模板」洞察的 30 秒缓存。
///
/// 列表与详情共用一份缓存，key = `(template_id, hours)`：列表的
/// `template_id` 是 `None`、`hours` 固定 0；详情是 `Some(id)` + 24/168。
/// 链模板与链的写入频率很低，30 秒陈旧可以接受；两条 SQL 聚合（拓扑 +
/// 当前窗口样本）在刷新高峰时被压成一次。
pub const CHAIN_TEMPLATE_INSIGHT_CACHE_TTL: Duration = Duration::from_secs(30);

const CHAIN_TEMPLATE_INSIGHT_CACHE_MAX_ENTRIES: usize = 64;

type ChainTemplateInsightKey = (Option<String>, i64);
type ChainTemplateInsightEntry = (Instant, Value);

/// `GET /api/v1/overview/chain-templates[/{id}]` 的 30 秒结果缓存。
#[derive(Clone)]
pub struct ChainTemplateInsightCache {
    inner: Arc<Mutex<HashMap<ChainTemplateInsightKey, ChainTemplateInsightEntry>>>,
    ttl: Duration,
}

impl Default for ChainTemplateInsightCache {
    fn default() -> Self {
        Self::with_ttl(CHAIN_TEMPLATE_INSIGHT_CACHE_TTL)
    }
}

impl ChainTemplateInsightCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            ttl,
        }
    }

    /// 命中返回整份响应；`id` / `hours` 任一不同都必须 miss。
    pub fn get(&self, id: Option<&str>, hours: i64) -> Option<Value> {
        let key = (id.map(str::to_string), hours);
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&key)
            .filter(|(at, _)| self.ttl > Duration::ZERO && at.elapsed() < self.ttl)
            .map(|(_, value)| value.clone())
    }

    pub fn put(&self, id: Option<&str>, hours: i64, value: Value) {
        if self.ttl.is_zero() {
            return;
        }
        let key = (id.map(str::to_string), hours);
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= CHAIN_TEMPLATE_INSIGHT_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
            guard.retain(|_, (at, _)| at.elapsed() < self.ttl);
            while guard.len() >= CHAIN_TEMPLATE_INSIGHT_CACHE_MAX_ENTRIES {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone());
                match oldest {
                    Some(oldest) => {
                        guard.remove(&oldest);
                    }
                    None => break,
                }
            }
        }
        guard.insert(key, (Instant::now(), value));
    }
}

/// 导出 / 异地备份的数据库大小上限默认值：**2 GiB**。
///
/// 旧默认值 512 MB 对「200 台服务器 / 约 918 MB」的库直接不可用——导出与
/// 异地备份都会在写快照之前被拦下。2 GiB 覆盖这个量级，同时仍保留上限，
/// 避免误把几百 GB 的库拖进 `VACUUM INTO` 把磁盘写满。
///
/// 可用 `PIERWAVE_BACKUP_MAX_BYTES`（字节）或历史变量
/// `PIERWAVE_MAX_BACKUP_MB`（MB）调整；字节变量优先。非法值（`0` / 非数字）
/// 会打一条 warn 并回落到下一个可用值，避免一个笔误让所有备份静默失败。
pub const DEFAULT_MAX_BACKUP_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 环境变量解析的纯函数版本：便于单测覆盖优先级 / 非法值，不污染进程环境。
fn max_backup_bytes_from_values(bytes: Option<&str>, mb: Option<&str>) -> u64 {
    if let Some(raw) = bytes {
        if let Some(parsed) = raw.trim().parse::<u64>().ok().filter(|value| *value > 0) {
            return parsed;
        }
    }
    if let Some(raw) = mb {
        if let Some(parsed) = raw.trim().parse::<u64>().ok().filter(|value| *value > 0) {
            return parsed.saturating_mul(1024 * 1024);
        }
    }
    DEFAULT_MAX_BACKUP_BYTES
}

pub(crate) fn max_backup_bytes_from_env() -> u64 {
    let bytes = std::env::var("PIERWAVE_BACKUP_MAX_BYTES").ok();
    let mb = std::env::var("PIERWAVE_MAX_BACKUP_MB").ok();
    if let Some(raw) = bytes.as_deref() {
        if raw
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .is_none()
        {
            tracing::warn!(
                value = raw,
                "PIERWAVE_BACKUP_MAX_BYTES 不是正整数，已忽略 / invalid PIERWAVE_BACKUP_MAX_BYTES, ignoring"
            );
        }
    }
    if let Some(raw) = mb.as_deref() {
        if raw
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .is_none()
        {
            tracing::warn!(
                value = raw,
                "PIERWAVE_MAX_BACKUP_MB 不是正整数，已忽略 / invalid PIERWAVE_MAX_BACKUP_MB, ignoring"
            );
        }
    }
    max_backup_bytes_from_values(bytes.as_deref(), mb.as_deref())
}

/// 设置快照缓存：公开状态页每个请求都要读设置，批量读取已经把 36 条单键
/// 查询压成 1 条，但匿名请求量大时仍没必要每个都打一次库。
///
/// TTL 只有 5 秒：管理员保存设置会立即 [`SettingsCache::invalidate`]，5 秒
/// 只用于兜住绕过设置 PATCH 的后台写入（例如主控国家自动探测）。缓存的是
/// 解密后的 [`crate::routes::settings::Settings`]（含秘密明文），与原来
/// 单次请求里的生命周期相比只多驻留几秒，不落盘、不写日志。
pub const SETTINGS_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Default)]
struct SettingsCacheState {
    entry: Option<(Instant, crate::routes::settings::Settings)>,
    /// 缓存代次：`invalidate` 递增；加载开始前记下代次，写缓存前比对。
    /// 期间发生过保存 / 失效就丢弃这次加载结果，避免旧快照回填把刚保存的
    /// 设置回退数秒（公开状态 / 登录限流 / 备份开关 / PATCH 响应）。
    generation: u64,
}

#[derive(Clone)]
pub struct SettingsCache {
    inner: Arc<Mutex<SettingsCacheState>>,
    ttl: Duration,
    /// 实际打库构造并写入缓存的次数；测试用它断言 36 次单键查询已经消失。
    builds: Arc<AtomicU64>,
}

impl Default for SettingsCache {
    fn default() -> Self {
        // 单元测试里很多用例直接 `repo::settings::set` 改库再打接口；
        // 生产 TTL 会让它们在 5 秒内读到旧值。测试构建默认不缓存，
        // 需要验证缓存语义的用例显式用 `with_ttl`。
        #[cfg(test)]
        {
            Self::with_ttl(Duration::ZERO)
        }
        #[cfg(not(test))]
        {
            Self::with_ttl(SETTINGS_CACHE_TTL)
        }
    }
}

impl SettingsCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SettingsCacheState::default())),
            ttl,
            builds: Arc::new(AtomicU64::new(0)),
        }
    }

    fn get(&self) -> Option<crate::routes::settings::Settings> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry
            .as_ref()
            .filter(|(at, _)| at.elapsed() < self.ttl)
            .map(|(_, settings)| settings.clone())
    }

    fn generation(&self) -> u64 {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .generation
    }

    /// 只有代次未变时才写缓存并计数；返回是否写入。
    fn put_if_generation(
        &self,
        generation: u64,
        settings: crate::routes::settings::Settings,
    ) -> bool {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.generation != generation {
            return false;
        }
        guard.entry = Some((Instant::now(), settings));
        self.builds.fetch_add(1, Ordering::Relaxed);
        true
    }

    /// 设置保存后调用：下一请求必须看到新值。
    ///
    /// 清空与递增代次在同一把锁里完成：正在加载旧值的请求要么在失效前写入
    /// （随后被这里清掉），要么在之后发现代次变化而放弃写入——旧快照不会在
    /// 失效之后回填。
    pub fn invalidate(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entry = None;
        guard.generation = guard.generation.wrapping_add(1);
    }

    /// 命中直接返回；未命中只执行一次批量读取（一次 `settings` 全表扫描 +
    /// 每个秘密解密一次）。并发未命中可能各读一次，设置读取很轻，不为它引入
    /// 单飞锁；保存后的失效语义由代次保护保证。
    pub async fn get_or_load(&self, db: &Db) -> crate::routes::settings::Settings {
        self.get_or_load_with(|| crate::routes::settings::load(db))
            .await
    }

    /// 可注入加载器的版本（测试用可控延迟复现「加载中途保存设置」的竞争）。
    async fn get_or_load_with<F, Fut>(&self, load: F) -> crate::routes::settings::Settings
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = crate::routes::settings::Settings>,
    {
        if let Some(settings) = self.get() {
            return settings;
        }
        // 加载开始前记下代次：期间发生过 invalidate，结果就不能回填缓存。
        let generation = self.generation();
        let settings = load().await;
        if !self.put_if_generation(generation, settings.clone()) {
            tracing::debug!("设置缓存加载期间被失效，丢弃本次旧快照不回填");
        }
        settings
    }

    /// 后台任务版本：与设置读取的后台契约一致（任一秘密解不开就返回
    /// `SecretError`，只含键名、不含值），并命中同一份缓存，避免每次后台
    /// tick 都重读设置表、重解密全部秘密。
    pub async fn get_or_load_for_background(
        &self,
        db: &Db,
    ) -> Result<crate::routes::settings::Settings, crate::routes::settings::SecretError> {
        let settings = self.get_or_load(db).await;
        match settings.secret_error.clone() {
            Some(message) => Err(crate::routes::settings::SecretError {
                message,
                keys: settings.secret_broken_keys.clone(),
            }),
            None => Ok(settings),
        }
    }

    #[cfg(test)]
    pub fn builds(&self) -> u64 {
        self.builds.load(Ordering::Relaxed)
    }
}

/// 公开状态页的结果缓存：30 秒内重复请求直接复用，避免每次打库扫采样表。
///
/// 放在 `AppState` 里而不是全局静态变量：每个进程/测试实例各自独立，
/// 测试之间不会互相污染。
pub const PUBLIC_STATUS_CACHE_TTL: Duration = Duration::from_secs(30);

/// 一次聚合的完整结果：列表响应 + 每台服务器的 24h 趋势。
///
/// 列表接口不再返回 `series_24h`（1000 台时它接近列表体积的一半），趋势挪到
/// `GET /api/v1/public/status/{id}`。两者必须是**同一次聚合**的产物：分开缓存
/// 会让详情看到比列表更旧/更新的数据，所以放在一个快照里一起写、一起失效。
#[derive(Clone, Default)]
pub struct PublicStatusSnapshot {
    /// `GET /api/v1/public/status` 的完整响应（不含 `series_24h`），仅供详情
    /// 接口按 id 查单台服务器；列表热请求不再读它、更不会重新序列化。
    pub list: Value,
    /// 列表响应的**预序列化字节**：聚合时序列化一次，30 秒缓存期内所有热
    /// 请求直接复用；`Bytes` 克隆只增加引用计数，不复制 payload。
    pub list_bytes: axum::body::Bytes,
    /// 列表响应的强 ETag：对 `list_bytes` 算一次，30 秒缓存期内复用。
    pub etag: String,
    /// `server_id` → 序列化后的 `series_24h`；只含公开可见的服务器。
    pub series: HashMap<String, Value>,
}

/// 公开状态页快照的等待上限：重建期间的并发请求最多等这么久。
///
/// 1000 台冷缓存重建约 500ms，5 秒足够覆盖慢盘 / 慢查询；超过后返回 503
/// 而不是让请求无限排队。**不让等待者自己再算一遍**：那正是缓存击穿
/// （30 秒过期瞬间 N 个并发请求各扫一遍采样表）本身。
pub const PUBLIC_STATUS_REBUILD_WAIT: Duration = Duration::from_secs(5);

/// 公开状态页快照的单飞计数器；只用于日志与测试，不接 Prometheus。
#[derive(Debug, Default)]
struct PublicStatusStats {
    /// 真正执行了聚合的次数。
    rebuilds: AtomicU64,
    /// 等到锁之后发现别人已经建好、直接复用结果的次数。
    waited_hits: AtomicU64,
    /// 等锁超过 [`PUBLIC_STATUS_REBUILD_WAIT`] 而返回 503 的次数。
    wait_timeouts: AtomicU64,
    /// 聚合失败（错误不缓存，下一次请求会重新尝试）的次数。
    failures: AtomicU64,
}

#[derive(Clone)]
pub struct PublicStatusCache {
    inner: Arc<Mutex<Option<(Instant, PublicStatusSnapshot)>>>,
    /// 单飞锁：同一时刻只允许一个请求重建快照，其余等待并复用同一结果。
    ///
    /// 必须是 **tokio 的异步锁**：`std::sync::MutexGuard` 不是 `Send`，跨
    /// `.await` 持有会让 handler 编不过，拿它硬锁还会把整个 runtime 卡住。
    /// 计数器锁 `inner` 只在 `get` / `put` 里短暂持有，绝不跨越 `.await`。
    rebuild: Arc<AsyncMutex<()>>,
    /// 等待重建的上限，测试里可以缩短（见 [`Self::with_wait`]）。
    wait: Duration,
    stats: Arc<PublicStatusStats>,
    /// 缓存代际：`clear()` 递增。重建开始前记下代际，写缓存前比对；
    /// 期间发生过 clear 就丢弃这次结果，避免旧快照回填。
    generation: Arc<AtomicU64>,
}

impl Default for PublicStatusCache {
    fn default() -> Self {
        Self::with_wait(PUBLIC_STATUS_REBUILD_WAIT)
    }
}

impl PublicStatusCache {
    /// 指定等待上限；测试用它把 5 秒压到毫秒级。
    pub fn with_wait(wait: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
            rebuild: Arc::new(AsyncMutex::new(())),
            wait,
            stats: Arc::new(PublicStatusStats::default()),
            generation: Arc::new(AtomicU64::new(0)),
        }
    }

    fn get(&self) -> Option<PublicStatusSnapshot> {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .filter(|(at, _)| at.elapsed() < PUBLIC_STATUS_CACHE_TTL)
            .map(|(_, snapshot)| snapshot.clone())
    }

    /// 测试用：看一眼当前缓存里的快照，验证热请求复用的是预序列化字节。
    #[cfg(test)]
    pub(crate) fn peek(&self) -> Option<PublicStatusSnapshot> {
        self.get()
    }

    /// 只有代际未变时才写缓存；返回是否写入。
    fn put_if_generation(&self, generation: u64, snapshot: PublicStatusSnapshot) -> bool {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.generation.load(Ordering::SeqCst) != generation {
            return false;
        }
        *guard = Some((Instant::now(), snapshot));
        true
    }

    /// 缓存命中直接返回；未命中时**单飞**重建：只有一个请求真正执行
    /// `build`，其余请求等它把结果写进缓存后直接复用。
    ///
    /// 失败语义：
    /// * 聚合失败 → 错误原样返回给 leader，**不写缓存**，因此下一次请求
    ///   会重新尝试，不会被一次失败卡住 30 秒；
    /// * 等待锁超过 [`Self::wait`] → 返回 503
    ///   `public_status.overloaded`，不各自重算（避免等待者把数据库打穿）；
    /// * leader 失败时锁随 guard 一起释放，排队的等待者中最早的那个会接手
    ///   重建，不会永久卡住。
    pub async fn get_or_build<F, Fut>(&self, build: F) -> AppResult<PublicStatusSnapshot>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = AppResult<PublicStatusSnapshot>>,
    {
        if let Some(snapshot) = self.get() {
            return Ok(snapshot);
        }

        let guard = match tokio::time::timeout(self.wait, self.rebuild.clone().lock_owned()).await {
            Ok(guard) => guard,
            Err(_) => {
                let timeouts = self.stats.wait_timeouts.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::warn!(
                    wait_ms = self.wait.as_millis() as u64,
                    timeouts,
                    "等待公开状态页快照重建超时，返回 503"
                );
                return Err(AppError::service_unavailable(
                    "public_status.overloaded",
                    Some(serde_json::json!({ "retry_after_secs": 1 })),
                    "公开状态页正在重建快照，请稍后重试 / The public status snapshot is being rebuilt, please retry shortly",
                ));
            }
        };

        // 拿到锁后再看一眼：前一位持有者可能刚好建好并写入缓存，
        // 这时直接复用，不再跑第二遍聚合。
        if let Some(snapshot) = self.get() {
            let waited_hits = self.stats.waited_hits.fetch_add(1, Ordering::Relaxed) + 1;
            tracing::debug!(waited_hits, "公开状态页快照等待命中，复用 leader 的结果");
            drop(guard);
            return Ok(snapshot);
        }

        // 聚合开始前记下代际：期间管理员 clear 过，结果就不能回填缓存。
        let generation = self.generation.load(Ordering::SeqCst);
        let started = Instant::now();
        match build().await {
            Ok(snapshot) => {
                let cached = self.put_if_generation(generation, snapshot.clone());
                if !cached {
                    tracing::info!("公开状态页快照重建期间缓存被清空，丢弃本次结果不回填");
                }
                let rebuilds = self.stats.rebuilds.fetch_add(1, Ordering::Relaxed) + 1;
                let waited_hits = self.stats.waited_hits.load(Ordering::Relaxed);
                tracing::info!(
                    rebuilds,
                    waited_hits,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "公开状态页快照已重建 / public status snapshot rebuilt"
                );
                drop(guard);
                Ok(snapshot)
            }
            Err(error) => {
                let failures = self.stats.failures.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::warn!(
                    failures,
                    error = %error,
                    "公开状态页快照重建失败（不缓存错误，下一次请求会重试）"
                );
                // guard 在这里释放，排队的等待者可以接手重建。
                drop(guard);
                Err(error)
            }
        }
    }

    /// 立刻失效缓存：公开页的开关 / 白名单 / 费用可见性变化后必须马上生效。
    ///
    /// 递增代际与清空在同一个锁里完成：重建中的 leader 要么在 clear 之前写入
    /// （随后被这里清掉），要么在之后发现代际变化而放弃写入。
    pub fn clear(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.generation.fetch_add(1, Ordering::SeqCst);
        *guard = None;
    }

    /// (rebuilds, waited_hits, wait_timeouts, failures)；只给测试断言用。
    #[cfg(test)]
    pub(crate) fn stats(&self) -> (u64, u64, u64, u64) {
        (
            self.stats.rebuilds.load(Ordering::Relaxed),
            self.stats.waited_hits.load(Ordering::Relaxed),
            self.stats.wait_timeouts.load(Ordering::Relaxed),
            self.stats.failures.load(Ordering::Relaxed),
        )
    }
}

/// Hello 里的可选 Agent 实例身份（协议 38）。
///
/// 两个字段都是可选的：旧 Agent 不带任何身份，`is_complete()` 为 false，
/// 主控继续按 legacy 的 hostname-only 规则处理。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentHelloIdentity {
    /// 持久化 UUID（`state_dir/instance-id`），同一安装重启不变。
    pub instance_id: Option<String>,
    /// 当前进程启动 UUID，每次进程启动变化。
    pub boot_id: Option<String>,
}

impl AgentHelloIdentity {
    /// 归一化 Hello 字段：首尾空白去掉，空串按「缺字段」处理（legacy）。
    pub fn new(instance_id: Option<String>, boot_id: Option<String>) -> Self {
        fn normalize(value: Option<String>) -> Option<String> {
            value
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        }
        Self {
            instance_id: normalize(instance_id),
            boot_id: normalize(boot_id),
        }
    }

    /// 两个字段都齐全才算可比较的实例身份。
    ///
    /// 缺任一字段都走 legacy 路径（只比较 hostname），避免旧 Agent 或
    /// 半升级报文被误升级为严格的拒绝。
    pub fn is_complete(&self) -> bool {
        self.instance_id.is_some() && self.boot_id.is_some()
    }

    /// 是否同一个持久实例的同一个进程。
    fn same_instance_process(&self, other: &Self) -> bool {
        self.is_complete()
            && other.is_complete()
            && self.instance_id == other.instance_id
            && self.boot_id == other.boot_id
    }
}

/// 日志 / 测试用的当前连接身份摘要。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentConnectionInfo {
    pub hostname: Option<String>,
    pub instance_id: Option<String>,
    pub boot_id: Option<String>,
}

/// 拒绝新连接的原因（调用方据此记录日志并用 1008 关闭）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentRejectReason {
    /// 同一 hostname、身份不同，旧连接在探测窗口内仍有活动（心跳）。
    InstanceActive,
    /// hostname 不同；沿用原来的立即拒绝。
    OtherHost,
    /// 新连接是缺身份的旧 Agent，但当前已有活跃连接：默认禁止 hostname-only
    /// 顶替（只能等旧连接过期/断开后接管，或显式回退开关）。
    LegacyTakeoverBlocked,
}

/// 带身份握手的准入结果。
pub enum AgentSubscribeOutcome {
    Accepted {
        subscription: AgentSubscription,
        /// 被这次连接顶替的旧连接；`None` 表示之前没有登记。
        replaced: Option<AgentConnectionInfo>,
    },
    Rejected {
        reason: AgentRejectReason,
        current: AgentConnectionInfo,
    },
}

/// 等待旧连接响应 Ping 时捕获的待探测登记。
struct AgentProbeTarget {
    sender: broadcast::Sender<MasterMessage>,
    activity: Arc<AtomicU64>,
    base: u64,
    current: AgentConnectionInfo,
}

/// 同主机重复实例探活：Ping 后最多等 `probe_timeout`；期间旧连接每收到
/// 一条 AgentMessage（包括 Ping 触发的心跳）就递增活动计数。
///
/// 返回 true 表示旧连接仍活着，应拒绝新连接；false 表示可以接管。
async fn probe_old_connection(target: &AgentProbeTarget, probe_timeout: Duration) -> bool {
    let _ = target.sender.send(MasterMessage::Ping);
    let deadline = tokio::time::Instant::now() + probe_timeout;
    loop {
        if target.activity.load(Ordering::Acquire) != target.base {
            return true;
        }
        // 旧连接已经没有任何订阅者，活动通道关闭：按 dead 处理，允许替换。
        if target.sender.receiver_count() == 0 {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        let sleep_for = (deadline - now).min(Duration::from_millis(10));
        tokio::time::sleep(sleep_for).await;
    }
}

/// 旧 Agent（Hello 缺 instance_id / boot_id）紧急兼容开关：设 `1` 恢复
/// hostname-only 顶替。**默认关闭**——旧 Agent 不再能顶替仍然新鲜的当前连接，
/// 避免同一 token 被另一台主机悄悄占住；只有当前连接已过期 / 断开才允许接管。
pub const ALLOW_LEGACY_AGENT_TAKEOVER_ENV: &str = "PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER";

/// 解析回退开关：只认去空白后的 `1`，其它值（含空串、`true`）一律关闭。
pub fn legacy_agent_takeover_enabled_from(raw: Option<&str>) -> bool {
    raw.is_some_and(|value| value.trim() == "1")
}

fn legacy_agent_takeover_enabled() -> bool {
    legacy_agent_takeover_enabled_from(
        std::env::var(ALLOW_LEGACY_AGENT_TAKEOVER_ENV)
            .ok()
            .as_deref(),
    )
}

/// 已连接 Agent 的期望态广播中心。
///
/// 主控只在 `apply` 时广播完整配置，Agent 收敛失败会回 `ApplyResult`，
/// 不需要命令式 RPC。这里用 tokio 自带的 broadcast，避免额外依赖。
///
/// 每条登记还带一个 `watch` 断开信号：新连接顶替旧连接、重置 token、
/// 删除服务器时用它通知旧连接主动退出，而不是等 TCP 自己断。
#[derive(Clone, Default)]
pub struct AgentHub {
    registrations: Arc<Mutex<HashMap<String, AgentRegistration>>>,
}

/// 主控主动断开 Agent 连接的原因。
///
/// Agent 侧根据不同的 Close code/reason 决定「顶替后退避重连」还是
/// 「token 失效 / 服务器已删除，立即停服」。新增原因时两端要同步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisconnectReason {
    /// 同 token 的新连接顶替了旧连接。
    Replaced,
    /// 管理员重置了服务器 token。
    TokenReset,
    /// 服务器已被删除。
    ServerDeleted,
}

struct AgentRegistration {
    sender: broadcast::Sender<MasterMessage>,
    disconnect: watch::Sender<DisconnectReason>,
    /// 这条连接的 hello.hostname（内部 / 测试用 subscribe 时可为 None）。
    /// 用来识别「同一个 token 被第二台主机的 Agent 使用」：不同主机且当前
    /// 连接仍新鲜时拒绝新连接，避免两个实例互相顶替形成死循环。
    hostname: Option<String>,
    /// 协议 38 的持久化实例身份；缺失 = 旧 Agent / legacy 登记。
    instance_id: Option<String>,
    /// 协议 38 的进程级身份；缺失 = 旧 Agent / legacy 登记。
    boot_id: Option<String>,
    /// 当前连接收到的 AgentMessage 计数。试探重复实例时用它判断旧连接
    /// 是否对 Ping 有响应；只递增当前登记的连接，防止旧连接覆盖新连接。
    activity: Arc<AtomicU64>,
}

impl AgentRegistration {
    fn info(&self) -> AgentConnectionInfo {
        AgentConnectionInfo {
            hostname: self.hostname.clone(),
            instance_id: self.instance_id.clone(),
            boot_id: self.boot_id.clone(),
        }
    }

    fn identity(&self) -> AgentHelloIdentity {
        AgentHelloIdentity {
            instance_id: self.instance_id.clone(),
            boot_id: self.boot_id.clone(),
        }
    }
}

/// 一次 Agent 连接的订阅凭证；Drop 时自动从 hub 注销。
pub struct AgentSubscription {
    pub receiver: broadcast::Receiver<MasterMessage>,
    pub sender: broadcast::Sender<MasterMessage>,
    /// 被新连接顶替 / token 重置 / 服务器删除时收到一次变更。
    pub disconnect: watch::Receiver<DisconnectReason>,
    server_id: String,
    hub: AgentHub,
}

impl Drop for AgentSubscription {
    fn drop(&mut self) {
        self.hub.unsubscribe_if(&self.server_id, &self.sender);
    }
}

impl AgentHub {
    /// 注册（或替换）某个服务器的 Agent 通道。
    ///
    /// 替换时向旧登记发断开信号，让旧连接主动退出；旧登记本身不会在这里删除，
    /// 由旧连接的 [`AgentSubscription::drop`] 清理。
    ///
    /// 测试入口没有 hostname，保持原有「新连接顶替旧连接」语义；
    /// 真实 Agent 连接请用 [`Self::subscribe_agent_identified`]。
    #[cfg(test)]
    pub fn subscribe(&self, server_id: &str) -> AgentSubscription {
        let mut registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::insert_subscription(
            &mut registrations,
            self,
            server_id,
            None,
            AgentHelloIdentity::default(),
        )
    }

    /// 旧版（协议 37 前）hostname-only 准入语义，保留给回归测试与旧调用方。
    /// 真实 Agent 连接现在走 [`Self::subscribe_agent_identified`]（它内部对
    /// 缺身份的旧 Agent 复用同样的 hostname-only 规则）。
    ///
    /// 同一 token 已经有另一台主机的连接、且对方仍新鲜时拒绝新连接并返回
    /// `None`，不顶替旧连接。
    ///
    /// * 同主机允许替换：Agent 重连 / 进程重启的常规路径；
    /// * 不同主机但旧连接已新鲜度超时（`existing_stale`）允许替换：旧 TCP
    ///   半开时不能永久占着 token；
    /// * 不同主机且旧连接仍有心跳：返回 None，由调用方用明确的 Close reason
    ///   拒绝第二个实例（不踢掉第一个）。
    #[cfg(test)]
    pub fn subscribe_agent(
        &self,
        server_id: &str,
        hostname: &str,
        existing_stale: bool,
    ) -> Option<AgentSubscription> {
        let hostname = hostname.trim();
        let mut registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = registrations.get(server_id) {
            if !existing_stale && existing.sender.receiver_count() > 0 {
                if let Some(current_host) = existing.hostname.as_deref() {
                    if !current_host.eq_ignore_ascii_case(hostname) {
                        return None;
                    }
                }
            }
        }
        Some(Self::insert_subscription(
            &mut registrations,
            self,
            server_id,
            if hostname.is_empty() {
                None
            } else {
                Some(hostname.to_string())
            },
            AgentHelloIdentity::default(),
        ))
    }

    /// 协议 38 带身份的握手准入（真实连接使用；保留 [`Self::subscribe_agent`] 的
    /// 旧语义和旧测试不回归）。
    ///
    /// 冲突矩阵：
    /// * 当前无登记 / `existing_stale`（DB `last_seen_at` 超过 45s）/ 旧连接
    ///   的广播接收者已关闭 → 接受并替换；
    /// * 当前连接与新的 `(instance_id, boot_id)` 相同 → 同进程重连，接受替换；
    /// * 当前连接活跃且**新 Hello 缺身份**（旧 Agent）→ 默认直接拒绝
    ///   `LegacyTakeoverBlocked`（同 hostname 也不能顶替）；不同 hostname 仍
    ///   报 `OtherHost`。显式设置 `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1`
    ///   才恢复旧的 hostname-only 顶替（同 hostname 替换、不同 hostname 拒绝）；
    /// * 新 Hello 身份完整但当前连接是 legacy / 身份不完整 → 保留原逻辑
    ///   （同 hostname 替换、不同 hostname 拒绝）；
    /// * 身份不同且 hostname 不同 → 立即拒绝（不 Ping）；
    /// * 身份不同但 hostname 相同 → Ping 旧连接并最多等 `probe_timeout`：
    ///   有活动则拒绝新连接（不踢旧连接）；无活动或活动通道关闭则接管。
    pub async fn subscribe_agent_identified(
        &self,
        server_id: &str,
        hostname: &str,
        identity: AgentHelloIdentity,
        existing_stale: bool,
        probe_timeout: Duration,
    ) -> AgentSubscribeOutcome {
        let allow_legacy_takeover = legacy_agent_takeover_enabled();
        self.subscribe_agent_identified_with_legacy_takeover(
            server_id,
            hostname,
            identity,
            existing_stale,
            probe_timeout,
            allow_legacy_takeover,
        )
        .await
    }

    /// [`Self::subscribe_agent_identified`] 的显式开关版本：`allow_legacy_takeover`
    /// 对应环境变量 `PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1`（默认 false）。
    /// 拆出来让测试无需修改进程环境即可验证两条路径。
    pub async fn subscribe_agent_identified_with_legacy_takeover(
        &self,
        server_id: &str,
        hostname: &str,
        identity: AgentHelloIdentity,
        existing_stale: bool,
        probe_timeout: Duration,
        allow_legacy_takeover: bool,
    ) -> AgentSubscribeOutcome {
        let hostname = hostname.trim();
        let hostname_opt = (!hostname.is_empty()).then(|| hostname.to_string());
        let new_identity = AgentHelloIdentity::new(identity.instance_id, identity.boot_id);

        // 极少数并发替换会在探测期间改变当前连接；重新分类最多 4 轮，
        // 避免拿着已经失效的旧 sender 做决定。
        for _ in 0..4 {
            let probe = {
                let mut registrations = self
                    .registrations
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());

                let mut probe = None;
                if let Some(existing) = registrations.get(server_id) {
                    let current = existing.info();
                    let dead = existing.sender.receiver_count() == 0;
                    if !existing_stale && !dead {
                        let existing_identity = existing.identity();
                        if existing_identity.same_instance_process(&new_identity) {
                            // 同一实例同一进程的重连：接受替换。
                        } else if !existing_identity.is_complete() || !new_identity.is_complete() {
                            // 旧 Agent（或半升级报文）：不同 hostname 仍立即拒绝。
                            if let Some(current_host) = existing.hostname.as_deref() {
                                if !current_host.eq_ignore_ascii_case(hostname) {
                                    return AgentSubscribeOutcome::Rejected {
                                        reason: AgentRejectReason::OtherHost,
                                        current,
                                    };
                                }
                            }
                            // 新连接是缺身份的旧 Agent：默认不再顶替仍然活跃的
                            // 当前连接（即使同 hostname）。只有当前连接已过期 /
                            // 广播通道已关闭时才走到下面的接受分支；紧急兼容
                            // 需显式设置 PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1。
                            // 新 Hello 身份完整时（包括替换旧 legacy 连接）保持原逻辑。
                            if !new_identity.is_complete() && !allow_legacy_takeover {
                                return AgentSubscribeOutcome::Rejected {
                                    reason: AgentRejectReason::LegacyTakeoverBlocked,
                                    current,
                                };
                            }
                        } else if existing.hostname.as_deref().is_some_and(|current_host| {
                            !current_host.eq_ignore_ascii_case(hostname)
                        }) {
                            return AgentSubscribeOutcome::Rejected {
                                reason: AgentRejectReason::OtherHost,
                                current,
                            };
                        } else {
                            let activity = existing.activity.clone();
                            probe = Some(AgentProbeTarget {
                                sender: existing.sender.clone(),
                                base: activity.load(Ordering::Acquire),
                                activity,
                                current,
                            });
                        }
                    }
                }

                if let Some(probe) = probe {
                    Some(probe)
                } else {
                    let replaced = registrations.get(server_id).map(AgentRegistration::info);
                    let subscription = Self::insert_subscription(
                        &mut registrations,
                        self,
                        server_id,
                        hostname_opt.clone(),
                        new_identity.clone(),
                    );
                    return AgentSubscribeOutcome::Accepted {
                        subscription,
                        replaced,
                    };
                }
            };

            let Some(probe) = probe else {
                break;
            };
            if probe_old_connection(&probe, probe_timeout).await {
                return AgentSubscribeOutcome::Rejected {
                    reason: AgentRejectReason::InstanceActive,
                    current: probe.current,
                };
            }

            // 探测结束后确认登记没被别的握手续写；只有仍是同一个旧 sender
            // 且活动计数没有在边界时刻增加时，才允许替换。
            let mut registrations = self
                .registrations
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(existing) = registrations.get(server_id) else {
                continue;
            };
            if !existing.sender.same_channel(&probe.sender) {
                continue;
            }
            if existing.activity.load(Ordering::Acquire) != probe.base {
                return AgentSubscribeOutcome::Rejected {
                    reason: AgentRejectReason::InstanceActive,
                    current: existing.info(),
                };
            }
            let replaced = Some(existing.info());
            let subscription = Self::insert_subscription(
                &mut registrations,
                self,
                server_id,
                hostname_opt,
                new_identity,
            );
            return AgentSubscribeOutcome::Accepted {
                subscription,
                replaced,
            };
        }

        let current = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(server_id)
            .map(AgentRegistration::info)
            .unwrap_or_default();
        AgentSubscribeOutcome::Rejected {
            reason: AgentRejectReason::InstanceActive,
            current,
        }
    }

    /// 当前连接收到一条 AgentMessage 时调用；只递增「当前登记」那条连接的
    /// 活动计数，被顶替的旧连接继续上报不会污染新连接。
    ///
    /// 返回 true 表示确实计入了当前连接。
    pub fn note_agent_activity(
        &self,
        server_id: &str,
        sender: &broadcast::Sender<MasterMessage>,
    ) -> bool {
        let registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match registrations.get(server_id) {
            Some(registration) if registration.sender.same_channel(sender) => {
                registration.activity.fetch_add(1, Ordering::AcqRel);
                true
            }
            _ => false,
        }
    }

    /// 当前连接的身份摘要（日志 / 测试用）。
    #[cfg(test)]
    pub fn connection_info(&self, server_id: &str) -> Option<AgentConnectionInfo> {
        self.registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(server_id)
            .map(AgentRegistration::info)
    }

    fn insert_subscription(
        registrations: &mut HashMap<String, AgentRegistration>,
        hub: &AgentHub,
        server_id: &str,
        hostname: Option<String>,
        identity: AgentHelloIdentity,
    ) -> AgentSubscription {
        let (sender, receiver) = broadcast::channel(AGENT_CHANNEL_CAPACITY);
        let (disconnect, disconnect_rx) = watch::channel(DisconnectReason::Replaced);
        let replaced = registrations.insert(
            server_id.to_string(),
            AgentRegistration {
                sender: sender.clone(),
                disconnect,
                hostname,
                instance_id: identity.instance_id,
                boot_id: identity.boot_id,
                activity: Arc::new(AtomicU64::new(0)),
            },
        );
        if let Some(old) = replaced {
            // 接收者由旧连接的订阅持有；即便已经没了，send 返回 Err 也无害。
            let _ = old.disconnect.send(DisconnectReason::Replaced);
        }
        AgentSubscription {
            receiver,
            sender,
            disconnect: disconnect_rx,
            server_id: server_id.to_string(),
            hub: hub.clone(),
        }
    }

    /// 返回成功入队的 Agent 数量；0 表示当前没有 Agent 在线。
    pub fn publish(&self, server_id: &str, message: MasterMessage) -> usize {
        let registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registrations
            .get(server_id)
            .map(|registration| registration.sender.send(message).unwrap_or(0))
            .unwrap_or(0)
    }

    /// 该服务器是否仍有在线的期望态订阅者。
    ///
    /// 后台重试只在有连接时才重新下发，避免离线服务器每 5 分钟空转 bump
    /// `config_version`；重连补发会读到当前库并触发 Agent 重新确认。
    pub fn is_connected(&self, server_id: &str) -> bool {
        let registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registrations
            .get(server_id)
            .is_some_and(|registration| registration.sender.receiver_count() > 0)
    }

    /// 通知某台服务器的当前连接退出（重置 token / 删除服务器 / 连接顶替）。
    ///
    /// **只发信号，不删除登记**：连接退出后要用 [`Self::is_current`] 判断自己是
    /// 不是当前连接，登记被提前删掉会得到 false，从而漏掉 `mark_offline` 与离线
    /// 告警，服务器会永远显示在线。登记留给旧连接的 Drop 清理。
    pub fn disconnect(&self, server_id: &str, reason: DisconnectReason) {
        let registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(registration) = registrations.get(server_id) {
            let _ = registration.disconnect.send(reason);
        }
    }

    /// 这条连接是否仍是该服务器当前登记的那条。
    ///
    /// 连接退出时只有当前连接才允许把服务器标离线：被新连接顶替的旧连接如果
    /// 也标离线，会把刚上线的新连接状态覆盖掉。
    pub fn is_current(&self, server_id: &str, sender: &broadcast::Sender<MasterMessage>) -> bool {
        self.registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(server_id)
            .is_some_and(|registration| registration.sender.same_channel(sender))
    }

    /// 只有当前登记的就是这条连接时才移除，避免旧连接断开时误删新连接。
    fn unsubscribe_if(&self, server_id: &str, sender: &broadcast::Sender<MasterMessage>) {
        let mut registrations = self
            .registrations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if registrations
            .get(server_id)
            .is_some_and(|registration| registration.sender.same_channel(sender))
        {
            registrations.remove(server_id);
        }
    }
}

/// 恢复落位时目录 `fsync` 的实现；测试可注入失败/计数版本。
pub type RestoreFsync = Arc<dyn Fn(&std::path::Path) -> std::io::Result<()> + Send + Sync>;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub web_dir: Arc<std::path::PathBuf>,
    /// 前端是否由编译期内嵌表提供服务（`--features embed-web`）。
    /// 为 true 时 `web_dir` 不参与静态资源查找；显式 PIERWAVE_WEB_DIR 会
    /// 让启动走普通 `AppState::new`（false）。
    pub web_embedded: bool,
    /// 并发写事务准入；见 [`MAX_CONCURRENT_WRITE_TX`]。
    pub write_tx_gate: Arc<tokio::sync::Semaphore>,
    pub hub: AgentHub,
    /// 断流去抖状态；由 `crate::enforcement::spawn_worker` 消费。
    pub enforcement: Enforcer,
    /// 写路径「保存即下发」的合并队列。
    pub write_apply: WriteApplyQueue,
    /// 订阅凭据重置后的延迟合并窗口；0 = 沿用旧的立即等待路径（测试）。
    pub reset_apply_window: Duration,
    /// 失败 apply 自动重试的退避状态（只对确定性失败；见
    /// [`crate::enforcement::FailedApplyRetry`]）。
    pub failed_apply_retry: crate::enforcement::FailedApplyRetry,
    /// 等待 Agent `ApplyResult` 确认（每台服务器一条 128 容量的广播）。
    pub apply_events: broadcast::Sender<ApplyEvent>,
    /// 写路径等待 ApplyResult 的上限；0 = 不等待（只报 pending）。
    pub apply_ack_timeout: Duration,
    /// 批量 / 全服写路径等待全部服务器完成的总上限；超时后未完成服务器先
    /// 返回 pending，后台任务继续等待并落库。
    pub apply_batch_wait: Duration,
    /// 每台服务器一条「发布期望态」串行锁：版本号 bump、快照写入与 hub 广播
    /// 在同一临界区里完成，避免并发发布时先 bump vN+1 却后广播 vN。
    pub publish_locks: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    /// 登录失败限流；阈值每次登录时从设置表刷新。
    pub login_throttle: Arc<LoginThrottle>,
    /// 登录**请求**预算（每 IP 每分钟 N 次，固定窗口、不锁定）。
    ///
    /// 与 `login_throttle` 的失败锁完全分开，且不受 `login_ip_lock_enabled`
    /// 影响：同一 IP 轮换未知用户名也最多触发 N 次 Argon2。
    pub login_request_throttle: Arc<LoginRequestThrottle>,
    /// 同时进入 Argon2 密码校验的名额；见 [`MAX_CONCURRENT_LOGIN_VERIFY`]。
    pub login_verify_gate: Arc<tokio::sync::Semaphore>,
    /// 测试专用：实际调用密码校验的次数（不依赖易抖动的耗时断言）。
    #[cfg(test)]
    pub login_verify_attempts: Arc<AtomicU64>,
    /// 不存在用户名的独立 **IP 级** 失败计数桶。
    ///
    /// 与 [`Self::login_throttle`] 隔离：未知用户名失败只递增这里（以及该
    /// `(用户名, IP)` 的配对桶），绝不占用真实账号 / 管理员共享的 IP 桶，
    /// 因此匿名攻击者轮换用户名不能把同 IP 的管理员连坐锁死。阈值沿用
    /// `login_max_attempts`，窗口 / 锁定沿用 `login_lock_secs`。
    /// 自助改密码时旧密码校验失败的独立限流（按用户名 + IP，不占用登录桶）。
    pub password_change_throttle: Arc<LoginThrottle>,
    /// 认证失败的 IP 维度限流（Bearer / Agent Hello）；进程内计数。
    pub ip_throttle: Arc<IpThrottle>,
    /// 公开状态页的按 IP 读取限流（与认证失败计数表完全分开）。
    pub public_read_throttle: Arc<PublicReadThrottle>,
    /// 订阅入口 `GET /api/v1/sub/{short_code}` 的按 IP 读取限流。
    ///
    /// 与公开状态页用同一套 [`PublicReadThrottle`] 语义，但**独立的计数器**：
    /// 短码是 40 bit，正常穷举不可行，但公网扫描器仍会拿常见短码碰运气，
    /// 限流是第一道闸；两份额度互不消耗，避免公开页被刷时把同一 IP 的
    /// 订阅客户端一起打成 429。
    pub subscription_read_throttle: Arc<PublicReadThrottle>,
    /// 连续失败计数（登录失败告警）；与限流分开，成功登录时清零。
    pub login_watch: LoginWatch,
    /// 限流登录审计的 5 分钟去重；进程内状态，多实例各自去重。
    pub login_audit: LoginAuditDeduper,
    /// 会话 `last_seen_at` 的低频写回节流（默认 60 秒）。
    pub session_touch: SessionTouch,
    /// Agent 发布产物的缓存/回源配置。
    pub agent_release: AgentReleaseConfig,
    /// 成员自助转发/链目标的 DNS 解析缓存（期望态复查用，5 分钟）。
    pub target_guard: crate::target_guard::TargetGuard,
    /// 安装专用本地产物目录 + 验签公钥。
    pub agent_install: AgentInstallConfig,
    /// 「最新版本」缓存（5 分钟）。
    pub latest_version: LatestVersionCache,
    /// 公开状态页结果缓存（30 秒）。
    pub public_status: PublicStatusCache,
    /// 设置快照缓存（5 秒，保存设置后立即失效）。
    pub settings: SettingsCache,
    /// 公开 WebSocket 的每秒实时速率（协议 33）：内存聚合 + 5 秒可见集合缓存。
    pub public_rates: PublicRateService,
    /// 概览流量快照缓存（默认 12 秒，按日汇总代际失效）。
    pub overview_traffic: OverviewTrafficCache,
    /// 管理员「服务器态势」快照缓存（30 秒，按 `(hours, bucket)` 命中）。
    pub server_health: ServerHealthCache,
    /// 管理员「链路时延」聚合缓存（30 秒，按 `(hours, bucket, server_ids)`）。
    pub chain_health: ChainHealthCache,
    /// 管理员「转发链模板」洞察缓存（30 秒，按 `(template_id, hours)`）。
    pub chain_template_insight: ChainTemplateInsightCache,
    /// 自动汇率：可注入的抓取器 + 串行化手动覆盖/自动抓取的锁。
    pub fx: crate::fx::FxService,
    /// 告警去抖状态 + 投递器；未配置渠道时所有通知都是 no-op。
    pub alerts: Alerts,
    /// 面向用户的独立 Telegram Bot 投递器；测试注入记录型实现，绝不联网。
    pub user_bot_transport: Arc<dyn crate::user_telegram::UserBotTransport>,
    /// 版本更新检测：版本源（默认 GitHub Releases）+ 最近一次结果缓存。
    pub updates: UpdateService,
    /// 节点 TCPing 的每节点并发/频控状态；结果只在内存里，不落库。
    pub tcping: TcpingRegistry,
    /// 异地备份（WebDAV）的进程内互斥与重试参数。
    pub remote_backup: RemoteBackupRuntime,
    /// 导出 / 异地备份允许的最大数据库字节数（默认 [`DEFAULT_MAX_BACKUP_BYTES`]）。
    ///
    /// 与恢复共用同一上限；测试可以直接改小，不必真的造一个 512 MB 的库。
    pub max_backup_bytes: u64,
    /// API Token 每 token 每分钟限流（进程内）。
    pub api_token_throttle: Arc<ApiTokenRateLimiter>,
    /// API Token 的 `last_used_at` 写回缓冲；调度器批量落库。
    pub api_token_usage: Arc<ApiTokenUsage>,
    /// 恢复落位时 `fsync` 父目录的实现。
    ///
    /// 生产固定是 [`pierwave_domain::fs_security::sync_dir`]；测试注入失败/计数
    /// 版本，验证「fsync 失败不能静默成功」以及成功路径恰好同步一次。
    pub restore_fsync: RestoreFsync,
    /// 恢复上传落位 / 预览 / 取消的进程内互斥。
    ///
    /// 同一时刻只允许一个恢复管理动作修改 `<db>.restore-pending`；已存在的
    /// pending 默认拒绝，必须显式 `overwrite=true` 才覆盖。持有者 panic 或
    /// 返回错误时 tokio Mutex 的 guard 随 future 自动释放，不会永久卡死。
    pub restore_lock: Arc<tokio::sync::Mutex<()>>,
    /// 备份 / 异地备份 / 恢复共享的并发闸门：同一时间只允许一个大备份或
    /// 恢复在跑，避免「快照 + gzip + 加密」或恢复上传的临时文件与内存叠加。
    pub backup_gate: Arc<tokio::sync::Mutex<()>>,
}

impl AppState {
    pub fn new(db: Db, web_dir: impl Into<std::path::PathBuf>) -> Self {
        Self {
            db: Arc::new(db),
            web_dir: Arc::new(web_dir.into()),
            web_embedded: false,
            write_tx_gate: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_WRITE_TX)),
            hub: AgentHub::default(),
            enforcement: Enforcer::from_env(),
            write_apply: WriteApplyQueue::new(write_apply_window_from_env()),
            reset_apply_window: reset_apply_window_from_env(),
            failed_apply_retry: crate::enforcement::FailedApplyRetry::default(),
            apply_events: broadcast::channel(128).0,
            apply_ack_timeout: apply_ack_timeout_from_env(),
            apply_batch_wait: apply_batch_wait_from_env(),
            publish_locks: Arc::new(Mutex::new(HashMap::new())),
            login_throttle: Arc::new(LoginThrottle::default()),
            login_request_throttle: Arc::new(LoginRequestThrottle::default()),
            login_verify_gate: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_LOGIN_VERIFY)),
            #[cfg(test)]
            login_verify_attempts: Arc::new(AtomicU64::new(0)),
            password_change_throttle: Arc::new(LoginThrottle::default()),
            ip_throttle: Arc::new(IpThrottle::default()),
            public_read_throttle: Arc::new(PublicReadThrottle::from_env()),
            subscription_read_throttle: Arc::new(
                PublicReadThrottle::new(sub_read_limit_from_env()),
            ),
            login_watch: LoginWatch::default(),
            login_audit: LoginAuditDeduper::default(),
            session_touch: SessionTouch::default(),
            agent_release: AgentReleaseConfig::from_env(),
            target_guard: crate::target_guard::TargetGuard::new(),
            agent_install: AgentInstallConfig::from_env(),
            latest_version: LatestVersionCache::default(),
            public_status: PublicStatusCache::default(),
            settings: SettingsCache::default(),
            public_rates: PublicRateService::default(),
            overview_traffic: OverviewTrafficCache::with_ttl(overview_cache_ttl_from_env()),
            server_health: ServerHealthCache::default(),
            chain_health: ChainHealthCache::default(),
            chain_template_insight: ChainTemplateInsightCache::default(),
            fx: crate::fx::FxService::default(),
            alerts: Alerts::default(),
            user_bot_transport: Arc::new(crate::user_telegram::CurlTransport::default()),
            updates: UpdateService::default(),
            tcping: TcpingRegistry::default(),
            remote_backup: RemoteBackupRuntime::default(),
            max_backup_bytes: max_backup_bytes_from_env(),
            api_token_throttle: Arc::new(ApiTokenRateLimiter::default()),
            api_token_usage: Arc::new(ApiTokenUsage::default()),
            restore_fsync: Arc::new(pierwave_domain::fs_security::sync_dir),
            restore_lock: Arc::new(tokio::sync::Mutex::new(())),
            backup_gate: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// 使用编译期内嵌前端构造状态（仅在启用 `embed-web` 的构建中提供）。
    /// `web_dir` 留空；所有静态资源走 [`crate::embedded_web::serve`]。
    #[cfg(feature = "embed-web")]
    pub fn new_embedded(db: Db) -> Self {
        let mut state = Self::new(db, "");
        state.web_embedded = true;
        state
    }

    /// 进入一次写事务前先拿准入名额；名额随 permit 在函数返回时释放。
    pub async fn acquire_write_tx(&self) -> AppResult<tokio::sync::OwnedSemaphorePermit> {
        self.write_tx_gate
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| {
                AppError::internal_coded(
                    "write_tx.closed",
                    None,
                    "写事务队列已关闭 / write transaction gate is closed",
                )
            })
    }

    /// 测试：显式设置断流开关与去抖窗口，不受环境变量影响。
    #[cfg(test)]
    pub fn with_enforcement(mut self, enabled: bool, window: Duration) -> Self {
        self.enforcement = Enforcer::new(enabled, window);
        self
    }

    /// 测试：显式设置写路径「保存即下发」的合并窗口（0 = 立即 apply）。
    #[cfg(test)]
    pub fn with_write_apply_window(mut self, window: Duration) -> Self {
        self.write_apply = WriteApplyQueue::new(window);
        self
    }

    /// 测试：显式设置订阅重置后的合并窗口（0 = 立即等待路径）。
    #[cfg(test)]
    pub fn with_reset_apply_window(mut self, window: Duration) -> Self {
        self.reset_apply_window = window;
        self
    }

    /// 测试：显式设置等待 Agent ApplyResult 的上限（0 = 不等待）。
    #[cfg(test)]
    pub fn with_apply_ack_timeout(mut self, timeout: Duration) -> Self {
        self.apply_ack_timeout = timeout;
        self
    }

    /// 测试：显式设置批量 / 全服写路径的总等待上限。
    #[cfg(test)]
    pub fn with_apply_batch_wait(mut self, timeout: Duration) -> Self {
        self.apply_batch_wait = timeout;
        self
    }

    /// 获取某台服务器的「发布期望态」串行锁。
    ///
    /// 锁表只在进程内，按 server_id 懒创建；调用方只在渲染 / bump / 广播
    /// 这一段持有，绝不跨 Agent ACK 等待，避免慢 Agent 把后续发布卡住。
    pub async fn lock_server_publish(&self, server_id: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self
                .publish_locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            locks
                .entry(server_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        lock.lock_owned().await
    }

    /// 测试：把公开读取限流固定成指定阈值，不受环境变量影响。
    #[cfg(test)]
    pub fn with_public_rate_limit(mut self, limit: u32) -> Self {
        self.public_read_throttle = Arc::new(PublicReadThrottle::new(limit));
        self
    }

    /// 测试：把登录请求预算固定成指定阈值（每 60 秒）。
    #[cfg(test)]
    pub fn with_login_request_budget(mut self, limit: u32) -> Self {
        self.login_request_throttle = Arc::new(LoginRequestThrottle::new(limit));
        self
    }

    /// 测试：把 Argon2 并发名额固定成指定数量。
    #[cfg(test)]
    pub fn with_login_verify_concurrency(mut self, permits: usize) -> Self {
        self.login_verify_gate = Arc::new(tokio::sync::Semaphore::new(permits));
        self
    }

    /// 测试：把订阅入口限流固定成指定阈值，不受环境变量影响。
    #[cfg(test)]
    pub fn with_subscription_rate_limit(mut self, limit: u32) -> Self {
        self.subscription_read_throttle = Arc::new(PublicReadThrottle::new(limit));
        self
    }

    /// 测试：把公开状态页快照的等待上限压到毫秒级。
    #[cfg(test)]
    pub fn with_public_status_wait(mut self, wait: Duration) -> Self {
        self.public_status = PublicStatusCache::with_wait(wait);
        self
    }

    /// 公开可见性变化后的统一失效入口。
    ///
    /// 公开页有两层互不相干的缓存：HTTP 快照（30 秒）与 WS 的可见集合
    /// （5 秒）。改 `public_visible` / `public_status_enabled` 时必须**同时**
    /// 让两层失效，否则 HTTP 已经隐藏了，WS 还会继续推速率直到 TTL 到期。
    /// 所有这类写路径都必须调用本方法，不要只清其中一层。
    pub fn invalidate_public_visibility(&self) {
        self.public_status.clear();
        self.public_rates.invalidate_visible();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(instance_id: &str, boot_id: &str) -> AgentHelloIdentity {
        AgentHelloIdentity::new(Some(instance_id.into()), Some(boot_id.into()))
    }

    fn expect_accepted(
        outcome: AgentSubscribeOutcome,
    ) -> (AgentSubscription, Option<AgentConnectionInfo>) {
        match outcome {
            AgentSubscribeOutcome::Accepted {
                subscription,
                replaced,
            } => (subscription, replaced),
            AgentSubscribeOutcome::Rejected { .. } => panic!("连接应被接受"),
        }
    }

    /// Agent 首次拉取/安装约 9–11s、端口失败约 14s；8s 会把正常成功误报成
    /// `apply_pending`。默认等待必须覆盖最坏耗时，并仍可通过
    /// `PIERWAVE_APPLY_ACK_TIMEOUT_MS` 覆盖。
    #[test]
    fn default_apply_ack_timeout_covers_the_slowest_agent_apply() {
        assert_eq!(DEFAULT_APPLY_ACK_TIMEOUT, Duration::from_secs(30));
        assert!(
            DEFAULT_APPLY_ACK_TIMEOUT >= Duration::from_secs(14),
            "8s 会把 9–11s 的成功与 14s 的失败等待误报为超时"
        );
    }

    #[tokio::test]
    async fn hub_broadcasts_only_to_the_registered_server() {
        let hub = AgentHub::default();
        let mut subscription = hub.subscribe("server-1");

        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);
        assert!(matches!(
            subscription.receiver.recv().await.unwrap(),
            MasterMessage::Ping
        ));

        assert_eq!(hub.publish("server-2", MasterMessage::Ping), 0);

        drop(subscription);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 0);
    }

    #[tokio::test]
    async fn stale_connection_drop_keeps_the_newer_registration() {
        let hub = AgentHub::default();
        let old = hub.subscribe("server-1");
        let new = hub.subscribe("server-1");

        drop(old);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);

        drop(new);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 0);
    }

    /// 同一 token 出现另一台主机的 Agent：当前连接仍新鲜时拒绝新连接，
    /// 不顶替、不触发旧连接断开。
    #[test]
    fn duplicate_agent_from_another_host_is_rejected_while_current_is_fresh() {
        let hub = AgentHub::default();
        let current = hub
            .subscribe_agent("server-1", "hk-a", false)
            .expect("first connection accepted");
        assert!(
            hub.subscribe_agent("server-1", "hk-b", false).is_none(),
            "不同主机的第二个实例必须被拒绝"
        );
        assert!(
            hub.is_current("server-1", &current.sender),
            "被拒绝的新连接不能顶替当前连接"
        );
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);
        drop(current);
        // 当前连接消失后同一主机仍可重新接管。
        assert!(hub.subscribe_agent("server-1", "hk-b", false).is_some());
    }

    /// 旧连接已经超过心跳阈值（疑似半开）时允许另一台主机接管，避免 token
    /// 被永远不报文的旧 TCP 连接占死。
    #[tokio::test]
    async fn duplicate_agent_can_take_over_after_the_current_connection_is_stale() {
        let hub = AgentHub::default();
        let mut old = hub
            .subscribe_agent("server-1", "hk-a", false)
            .expect("first connection accepted");
        let new = hub
            .subscribe_agent("server-1", "hk-b", true)
            .expect("stale connection may be replaced");
        assert!(old.disconnect.changed().await.is_ok());
        assert_eq!(*old.disconnect.borrow(), DisconnectReason::Replaced);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);
        drop(new);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 0);
    }

    /// 同主机重连 / Agent 重启仍按原语义顶替旧连接。
    #[test]
    fn same_host_reconnect_still_replaces_the_old_connection() {
        let hub = AgentHub::default();
        let old = hub
            .subscribe_agent("server-1", "hk-a", false)
            .expect("first connection accepted");
        let new = hub
            .subscribe_agent("server-1", "HK-A", false)
            .expect("same host may reconnect");
        assert!(!hub.is_current("server-1", &old.sender));
        assert!(hub.is_current("server-1", &new.sender));
    }

    /// 协议 38：同一持久实例的同一进程（instance_id + boot_id 相同）重连，
    /// 直接替换旧连接，不需要等待探测。
    #[tokio::test]
    async fn identified_same_instance_process_reconnect_replaces_old_connection() {
        let hub = AgentHub::default();
        let (mut old, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(100),
            )
            .await,
        );
        assert!(replaced.is_none());
        let old_sender = old.sender.clone();

        let (new, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(100),
            )
            .await,
        );
        let prev = replaced.expect("必须记录被替换的旧连接");
        assert_eq!(prev.hostname.as_deref(), Some("hk-a"));
        assert_eq!(prev.instance_id.as_deref(), Some("inst-a"));
        assert_eq!(prev.boot_id.as_deref(), Some("boot-1"));
        assert!(!hub.is_current("server-1", &old_sender));
        assert!(hub.is_current("server-1", &new.sender));
        tokio::time::timeout(Duration::from_secs(1), old.disconnect.changed())
            .await
            .expect("旧连接必须收到断开信号")
            .expect("旧连接必须收到断开信号");
        assert_eq!(*old.disconnect.borrow(), DisconnectReason::Replaced);
        assert_eq!(
            hub.connection_info("server-1").unwrap().boot_id.as_deref(),
            Some("boot-1")
        );
    }

    /// 协议 38：同 hostname 的另一个实例（或复制的 state_dir 的另一进程）在
    /// 旧连接仍响应 Ping 时被拒绝，且旧连接保持不变（不踢旧连接）。
    #[tokio::test]
    async fn identified_different_instance_same_host_is_rejected_while_old_answers_ping() {
        let hub = AgentHub::default();
        let (mut old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_secs(2),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let hub_for_old = hub.clone();
        let old_task = tokio::spawn(async move {
            let message = tokio::time::timeout(Duration::from_secs(2), old.receiver.recv())
                .await
                .expect("旧连接必须收到 Ping")
                .expect("当前连接不能关闭广播通道");
            assert!(matches!(message, MasterMessage::Ping));
            // 模拟旧连接的 handler：收到 AgentMessage（这里是 Ping 触发的心跳）
            // 更新活动计数。
            assert!(hub_for_old.note_agent_activity("server-1", &old.sender));
            old
        });

        let outcome = hub
            .subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-b", "boot-2"),
                false,
                Duration::from_secs(2),
            )
            .await;
        let old = old_task.await.unwrap();
        match outcome {
            AgentSubscribeOutcome::Rejected { reason, current } => {
                assert_eq!(reason, AgentRejectReason::InstanceActive);
                assert_eq!(current.hostname.as_deref(), Some("hk-a"));
                assert_eq!(current.instance_id.as_deref(), Some("inst-a"));
                assert_eq!(current.boot_id.as_deref(), Some("boot-1"));
            }
            AgentSubscribeOutcome::Accepted { .. } => panic!("活着的旧连接存在时新连接必须被拒绝"),
        }
        assert!(
            hub.is_current("server-1", &old_sender),
            "被拒绝的新连接不能顶替或踢掉旧连接"
        );
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);
        drop(old);
    }

    /// 协议 38：同 hostname 的另一个实例在探测窗口内没有任何活动（旧连接
    /// 半开/已死）时允许接管，并记录被替换的连接信息。
    #[tokio::test]
    async fn identified_different_instance_same_host_takes_over_when_old_is_silent() {
        let hub = AgentHub::default();
        let (mut old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(100),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let started = Instant::now();
        let (new, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-b", "boot-2"),
                false,
                Duration::from_millis(60),
            )
            .await,
        );
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "探测窗口必须是给定上限，不能一直等"
        );
        let prev = replaced.expect("接管必须记录被替换的旧连接");
        assert_eq!(prev.instance_id.as_deref(), Some("inst-a"));
        assert_eq!(prev.boot_id.as_deref(), Some("boot-1"));
        assert!(!hub.is_current("server-1", &old_sender));
        assert!(hub.is_current("server-1", &new.sender));
        tokio::time::timeout(Duration::from_secs(1), old.disconnect.changed())
            .await
            .expect("旧连接必须收到断开信号")
            .expect("旧连接必须收到断开信号");
        assert_eq!(*old.disconnect.borrow(), DisconnectReason::Replaced);
    }

    /// 协议 38：hostname 不同的身份冲突仍按原行为立即拒绝，不进入 Ping 探测。
    #[tokio::test]
    async fn identified_different_hostname_is_rejected_without_probing() {
        let hub = AgentHub::default();
        let (mut old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(100),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let outcome = hub
            .subscribe_agent_identified(
                "server-1",
                "hk-b",
                identity("inst-b", "boot-2"),
                false,
                Duration::from_secs(2),
            )
            .await;
        match outcome {
            AgentSubscribeOutcome::Rejected { reason, current } => {
                assert_eq!(reason, AgentRejectReason::OtherHost);
                assert_eq!(current.hostname.as_deref(), Some("hk-a"));
            }
            AgentSubscribeOutcome::Accepted { .. } => panic!("不同 hostname 必须立即拒绝"),
        }
        assert!(
            old.receiver.try_recv().is_err(),
            "不同 hostname 不应发 Ping"
        );
        assert!(hub.is_current("server-1", &old_sender));
    }

    /// 协议 38：新 Hello 身份完整、当前连接是旧 legacy 时，保持原逻辑：
    /// 同 hostname 可以直接替换（升级中的旧连接不需要 Ping 探测）。
    #[tokio::test]
    async fn complete_identity_hello_may_replace_legacy_connection() {
        let hub = AgentHub::default();
        let old = hub
            .subscribe_agent("server-1", "hk-a", false)
            .expect("legacy first connection accepted");
        let old_sender = old.sender.clone();
        let (new, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(50),
            )
            .await,
        );
        assert_eq!(
            replaced.expect("旧连接应被替换").instance_id,
            None,
            "旧连接没有身份，必须走 legacy 而不是探测/拒绝"
        );
        assert!(!hub.is_current("server-1", &old_sender));
        assert!(hub.is_current("server-1", &new.sender));
    }

    /// 旧 Agent（缺身份）默认不能 replace 仍然活跃的当前连接（同 hostname 也
    /// 不行），且不踢旧连接；返回专门原因供调用方 1008 关闭。
    #[tokio::test]
    async fn legacy_hello_cannot_replace_active_connection_by_default() {
        let hub = AgentHub::default();
        let (old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(50),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let outcome = hub
            .subscribe_agent_identified(
                "server-1",
                "hk-a",
                AgentHelloIdentity::default(),
                false,
                Duration::from_secs(2),
            )
            .await;
        match outcome {
            AgentSubscribeOutcome::Rejected { reason, current } => {
                assert_eq!(reason, AgentRejectReason::LegacyTakeoverBlocked);
                assert_eq!(current.hostname.as_deref(), Some("hk-a"));
                assert_eq!(current.instance_id.as_deref(), Some("inst-a"));
            }
            AgentSubscribeOutcome::Accepted { .. } => {
                panic!("旧 Agent 默认不能顶替活跃连接")
            }
        }
        assert!(
            hub.is_current("server-1", &old_sender),
            "被拒绝的旧 Agent 不能顶替或踢掉当前连接"
        );
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 1);

        // 当前连接本身也是 legacy：同样不能活跃时互顶。
        let legacy_hub = AgentHub::default();
        let legacy_old = legacy_hub
            .subscribe_agent("server-2", "hk-b", false)
            .expect("legacy first connection accepted");
        let outcome = legacy_hub
            .subscribe_agent_identified(
                "server-2",
                "hk-b",
                AgentHelloIdentity::default(),
                false,
                Duration::from_secs(2),
            )
            .await;
        assert!(matches!(
            outcome,
            AgentSubscribeOutcome::Rejected {
                reason: AgentRejectReason::LegacyTakeoverBlocked,
                ..
            }
        ));
        assert!(legacy_hub.is_current("server-2", &legacy_old.sender));
    }

    /// 旧 Agent 无当前连接 / 当前连接已过期（existing_stale=true）时仍可首连
    /// 与接管；显式回退开关允许同 hostname 顶替活跃连接、不同 hostname 仍拒绝。
    #[tokio::test]
    async fn legacy_hello_is_accepted_when_connection_absent_or_stale() {
        let hub = AgentHub::default();
        let (first, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                AgentHelloIdentity::default(),
                false,
                Duration::from_millis(50),
            )
            .await,
        );
        assert!(replaced.is_none(), "无当前连接时旧 Agent 正常首连");
        let first_sender = first.sender.clone();

        // 当前连接已过期（existing_stale）：旧 Agent 允许接管。
        let (second, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                AgentHelloIdentity::default(),
                true,
                Duration::from_millis(50),
            )
            .await,
        );
        assert!(replaced.is_some());
        assert!(!hub.is_current("server-1", &first_sender));
        assert!(hub.is_current("server-1", &second.sender));

        // 紧急回退开关：恢复旧的 hostname-only 顶替（同 hostname 允许）。
        let fallback_hub = AgentHub::default();
        let legacy_old = fallback_hub
            .subscribe_agent("server-2", "hk-b", false)
            .expect("legacy first connection accepted");
        let (new, replaced) = expect_accepted(
            fallback_hub
                .subscribe_agent_identified_with_legacy_takeover(
                    "server-2",
                    "HK-B",
                    AgentHelloIdentity::default(),
                    false,
                    Duration::from_millis(50),
                    true,
                )
                .await,
        );
        assert!(replaced.is_some());
        assert!(!fallback_hub.is_current("server-2", &legacy_old.sender));
        assert!(fallback_hub.is_current("server-2", &new.sender));

        // 回退开关也不允许旧 Agent 跨 hostname 顶替（立即拒绝）。
        let outcome = fallback_hub
            .subscribe_agent_identified_with_legacy_takeover(
                "server-2",
                "hk-other",
                AgentHelloIdentity::default(),
                false,
                Duration::from_millis(50),
                true,
            )
            .await;
        assert!(matches!(
            outcome,
            AgentSubscribeOutcome::Rejected {
                reason: AgentRejectReason::OtherHost,
                ..
            }
        ));
        assert!(fallback_hub.is_current("server-2", &new.sender));
    }

    /// 回退开关解析只认 `1`，默认关闭；避免任意非零/truthy 值误开。
    #[test]
    fn legacy_agent_takeover_env_parser_defaults_to_disabled() {
        assert!(!legacy_agent_takeover_enabled_from(None));
        for raw in ["", "0", "false", "true", "yes", "2"] {
            assert!(
                !legacy_agent_takeover_enabled_from(Some(raw)),
                "{raw:?} 不能打开回退开关"
            );
        }
        assert!(legacy_agent_takeover_enabled_from(Some("1")));
        assert!(legacy_agent_takeover_enabled_from(Some(" 1 ")));
    }

    /// 协议 38：旧连接 last_seen_at 过期（existing_stale）时，即便身份/主机名
    /// 不同也允许接管，避免半开连接永久占住 token。
    #[tokio::test]
    async fn identified_stale_connection_can_be_taken_over_by_another_instance() {
        let hub = AgentHub::default();
        let (old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_millis(100),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let (new, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-b",
                identity("inst-b", "boot-2"),
                true,
                Duration::from_secs(2),
            )
            .await,
        );
        assert_eq!(
            replaced.expect("过期连接可被替换").instance_id.as_deref(),
            Some("inst-a")
        );
        assert!(!hub.is_current("server-1", &old_sender));
        assert!(hub.is_current("server-1", &new.sender));
    }

    /// 协议 38：探测期间旧连接断开（活动通道关闭）→ 允许新连接接管。
    #[tokio::test]
    async fn identified_takeover_succeeds_when_old_connection_drops_during_probe() {
        let hub = AgentHub::default();
        let (old, _) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-a", "boot-1"),
                false,
                Duration::from_secs(2),
            )
            .await,
        );
        let old_sender = old.sender.clone();
        let drop_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            drop(old);
        });
        let (new, replaced) = expect_accepted(
            hub.subscribe_agent_identified(
                "server-1",
                "hk-a",
                identity("inst-b", "boot-2"),
                false,
                Duration::from_millis(500),
            )
            .await,
        );
        drop_task.await.unwrap();
        assert!(
            replaced.is_none(),
            "旧订阅 Drop 后登记已删除，接管时没有可替换的登记"
        );
        assert!(!hub.is_current("server-1", &old_sender));
        assert!(hub.is_current("server-1", &new.sender));
    }

    /// 新连接登记同一台服务器时，旧连接必须收到断开信号；旧连接 Drop 也不能
    /// 把新登记删掉。
    #[tokio::test]
    async fn replacing_subscription_signals_old_connection() {
        let hub = AgentHub::default();
        let mut old = hub.subscribe("server-1");
        let new = hub.subscribe("server-1");

        tokio::time::timeout(Duration::from_secs(1), old.disconnect.changed())
            .await
            .expect("1s 内必须收到断开信号，否则旧连接不会被顶下去")
            .expect("旧连接必须收到断开信号");
        assert!(
            !hub.is_current("server-1", &old.sender),
            "被顶替后旧连接不再是当前连接"
        );
        assert!(
            hub.is_current("server-1", &new.sender),
            "新连接才是当前连接"
        );

        drop(old);
        assert_eq!(
            hub.publish("server-1", MasterMessage::Ping),
            1,
            "旧连接 Drop 不能删掉新登记"
        );
        drop(new);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 0);
    }

    /// `disconnect` 只发信号，登记保留到连接自己 Drop：这样连接退出时
    /// `is_current` 仍为 true，才能正确标离线。
    #[tokio::test]
    async fn disconnect_signals_current_connection() {
        let hub = AgentHub::default();
        let mut subscription = hub.subscribe("server-1");

        hub.disconnect("server-1", DisconnectReason::ServerDeleted);
        tokio::time::timeout(Duration::from_secs(1), subscription.disconnect.changed())
            .await
            .expect("1s 内必须收到断开信号")
            .expect("当前连接必须收到断开信号");
        assert!(
            hub.is_current("server-1", &subscription.sender),
            "disconnect 不能立即删登记，否则退出时判不出 is_current、会漏标离线"
        );
        assert_eq!(
            hub.publish("server-1", MasterMessage::Ping),
            1,
            "发信号后登记仍然有效，直到连接 Drop"
        );

        // 没有登记的服务器 / 没有接收者时只是 no-op，不能 panic。
        hub.disconnect("server-404", DisconnectReason::ServerDeleted);
        drop(subscription);
        assert_eq!(hub.publish("server-1", MasterMessage::Ping), 0);
    }

    /// 已登记的连接收到信号后即便再次 disconnect 也不该出问题。
    #[tokio::test]
    async fn repeated_disconnect_is_idempotent() {
        let hub = AgentHub::default();
        let mut subscription = hub.subscribe("server-1");

        hub.disconnect("server-1", DisconnectReason::ServerDeleted);
        hub.disconnect("server-1", DisconnectReason::ServerDeleted);
        tokio::time::timeout(Duration::from_secs(1), subscription.disconnect.changed())
            .await
            .expect("1s 内必须收到断开信号")
            .expect("信号只需要送达一次");

        // 接收者仍在：Drop 之后登记才被清理。
        assert!(hub.is_current("server-1", &subscription.sender));
        let sender = subscription.sender.clone();
        drop(subscription);
        assert!(!hub.is_current("server-1", &sender));
    }

    // ---- 公开状态页快照：单飞（single-flight） ----

    fn snapshot(generated_at: i64) -> PublicStatusSnapshot {
        PublicStatusSnapshot {
            list: serde_json::json!({ "generated_at": generated_at }),
            list_bytes: axum::body::Bytes::new(),
            etag: crate::etag::strong_etag(format!("{generated_at}").as_bytes()),
            series: HashMap::new(),
        }
    }

    /// 重建期间 `clear()`（例如管理员改了公开页开关）不能被旧结果覆盖。
    ///
    /// 单飞 leader 在聚合开始前拿到 generation；期间 clear 递增 generation，
    /// leader 完成后发现 generation 变了就不写缓存。否则一次设置变更会被
    /// 重建中的旧快照「回填」，隐私开关最多晚 30 秒才生效。
    #[tokio::test]
    async fn clear_during_rebuild_does_not_get_overwritten_by_the_stale_snapshot() {
        let cache = PublicStatusCache::default();
        let build_cache = cache.clone();

        let stale = cache
            .get_or_build(move || async move {
                build_cache.clear();
                Ok::<_, AppError>(snapshot(1))
            })
            .await
            .expect("leader 仍能拿到自己构建的结果");
        assert_eq!(stale.list["generated_at"], 1);
        assert!(
            cache.get().is_none(),
            "重建期间的 clear 必须生效，旧快照不能回填缓存"
        );

        // 下一次请求重新构建并正常缓存。
        let fresh = cache
            .get_or_build(|| async { Ok::<_, AppError>(snapshot(2)) })
            .await
            .unwrap();
        assert_eq!(fresh.list["generated_at"], 2);
        assert_eq!(
            cache.get().unwrap().list["generated_at"],
            2,
            "clear 之后的新构建必须能写入缓存"
        );
    }

    /// 20 个并发请求只允许触发 **一次** 聚合；其余 19 个等同一个结果。
    #[tokio::test]
    async fn concurrent_requests_rebuild_the_public_status_snapshot_once() {
        use std::sync::atomic::AtomicUsize;

        let cache = PublicStatusCache::default();
        let attempts = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(20));

        let mut tasks = Vec::new();
        for _ in 0..20 {
            let cache = cache.clone();
            let attempts = attempts.clone();
            let barrier = barrier.clone();
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                cache
                    .get_or_build(|| async move {
                        attempts.fetch_add(1, Ordering::SeqCst);
                        // 模拟 1000 台冷缓存聚合：故意让 leader 慢，
                        // 等待者必须真的等同一个结果，而不是各自再算。
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Ok::<_, AppError>(snapshot(42))
                    })
                    .await
            }));
        }

        let mut results = Vec::new();
        for task in tasks {
            results.push(task.await.unwrap().expect("重建期间每个请求都要拿到结果"));
        }

        assert_eq!(
            attempts.load(Ordering::SeqCst),
            1,
            "20 个并发请求只能触发 1 次重建"
        );
        let (rebuilds, waited_hits, timeouts, failures) = cache.stats();
        assert_eq!(rebuilds, 1, "重建次数应为 1");
        assert_eq!(waited_hits, 19, "其余 19 个请求必须命中 leader 的结果");
        assert_eq!((timeouts, failures), (0, 0));
        for result in &results {
            assert_eq!(result.list["generated_at"], 42, "所有请求拿到同一份结果");
        }
    }

    /// 重建失败不缓存错误：下一次请求必须能重新尝试并成功。
    #[tokio::test]
    async fn rebuild_failure_is_not_cached_and_the_next_attempt_succeeds() {
        let cache = PublicStatusCache::default();

        let failed = cache
            .get_or_build(|| async {
                Err::<PublicStatusSnapshot, _>(AppError::Internal(anyhow::anyhow!("聚合失败")))
            })
            .await;
        assert!(failed.is_err(), "leader 必须收到真实错误");
        assert!(cache.get().is_none(), "失败的聚合绝不能写进缓存");

        let (rebuilds, waited_hits, timeouts, failures) = cache.stats();
        assert_eq!((rebuilds, waited_hits, timeouts), (0, 0, 0));
        assert_eq!(failures, 1, "失败次数必须计数");

        let ok = cache
            .get_or_build(|| async { Ok::<_, AppError>(snapshot(7)) })
            .await;
        assert!(ok.is_ok(), "失败之后的下一次请求仍要能成功");
        assert_eq!(cache.stats().0, 1, "第二次请求才是一次真正的重建");
        assert!(cache.get().is_some());
    }

    /// 等待者超时返回 503，而不是各自重算把数据库打穿；leader 完成后缓存照常可用。
    #[tokio::test]
    async fn waiter_times_out_with_503_instead_of_recomputing() {
        let cache = PublicStatusCache::with_wait(Duration::from_millis(50));
        let started = Arc::new(tokio::sync::Notify::new());

        let leader = {
            let cache = cache.clone();
            let started = started.clone();
            tokio::spawn(async move {
                cache
                    .get_or_build(|| async move {
                        started.notify_one();
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        Ok::<_, AppError>(snapshot(1))
                    })
                    .await
            })
        };
        started.notified().await;

        let error = match cache
            .get_or_build(|| async { Ok::<_, AppError>(snapshot(2)) })
            .await
        {
            Ok(_) => panic!("leader 仍占着锁时，等待者必须超时返回 503"),
            Err(error) => error,
        };
        match error {
            AppError::Coded { status, code, .. } => {
                assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
                assert_eq!(code, "public_status.overloaded");
            }
            other => panic!("必须是 503 public_status.overloaded，实际 {other:?}"),
        }
        assert_eq!(cache.stats().2, 1, "必须记录一次等待超时");

        assert!(leader.await.unwrap().is_ok());
        assert!(cache.get().is_some(), "leader 完成后缓存必须可用");
    }

    // ---- 概览流量快照缓存 ----

    fn traffic_snapshot(today: i64) -> TrafficSnapshot {
        TrafficSnapshot {
            traffic_today: today,
            ..Default::default()
        }
    }

    /// 命中条件只有 `days` 与 TTL：计费入账（generation 变化）不参与 key。
    ///
    /// 这是生产策略 A 的核心：持续上报时缓存仍能命中，代价是流量数字最多
    /// 陈旧一个 TTL。`clear()` 是管理员动作的显式失效，不用于常规写路径。
    #[tokio::test]
    async fn overview_cache_is_keyed_by_days_and_expires_by_ttl() {
        let cache = OverviewTrafficCache::with_ttl(Duration::from_millis(60));
        assert!(cache.get(7, None).is_none(), "空缓存必须 miss");
        cache.put(7, None, traffic_snapshot(1));

        assert_eq!(cache.get(7, None).unwrap().traffic_today, 1);
        assert_eq!(cache.get(7, None).unwrap().traffic_today, 1);
        cache.put(7, None, traffic_snapshot(2));
        assert_eq!(
            cache.get(7, None).unwrap().traffic_today,
            2,
            "同 days 覆盖旧值"
        );
        assert!(cache.get(30, None).is_none(), "days 不同必须 miss");

        cache.clear();
        assert!(cache.get(7, None).is_none(), "clear 之后必须 miss");

        cache.put(7, None, traffic_snapshot(3));
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert!(cache.get(7, None).is_none(), "超过 TTL 必须 miss");
        let (hits, misses) = cache.stats();
        assert_eq!(hits, 3, "三次命中");
        assert_eq!(misses, 4, "空缓存 / days 不同 / clear / TTL 各一次");
    }

    /// 缓存 key 必须包含服务器筛选，否则「先全量、后筛选」会串数据。
    ///
    /// 三种状态互不命中：`None`（不筛选）、`Some([a])`、`Some([])`（筛选到空集）；
    /// 同一组 id 换顺序仍命中同一条（调用方已排序，这里锁定语义）。
    #[tokio::test]
    async fn overview_cache_key_includes_the_server_filter() {
        let cache = OverviewTrafficCache::with_ttl(Duration::from_secs(12));
        let a = vec!["a".to_string()];
        let ab = vec!["a".to_string(), "b".to_string()];

        cache.put(7, None, traffic_snapshot(1000));
        cache.put(7, Some(&a), traffic_snapshot(100));
        cache.put(7, Some(&[]), TrafficSnapshot::default());

        assert_eq!(cache.get(7, None).unwrap().traffic_today, 1000);
        assert_eq!(cache.get(7, Some(&a)).unwrap().traffic_today, 100);
        assert_eq!(cache.get(7, Some(&[])).unwrap().traffic_today, 0);
        assert!(
            cache.get(7, Some(&ab)).is_none(),
            "没缓存过的服务器组合必须 miss"
        );
    }

    /// 条目上限：filtered 组合超过上限后仍能写入，且不会无限增长。
    #[tokio::test]
    async fn overview_cache_evicts_entries_above_the_cap() {
        let cache = OverviewTrafficCache::with_ttl(Duration::from_secs(12));
        for index in 0..(OVERVIEW_TRAFFIC_MAX_ENTRIES + 10) {
            let ids = vec![format!("server-{index}")];
            cache.put(7, Some(&ids), traffic_snapshot(index as i64));
        }
        let entries = cache
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len();
        assert!(
            entries <= OVERVIEW_TRAFFIC_MAX_ENTRIES,
            "缓存条目不能超过上限，实际 {entries}"
        );
        let last = vec![format!("server-{}", OVERVIEW_TRAFFIC_MAX_ENTRIES + 9)];
        assert!(
            cache.get(7, Some(&last)).is_some(),
            "最新写入的条目必须还在"
        );
    }

    /// 旧 `(days, generation)` key 的行为：generation 一变就 miss。
    ///
    /// 路由层用真实后台写入验证命中率；这里只锁定底层 lookup 的语义，
    /// 防止有人把 generation 又塞回生产 key。
    #[tokio::test]
    async fn generation_keyed_lookup_misses_when_generation_changes() {
        let cache = OverviewTrafficCache::with_ttl(Duration::from_secs(12));
        cache.put_generation_keyed(7, 1, traffic_snapshot(1));
        assert!(cache.get_generation_keyed(7, 1).is_some());
        assert!(
            cache.get_generation_keyed(7, 2).is_none(),
            "generation 变化必须 miss"
        );
        cache.put_generation_keyed(7, 2, traffic_snapshot(2));
        assert_eq!(cache.get_generation_keyed(7, 2).unwrap().traffic_today, 2);
    }

    /// `PIERWAVE_OVERVIEW_CACHE_SECS=0` 的禁用语义：永远不命中，也不占内存。
    #[tokio::test]
    async fn overview_cache_with_zero_ttl_never_hits() {
        let cache = OverviewTrafficCache::with_ttl(Duration::ZERO);
        assert!(cache.ttl().is_zero());
        cache.put(7, None, traffic_snapshot(1));
        assert!(cache.get(7, None).is_none());
        let (hits, misses) = cache.stats();
        assert_eq!((hits, misses), (0, 1));
    }

    /// 链路时延缓存：`hours` / `bucket` / 筛选三者任一不同都必须 miss。
    ///
    /// `None`（不筛选）与 `Some([])`（筛选到空集）也是不同 key；同一组 id
    /// 换顺序命中同一条（路由层已经排序去重）。
    #[tokio::test]
    async fn chain_health_cache_is_keyed_by_hours_bucket_and_filter() {
        let cache = ChainHealthCache::with_ttl(Duration::from_secs(30));
        let a = (vec!["a".to_string()], Vec::<String>::new());
        let ab = (vec!["a".to_string(), "b".to_string()], Vec::<String>::new());
        let empty = (Vec::<String>::new(), Vec::<String>::new());

        cache.put(24, 900, None, serde_json::json!({ "v": 1 }));
        cache.put(24, 900, Some(&a), serde_json::json!({ "v": 2 }));
        cache.put(24, 900, Some(&empty), serde_json::json!({ "v": 3 }));

        assert_eq!(cache.get(24, 900, None).unwrap()["v"], 1);
        assert_eq!(cache.get(24, 900, Some(&a)).unwrap()["v"], 2);
        assert_eq!(cache.get(24, 900, Some(&empty)).unwrap()["v"], 3);
        assert!(cache.get(1, 900, None).is_none(), "hours 不同必须 miss");
        assert!(cache.get(24, 300, None).is_none(), "bucket 不同必须 miss");
        assert!(
            cache.get(24, 900, Some(&ab)).is_none(),
            "没缓存过的筛选组合必须 miss"
        );
        // B7：同一个 id 从「存在」变成「未知」必须 miss——合并成一个集合时
        // 这两种情况完全一样，会拿到旧响应。
        let now_unknown = (Vec::<String>::new(), vec!["a".to_string()]);
        assert!(
            cache.get(24, 900, Some(&now_unknown)).is_none(),
            "「X 存在」与「X 未知」必须是不同 key"
        );

        let (hits, misses) = cache.stats();
        assert_eq!(hits, 3);
        assert_eq!(misses, 4);
    }

    /// 30 秒 TTL：过期后不再命中；`0` 关闭缓存。
    #[tokio::test]
    async fn chain_health_cache_expires_and_can_be_disabled() {
        let cache = ChainHealthCache::with_ttl(Duration::from_millis(30));
        cache.put(24, 900, None, serde_json::json!({ "v": 1 }));
        assert!(cache.get(24, 900, None).is_some());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(cache.get(24, 900, None).is_none(), "超过 TTL 必须 miss");

        let disabled = ChainHealthCache::with_ttl(Duration::ZERO);
        disabled.put(24, 900, None, serde_json::json!({ "v": 1 }));
        assert!(disabled.get(24, 900, None).is_none());
    }

    /// 链模板洞察缓存：列表与详情、24h 与 168h 必须是不同 key。
    #[tokio::test]
    async fn chain_template_insight_cache_is_keyed_by_template_and_hours() {
        let cache = ChainTemplateInsightCache::with_ttl(Duration::from_secs(30));
        cache.put(None, 0, serde_json::json!({ "v": "list" }));
        cache.put(Some("t1"), 24, serde_json::json!({ "v": "t1-24" }));
        cache.put(Some("t1"), 168, serde_json::json!({ "v": "t1-168" }));

        assert_eq!(cache.get(None, 0).unwrap()["v"], "list");
        assert_eq!(cache.get(Some("t1"), 24).unwrap()["v"], "t1-24");
        assert_eq!(cache.get(Some("t1"), 168).unwrap()["v"], "t1-168");
        assert!(cache.get(Some("t2"), 24).is_none(), "id 不同必须 miss");
        assert!(cache.get(Some("t1"), 12).is_none(), "hours 不同必须 miss");
        assert!(cache.get(None, 24).is_none(), "列表与详情不能共用 key");
    }

    /// 设置缓存：TTL 内多次请求只构建一次；保存后 `invalidate` 必须立刻
    /// 让下一请求读到新值。公开状态页 3 个 handler 共用这一份快照。
    #[tokio::test]
    async fn settings_cache_builds_once_and_invalidates_on_save() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        assert_eq!(SETTINGS_CACHE_TTL, Duration::from_secs(5));
        let cache = SettingsCache::with_ttl(Duration::from_secs(60));

        let first = cache.get_or_load(&db).await;
        assert_eq!(first.panel_name, "PierWave");
        assert_eq!(cache.builds(), 1, "首次请求构建一次");

        pierwave_domain::repo::settings::set(&db.pool, "panel_name", "Changed")
            .await
            .unwrap();
        let cached = cache.get_or_load(&db).await;
        assert_eq!(cached.panel_name, first.panel_name, "TTL 内返回缓存快照");
        for _ in 0..10 {
            let _ = cache.get_or_load(&db).await;
        }
        assert_eq!(cache.builds(), 1, "TTL 内 10 次请求不能重复打库");

        cache.invalidate();
        let fresh = cache.get_or_load(&db).await;
        assert_eq!(fresh.panel_name, "Changed", "保存后必须立刻读到新值");
        assert_eq!(cache.builds(), 2, "失效后只重建一次");
        db.pool.close().await;
    }

    /// Round6 P2-7：旧加载在 `invalidate` 之后完成时不得回填缓存。
    ///
    /// 复现：请求 A 开始加载旧设置（可控延迟），期间管理员保存设置并调用
    /// `invalidate`，然后 A 加载完成。旧实现会无条件 `put`，导致接下来数秒
    /// 公开状态 / 登录限流 / 备份开关 / PATCH 响应读到旧快照。
    #[tokio::test]
    async fn settings_cache_stale_load_after_invalidation_is_not_cached() {
        let cache = SettingsCache::with_ttl(Duration::from_secs(60));
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let task_cache = cache.clone();
        let task_started = started.clone();
        let task_release = release.clone();
        let loader = tokio::spawn(async move {
            task_cache
                .get_or_load_with(|| async move {
                    task_started.notify_one();
                    task_release.notified().await;
                    crate::routes::settings::Settings {
                        panel_name: "旧快照".into(),
                        ..Default::default()
                    }
                })
                .await
        });

        started.notified().await;
        // 加载进行中：管理员保存设置 → 失效缓存并把代次 +1。
        cache.invalidate();
        release.notify_one();
        let loaded = loader.await.unwrap();
        assert_eq!(loaded.panel_name, "旧快照", "当前请求仍拿到它加载的快照");
        assert_eq!(cache.builds(), 0, "失效之后完成的旧加载不能写入缓存");
        assert!(cache.get().is_none(), "缓存必须保持为空，等待新值加载");

        // 下一次请求重新加载新值并正常缓存。
        let fresh = cache
            .get_or_load_with(|| async {
                crate::routes::settings::Settings {
                    panel_name: "新快照".into(),
                    ..Default::default()
                }
            })
            .await;
        assert_eq!(fresh.panel_name, "新快照");
        assert_eq!(cache.builds(), 1, "新加载才写入缓存");
        assert_eq!(cache.get().unwrap().panel_name, "新快照");

        // 失效前完成的加载仍可正常写入（避免把代次保护做成永久拒绝写入）。
        let second = SettingsCache::with_ttl(Duration::from_secs(60));
        let loaded = second
            .get_or_load_with(|| async {
                crate::routes::settings::Settings {
                    panel_name: "正常写入".into(),
                    ..Default::default()
                }
            })
            .await;
        assert_eq!(loaded.panel_name, "正常写入");
        assert_eq!(second.builds(), 1);
        assert_eq!(second.get().unwrap().panel_name, "正常写入");
    }

    /// 备份上限：默认 2 GiB（覆盖 200 台 / 918 MB 的库），字节变量优先于
    /// 历史的 MB 变量，非法值逐级回落。
    #[test]
    fn backup_limit_defaults_to_2_gib_and_env_values_are_ordered() {
        assert_eq!(DEFAULT_MAX_BACKUP_BYTES, 2 * 1024 * 1024 * 1024);
        assert_eq!(
            max_backup_bytes_from_values(None, None),
            DEFAULT_MAX_BACKUP_BYTES
        );
        assert_eq!(
            max_backup_bytes_from_values(Some("3221225472"), None),
            3 * 1024 * 1024 * 1024,
            "PIERWAVE_BACKUP_MAX_BYTES 必须按字节生效"
        );
        assert_eq!(
            max_backup_bytes_from_values(Some("3221225472"), Some("1")),
            3 * 1024 * 1024 * 1024,
            "字节变量优先于 MB 变量"
        );
        assert_eq!(
            max_backup_bytes_from_values(None, Some("2048")),
            2 * 1024 * 1024 * 1024,
            "历史 MB 变量继续可用"
        );
        for invalid in ["", "0", "-1", "not-a-number", " "] {
            assert_eq!(
                max_backup_bytes_from_values(Some(invalid), Some("512")),
                512 * 1024 * 1024,
                "非法字节值必须回落到 MB：{invalid:?}"
            );
            assert_eq!(
                max_backup_bytes_from_values(Some(invalid), Some(invalid)),
                DEFAULT_MAX_BACKUP_BYTES,
                "两个变量都非法时回落默认值：{invalid:?}"
            );
        }
    }

    /// 30 秒 TTL + `0` 关闭缓存。
    #[tokio::test]
    async fn chain_template_insight_cache_expires_and_can_be_disabled() {
        let cache = ChainTemplateInsightCache::with_ttl(Duration::from_millis(30));
        cache.put(Some("t1"), 24, serde_json::json!({ "v": 1 }));
        assert!(cache.get(Some("t1"), 24).is_some());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(cache.get(Some("t1"), 24).is_none(), "超过 TTL 必须 miss");

        let disabled = ChainTemplateInsightCache::with_ttl(Duration::ZERO);
        disabled.put(Some("t1"), 24, serde_json::json!({ "v": 1 }));
        assert!(disabled.get(Some("t1"), 24).is_none());
    }
}
