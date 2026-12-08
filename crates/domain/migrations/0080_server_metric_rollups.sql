-- 迁移 0080：服务器指标 rollup（管理端 metrics 历史）。
--
-- 原始 1 分钟采样仍在 `server_samples`，保留 7 天；本表只存**降采样后的
-- 平均值**，让 30 天 / 90 天查询不必扫描原始表：
--   * step_secs = 300  ：5 分钟行，保留 30 天；
--   * step_secs = 3600 ：60 分钟行，保留 90 天。
--
-- 每个数值列都是**桶内 AVG**，因此全部用 REAL（内存字节 / 连接数 / 进程数
-- average 也可能是小数，例如 1.5 个连接）。NULL 不参与平均，整桶没有有效值
-- 时保持 NULL，**绝不写 0**。读路径统一按浮点读取，API 序列化时整数值再以
-- 整数外观输出。
--
-- 主键 (server_id, step_secs, ts)：
--   * 管理端按「单台服务器 + 步长 + 时间窗」查询时命中该索引；
--   * 重复 / 并发 rollup 用 ON CONFLICT 覆盖，同一桶不会出现两行。
-- 额外的 (step_secs, ts) 索引服务「跨服务器按步长扫最近窗口」的 rollup
-- 聚合与保留期清理，避免这两种后台查询全表扫描。
--
-- 保留期清理由调度器负责（5m > 30 天、60m > 90 天）；迁移只建表，不回填。
-- 迁移只追加，存量数据不受影响。
--
-- English: migration 0080 adds the server-metric rollup table. Raw one-minute
-- samples stay in `server_samples` (7-day retention); this table stores only
-- averaged, downsampled rows for 30-day (step 300) and 90-day (step 3600)
-- history. Every value column is the bucket AVG and therefore REAL (byte and
-- count averages can be fractional, e.g. 1.5 connections); NULLs are skipped
-- and an all-NULL bucket stays NULL, never 0. Readers treat them as floats and
-- the API renders whole values with an integer appearance. The primary key
-- (server_id, step_secs, ts) serves the admin per-server query and makes
-- concurrent rollups an idempotent upsert; the extra (step_secs, ts) index
-- serves cross-server window aggregation and retention pruning. The scheduler
-- prunes 5m rows older than 30 days and 60m rows older than 90 days; the
-- migration creates the table only. Append-only.
CREATE TABLE server_metric_rollups (
    server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    step_secs     INTEGER NOT NULL,
    ts            INTEGER NOT NULL,
    cpu_percent   REAL,
    load1         REAL,
    mem_used      REAL,
    mem_total     REAL,
    disk_used     REAL,
    disk_total    REAL,
    rx_bps        REAL,
    tx_bps        REAL,
    conn_count    REAL,
    process_count REAL,
    PRIMARY KEY (server_id, step_secs, ts)
);

-- 跨服务器按步长 / 时间窗的 rollup 聚合与保留期清理：
--   WHERE step_secs = ? AND ts >= ? AND ts < ?
CREATE INDEX idx_server_metric_rollups_step_ts
    ON server_metric_rollups (step_secs, ts);
