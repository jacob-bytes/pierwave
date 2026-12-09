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
//! 连接上限 [`PUBLIC_WS_MAX_CONNECTIONS`]（默认 128），超限返回 `503`
//! `public_ws.too_many_connections`。每个连接独立持有 `broadcast` 接收端：
//! 客户端读得慢只会得到 `Lagged` 并跳过旧帧，后台聚合与其它连接不受影响。
//! ping 每 [`PUBLIC_WS_PING_INTERVAL`] 发一次，收到的 pong 由底层自动处理。

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::error::AppError;
use crate::public_rates::{PublicRateEvent, PUBLIC_WS_PING_INTERVAL};
use crate::state::AppState;

/// 客户端发来的数据帧上限。公开 WS 只需要接收控制帧，不需要大消息。
const PUBLIC_WS_MAX_MESSAGE: usize = 64 * 1024;

pub async fn ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    // 先占连接名额，再升级：超出上限的请求直接 503，不建立 socket。
    let Some(permit) = state.public_rates.try_acquire_connection() else {
        tracing::warn!(
            max = state.public_rates.max_connections(),
            "公开实时速率连接数已达上限"
        );
        return AppError::service_unavailable(
            "public_ws.too_many_connections",
            Some(json!({ "max": state.public_rates.max_connections() })),
            "公开实时速率连接数已达上限，请稍后再试 / Too many public rate WebSocket connections, please retry later",
        )
        .into_response();
    };

    ws.max_message_size(PUBLIC_WS_MAX_MESSAGE)
        .max_frame_size(PUBLIC_WS_MAX_MESSAGE)
        .on_upgrade(move |socket| handle(socket, state, permit))
}

async fn handle(
    mut socket: WebSocket,
    state: AppState,
    _permit: tokio::sync::OwnedSemaphorePermit,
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
    if send_event(&mut socket, &initial).await.is_err() {
        return;
    }

    let mut ping = tokio::time::interval(PUBLIC_WS_PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // 首个 tick 立即触发；先消费掉，避免升级完成后马上发 ping。
    ping.tick().await;

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(payload))) => {
                        // 底层通常会自动回 pong；这里显式回一次，语义更明确。
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(_)) => {
                        // 公开 WS 不接受业务上行消息：忽略，连接继续保持。
                    }
                    Some(Err(error)) => {
                        tracing::debug!(%error, "公开实时速率连接读失败，关闭");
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
                        if send_event(&mut socket, &envelope.event).await.is_err() {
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
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
        }
    }
}

async fn send_event(socket: &mut WebSocket, event: &PublicRateEvent) -> Result<(), ()> {
    let payload = serde_json::to_string(event).map_err(|error| {
        tracing::error!(%error, "序列化公开实时速率事件失败");
    })?;
    socket
        .send(Message::Text(payload.into()))
        .await
        .map_err(|error| {
            tracing::debug!(%error, "公开实时速率连接写失败");
        })
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;
    use std::time::{Duration, Instant};

    use axum::routing::get;
    use axum::Router;
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    use pierwave_domain::repo;
    use pierwave_domain::Db;
    use pierwave_proto::NetSample;

    use crate::public_rates::{PublicRateService, RateRow};

    use super::*;

    type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    struct TestServer {
        addr: SocketAddr,
        task: tokio::task::JoinHandle<()>,
    }

    impl TestServer {
        async fn start(state: AppState) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new()
                .route("/api/v1/public/ws", get(ws))
                .with_state(state);
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self { addr, task }
        }

        async fn connect(&self) -> WsClient {
            let url = format!("ws://{}/api/v1/public/ws", self.addr);
            let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
            socket
        }

        async fn connect_err(&self) -> tokio_tungstenite::tungstenite::Error {
            let url = format!("ws://{}/api/v1/public/ws", self.addr);
            tokio_tungstenite::connect_async(url).await.unwrap_err()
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

    /// 首帧是当前速率快照；之后每秒只发变化的服务器；速率过期后发 removed。
    #[tokio::test]
    async fn first_frame_then_updates_then_removed() {
        let (state, server_id, _name) = test_state().await;
        feed(&state.public_rates, &server_id, 100, 1_000, 2_000);
        feed(&state.public_rates, &server_id, 101, 4_000, 3_000);
        state.public_rates.publish_tick(&state).await.unwrap();

        let server = TestServer::start(state.clone()).await;
        let mut socket = server.connect().await;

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
        let mut socket = server.connect().await;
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
        let mut socket = server.connect().await;
        let first = next_text(&mut socket).await.expect("必须收到首帧");
        assert_eq!(first["type"], "rates");

        state.public_rates.publish_tick(&state).await.unwrap();
        state.public_rates.publish_tick(&state).await.unwrap();
        let extra = tokio::time::timeout(Duration::from_millis(300), socket.next()).await;
        assert!(extra.is_err(), "无变化时不能每秒都推帧：{extra:?}");
    }

    /// 连接上限：第二个连接在 HTTP Upgrade 阶段就收到 503。
    #[tokio::test]
    async fn connection_limit_returns_503() {
        let (mut state, _server_id, _name) = test_state().await;
        state.public_rates = PublicRateService::with_max_connections(1);
        let server = TestServer::start(state).await;

        let _first = server.connect().await;
        match server.connect_err().await {
            tokio_tungstenite::tungstenite::Error::Http(response) => {
                assert_eq!(
                    response.status(),
                    axum::http::StatusCode::SERVICE_UNAVAILABLE
                );
                let body = response.body().as_ref().unwrap();
                let body: serde_json::Value = serde_json::from_slice(body).unwrap();
                assert_eq!(body["code"], "public_ws.too_many_connections", "{body}");
                assert_eq!(body["params"]["max"], 1, "{body}");
            }
            other => panic!("超限必须返回 503，实际 {other:?}"),
        }
    }

    /// 慢客户端拿到 Lagged 后只跳过旧帧；后台广播和别的连接照常收到最新值。
    /// （用 broadcast 的真实容量，不 mock。）
    #[tokio::test]
    async fn lagged_client_skips_without_blocking() {
        let (state, _server_id, _name) = test_state().await;
        let service = state.public_rates.clone();
        let mut slow = service.subscribe();

        // 填满并溢出广播缓冲：send 从不等待慢接收者。
        for at in 0..(crate::public_rates::PUBLIC_WS_BROADCAST_CAPACITY as i64 + 8) {
            service.events_for_test(RateRow {
                id: format!("s{at}"),
                rx_bps: at as f64,
                tx_bps: 0.0,
            });
        }

        match slow.recv().await {
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                assert!(skipped > 0, "慢接收者必须看到 Lagged")
            }
            other => panic!("应先得到 Lagged，实际 {other:?}"),
        }

        // 继续发送后仍能收到新事件，没有被卡死。
        let mut fast = service.subscribe();
        service.events_for_test(RateRow {
            id: "latest".into(),
            rx_bps: 1.0,
            tx_bps: 2.0,
        });
        let received = tokio::time::timeout(Duration::from_secs(1), fast.recv())
            .await
            .expect("新订阅者必须能收到事件")
            .unwrap();
        match received.event {
            PublicRateEvent::Rates { servers, .. } => {
                assert_eq!(servers.last().unwrap().id, "latest");
            }
            other => panic!("事件类型错误：{other:?}"),
        }
    }
}
