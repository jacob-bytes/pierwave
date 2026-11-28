import { useMemo, type ReactNode } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleHelpIcon,
  GlobeIcon,
  type LucideIcon,
} from "lucide-react";
import { AVAILABILITY_TEXT_CLASS } from "@/components/status/Availability";
import { HeroSparkline } from "@/components/status/HeroSparkline";
import { NodeGlobe } from "@/components/status/NodeGlobe";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import type {
  PublicStatusSeries,
  PublicStatusServer,
  PublicStatusSummary,
} from "@/lib/api";
import {
  countryCodeToFlag,
  countryDisplayName,
} from "@/lib/country";
import { formatBytes } from "@/lib/format";
import {
  heroLatencySeries,
  heroRateSeries,
  heroUptimeSeries,
  type HeroLineSeries,
  type HeroRateSeries,
} from "@/lib/heroSeries";
import { formatRatePairText, rateParts } from "@/lib/netRate";
import {
  availabilityPercentText,
  availabilityTone,
  averageLatency,
  averageUptime24h,
  busiestServer,
  onlineRateByDirection,
  PUBLIC_STATUS_GRID,
  statusHeadline,
  statusHeadlineKey,
  type OnlineRate,
} from "@/lib/publicStatus";
import {
  regionChips,
  type RegionChipStatus,
  type RegionGroup,
} from "@/lib/statusRegions";
import { cn } from "@/lib/utils";

/**
 * 公开页顶部的总结区：一句结论 + 三个大数字 + 一条脚注 + 地区分布 chips，
 * 右侧是点阵地球。
 *
 * 版式：页头与下方服务器格子共用同一套栅格（`PUBLIC_STATUS_GRID`：1 / 2 / 3 / 4
 * 列）。KPI 卡片占 3 列（xl）/ 2 列（lg、sm），地球占最后 1 列——因此 1440 下
 * 卡片右缘与第 3 张服务器卡的右缘严格对齐。地球区域不套卡片、无边框、无底色，
 * 直接落在页面背景上，宽度跟随最后 1 列（1440 下 326px）。
 * <lg 时地球落到 KPI 卡片下方，成为同一栅格里的独立单元格。
 *
 * - 在线 x/y 只在这里出现（旧汇总卡已删除）；
 * - 平均可用率只在这里出现（带三档色阶与填充条）；
 * - 当前总速率是新增数字，由在线机器的上下行速率现算；
 * - 旧汇总卡里的「最忙节点」「累计流量 / 今日」没有被重复的数值，
 *   收进脚注，信息不丢、也不和三个大数字抢视觉；
 * - 脚注下方补一行地区 chips（最多 8 个，按节点数降序），把卡片下部的
 *   空白变成可读的分布信息，不新增下钻。
 *
 * 卡片与点阵完全沿用 `ServerCard`，这里只负责页面顶部；地球本身见
 * `NodeGlobe`（状态着色、悬停 tooltip、自转与 reduced-motion 都在那里）。
 *
 * 三个大数字下方各有一张 20–24px 高的迷你图：延迟与速率来自后端 `series`，
 * 可用率由每台机器的 `buckets_24h` 现算。迷你图无坐标轴 / 网格 / 图例，
 * 没有数据时画虚线基线而不是 0 的平线（详见 `HeroSparkline`）。
 *
 * 高度方向：卡片与地球同高（1440 下都是 326px）。<lg 卡片不在同一行、高度由
 * 内容决定，四段之间用 20 / 20 / 12px 的外边距分组；≥lg 卡片被地球撑高，
 * 四段改为 `justify-evenly` + 12px 最小间距，多出来的高度平均分给卡片上下
 * 内边距和四段之间（1440 实测约 27px），不再把空白堆在「脚注」与「地区分布」
 * 之间。
 */

/**
 * 三个大数字共用一个骨架，保证标签、数值与迷你图在同一基线上。
 *
 * 宽屏是竖排（标签 → 数字 → 图）；<md 时三块堆叠成三行，图移到数字右侧、
 * 只占 42% 宽度，一行就能读完「标题 + 数字 + 趋势」，也不横滚。
 *
 * 不再有进度条：可用率的折线已经表达同一段历史，1px 的条只剩重复。
 */
function Stat({
  kpi,
  label,
  children,
  chart,
}: {
  /** 断言 / 截图脚本按它定位单列。 */
  kpi: "latency" | "uptime" | "rate";
  label: string;
  children: ReactNode;
  /** KPI 下方的迷你图；无数据时由 `HeroSparkline` 自己画空态。 */
  chart: ReactNode;
}) {
  return (
    <div
      data-slot="hero-kpi-column"
      data-kpi={kpi}
      className="flex min-w-0 items-center gap-3 py-3 first:pt-0 last:pb-0 md:flex-col md:items-stretch md:gap-0 md:py-0"
    >
      <div className="min-w-0 flex-1 md:flex-none">
        <div
          data-slot="hero-kpi-label"
          className="truncate text-xs text-muted-foreground"
        >
          {label}
        </div>
        {/* `min-h` 而不是固定高度：速率要放上下两个数字，窄屏换行时让它自然长高，
            另外两个数字仍从同一基线开始。宽屏列宽等分，迷你图用 `mt-auto`
            贴到列底，数字换成两行时三张图仍然在同一条水平线上。 */}
        {/* 宽屏固定预留两行数值的高度：速率是上下两行，固定后三列的趋势线
            落在同一条基线上，不靠 `mt-auto` 互相追赶。 */}
        <div className="mt-1.5 flex min-h-8 flex-wrap items-baseline gap-1 whitespace-nowrap sm:min-h-9 md:min-h-[56px]">
          {children}
        </div>
      </div>
      <div className="w-[42%] max-w-44 shrink-0 md:mt-auto md:w-full md:max-w-none md:pt-1">
        {chart}
      </div>
    </div>
  );
}

/**
 * 一个方向的当前速率：`↓ 12.3 MB/s`。
 *
 * 数值变化时用 `key` 重挂载一次 `value-settle`（150ms 透明度 0.55→1），
 * 只在这一格真的变了才播；20 秒轮询拿回同样的数字时 key 不变，不会闪。
 */
function RateValue({
  icon: Icon,
  label,
  bps,
}: {
  icon: LucideIcon;
  /** 无障碍名称（下行 / 上行）；图标本身对读屏隐藏。 */
  label: string;
  bps: number | null;
}) {
  const parts = rateParts(bps);

  return (
    <span className="inline-flex min-w-0 items-baseline gap-1">
      <Icon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{label}</span>
      {parts === null ? (
        <span
          data-slot="hero-kpi-value"
          data-kpi="rate"
          className="text-[19px] leading-none font-semibold text-muted-foreground sm:text-[26px] lg:text-[24px]"
        >
          —
        </span>
      ) : (
        <span
          key={`${parts.value} ${parts.unit}`}
          data-slot="hero-kpi-value"
          data-kpi="rate"
          className="value-settle tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-semibold whitespace-nowrap sm:text-[26px] lg:text-[24px]"
        >
          {parts.value}
          <span
            data-slot="hero-kpi-unit"
            className="text-xs font-normal text-muted-foreground"
          >
            {parts.unit}
          </span>
        </span>
      )}
    </span>
  );
}

/**
 * 当前总速率拆成上下行：`↓ 12.3 MB/s  ↑ 3.1 MB/s`。
 *
 * 两个方向都有数据才并列（桌面）；390 下每列只有约 100px，flex 自动换行成
 * 两行，不会把数字截断。两个方向都没有读数时整组只画一个 `—` —— 0 是
 * 「确实没有流量」，`—` 是「不知道」，两者不能混。
 */
function RateFlow({ rate }: { rate: OnlineRate | null }) {
  const { t } = useI18n();

  if (rate === null) {
    return (
      <span
        data-slot="hero-kpi-value"
        data-kpi="rate"
        className="text-[19px] leading-none font-semibold text-muted-foreground sm:text-[26px] lg:text-[24px]"
      >
        —
      </span>
    );
  }

  return (
    <div
      data-slot="hero-rate-flow"
      className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-1"
      title={formatRatePairText(rate.rx, rate.tx) ?? undefined}
    >
      <RateValue
        icon={ArrowDownIcon}
        label={t("publicStatus.server.trafficRx")}
        bps={rate.rx}
      />
      <RateValue
        icon={ArrowUpIcon}
        label={t("publicStatus.server.trafficTx")}
        bps={rate.tx}
      />
    </div>
  );
}

/** 地区 chip 的三档状态 + 未分组；底色 8% 对应色，文字用同一档颜色。 */
const REGION_TONE_CLASS: Record<RegionChipStatus, string> = {
  online: "border-success/25 bg-success/[0.08] text-success",
  partial: "border-warning/25 bg-warning/[0.08] text-warning",
  offline: "border-destructive/25 bg-destructive/[0.08] text-destructive",
  ungrouped: "border-border bg-muted/60 text-muted-foreground",
};

/**
 * 一个地区 chip：`🇭🇰 香港 3/3`。
 *
 * 只读：用 `span` + `role="listitem"`，没有 onClick、没有下钻；悬停时
 * `title` 给完整国家名（名称被 `max-w` 截断时仍能读全）。国旗是装饰，
 * 国家名与计数才是内容；没有合法代码时退回中性地球图标。
 */
function RegionChip({
  group,
  name,
  ariaLabel,
}: {
  group: RegionGroup;
  name: string;
  ariaLabel: string;
}) {
  const flag = group.country ? countryCodeToFlag(group.country) : null;

  return (
    <span
      role="listitem"
      data-region-chip
      data-region-country={group.country ?? "ungrouped"}
      data-region-status={group.status}
      data-region-total={group.total}
      data-region-online={group.online}
      aria-label={ariaLabel}
      title={name}
      className={cn(
        "inline-flex h-6 max-w-full shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] leading-none font-medium whitespace-nowrap",
        REGION_TONE_CLASS[group.status],
      )}
    >
      {flag ? (
        <span aria-hidden="true" className="text-xs leading-none select-none">
          {flag}
        </span>
      ) : (
        <GlobeIcon aria-hidden="true" className="size-3" />
      )}
      <span className="max-w-24 truncate">{name}</span>
      <span className="tnum opacity-80">
        {group.online}/{group.total}
      </span>
    </span>
  );
}

/**
 * 卡片脚注下方的「地区分布」：最多 8 个，按节点数降序。
 *
 * 数据只来自 `servers[].country_code` / `servers[].online`，所以不需要后端
 * 新接口；超出 8 个的地区折成一个 `+N`，`title` 说明被折叠的地区数与节点数。
 * 该行是卡片四段中的最后一段，间距由卡片统一分配（≥lg 约 27px）。
 */
function RegionDistribution({ servers }: { servers: PublicStatusServer[] }) {
  const { t, locale } = useI18n();
  const chips = useMemo(() => regionChips(servers), [servers]);

  if (chips.chips.length === 0) return null;

  const label = t("publicStatus.hero.regionDistribution");

  return (
    <div
      data-slot="hero-region-chips"
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5 pt-3 lg:pt-0"
    >
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <div
        role="list"
        aria-label={label}
        className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
      >
        {chips.chips.map((group) => {
          const name =
            group.country === null
              ? t("publicStatus.hero.regionUngrouped")
              : (countryDisplayName(group.country, locale) ?? group.country);
          return (
            <RegionChip
              key={group.country ?? "ungrouped"}
              group={group}
              name={name}
              ariaLabel={t("publicStatus.hero.regionChipAria", {
                name,
                online: group.online,
                total: group.total,
              })}
            />
          );
        })}
        {chips.overflow > 0 ? (
          <span
            data-slot="hero-region-overflow"
            data-region-overflow={chips.overflow}
            data-region-overflow-nodes={chips.hiddenNodes}
            title={t("publicStatus.hero.regionOverflowTitle", {
              count: chips.overflow,
              nodes: chips.hiddenNodes,
            })}
            className="inline-flex h-6 items-center rounded-full border border-border bg-muted/60 px-2 text-[11px] leading-none font-medium text-muted-foreground"
          >
            {t("publicStatus.hero.regionOverflow", {
              count: chips.overflow,
            })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** 没有 `series` 时传给迷你图的稳定空数据（避免每次渲染都造新对象）。 */
const EMPTY_LINE_SERIES: HeroLineSeries = { ts: [], values: [] };
const EMPTY_RATE_SERIES: HeroRateSeries = { ts: [], rx: [], tx: [] };

export function Hero({
  summary,
  servers,
  series,
}: {
  summary: PublicStatusSummary;
  servers: PublicStatusServer[];
  /**
   * 最近一小时的趋势序列；旧后端不返回。缺失时延迟 / 速率两张图进空态，
   * 可用率图仍由 `buckets_24h` 现算。
   */
  series?: PublicStatusSeries | null;
}) {
  const { t } = useI18n();

  const headline = statusHeadline(servers);
  const headlineText = statusHeadlineKey(headline);
  // 只有「全部在线且可用率都达标」才是安静的呼吸点；部分离线或可用率
  // 偏低转 warning，全部离线按设计规范用 muted（离线不是错误）。
  const calm =
    headline.kind === "all-online" && headline.lowAvailability === 0;
  const dotTone = calm
    ? "bg-primary"
    : headline.kind === "all-offline" || headline.kind === "empty"
      ? "bg-muted-foreground"
      : "bg-warning";

  // 平均延迟只算在线机器；没有读数时是 null，大数字显示 —，不写成 0 ms。
  const averageLatencyMs = averageLatency(servers);

  // 三张迷你图的数据：延迟 / 速率来自后端 series，可用率由 24 个桶现算。
  const latencyChart = heroLatencySeries(series) ?? EMPTY_LINE_SERIES;
  const rateChart = heroRateSeries(series) ?? EMPTY_RATE_SERIES;
  const uptimeChart = heroUptimeSeries(servers);

  // 平均可用率与图必须同源：24 个桶全空时，即使后端仍带着 uptime_24h，
  // 也把数字显示为 —。否则会出现「100% + 数据收集中」的自相矛盾。
  const uptimeHasSamples = uptimeChart.values.some((value) => value !== null);
  const averageUptime = averageUptime24h(servers);
  const averagePercentText = uptimeHasSamples
    ? availabilityPercentText(averageUptime)
    : null;
  const averageTone = uptimeHasSamples
    ? availabilityTone(averageUptime)
    : "unknown";

  // 当前总速率：所有在线机器的上下行分别求和；没有任何读数时 null → —。
  const rate = onlineRateByDirection(servers);

  const busiest = busiestServer(servers);
  const busiestLoad =
    busiest && busiest.load1 !== null && Number.isFinite(busiest.load1)
      ? busiest.load1.toFixed(2)
      : null;

  return (
    <div
      data-hero
      className={cn(PUBLIC_STATUS_GRID, "min-w-0 items-stretch")}
    >
      <Card
        role="group"
        aria-label={t("publicStatus.hero.aria")}
        data-hero-card
        className="min-w-0 gap-0 rounded-xl p-4 [--card-spacing:--spacing(4)] sm:col-span-2 sm:p-5 lg:col-span-2 lg:h-full lg:justify-evenly lg:gap-3 xl:col-span-3"
      >
        {/* 结论是这一屏的主句：左对齐、允许换行，永远不截断成看不懂的半句。
            宽屏最多到 32rem，不再强行占满。 */}
        <div
          data-slot="hero-headline"
          className="flex min-w-0 items-start gap-2.5 lg:max-w-[32rem]"
        >
          <span
            aria-hidden="true"
            className={cn(
              "mt-[0.45rem] size-2 shrink-0 rounded-full",
              dotTone,
              calm && "status-breathe",
            )}
          />
          <p className="min-w-0 text-lg leading-snug font-semibold tracking-tight text-pretty sm:text-xl">
            {t(headlineText.key, headlineText.values)}
          </p>
        </div>

        {/* 三个大数字：<md 堆叠成三行（标题 + 数字 + 迷你图），md 起三列等分。
            卡片内容宽度铺满（xl 1440 下约 970px），列距 44px，每组约 294px；
            三张迷你图随列宽变长并落在同一条基线上。 */}
        <div
          data-slot="hero-kpi-section"
          className="mt-5 min-w-0 lg:mt-0"
        >
          <div
            data-slot="hero-kpi-grid"
            className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-3 md:gap-x-11 md:divide-y-0"
          >
            <Stat
              kpi="latency"
              label={t("publicStatus.hero.averageLatency")}
              chart={
                <HeroSparkline kind="latency" data={latencyChart} />
              }
            >
              {averageLatencyMs === null ? (
                <span
                  data-slot="hero-kpi-value"
                  data-kpi="latency"
                  className="text-[19px] leading-none font-semibold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                >
                  —
                </span>
              ) : (
                <span
                  data-slot="hero-kpi-value"
                  data-kpi="latency"
                  className="tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-semibold sm:text-[26px] lg:text-[24px]"
                >
                  {averageLatencyMs}
                  <span
                    data-slot="hero-kpi-unit"
                    className="text-xs font-normal text-muted-foreground"
                  >
                    ms
                  </span>
                </span>
              )}
            </Stat>

            <Stat
              kpi="uptime"
              label={t("publicStatus.hero.averageUptime")}
              chart={
                <HeroSparkline
                  kind="uptime"
                  data={uptimeChart}
                  tone={averageTone}
                />
              }
            >
              {averagePercentText === null ? (
                <span
                  data-slot="hero-kpi-value"
                  data-kpi="uptime"
                  className="text-[19px] leading-none font-semibold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                >
                  —
                </span>
              ) : (
                <span
                  data-slot="hero-kpi-value"
                  data-kpi="uptime"
                  className={cn(
                    "tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-semibold sm:text-[26px] lg:text-[24px]",
                    AVAILABILITY_TEXT_CLASS[averageTone],
                  )}
                >
                  {averagePercentText}
                  <span
                    data-slot="hero-kpi-unit"
                    className="text-xs font-normal text-muted-foreground"
                  >
                    %
                  </span>
                </span>
              )}
            </Stat>

            <Stat
              kpi="rate"
              label={t("publicStatus.hero.totalRate")}
              chart={<HeroSparkline kind="rate" data={rateChart} />}
            >
              <RateFlow rate={rate} />
            </Stat>
          </div>
        </div>

        {/* 脚注承接旧汇总卡里不重复的两项：最忙节点与流量。 */}
        <div className="mt-5 min-w-0 lg:mt-0">
          <div
            data-slot="hero-footer-line"
            className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="shrink-0">
                {t("publicStatus.summary.busiest")}
              </span>
              {busiest ? (
                <>
                  <span
                    className="max-w-40 truncate text-foreground"
                    title={busiest.name}
                  >
                    {busiest.name}
                  </span>
                  {busiestLoad === null ? null : (
                    <span className="tnum shrink-0">
                      · {t("publicStatus.hero.load", { value: busiestLoad })}
                    </span>
                  )}
                </>
              ) : (
                <span className="truncate">
                  {t("publicStatus.summary.busiestHint")}
                </span>
              )}
            </span>

            <span
              aria-hidden="true"
              className="hidden h-3 w-px shrink-0 bg-border sm:block"
            />

            <span className="tnum inline-flex items-center gap-1.5">
              <span>{t("publicStatus.summary.monthTraffic")}</span>
              <span className="text-foreground">
                {formatBytes(summary.traffic_month)}
              </span>
            </span>

            <span
              aria-hidden="true"
              className="hidden h-3 w-px shrink-0 bg-border sm:block"
            />

            <span className="tnum">
              {t("publicStatus.summary.today", {
                value: formatBytes(summary.traffic_today),
              })}
            </span>
          </div>
        </div>

        {/* 脚注下方的空白交给地区分布：最多 8 个 chip，只读、不下钻。 */}
        <RegionDistribution servers={servers} />
      </Card>

      {/* 地球是页头最后 1 列的独立单元格：不套卡片、无边框底色，直接落在
          页面背景上。宽度跟随最后 1 列（1440 时为 326px），但整体封顶
          340px；<lg 落到卡片下方。 */}
      <div
        data-slot="hero-globe-stage"
        className="relative mx-auto w-full max-w-[340px] min-w-0 self-center sm:col-span-1"
      >
        <NodeGlobe servers={servers} className="aspect-square w-full" />
        {/* 图例收成一个小问号：悬停 / 聚焦才展开，球下方不再常驻一行说明。 */}
        <TooltipProvider delayDuration={150}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("publicStatus.hero.globeHintAria")}
                data-slot="hero-globe-hint"
                className="absolute top-0 right-0 text-muted-foreground hover:text-foreground"
              >
                <CircleHelpIcon className="icon-sm" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent
              side="left"
              align="start"
              className="max-w-[22rem] items-start leading-normal text-pretty"
            >
              <div className="flex flex-col gap-1.5">
                <span data-globe-hint-text>{t("publicStatus.hero.globeHint")}</span>
                <span
                  data-globe-legend="online"
                  className="inline-flex items-center gap-1.5 text-success"
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-success"
                  />
                  {t("publicStatus.hero.globeStatusOnline")}
                </span>
                <span
                  data-globe-legend="partial"
                  className="inline-flex items-center gap-1.5 text-warning"
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-warning"
                  />
                  {t("publicStatus.hero.globeStatusPartial")}
                </span>
                <span
                  data-globe-legend="offline"
                  className="inline-flex items-center gap-1.5 text-destructive"
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-destructive"
                  />
                  {t("publicStatus.hero.globeStatusOffline")}
                </span>
              </div>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>
  );
}
