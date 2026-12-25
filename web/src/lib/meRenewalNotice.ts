/**
 * 概览顶部「到期 / 流量」提醒的纯逻辑：优先级、文案数值与关闭状态。
 *
 * 提醒只在四种情况下出现，且同时命中多条时按固定优先级取一条：
 *   1. 已过期（days_left === 0）        → destructive
 *   2. 额度用尽（remaining_bytes === 0）→ destructive
 *   3. 7 天内到期（1 ≤ days_left ≤ 7）  → warning
 *   4. 本月用量 ≥ 90%（未用尽）         → warning
 * 其余情况不渲染（调用方返回 null，不占空间）。
 *
 * 关闭状态写 localStorage 并在 24 小时后失效；记录里带 `kind`，所以
 * 「7 天后到期」被关掉后升级成「已过期」时仍会重新出现，不会被旧的
 * 关闭状态吞掉。纯函数不碰 DOM，便于 node:test 直接覆盖边界。
 */

export type RenewalNoticeKind = "expired" | "exhausted" | "expiring" | "usage";

export type RenewalNoticeTone = "destructive" | "warning";

export type RenewalNotice =
  | { kind: "expired"; tone: "destructive" }
  | { kind: "exhausted"; tone: "destructive" }
  | { kind: "expiring"; tone: "warning"; daysLeft: number }
  | { kind: "usage"; tone: "warning"; percent: number };

export interface RenewalNoticeInput {
  /** 后端口径：已过期 = 0，永不过期 = null。 */
  daysLeft: number | null | undefined;
  /** 后端口径：不限量 = null，用尽 = 0。 */
  remainingBytes: number | null | undefined;
  usedBytes: number | null | undefined;
  /** 套餐额度；null / <= 0 表示不限。 */
  limitBytes: number | null | undefined;
}

/** 剩余天数警示线：7 天（含边界）。 */
export const EXPIRING_SOON_DAYS = 7;

/** 用量警示线：90%（含边界）。 */
export const HIGH_USAGE_RATIO = 0.9;

/**
 * 旧版共享 localStorage 键与关闭有效期。
 *
 * 旧 key 不带用户 id，同一个浏览器切换账号时会共享「已关闭」状态：A 关闭
 * 提醒后 B 登录也看不到提醒。新记录一律写到按 user id 隔离的
 * `renewalNoticeStorageKey(userId)`；旧 key 仅作为一次性迁移来源。
 */
export const RENEWAL_NOTICE_STORAGE_KEY =
  "pierwave.me.renewalNotice.dismissed";
export const RENEWAL_NOTICE_TTL_MS = 24 * 60 * 60 * 1000;

/** 按用户隔离的存储键：同一浏览器的不同账号互不影响。 */
export function renewalNoticeStorageKey(userId: string): string {
  return `${RENEWAL_NOTICE_STORAGE_KEY}:${encodeURIComponent(userId)}`;
}

const NOTICE_KINDS: readonly RenewalNoticeKind[] = [
  "expired",
  "exhausted",
  "expiring",
  "usage",
];

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 按优先级返回唯一一条提醒；都不命中时返回 null。
 *
 * 后端把缺失的 `days_left` / `remaining_bytes` 表示为 null（永不过期 /
 * 不限量），不能当成 0。脏数据（负数、NaN）按「更严重」的一侧解释：
 * 负剩余 = 已用尽，负天数 = 已过期，而不是画成 warning。
 */
export function renewalNotice({
  daysLeft,
  remainingBytes,
  usedBytes,
  limitBytes,
}: RenewalNoticeInput): RenewalNotice | null {
  if (isNumber(daysLeft) && daysLeft <= 0) {
    return { kind: "expired", tone: "destructive" };
  }

  if (isNumber(remainingBytes) && remainingBytes <= 0) {
    return { kind: "exhausted", tone: "destructive" };
  }

  if (
    isNumber(daysLeft) &&
    daysLeft > 0 &&
    daysLeft <= EXPIRING_SOON_DAYS
  ) {
    return { kind: "expiring", tone: "warning", daysLeft };
  }

  if (
    isNumber(remainingBytes) &&
    remainingBytes > 0 &&
    isNumber(usedBytes) &&
    usedBytes >= 0 &&
    isNumber(limitBytes) &&
    limitBytes > 0
  ) {
    const ratio = usedBytes / limitBytes;
    if (ratio >= HIGH_USAGE_RATIO) {
      /*
       * 向下取整而不是四舍五入：没用尽时（remaining > 0）不能显示成
       * 「已用 100%」，否则和「额度用尽」的 destructive 提醒自相矛盾。
       */
      const percent = Math.min(100, Math.max(0, Math.floor(ratio * 100)));
      return { kind: "usage", tone: "warning", percent };
    }
  }

  return null;
}

export interface RenewalDismissal {
  kind: RenewalNoticeKind;
  /** 关闭时的 Unix 毫秒时间。 */
  at: number;
}

/** 解析 localStorage 里的关闭记录；任何异常形状都当作「没有关闭」。 */
export function parseRenewalDismissal(
  raw: string | null | undefined,
): RenewalDismissal | null {
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const { kind, at } = parsed as { kind?: unknown; at?: unknown };
  if (
    typeof kind !== "string" ||
    !NOTICE_KINDS.includes(kind as RenewalNoticeKind)
  ) {
    return null;
  }
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;

  return { kind: kind as RenewalNoticeKind, at };
}

/**
 * 当前提醒是否仍被关闭。
 *
 * - 只对同一种提醒生效：条件升级（expiring → expired）必须重新出现；
 * - 有效期严格小于 24 小时，到点即恢复；
 * - `at` 在未来（时钟回拨）时按未关闭处理，宁可多提醒一次。
 */
export function dismissalActive(
  record: RenewalDismissal | null,
  kind: RenewalNoticeKind,
  now: number,
  ttlMs: number = RENEWAL_NOTICE_TTL_MS,
): boolean {
  if (!record || record.kind !== kind) return false;
  if (!isNumber(now) || !isNumber(ttlMs) || ttlMs <= 0) return false;

  const age = now - record.at;
  return age >= 0 && age < ttlMs;
}

/** 只依赖 getItem / setItem / removeItem 的最小存储接口，便于 node:test 模拟。 */
export interface RenewalNoticeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 读取某个用户的关闭记录。
 *
 * 1. 先读按 user id 隔离的新 key；
 * 2. 没有新记录时，允许把旧版共享 key 里的记录一次性迁移给当前账号，
 *    迁移后立刻删除旧 key —— 下一个账号不会继承别人的关闭状态；
 * 3. 旧 key 是脏数据时清掉，避免反复解析失败。
 */
export function readRenewalDismissal(
  storage: RenewalNoticeStorage,
  userId: string,
): RenewalDismissal | null {
  if (!userId) return null;
  const scoped = parseRenewalDismissal(
    storage.getItem(renewalNoticeStorageKey(userId)),
  );
  if (scoped) return scoped;

  const legacyRaw = storage.getItem(RENEWAL_NOTICE_STORAGE_KEY);
  if (legacyRaw === null) return null;
  const legacy = parseRenewalDismissal(legacyRaw);
  if (legacy) {
    storage.setItem(
      renewalNoticeStorageKey(userId),
      JSON.stringify(legacy),
    );
  }
  storage.removeItem(RENEWAL_NOTICE_STORAGE_KEY);
  return legacy;
}

/** 写入某个用户的关闭记录；绝不写共享 key。 */
export function writeRenewalDismissal(
  storage: RenewalNoticeStorage,
  userId: string,
  record: RenewalDismissal,
): void {
  if (!userId) return;
  storage.setItem(
    renewalNoticeStorageKey(userId),
    JSON.stringify(record),
  );
}
