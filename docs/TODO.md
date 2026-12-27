# 待办与已知缺口 / TODO and known gaps

> 最近一次对照仓库实际实现重写：2026-12-27（Round 1–6 收口）。只保留**仍未完成**的项；已完成的移到
> 文末「已完成（归档）」，不再逐项打勾。优先级从高到低排列，规模用 S / M / L 标注。
>
> **约定**：新增需求先写测试再写实现；面向用户的文案中英双语；版本号与发版时机由
> 项目所有者决定，协作者只提交代码与建议。
>
> **English.** Rewritten against the code as of 2026-12-27 (after rounds 1–6). Only unfinished work remains;
> completed items moved to the archive at the bottom without checkboxes. Priorities run high
> to low, with S/M/L size hints. Tests come before implementation, user-facing text is
> bilingual, and release timing belongs to the project owner.

架构边界（realm 进程模型、升级回滚/systemd 提交点、同主机双 Agent）的设计见
[ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md)。
Architecture boundary designs (realm process model, rollback/systemd commit point,
same-host dual agents) are in [ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md).

## P0 · 安全 / Security

### 1. 面板 TOTP 两步验证（S，暂缓）

> 所有者决定（2026-12-27）：TOTP 暂缓，先完成 Agent 升级稳定窗口并发布一版；
> 本项保留在待办中，待后续排期。 / Owner decision (2026-12-27): TOTP is deferred
> until after the Agent upgrade stability window and this release.

密码泄露即可接管面板，这是目前唯一的安全纵深缺口。实现时必须同时提供：

- 恢复码（一次性、哈希存储、可重新生成）；
- 服务端紧急关闭开关（环境变量或 CLI），避免管理员被锁死在门外；
- 可选开启，默认关闭；登录失败分类里新增独立的 `totp_required` / `totp_invalid` 原因，
  不要复用 `bad_password`（见 [SESSIONS.md](SESSIONS.md) §登录失败分类）。

验收：启用 TOTP 后密码正确但缺码不能登录；恢复码可且只能用一次；紧急开关能绕过 TOTP
但不会绕过密码。

> **English.** TOTP is not implemented. It needs one-time recovery codes, a server-side
> emergency off switch, and an opt-in default-off flow; login-failure reasons must be
> separate from `bad_password`. Acceptance: password-only login fails once enabled, each
> recovery code works once, and the emergency switch bypasses TOTP but never the password.

### 2. 依赖豁免复审：4 个 advisory（M）

`audit` job 仍默认阻塞（`AUDIT_BLOCKING=1`）。`.cargo/audit.toml` 当前显式豁免 **4 个**
上游暂无可用修复版本的告警（详见 [QUALITY.md](QUALITY.md) 第 3 节）；新增告警仍会让 CI 变红。

| 包（锁文件版本） | Advisory | 豁免理由 | 退出条件 |
|---|---|---|---|
| `libsqlite3-sys` 0.30.1 | RUSTSEC-2026-0459 | sqlx 的 `bundled` SQLite；需等 `sqlx` 升级到 `libsqlite3-sys >= 0.39` | sqlx 升级后移除 |
| `rsa` 0.9.10 | RUSTSEC-2023-0071（Marvin Attack） | 不在活跃依赖树（`cargo tree -i rsa` 为空），锁文件残留 | 能从锁文件移除或上游修复 |
| `curve25519-dalek` 4.1.3 | RUSTSEC-2026-0620（AVX-512 scalar 问题） | 已是最新兼容版 4.1.3，暂无修复版 | 上游发布修复版并升级 |
| `url` 2.5.8 | RUSTSEC-2026-0592（嵌套 origin 栈溢出） | 已是最新兼容版，暂无修复版 | 上游发布修复版并升级 |

**复审日期：2027-03-31。** 到期前逐项检查上游是否已有修复版本；能升级就升级并删除豁免，
不能升级则续期并在本节、`.cargo/audit.toml` 与 [QUALITY.md](QUALITY.md) 同步理由与新的复审
日期。不允许把 `AUDIT_BLOCKING` 长期改回 0 来绕过。npm 侧 4 个 moderate（`shadcn` 构建期
工具链）仍不触发阻塞阈值，但应随上游修复。

> **English.** The audit job still blocks by default (`AUDIT_BLOCKING=1`). `.cargo/audit.toml`
> explicitly exempts four advisories with no compatible fixed release (see [QUALITY.md](QUALITY.md)
> section 3); any new advisory still fails CI. **Next review: 2027-03-31.** Upgrade and drop an
> exemption as soon as a fix ships; otherwise renew it with the reason and new date recorded in this
> section, `.cargo/audit.toml` and [QUALITY.md](QUALITY.md). Do not permanently set
> `AUDIT_BLOCKING=0`. The four npm moderates are build-time `shadcn` tooling only and stay below
> the blocking threshold.

## P1 · 运维可靠性 / Operations

### 3. 证书外部签发 Webhook + 到期 / 磁盘告警（S）

现在只支持手动上传证书；`certificate::is_expiring` 已有「剩余天数」判定，但**没有**
`cert_expiring` 告警事件；磁盘也只有心跳上报的 `disk` 事实，没有使用率告警。要做：

- 接收 certbot / acme.sh / Certimate 推送证书的 Webhook（带单独 token、限流、审计）；
- 新增 `cert_expiring` 告警，在到期前 7 / 3 / 1 天通知，冷却去重；
- 新增磁盘使用率告警（例如数据分区 ≥ 85% 持续多个采样后提醒），冷却去重；
- 通知内容不得包含私钥或完整证书正文。

明确不做 ACME 自动签发（见文末「明确不做」）。

> **English.** Certificates are upload-only today. `certificate::is_expiring` exists, but
> there is no `cert_expiring` alert, and disk usage is only reported as a heartbeat fact with no
> alert. Add a token-protected webhook for external issuers, a 7/3/1-day expiry alert and a disk
> usage alert with cooldown; never include private keys or certificate bodies in notifications.
> ACME remains out of scope.

### 4. 告警每日摘要（S）

现有 11 类告警覆盖「坏了」与部分日常事件（登录失败、新 IP、订阅新客户端、CPU 持续高、
连接数突增），但没有日报。建议每天固定时间把「新增告警 / 已恢复 / 流量 / 到期」汇总成
一条消息，走现有通知渠道；摘要里不得包含订阅链接或密码。

> **English.** Alerting covers 11 event kinds but has no daily digest. Add one scheduled
> summary (new/recovered alerts, traffic, expiries) through the existing channels, without
> subscription links or passwords.

### 6. Docker 真机 + 反代 / HTTPS 验收（S）

CI 的 `docker` job 已经覆盖：多阶段构建（含 web build）、用真实 `docker compose` 起栈、
`127.0.0.1` 端口发布、`prepare-data` 的属主修复、`./data` bind mount 里出现 SQLite、
`/api/v1/health`、SPA 可访问、非 root 断言、Docker 自身 healthcheck（现为 `/api/v1/ready`）。**仍未覆盖**的是
真实公网部署形态：

- 宿主机 nginx / Caddy 反代 + TLS 后，`/api/agent/ws` 升级、真实 IP、`X-Forwarded-Proto`
  与 Agent 安装命令里的 `https://`；
- 容器重建 / `docker compose down` 后数据仍在（CI 只验证一次启动）；
- 非 1000 的宿主机用户 + 大 `agent-cache` 下 `prepare-data` 的耗时。

步骤见 [DEPLOY.md](DEPLOY.md) 的 Docker / 反代与 HTTPS 一节。

> **English.** CI already covers the image build (including the SPA), a real
> `docker compose` stack, loopback-only publishing, `prepare-data` ownership repair, a SQLite
> file in the `./data` bind mount, `/api/v1/health`, the SPA response, a non-root process and
> Docker's own healthcheck (now `/api/v1/ready`). Still unverified: a host nginx/Caddy TLS proxy (WebSocket upgrade,
> real client IP, `X-Forwarded-Proto`, `https://` install commands), data surviving container
> recreation, and `prepare-data` duration with a large `agent-cache` under a non-1000 host user.
> See [DEPLOY.md](DEPLOY.md).

## P2 · 可观测与转发 / Observability and forwarding

### 7. nftables 真实 DNAT 流量回归（M）

内核 counters **已实现**：Agent 在 dnat 规则前放 `counter`，用
`nft -j list table inet pierwave` 解析每条规则的字节数（`nftables::parse_counters`），
经心跳上报并进入转发计量（与 native/realm 同一套日表对账）；表未重建时保留计数，
规则变化才重建。**仍未覆盖**：真实转发流量回归——入口收到 TCP/UDP 后确实 DNAT 到目标，
而不只是规则能装进内核、counter 能解析。

> **English.** nftables counters are implemented: the Agent places `counter` before each dnat
> rule, parses per-rule bytes from `nft -j list table inet pierwave` (`nftables::parse_counters`),
> reports them in heartbeats and meters them through the same daily reconciliation as
> native/realm; counters survive when the table is not rebuilt. What is still missing is the real
> forwarded-traffic regression: entry TCP/UDP traffic must actually be DNATed to the target, not
> just loadable rules and parseable counters.

### 8. 异地备份的 S3 / 对象存储后端（M）

WebDAV 定时异地备份已实现并有失败告警（`backup_failed`）。S3 兼容后端仍未做；如果做，
凭据加密、只删自己前缀、失败原因可读这三条必须保留。

> **English.** Scheduled WebDAV off-site backup is implemented with `backup_failed` alerts.
> An S3-compatible backend is still missing; if added, keep encrypted credentials,
> prefix-scoped deletion and readable failure reasons.

### 9. 升级失败的人工介入提示（S）

`upgrade_failed` 告警与翻译已经有了，但服务器页还没有明确告诉操作者「本地看门狗也失败时
需要登机器处理」。建议在升级状态为 failed 的行上给出下一步动作（重试 / 重新安装 / 人工检查），
而不是只显示一个红色状态。

> **English.** The `upgrade_failed` alert and translations exist, but the server page does not
> tell the operator that a failed local watchdog means manual host access. Surface the next
> action (retry / reinstall / manual check) on failed upgrade rows.

### 10. 备份主密钥轮换与分块流式 AEAD（M）

当前 `secret.key` / `PIERWAVE_SECRET_KEY` 不能轮换：换密钥后旧密文解不开，没有
`re-encrypt` 命令。导出下载已改为 64 KiB 流式 Body、导出/恢复加解密已原地化并加了磁盘预检与
并发闸门，但加密信封仍是**整文件单一 AEAD**：恢复加密备份时会把 gzip 产物整体读进内存
（受 `PIERWAVE_BACKUP_MAX_BYTES` 约束，默认 2 GiB）。要做：保留旧密钥的轮换流程（一次性重写
`settings` 与可选重加密备份）、分块流式 AEAD 以降低恢复内存峰值、旧备份重加密工具。详见
[BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md) §7「未做」。

> **English.** The master key cannot be rotated: changing `secret.key` / `PIERWAVE_SECRET_KEY`
> makes old ciphertext unreadable, and there is no `re-encrypt` command. Export downloads already
> stream in 64 KiB chunks and export/restore crypto works in place, with a disk pre-check and a
> concurrency gate, but the envelope is still a single whole-file AEAD: restoring an encrypted
> backup reads the gzip artifact into memory (bounded by `PIERWAVE_BACKUP_MAX_BYTES`, default 2 GiB).
> Needed: a rotation flow that keeps the old key, re-encrypts `settings` and optionally existing
> backups, chunked streaming AEAD to cut restore memory, and a re-encryption tool. See
> [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md) §7.

### 11. 审计日志防篡改（M）

审计与登录审计目前是可查询、可分页的普通表，管理员或拿到数据库的人可以直接改/删。需要
哈希链或定期外部归档（带摘要锚定），至少让篡改可被发现；同时保持现有 `before` 游标分页与
`audit` 动作码不变。

> **English.** Audit and login-audit rows are ordinary tables; anyone with database access can
> edit or delete them. Add tamper evidence (hash chain or periodically archived digests) while
> preserving the existing `before`-cursor pagination and audit action codes.

## P3 · 低优先 / Low priority

- **自定义 CSS（S）**：只影响外观，需限定作用域并防止把面板弄坏。
  / Custom CSS: cosmetic, needs scoping so it cannot break the panel.
- **审计日志的更多服务端筛选（S）**：分页与 `before` 游标已实现，缺的是按动作/操作者/时间
  组合的高级筛选；数据量大时再做。
  / Audit log already paginates with a `before` cursor; richer server-side filters can wait
  until volume justifies them.
- **订阅模板的更多客户端格式（S–M）**：现有格式已覆盖主流客户端，新增格式按真实用户需求
  再排期，不要为凑数加。
  / More subscription formats only when real users need them.

## 工程债（Round 1–6 留待后续）/ Engineering debt from rounds 1–6

以下项来自 6 轮审计/修复中明确记录为“本轮未做或仅部分完成”的剩余风险，按影响排序。
实施顺序与验收见 [PLAN-NEXT.md](PLAN-NEXT.md)。

- **订单列表分页（S–M）**：`GET /api/v1/orders` 与 `/api/v1/me/store/orders` 仍一次返回全部
  历史订单（含 `terms_snapshot`）；需要游标/`limit` 分页（默认 50、上限 200、保留 status
  过滤），并同步前端“加载更多”。历史数据增长后响应会线性膨胀。
  / Order lists still return the entire history (including `terms_snapshot`); add cursor/limit
  pagination (50 default, 200 max, keep status filter) and incremental loading in the web UI.
- **订阅拉取写事务降耦（M）**：`/api/v1/sub/{code}` 在返回响应前 await 拉取记录写入
  （`BEGIN IMMEDIATE` + prune），公共订阅热路径与全局写锁耦合；需要延迟/批量写或对 60 秒
  内重复拉取走只读快速路径，同时保留新客户端告警与每用户 200 条上限。
  / Subscription fetches still await a `BEGIN IMMEDIATE` record/prune write before responding;
  decouple with a bounded background batch or a read-only fast path for repeat fetches within
  60 seconds, preserving new-client alerts and the per-user 200-row cap.
- **写事务准入收尾（M）**：`WriteTx::begin` 已统一拿进程级写准入，但仍有少量 DEFERRED
  `pool.begin()` 写路径（规则模板 CRUD、公开可见集合替换、升级批次建批、流量汇总重建、
  forward/chain delete、样本轮次记录等）未接入；chains/forwards/chain-template 路由还存在
  进程级准入与 `state.acquire_write_tx()` 的双重获取冗余，需清理并补并发回归。
  / `WriteTx::begin` now takes the process-level write admission, but some DEFERRED
  `pool.begin()` write paths still bypass it, and chain/forward/template routes double-acquire
  the admission gate; close the remaining paths and remove the redundancy with concurrency
  tests.
- **写操作 warnings / `applied` 前端覆盖（S）**：节点、转发、链、套餐、用户、商店、设置等主流
  写接口已通过全局 `ApplyPendingNotice` 展示 warnings/pending；仍有一批不会返回 apply 字段的
  接口未逐一接入追踪，若未来后端为它们增加 warnings/`applied=false` 需补齐。
  / Main write paths surface warnings/pending via the global notice; endpoints that currently
  return no apply fields are not individually tracked yet and must be wired if they start
  returning warnings or `applied=false`.
- **权益节点范围规范化一致性（S）**：`user_package_nodes` 由实例插入路径维护；绕过仓储直接改
  `entitlements_snapshot` 的旧数据可能留下陈旧规范化行（Rust 完整解析仍 fail-closed）。需要
  一次性校验/回填工具或周期性一致性检查。
  / `user_package_nodes` is maintained by the instance-insert path; direct edits to
  `entitlements_snapshot` outside the repository can leave stale normalized rows (the full Rust
  parser still fails closed). Add a one-off verification/backfill or periodic consistency check.
- **初始管理员密码文件清理（S）**：随机生成的管理员密码写入 `<db-dir>/initial-admin-password`
  （0600），不会自动删除；需要明确登录后修改并删除的操作提示，或首登后自动清理策略。
  / The random initial admin password is written to `<db-dir>/initial-admin-password` (0600)
  and is not auto-deleted; add clear first-login rotate/delete guidance or an auto-cleanup policy.
- **真实环境验收清单（S–M）**：systemd 真机（回环默认、`--bind`、`/ready`、升级回滚与取消）、
  公网 nginx/Caddy TLS 反代（WebSocket 升级、真实 IP、`X-Forwarded-Proto`、Agent `https://`
  安装命令）、Docker 重建后数据保留、Telegram 真实送达、真实 DNAT 流量回归；CI 与本地
  自测不能替代这些现场验收。
  / Field acceptance still required: real systemd host, public nginx/Caddy TLS proxy
  (WebSocket upgrade, client IP, `X-Forwarded-Proto`, `https://` install commands), Docker
  data persistence across recreation, real Telegram delivery and real DNAT traffic.
- **升级稳定窗口残余（S–M）**：旧 Agent（≤0.20.7）仍在首次 Ack 后立即写 `upgrade-ok` 并停看门狗；
  Agent 0.21.0 在稳定窗口内崩溃重启时，主控 `confirmed_at` 不会随进程重启重置，极端情况下
  主控可能先标记 `succeeded`、随后看门狗回滚旧版本（状态与实际版本短暂不一致）。建议主控
  按 Agent 进程/连接身份（如 boot_id/Hello 重连）重置确认时间，或让 Agent 在稳定窗口满后
  再发显式确认信号；同时在真机 systemd 上验证窗口内崩溃/重启的完整回滚链路。
  / Old Agents (≤0.20.7) still confirm immediately after the first Ack. With Agent 0.21.0, if
  the new process crashes and restarts inside the stability window, the master keeps the old
  `confirmed_at`, so it can mark `succeeded` and then the watchdog rolls back to the old
  version (brief status/version mismatch). Reset the master confirmation time on an Agent
  process/connection identity change (e.g. boot_id/Hello reconnect) or add an explicit
  confirmation signal after the window; validate the crash/restart rollback path on real systemd.

## 已完成（归档）/ Done (archive)

以下项已落地并从待办移除；详细契约见括号里的文档或代码入口。

- **Agent 升级稳定确认窗口**：新版本收到首次 Ack 后等待 `upgrade_confirm_stable_secs`（默认 60s，看门狗启用时自动留 10s 余量）再写 `upgrade-ok`/停看门狗；主控继续保留 `pending` 并在升级历史 API 增加派生 `phase`（`waiting_ack`/`stabilizing`/`succeeded`/`failed`/`cancelled`），Web 升级历史显示“稳定观察中”；窗口内崩溃仍由看门狗回滚（AGENT-STATE 第 19 轮）。
- **真机 Xray 验证**：`scripts/verify-xray.sh`（config 接受、REALITY 握手、user 计数器、
  `--derive-reality-key` 对照）；Release 发布前强制跑同一脚本。
- **安装脚本自测**：`make test-install` 覆盖安装布局、0600 权限、幂等、拒绝降级、健康检查
  回滚、uninstall / `--purge`、越界前缀；已进 CI。
- **备份与恢复**：`GET /api/v1/backup`（VACUUM INTO + gzip）、上传校验、启动时应用、
  旧库 `pre-restore-<ts>`；见 [BACKUP_ENCRYPTION.md](BACKUP_ENCRYPTION.md)。
- **后端错误双语**：`{error, code, params}`，稳定错误码见 [ERRORS.md](ERRORS.md)。
- **订阅格式与第三轮模板**：stash / surge / egern / loon / qx / surfboard / singbox /
  shadowrocket / v2ray；`include_auto` 扩展、fallback、一致性哈希、按套餐预览；
  见 [SUBSCRIBE.md](SUBSCRIBE.md) §6.3。
- **nftables 引擎**：自有 `inet pierwave` 表、TCP/UDP、多目标策略、能力门禁；
  `verify-nftables.yml` 在真实内核上装载/重建/删除。
- **旧 Agent 的「仅 UDP」门禁**：心跳带 `protocol_version`，保存/下发都拒绝旧 Agent 的
  udp-only（`forward.protocol_requires_agent_upgrade`）。
- **转发链首尾自动规划**：中间跳只选服务器，端口由主控从 `20000..=29999` 池分配并写回。
- **服务器页安装命令二次获取 / 分组**：token 重置、常驻 install/upgrade/uninstall/stop/
  restart 命令、`group_name` 与公开页分组聚合。
- **Agent 升级超时失败**：主控每分钟巡检，超过 15 分钟未确认的 pending 标为 failed、
  清空目标版本并发 `upgrade_failed` 告警。
- **告警事件扩充**：11 类（离线、额度耗尽、链路降级、升级失败、备份失败、有新版本、
  登录失败、新 IP 登录、订阅新客户端、CPU 持续高、连接数突增）。
- **链路可用率 / 丢包**：`/api/v1/overview/chain-health`，见 [CHAIN-HEALTH.md](CHAIN-HEALTH.md)。
- **转发策略 `weighted` / `least_conn`**：Agent 选择器已实现，协议版本门禁已加。
- **服务器实时网速**：心跳上报 `net_rx_bytes` / `net_tx_bytes`，主控算 `net_rx_bps` /
  `net_tx_bps`，只展示、不参与计费。
- **API Token + 只读 MCP**：见 [API-TOKENS.md](API-TOKENS.md) 与 [MCP.md](MCP.md)。
- **WebDAV 定时异地备份**：设置页配置，失败写 `backup_webdav_last_error` 并告警。
- **概览页多维度**：趋势 / 分布 / 排行按 tab 懒加载；流量图含累计线（见前端测试）。
- **节点限速（tc）**：Agent 的 `tc.rs` 生成限速计划，不靠断流。
- **加密隧道**：`crates/agent/src/tunnel/` 的握手、QUIC/Noise、UDP 与监督器已落地。
- **Docker 交付**：镜像多阶段构建（含 web build）、非 root（uid/gid 1000）、compose 只发布
  回环并用 `prepare-data` 修正 bind mount 属主；CI `docker` job 用真实 compose 起栈，
  断言健康检查、SPA、非 root、`./data` 里的 SQLite。
- **依赖审计阻断**：CI `audit` job 默认 `AUDIT_BLOCKING=1`，手动触发可取消勾选降级为观察。
- **发布闸门**：`release.yml` 先跑 `verify`（tag 校验 + release smoke + 真实 Xray），
  `linux` 矩阵 `needs: verify`，验证失败不构建/不发布；手动发版仍需把 ref 选成 tag。
- **musl 实际运行**：CI 原生 x86_64 `--version` + 最小启动；Release 对 x86_64 做完整启动，
  aarch64 在 qemu 下跑 `--version`。
- **aarch64 musl 实际运行**：CI `aarch64` job 用 `cross` 构建，在 qemu-user 下真实启动
  （`--version` 对 Cargo 版本、临时 DB/web fixture、随机端口、`/api/v1/health`、含
  `id="root"` 的 HTML）；qemu 不可用时回退 `docker/setup-qemu-action` +
  `docker run --platform linux/arm64`。只覆盖主控二进制启动/health/SPA，不含真机
  Agent/Xray；Release 的 aarch64 探针仍为 advisory。
- **工具链固定**：`rust-toolchain.toml` 固定 `1.98.1`（与当前 CI 一致），CI 用
  `rustup toolchain install` 读取，不再依赖 `@stable`。
- **审计日志分页**：`/api/v1/audit` 支持 `before` 游标与 `limit`。
- **Round 1–3 审计收口**：核心产品旅程、认证/会话/API Token/CSRF/`X-Forwarded-For`
  信任边界、目标地址 SSRF 守卫，以及订单/退款/兑换码/额度快照与计量一致性修复
  （对应提交 `fe72e6ec`、`73698089`、`9d4a61f0`、`9c07adc5`）。
- **Round 4 Agent 运行可靠性**：WebSocket 建连/发送/读空闲超时（`ws_connect_timeout_ms`）、
  受管文件权限漂移检测与收紧、native TCP 连接上限（`forward_tcp_max_connections*` /
  `forward_tcp_idle_timeout_secs` / `forward_tcp_max_lifetime_secs`）与 `LimitNOFILE=65535`、
  外部命令超时与进程组清理、`[agent.apply.stale]` / `[agent.apply.superseded]`、
  升级前二进制版本核对与 `RuntimeReport`（协议 39）、NIC 变化重发。
- **Round 4 备份与升级可靠性**：恢复兼容 WAL 裸 `.db`、`restore-pending` 409 /
  `?overwrite=true` / 摘要核对、`force` 显式丢弃旧秘密、`.pre-restore-*` 7 天保留；
  单台升级取消 `POST /api/v1/servers/{id}/upgrade/cancel` 与批次取消、批量升级 HTTPS base、
  Agent 升级 pending 原子化、升级失败保留现场与回滚边界。
- **Round 5 前后端收口**：权益快照、套餐保存原子性与前端 UX/可访问性修复
  （对应提交 `6f50a9f5`、`48b55e02`）。
- **Round 6 部署安全默认值与文档**：systemd 安装器默认回环绑定、`--bind` IPv4/IPv6
  校验与探测地址推导、健康探测优先 `/api/v1/ready`（仅 404 回退 `/api/v1/health`）、
  `PIERWAVE_AGENT_CACHE` 持久化、安装自测；README/DEPLOY 升级回滚语义、告警与通知、
  备份/恢复演练、网络前置条件、Docker 日志上限与就绪探针；`/api/v1/ready` 与
  `initial-admin-password`（0600）随机密码落盘；read-scope API Token 可访问 `/ready`；
  备份导出改为 64 KiB 流式 Body、导出前 `df -Pk` 磁盘预检（`backup.disk_space_insufficient`）、
  导出/异地备份/恢复共用并发闸门、加解密原地化。

> **English archive.** Real-Xray verification (now a release gate), installer self-test,
> backup/restore, bilingual error codes, subscription formats and third-round templates,
> nftables engine with real-kernel verification, the UDP-only agent gate, automatic chain
> port allocation, server token rotation/commands/groups, Agent upgrade timeout + alert,
> 11 alert kinds, chain availability/loss, weighted and least-conn strategies, server
> throughput display, API tokens + read-only MCP, WebDAV off-site backup, overview tabs and
> cumulative traffic line, tc rate limiting, the encrypted tunnel, Docker delivery (multi-stage
> web build, non-root, loopback-only compose, CI smoke), blocking dependency audit, the
> release verification gate, real musl execution (x86_64 native and aarch64 master
> startup/health/SPA under qemu-user or an arm64 container), and the pinned Rust toolchain.
> Rounds 1–3 closed the core product journey, auth/session/token/CSRF/XFF boundaries, SSRF
> target guards and order/refund/redeem/quota consistency. Round 4 added Agent runtime
> reliability (WS connect/send/idle timeouts, managed-file permission drift, native TCP caps +
> `LimitNOFILE`, external-command timeouts and process-group cleanup, stale/superseded desired
> states, upgrade version check and `RuntimeReport`) plus backup/upgrade hardening (WAL raw
> restore, `restore-pending` 409/overwrite/digests, `force`, 7-day pre-restore retention,
> single and batch upgrade cancel, batch HTTPS base, atomic upgrade pending). Round 5 closed
> entitlement snapshots, atomic package saves and frontend UX/accessibility fixes. Round 6
> adds secure deployment defaults and docs: loopback systemd bind, `--bind` validation and
> probe-host derivation, `/api/v1/ready` with 404 fallback to `/api/v1/health`,
> `PIERWAVE_AGENT_CACHE` persistence, installer self-tests, upgrade/rollback and alert docs,
> backup drill, network prerequisites, Docker log caps/readiness probe, and the readiness
> endpoint plus `initial-admin-password` (0600) bootstrap password file. It also lets
> read-scoped API tokens access `/ready`, streams backup downloads in 64 KiB chunks, pre-checks
> free space with `df -Pk` (`backup.disk_space_insufficient`), shares one concurrency gate across
> export / off-site backup / restore, and performs export/restore crypto in place.

## 明确不做 / Deliberately not built

记录理由，避免反复讨论：

- 内嵌 Xray / 精确按用户限速 / 连接数限制 / 在线用户追踪：需改数据面，违背「外置 Xray +
  期望态」；限速用 tc 近似，不承诺精确。
- ACME 自动签发、多 DNS 提供商、面板内 nginx 证书部署：成本高、依赖外部账号；用外部
  签发 + 证书 Webhook 覆盖。
- 多主控 / 高可用、PostgreSQL 双库：SQLite 单写库是有意取舍。
- 面板内自更新：有 brick 风险，升级走 install.sh。
- 联邦分享服务器 / 拼车市场 / 邀请码：单运营者自建形态下不成立。
- 外部订阅导入 / 聚合：外部节点无法按 Xray 计数计费，会分叉出第二套事实源。
- 入口 DNS / 分线路解析 / DDNS：依赖外部 DNS 厂商 API，测试困难。
- 节点测速（iperf3 / mihomo 内核）：需额外内核或临时服务，结果受线路影响大。
- Agent HTTP/Pull 连接模式：反向 WebSocket 已解决 NAT，再加主控监听只会扩大攻击面。
- MeowX 客户端、许可证体系。

> **English.** Not planned: embedded Xray / exact per-user rate limits / connection caps /
> online-user tracking; ACME, multiple DNS providers or in-panel nginx certificate
> deployment; multi-master/HA or PostgreSQL; in-panel self-update; federated server sharing,
> marketplace or invite codes; external subscription import/aggregation; DNS/DDNS routing;
> iperf3/mihomo node speed tests; Agent HTTP/pull mode; the MeowX client or a license system.
