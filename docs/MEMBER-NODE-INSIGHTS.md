# 会员端节点用量与状态 / Member node usage and status

## 中文

会员端三个只读数据点：套餐限速档位、按节点用量、按节点的服务器状态。
三个接口都只认 **Cookie 会话用户**，没有 `user_id` / `:id` 之类的身份入口；
另带 `user_id` 查询参数会被忽略，不会越权。

### 1. `GET /api/v1/me/summary` 的限速档位

`package` 对象里的 `speed_limit_kbps` 是**主套餐档位**：只取主套餐实例所引用
套餐模板的 `packages.speed_limit_kbps`，不做跨套餐/跨节点收敛。

```json
{
  "package": {
    "name": "月卡 100G",
    "traffic_limit": 107374182400,
    "expires_at": 1735660800,
    "speed_limit_kbps": 2048
  },
  "effective_speed_limit_kbps": 1024
}
```

- `package.speed_limit_kbps`：`null` = 主套餐没有配置（继承为不限），`0` =
  显式不限，正数 = 该模板的限速档位（kbps）。多张卡时与 `package` 取**同一张
  主套餐**（最近一张仍可用的实例）。这是 Xray `bufferSize` 换算出的**近似
  限速**，不是精确带宽。
- `effective_speed_limit_kbps`（summary 顶层）：当前用户**所有可用节点**上
  实际生效的最严档位。它遍历当前有效的套餐实例与节点授权范围，同一节点被多张
  卡覆盖时先取最小正数，再跨节点取最小正数；已过期 / 已用尽 / 已停用的卡以及
  不在授权范围内的节点都不参与。
  - `null` = 当前没有可用节点，或所有可用节点都不限速——两种情况都没有正数
    档位，客户端按「不限 / 无」展示，不要补 0；
  - 它是**最坏情况**的账号级口径：如果不同节点由不同卡覆盖，某个节点的实际
    档位可能比这个值更宽松；
  - 这个字段是新增的，不改变 `package.speed_limit_kbps` 的既有语义。

### 2. `GET /api/v1/me/node-usage?days=7`

```json
{
  "days": 7,
  "items": [
    {
      "node_id": "0e6f...",
      "node_name": "香港-01",
      "server_name": "香港节点",
      "bytes": 123,
      "share": 0.42,
      "in_scope": true,
      "node_deleted": false
    }
  ]
}
```

- `days` 默认 7，范围 1..=30；非整数或越界返回 `400`，错误码
  `node_usage.days_invalid`；
- 数据来自 `traffic_node_daily`，条件为 `user_id = 当前用户` 与
  `day ∈ [今天-(days-1), 今天]`（UTC+8 自然日）。窗口内**所有有历史用量的
  节点行都会返回**，不再被当前授权范围过滤；
- `bytes` 是 `SUM(weighted)`：与 `/me/summary` 的已用流量、配额判定同一口径
  （按套餐方向 × 节点倍率加权后的字节），不是原始上下行之和；
- `in_scope` 回答「这个节点现在还在不在我的授权范围」：
  - `true`：节点仍存在、仍启用，且被当前可用的套餐实例覆盖；
  - `false`：节点因套餐过期 / 用尽 / 停用 / 移出套餐范围而当前不可用，或节点
    本身已删除。历史用量仍然展示，方便看清「以前用在哪」；
- `node_deleted`：`true` 只在节点确实找不到时出现——`traffic_node_daily.node_id`
  非空但 `nodes` 里没有这个 id，或者 `node_id` 为空且按 `(server_id, node_tag)`
  也查不到节点。这类行 `node_id = null`、`node_name = "已删除"`、`in_scope = false`；
- 历史行没有 `node_id`（迁移 0075 之前的行、seed 数据、写入时节点还不存在）时，
  聚合会先按 `(server_id, node_tag)` 回退查当前 `nodes`，**查得到就用真实节点
  id / 名字 / 授权状态返回**，不会被误判成已删除。仅仅是「当前不在套餐内」的
  节点仍然是 `node_deleted = false`，`node_id` 与真实节点名照常返回；
- `share = bytes / 本次返回的全部节点 bytes`，范围 0..1；分母包含当前不可用
  或已删除的历史行；总量为 0 时全部为 0；
- 按 `bytes` 降序，同值按 `server_id`、`node_tag` 升序，输出稳定。

#### 稳定节点身份（迁移 0075）

`traffic_node_daily` 从迁移 0075 起多一列 `node_id`：

- Agent 上报的 email 只有 `{user_id}@{node_tag}`。主控累加时按
  `(server_id, node_tag)` 解析**当前** `nodes.id` 写入 `node_id`；解析不到
  （节点已删除）写 `NULL`；
- `/me/node-usage` 先算每行的**有效节点身份**：`node_id` 非空时用它；为空时按
  `(server_id, node_tag)` 回退查当前 `nodes.id`。分组按有效身份做，所以同一
  节点的新旧行（有 id / 无 id）会合并成一行，不会一条显示节点名、一条显示
  「已删除」；
- 有非空 `node_id` 的行**不会**回退按 tag 解析：删除节点后用同一个 tag 重建时，
  旧节点的历史仍属于旧节点（id 查不到即已删除），不会因为 tag 相同被挂到新
  节点。只有本来就没有 `node_id`、无法归因的行才走 tag 回退；
- 升级时的回填按现有 `(server_id, node_tag)` 匹配 `nodes`。如果某个节点在升级
  之前就已被删除并重建，它更早的流量会被归到**新**节点 id 上——删除时没有
  保留旧 id，这是已知且不可逆的；迁移之后发生的行为才是准确的；
- **同一天**的限制：`traffic_node_daily` 的主键仍是
  `(day, server_id, node_tag, user_id)`。如果同一天内删除节点又用同 tag 重建，
  新流量会和旧节点那一行合并（已有非空 `node_id` 优先保留，以保护旧历史）。
  跨天的新流量各自成行，不受影响。

### 3. `GET /api/v1/me/node-status`

```json
{
  "items": [
    {
      "node_id": "0e6f...",
      "node_name": "香港-01",
      "server_name": "香港节点",
      "online": true,
      "latency_ms": 42,
      "uptime_24h": 99.6,
      "last_seen_at": 1700000000,
      "has_data": true
    }
  ]
}
```

- 节点来自当前用户「可渲染」的订阅节点，与 `/me/summary.nodes`、
  `/api/v1/sub/...` 共用 `subscription_nodes_report`，授权/渲染过滤只有一份实现；
- `online` 只认 `servers.status = 'online'`，不是节点自己的状态；
- `latency_ms` 取自 `server_samples` 最近 24h **在线采样**的
  `AVG(latency_ms)` 四舍五入；没有有效延迟为 `null`，不写 0；
- `uptime_24h` 是 24h 窗口内 `online_samples / samples × 100`，保留一位小数；
- `has_data = false` 表示该服务器 24h 内没有任何采样，此时 `latency_ms` /
  `uptime_24h` 都是 `null`；`online` / `last_seen_at` 仍来自 `servers` 当前行；
- `online` 是**此刻**的服务器状态，`latency_ms` / `uptime_24h` 是**过去 24h**
  的历史聚合：服务器刚掉线时仍可能看到 `online: false` + 一个不错的延迟或
  可用率。前端不要把这两组值读成「当前可用」，以 `online` 为准。
- `last_seen_at` 为 Unix 秒；从未连接过是 `null`。

### 4. `GET /api/v1/me/summary` 节点列表分页

`nodes` 是 `/me/summary` 响应里最大的重复数组（每项 7 个字段）。1200 个节点时
完整响应约 **168.7 KiB**，几乎全是 `nodes`。分页参数是**纯增量**：

| 参数 | 默认 | 说明 |
|---|---|---|
| `nodes_limit` | 缺省 = 不分页 | 单页大小，1..=500；缺省保持旧契约返回全部节点 |
| `nodes_offset` | `0` | 起始下标，非负；必须与 `nodes_limit` 同时使用 |

响应新增（旧客户端忽略即可）：

- `nodes_total`：当前授权范围内可渲染节点总数，与当前页长度无关；
- `nodes_offset` / `nodes_limit`：本次实际使用的分页参数；`nodes_limit = 0`
  表示未分页；
- `nodes_has_more`：是否还有下一页；
- `nodes_next_offset`：下一页的 `nodes_offset`；没有下一页时为 `null`。

不传参数时 `nodes` 仍是完整数组，`nodes_total = nodes.length`、
`nodes_offset = 0`、`nodes_limit = 0`、`nodes_has_more = false`、
`nodes_next_offset = null`，旧前端无需改动。传了 `nodes_limit` 后客户端按
`nodes_next_offset` 逐页拉到 `nodes_has_more = false` 即可拼回完整列表；
`nodes_total` 可用于分页器总数。非法值返回 400：
`nodes_limit` → `me.summary_nodes_limit_invalid`，`nodes_offset` →
`me.summary_nodes_offset_invalid`，只传 offset → `me.summary_nodes_pagination_invalid`。
分页**不改变**任何字段的形状或含义，也不改变节点可见性过滤。

实测（1200 个节点，release，`serde_json::to_vec` 字节数）：

| 请求 | 字节 | 相对完整响应 |
|---|---:|---:|
| 不传分页参数（旧契约） | 172,755 B（168.7 KiB） | 100% |
| `nodes_limit=100` | 15,434 B（15.1 KiB） | **8.9%** |
| `nodes_limit=50` | 8,282 B（8.1 KiB） | **4.8%** |

本仓库的 `web/` 按需求未改动；SPA 需要在下一次前端迭代里按页请求，才能拿到
这 91% 的体积收益。后端默认路径仍为旧客户端保留完整数组。

English: `nodes` is the largest repeated array in the `/me/summary` payload
(seven fields per item); at 1200 nodes the full response is about **168.7 KiB**,
almost all of it `nodes`. Pagination is **purely additive**:
`nodes_limit` (1..=500, omitted = legacy full list) and `nodes_offset` (>=0,
requires `nodes_limit`). The response adds `nodes_total`, `nodes_offset`,
`nodes_limit` (`0` = unpaginated), `nodes_has_more` and `nodes_next_offset`
(`null` on the last page). Without parameters `nodes` is still the complete
array with `nodes_total = nodes.length`, offset 0, limit 0 and no next page, so
old clients need no change. With `nodes_limit`, clients follow
`nodes_next_offset` until `nodes_has_more` is false and concatenate the pages;
`nodes_total` drives a pager. Invalid values return 400 with
`me.summary_nodes_limit_invalid`, `me.summary_nodes_offset_invalid`, or
`me.summary_nodes_pagination_invalid` when an offset is sent without a limit.
Pagination changes neither field shapes nor node-visibility filtering. Measured
at 1200 nodes (release, `serde_json::to_vec` bytes): full response 172,755 B
(168.7 KiB), `nodes_limit=100` 15,434 B (15.1 KiB, **8.9%**), `nodes_limit=50`
8,282 B (8.1 KiB, **4.8%**). `web/` is untouched by request; the SPA must opt in
on its next frontend iteration to realize the 91% reduction, while the default
path keeps the full array for old clients.

### 数据来源

| 字段 | 来源 |
|---|---|
| `package.speed_limit_kbps` | `packages.speed_limit_kbps`（经主套餐实例） |
| `effective_speed_limit_kbps` | 当前用户全部授权节点的最严 `packages.speed_limit_kbps` |
| `items[].bytes` | `traffic_node_daily.weighted` |
| `items[].in_scope` | 节点当前是否仍被可用套餐覆盖（`eligible_node_ids_for_user`） |
| `items[].share` | 本次返回节点 `bytes` 之和（含历史行） |
| `items[].node_id` / `node_deleted` | `traffic_node_daily.node_id`；为空时按 `(server_id, node_tag)` 回退 JOIN `nodes` |
| `online` / `last_seen_at` | `servers.status` / `servers.last_seen_at` |
| `latency_ms` / `uptime_24h` / `has_data` | `server_samples` 24h 聚合 |

### English

Three read-only member data points: package speed limits, per-node usage, and
per-node server status. All three are scoped to the Cookie session user; there
is no `user_id` / `:id` input, and a stray `user_id` query parameter is ignored
rather than honored.

#### Speed limits in `GET /api/v1/me/summary`

`package.speed_limit_kbps` is the **primary package tier**: it comes from the
primary package instance's `packages.speed_limit_kbps` and is not narrowed
across packages or nodes. `null` means the template has no value (legacy
unlimited), `0` means explicitly unlimited, and a positive value is the kbps
tier. It is an Xray `bufferSize` approximation, not an exact bandwidth cap.

`effective_speed_limit_kbps` is a new top-level field: the strictest tier that
actually applies across all currently available nodes. It walks usable package
instances and node scopes, takes the smallest positive limit per node, then the
smallest across nodes; expired / exhausted / disabled packages and unauthorized
nodes do not participate. `null` means there is no currently available node, or
every available node is unlimited—either way there is no positive tier, so
clients must not render it as 0. This is a worst-case account-level figure: when
different nodes are covered by different cards, a particular node can be less
restricted. The existing `package.speed_limit_kbps` semantics are unchanged.

#### Node-list pagination in `GET /api/v1/me/summary`

`nodes` is the largest repeated array in the summary payload (seven fields per
item); at 1200 nodes the full response is about 168.7 KiB. `nodes_limit`
(1..=500; omitted = legacy full list) and `nodes_offset` (>=0, requires the
limit) page it. The response adds `nodes_total`, `nodes_offset`, `nodes_limit`
(`0` = unpaginated), `nodes_has_more` and `nodes_next_offset` (`null` on the
last page). Omitting both keeps the complete array and old-client contract;
with a limit, follow `nodes_next_offset` until `nodes_has_more` is false. Invalid
values return 400 `me.summary_nodes_limit_invalid`,
`me.summary_nodes_offset_invalid`, or `me.summary_nodes_pagination_invalid`.
Measured at 1200 nodes: 172,755 B full (168.7 KiB) → 15,434 B for
`nodes_limit=100` (8.9%) → 8,282 B for `nodes_limit=50` (4.8%). The SPA in
`web/` is untouched and must opt in on its next frontend iteration.

#### `GET /api/v1/me/node-usage?days=7`

`days` is 1..=30 (default 7); non-integers or out-of-range values return `400`
with `node_usage.days_invalid`. Rows come from `traffic_node_daily` for the
session user over the UTC+8 day window. **Every node row with historical usage
in the window is returned**, no longer filtered by the current authorization
scope. `bytes` is `SUM(weighted)`, matching `/me/summary` usage and quota
accounting.

`in_scope` answers whether the node is currently authorized: `true` when the
node still exists, is enabled, and is covered by a currently usable package
instance; `false` when it is currently unavailable because a package expired or
was exhausted/disabled, the node was removed from scope, or the node itself was
deleted. Historical usage is still shown so the user can see where traffic went.
`node_deleted` is `true` only when the node genuinely cannot be found: the row
has a non-empty `node_id` that is missing from `nodes`, or the row has no
`node_id` and `(server_id, node_tag)` also matches no node. Such rows have
`node_id: null`, `node_name: "已删除"`, and `in_scope: false`. When historical
rows have no `node_id` (pre-0075 rows, seed data, or writes made before the node
existed), aggregation falls back to `(server_id, node_tag)` and, if a current
node matches, returns that node's real id, name, and authorization state instead
of marking it deleted. A node that merely fell out of scope is still
`node_deleted: false` with its real id and name. `share` is `bytes / total bytes
of every returned row` in 0..1, including out-of-scope and deleted history, and
is 0 when the total is 0. Items are sorted by `bytes` descending.

#### Stable node identity (migration 0075)

`traffic_node_daily` gained a nullable `node_id` column. Agent reports only carry
`{user_id}@{node_tag}`; while accumulating, the master resolves the **current**
`nodes.id` from `(server_id, node_tag)` and stores it, or NULL when it cannot be
resolved. `/me/node-usage` first computes each row's effective node identity:
it uses a non-empty `node_id`, and for NULL rows it falls back to the current
`nodes.id` matching `(server_id, node_tag)`. Grouping is by this effective
identity, so old and new rows of the same node (with or without an id) merge
into one row instead of showing one named row plus one `"已删除"` row.

Rows with a non-empty `node_id` never fall back to the tag: when a node is
deleted and recreated with the same tag, the old node's history stays with the
old node (and is marked deleted because its id no longer exists) instead of
being attached to the new one. Only rows that never had a `node_id` and cannot
be attributed use the tag fallback.

The one-shot upgrade backfill matches the current `nodes` rows. If a node was
already deleted and recreated before the upgrade, its older traffic is
irreversibly attributed to the new id—deletion never preserved the old id. The
table primary key is still `(day, server_id, node_tag, user_id)`: a same-day
delete/recreate with the same tag merges that day's new traffic into the old
node's row (a non-null `node_id` is preserved to protect history), while rows on
other days stay separate.

#### `GET /api/v1/me/node-status`

`node-status` uses the same renderable-node source as `/me/summary.nodes`, so
authorization and rendering filters have one implementation. `online` comes only
from `servers.status`. `latency_ms` and `uptime_24h` are computed from the last
24h of `server_samples` (average online latency rounded to whole milliseconds;
online sample ratio as a percentage with one decimal). `has_data: false` means
the server has no samples in the window, and both metrics stay `null` instead of
0. `online` is the **current** server state while `latency_ms` / `uptime_24h` are
**past 24h** aggregates: right after a server goes down you can still see
`online: false` next to a healthy-looking latency or uptime. Clients must treat
`online` as the availability signal, not infer it from those two metrics.
`last_seen_at` is Unix seconds and is `null` for a server that has never
connected.
