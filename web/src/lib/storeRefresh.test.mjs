import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ME_STORE_POLL_MS,
  hasOpenStoreOrders,
  hasPendingStoreOrders,
  memberStoreOrdersRefetchInterval,
  memberStorePolling,
} from "./storeRefresh.ts";
import { adminTodoOrderCount, orderNeedsAdminAction } from "./navBadge.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const order = (status) => ({ id: `o-${status}`, status });

test("pending / paid orders trigger polling; terminal / empty / missing do not", () => {
  assert.equal(ME_STORE_POLL_MS, 15_000);
  assert.ok(ME_STORE_POLL_MS >= 15_000 && ME_STORE_POLL_MS <= 30_000);

  for (const status of ["pending", "paid"]) {
    assert.equal(hasOpenStoreOrders([order(status)]), true, status);
    assert.equal(hasOpenStoreOrders([order("fulfilled"), order(status)]), true, status);
    assert.equal(memberStoreOrdersRefetchInterval([order(status)]), ME_STORE_POLL_MS, status);
  }
  for (const status of ["fulfilled", "cancelled"]) {
    assert.equal(hasOpenStoreOrders([order(status)]), false, status);
    assert.equal(memberStoreOrdersRefetchInterval([order(status)]), false, status);
  }
  for (const value of [[], null, undefined]) {
    assert.equal(hasOpenStoreOrders(value), false, String(value));
    assert.equal(memberStoreOrdersRefetchInterval(value), false, String(value));
  }
  // 未知状态不当作待处理，避免轮询永远停不下来。
  assert.equal(hasOpenStoreOrders([order("mystery")]), false);
});

test("pending_orders on the store snapshot also means poll", () => {
  assert.equal(hasPendingStoreOrders([{ package_id: "p1" }]), true);
  assert.equal(hasPendingStoreOrders(["p1"]), true);
  assert.equal(hasPendingStoreOrders([]), false);
  assert.equal(hasPendingStoreOrders(null), false);
  assert.equal(hasPendingStoreOrders(undefined), false);
});

test("memberStorePolling combines orders and pending_orders", () => {
  assert.equal(memberStorePolling({ orders: [order("pending")] }), true);
  assert.equal(memberStorePolling({ orders: [order("paid")] }), true);
  assert.equal(memberStorePolling({ pendingOrders: ["p1"] }), true);
  assert.equal(
    memberStorePolling({
      orders: [order("fulfilled")],
      pendingOrders: [],
    }),
    false,
  );
  assert.equal(memberStorePolling({}), false);
});

test("member polling mirrors the admin todo statuses (pending + paid)", () => {
  for (const status of ["pending", "paid", "fulfilled", "cancelled", "mystery"]) {
    assert.equal(
      hasOpenStoreOrders([order(status)]),
      orderNeedsAdminAction(status),
      status,
    );
  }
});

test("admin sidebar badge counts pending + paid and does not drop after mark-paid", () => {
  // mark-paid 把 pending → paid：数量必须保持 1，不能降成 0。
  const before = [order("pending")];
  const after = [order("paid")];
  assert.equal(adminTodoOrderCount(before), 1);
  assert.equal(adminTodoOrderCount(after), 1);
  // 混合订单只统计需要管理员处理的两种。
  assert.equal(
    adminTodoOrderCount([
      order("pending"),
      order("paid"),
      order("fulfilled"),
      order("cancelled"),
      order("paid"),
    ]),
    3,
  );
  assert.equal(adminTodoOrderCount([]), 0);
  assert.equal(adminTodoOrderCount(null), 0);
  assert.equal(adminTodoOrderCount(undefined), 0);
  // 缺 status 的脏数据不计数，但也不崩。
  assert.equal(adminTodoOrderCount([{}]), 0);
});

test("queries wire member polling only where requested (no global member-page polling)", () => {
  const queries = read("lib/queries.ts");
  const ordersBlock = queries.slice(
    queries.indexOf("export function useMeStoreOrders("),
    queries.indexOf("export function useCreateStoreOrder("),
  );
  assert.match(ordersBlock, /memberStoreOrdersRefetchInterval\(query\.state\.data\)/);
  assert.match(ordersBlock, /refetchIntervalInBackground: false/);
  assert.match(ordersBlock, /useRefetchWhenVisible\(query\.refetch, hasOpenStoreOrders\(query\.data\)\)/);

  const storeBlock = queries.slice(
    queries.indexOf("export function useMeStore("),
    queries.indexOf("export function useMeStoreOrders("),
  );
  assert.match(storeBlock, /options\.poll \|\| hasPendingStoreOrders\(query\.state\.data\?\.pending_orders\)/);
  assert.match(storeBlock, /refetchIntervalInBackground: false/);

  const summaryBlock = queries.slice(
    queries.indexOf("export function useMeSummary("),
    queries.indexOf("export function useMeSummaryNodes("),
  );
  assert.match(summaryBlock, /poll\?: boolean;/);
  assert.match(summaryBlock, /refetchInterval: options\?\.poll \? ME_STORE_POLL_MS : false/);
  assert.match(summaryBlock, /refetchIntervalInBackground: false/);

  // MeShell 调 useMeSummary 不传 poll：其它 /me 页面不轮询。
  const shell = read("components/me/MeShell.tsx");
  assert.match(shell, /useMeSummary\(\s*section\?\.id === "subscription"\s*\? \{ nodesLimit: ME_NODES_PAGE_SIZE \}\s*:\s*undefined,?\s*\)/);

  // Store 页把订单是否未完成传给 store / summary，并在订单收尾时失效套餐摘要。
  const storePage = read("pages/me/Store.tsx");
  assert.match(storePage, /const orders = useMeStoreOrders\(\);/);
  assert.match(storePage, /const store = useMeStore\(\{ poll: openOrders \}\);/);
  assert.match(storePage, /memberStorePolling\(\{\s*orders: orders\.data,\s*pendingOrders: store\.data\?\.pending_orders,/);
  assert.match(storePage, /const summary = useMeSummary\(\{ poll: polling \}\);/);
  assert.match(storePage, /previousPolling\.current && !polling/);
  assert.match(storePage, /invalidateQueries\(\{ queryKey: queryKeys\.meStore \}\)/);
  assert.match(storePage, /invalidateQueries\(\{ queryKey: queryKeys\.meSummary \}\)/);
});

test("store orders card has a manual refresh that refetches orders, store and summary", () => {
  const storePage = read("pages/me/Store.tsx");
  assert.match(storePage, /data-slot="me-store-orders-refresh"/);
  assert.match(storePage, /t\("me\.store\.orders\.refresh"\)/);
  assert.match(storePage, /onRefresh=\{\(\) => \{/);
  assert.match(storePage, /orders\.refetch\(\),\s*store\.refetch\(\),\s*summary\.refetch\(\)/);
});

test("admin sidebar fetches all orders and counts pending+paid; orders page adds a todo filter", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /useOrders\("", \{/);
  assert.match(shell, /enabled: isAdmin/);
  assert.match(shell, /refetchInterval: 60_000/);
  assert.match(shell, /adminTodoOrderCount\(todoOrders\.data\)/);
  // 独立查询不再只拉 pending：否则 paid 未开通永远不提醒。
  assert.doesNotMatch(shell, /useOrders\("pending"/);

  const orders = read("pages/Orders.tsx");
  assert.match(orders, /type StatusFilter = OrderStatus \| "all" \| "todo"/);
  assert.match(orders, /statusFilter === "all" \|\| statusFilter === "todo" \? "" : statusFilter/);
  assert.match(orders, /orderNeedsAdminAction\(order\.status\)/);
  assert.match(orders, /<SelectItem value="todo">\{t\("orders\.filterTodo"\)\}<\/SelectItem>/);
});
