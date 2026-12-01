# 概览流量卡：7 天 / 30 天切换 · 验收截图 / Traffic range switch · acceptance

**中文** —— 独立「用量」页删除后，概览「流量用量」卡承担日常查看：卡头新增
**近 7 天 / 近 30 天** segmented 切换，默认 7 天。

- 7 天：`/me/traffic?days=7` 只请求一次（套餐卡与流量卡共用缓存），7 根柱、
  7 个日期刻度，chip 为「近 7 天」；
- 30 天：切到 30 天发出一次 `days=30` 请求，30 根细柱、x 轴压到 6 个日期刻度
  （首尾必选），chip 为「近 30 天」；累计线与总量都按 30 天窗口累计；
- 切回 7 天命中 React Query 缓存，不重复请求；
- tooltip 保留日期 / 下行 / 上行 / 合计；
- 390 下 30 根柱不撑出横向滚动，切换控件两枚按钮同一行、不换行挤压；
- 1440 / 390 × 亮 / 暗均无 console / page 错误。

截图 / Files:

| 文件 | 内容 |
|---|---|
| `traffic-7d-{1440,390}-{dark,light}.png` | 默认 7 天：7 根柱、7 个日期刻度、chip 近 7 天 |
| `traffic-30d-{1440,390}-{dark,light}.png` | 30 天：30 根细柱、6 个日期刻度、chip 近 30 天 |
| `overview-7d-1440-dark.png` / `overview-30d-1440-dark.png` | 1440 整页上下文 |
| `traffic-30d-tooltip-1440-dark.png` | 30 天 tooltip（日期 / 下行 / 上行 / 合计） |

复现 / Reproduce:

```bash
cd web
npm run build
node scripts/shots-me-traffic-range.mjs
```

脚本用 Playwright 直接服务 `web/dist` 并在浏览器里 mock API，不需要主控或数据库；
`report.json` 记录每个视口的请求次数、柱数、刻度、chip 文案与溢出读数。

**English** — With the standalone Usage page removed, the overview "Traffic
usage" card is the day-to-day view: its header now has a **Last 7 days / Last
30 days** segmented switch, defaulting to 7 days.

- 7 days: a single `/me/traffic?days=7` request (the plan card and the traffic
  card share the cache), 7 bars, 7 date ticks and a "Last 7 days" chip.
- 30 days: one `days=30` request, 30 thin bars, the x axis downsampled to 6
  date ticks (first and last always kept), a "Last 30 days" chip, and both the
  cumulative line and total accumulated over the whole 30-day window.
- Switching back to 7 days hits the React Query cache and does not refetch.
- Tooltip keeps date / downlink / uplink / total.
- At 390 the 30 bars never cause horizontal scrolling and the two switch
  buttons stay on one row without squeezing.
- No console / page errors at 1440 / 390 in either theme.

Checks in `report.json`: request counts per range, bar counts (7 / 30), x tick
counts (7 / 6), chip copy, range totals, bar thickness, one-row switch, tooltip
fields and overflow readings.

Generated: 2026-12-01T14:51:04.065Z
Checks: 72/72 passed
