# 长列表分页 / 增量加载 / Long-list pagination

中文：公开状态页、后台服务器列表、用户列表在 260 / 200 条规模下的分页与
首屏 DOM 验收。脚本 `web/scripts/shots-list-pagination.mjs` 用 Playwright
拦截 API（并注入一条假 WebSocket 推实时速率帧），不依赖主控 / 数据库。

English: Browser acceptance for pagination and first-screen DOM on the public
status page, admin server list and user list at 260 / 200 rows. The script
`web/scripts/shots-list-pagination.mjs` mocks the API with Playwright (and
injects a fake WebSocket rate frame); no controller or database is needed.

## 页大小 / Page sizes

| 列表 / List | 机制 / Mechanism | 每页 / Page size | 页脚 / Footer |
|---|---|---|---|
| 公开状态页 `/status` 卡片 + 列表 | 增量加载 / incremental | **40** | `已加载 x / y 台` + `加载更多（剩余 n 台）` |
| 服务器 `/servers` 表格 + 390 卡片 | 客户端页码 / client pages | **50** | `第 a–b 台，共 n 台` + 上一页 / 页码 / 下一页 |
| 用户 `/users` 表格 + 390 卡片 | 服务端页码 / server pages | **50**（`limit=50&offset=(page-1)*50`） | `第 a–b 个，共 n 个` + 上一页 / 页码 / 下一页 |

筛选 / 搜索 / 分组任一变化都回到第一页；公开页用显式 `resetPaging()`，
后台列表用 render 期间的派生状态同步页码（含浏览器前进后退改 URL）。

翻页时用户页保留上一页的 `total` 以维持页脚，但用骨架遮住上一页行；服务端
返回后一次性替换。用户页与服务器页都会把 `#main-content` 滚回列表顶部。
公开页 / 个人订阅 / 审计日志的「加载更多」在最后一页把焦点交给
`role=status` 的「已全部加载」，不会掉回 `<body>`。
用户页的总页数来自服务端 `total`；旧主控不返回 `total` 时退回
「一次取 200、客户端切 50」，页码行为不变且不白屏。

Any filter / search / group change resets to page 1. The public page calls
`resetPaging()` explicitly; the admin lists sync the page during render (so
browser back/forward also resets). The user page derives page count from the
server `total`; an older controller without `total` falls back to fetching 200
and slicing 50 per page client-side, so navigation still works without a blank
screen.

## 首屏 DOM / First-screen DOM

| 场景 / Case | 之前 / Before | 之后 / After | 比例 / Ratio |
|---|---|---|---|
| 公开页 260 台（整页 DOM） | ≈ 36,000（全量 260 卡） | **4,588**（40 卡） | ≈ 1/7.9（全量实测 28,100，比值 **0.163 ≈ 1/6.1**） |
| 后台服务器 260 行（整页 DOM） | ≈ 19,000 | **4,001**（50 行） | ≈ 21% |

数字来自 `report.json` 的 `metrics`：`public.firstNodes` / `public.allNodes` /
`servers.firstPageNodes`。公开页的「全量」是脚本一路点「加载更多」到 260 台
后测得的同结构 DOM，用来证明首屏确实只挂了约 1/6。

Numbers come from `report.json`: `public.firstNodes` / `public.allNodes` /
`servers.firstPageNodes`. “All” is measured after clicking “Load more” up to
260 cards, so the ratio is self-contained rather than a hard-coded baseline.

## 选择语义 / Selection semantics

服务器列表的批量选择**跨页保留**：表头复选框只对**当前页**生效，已在其它页
选中的服务器不会被清空；批量条显示跨页总数并写明
`跨页保留，切换页码不会清空已选`。取消选择（✕ 或表头取消当前页）只移除对应
范围，不会静默丢已选项。

Server batch selection is **kept across pages**. The header checkbox applies to
the **current page only**; selections made on other pages stay intact. The batch
bar shows the cross-page count and the explicit note “Kept across pages; changing
pages does not clear the selection”. Clearing the current page never silently
drops selections from other pages.

## i18n 键 / i18n keys

新增键同时进了 `zh-CN.ts` 与 `en.ts`：

- `common.pagination.{prev,next,pageAria,currentPageAria}`
- `publicStatus.pagination.{aria,loaded,loadMore,loadMoreAria,allLoaded}`
- `servers.pagination.{range,aria}`
- `users.pagination.{range,aria}`
- `servers.batch.crossPageHint`；`servers.batch.selectAllAria` /
  `selectAllHint` 改成「当前页」语义

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `public-260-first-{1440,390}-dark.png` | 公开页首屏顶部 / top of first screen |
| `public-260-first-footer-{1440,390}-dark.png` | 首屏页脚：40 / 260 + 加载更多 |
| `public-260-load-more-*.png` | 点一次后：80 台；1440/390 均保留滚动位置 |
| `public-260-load-more-footer-{1440,390}-dark.png` | 加载更多后的页脚：80 / 260 |
| `public-260-all-loaded-1440-dark.png` | 一路加载到 260 台 |
| `public-list-{first,load-more}-1440-dark.png` | 列表视图 40 → 80 行 |
| `public-filter-reset-1440-dark.png` | 状态 + 分组 + 搜索叠加后仍从 40 台开始 |
| `public-filter-reset-footer-1440-dark.png` | 筛选后页脚：已加载 40 / 75 台 |
| `public-realtime-1440-dark.png` | WebSocket 速率帧更新后的卡片 |
| `public-footer-1440-light.png` | 亮色页脚 |
| `servers-260-first-{1440,390}-dark.png` | 服务器首屏 50 行 / 50 卡 |
| `servers-260-first-footer-{1440,390}-dark.png` | 服务器页脚 + 页码 |
| `servers-260-page-2-*.png` | 第 2 页 51–100 |
| `servers-260-last-page-1440-dark.png` | 第 6 页 10 行（251–260） |
| `servers-filter-reset-*.png` | 分组筛选后回到第 1 页（共 100 台） |
| `servers-selection-1440-dark.png` | 跨页选择 4 台 + 批量条说明 |
| `servers-highlight-page-3-1440-dark.png` | `?highlight=srv-120` 自动翻到第 3 页 |
| `servers-footer-1440-light.png` | 亮色页脚 |
| `users-200-first-{1440,390}-dark.png` | 用户首屏 50 行 / 50 卡（服务端第 1 页） |
| `users-200-first-footer-{1440,390}-dark.png` | 用户页脚 + 页码 |
| `users-200-last-page-1440-dark.png` | 服务端第 4 页 151–200（`offset=150`） |
| `users-search-reset-1440-dark.png` | 搜索重置到第 1 页（`q=member-01`，10 个匹配） |
| `users-footer-1440-light.png` | 亮色页脚 |

`report.json` 记录 73 条断言与 DOM 指标；全部通过后脚本以 0 退出。

`report.json` records all 73 checks and the DOM metrics; the script exits 0 only
when every check passes.

## 250 台服务器筛选 / 250-server filter

概览的服务器筛选把全部选中 id 原样拼成 `server_ids=a,b,…`，前端没有
200 台上限；主控侧 `MAX_FILTER_SERVERS = 500`（250 / 500 台 200，501 台 400）。

The overview server filter joins every selected id into `server_ids`, with no
200-server cap in the web client; the controller accepts up to 500 ids
(250 and 500 return 200, 501 returns 400).

## 运行 / Run

```bash
cd web && npm run build
node scripts/shots-list-pagination.mjs
```

无 Chrome 时跳过浏览器验收；`--check` / `OUT_DIR` 与其它截图脚本一致。
