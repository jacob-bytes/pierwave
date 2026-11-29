# 改前证据 / Before-state evidence (globe hero)

**中文**：这里保存的是本轮改动**之前**的渲染结果，用于和 `../globe-hero/`
对比卡片—地球交界。生成方式：保留旧 `web/dist`，用更新后的
`scripts/shots-globe-hero.mjs` 重跑一遍（新脚本的断言会因旧样式而失败，属预期；
`report.json` 里只取几何 / 像素读数）。

- `fade-seam-1440-{dark,light}.png`：旧样式的 3x 交界特写；
- `hero-1440-{dark,light}.png`、`hero-390-{dark,light}.png`：旧样式页头；
- `compare-seam-1440-{dark,light}.png`：左 = 改前、右 = 改后（本轮生成）；
- `report.json`：旧样式的像素读数（右缘扫描、交界 ±40px、渐隐剖面、对比度）。

改前关键值 / Before: neutral dot alpha **0.35**, lit country **0.8**,
node radius 2–4.5px (diameter 4–9px), card solid to 72% then 45% at 88%,
border mask 75%→100%, glow primary 4% (dark) / 3% (light); 1440 right-edge
max adjacent delta 0, seam ±40px max delta 2 dark / 1 light.

**English**: Rendering captured from the pre-change `web/dist` with the updated
acceptance script; its new expectations intentionally fail on the old styles —
only the geometry / pixel readings in `report.json` are used here. The
`compare-seam-*` files put before (left) and after (right) side by side.
