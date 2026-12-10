import type { PublicMetrics24h } from "./api.ts";
import { countAxis } from "./chartAxis.ts";
import {
  latencyGeometry,
  latencyTickIndices,
  type LatencyGeometry,
} from "./latencyChart.ts";

/**
 * 公开详情「资源趋势」卡的纯逻辑：Tab 可用性、按 Tab 取值、摘要与 SVG 几何。
 *
 * 数据来自详情接口的 `metrics_24h`（288 个 5 分钟桶，数组与 `t` 按下标对齐）。
 * 三条不变量与延迟图一致：
 *
 * - **null 是缺口，不是 0**：该桶没有采样。折线与面积在缺口处抬笔断开；
 *   摘要的「当前」只在**最后一个**桶有效时给值，不拿更早的读数冒充当前；
 * - **0 是有效读数**：CPU 确实空闲、连接数确实为 0 时画在 0 基线上，摘要写 0；
 * - **空数组不画假线**：整条序列为空或全是 null 时返回空态，坐标轴也不画；
 * - **覆盖率感知**：有效桶 / 总桶 < 10% 进入积累档，10%–90% 稀疏档，
 *   > 90% 才是完整曲线；连接 Tab 的有效桶取两条线的并集，不是把点数相加。
 *
 * 纯函数，不依赖 React / DOM / i18n，`node --test` 可直接覆盖。
 */

/** CPU / 内存 / 硬盘三个始终存在的 Tab。 */
export const RESOURCE_PERCENT_TABS = ["cpu", "memory", "disk"] as const;

/** 连接 / 进程是可选 Tab：只有后端返回了两条数组才出现。 */
export type ResourceTabKey = (typeof RESOURCE_PERCENT_TABS)[number] | "conn";

export type ResourceLineKey = ResourceTabKey | "process";

/**
 * 覆盖率分档：
 *
 * - `accumulating`：有效桶 < 10%，只显示积累状态，不画坐标轴 / 大图；
 * - `sparse`：10%–90%，画图但孤立点只画点、缺口不连线；
 * - `full`：> 90%，按正常曲线画。
 */
export type ResourceCoverageTier = "accumulating" | "sparse" | "full";

/** 低于该比例（严格小于）只显示积累状态。 */
export const RESOURCE_ACCUMULATING_BELOW = 0.1;
/** 不高于该比例仍算稀疏档；超过才进入完整曲线。 */
export const RESOURCE_SPARSE_THROUGH = 0.9;

export interface MetricSummary {
  /** 最后一个桶的读数；该桶是缺口时为 null。 */
  current: number | null;
  /** 所有有效读数的算术平均；没有有效读数时为 null。 */
  average: number | null;
  /** 所有有效读数的最大值；没有有效读数时为 null。 */
  peak: number | null;
}

/** 某个有效读数及其在数组里的位置；`time` 是该桶时间，缺失时为 null。 */
export interface ResourceSample {
  value: number;
  index: number;
  time: number | null;
}

/** 一个 Tab 的覆盖率读数：有效桶 / 总桶，以及首末有效时间。 */
export interface ResourceCoverage {
  tier: ResourceCoverageTier;
  /** 至少一条线有有效读数的桶数（连接 Tab 取并集，不把两条线相加）。 */
  covered: number;
  /** 当前序列的总桶数。 */
  total: number;
  /** covered / total，0..1；空序列为 0。 */
  ratio: number;
  /** 首个带时间戳的有效桶时间；没有可用时间时为 null。 */
  firstTime: number | null;
  /** 最后一个带时间戳的有效桶时间；没有可用时间时为 null。 */
  lastTime: number | null;
}

export interface ResourceLine {
  key: ResourceLineKey;
  values: (number | null)[];
  samples: number;
  summary: MetricSummary;
  /** 该线最后一个有效读数；当前桶是缺口时用它显示「最后」。 */
  last: ResourceSample | null;
  geometry: LatencyGeometry;
}

export interface ResourceTrendData {
  tab: ResourceTabKey;
  /** 主序列在前；连接 Tab 是 [conn, process]。 */
  lines: ResourceLine[];
  /** 与主序列按下标对齐的桶时间；缺失 / 非法为 null。 */
  times: (number | null)[];
  /** 主序列长度（含缺口）。 */
  total: number;
  /** 有效读数个数（连接 Tab 为两条线之和）。 */
  samples: number;
  /** 覆盖率分档与有效桶 / 总桶。 */
  coverage: ResourceCoverage;
  /** 全空 / 空数组：调用方画空态，不画坐标轴与假线。 */
  empty: boolean;
  /** 4 个时刻刻度下标；数组太短时自动去重。 */
  tickIndices: number[];
  /** 纵轴上界：百分比固定 100，连接 / 进程按数据取整齐上界。 */
  axisTop: number;
  /** 从下到上的 3 档纵轴刻度。 */
  yTicks: [number, number, number];
  /** 内存 / 硬盘在当前桶的 used/total；缺失时为 null。 */
  pair: { used: number; total: number } | null;
}

/** 非负有限数才有效；null / 负数 / NaN / Infinity 都是「没有数据」。 */
export function metricNumber(
  value: number | null | undefined,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

/** CPU 使用率夹到 0..100；0 是有效读数。 */
export function metricPercent(
  value: number | null | undefined,
): number | null {
  const number = metricNumber(value);
  return number === null ? null : Math.min(100, number);
}

/**
 * 已用 / 总量 → 0..100；任一侧缺失、总量非正数或脏数据返回 null。
 * 与运行环境卡片共用同一口径，避免趋势图和圆环显示不同的百分比。
 */
export function usedPercent(
  used: number | null | undefined,
  total: number | null | undefined,
): number | null {
  const usedBytes = metricNumber(used);
  const totalBytes = metricNumber(total);
  if (usedBytes === null || totalBytes === null || totalBytes <= 0) {
    return null;
  }
  return Math.min(100, (usedBytes / totalBytes) * 100);
}

/**
 * 覆盖率分档：严格小于 10% 为积累档，10%–90% 为稀疏档，超过 90% 为完整档。
 *
 * 非法比例（NaN / 负数）按「没有覆盖」处理，调用方看到的是积累状态而不是
 * 一条把 NaN 当 0 画出来的假曲线。
 */
export function coverageTier(ratio: number): ResourceCoverageTier {
  if (!Number.isFinite(ratio) || ratio < RESOURCE_ACCUMULATING_BELOW) {
    return "accumulating";
  }
  if (ratio <= RESOURCE_SPARSE_THROUGH) return "sparse";
  return "full";
}

/** 最后一个有效读数；全 null / 空数组返回 null。 */
export function lastValidSample(
  values: readonly (number | null | undefined)[],
  times: readonly (number | null | undefined)[] = [],
): ResourceSample | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = metricNumber(values[index]);
    if (value === null) continue;
    const time = times[index];
    return {
      value,
      index,
      time: typeof time === "number" && Number.isFinite(time) ? time : null,
    };
  }
  return null;
}

/**
 * 一个 Tab 的有效桶覆盖率。连接 / 进程两条线取**并集**：同一桶里任意一条线
 * 有读数就算该桶被覆盖，因此分母始终是总桶数，不会出现 2 × 288。
 *
 * 首末时间只取真正可用的时间戳：某个有效桶的 `t` 缺失时跳过它继续找，
 * 避免因为一个坏时间戳把整段区间判成未知。
 */
function coverageOf(
  lines: readonly (readonly (number | null)[])[],
  times: readonly (number | null)[],
): ResourceCoverage {
  const total = lines.reduce(
    (longest, values) => Math.max(longest, values.length),
    0,
  );
  let covered = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  for (let index = 0; index < total; index += 1) {
    const hit = lines.some((values) => metricNumber(values[index]) !== null);
    if (!hit) continue;
    covered += 1;
    const time = times[index];
    if (typeof time === "number" && Number.isFinite(time)) {
      if (firstTime === null) firstTime = time;
      lastTime = time;
    }
  }

  const ratio = total > 0 ? covered / total : 0;
  return {
    tier: coverageTier(ratio),
    covered,
    total,
    ratio,
    firstTime,
    lastTime,
  };
}

function rawArray(value: unknown): (number | null)[] {
  return Array.isArray(value) ? value.map(metricNumber) : [];
}

function percentArray(value: unknown): (number | null)[] {
  return Array.isArray(value) ? value.map(metricPercent) : [];
}

function pairPercentArray(used: unknown, total: unknown): (number | null)[] {
  const usedValues = rawArray(used);
  const totalValues = rawArray(total);
  return usedValues.map((value, index) =>
    usedPercent(value, totalValues[index]),
  );
}

function timesOf(metrics: PublicMetrics24h | null | undefined): (number | null)[] {
  if (!Array.isArray(metrics?.t)) return [];
  return metrics.t.map((value) =>
    typeof value === "number" && Number.isFinite(value) ? value : null,
  );
}

function summarize(values: readonly (number | null)[]): MetricSummary {
  const valid = values.filter((value): value is number => value !== null);
  return {
    // 「当前」严格取最后一个桶：缺口不能拿更早的读数补位。
    current: values.length > 0 ? (values[values.length - 1] ?? null) : null,
    average:
      valid.length > 0
        ? valid.reduce((sum, value) => sum + value, 0) / valid.length
        : null,
    peak: valid.length > 0 ? Math.max(...valid) : null,
  };
}

function resourceLine(
  key: ResourceLineKey,
  values: (number | null)[],
  times: (number | null)[],
  axisTop: number,
): ResourceLine {
  return {
    key,
    values,
    samples: values.reduce<number>(
      (count, value) => (value === null ? count : count + 1),
      0,
    ),
    summary: summarize(values),
    last: lastValidSample(values, times),
    geometry: latencyGeometry(values, axisTop),
  };
}

/**
 * 详情卡应渲染的 Tab：CPU / 内存 / 硬盘固定，连接 / 进程要求**两条数组
 * 都存在**（空数组也算存在，Tab 里显示空态；只有一条时不显示，避免半张图）。
 */
export function resourceTabs(
  metrics: PublicMetrics24h | null | undefined,
): ResourceTabKey[] {
  const tabs: ResourceTabKey[] = [...RESOURCE_PERCENT_TABS];
  if (
    Array.isArray(metrics?.conn_count) &&
    Array.isArray(metrics?.process_count)
  ) {
    tabs.push("conn");
  }
  return tabs;
}

function maxAcross(values: readonly (number | null)[]): number | null {
  let max: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    max = max === null ? value : Math.max(max, value);
  }
  return max;
}

/**
 * 把一个 Tab 的 `metrics_24h` 数据归整成折线、摘要与坐标轴。
 *
 * 调用方已确认 `metrics_24h` 非 null；字段缺失 / 空数组时返回 `empty = true`。
 */
export function resourceTrendData(
  metrics: PublicMetrics24h | null | undefined,
  tab: ResourceTabKey,
): ResourceTrendData {
  const times = timesOf(metrics);

  if (tab === "conn") {
    const conn = rawArray(metrics?.conn_count);
    const process = rawArray(metrics?.process_count);
    const peak = maxAcross([...conn, ...process]);
    const axis = countAxis(peak);
    const lines = [
      resourceLine("conn", conn, times, axis.top),
      resourceLine("process", process, times, axis.top),
    ];
    const coverage = coverageOf(
      lines.map((line) => line.values),
      times,
    );
    return {
      tab,
      lines,
      times,
      total: coverage.total,
      samples: lines.reduce((sum, line) => sum + line.samples, 0),
      coverage,
      empty: coverage.total === 0 || lines.every((line) => line.samples === 0),
      tickIndices: latencyTickIndices(coverage.total),
      axisTop: axis.top,
      yTicks: axis.ticks,
      pair: null,
    };
  }

  let values: (number | null)[];
  if (tab === "memory") {
    values = pairPercentArray(metrics?.mem_used, metrics?.mem_total);
  } else if (tab === "disk") {
    values = pairPercentArray(metrics?.disk_used, metrics?.disk_total);
  } else {
    values = percentArray(metrics?.cpu_percent);
  }

  const line = resourceLine(tab, values, times, 100);
  const coverage = coverageOf([values], times);
  const last = values.length - 1;
  const currentUsed =
    tab === "memory"
      ? rawArray(metrics?.mem_used)[last]
      : tab === "disk"
        ? rawArray(metrics?.disk_used)[last]
        : null;
  const currentTotal =
    tab === "memory"
      ? rawArray(metrics?.mem_total)[last]
      : tab === "disk"
        ? rawArray(metrics?.disk_total)[last]
        : null;
  const pair =
    tab !== "cpu" &&
    values[last] !== null &&
    currentUsed !== null &&
    currentUsed !== undefined &&
    currentTotal !== null &&
    currentTotal !== undefined &&
    currentTotal > 0
      ? { used: currentUsed, total: currentTotal }
      : null;

  return {
    tab,
    lines: [line],
    times,
    total: coverage.total,
    samples: line.samples,
    coverage,
    empty: coverage.total === 0 || line.samples === 0,
    tickIndices: latencyTickIndices(coverage.total),
    axisTop: 100,
    yTicks: [0, 50, 100],
    pair,
  };
}

/** 摘要数字：整数百分比 / 计数；缺口写 —，0 照常显示 0。 */
export function metricDisplay(value: number | null): string {
  return value === null ? "—" : String(Math.round(value));
}

/** 单个有效点（左右都是缺口）的下标：画成点，不连成假线。 */
export function isolatedIndices(
  values: readonly (number | null)[],
): number[] {
  const indices: number[] = [];
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === null) continue;
    const before = index === 0 ? null : values[index - 1];
    const after = index === values.length - 1 ? null : values[index + 1];
    if (before === null && after === null) indices.push(index);
  }
  return indices;
}
