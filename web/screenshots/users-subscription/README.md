# 订阅并入用户 · 截图与验收 / Subscriptions folded into Users

本轮只改 `web/`：侧栏删除「订阅」，`/subscriptions` 重定向到 `/users`，订阅能力
进入用户页行操作抽屉；创建用户时可选择套餐。

This pass touches `web/` only: the sidebar drops Subscriptions, `/subscriptions`
redirects to `/users`, subscription actions move into a per-user drawer, and the
create-user form can bind an optional package.

## 复现 / Reproduce

```bash
make web-build
node web/scripts/shots-users-subscription.mjs
```

脚本自己起静态服务器并用 API mock 提供数据，不需要主控 / 数据库 / 登录态。
它输出 `report.json`（逐条断言 + 溢出读数）与 `report.md`。

The script serves the built SPA and mocks the API; no master, database, or login
is required. It writes `report.json` (per-check assertions + overflow metrics)
and `report.md`.

## 截图 / Screenshots

| 状态 / State | 文件 / Files |
|---|---|
| 用户页（有/无套餐）/ Users page | `users-{light,dark}-{1440,390}.png` |
| 订阅抽屉（有套餐）/ Drawer with package | `subscription-alice-{light,dark}-{1440,390}.png` |
| 订阅抽屉（无套餐）/ Drawer without package | `subscription-bob-{light,dark}-{1440,390}.png` |
| 创建用户含套餐选择 / Create + package | `create-user-package-{light,dark}-{1440,390}.png` |
| 套餐列表为空 / Empty package list | `create-user-no-packages-light-1440.png` |
| 绑定失败提示 / Bind failure | `create-user-bind-failed-light-1440.png` |
| 二维码 / QR dialog | `subscription-qr-light-1440.png` |

## 断言 / Checks

`report.json` 共 80 条，全部通过：

- 侧栏没有 `/subscriptions` 入口；旧书签重定向到 `/users`；
- 用户页同时出现「已开通」与「未绑定」；
- 有套餐抽屉：订阅地址、格式、复制（剪贴板 == 当前链接）、二维码、规则模板；
  选格式后链接带 `target=`，选规则模板后链接带 `rule=`；
- 无套餐抽屉：只有「未绑定套餐，暂无订阅」，没有链接 / 复制 / 二维码 / 格式 / 模板；
- 创建 + 绑定顺序：先 `POST /api/v1/users`，再 `POST /api/v1/users/:id/packages`，
  请求体是选中的 `package_id`；套餐列表为空时仍可不绑定创建；编辑用户不出现套餐选择；
- 绑定失败：只创建一次用户，弹窗明确「用户已创建，套餐未绑定」并给出后端原因与
  「管理套餐」重试入口；
- 1440 / 390、亮 / 暗：`documentScrollWidth`、主内容、抽屉右沿均不超出视口。
