import { useId, useRef, useState } from "react";
import { TrendingUpIcon } from "lucide-react";
import {
  ListError,
  ScrollFade,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Server } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytePair } from "@/lib/format";
import { formatRate } from "@/lib/netRate";
import { isServiceDown } from "@/lib/serverListFilters";
import {
  buildTrendPanel,
  DEFAULT_METRIC_RANGE,
  formatAxisTick,
  METRIC_RANGES,
  metricTimes,
  TREND_TABS,
  trendGeometry,
  trendTimeTicks,
  trendX,
  trendY,
  type MetricRange,
  type TrendChartSpec,
  type TrendLineKey,
  type TrendPanel,
  type TrendStat,
  type TrendStatKey,
  type TrendTab,
} from "@/lib/serverTrend";
import { pickConnectedFocusTarget } from "@/lib/focusReturn";
import { useServerMetrics } from "@/lib/queries";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

const SERIES_LABEL_KEYS: Record<TrendLineKey, string> = {
  cpu: "servers.trend.series.cpu",
  load: "servers.trend.series.load",
  memory: "servers.trend.series.memory",
  disk: "servers.trend.series.disk",
  rx: "servers.trend.series.rx",
  tx: "servers.trend.series.tx",
  connections: "servers.trend.series.connections",
  process: "servers.trend.series.process",
};

const STAT_LABEL_KEYS: Record<TrendStatKey, string> = {
  current: "servers.trend.stats.current",
  mean: "servers.trend.stats.mean",
  peak: "servers.trend.stats.peak",
  currentRx: "servers.trend.stats.currentRx",
  currentTx: "servers.trend.stats.currentTx",
  peakRx: "servers.trend.stats.peakRx",
  peakTx: "servers.trend.stats.peakTx",
  currentConn: "servers.trend.stats.currentConn",
  currentProcess: "servers.trend.stats.currentProcess",
  peakConn: "servers.trend.stats.peakConn",
  peakProcess: "servers.trend.stats.peakProcess",
};

function statText(stat: TrendStat): string {
  if (stat.value === null) return "—";
  if (stat.unit === "percent") return `${Math.round(stat.value)}%`;
  if (stat.unit === "rate") return formatRate(stat.value) ?? "—";
  return String(Math.round(stat.value));
}

/** 状态点：实心 = 在线，空心环 = 离线，红色 = 服务异常；形状与颜色各给一层。 */
function TrendStatusBadge({ server }: { server: Server }) {
  const { t } = useI18n();
  const serviceDown = isServiceDown(server);
  const online = server.status === "online";

  return (
    <Badge
      variant="outline"
      data-slot="server-trend-status"
      data-status={
        serviceDown ? "service-down" : online ? "online" : "offline"
      }
      className="h-5 gap-1.5 rounded-full font-normal"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          serviceDown
            ? "bg-destructive ring-2 ring-destructive/25"
            : online
              ? "bg-success ring-2 ring-success/25 dark:bg-primary dark:ring-primary/25"
              : "border-2 border-muted-foreground/70 bg-transparent",
        )}
      />
      {serviceDown
        ? t("servers.statusServiceDown")
        : online
          ? t("servers.statusOnline")
          : t("servers.statusOffline")}
    </Badge>
  );
}

function LegendSwatch({
  tone,
  dashed,
}: {
  tone: "primary" | "muted";
  dashed?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block w-4 shrink-0",
        dashed
          ? "border-t border-dashed"
          : "h-0.5 rounded-full",
        tone === "primary"
          ? "border-primary bg-primary"
          : "border-muted-foreground bg-muted-foreground",
      )}
    />
  );
}

/**
 * 自绘 SVG 折线：统一 0..100 viewBox、虚线网格、3–4 档纵轴。
 *
 * - `preserveAspectRatio="none"` 只拉伸坐标，线宽由 `non-scaling-stroke`
 *   保持 1.5px；
 * - 纵轴刻度绝对定位在绘图区左侧，与 SVG 共用同一套 `trendY` 映射；
 * - 缺口由 `trendGeometry` 抬笔，孤立点单独画圆点。
 */
function TrendChart({
  chart,
  times,
  range,
  serverName,
  metricLabel,
  samples,
  showSamples,
}: {
  chart: TrendChartSpec;
  times: readonly (number | null)[];
  range: MetricRange;
  serverName: string;
  metricLabel: string;
  samples: { valid: number; total: number };
  showSamples: boolean;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const gradientId = `pw-trend-area-${uid}-${chart.key}`;
  const geometries = chart.lines.map((line) => ({
    line,
    geometry: trendGeometry(line.values, chart.axis),
  }));
  const hasData = geometries.some(
    ({ geometry }) =>
      geometry.line !== null || geometry.isolated.length > 0,
  );
  const timeTicks = chart.showTimeAxis
    ? trendTimeTicks(times, range)
    : [];
  const rangeText = t(`servers.trend.rangeLabel.${range}`);
  const ariaLabel =
    chart.key === "load"
      ? t("servers.trend.loadChartAria", {
          name: serverName,
          range: rangeText,
        })
      : t("servers.trend.chartAria", {
          name: serverName,
          metric: metricLabel,
          range: rangeText,
        });

  return (
    <div
      data-slot="server-trend-chart"
      data-chart={chart.key}
      data-series={chart.lines.map((line) => line.key).join(",")}
      data-points={samples.total}
      data-valid-points={chart.lines.reduce(
        (sum, line) =>
          sum + line.values.filter((value) => value !== null).length,
        0,
      )}
      data-segments={geometries.reduce(
        (sum, item) => sum + item.geometry.segments,
        0,
      )}
      className={cn(chart.variant === "mini" && "mt-4")}
    >
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-none text-muted-foreground">
        {chart.lines.map((line) => (
          <span
            key={line.key}
            data-slot="server-trend-legend"
            data-series={line.key}
            className="inline-flex min-w-0 items-center gap-1.5"
          >
            <LegendSwatch tone={line.tone} dashed={line.dashed} />
            <span className="truncate">{t(SERIES_LABEL_KEYS[line.key])}</span>
          </span>
        ))}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {chart.axis.unit === "rate" ? (
            <span>{t("servers.trend.axisRate")}</span>
          ) : null}
          {showSamples ? (
            <span data-slot="server-trend-samples" className="tnum">
              {t("servers.trend.samples", samples)}
            </span>
          ) : null}
        </span>
      </div>

      <div className="flex min-w-0 gap-2">
        <div
          aria-hidden="true"
          className="relative w-9 shrink-0 self-stretch text-[11px] leading-none text-muted-foreground"
        >
          {chart.axis.ticks.map((tick) => (
            <span
              key={tick}
              data-tick={tick}
              className="tnum absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${trendY(tick, chart.axis)}%` }}
            >
              {formatAxisTick(tick, chart.axis.unit)}
            </span>
          ))}
        </div>

        <div
          role="img"
          aria-label={ariaLabel}
          className={cn(
            "relative min-w-0 flex-1 select-none border-b border-border",
            chart.variant === "mini"
              ? "h-[72px] sm:h-[84px]"
              : "h-[180px] sm:h-[220px]",
          )}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="0%"
                  stopColor="var(--primary)"
                  stopOpacity={0.14}
                />
                <stop
                  offset="100%"
                  stopColor="var(--primary)"
                  stopOpacity={0}
                />
              </linearGradient>
            </defs>

            {chart.axis.ticks
              .filter((tick) => tick !== 0)
              .map((tick) => (
                <line
                  key={`grid-${tick}`}
                  x1={0}
                  x2={100}
                  y1={trendY(tick, chart.axis)}
                  y2={trendY(tick, chart.axis)}
                  stroke="currentColor"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                  className="text-border"
                />
              ))}

            {geometries.map(({ line, geometry }) =>
              line.area && geometry.area !== null ? (
                <path
                  key={`area-${line.key}`}
                  d={geometry.area}
                  fill={`url(#${gradientId})`}
                  stroke="none"
                />
              ) : null,
            )}

            {geometries.map(({ line, geometry }) =>
              geometry.line === null ? null : (
                <path
                  key={`line-${line.key}`}
                  data-series={line.key}
                  d={geometry.line}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray={line.dashed ? "4 3" : undefined}
                  vectorEffect="non-scaling-stroke"
                  className={
                    line.tone === "primary"
                      ? "text-primary"
                      : "text-muted-foreground"
                  }
                />
              ),
            )}
          </svg>

          {geometries.flatMap(({ line, geometry }) =>
            geometry.isolated.map((point) => (
              <span
                key={`isolated-${line.key}-${point.index}`}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  line.tone === "primary"
                    ? "bg-primary"
                    : "bg-muted-foreground",
                )}
                style={{ left: `${point.x}%`, top: `${point.y}%` }}
              />
            )),
          )}

          {hasData ? null : (
            <span
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground"
            >
              —
            </span>
          )}
        </div>
      </div>

      {chart.showTimeAxis ? (
        <div className="mt-1.5 pl-11">
          <div
            aria-hidden="true"
            data-slot="server-trend-time-axis"
            className="relative h-4 text-[11px] leading-none text-muted-foreground"
          >
            {timeTicks.map((tick, index) => (
              <span
                key={`${tick.index}-${tick.label}`}
                className={cn(
                  "tnum absolute top-0 whitespace-nowrap",
                  index === 0
                    ? "translate-x-0"
                    : index === timeTicks.length - 1
                      ? "-translate-x-full"
                      : "-translate-x-1/2",
                )}
                style={{ left: `${trendX(tick.index, times.length)}%` }}
              >
                {tick.label}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function TrendStats({ stats }: { stats: TrendStat[] }) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "grid gap-x-4 gap-y-3",
        stats.length === 4 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3",
      )}
    >
      {stats.map((stat) => (
        <div
          key={stat.key}
          data-slot="server-trend-stat"
          data-stat={stat.key}
          data-value={stat.value ?? ""}
          data-empty={stat.value === null ? "true" : undefined}
          className="min-w-0"
        >
          <div className="truncate text-[11px] leading-tight text-muted-foreground">
            {t(STAT_LABEL_KEYS[stat.key])}
          </div>
          <div
            data-slot="server-trend-stat-value"
            className="tnum mt-1 truncate text-xl leading-none font-semibold"
          >
            {statText(stat)}
          </div>
        </div>
      ))}
    </div>
  );
}

function TrendPanelView({
  panel,
  serverName,
  range,
  times,
}: {
  panel: TrendPanel;
  serverName: string;
  range: MetricRange;
  times: readonly (number | null)[];
}) {
  const { t } = useI18n();
  if (panel.empty) {
    return (
      <div
        data-slot="server-trend-empty"
        className="flex min-h-[220px] flex-col items-center justify-center rounded-lg border border-dashed border-border px-4 text-center text-xs text-muted-foreground"
      >
        {t("servers.trend.empty")}
      </div>
    );
  }

  return (
    <div data-slot="server-trend-panel" data-tab={panel.tab}>
      <TrendStats stats={panel.stats} />

      <div className="mt-4">
        {panel.charts.map((chart) => (
          <TrendChart
            key={chart.key}
            chart={chart}
            times={times}
            range={range}
            serverName={serverName}
            metricLabel={t(`servers.trend.tabs.${panel.tab}`)}
            samples={panel.samples}
            showSamples={chart.key === "main"}
          />
        ))}
      </div>

      {panel.foot ? (
        <p
          data-slot="server-trend-foot"
          className="mt-3 text-[11px] leading-none text-muted-foreground"
        >
          {t("servers.trend.usedOfTotal", {
            value:
              formatBytePair(panel.foot.used, panel.foot.total) ?? "—",
          })}
        </p>
      ) : null}
    </div>
  );
}

function TrendLoading({ tab }: { tab: TrendTab }) {
  const { t } = useI18n();
  const fourStats = tab === "network" || tab === "connections";
  const twoCharts = tab === "cpu";
  const hasFoot = tab === "memory" || tab === "disk";

  return (
    <div
      data-slot="server-trend-loading"
      data-tab={tab}
      role="status"
      aria-busy="true"
      aria-label={t("servers.trend.loading")}
      className="space-y-4"
    >
      <div
        data-slot="server-trend-loading-stats"
        className={cn(
          "grid gap-4",
          fourStats ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3",
        )}
      >
        {Array.from({ length: fourStats ? 4 : 3 }, (_, index) => (
          <div key={index} className="space-y-2">
            <Skeleton className="h-2.5 w-10" />
            <Skeleton className="h-5 w-16" />
          </div>
        ))}
      </div>

      {/* 主图：图例行 + 绘图区 +（非 CPU tab 的）时间轴，和真实 TrendChart 同高。 */}
      <div data-slot="server-trend-loading-chart" data-chart="main">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="mt-1.5 h-[180px] w-full sm:h-[220px]" />
        {twoCharts ? null : (
          <Skeleton
            data-slot="server-trend-loading-axis"
            className="mt-1.5 ml-11 h-3 w-2/3"
          />
        )}
      </div>

      {/* CPU tab 的第二张 1 分钟负载小图，不能只留一张主图的高度。 */}
      {twoCharts ? (
        <div data-slot="server-trend-loading-chart" data-chart="load">
          <Skeleton className="h-3 w-36" />
          <Skeleton className="mt-1.5 h-[72px] w-full sm:h-[84px]" />
          <Skeleton
            data-slot="server-trend-loading-axis"
            className="mt-1.5 ml-11 h-3 w-2/3"
          />
        </div>
      ) : null}

      {hasFoot ? <Skeleton className="h-3 w-40" /> : null}
    </div>
  );
}

/**
 * 管理端服务器趋势抽屉。
 *
 * 一次请求拿当前 range 的全部序列；`tab` 只决定渲染哪一段，不进 query key，
 * 所以切 tab 不重复请求。切 range 换 key、重新拉取；失败显示可重试的错误态。
 */
export function ServerTrendSheet({
  server,
  open,
  onOpenChange,
  returnFocus,
  onClosed,
}: {
  server: Server;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 关闭抽屉（X / Esc）后要归还焦点的触发按钮。 */
  returnFocus?: HTMLElement | null;
  /** 关闭动画结束、焦点归还之后调用；页面据此卸载抽屉并重置 tab / range。 */
  onClosed?: () => void;
}) {
  const { t } = useI18n();
  const [range, setRange] = useState<MetricRange>(DEFAULT_METRIC_RANGE);
  const [tab, setTab] = useState<TrendTab>("cpu");
  const drawerRef = useRef<HTMLDivElement>(null);
  const metrics = useServerMetrics(server.id, range, open);
  const times = metricTimes(metrics.data?.t);
  const panel = metrics.data ? buildTrendPanel(metrics.data, tab) : null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[760px]"
        onOpenAutoFocus={(event) => {
          // 默认焦点会落在第一个 range 按钮（1h）上；抽屉打开时先把焦点
          // 放在容器，读屏从标题开始，也不会误触 range。
          event.preventDefault();
          drawerRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          // Radix 默认会尝试恢复 previousFocus；这里显式归还给行内触发按钮，
          // 并且只在关闭动画结束后执行（FocusScope 在 Presence 卸载时调用）。
          const target = pickConnectedFocusTarget(returnFocus ?? null, null);
          if (target) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
          // 动画已经结束，此时卸载不会截断关闭动效；下次打开回到默认 tab。
          onClosed?.();
        }}
      >
        <div
          ref={drawerRef}
          data-slot="server-trend-drawer"
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain outline-none"
        >
          <SheetHeader className="gap-2 border-b border-border px-4 pr-12 sm:px-5">
            <div className="flex min-w-0 items-center gap-2">
              <TrendingUpIcon
                aria-hidden="true"
                className="icon-md shrink-0 text-primary"
              />
              <SheetTitle className="min-w-0 truncate text-base">
                {server.name}
              </SheetTitle>
              <Badge variant="secondary" className="shrink-0 font-normal">
                {t("servers.trend.title")}
              </Badge>
            </div>
            <SheetDescription className="sr-only">
              {t("servers.trend.desc", { name: server.name })}
            </SheetDescription>
            <div className="flex flex-wrap items-center gap-2">
              <TrendStatusBadge server={server} />
              <div
                role="group"
                aria-label={t("servers.trend.rangeAria")}
                className="ml-auto flex flex-wrap items-center gap-1"
              >
                {METRIC_RANGES.map((option) => {
                  const active = option === range;
                  return (
                    <Button
                      key={option}
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-pressed={active}
                      aria-label={t(`servers.trend.rangeLabel.${option}`)}
                      data-slot="server-trend-range"
                      data-range={option}
                      data-active={active ? "true" : undefined}
                      className={cn(
                        "rounded-full px-2 font-normal",
                        active
                          ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                          : "text-muted-foreground",
                      )}
                      onClick={() => setRange(option)}
                    >
                      {option}
                    </Button>
                  );
                })}
              </div>
            </div>
          </SheetHeader>

          <div className="p-4 sm:p-5">
            <Tabs
              value={tab}
              onValueChange={(value) => {
                if ((TREND_TABS as readonly string[]).includes(value)) {
                  setTab(value as TrendTab);
                }
              }}
            >
              <ScrollFade>
                <TabsList
                  aria-label={t("servers.trend.tabsAria")}
                  className="w-max max-w-none"
                >
                  {TREND_TABS.map((option) => (
                    <TabsTrigger
                      key={option}
                      value={option}
                      data-tab={option}
                    >
                      {t(`servers.trend.tabs.${option}`)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </ScrollFade>

              <TabsContent value={tab} className="mt-4">
                {metrics.isPending ? (
                  <TrendLoading tab={tab} />
                ) : metrics.isError ? (
                  <ListError
                    title={t("servers.trend.loadFailed")}
                    message={errorText(
                      metrics.error,
                      t("servers.trend.loadError"),
                    )}
                    retrying={metrics.isFetching}
                    onRetry={() => void metrics.refetch()}
                  />
                ) : panel ? (
                  <TrendPanelView
                    panel={panel}
                    serverName={server.name}
                    range={range}
                    times={times}
                  />
                ) : null}
              </TabsContent>
            </Tabs>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
