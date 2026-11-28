# Hero KPI 等分 / 面积图 / 卡片间距验收

**中文**：探针页（`/status`）Hero 的验收截图与读数。

- `hero-1440-dark.png` / `hero-1440-light.png`：1x 卡片整体；
- `viewport-1440-dark.png` / `viewport-1440-light.png`：1440 首屏；
- `hero-390-dark.png` / `hero-390-light.png`：390 卡片；
- `page-390-dark.png` / `page-390-light.png`：390 整页；
- `area-charts-1440-dark.png` / `area-charts-1440-light.png`：三张面积图并排 3x 特写；
- `area-rate-closeup-1440-dark.png` / `area-rate-closeup-1440-light.png`：
  速率列（上下行两片面积）3x 特写；
- `no-data-gap-closeup-1440-dark.png`：延迟列（含无数据缺口）3x 特写；
- `no-data-gap-sparkline-1440-dark.png`：迷你图 3x 特写；
- `card-globe-gap-1440-dark.png` / `card-globe-gap-1440-light.png`：
  卡片右缘 / 第 3 张服务器卡右缘 / 地球左缘的 3x 特写（一个 16px gap）；
- `hero-breathing-ring-1440-dark.png`：等 12s 让 JP 转到正面后的呼吸环；
- `hero-reduced-motion-1440-dark.png`：减动效下呼吸环关闭。

断言（`report.json`）：三列等分铺满卡片内容宽度（误差 ≤2px，实测
latency 294px / uptime 294px / rate 294px）、列距 40–48px、卡片四段间距 ≤28px（1440 实测 headline→stats 27.29px / stats→footer 27.3px / footer→regions 27.31px；
390 实测 headline→stats 20px / stats→footer 20px / footer→regions 12px；1024 / 1280 只量不截图，四段同样完整落在卡片内）、
数值 24px、标签 / 数值 / 趋势线左对齐、
趋势线宽度跟随列宽、折线与补线保持 1.5px、三张图都有面积填充（12% ≤ 15%、颜色跟随线色、
速率上下行各一片、面积闭合）、折线只有 1 个 M、补线水平段落在 y=23 基线、
390 无横向溢出、地球占最后 1 列（300–340px）、卡片右缘 = 第 3 张服务器卡
右缘（≤1px）、卡片高度不超过地球、卡片与地球之间一个 16px gap、呼吸环
2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- `hero-1440-{dark,light}.png`: the card at 1440;
- `viewport-1440-{dark,light}.png`: first viewport at 1440;
- `hero-390-{dark,light}.png` / `page-390-{dark,light}.png`: card and full page at 390;
- `area-charts-1440-{dark,light}.png`: 3x close-up of the three area charts side by side;
- `area-rate-closeup-1440-{dark,light}.png`: 3x close-up of the rate column
  (two filled areas, upload and download);
- `no-data-gap-closeup-1440-dark.png`: 3x close-up of the latency column with a no-data gap;
- `no-data-gap-sparkline-1440-dark.png`: 3x sparkline close-up;
- `card-globe-gap-1440-{dark,light}.png`: 3x close-up of the card's right edge,
  the third server card's right edge and the globe's left edge (one 16px gap);
- `hero-breathing-ring-1440-dark.png`: the breathing ring once JP rotates to the front (12s wait);
- `hero-reduced-motion-1440-dark.png`: reduced motion, breathing ring off.

Checks in `report.json`: three equal tracks filling the card's content width
(≤2px error; measured latency 294px / uptime 294px / rate 294px), a 40–48px gutter, every card section gap
≤28px (1440: headline→stats 27.29px / stats→footer 27.3px / footer→regions 27.31px; 390: headline→stats 20px / stats→footer 20px / footer→regions 12px; 1024 / 1280 are
measurement-only, with every section still inside the card), 24px values,
label/value/chart left-aligned, chart width follows the column, 1.5px lines and
bridge strokes, an area fill on
all three charts (12% ≤ 15%, colour following the line, a separate fill per
rate series, every area closed), exactly one `M` per line, the bridge's flat
segment on the y=23 baseline, no horizontal overflow at 390, the globe taking
the last column (300–340px), the card's right edge on the third server card's
right edge (≤1px), the card no taller than the globe, one 16px gap between card
and globe, a 2.4s breathing ring that turns off under reduced motion, and no
hover tooltip in any screenshot.

Generated: 2026-11-28T16:51:46.287Z
Checks: 92/92 passed
