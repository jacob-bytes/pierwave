# 第十四轮报告最后剩余的低优先级项 / Round 14 remaining low-priority items

> 只改 `crates/domain`、`crates/master`、`web/src` 与 `docs`；未改 agent / proto /
> scripts，未 commit / 发版。无新迁移、无协议字段变更（`series.weighted` 是
> HTTP API 的纯增量字段）。
>
> Only `crates/domain`, `crates/master`, `web/src` and `docs` were changed;
> agent / proto / scripts were untouched; nothing was committed or released.
> No new migration and no wire-protocol change (`series.weighted` is a purely
> additive HTTP API field).

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | 成员转发目标解析失败回退本地解析 / member target resolution failure fell back to local DNS | 已修 / Fixed |
| 2 | 订阅泄露预警只在会员打开门户时触发 / leak alert only on portal GET | 已修 / Fixed |
| 3 | 筛选后趋势图「计费流量」是原始流量 / filtered trend billed traffic was raw | 已修 / Fixed |
| 4 | 英文界面事件说明是后端中文 / English event details showed Chinese | 已修 / Fixed |
| 5 | 内置默认规则模板名称/描述是中文数据 / built-in rule-template text was Chinese data | 已修 / Fixed |

## 1. 成员目标解析失败 fail-closed / Member-target resolution failure fails closed

**根因.** `desired::member_target_blocked` 在 `TargetGuard::resolve` 返回
`Resolved::Failed` 时返回 `None`，规则继续下发但没有 `resolved_ip`；新 Agent
见到 `None` 会本地重新解析，绕开主控 DNS pin 与私网复查（DNS rebinding）。

**改动.** 解析失败时与命中 forbidden / 私网一样返回原因字符串：该成员转发/链
本次不下发，写入 `desired_snapshots.suppressed_rules` 并产生 warning；数据库行
保留，5 分钟对账在解析恢复后自动重新应用。IP 字面量由 `TargetGuard` 直接返回
（不查 DNS），不受影响；管理员规则/服务器间跳点/隧道地址不受成员限域，继续
保留 `resolved_ip=None` 的既有回退语义（`resolve_pinned_ip` 保持原行为并在文档
写清边界）。

**测试.** `routes::desired::tests::desired_state_suppresses_member_targets_that_resolve_internal_and_recovers`
（解析失败 → 转发与链均被抑制并写入 suppressed；恢复 → 自动回归且重新 pin）、
`failed_lookup_still_allows_member_ip_literals_and_admin_fallbacks`（IPv4/IPv6
字面量正常、管理员规则仍回退 None）、
`member_target_resolution_recovery_is_reapplied_by_reconcile`（reconcile 自动
重发，失败消失、恢复带回 pinned 地址）。原有 blocked / owner 资格测试保留。

**文档.** `docs/USER-FORWARDS.md` 目标 DNS 复查、协议 36 / 37 与剩余 TOCTOU 段落
已改为 fail-closed 口径。

**仍存.** 管理员 / 服务器间跳点 / 隧道地址解析失败仍回退 Agent 本地解析（既有
受信任边界内的行为）；主控解析到 Agent 建连之间的 DNS 变化仍是既有 TOCTOU，
但成员目标已不会以未锁定状态下发。

## 2. 订阅拉取后立即评估泄露预警 / Leak alert evaluated after fetch recording

**根因.** `routes/me.rs::subscription_alert` 只在会员打开门户的 GET 接口里
评估 / 入队；真正的可疑订阅拉取只写 `subscription_fetches`，不会触发预警。

**改动.** 抽出共享的评估 / 入队实现（`subscription_alert_for_user` /
`enqueue_leak_alert` / `check_leak_alert_after_fetch`）。`routes/subscribe.rs`
在成功写入拉取记录后（新客户端告警之后）立刻按同一用户评估：仅对已绑定
Telegram 的用户扫描最近 24 小时记录（未绑定直接 no-op），疑似 warning 按既有
`leak:<user>:<YYYY-MM-DD>` 每日去重入队；评估 / 入队失败只 warn，不影响订阅
响应。GET `subscription-alert` 继续保留相同副作用并共用实现；偏好关闭仍入队、
outbox 发送时跳过（既有语义不变）。

**测试.** `routes::subscribe::tests::suspicious_fetches_enqueue_a_daily_leak_alert_without_opening_the_portal`
（不调用 me security 接口，3 个不同 IP 的订阅拉取后 outbox 出现 1 条 leak；
单 IP 不误报；同日第 4 个 IP 不重复入队；另一用户不受影响）、
`suspicious_fetches_for_unbound_user_are_a_noop`；原有 12 条
`subscription_alert_*` 测试（含每日去重与偏好）全部保留通过。

**文档.** `docs/SUBSCRIBE.md` 第 9 节、`docs/USER-TELEGRAM.md` 事件入队表与
取舍段落已更新。

**仍存.** 每用户每次成功拉取最多扫描最近 24 小时 ≤200 行（既有行数上限），
未绑定用户不扫描；没有新增周期扫描。

## 3. 概览 series 带真实计费流量 / Overview series carries real weighted traffic

**根因.** `/api/v1/overview` 的 `series` 只有 uplink/downlink；筛选后前端把
`uplink + downlink` 当 `weighted` 展示，但 `/stats/traffic.weighted` 才是节点
倍率 / 规则换算后的真实计费口径（原始 ≠ 计费）。

**改动.** 领域层 `SeriesPoint` 增加纯增量字段 `weighted`；全站
（`traffic_snapshot_all`）与筛选（`traffic_snapshot_scoped`）两条聚合都
`SUM(weighted)`（`traffic_daily_rollup.weighted`），空筛选补零也带 `weighted:0`。
前端 `TrafficView` 优先使用 `point.weighted` 生成趋势 tooltip 的「计费流量」与
7 天总量 KPI；旧主控缺字段时才回落 `uplink + downlink` 并显示明确的
`overview.trafficWeightedFallback` 中英标签。全量旧路径仍走
`/stats/traffic`，行为不变。

**测试.** `routes::overview::tests::overview_series_carries_real_weighted_traffic_for_all_and_scoped_requests`
（raw 100 / weighted 250 时全站与单服务器筛选都返回 250；与 `/stats/traffic`
同口径；空筛选补零）、原 `overview_returns_the_full_contract_in_one_response`
改为断言 `series.weighted`；`round14RemainingLowPriority.test.mjs` 断言前端
使用 `point.weighted`、无 `uplink+downlink` 冒充与 fallback 标签/双语词典。

**文档.** `docs/OVERVIEW-SERVER-FILTER.md` 过滤语义表与响应说明已补 `weighted`。

**仍存.** 旧主控（无 `weighted`）筛选后仍只能按原始合计显示，但界面有明确
fallback 标签；这不是新主控路径的问题。

## 4. 事件说明按界面语言渲染 / Localized enforcement event messages

**根因.** `enforcement_events.message` 是写入时的中文句子，`EventsPanel` 直接
展示 `event.message`，英文界面因此是中文。

**改动.** 前端 `lib/meEvents.ts` 新增 `enforcementEventMessage`：优先用事件的
结构化字段（`kind` / `reason` / `username` / `server_name`，API 早已返回）与
中英 reason 词典拼出当前语言说明；`removed` / `restored` 两种 kind 都覆盖，
未知 reason 原样保留，未知 kind 回落后端 `message`（旧/未来事件兼容）。
`EventsPanel` 改为调用它，不再直接显示后端中文 `message`；用户侧
`AccountActivityList` 原本就按结构化字段双语展示。Telegram 通知 payload 仍是
结构化字段、按绑定 locale 渲染（既有实现），无中英混排。新增
`events.message.removed` / `restored` 中英词典；中文 reason 文案与后端事件
message 用词对齐（如「套餐已到期」）。

**测试.** `round14RemainingLowPriority.test.mjs`：中文输出与事件语句一致，
英文仅英文（不混排中文）、包含用户名/服务器/原因，未知 reason 保留、未知
kind 回落；并断言 `EventsPanel` 不再使用 `{event.message}`。后端原事件 API
字段与环境测试保持不变（旧事件仍可读）。

**仍存.** 后端 API 的 `message` 字段仍保留中文原文（为旧前端/API 消费者兼容），
新界面不直接展示它；第三方若直接用该字段仍需自行本地化。

## 5. 内置默认规则模板本地化 / Built-in default rule-template localization

**根因.** 迁移 `0010` 写入的内置默认模板名称「默认」、说明「大陆直连，其余
走代理」作为数据库文案直接显示，英文界面仍为中文。

**改动.** 前端 `lib/builtinRuleTemplate.ts`（由 `lib/ruleTemplates.ts` re-export）
识别「未被改过的内置默认模板」（固定 id + 默认中文文案），按当前语言返回
`rules.builtinDefaultName` / `rules.builtinDefaultDescription`；管理员改过名称
/说明后按自定义模板原样显示，自定义模板完全不变。已接入规则模板列表、编辑/
删除对话框、用户/套餐绑定下拉、订阅管理下拉（只带 id+生效名称的行）与审计
日志查找表。编辑内置默认模板时表单按当前语言显示，但未改动的字段提交时仍写回
原库值（避免把翻译文本写进共享数据）。无迁移、旧数据兼容。

**测试.** `round14RemainingLowPriority.test.mjs`：英文 `Default` /
`Mainland China direct, everything else via proxy`、中文原值、自定义模板原样、
改过内置模板原样、订阅行 id+name 本地化；并断言各展示点使用 helper 与两语言
词典键。

**仍存.** 内置模板的底层库内文案保持中文（迁移与旧数据不变），仅界面按语言
本地化；搜索/排序等若直接用数据库名称仍按中文，本轮不涉及。

## 验证 / Verification

- `make check`
- `./scripts/e2e.sh`
- `make test-install`
