/**
 * 用户门户「近 7 天用量」卡的纯展示逻辑：普通转发与转发链入口的两条日序列。
 *
 * 口径：
 * - 两条线统一用 `weighted`（计费口径），与卡头汇总、费用一致；`bytes` 只用来
 *   判断窗口内「是否真的没有流量」，不画线；
 * - 链入口只读 `chain_bytes` / `chain_weighted`。旧后端不返回这两列时按 0 处理，
 *   普通转发线照常画；
 * - 非负有限数以外的值（缺失 / NaN / Infinity / 负数）一律计 0，不让脏数据
 *   污染合计或把折线画成 NaN。
 *
 * 不依赖 React / DOM / i18n，`node --test` 可以直接 import。
 */
import {
  multiSparkGeometry,
  type MultiSparkSeriesGeometry,
} from "./sparkline.ts";

/** 卡片固定窗口（天），与 `GET /api/v1/me/forward-traffic?days=7` 对齐。 */
export const ME_FORWARD_CHAIN_DAYS = 7;

export interface ForwardChainDayLike {
  day?: string | null;
  bytes?: number | null;
  weighted?: number | null;
  chain_bytes?: number | null;
  chain_weighted?: number | null;
}

export interface ForwardChainTotals {
  forward: number;
  chain: number;
}

export interface ForwardChainSeries {
  /** 与输入等长、顺序不变；空 `day` 保留空串，由展示层回落。 */
  dates: string[];
  /** 普通转发每日计费值。 */
  forward: number[];
  /** 转发链入口每日计费值。 */
  chain: number[];
  /** 窗口计费合计（两段分开，不跨类型相加）。 */
  totals: ForwardChainTotals;
  /** 窗口原始字节合计，仅用于空态判定。 */
  bytes: ForwardChainTotals;
}

function usageNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value > 0 ? value : 0;
}

/** 把后端日表拆成「普通转发 / 转发链」两条等长序列，并分别累计。 */
export function forwardChainSeries(
  days: readonly ForwardChainDayLike[] | null | undefined,
): ForwardChainSeries {
  const series: ForwardChainSeries = {
    dates: [],
    forward: [],
    chain: [],
    totals: { forward: 0, chain: 0 },
    bytes: { forward: 0, chain: 0 },
  };

  for (const day of days ?? []) {
    series.dates.push(typeof day?.day === "string" ? day.day.trim() : "");
    const forward = usageNumber(day?.weighted);
    const chain = usageNumber(day?.chain_weighted);
    series.forward.push(forward);
    series.chain.push(chain);
    series.totals.forward += forward;
    series.totals.chain += chain;
    series.bytes.forward += usageNumber(day?.bytes);
    series.bytes.chain += usageNumber(day?.chain_bytes);
  }

  return series;
}

/**
 * 窗口内完全没有用量：两条线都不画、显示空态。
 *
 * 与旧卡 `isUsageEmpty` 同一语义——明细行存在时不算空（哪怕数值为 0），
 * 避免「有转发但没流量」被折叠成空卡。普通转发与链任一侧有数据都不算空。
 */
export function isForwardChainEmpty(
  series: ForwardChainSeries,
  rows: readonly unknown[] | null | undefined,
): boolean {
  return (
    (rows?.length ?? 0) === 0 &&
    series.totals.forward + series.totals.chain <= 0 &&
    series.bytes.forward + series.bytes.chain <= 0
  );
}

/** 折线点 / 日期标签的横向百分比：首点 0%、末点 100%，与 SVG viewBox 一致。 */
export function forwardChainDayPositions(count: number): number[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  const total = Math.floor(count);
  if (total === 1) return [50];
  return Array.from({ length: total }, (_, index) => (index / (total - 1)) * 100);
}

/** `YYYY-MM-DD` → `MM/DD`；其余值原样返回，空串回落 `—`。 */
export function forwardChainDayLabel(day: string): string {
  const value = typeof day === "string" ? day.trim() : "";
  if (!value) return "—";
  // 直接切字符串，不走 `new Date()`：日期是业务日（UTC+8），经本地时区解析
  // 可能整体偏移一天。
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[2]}/${match[3]}` : value;
}

export interface ForwardChainPoint {
  x: number;
  y: number;
}

export interface ForwardChainChart {
  /** 普通转发折线（`d`）；空态时整个 chart 为 null。 */
  forward: string;
  /** 转发链折线（`d`）。 */
  chain: string;
  /** 每个日期的两个坐标（viewBox 单位），悬停圆点用。 */
  points: { forward: ForwardChainPoint | null; chain: ForwardChainPoint | null }[];
}

function pointsOf(
  line: MultiSparkSeriesGeometry,
  index: number,
): ForwardChainPoint | null {
  const point = line.points[index];
  return point ? { x: point.x, y: point.y } : null;
}

/**
 * 双线折线几何：复用概览的 `multiSparkGeometry`（零基线、7 个点全画）。
 *
 * 返回 `null` 的条件：窗口内没有用量（空态）、有效点不足 2 个、或任一条线
 * 画不出 path。此时调用方不画线，绝不补一条假平线。
 *
 * 只有链有数据时，普通转发序列全是 0——每个 0 都是有效读数，因此仍会画出
 * 一条贴底的平线，而不是缺口。
 */
export function forwardChainChart(
  series: ForwardChainSeries,
  rows: readonly unknown[] | null | undefined,
  width = 100,
  height = 100,
): ForwardChainChart | null {
  if (isForwardChainEmpty(series, rows)) return null;
  const geometry = multiSparkGeometry(
    [{ values: series.forward }, { values: series.chain }],
    width,
    height,
    { zeroBased: true },
  );
  if (!geometry) return null;
  const [forwardLine, chainLine] = geometry.series;
  if (!forwardLine.path || !chainLine.path) return null;
  return {
    forward: forwardLine.path,
    chain: chainLine.path,
    points: series.dates.map((_, index) => ({
      forward: pointsOf(forwardLine, index),
      chain: pointsOf(chainLine, index),
    })),
  };
}
