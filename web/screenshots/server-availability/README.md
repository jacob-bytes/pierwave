# 服务器卡底部「7 天可用率」点阵 / Server-card 7-day availability strip

中文：卡片右侧写的是 `uptime_7d`、下方标签写「7 天可用率」。点阵现在优先用
后端新增的 `buckets_7d_6h`：最近 7 个 UTC+8 自然日，每天 4 个 6 小时段，
固定 **28 格**。每天 4 格，天与天之间 2px、段与段之间 1px；每格颜色仍走
`availabilityTone`，没有采样的段画成灰色。旧后端没有 `buckets_7d_6h` 时回退到
`buckets_7d` 的 **7 个日格**；两个字段都没有时画 **28 个灰格**，点阵永远不会
整条消失，也不会退回 24 小时点阵。

English: The card's right side shows `uptime_7d` and the label says "7d uptime".
The strip now prefers the backend's new `buckets_7d_6h`: the last seven UTC+8
calendar days, four six-hour segments per day, **28 cells** in total. Every day
has four cells, with a 2px gap between days and a 1px gap between segments; each
cell uses `availabilityTone`, and segments without samples stay gray. An old
backend without `buckets_7d_6h` falls back to the **seven day cells** from
`buckets_7d`; when neither field exists, the strip shows **28 gray cells** — it
never disappears and never falls back to the 24-hour strip.

## 回退策略 / Fallback strategy

| 后端字段 / Backend fields | 点阵 / Strip | 说明 / Why |
|---|---|---|
| `buckets_7d_6h` 有 ≥1 项 | 28 格，`data-source="buckets_7d_6h"` | 每格一个 6 小时段，title 带 `12/05 06:00–12:00` |
| 只有 `buckets_7d` | 7 格，`data-source="buckets_7d"` | 保留真实日可用率；不把日值复制成 4 段，避免捏造 6 小时粒度 |
| 两者都没有 | 28 个灰格，`data-source="none"` | 几何与新后端一致，卡片不会塌高或整条消失 |

`availabilityStripModel()` 是纯函数，三种来源的优先级与格数都在
`web/src/lib/publicStatus.ts` 里，单元测试直接覆盖。

`availabilityStripModel()` is a pure function in
`web/src/lib/publicStatus.ts`; the three-source priority and cell counts are
covered directly by unit tests.

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `cards-{light,dark}-{1440,390}.png` | 整页：7 张卡 / full page with seven cards |
| `card-srv-all-100-*.png` | 28 格全部 100% / all 28 cells at 100% |
| `card-srv-seg-833-*.png` | 12/05 06–12 离线 1 小时，段 83.3% / one offline hour in a six-hour segment |
| `card-srv-warn-94-*.png` | 94% 段落到 warn / 94% segments at warn |
| `card-srv-down-89-*.png` | 89% 段落到 down / 89% segments at down |
| `card-srv-no-data-*.png` | 整段缺失 + 段内无采样（3 个灰格）/ missing and empty segments |
| `card-srv-legacy-*.png` | 旧后端只有 `buckets_7d`，回退 7 格 / legacy backend, seven day cells |
| `card-srv-legacy-empty-*.png` | 两个字段都没有，28 个灰格 / no buckets at all, 28 gray cells |
| `report.json` | 498 条断言、几何、读数与色阶 / 498 checks, geometry, values and tones |

## 怎么跑 / How to run

```bash
# 1) 构建 / build
make web-build

# 2) 断言 + 截图（自起静态服务器，不启动后端、不写数据库）
#    assertions + screenshots (self-hosted static server; no backend, no database)
node web/scripts/shots-server-availability.mjs
```

数据由 Playwright 拦截 `GET /api/v1/public/status` 注入；节点名、日期、段起点与
百分比都是 fixture。其它 `/api/v1/*` 返回 404，与公开页面对旧后端的降级路径一致。

Fixtures are injected by intercepting `GET /api/v1/public/status`. Node names,
dates, segment starts and percentages are fixtures. Other `/api/v1/*` routes
return 404, matching the page's old-backend fallback path.

## 读数 / Readings

中文：

- **28 格等宽**：1440 下每格 **9.31–9.33px**（点阵 294px / 卡片 326px）；
  390 下每格 **10.45–10.47px**（点阵 326px / 卡片 358px），远高于 7px 下限。
  宽度差 ≤ 0.02px，28 格不溢出。
- **间隙**：天与天 **2px × 6 组**，段与段 **1px × 21 段**（1440 / 390 实测一致）。
- **100%**：右侧原文 `100%`，色阶 `ok`；28 格全部 `ok`，渲染色 =
  `--primary`（亮色 `rgb(25,60,184)`、暗色 `rgb(91,140,255)`）。
- **1 小时离线**：12/05 06–12 段为 `5/6 = 83.333…%`，title
  `12/05 06:00–12:00 · 在线 83.3%`（截断到 1 位小数）；色阶 `down`，
  渲染色 = `--destructive`；其余 27 段 `ok`，7 天读数 `99.4%`。
- **94% 段**：title `12/05 06:00–12:00 · 在线 94%`，色阶 `warn`，
  渲染色 = `--warning`（亮色 `rgb(172,75,0)`、暗色 `rgb(250,183,42)`）；
  7 天读数 `94%` 同为 warn。
- **89% 段**：title `12/05 06:00–12:00 · 在线 89%`，色阶 `down`，
  渲染色 = `--destructive`（亮色 `rgb(215,40,48)`、暗色 `rgb(230,67,67)`）；
  7 天读数 `89%` 同为 down。
- **灰格**：整段缺失的 title 是 `无数据`；有段起点但没有采样的 title 是
  `12/02 06:00–12:00 · 无数据` / `12/03 06:00–12:00 · 无数据`。三者都是
  `unknown` 灰格，不画成 0% 红色。
- **旧后端回退**：只有 `buckets_7d` 时是 7 个日格（`data-granularity="day"`，
  title 仍是 `2026-12-03 · 在线 94%` 这种日格式），右侧 `96%` 正常显示；
  两个字段都没有时是 28 个 `unknown` 灰格，右侧显示 `—`。
- **390 不溢出**：`scrollWidth = clientWidth = 390`（亮 / 暗一致），
  每格 ≥ 7px 的断言在 390 的四次运行里都通过。
- **无障碍**：整组 `role="group"`，`aria-label` 为
  「{name} 的 7 天可用率，每 6 小时一格」；回退到日格时是
  「{name} 的 7 天可用率，每天一格」。28 个单格全部 `aria-hidden="true"`，
  读屏只播报一次粒度说明，不逐格朗读。

English:

- **28 equal cells**: **9.31–9.33px** each at 1440 (294px strip in a 326px card)
  and **10.45–10.47px** at 390 (326px strip in a 358px card), well above the
  7px floor. Width delta ≤ 0.02px; the 28 cells never overflow.
- **Gaps**: **2px × 6** between days and **1px × 21** between segments
  (measured identically at 1440 and 390).
- **100%**: the value stays `100%` with tone `ok`; all 28 cells are `ok` and
  paint with `--primary` (light `rgb(25,60,184)`, dark `rgb(91,140,255)`).
- **One offline hour**: the 12/05 06–12 segment is `5/6 = 83.333…%`, titled
  `12/05 06:00–12:00 · 在线 83.3%` (truncated to one decimal), tone `down`,
  painted with `--destructive`; the other 27 cells stay `ok` and the 7-day
  value reads `99.4%`.
- **94% segments**: title `12/05 06:00–12:00 · 在线 94%`, tone `warn`,
  painted with `--warning` (light `rgb(172,75,0)`, dark `rgb(250,183,42)`);
  the 7-day value `94%` is warn too.
- **89% segments**: title `12/05 06:00–12:00 · 在线 89%`, tone `down`,
  painted with `--destructive` (light `rgb(215,40,48)`, dark `rgb(230,67,67)`);
  the 7-day value `89%` is down too.
- **Gray cells**: a wholly missing segment is titled `无数据`; a segment with a
  start time but no samples is `12/02 06:00–12:00 · 无数据` /
  `12/03 06:00–12:00 · 无数据`. All three are `unknown` gray, never 0% red.
- **Legacy fallback**: with only `buckets_7d` the strip renders seven day cells
  (`data-granularity="day"`, titles stay in the day format such as
  `2026-12-03 · 在线 94%`) and the right side still shows `96%`. With neither
  field the strip renders 28 `unknown` gray cells and the right side shows `—`.
- **No 390 overflow**: `scrollWidth = clientWidth = 390` in both themes, and
  every cell stays ≥ 7px across the four 390 runs.
- **Accessibility**: the strip is one `role="group"` labelled
  "{name} 的 7 天可用率，每 6 小时一格"; the legacy fallback says
  "{name} 的 7 天可用率，每天一格". All 28 cells are `aria-hidden="true"`, so
  screen readers hear the granularity once instead of 28 numbers.

## i18n

只改 `publicStatus.server` 下与卡片点阵相关的文案（中英同步）：

- `availabilityAria`：`{name} 的 7 天可用率` → `{name} 的 7 天可用率，每 6 小时一格` /
  `7-day availability for {name}` → `7-day availability for {name}, one cell per 6 hours`；
- 新增 `availabilityAriaDaily`：`{name} 的 7 天可用率，每天一格` /
  `7-day availability for {name}, one cell per day`，只用于旧后端日格回退；
- `dayTitle` / `dayNoSampleTitle` 保留：6 小时段的 title 由调用方把 `day`
  换成 `12/05 06:00–12:00`，旧后端日格继续传 `2026-12-03`；
- 本次没有删除键：`dayTitle`、`dayNoSampleTitle` 仍被日格回退使用，
  `availability.unknown` 仍用于整段缺失的 title。没有只被旧实现使用的死键。

Only the card-strip keys under `publicStatus.server` changed, in both locales:

- `availabilityAria` now explains the 6-hour granularity;
- new `availabilityAriaDaily` is used only by the legacy day-cell fallback;
- `dayTitle` / `dayNoSampleTitle` stay: the component passes
  `12/05 06:00–12:00` as `day` for 6-hour cells and `2026-12-03` for legacy
  day cells;
- no key was removed: `dayTitle`, `dayNoSampleTitle` and
  `availability.unknown` are all still used by the fallback path, so there is
  no old-implementation-only key to delete.
