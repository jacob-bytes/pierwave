/**
 * 自助概览「近 7 天用量」柱状图的纯逻辑。
 *
 * 这里只做字节换算 / 坐标轴取整 / 日期标签，不依赖 React 与 i18n，
 * 便于 `node --test` 直接覆盖；组件只负责 DOM 与交互。
 */
import { formatByteValue } from "./bytes.ts";
import { niceStep } from "./chartAxis.ts";
import type { TrafficSampleDay } from "./meOverview.ts";

const BYTES_PER_GB = 1024 ** 3;
const BYTES_PER_MB = 1024 ** 2;
/** 与全站字节轴一致：B / KB / MB / GB / TB 都按 1024 进位。 */
const BYTES_PER_UNIT = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4] as const;

/** 固定 7 个自然日槽位（与 `/me/traffic?days=7` 对齐）。 */
export const ME_TRAFFIC_BARS = 7;

/** 无数据时每根空柱的高度（px）。 */
export const ME_TRAFFIC_EMPTY_HEIGHT = 2;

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

/** 柱状图自己的「有采样」判定：只看上下行，不看计费量 `weighted`。 */
export function hasTrafficBarSamples(
  days: readonly (Pick<TrafficSampleDay, "downlink" | "uplink">)[] | null | undefined,
): boolean {
  if (!days?.length) return false;
  return days.some((day) => trafficDayTotal(day) > 0);
}

/**
 * 近 7 天柱状图顶部的总量：逐日「下行 + 上行」求和。
 *
 * 与堆叠柱本身同一口径（不是 `weighted` 计费量），否则 chip 上的数字
 * 会和柱子对不上。整窗没有任何采样时返回 `null`，界面显示 `—` 而不是 0。
 */
export function trafficBarTotal(
  days: readonly (Pick<TrafficSampleDay, "downlink" | "uplink" | "weighted">)[] | null | undefined,
): number | null {
  if (!hasTrafficBarSamples(days)) return null;
  let total = 0;
  for (const day of days ?? []) {
    total += trafficDayTotal(day);
  }
  return total;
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
 * 轴顶 ≥ 1 GB 时全部用 GB（可带一位小数），否则全部用 MB。
 */
export function formatMeTrafficTick(value: number, axisMax: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (axisMax >= BYTES_PER_GB) return `${trimDecimal(value / BYTES_PER_GB)} GB`;
  if (axisMax >= BYTES_PER_MB) return `${trimDecimal(value / BYTES_PER_MB)} MB`;
  return formatByteValue(value);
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
