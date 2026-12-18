import assert from "node:assert/strict";
import test from "node:test";
import {
  REQUEST_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  requestTimeoutMs,
} from "./requestTimeout.ts";

test("ordinary reads keep the 15s timeout", () => {
  assert.equal(REQUEST_TIMEOUT_MS, 15_000);
  assert.equal(requestTimeoutMs("GET"), 15_000);
  assert.equal(requestTimeoutMs("get"), 15_000);
  assert.equal(requestTimeoutMs("HEAD"), 15_000);
  assert.equal(requestTimeoutMs(undefined), 15_000);
});

test("apply writes wait longer than the master debounce + ACK window", () => {
  // 主控默认 2.5s 合并窗口 + 30s ACK 超时 = 32.5s；45s 必须覆盖它。
  assert.equal(WRITE_TIMEOUT_MS, 45_000);
  assert.ok(WRITE_TIMEOUT_MS > 2_500 + 30_000);
  for (const method of ["POST", "PATCH", "PUT", "DELETE", "post"]) {
    assert.equal(requestTimeoutMs(method), WRITE_TIMEOUT_MS);
  }
});
