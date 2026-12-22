# 实时网速与转发链可用率 / Link rate & relay availability

本文说明「当前网速」与「转发链可用率 / 丢包」的数据来源、计算口径和展示边界。
两套都是**只读观测数据**：不写 `traffic_daily` / `forward_traffic_daily`，不参与计费。

This document describes where the "current link rate" and "relay chain availability /
packet loss" numbers come from, how they are computed, and what they do and do not
mean. Both are **read-only observability data**: they never write `traffic_daily` or
`forward_traffic_daily` and **never affect billing**.

## 1. 网速：采集与计算 / Link rate: collection and calculation

- Agent（Linux）读 `/proc/net/dev`，汇总所有**非 `lo`** 网卡的累计收发字节；
  macOS 没有该文件，返回 `None`，心跳照常上报 → 主控显示 `—`。
- 协议 33 起 Agent **每秒**在原有 WebSocket 上发一帧轻量 `NetSample`
  （`{"type":"net_sample","at":...,"rx_bytes":...,"tx_bytes":...}`），与
  **15 秒心跳相互独立**；断线时暂停，重连后从新一次读取重新开始。读取失败
  直接不发帧，绝不发 0。心跳会复用最近 2 秒内的每秒帧，避免同一时刻重复读
  `/proc/net/dev`。
- 心跳仍带 `net_rx_bytes` / `net_tx_bytes` / `net_at`（同一次采集）并**落库**。
  主控保存上一份基线，用「字节差 / 时间差」算速率（字节/秒），写入
  `servers.net_rx_bps` / `net_tx_bps`，并每 1 分钟抄进 `server_samples.rx_bps` /
  `tx_bps`（趋势用）。
- 每秒帧只进入**主控内存聚合器**（`crates/master/src/public_rates.rs`），供
  公开 WebSocket `GET /api/v1/public/ws` 每秒推送；**不写数据库**。参数：
  `elapsed = at - last.at` 必须在 `0.2s..=5s`；计数器回退或越界 → 丢弃本次并
  重置基线；首帧只建立基线；超过 5 秒没有新帧 → 从实时结果移除；算出的单向
  速率超过 1 Tbps（`MAX_PLAUSIBLE_NET_BPS`）按脏数据丢弃，不推假尖峰。只广播
  `public_visible = 1 AND status = 'online'` 的服务器，可见集合缓存 5 秒。
  旧 Agent（协议 < 33）没有每秒帧，公开页的 HTTP 快照继续用 15 秒心跳速率兜底。
- 以下情况**丢弃本次差值**，速率置为 NULL（前端 `—`），绝不写负数或异常峰值：
  - 任一计数器比上一次小（内核重启 / 网卡重置，计数回绕）；
  - 时间差 `<= 0`（同一秒的心跳、系统时钟回拨）；
  - 算出的速率超过 1 Tbps（只可能是脏数据）。
- 第一次上报只建立基线，没有速率；旧 Agent（协议 < 26）没有这三个字段，
  主控保持 NULL。
- 速率是**瞬时值**，不是计费流量：计费继续用 Xray 计数器与转发规则的累计计数器。

English: On Linux the agent reads `/proc/net/dev` and sums the cumulative rx/tx bytes of
all non-`lo` interfaces. macOS has no such file, so the fields stay `None` and the UI
shows `—`. Since protocol 33 the agent also sends a lightweight `NetSample`
(`{"type":"net_sample","at":...,"rx_bytes":...,"tx_bytes":...}`) **once per second**
on the existing WebSocket, independent of the **15-second heartbeat**; sending pauses
while disconnected and restarts from a fresh read after reconnect. A failed read emits
no frame (never 0), and the heartbeat reuses a sample taken within the last 2 seconds
so the file is not read twice at the same instant. The heartbeat still carries and
**persists** `net_rx_bytes` / `net_tx_bytes` / `net_at`; the master keeps the previous
baseline and computes bytes delta / elapsed seconds into `servers.net_rx_bps` /
`net_tx_bps`, copied into `server_samples` every minute for trends. The per-second
frames only feed the **in-memory aggregator** (`crates/master/src/public_rates.rs`)
behind the public WebSocket `GET /api/v1/public/ws` and are **never written to the
database**. It requires `0.2s <= elapsed <= 5s`, discards and rebases on a counter
moving backwards or an out-of-window gap, only records the first frame, and removes a
server after 5 seconds without a frame, and a rate above 1 Tbps
(`MAX_PLAUSIBLE_NET_BPS`) is discarded as dirty data instead of being broadcast
as a fake spike. Only `public_visible = 1 AND status = 'online'`
servers are broadcast, with the visible set cached for 5 seconds. Agents older than
protocol 33 send no per-second frame; the public HTTP snapshot keeps falling back to
the 15-second heartbeat rate. A delta on the heartbeat path is **discarded** (rate set
to NULL, never negative or an absurd spike) when any counter moved backwards (kernel
restart / NIC reset), when the elapsed time is `<= 0`, or when the resulting rate
exceeds 1 Tbps. The first heartbeat only establishes a baseline; agents older than
protocol 26 do not report these fields and the master keeps NULL. The value is
instantaneous and **display-only**; billing still uses the Xray and per-forward
cumulative counters.

### 1.1 公开探针页：速率 + 累计流量 / Public status page: rate + totals

- 公开接口 `GET /api/v1/public/status` 每台服务器返回四个只读字段：
  - `net_rx_bps` / `net_tx_bps`：与管理端同源的当前速率（字节/秒）。
  - `net_rx_bytes` / `net_tx_bytes`：**复用** `servers.net_rx_bytes` /
    `net_tx_bytes` 基线列，也就是 Agent 最近一次心跳的累计收发字节
    （自开机以来、非 `lo` 网卡）。没有另建聚合表：这两列本来就是
    「最近一份累计计数」，速率差分也靠它。
- **口径边界**：累计值是「自开机以来」，不是生命周期总量——服务器重启后
  Agent 的网卡计数归零。卡片 tooltip 写明这一点；不要把它当计费流量或「总流量」。
  没有心跳数据时四个字段都是 `null`，前端显示 `—`，绝不写 0。
- 离线服务器的速率不展示（`servers.net_rx_bps` 是掉线前最后一次算出的值，
  画在「离线」卡上会被读成实时读数）；累计值仍展示，因为那是历史计数。
- 三张迷你图的历史序列在同接口的 `series` 里：12 个 5 分钟桶、缺桶补 `null`。
  字段、窗口边界与聚合口径见 [PUBLIC-STATUS.md](PUBLIC-STATUS.md)。
- 公开页**不显示**价格 / 续费 / 到期：主控没有这些字段，也不在公开白名单里。

English: the public status endpoint exposes `net_rx_bps` / `net_tx_bps` (same
current rate as the admin API) and `net_rx_bytes` / `net_tx_bytes` **reused from the
existing `servers` baseline columns** — the latest cumulative heartbeat counters since
boot (non-`lo` only). No extra aggregation table is added: those columns already hold
the latest cumulative counters used for the rate delta. The total is "since boot", not
lifetime (a reboot resets the agent counters), and the card tooltip says so. Missing
data is `null` (UI `—`), never 0. Offline servers hide the rate (the last value would be
mistaken for a live reading) but keep the cumulative totals. The three mini-chart series live
in the same response as `series`: 12 five-minute buckets with `null` gaps; see
[PUBLIC-STATUS.md](PUBLIC-STATUS.md) for fields, window boundaries, and aggregation. The
public page shows no price / renewal / expiry fields at all.

### 1.2 Top 服务器 sparkline / Top-server sparkline

- `GET /api/v1/overview` 的 `top[]` 每行新增 `server_id` 与 `rates[]`：
  `server_samples` 中最近 **12** 个 1 分钟采样（约 12 分钟），按 `ts` 升序。
- `rx_bps` / `tx_bps` 任一侧为 NULL 的点保留为**缺口**；两侧都为 NULL 的采样点
  不返回（没有速率信息的点对趋势没有意义，也不能画成 0）。
- 没有采样时 `rates` 是空数组；前端有效点 **< 3** 时不画线、显示 `—`。
- 图表只用线型：实线 = 下行（主色），虚线 = 上行（次要文字色）；无坐标轴、
  无 tooltip、无图例，数值仍由同一行的流量 / 负载文字承担。

English: each `top[]` row in `GET /api/v1/overview` now carries `server_id` and
`rates[]`: the last **12** one-minute `server_samples` points (about 12 minutes) in
ascending `ts` order. A NULL on one side is kept as a gap; points with both sides NULL
are omitted (never drawn as zero). No samples yields an empty array, and the frontend
draws nothing (`—`) with fewer than 3 valid points. The mini chart is line-only: solid
= downlink (primary), dashed = uplink (muted foreground), no axes, no tooltip, no
legend — the row's numbers still carry the values.


### 1.3 CPU 使用率 / CPU utilisation

- Agent（Linux）每轮心跳读一次 `/proc/stat` 的**聚合 `cpu` 行**，与内存里的上一份
  快照做差：`使用率 = (total_delta - idle_delta) / total_delta × 100`。
  - `total = user + nice + system + idle + iowait + irq + softirq + steal`；
  - `idle_total = idle + iowait`（与 `top` 的口径一致，等待 I/O 算空闲）；
  - `guest` / `guest_nice` **不计入**：内核已把它们算进 `user` / `nice`，重复相加
    会把使用率算高。
- 只取整机聚合行，不按核心平均；多核机器上 100% 表示所有核心合计满载。
- **进程启动后的第一次采样只能建立基线**，没有差值可算 → `None`；第二次心跳起
  才有数值。采样器跨重连保留，所以重连不会重新从「未知」开始。
- macOS 等没有 `/proc/stat` 的平台、文件读失败、内容解析失败 → `None`，心跳照常
  发送。以下情况也返回 `None`：
  - 任一计数器比上一份小（机器重启 / 计数器回绕）；
  - `total_delta == 0`（同一 tick 的两次采样，没有分母）。
  回绕只影响那一轮，下一次采样以新计数为基线继续。
- 落库列 `servers.cpu_percent`（REAL NULL，迁移 `0078`）；管理端与公开页都按
  `number | null` 返回。**`null` = 未知，`0` = 采样成功且完全空闲**，两者绝不混用：
  前端对 `null` 显示 `—` / 不画进度条，不能按 0% 渲染。
- 该值**只用于展示**：不参与计费、鉴权、期望态下发或限速。

English: on Linux the agent reads the aggregate `cpu` line of `/proc/stat` once per
heartbeat and diffs it against the previous in-memory snapshot:
`usage = (total_delta - idle_delta) / total_delta × 100`, where
`total = user + nice + system + idle + iowait + irq + softirq + steal` and
`idle_total = idle + iowait` (I/O wait counts as idle, same as `top`). `guest` /
`guest_nice` are **excluded** because the kernel already includes them in `user` /
`nice`. Only the aggregate line is used (no per-core average). The first sample after
process start only establishes a baseline and reports `None`; the sampler survives
reconnects, so a reconnect does not reset it. Unsupported platforms (macOS has no
`/proc/stat`), read failures and parse failures report `None` while the heartbeat keeps
flowing; so do a counter moving backwards (reboot / wraparound) and a zero total delta,
with the baseline rebased so the next round recovers. The value is stored in
`servers.cpu_percent` (`REAL NULL`, migration `0078`) and returned as `number | null` by
both the admin and public APIs. **`null` means unknown, `0` means sampled and fully
idle** — the UI must show `—` / no progress bar for `null`, never 0%. The value is
display-only: no billing, auth, dispatch or rate limiting depends on it.

### 1.4 连接数与进程数 / Connections and processes

- 协议 32 起，心跳新增两个可选字段：
  - `conn_count`：Linux 上 `/proc/net/tcp` + `/proc/net/tcp6` 中状态列（第 4 列）
    为 `01`（`TCP_ESTABLISHED`）的条目数，IPv4 与 IPv6 相加；表头、空行、
    字段不足的坏行都不计。
  - `process_count`：`/proc/loadavg` 第 4 列 `running/total` 里的 `total`，
    即当前**进程/线程调度实体**总数（不是纯进程数）；与同一份心跳的
    `load1` 来自同一个文件。
- 采集失败 / 非 Linux（macOS 没有这些 `/proc` 文件）/ 任一 `/proc/net/tcp*`
  读取失败 → `None`，主控落 NULL、前端显示 `—`。**任一侧读失败就整项返回
  NULL**，不报「半个连接数」。
- `None` 与 `0` 严格区分：`0` 是「读取成功且当前没有 ESTABLISHED 连接 /
  内核报告 0 个调度实体」，NULL 是「未知」。主控写入 `servers.conn_count` /
  `servers.process_count`（迁移 `0079`）时，`None` 一律写 NULL，**不回填旧值**，
  与 `cpu_percent` 的语义完全一致。
- 采样：调度器每 **60 秒**把 `servers` 当前的 CPU / 连接数 / 进程数抄进
  `server_samples`（`cpu_percent` / `conn_count` / `process_count`，迁移
  `0079`）；`servers` 里是 NULL 就抄 NULL，**绝不写 0**。**离线行
  （`online = 0`）的这三个指标一律写 NULL**：`servers` 保留的是掉线前最后
  一帧，抄进历史会把残值画成假平线、污染 rollup 与异常检测。`load1` / 内存
  / 硬盘仍按既有 `COALESCE` 口径保留。样本仍保留 **7 天**，写入时顺带清理
  更早的行。
- 这三个历史列只用于展示与趋势，不参与计费、鉴权、期望态下发或限速。

English: protocol 32 adds two optional heartbeat fields. `conn_count` is the number of
rows with state `01` (`TCP_ESTABLISHED`) in `/proc/net/tcp` + `/proc/net/tcp6`,
IPv4 plus IPv6 (headers, empty lines and malformed rows are ignored);
`process_count` is the `total` part of `running/total` (field 4) in `/proc/loadavg`,
i.e. the number of schedulable entities (processes **and** threads), the same file
that provides `load1`. A failed read, a non-Linux platform (macOS has no
such `/proc` files), or either `/proc/net/tcp*` failing yields `None` — the master
stores NULL and the UI shows `—`; it never reports half the connections. `None` is
unknown and is stored as NULL, while `0` is a real reading; this matches
`cpu_percent` exactly and old values are **not** carried over. The scheduler copies
the current CPU / conn / process values into `server_samples` every **60 seconds**,
preserving NULL instead of writing 0. Offline rows (`online = 0`) always store NULL
for these three metrics, because `servers` still holds the last frame from before
disconnection; copying it would create a fake flatline and pollute rollups and
anomaly detection. `load1` / memory / disk keep their existing `COALESCE`
semantics. Samples are still retained for **7 days** (older rows are pruned on
write). These history columns are display-only: no billing,
auth, dispatch or rate limiting depends on them.

管理端历史趋势见 [SERVER-METRICS.md](SERVER-METRICS.md)：1 分钟采样保留 7 天，
5 分钟 rollup 保留 30 天，60 分钟 rollup 保留 90 天；`GET
/api/v1/servers/{id}/metrics` 按 range 选源并下采样到 ≤300 点，空桶为 `null`
（不是 0）。rollup 回填按 **1 小时一块** 分块提交，不会用长事务阻塞心跳 /
流量写入；部分完成后重启从水位继续。迁移 0083 之后 60 分钟 rollup 还保存
在线口径的 `rx_bps_online` / `tx_bps_online` / `latency_ms`，公开页 24h 趋势
直接读它；某小时没有新口径行时只回退这一小时的原始表。

English: the admin history endpoint is documented in
[SERVER-METRICS.md](SERVER-METRICS.md): 1-minute samples are kept for 7 days,
5-minute rollups for 30 days and 60-minute rollups for 90 days.
`GET /api/v1/servers/{id}/metrics` picks the source per range, downsamples to at
most 300 points, and returns `null` (never 0) for empty buckets. Rollup backfills
commit **one hour per transaction**, so they never hold the write lock long
enough to block heartbeats or traffic writes; a partial backfill resumes from its
watermark. After migration 0083 the 60-minute rollup also stores the online-only
`rx_bps_online` / `tx_bps_online` / `latency_ms`, which the public 24-hour trend
reads directly; an hour without a new-format row falls back to raw for that hour
only.

## 2. 可用率 / 丢包：探测口径 / Availability & loss: probe semantics

- Agent 每 30 秒对转发规则的目标做一次 TCP 握手探测（多成员组逐目标探测）。
- `ForwardStatus` 从协议 26 起带 `probe_attempts` / `probe_failures`（自监听启动以来的
  **累计**次数，`Option`；不做探测的规则为 `None`，绝不写 0）。
- `ForwardStatus.targets[]`（逐目标探测）从协议 30 起可带 `active: Option<bool>`：
  只对 `failover` / `lowest_latency` 且有确定答案时上报，同一条规则至多一个
  `Some(true)`（其余已探测目标 `Some(false)`）；轮询 / 哈希 / 加权 / 最少连接
  没有单一选中项，与旧 Agent 一样为 `None`（缺键 / null 都表示未知）。
  主控落库时 `None` 不输出键（旧 Agent 的 JSON 逐字节不变），链视图据此合成
  `nodes[].active_server_id`。`active` 不替代 `ok` / `latency_ms`：它只回答
  「这一轮选中了谁」，探测成败仍看 `ok`。
- 主控把相邻两次心跳的累计值差成增量，落到 `forward_probe_samples` 的 **5 分钟桶**
  （`attempts` / `failures` 是增量，不是累计）；计数回绕时只换基线、不记负数。
- 24h 可用率 = `1 - SUM(failures) / SUM(attempts)`，按探测次数加权（不是成员可用率的
  算术平均）。保留 7 天，写入时顺带清理。
- **丢包为探测失败率近似**：它衡量的是「目标 TCP 握手失败的比例」，不是用户业务报文
  的真实丢包率。TCP 探测成功也不代表 UDP 可达；UDP-only 规则不做 TCP 探测，因此没有
  可用率（显示 `—`）。
- 样本不足（24h 内少于 20 次探测，约 10 分钟观测）时接口与列表给 `null`，前端显示
  `—`。`0%` 只表示「有数据且全部失败」。
- 趋势接口 `GET /api/v1/chains/{id}/availability?hours=1..168` 按 5 分钟桶返回
  `points[]`（`attempts` / `failures` / `loss` / `availability`），不套 24h 样本门槛，
  没有探测的桶不出现（不补 0）。
- 链详情（拓扑弹窗）的**成员行**直接消费接口已有的 `groups[].members[].availability_24h`，
  显示成员级徽标：`99.2%` / `100%` / `—`。低于链级阈值（默认 99%）只用 `--warning`
  文字色，没有数据用 `--muted-foreground`；不新增色相。**链列表保持链级加权可用率**，
  两者口径不同，不要互相替代。

English: Every 30 seconds the agent performs a TCP handshake probe against each forward
target. Since protocol 26 `ForwardStatus` carries cumulative `probe_attempts` /
`probe_failures` (optional; rules that do not probe report `None`, never 0). Since
protocol 30 each reported target may also carry `active: Option<bool>`: it is set only
for `failover` / `lowest_latency` when there is a definite answer, with at most one
`Some(true)` per rule (`Some(false)` on the other probed targets). Round-robin / hashed /
weighted / least-connections have no single selection and report `None` (a missing key or
null both mean unknown). The master omits the key when the value is `None`, so an old
agent's stored JSON is byte-for-byte unchanged, and uses it to build
`nodes[].active_server_id`. `active` does not replace `ok` / `latency_ms`; it only says
which target was selected in this round. The master
diffs consecutive heartbeats into 5-minute buckets in `forward_probe_samples` (increments,
not totals); a counter wrap only rebases the baseline. 24h availability is
`1 - SUM(failures) / SUM(attempts)`, weighted by attempts (not an average of member
percentages), and data is kept for 7 days. **Packet loss is approximated by the probe
failure rate** — it measures failed TCP handshakes, not loss on user traffic; UDP-only
rules are never probed and therefore have no availability. Fewer than 20 probes in the
window yields `null` (UI `—`); `0%` means "measured and everything failed". The trend
endpoint returns per-5-minute points without the 24h minimum, and buckets without probes
are omitted rather than filled with 0. The chain-detail topology dialog shows a
**per-member** availability badge from the existing `groups[].members[].availability_24h`
(`99.2%`, `100%`, or `—`): below the chain-level threshold (99% by default) it uses the
`--warning` text color, missing data stays muted, and no new hue is introduced. The chain
list keeps the chain-level weighted availability — the two are different scopes and do not
replace each other.

## 3. 降级告警 / Degradation alerts

- 事件类型复用 `chain_degraded`，**不新增事件类型**：既是「目标连续不可达」的告警，
  也是「可用率低于阈值」的告警。
- 可用率告警看**最近 15 分钟**的探测（比 24h 更灵敏；24h 断 10 分钟仍可能高于 99%）。
- 默认「连续 3 次心跳观测低于 99%」触发一次；同一轮故障只发一次，**连续 3 次**
  恢复到阈值以上才重新武装（迟滞恢复）。窗口内失败探测不足 3 个（单次抖动）时不推进
  告警倒计时。状态存 `chain_degradation`（含 `consecutive_healthy`，迁移 0103），
  主控重启不会清零，升级也保留已有 alerted 状态。
- 可配置（环境变量，非法值回落默认）：
  - `PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD`：阈值百分比，0–100，默认 `99`；
  - `PIERWAVE_CHAIN_DEGRADED_STREAK`：连续确认次数，1–100，默认 `3`；
  - `PIERWAVE_CHAIN_DEGRADED_RECOVERY_STREAK`：连续恢复次数，1–100，默认 `3`；
  - `PIERWAVE_CHAIN_DEGRADED_MIN_FAILURES`：一次不健康观测至少需要的失败探测数，
    1–100，默认 `3`。
- 样本不足不告警：没有数据不等于故障。

English: The alert reuses the existing `chain_degraded` event (no new event type). It
evaluates the **last 15 minutes** of probes, not the 24h display window. By default a
chain alerts once after 3 consecutive heartbeat observations below 99%; a window with
fewer than 3 failed probes (a single blip) does not advance the alert countdown, and
re-arming requires 3 consecutive healthy observations (hysteresis). State is persisted in
`chain_degradation` (including `consecutive_healthy`, migration 0103), so a master restart
does not reset the streak and an already-alerted row survives upgrade. The threshold,
alert streak, recovery streak and minimum failures can be overridden with
`PIERWAVE_CHAIN_AVAILABILITY_THRESHOLD` (percent, default 99),
`PIERWAVE_CHAIN_DEGRADED_STREAK` (default 3),
`PIERWAVE_CHAIN_DEGRADED_RECOVERY_STREAK` (default 3) and
`PIERWAVE_CHAIN_DEGRADED_MIN_FAILURES` (default 3); invalid values fall back to the
defaults. Insufficient samples never raise an alert.

## 4. 协议与迁移 / Protocol & migration

- `PROTOCOL_VERSION` 26：`Heartbeat.net_rx_bytes / net_tx_bytes / net_at`、
  `ForwardStatus.probe_attempts / probe_failures`，全部 `Option` + `#[serde(default)]`，
  旧 Agent 缺省 `None`，旧主控忽略新字段。
- 迁移 `0053_telemetry.sql` 只追加：`servers` 的基线 / 速率列、`server_samples` 的
  `rx_bps` / `tx_bps`、`forward_probe_counters`、`forward_probe_samples`、
  `chain_degradation`。
- 旧 Agent 不报数据时，主控全程保持 NULL，前端显示 `—`；**任何地方都不会把未知写成 0**。
- `PROTOCOL_VERSION` 27（链选路）：`ForwardStrategy` 新增 `weighted` / `least_conn`，
  `ForwardTarget` 新增 `weight`（缺省 1）。`weight` 对旧 Agent 是未知字段（serde 忽略）；
  新枚举变体旧 Agent 不认识，保存与下发两条路径都要求整链协议 ≥ 27（见 `docs/ERRORS.md`）。
- `PROTOCOL_VERSION` 28（PROXY protocol v2）：`DesiredForward` 新增
  `proxy_protocol`（`#[serde(default)]`，缺省 false）。旧 Agent 会**静默忽略**该字段，
  因此保存/下发都要求 Agent 协议 ≥ 28；开关只对 TCP + native 生效，链上**只允许单跳**：
  多跳链的落地只能看到上一跳地址，保存时 400 `chain.proxy_protocol_requires_single_hop`，
  历史多跳 + 开关的链在下发时整链 blocked、不静默下发。迁移 `0056_proxy_protocol.sql`
  只追加两列（见 `docs/ERRORS.md`）。
- `PROTOCOL_VERSION` 30（链视图的当前选中）：`TargetProbe` 新增
  `active: Option<bool>`（`#[serde(default)]`，序列化时 `None` 省略键）。
  旧 Agent 没有该键 → `None`；新 Agent 对旧主控只多一个未知键，`TargetProbe` /
  `ForwardStatus` 没有 `deny_unknown_fields`，serde 默认忽略。它只影响
  `/api/v1/overview/chain-health` 的展示，不参与下发门禁，**不需要**像策略 /
  PROXY 那样要求整链升级。无迁移：值存在既有 `forward_status.targets_json` 里。
- `PROTOCOL_VERSION` 31（CPU 使用率）：`Heartbeat` 新增
  `cpu_percent: Option<f32>`（`#[serde(default)]`，0–100）。旧 Agent 没有该字段 →
  `None`（主控落 NULL），旧主控收到新字段会忽略。迁移 `0078_server_cpu_percent.sql`
  只追加 `servers.cpu_percent REAL`。纯展示字段，不参与下发门禁，**不要求**升级。
- `PROTOCOL_VERSION` 32（连接数 / 进程数）：`Heartbeat` 新增
  `conn_count: Option<u32>`、`process_count: Option<u32>`（均 `#[serde(default)]`）。
  旧 Agent 缺字段 → `None`（主控落 NULL），旧主控忽略未知键；新 Agent 读取失败时
  显式发 `null`。迁移 `0079_server_conn_process.sql` 只追加：
  `servers.conn_count` / `servers.process_count`、
  `server_samples.cpu_percent` / `conn_count` / `process_count`；存量行保持 NULL。
  纯展示字段，不参与下发门禁，**不要求**升级。
- `PROTOCOL_VERSION` 33（每秒网卡帧）：`AgentMessage` 新增
  `NetSample { at, rx_bytes, tx_bytes }`（serde tag 与既有消息一致：
  `"type": "net_sample"`），Agent 在原有 WS 上每秒发送一次。旧 Agent 不发该消息，
  主控用 15 秒心跳速率兜底；旧主控忽略不认识的 variant。**无迁移**：聚合只在
  内存里，心跳仍走既有落库路径。纯展示字段，不参与下发门禁，**不要求**升级。
- `PROTOCOL_VERSION` 34（隧道握手 v2 nonce）：`DesiredState` / `Heartbeat` 等
  跨端 JSON **没有新增字段**；变的是 Agent 自己的 TLS 隧道握手线协议（v2 增加
  16 字节 nonce，ServerHello 回显协商版本）。握手版本与主控
  `PROTOCOL_VERSION` 分开编号：v1/v2 兼容矩阵见 `docs/PLAN.md` 的 P16 §3。旧 Agent
  仍能与新主控、新 Agent 互通（新服务端接受 v1，新客户端遇旧服务端回退一次）；
  无迁移、无下发门禁。升到 34 只是让线上的 Agent 版本可被区分。
- `PROTOCOL_VERSION` 35（流量上报确认）：`MasterMessage` 新增
  `TrafficAck { boot_id, seq }`（serde tag 与既有消息一致：`"type": "traffic_ack"`）。
  主控只在流量事务**提交成功后**回确认，重复的 `(server_id, boot_id, seq)` 也回
  确认；落库失败/回滚不 ack。Agent 在注册 `Ack` 中读主控版本，`>= 35` 才在发送
  后等待匹配的确认，未确认期间保留 pending、重连后重发同一个 `seq`；主控 `< 35`
  时回退为「发送成功即 ack」。旧 Agent 忽略未知 variant，上报 JSON 不变。
  无迁移、无下发门禁，只影响流量上报的提交语义。
- `PROTOCOL_VERSION` 36（DNS pin）：`DesiredForward` 新增 `resolved_ip:
  Option<String>`（单目标兼容字段，`targets` 为空时使用），`ForwardTarget` 新增
  `resolved_ip: Option<String>`（多目标时每个候选自带）；均 `#[serde(default)]`，
  `None` 时省略键。主控在期望态最终定型前用现有 `TargetGuard`（5 分钟缓存）解析
  每个目标，成功取第一个地址（优先 IPv4，否则第一个 IPv6；IP 字面量直接写），
  解析失败留 `None`；成员目标的私网/元数据校验保持不变，管理员不受限。字段是纯
  增量：旧 Agent 忽略未知键并仍自行解析 DNS，新 Agent 见到 `Some` 直接连 IP、
  见到 `None` 回退 `host`；**不设下发版本门禁**，所有 Agent 版本都可填。
  `TARGET_PIN_PROTOCOL_VERSION = 36` 标记能力。期望态指纹覆盖 xray + forwards
  （含 `resolved_ip`），现有 5 分钟对账会重渲染有启用的转发/链并发现解析变化；
  无迁移。
- `PROTOCOL_VERSION` 37（隧道 DNS pin，补齐协议 36 的 tunnel 缺口）：
  `TunnelSpec` 新增 `resolved_ip: Option<String>`（Dialer 的 `remote` 目标），
  `TunnelDownstream` 新增 `resolved_ip: Option<String>`（中间跳
  `downstream.remote` 目标）；均 `#[serde(default, skip_serializing_if =
  "Option::is_none")]`，`None` 时省略键。主控在 render 的最终 pin 阶段
  （`pin_forward_targets`）对每条隧道写：Dialer 且 `remote` 非空 → 拆出
  `host:port`，用 `TargetGuard.resolve`（5 分钟缓存，优先 IPv4 否则 IPv6，
  IP 字面量 canonical）写 `TunnelSpec.resolved_ip`；Listener 且 `downstream`
  有值 → 同样解析 `downstream.remote` 写 `TunnelDownstream.resolved_ip`；空/
  解析失败留 `None`，绝不编造。`remote` 字符串、`allowed_targets` 白名单与
  TLS SNI 都不变。字段纯增量：旧 Agent 忽略未知键并继续按 `remote` 自行解析，
  主控**不设版本门禁**；`TUNNEL_PIN_PROTOCOL_VERSION = 37` 只标记能力。期望态
  指纹已含 forwards（含这两个 pin），解析变化触发既有 5 分钟对账重新下发。
  **Agent 接入（已实现）**：`tunnel/supervisor.rs::build_dialer` 拨
  `TunnelSpec.remote` 时优先 `TunnelSpec.resolved_ip`，
  `build_downstream` 拨 `downstream.remote` 时优先
  `TunnelDownstream.resolved_ip`；两者都先经 `dns_pin::pinned_ip`
  （`parse::<IpAddr>()`）严格校验，合法才替换拨号地址且不查本地 DNS，空/空白/
  非法/`None` 回退原 host 本地解析（协议 36 匹配的 `DesiredForward.resolved_ip`
  pin 仍是既有回退）。`remote` 字符串、白名单、日志/状态与 TLS SNI 仍用原
  域名；QUIC/UDP 目标 pin 不变。测试覆盖专用 pin 优先、SNI 原域名、IPv6、
  None/非法回退、`.test` 保留域名 + 回环 pin 的 2 跳与 3 跳（含 `downstream`）
  真实往返，以及 pin IP 不能绕过原域名白名单。

English: `PROTOCOL_VERSION` is 26 for the telemetry fields above; 27 adds the weighted /
least-connections chain strategies and `ForwardTarget.weight` (default 1). Old agents ignore
the unknown `weight` field, but not the new enum variants, so both the write and dispatch
paths require protocol >= 27 for the whole chain (see `docs/ERRORS.md`). Protocol 28 adds
`DesiredForward.proxy_protocol` (default false); old agents silently ignore it, so both
paths require protocol >= 28. The switch is TCP + native only, and a chain may use it
**only with a single hop**: a multi-hop landing only sees the previous hop, so saving
returns 400 `chain.proxy_protocol_requires_single_hop` and historical multi-hop chains
with the flag on are blocked at dispatch, never delivered silently. Migration
`0056_proxy_protocol.sql` only appends two columns. Protocol 30 adds
`TargetProbe.active: Option<bool>` (`#[serde(default)]`, omitted when `None`): old agents
report no key (→ `None`), and an old master simply ignores the unknown key because
`TargetProbe` / `ForwardStatus` do not set `deny_unknown_fields`. It only feeds the
`/api/v1/overview/chain-health` display and is **not** behind a dispatch version gate;
there is no migration because the value lives in the existing
`forward_status.targets_json`.

English: `PROTOCOL_VERSION` is 26. `Heartbeat` gains `net_rx_bytes`, `net_tx_bytes`,
`net_at`; `ForwardStatus` gains `probe_attempts` and `probe_failures`. All are optional and
`#[serde(default)]`-ed so old agents deserialize to `None` and old masters ignore them.
Migration `0053_telemetry.sql` only appends columns and tables. When an old agent reports
nothing the master keeps NULL and the UI shows `—`; unknown data is never rendered as 0.
Protocol 31 adds `Heartbeat.cpu_percent: Option<f32>` (`#[serde(default)]`, 0–100). An old
agent reports no field (→ `None`, stored as NULL) and an old master ignores the unknown
key. Migration `0078_server_cpu_percent.sql` only appends `servers.cpu_percent REAL`. It is
display-only, so it is **not** behind a dispatch version gate.
Protocol 32 adds `Heartbeat.conn_count` / `process_count` (`Option<u32>`,
`#[serde(default)]`): an old agent reports no field (→ `None`, stored as NULL), an old
master ignores the unknown keys, and a new agent sends an explicit `null` on failure.
Migration `0079_server_conn_process.sql` only appends `servers.conn_count` /
`servers.process_count` and `server_samples.cpu_percent` / `conn_count` /
`process_count`; existing rows stay NULL. It is display-only, so it is **not** behind a
dispatch version gate. Protocol 33 adds the `AgentMessage::NetSample` variant
(`at` / `rx_bytes` / `tx_bytes`, same serde tag style as the other messages), sent once
per second by the agent over the existing WebSocket. Old agents never send it and the
master falls back to the 15-second heartbeat rate; an old master ignores the unknown
variant. There is **no migration**: aggregation is in memory and the heartbeat keeps
using its existing persistence path. It is display-only, so it is **not** behind a
dispatch version gate. Protocol 34 changes the agent-side TLS tunnel handshake
(v2 adds a 16-byte nonce and ServerHello echoes the negotiated version); no
cross-process JSON fields change. Tunnel handshake versions are numbered separately
from the master `PROTOCOL_VERSION`; see the v1/v2 compatibility matrix in
`docs/PLAN.md` (P16 §3). Old agents still interoperate (the new server accepts v1 and a
new client falls back once to a v1-only server), so there is no migration and no
dispatch gate; the bump only makes deployed agent builds distinguishable.
Protocol 35 adds `MasterMessage::TrafficAck { boot_id, seq }` (same serde tag
style: `"type": "traffic_ack"`). The master acknowledges only after the traffic
transaction commits and also acks a duplicate `(server_id, boot_id, seq)`; a
failed write or rollback produces no ack. The agent reads the master version
from the registration `Ack`: at `>= 35` it waits for the matching ack, keeps the
report pending while unconfirmed, and resends the same `seq` after reconnecting;
against an old master (`< 35`) it falls back to "advance on a successful send".
Old agents ignore the unknown variant and their report JSON is unchanged. There
is no migration and no dispatch gate; only the commit semantics of traffic
reports change.
Protocol 36 adds DNS pinning: `DesiredForward.resolved_ip: Option<String>` (the
single-target compatibility field, meaningful when `targets` is empty) and
`ForwardTarget.resolved_ip: Option<String>` (one per candidate when `targets` is
non-empty), both `#[serde(default)]` and omitted when `None`. Before finalising the
desired state the master resolves every target with the existing `TargetGuard`
(5-minute cache), fixes the first successful address (IPv4 first, otherwise the
first IPv6; IP literals are written directly), and leaves `None` on resolution
failure. Member-target private/metadata checks are unchanged; administrators are
unrestricted. The fields are purely additive: old Agents ignore the unknown keys and
keep resolving DNS themselves, while new Agents connect to `Some` directly and fall
back to `host` on `None`. There is **no dispatch version gate** and the fields may be
filled for every Agent version; `TARGET_PIN_PROTOCOL_VERSION = 36` marks the
capability. The desired-state fingerprint covers xray + forwards (including
`resolved_ip`), and the existing 5-minute reconcile re-renders servers with enabled
forwards/chains to detect resolution changes. No migration.
Protocol 37 adds tunnel DNS pinning and closes the protocol 36 tunnel gap:
`TunnelSpec.resolved_ip: Option<String>` (the Dialer's `remote` target) and
`TunnelDownstream.resolved_ip: Option<String>` (the middle hop's
`downstream.remote` target), both `#[serde(default, skip_serializing_if =
"Option::is_none")]` and omitted when `None`. In the final pin stage of render
(`pin_forward_targets`) the master splits each non-empty `host:port` remote and
resolves it with `TargetGuard.resolve` (5-minute cache, IPv4 preferred otherwise
IPv6, IP literals canonical): Dialer → `TunnelSpec.resolved_ip`, Listener with
`downstream` → `TunnelDownstream.resolved_ip`. Empty/failed lookups stay `None`
(never fabricated); the `remote` string, `allowed_targets` whitelist and TLS SNI
are unchanged. The fields are purely additive: old Agents ignore the unknown keys
and keep resolving `remote` themselves; there is **no dispatch version gate** and
`TUNNEL_PIN_PROTOCOL_VERSION = 37` only marks the capability. The fingerprint
already covers forwards (including both pins), so resolution changes are picked up
by the existing 5-minute reconcile. **Agent wiring (implemented)**:
`tunnel/supervisor.rs::build_dialer` prefers `TunnelSpec.resolved_ip` when
dialling `TunnelSpec.remote`, and `build_downstream` prefers
`TunnelDownstream.resolved_ip` for `downstream.remote`. Both validate strictly
with `dns_pin::pinned_ip` (`parse::<IpAddr>()`): a valid pin replaces only the
dial address without local DNS, while empty/whitespace/invalid values and `None`
fall back to resolving the original host (a matching protocol 36
`DesiredForward.resolved_ip` pin remains the existing fallback). The `remote`
string, whitelist, logs/status and TLS SNI stay on the original domain; QUIC/UDP
target pinning is unchanged. Tests cover dedicated-pin priority, original-domain
SNI, IPv6, None/invalid fallback, reserved `.test` domains + loopback pins
through 2-hop and 3-hop (including `downstream`) round trips, and a pin IP that
must not bypass the original-domain allowlist.

## 5. 测试 / Tests

- `crates/proto`：旧心跳 / 旧 ForwardStatus 缺省为 None，新字段往返（含
  `cpu_percent` 缺省 / 0 / 正常值 / 显式 null）。
- `crates/agent/src/cpu.rs`：`/proc/stat` 正常解析（跳过逐核心行、`guest` 不重复
  计入）、空 / 异常行、首次采样无差值、正常差值、0% / 100%、回绕与零差值。
- `crates/agent/src/net_sample.rs`：`net_sample` 帧内容（type / at / 两个计数）、
  读取失败不发帧、1 秒 cadence（`NetSampleSchedule` 纯逻辑）、心跳只复用最近 2 秒
  的帧；`crates/agent/src/main.rs` 验证心跳的三个网卡字段与复用帧一致。
- `crates/agent/src/metrics.rs`：`/proc/net/tcp` 只计状态 `01`（IPv4 + IPv6）、
  表头 / 空行 / 坏行不计；`/proc/loadavg` 正常、缺字段、坏值；非 Linux 返回 `None`。
- `crates/domain/src/telemetry.rs`：速率差值、时间差为 0、计数回绕、异常峰值、旧数据
  无基线；CPU 使用率合法值 / 越界与 NaN 归一化为 NULL；可用率 100% / 0% / 样本不足 /
  探测失败率；告警连续次数与恢复。
- `crates/domain/src/repo.rs`：两次心跳算速率、首次上报只建基线、探测增量、回绕、旧
  Agent 不产生样本；CPU / 连接数 / 进程数落 NULL / 数值 / 0 / 脏值；采样对齐到 60 秒、
  同一分钟 upsert、`record_round` 抄写三列且 NULL 不写 0、7 天清理。迁移 `0078` /
  `0079` 分别有 `tests/cpu_percent_migration.rs` / `tests/conn_process_migration.rs`
  验证存量行保持 NULL。
- `crates/master/src/public_rates.rs`：正常差分、首帧只建基线、计数回退、elapsed
  `0.2..=5s` 边界（含 0 / 负 / >5s）、5 秒过期清理、越界后重新建立基线。
- `crates/master/src/routes/public_ws.rs`：首帧结构、每秒变化帧、无变化不发、
  5 秒过期发 `removed`、隐藏 / 离线过滤、连接上限 503、慢客户端 `Lagged` 不阻塞。
- `crates/master`：服务器列表速率 HTTP JSON（数值 / null）、公开页速率与累计字节
  HTTP JSON（有 / 无数据）、概览 `top[].rates`（点、时间排序、空数组）、链列表可用率
  与趋势接口、告警只发一次；心跳 `cpu_percent` / `conn_count` / `process_count`
  落库与公开接口数值 / 0 / null，以及采样调度器 60 秒一轮、7 天清理。
- `web/src/lib/{netRate,chainProbe,sparkline}.test.mjs`：速率 / 累计流量格式化、
  sparkline 点归一化（少于 3 点、null 缺口、共享 y 轴）、成员可用率徽标状态
  （`99.2%` / `—` / 阈值 warning），以及 `—` 与 `0` 的区别。

English: protocol compatibility tests, pure telemetry math (delta, zero elapsed, wrap,
implausible peak, missing baseline, 100%/0%/insufficient/rates, alert streak & re-arm),
repository tests for baseline/delta/wrap plus the overview rate series (point count,
ascending time, empty list), agent parsing tests for `/proc/net/tcp` states and
`/proc/loadavg`, agent tests for the per-second frame (content, read failure, cadence,
heartbeat reuse), master rate-aggregator tests (normal, first frame, rollback,
0.2–5s window, 5s expiry), public WebSocket tests (first frame, incremental updates,
no-change silence, `removed`, hidden/offline filtering, 503 connection cap, lagged
client), migration tests for NULL preservation, master HTTP tests for the server
list JSON, the public rate / cumulative JSON and the chain availability endpoints, and
frontend pure-logic tests for rate / total formatting, sparkline normalization (fewer
than 3 points, null gaps, shared y scale) and member availability badge states,
including the `—` vs `0` distinction.

## 6. 截图 / Screenshots

所有截图取自演示数据（4 台服务器 / 3 条链），亮色与深色 × 桌面 1440 × 移动 390。

### 服务器列表的「当前速率」/ Current rate on the server list

![服务器列表（深色，桌面）/ Server list (dark, desktop)](images/telemetry/servers-desktop-dark.png)
![服务器列表（亮色，桌面）/ Server list (light, desktop)](images/telemetry/servers-desktop-light.png)
![服务器列表（深色，移动端）/ Server list (dark, mobile)](images/telemetry/servers-mobile-dark.png)
![服务器列表（亮色，移动端）/ Server list (light, mobile)](images/telemetry/servers-mobile-light.png)

桌面端是「当前速率」列（↓ 接收 / ↑ 发送），窄屏在卡片里以「当前速率」字段展示；
离线或旧 Agent 没有数据时显示 `—`。The desktop table has a "Current rate" column
(receive ↓ / send ↑); mobile cards show the same value as a field. Offline servers and
old agents without data render `—`.

### 转发链列表的「可用率」/ Availability on the chain list

![转发链列表（深色，桌面）/ Chain list (dark, desktop)](images/telemetry/chains-desktop-dark.png)
![转发链列表（亮色，桌面）/ Chain list (light, desktop)](images/telemetry/chains-desktop-light.png)
![转发链列表（深色，移动端）/ Chain list (dark, mobile)](images/telemetry/chains-mobile-dark.png)
![转发链列表（亮色，移动端）/ Chain list (light, mobile)](images/telemetry/chains-mobile-light.png)

可用率低于阈值（默认 99%）显示为 warning 色；样本不足显示 `—`。Availability below the
threshold (99% by default) uses the warning color; insufficient samples show `—`.

### 链详情的可用率 / 丢包趋势 / Availability & loss trend in chain details

![链详情趋势（深色，桌面）/ Chain detail trend (dark, desktop)](images/telemetry/chain-detail-desktop-dark.png)
![链详情趋势（亮色，桌面）/ Chain detail trend (light, desktop)](images/telemetry/chain-detail-desktop-light.png)
![链详情趋势（深色，移动端）/ Chain detail trend (dark, mobile)](images/telemetry/chain-detail-mobile-dark.png)
![链详情趋势（亮色，移动端）/ Chain detail trend (light, mobile)](images/telemetry/chain-detail-mobile-light.png)

趋势图按 5 分钟桶展示探测失败率（虚线是阈值）；面板底部固定标注「丢包为探测失败率近似」。
The chart shows the probe failure rate per 5-minute bucket (dashed line = threshold); the
panel always states that packet loss is a probe failure approximation.

### 公开探针页卡片 / Public status cards

![公开探针页（深色，桌面）/ Public status (dark, desktop)](images/status-rate/status-desktop-dark.png)
![公开探针页（亮色，桌面）/ Public status (light, desktop)](images/status-rate/status-desktop-light.png)
![公开探针页（深色，移动端）/ Public status (dark, mobile)](images/status-rate/status-mobile-dark.png)
![公开探针页（亮色，移动端）/ Public status (light, mobile)](images/status-rate/status-mobile-light.png)

本轮截图取自 4 台服务器 / 1 条链的演示数据。卡片按参考项目的信息层次重排：
名称 + 国旗 + 在线时长 pill → `OS · 虚拟化 · 架构` → 负载 / 内存 / 硬盘 / 24h 可用率 →
24 格可用率 + 7 天可用率 → 分隔线下的「↓ 当前速率 + 累计流量 / ↑ 当前速率 + 累计流量」。
没有数据的指标一律 `—`；离线卡片保留累计值但不显示掉线前的旧速率。
These screenshots use demo data with 4 servers and 1 chain. The card follows the
reference information hierarchy: name + flag + uptime pill, `OS · virt · arch`, load /
memory / disk / 24h availability, the 24-cell availability strip + 7-day availability,
then the divider line with down/up current rate and cumulative traffic. Missing data is
always `—`; offline cards keep cumulative totals but never show the pre-disconnect rate.

### 概览 Top 服务器 sparkline / Top-server sparkline

![概览 Top 服务器（深色，桌面）/ Top servers (dark, desktop)](images/status-rate/overview-sparkline-desktop-dark.png)
![概览 Top 服务器（亮色，桌面）/ Top servers (light, desktop)](images/status-rate/overview-sparkline-desktop-light.png)
![概览 Top 服务器（深色，移动端）/ Top servers (dark, mobile)](images/status-rate/overview-sparkline-mobile-dark.png)
![概览 Top 服务器（亮色，移动端）/ Top servers (light, mobile)](images/status-rate/overview-sparkline-mobile-light.png)

实线 = 下行、虚线 = 上行，共用同一 y 轴；无坐标轴 / tooltip。采样不足 3 个有效点的
服务器显示 `—`（示例中是法兰克福那台旧 Agent）。Solid = downlink, dashed = uplink on a
shared y scale, with no axes or tooltip. Servers with fewer than 3 valid samples show `—`
(the Frankfurt old-agent row in the example).

### 链详情成员可用率 / Per-member availability in chain details

![链详情成员可用率（深色，桌面）/ Member availability (dark, desktop)](images/status-rate/chain-member-availability-desktop-dark.png)
![链详情成员可用率（亮色，桌面）/ Member availability (light, desktop)](images/status-rate/chain-member-availability-desktop-light.png)
![链详情成员可用率（深色，移动端）/ Member availability (dark, mobile)](images/status-rate/chain-member-availability-mobile-dark.png)
![链详情成员可用率（亮色，移动端）/ Member availability (light, mobile)](images/status-rate/chain-member-availability-mobile-light.png)

成员行显示 24h 可用率徽标：低于链级阈值（示例中 98.7% < 99%）用 warning 文字色，
没有样本显示 `—`；链列表的可用率仍是链级加权值。Each member row shows its 24h
availability badge: below the chain threshold (98.7% < 99% in the example) uses the warning
color, missing samples render `—`, and the chain list keeps its chain-level weighted value.
