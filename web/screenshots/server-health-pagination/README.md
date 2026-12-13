# 服务器健康分页 / Server-health pagination

中文：概览「资源状态」在 260 台服务器 / 168 小时规模下的客户端分页验收。
脚本 `web/scripts/shots-server-health-pagination.mjs` 用 Playwright 拦截
API，不依赖主控 / 数据库 / 真实 Agent。

English: Browser acceptance for client-side pagination of the overview
“server status” view at 260 servers × 168 hours. The script
`web/scripts/shots-server-health-pagination.mjs` mocks the API with Playwright;
no controller, database or Agent is required.

## 机制 / Mechanism

- 热力图与「当前资源」多序列折线都按 **25 台/页**切片，渲染的是切片后的
  服务器，而不是先挂全量再隐藏；
- 底部 `已加载 x / 260 台` + `加载更多（剩余 n 台）`；全部加载后显示
  `已全部加载`；
- 切换呈现方式（热力图 ↔ 趋势）、资源指标（负载 / 内存 / 硬盘）或服务器
  筛选都会回到第一页；
- KPI 卡片仍取 `/overview/server-health` 的 `summary`（筛选后全量口径），
  不随分页变化；
- 异常窗口只挂前 50 条（卡头徽章仍显示全量条数，超出时注明
  `仅显示前 50 条（共 n 条）`）；地图与 KPI 仍是全量摘要；
- 「趋势」是全部所选服务器的聚合折线，本身没有逐台 DOM，因此不做分页。

- The heatmap and the “current resources” multi-series chart both slice to
  **25 servers per page**; only the slice is rendered, not hidden rows;
- Footer: `Loaded x of 260` + `Load more (n left)`; once all are loaded it
  shows `All loaded`;
- Switching presentation (heatmap ↔ trend), resource metric (load / memory /
  disk) or the server filter resets to page 1;
- KPI cards still use the backend `summary` (full filtered scope) and do not
  change with pages;
- The anomaly-window list renders the first 50 rows (the header badge keeps the
  total and an explicit “showing the first 50 of n” note appears when truncated);
  the map and KPIs remain full summaries;
- “Trend” is one aggregated line over all selected servers; it has no
  per-server DOM, so it is not paginated.

## 首屏 DOM / First-screen DOM

| 场景 / Case | 首屏 / First screen | 全量 / All loaded | 比例 / Ratio |
|---|---|---|---|
| 260 台热力图（整页 DOM） | **5,269**（25 行 × 168 格 = 4,200 格） | **45,689**（260 行 × 168 格） | **8.67×** |
| 当前资源图例按钮 | **25** | 260 | 10.4× |

数字来自 `report.json` 的 `metrics`，全量是脚本一路点「加载更多」到 260 台
后测得的同一页面 DOM。

Numbers come from `report.json`. “All loaded” is measured after clicking
“Load more” up to 260 servers, so the ratio is self-contained.

## Payload / 载荷

本次**不改服务端响应**：`/overview/server-health` 仍返回全部服务器的桶，
payload 暂不变；首屏收益来自 DOM / 布局。后续若服务端支持
`server_ids` 分页或按页返回 buckets，可把 payload 一并降下来。

The server response is unchanged in this iteration: `/overview/server-health`
still returns buckets for every server. The win is DOM/layout only. Once the
backend supports paged `server_ids` or paged buckets, the payload can be
reduced too.

## i18n 键 / i18n keys

新增键同时进了 `zh-CN.ts` 与 `en.ts`：

- `overview.serverHealth.paginationAria`
- `overview.serverHealth.paginationLoaded`
- `overview.serverHealth.paginationLoadMore`
- `overview.serverHealth.paginationLoadMoreAria`
- `overview.serverHealth.paginationAllLoaded`
- `overview.serverHealth.anomalyTruncated`

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `server-health-260-first-1440-{dark,light}.png` | 首屏整页 |
| `server-health-260-first-1440-{dark,light}-card.png` | 热力图首屏 25 行 + 页脚 |
| `server-health-260-first-1440-dark-resource.png` | 当前资源折线：25 个图例 + 页脚 |
| `server-health-260-load-more-1440-dark.png` | 加载更多后 50 行 / 50 × 168 格 |
| `server-health-mode-reset-1440-dark.png` | 趋势 → 热力图后回到 25 行 |
| `server-health-filter-reset-1440-dark{,-card}.png` | 筛选后回到 25 行（总数 250） |
| `server-health-260-first-390-{dark,light}{,-card}.png` | 390 首屏 |
| `server-health-260-load-more-390-{dark,light}.png` | 390 加载更多 |

`report.json` 记录 30 条断言与 DOM 指标；全部通过后脚本以 0 退出。

`report.json` records 30 checks and the DOM metrics; the script exits 0 only
when every check passes.

## 运行 / Run

```bash
cd web && npm run build
node scripts/shots-server-health-pagination.mjs
```

无 Chrome 时跳过浏览器验收；`--check` / `OUT_DIR` 与其它截图脚本一致。
