import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Loader2Icon, RotateCwIcon } from "lucide-react";
import {
  ChartTooltipHeading,
  ChartTooltipRow,
  ChartTooltipShell,
} from "@/components/overview/ChartTooltipShell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import { api, type PublicMetrics24h } from "@/lib/api";
import { errorText } from "@/lib/errors";
import {
  DEFAULT_PUBLIC_METRIC_RANGE,
  formatMetricAxisTick,
  isDateAxisRange,
  isLegacyPublicMetricsError,
  isMetricRangeCacheFresh,
  metricAxisRightEdge,
  nearestMetricIndex,
  PUBLIC_METRIC_RANGE_CACHE_TTL_MS,
  PUBLIC_METRIC_RANGES,
  type MetricAxisRightEdge,
  type PublicMetricRange,
} from "@/lib/publicStatusMetrics";
import { formatByteValue } from "@/lib/bytes";
import {
  countReading,
  isolatedIndices,
  loadReading,
  pairReading,
  percentReading,
  rateReading,
  resourcePanels,
  resourceValueReading,
  resourceY,
  type ResourceAxis,
  type ResourcePanelData,
  type ResourcePanelLine,
  type ResourceSeriesKey,
} from "@/lib/resourceMetrics";
import { resourceTooltipPlacement } from "@/lib/resourceTooltip";
import {
  formatClockTime,
  formatMonthDayClock,
} from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * 公开详情底部整宽「资源趋势」：五个时间范围 × 五张纵向面板。
 *
 * 范围：
 *
 * - `1h / 6h / 24h / 7d / 30d` 五个契约范围，标签显示为 `1 小时 / 6 小时 /
 *   1 天 / 7 天 / 30 天`（24h 窗口按「1 天」呈现），默认 24 小时；
 *   切范围只重拉数据，不整页闪烁；
 * - 24 小时直接用详情接口的 `metrics_24h`（首次渲染零额外请求），其它范围
 *   按需请求 `GET /api/v1/public/status/{id}/metrics?range=…`；
 * - 成功响应按 range 缓存，切回已加载范围不重复请求；失败可重试；
 * - 旧后端没有该端点（404）时退回 24 小时并禁用其它选项，说明升级后才可用；
 * - 500 / 断网不是「能力缺失」：保留当前范围与重试按钮。
 *
 * 面板：
 *
 * 1. CPU 与负载 —— CPU% 面积走左轴，load1 折线走右轴；
 * 2. 内存 · 容量 —— 已用字节面积，轴 0–容量；
 * 3. 硬盘 · 容量 —— 同上；
 * 4. 网络速率 —— ↓ / ↑ 两条面积 + 线，对数轴（地板 1 KB/s，0 与低于地板的
 *    读数抬到地板再画，头部仍读原值）；
 * 5. 连接与进程 —— 连接数左轴、进程数右轴。
 *
 * 视觉与数据纪律：
 *
 * - 每张面板独立 Card（p-4），标题 12px muted，图高 390 约 120px / 桌面 150px，
 *   面板间距 12px；
 * - 面积渐变 0.24 → 0，线 1.5px、无动画；只有水平虚线网格；
 * - 左轴固定 68px、右轴 36px，没有右轴的面板也保留 36px 占位，
 *   五张图的 x 轴因此逐像素对齐；
 * - x 轴 4 个时刻 + 右端「现在」，y 轴 4 档；1 小时内钟点，7 天以上月日；
 * - null 是缺口：折线与面积在缺口处抬笔断开，不插值；0 是有效读数；
 * - 头部读数取面板**最后画出来的点**；当前桶是缺口时回退到更早的最后有效
 *   采样，并用 title / data-last-time 标出时间，不把旧值冒充「当前」；
 * - 覆盖率 < 10% 的面板单独进入「数据积累中」（按各自序列判断）；
 * - 连接 / 进程两条数组都缺失时（公开开关关闭）不渲染第五张空面板；
 * - `metrics_24h` 为 null 时由调用方整块不渲染。
 *
 * Tooltip：
 *
 * - 每张面板独立：垂直虚线吸附最近时间点，实心圆标出各序列读数；
 * - 浮层通过 portal 挂到 body（fixed），跟随指针并在视口边缘避让，
 *   不会被卡片裁切；390 触摸点击同样可用；
 * - 缺失值是 `—`，不伪造 0；多面板共用同一套 x 轴几何，准线位置对齐。
 */

const CARD_CLASS =
  "min-w-0 gap-0 rounded-xl p-4 [--card-spacing:--spacing(4)]";
/** 图高：390 约 120px，桌面落在验收要求的 144–160px 区间。 */
const PLOT_HEIGHT_CLASS = "h-[120px] sm:h-[150px]";
/** 左右轴固定宽度：两者一起决定了所有面板共用的 x 绘图区。 */
const LEFT_AXIS_WIDTH = "w-[68px]";
const RIGHT_AXIS_WIDTH = "w-[36px]";

type Tone = "primary" | "muted";

const SERIES_LABEL_KEYS: Record<ResourceSeriesKey, string> = {
  cpu: "publicStatus.detail.resourcePanelCpu",
  load: "publicStatus.detail.resourceLegendLoad",
  memory: "publicStatus.detail.resourcePanelMemory",
  disk: "publicStatus.detail.resourceLegendUsed",
  rx: "publicStatus.detail.resourceLegendDown",
  tx: "publicStatus.detail.resourceLegendUp",
  conn: "publicStatus.detail.resourceLegendTcp",
  process: "publicStatus.detail.resourceLegendProcess",
};

const RANGE_LABEL_KEYS: Record<PublicMetricRange, string> = {
  "1h": "publicStatus.detail.resourceRange1h",
  "6h": "publicStatus.detail.resourceRange6h",
  "24h": "publicStatus.detail.resourceRange",
  "7d": "publicStatus.detail.resourceRange7d",
  "30d": "publicStatus.detail.resourceRange30d",
};

/**
 * 一屏只用一个强调色：主序列（CPU / 已用 / 下行 / 连接）走 primary，
 * 第二条序列（负载 / 上行 / 进程）走 muted-foreground。两者在亮暗主题下
 * 都靠明度差可辨，不新增色相。
 */
function toneOf(key: ResourceSeriesKey): Tone {
  return key === "load" || key === "tx" || key === "process"
    ? "muted"
    : "primary";
}

const SWATCH_CLASS: Record<Tone, string> = {
  primary: "bg-primary",
  muted: "bg-muted-foreground",
};

const LINE_CLASS: Record<Tone, string> = {
  primary: "text-primary",
  muted: "text-muted-foreground",
};

const DOT_CLASS: Record<Tone, string> = {
  primary: "bg-primary",
  muted: "bg-muted-foreground",
};

const WASH_COLOR: Record<Tone, string> = {
  primary: "var(--primary)",
  muted: "var(--muted-foreground)",
};

/**
 * 哪些序列铺面积：主序列（CPU / 已用 / 下行 / 连接）走「面积 + 线」，
 * 第二条序列（负载 / 上行 / 进程）只画线 —— 两层面积叠在一起会把下面那条
 * 线连同网格一起盖住。网络速率是需求里明确的例外：↓ / ↑ 两条都铺面积。
 */
const AREA_SERIES = new Set<ResourceSeriesKey>([
  "cpu",
  "memory",
  "disk",
  "rx",
  "tx",
  "conn",
]);

function axisFor(panel: ResourcePanelData, line: ResourcePanelLine): ResourceAxis {
  return line.side === "right" && panel.right !== null
    ? panel.right
    : panel.left;
}

/**
 * 面板标题。内存 / 硬盘的容量来自最后一个有效 total；旧后端不返回容量时
 * 只写「内存 / 硬盘」，不伪造一个 0 B。
 */
function panelTitle(
  panel: ResourcePanelData,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  switch (panel.key) {
    case "cpu":
      return t(
        panel.lines.some((line) => line.key === "load")
          ? "publicStatus.detail.resourcePanelCpuLoad"
          : "publicStatus.detail.resourcePanelCpu",
      );
    case "memory":
      return panel.titleTotal === null
        ? t("publicStatus.detail.resourcePanelMemory")
        : `${t("publicStatus.detail.resourcePanelMemory")} · ${formatByteValue(panel.titleTotal)}`;
    case "disk":
      return panel.titleTotal === null
        ? t("publicStatus.detail.resourcePanelDisk")
        : `${t("publicStatus.detail.resourcePanelDisk")} · ${formatByteValue(panel.titleTotal)}`;
    case "network":
      return t("publicStatus.detail.resourcePanelNetwork");
    case "connProcess":
      return t("publicStatus.detail.resourcePanelConnProcess");
  }
}

/** 面板头部读数：每个序列按自己的量纲格式化；缺口写 —。 */
function seriesReading(panel: ResourcePanelData, line: ResourcePanelLine): string {
  const value = line.last?.value ?? null;
  switch (line.key) {
    case "cpu":
      return value === null ? "—" : `${percentReading(value)}%`;
    case "load":
      return loadReading(value);
    case "memory":
    case "disk":
      return (
        pairReading(panel.pair?.used ?? null, panel.pair?.total ?? null) ?? "—"
      );
    case "rx":
    case "tx":
      return rateReading(value);
    case "conn":
    case "process":
      return countReading(value);
  }
}

/**
 * 头部读数对应的时间：内存 / 硬盘读的是 pair 的桶，其余读各自最后有效点。
 * 当前桶是缺口时这个时间会早于「现在」，正是「最后采样」语义要说明的事。
 */
function readingTime(
  panel: ResourcePanelData,
  line: ResourcePanelLine,
): number | null {
  if (line.key === "memory" || line.key === "disk") {
    // 读数是 pair，时间也必须来自 pair；pair 缺失时不拿单条线的值冒充。
    return panel.pair?.time ?? null;
  }
  return line.last?.time ?? null;
}

/**
 * 覆盖率 < 10% 的积累态：该面板不画坐标轴 / 假线，只说明采样起点与进度。
 * 每张面板按自己的序列判断，所以 CPU 还在积累时内存 / 硬盘可以照常画。
 */
function Accumulating({
  panel,
  range,
}: {
  panel: ResourcePanelData;
  range: PublicMetricRange;
}) {
  const { t } = useI18n();
  const { coverage } = panel;
  const start =
    isDateAxisRange(range) && coverage.firstTime !== null
      ? formatMonthDayClock(coverage.firstTime)
      : formatClockTime(coverage.firstTime).slice(0, 5);
  const percent = Math.max(0, Math.min(100, coverage.ratio * 100));

  return (
    <div
      data-slot="resource-accumulating"
      data-samples={coverage.covered}
      data-total={coverage.total}
      data-ratio={coverage.ratio}
      className="mt-3 flex min-h-[96px] flex-col justify-center rounded-lg border border-dashed border-border/70 bg-muted/20 px-3 py-3 sm:min-h-[132px]"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span
          data-slot="resource-accumulating-title"
          className="shrink-0 text-sm font-medium text-foreground"
        >
          {t("publicStatus.detail.resourceAccumulating")}
        </span>
        <span
          data-slot="resource-accumulating-detail"
          className="tnum min-w-0 text-[11px] text-muted-foreground"
        >
          {t("publicStatus.detail.resourceAccumulatingSince", {
            start,
            samples: coverage.covered,
            total: coverage.total,
          })}
        </span>
      </div>
      <div
        data-slot="resource-accumulating-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={coverage.total}
        aria-valuenow={coverage.covered}
        aria-label={t("publicStatus.detail.resourceCoverageAria", {
          samples: coverage.covered,
          total: coverage.total,
        })}
        className="mt-2.5 h-1 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          data-slot="resource-accumulating-bar"
          className="h-full min-w-[2px] rounded-full bg-primary"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

function ResourceEmpty() {
  const { t } = useI18n();
  return (
    <div
      data-slot="resource-empty"
      className={cn(
        "mt-3 flex items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground",
        PLOT_HEIGHT_CLASS,
      )}
    >
      {t("publicStatus.detail.resourceEmpty")}
    </div>
  );
}

function ResourceLoading() {
  const { t } = useI18n();
  return (
    <div
      data-slot="resource-loading"
      role="status"
      aria-live="polite"
      className="flex min-h-[120px] items-center justify-center gap-2 rounded-xl border border-dashed border-border text-xs text-muted-foreground"
    >
      <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
      {t("publicStatus.detail.resourceLoading")}
    </div>
  );
}

function ResourceFetchError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-slot="resource-error"
      role="alert"
      className="flex min-h-[120px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-destructive/40 bg-destructive/5 px-3 py-4 text-center"
    >
      <p className="max-w-md text-xs text-muted-foreground">
        {errorText(error, t("publicStatus.detail.resourceLoadFailed"))}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        <RotateCwIcon aria-hidden="true" />
        {t("common.retry")}
      </Button>
    </div>
  );
}

interface HoverState {
  index: number;
  x: number;
  y: number;
}

/**
 * 单个面板的浮层：portal + fixed 定位，所以卡片的 `overflow-hidden` 裁不到它。
 *
 * 先按指针坐标渲染一帧、量出真实尺寸，再用 `resourceTooltipPlacement` 做
 * 视口避让；`useLayoutEffect` 在绘制前完成这次测量，不会看到闪一下的错位。
 */
function ResourceTooltip({
  panel,
  index,
  pointer,
}: {
  panel: ResourcePanelData;
  index: number;
  pointer: { x: number; y: number };
}) {
  const { t, locale } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    setSize((previous) =>
      previous.width === rect.width && previous.height === rect.height
        ? previous
        : { width: rect.width, height: rect.height },
    );
  }, [index, locale, panel]);

  const viewport =
    typeof window === "undefined"
      ? { width: 1, height: 1 }
      : { width: window.innerWidth, height: window.innerHeight };
  const placement = resourceTooltipPlacement(pointer, size, viewport);
  const time = panel.times[index] ?? null;

  return createPortal(
    <div
      ref={ref}
      className="pointer-events-none fixed z-50"
      style={{ left: placement.left, top: placement.top }}
      data-side={placement.side}
      data-vertical={placement.vertical}
    >
      <ChartTooltipShell
        data-slot="resource-tooltip"
        data-index={index}
        data-time={time ?? ""}
        data-panel={panel.key}
        role="tooltip"
        className="w-max max-w-[calc(100vw-16px)] shadow-lg/40"
      >
        <ChartTooltipHeading>
          {formatMonthDayClock(time)}
        </ChartTooltipHeading>
        <div className="flex flex-col gap-0.5">
          {panel.lines.map((line) => {
            const value = line.values[index] ?? null;
            const reading = resourceValueReading(line.key, value);
            const tone = toneOf(line.key);
            return (
              <div
                key={line.key}
                data-slot="resource-tooltip-row"
                data-series={line.key}
                data-value={reading}
                data-missing={value === null ? "true" : undefined}
                className={cn(value === null && "opacity-70")}
              >
                <ChartTooltipRow
                  label={t(SERIES_LABEL_KEYS[line.key])}
                  value={reading}
                  marker={
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-[2px]",
                        SWATCH_CLASS[tone],
                      )}
                    />
                  }
                />
              </div>
            );
          })}
        </div>
      </ChartTooltipShell>
    </div>,
    document.body,
  );
}

function ResourcePlot({
  panel,
  range,
  title,
  serverName,
  uid,
  rightEdge,
}: {
  panel: ResourcePanelData;
  range: PublicMetricRange;
  title: string;
  serverName: string;
  uid: string;
  /** x 轴右端：数据末端仍在「现在」附近才写「现在」，否则显示最后桶时间。 */
  rightEdge: MetricAxisRightEdge;
}) {
  const { t } = useI18n();
  const base = `pw-resource-${uid}-${panel.key}`;
  const plotRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverState | null>(null);
  const xOf = (index: number): number =>
    panel.total <= 1 ? 50 : (index / (panel.total - 1)) * 100;
  const segments = panel.lines.reduce(
    (count, line) => count + line.geometry.segments,
    0,
  );
  const isolated = new Map(
    panel.lines.map((line) => [
      line.key,
      new Set(isolatedIndices(line.values)),
    ]),
  );
  const grid = panel.left.ticks.slice(1);

  const updateHover = useCallback(
    (clientX: number, clientY: number) => {
      const element = plotRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      const index = nearestMetricIndex(
        clientX,
        rect.left,
        rect.width,
        panel.total,
      );
      if (index === null) {
        setHover(null);
        return;
      }
      setHover({ index, x: clientX, y: clientY });
    },
    [panel.total],
  );

  const hoverActive = hover !== null;

  // 触摸没有「移出」：点完别处才收起，否则一松手浮层就消失、根本读不到。
  useEffect(() => {
    if (!hoverActive) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse") return;
      const element = plotRef.current;
      if (element && !element.contains(event.target as Node)) setHover(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHover(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [hoverActive]);

  return (
    <div className="mt-3 flex min-w-0 flex-col">
      <div className="flex min-w-0 gap-2">
        <div
          data-slot="resource-yaxis"
          data-axis="left"
          data-axis-kind={panel.left.kind}
          data-log={panel.left.log ? "true" : undefined}
          data-bottom={panel.left.bottom}
          aria-hidden="true"
          className={cn(
            "relative shrink-0 self-stretch text-[11px] text-muted-foreground",
            LEFT_AXIS_WIDTH,
          )}
        >
          {panel.left.ticks.map((tick) => (
            <span
              key={`left-${tick.value}`}
              data-tick={tick.value}
              data-tick-label={tick.label}
              className="tnum absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${resourceY(tick.value, panel.left)}%` }}
            >
              {tick.label}
            </span>
          ))}
        </div>

        <div
          ref={plotRef}
          data-slot="resource-plot"
          data-panel={panel.key}
          role="img"
          aria-label={`${t("publicStatus.detail.resourceAria", {
            name: serverName,
          })} · ${title}`}
          data-points={panel.samples}
          data-total={panel.total}
          data-range={range}
          data-segments={segments}
          data-series-count={panel.lines.length}
          data-tier={panel.coverage.tier}
          onPointerDown={(event) => {
            updateHover(event.clientX, event.clientY);
          }}
          onPointerMove={(event) => {
            updateHover(event.clientX, event.clientY);
          }}
          onPointerLeave={(event) => {
            // 触摸的 pointerleave 在抬手时触发：此时收起会把刚点开的浮层
            // 一起关掉，所以只让鼠标离开时隐藏。
            if (event.pointerType !== "touch") setHover(null);
          }}
          onPointerCancel={() => setHover(null)}
          className={cn(
            "relative min-w-0 flex-1 touch-pan-y overflow-visible border-b border-border select-none",
            PLOT_HEIGHT_CLASS,
          )}
        >
          {/* 只画水平虚线网格：4 档刻度去掉基线，正好 3 条。 */}
          {grid.map((tick) => (
            <span
              key={`grid-${tick.value}`}
              data-slot="resource-grid"
              data-orientation="horizontal"
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-border/60"
              style={{ top: `${resourceY(tick.value, panel.left)}%` }}
            />
          ))}

          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            <defs>
              {panel.lines.filter((line) => AREA_SERIES.has(line.key)).map((line) => {
                const tone = toneOf(line.key);
                return (
                  <linearGradient
                    key={`wash-${line.key}`}
                    id={`${base}-${line.key}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop
                      offset="0%"
                      stopColor={WASH_COLOR[tone]}
                      stopOpacity={0.24}
                    />
                    <stop
                      offset="100%"
                      stopColor={WASH_COLOR[tone]}
                      stopOpacity={0}
                    />
                  </linearGradient>
                );
              })}
            </defs>

            {panel.lines.filter((line) => AREA_SERIES.has(line.key)).map((line) =>
              line.geometry.area === null ? null : (
                <path
                  key={`area-${line.key}`}
                  data-slot="resource-area"
                  data-series={line.key}
                  d={line.geometry.area}
                  fill={`url(#${base}-${line.key})`}
                  stroke="none"
                />
              ),
            )}

            {panel.lines.map((line) =>
              line.geometry.line === null ? null : (
                <path
                  key={`line-${line.key}`}
                  data-slot="resource-line"
                  data-series={line.key}
                  data-axis={line.side}
                  data-points={line.samples}
                  data-segments={line.geometry.segments}
                  d={line.geometry.line}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                  className={LINE_CLASS[toneOf(line.key)]}
                />
              ),
            )}
          </svg>

          {/* 孤立点：左右都是空档，没有任何邻居可以连线，画 2px 圆点。 */}
          {panel.lines.flatMap((line) => {
            const axis = axisFor(panel, line);
            return [...(isolated.get(line.key) ?? [])].map((index) => (
              <span
                key={`isolated-${line.key}-${index}`}
                data-slot="resource-isolated"
                data-series={line.key}
                data-index={index}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  DOT_CLASS[toneOf(line.key)],
                )}
                style={{
                  left: `${xOf(index)}%`,
                  top: `${resourceY(line.values[index] as number, axis)}%`,
                }}
              />
            ));
          })}

          {/* 端点：只在最后一点属于连续段时补，孤立点已经画过。 */}
          {panel.lines.map((line) => {
            const last = line.last;
            if (last === null || isolated.get(line.key)?.has(last.index)) {
              return null;
            }
            return (
              <span
                key={`end-dot-${line.key}`}
                data-slot="resource-end-dot"
                data-series={line.key}
                data-index={last.index}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  DOT_CLASS[toneOf(line.key)],
                )}
                style={{
                  left: `${xOf(last.index)}%`,
                  top: `${resourceY(last.value, axisFor(panel, line))}%`,
                }}
              />
            );
          })}

          {/* 准线 + 实心圆：吸附最近的时间桶，而不是跟指针像素走。 */}
          {hover === null ? null : (
            <>
              <span
                data-slot="resource-crosshair"
                data-index={hover.index}
                data-x={xOf(hover.index)}
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 border-l border-dashed border-muted-foreground/60"
                style={{ left: `${xOf(hover.index)}%` }}
              />
              {panel.lines.map((line) => {
                const value = line.values[hover.index] ?? null;
                if (value === null) return null;
                return (
                  <span
                    key={`cursor-${line.key}`}
                    data-slot="resource-cursor-dot"
                    data-series={line.key}
                    data-index={hover.index}
                    data-value={value}
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background",
                      DOT_CLASS[toneOf(line.key)],
                    )}
                    style={{
                      left: `${xOf(hover.index)}%`,
                      top: `${resourceY(value, axisFor(panel, line))}%`,
                    }}
                  />
                );
              })}
            </>
          )}
        </div>

        <div
          data-slot="resource-yaxis"
          data-axis="right"
          data-axis-kind={panel.right?.kind}
          data-log={panel.right?.log ? "true" : undefined}
          data-bottom={panel.right?.bottom}
          aria-hidden="true"
          className={cn(
            "relative shrink-0 self-stretch text-[11px] text-muted-foreground",
            RIGHT_AXIS_WIDTH,
          )}
        >
          {panel.right?.ticks.map((tick) => (
            <span
              key={`right-${tick.value}`}
              data-tick={tick.value}
              data-tick-label={tick.label}
              className="tnum absolute left-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${resourceY(tick.value, panel.right as ResourceAxis)}%` }}
            >
              {tick.label}
            </span>
          ))}
        </div>
      </div>

      <div
        data-slot="resource-xaxis"
        aria-hidden="true"
        className="mt-1.5 flex items-center gap-2 text-[11px] leading-none text-muted-foreground"
      >
        <span className={cn("shrink-0", LEFT_AXIS_WIDTH)} />
        <div className="flex min-w-0 flex-1 justify-between gap-1">
          {panel.tickIndices.map((index) => (
            <span
              key={`tick-${index}`}
              data-slot="resource-xaxis-label"
              className="tnum whitespace-nowrap"
            >
              {formatMetricAxisTick(panel.times[index] ?? null, range)}
            </span>
          ))}
          <span
            data-slot="resource-xaxis-label"
            data-now={rightEdge.kind === "now" ? "true" : undefined}
            data-edge-time={
              rightEdge.kind === "time" ? rightEdge.time : undefined
            }
            className="whitespace-nowrap"
          >
            {rightEdge.kind === "now"
              ? t("publicStatus.detail.now")
              : rightEdge.kind === "time"
                ? isDateAxisRange(range)
                  ? formatMonthDayClock(rightEdge.time)
                  : formatMetricAxisTick(rightEdge.time, range)
                : "—"}
          </span>
        </div>
        <span className={cn("shrink-0", RIGHT_AXIS_WIDTH)} />
      </div>

      {hover === null ? null : (
        <ResourceTooltip
          panel={panel}
          index={hover.index}
          pointer={{ x: hover.x, y: hover.y }}
        />
      )}
    </div>
  );
}

function ResourcePanel({
  panel,
  range,
  serverName,
  uid,
  rightEdge,
}: {
  panel: ResourcePanelData;
  range: PublicMetricRange;
  serverName: string;
  uid: string;
  rightEdge: MetricAxisRightEdge;
}) {
  const { t } = useI18n();
  const title = panelTitle(panel, t);

  return (
    <Card
      data-slot="resource-panel"
      data-panel={panel.key}
      data-range={range}
      data-tier={panel.coverage.tier}
      data-covered={panel.coverage.covered}
      data-total={panel.coverage.total}
      data-ratio={panel.coverage.ratio}
      data-empty={panel.empty ? "true" : undefined}
      className={CARD_CLASS}
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3
          data-slot="resource-panel-title"
          className="text-xs font-medium text-muted-foreground"
        >
          {title}
        </h3>
        <div
          data-slot="resource-panel-legend"
          className="flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs"
        >
          {panel.lines.map((line) => {
            const tone = toneOf(line.key);
            const reading = seriesReading(panel, line);
            const at = readingTime(panel, line);
            return (
              <span
                key={line.key}
                data-slot="resource-legend-item"
                data-series={line.key}
                data-reading={reading}
                data-last-value={line.last?.value ?? ""}
                data-last-time={at ?? ""}
                title={
                  at === null
                    ? undefined
                    : t("publicStatus.detail.resourceLastAt", {
                        time: formatClockTime(at).slice(0, 5),
                      })
                }
                className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-[2px]",
                    SWATCH_CLASS[tone],
                  )}
                />
                <span className="text-muted-foreground">
                  {t(SERIES_LABEL_KEYS[line.key])}
                </span>
                <b className="tnum font-medium text-foreground">{reading}</b>
              </span>
            );
          })}
        </div>
      </div>

      {panel.empty ? (
        <ResourceEmpty />
      ) : panel.coverage.tier === "accumulating" ? (
        <Accumulating panel={panel} range={range} />
      ) : (
        <ResourcePlot
          panel={panel}
          range={range}
          title={title}
          serverName={serverName}
          uid={uid}
          rightEdge={rightEdge}
        />
      )}
    </Card>
  );
}

interface RangeEntry {
  status: "loading" | "ready" | "error";
  data?: PublicMetrics24h;
  error?: unknown;
  /** 成功响应的时间；超过 TTL 后切回该范围会重新请求。 */
  fetchedAt?: number;
}

/**
 * range → 数据缓存。
 *
 * 24 小时永远读详情接口的 `metrics_24h`（首屏零额外请求，轮询也会更新它），
 * 其它范围成功一次后进缓存；切回只换指针、不再请求。失败不缓存为「成功」，
 * 回到该范围会重新尝试，卡片里也有显式重试按钮。
 */
function useResourceRangeMetrics(
  serverId: string,
  initial24h: PublicMetrics24h,
) {
  const [range, setRange] = useState<PublicMetricRange>(
    DEFAULT_PUBLIC_METRIC_RANGE,
  );
  const [legacy, setLegacy] = useState(false);
  const [entries, setEntries] = useState<
    Partial<Record<PublicMetricRange, RangeEntry>>
  >({});
  const entriesRef = useRef(entries);
  const controllers = useRef(new Map<PublicMetricRange, AbortController>());
  const sequences = useRef(new Map<PublicMetricRange, number>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const inflight = controllers.current;
    return () => {
      mounted.current = false;
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
    };
  }, []);

  const setEntry = useCallback(
    (key: PublicMetricRange, entry: RangeEntry) => {
      entriesRef.current = { ...entriesRef.current, [key]: entry };
      setEntries(entriesRef.current);
    },
    [],
  );

  const load = useCallback(
    async (key: PublicMetricRange, options: { silent?: boolean } = {}) => {
      if (key === DEFAULT_PUBLIC_METRIC_RANGE || !serverId) return;
      const silent = options.silent === true;
      const previous = entriesRef.current[key];
      controllers.current.get(key)?.abort();
      const controller = new AbortController();
      controllers.current.set(key, controller);
      const sequence = (sequences.current.get(key) ?? 0) + 1;
      sequences.current.set(key, sequence);
      // 后台刷新不清空曲线：否则停留 7d/30d 时每过 TTL 都会闪一次骨架。
      if (!silent || previous?.data === undefined) {
        setEntry(key, { status: "loading" });
      }
      try {
        const data = await api.publicStatusMetrics(
          serverId,
          key,
          controller.signal,
        );
        if (!mounted.current || sequences.current.get(key) !== sequence) return;
        setEntry(key, { status: "ready", data, fetchedAt: Date.now() });
      } catch (error) {
        if (!mounted.current || sequences.current.get(key) !== sequence) return;
        if (controller.signal.aborted) return;
        // 旧后端没有这个端点：退回 24 小时并禁用其它范围，而不是把 404
        // 显示成一次可重试的普通失败。
        if (isLegacyPublicMetricsError(error)) {
          setLegacy(true);
          setRange(DEFAULT_PUBLIC_METRIC_RANGE);
          // 不要把「能力未上线」留成一条永远 loading 的缓存：范围已禁用，
          // 清掉这条记录，状态机里只保留真实可用的 24 小时。
          const next = { ...entriesRef.current };
          delete next[key];
          entriesRef.current = next;
          setEntries(next);
          return;
        }
        // 后台刷新失败保留上一份曲线；下次 tick 会再试，不把可用视图打回错误态。
        if (silent) return;
        setEntry(key, { status: "error", error });
      }
    },
    [serverId, setEntry],
  );

  useEffect(() => {
    if (range === DEFAULT_PUBLIC_METRIC_RANGE || legacy) return;
    // 切到 7d/30d 时先拉一次；停留期间也按 TTL 轮询，不能只在切回旧范围时
    // 才刷新。24h 由详情接口的轮询持续更新，不需要这个定时器。
    const refreshWhenStale = () => {
      const entry = entriesRef.current[range];
      if (entry?.status === "loading") return;
      if (isMetricRangeCacheFresh(entry, Date.now())) return;
      void load(range, { silent: entry?.status === "ready" });
    };
    refreshWhenStale();
    const id = window.setInterval(
      refreshWhenStale,
      Math.max(1_000, Math.min(15_000, PUBLIC_METRIC_RANGE_CACHE_TTL_MS / 4)),
    );
    return () => window.clearInterval(id);
  }, [range, legacy, load]);

  const activeEntry =
    range === DEFAULT_PUBLIC_METRIC_RANGE
      ? ({ status: "ready", data: initial24h } as const)
      : (entries[range] ?? ({ status: "loading" } as const));

  return {
    range,
    setRange,
    legacy,
    status: activeEntry.status,
    data:
      activeEntry.status === "ready"
        ? (activeEntry.data as PublicMetrics24h)
        : null,
    error: activeEntry.status === "error" ? activeEntry.error : null,
    retry: () => void load(range),
  };
}

export function ResourceTrendCard({
  serverId,
  metrics,
  serverName,
  className,
}: {
  serverId: string;
  metrics: PublicMetrics24h;
  serverName: string;
  className?: string;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const { range, setRange, legacy, status, data, error, retry } =
    useResourceRangeMetrics(serverId, metrics);
  const panels = useMemo(() => (data ? resourcePanels(data) : []), [data]);
  // 右端「现在」的判定需要当前时间；每 15 秒推进一次，不在 render 里
  // 直接读 Date.now()，组件保持纯函数。
  const [nowSeconds, setNowSeconds] = useState(() => Date.now() / 1_000);
  useEffect(() => {
    const tick = () => setNowSeconds(Date.now() / 1_000);
    tick();
    const id = window.setInterval(tick, 15_000);
    return () => window.clearInterval(id);
  }, []);
  const rightEdge = useMemo(
    () => metricAxisRightEdge(data?.t ?? [], nowSeconds),
    [data, nowSeconds],
  );

  return (
    <section
      data-slot="detail-resource-trend"
      data-range={range}
      data-legacy={legacy ? "true" : undefined}
      className={cn("flex min-w-0 flex-col gap-3", className)}
    >
      {/* 标题左、范围分段控件右：控件本身就是「当前范围」读数，不再另放一行
          「1 天」的只读文案，避免两个控件说同一件事。 */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
            {t("publicStatus.detail.resourceTrend")}
          </h2>
          {/* 时间轴是固定的 UTC+8：只在标题处标一次，避免每个刻度重复。
              标在 h2 外面，标题本身的文本契约（「资源趋势」）保持不变。 */}
          <span
            data-slot="resource-timezone"
            className="text-[11px] font-normal tracking-normal text-muted-foreground/70"
          >
            {t("publicStatus.timezone")}
          </span>
        </span>
        {/* 单胶囊分段控件：整组共用一个外框，内部选项无边框；选中项只靠
            浅主色底与主色文字，不再画独立描边胶囊。390 放不下时在胶囊内部
            横向滚动，文档本身不产生横向溢出。 */}
        <div
          role="group"
          aria-label={t("publicStatus.detail.resourceRangeAria")}
          data-slot="resource-ranges"
          className="inline-flex min-w-0 max-w-full flex-nowrap items-center gap-0.5 overflow-x-auto rounded-full border border-border bg-card p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {PUBLIC_METRIC_RANGES.map((option) => {
            const active = option === range;
            const disabled = legacy && option !== DEFAULT_PUBLIC_METRIC_RANGE;
            const label = t(RANGE_LABEL_KEYS[option]);
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                aria-label={t("publicStatus.detail.resourceRangeChipAria", {
                  range: label,
                })}
                disabled={disabled}
                title={
                  disabled
                    ? t("publicStatus.detail.resourceRangeLegacy")
                    : undefined
                }
                data-range={option}
                data-slot={active ? "resource-range" : "resource-range-chip"}
                data-active={active ? "true" : undefined}
                className={cn(
                  "relative inline-flex h-7 shrink-0 items-center justify-center rounded-md border-0 px-2.5 text-xs font-normal whitespace-nowrap transition-colors outline-none after:absolute after:-inset-y-2 after:inset-x-0 after:content-['']",
                  "focus-visible:ring-2 focus-visible:ring-ring/40",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                  active
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground enabled:hover:bg-muted",
                )}
                onClick={() => {
                  if (!disabled) setRange(option);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {legacy ? (
        <p
          data-slot="resource-range-legacy"
          role="status"
          className="text-[11px] leading-snug text-muted-foreground"
        >
          {t("publicStatus.detail.resourceRangeLegacy")}
        </p>
      ) : null}

      {status === "loading" ? (
        <ResourceLoading />
      ) : status === "error" ? (
        <ResourceFetchError error={error} onRetry={retry} />
      ) : (
        <div data-slot="resource-panels" className="flex min-w-0 flex-col gap-3">
          {panels.map((panel) => (
            <ResourcePanel
              key={`${range}-${panel.key}`}
              panel={panel}
              range={range}
              serverName={serverName}
              uid={uid}
              rightEdge={rightEdge}
            />
          ))}
        </div>
      )}
    </section>
  );
}
