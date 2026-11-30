# 近 7 天累计曲线 / 套餐两栏 / 最近事件

**中文**：用户门户本轮验收截图与读数。累计曲线按天累加 `down + up`，右轴
0 / 中点 / 总量；上行改为 `primary/30` 实色浅填充；套餐两栏底部对齐，
最近事件取 50 条并在卡内滚动。

- `overview-{1440,390}-{dark,light}.png`：概览整页；
- `traffic-card-{1440,390}-{dark,light}.png`：流量卡近景（新上行色 + 累计线）；
- `tooltip-{1440,390}-{dark,light}.png` / `tooltip-only-*.png`：悬停 tooltip
  （多出「累计」一行）；
- `overview-{1440,390}-dark-empty.png` / `traffic-card-*-empty.png`：空数据
  不画累计线；
- `packages-{1440,390}-{dark,light}.png`：套餐页首屏；
- `packages-grid-1440-{dark,light}.png`：两栏卡片近景（底部对齐、事件卡内滚动）；
- `packages-390-{dark,light}-bottom.png`：390 单列滚到底（自然高度、无卡内滚动）。

**English**: Acceptance screenshots and readings for this member-portal pass.
The cumulative line sums `down + up` per day with a 0 / mid / total right
axis; upload bars are now a solid `primary/30` fill; the package columns
share a bottom edge, and the 50 recent events scroll inside the right card.

Generated: 2026-11-30T16:07:46.659Z
Checks: 74/74 passed
