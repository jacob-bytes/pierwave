import type { PublicMetrics24h } from "./api.ts";
import { formatByteValue } from "./bytes.ts";
import { countAxis } from "./chartAxis.ts";
import {
  LATENCY_Y_BOTTOM,
  LATENCY_Y_TOP,
  latencyGeometry,
  latencyTickIndices,
  latencyY,
  type LatencyGeometry,
} from "./latencyChart.ts";

/**
 * 公开详情「资源趋势」的纯逻辑：多面板取值、纵轴、SVG 几何与覆盖率。
 *
 * 新布局（五张纵向面板）由文件下半部分的 `resourcePanels` 提供；上半部分
 * 单图 Tab 的 `resourceTabs` / `resourceTrendData` 是上一版验收过的口径，
 * 保留给既有测试与兼容调用（同一套 null / 0 / 覆盖率规则）。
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

/* ------------------------------------------------------------------ */
/* 多面板：CPU / 内存 / 硬盘 / 网络速率 / 连接与进程                    */
/* ------------------------------------------------------------------ */

/**
 * 公开详情把原来的单图 Tab 拆成五张纵向面板：
 *
 * 1. CPU 与负载（双轴：CPU% 左、load1 右）；
 * 2. 内存（0–total 字节轴，面积是已用字节）；
 * 3. 硬盘（同上）；
 * 4. 网络速率（↓/↑ 两条面积 + 线；速率跨数量级，走对数轴）；
 * 5. 连接与进程（双轴：连接数左、进程数右）。
 *
 * 与单图版本共享同一条数据纪律：
 *
 * - **null 是缺口**：折线 / 面积在缺口处抬笔断开，不插值、不连 0；
 * - **0 是有效读数**：CPU 空闲、连接数为 0 都照常画在基线上；
 * - **当前 / 最后采样**：面板头部读的是面板**最后一个画出来的点**，不是实时帧；
 *   当前桶是缺口时仍显示更早的最后有效值，并用 title / data-last-time 标出时间；
 * - **覆盖率按各自序列判断**：每张面板用自己的有效桶 / 总桶决定是否进入
 *   「数据积累中」，不再让 CPU 的覆盖率替内存 / 硬盘做决定；
 * - **x 轴共用同一组桶**：所有面板按 `t` 的下标对齐，缺失的数组补 null 而不是压缩；
 * - **y 轴 4 档**：每张图 4 个刻度、3 条水平虚线网格（基线不算网格）。
 *
 * 纯函数，不依赖 React / DOM / i18n，`node --test` 可直接覆盖。
 */

export type ResourcePanelKey =
  | "cpu"
  | "memory"
  | "disk"
  | "network"
  | "connProcess";

export type ResourceSeriesKey =
  | "cpu"
  | "load"
  | "memory"
  | "disk"
  | "rx"
  | "tx"
  | "conn"
  | "process";

export type ResourceAxisSide = "left" | "right";

/** 纵轴的量纲：百分比 / 负载（小数计数）/ 字节 / 速率 / 整数计数。 */
export type ResourceAxisKind = "percent" | "load" | "bytes" | "rate" | "count";

export interface ResourceAxisTick {
  value: number;
  label: string;
}

export interface ResourceAxis {
  kind: ResourceAxisKind;
  /** 线性轴为 0；对数轴为地板（1 KB/s）。 */
  bottom: number;
  top: number;
  log: boolean;
  /** 从下到上的 4 档刻度。 */
  ticks: ResourceAxisTick[];
}

export interface ResourcePanelLine {
  key: ResourceSeriesKey;
  side: ResourceAxisSide;
  /** 与 `times` 按下标对齐；null 是缺口。 */
  values: (number | null)[];
  samples: number;
  /** 最后一个有效读数（用于面板头部）。 */
  last: ResourceSample | null;
  geometry: LatencyGeometry;
}

/** 内存 / 硬盘在最后一个同时有 used + total 的桶上的读数。 */
export interface ResourcePair {
  used: number;
  total: number;
  index: number;
  /** 该桶时间；时间戳缺失时为 null。 */
  time: number | null;
}

export interface ResourcePanelData {
  key: ResourcePanelKey;
  lines: ResourcePanelLine[];
  /** 与面板所有线按下标对齐的桶时间。 */
  times: (number | null)[];
  /** 全窗口桶数（来自 `t` 与各数组的最大长度，所有面板相同）。 */
  total: number;
  /** 有效读数个数（双线面板为两条线之和）。 */
  samples: number;
  coverage: ResourceCoverage;
  empty: boolean;
  tickIndices: number[];
  left: ResourceAxis;
  right: ResourceAxis | null;
  /** 内存 / 硬盘：最后同时有效的 used / total；其余面板为 null。 */
  pair: ResourcePair | null;
  /** 内存 / 硬盘：最后一个有效 total（面板标题里的容量）；其余为 null。 */
  titleTotal: number | null;
}

/**
 * 对数速率轴的地板：1 KB/s。与参考项目一致 —— 对数轴没有 0，低于地板的读数
 * （包括 0）抬到地板再画；头部仍显示原值，所以「0 B/s」不会被说成「1 KB/s」。
 */
export const RATE_FLOOR = 1024;

const AXIS_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] as const;
const RATE_FLOOR_RUNG = 3;

/** 1024 进位的对数刻度：1 / 10 / 100 B/s，1 / 10 / 100 KB/s … */
function rateRung(index: number): number {
  return 1024 ** Math.floor(index / 3) * 10 ** (index % 3);
}

function roundSignificant(value: number, digits = 3): number {
  return Number(value.toPrecision(digits));
}

function axisLabelNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/** 负载刻度的读法：低于 1 保留两位小数，否则一位；0 就是 0。 */
function axisLabelLoad(value: number): string {
  if (value === 0) return "0";
  const digits = value < 1 ? 2 : 1;
  return value.toFixed(digits).replace(/\.?0+$/, "");
}

function axisLabel(kind: ResourceAxisKind, value: number): string {
  switch (kind) {
    case "percent":
      return `${axisLabelNumber(value)}%`;
    case "load":
      return axisLabelLoad(value);
    case "bytes":
      return formatByteValue(value);
    case "rate":
      return `${formatByteValue(value)}/s`;
    case "count":
      return String(Math.round(value));
    default:
      return String(value);
  }
}

/**
 * 零锚定线性轴的 4 档刻度。
 *
 * 前三个面板（CPU / 内存 / 硬盘）的顶端各不相同：CPU 用一个至少 4% 的整齐上界，
 * 内存 / 硬盘用容量本身（占用率才是要回答的问题）。这里的上界只负责「整齐」，
 * 不负责把数据压到顶。
 */
function linearAxis(
  kind: ResourceAxisKind,
  top: number,
  bottom = 0,
): ResourceAxis {
  const safeTop = Number.isFinite(top) && top > bottom ? top : bottom + 1;
  const ticks = Array.from({ length: 4 }, (_, index) => {
    const value =
      index === 3
        ? safeTop
        : bottom + ((safeTop - bottom) * index) / 3;
    return { value, label: axisLabel(kind, value) };
  });
  return { kind, bottom, top: safeTop, log: false, ticks };
}

/** 整齐上界：目标步长取 max/3，上界 = 步长 × 3（4 档刻度）。 */
function niceAxisTop(raw: number, floor: number, cap = Infinity): number {
  const target = Math.min(cap, Math.max(raw, floor)) / 3;
  if (!Number.isFinite(target) || target <= 0) return Math.max(3, floor);
  const exponent = Math.floor(Math.log10(target));
  const magnitude = 10 ** exponent;
  const normalized = target / magnitude;
  const rung =
    AXIS_LADDER.find((item) => item >= normalized * (1 - 1e-9)) ?? 10;
  return Math.min(cap, roundSignificant(rung * magnitude * 3, 12));
}

export function percentAxis(max: number | null): ResourceAxis {
  return linearAxis(
    "percent",
    niceAxisTop(max ?? 0, 4, 100),
  );
}

export function loadAxis(max: number | null): ResourceAxis {
  return linearAxis("load", niceAxisTop(max ?? 0, 0.25));
}

export function byteAxis(total: number | null): ResourceAxis {
  const top =
    typeof total === "number" && Number.isFinite(total) && total > 0
      ? total
      : 1;
  return linearAxis("bytes", top);
}

/** 连接 / 进程：整数刻度，上界取 3 的整数倍，保证 4 档都是整数。 */
export function resourceCountAxis(max: number | null): ResourceAxis {
  const value =
    typeof max === "number" && Number.isFinite(max) && max > 0
      ? Math.ceil(max)
      : 0;
  const top = Math.max(3, Math.ceil(value / 3) * 3);
  return linearAxis("count", top);
}

/**
 * 速率轴：对数，底部不为 0。
 *
 * 为什么不走线性轴：一台机器平时 0.2–0.7 KB/s、一次测速 20 MB/s，线性轴下
 * 平时那条线会贴着底；而速率本身跨 3–4 个数量级，对数轴让每个数量级占同样的高度。
 * 地板取 1 KB/s：低于它的读数（包括 0）抬到地板再画，头部仍读原值。
 * 顶端取 ≥ 数据最大值的 1024 进位对数档，4 档刻度在对数空间等距。
 */
export function rateAxis(low: number | null, high: number | null): ResourceAxis {
  const safeHigh =
    typeof high === "number" && Number.isFinite(high) && high > 0 ? high : 0;
  const safeLow =
    typeof low === "number" && Number.isFinite(low) && low > 0
      ? low
      : safeHigh;

  const lowest = Math.min(
    safeLow > 0 ? safeLow : RATE_FLOOR,
    safeHigh > 0 ? safeHigh : RATE_FLOOR,
  );
  let bottomIndex = RATE_FLOOR_RUNG;
  while (
    bottomIndex < RATE_FLOOR_RUNG + 12 &&
    rateRung(bottomIndex + 1) <= lowest
  ) {
    bottomIndex += 1;
  }

  let topIndex = Math.max(bottomIndex + 1, RATE_FLOOR_RUNG + 1);
  while (topIndex < RATE_FLOOR_RUNG + 12 && rateRung(topIndex) < safeHigh) {
    topIndex += 1;
  }

  const bottom = rateRung(bottomIndex);
  const top = rateRung(topIndex);
  const ticks = Array.from({ length: 4 }, (_, index) => {
    const value =
      index === 0
        ? bottom
        : index === 3
          ? top
          : roundSignificant(
              Math.exp(
                Math.log(bottom) +
                  ((Math.log(top) - Math.log(bottom)) * index) / 3,
              ),
            );
    return { value, label: axisLabel("rate", value) };
  });

  return { kind: "rate", bottom, top, log: true, ticks };
}

/** 数值 → viewBox 纵坐标（4..96）；对数轴按 log 映射，0 / 负值落在地板。 */
export function resourceY(value: number, axis: ResourceAxis): number {
  const top = axis.top > axis.bottom ? axis.top : axis.bottom + 1;
  if (axis.log) {
    const bottom = axis.bottom > 0 ? axis.bottom : 1;
    const clamped = Math.min(top, Math.max(bottom, value));
    const ratio =
      (Math.log(clamped) - Math.log(bottom)) /
      (Math.log(top) - Math.log(bottom));
    return LATENCY_Y_TOP + (1 - ratio) * (LATENCY_Y_BOTTOM - LATENCY_Y_TOP);
  }
  return latencyY(value, top);
}

/**
 * 折线 + 面积几何（与延迟图同一套「缺口抬笔」规则），y 由面板自己的轴决定。
 * 孤立点没有线段，但计入 `points`；面积每段单独闭合到底部。
 */
export function resourceGeometry(
  values: readonly (number | null | undefined)[],
  axis: ResourceAxis,
): LatencyGeometry {
  const length = values.length;
  if (length === 0) {
    return { line: null, area: null, segments: 0, points: 0 };
  }
  const readings = values.map(metricNumber);
  const x = (index: number): number =>
    length <= 1 ? 50 : (index / (length - 1)) * 100;
  const y = (value: number): number => resourceY(value, axis);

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
      let line = `M${x(index).toFixed(2)} ${y(readings[index] as number).toFixed(2)}`;
      let area = `M${x(index).toFixed(2)} ${LATENCY_Y_BOTTOM} L${x(index).toFixed(2)} ${y(readings[index] as number).toFixed(2)}`;
      for (let offset = index + 1; offset < end; offset += 1) {
        const point = `${x(offset).toFixed(2)} ${y(readings[offset] as number).toFixed(2)}`;
        line += ` L${point}`;
        area += ` L${point}`;
      }
      const lastX = x(end - 1).toFixed(2);
      area += ` L${lastX} ${LATENCY_Y_BOTTOM} Z`;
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

/** 头部读数：百分比最多一位小数，整数不带 `.0`。 */
export function percentReading(value: number | null): string {
  if (value === null) return "—";
  const rounded = Math.round(value * 10) / 10;
  return String(rounded);
}

/** 头部读数：负载小于 10 保留两位小数（0.03），否则一位。 */
export function loadReading(value: number | null): string {
  if (value === null) return "—";
  return value < 10 ? value.toFixed(2) : value.toFixed(1);
}

/** 头部读数：速率带 /s；0 是有效读数，写 0 B/s。 */
export function rateReading(value: number | null): string {
  if (value === null) return "—";
  return `${formatByteValue(value)}/s`;
}

/** 头部读数：计数取整（读数是均值，展示不需要小数）。 */
export function countReading(value: number | null): string {
  if (value === null) return "—";
  return String(Math.round(value));
}

/**
 * 某个时间点的单条序列读数（tooltip 行）。与头部读数同一套量纲：
 *
 * - CPU 百分比、负载小数、速率带 `/s`、连接 / 进程取整；
 * - 内存 / 硬盘画的是**已用字节**，不是百分比，所以写 `419 MB`；
 * - null 写 `—`，0 照常写 `0`（不把有效读数说成缺失）。
 */
export function resourceValueReading(
  key: ResourceSeriesKey,
  value: number | null,
): string {
  switch (key) {
    case "cpu":
      return value === null ? "—" : `${percentReading(value)}%`;
    case "load":
      return loadReading(value);
    case "memory":
    case "disk":
      return value === null ? "—" : formatByteValue(value);
    case "rx":
    case "tx":
      return rateReading(value);
    case "conn":
    case "process":
      return countReading(value);
  }
}

/** 头部读数：`419 MB / 960 MB`；任一侧缺失 / 容量非正数返回 null。 */
export function pairReading(
  used: number | null,
  total: number | null,
): string | null {
  if (
    used === null ||
    total === null ||
    !Number.isFinite(used) ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    return null;
  }
  return `${formatByteValue(used)} / ${formatByteValue(total)}`;
}

function minAcross(values: readonly (number | null)[]): number | null {
  let min: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    min = min === null ? value : Math.min(min, value);
  }
  return min;
}

function padTo(
  values: readonly (number | null)[],
  total: number,
): (number | null)[] {
  return Array.from({ length: total }, (_, index) =>
    metricNumber(values[index]),
  );
}

function bucketTotal(metrics: PublicMetrics24h | null | undefined): number {
  const arrays = [
    metrics?.t,
    metrics?.cpu_percent,
    metrics?.load1,
    metrics?.rx_bps,
    metrics?.tx_bps,
    metrics?.mem_used,
    metrics?.mem_total,
    metrics?.disk_used,
    metrics?.disk_total,
    metrics?.conn_count,
    metrics?.process_count,
  ];
  let total = 0;
  for (const array of arrays) {
    if (Array.isArray(array)) total = Math.max(total, array.length);
  }
  return total;
}

function panelTimes(
  metrics: PublicMetrics24h | null | undefined,
  total: number,
): (number | null)[] {
  const times = timesOf(metrics);
  return Array.from({ length: total }, (_, index) => times[index] ?? null);
}

function panelLine(
  key: ResourceSeriesKey,
  side: ResourceAxisSide,
  values: (number | null)[],
  axis: ResourceAxis,
  times: (number | null)[],
): ResourcePanelLine {
  let samples = 0;
  for (const value of values) {
    if (value !== null) samples += 1;
  }
  return {
    key,
    side,
    values,
    samples,
    last: lastValidSample(values, times),
    geometry: resourceGeometry(values, axis),
  };
}

function buildPanel(
  key: ResourcePanelKey,
  lines: ResourcePanelLine[],
  times: (number | null)[],
  total: number,
  left: ResourceAxis,
  right: ResourceAxis | null,
  pair: ResourcePair | null,
  titleTotal: number | null,
): ResourcePanelData {
  const coverage = coverageOf(
    lines.map((line) => line.values),
    times,
  );
  return {
    key,
    lines,
    times,
    total,
    samples: lines.reduce((sum, line) => sum + line.samples, 0),
    coverage,
    empty: total === 0 || lines.every((line) => line.samples === 0),
    tickIndices: latencyTickIndices(total),
    left,
    right,
    pair,
    titleTotal,
  };
}

/** 最后一个 > 0 的有效读数（容量为 0 / 缺失不算容量）。 */
function lastPositiveSample(
  values: readonly (number | null)[],
  times: readonly (number | null)[],
): ResourceSample | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = metricNumber(values[index]);
    if (value === null || value <= 0) continue;
    const time = times[index];
    return {
      value,
      index,
      time: typeof time === "number" && Number.isFinite(time) ? time : null,
    };
  }
  return null;
}

function lastPair(
  used: readonly (number | null)[],
  total: readonly (number | null)[],
  times: readonly (number | null)[],
): ResourcePair | null {
  for (let index = used.length - 1; index >= 0; index -= 1) {
    const usedValue = metricNumber(used[index]);
    const totalValue = metricNumber(total[index]);
    if (usedValue === null || totalValue === null || totalValue <= 0) {
      continue;
    }
    const time = times[index];
    return {
      used: usedValue,
      total: totalValue,
      index,
      time: typeof time === "number" && Number.isFinite(time) ? time : null,
    };
  }
  return null;
}

function memoryPanel(
  metrics: PublicMetrics24h | null | undefined,
  times: (number | null)[],
  total: number,
  key: "memory" | "disk",
): ResourcePanelData {
  const usedRaw = rawArray(
    key === "memory" ? metrics?.mem_used : metrics?.disk_used,
  );
  const totalRaw = rawArray(
    key === "memory" ? metrics?.mem_total : metrics?.disk_total,
  );
  const used = padTo(usedRaw, total);
  const totals = padTo(totalRaw, total);
  const totalCapacity = maxAcross(totals);
  // 容量全 0 / 全缺失时退回「窗口内已用最大值」，别把 used 夹成 0。
  const capacity =
    totalCapacity !== null && totalCapacity > 0
      ? totalCapacity
      : (maxAcross(used) ?? 1);
  // 脏数据（used > total）夹到容量，别让面积画出图外；头部仍读原值。
  const values = used.map((value) =>
    value === null ? null : Math.min(value, capacity),
  );
  const axis = byteAxis(capacity);
  const line = panelLine(key, "left", values, axis, times);
  return buildPanel(
    key,
    [line],
    times,
    total,
    axis,
    null,
    lastPair(used, totals, times),
    lastPositiveSample(totals, times)?.value ?? null,
  );
}

/**
 * 把详情接口的 `metrics_24h` 归整成五张纵向面板。
 *
 * - 面板顺序固定：CPU / 内存 / 硬盘 / 网络 / 连接与进程；
 * - 连接与进程：只有至少一条数组存在时才出现（与旧版 Tab 一致：开关关掉时
 *   后端整个键缺失，公开页不该凭空多出一张空图）；
 * - 其余面板始终存在：字段缺失时由面板自己显示空态，不伪造直线。
 */
export function resourcePanels(
  metrics: PublicMetrics24h | null | undefined,
): ResourcePanelData[] {
  const total = bucketTotal(metrics);
  const times = panelTimes(metrics, total);

  const cpuValues = padTo(rawArray(metrics?.cpu_percent), total);
  const cpu = percentAxis(maxAcross(cpuValues));
  const loadPresent = Array.isArray(metrics?.load1);
  const loadValues = padTo(rawArray(metrics?.load1), total);
  const load = loadPresent ? loadAxis(maxAcross(loadValues)) : null;
  const cpuLines = [panelLine("cpu", "left", cpuValues, cpu, times)];
  if (load !== null) {
    cpuLines.push(panelLine("load", "right", loadValues, load, times));
  }

  const rxPresent = Array.isArray(metrics?.rx_bps);
  const txPresent = Array.isArray(metrics?.tx_bps);
  const rxValues = padTo(rawArray(metrics?.rx_bps), total);
  const txValues = padTo(rawArray(metrics?.tx_bps), total);
  const rate = rateAxis(
    minAcross([...rxValues, ...txValues]),
    maxAcross([...rxValues, ...txValues]),
  );
  const networkLines: ResourcePanelLine[] = [];
  if (rxPresent) {
    networkLines.push(panelLine("rx", "left", rxValues, rate, times));
  }
  if (txPresent) {
    networkLines.push(panelLine("tx", "left", txValues, rate, times));
  }

  const connPresent = Array.isArray(metrics?.conn_count);
  const processPresent = Array.isArray(metrics?.process_count);
  const connValues = padTo(rawArray(metrics?.conn_count), total);
  const processValues = padTo(rawArray(metrics?.process_count), total);

  const panels: ResourcePanelData[] = [
    buildPanel(
      "cpu",
      cpuLines,
      times,
      total,
      cpu,
      load,
      null,
      null,
    ),
    memoryPanel(metrics, times, total, "memory"),
    memoryPanel(metrics, times, total, "disk"),
    buildPanel(
      "network",
      networkLines,
      times,
      total,
      rate,
      null,
      null,
      null,
    ),
  ];

  if (connPresent || processPresent) {
    const connAxis = resourceCountAxis(maxAcross(connValues));
    const processAxis = processPresent
      ? resourceCountAxis(maxAcross(processValues))
      : null;
    const lines: ResourcePanelLine[] = [];
    if (connPresent) {
      lines.push(panelLine("conn", "left", connValues, connAxis, times));
    }
    if (processPresent && processAxis !== null) {
      lines.push(panelLine("process", "right", processValues, processAxis, times));
    }
    panels.push(
      buildPanel(
        "connProcess",
        lines,
        times,
        total,
        connAxis,
        processAxis,
        null,
        null,
      ),
    );
  }

  return panels;
}
