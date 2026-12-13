//! 公开状态页的实时速率 WebSocket（`GET /api/v1/public/ws`，无需登录）。
//!
//! 协议 33 起 Agent 每秒在原有连接上发 `NetSample`；主控把差分结果通过这里
//! 推给公开页。**HTTP `GET /api/v1/public/status` 仍是权威服务器列表**：WS 只
//! 更新速率，不负责增删服务器（增删通过 `rates` / `removed` 通知）。
//!
//! 线消息只有两种：
//!
//! ```jsonc
//! // 连接后的首帧：当前所有已知速率（可能为空）
//! {"type":"rates","at":1763000000,
//!  "servers":[{"id":"...","rx_bps":1234.5,"tx_bps":678.0}]}
//!
//! // 之后每秒只在有变化时发；`servers` 是变化的子集，不是全量
//! {"type":"rates","at":1763000001,
//!  "servers":[{"id":"...","rx_bps":1300.0,"tx_bps":700.0}]}
//!
//! // 服务器下线 / 被隐藏 / 速率过期
//! {"type":"removed","ids":["..."]}
//! ```
//!
//! # 资源保护 / Resource limits
//!
//! * 全局连接上限 [`PUBLIC_WS_MAX_CONNECTIONS`]（128），单 IP 上限
//!   [`PUBLIC_WS_MAX_CONNECTIONS_PER_IP`]（8）。**回环地址不豁免**，否则一条
//!   本机脚本就能占满全部名额。超限在 Upgrade 阶段返回 503，不建立 socket。
//! * ping 每 [`PUBLIC_WS_PING_INTERVAL`]（30s）发一次；[`PUBLIC_WS_IDLE_TIMEOUT`]
//!   （60s）内没有收到任何客户端帧（正常客户端至少会回 pong）就关闭。
//! * 每次 `socket.send` 最多等 [`PUBLIC_WS_WRITE_TIMEOUT`]（5s）：慢客户端不读时
//!   TCP 缓冲会填满，超时即断开，permit 立即归还。
//! * 客户端数据帧一律拒绝（公开 WS 是只读的）：单帧 / 单消息上限
//!   [`PUBLIC_WS_MAX_MESSAGE`]（4 KiB），大帧由底层直接判定超限并断开，不会无限读取。
//! * 每个连接独立持有 `broadcast` 接收端：读得慢会得到 `Lagged` 并跳过旧帧，
//!   后台聚合与其它连接不受影响。
//!
//! 注意：`/api/v1/public/ws` 属于公开路径（不受 IP 认证失败锁定影响），但
//! Upgrade 请求会计入公开读取限流（默认每 IP 每分钟 60 次，见 `app.rs`）；
//! 长连接本身不按秒计费。这里用的是公开读取限流，**不是登录失败限流**。

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Extension, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::error::AppError;
use crate::public_rates::{
    PublicRateEvent, PublicRateService, PublicWsLimit, PublicWsPermit, PublicWsTimeouts,
};
use crate::state::AppState;

/// 客户端单条消息 / 单个帧的上限。公开 WS 只接受控制帧，不需要大消息；
/// 4 KiB 足够容纳任何合理的 keepalive，超过即由 tungstenite 判定超限。
const PUBLIC_WS_MAX_MESSAGE: usize = 4 * 1024;

pub async fn ws(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    // 生产由 `into_make_service_with_connect_info` 注入；测试里可以缺省，
    // 缺省时按 XFF 解析（与 HTTP 的 ClientIp 规则一致）。
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    State(state): State<AppState>,
) -> Response {
    let peer = peer.map(|Extension(ConnectInfo(addr))| addr.ip());
    // 与 HTTP / Agent WS 共用同一套 XFF 信任边界与 IPv6 `/64` 归一规则：
    // 反代后面的真实客户端不会因为共享回环对端而挤进同一个桶。
    let ip =
        crate::routes::auth::client_ip_with_peer(&headers, peer).map(|addr| addr.throttle_key());
    let timeouts = state.public_rates.ws_timeouts();

    // 先占连接名额，再升级：超出上限的请求直接 503，不建立 socket。
    match state.public_rates.try_acquire_connection(ip) {
        Ok(permit) => ws
            .max_message_size(PUBLIC_WS_MAX_MESSAGE)
            .max_frame_size(PUBLIC_WS_MAX_MESSAGE)
            .on_upgrade(move |socket| handle(socket, state, permit, timeouts)),
        Err(limit) => too_many_connections(limit, &state),
    }
}

fn too_many_connections(limit: PublicWsLimit, state: &AppState) -> Response {
    let rates: &PublicRateService = &state.public_rates;
    match limit {
        PublicWsLimit::Global => {
            let max = rates.max_connections();
            tracing::warn!(max, "公开实时速率全局连接数已达上限");
            AppError::service_unavailable(
                "public_ws.too_many_connections",
                Some(json!({ "max": max })),
                "公开实时速率连接数已达上限，请稍后再试 / Too many public rate WebSocket connections, please retry later",
            )
            .into_response()
        }
        PublicWsLimit::PerIp => {
            let max = rates.max_connections_per_ip();
            tracing::warn!(max, "公开实时速率单 IP 连接数已达上限");
            AppError::service_unavailable(
                "public_ws.too_many_connections_per_ip",
                Some(json!({ "max": max })),
                "该 IP 的公开实时速率连接数已达上限，请稍后再试 / Too many public rate WebSocket connections from this IP, please retry later",
            )
            .into_response()
        }
    }
}

async fn handle(
    mut socket: WebSocket,
    state: AppState,
    _permit: PublicWsPermit,
    timeouts: PublicWsTimeouts,
) {
    // 先订阅再取首帧：`initial_snapshot` 内部把序号推进到当前值，
    // 序号不大于首帧的广播事件会被跳过，避免首帧之后又收到更旧的一帧。
    let mut events = state.public_rates.subscribe();
    let snapshot = state.public_rates.initial_snapshot(&state).await;
    let first_seq = snapshot.seq;

    let initial = PublicRateEvent::Rates {
        at: snapshot.at,
        servers: snapshot.servers,
    };
    if send_event(&mut socket, &initial, timeouts.write, &state.public_rates)
        .await
        .is_err()
    {
        return;
    }

    let mut ping = tokio::time::interval(timeouts.ping);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // 首个 tick 立即触发；先消费掉，避免升级完成后马上发 ping。
    ping.tick().await;
    // 浏览器脚本看不到 WebSocket 协议层的 ping；速率不变时服务端也不会发
    // rates。客户端 30 秒无数据就会判半开并重连，所以额外发一条 JSON 保活帧。
    let mut keepalive = tokio::time::interval(std::time::Duration::from_secs(15));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await;

    // 空闲计时器：收到客户端任何帧都会重置；不重置的话「读完首帧就装死」
    // 的连接会一直占着 permit。
    let idle = tokio::time::sleep(timeouts.idle);
    tokio::pin!(idle);

    loop {
        tokio::select! {
            _ = &mut idle => {
                tracing::debug!("公开实时速率连接空闲超时，关闭");
                let _ = send_with_timeout(
                    &mut socket,
                    close_frame(close_code::AWAY, "idle timeout"),
                    timeouts.write,
                    &state.public_rates,
                )
                .await;
                break;
            }
            incoming = socket.recv() => {
                let message = match incoming {
                    Some(Ok(message)) => message,
                    Some(Err(error)) => {
                        tracing::debug!(%error, "公开实时速率连接读失败，关闭");
                        break;
                    }
                    None => break,
                };
                // 任何入站帧都算「链路还活着」；数据帧之后仍然关闭，
                // 但先把空闲计时推后，避免把「正在读大帧」误判为空闲。
                idle.as_mut().reset(tokio::time::Instant::now() + timeouts.idle);
                match message {
                    Message::Close(_) => break,
                    Message::Ping(payload) => {
                        // 底层通常会自动回 pong；这里显式回一次，语义更明确。
                        if send_with_timeout(
                            &mut socket,
                            Message::Pong(payload),
                            timeouts.write,
                            &state.public_rates,
                        )
                        .await
                        .is_err()
                        {
                            break;
                        }
                    }
                    Message::Pong(_) => {}
                    Message::Text(_) | Message::Binary(_) => {
                        // 公开 WS 是只读的：不接受业务上行。直接按策略关闭，
                        // 而不是继续读取帧——避免客户端用数据流长期占用名额。
                        let _ = send_with_timeout(
                            &mut socket,
                            close_frame(close_code::POLICY, "read-only connection"),
                            timeouts.write,
                            &state.public_rates,
                        )
                        .await;
                        break;
                    }
                }
            }
            event = events.recv() => {
                match event {
                    Ok(envelope) => {
                        // 已经包含在首帧（或更早的广播）里的旧序号直接跳过。
                        if envelope.seq <= first_seq {
                            continue;
                        }
                        if send_event(
                            &mut socket,
                            &envelope.event,
                            timeouts.write,
                            &state.public_rates,
                        )
                        .await
                        .is_err()
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        // 慢客户端：跳过积压的旧帧，不阻塞后台广播或其它连接。
                        tracing::debug!(skipped, "公开实时速率客户端滞后，跳过旧帧");
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = keepalive.tick() => {
                let heartbeat = format!(r#"{{"type":"heartbeat","at":{}}}"#, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs());
                if send_with_timeout(
                    &mut socket,
                    Message::Text(heartbeat.into()),
                    timeouts.write,
                    &state.public_rates,
                )
                .await
                .is_err()
                {
                    break;
                }
            }
            _ = ping.tick() => {
                if send_with_timeout(
                    &mut socket,
                    Message::Ping(Vec::new().into()),
                    timeouts.write,
                    &state.public_rates,
                )
                .await
                .is_err()
                {
                    break;
                }
            }
        }
    }
}

fn close_frame(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// 有超时的 `socket.send`。慢客户端不读时 `send` 会一直等 TCP 可写；
/// 超时后由调用方断开连接并释放 permit，而不是无限期占着名额。
async fn send_with_timeout(
    socket: &mut WebSocket,
    message: Message,
    write_timeout: Duration,
    rates: &PublicRateService,
) -> Result<(), ()> {
    match tokio::time::timeout(write_timeout, socket.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => {
            tracing::debug!(%error, "公开实时速率连接写失败");
            Err(())
        }
        Err(_) => {
            rates.note_write_timeout();
            tracing::debug!(
                timeout_ms = write_timeout.as_millis(),
                "公开实时速率连接写超时，断开慢客户端"
            );
            Err(())
        }
    }
}

async fn send_event(
    socket: &mut WebSocket,
    event: &PublicRateEvent,
    write_timeout: Duration,
    rates: &PublicRateService,
) -> Result<(), ()> {
    let payload = serde_json::to_string(event).map_err(|error| {
        tracing::error!(%error, "序列化公开实时速率事件失败");
    })?;
    send_with_timeout(socket, Message::Text(payload.into()), write_timeout, rates).await
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;
    use std::time::{Duration, Instant};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::routing::get;
    use axum::Router;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
    use tower::ServiceExt;

    use pierwave_domain::repo;
    use pierwave_domain::Db;
    use pierwave_proto::NetSample;

    use crate::public_rates::{PublicRateService, PublicWsTimeouts, RateRow};

    use super::*;

    type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    struct TestServer {
        addr: SocketAddr,
        task: tokio::task::JoinHandle<()>,
    }

    impl TestServer {
        /// 只挂 WS 路由：用于连接上限 / 超时 / 大帧等纯连接行为。
        async fn start(state: AppState) -> Self {
            let app = Router::new()
                .route("/api/v1/public/ws", get(ws))
                .with_state(state);
            Self::serve(app).await
        }

        /// 完整应用路由：用于「管理端 PATCH 后 WS 发 removed」等端到端用例。
        async fn start_app(state: AppState) -> (Self, Router) {
            let app = crate::app::router(state);
            (Self::serve(app.clone()).await, app)
        }

        async fn serve(app: Router) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let task = tokio::spawn(async move {
                let _ = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await;
            });
            Self { addr, task }
        }

        fn url(&self) -> String {
            format!("ws://{}/api/v1/public/ws", self.addr)
        }

        async fn connect(&self) -> (WsClient, StatusCode) {
            self.connect_with_ip(None).await.unwrap()
        }

        /// `Some(ip)` 会带 `X-Forwarded-For`：测试里对端是回环（可信代理），
        /// 因此 XFF 生效，可模拟多个不同客户端 IP。`None` 走真实对端 127.0.0.1。
        async fn connect_with_ip(
            &self,
            ip: Option<&str>,
        ) -> Result<(WsClient, StatusCode), Box<tokio_tungstenite::tungstenite::Error>> {
            let mut request = self.url().into_client_request().unwrap();
            if let Some(ip) = ip {
                request.headers_mut().insert(
                    "x-forwarded-for",
                    tokio_tungstenite::tungstenite::http::HeaderValue::from_str(ip).unwrap(),
                );
            }
            let (socket, response) = tokio_tungstenite::connect_async(request)
                .await
                .map_err(Box::new)?;
            Ok((socket, response.status()))
        }

        async fn connect_err(&self) -> tokio_tungstenite::tungstenite::Error {
            *self.connect_with_ip(None).await.unwrap_err()
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn test_state() -> (AppState, String, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&db.pool, &server.id)
            .await
            .unwrap();
        (AppState::new(db, "web/dist"), server.id, server.name)
    }

    async fn state_with_admin() -> (AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = repo::users::create(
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
        let (token, _) = repo::sessions::create(&db.pool, &admin.id, 3600, None)
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");
        (state, format!("{}={token}", crate::auth::SESSION_COOKIE))
    }

    async fn next_text(socket: &mut WsClient) -> Option<serde_json::Value> {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
                .await
                .ok()??;
            match frame.ok()? {
                ClientMessage::Text(text) => return Some(serde_json::from_str(&text).unwrap()),
                ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
                _ => return None,
            }
        }
    }

    /// 一直读，直到某一帧的 `servers` 里出现指定 id（其它帧跳过）。
    async fn next_rates_with_id(socket: &mut WsClient, id: &str) -> serde_json::Value {
        for _ in 0..256 {
            let Some(frame) = next_text(socket).await else {
                panic!("连接提前关闭，没等到 id = {id}");
            };
            if frame["servers"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|row| row["id"] == id))
            {
                return frame;
            }
        }
        panic!("没有等到 id = {id} 的速率帧");
    }

    async fn wait_until(mut check: impl FnMut() -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if check() {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn wait_for_close(socket: &mut WsClient, wait: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            match tokio::time::timeout(remaining, socket.next()).await {
                Ok(None) => return true,
                Ok(Some(Ok(ClientMessage::Close(_)))) => return true,
                Ok(Some(Ok(ClientMessage::Ping(_) | ClientMessage::Pong(_)))) => continue,
                Ok(Some(Ok(_))) => continue,
                Ok(Some(Err(_))) => return true,
                Err(_) => return false,
            }
        }
    }

    fn feed(service: &PublicRateService, server_id: &str, at: i64, rx: u64, tx: u64) {
        service.observe_at(
            server_id,
            NetSample {
                at,
                rx_bytes: rx,
                tx_bytes: tx,
            },
            Instant::now(),
        );
    }

    fn assert_http_error(
        error: tokio_tungstenite::tungstenite::Error,
        status: StatusCode,
        code: &str,
        param: &str,
        value: i64,
    ) {
        match error {
            tokio_tungstenite::tungstenite::Error::Http(response) => {
                assert_eq!(response.status(), status);
                let body = response.body().as_ref().unwrap();
                let body: serde_json::Value = serde_json::from_slice(body).unwrap();
                assert_eq!(body["code"], code, "{body}");
                assert_eq!(body["params"][param], value, "{body}");
            }
            other => panic!("必须是 HTTP {status}，实际 {other:?}"),
        }
    }

    async fn send_json(
        app: &Router,
        cookie: &str,
        method: Method,
        uri: &str,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("cookie", cookie)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }

    /// 首帧是当前速率快照；之后每秒只发变化的服务器；速率过期后发 removed。
    #[tokio::test]
    async fn first_frame_then_updates_then_removed() {
        let (state, server_id, _name) = test_state().await;
        feed(&state.public_rates, &server_id, 100, 1_000, 2_000);
        feed(&state.public_rates, &server_id, 101, 4_000, 3_000);
        state.public_rates.publish_tick(&state).await.unwrap();

        let server = TestServer::start(state.clone()).await;
        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);

        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["type"], "rates", "{first}");
        assert!(first["at"].as_i64().unwrap() > 0, "{first}");
        let rows = first["servers"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{first}");
        assert_eq!(rows[0]["id"], server_id, "{first}");
        assert_eq!(rows[0]["rx_bps"], 3_000.0, "{first}");
        assert_eq!(rows[0]["tx_bps"], 1_000.0, "{first}");

        // 新的一帧（+1 秒）只包含这台变化后的服务器。
        feed(&state.public_rates, &server_id, 102, 7_000, 5_000);
        state.public_rates.publish_tick(&state).await.unwrap();
        let update = next_text(&mut socket).await.expect("必须收到更新帧");
        assert_eq!(update["type"], "rates", "{update}");
        let rows = update["servers"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "更新帧是变化子集：{update}");
        assert_eq!(rows[0]["rx_bps"], 3_000.0, "{update}");
        assert_eq!(rows[0]["tx_bps"], 2_000.0, "{update}");

        // 把可见集合缓存推到过期，模拟服务器被隐藏 / 下线：必须发 removed。
        let later =
            Instant::now() + crate::public_rates::VISIBLE_SET_TTL + Duration::from_millis(1);
        state
            .public_rates
            .publish_tick_at(&state, later)
            .await
            .unwrap();
        let removed = next_text(&mut socket).await.expect("必须收到 removed");
        assert_eq!(removed["type"], "removed", "{removed}");
        assert_eq!(removed["ids"], json!([server_id]), "{removed}");
    }

    /// 只广播 `public_visible = 1 AND status = 'online'`：隐藏 / 离线的服务器
    /// 即使内存里有速率也不能出现在公开 payload 里。
    #[tokio::test]
    async fn hidden_and_offline_servers_are_filtered_out() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (visible, _) = repo::servers::create(&db.pool, "visible", "1.1.1.1", "external")
            .await
            .unwrap();
        let (hidden, _) = repo::servers::create(&db.pool, "hidden", "2.2.2.2", "external")
            .await
            .unwrap();
        let (offline, _) = repo::servers::create(&db.pool, "offline", "3.3.3.3", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&db.pool, &visible.id)
            .await
            .unwrap();
        repo::servers::mark_online(&db.pool, &hidden.id)
            .await
            .unwrap();
        repo::servers::set_public_visible(&db.pool, &hidden.id, false)
            .await
            .unwrap();
        // offline 保持默认的 offline 状态。
        let state = AppState::new(db, "web/dist");
        for id in [&visible.id, &hidden.id, &offline.id] {
            feed(&state.public_rates, id, 100, 1_000, 2_000);
            feed(&state.public_rates, id, 101, 2_000, 3_000);
        }
        state.public_rates.publish_tick(&state).await.unwrap();

        let server = TestServer::start(state.clone()).await;
        let mut socket = server.connect().await.0;
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        let ids: Vec<&str> = first["servers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            vec![visible.id.as_str()],
            "只允许可见且在线的服务器：{first}"
        );
    }

    /// 没有变化时不发任何帧：客户端只能拿到首帧，随后超时。
    #[tokio::test]
    async fn unchanged_rates_do_not_emit_frames() {
        let (state, server_id, _name) = test_state().await;
        feed(&state.public_rates, &server_id, 100, 1_000, 2_000);
        feed(&state.public_rates, &server_id, 101, 4_000, 3_000);
        state.public_rates.publish_tick(&state).await.unwrap();

        let server = TestServer::start(state.clone()).await;
        let mut socket = server.connect().await.0;
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["type"], "rates");

        state.public_rates.publish_tick(&state).await.unwrap();
        state.public_rates.publish_tick(&state).await.unwrap();
        let extra = tokio::time::timeout(Duration::from_millis(300), socket.next()).await;
        assert!(extra.is_err(), "无变化时不能每秒都推帧：{extra:?}");
    }

    /// 全局上限：最后一个名额仍能正常升级（101），下一个在 Upgrade 阶段收到
    /// 503；释放第一个连接后必须能重新连上。
    #[tokio::test]
    async fn global_limit_accepts_the_last_slot_then_frees_it() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates = PublicRateService::with_limits(1, 8);
        let service = state.public_rates.clone();
        let server = TestServer::start(state).await;

        let (first, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);

        let error = server.connect_err().await;
        assert_http_error(
            error,
            StatusCode::SERVICE_UNAVAILABLE,
            "public_ws.too_many_connections",
            "max",
            1,
        );

        // 客户端断开后 handler 退出、permit 释放。
        drop(first);
        assert!(
            wait_until(|| service.connection_counts().0 == 0).await,
            "断开后全局名额必须归还"
        );
        let (_second, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS, "释放后必须能重连");
    }

    /// 单 IP 上限：第 N+1 条（含 127.0.0.1）被 503 拒绝，另一个 IP 不受影响。
    #[tokio::test]
    async fn per_ip_limit_rejects_the_next_connection() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates = PublicRateService::with_limits(128, 2);
        let server = TestServer::start(state).await;

        let (_a, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        let (_b, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);

        let error = server.connect_err().await;
        assert_http_error(
            error,
            StatusCode::SERVICE_UNAVAILABLE,
            "public_ws.too_many_connections_per_ip",
            "max",
            2,
        );

        // 单 IP 配额是按 IP 分开的：换一个客户端地址仍然可以连。
        let (_other, status) = server.connect_with_ip(Some("203.0.113.10")).await.unwrap();
        assert_eq!(
            status,
            StatusCode::SWITCHING_PROTOCOLS,
            "别的 IP 不能被一个 IP 的配额连坐"
        );
    }

    /// 空闲超时：只握手不回 pong 的连接必须在超时后被关闭并释放名额。
    #[tokio::test]
    async fn idle_connection_is_closed() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates =
            PublicRateService::with_limits(128, 8).with_ws_timeouts(PublicWsTimeouts {
                ping: Duration::from_secs(10),
                idle: Duration::from_millis(200),
                write: Duration::from_secs(1),
            });
        let service = state.public_rates.clone();
        let server = TestServer::start(state).await;

        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        assert!(
            wait_for_close(&mut socket, Duration::from_secs(2)).await,
            "空闲连接必须在 idle timeout 后关闭"
        );
        assert!(
            wait_until(|| service.connection_counts().0 == 0).await,
            "空闲连接关闭后必须释放 permit"
        );
    }

    /// 正常客户端回 pong 后连接应一直存活，不会被 idle timeout 误杀。
    #[tokio::test]
    async fn pong_keeps_the_connection_alive() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates =
            PublicRateService::with_limits(128, 8).with_ws_timeouts(PublicWsTimeouts {
                ping: Duration::from_millis(50),
                // 留足余量：CI 偶发调度抖动不应把「正常回 pong」误判成空闲。
                idle: Duration::from_millis(500),
                write: Duration::from_secs(1),
            });
        let server = TestServer::start(state.clone()).await;

        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        let _first = next_text(&mut socket).await.expect("必须收到首帧");

        let deadline = tokio::time::Instant::now() + Duration::from_millis(1_000);
        let mut pings = 0;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, socket.next()).await {
                Ok(Some(Ok(ClientMessage::Ping(_)))) => pings += 1,
                Ok(Some(Ok(ClientMessage::Close(_)))) => panic!("回 pong 的客户端不应被关闭"),
                Ok(None) => panic!("回 pong 的客户端连接不应结束"),
                Ok(Some(Ok(_))) => {}
                Ok(Some(Err(error))) => panic!("回 pong 的客户端读失败：{error}"),
                // 浏览器 / tungstenite 在读取时会自动回 pong；这里只是等下一帧。
                Err(_) => {}
            }
        }
        assert!(pings > 0, "客户端必须收到 ping");
        assert!(
            state.public_rates.connection_counts().0 == 1,
            "回 pong 后连接必须仍然占用一个名额"
        );
    }

    /// 大帧 / 业务上行一律拒绝：连接关闭并释放名额，随后可以重新连上。
    #[tokio::test]
    async fn oversized_frame_closes_and_releases_the_slot() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates =
            PublicRateService::with_limits(1, 8).with_ws_timeouts(PublicWsTimeouts {
                ping: Duration::from_secs(10),
                idle: Duration::from_secs(10),
                write: Duration::from_secs(1),
            });
        let service = state.public_rates.clone();
        let server = TestServer::start(state).await;

        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        let _first = next_text(&mut socket).await.expect("必须收到首帧");

        // 超过 4 KiB 上限：底层直接判定超限，handler 不再继续读取。
        let oversized = "x".repeat(PUBLIC_WS_MAX_MESSAGE + 1);
        let _ = socket.send(ClientMessage::Text(oversized)).await;
        assert!(
            wait_until(|| service.connection_counts().0 == 0).await,
            "超限帧必须导致连接关闭并释放名额"
        );
        let (_again, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
    }

    /// 小数据帧也拒绝（公开 WS 只读），避免客户端用持续上行拖住连接。
    #[tokio::test]
    async fn client_data_frames_are_rejected() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates =
            PublicRateService::with_limits(1, 8).with_ws_timeouts(PublicWsTimeouts {
                ping: Duration::from_secs(10),
                idle: Duration::from_secs(10),
                write: Duration::from_secs(1),
            });
        let service = state.public_rates.clone();
        let server = TestServer::start(state).await;

        let (mut socket, _status) = server.connect().await;
        let _first = next_text(&mut socket).await.expect("必须收到首帧");
        socket
            .send(ClientMessage::Text("hello".into()))
            .await
            .unwrap();
        assert!(
            wait_until(|| service.connection_counts().0 == 0).await,
            "数据帧必须导致连接关闭"
        );
    }

    /// 慢客户端：不读帧 → `send` 写超时 → 断开并释放 permit；同期别的连接
    /// 仍能收到帧（broadcast 的 `send` 从不等待任何接收者）。
    #[tokio::test]
    async fn slow_client_times_out_without_blocking_others() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates =
            PublicRateService::with_limits(8, 8).with_ws_timeouts(PublicWsTimeouts {
                ping: Duration::from_secs(30),
                idle: Duration::from_secs(30),
                write: Duration::from_secs(2),
            });
        let service = state.public_rates.clone();
        let server = TestServer::start(state).await;

        // 慢客户端：连上后不读任何帧。
        let (slow, status) = server.connect_with_ip(Some("203.0.113.201")).await.unwrap();
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        tokio::time::sleep(Duration::from_millis(100)).await;

        // 塞入大帧，填满服务端 / 客户端 TCP 缓冲，让第一条连接的 send 卡住。
        let rows = large_rate_rows(30_000);
        for _ in 0..12 {
            if service.write_timeout_count() > 0 {
                break;
            }
            service.events_for_test_rows(rows.clone());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // 另一个 IP 的客户端必须照常收到帧，不能被慢客户端拖住。
        let (mut fast, fast_status) = server.connect_with_ip(Some("203.0.113.202")).await.unwrap();
        assert_eq!(fast_status, StatusCode::SWITCHING_PROTOCOLS);
        let _initial = next_text(&mut fast).await.expect("快客户端必须收到首帧");
        service.events_for_test(RateRow {
            id: "marker".into(),
            rx_bps: 1.0,
            tx_bps: 2.0,
        });
        let marker = next_rates_with_id(&mut fast, "marker").await;
        assert_eq!(marker["servers"][0]["id"], "marker", "{marker}");

        // 慢客户端最终必须因写超时被关闭，名额归还。
        assert!(
            wait_until(|| service.write_timeout_count() > 0).await,
            "慢客户端的 send 必须触发写超时"
        );
        assert!(
            wait_until(|| service.connection_counts().0 == 1).await,
            "慢客户端断开后只应剩快客户端"
        );
        drop(slow);
        drop(fast);
    }

    fn large_rate_rows(count: usize) -> Vec<RateRow> {
        (0..count)
            .map(|index| RateRow {
                id: format!("slow-{index:05}"),
                rx_bps: index as f64,
                tx_bps: 0.0,
            })
            .collect()
    }

    /// 管理端 PATCH 单台 `public_visible = false` 后，缓存必须立刻失效：
    /// 下一 tick 就要在已建立的 WS 上发 `removed`，而不是等 5 秒 TTL。
    #[tokio::test]
    async fn hiding_a_server_emits_removed_on_the_next_tick() {
        let (state, cookie) = state_with_admin().await;
        let (server_row, _) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&state.db.pool, &server_row.id)
            .await
            .unwrap();
        feed(&state.public_rates, &server_row.id, 100, 1_000, 2_000);
        feed(&state.public_rates, &server_row.id, 101, 4_000, 3_000);
        state.public_rates.publish_tick(&state).await.unwrap();

        let (server, app) = TestServer::start_app(state.clone()).await;
        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["servers"][0]["id"], server_row.id, "{first}");

        let (status, body) = send_json(
            &app,
            &cookie,
            Method::PATCH,
            &format!("/api/v1/servers/{}", server_row.id),
            json!({ "public_visible": false }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["server"]["public_visible"], false, "{body}");

        // 不 sleep：invalidate helper 必须已经让下一次 tick 看到隐藏。
        state.public_rates.publish_tick(&state).await.unwrap();
        let removed = next_text(&mut socket).await.expect("必须收到 removed");
        assert_eq!(removed["type"], "removed", "{removed}");
        assert_eq!(removed["ids"], json!([server_row.id]), "{removed}");
    }

    /// 关闭整页 `public_status_enabled` 后，同样要在下一 tick 发 `removed`。
    #[tokio::test]
    async fn disabling_the_page_emits_removed_on_the_next_tick() {
        let (state, cookie) = state_with_admin().await;
        let (server_row, _) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::mark_online(&state.db.pool, &server_row.id)
            .await
            .unwrap();
        feed(&state.public_rates, &server_row.id, 100, 1_000, 2_000);
        feed(&state.public_rates, &server_row.id, 101, 4_000, 3_000);
        state.public_rates.publish_tick(&state).await.unwrap();

        let (server, app) = TestServer::start_app(state.clone()).await;
        let (mut socket, status) = server.connect().await;
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["servers"][0]["id"], server_row.id, "{first}");

        let (status, body) = send_json(
            &app,
            &cookie,
            Method::PATCH,
            "/api/v1/settings",
            json!({ "public_status_enabled": 0 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        state.public_rates.publish_tick(&state).await.unwrap();
        let removed = next_text(&mut socket).await.expect("必须收到 removed");
        assert_eq!(removed["type"], "removed", "{removed}");
        assert_eq!(removed["ids"], json!([server_row.id]), "{removed}");
    }

    /// 公开路径：IP 已被认证失败锁定后，`/api/v1/public/ws` 仍须能升级。
    #[tokio::test]
    async fn public_ws_is_not_blocked_by_the_ip_auth_lock() {
        let (state, _server_id, _name) = test_state().await;
        let app = crate::app::router(state);
        let ip = "203.0.113.200";

        for _ in 0..crate::throttle::IP_MAX_FAILURES {
            let request = Request::builder()
                .method(Method::GET)
                .uri("/api/v1/overview")
                .header("x-forwarded-for", ip)
                .header(header::AUTHORIZATION, "Bearer pwt_definitely-invalid")
                .body(Body::empty())
                .unwrap();
            let status = app.clone().oneshot(request).await.unwrap().status();
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
        // 第 N+1 次被锁：确认这个 IP 真的进了认证失败锁定。
        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/v1/overview")
            .header("x-forwarded-for", ip)
            .header(header::AUTHORIZATION, "Bearer pwt_definitely-invalid")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(request).await.unwrap().status(),
            StatusCode::TOO_MANY_REQUESTS
        );

        let server = TestServer::serve(app).await;
        let (mut socket, status) = server.connect_with_ip(Some(ip)).await.unwrap();
        assert_eq!(
            status,
            StatusCode::SWITCHING_PROTOCOLS,
            "公开 WS 不能被 IP 认证失败锁定挡住"
        );
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["type"], "rates", "{first}");
    }

    /// WS Upgrade 也算一次公开读取：与状态页共用每 IP 每分钟的额度，
    /// 但走的是公开读取限流，不是登录失败限流。
    #[tokio::test]
    async fn public_ws_upgrade_counts_against_the_public_read_budget() {
        let (state, _server_id, _name) = test_state().await;
        let state = state.with_public_rate_limit(1);
        let (server, _app) = TestServer::start_app(state).await;

        let (_first, status) = server.connect_with_ip(Some("203.0.113.90")).await.unwrap();
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);

        let error = *server
            .connect_with_ip(Some("203.0.113.90"))
            .await
            .unwrap_err();
        match error {
            tokio_tungstenite::tungstenite::Error::Http(response) => {
                assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
                let body = response.body().as_ref().unwrap();
                let body: serde_json::Value = serde_json::from_slice(body).unwrap();
                assert_eq!(body["code"], "public_status.rate_limited", "{body}");
                let retry_after = body["params"]["retry_after_secs"].as_u64().unwrap();
                assert!((1..=60).contains(&retry_after), "{body}");
            }
            other => panic!("超限必须返回 429，实际 {other:?}"),
        }

        // 别的 IP 仍有自己的额度。
        let (_other, status) = server.connect_with_ip(Some("203.0.113.91")).await.unwrap();
        assert_eq!(status, StatusCode::SWITCHING_PROTOCOLS);
    }

    /// ---- 手工压测：1000 台公开服务器 × 128 条真实 WebSocket ----
    ///
    /// 默认 `#[ignore]`，不进 `make check`。运行：
    ///
    /// ```text
    /// CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master \
    ///   public_ws_load_bench -- --ignored --nocapture
    /// ```
    ///
    /// 覆盖生产上限本身（全局 128 条 / 单 IP 8 条）：用 16 个不同
    /// `X-Forwarded-For`（回环对端是可信代理）各建 8 条，验证 128 条连接全部
    /// 握手成功，再推 5 帧 1000 台的 rates，度量 payload / 延迟 / 广播耗时。
    /// 其中 1 条连接故意不读后续帧（慢客户端）：广播与另外 127 条连接都必须
    /// 不受影响；最后再用「大帧卡住 + >64 条小事件」复现 `Lagged` 跳过语义。
    mod public_ws_load_bench {
        use std::time::{Duration, Instant};

        use axum::http::StatusCode;
        use futures_util::StreamExt;
        use tokio_tungstenite::tungstenite::Message as ClientMessage;

        use pierwave_domain::repo;
        use pierwave_domain::Db;
        use pierwave_proto::NetSample;

        use crate::public_rates::{PublicRateEvent, PublicRateService, PublicWsTimeouts, RateRow};
        use crate::state::AppState;

        use super::{large_rate_rows, next_text, wait_until, TestServer, WsClient};

        /// 公开页的上限规模：1000 台公开在线服务器。
        const BENCH_SERVERS: usize = 1000;
        /// 生产全局连接上限，也是本次要验证的并发放大量。
        const BENCH_CLIENTS: usize = 128;
        /// 连续推的帧数。
        const BENCH_FRAMES: usize = 5;
        /// 单帧 payload 上限（验收要求 < 200 KB）。
        const BENCH_MAX_PAYLOAD: usize = 200 * 1024;
        /// 每个测试 IP 最多 8 条连接（与生产常量一致）。
        const CLIENTS_PER_IP: usize = 8;
        /// 最后 Lagged 阶段注入的小事件数；必须 > 广播容量 64。
        const LAG_MARKERS: usize = 200;

        type FrameReceipt = (usize, usize, Instant, usize);

        fn bench_rate(index: usize, frame: usize) -> (f64, f64) {
            let base = 1_250_000.0 + index as f64 * 137.0;
            (
                base + frame as f64 * 1_024.0,
                312_500.0 + index as f64 * 34.0 + frame as f64 * 512.0,
            )
        }

        /// 每台服务器累加一帧计数并写入聚合器。
        ///
        /// `frame = None` 只建立基线；之后每个 `Some(frame)` 的 `at` 差 1 秒，
        /// 差分结果就是 [`bench_rate`] 算出的速率。速率逐帧变化，保证
        /// `publish_tick` 每一帧都会广播全部 1000 行。
        fn push_rates(
            service: &PublicRateService,
            ids: &[String],
            counters: &mut [(u64, u64)],
            at: i64,
            frame: Option<usize>,
        ) {
            for (index, id) in ids.iter().enumerate() {
                if let Some(frame) = frame {
                    let (rx_bps, tx_bps) = bench_rate(index, frame);
                    counters[index].0 += rx_bps as u64;
                    counters[index].1 += tx_bps as u64;
                }
                let (rx_bytes, tx_bytes) = counters[index];
                service.observe_at(
                    id,
                    NetSample {
                        at,
                        rx_bytes,
                        tx_bytes,
                    },
                    Instant::now(),
                );
            }
        }

        async fn bench_state() -> (AppState, Vec<String>) {
            let db = Db::connect("sqlite::memory:").await.unwrap();
            db.migrate().await.unwrap();
            let mut ids = Vec::with_capacity(BENCH_SERVERS);
            for index in 0..BENCH_SERVERS {
                let (server, _token) = repo::servers::create(
                    &db.pool,
                    &format!("bench-{index:04}"),
                    &format!("10.{}.{}.1", index / 250, index % 250),
                    "external",
                )
                .await
                .unwrap();
                repo::servers::mark_online(&db.pool, &server.id)
                    .await
                    .unwrap();
                ids.push(server.id);
            }
            let visible = repo::servers::list_public_online_ids(&db.pool)
                .await
                .unwrap();
            assert_eq!(
                visible.len(),
                BENCH_SERVERS,
                "必须构造 {BENCH_SERVERS} 台 public_visible = 1 且在线（online）的服务器"
            );

            let mut state = AppState::new(db, "web/dist");
            // 放宽超时：慢客户端要活到后面的 Lagged 阶段；同时保证测试在
            // 任何异常下都由显式 timeout 失败，而不是永远挂住。
            state.public_rates = state
                .public_rates
                .clone()
                .with_ws_timeouts(PublicWsTimeouts {
                    ping: Duration::from_secs(30),
                    idle: Duration::from_secs(120),
                    write: Duration::from_secs(30),
                });
            (state, ids)
        }

        /// 16 个 IP × 8 条 = 128 条，正好打满生产全局上限。
        async fn connect_clients(server: &TestServer) -> Vec<WsClient> {
            let mut clients = Vec::with_capacity(BENCH_CLIENTS);
            for index in 0..BENCH_CLIENTS {
                let ip = format!("198.51.100.{}", index / CLIENTS_PER_IP + 1);
                let (socket, status) =
                    server
                        .connect_with_ip(Some(&ip))
                        .await
                        .unwrap_or_else(|error| {
                            panic!("第 {index} 条连接握手失败（XFF {ip}）：{error}")
                        });
                assert_eq!(
                    status,
                    StatusCode::SWITCHING_PROTOCOLS,
                    "第 {index} 条连接没有完成 WebSocket 握手"
                );
                clients.push(socket);
            }
            clients
        }

        /// 每条连接都必须先收到首帧（全量快照），且快照里是 1000 台。
        async fn read_initial_frames(clients: &mut [WsClient]) {
            for (index, client) in clients.iter_mut().enumerate() {
                let first = next_text(client)
                    .await
                    .unwrap_or_else(|| panic!("第 {index} 条连接的首帧超时"));
                assert_eq!(first["type"], "rates", "第 {index} 条连接首帧：{first}");
                assert_eq!(
                    first["servers"].as_array().map(Vec::len),
                    Some(BENCH_SERVERS),
                    "第 {index} 条连接首帧应含 {BENCH_SERVERS} 台"
                );
            }
        }

        /// 每条快客户端一个读任务：只记录帧序号、收到时刻与线上字节数。
        ///
        /// 收到时刻在解析 JSON 之前取，避免把测试自身的解析开销算进延迟。
        fn spawn_readers(
            clients: Vec<WsClient>,
        ) -> (
            Vec<tokio::task::JoinHandle<()>>,
            tokio::sync::mpsc::UnboundedReceiver<FrameReceipt>,
        ) {
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            let mut tasks = Vec::with_capacity(clients.len());
            for (index, mut socket) in clients.into_iter().enumerate() {
                let tx = tx.clone();
                tasks.push(tokio::spawn(async move {
                    let mut frame_no = 0usize;
                    loop {
                        match socket.next().await {
                            Some(Ok(ClientMessage::Text(text))) => {
                                frame_no += 1;
                                let received_at = Instant::now();
                                if tx.send((index, frame_no, received_at, text.len())).is_err() {
                                    break;
                                }
                            }
                            Some(Ok(ClientMessage::Ping(_) | ClientMessage::Pong(_))) => {}
                            Some(Ok(_)) => {}
                            Some(Err(_)) | None => break,
                        }
                    }
                }));
            }
            (tasks, rx)
        }

        fn percentile(sorted: &[Duration], percentile: f64) -> Duration {
            if sorted.is_empty() {
                return Duration::ZERO;
            }
            let rank = ((sorted.len() - 1) as f64 * percentile).round() as usize;
            sorted[rank.min(sorted.len() - 1)]
        }

        fn mib(bytes: usize) -> f64 {
            bytes as f64 / (1024.0 * 1024.0)
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        #[ignore = "manual 1000-server / 128-WebSocket load benchmark; run with --ignored --nocapture"]
        async fn public_ws_load_bench_1000_servers_128_clients() {
            let (state, ids) = bench_state().await;
            let mut counters = vec![(0u64, 0u64); ids.len()];
            push_rates(&state.public_rates, &ids, &mut counters, 999, None);
            push_rates(&state.public_rates, &ids, &mut counters, 1_000, Some(0));
            state.public_rates.publish_tick(&state).await.unwrap();
            assert_eq!(
                state.public_rates.current_snapshot().servers.len(),
                BENCH_SERVERS,
                "首帧快照应包含全部 {BENCH_SERVERS} 台"
            );

            let server = TestServer::start(state.clone()).await;
            let mut clients = connect_clients(&server).await;
            read_initial_frames(&mut clients).await;
            assert_eq!(
                state.public_rates.connection_counts().0,
                BENCH_CLIENTS,
                "128 条连接都应持有 permit"
            );
            println!(
                "==== 公开 WS 压测：{BENCH_SERVERS} 台 × {BENCH_CLIENTS} 条真实 WebSocket ===="
            );

            // 最后一条连接故意不读后续帧：它只证明慢客户端不阻塞别人。
            let slow = clients.pop().expect("至少有 1 条客户端");
            let (reader_tasks, mut receipts) = spawn_readers(clients);

            let mut payloads = Vec::with_capacity(BENCH_FRAMES);
            let bench_start = Instant::now();
            for frame in 1..=BENCH_FRAMES {
                push_rates(
                    &state.public_rates,
                    &ids,
                    &mut counters,
                    1_000 + frame as i64,
                    Some(frame),
                );
                let publish_start = Instant::now();
                state.public_rates.publish_tick(&state).await.unwrap();
                let publish_elapsed = publish_start.elapsed();

                // 广播事件与快照同源同序；用快照序列化得到线上的精确 payload。
                let expected_payload = {
                    let snapshot = state.public_rates.current_snapshot();
                    assert_eq!(snapshot.servers.len(), BENCH_SERVERS, "第 {frame} 帧");
                    serde_json::to_string(&PublicRateEvent::Rates {
                        at: snapshot.at,
                        servers: snapshot.servers,
                    })
                    .unwrap()
                    .len()
                };
                assert!(
                    expected_payload < BENCH_MAX_PAYLOAD,
                    "第 {frame} 帧 payload {expected_payload} B 超过上限 {BENCH_MAX_PAYLOAD} B"
                );
                payloads.push(expected_payload);

                let deadline = Instant::now() + Duration::from_secs(20);
                let mut latencies = Vec::with_capacity(BENCH_CLIENTS - 1);
                while latencies.len() < BENCH_CLIENTS - 1 {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        panic!(
                            "第 {frame} 帧只收到 {}/{} 条客户端，广播被阻塞了",
                            latencies.len(),
                            BENCH_CLIENTS - 1
                        );
                    }
                    let receipt = tokio::time::timeout(remaining, receipts.recv())
                        .await
                        .unwrap_or_else(|_| {
                            panic!("第 {frame} 帧等待第 {} 条客户端超时", latencies.len() + 1)
                        })
                        .expect("读任务通道意外关闭");
                    let (client, frame_no, received_at, wire_bytes) = receipt;
                    assert_eq!(
                        frame_no, frame,
                        "客户端 {client} 帧序号乱序：期望 {frame}，实际 {frame_no}"
                    );
                    assert_eq!(
                        wire_bytes, expected_payload,
                        "客户端 {client} 第 {frame} 帧线上 payload 与序列化结果不一致"
                    );
                    latencies.push(received_at.saturating_duration_since(publish_start));
                }
                latencies.sort_unstable();

                let p50 = percentile(&latencies, 0.50);
                let p95 = percentile(&latencies, 0.95);
                let broadcast_total = *latencies.last().expect("至少一条延迟");
                let bandwidth = BENCH_CLIENTS as f64 * expected_payload as f64;
                println!(
                    "frame {frame}/{BENCH_FRAMES}: payload={expected_payload} B, publish={publish_elapsed:?}, \
                     broadcast={broadcast_total:?}, p50={p50:?}, p95={p95:?}, max={broadcast_total:?}, \
                     128×payload@1Hz={:.2} MiB/s ({:.1} Mbit/s)",
                    mib(bandwidth as usize),
                    bandwidth * 8.0 / 1_000_000.0
                );
            }
            let bench_elapsed = bench_start.elapsed();
            let total_payload: usize = payloads.iter().sum();
            let total_bytes = BENCH_CLIENTS as f64 * total_payload as f64;
            println!(
                "{BENCH_FRAMES} 帧合计出站 {:.2} MiB / {bench_elapsed:?} => {:.2} MiB/s ({:.1} Mbit/s)；\
                 每帧 payload 上限 {:.1} KiB",
                mib(total_bytes as usize),
                total_bytes / bench_elapsed.as_secs_f64() / (1024.0 * 1024.0),
                total_bytes * 8.0 / bench_elapsed.as_secs_f64() / 1_000_000.0,
                BENCH_MAX_PAYLOAD as f64 / 1024.0
            );

            // 慢客户端一直没读，但 127 条快客户端已经收齐 5 帧；名额也还在。
            assert_eq!(
                state.public_rates.connection_counts().0,
                BENCH_CLIENTS,
                "慢客户端不应导致快客户端掉线或名额泄漏"
            );

            // ---- Lagged：用超大帧卡住慢客户端，再灌 > 64 条小事件 ----
            // broadcast 容量是 64；慢连接恢复时必须跳过旧帧、只拿到新帧。
            for task in reader_tasks {
                task.abort();
            }
            assert!(
                wait_until(|| state.public_rates.connection_counts().0 == 1).await,
                "快客户端断开后应只剩慢客户端，实际 {:?}",
                state.public_rates.connection_counts()
            );

            state
                .public_rates
                .events_for_test_rows(large_rate_rows(200_000));
            tokio::time::sleep(Duration::from_millis(100)).await;

            let marker_start = Instant::now();
            for index in 0..LAG_MARKERS {
                state.public_rates.events_for_test_rows(vec![RateRow {
                    id: format!("lag-marker-{index:03}"),
                    rx_bps: index as f64,
                    tx_bps: 0.0,
                }]);
            }
            let marker_inject = marker_start.elapsed();
            assert!(
                marker_inject < Duration::from_secs(1),
                "广播注入被慢客户端拖住了：{marker_inject:?}"
            );

            let mut slow = slow;
            let drain_deadline = Instant::now() + Duration::from_secs(30);
            let (mut text_frames, mut markers) = (0usize, 0usize);
            loop {
                let remaining = drain_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let wait = remaining.min(Duration::from_secs(10));
                match tokio::time::timeout(wait, slow.next()).await {
                    Ok(Some(Ok(ClientMessage::Text(text)))) => {
                        text_frames += 1;
                        if text.contains("\"lag-marker-") {
                            markers += 1;
                        }
                    }
                    Ok(Some(Ok(ClientMessage::Ping(_) | ClientMessage::Pong(_)))) => {}
                    Ok(Some(Ok(_))) => {}
                    Ok(None) | Ok(Some(Err(_))) => break,
                    Err(_) => break,
                }
            }
            println!(
                "Lagged 阶段：注入 {LAG_MARKERS} 条小事件耗时 {marker_inject:?}；\
                 慢客户端读回 {text_frames} 帧，其中 {markers} 条小事件\
                 （< {LAG_MARKERS} 说明跳过了积压旧帧）"
            );
            assert!(
                markers > 0,
                "慢客户端最终应恢复并收到新帧，Lagged 只跳过旧帧"
            );
            assert!(
                markers < LAG_MARKERS,
                "200 条事件全部收到，说明没有触发 Lagged（广播容量 64）"
            );
        }
    }
}
