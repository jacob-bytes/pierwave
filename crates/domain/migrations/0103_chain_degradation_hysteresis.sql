-- 链可用率告警的迟滞恢复：告警后需要连续 N 次观测回到阈值以上才重新武装。
-- 存量行保持原有 alerted / consecutive_below；新增列默认 0（从下一次健康
-- 观测开始累计），升级不会清掉正在告警的状态。
ALTER TABLE chain_degradation
    ADD COLUMN consecutive_healthy INTEGER NOT NULL DEFAULT 0;
