import type { PublicStatusSeries } from "./api.ts";

/**
 * `/status/:id` 右栏「24 小时延迟趋势」的纯几何 / 统计逻辑。
 *
 * 数据来自详情接口的 `series_24h.latency_ms`（24 个整点桶，与 `t` 按下标对齐）。
 * 三条不变量：
 *
 * - **null 是缺口，不是 0**：该小时没有有效延迟探测。折线在缺口处抬笔断开，
 *   不用 0 或插值连过去；
 * - **聚合值只取有效点**：p50 / p95 与纵轴上界都跳过 null / 负数 / 非有限数；
 *   一个有效点都没有时全部返回 null，由卡片显示「暂无延迟数据」；
 * - **坐标只依赖数组下标**：x 位置按 0..100 均分，时间标签由调用方从 `t`
 *   读取，这样缺口的 x 位置不会因为过滤而被压缩。
 *
 * 纯函数，不依赖 React / DOM，`node --test` 可直接覆盖。
 */

/** 绘图区上下留白（viewBox 百分比），与可用率曲线同一高度节奏。 */
export const LATENCY_Y_TOP = 4;
export const LATENCY_Y_BOTTOM = 96;

/** x 轴 4 个时刻刻度 + 右端「现在」= 5 个刻度（契约要求约 4–6 个）。 */
export const LATENCY_TIME_TICKS = 4;

export interface LatencyPoint {
  /** 该桶起点；`t` 缺失或非法时为 null。 */
  ts: number | null;
  /** 有效延迟（ms）；缺口为 null。 */
  ms: number | null;
}

export interface LatencyChartData {
  points: LatencyPoint[];
  /** 与 `points` 对齐的数值数组，直接喂给几何函数。 */
  values: (number | null)[];
  /** 有效读数个数。 */
  samples: number;
  /** 数组总长度（含缺口）。 */
  total: number;
  p50: number | null;
  p95: number | null;
  /** 有效读数最大值；没有数据时为 null。 */
  max: number | null;
  /** 4 个时刻刻度在数组里的下标；数组太短时自动去重。 */
  tickIndices: number[];
}

/** null / 负数 / 非有限数都是「没有数据」；0 是合法读数。 */
export function validLatency(
  value: number | null | undefined,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * 线性插值分位数（R-7）。返回四舍五入后的整数毫秒；空数组返回 null。
 *
 * 24 个整点桶下 p50 落在第 12/13 点之间、p95 靠近尾部，线性插值比
 * 「向上取整取样点」更稳定：少一个采样时读数不会整点跳变。
 */
export function latencyPercentile(
  values: readonly (number | null | undefined)[],
  percentile: number,
): number | null {
  const sorted = values
    .map(validLatency)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;

  const p = Number.isFinite(percentile)
    ? Math.min(1, Math.max(0, percentile))
    : 0.5;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.min(sorted.length - 1, lower + 1);
  const fraction = position - lower;
  return Math.round(
    sorted[lower] + (sorted[upper] - sorted[lower]) * fraction,
  );
}

/**
 * 4 个时间刻度的下标：24 个桶 → 0 / 6 / 12 / 18（每 6 小时一个）。
 * 右端「现在」标签由组件补，不占下标；数组太短时去重后返回。
 */
export function latencyTickIndices(
  length: number,
  ticks: number = LATENCY_TIME_TICKS,
): number[] {
  if (!Number.isFinite(length) || length <= 0) return [];
  const count = Math.max(2, Math.floor(ticks));
  const indices: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const position = Math.min(
      length - 1,
      Math.round((index * length) / count),
    );
    if (!indices.includes(position)) indices.push(position);
  }
  return indices;
}

/** 把详情接口的 `series_24h` 归整成图表要的数组与摘要；字段缺失按空态处理。 */
export function latencyChartData(
  series: Pick<PublicStatusSeries, "latency_ms" | "t"> | null | undefined,
): LatencyChartData {
  const readings = Array.isArray(series?.latency_ms) ? series.latency_ms : [];
  const times = Array.isArray(series?.t) ? series.t : [];
  const points: LatencyPoint[] = readings.map((reading, index) => {
    const ts = times[index];
    return {
      ts: typeof ts === "number" && Number.isFinite(ts) ? ts : null,
      ms: validLatency(reading),
    };
  });
  const values = points.map((point) => point.ms);
  let samples = 0;
  let max: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    samples += 1;
    max = max === null ? value : Math.max(max, value);
  }

  return {
    points,
    values,
    samples,
    total: points.length,
    p50: latencyPercentile(values, 0.5),
    p95: latencyPercentile(values, 0.95),
    max,
    tickIndices: latencyTickIndices(points.length),
  };
}

export interface LatencyAxis {
  /** 纵轴上界（ms），保证 ≥ 数据最大值。 */
  top: number;
  /** 中间刻度（ms）。 */
  mid: number;
  /** 从下到上的 3 档刻度：0 / mid / top。 */
  ticks: [number, number, number];
}

/**
 * 延迟纵轴：只取 3 档（0 / 中值 / 上界）。
 *
 * 上界按 1.05 倍留白后取「整齐」的 1 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 / 10
 * × 10^n，避免 43 ms 的数据画到 100 ms 轴顶那种大片空白，也不用
 * `niceStep` 的 1/2/2.5/5 粒度（110 → 200 会多出一倍余量）。
 * 没有数据 / 全 0 时给一个 1 ms 的可用上界，调用方不会画线。
 */
export function latencyAxis(max: number | null): LatencyAxis {
  const value = validLatency(max);
  if (value === null) {
    return { top: 1, mid: 0.5, ticks: [0, 0.5, 1] };
  }
  const padded = Math.max(1, value * 1.05);
  const exponent = Math.floor(Math.log10(padded));
  const magnitude = 10 ** exponent;
  const normalized = padded / magnitude;
  const nice =
    normalized <= 1
      ? 1
      : normalized <= 1.5
        ? 1.5
        : normalized <= 2
          ? 2
          : normalized <= 2.5
            ? 2.5
            : normalized <= 3
              ? 3
              : normalized <= 4
                ? 4
                : normalized <= 5
                  ? 5
                  : normalized <= 6
                    ? 6
                    : normalized <= 8
                      ? 8
                      : 10;
  const top = Number((nice * magnitude).toPrecision(12));
  const mid = Number((top / 2).toPrecision(12));
  return { top, mid, ticks: [0, mid, top] };
}

/** 数值 → viewBox 纵坐标；`top` 非法时退回 0 基线，不产生 NaN。 */
export function latencyY(value: number, top: number): number {
  const span = Number.isFinite(top) && top > 0 ? top : 1;
  const ratio = Math.min(1, Math.max(0, value / span));
  return LATENCY_Y_TOP + (1 - ratio) * (LATENCY_Y_BOTTOM - LATENCY_Y_TOP);
}

export interface LatencyGeometry {
  /** 折线 path；没有连续两个有效点时为 null。 */
  line: string | null;
  /** 面积 path（每段独立闭合到底部）；没有可画线段时为 null。 */
  area: string | null;
  /** 连续数据段数（= path 里 M 的个数）。 */
  segments: number;
  /** 有效点数（单个孤立点也算，但画不成线段）。 */
  points: number;
}

function fixed(value: number): string {
  return value.toFixed(2);
}

/**
 * 折线 + 面积几何。**缺口处抬笔**：每一段有效数据单独 `M` 起笔，
 * 不跨缺口连线、不插值；孤立点没有线段，但计入 `points`。
 */
export function latencyGeometry(
  values: readonly (number | null | undefined)[],
  top: number,
): LatencyGeometry {
  const length = values.length;
  if (length === 0) {
    return { line: null, area: null, segments: 0, points: 0 };
  }
  const readings = values.map(validLatency);
  const x = (index: number): number =>
    length <= 1 ? 50 : (index / (length - 1)) * 100;

  const lineParts: string[] = [];
  const areaParts: string[] = [];
  let segments = 0;
  let points = 0;
  let index = 0;

  while (index < length) {
    if (readings[index] === null) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < length && readings[end] !== null) end += 1;
    points += end - index;

    if (end - index >= 2) {
      segments += 1;
      let line = `M${fixed(x(index))} ${fixed(latencyY(readings[index] as number, top))}`;
      let area = `M${fixed(x(index))} ${fixed(LATENCY_Y_BOTTOM)} L${fixed(x(index))} ${fixed(latencyY(readings[index] as number, top))}`;
      for (let offset = index + 1; offset < end; offset += 1) {
        const point = `${fixed(x(offset))} ${fixed(latencyY(readings[offset] as number, top))}`;
        line += ` L${point}`;
        area += ` L${point}`;
      }
      const lastX = fixed(x(end - 1));
      area += ` L${lastX} ${fixed(LATENCY_Y_BOTTOM)} Z`;
      lineParts.push(line);
      areaParts.push(area);
    }

    index = end;
  }

  return {
    line: lineParts.length > 0 ? lineParts.join(" ") : null,
    area: areaParts.length > 0 ? areaParts.join(" ") : null,
    segments,
    points,
  };
}
