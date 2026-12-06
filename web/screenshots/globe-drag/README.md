# 地球三态 / 聚合 / 拖拽验收 / Globe states, aggregation & drag

**中文**：陆地点阵已中性化。初始化时仍把 `worldMapPaths.json` 的每个国家
填进 **1440×720** 离屏 canvas 做归属（只用于「聚焦大洲时压暗其它陆地点」），
但**不再按国家状态整片染色**：所有陆地点统一中性色，球心透明度 **0.52**，
点半径与透明度按到球心距离余弦衰减（球缘 0.55 倍），再叠一层左上 → 右下的
极轻明暗。球体是一层极淡径向渐变圆盘（亮色中心约 `#EEF1F8` → 透明，暗色
对应低亮色），外缘 1px、约 0.15 透明度的蓝灰描边；没有光晕、没有呼吸环。

节点按国家 / 地区聚合，一个国家只画一盏灯：**在线 = 深灰蓝实心**、
**降级 = 同色空心圈**（部分离线或心跳在线但 Xray 停止）、**离线 = 红色实心**
（全图唯一彩色）。同国家多于 1 台时圆点放大并在中央写数量；1 台不写数字。
悬停卡片保留国家名、总 / 在线 / 离线，以及最多 3 个节点的**名称 / 延迟 /
状态**。指针进入球面即暂停自转，移出恢复；拖拽松手 **3000ms** 后才恢复，
悬停或大洲 chip 聚焦期间继续暂停。

**English**: The land dot field is neutral now. On first paint every country
from `worldMapPaths.json` is still rasterised into a **1440×720** offscreen
canvas for attribution (used only to dim other continents on chip focus), but
the land is **no longer tinted by country status**: all land dots share one
neutral colour at **0.52** centre alpha, with radius and opacity falling off as
a cosine of the distance from the sphere centre (0.55× at the rim), plus a very
light top-left → bottom-right light. The sphere gets a faint radial-gradient
disc (light centre roughly `#EEF1F8` → transparent; a corresponding low-bright
value in dark) and a 1px, ~0.15-opacity slate rim. No glow and no breathing
ring.

Nodes aggregate by country / region: one light per country. **Online = a solid
slate-blue dot**, **degraded = the same colour as a hollow ring** (partial
offline, or heartbeat-online but Xray stopped), **offline = a solid red dot**
(the only colour on the globe). Countries with more than one node draw the
count in the marker centre; a single node has no number. The hover card keeps
the country name, total / online / offline counts, and up to three nodes with
**name / latency / status**. Pointer-enter pauses auto-spin and pointer-leave
resumes it; after a drag, auto-spin waits **3000ms**, and stays paused while
hovering or while a continent chip is focused.

## 读数 / Readings

| 项目 / Item | 值 / Value |
|---|---|
| 陆地点阵 / land samples | 6847 |
| 归到国家 / attributed | 6847 |
| 归属计算 / attribution cost | 10.3 ms（一次 / once） |
| 中心陆地点透明度 / centre dot alpha | 0.52（球缘 / rim 0.55×） |
| 左上光源 / top-left light | ±0.16 |
| 三态形状 / shapes | 实心 online / 空心 degraded / 红色实心 offline |
| 聚合节点 / aggregated countries | — |
| 松手恢复 / resume after drag | 3000ms |
| 自转 / auto-spin | 0.08 rad/s（约 78.5s / turn） |
| 拖拽灵敏度 / drag sensitivity | 0.55° / px 水平，0.35° / px 垂直 |
| 俯仰上限 / pitch limit | ±35° |
| 惯性 / inertia | 最后 100ms 采样，0.94/帧衰减，最长 600ms |
| 惯性实测 / measured inertia | 613 ms（velocity -7.297 → 0） |
| 拖拽前角度 / rotation before | 141° |
| 水平拖拽 150px / 150px drag | -83° |
| 俯仰 / pitch after drag | 35° → -35° |
| 松手冷却 / release cooldown | paused @ 0.66s → spinning @ 3s |
| reduced-motion 拖拽 / reduced drag | 137° → 82°（pitch 14°） |
| 光标 / cursor | grab → grabbing → grab |
| 球内 touch-action | none |
| 亮色 tooltip 背景亮度 / light tooltip luminance | 1 |
| 亮色 tooltip 最低对比度 / light tooltip contrast | 5.51:1 |

像素取样（四个远离节点质心的陆地点，全为中性色）：
PH rgba(195, 201, 211, 128)、TW rgba(195, 201, 211, 128)、ID rgba(195, 200, 212, 102)、KR rgba(195, 201, 211, 128)。
离线红色只在节点：`rgba(239, 68, 68)`；在线 / 降级节点同色
`rgba(154, 168, 189)`。

Screenshots: `globe-regions.png` / `globe-regions-canvas.png` (mixed
online / degraded / offline), `country-cn-online.png` (3 nodes, count 3),
`country-jp-partial.png` (4 nodes, count 4), `country-au-offline.png` (1 node, no
number), `country-sg-partial.png` (degraded hollow, 1 node), `country-neutral-ru.png`,
`drag-before.png` vs `drag-after-horizontal.png`,
`drag-after-pitch-down.png`, `drag-after-pitch-up.png`, and the
`reduced-motion-before/after-drag.png` pair. `report.json` holds every
assertion plus the raw pixel / angle readings.

Generated: 2026-12-06T12:12:39.000Z
Checks: 92/92 passed
