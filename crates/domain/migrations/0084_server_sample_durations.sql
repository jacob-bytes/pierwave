-- 迁移 0084：给采样行带上「这一行代表多少秒」，给 rollup 带上离线秒数。
--
-- 背景：0.19.9 及更早版本的采样间隔是 **300 秒**（每 5 分钟一行），当前
-- `record_round` 每 **60 秒**写一行。公开状态页的 `outage_minutes_24h` 一直
-- 按「一行 = 1 分钟」计数，升级后的 24h 窗口里会混着升级前的 300 秒行：
-- 一条旧离线行实际代表 5 分钟，却只计 1 分钟，于是首日低估 5 倍。
--
-- 本迁移只追加两列，不搬运 / 不重写历史数据：
--
--   * `server_samples.sample_secs INTEGER NOT NULL DEFAULT 300`
--     —— 该行覆盖的秒数。存量行由 DEFAULT 标成 300（旧 5 分钟采样）；新
--     `record_round` 写入 60。默认值是 300 而不是 60，是为了让「没有显式
--     写这列的旧记录 / 手工插入」保持旧口径，不会把历史行误判成 1 分钟。
--
--   * `server_metric_rollups.offline_secs INTEGER NOT NULL DEFAULT 0`
--     —— 桶内 `online = 0` 的采样覆盖秒数之和（5m / 60m 都写）。它和
--     `samples` / `online_samples` 的口径不同：counts 按「行」加权，用于
--     可用率比例；`offline_secs` 按「真实时长」加权，用于中断分钟数。
--     两者不能互相替代——旧 300 秒行与 1 分钟行混在一个窗口里时，只有
--     时长能算出正确的中断分钟。
--
-- 存量 rollup 行 `offline_secs = 0`，无法区分「全新行且全程在线」和「旧行
-- 没有时长数据」。因此读路径把
--
--     `offline_secs = 0 AND samples > online_samples`
--
-- 视为「有离线采样但时长未知」的旧行：该小时回退到 `server_samples` 的
-- 原始时长求和，绝不把旧行当成 0 分钟。回填同样用这个条件作触发：下一轮
-- rollup 从最早的一条这样的 5m 行起，按 1 小时块从原始表重算（原始采样
-- 保留 7 天），重算后 `offline_secs > 0`，该行自然退出触发集合；全程在线
-- 的桶 `samples = online_samples`，`offline_secs = 0` 本来就是正确值，不会
-- 被反复回填。部分索引让「还有没有旧行」的检查在回填完成后保持 O(log n)。
--
-- 7 天以前的旧 rollup 行已经失去 1 分钟源，`offline_secs` 保持 0；公开页
-- 只读最近 24h，不受影响。管理端指标不读 `offline_secs`。迁移只追加，不改
-- 0080 / 0082 / 0083 的历史文件。
--
-- English: migration 0084 records how many seconds each sample row represents
-- and how many offline seconds each rollup bucket holds. Releases up to 0.19.9
-- wrote one raw sample every **300 s**; the current `record_round` writes one
-- every **60 s**, while `outage_minutes_24h` still counted every row as one
-- minute. During the first 24 hours after an upgrade the window mixes both:
-- an old offline row really covers 5 minutes but counted as 1, under-reporting
-- the outage up to 5×.
--
-- Two append-only columns:
--
--   * `server_samples.sample_secs INTEGER NOT NULL DEFAULT 300`: seconds the
--     row covers. Existing rows get 300 from the default (legacy 5-minute
--     samples); the new `record_round` writes 60. The default is 300, not 60,
--     so legacy/manually inserted rows keep their old meaning.
--
--   * `server_metric_rollups.offline_secs INTEGER NOT NULL DEFAULT 0`: summed
--     offline seconds in the bucket (written on both 5m and 60m rows). This is
--     intentionally separate from `samples` / `online_samples`, which weight
--     by **row count** for uptime ratios; `offline_secs` weights by **real
--     duration** for outage minutes. Only duration can combine legacy 300 s
--     rows with new 60 s rows correctly.
--
-- Legacy rollup rows default to `offline_secs = 0`, which cannot be told apart
-- from a genuine all-online row. Readers therefore treat
-- `offline_secs = 0 AND samples > online_samples` as "offline samples exist
-- but their duration is unknown": that hour falls back to raw `server_samples`
-- durations instead of reporting 0 outage minutes. The same predicate drives
-- the backfill: the next rollup round recomputes from the oldest matching 5m
-- row in one-hour chunks (raw samples are retained for 7 days). After the
-- recompute `offline_secs > 0`, so the row leaves the trigger set; genuinely
-- all-online buckets satisfy `samples = online_samples` and are never
-- re-scanned. A partial index keeps the check O(log n) after backfill.
--
-- Rollup rows older than the 7-day raw retention lose their source and keep
-- `offline_secs = 0`; the public page only reads the last 24 hours. Admin
-- metrics never read this column. Append-only; earlier migrations untouched.
ALTER TABLE server_samples
    ADD COLUMN sample_secs INTEGER NOT NULL DEFAULT 300;

ALTER TABLE server_metric_rollups
    ADD COLUMN offline_secs INTEGER NOT NULL DEFAULT 0;

-- 回填触发 / 读路径回退判定：`offline_secs = 0` 但有离线采样 = 旧行。
-- 回填完成后条件不再成立，索引为空，查询保持 O(log n)。
-- English: backfill trigger and read-path fallback predicate. The index is
-- empty once every retained legacy row has been recomputed.
CREATE INDEX idx_server_metric_rollups_legacy_secs
    ON server_metric_rollups (step_secs, ts)
    WHERE offline_secs = 0 AND samples > online_samples;
