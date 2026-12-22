# 第十六轮后续：DNS pin 稳定性、月度重置事务与只读复核
# Round 16 follow-up: DNS pin stability, monthly reset transaction, read-only audit

> 只改 `crates/domain`、`crates/master`、`docs`；不改 `crates/agent` /
> `crates/proto` / `scripts`，不提交、不发版、不改版本号。迁移只追加
> `crates/domain/migrations/0104_desired_pins.sql`，历史迁移未修改。
>
> Only `crates/domain`, `crates/master` and `docs` are changed; `crates/agent`,
> `crates/proto` and `scripts` are untouched. No commit, release or version bump.
> The only migration is the appended
> `crates/domain/migrations/0104_desired_pins.sql`; historical migrations are unchanged.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | DNS pin 轮换 / 扩集合抖动导致每 5 分钟重发 | 已修 / Fixed |
| 2 | 月度重置 DEFERRED 在并发写者下失败 / 丢扣减 | 已修 / Fixed |
| 3 | 泄露周期扫描跨 UTC+8 零点 | 复核正确并补回归测试 / Verified, regression test added |
| 4 | 已知用户名 `bad_password` 逐条审计被滥用？ | 复核为有界，无需改 / Bounded, no change |
| 5 | 其它“未独立复核”前轮项 | 已复核，无新增明确低风险 bug / Checked, no new low-risk bug |

## 1 DNS pin 稳定选择与旧 pin 保留 / Stable DNS pin selection

**根因 / Root cause.** `preferred_pinned_address` 取 resolver 返回顺序里的第一个
IPv4；DNS 轮询 / CDN 轮换答案顺序时地址集合没变但 `resolved_ip` 变了，期望态
指纹随之改变，5 分钟 `recheck_forward_pins` 对账每轮都标脏并重发整份期望态。
集合扩大（新增一个更小地址）同样会无谓切换 pin。

**修复 / Fix.**

- 地址选择确定且与 resolver 顺序无关：优先 IPv4；同族按 IP 字节序取最小
  （IPv4 取最小，只有 AAAA 时取最小 IPv6）。`TargetGuard` 的 forbidden /
  私网过滤逻辑未改，只在已通过校验的本次解析集合内选择。
- 新增迁移 `0104`，给 `desired_snapshots` 追加 `pins TEXT`（host → IP 的 JSON）。
  `DesiredConfig.pins` 与 `desired::publish` / 旧快照回填都会随快照保存本次
  真正写入的 pin。`desired::render` 读取上次发布快照的 pin：若 old pin 仍在
  本次解析集合中，优先保留它；旧 pin 不在集合里才选稳定新 IP。新渲染的
  `pins` 随下一次发布快照更新。
- 只有**实际选中的 pin 变化**才改变期望态指纹并由 5 分钟对账标脏重发；
  resolver 只换顺序、或集合扩大但 old pin 仍保留时，指纹不变，不再每轮
  bump `config_version` / 重发。pin 真的变化时 xray 内容逐字节不变，Agent 的
  `apply_state` 按 xray 内容指纹跳过 xray 重启，只收敛 forwards；其它未变化
  的转发项保持原配置（不改 Agent）。

**测试 / Tests.**

- `routes::desired::tests::preferred_dns_pin_is_order_independent_and_keeps_the_previous_pin`：
  同一集合不同顺序选择一致；双栈优先 IPv4；同族按字节序；old pin 在集合中
  （即使新增更小地址）保持；old pin 消失换稳定新 IP；仅 IPv6 的旧 pin 也保留。
- `routes::desired::tests::dns_pin_keeps_published_pin_across_reorder_and_only_reapplies_when_it_disappears`：
  真实 apply 落快照后，打乱顺序并扩大集合 → `reconcile_once` 不触发重发、
  版本 / 指纹不变、xray 逐字节不变；old pin 消失 → 对账触发版本 2 并下发新的
  稳定 IPv4。
- 既有 `desired_state_pins_dns_answers_and_keeps_failed_targets_unpinned`、
  `tunnel_dns_pins_cover_dialer_and_downstream_remotes`（仅 IPv6 / 解析失败 /
  管理员回退 / 多目标 / 隧道）与 `dns_pin_change_changes_fingerprint_and_reconciles_to_reapply`
  全部继续通过。

**仍存 / Remaining.** pin 真的变化仍会 bump 版本并重发整份期望态（协议没有
局部 pin 更新），但 Agent 不会重启未变的 xray / 未变化的转发项；旧 pin 只要
一直在解析集合中就会一直保留（这正是“集合顺序 / 扩大不抖动”的意图），只有
它离开集合才切换。DNS pin 的 TOCTOU 边界与 5 分钟解析缓存语义未变。

## 2 月度重置改为 `BEGIN IMMEDIATE` / Monthly reset transaction

**根因 / Root cause.** `user_packages::apply_reset`（`run_daily_reset` 与
`run_reset_catch_up` 共用）用 `pool.begin()`（SQLite `BEGIN DEFERRED`）：事务先
SELECT 建立读快照，真正 UPDATE 时才申请写锁；并发写者在 SELECT 和 UPDATE 之间
提交时，SQLite 以 `SQLITE_BUSY_SNAPSHOT`（`database is locked`）拒绝升级，整批
重置失败，或只能看到旧用量而丢并发写入的扣减。

**修复 / Fix.** 改用既有 `WriteTx::begin(pool)`（`BEGIN IMMEDIATE`）提前拿写锁
并按既有 `busy_timeout` 等并发写者提交；事务内仍通过 `tx.conn()` 条件重读
`used_bytes`、条件 UPDATE、饱和扣减用户总量，最后 `commit`。候选筛选、过期卡
排除、水位条件、幂等语义、报告计数都保持不变。

**测试 / Tests.**

- 现有 `reset::tests::*`（正常日重置、跨月补跑、过期卡、小月、改重置日、幂等、
  扣减饱和等）全部通过。
- 新增 `reset::tests::daily_reset_waits_for_concurrent_writer_and_deducts_fresh_usage`：
  文件库 + WAL 下一个并发写者持 `WriteTx` 写锁并追加 1000 字节（实例
  3000 → 4000，用户 5000 → 6000）；重置必须等待写锁（证明 `BEGIN IMMEDIATE`），
  写者提交后报告 `instances=1, deducted_bytes=4000`、实例清零、用户剩 2000，
  不能出现 `database is locked`，也不能按旧快照只扣 3000。

**仍存 / Remaining.** 写锁等待上限仍是既有 `busy_timeout`（10 秒）；超过时本轮
重置报错，水位不会推进，下一轮调度重试，不会二次扣减。

## 3 只读复核 / Read-only audit

### 3.1 泄露扫描跨 UTC+8 零点 / Leak scan across UTC+8 midnight — 正确 / correct

`run_leak_alert_scan_from` 的一轮内所有用户共用调用方传入的 `now`；去重键
`leak:<user>:<business_date>` 的日期由 `time::business_date(now)` 按 UTC+8 计算，
不是 UTC 日期。调度器每轮 tick 重新取 `time::now()`，跨零点后的下一轮自然生成
新一天的 business date 与去重键。游标是按 `user_id` 的 keyset（
`user_id > ? ORDER BY user_id`），与日期无关、只前进不回头；中途跨零点继续扫完
后返回 `None`，再下一轮从候选开头完整覆盖新一天，零点前已扫过的用户不会漏。
未发现需要修改生产逻辑的缺陷；只补充了函数文档说明这一口径。

新增回归测试
`scheduler::tests::leak_scan_across_utc8_midnight_uses_business_date_and_never_skips_candidates`：
UTC+8 00:30 的 `now` 生成 `2026-11-15` 的 key（不是 UTC 的 `2026-11-14`），
23:59 的残轮从游标扫完剩余用户 → 零点后从同一游标继续拿到新一天 key →
`None` 重新开始时补齐零点前未覆盖的用户且其余不重复 → 同日再扫幂等不入队。

### 3.2 已知用户名 `bad_password` 逐条审计 / Per-failure audit for known users

**结论 / Verdict：不需要改，保留逐条审计。** 已知用户失败每次写一条
`auth.login_failed`（`reason=bad_password`）是刻意保留的安全证据，并非无界滥用：
密码校验前已原子执行 `state.login_throttle.reserve`（阈值 `login_max_attempts`
夹在 1–20，窗口 / 锁定时长沿用设置）；达到阈值后 `reserve` 直接返回 429，不会
再进 Argon2 / `bad_password` 审计。锁定状态下的 429 审计另有
`LoginAuditDeduper` 按 `(username, ip_key)` 5 分钟只记一行 `rate_limited`。
普通用户还有跨 IP 的账号级桶，管理员按 `(用户名, IP)` + IP 桶（避免被任意来源
锁死管理员）；未知用户名已完全静默并有独立 IP 桶。现有
`rate_limited_dedupe_is_per_key_and_keeps_every_bad_password` 断言 10 次错误密码
逐条审计、`rate_limited` 去重。为“减少审计量”而对 `bad_password` 去重会降低
安全审计，故不做；按 IP / 用户名额外 rate-limit 的边界已由登录限流提供。

### 3.3 其它前轮项 / Other previously listed items

- **链模板重新启用保留端口**（P3 #2）：`ChainTopologyMember.listen_port` 的
  快照保存 / 恢复逻辑与对应测试已在；本轮复核未发现回退，无需改。
- **排序 / 其它前轮已修项**：复核到的既有修复（含链快照端口、排序 / 分页参数、
  保留期、公开状态白名单等上一轮验收记录）仍在，本轮未发现新的明确低风险
  bug；不顺手改相邻已验收实现。
- **仍存但不在本轮范围 / still open, out of lane**：P3 #11 的 Agent 主循环同步
  阻塞（`df` / `systemctl`）与 legacy realm 配置残留只能改 `crates/agent`
  （本轮禁用），未提交任何改动，保留原确认记录。

## 验证 / Verification

- `make check`：通过 / passed
- `./scripts/e2e.sh`：通过 / passed
- `make test-install`：通过 / passed
