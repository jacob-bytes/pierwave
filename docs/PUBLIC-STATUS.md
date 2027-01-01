# 公开状态页接口 / Public status API

公开探针页有**三个**无需登录的只读 HTTP 接口，外加一个无需登录的实时速率
WebSocket：

| 接口 | 作用 | 缓存 / 频率 |
|---|---|---|
| `GET /api/v1/public/status` | 列表 + 全站迷你图 + 分组 + 汇总 | 30 秒（进程内，单飞重建） |
| `GET /api/v1/public/status/{id}` | 单台服务器的完整行 + 24h 逐小时趋势 + 可选 24h 资源趋势 | `server` / `series_24h` 与列表共用 30 秒快照；`metrics_24h` 每次现算 |
| `GET /api/v1/public/status/{id}/metrics?range=1h\|6h\|24h\|7d\|30d` | 单台服务器的资源趋势（1h / 6h / 24h / 7d / 30d） | 每次现算，不参与快照缓存 |
| `GET /api/v1/public/ws`（WebSocket Upgrade） | 每秒推送速率变化；**只更新速率，不改变服务器列表** | 每秒聚合一次；见下文「实时速率 WebSocket」 |

三个 HTTP 接口与 WS 的 Upgrade 都**按 IP 限流**（默认每分钟 60 次，超限 `429` +
`Retry-After`），见下文「限流与单飞」/ The three HTTP endpoints and the
WebSocket Upgrade are rate-limited per client IP (60 requests per minute by
default, `429` + `Retry-After` when exceeded); see "Rate limiting and
single-flight" below. The long-lived socket itself is not counted per second; it
has its own concurrency caps (128 global / 8 per IP), idle timeout and write
timeout.

本文描述这三个接口、`series`（三张迷你图的历史序列）、每台服务器上的详情字段
（`outage_minutes_24h` / `first_seen_at` / `inbound_count` / `buckets_7d` /
`buckets_7d_6h` / `series_24h` / `metrics_24h`）、新的 `metrics` 范围接口、
gzip 压缩与缓存语义；服务器其余白名单字段见 [PLAN.md](PLAN.md) 的 P10，
速率的实时口径见 [TELEMETRY.md](TELEMETRY.md)。

所有新增字段都是**纯增量**：旧客户端忽略即可，旧后端不返回时前端按「无数据」
处理。除费用成对修复（迁移 `0065`）、CPU 使用率列（迁移 `0078`）、公开
可用率读取的 rollup counts（迁移 `0082`）、24h 趋势读取的在线速率 / 延迟列
（迁移 `0083`）以及公开 7d / 30d 趋势读取的在线负载列（迁移 `0085`）外都不
需要迁移——其余字段是对已有列（`server_samples` / `servers` / `nodes`）的只读
聚合。

English: the public probe page has **three** unauthenticated, read-only HTTP
endpoints: the list (`GET /api/v1/public/status`), a per-server detail
(`GET /api/v1/public/status/{id}`) and a per-server resource trend
(`GET /api/v1/public/status/{id}/metrics?range=...`). This document covers all
three, the global `series` (mini charts), the per-server detail fields, gzip
compression and the 30-second cache. Every field is purely additive: old clients
can ignore it, and apart from the billing-pair repair (migration `0065`), the CPU
utilisation column (migration `0078`), the rollup counts used by the public
uptime read path (migration `0082`), the online rate/latency columns used by the
24-hour trend (migration `0083`) and the online load column used by the 7d / 30d
trend (migration `0085`), these fields need no migration because they are
read-only aggregations over existing columns (`server_samples` / `servers` /
`nodes`).

## 列表与详情：为什么拆 / Why the payload is split

1000 台服务器时，每台 24 个小时桶 + 24 点 `series_24h` 会让列表响应接近 3 MB。
趋势只有「点开某台服务器」时才需要，列表页不渲染它，因此：

- **列表**只保留列表页真正用到的字段，**不再返回** `series_24h`；
- **详情**返回 `{ server, series_24h }`：`server` 与列表行**完全同形**，趋势
  单独放在顶层，客户端可以复用同一套行解析逻辑。

```jsonc
// GET /api/v1/public/status
{ "panel_name": "...", "generated_at": 1763703499, "billing_hidden": false,
  "summary": { /* ... */ },
  "servers": [ { "id": "...", "name": "香港-01", /* ... 列表行，无 series_24h ... */ } ],
  "groups": [ /* ... */ ],
  "series": { /* 全站 60 分钟迷你图 ... */ } }

// GET /api/v1/public/status/{id}
{ "server": { /* 与列表行完全同形的字段 */ },
  "series_24h": {
    "window_secs": 86400, "step_secs": 3600,
    "t": [ /* 24 个整点桶起点，升序 */ ],
    "rate_rx_bps": [ /* 24 项，number|null */ ],
    "rate_tx_bps": [ /* 24 项，number|null */ ],
    "latency_ms": [ /* 24 项，integer|null */ ]
  },
  "metrics_24h": null   // 默认关闭；打开后是 288 个 5 分钟桶的对象，见下文
}
```

### 404 / 403 语义 / 404 and 403 semantics

| 情况 | 状态 | `code` | `params` |
|---|---|---|---|
| 页面被关闭（`public_status_enabled = "0"`） | `404` | `public_status.disabled` | 无 |
| 未知 id | `404` | `public_status.not_found` | `{ "id": "<请求里的 id>" }` |
| 服务器存在但被白名单隐藏 | `404` | `public_status.not_found` | `{ "id": "<请求里的 id>" }` |
| `GET .../metrics` 且资源趋势总开关关闭 | `403` | `metrics_hidden` | 无 |

「被隐藏」与「不存在」必须返回**完全一样**的响应：否则读者可以用详情接口
或趋势接口枚举出被隐藏服务器的 id，白名单就形同虚设。页面关闭的判断在 id
查找之前，所以关闭后任何 id（包括不存在的）都是 `public_status.disabled`。
趋势接口先确认服务器可见，再检查 `public_server_metrics`：隐藏服务器即使
开关关闭也只会得到 404，不会因为 403 暴露它存在。

详情与趋势接口都不会额外暴露服务器地址、token、用户名、套餐或证书：
`server` 就是列表行的白名单字段，`series_24h` / 趋势数组只有这台服务器自己
的聚合数值。

English: a hidden server and an unknown id must return the **same** 404, so
neither the detail nor the trend endpoint can be used to enumerate whitelisted
servers. The page switch is checked before the id lookup, so any id gets
`public_status.disabled` while the page is off. The trend endpoint checks
visibility first and the `public_server_metrics` switch second: a hidden server
never gets a 403 that would reveal its existence.

## 实时速率 WebSocket / Real-time rate WebSocket

`GET /api/v1/public/ws` 是无鉴权的 WebSocket Upgrade 端点。**HTTP 列表仍是权威
服务器清单**：客户端应继续用 `GET /api/v1/public/status` 渲染服务器行，只用 WS
更新已有行上的 `net_rx_bps` / `net_tx_bps`。WS 不返回地址、token、隐藏服务器 id
或任何私有字段。

```jsonc
// 连接后立即发送的首帧：当前所有已有速率的服务器（没有数据的行不出现）
{ "type": "rates", "at": 1763000000,
  "servers": [ { "id": "6f1c...", "rx_bps": 123456.0, "tx_bps": 6789.0 } ] }

// 之后每 1 秒只在有变化时发送；servers 是本次变化的子集，不是全量
{ "type": "rates", "at": 1763000001,
  "servers": [ { "id": "6f1c...", "rx_bps": 130000.0, "tx_bps": 7000.0 } ] }

// 服务器下线 / 被隐藏 / 超过 5 秒没有新帧：从客户端列表移除
{ "type": "removed", "ids": [ "6f1c..." ] }
```

- **数据来源**：协议 33 起 Agent 在原有 WS 连接上每 1 秒发一帧 `net_sample`
  （`at` / `rx_bytes` / `tx_bytes`，与 15 秒心跳同源，均来自 `/proc/net/dev`
  的非 `lo` 网卡累计计数）。主控在内存里差分，**不写数据库**；15 秒心跳仍照旧
  落库，HTTP 快照继续使用落库的心跳数据。
- **速率算法**：`rx_bps = (rx_bytes - last.rx_bytes) / (at - last.at)`，发送方向
  同理。时间差必须在 `0.2s..=5s` 内；计数器回退（内核 / 网卡重置）或时间差
  越界 → 丢弃本次并重置基线；第一帧只建立基线，不产生速率。算出的单向速率
  超过 `MAX_PLAUSIBLE_NET_BPS`（1 Tbps）也按脏数据丢弃，不推假尖峰。超过
  5 秒没有新帧 → 从实时结果移除并发送 `removed`（HTTP 仍会显示离线 / 旧值
  语义）。因此 WS 里不存在的服务器不等于不存在，只是「没有实时速率」。
- **过滤**：只广播 `public_visible = 1 AND status = 'online'` 的服务器；整页开关
  `public_status_enabled = "0"` 时集合为空。可见集合缓存 **5 秒**（避免每秒
  查库），普通在线状态变化最迟 5 秒生效；管理端的单台 `public_visible` PATCH、
  白名单整体替换与 `public_status_enabled` 开关都会调用统一的
  `invalidate_public_visibility()`，同时让 HTTP 快照与 WS 可见集合失效，下一次
  tick 立即发 `removed`，不等 5 秒 TTL。
- **无变化不发**：速率与上一帧完全相同时不推消息，空闲时不会每秒刷一帧。
- **连接上限**：全局默认 **128** 条并发连接，**单客户端 IP 默认 8 条**（回环
  地址不豁免）。两级上限都在 Upgrade 阶段拒绝，返回 `503`：全局
  `public_ws.too_many_connections`（`params.max`），单 IP
  `public_ws.too_many_connections_per_ip`（`params.max`）。
- **超时与背压**：每 30 秒发一次 ping；**60 秒**内没有收到任何客户端帧
  （正常客户端至少会回 pong）就关闭。每次 `send` 最多等 **5 秒**：慢客户端
  不读导致 TCP 缓冲填满时断开并释放 permit。每个连接独立消费 `broadcast`
  缓冲，读不及时只会得到 `Lagged` 并跳过旧帧，不会阻塞后台聚合或其它连接。
- **只读与大帧**：客户端单条消息 / 单个帧上限 **4 KiB**；任何数据帧
  （`Text` / `Binary`）都会按策略关闭（1008），大帧由底层直接判定超限，
  不会无限读取或让上行流量长期占用名额；`ping` / `pong` / `close` 控制帧正常。
- **公开路径与限流**：`/api/v1/public/ws` 在公开路径清单里，**不受 IP 认证
  失败锁定影响**；Upgrade 请求计入公开读取限流（与状态页共用每 IP 每分钟
  60 次的额度），长连接本身不按秒计数。这里用的是公开读取限流，**不是登录
  失败限流**。
- **旧 Agent 兼容**：协议 < 33 的 Agent 不发每秒帧，主控不会为它产生 WS 速率；
  它仍按原方式每 15 秒心跳上报累计计数，HTTP 快照里的速率（由心跳计算）继续
  可用。新 Agent 对旧主控只多一个旧主控会忽略的 `net_sample` 消息。

English: `GET /api/v1/public/ws` is an unauthenticated WebSocket upgrade. The
HTTP list stays authoritative — keep rendering rows from
`GET /api/v1/public/status` and use the socket only to refresh
`net_rx_bps` / `net_tx_bps` on existing rows. It never exposes addresses,
tokens, hidden server ids or other private fields. The first frame is a full
snapshot of servers that already have a rate; subsequent frames are sent once
per second **only when something changed**, and `removed` tells the client to
drop ids that went offline, were hidden, or stopped sending frames for more than
5 seconds. Rates are computed in memory from the protocol-33 `net_sample` frame
(one per second, same `/proc/net/dev` counters as the 15-second heartbeat) and
**never written to the database**; heartbeats still persist and HTTP keeps using
them. The delta is accepted only when `0.2s <= elapsed <= 5s`; a counter moving
backwards (kernel / NIC reset) or an out-of-window gap discards the delta and
rebases, the first frame only establishes a baseline, and a delta above
`MAX_PLAUSIBLE_NET_BPS` (1 Tbps) is discarded as dirty data instead of being
broadcast as a fake spike. Only `public_visible = 1 AND status = 'online'`
servers are broadcast (empty while the whole public page is off); the visible set
is cached for **5 seconds**, so ordinary online/offline changes apply within
5 seconds. A single-server `public_visible` PATCH, an allow-list replacement, or
the `public_status_enabled` switch all call the same
`invalidate_public_visibility()` helper, which invalidates the HTTP snapshot and
the WS visible set together, so the next tick emits `removed` without waiting
for the TTL. Unchanged rates emit nothing. At most **128** concurrent
connections are accepted globally and **8 per client IP** (loopback is not
exempt); both limits reject during the Upgrade with `503`
`public_ws.too_many_connections` / `public_ws.too_many_connections_per_ip`
(`params.max`). A ping is sent every 30 seconds; a connection with no client
frame for **60 seconds** (a healthy client answers pings with pong) is closed,
and every `send` waits at most **5 seconds**, so a client that stops reading is
disconnected and its permit released. Each connection consumes an independent
broadcast receiver: a slow client gets `Lagged` and skips old frames without
blocking the aggregator or other clients. Client messages are capped at
**4 KiB**; any data frame (`Text` / `Binary`) is rejected with policy close
(1008), and oversized frames are rejected by the transport, so an upload stream
can never keep a slot busy. The endpoint is on the public-path list, so the IP
auth-failure lock never blocks it; an Upgrade counts once against the shared
public-read budget (60/minute per IP by default) while the long-lived socket is
not counted per second — this is the public-read limiter, **not** the login
failure limiter. Agents older than protocol 33 simply produce no WebSocket
rates; their 15-second heartbeat path and the HTTP snapshot keep working, and an
old master ignores the extra `net_sample` message.

### 1000 台 × 128 连接压测 / 1000-server × 128-connection benchmark

`crates/master/src/routes/public_ws.rs` 里的
`public_ws_load_bench_1000_servers_128_clients` 是可手动复跑的端到端压测，
默认 `#[ignore]`（不进 `make check`）。它用现有测试 helper 起公开 WS router：

- 造 **1000 台** `public_visible = 1` 且 `status = 'online'` 的服务器，注入
  每台的速率；
- 用 **16 个不同 `X-Forwarded-For` × 8 条** 建立 **128 条真实
  tokio-tungstenite WebSocket**，正好打满生产全局上限，并逐条确认首帧含
  1000 台；
- 连续推 5 帧速率**全部变化**的 rates，记录每帧序列化 payload、每客户端
  接收耗时 P50/P95/max、广播完成耗时与 `128 × payload / 1s` 理论出站带宽；
- 128 条里留 1 条**不读后续帧**的慢客户端，断言另外 127 条照常收齐 5 帧；
  最后用一帧超大 payload 卡住慢客户端，再注入 200 条小事件，验证
  `Lagged` 跳过旧帧且广播注入不被慢客户端阻塞（广播容量 64）。

复跑（debug 构建，本机回环；注意 `pierwave-master` 只有 bin target，不用
`--lib`）：

```bash
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master \
  public_ws_load_bench -- --ignored --nocapture
```

2026-12-10 本机（macOS / debug / 4 worker threads）连跑三次实测。前两次
机器较空，第三次与其它 cargo 任务并行（共享开发机 CPU 争用）；毫秒数按
「前两次 / 有负载的第三次」列出：

| 指标 | 读数 |
|---|---:|
| 单帧序列化 payload（1000 台，全部变化） | **83,044 B ≈ 81.1 KiB/帧**（断言 < 200 KiB） |
| 第 1 帧广播完成（127 条快客户端全部收到） | **120.4 / 88.1 ms**；有负载 **300.6 ms** |
| 第 1 帧每客户端接收耗时 | **P50 110.7 / P95 119.8 / max 120.4 ms**；复跑 P50 80.6 / P95 87.5 / max 88.1 ms；有负载 P50 273.7 / P95 293.6 / max 300.6 ms |
| 第 2–5 帧广播完成 | 96.7 / 88.6 / 84.9 / 80.8 ms；复跑 82.5 / 81.0 / 82.5 / 82.1 ms；有负载 279–428 ms |
| 每秒理论出站带宽（128 × 83,044 B / 1 s） | **10.14 MiB/s ≈ 85.0 Mbit/s** |
| 5 帧实测总出站 | 50.69 MiB / 474.4 ms ⇒ **106.8 MiB/s ≈ 896 Mbit/s**；复跑 420.0 ms ⇒ 120.7 MiB/s；有负载 1.77 s ⇒ 28.6 MiB/s |
| 慢客户端 / Lagged | 200 条小事件注入 **42–71 µs**；慢客户端读回 70 帧，其中 64 条小事件（跳过了积压旧帧），127 条快客户端全程不受影响 |

读数的边界：这是 debug 构建 + 单机回环，延迟主要花在每条连接各自
`serde_json` 序列化与 socket 写上（debug 下明显偏大），不是网络 RTT；
「1000 台全部变化」是每秒广播的最坏情况，稳态通常只发变化的子集。共享
开发机上与其它编译 / 测试并行时，毫秒数会成倍上升（见第三次），因此文档只
把 **payload、带宽与「慢客户端不阻塞」**当稳定读数。上限断言
`< 200 KiB/帧` 与「慢客户端不阻塞」是回归红线；绝对毫秒数随机器 / 构建 /
负载变化。


English: `public_ws_load_bench_1000_servers_128_clients` is a manual,
`#[ignore]`-by-default end-to-end benchmark in
`crates/master/src/routes/public_ws.rs`. It seeds **1000** public online
servers with rates, opens **128 real tokio-tungstenite WebSockets** (16
distinct `X-Forwarded-For` addresses × 8, saturating the production global
cap), verifies every client's first snapshot contains all 1000 servers, then
pushes 5 full-change rate frames and records payload size, per-client
P50/P95/max receive latency, broadcast completion time and the theoretical
`128 × payload / 1s` outbound rate. One of the 128 clients deliberately stops
reading: the other 127 must still receive all 5 frames. A final phase stalls
that slow client behind an oversized frame, injects 200 small events and shows
`Lagged` skipping old frames (broadcast capacity 64) while injection itself
stays non-blocking. Run it with:

```bash
CARGO_HOME=$PWD/.cargo-home cargo test -p pierwave-master \
  public_ws_load_bench -- --ignored --nocapture
```

Measured on 2026-12-10, macOS, debug build, 4 worker threads, three consecutive
runs: the first two on a mostly idle machine, the third alongside other cargo
jobs (shared-host CPU contention). Payload is stable at **83,044 B** (≈81.1 KiB)
per 1000-server frame (asserted <200 KiB); first frame broadcast took **120.4 /
88.1 ms** idle and **300.6 ms** under load, with per-client **P50 110.7 /
P95 119.8 / max 120.4 ms**, **P50 80.6 / P95 87.5 / max 88.1 ms**, and **P50
273.7 / P95 293.6 / max 300.6 ms** respectively; frames 2–5 completed in
96.7 / 88.6 / 84.9 / 80.8 ms idle, 82.5 / 81.0 / 82.5 / 82.1 ms on the second
run, and 279–428 ms under load. Theoretical outbound is **10.14 MiB/s ≈
85.0 Mbit/s** at one full frame per second; 5 frames moved 50.69 MiB in
474.4 ms (106.8 MiB/s ≈ 896 Mbit/s), 420.0 ms on the second run (120.7 MiB/s),
and 1.77 s under load (28.6 MiB/s). Degraded slow client: 200 small events
injected in **42–71 µs**, the slow client read back 64 markers after skipping
the backlog, and the 127 fast clients were unaffected. These are debug-build
loopback numbers dominated by per-connection JSON serialization, not network
RTT; "all 1000 changed" is the worst case, normal ticks send only the changed
subset. On a shared host, running alongside other builds/tests multiplies the
millisecond figures (see the third run), so only payload, bandwidth and
non-blocking slow-client behaviour are treated as stable readings. The
`<200 KiB/frame` bound and non-blocking slow-client behaviour are the
regression invariants; absolute times vary by machine, build and load.

## 可见性与费用公开 / Visibility and billing visibility

公开页的可见性配置互相独立：

| 配置 | 位置 | 默认 | 语义 |
|---|---|---|---|
| `public_status_enabled` | `settings` 表（`"0"` / `"1"`） | `"1"` | 整页总开关；`"0"` 时接口 404（`public_status.disabled`）。 |
| `servers.public_visible` | 每台服务器一列（迁移 `0064`） | `1` | 该服务器是否出现在公开页。API 新建默认 `false`。 |
| `servers.public_billing_visible` | 每台服务器一列（迁移 `0102`） | `1` | 该服务器是否公开费用与到期（仍受全局开关约束）。API 新建默认 `false`。 |
| `public_billing_visible` | `settings` 表（`"0"` / `"1"`） | `"1"` | 费用与到期字段是否公开；`"0"` 时这些字段一律 `null`（含计费周期数量 / 单位 / 派生旧值）。 |
| `public_server_metrics` | `settings` 表（`"0"` / `"1"`） | `"0"` | 详情是否输出 CPU / 负载 / 内存 / 硬盘 / 网卡速率的 `metrics_24h`；`"0"` 时整个 `metrics_24h` 为 `null`。独立趋势接口在关闭时返回 `403 metrics_hidden`。 |
| `public_server_conn_process` | `settings` 表（`"0"` / `"1"`） | `"0"` | 是否在 `metrics_24h` 和 `/metrics` 响应里追加连接数 / 进程数；只在 `public_server_metrics = "1"` 时生效。 |

两层配置都在**缓存之前**或写入时清缓存，改动立即生效，不会等 30 秒 TTL。
趋势接口不读快照缓存，每次请求按当前设置判断，开关切换无需清缓存。

English: two independent visibility layers. `public_status_enabled` is the
whole-page switch (404 when `"0"`); `servers.public_visible` decides whether a
single server appears; `public_billing_visible` hides the billing fields
(including the billing-cycle count / unit pair and its derived legacy value)
globally. The optional detail metrics have their own two switches:
`public_server_metrics` (master, default `"0"`; the standalone trend endpoint
returns `403 metrics_hidden` while off) and `public_server_conn_process`
(additional, default `"0"`, only effective while the master is on). Both
settings are applied before the 30s response cache (and writes flush it), so
changes take effect immediately; the trend endpoint does not use the snapshot
cache at all.

### 主控位置（手动 + 自动探测）/ Master location (manual + auto-detect)

公开响应的 `summary.master_country_code` 用来声明**主控面板自己**所在的国家/地区
（不是某台被探针服务器）。它是 `string | null`，ISO 3166-1 alpha-2，统一大写。

**有效国家 = `master_country_override` 非空 ? override : `master_country_detected`。**

```jsonc
"summary": {
  "servers_total": 3, "servers_online": 2, "nodes_total": 7,
  "traffic_today": 123456789, "traffic_month": 9876543210,
  "master_country_code": "JP"   // 未公开或有效国家为空时是 null
}
```

| `public_master_location` | 有效国家 | `summary.master_country_code` |
|---|---|---|
| `false`（默认） | 任意值（含已配置/已探测） | `null` |
| `true` | 空（override 与 detected 都为空） | `null` |
| `true` | `"JP"` / `"jp"`（读归一大写） | `"JP"` |

#### 设置字段 / Settings fields

| key | 默认 | 读写 | 说明 |
|---|---|---|---|
| `master_country_override` | `""` | 读写 | 人工指定的 ISO 3166-1 alpha-2；只收 2 位字母，读归一大写；空串 = 未设置。 |
| `master_country_detected` | `""` | **只读** | 后台自动探测的结果；持久化在 `settings` 表，重启/升级/恢复备份后保留。PATCH 会被当作未知键拒绝（`400 settings.unknown_key`），客户端不能伪造。 |
| `master_geo_auto` | `true` | 读写 | 是否允许后台任务发起出站探测；`false` 时**完全不发请求**，已探测到的值保留。 |
| `master_geo_url` | `""` | 读写 | 自定义 trace 端点；空 = 内置默认地址；只接受 `https://`。 |
| `public_master_location` | `false` | 读写 | 是否在公开页暴露有效国家；默认关闭。 |

`GET /api/v1/settings` 同时回显这五项。前端可直接显示「有效国家 =
`master_country_override || master_country_detected`」，并据此区分「未配置」
「已探测但未公开」「已公开」三种状态；`master_country_detected` 不要做成可编辑
输入框。

#### 自动探测 / Auto-detection

- **时机**：主控启动时探测一次，之后每 24 小时一次。探测在后台任务里执行，
  **不阻塞启动，也不阻塞任何 HTTP 请求**。
- **请求**：只发**一次** `GET`，默认端点是
  `https://www.cloudflare.com/cdn-cgi/trace`（纯文本，响应形如 `loc=JP`）。
  只带固定的 `User-Agent` / `Accept: text/plain` 等 HTTP 必需请求头，
  **不发送任何本机信息、面板名、用户数据或凭据**。
- **超时**：`curl --connect-timeout 5 --max-time 5`；响应体沿用 16 MiB 出站上限。
- **解析**：只认行首 `loc=XX`（忽略前后空白），`XX` 必须是 2 位 ASCII 字母，
  统一大写；`colo=HKG` 之类不会误当国家。
- **失败保留旧值**：超时、离线、非 2xx、响应里没有合法 `loc=XX` 都只记 `warn`，
  **不覆盖**上一次成功的 `master_country_detected`（不会变成空或 `null`）。
- **手动优先**：`master_country_override` 非空时公开页用它；探测**不会**因为
  override 存在而停止，这样清空 override 后立即回退到最近一次探测结果，而不是
  等下一轮 24 小时。
- **关闭探测**：`master_geo_auto = false` 时后台任务不发起任何请求，已有的
  detected 值保留（仍可作为 override 清空后的回退）。
- **自定义端点**：`master_geo_url` 只接受合法 `https://` 地址（拒绝 `http://`、
  凭据、坏端口）；保存时校验，库里的坏值读取时回落到默认端点。
- **持久化**：`master_country_detected` 是普通 `settings` key/value（不是内存
  缓存），主控重启、升级、恢复备份后都保留；不需要迁移。探测成功且值变化时
  写库并清空公开页 30 秒快照，公开页立即看到新值。

#### 为什么默认不公开 / Why the default is off

探针页是匿名可读的，而主控/面板所在国家是攻击者做社工、定向钓鱼、扫描与合规
判断的第一手信息。公开它是**管理员的显式选择**，不是默认行为；默认关闭时即使
数据库里已经保存了国家代码，响应里也只会是 `null`，不是「配了但前端不画」——
隐藏发生在服务端。

#### 如何配置 / How to configure

```http
PATCH /api/v1/settings
{ "master_country_override": "jp", "public_master_location": true }
// 或者只开自动探测：
PATCH /api/v1/settings
{ "master_geo_auto": true, "public_master_location": true }
// 清空人工值，回退到自动探测：
PATCH /api/v1/settings
{ "master_country_override": "" }

GET /api/v1/settings
-> { "items": {
       "master_country_override": "JP",   // 大写；空串 = 未设置
       "master_country_detected": "DE",   // 只读；自动探测结果
       "master_geo_auto": true,
       "master_geo_url": "",
       "public_master_location": true,    // 默认 false
       /* ...其它设置... */ } }
```

- `master_country_override` 只接受 **2 位字母**，大小写都收，落库统一大写；
  空串或 `null` 表示清空/未设置；非法值 `400 settings.master_country_override_invalid`。
  `master_country_detected` 由后台写入、读取时同样归一，但 PATCH 不接受。
- `master_geo_auto` / `public_master_location` 只接受 JSON 布尔值；
  `master_geo_url` 非法值 `400 settings.master_geo_url_invalid`。
- 五项都在设置白名单里，走 `settings` 表 key/value，**不需要迁移**。
- 保存其中任一相关项都会清空公开页 30 秒缓存，改动立即生效。
- 它只影响 `summary`，不参与鉴权、调度、服务器筛选或订阅；公开响应仍然只有
  白名单字段，其它设置（Token、Webhook、联系方式、公告、内网地址）不会因为
  新增这些字段而出现在任何位置。

English: `summary.master_country_code` describes the country of the **master
panel itself** (`string | null`, ISO 3166-1 alpha-2, uppercase). The effective
country is `master_country_override` when non-empty, otherwise
`master_country_detected`; it is emitted only when `public_master_location` is
`true` and the effective country is non-empty, and is `null` otherwise.

The five settings are `master_country_override` (manual, writable, two ASCII
letters, case-insensitive, stored uppercase, `""`/`null` clears),
`master_country_detected` (auto, **read-only**, persisted in the `settings`
key/value table so it survives restarts/upgrades/restores),
`master_geo_auto` (boolean, default `true`), `master_geo_url` (custom `https://`
trace endpoint, empty means the built-in
`https://www.cloudflare.com/cdn-cgi/trace`), and `public_master_location`
(boolean, default `false`). `PATCH` rejects `master_country_detected` as an
unknown key.

Auto-detection runs once at startup and every 24 hours in a background task. It
issues exactly **one** `GET` (5-second connect/total timeout) and parses the
`loc=XX` line; it sends no local, panel, user or credential data. A timeout,
offline network, non-2xx response, or missing/invalid `loc` keeps the previous
detected value and only logs a warning. The manual override always wins, but
probing continues while an override is set so clearing it falls back to the most
recent detection immediately. `master_geo_auto = false` suppresses all outbound
requests and keeps the last detected value. A successful, changed detection is
written to `settings` and flushes the public snapshot cache. The default is
`false` for exposure because the probe page is anonymous while the panel's
country is security-relevant information (jurisdiction, targeted phishing,
scanning); hiding happens on the server, so the value never appears in the JSON
while the switch is off. None of these keys need a migration, and none of them
appear in the public response outside `summary`.

### 每台服务器的白名单 / Per-server allow-list

- `servers.public_visible = 0` 的服务器**同时**从 `servers`、`groups`、
  `summary`（`servers_total` / `servers_online` / `nodes_total` /
  `traffic_today` / `traffic_month`）和全局 `series` 里消失。不存在「分组里
  还有 5 台、列表只显示 3 台」或「列表隐藏了但流量还在涨」的错位：
  `groups` 的 `servers` / `online` / `uptime_24h` 只按可见集合累加，
  `traffic_daily` 的 today / month 汇总 JOIN `servers` 过滤
  `public_visible = 1`，全局 `series` 的 SQL 也只聚合 `public_visible = 1`
  的采样。
- 该列只影响公开读接口，不参与鉴权、期望态下发、计费或订阅。
- 存量数据兼容：迁移 `0064` 的默认值是 `1`，升级前已有的服务器全部继续
  公开，行为与升级前一致；管理员需要时再显式隐藏。**API 新建服务器默认
  不公开**（`public_visible: false`），只有请求显式传 `true` 才公开。
  每台服务器还有 `public_billing_visible`（迁移 `0102`，存量默认 `1`）：
  API 新建默认 `false`，只有显式 `true` 才展示费用与到期；全局
  `public_billing_visible` 设置仍是总开关。

English: a server with `public_visible = 0` disappears from `servers`,
`groups`, `summary` (`servers_total` / `servers_online` / `nodes_total` /
`traffic_today` / `traffic_month`) and the global `series` at the same time, so
group counts can never disagree with the visible list. `traffic_daily` totals
join `servers` and filter `public_visible = 1`. The column never affects auth,
desired state, billing or subscriptions. Migration `0064` defaults to `1`, so
every existing server stays public after upgrading; the API create endpoint
defaults to `false` and only an explicit `true` publishes a new server. Each
server also carries `public_billing_visible` (migration `0102`, default `1` for
existing rows; API create defaults to `false`) and the global
`public_billing_visible` setting remains the master switch.

### `traffic_today` / `traffic_month` 跟随可见服务器 / Visible-server traffic

`summary.traffic_today` / `traffic_month` 是
`SUM(traffic_daily.weighted)`（今天 / 本月，UTC+8 自然日）**限定在白名单
`public_visible = 1` 的服务器**上：`traffic_daily` 有 `server_id`，两条汇总
SQL 都 JOIN `servers` 过滤。隐藏一台服务器后它不再出现在 `servers` /
`groups` / `series`，它的流量也从这两个汇总里移除；重新公开后恢复。转发规则
（`forward_traffic_daily`）的流量也不计入这两个数字，它们是 Xray 流量的口径。

English: `summary.traffic_today` / `traffic_month` are
`SUM(traffic_daily.weighted)` for today / this month (UTC+8) over servers with
`public_visible = 1`: both queries join `servers` on `traffic_daily.server_id`.
Hiding a server removes it from `servers` / `groups` / `series` and from these
two totals; publishing it again restores them. Forwarded traffic
(`forward_traffic_daily`) is not included.

### 管理端白名单接口 / Admin allow-list endpoints

两个端点都要求管理员会话（`require_admin`，非管理员 403）：

```http
GET /api/v1/public-status/servers
-> { "items": [ { "id": "...", "name": "香港-01", "online": true,
                  "public_visible": true } ] }   // 按名称升序，同名的按 id

PUT /api/v1/public-status/servers
<- { "ids": ["...", "..."] }
-> { "visible": 2, "hidden": 1 }
```

- `PUT` 是**整体替换**：列出的设为可见，其余全部隐藏；`{ "ids": [] }` 表示
  全部隐藏（不是「不改」）。
- 未知 id → `400`，错误码 `public_status.unknown_servers`，`params.ids` 里是
  不存在的 id 列表；**整单失败，不做部分成功**，已有配置保持不变。
  `ids` 不是字符串数组 → `400` / `public_status.ids_invalid`。
- 审计动作 `settings.public_status_servers`，`detail.changes` 只记录可见 /
  隐藏数量（`visible` / `hidden`）的 `from` / `to`，**不记录 id 列表**。

English: both endpoints require an admin session. `PUT` replaces the whole
allow-list (`{ "ids": [] }` hides everything). Unknown ids return `400`
`public_status.unknown_servers` with `params.ids`, and the whole request fails
without partial writes; a non-array `ids` is `400` `public_status.ids_invalid`.
The audit action is `settings.public_status_servers`, recording only the before
/ after visible and hidden counts — never the id list.

### `billing_hidden` 与费用字段 / `billing_hidden` and billing fields

公开响应顶层新增 `billing_hidden`：

```jsonc
{
  "panel_name": "Pierwave",
  "billing_hidden": true,
  "servers": [{ "paid_until": null, "price_cents": null,
                "currency": null, "billing_cycle_count": null,
                "billing_cycle_unit": null, "billing_cycle": null, /* ... */ }]
}
```

| `public_billing_visible` | `billing_hidden` | 费用字段（`paid_until` / `price_cents` / `currency` / `billing_cycle_count` / `billing_cycle_unit` / `billing_cycle`） |
|---|---|---|
| `"1"`（默认） | `false` | 管理员填了就返回真实值；没填 / 存量值非法是 `null`。 |
| `"0"` | `true` | 一律 `null`，不看数据库里的实际值。 |

- 它解决的是**歧义**：`paid_until: null` 既可能是「没有配置」，也可能是
  「配置了但不公开」。`billing_hidden = true` 说明是后者，前端应显示
  「未公开」而不是「未填写」。
- 隐藏是**服务端**行为：这些字段在 JSON 里根本不会出现真实值，不是前端
  不渲染。
- 旧数据兼容：没有 `public_billing_visible` 键（升级前就存在的库）按默认
  `"1"` 处理，`billing_hidden = false`，公开页行为与升级前完全一致。旧客户端
  不认识这个新字段时直接忽略即可。
- 迁移 `0061` 的存量脏值（越界价格、坏币种等）仍按 `null` 降级处理，与
  `billing_hidden` 无关；迁移 `0062` 的修复逻辑不变。

English: the top-level `billing_hidden` disambiguates `null`. With the default
`"1"` it is `false` and the billing fields carry real values when configured (or
`null` when unset/invalid). With `"0"` it is `true` and all of them are `null`
regardless of the stored values — hiding happens on the server, not in the
client. Databases without the `public_billing_visible` key behave exactly like
before the upgrade (`billing_hidden: false`); old clients can ignore the new
field. Dirty legacy billing values still degrade to `null` as before.

### 计费周期：数量 + 单位 / Billing cycle: count + unit

迁移 `0067` 把计费周期从三选一改为「数量 + 单位」，公开行同时返回三列：

| 字段 | 含义 |
|---|---|
| `billing_cycle_count` | 数量，`1..=1200` 的整数（1200 个月 = 100 年） |
| `billing_cycle_unit` | 单位：`month` / `year` / `once` |
| `billing_cycle` | 旧版单值周期，**派生镜像**，只为旧客户端保留 |

- 数量与单位必须**同时有值或同时为 `null`**；`unit = "once"` 时数量必须是 `1`。
- `billing_cycle` 的派生口径：`1 month → "monthly"`、`1 year → "yearly"`、
  `once → "once"`，其它组合（例如 3 个月、2 年）为 `null`——不能为了兼容旧字段
  把「3 个月」谎报成 `monthly`。
- 升级兼容：迁移 `0067` 会把旧值回填成 `1 + 对应单位`；如果手工改库/旧二进制
  只写了旧列，读路径会回退旧列按 1 个对应单位展示，公开页不会突然变成「未填写」。
- `billing_hidden = true` 时上述三列**全部**为 `null`，与其它费用字段同口径。

English: migration `0067` replaces the single-value cycle with a count + unit
pair. `billing_cycle_count` is `1..=1200` and `billing_cycle_unit` is
`month` / `year` / `once`; both are set together or both `null`, and `once`
always uses count `1`. `billing_cycle` remains as a derived mirror for old
clients: `1 month → "monthly"`, `1 year → "yearly"`, `once → "once"`, anything
else (e.g. 3 months, 2 years) is `null`. `0067` backfills legacy rows; when the
new columns are empty, the read path falls back to the legacy column as one
unit. With `billing_hidden = true` all three are `null`.

## 节点详情字段 / Node detail fields

列表行（**不含** `series_24h`）：

```jsonc
"servers": [{
  // ... 既有的白名单字段 ...
  "cpu_percent": 42.5,              // CPU 使用率 0–100；未知（旧 Agent / macOS / 首次采样）→ null
  "outage_minutes_24h": 180,        // 最近 24h 内 online=0 的采样分钟数；无采样 → null
  "first_seen_at": 1763000000,      // 首次记录（servers.created_at）；未知 → null
  "inbound_count": 3,               // 启用的入站数量；没有节点是 0
  "buckets_7d": [                   // 固定 7 项，最早 → 最新
    { "day": "2025-11-15", "online_ratio": 0.9973, "samples": 1440 }
  ],
  "buckets_7d_6h": [                // 固定 28 项（7 天 × 4 段），最早 → 最新
    { "day": "2025-11-15", "start_ts": 1763136000,
      "online_ratio": 1.0, "samples": 360 }
  ]
}]
```

详情接口 `GET /api/v1/public/status/{id}`（`server` 与上面同形，趋势在顶层）：

```jsonc
{
  "server": { /* 与列表行完全同形 */ },
  "series_24h": {                   // 该服务器最近 24h 的逐小时趋势（仅在线采样）
    "window_secs": 86400,
    "step_secs": 3600,
    "t": [ /* 24 个整点桶起点，升序 */ ],
    "rate_rx_bps": [ /* 24 项，number|null */ ],
    "rate_tx_bps": [ /* 24 项，number|null */ ],
    "latency_ms": [ /* 24 项，integer|null */ ]
  }
}
```

| 字段 | 位置 | 类型 | 含义 |
|---|---|---|---|
| `cpu_percent` | 列表 / 详情 | `number \| null` | Agent 上报的整机 CPU 使用率，百分比 `0–100`；未知为 `null`（旧 Agent / macOS / 首次采样 / 读取失败）。**`0` 是「采样成功且完全空闲」，`null` 才是未知**；前端对 `null` 不画进度条 / 显示 `—`。 |
| `outage_minutes_24h` | 列表 / 详情 | `integer \| null` | 最近 24 小时内 `online = 0` 的采样覆盖分钟数之和。按每条采样的 `sample_secs` 加权（迁移 `0084`）：新采样 60 秒 = 1 分钟，0.19.9 及更早的 300 秒旧行 = 5 分钟。**没有任何采样是 `null`，不是 0。** |
| `first_seen_at` | 列表 / 详情 | `integer \| null` | 首次记录时间，取 `servers.created_at`（Unix 秒）；0 / 未知是 `null`。 |
| `inbound_count` | 列表 / 详情 | `integer` | 该服务器上 `enabled = 1` 的入站数量；没有节点是 `0`。只暴露数量。 |
| `buckets_7d` | 列表 / 详情 | `object[]` | 固定 7 项，按 UTC+8 自然日从最早到最新；`online_ratio` 是当天 `AVG(online)`，`samples` 是当天采样行数。 |
| `buckets_7d_6h` | 列表 / 详情 | `object[]` | 固定 28 项（7 天 × 4 段），按 UTC+8 自然日的 6 小时段从最早到最新；`online_ratio` 是段内 `AVG(online)`，`samples` 是段内采样行数，`start_ts` 是段起点的 UTC Unix 秒。 |
| `series_24h` | **仅详情** | `object` | 该服务器最近 24 小时的逐小时趋势，24 个整点桶。 |

### `cpu_percent` / CPU utilisation

- 来源是 Agent 心跳的 `cpu_percent`（协议 31），落库到 `servers.cpu_percent`
  （迁移 `0078`）；公开页只读，不额外采样、不聚合历史。
- 采集口径见 [TELEMETRY.md](TELEMETRY.md#13-cpu-使用率--cpu-utilisation)：
  Linux 对 `/proc/stat` 聚合行做两次采样取差值；macOS / 读取失败 / 进程启动后
  第一次采样 → 未知。
- **`null` 与 `0` 语义不同**：`null` = 没有可用读数，`0` = 采样成功且完全空闲。
  进度条只在 `number` 时渲染；`null` 必须显示 `—` 或隐藏，不能画成 0%。
- 离线服务器仍返回最后一次心跳的值（与 `load1` / 内存同源），前端自行决定是否
  在「离线」卡上弱化展示；接口不把未知/离线改写成 0。

English: `cpu_percent` comes from the agent heartbeat (protocol 31) via
`servers.cpu_percent` (migration `0078`). The public API only reads it — no extra
sampling or history aggregation. See [TELEMETRY.md](TELEMETRY.md#13-cpu-使用率--cpu-utilisation)
for the Linux `/proc/stat` delta method. `null` means no usable reading (old agent,
macOS, first sample, failed read) while `0` means sampled and fully idle: the progress
bar renders only for `number`, and `null` must be shown as `—` or hidden, never as 0%.
Offline servers keep the last heartbeat value (same as `load1`); the API never rewrites
unknown/offline to 0.

### `outage_minutes_24h` / Outage minutes

- 窗口是 `[now - 86400, now]`，与 `uptime_24h` 同一时间口径。
- 中断分钟按**每行实际覆盖的秒数**加权，而不是「一行 = 1 分钟」：
  `server_samples.sample_secs` 由迁移 `0084` 加入，新采样（`record_round`）
  写 **60**，0.19.9 及更早的存量行搬迁为 **300**。一条 `online = 0` 的旧行
  计 5 分钟、新行计 1 分钟；因此升级首日 24h 窗口里新旧行混合时，
  `outage_minutes_24h = Σ(sample_secs) / 60`，不会把旧行低估成 1 分钟。
- **没有采样时是 `null`**：可能服务器刚建、Agent 从未连上，或采样任务还没跑。
  `null` 表示「未知」，`0` 表示「有采样且全程在线」，两者绝不混用。
- **首次上线窗口**：建服后首次 `online = 1` 之前、且建服 1 小时内的离线采样
  不计入 `uptime_24h` / `uptime_7d` / `outage_minutes_24h` 与异常窗口；
  从未上线的服务器保持原口径。建服在窗口内的新服务器统一读原始表，避免
  rollup 滞后造成 7d 高于 24h 或公开页与管理端数值不一致。
- 中断计数优先读 **60 分钟 rollup** 的 `offline_secs`（迁移 `0084`）：
  5m 行按 `SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END)` 写入，
  60m 行再对 5m 的秒数求和；读取时 `outage_minutes_24h = Σ(offline_secs) / 60`。
  该小时没有 60m 行、行是迁移 `0083` 之前的旧行、或是迁移 `0084` 之前的
  rollup 旧行（`offline_secs = 0` 但 `samples > online_samples`，时长未知）时，
  只有这一小时回退原始表并按 `sample_secs` 求和；`series_24h` 的趋势与中断数
  仍来自同一条小时查询，不额外扫趋势表。
- **回填**：迁移 `0084` 不搬运数据，旧 rollup 行先按「时长未知」处理；下一轮
  rollup 从最早的一条旧 5m 行起，按 1 小时块从 7 天原始采样补算
  `offline_secs`，补完后条件不再命中，部分索引清空。7 天以前的旧 rollup 行
  已经失去原始源，保持 `offline_secs = 0`；公开页只读最近 24h，不受影响。

English: the window is `[now - 86400, now]`. Outage minutes weight by the
**seconds each row actually covers**, not "one row = one minute":
`server_samples.sample_secs` is added by migration `0084`; new samples
(`record_round`) write **60**, while rows migrated from 0.19.9 and earlier are
marked **300**. An old `online = 0` row counts 5 minutes and a new one counts 1,
so a first-day 24-hour window that mixes both uses
`outage_minutes_24h = Σ(sample_secs) / 60` and never treats a legacy row as one
minute. With no samples at all the field is `null` (unknown), never `0` — `0`
means "samples exist and the server was online the whole time".

**Onboarding window.** Offline samples after creation but before the first
`online = 1` sample (within the first hour) are excluded from `uptime_24h`,
`uptime_7d`, `outage_minutes_24h` and anomaly windows; never-online servers keep
the original behaviour. New servers created inside the window are read from the
raw table so rollup lag cannot produce 7 d > 24 h or disagree with the admin
view.

The outage count prefers the **60-minute rollup** `offline_secs` (migration
`0084`): the 5-minute row stores
`SUM(CASE WHEN online = 0 THEN sample_secs ELSE 0 END)` and the 60-minute row
sums those seconds; readers divide by 60. An hour without a 60-minute row, with
a pre-0083 row, or with a pre-0084 rollup row (`offline_secs = 0` while
`samples > online_samples`, i.e. duration unknown) falls back to the raw table
for that hour only and sums `sample_secs`. The `series_24h` trend and the outage
count still come from the same hourly query, with no second trend scan.

Migration `0084` moves no data: legacy rollups are treated as "duration unknown"
until the next rollup round recomputes `offline_secs` from the 7-day raw
retention in one-hour chunks; after that the trigger predicate no longer matches
and the partial index empties. Rollup rows older than the raw retention keep
`offline_secs = 0`; the public page only reads the last 24 hours.

### 详情页中断小时口径 / Detail-page outage hours

- 详情页的 24h 小时桶**只要 `online_ratio < 1`（有失败探测）就算中断小时**，不再要求
  整小时成功率为 0；不足一小时的短暂中断也会出现在「中断次数 / 累计中断」中。
- 精确时长仍优先使用后端的 `outage_minutes_24h`（分钟粒度）；只有旧后端缺少该字段时
  才用小时桶近似并注明。
- `null` 桶仍表示未知，不当作 0 或 100%。

English: on the detail page, any 24h hourly bucket with `online_ratio < 1` (at least one
failed probe) counts as an outage hour — an hour no longer has to be 0% for a short
partial-hour outage to be visible. Exact duration still prefers `outage_minutes_24h`;
the hourly fallback is labelled as approximate. `null` buckets remain unknown.

### `first_seen_at`

- 直接取 `servers.created_at`（建服务器时写入，Unix 秒），不额外查询。
- 值为 `0` 或负数（历史脏数据 / 手工改库）时输出 `null`，绝不编造
  `1970-01-01` 之类的假时间。
- 它表示「这条纪录第一次出现」，不是「第一次在线」，也不等于最后上线时间。

English: `first_seen_at` mirrors `servers.created_at`. Zero/negative (legacy or
hand-edited rows) becomes `null`; the API never invents an epoch timestamp. It
means "when the record was created", not "when it first came online".

### `inbound_count` / Inbound count

- 统计 `nodes` 中 `server_id` 匹配且 `enabled = 1` 的行数；停用节点不计。
- **只暴露数量**：不返回协议、端口、tag、名称、地址或配置。公开页拿不到任何
  入站拓扑，读者只能看到「有 N 个可用入站」。
- 没有节点（或全部停用）时是 `0`，不是 `null`：0 个入站是确定的事实。

English: counts enabled nodes (`nodes.enabled = 1`) per server. Only the number
is exposed — never protocol, port, tag, name, address, or config. No nodes (or
all disabled) is `0`, because "zero enabled inbounds" is a known fact.

### `buckets_7d` / Seven-day buckets

- 固定 **7** 项，从最早到最新，最后一项是 UTC+8 的「今天」。
- 按 **UTC+8 自然日**切分（与 `traffic_daily.day` 同口径）：UTC+8 午夜前的采样
  归前一天，午夜起归新的一天；不用 UTC 日期，否则东八区凌晨会记错天。
- `online_ratio = AVG(online)`，范围 0..1；`samples` 是该日的采样行数（当前
  1 分钟粒度整日为 1440；升级前 5 分钟粒度整日为 288）。读取时优先用 5 分钟
  rollup 的 counts 加权（见上文「可用率数据源与 5 分钟 rollup」），`samples`
  仍是采样行数——升级首日混合窗口里旧行按 1 行算，不按时长放大。
- **当天没有任何采样时 `online_ratio = null`、`samples = 0`**：`null` 表示未知，
  不是「完美可用」，也不是「全天离线」。

English: exactly 7 buckets, oldest first, ending with today (UTC+8). Days are
split at UTC+8 midnight, the same calendar as `traffic_daily.day`. `online_ratio`
is `AVG(online)`; `samples` is the row count for that day (1440 at the current
one-minute cadence, 288 for a legacy five-minute day). Uptime stays count
weighted, so both cadences are valid; a legacy row still counts as one row in
the first-day mixed window. A day without samples gets `online_ratio: null` and
`samples: 0` — unknown, not perfect uptime.

### `buckets_7d_6h` / Seven-day six-hour buckets

`buckets_7d_6h` 是 `buckets_7d` 的细分，**纯增量字段**：把最近 7 个 UTC+8 自然日
的每一天切成 4 段（00–06 / 06–12 / 12–18 / 18–24），共 **28** 项。

```jsonc
"buckets_7d_6h": [
  // 最早：6 天前的 00–06 段
  { "day": "2025-11-15", "start_ts": 1763136000, "online_ratio": 0.8333, "samples": 60 },
  // ... 同一天的 06–12 / 12–18 / 18–24 ...
  { "day": "2025-11-15", "start_ts": 1763157600, "online_ratio": null, "samples": 0 },
  // ... 中间 5 天，每天 4 项 ...
  // 最新：今天的 18–24 段（可能只过了一部分）
  { "day": "2025-11-21", "start_ts": 1763719200, "online_ratio": 1.0, "samples": 150 }
]
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `day` | `string` | 段所属的 UTC+8 自然日，`YYYY-MM-DD`；同一天有 4 项，`day` 相同。 |
| `start_ts` | `integer` | 段起点的 UTC Unix 秒；换算到 UTC+8 后固定是 00:00 / 06:00 / 12:00 / 18:00。 |
| `online_ratio` | `number \| null` | 段内 `AVG(online)`，范围 0..1；段内没有任何采样时是 `null`。 |
| `samples` | `integer` | 段内采样行数（当前 1 分钟粒度整段 360 行；升级前 5 分钟粒度 72 行）；没有采样是 `0`。 |

- **固定 28 项，按时间升序**：`start_ts` 从 6 天前的 00:00 段到今天的 18–24 段，
  步长 21 600 秒；下标 `index / 4` 是「往前第几天」，`index % 4` 是当天的第几段。
- **窗口与 `buckets_7d` 完全相同**（最近 7 个 UTC+8 自然日，含今天），所以
  同一天的 4 个段之和等于该日 `buckets_7d` 的 `samples`。今天 18–24 段在
  18:00 之前没有任何采样是正常的，此时是 `null` / `0`，不是「全天离线」。
- **切分不按 UTC**：UTC+8 的 05:55 归 00–06 段，06:00 归 06–12 段；UTC+8 午夜
  前的采样归前一天的最后一段，午夜起归新一天的第一段。固定 +8 小时偏移，
  与 `traffic_daily.day` 同口径，不引入 `chrono-tz`。
- **`online_ratio = AVG(online)`**：离线样本计入分母，因此「6 小时里离线 1 小时」
  是 `300 / 360 = 0.8333…`（返回完整浮点，示例里为可读性四舍五入）。
- **`null` 语义与日桶一致**：段内没有采样 → `online_ratio: null`、`samples: 0`；
  `null` 表示未知，`0` 表示有采样且全程离线，`1.0` 表示有采样且全程在线。
- 列表与详情都返回它（`server` 对象同形）；不改变 `buckets_7d`、`buckets_24h`
  或其它任何字段。

English: `buckets_7d_6h` subdivides the last seven UTC+8 calendar days into four
six-hour segments each (00–06 / 06–12 / 12–18 / 18–24), for exactly **28**
items, oldest first. `start_ts` is the segment start in UTC Unix seconds
(00:00 / 06:00 / 12:00 / 18:00 when converted to UTC+8), and `day` is the UTC+8
calendar date the segment belongs to. `online_ratio` is `AVG(online)` over the
segment (so one offline hour out of six is `300/360 ≈ 0.8333`, returned at full
float precision); `samples` counts rows (360 for a full segment at the current cadence, 72 for a
legacy five-minute segment). A segment with no samples gets `online_ratio: null` and `samples: 0` — unknown, not "perfect"
and not "offline". The window is identical to `buckets_7d`, so a day's four
segments sum to that day's `samples`. Segments split at UTC+8 boundaries (05:55
belongs to 00–06, 06:00 to 06–12), never at UTC midnight. The field appears in
both the list and the detail row, and changes nothing else.

### 可用率数据源与 rollup / Uptime source and rollups

公开页的 7 天 / 24h 可用率与桶按窗口选择 rollup，**不再每次重建都扫
`server_samples` 的 1 分钟原始表**：

| 字段 | 窗口主体 | 窗口首尾零头 / 当前小时 |
|---|---|---|
| `buckets_7d` / `buckets_7d_6h` / `uptime_7d` | **60 分钟 rollup**（每台 168 行） | 5 分钟 rollup |
| `uptime_24h` / `buckets_24h` | **5 分钟 rollup**（每台 288 行） | — |
| `series`（全站 60 分钟迷你图） | 1 分钟原始表按 5 分钟桶平均（不变） | — |
| `series_24h`（详情） | 60 分钟 rollup（迁移 `0083`） | 该小时缺失时回退原始表 |

- rollup 的 `samples` 是桶内 1 分钟原始采样条数，`online_samples` 是其中
  `online = 1` 的条数；可用率统一为
  `SUM(online_samples) / NULLIF(SUM(samples), 0)`，与原始表的 `AVG(online)`
  同口径。60m 行的 counts 是 5m 行 counts 之和，所以同一完整小时的 60m / 5m
  路径逐项相等。没有样本的桶不写 rollup 行，聚合时不会把「未知」算成 0。
- **可用率比例仍按条数加权，不按秒数加权**：`sample_secs` / `offline_secs`
  只服务中断分钟数。`uptime_24h` / `uptime_7d` / 日桶 / 6h 桶 / 小时桶的
  `online_ratio` 语义不变——「6 小时里离线 1 小时」仍是 `1/6`，与旧行是
  300 秒还是 60 秒无关。
- 日 / 6 小时桶仍按 **UTC+8** 切分；6 小时（21 600 秒）与整点小时都是 60 分钟
  的整数倍，60m 桶边界与日 / 6h 段边界完全对齐，窗口内部没有取整误差。
  桶的时间与数量（7 个日桶 / 28 个 6h 桶 / 24 个小时桶 / 12 个迷你图桶）不变。
- **精度**：`uptime_7d` 的窗口首尾不足一小时的片段与当前小时仍读 5 分钟
  rollup，因此边界精度仍是 5 分钟；`buckets_7d` / `buckets_7d_6h` 的窗口起点
  是 UTC+8 自然日 / 6 小时段，主体全部走 60m，边界不引入误差。`samples` 仍是
  采样行数（当前粒度完整一天 1440、完整 6 小时 360；升级前的 5 分钟粒度是
  288 / 72），不是桶数，也不按时长放大。
- **60m 与 5m 的误差**：60m 行由 5m 行聚合而来，同一轮 rollup 在同一小时块里
  先写 5m、再写 60m。只有**迟到写入了 rollup 尾部重算窗口之外的旧采样**时，
  对应的 60m 行可能落后于 5m；当前小时与首尾零头始终读 5m，不受影响。公开页
  展示的是可用率比例，读 60m 与读全量 5m 在正常稳态下逐项相同；回归测试直接
  断言删掉 5m 行后 60m 结果与原始表路径一致。
- **回退**：整点主体内没有任何可用 60m counts（升级前的旧 rollup 行
  `samples = 0`、首次部署尚未回填、或该服务器刚建立）的服务器，整窗回退
  1 分钟原始表；只有窗口首尾零头缺 5m counts 的服务器只回退那一小段，不会因为
  一台机器缺数据就让整页空白，也不会把已命中 60m 的服务器重扫 7 天。
  升级后的第一轮 rollup 会从原始表 7 天保留期起点补算 counts，按 **1 小时一块**
  分块提交；更早的 30 天 / 90 天 rollup 行已经失去 1 分钟源，counts 保持 0，
  公开页不读。
- 白名单在 SQL 内统一过滤：只统计 `servers.public_visible = 1`，隐藏服务器的
  样本不进入 `GROUP BY`，也不参与速率 / 延迟汇总。
- **24h 趋势也读 60 分钟 rollup**（迁移 `0083`）：5m / 60m 行新增
  `rx_bps_online` / `tx_bps_online` / `latency_ms`，只平均 `online = 1` 的
  采样；60m 行再按 5m 行的 `online_samples` 加权，完整小时与直接对原始在线
  采样求平均一致。`hourly_series_all` 读 60m 行的速率、延迟与迁移 `0084` 的
  `offline_secs`，离线残值不会进入趋势，24 个整点桶与字段都不变。
- **按小时回退**：该小时没有 60m 行、行是 `metrics_version = 0` 的 0083 之前
  旧行、或是 `offline_secs = 0` 但 `samples > online_samples` 的 0084 之前
  rollup 旧行时，只有这一小时回退 `server_samples` 并按 `sample_secs` 求和；
  `metrics_version = 1` 但三列全为 NULL（旧 Agent 没有上报速率 / 延迟）表示
  「这一小时确实没有值」，直接返回 NULL，不再回退。迁移时 7 天内的旧行标成
  `metrics_version = 2`，下一轮 rollup 按 1 小时块补算，补完即走快路径；更早
  的旧行失去原始源，保持 `metrics_version = 0`，公开页只读最近 24h，不受影响。
- 窗口首小时只覆盖一部分时，用 5 分钟 rollup 按 `[since, 小时末]` 统计，
  避免 60m 整小时行把 `since` 之前的采样算进 `outage_minutes_24h`。

English: the public 7-day / 24h uptime and buckets choose a rollup per window
instead of scanning the raw one-minute `server_samples` table on every rebuild.
`buckets_7d` / `buckets_7d_6h` / `uptime_7d` read **60-minute rollups** (168
rows per server) for the complete-hour body, and 5-minute rollups for the
partial edges / current hour; `uptime_24h` / `buckets_24h` keep reading
**5-minute rollups** (288 rows per server). `samples` is the number of raw
one-minute samples in the bucket and `online_samples` is the number with
`online = 1`; uptime is `SUM(online_samples) / NULLIF(SUM(samples), 0)`, exactly
the raw `AVG(online)` semantics. A 60-minute row sums the 5-minute counts, so
the 60m and 5m paths are row-for-row identical over a complete hour. Buckets
with no samples have no rollup row, so "unknown" never becomes 0. Availability
ratios stay **row-count weighted, not duration weighted**: `sample_secs` /
`offline_secs` only feed outage minutes. Daily and six-hour buckets still split
at **UTC+8** boundaries; six hours (21 600 s) and whole hours are multiples of
60 minutes, so 60m buckets align exactly with day / six-hour segment boundaries
and the window interior has no rounding error. Timestamps and counts are
unchanged (7 daily / 28 six-hour / 24 hourly / 12 mini-chart buckets).
Precision: the partial edges and current hour of `uptime_7d` still use 5-minute
rollups, so the boundary precision stays five minutes; `buckets_7d` /
`buckets_7d_6h` start at UTC+8 day / six-hour boundaries and use 60m for the
whole body, so their boundaries introduce no error. `samples` still counts rows
(1440 per full day and 360 per full six-hour segment at the current cadence;
288 / 72 for legacy five-minute days), not buckets, and is never scaled by
duration. Error budget: a 60m row is derived from 5m rows written in the same
hourly chunk; only a late insert older than the rollup tail's recompute window
can leave a 60m row slightly behind 5m. The current hour and the window edges
always read 5m, so they are unaffected; in steady state the 60m and full 5m
paths are row-for-row identical, and the regression test deletes the 5m rows to
prove the 60m result still matches the raw path. If a public server has no
usable 60m counts in the complete-hour body (legacy rollup rows with
`samples = 0`, a fresh install before the first backfill, or a just-created
server), that server falls back to raw for the whole window; a server only
missing 5m counts at an edge falls back for that short edge only, so one missing
machine never blanks the page and servers already covered by 60m are never
re-scanned for seven days. The first rollup round after the upgrade backfills
counts from the 7-day raw retention in **one-hour chunks**; older 30-day /
90-day rollup rows have lost their raw source and stay at 0, and the public page
never reads them. The whitelist is applied inside SQL
(`servers.public_visible = 1`), so hidden samples never enter the `GROUP BY` or
the rate/latency sums. **The 24-hour trend also reads the 60-minute rollup**
(migration `0083`): 5m / 60m rows gain `rx_bps_online` / `tx_bps_online` /
`latency_ms`, averaged over `online = 1` samples only. The 60m row weights the
5m rows by their `online_samples`, which matches averaging the raw online
samples for a full hour. `hourly_series_all` reads the 60m rates, latency and
`offline_secs` (migration `0084`); offline residuals never enter the trend, and
the 24 hourly buckets and response fields are unchanged. **Per-hour fallback**:
an hour without a 60m row, with a pre-0083 row (`metrics_version = 0`), or with
a pre-0084 rollup row (`offline_secs = 0` while `samples > online_samples`)
alone falls back to `server_samples` and sums `sample_secs`. A
`metrics_version = 1` row whose three values are all NULL (old agent) means
"this hour really has no rates/latency": it is returned as NULL, not recomputed
from raw. The migration marks legacy rows inside the 7-day raw retention as
`metrics_version = 2`; the next rollup round backfills them in one-hour chunks
and the fast path resumes. Older rows have lost their raw source and stay at
`metrics_version = 0`; the public page only reads the last 24 hours, so this is
harmless. When the leading hour is only partially inside the window, the
5-minute rollup is used over `[since, hour end]` so a full-hour 60-minute row
never adds out-of-window samples to `outage_minutes_24h`.

### `series_24h`（仅详情接口）/ Per-server 24h series (detail only)

- **只在 `GET /api/v1/public/status/{id}` 的顶层返回**；列表行不含该字段，
  列表页也不渲染趋势。`server` 对象仍与列表行同形，趋势是它的兄弟字段。
- 窗口 24 小时 = 24 个整点桶；`t` 是桶起点（Unix 秒，升序），最后一个桶是
  **当前小时**（可能只过了一部分）。
- **数据源**：优先 60 分钟 rollup 的 `rx_bps_online` / `tx_bps_online` /
  `latency_ms`（迁移 `0083`）；该小时没有新口径行时只回退这一小时的
  `server_samples`。两种来源的口径完全相同，见上文「可用率数据源」。
- **只统计该小时 `online = 1` 的采样**（与全局 `series` 同口径）：`rate_rx_bps` /
  `rate_tx_bps` 是在线采样的 `AVG(rx_bps)` / `AVG(tx_bps)`（单位字节/秒），
  SQLite 的 `AVG` 自动跳过 NULL，旧 Agent 不会把均值拉成 0。
- `latency_ms` 是在线采样的 `ROUND(AVG(latency_ms))`，NULL 不参与平均，返回整数。
- 离线采样不参与：它带的 `rx_bps` / `latency_ms` 只是掉线前的最后一帧，算进去
  会画出「机器已经离线、曲线还在跑流量和延迟」。`outage_minutes_24h` 仍按
  `online = 0` 单独统计，两者互不影响。
- **该小时没有在线采样、或在线采样里的对应列全为 NULL 时是 `null`**，不是 0：
  前端据此画断点 / 显示 `—`。只有离线采样的小时同样整桶为 `null`，不沿用旧值。
- 它与全局 `series` 形状相同（`t` + 三条等长数组），但口径是**单台服务器**，
  不是全站汇总。

English: 24 hourly buckets (`t` ascending, last = current hour). Each hour reads
the 60-minute rollup (`rx_bps_online` / `tx_bps_online` / `latency_ms`, migration
`0083`) first and falls back to `server_samples` for that hour only when the new
row is missing; both sources share the same semantics described above. Only samples
with `online = 1` participate, matching the global `series`: rates are the hourly
`AVG(rx_bps)` / `AVG(tx_bps)` in bytes/sec (SQL `AVG` skips NULL), and latency is
`ROUND(AVG(latency_ms))`. Offline samples are excluded because they only carry
the last frame before the disconnect; counting them would draw traffic and
latency for a machine that is down. `outage_minutes_24h` still counts
`online = 0` separately. An hour with no online sample — or whose online samples
are all NULL — is `null`, never `0`; an hour with only offline samples stays
`null` instead of reusing stale values. The shape matches the global `series`,
but the values are for this one server.

### `metrics_24h`（仅详情，两个开关）/ Per-server 24h resource metrics (detail only)

`metrics_24h` 是**纯增量字段**，只在详情接口出现；列表接口永远不返回它。
它由两个设置开关控制，默认都**关闭**：

| 开关 | 默认 | 作用 |
|---|---|---|
| `public_server_metrics` | `false` | 总开关。关闭时整个 `metrics_24h` 是 `null`；打开时返回 CPU / 负载 / 内存 / 硬盘 / 网卡速率的数组。 |
| `public_server_conn_process` | `false` | 追加开关。只在总开关打开时生效；打开后额外返回 `conn_count` / `process_count`。关闭时这两个键**整个不存在**（不是 `[]`、不是 `null`）。 |

```jsonc
"metrics_24h": {
  "step_secs": 300,                  // 桶宽 5 分钟
  "start": 1763618400,               // 窗口起点，等于 t[0]
  "t": [ /* 288 个 5 分钟桶起点，升序，最后一个是当前桶 */ ],
  "cpu_percent": [ /* 288 项，number|null */ ],
  "load1":       [ /* 288 项，number|null：在线采样平均负载 */ ],
  "mem_used":   [ /* 288 项，integer|null */ ],
  "mem_total":  [ /* 288 项，integer|null */ ],
  "disk_used":  [ /* 288 项，integer|null */ ],
  "disk_total": [ /* 288 项，integer|null */ ],
  "rx_bps":      [ /* 288 项，number|null：在线采样平均接收速率（字节/秒） */ ],
  "tx_bps":      [ /* 288 项，number|null：在线采样平均发送速率（字节/秒） */ ],
  "conn_count":    [ /* 仅 public_server_conn_process=true；288 项 */ ],
  "process_count": [ /* 仅 public_server_conn_process=true；288 项 */ ]
}
```

- **窗口**：24 小时 = `288 × 5 分钟`，`[start, start + 86400)`；最后一个桶是
  **当前** 5 分钟桶（可能只过了一部分）。`t` 与所有数值数组**严格等长**（288）。
- **数据源**：`server_samples` 的 1 分钟原始采样；同一个 5 分钟桶内的多行取
  `AVG`（所以 CPU 是桶内平均百分比，负载是桶内平均 load1，内存 / 硬盘是
  桶内平均字节，速率是桶内平均字节/秒）。不使用 `server_metric_rollups`，
  也不需要新迁移。
- **在线口径**：`cpu_percent` / `load1` / `rx_bps` / `tx_bps` / `conn_count` /
  `process_count` 只聚合 `online = 1` 的采样，离线采样不参与平均；离线桶
  不会沿用掉线前残值（内存 / 硬盘仍按既有 `COALESCE` 口径）。`load1` /
  `rx_bps` / `tx_bps` 是资源趋势多面板的一部分，与管理端 `GET
  /api/v1/servers/{id}/metrics` 的 `load1` / `rx_bps` / `tx_bps` 同名同单位；
  与列表当前值（`server.load1`、`server.net_rx_bps` / `net_tx_bps`）和
  `series_24h.rate_rx_bps` / `rate_tx_bps` 是同一批公开指标，这里只是补齐
  5 分钟历史曲线，不新增敏感信息。
- **NULL 语义**：桶内没有任何采样、或该列全部为 NULL 时，对应项是 `null`，
  **绝不写 0**。`0` 只表示「确实采到了 0」（例如空闲 CPU、0 个连接）。
  SQLite 的 `AVG` 自动跳过 NULL，所以 10 / 30 / NULL 三条采样的 CPU 是 20。
- **隐私边界**：只返回这台服务器自己的数值与桶起点；不含地址、token、
  进程名、进程列表、用户名或任何其它设置。查询只 `SELECT` 需要的聚合列。
- **开关语义**：`public_server_metrics=false` 时即使
  `public_server_conn_process=true`，整个 `metrics_24h` 仍是 `null`——第二个
  开关是「总开关打开后的追加」，不是独立入口。`load1` / `rx_bps` / `tx_bps`
  属于总开关，不依赖第二个开关。两个开关都不进公开摘要
  （`summary` 的键仍是原来的白名单），只影响详情。
- **缓存**：`server` / `series_24h` 来自 30 秒快照；`metrics_24h` 每次详情
  请求按当前时间窗现算，开关和窗口立即生效。开关保存后会顺手清空公开快照，
  与其它公开设置一致。

English: `metrics_24h` is an additive detail-only object, never returned by the
list endpoint. `public_server_metrics` is the master switch (default `false`):
when off the whole object is `null`; when on it carries CPU, load, memory, disk
and NIC-rate arrays. `public_server_conn_process` (default `false`) only adds
`conn_count` / `process_count`, and only while the master switch is on;
otherwise those two keys are omitted entirely. The object has 288 five-minute
buckets covering `[start, start + 86400)`, with `t` strictly the same length as
every array and the last bucket being the current partial one. Values are
`AVG` over the raw one-minute `server_samples` rows in each bucket. A bucket with
no samples, or whose column is entirely NULL, stays `null` — never `0`; `0` means
a real zero reading. `cpu_percent` / `load1` / `rx_bps` / `tx_bps` /
`conn_count` / `process_count` aggregate only `online = 1` samples, so an offline
bucket never reuses the last frame; memory / disk keep their `COALESCE`
semantics. The three new series use the same names and units as the admin
`GET /api/v1/servers/{id}/metrics` fields and expose the same metrics already
present in the public current values (`server.load1`, `server.net_rx_bps` /
`net_tx_bps`) and hourly rates (`series_24h.rate_rx_bps` /
`rate_tx_bps`); they add history, not new sensitive data. Only this server's
aggregates and bucket timestamps are exposed: no address, token, process name,
process list, username or other setting. The switches are applied per detail
request, so changes take effect immediately; they never appear in the public
`summary`.

### `GET /api/v1/public/status/{id}/metrics`（范围资源趋势）

独立的资源趋势接口，用于替代 `metrics_24h` 的「只能看 24h」限制；**无需登录**。
`range` 缺省按 `24h`，未知值返回 `400 public_status.metrics_range_invalid`
（`params.allowed` 列出全部合法值）。所有数组与 `t` 严格等长，且**任何 range
都不超过 300 点**。

| `range` | 窗口 | `step_secs` | 点数 | 数据源 |
|---|---|---|---|---|
| `1h` | 1 小时 | `60` | 60 | 1 分钟原始采样 |
| `6h` | 6 小时 | `300` | 72 | 1 分钟原始采样，桶内 5 分钟平均 |
| `24h` | 24 小时 | `300` | 288 | 1 分钟原始采样，桶内 5 分钟平均 |
| `7d` | 7 天 | `3600` | 168 | 60 分钟 rollup，缺桶回退原始表 |
| `30d` | 30 天 | `21600` | 120 | 5 分钟 rollup 聚合成 6 小时桶，缺桶回退原始表 |

```jsonc
// GET /api/v1/public/status/{id}/metrics?range=24h
{
  "range": "24h",
  "step_secs": 300,
  "start": 1763618400,               // 窗口起点，等于 t[0]
  "t": [1763618400, /* ... 288 项 ... */ 1763701500],
  "cpu_percent": [42.5, null, /* ... */],   // number|null
  "load1":       [1.24, null, /* ... */],
  "mem_used":    [1073741824, null, /* ... */],
  "mem_total":   [4294967296, null, /* ... */],
  "disk_used":   [10737418240, null, /* ... */],
  "disk_total":  [107374182400, null, /* ... */],
  "rx_bps":      [118400.5, null, /* ... */],
  "tx_bps":      [20400.0, null, /* ... */],
  "conn_count":    [128, null, /* ... */],  // 仅 public_server_conn_process=true
  "process_count": [214, null, /* ... */]   // 仅 public_server_conn_process=true
}
```

- **窗口对齐**：`start = end - window`，`end` 是当前桶的下一格，所以最后一个
  `t` 是**当前**（可能只过了一部分）的桶。6 小时 / 1 天这类步长按 **UTC+8**
  切分（30d 的桶起点是本地 00:00 / 06:00 / 12:00 / 18:00），与公开可用率的
  `buckets_7d_6h` 同一口径；60 / 300 / 3600 秒整除 8 小时，epoch 对齐与
  UTC+8 对齐等价。
- **桶内平均**：每项是桶内源行的算术平均。`cpu_percent` / `load1` /
  `rx_bps` / `tx_bps` / `conn_count` / `process_count` **只聚合
  `online = 1` 的采样**：离线行带的是掉线前最后一帧，不能画成「机器已离线、
  负载 / 流量还在跑」。内存 / 硬盘保持既有 `COALESCE` 口径，离线采样也参与
  平均。SQLite 的 `AVG` 自动跳过 NULL。
- **NULL 与 0**：桶内没有采样、或该列在桶内全是 NULL 时输出 `null`，**绝不
  写 0**；`0` 只表示「确实采到了 0」（空闲 CPU、0 个连接、0 字节内存占用）。
- **7d / 30d 的 rollup 与回退**：优先读 `server_metric_rollups`（7d 读 60m
  行，30d 读 5m 行再聚合成 6h）。某个桶没有 rollup 行、旧行 counts 缺失
  （`samples = 0`）或缺少在线负载列时，该桶改读 `server_samples` 原始表；
  原始表里也没有这一桶时保留 rollup 值。`load1` 使用迁移 `0085` 的
  `load1_online`（桶内在线采样平均）；升级前写入、且原始表已过 7 天保留期的
  历史桶无法回填在线负载，该桶 `load1` 为 `null`，不会用离线残值冒充。
- **连接数 / 进程数**：只在 `public_server_conn_process = true` 时返回；否则
  `conn_count` / `process_count` 两个键**整个不存在**（不是 `[]`、不是
  `null`）。它们仍受总开关 `public_server_metrics` 控制。
- **开关语义**：`public_server_metrics = false`（默认）时本接口返回
  `403 metrics_hidden`；公开页整页关闭时返回 `404 public_status.disabled`；
  服务器不存在或 `public_visible = 0` 时返回与详情完全相同的
  `404 public_status.not_found`。服务器可见性先于开关检查，隐藏服务器不会
  因为 403 被枚举出来。每次请求按当前设置现算，开关 / 窗口即时生效，不经过
  30 秒快照缓存。
- **兼容性**：详情接口的 `metrics_24h` 字段与语义**保持不变**（默认 `null`，
  288 个 5 分钟桶，仍然只读原始表）；新旧两个接口可以并存，前端可逐步迁移。
- **隐私**：响应只有桶起点与这台服务器自己的聚合数值；不含地址、token、
  进程名、进程列表、用户名或任何其它设置，查询只 `SELECT` 需要的聚合列。

English: the standalone trend endpoint
`GET /api/v1/public/status/{id}/metrics?range=1h|6h|24h|7d|30d` is
unauthenticated. `range` defaults to `24h`; unknown values are
`400 public_status.metrics_range_invalid`. Every array is exactly the same length
as `t`, and no range exceeds 300 points. The table above lists the window, step,
point count and source for each range: 1h / 6h / 24h aggregate the raw one-minute
`server_samples` rows, 7d reads 60-minute rollups and 30d reads 5-minute rollups
into six-hour buckets. `t` starts at `start` and ends at the current (possibly
partial) bucket; six-hour and daily boundaries are split in UTC+8, matching the
public uptime buckets. Values are bucket averages. CPU, load, receive/transmit
rate, connection count and process count aggregate only `online = 1` samples, so
an offline frame never appears as live load or traffic; memory / disk keep their
existing `COALESCE` semantics. A bucket with no samples, or whose column is
entirely NULL, is `null`, never `0`; `0` means a real zero reading. For 7d / 30d,
a bucket missing from the rollup table (or missing the online load column) falls
back to the raw table; if raw is gone too, the rollup value is kept and an
unrecoverable pre-upgrade `load1` stays `null` instead of reusing an offline
residual. `conn_count` / `process_count` are omitted entirely unless
`public_server_conn_process = true`. `public_server_metrics = false` returns
`403 metrics_hidden`; a closed public page returns
`404 public_status.disabled`; an unknown or hidden server returns the same
`404 public_status.not_found` as the detail endpoint, and visibility is checked
before the switch so hidden servers cannot be enumerated. The endpoint is
computed per request with no snapshot cache, so switch and window changes apply
immediately. The existing `metrics_24h` field keeps its exact shape and
semantics, so the two APIs can coexist while the frontend migrates. The response
contains only bucket starts and this server's aggregates: no address, token,
process name, process list, username or other setting.

## 迷你图 `series` / Mini charts

`series` 是**纯增量字段**：旧客户端忽略它即可；旧后端不返回时前端把它当
「无数据」。它只有三条序列和窗口元数据，不包含任何服务器标识。

```jsonc
"series": {
  "window_secs": 3600,                    // 窗口长度（秒），固定 60 分钟
  "step_secs": 300,                       // 桶宽（秒），与 1 分钟采样解耦
  "t": [1763700000, 1763700300, ...],     // 12 个桶起点，升序
  "rate_rx_bps": [123456, null, ...],     // 桶内在线机器接收速率之和（字节/秒）
  "rate_tx_bps": [null, ...],             // 同上，发送方向
  "latency_ms": [28, null, ...]           // 桶内在线机器延迟均值（整数毫秒）
}
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `window_secs` | `integer` | 窗口长度，固定 `3600` 秒。 |
| `step_secs` | `integer` | 桶宽，固定 `300` 秒（与 1 分钟采样解耦：图表仍是 5 分钟分辨率）。 |
| `t` | `integer[]` | 12 个桶起点（Unix 秒），升序；最后一个桶是**当前** 5 分钟桶。 |
| `rate_rx_bps` | `(number \| null)[]` | 该桶内所有**在线**服务器的接收速率之和，字节/秒。 |
| `rate_tx_bps` | `(number \| null)[]` | 同上，发送方向。 |
| `latency_ms` | `(integer \| null)[]` | 该桶内在线服务器的延迟算术平均，四舍五入为整数毫秒。 |

四条数组（`t` + 三条序列）长度都固定为 **12**，一一对应、下标共享。

### 窗口与桶 / Window and buckets

- 窗口 60 分钟 = 12 个 5 分钟桶；桶起点按 300 秒向下对齐。
- 最后一个桶是 `now` 所在的当前桶（可能只过了一部分）；向前共 12 个桶。
- 因此「刚好 60 分钟前」的采样（对齐后是第一个桶的前一个桶）**不在窗口内**，
  不会挤进 `t[0]`。
- 缺桶补 `null`，不补 0，也不插入伪造的时间戳。

### 聚合口径 / Aggregation

- 只统计该桶内 `server_samples.online = 1` 的采样。离线采样不参与：它带的
  `rx_bps` / `tx_bps` 只是掉线前的最后一帧，算进去会画出「离线机器仍在跑流量」。
- `rate_*`：桶内**每台在线服务器先按 1 分钟采样取 `AVG(rx_bps)` / `AVG(tx_bps)`**，
  再对所有服务器 `SUM`。先平均再求和，5 条 1 分钟采样不会被 `SUM` 成 5 倍；
  SQL 自动跳过 NULL，所以一台旧 Agent 不会把总和拉低，也不会变成 0。
- `latency_ms`：桶内所有在线采样的加权平均（`SUM(latency_ms) / COUNT(latency_ms)`），
  NULL 不参与，返回整数毫秒。
- 整段窗口用**一条**嵌套 `GROUP BY` 的 SQL 聚合（`repo::server_samples::series_buckets`），
  先按 `(server_id, 5 分钟桶)` 取平均、再按桶汇总，
  不按服务器循环，没有 N+1；查询命中 `idx_server_samples_ts(ts)` 的区间扫描。

### 性能与查询计划 / Performance and query plan

详情字段**不引入 N+1**：每类数据都是**一条**跨服务器聚合 SQL，再在内存里按
`server_id` 映射到每台服务器。拆分后列表不再返回 `series_24h`，但这次聚合仍然
要跑——`outage_minutes_24h` 与趋势由同一条 `hourly_series_all` 算出，省掉它
只会让详情变慢；趋势算完直接进共享快照，等详情请求来取。

| 数据 | SQL | 聚合键 | 索引 |
|---|---|---|---|
| `uptime_24h` / `uptime_7d` | `repo::server_samples::uptime_all`（优先 5m rollup） | `GROUP BY server_id` | 回退时 `idx_server_samples_ts`；rollup 走 `(server_id, step_secs, ts)` 主键 / `(step_secs, ts)` |
| `buckets_7d` | `repo::server_samples::daily_buckets_all`（优先 5m rollup） | `GROUP BY server_id, date(ts + 28800, 'unixepoch')` | 回退时 `idx_server_samples_ts` |
| `buckets_7d_6h` | `repo::server_samples::six_hour_buckets_all`（优先 5m rollup） | `GROUP BY server_id, (ts + 28800) / 21600` | 回退时 `idx_server_samples_ts` |
| `buckets_24h` | `repo::server_samples::hourly_buckets`（优先 5m rollup） | `GROUP BY server_id, (ts / 3600) * 3600` | 回退时 `idx_server_samples_ts` |
| `outage_minutes_24h` + `series_24h` | `repo::server_samples::hourly_series_all` | 优先 60m rollup（每小时一行）；缺失小时回退原始表 | 60m 走 `(step_secs, ts)` 索引；回退 `idx_server_samples_ts` |
| `inbound_count` | `repo::nodes::enabled_counts_by_server` | `GROUP BY server_id` | `idx_nodes_server_created`（`server_id` 前缀） |

`EXPLAIN QUERY PLAN` 实测（SQLite 3.45，rollup 快路径）：

```text
-- uptime_all / daily_buckets_all / six_hour_buckets_all / hourly_buckets
SEARCH server_metric_rollups USING INDEX idx_server_metric_rollups_step_ts (step_secs=? AND ts>? AND ts<?)
USE TEMP B-TREE FOR GROUP BY

-- hourly_series_all（优先 60m rollup）
SEARCH server_metric_rollups USING INDEX idx_server_metric_rollups_step_ts (step_secs=? AND ts>? AND ts<?)

-- hourly_series_all（仅缺失小时回退）
SEARCH server_samples USING INDEX idx_server_samples_ts (ts>? AND ts<?)
USE TEMP B-TREE FOR GROUP BY

-- enabled_counts_by_server
SCAN nodes USING INDEX idx_nodes_server_created
```

公开可用率的三条 7 天 / 24h 聚合与 24h 趋势都优先走
`server_metric_rollups` 的 `(step_secs, ts)` 索引；只有没有 rollup counts /
新口径行的服务器或小时回退 `idx_server_samples_ts`；`nodes` 的计数按 `server_id` 索引前缀扫描，不是整表
全扫。回归测试见 `crates/domain/tests/query_plan.rs` 的
`public_status_detail_aggregates_use_the_sample_time_index` 与
`inbound_counts_use_the_nodes_server_index`，以及
`repo::server_metrics::tests` 里的 rollup counts / 回填 / 一致性测试。

English: the three public 7-day / 24h uptime aggregates and the 24-hour trend
read the `server_metric_rollups` `(step_secs, ts)` index first, falling back to
`idx_server_samples_ts` only for servers or hours without rollup counts / the
new online columns; the inbound count
walks the `server_id` prefix of `idx_nodes_server_created`. Regression tests live
in `crates/domain/tests/query_plan.rs`
(`public_status_detail_aggregates_use_the_sample_time_index`,
`inbound_counts_use_the_nodes_server_index`) and in
`repo::server_metrics::tests` (rollup counts, backfill and consistency).
These tests assert the query plans above; the detail-only raw queries still use
`idx_server_samples_ts`.

### `null` 语义 / `null` semantics

**`null` 表示「没有数据」，`0` 表示「有数据且确实是 0」。两者绝不能混用。**

以下情况对应桶是 `null`：

- 该桶没有任何在线采样（空库、服务器还没采样、全部离线）；
- 在线采样存在，但速率列全为 NULL：旧 Agent 未上报网卡计数、首次心跳只有
  基线、计数回绕被丢弃；
- 在线采样存在，但延迟列全为 NULL：旧 Agent 不上报延迟，或本轮探测失败。

详情字段的 `null`：

- `outage_minutes_24h`：最近 24h **没有任何采样** → `null`（未知）；有采样且
  全程在线 → `0`。
- `buckets_7d`：某个自然日没有采样 → 该日 `online_ratio: null`、
  `samples: 0`，不补 0。
- `buckets_7d_6h`：某个 6 小时段没有采样 → 该段 `online_ratio: null`、
  `samples: 0`；有采样但全程离线是 `0.0`，两者不混用。
- `series_24h`：某小时没有**在线**采样，或在线采样里对应列全为 NULL → `null`；
  只有离线采样的小时整桶为 `null`（不沿用掉线前旧值），有在线采样且值为 0 才是 `0`。
- `metrics_24h`：桶内没有任何**在线**采样，或该列在桶内全为 NULL → 对应项
  `null`；`cpu_percent` / `load1` / `rx_bps` / `tx_bps` / `conn_count` /
  `process_count` 只聚合 `online = 1` 的采样，离线桶保持 `null`，不沿用掉线前
  残值；`mem_*` / `disk_*` 仍按 `COALESCE` 口径聚合。未知值不会被改写成 0。
- `first_seen_at`：`created_at` 为 0 / 未知 → `null`。
- `inbound_count` **永远是数字**：0 个启用入站是确定事实，不用 `null`。

前端据此画缺口 / 显示 `—`，不画 0 值的点。旧 Agent（无 `rx_bps` /
`latency_ms`）不会让任何序列出现 `0`。

English: `null` means "no data" and `0` means "data exists and is really zero".
`outage_minutes_24h` is `null` only when the server has no samples in the last
24h; a server with samples that stayed online is `0`. Empty days in `buckets_7d`
get `online_ratio: null` with `samples: 0`; empty six-hour segments in
`buckets_7d_6h` do the same, while a segment with samples that was fully offline
is `0.0` and a fully online one is `1.0`. Hours without data in
`series_24h` stay `null`. `first_seen_at` is `null` when `created_at` is unknown.
`inbound_count` is always a number because "zero enabled inbounds" is a fact.
`metrics_24h` items are `null` for a bucket with no samples or a column that is
entirely NULL; unknown CPU / load / NIC rate / connection / process values are
never rewritten to 0. The CPU, load, NIC-rate, connection and process series
only aggregate `online = 1` samples.

### 缓存 / Cache

列表与详情共用**同一份**进程内快照，有效期 **30 秒**。一次聚合同时产出：

1. 列表响应（`servers` / `groups` / `summary` / 全局 `series`，不含
   `series_24h`）；
2. `server_id → series_24h` 的映射（只含公开可见的服务器）。

两者一起写、一起失效，所以不会出现「列表是新的、详情是旧的」。详情命中缓存
时只做一次 1000 行里的查找，不再打库聚合；缓存过期后的第一次详情请求会做一次
与列表相同的完整聚合，然后重新缓存。开关 `public_status_enabled = 0` 的判断在
缓存之前，关闭后列表与详情都立即 404（即使有旧缓存）；白名单 / 费用可见性
变更时写路径会清空缓存，改动立刻生效，不会等 30 秒 TTL。`metrics_24h` **不在
快照里**：只有总开关打开时才按当前 24h 窗口现算，两个开关保存后同样清空公开
缓存，所以开关与时间窗都立即生效。

English: the list and the detail share **one** in-process snapshot with a
30-second TTL. A single aggregation produces both the list payload and a
`server_id → series_24h` map, so the list can never be newer than the detail.
A cache hit for the detail does one lookup in the 1000-row array instead of
re-aggregating; the first detail request after expiry performs the same full
aggregation as the list and re-caches it. The `public_status_enabled = 0` check
runs before the cache (both endpoints 404 immediately), and whitelist / billing
visibility writes flush the cache instead of waiting for the TTL. `metrics_24h`
is **not** part of the snapshot: when the master switch is on it is aggregated
over the current 24h window on every detail request, and saving either switch
also flushes the public snapshot, so switches and the time window apply
immediately.

### ETag / 304

列表、详情与资源趋势（metrics）这三个公开只读 GET 都返回
`Cache-Control: no-cache` 与**强 ETag**，并支持 `If-None-Match`：

- 列表的 ETag 在聚合时对**列表响应的序列化字节**算一次，跟着 30 秒快照一起
  缓存；快照不重建，ETag 就不变。
- 详情的 ETag 对**最终响应字节**（含每次现算的 `metrics_24h`）计算；请求内容
  未变化时才会命中 304。
- metrics 的 ETag 对最终序列化字节计算；它每次现算，但同一时间桶内字节稳定，
  未变化时同样可以 304。
- 命中返回 `304 Not Modified`，**body 为空**；`ETag` 与 `Cache-Control: no-cache`
  仍保留。浏览器因此会在下次请求带 `If-None-Match` 重新验证，而不是每次重传
  JSON。限流在路由层、缓存命中判断在 handler 内，304 不会绕过任何一层。
- 只有这三个成功的公开只读响应使用 `no-cache`；公开接口的错误响应（404 / 429 /
  503）以及其它带认证或副作用的 `/api/` 响应仍是 `no-store`，浏览器不会缓存
  错误或私密数据。
- ETag 用 FNV-1a 64 位 + 长度生成，跨进程稳定；主控重启不会让客户端缓存
  全部失效。

English: the list, detail and resource-trend (`metrics`) public read-only GET
endpoints all return `Cache-Control: no-cache` plus a **strong ETag** and honour
`If-None-Match`. The list ETag is computed once over the serialized list bytes
when the snapshot is built and cached with the 30-second snapshot; it stays
stable while the snapshot is reused. The detail ETag covers the final response
bytes, including the per-request `metrics_24h`, so a 304 only happens when
nothing changed. The metrics ETag covers the final serialized bytes; metrics is
recomputed on every request, but its bytes are stable within the same time
bucket, so an unchanged response can still be a 304. A match returns
`304 Not Modified` with an **empty body** while keeping `ETag` and
`Cache-Control: no-cache`, so browsers revalidate with `If-None-Match` instead
of downloading the JSON again. Only successful responses of these three public
read-only endpoints use `no-cache`; public error responses (404 / 429 / 503) and
other `/api/` responses with authentication or side effects stay `no-store`, so
errors and private data are never cached. Rate limiting runs at the route layer
and the cache lookup inside the handler, so a 304 bypasses neither. The hash is
FNV-1a 64 plus length, stable across processes, so a master restart does not
invalidate every client cache.

### 限流与单飞 / Rate limiting and single-flight

这一节是防刷（S1）与缓存击穿（S2）的行为契约，**只影响匿名公开读取**：
管理端接口 `/api/v1/public-status/*`（白名单）仍走鉴权，不受这里的限流约束。

#### 公开读取限流 / Public read rate limit

| 项 | 值 |
|---|---|
| 覆盖接口 | `GET /api/v1/public/status`、`GET /api/v1/public/status/{id}`、`GET /api/v1/public/ws` 的 Upgrade（**共用同一个桶**；长连接本身不计次） |
| 维度 | 客户端 IP（复用 `ClientAddr`：XFF 信任边界 + IPv4-mapped 归一 + IPv6 `/64` 聚合） |
| 默认阈值 | 每 IP **每分钟 60 次** |
| 超限响应 | `429`，`code = public_status.rate_limited`，`params.retry_after_secs`，响应头 `Retry-After`（秒，`1..=60`） |
| 窗口 | 固定 60 秒；窗口一过计数归零，**不会**因为继续请求而延长 |
| 状态 | 进程内计数，主控重启即清零（与登录/认证失败限流同一取舍） |

**为什么健康检查不限流**：`/api/v1/health` 与 `/api/v1/ready` 是监控探针，通常按秒级轮询；
把它们和公开页塞进同一个桶，会让「面板被刷」直接变成「监控误报」。`health` 只做一次
内存检查、`ready` 只做短超时只读数据库探测、都不打库聚合，保护它们的收益远小于误伤成本。
**故 `health` / `ready` 不参与公开读取限流**。订阅入口 `/api/v1/sub/{short_code}` 也不在本限流范围内——它有自己的
独立 IP 桶（`subscribe.rate_limited`，默认同样每分钟 60 次）用于挡短码枚举，
两份额度互不消耗，见 [SUBSCRIBE.md](SUBSCRIBE.md#40-短码与限流--short-code-and-rate-limiting)。
公开 WS 的 Upgrade 计入公开读取额度（每次升级 1 次，
之后长连接不再计数），但它的连接上限 / 空闲超时 / 写超时是另一套独立的保护，
见上文「实时速率 WebSocket」。

限流在 handler **之前**执行：被 429 的请求不读设置、不碰缓存、更不会触发聚合，
这正是它要挡掉的成本。

**与认证失败限流完全分开**：公开读取数的是「读得多」，认证失败（Bearer /
Agent Hello / 登录）数的是「凭据错」。两张表互不写入——把公开页读爆不会让
登录或 Bearer 被 429，撞库失败也不会消耗公开页的额度。公开读取**没有锁定
状态**：不存在「被锁 N 分钟」，只有「本分钟剩余 0 次」。

**绕过测试**：`X-Forwarded-For` 的伪造第一跳不生效（只采信右侧真实地址，
信任边界见 [DEPLOY.md](DEPLOY.md) 的 XFF 一节）；`::ffff:1.2.3.4` 与
`1.2.3.4` 共用桶；IPv6 同一 `/64` 内的地址轮换共用桶；列表与详情互不赠送额度。

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` | `60` | 每 IP 每分钟读取上限（正整数）。空串 / `0` / 负数 / 非数字 / 带单位一律视为非法，**回落 60** 并打一条 warn——配置写错时应该退回安全默认，而不是关掉限流。 |

English: the list, the detail, and the WebSocket Upgrade at
`/api/v1/public/ws` share **one** per-IP bucket (60 requests per minute by
default; only the Upgrade counts, not the long-lived socket). Exceeding it
returns `429` with `code = public_status.rate_limited`,
`params.retry_after_secs` and a `Retry-After` header (1–60 seconds). It is a fixed 60-second window: the counter resets when
the window ends and is never extended by hammering. Counters live in process
memory and reset on restart (same trade-off as the login/auth-failure limiters).

`/api/v1/health` and `/api/v1/ready` are deliberately **not** rate-limited: they are the monitoring
probes, polled every few seconds, and folding them into the same bucket would turn
"the page is being hammered" into "monitoring is down". `/health` only performs an
in-memory check and `/ready` only runs a short read-only DB probe; neither aggregates the database, so the protection is worth
less than the false alarms. The rate limit runs **before** the handler: a 429
request never loads settings, never touches the cache and never triggers an
aggregation — that is the cost it exists to prevent.

The table is completely separate from the auth-failure limiter (Bearer / Agent
Hello / login): reading the public page heavily never locks out login or
Bearer, and credential stuffing never consumes the public read budget. The WS
Upgrade counts once here, while its concurrency caps, idle timeout and write
timeout are the separate protections described under "Real-time rate
WebSocket" above. There is
no lockout state here — only "0 requests left in this minute".

The subscription endpoint `/api/v1/sub/{short_code}` is **not** part of this
bucket either: it has its own independent per-IP limiter
(`subscribe.rate_limited`, 60 per minute by default) to slow down short-code
enumeration. The two budgets never consume each other; see
[SUBSCRIBE.md](SUBSCRIBE.md#40-短码与限流--short-code-and-rate-limiting).

Forged `X-Forwarded-For` first hops do not bypass the limit (only the rightmost
real address is trusted; see the XFF section of [DEPLOY.md](DEPLOY.md));
`::ffff:1.2.3.4` shares the bucket with `1.2.3.4`; addresses inside one IPv6
`/64` share a bucket; the list and the detail do not grant each other extra
budget. `PIERWAVE_PUBLIC_RATE_LIMIT_PER_MIN` overrides the threshold; any
invalid value (empty, `0`, negative, non-numeric, with a unit) falls back to the
default `60` and logs a warning.

#### 单飞重建 / Single-flight rebuild

30 秒缓存过期或冷启动时，**同一时刻只有一个请求**真正聚合（1000 台约 500ms），
其余请求等它把快照写进缓存后直接复用：

1. 缓存命中 → 直接返回，不加锁；
2. 未命中 → 取一把 `tokio::sync::Mutex` 单飞锁（**不是**阻塞锁，不跨 `.await`
   持 `std::sync::MutexGuard`）；
3. 拿到锁后再看一次缓存：前一位重建者可能刚好写完 → 记为「等待命中」，直接复用；
4. 仍然没有 → 由持有者聚合、写缓存、释放锁。

**失败与超时语义**：

| 情况 | 行为 |
|---|---|
| 聚合失败 | 错误原样返回给 leader，**不缓存错误**；锁随 guard 释放，下一次请求重新尝试（不会被一次失败卡 30 秒）。 |
| 等待者等锁超过 **5 秒** | 返回 `503`，`code = public_status.overloaded`，`params.retry_after_secs = 1`；**不各自重算**（那正是缓存击穿本身）。 |
| leader 写缓存后 | 排队的等待者依次拿到同一份结果，不再聚合。 |

5 秒远大于 1000 台冷缓存的重建耗时（约 500ms），只有数据库卡死这类异常才会
触发 503。这段等待窗口不额外读取数据库，也不持有任何 `std` 锁。

**指标（只记日志，不接 Prometheus）**：`PublicStatusCache` 在进程内累计
`rebuilds`（真实聚合次数）、`waited_hits`（等到锁后复用结果的次数）、
`wait_timeouts`（503 次数）与 `failures`（聚合失败次数）。每次重建成功打一条
`info` 日志 `公开状态页快照已重建 / public status snapshot rebuilt`，带
`rebuilds` / `waited_hits` / `elapsed_ms`；等待命中打 `debug`；聚合失败打 `warn`；
等待超时打 `warn`。并发回归：20 个并发请求只允许 1 次重建（单元测试与 HTTP
测试各一份），见 `crates/master/src/state.rs` 与 `crates/master/src/app.rs`。

English: when the 30-second snapshot expires (or on cold start) only **one**
request actually aggregates (~500ms at 1000 servers); the rest wait for that
result and reuse it. Cache hits take no lock. A miss takes a
`tokio::sync::Mutex` single-flight lock (never a blocking lock; a
`std::sync::MutexGuard` is never held across `.await`), re-checks the cache once
the lock is acquired (a "waited hit" reuses the previous builder's result), and
otherwise builds, stores and releases.

A failed aggregation returns the error to the leader and is **not cached**; the
guard is released so the next request retries instead of being stuck for 30
seconds. A waiter that cannot get the lock within **5 seconds** gets `503`
`public_status.overloaded` with `params.retry_after_secs = 1` instead of
recomputing (recomputing is exactly the cache stampede this prevents). 5
seconds is an order of magnitude above the ~500ms cold rebuild at 1000 servers,
so only a stuck database triggers it. Log-only counters (`rebuilds`,
`waited_hits`, `wait_timeouts`, `failures`) are kept in the cache; a successful
rebuild logs `info` with `rebuilds` / `waited_hits` / `elapsed_ms`, waited hits
log at `debug`, failures and wait timeouts at `warn`. Regression tests assert
that 20 concurrent requests trigger exactly one rebuild, both at the cache layer
and through HTTP.

### 快照预序列化 / Pre-serialized snapshot

列表快照在**聚合完成时只序列化一次**，把最终 JSON 字节、强 ETag 与详情接口
需要的 `Value` 一起放进 `PublicStatusSnapshot`：

- 热请求直接克隆缓存的 `Bytes`（只增加引用计数，不复制 payload），不再
  `serde_json::to_vec`，也不再重算 ETag；`If-None-Match` 命中仍返回 304 空 body。
- `Value` 从同一份字节解析出来，详情接口的 `server` 查找不会为了构造
  `Value` 再序列化一遍。
- 快照变化 / 白名单 / 开关失效时三者一起重建、一起失效，ETag 与响应体始终
  覆盖同一份字节。
- 回归测试断言：响应体等于缓存字节、ETag 等于缓存 ETag、第二次热请求的
  `Bytes` 指针与第一次相同（没有重建快照）。

English: the list snapshot is serialized **once** when aggregation finishes; the
final JSON bytes, the strong ETag and the `Value` used by the detail endpoint are
stored together in `PublicStatusSnapshot`. A warm request clones the cached
`Bytes` (reference-count bump, no payload copy) and never calls
`serde_json::to_vec` or recomputes the ETag; an `If-None-Match` hit still returns
a body-less 304. The `Value` is parsed from those same bytes, so the detail
endpoint's `server` lookup does not serialize a second time. Snapshot
invalidation rebuilds / invalidates all three together, so the ETag and body
always cover the same bytes. The regression test asserts the response body
equals the cached bytes, the ETag equals the cached ETag, and the second warm
request reuses the same `Bytes` pointer.

### gzip 压缩 / gzip compression

全站 JSON 响应（含公开状态页、MCP、订阅、管理端接口）启用 gzip：

- 客户端发送 `Accept-Encoding: gzip` 时，响应带 `Content-Encoding: gzip` 与
  `Vary: Accept-Encoding`（后者保证反代 / CDN 不会把压缩版发给不支持的客户端）；
- 不压缩**已经压缩过的二进制**：`application/octet-stream`（`/api/agent/download/*`、
  `/api/agent/install/*`、`/api/agent/release/*` 下发的 Agent 二进制）、`application/zip`、
  `application/gzip`；图片、SSE、gRPC 与小于 32 字节的响应也跳过；
- 压缩是传输层优化，不改变 JSON 内容：解压后与不压缩的响应逐字节一致；
- 注册在路由最外层（`CompressionLayer`），静态资源里的 HTML / JS / CSS 同样
  受益；`Vary` 由中间件自动补齐，不需要每个 handler 自己写。

English: gzip is enabled for every JSON response on the router (public status,
MCP, subscriptions, admin APIs) via a single outer `CompressionLayer`.
Responses carry `Content-Encoding: gzip` and `Vary: Accept-Encoding` when the
client sends `Accept-Encoding: gzip`. Already-compressed binaries are skipped:
`application/octet-stream` (the agent binary downloads), `application/zip`,
`application/gzip`, plus images, SSE, gRPC and responses under 32 bytes.
Compression never changes the decompressed JSON — it is byte-for-byte identical
to the identity response.

### 1000 台基线（拆前 / 拆后、压缩前后）/ Baseline at 1000 servers

测量方法：临时 SQLite，1000 台服务器，每台填满白名单字段（UUID、中文名、国家、
分组、费用字段）、24 个小时桶（每小时 2 条采样，`online_ratio` 出现 0 / 0.5 / 1）、
7 个自然日桶、28 个 6 小时桶（7 天 × 4 段各一条采样）；响应体是 gzip 前的原始
JSON 字节数。耗时是本机 loopback、debug 构建；历史两行取 15 轮热缓存（30 秒缓存
命中）的 p50，「当前」行取 `payload.rs` 回归测试的冷缓存 3 轮与热缓存单次值。
复跑：`scripts/bench-public-status.sh`（造数与 curl 都在脚本里），单元级的
冷缓存回归见 `crates/master/src/routes/public_status/payload.rs`。

| 场景（1000 台） | 列表原始体积 | 每台 | gzip 后 | 每台 | gzip 比例 |
|---|---|---|---|---|---|
| **拆前**：列表含 `series_24h` | 2,953,262 B（2.82 MB） | 2953 B | 280,950 B¹ | 281 B | 9.5% |
| **拆后**：列表不含 `series_24h` | ≈2,019,000 B（1.93 MB） | 2019 B | ≈40,900 B | 41 B | 2.0% |
| **当前**：拆后 + `buckets_7d_6h`（28 项） | ≈4,025,000 B（4.02 MB） | 4219 B | ≈86,800 B（86.8 KB） | 89 B | 2.1% |
| **详情**（单台，含 24 点趋势与 28 个 6 小时桶） | ≈5,100 B | 5100 B | ≈1,300 B | 1300 B | 25.0% |

¹ 拆前服务端还没有 `CompressionLayer`；这一列是把同一份响应体用 gzip level 6
压缩得到的对照值，不是当时线上实际发出的字节数。

`buckets_7d_6h` 的 28 项每项 4 个字段，给列表增加了约 **2.2 KB/台**（2019 →
4219 B）；gzip 比例仍是 2% 量级，因为 28 个段的时间戳在每台服务器上完全相同，
结构高度重复。合成数据里每台服务器的桶时间戳完全相同、`online_ratio` 只有
0 / 0.5 / 1 三种值，gzip 会比真实数据更乐观（真实库里每台的可用率是采样的分数，
序列各不相同）。拆前那一行包含逐台变化的速率数值，压缩率反而更接近真实；当前
这一行的 2.1% 应当理解为「结构高度重复时的下界」，真实数据会略高，但量级不变。

| 场景 | 冷缓存耗时 | 热缓存 p50（identity） | 热缓存 p50（gzip） |
|---|---|---|---|
| 列表（拆前） | 663 ms | 92 ms | —（未启用） |
| 列表（拆后） | 635 ms | 72 ms | 106 ms |
| 列表（当前，含 6 小时桶） | ≈850 ms | ≈134 ms² | —（未单独计时） |
| 详情（拆后） | 19 ms³ | 18 ms | 18 ms |

² 这是 `payload.rs` 回归测试在本机的单次热缓存值，不是 15 轮 p50；机器负载不同
会浮动。6 小时桶只多一条命中同一 `idx_server_samples_ts` 窗口的 `GROUP BY`，
查询仍是 7 天窗口内的一次聚合，没有 N+1。
³ 这个 19 ms 是在列表刚把共享快照填好之后测的；缓存完全为空时，详情会做一次
与列表相同的完整聚合（与列表冷缓存同一量级，≈0.6 s），然后重新缓存 30 秒。

怎么读这张表：

- **拆分的收益在响应体**：拆分当时列表字节数下降 32%，gzip 后下降 85%。冷缓存
  耗时几乎不变，因为 `series_24h` 所在的 `hourly_series_all` 查询同时产出
  `outage_minutes_24h`（同一条 SQL），列表仍然需要它——拆走的是「列表不该承载
  的字段」，不是这次聚合。
- **6 小时桶的代价在体积、不在查询**：28 个段让列表从 2019 B/台涨到 4219 B/台
  （gzip 后 41 → 89 B/台），但查询只是同一 7 天窗口上的另一次 counts 聚合：
  有 rollup 时扫 5 分钟行，缺失时才回退原始表；换来的是一天内的 4 段可用率，
  前端不必自己切分日桶。
- **7 天聚合与 24h 趋势已不扫 1 分钟原始表**：迁移 0082 / 0083 之后，
  `uptime_all` / 日桶 / 6h 桶 / 24h 小时桶 / `series_24h` 都优先读 rollup
  （7d 读 5m 行，24h 趋势读 60m 行）；1000 台 release 下「7d 快路径 + 24h
  趋势」总重建低于 5 秒，性能读数见 [PERF.md](PERF.md) 的「公开状态页
  rollup」。`metrics_24h` 与新的 `/metrics` 的 1h / 6h / 24h 仍按设计读原始
  5 分钟桶；`/metrics` 的 7d / 30d 分别读 60m / 5m rollup。
- **gzip 的收益在传输**：4 MB → 87 KB。本机 loopback 上压缩的 CPU 成本会让热缓存
  p50 从 72 ms 涨到 106 ms（拆后、2 MB 时的测量；debug 构建），但真实网络的
  4 MB 传输远不止几十毫秒；客户端带 `Accept-Encoding: gzip` 即可。
- **详情很轻**：命中共享缓存时是 1000 行里的一次查找（约 19 ms），不会再打库聚合。
- 体积是「所有白名单字段都填满」的上界；真实库里字段为空（`null`）只会更小。
  回归阈值取 **4.7 KB/台**（实测 4219 B/台 + 约 11% 余量），见 payload 测试。

English: baseline measured on a temporary SQLite database with 1000 servers, all
whitelist fields populated, 24 hourly buckets (two samples per hour, so
`online_ratio` takes 0 / 0.5 / 1), 7 daily buckets and 28 six-hour buckets (one
sample per day × segment). Sizes are raw JSON bytes; timings are loopback
debug-build. The historical rows use a 15-request warm-cache p50; the current
row uses the `payload.rs` regression test (three cold runs, one warm request).
Splitting `series_24h` out of the list removed 32% of the payload (85% after
gzip) at the time, while cold latency stayed the same, because
`hourly_series_all` also produces `outage_minutes_24h` which the list still
needs. The new 28 six-hour buckets add about 2.2 KB per server (2019 → 4219 B;
41 → 89 B after gzip) but only one more indexed `GROUP BY` over the same
seven-day window — no N+1. gzip still compresses the list to ~2% of its raw size
because the segment timestamps are identical across servers; real data with
per-server fractions compresses slightly less, but the order of magnitude holds.
The 24-hour trend also reads the 60-minute rollup after migration `0083`, so the
7-day fast path plus the 24-hour trend rebuild in under 5 seconds at 1000 servers
in release; `metrics_24h` and the new `/metrics` 1h / 6h / 24h ranges still read
raw five-minute buckets by design, while `/metrics` 7d / 30d read 60m / 5m
rollups. The detail request is a single lookup on the shared snapshot once
warm (~19 ms). The regression budget is 4.7 KB per server (measured 4219 B + ~11%);
the test lives in `crates/master/src/routes/public_status/payload.rs`. Reproduce
with `scripts/bench-public-status.sh`.

### 260 台 × 7 天实测 / 260-server full-week benchmark

`crates/master/src/routes/public_status/payload.rs` 里的
`public_status_260_servers_full_week_snapshot_bench` 是可手动复跑的 release
基准：260 台服务器 × 7 天 × 1440 = **262 万条 1 分钟采样**，先跑一轮 rollup
（169 个 1 小时块），再测冷 / 热请求。复跑：

```bash
CARGO_HOME=$PWD/.cargo-home cargo test --release -p pierwave-master \
  public_status_260_servers_full_week -- --ignored --nocapture
```

| 场景（260 台） | 读数 |
|---|---:|
| 冷缓存（60m/5m rollup 快路径，release） | **≈162 ms** |
| 热缓存 p50 / max（20 次） | **≈2.2 ms / <4 ms** |
| 无 rollup 回退原始表（升级首轮 / 调度器停摆） | **7.02 s** |
| 列表 payload / gzip 后 | **≈1.29 MiB / ≈25 KB（gzip）** |

- 目标「260 台冷重建 < 1.5 s、热请求 < 20 ms」在 release 下达成（冷 ≈162 ms、
  热 p50 ≈2.2 ms）。
- 7.02 s 是没有 rollup 时的全量原始表回退读数，正是 60m / 5m 快路径要避免的
  量级；稳态运行由 rollup 调度器维持，升级后的首轮回填在后台按小时块完成，
  不阻塞心跳与流量写入。
- payload 与 gzip 读数来自同一份 260 台、7 天全字段数据；gzip 是
  `CompressionLayer` 同级别的压缩结果。

English: the `public_status_260_servers_full_week_snapshot_bench` in
`crates/master/src/routes/public_status/payload.rs` is a manual release
benchmark: 260 servers × 7 days × 1440 = **2.62M one-minute samples**, one
rollup round (169 one-hour chunks), then cold / warm requests. Cold rebuild with
the 60m / 5m rollup fast path is **≈162 ms**, warm cache p50 / max over 20
requests is **≈2.2 ms / <4 ms**, the no-rollup raw fallback (first upgrade
round / stalled scheduler) is **7.02 s**, and the list payload is
**≈1.29 MiB** raw / **≈25 KB** gzip. The < 1.5 s cold and < 20 ms
warm targets are met in release. The 7.02 s figure is the full raw-table
fallback that the 60m / 5m fast paths exist to avoid; steady state is maintained
by the rollup scheduler, and the post-upgrade backfill runs in the background in
one-hour chunks without blocking heartbeats or traffic writes.

### 隐私边界 / Privacy boundary

公开页字段本身即白名单。本次新增的字段里：

- `inbound_count` **只有数量**，不返回协议、端口、tag、名称、地址或配置；
- `series_24h` 只有这台服务器自己的聚合数值，不包含任何服务器标识；
- `metrics_24h` 只有桶起点与 CPU / 负载 / 内存 / 硬盘 / 网卡速率（可选连接数 /
  进程数）的平均值，不含地址、token、进程名或进程列表；`load1` / `rx_bps` /
  `tx_bps` 与公开当前值（`server.load1`、`server.net_rx_bps` / `net_tx_bps`）
  及 `series_24h` 的速率是同一批指标，没有新增敏感字段；
- `/metrics?range=...` 只是同一批指标的 1h / 6h / 24h / 7d / 30d 历史切片：
  桶起点 + 聚合值，字段名与单位不变；不含地址、token、进程名、进程列表、
  用户名或任何其它设置；
- `buckets_7d` 只有日期、可用率与样本数；
- `buckets_7d_6h` 只有日期、段起点、可用率与样本数；
- 查询 `nodes` 时只 `SELECT server_id, COUNT(*)`，不把节点的其它列读进内存。

公开响应仍然不含服务器地址（`address`）、token、用户名、套餐、证书，也不含
逐节点明细。

English: the public payload is an allow-list. `inbound_count` is only a count;
`series_24h` carries this server's aggregates and no identifiers; `metrics_24h`
adds only bucket timestamps plus averaged CPU / load / memory / disk / NIC rate
(and, when explicitly enabled, connection and process counts) with no address,
token, process name or process list. Its `load1` / `rx_bps` / `tx_bps` are the
same metrics already exposed as current values (`server.load1`,
`server.net_rx_bps` / `net_tx_bps`) and hourly rates (`series_24h.rate_*`), so
no new sensitive data is introduced; the `/metrics?range=...` endpoint is just
the same metrics sliced over 1h / 6h / 24h / 7d / 30d — bucket starts plus
aggregates, same names and units, and no address, token, process name, process
list, username or other setting; `buckets_7d` only has day/ratio/samples,
and `buckets_7d_6h` only adds the segment start timestamp to that set. The nodes
query selects just `server_id, COUNT(*)`. Addresses, tokens, users, packages,
certificates and per-node details are still never exposed.

### 与计费无关 / Display only — not billing

- `series` 里的速率是**网卡链路速率**，只用于展示。**不参与计费、不参与配额、
  不触发期望态下发。**
- 计费仍走 Xray 计数器与转发规则的 `last_traffic_*` / `forward_traffic_daily`，
  两套数据互不影响。
- 采样行保留 7 天（每轮写入顺带清理更早的行）；公开页只读最近 60 分钟。

English: rates in `series` are NIC link rates for display only. They never feed
billing, quotas, or desired-state dispatch. Billing keeps using the Xray and
per-forward cumulative counters. Sample rows are retained for 7 days and pruned
on write; the public page only reads the last 60 minutes.

### 存储与迁移 / Storage and migrations

- `server_samples` 由迁移 `0018` 创建，每 1 分钟一行（迁移后采样间隔从 5 分钟
  改为 1 分钟），主键 `(server_id, ts)`；
  `idx_server_samples_ts` 覆盖本接口的时间窗查询。
- 迁移 `0084` 给采样行追加 `sample_secs`（`INTEGER NOT NULL DEFAULT 300`）：
  存量行由默认值标成 300 秒，新 `record_round` 写 60。中断分钟按它加权，
  这样升级首日 24h 窗口混着旧 5 分钟行与新 1 分钟行时不会低估。同一迁移给
  `server_metric_rollups` 追加 `offline_secs`（`INTEGER NOT NULL DEFAULT 0`），
  5m / 60m 行都写；旧 rollup 行先视为「时长未知」，由下一轮 rollup 从原始表
  回填。迁移只追加列与一个部分索引，不改历史迁移文件。
- 迁移 `0085` 给 `server_metric_rollups` 追加 `load1_online`（桶内在线采样的
  `AVG(load1)`，5m / 60m 都写；60m 按 5m 行的 `online_samples` 加权）。它只
  服务公开 7d / 30d 趋势；管理端 `load1` 仍读 0080 的「全部采样」列，口径
  不变。迁移把 7 天原始保留期内的旧 rollup 行标成 `metrics_version = 2`，
  下一轮 rollup 按 1 小时块回填；更早的行保持 `NULL`，公开趋势在缺列时按桶
  回退原始表。
- `servers.public_visible` 由迁移 `0064` 加入（`INTEGER NOT NULL DEFAULT 1`）：
  只追加一列，存量服务器默认公开；公开页在 SQL 与内存两处按它过滤。
- `server_samples.latency_ms` 由迁移 `0020` 加入，`rx_bps` / `tx_bps` 由 `0053`
  加入；采样任务（`repo::server_samples::record_round`）每轮一起写入。
- `series` 与 6 个详情字段（含 `buckets_7d_6h`）**都不需要新迁移**：它们是对
  已有列的只读聚合。`first_seen_at` 用 `0018` 之前就存在的 `servers.created_at`；
  `inbound_count` 用 `nodes.enabled`；历史行没有对应值时自然是 `NULL`，接口
  按 `null` 返回。
- `metrics_24h` 同样**不需要新迁移**：两个开关只是 `settings` 表的 key/value，
  数据直接聚合 `server_samples`（`cpu_percent` / `conn_count` /
  `process_count` 来自迁移 `0079`，`load1` 来自 `0018`，`rx_bps` / `tx_bps`
  来自 `0053`）；不读写 `server_metric_rollups`。采样任务对离线行只写
  `online = 0`，CPU / 连接数 / 进程数写 `NULL`；读路径再按 `online = 1`
  过滤 CPU / 负载 / 速率 / 连接数 / 进程数，升级前留下的离线残值也不会进入
  公开曲线。
- 新的 `/metrics` 范围接口：1h / 6h / 24h 仍只读 `server_samples`；7d 读 60m
  rollup、30d 读 5m rollup，缺桶回退原始表。它复用迁移 `0083` 的在线速率 /
  延迟列和迁移 `0085` 的在线负载列，**没有新增表或查询参数之外的输入**；
  `range` 只接受固定枚举，客户端不能传任意窗口 / 步长。
- 拆分列表 / 详情、启用 gzip 都**不需要迁移**：前者只改响应形状，后者是路由层
  中间件。
- 迁移 `0065` 是一次**数据修复**（不是结构变更）：把历史上「只有价格没币种」或
  「只有币种没价格」的单边行整组清成 `NULL`，成对行保留。写路径
  （`BillingMeta::validated`）本来就拒绝单边组合，所以这些行只可能来自旧版本 /
  手工改库。迁移只 `UPDATE` 这两列，可重复执行；同行的 `paid_until` /
  `billing_cycle` 不受影响。
- 迁移 `0067` 新增 `billing_cycle_count` / `billing_cycle_unit` 两列，并把
  `billing_cycle` 的三种旧值回填成 `1 + month/year/once`；旧列保留为只读派生
  镜像，写路径同时维护三列，旧客户端与旧备份继续可用。
- 采样行保留 7 天，正好覆盖 `buckets_7d` 与 `buckets_7d_6h` 的窗口（最早一段
  是 6 天多以前的 UTC+8 00:00，仍在保留期内）；更早的行在写入时清理。

English: `server_samples` was created by migration `0018`; it now holds one row
per minute (the sampler interval changed from five minutes to one), with
`latency_ms` added by `0020`, `rx_bps` / `tx_bps` by `0053`, and
CPU / conn / process by `0079`; the sampler writes them together. Migration
`0084` adds `sample_secs` (`INTEGER NOT NULL DEFAULT 300`): existing rows are
marked 300 seconds by the default and new `record_round` rows write 60. Outage
minutes weight by it, so the first-day 24-hour window that mixes legacy
5-minute rows with new 1-minute rows never under-reports. The same migration
adds `offline_secs` (`INTEGER NOT NULL DEFAULT 0`) to `server_metric_rollups`
on both 5m and 60m rows; legacy rollup rows are treated as "duration unknown"
and backfilled from raw samples by the next rollup round. It only appends
columns and one partial index; earlier migration files are untouched.
Migration `0085` adds `load1_online` to `server_metric_rollups` (bucket
`AVG(CASE WHEN online = 1 THEN load1 END)`, written on 5m and 60m rows; the
60m row weights by the 5m rows' `online_samples`). It only serves the public
7d / 30d trend; the admin `load1` keeps reading migration `0080`'s all-sample
column. Recent rows are marked `metrics_version = 2` for a one-time backfill
from raw samples; older rows stay `NULL` and the public reader falls back to
raw per bucket. The new `/metrics` endpoint reads raw samples for 1h / 6h / 24h,
60m rollups for 7d and 5m rollups for 30d, falling back per bucket; it reuses
the online rate/latency columns from `0083` and the online load column from
`0085`, adds no tables and accepts no arbitrary window or step — `range` is a
fixed enum.
`servers.public_visible` was added by migration `0064`
(`INTEGER NOT NULL DEFAULT 1`): one additive column, existing servers stay
public, and the public page filters by it both in SQL and in memory.
Neither `series` nor the six detail fields (including `buckets_7d_6h`) need a
migration — they are read-only aggregations over existing columns
(`servers.created_at`, `nodes.enabled`). Legacy rows simply have `NULL`. The
list/detail split and gzip
need no migration either (response shape + router middleware). Migration `0065`
is a **data repair**: it resets unpaired `price_cents` / `currency` rows to
`NULL` and keeps complete pairs; the write path already rejects one-sided pairs,
so these rows can only come from older versions or hand-edited databases. It
only updates those two columns (idempotent; `paid_until` / `billing_cycle` are
untouched). Migration `0067` adds `billing_cycle_count` / `billing_cycle_unit`
and backfills the three legacy `billing_cycle` values as `1 + month/year/once`;
the legacy column stays as a read-only derived mirror maintained by the write
path, so old clients and old backups keep working. Samples are retained for 7 days, enough for `buckets_7d` and
`buckets_7d_6h` (the earliest segment starts at UTC+8 midnight six days back,
still inside the retention window); older rows are pruned on write.

### 响应示例 / Example

```jsonc
{
  "panel_name": "Pierwave",
  "generated_at": 1763703499,
  "billing_hidden": false,
  "summary": { "servers_total": 3, "servers_online": 2, "nodes_total": 7,
               "traffic_today": 123456789, "traffic_month": 9876543210,
               "master_country_code": "JP" },
  "servers": [{
    "id": "6f1c...",
    "name": "香港-01",
    "online": true,
    // ... 其余既有白名单字段 ...
    "cpu_percent": 42.5,
    "outage_minutes_24h": 15,
    "first_seen_at": 1763000000,
    "inbound_count": 3,
    "buckets_7d": [
      { "day": "2025-11-15", "online_ratio": 0.9973, "samples": 1440 },
      { "day": "2025-11-16", "online_ratio": 1.0,    "samples": 1440 },
      { "day": "2025-11-17", "online_ratio": null,   "samples": 0   },
      { "day": "2025-11-18", "online_ratio": 0.9832, "samples": 1440 },
      { "day": "2025-11-19", "online_ratio": 1.0,    "samples": 1440 },
      { "day": "2025-11-20", "online_ratio": 0.9990, "samples": 1440 },
      { "day": "2025-11-21", "online_ratio": 1.0,    "samples": 720 }
    ],
    "buckets_7d_6h": [
      // 固定 28 项 = 7 天 × 4 段，最早 → 最新；这里只展示首尾几项。
      { "day": "2025-11-15", "start_ts": 1763136000, "online_ratio": 1.0,    "samples": 360 },
      { "day": "2025-11-15", "start_ts": 1763157600, "online_ratio": 0.9861, "samples": 360 },
      { "day": "2025-11-15", "start_ts": 1763179200, "online_ratio": null,   "samples": 0  },
      { "day": "2025-11-15", "start_ts": 1763200800, "online_ratio": 1.0,    "samples": 360 },
      /* ... 中间 5 天，每天 4 项 ... */
      { "day": "2025-11-21", "start_ts": 1763654400, "online_ratio": 1.0,    "samples": 360 },
      { "day": "2025-11-21", "start_ts": 1763676000, "online_ratio": 1.0,    "samples": 360 },
      { "day": "2025-11-21", "start_ts": 1763697600, "online_ratio": 1.0,    "samples": 360 },
      { "day": "2025-11-21", "start_ts": 1763719200, "online_ratio": 1.0,    "samples": 150 }
    ]
  }],
  "groups": [ /* ... */ ],
  "series": {
    "window_secs": 3600,
    "step_secs": 300,
    "t": [1763700000, 1763700300, 1763700600, 1763700900,
          1763701200, 1763701500, 1763701800, 1763702100,
          1763702400, 1763702700, 1763703000, 1763703300],
    "rate_rx_bps": [null, 118400.5, 131200.0, null, 99000.0,
                    120500.5, 140000.0, 138500.5, null, 126000.0,
                    125400.0, 133300.0],
    "rate_tx_bps": [null, 20400.0, 41200.5, null, 38000.0,
                    45500.0, 50100.5, 48000.0, null, 43000.0,
                    44000.5, 39200.0],
    "latency_ms": [null, 28, 31, null, 27, 29, 33, 30,
                   null, 26, 28, 29]
  }
}
```

详情接口 `GET /api/v1/public/status/{id}` 的响应：

```jsonc
{
  "server": {
    "id": "6f1c...",
    "name": "香港-01",
    // ... 与列表行完全同形的字段，不含 series_24h ...
    "outage_minutes_24h": 15,
    "buckets_7d": [ /* ... 同上 7 项 ... */ ],
    "buckets_7d_6h": [ /* ... 同上 28 项 ... */ ]
  },
  "series_24h": {
    "window_secs": 86400,
    "step_secs": 3600,
    "t": [1763618400, 1763622000, 1763625600, /* ... 共 24 项 ... */ 1763701200],
    "rate_rx_bps": [118400.5, 131200.0, null, /* ... 共 24 项 ... */ 99000.0],
    "rate_tx_bps": [20400.0, 41200.5, null, /* ... 共 24 项 ... */ 38000.0],
    "latency_ms": [28, 31, null, /* ... 共 24 项 ... */ 27]
  },
  "metrics_24h": {                  // 两个开关默认 false；下面展示全开时的形状
    "step_secs": 300,
    "start": 1763618400,
    "t": [1763618400, 1763618700, /* ... 共 288 项 ... */ 1763701500],
    "cpu_percent": [42.5, null, /* ... 共 288 项 ... */ 37.0],
    "load1": [1.24, null, /* ... 共 288 项 ... */ 0.86],
    "mem_used": [1073741824, null, /* ... 共 288 项 ... */ 1145323520],
    "mem_total": [4294967296, null, /* ... 共 288 项 ... */ 4294967296],
    "disk_used": [10737418240, null, /* ... 共 288 项 ... */ 10737418240],
    "disk_total": [107374182400, null, /* ... 共 288 项 ... */ 107374182400],
    "rx_bps": [118400.5, null, /* ... 共 288 项 ... */ 99000.0],
    "tx_bps": [20400.0, null, /* ... 共 288 项 ... */ 38000.0],
    "conn_count": [128, null, /* ... 共 288 项 ... */ 131],
    "process_count": [214, null, /* ... 共 288 项 ... */ 216]
  }
}
```

`metrics_24h` 为 `null`（默认）时表示管理员没有公开资源趋势；`conn_count` /
`process_count` 不存在表示第二个开关关闭。上面示例把它们画出来只是为了说明
全开时的形状。

示例里被 `null` 占据的桶表示「那一轮没有任何在线采样」；`2025-11-17` 的
`online_ratio: null` 表示那天没有采样（不是 0%）。数值只用于说明形状，
不是固定值。速率单位是**字节/秒**，不是 bit/s。
