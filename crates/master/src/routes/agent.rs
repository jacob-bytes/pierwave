use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Extension, State};
use axum::http::HeaderMap;
use axum::response::Response;
use tokio::sync::broadcast;

use pierwave_domain::apply::{ApplyReport, ApplyStatus};
use pierwave_domain::enforcement as enforcement_rules;
use pierwave_domain::metering;
use pierwave_domain::models::{package_status_at, Server, UserPackageView};
use pierwave_domain::repo;
use pierwave_domain::time;
use pierwave_proto::{
    AgentHello, AgentMessage, DesiredState, MasterMessage, ServerAck, TrafficReport,
    PROTOCOL_VERSION,
};

use crate::enforcement::RemovalCandidate;
use crate::routes::public_url::{self, PublicBaseKind};
use crate::state::{
    AgentHelloIdentity, AgentRejectReason, AgentSubscribeOutcome, AgentSubscription, AppState,
    DisconnectReason,
};

/// Agent 连上后必须在此时限内发出 Hello，否则直接关闭。
///
/// 不设超时的话，一个只握手不发 Hello 的连接会长期占用 socket 与任务。
const AGENT_HELLO_TIMEOUT: Duration = Duration::from_secs(10);

/// 单条 WS 消息的上限（8 MiB）。
///
/// 4C 的 Agent 心跳预算为 7 MiB（超限先裁剪 targets / error，仍超则跳过本轮），
/// 主控留 1 MiB 余量；旧值 1 MiB 会把带大量转发探测详情的心跳直接断连。
/// 只放宽 Agent 反向 WS 入站，不放宽鉴权、HTTP 端点或公开 WS。
const AGENT_MAX_MESSAGE: usize = 8 * 1024 * 1024;

/// 单个 WS 帧的上限（8 MiB），避免用分片绕开消息上限。
///
/// Agent 心跳以单个文本帧发送（最大 7 MiB），帧上限必须与消息上限一致，
/// 否则 `max_message_size` 再大也会在 1 MiB 帧边界被拒绝。
const AGENT_MAX_FRAME: usize = 8 * 1024 * 1024;

/// Hello 字段长度上限（字节）。在查库之前拒绝，超长输入不进入查询与日志。
const AGENT_TOKEN_MAX_LEN: usize = 128;
const AGENT_HOSTNAME_MAX_LEN: usize = 255;
const AGENT_VERSION_MAX_LEN: usize = 64;
/// 协议 38 的实例身份字段上限（UUID 36 字节，留余量给未来格式）。
const AGENT_IDENTITY_MAX_LEN: usize = 128;

/// 主控通知「服务器已删除」的私有 Close code（Agent 侧同步识别）。
///
/// 不能用标准 AWAY(1001)：它同时用于「同 token 新连接顶替」，Agent 不能把
/// 顶替当成删除去停掉本机 Xray。4004/4005 属于应用私有区间，Close code
/// 本身即可区分「立即停服」与「退避重连」。
const AGENT_CLOSE_SERVER_DELETED: u16 = 4004;
/// 主控通知「服务器 token 已重置」的私有 Close code（Agent 侧同步识别）。
const AGENT_CLOSE_TOKEN_RESET: u16 = 4005;

/// 判断当前 Agent 连接是否还「新鲜」的心跳阈值：3 个心跳周期。
///
/// 同一 token 出现另一台主机的 Agent 时，只要当前连接仍在心跳就拒绝新连接
/// （不顶替、不互踢）；旧连接若已疑似半开（超过该阈值没有心跳），允许新连接
/// 接管，否则 token 会被一个永远不报文的旧 TCP 连接永久占住。
const AGENT_DUPLICATE_STALE_SECS: i64 = 45;

/// 同 hostname、不同身份时向旧连接发 Ping 后等待其活动的窗口。
///
/// 期间旧连接收到任意 AgentMessage（Ping 会让 Agent 立即发心跳）就会更新
/// 活动计数；2s 内无活动才允许新连接接管（旧连接半开/已死）。
const AGENT_DUPLICATE_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

pub async fn ws(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    // 生产由 `into_make_service_with_connect_info` 注入；测试里可以缺省，
    // 缺省时按 XFF / `unknown` 处理（与 HTTP 的 ClientIp 规则一致）。
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    State(state): State<AppState>,
) -> Response {
    let peer = peer.map(|Extension(ConnectInfo(addr))| addr.ip());
    upgrade(
        ws,
        state,
        headers,
        peer,
        AGENT_HELLO_TIMEOUT,
        AGENT_DUPLICATE_PROBE_TIMEOUT,
    )
}

/// 握手：设置帧/消息上限，并在升级后按给定超时等待 Hello。
///
/// 超时参数拆出来是为了让测试用毫秒级超时，生产固定用 [`AGENT_HELLO_TIMEOUT`]。
fn upgrade(
    ws: WebSocketUpgrade,
    state: AppState,
    headers: HeaderMap,
    peer: Option<IpAddr>,
    hello_timeout: Duration,
    duplicate_probe_timeout: Duration,
) -> Response {
    ws.max_message_size(AGENT_MAX_MESSAGE)
        .max_frame_size(AGENT_MAX_FRAME)
        .on_upgrade(move |socket| {
            handle_with_timeout(
                socket,
                state,
                headers,
                peer,
                hello_timeout,
                duplicate_probe_timeout,
            )
        })
}

/// Agent 反向连入：第一条消息必须是 Hello(token)。
/// token 校验通过后下发 Ack；之后 socket 与广播通道并行处理：
/// 一边收心跳/上报，一边把主控 apply 产生的期望态推下去。
async fn handle_with_timeout(
    mut socket: WebSocket,
    state: AppState,
    headers: HeaderMap,
    peer: Option<IpAddr>,
    hello_timeout: Duration,
    duplicate_probe_timeout: Duration,
) {
    // 与 HTTP 共用同一套 IP 信任边界：非可信反代直连无视 XFF，只有可信反代（默认回环）才采信。
    // 限流键用规范化后的 /64（IPv6）或 IPv4 地址；没有可用地址时跳过 IP 限流。
    let ip_key = super::auth::client_ip_with_peer(&headers, peer).map(|addr| addr.throttle_key());
    let first = match tokio::time::timeout(hello_timeout, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        // 客户端主动关闭 / 正常 EOF：还没登记，不查库也不标离线。
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) => return,
        // 首帧必须是文本 Hello；二进制/控制帧直接拒绝。
        Ok(Some(Ok(_))) => {
            reject(&mut socket, "expected hello", close_code::POLICY).await;
            return;
        }
        Ok(Some(Err(e))) => {
            tracing::warn!(error = %e, "agent socket error before hello");
            return;
        }
        Err(_) => {
            // 日志只包含超时值：此时还没有 token，也绝不回显任何客户端输入。
            tracing::warn!(
                timeout_ms = hello_timeout.as_millis(),
                "agent hello timeout，关闭连接（未查库）"
            );
            close_socket(&mut socket, close_code::POLICY).await;
            return;
        }
    };

    let Ok(AgentMessage::Hello(hello)) = serde_json::from_str(&first) else {
        reject(&mut socket, "expected hello", close_code::POLICY).await;
        return;
    };

    // 长度校验必须在查库之前：超长字段不应进入 SQL 查询与日志。
    if let Some((field, max)) = hello_field_overflow(&hello) {
        tracing::warn!(field, max, "agent hello field too long，关闭连接（未查库）");
        reject(&mut socket, "invalid hello", close_code::POLICY).await;
        return;
    }

    // 心跳会带上 agent 版本一起落库，后续重连以最新 hello 为准。
    let agent_version = hello.agent_version.clone();
    // T2：先做 token 校验。合法 token 不受 IP 锁影响；只有失败的认证尝试
    // 才吃限流。先取「本次之前」的锁定状态，已锁定就不再继续累加。
    let existing_lock = ip_key
        .as_ref()
        .and_then(|key| state.ip_throttle.check(*key).err());
    let mut server = match repo::servers::find_by_token(&state.db.pool, &hello.token).await {
        Ok(Some(server)) => {
            // 认证成功清零该 IP 的失败计数。
            if let Some(key) = ip_key.as_ref() {
                state.ip_throttle.clear(*key);
            }
            server
        }
        Ok(None) => {
            // 只有「token 不存在」才算认证失败；数据库抖动不能把 Agent 的 IP 拉黑。
            if let Some(retry_after) = existing_lock {
                tracing::warn!(retry_after, "agent hello rejected: too many auth failures");
                reject(&mut socket, "too many auth failures", close_code::POLICY).await;
                return;
            }
            if let Some(key) = ip_key.as_ref() {
                state.ip_throttle.record_failure(*key);
            }
            tracing::warn!(hostname = %hello.hostname, "agent auth failed");
            reject(&mut socket, "invalid token", close_code::POLICY).await;
            return;
        }
        Err(error) => {
            // 查库失败时无法判断 token 是否有效，按临时故障拒绝（不计数）。
            tracing::error!(error = %error, "agent token lookup failed");
            reject(&mut socket, "temporary auth error", close_code::ERROR).await;
            return;
        }
    };

    // 握手带的版本比库里的新（Agent 刚重启升级过）：先用于本次补发的比较，
    // 心跳落库后两端就一致了。
    if !agent_version.trim().is_empty() {
        server.agent_version = Some(agent_version.clone());
    }

    // 先注册再发 Ack：避免 Ack 与进入循环之间漏掉 apply 广播。
    // subscription 在 Drop 时自动注销。
    // 同一 token 已有一台主机的连接仍在心跳时，拒绝第二个实例：不踢掉当前
    // 连接，避免两个 Agent 互相顶替。旧连接半开超时才允许接管。
    let existing_stale = server
        .last_seen_at
        .is_none_or(|seen| time::now() - seen > AGENT_DUPLICATE_STALE_SECS);
    // 协议 38：带身份的握手走冲突矩阵；旧 Agent（缺字段）默认不能再顶替
    // 仍然活跃的当前连接（当前连接过期/断开时才允许接管），紧急兼容需
    // PIERWAVE_ALLOW_LEGACY_AGENT_TAKEOVER=1。带身份的冲突探测最长 2s。
    let hello_identity = AgentHelloIdentity::new(hello.instance_id.clone(), hello.boot_id.clone());
    let outcome = state
        .hub
        .subscribe_agent_identified(
            &server.id,
            &hello.hostname,
            hello_identity.clone(),
            existing_stale,
            duplicate_probe_timeout,
        )
        .await;
    let mut subscription: AgentSubscription = match outcome {
        AgentSubscribeOutcome::Accepted {
            subscription,
            replaced,
        } => {
            let legacy_identity = !hello_identity.is_complete()
                || replaced
                    .as_ref()
                    .is_some_and(|prev| prev.instance_id.is_none() || prev.boot_id.is_none());
            if let Some(prev) = replaced {
                tracing::info!(
                    server = %server.name,
                    hostname = %hello.hostname,
                    instance = hello_identity.instance_id.as_deref().unwrap_or("-"),
                    boot_id = hello_identity.boot_id.as_deref().unwrap_or("-"),
                    replaced_hostname = prev.hostname.as_deref().unwrap_or("-"),
                    replaced_instance = prev.instance_id.as_deref().unwrap_or("-"),
                    replaced_boot_id = prev.boot_id.as_deref().unwrap_or("-"),
                    "replaced previous agent connection"
                );
            }
            if legacy_identity {
                tracing::warn!(
                    server = %server.name,
                    hostname = %hello.hostname,
                    instance = hello_identity.instance_id.as_deref().unwrap_or("-"),
                    boot_id = hello_identity.boot_id.as_deref().unwrap_or("-"),
                    "legacy agent missing instance identity; using hostname-only conflict handling"
                );
            }
            subscription
        }
        AgentSubscribeOutcome::Rejected { reason, current } => {
            tracing::warn!(
                server = %server.name,
                hostname = %hello.hostname,
                instance = hello_identity.instance_id.as_deref().unwrap_or("-"),
                boot_id = hello_identity.boot_id.as_deref().unwrap_or("-"),
                reason = ?reason,
                current_hostname = current.hostname.as_deref().unwrap_or("-"),
                current_instance = current.instance_id.as_deref().unwrap_or("-"),
                current_boot_id = current.boot_id.as_deref().unwrap_or("-"),
                "rejected duplicate agent connection with the same token"
            );
            let close_reason = if reason == AgentRejectReason::LegacyTakeoverBlocked {
                "another agent instance is already connected with this token; legacy agent takeover is disabled"
            } else {
                "another agent instance is already connected with this token"
            };
            reject(&mut socket, close_reason, close_code::POLICY).await;
            return;
        }
    };

    // 冲突探测可能等待最长 2s；期间 token 可能已被管理员轮换、服务器行也可能
    // 已被删除。hub 在探测成功后已经建立了订阅，这里必须再读一次最新行并
    // 比较 token 哈希：不匹配就立即 drop 订阅并拒绝，绝不能登记身份 / 标在线 /
    // 发 Ack，否则旧 token 的握手会在轮换后复活并占住新 token 的位置。
    let token_hash = pierwave_domain::password::sha256_hex(&hello.token);
    let token_recheck = repo::servers::find_by_id_opt(&state.db.pool, &server.id).await;
    match token_recheck {
        Ok(Some(latest)) if latest.token_hash == token_hash => {}
        Ok(latest) => {
            let deleted = latest.is_none();
            tracing::warn!(
                server = %server.name,
                hostname = %hello.hostname,
                deleted,
                "agent token no longer valid after conflict probe; rejecting handshake"
            );
            let was_current = state.hub.is_current(&server.id, &subscription.sender);
            drop(subscription);
            // token 被轮换时旧登记已被本次握手替换，旧连接退出时不会再把服务器
            // 标离线；这里补上，避免留下「online 但没有任何 Agent 连接」的假象。
            if was_current && !deleted {
                if let Err(error) = repo::servers::mark_offline(&state.db.pool, &server.id).await {
                    tracing::error!(error = %error, "mark_offline after token recheck failed");
                }
                state.chain_health.invalidate();
            }
            reject(&mut socket, "invalid token", close_code::POLICY).await;
            return;
        }
        Err(error) => {
            tracing::error!(error = %error, "agent token recheck failed after conflict probe");
            drop(subscription);
            reject(&mut socket, "temporary auth error", close_code::ERROR).await;
            return;
        }
    }

    // 连接已成功登记才写身份：被拒绝的重复实例不能覆盖当前连接的身份。
    // 写失败只记日志，不阻塞连接；旧 Agent 缺 instance/boot 时 repo 用
    // COALESCE 保留旧值。
    if let Err(error) = repo::servers::update_agent_identity(
        &state.db.pool,
        &server.id,
        &hello.hostname,
        hello.instance_id.as_deref(),
        hello.boot_id.as_deref(),
    )
    .await
    {
        tracing::warn!(
            error = %error,
            server = %server.name,
            "update_agent_identity failed"
        );
    }

    if let Err(e) = repo::servers::mark_online(&state.db.pool, &server.id).await {
        tracing::error!(error = %e, "mark_online failed");
    }
    // 上线会改变链的成员可用性：丢弃 chain-health 的 30s 缓存，链列表 /
    // 总览立即可见 blocked/degraded 变化。
    state.chain_health.invalidate();
    tracing::info!(
        server = %server.name,
        hostname = %hello.hostname,
        agent_version = %hello.agent_version,
        "agent connected"
    );

    let ack = MasterMessage::Ack(ServerAck {
        server_id: server.id.clone(),
        protocol_version: PROTOCOL_VERSION,
        config_version: server.config_version,
        heartbeat_secs: 15,
    });
    if !send_json(&mut socket, &ack).await {
        return;
    }

    // 重连补发：Agent 按版本号幂等，只有比本地已应用版本新才会真正重启 xray。
    // 配置装配与 apply 共用 routes::desired，保证补发的 client 凭据和上次下发的完全一致。
    // 渲染失败（网卡未上报等）不主动断开：连接仍可收心跳，等修好后下一次 apply 再补发。
    if send_current_desired(&state, &server, &headers, &mut socket).await == ResendOutcome::Failed {
        // 典型原因是网卡尚未上报 / 地址不可用：连接不断开，心跳上报网卡变化会
        // 触发重发，周期自愈与 5 分钟对账也会兜底。
        tracing::warn!(
            server = %server.name,
            "重连补发期望态失败；保持连接，等待心跳上报/对账恢复"
        );
    }

    let mut hub_open = true;
    loop {
        tokio::select! {
            frame = socket.recv() => {
                match frame {
                    Some(Ok(Message::Text(text))) => {
                        // 活动计数只递增当前登记连接（按 sender 校验），
                        // 被顶替的旧连接继续上报不会污染新连接。
                        state
                            .hub
                            .note_agent_activity(&server.id, &subscription.sender);
                        if let Some(reply) =
                            handle_agent_message(&state, &server.id, &agent_version, &text).await
                        {
                            // 流量确认是「尽力而为」：写失败只记日志，Agent 会保留
                            // pending 并在重连后重发同一个 seq；断线由下面的 recv 分支处理。
                            if !send_json(&mut socket, &reply).await {
                                tracing::warn!(
                                    server = %server.name,
                                    "发送流量确认失败，连接可能已断开"
                                );
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        tracing::warn!(error = %e, "agent socket error");
                        break;
                    }
                }
            }
            message = subscription.receiver.recv(), if hub_open => {
                match message {
                    Ok(message) => {
                        if !send_json(&mut socket, &message).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            server = %server.name,
                            skipped,
                            "desired state broadcast lagged；主动补发完整期望态"
                        );
                        // 积压期间可能有多次 apply：补发必须重新读库拿最新版本，
                        // 不能把连接建立时的旧快照再发一遍。
                        if send_current_desired(&state, &server, &headers, &mut socket).await
                            == ResendOutcome::Failed
                        {
                            // 补发失败就无法保证 Agent 收敛：关闭连接，让它重连后拿全量配置。
                            tracing::warn!(
                                server = %server.name,
                                "补发期望态失败，关闭连接等待 Agent 重连"
                            );
                            close_socket(&mut socket, close_code::AWAY).await;
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        // 同一服务器被新连接替换时旧通道会关闭；此时继续读上报即可，
                        // 真正的退出由下面的断开信号负责。
                        hub_open = false;
                        tracing::warn!(server = %server.name, "agent hub channel closed");
                    }
                }
            }
            // 新连接顶替 / 重置 token / 删除服务器：主动 Close 并退出。
            _ = subscription.disconnect.changed() => {
                let reason = *subscription.disconnect.borrow();
                let (code, detail) = match reason {
                    DisconnectReason::ServerDeleted => {
                        (AGENT_CLOSE_SERVER_DELETED, "server deleted")
                    }
                    DisconnectReason::TokenReset => (AGENT_CLOSE_TOKEN_RESET, "token reset"),
                    DisconnectReason::Replaced => (close_code::AWAY, "agent connection replaced"),
                };
                tracing::info!(
                    server = %server.name,
                    ?reason,
                    "agent connection revoked; closing"
                );
                close_socket_with_reason(&mut socket, code, detail).await;
                break;
            }
        }
    }

    // 只有当前登记的还是这条连接时，断开才代表「这台服务器离线」。
    // 被新连接顶替的旧连接如果也标离线，会把刚上线的新连接状态覆盖掉。
    let current = state.hub.is_current(&server.id, &subscription.sender);
    drop(subscription);

    if !current {
        tracing::info!(
            server = %server.name,
            "stale agent connection closed; skip offline marking"
        );
        return;
    }

    if let Err(e) = repo::servers::mark_offline(&state.db.pool, &server.id).await {
        tracing::error!(error = %e, "mark_offline failed");
    }
    state.chain_health.invalidate();
    tracing::info!(server = %server.name, "agent disconnected");
    // 删除服务器会先删行、再断开旧连接：此时「离线」已经无从谈起，
    // 用户刚删掉机器却收到一条离线告警只会是噪音。行仍在（改 token、断网、
    // 正常关闭）才告警；查库失败时保守地保留告警，不能因为一次查询失败
    // 把真实的离线事件吞掉。
    let row_exists = match repo::servers::exists(&state.db.pool, &server.id).await {
        Ok(exists) => exists,
        Err(error) => {
            tracing::error!(
                server = %server.name,
                %error,
                "检查服务器是否仍存在失败，按仍存在处理（照常发离线告警）"
            );
            true
        }
    };
    if !row_exists {
        tracing::info!(
            server = %server.name,
            "服务器行已被删除，跳过离线告警"
        );
        return;
    }
    // 告警是旁路：notify 内部吞掉所有错误，且投递在独立任务里，不会影响断开流程。
    crate::alerts::notify(
        &state,
        crate::alerts::AlertKind::ServerOffline,
        &server.id,
        "服务器离线 / Server offline",
        &format!(
            "服务器 {} 的 Agent 连接已断开 / Agent connection for {} was closed",
            server.name, server.name
        ),
    )
    .await;
}

/// 一次补发的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResendOutcome {
    /// 已下发完整期望态。
    Sent,
    /// 服务器还没有任何配置版本（从未 apply），没有可补发的内容。
    NothingToSend,
    /// 渲染或发送失败；调用方决定是否断开连接。
    Failed,
}

/// 补发当前完整期望态：重连补偿与广播积压（`Lagged`）恢复共用。
///
/// 每次都重新读库：连接建立时的快照可能已经过期（积压期间 apply 会推进
/// `config_version`），补发旧快照会让 Agent 长期停在旧配置。
async fn send_current_desired(
    state: &AppState,
    server: &Server,
    headers: &HeaderMap,
    socket: &mut WebSocket,
) -> ResendOutcome {
    let server = match repo::servers::find_by_id(&state.db.pool, &server.id).await {
        Ok(server) => server,
        Err(error) => {
            tracing::error!(
                server_id = %server.id,
                error = %error,
                "读取服务器失败，无法补发期望态"
            );
            return ResendOutcome::Failed;
        }
    };
    if server.config_version <= 0 {
        return ResendOutcome::NothingToSend;
    }

    // 每次补发都重新解析对外地址：管理员改完设置后，已连接的 Agent 下一次补发
    // 也会用新值，不把地址缓存到进程或连接上。连接已经建立，不能在这里回 400；
    // 非法 Host 回退到默认对外地址并记日志，避免把客户端可控字符串拼进升级下载地址。
    let base_url = match public_url::resolve_checked(state, headers, PublicBaseKind::Agent).await {
        Ok(base) => base,
        Err(error) => {
            tracing::warn!(%error, "非法 Host，期望态回退到默认对外地址");
            super::desired::default_base_url()
        }
    };
    let rendered = match super::desired::render(state, &server, &base_url).await {
        Ok(rendered) => rendered,
        Err(error) => {
            // 网卡未上报/无可用地址等阻断原因会走到这里。
            tracing::error!(server = %server.name, error = %error, "render desired state for resync failed");
            return ResendOutcome::Failed;
        }
    };

    let desired = MasterMessage::Desired(DesiredState {
        version: server.config_version,
        xray: rendered.xray,
        files: rendered.files,
        agent_upgrade: rendered.agent_upgrade,
        forwards: rendered.forwards,
        nodes: rendered.nodes,
    });
    if !send_json(socket, &desired).await {
        tracing::warn!(server = %server.name, "发送期望态失败，连接已不可用");
        return ResendOutcome::Failed;
    }
    tracing::info!(
        server = %server.name,
        version = server.config_version,
        "resynced desired state"
    );
    ResendOutcome::Sent
}

/// Hello 字段长度（字节）超限时返回 `(字段名, 上限)`。
///
/// 只返回字段名与上限，不返回字段值：调用方据此拒绝，日志里也不会出现 token。
fn hello_field_overflow(hello: &AgentHello) -> Option<(&'static str, usize)> {
    [
        ("token", hello.token.len(), AGENT_TOKEN_MAX_LEN),
        ("hostname", hello.hostname.len(), AGENT_HOSTNAME_MAX_LEN),
        (
            "agent_version",
            hello.agent_version.len(),
            AGENT_VERSION_MAX_LEN,
        ),
        (
            "instance_id",
            hello.instance_id.as_deref().map_or(0, str::len),
            AGENT_IDENTITY_MAX_LEN,
        ),
        (
            "boot_id",
            hello.boot_id.as_deref().map_or(0, str::len),
            AGENT_IDENTITY_MAX_LEN,
        ),
    ]
    .into_iter()
    .find(|(_, len, max)| len > max)
    .map(|(field, _, max)| (field, max))
}

/// 回一条 Error 后尽力关闭；对端已断开时忽略发送错误。
///
/// Close reason 带上同一条可读原因，Agent 既能看到 Error 消息，也能在
/// Close 帧上识别出「invalid token」等明确拒绝。
async fn reject(socket: &mut WebSocket, message: &str, code: u16) {
    let err = MasterMessage::Error {
        message: message.into(),
    };
    if let Ok(payload) = serde_json::to_string(&err) {
        let _ = socket.send(Message::Text(payload.into())).await;
    }
    close_socket_with_reason(socket, code, message).await;
}

async fn close_socket(socket: &mut WebSocket, code: u16) {
    close_socket_with_reason(socket, code, "agent connection closed").await;
}

async fn close_socket_with_reason(socket: &mut WebSocket, code: u16, reason: &str) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = socket.send(Message::Close(Some(frame))).await;
}

async fn send_json(socket: &mut WebSocket, message: &MasterMessage) -> bool {
    match serde_json::to_string(message) {
        Ok(payload) => socket.send(Message::Text(payload.into())).await.is_ok(),
        Err(e) => {
            tracing::error!(error = %e, "serialize master message failed");
            false
        }
    }
}

/// 处理一条 Agent 消息。返回 `Some` 表示需要回执（目前只有流量确认）。
async fn handle_agent_message(
    state: &AppState,
    server_id: &str,
    agent_version: &str,
    text: &str,
) -> Option<MasterMessage> {
    match serde_json::from_str::<AgentMessage>(text) {
        Ok(AgentMessage::Heartbeat(hb)) => {
            // 协议 38 的冲突探测 Ping 回包：Agent 在来不及采样时回的是
            // `seq = 0` 的全零兜底心跳（缺 nftables / tunnel 能力字段）。
            // 它只用于证明旧连接仍活着，不能当正常健康快照落库，否则会清空
            // 已有的 uptime / 内存 / 磁盘 / 能力字段约 15 秒。活动计数已由
            // receive loop 的 note_agent_activity 计入，这里直接忽略。
            if hb.seq == 0 {
                tracing::debug!(
                    server_id,
                    xray = hb.xray_running,
                    "ignoring seq=0 probe heartbeat without persisting health"
                );
                return None;
            }
            // 网卡列表变化检测：必须在 update_health 覆盖之前读取旧值。只有
            // 真正变化（从未上报 → 首次上报，或 JSON 内容不同）才触发重发，
            // 避免每个心跳都 bump 配置版本。
            let previous_interfaces = if hb.interfaces_reported {
                match repo::servers::find_by_id_opt(&state.db.pool, server_id).await {
                    Ok(previous) => previous
                        .map(|server| (server.interfaces_json, server.interfaces_reported_at)),
                    Err(error) => {
                        tracing::warn!(
                            server_id,
                            error = %error,
                            "读取旧网卡列表失败，跳过本次网卡变化检测"
                        );
                        None
                    }
                }
            } else {
                None
            };
            // 先序列化网卡列表再逐个 move hb 的字段，避免部分移动。
            let interfaces_json = crate::nic::encode_interfaces(&hb.interfaces);
            let interfaces_changed = previous_interfaces.is_some_and(|(old_json, old_reported)| {
                old_reported.is_none() || old_json != interfaces_json
            });
            let health = repo::servers::HealthSnapshot {
                arch: hb.arch,
                // 0 = 旧 Agent 未上报；仓储只在 > 0 时覆盖已有值。
                protocol_version: Some(i64::from(hb.protocol_version)),
                os_name: hb.os_name,
                os_version: hb.os_version,
                virt: hb.virt,
                realm_available: hb.realm_available,
                realm_transport: hb.realm_transport,
                nftables_available: hb.nftables_available,
                tunnel_available: hb.tunnel_available,
                xray_running: hb.xray_running,
                nginx_running: hb.nginx_running,
                load1: hb.load1 as f64,
                cpu_percent: hb.cpu_percent.map(f64::from),
                conn_count: hb.conn_count.map(i64::from),
                process_count: hb.process_count.map(i64::from),
                // u64 → i64 必须饱和：`as i64` 会把 u64::MAX 变成 -1，前端会展示
                // 负的内存/磁盘用量，计费边界也会跟着错。
                mem_used: saturating_i64(hb.mem_used),
                mem_total: saturating_i64(hb.mem_total),
                disk_used: saturating_i64(hb.disk_used),
                disk_total: saturating_i64(hb.disk_total),
                uptime_secs: saturating_i64(hb.uptime_secs),
                latency_ms: hb.latency_ms.map(i64::from),
                interfaces_json,
                interfaces_reported: hb.interfaces_reported,
            };
            // 心跳自带的版本优先：Agent 升级重启后，第一个心跳就能把新版本带上来，
            // 不用等下次重连才更新 UI。
            let version = if hb.agent_version.is_empty() {
                agent_version
            } else {
                hb.agent_version.as_str()
            };
            let health_written =
                match repo::servers::update_health(&state.db.pool, server_id, version, &health)
                    .await
                {
                    Ok(()) => true,
                    Err(e) => {
                        tracing::error!(error = %e, "heartbeat write failed");
                        false
                    }
                };
            // 心跳会改变节点健康 / 数据质量 / 探测窗口：链状态必须重新聚合。
            state.chain_health.invalidate();
            // 网卡累计计数 → 当前速率。三个字段缺一不可：没有 net_at 就没有
            // 分母，宁可保持「无数据」也不猜。旧 Agent 没有这些字段 → 整段跳过。
            if let (Some(rx), Some(tx), Some(at)) = (hb.net_rx_bytes, hb.net_tx_bytes, hb.net_at) {
                if let Err(e) =
                    repo::servers::update_net_counters(&state.db.pool, server_id, rx, tx, at).await
                {
                    // 只影响展示，不能把心跳判成失败。
                    tracing::warn!(error = %e, "网卡速率写入失败（不影响心跳）");
                }
            }
            // 转发运行状态是观测值：每轮心跳整体覆盖该服务器的缓存。
            // 规则本身在 forwards 表里，这里只负责「上一轮说在监听，这一轮是否还在」。
            let forward_status: Vec<repo::forwards::NewForwardStatus> = hb
                .forwards
                .iter()
                .map(|status| repo::forwards::NewForwardStatus {
                    forward_id: status.id.clone(),
                    listening: status.listening,
                    error: status.error.clone(),
                    target_ok: status.target_ok,
                    target_error: status.target_error.clone(),
                    // 旧 Agent 没有 targets：空数组 → 落 NULL → 链路延迟保持 null。
                    targets: status
                        .targets
                        .iter()
                        .map(|probe| repo::forwards::NewTargetProbe {
                            server_id: probe.server_id.clone(),
                            ok: probe.ok,
                            latency_ms: probe.latency_ms,
                            // 协议 30：原样落库，None 不写键（旧 Agent JSON 不变）。
                            active: probe.active,
                        })
                        .collect(),
                    // 旧 Agent 没有流量字段 → None → 链路视图 null，不能当 0。
                    traffic_in: status.traffic_in,
                    traffic_out: status.traffic_out,
                    // 旧 Agent 没有探测计数 → None：可用率显示 `—`，不是 0%。
                    probe_attempts: status.probe_attempts,
                    probe_failures: status.probe_failures,
                })
                .collect();
            // 链降级是「状态跃迁」事件：save 前后各算一次，只在 false → true 时通知。
            // 拓扑只按 server_id 读一次（固定 3 条 SQL），两次判定复用同一份内存
            // 拓扑；只有 forward_status 会变。读失败只 warn，不影响心跳落库。
            let chain_topology =
                match repo::chains::list_for_server(&state.db.pool, server_id).await {
                    Ok(chains) => chains,
                    Err(error) => {
                        tracing::warn!(error = %error, "读取链拓扑失败（心跳）");
                        Vec::new()
                    }
                };
            let chains_before =
                match super::chains::degradation_for_chains(state, &chain_topology).await {
                    Ok(map) => map,
                    Err(error) => {
                        tracing::warn!(error = %error, "读取链降级状态失败（心跳前）");
                        Default::default()
                    }
                };
            let status_saved =
                match repo::forwards::save_status(&state.db.pool, server_id, &forward_status).await
                {
                    Ok(()) => true,
                    Err(e) => {
                        tracing::error!(error = %e, "forward status write failed");
                        false
                    }
                };
            if status_saved {
                match super::chains::degradation_for_chains(state, &chain_topology).await {
                    Ok(chains_after) => {
                        for (chain_id, (chain_name, degraded)) in chains_after {
                            if !degraded {
                                continue;
                            }
                            let was_degraded = chains_before
                                .get(&chain_id)
                                .is_some_and(|(_, before)| *before);
                            if was_degraded {
                                continue;
                            }
                            crate::alerts::notify(
                                state,
                                crate::alerts::AlertKind::ChainDegraded,
                                &chain_id,
                                "转发链降级 / Relay chain degraded",
                                &format!(
                                    "链 {chain_name} 连续 2 次探测目标不可达，已标记降级 / Chain {chain_name} is degraded after 2 consecutive failed probes"
                                ),
                            )
                            .await;
                        }
                    }
                    Err(error) => {
                        tracing::warn!(error = %error, "读取链降级状态失败（心跳后）")
                    }
                }
                // 可用率口径的降级：最近窗口的探测失败率连续 N 次低于阈值。
                // 与上面的「目标连续不可达」是两条独立判定，共用
                // `chain_degraded` 事件类型（需求明确不新增事件类型）。
                super::chains::evaluate_availability_alerts_for_chains(state, &chain_topology)
                    .await;
            }
            settle_agent_upgrade(state, server_id, version, time::now()).await;
            if health_written && interfaces_changed {
                republish_after_interface_change(state, server_id).await;
            }
            tracing::debug!(seq = hb.seq, xray = hb.xray_running, "heartbeat");
        }
        Ok(AgentMessage::ApplyResult(result)) => {
            // `error` 只有文本：先按稳定标记解析成结构化结论，再落库。
            // 非 partial 的错误原样保留，展示层直接显示原文。
            let report =
                ApplyReport::from_result(result.version, result.ok, result.error.as_deref());
            match report.status {
                ApplyStatus::Ok => {
                    tracing::info!(version = report.version, "agent applied desired state")
                }
                ApplyStatus::Partial => {
                    let partial = report.partial.as_ref();
                    tracing::warn!(
                        version = report.version,
                        stage = partial.map(|p| p.stage.as_str()).unwrap_or_default(),
                        effective = partial.map(|p| p.effective_count()).unwrap_or(0),
                        total = partial.map(|p| p.total).unwrap_or(0),
                        "agent partially applied desired state"
                    )
                }
                ApplyStatus::Failed => tracing::error!(
                    version = report.version,
                    error = report.error.as_deref().unwrap_or_default(),
                    "agent failed to apply"
                ),
            }
            let decision =
                match repo::servers::save_apply_report(&state.db.pool, server_id, &report).await {
                    Ok(decision) => Some(decision),
                    Err(e) => {
                        // 落库失败仍然广播，避免写请求无谓等到超时；下一次上报会
                        // 重新尝试持久化。
                        tracing::error!(server_id, error = %e, "apply result write failed");
                        None
                    }
                };
            if decision == Some(pierwave_domain::apply::ApplyReportDecision::MergeDetail) {
                tracing::info!(
                    server_id,
                    version = report.version,
                    "same-version final apply failure detail merged; no new event"
                );
            } else if decision == Some(pierwave_domain::apply::ApplyReportDecision::Ignore) {
                tracing::debug!(
                    server_id,
                    version = report.version,
                    "stale or duplicate apply result ignored"
                );
            } else {
                // 写路径等待确认的广播：首次结果 / 新版本才代表一次新的结论。
                // 同版本最终失败只是补充详情，不重复通知等待者，也不重算重试。
                let _ = state.apply_events.send(crate::state::ApplyEvent {
                    server_id: server_id.to_string(),
                    version: report.version,
                    status: report.status.as_str().to_string(),
                    error: report.error.clone(),
                });
            }
            if report.status == ApplyStatus::Ok {
                // 失败 apply 的自动重试退避在**当前版本**成功时归零：下一次
                // 新失败从首次立即重试 + 60s 退避重新开始。过期版本的迟到
                // ok（Agent 落后一次发布）不能清掉更新版本的退避，否则反复
                // 重放旧 ACK 就能无限绕过次数上限 / 退避窗口。
                if let Ok(server) = repo::servers::find_by_id(&state.db.pool, server_id).await {
                    if report.version == server.config_version {
                        state.failed_apply_retry.clear(server_id);
                    }
                }
                // 断流/恢复事件只有 Agent 真正应用成功（版本匹配）后才生效并
                // 发送告警/Telegram。重复的成功结果由 repo 的幂等更新吸收。
                if let Err(error) =
                    crate::enforcement::confirm_applied(state, server_id, report.version).await
                {
                    tracing::error!(
                        server_id,
                        version = report.version,
                        error = %error,
                        "确认断流事件失败（后续重试/重复成功结果会再次尝试）"
                    );
                }
            }
        }
        Ok(AgentMessage::NetSample(sample)) => {
            // 协议 33：每秒一次的轻量帧只进内存聚合器，**不写数据库**。
            // 15 秒心跳仍负责落库，公开 HTTP 快照继续以心跳数据为准。
            state.public_rates.observe(server_id, sample);
        }
        Ok(AgentMessage::Traffic(report)) => {
            tracing::debug!(
                server_id,
                seq = report.seq,
                deltas = report.deltas.len(),
                "收到流量上报"
            );
            // 只有事务提交成功（或该 seq 已经提交过）才回确认；失败不 ack，
            // Agent 保留 pending，重连后重发同一个 seq。
            return traffic_ack(state, server_id, &report).await;
        }
        Ok(AgentMessage::RuntimeReport(report)) => {
            // 协议 39：Agent 运行期错误上报。升级失败只补充仍为 pending 的
            // 升级记录 error（保留 pending，让面板在 900 秒超时前就能看到
            // 原因），绝不覆盖已 succeeded / failed 的历史记录；重复上报幂等。
            if let Some(failure) = report.upgrade_failure.as_ref() {
                let error = failure.error.trim();
                if error.is_empty() {
                    tracing::debug!(
                        server_id,
                        version = %failure.version,
                        "ignoring runtime upgrade failure report without error text"
                    );
                } else {
                    match repo::agent_upgrades::update_pending_error(
                        &state.db.pool,
                        server_id,
                        &failure.version,
                        error,
                    )
                    .await
                    {
                        Ok(Some(upgrade_id)) => {
                            if let Err(e) = repo::upgrade_batches::update_running_error(
                                &state.db.pool,
                                server_id,
                                &upgrade_id,
                                error,
                            )
                            .await
                            {
                                tracing::warn!(
                                    server_id,
                                    upgrade = %upgrade_id,
                                    error = %e,
                                    "failed to sync runtime upgrade error to running batch item"
                                );
                            }
                            tracing::warn!(
                                server_id,
                                version = %failure.version,
                                retry_after_secs = failure.retry_after_secs,
                                error = %error,
                                "agent reported an upgrade failure before replacement"
                            );
                        }
                        Ok(None) => tracing::debug!(
                            server_id,
                            version = %failure.version,
                            "ignoring runtime upgrade failure: no matching pending upgrade"
                        ),
                        Err(e) => tracing::warn!(
                            server_id,
                            version = %failure.version,
                            error = %e,
                            "failed to persist runtime upgrade failure"
                        ),
                    }
                }
            }
            if let Some(tc_error) = report
                .tc_error
                .as_deref()
                .map(str::trim)
                .filter(|error| !error.is_empty())
            {
                // 现有健康快照没有 tc 字段，也不为它新增大表 / 前端：记录 warn，
                // 至少让主控日志能看到哪台服务器的节点限速失败。
                tracing::warn!(
                    server_id,
                    error = %tc_error,
                    "agent reported a tc (traffic shaping) error"
                );
            }
        }
        Ok(AgentMessage::Hello(_)) => {}
        Err(e) => tracing::warn!(error = %e, "unparsable agent message"),
    }
    None
}

/// 流量上报落库后生成确认消息。
///
/// * 提交成功 → `TrafficAck`；
/// * 重复 `(server_id, boot_id, seq)`（已经提交过）→ 同样 `TrafficAck`，让 Agent
///   推进积压的 pending，而不是永远停在同一个 seq；
/// * 落库失败/事务回滚 → `None`，绝不确认未提交的字节。
async fn traffic_ack(
    state: &AppState,
    server_id: &str,
    report: &TrafficReport,
) -> Option<MasterMessage> {
    match record_traffic(state, server_id, report).await {
        Ok(()) => {
            tracing::debug!(
                server_id,
                boot_id = %report.boot_id,
                seq = report.seq,
                "flow report committed, acking"
            );
            Some(MasterMessage::TrafficAck {
                boot_id: report.boot_id.clone(),
                seq: report.seq,
            })
        }
        Err(error) => {
            // 不 ack：Agent 的 pending 仍在，重连后同 seq 重试。
            tracing::error!(server_id, error = %error, "traffic report failed");
            None
        }
    }
}

/// 心跳确认升级完成：`agent_version == agent_target_version` 且有 pending 记录时，
/// 把 pending 翻成 succeeded 并清空目标版本。
///
/// 只由在线 Agent 的心跳触发。超时不算失败（本轮不做自动失败），前端看到
/// 长期 pending 自行判断；Agent 重启后仍会带上新版本，下一次心跳即可翻转。
/// 升级后需要稳定观察的秒数。心跳默认 60 秒一次，正好等于「至少再收到一次心跳」。
pub(crate) const UPGRADE_STABLE_SECS: i64 = 60;
async fn settle_agent_upgrade(state: &AppState, server_id: &str, version: &str, now: i64) {
    let version = version.trim();
    if version.is_empty() {
        return;
    }
    let server = match repo::servers::find_by_id(&state.db.pool, server_id).await {
        Ok(server) => server,
        Err(e) => {
            tracing::warn!(server_id, error = %e, "读取服务器状态失败，跳过升级确认");
            return;
        }
    };
    let Some(target) = server.agent_target_version.as_deref() else {
        return;
    };
    // 版本号可能带 `v` 前缀（Release tag 风格）；Agent 心跳上报的是
    // `CARGO_PKG_VERSION`，没有前缀。比较时统一忽略前导 `v`。
    if !repo::agent_upgrades::same_version(target, version) {
        return;
    }

    // 必须按目标版本匹配 pending：旧实现直接取最新 pending，若历史/手工数据
    // 里存在另一目标版本的记录，会把它误确认甚至标成功并清掉当前目标。
    let pending = match repo::agent_upgrades::find_pending_for_target(
        &state.db.pool,
        server_id,
        target,
    )
    .await
    {
        Ok(pending) => pending,
        Err(e) => {
            tracing::error!(server_id, error = %e, "读取升级记录失败");
            return;
        }
    };
    let Some(upgrade) = pending else {
        return;
    };

    // 稳定窗口：第一次看到新版本只是「起来了」，还要再撑过一个窗口才算成功。
    // 否则一个能连上、但几秒后就崩的坏版本会被立刻判成功，随后失联且无人回滚。
    let Some(confirmed_at) = upgrade.confirmed_at else {
        if let Err(e) = repo::agent_upgrades::mark_confirmed(&state.db.pool, &upgrade.id, now).await
        {
            tracing::error!(server_id, upgrade = %upgrade.id, error = %e, "记录升级确认时间失败");
        }
        tracing::info!(
            server_id,
            to = %upgrade.to_version,
            "Agent 已上报新版本，进入稳定窗口观察"
        );
        return;
    };
    if now - confirmed_at < UPGRADE_STABLE_SECS {
        tracing::debug!(
            server_id,
            remaining = UPGRADE_STABLE_SECS - (now - confirmed_at),
            "稳定窗口未满"
        );
        return;
    }

    // 原子完成：仅当记录仍为 pending 且服务器目标版本仍指向本次升级时才
    // 标 succeeded 并清目标；期间若已取消 / 已开启新升级，不会误改新目标。
    match repo::agent_upgrades::complete_pending(
        &state.db.pool,
        &upgrade.id,
        server_id,
        &upgrade.to_version,
    )
    .await
    {
        Ok(true) => {}
        Ok(false) => {
            tracing::info!(
                server_id,
                upgrade = %upgrade.id,
                "升级记录已不是 pending 或目标版本已变化，跳过完成结算"
            );
            return;
        }
        Err(e) => {
            tracing::error!(server_id, upgrade = %upgrade.id, error = %e, "标记升级成功失败");
            return;
        }
    }
    tracing::info!(
        server_id,
        from = %upgrade.from_version,
        to = %upgrade.to_version,
        "Agent 自升级完成（心跳已带新版本）"
    );
}

/// 心跳上报的网卡列表发生变化后的期望态重发。
///
/// 仅当服务器选择了网卡（`nic_name`）或确有启用的节点 / 转发 / 链成员时才
/// 触发；先标脏（周期自愈 / 对账兜底），再立即渲染并发布一次，让 node-only
/// 服务器的监听地址立刻切到新网卡 IP。失败只记日志与本地 apply 失败结果，
/// 不影响心跳落库与连接存活；后续心跳变化 / 周期自愈 / 5 分钟对账会恢复。
async fn republish_after_interface_change(state: &AppState, server_id: &str) {
    let server = match repo::servers::find_by_id_opt(&state.db.pool, server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(
                server_id,
                error = %error,
                "读取服务器失败，跳过网卡变化后的期望态重发"
            );
            return;
        }
    };
    let has_nic = server
        .nic_name
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty());
    if !has_nic {
        match repo::servers::has_desired_config(&state.db.pool, server_id).await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => {
                tracing::warn!(
                    server = %server.name,
                    error = %error,
                    "检查期望态配置失败，跳过网卡变化后的重发"
                );
                return;
            }
        }
    }
    state.enforcement.mark_server_dirty(server_id);
    let base_url = public_url::resolve(state, None, PublicBaseKind::Agent).await;
    match super::desired::apply(state, &server, &base_url).await {
        Ok(outcome) => {
            tracing::info!(
                server = %server.name,
                version = outcome.version,
                delivered = outcome.delivered,
                "网卡列表变化，已重新下发期望态"
            );
        }
        Err(error) => {
            // 保留稳定 code 标记：周期自愈据此识别可恢复的网卡阻断（展示层
            // 会剥掉 `[server.*]` 标记）。
            let message = match &error {
                crate::error::AppError::Coded { code, message, .. }
                    if *code == "server.nic_address_unavailable" =>
                {
                    format!("[{code}] {message}")
                }
                other => other.to_string(),
            };
            tracing::warn!(
                server = %server.name,
                error = %message,
                "网卡列表变化后重发期望态失败（已标脏，等待心跳/对账恢复）"
            );
            super::desired::record_local_apply_failure(state, &server, &message).await;
        }
    }
}

/// 流量上报落库：归因 → 加权 → 日账本 / 用户总量 / 实例瀑布分配。
///
/// 幂等键是 `(server_id, boot_id, seq)`。去重记录、日账本、用户总量与实例扣费
/// 全部在**同一个 `BEGIN IMMEDIATE` 事务**里：中途任何一步失败都会整体回滚，
/// 重试不会因为「已认领」而被误判成重复；成功提交后同一个 seq 的重放才被丢弃。
///
/// 断流标记（内存去抖）在提交之后做：它不影响计费，失败只记日志，不能让已经
/// 提交的账本被回滚或让上报看起来失败。
async fn record_traffic(
    state: &AppState,
    server_id: &str,
    report: &TrafficReport,
) -> anyhow::Result<()> {
    let received_at = time::now();
    let mut write = repo::WriteTx::begin(&state.db.pool).await?;
    let claimed = repo::traffic::claim_report_in(
        write.conn(),
        server_id,
        &report.boot_id,
        report.seq,
        received_at,
    )
    .await?;
    if !claimed {
        tracing::debug!(
            server_id,
            boot_id = %report.boot_id,
            seq = report.seq,
            "重复的流量上报，已丢弃"
        );
        return Ok(());
    }

    let day = time::business_date(received_at);
    let mut removals = Vec::new();
    for delta in &report.deltas {
        if let Some(candidate) = record_delta(
            state,
            &mut write,
            server_id,
            &day,
            &delta.email,
            delta.uplink,
            delta.downlink,
        )
        .await?
        {
            removals.push(candidate);
        }
    }
    // 先提交计费，再做旁路标记：标记失败不能把已提交的账本拖回去。
    write.commit().await?;

    // 整份报告处理完再统一标记：同一用户的多条 delta 只触发一次去抖。
    if !removals.is_empty() {
        if let Err(error) = crate::enforcement::mark_removal_candidates(state, removals).await {
            tracing::error!(error = %error, "流量上报后标记断流候选失败（计费已提交）");
        }
    }
    // 概览缓存是 TTL 语义：这里**不**清缓存，否则每次上报都会让缓存 miss。
    // 概览流量最多晚 12 秒可见；计费入账本身已经写进原始账本与日汇总。
    Ok(())
}

/// 处理单个 email 的增量。
///
/// 归因失败（切不出用户 / 用户不存在）只 warn 并用原始 email 记账，不中断整份报告；
/// 这样一台服务器上的脏数据不会让别人也漏计。
///
/// `write` 是本次上报的唯一事务：读也必须走它（而不是 `state.db.pool`），否则
/// 同一报告里后一条 delta 看不到前一条刚写入的 `used_bytes`，瀑布分配会重复分配。
async fn record_delta(
    state: &AppState,
    write: &mut repo::WriteTx,
    server_id: &str,
    day: &str,
    email: &str,
    uplink: u64,
    downlink: u64,
) -> anyhow::Result<Option<RemovalCandidate>> {
    // 按**第一个** `@` 切分：用户 ID 是 UUID（不含 @），node_tag 历史上可能含 @。
    // 旧的 rsplit 会在 tag 含 @ 时把用户 ID 切错、导致整条流量不计费；SQL 侧
    // 历史归因（repo::traffic）同样按第一个 @ 取 tag，两处口径必须一致。
    // 归因失败也要保留能拿到的 node_tag：节点总量不能因为用户脏数据而丢。
    let (user_id, node_tag) = email.split_once('@').unwrap_or(("", ""));
    let user = if user_id.is_empty() || node_tag.is_empty() {
        None
    } else {
        repo::users::find_by_id_opt_in(write.conn(), user_id).await?
    };

    let Some(user) = user else {
        tracing::warn!(email, "流量上报无法归因到用户，按原始 email 记账");
        let weighted = metering::weighted_bytes(uplink, downlink, "both", 1.0);
        repo::traffic::accumulate_daily_in(
            write.conn(),
            day,
            server_id,
            email,
            uplink,
            downlink,
            weighted,
        )
        .await?;
        // 节点维度单独留一行：`user_id = ''` 表示无法归因，仍计入节点总量。
        repo::traffic::accumulate_node_daily_in(
            write.conn(),
            day,
            server_id,
            repo::traffic::NodeTrafficDelta {
                node_tag,
                user_id: "",
                uplink,
                downlink,
                weighted,
            },
        )
        .await?;
        return Ok(None);
    };

    // 断流开启时才额外读一次视图：需要「扣费前」的可用状态来识别跨边界。
    let before_views = if state.enforcement.enabled() {
        Some(repo::user_packages::list_views_by_user_in(write.conn(), &user.id).await?)
    } else {
        None
    };

    let now = repo::now();
    let instances = repo::user_packages::list_billable_in(write.conn(), &user.id, now).await?;
    if instances.is_empty() {
        tracing::warn!(
            user = %user.id,
            email,
            "用户没有生效的套餐实例，按 1 倍双向只记日表、不累加用户总量"
        );
    }
    // 多张卡按各自的 (方向, 倍率) 依次拆分边界流量：不再拿第一张可扣费实例的
    // 倍率给整份上报计费（否则跨卡边界会错按第一张倍率扣下一张卡）。
    let (weighted, allocations) = metering::allocate_billing(uplink, downlink, &instances);

    // 日账本的 subject 用 user_id：同一用户跨节点、跨邮件都归到同一行；
    // 归因失败时才回落到原始 email。
    repo::traffic::accumulate_daily_in(
        write.conn(),
        day,
        server_id,
        &user.id,
        uplink,
        downlink,
        weighted,
    )
    .await?;
    // 同一个 weighted 原样写节点切片，不能二次加权。
    repo::traffic::accumulate_node_daily_in(
        write.conn(),
        day,
        server_id,
        repo::traffic::NodeTrafficDelta {
            node_tag,
            user_id: &user.id,
            uplink,
            downlink,
            weighted,
        },
    )
    .await?;
    // 文档口径（docs/METERING.md）：没有生效套餐实例时只写日账本，不累加
    // users.used_bytes（转发 / 链入口路径同样如此）。有实例（即使全部已用尽）
    // 时仍累加用户总量，保持旧「溢出仍累加」语义与 Xray / 转发 / 链一致。
    let credited = if instances.is_empty() { 0 } else { weighted };
    if !instances.is_empty() {
        repo::users::add_used_bytes_in(write.conn(), &user.id, saturating_i64(credited)).await?;
    }

    // 分发到实例：每张卡的扣除额已经按它自身的倍率/方向拆好。
    for (instance_id, amount) in &allocations {
        repo::user_packages::add_used_bytes_in(write.conn(), instance_id, saturating_i64(*amount))
            .await?;
    }

    // 账户总额度：跨过 users.quota_bytes 这条线时，该用户全站失去资格，
    // 与「某张卡被扣满」走同一套标脏/去抖路径。
    let quota_crossed = enforcement_rules::crosses_total_quota(
        user.used_bytes,
        saturating_i64(credited),
        user.quota_bytes,
    );

    let Some(views) = before_views else {
        return Ok(None);
    };
    let reason = crossing_reason(&views, &allocations, time::now())
        .or_else(|| quota_crossed.then(|| enforcement_rules::REASON_OVER_TOTAL_QUOTA.to_string()));
    let Some(reason) = reason else {
        return Ok(None);
    };
    tracing::info!(
        user = %user.id,
        username = %user.username,
        reason = %reason,
        "套餐实例从可用跨到不可用，待去抖后从下发配置移除"
    );
    Ok(Some(RemovalCandidate {
        user_id: user.id,
        username: user.username,
        reason,
        confident: true,
    }))
}

/// 本次瀑布分配是否让某张实例从「可用」跨到「不可用」。
///
/// 只比较**这次真的分到字节**的实例：没被扣费的实例不可能因为本次上报跨越边界。
/// `before` 是扣费前的视图（含生效额度与到期时间），`now` 与状态判定共用同一时刻。
fn crossing_reason(
    before: &[UserPackageView],
    allocations: &[(String, u64)],
    now: i64,
) -> Option<String> {
    let mut reasons: Vec<&'static str> = Vec::new();
    for (instance_id, amount) in allocations {
        let Some(view) = before.iter().find(|view| view.id == *instance_id) else {
            continue;
        };
        // 扣费前就不可用的实例，本次上报不会让它「跨过」边界。
        if !view.is_usable_at(now) {
            continue;
        }
        let used_after = view
            .used_bytes
            .saturating_add(i64::try_from(*amount).unwrap_or(i64::MAX));
        let status = package_status_at(
            &view.raw_status,
            view.expires_at,
            view.quota_bytes,
            used_after,
            now,
        );
        if status != "active" && !reasons.contains(&status) {
            reasons.push(status);
        }
    }
    if reasons.is_empty() {
        None
    } else {
        Some(enforcement_rules::merge_reasons(reasons))
    }
}

/// u64 → SQLite 的 i64：正常流量远小于 i64::MAX，超出时饱和而不是回绕成负数。
fn saturating_i64(value: u64) -> i64 {
    value.min(i64::MAX as u64) as i64
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use pierwave_domain::models::UserPackageView;
    use pierwave_domain::Db;

    use crate::alerts::{Alerts, RecordingTransport};

    use super::*;
    use pierwave_proto::TrafficDelta;

    struct Fixture {
        state: AppState,
        user_id: String,
    }

    async fn fixture() -> Fixture {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let user = repo::users::create(
            &db.pool,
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
        Fixture {
            state: AppState::new(db, "web/dist"),
            user_id: user.id,
        }
    }

    async fn add_package(
        state: &AppState,
        user_id: &str,
        quota_bytes: Option<i64>,
        direction: &str,
        node_ratio: f64,
    ) -> UserPackageView {
        add_package_until(state, user_id, quota_bytes, direction, node_ratio, None).await
    }

    async fn add_package_until(
        state: &AppState,
        user_id: &str,
        quota_bytes: Option<i64>,
        direction: &str,
        node_ratio: f64,
        expires_at: Option<i64>,
    ) -> UserPackageView {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "测试卡".into(),
                quota_bytes,
                period_days: None,
                direction: direction.into(),
                node_ratio,
                rule_template_id: None,
                subscription_template_id: None,

                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            user_id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
    }

    fn report(seq: u64, email: &str, uplink: u64, downlink: u64) -> TrafficReport {
        TrafficReport {
            seq,
            boot_id: "boot-1".into(),
            deltas: vec![TrafficDelta {
                email: email.into(),
                uplink,
                downlink,
            }],
        }
    }

    fn instance_used(view: &UserPackageView) -> i64 {
        view.used_bytes
    }

    async fn used_bytes(state: &AppState, user_id: &str) -> i64 {
        repo::users::find_by_id(&state.db.pool, user_id)
            .await
            .unwrap()
            .used_bytes
    }

    /// 无生效套餐实例时与转发 / 链入口同口径：只写日账本（1 倍双向），
    /// 不累加 `users.used_bytes`（也不能把用户总量推到账户总闸）。
    #[tokio::test]
    async fn traffic_without_active_package_records_daily_but_not_user_usage() {
        let fixture = fixture().await;
        let email = format!("{}@hk-1", fixture.user_id);
        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();

        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            0,
            "无生效套餐时 users.used_bytes 不得累加（与转发/链入口一致）"
        );
        let day = time::business_date(time::now());
        let daily =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", &fixture.user_id)
                .await
                .unwrap()
                .expect("日账本仍必须写入");
        assert_eq!(daily.uplink, 1000);
        assert_eq!(daily.downlink, 500);
        assert_eq!(daily.weighted, 1500, "无实例时按 1 倍双向记 weighted");
    }

    #[tokio::test]
    async fn records_weighted_daily_and_user_usage() {
        let fixture = fixture().await;
        let package = add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();

        let user = repo::users::find_by_id(&fixture.state.db.pool, &fixture.user_id)
            .await
            .unwrap();
        assert_eq!(user.used_bytes, 3000, "(1000+500)×2.0");
        assert_eq!(instance_used(&package), 0, "旧视图只是快照");
        let view = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &package.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(view.used_bytes, 3000);

        let day = time::business_date(time::now());
        let daily =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", &fixture.user_id)
                .await
                .unwrap()
                .expect("应有日账本");
        assert_eq!(daily.uplink, 1000);
        assert_eq!(daily.downlink, 500);
        assert_eq!(daily.weighted, 3000);

        // 节点维度用同一个 weighted，不能重复加权。
        let node_daily = repo::traffic::find_node_daily(
            &fixture.state.db.pool,
            &day,
            "server-1",
            "hk-1",
            &fixture.user_id,
        )
        .await
        .unwrap()
        .expect("应有节点维度日账本");
        assert_eq!(
            (node_daily.uplink, node_daily.downlink, node_daily.weighted),
            (1000, 500, 3000)
        );
    }

    /// 把一条流量上报按 Agent 上行的 JSON 形状送进处理器，返回需要回执的消息。
    async fn deliver_traffic(state: &AppState, report: &TrafficReport) -> Option<MasterMessage> {
        let text = serde_json::to_string(&AgentMessage::Traffic(report.clone())).unwrap();
        handle_agent_message(state, "server-1", "0.19.13", &text).await
    }

    fn expect_traffic_ack(message: Option<MasterMessage>, boot_id: &str, seq: u64) {
        match message {
            Some(MasterMessage::TrafficAck {
                boot_id: actual_boot,
                seq: actual_seq,
            }) => {
                assert_eq!(actual_boot, boot_id);
                assert_eq!(actual_seq, seq);
            }
            other => panic!("expected traffic_ack({boot_id}, {seq}), got {other:?}"),
        }
    }

    /// 协议 35：事务提交成功后回 `TrafficAck`，且确认对应的账本已经落库。
    #[tokio::test]
    async fn traffic_report_is_acked_after_commit() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        let ack = deliver_traffic(&fixture.state, &report(3, &email, 1000, 500)).await;
        expect_traffic_ack(ack, "boot-1", 3);
        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            3000,
            "ack 必须对应已经提交的计费结果"
        );
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1
        );
    }

    /// 协议 35：落库失败/回滚时不回 ack，Agent 才能保留 pending 重试。
    #[tokio::test]
    async fn traffic_report_is_not_acked_when_the_transaction_fails() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 1.0).await;
        // 第二个 delta 用 fail-node（归因后是节点 tag），写节点账本时注入失败。
        let email = format!("{}@fail-node", fixture.user_id);
        sqlx::query(
            "CREATE TRIGGER test_fail_traffic_node
             BEFORE INSERT ON traffic_node_daily
             WHEN NEW.node_tag = 'fail-node'
             BEGIN SELECT RAISE(ABORT, 'injected traffic failure'); END",
        )
        .execute(&fixture.state.db.pool)
        .await
        .unwrap();

        let ack = deliver_traffic(&fixture.state, &report(4, &email, 1000, 500)).await;
        assert!(
            ack.is_none(),
            "事务回滚后绝不能 ack，否则 Agent 会丢掉未落库的字节"
        );
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 0);
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            0,
            "失败后不能留下已认领的 traffic_reports"
        );
    }

    /// 协议 35：重复 `(server_id, boot_id, seq)`（幂等重放）也要 ack，
    /// 否则 Agent 的 pending 永远推不动；计费仍然只算一次。
    #[tokio::test]
    async fn duplicate_traffic_report_is_acked_again() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);
        let report = report(5, &email, 1000, 500);

        expect_traffic_ack(deliver_traffic(&fixture.state, &report).await, "boot-1", 5);
        expect_traffic_ack(deliver_traffic(&fixture.state, &report).await, "boot-1", 5);

        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            3000,
            "重复上报不能重复计费"
        );
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1
        );
    }

    /// 旧 Agent（协议 34）的上报 JSON 没有任何新字段，仍然正常落库；
    /// 其它旧消息也不需要新的回执，不受协议 35 影响。
    #[tokio::test]
    async fn protocol_34_agent_messages_still_work_without_new_fields() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 1.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        // 与协议 34 完全一致的流量 JSON（没有 ack 相关字段）。
        let raw = format!(
            r#"{{"type":"traffic","seq":9,"boot_id":"boot-old","deltas":[{{"email":"{email}","uplink":100,"downlink":50}}]}}"#
        );
        let ack = handle_agent_message(&fixture.state, "server-1", "0.19.12", &raw).await;
        expect_traffic_ack(ack, "boot-old", 9);
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 150);

        // 旧 Agent 的其它消息保持「不需要回执」的既有行为。
        let old_apply = r#"{"type":"apply_result","version":1,"ok":true}"#;
        assert!(
            handle_agent_message(&fixture.state, "server-1", "0.19.12", old_apply)
                .await
                .is_none(),
            "非流量消息不应凭空产生新回执"
        );
    }

    /// 历史节点 tag 里可能含 `@`：email 必须按**第一个** `@` 拆分，用户归因、
    /// 套餐扣费与节点维度账本都不能因为 tag 里的第二个 `@` 而错位。
    #[tokio::test]
    async fn legacy_tag_with_at_is_attributed_by_the_first_at() {
        let fixture = fixture().await;
        let package = add_package(&fixture.state, &fixture.user_id, None, "both", 1.0).await;
        let email = format!("{}@legacy@node", fixture.user_id);

        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();

        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            1500,
            "用户必须按第一个 @ 正确归因"
        );
        assert_eq!(
            repo::user_packages::find_view_by_id(&fixture.state.db.pool, &package.id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes,
            1500,
            "套餐实例必须正常扣费"
        );

        let day = time::business_date(time::now());
        let node_daily = repo::traffic::find_node_daily(
            &fixture.state.db.pool,
            &day,
            "server-1",
            "legacy@node",
            &fixture.user_id,
        )
        .await
        .unwrap()
        .expect("节点维度账本应保留完整 tag");
        assert_eq!(
            (node_daily.uplink, node_daily.downlink, node_daily.weighted),
            (1000, 500, 1500)
        );
        assert!(
            repo::traffic::find_node_daily(
                &fixture.state.db.pool,
                &day,
                "server-1",
                "node",
                &fixture.user_id,
            )
            .await
            .unwrap()
            .is_none(),
            "不能把 tag 的最后一个 @ 之后当成节点"
        );
    }

    /// 过期卡（含 `expires_at == now` 的边界）不参与扣费：
    /// 用户同时持有「过期卡 + 有效卡」时，倍率与瀑布分配都只走有效卡。
    #[tokio::test]
    async fn expired_packages_are_not_charged_when_a_valid_card_exists() {
        let fixture = fixture().await;
        let now = time::now();
        // 第一张已过期（倍率 1.0），第二张恰好在本秒到期（倍率 3.0），
        // 第三张有效（倍率 2.0）。旧实现会把前两张也算进 billing_terms / waterfall。
        let expired = add_package_until(
            &fixture.state,
            &fixture.user_id,
            Some(10_000),
            "both",
            1.0,
            Some(now - 1),
        )
        .await;
        let boundary = add_package_until(
            &fixture.state,
            &fixture.user_id,
            Some(10_000),
            "both",
            3.0,
            Some(now),
        )
        .await;
        // 有效卡额度故意小于本次流量：用尽后的部分不能溢出到过期卡。
        let valid = add_package_until(
            &fixture.state,
            &fixture.user_id,
            Some(1000),
            "both",
            2.0,
            Some(now + 3600),
        )
        .await;
        let email = format!("{}@hk-1", fixture.user_id);

        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();

        let used_of = |id: String| {
            let pool = fixture.state.db.pool.clone();
            async move {
                repo::user_packages::find_view_by_id(&pool, &id)
                    .await
                    .unwrap()
                    .unwrap()
                    .used_bytes
            }
        };
        assert_eq!(used_of(expired.id).await, 0, "过期卡不能再被扣费");
        assert_eq!(used_of(boundary.id).await, 0, "expires_at == now 已过期");
        assert_eq!(
            used_of(valid.id).await,
            1000,
            "只扣有效卡：用尽后不溢出到过期卡"
        );
        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            3000,
            "用户总量按有效卡的 2 倍计入，不是过期卡的 1 倍"
        );
    }

    #[tokio::test]
    async fn duplicate_report_is_dropped() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();
        // 同 seq 重放，即使金额更大也不能翻倍。
        record_traffic(
            &fixture.state,
            "server-1",
            &report(1, &email, 999_999, 999_999),
        )
        .await
        .unwrap();

        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 3000);
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1
        );

        // 换 seq 才是真的新增。
        record_traffic(&fixture.state, "server-1", &report(2, &email, 2000, 1000))
            .await
            .unwrap();
        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            9000,
            "第二轮 (2000+1000)×2.0 累加"
        );
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            2
        );
    }

    /// 中途失败必须整体回滚：去重记录、日账本、用户/实例用量都不能留下半成品；
    /// 失败后同一个 seq 重试要能重新应用，而不是被当成重复丢弃。
    #[tokio::test]
    async fn failed_report_rolls_back_and_retry_applies_once() {
        let fixture = fixture().await;
        let package = add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);
        let failing_email = format!("{}@fail-node", fixture.user_id);

        // 让第二条 delta 在写节点账本时失败（此时第一条已经写过日账本/用户/实例）。
        sqlx::query(
            "CREATE TRIGGER test_fail_traffic_node
             BEFORE INSERT ON traffic_node_daily
             WHEN NEW.node_tag = 'fail-node'
             BEGIN SELECT RAISE(ABORT, 'injected traffic failure'); END",
        )
        .execute(&fixture.state.db.pool)
        .await
        .unwrap();

        let report = TrafficReport {
            seq: 7,
            boot_id: "boot-1".into(),
            deltas: vec![
                TrafficDelta {
                    email: email.clone(),
                    uplink: 1000,
                    downlink: 500,
                },
                TrafficDelta {
                    email: failing_email,
                    uplink: 200,
                    downlink: 100,
                },
            ],
        };
        let error = record_traffic(&fixture.state, "server-1", &report)
            .await
            .expect_err("第二条 delta 写节点账本应失败");
        assert!(error.to_string().contains("injected"), "{error}");

        // 整个事务回滚：没有去重占位、没有日账本、没有用户/实例扣费。
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            0,
            "失败后不能留下已认领的 traffic_reports"
        );
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 0);
        assert_eq!(
            repo::user_packages::find_view_by_id(&fixture.state.db.pool, &package.id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes,
            0
        );
        let day = time::business_date(time::now());
        assert!(
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", &fixture.user_id)
                .await
                .unwrap()
                .is_none(),
            "失败后不能用回滚前的半成品冒充已记账"
        );
        assert!(repo::traffic::find_node_daily(
            &fixture.state.db.pool,
            &day,
            "server-1",
            "hk-1",
            &fixture.user_id
        )
        .await
        .unwrap()
        .is_none());

        // 故障恢复后重试同一个 seq：应重新应用，而不是被去重表挡住。
        sqlx::query("DROP TRIGGER test_fail_traffic_node")
            .execute(&fixture.state.db.pool)
            .await
            .unwrap();
        record_traffic(&fixture.state, "server-1", &report)
            .await
            .unwrap();

        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            3600,
            "(1000+500+200+100)×2.0"
        );
        assert_eq!(
            repo::user_packages::find_view_by_id(&fixture.state.db.pool, &package.id)
                .await
                .unwrap()
                .unwrap()
                .used_bytes,
            3600
        );
        let daily =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", &fixture.user_id)
                .await
                .unwrap()
                .expect("重试成功后应有日账本");
        assert_eq!(
            (daily.uplink, daily.downlink, daily.weighted),
            (1200, 600, 3600)
        );
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1
        );

        // 成功提交后再重放：仍然只算一次。
        record_traffic(&fixture.state, "server-1", &report)
            .await
            .unwrap();
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 3600);
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1
        );
    }

    /// 两个连接同时收到同一个 `(server_id, boot_id, seq)`：只有一个能提交。
    #[tokio::test]
    async fn concurrent_same_seq_is_applied_only_once() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "both", 2.0).await;
        let email = format!("{}@hk-1", fixture.user_id);
        let report = report(9, &email, 1000, 500);

        let first_state = fixture.state.clone();
        let second_state = fixture.state.clone();
        let first_report = report.clone();
        let second_report = report.clone();
        let (first, second) = tokio::join!(
            record_traffic(&first_state, "server-1", &first_report),
            record_traffic(&second_state, "server-1", &second_report),
        );
        first.unwrap();
        second.unwrap();

        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 3000);
        assert_eq!(
            repo::traffic::count_reports(&fixture.state.db.pool, "server-1")
                .await
                .unwrap(),
            1,
            "并发同一 seq 只能认领一次"
        );
    }

    #[tokio::test]
    async fn direction_is_respected() {
        let fixture = fixture().await;
        add_package(&fixture.state, &fixture.user_id, None, "upload", 1.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        record_traffic(&fixture.state, "server-1", &report(1, &email, 1000, 500))
            .await
            .unwrap();

        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            1000,
            "upload 方向只算上行"
        );
        let day = time::business_date(time::now());
        let daily =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", &fixture.user_id)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            (daily.uplink, daily.downlink, daily.weighted),
            (1000, 500, 1000)
        );
    }

    #[tokio::test]
    async fn waterfall_fills_first_instance_then_spills_over() {
        let fixture = fixture().await;
        let first = add_package(&fixture.state, &fixture.user_id, Some(1000), "both", 2.0).await;
        let second = add_package(&fixture.state, &fixture.user_id, Some(10_000), "both", 3.0).await;
        let email = format!("{}@hk-1", fixture.user_id);

        // (300+200)×2.0 = 1000 加权 → 第一张刚好填满。
        record_traffic(&fixture.state, "server-1", &report(1, &email, 300, 200))
            .await
            .unwrap();
        let first_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &first.id)
            .await
            .unwrap()
            .unwrap();
        let second_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &second.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_after.used_bytes, 1000);
        assert_eq!(second_after.used_bytes, 0);

        // 第二张还有容量 → 换用第二张的 3.0 倍率算权重（500×3=1500），填进第二张。
        record_traffic(&fixture.state, "server-1", &report(2, &email, 500, 0))
            .await
            .unwrap();
        let first_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &first.id)
            .await
            .unwrap()
            .unwrap();
        let second_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &second.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_after.used_bytes, 1000, "第一张已满，不再加");
        assert_eq!(second_after.used_bytes, 1500, "第二轮按第二张倍率计费");
        assert_eq!(
            used_bytes(&fixture.state, &fixture.user_id).await,
            2500,
            "1000 + 1500"
        );
    }

    /// C5：同一份上报跨过两张卡的额度边界时，每张卡按自己的倍率/方向拆分，
    /// 不能把第一张卡的倍率套到下一张卡整份流量上。
    #[tokio::test]
    async fn waterfall_boundary_splits_by_each_cards_own_ratio() {
        let fixture = fixture().await;
        let first = add_package(&fixture.state, &fixture.user_id, Some(1000), "both", 2.0).await;
        let second = add_package(&fixture.state, &fixture.user_id, Some(10_000), "both", 3.0).await;
        repo::user_packages::set_used_bytes(&fixture.state.db.pool, &first.id, 500)
            .await
            .unwrap();
        let email = format!("{}@hk-1", fixture.user_id);

        // 第一张只剩 500 加权额度（250 原始字节）；余下 250 原始字节按第二张的 3 倍计。
        record_traffic(&fixture.state, "server-1", &report(1, &email, 300, 200))
            .await
            .unwrap();
        let first_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &first.id)
            .await
            .unwrap()
            .unwrap();
        let second_after = repo::user_packages::find_view_by_id(&fixture.state.db.pool, &second.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_after.used_bytes, 1000, "第一张按自己的 2 倍扣满");
        assert_eq!(
            second_after.used_bytes, 750,
            "第二张按自己的 3 倍扣 250 原始字节"
        );
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 1250);
    }

    #[tokio::test]
    async fn unattributed_email_is_recorded_under_raw_subject() {
        let fixture = fixture().await;
        let day = time::business_date(time::now());

        // 切不出 user：没有 @。
        record_traffic(
            &fixture.state,
            "server-1",
            &report(1, "not-an-email", 100, 50),
        )
        .await
        .unwrap();
        // 切得出但用户不存在。
        record_traffic(
            &fixture.state,
            "server-1",
            &report(2, "ghost@hk-1", 200, 100),
        )
        .await
        .unwrap();

        let first =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", "not-an-email")
                .await
                .unwrap()
                .expect("原始的不可解析 email 也要记账");
        assert_eq!(
            (first.uplink, first.downlink, first.weighted),
            (100, 50, 150)
        );

        let second =
            repo::traffic::find_daily(&fixture.state.db.pool, &day, "server-1", "ghost@hk-1")
                .await
                .unwrap()
                .expect("找不到用户时 subject 用原字符串");
        assert_eq!(
            (second.uplink, second.downlink, second.weighted),
            (200, 100, 300)
        );

        // 归因失败的流量：节点维度也要落库，`user_id = ''` 表示无法归因。
        // 没有 @ 时拿不到 node_tag，写空串；有 @ 时保留后半段。
        let no_tag =
            repo::traffic::find_node_daily(&fixture.state.db.pool, &day, "server-1", "", "")
                .await
                .unwrap()
                .expect("无法解析的 email 也要留在节点维度（node_tag 为空）");
        assert_eq!(
            (no_tag.uplink, no_tag.downlink, no_tag.weighted),
            (100, 50, 150)
        );
        let ghost =
            repo::traffic::find_node_daily(&fixture.state.db.pool, &day, "server-1", "hk-1", "")
                .await
                .unwrap()
                .expect("用户不存在时 node_tag 仍要保留");
        assert_eq!(
            (ghost.uplink, ghost.downlink, ghost.weighted),
            (200, 100, 300)
        );

        // 不存在的用户不能被凭空创建，也没有用户用量可加。
        assert!(
            repo::users::find_by_username(&fixture.state.db.pool, "ghost")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(used_bytes(&fixture.state, &fixture.user_id).await, 0);
    }

    /// 心跳里的 `realm_available` 必须落库；旧 Agent 的 JSON 没有该字段时
    /// 必须写 NULL（未知），不能默认成 false。
    #[tokio::test]
    async fn heartbeat_realm_availability_is_persisted() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();

        let send = |seq: u64, realm_available: Option<bool>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": seq,
                "agent_version": "0.8.0",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            // None 模拟旧 Agent：字段整个缺失，而不是显式 null。
            if let Some(value) = realm_available {
                heartbeat["realm_available"] = serde_json::json!(value);
            }
            let text = heartbeat.to_string();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.8.0", &text).await;
            }
        };

        send(1, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_available, None, "旧 Agent 未上报时必须是 NULL");

        send(2, Some(true)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_available, Some(true));

        send(3, Some(false)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_available, Some(false));
    }

    /// 心跳里的 `realm_transport` 必须落库：NULL = 未知（按不支持处理），
    /// 1/0 = 明确支持/不支持。主控的下发能力门禁读的就是这一列。
    #[tokio::test]
    async fn heartbeat_realm_transport_is_persisted() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();

        let send = |seq: u64, realm_transport: Option<bool>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": seq,
                "agent_version": "0.8.0",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            // None 模拟旧 Agent：字段整个缺失，不能写成 false。
            if let Some(value) = realm_transport {
                heartbeat["realm_transport"] = serde_json::json!(value);
            }
            let text = heartbeat.to_string();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.8.0", &text).await;
            }
        };

        send(1, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_transport, None, "旧 Agent 未上报时必须是 NULL");

        send(2, Some(true)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_transport, Some(true));

        send(3, Some(false)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.realm_transport, Some(false));

        // 旧 Agent 重连后上报缺失字段：必须清回 NULL，不能沿用上一轮的 true。
        send(4, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            row.realm_transport, None,
            "旧 Agent 重连必须把旧能力清成未知，能力门禁才会挡住 TLS"
        );
    }

    /// 心跳里的 `nftables_available` 必须落库：旧 Agent 缺失为 NULL，明确值原样保存。
    #[tokio::test]
    async fn heartbeat_nftables_available_is_persisted() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();

        let send = |seq: u64, nftables_available: Option<bool>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": seq,
                "agent_version": "0.8.0",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            if let Some(value) = nftables_available {
                heartbeat["nftables_available"] = serde_json::json!(value);
            }
            let text = heartbeat.to_string();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.8.0", &text).await;
            }
        };

        send(1, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.nftables_available, None, "旧 Agent 未上报时必须是 NULL");

        send(2, Some(true)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.nftables_available, Some(true));

        send(3, Some(false)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.nftables_available, Some(false));

        send(4, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            row.nftables_available, None,
            "旧 Agent 重连必须把能力清成未知，写路径才会拒绝 nftables"
        );
    }

    /// 心跳里的 `tunnel_available` 必须落库：旧 Agent 缺失为 NULL，
    /// 明确 true/false 原样保存。保存 tunnel 链的门禁读的就是这一列。
    #[tokio::test]
    async fn heartbeat_tunnel_available_is_persisted() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-tunnel", "1.2.3.4", "external")
                .await
                .unwrap();

        let send = |seq: u64, tunnel_available: Option<bool>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": seq,
                "agent_version": "0.8.0",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            if let Some(value) = tunnel_available {
                heartbeat["tunnel_available"] = serde_json::json!(value);
            }
            let text = heartbeat.to_string();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.8.0", &text).await;
            }
        };

        send(1, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.tunnel_available, None, "旧 Agent 未上报时必须是 NULL");

        send(2, Some(true)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.tunnel_available, Some(true));

        send(3, Some(false)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.tunnel_available, Some(false));

        send(4, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            row.tunnel_available, None,
            "旧 Agent 重连必须把能力清成未知，写路径才会拒绝 tunnel"
        );
    }

    /// 心跳里的网卡累计计数 → 当前速率；HTTP 列表必须给出 null 或真实数值。
    #[tokio::test]
    async fn heartbeat_net_counters_become_rate_and_stay_null_without_data() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-net", "1.2.3.4", "external")
                .await
                .unwrap();

        let send = |seq: u64, rx: Option<u64>, tx: Option<u64>, at: Option<i64>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": seq,
                "agent_version": "0.13.2",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            if let Some(rx) = rx {
                heartbeat["net_rx_bytes"] = serde_json::json!(rx);
            }
            if let Some(tx) = tx {
                heartbeat["net_tx_bytes"] = serde_json::json!(tx);
            }
            if let Some(at) = at {
                heartbeat["net_at"] = serde_json::json!(at);
            }
            let text = heartbeat.to_string();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.13.2", &text).await;
            }
        };

        // 旧 Agent：没有三个字段 → 列表必须是 null（前端显示 —，不是 0）。
        send(1, None, None, None).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.net_rx_bps, None);
        assert_eq!(row.net_tx_bps, None);

        // 首次上报：只建立基线。
        send(2, Some(1_000), Some(2_000), Some(1_000)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.net_rx_bps, None, "第一次心跳没有基线");

        // 60 秒后：+12.3 MB / +1.2 MB → 205000 / 20000 B/s。
        send(
            3,
            Some(1_000 + 12_300_000),
            Some(2_000 + 1_200_000),
            Some(1_060),
        )
        .await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert!((row.net_rx_bps.unwrap() - 205_000.0).abs() < 1e-6);
        assert!((row.net_tx_bps.unwrap() - 20_000.0).abs() < 1e-6);

        // 时间差 0：丢弃，不能除零。
        send(
            4,
            Some(1_000 + 12_400_000),
            Some(2_000 + 1_200_000),
            Some(1_060),
        )
        .await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.net_rx_bps, None, "时间差为 0 必须清空而不是除零");

        // 计数回绕：丢弃该次差值，不能写负数 / 异常峰值。
        send(5, Some(500), Some(400), Some(1_120)).await;
        let row = repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.net_rx_bps, None);
        assert_eq!(row.net_tx_bps, None);
    }

    /// 心跳里的 forwards 必须落到 forward_status，并整体覆盖上一轮；
    /// 空心跳 = Agent 已没有转发，旧状态要被清掉。
    #[tokio::test]
    async fn heartbeat_forward_status_is_persisted_and_replaced() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();
        let forward = repo::forwards::create(
            &fixture.state.db.pool,
            &server.id,
            repo::forwards::NewForward {
                name: "香港中转".into(),
                listen_port: 8443,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();

        let heartbeat =
            |seq: u64, forwards: Vec<pierwave_proto::ForwardStatus>| pierwave_proto::Heartbeat {
                seq,
                protocol_version: pierwave_proto::PROTOCOL_VERSION,
                agent_version: "0.5.7".into(),
                arch: "x86_64".into(),
                os_name: None,
                os_version: None,
                virt: None,
                realm_available: None,
                realm_transport: None,
                nftables_available: None,
                tunnel_available: None,
                forwards,
                latency_ms: None,
                interfaces: Vec::new(),
                interfaces_reported: false,
                net_rx_bytes: None,
                net_tx_bytes: None,
                net_at: None,
                cpu_percent: None,
                conn_count: None,
                process_count: None,
                uptime_secs: 1,
                load1: 0.0,
                mem_used: 0,
                mem_total: 0,
                disk_used: 0,
                disk_total: 0,
                xray_running: true,
                nginx_running: true,
            };
        let send = |seq: u64, forwards: Vec<pierwave_proto::ForwardStatus>| {
            let message = AgentMessage::Heartbeat(heartbeat(seq, forwards));
            let text = serde_json::to_string(&message).unwrap();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.5.7", &text).await;
            }
        };

        send(
            1,
            vec![pierwave_proto::ForwardStatus {
                id: forward.id.clone(),
                listening: true,
                error: String::new(),
                target_ok: Some(true),
                target_error: Some("cert_expired".into()),
                targets: vec![
                    pierwave_proto::TargetProbe {
                        server_id: "srv-next".into(),
                        ok: true,
                        latency_ms: Some(17),
                        active: Some(true),
                    },
                    pierwave_proto::TargetProbe {
                        server_id: "srv-down".into(),
                        ok: false,
                        latency_ms: None,
                        active: None,
                    },
                ],
                traffic_in: Some(4096),
                traffic_out: Some(8192),
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await;
        // 心跳里的协议版本必须落库，仅 UDP 门禁才能拿到真实能力。
        assert_eq!(
            repo::servers::find_by_id(&fixture.state.db.pool, &server.id)
                .await
                .unwrap()
                .protocol_version,
            Some(pierwave_proto::PROTOCOL_VERSION as i64)
        );
        let views = repo::forwards::list_with_status(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1);
        let runtime = views[0].runtime.as_ref().expect("第一轮心跳应有状态");
        assert!(runtime.listening);
        assert_eq!(runtime.error, "");
        assert_eq!(
            runtime.target_ok,
            Some(true),
            "target_ok 必须落入 forward_status"
        );
        assert_eq!(
            runtime.target_error.as_deref(),
            Some("cert_expired"),
            "target_error 必须原样落入 forward_status（不做翻译）"
        );
        assert!(!runtime.degraded);

        // 逐目标 RTT 必须原样落库，供 /api/v1/chains 计算跳间延迟。
        let rows = repo::forwards::list_status_by_server(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        let raw = rows[0].targets_json.as_deref().expect("targets 必须落库");
        let probes: Vec<pierwave_proto::TargetProbe> = serde_json::from_str(raw).unwrap();
        assert_eq!(probes.len(), 2);
        assert_eq!(probes[0].server_id, "srv-next");
        assert_eq!(probes[0].latency_ms, Some(17));
        assert!(!probes[1].ok);
        assert_eq!(probes[1].latency_ms, None, "失败目标不能写成 0ms");
        // 协议 30：active 原样落库；None 不写键（旧 Agent 的 JSON 逐字节不变）。
        assert_eq!(probes[0].active, Some(true));
        assert_eq!(probes[1].active, None);
        assert!(
            raw.contains("\"active\":true"),
            "带 active 的目标必须写进 JSON：{raw}"
        );
        assert!(
            !raw.contains("\"active\":null"),
            "None 不能输出 active 键：{raw}"
        );

        // 流量原样落库；None 保持 NULL（realm / 旧 Agent），不能变成 0。
        assert_eq!(rows[0].traffic_in, Some(4096));
        assert_eq!(rows[0].traffic_out, Some(8192));

        // 只有成功探测写延迟样本；失败目标不能留下 0ms 的脏点。
        let samples = repo::latency::list_for_forwards(
            &fixture.state.db.pool,
            std::slice::from_ref(&forward.id),
            0,
        )
        .await
        .unwrap();
        assert_eq!(samples.len(), 1, "一次心跳每个成功目标一条样本");
        assert_eq!(samples[0].target_server_id, "srv-next");
        assert_eq!(samples[0].latency_ms, 17);

        send(
            2,
            vec![pierwave_proto::ForwardStatus {
                id: forward.id.clone(),
                listening: false,
                error: "端口已被占用".into(),
                target_ok: Some(false),
                target_error: None,
                targets: Vec::new(),
                traffic_in: None,
                traffic_out: None,
                probe_attempts: None,
                probe_failures: None,
            }],
        )
        .await;
        let views = repo::forwards::list_with_status(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        let rows = repo::forwards::list_status_by_server(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert!(
            rows[0].targets_json.is_none(),
            "空 targets 必须落 NULL（未探测），不能保留上一轮"
        );
        let runtime = views[0].runtime.as_ref().unwrap();
        assert!(!runtime.listening);
        assert_eq!(runtime.error, "端口已被占用");
        assert_eq!(runtime.target_ok, Some(false));
        assert_eq!(
            runtime.target_error, None,
            "新一轮没有原因时必须覆盖成 NULL，不能残留上一轮"
        );
        assert!(!runtime.degraded, "只失败一次不能判降级");

        // 空心跳清掉缓存：规则还在，但运行状态未知。
        send(3, Vec::new()).await;
        let views = repo::forwards::list_with_status(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(views.len(), 1);
        assert!(views[0].runtime.is_none(), "空心跳必须清掉旧运行状态");
    }

    /// 旧 Agent 的心跳 JSON 没有 target_error：必须落 NULL（未知），
    /// 而不是空串或反序列化失败。旧 Agent 与不解密链路的规则都应保持 NULL。
    #[tokio::test]
    async fn heartbeat_without_target_error_persists_null() {
        let fixture = fixture().await;
        let (server, _) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "agent_version": "0.8.0",
            "arch": "x86_64",
            "forwards": [{
                "id": "fwd-old",
                "listening": true,
                "error": "",
                "target_ok": true,
            }],
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();

        handle_agent_message(&fixture.state, &server.id, "0.8.0", &heartbeat).await;

        let rows = repo::forwards::list_status_by_server(&fixture.state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].target_ok, Some(true));
        assert_eq!(
            rows[0].target_error, None,
            "旧心跳没有 target_error 时必须落 NULL，不能落空串"
        );
    }

    /// 链降级只在 false → true 的跃迁时告警；恢复后再次降级会再发一次。
    #[tokio::test]
    async fn chain_degradation_alerts_only_on_transition() {
        let mut fixture = fixture().await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        // 测试要验证「跃迁去重」，不能靠冷却窗口掩盖重复发送。
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();

        let (server, _token) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();
        let chain = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "relay".into(),
                target_host: "10.0.0.9".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![repo::chains::NewChainGroup {
                    name: None,
                    strategy: "round_robin".into(),
                    cert_id: None,
                    public_port: None,
                    use_internal_address: false,
                    members: vec![repo::chains::NewChainGroupMember {
                        server_id: server.id.clone(),
                        listen_port: 8443,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let forward_id = pierwave_domain::chains::legacy_forward_id(&chain.chain.id, 0);

        let send = |seq: u64, target_ok: bool| {
            let heartbeat = pierwave_proto::Heartbeat {
                seq,
                protocol_version: pierwave_proto::PROTOCOL_VERSION,
                agent_version: "0.5.7".into(),
                arch: "x86_64".into(),
                os_name: None,
                os_version: None,
                virt: None,
                realm_available: None,
                realm_transport: None,
                nftables_available: None,
                tunnel_available: None,
                forwards: vec![pierwave_proto::ForwardStatus {
                    id: forward_id.clone(),
                    listening: true,
                    error: String::new(),
                    target_ok: Some(target_ok),
                    target_error: None,
                    targets: Vec::new(),
                    traffic_in: None,
                    traffic_out: None,
                    probe_attempts: None,
                    probe_failures: None,
                }],
                latency_ms: None,
                interfaces: Vec::new(),
                interfaces_reported: false,
                net_rx_bytes: None,
                net_tx_bytes: None,
                net_at: None,
                cpu_percent: None,
                conn_count: None,
                process_count: None,
                uptime_secs: 1,
                load1: 0.0,
                mem_used: 0,
                mem_total: 0,
                disk_used: 0,
                disk_total: 0,
                xray_running: true,
                nginx_running: true,
            };
            let text = serde_json::to_string(&AgentMessage::Heartbeat(heartbeat)).unwrap();
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.5.7", &text).await;
            }
        };

        // 第一次失败：未达降级阈值，不发。
        send(1, false).await;
        transport
            .assert_no_more(0, std::time::Duration::from_millis(100))
            .await;

        // 第二次连续失败：false → true，必须发一条。
        send(2, false).await;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "chain_degraded");
        assert_eq!(sent[0].target, chain.chain.id);

        // 仍然降级：每次心跳都发就是刷屏，必须不发。
        send(3, false).await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;

        // 恢复 → 再次连续失败：这是新的跃迁，应该再发一条。
        send(4, true).await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;
        send(5, false).await;
        send(6, false).await;
        let sent = transport.wait_for(2).await;
        assert_eq!(sent[1].kind, "chain_degraded");
    }

    /// 可用率告警：最近 15 分钟探测失败率连续 N 次低于阈值才发一次，
    /// 恢复后重新武装；不新增事件类型（复用 chain_degraded）。
    #[tokio::test]
    async fn chain_availability_alert_requires_streak_and_rearms() {
        let mut fixture = fixture().await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        // 去重交给「连续 N 次 + 已告警」状态机，不靠冷却窗口。
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();

        let (server, _token) =
            repo::servers::create(&fixture.state.db.pool, "hk-1", "1.2.3.4", "external")
                .await
                .unwrap();
        let chain = repo::chains::create(
            &fixture.state.db.pool,
            repo::chains::NewChain {
                name: "relay".into(),
                target_host: "10.0.0.9".into(),
                target_port: 443,
                enabled: true,
                engine: "native".into(),
                protocol: "tcp".into(),
                transport: "none".into(),
                tunnel_security: "tls".into(),
                groups: vec![repo::chains::NewChainGroup {
                    name: None,
                    strategy: "round_robin".into(),
                    cert_id: None,
                    public_port: None,
                    use_internal_address: false,
                    members: vec![repo::chains::NewChainGroupMember {
                        server_id: server.id.clone(),
                        listen_port: 8443,
                        priority: 0,
                        weight: 1,
                    }],
                }],
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let forward_id = pierwave_domain::chains::forward_id(&chain.chain.id, 0, &server.id, 1);

        // 最近窗口 95% 可用（100 次探测 5 次失败）→ 低于默认 99%。
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            repo::now() - 60,
            &server.id,
            &forward_id,
            100,
            5,
        )
        .await
        .unwrap();

        let evaluate = || {
            let state = fixture.state.clone();
            let server_id = server.id.clone();
            async move {
                crate::routes::chains::evaluate_availability_alerts_for_server(&state, &server_id)
                    .await;
            }
        };

        // 第 1、2 次：连续次数不够，不发。
        evaluate().await;
        evaluate().await;
        transport
            .assert_no_more(0, std::time::Duration::from_millis(100))
            .await;

        // 第 3 次：触发一次 chain_degraded。
        evaluate().await;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "chain_degraded");
        assert_eq!(sent[0].target, chain.chain.id);
        assert!(
            sent[0].body.contains("可用率") && sent[0].body.contains("探测失败率近似"),
            "告警正文必须写清口径：{}",
            sent[0].body
        );

        // 仍然不健康：同一轮故障不能刷屏。
        evaluate().await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;

        // 恢复（大量成功探测把窗口拉回 99% 以上）→ 状态清零、重新武装。
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            repo::now() - 30,
            &server.id,
            &forward_id,
            5_000,
            0,
        )
        .await
        .unwrap();
        evaluate().await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;
        // 迟滞恢复需要连续 3 次健康观测才重新武装。
        evaluate().await;
        evaluate().await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;

        // 新的故障：窗口 6100 次 105 次失败（98.3%）→ 再连续 3 次后重新告警。
        repo::chain_probe::record_sample(
            &fixture.state.db.pool,
            repo::now() - 20,
            &server.id,
            &forward_id,
            1_000,
            100,
        )
        .await
        .unwrap();
        evaluate().await;
        evaluate().await;
        transport
            .assert_no_more(1, std::time::Duration::from_millis(100))
            .await;
        evaluate().await;
        let sent = transport.wait_for(2).await;
        assert_eq!(sent[1].kind, "chain_degraded");
    }
}

/// 断流（enforcement）集成测试：流量上报 → 跨边界 → 去抖 apply → 配置里没有该用户。
#[cfg(test)]
mod enforcement_tests {
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::json;
    use tokio::sync::broadcast;

    use pierwave_domain::models::{Patch, Server};
    use pierwave_domain::repo;
    use pierwave_domain::Db;
    use pierwave_proto::{MasterMessage, TrafficDelta, TrafficReport};

    use super::*;
    use crate::alerts::{Alerts, RecordingTransport};

    struct Fixture {
        state: AppState,
        server: Server,
        node_tag: String,
    }

    async fn fixture(window: Duration) -> Fixture {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let node = repo::nodes::create(
            &db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("vless-1".into()),
                name: "香港-1".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": [], "decryption": "none"},
                    "stream": {"network": "tcp", "security": "none"}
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
        Fixture {
            state: AppState::new(db, "web/dist").with_enforcement(true, window),
            server,
            node_tag: node.tag,
        }
    }

    async fn add_user(state: &AppState, username: &str) -> String {
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id
    }

    /// 建一张卡；返回实例 id。
    async fn add_package(
        state: &AppState,
        user_id: &str,
        quota_bytes: Option<i64>,
        expires_at: Option<i64>,
    ) -> String {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "测试卡".into(),
                quota_bytes,
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,

                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            user_id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day: None,
            },
            &package,
        )
        .await
        .unwrap()
        .id
    }

    fn traffic(seq: u64, email: &str, bytes: u64) -> TrafficReport {
        TrafficReport {
            seq,
            boot_id: "boot-1".into(),
            deltas: vec![TrafficDelta {
                email: email.into(),
                uplink: bytes,
                downlink: 0,
            }],
        }
    }

    async fn init_desired(fixture: &Fixture) {
        let outcome =
            crate::routes::desired::apply(&fixture.state, &fixture.server, "http://127.0.0.1:8787")
                .await
                .unwrap();
        assert_eq!(outcome.version, 1, "初始 apply 应为 v1");
        assert_eq!(outcome.delivered, 0, "测试里没有在线 Agent");
    }

    async fn next_desired(receiver: &mut broadcast::Receiver<MasterMessage>) -> MasterMessage {
        tokio::time::timeout(Duration::from_secs(3), receiver.recv())
            .await
            .expect("断流 apply 应在 3s 内下发")
            .expect("hub 不应关闭")
    }

    /// 事件是在广播之后落库的，测试里给一点收敛时间（生产无影响）。
    async fn wait_event_count(state: &AppState, expected: i64) {
        for _ in 0..200 {
            let count = repo::enforcement::count_events(&state.db.pool)
                .await
                .unwrap();
            if count == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let count = repo::enforcement::count_events(&state.db.pool)
            .await
            .unwrap();
        panic!("等待断流事件超时：期望 {expected} 条，实际 {count} 条");
    }

    /// pending 事件在 Desired 广播之后才落库，等它出现再断言。
    async fn wait_pending_count(state: &AppState, expected: i64) {
        for _ in 0..200 {
            let count = repo::enforcement::count_pending_events(&state.db.pool)
                .await
                .unwrap();
            if count == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let count = repo::enforcement::count_pending_events(&state.db.pool)
            .await
            .unwrap();
        panic!("等待 pending 事件超时：期望 {expected} 条，实际 {count} 条");
    }

    /// 模拟 Agent 收到期望态并回报匹配版本的 ApplyResult ok。
    ///
    /// 断流事件在成功确认前是 pending，不会出现在 list_events 里。
    async fn ack_applied(state: &AppState, server_id: &str, version: i64) {
        let raw = serde_json::json!({
            "type": "apply_result",
            "version": version,
            "ok": true,
            "error": null,
        })
        .to_string();
        handle_agent_message(state, server_id, "0.9.5", &raw).await;
    }

    async fn assert_no_more_desired(
        receiver: &mut broadcast::Receiver<MasterMessage>,
        wait: Duration,
    ) {
        tokio::time::sleep(wait).await;
        match receiver.try_recv() {
            Err(broadcast::error::TryRecvError::Empty) => {}
            Ok(_) => panic!("不应再产生 apply"),
            Err(error) => panic!("意外的 hub 状态：{error}"),
        }
    }

    fn clients_of(desired: &pierwave_proto::DesiredState) -> Vec<serde_json::Value> {
        desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    fn has_client(desired: &pierwave_proto::DesiredState, user_id: &str, node_tag: &str) -> bool {
        let email = format!("{user_id}@{node_tag}");
        clients_of(desired)
            .iter()
            .any(|client| client["email"] == email)
    }

    #[tokio::test]
    async fn exhausting_quota_triggers_one_apply_without_the_client() {
        let mut fixture = fixture(Duration::from_millis(80)).await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = &desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "跨边界后应 apply 一次并 bump 版本");
        assert!(
            !has_client(desired, &user_id, &fixture.node_tag),
            "超额用户的 client 必须从下发配置里消失"
        );
        // 版本再确认一次：worker 只 apply 了一次。
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(250)).await;

        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 2);

        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events.len(), 1, "只应写一条断流事件");
        assert_eq!(events[0].kind, "removed");
        assert_eq!(events[0].user_id, user_id);
        assert_eq!(events[0].reason, "exhausted");
        assert_eq!(events[0].server_id, fixture.server.id);
        assert!(
            events[0].message.contains("额度用尽"),
            "{}",
            events[0].message
        );
        assert!(
            events[0].message.contains("已从服务器 hk-1 的配置中移除"),
            "{}",
            events[0].message
        );

        // 移除用户时同步发 UserExhausted 告警（投递在独立任务里）。
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "user_exhausted");
        assert_eq!(sent[0].target, user_id);

        // 已经不可用之后再上报：不得重复触发 apply / 事件。
        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(2, &format!("{user_id}@{}", fixture.node_tag), 500),
        )
        .await
        .unwrap();
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(250)).await;
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1,
            "同一用户只应移除一次"
        );
    }

    /// 断流去抖窗口内发生普通发布（管理员创建转发）也会推进快照；断流
    /// worker 随后看到指纹相等会跳过 apply。事件必须已经在普通发布的那次
    /// publish 中按旧快照 → 新状态写出，否则会永久丢失。
    #[tokio::test]
    async fn ordinary_publish_inside_debounce_still_records_removed_event() {
        let fixture = fixture(Duration::from_millis(300)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        // 让候选进入 worker 去抖窗口，然后在窗口内做一次普通发布。
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _forward = repo::forwards::create(
            &fixture.state.db.pool,
            &fixture.server.id,
            repo::forwards::NewForward {
                name: "window-forward".into(),
                listen_port: 8444,
                target_host: "10.0.0.8".into(),
                target_port: 443,
                enabled: true,
                count_traffic: false,
                engine: "native".into(),
                protocol: "tcp".into(),
                proxy_protocol: false,
            },
        )
        .await
        .unwrap();
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        let outcome =
            crate::routes::desired::apply(&fixture.state, &server, "http://127.0.0.1:8787")
                .await
                .unwrap();
        assert_eq!(outcome.version, 2, "普通发布应先 push 版本 2");
        wait_pending_count(&fixture.state, 1).await;

        // 窗口到期后 worker 比对指纹相等，应跳过 apply（版本不再增加），但
        // 事件也不能因此丢失。
        tokio::time::sleep(Duration::from_millis(450)).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(
            server.config_version, 2,
            "普通发布后 worker 应跳过重复 apply"
        );
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1,
            "普通发布的差集事件必须保留"
        );
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "removed");
        assert_eq!(events[0].user_id, user_id);
    }

    #[tokio::test]
    async fn three_crossings_on_one_server_coalesce_into_one_apply() {
        let fixture = fixture(Duration::from_millis(300)).await;
        let mut users = Vec::new();
        for name in ["alice", "bob", "carol"] {
            let user_id = add_user(&fixture.state, name).await;
            add_package(&fixture.state, &user_id, Some(1000), None).await;
            users.push(user_id);
        }
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        for (index, user_id) in users.iter().enumerate() {
            record_traffic(
                &fixture.state,
                &fixture.server.id,
                &traffic(
                    index as u64 + 1,
                    &format!("{user_id}@{}", fixture.node_tag),
                    2000,
                ),
            )
            .await
            .unwrap();
        }

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2, "三次触发应合并成一次 apply");
        let clients = desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(clients.is_empty(), "三个用户都应被移除：{clients:?}");

        // 窗口过后也不能补跑：批次已经合并并消费掉了。
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(600)).await;
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 3).await;
    }

    #[tokio::test]
    async fn normal_report_does_not_trigger_any_apply() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1_000_000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 1000),
        )
        .await
        .unwrap();

        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(250)).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 1, "未超额不得 bump 版本");
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn reconciliation_removes_expired_user_and_stays_idempotent() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        let instance_id = add_package(
            &fixture.state,
            &user_id,
            Some(10_000),
            Some(pierwave_domain::time::now() + 3600),
        )
        .await;
        // 先让用户进入下发配置。
        init_desired(&fixture).await;

        // 时间流逝 → 到期。没有流量上报能触发它，只能靠 5 分钟对账。
        repo::user_packages::update(
            &fixture.state.db.pool,
            &instance_id,
            repo::user_packages::UpdateUserPackage {
                expires_at: Patch::Value(pierwave_domain::time::now() - 1),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        let users = crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_eq!(users, 1, "应扫出这个过期用户");

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        let clients = desired.xray["inbounds"][0]["settings"]["clients"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(clients.is_empty(), "过期用户应被移除：{clients:?}");

        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "removed");
        assert_eq!(events[0].reason, "expired");
        assert!(
            events[0].message.contains("套餐已到期"),
            "{}",
            events[0].message
        );

        // 再对账一轮：用户仍然不可用，但期望态没变 → 不 bump、不重复写事件。
        let users = crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_eq!(users, 1);
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(300)).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 2, "期望态没变时不得空转 bump");
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1,
            "不得重复写事件"
        );
    }

    #[tokio::test]
    async fn restoring_quota_re_adds_client_and_writes_restored_event() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        let instance_id = add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        // 1) 跑满额度 → 自动移除（v2）。
        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        assert!(
            !has_client(&desired, &user_id, &fixture.node_tag),
            "跑满后 client 应消失"
        );
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;

        // 2) 管理员把 quota_override 调大 → 用户重新 eligible。
        repo::user_packages::update(
            &fixture.state.db.pool,
            &instance_id,
            repo::user_packages::UpdateUserPackage {
                quota_override: Patch::Value(10_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // 3) 对账发现「现在 eligible 但不在上次下发快照里」→ 恢复（v3）。
        let users = crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_eq!(users, 1, "对账应发现一个待恢复用户");

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 3, "恢复必须 bump config_version");
        assert!(
            has_client(&desired, &user_id, &fixture.node_tag),
            "恢复后 client 应回到下发配置里"
        );

        ack_applied(&fixture.state, &fixture.server.id, 3).await;
        wait_event_count(&fixture.state, 2).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, "restored", "最新一条应是恢复事件");
        assert_eq!(events[0].reason, "recovered");
        assert_eq!(events[0].user_id, user_id);
        assert!(
            events[0].message.contains("已加入服务器 hk-1 的配置"),
            "{}",
            events[0].message
        );
        assert_eq!(events[1].kind, "removed", "前一条仍是移除事件");

        // 4) 再跑一轮对账：期望态没变 → 不 bump、不重复写事件。
        let users = crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_eq!(users, 0, "没有新的移除/恢复");
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(300)).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 3, "幂等：不得重复 bump");
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            2,
            "幂等：不得重复写事件"
        );
    }

    async fn add_admin(state: &AppState) -> pierwave_domain::models::User {
        repo::users::create(
            &state.db.pool,
            repo::users::NewUser {
                username: "admin".into(),
                password: "password123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
    }

    async fn package_template(state: &AppState, quota_bytes: i64) -> String {
        repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "测试卡".into(),
                quota_bytes: Some(quota_bytes),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,

                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap()
        .id
    }

    async fn add_package_with_reset_day(
        state: &AppState,
        user_id: &str,
        quota_bytes: i64,
        reset_day: i64,
    ) -> String {
        let package = repo::packages::create(
            &state.db.pool,
            repo::packages::NewPackage {
                name: "重置卡".into(),
                quota_bytes: Some(quota_bytes),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,

                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        repo::user_packages::create(
            &state.db.pool,
            user_id,
            repo::user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at: None,
                reset_day: Some(reset_day),
            },
            &package,
        )
        .await
        .unwrap()
        .id
    }

    #[tokio::test]
    async fn binding_new_package_restores_without_reconcile() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        let admin = add_admin(&fixture.state).await;
        // 初始配置：用户还没有卡 → 快照 granted_users 为空。
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        let package_id = package_template(&fixture.state, 10_000).await;
        let _ = crate::routes::users::create_user_package(
            axum::extract::State(fixture.state.clone()),
            axum::http::HeaderMap::new(),
            crate::auth::CurrentUser(admin, None),
            axum::extract::Path(user_id.clone()),
            axum::Json(crate::routes::users::CreateUserPackage {
                package_id,
                expires_at: Patch::Missing,
                quota_override: None,
                reset_day: None,
            }),
        )
        .await
        .unwrap();

        // 不调用 reconcile_once：仅靠 route 里的 mark + 去抖完成恢复。
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        assert!(
            has_client(&desired, &user_id, &fixture.node_tag),
            "绑卡后 client 应通过 mark+去抖自动回到配置"
        );

        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        // 首次给会员开通套餐不是「恢复」：没有发生过 removed，不应写 restored。
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0,
            "首次开通套餐不能记为恢复事件"
        );
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn raising_quota_via_patch_restores_without_reconcile() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        let admin = add_admin(&fixture.state).await;
        let instance_id = add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        // 先跑满，让断流把 client 移除（v2）。
        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        assert!(!has_client(&desired, &user_id, &fixture.node_tag));
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;

        // 管理员改额度：route 里直接 mark，不等 5 分钟对账。
        let _ = crate::routes::users::update_user_package(
            axum::extract::State(fixture.state.clone()),
            axum::http::HeaderMap::new(),
            crate::auth::CurrentUser(admin, None),
            axum::extract::Path(instance_id),
            axum::Json(crate::routes::users::UpdateUserPackage {
                expires_at: Patch::Missing,
                quota_override: Patch::Value(10_000),
                reset_day: Patch::Missing,
                status: None,
            }),
        )
        .await
        .unwrap();

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 3);
        assert!(
            has_client(&desired, &user_id, &fixture.node_tag),
            "改额度后 client 应通过 mark+去抖自动恢复"
        );
        ack_applied(&fixture.state, &fixture.server.id, 3).await;
        wait_event_count(&fixture.state, 2).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events[0].kind, "restored");
    }

    #[tokio::test]
    async fn daily_reset_restores_without_reconcile() {
        let fixture = fixture(Duration::from_millis(50)).await;
        let user_id = add_user(&fixture.state, "alice").await;
        let (_, _, today) = pierwave_domain::time::business_ymd(pierwave_domain::time::now());
        let _instance_id =
            add_package_with_reset_day(&fixture.state, &user_id, 1000, i64::from(today)).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        // 跑满 → 移除（v2）。
        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        assert!(!has_client(&desired, &user_id, &fixture.node_tag));
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;

        // 每日重置清零：调度器这一轮会直接 mark，不等 5 分钟对账。
        let report = crate::scheduler::run_reset_round(&fixture.state)
            .await
            .unwrap();
        assert_eq!(report.instances, 1, "今天应命中这张重置卡");

        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 3);
        assert!(
            has_client(&desired, &user_id, &fixture.node_tag),
            "每日重置后 client 应通过 mark+去抖自动恢复"
        );
        ack_applied(&fixture.state, &fixture.server.id, 3).await;
        wait_event_count(&fixture.state, 2).await;
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events[0].kind, "restored");
    }

    #[tokio::test]
    async fn enforcement_event_visible_and_notified_only_after_apply_ok() {
        let mut fixture = fixture(Duration::from_millis(50)).await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_events", "user_exhausted")
            .await
            .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        repo::user_telegram::bind(&fixture.state.db.pool, &user_id, "9101", None, "zh-CN", 1)
            .await
            .unwrap();
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        assert!(!has_client(&desired, &user_id, &fixture.node_tag));

        // 已发布但未确认：完成日志/用户通知/告警都不能提前出现。
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
        wait_pending_count(&fixture.state, 1).await;
        assert!(repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap()
            .is_empty());
        assert!(
            repo::user_telegram::list_outbox(&fixture.state.db.pool, &user_id, 10)
                .await
                .unwrap()
                .is_empty()
        );
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;

        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        wait_event_count(&fixture.state, 1).await;
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
        let events = repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap();
        assert_eq!(events[0].kind, "removed");
        assert_eq!(events[0].user_id, user_id);
        let outbox = repo::user_telegram::list_outbox(&fixture.state.db.pool, &user_id, 10)
            .await
            .unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].kind, "enforcement");
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "user_exhausted");
        assert_eq!(sent[0].target, user_id);

        // 重复的 ApplyResult ok 幂等：不重复事件、通知或告警。
        ack_applied(&fixture.state, &fixture.server.id, 2).await;
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            repo::user_telegram::list_outbox(&fixture.state.db.pool, &user_id, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        transport
            .assert_no_more(1, Duration::from_millis(100))
            .await;
    }

    #[tokio::test]
    async fn failed_apply_result_keeps_event_pending_and_reconcile_retries() {
        // 测试手动触发 reconcile；把去抖窗口拉长，避免 50ms 的自动 worker
        // 在断言前抢先重发导致下一版本的 race。
        let mut fixture = fixture(Duration::from_millis(500)).await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_events", "user_exhausted")
            .await
            .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        wait_pending_count(&fixture.state, 1).await;

        // Agent 应用失败：不能产生「已移除」成功事件/告警，事件保留 pending。
        let failed = serde_json::json!({
            "type": "apply_result",
            "version": 2,
            "ok": false,
            "error": "xray apply failed",
        })
        .to_string();
        handle_agent_message(&fixture.state, &fixture.server.id, "0.9.5", &failed).await;
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1
        );
        assert!(repo::enforcement::list_events(&fixture.state.db.pool, 10)
            .await
            .unwrap()
            .is_empty());
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap();
        assert_eq!(server.apply_status.as_deref(), Some("failed"));
        transport
            .assert_no_more(0, Duration::from_millis(100))
            .await;

        // 5 分钟对账发现 pending 事件 → 强制重发同一期望态（新版本）。
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected retry desired state");
        };
        assert_eq!(desired.version, 3, "重试必须再下发一次并 bump 版本");
        assert!(!has_client(&desired, &user_id, &fixture.node_tag));
        assert_eq!(
            repo::enforcement::count_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0,
            "重试未成功前仍不能出现完成事件"
        );
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1
        );

        // 重试版本成功确认后，原 v2 的 pending 事件才生效（版本匹配且仍有效）。
        ack_applied(&fixture.state, &fixture.server.id, 3).await;
        wait_event_count(&fixture.state, 1).await;
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "user_exhausted");
    }

    /// B1：pending 断流事件的重发必须共用失败 apply 的退避闸门，不能每 5 分钟
    /// 对账就重启一次（第一次立即重发，之后等待退避；成功确认后清除状态）。
    #[tokio::test]
    async fn pending_event_retry_respects_shared_backoff_gate() {
        let mut fixture = fixture(Duration::from_millis(500)).await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_events", "user_exhausted")
            .await
            .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        wait_pending_count(&fixture.state, 1).await;

        let failed = serde_json::json!({
            "type": "apply_result",
            "version": 2,
            "ok": false,
            "error": "xray apply failed",
        })
        .to_string();
        handle_agent_message(&fixture.state, &fixture.server.id, "0.9.5", &failed).await;
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1
        );

        // 第一次对账：退避闸门为空 → 立即重发一次 v3，并记下 1 次尝试。
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected retry desired state");
        };
        assert_eq!(desired.version, 3);
        assert_eq!(
            fixture
                .state
                .failed_apply_retry
                .attempts(&fixture.server.id),
            1
        );

        // 过期版本的 ok（Agent 还在回报上一次发布）不能清掉当前版本的退避：
        // 否则反复重放旧 ACK 就能绕过次数上限 / 退避窗口。
        ack_applied(&fixture.state, &fixture.server.id, 1).await;
        assert_eq!(
            fixture
                .state
                .failed_apply_retry
                .attempts(&fixture.server.id),
            1,
            "过期版本 ApplyResult.ok 不能清当前版本的退避"
        );

        // 紧接着再次 5 分钟对账：仍在 60s 退避窗口内，不得立刻再 bump 版本。
        let after_first = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap()
            .config_version;
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(120)).await;
        let still = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server.id)
            .await
            .unwrap()
            .config_version;
        assert_eq!(still, after_first, "退避中不得继续 bump 配置版本");
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            1,
            "重发后仍未确认，事件保持 pending"
        );

        // 退避到期后允许下一次重发。
        fixture
            .state
            .failed_apply_retry
            .make_due(&fixture.server.id);
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected second retry desired state");
        };
        assert_eq!(desired.version, 4);

        // Agent 成功确认后 pending 生效，退避状态也清零。
        ack_applied(&fixture.state, &fixture.server.id, 4).await;
        wait_event_count(&fixture.state, 1).await;
        assert_eq!(
            repo::enforcement::count_pending_events(&fixture.state.db.pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            fixture
                .state
                .failed_apply_retry
                .attempts(&fixture.server.id),
            0,
            "成功 ApplyResult 必须清除共享退避"
        );
    }

    /// B1：待确认断流事件自动重发达到 6 次上限后，要给管理员可见的告警 + 审计
    /// 各一次（不能只有 debug 日志）；后续对账不再重复刷屏。
    #[tokio::test]
    async fn pending_event_retry_exhaustion_alerts_and_audits_once() {
        let mut fixture = fixture(Duration::from_millis(500)).await;
        let transport = Arc::new(RecordingTransport::default());
        fixture.state.alerts = Alerts::new(transport.clone());
        repo::settings::set(
            &fixture.state.db.pool,
            "webhook_url",
            "https://example.test/hook",
        )
        .await
        .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_events", "user_exhausted")
            .await
            .unwrap();
        repo::settings::set(&fixture.state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        let user_id = add_user(&fixture.state, "alice").await;
        add_package(&fixture.state, &user_id, Some(1000), None).await;
        init_desired(&fixture).await;

        let mut subscription = fixture.state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());

        record_traffic(
            &fixture.state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();
        let desired = next_desired(&mut subscription.receiver).await;
        let MasterMessage::Desired(desired) = desired else {
            panic!("expected desired state");
        };
        assert_eq!(desired.version, 2);
        wait_pending_count(&fixture.state, 1).await;

        let failed = serde_json::json!({
            "type": "apply_result",
            "version": 2,
            "ok": false,
            "error": "xray apply failed",
        })
        .to_string();
        handle_agent_message(&fixture.state, &fixture.server.id, "0.9.5", &failed).await;

        for expected in 1..=6u32 {
            fixture
                .state
                .failed_apply_retry
                .make_due(&fixture.server.id);
            crate::enforcement::reconcile_once(&fixture.state)
                .await
                .unwrap();
            let message = next_desired(&mut subscription.receiver).await;
            let MasterMessage::Desired(desired) = message else {
                panic!("expected retry desired state");
            };
            assert_eq!(desired.version, 2 + i64::from(expected));
            assert_eq!(
                fixture
                    .state
                    .failed_apply_retry
                    .attempts(&fixture.server.id),
                expected
            );
        }

        let sent = transport.wait_for(1).await;
        assert_eq!(sent.len(), 1, "达到上限只发一条告警：{sent:?}");
        assert_eq!(sent[0].kind, "user_exhausted");
        assert!(sent[0].title.contains("重试已达上限"), "{}", sent[0].title);
        let page = repo::audit::page(
            &fixture.state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["agent.apply_retry_exhausted".into()],
                ..Default::default()
            },
            None,
            20,
        )
        .await
        .unwrap();
        assert_eq!(
            page.items.len(),
            1,
            "达到上限要写一条审计：{:?}",
            page.items
        );

        // 后续对账仍处于 Exhausted，不再下发 / 告警 / 审计。
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(120)).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(transport.sent().len(), 1, "后续对账不能重复告警");
        let page = repo::audit::page(
            &fixture.state.db.pool,
            &repo::audit::Filter {
                action_prefixes: vec!["agent.apply_retry_exhausted".into()],
                ..Default::default()
            },
            None,
            20,
        )
        .await
        .unwrap();
        assert_eq!(page.items.len(), 1, "后续对账不能重复审计");
    }

    #[tokio::test]
    async fn enforcement_can_be_disabled() {
        let fixture = fixture(Duration::from_millis(20)).await;
        // 覆盖开关：模拟 PIERWAVE_ENFORCE=0。
        let state = fixture
            .state
            .clone()
            .with_enforcement(false, Duration::from_millis(20));
        let user_id = add_user(&state, "alice").await;
        let instance_id = add_package(&state, &user_id, Some(1000), None).await;

        let mut subscription = state.hub.subscribe(&fixture.server.id);
        let _worker = crate::enforcement::spawn_worker(state.clone());

        record_traffic(
            &state,
            &fixture.server.id,
            &traffic(1, &format!("{user_id}@{}", fixture.node_tag), 2000),
        )
        .await
        .unwrap();

        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(200)).await;
        assert_eq!(
            repo::enforcement::count_events(&state.db.pool)
                .await
                .unwrap(),
            0
        );

        // 恢复逻辑也必须一并停掉：额度调大后对账不返回用户、不 apply。
        repo::user_packages::update(
            &state.db.pool,
            &instance_id,
            repo::user_packages::UpdateUserPackage {
                quota_override: Patch::Value(10_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            crate::enforcement::reconcile_once(&state).await.unwrap(),
            0,
            "关闭时恢复对账也必须停"
        );
        assert_no_more_desired(&mut subscription.receiver, Duration::from_millis(200)).await;
    }

    /// 统计一段异步代码里 SQLx 实际执行的语句数。
    ///
    /// SQLx 在 DEBUG 级别对每条语句发 `target = "sqlx::query"` 事件，但语句
    /// 跑在 SQLite 的连接工作线程上，线程局部 subscriber 收不到。这里装一个
    /// **全局** subscriber，只记录 `db.statement`；先用一条带唯一标记的
    /// `SELECT` 找到本测试连接的工作线程，再只统计该线程上的事件。其它并行
    /// 测试的语句在别的线程上，不会污染计数。
    ///
    /// 计数期间用进程内互斥串行化；本测试的库固定单连接（`sqlite://?mode=memory`）。
    async fn count_sqlx_queries<F, Fut, T>(pool: &sqlx::SqlitePool, make: F) -> (T, usize)
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = T>,
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Mutex, OnceLock};
        use std::thread::ThreadId;

        use tracing_subscriber::layer::SubscriberExt;

        struct QueryTrace {
            active: AtomicBool,
            events: Mutex<Vec<(ThreadId, String)>>,
        }

        struct QueryLayer(Arc<QueryTrace>);

        struct StatementVisitor {
            statement: Option<String>,
        }

        impl tracing::field::Visit for StatementVisitor {
            fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                // `summary` 是 SQLx 每条语句都会带的摘要（前 4 个词）；
                // `db.statement` 在简单语句里可能是空串，不能当唯一来源。
                if field.name() == "summary" {
                    self.statement = Some(value.to_string());
                }
            }

            fn record_debug(
                &mut self,
                _field: &tracing::field::Field,
                _value: &dyn std::fmt::Debug,
            ) {
            }
        }

        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for QueryLayer {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _context: tracing_subscriber::layer::Context<'_, S>,
            ) {
                if event.metadata().target() != "sqlx::query"
                    || *event.metadata().level() != tracing::Level::DEBUG
                    || !self.0.active.load(Ordering::SeqCst)
                {
                    return;
                }
                let mut visitor = StatementVisitor { statement: None };
                event.record(&mut visitor);
                let Some(statement) = visitor.statement else {
                    return;
                };
                self.0
                    .events
                    .lock()
                    .expect("query trace poisoned")
                    .push((std::thread::current().id(), statement));
            }
        }

        static QUERY_TRACE: OnceLock<Arc<QueryTrace>> = OnceLock::new();
        static QUERY_TRACE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

        let trace = QUERY_TRACE
            .get_or_init(|| {
                let trace = Arc::new(QueryTrace {
                    active: AtomicBool::new(false),
                    events: Mutex::new(Vec::new()),
                });
                let subscriber = tracing_subscriber::registry()
                    .with(tracing_subscriber::filter::LevelFilter::DEBUG)
                    .with(QueryLayer(trace.clone()));
                tracing::subscriber::set_global_default(subscriber)
                    .expect("install global query trace subscriber");
                trace
            })
            .clone();
        let _serial = QUERY_TRACE_LOCK.lock().await;
        trace.active.store(true, Ordering::SeqCst);
        trace.events.lock().expect("query trace poisoned").clear();

        // 唯一标记只出现在本测试的 SELECT 里；它所在的线程就是本测试连接
        // 的工作线程。
        sqlx::query("SELECT 'pierwave-query-count-sentinel'")
            .execute(pool)
            .await
            .unwrap();
        // SQLx 的日志在连接工作线程上、结果返回后才 Drop，等一小段时间再读。
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let worker = {
            let events = trace.events.lock().expect("query trace poisoned");
            events
                .iter()
                .find(|(_, statement)| statement.contains("pierwave-query-count-sentinel"))
                .map(|(thread, _)| *thread)
                .expect("sentinel query must be traced")
        };
        let start = trace.events.lock().expect("query trace poisoned").len();

        let value = make().await;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        let count = {
            let events = trace.events.lock().expect("query trace poisoned");
            events[start..]
                .iter()
                .filter(|(thread, _)| *thread == worker)
                .count()
        };
        trace.active.store(false, Ordering::SeqCst);
        trace.events.lock().expect("query trace poisoned").clear();
        (value, count)
    }

    /// 造一套心跳场景：目标服务器参与 1 条链，另造 `unrelated` 条只落在别的
    /// 服务器上的链。心跳只应读「包含这台服务器」的拓扑。
    async fn seed_heartbeat_chains(unrelated: usize) -> (AppState, String) {
        // 单连接内存库：计数时一条查询只落在一个工作线程上。
        let db = Db::connect("sqlite://?mode=memory").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        let (other, _) = repo::servers::create(&state.db.pool, "jp-1", "5.6.7.8", "external")
            .await
            .unwrap();

        let chain_input = |name: String, server_id: &str, port: i64| repo::chains::NewChain {
            name,
            target_host: "1.1.1.1".into(),
            target_port: 443,
            enabled: true,
            engine: "native".into(),
            protocol: "tcp".into(),
            transport: "none".into(),
            tunnel_security: "tls".into(),
            groups: vec![repo::chains::NewChainGroup {
                name: None,
                strategy: "round_robin".into(),
                cert_id: None,
                public_port: None,
                use_internal_address: false,
                members: vec![repo::chains::NewChainGroupMember {
                    server_id: server_id.to_string(),
                    listen_port: port,
                    priority: 0,
                    weight: 1,
                }],
            }],
            proxy_protocol: false,
        };
        repo::chains::create(
            &state.db.pool,
            chain_input("target-chain".into(), &server.id, 9001),
        )
        .await
        .unwrap();
        for index in 0..unrelated {
            repo::chains::create(
                &state.db.pool,
                chain_input(format!("other-{index}"), &other.id, 9100 + index as i64),
            )
            .await
            .unwrap();
        }
        (state, server.id)
    }

    fn heartbeat_frame() -> String {
        serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 10,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
            "forwards": [],
        })
        .to_string()
    }

    /// 心跳不解析成员规则的目标：DNS 只在写路径与期望态 apply 时发生。
    #[tokio::test]
    async fn heartbeat_never_resolves_member_targets() {
        let (state, server_id) = seed_heartbeat_chains(3).await;
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        state.target_guard.set_lookup(move |_host, _port| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Err(std::io::Error::other("heartbeat must not resolve")) })
        });
        let heartbeat = heartbeat_frame();
        let (_, queries) = count_sqlx_queries(&state.db.pool, || {
            handle_agent_message(&state, &server_id, "0.1.0", &heartbeat)
        })
        .await;
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "心跳只读链拓扑与状态，不做 DNS 解析"
        );
        assert!(queries > 0);
    }

    /// 链拓扑装载固定 3 条 SQL：逐链 `assemble` 的 N+1 与心跳的
    /// `3 × (1 + 2C)` 都不许回来。
    #[tokio::test]
    async fn heartbeat_chain_topology_queries_are_constant() {
        let (state, server_id) = seed_heartbeat_chains(8).await;
        let (chains, queries) = count_sqlx_queries(&state.db.pool, || {
            repo::chains::list_for_server(&state.db.pool, &server_id)
        })
        .await;
        let chains = chains.unwrap();
        assert_eq!(chains.len(), 1, "只应读这台服务器参与的链");

        // 与全量列表过滤后的结果一致：批量装载不能改变数据。
        let all = repo::chains::list(&state.db.pool).await.unwrap();
        let expected: Vec<&str> = all
            .iter()
            .filter(|chain| {
                chain
                    .groups
                    .iter()
                    .flat_map(|group| group.members.iter())
                    .any(|member| member.server_id == server_id)
            })
            .map(|chain| chain.chain.id.as_str())
            .collect();
        assert_eq!(
            chains
                .iter()
                .map(|chain| chain.chain.id.as_str())
                .collect::<Vec<_>>(),
            expected,
            "按服务器查询与全量过滤的结果必须一致"
        );
        assert_eq!(queries, 3, "按服务器查询必须固定 3 条 SQL");

        let (all, all_queries) =
            count_sqlx_queries(&state.db.pool, || repo::chains::list(&state.db.pool)).await;
        assert_eq!(all.unwrap().len(), 9, "1 条目标链 + 8 条无关链");
        assert_eq!(all_queries, 3, "list 也不能退回逐链 N+1");
    }

    /// 同一台服务器：1 条无关链 vs 12 条无关链，整轮心跳的 SQL 数量必须一致。
    /// 这直接锁住旧的 `3 × (1 + 2C)` 退化。
    #[tokio::test]
    async fn heartbeat_query_count_does_not_scale_with_unrelated_chains() {
        let heartbeat = heartbeat_frame();
        let (state_one, server_one) = seed_heartbeat_chains(1).await;
        let (_, one) = count_sqlx_queries(&state_one.db.pool, || {
            handle_agent_message(&state_one, &server_one, "0.1.0", &heartbeat)
        })
        .await;

        let (state_many, server_many) = seed_heartbeat_chains(12).await;
        let (_, many) = count_sqlx_queries(&state_many.db.pool, || {
            handle_agent_message(&state_many, &server_many, "0.1.0", &heartbeat)
        })
        .await;

        assert_eq!(
            one, many,
            "心跳 SQL 数量不能随无关链增长（1 条链 {one} 条 SQL，12 条链 {many} 条）"
        );
    }

    /// 心跳必须把健康指标和 agent 版本落库，否则面板只能看到「在线」，
    /// 而「agent 活着但 xray 崩了」会完全不可见。
    #[tokio::test]
    async fn heartbeat_persists_health_and_version() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let health = repo::servers::HealthSnapshot {
            arch: "aarch64".into(),
            xray_running: false,
            nginx_running: true,
            load1: 1.25,
            mem_used: 512,
            mem_total: 1024,
            disk_used: 10,
            disk_total: 100,
            uptime_secs: 3600,
            latency_ms: Some(23),
            ..Default::default()
        };
        repo::servers::update_health(&state.db.pool, &server.id, "0.1.0", &health)
            .await
            .unwrap();

        let listed = repo::servers::list(&state.db.pool).await.unwrap();
        let row = &listed[0];
        assert_eq!(row.agent_version.as_deref(), Some("0.1.0"));
        assert_eq!(row.arch, "aarch64", "架构要落库，升级时据此挑产物");
        assert_eq!(row.xray_running, Some(false), "xray 挂了必须能看出来");
        assert_eq!(row.load1, Some(1.25));
        assert_eq!(row.mem_total, Some(1024));
        assert_eq!(row.uptime_secs, Some(3600));
        assert_eq!(row.latency_ms, Some(23), "探测 RTT 要随心跳落库");
        assert!(row.health_at.is_some());
        assert_eq!(row.status, "online");
    }

    /// 旧 Agent 的 JSON 没有 `latency_ms`：deserialize 必须成功，库里保持 NULL，
    /// 不能回落到 0（0 在 UI 上会被读成「极快」）。
    #[tokio::test]
    async fn heartbeat_without_latency_field_leaves_null() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 2,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.latency_ms, None, "旧 Agent 不上报时必须是 NULL");
        assert_eq!(
            row.cpu_percent, None,
            "旧 Agent 没有 cpu_percent 时必须 NULL，不能是 0"
        );
        assert_eq!(
            row.conn_count, None,
            "旧 Agent 没有 conn_count 时必须 NULL，不能是 0"
        );
        assert_eq!(
            row.process_count, None,
            "旧 Agent 没有 process_count 时必须 NULL，不能是 0"
        );
        assert_eq!(row.os_name, None, "旧 Agent 没有 os_name 时必须 NULL");
        assert_eq!(row.os_version, None, "旧 Agent 没有 os_version 时必须 NULL");
        assert_eq!(row.virt, None, "旧 Agent 没有 virt 时必须 NULL");
    }

    /// 新 Agent 心跳带 OS / 虚拟化：走同一条 message 解析路径落库。
    #[tokio::test]
    async fn heartbeat_with_os_fields_persists_values() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 2,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
            "arch": "x86_64",
            "os_name": "Debian GNU/Linux",
            "os_version": "12",
            "virt": "kvm",
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.os_name.as_deref(), Some("Debian GNU/Linux"));
        assert_eq!(row.os_version.as_deref(), Some("12"));
        assert_eq!(row.virt.as_deref(), Some("kvm"));
        assert_eq!(row.arch, "x86_64");
    }

    /// 新 Agent 的心跳带 `cpu_percent`：走同一条 message 解析路径落库；
    /// 0 是正常读数（确实空闲），与缺字段的 NULL 必须区分。
    #[tokio::test]
    async fn heartbeat_with_cpu_percent_persists_value_and_keeps_zero() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 2,
            "load1": 0.1,
            "cpu_percent": 37.5,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.cpu_percent, Some(37.5));

        // 0% 是「采样成功且完全空闲」，不能落成 NULL。
        let zero = serde_json::json!({
            "type": "heartbeat",
            "seq": 2,
            "uptime_secs": 3,
            "load1": 0.0,
            "cpu_percent": 0.0,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &zero).await;
        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.cpu_percent, Some(0.0), "0% 不能变成 NULL");
    }

    /// 协议 32 的 `conn_count` / `process_count`：走同一条 message 解析路径落库；
    /// 0 是「读取成功且确实为 0」，与缺字段的 NULL 必须区分。
    #[tokio::test]
    async fn heartbeat_with_conn_and_process_counts_persists_values_and_keeps_zero() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 2,
            "load1": 0.1,
            "conn_count": 321,
            "process_count": 654,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.conn_count, Some(321));
        assert_eq!(row.process_count, Some(654));

        // 0 是真实读数，不能落成 NULL。
        let zero = serde_json::json!({
            "type": "heartbeat",
            "seq": 2,
            "uptime_secs": 3,
            "load1": 0.0,
            "conn_count": 0,
            "process_count": 0,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &zero).await;
        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.conn_count, Some(0), "0 条连接不能变成 NULL");
        assert_eq!(row.process_count, Some(0));
    }

    /// 新 Agent 的心跳带 `latency_ms`：走同一条 message 解析路径落库。
    #[tokio::test]
    async fn heartbeat_with_latency_field_persists_value() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();

        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 2,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
            "latency_ms": 42,
        })
        .to_string();
        handle_agent_message(&state, &server.id, "0.1.0", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(row.latency_ms, Some(42));
    }

    /// Round6 P1-2：成员规则套餐复核对 owner 集合批量查询，SQL 数量不随
    /// owner 数量增长（旧实现每个 owner 各查一次 forward / chain allowance）。
    #[tokio::test]
    async fn member_rule_package_blocks_query_count_does_not_scale_with_owners() {
        async fn seed(owners: usize) -> (sqlx::SqlitePool, Vec<String>) {
            let db = Db::connect("sqlite://?mode=memory").await.unwrap();
            db.migrate().await.unwrap();
            let pool = db.pool.clone();
            let (server, _) = repo::servers::create(&pool, "owner-srv", "1.2.3.4", "external")
                .await
                .unwrap();
            let template = repo::chain_templates::create(
                &pool,
                repo::chain_templates::NewChainTemplate {
                    name: "owner-template".into(),
                    engine: "native".into(),
                    security: "tls".into(),
                    transport: "none".into(),
                    protocol: "tcp".into(),
                    groups_json: format!(
                        r#"[{{"seq":0,"strategy":"round_robin","server_ids":["{}"]}}]"#,
                        server.id
                    ),
                    enabled: true,
                },
            )
            .await
            .unwrap();
            let mut ids = Vec::new();
            for index in 0..owners {
                let user = repo::users::create(
                    &pool,
                    repo::users::NewUser {
                        username: format!("owner-{index}"),
                        password: "password123".into(),
                        role: "user".into(),
                        quota_bytes: None,
                        rule_template_id: None,
                        subscription_template_id: None,
                    },
                )
                .await
                .unwrap();
                repo::forwards::create_owned(
                    &pool,
                    &server.id,
                    repo::forwards::NewForward {
                        name: format!("fwd-{index}"),
                        listen_port: 20_000 + index as i64,
                        target_host: "1.1.1.1".into(),
                        target_port: 443,
                        enabled: true,
                        count_traffic: true,
                        engine: "native".into(),
                        protocol: "tcp".into(),
                        proxy_protocol: false,
                    },
                    &user.id,
                    100,
                )
                .await
                .unwrap();
                repo::chains::create_owned(
                    &pool,
                    repo::chains::NewChain {
                        name: format!("chain-{index}"),
                        target_host: "1.1.1.1".into(),
                        target_port: 443,
                        enabled: true,
                        engine: "native".into(),
                        protocol: "tcp".into(),
                        transport: "none".into(),
                        tunnel_security: "tls".into(),
                        groups: vec![repo::chains::NewChainGroup {
                            name: None,
                            strategy: "round_robin".into(),
                            cert_id: None,
                            public_port: None,
                            use_internal_address: false,
                            members: vec![repo::chains::NewChainGroupMember {
                                server_id: server.id.clone(),
                                listen_port: 30_000 + index as i64,
                                priority: 0,
                                weight: 1,
                            }],
                        }],
                        proxy_protocol: false,
                    },
                    &template.id,
                    &user.id,
                    100,
                )
                .await
                .unwrap();
                ids.push(user.id);
            }
            (pool, ids)
        }

        let (pool_small, owners_small) = seed(2).await;
        let (_, small) = count_sqlx_queries(&pool_small, || {
            repo::authorization::member_rule_package_blocks(&pool_small, &owners_small, repo::now())
        })
        .await;
        let (pool_many, owners_many) = seed(20).await;
        let (_, many) = count_sqlx_queries(&pool_many, || {
            repo::authorization::member_rule_package_blocks(&pool_many, &owners_many, repo::now())
        })
        .await;
        assert_eq!(
            small, many,
            "成员规则套餐复核的 SQL 数不能随 owner 增长（2 个 owner {small} 条，20 个 owner {many} 条）"
        );
    }
}

/// Agent `ApplyResult` 的落库行为：partial 结构化保存，其它错误原文保存。
#[cfg(test)]
mod apply_result_tests {
    use super::*;

    use pierwave_domain::apply::PartialApply;
    use pierwave_domain::Db;

    const PARTIAL: &str = concat!(
        "[agent.apply_files.partial] 受管文件部分生效（partial success），",
        "阶段: 提交 rename / commit；",
        "已生效 2/3: /etc/pierwave/xray/server.crt, /etc/pierwave/xray/server.key；",
        "其余文件未生效、临时文件已清理；",
        "失败原因: 替换文件失败（/etc/pierwave/xray/ca.pem）: Is a directory"
    );

    const WRITE_FAILED: &str = concat!(
        "[agent.apply_files.write_failed] 受管文件应用失败（managed files apply failed），",
        "阶段: 写临时文件 / write-temp；没有任何文件生效（no managed file was changed）；",
        "失败原因: 创建目录失败: /etc/pierwave/xray"
    );

    async fn fixture() -> (AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        let (server, _token) = repo::servers::create(&state.db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        (state, server.id)
    }

    fn apply_result(version: i64, ok: bool, error: Option<&str>) -> String {
        serde_json::json!({
            "type": "apply_result",
            "version": version,
            "ok": ok,
            "error": error,
        })
        .to_string()
    }

    /// 部分成功必须落成结构化字段：状态、原文、阶段、已生效路径、总数，
    /// 并且服务器 JSON 里是对象而不是一段需要前端再解析的字符串。
    #[tokio::test]
    async fn partial_result_is_persisted_and_serialized_as_structure() {
        let (state, server_id) = fixture().await;
        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(7, false, Some(PARTIAL)),
        )
        .await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_status.as_deref(), Some("partial"));
        assert_eq!(row.apply_error.as_deref(), Some(PARTIAL), "原文必须保留");
        assert_eq!(row.apply_version, Some(7));
        assert!(row.apply_at.is_some(), "必须记录收到时间");

        let partial: PartialApply =
            serde_json::from_str(row.apply_partial_json.as_deref().unwrap()).unwrap();
        assert_eq!(partial.stage, "提交 rename / commit");
        assert_eq!(partial.effective_count(), 2);
        assert_eq!(partial.total, 3);
        assert_eq!(
            partial.effective,
            vec![
                "/etc/pierwave/xray/server.crt".to_string(),
                "/etc/pierwave/xray/server.key".to_string()
            ]
        );

        // 管理端服务器 JSON：结构化对象 + 派生计数。
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["apply_status"], "partial");
        assert_eq!(value["apply_partial"]["effective_count"], 2);
        assert_eq!(value["apply_partial"]["total"], 3);
        assert_eq!(value["apply_partial"]["stage"], "提交 rename / commit");
        assert_eq!(
            value["apply_partial"]["effective"][0],
            "/etc/pierwave/xray/server.crt"
        );
    }

    /// 非 partial 错误不能被误判：状态 failed、partial 为空、错误一字不改。
    #[tokio::test]
    async fn non_partial_error_is_persisted_verbatim() {
        let (state, server_id) = fixture().await;
        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(8, false, Some(WRITE_FAILED)),
        )
        .await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_status.as_deref(), Some("failed"));
        assert_eq!(row.apply_error.as_deref(), Some(WRITE_FAILED));
        assert_eq!(row.apply_partial_json, None);
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["apply_partial"], serde_json::Value::Null);
    }

    /// 成功结果清空上一条错误：展示的是「最近一次结果」，不是历史。
    #[tokio::test]
    async fn success_clears_previous_failure() {
        let (state, server_id) = fixture().await;
        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(7, false, Some(PARTIAL)),
        )
        .await;
        handle_agent_message(&state, &server_id, "0.9.5", &apply_result(8, true, None)).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_status.as_deref(), Some("ok"));
        assert_eq!(row.apply_error, None, "成功后不能残留上一条错误");
        assert_eq!(row.apply_partial_json, None);
        assert_eq!(row.apply_version, Some(8));
    }

    /// 同一版本先发早期失败、回滚完成后再发最终失败：最终失败只更新库里的
    /// 错误详情，不再向写路径广播第二个事件（否则会重复触发等待方 / 重试）。
    #[tokio::test]
    async fn early_then_final_failure_merges_detail_without_second_event() {
        let (state, server_id) = fixture().await;
        let mut events = state.apply_events.subscribe();
        const EARLY: &str =
            "[agent.apply.early] 健康检查失败，尚在回滚 / health check failed, rollback pending";
        const FINAL: &str = "应用配置失败：原始失败 / 文件回滚 / 回滚后重启 / 回滚后健康检查；stderr: connection refused";

        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(11, false, Some(EARLY)),
        )
        .await;
        let first = events.try_recv().expect("早期失败必须广播给等待中的写请求");
        assert_eq!(first.version, 11);
        assert_eq!(first.error.as_deref(), Some(EARLY));

        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(11, false, Some(FINAL)),
        )
        .await;
        assert!(
            events.try_recv().is_err(),
            "同版本最终失败不能重复广播 / 触发第二次重试"
        );

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_status.as_deref(), Some("failed"));
        assert_eq!(
            row.apply_error.as_deref(),
            Some(FINAL),
            "库里要更新为最终详情"
        );
        assert_eq!(row.apply_version, Some(11));
        assert!(row.apply_at.is_some());

        // 同一条最终失败再重放：仍然不产生事件、不改动详情。
        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(11, false, Some(FINAL)),
        )
        .await;
        assert!(events.try_recv().is_err(), "重复最终失败也要忽略");
        let replay = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(replay.apply_error.as_deref(), Some(FINAL));
    }

    /// 没有早期失败、只有一条最终失败时行为不变：落库并广播一次。
    #[tokio::test]
    async fn final_only_failure_still_broadcasts_and_persists() {
        let (state, server_id) = fixture().await;
        let mut events = state.apply_events.subscribe();
        const FINAL: &str = "应用配置失败：原始失败 / 回滚后健康检查通过";

        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(12, false, Some(FINAL)),
        )
        .await;
        let event = events.try_recv().expect("只有最终失败时仍要广播");
        assert_eq!(event.version, 12);
        assert_eq!(event.error.as_deref(), Some(FINAL));

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_status.as_deref(), Some("failed"));
        assert_eq!(row.apply_error.as_deref(), Some(FINAL));
        assert_eq!(row.apply_version, Some(12));
    }

    /// 新版本结果覆盖旧版本；旧版本迟到结果不能把新版本的状态 / 错误改回去，
    /// 也不能再触发事件。
    #[tokio::test]
    async fn newer_version_wins_and_late_old_version_is_ignored() {
        let (state, server_id) = fixture().await;
        let mut events = state.apply_events.subscribe();
        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(20, false, Some("版本 20：失败详情")),
        )
        .await;
        assert_eq!(events.try_recv().unwrap().version, 20);

        handle_agent_message(&state, &server_id, "0.9.5", &apply_result(21, true, None)).await;
        let event = events.try_recv().unwrap();
        assert_eq!(event.version, 21);
        assert_eq!(event.status, "ok");

        handle_agent_message(
            &state,
            &server_id,
            "0.9.5",
            &apply_result(20, false, Some("版本 20：迟到的最终失败详情更长")),
        )
        .await;
        assert!(events.try_recv().is_err(), "旧版本迟到结果不能广播");

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.apply_version, Some(21), "旧版本不能覆盖新版本");
        assert_eq!(row.apply_status.as_deref(), Some("ok"));
        assert_eq!(row.apply_error, None);
    }
}

/// Agent 自升级：心跳把 pending 翻成 succeeded 的集成测试。
#[cfg(test)]
mod upgrade_tests {
    use super::*;
    use serde_json::json;

    use pierwave_domain::Db;

    async fn fixture() -> (AppState, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::servers::update(&db.pool, &server.id, None, None, None, Some(true))
            .await
            .unwrap();
        repo::servers::update_health(
            &db.pool,
            &server.id,
            "0.5.0",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        repo::servers::set_agent_target_version(&db.pool, &server.id, Some("v0.6.0"))
            .await
            .unwrap();
        repo::agent_upgrades::create(&db.pool, &server.id, "0.5.0", "v0.6.0")
            .await
            .unwrap();
        (AppState::new(db, "web/dist"), server.id)
    }

    fn heartbeat(seq: u64, version: &str) -> String {
        json!({
            "type": "heartbeat",
            "seq": seq,
            "agent_version": version,
            "uptime_secs": 1,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string()
    }

    #[tokio::test]
    async fn heartbeat_with_target_version_flips_pending_to_succeeded() {
        let (state, server_id) = fixture().await;

        // 旧版本心跳：目标未达成，必须保持 pending。
        handle_agent_message(&state, &server_id, "0.5.0", &heartbeat(1, "0.5.0")).await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version.as_deref(), Some("v0.6.0"));

        // 第一次报上新版本：只是「起来了」，进入稳定窗口，仍保持 pending。
        handle_agent_message(&state, &server_id, "0.6.0", &heartbeat(2, "0.6.0")).await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending", "稳定窗口未满前不能判成功");
        let confirmed_at = latest.confirmed_at.expect("第一次看到新版本应记录确认时间");

        // 窗口内再次心跳：仍然 pending。
        settle_agent_upgrade(&state, &server_id, "0.6.0", confirmed_at + 30).await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");

        // 撑过稳定窗口：翻 succeeded 并清空 target。
        settle_agent_upgrade(
            &state,
            &server_id,
            "0.6.0",
            confirmed_at + UPGRADE_STABLE_SECS + 1,
        )
        .await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "succeeded");
        assert_eq!(latest.error, "");
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version, None);
        assert_eq!(server.agent_version.as_deref(), Some("0.6.0"));

        // 再发一次同样的心跳不会重复处理（没有 pending 了）。
        handle_agent_message(&state, &server_id, "0.6.0", &heartbeat(3, "0.6.0")).await;
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &server_id)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    /// 卡住的 pending 必须被巡检判失败并清空目标，否则前端永远转圈、也无法重新发起升级。
    #[tokio::test]
    async fn stale_pending_upgrade_expires_and_clears_target() {
        let (state, server_id) = fixture().await;
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();

        // 把创建时间往前拨，模拟一次两周前就卡住的升级。
        sqlx::query("UPDATE agent_upgrades SET created_at = created_at - 2000, updated_at = updated_at - 2000 WHERE id = ?")
            .bind(&upgrade.id)
            .execute(&state.db.pool)
            .await
            .unwrap();

        let expired = crate::scheduler::run_upgrade_sweep(&state).await.unwrap();
        assert_eq!(expired, vec![server_id.clone()]);

        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "failed");
        assert!(latest.error.contains("超时"), "{}", latest.error);

        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.agent_target_version, None, "超时后要清空目标版本");
    }

    /// 结算必须按 `to_version` 匹配 pending：目标版本一致但 pending 是另一个
    /// 版本（历史 / 手工数据）时，绝不能把它确认或标成功，也不清当前目标。
    #[tokio::test]
    async fn settle_agent_upgrade_matches_pending_by_target_version() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) =
            repo::servers::create(&db.pool, "hk-mismatch", "5.6.7.8", "external")
                .await
                .unwrap();
        repo::servers::update(&db.pool, &server.id, None, None, None, Some(true))
            .await
            .unwrap();
        repo::servers::update_health(
            &db.pool,
            &server.id,
            "0.5.0",
            &repo::servers::HealthSnapshot::default(),
        )
        .await
        .unwrap();
        repo::servers::set_agent_target_version(&db.pool, &server.id, Some("0.6.0"))
            .await
            .unwrap();
        // 故意存一条目标版本不同的 pending（正常写路径不会产生）。
        let mismatched = repo::agent_upgrades::create(&db.pool, &server.id, "0.5.0", "0.7.0")
            .await
            .unwrap();
        let state = AppState::new(db, "web/dist");

        // 心跳上报目标 0.6.0：目标版本一致，但 pending.to_version = 0.7.0。
        settle_agent_upgrade(&state, &server.id, "0.6.0", time::now()).await;
        let row = repo::agent_upgrades::find_by_id(&state.db.pool, &mismatched.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "pending", "不得结算目标版本不匹配的 pending");
        assert_eq!(row.confirmed_at, None, "不得记录错误记录的确认时间");
        let server = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            server.agent_target_version.as_deref(),
            Some("0.6.0"),
            "不得清空当前目标版本"
        );
    }

    /// 刚创建的 pending 不能被误判超时。
    #[tokio::test]
    async fn fresh_pending_upgrade_is_not_expired() {
        let (state, server_id) = fixture().await;
        let expired = crate::scheduler::run_upgrade_sweep(&state).await.unwrap();
        assert!(expired.is_empty());
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");
    }

    /// 心跳里的网卡列表：新 Agent 落库并记录上报时间，服务器 JSON 里可见；
    /// 旧 Agent（没有新字段）不覆盖最近一次上报，行为与升级前一致。
    #[tokio::test]
    async fn heartbeat_interfaces_are_persisted_and_serialized() {
        let (state, server_id) = fixture().await;

        let send = |interfaces: Option<serde_json::Value>| {
            let mut heartbeat = serde_json::json!({
                "type": "heartbeat",
                "seq": 1,
                "agent_version": "0.9.5",
                "uptime_secs": 1,
                "load1": 0.0,
                "mem_used": 0,
                "mem_total": 0,
                "disk_used": 0,
                "disk_total": 0,
                "xray_running": true,
                "nginx_running": true,
            });
            // None 模拟旧 Agent：两个字段整个缺失。
            if let Some(interfaces) = interfaces {
                heartbeat["interfaces"] = interfaces;
                heartbeat["interfaces_reported"] = serde_json::json!(true);
            }
            let text = heartbeat.to_string();
            let state = state.clone();
            let server_id = server_id.clone();
            async move {
                handle_agent_message(&state, &server_id, "0.9.5", &text).await;
            }
        };

        send(Some(serde_json::json!([
            {"name": "eth0", "addresses": ["10.0.0.2", "2001:db8::2"]},
            {"name": "eth1", "addresses": []}
        ])))
        .await;
        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.nic_name, None, "心跳不能自己启用网卡限制");
        assert!(
            row.interfaces_reported_at.is_some(),
            "新版 Agent 上报后必须记录时间戳"
        );
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["interfaces"][0]["name"], "eth0");
        assert_eq!(value["interfaces"][0]["addresses"][0], "10.0.0.2");
        assert_eq!(value["interfaces"][1]["name"], "eth1");

        // 旧 Agent 的心跳不带新字段：不能清掉最近一次上报（行为与升级前一致）。
        send(None).await;
        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(
            row.interfaces_json,
            "[{\"name\":\"eth0\",\"addresses\":[\"10.0.0.2\",\"2001:db8::2\"]},{\"name\":\"eth1\",\"addresses\":[]}]"
        );
        assert!(row.interfaces_reported_at.is_some());
    }

    fn runtime_report_json(
        upgrade_failure: Option<(&str, &str, u64)>,
        tc_error: Option<&str>,
    ) -> String {
        let mut report = json!({"type": "runtime_report"});
        if let Some((version, error, retry_after_secs)) = upgrade_failure {
            report["upgrade_failure"] = json!({
                "version": version,
                "error": error,
                "retry_after_secs": retry_after_secs,
            });
        }
        if let Some(tc_error) = tc_error {
            report["tc_error"] = json!(tc_error);
        }
        report.to_string()
    }

    /// 协议 39：Agent 上报的**替换前**升级失败原因必须写到 pending 记录上
    /// （状态仍 pending，不提前判 failed）；重复上报幂等；v 前缀目标版本兼容。
    #[tokio::test]
    async fn runtime_report_updates_pending_upgrade_error_without_flipping_status() {
        let (state, server_id) = fixture().await;
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.0", "下载校验失败：sha256 mismatch", 30)), None),
        )
        .await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending", "上报失败原因不能提前判 failed");
        assert_eq!(latest.error, "下载校验失败：sha256 mismatch");
        assert_eq!(latest.to_version, "v0.6.0");

        // 重复上报幂等：仍只有一条记录，error 更新为最新原因。
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.0", "下载校验失败：sha256 mismatch", 30)), None),
        )
        .await;
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("v0.6.0", "签名校验失败", 300)), None),
        )
        .await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");
        assert_eq!(latest.error, "签名校验失败");
        assert_eq!(
            repo::agent_upgrades::list_by_server(&state.db.pool, &server_id)
                .await
                .unwrap()
                .len(),
            1,
            "重复 RuntimeReport 不能产生重复升级记录"
        );

        // 空错误不能把已有原因清掉。
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("v0.6.0", "   ", 300)), None),
        )
        .await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.error, "签名校验失败");
    }

    /// 目标版本必须（规范化后）匹配：不匹配的 report 忽略；pending 存无前缀
    /// 版本、Agent 带 v 前缀上报时也能命中。
    #[tokio::test]
    async fn runtime_report_matches_v_prefixed_and_normalized_target_only() {
        let (state, server_id) = fixture().await;
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.1", "目标不匹配", 30)), None),
        )
        .await;
        let latest = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "pending");
        assert_eq!(latest.error, "", "目标版本不匹配的 report 必须忽略");

        // 反向：pending 存 "0.6.0"，Agent 上报 "V0.6.0"。
        let (other, _token) = repo::servers::create(&state.db.pool, "hk-2", "5.6.7.8", "external")
            .await
            .unwrap();
        repo::agent_upgrades::create(&state.db.pool, &other.id, "0.5.0", "0.6.0")
            .await
            .unwrap();
        handle_agent_message(
            &state,
            &other.id,
            "0.5.0",
            &runtime_report_json(Some(("V0.6.0", "反向 v 前缀", 30)), None),
        )
        .await;
        let latest_other = repo::agent_upgrades::latest(&state.db.pool, &other.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest_other.status, "pending");
        assert_eq!(latest_other.error, "反向 v 前缀");
    }

    /// 已 succeeded / failed 的历史记录绝不能被迟到的 RuntimeReport 覆盖。
    #[tokio::test]
    async fn runtime_report_never_overwrites_succeeded_or_failed_upgrade() {
        let (state, server_id) = fixture().await;
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &upgrade.id, "succeeded", "")
            .await
            .unwrap();
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.0", "迟到的失败", 30)), None),
        )
        .await;
        let row = repo::agent_upgrades::find_by_id(&state.db.pool, &upgrade.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "succeeded");
        assert_eq!(row.error, "", "succeeded 记录不能被覆盖");

        let failed = repo::agent_upgrades::create(&state.db.pool, &server_id, "0.5.0", "v0.6.0")
            .await
            .unwrap();
        repo::agent_upgrades::mark(&state.db.pool, &failed.id, "failed", "900 秒超时")
            .await
            .unwrap();
        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.0", "迟到的失败", 30)), None),
        )
        .await;
        let row = repo::agent_upgrades::find_by_id(&state.db.pool, &failed.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "failed");
        assert_eq!(row.error, "900 秒超时", "failed 记录不能被覆盖");
    }

    /// 批量升级里 running 的 item 的 error 也要立刻可见（仍保持 running，
    /// 等调度器按 agent_upgrades.status 正常收敛）；queued 条目不受影响。
    #[tokio::test]
    async fn runtime_report_updates_running_batch_item_error_while_keeping_running() {
        let (state, server_id) = fixture().await;
        let upgrade = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        let (other, _token) = repo::servers::create(&state.db.pool, "hk-2", "5.6.7.8", "external")
            .await
            .unwrap();
        let batch = repo::upgrade_batches::create(
            &state.db.pool,
            &[server_id.clone(), other.id.clone()],
            "v0.6.0",
            false,
            2,
        )
        .await
        .unwrap();
        repo::upgrade_batches::start_item(&state.db.pool, &batch.id, &server_id, &upgrade.id)
            .await
            .unwrap();

        handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            &runtime_report_json(Some(("0.6.0", "批量下载失败", 30)), None),
        )
        .await;
        let items = repo::upgrade_batches::items(&state.db.pool, &batch.id)
            .await
            .unwrap();
        let mine = items
            .iter()
            .find(|item| item.server_id == server_id)
            .unwrap();
        assert_eq!(mine.status, "running", "批量 item 不能提前变 failed");
        assert_eq!(mine.error, "批量下载失败");
        let queued = items
            .iter()
            .find(|item| item.server_id == other.id)
            .unwrap();
        assert_eq!(queued.status, "queued");
        assert_eq!(queued.error, "", "queued item 不能被误写");

        let row = repo::agent_upgrades::find_by_id(&state.db.pool, &upgrade.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "pending");
        assert_eq!(row.error, "批量下载失败");
    }

    /// tc_error 只记录 warn：不需要回执、不崩、不改动升级记录。
    #[tokio::test]
    async fn runtime_report_tc_error_is_handled_without_touching_upgrade_or_requiring_reply() {
        let (state, server_id) = fixture().await;
        let before = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        let tc_only = runtime_report_json(None, Some("应用节点限速失败：tc qdisc show boom"));
        let reply = handle_agent_message(&state, &server_id, "0.5.0", &tc_only).await;
        assert!(reply.is_none(), "RuntimeReport 不应触发回执");
        let after = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.status, before.status);
        assert_eq!(after.error, before.error);
        let server = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(server.id, server_id);
    }

    /// 未知 Agent 消息（包括未来 variant）只 warn 忽略，不能 panic / 改状态；
    /// 这是旧主控能忽略 RuntimeReport 的同一容错路径（proto 侧另有旧枚举测试）。
    #[tokio::test]
    async fn unknown_agent_message_variant_is_ignored() {
        let (state, server_id) = fixture().await;
        let before = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        let reply = handle_agent_message(
            &state,
            &server_id,
            "0.5.0",
            r#"{"type":"some_future_agent_report","x":1}"#,
        )
        .await;
        assert!(reply.is_none());
        let after = repo::agent_upgrades::latest(&state.db.pool, &server_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.status, before.status);
        assert_eq!(after.error, before.error);
    }
}

/// 心跳上报网卡列表变化 → 期望态重发 / 网卡阻断恢复。
#[cfg(test)]
mod nic_heartbeat_tests {
    use super::*;
    use serde_json::json;

    use pierwave_domain::Db;
    use pierwave_proto::MasterMessage;

    struct Fixture {
        state: AppState,
        server_id: String,
    }

    async fn fixture() -> Fixture {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, _token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        repo::nodes::create(
            &db.pool,
            &server.id,
            repo::nodes::NewNode {
                tag: Some("vless-1".into()),
                name: "香港-1".into(),
                protocol: "vless".into(),
                transport: "tcp".into(),
                security: "none".into(),
                port: 443,
                public_port: None,
                config_json: json!({
                    "settings": {"clients": [], "decryption": "none"},
                    "stream": {"network": "tcp", "security": "none"}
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
        Fixture {
            state: AppState::new(db, "web/dist").with_enforcement(true, Duration::ZERO),
            server_id: server.id,
        }
    }

    fn heartbeat_with_interfaces(seq: u64, interfaces: serde_json::Value) -> String {
        json!({
            "type": "heartbeat",
            "seq": seq,
            "agent_version": "0.9.5",
            "protocol_version": 39,
            "uptime_secs": 1,
            "load1": 0.1,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
            "interfaces": interfaces,
            "interfaces_reported": true,
        })
        .to_string()
    }

    async fn next_desired(
        receiver: &mut tokio::sync::broadcast::Receiver<MasterMessage>,
    ) -> Option<pierwave_proto::DesiredState> {
        let message = tokio::time::timeout(Duration::from_secs(2), receiver.recv())
            .await
            .ok()?
            .ok()?;
        match message {
            MasterMessage::Desired(desired) => Some(desired),
            _ => None,
        }
    }

    /// 先 PATCH `nic_name`（网卡尚未上报，写路径渲染被阻断）→ 心跳首次上报
    /// 网卡 → 必须自动 bump 版本并发出 Desired（node-only 服务器同样覆盖）。
    #[tokio::test]
    async fn heartbeat_interface_report_after_nic_patch_republishes_node_only_server() {
        let fixture = fixture().await;
        repo::servers::set_nic_name(&fixture.state.db.pool, &fixture.server_id, Some("eth0"))
            .await
            .unwrap();
        let mut subscription = fixture.state.hub.subscribe(&fixture.server_id);

        let heartbeat =
            heartbeat_with_interfaces(1, json!([{"name": "eth0", "addresses": ["10.0.0.2"]}]));
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &heartbeat).await;

        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(
            server.config_version, 1,
            "网卡首次上报后必须 bump 配置版本并重发"
        );
        let desired = next_desired(&mut subscription.receiver)
            .await
            .expect("必须发出 Desired");
        assert_eq!(desired.version, 1);
        let node = desired.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .expect("必须生成节点入站");
        assert_eq!(
            node["listen"], "10.0.0.2",
            "新上报的网卡地址必须进入监听地址"
        );
    }

    /// 实时改网卡 IP 触发一次重发；无变化的心跳不重复 bump。
    #[tokio::test]
    async fn heartbeat_nic_ip_change_republishes_and_unchanged_does_not_bump() {
        let fixture = fixture().await;
        repo::servers::set_nic_name(&fixture.state.db.pool, &fixture.server_id, Some("eth0"))
            .await
            .unwrap();
        let mut subscription = fixture.state.hub.subscribe(&fixture.server_id);

        let first =
            heartbeat_with_interfaces(1, json!([{"name": "eth0", "addresses": ["10.0.0.2"]}]));
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &first).await;
        let first_desired = next_desired(&mut subscription.receiver)
            .await
            .expect("首次上报应发出 Desired");
        assert_eq!(first_desired.version, 1);

        // 相同网卡列表的后续心跳：不得重复 bump / 广播。
        let unchanged =
            heartbeat_with_interfaces(2, json!([{"name": "eth0", "addresses": ["10.0.0.2"]}]));
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &unchanged).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 1, "无变化心跳不得重复 bump");
        assert!(
            tokio::time::timeout(Duration::from_millis(120), subscription.receiver.recv())
                .await
                .is_err(),
            "无变化心跳不得重复广播 Desired"
        );

        // 实时改网卡 IP：必须再 bump 一次并下发新监听地址。
        let changed =
            heartbeat_with_interfaces(3, json!([{"name": "eth0", "addresses": ["10.0.0.9"]}]));
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &changed).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 2, "网卡 IP 变化必须 bump");
        let second = next_desired(&mut subscription.receiver)
            .await
            .expect("网卡 IP 变化应发出 Desired");
        assert_eq!(second.version, 2);
        let node = second.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .unwrap();
        assert_eq!(node["listen"], "10.0.0.9");
    }

    /// 渲染被 `server.nic_address_unavailable` 阻断后：失败落库（保留可识别
    /// code），后续心跳带来可用网卡时自动恢复重发。
    #[tokio::test]
    async fn heartbeat_report_recovers_from_nic_address_unavailable() {
        let fixture = fixture().await;
        repo::servers::set_nic_name(&fixture.state.db.pool, &fixture.server_id, Some("eth1"))
            .await
            .unwrap();
        let mut subscription = fixture.state.hub.subscribe(&fixture.server_id);

        // 只上报 eth0：网卡 eth1 不存在 → render 阻断，不 bump、不广播，失败落库。
        let blocked =
            heartbeat_with_interfaces(1, json!([{"name": "eth0", "addresses": ["10.0.0.2"]}]));
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &blocked).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 0, "被阻断时不能发布");
        assert_eq!(server.apply_status.as_deref(), Some("failed"));
        assert!(
            server
                .apply_error
                .as_deref()
                .unwrap_or("")
                .contains("server.nic_address_unavailable"),
            "失败原文必须保留可识别的稳定 code：{:?}",
            server.apply_error
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(120), subscription.receiver.recv())
                .await
                .is_err(),
            "阻断期间不能广播 Desired"
        );

        // 心跳带来 eth1 后自动恢复。
        let recovered = heartbeat_with_interfaces(
            2,
            json!([
                {"name": "eth0", "addresses": ["10.0.0.2"]},
                {"name": "eth1", "addresses": ["10.0.0.7"]}
            ]),
        );
        handle_agent_message(&fixture.state, &fixture.server_id, "0.9.5", &recovered).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 1, "网卡恢复后必须重发");
        let desired = next_desired(&mut subscription.receiver)
            .await
            .expect("恢复后应发出 Desired");
        assert_eq!(desired.version, 1);
        let node = desired.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .unwrap();
        assert_eq!(node["listen"], "10.0.0.7");
    }

    /// 5 分钟对账兜底：网卡上报由其他路径写入（心跳不再变化）时，`nic_name`
    /// 服务器渲染成功后标脏并由去抖 worker 重新发布；仍阻断时不标脏。
    #[tokio::test]
    async fn reconcile_recovers_nic_server_even_without_heartbeat_change() {
        let fixture = fixture().await;
        repo::servers::set_nic_name(&fixture.state.db.pool, &fixture.server_id, Some("eth1"))
            .await
            .unwrap();
        let mut subscription = fixture.state.hub.subscribe(&fixture.server_id);

        // 记录一次渲染阻断的本地失败（与写路径 / 心跳路径落库格式一致）。
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        crate::routes::desired::record_local_apply_failure(
            &fixture.state,
            &server,
            "[server.nic_address_unavailable] 未上报网卡",
        )
        .await;
        repo::servers::update_health(
            &fixture.state.db.pool,
            &fixture.server_id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json: r#"[{"name":"eth0","addresses":["10.0.0.2"]}]"#.into(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let _worker = crate::enforcement::spawn_worker(fixture.state.clone());
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        let server = repo::servers::find_by_id(&fixture.state.db.pool, &fixture.server_id)
            .await
            .unwrap();
        assert_eq!(server.config_version, 0, "仍被阻断时不得发布");

        // 接口到达（没有新的心跳触发）：对账重新渲染成功 → 标脏 → worker 发布。
        repo::servers::update_health(
            &fixture.state.db.pool,
            &fixture.server_id,
            "0.9.5",
            &repo::servers::HealthSnapshot {
                interfaces_json: r#"[{"name":"eth1","addresses":["10.0.0.7"]}]"#.into(),
                interfaces_reported: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        crate::enforcement::reconcile_once(&fixture.state)
            .await
            .unwrap();
        let desired = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(desired) = next_desired(&mut subscription.receiver).await {
                    return desired;
                }
            }
        })
        .await
        .expect("对账应触发重新发布");
        assert_eq!(desired.version, 1);
        let node = desired.xray["inbounds"]
            .as_array()
            .unwrap()
            .iter()
            .find(|inbound| inbound["tag"] != "api")
            .unwrap();
        assert_eq!(node["listen"], "10.0.0.7");
    }
}

/// 真实 WebSocket 集成测试：首帧超时、帧大小限制、断开语义。
///
/// 不 mock socket：用 axum 起一个只挂 `/api/agent/ws` 的本地服务，客户端用
/// `tokio-tungstenite` 真连、真发帧，断言连接层面的行为。
#[cfg(test)]
mod ws_tests {
    use std::net::SocketAddr;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use axum::extract::connect_info::ConnectInfo;
    use axum::extract::{Extension, State, WebSocketUpgrade};
    use axum::http::HeaderMap;
    use axum::response::Response;
    use axum::routing::get;
    use axum::Router;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    use pierwave_domain::repo;
    use pierwave_domain::Db;
    use pierwave_proto::AgentHello;

    use crate::alerts::{Alerts, RecordingTransport};
    use crate::throttle::IP_MAX_FAILURES;

    use super::*;

    type WsClient = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    struct TestServer {
        addr: SocketAddr,
        task: tokio::task::JoinHandle<()>,
    }

    impl TestServer {
        async fn start(state: AppState, hello_timeout: Duration) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new()
                .route("/api/agent/ws", get(test_ws))
                // 真实服务里由 `into_make_service_with_connect_info` 注入对端地址；
                // 测试显式注入回环地址，保证 IP 限流拿到的是稳定值而不是 "unknown"。
                .layer(Extension(ConnectInfo(SocketAddr::from((
                    [127, 0, 0, 1],
                    0,
                )))))
                .with_state((state, hello_timeout));
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self { addr, task }
        }

        async fn connect(&self) -> WsClient {
            let url = format!("ws://{}/api/agent/ws", self.addr);
            let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
            socket
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn test_ws(
        ws: WebSocketUpgrade,
        headers: HeaderMap,
        peer: Option<Extension<ConnectInfo<SocketAddr>>>,
        State((state, hello_timeout)): State<(AppState, Duration)>,
    ) -> Response {
        let peer = peer.map(|Extension(ConnectInfo(addr))| addr.ip());
        // 测试把探测窗口缩到 200ms：冲突用例不用真的等 2s，超时接管也能覆盖。
        upgrade(
            ws,
            state,
            headers,
            peer,
            hello_timeout,
            Duration::from_millis(200),
        )
    }

    fn hello_json(token: &str, hostname: &str, agent_version: &str) -> String {
        serde_json::to_string(&AgentMessage::Hello(AgentHello {
            token: token.into(),
            hostname: hostname.into(),
            agent_version: agent_version.into(),
            xray_mode: "external".into(),
            capabilities: Vec::new(),
            instance_id: None,
            boot_id: None,
        }))
        .unwrap()
    }

    fn hello_json_with_identity(
        token: &str,
        hostname: &str,
        agent_version: &str,
        instance_id: &str,
        boot_id: &str,
    ) -> String {
        serde_json::to_string(&AgentMessage::Hello(AgentHello {
            token: token.into(),
            hostname: hostname.into(),
            agent_version: agent_version.into(),
            xray_mode: "external".into(),
            capabilities: Vec::new(),
            instance_id: Some(instance_id.into()),
            boot_id: Some(boot_id.into()),
        }))
        .unwrap()
    }

    /// 最小合法心跳：Ping 探测期间旧 Agent 回的就是心跳。
    fn heartbeat_json() -> String {
        serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "uptime_secs": 1,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string()
    }

    async fn next_message(socket: &mut WsClient) -> Option<MasterMessage> {
        loop {
            match socket.next().await {
                Some(Ok(ClientMessage::Text(text))) => {
                    return Some(serde_json::from_str(&text).unwrap());
                }
                Some(Ok(ClientMessage::Ping(_))) | Some(Ok(ClientMessage::Pong(_))) => continue,
                Some(Ok(ClientMessage::Close(_))) | None | Some(Err(_)) => return None,
                Some(Ok(_)) => continue,
            }
        }
    }

    /// 等到对端 Close / EOF；期间忽略数据帧。
    async fn wait_closed(socket: &mut WsClient) {
        let closed = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Text(_)))
                    | Some(Ok(ClientMessage::Ping(_)))
                    | Some(Ok(ClientMessage::Pong(_))) => continue,
                    Some(Ok(ClientMessage::Close(_))) | None | Some(Err(_)) => return,
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "连接应在 3s 内关闭");
    }

    /// 等到对端 Close 并返回 (code, reason)；EOF/错误都视为测试失败。
    async fn wait_close_code(socket: &mut WsClient) -> (u16, String) {
        let close = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Text(_)))
                    | Some(Ok(ClientMessage::Ping(_)))
                    | Some(Ok(ClientMessage::Pong(_))) => continue,
                    Some(Ok(ClientMessage::Close(Some(frame)))) => {
                        return (u16::from(frame.code), frame.reason.to_string());
                    }
                    other => panic!("expected a Close frame with code, got {other:?}"),
                }
            }
        })
        .await;
        close.expect("连接应在 3s 内收到 Close")
    }

    async fn wait_status(state: &AppState, server_id: &str, expected: &str) {
        for _ in 0..200 {
            if let Ok(row) = repo::servers::find_by_id(&state.db.pool, server_id).await {
                if row.status == expected {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let row = repo::servers::find_by_id(&state.db.pool, server_id)
            .await
            .unwrap();
        panic!("等待服务器状态变为 {expected} 超时，当前 {}", row.status);
    }

    async fn state_with_server() -> (AppState, String, String) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let (server, token) = repo::servers::create(&db.pool, "hk-1", "1.2.3.4", "external")
            .await
            .unwrap();
        (AppState::new(db, "web/dist"), server.id, token)
    }

    /// 给 state 装上可观测的告警投递器，并启用 offline 事件。
    ///
    /// 返回替换过投递器的 state（`AppState` 里的 `alerts` 是值，不是共享引用，
    /// 必须用返回的副本启动服务，否则告警仍会走默认的无渠道实现）。
    async fn with_offline_alerts(mut state: AppState) -> (AppState, Arc<RecordingTransport>) {
        let transport = Arc::new(RecordingTransport::default());
        state.alerts = Alerts::new(transport.clone());
        repo::settings::set(&state.db.pool, "webhook_url", "https://example.test/hook")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_events", "server_offline")
            .await
            .unwrap();
        repo::settings::set(&state.db.pool, "alert_cooldown_secs", "0")
            .await
            .unwrap();
        (state, transport)
    }

    /// 连上但不发 Hello：必须在 hello 超时后关闭，且 1 秒内看到 Close/EOF。
    /// 池已关闭：任何一次查库都会失败并回文本错误，超时路径却不应发出任何文本帧。
    #[tokio::test]
    async fn hello_timeout_closes_connection_without_db_lookup() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist");
        state.db.pool.close().await;

        let server = TestServer::start(state, Duration::from_millis(200)).await;
        let mut socket = server.connect().await;

        let started = Instant::now();
        let outcome = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Text(text))) => {
                        panic!("首帧超时不应发送任何文本消息：{text}")
                    }
                    Some(Ok(ClientMessage::Ping(_))) | Some(Ok(ClientMessage::Pong(_))) => continue,
                    Some(Ok(ClientMessage::Close(_))) | None | Some(Err(_)) => return,
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await;

        assert!(outcome.is_ok(), "首帧超时后 1s 内必须收到 Close/EOF");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "关闭耗时 {:?}，超时参数只有 200ms",
            started.elapsed()
        );
    }

    /// 首帧是超大但**结构合法**的 Hello（> 1 MiB）：连接关闭，且不会把服务器
    /// 标成在线。没有帧/消息上限时它会被当作普通 Hello 接受（Ack + mark_online），
    /// 所以这个用例能真实区分上限有没有生效。
    #[tokio::test]
    async fn oversized_hello_is_rejected_without_touching_server_state() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;
        let mut socket = server.connect().await;

        // 用被忽略的 capabilities 填充：token/hostname/版本都合法，只有体积超限。
        let padding = "y".repeat(AGENT_MAX_MESSAGE);
        let hello = serde_json::json!({
            "type": "hello",
            "token": token,
            "hostname": "hk-1",
            "agent_version": "0.14.2",
            "xray_mode": "external",
            "capabilities": [padding],
        })
        .to_string();
        assert!(
            hello.len() > AGENT_MAX_MESSAGE,
            "测试消息必须真的超过上限：{}",
            hello.len()
        );

        // 客户端默认允许 16 MiB 帧，可以把超限消息真的发出去。
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            socket.send(ClientMessage::Text(hello)),
        )
        .await;

        // 超限时服务端不会把它当 Hello：既不能回 Ack，也不能回业务错误。
        let message = next_message(&mut socket).await;
        assert!(
            message.is_none(),
            "超大 Hello 不应得到任何响应：{message:?}"
        );
        wait_closed(&mut socket).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.status, "offline", "超大帧不能把服务器标成在线");
        assert_eq!(row.agent_version, None, "超大帧不能产生任何落库更新");
        assert!(row.last_seen_at.is_none());
    }

    /// 主控 Agent WS 入站上限提升到 8 MiB：大于旧上限 1 MiB、小于 8 MiB 的
    /// 合法心跳（4C 的单帧预算为 7 MiB）必须被正常受理并落库，连接不能断。
    #[tokio::test]
    async fn heartbeat_larger_than_one_mib_is_accepted_and_connection_stays_alive() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;
        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-big", "0.19.15")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));

        let big_interface = format!("eth-big-{}", "a".repeat(2 * 1024 * 1024));
        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "agent_version": "0.19.15",
            "protocol_version": 39,
            "uptime_secs": 1,
            "load1": 42.5,
            "mem_used": 1,
            "mem_total": 2,
            "disk_used": 1,
            "disk_total": 2,
            "xray_running": true,
            "nginx_running": true,
            "interfaces": [{"name": big_interface, "addresses": ["10.0.0.9"]}],
            "interfaces_reported": true,
        })
        .to_string();
        assert!(
            heartbeat.len() > 1024 * 1024 && heartbeat.len() < AGENT_MAX_MESSAGE,
            "测试心跳必须在旧上限与 8 MiB 新上限之间：{}",
            heartbeat.len()
        );
        socket.send(ClientMessage::Text(heartbeat)).await.unwrap();

        let mut persisted = false;
        for _ in 0..300 {
            if let Ok(row) = repo::servers::find_by_id(&state.db.pool, &server_id).await {
                if row.load1 == Some(42.5) && row.interfaces_json.len() > 1024 * 1024 {
                    persisted = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(persisted, "2 MiB 心跳必须被受理并落库");

        // 连接仍然存活且可收主控消息。
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(
            matches!(next_message(&mut socket).await, Some(MasterMessage::Ping)),
            "大心跳之后连接仍必须可收发"
        );
        socket.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 超长 Hello 字段在查库之前就被拒绝。
    ///
    /// 池先关闭：若代码先查 token，`find_by_token` 会失败并回 `invalid token`；
    /// 只有「先校验长度」的路径才可能回 `invalid hello`。
    #[tokio::test]
    async fn overlong_hello_field_is_rejected_before_db_lookup() {
        let (state, server_id, token) = state_with_server().await;
        state.db.pool.close().await;

        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;
        let mut socket = server.connect().await;
        let hello = hello_json(&token, &"h".repeat(AGENT_HOSTNAME_MAX_LEN + 1), "0.14.2");
        socket.send(ClientMessage::Text(hello)).await.unwrap();

        let message = next_message(&mut socket).await.expect("必须回一条 Error");
        match message {
            MasterMessage::Error { message } => {
                assert_eq!(
                    message, "invalid hello",
                    "超长字段必须先于查库被拒绝；invalid token 说明已经查过库"
                );
            }
            other => panic!("expected error, got {other:?}"),
        }
        wait_closed(&mut socket).await;

        // 关闭的池不可能写库，这里只是把「没有被标在线」写清楚。
        assert!(
            repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .is_err(),
            "池已关闭，不应有写入"
        );
    }

    /// Hello 字段长度上限的边界：等于上限通过，多 1 字节拒绝。
    #[test]
    fn hello_field_limits_are_enforced_at_the_boundary() {
        let hello = |token: usize, hostname: usize, version: usize| AgentHello {
            token: "t".repeat(token),
            hostname: "h".repeat(hostname),
            agent_version: "v".repeat(version),
            xray_mode: "external".into(),
            capabilities: Vec::new(),
            instance_id: None,
            boot_id: None,
        };

        assert_eq!(
            hello_field_overflow(&hello(
                AGENT_TOKEN_MAX_LEN,
                AGENT_HOSTNAME_MAX_LEN,
                AGENT_VERSION_MAX_LEN
            )),
            None
        );
        assert_eq!(
            hello_field_overflow(&hello(AGENT_TOKEN_MAX_LEN + 1, 0, 0)),
            Some(("token", AGENT_TOKEN_MAX_LEN))
        );
        assert_eq!(
            hello_field_overflow(&hello(0, AGENT_HOSTNAME_MAX_LEN + 1, 0)),
            Some(("hostname", AGENT_HOSTNAME_MAX_LEN))
        );
        assert_eq!(
            hello_field_overflow(&hello(0, 0, AGENT_VERSION_MAX_LEN + 1)),
            Some(("agent_version", AGENT_VERSION_MAX_LEN))
        );

        let mut with_identity = hello(0, 0, 0);
        with_identity.instance_id = Some("i".repeat(AGENT_IDENTITY_MAX_LEN));
        with_identity.boot_id = Some("b".repeat(AGENT_IDENTITY_MAX_LEN));
        assert_eq!(hello_field_overflow(&with_identity), None);
        with_identity.instance_id = Some("i".repeat(AGENT_IDENTITY_MAX_LEN + 1));
        assert_eq!(
            hello_field_overflow(&with_identity),
            Some(("instance_id", AGENT_IDENTITY_MAX_LEN))
        );
        with_identity.instance_id = None;
        with_identity.boot_id = Some("b".repeat(AGENT_IDENTITY_MAX_LEN + 1));
        assert_eq!(
            hello_field_overflow(&with_identity),
            Some(("boot_id", AGENT_IDENTITY_MAX_LEN))
        );
    }

    /// 两个真实连接同一 token：新连接顶替旧连接后，旧连接关闭不能把新连接
    /// 标成离线，也不能发 offline 告警。
    ///
    /// 用带身份的同一进程重连（协议 38 的合法顶替路径）；缺身份的旧 Agent
    /// 已改为不能在活跃连接上顶替（见 legacy duplicate 用例）。
    #[tokio::test]
    async fn stale_connection_close_does_not_mark_new_online_server_offline() {
        let (state, server_id, token) = state_with_server().await;
        let (state, transport) = with_offline_alerts(state).await;

        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut old = server.connect().await;
        old.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-shared",
            "boot-shared",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut old).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut new = server.connect().await;
        new.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-shared",
            "boot-shared",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut new).await,
            Some(MasterMessage::Ack(_))
        ));

        // 旧连接被 hub 主动断开。
        wait_closed(&mut old).await;

        // 新连接才是当前连接：服务器必须仍然在线。
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut new).await,
            Some(MasterMessage::Ping)
        ));

        // 旧连接退出不能触发离线告警。
        transport
            .assert_no_more(0, Duration::from_millis(300))
            .await;

        // 收尾：新连接正常断开 → 标离线 + 一条离线告警。
        new.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_offline");
        assert_eq!(sent[0].target, server_id);
    }

    /// 同一 token 的另一台主机上的 Agent 是重复实例：主控必须拒绝它，
    /// 且不能踢掉当前连接（否则两个实例会无限互踢）。
    #[tokio::test]
    async fn duplicate_agent_from_another_host_is_rejected_without_kicking_current() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json(
                &token, "hk-first", "0.14.2",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut second = server.connect().await;
        second
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-second",
                "0.14.2",
            )))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut second).await;
        assert_eq!(code, close_code::POLICY);
        assert!(
            reason.contains("already connected"),
            "Close 原因要说明是重复实例: {reason}"
        );

        // 当前连接仍是 hk-first：没有被顶替，也没有被标离线。
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ping)
        ));
        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 协议 38：同一 `(instance_id, boot_id)` 的进程重连直接替换旧连接。
    #[tokio::test]
    async fn identified_same_instance_reconnect_replaces_old_connection() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut old = server.connect().await;
        old.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-a",
            "boot-a",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut old).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut new = server.connect().await;
        new.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-a",
            "boot-a",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut new).await,
            Some(MasterMessage::Ack(_))
        ));

        wait_closed(&mut old).await;
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut new).await,
            Some(MasterMessage::Ping)
        ));
        new.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 协议 38：同 hostname 的不同身份实例，旧连接仍响应 Ping（回心跳）时
    /// 拒绝新连接 1008，且不能踢掉旧连接。
    #[tokio::test]
    async fn identified_duplicate_same_host_is_rejected_while_old_answers_ping() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.19.15",
                "inst-a",
                "boot-a",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut second = server.connect().await;
        second
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.19.15",
                "inst-b",
                "boot-b",
            )))
            .await
            .unwrap();

        // 主控向旧连接发 Ping；真实 Agent 收到 Ping 会立即回心跳。
        match tokio::time::timeout(Duration::from_secs(3), next_message(&mut first)).await {
            Ok(Some(MasterMessage::Ping)) => {}
            other => panic!("旧连接应收到 Ping，实际 {other:?}"),
        }
        first
            .send(ClientMessage::Text(heartbeat_json()))
            .await
            .unwrap();

        let (code, reason) = wait_close_code(&mut second).await;
        assert_eq!(code, close_code::POLICY);
        assert!(
            reason.contains("already connected"),
            "Close 原因要说明是重复实例: {reason}"
        );

        // 旧连接仍是当前连接，没有被顶替或标离线。
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ping)
        ));
        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 协议 38：同 hostname 的不同身份实例，旧连接不响应 Ping（半开/已死）
    /// 时新连接在探测窗口后接管。
    #[tokio::test]
    async fn identified_duplicate_same_host_takes_over_when_old_is_silent() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut old = server.connect().await;
        old.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-a",
            "boot-a",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut old).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut new = server.connect().await;
        new.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.19.15",
            "inst-b",
            "boot-b",
        )))
        .await
        .unwrap();
        let ack = tokio::time::timeout(Duration::from_secs(3), next_message(&mut new))
            .await
            .expect("探测窗口后应拿到 Ack")
            .expect("连接不能提前关闭");
        assert!(matches!(ack, MasterMessage::Ack(_)));

        // 旧连接被替换并收到 Close。
        wait_closed(&mut old).await;
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut new).await,
            Some(MasterMessage::Ping)
        ));
        new.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 协议 38：hostname 不同的重复实例立即拒绝（不 Ping，不踢旧连接）。
    #[tokio::test]
    async fn identified_duplicate_from_another_host_is_rejected_without_kicking_current() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json_with_identity(
                &token, "hk-first", "0.19.15", "inst-a", "boot-a",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut second = server.connect().await;
        second
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-second",
                "0.19.15",
                "inst-b",
                "boot-b",
            )))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut second).await;
        assert_eq!(code, close_code::POLICY);
        assert!(reason.contains("already connected"), "{reason}");

        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ping)
        ));
        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 协议 38 / 迁移 0094：握手被接纳后把 hostname / instance_id / boot_id
    /// 写入 servers，管理端 API 才能展示身份。
    #[tokio::test]
    async fn accepted_identified_hello_persists_agent_identity() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-persist",
                "0.19.15",
                "inst-persist",
                "boot-persist",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_hostname.as_deref(), Some("hk-persist"));
        assert_eq!(row.agent_instance_id.as_deref(), Some("inst-persist"));
        assert_eq!(row.agent_boot_id.as_deref(), Some("boot-persist"));

        socket.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 被拒绝的重复实例（不同主机名立即拒绝 / 同主机名旧连接活着拒绝）
    /// 都不能覆盖当前连接已经落库的身份。
    #[tokio::test]
    async fn rejected_duplicate_does_not_overwrite_agent_identity() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.19.15",
                "inst-a",
                "boot-a",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));

        // 不同主机名：立即拒绝，不能把 hostname 改成 hk-other。
        let mut other_host = server.connect().await;
        other_host
            .send(ClientMessage::Text(hello_json_with_identity(
                &token, "hk-other", "0.19.15", "inst-b", "boot-b",
            )))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut other_host).await;
        assert_eq!(code, close_code::POLICY);
        assert!(reason.contains("already connected"), "{reason}");
        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_hostname.as_deref(), Some("hk-shared"));
        assert_eq!(row.agent_instance_id.as_deref(), Some("inst-a"));
        assert_eq!(row.agent_boot_id.as_deref(), Some("boot-a"));

        // 同主机名、不同实例：旧连接回应 Ping 后拒绝，不能把身份换成 inst-c。
        let mut same_host = server.connect().await;
        same_host
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.19.15",
                "inst-c",
                "boot-c",
            )))
            .await
            .unwrap();
        match tokio::time::timeout(Duration::from_secs(3), next_message(&mut first)).await {
            Ok(Some(MasterMessage::Ping)) => {}
            other => panic!("旧连接应收到 Ping，实际 {other:?}"),
        }
        first
            .send(ClientMessage::Text(heartbeat_json()))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut same_host).await;
        assert_eq!(code, close_code::POLICY);
        assert!(reason.contains("already connected"), "{reason}");

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_hostname.as_deref(), Some("hk-shared"));
        assert_eq!(row.agent_instance_id.as_deref(), Some("inst-a"));
        assert_eq!(row.agent_boot_id.as_deref(), Some("boot-a"));

        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 旧 Agent 的 Hello 没有 instance_id / boot_id（None）：hostname 照写，
    /// 但已有的 instance/boot 身份必须保留，不能被清空。
    #[tokio::test]
    async fn legacy_hello_keeps_previous_agent_identity() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut identified = server.connect().await;
        identified
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-identified",
                "0.19.15",
                "inst-a",
                "boot-a",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut identified).await,
            Some(MasterMessage::Ack(_))
        ));
        identified.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;

        let mut legacy = server.connect().await;
        legacy
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-legacy",
                "0.14.2",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut legacy).await,
            Some(MasterMessage::Ack(_))
        ));

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_hostname.as_deref(), Some("hk-legacy"));
        assert_eq!(
            row.agent_instance_id.as_deref(),
            Some("inst-a"),
            "旧 Agent 的 None 不能清掉已记录的 instance"
        );
        assert_eq!(
            row.agent_boot_id.as_deref(),
            Some("boot-a"),
            "旧 Agent 的 None 不能清掉已记录的 boot_id"
        );

        legacy.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 全新服务器的旧 Agent 握手：只写 hostname，instance/boot 保持 NULL。
    #[tokio::test]
    async fn legacy_hello_writes_hostname_without_instance_identity() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut legacy = server.connect().await;
        legacy
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-legacy",
                "0.14.2",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut legacy).await,
            Some(MasterMessage::Ack(_))
        ));

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.agent_hostname.as_deref(), Some("hk-legacy"));
        assert!(row.agent_instance_id.is_none());
        assert!(row.agent_boot_id.is_none());

        legacy.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 收紧旧 Agent 兼容：无 instance_id/boot_id 的旧 Agent 不能顶替仍然
    /// 活跃的同 hostname 连接（1008，不踢旧连接）；旧连接断开后仍可正常重连。
    #[tokio::test]
    async fn legacy_duplicate_same_hostname_is_rejected_while_current_connection_is_active() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-legacy",
                "0.14.2",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));
        wait_status(&state, &server_id, "online").await;

        let mut second = server.connect().await;
        second
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-legacy",
                "0.14.2",
            )))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut second).await;
        assert_eq!(code, close_code::POLICY, "旧 Agent 必须被 1008 拒绝");
        assert!(
            reason.contains("already connected") && reason.contains("legacy"),
            "Close 原因要说明旧 Agent 不能顶替活跃连接：{reason}"
        );

        // 当前连接仍是当前连接，没有被顶替、没有离线、也没有收到 Ping。
        wait_status(&state, &server_id, "online").await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 1);
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ping)
        ));

        // 旧连接正常断开后，无当前连接，旧 Agent 再次握手仍允许。
        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
        let mut third = server.connect().await;
        third
            .send(ClientMessage::Text(hello_json(
                &token,
                "hk-legacy",
                "0.14.2",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut third).await,
            Some(MasterMessage::Ack(_))
        ));
        third.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 回归：正常 Hello → Ack；正常断开 → 标离线并发出离线告警。
    #[tokio::test]
    async fn normal_hello_acks_and_normal_close_marks_offline_with_alert() {
        let (state, server_id, token) = state_with_server().await;
        let (state, transport) = with_offline_alerts(state).await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();
        match next_message(&mut socket).await {
            Some(MasterMessage::Ack(ack)) => {
                assert_eq!(ack.server_id, server_id);
                assert_eq!(ack.protocol_version, pierwave_proto::PROTOCOL_VERSION);
            }
            other => panic!("expected ack, got {other:?}"),
        }
        wait_status(&state, &server_id, "online").await;

        socket.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;

        let sent = transport.wait_for(1).await;
        assert_eq!(sent[0].kind, "server_offline");
        assert_eq!(sent[0].target, server_id);
    }

    /// 协议 35：真实连接上流量上报在事务提交后收到 `traffic_ack`；
    /// 同一个 `(boot_id, seq)` 重放也回 ack（幂等），计费只算一次。
    #[tokio::test]
    async fn traffic_report_gets_ack_over_the_wire() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.19.13")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));
        wait_status(&state, &server_id, "online").await;

        let traffic = r#"{"type":"traffic","seq":11,"boot_id":"boot-wire","deltas":[{"email":"ghost@hk-1","uplink":100,"downlink":50}]}"#;
        for _ in 0..2 {
            socket
                .send(ClientMessage::Text(traffic.into()))
                .await
                .unwrap();
            match next_message(&mut socket).await {
                Some(MasterMessage::TrafficAck { boot_id, seq }) => {
                    assert_eq!(boot_id, "boot-wire");
                    assert_eq!(seq, 11);
                }
                other => panic!("expected traffic_ack, got {other:?}"),
            }
        }
        assert_eq!(
            repo::traffic::count_reports(&state.db.pool, &server_id)
                .await
                .unwrap(),
            1,
            "重复上报只提交一次"
        );

        socket.close(None).await.unwrap();
    }

    /// 删除服务器会断开旧连接：这行已经不存在了，不能再发「服务器离线」告警。
    #[tokio::test]
    async fn deleted_server_disconnect_does_not_send_offline_alert() {
        let (state, server_id, token) = state_with_server().await;
        let (state, transport) = with_offline_alerts(state).await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));
        wait_status(&state, &server_id, "online").await;

        // 与删除路由相同的顺序：先删行，再断开旧连接。
        assert!(repo::servers::delete(&state.db.pool, &server_id)
            .await
            .unwrap());
        state
            .hub
            .disconnect(&server_id, DisconnectReason::ServerDeleted);
        let (code, reason) = wait_close_code(&mut socket).await;
        assert_eq!(
            code, AGENT_CLOSE_SERVER_DELETED,
            "删除服务器必须用可区分的私有 code"
        );
        assert_eq!(reason, "server deleted");

        transport
            .assert_no_more(0, Duration::from_millis(500))
            .await;
        assert!(
            repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .is_err(),
            "服务器行已被删除"
        );
    }

    /// 重置 token 与删除服务器使用不同的私有 Close code，Agent 才能区分。
    #[tokio::test]
    async fn token_reset_disconnect_sends_a_distinct_close_code() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));

        state
            .hub
            .disconnect(&server_id, DisconnectReason::TokenReset);
        let (code, reason) = wait_close_code(&mut socket).await;
        assert_eq!(code, AGENT_CLOSE_TOKEN_RESET);
        assert_eq!(reason, "token reset");
        assert_ne!(
            AGENT_CLOSE_SERVER_DELETED, AGENT_CLOSE_TOKEN_RESET,
            "删除服务器与重置 token 必须是两个可区分的 code"
        );
    }

    /// 心跳里的 u64 字段（内存/磁盘/uptime）必须饱和到 i64::MAX，不能回绕成负数。
    #[tokio::test]
    async fn heartbeat_u64_fields_saturate_instead_of_wrapping_negative() {
        let (state, server_id, _token) = state_with_server().await;
        let heartbeat = serde_json::json!({
            "type": "heartbeat",
            "seq": u64::MAX,
            "uptime_secs": u64::MAX,
            "load1": 0.0,
            "mem_used": u64::MAX,
            "mem_total": u64::MAX,
            "disk_used": u64::MAX,
            "disk_total": u64::MAX,
            "xray_running": false,
            "nginx_running": false,
        })
        .to_string();

        handle_agent_message(&state, &server_id, "0.15.3", &heartbeat).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .expect("server row");
        assert_eq!(row.mem_used, Some(i64::MAX), "u64::MAX 必须饱和，不是 -1");
        assert_eq!(row.mem_total, Some(i64::MAX));
        assert_eq!(row.disk_used, Some(i64::MAX));
        assert_eq!(row.disk_total, Some(i64::MAX));
        assert_eq!(row.uptime_secs, Some(i64::MAX));
    }

    /// 首帧不是 Hello（二进制）时明确拒绝并关闭，不查库。
    #[tokio::test]
    async fn binary_first_frame_is_rejected() {
        let (state, _server_id, _token) = state_with_server().await;
        state.db.pool.close().await;
        let server = TestServer::start(state, Duration::from_secs(5)).await;
        let mut socket = server.connect().await;

        socket
            .send(ClientMessage::Binary(vec![0, 1, 2]))
            .await
            .unwrap();
        match next_message(&mut socket).await {
            Some(MasterMessage::Error { message }) => assert_eq!(message, "expected hello"),
            other => panic!("expected error, got {other:?}"),
        }
        wait_closed(&mut socket).await;
    }

    /// R3：恢复应用时把所有服务器的 `config_version` 提升；Agent 重连后
    /// 握手 Ack 与紧接着补发的期望态都必须使用这个更大的版本。
    #[tokio::test]
    async fn reconnect_after_restore_receives_bumped_desired_version() {
        let (state, server_id, token) = state_with_server().await;
        // 模拟恢复启动阶段：按 max(旧库, 备份库)+1 统一提升。
        let bumped = repo::servers::set_all_config_versions(&state.db.pool, 6)
            .await
            .unwrap();
        assert_eq!(bumped, 1);

        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;
        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();

        match next_message(&mut socket).await {
            Some(MasterMessage::Ack(ack)) => {
                assert_eq!(ack.server_id, server_id);
                assert_eq!(ack.config_version, 6, "Ack 必须带恢复后的版本");
            }
            other => panic!("expected ack, got {other:?}"),
        }
        match next_message(&mut socket).await {
            Some(MasterMessage::Desired(desired)) => assert_eq!(
                desired.version, 6,
                "恢复后连接必须收到新版本期望态，否则 Agent 不会重新 apply"
            ),
            other => panic!("expected desired state, got {other:?}"),
        }
    }

    /// 广播积压（`Lagged`）时必须主动补发完整期望态，而不是只记一条 warn。
    ///
    /// 连接建立后才推进 `config_version`：握手时的快照还是 0，处理 `Lagged`
    /// 的补发只有重新读库才能拿到新版本，因此这个用例能区分「真的补发」与
    /// 「把连接建立时的旧快照再发一遍」。
    #[tokio::test]
    async fn broadcast_lag_resends_the_full_desired_state() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));

        let version = repo::servers::bump_config_version(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(version, 1);

        // 默认 current_thread 运行时：同步循环里没有 await，WS 任务不会被调度，
        // 64 条容量的广播缓冲必然溢出 → 下一次 recv 一定是 Lagged。
        for _ in 0..256 {
            state.hub.publish(&server_id, MasterMessage::Ping);
        }

        let mut resent = None;
        for _ in 0..512 {
            // 必须带超时：没有补发时连接不会关闭，裸 await 会让测试永远挂着。
            let message =
                tokio::time::timeout(Duration::from_millis(500), next_message(&mut socket)).await;
            match message {
                Ok(Some(MasterMessage::Desired(desired))) => {
                    resent = Some(desired);
                    break;
                }
                Ok(Some(_)) => continue,
                Ok(None) | Err(_) => break,
            }
        }
        let desired = resent.expect("Lagged 后必须补发 DesiredState");
        assert_eq!(
            desired.version, version,
            "补发必须用库里的最新版本，而不是连接建立时的旧快照"
        );
    }

    /// 补发失败（这里让查库失败）必须关闭连接，Agent 重连后会重新拿全量配置。
    #[tokio::test]
    async fn failed_lag_resend_closes_the_connection() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-1", "0.14.2")))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut socket).await,
            Some(MasterMessage::Ack(_))
        ));

        // 池已关闭：补发时读库必失败，必须走「关闭连接」而不是无声卡住。
        state.db.pool.close().await;
        for _ in 0..256 {
            state.hub.publish(&server_id, MasterMessage::Ping);
        }

        wait_closed(&mut socket).await;
    }

    /// 猜安装 token 也按 IP 计数：同一 IP 失败 20 次后**坏 token** 以限流拒绝。
    ///
    /// T2：锁只约束「认证尝试」。合法 token 必须先校验、成功即放行，不能被
    /// 同一 NAT 里别人打出来的 IP 锁连坐；成功认证还会清零该 IP 的计数。
    #[tokio::test]
    async fn repeated_bad_agent_tokens_lock_the_ip_but_not_valid_tokens() {
        let (state, _server_id, token) = state_with_server().await;
        let server = TestServer::start(state, Duration::from_secs(5)).await;

        for _ in 0..IP_MAX_FAILURES {
            let mut socket = server.connect().await;
            socket
                .send(ClientMessage::Text(hello_json(
                    "bogus-token",
                    "hk-x",
                    "0.14.2",
                )))
                .await
                .unwrap();
            match next_message(&mut socket).await {
                Some(MasterMessage::Error { message }) => assert_eq!(message, "invalid token"),
                other => panic!("expected invalid token, got {other:?}"),
            }
            wait_closed(&mut socket).await;
        }

        // 锁定后坏 token 直接以限流拒绝。
        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(
                "bogus-token",
                "hk-x",
                "0.14.2",
            )))
            .await
            .unwrap();
        match next_message(&mut socket).await {
            Some(MasterMessage::Error { message }) => assert_eq!(
                message, "too many auth failures",
                "锁定期内坏 token 必须直接拒绝"
            ),
            other => panic!("expected throttle rejection, got {other:?}"),
        }
        wait_closed(&mut socket).await;

        // 合法 token 不受 IP 锁影响：先做 token 校验，成功就下发 Ack。
        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(&token, "hk-ok", "0.14.2")))
            .await
            .unwrap();
        assert!(
            matches!(next_message(&mut socket).await, Some(MasterMessage::Ack(_))),
            "合法 Agent token 不能被 IP 锁连坐"
        );
        socket.close(None).await.unwrap();

        // 成功认证清零计数：坏 token 回到普通的 invalid token，而不是继续 429。
        let mut socket = server.connect().await;
        socket
            .send(ClientMessage::Text(hello_json(
                "bogus-token",
                "hk-x",
                "0.14.2",
            )))
            .await
            .unwrap();
        match next_message(&mut socket).await {
            Some(MasterMessage::Error { message }) => {
                assert_eq!(message, "invalid token", "成功认证后 IP 计数应清零")
            }
            other => panic!("expected invalid token after clear, got {other:?}"),
        }
        wait_closed(&mut socket).await;
    }

    /// 协议 38：Ping 探查回包（seq = 0 的全零兜底心跳）只能证明连接活着，
    /// 不能覆盖已有健康快照；正常 seq >= 1 心跳仍按原逻辑更新。
    #[tokio::test]
    async fn seq_zero_probe_heartbeat_does_not_overwrite_health() {
        let (state, _unused_id, _token) = state_with_server().await;
        let state = &state;
        let (server, _) = repo::servers::create(&state.db.pool, "hk-seq0", "1.2.3.4", "external")
            .await
            .unwrap();

        let healthy = serde_json::json!({
            "type": "heartbeat",
            "seq": 1,
            "agent_version": "0.20.1",
            "protocol_version": 38,
            "arch": "aarch64",
            "os_name": "Debian",
            "os_version": "12",
            "virt": "kvm",
            "realm_available": true,
            "realm_transport": true,
            "nftables_available": true,
            "tunnel_available": true,
            "uptime_secs": 7200,
            "load1": 0.5,
            "cpu_percent": 12.5,
            "conn_count": 7,
            "process_count": 9,
            "latency_ms": 23,
            "mem_used": 400,
            "mem_total": 800,
            "disk_used": 50,
            "disk_total": 100,
            "xray_running": true,
            "nginx_running": true,
        })
        .to_string();
        handle_agent_message(state, &server.id, "0.20.0", &healthy).await;
        let before = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(before.uptime_secs, Some(7200));
        assert_eq!(before.nftables_available, Some(true));
        assert_eq!(before.tunnel_available, Some(true));

        // Agent 对 Ping 的兜底回包：seq = 0、全零，且缺 nftables / tunnel 能力。
        let probe = serde_json::json!({
            "type": "heartbeat",
            "seq": 0,
            "agent_version": "9.9.9",
            "uptime_secs": 0,
            "load1": 0.0,
            "mem_used": 0,
            "mem_total": 0,
            "disk_used": 0,
            "disk_total": 0,
            "xray_running": false,
            "nginx_running": false,
        })
        .to_string();
        handle_agent_message(state, &server.id, "0.20.0", &probe).await;
        let after = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(
            after.agent_version.as_deref(),
            Some("0.20.1"),
            "探测回包不能改回版本"
        );
        assert_eq!(after.uptime_secs, before.uptime_secs);
        assert_eq!(after.mem_used, before.mem_used);
        assert_eq!(after.mem_total, before.mem_total);
        assert_eq!(after.disk_used, before.disk_used);
        assert_eq!(after.disk_total, before.disk_total);
        assert_eq!(after.nftables_available, Some(true));
        assert_eq!(after.tunnel_available, Some(true));
        assert_eq!(after.protocol_version, before.protocol_version);
        assert_eq!(after.cpu_percent, before.cpu_percent);
        assert_eq!(after.xray_running, Some(true));
        assert_eq!(after.health_at, before.health_at);
        assert_eq!(after.last_seen_at, before.last_seen_at);

        // 正常 seq >= 1 心跳仍会更新所有健康字段。
        let next = serde_json::json!({
            "type": "heartbeat",
            "seq": 2,
            "agent_version": "0.20.2",
            "uptime_secs": 7300,
            "load1": 0.7,
            "mem_used": 500,
            "mem_total": 900,
            "disk_used": 60,
            "disk_total": 110,
            "xray_running": true,
            "nginx_running": false,
        })
        .to_string();
        handle_agent_message(state, &server.id, "0.20.2", &next).await;
        let updated = repo::servers::find_by_id(&state.db.pool, &server.id)
            .await
            .unwrap();
        assert_eq!(updated.uptime_secs, Some(7300));
        assert_eq!(updated.mem_used, Some(500));
        assert_eq!(updated.mem_total, Some(900));
        assert_eq!(updated.disk_used, Some(60));
        assert_eq!(updated.nginx_running, Some(false));
        assert_eq!(updated.agent_version.as_deref(), Some("0.20.2"));
        assert!(updated.health_at >= before.health_at);
    }

    /// 协议 38：重复实例探测路径上旧连接回 seq = 0 心跳证明存活时，
    /// 新连接被拒绝，旧连接的已有健康数据不能被探测回包清空。
    #[tokio::test]
    async fn duplicate_probe_seq_zero_heartbeat_preserves_health() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut first = server.connect().await;
        first
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.20.1",
                "inst-a",
                "boot-a",
            )))
            .await
            .unwrap();
        assert!(matches!(
            next_message(&mut first).await,
            Some(MasterMessage::Ack(_))
        ));
        first
            .send(ClientMessage::Text(
                serde_json::json!({
                    "type": "heartbeat",
                    "seq": 1,
                    "agent_version": "0.20.1",
                    "protocol_version": 38,
                    "nftables_available": true,
                    "tunnel_available": true,
                    "uptime_secs": 999,
                    "load1": 0.5,
                    "mem_used": 111,
                    "mem_total": 222,
                    "disk_used": 33,
                    "disk_total": 44,
                    "xray_running": true,
                    "nginx_running": true,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let mut healthy = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        for _ in 0..200 {
            healthy = repo::servers::find_by_id(&state.db.pool, &server_id)
                .await
                .unwrap();
            if healthy.uptime_secs == Some(999) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(healthy.uptime_secs, Some(999), "正常心跳应先落库");

        let mut second = server.connect().await;
        second
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.20.1",
                "inst-b",
                "boot-b",
            )))
            .await
            .unwrap();
        match tokio::time::timeout(Duration::from_secs(3), next_message(&mut first)).await {
            Ok(Some(MasterMessage::Ping)) => {}
            other => panic!("旧连接应收到 Ping，实际 {other:?}"),
        }
        // 真实 Agent 对 Ping 的兜底回包：seq = 0 全零且没有能力字段。
        first
            .send(ClientMessage::Text(
                serde_json::json!({
                    "type": "heartbeat",
                    "seq": 0,
                    "agent_version": "9.9.9",
                    "uptime_secs": 0,
                    "load1": 0.0,
                    "mem_used": 0,
                    "mem_total": 0,
                    "disk_used": 0,
                    "disk_total": 0,
                    "xray_running": false,
                    "nginx_running": false,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        let (code, reason) = wait_close_code(&mut second).await;
        assert_eq!(code, close_code::POLICY);
        assert!(reason.contains("already connected"), "{reason}");
        tokio::time::sleep(Duration::from_millis(50)).await;

        let row = repo::servers::find_by_id(&state.db.pool, &server_id)
            .await
            .unwrap();
        assert_eq!(row.uptime_secs, Some(999), "seq=0 不能清空 uptime");
        assert_eq!(row.mem_used, Some(111));
        assert_eq!(row.mem_total, Some(222));
        assert_eq!(row.disk_used, Some(33));
        assert_eq!(row.disk_total, Some(44));
        assert_eq!(row.nftables_available, Some(true));
        assert_eq!(row.tunnel_available, Some(true));
        assert_eq!(row.agent_version.as_deref(), Some("0.20.1"));
        first.close(None).await.unwrap();
        wait_status(&state, &server_id, "offline").await;
    }

    /// 冲突探测期间 token 被轮换：旧 token 的握手不能登记 / Ack，
    /// 新 token 仍可正常连接。
    #[tokio::test]
    async fn token_rotated_during_conflict_probe_rejects_old_handshake() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut old = server.connect().await;
        old.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.20.0",
            "inst-a",
            "boot-a",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut old).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut candidate = server.connect().await;
        candidate
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.20.0",
                "inst-b",
                "boot-b",
            )))
            .await
            .unwrap();
        match tokio::time::timeout(Duration::from_secs(3), next_message(&mut old)).await {
            Ok(Some(MasterMessage::Ping)) => {}
            other => panic!("旧连接应收到 Ping，实际 {other:?}"),
        }

        let (_, new_token) = repo::servers::rotate_token(&state.db.pool, &server_id)
            .await
            .unwrap()
            .expect("服务器应存在");
        state
            .hub
            .disconnect(&server_id, DisconnectReason::TokenReset);

        // 拒绝时先发 Error 再 Close，全程不能出现 Ack。
        let first_frame =
            tokio::time::timeout(Duration::from_secs(3), next_message(&mut candidate))
                .await
                .expect("拒绝应及时返回")
                .expect("应收到错误消息");
        match first_frame {
            MasterMessage::Error { message } => assert_eq!(message, "invalid token"),
            other => panic!("旧 token 不能拿到 Ack 或成功握手，实际 {other:?}"),
        }
        let end = tokio::time::timeout(Duration::from_secs(3), next_message(&mut candidate))
            .await
            .unwrap();
        assert!(end.is_none(), "拒绝后必须关闭，实际 {end:?}");

        let mut fresh = server.connect().await;
        fresh
            .send(ClientMessage::Text(hello_json(
                &new_token,
                "hk-shared",
                "0.20.0",
            )))
            .await
            .unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), next_message(&mut fresh))
                .await
                .unwrap(),
            Some(MasterMessage::Ack(_))
        ));
        wait_status(&state, &server_id, "online").await;
        fresh.close(None).await.unwrap();
    }

    /// 冲突探测期间服务器被删除：旧 token 握手同样不能登记 / Ack。
    #[tokio::test]
    async fn server_deleted_during_conflict_probe_rejects_old_handshake() {
        let (state, server_id, token) = state_with_server().await;
        let server = TestServer::start(state.clone(), Duration::from_secs(5)).await;

        let mut old = server.connect().await;
        old.send(ClientMessage::Text(hello_json_with_identity(
            &token,
            "hk-shared",
            "0.20.0",
            "inst-a",
            "boot-a",
        )))
        .await
        .unwrap();
        assert!(matches!(
            next_message(&mut old).await,
            Some(MasterMessage::Ack(_))
        ));

        let mut candidate = server.connect().await;
        candidate
            .send(ClientMessage::Text(hello_json_with_identity(
                &token,
                "hk-shared",
                "0.20.0",
                "inst-b",
                "boot-b",
            )))
            .await
            .unwrap();
        match tokio::time::timeout(Duration::from_secs(3), next_message(&mut old)).await {
            Ok(Some(MasterMessage::Ping)) => {}
            other => panic!("旧连接应收到 Ping，实际 {other:?}"),
        }

        assert!(repo::servers::delete(&state.db.pool, &server_id)
            .await
            .unwrap());
        state
            .hub
            .disconnect(&server_id, DisconnectReason::ServerDeleted);

        let first_frame =
            tokio::time::timeout(Duration::from_secs(3), next_message(&mut candidate))
                .await
                .expect("拒绝应及时返回")
                .expect("应收到错误消息");
        assert!(
            matches!(first_frame, MasterMessage::Error { .. }),
            "服务器删除后旧握手不能拿到 Ack，实际 {first_frame:?}"
        );
        wait_closed(&mut candidate).await;
        wait_closed(&mut old).await;
        assert_eq!(state.hub.publish(&server_id, MasterMessage::Ping), 0);
        assert!(repo::servers::find_by_id_opt(&state.db.pool, &server_id)
            .await
            .unwrap()
            .is_none());
    }
}
