import assert from "node:assert/strict";
import test from "node:test";
import {
  AVAILABILITY_TOOLTIP_GAP,
  AVAILABILITY_TOOLTIP_MARGIN,
  availabilityTooltipPlacement,
} from "./availabilityTooltip.ts";

/**
 * 浮层定位的边界守卫。
 *
 * 390 宽的卡片、贴着视口右边 / 底部的格子、以及「上下都放不下」的矮窗口
 * 都不能把浮层推出屏幕。这里只测纯函数；真实 DOM 的 hover / focus / Esc
 * 由 `scripts/shots-availability-tooltip.mjs` 在浏览器里验证。
 */

function anchor({ left = 100, top = 300, width = 20, height = 6 } = {}) {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

const BOX = { width: 168, height: 44 };
const VIEWPORT = { width: 1440, height: 900 };

test("places the tooltip above the cell when there is room", () => {
  const placement = availabilityTooltipPlacement(anchor(), BOX, VIEWPORT);
  assert.equal(placement.side, "top");
  assert.equal(placement.top, 300 - AVAILABILITY_TOOLTIP_GAP - BOX.height);
  // 以格子中心（110）居中对齐。
  assert.equal(placement.left, 110 - BOX.width / 2);
});

test("flips below when the cell is near the viewport top", () => {
  const placement = availabilityTooltipPlacement(
    anchor({ top: 2, height: 6 }),
    BOX,
    VIEWPORT,
  );
  assert.equal(placement.side, "bottom");
  assert.equal(placement.top, 8 + AVAILABILITY_TOOLTIP_GAP);
});

test("clamps to the right and left viewport edges at 390px", () => {
  const viewport = { width: 390, height: 844 };

  const right = availabilityTooltipPlacement(
    anchor({ left: 360, top: 300, width: 20 }),
    BOX,
    viewport,
  );
  assert.equal(
    right.left,
    viewport.width - AVAILABILITY_TOOLTIP_MARGIN - BOX.width,
  );
  assert.ok(right.left + BOX.width <= viewport.width - AVAILABILITY_TOOLTIP_MARGIN);

  const left = availabilityTooltipPlacement(
    anchor({ left: 2, top: 300, width: 20 }),
    BOX,
    viewport,
  );
  assert.equal(left.left, AVAILABILITY_TOOLTIP_MARGIN);
});

test("keeps a box wider than the viewport pinned to the left margin", () => {
  const placement = availabilityTooltipPlacement(
    anchor({ left: 10, top: 300, width: 20 }),
    { width: 400, height: 44 },
    { width: 390, height: 844 },
  );
  assert.equal(placement.left, AVAILABILITY_TOOLTIP_MARGIN);
  assert.equal(placement.side, "top");
});

test("falls back to the roomier side and clamps inside a short viewport", () => {
  const viewport = { width: 390, height: 200 };
  const placement = availabilityTooltipPlacement(
    anchor({ left: 120, top: 90, width: 20, height: 6 }),
    { width: 168, height: 170 },
    viewport,
  );

  // 上下都放不下：下方空间 96px 大于上方 82px，选下方；再夹回视口。
  assert.equal(placement.side, "bottom");
  assert.ok(placement.top >= AVAILABILITY_TOOLTIP_MARGIN);
  assert.ok(
    placement.top + 170 <= viewport.height - AVAILABILITY_TOOLTIP_MARGIN,
  );
});

test("never lets the tooltip leave the viewport for any cell position", () => {
  const viewport = { width: 390, height: 844 };
  for (const left of [0, 1, 40, 180, 300, 370, 389]) {
    for (const top of [0, 4, 200, 500, 800, 843]) {
      const placement = availabilityTooltipPlacement(
        anchor({ left, top, width: 12, height: 6 }),
        BOX,
        viewport,
      );
      assert.ok(placement.left >= AVAILABILITY_TOOLTIP_MARGIN);
      assert.ok(
        placement.left + BOX.width <= viewport.width - AVAILABILITY_TOOLTIP_MARGIN,
      );
      assert.ok(placement.top >= AVAILABILITY_TOOLTIP_MARGIN);
      assert.ok(
        placement.top + BOX.height <=
          viewport.height - AVAILABILITY_TOOLTIP_MARGIN,
      );
      assert.ok(placement.side === "top" || placement.side === "bottom");
    }
  }
});

test("does not mutate the anchor or the sizes it receives", () => {
  const cell = anchor();
  const size = { ...BOX };
  const viewport = { ...VIEWPORT };
  const snapshot = JSON.stringify({ cell, size, viewport });
  availabilityTooltipPlacement(cell, size, viewport);
  assert.equal(JSON.stringify({ cell, size, viewport }), snapshot);
});
