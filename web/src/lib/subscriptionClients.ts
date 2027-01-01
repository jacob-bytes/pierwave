/**
 * 订阅导入的常用客户端与一键跳转（deep link）。
 *
 * 客户端快捷项只映射到后端已有的订阅格式，不新增 target：
 * - Clash Verge / mihomo → `clash`（默认格式，链接不带 `target`）
 * - Shadowrocket → `shadowrocket`
 * - sing-box → `singbox-full`（完整配置；片段已适配 1.12+ 的 rule_set / action: reject，
 *   但完整配置含 DNS / 入站 / 路由，仍是推荐项）
 * - v2rayN → `v2ray`
 *
 * 只有能可靠识别的格式才生成 deep link：stash / surge / egern 等没有通用
 * URL scheme，页面据此隐藏按钮，而不是给用户一个点不开的链接。
 */
import type { SubscriptionFormat } from "./subscriptionFormats.ts";

export const SUBSCRIPTION_CLIENTS = [
  { id: "clashVerge", format: "clash" },
  { id: "shadowrocket", format: "shadowrocket" },
  { id: "singbox", format: "singbox-full" },
  { id: "v2rayn", format: "v2ray" },
] as const satisfies ReadonlyArray<{
  id: string;
  format: SubscriptionFormat;
}>;

export type SubscriptionClient = (typeof SUBSCRIPTION_CLIENTS)[number];
export type SubscriptionClientId = SubscriptionClient["id"];

/** deep link 的客户端协议族，与订阅格式是多对一。 */
export type SubscriptionDeepLinkKind = "clash" | "singbox" | "shadowrocket";

/**
 * 当前格式是否有可用的 deep link。
 *
 * `mihomo` 用 Clash 的 `install-config`；`singbox-full` 与 `singbox` 同属
 * sing-box 客户端；`shadowrocket` 只有自己一个格式。
 */
export function subscriptionDeepLinkKind(
  format: SubscriptionFormat,
): SubscriptionDeepLinkKind | null {
  switch (format) {
    case "clash":
    case "mihomo":
      return "clash";
    case "singbox":
    case "singbox-full":
      return "singbox";
    case "shadowrocket":
      return "shadowrocket";
    default:
      return null;
  }
}

/** Shadowrocket 的 scheme 要求把订阅地址整体做 base64；UTF-8 安全。 */
function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 生成客户端安装 / 导入订阅的 deep link。
 *
 * 不支持的格式、空地址返回 `null`，由调用方隐藏按钮。地址必须整段编码：
 * 订阅链接本身带 `?target=...&rule=...`，不编码会被客户端截断。
 */
export function buildSubscriptionDeepLink(
  url: string,
  format: SubscriptionFormat,
): string | null {
  const target = url.trim();
  if (!target) return null;
  const kind = subscriptionDeepLinkKind(format);
  if (!kind) return null;
  switch (kind) {
    case "clash":
      return `clash://install-config?url=${encodeURIComponent(target)}`;
    case "singbox":
      return `sing-box://import-remote-profile?url=${encodeURIComponent(target)}`;
    case "shadowrocket":
      return `shadowrocket://add/sub://${base64Utf8(target)}`;
  }
}
