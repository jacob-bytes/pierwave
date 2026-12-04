/**
 * P14.5：用户通知 Bot 的管理端纯逻辑。
 *
 * 与管理员告警 Bot（`telegram_bot_*`）完全独立：这里的键都是 `user_bot_*`，
 * GET 永远不回显 Token，只给 `user_bot_has_token`；保存时留空 = 保持不变。
 *
 * 不依赖 React / i18n：错误码到 i18n 键的映射保持纯数据，组件负责翻译。
 */
import { ApiError } from "./apiError.ts";

/** Telegram 用户名规则，与后端 `normalize_user_bot_username` 一致。 */
export const USER_BOT_USERNAME_MIN = 5;
export const USER_BOT_USERNAME_MAX = 32;
export const USER_BOT_TOKEN_MAX = 256;

export type UserBotErrorField = "user_bot_token" | "user_bot_username";

/** 后端错误码 → 当前语言文案键；只收本区块能解释的 code。 */
export const USER_BOT_ERROR_KEYS: Record<string, string> = {
  "settings.telegram_bot_token_invalid": "settings.userBot.validation.token",
  "settings.user_bot_username_invalid": "settings.userBot.validation.username",
  "settings.secret_overwrite": "settings.userBot.validation.secretOverwrite",
  "settings.unknown_key": "settings.userBot.unsupported",
};

const USER_BOT_ERROR_FIELDS: Record<string, UserBotErrorField> = {
  "settings.telegram_bot_token_invalid": "user_bot_token",
  "settings.user_bot_username_invalid": "user_bot_username",
};

export interface UserBotSettingsShape {
  user_bot_has_token?: boolean | null;
  user_bot_username?: string | null;
  user_bot_enabled?: boolean | null;
}

export interface UserBotFormValues {
  user_bot_token: string;
  user_bot_username: string;
  user_bot_enabled: boolean;
}

export interface UserBotPatch {
  user_bot_token?: string;
  user_bot_username: string;
  user_bot_enabled: boolean;
}

/** 去掉首尾空白与可选的 `@`（后端存不带 `@` 的形式）。 */
export function normalizeUserBotUsername(raw: string): string {
  return raw.trim().replace(/^@/, "");
}

/** 空串合法（= 自动获取）；非空按 Telegram 用户名规则校验。 */
export function isValidUserBotUsername(raw: string): boolean {
  const name = normalizeUserBotUsername(raw);
  if (name === "") return true;
  return (
    name.length >= USER_BOT_USERNAME_MIN &&
    name.length <= USER_BOT_USERNAME_MAX &&
    /^[A-Za-z0-9_]+$/.test(name)
  );
}

/** 旧后端不返回这些键：整块降级为「不支持」，保存时也不能提交。 */
export function userBotSettingsSupported(items: UserBotSettingsShape): boolean {
  return (
    items.user_bot_has_token !== undefined ||
    items.user_bot_username !== undefined ||
    items.user_bot_enabled !== undefined
  );
}

export function userBotConfigured(items: UserBotSettingsShape): boolean {
  return items.user_bot_has_token === true;
}

/**
 * 只提交用户 Bot 的三个键：
 * - Token 留空 = 不提交（保持已保存值），从不发空串；
 * - 用户名始终提交（空串是合法值，表示让后端 getMe 自动获取）；
 * - 开关始终提交。
 */
export function buildUserBotPatch(values: UserBotFormValues): UserBotPatch {
  const patch: UserBotPatch = {
    user_bot_username: normalizeUserBotUsername(values.user_bot_username),
    user_bot_enabled: values.user_bot_enabled === true,
  };
  const token = values.user_bot_token.trim();
  if (token !== "") patch.user_bot_token = token;
  return patch;
}

export interface UserBotErrorInfo {
  code: string;
  /** 能塞回输入框的字段；`null` 表示整单错误。 */
  field: UserBotErrorField | null;
  /** 本区块内的 i18n 文案键。 */
  messageKey: string;
}

/** 把后端稳定 code 映射成字段 + 文案键；不认识的 code 返回 null。 */
export function userBotErrorInfo(error: unknown): UserBotErrorInfo | null {
  if (!(error instanceof ApiError) || !error.code) return null;
  const messageKey = USER_BOT_ERROR_KEYS[error.code];
  if (!messageKey) return null;
  return {
    code: error.code,
    field: USER_BOT_ERROR_FIELDS[error.code] ?? null,
    messageKey,
  };
}

/**
 * 可读文案 + 后端 code。
 *
 * 产品要求错误里保留稳定 code（便于对照后端日志与排障），同时仍给一句
 * 跟随界面语言的人话；code 只出现一次，空文案时单独显示 code。
 */
export function withBackendCode(
  message: string,
  code: string | null | undefined,
): string {
  const text = message.trim();
  const stable = (code ?? "").trim();
  if (!stable) return text;
  if (!text) return stable;
  return `${text} (${stable})`;
}
