# 会员端节点用量与状态 / Member node usage and status

## 中文

会员端三个只读数据点：主套餐限速档位、按节点用量、按节点的服务器状态。
三个接口都只认 **Cookie 会话用户**，没有 `user_id` / `:id` 之类的身份入口；
另带 `user_id` 查询参数会被忽略，不会越权。

### 1. `GET /api/v1/me/summary` 的 `package.speed_limit_kbps`

`package` 现在同时返回：

```json
{
  "name": "月卡 100G",
  "traffic_limit": 107374182400,
  "expires_at": 1735660800,
  "speed_limit_kbps": 2048
}
```

- 值来自主套餐实例所引用套餐模板的 `packages.speed_limit_kbps`；
- `null` = 继承为不限（历史行），`0` = 显式不限，正数 = 限速档位（kbps）；
- 多张卡时 `package` 与限速取**同一张主套餐**（最近一张仍可用的实例）；
- 这是 Xray `bufferSize` 换算出的**近似限速**，不是精确带宽。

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
      "node_deleted": false
    }
  ]
}
```

- `days` 默认 7，范围 1..=30；非整数或越界返回 `400`，错误码
  `node_usage.days_invalid`；
- 数据来自 `traffic_node_daily`，条件为 `user_id = 当前用户` 与
  `day ∈ [今天-(days-1), 今天]`（UTC+8 自然日），按 `(server_id, node_tag)`
  聚合；
- `bytes` 是 `SUM(weighted)`：与 `/me/summary` 的已用流量、配额判定同一口径
  （按套餐方向 × 节点倍率加权后的字节），不是原始上下行之和；
- 只返回当前套餐/授权范围内仍然可见的节点。节点被删除后历史行保留：这类
  行 `node_deleted = true`、`node_name = "已删除"`、`node_id = null`；
- `share = bytes / 本次返回的全部节点 bytes`，范围 0..1；总量为 0 时全部为 0；
- 按 `bytes` 降序，同值按 `server_id`、`node_tag` 升序，输出稳定。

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

### 数据来源

| 字段 | 来源 |
|---|---|
| `package.speed_limit_kbps` | `packages.speed_limit_kbps`（经主套餐实例） |
| `items[].bytes` | `traffic_node_daily.weighted` |
| `items[].share` | 本次返回节点 `bytes` 之和 |
| `online` / `last_seen_at` | `servers.status` / `servers.last_seen_at` |
| `latency_ms` / `uptime_24h` / `has_data` | `server_samples` 24h 聚合 |

### English

Three read-only member data points: the primary package's approximate speed
limit, per-node usage, and per-node server status. All three are scoped to the
Cookie session user; there is no `user_id` / `:id` input, and a stray
`user_id` query parameter is ignored rather than honored.

`GET /api/v1/me/summary` now includes `package.speed_limit_kbps` from the
primary package instance's `packages.speed_limit_kbps`. `null` means unlimited
(legacy row), `0` means explicitly unlimited, and a positive value is the kbps
tier. It follows the same "primary package" choice as `package` itself. This is
an Xray `bufferSize` approximation, not an exact bandwidth cap.

`GET /api/v1/me/node-usage?days=7` accepts `days` in 1..=30 (default 7) and
aggregates `traffic_node_daily` for the session user by `(server_id, node_tag)`
over the UTC+8 day window. `bytes` is `SUM(weighted)`, matching the quota
usage reported by `/me/summary`; `share` is `bytes / total bytes` in 0..1 and
is 0 when the total is 0. Only nodes still in the user's current package scope
are returned. Deleted nodes keep their historical rows and are marked with
`node_deleted: true`, `node_name: "已删除"`, and `node_id: null`. Items are
sorted by `bytes` descending.

`GET /api/v1/me/node-status` uses the same renderable-node source as
`/me/summary.nodes`. `online` comes only from `servers.status`. `latency_ms`
and `uptime_24h` are computed from the last 24h of `server_samples`
(average online latency rounded to whole milliseconds; online sample ratio as
a percentage with one decimal). `has_data: false` means the server has no
samples in the window, and both metrics stay `null` instead of 0.

`online` is the **current** server state while `latency_ms` / `uptime_24h` are
**past 24h** aggregates: right after a server goes down you can still see
`online: false` next to a healthy-looking latency or uptime. Clients must treat
`online` as the availability signal, not infer it from those two metrics.
`last_seen_at` is Unix seconds and is `null` for a server that has never
connected.
