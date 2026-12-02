import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ME_NODE_FILTER,
  clearMeNodeFilters,
  filterMeNodes,
  hasMeNodeFilters,
  nodeProtocolFacets,
} from "./meNodeFilter.ts";

const NODES = [
  { id: "n1", name: "Tokyo 02", protocol: "vmess", server_name: "jp-1", address: "jp1.example.com", port: 443 },
  { id: "n2", name: "Osaka 01", protocol: "vless", server_name: "jp-2", address: "jp2.example.com", port: 8443 },
  { id: "n3", name: "Hong Kong 01", protocol: "vmess", server_name: "hk-1", address: "hk.example.com", port: 443 },
  { id: "n4", name: "Singapore 01", protocol: "trojan", server_name: "sg-1", address: "sg.example.com", port: 443 },
  // 地址缺失 / 端口非法的历史数据：仍列出，但不参与地址搜索。
  { id: "n5", name: "Hong Kong 02", protocol: "vless", server_name: "hk-2", address: "", port: 0 },
];

function names(nodes) {
  return nodes.map((node) => node.name);
}

test("default state keeps every node but sorts by name", () => {
  assert.deepEqual(DEFAULT_ME_NODE_FILTER, {
    query: "",
    protocol: null,
    sort: "name",
  });
  assert.deepEqual(names(filterMeNodes(NODES, DEFAULT_ME_NODE_FILTER)), [
    "Hong Kong 01",
    "Hong Kong 02",
    "Osaka 01",
    "Singapore 01",
    "Tokyo 02",
  ]);
});

test("protocol facets list every protocol once with its count, sorted", () => {
  assert.deepEqual(nodeProtocolFacets(NODES), [
    { protocol: "trojan", count: 1 },
    { protocol: "vless", count: 2 },
    { protocol: "vmess", count: 2 },
  ]);
  assert.deepEqual(nodeProtocolFacets([]), []);
});

test("protocol sort groups by protocol then orders names inside the group", () => {
  const nodes = filterMeNodes(NODES, {
    query: "",
    protocol: null,
    sort: "protocol",
  });
  assert.deepEqual(names(nodes), [
    "Singapore 01",
    "Hong Kong 02",
    "Osaka 01",
    "Hong Kong 01",
    "Tokyo 02",
  ]);
});

test("search matches node name, server name, address and address:port", () => {
  assert.deepEqual(
    names(filterMeNodes(NODES, { ...DEFAULT_ME_NODE_FILTER, query: "hong" })),
    ["Hong Kong 01", "Hong Kong 02"],
  );
  assert.deepEqual(
    names(filterMeNodes(NODES, { ...DEFAULT_ME_NODE_FILTER, query: "HK-" })),
    ["Hong Kong 01", "Hong Kong 02"],
  );
  // 地址与拼好的端点也命中：用户从客户端复制地址回来能直接搜到。
  assert.deepEqual(
    names(
      filterMeNodes(NODES, {
        ...DEFAULT_ME_NODE_FILTER,
        query: "HK.EXAMPLE.COM",
      }),
    ),
    ["Hong Kong 01"],
  );
  assert.deepEqual(
    names(
      filterMeNodes(NODES, {
        ...DEFAULT_ME_NODE_FILTER,
        query: "jp2.example.com:8443",
      }),
    ),
    ["Osaka 01"],
  );
  // 端口数字会作为端点的一部分命中。
  assert.deepEqual(
    names(filterMeNodes(NODES, { ...DEFAULT_ME_NODE_FILTER, query: "8443" })),
    ["Osaka 01"],
  );
  // 地址为空的节点不会被 host 搜索误命中。
  assert.deepEqual(
    filterMeNodes(NODES, {
      ...DEFAULT_ME_NODE_FILTER,
      query: "hk.example.com",
    }).map((node) => node.id),
    ["n3"],
  );
  // 前后空格不应影响匹配。
  assert.deepEqual(
    names(filterMeNodes(NODES, { ...DEFAULT_ME_NODE_FILTER, query: "  tokyo " })),
    ["Tokyo 02"],
  );
});

test("protocol filter combines with the query", () => {
  assert.deepEqual(
    names(
      filterMeNodes(NODES, {
        query: "hong",
        protocol: "vless",
        sort: "name",
      }),
    ),
    ["Hong Kong 02"],
  );
  assert.deepEqual(
    filterMeNodes(NODES, {
      query: "no-such-node",
      protocol: null,
      sort: "name",
    }),
    [],
  );
});

test("hasMeNodeFilters ignores whitespace-only queries", () => {
  assert.equal(hasMeNodeFilters(DEFAULT_ME_NODE_FILTER), false);
  assert.equal(
    hasMeNodeFilters({ query: "   ", protocol: null }),
    false,
  );
  assert.equal(hasMeNodeFilters({ query: "hk", protocol: null }), true);
  assert.equal(hasMeNodeFilters({ query: "", protocol: "vmess" }), true);
});

test("clear keeps the chosen sort but drops query and protocol", () => {
  assert.deepEqual(
    clearMeNodeFilters({ query: "hk", protocol: "vmess", sort: "protocol" }),
    { query: "", protocol: null, sort: "protocol" },
  );
});

test("filtering never mutates the source list", () => {
  const before = names(NODES);
  filterMeNodes(NODES, { ...DEFAULT_ME_NODE_FILTER, sort: "protocol" });
  assert.deepEqual(names(NODES), before);
});

test("empty protocol values are skipped from facets but still listed", () => {
  const nodes = [
    { id: "a", name: "A", protocol: "", server_name: "s1" },
    { id: "b", name: "B", protocol: "vmess", server_name: "s2" },
  ];
  assert.deepEqual(nodeProtocolFacets(nodes), [
    { protocol: "vmess", count: 1 },
  ]);
  assert.equal(filterMeNodes(nodes, DEFAULT_ME_NODE_FILTER).length, 2);
  assert.equal(
    filterMeNodes(nodes, { ...DEFAULT_ME_NODE_FILTER, protocol: "" }).length,
    1,
  );
});
