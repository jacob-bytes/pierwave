import { useId, useMemo } from "react";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import type { PublicMetrics24h } from "@/lib/api";
import { formatByteValue } from "@/lib/bytes";
import {
  countReading,
  isolatedIndices,
  loadReading,
  pairReading,
  percentReading,
  rateReading,
  resourcePanels,
  resourceY,
  type ResourceAxis,
  type ResourcePanelData,
  type ResourcePanelLine,
  type ResourceSeriesKey,
} from "@/lib/resourceMetrics";
import { formatClockTime } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * 公开详情底部整宽「资源趋势」：24 小时资源的五张纵向面板。
 *
 * 取代原来的单图 + Tab：
 *
 * 1. CPU 与负载 —— CPU% 面积走左轴，load1 折线走右轴；
 * 2. 内存 · 容量 —— 已用字节面积，轴 0–容量；
 * 3. 硬盘 · 容量 —— 同上；
 * 4. 网络速率 —— ↓ / ↑ 两条面积 + 线，对数轴（地板 1 KB/s，0 与低于地板的
 *    读数抬到地板再画，头部仍读原值）；
 * 5. 连接与进程 —— 连接数左轴、进程数右轴。
 *
 * 视觉与数据纪律：
 * - 每张面板独立 Card（p-4），标题 12px muted，图高 390 约 120px / 桌面 150px，
 *   面板间距 12px；
 * - 面积渐变 0.24 → 0，线 1.5px、无动画；只有水平虚线网格；
 * - 左轴固定 68px、右轴 36px，没有右轴的面板也保留 36px 占位，
 *   五张图的 x 轴因此逐像素对齐；
 * - x 轴 4 个时刻 + 右端「现在」，y 轴 4 档；
 * - null 是缺口：折线与面积在缺口处抬笔断开，不插值；0 是有效读数；
 * - 头部读数取面板**最后画出来的点**；当前桶是缺口时回退到更早的最后有效
 *   采样，并用 title / data-last-time 标出时间，不把旧值冒充「当前」；
 * - 覆盖率 < 10% 的面板单独进入「数据积累中」（按各自序列判断），
 *   不再用一个 Tab 的覆盖率替其它面板决定；
 * - 连接 / 进程两条数组都缺失时（公开开关关闭）不渲染第五张空面板；
 * - `metrics_24h` 为 null 时由调用方整块不渲染。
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
function Accumulating({ panel }: { panel: ResourcePanelData }) {
  const { t } = useI18n();
  const { coverage } = panel;
  const start = formatClockTime(coverage.firstTime).slice(0, 5);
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

function ResourcePlot({
  panel,
  title,
  serverName,
  uid,
}: {
  panel: ResourcePanelData;
  title: string;
  serverName: string;
  uid: string;
}) {
  const { t } = useI18n();
  const base = `pw-resource-${uid}-${panel.key}`;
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
          data-slot="resource-plot"
          data-panel={panel.key}
          role="img"
          aria-label={`${t("publicStatus.detail.resourceAria", {
            name: serverName,
          })} · ${title}`}
          data-points={panel.samples}
          data-segments={segments}
          data-series-count={panel.lines.length}
          data-tier={panel.coverage.tier}
          className={cn(
            "relative min-w-0 flex-1 overflow-visible border-b border-border select-none",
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
          {panel.tickIndices.map((index) => {
            const ts = panel.times[index];
            const clock = formatClockTime(ts);
            return (
              <span
                key={`tick-${index}`}
                data-slot="resource-xaxis-label"
                className="tnum whitespace-nowrap"
              >
                {clock === "—" ? clock : clock.slice(0, 5)}
              </span>
            );
          })}
          <span
            data-slot="resource-xaxis-label"
            data-now="true"
            className="whitespace-nowrap"
          >
            {t("publicStatus.detail.now")}
          </span>
        </div>
        <span className={cn("shrink-0", RIGHT_AXIS_WIDTH)} />
      </div>
    </div>
  );
}

function ResourcePanel({
  panel,
  serverName,
  uid,
}: {
  panel: ResourcePanelData;
  serverName: string;
  uid: string;
}) {
  const { t } = useI18n();
  const title = panelTitle(panel, t);

  return (
    <Card
      data-slot="resource-panel"
      data-panel={panel.key}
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
        <Accumulating panel={panel} />
      ) : (
        <ResourcePlot
          panel={panel}
          title={title}
          serverName={serverName}
          uid={uid}
        />
      )}
    </Card>
  );
}

export function ResourceTrendCard({
  metrics,
  serverName,
  className,
}: {
  metrics: PublicMetrics24h;
  serverName: string;
  className?: string;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const panels = useMemo(() => resourcePanels(metrics), [metrics]);

  return (
    <section
      data-slot="detail-resource-trend"
      className={cn("flex min-w-0 flex-col gap-3", className)}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
          {t("publicStatus.detail.resourceTrend")}
        </h2>
        <span
          data-slot="resource-range"
          className="tnum shrink-0 text-[11px] text-muted-foreground"
        >
          {t("publicStatus.detail.resourceRange")}
        </span>
      </div>

      {panels.map((panel) => (
        <ResourcePanel
          key={panel.key}
          panel={panel}
          serverName={serverName}
          uid={uid}
        />
      ))}
    </section>
  );
}
