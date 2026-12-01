# 登录设备管理：当前设备保护 / 危险操作确认 / 状态反馈

**中文**：`/me` 概览页「登录设备」卡的验收截图与运行时断言。

- 生成方式：`cd web && npm run build && node screenshots/login-devices/shots.mjs`
  （脚本直接服务 `web/dist`，用 Playwright mock `/api/v1/**`，不需要主控或数据库）
- 覆盖：1440 / 390 × 亮 / 暗 × 列表、单个退出确认、退出其他确认、只有当前设备、失败态；
  另附成功刷新与「退出其他设备」后的空态。
- `report.json`：338 条断言全部通过（含 390 无横向溢出、焦点锁、数量文案、IP 回退）。

截图 / Screenshots：

- `list-{1440,390}-{dark,light}.png`：4 台设备（当前设备 + 3 台其他设备），
  第三台 IP 缺失，显示 `—`；
- `single-confirm-{1440,390}-{dark,light}.png`：单个退出确认，写明
  「该设备的登录会立即失效」；
- `others-confirm-{1440,390}-{dark,light}.png`：退出其他确认，写明
  「除当前设备外的 3 个会话会被退出」；
- `only-current-{1440,390}-{dark,light}.png`：只有当前设备时按钮禁用，
  列表下方显示「只有当前设备在登录」；
- `failure-{1440,390}-{dark,light}.png`：DELETE 返回 500，toast 显示
  「退出失败：数据库写入失败」，列表不被清空；
- `success-{1440,390}-{dark,light}.png`：单个退出成功后的 toast 与刷新后的列表；
- `success-only-current-{1440,390}-{dark,light}.png`：退出其他设备成功，
  只剩当前设备并出现说明；
- `list-en-{1440,390}-{dark,light}.png` / `others-confirm-en-390-light.png` /
  `only-current-en-390-light.png`：英文文案同样不换行溢出。

**English**: Acceptance screenshots and runtime checks for the “Sign-in devices”
card on `/me`.

- Generate with `cd web && npm run build && node screenshots/login-devices/shots.mjs`.
  The script serves `web/dist` and mocks `/api/v1/**` with Playwright; no master or
  database is required.
- Covers 1440 / 390 × light / dark for the list, the single-session confirmation,
  the exit-others confirmation, the only-current-device state, and the failure
  state. Success-refresh, post-exit empty states, and English layouts are included
  as well.
- `report.json` contains 338 passing checks: no horizontal overflow at 390, focus
  trapped in the dialog, the session count in the exit-others copy, and the `—`
  fallback for a missing IP.

Checks / 断言：

1. 当前设备行有「当前设备」徽章，且没有退出按钮；
   the current row is badged **This device** and has no sign-out button.
2. 只有当前会话时「退出其他设备」禁用，按钮 `title` 与列表下方说明都是
   「只有当前设备在登录」；the exit-others button is disabled and explains why.
3. 两个危险操作都要先确认：单个退出写明「该设备的登录会立即失效」，
   退出其他写明「除当前设备外的 3 个会话会被退出」；
   both destructive actions require confirmation that states the consequence.
4. 撤销中确认按钮禁用并显示「退出中…」+ spinner；成功后 toast 并重新拉取
   `/api/v1/sessions`；失败时 toast 显示后端错误，不吞掉；
   pending state disables the action, success refreshes the list, failure is shown.
5. 设备名（浏览器 · 系统）、登录时间、最后活跃、IP 同屏可见；IP 缺失为 `—`
   （`title` 为「IP 未知」）；device, sign-in time, last active, and IP are all
   visible; a missing IP falls back to `—`.
6. 390 下每行允许换行、文本截断，页面与行内均无横向滚动；键盘 Tab/Enter
   可打开确认框，焦点锁在框内，Esc 关闭；
   no horizontal overflow at 390, and the dialog is fully keyboard operable.

新增 i18n 键 / New i18n keys（`zh-CN.ts` + `en.ts`）：

- `sessions.kickAria`
- `sessions.kicking`
- `sessions.kickOthersDesc`（带 `{n}`）
- `sessions.kickOthersDescOne`
- `sessions.onlyCurrent`

修改的既有键 / Updated existing keys：

- `sessions.kickDesc`（现在明确「立即失效 / ends immediately」）
- `sessions.empty` / `sessions.emptyDesc`（零会话时的真实空态）
