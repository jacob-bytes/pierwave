import assert from "node:assert/strict";
import test from "node:test";
import { eventReasonCodes, eventReasonLabels } from "./meEvents.ts";

const identity = (key) => key;

test("restored events drop the duplicated recovered reason", () => {
  // 旧界面会渲染成「恢复 [已恢复]」：标题已经表达状态，码里再出现就是重复。
  assert.deepEqual(eventReasonCodes("recovered", "restored"), []);
  assert.deepEqual(eventReasonLabels("recovered", "restored", identity), []);
  assert.deepEqual(
    eventReasonCodes("recovered,exhausted", "restored"),
    ["exhausted"],
  );
});

test("removed events keep every reason code", () => {
  assert.deepEqual(eventReasonCodes("exhausted", "removed"), ["exhausted"]);
  assert.deepEqual(eventReasonCodes("expired,disabled", "removed"), [
    "expired",
    "disabled",
  ]);
  // 后端逗号分隔可能带空格 / 空项，解析后不留空字符串。
  assert.deepEqual(eventReasonCodes(" exhausted , ,expired ", "removed"), [
    "exhausted",
    "expired",
  ]);
});

test("unknown reason codes stay visible instead of being swallowed", () => {
  assert.deepEqual(eventReasonCodes("future_reason", "removed"), [
    "future_reason",
  ]);
  assert.deepEqual(eventReasonLabels("future_reason", "removed", identity), [
    "future_reason",
  ]);
  assert.deepEqual(eventReasonLabels("exhausted", "removed", identity), [
    "me.events.reason.exhausted",
  ]);
});
