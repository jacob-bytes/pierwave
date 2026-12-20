-- 迁移 0099：订单条款快照与套餐实例冻结额度 / 限速。
--
-- 1. `orders.terms_snapshot` 是下单（兑换码开通记录则为兑换）时冻结的
--    商品条款 JSON：quota_bytes / period_days / speed_limit_kbps /
--    direction / node_ratio / name / price_cents / currency。
--    开通必须使用快照，不能再读套餐模板的现值；历史无快照订单（列为 NULL）
--    回退到当前模板值，保持升级兼容。`package_name_snapshot` /
--    `amount_cents` / `currency` 三列继续保留（历史接口与列表展示依赖它们）。
--
-- 2. `user_packages.quota_bytes_snapshot` / `speed_limit_kbps_snapshot` /
--    `package_name_snapshot` 把订单快照里的额度、限速与套餐名冻结到实例本身。
--    NULL = 历史实例，继续跟随套餐模板；额度 / 限速 0 = 显式不限（沿用现有
--    quota_override=0 的语义）。
--    生效额度优先级：quota_override > quota_bytes_snapshot > 模板。
--
-- English: migration 0099 adds order term snapshots and freezes the quota /
-- speed limit on fulfilled package instances. `orders.terms_snapshot` is a JSON
-- snapshot frozen at order creation (or redemption for redeem records) with
-- quota_bytes / period_days / speed_limit_kbps / direction / node_ratio / name /
-- price_cents / currency; fulfillment uses the snapshot instead of reading the
-- live package template. Legacy orders with a NULL snapshot fall back to the
-- current template. `user_packages.quota_bytes_snapshot` /
-- `speed_limit_kbps_snapshot` / `package_name_snapshot` freeze the terms onto the
-- instance: NULL means a legacy instance that still follows the template, and
-- 0 means explicitly unlimited. Effective quota precedence: quota_override >
-- snapshot > template.
ALTER TABLE orders ADD COLUMN terms_snapshot TEXT NULL;
ALTER TABLE user_packages ADD COLUMN quota_bytes_snapshot INTEGER NULL;
ALTER TABLE user_packages ADD COLUMN speed_limit_kbps_snapshot INTEGER NULL;
ALTER TABLE user_packages ADD COLUMN package_name_snapshot TEXT NULL;
