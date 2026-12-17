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
use serde_json::Value;
use tokio::sync::{oneshot, Notify};
use tokio::time::Instant;

use crate::error::AppError;
use crate::routes::desired::{self, ApplyConfirmation};
use crate::state::AppState;

/// 自动重试次数（不含首次）。
pub const MAX_RETRIES: u8 = 3;

/// 一次失败：保留 HTTP 状态码 / 稳定错误码 / 参数，便于多个等待者共享。
#[derive(Debug, Clone)]
pub struct ApplyFailure {
    pub status: StatusCode,
    pub code: &'static str,
    pub params: Option<Value>,
    pub message: String,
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
                for (server_id, batch) in due {
                    let result = process_batch(&state, &server_id, &batch.base_url).await;
                    let failed = result.is_err();
                    let retry = failed && batch.attempts < MAX_RETRIES;
                    for waiter in batch.waiters {
                        let _ = waiter.send(result.clone());
                    }
                    if failed {
                        tracing::error!(
                            server_id,
                            attempts = batch.attempts,
                            retry,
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
            return Err(ApplyFailure {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "apply.failed",
                params: Some(serde_json::json!({ "server_id": server_id })),
                message: format!("读取服务器失败，无法下发配置：{error}"),
            });
        }
    };
    let confirmation =
        match desired::apply_and_confirm(state, &server, base_url, state.apply_ack_timeout).await {
            Ok(confirmation) => confirmation,
            Err(error) => {
                let failure = ApplyFailure::from(error);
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
        });
    }
    Ok(confirmation)
}
