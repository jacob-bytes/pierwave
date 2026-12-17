import assert from "node:assert/strict";
import test from "node:test";
import {
  SERVER_IDS_GET_LIMIT,
  cleanServerIds,
  decodeServerIdsB64u,
  encodeServerIdsB64u,
  shouldPostServerIds,
} from "./serverIds.ts";

function uuid(i) {
  const hex = i.toString(16).padStart(12, "0");
  return `11111111-2222-4333-8444-${hex}`;
}

test("500 个 UUID 的紧凑编码约 11 KB，明显短于 legacy 的 18.5 KB", () => {
  const ids = Array.from({ length: 500 }, (_, i) => uuid(i));
  const encoded = encodeServerIdsB64u(ids);
  // base64 无 padding 长度 = ceil(bytes * 4 / 3)；500×16 = 8000 字节 → 10667 字符。
  assert.equal(encoded.length, Math.ceil((500 * 16 * 4) / 3));
  assert.equal(encoded.length, 10667);
  assert.ok(encoded.length + 32 < ids.join(",").length);
  assert.deepEqual(decodeServerIdsB64u(encoded), ids);
  assert.ok(!encoded.includes("+") && !encoded.includes("/") && !encoded.includes("="));
});

test("重复项保留（由后端去重），非法 UUID 立即抛错", () => {
  const ids = [uuid(1), uuid(1), uuid(2)];
  const encoded = encodeServerIdsB64u(ids);
  assert.equal(encoded.length, Math.ceil((3 * 16 * 4) / 3));
  assert.deepEqual(decodeServerIdsB64u(encoded).length, 3);
  assert.throws(() => encodeServerIdsB64u(["not-a-uuid"]));
  assert.throws(() => encodeServerIdsB64u(["11111111-2222-4333-8444-zzzzzzzzzzzz"]));
});

test("小于阈值走 GET，超过阈值走 POST；空项被清理", () => {
  assert.equal(SERVER_IDS_GET_LIMIT, 128);
  const small = Array.from({ length: 128 }, (_, i) => uuid(i));
  assert.equal(shouldPostServerIds(small), false);
  assert.equal(shouldPostServerIds([...small, uuid(200)]), true);
  assert.equal(shouldPostServerIds([]), false);
  assert.deepEqual(cleanServerIds([" a ", "", "b", "  "]), ["a", "b"]);
});
