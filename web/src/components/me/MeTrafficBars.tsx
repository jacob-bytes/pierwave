import { useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  ChartTooltipDivider,
  ChartTooltipHeading,
  ChartTooltipRow,
  ChartTooltipShell,
} from "@/components/overview/ChartTooltipShell";
import { MeNumber } from "@/components/me/MeNumber";
import type { TrafficDay } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import {
  ME_TRAFFIC_BARS,
  ME_TRAFFIC_EMPTY_HEIGHT,
  formatMeTrafficTick,
  formatTrafficDayLabel,
  meTrafficAxis,
  trafficBarParts,
  trafficBarPercent,
  trafficDayTotal,
} from "@/lib/meTrafficBars";
import { useI18n } from "@/i18n";

/** demo `.up` 的斜纹：45° 反方向、1.5px 线 + 2px 间隙。 */
const UPLINK_PATTERN =
  "repeating-linear-gradient(135deg, var(--muted-foreground) 0 1.5px, transparent 1.5px 3.5px)";

/** tooltip 固定宽度与估算高度：用于把它夹在图表容器内，避免溢出。 */
const TOOLTIP_WIDTH = 176;
const TOOLTIP_HEIGHT = 128;
const TOOLTIP_GAP = 8;

interface HoverState {
  index: number;
  left: number;
  top: number;
}

/**
 * 图例：下行实心圆、上行同色斜纹。
 *
 * 只靠颜色区分上下行对色觉障碍不友好，所以上行的样本点也画成斜纹。
 */
export function MeTrafficLegend() {
  const { t } = useI18n();
  return (
    <div
      data-slot="me-traffic-legend"
      className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1.5">
        <i
          aria-hidden="true"
          className="size-2 rounded-full bg-primary"
        />
        {t("trafficChart.downlink")}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <i
          aria-hidden="true"
          className="size-2 rounded-full"
          style={{ backgroundImage: UPLINK_PATTERN }}
        />
        {t("trafficChart.uplink")}
      </span>
    </div>
  );
}

/** 右上角总量 chip；无采样显示 `—`，不能把「不知道」写成 0。 */
export function MeTrafficTotalChip({ total }: { total: number | null }) {
  const { t } = useI18n();
  return (
    <span
      data-slot="me-traffic-total-chip"
      title={t("me.traffic.chipTitle")}
      className="inline-flex min-h-7 items-center gap-1.5 rounded-full border border-border px-2.5 text-xs text-muted-foreground"
    >
      {t("me.traffic.window")}
      <MeNumber
        slot="me-traffic-total"
        text={total === null ? "—" : formatBytes(total)}
      />
    </span>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * 近 7 天用量：7 根堆叠柱（下行实色 / 上行斜纹）。
 *
 * - y 轴固定 4 个标签 + 4 条虚线网格（含 0 基线），步长随数据自适应；
 * - 柱高按「下行 + 上行」占轴顶的比例，420ms 从底部生长；
 * - 悬停某天给 tooltip（日期 / 下行 / 上行 / 合计）；
 * - 整窗没有采样时画 7 根 2px 空柱，chip 显示 `—`；
 * - 读屏用户从 sr-only 逐日表取数，不依赖鼠标 tooltip。
 */
export function MeTrafficBars({
  days,
}: {
  days: readonly TrafficDay[] | null | undefined;
}) {
  const { t } = useI18n();
  const chartRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverState | null>(null);

  // 空态（整窗全 0）也要保留日期标签：后端返回的逐日序列照常排进 7 个槽位，
  // 只是每根柱只剩 2px 的基线；chip 的 — 由上层用 trafficBarTotal 决定。
  const samples = (days ?? []).slice(-ME_TRAFFIC_BARS);
  // 不足 7 天时靠右对齐（最近的日期在最右），不伪造缺失日的柱高。
  const offset = ME_TRAFFIC_BARS - samples.length;
  const slots = Array.from({ length: ME_TRAFFIC_BARS }, (_, index) =>
    index >= offset ? (samples[index - offset] ?? null) : null,
  );
  const dataMax = slots.reduce(
    (max, day) => Math.max(max, day ? trafficDayTotal(day) : 0),
    0,
  );
  const axis = meTrafficAxis(dataMax);
  const hovered = hover ? (slots[hover.index] ?? null) : null;
  const hoveredParts = hovered ? trafficBarParts(hovered) : null;

  function showTooltip(
    index: number,
    event: ReactMouseEvent<HTMLDivElement>,
  ) {
    const chart = chartRef.current;
    if (!chart) return;
    const box = chart.getBoundingClientRect();
    const left = clamp(
      event.clientX - box.left + 12,
      TOOLTIP_GAP,
      box.width - TOOLTIP_WIDTH - TOOLTIP_GAP,
    );
    const top = clamp(
      event.clientY - box.top - TOOLTIP_HEIGHT - 12,
      TOOLTIP_GAP,
      box.height - TOOLTIP_HEIGHT - TOOLTIP_GAP,
    );
    setHover({ index, left, top });
  }

  return (
    <div data-slot="me-traffic" className="relative">
      <div
        ref={chartRef}
        data-slot="me-traffic-chart"
        role="img"
        aria-label={t("trafficChart.aria")}
        className="relative h-[236px]"
      >
        <div className="absolute top-0 right-0 bottom-6 left-11">
          {/* 4 条网格线含 0 基线（0 / step / 2·step / 3·step），与 demo 一致。 */}
          {axis.ticks.map((tick) => (
            <i
              key={tick}
              data-slot="me-traffic-gridline"
              aria-hidden="true"
              className="absolute inset-x-0 border-t border-dashed border-border"
              style={{ top: `${(1 - tick / axis.max) * 100}%` }}
            />
          ))}

          <div
            data-slot="me-traffic-bars"
            className="absolute inset-0 grid grid-cols-7 items-end"
          >
            {slots.map((day, index) => {
              const parts = trafficBarParts(day);
              const dayTotal = parts.total;
              const empty = dayTotal <= 0;

              return (
                <div
                  key={day?.date ?? `empty-${index}`}
                  data-slot="me-traffic-bar"
                  data-empty={empty ? "true" : undefined}
                  className="group/day relative flex h-full items-end justify-center"
                  onMouseEnter={(event) => {
                    if (day) showTooltip(index, event);
                  }}
                  onMouseMove={(event) => {
                    if (day) showTooltip(index, event);
                  }}
                  onMouseLeave={() => setHover(null)}
                >
                  {empty ? (
                    <span
                      data-slot="me-traffic-bar-empty"
                      aria-hidden="true"
                      className="w-[44%] max-w-11 rounded-t-[4px] bg-muted-foreground/20"
                      style={{ height: `${ME_TRAFFIC_EMPTY_HEIGHT}px` }}
                    />
                  ) : (
                    <div
                      data-slot="me-traffic-bar-stack"
                      className="me-traffic-bar flex w-[44%] max-w-11 flex-col-reverse overflow-hidden rounded-t-[4px] transition-[filter] duration-150 group-hover/day:brightness-[1.08]"
                      style={{
                        height: `${trafficBarPercent(dayTotal, axis.max)}%`,
                        minHeight: `${ME_TRAFFIC_EMPTY_HEIGHT}px`,
                        animationDelay: `${index * 40}ms`,
                      }}
                    >
                      <span
                        data-slot="me-traffic-bar-down"
                        aria-hidden="true"
                        className="w-full bg-primary"
                        style={{ flexGrow: parts.downlink, flexBasis: 0 }}
                      />
                      <span
                        data-slot="me-traffic-bar-up"
                        aria-hidden="true"
                        className="w-full"
                        style={{
                          flexGrow: parts.uplink,
                          flexBasis: 0,
                          backgroundImage: UPLINK_PATTERN,
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-6 left-0 w-11"
        >
          {axis.ticks.map((tick) => (
            <span
              key={tick}
              data-slot="me-traffic-ytick"
              className="absolute right-0 w-9 -translate-y-1/2 text-right text-[11px] text-muted-foreground tabular-nums"
              style={{ top: `${(1 - tick / axis.max) * 100}%` }}
            >
              {formatMeTrafficTick(tick, axis.max)}
            </span>
          ))}
        </div>

        <div className="absolute right-0 bottom-0 left-11 grid grid-cols-7 text-center text-[11px] text-muted-foreground tabular-nums">
          {slots.map((day, index) => (
            <span key={day?.date ?? `x-empty-${index}`} className="truncate">
              {day ? formatTrafficDayLabel(day.date) : ""}
            </span>
          ))}
        </div>

        {hover && hovered ? (
          <ChartTooltipShell
            data-slot="me-traffic-tooltip"
            role="tooltip"
            className="pointer-events-none absolute z-10 w-44 max-w-none p-2.5"
            style={{ left: hover.left, top: hover.top }}
          >
            <ChartTooltipHeading>
              {formatTrafficDayLabel(hovered.date)}
            </ChartTooltipHeading>
            <div className="flex flex-col gap-1">
              <ChartTooltipRow
                label={t("trafficChart.downlink")}
                value={formatBytes(hoveredParts?.downlink)}
                marker={
                  <span className="size-2 shrink-0 rounded-full bg-primary" />
                }
              />
              <ChartTooltipRow
                label={t("trafficChart.uplink")}
                value={formatBytes(hoveredParts?.uplink)}
                marker={
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundImage: UPLINK_PATTERN }}
                  />
                }
              />
              <ChartTooltipDivider />
              <ChartTooltipRow
                label={t("me.traffic.total")}
                value={formatBytes(hoveredParts?.total)}
              />
            </div>
          </ChartTooltipShell>
        ) : null}
      </div>

      <div className="sr-only">
        <table data-slot="me-traffic-data-table">
          <caption>{t("trafficChart.dataTableCaption")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("trafficChart.date")}</th>
              <th scope="col">{t("trafficChart.downlink")}</th>
              <th scope="col">{t("trafficChart.uplink")}</th>
              <th scope="col">{t("me.traffic.total")}</th>
            </tr>
          </thead>
          <tbody>
            {slots.map((day, index) =>
              day ? (
                <tr key={day.date}>
                  <th scope="row">{formatTrafficDayLabel(day.date)}</th>
                  <td>{formatBytes(day.downlink)}</td>
                  <td>{formatBytes(day.uplink)}</td>
                  <td>{formatBytes(trafficDayTotal(day))}</td>
                </tr>
              ) : (
                <tr key={`empty-${index}`}>
                  <th scope="row">—</th>
                  <td>—</td>
                  <td>—</td>
                  <td>—</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
