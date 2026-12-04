/**
 * 订阅泄露预警（`GET /api/v1/me/security/subscription-alert`）的展示逻辑。
 *
 * 后端只给布尔 `suspected`、原因码与计数；文案全部在这里归类：
 * - 只认严格 `true`，缺字段 / 字符串 "true" 都不点亮预警；
 * - 原因码兼容常见的多 IP / 爬虫 UA 别名，未知码原样展示，不吞掉新枚举；
 * - `window_seconds` 是多 IP 判定的滑动窗口（后端当前 10 分钟），
 *   `fetch_count` 是 24 小时口径；展示时分别说明，不把两件事混成一句。
 *
 * 预警条只是提示，不拦截任何操作；关闭状态记录在 `sessionStorage`，
 * 只在本次浏览器会话内生效，并且按账号隔离（见
 * [`subscriptionAlertDismissKey`]）。
 */

import type { SubscriptionAlert } from "./api.ts";

/** 关闭预警的会话级存储键。 */
export const SUBSCRIPTION_ALERT_DISMISS_KEY =
  "pierwave.me.subscription-alert.dismissed";

/**
 * 关闭键按账号隔离：`sessionStorage` 在同一个标签页里跨登出 / 登录保留，
 * 用全局键会让 A 用户关掉的预警把 B 用户的预警一起藏起来。账号名只作为
 * 命名空间，不写进任何请求；重命名最多让旧键失效一次（预警重新出现）。
 */
export function subscriptionAlertDismissKey(
  scope?: string | null,
): string {
  const value = typeof scope === "string" ? scope.trim() : "";
  return value
    ? `${SUBSCRIPTION_ALERT_DISMISS_KEY}:${value}`
    : SUBSCRIPTION_ALERT_DISMISS_KEY;
}

/** 原因码 → i18n 键；兼容后端可能使用的几种命名。 */
export const SUBSCRIPTION_ALERT_REASON_KEYS: Record<string, string> = {
  multiple_ips: "me.securityAlert.reasons.multipleIps",
  multi_ip: "me.securityAlert.reasons.multipleIps",
  many_ips: "me.securityAlert.reasons.multipleIps",
  distinct_ips: "me.securityAlert.reasons.multipleIps",
  crawler_ua: "me.securityAlert.reasons.crawlerUa",
  crawler: "me.securityAlert.reasons.crawlerUa",
  bot_ua: "me.securityAlert.reasons.crawlerUa",
  bot: "me.securityAlert.reasons.crawlerUa",
};

/** 只有后端明确给出 `suspected: true` 才显示预警。 */
export function isSubscriptionAlertSuspected(
  value: unknown,
): value is true {
  return value === true;
}

/** 把原因数组转成展示文案；未知码原样保留，已翻译的码按顺序排列。 */
export function subscriptionAlertReasonLabels(
  reasons: unknown,
  translate: (key: string) => string,
): string[] {
  if (!Array.isArray(reasons)) return [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const reason of reasons) {
    if (typeof reason !== "string") continue;
    const code = reason.trim();
    if (code === "") continue;
    const key = SUBSCRIPTION_ALERT_REASON_KEYS[code];
    const label = key ? translate(key) : code;
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export interface AlertWindowLabel {
  key: "me.securityAlert.window.days" | "me.securityAlert.window.hours" | "me.securityAlert.window.minutes";
  n: number;
}

/**
 * 窗口秒数 → 最合适的单位。
 *
 * 后端契约给秒；3600 / 86400 这类整值按小时 / 天，其它向上取整，避免
 * 「近 0 小时」这种读不通的文案。0 / 缺失按 1 分钟兜底。
 */
export function subscriptionAlertWindow(
  seconds: number | null | undefined,
): AlertWindowLabel {
  const value =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? seconds
      : 60;
  // 正好一天用「24 小时」：避免英文出现 "Last 1 days" 这种单复数错误。
  if (value >= 2 * 86_400) {
    return {
      key: "me.securityAlert.window.days",
      n: Math.max(2, Math.round(value / 86_400)),
    };
  }
  if (value >= 3_600) {
    return {
      key: "me.securityAlert.window.hours",
      n: Math.max(1, Math.round(value / 3_600)),
    };
  }
  return {
    key: "me.securityAlert.window.minutes",
    n: Math.max(1, Math.round(value / 60)),
  };
}

/** 方便 UI 直接拿一句「近 24 小时」。 */
export function subscriptionAlertWindowText(
  seconds: number | null | undefined,
  translate: (key: string, values?: Record<string, string | number>) => string,
): string {
  const { key, n } = subscriptionAlertWindow(seconds);
  return translate(key, { n });
}

/** sessionStorage 的最小接口；node:test 可注入假实现。 */
export interface AlertStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(storage?: AlertStorage | null): AlertStorage | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** 本次会话是否已经手动关闭预警；存储不可用时按未关闭处理。 */
export function isSubscriptionAlertDismissed(
  storage?: AlertStorage | null,
  scope?: string | null,
): boolean {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    return target.getItem(subscriptionAlertDismissKey(scope)) === "1";
  } catch {
    return false;
  }
}

/** 记住本次会话已关闭预警；写失败不影响页面。 */
export function dismissSubscriptionAlertForSession(
  storage?: AlertStorage | null,
  scope?: string | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(subscriptionAlertDismissKey(scope), "1");
  } catch {
    /* 隐私模式 / 配额满：关闭只在本组件生命周期内生效。 */
  }
}

/** 未读预警的计数摘要；缺失字段按 0，避免 `NaN` 出现在 UI。 */
export function subscriptionAlertCounts(alert: SubscriptionAlert): {
  ips: number;
  fetches: number;
} {
  return {
    ips:
      Number.isFinite(alert.distinct_ips) && alert.distinct_ips > 0
        ? Math.floor(alert.distinct_ips)
        : 0,
    fetches:
      Number.isFinite(alert.fetch_count) && alert.fetch_count > 0
        ? Math.floor(alert.fetch_count)
        : 0,
  };
}
