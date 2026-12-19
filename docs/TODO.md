# 待办与已知缺口 / TODO and known gaps

> 最近一次对照仓库实际实现重写：2026-12-13。只保留**仍未完成**的项；已完成的移到
> 文末「已完成（归档）」，不再逐项打勾。优先级从高到低排列，规模用 S / M / L 标注。
>
> **约定**：新增需求先写测试再写实现；面向用户的文案中英双语；版本号与发版时机由
> 项目所有者决定，协作者只提交代码与建议。
>
> **English.** Rewritten against the code as of 2026-12-13. Only unfinished work remains;
> completed items moved to the archive at the bottom without checkboxes. Priorities run high
> to low, with S/M/L size hints. Tests come before implementation, user-facing text is
> bilingual, and release timing belongs to the project owner.

架构边界（realm 进程模型、升级回滚/systemd 提交点、同主机双 Agent）的设计见
[ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md)。
Architecture boundary designs (realm process model, rollback/systemd commit point,
same-host dual agents) are in [ARCHITECTURE-BOUNDARIES.md](ARCHITECTURE-BOUNDARIES.md).

## P0 · 安全 / Security

### 1. 面板 TOTP 两步验证（S）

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

### 2. 依赖审计阻断后的已知 Rust 漏洞（M）

`audit` job 已改为默认阻塞（`AUDIT_BLOCKING=1`）。当前 `Cargo.lock` 里有 2 个
moderate 级别的 Rust advisory，会让 CI 直接变红：

| 包 | Advisory | 现状 |
|---|---|---|
| `libsqlite3-sys` 0.30.1 | RUSTSEC-2026-0459（CVE-2026-119375） | 需等 `sqlx` 升级到 `libsqlite3-sys >= 0.39` |
| `rsa` 0.9.10 | RUSTSEC-2023-0071（Marvin Attack） | `cargo tree -i rsa` 为空，是锁文件残留；评估删除或等上游 |

**要求**：优先升级依赖；确实无法升级时，必须走**显式、有期限、写清理由**的安全豁免，
不允许把 `AUDIT_BLOCKING` 长期改回 0 来绕过。npm 侧 4 个 moderate（`shadcn` 构建期
工具链）不触发阻塞阈值，但仍应随上游修复。

> **English.** CI now blocks on audit findings. Two Rust moderates will fail it:
> `libsqlite3-sys` 0.30.1 (waiting on `sqlx` / `libsqlite3-sys >= 0.39`) and `rsa` 0.9.10
> (not in the active tree; a lockfile leftover). Upgrade first; if that is impossible, use an
> explicit, time-bounded, documented exemption — do not permanently set `AUDIT_BLOCKING=0`.
> The four npm moderates are build-time `shadcn` tooling only and stay below the blocking
> threshold.

## P1 · 运维可靠性 / Operations

### 3. 证书外部签发 Webhook + 到期告警（S）

现在只支持手动上传证书；`certificate::is_expiring` 已有「剩余天数」判定，但**没有**
`cert_expiring` 告警事件。要做：

- 接收 certbot / acme.sh / Certimate 推送证书的 Webhook（带单独 token、限流、审计）；
- 新增 `cert_expiring` 告警，在到期前 7 / 3 / 1 天通知，冷却去重；
- 通知内容不得包含私钥或完整证书正文。

明确不做 ACME 自动签发（见文末「明确不做」）。

> **English.** Certificates are upload-only today. `certificate::is_expiring` exists, but
> there is no `cert_expiring` alert. Add a token-protected webhook for external issuers and a
> 7/3/1-day expiry alert with cooldown; never include private keys or certificate bodies in
> notifications. ACME remains out of scope.

### 4. 告警每日摘要（S）

现有 11 类告警覆盖「坏了」与部分日常事件（登录失败、新 IP、订阅新客户端、CPU 持续高、
连接数突增），但没有日报。建议每天固定时间把「新增告警 / 已恢复 / 流量 / 到期」汇总成
一条消息，走现有通知渠道；摘要里不得包含订阅链接或密码。

> **English.** Alerting covers 11 event kinds but has no daily digest. Add one scheduled
> summary (new/recovered alerts, traffic, expiries) through the existing channels, without
> subscription links or passwords.

### 5. Agent 升级确认窗口（S–M）

现在新二进制一连上主控并收到 Ack 就写 `upgrade-ok` 并停掉看门狗定时器。若新版本能连上
但运行几秒后崩溃，不会被回滚。需要「稳定运行 N 秒」再确认（N 例如 60–120 秒），并让
主控侧把「已 Ack 但未稳定」与「升级成功」区分开。

> **English.** The new Agent writes `upgrade-ok` and stops the watchdog timer as soon as it
> receives the master's Ack. A build that connects but crashes seconds later is not rolled
> back. Require a stable N-second window (for example 60–120 s) before confirming, and let the
> master distinguish "Acked but not yet stable" from "upgrade succeeded".

### 6. Docker 真机 + 反代 / HTTPS 验收（S）

CI 的 `docker` job 已经覆盖：多阶段构建（含 web build）、用真实 `docker compose` 起栈、
`127.0.0.1` 端口发布、`prepare-data` 的属主修复、`./data` bind mount 里出现 SQLite、
`/api/v1/health`、SPA 可访问、非 root 断言、Docker 自身 healthcheck。**仍未覆盖**的是
真实公网部署形态：

- 宿主机 nginx / Caddy 反代 + TLS 后，`/api/agent/ws` 升级、真实 IP、`X-Forwarded-Proto`
  与 Agent 安装命令里的 `https://`；
- 容器重建 / `docker compose down` 后数据仍在（CI 只验证一次启动）；
- 非 1000 的宿主机用户 + 大 `agent-cache` 下 `prepare-data` 的耗时。

步骤见 [DEPLOY.md](DEPLOY.md) 的 Docker / 反代与 HTTPS 一节。

> **English.** CI already covers the image build (including the SPA), a real
> `docker compose` stack, loopback-only publishing, `prepare-data` ownership repair, a SQLite
> file in the `./data` bind mount, `/api/v1/health`, the SPA response, a non-root process and
> Docker's own healthcheck. Still unverified: a host nginx/Caddy TLS proxy (WebSocket upgrade,
> real client IP, `X-Forwarded-Proto`, `https://` install commands), data surviving container
> recreation, and `prepare-data` duration with a large `agent-cache` under a non-1000 host user.
> See [DEPLOY.md](DEPLOY.md).

## P2 · 可观测与转发 / Observability and forwarding

### 7. nftables 内核 counters 与真实流量回归（M）

`verify-nftables.yml` 已经在真实内核上装载/重建/删除规则，但还缺：

- 解析 `nft list ruleset -a` 的 counters（或等价手段），让面板能看到每条规则的字节/包数；
- 真实转发流量回归：入口收到 TCP/UDP 后确实 DNAT 到目标，而不只是规则能装进内核。

> **English.** `verify-nftables.yml` loads, rebuilds and deletes the rules on a real kernel,
> but there is no counter observability (bytes/packets per rule) and no real forwarded traffic
> assertion. Add both.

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

## 已完成（归档）/ Done (archive)

以下项已落地并从待办移除；详细契约见括号里的文档或代码入口。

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
