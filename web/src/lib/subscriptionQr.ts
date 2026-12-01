/**
 * 订阅二维码导出 PNG 的文件名。
 *
 * 文件名必须带格式，用户同时存 clash / sing-box / Shadowrocket 三份时
 * 不会互相覆盖；用户名只保留安全字符，避免下载路径穿越。
 */
import type { SubscriptionFormat } from "./subscriptionFormats.ts";

export function subscriptionQrFilename(
  username: string,
  format: SubscriptionFormat,
): string {
  const safe = username
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
  return safe
    ? `subscription-${safe}-${format}.png`
    : `subscription-${format}.png`;
}
