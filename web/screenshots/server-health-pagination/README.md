# 服务器健康服务端分页 / Server-health server-side pagination

中文：概览「资源状态」在 260 台服务器 / 168 小时规模下的**服务端分页**验收。
脚本 `web/scripts/shots-server-health-pagination.mjs` 用 Playwright 拦截 API，
不依赖主控 / 数据库 / 真实 Agent。

English: browser acceptance for **server-side pagination** of the overview
“server status” view at 260 servers × 168 hours. The script
`web/scripts/shots-server-health-pagination.mjs` mocks the API with Playwright;
no controller, database or Agent is required.

## 机制 / Mechanism

- 首屏发**两个请求**：
  1. `summary_only=1` + **全部**筛选 id → 24h 汇总（`servers: []`，没有
     buckets），只用于 KPI；
  2. 普通请求 + **当前页** id（25 台/页，「加载更多」累计）→ 热力图 / 当前资源；
- 热力图与「当前资源」多序列折线共用同一个数据页；底部
  `已加载 x / 260 台` + `加载更多（剩余 n 台）`，全部加载后显示 `已全部加载`；
- 切换呈现方式（热力图 ↔ 趋势）、服务器筛选都会回到第一页；加载更多按
  `nextServerHealthVisible` 追加下一页并请求累计的 id；
- KPI（24h 在线率 / 异常服务器 / 磁盘最高 / 采样台数）来自 summary-only 的
  全量筛选口径，不随分页变化；
- 「趋势」与热力图共用同一页数据（服务端只下发这一页的桶），所以也只聚合
  已加载的服务器；同一张卡里「加载更多」继续补齐；
- 异常窗口的数据源是**已加载页**（服务端只下发了这些桶），卡底明确写
  `异常窗口仅统计已加载的 x/y 台`；旧主控降级时仍覆盖全量。首屏只挂前 50 条；
- 地图仍传全量选中 id，不随分页缩小；
- **旧主控降级**：忽略 `summary_only` 并返回非空 `servers` 时，前端识别为旧版
  全量快照，回退到「一次取全量、本地切片」；首屏仍只挂 25 行、KPI 全量、
  加载更多本地追加（payload 回到全量，这是旧主控的固有代价）。

- Two requests on the first screen: a `summary_only=1` call with **all**
  filtered ids for the full-scope 24 h KPI (empty `servers`, no buckets), and a
  normal call with the **current page** of ids (25 per page, cumulative) for the
  heatmap and current-resources chart;
- Heatmap and multi-series chart share the same data page; footer shows
  `Loaded x of 260` + `Load more (n left)`, then `All loaded`;
- Switching presentation or the server filter resets to page 1; “load more”
  appends the next page and requests the cumulative ids;
- KPIs (24 h uptime / anomalies / highest disk / sampled count) come from the
  summary-only response over the full filtered scope and do not change with
  pages;
- The trend chart shares the heatmap data page, so it aggregates the loaded
  servers only; “load more” extends it in place;
- The anomaly list is derived from the **loaded page** (only those buckets were
  sent) and says so; the legacy fallback keeps the full list. At most 50 rows
  render;
- The map still receives all selected ids;
- **Old-master fallback**: when the summary request returns a non-empty
  `servers` array (the parameter was ignored), the view treats it as the legacy
  full snapshot and slices locally — 25 rows, full KPI, local “load more”; the
  payload reverts to full, which is the old master’s inherent cost.

## 首屏 payload / First-screen payload

260 台 × 168 小时、每个桶 8 个字段，script 的 mock 全量响应为 **4,507,830 B
（4.51 MB）**；首屏 = summary-only（240 B）+ 首页 25 台（432,740 B）=
**432,980 B**，约 **1/10.41**。加载更多到 50 台时是 865,849 B（按页线性增长）。

With 260 servers × 168 hours, the mock’s full response is **4,507,830 B
(4.51 MB)**. The first screen is the summary-only response (240 B) plus the
25-server page (432,740 B) = **432,980 B**, about **1/10.41**. Loading a second
page costs 865,849 B (linear in pages).

| 场景 / Case | 首屏 / First screen | 全量 / All loaded | 比例 / Ratio |
|---|---|---|---|
| 热力图 DOM（整页） | **5,270**（25 行 × 168 格 = 4,200 格） | **47,024**（260 行 × 168 格） | **8.92×** |
| 响应字节 / response bytes | **432,980** | **4,507,830** | **10.41×** |
| 当前资源图例按钮 / legend buttons | **25** | 260 | 10.4× |

数字来自 `report.json` 的 `metrics`；全量是脚本一路点「加载更多」到 260 台后
测得的同一页面 DOM / 同一份 mock 响应。

Numbers come from `report.json`’s `metrics`. “All loaded” is measured after
clicking “Load more” up to 260 servers, using the same page and the same mock.

## 断言 / Checks

`report.json` 记录 **47 条断言**，包括：

- 两个请求的参数：summary 请求 `summary_only=1` 且不带 `server_ids`（未筛选
  时）/ 带全部 250 个 id（筛选后）；桶请求始终只带当前页 25 个 id；
- summary-only 响应没有 buckets（< 2 KB，且远小于首页响应）；
- 首屏 payload 不到全量的 1/10；加载更多请求累计 50 个 id、响应变大；
- 首屏 25 行 / 4200 格、加载更多 50 行、全量 260 行；
- KPI 显示全量 `260 台有采样` / 筛选后 `250 台有采样`；
- 切换模式、筛选都回到 25 行；
- 异常列表注明只覆盖已加载的 `25/260` 台；旧主控降级时覆盖全量、不显示该提示；
- 旧主控降级：summary 响应仍是全量桶、仍只挂 25 行、KPI 260、加载更多 50 行；
- 1440 / 390、亮 / 暗无横向溢出、无控制台错误。

47 checks in `report.json`, covering request parameters (summary vs page ids),
the KPI response having no buckets, the payload drop, 25 → 50 → 260 rows, the
full-scope KPI text, page reset on mode / filter changes, the old-master
fallback, the anomaly-list scope note, and no overflow or console errors at
1440 / 390 in both themes.

## i18n 键 / i18n keys

新增键同时进了 `zh-CN.ts` 与 `en.ts`：

- `overview.serverHealth.uptimeHintNoWeek`（summary-only 没有 7 天可用率）
- `overview.serverHealth.anomalyHintSummary` / `anomalyHintSummaryNone`
  （24h 汇总没有离线 / 资源拆分）
- `overview.serverHealth.diskHintNoName`（汇总没有最大磁盘服务器名）
- `overview.serverHealth.anomalyLoadedOnly`（异常列表只覆盖已加载页）
- 错误码 `query.server_health_summary_only_invalid`

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `server-health-260-first-1440-{dark,light}.png` | 首屏整页 |
| `server-health-summary-1440-dark.png` | 首屏 KPI（全量 260 台） |
| `server-health-260-first-1440-{dark,light}-card.png` | 热力图首屏 25 行 + 页脚 |
| `server-health-260-first-1440-dark-resource.png` | 当前资源折线：25 个图例 + 页脚 |
| `server-health-260-load-more-1440-dark.png` | 加载更多后 50 行 / 50 × 168 格 |
| `server-health-mode-reset-1440-dark.png` | 趋势 → 热力图后回到 25 行 |
| `server-health-filter-reset-1440-dark{,-card}.png` | 筛选后回到 25 行（总数 250） |
| `server-health-summary-filtered-1440-dark.png` | 筛选后 KPI（全量 250 台） |
| `server-health-old-backend-1440-dark.png` | 旧主控降级：全量桶 + 本地 25 行 |
| `server-health-260-first-390-{dark,light}{,-card}.png` | 390 首屏 |
| `server-health-260-load-more-390-{dark,light}.png` | 390 加载更多 |

## 运行 / Run

```bash
cd web && npm run build
node scripts/shots-server-health-pagination.mjs
```

无 Chrome 时跳过浏览器验收；`--check` / `OUT_DIR` 与其它截图脚本一致。
