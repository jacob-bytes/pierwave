# 遗留问题与后续计划 / Remaining work and next-step plan

> 基线：Round 1–6 收口 + Agent 升级稳定窗口（最新 Release 仍为 `v0.20.7`）。
> 本文把 [TODO.md](TODO.md) 的开放项与 Round 1–6 留下的工程债排成可执行的迭代计划。
> 版本号与发版时机由项目所有者决定。所有者决定（2026-12-27）：TOTP 暂缓，
> 完成 Agent 升级稳定窗口后发布一版。
>
> **English.** Baseline: `main` at `8d752e14` (rounds 1–6 complete, CI green; latest release
> remains `v0.20.7`). This document sequences the open items in [TODO.md](TODO.md) and the
> engineering debt left by rounds 1–6 into executable iterations. Release timing remains with
> the project owner.

## 排序原则 / Prioritization

1. **安全与资金/数据不可逆风险优先**：TOTP、真实部署安全边界、升级回滚、备份恢复。
2. **商用可运维性优先于新功能**：证书/磁盘告警、告警摘要、升级失败下一步、巡检与监控。
3. **规模与长期运行风险**：分页、订阅热路径写耦合、写事务准入、备份流式加密、审计防篡改。
4. **增强项按真实需求排期**：S3、自定义 CSS、更多订阅格式、更多审计筛选。

1. **Security and irreversible money/data risk first**: TOTP, real deployment security,
   upgrade rollback, backup/restore.
2. **Operability before features**: cert/disk alerts, digest, upgrade failure guidance,
   monitoring and routine checks.
3. **Scale and long-running risks**: pagination, subscription write coupling, write admission,
   streaming backup encryption, audit tamper evidence.
4. **Enhancements on real demand**: S3, custom CSS, more subscription formats, richer audit
   filters.

## 迭代 A：发布前安全与现场验收（最高优先）

目标：下一版可作为“商用候选”发布；先关闭安全纵深缺口与现场验收空白。

| 项 | 规模 | 说明 | 验收 |
|---|---|---|---|
| TOTP 两步验证（TODO #1） | S | **暂缓（所有者 2026-12-27）**；opt-in 默认关闭；一次性恢复码（哈希存储、可重生成）；服务端紧急开关；独立 `totp_required`/`totp_invalid` 失败分类 | 密码正确缺码不能登录；恢复码一次性；紧急开关只绕过 TOTP 不绕过密码；审计/限流不回归 |
| ~~Agent 升级稳定窗口~~（已完成） | S–M | 首次 Ack 后等待 `upgrade_confirm_stable_secs`（默认 60s）再写 `upgrade-ok`/停 watchdog；主控派生 `phase` 区分 waiting_ack/stabilizing/succeeded | 已由 AGENT-STATE 第 19 轮覆盖并测试；窗口内崩溃仍由看门狗回滚 |
| 真机/Docker/反代验收（TODO #6 + 工程债） | S–M | systemd 回环默认、`--bind`/IPv6、`/ready`；公网 nginx/Caddy TLS、WS upgrade、真实 IP、`X-Forwarded-Proto`、`https://` 安装命令；容器重建数据保留；Telegram 真实送达 | 现场清单逐项通过并记录证据；发现的问题当日修复或登记 |
| 依赖豁免复审（TODO #2） | M | 4 个 advisory 复审（约 2027-03-31），能升级就移除豁免；同步 audit.toml/TODO/QUALITY | 无新增告警；豁免均有过期/理由/复审日期 |

## 迭代 B：运维可观测性与故障闭环

目标：故障能提前告警、出问题有明确下一步。

| 项 | 规模 | 说明 | 验收 |
|---|---|---|---|
| 证书外部签发 Webhook + `cert_expiring` + 磁盘告警（TODO #3） | S | 独立 token/限流/审计；到期前 7/3/1 天；数据分区 ≥85% 持续多采样；冷却去重；通知不含私钥/证书正文 | 模拟签发/到期/磁盘占用触发正确告警；冷却不重复；审计完整 |
| 告警每日摘要（TODO #4） | S | 固定时间汇总新增/恢复告警、流量、到期，走现有通知渠道；不含订阅链接/密码 | 时区/空数据/失败重试测试；手动触发与真实渠道验证 |
| 升级失败人工介入提示（TODO #9） | S | 服务器页 failed 行给出“重试/重新安装/人工检查”下一步，而非仅红点 | 失败升级行可见操作指引；前端测试 + 浏览器验收 |
| 审计日志防篡改（TODO #11） | M | 哈希链或外部摘要锚定；保持 before 游标与 action 码不变 | 篡改可检测；分页/查询性能不回归；迁移与运维说明 |

## 迭代 C：规模、写入与灾备

目标：长期运行/大库/高并发下不退化。

| 项 | 规模 | 说明 | 验收 |
|---|---|---|---|
| 备份主密钥轮换 + 分块流式 AEAD（TODO #10） | M | 保留旧密钥的轮换流程、重写 settings、旧备份重加密工具、分块流式 AEAD 降低恢复峰值；保持旧信封兼容 | 轮换后旧密文可重加密/可读；大备份内存峰值受控；兼容旧备份恢复测试 |
| 订单列表分页（工程债） | S–M | 管理/会员订单接口游标分页（默认 50、上限 200、保留 status），前端增量加载 | 翻页不重不漏；旧数据大时响应有界；旧客户端兼容策略明确 |
| 订阅拉取写事务降耦（工程债） | M | 后台批量/延迟写，或 60 秒内重复拉取只读快速路径；保留新客户端告警与每用户 200 条上限 | 高并发订阅拉取时响应延迟不依赖写锁；告警/记录不丢 |
| 写事务准入收尾（工程债） | M | 剩余 DEFERRED `pool.begin()` 写路径接入统一准入；清理双重准入冗余；补并发测试 | 8 连接文件库并发写/读无超时；准入并发上限可验证 |
| 权益规范化一致性（工程债） | S | `user_package_nodes` 回填/一致性检查；旧数据清理 | 直接改快照后的陈旧行可检测/修复；fencing 测试 |

## 迭代 D：增强与体验（按需求排期）

- **nftables 真实 DNAT 流量回归（TODO #7，M）**：入口 TCP/UDP 实际 DNAT 到目标并计量，不只验证规则装载与 counter 解析。
- **S3/对象存储异地备份（TODO #8，M）**：凭据加密、前缀内删除、失败可读。
- **P3 低优先**：自定义 CSS、审计更多服务端筛选、更多订阅格式。
- **前端 warnings 覆盖（工程债，S）**：未来新增返回 `warnings`/`applied=false` 的写接口时接入全局提示。
- **初始管理员密码文件清理（工程债，S）**：首登后引导修改并删除或自动清理策略。

## 每轮门禁 / Definition of Done

- 先写测试再改实现；中英文案与 i18n 词典同步；SQL 只在 `crates/domain/src/repo.rs`（迁移只追加）。
- 共享 crate（`domain`/`master`）同一时刻单 lane 修改；`agent`/`web` 可并行。
- 每轮：`make check` 全绿；涉及 Agent/标准库/安装器时补 `make web-embed-check`、`make e2e`、`make test-install`；涉及前端时 `make web-acceptance`；涉及迁移/恢复时备份/旧库兼容测试。
- CI 全绿后才合并；不自行发版/打 tag/改版本号；需要发版时给出版本号建议与 release notes 草案，等所有者确认。

## 暂不做（已明确）/ Explicitly out of scope

- 多主/HA、PostgreSQL、ACME 自动签发、多 DNS 提供商、S3 之前继续以 WebDAV 为主（TODO 明确不做）。
- 嵌入式 Xray、精确单用户限速/连接数、在线用户追踪、Agent HTTP/pull 模式等既有“不做”项。
