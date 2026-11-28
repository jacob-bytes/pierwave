# Hero KPI 收窄 / 补线 / 地球微调验收

**中文**：探针页（`/status`）Hero 的验收截图与读数。

- `hero-1440-dark.png` / `hero-1440-light.png`：1x 卡片整体；
- `viewport-1440-dark.png` / `viewport-1440-light.png`：1440 首屏；
- `hero-390-dark.png` / `hero-390-light.png`：390 卡片；
- `page-390-dark.png` / `page-390-light.png`：390 整页；
- `no-data-gap-closeup-1440-dark.png`：延迟列（含无数据缺口）3x 特写；
- `no-data-gap-sparkline-1440-dark.png`：迷你图 3x 特写；
- `separator-closeup-1440-dark.png` / `separator-closeup-1440-light.png`：
  分隔线收口与地球左缘的 3x 特写（不应有线穿过球体）；
- `hero-breathing-ring-1440-dark.png`：等 12s 让 JP 转到正面后的呼吸环；
- `hero-reduced-motion-1440-dark.png`：减动效下呼吸环关闭。

断言（`report.json`）：三列宽度 ≤200px、列间距 40–56px、统计区不铺满、
数值 24px、标签 / 数值 / 趋势线左对齐、趋势线宽度跟随列宽、折线只有 1 个 M、
补线水平段落在 y=23 基线、390 无横向溢出、地球 380px + 右侧出血 20px、
统计区 / 脚注分隔线止于地球左缘之前（8px 空隙）、地球区域逐行像素扫描
没有连续横线、呼吸环 2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- `hero-1440-{dark,light}.png`: the card at 1440;
- `viewport-1440-{dark,light}.png`: first viewport at 1440;
- `hero-390-{dark,light}.png` / `page-390-{dark,light}.png`: card and full page at 390;
- `no-data-gap-closeup-1440-dark.png`: 3x close-up of the latency column with a no-data gap;
- `no-data-gap-sparkline-1440-dark.png`: 3x sparkline close-up;
- `separator-closeup-1440-{dark,light}.png`: 3x close-up of the separator ends
  and the globe limb (no line may cross the sphere);
- `hero-breathing-ring-1440-dark.png`: the breathing ring once JP rotates to the front (12s wait);
- `hero-reduced-motion-1440-dark.png`: reduced motion, breathing ring off.

Checks in `report.json`: columns ≤200px, 40–56px gaps, stats do not fill the
content width, 24px values, label/value/chart left-aligned, chart width follows
the column, exactly one `M` per line, the bridge's flat segment sits on the
y=23 baseline, no horizontal overflow at 390, a 380px globe bleeding 20px past
the card, separator lines that stop 8px before the globe limb, a pixel scan of
the globe area with no continuous horizontal line, a 2.4s breathing ring that
turns off under reduced motion, and no hover tooltip in any screenshot.

Generated: 2026-11-28T13:31:40.963Z
Checks: 68/68 passed
