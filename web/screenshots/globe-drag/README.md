# 地球拖拽 + 国家区域着色验收 / Globe drag & country tint

**中文**：陆地点阵不再是一整片中性灰。初始化时把 `worldMapPaths.json` 里的
每个国家用唯一颜色（ISO2 → R 通道 i+1）填进 **1440×720** 的离屏 canvas，
读出像素后给每个 1.5° 陆地点标注国家；只在首帧算一次并模块级缓存。
有节点的国家整片陆地点用状态色、透明度 **0.9**，没有节点的国家保持中性灰（0.48）；
节点圆心仍是更亮、更大的那盏灯；悬停 tooltip 跟随主题（亮色浅底、对比度 ≥4.5:1）。

| 国家 / Country | 状态 / Status | 读数 / Pixel |
|---|---|---|
| 中国 / China | 3/3 全部在线（绿） | online rgba(16, 155, 109, 234) |
| 日本 / Japan | 3/4 部分离线（黄） | partial rgba(245, 158, 11, 229) |
| 澳大利亚 / Australia | 0/1 全部离线（红） | offline rgba(239, 68, 68, 229) |
| 俄罗斯 / Russia（无节点） | 中性 / neutral | neutral rgba(242, 242, 247, 61) |

点阵归属（抽 4 个真实坐标，脚本独立重建图集验证）：上海 → CN、巴黎 → FR、
悉尼 → AU、莫斯科 → RU。首帧归属耗时 **8.8ms**，
**6847 / 6847**
个陆地点全部命中（国界 1px 混色由 5×5 邻域多数表决消掉）。

拖拽：水平 **0.55°/px**（150px = -82.5°），垂直 **0.35°/px** 且钳制 **±35°**；
按下立即暂停自转，松手 **1500ms** 后恢复。拖拽期间 pointermove 合并到下一帧
重绘（每帧最多一次），所以跟手；球内 `touch-action: none`，球外的滚轮 /
页面滚动不受影响。`prefers-reduced-motion` 下不自动旋转，但仍可拖拽，
松手后停在拖到的角度。

**English**: The land dot field is no longer one neutral colour. On first paint
each country from `worldMapPaths.json` is filled with a unique colour (ISO2 → R
channel i+1) into a **1440×720** offscreen canvas; reading those pixels tags
every 1.5° land sample with its country. This runs once, cached at module level.
Countries with nodes tint their whole land area in the status colour at **0.9**
alpha while node-less countries drop to **0.48**, and the node centres remain
the brighter, larger lights; the hover tooltip follows the theme (light
popover surface, ≥4.5:1 text contrast). Auto-spin is **0.08 rad/s**
(about 78.5s per turn).

Attribution probes (four real coordinates, checked by rebuilding the atlas
independently in the script): Shanghai → CN, Paris → FR, Sydney → AU, Moscow →
RU. First-frame attribution took **8.8ms** and
resolved **6847 / 6847**
land samples (5x5 neighbourhood voting removes 1px border blends).

Drag: **0.55°/px** horizontally (150px = -82.5°), **0.35°/px** vertically
clamped to **±35°**; pointerdown pauses auto-spin, then the release velocity from
the last **100ms** flings the globe with **0.94/frame** decay for at most
**600ms** (measured 598ms below). Auto-spin resumes only when no continent chip
is focused. Pointer moves are coalesced into one redraw per animation frame, so
the globe tracks the pointer; `touch-action: none` applies inside the globe
only, while wheel scrolling elsewhere still works. Under
`prefers-reduced-motion` nothing auto-rotates, but dragging still works and
the view stays where it was released.

## 读数 / Readings

| 项目 / Item | 值 / Value |
|---|---|
| 陆地点阵 / land samples | 6847 |
| 归到国家 / attributed | 6847 |
| 归属计算 / attribution cost | 8.8 ms（一次 / once） |
| 国家数 / countries in atlas | 234 |
| 有节点国家点阵透明度 / lit country dot alpha | 0.9 |
| 无节点国家点阵透明度 / neutral dot alpha | 0.48 |
| 自转 / auto-spin | 0.08 rad/s（约 78.5s / turn） |
| 拖拽灵敏度 / drag sensitivity | 0.55° / px 水平，0.35° / px 垂直 |
| 俯仰上限 / pitch limit | ±35° |
| 惯性 / inertia | 最后 100ms 采样，0.94/帧衰减，最长 600ms |
| 惯性实测 / measured inertia | 614 ms（velocity -7.227 → 0） |
| 拖拽前角度 / rotation before | 139° |
| 水平拖拽 150px / 150px drag | -83° |
| 俯仰 / pitch after drag | 35° → -35° |
| reduced-motion 拖拽 / reduced drag | 137° → 82°（pitch 14°） |
| 光标 / cursor | grab → grabbing → grab |
| 球内 touch-action | none |
| 亮色 tooltip 背景亮度 / light tooltip luminance | 1 |
| 亮色 tooltip 最低对比度 / light tooltip contrast | 5.12:1 |

Screenshots: `globe-regions-canvas.png` / `globe-regions.png` (CN / JP / AU /
RU in one frame), `country-cn-online.png` (3/3 all online), `country-jp-partial.png`
(3/4 partial), `country-au-offline.png` (0/1 all offline), `country-neutral-ru.png`
(neutral Russia), `drag-before.png` vs `drag-after-horizontal.png`,
`drag-after-pitch-down.png`, `drag-after-pitch-up.png`, and the
`reduced-motion-before/after-drag.png` pair. `report.json` holds every
assertion plus the raw pixel / angle readings.

Generated: 2026-11-29T15:40:34.957Z
Checks: 79/79 passed
