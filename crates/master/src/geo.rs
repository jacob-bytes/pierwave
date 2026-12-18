//! 主控国家自动探测：启动时 + 每 24 小时从 trace 端点读取 `loc=XX`。
//!
//! 约束（所有者要求）：
//!
//! 1. **只发一次出站 GET**：不批量探测、不发送任何本机信息或用户数据；请求只
//!    带固定的 `User-Agent` 与 `Accept: text/plain`（curl 自身会带 Host 等必要
//!    请求头，这是 HTTP 协议的一部分）。
//! 2. **手动优先**：`master_country_override` 非空时公开页用它；为空才回退到
//!    自动探测结果。探测不会因为 override 存在而停止——这样管理员清空 override
//!    后立刻能回退到最近一次探测结果，而不是等下一轮 24 小时。
//! 3. **失败保留旧值**：超时 / 离线 / HTTP 错误 / 响应里没有合法 `loc=XX` 都只
//!    `warn`，绝不把已探测到的国家覆盖成空。
//! 4. **持久化在 `settings` 表**：`master_country_detected` 是普通 key/value，
//!    主控重启、升级、恢复备份后都保留；不需要迁移。
//! 5. **网络走系统 `curl`**：与版本检测 / 汇率 / WebDAV 同一套取舍，不引入 HTTP
//!    客户端依赖；默认 5 秒硬超时。测试注入 [`GeoTracer`] 假实现，绝不联网。
//!
//! 默认端点 `https://www.cloudflare.com/cdn-cgi/trace` 返回纯文本：
//!
//! ```text
//! fl=...
//! ip=...
//! loc=JP
//! ...
//! ```
//!
//! 只解析 `loc=` 一行；端点可通过设置 `master_geo_url` 换成任意 https 地址。

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use pierwave_domain::repo;

use crate::routes::settings;
use crate::state::AppState;

/// 默认探测端点：Cloudflare 的纯文本 trace，响应极小且不含 HTML。
pub const DEFAULT_GEO_URL: &str = "https://www.cloudflare.com/cdn-cgi/trace";

/// 调度间隔：启动时先跑一轮，之后每 24 小时一次。
pub const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// curl 的硬超时：trace 端点正常几百毫秒，5 秒足够覆盖慢网。
const FETCH_MAX_TIME_SECS: &str = "5";
const FETCH_CONNECT_TIME_SECS: &str = "5";

pub type GeoFetchFuture<'a> = Pin<Box<dyn Future<Output = Result<String, GeoError>> + Send + 'a>>;

/// 探测失败的原因；只用于日志与测试，不含响应正文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GeoError {
    /// `--max-time` 触发。
    Timeout,
    /// 无法执行 curl、DNS/连接失败、响应体超限等。
    Network(String),
    /// 非 2xx。
    Http(u16),
    /// 端点不是合法的 https URL（不会真的发起请求）。
    InvalidUrl(String),
}

impl fmt::Display for GeoError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GeoError::Timeout => formatter.write_str("探测超时 / probe timed out"),
            GeoError::Network(message) => formatter.write_str(message),
            GeoError::Http(status) => write!(formatter, "HTTP {status}"),
            GeoError::InvalidUrl(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for GeoError {}

/// 拉取 trace 原文的抽象；测试注入固定响应，绝不联网。
pub trait GeoTracer: Send + Sync {
    fn trace<'a>(&'a self, url: &'a str) -> GeoFetchFuture<'a>;
}

/// 生产实现：系统 `curl`，只允许 https，带 5 秒超时与响应体上限。
#[derive(Debug, Clone)]
pub struct CurlGeoTracer {
    /// curl 可执行文件；生产固定是 `curl`，测试注入假脚本。
    pub program: String,
}

impl Default for CurlGeoTracer {
    fn default() -> Self {
        Self {
            program: "curl".to_string(),
        }
    }
}

impl GeoTracer for CurlGeoTracer {
    fn trace<'a>(&'a self, url: &'a str) -> GeoFetchFuture<'a> {
        Box::pin(async move { fetch_over_curl(&self.program, url).await })
    }
}

async fn fetch_over_curl(program: &str, url: &str) -> Result<String, GeoError> {
    // 先做与设置页同口径的校验：空串/非 https/带凭据/坏端口都在这里被拒绝，
    // 根本不会启动 curl。生产调用方传的是已规范化的设置值或内置默认值。
    let url = settings::normalize_master_geo_url(url).map_err(GeoError::InvalidUrl)?;
    if url.is_empty() {
        return Err(GeoError::InvalidUrl(
            "主控位置探测地址为空 / master geo URL is empty".to_string(),
        ));
    }

    let user_agent = format!("pierwave-master/{}", env!("CARGO_PKG_VERSION"));
    let max_filesize = crate::outbound::max_filesize_arg();
    // `-w '\n%{http_code}'`：body 写 stdout，最后一行追加 HTTP 状态码。
    // `--proto =https`：即使调用方传了别的 scheme，curl 也会拒绝。
    let output = tokio::process::Command::new(program)
        .args([
            "--silent",
            "--show-error",
            "--proto",
            "=https",
            "--connect-timeout",
            FETCH_CONNECT_TIME_SECS,
            "--max-time",
            FETCH_MAX_TIME_SECS,
            "--max-filesize",
            &max_filesize,
            "-H",
            "Accept: text/plain",
            "-H",
            &format!("User-Agent: {user_agent}"),
            "-o",
            "-",
            "-w",
            "\n%{http_code}",
            &url,
        ])
        .output()
        .await
        .map_err(|error| GeoError::Network(truncate(&format!("无法执行 curl：{error}"))))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stderr = stderr.trim();
        if output.status.code() == Some(28) {
            return Err(GeoError::Timeout);
        }
        if output.status.code() == Some(63) {
            return Err(GeoError::Network(crate::outbound::too_large(
                "主控位置探测响应过大 / master geo response too large",
            )));
        }
        let detail = if stderr.is_empty() {
            format!("curl 退出码 {:?}", output.status.code())
        } else {
            truncate(stderr)
        };
        return Err(GeoError::Network(detail));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (body, status) = match stdout.rsplit_once('\n') {
        Some((body, status)) => {
            if crate::outbound::exceeded(body.len() as u64) {
                return Err(GeoError::Network(crate::outbound::too_large(
                    "主控位置探测响应过大 / master geo response too large",
                )));
            }
            (body.to_string(), status.trim().parse::<u16>().ok())
        }
        None => {
            if crate::outbound::exceeded(stdout.len() as u64) {
                return Err(GeoError::Network(crate::outbound::too_large(
                    "主控位置探测响应过大 / master geo response too large",
                )));
            }
            (stdout.to_string(), None)
        }
    };
    match status {
        Some(status) if (200..300).contains(&status) => Ok(body),
        Some(status) => Err(GeoError::Http(status)),
        None => Err(GeoError::Network(
            "curl 没有返回 HTTP 状态码 / curl returned no HTTP status".to_string(),
        )),
    }
}

fn truncate(value: &str) -> String {
    value.trim().chars().take(200).collect()
}

/// 从 trace 纯文本里取 `loc=XX`，统一返回大写；没有或非法返回 `None`。
///
/// 只认行首的 `loc=`（忽略前后空白），不把 `colo=HKG` / `uag=...` 里的内容
/// 误当成国家。Cloudflare 的 trace 只有一行 `loc=`；出现多行时以第一行为准，
/// 若第一行非法则整体判失败，避免「哪一行算数」的歧义。
pub fn parse_trace_country(body: &str) -> Option<String> {
    for line in body.lines() {
        let Some(value) = line.trim().strip_prefix("loc=") else {
            continue;
        };
        let code = value.trim();
        let valid = code.len() == 2
            && code
                .chars()
                .all(|character| character.is_ascii_alphabetic());
        return valid.then(|| code.to_ascii_uppercase());
    }
    None
}

/// 一轮探测的结果；日志与测试都靠它区分状态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GeoRound {
    /// `master_geo_auto = false`，本轮没有发起任何请求。
    Disabled,
    /// 成功解析并（必要时）写库。`changed` 为 false 表示与上次相同。
    Detected { country: String, changed: bool },
    /// 失败；`master_country_detected` 保持不变。`message` 只用于日志。
    Failed(String),
}

/// 执行一轮探测。
///
/// 读取当前设置后决定是否真的请求：`master_geo_auto = false` 直接返回
/// [`GeoRound::Disabled`]，不碰网络；否则用 `master_geo_url`（空 = 默认端点）
/// 发一次 GET。失败不会写库，所以上一次成功的 detected 值保留。
pub async fn run_round(state: &AppState, tracer: &dyn GeoTracer) -> anyhow::Result<GeoRound> {
    let current = state.settings.get_or_load(&state.db).await;
    if !current.master_geo_auto {
        return Ok(GeoRound::Disabled);
    }
    let url = if current.master_geo_url.trim().is_empty() {
        DEFAULT_GEO_URL
    } else {
        current.master_geo_url.as_str()
    };

    let raw = match tracer.trace(url).await {
        Ok(raw) => raw,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "主控国家探测失败，保留上次结果 / master geo probe failed, keeping the previous value"
            );
            return Ok(GeoRound::Failed(error.to_string()));
        }
    };
    let Some(country) = parse_trace_country(&raw) else {
        tracing::warn!(
            url,
            "主控国家探测响应里没有合法 loc=XX，保留上次结果 / master geo response has no valid loc=XX, keeping the previous value"
        );
        return Ok(GeoRound::Failed(
            "trace 响应里没有合法 loc=XX / trace response has no valid loc=XX".to_string(),
        ));
    };

    let changed = current.master_country_detected != country;
    if changed {
        repo::settings::set(
            &state.db.pool,
            settings::MASTER_COUNTRY_DETECTED_KEY,
            &country,
        )
        .await?;
        // 公开页 30 秒快照可能已经缓存了旧的 detected 值：立即失效，
        // 否则公开开关打开时最长 30 秒仍是旧国家。
        state.public_status.clear();
        // 设置快照缓存也包含 master_country_detected：后台写入后立即失效，
        // 否则下一次设置 / 公开页请求会读到旧国家。
        state.settings.invalidate();
    }
    tracing::info!(
        country = %country,
        changed,
        "主控国家探测完成 / master geo probe finished"
    );
    Ok(GeoRound::Detected { country, changed })
}

/// 启动探测任务：第一次 tick 立即执行（启动时探测一次），之后每 24 小时一次。
///
/// 探测在 spawn 出去的任务里，**启动路径不会 await 网络**；失败只记 warn。
pub fn spawn(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let tracer = CurlGeoTracer::default();
        let mut ticker = tokio::time::interval(CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            if let Err(error) = run_round(&state, &tracer).await {
                tracing::warn!(error = %error, "主控国家探测轮次失败 / master geo round failed");
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use pierwave_domain::repo;
    use pierwave_domain::Db;
    use serde_json::Value;

    use super::{parse_trace_country, run_round, GeoError, GeoRound, GeoTracer};
    use crate::routes::settings;
    use crate::state::AppState;

    /// 固定响应的假探测，同时记录请求次数与最后一次 URL。
    struct FakeTracer {
        response: Result<String, GeoError>,
        calls: AtomicUsize,
        urls: Mutex<Vec<String>>,
    }

    impl FakeTracer {
        fn ok(body: &str) -> Self {
            Self {
                response: Ok(body.to_string()),
                calls: AtomicUsize::new(0),
                urls: Mutex::new(Vec::new()),
            }
        }

        fn err(error: GeoError) -> Self {
            Self {
                response: Err(error),
                calls: AtomicUsize::new(0),
                urls: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn urls(&self) -> Vec<String> {
            self.urls.lock().unwrap().clone()
        }
    }

    impl GeoTracer for FakeTracer {
        fn trace<'a>(&'a self, url: &'a str) -> super::GeoFetchFuture<'a> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.urls.lock().unwrap().push(url.to_string());
                self.response.clone()
            })
        }
    }

    async fn setup() -> AppState {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        AppState::new(db, "web/dist")
    }

    async fn set(state: &AppState, key: &str, value: &str) {
        repo::settings::set(&state.db.pool, key, value)
            .await
            .unwrap();
    }

    async fn detected(state: &AppState) -> String {
        settings::load(&state.db).await.master_country_detected
    }

    #[test]
    fn trace_country_parser_accepts_loc_and_rejects_garbage() {
        assert_eq!(
            parse_trace_country("fl=abc\nip=1.2.3.4\nloc=JP\nts=1"),
            Some("JP".to_string())
        );
        assert_eq!(
            parse_trace_country("loc=jp\r\ncolo=HKG\r\n"),
            Some("JP".to_string()),
            "小写归一、CRLF 要能解析"
        );
        assert_eq!(
            parse_trace_country("colo=HKG\nloc=DE"),
            Some("DE".to_string()),
            "不能把 colo 误当国家"
        );
        for bad in [
            "",
            "loc=",
            "loc=J",
            "loc=JPN",
            "loc=J1",
            "loc=日本",
            "loc=USA",
            "colo=HKG\nuag=curl",
        ] {
            assert_eq!(parse_trace_country(bad), None, "非法输入：{bad:?}");
        }
    }

    /// 启动时探测成功：写 `master_country_detected`（settings 持久化），
    /// 再读设置仍然拿得到；同一值重复探测不重复写库。
    #[tokio::test]
    async fn detected_country_is_persisted_in_settings() {
        let state = setup().await;
        let tracer = FakeTracer::ok("fl=abc\nloc=jp\n");

        let round = run_round(&state, &tracer).await.unwrap();
        assert_eq!(
            round,
            GeoRound::Detected {
                country: "JP".to_string(),
                changed: true
            }
        );
        assert_eq!(detected(&state).await, "JP");
        // 模拟主控重启：重新从同一个库的 settings 读，值仍在。
        assert_eq!(
            settings::load(&state.db).await.master_country_detected,
            "JP"
        );

        let round = run_round(&state, &tracer).await.unwrap();
        assert_eq!(
            round,
            GeoRound::Detected {
                country: "JP".to_string(),
                changed: false
            }
        );
        assert_eq!(tracer.calls(), 2, "每轮都会探测，即使值没变");
        assert_eq!(detected(&state).await, "JP");
    }

    /// 失败/超时/响应非法：不覆盖上一次成功的 detected。
    #[tokio::test]
    async fn failed_probe_keeps_previous_detected_value() {
        let state = setup().await;
        set(&state, "master_country_detected", "DE").await;

        for tracer in [
            FakeTracer::err(GeoError::Timeout),
            FakeTracer::err(GeoError::Network("offline".into())),
            FakeTracer::err(GeoError::Http(503)),
            FakeTracer::ok("loc=bad\n"),
            FakeTracer::ok("no loc here\n"),
        ] {
            let round = run_round(&state, &tracer).await.unwrap();
            assert!(
                matches!(round, GeoRound::Failed(_)),
                "失败轮次必须返回 Failed：{round:?}"
            );
            assert_eq!(detected(&state).await, "DE", "失败不能覆盖旧值");
        }
        assert_eq!(detected(&state).await, "DE");
    }

    /// `master_geo_auto = false`：不发起任何请求，detected 保持原值。
    #[tokio::test]
    async fn disabled_auto_makes_no_request() {
        let state = setup().await;
        set(&state, "master_geo_auto", "0").await;
        set(&state, "master_country_detected", "SG").await;
        let tracer = FakeTracer::ok("loc=US\n");

        let round = run_round(&state, &tracer).await.unwrap();
        assert_eq!(round, GeoRound::Disabled);
        assert_eq!(tracer.calls(), 0, "关闭自动探测后不能有任何出站请求");
        assert_eq!(detected(&state).await, "SG");
    }

    /// 自定义端点：https 会原样传给 tracer；空值走默认端点。
    #[tokio::test]
    async fn custom_endpoint_is_used_and_must_be_https() {
        let state = setup().await;
        set(&state, "master_geo_url", "https://geo.example.test/trace").await;
        let tracer = FakeTracer::ok("loc=FR\n");
        run_round(&state, &tracer).await.unwrap();
        assert_eq!(
            tracer.urls(),
            vec!["https://geo.example.test/trace".to_string()]
        );

        set(&state, "master_geo_url", "").await;
        let tracer = FakeTracer::ok("loc=FR\n");
        run_round(&state, &tracer).await.unwrap();
        assert_eq!(tracer.urls(), vec![super::DEFAULT_GEO_URL.to_string()]);
    }

    /// 探测端点在启动 curl 之前就拒绝 http / 非法地址，不会把明文请求发出去。
    #[tokio::test]
    async fn non_https_endpoint_is_rejected_without_spawning_curl() {
        let tracer = super::CurlGeoTracer {
            // 一个不存在的可执行文件：只要真的尝试启动就会是 Network 错误；
            // 这里期望 InvalidUrl，证明校验发生在 curl 之前。
            program: "/nonexistent/pierwave-curl".to_string(),
        };
        for bad in ["http://example.test/trace", "ftp://example.test/trace", ""] {
            let error = tracer.trace(bad).await.unwrap_err();
            assert!(
                matches!(error, GeoError::InvalidUrl(_)),
                "{bad:?} 必须在 curl 之前被拒绝：{error:?}"
            );
        }
    }

    /// 公开开关关闭时探测本身照常进行（只写 detected），公开 summary 仍然是 null。
    #[tokio::test]
    async fn probe_does_not_imply_public_exposure() {
        let state = setup().await;
        let tracer = FakeTracer::ok("loc=NL\n");
        run_round(&state, &tracer).await.unwrap();

        let settings = settings::load(&state.db).await;
        assert_eq!(settings.master_country_detected, "NL");
        assert_eq!(
            settings.effective_master_country_code(),
            Some("NL"),
            "有效国家有值"
        );
        assert!(!settings.public_master_location, "默认不公开");

        // 公开页：未打开开关时 summary 必须是 null。直接走 HTTP，确认
        // 「探测成功」不等于「已公开」。
        let app = crate::app::router(state.clone());
        let request = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/api/v1/public/status")
            .body(axum::body::Body::empty())
            .unwrap();
        let response = tower::ServiceExt::oneshot(app, request).await.unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body["summary"]["master_country_code"].is_null(), "{body}");
    }
}
