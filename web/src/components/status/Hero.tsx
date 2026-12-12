import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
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
import { countRender } from "@/lib/renderProbe";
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
  GLOBE_STAGE_RATIO,
  PUBLIC_STATUS_GRID,
  statusHeadline,
  statusHeadlineCounts,
  statusHeadlineKey,
  statusLowAvailabilityKey,
  statusVerdict,
  type HeadlineCount,
  type StatusVerdict,
} from "@/lib/publicStatus";
import {
  publicRatesStatusKey,
  type PublicRateStatus,
  type PublicRateTotals,
} from "@/lib/publicRates";
import {
  usePublicRateTotals,
  usePublicRatesStatus,
} from "@/components/status/PublicRates";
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
 * 直接落在页面背景上；≥lg 时地球取卡片高度的 **85%**（上下各留 16–24px），
 * 在最后一列垂直居中；球框绝对定位、不参与栅格行高，所以卡片高度由左侧
 * 内容决定，球不再把卡片撑高。<lg 时地球落到 KPI 卡片下方，390 下仍为 200px，
 * 成为同一栅格里的独立单元格。
 *
 * - 主状态标签只用一句话：部分节点异常 / 全部正常 / 全部离线，淡色底 +
 *   图标 + 13px semibold 文字，warning / success / destructive 按结论取色；
 * - 在线 / 降级 / 离线是同一组里的三个台数（点 + 数字 + 标签）；台数按
 *   `servers` 现算，与筛选 Tab 同口径：在线 = `online && xray_running !==
 *   false`、异常 = `online && xray_running === false`、离线 = `!online`；
 * - **同一容器同一 padding**：状态行、KPI 网格、地区分布都直接落在卡片
 *   `p-4` 的内容盒里，不再给 KPI 网格单独加 `px-7`；四列左缘与状态胶囊 /
 *   地区标签左边对齐，地区条的右端和最右列迷你图右端对齐；
 * - 状态行三组元素（状态胶囊 / 三个计数 / 最高负载 badge）共用一条垂直中线
 *   （外层 `items-center`），三组中心 y 差 ≤1px；
 * - 「N 台可用率偏低」不再有独立红色胶囊，只作为「24h 可用率」数字**右侧**
 *   同一行的小字副标；主状态因此不会被可用率细节改写成「部分异常」；
 * - 当前总速率由在线机器的上下行速率现算，≥sm 一行水平排开
 *   （`↓ 20.3 MB/s ↑ 6 MB/s`，数字 20px、单位 11px），390 回退两行；
 *   箭头颜色与两条线一致（下行 primary、上行 muted），不加图例；
 * - 第四块是流量：大数字是今日流量，**下方副标行**是小字 muted 的「累计
 *   151 GB · ↓ 较本月日均 N%」；delta 前带 ↓ / ↑ 小箭头；
 * - 四列统一「数字一行、副标一行」：副标行固定 16px（md 起），没有副标的
 *   延迟 / 速率留空占位，四张图因此顶部对齐；数值与图之间只隔这一行，
 *   比旧版 48px 数值区 + 4px 内距收紧 12px，数字下面不再空一行；
 * - 「最高负载」badge 与主状态组同一行右对齐（390 换行到下一行并居中）：
 *   CpuIcon + 文案 + 节点名 + (负载)；
 * - 地区分布**文字与条彻底分离**：第一行是标题 + 图例 tags（宽度由内容决定、
 *   可换行、不压条）与行末 `?` 说明入口，第二行是整宽 4px 圆角堆叠条，
 *   段间 2px 背景色缝；图例每项只画中性色块 + `亚洲 10/13`，色块与条共用
 *   `--primary` 不透明度色阶（0.85 → 0.18）；只有该洲有离线 / 降级时追加
 *   `3 离线` / `2 降级` 小字，不再画孤立状态点；tags 与段双向悬停联动，
 *   完整分布与国家明细在悬停条 / 聚焦段时展开，同时把右上角地球转到该大洲
 *   加权中心并压暗其它大洲。
 *
 * 卡片与点阵完全沿用 `ServerCard`，这里只负责页面顶部；地球本身见
 * `NodeGlobe`（状态着色、悬停 tooltip、自转与 reduced-motion 都在那里）。
 *
 * 四个大数字下方各有一张 20（390）/ 42px（桌面）高的迷你图：延迟 / 速率 /
 * 流量来自后端
 * `series`（流量由速率积分），可用率由每台机器的 `buckets_24h` 现算。
 * 迷你图无坐标轴 / 网格 / 图例，纵轴按数据 min–max 缩放（可用率固定 0–100%），
 * 没有数据时画底部虚线基线而不是 0 的平线；四列共用一条「数据收集中」提示，
 * 只由第一张空图在右下角写一次（详见 `HeroSparkline`）。
 *
 * 高度方向：≥lg 时球框绝对定位、垂直居中，卡片高度完全由左侧内容决定
 * （状态行 / KPI / 地区分布），不再随地球拉伸；<lg 卡片仍是自然高度，地球
 * 落到下一行。卡片内部是纵向 flex，地区分布用 `mt-auto` 贴到底部；数值与
 * 迷你图之间保留 20px（16px 基线 + 4px 呼吸），缩图后可能出现的空白落在
 * 数字与图之间，而不是图与地区行之间。卡片 `p-4` + 16px 段间距，四列
 * 数值行固定 24px（md 起），四张迷你图共享同一条基线。
 */

/**
 * 四个大数字共用一个骨架，保证标签、数值、副标与迷你图在同一基线上。
 *
 * 宽屏是竖排（标签 → 数字 + 副标 → 图）；<md 时四块堆叠成四行，图移到数字
 * 右侧、只占 42% 宽度，一行就能读完「标题 + 数字 + 趋势」，也不横滚。
 *
 * 版式契约（需求「列内信息位置」，按所有者更正）：
 * - **副标在主数值右侧同一行**（不是数字下方的第二行）：同一 flex 行、
 *   `items-baseline`，11px muted，`min-w-0 truncate`，`title` 给完整文本；
 *   没有副标的列不留占位行。
 * - 四个数值行都是 24px 高（md 起），四张迷你图因此共享同一条基线。
 * - 数值与图之间 20px：16px 基线 + 4px 呼吸空间；图缩回 42px 后卡片变矮，
 *   这 4px 正好让「球 = 卡片 85% / 上下留白 ≥16px」两条约束同时成立，
 *   空白落在数字与图之间，而不是图与地区行之间。
 *   图本身 20px（390）/ 42px（md 起），绘图区上下各留 6px。
 */
function Stat({
  kpi,
  label,
  value,
  chart,
  first = false,
}: {
  /** 断言 / 截图脚本按它定位单列。 */
  kpi: "latency" | "uptime" | "rate" | "traffic";
  label: ReactNode;
  /** 主数值 + 右侧同行副标（速率是单个容器，≥sm 一行、390 两行）。 */
  value: ReactNode;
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
        {/* 数值区：主数值与右侧副标同一 flex 行、同一基线；数值行固定 24px
            （md 起），四列迷你图从同一条基线开始。没有副标的列不占第二行。 */}
        <div
          data-slot="hero-kpi-fixed"
          className="mt-1.5 flex min-w-0 flex-col"
        >
          <div
            data-slot="hero-kpi-value-row"
            className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-1.5 gap-y-0.5 md:h-6 md:flex-nowrap"
          >
            {value}
          </div>
        </div>
      </div>
      <div className="w-[42%] max-w-44 shrink-0 md:mt-5 md:w-full md:max-w-none">
        {chart}
      </div>
    </div>
  );
}

/**
 * 一个方向的当前速率：`↓ 12.3 MB/s`，自身不换行。
 *
 * `value-settle` 只在组件**首次挂载**时播一次 150ms 淡入，数值更新时
 * React 只改文本、不重挂载节点，动画不会重播。之前这里用
 * `key={value}` 强制每次变化重挂载，实时速率每秒变一次就会每秒闪一下；
 * 现在首次入场保留，后续数字直接替换（tabular-nums 保证不左右跳）。
 *
 * 上行整行用 `text-foreground/70` 轻微压暗 / 下行保持全亮，让两个方向的
 * 主次一眼可读。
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
    // `min-w-0` + `truncate`：即使上游漏过了异常值（如 1e308），
    // 数值也只能在自己的列里截断，不能撑破 Hero 或压到右侧迷你图。
    "tnum inline-flex items-baseline gap-1 text-[20px] leading-none font-bold whitespace-nowrap min-w-0 max-w-full truncate",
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
        data-slot="hero-rate-arrow"
        data-rate-direction={direction}
        className={
          direction === "rx"
            ? "size-3 shrink-0 self-center text-primary"
            : "size-3 shrink-0 self-center text-muted-foreground"
        }
        aria-hidden="true"
      />
      <span className="sr-only">{label}</span>
      {parts === null ? (
        <span
          data-slot="hero-kpi-value"
          data-kpi="rate"
          data-rate-direction={direction}
          className={cn(
            "min-w-0 max-w-full truncate text-[20px] leading-none font-bold",
            muted ? "text-foreground/70" : "text-muted-foreground",
          )}
        >
          —
        </span>
      ) : (
        <span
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
function RateFlow({ rate }: { rate: PublicRateTotals | null }) {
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
 * 「当前总速率」这小块自己订阅 store。
 *
 * 实时速率每秒变化时，只有这里重渲染；Hero 的标题、四张迷你图、地区分布
 * 与地球都不参与，页面其它部分的 DOM 零变更。`servers` 只随 20 秒 HTTP
 * 快照或筛选变化，订阅本身不会因为 Hero 其它状态更新而重建。
 */
function HeroRateValue({
  servers,
}: {
  servers: readonly PublicStatusServer[];
}) {
  countRender("HeroRateValue");
  const rate = usePublicRateTotals(servers);
  return <RateFlow rate={rate} />;
}

/**
 * 「当前总速率」右侧的连接状态点 + 读屏 / title 文案。
 *
 * 连接状态只在 connecting → live / fallback 时变化，和每秒的数值更新分开：
 * 数值每秒变时这里不重渲染，状态变化时也只重渲染这一枚点和它的 sr-only。
 */
function HeroRateLabel() {
  countRender("HeroRateLabel");
  const { t } = useI18n();
  const realtimeStatus = usePublicRatesStatus();
  const realtimeLabel = t(publicRatesStatusKey(realtimeStatus));
  return (
    <span
      data-slot="hero-rate-label"
      className="inline-flex min-w-0 items-center gap-1.5"
      title={realtimeLabel}
    >
      <span className="truncate">{t("publicStatus.hero.totalRate")}</span>
      <span
        aria-hidden="true"
        data-slot="hero-rate-realtime"
        data-realtime-status={realtimeStatus}
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          REALTIME_DOT_CLASS[realtimeStatus],
        )}
      />
      <span className="sr-only">{realtimeLabel}</span>
    </span>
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
  // 在线不再用绿色：中性灰蓝，和 muted 文字同一色系；绿色只留给「全部正常」
  // 胶囊的 success，不再出现在任何节点计数点上。
  online: "bg-muted-foreground",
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
 * 卡片脚注下方的「地区分布」：标题 + 图例 tags + 行末说明入口，下面一条整宽
 * 4px 堆叠条。
 *
 * 版式是硬要求：**文字与条彻底分离**。
 * - 整块用 `mt-auto` 贴住卡片底部：≥lg 卡片被地球撑到 240px 时，多出来的
 *   高度成为 KPI 图表与地区分布之间的呼吸空间（≥12px），不再在卡片下方留
 *   缺口；<lg 卡片是自然高度，`mt-auto` 没有可分配空间，视觉不变。
 * - 第一行：`地区分布` 标题 + 每个大洲一枚图例 tag，末尾是 `?` 说明入口
 *   （原地球右下角的按钮，现已属于这一行；tooltip 仍保留手势与图例）；
 * - 每项只画**中性色块 + `亚洲 10/13`**：色块与条复用同一档 `--primary`
 *   不透明度色阶，只表达占比；不再画孤立的状态圆点（色块 ≠ 状态）。
 *   仅当该洲确实有离线 / 降级台数时，才在文案后追加小字（`3 离线` 用
 *   destructive、`2 降级` 用 warning）。小字与主文案同一个 nowrap 项，
 *   390 下整项换行而不拆断；
 * - 第二行：4px 高、整宽、圆角的堆叠条；段宽 = 节点数占比；没有节点的大洲
 *   不进聚合、不占宽度；段间 **2px** 缝由「透明右边框 + 父级背景色」实现，
 *   元素宽度仍严格等于占比；容器 `overflow-hidden + rounded-full` 让整条
 *   两端是圆角；
 * - 段的底色只走品牌色阶（`--primary` 的 0.85 / 0.65 / 0.5 / 0.38 / 0.26 /
 *   0.18），按节点数降序分配；健康状态不参与条的颜色，只留在图例小字、
 *   tooltip 的状态文字 / 迷你条里；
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
  // `?` 说明入口也在这一行里；悬停它时不要再展开地区明细 tooltip，
  // 否则两个浮层会叠在一起。
  const [hoveringHint, setHoveringHint] = useState(false);
  const overview = useMemo(() => continentOverview(groups), [groups]);
  const activeGroup =
    activeContinent === null
      ? null
      : (groups.find((group) => group.continent === activeContinent) ?? null);
  // 指针进入整块地区分布（标题 / tags / 条 / 间隙）就展开明细：tags 悬停时
  // activeGroup 把内容切成该国明细，条与间隙则显示大洲总览；键盘聚焦段同样展开。
  const open =
    !hoveringHint &&
    (hoveringRegion || focusedContinent !== null || activeGroup !== null);

  if (segments.length === 0) return null;

  const label = t("publicStatus.hero.regionDistribution");
  // 只有一个地区时不再画分段条：整条 100% 的条没有信息量，换成一行
  // 「亚洲 9/10 · 1 离线 · 1 降级」。多地区仍保留现有分段条。
  const single = segments.length === 1 ? segments[0].group : null;
  const singleName = single ? t(continentNameKey(single.continent)) : null;
  const singleOfflineText =
    single && single.offline > 0
      ? t("publicStatus.hero.countOffline", { count: single.offline })
      : null;
  const singleDegradedText =
    single && single.degraded > 0
      ? t("publicStatus.hero.countAbnormal", { count: single.degraded })
      : null;
  const singleStatusText = single
    ? t(regionStatusKey(single.status))
    : null;
  const singleNoticeText = [singleOfflineText, singleDegradedText]
    .filter((text): text is string => text !== null)
    .join(" · ");
  const singleAria = single
    ? t("publicStatus.hero.regionLabelAria", {
        name: singleName ?? "",
        online: single.online,
        total: single.total,
        status: singleStatusText ?? "",
      })
    : null;

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip open={open}>
        <TooltipTrigger asChild>
          <div
            data-slot="hero-region-distribution"
            className="mt-auto flex min-w-0 flex-col gap-1.5 pt-1"
            onPointerEnter={() => setHoveringRegion(true)}
            onPointerLeave={() => setHoveringRegion(false)}
          >
            {/* 第一行：标题 + 图例 tags + 行末的 `?` 说明入口。
                tags 宽度由内容决定、可换行、不压条；每一项内部 nowrap，
                390 下只换行、不把「亚洲 10/13」拆成两截。 */}
            <div
              data-region-header
              className="flex min-w-0 items-center gap-x-3"
            >
              <span
                data-region-title
                className="shrink-0 text-xs leading-none text-muted-foreground"
              >
                {label}
              </span>
              {single === null ? (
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
                    // 不携带健康状态，也不再画孤立的状态圆点。
                    const rampOpacity = regionSegmentOpacity(index);
                    // 只有该大洲确实有离线 / 降级台数时，才在「10/13」后追加小字。
                    const offlineText =
                      group.offline > 0
                        ? t("publicStatus.hero.countOffline", {
                            count: group.offline,
                          })
                        : null;
                    const degradedText =
                      group.degraded > 0
                        ? t("publicStatus.hero.countAbnormal", {
                            count: group.degraded,
                          })
                        : null;
                    const noticeText = [offlineText, degradedText]
                      .filter((text): text is string => text !== null)
                      .join(" · ");
                    const baseAria = t("publicStatus.hero.regionLabelAria", {
                      name,
                      online: group.online,
                      total: group.total,
                      status: statusText,
                    });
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
                        data-region-label-offline-count={group.offline}
                        data-region-label-degraded-count={group.degraded}
                        title={`${name} ${group.online}/${group.total} · ${statusText}`}
                        aria-label={
                          noticeText.length > 0
                            ? `${baseAria} · ${noticeText}`
                            : baseAria
                        }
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
                        {offlineText === null ? null : (
                          <span
                            data-region-label-offline
                            className="shrink-0 text-destructive"
                          >
                            {offlineText}
                          </span>
                        )}
                        {degradedText === null ? null : (
                          <span
                            data-region-label-degraded
                            className="shrink-0 text-warning"
                          >
                            {degradedText}
                          </span>
                        )}
                      </span>
                    );
                  })}
                </div>
              ) : (
                /* 单一地区：一行文字，没有进度条。悬停仍展开国家明细。 */
                <span
                  data-region-single-line
                  data-region-continent={single.continent}
                  data-region-status={single.status}
                  data-region-single-online={single.online}
                  data-region-single-total={single.total}
                  data-region-single-offline={single.offline}
                  data-region-single-degraded={single.degraded}
                  title={`${singleName} ${single.online}/${single.total} · ${singleStatusText}`}
                  aria-label={
                    singleNoticeText.length > 0
                      ? `${singleAria} · ${singleNoticeText}`
                      : (singleAria ?? undefined)
                  }
                  onPointerEnter={() => onEnter(single.continent)}
                  onPointerLeave={() => onLeave(single.continent)}
                  className={cn(
                    "tnum flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-1 text-xs leading-none tabular-nums transition-colors duration-150",
                    activeContinent === single.continent
                      ? "font-semibold text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  <span
                    data-region-single-name
                    className="shrink-0 font-medium text-foreground"
                  >
                    {singleName}
                  </span>{" "}
                  <span data-region-single-count className="shrink-0">
                    {single.online}/{single.total}
                  </span>
                  {singleOfflineText === null ? null : (
                    <>
                      {" "}
                      <span
                        aria-hidden="true"
                        data-region-single-sep
                        className="shrink-0 opacity-60"
                      >
                        ·
                      </span>{" "}
                      <span
                        data-region-single-offline-note
                        className="shrink-0 text-destructive"
                      >
                        {singleOfflineText}
                      </span>
                    </>
                  )}
                  {singleDegradedText === null ? null : (
                    <>
                      {" "}
                      <span
                        aria-hidden="true"
                        data-region-single-sep
                        className="shrink-0 opacity-60"
                      >
                        ·
                      </span>{" "}
                      <span
                        data-region-single-degraded-note
                        className="shrink-0 text-warning"
                      >
                        {singleDegradedText}
                      </span>
                    </>
                  )}
                </span>
              )}
              {/* 原本悬浮在球右下角的 `?`：现在属于「地区分布」这一行，
                  悬停 / 键盘聚焦展开说明（手势 + 图例），不再压在卡片角落。 */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("publicStatus.hero.globeHintAria")}
                    data-slot="hero-region-hint"
                    data-globe-hint-placement="region-row"
                    onPointerEnter={() => setHoveringHint(true)}
                    onPointerLeave={() => setHoveringHint(false)}
                    onFocus={() => setHoveringHint(true)}
                    onBlur={() => setHoveringHint(false)}
                    className="-my-1 size-6 shrink-0 self-center rounded-full text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 focus-visible:text-foreground dark:hover:bg-muted/60 dark:focus-visible:bg-muted/60 max-sm:min-h-6 max-sm:min-w-6"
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
                    <span data-globe-hint-text>
                      {t("publicStatus.hero.globeHint")}
                    </span>
                    <span
                      data-globe-legend="online"
                      data-globe-legend-shape="blue-dot"
                      className="inline-flex items-center gap-1.5 text-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="globe-mark globe-mark-online"
                      />
                      {t("publicStatus.hero.globeLegendOnline")}
                    </span>
                    <span
                      data-globe-legend="partial"
                      data-globe-legend-shape="blue-ring"
                      className="inline-flex items-center gap-1.5 text-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="globe-mark globe-mark-partial"
                      />
                      {t("publicStatus.hero.globeLegendPartial")}
                    </span>
                    <span
                      data-globe-legend="offline"
                      data-globe-legend-shape="red-dot"
                      className="inline-flex items-center gap-1.5 text-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="globe-mark globe-mark-offline"
                      />
                      {t("publicStatus.hero.globeLegendOffline")}
                    </span>
                  </div>
                </TooltipContent>
              </Tooltip>
            </div>
            {/* 第二行：整宽堆叠条。父级铺背景色，段的 2px 透明右边框就是「缝」；
                容器 overflow-hidden + rounded-full 让整条两端是圆角。 */}
            {segments.length === 1 ? null : (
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
            )}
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

/**
 * 实时连接状态点的颜色。只有一处 6px 圆点，没有可见文字：
 * live 主色、connecting 中性、fallback 中性（不把降级画成故障）、paused
 * 更淡。**不加呼吸动画**：Hero 已经验收过「主状态不呼吸」，这枚小点也不该
 * 把注意力从 KPI 上抢走。读屏文案由 `publicStatus.realtime.*` 提供。
 */
const REALTIME_DOT_CLASS: Record<PublicRateStatus, string> = {
  live: "bg-primary",
  connecting: "bg-muted-foreground/70",
  fallback: "bg-muted-foreground/50",
  paused: "bg-muted-foreground/30",
};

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
  countRender("Hero");
  const { t } = useI18n();
  /** 量卡片高度：地球取卡片高度的 87.5%，垂直居中，不参与撑高。 */
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [globeSize, setGlobeSize] = useState<number | null>(null);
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

  // 只观察卡片本身：地球是绝对定位的，不会反过来改变卡片高度，所以不会
  // 出现 ResizeObserver 循环。卡片高度由状态行 / KPI（含 42px 迷你图）/
  // 地区分布决定；<lg 地球落在下一行，用固定的 200/240px。
  useEffect(() => {
    const element = cardRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const height = element.getBoundingClientRect().height;
      if (!(height > 0)) return;
      const next = Math.round(height * GLOBE_STAGE_RATIO * 10) / 10;
      setGlobeSize((previous) =>
        previous !== null && Math.abs(previous - next) < 0.5 ? previous : next,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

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
  const lowAvailabilityLabel =
    lowAvailabilityText === null
      ? null
      : t(lowAvailabilityText.key, lowAvailabilityText.values);
  // 流量副标是一整句，截断时用 title 给出完整文本（数字 + delta）。
  const trafficSubTitle =
    totalTraffic === null
      ? null
      : [
          `${t("publicStatus.hero.trafficTotal")} ${formatByteValue(totalTraffic)}`,
          trafficDeltaText,
        ]
          .filter((part): part is string => part !== null)
          .join(" · ");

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
        ref={cardRef}
        role="group"
        aria-label={t("publicStatus.hero.aria")}
        data-hero-card
        data-hero-empty-hint={emptyHintKpi ?? undefined}
        className="hero-card relative z-10 min-w-0 gap-4 self-stretch rounded-xl bg-transparent p-4 ring-0 shadow-none [--card-spacing:--spacing(4)] sm:col-span-2 lg:col-span-2 lg:-mr-14 lg:pr-12 xl:col-span-3"
      >
        {/* 主状态行：左起是主状态标签 + 三个台数，右端是最忙节点 badge。
            三组元素在宽屏上同处一条垂直中线（`items-center`）；390 放不下时
            badge 换到下一行居中，左侧组内部也可换行。整行是可换行 flex，
            不会把卡片撑宽。主状态只回答「全部正常 / 部分节点异常 / 全部
            离线」；低可用率不进这一行，它只作为「24h 可用率」数字右侧的
            同行脚注。 */}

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
            )}
          </div>

          {/* 最高负载 badge：与主状态组同一行右对齐（`justify-between`）；
              三组元素在宽屏上共用一条垂直中线（外层 `items-center`）。
              390 放不下时换到下一行并居中（`max-sm:mx-auto`），不再单独占
              一整行把地区分布顶下去。负载用 warning 文字色，背景 muted/40、
              6px 圆角、11px，不抢 KPI 的注意力。 */}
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
                  className="tnum shrink-0 tabular-nums text-muted-foreground"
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
            className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-[repeat(3,minmax(0,1fr))_minmax(0,1.18fr)] md:gap-x-10 md:divide-y-0"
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
                  <>
                    <span
                      data-slot="hero-kpi-value"
                      data-kpi="uptime"
                      className={cn(
                        "tnum inline-flex shrink-0 items-baseline gap-1 text-[19px] leading-none font-bold whitespace-nowrap sm:text-[26px] lg:text-[24px]",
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
                    </span>
                    {/* 低可用率副标：紧跟数字右侧、同一基线；390 空间不够时
                        允许换行，宽屏截断并用 title 给出完整文案。 */}
                    {lowAvailabilityLabel === null ? null : (
                      <span
                        data-slot="hero-kpi-low-availability"
                        data-hero-low-availability={headline.lowAvailability}
                        title={lowAvailabilityLabel}
                        className="inline-flex min-w-0 max-w-full items-baseline gap-1 truncate text-[11px] leading-none font-normal text-muted-foreground"
                      >
                        <span
                          aria-hidden="true"
                          className="size-1 shrink-0 self-center rounded-full bg-muted-foreground"
                        />
                        <span className="truncate">{lowAvailabilityLabel}</span>
                      </span>
                    )}
                  </>
                )
              }
            />

            <Stat
              kpi="rate"
              label={<HeroRateLabel />}
              chart={
                <HeroSparkline
                  kind="rate"
                  data={rateChart}
                  showEmptyHint={emptyHintKpi === "rate"}
                />
              }
              value={<HeroRateValue servers={servers} />}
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
                      className="tnum inline-flex shrink-0 items-baseline gap-1 text-[19px] leading-none font-bold whitespace-nowrap sm:text-[26px] lg:text-[24px]"
                    >
                      {todayParts.value}
                      <span
                        data-slot="hero-kpi-unit"
                        className="text-[11px] text-muted-foreground font-normal whitespace-nowrap"
                      >
                        {todayParts.unit}
                      </span>
                    </span>
                    {/* 累计 + delta 与今日数字同一行、同一基线：390 空间不足时
                        整组换行，宽屏放不下就截断，title 给完整文本。 */}
                    {totalTraffic === null ? null : (
                      <span
                        data-slot="hero-kpi-inline-sub"
                        data-kpi="traffic"
                        title={trafficSubTitle ?? undefined}
                        className="inline-flex min-w-0 max-w-full items-baseline gap-x-1 truncate text-[11px] leading-none whitespace-nowrap text-muted-foreground"
                      >
                        <span
                          data-slot="hero-kpi-subvalue"
                          data-kpi="traffic"
                          data-traffic-total={totalTraffic}
                          className="tnum min-w-0 truncate"
                        >
                          {t("publicStatus.hero.trafficTotal")}{" "}
                          <span className="text-foreground/75">
                            {formatByteValue(totalTraffic)}
                          </span>
                        </span>
                        {trafficDelta === null ||
                        trafficDeltaText === null ? null : (
                          <>
                            <span
                              aria-hidden="true"
                              className="shrink-0 opacity-60"
                            >
                              ·
                            </span>
                            {/* 方向由小箭头 + 幅度文案共同表达；箭头颜色保持
                                muted —— 流量低于月均不是「故障」，不借用告警色。 */}
                            <span
                              data-slot="hero-traffic-delta"
                              data-kpi="traffic"
                              data-traffic-delta={trafficDelta.percent}
                              data-traffic-delta-tone={trafficDelta.tone}
                              data-traffic-month-avg={
                                Math.round(trafficDelta.average * 100) / 100
                              }
                              data-traffic-month-days={trafficDelta.days}
                              className="tnum inline-flex min-w-0 items-baseline gap-x-0.5 truncate"
                            >
                              {trafficDelta.tone === "up" ? (
                                <ArrowUpIcon
                                  data-slot="hero-traffic-delta-arrow"
                                  data-traffic-delta-direction="up"
                                  aria-hidden="true"
                                  className="size-2.5 shrink-0 self-center text-muted-foreground"
                                />
                              ) : trafficDelta.tone === "down" ? (
                                <ArrowDownIcon
                                  data-slot="hero-traffic-delta-arrow"
                                  data-traffic-delta-direction="down"
                                  aria-hidden="true"
                                  className="size-2.5 shrink-0 self-center text-muted-foreground"
                                />
                              ) : null}
                              <span className="truncate">{trafficDeltaText}</span>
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
        data-globe-stage-ratio={GLOBE_STAGE_RATIO}
        className="relative z-0 mx-auto w-full min-w-0 self-center sm:col-span-1"
      >
        {/* ≥lg：球框绝对定位、垂直居中，高度 = 卡片高度 × 0.875；它不再参与
            栅格行高，卡片由左侧内容决定。所以 390 仍用固定的 200px（sm 起
            240px），避免绝对定位在单列布局里塌成 0 高。 */}
        <div
          data-slot="hero-globe-frame"
          data-globe-frame-size={globeSize ?? undefined}
          data-globe-frame-ratio={GLOBE_STAGE_RATIO}
          style={
            globeSize === null
              ? undefined
              : ({
                  "--globe-frame-size": `${globeSize}px`,
                } as CSSProperties)
          }
          className="relative mx-auto aspect-square w-[200px] max-w-full sm:w-[240px] lg:absolute lg:top-1/2 lg:left-1/2 lg:w-[var(--globe-frame-size,240px)] lg:-translate-x-1/2 lg:-translate-y-1/2"
        >
          <NodeGlobe
            servers={servers}
            focus={globeFocus}
            masterCountry={summary.master_country_code ?? null}
            className="aspect-square w-full"
          />
        </div>
      </div>
    </div>
  );
}
