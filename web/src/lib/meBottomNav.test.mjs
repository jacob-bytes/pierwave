import assert from "node:assert/strict";
import test from "node:test";
import {
  ME_BOTTOM_NAV_BREAKPOINT_PX,
  ME_BOTTOM_NAV_PADDING_CLASS,
  ME_BOTTOM_NAV_ROW_PX,
  ME_BOTTOM_NAV_SCROLL_PADDING_CLASS,
  meBottomNavInsetPx,
  meBottomNavItemWidthPx,
  showsMeBottomNav,
} from "./meBottomNav.ts";
import { ME_SECTION_IDS } from "./meSections.ts";

/**
 * 390 底部导航的纯逻辑：断点、五等分宽度、内容留白。
 * 运行时读数由 `web/scripts/shots-me-bottom-nav.mjs` 复验。
 */

test("bottom nav shows only below the 768px md breakpoint", () => {
  assert.equal(ME_BOTTOM_NAV_BREAKPOINT_PX, 768);
  assert.equal(showsMeBottomNav(320), true);
  assert.equal(showsMeBottomNav(390), true);
  assert.equal(showsMeBottomNav(767), true);
  // 边界：768 起是 md，底部导航必须消失（`md:hidden` 与这里是同一个数）。
  assert.equal(showsMeBottomNav(768), false);
  assert.equal(showsMeBottomNav(1024), false);
  assert.equal(showsMeBottomNav(1440), false);
});

test("390 splits into one equal item per section, above the 44px touch floor", () => {
  // 入口数量只来自 meSections()：删掉「用量」后这里自动变成 4 项，
  // 测试不写死 5，否则需求变更就得改测试。
  const count = ME_SECTION_IDS.length;
  assert.ok(count >= 1, "at least one section");
  assert.equal(meBottomNavItemWidthPx(390), 390 / count);
  for (const width of [320, 360, 390, 414, 767]) {
    const item = meBottomNavItemWidthPx(width);
    assert.ok(
      item >= 44,
      `${width}px viewport → ${item}px per item is below the 44px touch floor`,
    );
    // 等分不能比视口宽，否则会出横向滚动。
    assert.ok(item * count <= width + 1e-9);
  }
  // 异常输入不产生负宽度。
  assert.equal(meBottomNavItemWidthPx(0), 0);
  assert.equal(meBottomNavItemWidthPx(-390), 0);
});

test("content padding reserves exactly the nav row plus the safe area", () => {
  assert.equal(ME_BOTTOM_NAV_ROW_PX, 56);
  // 3.5rem 与 h-14 是同一个高度：任何一边改动另一边必须跟着改。
  assert.equal(ME_BOTTOM_NAV_ROW_PX / 16, 3.5);
  assert.equal(meBottomNavInsetPx(), 56);
  assert.equal(meBottomNavInsetPx(34), 90);
  // 负的安全区（某些浏览器上报 -1 之类）按 0 处理，不能把留白吃掉。
  assert.equal(meBottomNavInsetPx(-34), 56);
});

test("content padding and scroll-padding share one height (56px + safe area)", () => {
  // 两处留白不同源就会漂移：内容不被遮住、但键盘滚动仍停在导航条底下。
  for (const className of [
    ME_BOTTOM_NAV_PADDING_CLASS,
    ME_BOTTOM_NAV_SCROLL_PADDING_CLASS,
  ]) {
    assert.match(
      className,
      /3\.5rem_\+_env\(safe-area-inset-bottom\)/,
      className,
    );
    assert.equal((className.match(/3\.5rem/g) ?? []).length, 1, className);
  }
  // 底部留白走 pb，滚动锚点走 scroll-pb；桌面端一律归零。
  assert.match(ME_BOTTOM_NAV_PADDING_CLASS, /\bpb-\[/);
  assert.match(ME_BOTTOM_NAV_PADDING_CLASS, /md:pb-0/);
  assert.match(ME_BOTTOM_NAV_SCROLL_PADDING_CLASS, /\bscroll-pb-\[/);
  assert.match(ME_BOTTOM_NAV_SCROLL_PADDING_CLASS, /md:scroll-pb-0/);
  // 不用会丢声明的写法：`calc(3.5rem+env(...))` 在 CSS 里缺空格是非法值。
  assert.doesNotMatch(ME_BOTTOM_NAV_PADDING_CLASS, /rem\+env/);
  assert.doesNotMatch(ME_BOTTOM_NAV_SCROLL_PADDING_CLASS, /rem\+env/);
});
