-- 迁移 0072：把「是否首次使用该客户端」固化到订阅拉取记录上。
--
-- 0070 的列表在查询时用 NOT EXISTS 反推 `is_new_client`：每用户只保留最近 200
-- 条，一旦更早的「首次」行被裁剪，剩下的同客户端记录会重新变成「首次」，徽章
-- 随裁剪漂移。本迁移增加 `is_new_client` 列并回填历史：
--
--   * 同一 `(user_id, client)` 下按 `(fetched_at, rowid)` 排序的第一行置 1，
--     其余置 0；
--   * 之后由 `repo::subscription_fetches::record` 在写入事务里定值，列表接口
--     直接读这一列，不再按当前历史反推。
--
-- 回填用相关 NOT EXISTS（不依赖窗口函数），旧 SQLite 也能执行。只追加列与
-- 索引，不改任何既有列 / 表，升级后旧数据原样可读。
--
-- English: migration 0072 persists `is_new_client` on `subscription_fetches`.
-- Migration 0070 derived the flag at read time with NOT EXISTS, so pruning the
-- 200-row history could make an already-seen client look new again. The new
-- column is backfilled with 1 on the first row per `(user_id, client)` ordered by
-- `(fetched_at, rowid)` and 0 elsewhere; writes now set it inside the recording
-- transaction and the list reads the column instead of re-deriving it. The
-- backfill uses a correlated NOT EXISTS rather than window functions, so older
-- SQLite builds work too. Only a column and an index are appended; no existing
-- table or column is changed, so historical data stays readable.
ALTER TABLE subscription_fetches ADD COLUMN is_new_client INTEGER NOT NULL DEFAULT 0;

UPDATE subscription_fetches
SET is_new_client = 1
WHERE NOT EXISTS (
    SELECT 1
    FROM subscription_fetches AS earlier
    WHERE earlier.user_id = subscription_fetches.user_id
      AND earlier.client = subscription_fetches.client
      AND (
          earlier.fetched_at < subscription_fetches.fetched_at
          OR (
              earlier.fetched_at = subscription_fetches.fetched_at
              AND earlier.rowid < subscription_fetches.rowid
          )
      )
);

-- 拉取去重要按 `(user_id, client, ip)` 找最近一条；该索引让查找不扫全表。
CREATE INDEX idx_subscription_fetches_user_client_ip_time
    ON subscription_fetches(user_id, client, ip, fetched_at DESC);
