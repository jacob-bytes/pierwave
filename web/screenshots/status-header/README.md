# 探针页 sticky 页头：不透明背景 / 滚动落影 / 锚点补偿验收

**中文**：公开探针页（`/status`、`/status/:id`）页头的滚动验收截图与像素报告。
脚本：`web/scripts/shots-status-header.mjs`，断言报告：`report.json`。

## 改了什么

- 页头背景从 `color-mix(in oklab, var(--card) 80%, var(--background))` 换成
  不透明 `bg-card`，底部 1px `border-border` 保留；
- 页头层级从 `z-10` 提到 `z-30`。这是「内容透出来」的真正原因：hero 卡片
  自己是 `relative z-10`，与页头同层时后渲染的内容会画在页头上面；
- 滚动后（`window.scrollY > 2`）才加一条 `0 12px 20px -16px
  var(--sticky-scroll-shadow)` 的极淡落影，滚回顶部撤掉；
- `StatusHeader` 用 `ResizeObserver` 把实测高度写进
  `--status-header-height`，`index.css` 里 `html { scroll-padding-top:
  var(--status-header-height, 0px) }` 在页头挂载期间生效，锚点 /
  `scrollIntoView` 的目标停在页头下沿；
- 页头骨架（`StatusSkeleton` / `StatusDetailSkeleton`）同步改成 `bg-card`，
  加载态与真实页头不会出现色差。

## 截图

每一组（`1440-light` / `1440-dark` / `390-light` / `390-dark`）：

- `header-scrolled-<组>.png`：滚到 hero 中部时的整屏，hero 的 KPI / 图表正从
  页头下方经过；
- `header-edge-<组>.png`：页头 + 下方 64px 的裁切，看 1px 分隔线与落影；
- `header-band-<组>.png`：页头本体（整宽），像素取样的原图；
- `header-top-<组>.png`：停在页顶时的页头（没有落影）；
- `anchor-jump-<组>.png`：对节点网格执行 `scrollIntoView({block:"start"})`
  后的整屏，第一行卡片紧贴页头下沿。

## 断言（`report.json`，92/92 通过）

- 页头 `background-color` 画到 1×1 canvas 后 alpha = 255（不透明），RGB 与
  `--card` 完全一致；
- 页头内容盒最后 8px（y = 56..63，排除底部 1px 边框）逐像素取样：
  - 1440×8 + 390×8 整条单色，`distinctColors = 1`，`mismatchedPixels = 0`；
  - 实色值 亮色 `[255,255,255]`、暗色 `[16,16,19]`，与 `--card` 通道差 0；
- 滚动前后 `header height = 65px`、`document.scrollHeight` / `scrollWidth`
  不变（无布局跳动）；
- 顶部 `data-scrolled="false"` 且 `box-shadow: none`；滚动后
  `data-scrolled="true"` 且落影出现；滚回顶部恢复 `none`；
- `scroll-padding-top = 65px = 页头实测高度`；网格 `scrollIntoView` 后
  `grid.top = 65px`（容差 2px），不被页头遮挡；
- 交互回归：地球右下角 `?` tooltip 可展开并以 Esc 关闭；地球可拖拽
  （`data-globe-dragging true → false`，拖拽时自转暂停）；筛选栏
  「离线 → 全部」切换后网格数量为 2 → 14；
- 四组均无 console / pageerror。

## 运行

```bash
cd web && npm run build
node web/scripts/shots-status-header.mjs   # 需要 Playwright（与其它截图脚本同一候选路径）
```

---

**English**: Acceptance screenshots and a pixel report for the sticky header on
the public status pages (`/status`, `/status/:id`).
Script: `web/scripts/shots-status-header.mjs`; assertions: `report.json`.

## What changed

- The header background is now opaque `bg-card` (previously a
  `color-mix(..., var(--card) 80%, var(--background))` blend); the 1px
  `border-border` bottom edge is kept;
- The header moved from `z-10` to `z-30`. That was the real cause of content
  showing through: the hero card is itself `relative z-10`, so a same-layer,
  later-rendered element painted on top of the header;
- A very light `0 12px 20px -16px var(--sticky-scroll-shadow)` drop shadow
  appears only after scrolling (`window.scrollY > 2`) and disappears back at
  the top;
- `StatusHeader` publishes its measured height through `ResizeObserver` into
  `--status-header-height`; `index.css` applies
  `html { scroll-padding-top: var(--status-header-height, 0px) }` while the
  header is mounted, so anchors / `scrollIntoView` stop just below the header;
- The header skeletons (`StatusSkeleton` / `StatusDetailSkeleton`) also use
  `bg-card` so loading and loaded headers have the same colour.

## Screenshots

For each run (`1440-light`, `1440-dark`, `390-light`, `390-dark`):

- `header-scrolled-<run>.png`: viewport scrolled to the middle of the hero,
  with KPI / chart content passing under the header;
- `header-edge-<run>.png`: header plus the 64px below it, showing the 1px edge
  and the scroll shadow;
- `header-band-<run>.png`: the header itself (full width), the pixel sample;
- `header-top-<run>.png`: header at the very top (no shadow);
- `anchor-jump-<run>.png`: viewport after `scrollIntoView({block:"start"})` on
  the server grid — the first card sits right below the header.

## Assertions (`report.json`, 92/92 passing)

- The header `background-color`, painted onto a 1×1 canvas, has alpha 255
  (opaque) and RGB exactly equal to `--card`;
- Every pixel of the last 8px of the header content box (y = 56..63, above the
  1px border) is sampled: `distinctColors = 1` and `mismatchedPixels = 0` at
  both 1440 and 390 (light `[255,255,255]`, dark `[16,16,19]`, channel delta 0
  vs `--card`);
- Header height stays 65px and `document.scrollHeight` / `scrollWidth` do not
  change before/after scrolling (no layout shift);
- At the top: `data-scrolled="false"` and `box-shadow: none`; after scrolling:
  `data-scrolled="true"` with the shadow; back at the top: `none` again;
- `scroll-padding-top = 65px = measured header height`; after `scrollIntoView`
  the grid lands at `grid.top = 65px` (2px tolerance) and is not covered;
- Interaction regressions: the globe `?` tooltip opens and closes with Esc;
  globe dragging still works (`data-globe-dragging true → false`, auto-spin
  paused while dragging); the filter bar still switches offline → all
  (2 → 14 cards);
- No console errors or page errors in any run.

## Run

```bash
cd web && npm run build
node web/scripts/shots-status-header.mjs   # Playwright required, same candidates as the other shot scripts
```
