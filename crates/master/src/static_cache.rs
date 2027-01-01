//! 静态资源缓存头、ETag 与预压缩协商。
//!
//! * Vite 产物里的文件名带内容哈希（`/assets/index-<hash>.js`）：内容不会变，
//!   下发 `Cache-Control: public, max-age=31536000, immutable`，浏览器一年内
//!   不再回源；
//! * `index.html`（含 SPA fallback）没有内容哈希：保持 `no-cache`，每次回源
//!   校验，但带上强 ETag，未变化时只回 304 空响应；
//! * 构建脚本为文本资源生成 `<file>.gz`；`ServeDir` 在客户端声明
//!   `Accept-Encoding: gzip` 时直接发送预压缩字节。没有 `.gz` 的文件仍由
//!   [`crate::app`] 最外层的 `CompressionLayer` 现压，行为不变。
//!
//! ETag 由文件元数据（长度 + mtime）推导：不需要每次请求读完整文件，且 gzip
//! 与 identity 两种表示用不同后缀区分。

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::state::AppState;

/// 带内容哈希的 Vite 产物：一年、immutable。
pub const ASSET_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
/// SPA 入口：每次回源校验。
pub const HTML_CACHE_CONTROL: &str = "no-cache";

/// Vite 默认的哈希段长度是 8（base64url），这里要求至少 8 个
/// `[A-Za-z0-9_-]`，避免把 `/assets/app.js` 这类手写文件误判成 immutable。
///
/// base64url 哈希本身可以包含 `-`（例如 `AppShell-4D-0ovS_.js`），所以不能
/// 只取最后一个 `-` 之后的片段；要从右往左找第一个满足长度与字符集的
/// `-` 后缀。
pub(crate) fn is_hashed_asset(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/assets/") else {
        return false;
    };
    let Some(file_name) = rest.rsplit('/').next() else {
        return false;
    };
    let Some((stem, _extension)) = file_name.rsplit_once('.') else {
        return false;
    };
    stem.match_indices('-').rev().any(|(index, _)| {
        let hash = &stem[index + 1..];
        hash.len() >= 8
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

/// 请求路径对应的静态文件；带 `..` / `.` 段的路径不参与 ETag（安全交给
/// `ServeDir` 处理，这里绝不拼出一个越界路径）。
fn requested_file(web_dir: &Path, path: &str) -> Option<PathBuf> {
    let relative = path.trim_start_matches('/');
    if relative.is_empty()
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    Some(web_dir.join(relative))
}

/// 只解出路径里的百分号编码，用于和 `ServeDir` 的查找规则保持一致。
///
/// 非法编码 / 非 UTF-8 返回 `None`；调用方对 `/assets/` 直接按 404 处理。
pub(crate) fn percent_decode_path(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = (*bytes.get(index + 1)? as char).to_digit(16)?;
            let low = (*bytes.get(index + 2)? as char).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

/// 静态 fallback 不应接手的请求：
///
/// * `/api/` 保持原有路由 / 404 语义，不在这里拦截；
/// * 直接访问构建期预压缩产物 `.gz` 一律 404（预压缩只通过 `Accept-Encoding`
///   协商，见 [`precompressed_path`]）；`/index.html.gz` 与 `/assets/*.gz`
///   都不能被当成普通静态文件下载；
/// * `/assets/*` 是真实资源命名空间，缺文件必须 404，绝不能回落 `index.html`；
///   其余路径（SPA 路由）继续交给 `ServeFile` 兜底。
fn blocks_static_fallback(web_dir: &Path, path: &str) -> bool {
    if path.starts_with("/api/") {
        return false;
    }
    let decoded = percent_decode_path(path).unwrap_or_else(|| path.to_owned());
    if decoded.ends_with(".gz") {
        return true;
    }
    if decoded != "/assets" && !decoded.starts_with("/assets/") {
        return false;
    }
    requested_file(web_dir, &decoded).is_none_or(|file| !file.is_file())
}

/// `foo.js` → `foo.js.gz`（不是 `foo.gz`）。
fn precompressed_path(path: &Path) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(".gz");
    PathBuf::from(name)
}

/// 由文件元数据生成强 ETag；`encoded` 区分 identity 与 gzip 表示。
fn file_etag(path: &Path, encoded: bool) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let suffix = if encoded { "-gz" } else { "" };
    Some(format!("\"{:x}-{modified:x}{suffix}\"", metadata.len()))
}

/// 请求是否显式接受 gzip（`gzip;q=0` 视为拒绝）。
///
/// 这里用于判断「是否存在值得声明 `Vary` 的预压缩变体」以及现压响应的 ETag
/// 表示；真正的压缩由 `ServeDir` 与 `CompressionLayer` 完成。
pub(crate) fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|entry| {
            let mut parts = entry.trim().split(';');
            let encoding = parts.next().unwrap_or_default().trim();
            if !encoding.eq_ignore_ascii_case("gzip") && encoding != "*" {
                return false;
            }
            !parts.any(|param| {
                param
                    .trim()
                    .strip_prefix("q=")
                    .and_then(|q| q.trim().parse::<f32>().ok())
                    .is_some_and(|q| q <= 0.0)
            })
        })
}

/// 追加 `Vary: Accept-Encoding`；已经有该值时不再重复。
pub(crate) fn ensure_vary_accept_encoding(headers: &mut HeaderMap) {
    let already = headers.get_all(header::VARY).iter().any(|value| {
        value
            .to_str()
            .ok()
            .is_some_and(|value| value.to_ascii_lowercase().contains("accept-encoding"))
    });
    if !already {
        headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

/// 把 200 响应变成 304：保留 ETag / Cache-Control / Vary / Content-Encoding，
/// 去掉长度与类型，body 置空。
pub(crate) fn to_not_modified(mut response: Response) -> Response {
    *response.status_mut() = StatusCode::NOT_MODIFIED;
    *response.body_mut() = Body::empty();
    response.headers_mut().remove(header::CONTENT_LENGTH);
    response.headers_mut().remove(header::CONTENT_TYPE);
    response
}

/// 静态资源缓存中间件：只处理成功的 GET / HEAD 静态响应。
pub async fn static_cache_headers(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    // Embedded mode sets the complete static headers itself in
    // `embedded_web::serve`; do not read `web_dir` or add a second ETag.
    // `/api/` requests are unaffected (this middleware never changed them).
    if state.web_embedded {
        return next.run(request).await;
    }

    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let request_headers = request.headers().clone();
    let accept_gzip = accepts_gzip(&request_headers);

    if matches!(method, axum::http::Method::GET | axum::http::Method::HEAD)
        && blocks_static_fallback(&state.web_dir, &path)
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    let mut response = next.run(request).await;

    if method != axum::http::Method::GET && method != axum::http::Method::HEAD {
        return response;
    }
    if path.starts_with("/api/") || response.status() != StatusCode::OK {
        return response;
    }

    let is_html = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/html"));
    let is_asset = path.starts_with("/assets/");
    if !is_html && !is_asset {
        return response;
    }

    // SPA fallback 的请求路径不是真实文件，ETag 永远取 index.html。
    let target = if is_html {
        Some(state.web_dir.join("index.html"))
    } else {
        requested_file(state.web_dir.as_path(), &path)
    };

    let encoded = response
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("gzip"));

    if is_html {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(HTML_CACHE_CONTROL),
        );
    } else if is_hashed_asset(&path) {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(ASSET_CACHE_CONTROL),
        );
    }

    let Some(target) = target else {
        return response;
    };

    // 有预压缩文件就声明 Vary：即使本次客户端没要 gzip，缓存也必须按
    // Accept-Encoding 区分。ServeDir 自己不会加这个头。
    // 没有 `.gz` 时由最外层 CompressionLayer 现压，ETag 同样按编码区分。
    let gz = precompressed_path(&target);
    let dynamic_gzip = !gz.is_file() && accept_gzip;
    if encoded || gz.is_file() || dynamic_gzip {
        ensure_vary_accept_encoding(response.headers_mut());
    }

    // 有预压缩文件时 ETag 取 `.gz` 的元数据：gzip 产物重新生成但原文件未变
    // 时，客户端缓存的旧字节也必须失效。现压 / identity 用原文件元数据。
    let etag_source = if encoded && gz.is_file() {
        &gz
    } else {
        &target
    };
    let Some(etag) = file_etag(etag_source, encoded || dynamic_gzip) else {
        return response;
    };
    let matches = crate::etag::if_none_match(&request_headers, &etag);
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("ETag 只包含 ASCII 可见字符"),
    );
    if matches {
        return to_not_modified(response);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashed_asset_detection_matches_vite_output_only() {
        assert!(is_hashed_asset("/assets/index-DiwrgTda.js"));
        assert!(is_hashed_asset("/assets/vendor-react-C0a1b2c3.js"));
        assert!(is_hashed_asset("/assets/style-abcdefgh.css"));
        // Vite 的 base64url 哈希可含 `-` / `_`：必须按整段 8 字符哈希识别，
        // 不能只取最后一个 `-` 之后的部分。
        assert!(is_hashed_asset("/assets/AppShell-4D-0ovS_.js"));
        assert!(is_hashed_asset("/assets/chunk-aB_cD-eF.js"));
        assert!(!is_hashed_asset("/assets/app.js"), "没有哈希段");
        assert!(!is_hashed_asset("/assets/index-abc.js"), "哈希段太短");
        assert!(
            !is_hashed_asset("/assets/foo-bar-baz.js"),
            "最后一个连字符段太短"
        );
        assert!(!is_hashed_asset("/favicon.svg"), "不在 /assets/ 下");
        assert!(!is_hashed_asset("/assets/icons/logo.svg"), "没有哈希段");
    }

    #[test]
    fn gzip_accept_parsing_honours_q_values() {
        let mut headers = HeaderMap::new();
        assert!(!accepts_gzip(&headers));
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));
        assert!(accepts_gzip(&headers));
        headers.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("br, gzip;q=0.5"),
        );
        assert!(accepts_gzip(&headers));
        headers.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip;q=0"),
        );
        assert!(!accepts_gzip(&headers));
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("*"));
        assert!(accepts_gzip(&headers));
    }

    #[test]
    fn precompressed_name_keeps_the_original_extension() {
        assert_eq!(
            precompressed_path(Path::new("web/dist/assets/app.js")),
            PathBuf::from("web/dist/assets/app.js.gz")
        );
        assert_eq!(
            precompressed_path(Path::new("web/dist/index.html")),
            PathBuf::from("web/dist/index.html.gz")
        );
    }
}
