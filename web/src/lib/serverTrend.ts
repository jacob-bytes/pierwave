/**
 * 管理端「服务器趋势」抽屉的纯逻辑：range / 序列对齐 / 空值语义 / 坐标轴 /
 * 折线几何 / 时间刻度 / 摘要统计。
 *
 * 数据来自 `GET /api/v1/servers/{id}/metrics?range=…`。后端保证 11 条数组
 * 与 `t` 等长；这里仍逐项校验，旧后端缺字段时按空数组处理，绝不把
 * `undefined` 当成 0：
 *
 * - **null 是缺口**：该时间桶没有采样。折线抬笔断开，不插值；
 * - **0 是有效读数**：真实的 0% / 0 B/s / 0 个连接照常画线、进摘要；
 * - **内存 / 硬盘百分比逐桶计算**：`used / total` 用同一时间桶的两个值，
 *   总量缺失或为 0 时该点为 null，不拿全局总量顶替；
 * - **时间轴统一**：x 位置只依赖下标（与 `t` 对齐），所有 tab 共用同一条
 *   时间轴，切 tab 不会让曲线左右平移。
 *
 * 纯函数，不依赖 React / DOM / i18n，`node --test` 可直接覆盖。
 */

import type { ServerMetrics } from "./api.ts";
import { niceStep } from "./chartAxis.ts";
import { memoryPercent } from "./serverMetrics.ts";

/** 后端支持的时间范围，顺序即 UI 顺序。 */
export const METRIC_RANGES = ["1h", "24h", "7d", "30d", "90d"] as const;
export type MetricRange = (typeof METRIC_RANGES)[number];
export const DEFAULT_METRIC_RANGE: MetricRange = "24h";

/** 抽屉里的五个 tab；CPU 之外都只有一张图。 */
export const TREND_TABS = [
  "cpu",
  "memory",
  "network",
  "disk",
  "connections",
] as const;
export type TrendTab = (typeof TREND_TABS)[number];

export type TrendLineKey =
  | "cpu"
  | "load"
  | "memory"
  | "disk"
  | "rx"
  | "tx"
  | "connections"
  | "process";

export type TrendAxisUnit = "percent" | "rate" | "load" | "count";

/** 图表纵轴：上界 + 3–4 档刻度 + 单位。 */
export interface TrendAxis {
  top: number;
  ticks: number[];
  unit: TrendAxisUnit;
}

export interface TrendLine {
  key: TrendLineKey;
  /** 与 `t` 按下标对齐；null = 该桶没有采样。 */
  values: (number | null)[];
  tone: "primary" | "muted";
  /** 次要线用虚线区分，不只靠颜色（色觉差异也能读）。 */
  dashed?: boolean;
  /** 主序列可填面积；双线图不填，避免两条半透明色块糊在一起。 */
  area?: boolean;
}

export interface TrendChartSpec {
  key: "main" | "load";
  /** mini 用于 CPU tab 的第二行负载小图。 */
  variant: "main" | "mini";
  /** 只有最下面那张图画时间刻度，两张图共用同一条时间轴。 */
  showTimeAxis: boolean;
  axis: TrendAxis;
  lines: TrendLine[];
}

export type TrendStatKey =
  | "current"
  | "mean"
  | "peak"
  | "currentRx"
  | "currentTx"
  | "peakRx"
  | "peakTx"
  | "currentConn"
  | "currentProcess"
  | "peakConn"
  | "peakProcess";

export type TrendStatUnit = "percent" | "rate" | "count";

export interface TrendStat {
  key: TrendStatKey;
  value: number | null;
  unit: TrendStatUnit;
}

export interface TrendPanel {
  tab: TrendTab;
  charts: TrendChartSpec[];
  stats: TrendStat[];
  /** 内存 / 硬盘的「当前 used / total」；其它 tab 为 null。 */
  foot: { used: number | null; total: number | null } | null;
  samples: { valid: number; total: number };
  /** 当前 tab 的所有序列都没有一个有效读数。 */
  empty: boolean;
}

export function isMetricRange(value: unknown): value is MetricRange {
  return (
    typeof value === "string" &&
    (METRIC_RANGES as readonly string[]).includes(value)
  );
}

/** `GET /api/v1/servers/{id}/metrics?range=…`，参数编码集中在这里。 */
export function serverMetricsPath(
  serverId: string,
  range: MetricRange,
): string {
  return `/api/v1/servers/${encodeURIComponent(serverId)}/metrics?range=${encodeURIComponent(range)}`;
}

/* ------------------------------------------------------------------ */
/* 序列对齐                                                            */
/* ------------------------------------------------------------------ */

/** null / 负数 / 非有限数 = 没有数据；0 是合法读数。 */
export function metricValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * CPU 契约是 0–100；负数 / 越界脏数据夹回范围内（与公开页 `cpuPercent`
 * 一致），非数字 / 非有限数仍是 null。0 是有效读数。
 */
export function percentValue(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

function readArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 时间戳数组：非法项保留为 null，下标位置不压缩。 */
export function metricTimes(times: unknown): (number | null)[] {
  return readArray(times).map((ts) =>
    typeof ts === "number" && Number.isFinite(ts) ? ts : null,
  );
}

/** 把一条数值数组映射到时间轴长度；缺项 / 脏值补 null。 */
export function alignedSeries(
  times: readonly (number | null)[],
  values: unknown,
): (number | null)[] {
  const source = readArray(values);
  return times.map((_, index) => metricValue(source[index]));
}

/** CPU 序列：负数按 0 处理，其它非数字仍是缺口。 */
export function cpuSeries(
  times: readonly (number | null)[],
  values: unknown,
): (number | null)[] {
  const source = readArray(values);
  return times.map((_, index) => percentValue(source[index]));
}

/** `used / total` 逐桶取百分比；任一缺失或 total<=0 时该点为 null。 */
export function percentSeries(
  times: readonly (number | null)[],
  used: unknown,
  total: unknown,
): (number | null)[] {
  const usedValues = readArray(used);
  const totalValues = readArray(total);
  return times.map((_, index) =>
    memoryPercent(
      metricValue(usedValues[index]),
      metricValue(totalValues[index]),
    ),
  );
}

/** 最后一个 used/total 都有效的桶，用于「已用 / 总量」摘要。 */
export function lastBytePair(
  times: readonly (number | null)[],
  used: unknown,
  total: unknown,
): { used: number | null; total: number | null } | null {
  const usedValues = readArray(used);
  const totalValues = readArray(total);
  for (let index = times.length - 1; index >= 0; index -= 1) {
    const usedValue = metricValue(usedValues[index]);
    const totalValue = metricValue(totalValues[index]);
    if (usedValue === null || totalValue === null || totalValue <= 0) continue;
    return { used: usedValue, total: totalValue };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 统计与坐标轴                                                         */
/* ------------------------------------------------------------------ */

export interface SeriesStats {
  /**
   * 严格取时间序最后一个桶的读数；最后一个是缺口时为 null。
   * 与公开端资源趋势的「当前」同一口径，不拿更早的有效读数补位。
   */
  current: number | null;
  mean: number | null;
  peak: number | null;
  samples: number;
}

export function seriesStats(
  values: readonly (number | null | undefined)[],
): SeriesStats {
  let peak: number | null = null;
  let sum = 0;
  let samples = 0;

  for (const raw of values) {
    const value = metricValue(raw);
    if (value === null) continue;
    samples += 1;
    sum += value;
    peak = peak === null ? value : Math.max(peak, value);
  }

  return {
    current:
      values.length === 0 ? null : metricValue(values[values.length - 1]),
    mean: samples === 0 ? null : sum / samples,
    peak,
    samples,
  };
}

/** 一条序列里的最大值；没有有效读数返回 null。 */
export function seriesMax(
  values: readonly (number | null | undefined)[],
): number | null {
  let max: number | null = null;
  for (const raw of values) {
    const value = metricValue(raw);
    if (value === null) continue;
    max = max === null ? value : Math.max(max, value);
  }
  return max;
}

/** 百分比图固定 0–100，3 档刻度；0 基线始终存在。 */
export function percentAxis(): TrendAxis {
  return { top: 100, ticks: [0, 50, 100], unit: "percent" };
}

function roundTo(value: number, digits = 10): number {
  return Number(value.toFixed(digits));
}

/**
 * 速率 / 负载 / 计数的纵轴：0 起，3–4 档。
 *
 * 步长先按「目标 3 个区间」取整齐值（1 / 2 / 2.5 / 5 × 10^n），再用它
 * 向上取到覆盖数据的上界。这样 100 会得到 0/50/100（而不是 0/100/200），
 * 105 得到 0/50/100/150，最多 4 档；计数轴步长至少为 1，刻度不会出现
 * 0.5 个连接。
 */
export function valueAxis(
  unit: Exclude<TrendAxisUnit, "percent">,
  max: number | null,
): TrendAxis {
  if (unit === "rate") return rateAxis(max);

  const value = metricValue(max);
  if (value === null || value <= 0) {
    return unit === "count"
      ? { top: 2, ticks: [0, 1, 2], unit }
      : { top: 1, ticks: [0, 0.5, 1], unit };
  }

  const rawStep = (value * 1.05) / 3;
  let step = niceStep(rawStep);
  if (!(step > 0) || !Number.isFinite(step)) step = value / 3;
  if (unit === "count") step = Math.max(1, Math.ceil(step));

  let intervals = Math.max(1, Math.ceil(value / step - 1e-9));
  let top = roundTo(intervals * step);
  if (unit === "count" && top < 2) {
    intervals = 2;
    top = 2;
  }

  const ticks = Array.from({ length: intervals + 1 }, (_, index) =>
    roundTo(index * step),
  );
  return { top, ticks, unit };
}

/**
 * 速率轴按 1024 进制取整：先在 KiB / MiB / GiB 单位内取整齐步长，再换算
 * 回 B/s。这样刻度是 `0 / 500K / 1000K` 或 `0 / 1M / 2M`，而不是
 * `488.3K / 976.6K` 这种被 1000 进制和 1024 进制夹出来的小数。
 */
export function rateAxis(max: number | null): TrendAxis {
  const value = metricValue(max);
  if (value === null || value <= 0) {
    return { top: 2, ticks: [0, 1, 2], unit: "rate" };
  }

  const first = Math.min(
    4,
    Math.floor(Math.log(value) / Math.log(1024)),
  );

  // 若在 KiB 单位内上界刚好是 1000K，换算到下一档重新取步长，
  // 得到 `0 / 512K / 1M` 而不是 `0 / 500K / 1000K`。
  for (let exponent = first; exponent <= 4; exponent += 1) {
    const base = 1024 ** exponent;
    const display = value / base;
    let step = niceStep((display * 1.05) / 3);
    if (!(step > 0) || !Number.isFinite(step)) step = display / 3;
    const intervals = Math.max(1, Math.ceil(display / step - 1e-9));
    const topDisplay = intervals * step;
    if (exponent === 4 || topDisplay < 1000) {
      const ticks = Array.from({ length: intervals + 1 }, (_, index) =>
        roundTo(index * step * base),
      );
      return { top: ticks[ticks.length - 1], ticks, unit: "rate" };
    }
  }

  return { top: 1, ticks: [0, 0.5, 1], unit: "rate" };
}

function trimNumber(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  return fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
}

/** 速率轴刻度：1024 进制压缩成 `1.5M` / `512K`，单位由图表图例标注。 */
export function formatRateAxis(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const absolute = Math.abs(value);
  if (absolute < 1) return trimNumber(value, 2);
  if (absolute >= 1024 ** 4) return `${trimNumber(value / 1024 ** 4, 1)}T`;
  if (absolute >= 1024 ** 3) return `${trimNumber(value / 1024 ** 3, 1)}G`;
  if (absolute >= 1024 ** 2) return `${trimNumber(value / 1024 ** 2, 1)}M`;
  if (absolute >= 1024) return `${trimNumber(value / 1024, 1)}K`;
  return trimNumber(value, absolute >= 10 ? 0 : 1);
}

/** 纵轴刻度文案；0 就是 `0`，不会被写成空串。 */
export function formatAxisTick(
  value: number,
  unit: TrendAxisUnit,
): string {
  if (!Number.isFinite(value)) return "—";
  if (unit === "percent") return `${Math.round(value)}%`;
  if (unit === "count") return String(Math.round(value));
  if (unit === "load") return trimNumber(value, 2);
  return formatRateAxis(value);
}

/* ------------------------------------------------------------------ */
/* 折线几何（0..100 viewBox，百分比坐标）                                */
/* ------------------------------------------------------------------ */

export const TREND_Y_TOP = 4;
export const TREND_Y_BOTTOM = 96;

export interface TrendPoint {
  index: number;
  value: number;
  x: number;
  y: number;
}

export interface TrendGeometry {
  /** 折线 path；没有连续两个有效点时为 null。 */
  line: string | null;
  /** 面积 path，每段独立闭合到底部；没有可画线段时为 null。 */
  area: string | null;
  /** 连续数据段数（= path 里 M 的个数）。 */
  segments: number;
  /** 前后都是缺口 / 总长为 1 的孤立点，画成圆点。 */
  isolated: TrendPoint[];
  /** 最后一个有效点，用于末端圆点；没有数据时为 null。 */
  last: TrendPoint | null;
}

function fixed(value: number): string {
  return value.toFixed(2);
}

/** 值 → 纵坐标（0..100）；越界值夹在轴内，不产生 NaN。 */
export function trendY(value: number, axis: TrendAxis): number {
  const top = Number.isFinite(axis.top) && axis.top > 0 ? axis.top : 1;
  const ratio = Math.min(1, Math.max(0, value / top));
  return TREND_Y_TOP + (1 - ratio) * (TREND_Y_BOTTOM - TREND_Y_TOP);
}

/** 下标 → 横坐标（0..100）；单点居中，不与左边缘重叠。 */
export function trendX(index: number, length: number): number {
  if (length <= 1) return 50;
  return (index / (length - 1)) * 100;
}

/**
 * 折线 / 面积几何。**缺口处抬笔**：每段连续有效数据单独 `M` 起笔，
 * 不跨缺口连线、不插值；孤立点没有线段，但保留坐标画圆点。
 */
export function trendGeometry(
  values: readonly (number | null | undefined)[],
  axis: TrendAxis,
): TrendGeometry {
  const length = values.length;
  const readings = values.map((value) => metricValue(value));
  const lineParts: string[] = [];
  const areaParts: string[] = [];
  const isolated: TrendPoint[] = [];
  let segments = 0;
  let last: TrendPoint | null = null;

  let index = 0;
  while (index < length) {
    if (readings[index] === null) {
      index += 1;
      continue;
    }

    let end = index;
    while (end < length && readings[end] !== null) end += 1;

    const start = {
      index,
      value: readings[index] as number,
      x: trendX(index, length),
      y: trendY(readings[index] as number, axis),
    };
    const endPoint = {
      index: end - 1,
      value: readings[end - 1] as number,
      x: trendX(end - 1, length),
      y: trendY(readings[end - 1] as number, axis),
    };
    last = endPoint;

    if (end - index === 1) {
      isolated.push(start);
    } else {
      segments += 1;
      let line = `M${fixed(start.x)} ${fixed(start.y)}`;
      let area = `M${fixed(start.x)} ${fixed(TREND_Y_BOTTOM)} L${fixed(start.x)} ${fixed(start.y)}`;
      for (let offset = index + 1; offset < end; offset += 1) {
        const point = `L${fixed(trendX(offset, length))} ${fixed(
          trendY(readings[offset] as number, axis),
        )}`;
        line += ` ${point}`;
        area += ` ${point}`;
      }
      area += ` L${fixed(endPoint.x)} ${fixed(TREND_Y_BOTTOM)} Z`;
      lineParts.push(line);
      areaParts.push(area);
    }

    index = end;
  }

  return {
    line: lineParts.length > 0 ? lineParts.join(" ") : null,
    area: areaParts.length > 0 ? areaParts.join(" ") : null,
    segments,
    isolated,
    last,
  };
}

/* ------------------------------------------------------------------ */
/* 时间刻度（UTC+8，与项目其它时间轴一致）                              */
/* ------------------------------------------------------------------ */

export interface TrendTimeTick {
  index: number;
  ts: number | null;
  label: string;
}

const UTC8_OFFSET_SECONDS = 8 * 3_600;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function utc8(ts: number): Date {
  return new Date((ts + UTC8_OFFSET_SECONDS) * 1_000);
}

/** 1h / 24h 用钟点，7d 以上用月日；业务时区固定 UTC+8。 */
export function formatTrendTick(ts: number | null, range: MetricRange): string {
  if (ts === null || !Number.isFinite(ts)) return "—";
  const date = utc8(ts);
  if (Number.isNaN(date.getTime())) return "—";
  if (range === "1h" || range === "24h") {
    return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
  }
  return `${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`;
}

/**
 * 时间轴刻度：等距取 `count` 个下标（含首尾），标签按 range 选钟点 / 月日。
 * 下标只依赖数组长度，所以五个 tab 的刻度位置完全一致。
 */
export function trendTimeTicks(
  times: readonly (number | null)[],
  range: MetricRange,
  count = 5,
): TrendTimeTick[] {
  const length = times.length;
  if (length === 0) return [];
  const wanted = Math.max(2, Math.min(5, Math.floor(count)));
  const ticks: TrendTimeTick[] = [];
  for (let slot = 0; slot < wanted; slot += 1) {
    const index =
      length === 1
        ? 0
        : Math.round((slot * (length - 1)) / (wanted - 1));
    if (ticks.some((tick) => tick.index === index)) continue;
    const ts = times[index] ?? null;
    ticks.push({ index, ts, label: formatTrendTick(ts, range) });
  }
  return ticks;
}

/* ------------------------------------------------------------------ */
/* Tab → 图表                                                          */
/* ------------------------------------------------------------------ */

function percentStats(values: readonly (number | null)[]): TrendStat[] {
  const stats = seriesStats(values);
  return [
    { key: "current", value: stats.current, unit: "percent" },
    { key: "mean", value: stats.mean, unit: "percent" },
    { key: "peak", value: stats.peak, unit: "percent" },
  ];
}

/** 单条序列的采样数：缺口按 null 计，真实 0 计入 valid。 */
function sampleCount(values: readonly (number | null)[]) {
  let valid = 0;
  for (const value of values) {
    if (metricValue(value) !== null) valid += 1;
  }
  return { valid, total: values.length };
}

/**
 * 同一张图里多条序列的采样数：某个桶只要任一序列有效就算一个采样。
 * 主序列全 null、次序列有数据时（网络 tx-only、连接 process-only），
 * 不能报 0 / N 个采样，更不能据此把整个 tab 判成空态。
 */
function combinedSampleCount(
  ...series: (readonly (number | null)[])[]
) {
  const total = Math.max(0, ...series.map((values) => values.length));
  let valid = 0;
  for (let index = 0; index < total; index += 1) {
    if (series.some((values) => metricValue(values[index]) !== null)) {
      valid += 1;
    }
  }
  return { valid, total };
}

function panel(
  tab: TrendTab,
  charts: TrendChartSpec[],
  stats: TrendStat[],
  options: {
    foot?: { used: number | null; total: number | null } | null;
    samples: { valid: number; total: number };
  },
): TrendPanel {
  return {
    tab,
    charts,
    stats,
    foot: options.foot ?? null,
    samples: options.samples,
    empty: options.samples.valid === 0,
  };
}

/**
 * 把一次 metrics 响应投影成某个 tab 的图表 + 摘要。
 *
 * **一次请求喂五个 tab**：无论切到哪个 tab 都从同一份 `data` 取数，
 * 不会因为切 tab 再发请求；只有 range 变化才会换一份响应。
 */
export function buildTrendPanel(
  data: ServerMetrics | null | undefined,
  tab: TrendTab,
): TrendPanel {
  const times = metricTimes(data?.t);

  if (tab === "cpu") {
    const cpu = cpuSeries(times, data?.cpu_percent);
    const load = alignedSeries(times, data?.load1);
    const charts: TrendChartSpec[] = [
      {
        key: "main",
        variant: "main",
        showTimeAxis: false,
        axis: percentAxis(),
        lines: [{ key: "cpu", values: cpu, tone: "primary", area: true }],
      },
      {
        key: "load",
        variant: "mini",
        showTimeAxis: true,
        axis: valueAxis("load", seriesMax(load)),
        lines: [
          { key: "load", values: load, tone: "muted", dashed: true },
        ],
      },
    ];
    return panel("cpu", charts, percentStats(cpu), {
      samples: combinedSampleCount(cpu, load),
    });
  }

  if (tab === "memory" || tab === "disk") {
    const used = tab === "memory" ? data?.mem_used : data?.disk_used;
    const total = tab === "memory" ? data?.mem_total : data?.disk_total;
    const values = percentSeries(times, used, total);
    const charts: TrendChartSpec[] = [
      {
        key: "main",
        variant: "main",
        showTimeAxis: true,
        axis: percentAxis(),
        lines: [
          {
            key: tab,
            values,
            tone: "primary",
            area: true,
          },
        ],
      },
    ];
    return panel(tab, charts, percentStats(values), {
      foot: lastBytePair(times, used, total),
      samples: sampleCount(values),
    });
  }

  if (tab === "network") {
    const rx = alignedSeries(times, data?.rx_bps);
    const tx = alignedSeries(times, data?.tx_bps);
    const charts: TrendChartSpec[] = [
      {
        key: "main",
        variant: "main",
        showTimeAxis: true,
        axis: valueAxis("rate", seriesMax([...rx, ...tx])),
        lines: [
          { key: "rx", values: rx, tone: "primary" },
          { key: "tx", values: tx, tone: "muted", dashed: true },
        ],
      },
    ];
    const rxStats = seriesStats(rx);
    const txStats = seriesStats(tx);
    return panel(
      "network",
      charts,
      [
        { key: "currentRx", value: rxStats.current, unit: "rate" },
        { key: "currentTx", value: txStats.current, unit: "rate" },
        { key: "peakRx", value: rxStats.peak, unit: "rate" },
        { key: "peakTx", value: txStats.peak, unit: "rate" },
      ],
      { samples: combinedSampleCount(rx, tx) },
    );
  }

  const connections = alignedSeries(times, data?.conn_count);
  const processes = alignedSeries(times, data?.process_count);
  const charts: TrendChartSpec[] = [
    {
      key: "main",
      variant: "main",
      showTimeAxis: true,
      axis: valueAxis("count", seriesMax([...connections, ...processes])),
      lines: [
        { key: "connections", values: connections, tone: "primary" },
        { key: "process", values: processes, tone: "muted", dashed: true },
      ],
    },
  ];
  const connectionStats = seriesStats(connections);
  const processStats = seriesStats(processes);
  return panel(
    "connections",
    charts,
    [
      { key: "currentConn", value: connectionStats.current, unit: "count" },
      { key: "currentProcess", value: processStats.current, unit: "count" },
      { key: "peakConn", value: connectionStats.peak, unit: "count" },
      { key: "peakProcess", value: processStats.peak, unit: "count" },
    ],
    { samples: combinedSampleCount(connections, processes) },
  );
}
