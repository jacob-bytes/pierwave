/**
 * HTTP 请求超时。
 *
 * 普通读取 15s 足够；写请求会进入主控的「保存即下发」合并窗口（默认 2.5s）
 * 并等待 Agent 的 ApplyResult（默认 30s），总耗时可能超过 32s。写请求给
 * 45s 兜底，绝不能沿用 15s 把「已保存、等待确认」误报成「保存失败」而诱导
 * 用户重复提交（兑换码 / 订单 / 创建类写路径）。
 */
export const REQUEST_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 45_000;

export function requestTimeoutMs(method?: string | null): number {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized === "GET" || normalized === "HEAD"
    ? REQUEST_TIMEOUT_MS
    : WRITE_TIMEOUT_MS;
}
