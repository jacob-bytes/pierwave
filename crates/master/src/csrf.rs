//! CSRF / Origin 校验：Cookie 会话的写请求必须来自同源页面。
//!
//! `SameSite=Lax` 只能挡住跨**站**的表单 POST，挡不住同站其它子域（例如
//! `evil.example.com` 对 `panel.example.com`）——浏览器会带上 `SameSite=Lax`
//! 的会话 Cookie，而 reset secret / backup run / batch disable 这些没有 body
//! 的 POST 也不需要预检。因此这里对「使用 Cookie 会话」的
//! POST/PUT/PATCH/DELETE 再校验一次来源：
//!
//! * 有 `Origin`：必须与请求 Host（优先 `X-Forwarded-Host`，协议看
//!   `X-Forwarded-Proto`）同源，否则 403；
//! * 没有 `Origin`：`Sec-Fetch-Site: cross-site` 拒绝；
//! * 两者都没有：视为 curl / CLI 等非浏览器客户端，保持放行；
//! * 只有**不带会话 Cookie 的纯 Bearer** 请求直接放行；只要请求带了会话
//!   Cookie，就必须通过同源校验——即使同时附带无效 / 任意的
//!   `Authorization: Bearer`，也不能绕过 CSRF 校验。
//!
//! 同源判定包含 scheme / host / port。反代必须透传 `X-Forwarded-Proto` 与
//! `X-Forwarded-Host`（或保留原始 `Host`），否则 HTTPS 页面会被判成跨源。

use std::net::IpAddr;

use axum::body::Body;
use axum::http::{header, HeaderMap, Method, Request};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum_extra::extract::cookie::CookieJar;

use crate::auth::SESSION_COOKIE;
use crate::error::AppError;

const ORIGIN: &str = "origin";
const SEC_FETCH_SITE: &str = "sec-fetch-site";
const X_FORWARDED_HOST: &str = "x-forwarded-host";
const X_FORWARDED_PROTO: &str = "x-forwarded-proto";

/// 只拦写方法；GET/HEAD/OPTIONS 不改变状态。
fn is_mutating(method: &Method) -> bool {
    method == Method::POST
        || method == Method::PUT
        || method == Method::PATCH
        || method == Method::DELETE
}

fn has_session_cookie(headers: &HeaderMap) -> bool {
    CookieJar::from_headers(headers)
        .get(SESSION_COOKIE)
        .is_some()
}

/// 全局 CSRF 中间件。只对携带会话 Cookie 的写请求生效。
///
/// 「携带 Cookie」按请求头是否存在判断，不取决于该 Cookie 最终是否能通过
/// 会话鉴权；因此 Cookie + 任意 Bearer 头仍走同源校验，纯 Bearer（无 Cookie）
/// 才跳过。
pub async fn csrf_middleware(request: Request<Body>, next: Next) -> Response {
    if !is_mutating(request.method()) || !has_session_cookie(request.headers()) {
        return next.run(request).await;
    }

    if let Err(reason) = check_origin(request.headers()) {
        tracing::warn!(
            path = %request.uri().path(),
            ?reason,
            "CSRF 校验拒绝：请求来源与面板不同源"
        );
        return AppError::forbidden(
            "auth.csrf_rejected",
            None,
            "跨站请求被拒绝：请求来源校验未通过，请从本站页面重新操作 / \
             cross-site request rejected: the request origin failed verification; \
             retry from this site",
        )
        .into_response();
    }

    next.run(request).await
}

#[derive(Debug, PartialEq, Eq)]
enum RejectReason {
    /// `Origin` 存在但不是合法的 `scheme://host[:port]`（含 `null`、多值）。
    MalformedOrigin,
    /// `Origin` 与请求的 scheme/host/port 不一致。
    OriginMismatch,
    /// 没有 `Origin`，且 `Sec-Fetch-Site` 明确是 `cross-site`。
    CrossSite,
}

fn check_origin(headers: &HeaderMap) -> Result<(), RejectReason> {
    let origin_count = headers.get_all(ORIGIN).iter().count();
    if origin_count == 0 {
        // 没有 Origin 时用 Fetch Metadata 兜底；老浏览器 / curl 两者都没有，放行。
        return if sec_fetch_site_is_cross_site(headers) {
            Err(RejectReason::CrossSite)
        } else {
            Ok(())
        };
    }
    if origin_count != 1 {
        return Err(RejectReason::MalformedOrigin);
    }
    let raw = header_str(headers, ORIGIN).ok_or(RejectReason::MalformedOrigin)?;
    let origin = parse_origin(raw).ok_or(RejectReason::MalformedOrigin)?;
    let request = request_origin(headers, &origin).ok_or(RejectReason::OriginMismatch)?;
    if origin == request {
        Ok(())
    } else {
        Err(RejectReason::OriginMismatch)
    }
}

fn sec_fetch_site_is_cross_site(headers: &HeaderMap) -> bool {
    headers.get_all(SEC_FETCH_SITE).iter().any(|value| {
        value
            .to_str()
            .map(|raw| raw.trim().eq_ignore_ascii_case("cross-site"))
            .unwrap_or(false)
    })
}

/// `scheme://host[:port]` 的归一化表示。
#[derive(Debug, Clone, PartialEq, Eq)]
struct OriginValue {
    scheme: String,
    host: HostKey,
    port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HostKey {
    Ip(IpAddr),
    Name(String),
}

fn parse_origin(raw: &str) -> Option<OriginValue> {
    let raw = raw.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("null") {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    let scheme = normalize_scheme(scheme)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let (host, port) = parse_authority(authority)?;
    let port = port.or_else(|| default_port(&scheme))?;
    Some(OriginValue {
        scheme,
        host: parse_host(host)?,
        port,
    })
}

/// 请求自身的 origin：Host 优先取 `X-Forwarded-Host`（反代改写 Host 时仍能
/// 与浏览器看到的地址一致），协议取 `X-Forwarded-Proto` 的第一段。
///
/// 没有 `X-Forwarded-Proto` 时无法判断 TLS 是否在反代终止，这里沿用请求
/// `Origin` 的 scheme（host/port 仍必须匹配）——跨站攻击者的 host 永远对不上，
/// 不会因此放开。
fn request_origin(headers: &HeaderMap, origin: &OriginValue) -> Option<OriginValue> {
    let authority =
        forwarded_host(headers).or_else(|| header_str(headers, header::HOST.as_str()))?;
    let (host, port) = parse_authority(authority)?;
    let scheme = match forwarded_proto(headers) {
        Some(proto) => normalize_scheme(&proto)?,
        None => origin.scheme.clone(),
    };
    let port = port.or_else(|| default_port(&scheme))?;
    Some(OriginValue {
        scheme,
        host: parse_host(host)?,
        port,
    })
}

fn forwarded_host(headers: &HeaderMap) -> Option<&str> {
    header_str(headers, X_FORWARDED_HOST)
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn forwarded_proto(headers: &HeaderMap) -> Option<String> {
    header_str(headers, X_FORWARDED_PROTO)
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn normalize_scheme(raw: &str) -> Option<String> {
    let scheme = raw.trim().to_ascii_lowercase();
    matches!(scheme.as_str(), "http" | "https").then_some(scheme)
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "http" => Some(80),
        "https" => Some(443),
        _ => None,
    }
}

/// 解析 `host[:port]`；IPv6 必须写成 `[addr]:port`。
fn parse_authority(authority: &str) -> Option<(&str, Option<u16>)> {
    let authority = authority.trim();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = if tail.is_empty() {
            None
        } else {
            Some(tail.strip_prefix(':')?.parse::<u16>().ok()?)
        };
        return Some((host, port));
    }
    if authority.contains(['[', ']']) {
        return None;
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => {
            if host.is_empty() || port.is_empty() || host.contains(':') {
                return None;
            }
            Some((host, Some(port.parse::<u16>().ok()?)))
        }
        None => Some((authority, None)),
    }
}

fn parse_host(raw: &str) -> Option<HostKey> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(ip) = raw.parse::<IpAddr>() {
        return Some(HostKey::Ip(match ip {
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => IpAddr::V4(v4),
                None => ip,
            },
            IpAddr::V4(_) => ip,
        }));
    }
    let name = raw.trim_end_matches('.').to_ascii_lowercase();
    if name.is_empty()
        || name
            .bytes()
            .any(|byte| !(byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_')))
    {
        return None;
    }
    Some(HostKey::Name(name))
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use axum::routing::{get, post};
    use axum::Router;
    use serde_json::Value;
    use tower::ServiceExt;

    async fn app() -> Router {
        Router::new()
            .route("/mutate", post(|| async { StatusCode::OK }))
            .route("/read", get(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn(csrf_middleware))
    }

    struct Case<'a> {
        method: Method,
        origin: Option<&'a str>,
        sec_fetch_site: Option<&'a str>,
        bearer: bool,
        cookie: bool,
        host: &'a str,
        extra: &'a [(&'a str, &'a str)],
    }

    impl<'a> Case<'a> {
        fn new() -> Self {
            Self {
                method: Method::POST,
                origin: None,
                sec_fetch_site: None,
                bearer: false,
                cookie: true,
                host: "panel.example.com",
                extra: &[],
            }
        }

        fn request(&self) -> Request<Body> {
            let mut builder = Request::builder()
                .method(self.method.clone())
                .uri("/mutate")
                .header(header::HOST, self.host);
            if self.cookie {
                builder = builder.header(
                    header::COOKIE,
                    format!("{SESSION_COOKIE}=test-session-token"),
                );
            }
            if let Some(origin) = self.origin {
                builder = builder.header(ORIGIN, origin);
            }
            if let Some(site) = self.sec_fetch_site {
                builder = builder.header(SEC_FETCH_SITE, site);
            }
            if self.bearer {
                builder = builder.header(header::AUTHORIZATION, "Bearer pwt_test");
            }
            for (name, value) in self.extra {
                builder = builder.header(*name, *value);
            }
            builder.body(Body::empty()).unwrap()
        }
    }

    async fn status(app: &Router, case: Case<'_>) -> StatusCode {
        app.clone().oneshot(case.request()).await.unwrap().status()
    }

    #[tokio::test]
    async fn same_origin_cookie_post_passes() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("http://panel.example.com");
        assert_eq!(status(&app, case).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn cross_origin_cookie_post_is_rejected_with_csrf_code() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("https://evil.example.net");
        let response = app.clone().oneshot(case.request()).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "auth.csrf_rejected");
    }

    #[tokio::test]
    async fn cross_site_without_origin_is_rejected() {
        let app = app().await;
        let mut case = Case::new();
        case.sec_fetch_site = Some("cross-site");
        assert_eq!(status(&app, case).await, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn header_less_cli_post_still_passes() {
        let app = app().await;
        assert_eq!(status(&app, Case::new()).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn bearer_requests_are_not_affected() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("https://evil.example.net");
        // 纯 Bearer：请求里没有会话 Cookie，浏览器跨站表单也附加不了它。
        case.cookie = false;
        case.bearer = true;
        assert_eq!(status(&app, case).await, StatusCode::OK);
    }

    /// 只要带了会话 Cookie，任意 / 无效的 Bearer 头都不能跳过同源校验。
    #[tokio::test]
    async fn cookie_with_any_bearer_header_still_requires_same_origin() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("https://evil.example.net");
        case.bearer = true;
        let response = app.clone().oneshot(case.request()).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "auth.csrf_rejected");

        // 同源 Cookie 会话（哪怕同时带 Bearer）正常通过。
        let mut case = Case::new();
        case.origin = Some("http://panel.example.com");
        case.bearer = true;
        assert_eq!(status(&app, case).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn requests_without_session_cookie_are_not_checked() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("https://evil.example.net");
        case.cookie = false;
        assert_eq!(status(&app, case).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn safe_methods_are_not_checked() {
        let app = app().await;
        let mut case = Case::new();
        case.method = Method::GET;
        case.origin = Some("https://evil.example.net");
        assert_eq!(
            app.clone().oneshot(case.request()).await.unwrap().status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "GET /mutate 只允许 POST，但必须穿过 CSRF 层（不是 403）"
        );
    }

    #[tokio::test]
    async fn forwarded_host_and_proto_are_considered() {
        let app = app().await;
        let mut case = Case::new();
        // 浏览器看到 https://panel.example.com；反代连主控是 127.0.0.1:8787。
        case.host = "127.0.0.1:8787";
        case.origin = Some("https://panel.example.com");
        case.extra = &[
            (X_FORWARDED_HOST, "panel.example.com"),
            (X_FORWARDED_PROTO, "https"),
        ];
        assert_eq!(status(&app, case).await, StatusCode::OK);
    }

    #[tokio::test]
    async fn port_mismatch_is_rejected() {
        let app = app().await;
        let mut case = Case::new();
        case.origin = Some("https://panel.example.com:8443");
        case.extra = &[(X_FORWARDED_PROTO, "https")];
        assert_eq!(status(&app, case).await, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn null_or_malformed_origin_is_rejected() {
        let app = app().await;
        for origin in ["null", "not-an-origin", "http://"] {
            let mut case = Case::new();
            case.origin = Some(origin);
            assert_eq!(
                status(&app, case).await,
                StatusCode::FORBIDDEN,
                "Origin 存在但不合法必须拒绝：{origin}"
            );
        }
    }

    #[test]
    fn origin_parsing_normalizes_default_ports_and_mapped_ipv6() {
        let origin = parse_origin("HTTPS://Panel.Example.COM").unwrap();
        assert_eq!(origin.scheme, "https");
        assert_eq!(origin.host, HostKey::Name("panel.example.com".into()));
        assert_eq!(origin.port, 443);

        let v6 = parse_origin("http://[::1]:8787").unwrap();
        assert_eq!(v6.host, HostKey::Ip("::1".parse().unwrap()));
        assert_eq!(v6.port, 8787);

        let mapped = parse_origin("http://[::ffff:127.0.0.1]").unwrap();
        assert_eq!(mapped.host, HostKey::Ip("127.0.0.1".parse().unwrap()));
        assert_eq!(mapped.port, 80);
    }
}
