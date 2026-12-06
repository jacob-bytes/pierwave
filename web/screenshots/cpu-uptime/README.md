# CPU 指标 + 可用率配色截图 / CPU meter and uptime-colour screenshots

**中文**：这组截图验收两件事：服务器卡的「负载」行改成「CPU」，以及 24h 可用率
图不再整条线按平均值染红 / 黄。由 `node web/scripts/shots-cpu-uptime.mjs` 生成
（先 `cd web && npm run build`）；脚本自己复制 `web/dist` 快照、起静态服务器并
mock `GET /api/v1/public/status`，不需要主控、数据库或真实 Agent。

**English**: These screenshots cover two changes: the server card's “Load” row
becoming “CPU”, and the 24h uptime sparkline no longer inheriting the average
value's red/yellow colour. Regenerate with
`node web/scripts/shots-cpu-uptime.mjs` (run `cd web && npm run build` first); the
script snapshots `web/dist`, starts its own static server and mocks
`GET /api/v1/public/status`, so no master, database or Agent is needed.

## 覆盖 / Coverage

- `cpu-uptime-<width>-<theme>-page.png`：整页，1440 / 390 × 亮 / 暗；
- `cpu-uptime-<width>-<theme>-cards.png`：6 张服务器卡特写（CPU 0 / 45 / 85 /
  97 / 未知 / 离线）；
- `cpu-uptime-<width>-<theme>-uptime-tooltip.png`：24h 可用率大数字 90%（红）+
  悬停 100% 小时的 tooltip；线条 / 面积 / 末端圆点保持中性；
- `report.json`：每次运行的全部实测读数与 192 条断言结果。

**English**: `-page.png` is the whole page (1440 / 390 × light / dark);
`-cards.png` is the six-card close-up (CPU 0 / 45 / 85 / 97 / unknown / offline);
`-uptime-tooltip.png` pins the 90% red headline against the 100% hourly tooltip
while the line/area/end dot stay neutral; `report.json` holds every measured
reading and all 192 checks.

## 实测读数 / Measured readings

| 项目 / Item | 1440 | 390 |
|---|---|---|
| 横向溢出 / horizontal overflow | 1440 / 1440 | 390 / 390 |
| CPU 条 / CPU bar | 139 × 4 px, top 487.39 | 155 × 4 px, top 976.39（首卡） |
| 内存条 / memory bar | 139 × 4 px, top 487.39 | 155 × 4 px, top 976.39 |
| CPU 0% | `0%`，条存在、填充 0 px | 同左 / same |
| CPU 45% | `45%`，`--primary` | 同左 / same |
| CPU 85% | `85%`，`--warning` | 同左 / same |
| CPU 97% | `97%`，`--destructive` | 同左 / same |
| CPU 未知 | `—`，无 `progressbar`，副行 `1 分钟负载 0.66` | 同左 / same |
| 离线服务器 / offline | `—`，副行 `1 分钟负载 0.39` | 同左 / same |
| 可用率大数字 / uptime headline | `90%`，`--destructive` | 同左 / same |
| 可用率线条 / uptime line | `--primary` | 同左 / same |
| 面积渐变 / area gradient | `text-primary` | 同左 / same |
| 末端圆点 / end dot | `--primary` | 同左 / same |
| dip 圆点 / dip dot | 1 个，`--destructive` | 同左 / same |
| tooltip 读数 / tooltip value | `100%`，`--foreground` | 同左 / same |

**中文**：读数来自 headless Chrome（`colorScheme` 亮 / 暗），完整数值见
`report.json`。CPU 条与同行内存条顶端、宽度、4px 高度一致（左右两列，左缘
本来就不同）；CPU 的数值文字始终是前景色（未知时才是 muted），只有填充色随
80 / 95 阈值变化。可用率线条 / 面积 / 末端圆点都是 `--primary`，90% 的红色只
留在大数字与 dip 圆点上；tooltip 里的 `100%` 是前景色。

**English**: Measured in headless Chrome with `colorScheme` light/dark; the full
numbers are in `report.json`. The CPU bar matches the memory bar in the same row
on top edge, width and 4px height (they sit in adjacent columns, so the left
edges differ by design). CPU value text is always foreground (muted only when
unknown); only the fill follows the 80 / 95 thresholds. The uptime line, area
and end dot are `--primary`; the red 90% stays on the headline and the dip dot,
and the tooltip's `100%` uses foreground.

## i18n 键 / i18n keys

| Key | zh-CN | en |
|---|---|---|
| `publicStatus.server.cpu` | `CPU` | `CPU` |
| `publicStatus.server.loadFoot` | `1 分钟负载 {value}` | `1-min load {value}` |

`publicStatus.server.load` / `loadHint` 仍被服务器表格与详情页使用，没有删除。
`/ `publicStatus.server.load` and `loadHint` are still used by the server table
and the detail page; they were not removed.

## 后端字段 / Backend field

公开状态每台服务器新增 `cpu_percent: number | null`（0–100；`null` = 未知，
旧主控不带）。前端把缺失 / `null` 当未知处理，0 是有效读数。
The public-status server payload adds `cpu_percent: number | null` (0–100;
`null` = unknown, absent on older masters). The UI treats missing/`null` as
unknown and keeps 0 as a real reading.
