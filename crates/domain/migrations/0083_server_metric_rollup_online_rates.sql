-- 迁移 0083：给服务器指标 rollup 追加「公开趋势」用的在线口径列。
--
-- 背景：迁移 0080 的 `rx_bps` / `tx_bps` 是**全部采样**（含离线残值）的桶内
-- 平均，管理端 30d / 90d 指标一直按这个口径展示；公开页的 24h 趋势则只统计
-- `online = 1` 的采样，离线采样带的只是掉线前最后一帧。两者不能共用一列，
-- 所以这里**不改** 0080 的两列，另外增加在线口径：
--
--   * `rx_bps_online`：桶内 `AVG(CASE WHEN online = 1 THEN rx_bps END)`；
--   * `tx_bps_online`：同上，发送方向；
--   * `latency_ms`    ：桶内 `AVG(CASE WHEN online = 1 THEN latency_ms END)`。
--
-- 三列都写进 5 分钟行和 60 分钟行。5 分钟行直接从 1 分钟原始采样算；60 分钟
-- 行按 5 分钟行的 `online_samples` 加权平均（SQLite 的 `AVG` 自动跳过 NULL，
-- 整桶没有有效值时保持 NULL，**绝不写 0**）。加权而不是等权，是为了让
-- 「5 分钟桶只覆盖了部分采样」时 60 分钟值与直接对原始采样求平均同口径。
--
-- `metrics_version` 是写入版本标记，用来把升级现场和「旧 Agent 本来就没有
-- 速率 / 延迟」区分开：
--
--   * `0` = 0083 之前写入的旧行（或测试 / 手工插入的行）。三列保持 NULL，
--     公开 24h 趋势按小时回退原始表，升级后行为不会变；
--   * `1` = 0083 之后写入的行。即使旧 Agent 让三列都是 NULL，也代表「已按新
--     口径算过，这一小时确实没有在线速率 / 延迟」，读路径直接使用，不再回退；
--   * `2` = 迁移时落在原始表 7 天保留期内的旧行，等待下一轮 rollup 从原始
--     采样补算。`idx_server_metric_rollups_legacy_rates` 只索引这些待补的行，
--     回填完成后索引为空，检查成本是 O(log n)。
--
-- 本迁移只做标记，不搬运 / 回填数据。下一轮 rollup 会从最早的 `2` 行起按
-- 1 小时块重算 5m / 60m；超过 7 天原始保留期的旧行已经失去源数据，保持
-- `0` + NULL（公开页只读最近 24h，管理端均值不受影响）。迁移只追加，不修改
-- 0080 / 0082 的历史文件。
--
-- English: migration 0083 adds the online-only rate/latency columns used by the
-- public 24-hour trend. Migration 0080's `rx_bps` / `tx_bps` average **all**
-- samples (offline residuals included) and stay untouched for the admin 30d /
-- 90d charts; offline samples only carry the last frame before disconnect, so
-- the public trend needs its own columns:
--
--   * `rx_bps_online` / `tx_bps_online`: bucket `AVG` over `online = 1` samples;
--   * `latency_ms`: bucket `AVG` over `online = 1` samples.
--
-- Both 5-minute and 60-minute rows write the three columns. The 5-minute row
-- derives them from raw one-minute samples; the 60-minute row averages the
-- 5-minute rows weighted by their `online_samples` (SQLite `AVG` skips NULL, so
-- an all-NULL bucket stays NULL, never 0). Weighting keeps the 60-minute value
-- identical to averaging the raw samples when a 5-minute bucket is only partly
-- covered.
--
-- `metrics_version` separates an upgrade from "the old agent never reported
-- these values":
--   * `0` = written before 0083 (or by tests / manual inserts); the three
--     columns stay NULL and the public trend falls back to raw per hour;
--   * `1` = written with the new aggregation. Even when all three are NULL
--     (old agent) the row is final and the reader must not fall back;
--   * `2` = legacy row inside the 7-day raw retention at migration time,
--     waiting for the next rollup round to backfill it. The partial index only
--     covers those pending rows, so the check stays O(log n) and the index
--     empties after the backfill.
--
-- The migration only marks rows; it never copies or backfills data. The next
-- rollup round recomputes 5m / 60m from the oldest `2` row in one-hour chunks.
-- Rows older than the 7-day raw retention have lost their source, stay at `0`
-- with NULL columns, and are never read by the public 24h trend. Append-only.
ALTER TABLE server_metric_rollups ADD COLUMN rx_bps_online REAL;
ALTER TABLE server_metric_rollups ADD COLUMN tx_bps_online REAL;
ALTER TABLE server_metric_rollups ADD COLUMN latency_ms REAL;
ALTER TABLE server_metric_rollups ADD COLUMN metrics_version INTEGER NOT NULL DEFAULT 0;

-- 迁移时落在原始表保留期内的行：标记为待补，下一轮 rollup 从最老的一行起
-- 按小时块重算。`strftime('%s','now')` 只在迁移执行时求值一次；7 天 = 604800。
UPDATE server_metric_rollups
   SET metrics_version = 2
 WHERE step_secs = 300
   AND ts >= CAST(strftime('%s', 'now') AS INTEGER) - 604800;

UPDATE server_metric_rollups
   SET metrics_version = 2
 WHERE step_secs = 3600
   AND ts >= CAST(strftime('%s', 'now') AS INTEGER) - 604800;

CREATE INDEX idx_server_metric_rollups_legacy_rates
    ON server_metric_rollups (step_secs, ts)
    WHERE metrics_version = 2;
