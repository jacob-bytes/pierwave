/**
 * 「用量」页的纯逻辑：30 天 KPI、SVG 坐标轴、按转发 Top 5、CSV 与文件名。
 *
 * 口径：
 * - 节点用量取 `/api/v1/me/traffic` 的逐日 `downlink + uplink`（与堆叠柱同一口径，
 *   不是计费量 `weighted`）；
 * - 转发用量取 `/api/v1/me/forward-traffic` 的 `by_forward[].bytes`，
 *   与节点用量分开统计，不并入 KPI；
 * - 日期均为后端返回的 UTC+8 自然日，这里只做展示与排序，不重新分桶。
 *
 * 不依赖 React / DOM / i18n，`node --test` 可以直接 import。
 */
import { niceStep } from "./chartAxis.ts";
import { formatMeTrafficTick } from "./meTrafficBars.ts";

/** 页面固定的统计窗口；后端 `days` 上限 90，30 是产品要求的默认值。 */
export const USAGE_WINDOW_DAYS = 30;
/** Top 列表最多展示 5 条。 */
export const USAGE_TOP_LIMIT = 5;
/** 明细表只展示最近 7 天。 */
export const USAGE_TABLE_DAYS = 7;
/** x 轴约 6 个日期刻度（30 天窗口）。 */
export const USAGE_X_TICKS = 6;
export interface UsageDayLike {
  date?: string | null;
  uplink?: number | null;
  downlink?: number | null;
}

export interface UsageForwardRowLike {
  forward_id: string;
  name?: string | null;
  forward_deleted?: boolean | null;
  user_id?: string | null;
  bytes?: number | null;
  weighted?: number | null;
}

/** 非负有限数；缺失 / NaN / Infinity / 负数一律按 0。 */
function usageNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value > 0 ? value : 0;
}

/** 单日总量：下行 + 上行。 */
export function usageDayTotal(day: UsageDayLike | null | undefined): number {
  return usageNumber(day?.downlink) + usageNumber(day?.uplink);
}

/** 窗口内是否存在任何非零采样。 */
export function hasUsageSamples(
  days: readonly UsageDayLike[] | null | undefined,
): boolean {
  return (days ?? []).some((day) => usageDayTotal(day) > 0);
}

/** 转发侧是否存在任何非零用量（原始或计费任一非零即可）。 */
export function hasForwardUsage(
  rows: readonly UsageForwardRowLike[] | null | undefined,
): boolean {
  return (rows ?? []).some(
    (row) => usageNumber(row?.bytes) > 0 || usageNumber(row?.weighted) > 0,
  );
}

/**
 * 整页空态：节点与转发两侧都没有采样。
 *
 * 后端会把缺失日期补 0，所以「有 30 行」不等于「有数据」；这里只看数值。
 */
export function isUsageEmpty(
  days: readonly UsageDayLike[] | null | undefined,
  rows: readonly UsageForwardRowLike[] | null | undefined,
): boolean {
  return !hasUsageSamples(days) && !hasForwardUsage(rows);
}

export interface UsagePeak {
  date: string;
  bytes: number;
}

export interface UsageSummary {
  /** 窗口内下行 + 上行合计。 */
  total: number;
  /** 日均 = 总量 / 返回的日期行数；没有任何日期行时为 0。 */
  average: number;
  /** 峰值日；并列时取更晚的一天。整窗为 0 时为 null。 */
  peak: UsagePeak | null;
  /** 参与平均的日期行数（后端补齐后通常是 30）。 */
  days: number;
}

/**
 * KPI 汇总。峰值并列（同一天量相同）时用 `>=` 取后出现的那天，
 * 与「最近一次峰值」的直觉一致，也给测试一个确定的结果。
 */
export function usageSummary(
  days: readonly UsageDayLike[] | null | undefined,
): UsageSummary {
  const rows = days ?? [];
  let total = 0;
  let peak: UsagePeak | null = null;
  for (const day of rows) {
    const bytes = usageDayTotal(day);
    total += bytes;
    if (bytes > 0 && (peak === null || bytes >= peak.bytes)) {
      peak = { date: typeof day?.date === "string" ? day.date : "", bytes };
    }
  }
  return {
    total,
    average: rows.length > 0 ? total / rows.length : 0,
    peak,
    days: rows.length,
  };
}

export interface UsageAxis {
  /** 坐标轴上界，一定 ≥ dataMax。 */
  max: number;
  /** 3 档刻度：0 / step / 2·step。 */
  ticks: number[];
}

/** 与全站字节轴一致：B / KB / MB / GB / TB 都按 1024 进位。 */
const BYTE_UNITS = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4] as const;

/**
 * y 轴 3 档：把「数据上界 / 2」先在 1024 进位的单位里取整齐步长，再乘 2。
 *
 * 直接把字节数交给 `niceStep` 会得到 9.3 GB / 18.6 GB 这种十进制刻度；
 * 先换算到 GB 再取整，刻度落在 5 GB / 10 GB，柱子也能用满绘图区高度。
 */
export function usageAxis(dataMax: number): UsageAxis {
  if (!Number.isFinite(dataMax) || dataMax <= 0) {
    return { max: 0, ticks: [] };
  }
  let exponent = 0;
  while (
    exponent < BYTE_UNITS.length - 1 &&
    dataMax >= BYTE_UNITS[exponent + 1]
  ) {
    exponent += 1;
  }
  const unitBytes = BYTE_UNITS[exponent];
  const step = Math.max(1, niceStep(dataMax / unitBytes / 2)) * unitBytes;
  const max = step * 2;
  return { max, ticks: [0, step, max] };
}

/** y 轴刻度文案与用户端 7 天图一致：同一单位、最多一位小数。 */
export function usageTickLabel(value: number, axisMax: number): string {
  return formatMeTrafficTick(value, axisMax);
}

/** `2026-11-24` → `11/24`；其它格式原样返回，不吞掉后端的异常值。 */
export function usageDateLabel(date: string | null | undefined): string {
  const text = typeof date === "string" ? date : "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return match ? `${Number(match[2])}/${Number(match[3])}` : text;
}

export interface UsageDateTick {
  /** 在逐日数组里的下标。 */
  index: number;
  date: string;
  label: string;
}

/**
 * x 轴日期刻度：在窗口内等距取约 `count` 个下标（含首尾），去重后升序。
 * 日期行少于 `count` 时逐日显示，不为空槽伪造标签。
 */
export function usageDateTicks(
  days: readonly UsageDayLike[] | null | undefined,
  count: number = USAGE_X_TICKS,
): UsageDateTick[] {
  const rows = days ?? [];
  const total = rows.length;
  if (total === 0) return [];
  const wanted = Math.max(1, Math.min(Math.floor(count) || 1, total));
  const indices = new Set<number>();
  for (let index = 0; index < wanted; index += 1) {
    const ratio = wanted === 1 ? 0 : index / (wanted - 1);
    indices.add(Math.round(ratio * (total - 1)));
  }
  return [...indices]
    .sort((left, right) => left - right)
    .map((index) => {
      const date = typeof rows[index]?.date === "string" ? rows[index].date : "";
      return { index, date, label: usageDateLabel(date) };
    });
}

export interface UsageBarLayout {
  index: number;
  date: string;
  downlink: number;
  uplink: number;
  total: number;
  /** 柱体左边缘（相对绘图区宽度，px）。 */
  x: number;
  /** 柱体宽度（px）。 */
  width: number;
  /** 下行段高度（px），画在底部。 */
  downHeight: number;
  /** 上行段高度（px），画在下行之上。 */
  upHeight: number;
  /** 柱体顶部 y（相对绘图区高度，px）。 */
  top: number;
}

/**
 * 30 根堆叠柱的几何：等宽槽位 + 32% 间隙，高度按 `down + up` 占轴顶比例。
 *
 * 轴顶已经由 `usageAxis` 保证 ≥ 数据上界；这里仍然 clamp 一次，
 * 避免后端异常数据把柱子画出绘图区。
 */
export function usageBarLayout(
  days: readonly UsageDayLike[] | null | undefined,
  axisMax: number,
  plot: { width: number; height: number; gapRatio?: number },
): UsageBarLayout[] {
  const rows = days ?? [];
  if (rows.length === 0) return [];
  const width = Number.isFinite(plot.width) && plot.width > 0 ? plot.width : 0;
  const height = Number.isFinite(plot.height) && plot.height > 0 ? plot.height : 0;
  const slot = width / rows.length;
  const gapRatio =
    typeof plot.gapRatio === "number" && plot.gapRatio >= 0 && plot.gapRatio < 1
      ? plot.gapRatio
      : 0.32;
  const barWidth = Math.max(1, slot * (1 - gapRatio));
  const safeAxis = Number.isFinite(axisMax) && axisMax > 0 ? axisMax : 0;

  return rows.map((day, index) => {
    const downlink = usageNumber(day?.downlink);
    const uplink = usageNumber(day?.uplink);
    const total = downlink + uplink;
    const downHeight = safeAxis > 0 ? (downlink / safeAxis) * height : 0;
    const rawUpHeight = safeAxis > 0 ? (uplink / safeAxis) * height : 0;
    // 总量超过轴顶时按比例压回绘图区，两段一起缩，保持上下行比例。
    const overflow =
      downHeight + rawUpHeight > height && downHeight + rawUpHeight > 0
        ? height / (downHeight + rawUpHeight)
        : 1;
    const scaledDown = downHeight * overflow;
    const scaledUp = rawUpHeight * overflow;
    return {
      index,
      date: typeof day?.date === "string" ? day.date : "",
      downlink,
      uplink,
      total,
      x: index * slot + (slot - barWidth) / 2,
      width: barWidth,
      downHeight: scaledDown,
      upHeight: scaledUp,
      top: height - scaledDown - scaledUp,
    };
  });
}

/** 只看最近 `count` 天；不足时返回全部（不改输入）。 */
export function lastUsageDays<T extends UsageDayLike>(
  days: readonly T[] | null | undefined,
  count: number = USAGE_TABLE_DAYS,
): T[] {
  const rows = days ?? [];
  if (!Number.isFinite(count) || count <= 0) return [];
  return rows.slice(-Math.floor(count));
}

/** 转发用量总量（原始字节）。 */
export function forwardUsageTotal(
  rows: readonly UsageForwardRowLike[] | null | undefined,
): number {
  return (rows ?? []).reduce((sum, row) => sum + usageNumber(row?.bytes), 0);
}

/**
 * 按转发排序：原始用量降序 → 计费用量降序 → 名称 / id 升序。
 *
 * 名称只用于最终稳定排序；已删除转发的展示名由调用方按当前语言替换。
 */
export function sortForwardUsageRows<T extends UsageForwardRowLike>(
  rows: readonly T[] | null | undefined,
): T[] {
  return [...(rows ?? [])].sort((left, right) => {
    const bytes = usageNumber(right.bytes) - usageNumber(left.bytes);
    if (bytes !== 0) return bytes;
    const weighted = usageNumber(right.weighted) - usageNumber(left.weighted);
    if (weighted !== 0) return weighted;
    const leftName = typeof left.name === "string" ? left.name : "";
    const rightName = typeof right.name === "string" ? right.name : "";
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    return left.forward_id < right.forward_id
      ? -1
      : left.forward_id > right.forward_id
        ? 1
        : 0;
  });
}

export interface UsageForwardTop<T extends UsageForwardRowLike> {
  row: T;
  bytes: number;
  /** 占全部转发原始用量的百分比（0–100，保留原始小数，展示时再取整）。 */
  percent: number;
}

/**
 * Top N：先按全量转发排序，再截前 `limit` 条；
 * 占比的分母是**全部**转发用量，不是 Top 5 自身之和。
 */
export function topForwardUsage<T extends UsageForwardRowLike>(
  rows: readonly T[] | null | undefined,
  limit: number = USAGE_TOP_LIMIT,
): UsageForwardTop<T>[] {
  const sorted = sortForwardUsageRows(rows);
  const total = forwardUsageTotal(sorted);
  const count = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  return sorted.slice(0, count).map((row) => {
    const bytes = usageNumber(row.bytes);
    return { row, bytes, percent: forwardSharePercent(bytes, total) };
  });
}

/** 占比（0–100）；分母为 0 或数据异常时返回 0，不产生 NaN。 */
export function forwardSharePercent(bytes: unknown, total: unknown): number {
  const value = usageNumber(bytes);
  const sum = usageNumber(total);
  if (sum <= 0) return 0;
  return Math.min(100, (value / sum) * 100);
}

/** 占比文案：≥10% 取整，<10% 保留一位小数；0 直接写 `0%`。 */
export function formatUsagePercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  const rounded =
    percent >= 10 ? Math.round(percent) : Math.round(percent * 10) / 10;
  return `${rounded}%`;
}

export interface UsageCsvLabels {
  dailySection: string;
  forwardSection: string;
  date: string;
  downlink: string;
  uplink: string;
  total: string;
  forward: string;
  usage: string;
  share: string;
}

/** CSV 单元格：逗号、双引号、换行按 RFC 4180 转义。 */
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvNumber(value: number): string {
  return String(Math.round(usageNumber(value)));
}

/**
 * 导出内容：两段，先逐日（窗口内全部日期），再按转发（全部转发，不只 Top 5）。
 *
 * 数值列是原始字节整数，方便再计算；合计与占比在 CSV 里直接给出。
 * 行尾用 CRLF，Excel 打开不会把多行挤成一行；BOM 由下载函数补。
 */
export function buildUsageCsv({
  days,
  byForward,
  labels,
}: {
  days: readonly UsageDayLike[] | null | undefined;
  byForward: readonly UsageForwardRowLike[] | null | undefined;
  labels: UsageCsvLabels;
}): string {
  const lines: string[] = [];
  lines.push(csvCell(labels.dailySection));
  lines.push(
    [labels.date, labels.downlink, labels.uplink, labels.total]
      .map(csvCell)
      .join(","),
  );
  for (const day of days ?? []) {
    lines.push(
      [
        csvCell(typeof day?.date === "string" ? day.date : ""),
        csvNumber(usageNumber(day?.downlink)),
        csvNumber(usageNumber(day?.uplink)),
        csvNumber(usageDayTotal(day)),
      ].join(","),
    );
  }

  lines.push("");
  lines.push(csvCell(labels.forwardSection));
  lines.push(
    [labels.forward, labels.usage, labels.share].map(csvCell).join(","),
  );
  const total = forwardUsageTotal(byForward);
  for (const row of sortForwardUsageRows(byForward)) {
    const name =
      typeof row.name === "string" && row.name.trim().length > 0
        ? row.name.trim()
        : row.forward_id;
    lines.push(
      [
        csvCell(name),
        csvNumber(usageNumber(row.bytes)),
        csvCell(formatUsagePercent(forwardSharePercent(row.bytes, total))),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 文件名带日期：按业务时区 UTC+8 取自然日，避免 23:30 导出时日期与页面差一天。
 */
export function usageCsvFilename(now: Date = new Date()): string {
  const utc8 = new Date(now.getTime() + 8 * 3_600_000);
  const stamp = `${utc8.getUTCFullYear()}-${pad2(utc8.getUTCMonth() + 1)}-${pad2(
    utc8.getUTCDate(),
  )}`;
  return `pierwave-usage-${stamp}.csv`;
}
