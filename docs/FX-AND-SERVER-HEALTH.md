# 自动汇率与服务器态势 / Automatic FX rates and server health

本文覆盖两条只读/后台能力：成本视图用的 **自动汇率**，以及管理员用的
**服务器态势聚合**。两条都不新增数据库迁移：汇率复用 `settings` 表，
态势聚合只读现有 `server_samples`。

This document covers two capabilities: the **automatic FX cache** used by the
cost view, and the admin **server-health aggregate**. Neither needs a migration:
FX lives in the existing `settings` table, and the health aggregate only reads
`server_samples`.

---

## 1. 自动汇率 / Automatic FX rates

### 缓存形状 / Cache shape

设置键 `fx_rates`（`settings` 表，key/value TEXT），值是 JSON：

```json
{
  "base": "CNY",
  "rates": { "USD": 7.2, "EUR": 7.8, "JPY": 0.048 },
  "fetched_at": 1763700000,
  "source": "open.er-api.com"
}
```

- `rates` 的语义是 **1 单位外币 = 多少 CNY**（已从上游反向报价换算）；
- `fetched_at` 是最近一次成功抓取/手动覆盖的 Unix 秒；过期判断只看它；
- `source` 是 `open.er-api.com` 或 `manual`（管理员覆盖不冒充上游）；
- 空串 / 缺失 = 从未抓到过。

English: the setting stores CNY-per-foreign-unit rates, the fetch/override
timestamp, and a source. Empty means "never fetched".

### 抓取与失败回退 / Fetch and fallback

- 上游：`https://open.er-api.com/v6/latest/CNY`，无需 API key；
  上游返回 `rates: {"USD": 0.139, ...}`（1 CNY = x 外币），缓存时换算成
  `1 / x`。
- 调度：启动后立即检查一轮；`fetched_at` 缺失或超过 24 小时才真正抓取；
  之后每 6 小时检查一次，超过 24 小时才抓。判定逻辑在
  `pierwave_domain::fx::is_due`（正好 24 小时不算「超过」）。
- 因此缓存/手动覆盖的实际存活时间是 **24–30 小时**（到期后最多再等一轮 6 小时
  的检查）。这是本轮明确选择的「更简单」方案：不改调度器、不引入按
  `fetched_at + 24h` 的精确定时器；宁可把边界写进文档，也不让一处 6 小时轮询
  里藏着一条没被说明的偏差。需要精确到秒的到期时间时应改成专用定时器，
  而不是把轮询周期继续调小（那只会缩小误差、仍不精确）。
- 安全：只允许 `https://`；curl 连接/整体超时均为 5 秒；响应体沿用全局
  16 MiB 上限。
- 校验：JSON 必须是 `result = "success"`、`base_code = "CNY"`；每个报价必须是
  有限数字且落在 `0.0001..=10000`，反算后的汇率也在同一范围；`USD/EUR/JPY`
  必须存在。**必需币种越界/非数字 → 整轮失败**；其它币种越界/非数字 → 丢弃
  （上游真实响应含 IRR 这类反算约 26 万的极端报价，整轮拒绝会让自动汇率永远
  失败）。
- 失败策略：网络、超时、非 2xx、坏 JSON、缺币种、越界任何一步失败都**只记
  warn、不写库**，旧缓存继续生效；启动不会因为抓取失败而失败。
- 未知币种：上游返回的其它币种照常保存；前端按「汇率表里没有就不计入」展示。
- **没有新增 HTTP 客户端依赖**：master 已有的版本检测/告警/WebDAV 都走系统
  `curl` 子进程，汇率沿用同一模式（`--proto =https`、超时、响应体上限），
  生产路径是真实请求，测试注入 fetcher，绝不联网。

English: the scheduler checks immediately at startup and every 6 hours, fetching
only when the cache is missing or older than 24 hours — so an entry actually
stays valid for **24–30 hours** (24 hours plus at most one 6-hour check). That
bounded window is deliberate: it is simpler than adding an exact
`fetched_at + 24h` timer, and documenting it beats hiding a known inaccuracy
inside the polling loop. Requests are https-only, time out after 5 seconds, and
reuse the global 16 MiB response cap. Any failure (network, timeout, non-2xx,
malformed JSON, missing required currency, out-of-range rate) logs a warning and
keeps the previous cache. No new HTTP client dependency is introduced: like the
existing release check, alerts and WebDAV, production shells out to `curl`;
tests inject a fetcher and never touch the network.

### 设置接口 / Settings API

`GET /api/v1/settings`（仅管理员）新增两个字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `fx_rates` | string | 上述 JSON 的**字符串**形式（与 `settings` 表 key/value TEXT 同形），前端 `JSON.parse` 使用；从未抓取为 `""` |
| `fx_rates_updated_at` | int | `fx_rates.fetched_at`，Unix 秒；从未抓取为 `0`；**只读** |

`PATCH /api/v1/settings` 接受 `fx_rates`：

- 值可以是 JSON 对象或 JSON 字符串；
- 用与自动抓取相同的形状/范围/必填币种校验；
- 服务端重写 `fetched_at = now`、`source = "manual"`，并因此更新
  `fx_rates_updated_at`；
- 非法值返回 400 `settings.fx_rates_invalid`（`params.reason` 是具体错误码），
  **不会覆盖旧缓存**；
- `fx_rates_updated_at` 不能作为 PATCH 键（400 `settings.unknown_key`）。

English: `GET /settings` exposes `fx_rates` as a JSON string plus read-only
`fx_rates_updated_at`. `PATCH` accepts an object or a JSON string with the same
validation, rewrites the timestamp/source to the manual override, and rejects
bad values with 400 without touching the old cache.

### 手动覆盖与自动抓取的先后 / Manual vs automatic

**手动覆盖后 24–30 小时内自动任务不会覆盖；超过 24 小时后的下一轮检查（最多
30 小时）自动任务重新接管。**

实现上手动覆盖和自动抓取共用 `AppState` 里的一把异步锁：自动抓取在持锁期间
完成「读缓存 → 判断过期 → 联网 → 写库」，手动覆盖在写库前拿同一把锁。因此
不存在「手动刚保存、一轮更早开始的抓取又把旧结果盖回去」。

**为什么不加 `fx_auto` 开关**：自动汇率只是成本视图的辅助数据，多一个开关
会让「为什么汇率不动了」变成第二种故障原因；当前语义（手动值 ≈ 一次成功
抓取，24–30 小时后恢复自动）只有一条规则，前端和排障都简单。手动覆盖适合短期
修正错误汇率或固定内部结算价，长期固定值应通过上游/代理解决。

English: a manual override wins for 24 hours and, because the fetcher polls every
6 hours, stays in effect for **24–30 hours**; after that the automatic fetcher
takes over again on its next round. Manual writes and automatic rounds share one
async lock, so an in-flight fetch can never clobber a just-saved override. There
is deliberately no `fx_auto` switch: a manual override behaves exactly like a
successful fetch, so there is only one rule to reason about.

### 错误码 / Error codes

`fx.not_https`、`fx.invalid_json`、`fx.invalid_shape`、`fx.missing_currency`、
`fx.invalid_currency`、`fx.invalid_rate`、`fx.rate_out_of_range`、`fx.timeout`、
`fx.network`、`fx.http`；设置接口对外统一映射为
`settings.fx_rates_invalid`。

---

## 2. 服务器态势 / Server health

### 接口 / Endpoint

`GET /api/v1/overview/server-health?hours=168&bucket=3600&server_ids=<uuid>,<uuid>`
（`require_admin`）。追加 `summary_only=1` 时只返回 24h 汇总（`servers: []`），
用于概览首屏的全量 KPI：

```json
{
  "generated_at": 1763700000,
  "hours": 168,
  "bucket": 3600,
  "summary": {
    "online_ratio_24h": 0.964,
    "abnormal_servers": 3,
    "worst_disk_ratio": 0.91,
    "servers_without_samples": 2
  },
  "servers": [{
    "id": "…",
    "name": "香港-01",
    "status": "online",
    "online": true,
    "online_ratio": 0.98,
    "buckets": [
      { "ts": 1795161600, "online": true, "online_ratio": 0.5833, "samples": 12,
        "load1": 0.42, "mem_ratio": 0.42, "disk_ratio": 0.53 },
      null
    ]
  }],
  "scope": {
    "server_ids": ["…"],
    "servers_matched": 1,
    "filtered": true
  },
  "warnings": { "unknown_ids": [] }
}
```

### 参数 / Parameters

| 参数 | 默认 | 约束 |
|---|---|---|
| `hours` | `24` | 1..=168（采样只保留 7 天） |
| `bucket` | `3600` | `300..=86400`，且必须是 300 的倍数、能整除 `hours*3600` |
| `server_ids` | 全部 | 逗号分隔或重复参数；UUID；GET 去重后最多 128 个，POST JSON body 去重后最多 500 个 |
| `summary_only` | `0` | `1` / `true`：只跑 24h 汇总、不跑 buckets；`0` / `false`：默认全量桶 |

`server_ids` 与 `/api/v1/overview` **完全同语义**：

- 不传 = 全部服务器；`?server_ids=`（空数组）= 筛选后没有任何服务器，返回
  空结果（`servers: []`、`summary` 四个字段全 `null`/`0`，其中
  `servers_without_samples` 为 0），不会回落到全站；
- 未知 id（格式合法、库里不存在）忽略并进 `warnings.unknown_ids`；全部未知时
  同样是空结果；
- 非法 UUID → 400 `query.server_ids_invalid`；GET 查询串（legacy 或
  `server_ids_b64u`）去重后超过 **128** 个 → 400
  `query.server_ids_too_many_get`（`params.limit` / `params.actual`，双语提示
  改用 POST）；POST JSON body 去重后超过 **500** 个 → 400
  `query.server_ids_too_many`（`params.max` / `params.count`）。两者都按去重后
  的 id 数判断：同一个 id 写 501 次仍只是一个筛选条件。128 个 UUID 的 GET
  约 4.8 KB，nginx 默认 8 KB 请求行足够，更大列表走 POST（见
  [OVERVIEW-SERVER-FILTER.md](OVERVIEW-SERVER-FILTER.md) §1）；
- `scope.server_ids` 是命中的 id（已排序去重），`scope.servers_matched` 是台数，
  `scope.filtered` 表示请求是否带了参数（空数组也算 `true`）。

非法参数统一 400：`query.server_health_hours_invalid` /
`query.server_health_bucket_invalid` / `query.server_health_summary_only_invalid`。
非管理员 403，未登录 401。

### `summary_only=1`：全量 KPI 与按页取桶 / summary KPI and paged buckets

概览的「资源状态」首屏改成两个请求：

1. `summary_only=1` + **全部**筛选 id → 只要 24h 汇总。响应形状不变，但
   `servers` 恒为 `[]`（不是省略：调用方据此识别汇总响应），
   `summary` / `scope` / `warnings` 仍按**全部**筛选 id 计算；
2. 普通请求 + **当前页** id（25 台/页，「加载更多」累计）→ 热力图 / 当前资源。

```json
// GET /api/v1/overview/server-health?hours=168&bucket=3600&summary_only=1
{
  "generated_at": 1763700000,
  "hours": 168,
  "bucket": 3600,
  "summary": { "online_ratio_24h": 0.964, "abnormal_servers": 3, "worst_disk_ratio": 0.91, "servers_without_samples": 2 },
  "servers": [],
  "scope": { "server_ids": [], "servers_matched": 0, "filtered": false },
  "warnings": { "unknown_ids": [] }
}
```

- 只跑 `health_summary_filtered`（24h 汇总）与一次服务器列表查询（异常「服务
  异常」并集与无采样台数都用它）：不跑桶查询、不跑最近采样查询；`servers`
  是空数组而不是省略，保证响应结构稳定；
- 默认（不带参数）行为除新增 `summary.servers_without_samples` 外保持不变；
  `summary_only=0` / `false` 与默认等价；显式空串或其它值 400；
- 缓存 key 增加 `summary_only`（见下），否则「只要汇总」会命中带全量桶的
  旧响应；
- **前端降级**：旧主控忽略该参数、照常返回非空 `servers`；前端把这份响应
  当作旧版全量快照，回退到「一次取全量、本地切片」的旧路径，KPI / 热力图 /
  异常列表行为不变（payload 仍是全量，这是旧主控的固有代价）。

> 24h 汇总契约是 `online_ratio_24h` / `abnormal_servers` / `worst_disk_ratio` /
> `servers_without_samples`。旧版前端从 buckets 派生的 7 天可用率、异常拆分、
> 最大磁盘服务器名在 summary-only 响应里没有来源，UI 改用不依赖明细的文案；
> KPI 提示里的采样台数直接用 `servers_without_samples` 算。旧主控的 `summary`
> 没有该字段，降级路径仍按 buckets 精确计算并显示原来的完整提示。这是「只跑
> 24h 汇总」的边界，不是数据缺失。

English: the overview “server status” first screen issues two requests — a
`summary_only=1` call with **all** filtered ids for the full-scope 24 h summary
(`servers` is always `[]`, never omitted), and a normal call with the **current
page** of ids (25 per page, cumulative on “load more”) for the heatmap and
current-resources chart. The default response is unchanged apart from the added
`summary.servers_without_samples`; `summary_only=0` / `false` equals the
default, other values are 400. The cache
key includes the flag. When an old master ignores the parameter and returns a
non-empty `servers` array, the client treats it as the legacy full snapshot and
falls back to client-side slicing (full payload, as before). The 24 h summary
contract carries no 7-day ratio / anomaly split / max-disk server name (those
were derived from buckets), so the new UI uses breakdown-free copy for those
hints. The 24 h summary contract is `online_ratio_24h` / `abnormal_servers` /
`worst_disk_ratio` / `servers_without_samples`; an old master without
`servers_without_samples` falls back to deriving the no-sample count from
buckets.

### 聚合口径 / Semantics

- `buckets` 长度固定 = `hours * 3600 / bucket`；最后一个桶是**当前桶**（可能只过了
  一部分），没有采样的桶是 `null`（不是 0）。
- 桶内在线判定：`AVG(online) >= 0.5`，即**多数采样在线**；1 分钟粒度下平局
  只可能出现在偶数个采样时，平局算在线（与「离线时段进入可用率分母」的直觉
  一致）。实现用 `online_samples * 2 >= samples`，避免浮点比较。
- 每个桶同时下发 **`online_ratio`**（`online_samples / samples`，0..1）与
  **`samples`**：`online` 只是多数判定，不能当比例用（7/12 在线会显示成
  `online = true`，但真实在线率是 0.5833）。前端要算筛选后的加权 24h 在线率时：
  `Σ(online_ratio * samples) / Σ samples`（跳过 `null` 桶）。
- `load1`、`mem_ratio`、`disk_ratio` 取桶内平均；`mem_total` / `disk_total` 为 0
  的旧采样不参与对应平均，因此可能是 `null` 而不是 0。
- 每台服务器带**当前状态** `status`（`online` / `offline`，直接读 `servers.status`）
  与等价的布尔字段 `online`，前端不必从历史桶推断。
- 每台服务器还带 `current`：最近一条**原始 1 分钟采样**（不是最后一个小时桶
  的平均值），字段 `{ load1, mem_used, mem_total, disk_used, disk_total,
  latency_ms, sampled_at, online }`；最近 24h 没有采样时 `current = null`。
  `sampled_at` 是该采样真实时间戳，`online` 是采样时刻状态。前端只把
  `sampled_at` 在 5 分钟内且在线采样当“当前值”；过期 / 离线采样不再回落到最后
  一个桶的均值，采样徽章显示真实采样时间并标注「采样已过期」。旧主控没有
  `sampled_at` 时保留旧的回落逻辑（兼容）。
- `servers[]` 顺序固定为 `created_at DESC, id ASC`：`/api/v1/servers` 列表查询
  也使用同一第二排序键，前端按该顺序切页，不会因为同秒 `created_at` 的顺序
  漂移而重复 / 漏行。
- `online_ratio`（每台服务器）是请求窗口内 `SUM(online) / COUNT(*)`，按采样数
  加权；窗口内没有采样时为 `null`。
- **`summary` 按筛选后的集合重算**：`online_ratio_24h` 按筛选集合的样本加权，
  `abnormal_servers` 只数筛选集合，`worst_disk_ratio` 只取筛选集合的最坏值，
  `servers_without_samples` 数筛选集合里最近 24h 没有任何采样的服务器。
  未筛选时才等于全站；空数组时 `online_ratio_24h` / `worst_disk_ratio` 为
  `null`、`abnormal_servers` / `servers_without_samples` 为 0。
- `summary.online_ratio_24h` 独立于 `hours`：总是按最近 24 小时、按采样数加权；
  没有采样时为 `null`。
- `summary.worst_disk_ratio` = 最近 24 小时单次采样的最大磁盘占用比；没有有效
  分母时为 `null`。
- `summary.abnormal_servers`：最近 24 小时可用率 `< 90%`，或最坏磁盘 `>= 90%`
  的服务器数；窗口内完全没有采样的服务器不计（新机器不应先被标异常）。
- `summary.servers_without_samples`：筛选后的服务器集合里，最近 24 小时没有
  任何采样（没有汇总行或 `samples == 0`）的服务器台数；离线但 24h 内仍有采样
  的服务器不算无采样；空库 / 空筛选为 0；普通与 `summary_only` 两条路径一致。
  它与「采样覆盖」KPI 的分母相同，分母是筛选后仍在库里的服务器。
- **首次上线窗口 / Onboarding window**：建服后首次 `online = 1` 之前、且建服
  1 小时内的离线采样属于安装 / 纳管窗口，不计入可用率、中断与异常窗口；
  从未上线的服务器保持原口径（离线采样仍全部计入）。建服时间落在查询窗口内的
  服务器统一回退原始表，24h / 7d / `summary` / per-server / 公开桶同源，
  不会出现 7d > 24h 或同一响应两套可用率；上线后的真实离线仍然计数。
- `generated_at` 是本次聚合时间（缓存命中时是缓存生成时间）。

English: fixed-length buckets (current partial bucket last), `null` for no data,
majority-online (ties online), averaged load/memory/disk, sample-weighted
per-server and 24 h uptime, worst single-sample disk in 24 h, and abnormal =
24 h uptime < 90% or worst disk >= 90%. Every bucket also carries
`online_ratio` and `samples`, so the frontend can recompute a genuinely
sample-weighted uptime over the selected buckets; `online` remains only the
majority verdict for older clients. Each server carries its real current
`status` (and an equivalent `online` boolean) plus a `current` object holding the
latest raw one-minute sample (not the last hourly bucket average):
`{ load1, mem_used, mem_total, disk_used, disk_total, latency_ms, sampled_at,
online }`, or `null` when there is no sample in the last 24 h. `sampled_at` is the
real sample timestamp and `online` is the state at sampling time. The frontend
only treats a sample as current when it is online and `sampled_at` is within five
minutes; stale or offline samples no longer fall back to the last bucket's
average, and the badge shows the real sample time plus a "sample is stale" marker.
Old masters without `sampled_at` keep the legacy fallback. `servers[]` order is
fixed to `created_at DESC, id ASC` (the `/api/v1/servers` list uses the same
tiebreaker), so paging by that order cannot duplicate or miss rows when
`created_at` ties. `server_ids` follows the exact
overview semantics (absent = all, empty = empty result, unknown ids reported in
`warnings.unknown_ids`, invalid UUID = 400, at most 200 ids after dedupe), and
`summary` is recomputed over the selected set. `summary.servers_without_samples`
is the number of servers in the filtered set with no 24 h sample row (or
`samples == 0`); a server that is offline but still sampled within 24 h does not
count, empty databases / empty filters yield 0, and the regular and
`summary_only` paths agree.

**Onboarding window.** Offline samples after server creation but before the
first `online = 1` sample (within the first hour after creation) belong to the
installation / enrollment window and are excluded from uptime, outage and
anomaly windows; servers that were never online keep the original semantics.
Servers created inside the queried window always fall back to the raw table, so
24 h / 7 d / `summary` / per-server / public buckets use the same effective
samples — no 7 d > 24 h inversion and no two uptime values in one response.
Real outages after the first online sample are still counted.

### 查询与索引 / Queries and index

两条查询都是**跨服务器一次 `GROUP BY`**，服务器数增加时查询次数不变。带筛选时
在 `WHERE` 里追加 `AND server_id IN (...)`（`QueryBuilder` 绑定，不拼字符串）；
空数组在进入 SQL 前直接返回空结果（`IN ()` 不是合法 SQL）：

```sql
-- 24h 汇总（每台服务器一行；筛选时追加 AND server_id IN (...))
SELECT server_id, COUNT(*) AS samples, SUM(online) AS online_samples,
       MAX(CASE WHEN disk_total > 0
                THEN CAST(disk_used AS REAL) / disk_total END) AS worst_disk_ratio
FROM server_samples
WHERE ts >= ? AND ts <= ?
GROUP BY server_id;

-- 请求窗口的桶（只返回有采样的 (server, bucket)）
SELECT server_id, (ts / ?) * ? AS ts, COUNT(*) AS samples,
       SUM(online) AS online_samples, AVG(load1),
       AVG(CASE WHEN mem_total > 0
                THEN CAST(mem_used AS REAL) / mem_total END),
       AVG(CASE WHEN disk_total > 0
                THEN CAST(disk_used AS REAL) / disk_total END)
FROM server_samples
WHERE ts >= ? AND ts < ?
GROUP BY server_id, (ts / ?) * ?;
```

`EXPLAIN QUERY PLAN`（迁移 0018 的索引）：

```
-- 未筛选：时间窗口
|--SEARCH server_samples USING INDEX idx_server_samples_ts (ts>? AND ts<?)
`--USE TEMP B-TREE FOR GROUP BY

-- 带 server_ids：按 (server_id, ts) 主键逐个前缀查找
`--SEARCH server_samples USING INDEX sqlite_autoindex_server_samples_1 (server_id=? AND ts>? AND ts<?)
```

未筛选时时间窗口走 `idx_server_samples_ts`，`GROUP BY` 用临时 B 树聚合；带
筛选时走主键 `(server_id, ts)` 的前缀查找（`IN (...)` 每个 id 一次区间），
两种都是索引查询，不会按服务器循环，也不会全表扫描。服务器列表只查一次再按
筛选集合过滤，没有 N+1；`servers_without_samples` 复用同一份 24h 汇总行与
服务器列表在内存里算，不新增查询。域层测试 `health_queries_use_the_timestamp_index`
同时锁定未筛选与筛选两种计划，
`health_queries_filter_by_server_ids_and_empty_filter_is_empty` 覆盖筛选与空集。

### 缓存 / Cache

结果缓存 **30 秒**，key = `(hours, bucket, summary_only, 规范化后的请求 server_ids)`：
`None`（不筛选）与 `Some(vec![])`（筛选到空集）是不同 key；id 已排序去重，
参数顺序/重复写法命中同一条。未知 id 也进 key —— `scope` 与
`warnings.unknown_ids` 跟 body 一起缓存，只按命中 id 做 key 会让
「已知 A + 未知 B」复用「只有 A」的响应、吞掉 B 的警告。

`summary_only` 进 key：「只要汇总」与「全量桶」是两份完全不同的 body，
共用一个 key 会让 KPI 拿到 buckets、或热力图拿到空 `servers`。

理由：采样本身 1 分钟才写一行，30 秒不会让页面明显滞后，却能把多个管理员
同时刷新时的 7 天窗口聚合压成一次。缓存是 TTL 语义、不做写穿透；
`generated_at` 与 body 一起缓存，保证同一份数据的时间戳一致。条目上限 64，
超过时先清过期、再淘汰最早写入（30 秒 TTL 下不值得引入 LRU）。恢复备份会
显式 `clear()`（与概览缓存一致）。响应头 `X-Server-Health-Cache: hit|miss`
便于排障。

English: a 30-second TTL cache keyed by `(hours, bucket, normalized request
server_ids)`, where `None` (unfiltered) and `Some(vec![])` (filtered to nothing)
are distinct. Unknown ids are part of the key because `scope` / `warnings` are
cached with the body. The map is capped at 64 entries, evicting expired entries
first and then the oldest one; restoring a backup clears it explicitly.
Samples arrive every minute, so 30 seconds hides no meaningful change while
collapsing concurrent admin refreshes into one window aggregation.

### 未做项 / Out of scope

- 不做多路径/多链路的服务器态势合并（当前按单台服务器聚合）；
- 不做跨服务器的同小时总负载曲线（本接口只给每台服务器的桶）；
- 不新增采样表或迁移；7 天保留期由现有采样任务维护；
- 只能按具体服务器 id 筛（与概览一致），不支持按分组 / 国家 / 在线状态筛；
- `summary_only` 只返回 24h 汇总，不额外跑 7 天窗口查询；7 天可用率 / 异常拆分
  / 最大磁盘服务器名因此不在 summary-only 响应里；
- 不改 `crates/proto`、`crates/agent`，没有新增迁移。

English: no multi-path/multi-chain merge, no cross-server aggregate load curve,
no new sampling table or migration, and no `proto` / `agent` changes.
`summary_only` runs the 24 h summary only (no 7-day window query), so the 7-day
ratio, anomaly breakdown and max-disk server name are absent from that
response.
