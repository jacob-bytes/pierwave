import assert from "node:assert/strict";
import test from "node:test";
import {
  protocolCounts,
  previewNames,
  resolveForwardServers,
  RESOURCE_NAME_PREVIEW,
} from "./meResources.ts";

function node(protocol, id = protocol) {
  return {
    id,
    name: `${protocol}-${id}`,
    tag: "",
    protocol,
    server_name: "server",
  };
}

test("protocolCounts aggregates nodes and keeps only non-empty protocols", () => {
  const counts = protocolCounts([
    node("vless", "1"),
    node("trojan", "2"),
    node("vless", "3"),
    node("vmess", "4"),
    node("trojan", "5"),
    node("vless", "6"),
    node("  ", "7"),
  ]);
  assert.deepEqual(counts, [
    { protocol: "vless", count: 3 },
    { protocol: "trojan", count: 2 },
    { protocol: "vmess", count: 1 },
  ]);
});

test("protocolCounts normalises case and orders ties by protocol name", () => {
  const counts = protocolCounts([
    node("TROJAN", "1"),
    node("vless", "2"),
    node("Http", "3"),
    node("trojan", "4"),
  ]);
  assert.deepEqual(counts, [
    { protocol: "http", count: 1 },
    { protocol: "trojan", count: 2 },
    { protocol: "vless", count: 1 },
  ].sort((left, right) => right.count - left.count));
});

test("protocolCounts returns no chips for missing or empty nodes", () => {
  assert.deepEqual(protocolCounts([]), []);
  assert.deepEqual(protocolCounts(null), []);
  assert.deepEqual(protocolCounts(undefined), []);
});

test("previewNames caps names and reports the remainder for +N", () => {
  const items = [
    { name: "Hong Kong" },
    { name: "Singapore" },
    { name: "Tokyo" },
    { name: "Los Angeles" },
  ];
  assert.deepEqual(previewNames(items), {
    names: ["Hong Kong", "Singapore", "Tokyo"],
    more: 1,
  });
  assert.equal(RESOURCE_NAME_PREVIEW, 3);
});

test("previewNames keeps short lists untouched and never goes negative", () => {
  assert.deepEqual(previewNames([{ name: "a" }]), { names: ["a"], more: 0 });
  assert.deepEqual(previewNames([]), { names: [], more: 0 });
  assert.deepEqual(previewNames(null), { names: [], more: 0 });
  // max = 0 时不列名字，但数量仍如实统计。
  assert.deepEqual(previewNames([{ name: "a" }, { name: "b" }], 0), {
    names: [],
    more: 2,
  });
});

test("resolveForwardServers prefers summary even when it is empty", () => {
  const fallback = {
    items: [],
    quota: { limit: 5, used: 0 },
    servers: [{ id: "s-1", name: "fallback" }],
    available_servers: [{ id: "s-2", name: "available" }],
  };
  assert.deepEqual(resolveForwardServers([], fallback), []);
  assert.deepEqual(
    resolveForwardServers([{ id: "s-9", name: "summary" }], fallback),
    [{ id: "s-9", name: "summary" }],
  );
});

test("resolveForwardServers falls back to the list response for old backends", () => {
  const servers = [{ id: "s-1", name: "fallback" }];
  const available = [{ id: "s-2", name: "available" }];
  assert.deepEqual(
    resolveForwardServers(null, {
      items: [],
      quota: { limit: 5, used: 0 },
      servers,
      available_servers: available,
    }),
    servers,
  );
  assert.deepEqual(
    resolveForwardServers(undefined, {
      items: [],
      quota: { limit: 5, used: 0 },
      available_servers: available,
    }),
    available,
  );
  assert.deepEqual(resolveForwardServers(undefined, undefined), []);
});
