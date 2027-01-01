import { getMessages } from "../i18n/dictionaries.ts";
import { getLocale } from "../i18n/locale.ts";
import type { Locale } from "../i18n/locale.ts";
import { ApiError } from "./apiError.ts";

/**
 * `errors` 词典在两种语言里是同一组扁平 key（如 `agent.upgrade.not_newer`），
 * 直接按完整 code 取值，不能走 `t()` 的逐段查找——那样会把 code 里的点
 * 当成嵌套层级。`hasOwn` + `typeof` 才是真的探测，不能拿 `t()` 的返回值
 * 去和键名比较（缺失时它本来就返回键名）。
 *
 * 词典统一走 `getMessages()`：英文 chunk 未下载时返回中文，与 `t()` 的
 * 回落顺序一致，不会把键名或空串渲染给用户。
 */
function errorDictionary(locale: Locale): Record<string, unknown> | undefined {
  return getMessages(locale).errors as unknown as
    | Record<string, unknown>
    | undefined;
}

function lookupError(locale: Locale, code: string): string | undefined {
  const dictionary = errorDictionary(locale);
  // 目标语言词典可能还没按需下载完成（`getMessages` 此时返回空占位 `{}`，
  // `errors` 为 `undefined`）。英文会话未加载中文词典时回退查 zh-CN 会走到
  // 这里；缺少判空会让 `Object.hasOwn(undefined, code)` 抛错并击穿整页。
  // 查不到就返回 undefined，由调用方回退后端原文，绝不能抛异常。
  if (!dictionary || !Object.hasOwn(dictionary, code)) return undefined;
  const value = dictionary[code];
  return typeof value === "string" ? value : undefined;
}

/** 当前语言词典里是否有这个错误码；供测试与调试使用。 */
export function hasErrorCode(code: string): boolean {
  return lookupError(getLocale(), code) !== undefined;
}

/**
 * 按错误码取当前语言的无参文案。
 *
 * 与 `errorText` 不同：这里没有后端 `params` 可插值，所以模板里含
 * `{name}` 占位符时返回 `undefined`（调用方回落到原始 `blocked_reason`），
 * 绝不把未替换的占位符渲染给用户。
 */
export function errorCodeText(
  code: string | null | undefined,
): string | undefined {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) return undefined;
  const template = translatedError(getLocale(), trimmed);
  if (!template || /\{\w+\}/.test(template)) return undefined;
  return template;
}

/**
 * 按 code 取当前语言文案；英文缺键时回落到中文（与 i18n 的兜底顺序一致）。
 */
function translatedError(locale: Locale, code: string): string | undefined {
  return (
    lookupError(locale, code) ??
    (locale === "zh-CN" ? undefined : lookupError("zh-CN", code))
  );
}

/**
 * 错误参数里的秘密键名（`telegram_bot_token` 等）不直接暴露给用户：
 * 用当前语言的可读键名，未知键名原样回落。
 */
function secretKeyLabel(locale: Locale, key: string): string {
  const labels = getMessages(locale).secretKeys as Record<string, string>;
  return labels[key] ?? key;
}

function stringifyParam(
  value: unknown,
  locale: Locale,
  paramName?: string,
): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => {
      if (paramName === "keys" && typeof item === "string") {
        return secretKeyLabel(locale, item);
      }
      return stringifyParam(item, locale);
    });
    if (parts.some((part) => part === undefined)) return undefined;
    // `keys` 统一用逗号分隔可读键名；其它列表（server_ids 等）跟语言走，
    // 避免英文界面里出现「、」。
    const separator =
      paramName === "keys" ? ", " : locale === "zh-CN" ? "、" : ", ";
    return parts.join(separator);
  }
  return undefined;
}

/**
 * 翻译模板里所有 `{name}` 都拿到值时返回插值结果；缺任意一个参数时返回
 * `null`，由调用方回落到后端已经渲染好的 `error` 原文。
 */
function interpolateError(
  template: string,
  locale: Locale,
  params?: Record<string, unknown>,
): string | null {
  let missing = false;
  const text = template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = stringifyParam(params?.[name], locale, name);
    if (value === undefined) {
      missing = true;
      return match;
    }
    return value;
  });
  return missing ? null : text;
}

/**
 * 展示后端错误：有 code 且词典命中 → 当前语言翻译 + params 插值；
 * 否则回落到后端 `error` 原文；两者都没有才用 fallback。
 *
 * 参数缺失时选择回落到 `error` 原文，而不是把 `{current}` 字面量渲染给用户：
 * 后端原文里已经带好了实际值，即使语言是英文也比露占位符可读。
 */
export function errorText(error: unknown, fallback: string): string {
  if (!(error instanceof ApiError)) {
    return fallback;
  }

  const original = error.message.trim();

  if (error.code) {
    const locale = getLocale();
    const template = translatedError(locale, error.code);
    if (template) {
      const translated = interpolateError(template, locale, error.params);
      if (translated !== null) return translated;
    }
  }

  return original || fallback;
}

/** 接口与后端并行开发时，404 通常表示该能力尚未上线。 */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}
