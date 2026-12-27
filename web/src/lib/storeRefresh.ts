import { orderNeedsAdminAction } from "./navBadge.ts";

/**
 * 会员商店的自动刷新纯逻辑。
 *
 * 管理员在后台「标记已支付」→「开通套餐」两步完成后，会员浏览器不会收到
 * 任何推送；全局又关闭了 `refetchOnWindowFocus`。所以只要会员名下还有
 * `pending`（待支付）或 `paid`（已支付未开通）订单，`/me/store`、
 * `/me/store/orders` 与 `/me/summary` 就要按可见性轮询，直到订单进入终态。
 *
 * 判定与管理员侧栏角标同一口径（`orderNeedsAdminAction`）：
 * pending / paid 需要管理员处理，fulfilled / cancelled 不需要。
 */
export const ME_STORE_POLL_MS = 15_000;

export interface StoreOrderLike {
  status?: string | null;
}

/** 会员名下有需要等待管理员处理的订单（待支付或已支付未开通）。 */
export function hasOpenStoreOrders(
  orders: readonly StoreOrderLike[] | null | undefined,
): boolean {
  return (orders ?? []).some((order) => orderNeedsAdminAction(order.status ?? ""));
}

/** `/me/store` 快照里的 `pending_orders`（订单对象或 id 数组都算）。 */
export function hasPendingStoreOrders(
  pendingOrders: readonly unknown[] | null | undefined,
): boolean {
  return (pendingOrders?.length ?? 0) > 0;
}

/** 会员订单列表的轮询间隔：有未完成订单才轮询。 */
export function memberStoreOrdersRefetchInterval(
  orders: readonly StoreOrderLike[] | null | undefined,
): number | false {
  return hasOpenStoreOrders(orders) ? ME_STORE_POLL_MS : false;
}

/**
 * 商店页三个查询共用的轮询条件：
 * 订单列表有 pending/paid，或商店快照仍带 pending_orders。
 */
export function memberStorePolling(input: {
  orders?: readonly StoreOrderLike[] | null;
  pendingOrders?: readonly unknown[] | null;
}): boolean {
  return hasOpenStoreOrders(input.orders) || hasPendingStoreOrders(input.pendingOrders);
}
