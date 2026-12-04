# 用户通知 Bot：管理端设置 + 用户端「通知」卡验收截图

**中文**：管理端在设置 →「通知」里新增独立的「用户通知 Bot」区块（与管理员
告警 Bot 分开）：Token 密码输入且不回显，只显示已配置 / 未配置；用户名可空
（空 = 自动获取）；启用开关随现有通知表单保存，错误显示后端 code。用户端
`/me` 概览在「账户动态」之后新增「通知」卡：未绑定时通过按钮生成 10 分钟
单次绑定码并展示深链 / 复制；已绑定显示 `@username`（缺失时 chat 打码）、
状态点、解绑二次确认与四个通知开关，切换失败会回滚。

- `settings-user-bot-*.png`：管理端区块（1440 / 390、亮 / 暗，含英文与未配置态）；
- `settings-user-bot-error-*.png`：保存失败时展示后端 code；
- `me-telegram-unbound-*.png`：未绑定；
- `me-telegram-bind-dialog-*.png`：绑定码弹窗（码、深链、复制、10 分钟提示）；
- `me-telegram-bound-*.png` / `me-telegram-switches-*.png`：已绑定与四个开关；
- `me-telegram-unbind-confirm-*.png`：解绑二次确认；
- `me-telegram-unavailable-*.png`：503「通知暂未开放」；
- `me-telegram-pref-rollback-*.png`：开关失败回滚。

`report.json` 断言：Token 不回显 / 留空不提交、用户名去 @、启用开关提交；
深链指向 `t.me/<bot>?start=<code>` 且新窗口打开、复制得到原始 code、
「我已连接」刷新后进入已绑定；四个开关各发一次 PATCH、失败回滚并提示；
503 不打开弹窗；1440 / 390 无横向溢出、无未预期 console 错误。

**English**: The admin settings "Notifications" tab gains a separate "Member bot"
section (distinct from the admin alert bot): the token is a password field and is
never echoed (only configured / not configured), the username may be empty
(auto-fetched), and the enable switch saves with the existing notifications form
with backend codes shown on error. `/me` gains a "Notifications" card after
"Account activity": unbound shows a connect action that creates a single-use
10-minute bind code with a deep link and copy; bound shows `@username` (masked
chat when missing), a status dot, unbind confirmation and four notification
switches whose failures roll back.

Checks in `report.json`: token never echoed and blank is omitted; username
normalized without @; enable submitted; deep link points at
`t.me/<bot>?start=<code>` and opens a new window; copying yields the raw code;
"I've connected" refreshes into the bound state; each switch sends one PATCH and
failures roll back with a toast; 503 opens no dialog; no horizontal overflow and
no unexpected console errors at 1440 / 390.

Generated: 2026-12-04T21:01:44.621Z
Checks: 341/341 passed
