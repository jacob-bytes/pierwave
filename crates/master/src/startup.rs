//! 启动阶段的非阻塞一致性检查。
//!
//! 流量日汇总（`traffic_rollup`）的一致性校验要对比原始账本与汇总表的全表
//! 求和。这个开销随历史线性增长：200 台服务器、较长历史时约 0.9 s，再大就
//! 更久。它**不能**在 `axum::serve` 之前同步执行，否则每次重启都要先等完整
//! 扫描才能接流量。
//!
//! 这里把它扔进后台任务：`tokio::spawn` 立即返回，监听端口随即 bind；检查
//! 失败只 `warn`，绝不阻止服务启动。一致性检查本身幂等，失败后下一次重启
//! 会再次尝试；汇总读模型即使短暂滞后，也只影响概览的流量数字，不影响原始
//! 账本与计费。

use std::future::Future;

use sqlx::SqlitePool;
use tokio::task::JoinHandle;

/// 后台校验流量日汇总；返回的 handle 只为测试/关闭时等待，生产里不 join。
pub fn spawn_traffic_rollup_check(pool: SqlitePool) -> JoinHandle<()> {
    spawn_check(
        async move { pierwave_domain::repo::traffic_rollup::ensure_backfilled(&pool).await },
    )
}

/// 通用的后台检查外壳：`check` 立即被 spawn，调用方不被它阻塞。
///
/// 单独抽出来是为了能用一个人为变慢的 future 测试「spawn 不阻塞启动」，
/// 不必真的造一个几百万行的账本。
pub(crate) fn spawn_check<F>(check: F) -> JoinHandle<()>
where
    F: Future<Output = anyhow::Result<bool>> + Send + 'static,
{
    tokio::spawn(async move {
        match check.await {
            Ok(true) => {
                tracing::info!("流量日汇总已全量回填 / traffic daily rollup rebuilt");
            }
            Ok(false) => {
                tracing::debug!("流量日汇总一致 / traffic daily rollup is consistent");
            }
            Err(error) => {
                // 只 warn：汇总只是概览读模型，坏掉不能把主控拦在启动阶段。
                tracing::warn!(
                    error = %error,
                    "后台校验流量日汇总失败，服务继续运行 / background traffic rollup check failed, continuing"
                );
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::{Duration, Instant};

    use pierwave_domain::Db;
    use tokio::sync::oneshot;

    /// 启动路径上的调用必须立即返回；检查本身可以慢。
    #[tokio::test]
    async fn spawning_the_check_never_blocks_startup() {
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let started = Instant::now();
        let handle = spawn_check(async move {
            // 模拟全表求和：在 release 之前一直不完成。
            let _ = release_rx.await;
            Ok::<_, anyhow::Error>(true)
        });
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "spawn 必须立即返回，实际耗时 {:?}",
            started.elapsed()
        );
        assert!(
            !handle.is_finished(),
            "检查还没完成时不能同步等它，否则启动会被阻塞"
        );

        release_tx.send(()).expect("后台任务仍在等待");
        handle.await.expect("后台检查不能 panic");
    }

    /// 检查失败只记录 warn，不能把错误抛回启动流程。
    #[tokio::test]
    async fn check_failure_is_swallowed() {
        let handle = spawn_check(async {
            Err::<bool, _>(anyhow::anyhow!("模拟全表求和失败 / simulated failure"))
        });
        handle
            .await
            .expect("失败的检查必须被后台任务吞掉，不能影响启动");
    }

    /// 真实数据库走一遍：空库是一致的，检查正常结束，不做任何重建。
    #[tokio::test]
    async fn consistent_database_check_finishes_in_background() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let handle = spawn_traffic_rollup_check(db.pool.clone());
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("一致性检查必须在 5 秒内结束")
            .expect("后台任务不能 panic");
        // 池仍可用：检查没有把连接弄坏。
        assert!(pierwave_domain::repo::servers::list(&db.pool).await.is_ok());
    }
}
