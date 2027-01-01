# API Token / API tokens

[简体中文](#简体中文) | [English](#english)

---

## 简体中文

API Token 用于脚本、CI 与 MCP 等非浏览器客户端。它和浏览器 Cookie 会话**并行**：
同一个 `Authorization: Bearer pwt_...` 既能访问 `/api/v1/*`，也能访问 `/mcp`；但
**`/mcp` 只接受 admin scope**，read scope 仅限健康检查与公开状态（见下文）。

### 创建与保管

- 明文格式：`pwt_` + 64 位十六进制（两个 UUIDv4），只在创建响应里出现一次；
- 库里只存 `SHA-256(明文)` 的十六进制，和 Agent token / 会话 token 同一种方式；
- 列表接口不会返回明文或哈希；忘记后只能吊销并重新创建。
- 新 token 绑定创建者用户 id（响应与列表字段 `owner_user_id`）；通过 admin scope
  token 创建的 token 继承该 token 的属主。

### 属主与自动吊销

- 属主用户被**停用、删除或修改密码**时，其名下所有未吊销 token（包括 admin scope）
  立即吊销；用户自助改密与管理员重置他人密码/停用目标用户走同一套规则。
  重新启用账号不会让旧 token 复活。
- 属主管理员被**降级为普通用户**时，只吊销其名下仍生效的 `admin` scope token；
  普通 `read` token 保留。重新升回管理员不会让已吊销的 admin token 复活。
  鉴权另有兜底：属主当前 `role != admin` 时 admin scope token 返回 401；无属主
  旧 token 按上面的旧 token 兼容规则处理。
- **不能用自己的 admin token 自锁**：降级 / 禁用 / 删除自己的防护比较真实操作者
  用户 id（Cookie 用户或 token 的 `owner_user_id`），而不是 token id；Cookie 与
  API Token 同等返回 400 `user.cannot_demote_self` / `user.cannot_disable_self` /
  `user.cannot_delete_self`，其他管理员仍可被正常操作。
- 其他用户的 token 不受影响。
- 迁移 `0090_api_token_owner.sql` 之前的旧 token 没有创建者记录，`owner_user_id`
  为 `null`，列表里以 `owner_user_id: null` 标记。通过这种无属主 admin token
  新建的 token 也无法推导创建者，同样保持 `owner_user_id: null`；建议改用管理员
  Cookie 重新创建。后续历史数据回填（如迁移 `0091`）也不会给这些旧 token 猜测
  属主。
- **无属主旧 token 的兜底吊销**：管理员（`role = admin`）改密、停用、删除或
  降级时，除其名下 token 外，还会在**同一事务**里吊销**所有无属主旧 token**
  （read 与 admin scope 都包括；它们无法归属到某个管理员，只能保守全吊销）。
  其它用户的 token 不受影响。使用无属主旧 token 的脚本、监控或 MCP 集成会
  立即返回 401，需要重新签发 token 并绑定账号。重新启用账号不会让已吊销
  token 复活。
- **标记**：无属主旧 token 鉴权通过时，响应带
  `X-PierWave-Legacy-Token: unowned` 响应头（列表里也有 `owner_user_id: null`）。
  这不是拒绝请求，旧集成在管理员凭据变化或批量吊销前仍可用；管理员改凭据时
  会自动吊销全部无属主 token，也可随时批量吊销。
- 鉴权除检查 token 本身无效 / 过期 / 已吊销外，还校验属主存在且
  `status = active`；属主被停用或删除后返回 `401 api_token.invalid`
  （`/mcp` 为 JSON-RPC 401）。无属主旧 token 不经过属主校验，但仍受上面的
  管理员凭据变化自动吊销与显式批量吊销约束。
- **批量吊销**：`POST /api/v1/api-tokens/revoke-unowned` 一次吊销**全部**无属主
  旧 token（含 read 与 admin scope），幂等，返回 `{ ok, changed }`。这会立即让
  使用它们的脚本 / 监控 / MCP 集成返回 401，且不可恢复；集成需重新签发 token
  并绑定账号（新 token 绑定属主）。设置页在存在仍生效的无属主 token 时显示提示与
  「批量吊销无属主 Token」按钮，并给出同样的后果说明。

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/v1/api-tokens` | 列表（名称、scope、属主 `owner_user_id`、创建/上次使用/过期/吊销时间）；仅管理员 |
| `POST` | `/api/v1/api-tokens` | `{ name, scope, expires_at? }` → `{ token, item }`，`token` 仅此一次；仅管理员 |
| `DELETE` | `/api/v1/api-tokens/{id}` | 吊销（幂等）；仅管理员 |
| `POST` | `/api/v1/api-tokens/revoke-unowned` | 批量吊销全部无属主旧 token（含 read/admin，幂等），返回 `{ ok, changed }`；仅管理员 |

`scope` 只能是：

| scope | 权限 |
|---|---|
| `read`（默认） | 只能访问 `/api/v1/health`、`/api/v1/ready` 与 `/api/v1/public/status`；其它 GET 返回 `403 api_token.sensitive_endpoint`，写操作返回 `403 api_token.read_only`，**不能用于 MCP**（`403 api_token.mcp_requires_admin`） |
| `admin` | 等同管理员会话，可读写；MCP 必须使用 admin |

**read token 只能访问健康检查与公开状态，MCP 一律需要 admin。** `/mcp` 的 5 个工具虽然只读，
但返回服务器地址、用户清单与链拓扑，与 REST 敏感 GET 是同一份数据；因此 read scope 调用
`/mcp` 一律返回 JSON-RPC `403`，`error.data.code = "api_token.mcp_requires_admin"`。
把 MCP 当成「只读所以 read 够用」的旧用法会失效，请改用 admin scope 的 token。

「仅管理员」指 Cookie 管理员或 **admin scope** 的 token；read scope 连 token 列表也不能看
（返回 `403 api_token.sensitive_endpoint`）。

### read 只用于健康检查与公开状态

read scope 的定位是**健康检查与监控探针**，不是「能看大部分数据的只读账号」。
它只允许三个精确路径：

| 路径 | 说明 |
|---|---|
| `/api/v1/health` | 面板存活与名称（不含版本） |
| `/api/v1/ready` | 就绪探针（数据库 + 主密钥可用时 200，否则 503；不返回错误细节） |
| `/api/v1/public/status` | 公开状态页（本身无需登录） |

除这三个路径外的所有 `/api/v1/*` GET 一律返回 `403 api_token.sensitive_endpoint`，
包括但不限于 overview / stats / enforcement / forward-traffic / servers / nodes /
users / subscriptions / agent-upgrades/batches。要读业务数据请用 admin scope。

匹配是**精确路径**：`/api/v1/health/extra`、`/api/v1/ready/extra`、`/api/v1/public/status/extra` 都不会
被放行。`SENSITIVE_READ_PREFIXES` / `SENSITIVE_READ_DETAIL_PREFIXES` 仍保留为纵深
防御名单：即使未来某个接口被加进 allowlist，只要它在敏感名单里仍会被拒绝。
allowlist 与敏感名单集中定义在 `crates/master/src/auth.rs`。

匿名 `/api/v1/health` 不再返回版本号；登录后读取面板版本用
`GET /api/v1/version`（任何已认证会话，返回 `{ "version": "..." }`）。read scope
token 仍只允许 `/api/v1/health`、`/api/v1/ready` 与 `/api/v1/public/status`，不包含版本接口。

### 鉴权与限流

- 请求头：`Authorization: Bearer pwt_...`；
- 无效、已过期、已吊销 → `401 api_token.invalid`；
- 每个 token 每分钟 120 次（普通 API 与 `/mcp` 共用额度），超出 → `429 api_token.rate_limited`
  （带 `Retry-After`）；
- 属主不存在或不是 `active` → `401 api_token.invalid`；
- 无属主旧 token → 响应带 `X-PierWave-Legacy-Token: unowned`（管理员凭据变化前
  仍可用；凭据变化会全部自动吊销，也可批量吊销）；
- `last_used_at` 在内存里聚合，每 10 秒批量写回一次库，不在每个请求上写 SQLite。

### 审计

`api_token.create` 与 `api_token.revoke` 只记录名称、scope、过期时间、属主与目标 id；
**不记录明文，也不记录哈希**。

### curl 示例

```bash
# 创建（用管理员 Cookie 或 admin scope token）
curl -s -b cookie.txt -X POST http://127.0.0.1:8787/api/v1/api-tokens \
  -H 'Content-Type: application/json' \
  -d '{"name":"CI","scope":"read"}'

# 读：脚本用 Bearer（read token 仅允许健康检查/公开状态）
curl -s -H "Authorization: Bearer pwt_..." http://127.0.0.1:8787/api/v1/health

# 写：read scope 会 403 api_token.read_only
curl -s -X PATCH -H "Authorization: Bearer pwt_..." \
  -H 'Content-Type: application/json' \
  -d '{"panel_name":"x"}' http://127.0.0.1:8787/api/v1/settings
```

### 界面

![Token 列表](images/api-tokens/list-1440-dark.png)

![创建后一次性明文（已脱敏）](images/api-tokens/reveal-once-1440-dark.png)

MCP 的 HTTP 接入见 [MCP.md](./MCP.md#http-接入streamable-http)。

---

## English

API tokens are for scripts, CI and MCP clients. They work **alongside** browser
cookie sessions: the same `Authorization: Bearer pwt_...` header works for both
`/api/v1/*` and `/mcp`, but **`/mcp` only accepts the admin scope** — read scope is
limited to health checks and public status (see below).

### Creation and storage

- Plaintext format: `pwt_` + 64 hex characters (two UUIDv4s), returned once at
  creation only;
- only `SHA-256(plaintext)` in hex is stored — the same approach as agent and
  session tokens;
- list responses never contain the plaintext or the hash. If lost, revoke and
  create a new one.
- New tokens are bound to the creator's user id (`owner_user_id` in the create
  response and list); a token created through an admin-scoped token inherits that
  token's owner.

### Ownership and automatic revocation

- Disabling, deleting or changing the password of the owner immediately revokes
  every non-revoked token owned by that user, including admin-scoped tokens. Self
  password changes and an administrator resetting another user's password or
  disabling that user follow the same rule. Re-enabling the account does not
  revive old tokens.
- Demoting an owner from administrator to regular user revokes every active
  `admin`-scoped token of that owner while keeping `read` tokens. Re-promoting the
  owner never revives revoked admin tokens. Authentication also checks the
  owner's **current** role as a fallback: an admin-scoped token whose owner is
  not an administrator returns 401 (`owner_user_id = null` legacy tokens keep the
  compatibility rule above).
- **Self-lockout protection uses the real actor**: demote / disable / delete self
  compares the acting user id (the Cookie user, or an API token's
  `owner_user_id`), not the token id. Cookie sessions and API tokens both get
  400 `user.cannot_demote_self` / `user.cannot_disable_self` /
  `user.cannot_delete_self`; other administrators remain operable.
- Other users' tokens are unaffected.
- Tokens created before migration `0090_api_token_owner.sql` have no recorded
  creator and keep `owner_user_id = null`, marked by `owner_user_id: null` in the
  list. New tokens created through such an unowned admin token also cannot derive
  a creator and keep `owner_user_id = null`; use an administrator cookie to create
  a replacement. Later legacy backfills (such as migration `0091`) never guess an
  owner for these old tokens either.
- **Fallback revocation for ownerless legacy tokens:** when an administrator
  (`role = admin`) changes their password, is disabled, deleted or demoted, the
  same transaction also revokes **every ownerless legacy token** (both read and
  admin scopes; they cannot be attributed to one administrator, so all of them
  are revoked conservatively). Other users' tokens are unaffected. Scripts,
  monitoring or MCP integrations using ownerless legacy tokens immediately
  receive 401 and must reissue the token bound to an account. Re-enabling an
  account never revives revoked tokens.
- **Marking:** a successful ownerless legacy token authentication carries the
  `X-PierWave-Legacy-Token: unowned` response header (the list also shows
  `owner_user_id: null`). The request is not rejected — old integrations keep
  working until an administrator's credentials change or the tokens are revoked
  in bulk; credential changes revoke every ownerless legacy token and
  administrators can also revoke them in bulk at any time.
- Authentication checks not only the token itself (invalid / expired / revoked)
  but also that the owner exists and is `active`; an inactive or deleted owner
  yields `401 api_token.invalid` (`/mcp` uses a JSON-RPC 401). Ownerless legacy
  tokens skip the owner check but remain subject to the administrator
  credential-change automatic revocation and explicit bulk revoke above.
- **Bulk revoke:** `POST /api/v1/api-tokens/revoke-unowned` revokes **all**
  ownerless legacy tokens (read and admin scopes) in one call; idempotent and
  returns `{ ok, changed }`. Scripts, monitoring or MCP integrations using them
  immediately receive 401 and cannot be restored; reissue the tokens bound to an
  account (new tokens are bound to their creator). The settings page shows a notice and a
  "Revoke all ownerless tokens" button whenever active ownerless tokens exist,
  with the same consequence text.

### Endpoints

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/api/v1/api-tokens` | List (name, scope, owner `owner_user_id`, created/last used/expires/revoked); administrators only |
| `POST` | `/api/v1/api-tokens` | `{ name, scope, expires_at? }` → `{ token, item }`; `token` is shown once; administrators only |
| `DELETE` | `/api/v1/api-tokens/{id}` | Revoke (idempotent); administrators only |
| `POST` | `/api/v1/api-tokens/revoke-unowned` | Revoke all ownerless legacy tokens (read and admin, idempotent), returns `{ ok, changed }`; administrators only |

`scope` is one of:

| scope | Permission |
|---|---|
| `read` (default) | Only `/api/v1/health`, `/api/v1/ready` and `/api/v1/public/status`; other GETs return `403 api_token.sensitive_endpoint`, writes return `403 api_token.read_only`, and it **cannot be used for MCP** (`403 api_token.mcp_requires_admin`) |
| `admin` | Equivalent to an administrator session; read and write; required for MCP |

**A read token can only access health checks and public status; MCP always requires admin.** The
five `/mcp` tools are read-only, but they return server addresses, the user list and
chain topology — the same data as the sensitive REST GETs. A read-scoped token calling
`/mcp` therefore gets a JSON-RPC `403` with
`error.data.code = "api_token.mcp_requires_admin"`. The old "read is enough because MCP
is read-only" usage no longer works; use an admin-scoped token.

"Administrators only" means an administrator cookie session or an **admin-scoped**
token. A read-scoped token cannot even list tokens
(`403 api_token.sensitive_endpoint`).

### read is only for health checks and public status

The read scope is intended for **health checks and monitoring probes**, not as a
read-mostly account. It allows exactly three paths:

| Path | Purpose |
|---|---|
| `/api/v1/health` | Panel liveness and name (no version) |
| `/api/v1/ready` | Readiness probe (200 when the DB and master key are usable, else 503; no error detail) |
| `/api/v1/public/status` | Public status page (public anyway) |

Every other `/api/v1/*` GET returns `403 api_token.sensitive_endpoint`, including
overview / stats / enforcement / forward-traffic / servers / nodes / users /
subscriptions / agent-upgrades/batches. Use an admin-scoped token to read business
data.

Matching is **exact**: `/api/v1/health/extra`, `/api/v1/ready/extra` and
`/api/v1/public/status/extra` are not allowed. `SENSITIVE_READ_PREFIXES` /
`SENSITIVE_READ_DETAIL_PREFIXES` remain as defense-in-depth: even if an endpoint is
added to the allowlist later, it is still denied when present in the sensitive lists.
The allowlist and sensitive lists live in `crates/master/src/auth.rs`.

The anonymous `/api/v1/health` no longer returns a version. After login, the panel
version is available from `GET /api/v1/version` (any authenticated session; returns
`{ "version": "..." }`). Read-scoped tokens are still limited to
`/api/v1/health`, `/api/v1/ready` and `/api/v1/public/status`, not the version endpoint.

### Auth and rate limiting

- Header: `Authorization: Bearer pwt_...`;
- invalid, expired or revoked → `401 api_token.invalid`;
- owner missing or not `active` → `401 api_token.invalid`;
- ownerless legacy token → response carries `X-PierWave-Legacy-Token: unowned`
  (usable until an administrator's credentials change; credential changes revoke
  them all, and they can also be revoked in bulk);
- 120 requests per minute per token (shared by the regular API and `/mcp`); over
  the limit → `429 api_token.rate_limited` with `Retry-After`;
- `last_used_at` is aggregated in memory and flushed every 10 seconds, so the hot
  path never writes SQLite per request.

### Audit

`api_token.create` and `api_token.revoke` record the name, scope, expiry, owner
and target id only. **Neither the plaintext nor the hash is audited.**

### curl examples

```bash
# Create (administrator cookie or admin-scoped token)
curl -s -b cookie.txt -X POST http://127.0.0.1:8787/api/v1/api-tokens \
  -H 'Content-Type: application/json' \
  -d '{"name":"CI","scope":"read"}'

# Read via Bearer（read scope 只放行 health / ready / public status）
curl -s -H "Authorization: Bearer pwt_..." http://127.0.0.1:8787/api/v1/health

# Write with a read-scoped token → 403 api_token.read_only
curl -s -X PATCH -H "Authorization: Bearer pwt_..." \
  -H 'Content-Type: application/json' \
  -d '{"panel_name":"x"}' http://127.0.0.1:8787/api/v1/settings
```

### UI

![Token list](images/api-tokens/list-1440-dark.png)

![One-time plaintext after creation (redacted)](images/api-tokens/reveal-once-1440-dark.png)

For the MCP HTTP transport see [MCP.md](./MCP.md#http-access-streamable-http).
