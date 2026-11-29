# 页头栅格 + 点阵地球 + 地区堆叠条验收 / Hero grid, globe, region stack

**中文**：探针页（`/status`）页头与服务器列表共用同一套栅格
（`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`）。KPI 卡片占
3 列（xl）/ 2 列（lg、sm），再向右多占 **56px**（`lg:-mr-14`），
越过 16px 栏距后**压住球区左缘 40px**（地球本身约 17px）；地球占最后 1 列、定尺 280×280 居中、
宽 **280px**。卡片背景 0–58% 实色，58% → 78%
平滑降到 70% 卡片色，78% → 92% 降到 30%，100% 全透明；1px 边框改由
`::before` 描边并加 60% → 100% 的水平遮罩，右端没有硬线。卡片里的四列
KPI 等分铺满内容宽度，列距 40px，面积图随列宽变长。
地球不套卡片、无边框、无底色，只保留一层 primary 5% 的径向光晕；
`<lg` 时地球落到卡片下方：390 下 232px，`sm` 起 280px。

卡片右缘的像素扫描（1440 亮 / 暗、390 亮 / 暗，隐藏地球后逐列比对）：
1440 最大相邻色差 **0 / 0**，
390 **1 / 0**；
最长连续「1px 边线」**0px**（四档都是 0）。
卡片—地球交界（card.right）±40px 内相邻列最大色差：暗
**2**、亮 **1**（要求 ≤2）。
渐隐区里的大洲标签文字最低对比度：暗 **亚洲9/13 7.03:1**、亮
**大洋 5.23:1**；流量数值 / 单位 / 副行 / delta 最低：暗
**unit 7.13:1**、亮 **delta 4.9:1**。
可见交界处的 3x 特写：`fade-seam-1440-dark.png` / `fade-seam-1440-light.png`。

节点按状态着色（绿 = 全部在线、黄 = 部分离线、红 = 全部离线），
**直径 5–10px**（按台数）、外圈 **2px** 卡片色描边；陆地点阵暗色用
foreground 45%、亮色中性点合成约 #b3b8c4；中性陆地 0.48、有节点国家 0.9，
自转 **0.08 rad/s**（约 78.5 秒一圈），首帧面向节点最多的大洲。悬停给出
国家名 + 状态 Badge（绿 / 黄 / 红）、极淡分隔线、总 / 在线 / 离线与最多
3 个节点名（两列小 tag），没有点击行为。
图例收成球右上角的小问号，tooltip 里逐行给出绿 / 黄 / 红三档。

卡片脚注下方是「地区分布」：标题在最左、标签行在标题右侧同一行，**4px 高**
的大洲堆叠条在标签下方整宽。条按节点数降序排列，每段宽度 = 该大洲节点占比
（误差 ≤1%），段色 = 三档状态的 **fill token**（全在线 success-fill /
部分离线 warning-fill / 全离线 destructive-fill；文字仍用原语义色），段间
**1px** 透明间隙、`rounded-full` 胶囊；没有节点的大洲不进聚合、不占宽度，
没有国家代码的节点归到「其他」。标签与条共用百分比宽度，每个标签**左缘与
对应段严格对齐**：≥10% 显示「大洲名 + 在线/总数」，<10% 显示「状态点 +
简称」（例如「南美」，完整数字进 tooltip），不再只剩一个孤零零的圆点；
390 下标题单独一行、标签行换行，条仍在下方整宽。悬停 / 键盘聚焦某段或
悬停标签时该段提亮、其余段压到 **0.35**，对应标签加粗提亮，tooltip 从
「每个大洲一行」切换成该大洲的国家明细。两种行都是「名称左、数字右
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
│ KPI 卡片：3 列（1010px）+ 向右 56px 渐隐          ││            [?]│
│ 结论 · 四列等分铺满 / 40px 列距 · 脚注             ││ 点阵地球 280px │
│ 地区分布  亚洲 12/13  欧洲 4/4  …  ← 58% 后淡出 →││               │
│ ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰ 4px 条（整宽）      ││               │
└─────────────────────────────────────────────────┘└───────────────┘
              └─ 卡片尾部压住球区左缘 40px（地球本身 17px，无硬线）─┘

390：KPI 卡片满宽（右缘同样渐隐）→ 四块 KPI 堆叠 → 地区分布（标题一行 / 标签换行 / 4px 条）→ 地球 232px 居中
```

**English**: The probe header now shares the server-list grid
(`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`). The KPI card spans
three columns at xl (two at lg/sm) and reaches **56px** further
right (`lg:-mr-14`), crossing the 16px gutter to overlap the globe's left edge
by **40px** into the globe stage (about 17px over the globe
itself); the globe owns the last column at a fixed 280×280, centred, and stays
**280px** wide. The card surface is solid to 58%,
eases to 70% card colour at 78% and 30% at 92%, and is fully transparent at 100%;
its 1px border is now a `::before` stroke masked from 60% to 100%, so the right
end has no hard line. The four KPI tracks split the card's content width evenly
with a 40px gutter, and the area charts stretch with them. The globe keeps no card
surface, border or fill — only the faint 5% primary radial glow; below `lg` it
drops under the card: 232px at 390 and 280px from `sm`.

Right-edge pixel scan (1440 light / dark and 390 light / dark, with the globe
hidden): max adjacent channel delta **0 /
0** at 1440 and
**1 /
0** at 390; the longest run of a 1px
line is **0px** (0 at every viewport). Within
±40px of the card–globe seam the max adjacent-column delta is
**2** dark / **1**
light (target ≤2). The 3x seam close-ups are
`fade-seam-1440-{dark,light}.png`.
Lowest region-label contrast in the fade: dark **亚洲9/13 7.03:1**, light
**大洋 5.23:1**; lowest traffic value / unit / total / delta
contrast: dark **unit 7.13:1**, light **delta 4.9:1**.

Nodes are status-coloured (green all online, yellow partially offline, red fully
offline), **5–10px in diameter** by node count with a **2px** card-coloured ring;
the land dot field uses foreground at 45% in dark mode; in light mode the
neutral dots composite to about #b3b8c4. Node-less land sits at **0.48** alpha
while countries with nodes stay at **0.9**; auto-spin is **0.08 rad/s** (about
78.5s per turn) from a first frame facing the busiest continent. Hovering shows
the country name,
a status Badge, a hairline separator, total / online / offline and up to three
node names in a two-column tag grid, with no click. The legend is the small "?" in the globe's top-right corner, whose
tooltip lists the green / yellow / red meanings.

A "Regions" row fills the card's lower blank and aggregates by continent: the
title sits at far left, the label row shares that line, and one **4px** bar spans
the full width beneath the labels. The bar is sorted by node count, each
segment's width equal to that continent's node share (≤1% error), coloured by the
three-state **fill tokens** (all online success-fill / partially offline
warning-fill / fully offline destructive-fill; text keeps the original semantic
tokens), with **1px** transparent gaps and full-pill radii; continents without
nodes never enter the aggregation and take no width, and nodes without a country
code fall under "Other". Labels share the bar's percentage widths and their left
edges line up with their segments: ≥10% shows `name + online/total`, <10%
shows a status dot plus a short name such as "S. Am." (numbers and the full
name live in the tooltip) instead of a lone dot. At 390 the title gets its own
line, the label row wraps, and the bar stays full width below. Hovering or
keyboard-focusing a segment (or hovering its label) brightens it, dims every
other segment to **0.35**, bolds/brightens its label, and switches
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
| 地球直径 / globe diameter | 280 × 280 px |
| 页头高度 / hero height | 280 px（≤290） |
| KPI 卡片 / KPI card | 1066 × 280 px |
| 页头栅格 / hero grid | 326px 326px 326px 326px + 16px |
| 第 3 张服务器卡右缘 / 3rd server-card right | 1054 px |
| 卡片右缘 / card right | 1110 px（= 第 3 张卡 + 56px） |
| 卡片—地球重叠 / card–globe overlap | 40 px（32–48） |
| 卡片右缘硬线扫描 / right-edge scan | 最大相邻差 0 / 0，最长连续 1px 线 0 / 0 px |
| 渐隐区大洲标签最低对比度 / region-label contrast | 暗 亚洲9/13 7.03:1 / 亮 大洋 5.23:1 |
| 渐隐区流量最低对比度 / traffic contrast | 暗 unit 7.13:1 / 亮 delta 4.9:1 |
| 交界 ±40px 相邻列色差 / seam adjacent-column delta | 暗 2 / 亮 1（≤2） |
| 国家节点 / country nodes | 13 |
| 陆地点阵 / land samples | 6847 |
| 状态计数 / status counts | 8 green / 2 yellow / 3 red |
| JP（4 台）/ JP (4 nodes) | 半径 4.5px / 标称直径 9px / 取样 8px |
| KR（2 台）/ KR (2 nodes) | 半径 3.5px / 标称直径 7px / 取样 6px |
| HK（1 台）/ HK (1 node) | 半径 2.5px / 标称直径 5px / 取样 4px |
| 大洲堆叠条 / continent stack | 6 段，条高 4px、宽 942px；条上标签 6 个（<10% 为「点 + 简称」） |
| 图例 / legend | 右上角「?」按钮，悬停 tooltip 12px |
| 中性点透明度 / neutral dot alpha | 0.48（合成 59, 59, 62，对比度 1.77:1） |
| 亮区透明度 / lit country alpha | 0.9（亮区对比度 7.34–4.16:1） |
| 自转 / auto-spin | 0.08 rad/s（78.5s / turn） |
| 大洲聚焦 / continent focus | 600ms ease-out → SA（-53.1°, -10.8°），变暗 0.45 |
| 节点对比度 / node contrast | 4.94:1 起 / min |
| 横向溢出 / horizontal overflow | 1440 ≤ 1440 |

Screenshots: 1440 / 390 × light / dark, the 3x `fade-seam-1440-{dark,light}.png`
close-ups of the card→globe seam, one globe hover per status, the "?"
legend tooltip (zh + en), the continent stack above/below layout (1440 / 390,
light / dark), its segment and label country-detail hovers, its all-continent
overview and keyboard focus (1440 / 390, light / dark), the breathing status dot
and its reduced-motion still (`headline-breath-*` / `headline-reduced-motion-*`),
a 12-country fixture showing 8 rows + `+4` (`region-overflow-1440-dark.png`),
the English page and the reduced-motion still. The `focus-before-*` / `focus-after-*` pair shows the
globe angle before and after hovering the segment farthest from the current angle;
`focus-keyboard-*` is the same link driven by keyboard focus. The `empty-*` shots use an all-null series (one
"Collecting data" hint at the first chart's bottom-right); `three-regions-*` /
`three-hero-*` use a three-continent fixture (segments keep the 4 : 2 : 2 node
share at both 1440 and 390). `report.json` holds every assertion and geometry /
pixel reading.

Generated: 2026-11-29T12:56:16.515Z
Checks: 595/595 passed
