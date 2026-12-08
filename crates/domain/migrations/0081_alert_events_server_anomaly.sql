-- 迁移 0081：为服务器异常检测追加两个告警事件。
--
--   * `server_cpu_sustained`：最近 10 个 1 分钟采样的 CPU 全部 >= 90%；
--   * `server_conn_spike`：连接数连续 3 个采样 >= max(50, 前 30 分钟基线 × 3)。
--
-- 规则与阈值见 `docs/SERVER-ANOMALY.md`。与迁移 0057（登录告警）、0069 /
-- 0070（订阅新客户端）一样，只向**已保存且非空**的 `alert_events` 追加：
--   * 显式保存过空列表的实例保持为空 —— 管理员明确关闭了全部告警；
--   * 从未保存过事件列表的实例不写库 —— 读取侧的默认值已经包含这两个事件，
--     旧库升级后行为与全新安装一致；
--   * 已经存在的同名事件不重复追加（instr 判断），顺序追加到列表末尾，
--     与后端 `AlertKind::ALL` / 前端 `ALERT_EVENTS` 的稳定顺序一致。
--
-- English: migration 0081 appends the two server-anomaly alert events
-- (`server_cpu_sustained`, `server_conn_spike`) to a stored, non-empty
-- `alert_events` list. The rules and thresholds are documented in
-- `docs/SERVER-ANOMALY.md`. An explicitly empty list stays empty (the admin
-- turned every alert off), an instance that never saved the key is left alone
-- (the read-side default already contains both events), and an event that is
-- already present is not duplicated. Append-only.
UPDATE settings SET value = rtrim(value, ',') || ',server_cpu_sustained'
WHERE key = 'alert_events' AND trim(value) <> ''
  AND instr(',' || value || ',', ',server_cpu_sustained,') = 0;

UPDATE settings SET value = rtrim(value, ',') || ',server_conn_spike'
WHERE key = 'alert_events' AND trim(value) <> ''
  AND instr(',' || value || ',', ',server_conn_spike,') = 0;
