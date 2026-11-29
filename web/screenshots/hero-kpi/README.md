# Hero KPI 四列 / 面积图 / 大洲 chips 验收

**中文**：探针页（`/status`）Hero 的验收截图与读数。

- `hero-1440-dark.png` / `hero-1440-light.png`：1x 卡片整体（四列 KPI）；
- `viewport-1440-dark.png` / `viewport-1440-light.png`：1440 首屏；
- `hero-390-dark.png` / `hero-390-light.png`：390 卡片（四块堆叠）；
- `page-390-dark.png` / `page-390-light.png`：390 整页；
- `area-charts-1440-dark.png` / `area-charts-1440-light.png`：四张面积图并排 3x 特写；
- `area-rate-closeup-1440-dark.png` / `area-rate-closeup-1440-light.png`：
  速率列（上下行两片面积）3x 特写；
- `area-traffic-closeup-1440-dark.png` / `area-traffic-closeup-1440-light.png`：
  流量列（今日 / 累计 + 最近一小时由速率积分出的累计面积图）3x 特写；
- `region-detail-hover-1440-dark.png` / `region-detail-hover-1440-light.png`：
  大洲 chips + 悬停国家明细（亚洲 6/8：日本 / 新加坡 / 香港 / 印度）；
- `region-detail-tooltip-1440-dark.png` / `region-detail-tooltip-1440-light.png`：
  国家明细浮层单独特写；
- `no-data-gap-closeup-1440-dark.png`：延迟列（含无数据缺口）3x 特写；
- `no-data-gap-sparkline-1440-dark.png`：迷你图 3x 特写；
- `card-globe-merge-1440-dark.png` / `card-globe-merge-1440-light.png`：
  卡片右缘 / 地球左缘的 3x 特写：卡片向右压住地球 40px，背景与边框在交界处淡出；
- `hero-breathing-ring-1440-dark.png`：等 12s 让 JP 转到正面后的呼吸环；
- `hero-reduced-motion-1440-dark.png`：减动效下呼吸环关闭。

断言（`report.json`）：四列等分铺满卡片内容宽度（误差 ≤2px，实测
latency 219.5px / uptime 219.5px / rate 219.5px / traffic 219.5px）、列距 32–44px、卡片四段间距 ≤28px（1440 实测 headline→stats 18.1px / stats→footer 18.11px / footer→regions 18.09px；
390 实测 headline→stats 20px / stats→footer 20px / footer→regions 12px；1024 / 1280 只量不截图，四段同样完整落在卡片内）、
数值 24px、标签 / 数值 / 趋势线左对齐、趋势线宽度跟随列宽、
折线与补线保持 1.5px、四张图都有面积填充（12% ≤ 15%、颜色跟随线色、
速率上下行各一片、面积闭合）、流量图只有一条累计折线且没有回落基线、
第四块今日数值 = `summary.traffic_today`、副行累计 = `summary.traffic_month`、
副行的「较本月日均」= (今日 - 月累计/含今天已过天数) / 日均（四舍五入整数，
正数 success / 负数 warning / |Δ|<1% 持平；日均 0 或字段缺失整句不渲染）、
脚注只保留「最忙节点 · 负载」、大洲 chips ≤6 且按节点数降序、
悬停明细行数 = min(8, 国家数) 且每行是「国家名 + 在线/总数」、
390 无横向溢出、地球占最后 1 列（300–340px）、卡片右缘 = 第 3 张服务器卡
右缘 + 56px 渐隐延伸、卡片高度不超过地球、卡片向右与地球重叠 40px（32–48px）、
呼吸环 2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- `hero-1440-{dark,light}.png`: the card at 1440 (four KPI columns);
- `viewport-1440-{dark,light}.png`: first viewport at 1440;
- `hero-390-{dark,light}.png` / `page-390-{dark,light}.png`: card and full page at 390;
- `area-charts-1440-{dark,light}.png`: 3x close-up of the four area charts side by side;
- `area-rate-closeup-1440-{dark,light}.png`: 3x close-up of the rate column
  (two filled areas, upload and download);
- `area-traffic-closeup-1440-{dark,light}.png`: 3x close-up of the traffic column
  (today / cumulative + the cumulative area chart integrated from the last hour's rate series);
- `traffic-delta-up.png` / `traffic-delta-down.png` / `traffic-delta-flat.png`:
  the traffic column with "vs. monthly daily average" at +12% (success), -20%
  (warning) and flat (muted), driven by a fixed `generated_at` of Nov 10, a
  2000 GB month-to-date and 200 GB daily average;
- `region-detail-hover-1440-{dark,light}.png`: continent chips + the hovered
  country breakdown (Asia 6/8: Japan / Singapore / Hong Kong / India);
- `region-detail-tooltip-1440-{dark,light}.png`: the country breakdown tooltip alone;
- `no-data-gap-closeup-1440-dark.png`: 3x close-up of the latency column with a no-data gap;
- `no-data-gap-sparkline-1440-dark.png`: 3x sparkline close-up;
- `card-globe-merge-1440-{dark,light}.png`: 3x close-up of the card's right
  edge and the globe's left edge: the card reaches 40px over the globe and its
  background and border dissolve across the seam;
- `hero-breathing-ring-1440-dark.png`: the breathing ring once JP rotates to the front (12s wait);
- `hero-reduced-motion-1440-dark.png`: reduced motion, breathing ring off.

Checks in `report.json`: four equal tracks filling the card's content width
(≤2px error; measured latency 219.5px / uptime 219.5px / rate 219.5px / traffic 219.5px), a 32–44px gutter, every card section gap
≤28px (1440: headline→stats 18.1px / stats→footer 18.11px / footer→regions 18.09px; 390: headline→stats 20px / stats→footer 20px / footer→regions 12px; 1024 / 1280 are
measurement-only, with every section still inside the card), 24px values,
label/value/chart left-aligned, chart width follows the column, 1.5px lines and
bridge strokes, an area fill on all four charts (12% ≤ 15%, colour following the
line, a separate fill per rate series, every area closed), a single monotonic
traffic line with no reset to the baseline, today's traffic equals
`summary.traffic_today`, the cumulative subline equals `summary.traffic_month`,
the subline's "vs. monthly daily average" = (today − month-to-date / elapsed days
including today) / daily average (rounded to an integer; positive = success,
negative = warning, |Δ|<1% = flat; hidden when the average is 0 or a field is
missing), the footer keeps only "busiest node · load", at most 6 continent chips
sorted by node count, the hover breakdown rows = min(8, countries) with
"country name + online/total", no horizontal overflow at 390, the globe taking
the last column (300–340px), the card's right edge 56px past the third server
card's right edge, the card no taller than the globe, a 40px overlap between the
card and the globe (32–48px), a 2.4s breathing ring that turns off under reduced
motion, and no hover tooltip in any screenshot.

Generated: 2026-11-29T11:33:23.388Z
Checks: 135/135 passed
