/**
 * 用户端账户动态（登录 / 订阅拉取 / 断流恢复）的纯逻辑（不依赖 React）。
 *
 * 后端只给原始值：客户端类型、浏览器 / 系统解析结果、Unix 秒与布尔标记。
 * 这里集中处理：
 * - 客户端白名单与 i18n 键（未知值回落到 `other`，不把后端字面量塞进 UI）；
 * - 「新设备 / 新客户端 / 新 IP」严格只认 `true`（`1`、`"true"` 都不算，
 *   避免旧数据或错误序列化把标记点亮）；
 * - 缺失字段统一显示 `—`（设备两侧都解析失败时回退「未知设备」/ 原始 UA），
 *   时间同时给出相对文案与绝对时间（absolute 用于 `title`，绝不把 19 位时间戳
 *   直接摊在行内）。
 *
 * 这些函数放在独立模块里，方便 `node --test` 覆盖边界。
 */

import { deviceSummary } from "./sessions.ts";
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
 * 后端解析不出浏览器 / 系统时返回固定枚举 `"other"`（不是 null），直接拼出来
 * 就是中文界面里的 `other · other`。这里把 `"other"` 与空值同等对待：
 * - 只有一侧可识别 → `Chrome · —`；
 * - 两侧都不可识别 → 回退到原始 `user_agent` 的解析 / 截断（`未知设备` 兜底），
 *   用户至少能看到一点能辨认的信息，而不是一个英文枚举。
 *
 * 两侧都正常时输出与以前完全一致，不影响已验收的列表样式。
 */
export function loginDeviceLabel(
  browser: string | null | undefined,
  os: string | null | undefined,
  userAgent?: string | null,
): string {
  const browserLabel = knownHistoryPart(browser);
  const osLabel = knownHistoryPart(os);
  if (browserLabel === null && osLabel === null) {
    return deviceSummary(userAgent);
  }
  return `${browserLabel ?? "—"} · ${osLabel ?? "—"}`;
}

/** 浏览器 / OS 字段的展示值：空值与后端的 `"other"` 都算「没解析出来」。 */
function knownHistoryPart(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "other") return null;
  return trimmed;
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
 * 后端在 `/me/login-history` 返回 `is_new_device`（该用户的浏览器 + 系统类型
 * 登录环境首次出现为 `true`，不是物理设备指纹）；`false`、旧后端缺失
 * （`undefined`）以及错误序列化（`1` / `"true"`）都不得点亮徽章，前端也不做
 * 本地推断。
 */
export function isNewDevice(value: unknown): value is true {
  return value === true;
}

/** 行内相对时间 + `title` 绝对时间（UTC+8）；两者同时可用。 */
export interface ActivityTime {
  relative: string;
  absolute: string;
}

/**
 * 行内相对时间 + `title` 绝对时间（UTC+8），两者口径一致。
 *
 * 缺失 / 非有限时间戳（旧后端、被裁掉的字段）统一显示 `—`：`formatRelativeTime`
 * 对 `null` 返回的是「从未在线」，那是给会话的 last-seen 用的，套在一次订阅
 * 拉取或登录事件上会变成错误的事实陈述。
 */
export function activityTime(
  unixSeconds: number | null | undefined,
  now = Date.now(),
): ActivityTime {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return { relative: "—", absolute: "—" };
  }
  return {
    relative: formatRelativeTime(unixSeconds, now),
    absolute: formatAbsoluteTime(unixSeconds),
  };
}

/**
 * 行的 `dateTime`（机器可读 ISO 8601）；无效时间戳返回 `undefined`。
 *
 * `new Date(NaN).toISOString()` 会抛 `RangeError`，一条脏时间戳就能把整个
 * 时间线卡成白屏；这里先挡掉非有限值，再由 React 省略该属性。
 */
export function activityDateTime(
  unixSeconds: number | null | undefined,
): string | undefined {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return undefined;
  }
  const date = new Date(unixSeconds * 1_000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
