# 自助商店 / Self-service Store

套餐自助购买与兑换码开通。数据模型见迁移
[`0076_store.sql`](../crates/domain/migrations/0076_store.sql) 与
[`0092_store_order_cancelled_at.sql`](../crates/domain/migrations/0092_store_order_cancelled_at.sql)
与 [`0097_redeem_code_creator_not_null.sql`](../crates/domain/migrations/0097_redeem_code_creator_not_null.sql)
与 [`0099_order_terms_snapshot.sql`](../crates/domain/migrations/0099_order_terms_snapshot.sql)，
与 [`0108_store_round3.sql`](../crates/domain/migrations/0108_store_round3.sql)，
与 [`0110_instance_entitlements_snapshot.sql`](../crates/domain/migrations/0110_instance_entitlements_snapshot.sql)，
本文是接口与业务规则的唯一契约。

Self-service package purchase and redeem-code activation. The schema lives in migration
[`0076_store.sql`](../crates/domain/migrations/0076_store.sql) and
[`0092_store_order_cancelled_at.sql`](../crates/domain/migrations/0092_store_order_cancelled_at.sql)
and [`0097_redeem_code_creator_not_null.sql`](../crates/domain/migrations/0097_redeem_code_creator_not_null.sql)
and [`0099_order_terms_snapshot.sql`](../crates/domain/migrations/0099_order_terms_snapshot.sql);
and [`0108_store_round3.sql`](../crates/domain/migrations/0108_store_round3.sql);
and [`0110_instance_entitlements_snapshot.sql`](../crates/domain/migrations/0110_instance_entitlements_snapshot.sql);
this document is the contract for the APIs and business rules.

- 版本 / Version: 迁移 0076 + 0092 + 0097 + 0099 + 0108 + 0110（只追加）/ migrations 0076 + 0092 + 0097 + 0099 + 0108 + 0110 (append-only)
- 币种 / Currency: 仅人民币 `CNY` / CNY only
- 金额 / Amounts: 一律整数分，全部由服务端计算 / integer cents, always computed server-side

---

## 1. 数据模型 / Data model

### 1.1 `packages`（追加 4 列 / 4 appended columns）

| 列 / Column | 类型 / Type | 说明 / Meaning |
|---|---|---|
| `store_visible` | `INTEGER NOT NULL DEFAULT 0` | 是否在商店展示；历史套餐默认不可见 / listed in store; existing packages default to hidden |
| `price_cents` | `INTEGER NULL` | 人民币整数分；`NULL` = 未定价 / CNY cents; `NULL` = unpriced |
| `store_sort` | `INTEGER NOT NULL DEFAULT 0` | 排序值，越大越靠前 / sort weight, higher first |
| `store_note` | `TEXT NULL` | 展示给用户的补充说明 / optional note shown to users |

上架（`store_visible = 1`）必须同时满足 `price_cents > 0`。下架时允许清空价格。

Listing (`store_visible = 1`) requires `price_cents > 0`. A hidden package may have no price.
上架还必须至少有一个**当前可用节点**（未显式范围 = 系统存在节点；显式范围 =
`package_nodes` 中至少一个节点仍存在），否则 `PATCH .../store` 返回
`400 package.store_no_nodes` 且不保存。上架后节点被删 / 范围被清空不自动下架，
但下单会在事务内再次校验并返回 `409 store.package_no_nodes`。
Listing also requires at least one usable node (all nodes when no explicit scope is
set, or at least one still-existing bound node for an explicit scope); otherwise
`PATCH .../store` returns `400 package.store_no_nodes` and saves nothing. Deleting
nodes or clearing the scope after listing does not auto-hide the package, but
placing an order re-checks inside the transaction and returns
`409 store.package_no_nodes`.

### 1.2 `orders`

| 列 / Column | 说明 / Meaning |
|---|---|
| `id` | UUID 主键 / primary key |
| `user_id` | 下单用户，`ON DELETE CASCADE` / buyer, cascades with the user |
| `package_id` | 套餐 id；**不建外键**，套餐删除后订单仍保留 / package id; no FK so history survives package deletion |
| `package_name_snapshot` | 下单时的套餐名快照 / package name frozen at creation |
| `amount_cents` | 下单时的价格快照（整数分）；兑换码订单为 0 / frozen price in cents; 0 for redeem orders |
| `currency` | 恒为 `CNY`（CHECK 约束）/ always `CNY` (CHECK constraint) |
| `terms_snapshot` | 迁移 0099 追加、0110 扩展；下单（兑换码为兑换时）冻结的条款 JSON：`quota_bytes` / `period_days` / `speed_limit_kbps` / `direction` / `node_ratio` / `name` / `price_cents` / `currency`，以及 0110 新增的 `entitlements`（见 1.5：转发/建链额度与白名单、节点范围、规则/订阅模板绑定）。`NULL` = 历史订单，开通时回退当前模板值；有 JSON 但缺 `entitlements` 字段（0110 之前的订单）= 权益继续跟随模板 / appended by 0099 and extended by 0110: JSON terms frozen at creation (redemption for redeem records); `entitlements` (see 1.5) freezes forward/chain quotas and allowlists, node scope and rule/subscription template bindings. `NULL` means a legacy order that falls back to the current template at fulfillment; a snapshot JSON without `entitlements` (pre-0110 orders) keeps following the template for those entitlements |
| `status` | `pending` \| `paid` \| `fulfilled` \| `cancelled` |
| `note` | 用户备注（≤ 500 字符）/ user note (max 500 chars) |
| `provider` | `manual`（自助下单）\| `redeem`（兑换码开通记录）/ manual order or redeem record |
| `created_at` / `paid_at` / `fulfilled_at` / `cancelled_at` | Unix 秒；`cancelled_at` 由迁移 0092 追加 / Unix seconds; `cancelled_at` added by migration 0092 |
| `refunded_at` / `refund_note` / `refunded_by` | 迁移 0108 追加；管理员取消 `paid` 订单并确认退款时写入确认时间、trim 后的退款备注与管理员用户 id。`pending` 取消与历史订单为 `NULL` / appended by 0108: refund confirmation time, trimmed note and admin user id written when an administrator cancels a `paid` order with confirmed refund; `NULL` for pending cancellations and historical rows |
| `redeem_code_last4` | 迁移 0108 追加；兑换码开通记录的兑换码末尾 4 位（脱敏）；手动订单为 `NULL`。完整明文码只在 `redeem_codes.code` / appended by 0108: last four chars of the redeemed code (masked) on redeem records; `NULL` for manual orders. Plaintext exists only in `redeem_codes.code` |
| `assigned_package_instance_id` | fulfill 生成的套餐实例 id；幂等凭据 / instance created by fulfill; idempotency key |

同一用户对同一套餐最多只有一条**进行中**（`pending` 或 `paid`）订单。迁移 0076
的部分唯一索引只覆盖 `pending`；`paid` 的互斥由下单的 `BEGIN IMMEDIATE`
事务内先查后插保证（不新增覆盖 `paid` 的唯一索引，避免历史同时存在
pending + paid 的数据导致迁移失败或静默改账）。迁移 0076 的部分唯一索引：

A user has at most one in-progress (`pending` or `paid`) order per package. The
0076 partial unique index covers `pending` only; the `paid` exclusion is enforced
by the check-then-insert inside the `BEGIN IMMEDIATE` order transaction (no
unique index covering `paid` is added, so historical rows with both pending and
paid for one user/package can neither break the migration nor be silently
rewritten). The 0076 partial unique index is:

```sql
CREATE UNIQUE INDEX idx_orders_pending_unique
    ON orders(user_id, package_id)
    WHERE status = 'pending';
```

### 1.3 `redeem_codes`

| 列 / Column | 说明 / Meaning |
|---|---|
| `code` | 主键；大写 base32（`A-Z2-7`），16–24 位 / primary key; uppercase base32, 16–24 chars |
| `package_id` | 可兑换的套餐；不建外键 / package to redeem; no FK |
| `created_by` | 生成该码的管理员；`NOT NULL REFERENCES users(id)`，删除生成者时在同一事务转给当前操作管理员（迁移 0097 恢复 0076 的约束）/ admin who generated it; `NOT NULL REFERENCES users(id)`; deleting the creator transfers ownership to the acting admin in the same transaction (migration 0097 restores the 0076 constraint) |
| `created_at` | 生成时间 / created time |
| `expires_at` | `NULL` = 永不过期 / never expires |
| `used_by` / `used_at` | 同时为空表示未用 / both NULL until redeemed |

索引 / index：`(package_id, used_at)`。

生成规则：15 字节系统随机数 → 24 个大写 base32 字符；够 120 bit 熵，且落在
16–24 位约束内。数据库额外用 CHECK 约束保证「大写 + 长度」。

生成者归属取真实用户 id：管理员 Cookie 直接用会话用户；admin scope API Token
用 token 的 `owner_user_id`（不能把 token id 写进 `created_by`，否则外键失败）。
迁移前的无属主旧 admin token 没有可归属创建者，返回 400
`redeem_code.creator_missing`。删除生成兑换码的管理员时，主控在同一事务里
把该用户的兑换码 `created_by` 转给当前操作管理员（接收人不可用时回落到
active 管理员 / 任意管理员 / 任意其他用户），再删除用户；全部兑换码（含已
使用记录与未用码）保留，未用码仍可兑换。没有任何其他账号可接管时拒绝删除
并回滚，不会静默丢码。

Generation: 15 random bytes → 24 uppercase base32 characters (120 bits of entropy,
inside the 16–24 char contract). CHECK constraints enforce uppercase and length.
Deleting a creator reassigns that user's redeem codes to the acting admin in the
same transaction (falling back to an active admin, any admin, then any other
user); all codes and used records survive and unused codes stay redeemable. If no
other account can take ownership the deletion is refused and rolled back so no
code is lost.

### 1.4 `user_packages` 条款冻结列 / Frozen term columns

迁移 0099 追加 `quota_bytes_snapshot INTEGER NULL`、
`speed_limit_kbps_snapshot INTEGER NULL` 与 `package_name_snapshot TEXT NULL`。
`NULL` = 历史 / 人工绑定的实例，继续跟随套餐模板；额度 / 限速 `0` = 显式不限。
订单开通与兑换码兑换会把当时的额度 / 限速 / 套餐名写入这些列。生效额度优先级为
`quota_override > quota_bytes_snapshot > 模板 quota_bytes`；生效限速与名称优先
读快照，否则读模板。管理员之后修改 `quota_override` 仍可覆盖冻结额度；清成 null
会回落到快照而不是模板。

Migration 0099 appends `quota_bytes_snapshot`, `speed_limit_kbps_snapshot` and
`package_name_snapshot`. `NULL` means a legacy or manually bound instance that
still follows the package template; quota / speed `0` means explicitly unlimited.
Order fulfillment and redeem redemption write the terms in effect at that moment
into these columns. Effective quota precedence is `quota_override >
quota_bytes_snapshot > template quota_bytes`; effective speed and name prefer
the snapshot and otherwise read the template. An admin `quota_override` still
wins; clearing it falls back to the frozen snapshot, not the live template.

### 1.5 `user_packages.entitlements_snapshot`（迁移 0110） / Instance entitlement snapshot

迁移 0110 追加 `user_packages.entitlements_snapshot TEXT NULL`（JSON，结构为
`OrderEntitlements`）。它冻结购买 / 兑换时套餐的全部「其余权益」，此后管理员
修改套餐模板不会静默改变已购实例：

* `forward_limit` + `forward_server_ids`：自助转发条数上限与服务器白名单；
* `chain_limit` + `chain_template_ids`：自助建链条数上限与模板白名单；
* `node_scope_explicit` + `node_ids`：节点范围（`false` = 全部节点）；
* `rule_template_id` + `subscription_template_id`：套餐级规则 / 订阅模板绑定。

写入路径：`create_pending_order` 在同一个 `BEGIN IMMEDIATE` 事务里读取模板并
写入 `orders.terms_snapshot.entitlements`；兑换码 `redeem` 在同一事务里按兑换
时模板值写入订单条款与实例快照；`fulfill_order` 把订单快照里的 `entitlements`
原样落到实例；兑换直接写入实例。管理员人工绑卡（`bind_atomic` / `create`）与
历史无快照订单 / 实例保持 `NULL`，继续跟随模板现值。

解析口径（实例快照优先，缺失回退 live）：

* 实例 `entitlements_snapshot IS NULL`：沿用旧逻辑读模板 / 关联表现值；
* 快照存在：`forward_allowance` / `chain_allowance` 用快照里的额度与白名单，
  `eligible_pairs_matching`（授权 / 下发 / 订阅节点范围）用快照里的
  `node_scope_explicit` / `node_ids`，`current_rule_template_ids` /
  `current_subscription_template_ids` 用 `json_extract` 取快照绑定。
  **快照里的模板绑定为 null 表示「购买时未绑定」，不回退 live**；只有历史 /
  人工绑定（无快照）才读模板。
* 多实例合并沿用现有 `from_grants` 语义：额度取最大值，白名单取并集；
  停用 / 过期 / 用尽的实例不发放；账户总额度总闸与节点资格口径不变。
* **损坏快照 fail-closed**：快照列非 NULL 但 JSON 非法、不是对象或缺少必需字段
  时，不发放转发 / 建链额度、不放行任何节点、规则 / 订阅模板视为未绑定，
  **绝不回退到可能已被管理员放宽的模板现值**（服务端记录 warning 日志）。
  历史 `orders.terms_snapshot` 整份 JSON 损坏仍沿用 0099 的回退当前模板口径。

Migration 0110 appends `user_packages.entitlements_snapshot TEXT NULL` (JSON,
`OrderEntitlements`). It freezes the remaining package entitlements at purchase
or redemption so later template edits cannot silently change already-purchased
instances: forward quota/allowlist, chain quota/template allowlist, node scope,
and rule/subscription template bindings. `create_pending_order` writes
`orders.terms_snapshot.entitlements` inside its `BEGIN IMMEDIATE` transaction;
`redeem` captures the template values at redemption time into both the order and
the instance; `fulfill_order` copies the order snapshot onto the instance.
Manual admin binds and legacy orders/instances keep `NULL` and follow the live
template.

Resolution is snapshot-first with live fallback only when the instance has no
snapshot. A snapshot whose template binding is null means "unbound at purchase"
and never falls back to the live template. Multiple instances keep the existing
`from_grants` merge semantics (max quota, union allowlist), and
disabled/expired/exhausted instances still grant nothing. A non-NULL snapshot
that is invalid JSON, not an object, or missing required fields is handled
fail-closed: no forward/chain quota, no node eligibility, and no template
binding (the template live value is never used as a fallback); server logs a
warning. A corrupt `orders.terms_snapshot` as a whole keeps the 0099 behavior of
falling back to the current template.

---

## 2. 管理端 API / Admin API

除特别说明外均要求管理员会话。请求/响应均为 JSON。

Unless stated otherwise these endpoints require an admin session. Bodies and responses
are JSON.

### 2.1 `PATCH /api/v1/packages/{id}/store`

整组替换上架字段（不做部分更新）。请求体 / Full replacement body:

```json
{
  "store_visible": true,
  "price_cents": 1999,
  "store_sort": 10,
  "store_note": "限时优惠"
}
```

规则 / Rules:

- `store_visible = true` 时 `price_cents` 必须存在且 `> 0`，否则 `400 store.price_invalid`；
  / when listing, `price_cents` is required and must be `> 0`.
- `store_visible = true` 时套餐当前必须至少有一个可用节点（显式空范围 / 系统无节点 /
  绑定节点已删都算 0），否则 `400 package.store_no_nodes` 且不保存；已上架的套餐
  改价格 / 排序 / 卖点同样重新校验，保证清单有效。下架（`false`）不受此限制。
  / listing requires at least one usable node; otherwise `400 package.store_no_nodes`
  and nothing is saved. Edits to an already-visible package re-check this. Hiding is
  not restricted.
- 显式 `price_cents <= 0` 一律拒绝（即使隐藏）/ explicit non-positive price is always rejected.
- 缺省 `price_cents` / `store_note` 等价于 `null`；缺省 `store_sort` 等价于 `0`。
  / omitted price/note mean `null`; omitted sort means `0`.
- 请求可带 `currency`，但只接受缺省或 `CNY`；其它值 `400 store.currency_unsupported`。
  / `currency` may be omitted or be `CNY`; anything else is rejected.
- `store_note` 去首尾空白，空串归一成 `null`，超 500 字符 `400 store.note_too_long`。
- 返回 `{ "package": { ...含 store_visible/price_cents/store_sort/store_note... } }`。
- 套餐不存在 → `404 package.not_found`。
- 管理员 Cookie 或 admin scope API Token 均可；无属主旧 token → `400
  redeem_code.creator_missing`（不返回 500）。

#### 与套餐创建 / 更新同批保存（原子）/ Atomic save with package create/update

`POST /api/v1/packages` 与 `PATCH /api/v1/packages/{id}` 额外接受可选的商店
字段，字段名与上面的独立 store 端点一致：

```json
{
  "store_visible": true,
  "price_cents": 1999,
  "store_sort": 10,
  "store_note": "限时优惠"
}
```

前端可以一次提交套餐本体字段 + 这四个商店字段（推荐；四个字段同时传即可）。
JSON 形态：`store_visible` 为布尔；`price_cents` 为整数分或 `null`；`store_sort`
为整数；`store_note` 为字符串或 `null`。

- 三态语义（与套餐的 `node_ids` / `quota_bytes` 相同）：字段**缺失** = 不修改
  （创建时取默认值：隐藏、无价格、排序 0、无备注）；`price_cents: null` /
  `store_note: null` = 清空；具体值 = 写入。
- 只要请求里出现任一个商店字段，就与套餐本体、节点范围、转发 / 建链规则在
  **同一个 `BEGIN IMMEDIATE` 事务**里校验并写入；任一校验或写入失败，整个
  创建 / 更新回滚，不会留下「套餐已改、商店未改」的半成功。
- 商店校验复用 2.1 语义：`store_visible = true` 要求 `price_cents > 0` 且按
  **本次写入后的节点范围**至少有一个可用节点；`store_visible = false` 允许
  清空价格；显式 `price_cents <= 0` 仍拒绝；`store_note` 去首尾空白、空串归一
  为 `null`、超 500 字符拒绝。错误码复用 `store.price_invalid`、
  `package.store_no_nodes`、`store.note_too_long`、`package.not_found`、
  `request.no_update_fields`。
- 仅商店字段变化**不**标记期望态脏、不触发立即下发；若同一次请求还改了模板
  字段（配额、规则 / 订阅模板、转发 / 建链额度与白名单、节点范围、限速），
  仍按现有更新语义标脏并立即下发。
- 返回 `{ "package": { ...含最新 store_visible/price_cents/store_sort/store_note... } }`；
  `package.update` 审计的 `changes` 包含商店字段变化，`package.create` 审计
  记录创建时的商店字段。权限、审计与响应形状与独立 store 端点保持一致；
  独立 `PATCH /api/v1/packages/{id}/store` 继续可用并保持兼容。

`POST /api/v1/packages` and `PATCH /api/v1/packages/{id}` also accept the
optional store fields above (same names as the standalone endpoint). The JSON
shape is `{store_visible: boolean, price_cents: number|null, store_sort: number,
store_note: string|null}`; the frontend can send all four in one request. Missing
fields are unchanged (create uses defaults: hidden, no price, sort 0, no note);
explicit `null` clears price/note. When any store field is present it is
validated and written in the **same `BEGIN IMMEDIATE` transaction** as the
package body, node scope and forward/chain rules; any failure rolls back the
whole create/update, so there is no half-saved state. Validation reuses 2.1
(listing needs a positive price and at least one usable node under the
resulting scope; hiding may clear the price; notes are trimmed/limited to 500
chars) with the same error codes. Store-only changes do not mark desired state
dirty or trigger apply; combined template + store changes keep the existing
dirty/immediate-apply semantics. The response `package` carries the latest store
fields and audit records them; the standalone store endpoint stays compatible.

### 2.2 `GET /api/v1/orders?status=`

返回 `{ "items": [Order...] }`，按 `created_at DESC`（同秒用 rowid 倒序兜底）。

- `status` 缺省 = 全部；取值 `pending|paid|fulfilled|cancelled`。
- 非法状态 → `400 order.status_invalid`。
- 每行订单带 `provider`（`manual` / `redeem`）与 `username`（按 `user_id` 左连接
  `users`；用户已不存在的历史行返回 `null` 而不是丢单或报错）。

Returns `{ "items": [Order...] }`, newest first. `status` is optional; invalid values
return `400 order.status_invalid`. Each row carries `provider` (`manual` / `redeem`)
and `username` (left join on `users`; historical rows whose user no longer exists
return `null` instead of being dropped or erroring).

已取消订单仍会出现在管理端列表（可用 `?status=cancelled` 筛选），行内只读。
管理员也可以取消 `pending` 或 `paid`（尚未 `fulfilled`）的订单（见 2.3）；
已开通的 `fulfilled` 订单不允许任何一方取消。用户自助取消仍只允许 `pending`。

Cancelled orders stay visible in the admin list (filter with `?status=cancelled`).
An administrator may also cancel `pending` or `paid` (not yet fulfilled) orders
(see 2.3); a fulfilled order cannot be cancelled by either side. User self-service
cancellation remains `pending` only.

### 2.3 `POST /api/v1/orders/{id}/cancel`

管理员取消 **pending 或 paid（未 fulfilled）** 订单，与会员自助取消共用同一
状态机与审计动作：`pending|paid → cancelled`，写入 `cancelled_at`。
请求体是可选的 JSON：`{ "refund_confirmed": bool, "refund_note"?: string }`；
空 body（含只有空白）对 `pending` 仍兼容。

- 成功返回 `{ "order": Order, "already_cancelled": false }`。
- 已 `cancelled` → 幂等 `200`，返回当前订单 + `already_cancelled: true`，不改
  `cancelled_at` / 退款字段，不重复写审计；即使没带 `refund_confirmed` 也返回幂等成功。
- `fulfilled` → `409 order.status_conflict`（`required_status = "pending|paid"`）；
  `paid` 可以取消（尚未开通套餐实例）。
- 不存在 → `404 order.not_found`；非管理员 → `403`。
- `pending` 取消：只写 `status = 'cancelled'` 与 `cancelled_at`，保持旧行为。
- `paid` 取消：请求必须带 `refund_confirmed: true`（确认已线下退款或无需退款），
  否则 `409 order.refund_confirmation_required`（`params.order_id` /
  `params.amount_cents` / `params.current_status = "paid"`），订单仍为 `paid`、
  不写任何退款字段。确认后写入 `cancelled_at`、`refunded_at`（本次取消时间，
  Unix 秒）、`refund_note`（去首尾空白，空串归一为 `null`，≤ 500 字符，超出
  `400 store.note_too_long`）与 `refunded_by`（确认操作的管理员用户 id），
  保留 `paid_at` 作为已收款凭证。本接口**不执行在线退款**，只记录确认事实；
  不存在库存 / 配额 / 兑换 / 流水回滚（paid 尚未开通实例）。
- 取消只改订单并释放 pending 唯一索引，不动套餐实例 / 订阅 / 兑换码。
- 审计动作始终是 `order.cancel`（target = 订单 id，detail 含 `"by": "admin"`、
  `from` / `to`）。`pending` 取消保持原 args；`paid` 取消额外记录
  `"refunded": true`、`refunded_at`、`refund_note`、`refunded_by` 且
  `"from": "paid"`。重复取消不写第二条。

Cancels a **pending or paid (not yet fulfilled)** order as an administrator, sharing
the member cancel state machine and audit action. Already-cancelled orders are
idempotent; fulfilled orders return `409 order.status_conflict`; missing orders
return `404 order.not_found`. The optional JSON body is
`{ "refund_confirmed": bool, "refund_note"?: string }`; an empty body stays valid
for pending orders. Cancelling a `paid` order requires `refund_confirmed: true`
(otherwise `409 order.refund_confirmation_required`, order untouched) and then
records `cancelled_at`, `refunded_at`, the trimmed `refund_note` (max 500 chars)
and `refunded_by` (admin user id), keeping `paid_at`. No online refund is issued
and there is no inventory/quota/redeem/ledger rollback because no package
instance was created. The audit entry is `order.cancel` with `"by": "admin"`; paid
cancellations additionally carry `"refunded": true`, `refunded_at`, `refund_note`
and `refunded_by` with `"from": "paid"`.

### 2.4 `POST /api/v1/orders/{id}/mark-paid`

严格 `pending → paid`，写入 `paid_at`，返回 `{ "order": Order }`。

- 订单不存在 → `404 order.not_found`。
- 不是 `pending`（包括已经 `paid`）→ `409 order.status_conflict`。
- 本接口**不幂等**；重复调用返回 409。只有 fulfill 是幂等的。

Strict `pending → paid`. Not idempotent: a second call returns 409. Only fulfill is
idempotent.

### 2.5 `POST /api/v1/orders/{id}/fulfill`

严格 `paid → fulfilled`：

1. 在一个 `BEGIN IMMEDIATE` 事务里读订单；
2. 通过现有 `user_packages::create` 的同一段 INSERT 开通套餐实例；
3. 写入 `assigned_package_instance_id` 与 `fulfilled_at`，订单转 `fulfilled`；
4. 提交后标记该用户的服务器期望态为脏（与人工绑卡一致）。

返回 / Response:

```json
{
  "order": { "...": "..." },
  "package_instance": { "...": "..." },
  "already_fulfilled": false
}
```

- 已 `fulfilled`：**幂等**，直接返回既有实例，`already_fulfilled = true`，不会新开卡。
  事务内会校验 `assigned_package_instance_id` 非空且对应实例仍存在；缺失或
  实例已被删返回 `409 order.instance_missing`（`params.order_id` /
  `params.package_instance_id`），不会返回 200 + null 实例。
  / already fulfilled: returns the same instance with `already_fulfilled = true`.
  The transaction verifies the assigned instance id is present and the instance
  still exists; otherwise `409 order.instance_missing`.
- `pending` / `cancelled` → `409 order.status_conflict`。
- 订单不存在 → `404 order.not_found`。
- 套餐已被删除 → `409 order.package_unavailable`（订单仍保留为历史凭证）。
- 路由在返回 `package_instance` 前再次确认实例存在；缺失同样映射
  `409 order.instance_missing`。
- 由 fulfilled 订单开通的套餐实例不能通过 `DELETE /api/v1/user-packages/{id}`
  解绑 / 删除（见 2.8）；请勿在订单仍为 fulfilled 时直接删除实例。

开通**只读订单快照**（`terms_snapshot`）里的 `quota_bytes` / `period_days` /
`speed_limit_kbps` / `direction` / `node_ratio`，不再读套餐模板现值；模板改名、
改价、改额度、改周期或改限速都不影响下单后未开通的订单。价格与币种继续使用
下单时冻结的 `amount_cents` / `currency` / `package_name_snapshot`。历史订单
（`terms_snapshot IS NULL`）回退到开通时的当前模板值，保持升级兼容。

到期时间按 UTC+8 自然日算到当日 23:59:59。若该用户已有**同模板**、原始状态
`active` 且未过期的实例，新实例到期从这些有效实例的最晚 `expires_at` 与当前
`now` 的较晚者起算再加 `period_days`（真正续期）；已过期实例不作基线。不同模板
并行时不互相顺延，仍从 `now` 起算。`period_days = null` 继续表示永久，
`period_days = 0` 保持原有「今天日末」语义。订单快照里的 `period_days` 参与
续期计算，模板在下单后改周期不影响这张订单。

续费还会继承「同用户同模板最近一个 active 未过期实例」的 `reset_day`（迁移后
新实例与旧卡保持同一个每月重置日）；新实例创建时间晚于错过的重置日，停机补跑
不会把它立即清零，下一次自然到来的重置日仍正常触发。管理员人工绑卡同样在
`BEGIN IMMEDIATE` 写事务内计算到期与 `reset_day`（显式传入的 `reset_day`
优先），并发两次绑卡不会读到同一旧基线而丢失一个周期。同模板新实例落地时，
旧实例尚未发送的续费提醒立即作废；续费提醒扫描每个 `(用户, 模板)` 只看当前
到期实例（永久优先、到期最晚、创建最新），旧卡与重复同到期卡不再单独提醒。

Fulfillment reads only the order snapshot (`terms_snapshot`): `quota_bytes` /
`period_days` / `speed_limit_kbps` / `direction` / `node_ratio`. It no longer
reads live template values, so renaming, repricing or changing the quota, period
or speed limit of the template cannot change a pending order. Price and currency
continue to use the frozen `amount_cents` / `currency` / `package_name_snapshot`.
Legacy orders (`terms_snapshot IS NULL`) fall back to the current template at
fulfillment for upgrade compatibility.

Expiry ends at 23:59:59 UTC+8 on the computed day. If the user already has an
unexpired instance of the same template (raw status `active`), the new expiry is
the latest existing `expires_at` (or `now`, whichever is later) plus
`period_days` — a real extension. Expired instances are not a baseline. A
different template starts independently from `now`. `period_days = null` stays
permanent and `period_days = 0` keeps the legacy end-of-today behaviour. The
snapshot `period_days` drives renewal, so changing the template period after the
order cannot affect it.

Renewal also inherits `reset_day` from the latest active unexpired
same-template instance, so the new card keeps the old card's monthly reset day.
Because the new instance is created after any missed reset day, catch-up will
not clear it immediately; the next natural reset day still fires. Manual admin
binding computes expiry and `reset_day` inside the same `BEGIN IMMEDIATE` write
transaction (an explicit `reset_day` wins), so two concurrent same-template
bindings cannot read the same baseline and lose a period. Creating the new
same-template instance invalidates pending renewal reminders for superseded old
instances, and the renewal scan considers only the current instance per
`(user, template)` (permanent first, latest expiry, newest creation).

### 2.6 `POST /api/v1/redeem-codes`

```json
{ "package_id": "…", "count": 10, "expires_at": 1799999999 }
```

- `count` 必须在 `1..=100`，否则 `400 redeem_code.count_invalid`。
- `expires_at` 缺省 = 永不过期；必须晚于当前时间，否则
  `400 redeem_code.expires_at_invalid`。
- 套餐不存在 → `404 package.not_found`。
- 返回明文码，**仅此一次**：

```json
{
  "codes": ["ABCDEFGHIJKLMNOPQRSTUVWX", "…"],
  "count": 10,
  "package_id": "…",
  "expires_at": 1799999999
}
```

明文码不会写进审计或日志；审计只记录套餐、数量与有效期。

Plaintext codes are returned only in this response and never written to audit logs.
兑换成功与作废也不落明文：见 3.5 与 2.7。

### 2.7 `GET /api/v1/redeem-codes?package_id=&unused=`

返回 `{ "items": [RedeemCode...] }`，按 `created_at DESC`（同秒用 rowid 倒序兜底）。

- `package_id` 缺省 = 全部套餐。
- `unused=true` = 只看未用；`unused=false` = 只看已用；缺省 = 全部。
- 管理员可以看到码本身与 `used_by` / `used_at`；该接口仅管理员可用。
- 作废（`POST /api/v1/redeem-codes/{code}/revoke`）成功后写审计
  `redeem_code.revoke`：target 为脱敏标识 `redeem_code:****{last4}`，detail
  含 `revoked: true`、`code_last4` 与稳定指纹 `code_hash`（归一化码 SHA-256
  十六进制前 16 位）。target / detail 均不含完整明文码，同尾号码仍可借
  `code_hash` 区分。作废幂等（重复作废不重复写审计）。

### 2.8 `DELETE /api/v1/user-packages/{id}`

管理员人工解绑 / 删除套餐实例。同一个 `BEGIN IMMEDIATE` 事务内校验是否有
`status = 'fulfilled'` 且 `assigned_package_instance_id = id` 的订单：
存在则 **409 `user_package.referenced_by_order`**（`params.order_id` /
`user_id` / `package_instance_id`），不删除、不写审计、不标脏。`pending` /
`paid` / `cancelled` 订单不引用实例，不阻止删除；`fulfilled` 订单会在
`fulfill` 幂等路径再次校验实例存在。其它解绑成功路径保持原行为
（`user_package.unbind` 审计 + 立即下发期望态）。

Unbinding an instance is rejected in the same write transaction with `409
user_package.referenced_by_order` when a `fulfilled` order references it; nothing
is deleted, audited or marked dirty. Pending/paid/cancelled orders do not block
deletion.

### 2.9 `DELETE /api/v1/users/{id}`

删除用户时在同一 `BEGIN IMMEDIATE` 事务里检查该用户的进行中订单
（`status IN ('pending', 'paid')`）：存在则**不删除、不审计、不标脏**，返回
`409 user.open_orders_exist`（`params.open_orders` = 数量，`params.user_id`）。
取消 / 完成全部进行中订单后可正常删除。历史 `fulfilled` / `cancelled` 订单
仍随用户级联清理，但删除前统计数量与金额写入 `UserDeleteOutcome` 与
`user.delete` 审计的 `deleted_orders` / `deleted_orders_amount_cents`，避免
历史订单无声消失。

Deleting a user with `pending` / `paid` orders is refused with `409
user.open_orders_exist` (no deletion, audit or dirty marking). Once open orders
are cancelled or fulfilled, deletion proceeds; cascaded historical orders are
summarised in the `user.delete` audit as `deleted_orders` and
`deleted_orders_amount_cents`.

---

## 3. 用户端 API / User API

以下端点只认当前会话用户，**没有** `user_id` 路径或查询参数，无法指向别人。
所有响应只包含本人的数据。

These endpoints use only the session user. There is no `user_id` parameter, so there is
no way to address another user.

### 3.1 `GET /api/v1/me/store`

```json
{
  "packages": [
    {
      "id": "…",
      "name": "月付",
      "price_cents": 1999,
      "currency": "CNY",
      "period_days": 30,
      "quota_bytes": 107374182400,
      "speed_limit_kbps": null,
      "forward_limit": 0,
      "chain_limit": 0,
      "store_note": "限时优惠"
    }
  ],
  "current_package_ids": ["…"],
  "pending_orders": [{ "id": "…", "status": "pending", "...": "..." }]
}
```

- `packages` 只含 `store_visible = 1 AND price_cents > 0`，按
  `store_sort DESC, price_cents ASC` 排序。
- `current_package_ids`：当前持有（原始状态 active 且未过期）的套餐模板 id，去重。
  已用尽但未过期的实例仍算持有；是否可用看套餐实例的 `status`。
- `pending_orders`：本人进行中订单（`status IN ('pending', 'paid')`），按创建
  时间倒序；`paid` 订单在开通 / 取消前持续占用该列表。

### 3.2 `POST /api/v1/me/store/orders`

```json
{ "package_id": "…", "note": "请尽快", "expected_price_cents": 1999 }
```

- 下架 / 不存在 / 未定价 / 价格 ≤ 0 → `404 store.package_unavailable`。
- 同一用户同一套餐已有进行中订单（`pending` 或 `paid`）→
  `409 store.duplicate_pending`，已有订单放在响应的 `params.order` 里
  （`params.order_id` 也有；`params.order.status` 可能是 `pending` 或 `paid`）。
  取消 / 完成（`fulfilled`）后可以重新下单同套餐。
- `expected_price_cents`（可选）：用户确认的下单价格（分）。事务内与当前
  `price_cents` 比较；不一致（含旧价、0、负数）返回 `409 store.price_changed`，
  `params` 含 `package_id`、`current_price_cents`、`current_name`，**不插入订单**。
  缺省时保持旧客户端兼容，按当前价格下单。价格读取与比较在同一个
  `BEGIN IMMEDIATE` 事务里完成，改价与下单不会产生按旧价成交的订单。
- 套餐当前没有可用节点（显式空范围 / 节点已删 / 系统无节点）→
  `409 store.package_no_nodes`（`params.package_id`），不插入订单。
- 客户端传入的金额、套餐名一律忽略；`amount_cents` 与
  `package_name_snapshot` 均取服务端当前套餐（`expected_price_cents` 只用于
  确认，不会成为订单金额）。
- 下单事务同时把套餐当前全部权益（转发 / 建链额度与白名单、节点范围、规则 /
  订阅模板绑定）冻结进 `terms_snapshot.entitlements`（见 1.5）；之后改模板
  不影响这张订单及开通后的实例。
- `note` 去首尾空白，空串归一成 `null`，超 500 字符 `400 store.note_too_long`。
- 可选 `currency`：缺省或 `CNY`；其它值 `400 store.currency_unsupported`。
- 成功返回 `{ "order": Order }`，状态 `pending`，`provider = "manual"`。

### 3.3 `GET /api/v1/me/store/orders`

返回 `{ "items": [Order...] }`：本人全部订单（含 pending / paid / fulfilled），
按 `created_at DESC`（同秒用 rowid 倒序兜底）。兑换码开通记录也在其中（`provider = "redeem"`，金额 0）。

返回的订单包含 `cancelled`（取消后的订单仍在列表中，`cancelled_at` 非空）；
`GET /api/v1/me/store` 的 `pending_orders` 含 `pending` 与 `paid`，取消 / 开通后
立即消失。订单 JSON 含 `provider`、可选的 `refunded_at` / `refund_note` /
`refunded_by`（管理员确认退款的取消）以及 `redeem_code_last4`（兑换码记录，
脱敏）。`username` 在该端点恒为 `null`（管理端列表才 join）。

`{ "items": [Order...] }` with every order owned by the caller, newest first. Cancelled
orders remain in this list with `cancelled_at` set; `pending_orders` in
`GET /api/v1/me/store` contains both `pending` and `paid` orders and drops them
once cancelled or fulfilled. Order JSON includes `provider`, optional
`refunded_at` / `refund_note` / `refunded_by` and the masked `redeem_code_last4`
for redeem records. `username` is always `null` here (joined on the admin list).

### 3.4 `POST /api/v1/me/store/orders/{id}/cancel`

仅本人、仅 `pending` 可取消：写入 `status = 'cancelled'` 与 `cancelled_at`，
返回 `{ "order": Order, "already_cancelled": false }`。

Only the owner and only `pending` orders can be cancelled. The response is
`{ "order": Order, "already_cancelled": false }`.

- 订单不存在或不属于本人 → 统一 `404 order.not_found`（不泄露别人的订单是否存在）。
  / missing or owned by someone else → `404 order.not_found` (no existence leak).
- 重复取消（已 `cancelled`）→ **幂等**返回 `200`，当前订单 + `already_cancelled = true`，
  `cancelled_at` 不变，也不重复写审计。 / repeat cancel is idempotent: 200 with the
  current order, `already_cancelled = true`, unchanged `cancelled_at`, no extra audit.
- `paid` / `fulfilled` → `409 order.status_conflict`（`params.current_status` +
  `params.required_status = "pending"`）。 / paid or fulfilled → 409.
- 取消只改订单，不动套餐实例 / 订阅 / 兑换码；`pending` 部分唯一索引被释放后，
  同一用户可以对同一套餐重新创建 `pending` 订单（再次购买不再 409）。
  / cancellation only changes the order; it frees the pending partial unique index,
  so the same user can create a new pending order for the same package.
- 成功时写审计 `order.cancel`（target = 订单 id，detail 含 user_id / package_id /
  amount_cents / from / to）；重复取消不写第二条。
  / one audit entry `order.cancel` on the real transition; repeat cancels add none.

### 3.5 `POST /api/v1/me/store/redeem`

```json
{ "code": "abcd efgh ijkl mnop qrst uvwx" }
```

- 归一化：去掉**所有空白**（含全角空格）→ 转 ASCII 大写。大小写与空格不影响结果。
- 无效一律 `400 store.redeem_invalid`，**不区分**不存在 / 已用 / 过期 / 套餐已删，
  防止枚举；服务端日志按 reason 区分：`malformed | not_found | used | expired |
  package_missing`（日志不记录明文码）。
- 事务内依次校验：未用、未过期、套餐仍存在 → 创建套餐实例（立即生效）→
  `UPDATE redeem_codes SET used_by, used_at WHERE used_at IS NULL` → 写一条
  `provider = "redeem"`、`amount_cents = 0`、`status = "fulfilled"` 的订单，
  并把兑换码末尾 4 位写入订单 `redeem_code_last4`（脱敏，不落明文）。
  兑换码不锁定生成时的模板条款；兑换时按当时套餐值开通，并把该时刻的条款写入
  实例冻结列与订单的 `terms_snapshot`（含 0110 的 `entitlements` 全部权益快照；
  之后撤销 / 过期该码或修改模板都不影响已兑换实例）。Redeem codes do not lock
  template terms at generation; redemption freezes the values at redemption time
  into the instance snapshots and order `terms_snapshot` (including the 0110
  entitlement snapshot), so revoking/expiring the code or editing the template
  afterwards cannot change the redeemed instance.
  同模板续期规则与订单一致：从同模板有效实例的最晚到期与 now 的较晚者起算
  `period_days`，已过期实例不作基线。
- `BEGIN IMMEDIATE` + 条件 UPDATE 保证同一码并发只成功一次；失败方收到
  同一个 `store.redeem_invalid`。
- 用户已有生效套餐时仍允许兑换，响应 `stacked = true`；前端应提示
  「多套餐并存、用量按瀑布扣减」。否则 `stacked = false`。
- 成功响应：

```json
{
  "package_instance_id": "…",
  "order_id": "…",
  "code_last4": "WXYZ",
  "package_name": "月付",
  "expires_at": 1799999999,
  "period_days": 30,
  "stacked": false
}
```

`order_id` / `code_last4` 为新增可选字段；原有字段保持不变。成功时写审计
`redeem_code.redeem`：target = 订单 id，detail 含 `user_id`、`package_id`、
`package_name`、`package_instance_id`、`order_id`、`code_last4`、`expires_at`、
`period_days`、`stacked`；**禁止写入完整明文码**。失败兑换不写该审计，日志也
不记录明文码。

可选 `currency` 字段同下单接口：只接受缺省或 `CNY`。

---

## 4. 关键不变量 / Invariants

1. **币种**：订单与商店价格只支持 CNY；数据库 `orders.currency` 有
   `CHECK (currency = 'CNY')`，接口层拒绝其它币种。
2. **金额服务端计算**：下单价格取 `packages.price_cents`，客户端金额字段被忽略；
   可选的 `expected_price_cents` 只做事务内确认（不一致返回
   `409 store.price_changed` 且不落单），不会成为订单金额。
   The server computes the amount from `packages.price_cents`; the optional
   `expected_price_cents` is only a transactional confirmation and never becomes
   the order amount.
3. **状态严格迁移**：`pending → paid → fulfilled`，或用户自助 `pending → cancelled`、
   管理员 `pending|paid → cancelled`；`cancelled` / `fulfilled` 都是终态。
   `mark-paid` 不接受非 pending，`fulfill` 不接受非 paid；取消已 cancelled 幂等，
   fulfilled 取消返回 409（paid 可由管理员取消且必须 `refund_confirmed: true`，
   用户自助仍只允许 pending）。`fulfilled` 幂等路径要求实例仍存在，否则
   `409 order.instance_missing`。同一用户同一套餐最多一条进行中（`pending` /
   `paid`）订单，取消 / 完成后方可重下。
   Strict status machine: `pending → paid → fulfilled` or user-driven
   `pending → cancelled` / admin `pending|paid → cancelled`; both `cancelled` and
   `fulfilled` are terminal. Repeat cancel is idempotent; cancelling fulfilled
   returns 409 (admins may cancel paid only with `refund_confirmed: true`; users
   may only cancel pending). Fulfilled idempotency requires the instance to still
   exist, otherwise `409 order.instance_missing`. At most one in-progress
   (`pending`/`paid`) order per user/package is allowed; re-order after cancel or
   fulfillment.
4. **fulfill 幂等**：`assigned_package_instance_id` 是唯一凭据，重复调用返回同一实例。
5. **兑换码单次使用**：并发下只有一个事务能把 `used_at` 从 NULL 改成时间戳。
6. **用户隔离**：所有 `/me/*` 端点只使用 `CurrentUser`，没有可指向别人的参数。
7. **套餐并存**：兑换/开通不检查用户是否已有套餐；新实例与旧实例并存，
   订阅与用量逻辑沿用现有多实例口径。
8. **订单快照**：下单时把名称 / 价格 / 币种与全部开通条款（`quota_bytes` /
   `period_days` / `speed_limit_kbps` / `direction` / `node_ratio`）冻结到
   `terms_snapshot`，并在 `entitlements` 里冻结全部权益（迁移 0110：转发 /
   建链额度与白名单、节点范围、规则 / 订阅模板绑定）。套餐改名 / 改价 / 改模板
   条款与权益不影响历史订单，也不影响未开通订单的开通内容；开通后的实例按
   `entitlements_snapshot` 解析权益，历史无快照订单 / 实例回退当前模板值。
   实例快照 JSON 损坏时 fail-closed（不发放额度 / 不放行节点 / 模板视为未绑定），
   不回退可能已被放宽的模板。
   **Order snapshots:** at order creation the name, price, currency and all
   fulfillment terms (`quota_bytes` / `period_days` / `speed_limit_kbps` /
   `direction` / `node_ratio`) plus `entitlements` (migration 0110: forward and
   chain quotas/allowlists, node scope, rule/subscription template bindings) are
   frozen into `terms_snapshot`. Later template edits cannot change historical
   orders, pending orders or fulfilled instances; legacy orders/instances without
   a snapshot follow the live template. A corrupt instance entitlement snapshot
   fails closed (no quota, no nodes, no template binding) instead of falling back
   to a possibly widened template.
9. **套餐删除**：订单与兑换码不对 `packages` 建外键；历史（fulfilled / cancelled）
   订单保留。但删除前在同一个写事务里检查**当前有效（active）**用户实例、
   `pending` / `paid` 未完成订单与仍可兑换的未用码：有则 400
   `package.in_use` / `package.open_orders` / `package.open_redeem_codes` 阻止删除。
   过期 / 停用 / 用尽的实例不再算 `user_count` 或阻止删除（删除模板会随模板清理
   这些历史实例，订单快照保留）；未用码必须先显式作废（或兑换 / 等过期）。
   `order.package_unavailable` 只作为历史异常数据的兜底。

   **Package deletion:** orders and redeem codes have no FK to `packages`, and
   historical (fulfilled / cancelled) orders stay. Deletion checks **active** user
   instances, `pending` / `paid` open orders and still-redeemable unused codes in
   the same write transaction, returning 400 `package.in_use` /
   `package.open_orders` / `package.open_redeem_codes`. Expired, disabled and
   exhausted instances no longer count toward `user_count` or block deletion
   (they are removed with the template; order snapshots stay), and unused codes
   must be revoked / redeemed / expired first. `order.package_unavailable`
   remains only a fallback for legacy corrupt data.

10. **兑换码作废 / Redeem-code revocation**：`POST /api/v1/redeem-codes/{code}/revoke`
    只作废未使用的码（设置 `revoked_at`，记录保留、重复调用幂等）；已使用的码 400
    `redeem_code.used`，不存在 404 `redeem_code.not_found`。`unused=true` 不再包含
    作废码，兑换时作废码与不存在/已用统一返回 `store.redeem_invalid`（防枚举）。
    `revoke` / `revoked_at` 由迁移 `0100_redeem_code_revoked_at.sql` 追加。
    作废审计 `redeem_code.revoke` 不落明文码（target = `redeem_code:****{last4}`，
    额外记录 `code_last4` 与 `code_hash`）。
    Redeem codes can be revoked with `POST /api/v1/redeem-codes/{code}/revoke`:
    only unused codes are revoked (`revoked_at`, rows kept, repeat calls
    idempotent); used codes return 400 `redeem_code.used`, unknown codes 404
    `redeem_code.not_found`. `unused=true` excludes revoked codes and redeeming a
    revoked code shares `store.redeem_invalid` with missing/used codes.
11. **批量续期对齐日末 / Batch renewal aligns to day end**：`batch_renew_expired` 与
    单卡 / 其它续期共用 `end_of_business_day_after(now, days)`（UTC+8 23:59:59），
    不再用 `now + days×86400`；重复调用仍幂等。Admin order list shows the full
    order id (with copy) and the order note; the user-name fallback keeps the full
    `user_id` instead of the first 8 characters so lists beyond 200 users are not
    ambiguous.
12. **同模板续期 / Same-template renewal**：同用户已有同模板 `active` 且未过期
    实例时，新实例到期 = 这些实例最晚到期与 now 的较晚者 + `period_days`；
    已过期实例不作基线；不同模板并行从 now 起算；`period_days = null` 永久、
    `0` 保持原语义。兑换码兑换、订单开通、管理员人工绑卡三条创建路径口径一致。
13. **退款确认 / Refund confirmation**：`paid → cancelled` 必须由管理员显式
    `refund_confirmed: true`；成功写入 `refunded_at` / `refund_note` /
    `refunded_by`，保留 `paid_at`，不做自动在线退款。未确认返回 409 且订单不变。
    Paid cancellation records the refund confirmation fields and keeps `paid_at`;
    no online refund is issued.
14. **节点可用性 / Node availability**：上架（`PATCH .../store` 且可见）与下单
    都在各自写事务内要求套餐当前至少有一个可用节点，分别返回
    `400 package.store_no_nodes` / `409 store.package_no_nodes`。
    Listing and ordering both require at least one usable node inside their write
    transactions.
15. **订单引用实例 / Fulfilled order owns its instance**：`fulfilled` 订单引用的
    实例不能解绑（`409 user_package.referenced_by_order`）；允许删除的实例必须
    未被任何 `fulfilled` 订单引用。
    A `fulfilled` order pins its instance; unbinding it returns 409.
16. **用户删除 / User deletion**：存在 `pending` / `paid` 订单时拒绝删除
    （`409 user.open_orders_exist`，不删除 / 不审计 / 不标脏）；允许删除时
    历史订单随级联清理，但数量与金额写入 `user.delete` 审计。
    Users with open orders cannot be deleted; cascaded historical orders are
    summarised in the audit.
17. **兑换码脱敏 / Redeem-code masking**：明文码只出现在管理端生成响应与
    `GET /api/v1/redeem-codes` 列表；订单只存 `redeem_code_last4`，
    `redeem_code.redeem` / `redeem_code.revoke` 审计只存 `code_last4`（作废另含
    `code_hash`），target 用订单 id 或 `redeem_code:****{last4}`。日志不记录明文。
    Plaintext codes appear only in admin generation responses and the admin list;
    orders and audit entries store only the masked suffix (plus a stable hash for
    revocations).

---

## 5. 错误码 / Error codes

| HTTP | `code` | 含义 / Meaning |
|---|---|---|
| 400 | `store.price_invalid` | 上架必须设置正价格 / a listed package needs a positive price |
| 400 | `store.currency_unsupported` | 只支持 CNY / currency must be CNY |
| 400 | `store.note_too_long` | 备注超过 500 字符 / note exceeds 500 chars |
| 400 | `store.redeem_invalid` | 兑换码无效或不可用（不区分原因）/ invalid or unavailable code |
| 404 | `store.package_unavailable` | 套餐下架 / 不存在 / 未定价 / package not available |
| 409 | `store.duplicate_pending` | 已有同套餐进行中（pending 或 paid）订单 / an in-progress (pending or paid) order already exists |
| 409 | `store.price_changed` | 确认价与当前价不一致（不落单）/ expected price differs from the current price |
| 409 | `store.package_no_nodes` | 套餐当前没有可用节点，暂时无法下单 / package has no usable nodes |
| 400 | `package.store_no_nodes` | 零节点套餐不能上架或保存上架设置 / package without usable nodes cannot be listed |
| 404 | `order.not_found` | 订单不存在或不属于本人 / order not found or not owned by the caller |
| 400 | `order.status_invalid` | 非法状态筛选值 / invalid status filter |
| 409 | `order.status_conflict` | 当前状态不允许该迁移 / status transition not allowed |
| 409 | `order.package_unavailable` | 履约时套餐已删除 / package deleted before fulfillment |
| 409 | `order.refund_confirmation_required` | 取消 paid 订单前必须确认退款 / confirm refund before cancelling a paid order |
| 409 | `order.instance_missing` | fulfilled 订单关联的套餐实例不存在 / fulfilled order's package instance is missing |
| 409 | `user_package.referenced_by_order` | 实例由 fulfilled 订单开通，不能解绑 / instance is referenced by a fulfilled order |
| 409 | `user.open_orders_exist` | 用户仍有 pending / paid 未完成订单 / user still has open orders |
| 400 | `package.open_orders` | 删除套餐时还有 `pending` / `paid` 未完成订单 / package still has `pending` / `paid` open orders |
| 400 | `redeem_code.count_invalid` | 数量不在 1–100 / count out of range |
| 400 | `redeem_code.expires_at_invalid` | 有效期不晚于当前时间 / expiry not in the future |
| 400 | `redeem_code.creator_missing` | API Token 未绑定创建者用户，不能生成兑换码 / API token has no owner user and cannot create redeem codes |
| 404 | `package.not_found` | 套餐不存在（沿用既有码）/ package not found |

错误响应形状（沿用全站约定 / standard envelope）：

```json
{
  "error": "人类可读的兜底文案",
  "code": "store.duplicate_pending",
  "params": { "order_id": "…", "order": { "...": "..." } }
}
```

---

## 6. 测试覆盖 / Test coverage

- 上架价格校验 / listing price validation：`routes::packages::tests::store_fields_require_positive_price_and_are_exposed`
- 排序与过滤 / sorting and filtering：`routes::store::tests::store_listing_filters_and_sorts_and_exposes_current_state`
- 下单快照、重复 pending、金额防篡改 / server-side snapshot and duplicate pending：
  `routes::store::tests::create_order_snapshots_server_price_and_rejects_duplicate`
- 状态严格迁移、fulfill 幂等与 409 / strict transitions and idempotent fulfill：
  `routes::store::tests::order_transitions_are_strict_and_fulfill_is_idempotent`
- 取消成功 / 非本人 404 / 重复取消幂等 / 取消后重下同套餐 / 管理端可见 cancelled /
  审计只写一次：`routes::store::tests::cancel_order_is_scoped_idempotent_and_frees_the_pending_slot`
- 用户侧已支付 / 已开通不可取消（409）：`routes::store::tests::paid_and_fulfilled_orders_cannot_be_cancelled`
- 管理员取消已支付订单、重复取消幂等、fulfilled 409：
  `routes::store::tests::admin_can_cancel_a_pending_order_with_member_semantics_and_audit`
- 兑换码生成、大小写/空白归一化、单次使用、列表过滤 / generation, normalization,
  single use, filters：`routes::store::tests::redeem_codes_generate_once_and_are_case_insensitive`
- 过期 / 不存在 / 格式非法返回同一错误 / one indistinguishable error：
  `routes::store::tests::redeem_invalid_cases_share_one_error`
- 并发兑换只成功一次 / concurrent redemption：
  `routes::store::tests::redeem_code_can_only_be_used_once_under_concurrency`
- 既有套餐并存与 `stacked` / stacking with an active package：
  `routes::store::tests::redeeming_while_having_an_active_package_stacks`
- 跨用户隔离 / cross-user isolation：
  `routes::store::tests::store_endpoints_are_scoped_to_the_session_user`
- 生成参数校验与权限 / generation validation and permissions：
  `routes::store::tests::redeem_code_generation_validates_input`
- admin token 生成归属属主 / 无属主 token 明确 400：
  `routes::store::tests::admin_token_creates_redeem_codes_with_owner_and_unowned_is_rejected`
- 删除生成者保留 3 个兑换码与已用记录、归属转给操作管理员 / deleting creator preserves codes and reassigns ownership:
  `routes::store::tests::deleting_redeem_code_creator_preserves_codes_and_used_records`
- 码格式纯逻辑 / code format unit tests：`pierwave_domain::redeem_code::tests::*`
- 订单条款快照与开通锁定 / order term snapshot used at fulfillment：
  `routes::store::tests::order_terms_snapshot_is_locked_and_used_at_fulfillment`
- 历史无快照订单回退当前模板 / legacy snapshot fallback：
  `routes::store::tests::legacy_order_without_terms_snapshot_falls_back_to_current_template`
- 同模板续期、过期不续、不同模板并行与额度叠加 / same-template renewal,
  expired baseline ignored, independent templates and quota stacking：
  `routes::store::tests::same_template_orders_extend_from_latest_active_expiry`、
  `routes::store::tests::redeem_extends_same_template_from_latest_active_expiry`、
  `routes::store::tests::renewal_uses_order_snapshot_period_after_template_change`、
  `routes::users::tests::admin_binding_renews_same_template_and_ignores_expired_instances`、
  `pierwave_domain::time::tests::renewal_extends_from_the_latest_active_expiry_or_now`
- 下单价格确认 / expected price confirmation：
  `routes::store::tests::create_order_requires_matching_expected_price`
- paid 占用再次下单、取消 / fulfilled 后重下、`pending_orders` 含 pending + paid：
  `routes::store::tests::paid_order_blocks_duplicate_until_cancelled_or_fulfilled`
- paid 取消退款确认、备注入库、审计与幂等：
  `routes::store::tests::admin_can_cancel_a_pending_order_with_member_semantics_and_audit`
- fulfilled 订单阻止解绑、实例缺失 409、未完成订单不阻止解绑：
  `routes::store::tests::fulfilled_order_blocks_unbinding_and_missing_instance_is_conflict`、
  `routes::store::tests::pending_or_cancelled_orders_do_not_block_instance_deletion`
- 用户删除：未完成订单 409、历史订单汇总审计：
  `routes::store::tests::deleting_user_with_open_orders_is_rejected`、
  `routes::store::tests::deleting_user_audits_cascaded_order_summary`
- 兑换 / 作废审计脱敏与订单 `redeem_code_last4`：
  `routes::store::tests::redeem_and_revoke_audits_never_store_plaintext_codes`
- 零节点上架被拒、节点删除 / 范围清空后下单 409：
  `routes::packages::tests::listing_requires_at_least_one_usable_node`、
  `routes::store::tests::order_is_rejected_when_package_has_no_usable_nodes`
- 管理端订单 `username` join（>200 用户与历史孤儿订单）：
  `routes::store::tests::admin_order_list_joins_username_for_large_user_table_and_orphans`
- 套餐权益快照冻结、新订单 / 人工绑卡 / 历史订单回退、多实例 max/union 合并与
  过期 / 停用 / 用尽 / 账户总闸过滤、损坏快照 fail-closed、快照 null 不回退 live：
  `pierwave_domain::repo::entitlements_snapshot_tests::*`
- 套餐与商店字段原子保存（PATCH 同时改套餐字段 + 上架零节点整体回滚、合法保存
  一次生效、POST 携带商店字段成功 / 失败回滚、仅商店变化不标脏）：
  `routes::packages::tests::patch_package_with_store_fields_is_atomic`、
  `routes::packages::tests::create_package_with_store_fields_is_atomic`、
  `routes::packages::tests::store_only_patch_does_not_mark_desired_dirty_but_template_change_still_does`
