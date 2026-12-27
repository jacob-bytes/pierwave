import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { ME_SECTION_IDS } from "../lib/meSections.ts";
import { ORDER_STATUSES } from "../lib/store.ts";

/**
 * 商店 / 订单的源码级契约（项目只有 node:test，没有 DOM 运行时）。
 *
 * 运行时读数（390 / 1440 无溢出、卡片列数、徽章与禁用态、弹窗）由
 * `web/scripts/shots-me-store.mjs` 复验。
 */

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const STORE_PAGE = read("pages/me/Store.tsx");
const STORE_CARD = read("components/me/store/StorePackageCard.tsx");
const PURCHASE_DIALOG = read("components/me/store/StorePurchaseDialog.tsx");
const REDEEM_DIALOG = read("components/me/store/StoreRedeemDialog.tsx");
const ORDERS_PAGE = read("pages/Orders.tsx");
const PACKAGES_PAGE = read("pages/Packages.tsx");
const PACKAGE_FORM = read("components/packages/PackageFormDialog.tsx");
const REDEEM_CODES = read("components/packages/RedeemCodesDialog.tsx");
const APP = read("App.tsx");
const APP_SHELL = read("components/AppShell.tsx");
const BOTTOM_NAV = read("components/me/MeBottomNav.tsx");

/* ------------------------------------------------------------------------- */
/* 路由 / 导航                                                               */
/* ------------------------------------------------------------------------- */

test("store is a top-level route reachable from both role trees", () => {
  // 「我的」只剩四个已验收入口，商店不再混在标签 / 底部导航里。
  assert.deepEqual(
    [...ME_SECTION_IDS],
    ["overview", "subscription", "forwards", "packages"],
  );
  // 管理员与普通用户都能进商店（管理员看的是自己的数据）。
  assert.equal((APP.match(/import\("@\/pages\/me\/Store"\)/g) ?? []).length, 1);
  assert.equal(
    (APP.match(/<Route path="store" element=\{<MeStorePage \/>\} \/>/g) ?? [])
      .length,
    2,
  );
  // 旧书签 /me/store 在两个角色树里都要重定向到顶层 /store。
  assert.equal((APP.match(/path="me\/store"/g) ?? []).length, 2);
  assert.equal(
    (APP.match(/<Navigate to="\/store" replace \/>/g) ?? []).length,
    2,
  );
  // 管理端订单路由只挂在管理员树里。
  assert.match(APP, /const OrdersPage = lazy\(\(\) => import\("@\/pages\/Orders"\)\)/);
  assert.match(APP, /<Route path="orders" element=\{<OrdersPage \/>\} \/>/);
  // 侧栏订单入口紧挨套餐。
  assert.match(
    APP_SHELL,
    /\{ to: "\/packages", labelKey: "nav\.packages", icon: PackageIcon \},\n\s*\/\/[^\n]*\n\s*\{ to: "\/orders", labelKey: "nav\.orders", icon: ReceiptTextIcon \}/,
  );
});

test("normal-user sidebar gets 商店, admin sidebar stays without the entry", () => {
  const userBlock = APP_SHELL.slice(
    APP_SHELL.indexOf("const userNav"),
    APP_SHELL.indexOf("const adminNavGroups"),
  );
  assert.match(userBlock, /to: "\/store"/);
  assert.match(userBlock, /labelKey: "nav\.store"/);
  assert.match(userBlock, /icon: ShoppingBagIcon/);
  assert.match(userBlock, /pathname === "\/store" \|\| pathname\.startsWith\("\/store\/"\)/);
  // 管理端侧栏不加入口：路由仍然保留，直接访问可用。
  const adminBlock = APP_SHELL.slice(
    APP_SHELL.indexOf("const adminNavGroups"),
    APP_SHELL.indexOf("const userNavGroups"),
  );
  assert.doesNotMatch(adminBlock, /\/store/);
  // 390 底部导航只保留四个门户页，商店从侧栏抽屉进入。
  assert.doesNotMatch(BOTTOM_NAV, /store|ShoppingBagIcon/);
});

test("store page owns a portal container and a single sr-only heading", () => {
  assert.match(STORE_PAGE, /data-slot="store-page"/);
  assert.match(
    STORE_PAGE,
    /className="mx-auto w-full max-w-\[1200px\] px-4 py-6"/,
  );
  assert.match(
    STORE_PAGE,
    /<h1 className="sr-only">\{t\("nav\.store"\)\}<\/h1>/,
  );
  // 顶层路由没有 MeShell 的 Outlet context：自己取 summary（带订单轮询开关）。
  assert.match(STORE_PAGE, /useMeSummary\(\{ poll: polling \}\)/);
  assert.doesNotMatch(STORE_PAGE, /useMeShellSummary/);
  // 顶层路由自己的面包屑：管理员没有侧栏入口也必须显示「商店」。
  assert.match(APP_SHELL, /pathname === "\/store" \|\| pathname\.startsWith\("\/store\/"\)/);
  assert.match(APP_SHELL, /storePage[\s\S]*labelKey: "nav\.store"/);
});

/* ------------------------------------------------------------------------- */
/* 用户商店                                                                  */
/* ------------------------------------------------------------------------- */

test("store grid is 1 / 2 / 3 columns and every card is min-w-0", () => {
  assert.match(
    STORE_PAGE,
    /const GRID_CLASS = "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"/,
  );
  assert.match(STORE_PAGE, /className=\{GRID_CLASS\}/);
  // 卡片自身 min-w-0：390 的长套餐名 / 卖点不会把网格撑出横向滚动。
  assert.match(STORE_CARD, /className=\{cn\("min-w-0", className\)\}/);
  assert.match(STORE_CARD, /min-w-0 flex-1 truncate/);
  assert.match(STORE_CARD, /truncate text-xs text-muted-foreground/);
});

test("store filtering and sorting go through the pure helper", () => {
  assert.match(STORE_PAGE, /visibleStorePackages\(data\?\.packages \?\? \[\]\)/);
  assert.match(
    STORE_PAGE,
    /hasInProgressOrder\(\s*data\?\.pending_orders,\s*orderList,\s*item\.id,?\s*\)/,
  );
  assert.match(STORE_PAGE, /isCurrentPackage\(currentIds, item\.id\)/);
});

test("current package badge and per-card facts are rendered", () => {
  assert.match(STORE_CARD, /data-slot="me-store-current-badge"/);
  assert.match(STORE_CARD, /t\("me\.store\.current"\)/);
  assert.match(STORE_CARD, /storeQuotaText\(item\.quota_bytes\)/);
  assert.match(STORE_CARD, /storeSpeedText\(item\.speed_limit_kbps\)/);
  assert.match(
    STORE_CARD,
    /storeForwardChainText\(item\.forward_limit, item\.chain_limit\)/,
  );
  assert.match(STORE_CARD, /formatPriceCents\(item\.price_cents\)/);
});

test("purchase CTA turns into a disabled pending button per package", () => {
  assert.match(
    STORE_CARD,
    /disabled=\{pendingOrder\}/,
  );
  assert.match(STORE_CARD, /t\("me\.store\.pending"\)/);
  assert.match(STORE_CARD, /title=\{pendingOrder \? t\("me\.store\.pendingHint"\)/);
  // 购买确认必须写明并存与用量顺序。
  assert.match(PURCHASE_DIALOG, /t\("me\.store\.purchase\.stacked"\)/);
  assert.match(PURCHASE_DIALOG, /formatPriceCents\(packageItem\.price_cents\)/);
  assert.match(PURCHASE_DIALOG, /t\("common\.days", \{ n: packageItem\.period_days \}\)/);
});

test("current package bar only renders when an active instance exists", () => {
  assert.match(STORE_PAGE, /if \(instances\.length === 0\) return null;/);
  assert.match(STORE_PAGE, /data-slot="me-store-current"/);
  assert.match(STORE_PAGE, /t\("me\.store\.currentBar\.daysLeftOne"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.currentBar\.usedOf"/);
  assert.match(STORE_PAGE, /t\("me\.store\.currentBar\.more"/);
  // exhausted 仍算「有套餐」；expired / disabled 不算。
  assert.match(
    STORE_PAGE,
    /item\.status === "active" \|\| item\.status === "exhausted"/,
  );
});

test("store page has loading / error / empty / grid states", () => {
  assert.match(STORE_PAGE, /store\.isPending \?/);
  assert.match(STORE_PAGE, /store\.isError \?/);
  assert.match(STORE_PAGE, /t\("me\.store\.loadFailed"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.loadError"\)/);
  assert.match(STORE_PAGE, /retrying=\{store\.isFetching\}/);
  assert.match(STORE_PAGE, /onRetry=\{\(\) => void store\.refetch\(\)\}/);
  // 订单区块同样四态：加载 / 错误 / 空 / 列表。
  assert.match(STORE_PAGE, /loading \?/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.empty"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.loadFailed"\)/);
});

test("empty store says the store is not open instead of an error", () => {
  assert.match(STORE_PAGE, /t\("me\.store\.empty\.title"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.empty\.desc"\)/);
  // 404 由 query 层转成 null，页面据此显示空态。
  const QUERIES = read("lib/queries.ts");
  assert.match(QUERIES, /error instanceof ApiError && error\.status === 404\) return null/);
});

test("my orders show status, amount, time and a pending payment note", () => {
  assert.match(STORE_PAGE, /<OrderStatusBadge status=\{order\.status\} \/>/);
  assert.match(STORE_PAGE, /orderAmountText\(order\)/);
  assert.match(STORE_PAGE, /formatDate\(createdAt\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.viewPayment"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.orderNo"\)/);
  assert.match(STORE_PAGE, /<ContactAdminText text=\{t\("me\.store\.orders\.pendingDesc"\)\} \/>/);
  assert.match(STORE_PAGE, /aria-expanded=\{expanded\}/);
});

test("pending orders can be cancelled with confirmation and refresh", () => {
  // 只有 pending 分支渲染取消按钮；paid / fulfilled / cancelled 不显示。
  assert.match(STORE_PAGE, /canCancelOrder\(order\.status\)/);
  assert.match(
    STORE_PAGE,
    /\{pending \? \([\s\S]*t\("me\.store\.orders\.cancel"\)/,
  );
  assert.match(STORE_PAGE, /useCancelStoreOrder\(\)/);
  assert.match(STORE_PAGE, /<AlertDialog/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.cancelTitle"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.cancelDesc"\)/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.cancelConfirm"\)/);
  assert.match(STORE_PAGE, /variant="destructive-solid"/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.cancelSuccess"\)/);
  // 取消成功后由 mutation 刷新订单 / 商店 / 摘要 / 管理端订单缓存。
  const QUERIES = read("lib/queries.ts");
  assert.match(QUERIES, /export function useCancelStoreOrder/);
  assert.match(QUERIES, /api\.me\.store\.cancelOrder\(id\)/);
  assert.match(
    QUERIES,
    /queryKeys\.meStoreOrders[\s\S]*queryKeys\.meSummary[\s\S]*"orders"/,
  );
  const API = read("lib/api.ts");
  assert.match(API, /cancelOrder: \(id: string\)/);
  assert.match(
    API,
    /\/api\/v1\/me\/store\/orders\/\$\{encodeURIComponent\(id\)\}\/cancel/,
  );
});

test("redeem dialog keeps errors and shows the awarded package", () => {
  assert.match(REDEEM_DIALOG, /t\("me\.store\.redeem\.codeRequired"\)/);
  assert.match(REDEEM_DIALOG, /role="alert"/);
  assert.match(REDEEM_DIALOG, /setError\(message\)/);
  assert.match(REDEEM_DIALOG, /t\("me\.store\.redeem\.successTitle"\)/);
  assert.match(REDEEM_DIALOG, /result\.package_name/);
  assert.match(REDEEM_DIALOG, /result\.stacked/);
  assert.match(REDEEM_DIALOG, /result\.expires_at/);
});

/* ------------------------------------------------------------------------- */
/* 管理端：套餐表单 / 列表 / 兑换码                                          */
/* ------------------------------------------------------------------------- */

test("package form has a store block that blocks listing without a price", () => {
  assert.match(PACKAGE_FORM, /t\("packages\.store\.formSection"\)/);
  assert.match(PACKAGE_FORM, /name="store_visible"/);
  assert.match(PACKAGE_FORM, /<Switch/);
  assert.match(PACKAGE_FORM, /form\.register\("store_price_yuan"\)/);
  assert.match(PACKAGE_FORM, /form\.register\("store_sort"\)/);
  assert.match(PACKAGE_FORM, /form\.register\("store_note"\)/);
  assert.match(PACKAGE_FORM, /priceYuanToCents\(values\.store_price_yuan\)/);
  // 表单 schema：上架 + 空价格 → 阻止提交并提示。
  const SCHEMAS = read("lib/schemas.ts");
  assert.match(
    SCHEMAS,
    /values\.store_visible && !values\.store_price_yuan\.trim\(\)/,
  );
  assert.match(SCHEMAS, /t\("packages\.store\.priceRequired"\)/);
  // 5B：商店字段随套餐创建 / 更新同一个请求原子保存，不再单独调 /store。
  assert.doesNotMatch(PACKAGE_FORM, /updatePackageStore/);
  assert.doesNotMatch(PACKAGE_FORM, /sameStoreInput|originalStore/);
  assert.doesNotMatch(PACKAGE_FORM, /packages\.store\.saveFailed/);
  assert.match(PACKAGE_FORM, /const storeInput: UpdatePackageStoreInput = \{/);
  for (const field of [
    "store_visible: storeInput.store_visible,",
    "price_cents: storeInput.price_cents,",
    "store_sort: storeInput.store_sort,",
    "store_note: storeInput.store_note,",
  ]) {
    assert.ok(PACKAGE_FORM.includes(field), `payload missing ${field}`);
  }
  // 主请求仍只有 createPackage / updatePackage 两个入口，且都只调用一次。
  assert.equal((PACKAGE_FORM.match(/createPackage\.mutateAsync\(/g) ?? []).length, 1);
  assert.equal((PACKAGE_FORM.match(/updatePackage\.mutateAsync\(/g) ?? []).length, 1);
  // 失败留在弹窗里：catch 里 setError + toast.error + return，不关闭弹窗。
  const catchBlock = PACKAGE_FORM.slice(
    PACKAGE_FORM.indexOf("} catch (error) {"),
    PACKAGE_FORM.indexOf("toast.success("),
  );
  assert.match(catchBlock, /form\.setError\("root", \{ message \}\)|form\.setError\("store_price_yuan", \{ message \}\)/);
  assert.match(catchBlock, /toast\.error\(message\)/);
  assert.match(catchBlock, /return;/);
  assert.doesNotMatch(catchBlock, /onOpenChange\(false\)/);
  // 成功路径：先 toast.success，再关窗。
  const successAt = PACKAGE_FORM.indexOf("toast.success(");
  const closeAt = PACKAGE_FORM.indexOf("onOpenChange(false);", successAt);
  assert.ok(successAt >= 0 && closeAt > successAt);
  // API 输入类型包含四个商店字段，且更新仍走同一个 PATCH /packages/{id}。
  const API = read("lib/api.ts");
  for (const field of [
    "store_visible?: boolean;",
    "price_cents?: number | null;",
    "store_sort?: number;",
    "store_note?: string | null;",
  ]) {
    assert.match(API, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  // 失败路径里针对后端校验码定位到表单字段，其余落 root。
  assert.match(PACKAGE_FORM, /error\.code === "store\.price_invalid"/);
  assert.match(PACKAGE_FORM, /error\.code === "store\.note_too_long"/);
  assert.match(PACKAGE_FORM, /error\.code === "package\.store_no_nodes"/);
});

test("package list shows listed price / not listed and a redeem action", () => {
  assert.match(PACKAGES_PAGE, /const COLUMN_COUNT = 9;/);
  assert.match(PACKAGES_PAGE, /t\("packages\.store\.listed", \{/);
  assert.match(PACKAGES_PAGE, /price: formatPriceCents\(item\.price_cents\)/);
  assert.match(PACKAGES_PAGE, /t\("packages\.store\.unlisted"\)/);
  assert.match(PACKAGES_PAGE, /t\("packages\.redeem\.action"\)/);
  assert.match(PACKAGES_PAGE, /<RedeemCodesDialog/);
});

test("redeem codes dialog validates count, copies and lists unused codes", () => {
  assert.match(REDEEM_CODES, /isValidRedeemCount\(count\)/);
  assert.match(REDEEM_CODES, /REDEEM_CODE_COUNT_MIN/);
  assert.match(REDEEM_CODES, /REDEEM_CODE_COUNT_MAX/);
  assert.match(REDEEM_CODES, /useCreateRedeemCodes\(\)/);
  assert.match(REDEEM_CODES, /useRedeemCodes\(packageItem\.id, true, open && showUnused\)/);
  assert.match(REDEEM_CODES, /<CopyButton/);
  assert.match(REDEEM_CODES, /dateInputToUnixEndOfDay\(expires\)/);
  assert.match(REDEEM_CODES, /t\("packages\.redeem\.plaintextHint"\)/);
});

/* ------------------------------------------------------------------------- */
/* 管理端：订单页                                                            */
/* ------------------------------------------------------------------------- */

test("orders page maps status to the two admin actions and keeps terminal rows read-only", () => {
  assert.match(ORDERS_PAGE, /orderAction\(order\.status\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.markPaid"\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.fulfill"\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.readonly"\)/);
  assert.match(ORDERS_PAGE, /useMarkOrderPaid\(\)/);
  assert.match(ORDERS_PAGE, /useFulfillOrder\(\)/);
  // 订单优先带 username：只有旧后端缺用户名时才启用用户列表补全。
  assert.match(ORDERS_PAGE, /ordersNeedUsernameFallback\(orders\.data \?\? \[\]\)/);
  assert.match(ORDERS_PAGE, /useUsers\("", \{ enabled: needsUsernameFallback \}\)/);
  assert.match(ORDERS_PAGE, /orderUsername\(order, usernames\)/);
  // 两个动作都二次确认，不在列表里误点就改状态。
  assert.match(ORDERS_PAGE, /<AlertDialog/);
  assert.match(ORDERS_PAGE, /t\("orders\.markPaidDesc"\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.fulfillDesc"\)/);
});

test("orders page covers loading / empty / filtered empty / error states", () => {
  assert.match(ORDERS_PAGE, /SkeletonTable rows=\{5\} columns=\{COLUMN_COUNT\}/);
  assert.match(ORDERS_PAGE, /SkeletonCard/);
  assert.match(ORDERS_PAGE, /t\("orders\.emptyTitle"\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.emptyFiltered"\)/);
  assert.match(ORDERS_PAGE, /t\("orders\.loadFailed"\)/);
  assert.match(ORDERS_PAGE, /onRetry=\{\(\) => void orders\.refetch\(\)\}/);
  // 筛选走 `?status=`，与后端契约一致。
  assert.match(ORDERS_PAGE, /useOrders\(status\)/);
  assert.match(ORDERS_PAGE, /ORDER_STATUSES\.map/);
  const API = read("lib/api.ts");
  assert.match(API, /params\.set\("status", query\.status\)/);
});

/* ------------------------------------------------------------------------- */
/* 文案边界                                                                  */
/* ------------------------------------------------------------------------- */

test("user-facing store strings never leak internal field names", () => {
  const forbidden = ["node_ratio", "direction", "store_visible", "price_cents"];
  const strings = JSON.stringify(zh.me.store) + JSON.stringify(en.me.store);
  for (const field of forbidden) {
    assert.ok(!strings.includes(field), `store copy leaks ${field}`);
  }
});

test("every new admin / store key exists in both dictionaries", () => {
  const keys = [
    "nav.orders",
    "orders.title",
    "orders.columns.user",
    "orders.columns.package",
    "orders.columns.amount",
    "orders.columns.status",
    "orders.columns.createdAt",
    "orders.columns.actions",
    "orders.markPaidTitle",
    "orders.markPaidDesc",
    "orders.fulfillTitle",
    "orders.fulfillDesc",
    "orders.emptyFiltered",
    "orders.filterAll",
    "packages.store.listColumn",
    "packages.store.listed",
    "packages.store.unlisted",
    "packages.store.formSection",
    "packages.store.visibleLabel",
    "packages.store.priceRange",
    "packages.store.priceRequired",
    "packages.store.noteRange",
    "packages.store.saveFailed",
    "packages.redeem.title",
    "packages.redeem.countHint",
    "packages.redeem.countRange",
    "packages.redeem.expires",
    "packages.redeem.generated",
    "packages.redeem.plaintextHint",
    "packages.redeem.unusedTitle",
    "packages.redeem.unusedEmpty",
    "packages.redeem.noExpiry",
    "me.store.current",
    "me.store.currentBar.daysLeft",
    "me.store.currentBar.daysLeftOne",
    "me.store.currentBar.usedOf",
    "me.store.currentBar.more",
    "me.store.facts.traffic",
    "me.store.facts.speed",
    "me.store.facts.forward",
    "me.store.facts.forwardChain",
    "me.store.facts.forwardChainOneForward",
    "me.store.facts.forwardChainOneChain",
    "me.store.facts.forwardChainOneEach",
    "me.store.perDays",
    "me.store.purchase.desc",
    "me.store.purchase.note",
    "me.store.purchase.stacked",
    "me.store.purchase.success",
    "me.store.purchase.error",
    "me.store.redeem.title",
    "me.store.redeem.codeRequired",
    "me.store.redeem.successStacked",
    "me.store.redeem.successNotStacked",
    "me.store.orders.title",
    "me.store.orders.viewPayment",
    "me.store.orders.hidePayment",
    "me.store.orders.orderNo",
    "me.store.orders.pendingDesc",
    "me.store.orders.cancel",
    "me.store.orders.cancelTitle",
    "me.store.orders.cancelDesc",
    "me.store.orders.cancelConfirm",
    "me.store.orders.cancelSuccess",
    "me.store.orders.cancelError",
  ];
  for (const key of keys) {
    assert.notEqual(hasKey(zh, key), undefined, `zh-CN missing ${key}`);
    assert.notEqual(hasKey(en, key), undefined, `en missing ${key}`);
  }
});

test("price copy always renders as ¥ with integer or two decimals", () => {
  // 所有价格展示都走同一个格式化函数，不在页面里手拼 `¥`。
  assert.doesNotMatch(STORE_CARD, /¥\$\{/);
  assert.doesNotMatch(STORE_PAGE, /¥\$\{/);
  assert.doesNotMatch(ORDERS_PAGE, /¥\$\{/);
  const STORE_LIB = read("lib/store.ts");
  assert.match(STORE_LIB, /`¥\$\{yuan\}`/);
  assert.match(STORE_LIB, /yuan\.toFixed\(2\)/);
});

test("duplicate pending copy matches the member reality (wait for admin or cancel)", () => {
  // 会员端没有支付按钮：旧文案「请先完成支付」会让人无处可点。
  const zhCopy = zh.errors["store.duplicate_pending"];
  const enCopy = en.errors["store.duplicate_pending"];
  assert.match(zhCopy, /等待管理员/);
  assert.match(zhCopy, /取消/);
  assert.doesNotMatch(zhCopy, /完成支付/);
  assert.match(enCopy, /wait for an administrator/i);
  assert.match(enCopy, /cancel/i);
  assert.doesNotMatch(enCopy, /pay or cancel/i);
});

test("orders page offers a combined todo filter while keeping the pending filter", () => {
  // 待处理 = 待支付 + 已支付未开通；原有 pending 单项筛选仍在 ORDER_STATUSES 里。
  assert.match(ORDERS_PAGE, /filterTodo/);
  assert.match(ORDERS_PAGE, /<SelectItem value="todo">/);
  assert.match(ORDERS_PAGE, /orderNeedsAdminAction\(order\.status\)/);
  assert.ok(ORDER_STATUSES.includes("pending"));
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.orders.filterTodo, "string");
    assert.equal(typeof locale.me.store.orders.refresh, "string");
  }
  assert.match(zh.orders.filterTodo, /待支付/);
  assert.match(zh.orders.filterTodo, /已支付/);
  assert.match(en.orders.filterTodo, /pending/i);
  assert.match(en.orders.filterTodo, /paid/i);
});

/* ------------------------------------------------------------------------- */
/* Round 3：价格变更 / 会员进行中订单 / 兑换码 / 退款展示                     */
/* ------------------------------------------------------------------------- */

test("purchase dialog submits expected_price_cents and re-confirms on price change", () => {
  assert.match(PURCHASE_DIALOG, /expected_price_cents: packageItem\.price_cents/);
  assert.match(PURCHASE_DIALOG, /isStorePriceChangedError\(error\)/);
  assert.match(PURCHASE_DIALOG, /t\("me\.store\.purchase\.priceChanged"\)/);
  assert.match(PURCHASE_DIALOG, /data-slot="me-store-price-changed"/);
  assert.match(PURCHASE_DIALOG, /role="alert"/);
  // 价格变更时刷新商店 / 摘要，并且错误分支 return（不关闭弹窗）。
  assert.match(PURCHASE_DIALOG, /queryKeys\.meStore/);
  assert.match(PURCHASE_DIALOG, /queryKeys\.meSummary/);
  assert.match(PURCHASE_DIALOG, /setRefreshingPrice\(true\)/);
  // 弹窗拿刷新后的列表价格：旧快照只作找不到时的回退。
  assert.match(
    STORE_PAGE,
    /packages\.find\(\(item\) => item\.id === purchaseTarget\.id\) \?\? purchaseTarget/,
  );
  assert.match(STORE_PAGE, /packageItem=\{livePurchaseTarget\}/);
  // 词典里同时有后端 409 错误码与 UI 提示。
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.errors["store.price_changed"], "string");
    assert.equal(typeof locale.me.store.purchase.priceChanged, "string");
    assert.equal(typeof locale.me.store.purchase.refreshingPrice, "string");
  }
  assert.match(zh.errors["store.price_changed"], /价格已更新/);
  assert.match(en.errors["store.price_changed"], /price has changed/i);
});

test("paid member orders count as in progress and cannot be bought again", () => {
  // Store CTA 同时看 pending_orders 与订单列表里的 paid。
  assert.match(STORE_PAGE, /hasInProgressOrder\(/);
  assert.match(STORE_PAGE, /orderInProgress\(order\.status\)/);
  // paid 订单有展开说明，但没有自助取消按钮；只有 pending 有取消。
  assert.match(STORE_PAGE, /order\.status === "paid" \?/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.paidPendingDesc"\)/);
  assert.match(STORE_PAGE, /\{pending \? \(/);
  assert.match(STORE_PAGE, /canCancelOrder\(order\.status\)/);
  // 文案改成等待管理员确认/开通，不再写「待支付后再次购买」。
  assert.match(zh.me.store.pending, /进行中/);
  assert.match(zh.me.store.pendingHint, /等待管理员/);
  assert.match(zh.me.store.pendingHint, /取消/);
  assert.match(en.me.store.pending, /in progress/i);
  assert.match(en.me.store.pendingHint, /in progress/i);
  assert.match(zh.errors["store.duplicate_pending"], /确认\/开通/);
  assert.match(zh.errors["store.duplicate_pending"], /取消/);
  assert.match(en.errors["store.duplicate_pending"], /in progress/i);
  assert.match(en.errors["store.duplicate_pending"], /cancel/i);
});

test("redeem-provider orders show Redeem code instead of ¥0 in both lists", () => {
  // 纯函数覆盖在 lib/store.test.mjs；这里确认 UI 使用统一 helper。
  assert.match(STORE_PAGE, /orderAmountText\(order\)/);
  assert.match(ORDERS_PAGE, /orderAmountText\(order\)/);
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.orders.providerRedeem, "string");
  }
  assert.equal(zh.orders.providerRedeem, "兑换码");
  assert.match(en.orders.providerRedeem, /redeem code/i);
});

test("member order list shows refunded badge and refund note", () => {
  assert.match(STORE_PAGE, /data-slot="me-store-order-refunded"/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.refunded"\)/);
  assert.match(STORE_PAGE, /data-slot="me-store-order-refund-note"/);
  assert.match(STORE_PAGE, /t\("me\.store\.orders\.refundNote"\)/);
  assert.match(STORE_PAGE, /orderRefunded\(order\)/);
  assert.match(STORE_PAGE, /orderRefundNote\(order\)/);
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.me.store.orders.refunded, "string");
    assert.equal(typeof locale.me.store.orders.refundNote, "string");
  }
  assert.equal(zh.me.store.orders.refunded, "已退款");
  assert.equal(en.me.store.orders.refunded, "Refunded");
});
