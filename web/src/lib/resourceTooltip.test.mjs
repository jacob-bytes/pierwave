import assert from "node:assert/strict";
import test from "node:test";
import {
  RESOURCE_TOOLTIP_GAP,
  RESOURCE_TOOLTIP_MARGIN,
  resourceTooltipPlacement,
} from "./resourceTooltip.ts";

const VIEWPORT = { width: 1440, height: 900 };

test("tooltip prefers the pointer's bottom-right", () => {
  const placement = resourceTooltipPlacement(
    { x: 300, y: 200 },
    { width: 160, height: 90 },
    VIEWPORT,
  );
  assert.deepEqual(placement, {
    left: 300 + RESOURCE_TOOLTIP_GAP,
    top: 200 + RESOURCE_TOOLTIP_GAP,
    side: "right",
    vertical: "below",
  });
});

test("tooltip flips left when the right edge would clip", () => {
  const placement = resourceTooltipPlacement(
    { x: 1400, y: 200 },
    { width: 160, height: 90 },
    VIEWPORT,
  );
  assert.equal(placement.side, "left");
  assert.equal(placement.left, 1400 - RESOURCE_TOOLTIP_GAP - 160);
  assert.ok(placement.left + 160 <= VIEWPORT.width - RESOURCE_TOOLTIP_MARGIN);
});

test("tooltip flips above when the bottom edge would clip", () => {
  const placement = resourceTooltipPlacement(
    { x: 300, y: 880 },
    { width: 160, height: 120 },
    VIEWPORT,
  );
  assert.equal(placement.vertical, "above");
  assert.equal(placement.top, 880 - RESOURCE_TOOLTIP_GAP - 120);
  assert.ok(placement.top + 120 <= VIEWPORT.height - RESOURCE_TOOLTIP_MARGIN);
});

test("tooltip stays inside a 390px touch viewport", () => {
  const viewport = { width: 390, height: 844 };
  for (const x of [0, 40, 195, 360, 390]) {
    const placement = resourceTooltipPlacement(
      { x, y: 400 },
      { width: 220, height: 110 },
      viewport,
    );
    assert.ok(placement.left >= RESOURCE_TOOLTIP_MARGIN, `left=${placement.left}`);
    assert.ok(
      placement.left + 220 <= viewport.width - RESOURCE_TOOLTIP_MARGIN + 0.001,
      `right=${placement.left + 220}`,
    );
  }
});

test("tooltip is clamped at every corner, including an oversized card", () => {
  const small = { width: 390, height: 500 };
  const placement = resourceTooltipPlacement(
    { x: 389, y: 499 },
    { width: 800, height: 600 },
    small,
  );
  assert.equal(placement.left, RESOURCE_TOOLTIP_MARGIN);
  assert.equal(placement.top, RESOURCE_TOOLTIP_MARGIN);
});

test("tooltip placement never returns NaN from dirty input", () => {
  const placement = resourceTooltipPlacement(
    { x: Number.NaN, y: Number.POSITIVE_INFINITY },
    { width: Number.NaN, height: Number.POSITIVE_INFINITY },
    { width: Number.NaN, height: 0 },
  );
  for (const value of [placement.left, placement.top]) {
    assert.ok(Number.isFinite(value), `value=${value}`);
  }
});
