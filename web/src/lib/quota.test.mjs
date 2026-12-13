import assert from "node:assert/strict";
import test from "node:test";
import {
  BYTES_PER_GB,
  bytesToGbInput,
  gbToBytes,
  isValidQuotaGbInput,
  isValidQuotaOverrideGbInput,
  parseGbInput,
} from "./quota.ts";

const MB = 1024 ** 2;

test("bytesToGbInput distinguishes empty, zero and unlimited", () => {
  assert.equal(bytesToGbInput(null), "", "null = 不限");
  assert.equal(bytesToGbInput(undefined), "", "undefined = 不限");
  assert.equal(bytesToGbInput(0), "0", "0 是显式的 0，不是空串");
  assert.equal(bytesToGbInput(1 * BYTES_PER_GB), "1");
  assert.equal(bytesToGbInput(1.5 * BYTES_PER_GB), "1.5");
});

test("bytesToGbInput keeps small quotas instead of rounding them to zero", () => {
  for (const bytes of [
    1,
    2,
    1023,
    1 * MB,
    100 * MB,
    512 * MB,
    1.25 * BYTES_PER_GB,
  ]) {
    const text = bytesToGbInput(bytes);
    assert.notEqual(text, "0", `${bytes} 字节不能回填成 0`);
    assert.equal(
      gbToBytes(Number(text)),
      Math.round(bytes),
      `${bytes} 字节回填后必须能精确还原（得到 ${text}）`,
    );
  }
});

test("parseGbInput keeps empty / 0 / unlimited semantics separate", () => {
  assert.equal(parseGbInput(""), null, "空串 = 不限");
  assert.equal(parseGbInput("   "), null);
  assert.equal(parseGbInput("0"), 0, "0 是显式的 0");
  assert.equal(parseGbInput("1.5"), 1.5 * BYTES_PER_GB);
  // 非法输入不静默变成 0；schema 负责给出错误提示。
  assert.equal(parseGbInput("abc"), null);
  assert.equal(parseGbInput("-1"), null);
});

test("quota validation rejects zero and positive values below one byte", () => {
  assert.equal(isValidQuotaGbInput(""), true, "留空 = 不限");
  assert.equal(isValidQuotaGbInput("1"), true);
  assert.equal(isValidQuotaGbInput("0"), false, "0 不再静默变成不限");
  assert.equal(isValidQuotaGbInput("-1"), false);
  assert.equal(isValidQuotaGbInput("abc"), false);
  assert.equal(isValidQuotaGbInput("1e-12"), false, "换算后不足 1 字节");

  // 实例覆写保留 0 = 显式不限，但大于 0 的值仍必须至少 1 字节。
  assert.equal(isValidQuotaOverrideGbInput(""), true);
  assert.equal(isValidQuotaOverrideGbInput("0"), true);
  assert.equal(isValidQuotaOverrideGbInput("1"), true);
  assert.equal(isValidQuotaOverrideGbInput("1e-12"), false);
  assert.equal(isValidQuotaOverrideGbInput("-1"), false);
});
