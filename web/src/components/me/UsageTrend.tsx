import { useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { ChartColumnIcon } from "lucide-react";
import {
  ChartTooltipDivider,
  ChartTooltipHeading,
  ChartTooltipRow,
  ChartTooltipShell,
} from "@/components/overview/ChartTooltipShell";
import { EmptyState } from "@/components/common";
import type { TrafficDay } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import {
  USAGE_WINDOW_DAYS,
  usageAxis,
  usageBarLayout,
  usageDateLabel,
  usageDateTicks,
  usageDayTotal,
  usageTickLabel,
} from "@/lib/meUsage";
import { useI18n } from "@/i18n";

const CHART_HEIGHT = 236;
const TOOLTIP_WIDTH = 176;
const TOOLTIP_HEIGHT = 150;
const TOOLTIP_GAP = 8;

interface HoverState {
  index: number;
  left: number;
  top: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * 近 30 天用量趋势：自绘 SVG 堆叠柱（下行实色、上行同色浅填充）。
 *
 * - 没有引入图表库：柱子、网格、坐标轴都是 SVG 图元，宽度跟随容器；
 * - y 轴 3 档（0 / 中值 / 上界），x 轴约 6 个日期刻度；
 * - 悬停任意一天给 tooltip（日期 / 下行 / 上行 / 合计）；
 * - 30 天全为 0 时卡片内显示空态，不画一排假柱。
 */
export function UsageTrend({
  days,
}: {
  days: readonly TrafficDay[] | null | undefined;
}) {
  const { t } = useI18n();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<HoverState | null>(null);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const update = () => setWidth(element.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const samples = (days ?? []).slice(-USAGE_WINDOW_DAYS);
  const dataMax = samples.reduce(
    (max, day) => Math.max(max, usageDayTotal(day)),
    0,
  );
  const axis = usageAxis(dataMax);
  const chartWidth = width > 0 ? width : 720;
  const left = chartWidth < 360 ? 44 : 52;
  const right = 8;
  const top = 12;
  const bottom = 26;
  const plotWidth = Math.max(1, chartWidth - left - right);
  const plotHeight = CHART_HEIGHT - top - bottom;
  const bars = usageBarLayout(samples, axis.max, {
    width: plotWidth,
    height: plotHeight,
  });
  const ticks = usageDateTicks(samples);
  const slot = plotWidth / Math.max(1, samples.length);
  const hovered = hover ? samples[hover.index] : null;

  function showTooltip(
    index: number,
    event: ReactMouseEvent<SVGRectElement>,
  ) {
    const chart = wrapRef.current;
    if (!chart) return;
    const box = chart.getBoundingClientRect();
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

  if (samples.length === 0 || axis.max <= 0) {
    return (
      <div data-slot="usage-chart-empty">
        <EmptyState
          icon={ChartColumnIcon}
          title={t("me.usage.trend.emptyTitle")}
          description={t("me.usage.trend.emptyDesc")}
          size="sm"
        />
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      data-slot="usage-chart"
      className="relative w-full"
      onMouseLeave={() => setHover(null)}
    >
      <svg
        data-slot="usage-chart-svg"
        role="img"
        aria-label={t("me.usage.trend.aria")}
        width={chartWidth}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${chartWidth} ${CHART_HEIGHT}`}
        className="block max-w-full overflow-visible"
      >
        {axis.ticks.map((tick) => {
          const y = top + (1 - tick / axis.max) * plotHeight;
          return (
            <line
              key={`grid-${tick}`}
              data-slot="usage-chart-gridline"
              x1={left}
              x2={left + plotWidth}
              y1={y}
              y2={y}
              className="stroke-border"
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {axis.ticks.map((tick) => {
          const y = top + (1 - tick / axis.max) * plotHeight;
          return (
            <text
              key={`y-${tick}`}
              data-slot="usage-chart-ytick"
              x={left - 6}
              y={y + 3.5}
              textAnchor="end"
              className="fill-muted-foreground text-[11px] tabular-nums"
            >
              {usageTickLabel(tick, axis.max)}
            </text>
          );
        })}

        {bars.map((bar) => {
          const baseY = top + plotHeight;
          const downY = baseY - bar.downHeight;
          const upY = downY - bar.upHeight;
          return (
            <g
              key={bar.date || `bar-${bar.index}`}
              data-slot="usage-chart-bar"
              data-date={bar.date}
              data-total={bar.total}
              data-downlink={bar.downlink}
              data-uplink={bar.uplink}
            >
              {bar.upHeight > 0 ? (
                <rect
                  data-slot="usage-chart-bar-up"
                  x={left + bar.x}
                  y={upY}
                  width={bar.width}
                  height={bar.upHeight}
                  rx={bar.upHeight > 2 ? 2 : 0}
                  className="fill-primary/30"
                />
              ) : null}
              {bar.downHeight > 0 ? (
                <rect
                  data-slot="usage-chart-bar-down"
                  x={left + bar.x}
                  y={downY}
                  width={bar.width}
                  height={bar.downHeight}
                  rx={bar.upHeight > 0 || bar.downHeight <= 2 ? 0 : 2}
                  className="fill-primary"
                />
              ) : null}
            </g>
          );
        })}

        {hover && bars[hover.index] ? (
          <line
            data-slot="usage-chart-cursor"
            x1={left + bars[hover.index].x + bars[hover.index].width / 2}
            x2={left + bars[hover.index].x + bars[hover.index].width / 2}
            y1={top}
            y2={top + plotHeight}
            className="stroke-foreground/25"
            strokeDasharray="3 3"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}

        {bars.map((bar) => (
          <rect
            key={`hit-${bar.index}`}
            data-slot="usage-chart-hit"
            data-index={bar.index}
            x={left + bar.index * slot}
            y={top}
            width={slot}
            height={plotHeight}
            fill="transparent"
            className="cursor-crosshair"
            onMouseEnter={(event) => showTooltip(bar.index, event)}
            onMouseMove={(event) => showTooltip(bar.index, event)}
          />
        ))}

        {ticks.map((tick) => (
          <text
            key={`x-${tick.index}`}
            data-slot="usage-chart-xtick"
            x={left + tick.index * slot + slot / 2}
            y={CHART_HEIGHT - 8}
            textAnchor="middle"
            className="fill-muted-foreground text-[11px] tabular-nums"
          >
            {tick.label}
          </text>
        ))}
      </svg>

      {hover && hovered ? (
        <ChartTooltipShell
          data-slot="usage-chart-tooltip"
          role="tooltip"
          className="pointer-events-none absolute z-10 w-44 max-w-none p-2.5"
          style={{ left: hover.left, top: hover.top }}
        >
          <ChartTooltipHeading>{hovered.date}</ChartTooltipHeading>
          <div className="flex flex-col gap-1">
            <ChartTooltipRow
              label={t("trafficChart.downlink")}
              value={formatBytes(hovered.downlink)}
              marker={<span className="size-2 shrink-0 rounded-full bg-primary" />}
            />
            <ChartTooltipRow
              label={t("trafficChart.uplink")}
              value={formatBytes(hovered.uplink)}
              marker={
                <span className="size-2 shrink-0 rounded-full bg-primary/30" />
              }
            />
            <ChartTooltipDivider />
            <ChartTooltipRow
              label={t("me.usage.table.total")}
              value={formatBytes(usageDayTotal(hovered))}
            />
          </div>
        </ChartTooltipShell>
      ) : null}

      <div className="sr-only">
        <table data-slot="usage-chart-data-table">
          <caption>{t("me.usage.trend.aria")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("me.usage.table.date")}</th>
              <th scope="col">{t("me.usage.table.downlink")}</th>
              <th scope="col">{t("me.usage.table.uplink")}</th>
              <th scope="col">{t("me.usage.table.total")}</th>
            </tr>
          </thead>
          <tbody>
            {samples.map((day) => (
              <tr key={day.date}>
                <th scope="row">{usageDateLabel(day.date)}</th>
                <td>{formatBytes(day.downlink)}</td>
                <td>{formatBytes(day.uplink)}</td>
                <td>{formatBytes(usageDayTotal(day))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
