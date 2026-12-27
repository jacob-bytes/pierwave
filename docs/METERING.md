# 流量计量（P2 的核心）

目标：把 `used_bytes` 从 0 变成真数字，并且**口径在代码里只有一处**。

## 1. 数据从哪来

Xray 的计数器。两层：

- `user>>>{email}>>>traffic>>>uplink|downlink` —— 按 client email 聚合，**计费只用这个**；
- `inbound>>>{tag}>>>traffic>>>uplink|downlink` —— 按入站聚合，用于节点视图与对账。

要让它有数，`build_config()` 必须补三块（当前没有，所以现在全是 0）：

```jsonc
"stats": {},
"policy": {
  "levels": { "0": { "statsUserUplink": true, "statsUserDownlink": true } },  // 用户级在 levels，不在 system
  "system": { "statsInboundUplink": true, "statsInboundDownlink": true }
},
// 再加一个只监听 127.0.0.1 的 api inbound（10085）+ 一条 routing 把 api 流量转给 api outbound
```

API 端口不要暴露公网：`listen: "127.0.0.1"`，且 routing 规则 `{"type":"field","inboundTag":["api"],"outboundTag":"api"}`。

## 2. Agent 侧：采样 + 增量

每 60s 执行一次（命令可配，便于测试）：

```
xray api statsquery --server=127.0.0.1:10085 -pattern "user>>>" -reset=false
```

输出是 `{"stat":[{"name":"user>>>a@b>>>traffic>>>uplink","value":"123"}, ...]}`。

- 已确认基线 `last: HashMap<email, (up, down)>` 默认在内存里，也随 pending 一起
  持久化到 `state_dir/traffic-state.json`（0600；含 `boot_id`、`seq`、`deltas`、
  `reset`、pending 快照、冻结队列与 `baseline_established` / `last`，并绑定
  token 指纹和注册 Ack 的 `server_id`）；
- **没有可用持久状态（全新安装 / 文件损坏 / 换 token / 换服务器）的新进程，
  第一次成功采样只建立基线、不上报任何 delta**：Xray 的累计计数自它启动以来
  一直存在，没有基线时直接算 `now - last` 会把整段历史当成增量（新进程的
  `boot_id` 会换，去重键挡不住）。同 token/server 的 Agent 重启会恢复基线与
  `boot_id` / `seq`，从已确认基线继续差分；空快照同样算「基线已建立」，
  不能下一轮又退回首轮语义；
- 基线建立后才第一次出现的 email（新建用户，或建立基线时计数为 0 / 快照未列出的
  存量用户）从 0 起算，把当前累计值整段作为 delta 上报（例如首次出现 100/200 →
  上报 100/200；下一轮只报增量），不能吞掉第一段流量；此前没有任何报告覆盖这些
  字节，不会重复计费。没有观察到计数器倒退，不置 `reset`；
- pending / 冻结队列随持久化状态恢复：重启后用**同一个 `boot_id` / `seq`** 重发
  同一份增量（主控按 `(server_id, boot_id, seq)` 去重）；`TrafficAck` 提交后
  pending 从文件清掉并写回新基线。换 token / 服务器或主控撤销时丢弃该文件；
- `delta = now - last`；**若 `now < last` 说明 Xray 重启过，计数器归零** → `delta = now` 并记一次 warn；
- 只上报 delta 非零的项，`TrafficReport { seq, boot_id, deltas }` 走已有的 WS 通道；
- **统计命令超时保护**：单次 `stats_query_command` 默认最多等 2s
  （`stats_query_timeout_ms` 可配，0 按默认 2000ms 处理）。执行前若命令带
  `--server=<host:port>` / `--server <host:port>`（支持 IPv6 字面量），先做
  300ms 短超时 TCP 探测；端口不可达/拒绝/探测超时立即按采样失败跳过本轮，
  不再等 `xray api statsquery` 内部约 3s 的 dial 超时。端口可达才执行命令，
  不误伤正常采样。探测失败、命令超时、非零退出、非法 JSON 都按采样失败处理：
  不推进基线、不产生 pending、不丢已有 pending / 冻结快照，下一轮重试；已有
  pending 时 `next_report` 根本不采样，直接重发同一 `seq`；
- 失败不 panic：命令失败/输出不是 JSON → 记 warn，跳过本轮，不覆盖已有基线；
  若首次采样就失败，下一轮成功时仍按「只建立基线」处理。

English: the acknowledged baseline (`last`) lives in memory and is also persisted
together with pending in `state_dir/traffic-state.json` (0600; `boot_id`, `seq`,
`deltas`, `reset`, pending snapshot, frozen queue, `baseline_established` /
`last`, bound to the token fingerprint and the registration-ack `server_id`). A
new process with **no usable persisted state** (fresh install, corrupt file,
token change, server change) only aligns the baseline on its first successful
sample and reports no deltas: Xray's counters keep accumulating across Agent
restarts, so treating the first `now` as a delta would bill the whole history
again, and the master cannot catch it because its dedup key
`(server_id, boot_id, seq)` would use a fresh `boot_id`. A restart with the
same token/server restores the baseline and the same `boot_id` / `seq` and
continues diffing from the acknowledged baseline. An empty snapshot also counts
as an established baseline, so the next round cannot fall back to first-sample
semantics. An email first seen after the baseline (a newly created user, or a
pre-existing user whose counter was 0 / absent from the alignment snapshot)
starts from 0: its current cumulative value is reported in full as the delta
(e.g. first seen 100/200 → report 100/200; later rounds diff normally). No
earlier report covered those bytes, so this cannot double-bill, and no counter
decrease was observed so `reset` stays false. A failed sample never overwrites
the baseline; if the first sample fails, the next successful one still only
aligns the baseline. Pending / frozen snapshots are restored after restart and
replayed with the same `boot_id` / `seq` (the master deduplicates by
`(server_id, boot_id, seq)`); a committed `TrafficAck` clears pending from the
file and persists the new baseline. A token/server change or master revocation
discards the file.

**Stats command timeout protection**: one `stats_query_command` invocation
waits at most 2s by default (`stats_query_timeout_ms`, configurable; `0` means
the 2000ms default). Before running it, if the command contains
`--server=<host:port>` / `--server <host:port>` (IPv6 literals supported), the
Agent does its own 300ms TCP probe; an unreachable / refused / timed-out probe
skips the round as a failed sample immediately instead of waiting for the
roughly 3s dial timeout inside `xray api statsquery`. Only a reachable port
runs the command, so normal sampling is not affected. Probe failure, command
timeout, non-zero exit and invalid JSON are all treated as sampling failures:
the baseline is unchanged, no pending report is created, existing pending /
frozen snapshots are preserved, and the next round retries. While a report is
pending, `next_report` does not sample at all and replays the same `seq`.

### generation 原子性与大报告分块 / Atomic generation and chunked reports

- **generation 前后双读**：一次采样先读 xray 进程 generation（`before`），执行
  statsquery，再读一次（`after`）；只有两次都成功且相同才接受快照。xray 恰在
  两次之间重启会丢弃本轮、下一轮重试；配置了探针但任一次失败也**不改基线、
  不生成报告**，避免一次 None 后下一轮把新进程整份计数再计一次。未配置探针
  的平台（非 systemd）继续用计数器回退判断。
- **大报告分块**：单个 `TrafficReport` 序列化后超过约 512 KiB（主控 WS 上限
  1 MiB 的一半余量）时，按完整 `AgentMessage::Traffic` JSON 贪心拆成多个
  独立报告；每块分配新的连续 `seq`、保持同一 `boot_id`，不拆单条 delta。
  分块状态逐块持久化到 `traffic-state.json`（version 2，仍兼容读取 v1 单块
  文件）：每块独立等待 `TrafficAck`，**全部确认后才推进该快照基线**；乱序 /
  重复确认安全，崩溃后只补发未确认块。单条 delta 自身就超预算时安全报错，
  不落基线、不发超限帧。
- 主控不需要新字段：仍按 `(server_id, boot_id, seq)` 去重；一份快照的多个
  分块只是多个幂等报告之和。

> **English.** A capture reads the xray process generation **before and after**
> `statsquery` and accepts the snapshot only when both reads succeed and match;
> a restart between reads discards the round for retry. If a configured probe
> returns `None`, the baseline/report are left untouched (no double full-count on
> the next generation). Platforms without a generation probe keep the legacy
> counter-decrease fallback. A serialized `TrafficReport` larger than about
> 512 KiB (half the master's 1 MiB WS limit) is split into independent reports
> with fresh consecutive `seq` values and the same `boot_id`; a single delta is
> never split. Chunk state is persisted per chunk (`traffic-state.json` v2,
> still reading v1 single-chunk files): each chunk is acknowledged independently,
> and the snapshot baseline advances only after **all** chunks are acknowledged.
> Out-of-order / duplicate acks are safe and only unacknowledged chunks are
> replayed after a crash. A single oversized delta fails safely without moving
> the baseline or producing an over-limit frame. The master needs no new field:
> it deduplicates `(server_id, boot_id, seq)` as before, and the chunks sum to
> the same snapshot deltas.

### 协议 35：上报确认 / Protocol 35: report acknowledgement

协议 35 起新增 `MasterMessage::TrafficAck { boot_id, seq }`（JSON
`type = "traffic_ack"`）。主控只在 `TrafficReport` 的 `BEGIN IMMEDIATE` 事务
**提交成功后**回确认；重复的 `(server_id, boot_id, seq)`（已经提交过）也回确认，
让 Agent 能推进积压的 pending。落库失败/事务回滚**不**回确认，Agent 保留
pending，重连后重发同一个 `seq`；断线或确认写失败只记日志。

Agent 在注册 `Ack` 里读取主控 `protocol_version`：`>= 35` 才在发送后等待匹配的
`TrafficAck`，未确认期间不 `ack()`、不重新采样；`< 35`（旧主控）没有确认消息，
保持旧行为（发送成功即 ack）并记 warn，避免永远卡住。旧 Agent 不认识新消息，
会把 `traffic_ack` 当未知消息忽略；主控对旧 Agent 照常回确认，旧 Agent 的
`TrafficReport` 形状完全没有变化。

Protocol 35 adds `MasterMessage::TrafficAck { boot_id, seq }` (JSON
`type = "traffic_ack"`). The master acknowledges only after the `TrafficReport`
`BEGIN IMMEDIATE` transaction commits; a duplicate `(server_id, boot_id, seq)`
that was already committed is acknowledged too, so the Agent can advance a stuck
pending report. A failed write or rollback produces no ack, the Agent keeps the
report pending and resends the same `seq` after reconnecting; a broken connection
or failed ack write is only logged.

The Agent reads the master `protocol_version` from the registration `Ack`: at
`>= 35` it waits for a matching `TrafficAck` and does not `ack()` or sample again
before the confirmation. An old master (`< 35`) has no ack message, so the Agent
keeps the old behavior (advance on a successful send) and logs a warning instead
of stalling forever. Old Agents do not know the new message and ignore
`traffic_ack` as an unknown message; the master still acks them and the
`TrafficReport` wire shape is unchanged.

## 3. 主控侧：归因 + 加权

email 格式 `{user_id}@{node_tag}`，按**最后一个 `@`** 切分（UUID 里没有 @）。

```
计费增量 = Σ (上行 + 下行) × 方向倍率 × 节点倍率
```

- 方向：`both` → up+down；`upload` → 仅 up；`download` → 仅 down。
  （注意：这**不采用**参考实现里「单向 ×1 / 双向 ×2」的写法——那种写法把「计哪几个方向」和「乘几倍」混在一起，容易算错。）
- 节点倍率：绑卡时快照在 `user_packages.node_ratio`，**之后改套餐模板不回溯**。
- 落库：
  - `traffic_daily(day, server_id, subject, uplink, downlink, weighted)` 累加原始值 + 加权值；
  - `traffic_node_daily(day, server_id, node_tag, node_id, user_id, ...)` 存节点切片。
    Agent 只报 `node_tag`，写库时按 `(server_id, node_tag)` 解析当前 `nodes.id`
    写进 `node_id`（迁移 0075）；解析不到写 NULL。已有非空 `node_id` 优先保留，
    避免同一天内同 tag 重建把旧历史改挂到新节点。聚合时 `node_id` 非空就用它；
    为空（迁移前 / seed / 写入时节点还不存在）则回退按 `(server_id, node_tag)`
    查当前节点，查得到就以该节点 id 分组，因此同一节点有 id / 无 id 的行会合并；
    只有查不到时才按孤儿行展示；
  - `users.used_bytes` 累加计费值；**没有任何生效套餐实例**（无 active 且未过期
    的实例）时只写日账本与节点账本，不累加 `users.used_bytes`（转发 / 链入口
    路径同口径）；只要还有生效实例（哪怕全部已用尽）仍按 1 倍双向计入溢出部分。
  - 实例层：**瀑布分配** —— 按 `created_at` 顺序，先填满第一个未用尽的 active 实例，再填下一个。
    多卡拼车的用户在「哪张卡先扣」上不需要公平，只需要确定性。
- 幂等：`(server_id, boot_id, seq)` 已有一张 `traffic_reports` 表，重复上报直接丢；
  协议 35 起，对已经提交过的重复 `seq` 仍然回 `TrafficAck`（只确认、不重复计费）。
- **事务边界**：一次 `TrafficReport` 的 `traffic_reports` 去重占位、`traffic_daily` /
  `traffic_node_daily` 累加、`users.used_bytes` 与套餐实例扣费在同一个
  `BEGIN IMMEDIATE` 事务里提交。任何一步失败（包括节点账本写失败）都会整体回滚，
  去重占位不会留下；同一 `seq` 重试会重新应用而不是被当成重复丢弃。成功提交后
  才做断流候选标记，标记失败只记日志，不回滚也不否决已经入账的计费。
  同一报告里的多条 delta 必须用事务连接读 `used_bytes`，否则后一条看不到前一条
  刚写入的用量，瀑布分配会重复分配。

English: `users.used_bytes` accumulates the billed value, except when the user
has no active, unexpired package instance at all: in that case only the daily
and node ledgers are written (the same rule as the forward / chain-entry
samplers). As long as at least one active instance exists — even if all are
exhausted — overflow is still accumulated once at 1× both directions.

English: one `TrafficReport` commits its `traffic_reports` dedupe row, both daily
ledgers, `users.used_bytes` and the package-instance charges in a single
`BEGIN IMMEDIATE` transaction. Any failure rolls everything back (including the
dedupe row), so retrying the same `seq` reapplies the report instead of being
discarded as a duplicate. Enforcement marking happens only after commit and a
marking failure never rolls back or vetoes the committed billing. Multiple
deltas in one report read `used_bytes` through the transaction connection so a
later delta sees what an earlier one just wrote.

**回执保留期 / Receipt retention**：`traffic_reports` 只保留 **24 小时**
（见 [RETENTION.md](RETENTION.md) §2）。正常断线重连或 `TrafficAck` 丢失后的
重发只要在 24 小时内，仍按 `(server_id, boot_id, seq)` 去重；主控已提交但
确认丢失、超过 24 小时之后才重连重放同一个 `seq` 时，回执已被清理，这份报告
可能重复入账一次。从未提交过的报告（包括主控长时间停机后重连的首次发送）
没有回执，首次处理正常计费，不受保留期影响。Agent 重启会用同一个
`boot_id` / `seq` 重发**未确认**的 pending（持久化在 `traffic-state.json`），
ack 成功后 pending 即被清理；若主控其实已提交但 ack 丢失，且超过 24 小时才
重发该 `seq`，仍会落入上面的回执过期重复入账窗口。

English: `traffic_reports` receipts are kept for **24 hours** (see
[RETENTION.md](RETENTION.md) §2). A resend after a normal reconnect or a lost
`TrafficAck` within 24 hours is still deduplicated by
`(server_id, boot_id, seq)`; if the master committed the report, the ack was
lost, and the same `seq` is replayed more than 24 hours later, the receipt has
been pruned and the report may be billed once more. A report that never
committed (including the first send after a long master outage) has no receipt
and is billed once normally, independent of the retention window. An Agent
restart replays the **unacknowledged** pending with the same `boot_id` / `seq`
(persisted in `traffic-state.json`); a successful ack clears pending. If the
master actually committed but the ack was lost and the `seq` is replayed more
than 24 hours later, the receipt-pruned double-billing window above applies.

节点切片的历史身份：迁移 0075 之前只按 `(server_id, node_tag)` 定位，节点删除后
同 tag 重建会让旧流量 JOIN 到新节点。`node_id` 记录的是**上报发生时**的节点 id，
所以升级后删除/重建不会改写历史。升级回填按现有节点匹配；升级前就已被删除重建的
节点无法恢复旧 id，这是已知且不可逆的。日表主键仍是
`(day, server_id, node_tag, user_id)`，因此同一天内删除又重建同 tag 时，新流量会
并入旧节点那一行。

English: the node ledger stores the current `nodes.id` resolved from
`(server_id, node_tag)` at write time (migration 0075; NULL when unresolvable).
An existing non-null `node_id` wins on a daily-row conflict, so a same-day
delete/recreate with the same tag cannot rewrite old history to the new node.
Aggregation uses a non-empty `node_id`; for NULL rows (pre-0075 data, seed data,
or writes made before the node existed) it falls back to the current node
matching `(server_id, node_tag)` and groups by that id, so rows of the same node
with and without an id merge; only an unresolvable row stays orphaned. The
upgrade backfill matches current nodes, so a node that was already deleted and
recreated before 0075 is irreversibly attributed to the new id. The primary key
is unchanged, so same-day new traffic still merges into the old node's row; rows
on other days stay separate.

## 4. 每日重置

`reset_day` 命中当天（UTC+8 自然日）时，把该实例 `used_bytes` 归零并把 `users.used_bytes` 相应扣减。
调度器用 tokio 每小时醒来一次、按「今天是否该重置 + 今天是否已经重置过」判断，不要做成常驻精确定时器。

### 停机补跑

主控可能在重置日整天停机。每轮扫描先执行 `reset::run_reset_catch_up`：

- 对每个仍在使用的 `reset_day` 算出**最近一次已经过去**的重置日
  （29/30/31 先压到当月月末；本月还没到就回退到上月）；
- 只挑 `last_reset_at` 早于该重置日的 active、未过期实例；水位为空时还要求实例
  在该重置日之前创建，避免把重置日之后才绑定的新卡立刻清零；
- 当天恰好是重置日时不补跑，当天交给常规扫描，避免两条路径重复处理；
- 补跑复用 `apply_missed_reset` 的事务与条件 `UPDATE`，只补最近一次：连错 2、3
  个月也只扣一次、只清一次，水位推进到启动时刻。重复启动时水位已新，不再命中。

English: if the master was down for the whole reset day, each scan first runs
`reset::run_reset_catch_up`. For every live `reset_day` it finds the most recent
scheduled day that has already passed (29/30/31 clamp to month end; before this
month's day it falls back to last month), selects active unexpired instances
whose `last_reset_at` is older than that day, and skips newly bound instances
that did not exist yet. The current day is left to the regular scan. The
catch-up reuses the transactional conditional `UPDATE`: only the most recent
missed reset is applied once (three missed months collapse into one), and a
second startup finds the advanced watermark and does nothing.

### 修改 `reset_day` / Changing `reset_day`

管理员修改某个实例的 `reset_day` 时，写入新值与推进 `last_reset_at` 水位在同一个
事务里完成。水位推进到修改时刻（若原水位更晚则保留原值），表示当前周期已经结算到
该时刻：新 `reset_day` 下「最近一次已过去的重置日」不会被补跑，避免把重置日改小
（例如 15 → 5）后立刻清空额度。下一次新的重置日到来时仍按常规扫描正常触发；
只改额度 / 到期时间、或原值回传 `reset_day` 都不动水位，正常到期不受影响。

English: when an admin changes an instance's `reset_day`, the new value and the
advanced `last_reset_at` watermark are committed in the same transaction. The
watermark advances to the edit time (it never moves backwards if the old value
is later), marking the current cycle as settled up to that moment, so the most
recent already-passed day under the new `reset_day` is not caught up. Lowering
the reset day (for example 15 → 5) therefore cannot clear usage immediately.
The next new reset day still fires through the regular scan; edits to quota or
expiry, or echoing the same `reset_day` value, leave the watermark untouched.

### 手动重置账户用量与续费继承 / Account reset and renewal inheritance

- 管理端「重置账户累计用量」把 `users.used_bytes` 对齐为**raw active 且未过期**
  实例的已用之和（**包含已用尽的实例**），与日重置候选集合完全一致。已过期 /
  停用实例的历史累计才会被丢弃。若把已用尽实例排除，随后它的日重置仍按旧
  `used_bytes` 从用户总量扣减，就会把其它卡的用量一起吞掉。
- 订单履约、兑换码兑换与管理员人工绑卡（未显式传 `reset_day`）都会继承
  「同用户同模板最近一个 active 未过期实例」的 `reset_day`；管理员显式传入
  时以显式值为准。新实例创建时间晚于错过的重置日，补跑扫描不会把它当成
  「错过」而立即清零；下一次自然到来的重置日仍正常触发。
- 同模板创建新实例（续费）后，旧实例即使仍 raw active 也不再是当前到期实例：
  待发送的旧实例续费提醒在创建时作废；续费提醒扫描按 `(user, package)` 只取
  永久优先、到期最晚、创建最新的那一张，同到期重复实例只提醒一次。

English: the admin "reset account usage" action aligns `users.used_bytes` to the
sum of **raw-active, unexpired** instances including exhausted ones — exactly
the daily-reset candidate set; only expired/disabled history is dropped.
Excluding exhausted instances made a later daily reset deduct their old usage
from the smaller account total and swallow other cards' usage. Order
fulfillment, redeem codes and manual admin binding (when `reset_day` is omitted)
inherit `reset_day` from the latest active unexpired same-template instance;
an explicit admin value wins. A new instance is created after any missed reset
day, so catch-up will not clear it immediately; the next natural reset day
still fires. Creating a same-template renewal invalidates pending renewal
notifications for superseded old instances, and the renewal scan considers only
the current instance per `(user, package)` (permanent first, then latest expiry,
then newest; duplicate same-expiry bindings produce one reminder).

### 统计口径 / Statistics scope

`/me/summary.traffic`、`/me/traffic`、管理端 `/stats/overview`、`/stats/traffic`
与管理端 `/overview` 的今日 / 本月 / 趋势（KPI 与 `series[].weighted`）都合并
三张日表的 `weighted`：Xray `traffic_daily`（按 `subject = user_id` 或全站）、
普通转发 `forward_traffic_daily` 与链入口 `chain_traffic_daily`（都按
`user_id` 归属）。三张表分账存储、流量来源互不重叠，相加不会重复计数。
趋势里的 `uplink` / `downlink` 只有 Xray 有原始方向拆分，转发/链只落上下行
合计 `bytes`，因此原始方向字段保持 Xray 口径；计费口径以 `weighted` 为准。
公开状态页 `/public/status` 的流量仍只算 Xray（见 [PUBLIC-STATUS.md](PUBLIC-STATUS.md)）；
带 `server_ids` 筛选的 `/overview` 的 KPI / 趋势只统计选中服务器的 Xray 流量
（转发 / 链入口没有服务器维度，无法可靠归属到单台服务器），不带筛选的全站
概览包含三类流量。

English: `/me/summary.traffic`, `/me/traffic`, admin `/stats/overview`,
`/stats/traffic` and `/overview` merge `weighted` from all three daily tables:
Xray `traffic_daily` (by `subject = user_id`, or site-wide), forwards
`forward_traffic_daily` and chain entries `chain_traffic_daily` (both by
`user_id`). The tables are separate ledgers with disjoint sources, so summing
does not double count. Trend `uplink` / `downlink` remain Xray-only because
forwards/chains store only the combined raw `bytes`; the billed `weighted` field
is authoritative. The public status page still reports Xray-only traffic (see
[PUBLIC-STATUS.md](PUBLIC-STATUS.md)); server-filtered `/overview` KPI/series
stay scoped to the selected servers' Xray traffic (forwards/chains have no
server dimension), while the unfiltered site overview includes all three.

## 5. 明确不做（本轮）

- 实时速率（需要两次采样求导，先不做，探针页后面再说）；
- 用尽自动断流（要改 inbound，属于「限速/封禁」那一层）；
- 外部订阅用量合并。

## 6. 转发流量（第二期，迁移 0045 / 0048 / 0051）

单跳转发不经过 Xray，Agent 在心跳里上报每条规则的**累计字节**
`forward_status.traffic_in/out`。方向与 Xray 对齐：`traffic_in` = 客户端 → 目标
（上行 / uplink），`traffic_out` = 目标 → 客户端（下行 / downlink）。主控每 60 秒
采样一次（`scheduler::spawn_forward_traffic_sampler`）：

```
delta = current - last                    // 正常递增
delta = current                           // current < last：计数器重置
```

- 只处理 `owner_user_id IS NOT NULL AND count_traffic = 1 AND enabled = 1`；
  管理员规则（无 owner）与关闭计费的规则不参与。
- **计费口径与 Xray 完全一致，而且用同一份实现**（不复制换算逻辑）：
  1. `metering::billing_terms(&instances)` 取生效套餐的 `(direction, node_ratio)`；
  2. `metering::weighted_bytes(delta_in, delta_out, direction, node_ratio)`：
     先按方向取数 → 再乘 ratio → 四舍五入到整数；
  3. `metering::waterfall(weighted, &instances)` 做实例瀑布分配。

  顺序固定为「方向取数 → 乘 ratio → 累加」，与
  `crates/master/src/routes/agent.rs::record_delta` 的 Xray 路径逐字节一致。
- 日表 `forward_traffic_daily(day, forward_id, user_id, bytes, weighted)`（迁移 0048）：
  - `bytes`：**原始**上下行之和，供对账；不受 direction / ratio 影响。
  - `weighted`：按上述口径换算后的值，参与配额。
  - 一次增量会按采样窗口分摊到它实际覆盖的每一天（迁移 0051，见下节
    「采样窗口与跨天分摊」）。
  - 升级前的历史行 `weighted` 默认 0，**不追算**：当时的方向/倍率没有留存快照，
    用今天的套餐去回填只会张冠李戴。
- 配额：`users.used_bytes` 与生效套餐的 `user_packages.used_bytes` 只累加
  **weighted**（瀑布分配，与 Xray 相同）；没有生效套餐时只写日表两列，不累加。
  与 Xray 路径一致：判定「没有生效套餐」只看是否存在 active 且未过期的实例。
- 「认领差值 + 日表 upsert + 用户/套餐累加」在同一个 `BEGIN IMMEDIATE` 事务内，
  `forwards.last_traffic_in/out` 作为上次采样基线、`forwards.last_sampled_at`
  作为窗口起点，并用旧值做条件更新（CAS），并发两轮采样不会重复计同一段增量。

### 各引擎的数据源（realm / tunnel）/ Data sources per engine (realm / tunnel)

- **tunnel（隧道）**：每个端点（入口 Dialer / 中间跳 Listener / 出口 Listener）
  各自在 `copy_bidirectional` 的字节流上累计 TCP payload：`traffic_in` 为客户端
  → 目标（上行），`traffic_out` 为目标 → 客户端（下行）。一条多跳链的每条规则
  只统计自己经过的那一段，链计费只采样链入口组的 forward id，所以即使多跳都在
  同一台 Agent 上也不会重复计费。**UDP/QUIC 中继**同样计入该端点的
  `traffic_in/out`：方向与 TCP 一致（`traffic_in` = 客户端 → 目标，
  `traffic_out` = 目标 → 客户端），只累计成功转发的 UDP **payload** 字节
  （不含 QUIC/UDP/隧道封装；被白名单/会话上限拒绝或发送失败的数据报不计）。
  入口 Dialer / 中间跳 / 出口 Listener 每个端点只汇总自己本端的那一份，
  同一数据报在链的每一跳只被本端计一次；主控只按链入口 forward 计费，
  因此多跳链路不会重复计费。TCP 与 UDP 同时启用时两者在同一端点内累加。
  连接或目标断开后累计值保留到下一次心跳采样。
- **realm**：realm 本身没有字节计数 API。Agent 在 `nft` 可用且有 `CAP_NET_ADMIN`
  时使用独立的 generation 表（`inet pierwave_realm_g<规则哈希>_<随机后缀>`；
  旧版固定表 `inet pierwave_realm` 会在启动后首次同步时先读后删迁移）：input
  链的 `dport` 计客户端 → realm（`traffic_in`），output 链的 `sport` 计
  realm → 客户端（`traffic_out`）。每条计数规则带 rule id 的稳定哈希 comment，
  读取时按规则身份而不是端口归属：同端口删 A 建 B 不会继承 A 的累计值，同一
  rule id 改端口则按 id 结转旧累计值；规则被删除后该 id 的结转一并丢弃，重新
  创建从 0 开始。需要重建计数表（规则变化、重启后旧表丢失等）时，先读取旧表 counters 并按
  rule id 结转，再把「创建新 generation 表 + 删除已确认存在的旧表」放进同一个
  `nft -f` 事务；表名唯一，不依赖 `table_exists` 预判，因此不会向旧表重复追加
  规则或让计数翻倍，重建期间对外上报的累计值也不会被先清零（结转状态持久化在
  state_dir 的 `realm-traffic.json`，重启后仍能续上）。没有 nft / 无权限时：
  从未成功读到计数则 `traffic_in/out` 保持 `null`，绝不编造；失败 60 秒后重试，
  已读到的最后一次累计值保留上报。它计的是 IP 层字节（含协议头与重传），
  不是 TCP payload。realm 未安装或没有数据面时状态文案保持稳定，但
  `target_ok = false`（不是 `null`），这样主控的 `target_fail_count` 才能把
  链路正确判为降级。
- **realm 同端口边界 / same-port boundary**：nft 计数只能按「本机地址 + 端口 +
  协议」匹配，无法直接识别进程或 socket。realm 正常独占自己的监听端口，但
  以下情况仍可能把同端口的无关流量算进来：未指定 `listen_host`（绑定
  `0.0.0.0`/`::`）时 input 规则匹配所有本机地址，若另一进程用
  `SO_REUSEPORT` 或在别的本机地址上监听同端口，其流量也被计入；output 规则
  按**本地源端口**匹配，同机其它进程恰好用这个本地端口主动出站也会被计入。
  Agent 已按 rule id 哈希标签归属（删 A 建 B 不继承旧累计值），并在规则
  指定 `listen_host` 时只匹配该地址。缓解：为每条 realm 规则显式填
  `listen_host`（具体公网/内网地址），并尽量避免使用临时端口范围作为监听端口。
  完全按进程/socket 隔离需要「内部端口 + 自带字节计数的代理」或 eBPF/conntrack
  的 socket 级归属，会改动 realm 的 TCP/UDP/TLS/transport 数据面与故障面，
  当前**未做**，保留为已知残余；不要在数据面冒险。

English: each tunnel endpoint (entry Dialer / middle-hop Listener / exit Listener)
accumulates TCP payload on its own `copy_bidirectional` byte stream: `traffic_in`
is client → target (uplink) and `traffic_out` is target → client (downlink).
Every rule of a multi-hop chain counts only its own segment, and chain billing
reads only the entry group's forward id, so even a chain whose hops all live on
one Agent is never double billed. The **UDP/QUIC relay** also feeds that
endpoint's `traffic_in/out` with the same direction convention (`traffic_in` =
client → target, `traffic_out` = target → client). Only successfully forwarded
UDP **payload** bytes are counted (no QUIC/UDP/tunnel headers; datagrams
rejected by the allowlist or session limit, or whose forward failed, are not
billed). Each entry Dialer / middle-hop / exit Listener counts only its own
local side, so one datagram is counted once per endpoint; the master bills only
the chain entry forward, hence a multi-hop chain never double bills. TCP and UDP
add up within the same endpoint when both are enabled. Cumulative bytes survive
connection and target disconnects until the next heartbeat sample.
Realm exposes no byte counter API. When `nft` is available with
`CAP_NET_ADMIN`, the Agent uses a dedicated generation table
(`inet pierwave_realm_g<rules hash>_<random suffix>`; the legacy fixed
`inet pierwave_realm` table is read before deletion and migrated on the first
sync after startup): input-chain `dport` is client → realm (`traffic_in`) and
output-chain `sport` is realm → client (`traffic_out`). Each counting rule
carries a stable hash comment of its rule id, so counters are attributed by rule
identity rather than port: deleting A and creating B on the same port does not
inherit A's totals, while changing the port of the same rule id carries the old
totals over. When a rule is deleted its carried entry is discarded too, so
re-creating that id starts from 0. On rule changes or an Agent restart the Agent
reads the old table's counters first and carries them over by rule id, then
creates the new generation table and deletes the confirmed old tables in one
atomic `nft -f` transaction. Unique table names avoid relying on `table_exists`
and make it impossible to append rules twice or double counters; reported
totals never reset to 0 during a rebuild (the carry is persisted in
`realm-traffic.json` in state_dir and survives restarts). Without nft or
privileges `traffic_in/out` stays `null` when no counter has ever been read
(never fabricated); retries happen after 60 seconds and the last known totals
are kept if they were already read. These are IP-layer bytes including headers
and retransmits, not TCP payload. When realm is not installed or has no data
plane, the status text stays stable but `target_ok` is `false` (not `null`), so
the master's `target_fail_count` can degrade the chain correctly. **Realm
same-port boundary**: nft counters match local address + port + protocol and
cannot identify a process or socket. Realm normally owns its listen port, but
two cases can still pull in same-port unrelated traffic: an unspecified
`listen_host` (bind `0.0.0.0` / `::`) makes the input rule match every local
address, so another process using `SO_REUSEPORT` or listening on the same port
on a different local address is counted too; and output rules match the local
**source port**, so an unrelated local process that happens to originate from
that port is counted as well. Counters are attributed by the rule-id hash tag
(deleting A and creating B does not inherit old totals), and a rule with an
explicit `listen_host` matches only that address. Mitigation: set a concrete
`listen_host` (a specific public/private address) on every realm rule and avoid
ephemeral-range ports as listen ports. Full per-process / per-socket isolation
would need an internal-port proxy that counts its own bytes, or eBPF/conntrack
socket-level attribution; both would change realm's TCP/UDP/TLS/transport data
plane and failure modes, so they are **not implemented** and remain a known
residual rather than a risky data-plane change.

### nftables 通配监听地址与旧连接清理 / nftables wildcard listen addresses and old connection cleanup

nftables 转发规则的监听地址默认是全局 `forward_bind = 0.0.0.0`（也支持 `::`）。
规则被删除 / 修改后，Agent 重建 `inet pierwave` 表并按旧端口清理 conntrack：
通配 `0.0.0.0` / `::` **不再跳过**，而是通过 `network::collect()` 枚举本机网卡
地址（含回环、去重）；**IPv4 通配只枚举 v4，IPv6 通配只枚举 v6**，每个本机地址
按每个旧协议各生成一条
`conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <旧端口> --orig-dst <本机地址>`。
保留 `--dport`，**绝不含 `--sport`**。仍存边界：本机地址枚举失败或该地址族没有
地址时**警告并跳过**（绝不退化成只按端口清理）；无法解析为 IP 的非通配主机名
同样跳过。多地址会产生多条命令，地址集是枚举时的快照：枚举遗漏、枚举后本机
地址变化，以及枚举 / 表重建与 conntrack 执行之间的竞态，都可能留下旧连接或误清
刚建立的新连接；清理仍按「监听地址 + 旧端口」过滤，可能误删同地址/同端口的无关
连接。清理还会复用 `conntrack` 工具（缺失 / 无权限 / 失败 / 超时只 warn），
正常退出走清理句柄，进程崩溃无法保证清理。

English: nftables forward rules listen on the global `forward_bind = 0.0.0.0` by
default (or `::`). After a rule is removed / changed the Agent rebuilds the
`inet pierwave` table and cleans conntrack by the old port: a wildcard
`0.0.0.0` / `::` is **no longer skipped** — it enumerates the host's interface
addresses through `network::collect()` (loopback included, deduplicated).
**IPv4 wildcards only enumerate v4, IPv6 wildcards only v6**, and each local
address gets one command per old protocol:
`conntrack -D -f ipv4|ipv6 -p tcp|udp --dport <old port> --orig-dst <local ip>`.
It keeps `--dport` and **never uses `--sport`**. Remaining boundaries: a failed
local-address enumeration or a family with no address is **warned and skipped**
(never falling back to port-only cleanup); a non-IP non-wildcard hostname is
skipped too. Multiple addresses produce multiple commands and the address set is
a snapshot at enumeration time: an enumerated address missed, a local-address
change after enumeration, and the race between enumeration / table rebuild and
conntrack execution can leave old flows or delete a just-established new one.
Cleanup still filters by listen address + old port and may delete unrelated
connections on the same address/port. It also relies on the `conntrack` tool
(missing / unprivileged / failing / timed-out only warns); normal exit uses the
cleanup handle, a crash cannot guarantee cleanup.

### 为什么日表要同时留 `bytes` 与 `weighted`

`bytes` 回答「这条规则实际搬了多少字节」：对账（nftables / realm 计数、用户申诉、
跨表核对）只认它，任何一次 `node_ratio` 调整都不会改写历史原始量。
`weighted` 回答「按套餐口径占多少额度」：配额判定与用量展示只认它。
两者合成一列时，倍率一变历史数字就跟着变，且无法解释差值来自哪里。
历史行不追算也是同一原则：宁可显示 0（升级前没有加权数据），也不伪造。

English: single-hop forwards bypass Xray; the Agent reports cumulative
`forward_status.traffic_in/out` per rule in heartbeats. `traffic_in` is the
client-to-target (uplink) direction and `traffic_out` is target-to-client
(downlink), matching Xray. Every 60 seconds the master computes
`current - last` (treating `current < last` as a counter reset, delta =
`current`). Only owned rules with `count_traffic = 1` and `enabled = 1` are
sampled. The billing terms are identical to the Xray path and share the same
implementation: `metering::billing_terms` picks `(direction, node_ratio)` from
the active package, `metering::weighted_bytes` selects bytes by direction, then
multiplies by the ratio and rounds, and `metering::waterfall` allocates the
weighted value. The order is always "direction → ratio → accumulate";
`crates/master/src/routes/agent.rs::record_delta` uses the exact same functions,
so both paths agree byte for byte.

`forward_traffic_daily` keeps `bytes` (the raw uplink+downlink sum, used for
reconciliation and independent of direction/ratio) and `weighted` (the billed
value, used for quota). Rows written before migration 0048 default `weighted`
to 0 and are not back-filled: the direction/ratio in effect at the time was
never stored, so replaying today's package over old traffic would misattribute
it. Only `weighted` feeds `users.used_bytes` and the active package's
`user_packages.used_bytes` (waterfall, same as Xray); without an active package
both columns are still written but nothing is accumulated. Claiming the delta,
the daily upsert and the allocation share one `BEGIN IMMEDIATE` transaction
with a conditional update on `forwards.last_traffic_in/out` and
`forwards.last_sampled_at`, so concurrent rounds cannot double-count the same
delta.

### 采样窗口与跨天分摊（迁移 0051）

Agent 只上报**累计计数器**，没有「每个字节发生在哪一秒」的信息；主控能确定的
只有「上一轮采样」到「这一轮采样」之间这段窗口的总增量。因此一次增量按下面的
规则分摊到它实际覆盖的 UTC+8 自然日：

- 窗口 = `[forwards.last_sampled_at, now)`。`last_sampled_at = 0`（从未采样，
  迁移 0051 带过来的历史行也是 0）按 `[now - 60s, now)` 处理，不回溯、不 panic；
- 按窗口落在各天的**秒数占比**切分，四舍五入到整字节，**余数补给最后一天**：
  各天 `bytes` 之和严格等于本轮认领的增量，不丢字节、不凭空造字节；
- `weighted` 用**同一组**秒数权重独立切分，各天之和严格等于本轮认领的总额；
  `users.used_bytes` / `user_packages.used_bytes` 仍然只累加一次总额；
- 窗口跨度 > 7 天时仍按比例分摊，但每轮在日志里 warn 一次（提示这是估算）；
  窗口超过 400 天（只可能来自脏数据或极端时钟跳变）裁剪到最近 400 天，
  只影响「摊到哪几天」，总量不变；
- 计数器没有变化（本轮没认领到增量）时**不推进** `last_sampled_at`，窗口保持
  打开。这样服务器离线 / 主控停机多天后重连，那段增量才会摊到离线实际覆盖的
  每一天，而不是全记到重连当天；
- 计数器归零（`current < last`）时 `delta = current`，这段 `current` 按整个窗口
  均速分摊——重启发生在窗口内的哪一刻不可观测，这是同一估算的一部分。

**这是按均匀速率的估算，不是真实时间归因。** 适用场景：正常 60 秒采样
（误差可忽略）、跨零点的一次采样、离线数小时到数天后的重连。误差来源：窗口内
流量通常不是匀速的（夜间空闲、白天突发、下载高峰），秒数比例会把高峰期的字节
摊到空闲时段；窗口越长误差越大（所以 > 7 天要 warn）；计数器重置时整段
`current` 被均摊在窗口内。我们**不做**别的近似：不按小时流量画像分配（没有每个
字节的时序数据，画像只会凭空造数据）；不拆到比自然日更细的粒度（对外口径只有
日账本，多出来的精度无法解释）；不沿用「整段记到本轮采样日」的旧行为（跨零点
与重连时会系统性错账）；也不用心跳间隔做插值（心跳同样只有累计值，只会引入
更多状态与竞态）。

升级影响：`last_sampled_at` 默认 0，升级后第一轮按「首次采样」处理，只记
`[now - 60s, now)` 的窗口，升级前的历史流量不回填。跨天分摊只改变「记在哪一
天」：用户 / 套餐用量与增量总额保持不变，只有日表 `day` 维度的数字（以及按天
查询的对账视图）会从「全记采样日」变成「按窗口分摊」。

English: Agents only report cumulative counters, so the master cannot see in
which second a byte moved. It only knows the total increment between the
previous sample and `now`, and allocates that increment across the UTC+8 days
the sampling window actually covers:

- window `[forwards.last_sampled_at, now)`. `last_sampled_at = 0` (never
  sampled; rows carried over by migration 0051 also start at 0) means
  `[now - 60s, now)` — no back-fill and no panic;
- split by the fraction of seconds each day falls inside the window, rounded
  to whole bytes, remainder to the last day, so the per-day `bytes` sum equals
  the claimed delta exactly: no byte lost, none invented;
- `weighted` is split independently with the same second weights, so its
  per-day sum equals the claimed total; `users.used_bytes` /
  `user_packages.used_bytes` still accumulate the total exactly once;
- spans longer than 7 days are still split proportionally but log one warning
  per round (flagging the estimate); spans longer than 400 days (only possible
  with corrupt data or extreme clock jumps) are clamped to the latest 400 days,
  which changes allocation only, never the total;
- a round that claims no delta does **not** advance `last_sampled_at`, keeping
  the window open. That is why an increment after hours or days offline spreads
  over the days it actually covers instead of landing on the reconnect day;
- on a counter reset (`current < last`) the delta is `current`, spread evenly
  over the whole window — the restart instant is unobservable and is part of
  the same estimate.

**This is a uniform-rate estimate, not true time attribution.** It applies to
normal 60-second sampling (negligible error), a single sample crossing
midnight, and reconnects after hours or days. Error sources: traffic is not
uniform inside the window (idle nights, daytime bursts, download peaks), so
byte-seconds get smeared into idle time; longer windows are worse (hence the
> 7 day warning); on a counter reset the whole `current` is smeared over the
window. We deliberately do **not** use an hourly traffic profile (no per-byte
timing data exists; a profile would invent one), split finer than a calendar
day (the external accounting unit is the daily table), keep the old "all bytes
to the sample day" behaviour (systematically wrong across midnight and
reconnects), or interpolate between heartbeats (heartbeats only carry
cumulative counters too and would add state and races).

Upgrade impact: `last_sampled_at` defaults to 0, so the first round after the
upgrade is treated as a first sample covering `[now - 60s, now)`; nothing from
before the upgrade is back-filled. Splitting only changes which day a byte
lands on: user/package totals and the increment total stay the same, while
day-level rows (and day-window reports) move from the sample day to the days
the window covers.

### 开启计费时的基线（离线场景）

`count_traffic` 从关到开必须与基线写在同一个 `BEGIN IMMEDIATE` 事务里：

- 服务器**在线**：基线对齐到当前累计计数器，关闭期间的增量不计；
- 服务器**离线**：心跳里的计数是旧的，此时基线写「待对齐」哨兵 `-1`，采样轮
  遇到离线服务器整条跳过；重连后的第一轮只把基线对齐到新鲜计数，不补记
  离线期间从旧计数涨到当前计数的那一段。

离线期间「计费开启时刻」的计数器不可观测：`1000 → 5000`（开启前）与
`5000 → 9000`（开启后）在重连时只剩一个 `9000`。因此这里**宁可少计 0，
也不把 8000 全部补记**；之后的增量照常计费。创建时 `count_traffic=true`
的新规则没有历史计数，基线从 0 开始，不受离线影响。

迁移 `0091` 给历史成员转发补开计费时也写同样的待对齐基线 `-1` 与当前
`last_sampled_at`：升级前的累计流量不会被补记，管理员规则不参与回填。

English: turning `count_traffic` on writes the baseline in the same
`BEGIN IMMEDIATE` transaction. When the server is online the baseline is aligned
to the current counters; when it is offline the old heartbeat is not trustworthy,
so both counters are set to a pending sentinel `-1`. Sampling skips offline
servers and the first sample after reconnect only aligns the baseline, never
back-fills the old counter range. The counter at the moment metering was enabled
is not observable (only `9000` remains after reconnect for `1000 → 5000 → 9000`),
so this deliberately under-counts that interval (0) instead of over-counting
`8000`; later increments bill normally. A newly created rule with
`count_traffic=true` has no history and starts from 0.

Migration `0091` uses the same pending baseline `-1` and current
`last_sampled_at` when it re-enables billing on legacy member forwards, so
pre-upgrade cumulative traffic is never charged; admin rules are not backfilled.

## 7. 对账接口

日表不再只写不读。管理员与用户各有一个**只读**接口，SQL 在
`repo::forward_traffic::summary`：

- `GET /api/v1/forward-traffic?days=7&user_id=&forward_id=`（仅管理员）
- `GET /api/v1/me/forward-traffic?days=7`（普通用户，只按会话用户过滤，响应不含 `user_name`）

`days` 必须是 1–90（缺省 7），越界或非整数一律 400（`forward_usage.days_invalid`）。
`days` 数组按 UTC+8 自然日升序补齐，缺失日补 0；`totals` 是窗口合计；
`by_forward` 按 `weighted`、`bytes` 降序。转发或用户被删除后，历史行**不丢**：
`name` / `user_name` 回落为「已删除」，并带 `forward_deleted` / `user_deleted`
标记，前端按当前语言显示。接口没有任何写路径，也不触发采样。

迁移 0073 起，`GET /api/v1/me/forward-traffic` 的旧字段**一个不变**，另外在
同一份响应里带上链入口（见第 8 节）：`days[]` 增加 `chain_bytes` /
`chain_weighted`，顶层增加 `chain_totals`。两类流量的 `days` 窗口与补零规则
相同，因此一次请求就能画「转发 vs 链」两条线；`totals` 仍只代表普通转发，
链的合计单独放 `chain_totals`，是否相加由调用方决定。

English: the daily table now has read paths. Both endpoints are read-only and
share `repo::forward_traffic::summary`. `days` must be 1–90 (default 7);
anything else is a 400 (`forward_usage.days_invalid`). The `days` array is
zero-filled in ascending UTC+8 day order, `totals` is the window sum, and
`by_forward` is ordered by `weighted` then `bytes` descending. Rows are never
dropped when a forward or user is deleted: `name` / `user_name` fall back to the
backend placeholder 「已删除」 and `forward_deleted` / `user_deleted` let the UI
render “Deleted” in English. The admin endpoint accepts optional `user_id` /
`forward_id` filters; the user endpoint always scopes to the session user and
omits `user_name`.

Since migration 0073 the `/api/v1/me/forward-traffic` response keeps every old
field unchanged and adds chain entry usage (see section 8) in the same payload:
`days[].chain_bytes` / `days[].chain_weighted` and a top-level `chain_totals`.
Both series share the same `days` window and zero-fill rules, so the UI can draw
the “forward vs chain” lines from one request; `totals` still means pure
forwards and chain totals live in `chain_totals`, leaving the combined view to
the caller.

## 8. 转发链入口（迁移 0073）

转发链在 Agent 侧由主控推导成**合成的 forward 规则**
`chain-<chain_id>-<seq>[-<server_id>]`；它们只存在于 `forward_status`，没有
`forwards` 行，所以第 6 节的采样器永远看不到。0073 起同一轮采样额外处理链
入口，写入独立的 `chain_traffic_daily`：

- **只记入口跳**（`chain_groups.seq = MIN(seq)`，即第 1 跳）。客户端流量从
  入口进入链，后续跳转发的是同一份流量的再转发；逐跳都记会按跳数重复计费。
- **入口组多成员逐台累加**。每台成员服务器有独立计数器，各自承担一部分入口
  流量；相加就是整条链的入口流量，不会因为多入口而重复。
- **基线按入口成员存**在 `chain_traffic_baseline(chain_id, server_id)`，而不是
  `chains` 上的三列。入口组可有多台成员，聚合基线会在成员增删 / 计数器归零时
  跳变，把剩余成员的累计值整段误记。语义与 `forwards.last_traffic_in/out` +
  `last_sampled_at` 完全等价。
- **归属用户**：`chains` 没有 `count_traffic` 字段，口径定为「链归属用户即
  计费对象」——`enabled = 1 AND owner_user_id IS NOT NULL` 的链全部计入
  `chains.owner_user_id`；管理员链（owner = NULL）没有可归属的套餐，和
  管理员转发一样不采样。停止计量就停用链：Agent 会移除规则，
  `forward_status` 随之消失；重新启用后按新计数继续。
- 日表 `chain_traffic_daily(day, chain_id, user_id, bytes, weighted)`：
  `bytes` 是原始上下行之和（对账），`weighted` 是方向 × 倍率后的计费值
  （配额）。两条采样线写不同的日表，**互不覆盖**，最终都汇总到
  `users.used_bytes` / `user_packages.used_bytes`。
- 增量、套餐口径、瀑布分配、采样窗口、跨天分摊、CAS 与事务边界全部复用普通
  转发的实现（`billable_instances` / `credit_weighted_usage` /
  `sampling_window` / `split_across_days`），不复制第二套换算逻辑。
- 同一轮里普通转发与链入口各自独立：一条链的失败只记 `chain_failed` 并跳过，
  不影响普通转发；反之亦然。
- **旧数据不回归**：基线表初始为空，第一次看到某个入口成员时只把基线对齐到
  当前累计值、不补记升级前已经积累的链流量。注意这与 0051 不同：普通转发在
  升级前就有 `last_traffic_in/out` 基线，所以只丢失时间归因精度；链入口在
  0073 之前没有任何基线，首轮对齐会把 Agent 自启动以来的累计值整段放弃，
  弃记量可能远大于一个采样周期。

English: a relay chain is delivered to Agents as synthetic forward rules
(`chain-<chain_id>-<seq>[-<server_id>]`) that only exist in `forward_status`
and have no `forwards` row, so the sampler from section 6 never sees them.
Since migration 0073 the same round also samples chain entries into a separate
`chain_traffic_daily` table:

- only the **entry hop** is sampled (`chain_groups.seq = MIN(seq)`, the first
  hop). Client traffic enters the chain there; later hops re-forward the same
  bytes, so counting every hop would multiply the bill by hop count;
- every member of the entry group is summed separately. Each member server has
  its own counter and carries part of the entry traffic; summing them covers the
  whole chain without duplication;
- the baseline lives in `chain_traffic_baseline(chain_id, server_id)` instead of
  three columns on `chains`. An entry group may have several members, and one
  aggregate baseline would jump when a member is added/removed or a counter
  resets, mis-attributing the remaining members' whole counters. It is the exact
  per-member equivalent of `forwards.last_traffic_in/out` + `last_sampled_at`;
- ownership: `chains` has no `count_traffic` flag, so the rule is “the chain's
  owner is the billed user”: every chain with `enabled = 1 AND
  owner_user_id IS NOT NULL` is counted toward `chains.owner_user_id`.
  Administrator chains (owner = NULL) have no package to charge, exactly like
  administrator forwards. Disable the chain to stop metering: the Agent removes
  the rule and its `forward_status` row disappears; re-enabling starts from the
  fresh counters;
- `chain_traffic_daily(day, chain_id, user_id, bytes, weighted)` mirrors the
  forward table: `bytes` is the raw uplink+downlink sum (reconciliation) and
  `weighted` is the billed value (quota). The two samplers write different daily
  tables and never overwrite each other; both roll up into `users.used_bytes` /
  `user_packages.used_bytes`;
- deltas, billing terms, waterfall allocation, the sampling window, multi-day
  splitting, CAS and transaction boundaries all reuse the forward
  implementation (`billable_instances` / `credit_weighted_usage` /
  `sampling_window` / `split_across_days`); there is no second copy of the
  conversion logic;
- forwards and chain entries are independent within a round: a chain failure
  only increments `chain_failed` and is skipped, and vice versa;
- **no historical back-fill**: the baseline table starts empty, and the first
  sighting of an entry member only aligns to the current counters, so chain
  traffic accumulated before the upgrade is never billed. This differs from
  0051: plain forwards already had a `last_traffic_in/out` baseline before the
  upgrade, so only time attribution was approximate; chains had no baseline at
  all before 0073, and the first alignment drops the Agent's whole accumulated
  counter, which can be far more than one sampling period.


## 历史成员转发计费修复 / Legacy member-forward billing repair

0.20.3 allowed members to turn `count_traffic` off; later write paths reject
new changes but pre-existing enabled member-owned `count_traffic = 0` rows may
remain. The startup repair is **one-time per database** (marker in
`maintenance_flags`) and only repairs rows whose latest `forward.update` audit
that changed `count_traffic` to false was performed by a non-admin. Rows with
no usable audit evidence, or where the latest such change was made by an admin,
are left untouched. Repaired rows go through the normal `forwards::update`
path (baseline reset atomically) and get one system audit row
(`forward.restore_legacy_billing`). After the marker is written, later admin
choices (including turning billing off again) are never overwritten on restart.
Failures before the marker leave the task retryable. / 0.20.3 期间成员可关闭
自有转发计费，后续写入口只拦新请求。启动修复**每个数据库只执行一次**
（`maintenance_flags` 标记），且只修「最近一次把 `count_traffic` 改为 false
的 `forward.update` 审计来自非管理员」的行；没有可用审计或最新变更是管理员
的一律不动。修复行走正常开计费路径（同事务重置基线）并逐条写系统审计
（`forward.restore_legacy_billing`）；标记写入后管理员再次关闭计费，重启也
不会改回。失败不写标记，下次可重试。

## xray 崩溃时的流量损失边界 / Traffic loss boundary on xray crash

xray 崩溃时 stats API 不再可达，最后一次成功采样之后的流量无法读回；因此
最多会丢失一个 `stats_interval_secs`（默认 60 秒，可配置）的计费窗口。这是
已知边界，不通过缩短默认值来换更高采样开销；对流量敏感的部署可自行调小
`stats_interval_secs`（例如 15/30 秒）。正常重启（可读 stats、generation
变化）按新进程整份计数只计一次，不受此边界影响。 / When xray crashes its
stats API is unreachable, so traffic after the last successful sample cannot be
recovered; at most one `stats_interval_secs` window (default 60s, configurable)
is lost. This is a documented boundary; sensitive deployments may lower
`stats_interval_secs` (e.g. 15/30s). Normal restarts (stats still readable,
generation changes) count the new process once and are not affected.
