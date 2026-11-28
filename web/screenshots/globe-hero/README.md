# 页头点阵地球验收 / Globe-stage hero acceptance

**中文**：探针页（`/status`）页头把点阵地球从 KPI 卡片里移了出来——左侧是满宽的
KPI 卡片，右侧是 **300px** 的地球区域（靠右对齐），
不套卡片、无边框、无底色，只靠一层 primary 3–4% 的径向光晕把球托在页面背景上；
`<lg` 时地球落到卡片下方并居中。球不再把页头撑到 500px 高：页头高度就是球高。
图例收成球右上角的小问号，悬停 / 键盘聚焦才展开，不再常驻一行说明。节点按状态
着色（绿 = 全部在线、橙 = 部分离线、红 = 全部离线），半径随台数 3–8px（直径
6–16px），外圈卡片色描边；悬停给出国家名、总 / 在线 / 离线与最多 3 个节点名，
没有点击行为。

```
≥lg（1028px + 24px + 300px）
┌────────────────────────────────────────────┐  ┌───────────────────────┐
│ KPI 卡片（占满左列 1028px，内容自然高度）     │  │                  [?]  │
│ 结论 · 三列 240px / 48px · 脚注              │  │   点阵地球 300px      │
└────────────────────────────────────────────┘  └───────────────────────┘
                                               [?] 悬停 → 图例 tooltip

<lg
┌──────────────────────────┐
│ KPI 卡片（满宽）           │
└──────────────────────────┘
      点阵地球（min(容器, 300)）+ 右上角 [?]
```

**English**: The probe page header no longer keeps the dot globe inside the KPI
card: the left column is the full-width KPI card and the right column is a
**300px** globe (right-aligned) with no card
surface, no border and no fill — only a 3–4% primary radial glow tucking it onto
the page. Below `lg` the globe drops under the card, centred. The globe no
longer stretches the header to 500px: the header is exactly as tall as the
sphere. The legend is a small "?" in the sphere's top-right corner that expands
on hover / keyboard focus instead of a standing caption. Nodes are
status-coloured (green all online, orange partially offline, red fully offline),
3–8px in radius (6–16px in diameter), ringed in the card colour; hovering shows
the country name, total / online / offline counts and up to three node names,
with no click behaviour.

## 读数 / Readings (1440)

| 项目 / Item | 值 / Value |
|---|---|
| 地球直径 / globe diameter | 300 × 300 px |
| 页头高度 / hero height | 300 px |
| KPI 卡片 / KPI card | 1028 × 229.5 px |
| 页头栅格 / hero grid | 1028px 300px + 24px |
| 国家节点 / country nodes | 13 |
| 陆地点阵 / land samples | 6847 |
| 状态计数 / status counts | 8 green / 2 orange / 3 red |
| JP（4 台）/ JP (4 nodes) | 半径 5px / 直径 10px |
| KR（2 台）/ KR (2 nodes) | 半径 4px / 直径 7px |
| HK（1 台）/ HK (1 node) | 半径 3px / 直径 5px |
| 图例 / legend | 右上角「?」按钮，悬停 tooltip 12px |
| 横向溢出 / horizontal overflow | 1440 ≤ 1440 |

Screenshots: 1440 / 390 × light / dark, one globe hover per status, the "?"
legend tooltip (zh + en), the English page and the reduced-motion still.
`report.json` holds every assertion and geometry / pixel reading.

Generated: 2026-11-28T16:03:13.468Z
Checks: 155/155 passed
