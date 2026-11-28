# 页头栅格 + 点阵地球 + 地区 chips 验收 / Hero grid, globe, region chips

**中文**：探针页（`/status`）页头与服务器列表共用同一套栅格
（`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`）。KPI 卡片占
3 列（xl）/ 2 列（lg、sm），地球占最后 1 列；1440 下卡片右缘与第 3 张服务器卡
右缘对齐（误差 ≤1px），地球宽 **326px**。
卡片里的四列 KPI 等分铺满内容宽度，列距 40px，面积图随列宽变长。
地球不套卡片、无边框、无底色，只保留一层 primary 3–4% 的径向光晕；
`<lg` 时地球落到卡片下方，宽度最多 340px。

节点按状态着色（绿 = 全部在线、黄 = 部分离线、红 = 全部离线），
**直径 4–9px**（按台数）、外圈 **2px** 卡片色描边；陆地点阵暗色用
foreground 45%、亮色约 #9aa0ad，点半径略增。悬停给出国家名、总 / 在线 /
离线、一行状态文字（绿 / 黄 / 红）与最多 3 个节点名，没有点击行为。
图例收成球右上角的小问号，tooltip 里逐行给出绿 / 黄 / 红三档。

卡片脚注下方新增「地区分布」chips：按大洲聚合，最多 6 枚、按节点数降序，
每枚显示大洲名 + `在线/总数`，底色是状态色的 8%；超过 6 个折成 `+N`；
没有国家代码的节点归到「其他」。chips 只读；悬停 / 聚焦才展开该大洲内的
国家明细（最多 8 行，其余 `+N`），不新增下钻。

```
1440（同一套 4 列栅格）
┌──────────────────────────────────────────────┐ ┌───────────────┐
│ KPI 卡片：3 列（1010px）                      │ │            [?]│
│ 结论 · 四列等分铺满 / 40px 列距 · 脚注        │ │  点阵地球 326px│
│ 地区分布 亚洲 6/8 欧洲 4/4 … +1               │ │               │
└──────────────────────────────────────────────┘ └───────────────┘
└─ 与下方第 3 张服务器卡右缘对齐 ─┘

390：KPI 卡片满宽 → 四块 KPI 堆叠 → 大洲 chips 换行 → 地球 340px 居中
```

**English**: The probe header now shares the server-list grid
(`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`). The KPI card spans
three columns at xl (two at lg/sm) and the globe takes the last column; at 1440
the card's right edge lands on the third server card's right edge (≤1px) and the
globe is **326px** wide. The four KPI tracks split
the card's content width evenly with a 40px gutter, and the area charts stretch
with them. The globe keeps no card surface, border or fill — only the faint
3–4% primary radial glow; below `lg`
it drops under the card at up to 340px.

Nodes are status-coloured (green all online, yellow partially offline, red fully
offline), **4–9px in diameter** by node count with a **2px** card-coloured ring;
the land dot field uses foreground at 45% in dark mode and roughly #9aa0ad in
light, with a slightly larger dot radius. Hovering shows the country name,
total / online / offline, a coloured status line and up to three node names,
with no click. The legend is the small "?" in the globe's top-right corner, whose
tooltip lists the green / yellow / red meanings.

A "Regions" chip row now fills the card's lower blank and aggregates by
continent: at most 6 chips sorted by node count, each showing the continent name +
`online/total` on an 8%-opacity status background; beyond six folds into `+N`;
nodes without a country code fall under "Other". The chips are read-only;
hovering / focusing one reveals its country breakdown (at most 8 rows, the rest
as `+N`) with no drill-down.

## 读数 / Readings (1440)

| 项目 / Item | 值 / Value |
|---|---|
| 地球直径 / globe diameter | 326 × 326 px |
| 页头高度 / hero height | 326 px |
| KPI 卡片 / KPI card | 1010 × 326 px |
| 页头栅格 / hero grid | 326px 326px 326px 326px + 16px |
| 第 3 张服务器卡右缘 / 3rd server-card right | 1054 px |
| 卡片右缘 / card right | 1054 px |
| 国家节点 / country nodes | 13 |
| 陆地点阵 / land samples | 6847 |
| 状态计数 / status counts | 8 green / 2 yellow / 3 red |
| JP（4 台）/ JP (4 nodes) | 半径 4px / 直径 8px |
| KR（2 台）/ KR (2 nodes) | 半径 3px / 直径 5px |
| HK（1 台）/ HK (1 node) | 半径 2px / 直径 3px |
| 大洲 chips / continent chips | 6 + +0 / 0 hidden continents |
| 图例 / legend | 右上角「?」按钮，悬停 tooltip 12px |
| 点阵对比度 / dot contrast | 4.18:1（旧版 / legacy 3.27:1） |
| 节点对比度 / node contrast | 4.94:1 起 / min |
| 横向溢出 / horizontal overflow | 1440 ≤ 1440 |

Screenshots: 1440 / 390 × light / dark, one globe hover per status, the "?"
legend tooltip (zh + en), the continent chips row (1440 / 390, light / dark) and
its country-detail hover (1440 light / dark), the English page and the
reduced-motion still. `report.json` holds every assertion
and geometry / pixel reading.

Generated: 2026-11-28T17:20:55.839Z
Checks: 267/267 passed
