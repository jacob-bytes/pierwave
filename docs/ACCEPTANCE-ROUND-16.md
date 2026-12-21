# 第十六轮验收修复：P1 / P2 / Round 16 acceptance fixes

> 本轮只改 `crates/domain`、`crates/master`、`web/src` 与文档；不改
> protocol / agent / scripts，不提交、不发版。迁移只追加
> （`0101_server_applied_credentials.sql`、`0102_server_public_billing_visibility.sql`）。
>
> This round only changes `crates/domain`, `crates/master`, `web/src` and docs;
> it does not touch protocol / agent / scripts and does not commit or release.
> Migrations are append-only (`0101_server_applied_credentials.sql`,
> `0102_server_public_billing_visibility.sql`).

| # | 项 / Item | 状态 / Status |
|---|---|---|
| P1 | 匿名登录失败无限刷管理员告警 / 审计 | 已修 / Fixed |
| P1 相关 | 明文 `http://` Webhook | 已收紧 / Fixed |
| P2 #2 | 重置订阅链接重启所有服务器 xray | 已修 / Fixed |
| P2 #3 | 60 秒失败自愈无退避 | 已修 / Fixed |
| P2 #4 | 失败态服务器订阅凭据对不上 | 已修 / Fixed |
| P2 #5 | 公开状态页流量汇总绕过白名单 | 已修 / Fixed |
| P2 #6 | 新建服务器默认公开 / 费用默认可见 | 已修 / Fixed |
| P2 #7 | 会员 Agent 离线操作 30s 报红超时 | 已修 / Fixed |

## P1 匿名登录失败刷管理员告警 / 审计 / Anonymous login-failure flood

**根因 / Root cause.** 不存在用户名只占 `(username, IP)` 的 PairOnly 桶，换一个
用户名就是全新桶：每 5 次失败发 `login_failed` 告警、每个失败写一条
`auth.login_failed` 审计，且没有并发上限；Argon2 同步在 tokio worker 上跑。

**修复 / Fix.**

- 新增独立 `AppState::unknown_login_throttle`（同一套 `LoginThrottle` 语义，
  独立实例、只对不存在用户递增、键为 IP）：阈值沿用 `login_max_attempts`，
  窗口 / 锁定沿用 `login_lock_secs`。超过后直接 `429`，不写审计、不发告警；
  与真实账号 / 管理员共享的 IP 桶完全隔离，换用户名不会连坐同 IP 管理员。
  成功登录会清理该 IP 的未知用户计数。
- 未知用户失败的审计与 `maybe_alert_login_failure` 全部移除；`bad_password` /
  `disabled` 的真实失败仍逐条审计、达到阈值仍告警。未知用户限流分支同样静默。
- 登录密码校验与改密码旧密码校验都改到 `tokio::task::spawn_blocking`；未知
  用户仍校验固定 dummy 哈希，防枚举的等时语义不变。
- 告警投递失败后在独立任务里短延迟（500ms）重试一次，避免瞬时渠道故障让
  真实告警在冷却期内彻底丢失。
- Webhook 收紧为只接受 `https://`（含回环 `http://` 也拒绝，无例外）；前后端
  校验、文案与示例同步。

**测试 / Tests.** `routes::auth::tests::unknown_users_are_silent_and_ip_capped_across_usernames`
（轮换 5 个用户名后第 6 个 429、零审计、零 `login_failed` 告警、同 IP 管理员
仍可登录、成功后计数清零、真实 `bad_password` 仍审计 + 告警）、原有未知用户 /
管理员隔离 / 并发限流用例；`alerts::tests::transient_delivery_failure_is_retried_once`；
`routes::settings::tests::invalid_alert_settings_are_rejected` 新增回环 / 普通
`http://` 拒绝；前端 `web/src/lib/alerts.test.mjs` 断言 `http://` 被拒。

**仍存 / Remaining.** 未知用户桶只在进程内（重启/多实例各自计数，与既有登录
限流同一取舍）。阈值沿用 `login_max_attempts`，故意复用管理员可调的现有设置。

## P2 #2 重置订阅链接重启所有服务器 xray / Reset restarts every server

**根因 / Root cause.** `reset_subscription` 调 `write_apply_all_servers`，每次
都对全站有期望态的服务器全量 render + bump + 下发；连续点击可无限触发。

**修复 / Fix.** 复用 `users.short_code_updated_at` 做 **60 秒** 冷却（`version=0`
的首次历史用户总是允许）；单条 UPDATE 带条件，并发只有一个成功，另一个返回
`429` + `code=subscription.reset_too_frequent` + `params.retry_after_secs` +
`Retry-After`。只对 `eligible_pairs_for_user` 非空的服务器调用
`write_apply_servers_lenient`，不再 bump 无资格服务器；仍轮换短码与凭据世代。
前端确认框说明会短暂重连、已导入节点失效、每 60 秒只能重置一次。

**测试 / Tests.** `routes::me::tests::reset_subscription_is_cooled_down_and_only_republishes_eligible_servers`
（首次允许、只 bump 有资格服务器、立即第二次 429 + Retry-After 且短码 / 世代 /
配置版本不变、把时间拨回 61 秒后可再次重置）；既有 `reset_subscription_rotates_only_own_token_and_audits`
继续验证旧/新 UUID 切换与审计。

**仍存 / Remaining.** 冷却复用已有时间戳，没有新增表；`short_code_updated_at`
也用于展示（页面显示链接更新时间），语义保持一致。重置仍会同步等待本轮
`write_apply_servers_lenient`（与既有写路径相同的 ACK 上限）。

## P2 #3 60 秒失败自愈无退避 / No backoff on failed-apply retries

**根因 / Root cause.** `enforcement::retry_failed_applies_once` 每 60 秒对所有
`failed / partial` 重新渲染 + bump + 下发，包括确定性端口冲突与健康检查等一般
失败，临时检查中可反复重启 xray。

**修复 / Fix.** 只对 `write_apply::is_deterministic_apply_error` 的失败自动重试
（`port_preflight` / `address in use`）；健康检查 / xray 校验 / 网络等一般失败
不自动重发。确定性失败首次立即重试，之后按 **60s → 2m → 5m → 15m → 30m**
退避，最多 6 次（含首次），达到上限停止；Agent 回报 `ok` 或发布新的
`config_version`（规则 / 手动 apply）时重置退避。状态在
`AppState::failed_apply_retry`（进程内），日志明确记录重试次数、退避 / 上限。

**测试 / Tests.** `routes::subscribe::tests::health_check_failure_is_not_retried_every_minute`
（连续三轮 0 次、配置版本不变）、
`routes::subscribe::tests::deterministic_failure_uses_bounded_backoff_and_resets_on_new_version`
（首次立即、退避窗口内不重发、次数逐次递增、上限后停止、新版本重置、退避表
`[60,120,300,900,1800]`）；原 `failed_apply_self_heals_after_the_conflict_is_gone`
继续验证冲突消失后自动恢复一次。

**仍存 / Remaining.** 退避状态在内存，重启后确定性失败会立即再试一次（次数
重新计数）；这是进程内限流 / 去抖一致的取舍。非确定性失败仍可由新的写入 /
手动 apply / 对账触发，不由本后台循环无限重发。

## P2 #4 失败态服务器订阅凭据对不上 / Subscription credentials vs running config

**根因 / Root cause.** 订阅用 `users.subscription_credential_version` 现算 UUID。
重置后即使服务器 apply 失败，订阅立刻显示新 UUID，但服务器仍在跑旧配置（旧
UUID）；自愈成功后才反转。健康的同服务器节点也一起拿错 UUID。

**修复 / Fix.** 迁移 `0101` 新增 `desired_credential_plans`（发布版本 →
用户凭据世代 + 节点集合）与 `applied_credential_plans`（最近一次 Agent `ok`）。
`desired::render` 生成凭据计划，`publish` 在广播前记录；Agent 仅对**被接受**的
`ApplyResult ok` 把对应版本快照提升为实际运行快照（迟到旧版本 ok 被忽略）。
订阅在服务器 `failed` / `partial` / 待确认（`apply_status != ok` 或
`apply_version != config_version`）且有快照时，按快照里的旧凭据世代与节点集合
渲染：旧 UUID 继续可用，新 UUID 未生效不出现，应用成功后自动切换；快照之外的
新节点也不会提前出现。没有快照的旧安装/旧数据继续走原有失败态过滤（不回归
「一个坏节点不摘健康节点」）。`public_status` / `desired` 快照兼容未变。

**测试 / Tests.** `routes::subscribe::tests::failed_reset_keeps_running_credentials_until_apply_succeeds`
（初始 v0 成功 → 重置 + 新版本 failed → 订阅旧 UUID 且无新 UUID → 自愈 v3 ok →
订阅切到新 UUID、旧 UUID 消失）；既有 `failed_apply_only_removes_the_attributed_node`、
`failed_apply_self_heals_after_the_conflict_is_gone` 继续通过。

**仍存 / Remaining.** 快照保存「用户 → 凭据世代 + 节点集合」，节点字段（如
端口 / 地址）仍从当前 DB 读取；若未来出现「仅节点字段变化且 apply 失败」的
场景，旧节点集合已正确保留，但展示的新端口可能尚未生效（本轮要求聚焦凭据
世代）。旧安装第一次成功应用后开始累积快照，升级前的失败态继续按旧过滤。

## P2 #5 公开流量汇总绕过白名单 / Public traffic totals bypass allow-list

**根因 / Root cause.** `repo::stats::public_summary` 的 today / month 两条 SQL
直接 `SUM(traffic_daily.weighted)`，没有 JOIN `servers` 过滤 `public_visible`。

**修复 / Fix.** 两条汇总（today / month）都 JOIN `servers` 并
`WHERE s.public_visible = 1`；`traffic_daily` 的 `server_id` 过滤与服务器 /
节点 / series 同一白名单。文档 `docs/PUBLIC-STATUS.md` 口径改为跟随可见服务器。
（公开状态页没有 7d / series 流量总计，其它公开流量口径均已按可见服务器过滤。）

**测试 / Tests.** `routes::public_status::tests::traffic_totals_follow_the_public_whitelist`
（两台可见 300 → 隐藏一台变 100 → 重新公开恢复 300）。

**仍存 / Remaining.** 逐服务器流量公开字段未新增；全局汇总只覆盖可见服务器。

## P2 #6 新建服务器默认公开 / 费用默认可见 / New server default visibility

**根因 / Root cause.** DB 迁移 `0064` 的 `public_visible` 默认 1，API 新建未显式
写入， 新服务器立刻出现在匿名状态页；费用由全局 `public_billing_visible` 默认 1
对所有服务器公开。

**修复 / Fix.** 迁移只追加 `0102`：`servers.public_billing_visible` 默认 1
（存量不变）。API 创建请求新增可选 `public_visible` / `public_billing_visible`，
**省略或 false 都落 false，只有显式 true 才公开**；PATCH 支持三态修改并审计
diff，列表 / 响应 / 公开页返回字段；公开页 `billing_hidden` 在全局开关或
该服务器开关为 0 时为 true，费用字段为 null，并给每台服务器单独的
`billing_hidden`。前端类型补齐（创建表单原本不传这两个字段，无需改默认）。

**测试 / Tests.** `routes::servers::tests::server_public_visible_is_boolean_and_patch_is_partial`
（最小创建默认两字段 false；显式 true 才公开；PATCH 不改 / 改 / 类型错误）；
`routes::public_status::tests::per_server_public_billing_visibility_hides_only_that_server`
（只隐藏一台，另一台费用仍在）。

**仍存 / Remaining.** DB 迁移默认值按约束保持 1（存量服务器继续公开）；只有
新建 API 默认 false。

## P2 #7 会员离线操作 30s 报红超时 / Member offline apply 30s timeout

**根因 / Root cause.** `ApplyPendingProvider` 对会员 `canPollServers=false`，但
仍把 pending 响应转成 `watch`；没有服务器数据 → 相位一直 pending，到 30 秒
变红色 timeout，文案让会员「检查 Agent 是否在线，然后手动应用配置」，而会员
没有服务器权限也无法处理。

**修复 / Fix.** 会员（`canPollServers=false`）写入返回 pending 时把 watch 标为
`passive`，不进入超时 / 轮询，立即渲染中性 `data-phase="saved"` 提示「已保存，
Agent 上线后自动生效」+ 说明，可关闭；`useServers` 仍只在 `canPollServers &&
withinDeadline` 时请求，绝不轮询无权限的 `/servers`。管理员行为 / 文案不变。

**测试 / Tests.** `web/src/components/applyPendingDisplay.test.mjs` 新增
`members get the neutral saved notice without polling or a 30s timeout`，断言
`passive: !canPollServers`、`data-phase="saved"`、中英 `memberSavedTitle` /
`memberSavedDesc` 与既有 `canPollServers={isAdmin}` 不轮询契约；既有 watcher /
超时 / 节点写路径用例保持。

**仍存 / Remaining.** 会员的失败列表（`apply_failures`）仍按原样显示给会员
（写库已保存但服务器 apply 失败）；这是真实失败而非超时误报。成功 / CLI 拉起
后 Agent 上线自动生效依赖既有重连补发 + 自愈。

## 验证 / Verification

- `make check`：通过 / passed
- `./scripts/e2e.sh`：通过 / passed
- `make test-install`：通过 / passed
