import { useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  ChartTooltipDivider,
  ChartTooltipHeading,
  ChartTooltipRow,
  ChartTooltipShell,
} from "@/components/overview/ChartTooltipShell";
import { MeNumber } from "@/components/me/MeNumber";
import { Button } from "@/components/ui/button";
import type { TrafficDay } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import {
  ME_TRAFFIC_EMPTY_HEIGHT,
  ME_TRAFFIC_RANGES,
  formatMeTrafficTick,
  formatTrafficCumulativeTick,
  formatTrafficDayLabel,
  meTrafficAxis,
  meTrafficSlots,
  trafficBarDelayMs,
  trafficBarParts,
  trafficBarPercent,
  trafficCumulativeAxisTicks,
  trafficCumulativePath,
  trafficDayTotal,
  trafficWeightedCumulativePoints,
  trafficWeightedDayTotal,
  trafficXAxisTickIndices,
  type MeTrafficRange,
} from "@/lib/meTrafficBars";
import { useI18n } from "@/i18n";

/** tooltip 固定宽度与估算高度：用于把它夹在图表容器内，避免溢出。 */
const TOOLTIP_WIDTH = 176;
const TOOLTIP_HEIGHT = 160;
const TOOLTIP_GAP = 8;

interface HoverState {
  index: number;
  left: number;
  top: number;
}

/**
 * 图例：下行实心圆、上行同色浅填充圆。
 *
 * 上行柱是 `primary/30` 的实色浅填充，不再用斜纹；图例样本与柱同色，
 * 悬停时整根柱提亮，仍能看出上下两段的分界。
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
          className="size-2 rounded-full bg-primary/30"
        />
        {t("trafficChart.uplink")}
      </span>
    </div>
  );
}

/**
 * 右上角总量 chip；无采样显示 `—`，不能把「不知道」写成 0。
 * 前面的范围文案跟着 7 / 30 天切换走（近 7 天 / 近 30 天）。
 */
export function MeTrafficTotalChip({
  total,
  range,
}: {
  total: number | null;
  range: MeTrafficRange;
}) {
  const { t } = useI18n();
  return (
    <span
      data-slot="me-traffic-total-chip"
      data-range={range}
      data-metering="weighted"
      title={t("me.traffic.chipTitle")}
      className="inline-flex min-h-7 items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2.5 text-xs text-muted-foreground"
    >
      {t(range === 30 ? "me.traffic.range30" : "me.traffic.range7")}
      {/* 顶部数字是计费量（weighted），与下面原始上下行柱区分开。 */}
      <span
        data-slot="me-traffic-weighted-tag"
        className="text-[11px] leading-none text-muted-foreground"
      >
        {t("me.traffic.weightedTag")}
      </span>
      <MeNumber
        slot="me-traffic-total"
        text={total === null ? "—" : formatBytes(total)}
        // chip 是注脚级信息，不能沿用卡片主数值的 22px；13px 才和范围文案同层。
        valueClassName="text-[13px] leading-none"
        unitClassName="text-[11px] leading-none"
      />
    </span>
  );
}

/**
 * 卡头的 7 天 / 30 天 segmented 控件。
 *
 * 两个按钮共用一条外框，选中项用 `secondary` 底；`whitespace-nowrap` 保证
 * 390 下「近 30 天」不会被拆成两行，`shrink-0` 让整组先换行到下一行，
 * 而不是被图例 / chip 挤扁。
 */
export function MeTrafficRangeSwitch({
  value,
  onChange,
}: {
  value: MeTrafficRange;
  onChange: (range: MeTrafficRange) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-slot="me-traffic-range"
      role="group"
      aria-label={t("me.traffic.rangeAria")}
      className="flex shrink-0 items-center gap-0.5 rounded-md border border-border p-0.5"
    >
      {ME_TRAFFIC_RANGES.map((range) => (
        <Button
          key={range}
          type="button"
          size="sm"
          variant={range === value ? "secondary" : "ghost"}
          aria-pressed={range === value}
          data-slot="me-traffic-range-option"
          data-range={range}
          onClick={() => onChange(range)}
          className="h-7 whitespace-nowrap px-2.5 text-xs"
        >
          {t(range === 30 ? "me.traffic.range30" : "me.traffic.range7")}
        </Button>
      ))}
    </div>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * 流量用量柱图：`range` 决定 7 根还是 30 根堆叠柱（下行实色 / 上行同色浅填充）
 * + 累计曲线。
 *
 * - y 轴固定 4 个标签 + 4 条虚线网格（含 0 基线），步长随窗口日峰值自适应；
 * - 柱高按「下行 + 上行」占轴顶的比例，宽屏 420ms 从底部生长；30 根时
 *   单根更窄、入场延迟压缩，整组仍在 360ms 内长完；
 * - 累计曲线按计费量（`weighted`）累加，从 0 到窗口计费总量（与顶部
 *   chip、套餐卡同口径）；右轴 3 个刻度（0 / 中点 / 总量），用 `--chart-secondary`
 *   （亮色蓝紫 / 暗色 warning 橙）与蓝色柱子区分；空数据不画；
 * - 悬停某天给 tooltip（日期 / 下行 / 上行 / 合计 / 当天累计）；
 * - 7 天窗口每个日期都有 x 轴刻度；30 天只保留 6 个（首尾必选），避免拥挤；
 * - 整窗没有采样时画满 `range` 根 2px 空柱，chip 显示 `—`；
 * - 读屏用户从 sr-only 逐日表取数，不依赖鼠标 tooltip。
 */
export function MeTrafficBars({
  days,
  range,
}: {
  days: readonly TrafficDay[] | null | undefined;
  range: MeTrafficRange;
}) {
  const { t } = useI18n();
  const chartRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverState | null>(null);

  // 30 天窗口固定 30 个槽位；空态（整窗全 0）也保留日期标签，只是每根柱
  // 只剩 2px 的基线；chip 的 — 由上层用 weighted 的 trafficWindowTotal 决定。
  const slots = meTrafficSlots(days, range);
  const tickIndices = trafficXAxisTickIndices(slots.length);
  const dataMax = slots.reduce(
    (max, day) => Math.max(max, day ? trafficDayTotal(day) : 0),
    0,
  );
  const axis = meTrafficAxis(dataMax);
  // 累计线按计费量（weighted）累加，终点与顶部 chip、套餐卡口径一致；
  // 30 天时仍是 30 个点、30 根柱的中心（柱本身仍是原始上下行）。
  const cumulativePoints = trafficWeightedCumulativePoints(slots, range);
  const cumulativeTotal = cumulativePoints.at(-1)?.cumulative ?? 0;
  const cumulativeTicks = trafficCumulativeAxisTicks(cumulativeTotal);
  const cumulativePath = trafficCumulativePath(cumulativePoints, {
    fromOrigin: true,
  });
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
        <div className="absolute top-0 right-10 bottom-6 left-9 sm:right-12 sm:left-11">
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
            data-bars={slots.length}
            className="absolute inset-0 grid items-end"
            // 列数跟范围走：7 / 30 根等分；minmax(0,1fr) 防止 30 根把容器撑宽。
            style={{
              gridTemplateColumns: `repeat(${slots.length}, minmax(0, 1fr))`,
            }}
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
                        animationDelay: `${trafficBarDelayMs(slots.length, index)}ms`,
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
                        className="w-full bg-primary/30"
                        style={{ flexGrow: parts.uplink, flexBasis: 0 }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/*
            累计曲线叠在柱子上方：x 仍是当前范围的柱中心，y 从基线（累计 0）
            升到轴顶（窗口总量）。总量为 0 时没有趋势，曲线、圆点和右轴都不渲染。
          */}
          {cumulativeTotal > 0 ? (
            <>
              <svg
                data-slot="me-traffic-cumulative"
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <path
                  data-slot="me-traffic-cumulative-line"
                  d={cumulativePath}
                  fill="none"
                  stroke="var(--chart-secondary)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              {cumulativePoints.map((point) => (
                <span
                  key={`cumulative-${point.index}`}
                  data-slot="me-traffic-cumulative-dot"
                  data-cumulative={point.cumulative}
                  aria-hidden="true"
                  className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-card"
                  style={{
                    left: `${point.x}%`,
                    top: `${point.y}%`,
                    backgroundColor: "var(--chart-secondary)",
                  }}
                />
              ))}
            </>
          ) : null}
        </div>

        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-6 left-0 w-9 sm:w-11"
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

        {/*
          右轴只服务累计曲线：0 / 中点 / 总量。刻度与左轴同样吸在绘图区上下沿，
          单位随总量在 MB / GB / TB 之间切换。
        */}
        {cumulativeTotal > 0 ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-0 bottom-6 w-10 sm:w-12"
          >
            {cumulativeTicks.map((tick) => (
              <span
                key={`cumulative-tick-${tick}`}
                data-slot="me-traffic-cumulative-tick"
                className="absolute right-0 w-full -translate-y-1/2 whitespace-nowrap text-right text-[11px] text-muted-foreground tabular-nums"
                style={{ top: `${(1 - tick / cumulativeTotal) * 100}%` }}
              >
                {formatTrafficCumulativeTick(tick, cumulativeTotal)}
              </span>
            ))}
          </div>
        ) : null}

        {/*
          x 轴日期只渲染 tickIndices：7 天全显示；30 天压到 6 个（首尾都在）。
          标签绝对定位在柱中心，宽度不跟 1/30 的小格子走，因此不会被截断，
          也不会把容器撑宽。
        */}
        <div
          data-slot="me-traffic-x-axis"
          data-ticks={tickIndices.length}
          className="absolute right-10 bottom-0 left-9 h-6 text-[11px] tracking-tight text-muted-foreground tabular-nums sm:right-12 sm:left-11 sm:tracking-normal"
        >
          {tickIndices.map((index) => (
            <span
              key={slots[index]?.date ?? `x-empty-${index}`}
              data-slot="me-traffic-xtick"
              className="absolute top-1 -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${((index + 0.5) / slots.length) * 100}%` }}
            >
              {slots[index] ? formatTrafficDayLabel(slots[index].date) : ""}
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
                  <span className="size-2 shrink-0 rounded-full bg-primary/30" />
                }
              />
              <ChartTooltipDivider />
              <ChartTooltipRow
                label={t("me.traffic.total")}
                value={formatBytes(hoveredParts?.total)}
              />
              <ChartTooltipRow
                label={t("trafficChart.weighted")}
                value={formatBytes(trafficWeightedDayTotal(hovered))}
              />
              {cumulativeTotal > 0 ? (
                <ChartTooltipRow
                  label={t("trafficChart.cumulative")}
                  value={formatBytes(cumulativePoints[hover.index]?.cumulative ?? 0)}
                  marker={
                    <span
                      className="h-0.5 w-3.5 shrink-0 rounded-full"
                      style={{ backgroundColor: "var(--chart-secondary)" }}
                    />
                  }
                />
              ) : null}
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
              <th scope="col">{t("trafficChart.weighted")}</th>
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
                  <td>{formatBytes(trafficWeightedDayTotal(day))}</td>
                </tr>
              ) : (
                <tr key={`empty-${index}`}>
                  <th scope="row">—</th>
                  <td>—</td>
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
