-- 迁移 0109：每台服务器同一时刻最多一条 pending Agent 升级。
--
-- 旧实现先在事务外查 latest pending、再 create + 写 target，两个并发触发会
-- 产生两条 pending；`expire_stale` 又按 created_at 清 target，导致过期记录
-- 误清新升级。这里：
--   1. 先安全处理历史重复 pending：同一服务器只保留最新一条（created_at 最大，
--      相同则 rowid 最大），其余 pending 标为 failed 并写明原因；succeeded /
--      failed 等历史记录一律不动；
--   2. 再建 (server_id) WHERE status = 'pending' 的部分唯一索引，由数据库兜底
--      并发触发。
--
-- 只追加，不改 0001–0108。
--
-- English: migration 0109 enforces at most one pending Agent upgrade per
-- server. Before creating the partial unique index, historical duplicate
-- pending rows are collapsed to the newest row (by created_at, then rowid);
-- the others are marked failed with an explanatory error. Succeeded/failed
-- history is never touched. Append-only; 0001–0108 are unchanged.
UPDATE agent_upgrades
SET status = 'failed',
    error = CASE
        WHEN error = '' THEN '检测到同一服务器的重复待确认升级记录，已由迁移 0109 清理 / duplicate pending upgrade record for the same server was cleaned up by migration 0109'
        ELSE error
    END,
    updated_at = CAST(strftime('%s', 'now') AS INTEGER)
WHERE status = 'pending'
  AND EXISTS (
      SELECT 1
      FROM agent_upgrades newer
      WHERE newer.server_id = agent_upgrades.server_id
        AND newer.status = 'pending'
        AND (
            newer.created_at > agent_upgrades.created_at
            OR (
                newer.created_at = agent_upgrades.created_at
                AND newer.rowid > agent_upgrades.rowid
            )
        )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_upgrades_one_pending
    ON agent_upgrades(server_id)
    WHERE status = 'pending';
