# 概览接口按服务器筛选（`?server_ids=`）

> 本轮只涉及 `crates/{domain,master}` 与 `docs/`；没有迁移、没有改响应里既有
> 字段的形状（只新增 `scope` / `warnings` / `global` 三个键）。
>
> English follows the Chinese section.

## 1. 参数形式

```
GET /api/v1/overview?days=7&server_ids=<uuid>,<uuid>,...
```

- 支持两种写法：`?server_ids=a,b,c`（逗号分隔）与
  `?server_ids=a&server_ids=b`（重复参数）；服务端把两者合并后再去重、排序
  （全部重复项按出现顺序参与解析，不存在「只取最后一个」的歧义）。
- 每个 id 必须是 UUID；`Uuid::parse_str` 接受大写、无连字符等写法，服务端统一
  归一到**小写连字符**形式（与库里 `Uuid::new_v4().to_string()` 一致），再去重、
  升序排序。因此 `?server_ids=b,a` 与 `?server_ids=a,b,b` 是同一个筛选、也是
  同一个缓存 key。
- 空项（`a,,b`、首尾逗号、纯空白）直接跳过。
- 上限按**传输方式**区分，都按**解码、去重后**的 id 数判断：
  - **GET**（查询串的 `server_ids` 或 `server_ids_b64u`）最多 **128** 个
    （`MAX_GET_FILTER_SERVERS`，与 Web 的 `SERVER_IDS_GET_LIMIT` 完全一致）。
    超过返回 400 `query.server_ids_too_many_get`，`params` 为
    `{ "limit": 128, "actual": <n> }`，双语错误信息明确提示改用 POST。
    不是按 URL 字符串长度粗略拒绝：同一个 id 重复写 129 次去重后仍只有 1 个
    筛选条件，不会报错。128 个 legacy UUID 的 GET 约 4.8 KB、128 个 compact
    约 2.7 KB，都在 nginx 默认 8 KB 请求行内——Web 不再把大筛选塞进 GET，
    也不依赖反代放大请求行。
  - **POST**（同一路径；JSON body 的 `server_ids` / `server_ids_b64u` 与 query
    里的筛选合并去重）最多 **500** 个（`MAX_FILTER_SERVERS`）；超过返回 400
    `query.server_ids_too_many`，`params` 为 `{ "max": 500, "count": <n> }`。
- **紧凑编码 `server_ids_b64u`**：把每个 UUID 的 16 字节直接拼接后做
  base64url（无 padding）。与 `server_ids` 合并、去重、排序；GET 时与 legacy
  共用 128 上限，POST body 时同样可到 500；非法 base64、长度不是 16 的倍数
  返回 400 `query.server_ids_invalid`。
- **POST + JSON body**：同一路径（`/api/v1/overview`、
  `/api/v1/overview/server-health`、`/api/v1/overview/chain-health`）也接受
  `POST`；`days` / `hours` / `bucket` / `summary_only` 仍在 query 上，JSON body
  是 `{"server_ids":["<uuid>", ...]}`（也接受 `server_ids_b64u`）。body 不受
  请求行长度限制；空数组仍是**空筛选**（不是全站）；可以和 query 的筛选同时给，
  合并去重；POST 的 500 上限与非法 UUID 校验完全相同。Cookie 会话的 POST 走
  既有的同源 CSRF 校验；反代需允许 JSON 请求体（nginx 默认
  `client_max_body_size 1m` 足够）。
  - 若旧客户端的超限 GET 在到达主控前先被反代按请求行上限拦下，会得到反代的
    **414**；升级 Web 或改用 POST 即可。主控能收到请求时返回上面的 400
    `query.server_ids_too_many_get`，不会静默截断或让 SQL 在运行时失败。
- **Web 行为**：≤128 个 id 继续用 legacy GET（兼容旧主控）；>128 个 id 自动
  POST（旧主控无 POST 路由 404/405 时回退 legacy GET，此时由旧主控的 500
  上限决定，可能仍需按旧版说明放宽反代请求行）。新主控 GET >128 一律拒绝并
  提示 POST。
- 不传 `server_ids` = 全站（`scope.filtered = false`）。

## 2. 过滤语义表

| 响应字段 | 带 `server_ids` 时 | 说明 |
|---|---|---|
| `kpi.servers_online` / `kpi.servers_total` | **只统计选中服务器** | `servers.id IN (...)` |
| `kpi.nodes` | **只统计选中服务器上的节点** | `nodes.server_id IN (...)` |
| `kpi.uptime_24h` | **只平均选中服务器** | 没有采样的服务器仍不参与均值 |
| `kpi.traffic_today` / `kpi.traffic_month` | **只统计选中服务器** | `traffic_daily_rollup` 的 `scope='server'` + `key IN (...)` |
| `series`（按天趋势） | **只统计选中服务器** | 同上；新主控每项另带真实计费口径 `weighted`（旧主控无此字段） |
| `protocols[].nodes` | **只数选中服务器上的节点** | `nodes.server_id IN (...)` |
| `protocols[].traffic_7d` | **只统计选中服务器** | 原始 `traffic_node_daily` / `traffic_daily`（见第 4 节） |
| `protocol_series` | **只统计选中服务器** | 同上 |
| `top`（Top 服务器） | **只列选中服务器** | `servers.id IN (...)`，最多 5 台 |
| `top_users` | **只统计选中服务器上的流量** | 原始 `traffic_daily.server_id IN (...)` |
| `top_nodes` | **只统计选中服务器上的流量** | 原始 `traffic_node_daily.server_id IN (...)` |
| `package_split` | **只统计选中服务器上产生的流量** | 由 `top_users` 同一份用户流量归集 |
| `global.users_total` / `global.package_instances` / `global.package_templates` | **不变（全局）** | `scope.global = true` 标注 |
| `chains`（链 / 转发 / 握手失败） | **不变（全局）** | 见第 7 节「未做项」 |
| `scope` / `warnings` | 本次筛选的元信息 | 见第 3 节 |

**空数组**（`?server_ids=` 或全是空项）= 筛选后没有任何服务器：返回
**空结果**（KPI 全 0、`series` 仍补齐窗口日期但值为 0、所有数组为空数组），
**不是**回落到全站数字。`scope.filtered = true`、`scope.servers_matched = 0`
是前端显示空态的依据；`global` 与 `chains` 仍返回真实全局值。

**未知 id**（格式合法、库里不存在）：忽略并计入 `warnings.unknown_ids`，
其余命中项照常参与筛选；全部未知时同样是空结果。

**非法 id 格式**：400 `query.server_ids_invalid`，`params.value` 带出错的那一项。
不静默忽略——拼错一个字符应该立刻看到错误，而不是拿到一份少了服务器的报表。

## 3. 响应片段

```jsonc
{
  "kpi": { "servers_online": 1, "servers_total": 1, "nodes": 2,
           "traffic_today": 100, "traffic_month": 100, "uptime_24h": 1.0 },
  "series": [ /* 7 项，按天补齐；只有选中服务器的数字 */ ],
  "protocol_series": [ /* … */ ],
  "protocols": [ /* … */ ],
  "chains": { "total": 0, "degraded": 0, "blocked": 0,
              "forwards_total": 0, "forwards_failing": 0,
              "handshake_failures": 0 },          // 全局口径，不受筛选影响
  "top": [ { "server_id": "3f1a…0001", "kind": "server", "name": "香港-01",
             "traffic_7d": 100, "load1": null, "online": true, "rates": [] } ],
  "top_users": [ /* … */ ],
  "top_nodes": [ /* … */ ],
  "package_split": [ /* … */ ],
  "global": { "users_total": 2, "package_instances": 1, "package_templates": 1 },

  "scope": {
    "server_ids": ["3f1a1c2e-0000-4000-8000-000000000001"],
    "servers_matched": 1,
    "filtered": true,
    "global": true
  },
  "warnings": { "unknown_ids": [] }
}
```

- `scope.server_ids` 是**实际生效**（命中库）的 id，不是请求原文：未知 id 与
  重复项不会出现在这里，只在 `warnings.unknown_ids` 里。
- `scope.servers_matched` = 命中库的台数；不传参数时固定 0。
- `scope.filtered` = 请求是否带了 `server_ids`（空数组也是 `true`）。
- `scope.global` 固定 `true`：响应里的 `global` 与 `chains` 是全局口径，前端可
  据此给这两块加「全局」提示。
- 既有字段（`kpi` / `series` / `protocols` / `chains` / `top*` / `package_split`）
  的形状完全不变；这是**新增**字段，旧前端可以忽略。
- `series[]` 在第十四轮剩余低优先级新增 `weighted`（纯增量）：它是
  `traffic_daily_rollup.weighted` 的当日合计（节点倍率 / 规则换算后的真实
  计费口径，与 `/api/v1/stats/traffic` 的 `weighted` 同源），不是
  `uplink + downlink`。筛选与全站路径都返回它。旧主控缺少该字段时，前端明确
  按 `uplink + downlink` 回落并显示「旧主控未返回计费流量」标签（中英词典
  `overview.trafficWeightedFallback`），旧前端只读 raw 字段不受影响。空结果
  的补零 `series[]` 也带 `weighted: 0`。
- 响应头与旧接口一致：`Vary: Cookie` + `X-Overview-Cache: hit|miss`。

## 4. 查询与索引（`EXPLAIN QUERY PLAN`）

会话缓存命中时只做非流量部分；下面是**冷查询**（`CACHE=0` 等价路径）用到的
SQL。计划在「按迁移建库、不跑 `ANALYZE`」的库上采集（与主控运行方式一致；
`scripts/bench-overview.sh` 会 `ANALYZE`，届时 `key IN (...)` 的查询会改走
`idx_traffic_daily_rollup_key_day`，见 `docs/OVERVIEW-PERF.md`）。

| 查询 | 计划 |
|---|---|
| KPI 今日/本月 | `SEARCH traffic_daily_rollup USING PRIMARY KEY (scope=? AND day=? AND key=?)`、`… (scope=? AND day>? AND day<?)` |
| 日趋势 | `SEARCH traffic_daily_rollup USING PRIMARY KEY (scope=? AND day>? AND day<?)` |
| Top 服务器（带筛选） | `SEARCH s USING INDEX sqlite_autoindex_servers_1 (id=?)` + `SEARCH t USING PRIMARY KEY (scope=? AND day>? AND day<?) LEFT-JOIN` |
| Top 用户 / 套餐 | `SEARCH traffic_daily USING INDEX idx_traffic_daily_server_day (server_id=? AND day>? AND day<?)` |
| 协议归属 / Top 节点 | `SEARCH traffic_node_daily USING INDEX idx_traffic_node_daily_server_day (server_id=? AND day>? AND day<?)`，JOIN `nodes` 走 `(server_id, tag)` |
| 历史兜底（`subject` 带 `@`） | `idx_traffic_daily_server_day` + `NOT EXISTS` 走 `idx_traffic_node_daily_node (server_id=? AND node_tag=? AND day=?)`（覆盖索引） |
| 节点计数 | `idx_nodes_server_created (server_id=?)` |
| 服务器计数 / 可用率 | `servers` 主键、`server_samples` 主键 `(server_id, ts)` |

为什么分成两条路径：

- **服务器维度**（KPI 今日/本月、日趋势、Top 服务器）继续读日汇总
  `traffic_daily_rollup` 的 `server` scope：`key IN (...)` 把候选集限定在选中
  服务器，行数上限仍是「服务器数 × 天数」，与全站口径同阶，**不会**退化成
  「用户数 × 天数」；
- **用户/节点维度**（Top 用户、套餐分布、协议归属、Top 节点）必须回原始账本：
  `subject` scope 没有服务器维度；`node` / `legacy` scope 的 key 是
  `server_id \x1f node_tag`（前缀无法用 `IN` 表达）。原始表的
  `(server_id, day)` 索引正好覆盖这个条件，`traffic_daily.server_id` 就是
  需求里指定的过滤列；
- 筛选到空集时 `IN (...)` 拼成 `(NULL)`（`x IN (NULL)` 永不为真），所有查询
  自然返回「没有匹配行」，不需要为这种情况写第二套 SQL。

查询次数固定、与服务器数无关：KPI 1 条、日趋势 1 条、协议归属 1 条、Top 卡
1 条、Top 服务器 1 条 + 采样 1 条、计数/全局 2 条；**没有 N+1**。

回归测试：`crates/domain/tests/query_plan.rs::overview_server_filter_queries_use_their_indexes`
断言上述查询都走索引（`PRIMARY KEY` 或具名索引），且计划里没有
`SCAN <table>` 式整表扫描。

## 5. 缓存策略

`crates/master/src/state.rs` 的 `OverviewTrafficCache` 仍然只缓存**流量派生**
的 `TrafficSnapshot`（KPI 流量、日趋势、协议、四张 Top 卡），TTL 12 秒
（`PIERWAVE_OVERVIEW_CACHE_SECS`，`0` 关闭）。本轮只改 key：

```rust
enum OverviewTrafficKey {
    Snapshot { days: i64, server_ids: Option<Vec<String>> },
}
```

- key = **`(days, 规范化后的 server_ids)`**。`None`（不筛选）与
  `Some(vec![])`（筛选到空集）是**不同**的 key；
- id 在路由层已去重、升序，所以参数顺序不同也命中同一条；
- 缓存 key 包含筛选后有两个直接好处：先请求全量再筛选不会拿到全站数字；
  反之筛选结果也不会污染全量请求。测试
  `routes::overview::tests::overview_cache_is_keyed_by_server_ids` 正反两个
  方向都验证了；
- 条目上限 64：`server_ids` 组合可能远多于 `days`，超过上限时先清过期条目、
  再淘汰最早写入的一条（12 秒 TTL 下不值得引入 LRU）；
- `clear()` 语义不变（恢复备份等管理员动作显式失效），计费入账仍不失效；
- 非流量部分（服务器/节点计数、24h 可用率、Top 服务器、链路健康、全局计数）
  每次现算，不进缓存——新建节点或服务器上线立刻可见。

**语义边界**：缓存是 TTL 语义，不是强一致。筛选结果与全站一样最多陈旧 12 秒；
计费/账单/订阅额度始终读原始账本。

## 6. 同一参数也用于服务器态势（`/api/v1/overview/server-health`）

`GET /api/v1/overview/server-health?hours=&bucket=&server_ids=` 复用**完全相同**
的解析、归一化、未知 id / 非法 id，以及 GET 128 / POST 500（去重后）上限语义，并且：

- `servers` 只返回选中的服务器；
- `summary` 按筛选集合**重算**（24h 在线率按样本加权、异常台数、最坏磁盘、
  24h 无采样台数 `servers_without_samples`），不需要前端再算一遍；
- 空数组 = 空结果（`servers: []`，`summary` 四个字段 `null`/`0`），不是全站；
- 缓存 key = `(hours, bucket, summary_only, 规范化后的请求 server_ids)`，未知
  id 也在 key 里，因为 `scope` / `warnings` 与 body 一起缓存；`summary_only`
  区分「全量桶」与「只要 24h 汇总」两份不同的 body（见
  [FX-AND-SERVER-HEALTH.md](FX-AND-SERVER-HEALTH.md)）；
- 每个桶额外下发 `online_ratio` / `samples`（以及每台服务器的当前
  `status` / `online`），前端可据此做加权展示。细节见
  [FX-AND-SERVER-HEALTH.md](FX-AND-SERVER-HEALTH.md)。

## 7. 测试

领域层（`crates/domain/src/repo.rs::overview::tests`）：

1. `server_filter_normalizes_and_deduplicates_ids`：去重、排序、空集判定；
2. `server_filter_scopes_server_and_traffic_but_not_global_counts`：两台各 100，
   筛一台得 100；在线/总数、节点数、可用率、Top 服务器、协议节点数、Top
   用户/节点/套餐都只算选中服务器；`global` / `chains` 不变；两台都选 = 全站；
3. `empty_server_filter_returns_empty_result_but_keeps_global_counts`：空数组 →
   全 0 + 空数组 + 全局计数与链路健康不变；
4. `filtering_to_the_only_server_matches_the_unfiltered_snapshot`：唯一服务器时
   「筛选」与「全站」逐字段相等（含历史 `user@tag` 兜底、已删节点归 `unknown`、
   归因失败只算一次）——两条 SQL 路径口径对齐的回归测试。

路由层（`crates/master/src/routes/overview.rs::tests`）：

1. `overview_server_ids_filter_traffic_and_scope`：单台 / 多台 / 顺序与重复 /
   `scope` 与 `warnings`；
2. `overview_server_ids_empty_array_returns_empty_result_and_keeps_globals`：
   空数组（`?server_ids=`）；
3. `overview_server_ids_unknown_are_reported_and_ignored`：未知 id 与「全部未知」；
4. `overview_rejects_invalid_server_ids_with_400`：非法格式与 GET 超过 128 个
   （`query.server_ids_too_many_get`，`params.limit = 128` / `actual`）；
   `get_server_ids_limit_is_128_while_post_accepts_500`：三个接口 GET 128 成功、
   GET 129（legacy 与 compact）400、POST 129/500 成功、POST 501 仍
   `query.server_ids_too_many`（`params.max = 500`）；
5. `overview_server_ids_requires_admin`：非管理员 403、未登录 401；
6. `overview_cache_is_keyed_by_server_ids`：先全量后筛选、先筛选后全量都不串；
7. 既有契约测试更新：顶层键集合 = 旧 9 个 + `scope` / `warnings` / `global`。

`state` 层：`overview_cache_key_includes_the_server_filter` /
`overview_cache_evicts_entries_above_the_cap`。

服务器态势（同文件 `routes::overview::tests`）：
`server_health_bucket_exposes_sample_weight_and_online_ratio`（7/12 → 0.5833）、
`server_health_server_ids_filter_recomputes_summary`（单台/多台/筛选后 summary）、
`server_health_servers_without_samples_counted_over_filtered_scope`（无采样台数：
采样/无采样混合、离线但仍有采样、按 `server_ids` 筛选、空集、未知 id、
`summary_only` 与全量一致）、
`server_health_server_ids_edge_cases_match_overview_semantics`（空/未知/非法/
GET 128 / POST 500 去重后上限）、`server_health_cache_is_keyed_by_server_ids`（None 与 Some([])
隔离、未知 id 不串 warnings）；恢复备份清缓存见
`routes::backup::tests::successful_restore_clears_overview_and_server_health_caches`。

## 8. 未做项

- **`chains` 不按服务器筛**：一条链的成员可以分布在多台服务器上（还有
  `forwards` / 双向成员），「按服务器切链」没有唯一答案，会产生重复计数；
  本轮保持全局口径，并在 `scope.global = true` 里标注。
- 只能按具体服务器 id 筛，不能按分组名 / 国家 / 在线状态等条件筛；GET 上限
  128 个、POST 上限 500 个 id，也没有分页/搜索式的筛选接口。服务器很多时前端应让用户选具体的
  几台，而不是「全选再裁」。
- 缓存仍是进程内 TTL 语义，多实例部署不互相通知；恢复备份重启后各实例都从空
  缓存开始。
- 不改 `web/`（另一条 lane 负责筛选控件与「全局」提示的展示），不改
  `crates/proto`、`crates/agent`，没有新增迁移。

---

# Overview API server filter (`?server_ids=`)

This round only touches `crates/{domain,master}` and `docs/`. No migration is
needed, and the shapes of the existing response fields are unchanged (only
`scope`, `warnings` and `global` are added).

## Parameter

`GET /api/v1/overview?days=7&server_ids=<uuid>,<uuid>,...`

Both the comma-separated form (`?server_ids=a,b,c`) and the repeated form
(`?server_ids=a&server_ids=b`) are accepted; they are merged before dedupe and
sort, in order of appearance. Each entry must be a UUID; uppercase and
non-hyphenated forms are accepted and normalized to lowercase hyphenated form
(the same representation `Uuid::new_v4().to_string()` produces), then deduped
and sorted, so `?server_ids=b,a` and `?server_ids=a,b,b` are the same filter and
the same cache key. Empty entries are skipped. At most **128** ids are accepted on **GET** (either `server_ids` or
`server_ids_b64u`, counted **after decode and dedupe**), matching the web
client's `SERVER_IDS_GET_LIMIT`; more returns 400
`query.server_ids_too_many_get` with `params: { "limit": 128, "actual": <n> }`
and a bilingual message telling clients to use POST. This is not a crude URL
length rejection: the same id repeated 129 times still dedupes to one filter
and is accepted. 128 legacy UUIDs are ~4.8 KB and 128 compact ids ~2.7 KB, both
inside nginx's default 8 KB request line, so the web client no longer depends
on enlarged proxy request-line limits. `POST` accepts up to **500** ids after
dedupe (query and JSON body sources merged), otherwise 400
`query.server_ids_too_many` with `{ "max": 500, "count": <n> }`.

**Compact encoding `server_ids_b64u`.** Concatenate the 16 raw bytes of every
UUID and base64url-encode them without padding. It merges with `server_ids`,
dedupes and sorts; GET shares the 128 cap, POST bodies accept up to 500.
Invalid base64 or a byte length that is not a multiple of 16 returns 400
`query.server_ids_invalid`.

**POST + JSON body.** The same paths (`/api/v1/overview`,
`/api/v1/overview/server-health`, `/api/v1/overview/chain-health`) also accept
`POST`; `days` / `hours` / `bucket` / `summary_only` stay in the query and the
JSON body is `{"server_ids":["<uuid>", ...]}` (it also accepts
`server_ids_b64u`). The body is not bound by request-line limits; an empty array
is still an empty filter (not all servers); query and body filters are merged
and deduped; the POST cap of 500 and invalid-UUID validation are identical.
Cookie-authenticated POST goes through the existing same-origin CSRF check; the
proxy must allow a JSON body (nginx's default `client_max_body_size 1m` is enough).
An oversized legacy GET may still be stopped by a reverse proxy's request-line
limit with **414** before reaching the master; upgrade the web client or use
POST. When the request does reach the master it returns the explicit 400
`query.server_ids_too_many_get` above.

**Web behaviour.** Up to 128 ids keep using legacy GET (compatible with old
masters); above 128 the web client switches to POST automatically (if an old
master has no POST route and returns 404/405, it falls back to legacy GET,
which is bounded by that old master's 500 cap and may still need the old proxy
request-line setting). A new master always rejects GET with more than 128 ids
and points the client at POST. Omitting the parameter means all servers
(`scope.filtered = false`).

## Semantics

Server-related fields (online/total servers, node count, 24h uptime, Top
servers, per-protocol node counts) and traffic-related fields (today/month
traffic, daily series, protocol distribution/series, Top users/nodes/packages)
count only the selected servers. `global` (`users_total`,
`package_instances`, `package_templates`) and `chains` are **global** and carry
`scope.global = true`.

An **empty array** (`?server_ids=` or only empty entries) means "the filter
matched no servers": the response is an **empty result** (all KPIs zero, the
series is still padded with zero points, every list is empty) rather than the
global numbers; `scope.filtered = true` and `scope.servers_matched = 0` are the
frontend's empty-state signal. **Unknown ids** are ignored and listed in
`warnings.unknown_ids`; if all ids are unknown the result is empty as well. An
**invalid UUID** is a 400 `query.server_ids_invalid` (with the offending value in
`params.value`), never a silent drop.

Since the remaining Round-14 low-priority item, every `series[]` point also has
an additive `weighted` field: the day's real billed total from
`traffic_daily_rollup.weighted` (node ratios / rules applied, same basis as
`/api/v1/stats/traffic`'s `weighted`), not `uplink + downlink`. Both the
unfiltered and the server-filtered paths return it, and zero-padded empty
results carry `weighted: 0`. Old masters omit the field; the web client then
explicitly falls back to `uplink + downlink` and shows the
`overview.trafficWeightedFallback` label in Chinese or English. Older clients
that only read `uplink` / `downlink` are unaffected.

## Response

```jsonc
"scope": { "server_ids": ["…"], "servers_matched": 1,
           "filtered": true, "global": true },
"global": { "users_total": 2, "package_instances": 1, "package_templates": 1 },
"warnings": { "unknown_ids": [] }
```

`scope.server_ids` lists the ids that actually exist (unknown ones only appear in
`warnings.unknown_ids`); `servers_matched` is the number of matched servers (0
when unfiltered); `filtered` is true whenever `server_ids` was supplied (even
when empty); `global` is always true and marks `global` + `chains` as
global-scope. Existing fields keep their exact shape, so older clients can
ignore the new keys.

## Queries and indexes

Server-dimension numbers keep reading the daily rollup (`scope = 'server'` with
`key IN (...)`), so they stay bounded by servers × days instead of users × days.
User/node-dimension numbers must read the raw ledgers: the `subject` scope has no
server dimension, and `node`/`legacy` keys are `server_id \x1f node_tag`, which
`IN` cannot express. There, `traffic_daily.server_id` / `traffic_node_daily.server_id`
are filtered directly through `idx_traffic_daily_server_day` and
`idx_traffic_node_daily_server_day`.

Measured plans (schema from migrations, no `ANALYZE`, matching how the master
runs; the benchmark script does `ANALYZE`, after which the `key IN (...)` queries
use `idx_traffic_daily_rollup_key_day`):

| Query | Plan |
|---|---|
| KPI today/month | `SEARCH traffic_daily_rollup USING PRIMARY KEY (scope=? AND day=? AND key=?)` / `(scope=? AND day>? AND day<?)` |
| Daily series | `SEARCH traffic_daily_rollup USING PRIMARY KEY (scope=? AND day>? AND day<?)` |
| Top servers (filtered) | `SEARCH s USING INDEX sqlite_autoindex_servers_1 (id=?)` + `SEARCH t USING PRIMARY KEY (scope=? AND day>? AND day<?) LEFT-JOIN` |
| Top users / packages | `SEARCH traffic_daily USING INDEX idx_traffic_daily_server_day (server_id=? AND day>? AND day<?)` |
| Protocols / Top nodes | `SEARCH traffic_node_daily USING INDEX idx_traffic_node_daily_server_day (server_id=? AND day>? AND day<?)` |
| Legacy fallback | `idx_traffic_daily_server_day` + `NOT EXISTS` via covering `idx_traffic_node_daily_node` |
| Node counts | `idx_nodes_server_created (server_id=?)` |
| Server counts / uptime | `servers` and `server_samples` primary keys |

An empty filter is emitted as `IN (NULL)` (never true), so every query naturally
returns no rows without a second SQL variant. The number of queries is fixed and
independent of the server count (no N+1).
`crates/domain/tests/query_plan.rs::overview_server_filter_queries_use_their_indexes`
asserts that these queries use an index and never a plain table scan.

## Cache

`OverviewTrafficCache` still caches only the traffic-derived `TrafficSnapshot`
with a 12 s TTL. Its key is now `(days, normalized server_ids)`, where
`None` (unfiltered) and `Some(vec![])` (filtered to nothing) are distinct. Ids
are deduped and sorted before the lookup, so parameter order does not matter.
The key change is what stops "full request first, filtered request second" from
serving stale global numbers (and vice versa); the route test
`overview_cache_is_keyed_by_server_ids` covers both directions. The map is
capped at 64 entries, dropping expired entries first and then the oldest one.
`clear()` semantics are unchanged (explicit admin actions only), and billing
writes still never invalidate the cache. Non-traffic parts are computed on every
request and never cached.

## The same parameter on `/api/v1/overview/server-health`

The health aggregate accepts `?hours=&bucket=&server_ids=` with exactly the same
parsing, normalization, unknown/invalid ID and GET 128 / POST 500 (after dedupe)
cap semantics. It returns only the
selected servers, and its `summary` is recomputed over the selected set
(sample-weighted 24 h uptime, abnormal count, worst disk, and
`servers_without_samples`, the number of selected servers with no 24 h sample),
so the frontend does not have to recompute it. An empty array means an empty
result, not the global numbers. Its cache key is `(hours, bucket, summary_only, normalized request server_ids)`,
with unknown ids included because `scope` / `warnings` are cached with the body;
`summary_only` separates the full-bucket body from the 24 h summary-only one. Each
bucket also exposes `online_ratio` / `samples` (and each server its current
`status` / `online`) for weighted rendering. See
[FX-AND-SERVER-HEALTH.md](FX-AND-SERVER-HEALTH.md) for the full contract.

## Not done

- `chains` is not filtered: a chain can span several servers (and forwards),
  so a per-server split has no single correct answer; it stays global and is
  marked by `scope.global = true`.
- Filtering only accepts concrete server ids (not group names, countries or
  online state), capped at 128 ids on GET and 500 on POST, with no
  paged/searchable server picker.
- The cache is still per-process and TTL based; multi-instance deployments do
  not coordinate invalidation.
- No `web/` changes (another lane owns the filter control and the "global"
  hints), no `proto`/`agent` changes, no migration.

## 8. 链路时延（`/api/v1/overview/chain-health`）

`GET /api/v1/overview/chain-health?hours=&bucket=&server_ids=` 复用同一套
`server_ids` 解析、归一化、未知 id / 非法 id，以及按传输方式区分的
GET 128 / POST 500（去重后）上限语义，并且：

- 保留「至少一个成员落在选中服务器」的链；链内的段仍完整返回，不按服务器
  拆段（一条链的段本来就跨两台服务器，拆开没有唯一答案）；
- 空数组 = 空结果（`chains: []`、`summary.total_chains = 0`），不是全站；
- 未知 id 忽略并进 `warnings.unknown_ids`；非法 id 400；
- `summary` 按保留的链重算；`scope.server_ids` 是命中库的 id，
  `servers_matched` 是台数；`filtered` 表示请求是否带参数（空数组也算 true）；
- 缓存 key = `(hours, bucket, 规范化后的请求 server_ids)`，未知 id 也在 key 里。

完整口径（跳映射、多路径估算、2h 当前值 / 24h 基线、诊断、查询计划）见
[CHAIN-HEALTH.md](CHAIN-HEALTH.md)。

English: `/api/v1/overview/chain-health` reuses exactly the same `server_ids`
parsing, normalization, unknown-id, invalid-id, and method-specific caps
(GET 128 / POST 500 after dedupe) semantics. It keeps chains with at least one selected member, stays a full
empty result for an empty array (not global), reports unknown ids, recomputes
`summary` over the kept chains, and caches by
`(hours, bucket, normalized request server_ids)` including unknown ids. See
[CHAIN-HEALTH.md](CHAIN-HEALTH.md) for the full contract.
