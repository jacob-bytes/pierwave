-- 迁移 0089：给服务器指标 rollup 补「桶内最坏磁盘占用」，让概览 24h 的
-- `worst_disk_ratio` 也能直接读 5 分钟 rollup，而不必回退原始表。
--
-- 背景：概览「服务器态势」的 24h 汇总要给出窗口内**单次采样**的最坏磁盘
-- 占用比。迁移 0080 的 rollup 只存桶内平均 `disk_used` / `disk_total`，
-- 平均值的最大值会系统性低于单次峰值，不能直接替代；如果为了这一个字段
-- 每轮都扫 `server_samples`，5m rollup 对汇总查询就没有收益。
--
-- 新列在两个步长上都写：
--   * 5m 行：`MAX(CASE WHEN disk_total > 0 THEN disk_used / disk_total END)`，
--     即该 5 分钟桶内**单条原始采样**的最坏比例；
--   * 60m 行：`MAX(5m.disk_ratio_max)`，即该小时内所有 5m 桶的最坏值。
--
-- 因此窗口级 `MAX(disk_ratio_max)` 与原始表
-- `MAX(CASE WHEN disk_total > 0 THEN disk_used / disk_total END)` 完全等价。
-- 分母为 0 的采样和旧 Agent 一样不参与，不会把未知误判成 0%。
--
-- 旧行没有这一列（NULL），读路径按服务器回退原始表；迁移把最近 7 天（原始
-- 表保留期）内的 rollup 行标成待补（`metrics_version = 2`），下一轮 rollup
-- 会从原始 1 分钟采样重算 5m / 60m 并补齐。7 天以前的旧行已经失去源数据，
-- 保持 NULL；概览只读最近 24h，不受影响。
--
-- 迁移只追加，不改 0080–0088 的历史文件。
--
-- English: migration 0089 adds an exact per-bucket worst-disk ratio to the
-- metric rollups so the 24h overview summary can read rollups instead of
-- falling back to raw samples just for `worst_disk_ratio`. The 5-minute row
-- stores the maximum single raw-sample disk ratio in the bucket; the 60-minute
-- row stores the maximum across its 5-minute buckets. A window-level MAX is
-- therefore identical to the raw query. Legacy rows are NULL and fall back per
-- server; rows inside the 7-day raw retention are marked `metrics_version = 2`
-- so the next rollup round recomputes them. Older rows keep NULL and are never
-- read by the 24h overview. Append-only.
ALTER TABLE server_metric_rollups ADD COLUMN disk_ratio_max REAL;

UPDATE server_metric_rollups
   SET metrics_version = 2
 WHERE step_secs IN (300, 3600)
   AND ts >= CAST(strftime('%s', 'now') AS INTEGER) - 604800;
