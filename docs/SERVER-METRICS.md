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
                      └─ 直接服务 90d
```

English: the agent heartbeat updates the current server health columns; the
scheduler copies them into `server_samples` every minute (7-day retention).
The metrics rollup job copies averaged 1-minute samples into 5-minute rows
(30-day retention) and 5-minute rows into 60-minute rows (90-day retention).
The admin endpoint reads the finest source that covers the requested range.

## 2. 表 `server_metric_rollups`（迁移 0080）/ Table `server_metric_rollups`

| 字段 / Column | 类型 / Type | 语义 / Meaning |
| --- | --- | --- |
| `server_id` | TEXT | `servers.id`，外键级联删除 / FK with `ON DELETE CASCADE` |
| `step_secs` | INTEGER | 桶宽：`300` = 5 分钟，`3600` = 60 分钟 / bucket width |
| `ts` | INTEGER | 桶起点（Unix 秒，按 `step_secs` 对齐）/ aligned bucket start |
| `samples` | INTEGER NOT NULL DEFAULT 0 | 桶内原始 1 分钟采样条数（迁移 0082）/ one-minute sample count (migration 0082) |
| `online_samples` | INTEGER NOT NULL DEFAULT 0 | 桶内 `online = 1` 的原始采样条数（迁移 0082）/ online one-minute sample count (migration 0082) |
| `cpu_percent` | REAL NULL | 桶内平均 CPU 使用率（0–100）/ mean CPU utilisation |
| `load1` | REAL NULL | 桶内平均 1 分钟负载 / mean load average |
| `mem_used` | REAL NULL | 桶内平均已用内存（字节）/ mean used memory (bytes) |
| `mem_total` | REAL NULL | 桶内平均总内存（字节）/ mean total memory (bytes) |
| `disk_used` | REAL NULL | 桶内平均已用磁盘（字节）/ mean used disk (bytes) |
| `disk_total` | REAL NULL | 桶内平均总磁盘（字节）/ mean total disk (bytes) |
| `rx_bps` | REAL NULL | 桶内平均接收速率（字节/秒）/ mean receive rate (B/s) |
| `tx_bps` | REAL NULL | 桶内平均发送速率（字节/秒）/ mean transmit rate (B/s) |
| `conn_count` | REAL NULL | 桶内平均 TCP ESTABLISHED 连接数 / mean established connections |
| `process_count` | REAL NULL | 桶内平均进程/线程调度实体数（`/proc/loadavg` 的 `running/total`）/ mean schedulable entities (processes + threads) |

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
check cheap.

## 2.1 公开页的可用率读数 / Public-page uptime reads

公开状态页的 7 天 / 24h 可用率、日桶、6 小时桶、24 个小时桶优先读 5 分钟
rollup，按 `SUM(online_samples) / NULLIF(SUM(samples), 0)` 加权；某台公开
服务器整窗没有可用 counts 时才回退 `server_samples`。详细契约（5 分钟边界
精度、`public_visible` 过滤、回填窗口、性能读数）见
[PUBLIC-STATUS.md](PUBLIC-STATUS.md#可用率数据源与-5-分钟-rollup--uptime-source-and-the-5-minute-rollup)。
60 分钟 rollup 的 counts 由 5 分钟行**累加**，不做平均，因此 60m 行也能给出
同口径可用率；当前公开页不读 60m counts。

English: the public page's 7-day / 24h uptime, daily, six-hour and hourly
buckets read the 5-minute rollup first and weight with
`SUM(online_samples) / NULLIF(SUM(samples), 0)`; only a public server with no
usable counts in the whole window falls back to `server_samples`. See
[PUBLIC-STATUS.md](PUBLIC-STATUS.md#可用率数据源与-5-分钟-rollup--uptime-source-and-the-5-minute-rollup)
for the contract (5-minute boundary precision, `public_visible` filtering,
backfill window and benchmark readings). The 60-minute counts are the **sum** of
the 5-minute counts (not an average), so that row also supports the same
weighted uptime; the public page currently reads only 5-minute counts.

## 3. Rollup 任务 / Rollup job

调度器每 **5 分钟**执行一轮，顺序固定：

1. 从 `server_samples` 聚合到 5 分钟行；
2. 从 5 分钟行聚合到 60 分钟行；
3. 清理：5 分钟行早于 30 天、60 分钟行早于 90 天的行。

聚合规则：

- 每个值取桶内 `AVG`；SQLite 的 `AVG` 自动跳过 NULL；
- `samples = COUNT(*)`、`online_samples = SUM(online)` 记录桶内**原始 1 分钟
  采样计数**；60 分钟行对 5 分钟行的 counts 取**和**，不是平均；
- `cpu_percent` / `conn_count` / `process_count` 只聚合 `online = 1` 的采样：
  离线行没有有效读数，升级前的存量残留值也不能混入均值；内存 / 硬盘 /
  负载 / 速率仍按原有 `COALESCE` 口径聚合；
- 一个桶里某列全是 NULL → 该列保持 NULL，**不写 0**；
- 一个桶完全没有源行 → 不写 rollup 行，查询时由 API 补 `null`；
- 写入使用 `ON CONFLICT(server_id, step_secs, ts) DO UPDATE`，重复执行幂等；
- 5m / 60m / 清理三步在同一个 `BEGIN IMMEDIATE` 事务里完成。并发调用会被
  SQLite 写锁串行化，后到的一轮看到前一轮的结果再覆盖，不会写出半轮数据或
  重复行；
- 每轮从「上次最大 `ts` 往前 2 个桶」开始重算：吸收迟到采样；进程停摆后
  `MAX(ts)` 自然退到停摆前，下一轮会从那里追平。首次运行从原始表 7 天保留期
  起点回填 5 分钟行，再从 5 分钟行回填 60 分钟行；
- 迁移 0082 之后，7 天窗口内如果还有 `samples = 0` 的旧行（升级前写入、没有
  counts），下一轮会从最早的那一行起重算 counts。原始表只保留 7 天，所以
  回填窗口是 **7 天**；更早的 5m / 60m 旧行失去 1 分钟源，counts 保持 0，
  按「无可用率数据」处理（公开页不读 7 天以前，管理端指标均值不受影响）。
  部分索引 `idx_server_metric_rollups_legacy_counts` 让「还有没有旧行」的检查
  在回填完成后保持 O(log n)。

English: the scheduler runs every **five minutes**: 1-minute → 5-minute →
60-minute, then prunes 5m rows older than 30 days and 60m rows older than
90 days. Every value is the bucket `AVG`; SQLite skips NULLs, an all-NULL column
stays NULL (never 0), and a bucket with no source rows produces no rollup row.
`samples = COUNT(*)` and `online_samples = SUM(online)` record raw one-minute
counts; the 60-minute row **sums** the 5-minute counts rather than averaging
them. CPU / connections / processes only aggregate `online = 1` samples; memory,
disk, load and rates keep their `COALESCE` semantics. Writes upsert on the
primary key, so repeated runs are idempotent. The three steps share one
`BEGIN IMMEDIATE` transaction; concurrent calls are serialized by SQLite's write
lock, so no half-round or duplicate rows are visible. Each round recomputes two
buckets before the previous maximum `ts` (catching late samples and resuming
after downtime); the first run backfills the raw 7-day retention into 5m rows and
then into 60m rows. After migration 0082, if any `samples = 0` legacy rows remain
inside the 7-day window, the next round recomputes counts from the earliest one.
Raw samples only live 7 days, so the backfill window is **7 days**; older 5m /
60m rows have lost their one-minute source and keep counts at 0 ("no uptime
data", harmless because the public page reads only the last 7 days and admin
metric averages are unaffected). A partial index on `samples = 0` keeps the
legacy check O(log n) once backfilled.

## 4. 保留期 / Retention

| 数据 / Data | 粒度 / Granularity | 保留 / Retention | 服务范围 / Served range |
| --- | --- | --- | --- |
| `server_samples` | 1 分钟 / 1 minute | 7 天 / 7 days | 1h、24h、7d |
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
| `public_server_metrics` | `false` | 总开关；关闭时整个 `metrics_24h` 为 `null`。 |
| `public_server_conn_process` | `false` | 仅在总开关打开时追加 `conn_count` / `process_count`；关闭时这两个键不返回。 |

口径与本管理端接口一致：桶内 `AVG`，NULL 保持 `null`，不写 0；
`cpu_percent` / `conn_count` / `process_count` 只聚合 `online = 1` 的采样，
离线桶保持 `null`，不会沿用掉线前的残值。公开响应只含
桶起点与数值，不含地址、token、进程名或进程列表；两个开关不进公开摘要，也
不出现在列表接口。字段与隐私边界详见
[PUBLIC-STATUS.md](PUBLIC-STATUS.md)。

English: the public detail endpoint may expose the same 24h window as
`metrics_24h` (300-second buckets, 288 points), but it is off by default and
does **not** read the rollup tables — it averages the raw one-minute
`server_samples` rows. `cpu_percent` / `conn_count` / `process_count` only
aggregate `online = 1` samples, so an offline bucket stays `null` instead of
reusing the last frame. `public_server_metrics` (default `false`) is the master
switch and makes the whole object `null` when off;
`public_server_conn_process` (default `false`) adds connection / process counts
only while the master switch is on, and omits both keys otherwise. Bucketing and
NULL semantics match this admin API (bucket average, `null` stays `null`, never
0). The public payload contains only bucket timestamps and values — no address,
token, process name or process list; neither switch appears in the public summary
or list endpoint. See [PUBLIC-STATUS.md](PUBLIC-STATUS.md) for field details.

## 6. NULL 语义 / NULL semantics

- 上游字段未知（旧 Agent、平台不支持、读取失败）在采样时就是 NULL；
- 离线采样（`online = 0`）的 CPU / 连接数 / 进程数**写 NULL**：`servers` 里
  保留的是掉线前最后一帧，抄进历史会形成假平线，并污染 rollup 与告警；
- rollup 的 `AVG` 跳过 NULL，不会把「未知」平均成 0；
- 整桶某列全 NULL → 该列在响应里是 `null`；
- 整桶没有采样 → 不产生 rollup 行，API 补 `null`；
- 前端对 `null` 显示 `—` / 断线，不能按 0 渲染。

English: unknown upstream values stay NULL; offline samples (`online = 0`) store
NULL for CPU / connections / process entities, because `servers` still holds the
last frame from before disconnection and copying it would create a fake flatline
and pollute rollups/alerts. `AVG` skips NULL instead of turning it into 0. An
all-NULL column in a bucket is `null` in the response; a bucket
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
