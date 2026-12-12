import { ApiError } from "./apiError.ts";
import { formatHourMinute, formatMonthDay } from "./time.ts";

/**
 * 公开详情「资源趋势」的时间范围纯逻辑。
 *
 * 后端契约 `GET /api/v1/public/status/{id}/metrics?range=…` 支持五个范围，
 * 点数 = 窗口 / 桶宽：
 *
 * | range | 窗口 | 桶宽 | 点数 |
 * |-------|------|------|------|
 * | `1h`  | 1 小时 | 60 秒 | 60 |
 * | `6h`  | 6 小时 | 5 分钟 | 72 |
 * | `24h` | 24 小时 | 5 分钟 | 288 |
 * | `7d`  | 7 天 | 1 小时 | 168 |
 * | `30d` | 30 天 | 6 小时 | 120 |
 *
 * 旧后端没有这个端点（404）：只有详情里既有的 `metrics_24h` 可用。**只有
 * 404 被当作「能力未上线」**，500 / 网络错误仍然是可重试的失败，不能悄悄
 * 退化成「只有 24 小时」，否则用户会以为趋势一直没数据。
 *
 * 纯函数，不依赖 React / DOM / i18n，`node --test` 可直接覆盖。
 */

/** 后端支持的时间范围，顺序即 UI 顺序。 */
export const PUBLIC_METRIC_RANGES = ["1h", "6h", "24h", "7d", "30d"] as const;

export type PublicMetricRange = (typeof PUBLIC_METRIC_RANGES)[number];

export const DEFAULT_PUBLIC_METRIC_RANGE: PublicMetricRange = "24h";

/** 每个范围的期望点数；验收断言直接复用这份表。 */
export const PUBLIC_METRIC_RANGE_POINTS: Record<PublicMetricRange, number> = {
  "1h": 60,
  "6h": 72,
  "24h": 288,
  "7d": 168,
  "30d": 120,
};

/** 每个范围的桶宽（秒）；x 轴刻度只关心是钟点还是日期。 */
export const PUBLIC_METRIC_RANGE_STEP_SECS: Record<PublicMetricRange, number> = {
  "1h": 60,
  "6h": 300,
  "24h": 300,
  "7d": 3_600,
  "30d": 21_600,
};

/**
 * 非 24h 范围缓存的有效期。
 *
 * 24h 永远读详情接口的 `metrics_24h`，每次轮询都会更新；其它范围是
 * 「按需拉取 + 缓存」。没有 TTL 时切回旧范围会无限期显示上一次的曲线，
 * 看起来像「现在」其实可能是十分钟前。超过 60 秒重新请求；切走再切回
 * 时最多看到 1 分钟内的数据。
 */
export const PUBLIC_METRIC_RANGE_CACHE_TTL_MS = 60_000;

/** 范围缓存只依赖的最小形状；纯函数便于单测。 */
export interface MetricRangeCacheEntry {
  status: "loading" | "ready" | "error";
  /** 成功响应的时间（`Date.now()` 毫秒）；loading / error 时没有。 */
  fetchedAt?: number;
}

/** 缓存是否仍然新鲜： ready + 有 fetchedAt + 未超过 TTL。 */
export function isMetricRangeCacheFresh(
  entry: MetricRangeCacheEntry | null | undefined,
  now: number,
  ttlMs: number = PUBLIC_METRIC_RANGE_CACHE_TTL_MS,
): boolean {
  if (entry?.status !== "ready") return false;
  if (typeof entry.fetchedAt !== "number" || !Number.isFinite(entry.fetchedAt)) {
    return false;
  }
  if (!Number.isFinite(now) || now < entry.fetchedAt) return false;
  return now - entry.fetchedAt < ttlMs;
}

/**
 * x 轴右端「现在」的判定容差：数据窗口末端离浏览器现在不超过 10 分钟
 * 才敢写「现在」。超过就显示最后一个桶的时间，避免把旧缓存冒充当前。
 *
 * 10 分钟而不是 2 分钟：一条静态 fixture / 很久没轮询成功的页面，窗口
 * 末端通常会停在几分钟前；桶粒度本身也有 5 分钟（24h）到 6 小时（30d）。
 * 超过 10 分钟仍然明确显示最后桶时间，不把「三小时前的曲线」写成现在。
 */
export const PUBLIC_METRIC_NOW_TOLERANCE_SECS = 10 * 60;

/** 右端标签的三种结果；`time` 是窗口最后一个桶的 Unix 秒。 */
export type MetricAxisRightEdge =
  | { kind: "now" }
  | { kind: "time"; time: number }
  | { kind: "unknown" };

/**
 * x 轴右端标签取「数据最后时间」，而不是无条件写「现在」。
 *
 * `times` 是面板的时间桶数组（`t` 字段，升序）；从后往前找最后一个
 * 有限时间戳。后端正常时窗口末端就在现在附近 → `now`；缓存 / 上游
 * 延迟导致末端明显过期 → 返回真实时间，由调用方格式化成 `HH:mm` 或
 * `MM/DD`。没有任何时间戳时返回 `unknown`，不伪造现在。
 */
export function metricAxisRightEdge(
  times: readonly (number | null | undefined)[],
  nowSeconds: number,
  toleranceSecs: number = PUBLIC_METRIC_NOW_TOLERANCE_SECS,
): MetricAxisRightEdge {
  let end: number | null = null;
  for (let index = times.length - 1; index >= 0; index -= 1) {
    const value = times[index];
    if (typeof value === "number" && Number.isFinite(value)) {
      end = value;
      break;
    }
  }
  if (end === null) return { kind: "unknown" };
  if (
    !Number.isFinite(nowSeconds) ||
    Math.abs(nowSeconds - end) > toleranceSecs
  ) {
    return { kind: "time", time: end };
  }
  return { kind: "now" };
}

export function isPublicMetricRange(value: unknown): value is PublicMetricRange {
  return (
    typeof value === "string" &&
    (PUBLIC_METRIC_RANGES as readonly string[]).includes(value)
  );
}

/**
 * `GET /api/v1/public/status/{id}/metrics?range=…`。
 * 参数编码集中在这里，避免组件和截图脚本各拼一份。
 */
export function publicStatusMetricsPath(
  serverId: string,
  range: PublicMetricRange,
): string {
  return `/api/v1/public/status/${encodeURIComponent(serverId)}/metrics?range=${encodeURIComponent(range)}`;
}

/**
 * 旧后端不支持公开趋势端点时，路由回 404。
 *
 * 只认 `ApiError` 的 404；普通 `Error`（断网、超时）不是「能力缺失」，
 * 调用方要给重试按钮，而不是把范围永久禁用。
 */
export function isLegacyPublicMetricsError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/** 7 天 / 30 天用月日刻度；其余用钟点。 */
export function isDateAxisRange(range: PublicMetricRange): boolean {
  return range === "7d" || range === "30d";
}

/** 图表 x 轴刻度文案：24 小时内钟点，7 天以上月日；缺失为 —。 */
export function formatMetricAxisTick(
  ts: number | null,
  range: PublicMetricRange,
): string {
  return isDateAxisRange(range) ? formatMonthDay(ts) : formatHourMinute(ts);
}

/**
 * 指针横坐标 → 最近的桶下标。
 *
 * `left` / `width` 是绘图区的视口矩形：只依赖几何，不依赖 DOM 类型。
 * 空数组返回 null；单点恒为 0；超出左右边缘夹到端点（边缘 hover 仍能读
 * 到第一个 / 最后一个桶，而不是消失）。
 */
export function nearestMetricIndex(
  clientX: number,
  left: number,
  width: number,
  length: number,
): number | null {
  if (!Number.isFinite(length) || length <= 0) return null;
  if (length === 1) return 0;
  if (!Number.isFinite(clientX) || !Number.isFinite(left) || !(width > 0)) {
    return 0;
  }
  const ratio = (clientX - left) / width;
  const index = Math.round(ratio * (length - 1));
  return Math.min(length - 1, Math.max(0, index));
}
