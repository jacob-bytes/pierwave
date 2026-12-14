-- 迁移 0091：历史成员自助转发补开计费（只追加；不改 0001–0090）。
--
-- 背景：成员自助接口现在强制 `count_traffic = true`，但升级前已有成员规则可能
-- 仍是 0（当时第一期只写默认值、不参与计费）。这里把「属主存在且不是管理员」的
-- 历史成员转发回填为 1；管理员创建的规则（`owner_user_id IS NULL`）以及归管理员
-- 账号所有的规则保持原值，避免改变管理员既有行为。
--
-- 同时把计费基线写成「待对齐」哨兵 -1：否则首次采样会把 Agent 累计计数器从
-- 0 到当前值的整段历史流量补记进套餐。服务器在线时下一轮采样只把基线对齐到
-- 当前计数，不会计费历史增量；离线时哨兵保持到重连后的第一轮。`last_sampled_at`
-- 赋当前时间，避免旧窗口把后续增量回溯摊到很久以前。
--
-- 幂等：只匹配 `count_traffic = 0` 的历史成员规则，重复执行不会再次改行。
--
-- 无属主旧 API Token（`api_tokens.owner_user_id IS NULL`）**不回填**：创建者信息
-- 已经丢失，强行归属任意账号会造成越权；它们继续按既有兼容口径使用，详见
-- docs/API-TOKENS.md。
--
-- English: migration 0091 backfills billing for legacy member-owned forwards.
-- Member self-service now requires `count_traffic = true`; rows created before that
-- rule may still be 0. Only forwards whose owner exists and is not an administrator
-- are switched to 1 — admin-created rules (`owner_user_id IS NULL`) and rules owned
-- by admin accounts keep their stored value. The traffic baseline is set to the
-- pending sentinel -1 (and `last_sampled_at` to now) so the first sample aligns to
-- the current Agent counters instead of billing historical traffic. The statement
-- is idempotent. Legacy ownerless API tokens are intentionally NOT backfilled:
-- their creator is unknown, so assigning them to any account would be wrong; they
-- keep working under the documented compatibility rules in docs/API-TOKENS.md.
UPDATE forwards
SET count_traffic = 1,
    last_traffic_in = -1,
    last_traffic_out = -1,
    last_sampled_at = CAST(strftime('%s', 'now') AS INTEGER)
WHERE count_traffic = 0
  AND owner_user_id IS NOT NULL
  AND EXISTS (
      SELECT 1
        FROM users u
       WHERE u.id = forwards.owner_user_id
         AND u.role <> 'admin'
  );
