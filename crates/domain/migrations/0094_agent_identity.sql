-- 迁移 0094：记录最近一次成功握手接纳的 Agent 身份（协议 38）。
--
-- 三列均可空：旧 Agent 不上报 `instance_id` / `boot_id`，升级前的历史行也
-- 保持 NULL（前端据此不显示空的身份行）。`agent_boot_id` 只留作诊断，不在
-- 详情里单独展示；`boot_id` 与流量上报里的持久化 `boot_id` 不是同一个值。
--
-- English: persist the identity reported by the most recently accepted Agent
-- Hello (protocol 38). All three columns are nullable so both legacy Agents and
-- pre-upgrade rows stay NULL. `agent_boot_id` is diagnostic only and is not
-- shown as a separate row in the server details UI.

ALTER TABLE servers ADD COLUMN agent_hostname TEXT;
ALTER TABLE servers ADD COLUMN agent_instance_id TEXT;
ALTER TABLE servers ADD COLUMN agent_boot_id TEXT;
