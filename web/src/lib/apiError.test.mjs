import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ApiError,
  isAbortTimeoutError,
  parseErrorEnvelope,
  parseJsonBody,
} from "./apiError.ts";
import { isChainHealthUnsupported } from "./chainHealth.ts";
import { isServerHealthUnsupported } from "./serverHealth.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("request parser returns null for an empty body and JSON otherwise", () => {
  assert.equal(parseJsonBody("", 200, "fallback"), null);
  assert.deepEqual(parseJsonBody('{"ok":true}', 200, "fallback"), {
    ok: true,
  });
});

test("a non-JSON error response becomes an ApiError with the HTTP status", () => {
  for (const status of [404, 403, 502]) {
    assert.throws(
      () => parseJsonBody("<html>gateway error</html>", status, "fallback"),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, status);
        return true;
      },
    );
  }
});

test("404 with an HTML body still degrades to the unsupported contract", () => {
  let error;
  try {
    parseJsonBody("<!doctype html><h1>not found</h1>", 404, "fallback");
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 404);
  assert.equal(isChainHealthUnsupported(error), true);
  assert.equal(isServerHealthUnsupported(error), true);
});

test("request uses the shared parser and method-aware timeout signal", () => {
  const api = read("lib/api.ts");
  const start = api.indexOf("async function request<T>");
  assert.ok(start >= 0);
  const end = api.indexOf("\nasync function ", start + 1);
  const body = api.slice(start, end === -1 ? api.length : end);
  // 普通读 15s、apply 写 45s，统一由 requestTimeoutMs 决定。
  assert.match(body, /AbortSignal\.timeout\(requestTimeoutMs\(init\?\.method\)\)/);
  assert.match(body, /parseJsonBody\(/);
  assert.doesNotMatch(body, /JSON\.parse\(text\)/);
});

test("error envelopes support both top-level and nested shapes", () => {
  assert.deepEqual(
    parseErrorEnvelope({
      code: "chain.entry_port_taken",
      error: "入口端口已被占用",
      params: { port: 24321 },
    }),
    {
      message: "入口端口已被占用",
      code: "chain.entry_port_taken",
      params: { port: 24321 },
    },
  );
  // 契约里的 409：{ "error": { "code": "chain.entry_port_taken" } }
  assert.deepEqual(
    parseErrorEnvelope({ error: { code: "chain.entry_port_taken" } }),
    { code: "chain.entry_port_taken" },
  );
  assert.deepEqual(
    parseErrorEnvelope({ error: { code: "chain.entry_port_taken", message: "端口冲突" } }),
    { message: "端口冲突", code: "chain.entry_port_taken" },
  );
  // 非字符串 / HTML 体不制造假字段。
  assert.deepEqual(parseErrorEnvelope(null), {});
  assert.deepEqual(parseErrorEnvelope("<html>"), {});
  assert.deepEqual(parseErrorEnvelope({ error: { code: 42 } }), {});
});

test("uploadBinary has its own timeout and reports it as an upload error", () => {
  const api = read("lib/api.ts");
  const start = api.indexOf("async function uploadBinary<T>");
  assert.ok(start >= 0);
  const end = api.indexOf("\nasync function ", start + 1);
  const body = api.slice(start, end === -1 ? api.length : end);
  // 上传是 raw bytes，不能复用 request 的 15s 超时；单独 5 分钟。
  assert.match(body, /AbortSignal\.timeout\(UPLOAD_TIMEOUT_MS\)/);
  assert.match(api, /export const UPLOAD_TIMEOUT_MS = 5 \* 60_000/);
  assert.match(body, /isAbortTimeoutError\(error\)/);
  assert.match(body, /settings\.backup\.uploadTimeout/);
  assert.match(body, /408/);
});

test("isAbortTimeoutError only recognises timeout abort names", () => {
  assert.equal(
    isAbortTimeoutError(new DOMException("timed out", "TimeoutError")),
    true,
  );
  assert.equal(isAbortTimeoutError(new AbortController().signal.reason), false);
  assert.equal(isAbortTimeoutError(new Error("network")), false);
  assert.equal(isAbortTimeoutError(null), false);
});
