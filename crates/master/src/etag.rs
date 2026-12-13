//! 强 ETag 与 `If-None-Match` 判定。
//!
//! 公开状态页与静态资源都需要「同一份字节 → 同一个 ETag」以及 304 空响应。
//! 这里不引入哈希依赖：FNV-1a 64 位 + 内容长度足够区分快照，并且**跨进程稳定**
//! （`DefaultHasher` 的随机种子会让重启后 ETag 全变，客户端缓存随之失效）。

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

/// 对一段已序列化字节计算强 ETag（带双引号，可直接放进 `ETag` 头）。
///
/// 长度也进 ETag：哈希碰撞时长度不同仍能区分；同时便于排障时看出响应体量。
pub fn strong_etag(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("\"{hash:016x}-{:x}\"", bytes.len())
}

/// `If-None-Match` 是否命中给定 ETag。
///
/// 支持逗号分隔的多个候选、`*`，以及弱校验前缀 `W/`（弱比较对 GET 的缓存
/// 校验是合法用法）。比较只做字面值，大小写敏感（ETag 按规范就是 opaque）。
pub fn if_none_match(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers.get(header::IF_NONE_MATCH) else {
        return false;
    };
    let Ok(raw) = raw.to_str() else {
        return false;
    };
    raw.split(',').map(str::trim).any(|candidate| {
        candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate) == etag
    })
}

/// 304 空响应：只带 `ETag`，由外层中间件补齐安全头。
pub fn not_modified(etag: &str) -> Response {
    let mut response = StatusCode::NOT_MODIFIED.into_response();
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(etag).expect("ETag 只包含 ASCII 可见字符"),
    );
    response
}

/// 把已经序列化好的 JSON 字节变成响应；若 `If-None-Match` 命中则返回 304。
///
/// 直接写回 `bytes`（而不是 `Json<Value>`）保证 ETag 覆盖的字节与响应体完全
/// 一致，不会因为二次序列化产生键序差异。
pub fn json_with_etag<B>(headers: &HeaderMap, bytes: B, etag: &str) -> Response
where
    B: Into<Body>,
{
    if if_none_match(headers, etag) {
        return not_modified(etag);
    }
    let mut response = Response::new(bytes.into());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(etag).expect("ETag 只包含 ASCII 可见字符"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::http::HeaderValue;

    #[test]
    fn etag_is_stable_and_length_sensitive() {
        let a = strong_etag(br#"{"a":1}"#);
        let b = strong_etag(br#"{"a":1}"#);
        let different = strong_etag(br#"{"a":2}"#);
        assert_eq!(a, b, "同一份字节必须得到同一个 ETag");
        assert_ne!(a, different, "内容变化必须改变 ETag");
        assert!(a.starts_with('"') && a.ends_with('"'), "ETag = {a}");
    }

    #[test]
    fn if_none_match_supports_lists_weak_tags_and_star() {
        let etag = strong_etag(b"payload");
        let mut headers = HeaderMap::new();

        assert!(!if_none_match(&headers, &etag), "没有请求头时不命中");

        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_str(&format!("\"other\", W/{etag}")).unwrap(),
        );
        assert!(if_none_match(&headers, &etag), "逗号列表与 W/ 都要命中");

        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("*"));
        assert!(if_none_match(&headers, &etag), "* 必须命中");

        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("\"other\""));
        assert!(!if_none_match(&headers, &etag), "不同 ETag 不能命中");
    }
}
