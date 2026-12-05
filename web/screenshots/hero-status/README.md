# Hero 状态区截图 / Hero status screenshots

**中文**：这组截图验收探针页 Hero 的「主状态 → 台数比例 → KPI → 迷你图 → 地区分布」层级。
由 `node web/scripts/shots-hero-kpi.mjs` 生成（先 `cd web && npm run build`），脚本自己起静态
服务器并 mock `/api/v1/public/status`，不需要主控或数据库。

覆盖四种状态（正常 / 部分异常 / 全部离线 / 低可用率）× `1440`/`390` × 亮/暗：

- `hero-<state>-<width>-<theme>.png`：Hero 卡片；
- `hero-partial-<width>-<theme>-region.png`：地区条 + 图例特写；
- `hero-partial-1440-<theme>-page.png`：整页；
- `hero-partial-1440-dark-reduced-motion.png`：`prefers-reduced-motion` 下的静态圆点；
- `hero-normal-<width>-light-en.png`：英文文案冒烟（更长的副标在 1440 仍从数字右侧起排）。

脚本同时断言：主状态标签（淡色底 + 图标 + 13px semibold）、8:2:5 分段比例条、
低可用率并入 24h 可用率副标、单位 11px 基线对齐、四张图同高/末点圆点、
图例与条同色、流量副标在右、390 无横向溢出。

**English**: These screenshots verify the public status Hero hierarchy: main status →
node-ratio breakdown → KPIs → sparklines → region distribution. Regenerate with
`node web/scripts/shots-hero-kpi.mjs` (run `cd web && npm run build` first); the script
starts its own static server and mocks `/api/v1/public/status`, so no master or database
is needed.

Four states (normal / partial / all offline / low availability) × `1440`/`390` × light/dark:

- `hero-<state>-<width>-<theme>.png`: the Hero card;
- `hero-partial-<width>-<theme>-region.png`: region bar and legend close-up;
- `hero-partial-1440-<theme>-page.png`: the whole page;
- `hero-partial-1440-dark-reduced-motion.png`: static dots under `prefers-reduced-motion`;
- `hero-normal-<width>-light-en.png`: English copy smoke test (the longer sub-label still starts to the right of the number at 1440).

The script also asserts the main-status label (pale tone + icon + 13px semibold),
the 8:2:5 segmented ratio bar, low availability folded into the 24h uptime sub-label,
11px units on the number baseline, equal chart heights plus end-value dots, legend
swatches matching the bar, the traffic sub-label sitting to the right, and no horizontal
overflow at 390.

## 实测读数 / Measured readings

| 项目 / Item | 1440 | 390 |
|---|---|---|
| 主状态标签 / main status label | 13px, weight 600, pale tone + icon | same |
| 比例条（8:2:5）/ ratio bar | 81.34 / 20.33 / 50.83 px = 53.3% / 13.3% / 33.3% | same |
| KPI 四列左右 padding | 28px | 0（单列，保留卡片 p-4） |
| 数字 / 单位 | number 700, unit 11px, shared baseline | same |
| 迷你图高度 / chart height | 24px, four tops equal | 20px |
| 末点圆点 / end dot | last index 11 (24h: 23), animation none | same |
| 地区间距 / region gap | 20px | 20px |
| 图例色块 / legend swatch | 8px, same ramp alpha as bar | same |
| 独立状态点 / status dot | 6px, `--*-fill` | same |
| 流量副标 / traffic sub-label | 11px, right of 28.8 GB, same line | wraps below as one group |
| 横向溢出 / horizontal overflow | 1440 / 1440 | 390 / 390 |

**中文**：读数为 headless Chrome 在 `hero-status/report.json` 里的实测值（`scrollWidth / viewport`、字体、像素宽高、圆点索引、动画名）。

**English**: Values are measured by headless Chrome and saved in `hero-status/report.json` (`scrollWidth / viewport`, fonts, pixel sizes, dot indexes, animation names).
