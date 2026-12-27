-- 迁移 0108：订单退款记录与兑换码脱敏关联。
--
-- 1. `orders` 追加退款记录列（均可空，历史订单保持 NULL）：
--    - `refunded_at`：管理员确认取消已支付订单（线下已退款或无需退款）的时间；
--    - `refund_note`：管理员填写的退款备注（已 trim，空串归一成 NULL）；
--    - `refunded_by`：执行确认的管理员用户 id。
--    只有 `paid -> cancelled` 的管理端取消会写入这些列；`pending` 取消与
--    历史已取消订单保持 NULL。`paid_at` 保留，不抹账。
--
-- 2. `orders.redeem_code_last4`：兑换码开通记录只保存兑换码末尾 4 位（脱敏），
--    用于订单列表与审计追溯；完整明文码只存在于 `redeem_codes.code` 与管理端
--    查询/生成响应，不进入订单、审计或日志。手动订单为 NULL。
--
-- 只追加，不改 0001–0107。不新增覆盖 paid 的唯一索引：同一用户同一套餐的
-- 「进行中订单」互斥仍由 `BEGIN IMMEDIATE` 事务内先查后插保证（迁移 0076 的
-- 部分唯一索引只覆盖 pending）。
--
-- English: migration 0108 adds refund bookkeeping to orders and a masked
-- redeem-code suffix link. `refunded_at` / `refund_note` / `refunded_by` are
-- written only when an administrator cancels a `paid` order after confirming
-- the refund was handled offline (or is not needed); `paid_at` is kept and
-- historical rows stay NULL. `orders.redeem_code_last4` stores only the last
-- four characters of the redeemed code for traceability; the full plaintext
-- code never enters orders, audit details or logs. Manual orders keep it NULL.
-- Append-only; no unique index covering `paid` orders is added, so the
-- in-progress order invariant is enforced by the `BEGIN IMMEDIATE`
-- check-then-insert transaction (the 0076 partial unique index covers pending
-- only).
ALTER TABLE orders ADD COLUMN refunded_at INTEGER NULL;
ALTER TABLE orders ADD COLUMN refund_note TEXT NULL;
ALTER TABLE orders ADD COLUMN refunded_by TEXT NULL;
ALTER TABLE orders ADD COLUMN redeem_code_last4 TEXT NULL;
