import assert from "node:assert/strict";
import test from "node:test";
import { splitByteValue } from "./meNumbers.ts";

test("splitByteValue keeps the value and the unit apart", () => {
  assert.deepEqual(splitByteValue("24.7 GB"), { value: "24.7", unit: "GB" });
  assert.deepEqual(splitByteValue("1024 B"), { value: "1024", unit: "B" });
  assert.deepEqual(splitByteValue("-1.5 MB"), { value: "-1.5", unit: "MB" });
});

test("splitByteValue leaves labels without a unit untouched", () => {
  assert.deepEqual(splitByteValue("—"), { value: "—", unit: "" });
  assert.deepEqual(splitByteValue("不限"), { value: "不限", unit: "" });
  assert.deepEqual(splitByteValue(""), { value: "", unit: "" });
});
