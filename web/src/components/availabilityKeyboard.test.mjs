import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 可用率点阵的键盘停靠点契约。
 *
 * 之前 28 个格子各自 `tabIndex=0`，一张卡要按 28 次 Tab；现在整条点阵只有
 * 一个停靠点，方向键 / Home / End 移动，Esc 交给浮层关闭。这里同时读卡片
 * 点阵与详情页点阵，防止两边实现漂移。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const CARD = read("./status/Availability.tsx");
const DETAIL = read("./status/AvailabilityDays.tsx");
const HOOK = read("./status/useAvailabilityKeyboard.ts");

test("both strips use a roving tabindex with exactly one tab stop", () => {
  for (const [source, slot] of [
    [CARD, "availability-cell"],
    [DETAIL, "detail-days-cell"],
  ]) {
    assert.match(source, /useAvailabilityKeyboard\(/);
    // 格子不再硬编码 tabIndex=0；只有 activeIndex 那格进入 Tab 序列。
    assert.doesNotMatch(source, /tabIndex=\{0\}/);
    assert.match(
      source,
      /tabIndex=\{flatIndex === keyboard\.activeIndex \? 0 : -1\}/,
    );
    // 扁平下标跨天组连续，方向键不会在每组边界断掉。
    assert.match(source, /const flatIndex = dayIndex \* model\.cellsPerDay \+ segmentIndex/);
    const start = source.indexOf(`data-slot="${slot}"`);
    assert.ok(start >= 0);
    const block = source.slice(start, source.indexOf("/>", start));
    assert.match(block, /ref=\{keyboard\.setCellRef\(flatIndex\)\}/);
    assert.match(block, /aria-label=\{cellAriaLabel\(cell\)\}/);
  }
});

test("the strip consumes arrow / Home / End and leaves Escape to the tooltip", () => {
  for (const source of [CARD, DETAIL]) {
    assert.match(source, /onTooltipKeyDown\(event\)/);
    assert.match(source, /if \(event\.key === "Escape"\) return/);
    assert.match(source, /keyboard\.onKeyDown\(event\)/);
    assert.match(source, /onKeyDown=\{handleKeyDown\}/);
  }
  // 焦点移动用 preventScroll，方向键不把页面滚走；focus 后立即打开浮层。
  assert.match(HOOK, /event\.preventDefault\(\)/);
  assert.match(HOOK, /focus\(\{ preventScroll: true \}\)/);
  assert.match(HOOK, /onCellFocus/);
});

test("focusing a cell still opens the single shared tooltip", () => {
  for (const source of [CARD, DETAIL]) {
    assert.match(source, /onFocus=\{\(event\) => \{/);
    assert.match(source, /keyboard\.onCellFocus\(flatIndex\)/);
    assert.match(source, /show\(key, cellTooltip\(cell\), event\.currentTarget\)/);
    // 仍然只有一个浮层实例，未退化成每格一个 Radix Tooltip。
    assert.doesNotMatch(source, /<Tooltip\b/);
    assert.doesNotMatch(source, /TooltipProvider|TooltipTrigger|TooltipContent/);
  }
});

test("each availability cell exposes role=img alongside its aria-label", () => {
  for (const [source, slot] of [
    [CARD, "availability-cell"],
    [DETAIL, "detail-days-cell"],
  ]) {
    const start = source.indexOf(`data-slot="${slot}"`);
    assert.ok(start >= 0);
    const block = source.slice(start, source.indexOf("/>", start));
    // span 本身没有原生语义；补 role 后读屏才会把 aria-label 当成一个对象。
    assert.match(block, /role="img"/);
    assert.match(block, /aria-label=\{cellAriaLabel\(cell\)\}/);
  }
});
