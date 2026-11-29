# 成本 KPI 纯数字 + 币种构成 p1 / Plain cost KPI + currency-mix p1

## 中文

### 改了什么

- **四张成本卡**（总开销 / 本年度总开销 / 未来 12 个月 / 月均开销）的数值改为
  **纯数字金额**：`1,234.56`，不再显示 `CNY` 前缀；仍然千分位、两位小数，
  窄屏也保持单行（`white-space: nowrap`）且不溢出单元格。
- **每张卡标题后新增 `?`**：复用 `ChainKpiCell` 的 tooltip 机制
  （`TooltipProvider` + `Tooltip` + `CircleHelpIcon`）。tooltip 文案：
  「金额单位为人民币（CNY），外币已按汇率折算」。
- **币种构成改为 p1 风格**：环形图 + 中心总额；右侧三列图例
  （色点 / 名称 / 金额 + 百分比）。悬停图例行时对应扇区高亮
  （不透明度 1、外扩 2px），其余扇区淡到 0.1；悬停扇区时对应图例行高亮，
  其余行文字淡化到 0.45。中心金额随悬停切换为该币种折算金额 + 百分比，
  移出恢复「合计」。图例色点与扇区颜色一一对应（悬停时也同步到同一
  透明度），仍然只用 primary 的不透明度梯度，不新增色相；扇区之间保留
  2px 间隙；图例行可 Tab 聚焦，
  聚焦行为等同悬停；无数据时保持原空态。

### 运行

```bash
cd web && npm run build
node screenshots/cost-kpi-pie/shots.mjs
```

脚本自带静态服务器与 API mock，不需要主控或数据库。Mock 数据：五个币种各
一台月付服务器（CNY 100 / USD 120 / EUR 90 / GBP 50 / JPY 2,000），汇率分别
7.2 / 7.8 / 9.1 / 0.048，因此：

- 总额 = **2,217.00**；
- 未来 12 个月 = **26,604.00**；
- 月均 = **2,217.00**；
- 币种构成按折算金额降序：USD 864.00（39%）/ EUR 702.00（32%）/
  GBP 455.00（21%）/ CNY 100.00（5%）/ JPY 96.00（4%）。

### 截图

| 文件 | 内容 |
|---|---|
| `kpi-{light,dark}-{1440,390}.png` | 四格 KPI：亮 / 暗、桌面 / 窄屏；数值无 CNY，每格有 `?` |
| `kpi-tooltip-dark-1440.png` | 中文 `?` tooltip 展开 |
| `kpi-tooltip-en-dark-1440.png` | 英文 `?` tooltip 展开 |
| `pie-{light,dark}-{1440,390}.png` | 环形图 + 中心总额 + 三列图例；亮 / 暗、桌面 / 窄屏 |
| `pie-hover-legend-{1440,390}-{dark,light}.png` | 悬停 EUR 图例行：EUR 扇区高亮，其余淡出，中心切到 EUR |
| `pie-hover-sector-{1440,390}-{dark,light}.png` | 悬停 GBP / EUR 扇区：对应行高亮，其余行文字 0.45 |
| `pie-focus-1440-dark.png` | 键盘聚焦 USD 图例行，行为等同悬停 |
| `page-{light,dark}-{1440,390}.png` | 成本 tab 整页首屏 |
| `empty-dark-1440.png` | 无费用数据时的原空态（不渲染饼图） |
| `report.json` | 运行时读数与断言结果 |

### 运行时读数（`report.json`）

- 四个视口：4 格 KPI；1440 四列一行，390 2×2 两行；
- KPI 数值：`2,217.00` / `2,217.00` / `26,604.00` / `2,217.00`，
  全部匹配 `^\d{1,3}(,\d{3})*\.\d{2}$`，不含 `CNY`；
- 每格 `?` 的 `aria-label` 等于 tooltip 文案；中英文 tooltip 都实际展开并读到；
- `whiteSpace = nowrap`，每个数值 `scrollWidth - clientWidth = 0`；
- 图例悬停 EUR：EUR 扇区 `opacity = 1`、半径比其他扇区大 `2px`，
  其余扇区 `opacity ≤ 0.12`；图例色点与扇区透明度逐行一致；中心
  `EUR / CNY 702.00 / 32%`；
- 扇区悬停 GBP：GBP 行 `opacity = 1`，其余行文字 `opacity = 0.45`；
  中心 `GBP / CNY 455.00 / 21%`；
- 移出后中心恢复 `合计 / CNY 2,217.00`，所有扇区回到基础透明度；
- 键盘聚焦 USD 行：中心 `USD / CNY 864.00 / 39%`，USD 扇区高亮；
- 饼图卡、图例、文档均无横向溢出；页面无 console / page error。

### i18n 键

- `overview.cost.amountUnitHint`：
  - zh-CN：`金额单位为人民币（CNY），外币已按汇率折算`
  - en：`Amounts are in CNY; foreign currencies are converted at the configured rate`

原有的 `overview.cost.total/currentYear/next12/monthly` 与各自的 `*Hint`
保持不变。

## English

### What changed

- The four cost KPI cells (total / this year / next 12 months / monthly
  average) now show a **plain amount** (`1,234.56`) without the `CNY` prefix.
  Thousands separators and two decimals stay; values stay on one line
  (`white-space: nowrap`) and never overflow a cell, including at 390px.
- **Every title has a `?`** using `ChainKpiCell`'s tooltip mechanism
  (`TooltipProvider` + `Tooltip` + `CircleHelpIcon`). Copy:
  “Amounts are in CNY; foreign currencies are converted at the configured
  rate”.
- **Currency mix is p1**: donut plus a centred total, and a three-column legend
  (dot / name / amount + percentage). Hovering a legend row lights its sector
  (opacity 1, +2px radius) and fades the others to 0.1; hovering a sector
  highlights its legend row and fades the other rows' text to 0.45. The centre
  switches to that currency's converted amount + percentage and returns to
  “Total” on leave. Dots and sectors share the same primary-opacity ramp, even
  while hovering (no new hues), sectors keep a 2px gap, legend rows are tabbable
  and focus behaves exactly like hover, and the existing empty state is
  untouched.

### Run

```bash
cd web && npm run build
node screenshots/cost-kpi-pie/shots.mjs
```

The script serves `dist` and mocks every API, so no controller or database is
needed. Five monthly servers, one per currency (CNY 100 / USD 120 / EUR 90 /
GBP 50 / JPY 2,000) at rates 7.2 / 7.8 / 9.1 / 0.048 give:

- total = **2,217.00**;
- next 12 months = **26,604.00**;
- monthly average = **2,217.00**;
- mix sorted by converted amount: USD 864.00 (39%) / EUR 702.00 (32%) /
  GBP 455.00 (21%) / CNY 100.00 (5%) / JPY 96.00 (4%).

### Screenshots

| File | Contents |
|---|---|
| `kpi-{light,dark}-{1440,390}.png` | Four KPI cells, no CNY, each with `?` |
| `kpi-tooltip-dark-1440.png` / `kpi-tooltip-en-dark-1440.png` | Chinese / English tooltip open |
| `pie-{light,dark}-{1440,390}.png` | Donut, centred total and three-column legend |
| `pie-hover-legend-{1440,390}-{dark,light}.png` | Legend hover lights one sector and switches the centre |
| `pie-hover-sector-{1440,390}-{dark,light}.png` | Sector hover highlights its row and fades the other rows |
| `pie-focus-1440-dark.png` | Keyboard focus equals hover |
| `page-{light,dark}-{1440,390}.png` | Full cost tab |
| `empty-dark-1440.png` | Existing empty state (no chart) |
| `report.json` | Runtime readings and assertion results |

### Runtime readings (`report.json`)

- Four viewports: four KPI cells; four columns at 1440 and 2×2 at 390;
- Values `2,217.00` / `2,217.00` / `26,604.00` / `2,217.00`, all matching
  `^\d{1,3}(,\d{3})*\.\d{2}$` and containing no `CNY`;
- Every `?` has the tooltip copy as its `aria-label`; both Chinese and English
  tooltips actually open;
- `whiteSpace = nowrap`, and every value reports
  `scrollWidth - clientWidth = 0`;
- Legend hover on EUR: EUR sector `opacity = 1`, radius exactly `2px` larger
  than the others, all other sectors `opacity ≤ 0.12`, and every dot matches
  its sector; centre reads `EUR / CNY 702.00 / 32%`;
- Sector hover on GBP: GBP row `opacity = 1`, other rows' text `opacity = 0.45`;
  centre reads `GBP / CNY 455.00 / 21%`;
- On leave the centre returns to `合计 / CNY 2,217.00` and every sector returns
  to its base opacity;
- Keyboard focus on the USD row gives `USD / CNY 864.00 / 39%` and lights the
  USD sector;
- No horizontal overflow in the mix card, legend or document; no console or
  page errors.

### i18n keys

- `overview.cost.amountUnitHint`:
  - zh-CN: `金额单位为人民币（CNY），外币已按汇率折算`
  - en: `Amounts are in CNY; foreign currencies are converted at the configured rate`
