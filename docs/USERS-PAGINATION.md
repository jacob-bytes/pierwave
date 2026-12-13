# 用户列表服务端分页（`GET /api/v1/users`）

> 本轮只涉及 `crates/{domain,master}` 与 `docs/`：没有迁移、不改既有
> `UserView` 字段的形状，只在响应顶层**新增** `total` / `limit` / `offset`。
>
> English follows the Chinese section.

## 1. 请求契约

```
GET /api/v1/users?q=<用户名或订阅短码>&limit=200&offset=0
```

| 参数 | 默认 | 约束 |
|---|---|---|
| `q` | 无 | 用户名 / 订阅短码 `LIKE %q%`；`trim` 后为空 = 不搜索 |
| `limit` | `200` | `1..=200` 的整数；越界 / 非整数 → 400 |
| `offset` | `0` | `>= 0` 的整数；负数 / 非整数 → 400，**没有上界** |

- `limit` / `offset` 都接受数字字符串；非整数、负数、`limit` 超过 200 一律
  400，不做静默夹取（旧实现会把 `limit=0` 夹成 1）。
- `offset` 超过 `total` 是**合法请求**：返回 200 + `items: []`，`total` 仍是
  命中总数。这样前端翻到最后一页之后不用特判 404/400。
- 管理员权限、未登录 401 / 非管理员 403 的行为不变。

## 2. 响应契约

```jsonc
{
  "items": [ /* 当前页的 UserView，最多 limit 条 */ ],
  "total": 1234,   // q 命中总数（忽略分页）
  "limit": 200,
  "offset": 0
}
```

- `items` 只含当前页；`total` 与 `items` 使用**同一个** `WHERE`（同一个 LIKE
  模式），所以 `q` 搜索后的 `total` 是命中总数，不是全表人数。
- `total`、`limit`、`offset` 是新增字段：旧前端只读 `items`，忽略即可；
  旧客户端不传 `offset` 时仍返回前 200 条，行为与分页前一致。
- 每条 `UserView` 的字段不变（含 `packages` / `package_count` 等）。

## 3. 排序与翻页稳定性

排序固定为 `created_at DESC, rowid DESC`，`offset` 在这个有序结果上跳过。

- `rowid DESC` 是第二排序键：同一秒创建的用户不会因为 `created_at` 并列而在
  两页里重复/漏掉。
- 这是 **offset 分页**，不是游标：请求之间如果有新用户创建，后续页可能整体
  前移一条（与大多数管理后台一致）。需要严格快照时按 `created_at` / `rowid`
  自行做游标，本轮不做。
- 查询计划仍走 `users(created_at)` 索引
  （`crates/domain/tests/query_plan.rs`），不会退化成整表临时排序。

## 4. 错误码（可翻译）

错误响应沿用 `{ "code": "...", "error": "...", "params": {...} }`，前端按
`code` + `params` 翻译，不依赖中文兜底文案：

| 场景 | code | params |
|---|---|---|
| `limit` 不是整数 | `query.limit_invalid` | `min = 1`, `max = 200` |
| `limit` 不在 `1..=200` | `query.limit_out_of_range` | `min = 1`, `max = 200` |
| `offset` 不是整数 | `query.offset_invalid` | `min = 0` |
| `offset < 0` | `query.offset_out_of_range` | `min = 0` |

消息本身同时带简体中文与英文兜底；`params` 才是稳定契约。

## 5. 仓储层

`crates/domain/src/repo.rs::users` 新增：

- `list_with_query_page(pool, q, limit, offset)`：同一段 SQL 里
  `ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`；
- `count_with_query(pool, q)`：与上面完全相同的 `WHERE`，只做 `COUNT(*)`；
- `list_views_page(pool, q, limit, offset)`：先取当前页用户，再用**一次**
  `IN (...)` 把本页用户的套餐实例装配进来（无 N+1，绑定数 = 本页条数，
  上限 200）。

`list_with_query` / `list_views` 保留为 `offset = 0` 的兼容包装：订阅列表等既有
调用方不传分页参数，行为不变。`search_pattern` 是两者共用的 LIKE 模式构造，
避免 `items` 与 `total` 口径漂移。

## 6. 测试

`crates/master/src/routes/users.rs::tests`：

1. `user_listing_paginates_with_total_and_keeps_legacy_default`：205 个用户下
   不传 `offset` 仍返回前 200、`total = 206`、第二页 6 条且与第一页无重叠、
   `limit=1&offset=1`、`offset` 远超 `total` 返回空页；
2. `user_listing_search_paginates_and_counts_the_same_scope`：`q=member1` 的
   `total = 100` 且跨页不变、最后一页不足 `limit`、再往后空页、无命中
   `total = 0`；
3. `user_listing_rejects_invalid_pagination_parameters`：`limit=abc/0/201`、
   `offset=abc/-1` 全部 400 且带 `params`；边界值 `limit=1/200` 与大 `offset`
   合法。

测试直接插行造 200+ 用户（`password_hash` 用占位值），避免为每个用户跑一次
Argon2 让测试从毫秒级变成十秒级；分页查询本身仍走真实 repo + 内存 SQLite。

## 7. 未做项

- 不改 `web/`：前端仍只请求前 200 条（另一条 lane 负责接分页 UI）；
- 没有游标分页 / 跳页缓存；`total` 每次请求实时 `COUNT(*)`（有 `q` 时是
  `LIKE` 扫描，用户量特别大时应后续加 FTS 或近似计数）；
- 没有新增迁移，没有改 `crates/proto` / `crates/agent`。

---

# Server-side pagination for the user list (`GET /api/v1/users`)

This round only touches `crates/{domain,master}` and `docs/`: no migration, no
change to the shape of `UserView`, and only the new top-level `total` / `limit` /
`offset` fields.

## Request

`GET /api/v1/users?q=<username or short code>&limit=200&offset=0`

| Parameter | Default | Constraint |
|---|---|---|
| `q` | none | username / short code `LIKE %q%`; empty after `trim` = no search |
| `limit` | `200` | integer `1..=200`; out of range / non-integer → 400 |
| `offset` | `0` | integer `>= 0`; negative / non-integer → 400, **no upper bound** |

`limit` / `offset` are parsed as numeric strings. Non-integers, negative
offsets, and `limit > 200` are rejected with 400 — no silent clamping (the old
implementation clamped `limit=0` to 1). An `offset` beyond `total` is a
**valid** request: 200 with `items: []` and the unchanged `total`, so clients
can simply show an empty page instead of special-casing 404/400. Admin-only
access, 401 for anonymous and 403 for non-admins are unchanged.

## Response

```jsonc
{
  "items": [ /* current page of UserView, at most `limit` entries */ ],
  "total": 1234,   // number of rows matching `q`, ignoring pagination
  "limit": 200,
  "offset": 0
}
```

`items` contains only the current page, and `total` uses the **same** `WHERE`
(same LIKE pattern), so a search's `total` is the number of matches, not the
whole table. The three new fields are additive: old clients that only read
`items` keep working, and clients that omit `offset` still get the first 200
rows exactly as before. Each `UserView` keeps its existing fields (including
`packages` / `package_count`).

## Ordering and stability

The ordering is `created_at DESC, rowid DESC`; `offset` skips rows in that
order. `rowid DESC` is the tie-breaker, so users created within the same second
cannot appear twice or disappear between pages. This is offset pagination, not
a cursor: inserts between requests shift later pages by one row, which is the
usual admin-list behaviour. The query still uses the `users(created_at)` index
(`crates/domain/tests/query_plan.rs`) and never falls back to a full sort.

## Error codes (translatable)

| Case | code | params |
|---|---|---|
| `limit` not an integer | `query.limit_invalid` | `min = 1`, `max = 200` |
| `limit` outside `1..=200` | `query.limit_out_of_range` | `min = 1`, `max = 200` |
| `offset` not an integer | `query.offset_invalid` | `min = 0` |
| `offset < 0` | `query.offset_out_of_range` | `min = 0` |

The messages carry both Chinese and English fallbacks; `params` is the stable
contract for clients.

## Repository

`crates/domain/src/repo.rs::users` gains `list_with_query_page` (one SQL
statement with `ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`),
`count_with_query` (same `WHERE`, `COUNT(*)` only) and `list_views_page` (page
query plus one `IN (...)` query that attaches the current page's package
instances, so there is no N+1; binds = page size, capped at 200).
`list_with_query` / `list_views` remain as `offset = 0` wrappers so existing
callers such as the subscription list keep their behaviour. Both the page query
and the count build their LIKE pattern through the shared `search_pattern`
helper, keeping `items` and `total` in sync.

## Tests

In `crates/master/src/routes/users.rs::tests`: the legacy default (205 users →
first 200, `total = 206`), second/partial/beyond-total pages, `limit=1`
combination, search scoped total (`q=member1` → 100 across pages, empty last
page), and 400s for `limit=abc/0/201` and `offset=abc/-1` with `params`.
The fixtures insert rows directly (placeholder password hash) so 200+ users
stay fast; the pagination queries themselves run through the real repository on
in-memory SQLite.

## Not done

No `web/` changes (the frontend still requests the first 200 rows; another lane
owns the paging UI), no cursor pagination, and `total` is a live `COUNT(*)` per
request (`LIKE` scan when `q` is set — FTS or approximate counts are future
work). No migration and no `proto` / `agent` changes.
