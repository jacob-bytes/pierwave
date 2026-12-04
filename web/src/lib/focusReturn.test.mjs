import assert from "node:assert/strict";
import test from "node:test";
import { pickConnectedFocusTarget } from "./focusReturn.ts";

const node = (isConnected) => ({ isConnected });

test("focus return prefers a trigger that is still mounted", () => {
  const trigger = node(true);
  const backup = node(true);
  assert.equal(pickConnectedFocusTarget(trigger, backup), trigger);
  // 没有 fallback 也能工作。
  assert.equal(pickConnectedFocusTarget(trigger, null), trigger);
});

test("focus return falls back when the trigger unmounted before the frame", () => {
  const trigger = node(false);
  const backup = node(true);
  assert.equal(pickConnectedFocusTarget(trigger, backup), backup);
  assert.equal(pickConnectedFocusTarget(null, backup), backup);
  assert.equal(pickConnectedFocusTarget(undefined, backup), backup);
});

test("focus return leaves focus alone when nothing is mounted", () => {
  assert.equal(pickConnectedFocusTarget(node(false), node(false)), null);
  assert.equal(pickConnectedFocusTarget(null, null), null);
  assert.equal(pickConnectedFocusTarget(undefined, undefined), null);
  assert.equal(pickConnectedFocusTarget(null, undefined), null);
});
