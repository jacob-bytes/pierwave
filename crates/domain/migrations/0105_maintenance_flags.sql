-- 一次性数据维护标记。启动修复类任务只应执行一次，不能每次重启都覆盖
-- 管理员之后做出的显式选择。键由代码维护，完成时间只用于日志/审计。
-- One-time data-maintenance markers: startup repairs must run once instead of
-- overriding an admin's later explicit choices on every restart.
CREATE TABLE maintenance_flags (
    key          TEXT PRIMARY KEY,
    completed_at INTEGER NOT NULL
) WITHOUT ROWID;
