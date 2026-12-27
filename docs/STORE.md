# 自助商店 / Self-service Store

套餐自助购买与兑换码开通。数据模型见迁移
[`0076_store.sql`](../crates/domain/migrations/0076_store.sql) 与
[`0092_store_order_cancelled_at.sql`](../crates/domain/migrations/0092_store_order_cancelled_at.sql)
与 [`0097_redeem_code_creator_not_null.sql`](../crates/domain/migrations/0097_redeem_code_creator_not_null.sql)
与 [`0099_order_terms_snapshot.sql`](../crates/domain/migrations/0099_order_terms_snapshot.sql)，
本文是接口与业务规则的唯一契约。

Self-service package purchase and redeem-code activation. The schema lives in migration
[`0076_store.sql`](../crates/domain/migrations/0076_store.sql) and
[`0092_store_order_cancelled_at.sql`](../crates/domain/migrations/0092_store_order_cancelled_at.sql)
and [`0097_redeem_code_creator_not_null.sql`](../crates/domain/migrations/0097_redeem_code_creator_not_null.sql)
and [`0099_order_terms_snapshot.sql`](../crates/domain/migrations/0099_order_terms_snapshot.sql);
this document is the contract for the APIs and business rules.

- 版本 / Version: 迁移 0076 + 0092 + 0097 + 0099（只追加）/ migrations 0076 + 0092 + 0097 + 0099 (append-only)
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

### 1.2 `orders`

| 列 / Column | 说明 / Meaning |
|---|---|
| `id` | UUID 主键 / primary key |
| `user_id` | 下单用户，`ON DELETE CASCADE` / buyer, cascades with the user |
| `package_id` | 套餐 id；**不建外键**，套餐删除后订单仍保留 / package id; no FK so history survives package deletion |
| `package_name_snapshot` | 下单时的套餐名快照 / package name frozen at creation |
| `amount_cents` | 下单时的价格快照（整数分）；兑换码订单为 0 / frozen price in cents; 0 for redeem orders |
| `currency` | 恒为 `CNY`（CHECK 约束）/ always `CNY` (CHECK constraint) |
| `terms_snapshot` | 迁移 0099 追加；下单（兑换码为兑换时）冻结的条款 JSON：`quota_bytes` / `period_days` / `speed_limit_kbps` / `direction` / `node_ratio` / `name` / `price_cents` / `currency`。`NULL` = 历史订单，开通时回退当前模板值 / appended by 0099: JSON terms frozen at creation (redemption for redeem records); `NULL` means a legacy order that falls back to the current template at fulfillment |
| `status` | `pending` \| `paid` \| `fulfilled` \| `cancelled` |
| `note` | 用户备注（≤ 500 字符）/ user note (max 500 chars) |
| `provider` | `manual`（自助下单）\| `redeem`（兑换码开通记录）/ manual order or redeem record |
| `created_at` / `paid_at` / `fulfilled_at` / `cancelled_at` | Unix 秒；`cancelled_at` 由迁移 0092 追加 / Unix seconds; `cancelled_at` added by migration 0092 |
| `assigned_package_instance_id` | fulfill 生成的套餐实例 id；幂等凭据 / instance created by fulfill; idempotency key |

同一用户对同一套餐最多只有一条 `status = 'pending'` 的订单，由部分唯一索引兜底：

A partial unique index enforces at most one pending order per user/package:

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

### 2.2 `GET /api/v1/orders?status=`

返回 `{ "items": [Order...] }`，按 `created_at DESC`（同秒用 rowid 倒序兜底）。

- `status` 缺省 = 全部；取值 `pending|paid|fulfilled|cancelled`。
- 非法状态 → `400 order.status_invalid`。

Returns `{ "items": [Order...] }`, newest first. `status` is optional; invalid values
return `400 order.status_invalid`.

已取消订单仍会出现在管理端列表（可用 `?status=cancelled` 筛选），行内只读。
管理员也可以取消 `pending` 或 `paid`（尚未 `fulfilled`）的订单（见 2.3）；
已开通的 `fulfilled` 订单不允许任何一方取消。用户自助取消仍只允许 `pending`。

Cancelled orders stay visible in the admin list (filter with `?status=cancelled`).
An administrator may also cancel `pending` or `paid` (not yet fulfilled) orders
(see 2.3); a fulfilled order cannot be cancelled by either side. User self-service
cancellation remains `pending` only.

### 2.3 `POST /api/v1/orders/{id}/cancel`

管理员取消 **pending 或 paid（未 fulfilled）** 订单，与会员自助取消共用同一
状态机与审计动作：`pending|paid → cancelled`，写入 `cancelled_at`。请求体可为空 JSON。

- 成功返回 `{ "order": Order, "already_cancelled": false }`。
- 已 `cancelled` → 幂等 `200`，返回当前订单 + `already_cancelled: true`，不改
  `cancelled_at`，不重复写审计。
- `fulfilled` → `409 order.status_conflict`（`required_status = "pending|paid"`）；
  `paid` 可以取消（尚未开通套餐实例）。
- 不存在 → `404 order.not_found`；非管理员 → `403`。
- 取消只改订单状态并释放 pending 唯一索引，不动套餐实例 / 订阅 / 兑换码；
  `paid` 取消保留 `paid_at`，**不自动退款**，也不存在库存 / 配额 / 兑换 / 流水
  回滚（paid 尚未开通实例，没有这些副作用）。审计动作仍是
  `order.cancel`（target = 订单 id，detail 增加 `"by": "admin"`，`from` 为原状态）。

Cancels a **pending or paid (not yet fulfilled)** order as an administrator, sharing
the member cancel state machine and audit action. Already-cancelled orders are
idempotent; fulfilled orders return `409 order.status_conflict`; missing orders
return `404 order.not_found`. Cancelling a paid order keeps `paid_at`, issues no
automatic refund, and has no inventory/quota/redeem/ledger rollback because no
package instance was created. The audit entry is still `order.cancel` with
`"by": "admin"` and the original status in `from`.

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
  / already fulfilled: returns the same instance with `already_fulfilled = true`.
- `pending` / `cancelled` → `409 order.status_conflict`。
- 订单不存在 → `404 order.not_found`。
- 套餐已被删除 → `409 order.package_unavailable`（订单仍保留为历史凭证）。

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

### 2.7 `GET /api/v1/redeem-codes?package_id=&unused=`

返回 `{ "items": [RedeemCode...] }`，按 `created_at DESC`（同秒用 rowid 倒序兜底）。

- `package_id` 缺省 = 全部套餐。
- `unused=true` = 只看未用；`unused=false` = 只看已用；缺省 = 全部。
- 管理员可以看到码本身与 `used_by` / `used_at`；该接口仅管理员可用。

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
- `pending_orders`：本人 `pending` 订单，按创建时间倒序。

### 3.2 `POST /api/v1/me/store/orders`

```json
{ "package_id": "…", "note": "请尽快" }
```

- 下架 / 不存在 / 未定价 / 价格 ≤ 0 → `404 store.package_unavailable`。
- 同一用户同一套餐已有 `pending` → `409 store.duplicate_pending`，
  已有订单放在响应的 `params.order` 里（`params.order_id` 也有）。
- 客户端传入的金额、套餐名一律忽略；`amount_cents` 与
  `package_name_snapshot` 均取服务端当前套餐。
- `note` 去首尾空白，空串归一成 `null`，超 500 字符 `400 store.note_too_long`。
- 可选 `currency`：缺省或 `CNY`；其它值 `400 store.currency_unsupported`。
- 成功返回 `{ "order": Order }`，状态 `pending`，`provider = "manual"`。

### 3.3 `GET /api/v1/me/store/orders`

返回 `{ "items": [Order...] }`：本人全部订单（含 pending / paid / fulfilled），
按 `created_at DESC`（同秒用 rowid 倒序兜底）。兑换码开通记录也在其中（`provider = "redeem"`，金额 0）。

返回的订单包含 `cancelled`（取消后的订单仍在列表中，`cancelled_at` 非空）；
`GET /api/v1/me/store` 的 `pending_orders` 只含 `status = 'pending'`，取消后立即消失。

`{ "items": [Order...] }` with every order owned by the caller, newest first. Cancelled
orders remain in this list with `cancelled_at` set; `pending_orders` in
`GET /api/v1/me/store` only contains `status = 'pending'`, so a cancelled order
disappears from it immediately.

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
  `provider = "redeem"`、`amount_cents = 0`、`status = "fulfilled"` 的订单。
  兑换码不锁定生成时的模板条款；兑换时按当时套餐值开通，并把该时刻的条款写入
  实例冻结列与订单的 `terms_snapshot`。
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
  "package_name": "月付",
  "expires_at": 1799999999,
  "period_days": 30,
  "stacked": false
}
```

可选 `currency` 字段同下单接口：只接受缺省或 `CNY`。

---

## 4. 关键不变量 / Invariants

1. **币种**：订单与商店价格只支持 CNY；数据库 `orders.currency` 有
   `CHECK (currency = 'CNY')`，接口层拒绝其它币种。
2. **金额服务端计算**：下单价格取 `packages.price_cents`，客户端字段被忽略。
3. **状态严格迁移**：`pending → paid → fulfilled`，或用户自助 `pending → cancelled`、
   管理员 `pending|paid → cancelled`；`cancelled` / `fulfilled` 都是终态。
   `mark-paid` 不接受非 pending，`fulfill` 不接受非 paid；取消已 cancelled 幂等，
   fulfilled 取消返回 409（paid 可由管理员取消，用户自助仍只允许 pending）。
   Strict status machine: `pending → paid → fulfilled` or user-driven
   `pending → cancelled` / admin `pending|paid → cancelled`; both `cancelled` and
   `fulfilled` are terminal. Repeat cancel is idempotent; cancelling fulfilled
   returns 409 (admins may cancel paid; users may only cancel pending).
4. **fulfill 幂等**：`assigned_package_instance_id` 是唯一凭据，重复调用返回同一实例。
5. **兑换码单次使用**：并发下只有一个事务能把 `used_at` 从 NULL 改成时间戳。
6. **用户隔离**：所有 `/me/*` 端点只使用 `CurrentUser`，没有可指向别人的参数。
7. **套餐并存**：兑换/开通不检查用户是否已有套餐；新实例与旧实例并存，
   订阅与用量逻辑沿用现有多实例口径。
8. **订单快照**：下单时把名称 / 价格 / 币种与全部开通条款（`quota_bytes` /
   `period_days` / `speed_limit_kbps` / `direction` / `node_ratio`）冻结到
   `terms_snapshot`。套餐改名 / 改价 / 改模板条款不影响历史订单，也不影响
   未开通订单的开通内容；历史无快照订单回退当前模板值。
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

---

## 5. 错误码 / Error codes

| HTTP | `code` | 含义 / Meaning |
|---|---|---|
| 400 | `store.price_invalid` | 上架必须设置正价格 / a listed package needs a positive price |
| 400 | `store.currency_unsupported` | 只支持 CNY / currency must be CNY |
| 400 | `store.note_too_long` | 备注超过 500 字符 / note exceeds 500 chars |
| 400 | `store.redeem_invalid` | 兑换码无效或不可用（不区分原因）/ invalid or unavailable code |
| 404 | `store.package_unavailable` | 套餐下架 / 不存在 / 未定价 / package not available |
| 409 | `store.duplicate_pending` | 已有同套餐 pending 订单 / pending order already exists |
| 404 | `order.not_found` | 订单不存在或不属于本人 / order not found or not owned by the caller |
| 400 | `order.status_invalid` | 非法状态筛选值 / invalid status filter |
| 409 | `order.status_conflict` | 当前状态不允许该迁移 / status transition not allowed |
| 409 | `order.package_unavailable` | 履约时套餐已删除 / package deleted before fulfillment |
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
