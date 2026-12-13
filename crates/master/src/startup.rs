//! 启动阶段的非阻塞后台工作：一致性检查与容量索引补齐。
//!
//! 流量日汇总（`traffic_rollup`）的一致性校验要对比原始账本与汇总表的全表
//! 求和。这个开销随历史线性增长：200 台服务器、较长历史时约 0.9 s，再大就
//! 更久。它**不能**在 `axum::serve` 之前同步执行，否则每次重启都要先等完整
//! 扫描才能接流量。迁移 0088 的三条容量索引同理：大库首次升级要 7.15 s，
//! 不能挡在监听前面。
//!
//! 这里把它们扔进后台任务：`tokio::spawn` 立即返回，监听端口随即 bind；
//! 检查失败只 `warn` / `error`，绝不阻止服务启动。两者都幂等，失败后下一次
//! 重启会再次尝试；汇总读模型即使短暂滞后，也只影响概览的流量数字，不影响
//! 原始账本与计费。索引补齐完成后通过 `watch` 放行保留期清理。

use std::future::Future;

use pierwave_domain::capacity_indexes::{self, EnsureReport};
use sqlx::SqlitePool;
use tokio::sync::watch;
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

/// 监听后补齐迁移 0088 的容量索引，并在结束（成功或失败）后放行保留期清理。
///
/// 大库首次升级时 `Db::migrate_deferring_large_indexes` 会把 0088 推迟：
/// 同步迁移先跑完其它版本，进程先 bind 端口，然后这里逐条
/// `CREATE INDEX IF NOT EXISTS`。`deferred` 只用于日志措辞；正常启动时
/// `ensure` 只做一次 `sqlite_master` 检查，几十微秒。
///
/// `ready` 在构建结束 **或失败** 后置 true：失败时清理也要继续（它按 5s /
/// 100 块预算跑，不会一次 43s）；卡死在这里会让保留期清理永远不执行。
pub fn spawn_capacity_index_build(
    pool: SqlitePool,
    deferred: bool,
    ready: watch::Sender<bool>,
) -> JoinHandle<()> {
    spawn_capacity_index_build_with(
        async move { capacity_indexes::ensure(&pool).await },
        deferred,
        ready,
    )
}

/// [`spawn_capacity_index_build`] 的可注入外壳，测试用慢 / 失败的 future
/// 验证「spawn 不阻塞启动」与「失败也放行清理」，不必真的造 992 万行。
pub(crate) fn spawn_capacity_index_build_with<F>(
    build: F,
    deferred: bool,
    ready: watch::Sender<bool>,
) -> JoinHandle<()>
where
    F: Future<Output = anyhow::Result<EnsureReport>> + Send + 'static,
{
    tokio::spawn(async move {
        if deferred {
            tracing::warn!(
                "升级库较大：迁移 0088 的 3 条容量索引将在监听后后台构建 / \
                 large upgrade: building the three 0088 indexes after listen"
            );
        }
        let started = std::time::Instant::now();
        match build.await {
            Ok(report) if report.built => tracing::info!(
                elapsed_ms = started.elapsed().as_millis(),
                recorded = report.recorded,
                "容量索引后台构建完成 / capacity indexes built"
            ),
            Ok(report) if report.recorded => tracing::info!(
                "容量索引已存在，迁移 0088 已补记为应用 / capacity indexes present, migration 0088 recorded"
            ),
            Ok(_) => tracing::debug!("容量索引已就绪 / capacity indexes ready"),
            Err(error) => tracing::error!(
                error = %error,
                "后台构建容量索引失败；保留期清理仍会继续但更慢，下次启动重试 / \
                 background capacity index build failed; retention continues and retries next boot"
            ),
        }
        let _ = ready.send(true);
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

    /// 索引构建与启动解耦：spawn 立即返回，构建完成前 `ready` 一直是 false
    /// （保留期清理会等它）。
    #[tokio::test]
    async fn spawning_the_index_build_never_blocks_startup() {
        let (ready_tx, ready_rx) = watch::channel(false);
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let started = Instant::now();
        let handle = spawn_capacity_index_build_with(
            async move {
                let _ = release_rx.await;
                Ok::<_, anyhow::Error>(EnsureReport::default())
            },
            true,
            ready_tx,
        );
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "spawn 必须立即返回，实际耗时 {:?}",
            started.elapsed()
        );
        assert!(!*ready_rx.borrow(), "构建还没开始就放行清理了");

        release_tx.send(()).expect("后台任务仍在等待");
        handle.await.expect("后台任务不能 panic");
        assert!(*ready_rx.borrow(), "构建结束后必须放行保留期清理");
    }

    /// 构建失败也必须放行清理：失败的索引只让清理变慢，卡住 `ready` 会让
    /// 清理永远不跑；下一次启动仍会重试（0088 还没有记账）。
    #[tokio::test]
    async fn index_build_failure_still_releases_retention() {
        let (ready_tx, ready_rx) = watch::channel(false);
        let handle = spawn_capacity_index_build_with(
            async {
                Err::<EnsureReport, _>(anyhow::anyhow!("模拟建索引失败 / simulated failure"))
            },
            true,
            ready_tx,
        );
        handle.await.expect("失败的构建必须被后台任务吞掉");
        assert!(*ready_rx.borrow(), "失败后也要放行清理，避免清理永久停摆");
    }
}
