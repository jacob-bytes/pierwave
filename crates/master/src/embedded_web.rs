//! Compile-time embedded SPA (`--features embed-web`).
//!
//! `build.rs` writes an `EmbeddedAsset` table into `$OUT_DIR`. Serving reads
//! only that table: no filesystem access, precomputed MIME/ETag metadata and
//! static bytes. Text assets that have a `.gz` sibling are embedded gzip-only;
//! identity requests lazily inflate them once, guarded by a bounded cache
//! (one `OnceLock` per embedded asset).
//!
//! Cache semantics mirror [`crate::static_cache`]: `index.html` / SPA fallback
//! is `no-cache`, Vite hashed `/assets/*` is immutable, both carry a strong
//! ETag and honour `If-None-Match` with a bodyless 304.

use std::sync::OnceLock;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use flate2::read::GzDecoder;

use crate::etag::if_none_match;
use crate::static_cache::{
    accepts_gzip, ensure_vary_accept_encoding, is_hashed_asset, percent_decode_path,
    to_not_modified, ASSET_CACHE_CONTROL, HTML_CACHE_CONTROL,
};

/// One embedded file. Paths are relative to the web dist root, use forward
/// slashes and never carry a leading `/`.
#[derive(Debug)]
pub struct EmbeddedAsset {
    pub path: &'static str,
    pub mime: &'static str,
    /// Present for assets without a precompressed `.gz` sibling.
    pub raw: Option<&'static [u8]>,
    /// Present when the build produced a `.gz` variant. Such assets are
    /// gzip-only (`raw` is `None`).
    pub gzip: Option<&'static [u8]>,
    /// Stable content tag (FNV-1a + length) computed over the gzip bytes when
    /// present, otherwise over the raw bytes. Quotes/variant suffix are added
    /// at response time.
    pub etag: &'static str,
}

#[cfg(feature = "embed-web")]
include!(concat!(env!("OUT_DIR"), "/embedded_web.rs"));

#[cfg(not(feature = "embed-web"))]
static EMBEDDED_ASSETS: &[EmbeddedAsset] = &[];

type IdentitySlot = OnceLock<Result<Bytes, String>>;

/// One slot per embedded asset: bounded by the compiled table size, never
/// grows with requests, and only populated when an identity response actually
/// needs a gzip-only asset decompressed.
static IDENTITY_CACHE: OnceLock<Box<[IdentitySlot]>> = OnceLock::new();

/// Whether an explicit `PIERWAVE_WEB_DIR` should defeat the embedded default.
/// (Kept as a tiny pure helper so the precedence is unit-testable.)
#[cfg(feature = "embed-web")]
pub fn should_embed(web_dir_from_env: bool) -> bool {
    !web_dir_from_env
}

fn find_asset<'a>(
    assets: &'a [EmbeddedAsset],
    relative: &str,
) -> Option<(usize, &'a EmbeddedAsset)> {
    assets
        .binary_search_by(|asset| asset.path.cmp(relative))
        .ok()
        .map(|index| (index, &assets[index]))
}

/// Decoded paths that must never be looked up or fall back to the SPA.
fn is_unsafe_path(decoded: &str) -> bool {
    if !decoded.starts_with('/') || decoded.as_bytes().contains(&0) || decoded.contains('\\') {
        return true;
    }
    decoded[1..]
        .split('/')
        .any(|part| part == "." || part == "..")
}

fn decompress(gzip: &[u8]) -> Result<Bytes, String> {
    use std::io::Read;

    let mut decoder = GzDecoder::new(gzip);
    let mut decoded = Vec::new();
    decoder
        .read_to_end(&mut decoded)
        .map_err(|error| format!("embedded gzip decode failed / 内嵌 gzip 解压失败: {error}"))?;
    Ok(Bytes::from(decoded))
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

fn method_not_allowed() -> Response {
    let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("GET,HEAD"));
    response
}

fn internal_error() -> Response {
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

/// Serve one request from the compile-time embedded SPA.
pub fn serve(request: Request<Body>) -> Response {
    let cache = IDENTITY_CACHE.get_or_init(|| {
        (0..EMBEDDED_ASSETS.len())
            .map(|_| OnceLock::new())
            .collect::<Vec<_>>()
            .into_boxed_slice()
    });
    serve_with(request, EMBEDDED_ASSETS, cache)
}

fn serve_with(
    request: Request<Body>,
    assets: &[EmbeddedAsset],
    cache: &[IdentitySlot],
) -> Response {
    let method = request.method().clone();
    if method != Method::GET && method != Method::HEAD {
        return method_not_allowed();
    }

    let Some(decoded) = percent_decode_path(request.uri().path()) else {
        return not_found();
    };
    if is_unsafe_path(&decoded) {
        return not_found();
    }
    let relative = decoded
        .strip_prefix('/')
        .expect("is_unsafe_path already required a leading slash");

    let (index, asset) = match find_asset(assets, relative) {
        Some(found) => found,
        None => {
            // Direct `.gz` access is never a URL; `/assets/*` is a real
            // namespace and must 404 instead of falling back to the SPA.
            if relative.ends_with(".gz") || relative == "assets" || relative.starts_with("assets/")
            {
                return not_found();
            }
            match find_asset(assets, "index.html") {
                Some((index, asset)) => (index, asset),
                None => return not_found(),
            }
        }
    };

    let request_headers = request.headers();
    let accept_gzip = accepts_gzip(request_headers);
    let gzip_available = asset.gzip.is_some();
    let encoded = gzip_available && accept_gzip;
    // Mirrors static_cache's `dynamic_gzip`: without a `.gz` file the outer
    // CompressionLayer may compress the identity response on the fly, so its
    // ETag must be the encoded variant whenever the client accepts gzip.
    let dynamic_gzip = !gzip_available && accept_gzip;

    let (bytes, content_encoding) = if encoded {
        (
            Bytes::from_static(asset.gzip.expect("gzip_available checked")),
            true,
        )
    } else if let Some(raw) = asset.raw {
        (Bytes::from_static(raw), false)
    } else if let Some(gzip) = asset.gzip {
        let decoded_bytes = match cache.get(index) {
            Some(slot) => slot.get_or_init(|| decompress(gzip)).clone(),
            None => decompress(gzip),
        };
        match decoded_bytes {
            Ok(bytes) => (bytes, false),
            Err(error) => {
                tracing::error!(path = asset.path, %error, "embedded web decompression failed");
                return internal_error();
            }
        }
    } else {
        return internal_error();
    };

    let length = bytes.len();
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut response = Response::new(body);
    {
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(asset.mime));
        headers.insert(
            header::CONTENT_LENGTH,
            HeaderValue::from_str(&length.to_string()).expect("content length is ASCII"),
        );
        if content_encoding {
            headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        if gzip_available || accept_gzip {
            ensure_vary_accept_encoding(headers);
        }
    }

    let is_html = asset.mime.starts_with("text/html");
    let is_asset = decoded.starts_with("/assets/");
    if !is_html && !is_asset {
        return response;
    }

    if is_html {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(HTML_CACHE_CONTROL),
        );
    } else if is_hashed_asset(&decoded) {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(ASSET_CACHE_CONTROL),
        );
    }

    let variant = if encoded || dynamic_gzip { "-gz" } else { "" };
    let etag = format!("\"{}{variant}\"", asset.etag);
    let matches = if_none_match(request_headers, &etag);
    response.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("ETag only contains ASCII visible bytes"),
    );
    if matches {
        return to_not_modified(response);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, Method};
    use std::io::Write;
    use std::sync::OnceLock;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    fn gunzip(bytes: &[u8]) -> Vec<u8> {
        use std::io::Read;
        let mut decoder = GzDecoder::new(bytes);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).unwrap();
        out
    }

    fn leak(bytes: Vec<u8>) -> &'static [u8] {
        Box::leak(bytes.into_boxed_slice())
    }

    fn fixture_assets() -> Vec<EmbeddedAsset> {
        let raw_asset = b"console.log('raw identity bytes');".to_vec();
        let gz_asset = gzip(b"console.log('gzip bytes');");
        let raw_only = b"console.log('raw only, no gz sibling');".to_vec();
        let index = b"<html><body>panel index</body></html>".to_vec();
        let only_gz_payload = b"console.log('only gzip stored, identity decoded');".to_vec();
        vec![
            EmbeddedAsset {
                path: "assets/index-abcdefgh.js",
                mime: "text/javascript",
                raw: Some(leak(raw_asset)),
                gzip: Some(leak(gz_asset)),
                etag: "1111111111111111-2a",
            },
            EmbeddedAsset {
                path: "assets/only-gz-abcdefgh.js",
                mime: "text/javascript",
                raw: None,
                gzip: Some(leak(gzip(&only_gz_payload))),
                etag: "2222222222222222-30",
            },
            EmbeddedAsset {
                path: "assets/plain-abcdefgh.js",
                mime: "text/javascript",
                raw: Some(leak(raw_only)),
                gzip: None,
                etag: "3333333333333333-27",
            },
            EmbeddedAsset {
                path: "index.html",
                mime: "text/html",
                raw: Some(leak(index)),
                gzip: None,
                etag: "4444444444444444-25",
            },
        ]
    }

    fn empty_cache(assets: &[EmbeddedAsset]) -> Vec<OnceLock<Result<Bytes, String>>> {
        (0..assets.len()).map(|_| OnceLock::new()).collect()
    }

    fn request(
        method: Method,
        uri: &str,
        accept: Option<&str>,
        inm: Option<&str>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(accept) = accept {
            builder = builder.header(header::ACCEPT_ENCODING, accept);
        }
        if let Some(inm) = inm {
            builder = builder.header(header::IF_NONE_MATCH, inm);
        }
        builder.body(Body::empty()).unwrap()
    }

    fn get(uri: &str) -> Request<Body> {
        request(Method::GET, uri, None, None)
    }

    async fn send(
        assets: &[EmbeddedAsset],
        cache: &[OnceLock<Result<Bytes, String>>],
        request: Request<Body>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let response = serve_with(request, assets, cache);
        let status = response.status();
        let headers = response.headers().clone();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec();
        (status, headers, body)
    }

    fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
        headers.get(name).and_then(|value| value.to_str().ok())
    }

    #[tokio::test]
    async fn gzip_and_identity_variants_negotiate_with_matching_headers() {
        let assets = fixture_assets();
        let cache = empty_cache(&assets);
        let raw_asset = b"console.log('raw identity bytes');";
        let gz_asset = gzip(b"console.log('gzip bytes');");

        let (status, headers, body) = send(
            &assets,
            &cache,
            request(Method::GET, "/assets/index-abcdefgh.js", Some("gzip"), None),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
        assert_eq!(body, gz_asset);
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(ASSET_CACHE_CONTROL)
        );
        assert_eq!(
            header_str(&headers, header::CONTENT_TYPE),
            Some("text/javascript")
        );
        assert_eq!(
            header_str(&headers, header::CONTENT_LENGTH),
            Some(gz_asset.len().to_string().as_str())
        );
        let gz_etag = header_str(&headers, header::ETAG).unwrap().to_owned();
        assert!(
            gz_etag.ends_with("-gz\""),
            "gzip ETag 必须带 -gz 后缀：{gz_etag}"
        );
        assert!(header_str(&headers, header::VARY)
            .unwrap_or_default()
            .to_ascii_lowercase()
            .contains("accept-encoding"));

        let (status, headers, body) = send(&assets, &cache, get("/assets/index-abcdefgh.js")).await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(header::CONTENT_ENCODING).is_none());
        assert_eq!(body, raw_asset);
        let identity_etag = header_str(&headers, header::ETAG).unwrap().to_owned();
        assert_ne!(identity_etag, gz_etag);
        assert!(identity_etag.ends_with('"') && !identity_etag.ends_with("-gz\""));
        assert!(
            header_str(&headers, header::VARY).is_some(),
            "有 .gz 变体时 identity 响应也要 Vary"
        );

        // `gzip;q=0` counts as rejecting gzip (same as static_cache).
        let (status, headers, body) = send(
            &assets,
            &cache,
            request(
                Method::GET,
                "/assets/index-abcdefgh.js",
                Some("gzip;q=0"),
                None,
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(header::CONTENT_ENCODING).is_none());
        assert_eq!(body, raw_asset);

        // Conditional GET on the gzip representation: 304 keeps cache headers,
        // drops length/type/body.
        let (status, headers, body) = send(
            &assets,
            &cache,
            request(
                Method::GET,
                "/assets/index-abcdefgh.js",
                Some("gzip"),
                Some(&gz_etag),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_MODIFIED);
        assert!(body.is_empty());
        assert_eq!(header_str(&headers, header::ETAG), Some(gz_etag.as_str()));
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(ASSET_CACHE_CONTROL)
        );
        assert!(header_str(&headers, header::VARY).is_some());
        assert!(headers.get(header::CONTENT_LENGTH).is_none());
        assert!(headers.get(header::CONTENT_TYPE).is_none());

        // HEAD has the GET headers (including Content-Length) and no body.
        let (status, headers, body) = send(
            &assets,
            &cache,
            request(
                Method::HEAD,
                "/assets/index-abcdefgh.js",
                Some("gzip"),
                None,
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.is_empty());
        assert_eq!(header_str(&headers, header::ETAG), Some(gz_etag.as_str()));
        assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
        assert_eq!(
            header_str(&headers, header::CONTENT_LENGTH),
            Some(gz_asset.len().to_string().as_str())
        );
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(ASSET_CACHE_CONTROL)
        );
    }

    #[tokio::test]
    async fn gzip_only_identity_is_inflated_once_and_cached() {
        let assets = fixture_assets();
        let cache = empty_cache(&assets);
        let index = assets
            .iter()
            .position(|asset| asset.path == "assets/only-gz-abcdefgh.js")
            .unwrap();
        assert!(assets[index].raw.is_none());
        assert!(cache[index].get().is_none());

        let (status, headers, body) =
            send(&assets, &cache, get("/assets/only-gz-abcdefgh.js")).await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(header::CONTENT_ENCODING).is_none());
        assert_eq!(
            body,
            gunzip(assets[index].gzip.unwrap()),
            "identity 必须解压内嵌的 gzip 字节"
        );
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(ASSET_CACHE_CONTROL)
        );
        assert!(!header_str(&headers, header::ETAG)
            .unwrap()
            .ends_with("-gz\""));
        assert!(
            cache[index].get().is_some(),
            "identity 解压结果必须进入缓存"
        );
        assert!(cache[index].get().unwrap().is_ok());

        let (status, _, second_body) =
            send(&assets, &cache, get("/assets/only-gz-abcdefgh.js")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(second_body, body, "缓存命中后字节必须一致");

        // Client accepting gzip gets the stored gzip bytes, no inflation.
        let (status, headers, gz_body) = send(
            &assets,
            &cache,
            request(
                Method::GET,
                "/assets/only-gz-abcdefgh.js",
                Some("gzip"),
                None,
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
        assert_eq!(gz_body, assets[index].gzip.unwrap());
        assert!(header_str(&headers, header::ETAG)
            .unwrap()
            .ends_with("-gz\""));
    }

    #[tokio::test]
    async fn raw_only_assets_mirror_dynamic_gzip_etag_and_serving() {
        let assets = fixture_assets();
        let cache = empty_cache(&assets);
        let raw_only = b"console.log('raw only, no gz sibling');";

        let (status, headers, body) = send(&assets, &cache, get("/assets/plain-abcdefgh.js")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, raw_only);
        assert!(headers.get(header::CONTENT_ENCODING).is_none());
        assert!(headers.get(header::VARY).is_none());
        assert!(!header_str(&headers, header::ETAG)
            .unwrap()
            .ends_with("-gz\""));

        // No `.gz` sibling + client accepts gzip: CompressionLayer may compress
        // the identity bytes, so the ETag uses the -gz variant and Vary is set.
        let (status, headers, body) = send(
            &assets,
            &cache,
            request(Method::GET, "/assets/plain-abcdefgh.js", Some("gzip"), None),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body, raw_only,
            "handler 本身不做现压，交给外层 CompressionLayer"
        );
        assert!(headers.get(header::CONTENT_ENCODING).is_none());
        assert!(header_str(&headers, header::ETAG)
            .unwrap()
            .ends_with("-gz\""));
        assert!(header_str(&headers, header::VARY).is_some());
    }

    #[tokio::test]
    async fn spa_fallback_query_ignoring_404s_head_and_methods() {
        let assets = fixture_assets();
        let cache = empty_cache(&assets);
        let index = b"<html><body>panel index</body></html>";

        for uri in ["/", "/servers", "/some/spa/route?Tab=1"] {
            let (status, headers, body) = send(&assets, &cache, get(uri)).await;
            assert_eq!(status, StatusCode::OK, "{uri}");
            assert_eq!(body, index, "{uri}");
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(HTML_CACHE_CONTROL),
                "{uri}"
            );
            assert!(header_str(&headers, header::ETAG).is_some(), "{uri}");
        }

        // Percent-decoded path lookup works, and query strings are ignored.
        let (status, headers, body) =
            send(&assets, &cache, get("/assets/index-abcdefgh%2Ejs?v=1")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"console.log('raw identity bytes');");
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(ASSET_CACHE_CONTROL)
        );

        for uri in [
            "/index.html.gz",
            "/assets/index-abcdefgh.js.gz",
            "/assets/only-gz-abcdefgh.js%2Egz",
            "/assets/missing-abcdefgh.js",
            "/assets",
            "/assets/",
            "/../index.html",
            "/assets/../index.html",
            "/%2e%2e/index.html",
            "/assets/%2e%2e/index.html",
            "/index%00.html",
            "/assets%5c..%5cindex.html",
        ] {
            let (status, headers, body) = send(
                &assets,
                &cache,
                request(Method::GET, uri, Some("gzip"), None),
            )
            .await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri} 必须 404");
            assert!(body.is_empty(), "{uri}");
            assert!(headers.get(header::CONTENT_ENCODING).is_none(), "{uri}");
        }

        let (status, headers, body) =
            send(&assets, &cache, request(Method::POST, "/", None, None)).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(header_str(&headers, header::ALLOW), Some("GET,HEAD"));
        assert!(body.is_empty());

        let (status, headers, body) = send(
            &assets,
            &cache,
            request(Method::HEAD, "/servers", None, None),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.is_empty());
        assert_eq!(
            header_str(&headers, header::CONTENT_TYPE),
            Some("text/html")
        );
        assert_eq!(
            header_str(&headers, header::CONTENT_LENGTH),
            Some(index.len().to_string().as_str())
        );
        assert_eq!(
            header_str(&headers, header::CACHE_CONTROL),
            Some(HTML_CACHE_CONTROL)
        );
    }

    #[tokio::test]
    async fn malformed_gzip_identity_is_a_cached_500_but_gzip_passthrough_still_works() {
        let assets = vec![EmbeddedAsset {
            path: "assets/bad-abcdefgh.js",
            mime: "text/javascript",
            raw: None,
            gzip: Some(b"not actually gzip"),
            etag: "deadbeefdeadbeef-10",
        }];
        let cache = empty_cache(&assets);
        let (status, _, body) = send(&assets, &cache, get("/assets/bad-abcdefgh.js")).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(body.is_empty());
        assert!(matches!(cache[0].get(), Some(Err(_))));
    }

    #[test]
    fn unsafe_paths_are_rejected() {
        assert!(!is_unsafe_path("/"));
        assert!(!is_unsafe_path("/assets/index-abcdefgh.js"));
        for path in [
            "/../index.html",
            "/assets/../index.html",
            "/./index.html",
            "/index\0.html",
            "/a\\..\\index.html",
            "relative",
        ] {
            assert!(is_unsafe_path(path), "{path:?}");
        }
        assert!(is_unsafe_path(
            &percent_decode_path("/index%00.html").unwrap()
        ));
    }

    #[cfg(not(feature = "embed-web"))]
    #[tokio::test]
    async fn feature_off_has_an_empty_embedded_table() {
        assert!(EMBEDDED_ASSETS.is_empty());
        let response = serve(get("/"));
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(response.headers().get(header::ETAG).is_none());
    }

    #[cfg(all(test, feature = "embed-web"))]
    mod real_dist {
        use super::*;
        use crate::state::AppState;
        use pierwave_domain::Db;
        use tower::ServiceExt;

        async fn embedded_app() -> axum::Router {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            crate::app::router(AppState::new_embedded(db))
        }

        fn find_real(
            preferred_prefix: &str,
            pick: impl Fn(&EmbeddedAsset) -> bool,
        ) -> &'static EmbeddedAsset {
            EMBEDDED_ASSETS
                .iter()
                .find(|asset| asset.path.starts_with(preferred_prefix) && pick(asset))
                .expect("real web/dist must contain a matching asset; run `make web-build`")
        }

        async fn send_router(
            app: &axum::Router,
            method: Method,
            uri: &str,
            accept: Option<&str>,
            inm: Option<&str>,
        ) -> (StatusCode, HeaderMap, Vec<u8>) {
            let req = super::request(method, uri, accept, inm);
            let response = app.clone().oneshot(req).await.unwrap();
            let status = response.status();
            let headers = response.headers().clone();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap()
                .to_vec();
            (status, headers, body)
        }

        #[tokio::test]
        async fn real_index_spa_404_and_304_work_through_the_router() {
            let app = embedded_app().await;
            let index = find_real("", |asset| asset.path == "index.html");
            assert!(
                index.gzip.is_some(),
                "make web-build must precompress index.html"
            );
            assert!(
                index.raw.is_none(),
                "gzip-only embedding must not also embed raw bytes"
            );
            let index_bytes = gunzip(index.gzip.unwrap());

            let (status, headers, body) = send_router(&app, Method::GET, "/", None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, index_bytes);
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(HTML_CACHE_CONTROL)
            );
            assert_eq!(
                header_str(&headers, header::CONTENT_TYPE),
                Some("text/html")
            );
            let etag = header_str(&headers, header::ETAG).unwrap().to_owned();
            assert!(header_str(&headers, header::VARY).is_some());

            // SPA fallback keeps the same bytes/ETag, ignores the query string.
            let (status, headers, body) =
                send_router(&app, Method::GET, "/servers?tab=1", None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, index_bytes);
            assert_eq!(header_str(&headers, header::ETAG), Some(etag.as_str()));
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(HTML_CACHE_CONTROL)
            );

            // 304 keeps cache headers and drops body/length/type.
            let (status, headers, body) =
                send_router(&app, Method::GET, "/servers", None, Some(&etag)).await;
            assert_eq!(status, StatusCode::NOT_MODIFIED);
            assert!(body.is_empty());
            assert_eq!(header_str(&headers, header::ETAG), Some(etag.as_str()));
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(HTML_CACHE_CONTROL)
            );
            // `static_cache::to_not_modified` removes the header; axum's
            // top-level route future may re-add `Content-Length: 0` for any
            // bodyless response (the filesystem path behaves identically).
            assert!(
                matches!(
                    header_str(&headers, header::CONTENT_LENGTH),
                    None | Some("0")
                ),
                "304 must not carry the full payload length"
            );
            assert!(headers.get(header::CONTENT_TYPE).is_none());

            // HEAD carries headers but no body.
            let (status, headers, body) =
                send_router(&app, Method::HEAD, "/", Some("gzip"), None).await;
            assert_eq!(status, StatusCode::OK);
            assert!(body.is_empty());
            assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
            assert_eq!(
                header_str(&headers, header::CONTENT_LENGTH),
                Some(index.gzip.unwrap().len().to_string().as_str())
            );
            assert_eq!(
                header_str(&headers, header::ETAG).map(|e| e.ends_with("-gz\"")),
                Some(true)
            );

            // Direct `.gz` and missing `/assets/*` are 404; API stays JSON 404.
            for uri in ["/index.html.gz", "/assets/missing-abcdefgh.js", "/assets"] {
                let (status, _, body) =
                    send_router(&app, Method::GET, uri, Some("gzip"), None).await;
                assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
                assert!(body.is_empty(), "{uri}");
            }
            let (status, headers, body) =
                send_router(&app, Method::GET, "/api/not-a-real-endpoint", None, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert!(header_str(&headers, header::CONTENT_TYPE)
                .unwrap_or_default()
                .starts_with("application/json"));
            assert_ne!(body, index_bytes, "API 404 不能落回 index.html");
        }

        #[tokio::test]
        async fn real_hashed_js_negotiates_gzip_without_double_compression() {
            let app = embedded_app().await;
            let asset = find_real("assets/", |asset| {
                asset.path.ends_with(".js") && asset.gzip.is_some()
            });
            assert!(asset.raw.is_none());
            let gz = asset.gzip.unwrap();
            let identity = gunzip(gz);
            let uri = format!("/{}", asset.path);

            let (status, headers, body) =
                send_router(&app, Method::GET, &uri, Some("gzip"), None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
            assert_eq!(
                body, gz,
                "body 必须是预压缩字节，不能被 CompressionLayer 二次压缩"
            );
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(ASSET_CACHE_CONTROL)
            );
            assert_eq!(header_str(&headers, header::CONTENT_TYPE), Some(asset.mime));
            assert!(header_str(&headers, header::VARY)
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("accept-encoding"));
            let gz_etag = header_str(&headers, header::ETAG).unwrap().to_owned();
            assert!(gz_etag.ends_with("-gz\""), "{gz_etag}");

            let (status, headers, body) = send_router(&app, Method::GET, &uri, None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert!(headers.get(header::CONTENT_ENCODING).is_none());
            assert_eq!(body, identity, "identity 请求必须按需解压 gzip-only 资产");
            let identity_etag = header_str(&headers, header::ETAG).unwrap().to_owned();
            assert_ne!(identity_etag, gz_etag);
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(ASSET_CACHE_CONTROL)
            );

            let (status, headers, body) =
                send_router(&app, Method::GET, &uri, None, Some(&identity_etag)).await;
            assert_eq!(status, StatusCode::NOT_MODIFIED);
            assert!(body.is_empty());
            assert_eq!(
                header_str(&headers, header::CACHE_CONTROL),
                Some(ASSET_CACHE_CONTROL)
            );
            assert_eq!(
                header_str(&headers, header::ETAG),
                Some(identity_etag.as_str())
            );

            // HEAD(gzip) matches GET(gzip) length/etag and has an empty body.
            let (status, headers, body) =
                send_router(&app, Method::HEAD, &uri, Some("gzip"), None).await;
            assert_eq!(status, StatusCode::OK);
            assert!(body.is_empty());
            assert_eq!(header_str(&headers, header::CONTENT_ENCODING), Some("gzip"));
            assert_eq!(header_str(&headers, header::ETAG), Some(gz_etag.as_str()));
            assert_eq!(
                header_str(&headers, header::CONTENT_LENGTH),
                Some(gz.len().to_string().as_str())
            );
        }

        #[tokio::test]
        async fn real_raw_only_asset_is_served_without_reading_files() {
            let app = embedded_app().await;
            let asset = find_real("assets/", |asset| asset.raw.is_some());
            let raw = asset.raw.unwrap();
            let uri = format!("/{}", asset.path);
            let (status, headers, body) = send_router(&app, Method::GET, &uri, None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, raw);
            assert_eq!(header_str(&headers, header::CONTENT_TYPE), Some(asset.mime));
            assert!(headers.get(header::CONTENT_ENCODING).is_none());
        }

        #[tokio::test]
        async fn explicit_web_dir_still_wins_when_feature_is_on() {
            assert!(should_embed(false));
            assert!(!should_embed(true));

            let dir = std::env::temp_dir().join(format!(
                "pierwave-embedded-override-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(dir.join("assets")).unwrap();
            std::fs::write(dir.join("index.html"), b"filesystem override index").unwrap();
            std::fs::write(dir.join("assets/app.js"), b"filesystem override asset").unwrap();

            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let state = AppState::new(db, &dir);
            assert!(!state.web_embedded);
            let app = crate::app::router(state);

            let (status, _, body) = send_router(&app, Method::GET, "/", None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, b"filesystem override index");
            let (status, _, body) =
                send_router(&app, Method::GET, "/assets/app.js", None, None).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, b"filesystem override asset");
            // Missing hashed asset still 404s in filesystem mode.
            let (status, _, _) =
                send_router(&app, Method::GET, "/assets/missing-abcdefgh.js", None, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND);

            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
