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
 *
 * 到期口径：优先用后端新字段 `usage.next_expires_at`（多张生效套餐里
 * 最早的到期时间）。旧后端缺少该字段时从 `summary.packages` 计算：只看
 * `active` 实例，有 active 永久实例或没有 active 实例都不提醒——与
 * 后端「最早有效到期时间」的语义保持一致。全部套餐都已过期时
 * `next_expires_at` 也是 null，此时由 `usage.status === "expired"`（
 * 组件的 `expired` 入参）单独触发已过期提醒。
 */

export type RenewalNoticeKind = "expired" | "exhausted" | "expiring" | "usage";

export type RenewalNoticeTone = "destructive" | "warning";

export type RenewalNotice =
  | { kind: "expired"; tone: "destructive" }
  | { kind: "exhausted"; tone: "destructive" }
  | { kind: "expiring"; tone: "warning"; daysLeft: number }
  | { kind: "usage"; tone: "warning"; percent: number };

/** `/me/summary.packages` 里计算「最早有效到期时间」所需的最小字段。 */
export interface RenewalExpiryPackage {
  status?: string | null;
  /** Unix 秒；null = 永久有效。 */
  expires_at?: number | null;
}

export interface RenewalNoticeInput {
  /** 后端口径：已过期 = 0，永不过期 = null。 */
  daysLeft: number | null | undefined;
  /**
   * 账户 / 套餐整体已过期（`usage.status === "expired"`）。
   *
   * `next_expires_at` 只统计 active 实例，全部套餐都过期时它也是 null；
   * 已过期提醒因此额外接这个显式状态，避免过期用户反而看不到续费提示。
   */
  expired?: boolean;
  /**
   * 后端新字段 `usage.next_expires_at`：最早有效到期时间；有永久卡或没有
   * 有效卡时为 null。字段缺失（旧后端）时 `undefined`，由 `packages` 回退。
   */
  nextExpiresAt?: number | null;
  /** `/me/summary.packages`：旧后端缺少 `next_expires_at` 时计算最早到期。 */
  packages?: readonly RenewalExpiryPackage[] | null;
  /** 计算剩余天数用的当前 Unix 秒；测试可注入，缺省用系统时间。 */
  nowSeconds?: number;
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

const SECONDS_PER_DAY = 86_400;

/**
 * Unix 秒 → 剩余天数（向上取整；已过期 / 恰好到期 = 0）。
 *
 * 与后端 `days_left` 同一算法；非有限值返回 null，避免把脏数据画成 0 天。
 */
export function daysLeftUntil(
  expiresAt: number | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1_000),
): number | null {
  if (!isNumber(expiresAt) || !isNumber(nowSeconds)) return null;
  const seconds = expiresAt - nowSeconds;
  if (seconds <= 0) return 0;
  return Math.ceil(seconds / SECONDS_PER_DAY);
}

/**
 * 续费提醒使用的「最早有效到期天数」。
 *
 * 优先级：
 * 1. `nextExpiresAt !== undefined`（新后端）：`null` = 有永久卡 / 没有有效卡
 *    → 不提醒；有限时间 → 换算剩余天数（已过期 = 0）。
 * 2. 旧后端缺少 `nextExpiresAt` 时从 `packages` 计算：只看 `status === "active"`
 *    的实例；没有任何 active 实例 → null；任一 active 实例 `expires_at == null`
 *    （永久卡）→ null；否则取最早到期时间。
 * 3. 连 `packages` 也没有（更老的后端）→ 回退 `fallbackDaysLeft`（旧
 *    `usage.days_left`），保持旧行为。
 *
 * 返回值 `null` 表示「不产生到期提醒」。
 */
export function renewalDaysLeft({
  nextExpiresAt,
  packages,
  fallbackDaysLeft,
  nowSeconds,
}: {
  nextExpiresAt?: number | null;
  packages?: readonly RenewalExpiryPackage[] | null;
  fallbackDaysLeft?: number | null;
  nowSeconds?: number;
}): number | null {
  const now = isNumber(nowSeconds) ? nowSeconds : Math.floor(Date.now() / 1_000);

  if (nextExpiresAt !== undefined) {
    if (nextExpiresAt === null) return null;
    return daysLeftUntil(nextExpiresAt, now);
  }

  if (Array.isArray(packages)) {
    let earliest: number | null = null;
    for (const item of packages) {
      if (item?.status !== "active") continue;
      const expiresAt = item.expires_at;
      // 永久有效的 active 实例：没有「最近到期」，不提醒。
      if (expiresAt === null || expiresAt === undefined) return null;
      if (!isNumber(expiresAt)) continue;
      earliest = earliest === null ? expiresAt : Math.min(earliest, expiresAt);
    }
    return earliest === null ? null : daysLeftUntil(earliest, now);
  }

  return isNumber(fallbackDaysLeft) ? fallbackDaysLeft : null;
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
  expired,
  nextExpiresAt,
  packages,
  nowSeconds,
  remainingBytes,
  usedBytes,
  limitBytes,
}: RenewalNoticeInput): RenewalNotice | null {
  if (expired === true) {
    return { kind: "expired", tone: "destructive" };
  }

  const effectiveDaysLeft =
    nextExpiresAt !== undefined || packages !== undefined
      ? renewalDaysLeft({
          nextExpiresAt,
          packages,
          fallbackDaysLeft: daysLeft,
          nowSeconds,
        })
      : daysLeft;

  if (isNumber(effectiveDaysLeft) && effectiveDaysLeft <= 0) {
    return { kind: "expired", tone: "destructive" };
  }

  if (isNumber(remainingBytes) && remainingBytes <= 0) {
    return { kind: "exhausted", tone: "destructive" };
  }

  if (
    isNumber(effectiveDaysLeft) &&
    effectiveDaysLeft > 0 &&
    effectiveDaysLeft <= EXPIRING_SOON_DAYS
  ) {
    return {
      kind: "expiring",
      tone: "warning",
      daysLeft: effectiveDaysLeft,
    };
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
