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

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use serde_json::Value;
use tokio::sync::{oneshot, Notify, Semaphore};
use tokio::time::Instant;

use crate::error::AppError;
use crate::routes::desired::{self, ApplyConfirmation, ApplyTargetFailure};
use crate::state::AppState;

/// 自动重试次数（不含首次）。首次失败已经把结果交给等待者；只保留一次
/// 后台重试收敛瞬态失败，避免失败服务器把后续写入拖过 45s 前端超时。
pub const MAX_RETRIES: u8 = 1;

/// 同一批到期服务器并发下发的上限（16）。
///
/// 全服写路径在 20+ 台服务器且部分 ACK 慢时，旧上限 4 会把 30s ACK 超时
/// 串行叠加成多波并超过前端 45s 超时；16 让绝大多数服务器在一波内完成，
/// 剩余部分由 [`crate::routes::desired`] 的总等待上限收敛为 pending。
pub const MAX_CONCURRENT_APPLIES: usize = 16;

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
    // 网卡不可用（未上报 / 网卡不存在 / 没有可用地址）是主控侧渲染阻断：
    // 不是同一份配置能修好的瞬时错误，但接口到达 / 地址恢复后可以自愈，
    // 交给周期自愈按退避重试；写队列自身不再立即重试。
    if lower.contains("server.nic_address_unavailable") {
        return true;
    }
    lower.contains("address in use") || lower.contains("address already in use")
}

impl ApplyFailure {
    /// 落库用的失败原文：保留稳定 code 标记，供周期自愈识别可恢复的渲染
    /// 阻断（`server.nic_address_unavailable`）；展示层 `display_apply_error`
    /// 会剥掉 `[server.*]` 标记。
    pub fn record_error_text(&self) -> String {
        if self.code == "server.nic_address_unavailable" {
            format!("[{}] {}", self.code, self.message)
        } else {
            self.message.clone()
        }
    }

    /// 只有可外部恢复的确定性失败（端口占用 / 网卡地址未就绪）才进入周期自愈。
    pub fn is_retryable_render_block(&self) -> bool {
        self.code == "server.nic_address_unavailable"
    }

    pub fn is_deterministic(&self) -> bool {
        if self.is_retryable_render_block() {
            return true;
        }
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
    /// 转成 HTTP 错误前清洗管理员展示文案：内部标记 / 早期上报样板句
    /// 不进响应。`params.apply_error` 原值已经用于重试分类（`is_deterministic`），
    /// DB / 日志里的原文也不变。
    pub fn into_app_error(self) -> AppError {
        let params = self.params.map(|mut params| {
            if let Some(Value::String(error)) = params.get_mut("apply_error") {
                let cleaned = crate::routes::desired::display_apply_error(error);
                *error = cleaned;
            }
            params
        });
        AppError::Coded {
            status: self.status,
            code: self.code,
            params,
            message: crate::routes::desired::display_apply_error(&self.message),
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

#[derive(Default)]
struct QueueState {
    pending: HashMap<String, PendingBatch>,
    /// 已被取出、尚未结束的服务器。同一台服务器的下一批写入必须等上一批
    /// 结束（ACK / 超时 / 失败重试都算）后再取出，不能并发下发两份配置。
    running: HashSet<String>,
}

struct Inner {
    state: Mutex<QueueState>,
    notify: Notify,
    window: Duration,
    started: AtomicBool,
    /// 全局并发上限。每个到期服务器的独立任务在执行前先取得一个许可，
    /// 超过上限的任务在自己那里等待，绝不占住 worker。
    concurrency: Semaphore,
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
                state: Mutex::new(QueueState::default()),
                notify: Notify::new(),
                window,
                started: AtomicBool::new(false),
                concurrency: Semaphore::new(MAX_CONCURRENT_APPLIES),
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
        self.enqueue_after(state, server_id, base_url, Duration::ZERO)
    }

    /// 带额外合并延迟的入队。
    ///
    /// 用于订阅凭据重置：首次重置把同一台服务器的批次推迟到 `delay` 后，
    /// 窗口内其余重置并入同一批，只按最新库状态下发一次。普通写入（delay=0）
    /// 加入已有批次时仍遵循自己的短窗口，不会因为排队中的重置而被拖慢 30 秒。
    /// 返回值即使被丢弃，批次也会照常执行；需要等待的调用方仍可 await。
    pub fn enqueue_after(
        &self,
        state: &AppState,
        server_id: &str,
        base_url: &str,
        delay: Duration,
    ) -> oneshot::Receiver<Result<ApplyConfirmation, ApplyFailure>> {
        let (tx, rx) = oneshot::channel();
        let now = Instant::now();
        {
            let mut queue_state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let deadline = now + self.inner.window.max(delay);
            match queue_state.pending.get_mut(server_id) {
                Some(batch) => {
                    // 普通写路径加入排队中的重置批次时，允许把自己的短窗口
                    // 作为截止时间；重置加入已有批次则只合并不顺延。
                    if delay.is_zero() {
                        batch.deadline = batch.deadline.min(deadline);
                    }
                    batch.base_url = base_url.to_string();
                    batch.waiters.push(tx);
                }
                None => {
                    queue_state.pending.insert(
                        server_id.to_string(),
                        PendingBatch {
                            deadline,
                            base_url: base_url.to_string(),
                            waiters: vec![tx],
                            attempts: 0,
                        },
                    );
                }
            }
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
                // worker 只做到期取出与 spawn：每台服务器的 ACK 等待、超时、
                // 重试都在各自任务里完成。绝不 await 整批结果，所以一台慢 /
                // 超时服务器不会阻塞之后到期的健康服务器。
                for (server_id, batch) in queue.take_due() {
                    let task_queue = queue.clone();
                    let task_state = state.clone();
                    tokio::spawn(async move {
                        let _permit = task_queue
                            .inner
                            .concurrency
                            .acquire()
                            .await
                            .expect("write_apply semaphore is never closed");
                        let result = process_batch(&task_state, &server_id, &batch.base_url).await;
                        task_queue.complete_batch(&task_state, &server_id, batch, result);
                    });
                }
            }
        });
    }

    /// 一次独立任务的收尾：分发给本轮等待者、记录失败 / 排队重试，并释放
    /// 该服务器的 in-flight 标记（让在飞期间排队的下一批可以接着处理）。
    fn complete_batch(
        &self,
        state: &AppState,
        server_id: &str,
        batch: PendingBatch,
        result: Result<ApplyConfirmation, ApplyFailure>,
    ) {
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
            state.enforcement.mark_server_dirty(server_id);
        }
        {
            let mut queue_state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // 在飞期间同一服务器的新写入已经排了一个批次时，不覆盖它（新写入
            // 仍按自己的窗口去抖）；没有新写入才把失败批次重新排进重试。
            if failed && retry && !queue_state.pending.contains_key(server_id) {
                queue_state.pending.insert(
                    server_id.to_string(),
                    PendingBatch {
                        deadline: Instant::now() + self.inner.window,
                        base_url: batch.base_url.clone(),
                        waiters: Vec::new(),
                        attempts: batch.attempts + 1,
                    },
                );
            }
            queue_state.running.remove(server_id);
        }
        self.inner.notify.notify_one();
    }

    /// 手动「应用配置」：如果这台服务器有排队中的写入批次，立即取出来应用，
    /// 并把结果交给所有等待中的写请求；没有排队批次时返回 `None`，调用方走
    /// 原来的同步 apply 路径。该服务器正在执行上一批时不抢跑，交给原路径。
    pub async fn flush_now(
        &self,
        state: &AppState,
        server_id: &str,
        base_url: &str,
    ) -> Option<Result<ApplyConfirmation, ApplyFailure>> {
        let batch = {
            let mut queue_state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if queue_state.running.contains(server_id) {
                return None;
            }
            let batch = queue_state.pending.remove(server_id)?;
            queue_state.running.insert(server_id.to_string());
            batch
        };
        let result = process_batch(state, server_id, base_url).await;
        let failed = result.is_err();
        for waiter in batch.waiters {
            let _ = waiter.send(result.clone());
        }
        if failed {
            state.enforcement.mark_server_dirty(server_id);
        }
        {
            let mut queue_state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            queue_state.running.remove(server_id);
        }
        self.inner.notify.notify_one();
        Some(result)
    }

    fn next_deadline(&self) -> Option<Instant> {
        let queue_state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue_state
            .pending
            .iter()
            .filter(|(server_id, _)| !queue_state.running.contains(*server_id))
            .map(|(_, batch)| batch.deadline)
            .min()
    }

    fn take_due(&self) -> Vec<(String, PendingBatch)> {
        let now = Instant::now();
        let mut queue_state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let due: Vec<String> = queue_state
            .pending
            .iter()
            .filter(|(server_id, batch)| {
                batch.deadline <= now && !queue_state.running.contains(*server_id)
            })
            .map(|(server_id, _)| server_id.clone())
            .collect();
        let mut taken = Vec::with_capacity(due.len());
        for server_id in due {
            if let Some(batch) = queue_state.pending.remove(&server_id) {
                queue_state.running.insert(server_id.clone());
                taken.push((server_id, batch));
            }
        }
        taken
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
                desired::record_local_apply_failure(state, &server, &failure.record_error_text())
                    .await;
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
        assert!(
            is_deterministic_apply_error("[server.nic_address_unavailable] 服务器尚未上报网卡列表"),
            "网卡地址未就绪属于可外部恢复的确定性阻断：交给周期自愈重试"
        );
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

    /// 一台服务器早已在等 ACK（最坏 30s）时，之后到期的健康服务器仍要马上
    /// 独立下发并完成：worker 不能 await 上一批，否则健康写入会被慢服务器
    /// 的 ACK 超时拖住（旧实现表现为整批屏障）。
    #[tokio::test]
    async fn a_slow_server_does_not_block_a_later_healthy_server() {
        use pierwave_proto::MasterMessage;

        const BASE: &str = "http://127.0.0.1:8787";
        let (state, ids) =
            state_with_servers(2, Duration::from_millis(30), Duration::from_millis(800)).await;
        let mut slow_sub = state.hub.subscribe(&ids[0]);
        let mut healthy_sub = state.hub.subscribe(&ids[1]);

        // 1) 慢服务器先到期，进入等待 ACK 的独立任务（永远不回）。
        let slow_rx = state.write_apply.enqueue(&state, &ids[0], BASE);
        let MasterMessage::Desired(slow_desired) = slow_sub.receiver.recv().await.unwrap() else {
            panic!("expected desired state for slow server");
        };
        assert_eq!(slow_desired.version, 1);

        // 2) 此时再写健康服务器：它应在一个窗口后独立下发，而不是等慢服务器 800ms 超时。
        let started = tokio::time::Instant::now();
        let healthy_rx = state.write_apply.enqueue(&state, &ids[1], BASE);
        let MasterMessage::Desired(healthy_desired) =
            tokio::time::timeout(Duration::from_millis(400), healthy_sub.receiver.recv())
                .await
                .expect("健康服务器必须能独立到期，不能被慢批次的 ACK 等待阻塞")
                .unwrap()
        else {
            panic!("expected desired state for healthy server");
        };
        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: ids[1].clone(),
            version: healthy_desired.version,
            status: "ok".to_string(),
            error: None,
        });
        let healthy = tokio::time::timeout(Duration::from_millis(400), healthy_rx)
            .await
            .expect("健康服务器应尽快拿到确认")
            .expect("队列不应关闭")
            .expect("健康服务器应 confirmed");
        assert!(healthy.applied, "健康服务器必须 applied");
        assert_eq!(
            healthy.version, healthy_desired.version,
            "健康服务器的版本必须对应本次下发的 Desired"
        );
        assert!(
            started.elapsed() < Duration::from_millis(400),
            "健康写入被慢服务器阻塞了：{:?}",
            started.elapsed()
        );

        // 3) 慢服务器最终按自己的 ACK 超时变成 pending，版本仍是它那一份。
        let slow = slow_rx.await.expect("队列不应关闭").expect("超时不是失败");
        assert!(slow.pending && !slow.applied);
        assert_eq!(slow.version, slow_desired.version);
    }

    /// 同一台服务器上一批还在等 ACK 时，新的写入必须先排队；等前一批结束后
    /// 才下发下一版本，不能同时跑两份配置、也不能丢掉第二次写入。
    #[tokio::test]
    async fn a_running_server_queues_the_next_write_instead_of_duplicating_it() {
        use pierwave_proto::MasterMessage;

        const BASE: &str = "http://127.0.0.1:8787";
        let (state, ids) =
            state_with_servers(1, Duration::from_millis(20), Duration::from_millis(800)).await;
        let mut sub = state.hub.subscribe(&ids[0]);

        let first_rx = state.write_apply.enqueue(&state, &ids[0], BASE);
        let MasterMessage::Desired(first_desired) = sub.receiver.recv().await.unwrap() else {
            panic!("expected first desired state");
        };
        // 第一批在等 ACK 期间再次写入：只排队，不能并发下发第二个 Desired。
        let second_rx = state.write_apply.enqueue(&state, &ids[0], BASE);
        assert!(
            tokio::time::timeout(Duration::from_millis(160), sub.receiver.recv())
                .await
                .is_err(),
            "同一服务器在上一批未结束时不能有第二份并发 apply"
        );

        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: ids[0].clone(),
            version: first_desired.version,
            status: "ok".to_string(),
            error: None,
        });
        let first = first_rx
            .await
            .expect("队列不应关闭")
            .expect("First apply should confirm");
        assert!(first.applied);
        assert_eq!(first.version, first_desired.version);

        let MasterMessage::Desired(second_desired) =
            tokio::time::timeout(Duration::from_millis(400), sub.receiver.recv())
                .await
                .expect("上一批结束后应继续处理排队的第二次写入")
                .unwrap()
        else {
            panic!("expected second desired state");
        };
        assert!(
            second_desired.version > first_desired.version,
            "第二次下发必须是新版本：first={} second={}",
            first_desired.version,
            second_desired.version
        );
        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: ids[0].clone(),
            version: second_desired.version,
            status: "ok".to_string(),
            error: None,
        });
        let second = second_rx
            .await
            .expect("队列不应关闭")
            .expect("Second apply should confirm");
        assert!(second.applied);
        assert_eq!(second.version, second_desired.version);

        assert!(
            tokio::time::timeout(Duration::from_millis(120), sub.receiver.recv())
                .await
                .is_err(),
            "不应有重复任务 / 第三次下发"
        );
    }

    /// 多服务器 lenient 写响应：`apply_failures` 与 `apply_targets` 对每台服务器
    /// 各出现一次（server 顺序稳定、版本 / 状态 / 原始错误一致），成功的服务器
    /// 不会被漏掉；失败只记一条，不会因重试或并发调度重复。
    #[tokio::test]
    async fn lenient_response_lists_each_server_once_with_matching_versions_and_errors() {
        use pierwave_proto::MasterMessage;

        const RAW: &str = "[agent.apply.port_preflight] xray 入站端口预检失败: 端口 20050 已被占用 / address in use";
        const SHOWN: &str = "xray 入站端口预检失败: 端口 20050 已被占用 / address in use";
        let (state, ids) =
            state_with_servers(2, Duration::from_millis(30), Duration::from_millis(500)).await;
        let mut ok_sub = state.hub.subscribe(&ids[0]);
        let mut fail_sub = state.hub.subscribe(&ids[1]);

        let ok_state = state.clone();
        let ok_server = ids[0].clone();
        let ok_responder = tokio::spawn(async move {
            let MasterMessage::Desired(desired) = ok_sub.receiver.recv().await.unwrap() else {
                panic!("expected desired state for the healthy server");
            };
            let _ = ok_state.apply_events.send(crate::state::ApplyEvent {
                server_id: ok_server,
                version: desired.version,
                status: "ok".to_string(),
                error: None,
            });
        });
        let fail_state = state.clone();
        let fail_server = ids[1].clone();
        let fail_responder = tokio::spawn(async move {
            let MasterMessage::Desired(desired) = fail_sub.receiver.recv().await.unwrap() else {
                panic!("expected desired state for the failing server");
            };
            let _ = fail_state.apply_events.send(crate::state::ApplyEvent {
                server_id: fail_server,
                version: desired.version,
                status: "failed".to_string(),
                error: Some(RAW.to_string()),
            });
        });

        let headers = axum::http::HeaderMap::new();
        let confirmation = desired::write_apply_servers_lenient(&state, &headers, &ids)
            .await
            .expect("lenient write path must not return an HTTP error");
        ok_responder.await.unwrap();
        fail_responder.await.unwrap();

        let value = desired::with_write_fields(serde_json::json!({"ok": true}), &confirmation);
        let failures = value["apply_failures"].as_array().unwrap();
        assert_eq!(failures.len(), 1, "{value}");
        assert_eq!(failures[0]["server_id"], ids[1].as_str(), "{value}");
        assert_eq!(failures[0]["apply_error"], SHOWN, "{value}");
        assert!(
            !failures[0]["apply_error"]
                .as_str()
                .unwrap()
                .contains("[agent."),
            "响应展示不带内部标记：{value}"
        );
        assert_eq!(failures[0]["apply_status"], "failed", "{value}");

        let targets = value["apply_targets"].as_array().unwrap();
        assert_eq!(targets.len(), 2, "每台服务器各一个 apply_target：{value}");
        let target_ids: Vec<&str> = targets
            .iter()
            .map(|target| target["server_id"].as_str().unwrap())
            .collect();
        assert_eq!(
            target_ids,
            ids.iter().map(String::as_str).collect::<Vec<_>>()
        );
        let ok_target = targets
            .iter()
            .find(|t| t["server_id"] == ids[0].as_str())
            .unwrap();
        let fail_target = targets
            .iter()
            .find(|t| t["server_id"] == ids[1].as_str())
            .unwrap();
        assert_eq!(ok_target["apply_status"], "ok", "{value}");
        assert_eq!(
            ok_target["config_version"], confirmation.targets[0].config_version,
            "{value}"
        );
        assert_eq!(
            fail_target["apply_status"], failures[0]["apply_status"],
            "{value}"
        );
        assert_eq!(
            fail_target["config_version"], failures[0]["config_version"],
            "{value}"
        );
        assert_eq!(
            fail_target["apply_error"], failures[0]["apply_error"],
            "{value}"
        );
        assert_eq!(value["applied"], false, "{value}");
        assert_eq!(value["apply_status"], "partial", "{value}");
    }

    /// 合并窗口里的多个等待者共享**同一个**失败结果；失败批次只自动重试一次，
    /// 重试成功后不再产生更多 Desired（不会有重复任务 / 重复失败通知）。
    #[tokio::test]
    async fn coalesced_waiters_share_one_failure_and_the_batch_retries_once() {
        use pierwave_proto::MasterMessage;

        const BASE: &str = "http://127.0.0.1:8787";
        const RAW: &str = "xray failed health check: connection refused";
        let (state, ids) =
            state_with_servers(1, Duration::from_millis(30), Duration::from_millis(500)).await;
        let mut sub = state.hub.subscribe(&ids[0]);

        let first = state.write_apply.enqueue(&state, &ids[0], BASE);
        let second = state.write_apply.enqueue(&state, &ids[0], BASE);
        let MasterMessage::Desired(desired) = sub.receiver.recv().await.unwrap() else {
            panic!("expected desired state");
        };
        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: ids[0].clone(),
            version: desired.version,
            status: "failed".to_string(),
            error: Some(RAW.to_string()),
        });
        for receiver in [first, second] {
            let failure = receiver
                .await
                .expect("队列不应关闭")
                .expect_err("Agent 回报失败时写请求必须得到失败");
            assert!(failure.message.contains(RAW), "{}", failure.message);
            assert_eq!(failure.code, "apply.failed");
        }

        // 失败批次按自己的窗口重试一次；不会为两个等待者各排一个重试。
        let MasterMessage::Desired(retry) =
            tokio::time::timeout(Duration::from_millis(400), sub.receiver.recv())
                .await
                .expect("失败后应自动重试一次")
                .unwrap()
        else {
            panic!("expected retry desired state");
        };
        assert!(
            retry.version > desired.version,
            "重试必须 bump 新版本：first={} retry={}",
            desired.version,
            retry.version
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(160), sub.receiver.recv())
                .await
                .is_err(),
            "一次失败只能排一个重试任务"
        );
        let _ = state.apply_events.send(crate::state::ApplyEvent {
            server_id: ids[0].clone(),
            version: retry.version,
            status: "ok".to_string(),
            error: None,
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(160), sub.receiver.recv())
                .await
                .is_err(),
            "重试成功后不再有重复下发"
        );
    }

    /// 并发上限提升到 16：8 台服务器同时到期应并发等待 ACK，而不是按旧的 4
    /// 台上限串行成两波。
    #[tokio::test]
    async fn eight_due_servers_apply_in_one_concurrent_wave() {
        let (state, ids) =
            state_with_servers(8, Duration::from_millis(20), Duration::from_millis(500)).await;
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
        assert!(
            elapsed < Duration::from_millis(850),
            "8 台应在一波内并发等待（旧并发 4 会 >=1000ms），实际 {elapsed:?}"
        );
    }

    /// 全服 / 批量写等待有总上限：ACK 迟到时不把请求拖过前端超时，未完成
    /// 服务器按 pending 返回，后台批次继续发布并落库。
    #[tokio::test]
    async fn batch_wait_cap_returns_pending_while_background_continues() {
        use pierwave_proto::MasterMessage;

        let (state, ids) =
            state_with_servers(2, Duration::from_millis(10), Duration::from_secs(5)).await;
        let state = state.with_apply_batch_wait(Duration::from_millis(80));
        let mut subscriptions: Vec<_> = ids.iter().map(|id| state.hub.subscribe(id)).collect();
        let headers = axum::http::HeaderMap::new();
        let started = tokio::time::Instant::now();
        let confirmation = desired::write_apply_servers_lenient(&state, &headers, &ids)
            .await
            .expect("lenient 写路径不应返回 HTTP 错误");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "总等待上限必须先于单台 ACK 超时生效：{:?}",
            started.elapsed()
        );
        assert!(confirmation.pending, "未完成服务器必须返回 pending");
        assert!(!confirmation.applied);
        assert_eq!(
            confirmation.targets.len(),
            2,
            "未完成服务器也必须出现在 apply_targets 里"
        );
        assert!(
            confirmation
                .targets
                .iter()
                .all(|target| target.apply_status.is_none()),
            "pending 不能被伪装成失败或成功：{confirmation:?}"
        );

        // 后台批次仍在：每个服务器都收到 Desired 并推进 config_version。
        for (id, subscription) in ids.iter().zip(subscriptions.iter_mut()) {
            let message =
                tokio::time::timeout(Duration::from_secs(2), subscription.receiver.recv())
                    .await
                    .expect("后台必须继续下发")
                    .expect("hub 不应关闭");
            let MasterMessage::Desired(desired) = message else {
                panic!("expected Desired");
            };
            let row = pierwave_domain::repo::servers::find_by_id(&state.db.pool, id)
                .await
                .unwrap();
            assert!(row.config_version >= 1);
            assert_eq!(row.config_version, desired.version);
            let _ = state.apply_events.send(crate::state::ApplyEvent {
                server_id: id.clone(),
                version: desired.version,
                status: "ok".to_string(),
                error: None,
            });
        }
    }
}
