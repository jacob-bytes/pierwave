-- 迁移 0082：为服务器指标 rollup 追加可用率计数。
--
-- 公开状态页的 7 天 / 24h 可用率、日桶、6 小时桶原来每次都扫 `server_samples`
-- 的 1 分钟原始表（1000 台服务器约 1000 万行），在 1 分钟采样后把公开页的
-- 单次重建推到 20 秒以上，超过 30 秒缓存单飞的 5 秒等待。迁移 0080 的 5 分钟
-- rollup 已经按 `(server_id, 300 秒桶)` 存好每个桶的指标平均值，这次再补两个
-- 计数列，公开页就能直接按桶累加，得到与原始表完全同口径的可用率：
--
--   * `samples`：桶内 `COUNT(*)`，即该 5 分钟桶实际有多少条 1 分钟采样；
--   * `online_samples`：桶内 `SUM(online)`，即其中在线采样的条数。
--
-- 两列都写进 5 分钟行和 60 分钟行：60 分钟行由 5 分钟行累加 counts，不做平均。
-- 加权可用率统一用 `SUM(online_samples) / NULLIF(SUM(samples), 0)`；没有样本
-- 的桶不写行，所以聚合结果永远不为 0 分母，读路径也不会把「未知」写成 0。
--
-- 旧行（本迁移之前写入的 rollup）两列默认 0，表示「没有可用率数据」：公开
-- 读路径会把 `samples = 0` 的桶排除，并在某台服务器整窗都没有可用计数时回退
-- 到 1 分钟原始表，避免升级后公开页出现空白。下一轮 rollup 任务会从
-- `server_samples` 的 7 天保留期起点补算这些计数；更早的 30 天 / 90 天 rollup
-- 行已经失去 1 分钟源数据，计数保持 0，但公开页只读最近 7 天，不受影响。
--
-- 额外建一个 partial index：rollup 任务每轮都要快速回答「7 天窗口里还有没有
-- `samples = 0` 的旧行需要补算」。完整行上没有匹配项时，partial index 为空，
-- 查询是 O(log n) 而不是每 5 分钟扫一遍 200 万行。迁移只追加；存量数据不受
-- 影响。
--
-- English: migration 0082 adds availability counters to the metric rollups.
-- The public status page used to scan the raw one-minute `server_samples` table
-- for its 7-day / 24h uptime, daily and six-hour buckets (about 10M rows at 1000
-- servers), pushing a snapshot rebuild past 20 s and the 5 s single-flight wait.
-- The 5-minute rollups from migration 0080 already hold one row per
-- `(server_id, 300 s bucket)`; these two columns let the public read path sum
-- the same raw-sample counts instead:
--
--   * `samples`: `COUNT(*)` of one-minute samples in the bucket;
--   * `online_samples`: `SUM(online)` of those samples.
--
-- Both are written to 5-minute and 60-minute rows; the 60-minute row accumulates
-- the 5-minute counts (no averaging). Weighted uptime is always
-- `SUM(online_samples) / NULLIF(SUM(samples), 0)`. Buckets without samples get
-- no row, so readers never divide by zero and never turn "unknown" into 0.
--
-- Pre-migration rollup rows default both columns to 0, meaning "no availability
-- data": the public read path excludes `samples = 0` buckets and falls back to
-- the raw one-minute table for any server with no usable counts in the window,
-- so an upgrade never blanks the public page. The next rollup round backfills
-- these counts from the 7-day raw retention; older 30-day / 90-day rollup rows
-- have lost their raw source and stay at 0, which is harmless because the public
-- page only reads the last 7 days.
--
-- The partial index lets every rollup round answer "are there any legacy
-- `samples = 0` rows left in the 7-day window?" in O(log n) instead of scanning
-- two million rows every five minutes. Append-only; existing data is untouched.
ALTER TABLE server_metric_rollups ADD COLUMN samples INTEGER NOT NULL DEFAULT 0;
ALTER TABLE server_metric_rollups ADD COLUMN online_samples INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_server_metric_rollups_legacy_counts
    ON server_metric_rollups (step_secs, ts)
    WHERE samples = 0;
