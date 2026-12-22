-- 上次真正发布的 DNS pin（host → IP JSON）。下一次渲染在本次解析集合仍包含
-- old pin 时保留它，避免 resolver 轮换答案顺序、或集合扩大时无谓切换地址。
-- 旧快照该列为 NULL，按「没有旧 pin」处理；不改变已有指纹 / 对账语义。
--
-- Last published DNS pins (host -> IP JSON). The next render keeps the old pin
-- while it is still present in the resolved set, avoiding churn when a resolver
-- reorders answers or expands the set. NULL on old snapshots means "no old pin".
ALTER TABLE desired_snapshots ADD COLUMN pins TEXT;
