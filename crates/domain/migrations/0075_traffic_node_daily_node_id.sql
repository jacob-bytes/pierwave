-- 迁移 0075：给节点流量日账本补一列稳定节点身份 `node_id`。
--
-- 为什么需要：0009 的 `traffic_node_daily` 只用 `(server_id, node_tag)` 定位节点。
-- 节点删除后同 tag 重建（同 server）会拿到新的 `nodes.id`，旧流量就会在
-- JOIN 时被挂到新节点上。这里把「上报发生时的节点 id」另存一列，作为历史身份。
--
-- 写入路径：Agent 只上报 `node_tag`，主控在累加时按 `(server_id, node_tag)`
-- 查当前 `nodes.id` 写入；查不到（节点已删除）写 NULL。同一
-- `(day, server_id, node_tag, user_id)` 的日行再次累加时，已有非空 `node_id`
-- 优先保留（`COALESCE`），避免同一天内重建同 tag 时把旧历史改挂到新节点；
-- 代价是**同一天**的新流量会并入旧节点的那一行。跨天的新流量各自成行，
-- 不受影响。
--
-- 回填：升级时按现有 `(server_id, node_tag)` 匹配 `nodes` 一次性回填。
-- 这里没有历史快照可用：如果节点已被删除后重建，其旧流量会被归到**新**节点
-- 的 id 上。这是已知且不可逆的（删除时没有保留旧 id），只能保证升级之后
-- 发生的行为正确。
--
-- `node_id` 可为 NULL：迁移前无法归因的行（以及升级后上报时节点已不存在的
-- 行）保留 NULL；聚合时这些行回退按 `(server_id, node_tag)` 分组。
--
-- 迁移只追加：不改 0001–0074，只加一列并回填；`traffic_node_daily` 的主键
-- 仍是 `(day, server_id, node_tag, user_id)`，所以日行粒度不变。
--
-- English: migration 0075 adds a stable `node_id` to `traffic_node_daily`.
-- 0009 identified a node only by `(server_id, node_tag)`, so deleting a node and
-- recreating the same tag on the same server made old traffic JOIN the new node.
-- The write path resolves the current `nodes.id` from `(server_id, node_tag)`
-- while accumulating and stores NULL when it cannot be resolved. When an existing
-- daily row already has a non-null `node_id`, it is kept (`COALESCE`) so a
-- same-day recreation cannot rewrite old history to the new node; the trade-off
-- is that same-day new traffic joins the old node's row. Rows on other days stay
-- separate. The one-shot backfill matches the current `nodes` rows; a node that
-- was deleted and recreated before the upgrade is therefore irreversibly
-- attributed to the new id. NULL `node_id` rows keep working by falling back to
-- `(server_id, node_tag)` grouping. Only a column is appended; the primary key
-- and all older migrations are unchanged.
ALTER TABLE traffic_node_daily ADD COLUMN node_id TEXT NULL;

UPDATE traffic_node_daily
SET node_id = (
    SELECT n.id
    FROM nodes n
    WHERE n.server_id = traffic_node_daily.server_id
      AND n.tag = traffic_node_daily.node_tag
)
WHERE node_id IS NULL;
