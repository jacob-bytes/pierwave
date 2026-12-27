/**
 * 会员订阅链接的可用性判定（纯逻辑）。
 *
 * 后端在无有效套餐时 `/api/v1/sub` 仍返回 200 空 proxies，`/me/summary` 也
 * 仍会带订阅地址；前端不能因此展示一个可复制 / 可扫码的「死链接」。
 * 只有 `usage.status === "active"` 且确实有可用节点时，订阅链接才有意义。
 * 其余状态分别给出状态化空态：
 * - none：没有套餐；
 * - expired：已过期；
 * - exhausted：流量用尽；
 * - disabled：套餐停用；
 * - no-nodes：active 但节点为空（套餐范围没有可用节点）。
 */
export type SubscriptionAvailabilityReason =
  | "active"
  | "none"
  | "expired"
  | "exhausted"
  | "disabled"
  | "no-nodes";

export interface SubscriptionAvailabilitySource {
  usage?: { status?: string | null } | null;
  nodes?: readonly unknown[] | null;
  /**
   * 分页响应的节点总数；旧后端 / 未分页响应缺失时按 `nodes.length` 算。
   * 订阅页首屏只取第一页，`nodes_total` 才是真实总数。
   */
  nodes_total?: number | null;
}

/** 可用节点数：取列表长度与 `nodes_total` 的较大值，兼容分页与旧后端。 */
export function availableNodeCount(
  summary: SubscriptionAvailabilitySource,
): number {
  const listed = summary.nodes?.length ?? 0;
  const total =
    typeof summary.nodes_total === "number" &&
    Number.isFinite(summary.nodes_total) &&
    summary.nodes_total > 0
      ? Math.floor(summary.nodes_total)
      : 0;
  return Math.max(listed, total);
}

export function subscriptionAvailability(
  summary: SubscriptionAvailabilitySource,
): SubscriptionAvailabilityReason {
  const status = summary.usage?.status ?? "none";
  switch (status) {
    case "active":
      return availableNodeCount(summary) > 0 ? "active" : "no-nodes";
    case "expired":
      return "expired";
    case "exhausted":
      return "exhausted";
    case "disabled":
      return "disabled";
    case "none":
    default:
      return "none";
  }
}

/** 是否应该渲染订阅链接 / 复制 / 二维码 / 导入 / 重置。 */
export function hasUsableSubscription(
  summary: SubscriptionAvailabilitySource,
): boolean {
  return subscriptionAvailability(summary) === "active";
}
