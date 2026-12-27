use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;

use axum::extract::{ConnectInfo, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{Extensions, HeaderMap};
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use serde_json::json;

use pierwave_domain::models::SessionUser;
#[cfg(test)]
use pierwave_domain::models::User;
use pierwave_domain::user_telegram::{self as user_telegram_rules, NotificationKind};
use pierwave_domain::{password, repo, user_agent as ua};

use crate::auth::{clear_cookie, session_cookie, CurrentUser, SESSION_COOKIE};
use crate::error::{AppError, AppResult};
use crate::login_audit::RateLimitedAudit;
use crate::state::AppState;
use crate::throttle::{Key, LockoutScope, ThrottleKey};

#[derive(Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

/// 登录输入上限（UTF-8 字节数）。超限直接 400，不进入限流表、也不跑 Argon2。
pub const MAX_USERNAME_BYTES: usize = 128;

/// 未知用户（未被锁定/不限流时）也校验一次固定 Argon2 哈希，让两个分支的
/// 耗时接近，不能靠响应时间枚举用户名。
///
/// 哈希参数与 `Argon2::default()` 一致（Argon2id / m=19456 / t=2 / p=1）；
/// 明文是固定占位值，永远不会与任何用户密码匹配。
const DUMMY_PASSWORD_HASH: &str =
    "$argon2id$v=19$m=19456,t=2,p=1$hhAUHGk4U6vl32NSjMwJEw$1LtGMm6BVIeh1JMJY26qiPl/BntPvi+NduR7s+UL3Qo";

/// 凭据校验的统一入口；`None` 表示用户名不存在。
///
/// 先抽出可注入的 `verify` 版本：测试可以在纯函数层面断言「未知用户也调用了一次
/// 哈希校验」，不必依赖容易 flake 的耗时断言。
#[cfg(test)]
fn verify_credentials_with(
    user: Option<&User>,
    password: &str,
    verify: &mut dyn FnMut(&str, &str) -> bool,
) -> bool {
    match user {
        Some(user) => verify(password, &user.password_hash),
        // 未知用户也校验一次：耗时与「密码错误」接近，不能靠响应时间区分账号是否存在。
        None => {
            let _ = verify(password, DUMMY_PASSWORD_HASH);
            false
        }
    }
}

/// 把一次密码校验放到 blocking 线程池（Argon2 是 CPU + 内存敏感操作），并
/// 受全局并发名额约束。
///
/// 名额拿不到时返回 `Err(1)`（建议 1 秒后重试）：宁可让本次登录 429，也不能
/// 让并发 Argon2 占满内存/线程池。已锁定分支不得调用本函数（见 `login`）。
async fn verify_password_hash(state: &AppState, password: &str, hash: &str) -> Result<bool, u64> {
    let permit = state
        .login_verify_gate
        .clone()
        .try_acquire_owned()
        .map_err(|_| 1u64)?;
    #[cfg(test)]
    state
        .login_verify_attempts
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let password = password.to_string();
    let hash = hash.to_string();
    let verified =
        match tokio::task::spawn_blocking(move || password::verify(&password, &hash)).await {
            Ok(verified) => verified,
            Err(error) => {
                tracing::error!(error = %error, "登录密码校验的 blocking 任务失败");
                false
            }
        };
    drop(permit);
    Ok(verified)
}

/// 规范化后的客户端地址。
///
/// - IPv4-mapped IPv6（`::ffff:1.2.3.4`）统一成 IPv4，避免同一地址被当成
///   两个限流桶；
/// - 审计、登录设备与告警用完整地址（[`ClientAddr::to_ip_string`]）；
/// - 限流键对 IPv6 取 `/64` 前缀（[`ClientAddr::throttle_key`]）：一个 /64 里
///   的单地址可以随意轮换，按单地址计数等于给攻击者无限个免费桶。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientAddr(IpAddr);

impl ClientAddr {
    fn new(addr: IpAddr) -> Self {
        Self(normalize_ip(addr))
    }

    /// 审计、登录设备与告警里展示的地址（mapped 已转成 IPv4）。
    pub fn to_ip_string(self) -> String {
        self.0.to_string()
    }

    /// 限流键：IPv4 用地址本身；IPv6 聚合到 `/64` 前缀。
    ///
    /// 返回定长的 [`ThrottleKey`]（`IpAddr` 的紧凑表示），不再为每个请求
    /// 分配 `String`；IPv6 只保留高 64 位。
    pub fn throttle_key(self) -> ThrottleKey {
        ThrottleKey::from_ip(self.0)
    }
}

/// 可信反代网段（`PIERWAVE_TRUSTED_PROXIES`）。
///
/// 默认值只有回环：`127.0.0.0/8` 与 `::1/128`。**显式配置会替换默认值**，
/// 所以本机反代仍需把 `127.0.0.1` / `::1` 写进列表。私网 / link-local 不再
/// 被隐式信任——面板监听 LAN / VPN 时，任何能直连主控的内网机器都可以伪造
/// `X-Forwarded-For`，隐式信任会直接绕过 IP 限流。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedProxies {
    nets: Vec<IpCidr>,
}

impl TrustedProxies {
    /// 未配置 / 配置解析失败时的安全默认：只信回环。
    pub fn loopback_only() -> Self {
        Self {
            nets: vec![IpCidr::V4(0x7f00_0000, 8), IpCidr::V6(1, 128)],
        }
    }

    /// 解析逗号分隔的 IP / CIDR（IPv4 与 IPv6）。
    ///
    /// 空项（例如末尾多一个逗号）会被忽略；任何一段不是合法 IP/CIDR 都返回
    /// `None`，由调用方回落到 [`TrustedProxies::loopback_only`]。安全配置写错
    /// 时宁可只信回环，也不能把未预期的网段当成反代。
    pub fn parse(raw: &str) -> Option<Self> {
        let mut nets = Vec::new();
        for part in raw.split(',') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            nets.push(IpCidr::parse(part)?);
        }
        (!nets.is_empty()).then_some(Self { nets })
    }

    fn from_env_value(raw: Option<&str>) -> Self {
        match raw {
            None => {
                // 启动时固定提示（此时还没有请求，无法检测 XFF）：Docker 默认
                // 拓扑下访客共享网桥 IP，不设置这个变量就会全站共用一个限流桶。
                tracing::warn!(
                    "未配置 PIERWAVE_TRUSTED_PROXIES：只信任回环反代。Docker 默认拓扑下所有\
                     访客共享网桥 IP，登录限流 / 审计会按同一个 IP 计数；反代在网桥或内网时\
                     请把它的网段写入 PIERWAVE_TRUSTED_PROXIES / PIERWAVE_TRUSTED_PROXIES is \
                     unset: only loopback proxies are trusted. In the default Docker topology \
                     every visitor shares the bridge IP, so rate limits and audit logs collapse \
                     into one bucket; set it to the reverse proxy CIDR."
                );
                Self::loopback_only()
            }
            Some(raw) if raw.trim().is_empty() => {
                tracing::warn!(
                    "PIERWAVE_TRUSTED_PROXIES 为空：只信任回环反代；Docker 网桥 / 内网反代需要\
                     显式配置网段 / PIERWAVE_TRUSTED_PROXIES is empty: only loopback proxies \
                     are trusted; configure the Docker bridge or LAN proxy CIDR explicitly."
                );
                Self::loopback_only()
            }
            Some(raw) => match Self::parse(raw) {
                Some(parsed) => {
                    tracing::info!(
                        nets = parsed.nets.len(),
                        "PIERWAVE_TRUSTED_PROXIES 已生效：只采信这些网段转发的 X-Forwarded-For"
                    );
                    parsed
                }
                None => {
                    tracing::warn!(
                        "PIERWAVE_TRUSTED_PROXIES 解析失败（需要逗号分隔的 IP/CIDR），已回落到只信任回环"
                    );
                    Self::loopback_only()
                }
            },
        }
    }

    /// `ip` 是否落在可信反代网段内。
    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = normalize_ip(ip);
        self.nets.iter().any(|net| net.contains(ip))
    }
}

/// 进程内只读取一次环境变量：限流路径按请求调用，不能每次解析字符串。
static TRUSTED_PROXIES: OnceLock<TrustedProxies> = OnceLock::new();

pub fn trusted_proxies() -> &'static TrustedProxies {
    TRUSTED_PROXIES.get_or_init(|| {
        let raw = std::env::var("PIERWAVE_TRUSTED_PROXIES").ok();
        TrustedProxies::from_env_value(raw.as_deref())
    })
}

/// 启动时主动初始化一次，让生效策略/配置错误出现在启动日志里。
pub fn init_trusted_proxies() {
    let _ = trusted_proxies();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IpCidr {
    V4(u32, u8),
    V6(u128, u8),
}

impl IpCidr {
    fn parse(raw: &str) -> Option<Self> {
        let (addr_raw, prefix_raw) = match raw.split_once('/') {
            Some((addr, prefix)) => (addr.trim(), Some(prefix.trim())),
            None => (raw.trim(), None),
        };
        if addr_raw.is_empty() {
            return None;
        }
        let addr: IpAddr = addr_raw.parse().ok()?;
        match addr {
            IpAddr::V4(v4) => {
                let prefix = match prefix_raw {
                    Some(prefix) => prefix.parse::<u8>().ok()?,
                    None => 32,
                };
                if prefix > 32 {
                    return None;
                }
                Some(Self::V4(mask_v4(u32::from(v4), prefix), prefix))
            }
            IpAddr::V6(v6) => {
                // `::ffff:10.0.0.0/104` 与 `::ffff:10.0.0.1` 这类写法归一成 IPv4，
                // 与 `ClientAddr::new` 的 mapped 归一保持一致。
                if let Some(v4) = v6.to_ipv4_mapped() {
                    let prefix = match prefix_raw {
                        Some(prefix) => {
                            let prefix = prefix.parse::<u8>().ok()?;
                            if !(96..=128).contains(&prefix) {
                                return None;
                            }
                            prefix - 96
                        }
                        None => 32,
                    };
                    return Some(Self::V4(mask_v4(u32::from(v4), prefix), prefix));
                }
                let prefix = match prefix_raw {
                    Some(prefix) => prefix.parse::<u8>().ok()?,
                    None => 128,
                };
                if prefix > 128 {
                    return None;
                }
                Some(Self::V6(mask_v6(u128::from(v6), prefix), prefix))
            }
        }
    }

    fn contains(self, ip: IpAddr) -> bool {
        match (self, ip) {
            (Self::V4(base, prefix), IpAddr::V4(v4)) => mask_v4(u32::from(v4), prefix) == base,
            (Self::V6(base, prefix), IpAddr::V6(v6)) => mask_v6(u128::from(v6), prefix) == base,
            _ => false,
        }
    }
}

fn mask_v4(value: u32, prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        value & (!0u32 << (32 - prefix))
    }
}

fn mask_v6(value: u128, prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        value & (!0u128 << (128 - prefix))
    }
}

/// IPv4-mapped IPv6 与 IPv4 归一成同一个地址。
fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => ip,
        },
        IpAddr::V4(_) => ip,
    }
}

/// 客户端地址：从 `X-Forwarded-For` 的**最右**端往左解析，跳过可信代理。
///
/// 信任策略：直连对端不在 [`TrustedProxies`] 里就不采信任何 XFF（头可由它完全
/// 伪造）；只有可信反代转发的 XFF 才解析。`nginx $proxy_add_x_forwarded_for`
/// 把真实地址**追加**在最右，客户端自带的伪造值只会留在左侧，因此取第一段
/// 等于直接采信攻击者输入。
pub struct ClientIp(pub Option<ClientAddr>);

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = Infallible;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let addr = client_ip(&parts.headers, &parts.extensions);
        // 同一请求里可能还有别的代码要地址：缓存一次，避免重复解析 XFF。
        parts.extensions.insert(ResolvedClientAddr(addr));
        Ok(ClientIp(addr))
    }
}

/// 解析整条 XFF（可能有多条同名头），只返回能 `IpAddr::parse` 的段。
///
/// 解析失败的段直接忽略：它们既不能当限流键，也不能当审计 IP。
fn forwarded_chain(headers: &HeaderMap) -> Vec<IpAddr> {
    let mut chain = Vec::new();
    for value in headers.get_all("x-forwarded-for") {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for segment in raw.split(',') {
            let Ok(addr) = segment.trim().parse::<IpAddr>() else {
                continue;
            };
            chain.push(ClientAddr::new(addr).0);
        }
    }
    chain
}

/// 已解析的客户端地址，放在请求扩展里供同一请求内的后续中间件 / handler 复用。
///
/// 旧实现里 `ip_auth_throttle_middleware`、`api_token_middleware` 和
/// `ClientIp` 提取器会各自把整条 `X-Forwarded-For` 解析一遍；把结果缓存到
/// 扩展后，同一请求只解析一次。
#[derive(Debug, Clone, Copy)]
pub(crate) struct ResolvedClientAddr(pub Option<ClientAddr>);

pub(crate) fn client_ip(headers: &HeaderMap, extensions: &Extensions) -> Option<ClientAddr> {
    if let Some(cached) = extensions.get::<ResolvedClientAddr>() {
        return cached.0;
    }
    let peer = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    client_ip_with_peer(headers, peer)
}

/// 已知对端地址时的 IP 提取；WebSocket 升级拿不到 `ConnectInfo` 扩展时用。
///
/// 信任边界与 [`client_ip`] 完全一致：对端不是可信反代就无视 XFF，只有
/// [`TrustedProxies`] 里的地址（默认回环）转发的头才采信。
pub(crate) fn client_ip_with_peer(headers: &HeaderMap, peer: Option<IpAddr>) -> Option<ClientAddr> {
    client_ip_with_peer_and_proxies(headers, peer, trusted_proxies())
}

/// 可注入可信网段的版本：测试用它验证「显式 CIDR / 只信回环」两种策略，
/// 不依赖进程环境变量（测试并行时设置 env 会互相污染）。
fn client_ip_with_peer_and_proxies(
    headers: &HeaderMap,
    peer: Option<IpAddr>,
    proxies: &TrustedProxies,
) -> Option<ClientAddr> {
    let peer = peer.map(ClientAddr::new);

    // 直连对端不可信：XFF 一律不采信。
    if let Some(peer) = peer {
        if !proxies.contains(peer.0) {
            return Some(peer);
        }
    }

    // 从右往左：跳过可信代理，第一个不可信地址就是真实客户端。
    let chain = forwarded_chain(headers);
    if let Some(addr) = chain
        .iter()
        .rev()
        .copied()
        .find(|addr| !proxies.contains(*addr))
    {
        return Some(ClientAddr::new(addr));
    }
    // 整条链都可信：取最左（更靠近客户端的一端）。
    if let Some(addr) = chain.first().copied() {
        return Some(ClientAddr::new(addr));
    }

    // XFF 全不可用：退回连接对端地址；连对端都没有就返回 None，
    // 调用方据此跳过限流，而不是拿垃圾字符串当键。
    peer
}

/// UA 存库上限：够区分设备，又不给审计表塞一整段离谱的请求头。
const MAX_USER_AGENT_CHARS: usize = 512;

fn user_agent(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|value| value.to_str().ok())?
        .trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.chars().take(MAX_USER_AGENT_CHARS).collect())
}

/// 写进 sessions.ip / 告警里的 IP；没有可解析的地址时不落库，
/// 避免把占位符当真实 IP。
fn stored_ip(ip: Option<ClientAddr>) -> Option<String> {
    ip.map(ClientAddr::to_ip_string)
}

/// 登录失败审计：记用户名（含未知用户）、原因分类与 IP，**绝不记密码**。
async fn audit_login_failure(
    state: &AppState,
    user_id: Option<&str>,
    username: &str,
    ip: &str,
    reason: &str,
) {
    let target = user_id.unwrap_or(username);
    crate::audit::record_anonymous(
        state,
        user_id,
        "auth.login_failed",
        target,
        json!({
            "username": username,
            "reason": reason,
            "ip": ip,
        }),
    )
    .await;
}

/// 连续失败达到阈值时发一次 `login_failed`；渠道层再做冷却。
async fn maybe_alert_login_failure(state: &AppState, threshold: u32, username: &str, ip: &str) {
    if !state.login_watch.record_failure(
        username,
        threshold,
        crate::login_watch::LOGIN_FAILURE_WINDOW,
    ) {
        return;
    }
    crate::alerts::notify(
        state,
        crate::alerts::AlertKind::LoginFailed,
        username,
        "连续登录失败 / Repeated login failures",
        &format!(
            "用户 {username} 在 10 分钟内连续失败 {threshold} 次（最近 IP：{ip}）/ \
             User {username} failed {threshold} times within 10 minutes (latest IP: {ip})"
        ),
    )
    .await;
}

/// 登录 429 的统一收尾：已存在的账号写限流审计/告警（按 `(username, ip)` 去重），
/// 未知用户名保持静默；最后返回统一的 `auth.too_many_attempts`。
///
/// 锁定分支、请求预算超限、Argon2 并发名额耗尽都走这里：未知与存在账号
/// 在锁定后都是「不做密码校验、直接快速 429」，不会因是否跑过 Argon2 而
/// 产生可枚举的耗时差异。
async fn rate_limited_response(
    state: &AppState,
    known_user: bool,
    username: &str,
    ip_text: &str,
    ip_key: ThrottleKey,
    max_attempts: u32,
    retry_after: u64,
) -> AppError {
    if known_user {
        match state.login_audit.record_rate_limited(username, ip_key) {
            RateLimitedAudit::Record => {
                audit_login_failure(state, None, username, ip_text, "rate_limited").await;
            }
            RateLimitedAudit::Suppressed { attempts } => {
                tracing::debug!(
                    username,
                    attempts,
                    "限流登录审计已去重（5 分钟窗口内只写第一行）"
                );
            }
        }
        maybe_alert_login_failure(state, max_attempts, username, ip_text).await;
    }
    AppError::TooManyAttempts(retry_after)
}

pub async fn login(
    State(state): State<AppState>,
    ip: ClientIp,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<LoginRequest>,
) -> AppResult<(CookieJar, Json<serde_json::Value>)> {
    // 阈值每次登录都从设置表取一次：设置页改完不需要重启。
    let settings = state.settings.get_or_load(&state.db).await;
    let max_attempts = settings.login_max_attempts.clamp(1, 20) as u32;
    state.login_throttle.configure(
        max_attempts,
        settings.login_lock_secs.clamp(60, 86400) as u64,
    );
    state
        .login_throttle
        .configure_ip_lock(settings.login_ip_lock_enabled);

    // 先按 UTF-8 字节数卡上限：超长输入既不进限流表，也不跑 Argon2。
    if req.username.len() > MAX_USERNAME_BYTES {
        return Err(AppError::coded(
            "auth.username_too_long",
            Some(json!({ "max_bytes": MAX_USERNAME_BYTES })),
            format!(
                "用户名最多 {MAX_USERNAME_BYTES} 字节 / Username must be at most {MAX_USERNAME_BYTES} bytes"
            ),
        ));
    }
    password::validate_max_bytes(&req.password)?;

    let username = req.username.trim();
    // 限流键用 /64 聚合后的地址；审计/设备用完整地址。两者都来自同一份
    // 解析结果，伪造的 XFF 段既进不了计数，也写不进审计。
    let ip_key =
        ip.0.map(ClientAddr::throttle_key)
            .unwrap_or(ThrottleKey::Unknown);
    let ip_text =
        ip.0.map(ClientAddr::to_ip_string)
            .unwrap_or_else(|| "unknown".to_string());
    let key = Key::new(username, ip_key);

    // 用户查询放在占用额度之前：查询本身不跑 Argon2，提前不会绕开限流。
    let user = repo::users::find_by_username(&state.db.pool, username).await?;
    let is_admin = user.as_ref().is_some_and(|user| user.role == "admin");

    // 登录请求预算：按 IP（IPv6 按 /64）的固定窗口硬上限，与 IP 锁开关和失败
    // 桶完全独立。它数的是请求次数：同一 IP 轮换未知用户名也最多触发 N 次
    // Argon2；超限直接 429，在密码校验之前挡住。失败不会延长窗口（固定窗口，
    // 到点自动恢复）。
    if let Err(retry_after) = state.login_request_throttle.check(ip_key) {
        return Err(rate_limited_response(
            &state,
            user.is_some(),
            username,
            &ip_text,
            ip_key,
            max_attempts,
            retry_after,
        )
        .await);
    }

    // 所有用户名（存在、不存在、管理员）共享同一套失败桶，不再按身份另开
    // 独立 unknown 桶。否则「未知桶满 → 429，存在的错密码 → 401」本身就能
    // 枚举用户名；IP 桶是否生效只由设置开关决定，不因用户名存在性分支。
    //
    // 管理员仍然要防跨 IP 账号桶锁死：账号桶单独计数并检查，但只有管理员
    // 的正确密码可以绕过这一桶（错误密码与未知用户一样 429，仍受 pair/IP
    // 约束）。普通用户和未知用户名都按完整 Account 三维桶处理。
    let (login_retry_after, admin_account_only_retry_after) = if is_admin {
        let source = state
            .login_throttle
            .reserve(&key, LockoutScope::Source)
            .err();
        let account = if source.is_none() {
            state
                .login_throttle
                .reserve(&key, LockoutScope::AccountOnly)
                .err()
        } else {
            None
        };
        (source, account)
    } else {
        (
            state
                .login_throttle
                .reserve(&key, LockoutScope::Account)
                .err(),
            None,
        )
    };

    // 已被锁定的路径直接 429：未知、存在、管理员三类用户都不再跑 Argon2，
    // 都是同一条快速分支（状态码/响应体/耗时一致），锁定后无法靠重哈希
    // 放大 CPU/内存消耗，也不能用耗时枚举用户名。
    if let Some(retry_after) = login_retry_after {
        return Err(rate_limited_response(
            &state,
            user.is_some(),
            username,
            &ip_text,
            ip_key,
            max_attempts,
            retry_after,
        )
        .await);
    }

    // Argon2 是 CPU + 内存敏感操作：放到 blocking 线程池，避免占着 tokio
    // worker 导致其它请求 / 心跳在暴力尝试期间卡顿。未知用户仍校验固定
    // dummy 哈希，保持响应耗时接近，不能靠时间枚举用户名；并发名额由
    // `verify_password_hash` 的全局信号量限制，繁忙时 429 而不是排队堆内存。
    let password_hash = user
        .as_ref()
        .map(|user| user.password_hash.as_str())
        .unwrap_or(DUMMY_PASSWORD_HASH);
    let verified = match verify_password_hash(&state, &req.password, password_hash).await {
        Ok(verified) => verified,
        Err(retry_after) => {
            return Err(rate_limited_response(
                &state,
                user.is_some(),
                username,
                &ip_text,
                ip_key,
                max_attempts,
                retry_after,
            )
            .await);
        }
    };
    if !verified {
        // 管理员账号级桶已满时仍允许到密码校验这一步，但错误密码必须和
        // 其他用户名一样返回 429；正确密码（上面 verified=true）才放行。
        if let Some(retry_after) = admin_account_only_retry_after {
            return Err(rate_limited_response(
                &state,
                true,
                username,
                &ip_text,
                ip_key,
                max_attempts,
                retry_after,
            )
            .await);
        }
        // 未知用户失败不再写审计 / 告警：否则换用户名就能无限刷管理员
        // 告警和审计（P1）。普通密码错误与禁用账号的语义不变。
        if let Some(user) = user.as_ref() {
            audit_login_failure(&state, Some(&user.id), username, &ip_text, "bad_password").await;
            maybe_alert_login_failure(&state, max_attempts, username, &ip_text).await;
        }
        return Err(AppError::InvalidCredentials);
    }
    let Some(user) = user else {
        // 未知用户固定校验 dummy，恒为 false；正常不会走到这里。
        return Err(AppError::InvalidCredentials);
    };
    if user.status != "active" {
        audit_login_failure(&state, Some(&user.id), username, &ip_text, "disabled").await;
        maybe_alert_login_failure(&state, max_attempts, username, &ip_text).await;
        return Err(AppError::forbidden(
            "auth.account_disabled",
            None,
            "权限不足",
        ));
    }

    state.login_throttle.clear(&key);
    state.login_watch.clear(username);
    // 登录成功也是一次成功的认证：清掉该 IP 的 Bearer / Agent Hello 失败计数。
    if ip.0.is_some() {
        state.ip_throttle.clear(ip_key);
    }

    let ttl_secs = settings.session_ttl_secs();
    let secure_cookie = crate::auth::request_is_https(&headers);
    let agent = user_agent(&headers);
    let ip_value = stored_ip(ip.0);
    let (token, _) = repo::sessions::create_with_client(
        &state.db.pool,
        &user.id,
        ttl_secs,
        agent.as_deref(),
        ip_value.as_deref(),
    )
    .await?;

    // 成功登录后记录 IP；首次出现的 IP 触发一次 `login_new_ip`。
    let new_ip = match ip_value.as_deref() {
        Some(ip) => repo::login_ips::record(&state.db.pool, &user.id, ip, repo::now()).await?,
        None => false,
    };
    crate::audit::record(
        &state,
        &user,
        "auth.login",
        &user.id,
        json!({
            "ip": ip_value.clone(),
            "user_agent": agent.clone(),
            "new_ip": new_ip,
        }),
    )
    .await;
    if new_ip {
        let ip = ip_value.as_deref().unwrap_or("unknown");
        crate::alerts::notify(
            &state,
            crate::alerts::AlertKind::LoginNewIp,
            &user.id,
            "新 IP 登录 / New IP sign-in",
            &format!(
                "用户 {} 从新 IP {ip} 登录成功 / User {} signed in from a new IP {ip}",
                user.username, user.username
            ),
        )
        .await;
    }

    // 每次成功登录写一条明细（含 UA 解析结果与新 IP 标记）。登录历史是旁路：
    // 写失败只记日志，绝不把「已成功的登录」变成 500。
    let parsed_ua = ua::parse(agent.as_deref());
    let login_event_id = match repo::login_events::record(
        &state.db.pool,
        repo::login_events::NewLoginEvent {
            user_id: &user.id,
            ip: ip_value.as_deref(),
            user_agent: agent.as_deref(),
            browser: parsed_ua.browser,
            os: parsed_ua.os,
            is_new_ip: new_ip,
            created_at: repo::now(),
        },
    )
    .await
    {
        Ok(id) => Some(id),
        Err(error) => {
            tracing::warn!(
                user = %user.id,
                error = %error,
                "写登录历史失败（已忽略，不影响登录）"
            );
            None
        }
    };

    // 面向用户的新 IP 通知：只有绑定 / 开启偏好后才真正入队；写库失败只 warn。
    // payload 里只存打码后的 IP，避免完整地址进入 outbox。
    if new_ip {
        if let Some(event_id) = login_event_id.as_deref() {
            let ip = ip_value.as_deref().unwrap_or("unknown");
            crate::user_telegram::enqueue(
                &state,
                &user.id,
                NotificationKind::LoginNewIp,
                user_telegram_rules::login_dedupe_key(event_id),
                json!({
                    "ip": user_telegram_rules::mask_ip(ip),
                    "browser": parsed_ua.browser,
                    "os": parsed_ua.os,
                }),
            )
            .await;
        }
    }

    let body = json!({
        "user": SessionUser {
            id: user.id.clone(),
            username: user.username.clone(),
            role: user.role.clone(),
            short_code: user.short_code.clone(),
        }
    });
    Ok((
        jar.add(session_cookie(token, ttl_secs, secure_cookie)),
        Json(body),
    ))
}

pub async fn logout(
    State(state): State<AppState>,
    jar: CookieJar,
    user: Option<CurrentUser>,
    session: crate::auth::CurrentSession,
) -> AppResult<(CookieJar, Json<serde_json::Value>)> {
    if let Some(cookie) = jar.get(SESSION_COOKIE) {
        repo::sessions::delete_by_token(&state.db.pool, cookie.value()).await?;
        if let Some(user) = user {
            crate::audit::record(
                &state,
                &user.0,
                "auth.logout",
                &user.0.id,
                json!({
                    "session_id": session.0.map(|meta| meta.session_id),
                }),
            )
            .await;
        }
    }
    Ok((jar.add(clear_cookie()), Json(json!({ "ok": true }))))
}

pub async fn me(user: CurrentUser) -> Json<serde_json::Value> {
    Json(json!({
        "user": SessionUser {
            id: user.0.id,
            username: user.0.username,
            role: user.0.role,
            short_code: user.0.short_code,
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, HeaderValue, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::Value;
    use tower::ServiceExt;

    use pierwave_domain::Db;

    async fn base_state() -> AppState {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        repo::users::create(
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
        AppState::new(db, "web/dist")
    }

    async fn setup() -> (Router, AppState) {
        let state = base_state().await;
        let app = crate::app::router(state.clone());
        (app, state)
    }

    async fn login(
        app: &Router,
        username: &str,
        password: &str,
        forwarded_for: &str,
    ) -> (StatusCode, HeaderMap, Value) {
        login_with_proto(app, username, password, forwarded_for, None).await
    }

    /// 带自定义 User-Agent 的登录：验证登录历史里的浏览器 / 系统解析。
    async fn login_with_user_agent(
        app: &Router,
        username: &str,
        password: &str,
        forwarded_for: &str,
        user_agent: &str,
    ) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header("x-forwarded-for", forwarded_for)
                    .header(header::USER_AGENT, user_agent)
                    .body(Body::from(
                        json!({"username": username, "password": password}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn login_with_proto(
        app: &Router,
        username: &str,
        password: &str,
        forwarded_for: &str,
        forwarded_proto: Option<&str>,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/auth/login")
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-forwarded-for", forwarded_for);
        if let Some(proto) = forwarded_proto {
            builder = builder.header("x-forwarded-proto", proto);
        }
        let response = app
            .clone()
            .oneshot(
                builder
                    .body(Body::from(
                        json!({"username": username, "password": password}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, body)
    }

    #[tokio::test]
    async fn login_sets_secure_cookie_when_forwarded_https() {
        let (app, _state) = setup().await;
        let (status, headers, body) =
            login_with_proto(&app, "admin", "devpass", "203.0.113.10", Some("https")).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let cookie = headers
            .get(header::SET_COOKIE)
            .expect("登录成功必须 Set-Cookie")
            .to_str()
            .unwrap();
        assert!(
            cookie.contains("Secure"),
            "HTTPS 反代下必须加 Secure：{cookie}"
        );
        assert!(cookie.contains("HttpOnly"), "{cookie}");
        assert!(cookie.contains("SameSite=Lax"), "{cookie}");
    }

    #[tokio::test]
    async fn login_cookie_is_not_secure_on_plain_http() {
        let (app, _state) = setup().await;
        let (status, headers, body) =
            login_with_proto(&app, "admin", "devpass", "203.0.113.11", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let cookie = headers
            .get(header::SET_COOKIE)
            .expect("登录成功必须 Set-Cookie")
            .to_str()
            .unwrap();
        assert!(
            !cookie.contains("Secure"),
            "纯 HTTP 不能加 Secure，否则本地登录失效：{cookie}"
        );
    }

    #[tokio::test]
    async fn five_failures_lock_the_login_and_return_retry_after() {
        let (app, _state) = setup().await;
        let ip = "203.0.113.9";

        for _ in 0..5 {
            let (status, _, body) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(body["error"], "用户名或密码错误");
        }

        let (status, headers, body) = login(&app, "admin", "wrong-password", ip).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        let retry_after = headers
            .get(header::RETRY_AFTER)
            .expect("429 必须带 Retry-After")
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert!(
            (1..=900).contains(&retry_after),
            "Retry-After 不合理：{retry_after}"
        );
        assert!(body["error"].as_str().unwrap().contains("尝试过于频繁"));

        // 锁定期内即使密码正确也直接 429，不再验密码。
        let (status, _, _) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn successful_login_clears_the_failure_counter() {
        let (app, _state) = setup().await;
        let ip = "198.51.100.23";

        for _ in 0..4 {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 计数已清零：再错 4 次仍不到阈值，第 5 次用正确密码能登录成功。
        for _ in 0..4 {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "成功登录后必须把失败计数清零：{body}"
        );
    }

    /// 并发错误密码：原子占用保证最多 `login_max_attempts` 个请求进入 Argon2，
    /// 其余直接 429；每个请求（失败或限流）只写一条审计，不双写。
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_wrong_passwords_are_capped_by_atomic_reservation() {
        let (app, state) = setup().await;
        let ip = "203.0.113.150";
        let attempts = 12usize;

        let futures = (0..attempts).map(|_| {
            let app = app.clone();
            async move {
                let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
                status
            }
        });
        let statuses = futures_util::future::join_all(futures).await;

        let mut unauthorized = 0usize;
        let mut limited = 0usize;
        for status in statuses {
            match status {
                StatusCode::UNAUTHORIZED => unauthorized += 1,
                StatusCode::TOO_MANY_REQUESTS => limited += 1,
                other => panic!("并发登录出现意外状态：{other}"),
            }
        }
        assert!(
            unauthorized <= 5,
            "threshold=5 时最多 5 个请求能进入密码校验，实际 {unauthorized}"
        );
        assert_eq!(
            unauthorized + limited,
            attempts,
            "每个请求必须落到 401 或 429"
        );
        assert_eq!(limited, attempts - unauthorized);

        // 审计：失败仍逐条记录（bad_password），限流按 5 分钟窗口去重，
        // 所以所有 429 只会留下第一条 rate_limited。
        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        let mut bad_password = 0usize;
        let mut rate_limited = 0usize;
        for item in &page.items {
            let reason = item
                .detail
                .as_ref()
                .and_then(|detail| detail["reason"].as_str())
                .unwrap_or_default();
            match reason {
                "bad_password" => bad_password += 1,
                "rate_limited" => rate_limited += 1,
                other => panic!("意外的登录失败分类：{other}"),
            }
        }
        assert_eq!(bad_password, unauthorized, "密码错误必须逐条记录");
        assert_eq!(
            rate_limited,
            usize::from(limited > 0),
            "同一 (username, ip) 的 429 审计在 5 分钟窗口内只写一条"
        );
        assert_eq!(
            page.items.len(),
            bad_password + rate_limited,
            "除第一条 rate_limited 外，其余 429 不应写审计"
        );
    }

    /// 同一 `(username, ip)` 被锁后持续打 429：审计只在窗口内写第一行，
    /// 攻击者无法再靠重试放大审计表。
    #[tokio::test]
    async fn rate_limited_audit_is_deduped_after_the_first_row() {
        let (app, state) = setup().await;
        let ip = "203.0.113.160";

        for _ in 0..5 {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        for _ in 0..20 {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        }

        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        let reasons: Vec<&str> = page
            .items
            .iter()
            .map(|item| {
                item.detail
                    .as_ref()
                    .and_then(|detail| detail["reason"].as_str())
                    .unwrap_or_default()
            })
            .collect();
        assert_eq!(
            reasons
                .iter()
                .filter(|reason| **reason == "bad_password")
                .count(),
            5,
            "密码错误必须逐条记录：{reasons:?}"
        );
        assert_eq!(
            reasons
                .iter()
                .filter(|reason| **reason == "rate_limited")
                .count(),
            1,
            "20 次 429 只能写一条限流审计：{reasons:?}"
        );
        assert_eq!(page.items.len(), 6, "{reasons:?}");

        let limited = page
            .items
            .iter()
            .find(|item| {
                item.detail
                    .as_ref()
                    .and_then(|detail| detail["reason"].as_str())
                    == Some("rate_limited")
            })
            .unwrap();
        let detail = limited.detail.as_ref().unwrap();
        assert_eq!(detail["username"], "admin");
        assert_eq!(detail["ip"], ip);
        assert!(
            !detail.to_string().contains("wrong-password"),
            "审计不能记录密码：{detail}"
        );
    }

    /// 去重按 `(username, ip_key)` 分桶：换了 IP 就是新的窗口；同时
    /// `bad_password` 不受去重影响，每次失败都要留下证据。
    #[tokio::test]
    async fn rate_limited_dedupe_is_per_key_and_keeps_every_bad_password() {
        let (app, state) = setup().await;
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "bob".into(),
                password: "bobpass123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        // 账号级桶按用户名跨 IP 聚合；用两个不同用户名才能看到两个 key 各自
        // 首次 429 的审计，而不是第二个 IP 立刻被前一个用户名的账号桶拒绝。
        let locked = [("admin", "203.0.113.171"), ("bob", "203.0.113.172")];

        for (username, ip) in locked {
            for _ in 0..5 {
                let (status, _, _) = login(&app, username, "wrong-password", ip).await;
                assert_eq!(status, StatusCode::UNAUTHORIZED);
            }
            // 第一个 IP 的 429 写一行；同 IP 后续 429 全部去重。
            for _ in 0..3 {
                let (status, _, _) = login(&app, username, "wrong-password", ip).await;
                assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
            }
        }

        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        let mut bad_password = 0usize;
        let mut rate_limited = 0usize;
        for item in &page.items {
            match item
                .detail
                .as_ref()
                .and_then(|detail| detail["reason"].as_str())
            {
                Some("bad_password") => bad_password += 1,
                Some("rate_limited") => rate_limited += 1,
                other => panic!("意外的登录失败分类：{other:?}"),
            }
        }
        assert_eq!(bad_password, 10, "每次密码错误都要单独记录");
        assert_eq!(
            rate_limited, 2,
            "两个 (username, ip) 键各自写第一条，不能共用一个窗口"
        );
    }

    /// 唯一管理员不能被分布式失败锁在门外：账号级跨 IP 桶不参与，
    /// 但 (用户名, IP) 与 IP 桶仍然生效。
    #[tokio::test]
    async fn sole_admin_is_not_locked_out_by_distributed_failures() {
        let (app, _state) = setup().await;

        // 同一个用户名先后从两个 IP 失败 5 次：普通账号会被账号级桶锁住。
        for ip in ["203.0.113.201", "203.0.113.201", "203.0.113.201"] {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        for ip in ["203.0.113.202", "203.0.113.202"] {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }

        // 第三个 IP 用正确密码必须能进来。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.203").await;
        assert_eq!(
            status,
            StatusCode::OK,
            "最后一个管理员不能被跨 IP 的失败次数锁死：{body}"
        );
    }

    /// 唯一管理员仍然受单来源限流：同 IP 连续失败后，正确密码也要 429。
    #[tokio::test]
    async fn sole_admin_still_locks_per_source_ip() {
        let (app, _state) = setup().await;
        let ip = "203.0.113.210";
        for _ in 0..5 {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (status, _, _) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "单来源仍然必须在阈值后 429"
        );

        // 换一个未被锁定的来源，正确密码仍可登录（管理员保留自救入口）。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.211").await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 设置页关闭 IP 级锁定后：不同用户名在同一 IP 的失败不再锁整个 IP；
    /// 同一用户的账号级锁定仍保留。管理员从同一 IP 也能登录。
    #[tokio::test]
    async fn disabling_ip_lock_stops_cross_account_ip_lockout_but_keeps_account_lock() {
        let (app, state) = setup().await;
        let names = ["user-a", "user-b", "user-c", "user-d", "user-e"];
        for name in names {
            repo::users::create(
                &state.db.pool,
                repo::users::NewUser {
                    username: name.into(),
                    password: "password123".into(),
                    role: "user".into(),
                    quota_bytes: None,
                    rule_template_id: None,
                    subscription_template_id: None,
                },
            )
            .await
            .unwrap();
        }
        repo::settings::set(&state.db.pool, "login_ip_lock_enabled", "0")
            .await
            .unwrap();
        state.settings.invalidate();

        let shared_ip = "203.0.113.230";
        for name in names {
            let (status, _, body) = login(&app, name, "wrong-password", shared_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "admin", "devpass", shared_ip).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "关闭 IP 级锁定后，同 IP 其它账号失败不能锁住管理员：{body}"
        );

        // 同一个用户名在另一个 IP 上继续错：账号级桶仍应锁定它。user-a 之前
        // 已经失败过 1 次，再错 4 次到阈值，下一次开始 429。
        let locked_ip = "203.0.113.231";
        for _ in 0..4 {
            let (status, _, body) = login(&app, "user-a", "wrong-password", locked_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "user-a", "wrong-password", locked_ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "账号级锁定仍保留：{body}"
        );
        let (status, _, _) = login(&app, "user-a", "password123", locked_ip).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        // 但同一 IP 的管理员不受连坐。
        let (status, _, body) = login(&app, "admin", "devpass", locked_ip).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 有第二个管理员时，管理员账号仍不做跨 IP 账号锁：多 IP 失败不能锁死
    /// 管理员；同一来源 IP 仍然在阈值后 429。普通用户保持原跨 IP 策略。
    #[tokio::test]
    async fn multiple_admins_never_use_account_wide_lockout() {
        let (app, state) = setup().await;
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "admin2".into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();

        // 两个 IP 合计 5 次失败：普通账号会触发跨 IP 的账号级锁定。
        for ip in ["203.0.113.221", "203.0.113.221", "203.0.113.221"] {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        for ip in ["203.0.113.222", "203.0.113.222"] {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }

        // 第三个 IP 用正确密码仍能登录：多管理员场景也不能跨 IP 锁管理员。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.223").await;
        assert_eq!(
            status,
            StatusCode::OK,
            "多个管理员时也不能对管理员做跨 IP 账号锁定：{body}"
        );

        // 同一个来源 IP 连续失败仍然锁定（正确密码也 429）。
        let locked_ip = "203.0.113.224";
        for _ in 0..5 {
            let (status, _, _) = login(&app, "admin", "wrong-password", locked_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (status, _, _) = login(&app, "admin", "devpass", locked_ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "同一来源 IP 在阈值后必须 429"
        );
        // 另一个未锁定的来源仍可登录（管理员保留自救入口）。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.225").await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 普通用户保持原策略：跨 IP 的账号级锁定仍然生效。
    #[tokio::test]
    async fn regular_users_keep_the_account_wide_lockout() {
        let (app, state) = setup().await;
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();

        for ip in ["203.0.113.231", "203.0.113.231", "203.0.113.231"] {
            let (status, _, _) = login(&app, "alice", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        for ip in ["203.0.113.232", "203.0.113.232"] {
            let (status, _, _) = login(&app, "alice", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }

        let (status, _, _) = login(&app, "alice", "password123", "203.0.113.233").await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "普通用户的跨 IP 账号级锁定必须保留"
        );
    }

    #[tokio::test]
    async fn unknown_users_are_counted_without_leaking_existence() {
        let (app, _state) = setup().await;
        let ip = "192.0.2.44";

        for _ in 0..5 {
            let (status, _, body) = login(&app, "nobody-here", "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                body["error"], "用户名或密码错误",
                "未知用户不能返回可区分的错误"
            );
        }
        let (status, _, body) = login(&app, "nobody-here", "whatever", ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "桶满后与存在用户超限一致，同为 429（不再用 401 暴露用户名不存在）"
        );
        assert_eq!(body["code"], "auth.too_many_attempts", "{body}");

        // 换一个 IP 用真实账号但密码错：首个失败的响应与未知用户完全一致。
        let (status, _, body) = login(&app, "admin", "wrong-password", "192.0.2.99").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "用户名或密码错误");
    }

    /// 不存在用户的失败不能通过共享 IP 桶把同 IP 的真实管理员锁死；
    /// 同一 (用户名, IP) 的暴力尝试仍然按阈值 429。
    #[tokio::test]
    async fn unknown_user_failures_do_not_lock_admin_on_shared_ip() {
        let (app, _state) = setup().await;
        let ip = "203.0.113.240";

        // 同一不存在用户名连续错 5 次：该 (用户名, IP) 被限流。
        for _ in 0..5 {
            let (status, _, body) = login(&app, "nobody-here", "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "nobody-here", "whatever", ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "未知用户名桶满后与存在用户超限一致返回 429：{body}"
        );
        assert_eq!(body["code"], "auth.too_many_attempts", "{body}");

        // 共享 IP 上真实管理员用正确密码仍可登录。
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "不存在用户的失败不能锁死同 IP 管理员：{body}"
        );

        // 匿名者轮换 5 个不存在用户名，同样不能锁住共享 IP 上的管理员。
        let ip2 = "203.0.113.241";
        for index in 0..5 {
            let (status, _, _) = login(&app, &format!("ghost-{index}"), "whatever", ip2).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (status, _, body) = login(&app, "admin", "devpass", ip2).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "匿名轮换用户名不能锁死共享 IP 管理员：{body}"
        );
    }

    /// P1：不存在用户名不再写审计 / 发管理员告警；轮换用户名由独立的 IP 桶
    /// 在阈值处直接 429，且同 IP 的真实管理员不受影响。
    #[tokio::test]
    async fn unknown_users_are_silent_and_ip_capped_across_usernames() {
        use std::sync::Arc;

        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        repo::users::create(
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
        let mut state = AppState::new(db, "web/dist");
        let transport = Arc::new(crate::alerts::RecordingTransport::default());
        state.alerts = crate::alerts::Alerts::new(transport.clone());
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let app = crate::app::router(state.clone());
        repo::settings::set(&state.db.pool, "login_ip_lock_enabled", "1")
            .await
            .unwrap();
        state.settings.invalidate();
        let ip = "203.0.113.246";

        // 开启 IP 级锁定后，5 个不同用户名失败会耗尽共享 IP 桶；
        // 未知与存在用户随后都返回 429，仍然不写审计 / 告警。
        for index in 0..5 {
            let (status, _, body) = login(&app, &format!("ghost-{index}"), "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "ghost-5", "whatever", ip).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "auth.too_many_attempts", "{body}");

        // 不写审计（包括耗尽后返回的 401），也不发管理员告警。
        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        assert!(
            page.items.is_empty(),
            "未知用户失败 / 超限不能写审计：{:?}",
            page.items
        );
        transport
            .assert_no_more(0, std::time::Duration::from_millis(100))
            .await;

        // 已锁定 IP 的真实管理员同样返回 429（IP 级锁定的设置语义）；
        // 换一个未锁定的来源仍可用正确密码登录，证明管理员自救入口存在。
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "开启 IP 级锁定后同 IP 管理员也受共享 IP 桶约束：{body}"
        );
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.248").await;
        assert_eq!(status, StatusCode::OK, "另一个未锁定 IP 应可登录：{body}");
        // 原 IP 的共享桶仍在锁定期；新 IP 上的未知用户名仍是正常 401。
        let (status, _, _) = login(&app, "ghost-after-clear", "whatever", ip).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        let (status, _, body) = login(&app, "ghost-other-ip", "whatever", "203.0.113.248").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

        // 普通 bad_password 仍逐条审计并触发 login_failed 告警。
        for _ in 0..5 {
            let (status, _, _) = login(&app, "admin", "wrong-password", "203.0.113.247").await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let mut login_failed_alert = None;
        for _ in 0..500 {
            if let Some(alert) = transport
                .sent()
                .into_iter()
                .find(|alert| alert.kind == "login_failed")
            {
                login_failed_alert = Some(alert);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let alert = login_failed_alert.expect("普通 bad_password 达到阈值必须发 login_failed 告警");
        assert_eq!(alert.kind, "login_failed");
        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        let reasons: Vec<String> = page
            .items
            .iter()
            .map(|item| {
                item.detail
                    .as_ref()
                    .and_then(|detail| detail["reason"].as_str())
                    .unwrap_or_default()
                    .to_string()
            })
            .collect();
        assert_eq!(
            reasons
                .iter()
                .filter(|reason| reason.as_str() == "bad_password")
                .count(),
            5,
            "真实 bad_password 仍逐条审计：{reasons:?}"
        );
        assert_eq!(
            reasons
                .iter()
                .filter(|reason| reason.as_str() == "rate_limited")
                .count(),
            1,
            "同 IP 正确密码被 IP 锁拒绝时写一条限流审计：{reasons:?}"
        );
    }

    /// 同一用户名 5 次失败后：未知与存在的用户名都返回 429、响应体一致。
    /// 不同用户名在 IP 锁关闭时不会互相连坐（默认关闭），不会误锁管理员。
    #[tokio::test]
    async fn exhausted_unknown_bucket_matches_known_locked_response() {
        let (app, state) = setup().await;
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "bob".into(),
                password: "bobpass123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let ip = "203.0.113.149";
        // 不同用户名各错一次：默认 IP 锁关闭，不应把整个 IP 锁住；
        // 未知与存在的首个失败都是 401 + 同样的响应体。
        for index in 0..5 {
            let (status, _, body) = login(&app, &format!("ghost-{index}"), "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "ghost-final", "whatever", ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        let (status, _, body) = login(&app, "admin", "wrong-password", ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

        // 未知用户所有失败都不写审计。
        let page = repo::audit::page(
            &state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["auth.login_failed".into()],
                ..Default::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
        assert!(
            page.items.iter().all(|item| {
                item.detail
                    .as_ref()
                    .and_then(|detail| detail["username"].as_str())
                    != Some("ghost-final")
            }),
            "{:?}",
            page.items
        );

        // 同一用户名连错 6 次：未知和存在用户的 429 响应体完全一致。
        let ghost_ip = "203.0.113.153";
        for _ in 0..5 {
            let (status, _, _) = login(&app, "ghost-same", "whatever", ghost_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (unknown_status, _, unknown_body) =
            login(&app, "ghost-same", "whatever", ghost_ip).await;
        assert_eq!(
            unknown_status,
            StatusCode::TOO_MANY_REQUESTS,
            "{unknown_body}"
        );

        let bob_ip = "203.0.113.154";
        for _ in 0..5 {
            let (status, _, _) = login(&app, "bob", "wrong-password", bob_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        let (known_status, _, known_body) = login(&app, "bob", "wrong-password", bob_ip).await;
        assert_eq!(known_status, StatusCode::TOO_MANY_REQUESTS, "{known_body}");
        // retry_after_secs 是向下取整的剩余秒数，两次请求跨秒边界时可以差 1；
        // 可区分的是 code / error / HTTP 状态，必须一致。
        assert_eq!(unknown_body["code"], known_body["code"]);
        assert_eq!(unknown_body["error"], known_body["error"]);
        assert!(unknown_body["params"]["retry_after_secs"].is_number());
        assert!(known_body["params"]["retry_after_secs"].is_number());

        // 默认关 IP 锁后，管理员仍能从上面的共享 IP 登录。
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 开启 IP 级锁定时：未知用户名与存在用户（含管理员）共用同一 IP 桶，
    /// 状态码一致；换 IP 仍可自救。
    #[tokio::test]
    async fn ip_lock_unifies_unknown_and_known_accounts() {
        let (app, state) = setup().await;
        repo::settings::set(&state.db.pool, "login_ip_lock_enabled", "1")
            .await
            .unwrap();
        state.settings.invalidate();
        let ip = "203.0.113.155";
        for index in 0..5 {
            let (status, _, body) = login(&app, &format!("ghost-{index}"), "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (unknown_status, _, unknown_body) = login(&app, "ghost-final", "whatever", ip).await;
        let (known_status, _, known_body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            unknown_status,
            StatusCode::TOO_MANY_REQUESTS,
            "{unknown_body}"
        );
        assert_eq!(known_status, StatusCode::TOO_MANY_REQUESTS, "{known_body}");
        assert_eq!(unknown_status, known_status);
        // retry_after_secs 可以因跨秒差 1；状态码 / code / error 必须一致。
        assert_eq!(unknown_body["code"], known_body["code"]);
        assert_eq!(unknown_body["error"], known_body["error"]);
        assert!(unknown_body["params"]["retry_after_secs"].is_number());
        assert!(known_body["params"]["retry_after_secs"].is_number());
        // 管理员从另一个未锁定 IP 的正确密码仍能登录。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.156").await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 已锁定分支（普通/未知）直接 429，不再做任何 Argon2 校验：用可注入的
    /// 校验次数做确定性断言，避免依赖易抖动的精确毫秒；同时确认正常错误密码
    /// 仍会真的跑一次 Argon2（耗时下限 + 计数）。
    #[tokio::test]
    async fn locked_branch_returns_fast_429_without_rehashing() {
        use std::sync::atomic::Ordering;

        let (app, state) = setup().await;
        let ip = "203.0.113.151";
        for _ in 0..5 {
            let (status, _, body) = login(&app, "ghost-locked", "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let after_failures = state.login_verify_attempts.load(Ordering::SeqCst);
        assert_eq!(
            after_failures, 5,
            "未锁定的未知用户名失败每次各跑一次 dummy 校验"
        );

        for _ in 0..20 {
            let (status, _, body) = login(&app, "ghost-locked", "whatever", ip).await;
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
            assert_eq!(body["code"], "auth.too_many_attempts", "{body}");
        }
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            after_failures,
            "锁定分支不能再触发任何密码校验（dummy 或真实）"
        );

        // 存在的管理员锁在同一来源后同样不再重哈希（即使密码正确也直接 429）。
        let known_ip = "203.0.113.152";
        for _ in 0..5 {
            let (status, _, body) = login(&app, "admin", "wrong-password", known_ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let before_locked_known = state.login_verify_attempts.load(Ordering::SeqCst);
        for _ in 0..10 {
            let (status, _, body) = login(&app, "admin", "devpass", known_ip).await;
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
            assert_eq!(body["code"], "auth.too_many_attempts", "{body}");
        }
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before_locked_known,
            "已锁定的管理员分支也不能重哈希"
        );

        // 正常错误密码路径仍必须真的跑一次 Argon2（不能被限流改成提前返回）。
        // 用普通成员验证（管理员账号桶此时已跨 IP 锁定，错误密码会按设计 429）。
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "member-bad".into(),
                password: "memberpass123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let before_normal_bad = state.login_verify_attempts.load(Ordering::SeqCst);
        let started = std::time::Instant::now();
        let (status, _, _) = login(&app, "member-bad", "wrong-password", "203.0.113.153").await;
        let known_bad = started.elapsed();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before_normal_bad + 1,
            "正常错误密码必须进入一次真实 Argon2 校验"
        );
        assert!(
            known_bad >= std::time::Duration::from_millis(5),
            "正常错误密码必须真的花时间在 Argon2 上：{known_bad:?}"
        );
    }

    /// 同一 IP 轮换未知用户名：请求预算在哈希前 429，未知/存在响应一致；
    /// 换一个 IP 不受影响，管理员仍可登录。预算与 `login_ip_lock_enabled` 无关。
    #[tokio::test]
    async fn rotating_unknown_usernames_hit_the_ip_request_budget_before_hashing() {
        use std::sync::atomic::Ordering;

        let state = base_state().await.with_login_request_budget(3);
        let app = crate::app::router(state.clone());
        let ip = "203.0.113.181";

        for index in 0..3 {
            let (status, _, body) = login(&app, &format!("ghost-{index}"), "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let after_allowed = state.login_verify_attempts.load(Ordering::SeqCst);
        assert_eq!(
            after_allowed, 3,
            "预算内的未知用户名每次各跑一次 dummy 校验"
        );

        for index in 3..10 {
            let (status, _, body) = login(&app, &format!("ghost-{index}"), "whatever", ip).await;
            assert_eq!(
                status,
                StatusCode::TOO_MANY_REQUESTS,
                "第 {index} 次超过预算必须 429：{body}"
            );
            assert_eq!(body["code"], "auth.too_many_attempts", "{body}");
        }
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            after_allowed,
            "超预算请求在 Argon2 之前就被拒绝，不能再触发哈希"
        );

        // 同 IP 的真实账号同样在预算处 429（未知/存在响应形状一致），且不再哈希。
        let (unknown_status, _, unknown_body) = login(&app, "ghost-after", "whatever", ip).await;
        let (known_status, _, known_body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(unknown_status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(known_status, StatusCode::TOO_MANY_REQUESTS, "{known_body}");
        assert_eq!(unknown_body["code"], known_body["code"]);
        assert_eq!(unknown_body["error"], known_body["error"]);
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            after_allowed,
            "预算耗尽后即使密码正确也不能进入 Argon2"
        );

        // 换 IP 不受该 IP 的预算影响：正常管理员登录不回归。
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.182").await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// 预算按 IPv6 /64 聚合：同一 /64 内轮换地址不能换出新预算。
    #[tokio::test]
    async fn login_request_budget_aggregates_ipv6_by_64_prefix() {
        let state = base_state().await.with_login_request_budget(2);
        let app = crate::app::router(state.clone());

        for (index, ip) in ["2001:db8:1:2::1", "2001:db8:1:2::2"]
            .into_iter()
            .enumerate()
        {
            let (status, _, body) = login(&app, &format!("ghost-v6-{index}"), "whatever", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        }
        let (status, _, body) = login(&app, "ghost-v6-3", "whatever", "2001:db8:1:2::3").await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "同一 /64 内换地址不能绕过预算：{body}"
        );
        // 不同 /64 仍有自己的预算。
        let (status, _, body) = login(&app, "ghost-v6-other", "whatever", "2001:db8:1:3::1").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    }

    /// Argon2 并发名额耗尽时快速 429（不排队堆内存）；名额释放后正常登录。
    #[tokio::test]
    async fn argon2_concurrency_gate_returns_429_when_all_permits_are_busy() {
        use std::sync::atomic::Ordering;

        let state = base_state().await.with_login_verify_concurrency(1);
        let app = crate::app::router(state.clone());
        let ip = "203.0.113.191";

        // 占满唯一名额，模拟同时有 8 个 Argon2 在跑的满载状态。
        let held = state
            .login_verify_gate
            .clone()
            .try_acquire_owned()
            .expect("测试应能先占住唯一名额");
        let before = state.login_verify_attempts.load(Ordering::SeqCst);
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "并发名额耗尽必须 429 而不是排队：{body}"
        );
        assert_eq!(body["code"], "auth.too_many_attempts", "{body}");
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before,
            "拿不到名额时不能进入密码校验"
        );

        drop(held);
        let (status, _, body) = login(&app, "admin", "devpass", ip).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "名额释放后正确密码应正常登录：{body}"
        );
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before + 1,
            "名额可用时仍走真实 Argon2 校验"
        );
    }

    /// 管理员 AccountOnly（跨 IP 账号桶）锁住时仍做真实密码校验：错误密码 429，
    /// 正确密码可自救；不会因为账号桶锁而跳过 Argon2 或直接拒绝正确密码。
    #[tokio::test]
    async fn admin_account_only_lock_still_verifies_real_password_for_self_rescue() {
        use std::sync::atomic::Ordering;

        let (app, state) = setup().await;
        // 跨 IP 累计 5 次失败：账号级桶锁住，但每个来源的 pair/IP 桶都未满。
        for ip in [
            "203.0.113.201",
            "203.0.113.201",
            "203.0.113.201",
            "203.0.113.202",
            "203.0.113.202",
        ] {
            let (status, _, _) = login(&app, "admin", "wrong-password", ip).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }

        // 新来源 + 错误密码：仍进入真实校验，然后按 AccountOnly 锁返回 429。
        let before = state.login_verify_attempts.load(Ordering::SeqCst);
        let (status, _, body) = login(&app, "admin", "wrong-password", "203.0.113.203").await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before + 1,
            "AccountOnly 锁定时错误密码仍必须经过真实 Argon2 校验"
        );

        // 另一个新来源 + 正确密码：正确密码绕过账号桶完成自救。
        let before = state.login_verify_attempts.load(Ordering::SeqCst);
        let (status, _, body) = login(&app, "admin", "devpass", "203.0.113.204").await;
        assert_eq!(
            status,
            StatusCode::OK,
            "正确密码必须能绕过 AccountOnly 账号桶自救：{body}"
        );
        assert_eq!(
            state.login_verify_attempts.load(Ordering::SeqCst),
            before + 1,
            "AccountOnly 自救济路径仍做真实密码校验"
        );
    }

    /// 超长输入必须是 400，且不能进限流表（否则攻击者可以用超长用户名灌表）。
    #[tokio::test]
    async fn oversized_credentials_are_rejected_before_the_throttle() {
        let (app, state) = setup().await;
        let ip = "203.0.113.77";

        let username = "u".repeat(MAX_USERNAME_BYTES + 1);
        let (status, _, body) = login(&app, &username, "whatever", ip).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let message = body["error"].as_str().unwrap();
        assert!(message.contains("用户名"), "{message}");
        assert!(
            message.contains("Username"),
            "错误信息要中英双语：{message}"
        );
        assert_eq!(state.login_throttle.len(), 0, "超长输入不能进限流表");

        let password = "p".repeat(password::MAX_BYTES + 1);
        let (status, _, body) = login(&app, "admin", &password, ip).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let message = body["error"].as_str().unwrap();
        assert!(message.contains("密码"), "{message}");
        assert!(
            message.contains("Password"),
            "错误信息要中英双语：{message}"
        );
        assert_eq!(state.login_throttle.len(), 0, "超长输入不能进限流表");

        // 边界值本身合法：仍然走正常的「凭据错误」路径，而不是 400。
        let username = "u".repeat(MAX_USERNAME_BYTES);
        let (status, _, _) = login(&app, &username, "whatever", ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let password = "p".repeat(password::MAX_BYTES);
        let (status, _, _) = login(&app, "admin", &password, ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// 未知用户也必须跑一次哈希校验（用固定 dummy 哈希），避免靠响应耗时枚举用户名。
    #[test]
    fn unknown_users_still_run_one_password_verification() {
        let mut calls: Vec<(String, String)> = Vec::new();
        let accepted = verify_credentials_with(None, "guess", &mut |plain, hash| {
            calls.push((plain.to_string(), hash.to_string()));
            false
        });

        assert!(!accepted);
        assert_eq!(calls.len(), 1, "未知用户必须校验且只校验一次");
        assert_eq!(calls[0].0, "guess");
        assert_eq!(
            calls[0].1, DUMMY_PASSWORD_HASH,
            "未知用户必须校验固定的 dummy 哈希"
        );

        // dummy 哈希本身是合法 Argon2 PHC 串，否则校验会立即返回、起不到等时作用。
        assert!(
            password::verify("pierwave-dummy-password", DUMMY_PASSWORD_HASH),
            "dummy 哈希必须能被 Argon2 正常解析"
        );
        assert!(!password::verify("wrong-password", DUMMY_PASSWORD_HASH));
    }

    /// 已知用户仍然只校验自己的哈希，不能多跑一次 dummy。
    #[test]
    fn known_users_verify_their_own_hash_once() {
        let user = User {
            id: "user-1".into(),
            username: "admin".into(),
            password_hash: "stored-hash".into(),
            role: "admin".into(),
            status: "active".into(),
            short_code: String::new(),
            short_code_updated_at: 0,
            subscription_credential_version: 0,
            quota_bytes: None,
            used_bytes: 0,
            rule_template_id: None,
            subscription_template_id: None,
            created_at: 0,
            updated_at: 0,
        };

        let mut calls: Vec<(String, String)> = Vec::new();
        let accepted = verify_credentials_with(Some(&user), "guess", &mut |plain, hash| {
            calls.push((plain.to_string(), hash.to_string()));
            true
        });

        assert!(accepted);
        assert_eq!(
            calls,
            vec![("guess".to_string(), "stored-hash".to_string())]
        );
    }

    fn ip_text(ip: Option<ClientAddr>) -> Option<String> {
        ip.map(ClientAddr::to_ip_string)
    }

    #[test]
    fn client_ip_parses_xff_then_falls_back_to_connect_info() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static(" 203.0.113.7 , 127.0.0.1"),
        );
        let mut extensions = Extensions::new();
        extensions.insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 54321))));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("203.0.113.7"),
            "从右往左：127.0.0.1 是默认可信的回环反代，落到真实客户端"
        );

        // 整条 XFF 都不可用时回落 TCP 对端地址。
        let mut empty = HeaderMap::new();
        empty.insert("x-forwarded-for", HeaderValue::from_static("  , "));
        assert_eq!(
            ip_text(client_ip(&empty, &extensions)).as_deref(),
            Some("127.0.0.1")
        );

        // 两者都没有时返回 None：调用方跳过限流，不能拿占位符当键。
        assert_eq!(client_ip(&HeaderMap::new(), &Extensions::new()), None);
    }

    /// 直连方是公网 IP 时，XFF 一律不采信——否则 IP 维度的限流可以被伪造头绕过。
    #[test]
    fn xff_is_ignored_for_public_peers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.9".parse().unwrap());
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "198.51.100.7:44321".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("198.51.100.7")
        );

        // 没有 peer 信息时（单测里直接构造请求）仍按 XFF 走，便于测试。
        assert_eq!(
            ip_text(client_ip(&headers, &Extensions::new())).as_deref(),
            Some("203.0.113.9")
        );
    }

    /// 本机回环反代转发的 XFF 才被采信（默认策略）。
    #[test]
    fn xff_is_honored_behind_loopback_proxy() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.9, 127.0.0.1".parse().unwrap());
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "127.0.0.1:5555".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("203.0.113.9")
        );
    }

    /// 私网直连时伪造的 XFF 必须被忽略：内网机器不能绕过按 IP 的限流。
    #[test]
    fn private_peer_cannot_spoof_xff() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.9".parse().unwrap());
        let mut extensions = Extensions::new();
        // 面板跑在 LAN / VPN 时，任何内网机器都能直连；10/8 不在默认可信列表里。
        let peer: SocketAddr = "10.1.2.3:5555".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("10.1.2.3"),
            "私网直连伪造 XFF 必须被忽略"
        );
    }

    /// 显式配置的 CIDR 才额外采信，且仍按「从右向左」算法跳过可信跳点。
    #[test]
    fn explicit_trusted_cidr_honors_xff() {
        let proxies = TrustedProxies::parse("10.0.0.0/8").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "1.1.1.1, 203.0.113.9, 10.9.8.7".parse().unwrap(),
        );
        assert_eq!(
            ip_text(client_ip_with_peer_and_proxies(
                &headers,
                Some("10.1.2.3".parse().unwrap()),
                &proxies
            ))
            .as_deref(),
            Some("203.0.113.9"),
            "显式 CIDR 内的对端才采信 XFF"
        );
    }

    /// 信任策略的解析：默认/非法配置只信回环，IPv4 与 IPv6 CIDR 都支持。
    #[test]
    fn trusted_proxies_parse_and_fall_back_to_loopback() {
        let loopback = TrustedProxies::loopback_only();
        assert!(loopback.contains("127.0.0.1".parse().unwrap()));
        assert!(loopback.contains("::1".parse().unwrap()));
        assert!(!loopback.contains("10.0.0.1".parse().unwrap()));
        assert!(!loopback.contains("192.168.1.1".parse().unwrap()));

        assert_eq!(TrustedProxies::from_env_value(None), loopback);
        assert_eq!(TrustedProxies::from_env_value(Some("")), loopback);
        assert_eq!(TrustedProxies::from_env_value(Some("not-an-ip")), loopback);
        assert_eq!(
            TrustedProxies::from_env_value(Some("10.0.0.0/8, nope")),
            loopback,
            "任一段非法就整体回落，不能部分采信"
        );

        let explicit =
            TrustedProxies::parse("10.0.0.0/8, 2001:db8::/32, ::ffff:192.0.2.0/120").unwrap();
        // 显式配置替换默认值：回环不再自动可信，需要自己列出来。
        assert!(!explicit.contains("127.0.0.1".parse().unwrap()));
        assert!(explicit.contains("10.1.2.3".parse().unwrap()));
        assert!(explicit.contains("2001:db8:1::1".parse().unwrap()));
        assert!(!explicit.contains("2001:db9::1".parse().unwrap()));
        assert!(explicit.contains("192.0.2.9".parse().unwrap()));
    }

    // ---- T1：从右往左解析 XFF ----

    /// 从右往左遍历，跳过可信代理，取第一个不可信地址。
    ///
    /// `1.1.1.1` 是客户端伪造的，`2.2.2.2` 是代理追加的真实客户端，
    /// `127.0.0.1` 是最内层代理自己的地址。从右往左第一个不可信者是 `2.2.2.2`。
    #[test]
    fn xff_is_walked_from_right_to_left() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "1.1.1.1, 2.2.2.2, 127.0.0.1".parse().unwrap(),
        );
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "127.0.0.1:5555".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("2.2.2.2"),
            "必须跳过伪造段与可信代理，落到真实客户端"
        );
    }

    /// 整条链都可信时取最左（更靠近客户端的一端）。
    ///
    /// 私网段只有显式配置后才可信；这里用注入的列表验证算法本身。
    #[test]
    fn all_trusted_chain_takes_the_leftmost_hop() {
        let proxies = TrustedProxies::parse("10.0.0.0/8, 192.168.0.0/16, 127.0.0.0/8").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "10.0.0.1, 192.168.1.1, 127.0.0.1".parse().unwrap(),
        );
        assert_eq!(
            ip_text(client_ip_with_peer_and_proxies(
                &headers,
                Some("127.0.0.1".parse().unwrap()),
                &proxies
            ))
            .as_deref(),
            Some("10.0.0.1")
        );
    }

    /// IPv4-mapped IPv6 规范化为 IPv4（限流键与审计使用同一结果）。
    #[test]
    fn mapped_ipv6_is_normalized_to_ipv4() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "::ffff:203.0.113.9".parse().unwrap());
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "127.0.0.1:5555".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("203.0.113.9")
        );
    }

    /// IPv6 限流键按 /64 聚合；审计展示仍是完整地址。
    #[test]
    fn ipv6_throttle_key_aggregates_by_64() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "2001:db8:1:2::1".parse().unwrap());
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "127.0.0.1:5555".parse().unwrap();
        extensions.insert(ConnectInfo(peer));

        let addr = client_ip(&headers, &extensions).unwrap();
        assert_eq!(addr.to_ip_string(), "2001:db8:1:2::1");
        assert_eq!(addr.throttle_key().to_string(), "2001:db8:1:2::/64");

        // 同一 /64 内的另一个地址共用限流键。
        let mut sibling = HeaderMap::new();
        sibling.insert("x-forwarded-for", "2001:db8:1:2:abcd::9".parse().unwrap());
        assert_eq!(
            client_ip(&sibling, &extensions).unwrap().throttle_key(),
            addr.throttle_key()
        );

        // 不同 /64 不共用。
        let mut other = HeaderMap::new();
        other.insert("x-forwarded-for", "2001:db8:1:3::1".parse().unwrap());
        assert_ne!(
            client_ip(&other, &extensions).unwrap().throttle_key(),
            addr.throttle_key()
        );
    }

    /// 解析失败的 XFF 段被忽略；整条都不可用时返回 None。
    #[test]
    fn unparseable_xff_segments_are_ignored() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "not-an-ip, 203.0.113.9, also-not-an-ip".parse().unwrap(),
        );
        assert_eq!(
            ip_text(client_ip(&headers, &Extensions::new())).as_deref(),
            Some("203.0.113.9"),
            "只保留能 parse 的段"
        );

        let mut garbage = HeaderMap::new();
        garbage.insert("x-forwarded-for", "not-an-ip".parse().unwrap());
        assert_eq!(client_ip(&garbage, &Extensions::new()), None);
    }

    /// 没有 XFF 时回落到连接对端地址。
    #[test]
    fn no_xff_falls_back_to_the_peer() {
        let mut extensions = Extensions::new();
        let peer: SocketAddr = "198.51.100.7:44321".parse().unwrap();
        extensions.insert(ConnectInfo(peer));
        // 对端是公网：XFF 不采信，直接用对端。
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.9".parse().unwrap());
        assert_eq!(
            ip_text(client_ip(&headers, &extensions)).as_deref(),
            Some("198.51.100.7")
        );
        assert_eq!(
            ip_text(client_ip(&HeaderMap::new(), &extensions)).as_deref(),
            Some("198.51.100.7")
        );
    }

    /// T1：登录设备与登录审计里记录的 IP 也必须是规范化后的地址。
    #[tokio::test]
    async fn login_stores_the_normalized_ip_in_devices_and_audit() {
        let (app, state) = setup().await;
        let (status, _, body) = login(&app, "admin", "devpass", "::ffff:203.0.113.82").await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let user = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap();
        let sessions = repo::sessions::list_for_user(&state.db.pool, &user.id)
            .await
            .unwrap();
        assert_eq!(
            sessions.last().unwrap().ip.as_deref(),
            Some("203.0.113.82"),
            "登录设备里的 IP 必须是规范化后的 IPv4"
        );
        let logins = repo::audit::recent_logins(&state.db.pool, &user.id, 5)
            .await
            .unwrap();
        assert_eq!(
            logins[0].ip.as_deref(),
            Some("203.0.113.82"),
            "登录审计里的 IP 必须与设备记录一致"
        );
    }

    /// 每次成功登录写一条 `login_events`：IP、UA、解析后的浏览器/系统与
    /// 「是否首次从该 IP 登录」都必须与 `login_ips` 的判定一致。
    #[tokio::test]
    async fn login_writes_history_with_parsed_ua_and_new_ip_flag() {
        let (app, state) = setup().await;
        let user = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap();

        // 第一次：Windows Chrome，新 IP。
        let (status, body) = login_with_user_agent(
            &app,
            "admin",
            "devpass",
            "203.0.113.90",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 第二次：同一 IP、iPhone Safari → 不是新 IP。
        let (status, body) = login_with_user_agent(
            &app,
            "admin",
            "devpass",
            "203.0.113.90",
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) \
             AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        // 第三次：换 IP、curl → 新 IP。
        let (status, body) =
            login_with_user_agent(&app, "admin", "devpass", "198.51.100.5", "curl/8.5.0").await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let history = repo::login_events::list_for_user(&state.db.pool, &user.id, 10)
            .await
            .unwrap();
        assert_eq!(history.len(), 3, "每次成功登录一条，失败不写");
        assert_eq!(history[0].ip.as_deref(), Some("198.51.100.5"));
        assert_eq!(history[0].browser, "curl");
        assert_eq!(history[0].os, "other");
        assert!(history[0].is_new_ip);
        assert!(history[0].is_new_device, "curl 是首次出现的设备 UA");
        assert_eq!(history[1].ip.as_deref(), Some("203.0.113.90"));
        assert_eq!(history[1].browser, "Safari");
        assert_eq!(history[1].os, "iOS");
        assert!(!history[1].is_new_ip, "同一 IP 第二次登录不是新 IP");
        assert!(history[1].is_new_device, "Safari 是首次出现的设备 UA");
        assert_eq!(history[2].browser, "Chrome");
        assert_eq!(history[2].os, "Windows");
        assert!(history[2].is_new_ip);
        assert!(history[2].is_new_device, "Chrome 是首次出现的设备 UA");
        assert!(history[2]
            .user_agent
            .as_deref()
            .unwrap()
            .contains("Chrome/122.0"));
    }

    /// 登录失败不写登录历史；只有成功路径落库。
    #[tokio::test]
    async fn failed_login_does_not_write_history() {
        let (app, state) = setup().await;
        let user = repo::users::find_by_username(&state.db.pool, "admin")
            .await
            .unwrap()
            .unwrap();

        let (status, _, body) = login(&app, "admin", "wrong-password", "203.0.113.91").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_eq!(
            repo::login_events::count(&state.db.pool, &user.id)
                .await
                .unwrap(),
            0
        );
    }

    /// 手工微基准：一次请求里 XFF 解析的代价（优化前会被调用 2–3 次）。
    ///
    /// 运行：CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master --lib \
    ///         routes::auth::tests::bench_client_ip -- --ignored --nocapture
    #[test]
    #[ignore = "manual microbenchmark"]
    fn bench_client_ip_parsing() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.7, 10.0.0.2, 10.0.0.3, 10.0.0.4, 10.0.0.5"),
        );
        let extensions = Extensions::new();

        let rounds = 200_000;
        let start = std::time::Instant::now();
        for _ in 0..rounds {
            let addr = client_ip(&headers, &extensions).unwrap();
            std::hint::black_box(addr);
        }
        let elapsed = start.elapsed();
        println!(
            "bench_client_ip_parsing: {rounds} parses in {:?} => {:.1} ns/parse",
            elapsed,
            elapsed.as_nanos() as f64 / rounds as f64
        );
    }

    /// 同一请求内复用已解析地址的代价（优化后第 2、3 次调用走扩展缓存）。
    #[test]
    #[ignore = "manual microbenchmark"]
    fn bench_client_ip_cached_lookup() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.7, 10.0.0.2, 10.0.0.3, 10.0.0.4, 10.0.0.5"),
        );
        let mut extensions = Extensions::new();
        let addr = client_ip(&headers, &extensions);
        extensions.insert(ResolvedClientAddr(addr));

        let rounds = 1_000_000;
        let start = std::time::Instant::now();
        for _ in 0..rounds {
            std::hint::black_box(client_ip(&headers, &extensions));
        }
        let elapsed = start.elapsed();
        println!(
            "bench_client_ip_cached_lookup: {rounds} lookups in {:?} => {:.1} ns/lookup",
            elapsed,
            elapsed.as_nanos() as f64 / rounds as f64
        );
    }

    /// 新 IP 登录：已绑定用户入队一条用户通知，payload 只含打码 IP。
    #[tokio::test]
    async fn new_ip_login_enqueues_a_masked_user_notification() {
        let (app, state) = setup().await;
        let alice = repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "alice".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        let bob = repo::users::create(
            &state.db.pool,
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
        repo::user_telegram::bind(&state.db.pool, &alice.id, "chat-alice", None, "zh-CN", 1)
            .await
            .unwrap();

        let ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
        let (status, body) =
            login_with_user_agent(&app, "alice", "password123", "203.0.113.42", ua).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let rows = repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1, "首次从该 IP 登录应入队一条");
        assert_eq!(rows[0].kind, "login_new_ip");
        assert!(
            rows[0].payload_json.contains("203.0.113.*"),
            "{}",
            rows[0].payload_json
        );
        assert!(
            !rows[0].payload_json.contains("203.0.113.42"),
            "payload 不能存完整 IP：{}",
            rows[0].payload_json
        );
        assert!(rows[0].dedupe_key.starts_with("login:"));

        // 同一个 IP 第二次登录不是「新 IP」，不会再入队。
        let (status, _) =
            login_with_user_agent(&app, "alice", "password123", "203.0.113.42", ua).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            repo::user_telegram::list_outbox(&state.db.pool, &alice.id, 10)
                .await
                .unwrap()
                .len(),
            1
        );

        // 未绑定用户登录成功，但没有任何通知目标。
        let (status, _) =
            login_with_user_agent(&app, "bob", "password123", "198.51.100.9", ua).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            repo::user_telegram::list_outbox(&state.db.pool, &bob.id, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
