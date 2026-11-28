# 公开状态页列表三列：在线时间 / 到期时间 / 续费 / Three list columns: uptime, expiry and renewal

探针页 `/status` 的列表视图从 7 列扩到 **10 列**：在「24h 可用率」与「最后心跳」
之间插入**在线时间**、**到期时间**、**续费**。三列全部复用现有的
`lib/publicStatus.ts` 与 `ServerCard.tsx` 工具，不新增金额 / 日期格式化，
也不改后端契约。

The public status page's list view grows from 7 to **10 columns**: **uptime**,
**expiry** and **renewal** now sit between **24h availability** and **last
heartbeat**. All three reuse the existing helpers in `lib/publicStatus.ts` and
`ServerCard.tsx`; no new money/date formatter and no backend contract change.

```bash
# 1) 构建 & 静态预览 / build and preview the SPA
(cd web && npm run build)
(cd web && npx vite preview --port 4173 --strictPort)

# 2) 断言 + 截图（约 25 秒，无需后端 / 不写库）
BASE_URL=http://localhost:4173 node web/screenshots/status-table-columns/shots.mjs
```

> **数据来源 / Data source.** Playwright 拦截 `GET /api/v1/public/status` 并返回
> fixture；不启动主控、不写数据库。截图里的日期按运行当天（UTC+8）+ N 天生成。
>
> Playwright intercepts `GET /api/v1/public/status` with fixtures, so the script
> needs no controller and never touches the database. Dates are generated as
> today's UTC+8 business day + N days.

## 列与宽度 / Columns and widths

| # | 列 / Column | 宽度 / Width | 内容 / Content |
|---|---|---|---|
| 1 | 节点 / Node | 205px | 状态点 + 名称 + 在线态 |
| 2 | 环境 / Environment | 165px | 发行版 / 虚拟化 · 架构 |
| 3 | 负载 / Load | 82px | `0.44` + `1 分钟平均` |
| 4 | 内存 / Memory | **140px** | 百分比 + 进度条 + `3.2 GB / 8 GB` |
| 5 | 硬盘 / Disk | **140px** | 同上 |
| 6 | 24h 可用率 / Availability | 110px | 百分比 + 1px 色条 |
| 7 | 在线时间 / Uptime | 110px | `13 天 4 小时` / `4 小时` / `—` |
| 8 | 到期时间 / Expires | 110px | `2026-12-25` / `已过期` / `—` / `未公开` |
| 9 | 续费 / Renewal | 160px | `¥268.00 / 月` / `$199.00 / 一次性` / `JPY 1,280.00 每 3 个月` / `—` / `未公开` |
| 10 | 最后心跳 / Last heartbeat | 105px | 相对时间 |

- 内存 / 硬盘从 170 缩到 **140**，负载从 90 压到 **82**，给三列让位；
  表格仍 `table-fixed`，`min-w-[1327px]`。
- 1440 视口下内容区（扣掉卡片 1px 边框）实测 **1350px**，表格 1350px，
  `scrollWidth = clientWidth = 1440`，**没有页面横向滚动**。
- 数值 / 日期 / 金额列都带 `tnum`（`tabular-nums`）；日期 `whitespace-nowrap`。

At 1440 the measured content box is **1350px** (inside the card's 1px border);
the table is 1350px and the page does not scroll horizontally. Memory and disk
shrink from 170 to **140**, load from 90 to **82**, and the table stays
`table-fixed`. Numeric cells use `tnum`; dates never wrap.

## 三列的判定 / How the three cells resolve

### 在线时间 / Uptime

复用 `uptimeParts` + `uptimeLabelKey`（与卡片状态 pill 同一套文案）：

| `uptime_secs` | 渲染 / Rendered |
|---|---|
| `1_137_600`（13 天 4 小时） | `13 天 4 小时` |
| `14_400`（4 小时） | `4 小时` |
| `null` / 负数 / NaN | `—` |

不写「在线 13 天」；列名已经说明这是在线时间。

### 到期时间 / Expiry

复用 `publicBilling`（UTC+8 业务日）与新增的 `expiryColumn`：

- 有合法日期 → 原样显示 `YYYY-MM-DD`（字段本身就是日期字符串，不做时区换算）；
- 7 天内（含今天） → 日期 + `text-warning`；
- 已过期 → `已过期` + `text-warning`，完整日期留在 `title`；
- `null` / 非法日期 → `—`；
- `billing_hidden = true` → `未公开`（muted），**优先于**字段缺失。

### 续费 / Renewal

复用 `publicBilling().price`（已有 `formatPrice`：CNY → `¥`、USD → `$`、
EUR → `€`，未知币种显示代码）与 `billingCycleText`，周期文案由
`renewalPeriodText` 统一：

| 字段 / Fields | 渲染 / Rendered |
|---|---|
| `26800 / CNY / monthly` | `¥268.00 / 月` |
| `99900 / CNY / yearly` | `¥999.00 / 年` |
| `19900 / USD / once` | `$199.00 / 一次性` |
| `128000 / JPY / 3 个月` | `JPY 1,280.00 每 3 个月` |
| `50000 / EUR / 2 年` | `€500.00 每 2 年` |
| 缺价格 / 缺币种 / 缺周期 | `—` |
| `billing_hidden = true` | `未公开` |

价格 0 是合法的「免费」，显示 `¥0.00`，不会被当成缺失。
不做汇率换算；不同币种各显示各的。

## `billing_hidden` / Hidden billing

后端把开关放在顶层 `PublicStatus.billing_hidden`，查询层
`withBillingVisibility` 已合并到每台服务器；表格与卡片都只用
`billingHidden(server)`。

- `true` → 到期列与续费列都写 **`未公开`**，不是 `—`；
- 旧后端不返回该字段 → 按未隐藏处理；
- 后端隐藏时会把账期字段置空；先判 `billingHidden` 才不会把「主动隐藏」
  误读成「没有配置」。

`—` 只表示**确实没有配置**；两者在截图里可以并排对照。

## 390 卡片 / The 390 card view

卡片视图**不改版**：三项本来就在既有版式里 ——

- 在线时间：标题行右侧状态 chip（`在线 13 天 4 小时`）；
- 到期：账期组 `27 天后到期` / `已过期`（warning）；
- 续费：账期组 `¥268.00 / 月` / `$199.00 / 一次性` / `JPY 1,280.00 / 3 个月`；
- 隐藏：`未公开`（带划掉的眼睛图标）。

390 下页面 `scrollWidth = clientWidth = 390`，不新增横向滚动。
列表视图在 390 仍是**卡片内部**横向滚动（`overflow-x-auto`），页面本身不滚动；
`list-columns-*-390.png` 是滚到最右、露出三列的证据。

The card view is unchanged: uptime stays in the status chip, expiry and renewal
stay in the existing billing group, and hidden billing still reads “Not public”.
At 390 the page itself never overflows; the list view keeps its inner
`overflow-x-auto` scroll (captured scrolled to the right in
`list-columns-*-390.png`).

## 截图 / Screenshots

| 文件 / File | 内容 / Contents |
|---|---|
| `list-full-{dark,light}-1440.png` | 十列全量：未来到期、今天到期、已过期、临近到期、字段缺失之外的完整对照、单台隐藏 |
| `row-expired-{dark,light}-1440.png` | 已过期行的特写（`已过期` + warning） |
| `list-missing-{dark,light}-1440.png` | 逐项缺字段：`—` 降级，不出现 0 / 空串 |
| `list-hidden-{dark,light}-1440.png` | 顶层 `billing_hidden = true`：到期 / 续费都写 `未公开` |
| `cards-full-{dark,light}-390.png` | 390 卡片：状态 chip 的在线时间 + 账期组的到期 / 续费 |
| `cards-hidden-{dark,light}-390.png` | 390 卡片：隐藏时写 `未公开`，不是 `未配置` |
| `list-columns-{dark,light}-390.png` | 390 列表滚到最右，露出三列 + 最后心跳；页面不溢出 |
| `report.json` | 22 条检查、几何（列宽 / 溢出）与 fixture 日期 |

## 断言与实测 / Checks and measurements

`report.json` 每次运行重新生成，22 条检查全部通过：

1. 表头正好十列，顺序为 节点 → 环境 → 负载 → 内存 → 硬盘 → 24h 可用率 →
   在线时间 → 到期时间 → 续费 → 最后心跳；
2. 三列内容：`13 天 4 小时` / `4 小时` / `—`；`2026-12-25`（`YYYY-MM-DD`）；
   `¥268.00 / 月`、`¥999.00 / 年`、`$199.00 / 一次性`、
   `JPY 1,280.00 每 3 个月`、`€500.00 每 2 年`；
3. 已过期 → `已过期` + `data-expiry-tone="warning"`；7 天内到期 → 日期 + warning；
   其余 muted；
4. 1440：`documentElement.scrollWidth (1440) = clientWidth (1440)`，
   表格 wrapper `scrollWidth = clientWidth = 1350`，`table-layout: fixed`；
5. 缺字段：到期 / 续费 / 在线时间逐项 `—`，且不出现 `0` 或空串；
6. `billing_hidden`：列表两列与卡片都写 `未公开`，不出现 `未配置`；
7. 390 卡片：`scrollWidth = clientWidth = 390`，香港卡同时出现在线时间、
   `27 天后到期`、`¥268.00 / 月`，洛杉矶卡出现 `已过期`；
8. 390 列表：页面不溢出，wrapper 内部可滚动；
9. 整行点击 → `/status/srv-hk`；聚焦后按 Enter 也进入详情。

几何 / Geometry（dark 与 light 相同）：

```json
{
  "page": { "scrollWidth": 1440, "clientWidth": 1440 },
  "table": { "wrapperClientWidth": 1350, "scrollWidth": 1350, "width": 1350 },
  "columns": [209, 168, 83, 142, 142, 112, 112, 112, 163, 107]
}
```

## 测试 / Tests

- `npm test`：**1541 pass**（基线 1533 + 新增 8 个用例），0 fail；
- `npx tsc -b --noEmit`、`npm run build` 通过；
- 新增 / 更新：

`web/src/lib/publicStatus.test.mjs`

- `expiryColumn`：27 天（muted）、7 天边界（soon）、今天（soon）、
  已过期（expired）、`null` / 空串 / 非法日期返回 `date: null`；
- `renewalColumn`：价格与周期复用 `publicBilling` / `billingCycleText`；
  缺价格、缺币种、负价格、缺周期都只让对应项为 null；0 元有效；
- `renewalPeriodText`：`/ 月`、`/ 年`、`/ 一次性`、`每 3 个月`、`每 2 年`；
- i18n：三个表头与 `everyMonths` / `everyYears` 中英成对。

`web/src/lib/statusTable.test.mjs`

- 十列 / 顺序 / 三列宽度（205 / 165 / 82 / 140 / 140 / 110 / 110 / 110 / 160 / 105）
  与 `min-w-[1327px]`、`table-fixed`、wrapper `overflow-x-auto`；
- 在线时间复用 `uptimeParts` + `uptimeLabelKey`、`—` 回退、没有「在线」前缀；
- 到期复用 `expiryColumn`、`已过期`、`text-warning`、`whitespace-nowrap`；
- 续费复用 `renewalColumn` + `renewalPeriodText`、`count > 1` 分支；
- `billingHidden` 优先于字段缺失；
- 整行点击 / Enter / 忽略可交互后代保持原样；
- 390 卡片仍走 `ServerCard`，不重做既有三项。

## 未改动 / Out of scope

- 后端、`crates/`、数据库 schema：未改；
- 卡片版式：未重做；
- 金额 / 日期 / 周期格式化：全部复用既有函数，没有新增汇率换算；
- 不提交、不发版。
