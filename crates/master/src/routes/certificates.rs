//! 证书管理（第一步：上传 + 被节点引用 + 随期望态下发，暂不做 ACME）。
//!
//! 契约见 `docs/CERTS.md`：
//! * 列表/创建响应只回元数据，私钥与证书正文永不出现在任何 GET 里；
//! * 删除被节点引用的证书返回 400 并提示引用数；
//! * 解析失败是业务错误（400），不是 500。

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use pierwave_domain::{certificate, repo};

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub async fn list(State(state): State<AppState>, user: CurrentUser) -> AppResult<Json<Value>> {
    user.require_admin()?;
    let items = repo::certificates::list_views(&state.db.pool, repo::now()).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub struct CreateCertificate {
    pub name: String,
    pub cert_pem: String,
    pub key_pem: String,
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Json(req): Json<CreateCertificate>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::coded(
            "certificate.name_required",
            None,
            "证书名称不能为空",
        ));
    }
    if name.chars().count() > 64 {
        return Err(AppError::coded(
            "certificate.name_too_long",
            Some(json!({ "max": 64 })),
            "证书名称最多 64 个字符",
        ));
    }

    let parsed = certificate::parse(&req.cert_pem, &req.key_pem).map_err(|error| {
        // 四种解析失败各有稳定错误码；前端翻译后分别提示，不能折叠成一句
        // 「证书或私钥无法解析」。错误正文仍是领域层的可读消息，供旧前端兜底。
        AppError::coded(error.code(), None, error.to_string())
    })?;

    let cert = repo::certificates::create(
        &state.db.pool,
        repo::certificates::NewCertificate {
            name: name.to_string(),
            domains: parsed.domains,
            cert_pem: req.cert_pem,
            key_pem: req.key_pem,
            not_before: parsed.not_before,
            not_after: parsed.not_after,
        },
    )
    .await?;

    let view = repo::certificates::view_by_id(&state.db.pool, &cert.id, repo::now())
        .await?
        .ok_or_else(|| AppError::not_found("certificate.not_found", None, "资源不存在"))?;

    // 只记元数据：证书正文和私钥永远不进审计。
    crate::audit::record(
        &state,
        &user.0,
        "certificate.upload",
        &view.id,
        json!({
            "name": &view.name,
            "domains": &view.domains,
            "not_before": view.not_before,
            "not_after": view.not_after,
        }),
    )
    .await;

    Ok(Json(json!({ "certificate": view })))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    user.require_admin()?;

    // 先给业务提示，避免外键/悬挂引用变成 500。
    // 链组（`chain_groups.cert_id`）也引用证书：漏掉它会让删除后的下一次 apply
    // 因为「某组缺证书」把整条 TLS 链停掉。
    let nodes = repo::certificates::count_node_references(&state.db.pool, &id).await?;
    // 停用链的组已删除，只留在 `chains.disabled_groups_json` 快照里；同样
    // 计入引用，否则删证书后重新启用链会缺证书。
    let chains = repo::certificates::count_chain_references(&state.db.pool, &id).await?
        + repo::certificates::count_disabled_snapshot_references(&state.db.pool, &id).await?;
    let references = nodes + chains;
    if references > 0 {
        return Err(AppError::coded(
            "certificate.in_use",
            Some(json!({ "references": references, "nodes": nodes, "chains": chains })),
            format!("该证书被 {nodes} 个节点、{chains} 条链引用，无法删除"),
        ));
    }
    let removed = repo::certificates::view_by_id(&state.db.pool, &id, repo::now()).await?;
    if !repo::certificates::delete(&state.db.pool, &id).await? {
        return Err(AppError::not_found(
            "certificate.not_found",
            None,
            "资源不存在",
        ));
    }
    if let Some(removed) = removed {
        crate::audit::record(
            &state,
            &user.0,
            "certificate.delete",
            &id,
            json!({
                "name": &removed.name,
                "domains": &removed.domains,
            }),
        )
        .await;
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use serde_json::json;
    use tower::ServiceExt;

    use pierwave_domain::models::CertificateView;
    use pierwave_domain::Db;
    use pierwave_proto::MasterMessage;

    // 一次性自签测试证书（CN=example.com），仅用于测试；不是任何真实环境的密钥。
    const TEST_CERT_PEM: &str = include_str!("../../../domain/tests/fixtures/test-cert.pem");
    const TEST_KEY_PEM: &str = include_str!("../../../domain/tests/fixtures/test-key.pem");
    const TEST_OTHER_KEY_PEM: &str =
        include_str!("../../../domain/tests/fixtures/test-other-key.pem");

    async fn setup() -> (Router, AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let user = repo::users::create(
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
        let (token, _) = repo::sessions::create(&db.pool, &user.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        let app = crate::app::router(state.clone());
        (
            app,
            state,
            format!("{}={token}", crate::auth::SESSION_COOKIE),
        )
    }

    async fn request(
        app: &Router,
        cookie: Option<&str>,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, cookie);
        }
        let body = match body {
            Some(body) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, value)
    }

    async fn create_server(app: &Router, cookie: &str) -> String {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            "/api/v1/servers",
            Some(json!({"name": "hk-1", "address": "1.2.3.4"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        body["server"]["id"].as_str().unwrap().to_string()
    }

    async fn upload_cert(app: &Router, cookie: &str) -> CertificateView {
        let (status, body) = request(
            app,
            Some(cookie),
            Method::POST,
            "/api/v1/certificates",
            Some(json!({
                "name": "example.com",
                "cert_pem": TEST_CERT_PEM,
                "key_pem": TEST_KEY_PEM,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "上传应成功：{body}");
        serde_json::from_value(body["certificate"].clone()).unwrap()
    }

    /// 四种证书解析失败必须各自返回稳定 code，前端才能分别翻译/提示；
    /// 旧前端的 `certificate.invalid` 翻译仍保留作兜底。
    #[tokio::test]
    async fn upload_reports_distinct_error_codes_for_the_four_parse_failures() {
        let (app, _state, cookie) = setup().await;
        let encrypted_key =
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----\n";
        let cases = [
            ("not-a-pem", TEST_KEY_PEM, "certificate.bad_cert_pem"),
            (TEST_CERT_PEM, "not-a-pem", "certificate.bad_key_pem"),
            (TEST_CERT_PEM, encrypted_key, "certificate.key_encrypted"),
            (
                TEST_CERT_PEM,
                TEST_OTHER_KEY_PEM,
                "certificate.key_mismatch",
            ),
        ];
        let mut codes = std::collections::HashSet::new();
        for (index, (cert_pem, key_pem, expected)) in cases.into_iter().enumerate() {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                "/api/v1/certificates",
                Some(json!({
                    "name": format!("bad-{index}"),
                    "cert_pem": cert_pem,
                    "key_pem": key_pem,
                })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "case {index}: {body}");
            assert_eq!(body["code"], expected, "case {index}: {body}");
            assert!(
                body["error"].as_str().is_some_and(|text| !text.is_empty()),
                "错误正文仍要保留给旧前端兜底: {body}"
            );
            codes.insert(body["code"].as_str().unwrap().to_string());
        }
        assert_eq!(codes.len(), 4, "四个原因不能折叠成同一个错误码");
    }

    fn tls_node(cert_id: Option<&str>, port: i64) -> Value {
        let mut node = json!({
            "name": format!("tls-{port}"),
            "protocol": "trojan",
            "transport": "ws",
            "security": "tls",
            "port": port,
            "config": {
                "settings": {"clients": []},
                "stream": {"network": "ws", "security": "tls", "wsSettings": {"path": "/ws"}}
            }
        });
        if let Some(cert_id) = cert_id {
            node["cert_id"] = json!(cert_id);
        }
        node
    }

    #[tokio::test]
    async fn upload_lists_metadata_only_and_delete_works() {
        let (app, _state, cookie) = setup().await;

        let cert = upload_cert(&app, &cookie).await;
        assert_eq!(cert.name, "example.com");
        assert_eq!(cert.domains, vec!["example.com", "www.example.com"]);
        assert!(cert.days_left > 0, "证书有效期应在未来：{cert:?}");
        assert!(cert.has_key);
        assert!(cert.not_after > cert.not_before);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/certificates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let items = body["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], cert.id);
        assert!(items[0]["days_left"].as_i64().unwrap() > 0);
        assert_eq!(items[0]["has_key"], true);
        // 私钥与证书正文绝不能出现在列表响应里。
        let raw = body.to_string();
        assert!(!raw.contains("key_pem"), "列表不能返回私钥字段：{raw}");
        assert!(!raw.contains("cert_pem"), "列表不能返回证书正文字段：{raw}");
        assert!(!raw.contains("PRIVATE KEY"), "列表不能返回私钥正文：{raw}");
        assert!(
            !raw.contains("BEGIN CERTIFICATE"),
            "列表不能返回证书正文：{raw}"
        );

        let uri = format!("/api/v1/certificates/{}", cert.id);
        let (status, body) = request(&app, Some(&cookie), Method::DELETE, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/certificates",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["items"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn invalid_pem_returns_400_with_chinese_error() {
        let (app, _state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/certificates",
            Some(json!({"name": "坏证书", "cert_pem": "not-a-pem", "key_pem": "not-a-key"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("证书"),
            "错误信息应为中文业务提示：{body}"
        );

        // 证书与私钥不是一对：400，而不是把不可用的密钥下发出去。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            "/api/v1/certificates",
            Some(json!({"name": "错配", "cert_pem": TEST_CERT_PEM, "key_pem": TEST_OTHER_KEY_PEM})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("不匹配"), "{body}");
    }

    #[tokio::test]
    async fn tls_node_needs_cert_and_apply_ships_two_files_once() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");

        // TLS 节点不绑证书：直接 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(tls_node(None, 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("必须绑定证书"),
            "{body}"
        );

        // 不存在的证书 id 也是 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(tls_node(Some("missing-cert"), 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("不存在"), "{body}");

        let cert = upload_cert(&app, &cookie).await;

        // 两个节点共用一张证书。
        for port in [8443, 9443] {
            let (status, body) = request(
                &app,
                Some(&cookie),
                Method::POST,
                &nodes_uri,
                Some(tls_node(Some(&cert.id), port)),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "TLS 节点绑定证书应成功：{body}");
            assert_eq!(body["node"]["cert_id"], cert.id);
        }

        // 非 TLS 节点不允许携带 cert_id。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(json!({
                "name": "plain",
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "port": 443,
                "config": {"settings": {"clients": []}},
                "cert_id": cert.id,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("TLS 节点"),
            "{body}"
        );

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["warnings"].as_array().unwrap().is_empty(), "{body}");

        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };

        // 两个节点共用一个 cert_id：只写一份 .pem + 一份 .key。
        assert_eq!(
            desired.files.len(),
            2,
            "共用证书必须去重：{:?}",
            desired.files
        );
        let cert_path = format!("/usr/local/etc/xray/certs/{}.pem", cert.id);
        let key_path = format!("/usr/local/etc/xray/certs/{}.key", cert.id);
        let cert_file = desired.files.iter().find(|f| f.path == cert_path).unwrap();
        let key_file = desired.files.iter().find(|f| f.path == key_path).unwrap();
        assert_eq!(cert_file.mode, 0o644);
        assert_eq!(key_file.mode, 0o600);
        assert_eq!(cert_file.content, TEST_CERT_PEM);
        assert_eq!(key_file.content, TEST_KEY_PEM);

        let inbounds = desired.xray["inbounds"].as_array().unwrap();
        assert_eq!(inbounds.len(), 3, "两个业务节点 + api");
        for inbound in &inbounds[..2] {
            let certificates = inbound["streamSettings"]["tlsSettings"]["certificates"]
                .as_array()
                .unwrap_or_else(|| panic!("TLS 节点必须带 certificates：{inbound}"));
            assert_eq!(certificates.len(), 1);
            assert_eq!(certificates[0]["certificateFile"], cert_path);
            assert_eq!(certificates[0]["keyFile"], key_path);
        }

        // 被节点引用时删除证书 → 400，并提示引用数。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::DELETE,
            &format!("/api/v1/certificates/{}", cert.id),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("2 个节点"),
            "应提示引用数：{body}"
        );

        // TLS 节点通过 PATCH 解绑证书 → 400。
        let node_id = {
            let (_, body) = request(&app, Some(&cookie), Method::GET, &nodes_uri, None).await;
            body["items"][0]["id"].as_str().unwrap().to_string()
        };
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"cert_id": null})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("必须绑定证书"),
            "{body}"
        );
    }

    #[tokio::test]
    async fn patch_can_rebind_and_rejects_clearing_tls_cert() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        let nodes_uri = format!("/api/v1/servers/{server_id}/nodes");
        let cert_a = upload_cert(&app, &cookie).await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(tls_node(Some(&cert_a.id), 8443)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let node_id = body["node"]["id"].as_str().unwrap().to_string();

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &nodes_uri,
            Some(json!({
                "name": "plain",
                "protocol": "vless",
                "transport": "tcp",
                "security": "none",
                "port": 443,
                "config": {"settings": {"clients": []}}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let plain_id = body["node"]["id"].as_str().unwrap().to_string();

        // 非 TLS 节点禁止绑定证书。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{plain_id}"),
            Some(json!({"cert_id": cert_a.id})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].as_str().unwrap().contains("TLS"), "{body}");

        // 造第二张证书，验证 PATCH 能真正改绑定。
        let now = repo::now();
        let cert_b = repo::certificates::create(
            &state.db.pool,
            repo::certificates::NewCertificate {
                name: "second".into(),
                domains: vec!["second.example.com".into()],
                cert_pem: TEST_CERT_PEM.into(),
                key_pem: TEST_KEY_PEM.into(),
                not_before: now - 86_400,
                not_after: now + 365 * 86_400,
            },
        )
        .await
        .unwrap();
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"cert_id": cert_b.id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["node"]["cert_id"], cert_b.id);

        // TLS 节点解绑 → 400。
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            Some(json!({"cert_id": null})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"].as_str().unwrap().contains("必须绑定证书"),
            "{body}"
        );

        // 下发时用的是改绑后的证书。
        let mut subscription = state.hub.subscribe(&server_id);
        let (status, _) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(desired.files.len(), 2);
        assert_eq!(
            desired.files[0].path,
            format!("/usr/local/etc/xray/certs/{}.pem", cert_b.id)
        );
        assert_eq!(
            desired.files[1].path,
            format!("/usr/local/etc/xray/certs/{}.key", cert_b.id)
        );
    }

    #[tokio::test]
    async fn apply_skips_legacy_tls_node_without_cert() {
        let (app, state, cookie) = setup().await;
        let server_id = create_server(&app, &cookie).await;
        // 迁移前的历史数据可以绕过接口直接落库，apply 时必须降级成 warning。
        repo::nodes::create(
            &state.db.pool,
            &server_id,
            repo::nodes::NewNode {
                tag: Some("legacy".into()),
                name: "历史 TLS 节点".into(),
                protocol: "trojan".into(),
                transport: "ws".into(),
                security: "tls".into(),
                port: 8443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": []},
                    "stream": {"network": "ws", "security": "tls"}
                })
                .to_string(),
                enabled: true,
                cert_id: None,
                bandwidth_kbps: None,
                tags: Vec::new(),
                region: None,
            },
        )
        .await
        .unwrap();

        let mut subscription = state.hub.subscribe(&server_id);
        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::POST,
            &format!("/api/v1/servers/{server_id}/apply"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let warnings = body["warnings"].as_array().unwrap();
        assert_eq!(warnings.len(), 1, "{body}");
        assert!(
            warnings[0].as_str().unwrap().contains("未绑定证书"),
            "{body}"
        );

        let MasterMessage::Desired(desired) = subscription.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        assert_eq!(
            desired.xray["inbounds"].as_array().unwrap().len(),
            1,
            "只剩 api"
        );
        assert!(desired.files.is_empty());
    }

    #[tokio::test]
    async fn overview_counts_certs_expiring_within_30_days() {
        let (app, state, cookie) = setup().await;

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/stats/overview",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["alerts"]["expiring_certs"], 0, "没有证书时为 0");

        let now = repo::now();
        for (name, not_after) in [
            ("10 天后到期", now + 10 * 86_400),
            ("已过期", now - 86_400),
            ("一年后到期", now + 365 * 86_400),
        ] {
            repo::certificates::create(
                &state.db.pool,
                repo::certificates::NewCertificate {
                    name: name.into(),
                    domains: vec!["example.com".into()],
                    cert_pem: TEST_CERT_PEM.into(),
                    key_pem: TEST_KEY_PEM.into(),
                    not_before: now - 86_400,
                    not_after,
                },
            )
            .await
            .unwrap();
        }

        let (status, body) = request(
            &app,
            Some(&cookie),
            Method::GET,
            "/api/v1/stats/overview",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body["alerts"]["expiring_certs"], 2,
            "10 天内到期 + 已过期都计入：{body}"
        );
        // 原有字段不能被破坏。
        assert!(body["alerts"]["expired_instances"].is_number());
        assert!(body["alerts"]["offline_servers"].is_number());
    }
    /// 链组也引用证书：删除保护必须把 `chain_groups.cert_id` 算进去，
    /// 否则删掉后下一次 apply 会因为「组缺证书」把整条 TLS 链停掉。
    #[tokio::test]
    async fn deleting_a_certificate_referenced_by_a_chain_is_rejected() {
        let (app, state, cookie) = setup().await;
        let entry = create_server(&app, &cookie).await;
        let (exit, _) = repo::servers::create(&state.db.pool, "jp-1", "10.0.0.2", "external")
            .await
            .unwrap();
        let cert = upload_cert(&app, &cookie).await;

        let chain = repo::chains::create(
            &state.db.pool,
            repo::chains::NewChain {
                name: "链引用".into(),
                target_host: "1.1.1.1".into(),
                target_port: 443,
                enabled: true,
                engine: "realm".into(),
                protocol: "tcp".into(),
                transport: "tls".into(),
                tunnel_security: "tls".into(),
                groups: vec![
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: None,
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: entry.clone(),
                            listen_port: 9001,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                    repo::chains::NewChainGroup {
                        name: None,
                        strategy: "round_robin".into(),
                        cert_id: Some(cert.id.clone()),
                        public_port: None,
                        use_internal_address: false,
                        members: vec![repo::chains::NewChainGroupMember {
                            server_id: exit.id.clone(),
                            listen_port: 9002,
                            priority: 0,
                            weight: 1,
                        }],
                    },
                ],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let uri = format!("/api/v1/certificates/{}", cert.id);
        let (status, body) = request(&app, Some(&cookie), Method::DELETE, &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "certificate.in_use");
        assert_eq!(body["params"]["chains"], 1, "{body}");
        assert_eq!(body["params"]["nodes"], 0, "{body}");

        // 模拟用户自助停用后的形状：组被删空，引用只留在
        // `chains.disabled_groups_json` 快照里。证书引用保护仍必须算上它，
        // 否则重新启用链时会缺证书。
        let snapshot = json!({
            "groups": [{
                "name": null,
                "strategy": "round_robin",
                "cert_id": cert.id,
                "public_port": null,
                "use_internal_address": false,
                "members": [{
                    "server_id": exit.id,
                    "priority": 0,
                    "weight": 1
                }]
            }]
        });
        let disabled = repo::chains::update(
            &state.db.pool,
            &chain.chain.id,
            repo::chains::UpdateChain {
                enabled: Some(false),
                groups: Some(Vec::new()),
                disabled_groups_json: Some(snapshot.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(disabled.is_some());
        assert!(
            repo::chains::disabled_groups_json(&state.db.pool, &chain.chain.id)
                .await
                .unwrap()
                .is_some_and(|raw| raw.contains(&cert.id)),
            "停用链快照必须包含证书引用"
        );
        let (status, body) = request(&app, Some(&cookie), Method::DELETE, &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "certificate.in_use");
        assert_eq!(
            body["params"]["chains"], 1,
            "停用链快照里的引用必须计入：{body}"
        );

        // 解除引用后可以删除。
        repo::chains::delete(&state.db.pool, &chain.chain.id)
            .await
            .unwrap();
        let (status, _) = request(&app, Some(&cookie), Method::DELETE, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
    }
}
