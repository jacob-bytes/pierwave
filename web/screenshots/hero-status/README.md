# Hero 状态区截图 / Hero status screenshots

**中文**：这组截图验收探针页 Hero 的「主状态 → 台数比例 → KPI → 迷你图 → 地区分布」层级。
由 `node web/scripts/shots-hero-kpi.mjs` 生成（先 `cd web && npm run build`），脚本自己起静态
服务器并 mock `/api/v1/public/status`，不需要主控或数据库。

覆盖四种状态（正常 / 部分异常 / 全部离线 / 低可用率）× `1440`/`390` × 亮/暗，
另加一条 `edge` 数据（前导 / 尾部空数据）用于几何断言：

- `hero-<state>-<width>-<theme>.png`：Hero 卡片；
- `hero-partial-<width>-<theme>-region.png`：地区条 + 图例特写；
- `hero-partial-<width>-<theme>-charts.png`：四张迷你图特写（`-chart-<kind>` 为单图）；
- `hero-partial-1440-<theme>-page.png`：整页；
- `hero-edge-<width>-<theme>.png` / `-charts.png`：前导 / 尾部空数据（不画）；
- `hero-partial-1440-dark-reduced-motion.png`：`prefers-reduced-motion` 下的静态圆点；
- `hero-normal-<width>-light-en.png`：英文文案冒烟（更长的副标仍从数字右侧起排）；
- `report.json`：每次运行的全部实测读数 + 断言结果。

脚本同时断言：主状态标签（淡色底 + 图标 + 13px semibold）、状态行三组元素
（胶囊 / 计数 / 最高负载）的垂直中线、左右边缘对齐（状态胶囊 / 四列 / 地区标题 /
地区条同左缘，地区条右端与最右列图同 x）、数值与副标同行（11px muted、baseline、
truncate + title）、四张图同高/同基线、末端圆点、min–max 缩放（非 0 起点）、
前导/尾部空数据不画、内部缺口 muted 虚线、可用率阶梯线、速率箭头同色、图例无圆点
且有离线/降级小字、`?` 在地区行、390 无横向溢出。所有者要求删除的绿 / 黄 / 红
比例条已从 DOM 与样式中移除。

**English**: These screenshots verify the public status Hero hierarchy: main status →
node-ratio breakdown → KPIs → sparklines → region distribution. Regenerate with
`node web/scripts/shots-hero-kpi.mjs` (run `cd web && npm run build` first); the script
starts its own static server and mocks `/api/v1/public/status`, so no master or database
is needed.

Four states (normal / partial / all offline / low availability) × `1440`/`390` ×
light/dark, plus an `edge` fixture (leading / trailing no-data) for geometry assertions:

- `hero-<state>-<width>-<theme>.png`: the Hero card;
- `hero-partial-<width>-<theme>-region.png`: region bar and legend close-up;
- `hero-partial-<width>-<theme>-charts.png`: all four sparklines (`-chart-<kind>` per chart);
- `hero-partial-1440-<theme>-page.png`: the whole page;
- `hero-edge-<width>-<theme>.png` / `-charts.png`: leading / trailing no-data is not drawn;
- `hero-partial-1440-dark-reduced-motion.png`: static dots under `prefers-reduced-motion`;
- `hero-normal-<width>-light-en.png`: English copy smoke test (the longer sub-label still
  starts to the right of the number);
- `report.json`: every measured reading plus all assertion results.

The script also asserts the main-status label (pale tone + icon + 13px semibold), the
shared vertical centre of the three headline groups (pill / counts / peak-load badge),
edge alignment (status pill / four columns / region title / region bar share the left
edge; the bar's right edge matches the last chart), inline sub-labels (11px muted,
baseline, truncate + title), equal chart height and baseline, end dots, min–max scaling
(not zero-based), no drawing for leading/trailing gaps, muted dashed internal gaps, the
stepped uptime line, rate arrows matching their line colours, a dot-free legend with
offline/degraded notes, the `?` on the region row, and no horizontal overflow at 390.
The green/yellow/red ratio bar the owner asked to delete is gone from the DOM and CSS.

## 实测读数 / Measured readings

| 项目 / Item | 1440 | 390 |
|---|---|---|
| 卡片 / card | 1066 × 204 px | 358 × 433–448 px |
| 左缘 / left edge (status · columns · region · bars) | 60 px | 32 px |
| 右缘 / right edge (region bar · last chart) | 1062 px | 358 px |
| 卡片内容 padding | 16 px（右侧 48 px 让给地球） | 16 px |
| 状态行三组中心 / headline centres (pill · counts · peak) | 109 / 109 / 109 px（差 0） | 109 / 109 / 138 px（badge 换行居中） |
| 地区条 / region bar | 1002 × 4 px, segment gap 2 px, rounded | 326 × 4 px |
| 数值行 / value row | 24 px, four tops = 159 px | 19 / 19 / 44 / 32 px（单列堆叠） |
| 数值 → 图 / value → chart | 16 px | 图在数值右侧，不适用 |
| 两列副标 top / sub top (low) | uptime 170 = traffic 170（数值 top 159 / 159） | uptime 260（数值 253）；traffic 431（换行，允许） |
| 迷你图 / chart height | 24 px, four tops = 199 px | 20 px |
| 末点圆点 / end dots | latency 1 · uptime 1 · rate 2 · traffic 1 | same |
| 前导空数据 / leading gap (partial latency) | path start x = 43.64 / 240（不画） | same |
| 内部缺口 / internal gap | `stroke-dasharray: 3px, 3px`, muted | same |
| 图例色块 / legend swatch | 8 px, same ramp alpha as bar, 0 status dots | same |
| 离线/降级小字 / notes | 亚洲 `2 离线 1 降级`、欧洲 `1 离线`、北美洲 `1 离线 1 降级`、大洋洲 `1 离线` | same, wraps per item |
| `?` 说明入口 / help entry | region row, right 1062, 24 px, not in globe frame | region row, right 358 |
| 横向溢出 / horizontal overflow | 1440 / 1440 | 390 / 390 |

**中文**：读数来自 headless Chrome，完整数值见 `hero-status/report.json`。1440 下
三组状态元素的中心 y 都是 109 px（差 0 px），uptime / traffic 的数值 top 同为
159 px、副标 top 同为 170 px（差 0 px）。390 下状态胶囊与计数中心同为 109 px；
「最高负载」badge 因三组内容合计约 380 px、卡片内容只有 326 px，按既有 390 规则
换到下一行居中（中心 138 px），保留节点名而不是把它截断。若必须三组同行，需要
在 390 隐藏 / 截断节点名或计数标签，请确认取舍。

**English**: Measured by headless Chrome; the full numbers live in
`hero-status/report.json`. At 1440 all three headline groups share centre y = 109 px
(0 px difference), and the uptime/traffic value rows start at 159 px with both
sub-labels at 170 px (0 px difference). At 390 the pill and counts share centre
109 px; the peak-load badge wraps to a second centred line (centre 138 px) because
the three groups need about 380 px while the card content is 326 px. This keeps the
node name intact; forcing one line would hide or truncate it — needs an explicit
trade-off decision.
