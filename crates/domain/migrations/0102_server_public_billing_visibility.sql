-- 每台服务器是否公开「费用与到期」（paid_until / price_cents / currency /
-- billing_cycle_*）。全局设置 `public_billing_visible` 仍保留为总开关。
--
-- 存量行为不变：迁移默认 1，升级前已有的服务器继续按全局开关展示费用；
-- 新建服务器走 API 时显式写入 0（只有请求里显式 true 才公开）。
ALTER TABLE servers ADD COLUMN public_billing_visible INTEGER NOT NULL DEFAULT 1;
