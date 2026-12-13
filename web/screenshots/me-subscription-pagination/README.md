# 订阅节点分页 / Subscription node pagination

中文：`/me/subscription` 在 260 个节点规模下的节点分页验收。脚本
`web/scripts/shots-me-subscription-pagination.mjs` 用 Playwright 拦截
`/api/v1/me/summary`，不依赖主控 / 数据库。

English: Browser acceptance for node pagination on `/me/subscription` at 260
nodes. The script `web/scripts/shots-me-subscription-pagination.mjs` mocks
`/api/v1/me/summary` with Playwright; no controller or database is required.

## 机制 / Mechanism

- 订阅页首次请求 `/api/v1/me/summary?nodes_limit=100&nodes_offset=0`，只取
  100 个节点；底部 `已加载 100 / 260 个节点` + `加载更多（剩余 n 个）`；
- 「加载更多」按 `nodes_next_offset` 依次请求 `nodes_offset=100`、`200`，
  追加到现有列表；全部加载后显示 `已全部加载`；
- 徽章 / 「共 n 个节点」显示 `nodes_total`（总数），筛选计数仍只统计已加载
  的节点；
- 磁贴样式、协议 chips、搜索 / 排序、在线状态 / 24h 延迟 / 可用率保持原样；
- 其它 `/me` 页面（概览、转发、套餐）仍调用不带参数的 `useMeSummary()`，
  拿到完整数组；概览资源卡继续显示 260 个节点；
- 旧后端忽略 `nodes_limit` 并回显 `nodes_limit = 0` 时，页面直接使用完整
  数组、不渲染分页页脚，也不会发第二页请求（优雅降级）。

- The subscription page first requests
  `/api/v1/me/summary?nodes_limit=100&nodes_offset=0` (100 nodes), with a
  `Loaded 100 of 260 nodes` footer + `Load more (n left)`;
- “Load more” follows `nodes_next_offset` and appends `nodes_offset=100`, `200`;
  when done it shows `All nodes loaded`;
- The badge / “260 nodes” uses `nodes_total`; the filtered counter still counts
  loaded nodes only;
- Tile layout, protocol chips, search / sort, availability, latency and uptime
  are unchanged;
- Other `/me` pages (overview, forwards, packages) still call `useMeSummary()`
  without parameters and receive the full array; the overview resource card
  still shows 260 nodes;
- A legacy backend that ignores `nodes_limit` (echoes `nodes_limit = 0`) falls
  back to the full array, renders no footer, and makes no second-page request.

## 载荷 / Payload

本地 mock 的同一份 summary，完整 260 节点与 100 节点首页分别是
**38,278 B → 15,198 B（-60.3%）**；真实环境的具体字节数取决于节点字段长度。
首屏 DOM 也从 260 个磁贴降到 100 个。

For the same mocked summary, the full 260-node response is **38,278 B** and the
100-node first page is **15,198 B (-60.3%)**; absolute bytes depend on node field
lengths. First-screen DOM drops from 260 tiles to 100.

## 缓存 key / Cache keys

- 旧行为：`["me","summary"]`（不传参数，完整数组）
- 首页：`["me","summary","page",100,0]`
- 无限列表：`["me","summary","nodes",100]`

分页 key 都在 `["me","summary"]` 前缀下，购买 / 重置后现有的
`invalidateQueries({ queryKey: meSummary })` 会连带刷新分页缓存。

Paged keys live under the `["me","summary"]` prefix, so the existing
invalidation after purchase / reset also refreshes paged caches.

## i18n 键 / i18n keys

新增键同时进了 `zh-CN.ts` 与 `en.ts`：

- `me.nodes.pagination.aria`
- `me.nodes.pagination.loaded`
- `me.nodes.pagination.loadMore`
- `me.nodes.pagination.loadMoreAria`
- `me.nodes.pagination.allLoaded`

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `me-subscription-260-first-1440-{dark,light}.png` | 首屏顶部（订阅卡 + 前几个磁贴） |
| `me-subscription-260-first-1440-dark-pager.png` | 第 100 个磁贴 + `100 / 260` + 加载更多 |
| `me-subscription-260-load-more-1440-dark-pager.png` | 加载更多后 `200 / 260` |
| `me-subscription-260-all-loaded-1440-dark-pager.png` | 全部加载 `260 / 260` + 已全部加载 |
| `me-subscription-260-first-390-{dark,light}{,-pager}.png` | 390 首屏与页脚 |
| `me-subscription-260-load-more-390-{dark,light}-pager.png` | 390 加载更多后 `200 / 260` |
| `me-subscription-from-overview-1440-dark.png` | 从概览切到订阅页：首屏仍是 100 个 |
| `me-overview-full-summary-1440-dark.png` | 概览仍显示完整 260 个节点（旧行为） |
| `me-subscription-legacy-full-1440-dark.png` | 旧后端返回完整数组时的降级态 |

`report.json` 记录 42 条断言、页面 DOM 与 payload 字节数；全部通过后脚本
以 0 退出。

`report.json` records 42 checks plus DOM and payload metrics; the script exits 0
only when every check passes.

## 运行 / Run

```bash
cd web && npm run build
node scripts/shots-me-subscription-pagination.mjs
```

无 Chrome 时跳过浏览器验收；`--check` / `OUT_DIR` 与其它截图脚本一致。
