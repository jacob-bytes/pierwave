-- 迁移 0111：Round6 性能 / 保留期索引与套餐实例节点范围快照规范化。
--
-- 1. `user_package_nodes`：把迁移 0110 冻结在
--    `user_packages.entitlements_snapshot` JSON 里的显式节点范围（`node_scope_explicit = true`
--    时的 `node_ids`）规范化为一张可索引的子表。`eligible_pairs` 的节点范围过滤
--    因此可以重新下推到 SQL 并走索引，而不是把 `users × nodes` 全量取回 Rust
--    再逐行解析 JSON。快照没有显式范围（或不是显式范围）时该实例没有行；
--    显式空范围同样没有行（fail-closed：不放行任何节点）。
--    快照 JSON 损坏的行不写入任何节点，继续按 fail-closed 处理。
--    历史行在迁移时按 JSON 回填；之后所有实例插入路径
--    （`repo::user_packages::insert_instance`）同步写入。
--
-- 2. 保留期 / 管理端查询索引：
--    * `enforcement_events(status, created_at DESC, seq DESC)`：管理端按状态列事件
--      （`WHERE status = ? ORDER BY created_at DESC, seq DESC LIMIT ?`）不再
--      产生临时 B-tree；按状态计数可走覆盖索引，不再全表扫描。
--      （SQLite 不允许把隐式 rowid 写进索引，所以加一列 `seq` 保存插入时的
--      行号（由 AFTER INSERT 触发器写入、迁移回填为 rowid），同秒事件仍按
--      插入顺序排序，与旧 `ORDER BY created_at DESC, rowid DESC` 的结果一致。）
--    * `login_events(created_at)` / `subscription_fetches(fetched_at)`：统一
--      保留期按全局时间上限分块删除时走索引。
--
-- 只追加，不改 0001–0110。
--
-- English: migration 0111 adds `user_package_nodes`, a normalized/indexable copy
-- of the explicit node scope frozen in `user_packages.entitlements_snapshot`
-- (migration 0110). It lets `eligible_pairs` push node-scope filtering back into
-- SQL with indexes instead of fetching `users × nodes` and parsing JSON per row.
-- Instances without an explicit snapshot scope get no rows; a corrupt snapshot
-- writes no rows and stays fail-closed. Historical rows are backfilled from the
-- JSON; all new instances write through `repo::user_packages::insert_instance`.
-- It also adds indexes for status-filtered enforcement event listing/counting
-- (`enforcement_events(status, created_at DESC, seq DESC)`) and for chunked global
-- retention of `login_events(created_at)` / `subscription_fetches(fetched_at)`.
-- Append-only; 0001–0110 are unchanged.

CREATE TABLE user_package_nodes (
    user_package_id TEXT NOT NULL REFERENCES user_packages(id) ON DELETE CASCADE,
    node_id         TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    PRIMARY KEY (user_package_id, node_id)
);

-- 节点被删 / 按节点反查已购实例范围时使用。
CREATE INDEX idx_user_package_nodes_node ON user_package_nodes(node_id);

-- 回填历史快照里的显式节点范围。先用 `json_valid` 保护，再判断结构与类型；
-- 非对象 / 损坏 JSON 一律落到空数组，不写入任何行（fail-closed）。
INSERT OR IGNORE INTO user_package_nodes (user_package_id, node_id)
SELECT up.id, CAST(je.value AS TEXT)
FROM user_packages up
JOIN json_each(
    CASE
        WHEN up.entitlements_snapshot IS NOT NULL
         AND json_valid(up.entitlements_snapshot)
        THEN CASE
            WHEN json_type(up.entitlements_snapshot) = 'object'
             AND json_type(up.entitlements_snapshot, '$.node_scope_explicit') = 'true'
             AND json_type(up.entitlements_snapshot, '$.node_ids') = 'array'
            THEN up.entitlements_snapshot
            ELSE '{"node_ids":[]}'
        END
        ELSE '{"node_ids":[]}'
    END,
    '$.node_ids'
) je
WHERE up.entitlements_snapshot IS NOT NULL
  AND je.type = 'text';

-- 同秒事件的稳定次序键：seq = 插入时的 rowid（迁移回填，之后由触发器维护）。
ALTER TABLE enforcement_events ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
UPDATE enforcement_events SET seq = rowid;
CREATE TRIGGER enforcement_events_assign_seq
    AFTER INSERT ON enforcement_events
BEGIN
    UPDATE enforcement_events SET seq = NEW.rowid WHERE rowid = NEW.rowid;
END;

CREATE INDEX idx_enforcement_events_status_created
    ON enforcement_events(status, created_at DESC, seq DESC);

CREATE INDEX idx_login_events_created
    ON login_events(created_at);

CREATE INDEX idx_subscription_fetches_fetched
    ON subscription_fetches(fetched_at);
