import assert from "node:assert/strict";
import test from "node:test";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import { ApiError } from "./apiError.ts";
import {
  ORDER_STATUSES,
  REDEEM_CODE_COUNT_MAX,
  REDEEM_CODE_COUNT_MIN,
  canCancelOrder,
  centsToPriceYuanInput,
  daysRemaining,
  formatPriceCents,
  hasInProgressOrder,
  hasPendingOrder,
  inProgressPackageIds,
  isCurrentPackage,
  isOrderStatus,
  isRefundConfirmationRequiredError,
  isStorePriceChangedError,
  isValidPriceYuanInput,
  isValidRedeemCount,
  normalizeRedeemCode,
  orderAction,
  orderAmountText,
  orderInProgress,
  orderPackageName,
  orderRefundNote,
  orderRefunded,
  orderStatusLabel,
  orderStatusTone,
  orderUsername,
  packagePurchaseCta,
  pendingPackageIds,
  priceYuanToCents,
  storeForwardChainText,
  storePeriodText,
  storeQuotaText,
  storeSpeedText,
  visibleStorePackages,
} from "./store.ts";

const GB = 1024 ** 3;
const DAY = 86_400;

function withLocale(locale, fn) {
  setCurrentLocale(locale);
  try {
    fn();
  } finally {
    setCurrentLocale("zh-CN");
  }
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

function storePackage(overrides = {}) {
  return {
    id: "pkg-1",
    name: "轻量 50G",
    price_cents: 2_900,
    period_days: 30,
    quota_bytes: 50 * GB,
    speed_limit_kbps: 100_000,
    forward_limit: 3,
    chain_limit: 1,
    store_sort: 0,
    store_visible: true,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 价格                                                                */
/* ------------------------------------------------------------------ */

test("formatPriceCents keeps integers bare and uses two decimals otherwise", () => {
  assert.equal(formatPriceCents(9_900), "¥99");
  assert.equal(formatPriceCents(2_900), "¥29");
  assert.equal(formatPriceCents(9_950), "¥99.50");
  assert.equal(formatPriceCents(9_999), "¥99.99");
  assert.equal(formatPriceCents(1), "¥0.01");
  assert.equal(formatPriceCents(0), "¥0");
  assert.equal(formatPriceCents(1_234_500), "¥12345");
  // 脏数据不渲染成 ¥NaN / ¥-1。
  for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(formatPriceCents(value), "—");
  }
});

test("yuan input validation rejects malformed money before submit", () => {
  for (const value of ["", "  ", "99", "99.5", "99.50", "0.01"]) {
    assert.equal(isValidPriceYuanInput(value), true, value);
  }
  // 后端对显式 price_cents <= 0 一律 400：0 在前端也不合法。
  for (const value of ["0", "0.00", "-1", "99.999", "abc", "1,000", "1e3", "99."]) {
    assert.equal(isValidPriceYuanInput(value), false, value);
  }
  assert.equal(isValidPriceYuanInput("1000000"), true);
  assert.equal(isValidPriceYuanInput("1000000.01"), false);
});

test("yuan ↔ cents round-trips without float drift", () => {
  assert.equal(priceYuanToCents("99"), 9_900);
  assert.equal(priceYuanToCents("99.5"), 9_950);
  assert.equal(priceYuanToCents("0.01"), 1);
  assert.equal(priceYuanToCents(""), null);
  assert.equal(priceYuanToCents("abc"), null);
  assert.equal(centsToPriceYuanInput(9_900), "99");
  assert.equal(centsToPriceYuanInput(9_950), "99.50");
  assert.equal(centsToPriceYuanInput(null), "");
  assert.equal(centsToPriceYuanInput(undefined), "");
});

/* ------------------------------------------------------------------ */
/* 上架过滤 / 排序                                                     */
/* ------------------------------------------------------------------ */

test("visibleStorePackages drops explicit unlisted rows and keeps missing flags", () => {
  const items = [
    storePackage({ id: "a", name: "A", store_visible: false }),
    storePackage({ id: "b", name: "B", store_visible: true }),
    // 旧后端不返回 store_visible：不能误判成未上架。
    { id: "c", name: "C" },
  ];
  assert.deepEqual(
    visibleStorePackages(items).map((item) => item.id),
    ["b", "c"],
  );
});

test("visibleStorePackages sorts by store_sort DESC with stable tie-breaks", () => {
  const items = [
    storePackage({ id: "c", name: "C", store_sort: 2 }),
    storePackage({ id: "a", name: "A", store_sort: 0 }),
    storePackage({ id: "b", name: "B", store_sort: 1 }),
    // 同权重按价格升序，再按名称 / id；输入顺序不能影响结果。
    storePackage({ id: "d2", name: "D", store_sort: 1, price_cents: 3_000 }),
    storePackage({ id: "d1", name: "D", store_sort: 1, price_cents: 2_000 }),
    // 缺失 / 非法排序值按 0 处理，不会把条目丢到 NaN 位置。
    storePackage({ id: "e", name: "E", store_sort: undefined }),
  ];
  assert.deepEqual(
    visibleStorePackages(items).map((item) => item.id),
    ["c", "d1", "b", "d2", "a", "e"],
  );
  // 不改动入参顺序。
  assert.equal(items[0].id, "c");
});

test("visibleStorePackages keeps the backend order when store_sort is absent", () => {
  // 用户端契约不返回 store_sort（后端已排序）：不能再按价格重排一遍。
  const items = [
    { id: "pkg-lite", name: "Lite", price_cents: 2_900 },
    { id: "pkg-year", name: "Yearly", price_cents: 99_000 },
    { id: "pkg-pro", name: "Pro", price_cents: 9_950 },
  ];
  assert.deepEqual(
    visibleStorePackages(items).map((item) => item.id),
    ["pkg-lite", "pkg-year", "pkg-pro"],
  );
});

test("isCurrentPackage marks only ids listed by the backend", () => {
  assert.equal(isCurrentPackage(["pkg-1"], "pkg-1"), true);
  assert.equal(isCurrentPackage(["pkg-1"], "pkg-2"), false);
  assert.equal(isCurrentPackage([], "pkg-1"), false);
  assert.equal(isCurrentPackage(undefined, "pkg-1"), false);
});

/* ------------------------------------------------------------------ */
/* 待处理订单                                                          */
/* ------------------------------------------------------------------ */

test("pending_orders accepts both id lists and order objects", () => {
  assert.deepEqual([...pendingPackageIds(["pkg-1", "pkg-2"])], ["pkg-1", "pkg-2"]);
  assert.deepEqual(
    [
      ...pendingPackageIds([
        { package_id: "pkg-3" },
        { package: { id: "pkg-4" } },
        { package_id: null },
        {},
      ]),
    ],
    ["pkg-3", "pkg-4"],
  );
  assert.equal(hasPendingOrder([{ package_id: "pkg-1" }], "pkg-1"), true);
  assert.equal(hasPendingOrder(["pkg-1"], "pkg-2"), false);
  assert.equal(hasPendingOrder(null, "pkg-1"), false);
  assert.equal(hasPendingOrder(undefined, "pkg-1"), false);
});

test("paid orders count as in-progress for the member purchase CTA", () => {
  for (const status of ["pending", "paid"]) {
    assert.equal(orderInProgress(status), true, status);
  }
  for (const status of ["fulfilled", "cancelled", "mystery", "", null, undefined]) {
    assert.equal(orderInProgress(status), false, String(status));
  }
  const orders = [
    { package_id: "pkg-paid", status: "paid" },
    { package_id: "pkg-pending", status: "pending" },
    { package_id: "pkg-done", status: "fulfilled" },
    { package_id: "pkg-cancelled", status: "cancelled" },
    // 嵌套形状也接住。
    { package: { id: "pkg-nested" }, status: "paid" },
  ];
  // 旧后端 pending_orders 只有 pending 时，订单列表里的 paid 也要占住 CTA。
  assert.equal(hasInProgressOrder(["pkg-x"], orders, "pkg-x"), true);
  assert.equal(hasInProgressOrder([], orders, "pkg-paid"), true);
  assert.equal(hasInProgressOrder([], orders, "pkg-nested"), true);
  assert.equal(hasInProgressOrder([], orders, "pkg-done"), false);
  assert.equal(hasInProgressOrder([], orders, "pkg-cancelled"), false);
  assert.equal(hasInProgressOrder(null, null, "pkg-paid"), false);
  assert.deepEqual(
    [...inProgressPackageIds(["pkg-x"], orders)].sort(),
    ["pkg-nested", "pkg-paid", "pkg-pending", "pkg-x"],
  );
});

test("packagePurchaseCta guides to the store only when a listed package exists", () => {
  assert.equal(packagePurchaseCta([storePackage()]), "store");
  assert.equal(
    packagePurchaseCta([
      storePackage({ id: "hidden", store_visible: false }),
      storePackage({ id: "shown", store_visible: true }),
    ]),
    "store",
  );
  // 旧后端不返回 store_visible：不当作未上架。
  assert.equal(
    packagePurchaseCta([{ id: "legacy", name: "Legacy", price_cents: 100 }]),
    "store",
  );
  // 全部未上架 / 空 / 缺失 → 联系管理员。
  for (const value of [
    [],
    null,
    undefined,
    [storePackage({ store_visible: false })],
  ]) {
    assert.equal(packagePurchaseCta(value), "contact", JSON.stringify(value));
  }
});

/* ------------------------------------------------------------------ */
/* 订单状态                                                            */
/* ------------------------------------------------------------------ */

test("order status actions are exactly the two valid transitions", () => {
  assert.equal(orderAction("pending"), "mark-paid");
  assert.equal(orderAction("paid"), "fulfill");
  assert.equal(orderAction("fulfilled"), null);
  assert.equal(orderAction("cancelled"), null);
  assert.equal(orderAction("unknown"), null);
  // 状态全集与筛选下拉一一对应。
  assert.deepEqual([...ORDER_STATUSES], [
    "pending",
    "paid",
    "fulfilled",
    "cancelled",
  ]);
  assert.equal(isOrderStatus("paid"), true);
  assert.equal(isOrderStatus("refunded"), false);
});

test("only pending orders are cancellable from the member store", () => {
  assert.equal(canCancelOrder("pending"), true);
  // 已支付 / 已开通 / 已取消 / 未知状态都不显示取消入口。
  for (const status of ["paid", "fulfilled", "cancelled", "refunded", ""]) {
    assert.equal(canCancelOrder(status), false, status);
  }
});

test("order status labels are bilingual and fall back to raw values", () => {
  withLocale("zh-CN", () => {
    assert.equal(orderStatusLabel("pending"), "待支付");
    assert.equal(orderStatusLabel("paid"), "已支付");
    assert.equal(orderStatusLabel("fulfilled"), "已开通");
    assert.equal(orderStatusLabel("cancelled"), "已取消");
    // 未知状态不吞成空串。
    assert.equal(orderStatusLabel("refunded"), "refunded");
  });
  withLocale("en", () => {
    assert.equal(orderStatusLabel("pending"), "Awaiting payment");
    assert.equal(orderStatusLabel("paid"), "Paid");
    assert.equal(orderStatusLabel("fulfilled"), "Activated");
    assert.equal(orderStatusLabel("cancelled"), "Cancelled");
  });
});

test("order status tones reuse the shared four-state palette", () => {
  assert.equal(orderStatusTone("pending"), "warning");
  assert.equal(orderStatusTone("paid"), "primary");
  assert.equal(orderStatusTone("fulfilled"), "primary");
  assert.equal(orderStatusTone("cancelled"), "muted");
  assert.equal(orderStatusTone("nope"), "muted");
});

test("order display fields tolerate flat and nested backend shapes", () => {
  assert.equal(orderUsername({ username: "kenji" }), "kenji");
  assert.equal(orderUsername({ user: { username: "mio" } }), "mio");
  // 后端 Order 只有 user_id：优先用用户列表补全；查不到时显示完整 id，
  // 不再截 8 位（用户超过 200 人时分页列表补不到，前 8 位会撞）。
  const names = new Map([["u-1", "kenji"]]);
  assert.equal(orderUsername({ user_id: "u-1" }, names), "kenji");
  assert.equal(
    orderUsername({ user_id: "3f2a9c1d-aaaa-bbbb" }, names),
    "3f2a9c1d-aaaa-bbbb",
  );
  assert.equal(orderUsername({}), "—");
  assert.equal(orderPackageName({ package_name: "50G" }), "50G");
  // 后端订单字段：优先用下单时的快照。
  assert.equal(
    orderPackageName({
      package_name_snapshot: "50G（旧价）",
      package_name: "50G",
    }),
    "50G（旧价）",
  );
  assert.equal(orderPackageName({ package: { name: "100G" } }), "100G");
  assert.equal(orderPackageName({}), "—");
  assert.equal(orderAmountText({ amount_cents: 9_900 }), "¥99");
  // 兼容只返回 price_cents 的旧形状。
  assert.equal(orderAmountText({ price_cents: 9_950 }), "¥99.50");
  assert.equal(orderAmountText({}), "—");
});

test("redeem-provider orders display Redeem code instead of ¥0 in both languages", () => {
  const redeemOrder = { provider: "redeem", amount_cents: 0 };
  withLocale("zh-CN", () => {
    assert.equal(orderAmountText(redeemOrder), "兑换码");
    assert.equal(orderAmountText({ provider: "manual", amount_cents: 0 }), "¥0");
  });
  withLocale("en", () => {
    assert.equal(orderAmountText(redeemOrder), "Redeem code");
    assert.equal(orderAmountText({ provider: "manual", amount_cents: 2_900 }), "¥29");
  });
  // 有金额但 provider=redeem 也不展示金额。
  withLocale("en", () => {
    assert.equal(
      orderAmountText({ provider: "redeem", amount_cents: 2_900 }),
      "Redeem code",
    );
  });
});

test("order username prefers the order's username even beyond the first 200 users", () => {
  // 前 200 个用户（useUsers("") 的返回）里没有 u-249。
  const first200 = new Map(
    Array.from({ length: 200 }, (_, index) => [`u-${index}`, `user-${index}`]),
  );
  // 后端订单直接带 username：用户超过 200 也能显示正确用户名。
  assert.equal(
    orderUsername({ user_id: "u-249", username: "kenji-249" }, first200),
    "kenji-249",
  );
  // 订单的 username 优先于用户列表里可能过期的同名映射。
  assert.equal(
    orderUsername({ user_id: "u-1", username: "renamed" }, first200),
    "renamed",
  );
  // 缺 username 时回退到用户列表（前 200 内）。
  assert.equal(orderUsername({ user_id: "u-199" }, first200), "user-199");
  // 缺 username 且不在前 200：显示完整 user_id，不截断、不丢信息。
  assert.equal(orderUsername({ user_id: "u-249" }, first200), "u-249");
  // 嵌套 user.username 也兼容。
  assert.equal(orderUsername({ user: { username: "mio" } }), "mio");
});

test("refund markers and price/refund error codes are parsed consistently", () => {
  assert.equal(orderRefunded({ refunded_at: 1_800_000_000 }), true);
  assert.equal(orderRefunded({ refunded_at: null }), false);
  assert.equal(orderRefundNote({ refund_note: " 已退款 " }), "已退款");
  assert.equal(orderRefundNote({ refund_note: "   " }), null);

  const priceChanged = new ApiError("价格变了", 409, "store.price_changed");
  assert.equal(isStorePriceChangedError(priceChanged), true);
  assert.equal(
    isStorePriceChangedError(new ApiError("x", 409, "store.duplicate_pending")),
    false,
  );
  assert.equal(isStorePriceChangedError(new Error("x")), false);

  const refundRequired = new ApiError(
    "需要确认退款",
    409,
    "order.refund_confirmation_required",
  );
  assert.equal(isRefundConfirmationRequiredError(refundRequired), true);
  assert.equal(
    isRefundConfirmationRequiredError(
      new ApiError("x", 409, "order.status_conflict"),
    ),
    false,
  );
});

/* ------------------------------------------------------------------ */
/* 套餐事实行                                                          */
/* ------------------------------------------------------------------ */

test("store quota / speed / forward facts are factual and bilingual", () => {
  withLocale("zh-CN", () => {
    assert.equal(storeQuotaText(null), "不限");
    assert.equal(storeQuotaText(0), "不限");
    assert.equal(storeQuotaText(100 * GB), "100 GB");
    assert.equal(storeSpeedText(0), "不限速");
    assert.equal(storeSpeedText(null), "不限速");
    assert.equal(storeSpeedText(100_000), "100 Mbps");
    assert.equal(storeForwardChainText(5, 2), "5 条转发 · 2 条转发链");
    assert.equal(storeForwardChainText(0, 0), "0 条转发 · 0 条转发链");
    assert.equal(storeForwardChainText(null, undefined), "0 条转发 · 0 条转发链");
    assert.equal(storePeriodText(30), "/ 30 天");
    assert.equal(storePeriodText(null), "长期");
  });
  withLocale("en", () => {
    assert.equal(storeQuotaText(null), "Unlimited");
    assert.equal(storeQuotaText(100 * GB), "100 GB");
    assert.equal(storeSpeedText(50_000), "50 Mbps");
    assert.equal(storeSpeedText(0), "Unlimited");
    assert.equal(storeForwardChainText(5, 2), "5 forwards · 2 chains");
    assert.equal(storeForwardChainText(1, 2), "1 forward · 2 chains");
    assert.equal(storeForwardChainText(5, 1), "5 forwards · 1 chain");
    assert.equal(storeForwardChainText(1, 1), "1 forward · 1 chain");
    assert.equal(storePeriodText(30), "/ 30 days");
    assert.equal(storePeriodText(0), "Long-term");
  });
});

test("daysRemaining rounds up and clamps expired plans to zero", () => {
  const now = 1_800_000_000;
  assert.equal(daysRemaining(now + 26 * DAY, now), 26);
  assert.equal(daysRemaining(now + 26 * DAY + 1, now), 27);
  assert.equal(daysRemaining(now + 1, now), 1);
  // 已过期 / 刚好到期：0，而不是负数。
  assert.equal(daysRemaining(now - DAY, now), 0);
  assert.equal(daysRemaining(now, now), 0);
  assert.equal(daysRemaining(null, now), null);
  assert.equal(daysRemaining(undefined, now), null);
  assert.equal(daysRemaining(Number.NaN, now), null);
});

/* ------------------------------------------------------------------ */
/* 兑换码                                                              */
/* ------------------------------------------------------------------ */

test("redeem count accepts 1–100 integers only", () => {
  assert.equal(isValidRedeemCount(1), true);
  assert.equal(isValidRedeemCount(100), true);
  assert.equal(isValidRedeemCount("1"), true);
  assert.equal(isValidRedeemCount(" 100 "), true);
  for (const value of [0, 101, -1, 1.5, "0", "101", "1.5", "abc", ""]) {
    assert.equal(isValidRedeemCount(value), false, String(value));
  }
  assert.equal(REDEEM_CODE_COUNT_MIN, 1);
  assert.equal(REDEEM_CODE_COUNT_MAX, 100);
});

test("redeem code input is trimmed but keeps its case", () => {
  assert.equal(normalizeRedeemCode("  A1B2-C3D4  "), "A1B2-C3D4");
  assert.equal(normalizeRedeemCode("a1b2-c3d4"), "a1b2-c3d4");
  assert.equal(normalizeRedeemCode(""), "");
});

/* ------------------------------------------------------------------ */
/* 词典完整性                                                          */
/* ------------------------------------------------------------------ */

test("every store UI key exists in both dictionaries", () => {
  const keys = [
    "nav.orders",
    "nav.store",
    "me.store.current",
    "me.store.perDays",
    "me.store.longTerm",
    "me.store.buy",
    "me.store.pending",
    "me.store.facts.traffic",
    "me.store.facts.speed",
    "me.store.facts.forward",
    "me.store.facts.unlimited",
    "me.store.facts.speedUnlimited",
    "me.store.facts.forwardChain",
    "me.store.facts.forwardChainOneForward",
    "me.store.facts.forwardChainOneChain",
    "me.store.facts.forwardChainOneEach",
    "me.store.empty.title",
    "me.store.empty.desc",
    "me.store.loadFailed",
    "me.store.loadError",
    "me.store.purchase.title",
    "me.store.purchase.stacked",
    "me.store.purchase.success",
    "me.store.redeem.action",
    "me.store.redeem.successTitle",
    "me.store.redeem.successStacked",
    "me.store.redeem.error",
    "me.store.orders.title",
    "me.store.orders.empty",
    "me.store.orders.viewPayment",
    "me.store.currentBar.daysLeft",
    "me.store.currentBar.usedOf",
    "orderStatus.pending",
    "orderStatus.paid",
    "orderStatus.fulfilled",
    "orderStatus.cancelled",
    "packages.store.listColumn",
    "packages.store.listed",
    "packages.store.unlisted",
    "packages.store.formSection",
    "packages.store.visibleLabel",
    "packages.store.price",
    "packages.store.priceRequired",
    "packages.store.sort",
    "packages.store.note",
    "packages.redeem.action",
    "packages.redeem.title",
    "packages.redeem.count",
    "packages.redeem.generate",
    "packages.redeem.unusedTitle",
    "orders.title",
    "orders.list",
    "orders.emptyTitle",
    "orders.columns.user",
    "orders.markPaid",
    "orders.fulfill",
  ];
  for (const key of keys) {
    assert.notEqual(hasKey(zh, key), undefined, `zh-CN missing ${key}`);
    assert.notEqual(hasKey(en, key), undefined, `en missing ${key}`);
  }
});
