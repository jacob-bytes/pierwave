-- 迁移 0079：服务器连接数与进程数（Agent 心跳上报，协议 32）。
--
-- servers.conn_count：
--   NULL     = 未知。旧 Agent（协议 < 32）、非 Linux 平台（macOS 没有
--              `/proc/net/tcp`）、任一 `/proc/net/tcp*` 读取失败。公开页 / 管理端
--              显示「—」，**绝不能写成 0**。
--   >= 0     = 最近一次心跳采集到的 TCP ESTABLISHED 连接数（IPv4 + IPv6）。
--              `0` 是「读取成功且当前没有 ESTABLISHED 连接」，与 NULL 是两件事。
--
-- servers.process_count：
--   NULL     = 未知（旧 Agent / 非 Linux / `/proc/loadavg` 读取或解析失败）。
--   >= 0     = `/proc/loadavg` 第 4 列 `running/total` 里的 total（系统进程总数），
--              与同一份心跳的 load1 来自同一个文件。
--
-- server_samples 同时保存每轮采样的 CPU / 连接数 / 进程数，供历史趋势用：
--   * CPU 使用率从迁移 0078 起只存在 `servers.cpu_percent`，这里把它按 1 分钟
--     采样粒度抄一份进历史表；
--   * 三个新列都可空：采样时 `servers` 里是 NULL 就抄 NULL，**不写 0**。
--
-- 采样仍是 7 天保留，但间隔从 5 分钟改为 1 分钟（调度器读取
-- `repo::server_samples::SAMPLE_INTERVAL_SECS`，迁移本身不改调度行为）。
-- 迁移只追加；存量 `servers` / `server_samples` 行这些列保持 NULL，行为与
-- 升级前一致。
--
-- English: Agent-reported TCP ESTABLISHED connections and process total
-- (protocol 32). NULL in either column means unknown (old agent, unsupported
-- platform, or a failed read) and must render as "—", never 0; 0 is a real
-- sample. `server_samples` keeps per-round CPU / conn / process history; NULL is
-- copied as NULL, never written as 0. Samples remain 7-day retention but the
-- interval becomes one minute in the scheduler. Append-only; existing rows stay
-- NULL.
ALTER TABLE servers ADD COLUMN conn_count INTEGER;
ALTER TABLE servers ADD COLUMN process_count INTEGER;
ALTER TABLE server_samples ADD COLUMN cpu_percent REAL;
ALTER TABLE server_samples ADD COLUMN conn_count INTEGER;
ALTER TABLE server_samples ADD COLUMN process_count INTEGER;
