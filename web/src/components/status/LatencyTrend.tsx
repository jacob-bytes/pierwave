import { useId } from "react";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import type { PublicStatusServer } from "@/lib/api";
import {
  latencyAxis,
  latencyChartData,
  latencyGeometry,
  latencyY,
} from "@/lib/latencyChart";
import { reportedLatency } from "@/lib/publicStatus";
import { formatClockTime } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * 右栏「24 小时延迟趋势」：`server.series_24h.latency_ms` 的折线。
 *
 * - 折线在缺口处断开，不插值；孤立读数只画点，不连成假趋势；
 * - y 轴固定 3 档（0 / 中值 / 上界），x 轴 4 个时刻 + 右端「现在」，
 *   与左侧 24h 可用率图同一套刻度节奏；
 * - 摘要「小时均值 p50 / p95」/ 当前：分位统计的是 24 个小时均值（不是
 *   原始逐次探测样本），文案明确口径；当前取心跳的 `server.latency_ms`，
 *   不在序列里猜「最后一个点就是现在」；
 * - 无有效读数时只显示「暂无延迟数据」，不画基线 / 假线；
 * - 面积渐变 0.14 → 0，低饱和，不制造「冲高」的视觉。
 */

const CARD_CLASS =
  "h-full min-w-0 gap-0 rounded-xl p-4 [--card-spacing:--spacing(4)] sm:p-5";
/** 与可用率图同一高度（112）；390 允许缩到 88，减少移动端换屏成本。 */
const PLOT_HEIGHT_CLASS = "min-h-[112px] max-sm:min-h-[88px]";

function msText(value: number | null): string {
  return value === null ? "—" : String(Math.round(value));
}

function axisText(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, "");
}

function LatencyStat({
  name,
  label,
  value,
  className,
}: {
  name: string;
  label: string;
  value: number | null;
  className?: string;
}) {
  return (
    <div
      data-slot="latency-stat"
      data-stat={name}
      className={cn("min-w-0 px-2.5 first:pl-0 last:pr-0", className)}
    >
      <div className="tnum truncate text-[11px] leading-tight text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 flex min-w-0 items-baseline gap-1 whitespace-nowrap">
        {value === null ? (
          <span
            data-slot="latency-stat-value"
            data-empty="true"
            className="tnum text-[20px] leading-none font-semibold text-muted-foreground sm:text-[22px]"
          >
            —
          </span>
        ) : (
          <>
            <span
              data-slot="latency-stat-value"
              className="tnum text-[20px] leading-none font-semibold sm:text-[22px]"
            >
              {msText(value)}
            </span>
            <span className="text-xs font-normal text-muted-foreground">ms</span>
          </>
        )}
      </div>
    </div>
  );
}

export function LatencyTrendCard({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const gradientId = `pw-latency-area-${uid}`;
  const data = latencyChartData(server.series_24h);
  const current = reportedLatency(server.latency_ms);
  const axis = latencyAxis(data.max);
  const geometry = latencyGeometry(data.values, axis.top);
  const hasTrend = geometry.line !== null;
  const length = data.values.length;
  const xOf = (index: number): number =>
    length <= 1 ? 50 : (index / (length - 1)) * 100;
  const lastIndex = data.values.reduce<number>(
    (last, value, index) => (value === null ? last : index),
    -1,
  );
  const isolated =
    hasTrend || data.samples === 0
      ? []
      : data.values.flatMap((value, index) =>
          value === null
            ? []
            : [{ index, value, x: xOf(index), y: latencyY(value, axis.top) }],
        );
  const tickLabel = (index: number): string => {
    const ts = data.points[index]?.ts ?? null;
    if (ts === null) return "—";
    const clock = formatClockTime(ts);
    return clock === "—" ? clock : clock.slice(0, 5);
  };

  return (
    <Card
      data-slot="detail-latency-trend"
      className={cn(CARD_CLASS, "flex flex-col", className)}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
            {t("publicStatus.detail.latencyOver24h")}
          </h2>
          <span className="text-[11px] font-normal tracking-normal text-muted-foreground/70">
            {t("publicStatus.timezone")}
          </span>
        </span>
        <span className="tnum shrink-0 text-[11px] text-muted-foreground">
          {t("publicStatus.detail.samples", {
            sampled: data.samples,
            total: data.total,
          })}
        </span>
      </div>

      <div
        data-slot="latency-summary"
        className="mt-2.5 grid grid-cols-3 border-t border-border pt-2.5"
      >
        <LatencyStat
          name="p50"
          label={t("publicStatus.detail.latencyP50")}
          value={data.p50}
        />
        <LatencyStat
          name="p95"
          label={t("publicStatus.detail.latencyP95")}
          value={data.p95}
          className="border-l border-border pl-3"
        />
        <LatencyStat
          name="current"
          label={t("publicStatus.detail.latencyCurrent")}
          value={current}
          className="border-l border-border pl-3"
        />
      </div>

      {data.samples === 0 ? (
        <div
          data-slot="latency-empty"
          className="mt-2.5 flex min-h-[112px] flex-1 items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground max-sm:min-h-[88px]"
        >
          {t("publicStatus.detail.latencyEmpty")}
        </div>
      ) : (
        <div className="mt-2.5 flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 gap-2">
            <div
              data-slot="latency-yaxis"
              aria-hidden="true"
              className="relative w-9 shrink-0 self-stretch text-[11px] text-muted-foreground"
            >
              {[...axis.ticks].reverse().map((value) => (
                <span
                  key={value}
                  data-tick={value}
                  className="tnum absolute right-0 -translate-y-1/2"
                  style={{ top: `${latencyY(value, axis.top)}%` }}
                >
                  {axisText(value)}
                </span>
              ))}
            </div>

            <div
              data-slot="latency-plot"
              role="img"
              aria-label={t("publicStatus.detail.latencyAria", {
                name: server.name,
              })}
              data-points={data.samples}
              data-segments={geometry.segments}
              className={cn(
                "relative min-w-0 flex-1 overflow-visible border-b border-border select-none",
                PLOT_HEIGHT_CLASS,
              )}
            >
              {[axis.mid, axis.top].map((value) => (
                <span
                  key={value}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 border-t border-border/60"
                  style={{ top: `${latencyY(value, axis.top)}%` }}
                />
              ))}

              <svg
                aria-hidden="true"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
              >
                <defs>
                  <linearGradient
                    id={gradientId}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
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

                {geometry.area === null ? null : (
                  <path
                    data-slot="latency-area"
                    d={geometry.area}
                    fill={`url(#${gradientId})`}
                    stroke="none"
                  />
                )}

                {geometry.line === null ? null : (
                  <path
                    data-slot="latency-line"
                    data-points={data.samples}
                    data-segments={geometry.segments}
                    d={geometry.line}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                    className="text-primary"
                  />
                )}

              </svg>

              {isolated.map((point) => (
                <span
                  key={`isolated-${point.index}`}
                  data-slot="latency-isolated"
                  aria-hidden="true"
                  className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
                  style={{ left: `${point.x}%`, top: `${point.y}%` }}
                />
              ))}

              {hasTrend && lastIndex >= 0 ? (
                <span
                  data-slot="latency-end-dot"
                  aria-hidden="true"
                  className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
                  style={{
                    left: `${xOf(lastIndex)}%`,
                    top: `${latencyY(data.values[lastIndex] as number, axis.top)}%`,
                  }}
                />
              ) : null}

              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 w-px bg-primary/50"
              />
            </div>
          </div>

          <div
            data-slot="latency-xaxis"
            aria-hidden="true"
            className="mt-1.5 flex justify-between pl-11 text-[11px] leading-none text-muted-foreground"
          >
            {data.tickIndices.map((index) => (
              <span key={`latency-tick-${index}`} className="tnum">
                {tickLabel(index)}
              </span>
            ))}
            <span>{t("publicStatus.detail.now")}</span>
          </div>
        </div>
      )}

      <ul className="sr-only">
        {data.points.map((point, index) => (
          <li key={`latency-sr-${index}`}>
            {`${point.ts === null ? "—" : formatClockTime(point.ts)} · ${
              point.ms === null
                ? t("publicStatus.detail.noSample")
                : `${Math.round(point.ms)} ms`
            }`}
          </li>
        ))}
      </ul>
    </Card>
  );
}
