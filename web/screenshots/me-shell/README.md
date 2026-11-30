# 用户端壳层 / 概览验收

**中文**：`/me` 壳层与概览卡验收截图。

- `overview-{1440,390}-{dark,light}.png`：整页首屏（默认折叠）；
- `expanded-overview-1440-dark.png` / `admin-overview-1440-dark.png`：
  手动展开与管理员访问 `/me` 的对照；
- `sidebar-1440-{dark,light}-collapsed.png` / `sidebar-1440-dark-expanded.png`：
  侧栏折叠 / 展开；
- `sidebar-1440-dark-admin.png`：管理员访问 `/me` 时侧栏保持展开；
- `top-{1440,390}-{dark,light}.png`（另含 `expanded-top-1440-dark.png` /
  `admin-top-1440-dark.png`）：顶部区域（面包屑 + 标签栏）；
- `plan-card-{1440,390}-{dark,light}.png`：套餐卡（到期大字 + 三格 + 7 天柱）；
- `traffic-card-{1440,390}-{dark,light}.png`：流量卡（右上角「近 7 天」总量 chip + 7 根柱）；
- `mini-bars-*.png` / `tabs-before|after-1440-dark.png`：迷你柱与下划线滑动特写；
- `empty-plan-card-1440-dark.png` / `empty-mini-bars-1440-dark.png`：无采样空态；
- `drawer-390-dark.png`：移动端抽屉仍是展开态。

断言（`report.json`）：非管理员 `/me` 默认侧栏 56px、管理员保持 240px；
手动展开 / 折叠写入 `pierwave.sidebar` 且刷新后保持；390 桌面侧栏隐藏、
抽屉仍按视口 75% 展开（390 下 292.5px）；内容区 ≤1200px 且水平居中；页面唯一 h1 为 sr-only 的当前
标签名（`概览` / `我的订阅`）；页面级刷新按钮移除（顶栏保留 1 个）；无重复「这里只显示你自己的数据」；
页面内不再有身份行（`me-profile-header`），顶栏面包屑仍在（窄屏折叠为当前页标题）；
套餐卡三格用 1px 分隔线（宽屏 2 条竖线、窄屏 1 竖 1 横），7 天日均后有 7 根迷你柱（无采样时全为
空态柱 + —）；流量卡总量只在右上角 chip 出现一次，chip 数值 13px `tabular-nums`，
UTC+8 口径在 chip title tooltip；标签下划线高 2px、切换后与当前标签同宽同偏移；
所有场景无横向溢出、无 console 错误。

**English**: Acceptance screenshots for the `/me` shell and overview.

- `overview-{1440,390}-{dark,light}.png`: first viewport (default collapsed);
- `expanded-overview-1440-dark.png` / `admin-overview-1440-dark.png`:
  manual-expanded and admin-on-`/me` controls;
- `sidebar-1440-{dark,light}-collapsed.png` / `sidebar-1440-dark-expanded.png`:
  collapsed / expanded sidebar;
- `sidebar-1440-dark-admin.png`: sidebar stays expanded for an admin on `/me`;
- `top-{1440,390}-{dark,light}.png` (plus `expanded-top-1440-dark.png` /
  `admin-top-1440-dark.png`): top area (breadcrumb + tab bar);
- `plan-card-{1440,390}-{dark,light}.png`: package card (large days + three cells + 7 bars);
- `traffic-card-{1440,390}-{dark,light}.png`: traffic card (top-right "Last 7 days" total chip + 7 bars);
- `mini-bars-*.png` / `tabs-before|after-1440-dark.png`: close-ups;
- `empty-plan-card-1440-dark.png` / `empty-mini-bars-1440-dark.png`: no-sample state;
- `drawer-390-dark.png`: the mobile drawer still renders expanded.

Checks in `report.json`: non-admins default to a 56px sidebar on `/me` while
admins keep 240px; manual expand / collapse persists in `pierwave.sidebar`
across reloads; the desktop sidebar is hidden at 390 and the drawer still opens
at 75% of the viewport (292.5px at 390);
content is ≤1200px and horizontally centred; the only h1 is an `sr-only`
current-tab name (Overview / Subscription); the identity row
(`me-profile-header`) is gone while the top-bar breadcrumb remains (collapsed
to the current page title on narrow screens); the page-level refresh button is
gone (the top bar keeps one);
the repeated "only your own data" line is gone; the package card has three cells
with 1px dividers (two vertical on wide screens, one vertical and one horizontal
on narrow ones) and seven mini bars after the 7-day average (all empty-state
bars plus "—" without samples); the traffic card shows its total once in the
top-right chip, at 13px `tabular-nums` with the UTC+8 note in the chip title
tooltip; the tab underline is 2px and matches the active tab after switching;
no scenario overflows horizontally or logs a console error.

Generated: 2026-11-30T16:17:55.540Z
Checks: 129/129 passed
