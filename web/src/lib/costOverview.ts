/**
 * 「成本开销」视图的纯逻辑：范围过滤、汇率归一化、总开销 / 本年度 / 未来 12 个月。
 *
 * 所有者定义的口径：
 * - 只统计 **在线** 且费用信息完整（price + currency + cycle count/unit）的服务器；
 *   离线、未填费用、未知币种都不进入总额；未知币种单列提示；
 * - 总开销 = 每台一个计费周期的价格（CNY）之和，一次性也计入；
 * - 本年度总开销 = 周期价格 / 周期月数 × 本年度剩余月数（当前月视为已付/已过）；
 *   一次性没有可信月数，不计入本年度；
 * - 月均开销 = 每台周期价格 / 周期月数之和，一次性不计入；
 * - 未来 12 个月 = 按 `paid_until` 排期，已预付不重复；一次性按到期日计入；
 *   与「月均 × 12」不是同一套口径，不相等是正常的；
 * - 排序 / Top 5 / 币种构成都用「一个周期的 CNY 价格」。
 *
 * 所有金额内部用 **CNY 分**：先把单台一个周期的价格折算成 CNY 分并四舍五入，
 * 再做加减；展示时再除以 100。
 */

import type { Server } from "./api.ts";

export interface FxRates {
  /** 币种 → CNY/单位；CNY 恒为 1。 */
  rates: Record<string, number>;
  /** 后端是否真的提供了 `fx_rates`（空对象按未提供处理）。 */
  provided: boolean;
  /** `manual` = 管理员手动覆盖；其它字符串（或 null）= 自动抓取。 */
  source: string | null;
  /** JSON 里的 `fetched_at`；顶层 `fx_rates_updated_at` 缺失时兜底。 */
  fetchedAt: number | null;
}

/** 汇率明细 popover 的一行：只用纳管服务器实际用到的币种。 */
export interface CostFxDetailRow {
  currency: string;
  /** CNY / 原币；CNY 行为 1。 */
  rate: number;
  /** 使用该币种的服务器台数。 */
  count: number;
}

export interface CostFxDetails {
  /** 有汇率、可折算的币种；CNY 固定在前，其余按字母。 */
  rows: CostFxDetailRow[];
  /** 没有汇率、未计入总额的币种（去重、排序）。 */
  unknownCodes: string[];
  /** 未计入总额的服务器台数。 */
  unknownCount: number;
}

export interface CostCycleMonths {
  kind: "months";
  months: number;
}

export interface CostCycleOnce {
  kind: "once";
}

export type CostCycle = CostCycleMonths | CostCycleOnce;

/** 进入成本统计范围的一台服务器（在线 + 费用完整 + 汇率可换算）。 */
export interface CostScopeRow {
  serverId: string;
  name: string;
  currency: string;
  rate: number;
  kind: "periodic" | "once";
  /** 一次性为 null。 */
  cycleMonths: number | null;
  /** 一个周期的原币价格（分）。 */
  cycleOriginalCents: number;
  /** 一个周期的价格折算 CNY（分）。 */
  cycleCnyCents: number;
  /** 本年度折算（分）；一次性恒为 0。 */
  currentYearCnyCents: number;
  paidUntil: string | null;
}

export interface CostOneTimeRow {
  serverId: string;
  name: string;
  currency: string;
  amountCents: number;
  amountCnyCents: number;
  paidUntil: string | null;
  /** 到期月份序号；没有 paid_until 时按当前月。 */
  dueMonth: number | null;
  /** 是否落在未来 12 个月窗口内并计入 next12。 */
  inNext12: boolean;
}

export interface CostUnknownCurrencyRow {
  serverId: string;
  name: string;
  currency: string;
  amountCents: number;
  cycle: CostCycle;
}

export type CostExcludedReason =
  | "offline"
  | "no_billing"
  | "missing_price"
  | "missing_currency"
  | "no_cycle";

export interface CostExcludedRow {
  serverId: string;
  name: string;
  reason: CostExcludedReason;
}

export interface CostCalendarCell {
  monthIndex: number;
  /** 0 = 该月没有付款。 */
  amountCnyCents: number;
  /** 已预付覆盖、不重复计费（仅周期性计费）。 */
  prepaid: boolean;
}

export interface CostCalendarRow {
  serverId: string;
  name: string;
  currency: string;
  kind: "periodic" | "once";
  /** 与 `CostOverview.months` 等长、按月份升序。 */
  cells: CostCalendarCell[];
}

export interface CostCalendarGroup {
  currency: string;
  count: number;
  cycleCnyCents: number;
  rows: CostCalendarRow[];
}

/** 12 个月开销柱状图的一台服务器。 */
export interface CostMonthServer {
  serverId: string;
  name: string;
  currency: string;
  kind: "periodic" | "once";
  amountCnyCents: number;
  /** 该月由已预付覆盖（通常金额为 0）。 */
  prepaid: boolean;
}

export interface CostMonthExpense {
  monthIndex: number;
  totalCnyCents: number;
  /** 有金额的服务器，按金额降序。 */
  charges: CostMonthServer[];
  /** 已预付、当月不再计费的服务器。 */
  prepaid: CostMonthServer[];
  /** 超过 8 台时提示「另有 N 台」。 */
  hiddenCharges: number;
  oneTimeCount: number;
}

/** 续费日历的输入行；只允许来自成本 scope（在线 + 费用完整 + 汇率可换算）。 */
export interface RenewalSourceRow {
  serverId: string;
  name: string;
  currency: string;
  paidUntil: string | null;
  /** 周期数量；一次性为 1。 */
  cycleCount: number | null;
  cycleUnit: "month" | "year" | "once" | null;
  /** 一个周期的原币金额（分）。 */
  amountOriginalCents: number | null;
  /** 一个周期的 CNY 金额（分）；缺失时仍计入台数但不计入金额。 */
  amountCnyCents: number | null;
}

/** 续费日历的一台服务器（按 paid_until 当天到期）。 */
export interface RenewalEvent {
  serverId: string;
  name: string;
  paidUntil: string;
  day: number;
  currency: string | null;
  /** 一个周期的原币金额（分）；没有价格时为 null。 */
  amountOriginalCents: number | null;
  cycleCount: number | null;
  cycleUnit: "month" | "year" | "once" | null;
  /** 一个周期的 CNY 金额；没有价格 / 汇率时为 null，但仍计入台数。 */
  amountCnyCents: number | null;
}

export interface RenewalDay {
  day: number;
  events: RenewalEvent[];
  totalCnyCents: number;
  count: number;
  /** 当天金额里含无法折算的事件数；正常应为 0，非 0 时界面显式标注。 */
  unconverted: number;
}

export interface RenewalMonth {
  monthIndex: number;
  year: number;
  /** 1–12。 */
  month: number;
  /** 周一起始的偏移：0 = 周一。 */
  firstWeekday: number;
  daysInMonth: number;
  days: RenewalDay[];
  activeDays: number;
  totalServers: number;
  busiestDay: number | null;
  busiestCount: number;
}

export interface CostTopRow {
  serverId: string;
  name: string;
  currency: string;
  kind: "periodic" | "once";
  cycleOriginalCents: number;
  cycleCnyCents: number;
  /** 占「一个周期总额」的百分比（0–100）。 */
  share: number;
}

export interface CostCurrencyMixRow {
  currency: string;
  count: number;
  cycleOriginalCents: number;
  cycleCnyCents: number;
  share: number;
}

export interface CostOverview {
  months: number[];
  /** 1–12（UTC+8）。 */
  currentMonth: number;
  /** 12 − 当前月；12 月为 0。 */
  remainingMonths: number;
  /** 在线 + 费用完整 + 汇率可换算的服务器，一个周期价格之和（含一次性）。 */
  totalCnyCents: number;
  /** 本年度剩余月份折算之和；不含一次性。 */
  currentYearCnyCents: number;
  /**
   * 月均开销：范围内每台「周期价格 / 周期月数」之和，一次性没有月数不计。
   *
   * 与 `next12CnyCents` 是两套口径，**不相等是正常的**：
   * - 月均把周期价格均摊到每个月（年付 = 价/12、N 个月 = 价/N），是稳态月成本；
   * - 未来 12 个月按 `paid_until` 排期累加：已预付的月份不重复计，年付可能
   *   整个窗口只排一次，月付在预付未到期时也可能少于 12 次；一次性按到期日
   *   一次性计入。
   * 所以 `monthlyCnyCents * 12` 与 `next12CnyCents` 通常不相等，但量级接近。
   */
  monthlyCnyCents: number;
  /** 未来 12 个月排期之和；含一次性到期日。 */
  next12CnyCents: number;
  scope: CostScopeRow[];
  scopeCount: number;
  top: CostTopRow[];
  currencyMix: CostCurrencyMixRow[];
  calendarRows: CostCalendarRow[];
  calendarGroups: CostCalendarGroup[];
  oneTime: CostOneTimeRow[];
  unknownCurrency: CostUnknownCurrencyRow[];
  excluded: CostExcludedRow[];
  /** 有可展示的计费数据（含未知币种提示）；只有离线/未填费用时为 false。 */
  hasData: boolean;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const UTC8_OFFSET_SECONDS = 8 * 60 * 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return CURRENCY_PATTERN.test(code) ? code : null;
}

/** 去掉金额上的小数；负数按无效处理。 */
function normalizeCents(value: unknown): number | null {
  const number = finiteNumber(value);
  if (number === null || number < 0) return null;
  return Math.round(number);
}

/**
 * 汇率归一化：接受对象、JSON 字符串，以及 `[{currency, rate}]` 数组。
 * 后端实际形状是 `{base, rates:{USD...}, fetched_at, source}` 的 JSON 字符串；
 * 兼容直接给 `{USD:7.2}` 的旧形态。非法键 / 非正汇率一律忽略；CNY 始终为 1。
 */
export function parseFxRates(raw: unknown): FxRates {
  let value = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") {
      return {
        rates: { CNY: 1 },
        provided: false,
        source: null,
        fetchedAt: null,
      };
    }
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      return {
        rates: { CNY: 1 },
        provided: false,
        source: null,
        fetchedAt: null,
      };
    }
  }

  const rates: Record<string, number> = {};
  let provided = false;
  let source: string | null = null;
  let fetchedAt: number | null = null;

  const add = (key: unknown, rateValue: unknown) => {
    const code = normalizeCurrency(key);
    const rate = finiteNumber(rateValue);
    if (!code || rate === null || rate <= 0) return;
    rates[code] = rate;
    provided = true;
  };

  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isRecord(item)) continue;
      add(
        item.currency ?? item.code ?? item.id,
        item.rate ?? item.value,
      );
    }
  } else if (isRecord(value)) {
    if (isRecord(value.rates)) {
      source =
        typeof value.source === "string" && value.source.trim()
          ? value.source.trim()
          : null;
      fetchedAt = parseFxUpdatedAt(value.fetched_at ?? value.fetchedAt);
      for (const [key, rateValue] of Object.entries(value.rates)) {
        add(key, rateValue);
      }
    } else {
      for (const [key, rateValue] of Object.entries(value)) {
        add(key, rateValue);
      }
    }
  }

  rates.CNY = 1;
  return { rates, provided, source, fetchedAt };
}

/** `fx_rates_updated_at` / `fetched_at`：Unix 秒 / 毫秒 / 数字字符串 / ISO。 */
export function parseFxUpdatedAt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const number = Number(trimmed);
      return number > 1e12 ? Math.floor(number / 1000) : Math.floor(number);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

/**
 * 完整费用信息 → 周期。按所有者口径，**必须**同时有合法的
 * `billing_cycle_count` 与 `billing_cycle_unit`；只有旧 `billing_cycle`
 * 视为「未填完整」，不进入成本统计。
 */
export function costCycleOf(server: Partial<Server>): CostCycle | null {
  const unit = server.billing_cycle_unit;
  const count = server.billing_cycle_count;
  if (
    unit !== "month" &&
    unit !== "year" &&
    unit !== "once"
  ) {
    return null;
  }
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 1200
  ) {
    return null;
  }
  if (unit === "once") return { kind: "once" };
  return {
    kind: "months",
    months: unit === "year" ? count * 12 : count,
  };
}

function hasAnyBillingField(server: Partial<Server>): boolean {
  return [
    server.price_cents,
    server.currency,
    server.billing_cycle,
    server.billing_cycle_count,
    server.billing_cycle_unit,
    server.paid_until,
  ].some((value) => value !== null && value !== undefined);
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Unix 秒 → UTC+8 的月份序号（year * 12 + month0）。 */
export function monthIndexOf(unixSeconds: number): number {
  const date = new Date((unixSeconds + UTC8_OFFSET_SECONDS) * 1000);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** Unix 秒 → UTC+8 的「天序号」（1970-01-01 起）。 */
export function dayIndexOf(unixSeconds: number): number {
  return Math.floor((unixSeconds + UTC8_OFFSET_SECONDS) / 86400);
}

/** `YYYY-MM-DD` → UTC+8 的「天序号」；格式非法返回 null。 */
export function dayIndexOfDate(
  value: string | null | undefined,
): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_DATE_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth) return null;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** `YYYY-MM-DD` → 月份序号；格式非法返回 null。 */
export function monthIndexOfDate(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_DATE_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;
  return year * 12 + (month - 1);
}

export function monthIndexParts(monthIndex: number): {
  year: number;
  /** 0–11。 */
  month: number;
} {
  return {
    year: Math.floor(monthIndex / 12),
    month: ((monthIndex % 12) + 12) % 12,
  };
}

/** `2026-11`，用于付款日历 tooltip。 */
export function formatMonthIndex(monthIndex: number): string {
  const parts = monthIndexParts(monthIndex);
  return `${parts.year}-${pad(parts.month + 1)}`;
}

/** `11月` / `Nov`；按当前语言取短月份。 */
export function formatMonthLabel(
  monthIndex: number,
  locale = "zh-CN",
): string {
  const parts = monthIndexParts(monthIndex);
  const date = new Date(Date.UTC(parts.year, parts.month, 1));
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

function safeNumberFormat(
  locale: string,
  options: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat(locale, options);
  } catch {
    return new Intl.NumberFormat("zh-CN", options);
  }
}

/**
 * 金额的统一写法：`币种代码 + 空格 + 数字`，例如 `AED 320.00`、`USD 1,200.00`。
 *
 * 不读 Intl 的窄符号：AED 这类没有窄符号的币种会回退成完整代码，和调用方
 * 已经输出的代码叠成 `AED AED 320.00`。这里只用 decimal 格式化数字，
 * 币种代码始终由本函数输出一次。
 */
export function formatMoney(
  cents: number,
  currency: string,
  locale = "zh-CN",
): string {
  const code =
    typeof currency === "string" && currency.trim() !== ""
      ? currency.trim().toUpperCase()
      : "CNY";
  if (!Number.isFinite(cents)) return `${code} —`;
  // 避免 `-0` 被格式化成 `-0.00`。
  const value = cents === 0 ? 0 : cents;
  const amount = safeNumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value / 100);
  return `${code} ${amount}`;
}

/** CNY 分 → `CNY 1,810.75`。 */
export function formatCny(cents: number, locale = "zh-CN"): string {
  return formatMoney(cents, "CNY", locale);
}

/**
 * KPI 数值的 CNY 金额：`1,810.75`，不带币种代码。
 *
 * 成本四张卡的标题旁已经有单位说明（`?` tooltip），数字前面不再重复
 * `CNY`，窄屏也能保持单行。千分位与两位小数与 `formatMoney` 完全一致。
 */
export function formatCnyAmount(cents: number, locale = "zh-CN"): string {
  if (!Number.isFinite(cents)) return "—";
  const value = cents === 0 ? 0 : cents;
  return safeNumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value / 100);
}

/** 原币金额；未知币种代码也能安全展示。 */
export function formatCurrency(
  cents: number,
  currency: string,
  locale = "zh-CN",
): string {
  return formatMoney(cents, currency, locale);
}

/**
 * 占比：0 才显示 `0%`，非 0 且小于 1% 显示 `<1%`（与链路丢包 `<0.1%` 的
 * 约定一致），≥1% 取整。取整而不是保留一位小数：占比列的宽度只有
 * 36–40px，`<1%` 和 `50%` 已经能表达量级，小数只会挤掉名称。
 */
export function formatSharePercent(
  share: number,
  locale = "zh-CN",
): string {
  if (!Number.isFinite(share) || share <= 0) return "0%";
  if (share < 1) return "<1%";
  return `${safeNumberFormat(locale, {
    maximumFractionDigits: 0,
  }).format(share)}%`;
}

/** 付款日历格子里的紧凑金额：整数不带小数，保持 12 列不换行。 */
export function formatCnyCompact(cents: number, locale = "zh-CN"): string {
  return safeNumberFormat(locale, {
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

export interface CostAxisScale {
  /** 柱状图纵轴顶端（分）；只会大于等于数据最大值。 */
  maxCents: number;
  /** 相邻刻度差（分）；形式为 1 / 2 / 2.5 / 5 × 10^n。 */
  stepCents: number;
  /** 从 0 开始、升序的刻度（分）。 */
  ticksCents: number[];
}

/** 以 1 / 2 / 2.5 / 5 × 10^n 为步长，给出「整齐」的纵轴刻度。 */
export function buildCostAxisTicks(
  maxCents: number,
  targetIntervals = 4,
): CostAxisScale {
  if (!Number.isFinite(maxCents) || maxCents <= 0) {
    return { maxCents: 0, stepCents: 100, ticksCents: [0] };
  }
  const target = Math.max(1, Math.floor(targetIntervals));
  const rawStep = maxCents / target;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  let step = magnitude * 10;
  for (const multiplier of [1, 2, 2.5, 5, 10]) {
    const candidate = multiplier * magnitude;
    // 分是最小单位，容忍 2.5 分这种小于一分的步长没有意义。
    if (candidate >= rawStep && Number.isInteger(candidate)) {
      step = candidate;
      break;
    }
  }
  step = Math.max(1, Math.round(step));
  const intervals = Math.max(1, Math.ceil(maxCents / step));
  return {
    maxCents: step * intervals,
    stepCents: step,
    ticksCents: Array.from(
      { length: intervals + 1 },
      (_, index) => index * step,
    ),
  };
}

/**
 * 纵轴刻度文案：不重复币种代码（卡头已经写了 `CNY`）。
 * 步长小于 1 元时保留必要的小数，避免多个刻度都显示成同一个整数。
 */
export function formatCnyAxisTick(
  cents: number,
  stepCents: number,
  locale = "zh-CN",
): string {
  const step = Math.abs(stepCents);
  const digits = step >= 100 ? 0 : step >= 10 ? 1 : 2;
  return safeNumberFormat(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(cents / 100);
}

export type CostFxMode = "normal" | "warning" | "none";

/**
 * 汇率提示的形态：
 * - `none`：全 CNY，或没有用到任何外币 → 不显示提示；
 * - `normal`：有外币且有汇率 → 收进图表卡头的 CNY 标签；
 * - `warning`：有外币但缺汇率 → 保留一行可见警告。
 */
export function costFxMode(
  overview: Pick<CostOverview, "scope" | "unknownCurrency">,
  fxProvided: boolean,
): CostFxMode {
  const usesForeign =
    overview.unknownCurrency.length > 0 ||
    overview.scope.some((row) => row.currency !== "CNY");
  if (!usesForeign) return "none";
  return fxProvided ? "normal" : "warning";
}

/** 汇率展示：最多 4 位小数，去掉无意义的尾零。 */
export function formatFxRate(rate: number, locale = "zh-CN"): string {
  return safeNumberFormat(locale, {
    maximumFractionDigits: 4,
  }).format(rate);
}

/**
 * 汇率明细：只从成本 scope 与未知币种里取币种，不展开整张 FX 表。
 * 行数 = 有汇率且实际用到的去重币种数；未知币种单独返回。
 */
export function buildFxDetails(
  overview: Pick<CostOverview, "scope" | "unknownCurrency">,
  rates: Record<string, number>,
): CostFxDetails {
  const groups = new Map<string, { rate: number; count: number }>();
  for (const row of overview.scope) {
    const rate = row.currency === "CNY" ? 1 : rates[row.currency];
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const existing = groups.get(row.currency);
    if (existing) existing.count += 1;
    else groups.set(row.currency, { rate, count: 1 });
  }

  const rows = [...groups.entries()]
    .map(([currency, value]) => ({
      currency,
      rate: value.rate,
      count: value.count,
    }))
    .sort((a, b) => {
      if (a.currency === "CNY") return -1;
      if (b.currency === "CNY") return 1;
      return a.currency.localeCompare(b.currency);
    });

  const unknownCodes = [
    ...new Set(overview.unknownCurrency.map((row) => row.currency)),
  ].sort((a, b) => a.localeCompare(b));

  return {
    rows,
    unknownCodes,
    unknownCount: overview.unknownCurrency.length,
  };
}

/** 汇率展示：至少两位小数，最多四位，便于「1 USD = ¥7.20」。 */
export function formatFxRateDisplay(
  rate: number,
  locale = "zh-CN",
): string {
  return safeNumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(rate);
}

/**
 * 成本 scope → 续费日历输入。
 *
 * 只使用 `overview.scope`：它已经排除了离线、费用不完整与未知币种的服务器，
 * 因此日历的台数与金额不会混入无法解释的数据。
 */
export function renewalRowsFromScope(
  scope: readonly CostScopeRow[],
): RenewalSourceRow[] {
  return scope.map((row) => {
    const once = row.kind === "once";
    const months = row.cycleMonths ?? 0;
    const yearly = !once && months > 0 && months % 12 === 0;
    return {
      serverId: row.serverId,
      name: row.name,
      currency: row.currency,
      paidUntil: row.paidUntil,
      cycleCount: once ? 1 : yearly ? months / 12 : months || null,
      cycleUnit: once ? "once" : yearly ? "year" : months > 0 ? "month" : null,
      amountOriginalCents: row.cycleOriginalCents,
      amountCnyCents: row.cycleCnyCents,
    };
  });
}

/**
 * 续费日历：只统计传入范围内填了 `paid_until` 的服务器。
 *
 * 调用方必须传 `renewalRowsFromScope(overview.scope)`，不能直接传服务器列表：
 * 离线 / 费用不完整 / 未知币种不应出现在台数与金额里。
 * 金额缺失时仍展示台数，并在当天与弹窗里显式标注无法折算。
 */
export function buildRenewalMonth(
  rows: readonly RenewalSourceRow[],
  monthIndex: number,
): RenewalMonth {
  const year = Math.floor(monthIndex / 12);
  const month = monthIndex % 12;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const firstWeekday =
    (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7;
  const days = Array.from({ length: daysInMonth }, (_, index) => ({
    day: index + 1,
    events: [] as RenewalEvent[],
    totalCnyCents: 0,
    count: 0,
    unconverted: 0,
  }));

  for (const row of rows) {
    const raw = row.paidUntil;
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
    if (!match) continue;
    const paidYear = Number(match[1]);
    const paidMonth = Number(match[2]) - 1;
    const paidDay = Number(match[3]);
    if (
      paidYear !== year ||
      paidMonth !== month ||
      paidDay < 1 ||
      paidDay > daysInMonth
    ) {
      continue;
    }

    const event: RenewalEvent = {
      serverId: row.serverId,
      name: row.name,
      paidUntil: raw.trim(),
      day: paidDay,
      currency: row.currency,
      amountOriginalCents: row.amountOriginalCents,
      cycleCount: row.cycleCount,
      cycleUnit: row.cycleUnit,
      amountCnyCents: row.amountCnyCents,
    };
    const bucket = days[paidDay - 1];
    if (!bucket) continue;
    bucket.events.push(event);
  }

  let activeDays = 0;
  let totalServers = 0;
  let busiestDay: number | null = null;
  let busiestCount = 0;
  for (const bucket of days) {
    if (bucket.events.length === 0) continue;
    activeDays += 1;
    totalServers += bucket.events.length;
    bucket.events.sort(
      (a, b) =>
        (b.amountCnyCents ?? -1) - (a.amountCnyCents ?? -1) ||
        a.name.localeCompare(b.name),
    );
    bucket.count = bucket.events.length;
    bucket.unconverted = bucket.events.filter(
      (event) => event.amountCnyCents === null,
    ).length;
    bucket.totalCnyCents = bucket.events.reduce(
      (sum, event) => sum + (event.amountCnyCents ?? 0),
      0,
    );
    if (bucket.count > busiestCount) {
      busiestCount = bucket.count;
      busiestDay = bucket.day;
    }
  }

  return {
    monthIndex,
    year,
    month,
    firstWeekday,
    daysInMonth,
    days,
    activeDays,
    totalServers,
    busiestDay,
    busiestCount,
  };
}

/**
 * 把付款日历行聚合成 12 个月的柱状图数据。
 * 无开支月份保留 total=0 的柱子；预付费单元格单独返回用于 tooltip 标记。
 */
export function buildMonthExpenses(
  overview: Pick<CostOverview, "months" | "calendarRows">,
): CostMonthExpense[] {
  const buckets = new Map<
    number,
    { charges: CostMonthServer[]; prepaid: CostMonthServer[] }
  >();
  for (const monthIndex of overview.months) {
    buckets.set(monthIndex, { charges: [], prepaid: [] });
  }

  for (const row of overview.calendarRows) {
    for (const cell of row.cells) {
      const bucket = buckets.get(cell.monthIndex);
      if (!bucket) continue;
      const item: CostMonthServer = {
        serverId: row.serverId,
        name: row.name,
        currency: row.currency,
        kind: row.kind,
        amountCnyCents: cell.amountCnyCents,
        prepaid: cell.prepaid,
      };
      if (cell.amountCnyCents > 0) bucket.charges.push(item);
      else if (cell.prepaid) bucket.prepaid.push(item);
    }
  }

  return overview.months.map((monthIndex) => {
    const bucket = buckets.get(monthIndex) ?? {
      charges: [],
      prepaid: [],
    };
    const charges = [...bucket.charges].sort(
      (a, b) =>
        b.amountCnyCents - a.amountCnyCents ||
        a.name.localeCompare(b.name),
    );
    return {
      monthIndex,
      totalCnyCents: charges.reduce(
        (sum, row) => sum + row.amountCnyCents,
        0,
      ),
      charges,
      prepaid: [...bucket.prepaid].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      hiddenCharges: Math.max(0, charges.length - 8),
      oneTimeCount: charges.filter((row) => row.kind === "once").length,
    };
  });
}

function currencyMix(
  scope: readonly CostScopeRow[],
  totalCnyCents: number,
): CostCurrencyMixRow[] {
  const groups = new Map<
    string,
    Omit<CostCurrencyMixRow, "share">
  >();
  for (const row of scope) {
    const existing = groups.get(row.currency);
    if (existing) {
      existing.count += 1;
      existing.cycleOriginalCents += row.cycleOriginalCents;
      existing.cycleCnyCents += row.cycleCnyCents;
    } else {
      groups.set(row.currency, {
        currency: row.currency,
        count: 1,
        cycleOriginalCents: row.cycleOriginalCents,
        cycleCnyCents: row.cycleCnyCents,
      });
    }
  }
  return [...groups.values()]
    .map((row) => ({
      ...row,
      share:
        totalCnyCents > 0 ? (row.cycleCnyCents / totalCnyCents) * 100 : 0,
    }))
    .sort(
      (a, b) =>
        b.cycleCnyCents - a.cycleCnyCents ||
        a.currency.localeCompare(b.currency),
    );
}

/**
 * 主入口：服务器列表 + 汇率 + 当前时间 → 成本视图。
 *
 * `now` 用 Unix 秒；测试固定它就能断言 8 月剩余 4 个月、12 月为 0。
 */
export function buildCostOverview(
  servers: readonly Partial<Server>[],
  rates: Readonly<Record<string, number>>,
  now = Date.now() / 1000,
): CostOverview {
  const todayMonth = monthIndexOf(now);
  const todayDay = dayIndexOf(now);
  const currentMonth = monthIndexParts(todayMonth).month + 1;
  const remainingMonths = 12 - currentMonth;
  const months = Array.from({ length: 12 }, (_, index) => todayMonth + index);
  const endMonth = months[months.length - 1] ?? todayMonth;

  const scope: CostScopeRow[] = [];
  const unknownCurrency: CostUnknownCurrencyRow[] = [];
  const excluded: CostExcludedRow[] = [];

  for (const server of servers) {
    if (!server || typeof server.id !== "string" || !server.id.trim()) {
      continue;
    }
    const serverId = server.id;
    const name =
      typeof server.name === "string" && server.name.trim()
        ? server.name.trim()
        : serverId;

    // 范围 1：当前在线。到期但仍在线的也保留（视为忘了续期）。
    if (server.status !== "online") {
      excluded.push({ serverId, name, reason: "offline" });
      continue;
    }

    const hasBilling = hasAnyBillingField(server);
    const price = normalizeCents(server.price_cents);
    const currency = normalizeCurrency(server.currency);
    const cycle = costCycleOf(server);

    if (!hasBilling) {
      excluded.push({ serverId, name, reason: "no_billing" });
      continue;
    }
    if (price === null) {
      excluded.push({ serverId, name, reason: "missing_price" });
      continue;
    }
    if (currency === null) {
      excluded.push({ serverId, name, reason: "missing_currency" });
      continue;
    }
    if (cycle === null) {
      excluded.push({ serverId, name, reason: "no_cycle" });
      continue;
    }

    const rate = currency === "CNY" ? 1 : rates[currency];
    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      // 范围 2：未知币种换算不了；不进总额，但单列提示。
      unknownCurrency.push({
        serverId,
        name,
        currency,
        amountCents: price,
        cycle,
      });
      continue;
    }

    const cycleCnyCents = Math.round(price * rate);
    const currentYearCnyCents =
      cycle.kind === "once"
        ? 0
        : Math.round((cycleCnyCents / cycle.months) * remainingMonths);
    const paidUntil =
      typeof server.paid_until === "string" && server.paid_until.trim()
        ? server.paid_until.trim()
        : null;

    scope.push({
      serverId,
      name,
      currency,
      rate,
      kind: cycle.kind === "once" ? "once" : "periodic",
      cycleMonths: cycle.kind === "once" ? null : cycle.months,
      cycleOriginalCents: price,
      cycleCnyCents,
      currentYearCnyCents,
      paidUntil,
    });
  }

  const totalCnyCents = scope.reduce(
    (sum, row) => sum + row.cycleCnyCents,
    0,
  );
  const currentYearCnyCents = scope.reduce(
    (sum, row) => sum + row.currentYearCnyCents,
    0,
  );
  // 月均：每台的周期价格 / 周期月数。一次性没有月数，按口径不计入；
  // 未知币种在 scope 里已经被排除，和总额口径一致。先按分数累加、最后
  // 四舍五入一次，避免多台年付各自取整后叠加出「分」级偏差。
  // 与 next12 的差异见 CostOverview.monthlyCnyCents 的注释。
  const monthlyCnyCents = Math.round(
    scope.reduce(
      (sum, row) =>
        row.kind === "periodic" &&
        row.cycleMonths !== null &&
        row.cycleMonths > 0
          ? sum + row.cycleCnyCents / row.cycleMonths
          : sum,
      0,
    ),
  );

  let next12CnyCents = 0;
  const calendarRows: CostCalendarRow[] = [];

  for (const row of scope) {
    const paidMonth = monthIndexOfDate(row.paidUntil);
    const cells = new Map<number, CostCalendarCell>();

    if (row.kind === "periodic" && row.cycleMonths !== null) {
      const startMonth =
        paidMonth === null ? todayMonth : Math.max(todayMonth, paidMonth);
      const prepaid = new Set<number>();
      for (let month = todayMonth; month < startMonth; month += 1) {
        if (month >= todayMonth && month <= endMonth) prepaid.add(month);
      }
      for (
        let month = startMonth;
        month <= endMonth;
        month += row.cycleMonths
      ) {
        const cell = {
          monthIndex: month,
          amountCnyCents: row.cycleCnyCents,
          prepaid: false,
        };
        cells.set(month, cell);
        next12CnyCents += row.cycleCnyCents;
      }
      for (const month of prepaid) {
        cells.set(month, {
          monthIndex: month,
          amountCnyCents: 0,
          prepaid: true,
        });
      }
      calendarRows.push({
        serverId: row.serverId,
        name: row.name,
        currency: row.currency,
        kind: row.kind,
        cells: months.map(
          (monthIndex) =>
            cells.get(monthIndex) ?? {
              monthIndex,
              amountCnyCents: 0,
              prepaid: false,
            },
        ),
      });
    } else {
      // 一次性：按到期日一次性计入；没有 paid_until 视为当前月到期。
      // 已经过期的单次费用视为已付，不进未来 12 个月；
      // 同月但日期早于今天也算过期（不能把本月已付的钱再排一次）。
      const dueMonth = paidMonth ?? todayMonth;
      const dueDay = dayIndexOfDate(row.paidUntil);
      if (dueMonth < todayMonth || dueMonth > endMonth) continue;
      if (
        dueMonth === todayMonth &&
        dueDay !== null &&
        dueDay < todayDay
      ) {
        continue;
      }
      const cell = {
        monthIndex: dueMonth,
        amountCnyCents: row.cycleCnyCents,
        prepaid: false,
      };
      cells.set(dueMonth, cell);
      next12CnyCents += row.cycleCnyCents;
      calendarRows.push({
        serverId: row.serverId,
        name: row.name,
        currency: row.currency,
        kind: row.kind,
        cells: months.map(
          (monthIndex) =>
            cells.get(monthIndex) ?? {
              monthIndex,
              amountCnyCents: 0,
              prepaid: false,
            },
        ),
      });
    }
  }

  const mix = currencyMix(scope, totalCnyCents);
  const top = [...scope]
    .sort(
      (a, b) =>
        b.cycleCnyCents - a.cycleCnyCents ||
        a.name.localeCompare(b.name),
    )
    .map<CostTopRow>((row) => ({
      serverId: row.serverId,
      name: row.name,
      currency: row.currency,
      kind: row.kind,
      cycleOriginalCents: row.cycleOriginalCents,
      cycleCnyCents: row.cycleCnyCents,
      share: totalCnyCents > 0 ? (row.cycleCnyCents / totalCnyCents) * 100 : 0,
    }));

  const groupOrder = new Map(
    mix.map((row, index) => [row.currency, index] as const),
  );
  const scopeById = new Map(scope.map((row) => [row.serverId, row] as const));
  const calendarGroups: CostCalendarGroup[] = mix
    .map((row) => {
      const rows = calendarRows
        .filter((calendarRow) => calendarRow.currency === row.currency)
        .sort((a, b) => {
          const aRow = scopeById.get(a.serverId);
          const bRow = scopeById.get(b.serverId);
          return (
            (bRow?.cycleCnyCents ?? 0) - (aRow?.cycleCnyCents ?? 0) ||
            a.name.localeCompare(b.name)
          );
        });
      return {
        currency: row.currency,
        count: rows.length,
        cycleCnyCents: rows.reduce(
          (sum, calendarRow) =>
            sum + (scopeById.get(calendarRow.serverId)?.cycleCnyCents ?? 0),
          0,
        ),
        rows,
      };
    })
    .sort(
      (a, b) =>
        (groupOrder.get(a.currency) ?? 0) -
          (groupOrder.get(b.currency) ?? 0) ||
        a.currency.localeCompare(b.currency),
    )
    .filter((group) => group.rows.length > 0);

  const oneTime: CostOneTimeRow[] = scope
    .filter((row) => row.kind === "once")
    .map((row) => {
      const paidMonth = monthIndexOfDate(row.paidUntil);
      const dueDay = dayIndexOfDate(row.paidUntil);
      const dueMonth = paidMonth ?? todayMonth;
      const expiredThisMonth =
        dueMonth === todayMonth && dueDay !== null && dueDay < todayDay;
      return {
        serverId: row.serverId,
        name: row.name,
        currency: row.currency,
        amountCents: row.cycleOriginalCents,
        amountCnyCents: row.cycleCnyCents,
        paidUntil: row.paidUntil,
        dueMonth,
        inNext12:
          !expiredThisMonth &&
          dueMonth >= todayMonth &&
          dueMonth <= endMonth,
      };
    })
    .sort(
      (a, b) =>
        b.amountCnyCents - a.amountCnyCents ||
        a.name.localeCompare(b.name),
    );

  return {
    months,
    currentMonth,
    remainingMonths,
    totalCnyCents,
    currentYearCnyCents,
    monthlyCnyCents,
    next12CnyCents,
    scope,
    scopeCount: scope.length,
    top,
    currencyMix: mix,
    calendarRows,
    calendarGroups,
    oneTime,
    unknownCurrency: unknownCurrency.sort((a, b) =>
      a.currency.localeCompare(b.currency),
    ),
    excluded,
    hasData: scope.length > 0 || unknownCurrency.length > 0,
  };
}
