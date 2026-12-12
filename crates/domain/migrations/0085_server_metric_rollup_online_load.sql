-- 迁移 0085：给服务器指标 rollup 追加「公开趋势」用的在线负载列。
--
-- 背景：公开详情的资源趋势要求 `load1` 也只聚合 `online = 1` 的采样。
-- 迁移 0080 / 0083 的 `load1` 是**全部采样**（含离线残值）的桶内平均，
-- 离线行写的是掉线前最后一帧，不能直接画进公开曲线；`rx_bps_online` /
-- `tx_bps_online` 已经解决了速率方向，这里补齐负载方向：
--
--   * `load1_online`：桶内 `AVG(CASE WHEN online = 1 THEN load1 END)`。
--
-- 5 分钟行直接从未加工的 1 分钟采样算；60 分钟行按 5 分钟行的
-- `online_samples` 加权平均（与 0083 的在线速率 / 延迟同口径）。整桶没有
-- 在线采样时保持 NULL，**绝不写 0**。
--
-- 写入口径不变：`metrics_version = 1` 仍表示「已按 0083 在线口径算过」。
-- 读路径在 `load1_online IS NULL` 时按桶回退原始表，所以 0085 之前写入的
-- 行不会被误当成「在线负载确实为空」；7 天原始保留期之外的历史行无法
-- 回填负载，公开 7d / 30d 趋势会把那一桶的 `load1` 留成 null（宁可缺口，
-- 也不把离线残值画成在线负载）。
--
-- 迁移把最近 7 天（原始表保留期）内的 rollup 行标成 `metrics_version = 2`，
-- 下一轮 rollup 会按 1 小时块从原始采样重算这些行，把 `load1_online` 补齐；
-- 超过 7 天的行没有源数据，保持 NULL。迁移只追加一列，不改历史迁移文件。
--
-- English: migration 0085 adds the online-only load column used by the public
-- resource trend. Migration 0080 / 0083's `load1` averages **all** samples
-- (offline residuals included), which must never be drawn as an online load.
-- `load1_online` is the bucket `AVG` over `online = 1` samples: the 5-minute
-- row derives it from raw one-minute samples, and the 60-minute row averages
-- the 5-minute rows weighted by `online_samples` (same rule as migration 0083's
-- online rates / latency). An all-offline bucket stays NULL, never 0.
--
-- The write marker is unchanged: `metrics_version = 1` still means "written
-- with the 0083 online semantics". The reader falls back to the raw table per
-- bucket when `load1_online IS NULL`, so rows written before 0085 are not
-- mistaken for "no online load". Rows older than the seven-day raw retention
-- cannot be backfilled and expose `null` for that bucket's `load1` (a gap is
-- better than drawing an offline residual as online load).
--
-- Rows inside the seven-day raw retention are marked `metrics_version = 2`, so
-- the next rollup round recomputes them from raw samples in one-hour chunks.
-- Older rows keep NULL. Append-only: this migration never edits history.
ALTER TABLE server_metric_rollups ADD COLUMN load1_online REAL;

-- 只标记原始表还留着的 7 天：更早的行没有源数据可回填，标成待补只会让
-- rollup 每轮从最老的一行重扫 30 天。7 天 = 604800 秒。
UPDATE server_metric_rollups
   SET metrics_version = 2
 WHERE step_secs IN (300, 3600)
   AND ts >= CAST(strftime('%s', 'now') AS INTEGER) - 604800;
