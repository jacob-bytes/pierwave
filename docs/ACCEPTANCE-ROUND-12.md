# 第十二轮验收中等项修复 / Round 12 acceptance medium-severity fixes

> 后续状态 / Follow-up: 本文件记录验收当时的状态。此后 `546611a7` 已用 `0096`
> pending 事件 + ApplyResult 确认修复第 7 项；`0ce888cf` 修了并发测试与用户徽标
> 文案；`be6ddae9` 将写路径自动重试上限降为 1 次。


本轮只改 `crates/domain`、`crates/master`、`web/src` 与文档；不改 protocol / agent /
scripts，不提交、不发版。下表先给结论，随后逐项列出根因、修复与测试。

This round only changes `crates/domain`, `crates/master`, `web/src` and docs; it
does not touch protocol / agent / scripts and does not commit or release. The
summary comes first, then each item's root cause, fix and tests.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | API 报失败但写入已提交 / failure reported after commit | 已修 / Fixed |
| 2 | 删除节点留下死路由规则 / dangling routing rule after node delete | 已修 / Fixed |
| 3 | 升级批次卡 running / stuck upgrade batch | 已修 / Fixed |
| 4 | 删套餐后订单卡 paid / paid order after package delete | 已修 / Fixed |
| 5 | 会员门户用量口径 / member usage aggregation | 已修 / Fixed |
| 6 | 恢复旧备份预览遗漏消失的服务器 / restore preview omits removed servers | 已修 / Fixed |
| 7 | enforcement 事件提前落库 / enforcement events committed before apply success | **未做 / Not done**（见下 / see below） |
| 8 | 批量升级遇已目标版本 / 离线服务器 / batch upgrade with already-target / offline servers | 已修 / Fixed |
| 9 | 套餐限速只下发到有链的服务器 / speed-limit change not dispatched to node-only servers | 已修 / Fixed |
| 10 | 链快照 / 链模板引用的服务器删除无保护 / chain snapshot / template server references | 已修 / Fixed |

## 1. API 报失败但写入已提交——写入已提交后以 `applied=false` 返回

**根因 / Root cause.** 节点（以及出站、路由、forward、链）的写接口先落库，再经过
`desired::write_apply*` 等待 apply；apply 因 `nic_name` 未上报、渲染失败、base 解析
或 Agent 回报失败而报错时，接口沿用了非 2xx。此时写入已经提交：建节点返回 400
但列表里已有节点，删节点返回 400 但节点已不存在、再删得到 404。

Node (and outbound / routing-rule / forward / chain) write handlers committed the
row first and then awaited apply. When apply failed (unreported `nic_name`, render or
base-resolution failure, or a failed Agent result), the handler returned a non-2xx
error even though the write was committed: create returned 400 while the node was
already listed; delete returned 400 while the node was gone (second delete: 404).

**修复 / Fix.** 新增 `desired::write_apply_lenient`（单服务器）并把多服务器
`write_apply_servers` 替换为 `write_apply_servers_lenient` 的使用。写库提交后的
任何 apply 失败都收敛为 **200 + `applied=false` + `apply_error` / `apply_failures`**，
保留 dirty 标记与队列最多 1 次自动重试。前端节点表单/删除框本来就会在
`applied === false` 时显示未确认提示，不再把 502 当成「保存失败」。NIC 校验仍在
保存前做 `server.nic_name_not_found`（已知网卡名不符）的 400；从未上报网卡按
既有 nic.rs 约定允许先保存、但阻断下发并在响应里说明，不能报成写失败。

Added `desired::write_apply_lenient` (single server) and switched the multi-server
write routes to `write_apply_servers_lenient`. Any apply failure after the database
commit is now collapsed into **200 + `applied=false` + `apply_error` /
`apply_failures`**, preserving the dirty flag and up-to-3 queue retries. The node
form/delete dialog already shows an unconfirmed toast for `applied === false` and
no longer treats a 502 as "save failed". NIC validation before the write is kept
(`server.nic_name_not_found` for a known-but-wrong name); an unreported NIC still
follows `nic.rs`: save is allowed, apply is blocked and explained in the response.

**测试 / Tests.** `routes::nodes::tests::failed_immediate_node_apply_keeps_dirty_flag_for_retry`、
`deleting_a_node_when_nic_is_unavailable_returns_ok_with_apply_failure`（新建与删除
两种场景：200 + `applied=false`、写入结果已生效、再删 404、脏标记保留）、
`node_apply_failure_is_returned_with_agent_error_and_rows_are_marked`、
`failed_write_apply_is_retried_until_the_agent_applies_it`。

## 2. 删除节点留下死路由规则

**根因 / Root cause.** `server_routing_rules.inbound_tag` 保存节点 tag。删除节点只
删 `nodes` 行，规则仍在；Xray 接受悬空 `inboundTag`，规则永远不匹配，但它引用的
出站又被 `outbound.in_use` 保护挡住，导致出站也删不掉（或无法改名）。

`server_routing_rules.inbound_tag` stores a node tag. Deleting the node removed only
the `nodes` row, leaving the rule behind. Xray accepts the dangling `inboundTag`, the
rule never matches, and the outbound it targets stays `outbound.in_use` and can no
longer be deleted or renamed.

**修复 / Fix.** `repo::nodes::delete` 改为 `BEGIN IMMEDIATE` 事务：读出节点
`server_id` / `tag`，在同一事务里 `DELETE FROM server_routing_rules WHERE server_id =
? AND inbound_tag = ?`，再删节点。要么都删，要么都不删，不留死规则。

`repo::nodes::delete` now runs in a `BEGIN IMMEDIATE` transaction: read the node's
`server_id` / `tag`, delete `server_routing_rules` rows for that server and tag, then
delete the node. Either both disappear or neither does; no dangling rule remains.

**测试 / Tests.** `routes::routing_rules::tests::deleting_a_node_removes_rules_that_reference_it_and_frees_the_outbound`：
创建引用节点的规则 → 删节点 → 规则列表为空 → 出站可正常删除。

## 3. 升级批次卡 running

**根因 / Root cause.** `agent_upgrade_batch_items.server_id` 外键是
`ON DELETE CASCADE`。唯一/第一个未开始的服务器被删除后 items 变空，`active()` 只选
`EXISTS(queued/running item)` 的批次，空批次再也不会被 runner 扫到，永远
`running / items:[]`。

`agent_upgrade_batch_items.server_id` has `ON DELETE CASCADE`. Deleting the only or
first queued server leaves `items:[]`; `active()` only selected batches with a
`queued`/`running` item, so the empty batch was never visited again and stayed
`running / items:[]`.

**修复 / Fix.** `repo::upgrade_batches::active` 增加 `b.status = 'running'` 的条件；
空 items 的批次由 `final_batch_status` 判为 **cancelled**（没有任何服务器被升级，
不能谎报 succeeded）。删除队列首台后，remaining queued 仍会正常触发。

`active()` now also selects `b.status = 'running'`; an empty-items batch is finalized
as **cancelled** by `final_batch_status` (nothing was upgraded, so it must not claim
`succeeded`). Removing the first queued server still lets the remaining queued items
trigger normally.

**测试 / Tests.** `scheduler::tests::deleting_the_only_queued_batch_server_finalizes_the_batch`、
`deleting_the_first_queued_server_still_runs_the_remaining_items`。

## 4. 删除套餐后订单卡 paid

**根因 / Root cause.** `packages::delete` 只检查 `user_packages` 引用，不检查
`orders`。删除后 pending 订单可以 mark-paid，但 fulfill 只能返回
`order.package_unavailable`，而 paid 又不是 pending，取消接口一律 409——订单永久
卡住。

`packages::delete` checked `user_packages` references but not `orders`. After the
delete a pending order could still be marked paid, but fulfillment returned
`order.package_unavailable` and cancellation only accepts pending, stranding the
order forever.

**修复 / Fix.** 新增 `repo::packages::delete` 的事务化返回结果：在同一个
`BEGIN IMMEDIATE` 里检查套餐存在、用户实例引用、`status IN ('pending','paid')`
的未完成订单，再删行。有未完成订单返回 400 `package.open_orders`（`params.count`），
提示先取消或开通；取消 pending 后可正常删除。冲突检查与删除原子化，避免并发下单
落在 COUNT 与 DELETE 之间。

The repository `delete` now returns a typed outcome from one `BEGIN IMMEDIATE`
transaction: verify existence, `user_packages` references, then `pending` / `paid`
open orders before deleting. Open orders return 400 `package.open_orders`
(`params.count`) with a bilingual message; after the pending order is cancelled the
package deletes normally. Check-and-delete is atomic against a concurrent order.

**测试 / Tests.** `routes::packages::tests::deleting_a_package_with_open_orders_is_rejected`
（pending 阻止、paid 阻止、取消后成功）；i18n `package.open_orders` 中英双语。

## 5. 会员门户用量口径

**根因 / Root cause.** `/me/summary` 使用 `users.used_bytes`（账号终身累计）减去
`primary` 最新卡的额度；旧卡用尽再买新卡时，remaining 立即变成 0。订阅头
`Subscription-Userinfo` 与断流资格用的是「当前生效实例」口径（`status = active`）。

`/me/summary` used the lifetime `users.used_bytes` against the newest card's quota,
so buying a new card after exhausting the old one showed `remaining: 0`. The
subscription header and enforcement eligibility use the currently active instances.

**修复 / Fix.** `summary` 先筛出 `status_at(now) == "active"` 的实例：`used_bytes`
取这些实例 `used_bytes` 之和，额度用订阅头同款 `clamped_total(aggregate_quota,
users.quota_bytes)`，与 `subscribe::traffic_for` 同一口径。没有生效实例但仍有历史
套餐时 `remaining_bytes = 0`（耗尽状态），完全没有套餐仍是 null；`user.used_bytes`
仍保留终身值。旧卡用尽 + 新卡剩余 4800 → 返回 200/5000 口径的 200 remaining 等
正确结果；新卡也用尽 → status exhausted / remaining 0。

`summary` filters `status_at(now) == "active"` instances, sums their `used_bytes`,
and clamps `aggregate_quota` with the account quota exactly like
`subscribe::traffic_for`. With no active instance but existing historical packages,
`remaining_bytes = 0` (exhausted); with no package at all it stays null;
`user.used_bytes` keeps the lifetime value. Exhausted old card + new card shows the
new card's remaining (e.g. used 200 / quota 5000 → 4800); exhausting the new card
yields `exhausted` and 0.

**测试 / Tests.** `routes::me::tests::summary_usage_uses_active_instances_not_lifetime_history`；
既有 `summary_reports_all_four_states_and_handles_no_package` / `summary_is_scoped_to_the_session_user`
按实例口径调整了测试种子（不再只写 lifetime）。

## 6. 恢复旧备份预览遗漏会消失的服务器

**根因 / Root cause.** `restore_preview` 只比较设置差异与 token 变化；当前库有、
备份里没有的服务器恢复后会消失，现场 Agent 下次注册/重连拿 invalid token 并停掉
Xray，管理员在调度恢复前完全看不到该影响。

`restore_preview` compared only settings and token changes. Servers created after the
backup are absent from the backup and disappear on restore; their Agents later fail
registration with an invalid token and stop Xray, and the admin saw none of it before
scheduling the restore.

**修复 / Fix.** `POST /api/v1/backup/restore` 响应新增
`servers_removed_by_restore: { count, items: [{ id, name, reason: "not_in_backup" }] }`；
`restore_preview` 用当前服务器 id 集合减备份 id 集合，按名称排序。前端
`restoreDiff.ts` 增加归一化（去重、缺 reason 回退 `not_in_backup`、count 与 items
对齐）；`RestorePreviewNotice` 新增 destructive 折叠区块，列出名称、id 与中英双语原因。
旧后端缺字段按 0 台处理。审计详情只记数量。

The restore response now includes
`servers_removed_by_restore: { count, items: [{ id, name, reason: "not_in_backup" }] }`;
the preview computes current minus restored server ids. The frontend normalizes it
(dedupe, default reason, count aligned) and `RestorePreviewNotice` renders a
destructive collapsible section with name, id and the bilingual reason. Old backends
missing the field show 0; the audit detail records only the count.

**测试 / Tests.** `routes::backup::tests::restore_response_reports_settings_rollback_and_token_refresh`
（备份后新建服务器出现在 items 且 reason=not_in_backup）、
`restore_response_settings_diff_is_empty_when_nothing_changed`（0 台时 items 为空）；
`web/src/lib/restoreDiff.test.mjs` 的 removed-servers 归一化与双语词典断言。

## 7. enforcement 移除/恢复事件提前落库——本轮未做

**状态 / Status: 未做 / Not done.**

**根因 / Root cause.** `enforcement::apply_server` 用 `desired::publish` 只把
Desired 推给在线连接并先写快照，随后立刻用快照差集写 `enforcement_events`（并发送
Telegram 通知）；`routes::desired::write_apply_all_servers` 也在拿到确认结果后直接
补写事件。Agent 回报失败时事件已经落库，而写路径队列的重试不会再补写事件
（且快照已变，差集消失），出现「日志说已加入服务器配置但 apply 失败、之后不重试」。

`enforcement::apply_server` calls `desired::publish`, which pushes Desired and writes
the snapshot, then immediately writes `enforcement_events` from the snapshot diff
(and sends Telegram); `write_apply_all_servers` also records events after receiving
the result. A failed Agent apply still leaves an event in the DB, and the queue retry
will not re-emit it (the snapshot already changed). That produces "added to server
config" logs when apply failed, with no retry of the event.

**为什么本轮不做 / Why not done now.** 要正确修复需要把「用户差集」挂到
`ApplyResult` 成功事件（或新增 pending 事件状态 + 迁移 + 前端/通知展示），并让
写路径重试成功后再补事件；这涉及 Agent 回执时序、快照与队列多个写路径以及
通知去重，改动面明显超过前九项，容易留下半成品。按任务允许的「若复杂可明确不做」，
本轮保持现状并在 [APPLY-STATUS.md](APPLY-STATUS.md) 与本文件记录边界；建议后续
单独一轮实现「pending 事件 + 成功回执提升为正式事件」并迁移历史事件。

A correct fix must tie the user diff to an `ApplyResult` success (or add a pending
event state plus migration and UI/notification rendering) and make queue retries
emit the event after success. That spans Agent acknowledgement ordering, snapshot and
queue write paths, and notification dedupe. Per the task's explicit allowance to skip
when too complex, it is left untouched and recorded here and in APPLY-STATUS; a
follow-up should add a pending event state promoted on success.

## 8. 批量升级遇已目标版本 / 离线服务器

**根因 / Root cause.** runner 把 `trigger_single_upgrade` 的任何错误都标成 failed；
`stop_on_failure=true` 时一个 `agent.upgrade.not_newer`（已是目标版本）或
`agent.upgrade.current_unknown`（离线未上报版本）就会把剩余 queued 全部 skipped、
批次 failed。

The runner marked every `trigger_single_upgrade` error as failed. With
`stop_on_failure=true`, a single `agent.upgrade.not_newer` (already at target) or
`agent.upgrade.current_unknown` (offline / no reported version) skipped the rest and
failed the whole batch.

**修复 / Fix.** `is_skippable_batch_error` 识别 `agent.upgrade.current_unknown`
（离线未上报版本）与**版本相等**的 `agent.upgrade.not_newer`（已是目标版本），
item 标为 **skipped** 且不设置 `saw_failure`；剩余服务器继续触发。目标是降级
（比当前旧）的 `not_newer` 仍算真正失败，保持 `stop_on_failure` 对降级请求的
中止语义（e2e 的降级用例依赖这一点）。

边界：**从未上报过 `agent_version` 字段（NULL，未配对的全新服务器）**不算
「离线可跳过」——它是配置/未上线问题，仍按 failed 触发 stop_on_failure（e2e
的未上线降级用例依赖）。已上报过版本字段（含空串）但当前离线/无版本的服务器才
按 skipped 处理。

`is_skippable_batch_error` recognizes `agent.upgrade.current_unknown` (offline / no
reported version) and `agent.upgrade.not_newer` **only when the versions are equal**
(already at target): the item becomes **skipped**, `saw_failure` stays false, and
remaining servers continue. A downgrade target (older than current) is still a real
failure so `stop_on_failure` keeps its semantics (the e2e downgrade case relies on it).

Boundary: a brand-new server whose `agent_version` field is **NULL (never
reported, not paired)** is not "offline and skippable" — it is a setup/never-online
failure and still fails with stop_on_failure (the e2e not-yet-online downgrade case
relies on this). Only a server that reported a version field (even an empty string)
but is currently offline / unknown is skipped.

**测试 / Tests.** `scheduler::tests::batch_skips_already_at_target_and_offline_servers_without_stopping`
（三台：已目标版本 skipped、离线 skipped、可升级 running，随后成功且批次 succeeded）。

## 9. 套餐限速只下发到有链的服务器

**根因 / Root cause.** `packages::update` 只在节点范围变化时调用
`mark_all_servers_dirty`；改 `speed_limit_kbps` 不标脏。只有碰巧因别的写路径（如带链
服务器）apply 的服务器才拿到新的 Xray client level / `bufferSize`，纯节点服务器
一直用旧档位。

`packages::update` only marked servers dirty when the node scope changed. Changing
`speed_limit_kbps` marked nothing; only servers that happened to apply for another
reason (e.g. chain servers) picked up the new Xray client level / `bufferSize`, while
node-only servers kept the old tier.

**修复 / Fix.** 更新后比较归一化后的限速值（None / 0 都表示不限，不算变化）；
值变化就对所有带期望态的服务器 `mark_all_servers_dirty`，走既有 30s 去抖队列。
`desired::render` 的 `eligible_pairs` 已为每个节点 grant 带 `speed_limit_kbps`，无需
协议变更。

After the update, compare normalized speed values (None / 0 both mean unlimited and
do not count as a change); on change call `mark_all_servers_dirty` for all servers
with a desired state, using the existing 30s debounce. `desired::render` already
carries `speed_limit_kbps` on every node grant through `eligible_pairs`; no protocol
change is needed.

**测试 / Tests.** `routes::packages::tests::changing_speed_limit_marks_node_only_servers_dirty_and_applies`
（带节点服务器、改速后 `has_pending`、worker 下发新 Desired，`policy.levels.1.bufferSize`
从 62 变 312）。

## 10. 链快照 / 链模板引用的服务器删除无保护

**根因 / Root cause.** `servers::delete` 只检查 `chain_group_members`（活跃成员）。
`chain_templates.groups_json` 与 `chains.disabled_groups_json` 都是无外键的 JSON，
同样保存 server_id；删服务器后模板/停用快照仍是悬空引用，按模板建链或重新启用
链时才报错。

`servers::delete` only checked `chain_group_members` (active members). Both
`chain_templates.groups_json` and `chains.disabled_groups_json` are JSON without
foreign keys and also store server ids; after deleting the server they remain dangling
until template creation or chain re-enable fails.

**修复 / Fix.** 新增 `repo::chains::template_references` 与
`disabled_snapshot_references`（解析 JSON，分别识别 `server_ids` 数组与 `server_id`
字段）。`servers::delete` 在这两种引用存在时返回 409：
`server.in_use_by_chain_template` / `server.in_use_by_chain_snapshot`，带服务器名与
模板/链名；管理员先修改或删除引用后再删服务器。i18n 中英键已补。

Added `repo::chains::template_references` and `disabled_snapshot_references`
(parse JSON, matching `server_ids` arrays and `server_id` fields respectively).
`servers::delete` now returns 409 with `server.in_use_by_chain_template` /
`server.in_use_by_chain_snapshot` plus names when such references exist; edit or
delete the references first. Both i18n dictionaries have the new keys.

**测试 / Tests.** `routes::servers::tests::deleting_a_server_referenced_by_a_chain_template_or_snapshot_is_rejected`
（模板引用 409、删除模板后被停用快照引用 409、删链后删除成功）。

## 验证 / Verification

Requirement: run `make check`, `./scripts/e2e.sh`, `make test-install`. Results are
recorded in the handoff message; all new tests above are part of `make test`.

## 仍未做的边界 / Remaining boundaries

- **第 7 项 enforcement 事件时序**未修（见上）。现有行为：事件仍在 `publish` 后立即
  落库，Agent 失败不会撤回事件，也不会在后续队列重试成功时补写。
- 第 1 项的响应语义变化：写库提交后 apply 失败不再返回 502/400，而是 200 +
  `applied=false` + `apply_error` / `apply_failures`。这是有意的契约变化，更新了
  `docs/APPLY-STATUS.md` 与 `docs/ERRORS.md`；前端 `isApplySavedFailureError` 旧
  分支保留为兼容，但正常新后端不再触发。
- 第 4 项只阻止删除，不自动取消/退款已有订单；已有异常数据（套餐已被删、订单
  paid）仍需人工迁移处理。
- 第 10 项保护只覆盖 JSON 内的 server_id 引用；已残留的悬空模板/快照需管理员自行修改。
- 无新增数据库迁移（本轮所有修复复用现有表结构）。

- **Item 7 enforcement event timing** is not fixed (see above). Events are still
  written right after `publish`; an Agent failure does not retract them and a later
  queue retry does not emit them.
- Item 1 changes the write contract: after commit, apply failure is 200 +
  `applied=false` + `apply_error` / `apply_failures` instead of 502/400. This is
  intentional and is reflected in `docs/APPLY-STATUS.md` and `docs/ERRORS.md`; the
  legacy `isApplySavedFailureError` frontend branch remains for compatibility but
  the new backend no longer triggers it.
- Item 4 only blocks deletion; it does not auto-cancel/refund existing orders.
  Already-corrupt rows (deleted package + paid order) need manual migration.
- Item 10 only protects JSON server_id references; pre-existing dangling
  templates/snapshots still need manual edits.
- No new database migration is added; all fixes reuse the existing schema.
