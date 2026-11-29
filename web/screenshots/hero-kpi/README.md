# Hero KPI 四列 / 趋势图 / 大洲堆叠条验收

**中文**：探针页（`/status`）Hero 的验收截图与读数。

- `hero-1440-dark.png` / `hero-1440-light.png`：1x 卡片整体（四列 KPI）；
- `viewport-1440-dark.png` / `viewport-1440-light.png`：1440 首屏；
- `hero-390-dark.png` / `hero-390-light.png`：390 卡片（四块堆叠）；
- `page-390-dark.png` / `page-390-light.png`：390 整页；
- `area-charts-1440-dark.png` / `area-charts-1440-light.png`：四张趋势图并排 3x 特写；
- `kpi-grid-1440-{dark,light}.png`：四列 KPI 统计区特写（含 3 条 1px 竖线）；
- `kpi-grid-390-{dark,light}.png`：390 四行堆叠统计区（无竖线）；
- `unit-scale-1440-dark.png` / `unit-scale-1440-light.png`：延迟列 3x 特写，
  看 24px 主数值与 12px muted 单位的层级（390 下单位 11px）；
- `rate-line-closeup-1440-dark.png` / `rate-line-closeup-1440-light.png`：
  速率列 3x 特写（单行 ↓ / ↑，两条 1.5px 平滑曲线、没有面积）；
- `headline-busiest-1440-{dark,light}.png`：标题行 3x 特写（状态胶囊 +
  最高负载 badge 同一行，badge 右对齐）；
- `area-traffic-closeup-1440-dark.png` / `area-traffic-closeup-1440-light.png`：
  流量列（今日 / 累计 + 最近一小时由速率积分出的累计面积图）3x 特写；
- `region-detail-hover-1440-dark.png` / `region-detail-hover-1440-light.png`：
  大洲堆叠条 + 悬停某段时的国家明细（国旗 + 国家名 + 在线/总数 + 迷你条）；
- `region-detail-tooltip-1440-dark.png` / `region-detail-tooltip-1440-light.png`：
  国家明细浮层单独特写；
- `no-data-gap-closeup-{1440,390}-{dark,light}.png`：延迟列（含无数据缺口）4x 特写；
- `no-data-gap-sparkline-{1440,390}-{dark,light}.png`：延迟迷你图 4x 特写
  （缺口两侧各 0.5 个采样槽的 S 形下坠 / 抬升，中间仍贴底）；
- `rate-gap-closeup-{1440,390}-{dark,light}.png`：速率列 4x 特写（下行同样有缺口）；
- `rate-gap-sparkline-{1440,390}-{dark,light}.png`：速率迷你图 4x 特写
  （primary / muted 两条线，下行缺口的过渡不出现直角）；
- `smooth-curve-closeup-1440-{dark,light}.png`：延迟列平滑曲线 3x 特写
  （平滑穿过每个采样点，内部无数据段贴底连续）；
- `smooth-rate-closeup-1440-{dark,light}.png`：速率列上下行平滑曲线 3x 特写；
- `drop-marker-latency-{1440,390}-{dark,light}.png` / `drop-marker-uptime-…`：
  下跌点 3x 特写（延迟 18ms、可用率 55%，语义色圆点落在最低点）；
- `drop-tooltip-latency-{1440,390}-{dark,light}.png`：悬停下跌点时的 tooltip；
- `drop-marker-reduced-motion-1440-dark.png`：减弱动效下圆点直接显示、无动画；
- `card-globe-merge-1440-dark.png` / `card-globe-merge-1440-light.png`：
  卡片右缘 / 地球左缘的 3x 特写：卡片向右压住地球 40px，背景与边框在交界处淡出；
- `hero-breathing-ring-1440-dark.png`：等 12s 让 JP 转到正面后的呼吸环；
- `hero-reduced-motion-1440-dark.png`：减动效下呼吸环关闭。

断言（`report.json`）：四列等分铺满卡片内容宽度（误差 ≤2px，实测
latency 220.5px / uptime 220.5px / rate 220.5px / traffic 220.5px）、列距 32–44px、卡片三段间距 ≤28px（1440 实测 headline→stats 16px / stats→regions 16px；
390 实测 headline→stats 16px / stats→regions 28px；1024 / 1280 只量不截图，三段同样完整落在卡片内）、
数值 24px（速率 20px）、单位 11px（速率）/ 12px（其余，390 下 11px）且不换行、
标签 / 数值 / 趋势线左对齐、趋势线宽度跟随列宽、四列数值区固定 48px
（四张图 top / bottom 差 ≤1px；390 每张图在各自行内垂直居中）、
速率 ≥sm 单行（↓ 20.3 MB/s ↑ 6 MB/s，数字 20px、单位 11px、间距 8px；
390 回退两行，上行略 muted、两方向 tabular-nums）、
顶部胶囊 = 定性结论 + 分隔线 + 分色计数（在线 / 降级 / 离线，异常为 0 时
无降级项），数字与筛选 Tab 一致、异常为 2 时计数顺序为在线 → 降级 → 离线、
无低可用率徽章（本 fixture 0 台偏低）、
折线与补线保持 1.5px、折线只由 M / C 组成（单调三次 Hermite，无 L 阶梯；
每个 C 端点落在原采样点 x 槽位或缺口边缘的半槽过渡点上，控制点不越出段
端点 y 区间 ⇒ 不过冲；缺口两侧各 0.5 个采样槽的 S 形过渡，控制点横向位移
> 0 ⇒ 没有 90° 直角，中段仍贴底）、
延迟 / 24h 可用率 / 累计流量各一片面积（顶部 15% → 底部 0、颜色跟随线色、
面积闭合），速率图没有面积、只有 primary + muted 两条 1.5px 平滑曲线、延迟 / 24h 可用率各有一个下跌点（位置 = 采样点、直径 5px、
可用率 destructive / 延迟 primary、只淡入一次 200ms、reduced-motion 无动画、
悬停 tooltip 仍显示该点数值）、流量图只有一条累计折线且没有回落基线、
第四块今日数值 = `summary.traffic_today`、副行累计 = `summary.traffic_month`、
副行的「较本月日均」= (今日 - 月累计/含今天已过天数) / 日均（四舍五入整数，
正数 success / 负数 warning / |Δ|<1% 持平；日均 0 或字段缺失整句不渲染）、
副行强制单行（nowrap + 溢出截断）、最忙节点收成 badge 并与状态胶囊同一行
右对齐（390 换行到胶囊下方并居中；CpuIcon + 最高负载 + 节点名 + (load)，
负载 warning 色、bg-muted/40、6px 圆角、11px）、
地区分布第一行是标题 + 图例 tags（tags 宽度由内容决定、390 换行、不压条）、
第二行是整宽 4px 圆角堆叠条（段间 1px 背景色缝、每段宽度 = 节点占比 ≤1%）、
条段只用 `--primary` 品牌色阶（0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18，
整条没有 warning / destructive 底色）、三档健康状态只由 tags 的三色圆点
（success-fill / warning-fill / destructive-fill）表达、
tags 显示「状态点 + 大洲名 + 在线/总数」且不再按段宽对齐、
四列 KPI 在 ≥md 时列间有 3 条 1px `border/60` 伪元素竖线（390 堆叠时
完全隐藏），竖线高度 = 统计区高度、不贯穿标题行 / 地区分布、
悬停明细行数 = min(8, 国家数) 且每行是「国旗 + 国家名 + 在线/总数 + 迷你条」、
390 无横向溢出、页头高度 ≤240px、地球定尺 240×240（390 下 200px）、
卡片右缘 = 第 3 张服务器卡
右缘 + 56px 渐隐延伸、卡片高度不超过地球、卡片向右与地球重叠 40px（32–48px）、
呼吸环 2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- `hero-1440-{dark,light}.png`: the card at 1440 (four KPI columns);
- `viewport-1440-{dark,light}.png`: first viewport at 1440;
- `hero-390-{dark,light}.png` / `page-390-{dark,light}.png`: card and full page at 390;
- `area-charts-1440-{dark,light}.png`: 3x close-up of the four trend charts side by side;
- `kpi-grid-1440-{dark,light}.png`: the four KPI columns (with the three 1px dividers);
- `kpi-grid-390-{dark,light}.png`: the four stacked KPI rows (no dividers);
- `unit-scale-1440-{dark,light}.png`: 3x close-up of the latency column showing
  the 24px value and the 12px muted unit (11px at 390);
- `rate-line-closeup-1440-{dark,light}.png`: 3x close-up of the rate column
  (one line "↓ … ↑ …", two 1.5px smoothed curves, no area fill);
- `headline-busiest-1440-{dark,light}.png`: 3x close-up of the headline row
  (verdict capsule + busiest badge on the same line, badge right-aligned);
- `area-traffic-closeup-1440-{dark,light}.png`: 3x close-up of the traffic column
  (today / cumulative + the cumulative area chart integrated from the last hour's rate series);
- `traffic-delta-up.png` / `traffic-delta-down.png` / `traffic-delta-flat.png`:
  the traffic column with "vs. monthly daily average" at +12% (success), -20%
  (warning) and flat (muted), driven by a fixed `generated_at` of Nov 10, a
  2000 GB month-to-date and 200 GB daily average;
- `region-detail-hover-1440-{dark,light}.png`: the continent stack + the hovered
  continent's country breakdown (flag + name + online/total + mini bar);
- `region-detail-tooltip-1440-{dark,light}.png`: the country breakdown tooltip alone;
- `no-data-gap-closeup-{1440,390}-{dark,light}.png`: 4x close-up of the latency column with a no-data gap;
- `no-data-gap-sparkline-{1440,390}-{dark,light}.png`: 4x latency sparkline close-up
  (the curve eases down to the baseline and back up over half a sample slot either side
  of the gap, staying on the baseline in between);
- `rate-gap-closeup-{1440,390}-{dark,light}.png`: 4x close-up of the rate column
  (the download line has a gap too);
- `rate-gap-sparkline-{1440,390}-{dark,light}.png`: 4x rate sparkline close-up
  (primary / muted lines, the download gap has no square corner);
- `smooth-curve-closeup-1440-{dark,light}.png`: 3x close-up of the latency
  column (the curve passes through every sample; no-data buckets stay on the baseline);
- `smooth-rate-closeup-1440-{dark,light}.png`: 3x close-up of the smoothed rate lines;
- `drop-marker-{latency,uptime}-{1440,390}-{dark,light}.png`: 3x drop-marker
  close-ups (latency 18 ms, uptime 55%, semantic-coloured dot on the low point);
- `drop-tooltip-latency-{1440,390}-{dark,light}.png`: tooltip while hovering the drop;
- `drop-marker-reduced-motion-1440-dark.png`: the dot shown instantly with no animation;
- `card-globe-merge-1440-{dark,light}.png`: 3x close-up of the card's right
  edge and the globe's left edge: the card reaches 40px over the globe and its
  background and border dissolve across the seam;
- `hero-breathing-ring-1440-dark.png`: the breathing ring once JP rotates to the front (12s wait);
- `hero-reduced-motion-1440-dark.png`: reduced motion, breathing ring off.

Checks in `report.json`: four equal tracks filling the card's content width
(≤2px error; measured latency 220.5px / uptime 220.5px / rate 220.5px / traffic 220.5px), a 32–44px gutter, every card section gap
≤28px (1440: headline→stats 16px / stats→regions 16px; 390: headline→stats 16px / stats→regions 28px; 1024 / 1280 are
measurement-only, with every section still inside the card), 24px values
(20px for the rate), 11px rate units / 12px other units (11px at 390) that never
wrap, label/value/chart left-aligned, chart width follows the column, a fixed
48px value box (all four charts within 1px of the same top / bottom; each chart
vertically centred in its own row at 390), a single-line rate block at ≥sm
(↓ 20.3 MB/s ↑ 6 MB/s, 20px numbers, 11px units, 8px gap; two lines at 390,
upload slightly muted, both tabular-nums), the
headline verdict + separator + coloured counts (online / degraded / offline;
no degraded item when abnormal is 0) matching the filter tabs, no
low-availability badge on this fixture, 1.5px lines and
bridge strokes, M / C-only lines (monotone cubic Hermite, no L staircase; every C
endpoint sits on an original sample x slot or on a half-slot gap-edge transition,
both control points stay inside the segment's y band, so there is no overshoot;
each gap edge eases to / from the baseline over 0.5 sample slots with horizontal
control-point tangents, so there is no 90° square corner and the middle still
runs on the baseline), an area fill on latency / uptime / traffic
(15% at the top → 0 at the bottom, colour following the line, every area closed)
but no fill on the rate chart (two 1.5px smoothed primary + muted curves only),
one drop marker each on latency / uptime
(position on the sample, 5px diameter, destructive for uptime / primary for
latency, one 200ms fade-in, no animation under reduced motion, hover tooltip
unchanged), a single monotonic
traffic line with no reset to the baseline, today's traffic equals
`summary.traffic_today`, the cumulative subline equals `summary.traffic_month`,
the subline's "vs. monthly daily average" = (today − month-to-date / elapsed days
including today) / daily average (rounded to an integer; positive = success,
negative = warning, |Δ|<1% = flat; hidden when the average is 0 or a field is
missing), the subline forced onto one line (nowrap + ellipsis), the busiest node as a
badge on the headline row, right-aligned with the verdict capsule (below it and
centred at 390; CpuIcon + peak load + name + (load), warning-coloured load,
bg-muted/40, 6px radius, 11px), a region header with the title plus legend tags
(content-sized, wrapping at 390, never over the bar), a full-width 4px rounded
bar below it (1px background-coloured seams, segment widths matching node shares
≤1%), the bar itself using only the `--primary` ramp
(0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18, no warning or destructive tint) while
the three-colour legend dots (success-fill / warning-fill / destructive-fill)
still carry health, tags showing dot + continent + online/total and
no longer aligned to segment widths, 3 × 1px `border/60` pseudo-element dividers
between the four KPI columns at ≥md (none when stacked at 390, height equal to
the stats row so they never reach the headline or the region row), the hover
breakdown rows = min(8, countries) with
"flag + country name + online/total + mini bar", no horizontal overflow at 390, the hero ≤240px tall, a 240×240 globe
(200px at 390), the card's right edge 56px past the third server
card's right edge, the card no taller than the globe, a 40px overlap between the
card and the globe (32–48px), a 2.4s breathing ring that turns off under reduced
motion, and no hover tooltip in any screenshot.

Generated: 2026-11-29T21:00:21.635Z
Checks: 234/234 passed
