/**
 * 第 5 轮：订阅页节点「加载更多」失败提示 + 筛选范围说明。
 *
 * 搜索 / 协议筛选只作用于已加载页；有下一页时不能把「已加载页里没找到」
 * 说成「没有匹配节点」。这里用两页 fixture 覆盖：
 * - 第二页节点在第一页筛选时搜不到，加载全部后才能搜到；
 * - 计数文案在「未筛选 / 全量筛选 / 局部筛选」之间切换；
 * - 加载更多的 loading / 错误 / 重试与「加载全部」预算。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { filterMeNodes, DEFAULT_ME_NODE_FILTER } from "./meNodeFilter.ts";
import {
  ME_NODES_LOAD_ALL_MAX_PAGES,
  ME_NODES_PAGE_SIZE,
  meNodeCountDescriptor,
  meNodeFilterIsPartial,
  nodesLoadAllPageBudget,
} from "./meNodes.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function makeNodes(start, count, parent = "node") {
  return Array.from({ length: count }, (_, index) => ({
    id: `${parent}-${start + index}`,
    name: `${parent}-${String(start + index).padStart(3, "0")}`,
    protocol: index % 2 === 0 ? "vmess" : "vless",
    server_name: `server-${index % 3}`,
    address: `node-${start + index}.example.com`,
    port: 443,
  }));
}

const FIRST_PAGE = makeNodes(1, 100);
const SECOND_PAGE = [
  ...makeNodes(101, 49),
  {
    id: "second-page-target",
    name: "ZZ Second Page Target",
    protocol: "trojan",
    server_name: "edge-2",
    address: "zz-target.example.com",
    port: 8443,
  },
];
const ALL_NODES = [...FIRST_PAGE, ...SECOND_PAGE];

test("a node on page two is invisible to page-one filtering and found after loading all", () => {
  const query = "second page";
  // 第一页（已加载 100 / 共 150）：搜不到只能在第二页找到的节点。
  const onFirstPage = filterMeNodes(FIRST_PAGE, {
    ...DEFAULT_ME_NODE_FILTER,
    query,
  });
  assert.deepEqual(onFirstPage, []);
  assert.equal(
    meNodeFilterIsPartial({
      filtering: true,
      loaded: FIRST_PAGE.length,
      total: ALL_NODES.length,
    }),
    true,
  );

  // 加载全部后同一关键词能命中第二页的节点。
  const afterLoadAll = filterMeNodes(ALL_NODES, {
    ...DEFAULT_ME_NODE_FILTER,
    query,
  });
  assert.deepEqual(
    afterLoadAll.map((node) => node.id),
    ["second-page-target"],
  );
  assert.equal(
    meNodeFilterIsPartial({
      filtering: true,
      loaded: ALL_NODES.length,
      total: ALL_NODES.length,
    }),
    false,
  );

  // 协议筛选同理：第二页独有的 trojan 在第一页筛不出。
  assert.deepEqual(
    filterMeNodes(FIRST_PAGE, {
      ...DEFAULT_ME_NODE_FILTER,
      protocol: "trojan",
    }),
    [],
  );
  assert.equal(
    filterMeNodes(ALL_NODES, {
      ...DEFAULT_ME_NODE_FILTER,
      protocol: "trojan",
    }).length,
    1,
  );
});

test("partial filtering is only true when filtering and more nodes remain", () => {
  assert.equal(meNodeFilterIsPartial({ filtering: true, loaded: 100, total: 150 }), true);
  assert.equal(meNodeFilterIsPartial({ filtering: true, loaded: 150, total: 150 }), false);
  assert.equal(meNodeFilterIsPartial({ filtering: false, loaded: 100, total: 150 }), false);
  assert.equal(meNodeFilterIsPartial({ filtering: false, loaded: 0, total: 0 }), false);
});

test("node count copy switches between total, filtered and scoped-filtered", () => {
  // 未筛选：共 N 个节点（单复数 key 沿用旧契约）。
  assert.deepEqual(
    meNodeCountDescriptor({ filtering: false, shown: 1, loaded: 1, total: 1 }).key,
    "me.nodes.countOne",
  );
  assert.deepEqual(
    meNodeCountDescriptor({ filtering: false, shown: 150, loaded: 150, total: 150 }),
    {
      key: "me.nodes.count",
      params: { shown: 150, loaded: 150, total: 150 },
    },
  );
  // 已筛选且只加载了一部分：明确“在已加载 N / 总数 中显示 M 个”。
  const partial = meNodeCountDescriptor({
    filtering: true,
    shown: 3,
    loaded: 100,
    total: 150,
  });
  assert.equal(partial.key, "me.nodes.filterCountScoped");
  assert.deepEqual(partial.params, { shown: 3, loaded: 100, total: 150 });
  assert.match(zh.me.nodes.filterCountScoped, /\{shown\}/);
  assert.match(zh.me.nodes.filterCountScoped, /\{loaded\}/);
  assert.match(zh.me.nodes.filterCountScoped, /\{total\}/);
  assert.match(en.me.nodes.filterCountScoped, /\{shown\}/);
  assert.match(en.me.nodes.filterCountScoped, /\{loaded\}/);
  assert.match(en.me.nodes.filterCountScoped, /\{total\}/);
  // 已筛选且全部加载：回到旧的“显示 M / N 个节点”。
  assert.equal(
    meNodeCountDescriptor({
      filtering: true,
      shown: 10,
      loaded: 150,
      total: 150,
    }).key,
    "me.nodes.filterCount",
  );
});

test("load-all page budget is bounded and handles edge cases", () => {
  assert.equal(nodesLoadAllPageBudget(100, 150), 1);
  assert.equal(nodesLoadAllPageBudget(100, 250), 2);
  assert.equal(nodesLoadAllPageBudget(100, 100), 0);
  assert.equal(nodesLoadAllPageBudget(150, 150), 0);
  assert.equal(nodesLoadAllPageBudget(0, 0), 0);
  // 上限保护：超大套餐不会被一次点击无限拉取。
  assert.equal(
    nodesLoadAllPageBudget(0, 1_000_000),
    ME_NODES_LOAD_ALL_MAX_PAGES,
  );
  // 非法 pageSize / maxPages 回落，不产生 NaN / Infinity 循环。
  assert.equal(nodesLoadAllPageBudget(0, 250, 0), 3);
  assert.equal(nodesLoadAllPageBudget(0, 250, 100, 0), 1);
  assert.equal(ME_NODES_PAGE_SIZE, 100);
});

test("the subscription page wires load-more loading/error/retry and load-all", () => {
  const page = read("../pages/me/Subscription.tsx");
  assert.match(page, /isFetchNextPageError/);
  assert.match(page, /data-slot="me-nodes-load-error"/);
  assert.match(page, /t\("me\.nodes\.pagination\.loadMoreError"\)/);
  assert.match(page, /t\("me\.nodes\.pagination\.loadingMore"\)/);
  assert.match(page, /t\("me\.nodes\.pagination\.retryLoadMore"\)/);
  assert.match(page, /aria-busy=\{nodesQuery\.isFetchingNextPage\}/);
  // 加载更多失败后仍可点同一按钮重试（onClick 仍调用 fetchNextPage）。
  assert.match(page, /onClick=\{\(\) => void nodesQuery\.fetchNextPage\(\)\}/);
  // 筛选只覆盖已加载页的提示与“加载全部”入口。
  assert.match(page, /meNodeFilterIsPartial\(/);
  assert.match(page, /data-slot="me-nodes-filter-scope"/);
  assert.match(page, /data-slot="me-nodes-load-all"/);
  assert.match(page, /data-slot="me-nodes-empty-load-all"/);
  assert.match(page, /t\("me\.nodes\.filterScopePartial"/);
  assert.match(page, /t\("me\.nodes\.noMatchScoped"/);
  assert.match(page, /t\("me\.nodes\.noMatchScopedDesc"\)/);
  assert.match(page, /t\("me\.nodes\.pagination\.loadAll"\)/);
  assert.match(page, /t\("me\.nodes\.pagination\.loadingAll"\)/);
  // 计数文案走纯函数描述，不再手写 if/else。
  assert.match(page, /meNodeCountDescriptor\(/);
  assert.match(page, /t\(countDescriptor\.key, countDescriptor\.params\)/);
  // 加载全部循环受预算限制，并在失败时停止。
  assert.match(page, /nodesLoadAllPageBudget\(nodes\.length, nodesTotal\)/);
  assert.match(page, /for \(let fetched = 0; fetched < budget; fetched \+= 1\)/);
  assert.match(page, /if \(result\.isError\) break;/);
  // 空态只在真的完整加载后才说“没有匹配的节点”。
  assert.match(page, /filterPartial\s*\?\s*t\("me\.nodes\.noMatchScoped"/);
});

test("all new notification / scope copy exists in both locales", () => {
  for (const key of [
    "filterCountScoped",
    "filterScopePartial",
    "noMatchScoped",
    "noMatchScopedDesc",
  ]) {
    assert.equal(typeof zh.me.nodes[key], "string", `zh missing ${key}`);
    assert.equal(typeof en.me.nodes[key], "string", `en missing ${key}`);
    assert.ok(zh.me.nodes[key].trim());
    assert.ok(en.me.nodes[key].trim());
  }
  for (const key of [
    "loadingMore",
    "retryLoadMore",
    "loadMoreError",
    "loadAll",
    "loadingAll",
  ]) {
    assert.equal(
      typeof zh.me.nodes.pagination[key],
      "string",
      `zh missing pagination.${key}`,
    );
    assert.equal(
      typeof en.me.nodes.pagination[key],
      "string",
      `en missing pagination.${key}`,
    );
  }
  assert.match(zh.me.nodes.filterScopePartial, /已加载/);
  assert.match(en.me.nodes.filterScopePartial, /loaded nodes/);
  assert.match(zh.me.nodes.noMatchScoped, /\{loaded\}/);
  assert.match(en.me.nodes.noMatchScoped, /\{loaded\}/);
});
