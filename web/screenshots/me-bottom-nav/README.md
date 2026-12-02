# 390 门户底部导航验收 / Mobile bottom navigation

**中文**：`/me` 各页在 390 的底部导航，以及 768 / 1440 / 弹窗 / 安全区的读数。
截图与断言由 `node web/scripts/shots-me-bottom-nav.mjs` 生成（静态构建 + API mock）。

- `{overview,subscription,forwards,packages}-390-{dark,light}.png`：
  4 页首屏，共 8 张；
- `{page}-390-dark-bottom.png`：滚到底的最后一张卡与导航条，共 4 张；
- `nav-{page}-390-dark.png`：导航条特写（激活态换到每一页），共 4 张；
- `nav-focus-{page}-390-dark.png`：键盘焦点在导航项上的 2px 向内焦点环；
- `safe-area-390-dark.png`：底部安全区 34px 时导航与内容一起抬高；
- `desktop-768-{dark,light}.png` / `desktop-1440-{dark,light}.png`：md 边界与
  桌面端，底部导航不显示；
- `dialog-390-{dark,light}.png`：订阅二维码弹窗打开时的层级。

断言（`report.json`，235/235 checks passed）：底部导航只在 <768px 出现；入口数量与列数
都等于 `meSections().length`（当前 4 项，390 下每项等分、高 56px、
≥44px 触控）；恰好一个 `aria-current="page"` 且指向
当前页；激活项 primary 文字 + 10% primary 底（不新增色相）；图标 20px 且
`aria-hidden`；标签 11px；导航 padding-bottom 走 `env(safe-area-inset-bottom)`
（CDP 覆盖 34px 时同步生效）；内容区底部留白与 `scroll-padding-bottom` 都是
56px + 安全区，滚到底最后一张卡仍高出导航条；弹窗 z-50 高于导航 z-40，遮罩
盖住导航、卡片不与导航重叠；各页在 390 都没有横向溢出、没有 console 错误。

**顶部标签 / 键盘**：390 整条隐藏（`max-md:hidden`），由底部导航单独高亮
当前页，同一屏只有一个高亮；`md:` 起顶部标签接管、底部导航消失——两边共用
768 这一个断点。导航在 DOM 里排在内容之前（fixed 只改视觉位置），键盘用户从
页头按 Tab 先到导航，`<nav aria-label>` 提供 landmark 名称，焦点环 2px 向内。

**English**: The 390 bottom navigation for the `/me` pages (currently 4), plus readings
at 768 / 1440, with a dialog open, and with a 34px safe-area inset.

- `{overview,subscription,forwards,packages}-390-{dark,light}.png`:
  8 first-viewport shots;
- `{page}-390-dark-bottom.png`: 4 shots scrolled to the last card;
- `nav-{page}-390-dark.png`: 4 close-ups of the bar (active item per page);
- `nav-focus-{page}-390-dark.png`: the 2px inset focus ring on a nav item;
- `safe-area-390-dark.png`: bar and content lift together with a 34px inset;
- `desktop-768-{dark,light}.png` / `desktop-1440-{dark,light}.png`: the md
  boundary and desktop, where the bar is not rendered;
- `dialog-390-{dark,light}.png`: stacking with the subscription QR dialog.

Checks in `report.json` (235/235 checks passed): the bar only appears below 768px; the
item count and column count both equal `meSections().length` (4
today, each item an equal share of the 390px viewport, 56px tall and above the
44px touch floor); exactly one
`aria-current="page"` pointing at the current page; the active item uses
primary text plus a 10% primary tint (no new hue); 20px `aria-hidden` icons
with 11px labels; the bar pads `env(safe-area-inset-bottom)` (verified with a
34px CDP override); content bottom padding and `scroll-padding-bottom` both
reserve 56px plus the inset, so the last card clears the bar; the dialog's
z-50 sits above the bar's z-40, its overlay covers the bar, and its card never
overlaps it; no page overflows horizontally and no console errors.

**Top tabs / keyboard**: the 390 top tabs are hidden (`max-md:hidden`); the
bottom bar is the only navigation that highlights the current page, so there is
never a double highlight. `md:` and up keeps the top tabs and hides the bar —
both use the same 768px breakpoint. The bar comes before the content in DOM
order (`fixed` only moves it visually), so Tab from the page header reaches the
navigation before the page content, the `<nav aria-label>` landmark is named,
and the focus ring is 2px drawn inside the item.

Generated: 2026-12-02T15:16:23.863Z
