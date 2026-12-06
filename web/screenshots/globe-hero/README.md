# 页头栅格 + 点阵地球 + 地区堆叠条验收 / Hero grid, globe, region stack

**中文**：探针页（`/status`）页头与服务器列表共用同一套栅格
（`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`）。KPI 卡片占
3 列（xl）/ 2 列（lg、sm），再向右多占 **56px**（`lg:-mr-14`），
越过 16px 栏距后**压住球区左缘 40px**（地球本身约 17px）；地球占最后 1 列、定尺 240×240 居中、
宽 **240px**。卡片背景 0–58% 实色，58% → 78%
平滑降到 70% 卡片色，78% → 92% 降到 30%，100% 全透明；1px 边框改由
`::before` 描边并加 60% → 100% 的水平遮罩，右端没有硬线。卡片里的四列
KPI 前三列等分、流量列 1.18 倍铺满内容宽度，列距 40px，趋势图随列宽变长。
地球不套卡片；球体是一层极淡径向渐变圆盘（亮色中心约 `#EEF1F8` → 透明，
暗色对应低亮色），外缘 1px、约 0.15 透明度的蓝灰描边；**没有光晕、没有呼吸环**。
`<lg` 时地球落到卡片下方：390 下 200px，`sm` 起 240px。
四列 KPI 之间在 ≥md 时各有 1 条 **1px** 的 `border/60` 伪元素竖线（共 3 条，
高度 = 统计区高度，不贯穿标题行 / 地区分布），390 堆叠时完全隐藏。

卡片右缘的像素扫描（1440 亮 / 暗、390 亮 / 暗，隐藏地球后逐列比对）：
1440 最大相邻色差 **0 / 0**，
390 **1 / 0**；
最长连续「1px 边线」**0px**（四档都是 0）。
卡片—地球交界（card.right）±40px 内相邻列最大色差：暗
**1**、亮 **1**（要求 ≤2）。
渐隐区里的大洲标签文字最低对比度：暗 **亚洲9/134 离线1 降级 7.03:1**、亮
**大洋洲1/11 降级 5.47:1**；流量数值 / 单位 / 副行 / delta 最低：暗
**unit 7.13:1**、亮 **unit 5.23:1**。
可见交界处的 3x 特写：`fade-seam-1440-dark.png` / `fade-seam-1440-light.png`。

节点按国家 / 地区聚合，一个国家只画一盏灯：**在线 = 深灰蓝实心**、
**降级 = 同色空心圈**、**离线 = 红色实心**（全图唯一彩色）。同国家多台时
圆点放大到能放下 11px 数字（1 台不写数字）。陆地点阵是中性的：暗色用浅灰蓝、
亮色用 slate 灰，球心透明度 **0.52**、球缘尺寸 **0.55×**，点大小与透明度按
到球心距离余弦衰减，再叠一层左上 → 右下的极轻明暗。自转 **0.08 rad/s**
（约 78.5 秒一圈），首帧面向节点最多的大洲。悬停给出国家名 + 状态 Badge、
极淡分隔线、总 / 在线 / 离线与最多 3 个节点的**名称 / 延迟 / 状态**，
没有点击行为。图例说明入口是「地区分布」第一行行末的 **24px 圆形 `?`**
按钮（ghost、muted 图标、无可见文案），右缘与地区分布行对齐，不再压在地球
点阵上；悬停 / 键盘聚焦才展开 tooltip，逐行给出**实心 = 在线 / 空心 = 降级 /
红点 = 离线**三态。390 同样 24px。

KPI 上方是状态行：**定性标签**（图标 + 一句话：部分节点异常 / 全部正常 /
全部离线，淡色底 + 同色文字）后跟 **分色计数**（`在线 / 降级 / 离线`，
三项计数常驻、含 0）。重做后**没有胶囊外壳、没有分隔线、没有状态点**，
也没有旧的在线占比比例条（DOM 里断言其不存在）；低可用率「N 台可用率偏低」
是「24h 可用率」数字**右侧同行**的 11px muted 副标（warning 小点），
不再作为状态行里的红色徽章。

KPI 下方是「地区分布」，**文字与条彻底分离**：第一行是标题 + 图例
tags（`▢ 亚洲 10/13  ▢ 北美 0/1 3 离线  ▢ 其他 0/1` 这种形态：中性色块 +
名称 + 在线/总数，只有该大洲确有离线 / 降级时追加 `N 离线` / `N 降级`
小字），tag 宽度由内容决定，不再按段宽对齐，390 下自然换行、不压条也不溢出；
第二行才是 **4px 高**、整宽、圆角的堆叠条。条按节点数降序排列，每段宽度 =
该大洲节点占比（误差 ≤1%），段色 = **品牌色阶**（`--primary` 的
0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18，按段序递减；整条不出现红 / 橙），
健康状态只由 tags 的小字和 tooltip 表达，图例里**不再有状态圆点**；
段间 **2px** 背景色缝；没有节点的大洲不进聚合、不占宽度，没有国家代码的节点归到
「其他」。图例 tags 与段双向联动：悬停 tag 高亮对应段，悬停段高亮对应 tag；
键盘聚焦某段时该段提亮、其余段压到 **0.35**，对应 tag 加粗提亮，tooltip
从「每个大洲一行」切换成该大洲的国家明细。两种行都是「名称左、数字右
（tabular-nums）、**3px** 迷你条压在数字下方」，迷你条底槽 `bg-muted`、
按在线比例填充，最多 8 行，其余 `+N`。
段只读，没有点击；悬停或聚焦某段时，右上角地球在 **600ms** 内以
`ease-out` 转到该大洲有节点国家的 **加权中心**（按各国节点数加权，质心取自
世界地图数据），自转暂停；该大洲之外的点阵 / 节点压暗到 **0.45**。移开
指针或失焦后恢复自转并取消变暗。拖动期间段聚焦不生效（拖动优先）。

悬停条本身（不是某一段）时 tooltip 回到「每个大洲一行」；每行都有国旗 /
中性地球、大洲名、`在线/总数` 和一条按在线比例填充的迷你条。fixture 之外
另有一组 12 个亚洲国家的数据，验证明细只画 **8 行**、第 9 个起折成 `+N`
（`region-overflow-1440-dark.png`）。

空数据（`series` 三条数组全 null、没有 24h 采样桶）时，四张迷你图都只画
底部极淡虚线基线；整张卡片只在第一张空图（平均延迟）的右下角写一次
`数据收集中`，其余三列保持纯基线，`aria-label` 与 tooltip 不变。

```
1440（同一套 4 列栅格）
┌─────────────────────────────────────────────────┐┌───────────────┐
│ KPI 卡片：3 列（1010px）+ 向右 56px 渐隐          ││               │
│ 结论 + 最高负载 · 四列等分 / 40px 列距           ││ 点阵地球 240px │
│ 地区分布  ▢ 亚洲 12/13 ▢ 欧洲 4/4 …        ?    ││               │
│ ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰ 4px 条（整宽）      ││               │
└─────────────────────────────────────────────────┘└───────────────┘
              └─ 卡片尾部压住球区左缘 40px（地球本身 17px，无硬线）─┘

390：KPI 卡片满宽（右缘同样渐隐）→ 四块 KPI 堆叠 → 地区分布（标题一行 / 标签换行 / 4px 条）→ 地球 200px 居中
```

**English**: The probe header now shares the server-list grid
(`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`). The KPI card spans
three columns at xl (two at lg/sm) and reaches **56px** further
right (`lg:-mr-14`), crossing the 16px gutter to overlap the globe's left edge
by **40px** into the globe stage (about 17px over the globe
itself); the globe owns the last column at a fixed 240×240, centred, and stays
**240px** wide. The card surface is solid to 58%,
eases to 70% card colour at 78% and 30% at 92%, and is fully transparent at 100%;
its 1px border is now a `::before` stroke masked from 60% to 100%, so the right
end has no hard line. The first three KPI tracks split the card's content width
evenly and the traffic track is 1.18× wide, with a 40px gutter; the trend charts
stretch with them. The globe keeps no card
surface or border. The sphere itself is a faint radial-gradient disc (light
centre roughly `#EEF1F8` → transparent, a low-bright value in dark) with a
1px, ~0.15-opacity slate rim. **No glow and no breathing ring.** Below `lg` it
drops under the card: 200px at 390 and 240px from `sm`.

Right-edge pixel scan (1440 light / dark and 390 light / dark, with the globe
hidden): max adjacent channel delta **0 /
0** at 1440 and
**1 /
0** at 390; the longest run of a 1px
line is **0px** (0 at every viewport). Within
±40px of the card–globe seam the max adjacent-column delta is
**1** dark / **1**
light (target ≤2). The 3x seam close-ups are
`fade-seam-1440-{dark,light}.png`.
Lowest region-label contrast in the fade: dark **亚洲9/134 离线1 降级 7.03:1**, light
**大洋洲1/11 降级 5.47:1**; lowest traffic value / unit / total / delta
contrast: dark **unit 7.13:1**, light **unit 5.23:1**.

Nodes aggregate by country / region: one light per country. **Online = a solid
slate-blue dot**, **degraded = the same colour as a hollow ring**, **offline = a
solid red dot** (the only colour on the globe). A country with more than one node
draws its count in the marker centre at 11px; a single node has no number. The
land field is neutral: light grey-blue in dark mode, slate in light mode, with a
**0.52** centre alpha and **0.55×** radius at the rim; size and opacity fall off
as a cosine of the distance from the sphere centre, plus a very light
top-left → bottom-right light. Auto-spin is **0.08 rad/s** (about 78.5s per
turn) from a first frame facing the busiest continent. Hovering shows the country
name, a status Badge, a hairline separator, total / online / offline and up to
three nodes with **name / latency / status**, with no click. The legend hint is a
**24px round `?`** at the end of the region-distribution row (ghost, muted icon,
no visible copy), right-aligned with that row and no longer over the globe dots.
Hover or keyboard focus opens the tooltip listing **solid = online / hollow =
degraded / red = offline**; it stays 24px at 390.

Above the KPIs sits the status row: a **verdict label** (icon + one sentence:
partly degraded / all normal / all offline, tinted surface + same-hue text)
followed by the **colour-coded counts** (online / degraded / offline, with the
all three counts stay visible even at 0). After the rework there is **no capsule
shell, no separator and no status dot**, and the old online-ratio bar is gone
(asserted absent from the DOM). The "N with low availability" note is now an
11px muted note **beside the uptime percentage on the same baseline** (warning
dot), not a red badge inside the status row.

A "Regions" block fills the card's lower blank and aggregates by continent.
**Text and bar are fully separated**: the first row is the title plus legend tags
(`▢ Asia 10/13  ▢ N. Am. 0/1 3 offline  ▢ Other 0/1`: a neutral swatch + name +
online/total, with an `N offline` / `N degraded` note only when that continent
actually has one), sized by their content and never
aligned to segment widths; at 390 they wrap naturally without covering the bar
or overflowing. The second row is the **4px** rounded, full-width stacked bar,
sorted by node count, each segment's width equal to that continent's node share
(≤1% error), coloured only by the **--primary ramp** (0.85 / 0.65 / 0.5 /
0.38 / 0.26 / 0.18 by node-count rank; no red or orange in the bar). Health stays
in the legend's small notes and in the tooltip — the legend no longer draws
status dots; the bar uses **2px** background-coloured seams;
continents without nodes never enter the aggregation and take no width, and
nodes without a country code fall under "Other". Tags and segments link both
ways: hovering a tag highlights its segment and hovering a segment highlights
its tag. Hovering or keyboard-focusing a segment brightens it, dims every
other segment to **0.35**, bolds/brightens its tag, and switches
the tooltip from one row per continent to that continent's country breakdown;
both row types put the name left, tabular numbers right and a **3px** mini bar
(bg-muted track) directly under the numbers, capped at 8 rows with the rest as
`+N`. Segments are read-only and have
no click; hovering or focusing one turns the globe to that continent's
**node-weighted centre** in **600ms** with an ease-out curve and pauses
auto-spin; every other continent's dots / nodes dim to **0.45**. Leaving the
segment or blurring resumes the spin and removes the dim. While dragging,
segment focus is ignored (drag wins).

Hovering the bar itself (not a segment) returns the tooltip to one row per
continent, each with a flag / neutral globe, the continent name,
`online/total` and a mini bar filled by the online ratio. A separate fixture
with 12 Asian countries proves the breakdown draws only **8 rows** and folds the
rest into `+N` (`region-overflow-1440-dark.png`).

With an all-null series (and no 24h buckets) all four mini charts draw only a
faint dashed bottom baseline. The card writes `Collecting data` once, at the
bottom-right of the first empty chart (latency); the other three stay baseline
only, and `aria-label` / tooltips are unchanged.

## 读数 / Readings (1440)

| 项目 / Item | 值 / Value |
|---|---|
| 地球直径 / globe diameter | 240 × 240 px |
| 页头高度 / hero height | 240 px（= 240） |
| KPI 卡片 / KPI card | 1066 × 240 px |
| 卡片 / 地球底边 / card ↔ globe bottom | 321 / 321 px（差 0） |
| 卡片→工具栏 / card → toolbar | 16 px（mt-4 = 16） |
| 页头栅格 / hero grid | 326px 326px 326px 326px + 16px |
| 第 3 张服务器卡右缘 / 3rd server-card right | 1054 px |
| 卡片右缘 / card right | 1110 px（= 第 3 张卡 + 56px） |
| 卡片—地球重叠 / card–globe overlap | 40 px（32–48） |
| 卡片右缘硬线扫描 / right-edge scan | 最大相邻差 0 / 0，最长连续 1px 线 0 / 0 px |
| 渐隐区大洲标签最低对比度 / region-label contrast | 暗 亚洲9/134 离线1 降级 7.03:1 / 亮 大洋洲1/11 降级 5.47:1 |
| 渐隐区流量最低对比度 / traffic contrast | 暗 unit 7.13:1 / 亮 unit 5.23:1 |
| 交界 ±40px 相邻列色差 / seam adjacent-column delta | 暗 1 / 亮 1（≤2） |
| 顶部口径 / headline counts | 部分节点异常15在线2降级7离线（= 筛选 Tab：全部24 / 在线15 / 离线7 / 异常2）；无胶囊 / 状态点 / 比例条 |
| 四图基线 / chart baseline | top 199 / bottom 227（四图差 0px） |
| 最忙节点 badge / busiest badge | 最高负载未分组-01(1.96) |
| 国家节点 / country nodes | 13 |
| 陆地点阵 / land samples | 6847 |
| 状态计数 / status counts | 7 online / 3 degraded / 3 offline |
| 聚合节点 / aggregated countries | 6 |
| 三态形状 / shapes | 实心 online / 空心 degraded / 红色实心 offline |
| JP（4 台）/ JP (4 nodes) | 半径 7px / 标称直径 14px / 取样 14px |
| KR（2 台）/ KR (2 nodes) | 半径 7px / 标称直径 14px / 取样 13px |
| HK（1 台）/ HK (1 node) | 半径 2.5px / 标称直径 5px / 取样 5px |
| 大洲堆叠条 / continent stack | 6 段，条高 4px、宽 1002px；段色为 --primary 0.85→0.18 品牌色阶（无红 / 橙）；图例 tags 6 个（中性色块 + 名称 + 在线/总数 + 可选「N 离线 / N 降级」，无状态圆点，不按段宽对齐） |
| 图例 / legend | 地区分布第一行行末 24px 圆形 `?`（无可见文案，不压地球），右缘与行对齐；悬停 tooltip 12px |
| 中心点透明度 / centre dot alpha | 0.52（球缘 0.55×，左上光源 ±0.16；合成 106, 109, 116，对比度 3.82:1） |
| 图例三态 / legend | 实心 = 在线 / 空心 = 降级 / 红点 = 离线（中英双语，390 同样 24px） |
| 自转 / auto-spin | 0.08 rad/s（78.5s / turn）；悬停暂停，松手 3000ms 后恢复 |
| 大洲聚焦 / continent focus | 600ms ease-out → SA（-53.1°, -10.8°），变暗 0.45 |
| 节点对比度 / node contrast | 5.26:1 起 / min |
| 横向溢出 / horizontal overflow | 1440 ≤ 1440 |

Screenshots: 1440 / 390 × light / dark, the 3x `fade-seam-1440-{dark,light}.png`
close-ups of the card→globe seam, one globe hover per status, the "?"
legend tooltip (zh + en), the continent stack above/below layout (1440 / 390,
light / dark), its segment and label country-detail hovers, its all-continent
overview and keyboard focus (1440 / 390, light / dark), the three verdicts at
1440 / 390 × light / dark (`headline-{partial,normal,offline}-*`), the
low-availability inline note fixture (`headline-low-*`, beside the uptime
percentage at 390), the static verdict label and its reduced-motion shot
(`headline-static-*` / `headline-reduced-motion-*`),
a 12-country fixture showing 8 rows + `+4` (`region-overflow-1440-dark.png`),
the English page and the reduced-motion still. The `focus-before-*` / `focus-after-*` pair shows the
globe angle before and after hovering the segment farthest from the current angle;
`focus-keyboard-*` is the same link driven by keyboard focus. The `empty-*` shots use an all-null series (one
"Collecting data" hint at the first chart's bottom-right); `three-regions-*` /
`three-hero-*` use a three-continent fixture (segments keep the 4 : 2 : 2 node
share at both 1440 and 390); `all-offline-{viewport,page}-*` show the all-offline
state at 1440 / 390 × light / dark, where the header is the only place the
update time appears (the old note under the hero is gone). `report.json` holds
every assertion and geometry / pixel reading.

Generated: 2026-12-06T12:13:26.815Z
Checks: 1022/1022 passed
