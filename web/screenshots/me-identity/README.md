# 用户端顶部身份行移除验收

**中文**：`/me` 四页顶部在 1440 / 390、亮暗下的截图与读数。

- `{overview,subscription,forwards,packages}-{1440,390}-{dark,light}.png`：
  整页首屏（顶部 + tabs + 首卡），共 16 张；
- 断言（`report.json`）：顶部不再有头像 / 用户名 / 状态徽章
  （`me-profile-header` 为 0）；页面内容不出现用户名 `kenji`；
  tabs 之上没有状态徽章；账号菜单仍带用户名；`PierWave › 我的` 面包屑仍在
  （1440 可见完整两级；390 沿用既有折叠，顶栏显示当前分区名）；
  每页唯一 h1 仍是 `sr-only` 的当前标签名；内容区顶部到 tabs 24px、
  tabs 到首卡 24px；概览套餐卡内仍显示「正常」；四页无横向溢出、无 console 错误。

**English**: Evidence for removing the duplicated identity row at the top of
the four `/me` pages, at 1440 / 390 in dark and light.

- `{overview,subscription,forwards,packages}-{1440,390}-{dark,light}.png`:
  16 first-viewport shots (top + tabs + first card);
- Checks in `report.json`: the avatar / username / status row is gone
  (`me-profile-header` count is 0); the username `kenji` no longer appears in
  page content; no status badge above the tabs; the account menu still carries
  the username; the `PierWave › 我的` breadcrumb remains (fully visible at
  1440; at 390 it keeps the existing collapse to the current section name); each page keeps one
  `sr-only` h1 with the current tab name; content-top to tabs is 24px and tabs
  to the first card is 24px; the overview plan card still shows "正常"; no page
  overflows horizontally and no console errors.

Generated: 2026-11-30T15:59:23.149Z
Checks: 180/180 passed
