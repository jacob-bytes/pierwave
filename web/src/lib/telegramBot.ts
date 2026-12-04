/**
 * P14.5：用户端 Telegram 通知的纯逻辑。
 *
 * 只放与 React / 网络无关的规则：四类偏好、绑定码展示、身份文案与
 * 503（通知未开放）的判定。真实请求与缓存回滚在 `lib/queries.ts`。
 */
import { ApiError } from "./apiError.ts";

export const TELEGRAM_PREF_KINDS = [
  "renewal",
  "login_new_ip",
  "enforcement",
  "leak",
] as const;

export type TelegramPrefKind = (typeof TELEGRAM_PREF_KINDS)[number];

export type TelegramPrefs = Record<TelegramPrefKind, boolean>;

/** 四类开关的文案键；顺序就是界面展示顺序。 */
export const TELEGRAM_PREF_LABEL_KEYS: Record<TelegramPrefKind, string> = {
  renewal: "me.telegram.prefs.renewal",
  login_new_ip: "me.telegram.prefs.login_new_ip",
  enforcement: "me.telegram.prefs.enforcement",
  leak: "me.telegram.prefs.leak",
};

export function isTelegramPrefKind(
  value: unknown,
): value is TelegramPrefKind {
  return (
    typeof value === "string" &&
    (TELEGRAM_PREF_KINDS as readonly string[]).includes(value)
  );
}

/** 不可变地翻转一个 kind；用于乐观更新与失败回滚（回滚直接复用旧对象）。 */
export function nextTelegramPrefs(
  prefs: TelegramPrefs,
  kind: TelegramPrefKind,
  enabled: boolean,
): TelegramPrefs {
  return { ...prefs, [kind]: enabled };
}

/** `POST bind-code` 的 503 = 管理员没配置 / 暂时不可用 Bot。 */
export function isTelegramBindUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503;
}

/**
 * 绑定身份展示：优先 `@username`，没有用户名时退回打码后的 chat id。
 * 两者都没有时返回 null（调用方不渲染身份行，而不是显示空白）。
 */
export function telegramIdentity(binding: {
  username?: string | null;
  chat_masked?: string | null;
}): string | null {
  const username = (binding.username ?? "").trim().replace(/^@/, "");
  if (username !== "") return `@${username}`;
  const masked = (binding.chat_masked ?? "").trim();
  return masked !== "" ? masked : null;
}

/** 展示用分组：每 6 个字符一组，窄屏可以按组换行（不会从组中间断开）。 */
export function telegramCodeGroups(code: string, size = 6): string[] {
  const text = code.trim();
  if (text === "") return [];
  const groups: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    groups.push(text.slice(index, index + size));
  }
  return groups;
}

/**
 * 展示用绑定码：每 6 个字符留一个空格，32 位十六进制在窄屏也能读。
 * 复制时仍使用后端返回的原始 code（见 `copyValue` 用 raw）。
 */
export function formatTelegramCode(code: string): string {
  return telegramCodeGroups(code).join(" ");
}

/** 绑定码是否已经到了有效期；缺失 / 非法时间按未知处理（不显示倒计时）。 */
export function telegramCodeExpired(
  expiresAt: number | null | undefined,
  nowMs: number,
): boolean {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return false;
  }
  return expiresAt * 1000 <= nowMs;
}
