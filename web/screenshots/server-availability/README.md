# 服务器卡底部「7 天可用率」点阵 / Server-card 7-day availability strip

中文：卡片右侧写的是 `uptime_7d`、下方标签写「7 天可用率」，但点阵原来用
`buckets_24h`（24 个小时格）。24 小时全部 ≥95% 时整条全蓝，而 7 天平均可能
只有 98.13%，看起来像「全蓝却不是 100%」。现在点阵改为 `buckets_7d` 的
**7 个日桶**，一格一天，与标签、数值说同一段时间；24 小时趋势留在服务器详情页。

English: The card's right side shows `uptime_7d` and the label says "7d uptime",
but the strip used to render `buckets_24h` (24 hourly cells). 24 healthy hours
made the whole strip blue while the 7-day average could be 98.13%, which read as
"all blue should mean 100%". The strip now renders the **seven day buckets**
from `buckets_7d`, one cell per day, so the label, number and cells describe the
same window. The 24-hour trend stays on the server detail page.

## 产物 / Output

| 文件 / File | 内容 / Contents |
|---|---|
| `cards-{light,dark}-{1440,390}.png` | 整页：5 张卡的 7 天点阵 / full page with five cards |
| `card-srv-all-blue-*.png` | 7 天全蓝 + 98.13% / all blue with 98.13% |
| `card-srv-no-data-*.png` | 有日期无采样 + 整天缺失（灰格）/ no-sample day and missing day |
| `card-srv-warn-94-*.png` | 94% 日桶落到 warn / a 94% day at warn |
| `card-srv-down-89-*.png` | 89% 日桶落到 down / an 89% day at down |
| `card-srv-legacy-*.png` | 旧后端没有 `buckets_7d`，仍是 7 个灰格 / old backend, seven gray cells |
| `report.json` | 248 条断言、几何、读数与色阶 / 248 checks, geometry, values and tones |

## 怎么跑 / How to run

```bash
# 1) 构建 / build
make web-build

# 2) 断言 + 截图（自起静态服务器，不启动后端、不写数据库）
#    assertions + screenshots (self-hosted static server; no backend, no database)
node web/scripts/shots-server-availability.mjs
```

数据由 Playwright 拦截 `GET /api/v1/public/status` 注入；节点名、日期与百分比
都是 fixture。其它 `/api/v1/*` 返回 404，与公开页面对旧后端的降级路径一致。

Fixtures are injected by intercepting `GET /api/v1/public/status`. Node names,
dates and percentages are fixtures. Other `/api/v1/*` routes return 404, matching
the page's old-backend fallback path.

## 读数 / Readings

中文：

- **7 格等宽**：1440 下每格 **40.28px**（点阵 294px / 卡片 326px）；
  390 下每格 **44.84–44.86px**（点阵 326px / 卡片 358px）。宽度差 ≤ 0.02px。
- **98.13%**：右侧原文 `98.13%`，色阶 `ok`；7 个日桶全部 `ok`，
  渲染色 = `--primary`（亮色 `rgb(25,60,184)`、暗色 `rgb(91,140,255)`）。
  98.13% 不是 100%，但 7 天每天都 ≥95%，所以 7 格仍是全蓝，语义不再矛盾。
- **94% 日桶**：`2026-12-03 · 在线 94%`，色阶 `warn`，渲染色 = `--warning`
  （亮色 `rgb(172,75,0)`、暗色 `rgb(250,183,42)`）；7 天读数 `94.12%` 同为 warn。
- **89% 日桶**：`2026-12-03 · 在线 89%`，色阶 `down`，渲染色 = `--destructive`
  （亮色 `rgb(215,40,48)`、暗色 `rgb(230,67,67)`）；7 天读数 `89.12%` 同为 down。
- **灰格**：`2026-12-02 · 无数据`（有日期、无采样）与 `无数据`（整天缺失）
  都是 `unknown` 灰格，不画成 0% 红色。
- **旧后端**：缺少整个 `buckets_7d` 时仍是 7 个 `unknown` 灰格，右侧显示 `—`，
  不退回 24 格、也不把「没有数据」写成 0%。
- **390 不溢出**：`scrollWidth = clientWidth = 390`（亮 / 暗一致）。
- **无障碍**：整组 `role="group"`，`aria-label` 为「{name} 的 7 天可用率」；
  7 个单格全部 `aria-hidden="true"`，读屏只播报一次时间范围，不逐格朗读。

English:

- **Seven equal cells**: **40.28px** each at 1440 (294px strip in a 326px card)
  and **44.84–44.86px** at 390 (326px strip in a 358px card); width delta ≤ 0.02px.
- **98.13%**: the value stays `98.13%` with tone `ok`; all seven day cells are
  `ok` and paint with `--primary` (light `rgb(25,60,184)`, dark
  `rgb(91,140,255)`). It is not 100%, but every day is ≥95%, so the seven cells
  stay blue — the apparent contradiction is gone.
- **94% day**: `2026-12-03 · 在线 94%`, tone `warn`, painted with `--warning`
  (light `rgb(172,75,0)`, dark `rgb(250,183,42)`); the 7-day value `94.12%` is warn too.
- **89% day**: `2026-12-03 · 在线 89%`, tone `down`, painted with `--destructive`
  (light `rgb(215,40,48)`, dark `rgb(230,67,67)`); the 7-day value `89.12%` is down too.
- **Gray cells**: `2026-12-02 · 无数据` (dated but no samples) and `无数据`
  (whole day missing) are both `unknown` gray, never painted as 0% red.
- **Old backend**: a missing `buckets_7d` still yields seven `unknown` gray cells
  and `—` on the right; it never falls back to 24 cells or turns "no data" into 0%.
- **No 390 overflow**: `scrollWidth = clientWidth = 390` in both themes.
- **Accessibility**: the strip is one `role="group"` labelled
  "{name} 的 7 天可用率"; every cell is `aria-hidden="true"`, so screen readers
  hear the window once instead of seven numbers.

## i18n

只改 `publicStatus.server` 下与卡片点阵相关的三条文案（中英同步）：

- `availabilityAria`：`{name} 的 24 小时可用率` → `{name} 的 7 天可用率` /
  `24-hour availability for {name}` → `7-day availability for {name}`；
- 新增 `dayTitle`：`{day} · 在线 {percent}%` / `{day} · {percent}% online`；
- 新增 `dayNoSampleTitle`：`{day} · 无数据` / `{day} · no data`；
- 删除只被旧 24 格点阵使用的 `bucketTitle`。

Only the card-strip keys under `publicStatus.server` changed, in both locales:

- `availabilityAria` now says 7-day availability;
- new `dayTitle` and `dayNoSampleTitle` for the per-day `title`;
- the old 24-cell-only `bucketTitle` was removed.
