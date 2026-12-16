# 本轮剩余界面 / 运维项验收

运行 / Run:

```bash
PIERWAVE_ADMIN_PASSWORD=devpass PIERWAVE_ADDR=127.0.0.1:8798 \
PIERWAVE_DB='sqlite:///tmp/pw-residual-ui.db?mode=rwc' \
./target/debug/pierwave-master

BASE=http://127.0.0.1:8798 node web/screenshots/residual-ui/shots.mjs
```

脚本会用 `admin / devpass` 登录；如果缺少夹具，会通过真实 API 建一台
`Residual UI 验证` 服务器、REALITY / TLS / SS 节点与一张自签证书（openssl 不可用时跳过
证书夹具）。建议用 `data/preview.db` 的临时副本以保留订单、审计、模板等样例数据。
脚本只会打开取消确认框，不会真的取消订单。所有断言与几何数据见
[report.json](./report.json)。

The script logs in as `admin / devpass` and, when missing, creates a
`Residual UI 验证` server, REALITY / TLS / SS nodes and a self-signed certificate
through the real API (skipped if openssl is unavailable). Use a temporary copy of
`data/preview.db` for sample orders, audit rows and templates. It opens the order
cancel confirmation but never submits it. Assertions and geometry are in
[report.json](./report.json).

## 1. 服务器名称 / 地址

- 编辑弹窗新增名称、地址输入（必填、名称 ≤64 字符），行内错误由后端错误码映射。
- `server-edit-1024-light.png`、`server-edit-validation-1024-light.png`、
  `server-edit-unsaved-1024-light.png`。
- 源码级回归：`web/src/components/serverEditIdentity.test.mjs`；后端 PATCH 往返与
  空地址 / 超长名称拒绝见 `crates/master/src/routes/servers.rs` 的
  `patch_updates_and_delete_cascades_nodes`。

The edit dialog now edits name/address (required, name ≤64 characters) and maps
backend error codes to inline errors. Covered by the three screenshots above,
`serverEditIdentity.test.mjs`, and the PATCH round-trip test in
`crates/master/src/routes/servers.rs`.

## 2 & 3. 证书新窗口 + SNI

- 节点表单「去证书页上传」改成 `target="_blank"` 的新窗口链接，当前表单（正在编辑的
  节点）保持挂载；窗口重新获得焦点时刷新证书列表。
- 节点表单在 TLS / REALITY 下显示 SNI 输入：写回 `tlsSettings.serverName` 或
  `realitySettings.serverNames[0]`，JSON 预览随输入更新；订阅渲染读取同一字段。
- 截图：`node-form-sni-reality-1024-light.png`、`node-form-sni-tls-1024-light.png`、
  `certificate-new-window-original-form-1024-light.png`（新窗口打开后原表单仍在）。
- 测试：`web/src/lib/protocols.test.mjs`（SNI 校验、TLS / REALITY 往返、
  `serverNames[0]` 保留其余项）；`web/src/components/unsavedChanges.test.mjs`
  （新窗口链接与 focus 刷新）。

The certificate link now opens in a new window so the node form (and its draft)
stays mounted; the certificate list refreshes when the window regains focus. TLS
and REALITY node forms have an SNI field that writes `tlsSettings.serverName` /
`realitySettings.serverNames[0]` and updates the JSON preview; subscriptions read
the same field. See the two SNI screenshots and `protocols.test.mjs`.

## 4. 管理员取消 pending 订单

- 新接口 `POST /api/v1/orders/{id}/cancel` 复用会员取消的状态机与 `order.cancel`
  审计（detail 带 `"by":"admin"`）；重复取消幂等，`paid/fulfilled` 返回 409。
- 订单页 pending 行同时提供「标记已支付 / 取消订单」，确认框说明不可恢复。
- 截图：`orders-cancel-1024-light.png`、`orders-cancel-confirm-1024-light.png`。
- 测试：`crates/master/src/routes/store.rs` 的
  `admin_can_cancel_a_pending_order_with_member_semantics_and_audit`；
  `web/src/components/adminOrderCancel.test.mjs`；文档见 `docs/STORE.md` §2.3。

The new admin cancel endpoint shares the member state machine and `order.cancel`
audit action; the orders page exposes the pending cancel button and confirmation.
Backend test, frontend contract test and `docs/STORE.md` §2.3 cover it.

## 5. `--admin-password` 长度校验

- master 启动、HTTP 创建管理员与 install 参数统一要求 ≥8 个**字符**（中文字符按字符计）。
- 全新安装短密码在下载 / 落盘前拒绝；已有数据 / 已有 env 时忽略该参数、不保留无效值，
  env 写入合法随机占位且不打印。已有 env 的有效密码不会被覆盖。
- 测试：`make test-install`（新增全新 7 字符 / 7 个中文字符、已有 env、已有数据重装
  三组用例）、`crates/domain/src/password.rs` 字符计数测试、HTTP 建用户既有测试。

Startup, HTTP admin creation and the installer all require ≥8 characters. Fresh
installs reject a short password before touching files; reinstalls ignore/do not
persist an invalid value. Covered by `make test-install` plus the character-count
unit test.

## 6. 审计 7 个动作中文案

`order.cancel`、`order.mark_paid`、`order.fulfill`、`package.store_update`、
`redeem_code.create`、`settings.public_status_servers`、
`settings.reset_subscription_secret` 均已加入 `AUDIT_ACTION_KEYS` 与中英词典，并归入
“账号 / 系统”分类（`web/src/lib/auditCategories.ts` 增加 `order.`、`redeem_code.`
前缀）。测试见 `web/src/lib/audit.test.mjs`（双语标签断言 + 分类归属断言）。

All seven actions now have Chinese and English labels, are in
`AUDIT_ACTION_KEYS`, and belong to a visible audit category. Covered by
`web/src/lib/audit.test.mjs`.

## 7. 未保存改动保护 / 一次性 token

- 共享 `useUnsavedChangesGuard` + `UnsavedChangesAlert`：所有资源表单对话框有改动时
  关闭（X / Esc / 遮罩 / 取消）先确认；同时注册 `beforeunload` 保护刷新 / 关闭页签。
- 新建服务器关闭确认后清空草稿；创建成功后的 token 弹窗关闭时，若 token / 安装命令
  还没复制，会弹出「关闭后无法再次查看」确认；点「我已保存」是显式确认。
- 截图：`server-create-unsaved-1024-light.png`、`token-close-confirm-1024-light.png`、
  `server-edit-unsaved-1024-light.png`。测试：`web/src/components/unsavedChanges.test.mjs`。

`useUnsavedChangesGuard` + `UnsavedChangesAlert` confirm before closing a dirty
resource form (X / Esc / overlay / cancel) and register `beforeunload`. Abandoning a
new-server draft clears it. Closing the one-time token dialog before copying requires
confirming that the token cannot be viewed again. See the screenshots and
`unsavedChanges.test.mjs`.

## 8. 1024 表格不横向滚动

1024 下 8 张表（服务器 / 节点 / 用户 / 套餐 / 订单 / 审计 / 规则模板 / 证书）的表
容器 `scrollWidth <= clientWidth`，都为 **736 / 736**；1440 都为 **1152 / 1152**；
390 无页面横向溢出（服务器 / 节点 / 用户 / 套餐 / 订单 / 审计使用移动卡片）。
做法：移除基础最小宽度，改为 `xl:` 起恢复；1024 隐藏次要列（服务器心跳、节点
端口 / 流量 / 更新时间、用户角色 / 订阅 / 创建时间、套餐周期 / 方向 / 倍率 /
在用人数、订单时间、审计摘要）。
截图：`tables-1024-*.png`、`tables-1440-*.png`、`tables-390-*.png`（各 8 张）。

At 1024 every table container measures 736/736 (no inner horizontal scroll); 1440
is 1152/1152; 390 has no page-level overflow (six list pages use mobile cards).
Minor columns are hidden below `xl` and all return at 1440. See the 24 table
screenshots and `report.json`.

## 9. 390 节点开关 / SS 布局

- 390 移动卡片把启用开关放进「启用」字段行（不再占卡头 badge 宽度）；实测每个开关
  仍是 **24×14**，没有被拉成长条；SS 节点标题宽度 **196px**（改前 132px）。
- 桌面节点名称行把 SS 方法 / 限速徽标移到独立 `node-meta-row`，SS 名称不再被挤到
  几像素；1440 SS 名称列实测 154px（改前 0px）。
- 截图：`nodes-390-light.png`、`nodes-390-ss-light.png`、`nodes-1440-light.png`。
- 旧截图脚本 `web/screenshots/nodes-responsive/shots.mjs` 已更新：原来断言 1024
  必须出现滚动提示，现在改为断言 1024 表格不溢出、不显示提示，并加入 SS 长名称 /
  开关宽度断言。

On 390 the enable switch lives in its own "Enabled" field row and stays 24×14; the
SS card title is 196px (was 132px). On desktop the SS method / speed-limit badges
move to a separate `node-meta-row`, so the name keeps a readable width (1440 SS
name 154px, was 0). The old `nodes-responsive` script assertion that required a
1024 scroll hint is replaced with a no-overflow assertion plus switch/SS checks.

## 10. 旧截图脚本断言

`web/screenshots/nodes-responsive/shots.mjs` 的 1024 区块不再要求滚动提示，改为
断言节点表 `scrollWidth <= clientWidth` 且无提示；同时加入 `switchWidths` 断言
（24–40px）与 SS 长名称夹具。其余旧脚本（如 `server-columns`）的 1024 断言仍
兼容（地址列 ≥160、无页面溢出）。
