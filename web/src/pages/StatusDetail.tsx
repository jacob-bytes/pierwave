import {
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  CloudOffIcon,
  EyeOffIcon,
  FolderIcon,
  GlobeIcon,
  RefreshCwIcon,
  ServerOffIcon,
  ShieldIcon,
} from "lucide-react";
import { Link } from "react-router-dom";
import { EmptyState } from "@/components/common";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { AVAILABILITY_TEXT_CLASS } from "@/components/status/Availability";
import { AvailabilityCurve } from "@/components/status/AvailabilityCurve";
import { AvailabilityDays } from "@/components/status/AvailabilityDays";
import { LatencyTrendCard } from "@/components/status/LatencyTrend";
import { RateTrend } from "@/components/status/RateTrend";
import { ResourceTrendCard } from "@/components/status/ResourceTrend";
import { StatusChip } from "@/components/status/ServerCard";
import { StaleBanner } from "@/components/status/StaleBanner";
import { StatusHeader } from "@/components/status/StatusHeader";
import { StatusDetailSkeleton } from "@/components/status/StatusDetailSkeleton";
import { PAGE_CONTAINER } from "@/components/status/StatusSkeleton";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDocumentTitle, useI18n } from "@/i18n";
import {
  ApiError,
  type PublicMetrics24h,
  type PublicStatusServer,
} from "@/lib/api";
import {
  countryCodeToFlag,
  countryDisplayName,
  normalizeCountryCode,
} from "@/lib/country";
import { isNotFound } from "@/lib/errors";
import { useFocusReturn } from "@/lib/focusReturn";
import { formatBytePair, formatBytes } from "@/lib/format";
import { compactRatePair, formatRatePairText } from "@/lib/netRate";
import {
  availabilityConclusion,
  availabilityPercentText,
  availabilityTone,
  billingCycleText,
  cpuPercent,
  cpuTone,
  expiryLabel,
  hasSamples,
  inboundCount,
  outageMinutesParts,
  publicBilling,
  reportedLatency,
  resourcePercent,
  serverState,
  serviceAgeLabel,
  summarizeAvailability,
  uptimeLabelKey,
  uptimeParts,
  type CpuTone,
  type OutageMinutesParts,
} from "@/lib/publicStatus";
import { billingHidden } from "@/lib/publicStatusSettings";
import { normalizeGroupName } from "@/lib/serverGroups";
import {
  formatAbsoluteTime,
  formatClockTime,
  formatHourRange,
  formatRelativeTime,
} from "@/lib/time";
import {
  useHealth,
  usePublicStatus,
  usePublicStatusDetail,
} from "@/lib/queries";
import {
  publicStatusFailureKind,
  shouldLoadLegacyStatusList,
  shouldLoadStatusHealth,
} from "@/lib/statusDetailRequest";
import { cn } from "@/lib/utils";

/**
 * 公开状态页的服务器详情 `/status/:id` · 五张卡（方案 1「指标栅格」）。
 *
 * ① 状态与趋势：头部 + 三个单行 KPI（速率改成 ↓/↑ 紧凑式，单位进 label）
 *    + 112px 可用率曲线（y 轴 100/50/0）+ 当前速率下的 20px 24h 迷你趋势。
 *    可用率图表标题右侧的小图标按钮打开「可用性明细」弹窗。
 * ② 24 小时延迟趋势（右栏顶部）：`series_24h.latency_ms` 折线（缺口断开、
 *    不插值）+ 3 档 y 轴 + 4 个时刻刻度 + p50 / p95 / 当前摘要。
 * ③ 运行环境：CPU / 内存 / 硬盘三环（1440 76px、390 70px 三列一行）
 *    + CPU 副行的 1 分钟负载 + 系统信息 + Xray + 入站数量。
 * ④ 费用与流量（右栏延迟下方）：58/42 分栏，去掉嵌套盒；390 堆叠且保留全部数值。
 * ⑤ 资源趋势：`metrics_24h` 非 null 时才出现，整行铺满两栏下方，CPU / 内存 /
 *    硬盘 / 连接四个 Tab；关闭时整卡不渲染，费用卡回到右栏、布局与旧版一致。
 *
 * 可用性明细不再常驻页面：中断次数、累计、采样、最低 / 最高时段、24h/7d、
 * 最长连续、中断时段与近 7 天 28 段条全部放进页面中央的 Dialog（1440
 * 约 720px，390 全宽减边距，内容可滚动）。关闭后焦点回到触发按钮。
 *
 * 数据来自 `GET /api/v1/public/status/:id`（单机详情，含 24h 序列）；
 * 旧后端没有该接口时回落到列表 `GET /api/v1/public/status`，此时若列表
 * 也不再返回 `series_24h`，迷你趋势 / 延迟图按空态处理而不是报错。新增
 * 字段全部可选，缺失时按 `—` 或整项隐藏处理（见各字段旁的注释）。
 */

/** 主数字 28px（390 22px）；②/④ 的次要数字 16–18px；标签与单位 12px。 */
const KPI_VALUE_CLASS = "tnum text-[22px] leading-none font-semibold sm:text-[28px]";
const METRIC_VALUE_CLASS = "tnum text-[20px] leading-none font-semibold sm:text-[22px]";
const SECONDARY_VALUE_CLASS = "tnum text-base leading-none font-semibold sm:text-[18px]";
const UNIT_CLASS = "text-xs font-normal text-muted-foreground";
const CARD_CLASS =
  "min-w-0 gap-0 rounded-xl p-4 [--card-spacing:--spacing(4)] sm:p-5";

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
      {children}
    </h2>
  );
}

function Dash({ className = KPI_VALUE_CLASS }: { className?: string }) {
  return (
    <span className={cn("tnum font-semibold text-muted-foreground", className)}>
      —
    </span>
  );
}

function Unit({ children }: { children: ReactNode }) {
  return <span className={UNIT_CLASS}>{children}</span>;
}

function OverviewHeader({
  server,
  generatedAt,
}: {
  server: PublicStatusServer;
  generatedAt: number;
}) {
  const { t, locale } = useI18n();
  const state = serverState(server);
  const uptime = (() => {
    if (state === "offline") return null;
    const parts = uptimeParts(server.uptime_secs);
    return parts ? t(uptimeLabelKey(parts), parts) : null;
  })();
  const group = normalizeGroupName(server.group_name);
  const country = normalizeCountryCode(server.country_code);
  const countryName = country
    ? (countryDisplayName(country, locale) ?? country)
    : null;
  const flag = countryCodeToFlag(server.country_code);
  const countryTitle = country
    ? t("publicStatus.server.countryTitle", {
        name: countryName ?? country,
        code: country,
      })
    : t("publicStatus.server.countryUnset");
  // 服务年龄来自 first_seen_at（不是会因重启归零的 uptime_secs）；旧后端缺失
  // 时整项隐藏。generated_at 是服务端时间，避免浏览器时钟造成「已运行 46 天」。
  const age = serviceAgeLabel(server.first_seen_at, generatedAt * 1_000);

  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="min-w-0 text-lg leading-tight font-semibold tracking-tight break-words sm:text-xl">
            {server.name}
          </h1>
          <span
            role="img"
            aria-label={countryTitle}
            title={countryTitle}
            className="shrink-0"
          >
            {flag ? (
              <span
                aria-hidden="true"
                className="text-sm leading-none select-none"
              >
                {flag}
              </span>
            ) : (
              <GlobeIcon
                aria-hidden="true"
                className="icon-sm text-muted-foreground"
              />
            )}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          {countryName ? <span>{countryName}</span> : null}
          {group ? (
            <span
              className="inline-flex min-w-0 items-center gap-1"
              title={t("publicStatus.detail.groupTitle", { name: group })}
            >
              <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{group}</span>
            </span>
          ) : null}
          {age ? (
            <span className="tnum">{t(age.key, age.values)}</span>
          ) : null}
        </div>
      </div>
      <StatusChip state={state} uptime={uptime} />
    </div>
  );
}

function Kpi({
  name,
  label,
  unit,
  footer,
  children,
}: {
  name: string;
  label: string;
  /** 单位放进 label（方案 1 的速率不再把单位写在数字后面）。 */
  unit?: string | null;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="detail-kpi"
      data-kpi={name}
      className="min-w-0 border-l border-border px-2.5 first:border-l-0 first:pl-0 last:pr-0 sm:px-3"
    >
      <div className="tnum flex min-w-0 items-baseline gap-1 text-xs whitespace-nowrap text-muted-foreground">
        <span className="truncate">{label}</span>
        {unit ? <span className={cn(UNIT_CLASS, "shrink-0")}>{unit}</span> : null}
      </div>
      <div className="mt-1.5 flex min-w-0 items-baseline gap-1 whitespace-nowrap">
        {children}
      </div>
      {footer}
    </div>
  );
}

function KeyNumbers({ server }: { server: PublicStatusServer }) {
  const { t } = useI18n();
  const latency = reportedLatency(server.latency_ms);
  const buckets = Array.isArray(server.buckets_24h) ? server.buckets_24h : [];
  const uptime = hasSamples(buckets)
    ? availabilityPercentText(server.uptime_24h)
    : null;
  const tone = availabilityTone(uptime === null ? null : server.uptime_24h);
  const rate = compactRatePair(server.net_rx_bps, server.net_tx_bps);
  const rateTitle = formatRatePairText(server.net_rx_bps, server.net_tx_bps);

  return (
    <div
      data-slot="detail-key-numbers"
      className="mt-2.5 grid grid-cols-[minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.2fr)] border-t border-border pt-2.5"
    >
      <Kpi name="latency" label={t("publicStatus.detail.latency")}>
        {latency === null ? (
          <Dash />
        ) : (
          <span className="tnum inline-flex items-baseline gap-1">
            <span className={KPI_VALUE_CLASS}>{latency}</span>
            <Unit>ms</Unit>
          </span>
        )}
      </Kpi>

      <Kpi name="uptime" label={t("publicStatus.hero.averageUptime")}>
        {uptime === null ? (
          <Dash />
        ) : (
          <span
            className={cn("tnum inline-flex items-baseline gap-1", AVAILABILITY_TEXT_CLASS[tone])}
          >
            <span className={KPI_VALUE_CLASS}>{uptime}</span>
            <Unit>%</Unit>
          </span>
        )}
      </Kpi>

      <Kpi
        name="rate"
        label={t("publicStatus.detail.rate")}
        unit={rate?.unit ?? null}
        footer={
          <RateTrend
            series={server.series_24h}
            className="mt-1 max-w-full"
          />
        }
      >
        {rate === null ? (
          <Dash />
        ) : (
          <span
            data-slot="detail-rate"
            title={rateTitle ?? undefined}
            className="tnum inline-flex min-w-0 items-baseline gap-1 text-base leading-none font-semibold sm:text-[18px]"
          >
            <span className="inline-flex items-baseline gap-0.5">
              <ArrowDownIcon
                className="size-3 shrink-0 self-center text-muted-foreground"
                aria-hidden="true"
              />
              <span className="sr-only">
                {t("publicStatus.server.trafficRx")}
              </span>
              {rate.rx ?? "—"}
            </span>
            <span aria-hidden="true" className="text-muted-foreground/60">
              ·
            </span>
            <span className="inline-flex items-baseline gap-0.5">
              <ArrowUpIcon
                className="size-3 shrink-0 self-center text-muted-foreground"
                aria-hidden="true"
              />
              <span className="sr-only">
                {t("publicStatus.server.trafficTx")}
              </span>
              {rate.tx ?? "—"}
            </span>
          </span>
        )}
      </Kpi>
    </div>
  );
}

function OverviewCard({
  server,
  generatedAt,
  onShowAvailabilityDetails,
  className,
}: {
  server: PublicStatusServer;
  generatedAt: number;
  onShowAvailabilityDetails?: (event: MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}) {
  return (
    <Card
      data-slot="detail-overview"
      className={cn(CARD_CLASS, "flex h-full flex-col", className)}
    >
      <OverviewHeader server={server} generatedAt={generatedAt} />
      <KeyNumbers server={server} />
      <div
        data-slot="detail-chart"
        className="mt-2.5 border-t border-border pt-2.5"
      >
        <AvailabilityCurve
          server={server}
          generatedAt={generatedAt}
          onShowDetails={onShowAvailabilityDetails}
        />
      </div>
    </Card>
  );
}

function DurationValue({ parts }: { parts: OutageMinutesParts }) {
  const { t } = useI18n();
  return (
    <span className="tnum inline-flex min-w-0 flex-wrap items-baseline gap-x-1">
      {parts.hours > 0 ? (
        <span className="inline-flex items-baseline gap-0.5">
          <span className={METRIC_VALUE_CLASS}>{parts.hours}</span>
          <Unit>{t("publicStatus.detail.outageDurationHour")}</Unit>
        </span>
      ) : null}
      {parts.hours === 0 || parts.minutes > 0 ? (
        <span className="inline-flex items-baseline gap-0.5">
          <span className={METRIC_VALUE_CLASS}>{parts.minutes}</span>
          <Unit>{t("publicStatus.detail.outageDurationMinute")}</Unit>
        </span>
      ) : null}
    </span>
  );
}

function Metric({
  name,
  label,
  tone,
  sub,
  className,
  children,
}: {
  name: string;
  label: string;
  tone?: "ok" | "warn" | "down" | "unknown";
  sub?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="detail-metric"
      data-metric={name}
      className={cn(
        "flex min-w-0 flex-col justify-center py-3",
        className,
      )}
    >
      <div className="tnum truncate text-xs text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-1 flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0.5",
          tone ? AVAILABILITY_TEXT_CLASS[tone] : undefined,
        )}
      >
        {children}
      </div>
      {sub ? (
        <div className="tnum mt-0.5 truncate text-[11px] leading-tight font-normal text-muted-foreground">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

function AvailabilityDetailsCard({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const buckets = Array.isArray(server.buckets_24h) ? server.buckets_24h : [];
  const summary = summarizeAvailability(buckets);
  const hasData = summary.sampled > 0;
  const has24h = hasData && Number.isFinite(server.uptime_24h);
  const uptime24 = has24h
    ? availabilityPercentText(server.uptime_24h)
    : null;
  const uptime7d = availabilityPercentText(server.uptime_7d);
  const tone24 = availabilityTone(has24h ? server.uptime_24h : null);
  const tone7d = availabilityTone(server.uptime_7d);
  const delta =
    has24h && uptime7d !== null && Number.isFinite(server.uptime_7d)
      ? (Number(server.uptime_24h) - Number(server.uptime_7d)) * 100
      : null;
  const deltaText =
    delta === null
      ? "—"
      : `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${Math.abs(delta).toFixed(1)} pp`;
  const range = (hour: { ts: number } | null) =>
    hour ? formatHourRange(hour.ts) : "—";
  const percent = (hour: { ratio: number } | null) =>
    hour ? `${availabilityPercentText(hour.ratio)}%` : "—";

  // 精确中断分钟优先。undefined = 旧后端（回落到按小时近似）；null = 后端
  // 明确说没有数据，显示 —，绝不显示「0 分钟」。
  const exactOutage =
    server.outage_minutes_24h === undefined
      ? null
      : outageMinutesParts(server.outage_minutes_24h);
  const exactOutageMissing =
    server.outage_minutes_24h === null ||
    (server.outage_minutes_24h !== undefined && exactOutage === null);
  const fallbackOutageHours =
    server.outage_minutes_24h === undefined
      ? (summary.outageHours ?? null)
      : null;

  // 顶部结论：精确分钟优先；旧后端缺这个字段时用整小时近似，
  // 两者都没有就只报中断次数（不把“不知道”写成 0）。
  const conclusionMinutes =
    exactOutage !== null
      ? server.outage_minutes_24h
      : server.outage_minutes_24h === undefined
        ? fallbackOutageHours === null
          ? undefined
          : fallbackOutageHours * 60
        : null;
  const conclusion = availabilityConclusion(summary, conclusionMinutes);

  const outageCount =
    summary.outageCount === null ? null : summary.outageCount;
  const coverage =
    summary.coverageRatio === null
      ? "—"
      : t("publicStatus.detail.coverageValue", {
          sampled: summary.sampled,
          total: summary.total,
        });
  const longestNormal =
    summary.longestNormalHours === null
      ? "—"
      : t("publicStatus.detail.outageDurationValue", {
          hours: summary.longestNormalHours,
        });
  const timeOnly = (ts: number) => formatHourRange(ts).slice(0, 5);
  const outageTimes =
    summary.outagePeriods === null
      ? "—"
      : summary.outagePeriods.length === 0
        ? t("publicStatus.detail.noOutage")
        : summary.outagePeriods
            .slice(0, 2)
            .map((period) => `${timeOnly(period.startTs)}–${timeOnly(period.endTs)}`)
            .join(" · ");

  return (
    <div
      data-slot="detail-availability"
      className={cn("flex min-w-0 flex-col", className)}
    >
      {conclusion ? (
        <p
          data-slot="availability-summary"
          className="text-xs leading-normal text-muted-foreground"
        >
          {t(conclusion.key, conclusion.values)}
        </p>
      ) : null}

      <div
        data-slot="detail-metric-grid"
        className={cn(
          "grid grid-cols-2 border-t border-border",
          conclusion ? "mt-2.5" : "mt-0",
        )}
      >
        <Metric
          name="outages"
          label={t("publicStatus.detail.outageCount")}
          className="border-r border-border pr-3"
        >
          {outageCount === null ? (
            <Dash className={METRIC_VALUE_CLASS} />
          ) : (
            <span className="tnum inline-flex items-baseline gap-0.5">
              <span className={METRIC_VALUE_CLASS}>{outageCount}</span>
              <Unit>
                {outageCount === 1
                  ? t("publicStatus.detail.outageUnitOne")
                  : t("publicStatus.detail.outageUnitMany")}
              </Unit>
            </span>
          )}
        </Metric>

        <Metric
          name="duration"
          label={t("publicStatus.detail.outageDuration")}
          sub={
            fallbackOutageHours === null
              ? undefined
              : t("publicStatus.detail.outageDurationHint")
          }
          className="border-b border-border pl-3"
        >
          {exactOutage !== null ? (
            <DurationValue parts={exactOutage} />
          ) : exactOutageMissing ? (
            <Dash className={METRIC_VALUE_CLASS} />
          ) : fallbackOutageHours === null ? (
            <Dash className={METRIC_VALUE_CLASS} />
          ) : (
            <span className="tnum inline-flex items-baseline gap-0.5">
              <span className={METRIC_VALUE_CLASS}>{fallbackOutageHours}</span>
              <Unit>{t("publicStatus.detail.outageDurationHour")}</Unit>
            </span>
          )}
        </Metric>

        <Metric
          name="coverage"
          label={t("publicStatus.detail.coverage")}
          className="border-r border-b border-border pr-3"
        >
          <span className={METRIC_VALUE_CLASS}>{coverage}</span>
        </Metric>

        <Metric
          name="lowest"
          label={t("publicStatus.detail.lowestHour")}
          tone={summary.lowest ? availabilityTone(summary.lowest.ratio) : "unknown"}
          sub={summary.lowest ? range(summary.lowest) : "—"}
          className="border-b border-border pl-3"
        >
          <span className={METRIC_VALUE_CLASS}>
            {summary.lowest ? percent(summary.lowest) : "—"}
          </span>
        </Metric>

        <Metric
          name="highest"
          label={t("publicStatus.detail.highestHour")}
          tone={summary.highest ? availabilityTone(summary.highest.ratio) : "unknown"}
          sub={summary.highest ? range(summary.highest) : "—"}
          className="border-r border-border pr-3"
        >
          <span className={METRIC_VALUE_CLASS}>
            {summary.highest ? percent(summary.highest) : "—"}
          </span>
        </Metric>

        <Metric
          name="compare"
          label={t("publicStatus.detail.compare")}
          sub={
            <>
              {t("publicStatus.detail.difference")}{" "}
              <span className="tnum">{deltaText}</span>
            </>
          }
          className="pl-3"
        >
          <span className={SECONDARY_VALUE_CLASS}>
            <span className={AVAILABILITY_TEXT_CLASS[tone24]}>
              {uptime24 === null ? "—" : `${uptime24}%`}
            </span>
            <span aria-hidden="true" className="px-1.5 text-muted-foreground/50">
              ·
            </span>
            <span className={AVAILABILITY_TEXT_CLASS[tone7d]}>
              {uptime7d === null ? "—" : `${uptime7d}%`}
            </span>
          </span>
        </Metric>
      </div>

      <div
        data-slot="detail-availability-foot"
        className="mt-2.5 border-t border-border pt-2.5"
      >
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <span>
            {t("publicStatus.detail.longestNormal")}{" "}
            <b className="tnum font-medium text-foreground">{longestNormal}</b>
          </span>
          <span>
            {t("publicStatus.detail.outagePeriods")}{" "}
            <b className="tnum font-medium text-foreground">{outageTimes}</b>
          </span>
        </div>
        <AvailabilityDays
          buckets6h={server.buckets_7d_6h}
          buckets7d={server.buckets_7d}
          className="mt-2"
        />
      </div>
    </div>
  );
}

/** CPU 环的填充色只换颜色，不引入新色相；内存 / 硬盘不传 tone 仍是 primary。 */
const RING_STROKE: Record<CpuTone, string> = {
  ok: "var(--primary)",
  warn: "var(--warning)",
  severe: "var(--destructive)",
};

function Ring({
  name,
  label,
  percent,
  pair,
  tone,
  ariaLabel,
  footTooltip,
}: {
  name: string;
  label: string;
  percent: number | null;
  pair: string | null;
  /** 仅 CPU 使用：`<80` ok / `≥80` warn / `≥95` severe；缺省保持 primary。 */
  tone?: CpuTone | null;
  /** 读屏名称；CPU 环写「CPU 使用率」，缺省沿用可见 label。 */
  ariaLabel?: string;
  /** 副行的完整说明：有值时用即时 Tooltip，不再留原生 title。 */
  footTooltip?: string | null;
}) {
  const { t } = useI18n();
  const size = 82;
  const stroke = 8;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const fill = percent === null ? 0 : Math.min(100, Math.max(0, percent));
  const fillStroke =
    tone === null || tone === undefined ? "var(--primary)" : RING_STROKE[tone];
  const percentText = percent === null ? "—" : `${Math.round(percent)}%`;
  const accessibleLabel = `${ariaLabel ?? label} ${percentText}`;
  const footClass =
    "tnum w-full max-w-full text-center text-[11px] leading-tight break-words text-muted-foreground";

  return (
    <div
      data-slot="detail-ring"
      data-ring={name}
      data-ring-tone={tone ?? undefined}
      className="flex min-w-0 flex-col items-center justify-start gap-1.5"
    >
      <div
        role="img"
        aria-label={accessibleLabel}
        className="relative size-[70px] shrink-0 sm:size-[76px]"
      >
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${size} ${size}`}
          className="size-full -rotate-90"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--muted)"
            strokeWidth={stroke}
          />
          {percent !== null && fill > 0 ? (
            <circle
              data-slot="detail-ring-fill"
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={fillStroke}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={`${(fill / 100) * circumference} ${circumference}`}
            />
          ) : null}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-0.5">
          <strong className="tnum text-sm leading-none font-semibold sm:text-base">
            {percentText}
          </strong>
          <span className="text-[11px] text-muted-foreground">{label}</span>
        </div>
      </div>
      {footTooltip && pair ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              data-slot="detail-ring-foot"
              data-ring-foot={name}
              tabIndex={0}
              className={cn(
                footClass,
                "cursor-help rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              )}
            >
              {pair}
            </span>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="max-w-[calc(100vw-1rem)] text-xs leading-normal text-pretty"
          >
            {footTooltip}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span
          data-slot="detail-ring-foot"
          data-ring-foot={name}
          className={footClass}
          title={pair ?? undefined}
        >
          {pair ?? t("publicStatus.server.notReported")}
        </span>
      )}
    </div>
  );
}

function RuntimeCard({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const load =
    server.load1 !== null && Number.isFinite(server.load1)
      ? server.load1
      : null;
  // CPU 0 是有效读数（确实空闲）；未知 / 旧主控缺失走 —，不写 0。
  const cpu = cpuPercent(server.cpu_percent);
  const cpuFillTone = cpuTone(server.cpu_percent) ?? undefined;
  // 负载从卡片头移到 CPU 环的副行：没有 load1 时只写 —，不编造 0。
  const cpuFoot =
    load === null
      ? "—"
      : t("publicStatus.server.loadFoot", { value: load.toFixed(2) });
  const memPercent = resourcePercent(server.mem_used, server.mem_total);
  const diskPercent = resourcePercent(server.disk_used, server.disk_total);
  const memPair = formatBytePair(server.mem_used, server.mem_total);
  const diskPair = formatBytePair(server.disk_used, server.disk_total);
  const os = [server.os_name, server.os_version]
    .filter((part) => typeof part === "string" && part.trim().length > 0)
    .join(" ");
  const inbounds = inboundCount(server.inbound_count);
  // 负载副行的悬停事实边界：只有真的上报了 load1 才给说明，— 不弹浮层。
  const cpuFootTooltip =
    load === null ? null : t("publicStatus.server.loadTooltip");
  const xray =
    server.xray_running === true
      ? {
          key: "running",
          text: t("publicStatus.server.xrayRunning"),
          className: "bg-success dark:bg-primary",
          textClass: "text-foreground",
        }
      : server.xray_running === false
        ? {
            key: "not-running",
            text: t("publicStatus.detail.xrayNotRunning"),
            className: "bg-warning",
            textClass: "text-warning",
          }
        : {
            key: "unknown",
            text: t("publicStatus.detail.xrayUnknown"),
            className: "bg-muted-foreground",
            textClass: "text-muted-foreground",
          };
  // 三行系统信息：值仍单行截断，有值时用即时 Tooltip 展示完整值；
  // 空值（含只有空白的旧 Agent 字段）只画 —，不是「未上报」的浮层。
  const systemRows: {
    field: "os" | "virt" | "arch";
    label: string;
    value: string | null;
  }[] = [
    {
      field: "os",
      label: t("publicStatus.detail.system.os"),
      value: os.trim() || null,
    },
    {
      field: "virt",
      label: t("publicStatus.detail.system.virt"),
      value: server.virt?.trim() || null,
    },
    {
      field: "arch",
      label: t("publicStatus.detail.system.arch"),
      value: server.arch?.trim() || null,
    },
  ];

  return (
    <TooltipProvider delayDuration={0}>
      <Card
        data-slot="detail-runtime"
        className={cn(CARD_CLASS, "flex flex-col", className)}
      >
        <SectionTitle>{t("publicStatus.detail.runtime")}</SectionTitle>

        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3 sm:flex-row sm:gap-3">
          <div
            data-slot="detail-rings"
            className="grid min-w-0 grid-cols-3 gap-2 sm:w-[244px] sm:flex-none"
          >
            <Ring
              name="cpu"
              label={t("publicStatus.server.cpu")}
              percent={cpu}
              pair={cpuFoot}
              tone={cpuFillTone}
              ariaLabel={t("publicStatus.server.cpuUsage")}
              footTooltip={cpuFootTooltip}
            />
            <Ring
              name="memory"
              label={t("publicStatus.server.memory")}
              percent={memPercent}
              pair={memPair}
            />
            <Ring
              name="disk"
              label={t("publicStatus.server.disk")}
              percent={diskPercent}
              pair={diskPair}
            />
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-center border-t border-border pt-2 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3">
            <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1.5 sm:flex sm:flex-col sm:gap-1.5">
              {systemRows.map((row, index) => (
                <div
                  key={row.field}
                  className={cn("min-w-0", index === 0 && "col-span-2 sm:col-auto")}
                >
                  <dt className="text-[11px] leading-tight text-muted-foreground">
                    {row.label}
                  </dt>
                  {row.value === null ? (
                    <dd
                      data-slot="detail-system-value"
                      data-system-field={row.field}
                      data-system-value-empty="true"
                      className="tnum truncate text-xs leading-tight"
                    >
                      —
                    </dd>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <dd
                          data-slot="detail-system-value"
                          data-system-field={row.field}
                          data-system-value-empty={
                            row.value === null ? "true" : undefined
                          }
                          tabIndex={0}
                          className="tnum cursor-help truncate rounded-sm text-xs leading-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          {row.value}
                        </dd>
                      </TooltipTrigger>
                      <TooltipContent
                        side="top"
                        align="start"
                        sideOffset={6}
                        collisionPadding={8}
                        className="max-w-[calc(100vw-1rem)] text-xs leading-normal break-words text-pretty [overflow-wrap:anywhere]"
                      >
                        {row.value}
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
              ))}
            </dl>
          </div>
        </div>

        <div
          data-slot="runtime-foot"
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-2 text-xs"
        >
          <span
            data-slot="xray-status"
            data-xray={xray.key}
            className="inline-flex items-center gap-1.5"
          >
            <span
              aria-hidden="true"
              className={cn("size-1.5 rounded-full", xray.className)}
            />
            <span className={xray.textClass}>{xray.text}</span>
          </span>
          {inbounds === null ? null : (
            <span className="text-[11px] text-muted-foreground">
              {inbounds === 1
                ? t("publicStatus.detail.inboundCountOne", { count: inbounds })
                : t("publicStatus.detail.inboundCountMany", {
                    count: inbounds,
                  })}
            </span>
          )}
        </div>
      </Card>
    </TooltipProvider>
  );
}

function BillingTrafficCard({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const billing = publicBilling(server);
  const cycle = billingCycleText(server);
  const hiddenBilling = billingHidden(server);
  const hasBilling =
    hiddenBilling ||
    billing.paidUntil !== null ||
    billing.price !== null ||
    cycle !== null;
  const expiry =
    billing.days === null ? null : expiryLabel(billing.days);
  const expiryText =
    expiry === null ? null : t(expiry.key, expiry.values);
  const cycleSuffix =
    cycle === null ? null : t(cycle.suffixKey, cycle.suffixValues);
  const cycleLabel =
    cycle === null ? null : t(cycle.labelKey, cycle.labelValues);
  const expired = billing.days !== null && billing.days < 0;

  const rx =
    typeof server.net_rx_bytes === "number" &&
    Number.isFinite(server.net_rx_bytes) &&
    server.net_rx_bytes >= 0
      ? server.net_rx_bytes
      : null;
  const tx =
    typeof server.net_tx_bytes === "number" &&
    Number.isFinite(server.net_tx_bytes) &&
    server.net_tx_bytes >= 0
      ? server.net_tx_bytes
      : null;
  const total = rx !== null && tx !== null ? rx + tx : (rx ?? tx);
  const totalText = total === null ? "—" : formatBytes(total);
  const rxText = rx === null ? "—" : formatBytes(rx);
  const txText = tx === null ? "—" : formatBytes(tx);
  const rxShare =
    rx !== null && tx !== null && rx + tx > 0
      ? Math.min(100, Math.max(0, (rx / (rx + tx)) * 100))
      : null;

  // 一个周期的天数：1 个月 = 30 天、3 个月 = 90 天；一次性没有周期进度。
  const cycleDays = cycle?.days ?? null;
  const remainingDays =
    billing.days === null || cycleDays === null
      ? null
      : Math.max(0, Math.min(cycleDays, billing.days));
  const remainingPercent =
    remainingDays === null || cycleDays === null
      ? null
      : (remainingDays / cycleDays) * 100;
  // 「按月 / 按年估算」只在单个周期（数量 1）时成立；3 个月、2 年不猜单价。
  const cycleEstimate =
    cycle === null || cycle.count !== 1
      ? null
      : cycle.unit === "month"
        ? t("publicStatus.detail.estimatedMonthly")
        : cycle.unit === "year"
          ? t("publicStatus.detail.estimatedYearly")
          : null;

  const uptimeHours =
    typeof server.uptime_secs === "number" &&
    Number.isFinite(server.uptime_secs) &&
    server.uptime_secs > 0
      ? server.uptime_secs / 3_600
      : null;
  const avgRx =
    rx !== null && uptimeHours !== null ? rx / uptimeHours : null;
  const avgTx =
    tx !== null && uptimeHours !== null ? tx / uptimeHours : null;
  const avgRxText = avgRx === null ? "—" : formatBytes(avgRx);
  const avgTxText = avgTx === null ? "—" : formatBytes(avgTx);

  return (
    <Card
      data-slot="detail-billing"
      className={cn(CARD_CLASS, "flex h-full flex-col", className)}
    >
      <SectionTitle>{t("publicStatus.detail.billingTraffic")}</SectionTitle>

      <div
        className={cn(
          // 卡被 row 2 拉高时内容垂直居中：58/42 行内没有余量，居中只对
          // 390 单列或「只有流量、没有费用字段」的降级态生效，避免底部留洞。
          "mt-3 flex flex-1 flex-col justify-center gap-3",
          hasBilling && "sm:flex-row sm:gap-5",
        )}
      >
        {hasBilling ? (
          <section
            data-slot="billing-primary"
            className="flex min-w-0 flex-col justify-center gap-1.5 sm:basis-[58%] sm:flex-none"
          >
            <div className="text-[11px] text-muted-foreground">
              {t("publicStatus.detail.sections.billing")}
            </div>
            {hiddenBilling ? (
              <p className="flex min-w-0 items-center gap-1.5 text-base leading-tight font-semibold text-muted-foreground">
                <EyeOffIcon className="size-4 shrink-0" aria-hidden="true" />
                {t("publicStatus.server.notPublic")}
              </p>
            ) : (
              <>
                <div className="flex min-w-0 items-baseline gap-1">
                  {billing.price === null ? (
                    <Dash className="text-[22px] leading-none font-semibold sm:text-2xl" />
                  ) : (
                    <span className="tnum text-[22px] leading-none font-semibold sm:text-2xl">
                      {billing.price}
                    </span>
                  )}
                  {cycleSuffix === null || cycleLabel === null ? null : (
                    <span className={cn(UNIT_CLASS, "shrink-0")}>
                      / {billing.price === null ? cycleLabel : cycleSuffix}
                    </span>
                  )}
                </div>
                {expiryText === null ? null : (
                  <p
                    className={cn(
                      "tnum flex min-w-0 flex-wrap items-baseline gap-x-2 text-base leading-tight font-semibold sm:text-[17px]",
                      expired ? "text-warning" : "text-foreground",
                    )}
                    title={billing.paidUntil ?? undefined}
                  >
                    <span>{expiryText}</span>
                    {billing.paidUntil === null ? null : (
                      <span className="text-[11px] font-normal text-muted-foreground">
                        {billing.paidUntil}
                      </span>
                    )}
                  </p>
                )}
                {remainingDays !== null && remainingPercent !== null ? (
                  <div className="mt-0.5">
                    <div
                      aria-hidden="true"
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className={cn(
                          "h-full rounded-full",
                          expired ? "bg-warning" : "bg-primary",
                        )}
                        style={{ width: `${remainingPercent}%` }}
                      />
                    </div>
                    <div
                      data-slot="billing-meta"
                      className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground"
                    >
                      <span className="tnum">
                        {t("publicStatus.detail.remainingDays", {
                          remaining: remainingDays,
                          total: cycleDays ?? 0,
                        })}
                      </span>
                      {cycleEstimate === null ? null : <span>{cycleEstimate}</span>}
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        <section
          data-slot="detail-traffic"
          className={cn(
            "flex min-w-0 flex-1 flex-col justify-center gap-1.5",
            hasBilling &&
              "border-t border-border pt-3 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-5",
          )}
        >
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
            <span className="text-[11px] text-muted-foreground">
              {t("publicStatus.server.trafficTotal")}{" "}
              <span className="text-muted-foreground/70">
                · {t("publicStatus.detail.sinceBoot")}
              </span>
            </span>
            <strong className="tnum text-lg leading-none font-semibold sm:text-xl">
              {totalText}
            </strong>
          </div>

          <div
            aria-hidden="true"
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            {rxShare === null ? null : (
              <>
                <span
                  className="h-full bg-primary"
                  style={{ width: `${rxShare}%` }}
                />
                <span
                  className="h-full bg-muted-foreground/40"
                  style={{ width: `${100 - rxShare}%` }}
                />
              </>
            )}
          </div>

          <div className="tnum flex items-center justify-between gap-4 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <ArrowDownToLineIcon className="size-3" aria-hidden="true" />
              {rxText}
            </span>
            <span className="inline-flex items-center gap-1">
              <ArrowUpToLineIcon className="size-3" aria-hidden="true" />
              {txText}
            </span>
          </div>

          {avgRx === null && avgTx === null ? null : (
            <div
              data-slot="traffic-average"
              className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground"
            >
              <span>{t("publicStatus.detail.averageHourly")}</span>
              <span className="tnum">
                ↓ {avgRxText}/h · ↑ {avgTxText}/h
              </span>
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}

function DetailContent({
  server,
  generatedAt,
  metrics,
}: {
  server: PublicStatusServer;
  generatedAt: number;
  /** 详情接口的 `metrics_24h`；null / 缺失时整张资源趋势卡不渲染。 */
  metrics: PublicMetrics24h | null;
}) {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsFocus = useFocusReturn<HTMLButtonElement>();
  const detailsDialogRef = useRef<HTMLDivElement>(null);
  const hasResources = metrics !== null;

  return (
    <div className="flex flex-1 flex-col">
      <div
        data-slot="detail-grid"
        className="grid items-stretch gap-4 lg:grid-cols-[420px_minmax(0,1fr)]"
      >
        {/* 每张卡一个边界：某一块数据形状异常时只替换那一块，其余卡片与
            页面操作继续可用。兜底占位继承同一组 order / 栅格 class。 */}
        <ErrorBoundary
          variant="card"
          className="order-1 lg:col-start-1 lg:row-start-1"
        >
          <OverviewCard
            server={server}
            generatedAt={generatedAt}
            onShowAvailabilityDetails={(event) => {
              detailsFocus.rememberFromEvent(event);
              setDetailsOpen(true);
            }}
            className="order-1 lg:col-start-1 lg:row-start-1"
          />
        </ErrorBoundary>
        <ErrorBoundary
          variant="card"
          className="order-2 lg:col-start-2 lg:row-start-1"
        >
          <LatencyTrendCard
            server={server}
            className="order-2 lg:col-start-2 lg:row-start-1"
          />
        </ErrorBoundary>
        <ErrorBoundary
          variant="card"
          className="order-3 lg:col-start-1 lg:row-start-2"
        >
          <RuntimeCard
            server={server}
            className="order-3 lg:col-start-1 lg:row-start-2"
          />
        </ErrorBoundary>
        <ErrorBoundary
          variant="card"
          className="order-4 lg:col-start-2 lg:row-start-2"
        >
          <BillingTrafficCard
            server={server}
            className="order-4 lg:col-start-2 lg:row-start-2"
          />
        </ErrorBoundary>
        {hasResources ? (
          <ErrorBoundary
            variant="card"
            className="order-5 lg:col-span-2 lg:col-start-1 lg:row-start-3"
          >
            <ResourceTrendCard
              key={server.id}
              serverId={server.id}
              metrics={metrics}
              serverName={server.name}
              className="order-5 lg:col-span-2 lg:col-start-1 lg:row-start-3"
            />
          </ErrorBoundary>
        ) : null}
      </div>

      <Dialog
        open={detailsOpen}
        onOpenChange={(next) => {
          setDetailsOpen(next);
          if (!next) detailsFocus.restore();
        }}
      >
        <DialogContent
          ref={detailsDialogRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-slot="availability-details-dialog"
          className="max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto p-4 sm:max-w-[720px] sm:p-5"
          onOpenAutoFocus={(event) => {
            // 默认焦点会落到第一个可聚焦的 7 天段格上，顺带弹出它的 tooltip；
            // 打开弹窗时先把焦点放在弹窗容器，读屏从标题开始。
            event.preventDefault();
            detailsDialogRef.current?.focus();
          }}
        >
          <DialogHeader className="pr-8">
            <DialogTitle>
              {t("publicStatus.detail.availabilityDetails")}
            </DialogTitle>
          </DialogHeader>
          <AvailabilityDetailsCard server={server} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StatePanel({
  children,
  ...props
}: ComponentProps<typeof Card>) {
  return (
    <Card className="mx-auto w-full max-w-4xl rounded-xl py-0" {...props}>
      {children}
    </Card>
  );
}

export default function StatusDetailPage({ id }: { id: string }) {
  const { t } = useI18n();
  // 单机详情是主查询：服务器行、24h 序列与资源趋势都从这里取，不再为了
  // 页头 / 顶部数字去拉整份 `/public/status` 列表快照。
  // 终态独立于 query.error 保存：详情 404 后缓存已被删掉，仍要靠它继续渲染
  // 「未找到 / 未公开」面板，不能退回 loading 骨架。
  const { query: detail, terminal: detailTerminal } =
    usePublicStatusDetail(id);
  const detailErrorCode =
    detail.error instanceof ApiError ? detail.error.code : undefined;
  const detailFailure = publicStatusFailureKind({
    isError: detail.isError,
    hasData: detail.data !== undefined,
    code: detailErrorCode,
    terminal: detailTerminal,
  });
  // 旧后端没有详情接口（404 没有新业务 code）时，才打开列表兜底。
  const legacyFallback = shouldLoadLegacyStatusList({
    isError: detail.isError,
    hasData: detail.data !== undefined,
    code: detailErrorCode,
    terminal: detailTerminal,
  });
  const status = usePublicStatus({ enabled: legacyFallback });
  const legacyData = legacyFallback ? status.data : undefined;
  const disabled =
    detailFailure === "disabled" ||
    (legacyFallback && status.isError && isNotFound(status.error));
  const listServer =
    legacyData?.servers.find((item) => item.id === id) ?? null;
  // 明确的隐藏 / 关闭（not_found / disabled）优先于缓存：即使 React Query
  // 还留着上一份成功响应，也不能继续展示已不可见的详情。
  const detailData =
    detailFailure === null && detail.data?.server?.id === id
      ? detail.data
      : undefined;
  const server = detailData
    ? {
        ...detailData.server,
        // 详情里的顶层可见性字段（新后端可选）优先，其次沿用列表兜底。
        billing_hidden:
          detailData.server.billing_hidden ??
          detailData.billing_hidden ??
          listServer?.billing_hidden,
        // 详情接口的顶层序列优先；列表兜底时沿用旧后端仍可能带上的字段。
        series_24h:
          detailData.series_24h ?? detailData.server.series_24h ?? null,
      }
    : listServer;
  const detailNotFound = detailFailure === "not_found";
  const notFound =
    detailNotFound ||
    (legacyFallback && status.data !== undefined && listServer === null);
  const showError =
    !disabled &&
    !notFound &&
    server === null &&
    (legacyFallback
      ? status.isError && status.data === undefined
      : detail.isError);
  // 页头仍要面板名与「更新于」：详情可选的页头字段优先，旧后端用公开
  // `/health`（极小响应）与本机最近一次成功响应时间兜底。只有详情与旧列表
  // 数据都缺失 `panel_name`、且首次加载已经结束时才真正请求 health；hook
  // 仍无条件调用，仅按 enabled 关闭请求。
  const panelNameFromData =
    detailData?.panel_name?.trim() || legacyData?.panel_name?.trim() || "";
  const health = useHealth({
    enabled: shouldLoadStatusHealth({
      detailPanelName: detailData?.panel_name,
      legacyPanelName: legacyData?.panel_name,
      detailPending: detail.isPending,
      legacyPending: legacyFallback && status.isPending,
    }),
  });
  const panelName =
    panelNameFromData ||
    health.data?.panel_name?.trim() ||
    t("publicStatus.headingFallback");
  const generatedAt =
    detailData?.generated_at ??
    legacyData?.generated_at ??
    (detailFailure === null && detail.dataUpdatedAt > 0
      ? Math.floor(detail.dataUpdatedAt / 1_000)
      : undefined);
  const headerData =
    generatedAt === undefined
      ? undefined
      : { panel_name: panelName, generated_at: generatedAt };
  // 当前展示的数据来自哪个查询，就用那个查询的错误 / 刷新状态。
  const activeError = detailData !== undefined
    ? detail.isError
    : legacyFallback
      ? status.isError
      : detail.isError;
  const activeFetching = detailData !== undefined
    ? detail.isFetching
    : legacyFallback
      ? status.isFetching
      : detail.isFetching;
  const activeUpdatedAt = detailData !== undefined
    ? detail.dataUpdatedAt
    : legacyFallback
      ? status.dataUpdatedAt
      : detail.dataUpdatedAt;

  useDocumentTitle(
    `${server?.name ?? t("publicStatus.detail.titleFallback")} · ${panelName}`,
  );

  // 轮询失败但手里还有旧数据：继续展示，顶部加非阻塞提示条。
  const staleError = activeError && server !== null && !disabled;
  const lastSuccessAt =
    activeError && !disabled && activeUpdatedAt > 0
      ? formatClockTime(activeUpdatedAt / 1_000)
      : null;
  const retryActive = () => {
    void detail.refetch();
    if (legacyFallback) void status.refetch();
  };
  // 「最后上报」用相对时间，hover 给绝对时间；从未上报时只保留「从未上报」。
  const lastSeenRaw = server?.last_seen ?? null;
  const lastSeenAt =
    typeof lastSeenRaw === "number" &&
    Number.isFinite(lastSeenRaw) &&
    lastSeenRaw > 0
      ? lastSeenRaw
      : null;

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <StatusHeader
        data={headerData}
        isError={activeError}
        disabled={disabled}
        notFound={notFound}
      />

      <main className={cn(PAGE_CONTAINER, "flex flex-1 flex-col py-4")}>
        {staleError ? (
          <StaleBanner
            lastSuccessAt={lastSuccessAt}
            retrying={activeFetching}
            onRetry={retryActive}
          />
        ) : null}
        {disabled ? (
          <div className="flex flex-1 items-center justify-center">
            <StatePanel role="status" aria-live="polite">
              <EmptyState
                icon={ShieldIcon}
                title={t("publicStatus.disabled.title")}
                description={t("publicStatus.disabled.description")}
              />
            </StatePanel>
          </div>
        ) : showError ? (
          <div className="flex flex-1 items-center justify-center">
            <StatePanel role="alert" aria-live="assertive">
              <EmptyState
                icon={CloudOffIcon}
                title={t("publicStatus.error.title")}
                description={
                  lastSuccessAt
                    ? t("publicStatus.error.lastSuccess", {
                        time: lastSuccessAt,
                      })
                    : t("publicStatus.error.description")
                }
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      variant="outline"
                      className="h-10"
                      onClick={retryActive}
                      disabled={activeFetching}
                    >
                      <RefreshCwIcon
                        className={cn(
                          "icon-sm",
                          activeFetching && "animate-spin",
                        )}
                        aria-hidden="true"
                      />
                      {t("publicStatus.error.retry")}
                    </Button>
                    <Button variant="ghost" asChild className="h-10">
                      <Link to="/status">{t("publicStatus.detail.back")}</Link>
                    </Button>
                  </div>
                }
              />
            </StatePanel>
          </div>
        ) : notFound ? (
          <div className="flex flex-1 items-center justify-center">
            <StatePanel role="status" aria-live="polite">
              <EmptyState
                icon={ServerOffIcon}
                title={t("publicStatus.detail.notFoundTitle")}
                action={
                  <Button variant="outline" asChild className="h-10">
                    <Link to="/status">{t("publicStatus.detail.back")}</Link>
                  </Button>
                }
              />
            </StatePanel>
          </div>
        ) : server === null ? (
          <StatusDetailSkeleton label={t("publicStatus.loading")} />
        ) : (
          <>
            {/* 顶部操作行：返回列表在左，最后上报与刷新节奏在右。
                390 放不下时整组换到下一行，靠 ml-auto 仍然右对齐，
                返回按钮不参与压缩（shrink-0）。 */}
            <div
              data-slot="detail-top"
              className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
            >
              <Button
                variant="ghost"
                asChild
                className="-ml-2 h-10 shrink-0 px-2"
              >
                <Link to="/status" data-slot="detail-back">
                  <ArrowLeftIcon className="icon-sm" aria-hidden="true" />
                  {t("publicStatus.detail.back")}
                </Link>
              </Button>
              <div
                data-slot="detail-meta"
                className="ml-auto flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 text-xs text-muted-foreground"
              >
                <span
                  className="tnum whitespace-nowrap"
                  title={
                    lastSeenAt === null
                      ? undefined
                      : formatAbsoluteTime(lastSeenAt)
                  }
                >
                  {t("publicStatus.detail.lastReported", {
                    time:
                      lastSeenAt === null
                        ? t("publicStatus.server.neverSeen")
                        : formatRelativeTime(lastSeenAt),
                  })}
                </span>
                <span
                  aria-hidden="true"
                  className="h-3 w-px self-center bg-border max-sm:hidden"
                />
                <span className="whitespace-nowrap">
                  {t("publicStatus.detail.refreshHint")}
                </span>
              </div>
            </div>
            <DetailContent
              key={server.id}
              server={server}
              generatedAt={
                generatedAt ?? Math.floor(activeUpdatedAt / 1_000)
              }
              metrics={detailData?.metrics_24h ?? null}
            />
          </>
        )}
      </main>
    </div>
  );
}
