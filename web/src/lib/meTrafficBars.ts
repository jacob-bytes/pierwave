/**
 * 自助概览「流量用量」柱状图的纯逻辑。
 *
 * 卡片支持 7 / 30 天两档范围：7 天保持 demo 形状（7 根柱、每根都带日期），
 * 30 天把柱宽压细、x 轴只保留约 6 个日期刻度。这里只做字节换算 / 坐标轴
 * 取整 / 日期标签 / 范围裁剪，不依赖 React 与 i18n，便于 `node --test`
 * 直接覆盖；组件只负责 DOM 与交互。
 */
import { formatByteValue } from "./bytes.ts";
import { niceStep } from "./chartAxis.ts";
import type { TrafficSampleDay } from "./meOverview.ts";

const BYTES_PER_GB = 1024 ** 3;
const BYTES_PER_MB = 1024 ** 2;
const BYTES_PER_TB = 1024 ** 4;
/** 与全站字节轴一致：B / KB / MB / GB / TB 都按 1024 进位。 */
const BYTES_PER_UNIT = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4] as const;

/** 固定 7 个自然日槽位（与 `/me/traffic?days=7` 对齐）。 */
export const ME_TRAFFIC_BARS = 7;

/** 概览流量卡可选的两档范围；默认 7 天。 */
export const ME_TRAFFIC_RANGES = [7, 30] as const;
export type MeTrafficRange = (typeof ME_TRAFFIC_RANGES)[number];

/** 超过 7 天的窗口 x 轴最多保留 6 个日期刻度（首尾都在），避免拥挤。 */
export const ME_TRAFFIC_X_TICK_LIMIT = 6;

/** 无数据时每根空柱的高度（px）。 */
export const ME_TRAFFIC_EMPTY_HEIGHT = 2;

/**
 * 把接口返回的逐日序列裁成 `range` 个槽位：只取最近 `range` 天（最近一天在
 * 最右），不足时左侧补 `null`，不伪造缺失日的柱高。30 天范围因此一定有 30
 * 个槽位、30 根柱；7 天范围即使后端多返回了几天也只画 7 根。
 */
export function meTrafficSlots<T>(
  days: readonly T[] | null | undefined,
  range: number,
): (T | null)[] {
  const columns =
    Number.isFinite(range) && range > 0 ? Math.floor(range) : ME_TRAFFIC_BARS;
  const samples = (days ?? []).slice(-columns);
  const offset = columns - samples.length;
  return Array.from({ length: columns }, (_, index) =>
    index >= offset ? (samples[index - offset] ?? null) : null,
  );
}

/**
 * x 轴日期刻度的槽位下标：7 天及以内全部显示；更长的窗口均匀抽取
 * `limit` 个（含首尾），30 天窗口得到 6 个，日期不会挤成一条黑边。
 */
export function trafficXAxisTickIndices(
  count: number,
  limit: number = ME_TRAFFIC_X_TICK_LIMIT,
): number[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  const total = Math.floor(count);
  const wanted =
    Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : ME_TRAFFIC_X_TICK_LIMIT;
  if (total <= ME_TRAFFIC_BARS || wanted >= total) {
    return Array.from({ length: total }, (_, index) => index);
  }
  if (wanted === 1) return [0];
  // 首尾必选，中间按等距取整；去重防止极短窗口出现重复下标。
  const indices = Array.from({ length: wanted }, (_, index) =>
    Math.round((index * (total - 1)) / (wanted - 1)),
  );
  return [...new Set(indices)];
}

/**
 * 柱子的入场延迟：7 天沿用 40ms 的逐根节奏；30 根压缩到 12ms，
 * 整组仍在 360ms 内长完，不让人盯着最后一根等一秒。
 */
export function trafficBarDelayMs(range: number, index: number): number {
  const step = range > ME_TRAFFIC_BARS ? 12 : 40;
  return Math.max(0, index) * step;
}

/** 没有采样时的参考轴：0 / 2 / 4 / 6 GB，与 demo 一致。 */
export const DEFAULT_TRAFFIC_AXIS_MAX = 6 * BYTES_PER_GB;

/** 坐标轴一定是 0 + 三档刻度（4 个标签、3 个区间；网格线含 0 基线共 4 条）。 */
export interface MeTrafficAxis {
  max: number;
  ticks: number[];
}

function finitePositive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/** 单日柱子的两段高度；脏数据按 0 处理，保证 CSS 不会拿到 NaN。 */
export interface TrafficBarParts {
  downlink: number;
  uplink: number;
  total: number;
}

export function trafficBarParts(
  day: Pick<TrafficSampleDay, "downlink" | "uplink"> | null | undefined,
): TrafficBarParts {
  const downlink = finitePositive(day?.downlink);
  const uplink = finitePositive(day?.uplink);
  return { downlink, uplink, total: downlink + uplink };
}

/** 单日柱子的总高度（下行 + 上行）；脏数据按 0 处理。 */
export function trafficDayTotal(
  day: Pick<TrafficSampleDay, "downlink" | "uplink"> | null | undefined,
): number {
  return trafficBarParts(day).total;
}

/**
 * 单日计费量（`weighted`）：配额 / 用量展示与顶部总量只认它。
 *
 * 旧数据缺少 `weighted`（undefined / NaN）时回落到原始上下行，避免把
 * 整窗画成 0；`weighted` 显式为 0 时保留 0（真实的无计费量）。
 */
export function trafficWeightedDayTotal(
  day:
    | Pick<TrafficSampleDay, "downlink" | "uplink" | "weighted">
    | null
    | undefined,
): number {
  const weighted = day?.weighted;
  if (typeof weighted === "number" && Number.isFinite(weighted) && weighted >= 0) {
    return weighted;
  }
  return trafficDayTotal(day);
}

/** 柱状图只关心上下行两段；`weighted`（计费量）不参与画柱。 */
type TrafficBarDay = Pick<TrafficSampleDay, "downlink" | "uplink">;

/** 柱状图自己的「有采样」判定：只看上下行，不看计费量 `weighted`。 */
export function hasTrafficBarSamples(
  days: readonly (TrafficBarDay | null | undefined)[] | null | undefined,
): boolean {
  if (!days?.length) return false;
  return days.some((day) => trafficDayTotal(day) > 0);
}

/**
 * 当前窗口柱状图顶部的总量：逐日「下行 + 上行」求和。
 *
 * 与堆叠柱本身同一口径（不是 `weighted` 计费量），否则 chip 上的数字
 * 会和柱子对不上。整窗没有任何采样时返回 `null`，界面显示 `—` 而不是 0。
 * 槽位里允许 `null`（窗口不足 `range` 天时左侧补的空槽），按 0 计入。
 */
export function trafficBarTotal(
  days:
    | readonly (Pick<TrafficSampleDay, "downlink" | "uplink" | "weighted"> | null)[]
    | null
    | undefined,
): number | null {
  if (!hasTrafficBarSamples(days)) return null;
  let total = 0;
  for (const day of days ?? []) {
    total += trafficDayTotal(day);
  }
  return total;
}

/** 累计曲线上的一个采样点；坐标是绘图区百分比（0–100），与柱共用同一组槽位。 */
export interface TrafficCumulativePoint {
  /** 槽位下标（0 = 当前窗口的第一天）。 */
  index: number;
  /** 从窗口第一天到这一天的 `downlink + uplink` 前缀和。 */
  cumulative: number;
  /** 绘图区横向百分比；落在柱子的中心（第 i 根柱 = (i + 0.5) / 柱数）。 */
  x: number;
  /** 绘图区纵向百分比：0 在顶部（累计 = 总量），100 在基线（累计 = 0）。 */
  y: number;
}

/**
 * 逐日累计点：按 `downlink + uplink` 从 0 累加到当前窗口总量。
 *
 * 缺失的日期（`null`）按 0 处理，累计值保持不变；坐标按传入的柱数排布，
 * 因此曲线和柱子始终对齐（7 天窗口 7 根、30 天窗口 30 根）。
 * 整窗都没有采样时所有点都在基线（y = 100），组件据此不画线。
 */
export function trafficCumulativePoints(
  slots: readonly (Pick<TrafficSampleDay, "downlink" | "uplink"> | null | undefined)[],
  bars: number = ME_TRAFFIC_BARS,
): TrafficCumulativePoint[] {
  return cumulativePoints(slots, bars, trafficDayTotal);
}

/**
 * 计费量累计点：与柱图共用槽位 / x 坐标，但累计值按 `weighted` 求和，
 * 终点等于顶部 chip 的计费总量（与套餐卡、已用 / 配额同口径）。
 *
 * 原始上下行累计仍由 `trafficCumulativePoints` 提供（柱图语义不变）。
 */
export function trafficWeightedCumulativePoints(
  slots: readonly (Pick<TrafficSampleDay, "downlink" | "uplink" | "weighted"> | null | undefined)[],
  bars: number = ME_TRAFFIC_BARS,
): TrafficCumulativePoint[] {
  return cumulativePoints(slots, bars, trafficWeightedDayTotal);
}

function cumulativePoints(
  slots: readonly (TrafficSampleDay | null | undefined)[],
  bars: number,
  valueOf: (day: TrafficSampleDay | null | undefined) => number,
): TrafficCumulativePoint[] {
  if (slots.length === 0) return [];
  const columns = Number.isFinite(bars) && bars > 0 ? bars : ME_TRAFFIC_BARS;
  let running = 0;
  const runningTotals = slots.map((day) => {
    running += valueOf(day);
    return running;
  });
  const total = running;
  return runningTotals.map((cumulative, index) => ({
    index,
    cumulative,
    x: ((index + 0.5) / columns) * 100,
    y: total > 0 ? (1 - cumulative / total) * 100 : 100,
  }));
}

/** 三位小数足够让路径在 100×100 的 viewBox 里平滑，又不会膨胀 DOM。 */
function coordinate(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return value.toFixed(3).replace(/\.?0+$/, "") || "0";
}

/**
 * 单调三次 Hermite 曲线（Fritsch–Carlson）：累计值只增不减，曲线也必须
 * 单调，不能为了「平滑」在两天之间画出回落的假峰。
 *
 * 输入 / 输出都在 0–100 的百分比坐标系里；一个点只画 `M`，没有趋势可画。
 * `fromOrigin` 为 true 时先在绘图区左缘补一个 (0, 100) 的零点：窗口第一天的
 * 累计值不是 0，但窗口开始时的累计就是 0，曲线要从基线出发。
 */
export function trafficCumulativePath(
  points: readonly Pick<TrafficCumulativePoint, "x" | "y">[],
  { fromOrigin = false }: { fromOrigin?: boolean } = {},
): string {
  if (points.length === 0) return "";
  const series = fromOrigin ? [{ x: 0, y: 100 }, ...points] : [...points];
  const first = series[0];
  if (series.length === 1) {
    return `M ${coordinate(first.x)} ${coordinate(first.y)}`;
  }

  const count = series.length;
  const widths: number[] = [];
  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const width = series[index + 1].x - series[index].x;
    widths.push(width);
    slopes.push(width > 0 ? (series[index + 1].y - series[index].y) / width : 0);
  }

  const tangents = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0];
  tangents[count - 1] = slopes[count - 2];
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1];
    const next = slopes[index];
    // 极值 / 平台：切线取 0，曲线不会冲过相邻点。
    tangents[index] =
      previous * next <= 0 ? 0 : (previous + next) / 2;
  }
  // 限制切线，保证每个区间内的三次曲线仍是单调的。
  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index];
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const start = tangents[index] / slope;
    const end = tangents[index + 1] / slope;
    const magnitude = start * start + end * end;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * start * slope;
      tangents[index + 1] = scale * end * slope;
    }
  }

  let path = `M ${coordinate(first.x)} ${coordinate(first.y)}`;
  for (let index = 0; index < count - 1; index += 1) {
    const start = series[index];
    const end = series[index + 1];
    const width = widths[index];
    const control1X = start.x + width / 3;
    const control1Y = start.y + (tangents[index] * width) / 3;
    const control2X = end.x - width / 3;
    const control2Y = end.y - (tangents[index + 1] * width) / 3;
    path +=
      ` C ${coordinate(control1X)} ${coordinate(control1Y)}` +
      ` ${coordinate(control2X)} ${coordinate(control2Y)}` +
      ` ${coordinate(end.x)} ${coordinate(end.y)}`;
  }
  return path;
}

/** 累计轴固定 3 个刻度：0 / 中点 / 窗口总量；没有总量时不画轴。 */
export function trafficCumulativeAxisTicks(total: number): number[] {
  if (!Number.isFinite(total) || total <= 0) return [];
  return [0, total / 2, total];
}

/**
 * 「整齐」的 4 档字节轴：0 / step / 2·step / 3·step。
 *
 * 固定 3 个区间是刻意的：demo 的 0/2/4/6 GB 就是 4 个标签 + 4 条虚线网格；
 * 数据上界只决定步长，不改变标签数量。没有数据时回落到 0/2/4/6 GB。
 */
export function meTrafficAxis(dataMax: number): MeTrafficAxis {
  if (!Number.isFinite(dataMax) || dataMax <= 0) {
    return {
      max: DEFAULT_TRAFFIC_AXIS_MAX,
      ticks: [0, 2, 4, 6].map((gb) => gb * BYTES_PER_GB),
    };
  }

  /*
   * 步长先在 1024 进位后的单位里取整齐值，再换算回字节：
   * 0.42 GB 得到 0/200/400/600 MB，而不是 0/190.7/381.5 MB。
   */
  let exponent = 0;
  while (
    exponent < BYTES_PER_UNIT.length - 1 &&
    dataMax >= BYTES_PER_UNIT[exponent + 1]
  ) {
    exponent += 1;
  }
  const unitBytes = BYTES_PER_UNIT[exponent];
  const step = Math.max(1, niceStep(dataMax / unitBytes / 3)) * unitBytes;
  const max = step * 3;
  return {
    max,
    ticks: [0, step, step * 2, step * 3],
  };
}

/** 去掉浮点尾巴与多余的 `.0`。 */
function trimDecimal(value: number): string {
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return fixed.replace(/\.0$/, "");
}

/**
 * y 轴标签统一到 GB / MB 一档，避免出现 `512 MB`、`1 GB` 混排：
 * 轴顶 ≥ 1 TB 时用 TB，≥ 1 GB 时全部用 GB（可带一位小数），否则全部用 MB。
 */
export function formatMeTrafficTick(value: number, axisMax: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (axisMax >= BYTES_PER_TB) return `${trimDecimal(value / BYTES_PER_TB)} TB`;
  if (axisMax >= BYTES_PER_GB) return `${trimDecimal(value / BYTES_PER_GB)} GB`;
  if (axisMax >= BYTES_PER_MB) return `${trimDecimal(value / BYTES_PER_MB)} MB`;
  return formatByteValue(value);
}

/**
 * 右轴（累计）刻度：与总量同一单位，0 不写单位。
 * 总量 ≥ 1 TB 自动切到 TB，否则沿用 GB / MB，避免三个标签混排单位。
 */
export function formatTrafficCumulativeTick(
  value: number,
  total: number,
): string {
  return formatMeTrafficTick(value, total);
}

/** `2026-11-24` → `11/24`；其它格式原样返回，不吞掉后端的异常值。 */
export function formatTrafficDayLabel(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${Number(match[2])}/${Number(match[3])}` : date;
}

/**
 * 柱子高度（占绘图区高度的百分比）：0 就是 0，不画假高度。
 * 超过轴上界（脏数据 / 四舍五入）时压到 100%，不能溢出一条柱。
 */
export function trafficBarPercent(value: number, axisMax: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(axisMax) || axisMax <= 0) return 0;
  return Math.min(100, (value / axisMax) * 100);
}
