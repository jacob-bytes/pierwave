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

## 2. 保留期与每日清理

| 表 | 保留 | 理由 |
|---|---:|---|
| `traffic_reports` | 30 天 | 只用于上报幂等去重，没有历史查询 |
| `audit_log` | 180 天 | 安全审计的常见追溯窗口 |
| `traffic_daily` | 730 天 | 计费 / 历史报表事实来源 |
| `traffic_node_daily` | 730 天 | 节点维度历史事实来源 |
| `traffic_daily_rollup` | 730 天 | 派生读模型，与原始日表同截止日 |

- 截止语义：时间戳列删 `received_at/created_at < now - N 天`，日账本删
  `day < 今天 - N 天`；**恰好等于截止点**的行保留。
- 清理在调度器里**每日一轮**，启动后的第一次 tick 立即执行（停机很久的实例
  不用等第二天）。
- 每张表按 `CHUNK_ROWS = 5000` 行一块删除，每块是独立自动提交语句，块间释放
  写锁，避免一个整天量级的大 DELETE 把心跳 / 流量上报卡到 `busy_timeout`。
- 顺序固定：先删原始日账本（触发器把对应汇总减掉），再删 `traffic_daily_rollup`。
  反过来会让原始表 DELETE 触发器重新插入负值汇总行，清理永远追不上。
- 备份体积：导出使用 `VACUUM INTO`，会把空闲页压掉，所以删掉旧行后备份文件
  会变小；**主库文件本身不会自动缩小**（SQLite 不 VACUUM 就不归还磁盘页）。

## 3. 索引（迁移 0088 / 0089）

`0088_capacity_indexes.sql` 只加三条实际查询用得到的索引：

1. `traffic_node_daily(user_id, day)`：用户自助页「我的节点用量」按用户 +
   日期窗口读取；主键以 `day` 开头，用户维度只能扫窗口再过滤。
2. `enforcement_events(user_id, created_at DESC)`：用户自助页事件列表；
   既有 `created_at` 索引只服务管理员全站列表。
3. `traffic_reports(received_at)`：30 天清理按时间分块定位旧行。

审计日志**没有**新增索引：翻页 / 清理已有 `(created_at, id)`（0019），最近
登录已有 `(actor_id, action, created_at, id)`（0059）；按 action 前缀过滤是
`LIKE 'prefix%'`，SQLite 默认大小写不敏感 LIKE 不会走 BINARY 索引，重复加
只会增加写放大。登录事件、订阅拉取、会话过期同样已有 0071 / 0070 / 0059 的
索引。`crates/domain/tests/query_plan.rs` 用 `EXPLAIN QUERY PLAN` 断言之。

`0089_server_metric_rollup_disk_max.sql` 追加
`server_metric_rollups.disk_ratio_max`：5m 行存桶内**单条原始采样**的最坏
磁盘比例，60m 行存该小时 5m 的最大值。窗口级 `MAX(disk_ratio_max)` 与原始表
`MAX(disk_used/disk_total)` 完全等价，24h 汇总因此不再为磁盘峰值回退原始表。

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
- 公开状态页三个 handler 共用 `AppState.settings` 缓存（TTL 5 秒）；保存设置
  （`PATCH /settings`）与重置订阅 secret 后立刻 `invalidate`，下一请求必读新值。
  单元测试构建默认 TTL 为 0，避免测试里直接改库后读到旧缓存。
- 测试：`bulk_load_matches_individual_reads_and_decrypts_secrets` 验证批量值
  与逐键读取一致、秘密透明解密且落库仍是密文；
  `settings_cache_builds_once_and_invalidates_on_save` 验证 TTL 内 10 次请求只
  构建一次、失效后只重建一次。

## 6. 仍存的容量风险

- `traffic_reports(received_at)` 是高频写表上的额外索引，写入成本略增；换来
  30 天清理可预测。若未来上报频率再上一个量级，应改为按 `boot_id`/分区表
  归档，而不是继续加大 chunk。
- 730 天的日账本 + 派生汇总仍会随时间线性增长；`traffic_daily_rollup` 的触发器
  维护是每行写入的成本，不能靠索引消除。
- 主库不会自动 VACUUM；删行只阻止继续增长，已占用的磁盘页要等 `VACUUM`
  （或重建库 / 恢复导出）才会释放。
- 概览的 5m 桶资源均值是「桶均值的加权平均」，不是对原始逐条重算；只有
  计数 / 可用率 / 磁盘峰值是严格等价的。
- 登录 429 的 `auth.login_failed`（`reason = rate_limited`）已按
  `(username, 限流 IP 键)` 做 5 分钟进程内去重：持续打一个已锁定的键只会
  留第一行，后续只计数。`bad_password` / `unknown_user` / `disabled` 仍逐条
  记录（已被登录限流限次，不会无限放大）。
- 多实例部署时设置缓存与公开快照都是进程内的，最多各自看到 5 秒旧设置；
  设置保存只失效当前进程。
- SQLite 仍是单写者；8 条连接只提高并发读，写高峰仍可能排队到 10 秒超时。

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

### 2. Retention

`traffic_reports` 30 days, `audit_log` 180 days, `traffic_daily` and
`traffic_node_daily` 730 days. The derived `traffic_daily_rollup` uses the same
730-day cutoff. A row exactly at the cutoff is kept. A daily scheduler task
runs the cleanup (the first tick is immediate on startup). Deletes are chunked
at 5,000 rows per autocommit statement so the write lock is released between
chunks. Raw daily tables are deleted first, then the rollup; the reverse order
would let the raw DELETE triggers insert new negative rollup rows forever.
Backups use `VACUUM INTO`, which compacts free pages, so backup files shrink
after pruning; the live database file itself does not shrink without VACUUM.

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
in exchange for predictable 30-day pruning. The 730-day daily ledgers and their
trigger-maintained rollup still grow linearly. The live database file does not
shrink without VACUUM. Overview resource values in 5-minute buckets are
weighted bucket averages, not an exact per-sample recomputation (counts,
availability and the disk maximum are exact). Rate-limited login audits
(`auth.login_failed` with `reason = rate_limited`) are de-duplicated per
`(username, rate-limit IP key)` in process memory for five minutes: hammering a
locked key leaves only the first row and later 429s are counted without being
persisted. `bad_password` / `unknown_user` / `disabled` still write one row per
failure and are bounded by login throttling. Settings and public snapshots are
per-process caches, and SQLite remains a single-writer database even with 8
connections.
