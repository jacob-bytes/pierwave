# 服务器指标历史 / Server metric history

本文说明管理端服务器指标接口的字段、时间范围、下采样、rollup 与保留期。
所有数据只用于展示，不参与计费、鉴权、期望态下发或限速。

This document covers the admin server-metrics endpoint: fields, ranges,
downsampling, rollups and retention. The data is display-only and never affects
billing, auth, desired-state dispatch or rate limiting.

## 1. 数据链路 / Data path

```
Agent 心跳
  └─ servers 当前健康字段
       └─ server_samples（1 分钟一行，保留 7 天）
            ├─ 直接服务 1h / 24h / 7d
            └─ server_metric_rollups（5 分钟行，保留 30 天）
                 ├─ 直接服务 30d
                 └─ server_metric_rollups（60 分钟行，保留 90 天）
                      ├─ 直接服务 90d
                      └─ 公开页 24h 趋势（迁移 0083）
```

English: the agent heartbeat updates the current server health columns; the
scheduler copies them into `server_samples` every minute (7-day retention).
The metrics rollup job copies averaged 1-minute samples into 5-minute rows
(30-day retention) and 5-minute rows into 60-minute rows (90-day retention).
The 60-minute rows also feed the public 24-hour trend after migration 0083.
The admin endpoint reads the finest source that covers the requested range.

## 1.1 采样时长 / Sample duration

`server_samples.sample_secs`（迁移 `0084`，`INTEGER NOT NULL DEFAULT 300`）
记录**这一行覆盖多少秒**：当前 `record_round` 每 60 秒一行，写 `60`；0.19.9
及更早版本每 300 秒一行，存量行由默认值标成 `300`。这个列只服务**中断
分钟数**，不改变任何可用率比例（比例仍按采样行数加权）。

English: `server_samples.sample_secs` (migration `0084`,
`INTEGER NOT NULL DEFAULT 300`) records **how many seconds the row covers**.
The current `record_round` writes one row every 60 seconds (`60`); 0.19.9 and
earlier wrote one every 300 seconds, and legacy rows get `300` from the column
default. The column only feeds **outage minutes**; availability ratios remain
row-count weighted.

## 2. 表 `server_metric_rollups`（迁移 0080 / 0082 / 0083 / 0084 / 0089）/ Table `server_metric_rollups`

| 字段 / Column | 类型 / Type | 语义 / Meaning |
| --- | --- | --- |
| `server_id` | TEXT | `servers.id`，外键级联删除 / FK with `ON DELETE CASCADE` |
| `step_secs` | INTEGER | 桶宽：`300` = 5 分钟，`3600` = 60 分钟 / bucket width |
| `ts` | INTEGER | 桶起点（Unix 秒，按 `step_secs` 对齐）/ aligned bucket start |
| `samples` | INTEGER NOT NULL DEFAULT 0 | 桶内原始 1 分钟采样条数（迁移 0082）/ one-minute sample count (migration 0082) |
| `online_samples` | INTEGER NOT NULL DEFAULT 0 | 桶内 `online = 1` 的原始采样条数（迁移 0082）/ online one-minute sample count (migration 0082) |
| `offline_secs` | INTEGER NOT NULL DEFAULT 0 | 桶内 `online = 0` 的采样覆盖秒数之和（迁移 0084）；中断分钟按它算，旧 300 秒行按 5 分钟 / summed offline seconds (migration 0084); outage minutes use it |
| `cpu_percent` | REAL NULL | 桶内平均 CPU 使用率（0–100）/ mean CPU utilisation |
| `load1` | REAL NULL | 桶内平均 1 分钟负载 / mean load average |
| `mem_used` | REAL NULL | 桶内平均已用内存（字节）/ mean used memory (bytes) |
| `mem_total` | REAL NULL | 桶内平均总内存（字节）/ mean total memory (bytes) |
| `disk_used` | REAL NULL | 桶内平均已用磁盘（字节）/ mean used disk (bytes) |
| `disk_total` | REAL NULL | 桶内平均总磁盘（字节）/ mean total disk (bytes) |
| `disk_ratio_max` | REAL NULL | 桶内单条原始采样的最坏磁盘占用比（迁移 0089）；窗口 `MAX` 与原始表等价 / worst single-sample disk ratio in the bucket (migration 0089); a window MAX matches raw |
| `rx_bps` | REAL NULL | 桶内**全部采样**的平均接收速率（字节/秒，管理端口径）/ mean receive rate over **all** samples (B/s, admin) |
| `tx_bps` | REAL NULL | 桶内**全部采样**的平均发送速率（字节/秒，管理端口径）/ mean transmit rate over **all** samples (B/s, admin) |
| `conn_count` | REAL NULL | 桶内平均 TCP ESTABLISHED 连接数 / mean established connections |
| `process_count` | REAL NULL | 桶内平均进程/线程调度实体数（`/proc/loadavg` 的 `running/total`）/ mean schedulable entities (processes + threads) |
| `rx_bps_online` | REAL NULL | 桶内 `online = 1` 采样的平均接收速率（迁移 0083，公开 24h 趋势）/ mean receive rate over online samples (migration 0083, public 24h trend) |
| `tx_bps_online` | REAL NULL | 同上，发送方向 / same, transmit direction |
| `latency_ms` | REAL NULL | 桶内 `online = 1` 采样的平均延迟（毫秒，迁移 0083）/ mean latency over online samples (ms, migration 0083) |
| `metrics_version` | INTEGER NOT NULL DEFAULT 0 | 写入口径标记（迁移 0083）：`0` 旧行 / `1` 新口径 / `2` 待回填 / write-format marker (migration 0083) |

主键 `(server_id, step_secs, ts)`：同一台服务器、同一步长、同一桶只有一行。
额外索引 `(step_secs, ts)` 服务跨服务器的窗口聚合与保留期清理。
数值列全部是 REAL，因为平均值可能是小数；读取时统一按浮点处理。

English: the primary key is `(server_id, step_secs, ts)` — one row per server,
step and bucket. `idx_server_metric_rollups_step_ts` serves cross-server window
aggregation and retention pruning. All value columns are REAL because averages
can be fractional; readers treat them as floats. Migration 0082 adds `samples` /
`online_samples`: raw one-minute sample counts that let the public status page
compute weighted uptime from rollups with the same semantics as the raw
`AVG(online)`. Legacy rows default both to 0 ("no availability data") and are
backfilled by the next rollup round; a partial index on `samples = 0` keeps that
check cheap. Migration 0083 adds the online-only `rx_bps_online` /
`tx_bps_online` / `latency_ms` columns for the public 24-hour trend, plus
`metrics_version`: `0` = pre-0083 rows (NULL online columns, readers fall back),
`1` = written with the new aggregation (even an all-NULL row is final, e.g. an
old agent), `2` = legacy row pending backfill inside the 7-day raw retention. A
partial index on `metrics_version = 2` makes that check cheap and empties after
the backfill. Migration 0084 adds `offline_secs` (offline seconds per bucket,
written on both steps): the 5m row sums
`CASE WHEN online = 0 THEN sample_secs ELSE 0 END` and the 60m row sums the 5m
seconds. Legacy rows default to 0 and cannot be told apart from an all-online
bucket by the value alone, so readers/backfill use
`offline_secs = 0 AND samples > online_samples` as "duration unknown". The next
rollup round recomputes those rows from the 7-day raw retention in one-hour
chunks; the partial index
`idx_server_metric_rollups_legacy_secs` empties afterwards. Migration 0089 adds
`disk_ratio_max`: the 5m row stores the maximum single-sample disk ratio in its
bucket, the 60m row stores the maximum across its 5m rows, so the admin 24h
overview can read `MAX(disk_ratio_max)` from rollups with exactly the same
semantics as the raw `MAX(disk_used / disk_total)`.

## 2.1 公开页的可用率读数 / Public-page uptime reads

公开状态页的 7 天 / 24h 可用率、日桶、6 小时桶、24 个小时桶优先读 5 分钟
rollup，按 `SUM(online_samples) / NULLIF(SUM(samples), 0)` 加权；某台公开
服务器整窗没有可用 counts 时才回退 `server_samples`。详细契约（5 分钟边界
精度、`public_visible` 过滤、回填窗口、性能读数）见
[PUBLIC-STATUS.md](PUBLIC-STATUS.md#可用率数据源与-5-分钟-rollup--uptime-source-and-the-5-minute-rollup)。
60 分钟 rollup 的 counts 由 5 分钟行**累加**，不做平均，因此 60m 行也能给出
同口径可用率；迁移 0083 之后公开页的 24h 趋势直接读 60m 行（速率 / 延迟 /
中断数），不再扫 24h 原始表。

24h 趋势的聚合口径：

- `rx_bps_online` / `tx_bps_online` / `latency_ms` 只平均 `online = 1` 的
  采样，离线残值不参与；
- 5m 行直接从 1 分钟采样算；60m 行按 5m 行的 `online_samples` 加权平均
  （不是等权），完整小时与直接对原始在线采样求平均一致；
- 整小时没有非 NULL 值时保持 NULL，绝不写 0；
- 某小时没有 60m 行 / 仍是 `metrics_version = 0` 的旧行时，只有这一小时回退
  `server_samples`；`metrics_version = 1` 但三列全 NULL 表示「旧 Agent 没有
  上报」，直接返回 NULL。

English: the public page's 7-day / 24h uptime, daily, six-hour and hourly
buckets read the 5-minute rollup first and weight with
`SUM(online_samples) / NULLIF(SUM(samples), 0)`; only a public server with no
usable counts in the whole window falls back to `server_samples`. See
[PUBLIC-STATUS.md](PUBLIC-STATUS.md#可用率数据源与-5-分钟-rollup--uptime-source-and-the-5-minute-rollup)
for the contract (5-minute boundary precision, `public_visible` filtering,
backfill window and benchmark readings). The 60-minute counts are the **sum** of
the 5-minute counts (not an average), so that row also supports the same
weighted uptime. After migration 0083 the public 24-hour trend reads the
60-minute row directly (rates, latency and outage counts) instead of scanning
24 hours of raw samples:

- `rx_bps_online` / `tx_bps_online` / `latency_ms` average `online = 1` samples
  only; offline residuals never participate;
- the 5-minute row derives them from raw samples; the 60-minute row averages the
  5-minute rows weighted by their `online_samples` (not equally weighted), which
  matches averaging the raw online samples for a full hour;
- an hour with no non-NULL value stays NULL, never 0;
- an hour without a 60-minute row / with a pre-0083 row (`metrics_version = 0`)
  alone falls back to `server_samples`; `metrics_version = 1` with all three
  values NULL means "the old agent never reported them" and is returned as NULL.

## 3. Rollup 任务 / Rollup job

调度器每 **5 分钟**执行一轮，顺序固定：

1. 从 `server_samples` 聚合到 5 分钟行；
2. 从 5 分钟行聚合到 60 分钟行；
3. 清理：5 分钟行早于 30 天、60 分钟行早于 90 天的行。

### 3.1 分块提交 / Chunked commits

一轮 rollup **不再**用一个覆盖「7 天 × 全部服务器」的大事务。聚合按
**1 小时**对齐切块（`CHUNK_SECS = 3600`，每块 12 个 5m 桶、1 个 60m 桶），
从最老到最新逐块提交：

- 每块一个 `BEGIN IMMEDIATE` 事务：先写该小时的 5m 行，再写该小时的 60m 行，
  然后提交。块边界对齐整点（3600 整除 UTC+8 的 8 小时偏移），5m / 60m 桶
  **不会被块边界切开**，不会重复计数，也不会漏桶；
- 60m 只读本块 / 更早块已提交的 5m 行：同一事务里先 5m 后 60m，所以 60m
  依赖的 5m 块一定先完成；
- 每块都是 `ON CONFLICT ... DO UPDATE`，幂等。回填中途停止（进程退出、任务
  被取消）只留下已提交的整块；下一轮从 `MAX(ts)` 往前 2 个桶继续，更早的块
  不重做，尾部所在的小时会幂等重算，未完成的块不会跳过；
- 只有「真正有数据的小时」才提交事务：首次安装 / 原始表为空时不会每轮空跑
  168 个事务；普通稳态的窗口是从 `MAX(ts)` 往前 2 个桶到当前桶，通常落在
  **1–2 个小时块**里，仍是一次短事务；
- 全部块完成后再清理；5m / 60m 的 `DELETE` 放在**独立**的短事务里。

**锁窗口**：单块事务只覆盖 1 小时 × 全部服务器。按审计读数（7 天回填
200 台 7.29 s、1000 台 47–52 s，按整点对齐后约 168–169 块）折算，一块约
45–47 ms（200 台）/ 0.28–0.31 s（1000 台），远低于 `busy_timeout = 5 s`。
块与块之间写锁立即释放，心跳、流量 delta、1 分钟采样可以在块间穿插提交；
因此回填期间不会因为等锁失败而丢掉流量 delta（`traffic_daily` 的累加型
upsert 丢一次就永久少一截）。

聚合规则：

- 每个值取桶内 `AVG`；SQLite 的 `AVG` 自动跳过 NULL；
- `samples = COUNT(*)`、`online_samples = SUM(online)` 记录桶内**原始 1 分钟
  采样计数**；60 分钟行对 5 分钟行的 counts 取**和**，不是平均；
- 迁移 0084 的 `offline_secs` 按**真实时长**累加：
  `SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END)`；60 分钟行对 5 分钟
  行的秒数取**和**。它只服务中断分钟数，不参与可用率比例（比例仍按 counts
  加权）；旧 300 秒行按 5 分钟计，升级首日混合窗口不会低估；
- `cpu_percent` / `conn_count` / `process_count` 只聚合 `online = 1` 的采样：
  离线行没有有效读数，升级前的存量残留值也不能混入均值；内存 / 硬盘 /
  负载 / 速率（`rx_bps` / `tx_bps`）仍按原有 `COALESCE` 口径聚合；
- 迁移 0083 的 `rx_bps_online` / `tx_bps_online` / `latency_ms` 只聚合
  `online = 1` 的采样；60 分钟行按 5 分钟行的 `online_samples` 加权平均，
  整小时没有非 NULL 值时保持 NULL；
- 一个桶里某列全是 NULL → 该列保持 NULL，**不写 0**；
- 一个桶完全没有源行 → 不写 rollup 行，查询时由 API 补 `null`；
- 写入使用 `ON CONFLICT(server_id, step_secs, ts) DO UPDATE`，重复执行幂等；
- 每轮从「上次最大 `ts` 往前 2 个桶」开始重算：吸收迟到采样；进程停摆后
  `MAX(ts)` 自然退到停摆前，下一轮会从那里按块追平。首次运行从原始表 7 天
  保留期起点回填 5 分钟行，再从 5 分钟行回填 60 分钟行；
- 迁移 0082 之后，7 天窗口内如果还有 `samples = 0` 的旧行（升级前写入、没有
  counts），下一轮会从最早的那一行起按 1 小时块重算 counts。原始表只保留
  7 天，所以回填窗口是 **7 天**；更早的 5m / 60m 旧行失去 1 分钟源，counts
  保持 0，按「无可用率数据」处理（公开页不读 7 天以前，管理端指标均值不受
  影响）。部分索引 `idx_server_metric_rollups_legacy_counts` 让「还有没有旧行」
  的检查在回填完成后保持 O(log n)；
- 迁移 0083 同理：7 天窗口内的旧行标成 `metrics_version = 2`，下一轮按 1 小时
  块补算在线速率 / 延迟列，完成后变成 `1`，部分索引
  `idx_server_metric_rollups_legacy_rates` 清空；更早的旧行保持 `0` + NULL，
  公开页只读最近 24h；
- 迁移 0084 的旧行用「`offline_secs = 0` 但有离线采样」识别：7 天窗口内
  `samples > online_samples` 的 5m 行会触发回填，下一轮从最早一条起按 1 小时
  块从原始表重算 `offline_secs`，补完后 `offline_secs > 0`，部分索引
  `idx_server_metric_rollups_legacy_secs` 清空。60m 行由 5m 行累加；全程在线
  的桶 `samples = online_samples`，`offline_secs = 0` 本来就是正确值，不会
  被反复回填。更早的旧行失去原始源，保持 0，公开页不读。

English: the scheduler runs every **five minutes**: 1-minute → 5-minute →
60-minute, then prunes 5m rows older than 30 days and 60m rows older than
90 days. A round no longer wraps the whole "7 days × all servers" backfill in a
single transaction. Aggregation is split into **one-hour aligned chunks**
(`CHUNK_SECS = 3600`: 12 five-minute buckets and one 60-minute bucket each),
committed oldest to newest:

- each chunk is one `BEGIN IMMEDIATE` transaction: write that hour's 5m rows,
  then that hour's 60m row, then commit. Chunk edges are aligned to whole hours
  (3600 divides the UTC+8 eight-hour offset), so no 5m / 60m bucket is ever split
  across a commit boundary — no double counting and no skipped bucket;
- the 60m upsert only sees 5m rows written in this chunk or in earlier committed
  chunks, because 5m runs first inside the same transaction: the 60m dependency
  is always complete;
- every chunk is an idempotent `ON CONFLICT ... DO UPDATE`. A stopped backfill
  (process exit, cancelled task) leaves only complete committed chunks; the next
  round resumes from `MAX(ts)` two buckets back: earlier chunks are not redone,
  the chunk holding those tail buckets is recomputed idempotently, and
  unfinished chunks are not skipped;
- only hours that really have data open a transaction: a fresh install or an
  empty raw table does not run 168 empty transactions every round, and the
  normal steady-state window runs from two buckets before `MAX(ts)` up to the
  current one, usually **1–2 hourly chunks**;
- pruning happens after all chunks, and the 5m / 60m `DELETE`s share their own
  **separate** short transaction.

**Lock window**: one chunk transaction covers only one hour × all servers. Using
the audit readings (7-day backfill: 7.29 s at 200 servers, 47–52 s at 1000,
168–169 chunks after hour alignment), a chunk is roughly 45–47 ms at 200 /
0.28–0.31 s at 1000 — far below `busy_timeout = 5 s`. The write lock is released between chunks, so heartbeats,
traffic deltas and one-minute samples can commit in between. Traffic deltas are
no longer lost to lock timeouts (`traffic_daily` uses additive upserts: one lost
delta is gone for good).

Aggregation rules: every value is the bucket `AVG`; SQLite skips NULLs, an
all-NULL column stays NULL (never 0), and a bucket with no source rows produces
no rollup row. `samples = COUNT(*)` and `online_samples = SUM(online)` record
raw one-minute counts; the 60-minute row **sums** the 5-minute counts rather than
averaging them. The migration-0084 `offline_secs` sums real durations
(`CASE WHEN online = 0 THEN sample_secs ELSE 0 END`); the 60-minute row sums the
5-minute seconds. It only feeds outage minutes, never availability ratios (those
stay count-weighted), and legacy 300-second rows count as 5 minutes so the
first-day mixed window is not under-reported. CPU / connections / processes only aggregate `online = 1`
samples; memory, disk, load and rates (`rx_bps` / `tx_bps`) keep their
`COALESCE` semantics. The migration-0083 `rx_bps_online` / `tx_bps_online` /
`latency_ms` columns also aggregate only `online = 1` samples; the 60-minute row
weights the 5-minute rows by `online_samples`, and an hour with no non-NULL value
stays NULL. Writes
upsert on the primary key, so repeated runs are idempotent. Each round recomputes
two buckets before the previous maximum `ts` (catching late samples and resuming
after downtime); the first run backfills the raw 7-day retention into 5m rows and
then into 60m rows, one hourly chunk at a time. After migration 0082, if any
`samples = 0` legacy rows remain inside the 7-day window, the next round
recomputes counts from the earliest one in hourly chunks. Raw samples only live
7 days, so the backfill window is **7 days**; older 5m / 60m rows have lost their
one-minute source and keep counts at 0 ("no uptime data", harmless because the
public page reads only the last 7 days and admin metric averages are unaffected).
A partial index on `samples = 0` keeps the legacy check O(log n) once backfilled.
Migration 0083 similarly marks rows inside the 7-day raw retention as
`metrics_version = 2`; the next round backfills the online rate/latency columns
in the same one-hour chunks, and a partial index on `metrics_version = 2` keeps
the check cheap and empties after the backfill. Rows older than the raw
retention keep `metrics_version = 0` and NULL online columns; the public page
only reads the last 24 hours. Migration 0084 identifies its legacy rows by
`offline_secs = 0 AND samples > online_samples` (duration unknown while offline
samples exist); the next round recomputes the oldest matching 5m row and all
later hours in one-hour chunks from the 7-day raw retention. After the backfill
`offline_secs > 0`, so the partial index
`idx_server_metric_rollups_legacy_secs` empties; all-online buckets satisfy
`samples = online_samples` and are never re-scanned. Rows older than the raw
retention keep `offline_secs = 0`; the public page does not read them.

## 4. 保留期 / Retention

| 数据 / Data | 粒度 / Granularity | 保留 / Retention | 服务范围 / Served range |
| --- | --- | --- | --- |
| `server_samples` | 1 分钟（旧行 5 分钟）/ 1 minute (legacy 5) | 7 天 / 7 days | 1h、24h、7d |
| `server_metric_rollups` | 5 分钟 / 5 minutes | 30 天 / 30 days | 30d |
| `server_metric_rollups` | 60 分钟 / 60 minutes | 90 天 / 90 days | 90d |

清理在每轮 rollup 末尾执行（`ts < now - 保留期`）。原始 1 分钟采样仍由
`repo::server_samples::record_round` 在每次写入时清理 7 天前的行。

English: retention is enforced at the end of every rollup round
(`ts < now - retention`). The raw one-minute table is still pruned by
`record_round` on every write.

## 5. API

`GET /api/v1/servers/{id}/metrics?range=1h|24h|7d|30d|90d`

- 仅管理员（Cookie 管理员或 admin scope API Token）；未登录 401，非管理员 403；
- 服务器不存在返回 404（`code = server.not_found`）；
- `range` 必填；缺失、空白或未知值返回 400
  （`code = server.metrics_range_invalid`，带 `params.allowed`）。

### 5.1 range / step / 数据源 / Range, step and source

| `range` | 窗口 / Window | `step_secs` | 点数 / Points | 数据源 / Source |
| --- | --- | --- | --- | --- |
| `1h` | 3,600 秒 | 60 | 60 | `server_samples`（1 分钟）/ raw 1-minute |
| `24h` | 86,400 秒 | 300 | 288 | `server_samples`（1 分钟）/ raw 1-minute |
| `7d` | 604,800 秒 | 3,600 | 168 | `server_samples`（1 分钟）/ raw 1-minute |
| `30d` | 2,592,000 秒 | 21,600 | 120 | 5 分钟 rollup |
| `90d` | 7,776,000 秒 | 86,400 | 90 | 60 分钟 rollup |

所有范围都 ≤ **300** 个点（10 条序列 × 300 点）。选源边界与保留期一致：
7 天以内用原始 1 分钟，30 天用 5 分钟，90 天用 60 分钟。

English: every range yields at most **300** points (10 series × 300 points).
The source matches retention: raw 1-minute within 7 days, 5-minute for 30 days,
60-minute for 90 days.

### 5.2 窗口与桶 / Window and buckets

- `end = align_utc8(now, step_secs) + step_secs`；
- `start = end - window_secs`；
- 实际窗口是 `[start, end)`，`end - start` 等于 range 的秒数；
- `t[i] = start + i * step_secs`，最后一个桶包含「当前未走完的桶」；
- 查询按 `t` 把源数据再聚合到 `step_secs`：桶内取平均，空桶补 `null`；
- 30d / 90d 的 6 小时 / 1 天桶按 **UTC+8 本地边界**对齐（与公开页的日 /
  6h 口径一致）；1h / 24h / 7d 的步长整除 8 小时，UTC+8 对齐与 epoch 对齐
  结果相同。

English: `end` is the next aligned boundary after `now`, `start = end - window`,
and the window is `[start, end)`. `t[i] = start + i * step_secs`; the last
bucket may still be in progress. Source rows are re-bucketed to `step_secs` with
an average; missing buckets are filled with `null`. The 6-hour (30d) and daily
(90d) buckets are aligned to **UTC+8 local boundaries**, matching the public
day/6h buckets; smaller steps divide 8 hours, so UTC+8 and epoch alignment
coincide for 1h / 24h / 7d.

### 5.3 响应 / Response

```json
{
  "start": 1700000000,
  "end": 1700007200,
  "step_secs": 3600,
  "t": [1700000000, 1700003600],
  "cpu_percent": [12.5, null],
  "load1": [0.8, null],
  "mem_used": [1073741824, null],
  "mem_total": [4294967296, null],
  "disk_used": [10737418240, null],
  "disk_total": [53687091200, null],
  "rx_bps": [125000.5, null],
  "tx_bps": [64000, null],
  "conn_count": [42, null],
  "process_count": [210, null]
}
```

上面的 JSON 只截取 2 个桶展示形状（真实响应按 range 返回 60–288 个桶）；
`start` / `end` / `t` 的窗口关系与真实响应一致。

English: the JSON above is a two-bucket excerpt showing the shape (real responses
carry 60–288 buckets depending on the range); `start`, `end` and `t` follow the
same window relationship as a real response.

- `t` 与 10 条数值数组**等长**；
- 没有源数据的桶是 `null`，**不是 0**：`0` 表示「有采样且读数确实是 0」
  （例如 0 条连接、0% CPU）；
- 平均值恰好是整数时输出整数（`150`），否则保留小数（`150.5`）。

English: `t` and all ten arrays have the same length. A bucket without source
data is `null`, never 0: `0` means a real sampled zero (e.g. zero connections or
0% CPU). Whole averages serialize as integers (`150`); fractional averages keep
their decimals (`150.5`).

### 5.4 公开详情（可选）/ Public detail (optional)

`GET /api/v1/public/status/{id}` 可以在详情里返回同一个 24h 资源窗口
（`metrics_24h`，`step_secs = 300`、288 个桶），但**默认关闭**、且**不经过
rollup**：直接把 `server_samples` 的 1 分钟原始采样在桶内取平均。

| 设置项 | 默认 | 作用 |
| --- | --- | --- |
| `public_server_metrics` | `false` | 总开关；关闭时整个 `metrics_24h` 为 `null`，打开时返回 CPU / 负载 / 内存 / 硬盘 / 网卡速率 8 条数值数组。 |
| `public_server_conn_process` | `false` | 仅在总开关打开时追加 `conn_count` / `process_count`；关闭时这两个键不返回。 |

口径与本管理端接口一致：桶内 `AVG`，NULL 保持 `null`，不写 0；
`cpu_percent` / `load1` / `rx_bps` / `tx_bps` / `conn_count` / `process_count`
只聚合 `online = 1` 的采样，离线桶保持 `null`，不会沿用掉线前的残值；内存 /
硬盘仍按既有 `COALESCE` 口径。`load1` / `rx_bps` / `tx_bps` 与管理端
`GET /api/v1/servers/{id}/metrics` 的同名字段单位相同，且这些指标本来就在
公开当前值（`server.load1`、`net_rx_bps` / `net_tx_bps`）与 `series_24h`
速率里公开，这里只补 5 分钟历史，不新增敏感信息。公开响应只含
桶起点与数值，不含地址、token、进程名或进程列表；两个开关不进公开摘要，也
不出现在列表接口。字段与隐私边界详见
[PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

English: the public detail endpoint may expose the same 24h window as
`metrics_24h` (300-second buckets, 288 points), but it is off by default and
does **not** read the rollup tables — it averages the raw one-minute
`server_samples` rows. `cpu_percent` / `load1` / `rx_bps` / `tx_bps` /
`conn_count` / `process_count` only aggregate `online = 1` samples, so an
offline bucket stays `null` instead of reusing the last frame; memory / disk keep
their existing `COALESCE` semantics. `load1` / `rx_bps` / `tx_bps` use the same
names and units as the admin `GET /api/v1/servers/{id}/metrics` fields, and the
same metrics are already public as current values (`server.load1`,
`net_rx_bps` / `net_tx_bps`) and hourly rates (`series_24h`); this only adds
five-minute history, not new sensitive data. `public_server_metrics` (default
`false`) is the master switch and makes the whole object `null` when off;
`public_server_conn_process` (default `false`) adds connection / process counts
only while the master switch is on, and omits both keys otherwise. Bucketing and
NULL semantics match this admin API (bucket average, `null` stays `null`, never
0). The public payload contains only bucket timestamps and values — no address,
token, process name or process list; neither switch appears in the public summary
or list endpoint. See [PUBLIC-STATUS.md](PUBLIC-STATUS.md) for field details.

同一台服务器还有一个独立的范围接口
`GET /api/v1/public/status/{id}/metrics?range=1h|6h|24h|7d|30d`（无需登录）：

| `range` | 窗口 | `step_secs` | 点数 | 数据源 |
| --- | --- | --- | --- | --- |
| `1h` | 1 小时 | 60 | 60 | 原始 1 分钟采样 |
| `6h` | 6 小时 | 300 | 72 | 原始 1 分钟采样 |
| `24h` | 24 小时 | 300 | 288 | 原始 1 分钟采样（与 `metrics_24h` 同口径） |
| `7d` | 7 天 | 3600 | 168 | 60m rollup + 原始表回退 |
| `30d` | 30 天 | 21600 | 120 | 5m rollup 聚合成 6h + 原始表回退 |

它沿用本节的 NULL / 在线口径：CPU / 负载 / 速率 / 连接数 / 进程数只聚合
`online = 1`，内存 / 硬盘保持 `COALESCE`，空桶是 `null` 而不是 0。7d / 30d
优先读 `server_metric_rollups`（迁移 `0085` 的 `load1_online` 提供在线负载），
某个桶缺 rollup 时回退 `server_samples`；升级前、原始表已过 7 天保留期的历史
桶无法回填在线负载，`load1` 为 `null`，不会用离线残值冒充。响应数组与 `t`
严格等长、任何 range ≤300 点；`conn_count` / `process_count` 仍只在
`public_server_conn_process = true` 时出现。`public_server_metrics = false`
时返回 `403 metrics_hidden`，隐藏 / 未知服务器仍是详情同款 404。字段、开关与
隐私边界详见 [PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

English: the same server also has a standalone range endpoint
`GET /api/v1/public/status/{id}/metrics?range=1h|6h|24h|7d|30d`
(unauthenticated). It exposes 1h / 6h / 24h / 7d / 30d windows with 60 / 72 / 288
/ 168 / 120 points; the first three read raw one-minute samples (24h matches
`metrics_24h`), 7d reads 60-minute rollups and 30d reads 5-minute rollups into
six-hour buckets, with per-bucket fallback to `server_samples`. The same NULL and
online-only semantics apply: CPU / load / rate / connections / process entities
aggregate `online = 1` only, memory / disk keep `COALESCE`, and an empty bucket is
`null`, never 0. Migration `0085` provides `load1_online`; pre-upgrade buckets
older than the seven-day raw retention cannot be backfilled, so their `load1` is
`null` rather than an offline residual. Every array is the same length as `t`
and no range exceeds 300 points; `conn_count` / `process_count` still require
`public_server_conn_process = true`, and `public_server_metrics = false` returns
`403 metrics_hidden` while hidden / unknown servers keep the detail endpoint's
404. See [PUBLIC-STATUS.md](PUBLIC-STATUS.md) for fields, switches and privacy.

## 6. NULL 语义 / NULL semantics

- 上游字段未知（旧 Agent、平台不支持、读取失败）在采样时就是 NULL；
- 离线采样（`online = 0`）的 CPU / 连接数 / 进程数**写 NULL**：`servers` 里
  保留的是掉线前最后一帧，抄进历史会形成假平线，并污染 rollup 与告警；
- 公开详情的 `metrics_24h` 读路径再按 `online = 1` 过滤 CPU / 负载 / 速率 /
  连接数 / 进程数：`load1` 与 `rx_bps` / `tx_bps` 在采样表里保留 `COALESCE`
  口径，只有在线行能进入公开曲线；
- 公开 `/metrics` 范围接口同样按 `online = 1` 过滤；7d / 30d 读 rollup 时用
  `load1_online` / `rx_bps_online` / `tx_bps_online`，缺列或缺少整桶 rollup
  时回退原始表，历史数据确实无法回填时保持 `null`；
- rollup 的 `AVG` 跳过 NULL，不会把「未知」平均成 0；
- 整桶某列全 NULL → 该列在响应里是 `null`；
- 整桶没有采样 → 不产生 rollup 行，API 补 `null`；
- 前端对 `null` 显示 `—` / 断线，不能按 0 渲染。

English: unknown upstream values stay NULL; offline samples (`online = 0`) store
NULL for CPU / connections / process entities, because `servers` still holds the
last frame from before disconnection and copying it would create a fake flatline
and pollute rollups/alerts. The public `metrics_24h` read path additionally
filters `online = 1` for CPU / load / NIC rates / connections / process entities:
`load1` and `rx_bps` / `tx_bps` keep their `COALESCE` values in the sample table,
but only online rows feed the public curve. The public `/metrics` range endpoint
applies the same online filter; for 7d / 30d rollup reads it uses
`load1_online` / `rx_bps_online` / `tx_bps_online`, falls back to the raw table
when the column or the whole bucket is missing, and keeps `null` when history
cannot be backfilled. `AVG` skips NULL instead of turning
it into 0. An all-NULL column in a bucket is `null` in the response; a bucket
with no samples has no rollup row and is filled with `null` by the API. Clients
must render `null` as `—` / a gap, never as 0.

## 7. 查询与索引 / Queries and indexes

- API 单服务器查询：
  `WHERE server_id = ? AND step_secs = ? AND ts >= ? AND ts < ?`
  命中主键 `(server_id, step_secs, ts)`；
- 原始表查询：
  `WHERE server_id = ? AND ts >= ? AND ts < ?`
  命中 `server_samples` 主键 `(server_id, ts)`；
- 跨服务器 5m→60m 聚合与保留期清理：
  `WHERE step_secs = ? AND ts >= ? AND ts < ?`
  命中 `idx_server_metric_rollups_step_ts`。

English: per-server API queries use the primary key; raw queries use the
`server_samples` primary key; cross-server aggregation and pruning use
`idx_server_metric_rollups_step_ts`. `repo::server_metrics::tests` asserts these
plans with `EXPLAIN QUERY PLAN`.

## 8. 限制与边界 / Limits and boundaries

- 首次部署时 rollup 从原始 7 天数据回填；**30 天 / 90 天历史从部署后开始
  逐步积累**，不会凭空出现部署前的数据；
- 90 天查询只读 60 分钟 rollup，不会回退到 5 分钟或 1 分钟源；
- 平均值是算术平均，不按样本数加权；5 分钟行由桶内 1 分钟采样平均，
  60 分钟行由桶内 5 分钟行平均。5 分钟桶完整时与直接对 1 分钟采样取平均
  等价；有缺桶时按存在的 5 分钟桶等权；
- 指标只用于展示，不参与计费、鉴权、期望态下发或限速。

English: the first deployment backfills from the 7-day raw window; 30-day and
90-day history accumulates from deployment onward and cannot invent older data.
The 90-day range reads only 60-minute rollups (no fallback). Averages are
arithmetic and not weighted by sample count: 5m rows average their 1-minute
samples and 60m rows average their 5m rows. This equals averaging 1-minute
samples directly only when every 5m bucket is full; with gaps, each present 5m
bucket gets equal weight. Metrics are display-only.
