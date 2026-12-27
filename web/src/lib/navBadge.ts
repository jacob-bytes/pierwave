/**
 * 侧栏计数角标的纯逻辑：0 / 非法值隐藏，超过 99 收成 `99+`。
 *
 * 单独放在 `lib/` 是为了 `node --test` 能覆盖 0、负数、小数与上限，
 * 不用在 DOM 里测一个只是加减法的条件。
 */
export const NAV_BADGE_MAX = 99;

/** `null` = 不显示角标；否则返回角标文本。 */
export function pendingOrderBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.floor(count);
  if (whole <= 0) return null;
  return whole > NAV_BADGE_MAX ? `${NAV_BADGE_MAX}+` : String(whole);
}

/**
 * 管理员仍需处理的订单状态：
 * - pending：待确认收款（标记已支付）；
 * - paid：已收款但尚未开通套餐（开通套餐）。
 *
 * 已开通 / 已取消是终态，不再提醒。会员端的商店轮询使用同一口径。
 */
export function orderNeedsAdminAction(status: string): boolean {
  return status === "pending" || status === "paid";
}

/**
 * 侧栏「订单」角标数量：pending + paid。
 *
 * 只统计 pending 时，管理员点「标记已支付」后该行会从 pending 筛选消失，
 * 若尚未开通套餐就没有任何提醒；把 paid 一并计入，角标在 mark-paid 后不降。
 */
export function adminTodoOrderCount(
  orders: readonly { status?: string | null }[] | null | undefined,
): number {
  return (orders ?? []).filter((order) =>
    orderNeedsAdminAction(order.status ?? ""),
  ).length;
}
