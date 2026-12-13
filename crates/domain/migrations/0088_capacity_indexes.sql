-- 迁移 0088：容量批次剩下的三条查询索引。
--
-- 只追加，不改 0001–0087；不重复已有索引。每条索引都对应一条真实查询，
-- 计划在 `crates/domain/tests/query_plan.rs` 与 `docs/RETENTION.md` 里用
-- `EXPLAIN QUERY PLAN` 验证。
--
-- 1. `traffic_node_daily(user_id, day)`
--    「我的节点用量」按 `WHERE user_id = ? AND day >= ? AND day <= ?` 读取
--    （见 `repo::server_samples` / `node_usage_for_user`）。主键是
--    `(day, server_id, node_tag, user_id)`，只能先扫日期区间再逐行过滤用户；
--    用户越多、窗口越长越慢。用户维度在前、日期在后，日期窗口成为索引内
--    连续区间，分组前不再回表扫其它用户的行。
--
-- 2. `enforcement_events(user_id, created_at DESC)`
--    用户自助页的断流/恢复事件固定按
--    `WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?` 读取。
--    既有 `idx_enforcement_events_created(created_at)` 只服务管理员全站列表，
--    按用户过滤仍要扫全表并按时间排序；本索引同时消除过滤与临时排序。
--
-- 3. `traffic_reports(received_at)`
--    30 天保留期清理按 `received_at < ?` 分块删除（见
--    `repo::retention`）。该表的主键是 `(server_id, boot_id, seq)`，没有
--    时间前缀；没有本索引时每个删除块都要从表头扫描找旧行，数据量越大清理
--    越久。写入侧每行只多维护一个整数索引，换来清理可预测。
--
-- 审计日志没有新增索引：
--   * 游标分页 / 保留期清理用 `(created_at, id)`（迁移 0019）；
--   * 最近登录用 `(actor_id, action, created_at, id)`（迁移 0059）；
--   * 按 action 前缀过滤是 `LIKE 'prefix%'`，SQLite 默认的
--     case-insensitive LIKE 不会走 BINARY 索引，硬加一条只会增加写放大。
-- 登录事件 / 订阅拉取 / 会话过期的常用查询分别由迁移 0071 / 0070 / 0059
-- 覆盖，同样不重复添加。
--
-- English: migration 0088 adds the remaining capacity-batch indexes. It is
-- append-only and does not duplicate an existing index.
--
-- 1. `traffic_node_daily(user_id, day)` serves the per-user node-usage query
--    (`WHERE user_id = ? AND day BETWEEN ? AND ?`); the primary key starts with
--    `day`, so the old plan scanned the whole date window and filtered users.
-- 2. `enforcement_events(user_id, created_at DESC)` serves the user-facing
--    event list (`WHERE user_id = ? ORDER BY created_at DESC, rowid DESC`). The
--    existing created-at index only helps the admin global list.
-- 3. `traffic_reports(received_at)` lets the 30-day retention job delete old
--    receipts by index range instead of scanning from the table head for every
--    chunk.
--
-- No audit-log index is added: `(created_at, id)` (0019) covers pagination and
-- retention, `(actor_id, action, created_at, id)` (0059) covers recent logins,
-- and the action-prefix `LIKE` filter cannot use a BINARY index under SQLite's
-- default case-insensitive LIKE. Login events, subscription fetches and session
-- expiry already have their indexes from migrations 0071 / 0070 / 0059.
CREATE INDEX idx_traffic_node_daily_user_day
    ON traffic_node_daily (user_id, day);

CREATE INDEX idx_enforcement_events_user_created
    ON enforcement_events (user_id, created_at DESC);

CREATE INDEX idx_traffic_reports_received_at
    ON traffic_reports (received_at);
