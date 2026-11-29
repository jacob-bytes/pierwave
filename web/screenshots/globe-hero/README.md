# 页头栅格 + 点阵地球 + 地区 chips 验收 / Hero grid, globe, region chips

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
渐隐区里的 chips 文字最低对比度：暗 **南美洲0/1 5.97:1**、亮
**南美洲0/1 5.5:1**；流量数值 / 单位 / 副行 / delta 最低：暗
**unit 7.13:1**、亮 **delta 4.9:1**。
可见交界处的 3x 特写：`fade-seam-1440-dark.png` / `fade-seam-1440-light.png`。

节点按状态着色（绿 = 全部在线、黄 = 部分离线、红 = 全部离线），
**直径 5–10px**（按台数）、外圈 **2px** 卡片色描边；陆地点阵暗色用
foreground 45%、亮色中性点合成约 #b3b8c4；中性陆地 0.48、有节点国家 0.9，
自转 **0.08 rad/s**（约 78.5 秒一圈），首帧面向节点最多的大洲。悬停给出
国家名、总 / 在线 / 离线、一行状态文字（绿 / 黄 / 红）与最多 3 个节点名，
没有点击行为。
图例收成球右上角的小问号，tooltip 里逐行给出绿 / 黄 / 红三档。

卡片脚注下方新增「地区分布」chips：按大洲聚合，最多 6 枚、按节点数降序，
每枚显示大洲名 + `在线/总数`，底色是状态色的 8%；超过 6 个折成 `+N`；
没有国家代码的节点归到「其他」。chips 是等宽 grid（≥sm 用
`repeat(auto-fit, minmax(96px, 1fr))`）：3 枚时三枚平分整行、右端不留空，
`+N` 占最后一格，390 下固定两列换行。chip 文字向 `--foreground` 混 20%
（暗色提亮 / 亮色压暗），计数取消 80% 透明度，保证渐隐区里仍 ≥4.5:1；
底色（8%）与描边（25%）不变。chips 只读；悬停 / 聚焦才展开该大洲
内的国家明细（最多 8 行，其余 `+N`），不新增下钻。悬停或键盘聚焦某枚
chip 时，右上角地球在 **600ms** 内以 `ease-out` 转到该大洲有节点国家的
**加权中心**（按各国节点数加权，质心取自世界地图数据），自转暂停；该大洲
之外的点阵 / 节点压暗到 **0.45**。移开指针或失焦后恢复自转并取消变暗。
拖动期间 chip 聚焦不生效（拖动优先）。

空数据（`series` 三条数组全 null、没有 24h 采样桶）时，四张迷你图都只画
底部极淡虚线基线；整张卡片只在第一张空图（平均延迟）的右下角写一次
`数据收集中`，其余三列保持纯基线，`aria-label` 与 tooltip 不变。

```
1440（同一套 4 列栅格）
┌─────────────────────────────────────────────────┐┌───────────────┐
│ KPI 卡片：3 列（1010px）+ 向右 56px 渐隐          ││            [?]│
│ 结论 · 四列等分铺满 / 40px 列距 · 脚注             ││ 点阵地球 280px │
│ 地区分布 亚洲 6/8 欧洲 4/4 … +1   ← 58% 后淡出 →  ││               │
└─────────────────────────────────────────────────┘└───────────────┘
              └─ 卡片尾部压住球区左缘 40px（地球本身 17px，无硬线）─┘

390：KPI 卡片满宽（右缘同样渐隐）→ 四块 KPI 堆叠 → 大洲 chips 换行 → 地球 232px 居中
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
Lowest chip-text contrast in the fade: dark **南美洲0/1 5.97:1**, light
**南美洲0/1 5.5:1**; lowest traffic value / unit / total / delta
contrast: dark **unit 7.13:1**, light **delta 4.9:1**.

Nodes are status-coloured (green all online, yellow partially offline, red fully
offline), **5–10px in diameter** by node count with a **2px** card-coloured ring;
the land dot field uses foreground at 45% in dark mode; in light mode the
neutral dots composite to about #b3b8c4. Node-less land sits at **0.48** alpha
while countries with nodes stay at **0.9**; auto-spin is **0.08 rad/s** (about
78.5s per turn) from a first frame facing the busiest continent. Hovering shows
the country name,
total / online / offline, a coloured status line and up to three node names,
with no click. The legend is the small "?" in the globe's top-right corner, whose
tooltip lists the green / yellow / red meanings.

A "Regions" chip row now fills the card's lower blank and aggregates by
continent: at most 6 chips sorted by node count, each showing the continent name +
`online/total` on an 8%-opacity status background; beyond six folds into `+N`;
nodes without a country code fall under "Other". The chips form an equal-width
grid (`repeat(auto-fit, minmax(96px, 1fr))` from `sm`): three chips split the
whole row, `+N` takes the last cell, and 390 wraps to two columns. Chip text is
mixed 20% toward `--foreground` (lighter in dark, darker in light) and the count
drops its 80% opacity so every chip stays at or above 4.5:1 over the fade; the
8% tint and 25% border are unchanged. The chips are
read-only; hovering / focusing one reveals its country breakdown (at most 8 rows,
the rest as `+N`) with no drill-down. Hovering or keyboard-focusing a chip turns
the globe to that continent's **node-weighted centre** in **600ms** with an
ease-out curve and pauses auto-spin; every other continent's dots / nodes dim to
**0.45**. Leaving the chip or blurring resumes the spin and removes the dim.
While dragging, chip focus is ignored (drag wins).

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
| 渐隐区 chips 最低对比度 / chip contrast | 暗 南美洲0/1 5.97:1 / 亮 南美洲0/1 5.5:1 |
| 渐隐区流量最低对比度 / traffic contrast | 暗 unit 7.13:1 / 亮 delta 4.9:1 |
| 交界 ±40px 相邻列色差 / seam adjacent-column delta | 暗 2 / 亮 1（≤2） |
| 国家节点 / country nodes | 13 |
| 陆地点阵 / land samples | 6847 |
| 状态计数 / status counts | 8 green / 2 yellow / 3 red |
| JP（4 台）/ JP (4 nodes) | 半径 4.5px / 标称直径 9px / 取样 8px |
| KR（2 台）/ KR (2 nodes) | 半径 3.5px / 标称直径 7px / 取样 6px |
| HK（1 台）/ HK (1 node) | 半径 2.5px / 标称直径 5px / 取样 4px |
| 大洲 chips / continent chips | 6 + +0 / 0 hidden continents |
| 图例 / legend | 右上角「?」按钮，悬停 tooltip 12px |
| 中性点透明度 / neutral dot alpha | 0.48（合成 59, 59, 62，对比度 1.77:1） |
| 亮区透明度 / lit country alpha | 0.9（亮区对比度 7.34–4.16:1） |
| 自转 / auto-spin | 0.08 rad/s（78.5s / turn） |
| 大洲聚焦 / continent focus | 600ms ease-out → SA（-53.1°, -10.8°），变暗 0.45 |
| 节点对比度 / node contrast | 4.94:1 起 / min |
| 横向溢出 / horizontal overflow | 1440 ≤ 1440 |

Screenshots: 1440 / 390 × light / dark, the 3x `fade-seam-1440-{dark,light}.png`
close-ups of the card→globe seam, one globe hover per status, the "?"
legend tooltip (zh + en), the continent chips row (1440 / 390, light / dark) and
its country-detail hover (1440 light / dark), the English page and the
reduced-motion still. The `focus-before-*` / `focus-after-*` pair shows the
globe angle before and after hovering the chip farthest from the current angle;
`focus-keyboard-*` is the same link driven by keyboard focus. The `empty-*` shots use an all-null series (one
"Collecting data" hint at the first chart's bottom-right); `three-chips-*` /
`three-hero-*` use a three-continent fixture (three equal chips on one row at
1440, two columns at 390). `report.json` holds every assertion and geometry /
pixel reading.

Generated: 2026-11-29T11:32:19.454Z
Checks: 488/488 passed
