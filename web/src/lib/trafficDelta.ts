import type { TrafficDay } from "./api";

/**
 * 今日相对昨日的计费流量变化（百分比）。
 *
 * 只使用后端真实返回的日趋势：最后一天是今天，倒数第二天是昨天。
 * 任意一天缺失、昨天为 0（无法算比例）或数据不是有限数时返回 null，
 * 调用方因此整项省略，而不是编一个 0%。
 */
export function trafficDayOverDay(
  days: TrafficDay[] | undefined,
): number | null {
  if (!days || days.length < 2) return null;

  const today = days[days.length - 1];
  const yesterday = days[days.length - 2];
  if (!today || !yesterday) return null;

  if (
    !Number.isFinite(today.weighted) ||
    !Number.isFinite(yesterday.weighted) ||
    yesterday.weighted <= 0
  ) {
    return null;
  }

  return ((today.weighted - yesterday.weighted) / yesterday.weighted) * 100;
}

/** 今日相对本月日均的三种色调：高于 / 低于 / 基本持平。 */
export type TrafficMonthTone = "up" | "down" | "flat";

/** 今日流量 vs 本月日均的计算结果。 */
export interface TrafficMonthDelta {
  /** 本月日均（与 today 同单位）：`month / 当月已过天数`。 */
  average: number;
  /** 当月已过天数（含今天，按 UTC+8 业务日的日期）。 */
  days: number;
  /** 差值百分比，四舍五入到整数；`-0` 统一成 `0`。 */
  percent: number;
  /** 未取整的差值百分比，用于判断 `|Δ| < 1%` 的「持平」。 */
  rawPercent: number;
  tone: TrafficMonthTone;
}

/** 非负有限数才是有效字节量；0 有效，缺失 / NaN / 负数无法比较。 */
function nonNegativeFinite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * 今日流量相对「本月日均」的变化。
 *
 * - 本月日均 = `traffic_month / 当月已过天数`，天数含今天，按 `generated_at`
 *   的 **UTC+8 业务日**取日期（1..31），与日流量按 UTC+8 切日一致；不随
 *   访问者本地时区变化，所以 1 号的分母是 1，不会除零；
 * - `traffic_today` / `traffic_month` / `generated_at` 任一缺失或非法、
 *   `traffic_month` 为 0（日均也为 0）时返回 null，整句不显示；
 * - 差值 = `(today - avg) / avg * 100`，四舍五入到整数百分比；
 * - `|raw| < 1` 视为持平，避免把 `+0.4%` 说成「+0%」；正数 up、负数 down。
 *
 * 只做纯计算，不读 `Date.now()`：同一次响应里的 local date 由 `generated_at`
 * 决定，页面轮询不会因为跨天而让同一份数字改变。
 */
export function trafficMonthDailyDelta(
  today: number | null | undefined,
  month: number | null | undefined,
  generatedAtSeconds: number | null | undefined,
): TrafficMonthDelta | null {
  const todayBytes = nonNegativeFinite(today);
  const monthBytes = nonNegativeFinite(month);
  if (todayBytes === null || monthBytes === null) return null;
  if (
    typeof generatedAtSeconds !== "number" ||
    !Number.isFinite(generatedAtSeconds) ||
    generatedAtSeconds <= 0
  ) {
    return null;
  }

  const generatedAt = new Date(generatedAtSeconds * 1000);
  if (Number.isNaN(generatedAt.getTime())) return null;
  const businessDay = new Date((generatedAtSeconds + 8 * 60 * 60) * 1000);
  const days = businessDay.getUTCDate();
  if (!Number.isInteger(days) || days < 1 || days > 31) return null;

  const average = monthBytes / days;
  if (!(average > 0)) return null;

  const rawPercent = ((todayBytes - average) / average) * 100;
  if (!Number.isFinite(rawPercent)) return null;
  const rounded = Math.round(rawPercent);
  const percent = rounded === 0 ? 0 : rounded;
  const tone: TrafficMonthTone =
    Math.abs(rawPercent) < 1 ? "flat" : rawPercent > 0 ? "up" : "down";

  return { average, days, percent, rawPercent, tone };
}
