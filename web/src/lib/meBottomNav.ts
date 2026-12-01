/**
 * 390 门户底部导航的纯逻辑：断点、行高、等分宽度，以及组件与滚动容器
 * 共用的两段类名。
 *
 * 为什么单独放一份：`<md` 的显隐由 `md:hidden` 承担（CSS 侧断点只有
 * Tailwind 的 768px 一个来源），但「内容区底部留白」和「滚动锚点留白」
 * 必须用同一个高度——否则最后一张卡会被导航条盖住，而键盘把焦点送进
 * 最后一张卡时 `scrollIntoView` 又会把它停在导航条底下。这里把类名与
 * 数值收在一处，组件只引用，验收脚本按数值算期望宽度。
 */

import { ME_SECTION_IDS } from "./meSections.ts";

/** 与 Tailwind `md:` 一致的断点：≥768px 不再显示底部导航。 */
export const ME_BOTTOM_NAV_BREAKPOINT_PX = 768;

/**
 * 导航条内容高度（`h-14` = 56px），不含 iOS 安全区。
 * 安全区由导航自身的 `pb-[env(safe-area-inset-bottom)]` 追加，
 * 内容留白与 scroll-padding 同步追加同一份 `env()`。
 */
export const ME_BOTTOM_NAV_ROW_PX = 56;

/**
 * 内容区底部留白：导航行高 + 安全区（MeShell 用）。
 *
 * 任意值里的空格写成下划线，Tailwind 会还原成
 * `calc(3.5rem + env(safe-area-inset-bottom))`；直接写 `3.5rem+env(...)`
 * 在 CSS 里因为缺空格是非法表达式，浏览器会把整条声明丢掉。
 */
export const ME_BOTTOM_NAV_PADDING_CLASS =
  "pb-[calc(3.5rem_+_env(safe-area-inset-bottom))] md:pb-0";

/** 滚动容器（AppShell 的 `main`）的 scroll-padding-bottom，与内容留白同源。 */
export const ME_BOTTOM_NAV_SCROLL_PADDING_CLASS =
  "scroll-pb-[calc(3.5rem_+_env(safe-area-inset-bottom))] md:scroll-pb-0";

/** 底部导航是否出现：`md:hidden` 的 JS 版，只给验收脚本算期望值。 */
export function showsMeBottomNav(viewportWidth: number): boolean {
  return viewportWidth < ME_BOTTOM_NAV_BREAKPOINT_PX;
}

/**
 * 五等分后每项宽度。390 下为 78px，最低 320px 视口也有 64px，
 * 都高于 44px 的触控最小宽度。
 */
export function meBottomNavItemWidthPx(viewportWidth: number): number {
  return Math.max(0, viewportWidth) / ME_SECTION_IDS.length;
}

/** 内容区实际要让出的底部空间（导航行高 + 安全区），负的安全区按 0 处理。 */
export function meBottomNavInsetPx(safeAreaInsetPx = 0): number {
  return ME_BOTTOM_NAV_ROW_PX + Math.max(0, safeAreaInsetPx);
}
