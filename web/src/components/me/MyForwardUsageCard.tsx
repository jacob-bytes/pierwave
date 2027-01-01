import { useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { ArrowRightLeftIcon, ChartColumnIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
import { MeNumber } from "@/components/me/MeNumber";
import {
  ChartTooltipHeading,
  ChartTooltipRow,
  ChartTooltipShell,
} from "@/components/overview/ChartTooltipShell";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import {
  forwardUsageName,
  sortUsageRows,
} from "@/lib/forwardUsage";
import {
  ME_FORWARD_CHAIN_DAYS,
  forwardChainAxis,
  forwardChainChart,
  forwardChainDayLabel,
  forwardChainDayPositions,
  forwardChainSeries,
  isForwardChainEmpty,
  type ForwardChainAxis,
} from "@/lib/meForwardChainUsage";
import { useMyForwardUsage } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/** 折线、圆点与日期标签共用的 viewBox（0..100 的百分比坐标系）。 */
const CHART_UNITS = 100;
/** 汇总数字：18px 等宽；单位 11px muted（MeNumber 默认 22px 对两段并排太大）。 */
const SUMMARY_VALUE_CLASS = "text-[18px] leading-none";
const SUMMARY_UNIT_CLASS = "text-[11px] leading-none";
/** tooltip 固定宽度与估算高度：用于把它夹在卡片内，避免溢出。 */
const TOOLTIP_WIDTH = 184;
const TOOLTIP_HEIGHT = 120;
const TOOLTIP_GAP = 8;
/**
 * 左侧 y 轴槽宽（48px，右侧留 6px 与绘图区隔开）：11px 的「100 MB」
 * 「300 MB」右对齐放得下（更长的「1000 MB」向卡片留白借几 px）；
 * 390 下绘图区仍有 262px ≥ 200px，不被刻度标签挤压。
 */
const Y_AXIS_WIDTH_CLASS = "w-12";

interface HoverState {
  index: number;
  left: number;
  top: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function seriesSwatch(series: "forward" | "chain") {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "h-0.5 w-4 shrink-0 rounded-full",
        series === "forward" ? "bg-primary" : "bg-chart-secondary",
      )}
    />
  );
}

/**
 * 左侧 y 轴：固定槽宽、标签右对齐，刻度按 `axis.max` 的百分比定位。
 *
 * 只有 `axis.max > 0` 时才有网格（见调用方）；全 0 时这里只留一档 `0`。
 * 读屏数值走下方逐日表，轴线本身 `aria-hidden`。
 */
function ChartYAxis({
  axis,
  inset,
}: {
  axis: ForwardChainAxis;
  /** 绘图区没有时（空态）用 `inset-y-0`，0 档落在左下角。 */
  inset: string;
}) {
  return (
    <div
      data-slot="me-forward-usage-y-axis"
      data-axis-max={axis.max}
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute left-0 text-[11px] leading-none text-muted-foreground tabular-nums",
        Y_AXIS_WIDTH_CLASS,
        inset,
      )}
    >
      {axis.ticks.map((tick, index) => (
        <span
          key={`${tick}-${index}`}
          data-slot="me-forward-usage-y-tick"
          data-tick-value={tick}
          className="absolute right-1.5 -translate-y-1/2 whitespace-nowrap text-right"
          style={{ top: `${axis.max > 0 ? (1 - tick / axis.max) * 100 : 100}%` }}
        >
          {axis.labels[index] ?? "0"}
        </span>
      ))}
    </div>
  );
}

/**
 * 「我的转发」下方的小块只读用量：固定近 7 天，不给窗口切换。
 *
 * 卡头两段汇总与两条折线都走 `weighted`（计费口径），与套餐费用一致；
 * 明细表仍只列普通转发——链入口没有 `by_chain`，不伪造逐链明细。
 */
export function MyForwardUsageCard() {
  const { t } = useI18n();
  const usage = useMyForwardUsage(ME_FORWARD_CHAIN_DAYS);
  const data = usage.data;
  const deletedLabel = t("forwardUsage.deleted");
  const rows = sortUsageRows(data?.by_forward);
  const series = forwardChainSeries(data?.days);
  const empty = data ? isForwardChainEmpty(series, data.by_forward) : false;
  // 空态 / 有效点不足 2 个时返回 null：一条线都不画，也不补假的平线。
  const chart = forwardChainChart(
    series,
    data?.by_forward,
    CHART_UNITS,
    CHART_UNITS,
  );
  const positions = forwardChainDayPositions(series.dates.length);
  /** 空态只有 0 一档刻度；数据态的刻度跟 chart.axis 一起回传。 */
  const emptyAxis = forwardChainAxis(0);
  const [hover, setHover] = useState<HoverState | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);

  function showTooltip(event: ReactMouseEvent<HTMLDivElement>) {
    const box = chartRef.current?.getBoundingClientRect();
    const plot = plotRef.current?.getBoundingClientRect();
    if (!box || !plot || positions.length < 2) return;
    const ratio = (event.clientX - plot.left) / Math.max(1, plot.width);
    const index = clamp(
      Math.round(ratio * (positions.length - 1)),
      0,
      positions.length - 1,
    );
    setHover({
      index,
      left: clamp(
        event.clientX - box.left + 12,
        TOOLTIP_GAP,
        box.width - TOOLTIP_WIDTH - TOOLTIP_GAP,
      ),
      top: clamp(
        event.clientY - box.top - TOOLTIP_HEIGHT - 12,
        TOOLTIP_GAP,
        box.height - TOOLTIP_HEIGHT - TOOLTIP_GAP,
      ),
    });
  }

  return (
    <Card className="gap-4" data-slot="me-forward-usage-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ChartColumnIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("forwardUsage.meTitle")}
        </CardTitle>
        {data && !empty ? (
          <CardAction className="text-[11px] text-muted-foreground">
            {t("forwardUsage.chartBilled")}
          </CardAction>
        ) : null}
      </CardHeader>

      <CardContent aria-busy={usage.isPending}>
        {usage.isPending && !data ? (
          <div className="space-y-3">
            {[0, 1].map((index) => (
              <Skeleton key={index} className="h-10 w-full" />
            ))}
          </div>
        ) : usage.isError && !data ? (
          <ListError
            title={t("forwardUsage.loadFailed")}
            message={errorText(usage.error, t("forwardUsage.loadError"))}
            retrying={usage.isFetching}
            onRetry={() => void usage.refetch()}
          />
        ) : empty ? (
          /*
            全空：两条线都不画，保留空态；左下角只留一档 0 刻度并明确不画
            网格——没有数据时铺一排虚线只会制造噪声。
          */
          <div data-slot="me-forward-usage-empty" className="relative">
            <ChartYAxis axis={emptyAxis} inset="inset-y-0" />
            <EmptyState
              icon={ArrowRightLeftIcon}
              title={t("forwardUsage.meEmptyTitle")}
              description={t("forwardUsage.meEmptyDesc")}
            />
          </div>
        ) : (
          <div className="space-y-3" data-slot="me-forward-usage-body">
            {/*
              卡头汇总：转发 / 转发链各一段，数值等宽、单位小字；
              口径说明放在卡头右上角（见 CardAction），不和数据抢一行。
            */}
            <dl
              data-slot="me-forward-usage-summary"
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs"
            >
              <div className="flex items-baseline gap-1.5">
                <dt className="text-muted-foreground">
                  {t("forwardUsage.forwardLabel")}
                </dt>
                <dd className="flex items-baseline gap-1.5">
                  <MeNumber
                    slot="me-forward-usage-forward"
                    text={formatBytes(series.totals.forward)}
                    valueClassName={SUMMARY_VALUE_CLASS}
                    unitClassName={SUMMARY_UNIT_CLASS}
                  />
                  <span aria-hidden="true" className="text-muted-foreground/60">
                    ·
                  </span>
                </dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-muted-foreground">
                  {t("forwardUsage.chainLabel")}
                </dt>
                <dd>
                  <MeNumber
                    slot="me-forward-usage-chain"
                    text={formatBytes(series.totals.chain)}
                    valueClassName={SUMMARY_VALUE_CLASS}
                    unitClassName={SUMMARY_UNIT_CLASS}
                  />
                </dd>
              </div>
            </dl>

            {chart ? (
              <div data-slot="me-forward-usage-chart-block">
                <div
                  data-slot="me-forward-usage-legend"
                  className="mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {seriesSwatch("forward")}
                    {t("forwardUsage.forwardLabel")}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    {seriesSwatch("chain")}
                    {t("forwardUsage.chainLabel")}
                  </span>
                </div>

                <div
                  ref={chartRef}
                  data-slot="me-forward-usage-chart"
                  className="relative h-[176px]"
                >
                  {/* y 轴：与绘图区同高，刻度值来自 chart.axis（含 0）。 */}
                  <ChartYAxis axis={chart.axis} inset="top-2 bottom-7" />

                  <div
                    ref={plotRef}
                    data-slot="me-forward-usage-plot"
                    role="img"
                    aria-label={t("forwardUsage.chartAria")}
                    className="absolute bottom-7 left-12 right-0 top-2"
                    onMouseMove={showTooltip}
                    onMouseLeave={() => setHover(null)}
                  >
                    {/*
                      网格：每档刻度一条，0 档是基线不画；全 0 时
                      `axis.ticks` 只有 [0]，这里自然一条都不输出。
                    */}
                    {chart.axis.ticks
                      .filter((tick) => tick > 0)
                      .map((tick) => (
                        <span
                          key={tick}
                          data-slot="me-forward-usage-grid"
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-0 border-t border-dashed border-border opacity-60"
                          style={{
                            top: `${(1 - tick / chart.axis.max) * 100}%`,
                          }}
                        />
                      ))}

                    {/*
                      百分比坐标系：viewBox 0 0 100 100 + preserveAspectRatio=none，
                      线宽用 non-scaling-stroke 保住 2px，不随卡片宽度变粗。
                    */}
                    <svg
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 size-full overflow-visible"
                      viewBox={`0 0 ${CHART_UNITS} ${CHART_UNITS}`}
                      preserveAspectRatio="none"
                    >
                      <path
                        data-slot="me-forward-usage-line-forward"
                        d={chart.forward}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        vectorEffect="non-scaling-stroke"
                      />
                      <path
                        data-slot="me-forward-usage-line-chain"
                        d={chart.chain}
                        fill="none"
                        stroke="var(--chart-secondary)"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>

                    {hover ? (
                      <>
                        {(["forward", "chain"] as const).map((key) => {
                          const point = chart.points[hover.index]?.[key];
                          if (!point) return null;
                          return (
                            <span
                              key={key}
                              data-slot={`me-forward-usage-dot-${key}`}
                              aria-hidden="true"
                              className={cn(
                                "pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-card",
                                key === "forward" ? "bg-primary" : "bg-chart-secondary",
                              )}
                              style={{
                                left: `${point.x}%`,
                                top: `${point.y}%`,
                              }}
                            />
                          );
                        })}
                      </>
                    ) : null}
                  </div>

                  {/*
                    x 轴：7 个业务日，与绘图区左缘对齐；首尾标签吸边不越界。
                    390 下绘图区只有 ~262px，首尾标签各向外让 6px（仍在卡片
                    留白内）并收紧字距，避免 「11/24」「11/25」贴在一起。
                  */}
                  <div
                    aria-hidden="true"
                    className="absolute bottom-0 left-12 right-0 h-6 text-[11px] text-muted-foreground tabular-nums max-sm:tracking-tighter"
                  >
                    {series.dates.map((day, index) => (
                      <span
                        key={`${day}-${index}`}
                        data-slot="me-forward-usage-day"
                        className={cn(
                          "absolute top-1 whitespace-nowrap max-sm:top-2",
                          index === 0
                            ? "max-sm:-translate-x-1.5"
                            : index === series.dates.length - 1
                              ? "-translate-x-full max-sm:-translate-x-[calc(100%-0.375rem)]"
                              : "-translate-x-1/2",
                        )}
                        style={{ left: `${positions[index] ?? 0}%` }}
                      >
                        {forwardChainDayLabel(day)}
                      </span>
                    ))}
                  </div>

                  {hover ? (
                    <ChartTooltipShell
                      data-slot="me-forward-usage-tooltip"
                      role="tooltip"
                      className="pointer-events-none absolute z-10 w-[184px] max-w-none p-2.5"
                      style={{ left: hover.left, top: hover.top }}
                    >
                      <ChartTooltipHeading>
                        {series.dates[hover.index] || "—"}
                      </ChartTooltipHeading>
                      <div className="flex flex-col gap-1">
                        <ChartTooltipRow
                          label={t("forwardUsage.forwardLabel")}
                          value={formatBytes(series.forward[hover.index])}
                          marker={seriesSwatch("forward")}
                        />
                        <ChartTooltipRow
                          label={t("forwardUsage.chainLabel")}
                          value={formatBytes(series.chain[hover.index])}
                          marker={seriesSwatch("chain")}
                        />
                      </div>
                    </ChartTooltipShell>
                  ) : null}
                </div>

                {/* 读屏从逐日表取数，不依赖鼠标悬停的 tooltip。 */}
                <div className="sr-only">
                  <table data-slot="me-forward-usage-data-table">
                    <caption>{t("forwardUsage.chartAria")}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{t("forwardUsage.day")}</th>
                        <th scope="col">{t("forwardUsage.forwardLabel")}</th>
                        <th scope="col">{t("forwardUsage.chainLabel")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {series.dates.map((day, index) => (
                        <tr key={`${day}-${index}`}>
                          <th scope="row">{forwardChainDayLabel(day)}</th>
                          <td>{formatBytes(series.forward[index])}</td>
                          <td>{formatBytes(series.chain[index])}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {rows.length > 0 ? (
              <div className="space-y-1.5" data-slot="me-forward-usage-by-forward">
                <p className="text-[11px] text-muted-foreground">
                  {t("forwardUsage.byForwardTitle")}
                </p>
                <div className="grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] items-baseline gap-2 text-[11px] text-muted-foreground">
                  <span />
                  <span className="text-right">{t("forwardUsage.raw")}</span>
                  <span className="text-right">{t("forwardUsage.billed")}</span>
                </div>

                <ul className="divide-y divide-border">
                  {rows.map((row) => (
                    <li
                      key={row.forward_id}
                      className="grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] items-baseline gap-2 py-2 text-xs first:pt-0 last:pb-0"
                    >
                      <span
                        className="min-w-0 truncate text-foreground/90"
                        title={forwardUsageName(row, deletedLabel)}
                      >
                        {forwardUsageName(row, deletedLabel)}
                      </span>
                      <span className="text-right tabular-nums">
                        {formatBytes(row.bytes)}
                      </span>
                      <span className="text-right tabular-nums text-muted-foreground">
                        {formatBytes(row.weighted)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
