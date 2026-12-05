import { useMemo, useState, type ReactNode } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CircleXIcon,
  CpuIcon,
  GlobeIcon,
  TriangleAlertIcon,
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
import { countryCodeToFlag, countryDisplayName } from "@/lib/country";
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
  statusHeadlineCounts,
  statusHeadlineKey,
  statusLowAvailabilityKey,
  statusVerdict,
  type HeadlineCount,
  type OnlineRate,
  type StatusVerdict,
} from "@/lib/publicStatus";
import {
  continentFlagCountry,
  continentFocusTarget,
  continentGroups,
  continentOnlineRatio,
  continentOverview,
  countryOnlineRatio,
  regionCountryDetails,
  regionSegmentOpacity,
  regionSegments,
  regionStatus,
  regionStatusKey,
  REGION_DIMMED_OPACITY,
  REGION_SEGMENT_GAP,
  REGION_SEGMENT_HEIGHT,
  type ContinentGroup,
  type ContinentOverview,
  type RegionSegment,
  type RegionStatus,
} from "@/lib/statusRegions";
import { trafficMonthDailyDelta } from "@/lib/trafficDelta";
import { cn } from "@/lib/utils";

/**
 * 公开页顶部的总结区：一句结论 + 四个大数字 + 地区分布堆叠条，
 * 右侧是点阵地球。
 *
 * 版式：页头与下方服务器格子共用同一套栅格（`PUBLIC_STATUS_GRID`：1 / 2 / 3 / 4
 * 列）。KPI 卡片占 3 列（xl）/ 2 列（lg、sm），地球占最后 1 列——因此 1440 下
 * 卡片右缘与第 3 张服务器卡的右缘严格对齐。地球区域不套卡片、无边框、无底色，
 * 直接落在页面背景上；地球本身定尺 **240×240** 并在最后一列水平居中，
 * 页头行高随之为 240px（390 下 200px）。页头总高 ≤240px。
 * <lg 时地球落到 KPI 卡片下方，成为同一栅格里的独立单元格。
 *
 * - 主状态标签只用一句话：部分节点异常 / 全部正常 / 全部离线，淡色底 +
 *   图标 + 13px semibold 文字，warning / success / destructive 按结论取色；
 * - 在线 / 降级 / 离线是同一组里的三个台数 + 一条分段比例条（8 : 2 : 5），
 *   数字与条紧挨着，比例一眼可读；台数按 `servers` 现算，与筛选 Tab 同口径：
 *   在线 = `online && xray_running !== false`、异常 = `online && xray_running
 *   === false`、离线 = `!online`；
 * - 「N 台可用率偏低」不再有独立红色胶囊，只作为「24h 可用率」数字下的
 *   小字副标；主状态因此不会被可用率细节改写成「部分异常」；
 * - 当前总速率由在线机器的上下行速率现算，≥sm 一行水平排开
 *   （`↓ 20.3 MB/s ↑ 6 MB/s`，数字 20px、单位 11px），390 回退两行；
 * - 第四块是流量：大数字是今日流量，右侧同一行是小字 muted 的「累计 151
 *   GB · 较本月日均 ±N%」；390 允许整组换行到下一行，但不拆散副标内部；
 * - 「最高负载」badge 与主状态组同一行右对齐（390 换行到下一行并居中）：
 *   CpuIcon + 文案 + 节点名 + (负载)；
 * - 地区分布**文字与条彻底分离**：第一行是标题 + 图例 tags（宽度由内容决定、
 *   可换行、不压条），第二行是整宽 4px 圆角堆叠条，段间 1px 背景色缝；
 *   图例色块与条共用 `--primary` 的不透明度色阶（0.85 → 0.18），色块只
 *   表达占比；健康状态由「10/13」、独立的 6px 状态点与 title 承担，避免
 *   「色块 = 状态」的误读；tags 与段双向悬停联动，完整分布与国家明细在
 *   悬停条 / 聚焦段时展开，同时把右上角地球转到该大洲加权中心并压暗其它大洲。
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
 * 高度方向：卡片只占内容高度（1440 实测约 222px），地球 240px 撑起页头行；
 * 卡片用 `p-4` + 16px 段间距（标题行 / KPI / 地区分布），不再 `h-full` 或
 * `justify-evenly` 去均分空白。四列数值区固定 48px，390 下速率回退两行时
 * 仍落在这一高度内，四张迷你图因此共享同一条基线。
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
  value,
  sub,
  chart,
  first = false,
}: {
  /** 断言 / 截图脚本按它定位单列。 */
  kpi: "latency" | "uptime" | "rate" | "traffic";
  label: string;
  /** 主数值（速率是单个容器，≥sm 一行、390 两行；流量副标也在这一行）。 */
  value: ReactNode;
  /** 辅助行（24h 可用率的低可用率脚注）；没有时不占位，但高度仍由固定容器保留。 */
  sub?: ReactNode;
  /** KPI 下方的迷你图；无数据时由 `HeroSparkline` 自己画空态。 */
  chart: ReactNode;
  /** 第一列不画左侧分隔线（竖线落在第 2–4 列的左缘）。 */
  first?: boolean;
}) {
  return (
    <div
      data-slot="hero-kpi-column"
      data-kpi={kpi}
      className={cn(
        "flex min-w-0 items-center gap-3 py-3 first:pt-0 last:pb-0 md:relative md:flex-col md:items-stretch md:gap-0 md:py-0",
        // ≥md 的四列分隔线：画在列左缘外 20px（正好是 40px 列距的中点），
        // 1px、`border/60`、高度 = 列高。用伪元素而不是 border / divide-x，
        // 列内容宽度不会被吃掉 1px（趋势图仍严格跟随列宽）。
        !first &&
          "md:before:pointer-events-none md:before:absolute md:before:inset-y-0 md:before:-left-5 md:before:w-px md:before:bg-border/60 md:before:content-[''] max-md:before:hidden",
      )}
    >
      <div className="min-w-0 flex-1 md:flex-none">
        <div
          data-slot="hero-kpi-label"
          className="truncate text-xs text-muted-foreground"
        >
          {label}
        </div>
        {/* 固定高度（48px）的数值区：四列无论主数值是 1 行还是 2 行、辅助行
            有没有，都占同样的高度，迷你图因此从同一条基线开始。速率在窄屏
            回退成两行 20px 时仍落在 48px 内；辅助行固定只有 1 行的位置，
            第二行内容由各列自己截断，不允许把容器撑高。 */}
        <div
          data-slot="hero-kpi-fixed"
          className="mt-1.5 flex h-12 min-w-0 flex-col items-start justify-start gap-1"
        >
          <div
            data-slot="hero-kpi-value-row"
            className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-0.5"
          >
            {value}
          </div>
          {sub === undefined ? null : (
            <div
              data-slot="hero-kpi-subrow"
              className="flex min-w-0 max-w-full items-baseline gap-x-1.5 overflow-hidden text-[11px] leading-none whitespace-nowrap text-muted-foreground"
            >
              {sub}
            </div>
          )}
        </div>
      </div>
      <div className="w-[42%] max-w-44 shrink-0 md:mt-auto md:w-full md:max-w-none md:pt-1">
        {chart}
      </div>
    </div>
  );
}

/**
 * 一个方向的当前速率：`↓ 12.3 MB/s`，自身不换行。
 *
 * 数值变化时用 `key` 重挂载一次 `value-settle`（150ms 透明度 0.55→1），
 * 只在这一格真的变了才播；20 秒轮询拿回同样的数字时 key 不变，不会闪。
 *
 * 上行整行用 `text-foreground/70` 轻微压暗 / 下行保持全亮，让两个方向的
 * 主次一眼可读；两个数字都是 `tabular-nums`，刷新时不会左右跳。
 */
function RateValue({
  icon: Icon,
  label,
  bps,
  direction,
  muted = false,
}: {
  icon: LucideIcon;
  /** 无障碍名称（下行 / 上行）；图标本身对读屏隐藏。 */
  label: string;
  bps: number | null;
  direction: "rx" | "tx";
  muted?: boolean;
}) {
  const parts = rateParts(bps);
  const valueClass = cn(
    "tnum inline-flex items-baseline gap-1 text-[20px] leading-none font-bold whitespace-nowrap",
    muted ? "text-foreground/70" : "text-foreground",
  );

  return (
    <span
      data-slot="hero-rate-row"
      data-rate-direction={direction}
      data-rate-muted={muted ? "true" : "false"}
      className="inline-flex min-w-0 max-w-full items-baseline gap-1 whitespace-nowrap"
    >
      <Icon
        className="size-3 shrink-0 self-center text-muted-foreground"
        aria-hidden="true"
      />
      <span className="sr-only">{label}</span>
      {parts === null ? (
        <span
          data-slot="hero-kpi-value"
          data-kpi="rate"
          data-rate-direction={direction}
          className={cn(
            "text-[20px] leading-none font-bold",
            muted ? "text-foreground/70" : "text-muted-foreground",
          )}
        >
          —
        </span>
      ) : (
        <span
          key={`${direction}-${parts.value} ${parts.unit}`}
          data-slot="hero-kpi-value"
          data-kpi="rate"
          data-rate-direction={direction}
          className={cn("value-settle", valueClass)}
        >
          {parts.value}
          <span
            data-slot="hero-kpi-unit"
            className="text-[11px] text-muted-foreground font-normal whitespace-nowrap"
          >
            {parts.unit}
          </span>
        </span>
      )}
    </span>
  );
}

/**
 * 当前总速率拆成上下行：`↓ 20.3 MB/s ↑ 6 MB/s`。
 *
 * ≥sm 一行水平排开（数值 20px、单位 11px、间距 6px），每个方向都 nowrap；
 * 390 下由 `max-sm` 媒体查询回退成上下两行，避免把卡片撑出横向滚动。
 * 上行略 muted，下行保持全亮。两个方向都没有读数时整组只画一个 `—` ——
 * 0 是「确实没有流量」，`—` 是「不知道」，两者不能混。
 */
function RateFlow({ rate }: { rate: OnlineRate | null }) {
  const { t } = useI18n();

  if (rate === null) {
    return (
      <span
        data-slot="hero-kpi-value"
        data-kpi="rate"
        className="text-[20px] leading-none font-bold text-muted-foreground"
      >
        —
      </span>
    );
  }

  return (
    <div
      data-slot="hero-rate-flow"
      className="flex min-w-0 max-sm:flex-col max-sm:gap-1 sm:flex-row sm:items-baseline sm:gap-x-1.5"
      title={formatRatePairText(rate.rx, rate.tx) ?? undefined}
    >
      <RateValue
        icon={ArrowDownIcon}
        label={t("publicStatus.server.trafficRx")}
        bps={rate.rx}
        direction="rx"
      />
      <RateValue
        icon={ArrowUpIcon}
        label={t("publicStatus.server.trafficTx")}
        bps={rate.tx}
        direction="tx"
        muted
      />
    </div>
  );
}

/**
 * 大洲段 / tooltip 迷你条 / 条下状态点的填充色。
 *
 * 只走 `*-fill` 面积 token：亮色 `--warning` 是接近锈色的文字色，铺成整条
 * 会发褐；文字（tooltip 数字、标签）仍用原 `--warning` 等语义色。
 *
 * 只给**圆点 / 迷你条**用：整条堆叠条走 `--primary` 色阶（见
 * `regionSegmentOpacity`），不让健康状态把条染红 / 黄。
 */
const REGION_FILL_CLASS: Record<RegionStatus, string> = {
  online: "bg-success-fill",
  partial: "bg-warning-fill",
  offline: "bg-destructive-fill",
};

/**
 * 主状态标签的色调：淡色底 + 同色文字 + 图标。全部正常 success、部分异常
 * warning、全部离线 destructive；空数据只在没有节点时出现，用中性 muted，
 * 不把「没数据」画成故障。
 *
 * 底色只到 10%，避免主状态把 KPI 数字与地区分布压下去。
 */
const VERDICT_TONE_CLASS: Record<StatusVerdict, string> = {
  empty: "border-border/60 bg-muted/40 text-muted-foreground",
  "all-online": "border-success/25 bg-success/10 text-success",
  "all-offline": "border-destructive/25 bg-destructive/10 text-destructive",
  partial: "border-warning/25 bg-warning/10 text-warning",
};

/** 主状态标签的图标：文字之外再给一个不依赖颜色的形状。 */
const VERDICT_ICON: Record<StatusVerdict, LucideIcon> = {
  empty: CircleHelpIcon,
  "all-online": CircleCheckIcon,
  "all-offline": CircleXIcon,
  partial: TriangleAlertIcon,
};

/**
 * 计数项的圆点用面积 token（`*-fill`），与地区堆叠条同一套填充色；数字 /
 * 标签仍走前景与 muted 文字，保证 12px 小字在亮暗两套主题下都够读。
 */
const HEADLINE_COUNT_FILL: Record<HeadlineCount["kind"], string> = {
  online: "bg-success-fill",
  abnormal: "bg-warning-fill",
  offline: "bg-destructive-fill",
};

/** 把 `{count} 在线` 这类模板拆成「数字之前 / 之后」，让数字单独 semibold。 */
const COUNT_TEXT_MARKER = "\u0000";

/**
 * 国旗（emoji）。没有合法国家代码时画中性地球，不猜。
 *
 * 只作为装饰：大洲 / 国家名就在同一行，读屏不需要再读一次国旗。
 */
function RegionFlag({
  code,
  className,
}: {
  code: string | null;
  className?: string;
}) {
  const flag = countryCodeToFlag(code);
  return (
    <span
      data-region-flag
      data-region-flag-country={code ?? "none"}
      aria-hidden="true"
      className={cn(
        "flex w-4 shrink-0 items-center justify-center text-[13px] leading-none select-none",
        className,
      )}
    >
      {flag ?? <GlobeIcon className="size-3 text-muted-foreground" />}
    </span>
  );
}

/**
 * tooltip 的迷你占比条：3px 高、圆角胶囊，轨道用 muted，填充按状态填充色，
 * 宽度 = 在线比例。
 *
 * `ratio` 是 0..1 的在线比例，不是节点占比；离线占多数时条更短。
 */
function RegionMiniBar({
  ratio,
  status,
}: {
  ratio: number;
  status: RegionStatus;
}) {
  const percent = Math.max(0, Math.min(1, ratio)) * 100;
  return (
    <span
      data-region-mini-bar
      data-region-mini-ratio={ratio.toFixed(4)}
      aria-hidden="true"
      className="relative block h-[3px] w-full shrink-0 overflow-hidden rounded-full bg-muted"
    >
      <span
        data-region-mini-fill
        data-region-status={status}
        style={{ width: `${percent}%` }}
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          REGION_FILL_CLASS[status],
        )}
      />
    </span>
  );
}

/**
 * tooltip 行：名称左、数字右、迷你条压在数字下方。
 *
 * 国旗跨两行居中；三列固定（国旗 / 名称 / 数字+条），每行高度一致，
 * 数字用 `tabular-nums` 对齐。
 */
function RegionOverviewRows({ overview }: { overview: ContinentOverview }) {
  const { t } = useI18n();
  return (
    <div
      data-region-overview
      data-region-overview-continent-count={overview.rows.length}
      className="flex w-full min-w-0 flex-col"
    >
      {overview.rows.map((group) => {
        const name = t(continentNameKey(group.continent));
        return (
          <div
            key={group.continent}
            data-region-overview-row
            data-region-continent={group.continent}
            data-region-online={group.online}
            data-region-total={group.total}
            data-region-country={continentFlagCountry(group) ?? "none"}
            className="grid min-h-[1.4375rem] grid-cols-[1rem_minmax(0,1fr)_2.25rem] items-center gap-x-2 gap-y-0.5 py-0.5"
          >
            <RegionFlag
              code={continentFlagCountry(group)}
              className="row-span-2 self-center"
            />
            <span data-region-row-name className="min-w-0 truncate">
              {name}
              <span
                data-region-row-status
                data-region-row-status-value={group.status}
                className="ml-1 text-muted-foreground"
              >
                {t(regionStatusKey(group.status))}
              </span>
            </span>
            <span
              data-region-row-count
              className="tnum tabular-nums justify-self-end text-muted-foreground"
            >
              {group.online}/{group.total}
            </span>
            <span
              data-region-row-bar
              className="col-start-3 row-start-2 block min-w-0"
            >
              <RegionMiniBar
                ratio={continentOnlineRatio(group)}
                status={group.status}
              />
            </span>
          </div>
        );
      })}
      {overview.overflow > 0 ? (
        <div
          data-region-overview-more
          data-region-overview-overflow={overview.overflow}
          className="tnum tabular-nums pt-0.5 text-muted-foreground"
        >
          {t("publicStatus.hero.regionDetailMore", {
            count: overview.overflow,
          })}
        </div>
      ) : null}
    </div>
  );
}

/** tooltip 的另一种：只列当前大洲的国家明细（最多 8 行 +N）。 */
function RegionCountryRows({ group }: { group: ContinentGroup }) {
  const { t, locale } = useI18n();
  const details = regionCountryDetails(group);
  return (
    <div
      data-region-detail
      data-region-detail-continent={group.continent}
      data-region-detail-country-count={group.countries.length}
      className="flex w-full min-w-0 flex-col"
    >
      {details.rows.map((country) => {
        const countryName =
          country.country === null
            ? t("publicStatus.hero.regionUngrouped")
            : (countryDisplayName(country.country, locale) ?? country.country);
        return (
          <div
            key={country.country ?? "ungrouped"}
            data-region-detail-row
            data-region-detail-country={country.country ?? "ungrouped"}
            data-region-detail-online={country.online}
            data-region-detail-total={country.total}
            className="grid min-h-[1.4375rem] grid-cols-[1rem_minmax(0,1fr)_2.25rem] items-center gap-x-2 gap-y-0.5 py-0.5"
          >
            <RegionFlag code={country.country} className="row-span-2 self-center" />
            <span data-region-row-name className="min-w-0 truncate">
              {countryName}
              <span
                data-region-row-status
                data-region-row-status-value={regionStatus(
                  country.online,
                  country.offline,
                )}
                className="ml-1 text-muted-foreground"
              >
                {t(regionStatusKey(regionStatus(country.online, country.offline)))}
              </span>
            </span>
            <span
              data-region-row-count
              className="tnum tabular-nums justify-self-end text-muted-foreground"
            >
              {country.online}/{country.total}
            </span>
            <span
              data-region-row-bar
              className="col-start-3 row-start-2 block min-w-0"
            >
              <RegionMiniBar
                ratio={countryOnlineRatio(country)}
                status={regionStatus(country.online, country.offline)}
              />
            </span>
          </div>
        );
      })}
      {details.overflow > 0 ? (
        <div
          data-region-detail-more
          data-region-detail-overflow={details.overflow}
          className="tnum tabular-nums pt-0.5 text-muted-foreground"
        >
          {t("publicStatus.hero.regionDetailMore", {
            count: details.overflow,
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 卡片脚注下方的「地区分布」：标题 + 图例 tags，下面一条整宽 4px 堆叠条。
 *
 * 版式是硬要求：**文字与条彻底分离**。
 * - 第一行：`地区分布` 标题 + 每个大洲一枚图例 tag（■ 亚洲 10/13 ●）；
 *   ■ 是复用条色阶的 8px 色块，只表达占比；● 是独立的 6px 健康状态点，
 *   与色块分开，避免「色块 = 状态」的误读；tag 尺寸由内容决定，不再按段宽
 *   对齐，也不会压到条上；空间不够就换行（390 下必然换行），整行永远不横向溢出；
 * - 第二行：4px 高、整宽、圆角的堆叠条；段宽 = 节点数占比；没有节点的大洲
 *   不进聚合、不占宽度；段间 1px 缝由「透明右边框 + 父级背景色」实现，
 *   元素宽度仍严格等于占比；
 * - 段的底色只走品牌色阶（`--primary` 的 0.85 / 0.65 / 0.5 / 0.38 / 0.26 /
 *   0.18），按节点数降序分配；健康状态不参与条的颜色，只留在图例文本
 *   （`10/13`）、独立状态点与 tooltip 的状态文字 / 迷你条里；
 * - 悬停 / 聚焦联动是双向的：悬停 tag 高亮对应段，悬停段高亮对应 tag，
 *   同时把右上角地球转到该大洲加权中心并压暗其它段；
 * - tag 悬停既高亮对应段，也展开该国明细；条 / 间隙悬停显示大洲总览；
 *   键盘聚焦段同样能打开。标题本身不触发任何高亮。
 */
function RegionDistribution({
  groups,
  segments,
  activeContinent,
  focusedContinent,
  onEnter,
  onLeave,
  onFocus,
  onBlur,
}: {
  groups: ContinentGroup[];
  segments: RegionSegment[];
  activeContinent: ContinentCode | null;
  /** 键盘焦点所在的大洲；与鼠标悬停分开，用来决定 tooltip 是否展开。 */
  focusedContinent: ContinentCode | null;
  onEnter: (continent: ContinentCode) => void;
  onLeave: (continent: ContinentCode) => void;
  onFocus: (continent: ContinentCode) => void;
  onBlur: (continent: ContinentCode) => void;
}) {
  const { t } = useI18n();
  const [hoveringRegion, setHoveringRegion] = useState(false);
  const overview = useMemo(() => continentOverview(groups), [groups]);
  const activeGroup =
    activeContinent === null
      ? null
      : (groups.find((group) => group.continent === activeContinent) ?? null);
  // 指针进入整块地区分布（标题 / tags / 条 / 间隙）就展开明细：tags 悬停时
  // activeGroup 把内容切成该国明细，条与间隙则显示大洲总览；键盘聚焦段同样展开。
  const open =
    hoveringRegion || focusedContinent !== null || activeGroup !== null;

  if (segments.length === 0) return null;

  const label = t("publicStatus.hero.regionDistribution");

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip open={open}>
        <TooltipTrigger asChild>
          <div
            data-slot="hero-region-distribution"
            className="flex min-w-0 flex-col gap-1.5 pt-1"
            onPointerEnter={() => setHoveringRegion(true)}
            onPointerLeave={() => setHoveringRegion(false)}
          >
            {/* 第一行：标题 + 图例 tags。tags 宽度由内容决定，wrap 而不是按段宽。 */}
            <div
              data-region-header
              className="flex min-w-0 items-start gap-x-3"
            >
              <span
                data-region-title
                className="shrink-0 text-xs text-muted-foreground"
              >
                {label}
              </span>
              <div
                data-region-labels
                data-region-tags
                className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-none"
              >
                {segments.map((segment, index) => {
                  const { group, share } = segment;
                  const active = activeContinent === group.continent;
                  const name = t(continentNameKey(group.continent));
                  const statusText = t(regionStatusKey(group.status));
                  // 图例色块与条共用同一档品牌色阶：色块只回答「占多少」，
                  // 不携带健康状态；健康由 10/13、6px 状态点和 title 说明。
                  const rampOpacity = regionSegmentOpacity(index);
                  return (
                    <span
                      key={group.continent}
                      data-region-label
                      data-region-continent={group.continent}
                      data-region-status={group.status}
                      data-region-online={group.online}
                      data-region-total={group.total}
                      data-region-share={share.toFixed(6)}
                      data-region-label-active={active ? "true" : "false"}
                      data-region-label-ramp-opacity={rampOpacity}
                      title={`${name} ${group.online}/${group.total} · ${statusText}`}
                      aria-label={t("publicStatus.hero.regionLabelAria", {
                        name,
                        online: group.online,
                        total: group.total,
                        status: statusText,
                      })}
                      onPointerEnter={() => onEnter(group.continent)}
                      onPointerLeave={() => onLeave(group.continent)}
                      className={cn(
                        "inline-flex max-w-full items-center gap-1 whitespace-nowrap transition-[color,font-weight] duration-150",
                        active
                          ? "font-semibold text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        data-region-label-swatch
                        data-region-fill="primary"
                        style={{
                          backgroundColor: `color-mix(in oklab, var(--primary) ${rampOpacity * 100}%, transparent)`,
                        }}
                        className="size-2 shrink-0 rounded-[2px]"
                      />
                      <span data-region-label-text className="truncate">
                        {name}
                      </span>
                      <span
                        data-region-label-count
                        className="tnum shrink-0 tabular-nums opacity-80"
                      >
                        {group.online}/{group.total}
                      </span>
                      <span
                        aria-hidden="true"
                        data-region-label-status
                        data-region-status-value={group.status}
                        title={statusText}
                        className={cn(
                          "ml-0.5 size-1.5 shrink-0 rounded-full",
                          REGION_FILL_CLASS[group.status],
                        )}
                      />
                    </span>
                  );
                })}
              </div>
            </div>
            {/* 第二行：整宽堆叠条。父级铺背景色，段的 1px 透明右边框就是「缝」。 */}
            <div data-region-bar-wrap className="min-w-0">
              <div
                role="list"
                aria-label={label}
                data-region-bar
                className="flex w-full items-stretch overflow-hidden rounded-full bg-background"
                style={{ height: REGION_SEGMENT_HEIGHT }}
              >
                {segments.map((segment, index) => {
                  const { group, share } = segment;
                  const name = t(continentNameKey(group.continent));
                  const active = activeContinent === group.continent;
                  // 有悬停 / 焦点时只有当前段保持不透明，其余压暗。
                  const dimmed = activeContinent !== null && !active;
                  // 条只表达占比：按节点数降序取品牌色阶，健康状态不进条色。
                  const rampOpacity = regionSegmentOpacity(index);
                  const statusText = t(regionStatusKey(group.status));
                  return (
                    <span
                      key={group.continent}
                      role="listitem"
                      tabIndex={0}
                      data-region-segment
                      data-region-continent={group.continent}
                      data-region-status={group.status}
                      data-region-total={group.total}
                      data-region-online={group.online}
                      data-region-share={share.toFixed(6)}
                      data-region-active={active ? "true" : "false"}
                      data-region-dimmed={dimmed ? "true" : "false"}
                      data-region-fill="primary"
                      data-region-ramp-opacity={rampOpacity}
                      title={`${name} ${group.online}/${group.total} · ${statusText}`}
                      aria-label={t("publicStatus.hero.regionLabelAria", {
                        name,
                        online: group.online,
                        total: group.total,
                        status: statusText,
                      })}
                      onPointerEnter={() => onEnter(group.continent)}
                      onPointerLeave={() => onLeave(group.continent)}
                      onFocus={() => onFocus(group.continent)}
                      onBlur={() => onBlur(group.continent)}
                      style={{
                        width: `${share * 100}%`,
                        opacity: dimmed ? REGION_DIMMED_OPACITY : 1,
                        borderRightWidth:
                          index < segments.length - 1
                            ? REGION_SEGMENT_GAP
                            : 0,
                        backgroundColor: `color-mix(in oklab, var(--primary) ${rampOpacity * 100}%, transparent)`,
                      }}
                      className={cn(
                        "h-full shrink-0 border-transparent bg-clip-padding transition-[opacity,filter] duration-150 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                        active && "brightness-125",
                      )}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          sideOffset={6}
          className="w-64 max-w-[calc(100vw-1rem)] items-stretch border border-border bg-popover px-2.5 py-2 text-[11px] leading-tight text-popover-foreground shadow-sm [&_svg]:bg-popover [&_svg]:fill-popover"
        >
          <div
            data-region-tooltip-mode={
              activeGroup === null ? "overview" : "country"
            }
            className="w-full min-w-0"
          >
            {activeGroup === null ? (
              <RegionOverviewRows overview={overview} />
            ) : (
              <RegionCountryRows group={activeGroup} />
            )}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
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
  // 悬停优先于键盘焦点：鼠标移到另一段时立刻切换，移开后回到焦点那段。
  const activeContinent = hoveredContinent ?? focusedContinent;
  const regionGroups = useMemo(() => continentGroups(servers), [servers]);
  const segments = useMemo(
    () => regionSegments(regionGroups),
    [regionGroups],
  );
  const globeFocus = useMemo<GlobeFocus | null>(() => {
    if (activeContinent === null) return null;
    const group = regionGroups.find(
      (item) => item.continent === activeContinent,
    );
    if (!group) return null;
    const target = continentFocusTarget(group);
    return target
      ? { continent: activeContinent, lon: target.lon, lat: target.lat }
      : null;
  }, [activeContinent, regionGroups]);

  const headline = statusHeadline(servers);
  const verdict = statusVerdict(headline);
  const verdictText = statusHeadlineKey(headline);
  const counts = statusHeadlineCounts(headline);
  const lowAvailabilityText = statusLowAvailabilityKey(headline);
  // 主状态用「淡色底 + 图标 + 文字」表达结论，不再有呼吸点：状态点容易和
  // 「有生命」混淆，图标本身已经把 warning / success / destructive 说清楚。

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

  const VerdictIcon = VERDICT_ICON[verdict];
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
        className="hero-card relative z-10 min-w-0 gap-4 self-start rounded-xl bg-transparent p-4 ring-0 shadow-none [--card-spacing:--spacing(4)] sm:col-span-2 lg:col-span-2 lg:-mr-14 lg:pr-12 xl:col-span-3"
      >
        {/* 主状态行：左侧是主状态标签 + 台数比例组，右侧是最忙节点 badge。
            主状态只回答「全部正常 / 部分节点异常 / 全部离线」；在线 / 降级 /
            离线是同一组里的三个台数 + 一条分段比例条，8 : 2 : 5 的比例一眼
            可读，不再把台数塞进同一枚胶囊。低可用率不进这一行，它只作为
            「24h 可用率」数字下的脚注（见下方 Stat 的 sub）。1440 下 badge
            与左侧组同一行右对齐；390 下左侧组内部换行、badge 落到下一行
            居中。整行是可换行 flex，不会把卡片撑宽。 */}
        <div
          data-slot="hero-headline-row"
          className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-x-4 gap-y-1.5"
        >
          <div
            data-slot="hero-headline"
            className="flex min-w-0 max-w-full flex-wrap items-center gap-x-4 gap-y-1.5"
            data-hero-headline-kind={headline.kind}
            data-hero-headline-verdict={verdict}
            data-hero-online={headline.online}
            data-hero-abnormal={headline.abnormal}
            data-hero-offline={headline.offline}
            data-hero-total={headline.total}
            data-hero-low-availability={headline.lowAvailability}
          >
            <span
              data-slot="hero-status-label"
              data-hero-headline-verdict
              data-hero-verdict={verdict}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[13px] leading-none font-semibold",
                VERDICT_TONE_CLASS[verdict],
              )}
            >
              <VerdictIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span
                data-hero-headline-verdict-text
                className="font-semibold whitespace-nowrap"
              >
                {t(verdictText.key, verdictText.values)}
              </span>
            </span>

            {counts.length === 0 ? null : (
              <span
                data-slot="hero-status-breakdown"
                className="inline-flex min-w-0 flex-col gap-1.5"
              >
                <span
                  data-slot="hero-headline-counts"
                  className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
                >
                  {counts.map((item) => {
                    // 模板只用来定位数字；拆开后数字 semibold、前后标签 muted。
                    const [rawPrefix, rawSuffix = ""] = t(item.key, {
                      count: COUNT_TEXT_MARKER,
                    }).split(COUNT_TEXT_MARKER);
                    const prefix = rawPrefix.trim();
                    const suffix = rawSuffix.trim();
                    return (
                      <span
                        key={item.kind}
                        data-hero-count={item.kind}
                        data-hero-count-value={item.value}
                        data-hero-count-share={item.share.toFixed(6)}
                        className="inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <span
                          aria-hidden="true"
                          data-hero-count-dot={item.kind}
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            HEADLINE_COUNT_FILL[item.kind],
                          )}
                        />
                        {prefix.length === 0 ? null : (
                          <span className="text-[11px] text-muted-foreground">
                            {prefix}
                          </span>
                        )}
                        <span
                          data-hero-count-number
                          className="tnum text-[12px] leading-none font-semibold text-foreground"
                        >
                          {item.value}
                        </span>
                        {suffix.length === 0 ? null : (
                          <span
                            data-hero-count-label
                            className="text-[11px] text-muted-foreground"
                          >
                            {suffix}
                          </span>
                        )}
                      </span>
                    );
                  })}
                </span>
                {/* 分段比例条：三段与上面的三个数字同序、同色（success-fill /
                    warning-fill / destructive-fill），宽度按台数占比。0 台
                    的段不占宽；三个数字仍常驻，所以条与数字能互相对照。 */}
                <span
                  data-slot="hero-status-bar"
                  role="img"
                  aria-label={t("publicStatus.hero.statusBreakdownAria", {
                    online: headline.online,
                    abnormal: headline.abnormal,
                    offline: headline.offline,
                  })}
                  className="flex h-1.5 w-full min-w-24 items-stretch gap-px overflow-hidden rounded-full bg-muted"
                >
                  {counts
                    .filter((item) => item.value > 0)
                    .map((item) => (
                      <span
                        key={item.kind}
                        data-hero-status-segment={item.kind}
                        data-hero-status-value={item.value}
                        data-hero-status-share={item.share.toFixed(6)}
                        aria-hidden="true"
                        title={t(item.key, { count: item.value })}
                        style={{ flexGrow: item.value, flexBasis: 0 }}
                        className={cn(
                          "h-full shrink-0",
                          HEADLINE_COUNT_FILL[item.kind],
                        )}
                      />
                    ))}
                </span>
              </span>
            )}
          </div>

          {/* 最高负载 badge：与主状态组同一行右对齐（`justify-between`）；
              390 下换到下一行并居中，不再单独占一整行把地区分布顶下去。
              负载用 warning 文字色，背景 muted/40、6px 圆角、11px，
              不抢 KPI 的注意力。 */}
          {busiest ? (
            <span
              data-slot="hero-busiest-badge"
              data-hero-busiest-name={busiest.name}
              data-hero-busiest-load={busiestLoad ?? undefined}
              className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-[6px] bg-muted/40 px-2 py-1 text-[11px] leading-none text-muted-foreground max-sm:mx-auto"
            >
              <CpuIcon
                data-slot="hero-busiest-icon"
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="shrink-0">{t("publicStatus.hero.busiestLoad")}</span>
              <span
                data-slot="hero-busiest-name"
                className="min-w-0 truncate text-foreground"
                title={busiest.name}
              >
                {busiest.name}
              </span>
              {busiestLoad === null ? null : (
                <span
                  data-slot="hero-busiest-load"
                  className="tnum shrink-0 tabular-nums text-warning"
                >
                  ({busiestLoad})
                </span>
              )}
            </span>
          ) : (
            <span
              data-slot="hero-busiest-hint"
              className="min-w-0 truncate text-xs text-muted-foreground max-sm:mx-auto"
            >
              {t("publicStatus.summary.busiestHint")}
            </span>
          )}
        </div>

        {/* 四个大数字：<md 堆叠成四行（标题 + 数字 + 迷你图），md 起四列等分。
            卡片内容宽度铺满（xl 1440 下约 970px），列距 40px，每组约 212px；
            四张迷你图随列宽变长并落在同一条基线上。≥md 的列间用 1px
            `border/60` 伪元素竖线分隔（落在 40px 列距中点；390 堆叠时没有
            竖线）；竖线只属于这四列本身，不会延伸到上面的标题行和下面的
            地区分布。 */}
        <div
          data-slot="hero-kpi-section"
          className="min-w-0"
        >
          <div
            data-slot="hero-kpi-grid"
            className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-[repeat(3,minmax(0,1fr))_minmax(0,1.18fr)] md:gap-x-10 md:divide-y-0 md:px-7"
          >
            <Stat
              kpi="latency"
              first
              label={t("publicStatus.hero.averageLatency")}
              chart={
                <HeroSparkline
                  kind="latency"
                  data={latencyChart}
                  showEmptyHint={emptyHintKpi === "latency"}
                />
              }
              value={
                averageLatencyMs === null ? (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="latency"
                    className="text-[19px] leading-none font-bold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                  >
                    —
                  </span>
                ) : (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="latency"
                    className="tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-bold sm:text-[26px] lg:text-[24px]"
                  >
                    {averageLatencyMs}
                    <span
                      data-slot="hero-kpi-unit"
                      className="text-[11px] text-muted-foreground font-normal whitespace-nowrap"
                    >
                      ms
                    </span>
                  </span>
                )
              }
            />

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
              value={
                averagePercentText === null ? (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="uptime"
                    className="text-[19px] leading-none font-bold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                  >
                    —
                  </span>
                ) : (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="uptime"
                    className={cn(
                      "tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-bold sm:text-[26px] lg:text-[24px]",
                      AVAILABILITY_TEXT_CLASS[averageTone],
                    )}
                  >
                    {averagePercentText}
                    <span
                      data-slot="hero-kpi-unit"
                      className="text-[11px] text-muted-foreground font-normal whitespace-nowrap"
                    >
                      %
                    </span>
                    {lowAvailabilityText === null ? null : (
                      <span
                        data-slot="hero-kpi-low-availability"
                        data-hero-low-availability={headline.lowAvailability}
                        className="ml-2 inline-flex min-w-0 items-center gap-1 truncate text-[11px] font-normal text-muted-foreground"
                      >
                        <span
                          aria-hidden="true"
                          className="size-1 shrink-0 rounded-full bg-warning-fill"
                        />
                        <span className="truncate">
                          {t(lowAvailabilityText.key, lowAvailabilityText.values)}
                        </span>
                      </span>
                    )}
                  </span>
                )
              }
            />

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
              value={<RateFlow rate={rate} />}
            />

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
              value={
                todayParts === null ? (
                  <span
                    data-slot="hero-kpi-value"
                    data-kpi="traffic"
                    className="text-[19px] leading-none font-bold text-muted-foreground sm:text-[26px] lg:text-[24px]"
                  >
                    —
                  </span>
                ) : (
                  <>
                    <span
                      data-slot="hero-kpi-value"
                      data-kpi="traffic"
                      data-traffic-today={todayTraffic ?? undefined}
                      className="tnum inline-flex items-baseline gap-1 text-[19px] leading-none font-bold whitespace-nowrap sm:text-[26px] lg:text-[24px]"
                    >
                      {todayParts.value}
                      <span
                        data-slot="hero-kpi-unit"
                        className="text-[11px] text-muted-foreground font-normal whitespace-nowrap"
                      >
                        {todayParts.unit}
                      </span>
                    </span>
                    {totalTraffic === null ? null : (
                      <span
                        data-slot="hero-kpi-inline-sub"
                        className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] leading-none text-muted-foreground md:flex-1"
                      >
                        <span
                          data-slot="hero-kpi-subvalue"
                          data-kpi="traffic"
                          data-traffic-total={totalTraffic}
                          className="tnum whitespace-nowrap"
                        >
                          {t("publicStatus.hero.trafficTotal")}{" "}
                          <span className="text-foreground/75">
                            {formatByteValue(totalTraffic)}
                          </span>
                        </span>
                        {trafficDelta === null || trafficDeltaText === null ? null : (
                          <>
                            <span
                              aria-hidden="true"
                              className="shrink-0 opacity-60"
                            >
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
                              className="tnum whitespace-nowrap"
                            >
                              {trafficDeltaText}
                            </span>
                          </>
                        )}
                      </span>
                    )}
                  </>
                )
              }
            />
          </div>
        </div>

        {/* 脚注下方直接是地区分布：一条大洲堆叠条，只读；
            国家明细在悬停 / 聚焦浮层里，同时驱动右上角地球的朝向。
            「最高负载」已经上移到标题行，这里不再占一行。 */}
        <RegionDistribution
          groups={regionGroups}
          segments={segments}
          activeContinent={activeContinent}
          focusedContinent={focusedContinent}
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
          页面背景上。外层占满最后一列，内层地球定尺 240×240 并水平居中
          （390 下 200px），页头行高由地球决定；<lg 落到卡片下方。 */}
      <div
        data-slot="hero-globe-stage"
        className="relative z-0 mx-auto w-full min-w-0 self-center sm:col-span-1"
      >
        <div
          data-slot="hero-globe-frame"
          className="relative mx-auto aspect-square w-[200px] max-w-full sm:w-[240px]"
        >
          <NodeGlobe
            servers={servers}
            focus={globeFocus}
            className="aspect-square w-full"
          />
          {/* 图例收成球右下角的 24px 圆形 `?`：悬停 / 键盘聚焦才展开 tooltip。
              距球框右 / 下各 8px，圆形按钮外缘到球面点阵仍有约 10px 空隙
              （240px 地球），不压点阵；390 同样 24px，不越出地球方框。 */}
          <TooltipProvider delayDuration={150}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("publicStatus.hero.globeHintAria")}
                  data-slot="hero-globe-hint"
                  data-globe-hint-placement="bottom-right"
                  className="absolute right-2 bottom-2 size-6 rounded-full text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 focus-visible:text-foreground dark:hover:bg-muted/60 dark:focus-visible:bg-muted/60 max-sm:min-h-6 max-sm:min-w-6"
                >
                  <CircleHelpIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="end"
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
                      className="size-1.5 rounded-full bg-success-fill"
                    />
                    {t("publicStatus.hero.globeStatusOnline")}
                  </span>
                  <span
                    data-globe-legend="partial"
                    className="inline-flex items-center gap-1.5 text-warning"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-warning-fill"
                    />
                    {t("publicStatus.hero.globeStatusPartial")}
                  </span>
                  <span
                    data-globe-legend="offline"
                    className="inline-flex items-center gap-1.5 text-destructive"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-destructive-fill"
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
