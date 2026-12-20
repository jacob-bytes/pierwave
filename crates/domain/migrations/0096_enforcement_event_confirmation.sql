-- 迁移 0096：断流/恢复事件必须等 Agent 真正应用成功后才算生效。
--
-- 之前 `enforcement_events` 在 `desired::publish` 之后立即写入并通知，Agent
-- 失败也不会回滚，日志会出现「已加入/已移除」但配置并未生效的假成功。
-- 新增 `status` 记录确认状态：新事件先写 `pending`（同时记录发布它的
-- `config_version`），只有匹配版本的 `ApplyResult.ok` 才把它翻成 `applied`
-- 并触发通知/告警；失败保留 `pending` 由 5 分钟对账重试。历史事件默认
-- `applied`，旧查询继续只返回已生效事件。`applied_at` 是确认时间。
--
-- English: enforcement events now become visible/notified only after the
-- Agent confirms the matching desired version. `status` is `pending` until an
-- `ApplyResult.ok` for `config_version` arrives; failures stay pending while the
-- existing 5-minute reconcile retries. Historical rows default to `applied`, so
-- existing queries keep their completed-event semantics. `applied_at` is the
-- confirmation timestamp; `created_at` remains the publish time.

ALTER TABLE enforcement_events ADD COLUMN status TEXT NOT NULL DEFAULT 'applied';
ALTER TABLE enforcement_events ADD COLUMN config_version INTEGER;
ALTER TABLE enforcement_events ADD COLUMN applied_at INTEGER;

CREATE INDEX idx_enforcement_events_pending
    ON enforcement_events(status, server_id, config_version);
