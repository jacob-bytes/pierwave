# 地球三态 / 聚合 / 拖拽验收 / Globe states, aggregation & drag

**中文**：陆地点阵已中性化。初始化时仍把 `worldMapPaths.json` 的每个国家
填进 **1440×720** 离屏 canvas 做归属（只用于「聚焦大洲时压暗其它陆地点」），
但**不再按国家状态整片染色**：所有陆地点统一中性色（亮色 `#64748B`），
透明度夹在 **0.25–0.7**（球心 0.7、球缘 0.25），点半径与透明度按到球心
距离余弦衰减（球缘 0.55 倍），再叠一层左上 → 右下的极轻明暗。球体是真正的
球：左上 35% / 28% 径向渐变 + 双向内阴影 + `0 24px 40px -24px` 落影 +
左上高光椭圆，球下方一层淡椭圆落影；没有 1px 均匀描边、点阵不套 mask。

节点按国家 / 地区聚合，一个国家只画一盏灯：**白底 + 深灰细边**（暗色深底
浅边），直径 **14–18px**、数字 11px；**含离线 / 降级的聚合把描边换成红色**，
无异常保持灰色，**离线单点仍是红色实心**（全图唯一实心彩色）。球缘标记
按 `cos` 角缩小 / 变淡 / 纵向压扁，外圈垫一层 0.15 透明度的贴面底圈。
同国家多于 1 台时在中央写数量；1 台不写数字。球轴固定倾斜 **18°**。
悬停卡片保留国家名、总 / 在线 / 离线，以及最多 3 个节点的**名称 / 延迟 /
状态**。指针进入球面即暂停自转，移出恢复；拖拽松手 **3000ms** 后才恢复，
悬停或大洲 chip 聚焦期间继续暂停。

**English**: The land dot field is neutral now. On first paint every country
from `worldMapPaths.json` is still rasterised into a **1440×720** offscreen
canvas for attribution (used only to dim other continents on chip focus), but
the land is **no longer tinted by country status**: all land dots share one
neutral colour (`#64748B` in light mode) with alpha clamped to **0.25–0.7**
(0.7 centre, 0.25 rim), radius and opacity falling off as a cosine of the
distance from the sphere centre (0.55× at the rim), plus a very light
top-left → bottom-right light. The sphere is a real sphere: radial gradient at
35% / 28%, two inner shadows, a `0 24px 40px -24px` drop shadow, a top-left
sheen and a separate soft ground shadow. There is no 1px uniform rim and the
dot canvas is not masked.

Nodes aggregate by country / region: one lamp per country. Markers are a
**white disc with a thin slate ring** (dark surface / light ring in dark mode),
**14–18px** with 11px numbers; **an aggregate containing offline / degraded
nodes switches its ring to red**, healthy aggregates stay grey, and **an
offline single node stays a solid red disc** (the only solid colour on the
globe). Near the limb markers shrink / fade / squash by `cos` angle and carry a
0.15-opacity surface halo. The axis is fixed at **18°**. The hover card keeps
the country name, total / online / offline counts, and up to three nodes with
**name / latency / status**. Pointer-enter pauses auto-spin and pointer-leave
resumes it; after a drag, auto-spin waits **3000ms**, and stays paused while
hovering or while a continent chip is focused.

## 读数 / Readings

| 项目 / Item | 值 / Value |
|---|---|
| 陆地点阵 / land samples | 6847 |
| 归到国家 / attributed | 6847 |
| 归属计算 / attribution cost | 8.8 ms（一次 / once） |
| 中心陆地点透明度 / centre dot alpha | 0.7（范围 0.25–0.7；球缘 / rim 0.55×） |
| 左上光源 / top-left light | ±0.16 |
| 三态形状 / shapes | 白底灰边 online / 白底红边 abnormal / 红色实心 offline |
| 标记直径 / marker diameter | 14–18px（数字 11px，底圈 0.15） |
| 轴倾角 / axis tilt | 18° |
| 聚合节点 / aggregated countries | — |
| 松手恢复 / resume after drag | 3000ms |
| 自转 / auto-spin | 0.08 rad/s（约 78.5s / turn） |
| 拖拽灵敏度 / drag sensitivity | 0.55° / px 水平，0.35° / px 垂直 |
| 俯仰上限 / pitch limit | ±35° |
| 惯性 / inertia | 最后 100ms 采样，0.94/帧衰减，最长 600ms |
| 惯性实测 / measured inertia | 599 ms（velocity -7.763 → 0） |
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
PH rgba(148, 164, 185, 134)、TW rgba(149, 163, 185, 178)、ID rgba(148, 163, 183, 153)、KR rgba(149, 163, 185, 178)。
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

Generated: 2026-12-06T12:37:49.115Z
Checks: 92/92 passed
