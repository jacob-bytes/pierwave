import type { ReactNode } from "react";
import { ArrowDownIcon, ArrowUpIcon, type LucideIcon } from "lucide-react";
import { AVAILABILITY_TEXT_CLASS } from "@/components/status/Availability";
import { HeroSparkline } from "@/components/status/HeroSparkline";
import { NodeGlobe } from "@/components/status/NodeGlobe";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/i18n";
import type {
  PublicStatusSeries,
  PublicStatusServer,
  PublicStatusSummary,
} from "@/lib/api";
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
  statusHeadline,
  statusHeadlineKey,
  type OnlineRate,
} from "@/lib/publicStatus";
import { cn } from "@/lib/utils";

/**
 * 公开页顶部的总结区：一句结论 + 三个大数字 + 一条脚注。
 *
 * 它替代旧的 `Summary` 四块卡，而不是并列出现：
 * - 在线 x/y 只在这里出现（旧汇总卡已删除）；
 * - 平均可用率只在这里出现（带三档色阶与填充条）；
 * - 当前总速率是新增数字，由在线机器的上下行速率现算；
 * - 旧汇总卡里的「最忙节点」「累计流量 / 今日」没有被重复的数值，
 *   收进脚注，信息不丢、也不和三个大数字抢视觉。
 *
 * 卡片与点阵完全沿用 `ServerCard`，这里只负责页面顶部。
 *
 * 三个大数字下方各有一张 20–24px 高的迷你图：延迟与速率来自后端 `series`，
 * 可用率由每台机器的 `buckets_24h` 现算。迷你图无坐标轴 / 网格 / 图例，
 * 没有数据时画虚线基线而不是 0 的平线（详见 `HeroSparkline`）。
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
            另外两个数字仍从同一基线开始。宽屏列宽固定，迷你图用 `mt-auto`
            贴到列底，速率数字换成两行时三张图仍然在同一条水平线上。 */}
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

  const totalNodes = servers.length;
  const countries = new Set(
    servers.map((server) => server.country_code).filter(Boolean),
  ).size;

  return (
    <Card
      role="group"
      aria-label={t("publicStatus.hero.aria")}
      data-hero-card
      className="relative min-w-0 gap-0 overflow-hidden rounded-xl p-4 [--card-spacing:--spacing(4)] sm:p-5 lg:min-h-[300px]"
    >
      {/* 宽屏把内容收在左侧，右侧 300px 留给点阵地球（280 直径 + 内边距与空隙）。<lg 时地球回到内容流里，三行 KPI
          仍然整宽。内容压在地球之上：装饰层不能盖住 KPI / 迷你图；
          横向分隔线只挂在内容列上，不能伸进地球。 */}
      <div className="relative z-10 min-w-0 lg:pr-[300px]">
        {/* 结论是这一屏的主句：左对齐、允许换行，永远不截断成看不懂的半句。
            宽屏最多到 32rem，不再强行占满。 */}
        <div className="flex min-w-0 items-start gap-2.5 lg:max-w-[32rem]">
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

        {/* 三个大数字：<md 堆叠成三行（标题 + 数字 + 迷你图），md 起三列。
            列宽封顶 200px、列距 40→48px，整体靠左而不是铺满——右侧要留给
            地球，三个数字之间也不需要那么大的空白。顶部横线只横跨内容列，
            和下方脚注的分隔线同宽。 */}
        <div
          data-slot="hero-kpi-section"
          className="mt-5 min-w-0"
        >
          <div
            data-slot="hero-kpi-grid"
            className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-[repeat(3,minmax(0,240px))] md:gap-x-12 md:divide-y-0 xl:gap-x-12"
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
      </div>

      {/* 点阵地球：≥lg 绝对定位在卡片右侧、略微出血；280px 直径完整落在卡片
          高度内，圆形轮廓不会被上下裁掉。 <lg 落到三条迷你趋势线下面，高
          220px，没有出血也没有遮罩裁切。 */}
      <NodeGlobe
        servers={servers}
        className="mt-3 h-[220px] w-full lg:absolute lg:top-1/2 lg:-right-[34px] lg:mt-0 lg:h-[280px] lg:w-[280px] lg:-translate-y-1/2"
      />

      {/* 地球右下角的注记：没有文字的球读起来像噪点，一行小字把它和节点数绑在一起。 */}
      <div
        data-slot="hero-globe-caption"
        className="pointer-events-none absolute right-6 bottom-4 hidden text-[11px] tracking-wide text-muted-foreground/80 lg:block"
      >
        {t("publicStatus.hero.globeCaption", {
          countries: String(countries),
          nodes: String(totalNodes),
        })}
      </div>

      {/* 脚注承接旧汇总卡里不重复的两项：最忙节点与流量。
          外层只负责 ≥lg 的 300px 右侧留白，border 才
          不会被 padding 拉进地球区域。 */}
      <div className="mt-5 min-w-0 lg:pr-[300px]">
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
    </Card>
  );
}
