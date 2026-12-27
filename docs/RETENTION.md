# 容量批次：SQLite 配置、保留期、索引与 24h 概览（Capacity batch）

> 本轮只改 `crates/domain`、`crates/master`、`docs/` 与追加迁移
> `0088_capacity_indexes.sql` / `0089_server_metric_rollup_disk_max.sql`；
> 没有改 `web/`，没有改历史迁移，没有 commit / 发版。
>
> English follows the Chinese section.

## 1. SQLite 连接配置

`Db::connect` 把 PRAGMA 写进 `SqliteConnectOptions`，池里**每条连接**都会
生效（旧实现对连接池执行一次 `PRAGMA` 只影响借到的那一条）：

| PRAGMA | 值 | 说明 |
|---|---|---|
| `journal_mode` | `WAL` | 仅文件库；内存库保持 `memory` |
| `cache_size` | `-65536` | 64 MiB page cache / 连接 |
| `synchronous` | `NORMAL` | WAL 下持久性与吞吐的常用折中 |
| `mmap_size` | `268435456` | 256 MiB；平台不支持时 SQLite 自动忽略 |
| `temp_store` | `MEMORY` | 临时表 / 排序不落盘 |
| `busy_timeout` | `10000` | 等写锁 10 秒，仍远小于 HTTP 超时 |
| `wal_autocheckpoint` | `1000` | 约 4 MiB 触发 checkpoint，避免 WAL 无限长 |

连接池文件库上限 5 → **8**。SQLite 仍然只有**一个写者**：8 条连接增加的是
并发读和排队等锁的请求数，不会让写事务并行。独立内存库（`?mode=memory`
且非共享 cache）仍固定 1 条连接。

回归测试覆盖：文件库占满 8 条连接逐条断言上述 PRAGMA；内存库 `migrate`
+ 读写路径保持可用，`journal_mode` 仍是 `memory`。

调度器另外每 5 分钟执行一次 `PRAGMA wal_checkpoint(PASSIVE)`
（`scheduler::spawn_wal_checkpoint`）：只把当前可回写的 WAL 页写回主库，
不阻塞读写、不截断 WAL；失败或遇到读者占用旧页只 `warn`，下一轮重试。
它补的是 `wal_autocheckpoint` 在低写入 / 读者占用时可能不触发的问题，但
**不改变 `synchronous=NORMAL` 的持久性语义**：进程崩溃不会丢已提交事务，
主机断电仍可能丢失最近一次 checkpoint 之后提交的事务，这个断电窗口始终
存在。需要更强的断电保证只能改 `synchronous=FULL`（代价是每次提交同步落盘）。

## 2. 保留期与每日清理

| 表 | 保留 | 理由 |
|---|---:|---|
| `traffic_reports` | 24 小时 | 只用于上报幂等去重，没有历史查询；覆盖正常重连 / 重放 |
| `audit_log` | 180 天 | 安全审计的常见追溯窗口 |
| `traffic_daily` | 730 天 | 计费 / 历史报表事实来源 |
| `traffic_node_daily` | 730 天 | 节点维度历史事实来源 |
| `forward_traffic_daily` | 730 天 | 转发流量日账本（与 Xray 日表同截止日） |
| `chain_traffic_daily` | 730 天 | 转发链入口流量日账本（与 Xray 日表同截止日） |
| `traffic_daily_rollup` | 730 天 | 派生读模型，与原始日表同截止日 |
| `notification_outbox`（仅 sent/failed） | 30 天 | 已投递/最终失败的用户通知不再保留；pending 永不清理 |
| `enforcement_events`（仅非 pending） | 180 天 | 断流 / 恢复事件与审计同口径；未确认的 pending 事件永不自动清理 |
| `login_events` | 180 天 | 写入路径仍保留每用户最近 200 条；全局上限兜住长期不活跃用户 |
| `subscription_fetches` | 180 天 | 写入路径仍保留每用户最近 200 条；全局上限同上 |
| `forward_latency_samples` | 7 天 | 链路延迟历史；原先在每次心跳里 purge，现已移入统一保留期 |
| `forward_probe_samples` | 7 天 | 探测增量桶；同样不再每心跳清理 |

- 截止语义：时间戳列删 `received_at/created_at < now - N 天`，日账本删
  `day < 今天 - N 天`；**恰好等于截止点**的行保留。
- 清理在调度器里**每日一轮**，启动后的第一次 tick 立即执行（停机很久的实例
  不用等第二天）；大库升级时首轮会等迁移 0088 的索引就绪（见 §7）。
- 每张表按 `CHUNK_ROWS = 5000` 行一块删除，每块是独立自动提交语句；块间
  默认再 `sleep 30ms`（`PIERWAVE_RETENTION_CHUNK_DELAY_MS`，0–1000），
  让排队的心跳 / 审计 / 流量写入真正拿到写锁，而不是刚释放就被下一块抢回。
- 每轮有**时间 / 块数预算**：默认 5s 或 100 块，先到先停
  （`PIERWAVE_RETENTION_BUDGET_MS` / `PIERWAVE_RETENTION_BUDGET_CHUNKS`）。
  未清完时 5 秒后续跑下一轮，清完才回到 24 小时；不会一次占住写锁 43s。
- 日志每轮记录 `chunks` / `deleted` / `incomplete` / `elapsed_ms`；`incomplete`
  表示本轮被预算截断、下一轮继续。
- 顺序固定：先删原始日账本（触发器把对应汇总减掉），再删 `traffic_daily_rollup`。
  反过来会让原始表 DELETE 触发器重新插入负值汇总行，清理永远追不上。
- 事件 / 登录明细 / 订阅拉取日志 / 延迟与探测样本统一走同一套分块清理；
  管理端手工删除断流事件也改为 5000 行一块（`repo::enforcement::delete_events_before`），
  不再一条 `DELETE` 长时间占住写锁。自动清理**只删非 pending 的旧事件**；
  `pending` 仍由 7 天 / 服务器删除的专用清扫标记 `expired` / `superseded`。
- 心跳写入不再顺带清理延迟 / 探测样本（`save_status` 不再每 15 秒跑两轮
  `purge_before`），清理频率从「每心跳」降到「每日保留期」。
- 备份体积：导出使用 `VACUUM INTO`，会把空闲页压掉，所以删掉旧行后备份文件
  会变小；**主库文件本身不会自动缩小**（SQLite 不 VACUUM 就不归还磁盘页）。

**回执保留 24 小时的边界**：`(server_id, boot_id, seq)` 仍是唯一幂等键，
正常断线重连或 `TrafficAck` 丢失后的重发只要在 24 小时内，重复项会被回执
直接丢弃；Agent 的未确认 pending 持久化在 `state_dir/traffic-state.json`，
重启后用同一个 `boot_id` / `seq` 重发，`TrafficAck` 成功后即清理，不会重复
计费。但如果主控已经提交某份报告、`TrafficAck` 丢失，而 Agent 超过 24 小时
之后才重连重放同一个 `seq`，对应回执已被清理，这份报告会再入账一次。
从未提交过的报告（包括主控长时间停机期间 Agent 离线、重连后的首次发送）
没有回执，首次处理正常计费，不受保留期影响。这是 24 小时保留期的已知边界，
详见 [METERING.md](METERING.md) §3。

## 3. 索引（迁移 0088 / 0089）

`0088_capacity_indexes.sql` 只加三条实际查询用得到的索引：

1. `traffic_node_daily(user_id, day)`：用户自助页「我的节点用量」按用户 +
   日期窗口读取；主键以 `day` 开头，用户维度只能扫窗口再过滤。
2. `enforcement_events(user_id, created_at DESC)`：用户自助页事件列表；
   既有 `created_at` 索引只服务管理员全站列表。
3. `traffic_reports(received_at)`：24 小时清理按时间分块定位旧行。

`0106_notification_outbox_index.sql` 再追加两个索引：
`notification_outbox(user_id, kind)` 服务断流通知的代次查找（`ORDER BY rowid
DESC`），以及 `notification_outbox(status, COALESCE(sent_at, created_at))` 的
部分索引，服务 30 天清理只扫描 sent/failed 行。`crates/domain` 的查询计划测试
覆盖两者。

审计日志**没有**新增索引：翻页 / 清理已有 `(created_at, id)`（0019），最近
登录已有 `(actor_id, action, created_at, id)`（0059）；按 action 前缀过滤是
`LIKE 'prefix%'`，SQLite 默认大小写不敏感 LIKE 不会走 BINARY 索引，重复加
只会增加写放大。登录事件、订阅拉取按用户查询已有 0071 / 0070 的索引；会话
过期已有 0059 的索引。`crates/domain/tests/query_plan.rs` 用
`EXPLAIN QUERY PLAN` 断言之。

`0111_round6_perf_retention.sql` 追加：

1. `user_package_nodes(user_package_id, node_id)` 与 `(node_id)` 索引：把迁移
   0110 冻结在权益快照 JSON 里的显式节点范围规范化成可索引子表，
   `authorization::eligible_pairs` 因此可以把节点范围下推到 SQL 并按索引 join，
   不再把 `users × nodes` 全量取回再逐行解析 JSON。历史实例在迁移时从 JSON
   回填；之后所有实例插入路径同步写入。损坏 / 无显式范围的快照没有行
   （fail-closed）。
2. `enforcement_events(status, created_at DESC, seq DESC)`：管理端按状态列表
   与按状态计数走索引，不再临时 B-tree / 全表扫描。SQLite 不允许把隐式
   `rowid` 写进索引，所以新增一列 `seq` 保存插入时的行号（迁移回填为
   rowid，之后由 AFTER INSERT 触发器维护），同秒事件仍按插入顺序排序；
   对应查询的 `ORDER BY created_at DESC, seq DESC` 同步调整。
3. `login_events(created_at)` 与 `subscription_fetches(fetched_at)`：全局保留期
   分块删除按时间索引定位旧行。

`0089_server_metric_rollup_disk_max.sql` 追加
`server_metric_rollups.disk_ratio_max`：5m 行存桶内**单条原始采样**的最坏
磁盘比例，60m 行存该小时 5m 的最大值。窗口级 `MAX(disk_ratio_max)` 与原始表
`MAX(disk_used/disk_total)` 完全等价，24h 汇总因此不再为磁盘峰值回退原始表。

**升级路径**：0088 在 992 万行的库上要 7.15s，且原本发生在 `MIGRATOR.run`
里、监听之前。现在只对「0088 尚未应用且库体积 ≥ 64 MiB」的升级把 0088 推迟
到监听之后（实现见 `crates/domain/src/capacity_indexes.rs`）：同步迁移排除
0088、其它待应用迁移照常跑完，端口 bind 后后台逐条执行
`CREATE INDEX IF NOT EXISTS`，三条都好后把 0088 按真实 checksum 记为已应用。
已经应用过 0088 的库（v0.19.13 起）索引本来就在，**不做任何索引工作**；不会
为了“后台建索引”先 DROP 再重建。

**为什么没有 0090 DROP / 0091 后台 CREATE**：

1. 从 0087 以前的库升级时，0088 一定在 0090 之前同步执行，7.15s 仍然挡在
   监听前面——追加迁移救不了这条最关键的目标路径；
2. 对已经应用 0088 的库，DROP 再重建会让每次升级都多付一次 7.15s；
3. SQLite 没有在线建索引，后台 `CREATE INDEX` 仍持唯一写锁。但逐条执行把
   单次写锁窗口从整条迁移的 7.15s 降到约 2–3s，低于 `busy_timeout = 10s`；
   条间还有 50ms 让步。监听先起来、写入排队但通常不超时，这是能拿到的最好
   折中。

后台构建失败只记 error：0088 没有记账，下次启动重试；保留期清理仍按预算
继续（会慢一些），不会因为索引缺失而永久停摆。

## 4. 概览 24h 可用率读 5m rollup

`repo::server_samples::health_summary_filtered` / `health_buckets_filtered`：

- `bucket >= 300` 且是 300 的整数倍时优先读 `server_metric_rollups`
  （`step_secs = 300 AND samples > 0`）；可用率按
  `SUM(online_samples) / SUM(samples)` 加权，与原始表逐条计数同口径。
- 窗口桶的负载 / 内存 / 磁盘取 5 分钟桶均值的样本数加权平均；计数与可用率
  精确，资源值在「每个 5m 桶采样完整」时与原始表一致。
- `worst_disk_ratio` 用 0089 的 `MAX(disk_ratio_max)`；旧行缺这一列时**只对该
  服务器**回退原始表。
- 窗口内完全没有 rollup counts（升级首轮、旧行 `samples = 0`）、rollup 只覆盖
  部分窗口、或旧行缺磁盘峰值时，回退 `server_samples`；已有完整 rollup 的
  服务器不重扫原始表。
- `server_ids` 筛选在两条路径都支持；`Some([])` 直接返回空结果，不回落全站。

200 台 × 24h（288,000 条 1 分钟采样）的 debug 基准：

| 查询 | 原始表 | rollup | 变化 |
|---|---:|---:|---:|
| 24h 汇总 | 188.5 ms | 58.7 ms | 3.2× |
| 24h 窗口桶（3600s） | 312.8 ms | 117.4 ms | 2.7× |

两者结果与原始表逐字段一致（含磁盘峰值）。rollup 回填一轮约 949 ms。

## 5. 设置批量读取

- `routes::settings::load` 不再对约 36 个键各发一条 `SELECT`：先执行一次
  `SELECT key, value FROM settings`，构造 `SettingRows` 快照；所有读取、类型
  校验和秘密解密都在这份快照上完成，每个 `enc:v1:` 秘密只解密一次。
- 公开状态页三个 handler 与后台任务（告警 / 更新检测 / Bot / 异地备份 /
  调度器 / 国家探测）共用 `AppState.settings` 缓存（TTL 5 秒）；保存设置
  （`PATCH /settings`）与重置订阅 secret 后立刻 `invalidate`，下一请求必读新值。
  后台写 `master_country_detected` / 汇率 / 用户 Bot 用户名后也会失效缓存。
  后台读取保留 `SecretError` 语义（`get_or_load_for_background`，只含键名），
  需要部分可读设置时仍走同一份缓存快照。单元测试构建默认 TTL 为 0，避免测试
  里直接改库后读到旧缓存。
- 测试：`bulk_load_matches_individual_reads_and_decrypts_secrets` 验证批量值
  与逐键读取一致、秘密透明解密且落库仍是密文；
  `settings_cache_builds_once_and_invalidates_on_save` 验证 TTL 内 10 次请求只
  构建一次、失效后只重建一次；
  `due_check_uses_the_shared_settings_cache` 与
  `load_for_background_reports_keys_but_never_values` 验证后台任务复用同一快照
  且缓存路径仍返回只含键名的 `SecretError`。

## 6. 仍存的容量风险

- `traffic_reports(received_at)` 是高频写表上的额外索引，写入成本略增；换来
  24 小时清理可预测。若未来上报频率再上一个量级，应改为按 `boot_id`/分区表
  归档，而不是继续加大 chunk。
- 730 天的日账本 + 派生汇总仍会随时间线性增长；`traffic_daily_rollup` 的触发器
  维护是每行写入的成本，不能靠索引消除。
- 主库不会自动 VACUUM；删行只阻止继续增长，已占用的磁盘页要等 `VACUUM`
  （或重建库 / 恢复导出）才会释放。
- 概览的 5m 桶资源均值是「桶均值的加权平均」，不是对原始逐条重算；只有
  计数 / 可用率 / 磁盘峰值是严格等价的。
- 登录 429 的 `auth.login_failed`（`reason = rate_limited`）已按
  `(username, 限流 IP 键)` 做 5 分钟进程内去重：持续打一个已锁定的键只会
  留第一行，后续只计数。`bad_password` / `disabled` 仍逐条记录（已被登录
  限流限次，不会无限放大）；`unknown_user` 失败（含超限 429）不再写审计。
- 多实例部署时设置缓存与公开快照都是进程内的，最多各自看到 5 秒旧设置；
  设置保存只失效当前进程。
- SQLite 仍是单写者；8 条连接只提高并发读，写高峰仍可能排队到 10 秒超时。

## 7. 升级首轮：预算、块间让步、索引构建与最坏窗口

审计读数（992 万行库，从 0087 升级）：首轮清理 648 块 / 43s，单行写等
1.3–2.4s；迁移 0088 建 3 条索引 7.15s，发生在监听之前。

### 7.1 清理

- 5000 行 / 块，块间默认 30ms 让步；每轮 5s 或 100 块，未清完 5 秒后续跑。
- 648 块最坏约 13 轮：43s 删除 + 648 × 30ms ≈ 19.4s 让步，再加轮间 5s，
  合计约 2 分钟；每一块之后写锁都会释放。
- 写入不再等单行 1.3–2.4s 的连续占锁：块间有明确的 30ms 窗口，测试
  `writes_succeed_between_chunks` 验证清理进行中插入的新行能成功落库。

### 7.2 索引

- 只推迟「0088 待应用 + 库 ≥ 64 MiB」的升级；已应用 0088 的库零索引工作。
- 后台逐条 `CREATE INDEX IF NOT EXISTS`（条间 50ms），单次写锁约 2–3s；
  中断后下次启动跳过已建好的索引继续。
- 保留期清理等索引就绪后再跑首轮：缺少 `traffic_reports(received_at)` 时
  每个删除块都要从表头扫，正是 43s / 648 块的来源之一。

### 7.3 最坏窗口

| 场景 | 启动到监听 | 监听后写锁 | 首轮清理 |
|---|---|---|---|
| 空库 / 小库 | 建 3 条索引 <100ms | 无额外 | 正常预算轮 |
| v0.19.13+ 升级 | **无索引迁移** | 无额外 | 索引已就绪，按预算轮 |
| ≤v0.19.12 大库升级（992 万行） | **不再被 7.15s 阻塞** | 3 条索引共约 7.15s，单条约 2–3s，条间 50ms | 等索引后开跑，约 2 分钟清完 |
| 后台建索引失败 | 同上，不阻塞 | 无（失败即返回） | 仍按预算继续，稍慢；下次启动重试 |

结论：启动到监听不再等待 7.15s；代价是大库升级后约 7.15s 的后台写锁窗口
（被拆成三条，每条低于 `busy_timeout`），以及首轮清理从一次 43s 变成约 2
分钟的分轮执行。两者都只在**跨版本升级**时出现一次。索引建好前的几秒内，
用户自助页的节点用量 / 事件列表可能走全表扫描（只影响速度，不影响正确性）；
保留期清理已经等索引就绪，不会在这个窗口里跑。如果单条索引在更大的库上
超过 `busy_timeout = 10s`，排队的写请求仍可能超时；逐条拆分的意义就是把
这种风险从整条迁移的 7.15s 降到单条，而不是完全消除——SQLite 没有在线
建索引。


---

## English

### 1. SQLite connection settings

`Db::connect` now installs the PRAGMAs in `SqliteConnectOptions`, so **every**
pooled connection gets them (the old code ran one `PRAGMA` on the pool and only
the borrowed connection saw it): WAL for file databases (memory databases keep
`memory`), `cache_size = -65536` (64 MiB), `synchronous = NORMAL`,
`mmap_size = 268435456` (256 MiB; SQLite ignores it where unsupported),
`temp_store = MEMORY`, `busy_timeout = 10000`, and
`wal_autocheckpoint = 1000`. The file-database pool grows from 5 to 8
connections; SQLite still has a single writer, so this adds read concurrency
and queued lock waiters, not parallel writes. Isolated memory databases stay at
one connection.

Tests fill all 8 pooled connections and assert each PRAGMA, and keep the memory
`migrate` + read/write path covered (`journal_mode` stays `memory`).

The scheduler also runs `PRAGMA wal_checkpoint(PASSIVE)` every five minutes
(`scheduler::spawn_wal_checkpoint`): it writes the WAL pages that can be
backfilled into the main database, does not block readers or writers, and does
not truncate the WAL. Failures or a reader holding old pages only `warn` and
retry next round. This covers the case where `wal_autocheckpoint` does not fire
under low write volume or long-lived readers, but it does **not** change the
durability semantics of `synchronous=NORMAL`: a process crash does not lose
committed transactions, while a host power loss can still lose transactions
committed after the last checkpoint. That power-loss window always exists; a
stronger guarantee requires `synchronous=FULL` at the cost of syncing every
commit.

### 2. Retention

`traffic_reports` 24 hours, `audit_log` 180 days, `traffic_daily`,
`traffic_node_daily`, `forward_traffic_daily` and `chain_traffic_daily` 730
days; `notification_outbox` sent/failed rows are kept 30 days while pending
rows are never deleted. `enforcement_events` keeps non-pending rows 180 days
(pending events are never auto-deleted); `login_events` and
`subscription_fetches` are globally capped at 180 days (the write path still
keeps the latest 200 per user); `forward_latency_samples` and
`forward_probe_samples` keep 7 days. The derived `traffic_daily_rollup` uses the same 730-day
cutoff. A row exactly at the cutoff is kept. A daily scheduler task
runs the cleanup (the first tick is immediate on startup, after migration 0088's
indexes are ready on a large upgrade). Deletes are chunked at 5,000 rows per
autocommit statement, with a default 30 ms `sleep` between chunks
(`PIERWAVE_RETENTION_CHUNK_DELAY_MS`, 0–1000) so queued heartbeat / audit /
traffic writes actually acquire the lock instead of losing it to the next chunk
immediately. Each round has a time/chunk budget of 5 s or 100 chunks by default
(`PIERWAVE_RETENTION_BUDGET_MS` / `PIERWAVE_RETENTION_BUDGET_CHUNKS`); an
unfinished round resumes after 5 seconds, while a complete one waits 24 hours.
Every round logs `chunks`, `deleted`, `incomplete` and `elapsed_ms`. Raw daily
tables are deleted first, then the rollup; the reverse order would let the raw
DELETE triggers insert new negative rollup rows forever. Backups use
`VACUUM INTO`, which compacts free pages, so backup files shrink after pruning;
the live database file itself does not shrink without VACUUM.

Enforcement events, login history, subscription fetches and latency / probe
samples join the same chunked retention rounds. Manual event cleanup also
deletes 5,000 rows per chunk (`repo::enforcement::delete_events_before`) instead
of one long `DELETE`; automatic cleanup deletes only non-pending old events.
Heartbeats no longer purge latency / probe samples on every beat
(`save_status` used to run two `purge_before` calls every 15 s); the cleanup
moved from per-heartbeat to the daily retention pass.

**Boundary of the 24-hour receipt window:** `(server_id, boot_id, seq)` remains
the idempotency key. Within 24 hours, a resend after a normal disconnect or a
lost `TrafficAck` is discarded through the receipt; an Agent's unacknowledged
pending persists in `state_dir/traffic-state.json`, is replayed after a restart
with the same `boot_id` / `seq`, and is cleared once acknowledged. If the master
committed a report, the `TrafficAck` was lost, and the Agent reconnects and
replays the same `seq` more than 24 hours later, the receipt has been pruned and
that report is billed a second time. A report that was never committed
(including an Agent that was offline during a long master outage and sends for
the first time after reconnecting) has no receipt and is billed once normally,
independent of the retention window. This is the known boundary of the 24-hour
window; see [METERING.md](METERING.md) §3 for details.

### 3. Indexes

Migration 0088 adds `traffic_node_daily(user_id, day)` for per-user node usage,
`enforcement_events(user_id, created_at DESC)` for the user event list, and
`traffic_reports(received_at)` for chunked retention. No audit index is added:
`(created_at, id)` and `(actor_id, action, created_at, id)` already cover
pagination / retention / recent logins, and the action-prefix `LIKE` cannot use
a BINARY index under SQLite's default case-insensitive LIKE. Query-plan tests
assert every new index.

Migration 0089 adds `server_metric_rollups.disk_ratio_max`: the 5-minute row
stores the worst single-sample disk ratio in its bucket, the 60-minute row the
maximum across its 5-minute rows. A window-level MAX is exactly equivalent to
the raw query, so the 24h summary no longer falls back to `server_samples` for
this field.

Migration 0111 adds `user_package_nodes(user_package_id, node_id)` plus a
`node_id` index: it normalizes the explicit node scope frozen in the migration
0110 entitlements JSON into an indexable child table, so
`authorization::eligible_pairs` pushes node-scope filtering into SQL and joins
by index instead of fetching `users × nodes` and parsing JSON per row. Existing
instances are backfilled from JSON; every new instance insert writes the table.
Corrupt or non-explicit snapshots produce no rows (fail-closed). It also adds
`enforcement_events(status, created_at DESC, seq DESC)` for the status-filtered
admin list and per-status counts without a temp B-tree or full table scan
(SQLite cannot index the implicit `rowid`, so a `seq` column stores the
insertion rowid — backfilled by the migration and maintained by an AFTER INSERT
trigger — and same-second events keep insertion order via
`ORDER BY created_at DESC, seq DESC`), and
`login_events(created_at)` / `subscription_fetches(fetched_at)` for chunked
global retention.

**Upgrade path**: 0088 needs 7.15 s on a 9.92-million-row database and used to
run inside `MIGRATOR.run`, before the listener. Now, only when 0088 is still
pending and the database is at least 64 MiB, the startup migration set excludes
0088 (other pending migrations still run), the port is bound, and a background
task creates the three indexes one at a time with `CREATE INDEX IF NOT EXISTS`;
after all three exist it records 0088 with the file's real checksum.
Databases that already applied 0088 (v0.19.13 and later) keep their indexes and
do **no index work** — nothing is dropped and rebuilt.

**Why there is no 0090 DROP / 0091 background CREATE**: on an upgrade from 0087
or older, 0088 still runs synchronously before 0090, so the 7.15 s would still
block the listener — appending migrations cannot fix the path that matters. For
databases that already have 0088, dropping and recreating would make every
upgrade pay 7.15 s again. SQLite has no online index build: a background
`CREATE INDEX` still holds the single write lock, but creating one index per
statement cuts the maximum lock hold from 7.15 s to roughly 2–3 s, below
`busy_timeout = 10 s`, with a 50 ms yield between indexes. Listening first and
queueing writes (usually without timing out) is the best available trade-off.
A failed background build only logs an error: 0088 stays unrecorded and the next
startup retries, while retention keeps running with its budget (slower, but
never permanently stuck).

### 4. 24h overview from 5-minute rollups

For buckets that are a multiple of 300 seconds, the admin health summary and
window buckets read `server_metric_rollups` (`step_secs = 300 AND samples > 0`).
Availability is weighted `SUM(online_samples) / SUM(samples)`; load / memory /
disk use sample-count-weighted 5-minute averages. `worst_disk_ratio` uses
`MAX(disk_ratio_max)` (migration 0089) and falls back to raw samples only for
servers with legacy rows missing that column. Servers with no usable rollup
counts, partial rollup coverage, or missing disk maxima fall back to
`server_samples`; fully covered servers never scan the raw table. `server_ids`
filtering works on both paths and an empty filter returns an empty result.

The 200-server × 24h debug benchmark (288,000 raw samples): health summary
188.5 ms raw → 58.7 ms rollup (3.2×), 3600-second buckets 312.8 ms → 117.4 ms
(2.7×), with field-for-field equality including the disk maximum. A full
rollup backfill took about 949 ms.

### 5. Batch settings reads

`routes::settings::load` now executes one `SELECT key, value FROM settings`
instead of roughly 36 single-key queries, builds a `SettingRows` snapshot, and
performs type checks plus secret decryption against that snapshot (each
`enc:v1:` value is decrypted once). The public status handlers share an
`AppState.settings` cache with a 5-second TTL; saving settings and resetting the
subscription secret invalidate it immediately. Unit-test builds default to a
zero TTL so tests that write directly to the database do not read stale values.
Tests verify batch values match per-key reads, secrets are decrypted while the
stored value stays encrypted, and the cache builds once within its TTL and is
invalidated on save.

### 6. Remaining capacity risks

The `traffic_reports(received_at)` index adds a small write cost to a hot table
in exchange for predictable 24-hour pruning. The 730-day daily ledgers and their
trigger-maintained rollup still grow linearly. The live database file does not
shrink without VACUUM. Overview resource values in 5-minute buckets are
weighted bucket averages, not an exact per-sample recomputation (counts,
availability and the disk maximum are exact). Rate-limited login audits
(`auth.login_failed` with `reason = rate_limited`) are de-duplicated per
`(username, rate-limit IP key)` in process memory for five minutes: hammering a
locked key leaves only the first row and later 429s are counted without being
persisted. `bad_password` / `disabled` still write one row per failure and are
bounded by login throttling; `unknown_user` failures (including 429s) write no
audit row. Settings and public snapshots are
per-process caches, and SQLite remains a single-writer database even with 8
connections.

### 7. First upgrade round: budget, inter-chunk yield, index build, worst window

Audit readings (9.92-million-row database, upgrading from 0087): the first
cleanup round was 648 chunks / 43 s with single-row writes waiting 1.3–2.4 s,
and migration 0088 built three indexes in 7.15 s before the listener.

- Cleanup: 5,000 rows per chunk, default 30 ms yield between chunks; 5 s or 100
  chunks per round, unfinished rounds resume after 5 s. 648 chunks take about
  13 rounds: 43 s of deletes + 648 × 30 ms ≈ 19.4 s of yields + 5 s between
  rounds, roughly 2 minutes, and the write lock is released after every chunk.
  `writes_succeed_between_chunks` verifies that an insert issued during the
  cleanup lands while the round is still running.
- Indexes: defer only when 0088 is pending and the database is at least 64 MiB.
  The background task creates one index per statement (`IF NOT EXISTS`, 50 ms
  between), so a single lock hold is about 2–3 s and an interrupted build
  resumes by skipping existing indexes. Retention waits for the indexes before
  its first round; without `traffic_reports(received_at)` every delete chunk
  would scan from the table head, which is part of the 43 s / 648-chunk reading.
- Worst window:

| Case | Startup → listen | Post-listen write lock | First cleanup |
|---|---|---|---|
| Empty / small DB | three indexes in <100 ms | none extra | normal budgeted round |
| Upgrade from v0.19.13+ | **no index migration** | none extra | indexes ready, budgeted round |
| Large upgrade from ≤v0.19.12 (9.92M rows) | **no 7.15 s block** | ~7.15 s total, ~2–3 s per index, 50 ms between | after indexes, ~2 minutes |
| Background build fails | same, not blocked | none (returns on failure) | continues budgeted, slower; retried next boot |

The listener no longer waits 7.15 s. The price is an approximately 7.15 s
post-listen write-lock window split into three sub-`busy_timeout` statements,
plus a first cleanup spread over about 2 minutes instead of one 43 s burst.
Both happen once, only on a cross-version upgrade. For the few seconds before
the indexes exist, the user node-usage / event-list pages may fall back to a
full scan (a speed cost only); retention already waits for the indexes and does
not run inside that window. If a single index exceeds
`busy_timeout = 10 s` on a much larger database, queued writers can still time
out; splitting by index reduces that risk from the whole 7.15 s migration to one
statement — it does not eliminate it, because SQLite has no online index build.
