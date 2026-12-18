//! 「保存即下发」的写路径去抖队列。
//!
//! 节点 / 出站 / 路由规则等保存后立即标记脏并排队；同一台服务器在窗口内的
//! 多次写入合并成**一次** apply（取窗口内最后一次写入后的数据库状态渲染）。
//! 手动「应用配置」不经过这里，仍然立即下发。
//!
//! 每个调用方都会等到本轮 apply 的结论：
//! * `applied = true`：Agent 回报 `ok`；
//! * `pending = true`：当前没有在线 Agent，或等待 `ApplyResult` 超时；
//! * 失败：Agent 回报 `failed` / `partial`，或渲染/推送本身报错，返回非 2xx。
//!
//! 失败批次会再排入重试队列（最多 [`MAX_RETRIES`] 次），并保留断流对账的脏
//! 标记；手动 apply 或下一次写入会重新开始计数。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use futures_util::StreamExt;
use serde_json::Value;
use tokio::sync::{oneshot, Notify};
use tokio::time::Instant;

use crate::error::AppError;
use crate::routes::desired::{self, ApplyConfirmation, ApplyTargetFailure};
use crate::state::AppState;

/// 自动重试次数（不含首次）。
pub const MAX_RETRIES: u8 = 3;

/// 同一批到期服务器并发下发的上限。两台坏节点不能把 30s ACK 超时串行叠加。
pub const MAX_CONCURRENT_APPLIES: usize = 4;

/// 一次失败：保留 HTTP 状态码 / 稳定错误码 / 参数，便于多个等待者共享。
#[derive(Debug, Clone)]
pub struct ApplyFailure {
    pub status: StatusCode,
    pub code: &'static str,
    pub params: Option<Value>,
    pub message: String,
    /// 该失败对应的服务器（版本 / 状态 / 原始错误），供会员写路径的
    /// `apply_failures` 与队列重试分类使用。
    pub target: Option<Box<ApplyTargetFailure>>,
}

/// Agent 端口预检失败属于确定性失败：端口被占用时自动重试只会重复同一份
/// 配置、把一次写请求拖到 30s × 4。错误可能来自新 Agent 的稳定标记
/// `port_preflight`，也可能只有 `address in use` + 端口文本。其它失败
/// （xray 校验 / 重启 / 健康检查 / 网络）仍按瞬时失败重试。
pub fn is_deterministic_apply_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    if lower.contains("port_preflight") {
        return true;
    }
    lower.contains("address in use") || lower.contains("address already in use")
}

impl ApplyFailure {
    pub fn is_deterministic(&self) -> bool {
        let raw = self
            .target
            .as_deref()
            .map(|target| target.apply_error.as_str())
            .or_else(|| {
                self.params
                    .as_ref()
                    .and_then(|params| params.get("apply_error"))
                    .and_then(Value::as_str)
            })
            .unwrap_or(&self.message);
        is_deterministic_apply_error(raw)
    }
}

impl ApplyFailure {
    pub fn into_app_error(self) -> AppError {
        AppError::Coded {
            status: self.status,
            code: self.code,
            params: self.params,
            message: self.message,
        }
    }
}

impl From<AppError> for ApplyFailure {
    fn from(error: AppError) -> Self {
        match error {
            AppError::Coded {
                status,
                code,
                params,
                message,
            } => Self {
                status,
                code,
                params,
                message,
                target: None,
            },
            AppError::Internal(error) => {
                // 渲染阶段的内部错误保留原因给管理员排障；没有稳定 code 的
                // 内部错误统一用 apply.render_failed（500）。
                let text = error.to_string();
                tracing::error!(error = %text, "写路径 apply 渲染失败");
                Self {
                    status: StatusCode::INTERNAL_SERVER_ERROR,
                    code: "apply.render_failed",
                    params: Some(serde_json::json!({ "error": text })),
                    message: format!("准备下发的配置失败：{text}"),
                    target: None,
                }
            }
            other => {
                let status = match &other {
                    AppError::Unauthorized | AppError::InvalidCredentials => {
                        StatusCode::UNAUTHORIZED
                    }
                    AppError::Forbidden => StatusCode::FORBIDDEN,
                    AppError::NotFound => StatusCode::NOT_FOUND,
                    AppError::TooManyAttempts(_) => StatusCode::TOO_MANY_REQUESTS,
                    AppError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
                    _ => StatusCode::BAD_REQUEST,
                };
                Self {
                    status,
                    code: "apply.failed",
                    params: None,
                    message: other.to_string(),
                    target: None,
                }
            }
        }
    }
}

struct PendingBatch {
    deadline: Instant,
    base_url: String,
    waiters: Vec<oneshot::Sender<Result<ApplyConfirmation, ApplyFailure>>>,
    attempts: u8,
}

struct Inner {
    pending: Mutex<HashMap<String, PendingBatch>>,
    notify: Notify,
    window: Duration,
    started: AtomicBool,
}

/// 每台服务器一个待处理批次；`Clone` 共享同一份状态。
#[derive(Clone)]
pub struct WriteApplyQueue {
    inner: Arc<Inner>,
}

impl WriteApplyQueue {
    pub fn new(window: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                pending: Mutex::new(HashMap::new()),
                notify: Notify::new(),
                window,
                started: AtomicBool::new(false),
            }),
        }
    }

    /// 入队并返回本轮结果的接收端。窗口从第一次写入开始固定（不随写入顺延），
    /// 保证连续写入最终一定会在窗口结束时 apply。
    pub fn enqueue(
        &self,
        state: &AppState,
        server_id: &str,
        base_url: &str,
    ) -> oneshot::Receiver<Result<ApplyConfirmation, ApplyFailure>> {
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self
                .inner
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let batch = pending
                .entry(server_id.to_string())
                .or_insert_with(|| PendingBatch {
                    deadline: Instant::now() + self.inner.window,
                    base_url: base_url.to_string(),
                    waiters: Vec::new(),
                    attempts: 0,
                });
            batch.base_url = base_url.to_string();
            batch.waiters.push(tx);
        }
        self.inner.notify.notify_one();
        self.ensure_worker(state.clone());
        rx
    }

    fn ensure_worker(&self, state: AppState) {
        if self
            .inner
            .started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let queue = self.clone();
        tokio::spawn(async move {
            loop {
                match queue.next_deadline() {
                    Some(deadline) => {
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => {}
                            _ = queue.inner.notify.notified() => {}
                        }
                    }
                    None => queue.inner.notify.notified().await,
                }
                let due = queue.take_due();
                // 同一窗口里到期的服务器并发下发（最多 MAX_CONCURRENT_APPLIES
                // 台），逐台 await 会让两台坏节点的 30s ACK 超时串行叠加。
                // 顺序无要求；每台仍各自保留版本 / 状态 / 错误。
                let results = futures_util::stream::iter(due)
                    .map(|(server_id, batch)| {
                        let state = state.clone();
                        async move {
                            let result = process_batch(&state, &server_id, &batch.base_url).await;
                            (server_id, batch, result)
                        }
                    })
                    .buffer_unordered(MAX_CONCURRENT_APPLIES)
                    .collect::<Vec<_>>()
                    .await;
                for (server_id, batch, result) in results {
                    let failed = result.is_err();
                    let retry = match &result {
                        Err(failure) => batch.attempts < MAX_RETRIES && !failure.is_deterministic(),
                        Ok(_) => false,
                    };
                    for waiter in batch.waiters {
                        let _ = waiter.send(result.clone());
                    }
                    if failed {
                        tracing::error!(
                            server_id,
                            attempts = batch.attempts,
                            retry,
                            deterministic = !retry && batch.attempts < MAX_RETRIES,
                            "写路径 apply 失败"
                        );
                        state.enforcement.mark_server_dirty(&server_id);
                        if retry {
                            let mut pending = queue
                                .inner
                                .pending
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            pending.entry(server_id).or_insert_with(|| PendingBatch {
                                deadline: Instant::now() + queue.inner.window,
                                base_url: batch.base_url.clone(),
                                waiters: Vec::new(),
                                attempts: batch.attempts + 1,
                            });
                            queue.inner.notify.notify_one();
                        }
                    }
                }
            }
        });
    }

    /// 手动「应用配置」：如果这台服务器有排队中的写入批次，立即取出来应用，
    /// 并把结果交给所有等待中的写请求；没有排队批次时返回 `None`，调用方走
    /// 原来的同步 apply 路径。
    pub async fn flush_now(
        &self,
        state: &AppState,
        server_id: &str,
        base_url: &str,
    ) -> Option<Result<ApplyConfirmation, ApplyFailure>> {
        let batch = {
            let mut pending = self
                .inner
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            pending.remove(server_id)
        }?;
        let result = process_batch(state, server_id, base_url).await;
        let failed = result.is_err();
        for waiter in batch.waiters {
            let _ = waiter.send(result.clone());
        }
        if failed {
            state.enforcement.mark_server_dirty(server_id);
        }
        Some(result)
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.inner
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|batch| batch.deadline)
            .min()
    }

    fn take_due(&self) -> Vec<(String, PendingBatch)> {
        let now = Instant::now();
        let mut pending = self
            .inner
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let due: Vec<String> = pending
            .iter()
            .filter(|(_, batch)| batch.deadline <= now)
            .map(|(server_id, _)| server_id.clone())
            .collect();
        due.into_iter()
            .filter_map(|server_id| pending.remove(&server_id).map(|batch| (server_id, batch)))
            .collect()
    }
}

async fn process_batch(
    state: &AppState,
    server_id: &str,
    base_url: &str,
) -> Result<ApplyConfirmation, ApplyFailure> {
    let server = match pierwave_domain::repo::servers::find_by_id(&state.db.pool, server_id).await {
        Ok(server) => server,
        Err(error) => {
            let message = format!("读取服务器失败，无法下发配置：{error}");
            return Err(ApplyFailure {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "apply.failed",
                params: Some(serde_json::json!({ "server_id": server_id })),
                message: message.clone(),
                target: Some(Box::new(ApplyTargetFailure {
                    server_id: server_id.to_string(),
                    server_name: None,
                    config_version: None,
                    apply_status: None,
                    apply_error: message,
                })),
            });
        }
    };
    let confirmation =
        match desired::apply_and_confirm(state, &server, base_url, state.apply_ack_timeout).await {
            Ok(confirmation) => confirmation,
            Err(error) => {
                let mut failure = ApplyFailure::from(error);
                failure.target = Some(Box::new(ApplyTargetFailure {
                    server_id: server.id.clone(),
                    server_name: Some(server.name.clone()),
                    config_version: Some(server.config_version),
                    apply_status: None,
                    apply_error: failure.message.clone(),
                }));
                desired::record_local_apply_failure(state, &server, &failure.message).await;
                return Err(failure);
            }
        };
    if let Some(apply_error) = &confirmation.apply_error {
        let status = confirmation.apply_status.as_deref().unwrap_or("failed");
        let message =
            format!("配置已保存，但应用失败 / config saved but apply failed: {apply_error}");
        tracing::error!(
            server = %server.name,
            version = confirmation.version,
            status,
            apply_error = %apply_error,
            "写路径 apply 被 Agent 拒绝，响应带出原始错误"
        );
        return Err(ApplyFailure {
            status: StatusCode::BAD_GATEWAY,
            code: "apply.failed",
            params: Some(serde_json::json!({
                "server_id": server_id,
                "server_name": server.name,
                "version": confirmation.version,
                "status": status,
                "apply_error": apply_error,
            })),
            message,
            target: Some(Box::new(ApplyTargetFailure {
                server_id: server.id.clone(),
                server_name: Some(server.name.clone()),
                config_version: Some(confirmation.version),
                apply_status: Some(status.to_string()),
                apply_error: apply_error.clone(),
            })),
        });
    }
    Ok(confirmation)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pierwave_domain::Db;

    #[test]
    fn deterministic_port_preflight_errors_are_not_retried() {
        for message in [
            "[agent.port_preflight] port 443 is already in use",
            "port_preflight: port 8443 occupied",
            "listen tcp :443: bind: address already in use",
            "Address in use (port 443)",
        ] {
            assert!(
                is_deterministic_apply_error(message),
                "确定性失败应跳过自动重试：{message}"
            );
        }
        for message in [
            "xray failed health check: connection refused",
            "invalid request user id",
            "apply config failed: context deadline exceeded",
        ] {
            assert!(
                !is_deterministic_apply_error(message),
                "瞬时失败仍必须自动重试：{message}"
            );
        }
    }

    async fn state_with_servers(
        count: usize,
        window: Duration,
        ack: Duration,
    ) -> (AppState, Vec<String>) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let state = AppState::new(db, "web/dist")
            .with_write_apply_window(window)
            .with_apply_ack_timeout(ack);
        let mut ids = Vec::new();
        for index in 0..count {
            let (server, _) = pierwave_domain::repo::servers::create(
                &state.db.pool,
                &format!("edge-{index}"),
                &format!("203.0.113.{}", 20 + index),
                "external",
            )
            .await
            .unwrap();
            ids.push(server.id);
        }
        (state, ids)
    }

    /// 同一个去抖窗口里到期的多台服务器必须并发下发：两台都等满 400ms
    /// ACK 超时时，总耗时应约 400ms，而不是串行的 800ms。
    #[tokio::test]
    async fn due_servers_are_applied_concurrently() {
        let (state, ids) =
            state_with_servers(2, Duration::from_millis(20), Duration::from_millis(400)).await;
        let _subscriptions: Vec<_> = ids.iter().map(|id| state.hub.subscribe(id)).collect();
        let started = tokio::time::Instant::now();
        let receivers: Vec<_> = ids
            .iter()
            .map(|id| {
                state
                    .write_apply
                    .enqueue(&state, id, "http://127.0.0.1:8787")
            })
            .collect();
        let results = futures_util::future::join_all(receivers).await;
        let elapsed = started.elapsed();
        for result in results {
            let confirmation = result
                .expect("队列不应关闭")
                .expect("超时只应 pending，不应报错");
            assert!(confirmation.pending, "无 Agent ACK 时必须 pending");
            assert!(!confirmation.applied);
        }
        assert!(
            elapsed < Duration::from_millis(700),
            "两台应并发等待，实际 {elapsed:?}（串行会 >= 800ms）"
        );
    }

    /// 并发上限生效：超过上限的服务器排队等待，不会一次性全部同时下发。
    #[tokio::test]
    async fn concurrent_apply_is_bounded_by_the_configured_limit() {
        let (state, ids) = state_with_servers(
            MAX_CONCURRENT_APPLIES + 2,
            Duration::from_millis(20),
            Duration::from_millis(300),
        )
        .await;
        let _subscriptions: Vec<_> = ids.iter().map(|id| state.hub.subscribe(id)).collect();
        let started = tokio::time::Instant::now();
        let receivers: Vec<_> = ids
            .iter()
            .map(|id| {
                state
                    .write_apply
                    .enqueue(&state, id, "http://127.0.0.1:8787")
            })
            .collect();
        let _ = futures_util::future::join_all(receivers).await;
        let elapsed = started.elapsed();
        // 第一批 MAX 台并行 300ms，剩余 2 台再一波 300ms。
        assert!(
            elapsed >= Duration::from_millis(500),
            "超过并发上限的批次必须排队，实际 {elapsed:?}"
        );
    }
}
