# 迷你图缺口过渡：改前 / 改后

**中文**：探针页 Hero 的延迟 / 速率迷你图在「无数据缺口」两侧的过渡对比。

问题：旧几何在缺口处直接竖直到基线、贴底横穿、再竖直抬回数据值，截图里像方波
（90° 直角）。现在平滑模式下缺口两侧各让出 0.5 个采样槽，用两端水平切线的三次
贝塞尔从当前值弯到基线、再从基线弯回下一个值；缺口中间仍沿基线走（无数据 =
贴底），面积顶边也沿同一条过渡曲线收口到基线。整条 path 仍然只有 `M` / `C`。

- `before/`：改前（旧几何，`bridgeGaps + smooth`）的 4x 迷你图 / 列特写；
- `after/`：改后（当前几何）同机位、同 fixture 的截图；
- `overview-dark.png`：暗色 1440 / 390 × 延迟 / 速率 的改前 / 改后一览；
- `compare-{latency,rate}-{1440,390}-{dark,light}.png`：逐张上下对照（改前 / 改后）；
- `gap-zoom-after-1440-{dark,light}.png`：改后缺口区域 4x 局部放大，用来看清
  面积顶边沿着过渡曲线收口（不再有竖直填充边）。

同一 fixture（12 个采样、缺口 2 个 null）：

| 读数 | 值 |
|---|---|
| viewBox / 采样槽 | 240 × 24 / 槽宽 21.82（12 点） |
| 过渡横向宽度 | 0.5 槽 = 10.91 viewBox 单位（改前：0，竖直） |
| 延迟缺口 fall | x 65.45 → 76.36，y 3.13 → 23.00（c1x=69.09，c1y=3.13） |
| 延迟缺口 rise | x 120.00 → 130.91，y 23.00 → 10.52（c1y=23.00） |
| 速率缺口 fall / rise | 130.91 → 141.82 / 185.45 → 196.36 |
| 缺口中间贴底 | 76.36 → 120.00（2 槽）/ 141.82 → 185.45（2 槽）在 y=23 |
| 实际渲染宽度 | 1440：220.5 × 24px（过渡 ≈10.0px）；390：136.91 × 20px（≈6.2px） |
| path 命令 | 折线 / 补线 / 面积均只有 `M` / `C`（面积另有 `Z`），无 `L` |

截图由当时的 `node web/scripts/shots-hero-kpi.mjs` 生成（`deviceScaleFactor: 4`），
改前截图用旧几何构建后运行同一脚本得到；对照图用 Pillow 拼接。

> 注：`shots-hero-kpi.mjs` 已在本轮改为主状态 / KPI 验收脚本，不再生成这里的
> 缺口对照图；下列图片是历史存档。缺口几何仍由 `sparkline.test.mjs` /
> `heroCharts.test.mjs` 固定，新脚本也断言补线贴底 y=23、折线只有 `M` / `C`。

**English**: before / after comparison of the no-data gap transition in the hero's
latency and rate sparklines.

Problem: the old geometry dropped vertically to the baseline, ran along it and
rose vertically back to the next value — a square wave with 90° corners. In smooth
mode each gap edge now eases to / from the baseline over half a sample slot with
a cubic whose end tangents are horizontal; the middle of the gap still runs on
the baseline (no data = bottom), and the area top edge follows the same transition
and closes on the baseline. Every path is still `M` / `C` only.

- `before/`: 4x sparkline / column close-ups with the old geometry
  (`bridgeGaps + smooth`);
- `after/`: the same fixtures and positions with the current geometry;
- `overview-dark.png`: dark 1440 / 390 × latency / rate, before vs after;
- `compare-{latency,rate}-{1440,390}-{dark,light}.png`: stacked before / after;
- `gap-zoom-after-1440-{dark,light}.png`: 4x zoom of the gap area after the change,
  showing the area top edge closing along the transition (no vertical fill edge).

Fixture: 12 samples, two nulls in the gap.

| Reading | Value |
|---|---|
| viewBox / slot | 240 × 24 / slot 21.82 (12 points) |
| transition width | 0.5 slot = 10.91 viewBox units (before: 0, vertical) |
| latency fall | x 65.45 → 76.36, y 3.13 → 23.00 (c1x=69.09, c1y=3.13) |
| latency rise | x 120.00 → 130.91, y 23.00 → 10.52 (c1y=23.00) |
| rate fall / rise | 130.91 → 141.82 / 185.45 → 196.36 |
| baseline in between | 76.36 → 120.00 (2 slots) / 141.82 → 185.45 (2 slots) at y=23 |
| rendered chart | 1440: 220.5 × 24px (transition ≈10.0px); 390: 136.91 × 20px (≈6.2px) |
| path commands | line / gap / area: only `M` / `C` (area also `Z`), no `L` |

Screenshots came from the then-current `node web/scripts/shots-hero-kpi.mjs`
(`deviceScaleFactor: 4`); the before shots were produced by the same script on a
build with the old geometry. Comparisons were composed with Pillow.

> Note: `shots-hero-kpi.mjs` now covers the main status / KPI acceptance and no
> longer generates these gap comparisons; the images below are an archive. Gap
> geometry is still pinned by `sparkline.test.mjs` / `heroCharts.test.mjs`, and the
> new script asserts the bridging line sits at y=23 with `M` / `C` only.
