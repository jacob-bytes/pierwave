import { PackageIcon, TriangleAlertIcon } from "lucide-react";
import { EmptyState } from "@/components/common";
import { MeStatusBadge } from "@/components/me/MeStatus";
import { Card, CardContent, CardTitle } from "@/components/ui/card";
import type { TrafficDay } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { OVERVIEW_TEXT_CLASS, hasTrafficSamples } from "@/lib/meOverview";
import { formatDate } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import type { OverviewCardProps } from "./types";

/** 迷你柱的高度上限 / 下限（px）；空态柱只留一条基线。 */
const BAR_HEIGHT = 28;
const BAR_MIN_HEIGHT = 2;
const BAR_SLOTS = 7;

/**
 * 7 天日均后面的迷你柱：每根柱子 = 一个自然日的计费流量。
 *
 * 只是日序列的视觉摘要，读屏用户由下方完整趋势图（含 sr-only 逐日表）
 * 取数，所以这里 `aria-hidden`，每根柱子用 title 给鼠标用户日期与数值。
 * 整窗没有采样时不画假高度，只留一排空态柱，与 `—` 保持一致。
 */
function TrafficBars({ days }: { days: readonly TrafficDay[] | null }) {
  const samples = hasTrafficSamples(days) ? (days ?? []).slice(-BAR_SLOTS) : [];
  const max = samples.reduce(
    (value, day) => Math.max(value, day.weighted),
    0,
  );

  return (
    <div
      data-slot="me-traffic-mini-bars"
      aria-hidden="true"
      className="mt-2 flex h-7 w-fit items-end gap-1"
    >
      {Array.from({ length: BAR_SLOTS }, (_, index) => {
        const day = samples[index];
        const height =
          day && max > 0
            ? Math.max(BAR_MIN_HEIGHT, (day.weighted / max) * BAR_HEIGHT)
            : BAR_MIN_HEIGHT;
        return (
          <span
            key={day?.date ?? `empty-${index}`}
            title={
              day
                ? `${day.date} · ${formatBytes(day.weighted)}`
                : undefined
            }
            className={cn(
              "w-1 shrink-0 rounded-full",
              day ? "bg-primary/80" : "bg-muted-foreground/25",
            )}
            style={{ height: `${height}px` }}
          />
        );
      })}
    </div>
  );
}

/**
 * 概览卡：套餐指标。
 *
 * 标题行只放「套餐名 + 状态徽章」；到期天数单独做成大字，下面一行三格
 * （已用 / 今日 / 7 天日均）用竖分隔线切开，第三格挂 7 天迷你柱。
 * 不再画环形进度（已用 / 总额度在「已用」格里直接给出）。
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
      <Card>
        <CardContent>
          <EmptyState
            icon={PackageIcon}
            title={t("me.overview.noPackage")}
            description={t("me.overview.noPackageDesc")}
          />
        </CardContent>
      </Card>
    );
  }

  const days = usage.days_left;
  const limit = plan.traffic_limit;
  const unlimited = limit === null || limit <= 0;
  const resetLabel =
    resetDay === undefined
      ? null
      : resetDay === null
        ? t("me.overview.noReset")
        : t("me.overview.resetDayValue", { day: resetDay });

  return (
    <Card data-slot="me-plan-card">
      <CardContent className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="truncate text-base font-medium">
              {plan.name}
            </CardTitle>
            {resetLabel ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {resetLabel}
              </p>
            ) : null}
          </div>
          <MeStatusBadge status={usage.status} />
        </div>

        <div>
          <p className="text-xs text-muted-foreground">
            {t("me.overview.expiresAt")}
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span
              className={cn(
                "text-4xl leading-none font-semibold tracking-tight tabular-nums",
                OVERVIEW_TEXT_CLASS[expiryTone],
              )}
            >
              {days === null ? t("me.overview.longTerm") : days}
            </span>
            {days === null ? null : (
              <span className="text-sm text-muted-foreground">
                {t("me.overview.dayUnit")}
              </span>
            )}
            {plan.expires_at === null ? null : (
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                {formatDate(plan.expires_at)}
              </span>
            )}
          </div>
        </div>

        <div
          data-slot="me-plan-stats"
          className="grid grid-cols-3 divide-x divide-border"
        >
          <div data-slot="me-plan-stat" className="min-w-0 pr-3 sm:pr-4">
            <p className="text-xs text-muted-foreground">
              {t("me.overview.used")}
            </p>
            <p className="mt-2 flex flex-wrap items-baseline gap-x-1">
              <span
                data-slot="me-used-value"
                className="text-[22px] leading-none font-semibold tracking-tight tabular-nums"
              >
                {formatBytes(usage.used_bytes)}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                /{" "}
                {unlimited
                  ? t("me.overview.unlimited")
                  : formatBytes(limit ?? 0)}
              </span>
            </p>
          </div>

          <div data-slot="me-plan-stat" className="min-w-0 px-3 sm:px-4">
            <p className="text-xs text-muted-foreground">
              {t("me.overview.todayUsage")}
            </p>
            <p
              className="mt-2 text-[22px] leading-none font-semibold tracking-tight tabular-nums"
              title={todayBytes === null ? t("me.noSamples") : undefined}
            >
              {todayBytes === null ? "—" : formatBytes(todayBytes)}
            </p>
          </div>

          <div data-slot="me-plan-stat" className="min-w-0 pl-3 sm:pl-4">
            <p className="text-xs text-muted-foreground">
              {t("me.overview.dailyAverage")}
            </p>
            <p
              className="mt-2 text-[22px] leading-none font-semibold tracking-tight tabular-nums"
              title={
                dailyAverageBytes === null ? t("me.noSamples") : undefined
              }
            >
              {dailyAverageBytes === null
                ? "—"
                : formatBytes(dailyAverageBytes)}
            </p>
            <TrafficBars days={trafficDays} />
          </div>
        </div>

        {overQuota ? (
          <p className="flex items-center gap-1.5 text-xs text-warning">
            <TriangleAlertIcon className="size-3.5" aria-hidden="true" />
            {t("me.overview.overQuota")}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
