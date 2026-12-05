import {
  useId,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { AVAILABILITY_TEXT_CLASS } from "@/components/status/Availability";
import { useI18n } from "@/i18n";
import { formatByteValue } from "@/lib/bytes";
import type {
  HeroLineSeries,
  HeroRateSeries,
  NullableSeries,
} from "@/lib/heroSeries";
import { formatRateExact } from "@/lib/netRate";
import {
  availabilityPercentText,
  type AvailabilityTone,
} from "@/lib/publicStatus";
import { multiSparkGeometry, sparklineDrops } from "@/lib/sparkline";
import { formatClockTime } from "@/lib/time";
import { usePrefersReducedMotion } from "@/lib/usePrefersReducedMotion";
import { cn } from "@/lib/utils";

/**
 * hero 三个 KPI 下方的迷你图。
 *
 * 视觉克制是硬要求：图高 20 / 24px、线宽 1.5px、无坐标轴 / 网格 / 图例。
 * 延迟 / 可用率 / 累计流量各有一层很淡的面积渐变（15% 的线色，顶部到底部
 * 淡出，跟随曲线颜色）；速率图**不画面积** —— 上下行两条半透明填充并排会糊
 * 成一块色块，只保留 primary + muted 两条 1.5px 平滑曲线。
 * 数值仍然由上方的大数字给，图只表达「趋势」，更像数字的注脚而不是一张独立的图表。
 *
 * 曲线、下跌点与当前值：
 * - 相邻采样点之间用单调三次 Hermite（Fritsch–Carlson）平滑，端点仍在原值上，
 *   区间内不过冲；面积填充（速率除外）跟随同一条曲线；
 * - 可用率始终是**单线 + 面积渐变**，没有第二条折线；显著低谷只画一个圆点；
 * - 24h 可用率 / 延迟若出现比前后局部均值低 ≥15% 的低谷，在最低点画一个
 *   2.5px 半径的语义色圆点（可用率 destructive、延迟 primary）。圆点只做一次
 *   200ms 淡入，不循环；`prefers-reduced-motion` 下直接显示；
 * - 最后一个采样点若是有数据的，画一个 5px 当前值圆点；末尾是缺口则不画，
 *   不伪造「现在」。当前值圆点始终静态，不做呼吸 / 闪烁。
 *
 * 空态与缺口：
 * - 整段没有数据（旧后端没有 `series`，或全 null）→ 底部一条极淡虚线基线，
 *   **不画一条 0 的平线**；文字「数据收集中」只由卡片里的一张图在基线右端
 *   显示一次（`showEmptyHint`），其余空图保持纯基线，避免四列重复像报错；
 * - 部分 null → 不抬笔断线：折线沿底部基线连续走完，缺口段由 muted 色的
 *   补线覆盖（`bridgeGaps`），x 位置保留、时间轴不被压缩；缺口两侧各用半个
 *   采样槽的 S 形过渡从数据值弯到基线 / 从基线抬回数据值，不会出现直角；
 *   补线与数据线直接相接，不做渐变；
 * - 真实 0 → 同样是贴底线，但使用数据线颜色，和「没有数据」严格区分。
 *
 * 悬停稿只做读数，不做筛选 / 联动：一张 24px 高的图不该承载第二种交互。
 */

/** viewBox 宽度；实际显示宽度由容器决定（`preserveAspectRatio="none"`）。 */
const WIDTH = 240;
/** viewBox 高度；与桌面的 CSS 高度一致（20px 手机 / 24px 桌面）。 */
const HEIGHT = 24;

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
      /** 可用率图跟随大数字的色阶（ok / warn / down / unknown）。 */
      tone?: AvailabilityTone;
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
            <span className="tnum">{row.text}</span>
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

  // 速率图共用零基线（方向读数需要 0 作参考），延迟 / 可用率自适应纵轴，
  // 否则 97%–100% 这种窄区间会被压成一条直线。
  // 速率图**不画面积**：上下行两条线并排时两片半透明填充会叠成一块色块，
  // 只保留两条 1.5px 平滑曲线（primary + muted）就能读出方向与量级；
  // 延迟 / 可用率 / 累计流量仍各保留一片 15% 的线色渐变。
  const geometry = multiSparkGeometry(
    kind === "rate"
      ? [{ values: rx }, { values: tx }]
      : [{ values, area: true }],
    WIDTH,
    HEIGHT,
    {
      // 速率与累计流量都从 0 基线长起来；延迟 / 可用率自适应纵轴。
      zeroBased: kind === "rate" || kind === "traffic",
      // 可用率有绝对上限：固定 0–100%，100% 永远贴顶，不把 96% 与 98%
      // 的差别放大成满屏锯齿（延迟没有这种上限，仍用自适应）。
      ...(kind === "uptime" ? { domain: [0, 1] as const } : {}),
      // 量级突变时给非零速率一个可见地板：viewBox 高 24、基线在 23，
      // 3 个单位 = 桌面 2px / 手机 1.67px；0 仍然贴底。
      ...(kind === "rate" ? { minNonZeroGap: 3 } : {}),
      // 无数据的桶不抬笔：折线沿基线连续，缺口由 muted 补线覆盖。
      bridgeGaps: true,
      // 相邻采样点之间用单调三次 Hermite 平滑；缺口两侧各留半个采样槽的
      // 平滑过渡，中段仍然贴底，不会出现方波一样的直角。
      smooth: true,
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
        className={cn("relative h-5 w-full md:h-6", props.className)}
      >
        {/* 极淡虚线基线贴住图表底部；不再是居中的一句「数据收集中」。 */}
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

  const uptimeTone = props.kind === "uptime" ? (props.tone ?? "unknown") : null;
  const lineClass = (index: number) => {
    if (kind === "rate") {
      return index === 0 ? "text-primary" : "text-muted-foreground";
    }
    if (kind === "latency" || kind === "traffic") return "text-primary";
    return AVAILABILITY_TEXT_CLASS[uptimeTone ?? "unknown"];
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
  const dropIndices = new Set(drops.map((drop) => drop.index));

  // 当前值圆点：只画在**最后一个采样点**上。末尾若正好是无数据缺口，
  // 该位置没有 point，就不画 —— 不能把上一个有效点伪装成「现在」。
  // 速率图上下行各一条线，各画一个点；同色圆点与线色一致。
  const endDots = geometry.series.flatMap((line, index) => {
    const lastIndex = line.points.length - 1;
    if (lastIndex < 0) return [];
    const point = line.points[lastIndex];
    if (point === null) return [];
    const value =
      index === 0 ? (kind === "rate" ? rx[lastIndex] : values[lastIndex]) : tx[lastIndex];
    if (value === null || value === undefined) return [];
    // 与下跌点重合时只保留下跌点，避免两个圆点叠成一团。
    if (index === 0 && dropIndices.has(lastIndex)) return [];
    return [{ series: index, index: lastIndex, point, value }];
  });

  const endDotClass = (index: number) => {
    if (kind === "rate") {
      return index === 0 ? "bg-primary" : "bg-muted-foreground";
    }
    if (kind === "latency" || kind === "traffic") return "bg-primary";
    switch (uptimeTone) {
      case "ok":
        return "bg-success";
      case "warn":
        return "bg-warning";
      case "down":
        return "bg-destructive";
      default:
        return "bg-muted-foreground";
    }
  };

  return (
    <div
      className={cn("relative h-5 w-full md:h-6", props.className)}
      data-slot="hero-sparkline"
      data-kind={kind}
      data-state="ready"
    >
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
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.15" />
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

        {/* 无数据区间：同一段几何用 muted 覆盖，和前后数据线直接相接。
            画在数据线之后，保证缺口部分不会被主色描边“串”过去。 */}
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
  );
}
