# 性能基线：索引、分页、概览 SQL 与限流（P1–P4）

> English follows the Chinese section.

本文记录 2026-11 这一轮「先测量、再优化」的结果，包含可复现的基准脚本
`scripts/bench-api.sh`、迁移 `0059_query_indexes.sql` 与回归测试
`crates/domain/tests/query_plan.rs`。改动只涉及 `crates/domain`、`crates/master`
与 `scripts/`。

## 测量方法

- 数据：`scripts/bench-api.sh` 内嵌造数 SQL，生成 10,001 用户、1,000 节点、
  10 台服务器、20 个套餐、30 天用户/节点/转发日账本（30 万 + 3 万 + 3 万行）、
  5 万条审计、1 万条会话；随后执行 `ANALYZE`。
- 接口：overview、stats/overview、stats/traffic、stats/nodes、nodes（全局 /
  深页 / 服务器内）、users、forward-traffic、audit。
- 每接口预热 3 次，重复 20–30 次，取 p50 / p95；单位毫秒。
- 构建为 **debug**（与 `make check` / `make e2e` 一致）。sqlx 自带的 SQLite
  在 debug 下是未优化的 C 代码，绝对耗时偏高，但前后使用同一构建，趋势可比。
- 机器为共享开发机，端到端数字有 ±5–10% 抖动；因此额外做了「同一份数据、
  同一份代码、仅开/关 0059 索引」的对照，以及直接用系统 sqlite3 的 SQL 计时。

复跑：

```bash
REPEAT=20 ./scripts/bench-api.sh            # 重建数据并跑一轮
NO_SEED=1 REPEAT=20 ./scripts/bench-api.sh  # 复用已有数据库
```

## P1：索引（迁移 0059）

只加实际查询用得到的组合。主键已经覆盖的组合不重复加：

| 查询 | 旧计划 | 索引 |
|---|---|---|
| `stats::subject_totals`（`WHERE subject = ?`） | `SEARCH ... (ANY(day) AND ANY(server_id) AND subject=?)` skip-scan | `traffic_daily(subject, day)` |
| `stats::traffic_trend_for_subject` | 同上 | 同上 |
| `overview::top_servers` 的 `LEFT JOIN traffic_daily` | 每台服务器重扫日期区间 | `traffic_daily(server_id, day)` |
| `stats::node_traffic?server_id=` | 按 `day` 区间扫描后过滤 | `traffic_node_daily(server_id, day)` |
| `audit::recent_logins` | `SCAN audit_log USING INDEX (created_at,id)` | `audit_log(actor_id, action, created_at, id)` |
| `sessions::purge_expired` | `SCAN sessions` | `sessions(expires_at)` |
| `users::list_with_query` 排序 | `SCAN users` + 临时排序 | `users(created_at)` |
| 服务器内节点分页 | `SEARCH UNIQUE(server_id,tag)` + 临时排序 | `nodes(server_id, created_at)` |

以下组合**已经**由主键/既有索引覆盖，因此没有新增：

- `traffic_daily(day, ...)`：主键前缀就是 `day`；
- `traffic_node_daily(day, server_id, node_tag)`：主键前缀；
- `forward_traffic_daily(day, forward_id)`：主键；按用户的 `(user_id, day)`
  在迁移 0045 已有；
- `server_samples(server_id, ts)`：主键；`ts` 另有迁移 0018 的索引；
- `sessions(user_id)`：迁移 0001 已有；
- `audit_log(created_at, id)`：迁移 0019 已有。

同一份数据、同一份代码，只开/关 0059 索引：

| 接口 | 无 0059 p50 | 有 0059 p50 | 变化 |
|---|---:|---:|---:|
| overview | 821.23 | 754.89 | −8% |
| stats/nodes | 137.72 | 131.81 | −4% |
| users | 21.31 | 7.52 | −65%（2.8×） |
| nodes（服务器内） | 2.54 | 2.38 | −6% |
| stats/traffic / forward-traffic / audit | 493.3 / 93.19 / 1.46 | 501.4 / 93.65 / 1.49 | 噪声内 |

直接 SQL 计时（系统 sqlite3，10 次均值，毫秒）：

| 查询 | 无索引 | 有索引 | 加速 |
|---|---:|---:|---:|
| subject_totals | 0.42 | 0.01 | 81× |
| subject_trend | 0.43 | 0.01 | 81× |
| top_servers | 66.06 | 37.20 | 1.78× |
| recent_logins | 5.79 | ≈0.002 | ≈2600× |
| users 首页 200 条 | 4.45 | 0.18 | 25× |
| nodes 服务器内列表 | 0.13 | 0.11 | 1.24× |
| node_traffic（按服务器筛选） | 1.87 | 0.87 | 2.15× |

写入代价：0059 的 7 个索引让基准库从 40.3 MB 涨到 65.0 MB（+61%）。两条日账本
的 upsert 每次多维护 2 个 / 1 个索引；这是为按用户、按服务器的时间窗查询付的
代价，索引按查询保留，没有「每列一个」。

## P2：节点列表与 total

`nodes::list_page` 原先每次请求 `SELECT * FROM nodes ORDER BY ...` 把整张表读进
内存，再在 Rust 里过滤 / 分页。`total` 直接取过滤后 `len()`，所以列表与 total
天然共用条件，不存在两条 SQL 条件分叉；代价是每页都读全部节点（含
`config_json`）。

本轮把能下推的条件放进 SQL：

- `server_id`、`protocol`、`enabled` → `WHERE`（索引可用）；
- `tag`（JSON 数组精确匹配）与 `region`（大小写不敏感）仍在内存；
- 分页仍是内存 `skip/take`，SQL 没有 `OFFSET`，翻到第 20 页与第 1 页库内代价相同。

效果：服务器内列表 9.59 → 2.38 ms（4×）。全局列表按 `servers.created_at` 排序，
形状不同，仍是 1000 行内的扫描 + 排序（约 13 ms）；若节点规模到十万级，下一步
应改成「独立 COUNT + 键集分页」，但那需要 API 增加游标，属于本轮之外的大改。

## P3：概览 SQL 条数 14 → 9

无链时固定 9 条；有链时 `count_blocked` 再追加链/组/成员与最多 1 条证书查询，
最多 12 条（与数据量无关，没有 N+1）。

| # | 优化前 | 优化后 |
|---|---|---|
| 1 | KPI 标量 5 个（servers/nodes/traffic 今日+本月） | 与 24h 可用率合并为 1 条（`AVG(AVG(...))` 等价） |
| 2 | `server_samples::uptime_all` | 并入 #1 |
| 3 | `stats::traffic_trend` | 保留（按天一行，粒度不同） |
| 4 | `protocol_traffic` | 保留（按天 × 协议，且口径不能替代总量趋势） |
| 5 | `protocol_rows` 的节点数 | 保留（多行 `GROUP BY protocol`，塞不进标量） |
| 6 | 链健康（chains/groups/members + forward_status） | 与 #7、#8 合并为 1 条 |
| 7 | forwards 总数 / 失败数 | 并入 #6 |
| 8 | handshake failures | 并入 #6 |
| 9 | `count_blocked` | 保留（复用 `chains::blocked_reason`，保证与链列表同口径） |
| 10 | `top_servers` | 保留（服务器驱动 LEFT JOIN，零流量服务器也参与排序，且驱动网速采样查询） |
| 11 | `load_rate_series` | 保留（按 top server 批量取采样） |
| 12 | `top_users` | 与 #13、#14 合并为 1 条 CTE |
| 13 | `top_nodes` | 并入 #12 |
| 14 | `package_split` | 并入 #12 |

合并后的 Top 卡在**每个分支内部** `ORDER BY ... LIMIT ?` 再 UNION ALL（保留
top-N 排序），Rust 侧按 `kind` 拆回三个数组。曾尝试 `ROW_NUMBER()` 排名，实测
同一条查询 240 ms vs 85 ms，因此没有采用。

## P4：限流每请求开销

| 微基准（debug） | 优化前 | 优化后 |
|---|---:|---:|
| `IpThrottle::check`（4096 条满表） | 64,193 ns/次 | 414 ns/次（≈155×） |
| `LoginThrottle::check`（4096 条满表） | 75,246 ns/次 | 2,139 ns/次（≈35×） |
| XFF 解析（5 段） | 1,311 ns/次 | 1,299 ns/次（单次不变） |
| 命中请求内缓存 | — | 64 ns/次 |

- 限流键改为 `ThrottleKey`（IPv4 4 字节；IPv6 高 64 位），登录键不再为每个请求
  克隆 `String`；`Key` 的 3 个聚合桶从 6 次 `String` 克隆降到 2 次。
- XFF 解析结果写入请求扩展 `ResolvedClientAddr`：`ip_auth_throttle_middleware`
  解析一次，Bearer 中间件与 `ClientIp` 提取器复用；优化前 Bearer 请求会解析 2 次。
- 锁内全表清理改为最多每 60 秒一次；`locked_count` 只在「即将新增锁定」时才数，
  常见路径从 O(表大小) 回到 O(1)。
- 语义不变：窗口、锁定上限、灌表淘汰、已锁定项不被挤掉等测试全部保留。

## 未做 / 取舍

- 没有合并 `traffic_trend` 与 `protocol_traffic`：粒度不同，且协议归属只覆盖
  节点切片 + 历史 `user@tag` 行，直接相加会少算没有协议归属的流量。
- 没有把 `count_blocked` 改成 SQL 计数：会与链列表的 `blocked_reason` 逻辑分叉。
- 没有改 API 分页协议做键集分页：节点量级仍小，改协议属于大改。
- 端到端 benchmark 中 overview / stats/traffic 的轻微波动来自 debug 版 SQLite
  与共享机器噪声；对应 SQL 未改、索引不适用，属于测量噪声而非回归。

---

# Performance baseline: indexes, pagination, overview SQL and throttling (P1–P4)

This document records the "measure first, then optimize" pass: the reproducible
`scripts/bench-api.sh`, migration `0059_query_indexes.sql`, and the
`crates/domain/tests/query_plan.rs` regression test.

## Method

- `scripts/bench-api.sh` seeds 10,001 users, 1,000 nodes, 10 servers, 20 packages,
  30 days of user/node/forward ledgers (300k + 30k + 30k rows), 50k audit rows and
  10k sessions, then runs `ANALYZE`.
- Endpoints: overview, stats/overview, stats/traffic, stats/nodes, nodes (global,
  deep page, server-scoped), users, forward-traffic, audit.
- 3 warm-up rounds, 20–30 measured rounds, p50/p95 in ms.
- Debug build (same as `make check` / `make e2e`); sqlx's bundled SQLite is
  unoptimized C in debug, so absolute numbers are high but before/after use the
  same build.
- Shared machine: ±5–10% end-to-end drift. We therefore also compare the same
  code/data with only the 0059 indexes toggled, and time the SQL directly with
  the system sqlite3.

## P1: indexes

Migration 0059 adds seven indexes tied to real queries: `traffic_daily(subject,
day)` (subject totals/trend), `traffic_daily(server_id, day)` (top-servers join),
`traffic_node_daily(server_id, day)` (node stats by server),
`audit_log(actor_id, action, created_at, id)` (`recent_logins`),
`sessions(expires_at)` (scheduled purge), `users(created_at)` (user list order)
and `nodes(server_id, created_at)` (server-scoped node list order).

Combinations already covered by primary keys/existing indexes were not repeated:
`traffic_daily(day, …)`, `traffic_node_daily(day, server_id, node_tag)`,
`forward_traffic_daily(day, forward_id)` plus `(user_id, day)`,
`server_samples(server_id, ts)`, `sessions(user_id)`, `audit_log(created_at, id)`.

Same code/data, only 0059 toggled (p50 ms):

| Endpoint | without | with | change |
|---|---:|---:|---:|
| overview | 821.23 | 754.89 | −8% |
| stats/nodes | 137.72 | 131.81 | −4% |
| users | 21.31 | 7.52 | −65% (2.8×) |
| nodes (server) | 2.54 | 2.38 | −6% |
| stats/traffic / forward-traffic / audit | 493.3 / 93.19 / 1.46 | 501.4 / 93.65 / 1.49 | noise |

Direct SQL (system sqlite3, mean of 10): subject totals 0.42 → 0.01 ms (81×),
subject trend 0.43 → 0.01 ms (81×), top-servers join 66.06 → 37.20 ms (1.78×),
recent logins 5.79 → ≈0.002 ms (≈2600×), users first page 4.45 → 0.18 ms (25×),
server node list 0.13 → 0.11 ms (1.24×), node traffic filtered by server
1.87 → 0.87 ms (2.15×).

Write cost: the seven indexes grow the benchmark DB from 40.3 MB to 65.0 MB
(+61%). The two daily ledgers pay one/two extra index updates per upsert.

## P2: node list and total

`nodes::list_page` used to read the whole `nodes` table on every request and
filter/paginate in memory. `total` is the filtered `len()`, so list and total
always share the same conditions; the cost was re-reading every node (including
`config_json`) per page.

Now `server_id`, `protocol` and `enabled` are pushed into SQL (indexable);
`tag` (JSON array membership) and `region` (case-insensitive) stay in memory.
Pagination is still in-memory `skip/take` with no SQL `OFFSET`, so page 20 costs
the same as page 1. Server-scoped list: 9.59 → 2.38 ms (4×). The global list is
ordered by `servers.created_at`, so it still sorts ~1k rows (~13 ms); at 100k
nodes the next step would be a separate COUNT + keyset pagination, which needs an
API cursor and is out of scope here.

## P3: overview SQL count 14 → 9

Nine fixed queries without chains; `count_blocked` adds chains/groups/members
plus at most one certificate query when chains exist (max 12), independent of
data volume.

Merged: KPI scalars + 24h uptime (5+1 → 1); chain health + forwards counters +
handshake failures (3 → 1); top users + top nodes + package split (3 → 1 CTE,
split back by `kind` in Rust). Kept separate: `traffic_trend` (daily rows vs
day × protocol), `protocol_traffic` (attribution cannot replace total traffic),
`protocol_rows` (multi-row GROUP BY), `top_servers` (server-driven LEFT JOIN plus
its rate-series follow-up), and `count_blocked` (must reuse
`chains::blocked_reason`).

Each Top branch uses `ORDER BY … LIMIT ?` inside a subquery before the UNION ALL
to keep top-N sorting. A `ROW_NUMBER()` variant measured 240 ms vs 85 ms on the
same data and was rejected.

## P4: throttle per-request cost

Microbenchmarks (debug): `IpThrottle::check` on a full 4096-entry table
64,193 → 414 ns (≈155×); `LoginThrottle::check` 75,246 → 2,139 ns (≈35×); XFF
parsing 1,311 → 1,299 ns per call; cached per-request lookup 64 ns.

Throttle keys are now `ThrottleKey` (4-byte IPv4 / high 64 bits of IPv6) instead
of `String`; the login key's three aggregate buckets clone two strings instead of
six. The resolved client address is cached in request extensions, so a Bearer
request parses XFF once instead of twice. Full-table purge runs at most once per
60 s, and `locked_count` is only computed when a new lock is about to be created.
Window/lock/eviction semantics and their tests are unchanged.

## Not done

- No merge of `traffic_trend` and `protocol_traffic`: different granularity, and
  protocol attribution cannot stand in for total traffic.
- No SQL count for `count_blocked`: it would fork from the chain-list logic.
- No keyset-pagination API change: node counts are still small and it is a larger
  contract change.
- End-to-end overview / stats/traffic drift is debug-SQLite and shared-machine
  noise, not a regression: those SQL statements are unchanged and the new indexes
  do not apply to them.

## P5: overview 831.6 → 2.6 ms (2026-11 follow-up)

A later round replaced the overview's raw 30-day aggregation with the
append-only daily rollup `0066_traffic_rollup.sql` plus a 12-second snapshot
cache: p50 831.6 → 2.6 ms (4.5 ms with a background write every 200 ms; cache disabled: 124.3 ms), with backfill,
consistency and cache-invalidation tests. Details, SQL and English text:
[OVERVIEW-PERF.md](OVERVIEW-PERF.md).

## P5：概览 831.6 → 2.6 ms（2026-11 后续一轮）

概览不再扫 30 天原始账本，改为只读追加迁移 `0066_traffic_rollup.sql` 的日汇总，
外加 12 秒 TTL 快照缓存：p50 831.6 → 2.6 ms（后台每 200ms 写入时 4.5 ms；关闭缓存：124.3 ms），并补了回填、
一致性校验与缓存失效测试。迁移 SQL、查询计划与英文说明见
[OVERVIEW-PERF.md](OVERVIEW-PERF.md)。

## P6：公开状态页 7 天 / 24h 聚合改读 rollup（迁移 0082 / 0083）

> 后续 **P9** 把 7 天日桶 / 6h 桶 / `uptime_7d` 的完整小时主体进一步改为
> 60 分钟 rollup，首尾零头与 24h 仍用 5 分钟；本节表格保留为当次 5m 方案的
> 历史读数。 / A later **P9** moved the complete-hour body of the 7-day daily /
> six-hour / `uptime_7d` path to 60-minute rollups (edges and 24h still use 5m);
> the table below is the historical 5m-scheme reading.

**问题**：采样间隔从 5 分钟改成 1 分钟后，公开状态页的 7 天可用率 / 日桶 /
6h 桶 / 24h 小时桶与 24h 趋势仍在每次快照重建时扫 `server_samples`。200 台
服务器约 5.34 s、1000 台约 27 s，超过 30 秒缓存单飞的 5 秒等待；单飞超时后
并发请求会连续重建。

**改动**：

- 迁移 `0082_server_metric_rollup_counts.sql` 给 `server_metric_rollups` 增加
  `samples` / `online_samples`（原始 1 分钟采样条数）。5 分钟行从
  `server_samples` 写 `COUNT(*)` / `SUM(online)`，60 分钟行累加 5 分钟行的
  counts；`uptime_all` / `daily_buckets_all` / `six_hour_buckets_all` /
  `hourly_buckets` 优先读 5 分钟 rollup，按
  `SUM(online_samples) / NULLIF(SUM(samples), 0)` 加权。
- 迁移 `0083_server_metric_rollup_online_rates.sql` 再增加
  `rx_bps_online` / `tx_bps_online` / `latency_ms` 与 `metrics_version`。
  5 分钟行只平均 `online = 1` 的采样，60 分钟行按 5 分钟行的
  `online_samples` 加权；`hourly_series_all` 改读 60 分钟行，速率 / 延迟 /
  中断数与原始表同口径，只在某小时没有新口径行时回退该小时的原始表。
- 旧行 counts 默认 0、新列保持 NULL；下一轮 rollup 从 7 天原始保留期回填，
  按 **1 小时一块** 分块提交（7 天约 168–169 个短事务），不阻塞心跳 / 流量
  写入。0083 的待补行用部分索引标成 `metrics_version = 2`，回填完成即清空。

**release 基准**（release 构建、临时 SQLite 文件库、1000 台 × 7 天 × 1440 =
1008 万条 1 分钟采样；同进程顺序执行；每 13 条里 1 条离线）：

| 查询 | 原始表 | rollup | 加速 |
|---|---:|---:|---:|
| `uptime_all`（7d/24h） | 21.16 s | **0.95 s** | 22.4× |
| `daily_buckets_all`（7d） | 20.61 s | **1.07 s** | 19.2× |
| `six_hour_buckets_all`（7d） | 19.69 s | **0.81 s** | 24.3× |
| `hourly_buckets`（24h） | 2.59 s | **0.13 s** | 19.5× |
| `hourly_series_all`（24h 趋势） | 1.80 s | **0.101 s** | 17.8× |
| **合计（7d 快路径 + 24h 趋势）** | **65.86 s** | **3.06 s** | 21.5× |

- 1000 台 release 下「7d 快路径 + 24h 趋势」总重建 **3.06 s < 5 s**，
  `hourly_series_all` 从 1.80 s 降到 **101 ms**；基准测试内直接断言
  `< Duration::from_secs(5)`，并打印每一项读数。
- 首次回填（或迁移 0082 / 0083 后的 7 天回填）是后台任务：200 台约
  6.4–7.3 s，1000 台约 47–52 s。按 1 小时一块提交，单块约 45–47 ms
  （200 台）/ 0.28–0.31 s（1000 台），远低于 `busy_timeout = 5 s`；回填期间
  心跳 / 流量 delta / 1 分钟采样可以在块间正常写入。稳态一轮（200 台、无
  新回填）实测约 **15 ms**：1 个 5m+60m 事务 + 1 个独立的清理事务。
- 基准复跑：

```bash
PIERWAVE_BENCH_SERVERS=1000 CARGO_HOME=$PWD/.cargo-home \
  cargo test --release -p pierwave-domain --lib \
  public_status_rollup_benchmark_is_faster_than_raw -- --ignored --nocapture
```

**精度 / 回退限制**：公开可用率的时间窗口边界按 5 分钟桶起点，窗口内没有
误差；`samples` 仍是 1 分钟采样条数。24h 趋势按小时回退：某小时没有 60m 行 /
仍是 `metrics_version = 0` 的旧行时，只有这一小时读 `server_samples`；
`metrics_version = 1` 但三列全 NULL（旧 Agent）直接返回 NULL，不再回退。
窗口首小时只覆盖一部分时，用 5m rollup 按 `[since, 小时末]` 统计，避免拿
60m 整小时行把窗口外的采样算进 `outage_minutes_24h`。迁移前、且已经超过 7 天
原始保留期的旧行无法重建 counts / 在线速率，保持 0 / NULL；公开页只读最近
7 天 / 24h，管理端指标均值不受影响。

English: after the sampling interval moved to one minute, the public status
page's 7-day uptime / daily / six-hour / hourly buckets and the 24-hour trend
scanned `server_samples` on every snapshot rebuild (≈5.34 s at 200 servers,
≈27 s at 1000, past the 5 s single-flight wait).

Migration `0082_server_metric_rollup_counts.sql` adds `samples` /
`online_samples` to `server_metric_rollups`; the 5-minute row counts raw
one-minute samples and the 60-minute row accumulates those counts.
`uptime_all` / `daily_buckets_all` / `six_hour_buckets_all` / `hourly_buckets`
read 5-minute rollups first and weight with
`SUM(online_samples) / NULLIF(SUM(samples), 0)`. Migration
`0083_server_metric_rollup_online_rates.sql` adds
`rx_bps_online` / `tx_bps_online` / `latency_ms` plus `metrics_version`: the
5-minute row averages `online = 1` samples only, the 60-minute row weights the
5-minute rows by `online_samples`, and `hourly_series_all` reads the 60-minute
row, falling back to raw for that hour only when no new-format row exists.

Release benchmark (release build, temporary SQLite file, 1000 servers × 7 days ×
1440 = 10.08M one-minute samples, one in 13 offline): `uptime_all` 21.16 → 0.95 s
(22.4×), `daily_buckets_all` 20.61 → 1.07 s, `six_hour_buckets_all` 19.69 →
0.81 s, `hourly_buckets` 2.59 → 0.13 s, `hourly_series_all` 1.80 → **0.101 s**.
The full 7-day fast path plus the 24-hour trend drops from 65.86 s to
**3.06 s**, comfortably below the 5 s single-flight wait; the benchmark asserts
`< 5 s` and prints every reading. The first backfill (or the 0082 / 0083 backfill
after an upgrade) runs in the background (≈6.4–7.3 s at 200 servers, ≈47–52 s at
1000) in **one-hour chunks** (168–169 short transactions, 45–47 ms at 200 /
0.28–0.31 s at 1000, far below `busy_timeout = 5 s`), so heartbeats, traffic
deltas and one-minute samples can commit between chunks. A steady-state round at
200 servers measured about 15 ms. Precision is the 5-minute bucket start at
window edges with no error inside the window; `samples` still counts one-minute
samples. An hour without a 60-minute row / with a pre-0083 row
(`metrics_version = 0`) falls back to raw for that hour only; a
`metrics_version = 1` row with three NULL values (old agent) is returned as NULL
rather than recomputed. The leading partial hour uses the 5-minute rollup over
`[since, hour end]` so a full-hour 60-minute row never adds out-of-window samples
to `outage_minutes_24h`. Legacy rows older than the 7-day raw retention cannot
have their counts / online rates rebuilt and stay at 0 / NULL; the public page
reads only the last 7 days / 24 hours and admin metric averages are unaffected.

## P7：静态资源缓存 / 预压缩与启动检查（2026-12）

**静态资源**：Vite 产物里 `/assets/*-<hash>.*` 的内容不会变，现在回
`Cache-Control: public, max-age=31536000, immutable` 与强 ETag；`index.html`
保持 `no-cache`（含 SPA fallback），但也带 ETag，`If-None-Match` 命中时回
304 空 body。`make web-build`（以及 Dockerfile）在 Vite 之后运行
`scripts/precompress-web.mjs`，为 HTML / JS / CSS / SVG / JSON 等文本资源生成
`<file>.gz`；请求声明 `Accept-Encoding: gzip` 时 `ServeDir` 直接发送预压缩
字节，并带 `Content-Encoding: gzip` 与 `Vary: Accept-Encoding`。没有 `.gz`
的资源仍由 `CompressionLayer` 现压，行为不变；SPA fallback 仍落到
`index.html`。预压缩产物**只用于协商**：直接访问 `/index.html.gz`、
`/assets/*.gz`（含百分号编码）一律 404；`/assets/*` 是真实资源路径，缺文件
返回 404 而不是回落首页，SPA fallback 只对非资源路径生效。构建脚本不修改
`web/` 业务代码，也不改 `dist/` 里的原文件。

**启动一致性检查**：流量日汇总的 `ensure_backfilled` 要全表求和，随历史
线性变慢（200 台约 0.9s）。它现在由 `startup::spawn_traffic_rollup_check`
放进后台任务，`axum::serve` 不再等它；检查失败只 `warn`，下次重启再试，
幂等重试不会影响启动。单元测试覆盖「spawn 立即返回」「失败被吞掉」与真实
空库检查三条路径。

English: hashed Vite assets now carry
`Cache-Control: public, max-age=31536000, immutable` plus a strong ETag;
`index.html` (including SPA fallback) stays `no-cache` but also carries an ETag
and returns an empty 304 on `If-None-Match`. `make web-build` (and the
Dockerfile) runs `scripts/precompress-web.mjs` after Vite to generate
`<file>.gz` for text assets; `ServeDir` sends those bytes directly when the
client accepts gzip, with `Content-Encoding: gzip` and
`Vary: Accept-Encoding`. Assets without a `.gz` still fall back to on-the-fly
`CompressionLayer`; SPA fallback still resolves to `index.html`, and the build
script touches neither `web/` application code nor the original `dist/` files.
Precompressed files are **negotiation-only**: direct requests to
`/index.html.gz` or `/assets/*.gz` (including percent-encoded forms) return 404;
`/assets/*` is a real asset namespace, so a missing file returns 404 instead of
falling back to the index, and SPA fallback applies only to non-asset paths.
The traffic-rollup consistency check (`ensure_backfilled`, a full-table sum that
grows with history — about 0.9 s at 200 servers) now runs in a background task
spawned by `startup::spawn_traffic_rollup_check`; `axum::serve` no longer waits
for it, failures only `warn`, and the next start retries idempotently. Tests
cover non-blocking spawn, swallowed failures and a real empty-database check.

## P8：`/me/node-status` 24h 指标改读 5 分钟 rollup（2026-12）

**问题**：`GET /api/v1/me/node-status` 每次请求都调用
`repo::server_samples::uptime_metrics`，对**全舰队** `server_samples` 做
`WHERE ts >= now - 86400 GROUP BY server_id`。700 台服务器约 70 万条 1 分钟
采样，单次约 700 ms；用户看到的只是自己的几个节点，却要等全站聚合。

**改动**：

- `uptime_metrics` 增加 `server_ids` 筛选并**优先读 5 分钟 rollup**
  （迁移 0082 的 `samples` / `online_samples`）：
  `SUM(online_samples) / SUM(samples)` 与原始表逐条计数同口径；
  `latency_ms` 用 5m 桶的在线采样数加权后 `ROUND`，与原始
  `AVG(CASE WHEN online = 1 THEN latency_ms END)` 在「在线采样都有延迟值」
  时一致。
- 某台服务器整窗没有可用 rollup counts（升级首轮 / 回填未完成 /
  旧行 `samples = 0`）时**只回退这一台**到 `server_samples`，已有 rollup 的
  服务器不重扫；`Some([])` 直接返回空结果，不回落全站。
- `routes/me.rs` 只把当前用户可渲染节点涉及的 `server_id`（排序去重）传给
  仓储：查询量从「全舰队」降到「这个用户的节点所在服务器」。响应字段
  （`node_id` / `node_name` / `server_name` / `online` / `latency_ms` /
  `uptime_24h` / `last_seen_at` / `has_data`）与前端契约一个都没变。
- 精度：24h 窗口起点对齐到 5 分钟桶（最多比 `now - 86400` 提前 299 秒，
  与公开页 5 分钟边界口径一致），原始表与 rollup 读同一批采样，因此可用率、
  `samples` / `online_samples` 计数、5 分钟 / 小时时间桶严格一致。rollup 从
  窗口中途才开始（只覆盖部分窗口）的服务器整台回退原始表，不用半窗 counts
  冒充 24h。延迟是 5m 桶均值的在线采样数加权；若旧 Agent 存在「在线但没有
  延迟值」的采样，rollup 路径得到近似值（原始路径只对非 NULL 延迟求平均）。
  rollup 尾部最多落后一个调度周期（默认 5 分钟）。
- `/me/summary` **没有** 24h 全表聚合：它只读今日 / 本月
  `traffic_daily` 汇总、套餐 / 授权节点与服务器名，不扫 `server_samples`，
  本轮不需要改动。

**debug 基准**（临时 SQLite 文件库，200 台 × 24h × 1440 = 28.8 万条 1 分钟
采样，每 13 条 1 条离线；`uptime_metrics` 全舰队口径）：

| 查询 | 原始表 | 5m rollup | 加速 |
|---|---:|---:|---:|
| `uptime_metrics`（24h） | 276.2 ms | **63.6 ms** | 4.3× |

基准测试内直接断言 rollup 结果与原始表逐行相等且更快，并打印读数：

```bash
PIERWAVE_BENCH_SERVERS=200 CARGO_HOME=$PWD/.cargo-home \
  cargo test -p pierwave-domain --lib \
  node_status_uptime_rollup_benchmark -- --ignored --nocapture
```

生产请求还会按用户节点服务器过滤，实际扫描量小于上表；回填 / 稳态 rollup
成本不变（仍是每 5 分钟一轮的尾部重算）。

English: `GET /api/v1/me/node-status` used to call
`repo::server_samples::uptime_metrics`, a 24-hour `GROUP BY server_id` over the
whole fleet's `server_samples` on every request (about 700 ms at 700 servers /
700k one-minute rows) even though the caller only renders a handful of nodes.
`uptime_metrics` now accepts a `server_ids` filter and reads five-minute rollups
first: `SUM(online_samples) / SUM(samples)` is identical to raw row counting, and
`latency_ms` is the online-sample-weighted mean of the 5-minute bucket latency,
rounded like the raw `AVG(CASE WHEN online = 1 THEN latency_ms END)` (exact when
every online sample carries a latency; a slight approximation if a legacy agent
has online samples with NULL latency). A server with no usable rollup counts in
the window (first upgrade round, unfinished backfill, legacy `samples = 0`) falls
back to `server_samples` for that server only; `Some([])` returns an empty result
instead of falling back to the whole fleet. `routes/me.rs` passes only the
sorted, de-duplicated server ids of the current user's renderable nodes, so the
query footprint drops from fleet-wide to this user's servers. The response
contract (`node_id`, `node_name`, `server_name`, `online`, `latency_ms`,
`uptime_24h`, `last_seen_at`, `has_data`) is unchanged. The 24-hour window
start is aligned down to a five-minute bucket (at most 299 seconds earlier than
`now - 86400`, matching the public page's five-minute boundary semantics), so
the raw and rollup paths read the same samples and availability, sample counts
and five-minute / hourly buckets match exactly. A server whose rollup only
starts mid-window falls back to the raw table entirely instead of reporting a
partial window as 24 hours. Latency is the online-sample-weighted 5-minute
bucket mean (a slight approximation if a legacy agent has online samples with
NULL latency, which the raw path excludes). Rollup data lags the raw tail by at
most one scheduler round (five minutes by default). Debug benchmark (200 servers
× 24h = 288k samples): 276.2 ms raw → 63.6 ms rollup (4.3×), with the test
asserting row-for-row equality and a faster loop. `/me/summary` has no 24-hour
full-table aggregation, so it needs no change.

## P9：公开快照 60m 快路径、预序列化与 `/me/summary` 节点分页（2026-12）

**问题**：260 台、每台 7 天 1 分钟采样时，公开状态页的 7 天日桶 / 6h 桶 /
`uptime_7d` 仍读 5 分钟 rollup（每台 2016 行），冷重建 1.6–4.4 s；快照虽然
缓存 30 秒，但每次热请求仍会 `serde_json::to_vec` 重新序列化整份列表。
`/me/summary` 的 `nodes` 是响应里最大的重复数组，1200 个节点时整包约
168.7 KiB。

**改动**：

- `daily_buckets_all` / `six_hour_buckets_all` / `uptime_7d` 的**完整整点主体**
  改读 **60 分钟 rollup**（168 行/台）；窗口首尾不足一小时的片段、当前小时和
  `uptime_24h` / `buckets_24h` 仍读 5 分钟 rollup。60m counts 是 5m counts
  之和，完整小时的可用率与旧 5m / 原始表路径逐项相等。
- 缺口回退：整点主体没有任何 60m counts 的服务器整窗回退原始表；只有首尾
  零头缺 5m counts 的服务器只回退那一段，不重扫 7 天。旧 `samples = 0` 行
  同样触发回退。
- `PublicStatusSnapshot` 增加预序列化 `list_bytes: Bytes`：聚合时序列化一次，
  热请求只克隆引用计数，ETag 与详情接口的 `Value` 都来自同一份字节。
- `/me/summary` 增加纯增量分页参数 `nodes_limit`（1..=500，缺省不分页）/
  `nodes_offset`，响应增加 `nodes_total` / `nodes_offset` / `nodes_limit` /
  `nodes_has_more` / `nodes_next_offset`；不传参数时保持旧契约返回完整数组。

**release 基准**（260 台 × 7 天 × 1440 = 262 万条 1 分钟采样，先跑一轮
169 个 1 小时块的 rollup）：

| 指标 | 优化前 / 回退 | 优化后 |
|---|---:|---:|
| 公开快照冷重建 | 7.02 s（无 rollup，全量原始表回退） | **≈162 ms** |
| 公开快照热请求 p50 / max | 旧实现每次重新序列化 | **≈2.2 ms / <4 ms** |
| 列表 payload / gzip | ≈1.29 MiB / ≈25 KB | 同左（预序列化不改变内容） |
| `/me/summary` 1200 节点完整响应 | 172,755 B（168.7 KiB） | 同左（旧契约） |
| `/me/summary?nodes_limit=100` | — | **15,434 B（8.9%）** |
| `/me/summary?nodes_limit=50` | — | **8,282 B（4.8%）** |

- 目标「260 台冷重建 < 1.5 s、热请求 < 20 ms」达成；`/me/summary` 单页
  100 个节点时体积降到 8.9%，分页是纯增量，旧客户端不传参数时行为不变。
- 复跑：
  - `cargo test --release -p pierwave-master public_status_260_servers_full_week -- --ignored --nocapture`
  - `cargo test --release -p pierwave-master summary_nodes_payload_bench -- --ignored --nocapture`
- 一致性 / 回退 / 空数据 / ETag 回归在 `crates/domain/src/repo.rs` 与
  `crates/master/src/routes/public_status.rs`；分页字段 / 空节点 / 旧客户端
  兼容在 `crates/master/src/routes/me.rs`。

English: at 260 servers with seven days of one-minute samples, the public
status page's 7-day daily / six-hour / `uptime_7d` queries still read 5-minute
rollups (2016 rows per server), giving a 1.6–4.4 s cold rebuild; and every warm
request re-ran `serde_json::to_vec` over the whole list. `/me/summary`'s `nodes`
is its largest repeated array (about 168.7 KiB at 1200 nodes). The complete-hour
body of `daily_buckets_all` / `six_hour_buckets_all` / `uptime_7d` now reads
**60-minute rollups** (168 rows per server); the partial window edges, the
current hour, `uptime_24h` and `buckets_24h` keep reading 5-minute rollups.
60m counts sum 5m counts, so a complete hour is row-for-row identical to the old
5m / raw path. A server with no 60m counts in the body falls back to raw for the
whole window; a server only missing 5m counts at an edge falls back for that
edge only, never re-scanning seven days. `PublicStatusSnapshot` gains a
pre-serialized `list_bytes: Bytes`: serialization happens once per rebuild, warm
requests only bump the reference count, and the ETag and detail `Value` come
from the same bytes. `/me/summary` gains additive `nodes_limit` (1..=500;
omitted = no pagination) and `nodes_offset`, plus `nodes_total`, `nodes_offset`,
`nodes_limit`, `nodes_has_more` and `nodes_next_offset`; without parameters the
legacy full array is unchanged. Release benchmark (260 servers × 7 days × 1440 =
2.62M samples, one 169-chunk rollup round): cold rebuild **7.02 s** with no
rollups (full raw fallback) → **≈162 ms** with the fast path; warm requests
**≈2.2 ms p50 / <4 ms max**; payload ≈1.29 MiB raw / ≈25 KB gzip. At 1200
nodes `/me/summary` is 172,755 B (168.7 KiB) full, **15,434 B (8.9%)** with
`nodes_limit=100`, and **8,282 B (4.8%)** with `nodes_limit=50`. The < 1.5 s cold
and < 20 ms warm targets are met, and pagination is purely additive: old
clients that omit the parameters keep the full response. Consistency, fallback,
empty-data and ETag regressions live in `crates/domain/src/repo.rs` and
`crates/master/src/routes/public_status.rs`; pagination fields, empty nodes and
old-client compatibility are covered in `crates/master/src/routes/me.rs`.

## P10：心跳链拓扑 3×(1+2C) → 固定 3 条 SQL（2026-12）

**问题**：`repo::chains::list` 每条链再 `assemble` 两次（组、成员），链数 C 时
一次就是 `1 + 2C` 条 SQL。心跳一轮却在三个地方调用它：`save_status` 前后各
算一次链降级、再算一次可用率告警，合计 `3 × (1 + 2C)`；而结果只用来找「这台
服务器参与的链」。链越多、心跳越慢，且与目标服务器无关。

**改动**：

- `chains::list` / `list_enabled` / `list_topology` 统一走批量装载：链、组、
  成员各一条 SQL，固定 3 条，干掉逐链 `assemble` 的 N+1。
- 新增 `chains::list_for_server(server_id)`：先用
  `chain_group_members.server_id` 选出链，再按这批 chain_id 批量读组/成员，
  同样固定 3 条；心跳只读这台服务器参与的拓扑。
- 心跳一轮只调用一次 `list_for_server`，保存前/后的降级判定与可用率告警
  复用同一份内存拓扑；`forward_status` 改为按 forward_id 一条 `IN (...)`，
  可用率计数与 `chain_degradation` 也各一条批量查询。
- 行为不变：降级仍是 false → true 才告警，可用率仍是 15 分钟窗口 + 连续
  阈值；`/chains`、概览、`chain-health` 的读结果与旧逐链装载一致。

**回归测试**（`crates/master/src/routes/agent.rs`）：

- `heartbeat_chain_topology_queries_are_constant`：8 条无关链时
  `list_for_server` 仍只发 **3** 条 SQL，且只返回本机参与的 1 条链；
- `heartbeat_query_count_does_not_scale_with_unrelated_chains`：1 条 vs 12 条
  无关链，整轮心跳 SQL 数**完全相等**（当前 12 条；含健康落库/状态缓存/
  升级确认等固定开销，其中链拓扑固定 3 条）；
- `heartbeat_never_resolves_member_targets`：注入解析计数器，心跳期间 DNS
  调用为 **0**。

English: `repo::chains::list` re-queried groups and members per chain, so one
call cost `1 + 2C` SQL. A heartbeat called it three times (degradation before and
after `save_status`, plus availability alerts), i.e. `3 × (1 + 2C)`, only to find
the chains that contain the reporting server. `list` / `list_enabled` /
`list_topology` now batch-load chains, groups and members in exactly three
statements, and the new `list_for_server(server_id)` selects only chains that
contain that server (again three fixed statements). A heartbeat reads topology
once and reuses it for the before/after degradation comparison and availability
alerts; `forward_status` is read with one `IN (...)`, and availability counts and
`chain_degradation` are each batched into one query. Behaviour is unchanged:
degradation only alerts on false → true, availability keeps its 15-minute window
and streak threshold, and `/chains`, overview and chain-health return the same
data. Tests assert three SQL for `list_for_server` even with eight unrelated
chains, an identical whole-heartbeat query count with 1 vs 12 unrelated chains
(12 statements currently, including fixed health/status/upgrade work), and zero
DNS lookups during a heartbeat.

## P11：升级首轮清理 43s → 分轮预算，0088 索引移出启动路径（2026-12）

**问题**：审计在 992 万行的库上测得，升级首轮保留期清理 648 块 / 43s，
单行写等 1.3–2.4s；迁移 0088 建 3 条索引 7.15s，且发生在监听之前。

**改动**：

- 清理仍是 5000 行 / 块，但块间默认 `sleep 30ms`（可配 0–1000ms），让排队
  的写请求真正拿到写锁；每轮 5s / 100 块预算（可配），撞线即停，未清完
  5 秒后续跑，清完才回到每日一轮。日志记 `chunks` / `deleted` /
  `incomplete` / `elapsed_ms`。
- 迁移 0088 只对「尚未应用 + 库 ≥64 MiB」的升级推迟：同步迁移先跑其它版本，
  监听后后台逐条 `CREATE INDEX IF NOT EXISTS`（条间 50ms），三条就绪后按真实
  checksum 补记 0088。已应用 0088 的库零索引工作；没有新增 0090 DROP /
  0091 CREATE（追加迁移救不了 0087→新版本的同步路径，还会让已应用 0088 的
  库每次升级重建索引）。
- 保留期清理等索引就绪后再跑首轮，避免缺少 `traffic_reports(received_at)`
  时每个删除块从表头扫描。

**预期读数**：启动到监听不再出现 7.15s 的同步索引构建；大库升级后后台索引
约 7.15s 总写锁，拆成 3 条约 2–3s 的窗口（低于 `busy_timeout = 10s`）；
首轮清理约 13 轮 × 5s + 轮间 5s，约 2 分钟，每块后释放写锁。详细最坏窗口、
环境变量与测试见 [RETENTION.md](RETENTION.md) §7。

English: the audit measured a 648-chunk / 43 s first retention round with
single-row writes waiting 1.3–2.4 s, plus a 7.15 s migration-0088 index build
before the listener on a 9.92-million-row database. Retention still deletes
5,000 rows per chunk but now sleeps 30 ms (configurable 0–1000 ms) between
chunks so queued writers acquire the lock, and each round is capped at 5 s /
100 chunks; an unfinished round resumes after 5 seconds, while a complete one
returns to the daily schedule. Every round logs chunks, deleted rows, the
incomplete flag and elapsed time. Migration 0088 is deferred only for upgrades
where it is still pending and the database is at least 64 MiB: synchronous
migrations apply everything else, the listener binds, and a background task
creates the three indexes one at a time with `IF NOT EXISTS` (50 ms between),
then records 0088 with its real checksum. Databases that already applied 0088 do
no index work; no 0090 DROP / 0091 CREATE was added because appending migrations
cannot help the synchronous 0087→new path and would make every already-migrated
database rebuild its indexes. Retention waits for the indexes before its first
round, so it never scans `traffic_reports` from the table head. Startup no
longer blocks on the 7.15 s build; after listen the build holds the write lock
for about 7.15 s total, split into three roughly 2–3 s statements below
`busy_timeout = 10 s`, and the first cleanup takes about 2 minutes across roughly
13 budgeted rounds. See [RETENTION.md](RETENTION.md) §7 for the full worst-case
table, environment variables and tests.
