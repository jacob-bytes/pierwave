/**
 * `/me/summary` 节点分页：纯切页逻辑 + hook / 页面接线。
 *
 * 浏览器验收（首屏 100 个、加载更多 200 → 260、旧 summary 仍完整）见
 * `scripts/shots-me-subscription-pagination.mjs`；这里覆盖边界与缓存 key。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import {
  ME_NODES_PAGE_SIZE,
  isFirstMeNodesPage,
  paginateMeSummary,
} from "../lib/meNodes.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function summaryWith(nodeCount, extra = {}) {
  return {
    user: { id: "u1", username: "kenji" },
    package: null,
    usage: { used_bytes: 0, remaining_bytes: null, days_left: 30, status: "active" },
    nodes: Array.from({ length: nodeCount }, (_, index) => ({
      id: `n${index + 1}`,
      name: `node-${index + 1}`,
    })),
    nodes_unavailable: 0,
    subscription: { url: "/api/v1/sub/x", updated_at: 1 },
    packages: [],
    traffic: { today_bytes: 0, month_bytes: 0 },
    subscription_url: "/api/v1/sub/x",
    ...extra,
  };
}

const queries = read("lib/queries.ts");
const api = read("lib/api.ts");
const meShell = read("components/me/MeShell.tsx");
const subscription = read("pages/me/Subscription.tsx");

test("单页 100，首页切出前 100 并回填分页元数据", () => {
  assert.equal(ME_NODES_PAGE_SIZE, 100);
  const full = summaryWith(260);
  const first = paginateMeSummary(full);

  assert.equal(first.nodes.length, 100);
  assert.deepEqual(
    first.nodes.map((node) => node.id),
    full.nodes.slice(0, 100).map((node) => node.id),
  );
  assert.equal(first.nodes_total, 260);
  assert.equal(first.nodes_offset, 0);
  assert.equal(first.nodes_limit, 100);
  assert.equal(first.nodes_has_more, true);
  assert.equal(first.nodes_next_offset, 100);
  // 其它字段原样保留，订阅链接 / 套餐 / 用量不受影响。
  assert.equal(first.user.username, "kenji");
  assert.equal(first.subscription.url, "/api/v1/sub/x");
  // 不修改入参。
  assert.equal(full.nodes.length, 260);
  assert.equal(full.nodes_limit, undefined);
});

test("恰好一页 / 空列表 / 越界 offset 都是明确的终态", () => {
  const exact = paginateMeSummary(summaryWith(100));
  assert.equal(exact.nodes.length, 100);
  assert.equal(exact.nodes_has_more, false);
  assert.equal(exact.nodes_next_offset, null);

  const empty = paginateMeSummary(summaryWith(0));
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.nodes_total, 0);
  assert.equal(empty.nodes_has_more, false);
  assert.equal(empty.nodes_next_offset, null);

  const beyond = paginateMeSummary(summaryWith(260), 100, 999);
  assert.equal(beyond.nodes.length, 0);
  assert.equal(beyond.nodes_total, 260);
  assert.equal(beyond.nodes_offset, 999);
  assert.equal(beyond.nodes_has_more, false);
  assert.equal(beyond.nodes_next_offset, null);
});

test("非法 limit / offset 回落到安全值；已分页响应不再二次切片", () => {
  const fallback = paginateMeSummary(summaryWith(260), 0, -4);
  assert.equal(fallback.nodes.length, 100);
  assert.equal(fallback.nodes_offset, 0);

  const paged = summaryWith(5, {
    nodes_limit: 100,
    nodes_offset: 0,
    nodes_total: 5,
    nodes_has_more: false,
  });
  assert.equal(paginateMeSummary(paged), paged);
});

test("isFirstMeNodesPage 只认 100 / offset 0 的服务端首页", () => {
  assert.equal(isFirstMeNodesPage(summaryWith(260)), false);
  assert.equal(
    isFirstMeNodesPage(summaryWith(100, { nodes_limit: 100, nodes_offset: 0 })),
    true,
  );
  assert.equal(
    isFirstMeNodesPage(summaryWith(100, { nodes_limit: 100, nodes_offset: 100 })),
    false,
  );
  // 旧后端忽略分页参数 → nodes_limit = 0 / 缺失，页面继续用完整数组。
  assert.equal(
    isFirstMeNodesPage(summaryWith(260, { nodes_limit: 0, nodes_offset: 0 })),
    false,
  );
  assert.equal(isFirstMeNodesPage(undefined), false);
});

test("API / hook 支持可选分页参数，缓存 key 不与旧 summary 冲突", () => {
  assert.match(
    api,
    /summary: \(options\?: \{\s*nodesLimit\?: number;\s*nodesOffset\?: number;\s*\}\)/,
  );
  assert.match(api, /params\.set\("nodes_limit", String\(options\.nodesLimit\)\)/);
  assert.match(
    api,
    /params\.set\("nodes_offset", String\(options\.nodesOffset\)\)/,
  );
  assert.match(queries, /meSummaryPage: \(limit: number, offset = 0\)/);
  assert.match(queries, /meSummaryNodes: \(limit: number\)/);
  assert.match(queries, /queryKey: paginated\s*\?\s*queryKeys\.meSummaryPage\(limit, offset\)\s*:\s*queryKeys\.meSummary/);
  assert.match(queries, /useInfiniteQuery\(\{/);
  assert.match(queries, /getNextPageParam: \(last\) =>/);
  assert.match(queries, /enabled: first !== undefined/);
  // Store 仍是完整数组，但为了订单开通后自动刷新，会显式传 poll。
  assert.match(
    read("pages/me/Store.tsx"),
    /useMeSummary\(\{ poll: polling \}\)/,
  );
});

test("MeShell 只在订阅页取第一页，订阅页底部按 offset 追加", () => {
  assert.match(meShell, /ME_NODES_PAGE_SIZE/);
  assert.match(
    meShell,
    /section\?\.id === "subscription"\s*\?\s*\{ nodesLimit: ME_NODES_PAGE_SIZE \}\s*:\s*undefined/,
  );
  assert.match(subscription, /useMeSummaryNodes\(summary\)/);
  assert.match(subscription, /nodePages\.flatMap\(\(page\) => page\.nodes\)/);
  assert.match(subscription, /fetchNextPage\(\)/);
  assert.match(subscription, /data-slot="me-nodes-pagination"/);
  assert.match(subscription, /data-slot="me-nodes-load-more"/);
  assert.match(subscription, /data-slot="me-nodes-pagination-count"/);
  // 列表样式 / 可用率 / 到期仍由原磁贴与 NodeStatusRow 承担。
  assert.match(subscription, /data-slot="me-nodes-grid"/);
  assert.match(subscription, /<NodeStatusRow status=\{statusById\.get\(node\.id\)\} \/>/);
  assert.match(subscription, /t\("me\.nodes\.pagination\.loaded"/);
});

test("订阅节点分页文案中英成对", () => {
  for (const key of [
    "aria",
    "loaded",
    "loadMore",
    "loadMoreAria",
    "allLoaded",
  ]) {
    assert.ok(
      zh.me.nodes.pagination[key],
      `zh-CN missing me.nodes.pagination.${key}`,
    );
    assert.ok(
      en.me.nodes.pagination[key],
      `en missing me.nodes.pagination.${key}`,
    );
  }
});
