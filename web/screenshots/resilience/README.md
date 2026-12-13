# 前端韧性验收截图 / Front-end resilience screenshots

## 中文

这组截图覆盖公开状态页 / 登录页的 D1–D7 韧性修复，全部由
`web/scripts/shots-resilience.mjs` 用 Playwright 的 `page.route` 注入 mock 生成，
不依赖主控、数据库或真实 Agent。

```bash
cd web
npm run build
node scripts/shots-resilience.mjs          # 写回本目录
OUT_DIR=/tmp/resilience node scripts/shots-resilience.mjs   # 只验证，不写仓库
```

断言结果在同目录 `report.json`（30 项全部通过）。本次读数：

- 卡片抛错：`card-error-boundary` 只有 1 个，另一张正常卡片与页头仍在；
- 登录抛错：`route-error-boundary` 铺满视口，返回按钮落点 `/login`；
- chunk fail：文档导航 2 次（首开 + 自动 reload 1 次），之后保留「刷新页面」；
- WS 半开：状态从 `live` 降为 `fallback`，卡片速率回到 HTTP 快照，并已发起重连；
- 轮询失败：保留 `香港` 搜索词与筛选后的卡片，只出现非阻塞提示条，重试后恢复；
- 无淡入：实时速率更新后仍复用同一 DOM 节点，`value-settle` 运行中动画数为 0；
- 时区：页头显示 `更新于 HH:mm:ss · UTC+8`，可用率 / 延迟 / 资源趋势标题均标注 `UTC+8`；
- 范围过期：1 小时数据末端停在 20 分钟前时，x 轴右端显示 `HH:mm` 而不是「现在」；
  推进 61 秒后切回 1 小时，`metrics?range=1h` 请求数从 1 变为 2（TTL 生效）；
- 7 天刷新：停留在 7 天范围不切走，推进 61 秒后 `metrics?range=7d` 请求数
  从 1 变为 2（活动范围也按 TTL 轮询，不再只拉一次）。

### 主要产物

- `card-error.png`：单卡渲染异常只替换该卡，其余页面正常；
- `login-error.png`：登录页渲染异常的错误边界；
- `chunk-failure.png`：旧标签页 chunk 失效，自动 reload 一次后的兜底；
- `ws-half-open.png`：30 秒无帧的半开连接降级为 HTTP 快照；
- `poll-failure.png` / `poll-failure-recovered.png`：轮询失败保留筛选与搜索，重试恢复；
- `no-fade.png`：实时速率更新后的页面（同一节点、无重播动画）；
- `timezone.png`：公开详情页三处 `UTC+8` 标注；
- `range-stale-edge.png` / `range-refetch.png`：范围数据过期时右端显示最后桶时间，
  以及超过 60 秒 TTL 后重新请求。

已知边界：浏览器 WebSocket 拿不到 ping/pong 事件，30 秒看门狗只能以应用帧
为存活证据；若主控长时间没有速率变化，客户端会周期性重连一次（仍能拿到
全量快照并回退 HTTP，不白屏）。后端若增加 JSON 心跳帧可消除这种重连。

## English

Screenshots for the D1–D7 resilience fixes on the public status page and login page.
All shots are produced by `web/scripts/shots-resilience.mjs` using Playwright
`page.route` mocks; no master, database or real Agent is required.

```bash
cd web
npm run build
node scripts/shots-resilience.mjs          # writes into this directory
OUT_DIR=/tmp/resilience node scripts/shots-resilience.mjs   # verify without writing
```

Assertions live in `report.json` (30/30 passing). Current readings:

- Card crash: exactly one `card-error-boundary`; the other card and the header remain;
- Login crash: a full-viewport `route-error-boundary`; the back link targets `/login`;
- Chunk failure: 2 document navigations (initial load + one automatic reload), then a
  manual “Reload page” button remains;
- WS half-open: status drops from `live` to `fallback`, card rates return to the HTTP
  snapshot, and a reconnect is attempted;
- Transient poll failure: the `香港` search and filtered card are preserved; only a
  non-blocking banner appears, and retry recovers without clearing filters;
- No fade: a realtime rate update reuses the same DOM node and runs zero
  `value-settle` animations;
- Timezone: the header shows `更新于 HH:mm:ss · UTC+8`; availability, latency and
  resource-trend headers are all labelled `UTC+8`;
- Range expiry: with a 1h window ending 20 minutes ago, the x-axis right edge shows
  `HH:mm` instead of “Now”; after advancing 61s and switching back to 1h,
  `metrics?range=1h` requests go from 1 to 2 (the TTL takes effect).

### Artifacts

- `card-error.png` — a single broken card is replaced; the rest of the page still works;
- `login-error.png` — route error boundary on the login page;
- `chunk-failure.png` — old-tab chunk 404 after exactly one automatic reload;
- `ws-half-open.png` — a 30s silent socket falls back to the HTTP snapshot;
- `poll-failure.png` / `poll-failure-recovered.png` — filters and search survive a
  transient polling failure, and retry recovers;
- `no-fade.png` — realtime rate update on the same DOM node, with no replayed animation;
- `timezone.png` — `UTC+8` labels on the public detail page;
- `range-stale-edge.png` / `range-refetch.png` — the last bucket time at the axis edge,
  and a refetch after the 60s range-cache TTL;
- `range-7d-refresh.png` — an active 7d range refetches after the TTL without
  switching away.

Known boundary: browsers do not surface ping/pong frames, so the 30s watchdog can only
use application frames as liveness evidence. If the master has no rate changes for a
long time, the client will reconnect periodically (it still gets a full snapshot and
falls back to HTTP; no blank screen). A JSON heartbeat frame from the backend would
remove that periodic reconnect.
