import { ArrowRightLeftIcon, ChartColumnIcon, DownloadIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
import { MeNumber } from "@/components/me/MeNumber";
import { UsageTrend } from "@/components/me/UsageTrend";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { forwardUsageName } from "@/lib/forwardUsage";
import {
  USAGE_TABLE_DAYS,
  USAGE_WINDOW_DAYS,
  buildUsageCsv,
  formatUsagePercent,
  isUsageEmpty,
  lastUsageDays,
  topForwardUsage,
  usageCsvFilename,
  usageDateLabel,
  usageDayTotal,
  usageSummary,
} from "@/lib/meUsage";
import { useMeTraffic, useMyForwardUsage } from "@/lib/queries";
import { useI18n } from "@/i18n";

/** 把 CSV 文本变成下载：BOM 让 Excel 按 UTF-8 打开，CRLF 已在 builder 里。 */
function downloadCsvFile(filename: string, content: string): void {
  const blob = new Blob(["\ufeff", content], {
    type: "text/csv;charset=utf-8",
  });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari / Firefox 需要等 click 处理完再回收。
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

/** 图例与「近 7 天用量」卡一致：下行实心圆、上行同色浅填充圆。 */
function UsageLegend() {
  const { t } = useI18n();
  return (
    <div
      data-slot="usage-legend"
      className="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1.5">
        <i aria-hidden="true" className="size-2 rounded-full bg-primary" />
        {t("trafficChart.downlink")}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <i aria-hidden="true" className="size-2 rounded-full bg-primary/30" />
        {t("trafficChart.uplink")}
      </span>
    </div>
  );
}

function UsageSkeleton() {
  return (
    <div data-slot="usage-skeleton" className="space-y-4" aria-busy="true">
      <Skeleton className="h-32 w-full rounded-xl" />
      <Skeleton className="h-72 w-full rounded-xl" />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    </div>
  );
}

/**
 * 「用量」页：30 天 KPI + 自绘 SVG 趋势 + 按转发 Top 5 + 最近 7 天明细。
 *
 * 节点用量（`/me/traffic`）与转发用量（`/me/forward-traffic`）分开统计：
 * KPI / 趋势 / 明细表看节点，Top 5 看转发，两套口径不互相加总。
 */
export default function MeUsagePage() {
  const { t } = useI18n();
  const traffic = useMeTraffic(USAGE_WINDOW_DAYS);
  const forward = useMyForwardUsage(USAGE_WINDOW_DAYS);
  const days = traffic.data?.days ?? [];
  const forwardRows = forward.data?.by_forward ?? [];
  const summary = usageSummary(days);
  const recentDays = lastUsageDays(days, USAGE_TABLE_DAYS).reverse();
  const deletedLabel = t("forwardUsage.deleted");
  const topForwards = topForwardUsage(forwardRows);
  const pending =
    (!traffic.data && traffic.isPending) || (!forward.data && forward.isPending);
  const failed =
    (traffic.isError && !traffic.data) || (forward.isError && !forward.data);
  const empty = !pending && !failed && isUsageEmpty(days, forwardRows);
  const exportEnabled =
    !pending && !failed && !empty && Boolean(traffic.data && forward.data);
  const retrying = traffic.isFetching || forward.isFetching;

  function handleExport() {
    if (!exportEnabled || !traffic.data || !forward.data) return;
    const csv = buildUsageCsv({
      days: traffic.data.days,
      // 已删除转发按当前语言给占位名，和页面上的 Top 列表保持一致。
      byForward: forward.data.by_forward.map((row) => ({
        ...row,
        name: forwardUsageName(row, deletedLabel),
      })),
      labels: {
        dailySection: t("me.usage.csv.dailySection"),
        forwardSection: t("me.usage.csv.forwardSection"),
        date: t("me.usage.csv.date"),
        downlink: t("me.usage.csv.downlink"),
        uplink: t("me.usage.csv.uplink"),
        total: t("me.usage.csv.total"),
        forward: t("me.usage.csv.forward"),
        usage: t("me.usage.csv.usage"),
        share: t("me.usage.csv.share"),
      },
    });
    downloadCsvFile(usageCsvFilename(), csv);
  }

  return (
    <div className="space-y-4">
      <div
        data-slot="usage-toolbar"
        className="flex min-h-8 flex-wrap items-center justify-between gap-3"
      >
        <p className="text-xs text-muted-foreground">
          {t("me.usage.windowNote")}
        </p>
        <Button
          data-slot="usage-export"
          type="button"
          variant="outline"
          size="sm"
          disabled={!exportEnabled}
          title={empty ? t("me.usage.exportDisabled") : undefined}
          onClick={handleExport}
        >
          <DownloadIcon aria-hidden="true" />
          {t("me.usage.export")}
        </Button>
      </div>

      {pending ? (
        <UsageSkeleton />
      ) : failed ? (
        <Card data-slot="usage-error-card">
          <CardContent>
            <ListError
              title={t("me.usage.loadFailed")}
              message={errorText(
                traffic.error ?? forward.error,
                t("me.usage.loadError"),
              )}
              retrying={retrying}
              onRetry={() => {
                void traffic.refetch();
                void forward.refetch();
              }}
            />
          </CardContent>
        </Card>
      ) : empty ? (
        <Card data-slot="usage-empty-card">
          <CardContent>
            <EmptyState
              icon={ChartColumnIcon}
              title={t("me.usage.emptyTitle")}
              description={t("me.usage.emptyDesc")}
            />
          </CardContent>
        </Card>
      ) : (
        <>
          <Card data-slot="usage-kpis" className="gap-4">
            <CardHeader>
              <CardTitle className="text-sm font-medium">
                {t("me.usage.kpi.title")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-4 sm:grid-cols-3 sm:gap-0">
                <div
                  data-slot="usage-kpi-total"
                  data-bytes={summary.total}
                  className="sm:pr-4"
                >
                  <dt className="text-xs text-muted-foreground">
                    {t("me.usage.kpi.total")}
                  </dt>
                  <dd className="mt-1">
                    <MeNumber
                      slot="usage-kpi-total-value"
                      text={formatBytes(summary.total)}
                    />
                  </dd>
                </div>
                <div
                  data-slot="usage-kpi-average"
                  data-bytes={summary.average}
                  className="sm:border-l sm:border-border sm:px-4"
                >
                  <dt className="text-xs text-muted-foreground">
                    {t("me.usage.kpi.average")}
                  </dt>
                  <dd className="mt-1">
                    <MeNumber
                      slot="usage-kpi-average-value"
                      text={formatBytes(summary.average)}
                    />
                  </dd>
                </div>
                <div
                  data-slot="usage-kpi-peak"
                  data-date={summary.peak?.date ?? ""}
                  data-bytes={summary.peak?.bytes ?? 0}
                  className="sm:border-l sm:border-border sm:pl-4"
                >
                  <dt className="text-xs text-muted-foreground">
                    {t("me.usage.kpi.peak")}
                  </dt>
                  <dd className="mt-1 flex flex-wrap items-baseline gap-x-2">
                    <MeNumber
                      slot="usage-kpi-peak-value"
                      text={
                        summary.peak ? formatBytes(summary.peak.bytes) : "—"
                      }
                    />
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {summary.peak
                        ? usageDateLabel(summary.peak.date)
                        : t("me.usage.kpi.noPeak")}
                    </span>
                  </dd>
                </div>
              </dl>
            </CardContent>
          </Card>

          <Card data-slot="usage-trend-card" className="gap-4">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-sm font-medium">
                {t("me.usage.trend.title")}
              </CardTitle>
              <UsageLegend />
            </CardHeader>
            <CardContent>
              <UsageTrend days={days} />
            </CardContent>
          </Card>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Card data-slot="usage-forward-card" className="gap-4">
              <CardHeader>
                <CardTitle className="text-sm font-medium">
                  {t("me.usage.top.title")}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
                  {t("me.usage.top.note")}
                </p>
                {topForwards.length === 0 ? (
                  <EmptyState
                    icon={ArrowRightLeftIcon}
                    title={t("me.usage.top.emptyTitle")}
                    description={t("me.usage.top.emptyDesc")}
                    size="sm"
                  />
                ) : (
                  <ol className="space-y-3">
                    {topForwards.map((entry) => {
                      const name = forwardUsageName(
                        entry.row,
                        deletedLabel,
                      );
                      const percentText = formatUsagePercent(entry.percent);
                      return (
                        <li
                          key={entry.row.forward_id}
                          data-slot="usage-forward-row"
                          data-id={entry.row.forward_id}
                          data-bytes={entry.bytes}
                          data-percent={entry.percent}
                        >
                          <div className="flex items-baseline justify-between gap-3">
                            <span
                              className="min-w-0 truncate text-[13px] text-foreground/90"
                              title={name}
                            >
                              {name}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {formatBytes(entry.bytes)}
                              <span className="ml-2 text-foreground">
                                {percentText}
                              </span>
                            </span>
                          </div>
                          <div
                            data-slot="usage-forward-track"
                            role="img"
                            aria-label={t("me.usage.top.usageAria", {
                              name,
                              bytes: formatBytes(entry.bytes),
                              percent: percentText,
                            })}
                            className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
                          >
                            <div
                              data-slot="usage-forward-bar"
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${entry.percent}%` }}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </CardContent>
            </Card>

            <Card data-slot="usage-daily-card" className="gap-4">
              <CardHeader>
                <CardTitle className="text-sm font-medium">
                  {t("me.usage.table.title")}
                </CardTitle>
              </CardHeader>
              <CardContent>
                {recentDays.length === 0 ? (
                  <EmptyState
                    icon={ChartColumnIcon}
                    title={t("me.usage.table.empty")}
                    size="sm"
                  />
                ) : (
                  <Table data-slot="usage-day-table" className="text-xs">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="px-1">
                          {t("me.usage.table.date")}
                        </TableHead>
                        <TableHead className="px-1 text-right">
                          {t("me.usage.table.downlink")}
                        </TableHead>
                        <TableHead className="px-1 text-right">
                          {t("me.usage.table.uplink")}
                        </TableHead>
                        <TableHead className="px-1 text-right">
                          {t("me.usage.table.total")}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {recentDays.map((day) => (
                        <TableRow
                          key={day.date}
                          data-slot="usage-day-row"
                          data-date={day.date}
                          data-total={usageDayTotal(day)}
                        >
                          <TableHead
                            scope="row"
                            className="px-1 font-normal text-muted-foreground"
                          >
                            {usageDateLabel(day.date)}
                          </TableHead>
                          <TableCell className="px-1 text-right tabular-nums">
                            {formatBytes(day.downlink)}
                          </TableCell>
                          <TableCell className="px-1 text-right tabular-nums">
                            {formatBytes(day.uplink)}
                          </TableCell>
                          <TableCell className="px-1 text-right font-medium tabular-nums">
                            {formatBytes(usageDayTotal(day))}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
