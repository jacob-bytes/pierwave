-- 迁移 0076：套餐自助商店（上架字段 / 订单 / 兑换码）。
--
-- 为什么需要：套餐此前只能由管理员手工绑定，没有「用户自助下单」的入口。
-- 本次只追加列和表，不改 0001–0075 的任何历史结构：
--
-- 1. `packages` 增加四个上架字段：
--    - `store_visible`：0 = 不在商店展示（默认），1 = 展示；
--    - `price_cents`：仅人民币的整数分；NULL = 未定价；
--    - `store_sort`：商店排序值，越大越靠前（默认 0）；
--    - `store_note`：展示给用户的补充说明，NULL = 无。
--    「上架必须有正价格」是接口层规则；这里的默认值保证升级后所有历史套餐
--    都保持「未上架」，不会因为迁移突然出现在用户商店里。
--
-- 2. `orders`：订单表。
--    - `package_name_snapshot` / `amount_cents` 在下单时冻结，之后改套餐名或
--      价格都不影响历史订单；
--    - `currency` 固定 CNY（CHECK 约束），本版本不开放其它币种；
--    - 状态只允许 pending | paid | fulfilled | cancelled，迁移由接口层严格
--      控制（pending → paid → fulfilled）；
--    - `provider` 区分手工订单（manual）与兑换码开通记录（redeem）；
--    - `assigned_package_instance_id` 指向 fulfill 生成的套餐实例，是幂等的
--      唯一凭据：重复 fulfill 直接复用这个实例，不再新开卡。
--    `package_id` 刻意**不加外键**：订单必须能在套餐被删除后继续作为历史
--    凭证存在（套餐名已快照）；用户删除时订单随用户级联清理。
--
--    同一用户对同一套餐最多只能有一条 pending 订单。用部分唯一索引兜底，
--    即使两个请求同时通过接口层的「先查后插」也只可能成功一条。
--
-- 3. `redeem_codes`：兑换码表。
--    - `code` 直接做主键（大写 base32，16–24 位），接口层写入前统一大写并
--      去空白；CHECK 约束把这两个不变量落到库里；
--    - `used_by` / `used_at` 同时为空表示未使用；并发兑换由
--      `UPDATE ... WHERE used_at IS NULL` + BEGIN IMMEDIATE 保证只成功一次；
--    - `package_id` 同样不加外键：套餐删除后兑换码应判为无效，而不是让
--      删除套餐的请求被外键挡住或级联删掉兑换历史；
--    - `(package_id, used_at)` 索引服务管理端按套餐/使用状态筛选。
--
-- 迁移只追加，不修改任何历史迁移。
--
-- English: migration 0076 adds the self-service store: four display/pricing
-- columns on `packages`, an `orders` table, and a `redeem_codes` table. All
-- historical rows stay "not listed" thanks to the defaults, so upgrading never
-- exposes old packages in the store by accident. Orders freeze the package name
-- and amount at creation time; `currency` is constrained to CNY and status to
-- pending/paid/fulfilled/cancelled. `assigned_package_instance_id` records the
-- instance created by fulfill and makes repeat fulfill calls idempotent. A
-- partial unique index allows at most one pending order per user/package.
-- Redeem codes are uppercase base32 keys (16–24 chars) with CHECK constraints;
-- used_by/used_at are set together so a code can only be redeemed once. Orders
-- and codes intentionally have no foreign key to `packages` so deleting a
-- package cannot erase historical records or fail on an FK; deletion simply
-- makes the referenced package unavailable. Only append-only changes are made.
ALTER TABLE packages ADD COLUMN store_visible INTEGER NOT NULL DEFAULT 0;
ALTER TABLE packages ADD COLUMN price_cents INTEGER NULL;
ALTER TABLE packages ADD COLUMN store_sort INTEGER NOT NULL DEFAULT 0;
ALTER TABLE packages ADD COLUMN store_note TEXT NULL;

CREATE TABLE orders (
    id                             TEXT PRIMARY KEY,
    user_id                        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    package_id                     TEXT NOT NULL,
    package_name_snapshot          TEXT NOT NULL,
    amount_cents                   INTEGER NOT NULL,
    currency                       TEXT NOT NULL DEFAULT 'CNY' CHECK (currency = 'CNY'),
    status                         TEXT NOT NULL DEFAULT 'pending'
                                   CHECK (status IN ('pending', 'paid', 'fulfilled', 'cancelled')),
    note                           TEXT,
    provider                       TEXT NOT NULL CHECK (provider IN ('manual', 'redeem')),
    created_at                     INTEGER NOT NULL,
    paid_at                        INTEGER,
    fulfilled_at                   INTEGER,
    assigned_package_instance_id   TEXT
);

CREATE INDEX idx_orders_created ON orders(created_at DESC, id DESC);
CREATE INDEX idx_orders_user_created ON orders(user_id, created_at DESC);
CREATE INDEX idx_orders_status_created ON orders(status, created_at DESC);
CREATE UNIQUE INDEX idx_orders_pending_unique
    ON orders(user_id, package_id)
    WHERE status = 'pending';

CREATE TABLE redeem_codes (
    code        TEXT PRIMARY KEY,
    package_id  TEXT NOT NULL,
    created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER,
    used_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
    used_at     INTEGER,
    CHECK (length(code) BETWEEN 16 AND 24),
    CHECK (code = upper(code))
);

CREATE INDEX idx_redeem_codes_package_used ON redeem_codes(package_id, used_at);
