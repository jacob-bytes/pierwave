-- 迁移 0070：订阅拉取日志。
--
-- 订阅端点过去完全不落库：管理员无法回答「这个用户最近一次拉取是什么时候、
-- 从哪个 IP、用的哪类客户端」。本迁移只追加一张日志表与一个索引，不改动任何
-- 既有表 / 列；历史数据（用户、订阅短码、审计）全部原样可读。
--
-- `client` 是 UA 归类后的固定值（clash / singbox / v2rayn / shadowrocket /
-- browser / other），`target` 是本次真正渲染的导出器 id。日志保留最近 200 条 /
-- 用户，裁剪在写入路径上完成，不需要额外的后台任务。
--
-- 同时把 `subscription_new_client` 事件追加进已保存的 `alert_events` 列表：
-- 与迁移 0057 相同，显式保存过空列表（= 关闭全部告警）的实例保持为空，
-- 从未保存过列表的实例直接读取新的默认值，不需要写库。
--
-- English: migration 0070 adds the append-only `subscription_fetches` log table
-- and its `(user_id, fetched_at DESC)` index. Existing tables/columns are
-- untouched, so historical data stays readable. Each user keeps the latest 200
-- rows, pruned on write. The `subscription_new_client` alert event is appended to
-- a non-empty stored `alert_events` list; an explicitly empty list stays empty.
CREATE TABLE subscription_fetches (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    short_code TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT,
    client     TEXT NOT NULL,
    target     TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
);

-- 用户端列表固定按「本人 + 时间倒序」读，索引消除临时排序。
CREATE INDEX idx_subscription_fetches_user_time
    ON subscription_fetches(user_id, fetched_at DESC);

-- 新事件默认开启：已有非空事件列表追加一项；显式空列表保持为空。
UPDATE settings
SET value = rtrim(value, ',') || ',subscription_new_client'
WHERE key = 'alert_events'
  AND trim(value) <> ''
  AND instr(',' || value || ',', ',subscription_new_client,') = 0;
