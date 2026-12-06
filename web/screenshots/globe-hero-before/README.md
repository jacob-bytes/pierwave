# 改前证据 / Before-state evidence (hero fade)

**中文**：这里保存的是卡片—地球渐隐改版**之前**的渲染结果，作为历史对照。
截图来自旧构建上的历史验收脚本；旧样式的断言会因当前样式而失败，属预期。
当前验收与改后读数见 `../globe-refine/`（`report.json` 里的
`*-fade` 指标和 `fade-seam-*` 特写）。

- `fade-seam-1440-{dark,light}.png`：旧样式的 3x 交界特写；
- `hero-1440-{dark,light}.png`、`hero-390-{dark,light}.png`：旧样式页头；
- `compare-seam-1440-{dark,light}.png`：左 = 改前、右 = 改后；
- `report.json`：旧样式的像素读数（右缘扫描、交界 ±40px、渐隐剖面、对比度）。

改前关键值 / Before: neutral dot alpha **0.35**, lit country **0.8**,
node radius 2–4.5px (diameter 4–9px), card solid to 72% then 45% at 88%,
border mask 75%→100%, glow primary 4% (dark) / 3% (light); 1440 right-edge
max adjacent delta 0, seam ±40px max delta 2 dark / 1 light.

**English**: Rendering captured from the pre-change build as historical
evidence; the old assertions intentionally fail on today's styles. The current
acceptance and post-change readings live in `../globe-refine/` (the `*-fade`
entries in `report.json` and the `fade-seam-*` close-ups). The
`compare-seam-*` files put before (left) and after (right) side by side.
