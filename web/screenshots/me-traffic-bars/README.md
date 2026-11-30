# 近 7 天用量：堆叠柱 / Last-7-days traffic bars

把 `/me` 概览的「近 7 天用量」从管理端 `TrafficChart`（recharts）换成按
`/tmp/pw-accept/me-portal-demo.html` 复刻的 7 天堆叠柱组件。管理端的
`components/overview/TrafficChart.tsx` 没有改动。

Replaces the `/me` overview traffic card with the demo's seven-day stacked bars.
The admin `components/overview/TrafficChart.tsx` is untouched.

## 运行 / Run

```bash
cd web
npm run build
node screenshots/me-traffic-bars/shots.mjs
```

脚本用 Playwright 起一个只读的 `web/dist` 静态服务，在浏览器里 mock
`/api/v1/**`，不需要主控 / 数据库 / 登录态；同时把 demo 截到同目录。
The script serves `web/dist` read-only, mocks `/api/v1/**` in the browser and
needs no master, database or session. It also screenshots the demo for comparison.

## 验收 / Verification

- `make web-test`：**1718 pass / 0 fail**。
- `make web-build`（含 `tsc -b` 与 `vite build`）：**绿 / green**。
- Playwright：**121/121 checks pass**，详见 [report.json](report.json)。
- 管理端图表与后端没有改动；`web/dist` 只是本地构建产物（已 gitignore）。
  `scripts/seed-preview.sh` 的改动来自其它 lane，未触碰。
  No admin chart or backend changes; `web/dist` is a local build artifact
  (gitignored). The `scripts/seed-preview.sh` change belongs to another lane.

## 截图 / Screenshots

| 文件 / File | 内容 / Content |
| --- | --- |
| [me-traffic-1440-light.png](me-traffic-1440-light.png) | 1440 亮色整页 / 1440 light full page |
| [me-traffic-1440-dark.png](me-traffic-1440-dark.png) | 1440 暗色整页 / 1440 dark full page |
| [me-traffic-390-light.png](me-traffic-390-light.png) | 390 亮色整页 / 390 light full page |
| [me-traffic-390-dark.png](me-traffic-390-dark.png) | 390 暗色整页 / 390 dark full page |
| [me-traffic-390-dark-en.png](me-traffic-390-dark-en.png) | 390 英文（长标签换行）/ 390 English (labels wrap) |
| [me-traffic-tooltip-1440-dark.png](me-traffic-tooltip-1440-dark.png) | 悬停 11/26（1440）/ hover 11/26 at 1440 |
| [me-traffic-tooltip-390-dark.png](me-traffic-tooltip-390-dark.png) | 悬停 11/28（390）/ hover 11/28 at 390 |
| [me-traffic-empty-1440-light.png](me-traffic-empty-1440-light.png) | 空态亮色 / empty, light |
| [me-traffic-empty-1440-dark.png](me-traffic-empty-1440-dark.png) | 空态暗色 / empty, dark |
| [me-traffic-empty-390-dark.png](me-traffic-empty-390-dark.png) | 空态 390 / empty at 390 |
| [me-traffic-reduced-motion-1440-dark.png](me-traffic-reduced-motion-1440-dark.png) | 减弱动效 / reduced motion |
| [demo-overview-1440-light.png](demo-overview-1440-light.png) | demo 对照 / demo, 1440 light |
| [demo-overview-1440-dark.png](demo-overview-1440-dark.png) | demo 对照 / demo, 1440 dark |
| [demo-overview-390-light.png](demo-overview-390-light.png) | demo 390（未做响应式）/ demo 390 (not responsive) |
| [demo-overview-390-dark.png](demo-overview-390-dark.png) | demo 390（未做响应式）/ demo 390 (not responsive) |

## 读数 / Measurements

- 7 根柱；每根 1 段下行 + 1 段上行。7 bars, each with one download and one upload segment.
- 下行 `background-color` = `--primary` = `oklch(0.662 0.179 264.6)`（暗色）。
  上行 `background-image` = `repeating-linear-gradient(135deg, var(--muted-foreground) 0 1.5px, transparent 1.5px 3.5px)`。
- 4 条虚线网格（0 / 2 / 4 / 6 GB，0 基线在 `top: 100%`），4 个 y 轴刻度
  `0 / 2 GB / 4 GB / 6 GB`。
  Four dashed gridlines including the 0 baseline, and four y ticks.
- chip：`近 7 天 10.4 GB`，`title="按 UTC+8 自然日统计"`。
- tooltip（11/26）：日期 `11/26`、下行 `4.28 GB`、上行 `381 MB`、合计 `4.65 GB`。
- 动画：`me-traffic-grow 0.42s cubic-bezier(0.22, 1, 0.36, 1) both`，逐日延迟
  `0 / 40 / 80 / 120 / 160 / 200 / 240 ms`；`prefers-reduced-motion: reduce`
  下 `animation-name: none`。
- 空态：7 根 2px 空柱，chip `近 7 天 —`，没有 `0`。
- 卡片头 `min-height: 28px`（实测高度 ≥28）；柱顶 `border-radius: 4px 4px 0 0`。
  Header `min-height: 28px`; bar top radius 4px.
- 溢出：1440 / 390 的 `documentElement.scrollWidth` 与 `body.scrollWidth`
  都等于 viewport；tooltip 矩形在 viewport 内；空态同样无横向溢出。
  No horizontal overflow at 1440/390, tooltip stays inside the viewport.

### 口径 / Semantics

- chip、柱高、tooltip 合计都用逐日 `downlink + uplink`，三者一致。
- 套餐卡里的「近 7 天日均」仍是既有的 `weighted`（计费量）口径；节点倍率 ≠ 1 时，
  它会和这张图的合计不同。这是既有口径，没有在本次改动里改。
- chip/bar/tooltip total all use the raw daily `downlink + uplink`, so the three agree.
- The plan card's "7-day average" still uses the existing `weighted` (billed) value;
  with a node ratio other than 1 it will differ from this chart's total. That
  existing semantic was left unchanged.

## 与 demo 仍不一致的地方 / Remaining differences vs demo

以下只报告、未修改（除上面已完成的流量卡；套餐卡与流量卡头部 / 网格线 / 圆角
已在 `me-plan-card` 那一轮对齐）。均非明显 bug。

Reported, not changed (beyond the traffic card above). None is a clear bug.

| 类别 / Area | demo | 实现 / implementation |
| --- | --- | --- |
| 侧栏 / Sidebar | 56px 图标栏 / 56px icon rail | 可展开侧栏，含「自助 · 我的」/ expandable sidebar with a section label |
| 卡片宽度 / Card width | 1440 下卡片 1136px / 1136px | 1200px（上一轮验收的内容宽度）/ 1200px (accepted content width) |
| 卡片内边距 / Card padding | 20px（套餐卡 24px）/ 20px (plan card 24px) | 16px（`--card-spacing`） |
| 文案 / Copy | 套餐卡「已用额度」；会话行两处都写「退出登录」 | 「已用」；当前设备「退出登录」、其它设备「退出」/ "Used"; "Sign out" for current, "Exit" for others |
| 页头 / Page header | 无页面级刷新 / no page-level refresh | 右侧「刷新」按钮 / refresh button on the right |
| 390 视口 / 390 viewport | demo 未做响应式，套餐卡文字被压成一字一行，不可用 / demo is not responsive at 390 | 实现保持三格可读、390 无溢出 / usable three-column stats, no overflow |
| tooltip | 只有浏览器原生 `title` / native `title` only | 自绘 tooltip：日期 + 下行 + 上行 + 合计（本需求要求）/ custom tooltip with date + download + upload + total (required here) |

demo 在 390 的截图仅用于说明 demo 自身没有移动端布局；实现没有照抄这个缺陷。
The demo 390 screenshots only document that the demo has no mobile layout; the
app does not copy that defect.
