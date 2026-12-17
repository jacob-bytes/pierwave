-- 节点监听端口唯一：同一台服务器上的同一个入站端口只能有一个节点。
--
-- 应用层此前只做「查冲突 + 插入」，并发创建/改端口时两个请求都可能通过
-- 检查后写入，所以历史库里可能已有重复的 (server_id, port) 行。
-- 迁移 0047 对链成员用同样的方式清理；这里也必须在建唯一索引前处理重复。
-- 保留规则：优先保留 enabled = 1 的行，其次保留最早插入（rowid 最小）的行。
-- 其余重复行不会悄悄删掉，而是先整行归档到
-- `_migration_0093_node_port_duplicates`，管理员排查后可手工恢复。
--
-- 注意：停用（enabled = 0）的节点仍占用端口（应用层查冲突时也包含停用节点，
-- 因为随时可能被重新启用），所以唯一索引不设 WHERE enabled = 1。
--
-- English: one listen port per (server, port). Earlier app-level check-then-insert
-- could race under concurrency, so historical duplicates may exist. This migration
-- archives duplicates (preferring an enabled row, then the earliest rowid) instead
-- of silently dropping their configuration, then creates a unique index covering
-- disabled rows too (disabled nodes still reserve their port in the app checks).

CREATE TABLE _migration_0093_node_port_duplicates AS
SELECT * FROM nodes
WHERE rowid NOT IN (
    SELECT rowid FROM (
        SELECT rowid,
               ROW_NUMBER() OVER (
                   PARTITION BY server_id, port
                   ORDER BY (enabled != 0) DESC, rowid ASC
               ) AS keep_rank
          FROM nodes
    )
    WHERE keep_rank = 1
);

DELETE FROM nodes
WHERE rowid NOT IN (
    SELECT rowid FROM (
        SELECT rowid,
               ROW_NUMBER() OVER (
                   PARTITION BY server_id, port
                   ORDER BY (enabled != 0) DESC, rowid ASC
               ) AS keep_rank
          FROM nodes
    )
    WHERE keep_rank = 1
);

CREATE UNIQUE INDEX idx_nodes_server_port
    ON nodes(server_id, port);
