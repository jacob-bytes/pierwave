# 详情页底部 7 天条 / Detail-page 7-day strip

中文：详情页 `/status/:id`「可用性明细」卡片底部原来只有 7 个日格，标签是
「近 7 天」。现在它与卡片底部点阵使用同一份 `availabilityStripModel`：

- 新后端有 `buckets_7d_6h` 时优先使用 6 小时段：最近 7 个 UTC+8 业务日 ×
  4 段 = **28 格**，每天 4 格，天与天之间 **2px**、段与段之间 **1px**；
- 每格 `title` 与卡片一致：`12/05 06:00–12:00 · 在线 83.3%`（段内比例截断到
  1 位小数）；段内无采样写 `12/02 06:00–12:00 · 无数据`，整段缺失写 `无数据`；
- 标签改成「近 7 天 · 每 6 小时」；390 宽度不足时整条换行（标签一行、点阵
  一行），点阵本身是 `grid`，不会被拆成两行；
- 旧后端没有 `buckets_7d_6h` 时回退 `buckets_7d` 的 **7 个日格**，保留原来的
  日 title（`2026-12-01 · 98.13%` /「无采样」）、斜线灰格与 `sr-only` 列表；
- 两个字段都没有时**整条隐藏**，卡片底部不留空条（与旧行为一致）。

English: The detail page's "Availability details" card used to show only seven
daily cells under the label "Last 7 days". It now shares
`availabilityStripModel` with the server-card strip:

- With `buckets_7d_6h`, it renders the last seven UTC+8 business days as four
  six-hour segments each — **28 cells**, four per day, **2px** between days and
  **1px** between segments;
- Every cell's `title` matches the card: `12/05 06:00–12:00 · 83.3% online`
  (segment ratios truncate to one decimal). A segment without samples reads
  `12/02 06:00–12:00 · no data`; a missing segment reads `No data`;
- The label becomes "Last 7 days · every 6 hours"; at 390 the whole row may wrap
  (label on one line, strip on the next), but the strip itself stays one grid and
  is never split;
- An old backend without `buckets_7d_6h` falls back to the **seven daily cells**
  from `buckets_7d`, keeping the original daily titles
  (`2026-12-01 · 98.13%` / "No samples"), the striped unknown cell and the
  `sr-only` list;
- When neither field exists, the strip is **hidden completely** — no empty bar is
  left at the bottom of the card.

## 回退策略 / Fallback strategy

| 后端字段 / Backend fields | 详情页点阵 / Detail strip | 说明 / Why |
|---|---|---|
| `buckets_7d_6h` 有 ≥1 项 | 28 格，`data-source="buckets_7d_6h"`，标签「近 7 天 · 每 6 小时」 | 与卡片同粒度，title 带 `12/05 06:00–12:00` |
| 只有 `buckets_7d` | 7 格，`data-source="buckets_7d"`，标签「近 7 天」 | 保留真实日可用率与原有日 title / sr 列表；不把日值复制成 4 段 |
| 两者都没有 | 整条隐藏（DOM 里没有 `[data-slot="detail-days"]`） | 旧行为；卡片底部不为空条留高度 |

优先级和格数来自 `web/src/lib/publicStatus.ts` 的 `availabilityStripModel()`；
详情页只在 `source === "none"` 时整条隐藏，这一点和卡片（画 28 个灰格）不同。

Priority and cell counts come from `availabilityStripModel()` in
`web/src/lib/publicStatus.ts`. The detail page hides the whole strip when
`source === "none"`, unlike the card (which draws 28 gray cells).

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `detail-1440-{light,dark}.png` | 新后端 28 段整页 / full page with 28 segments |
| `detail-390-{light,dark}.png` | 390 窄屏整页 / 390 full page |
| `detail-390-light-en.png` | 英文标签换行验证 / English label wrapped at 390 |
| `detail-legacy-{1440,390}-{light,dark}.png` | 旧后端 7 格回退整页 / legacy seven-day fallback |
| `detail-hidden-390-light.png` | 两个字段都没有时整条隐藏 / strip hidden |
| `days-1440-light.png` | 点阵特写（新后端 28 段）/ strip close-up (28 segments) |
| `days-390-dark.png` | 点阵特写（390 暗色）/ strip close-up (390 dark) |
| `report.json` | 202 条断言、几何、读数与 title / 202 checks, geometry, readings, titles |

## 怎么跑 / How to run

```bash
# 1) 构建 / build
make web-build

# 2) 断言 + 截图（自起静态服务器，不启动后端、不写数据库）
#    assertions + screenshots (self-hosted static server; no backend, no database)
node web/scripts/shots-status-detail-days.mjs
```

数据由 Playwright 拦截 `GET /api/v1/public/status` 与
`GET /api/v1/public/status/:id` 注入；节点名、日期、段起点与百分比都是 fixture。
其它 `/api/v1/*` 返回 404，与公开页面对旧后端的降级路径一致。

Fixtures are injected by intercepting `GET /api/v1/public/status` and
`GET /api/v1/public/status/:id`. Node names, dates, segment starts and
percentages are fixtures. Other `/api/v1/*` routes return 404, matching the
page's old-backend fallback path.

## 读数 / Readings

中文：

- **28 格等宽**：1440 下点阵 782px、每格 **26.75px**；390 中文下点阵 232px、
  每格 **7.09–7.11px**（宽度差 ≤ 0.02px）。390 英文标签更长，整条换成两行：
  标签一行、点阵占满 326px，每格 **10.45–10.47px**，仍是一整条。
- **间隙**：天与天 **2px × 6 组**，段与段 **1px × 21 段**（1440 / 390 实测一致）。
- **1 小时离线**：12/05 06–12 段为 `5/6 = 83.333…%`，title
  `12/05 06:00–12:00 · 在线 83.3%`；色阶 `down`，其余 25 格 `ok`。
- **无采样**：整段缺失的格子 title 是 `无数据`；段内无采样是
  `12/02 06:00–12:00 · 无数据`；两格都是 `unknown`，不写成 0%。
- **旧后端**：只有 `buckets_7d` 时 7 格、每天 1 格，title 分别是
  `2026-12-01 · 98.13%`、`2026-12-02 · 无采样`、`2026-12-03 · 94%`；sr 列表
  7 项同步保留。
- **隐藏**：两个字段都没有时 DOM 里没有 7 天条，390 页面高度比 28 段时少
  约 25px。
- **sr 列表**：28 段模式 28 项，日格模式 7 项；格子和列表使用同一份 title，
  屏幕阅读器读到的日期 / 比例与 hover 完全一致。
- **无溢出**：1440 / 390、亮 / 暗全部满足 `scrollWidth === clientWidth`；
  点阵左右边界都在卡片内容区内。

English:

- **Equal-width cells**: at 1440 the strip is 782px and every cell is
  **26.75px**; at 390 (Chinese) it is 232px with **7.09–7.11px** cells (spread
  ≤ 0.02px). The longer English label wraps at 390: label on one line, the
  strip takes the full 326px on the next, with **10.45–10.47px** cells — still a
  single strip.
- **Gaps**: **2px × 6** between days and **1px × 21** between segments at both
  widths.
- **One offline hour**: the 12/05 06–12 segment is `5/6 = 83.333…%`, title
  `12/05 06:00–12:00 · 在线 83.3%`, tone `down`; the other 25 cells are `ok`.
- **No samples**: a missing segment titles as `无数据`; an empty segment titles
  as `12/02 06:00–12:00 · 无数据`. Both are `unknown`, never 0%.
- **Legacy backend**: with only `buckets_7d` there are seven cells, one per day;
  titles are `2026-12-01 · 98.13%`, `2026-12-02 · 无采样`,
  `2026-12-03 · 94%`, and the `sr-only` list keeps its seven entries.
- **Hidden**: with neither field the strip is absent from the DOM; the 390 page
  is about 25px shorter than the 28-segment version.
- **sr list**: 28 entries in segment mode and 7 in daily mode. Cells and list
  items share the same title, so screen readers hear the same date/ratio as the
  hover tooltip.
- **No overflow**: `scrollWidth === clientWidth` at 1440 / 390 and light / dark;
  the strip stays inside the card content box.

## i18n

新增键（中英同步）/ New keys (both locales):

| Key | 中文 / zh-CN | English |
|---|---|---|
| `publicStatus.detail.last7Days6h` | 近 7 天 · 每 6 小时 | Last 7 days · every 6 hours |
| `publicStatus.detail.segmentAvailabilityAria` | 近 7 天可用率，每 6 小时一格 | 7-day availability, one cell per 6 hours |

旧后端回退仍用 `publicStatus.detail.last7Days` 与
`publicStatus.detail.dayAvailabilityAria`；6 小时段的 title 复用卡片已有的
`publicStatus.server.dayTitle` / `dayNoSampleTitle`，保证同一段落在卡片和详情页
文案逐字一致。The legacy fallback still uses `publicStatus.detail.last7Days` and
`publicStatus.detail.dayAvailabilityAria`; segment titles reuse the card's
`publicStatus.server.dayTitle` / `dayNoSampleTitle` so the same segment reads
identically on both surfaces.
