import assert from "node:assert/strict";
import test from "node:test";
import { availabilityNextIndex } from "./availabilityKeyboard.ts";

/**
 * 可用率点阵的键盘移动契约。
 *
 * 28 格不再各占一个 Tab 停靠点；整条点阵只有一个 `tabIndex=0`，其余由
 * 方向键 / Home / End 移动。首尾回绕与无效输入在这里钉住。
 */
test("arrow keys step one cell and wrap at both ends", () => {
  assert.equal(availabilityNextIndex("ArrowRight", 0, 28), 1);
  assert.equal(availabilityNextIndex("ArrowRight", 27, 28), 0);
  assert.equal(availabilityNextIndex("ArrowLeft", 0, 28), 27);
  assert.equal(availabilityNextIndex("ArrowLeft", 27, 28), 26);
  assert.equal(availabilityNextIndex("ArrowDown", 3, 28), 4);
  assert.equal(availabilityNextIndex("ArrowUp", 4, 28), 3);
});

test("Home and End jump to the first and last cell", () => {
  assert.equal(availabilityNextIndex("Home", 13, 28), 0);
  assert.equal(availabilityNextIndex("End", 13, 28), 27);
  // 7 格回退（旧后端日桶）也按实际数量工作。
  assert.equal(availabilityNextIndex("End", 0, 7), 6);
});

test("other keys and empty data do not move focus", () => {
  for (const key of ["Escape", "Tab", "Enter", " ", "PageDown", "a"]) {
    assert.equal(availabilityNextIndex(key, 5, 28), null);
  }
  assert.equal(availabilityNextIndex("ArrowRight", 0, 0), null);
  assert.equal(availabilityNextIndex("ArrowRight", 0, -1), null);
  // 越界 / 非整数下标按第一格处理，不能返回 NaN。
  assert.equal(availabilityNextIndex("ArrowRight", 99, 28), 1);
  assert.equal(availabilityNextIndex("ArrowLeft", Number.NaN, 28), 27);
  assert.equal(availabilityNextIndex("End", 1.5, 28), 27);
});
