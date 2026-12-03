import type { CSSProperties } from "react";
import { GaugeIcon, PackageIcon, TriangleAlertIcon } from "lucide-react";
import { EmptyState } from "@/components/common";
import { MeNumber } from "@/components/me/MeNumber";
import { MeStatusBadge } from "@/components/me/MeStatus";
import { Card, CardTitle } from "@/components/ui/card";
import type { TrafficDay } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import {
  OVERVIEW_TEXT_CLASS,
  hasTrafficSamples,
  proportionalHeight,
  remainingPercent,
  remainingRatio,
  todayOverAverage,
  trafficWindowTotal,
} from "@/lib/meOverview";
import { formatDate } from "@/lib/time";
import { formatSpeedLimit } from "@/lib/meNodeInsights";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import type { OverviewCardProps } from "./types";

/** 剩余流量环：与 demo 一致的 136px 直径、r=58、10px 描边。 */
const RING_RADIUS = 58;
const RING_STROKE = 10;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 迷你柱：7 个自然日槽位，28px 高；无数据只留 2px 基线。 */
const BAR_HEIGHT = 28;
const BAR_MIN_HEIGHT = 2;
const BAR_SLOTS = 7;

/** 环的几何值通过 CSS 变量交给 keyframes，避免把周长写死在样式表里。 */
type RingStyle = CSSProperties & {
  "--ring-circumference": number;
  "--ring-offset": number;
};

/**
 * 左侧剩余流量环：中心剩余额度 + 环按「剩余 / 额度」绘制。
 *
 * 载入时 700ms 从 0 画到目标位置（与 demo 的 ring-in 一致）；减弱动效时
 * 直接呈现终态。不限量画满环，中心写「不限」。
 */
function RemainingRing({
  remainingBytes,
  limitBytes,
}: {
  remainingBytes: number | null;
  limitBytes: number | null;
}) {
  const { t } = useI18n();
  const ratio = remainingRatio(remainingBytes, limitBytes);
  const remaining = formatBytes(remainingBytes);
  const hasLimit =
    limitBytes !== null && limitBytes > 0 && remainingBytes !== null;
  const style: RingStyle = {
    "--ring-circumference": RING_CIRCUMFERENCE,
    "--ring-offset": RING_CIRCUMFERENCE * (1 - ratio),
  };

  return (
    <div
      data-slot="me-plan-ring"
      role="img"
      aria-label={
        hasLimit
          ? t("me.overview.ringAria", {
              remaining,
              total: formatBytes(limitBytes),
            })
          : t("me.overview.ringAriaUnlimited", { remaining })
      }
      className="relative grid size-[120px] shrink-0 place-items-center justify-self-center sm:size-[136px] sm:justify-self-start"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 136 136"
        className="absolute inset-0 size-full -rotate-90"
      >
        <circle
          data-slot="me-plan-ring-track"
          cx="68"
          cy="68"
          r={RING_RADIUS}
          fill="none"
          strokeWidth={RING_STROKE}
          className="stroke-muted"
        />
        <circle
          data-slot="me-plan-ring-fill"
          cx="68"
          cy="68"
          r={RING_RADIUS}
          fill="none"
          strokeWidth={RING_STROKE}
          strokeLinecap="round"
          className="me-plan-ring-fill stroke-primary"
          style={style}
        />
      </svg>
      <div className="flex max-w-[88px] flex-col items-center text-center">
        <MeNumber
          slot="me-plan-ring-value"
          text={remaining}
          className="flex-nowrap justify-center gap-x-0.5"
        />
        <span className="mt-1 text-xs text-muted-foreground">
          {t("me.overview.remainingTraffic")}
        </span>
      </div>
    </div>
  );
}

/**
 * 近 7 天日均后面的迷你柱：每根 = 一个自然日的计费流量。
 *
 * 只是日序列的视觉摘要，读屏用户从下方完整趋势图（含 sr-only 逐日表）
 * 取数，所以这里 `aria-hidden`。末根（最近一天）用实色 primary，
 * 其余 55% 透明度；整窗没有采样时只留一排 2px 空柱，不画假高度。
 */
function TrafficBars({ days }: { days: readonly TrafficDay[] | null }) {
  const samples = hasTrafficSamples(days) ? (days ?? []).slice(-BAR_SLOTS) : [];
  const max = samples.reduce(
    (value, day) => Math.max(value, day.weighted),
    0,
  );
  // 不足 7 天时靠右对齐：最近的一天固定在末根，空槽留在左侧。
  const offset = BAR_SLOTS - samples.length;

  return (
    <div
      data-slot="me-traffic-mini-bars"
      aria-hidden="true"
      className="flex h-7 w-[92px] shrink-0 items-end gap-[3px]"
    >
      {Array.from({ length: BAR_SLOTS }, (_, index) => {
        const day = index >= offset ? samples[index - offset] : null;
        const height = proportionalHeight(
          day?.weighted,
          max,
          BAR_HEIGHT,
          BAR_MIN_HEIGHT,
        );
        return (
          <span
            key={day?.date ?? `empty-${index}`}
            data-slot="me-plan-spark-bar"
            data-empty={day ? undefined : "true"}
            title={
              day ? `${day.date} · ${formatBytes(day.weighted)}` : undefined
            }
            className={cn(
              "me-plan-spark-bar min-w-0 flex-1 rounded-[2px]",
              day ? "bg-primary/55" : "bg-muted-foreground/25",
              index === BAR_SLOTS - 1 && day ? "bg-primary" : null,
            )}
            style={{
              height: `${height}px`,
              animationDelay: `${index * 30}ms`,
            }}
          />
        );
      })}
    </div>
  );
}

/**
 * 概览卡：套餐指标。
 *
 * 按 demo 还原：左侧 136px 剩余流量环；右侧标题行（套餐名 + 状态徽章）、
 * 到期行（天数大字 + 日期 + 重置日）、三格指标（已用 / 今日 / 7 天日均）
 * + 每格脚注，第三格挂 7 天迷你柱（末根高亮）。
 */
export default function OverviewCardA({
  plan,
  usage,
  overQuota,
  expiryTone,
  todayBytes,
  dailyAverageBytes,
  resetDay,
  trafficDays,
}: OverviewCardProps) {
  const { t } = useI18n();

  if (!plan) {
    return (
      <Card className="p-6">
        <EmptyState
          icon={PackageIcon}
          title={t("me.overview.noPackage")}
          description={t("me.overview.noPackageDesc")}
        />
      </Card>
    );
  }

  const days = usage.days_left;
  const limit = plan.traffic_limit;
  const unlimited = limit === null || limit <= 0;
  const totalLabel = unlimited
    ? t("me.overview.unlimited")
    : formatBytes(limit ?? 0);
  // null / 0 / 脏值都表示不限速；正数折成「2 Mbps」/「1.5 Gbps」。
  const speedLimit = formatSpeedLimit(plan.speed_limit_kbps);

  const remainingPct = remainingPercent(usage.remaining_bytes, limit);
  const averageRatio = todayOverAverage(todayBytes, dailyAverageBytes);
  const windowTotal = trafficWindowTotal(trafficDays);

  const resetLabel =
    resetDay === undefined
      ? null
      : resetDay === null
        ? t("me.overview.noReset")
        : t("me.overview.resetInline", { day: resetDay });
  const expiryMeta = [
    plan.expires_at === null ? null : formatDate(plan.expires_at),
    resetLabel,
  ].filter((value): value is string => value !== null);

  return (
    <Card data-slot="me-plan-card" className="p-3.5 sm:p-6">
      <div className="grid grid-cols-1 items-center gap-2.5 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-8">
        <RemainingRing
          remainingBytes={usage.remaining_bytes}
          limitBytes={limit}
        />

        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base font-semibold tracking-[-0.01em]">
              {plan.name}
            </CardTitle>
            <MeStatusBadge status={usage.status} />
          </div>

          <div
            data-slot="me-plan-expiry"
            className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 sm:mt-1.5"
          >
            <b
              className={cn(
                "text-2xl leading-[1.1] font-semibold tracking-[-0.02em] tabular-nums",
                OVERVIEW_TEXT_CLASS[expiryTone],
              )}
            >
              {days === null ? t("me.overview.longTerm") : days}
            </b>
            {days === null ? null : (
              <span className="text-sm text-muted-foreground">
                {t("me.overview.daysLeftSuffix")}
              </span>
            )}
            {expiryMeta.length > 0 ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {expiryMeta.join(" · ")}
              </span>
            ) : null}
          </div>

          <div
            data-slot="me-plan-stats"
            className="mt-2 grid grid-cols-2 border-t border-border sm:mt-4 sm:grid-cols-3"
          >
            <div
              data-slot="me-plan-stat"
              className="min-w-0 pt-2 pr-3 sm:pt-3.5 sm:pr-5"
            >
              <p
                data-slot="me-plan-stat-label"
                className="text-xs text-muted-foreground"
              >
                {t("me.overview.used")}
              </p>
              <p
                data-slot="me-plan-stat-value"
                className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5"
              >
                <MeNumber text={formatBytes(usage.used_bytes)} />
                <span className="text-xs font-normal tracking-normal text-muted-foreground">
                  / {totalLabel}
                </span>
              </p>
              <p
                data-slot="me-plan-stat-foot"
                className="mt-2.5 hidden min-h-7 items-end text-xs text-muted-foreground sm:flex"
              >
                {remainingPct === null
                  ? null
                  : t("me.overview.remainingFootnote", {
                      percent: remainingPct,
                    })}
              </p>
            </div>

            <div
              data-slot="me-plan-stat"
              className="min-w-0 border-l border-border px-3 pt-2 sm:px-5 sm:pt-3.5"
            >
              <p
                data-slot="me-plan-stat-label"
                className="text-xs text-muted-foreground"
              >
                {t("me.overview.todayUsage")}
              </p>
              <p
                data-slot="me-plan-stat-value"
                className="mt-1.5"
                title={todayBytes === null ? t("me.noSamples") : undefined}
              >
                <MeNumber text={todayBytes === null ? "—" : formatBytes(todayBytes)} />
              </p>
              <p
                data-slot="me-plan-stat-foot"
                className="mt-2.5 hidden min-h-7 items-end text-xs text-muted-foreground sm:flex"
              >
                {averageRatio === null
                  ? null
                  : t("me.overview.vsAverage", { ratio: averageRatio })}
              </p>
            </div>

            <div
              data-slot="me-plan-stat"
              className="col-span-2 min-w-0 border-t border-border pt-2 sm:col-span-1 sm:border-t-0 sm:border-l sm:pt-3.5 sm:pl-5"
            >
              <p
                data-slot="me-plan-stat-label"
                className="text-xs text-muted-foreground"
              >
                {t("me.overview.dailyAverage")}
              </p>
              <div className="mt-1.5 flex items-end justify-between gap-3">
                <p
                  data-slot="me-plan-stat-value"
                  className="min-w-0 whitespace-nowrap"
                  title={
                    dailyAverageBytes === null ? t("me.noSamples") : undefined
                  }
                >
                  <MeNumber
                    text={
                      dailyAverageBytes === null
                        ? "—"
                        : formatBytes(dailyAverageBytes)
                    }
                  />
                </p>
                <TrafficBars days={trafficDays} />
              </div>
              <p
                data-slot="me-plan-stat-foot"
                className="mt-2 hidden items-end text-xs text-muted-foreground sm:flex"
              >
                {windowTotal === null
                  ? null
                  : t("me.overview.windowTotal", {
                      total: formatBytes(windowTotal),
                    })}
              </p>
            </div>
          </div>

          {/*
            限速只是套餐的附加事实，放在统计区之后的脚注行：390 下自己换行，
            不挤进到期行（到期天数 + 日期 + 重置日已经在 flex-wrap 里）。
          */}
          <p
            data-slot="me-plan-speed"
            data-limited={speedLimit === null ? "false" : "true"}
            title={t("me.overview.speedLimitHint")}
            className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground tabular-nums"
          >
            <GaugeIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0">
              {speedLimit === null
                ? t("me.overview.speedUnlimited")
                : t("me.overview.speedLimit", { value: speedLimit })}
            </span>
          </p>
        </div>
      </div>

      {overQuota ? (
        <p className="mt-4 flex items-center gap-1.5 text-xs text-warning">
          <TriangleAlertIcon className="size-3.5" aria-hidden="true" />
          {t("me.overview.overQuota")}
        </p>
      ) : null}
    </Card>
  );
}
