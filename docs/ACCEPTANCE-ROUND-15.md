# 第十五轮验收修复（第 1 批）：P2 / P3 收口 / Round 15 acceptance fixes (batch 1)

> 本轮只改 `crates/domain`、`crates/master`、`web/src` 与文档；不改
> protocol / agent / scripts，不提交、不发版。没有新增迁移。
>
> This round only changes `crates/domain`, `crates/master`, `web/src` and docs;
> it does not touch protocol / agent / scripts and does not commit or release.
> No new migration is needed.

| # | 项 / Item | 状态 / Status |
|---|---|---|
| 1 | 界面删除服务器 / delete server from the UI | 已修 / Fixed |
| 2 | 改服务器内网地址等字段后重新下发 / republish after desired-affecting server PATCH | 已修 / Fixed |
| 3 | 端口范围收紧后旧节点编辑 / tighten port policy without breaking old-node edits | 已修 / Fixed |
| 4 | 已支付订单无法取消 / admin can cancel paid orders | 已修 / Fixed |
| 5 | 默认规则模板可取消默认 / cannot unset the last default rule template | 已修 / Fixed |
| 6 | 超长密码能设置不能登录 / unify the 256-byte password limit | 已修 / Fixed |
| 7 | 备份上传上限前后端不一致 / backup upload limit from `/backup/info` | 已修 / Fixed |
| 8 | 匿名 health 返回版本号 / anonymous health no longer exposes version | 已修 / Fixed |
| 9 | P3 文案三条 / three P3 copy fixes | 已修 / Fixed |
| 10 | 复核 P2 #5 两张卡门户误报超额 / stacked-card portal false over-quota | 已覆盖，补回归 / Covered, regression added |

## 1. 删除服务器 / Delete server

**根因 / Root cause.** 后端已有 `DELETE /api/v1/servers/:id` 与链 / 模板 /
停用快照的 409 引用保护，但服务器行菜单没有删除入口（桌面与移动共用
`renderServerActions`）。

**改动 / Fix.** 新增 `api.deleteServer` 与 `useDeleteServer`（成功后移出
缓存并失效列表）；新增 `DeleteServerDialog`（服务器名 + 破坏性后果确认），
删除成功后关闭、toast、并由 `Servers` 清理该行的批量选择。菜单项使用
`variant="destructive"`，桌面与移动卡片共享同一入口。409 等失败在对话框内
显示 `errorText` 后端明确原因并 toast，不关闭、不报成功。

**测试 / Tests.** `web/src/components/round15Acceptance.test.mjs` 覆盖 API /
hook / 菜单 / 移动可达 / 对话框 / 失败不报成功 / 中英 KEY 与
`server.in_use_by_chain*` 词典；后端原有 409 集成测试保留。

**仍存 / Remaining.** 无；服务器仍被链 / 模板 / 快照引用时按后端契约拒绝删除。

## 2. 影响 desired 的服务器 PATCH / Desired-affecting server PATCH

**根因 / Root cause.** `servers::update` 只写库，没有触发 `write_apply`；
`internal_address`（链目标）、`address`（链目标）、`nic_name`（监听地址）与
`allow_agent_upgrade`（Agent 升级计划）变化后 `config_version` 不变，Agent
永远收不到新配置。

**改动 / Fix.** 在 PATCH 成功后比较前后值，只有这四个字段真正变化时调用
既有 `desired::write_apply_lenient`（带 `mark_server_dirty` + 写队列），响应
附加 `applied` / `apply_pending` / `config_version` / `apply_error` 等既有
字段。名称、分组、国家、`public_visible`、端口策略、计费字段、
`xray_mode` 不触发；同一值重复 PATCH 也不触发。

**测试 / Tests.** `routes::servers::tests::desired_field_server_patch_republishes_but_ui_fields_do_not`：
旧 → 新 `internal_address` 响应与库里的 `config_version` +1，相同值不重复
bump；`address` / `allow_agent_upgrade` / 有效 `nic_name` 各 +1；名称 / 分组 /
国家 / `public_visible` 不变且响应不带 `config_version`。

**仍存 / Remaining.** 渲染本身失败（例如网卡上报后仍无地址）时沿用既有
`write_apply` 语义 200 + `applied=false` / `apply_error`，不会凭空 bump；
由既有失败重试与对账兜底。

## 3. 端口范围收紧后的节点编辑 / Node edits after a tightened port policy

**根因 / Root cause.** `PATCH /api/v1/nodes/:id` 只要请求里带 `port` 就校验
服务器允许集合，哪怕端口没变。

**改动 / Fix.** 只有 `req.port != existing.port`（端口实际变化）才做
`PortPolicy::ensure_allowed`；新建路径与 `enabled` 启停不带 port 的行为不变。

**测试 / Tests.** `routes::nodes::tests::tightened_port_policy_only_rejects_an_actual_port_change`：
范围收紧后带旧端口改名 / 停用 / 改其它字段均 200；改到新范围外与新建范围外
仍 400 `node.port_not_allowed`。

**仍存 / Remaining.** 无。

## 4. 管理员取消已支付（未 fulfilled）订单 / Admin cancels paid orders

**根因 / Root cause.** 管理端与用户端共用 `cancel_order` 状态机，只允许
`pending`，paid 永远 409。paid 尚未创建套餐实例，没有库存 / 配额 / 兑换 / 流水
副作用。

**改动 / Fix.** `repo::store::cancel_order`（仅管理端）接受
`pending | paid → cancelled`，保留 `paid_at`，不自动退款、不改任何实例 /
订阅 / 兑换码；`cancel_order_by_user` 仍只允许 `pending`。管理端审计的
`from` 取取消前真实状态（paid 取消记 `from=paid`），fulfilled 仍 409
`order.status_conflict`（`required_status = "pending|paid"`）。管理端订单页
paid 行同时显示「开通套餐」与「取消订单」，文案补充已支付取消不自动退款。

**测试 / Tests.** `routes::store::tests::admin_can_cancel_a_pending_order_with_member_semantics_and_audit`
扩为：pending 取消、paid→cancelled（`paid_at` 保留）、重复取消幂等
200（不改 `cancelled_at`、不重复审计）、fulfilled 409；用户端
`paid_and_fulfilled_orders_cannot_be_cancelled` 保持用户侧 paid 409。

**仍存 / Remaining.** 重复取消保持既有幂等契约（200 + `already_cancelled=true`），
不是 409；冲突态是 fulfilled。取消 paid 不做退款或流水回滚（本轮明确不凭空
退款）。

## 5. 默认规则模板不能被取消到全站无默认 / Keep one default rule template

**根因 / Root cause.** `repo::rule_templates::update` 允许
`is_default:false` 把最后一个 1 清成 0。

**改动 / Fix.** 在事务里检查其余默认数量，若目标当前是唯一默认则返回
domain error `rule_template.default_required`（400，双语），
`map_name_conflict` 优先映射 DomainError；中英 `errors` 词典补齐。创建 /
切换到新默认照旧清掉旧默认。

**测试 / Tests.** `routes::rule_templates::tests::updating_cannot_unset_the_last_default_template`：
取消唯一默认 400 且仍有一个默认；创建 / 切换新默认正常；切换后取消也 400。
订阅渲染遇到历史无默认真实数据仍回落到内置规则（test 用直接改库模拟）。

**仍存 / Remaining.** 无。

## 6. 密码 256 UTF-8 字节上限统一 / Uniform 256-byte password limit

**根因 / Root cause.** 登录入口按 256 字节拒绝，但创建 / 管理员改密 /
自助改密只校验最小 8 字符，能写入 303 字节密码后被登录 400 锁死。

**改动 / Fix.** `password::MAX_BYTES = 256` 与 `validate_max_bytes`（code
`auth.password_too_long`，`{max_bytes}`）；登录复用该 helper；用户创建 /
管理员改密（`validate_password`）、自助改密（`me::change_password`）与
bootstrap 校验上限；repo 的 `users::create` / `users::set_password` 再做
领域层兜底，覆盖任何 set_password 入口。UTF-8 按字节计数。

**测试 / Tests.** `password::tests::maximum_length_counts_utf8_bytes` 与
`routes::users::tests::password_max_bytes_is_enforced_for_every_write_entrypoint`：
303 字节创建 / 管理员改密 / 自助改密均 400；256 字节可创建并登录；85 个汉字
255 字节可设置并登录、86 个 258 字节拒绝；拒绝后旧密码仍可登录。

**仍存 / Remaining.** 无。

## 7. 备份上传上限读取 `/backup/info` / Backup upload limit from info

**根因 / Root cause.** 前端 `validateBackupFile` 写死 512 MB，后端 info /
restore 共用 `max_backup_bytes`（默认 2 GiB）。

**改动 / Fix.** `validateBackupFile(file, maxBytes)` 支持传入上限；
`BackupCard` 用 `backupExportLimitBytes(info.data)`，把同一个
`uploadLimitBytes` 传给 `RestoreForm`：选择文件、提交前二次预检、chooseHint、
413 兜底文案全部使用它。旧后端未返回 `max_bytes` 时保留 512 MB 兼容回退。

**测试 / Tests.** `web/src/lib/backup.test.mjs` 覆盖 2 GiB 边界与自定义上限；
`web/src/components/settingsWebhookBackup.test.mjs` 的源码契约检查 info 上限
传入两处校验与提示。

**仍存 / Remaining.** 无。

## 8. 匿名 health 不再返回版本 / Anonymous health drops version

**根因 / Root cause.** 公开 `GET /api/v1/health` 返回 `version`；该路径不要求
认证，可被用于版本指纹。

**改动 / Fix.** `health` 只返回 `status` 与 `panel_name`；新增认证
`GET /api/v1/version`（任何已登录会话 / API 身份），返回 `{version}`。
侧边栏改用 `useServerVersion`，不再读 health 的 version；`api.Health.version`
保留为旧后端可选字段。文档（API-TOKENS / RELEASE / PLAN）同步。

**测试 / Tests.** `app::tests::anonymous_health_hides_version_and_authenticated_version_returns_it`：
匿名与带会话的 health 都没有 version；匿名 `/api/v1/version` 401，管理员 /
普通用户 200 且返回 Cargo 版本。

**仍存 / Remaining.** `scripts/ci-aarch64-smoke.sh` 仍匿名断言
`/api/v1/health.version`；本轮按约束未改 scripts，需 owner / 主控将该发布自检
改用二进制 `--version` 或带认证的 `/api/v1/version`。安装器与 e2e 只检查
health HTTP 成功，不受影响。

## 9. P3 文案 / P3 copy

- 兑换码 placeholder 从 `A1B2-C3D4` 改为真实 24 位大写 base32（A–Z2–7，
  无连字符）示例 `K7M2Q4X6T3V5W7Y2Z4A6B3CD`（中英）。
- 批量停用 criteria 从「任一未过期套餐实例达到额度」改为「账户总额度用尽，或
  所有仍在有效期内且可用的套餐实例都已用尽（没有任何可用实例）才视为超额」；
  英文同步。
- 备份下载提示从 `.db.gz` 快照改为默认加密 `.db.gz.enc`（关闭加密后为
  `.db.gz`），中英同时改。

**测试 / Tests.** `web/src/components/round15Acceptance.test.mjs` 断言 placeholder
为 24 位合法字符集、批量停用新口径、两种语言下载提示 `.db.gz.enc`。

## 10. 复核 P2 #5 两张卡并存门户误报超额 / Stacked-card false over-quota

**复核 / Review.** 第十四轮 P1 #3 已把 `usage.status` 与授权口径统一，并把
`overQuota` 改为仅由后端 `usage.status === "exhausted"` 决定；旧前端
`used_bytes >= limit` 本地比较已移除。门户卡、套餐卡、门店条都读
`usage.quota_bytes`（旧后端回退 `package.traffic_limit`）。

**新增回归 / Regression added.**
`routes::me::tests::summary_two_active_cards_do_not_falsely_report_exhausted_against_newest_limit`：
旧卡 5000 用 4000 + 新卡 1000 用 200 → 聚合 4200/6000、剩余 1800、status
`active`、`user.quota_exceeded=false`、节点仍可用（虽然 4200 超过最新单卡
1000）。既有 `summary_usage_uses_active_instances_not_lifetime_history` 增加
`quota_exceeded=false` 断言；`meQuotaConsistency.test.mjs` 继续锁定前端只认
`usage.status`。

**仍存 / Remaining.** 无新增问题；旧后端的兼容回退仍在，但新后端走聚合口径。

## 验证 / Verification

- `make check`：通过 / passed
- `./scripts/e2e.sh`：通过 / passed
- `make test-install`：通过 / passed
