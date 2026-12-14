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
use pierwave_domain::forwards;
use sqlx::SqlitePool;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::state::AppState;
use crate::target_guard;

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

/// 历史成员规则目标清理的结果（启动任务日志与测试断言共用）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct LegacyTargetCleanup {
    pub scanned: usize,
    pub disabled: usize,
}

/// 启动时扫描历史成员转发/链目标，停用仍指向禁止地址的规则。
///
/// 这是给「新 SSRF 门禁上线前已存在的成员规则」补的一次性清洗：只处理属主
/// 存在且不是管理员的启用规则，管理员规则（含无属主的）永远跳过。目标判断
/// 与成员写入路径同一口径：
///
/// * 字面量 IP：只拒绝 [`forwards::is_forbidden_target_ip`]（loopback /
///   unspecified / link-local / multicast，含云元数据 169.254.169.254）；
///   RFC1918 / ULA 字面量仍是既有内网转发用法，保持不动；
/// * 主机名：解析成功且命中禁止范围或私有/共享网段才视为违规；解析失败 /
///   超时按未知处理并保留规则（不能因为一次 DNS 抖动清掉正常规则）。
///
/// 命中的规则被**停用**（`enabled = 0`），不删除、不改端口与其它字段；写库
/// 条件再次限定「仍启用 + 属主仍是非管理员 + 目标未变」，避免与用户并发编辑
/// 互相覆盖。任务只在启动时跑一次，幂等（重复执行不会再次改行），失败只记录
/// 日志，不阻止服务启动。管理员可在改好目标后重新启用。
pub fn spawn_legacy_member_target_cleanup(state: AppState) -> JoinHandle<()> {
    tokio::spawn(async move {
        match cleanup_legacy_member_targets(&state).await {
            Ok(report) if report.disabled > 0 => tracing::warn!(
                scanned = report.scanned,
                disabled = report.disabled,
                "已停用历史成员规则中指向本机/链路本地/元数据等禁止地址的目标"
            ),
            Ok(report) => tracing::debug!(
                scanned = report.scanned,
                "历史成员规则目标检查完成，无需停用"
            ),
            Err(error) => tracing::warn!(
                error = %error,
                "历史成员规则目标检查失败，服务继续运行"
            ),
        }
    })
}

/// 真正执行历史成员目标清理；单独暴露给启动测试，不必起 HTTP。
pub(crate) async fn cleanup_legacy_member_targets(
    state: &AppState,
) -> anyhow::Result<LegacyTargetCleanup> {
    let targets =
        pierwave_domain::repo::legacy_member_targets::list_enabled_member_targets(&state.db.pool)
            .await?;
    let mut report = LegacyTargetCleanup {
        scanned: targets.len(),
        disabled: 0,
    };
    for target in targets {
        if !member_target_is_forbidden(state, &target.target_host, target.target_port).await {
            continue;
        }
        let changed = pierwave_domain::repo::legacy_member_targets::disable_member_rule(
            &state.db.pool,
            &target.kind,
            &target.rule_id,
            &target.target_host,
            target.target_port,
            pierwave_domain::repo::now(),
        )
        .await?;
        if !changed {
            continue;
        }
        report.disabled += 1;
        tracing::warn!(
            kind = %target.kind,
            rule_id = %target.rule_id,
            rule_name = %target.name,
            target = %format!("{}:{}", target.target_host, target.target_port),
            owner = %target.owner_user_id,
            "历史成员规则目标指向禁止地址，已停用"
        );
        crate::audit::record_system(
            &state.db.pool,
            "member_rule.disable_legacy_target",
            &target.rule_id,
            serde_json::json!({
                "kind": target.kind,
                "name": target.name,
                "target_host": target.target_host,
                "target_port": target.target_port,
                "owner_user_id": target.owner_user_id,
            }),
        )
        .await;
    }
    Ok(report)
}

/// 成员目标是否命中当前写路径禁止的范围（字面量 / 解析结果同一口径）。
async fn member_target_is_forbidden(state: &AppState, host: &str, port: i64) -> bool {
    let host = host.trim();
    if host.is_empty() {
        return false;
    }
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        // 与成员写路径一致：字面量 RFC1918 / ULA 仍是允许的内网转发用法。
        return forwards::is_forbidden_target_ip(ip);
    }
    match state.target_guard.resolve(host, port, false).await {
        target_guard::Resolved::Addresses(addresses) => {
            target_guard::first_forbidden(&addresses).is_some()
                || target_guard::first_private(&addresses).is_some()
        }
        target_guard::Resolved::Failed(_) => false,
    }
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

    use pierwave_domain::repo;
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

    fn forward_input(name: &str, port: i64, target: &str) -> repo::forwards::NewForward {
        repo::forwards::NewForward {
            name: name.into(),
            listen_port: port,
            target_host: target.into(),
            target_port: 443,
            enabled: true,
            count_traffic: true,
            engine: "native".into(),
            protocol: "tcp".into(),
            proxy_protocol: false,
        }
    }

    fn chain_input(name: &str, target: &str) -> repo::chains::NewChain {
        repo::chains::NewChain {
            name: name.into(),
            target_host: target.into(),
            target_port: 443,
            enabled: true,
            engine: "native".into(),
            protocol: "tcp".into(),
            proxy_protocol: false,
            transport: "none".into(),
            tunnel_security: "tls".into(),
            groups: Vec::new(),
        }
    }

    /// 历史成员违规目标清理：只停用非管理员属主、仍启用且指向禁止地址的
    /// 转发/链；管理员规则与正常目标不动；重复执行幂等。
    #[tokio::test]
    async fn legacy_member_target_cleanup_disables_only_member_violations() {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        let admin = repo::users::create(
            &db.pool,
            repo::users::NewUser {
                username: "admin".into(),
                password: "devpass123".into(),
                role: "admin".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id;
        let member = repo::users::create(
            &db.pool,
            repo::users::NewUser {
                username: "member".into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap()
        .id;
        let server = repo::servers::create(&db.pool, "hk-1", "203.0.113.7", "external")
            .await
            .unwrap()
            .0
            .id;
        let state = AppState::new(db, "web/dist");

        // 成员违规：IPv4 loopback、云元数据 link-local、带方括号的 IPv6 loopback。
        let member_loop = repo::forwards::create_owned(
            &state.db.pool,
            &server,
            forward_input("loop", 22001, "127.0.0.1"),
            &member,
            10,
        )
        .await
        .unwrap();
        let member_metadata = repo::forwards::create_owned(
            &state.db.pool,
            &server,
            forward_input("metadata", 22002, "169.254.169.254"),
            &member,
            10,
        )
        .await
        .unwrap();
        let member_ipv6 = repo::forwards::create_owned(
            &state.db.pool,
            &server,
            forward_input("ipv6", 22003, "[::1]"),
            &member,
            10,
        )
        .await
        .unwrap();
        // 正常成员规则、管理员账号拥有的规则、无属主（管理员创建）规则。
        let member_ok = repo::forwards::create_owned(
            &state.db.pool,
            &server,
            forward_input("ok", 22004, "1.1.1.1"),
            &member,
            10,
        )
        .await
        .unwrap();
        let admin_owned = repo::forwards::create_owned(
            &state.db.pool,
            &server,
            forward_input("admin-owned", 22005, "127.0.0.1"),
            &admin,
            10,
        )
        .await
        .unwrap();
        let admin_created = repo::forwards::create(
            &state.db.pool,
            &server,
            forward_input("admin-created", 22006, "127.0.0.1"),
        )
        .await
        .unwrap();
        let member_chain = repo::chains::create_owned(
            &state.db.pool,
            chain_input("member-chain", "169.254.169.254"),
            "tpl",
            &member,
            10,
        )
        .await
        .unwrap();
        let member_chain_ok = repo::chains::create_owned(
            &state.db.pool,
            chain_input("member-chain-ok", "1.1.1.1"),
            "tpl",
            &member,
            10,
        )
        .await
        .unwrap();
        let admin_chain = repo::chains::create_owned(
            &state.db.pool,
            chain_input("admin-chain", "127.0.0.1"),
            "tpl",
            &admin,
            10,
        )
        .await
        .unwrap();

        let report = cleanup_legacy_member_targets(&state).await.unwrap();
        // 启用成员规则 = 4 条转发 + 2 条链；管理员的两条转发/链不在扫描内。
        assert_eq!(report.scanned, 6, "{report:?}");
        assert_eq!(report.disabled, 4, "{report:?}");

        for (forward, expected) in [
            (&member_loop, false),
            (&member_metadata, false),
            (&member_ipv6, false),
            (&member_ok, true),
            (&admin_owned, true),
            (&admin_created, true),
        ] {
            let current = repo::forwards::find_by_id(&state.db.pool, &forward.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(current.enabled, expected, "forward={}", forward.name);
        }
        for (chain, expected) in [
            (&member_chain, false),
            (&member_chain_ok, true),
            (&admin_chain, true),
        ] {
            let current = repo::chains::find_by_id(&state.db.pool, &chain.chain.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                current.chain.enabled, expected,
                "chain={}",
                chain.chain.name
            );
        }

        // 幂等：再次启动只看到剩余启用的成员规则，不再改任何行。
        let again = cleanup_legacy_member_targets(&state).await.unwrap();
        assert_eq!(again.scanned, 2, "只应剩正常成员转发/链");
        assert_eq!(again.disabled, 0);
        let admin_owned_after = repo::forwards::find_by_id(&state.db.pool, &admin_owned.id)
            .await
            .unwrap()
            .unwrap();
        assert!(admin_owned_after.enabled, "管理员规则在清理后必须保持启用");
    }
}
