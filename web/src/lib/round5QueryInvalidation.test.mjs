/**
 * 第 5 轮：写操作后的缓存失效。
 *
 * - 保存面板名称后 `health` 必须失效（侧栏 / 标题读它）；
 * - 重置订阅 secret 后 settings / me / health 一起失效；
 * - 删除服务器后 allNodes / 公开状态白名单 / 节点 / 证书都要失效。
 *
 * 用 mock client 断言真实调用，再用源码契约锁定 hooks 真的调用了这些辅助函数。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  invalidateQueryKeys,
} from "./queryInvalidation.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function mockClient() {
  const keys = [];
  return {
    keys,
    invalidateQueries(filters) {
      keys.push(filters.queryKey);
      return Promise.resolve();
    },
  };
}

test("saving settings invalidates health and publicSite", () => {
  const client = mockClient();
  invalidateQueryKeys(client, [["health"], ["public-site"]]);
  assert.deepEqual(client.keys, [["health"], ["public-site"]]);
});

test("resetting the subscription secret invalidates settings, me and health", () => {
  const client = mockClient();
  invalidateQueryKeys(client, [["settings"], ["me"], ["health"]]);
  assert.deepEqual(client.keys, [["settings"], ["me"], ["health"]]);
});

test("deleting a server invalidates every derived cache", () => {
  const expected = [
    ["servers"],
    ["nodes", "all"],
    ["nodes", "srv-1"],
    ["public-status", "servers"],
    ["public-status"],
    ["certificates"],
  ];
  const client = mockClient();
  invalidateQueryKeys(client, expected);
  assert.deepEqual(client.keys, expected);
  // 参数 id 真的进入 nodes key，而不是漏传 / 写死。
  assert.ok(client.keys.some((key) => key[0] === "nodes" && key[1] === "srv-1"));
  assert.ok(client.keys.some((key) => key[0] === "nodes" && key[1] === "all"));
  assert.ok(
    client.keys.some(
      (key) => key[0] === "public-status" && key[1] === "servers",
    ),
  );
});

test("invalidateQueryKeys is a no-op for an empty list", () => {
  const client = mockClient();
  invalidateQueryKeys(client, []);
  assert.deepEqual(client.keys, []);
});

test("query keys in the pure helper match queries.ts definitions", () => {
  const queries = read("./queries.ts");
  for (const fragment of [
    'health: ["health"] as const',
    'publicSite: ["public-site"] as const',
    'settings: ["settings"] as const',
    'me: ["me"] as const',
    'servers: ["servers"] as const',
    'allNodes: ["nodes", "all"] as const',
    'nodes: (serverId: string) => ["nodes", serverId] as const',
    'publicStatus: ["public-status"] as const',
    'publicStatusServers: ["public-status", "servers"] as const',
    'certificates: ["certificates"] as const',
  ]) {
    assert.ok(queries.includes(fragment), `queries.ts missing ${fragment}`);
  }
});

test("settings / reset / delete hooks call the invalidation helpers", () => {
  const queries = read("./queries.ts");

  const updateStart = queries.indexOf("export function useUpdateSettings()");
  const updateEnd = queries.indexOf("export function ", updateStart + 10);
  const updateHook = queries.slice(updateStart, updateEnd);
  assert.match(updateHook, /queryClient\.setQueryData\(queryKeys\.settings, items\)/);
  // 关键 key 在 hook 源码里直接可见：health（侧栏 / 标题）+ publicSite。
  assert.match(
    updateHook,
    /invalidateQueryKeys\(queryClient, \[\s*queryKeys\.health,\s*queryKeys\.publicSite,\s*\]\)/,
  );

  const resetStart = queries.indexOf("export function useResetSubscriptionSecret()");
  const resetEnd = queries.indexOf("export function ", resetStart + 10);
  const resetHook = queries.slice(resetStart, resetEnd);
  assert.match(
    resetHook,
    /invalidateQueryKeys\(queryClient, \[\s*queryKeys\.settings,\s*\/\/[^\n]*\n\s*queryKeys\.me,\s*\/\/[^\n]*\n\s*queryKeys\.health,\s*\]\)/,
  );

  const deleteStart = queries.indexOf("export function useDeleteServer()");
  const deleteEnd = queries.indexOf("export function ", deleteStart + 10);
  const deleteHook = queries.slice(deleteStart, deleteEnd);
  // 列表本地先摘掉该服务器，再统一失效派生缓存。
  assert.match(deleteHook, /current\?\.filter\(\(server\) => server\.id !== id\)/);
  for (const key of [
    /queryKeys\.servers,/,
    /queryKeys\.allNodes,/,
    /queryKeys\.nodes\(id\),/,
    /queryKeys\.publicStatusServers,/,
    /queryKeys\.publicStatus,/,
    /queryKeys\.certificates,/,
  ]) {
    assert.match(deleteHook, key, `useDeleteServer must invalidate ${key}`);
  }
  assert.match(deleteHook, /invalidateQueryKeys\(queryClient, \[/);
});

test("panel name comes from health and is marked stale after settings save", () => {
  const queries = read("./queries.ts");
  const panelStart = queries.indexOf("export function usePanelName()");
  const panelEnd = queries.indexOf("export function ", panelStart + 10);
  const panel = queries.slice(panelStart, panelEnd);
  assert.match(panel, /useHealth\(\)/);
  assert.match(panel, /health\.data\?\.panel_name/);
  assert.match(queries, /queryKey: queryKeys\.health/);
  // 不失效 health 的话 staleTime 5 分钟会让旧名称一直留在侧栏 / 标题。
  assert.match(queries, /staleTime: 5 \* 60_000/);
});
