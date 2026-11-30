# 概览套餐卡：按 demo 还原 / Overview plan card: restored to demo

把 `/me` 概览的套餐卡按 `/tmp/pw-accept/me-portal-demo.html` 的
`.plan / .ring / .stats / .foot / .spark` 重做：左侧 136px 剩余流量环，
右侧标题行、到期行、三格指标 + 每格脚注 + 迷你柱。管理端组件没有改动。

Rebuilds the `/me` overview plan card from the demo's
`.plan / .ring / .stats / .foot / .spark`: a 136px remaining-traffic ring on
the left; title row, expiry row, three stats with footnotes and a mini spark
bar on the right. Admin components are untouched.

## 运行 / Run

```bash
cd web
npm run build
node screenshots/me-plan-card/shots.mjs
```

脚本用 Playwright 起一个只读的 `web/dist` 静态服务，在浏览器里 mock
`/api/v1/**`（数据与 demo 对齐：23 / 100 GB、剩余 77 GB、19 天、
0.98…1.10 GB），不需要主控 / 数据库 / 登录态；同时把 demo 的套餐卡与
环截到同目录做对照。
The script serves `web/dist` read-only, mocks `/api/v1/**` in the browser with
demo-aligned data (23 / 100 GB used, 77 GB left, 19 days, 0.98…1.10 GB) and
needs no master, database or session. It also captures the demo card and ring
for comparison.

## 验收 / Verification

- `make web-test`：**1723 pass / 0 fail**。
- `make web-build`（含 `tsc -b` 与 `vite build`）：**绿 / green**。
- `node screenshots/me-plan-card/shots.mjs`：**192/192 checks pass**，
  20 张截图，详见 [report.json](report.json)。
- `node screenshots/me-traffic-bars/shots.mjs`：**121/121 checks pass**
  （网格线从 3 条补到 4 条后重跑）。
- 侧栏折叠、390 响应式与管理端组件没有改动。
  Sidebar collapse, 390 responsiveness and admin components are unchanged.

## 截图 / Screenshots

| 文件 / File | 内容 / Content |
| --- | --- |
| [me-plan-1440-light.png](me-plan-1440-light.png) | 1440 亮色整页 / 1440 light full page |
| [me-plan-1440-dark.png](me-plan-1440-dark.png) | 1440 暗色整页 / 1440 dark full page |
| [me-plan-390-light.png](me-plan-390-light.png) | 390 亮色整页 / 390 light full page |
| [me-plan-390-dark.png](me-plan-390-dark.png) | 390 暗色整页 / 390 dark full page |
| [me-plan-390-dark-en.png](me-plan-390-dark-en.png) | 390 英文（长文案换行）/ 390 English |
| [me-plan-card-1440-light.png](me-plan-card-1440-light.png) | 套餐卡整卡（2x）/ plan card at 2x, light |
| [me-plan-card-1440-dark.png](me-plan-card-1440-dark.png) | 套餐卡整卡（2x）/ plan card at 2x, dark |
| [me-plan-ring-1440-light.png](me-plan-ring-1440-light.png) | 136px 环特写（2x）/ ring closeup at 2x, light |
| [me-plan-ring-1440-dark.png](me-plan-ring-1440-dark.png) | 136px 环特写（2x）/ ring closeup at 2x, dark |
| [me-plan-stats-1440-light.png](me-plan-stats-1440-light.png) | 三格 + 脚注 + 迷你柱（2x）/ stats & footnotes at 2x, light |
| [me-plan-stats-1440-dark.png](me-plan-stats-1440-dark.png) | 三格 + 脚注 + 迷你柱（2x）/ stats & footnotes at 2x, dark |
| [me-plan-empty-1440-light.png](me-plan-empty-1440-light.png) | 无采样：脚注按条件隐藏、2px 空柱 / no samples |
| [me-plan-empty-1440-dark.png](me-plan-empty-1440-dark.png) | 无采样（暗色）/ no samples, dark |
| [me-plan-empty-390-dark.png](me-plan-empty-390-dark.png) | 无采样 390 / no samples at 390 |
| [me-plan-unlimited-1440-dark.png](me-plan-unlimited-1440-dark.png) | 不限量：满环 + 中心「不限」/ unlimited |
| [me-plan-reduced-motion-1440-dark.png](me-plan-reduced-motion-1440-dark.png) | 减弱动效：无动画、环仍停在 77% / reduced motion |
| [demo-plan-card-1440-light.png](demo-plan-card-1440-light.png) | demo 套餐卡对照 / demo card, light |
| [demo-plan-card-1440-dark.png](demo-plan-card-1440-dark.png) | demo 套餐卡对照 / demo card, dark |
| [demo-plan-ring-1440-light.png](demo-plan-ring-1440-light.png) | demo 环对照 / demo ring, light |
| [demo-plan-ring-1440-dark.png](demo-plan-ring-1440-dark.png) | demo 环对照 / demo ring, dark |

## 读数 / Measurements

- 环：`136×136`；`r=58`、`stroke-width=10`、周长 `364.42`；剩余 77% →
  `stroke-dashoffset ≈ 83.82`。轨道 `--muted`、进度 `--primary`。
  动画 `me-plan-ring-in 0.7s cubic-bezier(0.22, 1, 0.36, 1) 0.12s both`；
  `prefers-reduced-motion: reduce` 下 `animation-name: none`，环停在 77%。
  Ring is 136×136, r=58, stroke 10, circumference 364.42, offset ≈83.82 at 77% left.
- 卡片内边距 `24px`（1440 与 390 都是）。Plan card padding is 24px.
- 到期行：`19`（24px 半粗）+ `天后到期`（14px）+ `2026-12-19 · 每月 1 日重置`（12px 等宽数字）。
- 三格：`grid-cols-3` + 1px 上边框 + 2 条 1px 竖分隔线；
  数值 `23 GB / 100 GB`、`4.2 GB`、`1.48 GB`（22px 半粗等宽）。
- 脚注：`剩余 77%`、`约为日均的 2.8 倍`、`7 天共 10.4 GB`；无采样时
  第二、三条按数据条件省略，不限量时第一条省略。
- 迷你柱：7 根、`28px` 高、`92px` 宽、3px 间距、2px 圆角；末根 `--primary`，
  其余 `--primary` 55%；整窗无采样时 7 根 2px muted 空柱。
  逐根生长 `320ms`，延迟 0/30/…/180ms。
- 流量卡：头部 `min-height: 28px`（实测高度 ≥28）、4 条虚线网格
  （0 / 2 / 4 / 6 GB，0 基线在 `top: 100%`）、4 个 y 轴刻度（保留 `0`）、
  柱顶 `border-top-left-radius: 4px`。
- 溢出：1440 / 390 的 `documentElement.scrollWidth` 与 `body.scrollWidth`
  都等于 viewport（含英文 390）。No horizontal overflow at 1440/390, including English.

## 与 demo 仍不一致的地方 / Remaining differences vs demo

以下为刻意保留，均不是本轮要改的项。
Deliberate leftovers; none is part of this change.

| 类别 / Area | demo | 实现 / implementation |
| --- | --- | --- |
| 卡片宽度 / Card width | 1136px（1200 页面 - 2×32 内边距）| 1200px（上一轮验收的容器宽度）/ accepted 1200px content width |
| 侧栏 / Sidebar | 56px 图标栏 / 56px icon rail | 可展开侧栏 + 分组标题 / expandable sidebar with a section label |
| 390 布局 / 390 layout | 环与文字挤在一行，文字被压成一字一行 / unreadable | 环在上、文字在下；三格仍可读 / ring stacks above the text, stats stay readable |
| 不限量 / Unlimited | demo 没有该状态 / no such state | 满环 + 中心「不限」、省略「剩余 %」/ full ring, "Unlimited" centre, no percent footnote |
| 无采样 / No samples | demo 没有该状态 / no such state | 迷你柱 2px muted 空柱，第二、三条脚注省略 / 2px muted stubs, two footnotes omitted |
| 超额提示 / Over-quota hint | 无 / none | 超额时卡片底部保留既有告警行 / existing warning line at the bottom when over quota |
| 英文排版 / English | demo 只有中文 / zh only | 长文案在 390 换行（如 `About 2.8× the daily average`）/ long copy wraps at 390 |

## 相关改动 / Related changes

- `web/src/components/me/overview/OverviewCardA.tsx`：套餐卡重做。
- `web/src/lib/meOverview.ts`：`remainingRatio` / `remainingPercent` /
  `todayOverAverage` / `proportionalHeight`（纯函数，已单测）。
- `web/src/index.css`：环 / 迷你柱动画 + reduced-motion 关闭。
- `web/src/components/me/MeTrafficBars.tsx`：网格线补 0 基线（4 条）。
- `web/src/pages/me/Overview.tsx`：流量卡头部 `min-h-7`（28px）。
- `web/src/i18n/zh-CN.ts` / `en.ts`：套餐卡新文案（中英同时补齐）。
