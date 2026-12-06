import {
  useId,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { useI18n } from "@/i18n";
import { formatByteValue } from "@/lib/bytes";
import type {
  HeroLineSeries,
  HeroRateSeries,
  NullableSeries,
} from "@/lib/heroSeries";
import { formatRateExact } from "@/lib/netRate";
import { availabilityPercentText } from "@/lib/publicStatus";
import { multiSparkGeometry, sparklineDrops } from "@/lib/sparkline";
import { formatClockTime } from "@/lib/time";
import { usePrefersReducedMotion } from "@/lib/usePrefersReducedMotion";
import { cn } from "@/lib/utils";

/**
 * hero 三个 KPI 下方的迷你图。
 *
 * 视觉克制是硬要求：图高 24（390）/ 42px（桌面）、上下各留 6px 绘图内距、
 * 线宽 1.5px、无坐标轴 / 网格 / 图例。42px 是修正后的桌面高度：比原来的
 * 28px 略高一点，但不抢大数字的注意力；390 保持 20px，避免一行 KPI 被撑爆。
 * 延迟 / 可用率 / 累计流量各有一层很淡的面积渐变（15% 的线色，顶部到底部
 * 淡出，跟随曲线颜色）；速率图**不画面积** —— 上下行两条半透明填充并排会糊
 * 成一块色块，只保留 primary + muted 两条 1.5px 平滑曲线。
 * 数值仍然由上方的大数字给，图只表达「趋势」，更像数字的注脚而不是一张独立的图表。
 *
 * 曲线、下跌点与当前值：
 * - 延迟 / 速率 / 累计流量的纵轴按该图数据的 **min–max** 缩放，上下各留
 *   10% 边距，不再从 0 起；速率两条线共用同一组 min–max；
 * - 相邻采样点之间用单调三次 Hermite（Fritsch–Carlson）平滑，端点仍在原值上，
 *   区间内不过冲；面积填充（速率除外）跟随同一条曲线；
 * - 24h 可用率是**按小时的阶梯线**（固定 0–100% 纵轴），不做平滑：小时聚合
 *   没有「连续变化」的语义，平滑只会制造不存在的锯齿；面积渐变保留；
 * - 线条 / 面积 / 末端圆点一律中性色（primary、速率上行 muted），**不跟随
 *   平均值色阶**：可用率的红 / 黄 / 绿只留给上方大数字，否则「平均 90% +
 *   某一小时 100%」会被读成「100% 也是红的」；
 * - 可用率 / 延迟若出现比前后局部均值低 ≥15% 的低谷，在最低点画一个
 *   2.5px 半径的语义色圆点（可用率 destructive、延迟 primary）。圆点只做一次
 *   200ms 淡入，不循环；`prefers-reduced-motion` 下直接显示；
 * - 最后一个采样点若是有数据的，画一个 5px 当前值圆点（四张图统一，速率
 *   上下行各一个）；末尾是缺口则不画，不伪造「现在」。当前值圆点始终静态。
 *
 * 空态与缺口：
 * - 整段没有数据（旧后端没有 `series`，或全 null）→ 底部一条极淡虚线基线，
 *   **不画一条 0 的平线**；文字「数据收集中」只由卡片里的一张图在基线右端
 *   显示一次（`showEmptyHint`），其余空图保持纯基线，避免四列重复像报错；
 * - 前导 / 尾部缺口**完全不画**：折线从第一个有数据的采样点起笔，到最后一个
 *   有数据的采样点收笔，不用 0 平台冒充历史；x 位置仍按完整时间轴计算，
 *   空白就留成空白；
 * - 内部缺口抬笔断开，缺口两侧用一条 muted **虚线**直连（`gapPath`）：
 *   虚线 = 「中间这段没有采样」，不同于真实的 0（实线贴底）。
 *
 * 悬停稿只做读数，不做筛选 / 联动：一张 24px 高的图不该承载第二种交互。
 */

/** viewBox 宽度；实际显示宽度由容器决定（`preserveAspectRatio="none"`）。 */
const WIDTH = 240;
/**
 * viewBox 高度：几何坐标系沿用 24，和画线 / 下跌点 / 末端点的采样口径一致。
 * 实际显示高度由 CSS 决定（24px 手机 / 42px 桌面），上下各留 6px 内距；`preserveAspectRatio="none"` 只做纵向拉伸，`vectorEffect="non-scaling-stroke"`
 * 保证线宽仍是 1.5px。
 */
const HEIGHT = 24;

/**
 * 各指标的最小纵轴量程（原始单位）：数据跨度更小时以中点为圆心撑到它。
 *
 * 这样 40–41ms 的延迟、3.47–3.51MB/s 的速率、409–410GB 的流量仍然是
 * 一条近乎水平的线，而不是被 min–max 放大成满屏锯齿；可用率是固定
 * 0–100% 的例外（本身就是 100 个百分点量程）。
 */
export const HERO_MIN_SPAN = {
  latency: 10,
  rate: 1_000_000,
  traffic: 1_000_000_000,
} as const;

/** 四张图共用的外观参数。 */
interface HeroSparklineCommon {
  className?: string;
  /**
   * 是否显示「数据收集中」。
   *
   * 同一张卡片的四列共用一条空态提示：`Hero` 只把这一项交给第一张空图，
   * 其余空图只画底部虚线基线。默认不显示，避免组件被单独复用时重复文案。
   */
  showEmptyHint?: boolean;
}

type HeroSparklineProps =
  | ({
      kind: "rate";
      data: HeroRateSeries;
    } & HeroSparklineCommon)
  | ({
      kind: "latency" | "uptime" | "traffic";
      data: HeroLineSeries;
    } & HeroSparklineCommon);

function chartAriaKey(kind: HeroSparklineProps["kind"]): string {
  switch (kind) {
    case "rate":
      return "publicStatus.hero.rateChart";
    case "latency":
      return "publicStatus.hero.latencyChart";
    case "uptime":
      return "publicStatus.hero.uptimeChart";
    case "traffic":
      return "publicStatus.hero.trafficChart";
  }
}

/** 悬停读数：手机上不出现（没有 hover），桌面用极简两行。 */
function HeroTooltip({
  id,
  kind,
  index,
  count,
  ts,
  values,
  rx,
  tx,
}: {
  id: string;
  kind: HeroSparklineProps["kind"];
  index: number;
  /** 采样点总数（与画线的 x 位置一致）。 */
  count: number;
  ts: NullableSeries;
  values: NullableSeries;
  rx: NullableSeries;
  tx: NullableSeries;
}) {
  const { t } = useI18n();
  const time = formatClockTime(ts[index]);

  const rows: { label: string; text: string }[] = [];
  if (kind === "rate") {
    rows.push(
      {
        label: t("publicStatus.server.trafficRx"),
        text: formatRateExact(rx[index]) ?? "—",
      },
      {
        label: t("publicStatus.server.trafficTx"),
        text: formatRateExact(tx[index]) ?? "—",
      },
    );
  } else {
    const value = values[index];
    if (kind === "traffic") {
      rows.push({
        label: t("publicStatus.hero.trafficChartValue"),
        text: value === null ? "—" : formatByteValue(value),
      });
    } else {
      const text =
        kind === "latency"
          ? value === null
            ? "—"
            : `${Math.round(value)} ms`
          : value === null
            ? "—"
            : `${availabilityPercentText(value) ?? "—"}%`;
      rows.push({
        label: t(
          kind === "latency"
            ? "publicStatus.hero.averageLatency"
            : "publicStatus.hero.averageUptime",
        ),
        text,
      });
    }
  }

  return (
    <div
      id={id}
      aria-live="polite"
      aria-atomic="true"
      data-slot="hero-sparkline-tooltip"
      className="pointer-events-none absolute bottom-full z-10 mb-1.5 min-w-24 rounded-md border border-border bg-popover px-2 py-1.5 text-[11px] leading-tight whitespace-nowrap text-popover-foreground shadow-lg/40"
      style={{
        left: `${(index / Math.max(1, count - 1)) * 100}%`,
        transform:
          index / Math.max(1, count - 1) < 0.15
            ? "translateX(0)"
            : index / Math.max(1, count - 1) > 0.85
              ? "translateX(-100%)"
              : "translateX(-50%)",
      }}
    >
      {time === "—" ? null : (
        <div className="tnum mb-1 text-muted-foreground">{time}</div>
      )}
      <div className="flex flex-col gap-0.5">
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex items-center justify-between gap-3"
          >
            <span className="text-muted-foreground">{row.label}</span>
            {/* 读数固定前景色：可用率大数字的红 / 黄只属于「平均值」，
                小时读数不能继承那个色阶，否则 100% 的小时也被读成红色。 */}
            <span
              data-slot="hero-sparkline-tooltip-value"
              className="tnum text-foreground"
            >
              {row.text}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function HeroSparkline(props: HeroSparklineProps) {
  const { t } = useI18n();
  const [active, setActive] = useState<number | null>(null);
  // 鼠标移开时只在没有键盘焦点的情况下关闭读数，避免焦点态被 pointerleave 清掉。
  const [focused, setFocused] = useState(false);
  // 下跌点只淡入一次；减弱动效时直接呈现终态（也不注册动画类）。
  const reducedMotion = usePrefersReducedMotion();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const tooltipId = `pw-hero-spark-tip-${uid}`;
  // 单线图的面积渐变从线色淡到透明；`currentColor` 让填充自动跟着
  // lineClass 的颜色走。速率图不传 area，因此不会生成 / 渲染面积。
  const areaGradientId = (index: number) => `pw-hero-spark-area-${uid}-${index}`;

  const { kind } = props;
  const rate = kind === "rate" ? props.data : null;
  const line = kind === "rate" ? null : props.data;
  const ts = props.data.ts;
  const values: NullableSeries = line?.values ?? [];
  const rx: NullableSeries = rate?.rx ?? [];
  const tx: NullableSeries = rate?.tx ?? [];
  const length = Math.max(ts.length, values.length, rx.length, tx.length);

  // 纵轴按**这张图自己的 min–max**缩放，上下各留 10% 边距，不再从 0 起：
  // 延迟 18–62 ms 这种窄区间，零基线会把变化压成一条直线。
  // 速率上下行**共用同一组 min–max**，两条线的斜率可以直接比较。
  // 可用率是唯一的例外：固定 0–100%，因为它的绝对含义比相对起伏重要，
  // 「100% 贴顶、0% 贴底」不会被 99.8% 与 99.9% 的差别放大成锯齿。
  // 24h 可用率按小时聚合，用阶梯线而不是平滑曲线：采样点之间没有连续变化。
  const geometry = multiSparkGeometry(
    kind === "rate"
      ? [{ values: rx }, { values: tx }]
      : [{ values, area: true }],
    WIDTH,
    HEIGHT,
    {
      // 可用率有绝对上限：固定 0–100%。
      // 延迟 / 速率 / 流量按数据 min–max 缩放，并给一个最小量程（见 HERO_MIN_SPAN）：
      // 近乎水平的数据保持平，不会把 1–2 个单位的噪声拉满整张图。
      ...(kind === "uptime"
        ? { domain: [0, 1] as const, step: true }
        : { minSpan: HERO_MIN_SPAN[kind] }),
      // 延迟 / 速率 / 累计流量按数据 min–max 缩放。
      // 无数据就是空白：首尾不画，内部缺口用 muted 虚线连接两侧读数。
      dashedGaps: true,
      // 平滑只给延迟 / 速率 / 流量；可用率是阶梯线，不能被平滑回折线。
      smooth: kind !== "uptime",
      minPoints: 2,
    },
  );
  const drawn = geometry?.series.some((line) => line.path !== null) ?? false;

  if (!geometry || !drawn) {
    const showEmptyHint = props.showEmptyHint === true;
    return (
      <div
        role="img"
        aria-label={t("publicStatus.hero.chartEmpty")}
        data-slot="hero-sparkline"
        data-kind={kind}
        data-state="empty"
        data-empty-hint={showEmptyHint ? "true" : "false"}
        data-plot-inset="6"
        data-min-span={kind === "uptime" ? 0 : HERO_MIN_SPAN[kind]}
        className={cn(
          "relative h-6 w-full py-1.5 md:h-[42px] md:py-1.5",
          props.className,
        )}
      >
        <div className="relative h-full w-full">
          {/* 极淡虚线基线贴住绘图区底部；不再是居中的一句「数据收集中」。 */}
          <span
            aria-hidden="true"
            data-slot="hero-sparkline-empty-baseline"
            className="absolute inset-x-0 bottom-0 border-t border-dashed border-border/40"
          />
          {/* 全卡片最多一条：只占图表右下角，11px muted，压在基线上。 */}
          {showEmptyHint ? (
            <span
              data-slot="hero-sparkline-empty-label"
              className="absolute right-0 bottom-0 bg-card pl-1 text-[11px] leading-none text-muted-foreground"
            >
              {t("publicStatus.hero.chartEmpty")}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    // 只响应鼠标悬停；触摸滑动留给页面滚动，不抢手势。
    if (event.pointerType !== "mouse" || length < 2) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    const next = Math.round(ratio * (length - 1));
    setActive((current) => (current === next ? current : next));
  };

  const moveActive = (delta: -1 | 1) => {
    if (length < 1) return;
    setActive((current) => {
      const start = current ?? length - 1;
      return Math.min(length - 1, Math.max(0, start + delta));
    });
  };

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === "Escape") {
      setActive(null);
    }
  };

  // 线条一律中性（primary / muted）：可用率的红 / 黄 / 绿只属于上方大数字，
  // 整条线跟随平均值上色会让「90% 的平均值 + 100% 的某一小时」读成
  // 「100% 也是红的」。低于阈值的小时仍由 dip 圆点单独标记。
  const lineClass = (index: number) => {
    if (kind === "rate") {
      return index === 0 ? "text-primary" : "text-muted-foreground";
    }
    return "text-primary";
  };

  // 只有 24h 可用率与延迟图标记显著下跌：速率 / 累计流量是「越大越多」的
  // 量，标红只会制造噪音。坐标取几何层给出的采样点，圆点正好落在曲线上。
  const drops =
    kind === "uptime" || kind === "latency"
      ? sparklineDrops(values).flatMap((drop) => {
          const point = geometry.series[0].points[drop.index];
          return point === null ? [] : [{ ...drop, point }];
        })
      : [];

  // 当前值圆点：只画在**最后一个采样点**上。末尾若正好是无数据缺口，
  // 该位置没有 point，就不画 —— 不能把上一个有效点伪装成「现在」。
  // 四张图同一口径：只要末尾有读数就加（速率上下行各一个）；与 dip 重合
  // 也照样保留，两种圆点语义不同，不互相吞掉。
  const endDots = geometry.series.flatMap((line, index) => {
    const lastIndex = line.points.length - 1;
    if (lastIndex < 0) return [];
    const point = line.points[lastIndex];
    if (point === null) return [];
    const value =
      index === 0 ? (kind === "rate" ? rx[lastIndex] : values[lastIndex]) : tx[lastIndex];
    if (value === null || value === undefined) return [];
    return [{ series: index, index: lastIndex, point, value }];
  });

  // 末端圆点也只表达「这里有一个读数」，不按平均值染色；可用率的坏消息
  // 由 dips（destructive 圆点）与上方大数字承担。
  const endDotClass = (index: number) => {
    if (kind === "rate") {
      return index === 0 ? "bg-primary" : "bg-muted-foreground";
    }
    return "bg-primary";
  };

  return (
    <div
      className={cn(
        "relative h-6 w-full py-1.5 md:h-[42px] md:py-1.5",
        props.className,
      )}
      data-slot="hero-sparkline"
      data-kind={kind}
      data-state="ready"
      data-plot-inset="6"
      data-min-span={kind === "uptime" ? 0 : HERO_MIN_SPAN[kind]}
    >
      <div className="relative h-full w-full">
      <svg
        role="img"
        tabIndex={0}
        aria-label={t(chartAriaKey(kind))}
        aria-describedby={active === null ? undefined : tooltipId}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="h-full w-full overflow-visible"
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          if (!focused) setActive(null);
        }}
        onFocus={() => {
          setFocused(true);
          setActive((current) =>
            current ?? (length > 0 ? length - 1 : null),
          );
        }}
        onBlur={() => {
          setFocused(false);
          setActive(null);
        }}
        onKeyDown={onKeyDown}
      >
        <defs>
          {geometry.series.map((line, index) =>
            line.area === null ? null : (
              <linearGradient
                key={`area-gradient-${index}`}
                id={areaGradientId(index)}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
                className={lineClass(index)}
              >
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.14" />
                <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            ),
          )}
        </defs>

        {geometry.series.map((line, index) =>
          // 每一片面积单独一层：速率上下行各自闭合、各自渐变，叠加处也
          // 只是两层很淡的半透明色，不会糊成一块实心色。
          line.area === null ? null : (
            <path
              key={`area-${index}`}
              data-slot="hero-sparkline-area"
              data-series={index}
              d={line.area}
              fill={`url(#${areaGradientId(index)})`}
              stroke="none"
            />
          ),
        )}

        {geometry.series.map((line, index) =>
          line.path === null ? null : (
            <path
              key={`line-${index}`}
              data-slot="hero-sparkline-line"
              data-series={index}
              d={line.path}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
              className={lineClass(index)}
            />
          ),
        )}

        {/* 内部缺口：数据线在 null 处抬笔，这一段由 muted **虚线**连接缺口
            两侧的读数。它表示「中间没有采样」，不是 0，也不贴底。
            首尾缺口在几何层就被裁掉，这里只会收到内部缺口。 */}
        {geometry.series.map((line, index) =>
          line.gapPath === null ? null : (
            <path
              key={`gap-${index}`}
              data-slot="hero-sparkline-gap"
              data-series={index}
              d={line.gapPath}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="3 3"
              vectorEffect="non-scaling-stroke"
              className="text-muted-foreground"
            />
          ),
        )}
      </svg>

      {/* 显著下跌点：2.5px 半径的语义色圆点（可用率 destructive / 延迟 primary）。
          只淡入一次；pointer-events 关闭，悬停仍然由 SVG 命中，tooltip 逻辑不变。 */}
      {drops.map((drop) => (
        <span
          key={`drop-${drop.index}`}
          aria-hidden="true"
          data-slot="hero-sparkline-drop"
          data-drop-index={drop.index}
          data-drop-value={drop.value}
          data-drop-ratio={drop.drop.toFixed(4)}
          data-drop-x={drop.point.x.toFixed(2)}
          data-drop-y={drop.point.y.toFixed(2)}
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
          style={{
            left: `${(drop.point.x / WIDTH) * 100}%`,
            top: `${(drop.point.y / HEIGHT) * 100}%`,
          }}
        >
          <span
            data-slot="hero-sparkline-drop-dot"
            className={cn(
              "block size-[5px] rounded-full",
              kind === "uptime" ? "bg-destructive" : "bg-primary",
              reducedMotion ? null : "animate-in fade-in-0 duration-200",
            )}
          />
        </span>
      ))}

      {/* 当前值圆点：最后一个采样点。静态，不闪烁；reduced-motion 下同样
          只是一个小圆点。ring 用卡片色，保证圆点压在 1.5px 线上仍可读。 */}
      {endDots.map((dot) => (
        <span
          key={`end-${dot.series}`}
          aria-hidden="true"
          data-slot="hero-sparkline-end-dot"
          data-end-series={dot.series}
          data-end-index={dot.index}
          data-end-value={dot.value}
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
          style={{
            left: `${(dot.point.x / WIDTH) * 100}%`,
            top: `${(dot.point.y / HEIGHT) * 100}%`,
          }}
        >
          <span
            data-slot="hero-sparkline-end-dot-core"
            className={cn(
              "block size-[5px] rounded-full ring-2 ring-card",
              endDotClass(dot.series),
            )}
          />
        </span>
      ))}

      {active === null ? null : (
        <HeroTooltip
          id={tooltipId}
          kind={kind}
          index={active}
          count={length}
          ts={ts}
          values={values}
          rx={rx}
          tx={tx}
        />
      )}
      </div>
    </div>
  );
}
