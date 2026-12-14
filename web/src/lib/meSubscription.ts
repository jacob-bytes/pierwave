import type { MeSummary } from "@/lib/api";
import {
  DEFAULT_SUBSCRIPTION_FORMAT,
  withSubscriptionFormat,
  type SubscriptionFormat,
} from "./subscriptionFormats.ts";

/** 订阅更新时间只需要这两个可选来源；测试可以直接传最小对象。 */
export interface SubscriptionUpdateSource {
  subscription?: {
    /** 订阅短码最后一次重置的时间。 */
    updated_at?: number | null;
    /** 订阅内容最后一次变化的时间（新后端字段）。 */
    content_updated_at?: number | null;
  } | null;
  nodes?: readonly { updated_at?: number | null }[] | null;
}

function timestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** 订阅短码 / 链接本身的更新时间；旧字段，始终可用。 */
export function subscriptionLinkUpdatedAt(
  summary: SubscriptionUpdateSource,
): number | null {
  return timestamp(summary.subscription?.updated_at);
}

/**
 * 订阅内容的实际更新时间。
 *
 * 优先使用后端新增的 `subscription.content_updated_at`；旧后端没有该字段时
 * 退而从 `nodes[].updated_at` 取最大值（节点变更才是订阅内容变化）。
 * 两者都没有时返回 `null`，调用方回退到链接时间并标明语义，不能把链接
 * 重置时间当成配置更新时间。
 */
export function subscriptionContentUpdatedAt(
  summary: SubscriptionUpdateSource,
): number | null {
  const declared = timestamp(summary.subscription?.content_updated_at);
  if (declared !== null) return declared;
  let newest = 0;
  for (const node of summary.nodes ?? []) {
    const at = timestamp(node?.updated_at);
    if (at !== null && at > newest) newest = at;
  }
  return newest > 0 ? newest : null;
}

/**
 * 订阅地址是后端返回的站内相对路径；复制、二维码都要绝对 URL。
 * 概览的快捷复制与订阅页共用，避免两处拼出不同链接。
 */
export function absoluteSubscriptionUrl(summary: MeSummary): string {
  const raw = summary.subscription?.url || summary.subscription_url;
  const fallback = `${window.location.origin}/api/v1/sub/${encodeURIComponent(
    summary.user.short_code,
  )}`;
  if (!raw) return fallback;
  try {
    return new URL(raw, window.location.origin).toString();
  } catch {
    return fallback;
  }
}

/** 默认格式（clash）不写 `?target=`，与订阅页初始状态一致。 */
export function subscriptionUrl(
  summary: MeSummary,
  format: SubscriptionFormat = DEFAULT_SUBSCRIPTION_FORMAT,
): string {
  return withSubscriptionFormat(absoluteSubscriptionUrl(summary), format);
}
