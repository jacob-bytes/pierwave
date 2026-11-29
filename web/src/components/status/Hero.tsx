import { useMemo, useState, type ReactNode } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleHelpIcon,
  type LucideIcon,
} from "lucide-react";
import { AVAILABILITY_TEXT_CLASS } from "@/components/status/Availability";
import { HeroSparkline } from "@/components/status/HeroSparkline";
import { NodeGlobe, type GlobeFocus } from "@/components/status/NodeGlobe";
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
import { countryDisplayName } from "@/lib/country";
import {
  continentNameKey,
  type ContinentCode,
} from "@/lib/countryContinents";
import { formatByteValue } from "@/lib/bytes";
import {
  heroLatencySeries,
  heroRateSeries,
  heroTrafficSeries,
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
  continentChips,
  continentFocusTarget,
  regionCountryDetails,
  type ContinentChips,
  type ContinentGroup,
  type RegionChipStatus,
} from "@/lib/statusRegions";
import {
  trafficMonthDailyDelta,
  type TrafficMonthTone,
} from "@/lib/trafficDelta";
import { cn } from "@/lib/utils";

/**
 * 公开页顶部的总结区：一句结论 + 四个大数字 + 一条脚注 + 地区分布 chips，
 * 右侧是点阵地球。
 *
 * 版式：页头与下方服务器格子共用同一套栅格（`PUBLIC_STATUS_GRID`：1 / 2 / 3 / 4
 * 列）。KPI 卡片占 3 列（xl）/ 2 列（lg、sm），地球占最后 1 列——因此 1440 下
 * 卡片右缘与第 3 张服务器卡的右缘严格对齐。地球区域不套卡片、无边框、无底色，
 * 直接落在页面背景上；地球本身定尺 **280×280** 并在最后一列水平居中，
 * 页头行高随之为 280px（390 下 232px，落在 220–240 区间）。
 * <lg 时地球落到 KPI 卡片下方，成为同一栅格里的独立单元格。
 *
 * - 在线 x/y 只在这里出现（旧汇总卡已删除）；
 * - 平均可用率只在这里出现（带三档色阶与填充条）；
 * - 当前总速率由在线机器的上下行速率现算；
 * - 第四块是流量：大数字是今日流量，副行是累计流量 + 「较本月日均 ±N%」；
 *   日均按 `generated_at` 的本地日期（含今天）算，字段缺失 / 为 0 时整句隐藏；
 *   旧的脚注重复项已删，脚注只留「最忙节点 · 负载」；
 * - 脚注下方补一行大洲 chips（最多 6 枚，按节点数降序），把卡片下部的
 *   空白变成可读的分布信息；国家明细在悬停 / 聚焦浮层里，不新增下钻；
 *   悬停 / 聚焦同时把右上角地球转到该大洲加权中心并压暗其它大洲。
 *
 * 卡片与点阵完全沿用 `ServerCard`，这里只负责页面顶部；地球本身见
 * `NodeGlobe`（状态着色、悬停 tooltip、自转与 reduced-motion 都在那里）。
 *
 * 四个大数字下方各有一张 20–24px 高的迷你图：延迟 / 速率 / 流量来自后端
 * `series`（流量由速率积分），可用率由每台机器的 `buckets_24h` 现算。
 * 迷你图无坐标轴 / 网格 / 图例，没有数据时画底部虚线基线而不是 0 的平线；
 * 四列共用一条「数据收集中」提示，只由第一张空图在右下角写一次
 * （详见 `HeroSparkline`）。
 *
 * 高度方向：卡片与地球同高（1440 下都是 280px）。<lg 卡片不在同一行、高度由
 * 内容决定，四段之间用 20 / 20 / 12px 的外边距分组；≥lg 卡片被地球撑高，
 * 四段改为 `justify-evenly` + 12px 最小间距，多出来的高度平均分给卡片上下
 * 内边距和四段之间（1440 实测约 18px，上限仍 ≤28px），不再把空白堆在
 * 「脚注」与「地区分布」之间。
 */

/**
 * 四个大数字共用一个骨架，保证标签、数值与迷你图在同一基线上。
 *
 * 宽屏是竖排（标签 → 数字 → 图）；<md 时四块堆叠成四行，图移到数字右侧、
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
  kpi: "latency" | "uptime" | "rate" | "traffic";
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
            另外三个数字仍从同一基线开始。宽屏列宽等分，迷你图用 `mt-auto`
            贴到列底，数字换成两行时四张图仍然在同一条水平线上。 */}
        {/* 宽屏固定预留两行数值的高度：速率是上下两行，固定后四列的趋势线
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

/** 大洲 chip 的三档状态；底色 8% 对应色，文字用同一档颜色。 */
const REGION_TONE_CLASS: Record<RegionChipStatus, string> = {
  online: "border-success/25 bg-success/[0.08] text-success",
  partial: "border-warning/25 bg-warning/[0.08] text-warning",
  offline: "border-destructive/25 bg-destructive/[0.08] text-destructive",
};

/** 今日流量相对本月日均：涨用 success、跌用 warning、持平保持 muted。 */
const TRAFFIC_DELTA_TONE_CLASS: Record<TrafficMonthTone, string> = {
  up: "text-success",
  down: "text-warning",
  flat: "text-muted-foreground",
};

/**
 * 一个大洲 chip：`亚洲 8/9`。
 *
 * 只读，不下钻：用 `span` + `role="listitem"`，没有 onClick；悬停 / 键盘聚焦
 * 展开该大洲内的国家明细（最多 8 行 +N），同时把地球转到该大洲正面并压暗
 * 其它大洲。chip 本身只回答「这一片区域是否可用」，国家明细是补充信息，
 * 所以浮层不画成第二条工具栏。
 */
function RegionChip({
  group,
  name,
  ariaLabel,
  active,
  onEnter,
  onLeave,
  onFocus,
  onBlur,
}: {
  group: ContinentGroup;
  name: string;
  ariaLabel: string;
  /** 当前这枚 chip 是否正在驱动地球。 */
  active: boolean;
  onEnter: () => void;
  onLeave: () => void;
  onFocus: () => void;
  onBlur: () => void;
}) {
  const { t, locale } = useI18n();
  const details = regionCountryDetails(group);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="listitem"
          tabIndex={0}
          data-region-chip
          data-region-continent={group.continent}
          data-region-status={group.status}
          data-region-total={group.total}
          data-region-online={group.online}
          data-region-country-count={group.countries.length}
          data-region-active={active ? "true" : "false"}
          aria-label={ariaLabel}
          onPointerEnter={onEnter}
          onPointerLeave={onLeave}
          onFocus={onFocus}
          onBlur={onBlur}
          className={cn(
            "flex h-6 w-full min-w-0 items-center justify-center gap-1 rounded-full border px-2 text-[11px] leading-none font-medium whitespace-nowrap",
            REGION_TONE_CLASS[group.status],
          )}
        >
          <span className="min-w-0 truncate">{name}</span>
          <span className="tnum shrink-0 opacity-80">
            {group.online}/{group.total}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        align="start"
        sideOffset={6}
        className="max-w-[18rem] items-start border border-border bg-popover px-2.5 py-2 text-[11px] leading-tight whitespace-nowrap text-popover-foreground shadow-lg/40 [&_svg]:bg-popover [&_svg]:fill-popover"
      >
        <div
          data-region-detail
          data-region-detail-continent={group.continent}
          data-region-detail-country-count={group.countries.length}
          className="flex min-w-0 flex-col gap-1"
        >
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4">
            <span className="font-medium">{name}</span>
            <span className="tnum text-muted-foreground">
              {group.online}/{group.total}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            {details.rows.map((country) => {
              const countryName =
                country.country === null
                  ? t("publicStatus.hero.regionUngrouped")
                  : (countryDisplayName(country.country, locale) ??
                    country.country);
              return (
                <div
                  key={country.country ?? "ungrouped"}
                  data-region-detail-row
                  data-region-detail-country={country.country ?? "ungrouped"}
                  data-region-detail-online={country.online}
                  data-region-detail-total={country.total}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4"
                >
                  <span className="max-w-48 truncate text-muted-foreground">
                    {countryName}
                  </span>
                  <span className="tnum">
                    {country.online}/{country.total}
                  </span>
                </div>
              );
            })}
          </div>
          {details.overflow > 0 ? (
            <div
              data-region-detail-more
              data-region-detail-overflow={details.overflow}
              className="tnum text-muted-foreground"
            >
              {t("publicStatus.hero.regionDetailMore", {
                count: details.overflow,
              })}
            </div>
          ) : null}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * 卡片脚注下方的「地区分布」：按大洲聚合，最多 6 枚，按节点数降序。
 *
 * 数据只来自 `servers[].country_code` / `servers[].online`，所以不需要后端
 * 新接口；超出 6 个大洲的部分折成一个 `+N`，`title` 说明被折叠的大洲数与
 * 节点数。悬停 / 聚焦某枚 chip 才展开国家明细，常驻界面只保留大洲粒度。
 */
function RegionDistribution({
  chips,
  activeContinent,
  onEnter,
  onLeave,
  onFocus,
  onBlur,
}: {
  chips: ContinentChips;
  activeContinent: ContinentCode | null;
  onEnter: (continent: ContinentCode) => void;
  onLeave: (continent: ContinentCode) => void;
  onFocus: (continent: ContinentCode) => void;
  onBlur: (continent: ContinentCode) => void;
}) {
  const { t } = useI18n();

  if (chips.chips.length === 0) return null;

  const label = t("publicStatus.hero.regionDistribution");

  return (
    <div
      data-slot="hero-region-chips"
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5 pt-3 lg:pt-0"
    >
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <TooltipProvider delayDuration={150}>
        {/* 等宽 grid：≥sm 用 auto-fit + 96px 下限，3 枚时三枚平分整行；
            390 下固定两列换行。`+N` 与 chip 一样占满最后一格。 */}
        <div
          role="list"
          aria-label={label}
          data-region-grid
          className="grid min-w-0 flex-1 grid-cols-2 items-center gap-1.5 sm:grid-cols-[repeat(auto-fit,minmax(96px,1fr))]"
        >
          {chips.chips.map((group) => {
            const name = t(continentNameKey(group.continent));
            return (
              <RegionChip
                key={group.continent}
                group={group}
                name={name}
                ariaLabel={t("publicStatus.hero.regionChipAria", {
                  name,
                  online: group.online,
                  total: group.total,
                })}
                active={activeContinent === group.continent}
                onEnter={() => onEnter(group.continent)}
                onLeave={() => onLeave(group.continent)}
                onFocus={() => onFocus(group.continent)}
                onBlur={() => onBlur(group.continent)}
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
              className="flex h-6 w-full items-center justify-center rounded-full border border-border bg-muted/60 px-2 text-[11px] leading-none font-medium text-muted-foreground"
            >
              {t("publicStatus.hero.regionOverflow", {
                count: chips.overflow,
              })}
            </span>
          ) : null}
        </div>
      </TooltipProvider>
    </div>
  );
}

/** 没有 `series` 时传给迷你图的稳定空数据（避免每次渲染都造新对象）。 */
const EMPTY_LINE_SERIES: HeroLineSeries = { ts: [], values: [] };
const EMPTY_RATE_SERIES: HeroRateSeries = { ts: [], rx: [], tx: [] };

/**
 * 一条线至少要两个有效点才画得出趋势。
 *
 * 与 `multiSparkGeometry` 的 `minPoints: 2` 同一口径：空态判断放在这里，
 * 是为了让「哪一列负责唯一一条空态文案」由卡片统一决定，而不是四张图各写
 * 一套、各显示一次。0 是有效读数。
 */
function hasTrend(values: readonly (number | null)[]): boolean {
  let count = 0;
  for (const value of values) {
    if (value !== null) count += 1;
  }
  return count >= 2;
}

/** 非负有限数才是有效字节数；0 有效，缺失 / NaN / 负数是「不知道」。 */
function finiteBytes(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** `154 GB` → `{ value: "154", unit: "GB" }`，让单位走 12px 的弱化样式。 */
function splitByteText(value: number): { value: string; unit: string } {
  const text = formatByteValue(value);
  const separator = text.lastIndexOf(" ");
  if (separator <= 0) return { value: text, unit: "" };
  return {
    value: text.slice(0, separator),
    unit: text.slice(separator + 1),
  };
}

export function Hero({
  summary,
  servers,
  series,
  generatedAt,
}: {
  summary: PublicStatusSummary;
  servers: PublicStatusServer[];
  /**
   * 最近一小时的趋势序列；旧后端不返回。缺失时延迟 / 速率 / 流量三张图
   * 进空态，可用率图仍由 `buckets_24h` 现算。
   */
  series?: PublicStatusSeries | null;
  /**
   * 响应生成时间（Unix 秒），用于「今日 vs 本月日均」的当月天数；
   * 旧后端 / 缺失时不显示这句比较。
   */
  generatedAt?: number;
}) {
  const { t } = useI18n();
  const [hoveredContinent, setHoveredContinent] =
    useState<ContinentCode | null>(null);
  const [focusedContinent, setFocusedContinent] =
    useState<ContinentCode | null>(null);
  // 悬停优先于键盘焦点：鼠标移到另一枚 chip 时立刻切换，移开后回到焦点那枚。
  const activeContinent = hoveredContinent ?? focusedContinent;
  const chips = useMemo(() => continentChips(servers), [servers]);
  const globeFocus = useMemo<GlobeFocus | null>(() => {
    if (activeContinent === null) return null;
    const group = chips.chips.find(
      (chip) => chip.continent === activeContinent,
    );
    if (!group) return null;
    const target = continentFocusTarget(group);
    return target
      ? { continent: activeContinent, lon: target.lon, lat: target.lat }
      : null;
  }, [activeContinent, chips]);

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

  // 四张迷你图的数据：延迟 / 速率 / 流量来自后端 series，可用率由 24 个桶现算。
  const latencyChart = heroLatencySeries(series) ?? EMPTY_LINE_SERIES;
  const rateChart = heroRateSeries(series) ?? EMPTY_RATE_SERIES;
  const uptimeChart = heroUptimeSeries(servers);
  // 第四块：今日 / 累计取 summary（后端既有字段），迷你图把 rate 序列积分成
  // 窗口内累计流量；没有 series 时图进空态，不影响两个大数字。
  const trafficChart = heroTrafficSeries(series) ?? EMPTY_LINE_SERIES;
  const todayTraffic = finiteBytes(summary.traffic_today);
  const totalTraffic = finiteBytes(summary.traffic_month);
  const todayParts = todayTraffic === null ? null : splitByteText(todayTraffic);
  // 今日 vs 本月日均：日均 = 月累计 / 含今天的已过天数；缺字段 / 日均 0 时
  // 整句不渲染。面积图仍只画 rate 积分，不受这句影响。
  const trafficDelta = trafficMonthDailyDelta(
    todayTraffic,
    totalTraffic,
    generatedAt,
  );
  const trafficDeltaText =
    trafficDelta === null
      ? null
      : trafficDelta.tone === "flat"
        ? t("publicStatus.hero.trafficVsMonthFlat")
        : t(
            trafficDelta.tone === "up"
              ? "publicStatus.hero.trafficVsMonthUp"
              : "publicStatus.hero.trafficVsMonthDown",
            { percent: Math.abs(trafficDelta.percent) },
          );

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

  // 四张图的空态口径与迷你图几何一致；同一张卡片最多只显示一条文案，
  // 按 KPI 顺序交给第一张空图（四列全空时就是第一列「平均延迟」）。
  const latencyEmpty = !hasTrend(latencyChart.values);
  const uptimeEmpty = !hasTrend(uptimeChart.values);
  const rateEmpty = !hasTrend(rateChart.rx) && !hasTrend(rateChart.tx);
  const trafficEmpty = !hasTrend(trafficChart.values);
  const emptyHintKpi = latencyEmpty
    ? "latency"
    : uptimeEmpty
      ? "uptime"
      : rateEmpty
        ? "rate"
        : trafficEmpty
          ? "traffic"
          : null;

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
        data-hero-empty-hint={emptyHintKpi ?? undefined}
        className="hero-card relative z-10 min-w-0 gap-0 rounded-xl bg-transparent p-4 ring-0 shadow-none [--card-spacing:--spacing(4)] sm:col-span-2 sm:p-5 lg:col-span-2 lg:h-full lg:justify-evenly lg:gap-3 lg:-mr-14 lg:pr-12 xl:col-span-3"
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

        {/* 四个大数字：<md 堆叠成四行（标题 + 数字 + 迷你图），md 起四列等分。
            卡片内容宽度铺满（xl 1440 下约 970px），列距 40px，每组约 212px；
            四张迷你图随列宽变长并落在同一条基线上。 */}
        <div
          data-slot="hero-kpi-section"
          className="mt-5 min-w-0 lg:mt-0"
        >
          <div
            data-slot="hero-kpi-grid"
            className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-4 md:gap-x-10 md:divide-y-0"
          >
            <Stat
              kpi="latency"
              label={t("publicStatus.hero.averageLatency")}
              chart={
                <HeroSparkline
                  kind="latency"
                  data={latencyChart}
                  showEmptyHint={emptyHintKpi === "latency"}
                />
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
                  showEmptyHint={emptyHintKpi === "uptime"}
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
              chart={
                <HeroSparkline
                  kind="rate"
                  data={rateChart}
                  showEmptyHint={emptyHintKpi === "rate"}
                />
              }
            >
              <RateFlow rate={rate} />
            </Stat>

            <Stat
              kpi="traffic"
              label={t("publicStatus.hero.traffic")}
              chart={
                <HeroSparkline
                  kind="traffic"
                  data={trafficChart}
                  showEmptyHint={emptyHintKpi === "traffic"}
                />
              }
            >
              <div
                data-slot="hero-traffic-values"
                className="flex min-w-0 flex-col gap-0.5"
              >
                {todayParts === null ? (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="traffic"
                    className="text-[19px] leading-none font-semibold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                  >
                    —
                  </span>
                ) : (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="traffic"
                    data-traffic-today={todayTraffic ?? undefined}
                    className="tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-semibold whitespace-nowrap sm:text-[26px] lg:text-[24px]"
                  >
                    {todayParts.value}
                    <span
                      data-slot="hero-kpi-unit"
                      className="text-xs font-normal text-muted-foreground"
                    >
                      {todayParts.unit}
                    </span>
                  </span>
                )}
                {totalTraffic === null ? null : (
                  <div
                    data-slot="hero-traffic-subrow"
                    className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-none text-muted-foreground"
                  >
                    <span
                      data-slot="hero-kpi-subvalue"
                      data-kpi="traffic"
                      data-traffic-total={totalTraffic}
                      className="tnum whitespace-nowrap"
                    >
                      {t("publicStatus.hero.trafficTotal")}{" "}
                      <span className="text-foreground/80">
                        {formatByteValue(totalTraffic)}
                      </span>
                    </span>
                    {trafficDelta === null || trafficDeltaText === null ? null : (
                      <>
                        <span aria-hidden="true" className="opacity-60">
                          ·
                        </span>
                        <span
                          data-slot="hero-traffic-delta"
                          data-kpi="traffic"
                          data-traffic-delta={trafficDelta.percent}
                          data-traffic-delta-tone={trafficDelta.tone}
                          data-traffic-month-avg={
                            Math.round(trafficDelta.average * 100) / 100
                          }
                          data-traffic-month-days={trafficDelta.days}
                          className={cn(
                            "tnum whitespace-nowrap",
                            TRAFFIC_DELTA_TONE_CLASS[trafficDelta.tone],
                          )}
                        >
                          {trafficDeltaText}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            </Stat>
          </div>
        </div>

        {/* 脚注只保留「最忙节点 · 负载」；今日 / 累计流量已经移到第四块，
            不再重复。 */}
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
          </div>
        </div>

        {/* 脚注下方的空白交给地区分布：最多 6 枚大洲 chip，只读；
            国家明细在悬停 / 聚焦浮层里，同时驱动右上角地球的朝向。 */}
        <RegionDistribution
          chips={chips}
          activeContinent={activeContinent}
          onEnter={(continent) => setHoveredContinent(continent)}
          onLeave={(continent) =>
            setHoveredContinent((previous) =>
              previous === continent ? null : previous,
            )
          }
          onFocus={(continent) => setFocusedContinent(continent)}
          onBlur={(continent) =>
            setFocusedContinent((previous) =>
              previous === continent ? null : previous,
            )
          }
        />
      </Card>

      {/* 地球是页头最后 1 列的独立单元格：不套卡片、无边框底色，直接落在
          页面背景上。外层占满最后一列，内层地球定尺 280×280 并水平居中
          （390 下 232px），页头行高由地球决定；<lg 落到卡片下方。 */}
      <div
        data-slot="hero-globe-stage"
        className="relative z-0 mx-auto w-full min-w-0 self-center sm:col-span-1"
      >
        <div
          data-slot="hero-globe-frame"
          className="relative mx-auto aspect-square w-[232px] max-w-full sm:w-[280px]"
        >
          <NodeGlobe
            servers={servers}
            focus={globeFocus}
            className="aspect-square w-full"
          />
          {/* 图例收成一个小问号：悬停 / 聚焦才展开，球下方不再常驻一行说明。
              按钮贴地球右上角；圆角留出的空隙保证它不压到点阵。 */}
          <TooltipProvider delayDuration={150}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("publicStatus.hero.globeHintAria")}
                  data-slot="hero-globe-hint"
                  className="absolute top-0 right-0 text-muted-foreground hover:text-foreground max-sm:min-h-7 max-sm:min-w-7"
                >
                  <CircleHelpIcon className="icon-sm" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent
                side="left"
                align="start"
                sideOffset={8}
                collisionPadding={8}
                className="max-w-[16rem] items-start leading-normal text-pretty lg:max-w-[22rem]"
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
    </div>
  );
}
