-- 0106：补齐 notification_outbox 的两个查询索引。
--
-- 1. `enqueue_or_merge_enforcement` 会按「同用户 + 同 kind，最近一条」读取
--    payload 来判定断流 / 恢复代次：
--        WHERE user_id = ? AND kind = ? ORDER BY rowid DESC
--    此前只有 `(status, next_attempt_at)` 的到期扫描索引，每次聚合都要扫表；
--    `(user_id, kind)` 索引让等值条件走索引，并借助 SQLite 索引自带的 rowid
--    顺序直接反向读出最近一条，不需要临时 B-tree 排序。
--
-- 2. 保留期清理只删 `sent` / `failed` 且已过 30 天的行，保留所有 `pending`：
--        WHERE status IN ('sent', 'failed')
--          AND COALESCE(sent_at, created_at) < ?
--    部分表达式索引覆盖这条删除查询（failed 行没有 sent_at，回落到 created_at）。
--
-- English: migration 0106 adds two indexes for `notification_outbox`. The
-- `(user_id, kind)` index serves the `WHERE user_id = ? AND kind = ? ORDER BY
-- rowid DESC` query in `enqueue_or_merge_enforcement` without a temp sort;
-- the partial expression index on `(status, COALESCE(sent_at, created_at))`
-- serves retention cleanup of old sent/failed rows (pending rows are never
-- touched). No historical migration is modified.
CREATE INDEX idx_notification_outbox_user_kind
    ON notification_outbox(user_id, kind);

CREATE INDEX idx_notification_outbox_retention
    ON notification_outbox(status, COALESCE(sent_at, created_at))
    WHERE status IN ('sent', 'failed');
