/**
 * 用户端账户动态（登录 / 订阅拉取 / 断流恢复）的纯逻辑（不依赖 React）。
 *
 * 后端只给原始值：客户端类型、浏览器 / 系统解析结果、Unix 秒与布尔标记。
 * 这里集中处理：
 * - 客户端白名单与 i18n 键（未知值回落到 `other`，不把后端字面量塞进 UI）；
 * - 「新设备 / 新客户端 / 新 IP」严格只认 `true`（`1`、`"true"` 都不算，
 *   避免旧数据或错误序列化把标记点亮）；
 * - 缺失字段统一显示 `—`，时间同时给出相对文案与绝对时间（absolute 用于
 *   `title`，绝不把 19 位时间戳直接摊在行内）。
 *
 * 这些函数放在独立模块里，方便 `node --test` 覆盖边界。
 */

import { formatAbsoluteTime, formatRelativeTime } from "./time.ts";

/** 订阅拉取记录默认 / 上限条数，与 `GET /api/v1/me/subscription/fetches` 一致。 */
export const SUBSCRIPTION_FETCHES_LIMIT = 50;

/** 登录记录默认 / 上限条数，与 `GET /api/v1/me/login-history` 一致。 */
export const LOGIN_HISTORY_LIMIT = 50;

/** 后端 `client` 的白名单，顺序即 UI 回退顺序。 */
export const SUBSCRIPTION_FETCH_CLIENTS = [
  "clash",
  "singbox",
  "v2rayn",
  "shadowrocket",
  "browser",
  "other",
] as const;

export type SubscriptionFetchClient =
  (typeof SUBSCRIPTION_FETCH_CLIENTS)[number];

export function isSubscriptionFetchClient(
  value: unknown,
): value is SubscriptionFetchClient {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_FETCH_CLIENTS as readonly string[]).includes(value)
  );
}

/**
 * 客户端类型 → i18n 键；未知值回落到 `other`。
 *
 * 不直接用后端字符串当标签：白名单外的值（旧后端 / 新客户端）在中文界面里
 * 也应该显示可读文案，而不是半截英文枚举。
 */
export function subscriptionClientKey(
  client: string | null | undefined,
): string {
  const value = isSubscriptionFetchClient(client) ? client : "other";
  return `me.subscription.activity.clients.${value}`;
}

/** 缺失 / 空白字段统一显示 `—`；不对合法值做任何加工。 */
export function textOrDash(value: string | null | undefined): string {
  if (typeof value !== "string") return "—";
  const trimmed = value.trim();
  return trimmed === "" ? "—" : trimmed;
}

/**
 * 登录记录的设备摘要：`浏览器 · OS`。
 *
 * `browser` / `os` 任一缺失时用 `—` 占位，仍然保留分隔符，让两列语义
 * 保持稳定（不会因为缺一个字段就看起来像另一种格式）。
 */
export function loginDeviceLabel(
  browser: string | null | undefined,
  os: string | null | undefined,
): string {
  return `${textOrDash(browser)} · ${textOrDash(os)}`;
}

/** 「新客户端」标记只认布尔 `true`。 */
export function isNewClient(value: unknown): value is true {
  return value === true;
}

/** 「新 IP」标记只认布尔 `true`。 */
export function isNewIp(value: unknown): value is true {
  return value === true;
}

/**
 * 「新设备」标记只认布尔 `true`。
 *
 * 后端目前只提供 `is_new_ip` / `is_new_client`；若后续给登录记录补上
 * `is_new_device`，这里保证旧数据或错误序列化（`1` / `"true"`）不会点亮徽章。
 */
export function isNewDevice(value: unknown): value is true {
  return value === true;
}

/** 行内相对时间 + `title` 绝对时间（UTC+8），两者口径一致。 */
export interface ActivityTime {
  relative: string;
  absolute: string;
}

export function activityTime(
  unixSeconds: number | null | undefined,
  now = Date.now(),
): ActivityTime {
  return {
    relative: formatRelativeTime(unixSeconds, now),
    absolute: formatAbsoluteTime(unixSeconds),
  };
}
