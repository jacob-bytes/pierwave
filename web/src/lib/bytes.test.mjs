import assert from "node:assert/strict";
import test from "node:test";
import { formatByteValue } from "./bytes.ts";

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;

test("formatByteValue never shows the carry unit as 1024", () => {
  // 1 MiB - 1 B 以 KB 计是 1023.999…，四舍五入后必须进位成 1 MB。
  assert.equal(formatByteValue(MB - 1), "1 MB");
  assert.equal(formatByteValue(GB - 1), "1 GB");
  assert.equal(formatByteValue(TB - 1), "1 TB");
  // 1 KB - 0.4 B 取整后仍是 1024 B：显示层进到 1 KB，而不是 「1024 B」。
  assert.equal(formatByteValue(KB - 0.4), "1 KB");
  assert.equal(formatByteValue(1024.4), "1 KB");
});

test("formatByteValue keeps exact unit thresholds", () => {
  assert.equal(formatByteValue(0), "0 B");
  assert.equal(formatByteValue(1023), "1023 B");
  assert.equal(formatByteValue(KB), "1 KB");
  assert.equal(formatByteValue(MB), "1 MB");
  assert.equal(formatByteValue(GB), "1 GB");
  assert.equal(formatByteValue(TB), "1 TB");
});

test("formatByteValue keeps decimals and signs after the carry fix", () => {
  assert.equal(formatByteValue(1536), "1.5 KB");
  assert.equal(formatByteValue(-(MB - 1)), "-1 MB");
  assert.equal(formatByteValue(1.25 * GB), "1.25 GB");
});
