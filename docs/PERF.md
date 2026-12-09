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

## P6：公开状态页 7 天聚合改读 5 分钟 rollup（迁移 0082）

**问题**：采样间隔从 5 分钟改成 1 分钟后，公开状态页的 7 天可用率 / 日桶 /
6h 桶仍在每次快照重建时扫 `server_samples`。200 台服务器约 5.34 s、1000 台
约 27 s，超过 30 秒缓存单飞的 5 秒等待；单飞超时后并发请求会连续重建。

**改动**：迁移 `0082_server_metric_rollup_counts.sql` 给
`server_metric_rollups` 增加 `samples` / `online_samples`（原始 1 分钟采样
条数）。5 分钟行从 `server_samples` 写 `COUNT(*)` / `SUM(online)`，60 分钟行
累加 5 分钟行的 counts；公开页的 `uptime_all` / `daily_buckets_all` /
`six_hour_buckets_all` / `hourly_buckets` 改为优先读 5 分钟 rollup，按
`SUM(online_samples) / NULLIF(SUM(samples), 0)` 加权。旧 rollup 行 counts
默认 0，下一轮从 7 天原始表回填；某台公开服务器整窗没有可用 counts 时才回退
到原始 1 分钟表，避免升级后公开页空白。

**基线与读数**（debug 构建、临时 SQLite 文件库、每台服务器 7 天 × 1440 =
10080 条 1 分钟采样；同进程顺序执行，包含 20% 不等的离线采样）：

| 查询 | 200 台原始表 | 200 台 5m rollup | 1000 台原始表 | 1000 台 5m rollup |
|---|---:|---:|---:|---:|
| `uptime_all`（7d/24h） | 3.27 s | **170 ms**（19.2×） | 31.29 s | **861 ms**（36.3×） |
| `daily_buckets_all`（7d） | 4.64 s | **381 ms** | 34.32 s | **2.04 s** |
| `six_hour_buckets_all`（7d） | 4.22 s | **350 ms** | 32.17 s | **1.86 s** |
| `hourly_buckets`（24h） | 533 ms | **61 ms** | 4.47 s | **301 ms** |
| `hourly_series_all`（24h 趋势） | 704 ms | 690 ms（趋势仍读原始表） | 4.51 s | 4.68 s（趋势仍读原始表） |

- 200 台快路径四条 7d/24h 查询合计约 **0.96 s**；加 24h 趋势（仍读原始表）
  仍在 5 秒单飞以内。
- 1000 台 7d 聚合从约 31–34 s 降到 0.86–2.04 s；debug 构建下四条合计约
  **5.07 s**，release 构建会明显更低。1000 台的瓶颈已经从「扫 1000 万行原始
  表」变成「24h 趋势仍读 144 万行原始表（4.5 s）+ 若干次 rollup 聚合」；
  趋势按设计保留原始表，见下方限制。
- 首次回填（或迁移 0082 后的 7 天 counts 回填）是后台任务：200 台约
  6.4 s，1000 台约 47–52 s；它不在请求路径上，回填完成前公开页对缺 counts 的
  服务器回退原始表。
- 基准复跑：

```bash
PIERWAVE_BENCH_SERVERS=200 CARGO_HOME=$PWD/.cargo-home \
  cargo test -p pierwave-domain --lib public_status_rollup_benchmark_is_faster_than_raw \
  -- --ignored --nocapture
PIERWAVE_BENCH_SERVERS=1000 CARGO_HOME=$PWD/.cargo-home \
  cargo test -p pierwave-domain --lib public_status_rollup_benchmark_is_faster_than_raw \
  -- --ignored --nocapture
```

**精度 / 回填限制**：公开可用率的时间窗口边界按 5 分钟桶起点，窗口内没有误差；
`samples` 仍是 1 分钟采样条数。`hourly_series_all` 的趋势速率 / 延迟仍读原始
表（rollup 没有 online-only 速率与 latency 列），24h 窗口不构成主要成本。
迁移 0082 之前、且已经超过 7 天原始保留期的 5m / 60m 旧行无法重建 counts，
保持 0；公开页只读最近 7 天，管理端指标均值不受 counts 影响。

English: the one-minute sampling change made the public 7-day uptime / daily /
six-hour aggregations scan `server_samples` on every snapshot rebuild (≈5.34 s
at 200 servers, ≈27 s at 1000, past the 5 s single-flight wait). Migration
`0082_server_metric_rollup_counts.sql` adds `samples` / `online_samples` to
`server_metric_rollups`; the 5-minute row counts raw one-minute samples and the
60-minute row accumulates those counts. The public `uptime_all` /
`daily_buckets_all` / `six_hour_buckets_all` / `hourly_buckets` read 5-minute
rollups first and weight with
`SUM(online_samples) / NULLIF(SUM(samples), 0)`. Legacy rows default to 0 and are
backfilled from the 7-day raw retention by the next rollup round; only a public
server with no usable counts in the window falls back to the raw table, so an
upgrade never blanks the page. The table above (debug build, temporary SQLite
file, 10 080 one-minute samples per server) shows `uptime_all` dropping from
3.27 s to 170 ms at 200 servers and from 31.29 s to 861 ms at 1000; the 200-server
fast path totals about 0.96 s for the four 7d/24h queries, comfortably inside the
5 s wait even with the 24h trend still on raw samples. The 1000-server 7d total
is about 5.07 s in a debug build (lower in release); the bottleneck has moved from
scanning 10M raw rows to the 1.44M-row 24h trend (4.5 s in debug, kept on raw by
design) plus a few rollup aggregates. The first backfill (or the counts backfill
after 0082) runs in the background (≈6.4 s at 200, ≈47–52 s at 1000) and is not
on the request path; servers without counts fall back to raw until it finishes. Precision is the 5-minute bucket start
at window edges with no error inside the window; `samples` still counts
one-minute samples. `hourly_series_all` keeps its trend rates/latency on the raw
table because the rollup has no online-only rate or latency columns; the 24h
window is not the main cost. Legacy 5m / 60m rows older than the 7-day raw
retention cannot have their counts rebuilt and stay at 0; the public page reads
only the last 7 days and admin metric averages are unaffected.
