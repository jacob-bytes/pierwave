// 设置页的 `json!` 字段较多（用户 Bot 新增三项后达到宏递归上限）；
// 只放宽本 crate 的宏递归深度，不影响运行时行为。
#![recursion_limit = "256"]

mod alerts;
mod api_token;
mod app;
mod audit;
mod auth;
mod csrf;
mod embedded_web;
mod enforcement;
mod error;
mod etag;
mod fx;
mod geo;
mod login_audit;
mod login_watch;
mod nic;
mod outbound;
mod public_rates;
mod remote_backup;
mod routes;
mod scheduler;
mod session_touch;
mod startup;
mod state;
mod static_cache;
mod target_guard;
mod tcping;
mod telegram_bot;
mod throttle;
mod tunnel_cert;
mod updates;
mod user_telegram;
mod verify_xray;
mod webdav;
#[cfg(test)]
mod webdav_fake;
mod write_apply;

use std::net::SocketAddr;

use anyhow::Context;
use pierwave_domain::backup::{self, RestoreOutcome};
use pierwave_domain::Db;

use crate::state::AppState;

/// 开发构建（debug）的默认日志级别：主控与 `tower_http` 保留 debug，
/// 其余依赖只打 info，避免后台轮询把终端刷满。
const DEBUG_LOG_FILTER: &str = "info,pierwave_master=debug,tower_http=debug";

/// 生产构建（release）的默认日志级别：只打 info。
///
/// 概览 / 心跳 / 订阅等路径在 debug 下会按请求打日志，生产里既慢又吵；
/// 排障时用 `PIERWAVE_LOG` 或 `RUST_LOG` 显式覆盖，不需要重新编译。
const RELEASE_LOG_FILTER: &str = "info";

/// 未设置环境变量时的默认过滤器。`debug_build` 显式传入，
/// 测试才能同时锁定 debug 与 release 两个默认值。
fn default_log_filter(debug_build: bool) -> &'static str {
    if debug_build {
        DEBUG_LOG_FILTER
    } else {
        RELEASE_LOG_FILTER
    }
}

/// 日志过滤器优先级：`PIERWAVE_LOG` → `RUST_LOG` → 构建类型默认值。
///
/// 空串 / 纯空白视为未设置。`lookup` 由调用方注入（生产里是 `std::env::var`），
/// 单测不污染进程环境。
fn log_filter_from<F>(debug_build: bool, lookup: F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    for key in ["PIERWAVE_LOG", "RUST_LOG"] {
        if let Some(value) = lookup(key).filter(|value| !value.trim().is_empty()) {
            return value;
        }
    }
    default_log_filter(debug_build).to_string()
}

/// `pierwave-master` 只有启动服务与少量显式子命令；位置参数写错时应拒绝启动。
///
/// 旧行为会忽略未知参数直接启动：误敲 `pierwave-master status` 会在当前目录
/// 初始化一套新 DB / `secret.key` / 初始管理员口令（Wave 0-D-07 实测误触）。
/// 返回 `Some(message)` 表示应报错退出；不带参数返回 `None`（正常启动）。
fn reject_unknown_cli_args(args: &[String]) -> Option<String> {
    if args.len() <= 1 {
        return None;
    }
    let extra = args[1..].join(" ");
    if args[1..].iter().any(|arg| arg == "status") {
        return Some(
            "`pierwave-master status` 不是子命令；本命令不会启动主控。查看服务状态请用 \
             `systemctl status pierwave-master` 或安装脚本的 `status`。 / \
             `status` is not a subcommand; the master was not started. Use \
             `systemctl status pierwave-master` or the installer's `status`."
                .to_string(),
        );
    }
    Some(format!(
        "未知参数：{extra}。本命令不会启动主控。可用入口：--version、--schema-compat、\
         verify-xray、sign-release、verify-release、--derive-reality-key；不带参数才启动服务。 / \
         Unknown arguments: {extra}. The master was not started. Supported entry points: \
         --version, --schema-compat, verify-xray, sign-release, verify-release, \
         --derive-reality-key; start the service with no arguments."
    ))
}

/// 进程级 umask 收紧到 0077：主控自己创建的所有文件默认只有属主可读写。
///
/// 之前 SQLite 的 `VACUUM INTO` 备份快照、`-journal` 旁路文件以及恢复临时文件
/// 按默认 umask 可能先以 0644 落盘，再由 `fs_security` 收紧——中间存在一个
/// 虽短但真实的可读窗口（Wave 0-D-06 / Wave 1-D-01）。在 `main` 最开头设置
/// umask 后，内核在 `open(2)` 时就按 0600 创建，`fs_security` 的显式 chmod 继续
/// 保留作为兜底（并覆盖已有宽权限文件）。只在 Unix 生效；其它平台保持原行为。
#[cfg(unix)]
fn restrict_process_umask() {
    // SAFETY: `umask(2)` 只修改当前进程的文件创建掩码，无指针/并发内存安全前提。
    unsafe {
        libc::umask(0o077);
    }
}

#[cfg(not(unix))]
fn restrict_process_umask() {}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    restrict_process_umask();
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--version" || arg == "-V") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }

    // 升级兼容性探测：安装器在替换/重启前调用，决定回滚是否可以保留数据库。
    // 输出 compatible | breaking；旧版本不认识该参数时会启动主控，安装器按
    // “无法判断”处理（fail safe）。
    if args.iter().any(|arg| arg == "--schema-compat") {
        println!(
            "{}",
            if pierwave_domain::SCHEMA_BREAKING_WITH_PREVIOUS {
                "breaking"
            } else {
                "compatible"
            }
        );
        return Ok(());
    }

    // 真机验证辅助子命令（scripts/verify-xray.sh 与 bootstrap 使用）：
    //   pierwave-master verify-xray combos|case|client-case ...
    // 自包含：bootstrap 只下载脚本与 master 二进制，不需要源码树或 cargo。
    if args.get(1).map(String::as_str) == Some("verify-xray") {
        if let Err(error) = verify_xray::run_cli(&args[2..]) {
            anyhow::bail!("{error}");
        }
        return Ok(());
    }

    // 运维/验证用的小工具入口：
    //   pierwave-master --derive-reality-key <base64-private-key>
    // 用真实 Xray 的 `xray x25519 -i` 对照，确认我们的公钥反推没有算错。
    if let Some(pos) = args.iter().position(|arg| arg == "--derive-reality-key") {
        let private = args
            .get(pos + 1)
            .context("用法: pierwave-master --derive-reality-key <base64-private-key>")?;
        match pierwave_domain::reality::public_key_from_private(private) {
            Some(public) => {
                println!("{public}");
                return Ok(());
            }
            None => anyhow::bail!("无法解析该私钥"),
        }
    }

    // 发布相关的小工具（CI 与安装脚本使用）：
    //   pierwave-master sign-release <私钥 base64 或环境变量 PIERWAVE_RELEASE_SIGNING_KEY> <清单> <签名输出>
    //   pierwave-master verify-release <清单> <签名> [公钥 base64]
    if let Some(pos) = args.iter().position(|arg| arg == "sign-release") {
        let secret = args
            .get(pos + 1)
            .cloned()
            .or_else(|| std::env::var("PIERWAVE_RELEASE_SIGNING_KEY").ok())
            .context("缺少签名私钥：参数或 PIERWAVE_RELEASE_SIGNING_KEY")?;
        let manifest_path = args.get(pos + 2).context("缺少清单路径")?;
        let out_path = args.get(pos + 3).context("缺少签名输出路径")?;
        let manifest = std::fs::read_to_string(manifest_path).context("读取清单失败")?;
        let signature = pierwave_domain::release::sign_manifest(&secret, &manifest)?;
        std::fs::write(out_path, format!("{signature}\n"))?;
        eprintln!("signature written to {out_path}");
        return Ok(());
    }
    if let Some(pos) = args.iter().position(|arg| arg == "verify-release") {
        let manifest_path = args.get(pos + 1).context("缺少清单路径")?;
        let sig_path = args.get(pos + 2).context("缺少签名路径")?;
        let manifest = std::fs::read_to_string(manifest_path).context("读取清单失败")?;
        let signature = std::fs::read_to_string(sig_path).context("读取签名失败")?;
        let public = args
            .get(pos + 3)
            .cloned()
            .unwrap_or_else(|| pierwave_domain::release::embedded_public_key().to_string());
        pierwave_domain::release::verify_manifest(&manifest, &signature, &public)?;
        println!("ok");
        return Ok(());
    }

    // 主控没有 `status` 之类的子命令：未知位置参数必须在启动前拒绝。
    // 旧行为会忽略参数并直接启动主控——误敲 `pierwave-master status` 时会在
    // 当前目录初始化一份全新 DB/secret.key/admin 口令，既造成困惑也存在安全
    // 风险（Wave 0-D-07 实测误触）。这里明确报错并给出正确查看状态的方式。
    if let Some(message) = reject_unknown_cli_args(&args) {
        anyhow::bail!("{message}");
    }

    let debug_build = cfg!(debug_assertions);
    let log_filter = log_filter_from(debug_build, |key| std::env::var(key).ok());
    let env_filter = tracing_subscriber::EnvFilter::try_new(&log_filter).unwrap_or_else(|error| {
        eprintln!(
            "日志过滤器 `{log_filter}` 无效（{error}），改用默认值 {} / invalid log filter, \
             falling back to the default",
            default_log_filter(debug_build)
        );
        tracing_subscriber::EnvFilter::new(default_log_filter(debug_build))
    });
    tracing_subscriber::fmt().with_env_filter(env_filter).init();

    // 启动时打印生效的 XFF 信任策略；配置写错会在日志里明确回落为「只信回环」。
    routes::auth::init_trusted_proxies();

    let db_url = std::env::var("PIERWAVE_DB")
        .unwrap_or_else(|_| "sqlite://data/pierwave.db?mode=rwc".into());
    // 恢复 / 导出 / `backup/info` 必须共用一个上限。启动复核 pending 时连接池
    // 还没建、AppState 还不存在，只能从同一组环境变量推导；稍后 AppState 也用
    // 这个函数，所以重启前后不会出现「上传 2 GiB 可以、启动复核按 512 MiB 拒」。
    let max_backup_bytes = state::max_backup_bytes_from_env();
    let addr: SocketAddr = std::env::var("PIERWAVE_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8787".into())
        .parse()
        .context("PIERWAVE_ADDR 不是合法地址")?;
    let web_dir = std::env::var("PIERWAVE_WEB_DIR").unwrap_or_else(|_| "web/dist".into());
    // `embed-web` 默认用编译期内嵌的 SPA；显式设置 PIERWAVE_WEB_DIR 时始终
    // 走文件系统覆盖（开发 / 自定义部署）。
    #[cfg(feature = "embed-web")]
    let use_embedded = embedded_web::should_embed(std::env::var_os("PIERWAVE_WEB_DIR").is_some());
    // 只读取一次：启动时的提前校验与 ensure_admin 使用同一个值。
    let admin_password = std::env::var("PIERWAVE_ADMIN_PASSWORD").ok();

    // 恢复必须在建连接池之前处理：池一旦打开就会持有旧数据库文件的 inode。
    // 校验失败只记日志并保留 `<db>.restore-pending`，主控照常启动。
    let db_path = Db::database_path(&db_url)?;
    let restore_outcome = match db_path.as_deref() {
        Some(path) => {
            // 上次崩溃/断电流下的明文临时库（上传、解压、压缩产物）不能一直留在
            // 磁盘上；只清理超时的本产品文件，正在进行的请求不受影响。
            let removed = backup::cleanup_stale_temp_files(path, backup::STALE_TEMP_MAX_AGE);
            if !removed.is_empty() {
                tracing::warn!(
                    files = removed.len(),
                    "已清理启动残留的备份临时文件 / cleaned stale backup temp files"
                );
            }
            // `.pre-restore-*` 是完整旧库（含证书私钥与密码哈希），只用于短期
            // 回滚；超过保留期就清掉，避免无限堆积。
            let expired =
                backup::cleanup_stale_pre_restore_files(path, backup::PRE_RESTORE_MAX_AGE);
            if !expired.is_empty() {
                tracing::info!(
                    files = expired.len(),
                    "已清理过期 pre-restore 回滚副本 / removed expired pre-restore copies"
                );
            }
            // 恢复必须在建连接池之前完成，且必须用**当前**主密钥复核候选库：
            // 上传后换 key / 手工放 pending 都会在这里被拦下。
            let outcome = if backup::pending_path(path).exists() {
                // 启动应用恢复失败（I/O、旧库损坏/0 字节、落位/权限失败）绝不能让
                // 主控起不来：领域层把预期失败转成 `Rejected`，这里再兜底捕获
                // 任何意外 `Err`，保留 pending 与旧库后继续启动。
                match pierwave_domain::secret_box::SecretKey::for_database(Some(path)) {
                    Ok(key) => match backup::apply_pending_restore_with_key_and_limit(
                        path,
                        &key,
                        max_backup_bytes,
                    )
                    .await
                    {
                        Ok(outcome) => outcome,
                        Err(error) => {
                            let reason = format!(
                                "应用待恢复备份失败（{error:#}）；已保留 pending 与当前数据库，\
                                 主控继续用旧库启动。 / Failed to apply the pending restore \
                                 ({error:#}); the pending file and the current database were kept \
                                 and the master continues with the old database.",
                            );
                            tracing::error!(
                                path = %path.display(),
                                error = %format!("{error:#}"),
                                "应用待恢复备份失败，保留 pending 并继续启动"
                            );
                            RestoreOutcome::Rejected { reason }
                        }
                    },
                    Err(error) => {
                        let reason = format!(
                            "无法读取主密钥复核待恢复备份（{error:#}）；已保留 pending，\
                             主控继续启动。 / Failed to load the master key to re-check the pending \
                             backup ({error:#}); the pending file was kept and the master continues \
                             starting.",
                        );
                        tracing::error!(
                            path = %path.display(),
                            error = %format!("{error:#}"),
                            "读取主密钥失败，保留 pending 并继续启动"
                        );
                        RestoreOutcome::Rejected { reason }
                    }
                }
            } else {
                RestoreOutcome::NoPending
            };
            Some(outcome)
        }
        None => None,
    };

    // 新建库时先校验初始管理员密码：太短就在建连接池之前退出，连库文件与
    // secret.key 都不创建。已有库不在这里校验——admin 已存在，环境变量本来
    // 就会被忽略，不能因为升级时残留的旧值让服务起不来。
    let fresh_database = db_path.as_deref().is_none_or(|path| !path.exists());
    if fresh_database {
        if let Some(plain) = admin_password.as_deref() {
            pierwave_domain::password::validate_bootstrap(plain).context(
                "PIERWAVE_ADMIN_PASSWORD 不合法：初始管理员密码至少 8 位 / \
                 invalid PIERWAVE_ADMIN_PASSWORD: the bootstrap admin password must be \
                 at least 8 characters",
            )?;
        }
    }

    let db = Db::connect(&db_url).await?;
    // 大库从 0087 升级时，迁移 0088 的三条索引不能在监听前同步建（992 万行
    // 7.15s，会挡住启动写）。这里只推迟 0088：其它迁移照常先跑，监听后由
    // `startup::spawn_capacity_index_build` 后台逐条建，保留期清理等索引就绪。
    let deferred_indexes = db
        .migrate_deferring_large_indexes(pierwave_domain::capacity_indexes::DEFER_MIN_DB_BYTES)
        .await?;

    // 启动时应用/拒绝恢复也要进审计；此时还没有登录用户，记系统审计。
    match restore_outcome {
        Some(RestoreOutcome::Applied {
            pending,
            previous,
            config_version,
            servers_bumped,
            warnings,
        }) => {
            let previous_display = previous
                .as_ref()
                .map(|path| path.display().to_string())
                .unwrap_or_else(|| "-".to_string());
            tracing::warn!(
                pending = %pending.display(),
                previous = %previous_display,
                config_version = config_version.unwrap_or(0),
                servers_bumped,
                warnings = warnings.len(),
                "已应用待恢复的数据库备份；旧库已保留为 pre-restore 文件"
            );
            for warning in &warnings {
                tracing::warn!(warning = %warning, "恢复应用告警");
            }
            audit::record_system(
                &db.pool,
                "backup.restore.apply",
                "backup",
                serde_json::json!({
                    "result": "applied",
                    "pending": pending.display().to_string(),
                    "previous": previous.map(|path| path.display().to_string()),
                    "config_version": config_version,
                    "servers_bumped": servers_bumped,
                    "warnings": warnings,
                }),
            )
            .await;
        }
        Some(RestoreOutcome::Rejected { reason }) => {
            let pending = db_path
                .as_ref()
                .map(|path| backup::pending_path(path).display().to_string())
                .unwrap_or_default();
            tracing::error!(
                pending = %pending,
                reason = %reason,
                "待恢复的数据库备份校验失败，未替换当前库；文件保留待人工处理"
            );
            audit::record_system(
                &db.pool,
                "backup.restore.apply",
                "backup",
                serde_json::json!({
                    "result": "rejected",
                    "pending": pending,
                    "reason": reason,
                }),
            )
            .await;
        }
        Some(RestoreOutcome::NoPending) | None => {}
    }

    if let Some(generated) = db.ensure_admin(admin_password).await? {
        report_generated_admin_password(db_path.as_deref(), &generated);
    }

    #[cfg(feature = "embed-web")]
    let state = if use_embedded {
        AppState::new_embedded(db)
    } else {
        AppState::new(db, &web_dir)
    };
    #[cfg(not(feature = "embed-web"))]
    let state = AppState::new(db, &web_dir);
    // 升级兼容：迁移 0101 之前成功应用的服务器没有「实际运行」凭据快照，后台
    // 用当前确认成功的状态补一份，避免首次重置失败时订阅拿不到旧 UUID。
    {
        let backfill_state = state.clone();
        tokio::spawn(async move {
            crate::routes::desired::bootstrap_all_applied_credential_plans(&backfill_state).await;
        });
    }
    // 流量日汇总（概览的读模型）：升级老库 / 恢复备份 / 绕过触发器批量导入后
    // 校验一次，不一致就全量重建。全表求和随历史线性变慢，必须放到后台，
    // 不能挡在 `axum::serve` 前面；失败只 warn，下一次重启再试。
    let _traffic_rollup_check = startup::spawn_traffic_rollup_check(state.db.pool.clone());
    // 历史成员规则清理：新 SSRF 门禁上线前可能已存在指向本机 / 链路本地 /
    // 元数据的启用规则，启动时扫描并停用（只动非管理员属主；DNS 解析在后台
    // 进行，不阻塞监听；幂等，失败只 warn）。
    let _legacy_member_targets = startup::spawn_legacy_member_target_cleanup(state.clone());
    let _legacy_member_billing = startup::spawn_legacy_member_billing_restore(state.clone());
    // 每日重置：每小时检查一次，启动后立即跑第一轮。
    let _reset_task = scheduler::spawn_daily_reset(state.clone());
    // 过期会话清理：每小时一轮，启动时先跑一次。
    let _session_purge = scheduler::spawn_session_purge(state.clone());
    // 断流：流量上报实时标记 + 每 5 分钟过期对账，统一交给去抖 worker 收敛。
    let _enforce_worker = enforcement::spawn_worker(state.clone());
    let _enforce_reconcile = scheduler::spawn_enforcement_reconcile(state.clone());
    // 待确认断流事件清理：每小时一轮，超过 7 天或服务器已删除的 pending 标 expired。
    let _enforce_pending_sweep = scheduler::spawn_enforcement_pending_sweep(state.clone());
    let _failed_apply_retry = scheduler::spawn_failed_apply_retry(state.clone());
    let _upgrade_sweep = scheduler::spawn_upgrade_sweep(state.clone());
    // 心跳超时巡检：每 60 秒扫一次 last_seen_at，假死/黑洞连接的服务器标离线并告警。
    let _heartbeat_watchdog = scheduler::spawn_heartbeat_watchdog(state.clone());
    // 批量 Agent 升级：每 10 秒推进一步（只读写数据库，与单台升级共用触发逻辑）。
    let _upgrade_batch_runner = scheduler::spawn_upgrade_batch_runner(state.clone());
    // 探针采样：每 1 分钟把服务器状态与健康字段落一行，公开状态页由此聚合。
    let _server_samples = scheduler::spawn_server_samples(state.clone());
    // 公开实时速率：每秒聚合一次 Agent 的网卡帧并广播给公开 WS（不落库）。
    let _public_rates = public_rates::spawn(state.clone());
    // 异常检测：每 1 分钟（与采样错开 30 秒）检查持续高 CPU 与连接暴涨并告警。
    let _server_anomaly = scheduler::spawn_server_anomaly(state.clone());
    // 指标 rollup：每 5 分钟把 1 分钟采样压成 5m / 60m 行，供管理端 30/90 天历史。
    let _server_metric_rollups = scheduler::spawn_server_metric_rollups(state.clone());
    // 转发流量：每 60 秒把 Agent 心跳的累计计数器差值计入日表与用户套餐。
    let _forward_traffic = scheduler::spawn_forward_traffic_sampler(state.clone());
    // 版本更新检测：启动后先跑一次，之后按设置间隔（默认 6 小时）检查 GitHub Releases。
    let _update_check = scheduler::spawn_update_check(state.clone());
    // 自动汇率：启动后立即检查一次（缺失/超过 24h 才真抓），之后每 6 小时检查。
    // 抓取在后台任务里，接口不可达也只记 warn，绝不影响启动与设置读取。
    let _fx_rates = fx::spawn(state.clone());
    // 主控国家自动探测：启动时一次、之后每 24 小时一次；失败保留上次结果。
    // 默认开启，`master_geo_auto = false` 时完全不发出站请求。
    let _master_geo = geo::spawn(state.clone());
    // 异地备份：每 60 秒看一次设置，到点把备份 PUT 到 WebDAV。
    let _remote_backup = scheduler::spawn_remote_backup(state.clone());
    // API Token 的 last_used_at：每 10 秒把内存缓冲批量写回一次库。
    let _api_token_usage = scheduler::spawn_api_token_usage_flush(state.clone());
    // 管理员 Telegram Bot：默认关闭；每 30 秒读一次设置，启停/改配置自动生效。
    // 所有失败都只 warn，启动阶段不因 Bot 配置问题失败。
    let _telegram_bot = telegram_bot::spawn(state.clone());
    // 面向用户的独立 Telegram Bot：默认关闭；开启后长轮询 /start、/stop，
    // outbox worker 每 15 秒投递续费与安全通知。所有失败都只 warn。
    let _user_telegram = user_telegram::spawn(state.clone());
    // 每日续费扫描：按 7/3/1 天阈值入队，outbox 唯一键保证同一阈值只发一次。
    let _renewal_scan = scheduler::spawn_user_renewal(state.clone());
    // 订阅泄露周期扫描：每 15 分钟扫有 leak 偏好且已绑定 Telegram 的用户，
    // 与拉取后检查共用按日去重，不影响订阅拉取。
    let _leak_scan = scheduler::spawn_leak_alert_scan(state.clone());
    let listener = tokio::net::TcpListener::bind(addr).await?;
    #[cfg(feature = "embed-web")]
    if use_embedded {
        tracing::info!(
            "listening on http://{addr}, web = embedded (web/dist compiled in; set PIERWAVE_WEB_DIR to override)"
        );
    } else {
        tracing::info!("listening on http://{addr}, web dir = {web_dir}");
    }
    #[cfg(not(feature = "embed-web"))]
    tracing::info!("listening on http://{addr}, web dir = {web_dir}");
    // 监听之后才启动索引后台构建：推迟的 0088 在这里补齐，启动到监听之间
    // 不再有 7s 的同步 DDL。保留期清理等它放行，避免缺索引时从头扫描。
    let (index_ready_tx, index_ready_rx) = tokio::sync::watch::channel(false);
    let _capacity_indexes = startup::spawn_capacity_index_build(
        state.db.pool.clone(),
        deferred_indexes,
        index_ready_tx,
    );
    // 容量保留期清理：索引就绪后先跑一轮，之后每日一轮；撞到 5s / 100 块
    // 预算时 5s 后续跑，不会一次占住写锁 43s。
    let _retention = scheduler::spawn_retention_cleanup(state.clone(), index_ready_rx);
    // WAL 被动 checkpoint：每 5 分钟一次，低写入时也及时把已提交页写回主库；
    // 失败只 warn，不改变 synchronous=NORMAL 的断电持久性窗口。
    let _wal_checkpoint = scheduler::spawn_wal_checkpoint(state.clone());
    let app = app::router(state);
    // 开启 ConnectInfo，登录限流在拿不到 X-Forwarded-For 时回落到真实对端 IP。
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// 初始管理员随机密码的输出方式。
///
/// **绝不把明文密码写进结构化日志 / stdout / stderr**（journald、容器日志、
/// 日志采集会长期留存）。优先写到数据目录下的 `initial-admin-password`
/// （0600，与数据库同目录），日志只记录文件路径；只有数据库在内存里或文件
/// 写失败、且 stderr 是交互终端时才直接打印，非交互场景宁可报错也不输出明文。
fn report_generated_admin_password(db_path: Option<&std::path::Path>, generated: &str) {
    let interactive = std::io::IsTerminal::is_terminal(&std::io::stderr());
    report_generated_admin_password_with(db_path, generated, interactive);
}

fn report_generated_admin_password_with(
    db_path: Option<&std::path::Path>,
    generated: &str,
    interactive: bool,
) {
    let dir = db_path
        .and_then(std::path::Path::parent)
        .filter(|dir| !dir.as_os_str().is_empty());
    if let Some(dir) = dir {
        let path = dir.join("initial-admin-password");
        match pierwave_domain::fs_security::write_private_file(
            &path,
            format!("{generated}\n").as_bytes(),
        ) {
            Ok(()) => {
                tracing::warn!(
                    path = %path.display(),
                    "已创建初始管理员 admin；随机密码已写入该 0600 文件（仅本机可读，登录后请立刻修改并删除该文件）"
                );
                return;
            }
            Err(error) => {
                tracing::error!(
                    path = %path.display(),
                    %error,
                    "写入初始管理员密码文件失败"
                );
            }
        }
    }
    if interactive {
        // 仅交互终端：帮助本机开发者 / 手动运行者拿到初始密码，不进入日志管道。
        eprintln!("已创建初始管理员 admin，随机密码：{generated}（请立刻修改）");
    } else {
        tracing::error!(
            "已创建初始管理员 admin，但无法写入密码文件且当前不是交互终端；未输出明文密码。请设置 PIERWAVE_ADMIN_PASSWORD 后重建管理员或重置密码"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_defaults_to_info_and_debug_keeps_http_debug() {
        assert_eq!(default_log_filter(false), "info");
        assert_eq!(default_log_filter(true), DEBUG_LOG_FILTER);
        assert!(DEBUG_LOG_FILTER.contains("pierwave_master=debug"));
        assert!(DEBUG_LOG_FILTER.contains("tower_http=debug"));
    }

    #[test]
    fn explicit_log_env_overrides_the_build_default() {
        let filter = log_filter_from(false, |key| match key {
            "PIERWAVE_LOG" => Some("warn".into()),
            "RUST_LOG" => Some("debug".into()),
            _ => None,
        });
        assert_eq!(filter, "warn", "PIERWAVE_LOG 必须优先于 RUST_LOG");
    }

    #[test]
    fn rust_log_still_overrides_and_blank_values_fall_back() {
        assert_eq!(
            log_filter_from(false, |key| (key == "RUST_LOG")
                .then(|| "info,pierwave=debug".into())),
            "info,pierwave=debug"
        );
        assert_eq!(
            log_filter_from(false, |key| (key == "PIERWAVE_LOG")
                .then(|| "   ".to_string())),
            "info"
        );
        assert_eq!(log_filter_from(true, |_| None), DEBUG_LOG_FILTER);
    }

    #[test]
    fn unknown_cli_arguments_are_rejected_before_starting() {
        let argv = |rest: &[&str]| -> Vec<String> {
            std::iter::once("pierwave-master")
                .chain(rest.iter().copied())
                .map(str::to_string)
                .collect()
        };
        assert!(
            reject_unknown_cli_args(&argv(&[])).is_none(),
            "无参数应正常启动"
        );
        // `status` 是最容易误敲的：必须提示正确命令，且绝不能启动主控/建库。
        let status = reject_unknown_cli_args(&argv(&["status"])).expect("status 必须被拒绝");
        assert!(status.contains("不是子命令"), "{status}");
        assert!(
            status.contains("systemctl status pierwave-master"),
            "{status}"
        );
        assert!(status.contains("not a subcommand"), "{status}");
        // 其它未知参数同样拒绝，并列出可用入口。
        let unknown =
            reject_unknown_cli_args(&argv(&["--serve", "typo"])).expect("未知参数必须被拒绝");
        assert!(unknown.contains("未知参数"), "{unknown}");
        assert!(unknown.contains("--serve typo"), "{unknown}");
        assert!(unknown.contains("--schema-compat"), "{unknown}");
        assert!(
            unknown.contains("start the service with no arguments"),
            "{unknown}"
        );
    }

    /// Round6 P2-8：随机初始管理员密码只写入 0600 文件（日志只给路径），
    /// 绝不把明文写进结构化日志 / 非交互 stdout/stderr。
    #[test]
    fn generated_admin_password_is_written_privately_and_never_logged() {
        use std::sync::{Arc, Mutex};

        use tracing_subscriber::layer::SubscriberExt;

        #[derive(Clone, Default)]
        struct CapturedLogs(Arc<Mutex<Vec<String>>>);

        struct FieldVisitor {
            fields: Vec<String>,
        }

        impl tracing::field::Visit for FieldVisitor {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.fields.push(format!("{}={value:?}", field.name()));
            }

            fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                self.fields.push(format!("{}={value}", field.name()));
            }
        }

        struct LogCaptureLayer(CapturedLogs);

        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LogCaptureLayer {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _context: tracing_subscriber::layer::Context<'_, S>,
            ) {
                let mut visitor = FieldVisitor { fields: Vec::new() };
                event.record(&mut visitor);
                self.0
                     .0
                    .lock()
                    .expect("log capture poisoned")
                    .push(visitor.fields.join(" "));
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "pierwave-initial-admin-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("pierwave.db");
        let password = "Init-Admin-Password-9f3c";

        // 文件型数据库：密码写入与数据库同目录的 0600 文件，日志只出现路径。
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::registry().with(LogCaptureLayer(logs.clone()));
        tracing::subscriber::with_default(subscriber, || {
            report_generated_admin_password_with(Some(&db_path), password, false);
        });
        let password_file = dir.join("initial-admin-password");
        let content = std::fs::read_to_string(&password_file).unwrap();
        assert_eq!(content.trim_end(), password, "文件里必须是可登录的明文密码");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&password_file)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "初始密码文件必须是 0600");
        }
        let captured = logs.0.lock().unwrap().join("\n");
        assert!(
            !captured.contains(password),
            "结构化日志绝不能包含明文密码：{captured}"
        );
        assert!(
            captured.contains("initial-admin-password"),
            "日志应只给出密码文件路径：{captured}"
        );

        // 内存库且非交互终端：无法落盘时只能报错，不能把明文写进日志。
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::registry().with(LogCaptureLayer(logs.clone()));
        tracing::subscriber::with_default(subscriber, || {
            report_generated_admin_password_with(None, password, false);
        });
        let captured = logs.0.lock().unwrap().join("\n");
        assert!(
            !captured.contains(password),
            "非交互且无法写文件时也不能把明文写进日志：{captured}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
