-- 迁移 0086：把「升级失败」并入默认告警事件。
--
-- 背景：Agent 升级超时 / 失败后，规则可能停在旧版本，但该事件此前默认关闭，
-- 管理员只能靠升级页自己发现。这里把 `upgrade_failed` 加进默认开启集合；
-- 与迁移 0057 / 0070 / 0081 的约定一致，只向**已保存且非空**的
-- `alert_events` 追加：
--
--   * 显式保存过空列表的实例保持为空 —— 管理员明确关闭了全部告警；
--   * 从未保存过事件列表的实例不写库 —— 读取侧的 `DEFAULT_ALERT_EVENTS`
--     已经包含该事件，旧库升级后行为与全新安装一致；
--   * 已经包含该事件的列表不重复追加（`instr` 判断）；
--   * 追加到列表末尾，与后端 `AlertKind::ALL` / 前端 `ALERT_EVENTS` 的稳定
--     顺序一致（读取侧会再按白名单顺序规范化）。
--
-- English: migration 0086 adds `upgrade_failed` to the default alert events.
-- A failed or timed-out agent upgrade can leave rules on the old version, so the
-- event should be on by default. Matching migrations 0057 / 0070 / 0081, it only
-- appends to a stored, non-empty `alert_events` list: an explicitly empty list
-- stays empty (the admin turned every alert off), a key that was never saved is
-- left alone (the read-side default already contains the event), an event that
-- is already present is not duplicated, and the event is appended at the end in
-- the same stable order as `AlertKind::ALL` / the frontend allow-list.
-- Append-only.
UPDATE settings SET value = rtrim(value, ',') || ',upgrade_failed'
WHERE key = 'alert_events' AND trim(value) <> ''
  AND instr(',' || value || ',', ',upgrade_failed,') = 0;
