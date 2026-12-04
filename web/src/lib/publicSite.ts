/**
 * 「对外信息」的纯逻辑：联系方式归一化、优先级、公告与关闭状态。
 *
 * 后端契约（`GET /api/v1/public/site`）不需要登录：
 * `{ contact: { telegram, email, url, note }, announcement: { text, level,
 * updated_at } | null }`。公开端点可能尚未上线、字段可能为空、等级可能是
 * 未知值，前端一律在这里归一化，组件只消费稳定的形状。
 *
 * 这里不依赖 React / DOM，`node --test` 直接覆盖链接优先级、兜底与公告
 * 关闭键的边界。
 */

import type {
  PublicSiteAnnouncement,
  PublicSiteContact,
} from "./api.ts";

/** 与后端 `settings` 校验保持一致：Telegram 用户名 5–32 位。 */
export const CONTACT_TELEGRAM_MIN_CHARS = 5;
export const CONTACT_TELEGRAM_MAX_CHARS = 32;
export const CONTACT_EMAIL_MAX_CHARS = 254;
export const CONTACT_URL_MAX_CHARS = 500;
export const CONTACT_NOTE_MAX_CHARS = 120;
export const ANNOUNCEMENT_MAX_CHARS = 2000;

/**
 * 关闭公告的 localStorage 键。值是「当前公告的修订号」而不是布尔值：
 * 公告更新后修订号变化，旧记录自然失效，公告会重新出现。
 */
export const ANNOUNCEMENT_DISMISS_STORAGE_KEY =
  "pierwave.announcement.dismissed.v1";

export type AnnouncementLevel = "info" | "warning";

export type ContactKind = "telegram" | "url" | "email";

export interface ContactMethod {
  kind: ContactKind;
  /** 可直接放进 `href` 的绝对地址（telegram / mailto / http(s)）。 */
  href: string;
  /** 展示给用户的原始值，例如 `@pierwave` / `https://example.com/contact`。 */
  display: string;
}

export interface NormalizedSiteContact {
  telegram: string | null;
  email: string | null;
  url: string | null;
  note: string | null;
  /** 已按 Telegram > 链接 > 邮箱 排序；未配置时为空数组。 */
  methods: ContactMethod[];
  /** 优先级最高的联系方式；与 `methods[0]` 相同，未配置时为 null。 */
  primary: ContactMethod | null;
}

export interface NormalizedAnnouncement {
  text: string;
  level: AnnouncementLevel;
  /** 归一化后的时间串（Unix 秒或原始 ISO）；缺失时为空串。 */
  updatedAt: string;
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 字符数按 Unicode 码点算，避免 emoji 被当成两个字符计入上限。 */
export function characterCount(value: string): number {
  return [...value].length;
}

/**
 * Telegram 用户名归一化：去掉可选的 `@` 与常见的 t.me 前缀。
 * 非法值（含空白、长度越界、非 `[A-Za-z0-9_]`）返回 null。
 */
export function normalizeTelegramUsername(raw: unknown): string | null {
  let value = textValue(raw);
  if (value === "") return null;
  value = value.replace(/^@+/, "");
  value = value.replace(
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i,
    "",
  );
  value = value.replace(/\/+$/, "");
  if (
    characterCount(value) < CONTACT_TELEGRAM_MIN_CHARS ||
    characterCount(value) > CONTACT_TELEGRAM_MAX_CHARS
  ) {
    return null;
  }
  if (!/^[A-Za-z0-9_]+$/.test(value)) return null;
  return value;
}

export function isValidTelegramInput(raw: string): boolean {
  return raw.trim() === "" || normalizeTelegramUsername(raw) !== null;
}

/**
 * 提交设置时统一成后端接受的 `@name`。管理员输入裸用户名、`@name` 或
 * `https://t.me/name` 都行，落库前只留标准形式。
 */
export function telegramSettingValue(raw: string): string {
  const username = normalizeTelegramUsername(raw);
  return username ? `@${username}` : "";
}

/**
 * 邮箱归一化：与后端 `normalize_contact_email` 同一套规则——
 * 单一 `@`、本地部分只允许 `A-Za-z0-9._%+-`、域名至少两段且每段合法。
 */
export function normalizeContactEmail(raw: unknown): string | null {
  const value = textValue(raw);
  if (value === "") return null;
  if (characterCount(value) > CONTACT_EMAIL_MAX_CHARS) return null;
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const parts = value.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local === "" || domain === "") return null;
  if (
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !/^[A-Za-z0-9._%+-]+$/.test(local)
  ) {
    return null;
  }
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (
      label === "" ||
      label.length > 63 ||
      label.startsWith("-") ||
      label.endsWith("-") ||
      !/^[A-Za-z0-9-]+$/.test(label)
    ) {
      return null;
    }
  }
  return value;
}

export function isValidContactEmailInput(raw: string): boolean {
  return raw.trim() === "" || normalizeContactEmail(raw) !== null;
}

/**
 * 联系链接归一化：后端只接受带主机名的 `https://` 绝对地址。
 * 与「面板对外地址」不同，这里允许路径 / 查询（例如 `/contact?from=panel`）。
 */
export function normalizeContactUrl(
  raw: unknown,
): { href: string; display: string } | null {
  const value = textValue(raw);
  if (value === "") return null;
  if (characterCount(value) > CONTACT_URL_MAX_CHARS) return null;
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  // 联系链接不携带凭据，避免把用户名密码渲染进公开页。
  if (parsed.username || parsed.password) return null;
  return { href: parsed.href, display: value };
}

export function isValidContactUrlInput(raw: string): boolean {
  return raw.trim() === "" || normalizeContactUrl(raw) !== null;
}

export function isValidContactNoteInput(raw: string): boolean {
  return characterCount(raw.trim()) <= CONTACT_NOTE_MAX_CHARS;
}

export function isValidAnnouncementInput(raw: string): boolean {
  return characterCount(raw.trim()) <= ANNOUNCEMENT_MAX_CHARS;
}

/**
 * 公开端的联系方式归一化。优先级固定为 Telegram > 链接 > 邮箱：
 * Telegram 是即时沟通，链接通常有完整说明页，邮箱最慢。
 */
export function normalizeSiteContact(
  raw: PublicSiteContact | null | undefined,
): NormalizedSiteContact {
  const telegram = normalizeTelegramUsername(raw?.telegram);
  const email = normalizeContactEmail(raw?.email);
  const url = normalizeContactUrl(raw?.url);
  const note = textValue(raw?.note) || null;

  const methods: ContactMethod[] = [];
  if (telegram) {
    methods.push({
      kind: "telegram",
      href: `https://t.me/${encodeURIComponent(telegram)}`,
      display: `@${telegram}`,
    });
  }
  if (url) {
    methods.push({ kind: "url", href: url.href, display: url.display });
  }
  if (email) {
    methods.push({ kind: "email", href: `mailto:${email}`, display: email });
  }

  return {
    telegram,
    email,
    url: url?.href ?? null,
    note,
    methods,
    primary: methods[0] ?? null,
  };
}

/** 时间戳归一化：数字按秒（毫秒自动折算），ISO 字符串保留为 Unix 秒串。 */
export function normalizeAnnouncementTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const seconds = value > 1_000_000_000_000 ? value / 1000 : value;
    return String(Math.trunc(seconds));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return "";
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        const seconds =
          parsed > 1_000_000_000_000 ? parsed / 1000 : parsed;
        return String(Math.trunc(seconds));
      }
      return trimmed;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return String(Math.trunc(parsed / 1000));
    return trimmed;
  }
  return "";
}

/** 公告归一化：空正文 = 没有公告；未知等级按 info 处理。 */
export function normalizeAnnouncement(
  raw: PublicSiteAnnouncement | null | undefined,
): NormalizedAnnouncement | null {
  if (raw === null || raw === undefined) return null;
  const text = textValue(raw.text);
  if (text === "") return null;
  const level: AnnouncementLevel = raw.level === "warning" ? "warning" : "info";
  return {
    text,
    level,
    updatedAt: normalizeAnnouncementTimestamp(raw.updated_at),
  };
}

/** 稳定的短哈希：只用于 localStorage 的修订号，不做安全用途。 */
export function shortHash(input: string): string {
  let hash = 5381;
  for (const character of input) {
    hash = ((hash << 5) + hash + (character.codePointAt(0) ?? 0)) >>> 0;
  }
  return hash.toString(36);
}

/**
 * 公告的修订号：`updated_at` 变化必然变化；正文 / 等级变化也变化，
 * 这样服务端即使没更新 `updated_at`，用户也能看到新公告。
 */
export function announcementRevision(
  announcement: NormalizedAnnouncement,
): string {
  const stamp = announcement.updatedAt || `t${shortHash(announcement.text)}`;
  return `${stamp}:${shortHash(`${announcement.text}\u0000${announcement.level}`)}`;
}

/** localStorage 的最小接口；测试传内存实现，浏览器默认用 `window.localStorage`。 */
export interface DismissStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function browserDismissStorage(): DismissStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    // Safari 隐私模式 / 禁用第三方存储：关闭按钮仍然可用，只是不持久化。
    return null;
  }
}

/** 已关闭的公告修订号；没有记录或存储不可用时返回 null。 */
export function readDismissedAnnouncementRevision(
  storage: DismissStorage | null = browserDismissStorage(),
): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(ANNOUNCEMENT_DISMISS_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** 记录关闭；存储写入失败不能影响关闭按钮本身。 */
export function dismissAnnouncementRevision(
  revision: string,
  storage: DismissStorage | null = browserDismissStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(ANNOUNCEMENT_DISMISS_STORAGE_KEY, revision);
  } catch {
    // 忽略：关闭状态不持久化好过让按钮报错。
  }
}

export function isAnnouncementDismissed(
  announcement: NormalizedAnnouncement,
  storage: DismissStorage | null = browserDismissStorage(),
): boolean {
  return (
    readDismissedAnnouncementRevision(storage) ===
    announcementRevision(announcement)
  );
}

/** 设置页校验失败可能来自这些字段；组件据此把错误放回对应输入框。 */
export type PublicContactErrorField =
  | "contact_telegram"
  | "contact_email"
  | "contact_url"
  | "contact_note"
  | "announcement"
  | "announcement_level";

/**
 * 后端把校验失败映射成稳定 code（如 `settings.contact_telegram_invalid`）。
 * 这里按字段名做前缀匹配，后端在 code 后缀上微调（`_length_invalid` 等）
 * 时不用跟着改前端。
 */
export function publicContactErrorField(
  code: string | null | undefined,
): PublicContactErrorField | null {
  const value = (code ?? "").trim().toLowerCase();
  if (!value.startsWith("settings.")) return null;
  if (value.includes("contact_telegram")) return "contact_telegram";
  if (value.includes("contact_email")) return "contact_email";
  if (value.includes("contact_url")) return "contact_url";
  if (value.includes("contact_note")) return "contact_note";
  if (value.includes("announcement_level")) return "announcement_level";
  if (value.includes("announcement")) return "announcement";
  return null;
}
