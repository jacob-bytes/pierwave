# 用户端壳层 / 概览验收

**中文**：`/me` 壳层与概览卡验收截图。

- `overview-{1440,390}-{dark,light}.png`：整页首屏（默认折叠）；
- `expanded-overview-1440-dark.png` / `admin-overview-1440-dark.png`：
  手动展开与管理员访问 `/me` 的对照；
- `sidebar-1440-{dark,light}-collapsed.png` / `sidebar-1440-dark-expanded.png`：
  侧栏折叠 / 展开；
- `sidebar-1440-dark-admin.png`：管理员访问 `/me` 时侧栏保持展开；
- `header-{1440,390}-{dark,light}.png`：页头（头像 + 用户名 + 状态）；
- `plan-card-{1440,390}-{dark,light}.png`：套餐卡（到期大字 + 三格 + 7 天柱）；
- `traffic-card-{1440,390}-{dark,light}.png`：流量卡（单处「近 7 天 X」）；
- `mini-bars-*.png` / `tabs-before|after-1440-dark.png`：迷你柱与下划线滑动特写；
- `empty-plan-card-1440-dark.png` / `empty-mini-bars-1440-dark.png`：无采样空态；
- `drawer-390-dark.png`：移动端抽屉仍是展开态。

断言（`report.json`）：非管理员 `/me` 默认侧栏 56px、管理员保持 240px；
手动展开 / 折叠写入 `pierwave.sidebar` 且刷新后保持；390 桌面侧栏隐藏、
抽屉仍按视口 75% 展开（390 下 292.5px）；内容区 ≤1200px 且水平居中；页面唯一 h1 为 sr-only 的当前
标签名；页面级刷新按钮移除（顶栏保留 1 个）；无重复「这里只显示你自己的数据」；
套餐卡三格有 2 条 1px 竖分隔线，7 天日均后有 7 根迷你柱（无采样时全为
空态柱 + —）；流量卡只出现一处「近 7 天」，总量 22px `tabular-nums`，
UTC+8 口径在 title tooltip；标签下划线高 2px、切换后与当前标签同宽同偏移；
所有场景无横向溢出、无 console 错误。

**English**: Acceptance screenshots for the `/me` shell and overview.

- `overview-{1440,390}-{dark,light}.png`: first viewport (default collapsed);
- `expanded-overview-1440-dark.png` / `admin-overview-1440-dark.png`:
  manual-expanded and admin-on-`/me` controls;
- `sidebar-1440-{dark,light}-collapsed.png` / `sidebar-1440-dark-expanded.png`:
  collapsed / expanded sidebar;
- `sidebar-1440-dark-admin.png`: sidebar stays expanded for an admin on `/me`;
- `header-{1440,390}-{dark,light}.png`: header (avatar + username + status);
- `plan-card-{1440,390}-{dark,light}.png`: package card (large days + three cells + 7 bars);
- `traffic-card-{1440,390}-{dark,light}.png`: traffic card (one "Last 7 days X");
- `mini-bars-*.png` / `tabs-before|after-1440-dark.png`: close-ups;
- `empty-plan-card-1440-dark.png` / `empty-mini-bars-1440-dark.png`: no-sample state;
- `drawer-390-dark.png`: the mobile drawer still renders expanded.

Checks in `report.json`: non-admins default to a 56px sidebar on `/me` while
admins keep 240px; manual expand / collapse persists in `pierwave.sidebar`
across reloads; the desktop sidebar is hidden at 390 and the drawer still opens
at 75% of the viewport (292.5px at 390);
content is ≤1200px and horizontally centred; the only h1 is an `sr-only`
current-tab name; the page-level refresh button is gone (the top bar keeps one);
the repeated "only your own data" line is gone; the package card has three cells
with two 1px vertical dividers and seven mini bars after the 7-day average (all
empty-state bars plus "—" without samples); the traffic card shows one
"Last 7 days" total at 22px `tabular-nums` with the UTC+8 note in a title
tooltip; the tab underline is 2px and matches the active tab after switching;
no scenario overflows horizontally or logs a console error.

Generated: 2026-11-30T14:24:04.247Z
Checks: 121/121 passed
