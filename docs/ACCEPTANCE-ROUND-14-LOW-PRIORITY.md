# 第十四轮第三节低优先级项 / Round 14 section 3 low-priority items

> 只改 `crates/domain`、`crates/master`、`web/src` 与 docs；未改 agent / proto /
> scripts，未 commit / 发版。迁移只追加（0100）。
> Only `crates/domain`, `crates/master`, `web/src` and docs were changed; agent /
> proto / scripts were untouched; no commit or release. Migration 0100 is append-only.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | 成员转发自连（服务器公网 IP + 自动分配端口） / member-forward self-loop on the allocated port | 已修 / Fixed |
| 2 | 套餐模板在用人数包含过期 / 停用实例 / package `user_count` counted inactive instances | 已修 / Fixed |
| 3 | 批量续期到期未对齐 UTC+8 日末 / batch renewal did not align to end of business day | 已修 / Fixed |
| 4 | 备份安全提示与会话 TTL 缩短 / backup security copy and shortened session TTL | 已修 / Fixed |
| 5 | sing-box 默认导出片段 / sing-box default export selected the legacy fragment | 已修 / Fixed |
| 6 | 兑换码作废 / redeem-code revocation | 已修 / Fixed |
| 7 | 管理端订单备注与完整订单号 / admin order note and full order id | 已修 / Fixed |

## 1. 成员转发自连 / Member-forward self-loop

- 管理员与成员转发共用 `ensure_forward_not_self_loop`：服务器 `address` /
  `internal_address` / 上报网卡 IP / `address` 域名解析 IP / 回环 / IPv4-mapped
  写法，目标与**自动分配后**的监听端口相同 → 400 `forward.self_loop`（`params.port`）。
- `me_create` 在分配端口后检查；`me_update` 对历史自连行（尤其重新启用）也复查。
  同机不同端口、其它主机同端口仍是合法目标。回环字面量仍先被 SSRF 规则以
  `forward.target_host_forbidden` 拒绝（既有更严格语义）。
- Tests: `routes::forwards::tests::member_forward_rejects_self_loop_with_the_allocated_port`
  （address / internal_address / NIC / IPv4-mapped / 解析域名 / 自动分配端口；
  不同端口与不同主机仍 200；历史自连行更新 400）。
  `ensure_not_self_loop_with_locals` 既有领域单测保留。

## 2. 套餐模板「在用人数」与删除保护 / Package active-instance count

- `user_count` / `count_references` / `packages::delete` 统一按 `package_status_at`
  的 `active` 口径：原始状态 active、未过期、额度过用尽前。过期 / 停用 / 用尽的
  历史实例不再算在用、也不再阻止删除。
- 删除模板时在同一事务清理不再引用的历史 `user_packages`（旧外键无 CASCADE），
  订单的套餐名 / 条款快照保留；仍有 active 实例返回 `package.in_use`。
- UI 列名 / 徽标 / 删除确认文案改为「在用实例 / Active instances」，中英同步。
- Tests: `routes::packages::tests::package_user_count_and_delete_only_consider_active_instances`
  （active=2；禁用 / 过期 / 用尽不计；过期后 user_count=0 且可删除、实例被清理）；
  `package_user_count_tracks_references` 保留。

## 3. 批量续期对齐日末 / Batch renewal end-of-day

- `repo::user_packages::batch_renew_expired` 改用既有的
  `time::end_of_business_day_after(now, days)`（UTC+8 23:59:59），不再用
  `now + days×86400`；重复调用仍幂等（条件 `expires_at <= now`）。
- Tests: `routes::users::tests::batch_renew_only_extends_expired_active_from_now_and_records_audit`
  与 `concurrent_batch_renew_extends_each_instance_only_once` 改为断言业务日末；
  新增 `batch_renew_uses_the_shared_end_of_business_day_calculator`（固定 now）。

## 4. 备份安全提示、超时与会话 TTL / Backup copy, timeout and session TTL

- 设置页备份卡常驻警告：加密备份绑定本机 `data/secret.key`，只能用同一
  `secret.key` 恢复；主机丢失需同时备份密钥（中英）。
- 恢复确认框列出：密码、API Token、登录会话全部回到备份时状态（中英）；
  不再只提示设置差异。
- `POST /api/v1/backup/remote/run` 是同步接口（单次 WebDAV 300s × 3 + 退避
  ≈ 906s）；前端改用 `BACKUP_REMOTE_RUN_TIMEOUT_MS = 16 * 60_000` 专用超时，
  不再使用普通写请求的 45s。
- `sessions.authenticate_with_ttl` 在鉴权时复核 `created_at + 当前 TTL > now`：
  `session_ttl_hours` 调短后已签发会话在下一次请求立即 401；调长不会延长旧会话。
- Tests: `web/src/components/round16LowPriority.test.mjs`（文案 / 超时契约 /
  会话 TTL 接线 / 后端常量）；`settings::tests::shortening_session_ttl_invalidates_already_issued_sessions_on_next_check`。

## 5. sing-box 默认入口 / sing-box default export

- 用户订阅页「sing-box」客户端快捷项改为 `singbox-full`（完整配置）；旧
  `singbox` 片段仍保留在格式下拉（既有导出格式不变），标签和选择提示标明
  「仅兼容旧版」并说明 sing-box 1.13+ 拒绝 `block` 出站。
- `subscriptions.formatDescriptions.singbox` / `singboxFull` 中英补说明。
- Tests: `subscriptionClients.test.mjs`（sing-box → singbox-full）、
  `subscriptionFormats.test.mjs`（片段描述保留）、`round16LowPriority.test.mjs`
  （两处 UI 提示与 i18n）。

## 6. 兑换码作废 / Redeem-code revocation

- 迁移 `0100_redeem_code_revoked_at.sql` 追加 `redeem_codes.revoked_at`。
- `POST /api/v1/redeem-codes/{code}/revoke`：只作废未使用码，重复调用幂等；
  已使用 400 `redeem_code.used`，不存在 404 `redeem_code.not_found`。
- `unused=true` 排除作废码；兑换时作废码与缺失 / 已用统一 `store.redeem_invalid`。
- 套餐模板删除前检查仍可兑换的未用码（未用、未作废、未过期）：有则 400
  `package.open_redeem_codes`（带 count），先作废或等过期；过期码与已用 / 已作废不阻止。
- UI `RedeemCodesDialog` 每个未用码增「作废」按钮 + 确认框 + 成功 toast，
  列表自动刷新；中英 i18n 同步。
- Tests: `routes::store::tests::redeem_codes_can_be_revoked_and_block_template_deletion`
  （作废 / 幂等 / 已用 / 列表 / 兑换 / 删除保护 / 过期码放行）、
  `round16LowPriority.test.mjs`（API / hook / UI / 迁移 / i18n）。

## 7. 管理端订单备注与完整订单号 / Admin order note and full id

- 管理端订单表新增「订单号」（完整 id + 复制按钮）与「备注」列，移动卡片同步；
  `orderUsername` 查不到用户时返回完整 `user_id`，不再只显示前 8 位
  （用户超过 200 人一页时避免撞车）。
- 中英 `orders.columns.id` / `orders.columns.note` 新增。
- Tests: `round16LowPriority.test.mjs`；`web/src/lib/store.test.mjs` 更新 fallback 断言。

## 仍存边界 / Remaining

- 成员转发仍先执行更严格的 SSRF 检查，回环字面量会返回
  `forward.target_host_forbidden` 而非 `forward.self_loop`。
- 删除套餐模板会清理其过期 / 停用 / 用尽的历史实例行；历史订单快照保留，
  但实例级用量细节不再保留。需要长期保留实例历史时应在删除前归档。
- 会话 TTL 变更在当前设置缓存刷新后生效（生产缓存 5 秒）；不会主动写回或
  延长既有 `expires_at`。
- 「立即备份」超时按后端 3 次上传尝试 + 退避的 15 分钟上限给到 16 分钟；
  远端目录列举 / 清理极端慢时仍可能触及该上限。
