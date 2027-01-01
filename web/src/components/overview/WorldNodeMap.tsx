import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { useNavigate } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { countryDisplayName } from "@/lib/country";
import { countryOutlineTarget } from "@/lib/worldMapCountryOutline";
import { useServers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import worldMapPaths from "@/lib/worldMapPaths.json";
import {
  worldNodeMarkerRadius,
  worldNodeStats,
  worldNodeStatus,
  type WorldNodeStatus,
} from "@/lib/worldNodeStats";
import { t, useI18n } from "@/i18n";

/**
 * 等距圆柱投影的完整坐标系是 1000×500（lat 90..-90）。这里只把 viewBox 纵向
 * 裁到 lat +78°..-56°：保留格陵兰南缘与新西兰，去掉南极与北极圈上方的大片
 * 空白，同时保持投影不变，路径坐标仍是完整坐标系。
 *
 * y(+78°) = (90 - 78) / 180 * 500 = 33.3
 * y(-56°) = (90 + 56) / 180 * 500 = 405.6 → 高 372.2
 */
const VIEW_BOX = "0 33.3 1000 372.2";
const VIEW_WIDTH = 1000;

/**
 * 陆地点阵：3px 间距、0.8px 半径的小圆点，颜色复用探针地球的 `--globe-dot`
 * （暗色浅灰蓝 / 亮色 #64748B 系）。国家不再有实心填充，海洋保持卡片底色。
 *
 * 节点数四档只改点阵透明度（不换色），hover / focus 换更深一档的 pattern。
 */
const DOT_SPACING_PX = 3;
const DOT_RADIUS_PX = 0.8;
const DOT_COLOR = "var(--globe-dot)";
const LAND_DOT_ALPHA = 0.18;
const TIER_DOT_ALPHA = [0.3, 0.42, 0.56, 0.72] as const;
const TIER_HOVER_DOT_ALPHA = [0.46, 0.58, 0.72, 0.86] as const;
const TIER_RANGES = ["1", "2–3", "4–6", "7+"] as const;
const DOT_PATTERN_PREFIX = "world-map-dot-pattern";

/** 标记半径仍按档位 3 / 4 / 5 / 6px（屏幕像素，缩放后换算回 viewBox）。 */
const MARKER_STROKE_PX = 1;
const MARKER_GAP_PX = 4;
const MARKER_LABEL_PX = 12;
const MARKER_FOCUS_GAP_PX = 3;

/**
 * 节点标记与探针地球同一套语言：在线实心点（亮色绿 / 暗色品牌蓝），
 * 离线 / 异常红点。
 * 不再用大红色描边圈；状态差异交给颜色 + tooltip / 图例文字。
 */
const STATUS_DOT_FILL = {
  online: "var(--globe-marker-online)",
  offline: "var(--globe-offline)",
  abnormal: "var(--globe-offline)",
} as const satisfies Record<WorldNodeStatus, string>;

/** pattern id 同时是验收脚本的稳定锚点。 */
function dotPatternId(tier: number | "none", active: boolean): string {
  return `${DOT_PATTERN_PREFIX}-${tier}-${active ? "active" : "idle"}`;
}

/** 每个 pattern 只定义一次：无节点陆地 + 四档 × idle / active。 */
const DOT_PATTERNS = [
  { id: dotPatternId("none", false), alpha: LAND_DOT_ALPHA },
  ...TIER_DOT_ALPHA.flatMap((alpha, tier) => [
    { id: dotPatternId(tier, false), alpha },
    { id: dotPatternId(tier, true), alpha: TIER_HOVER_DOT_ALPHA[tier] },
  ]),
];

interface CountryShape {
  d: string;
  c: [number, number];
}

const COUNTRIES = worldMapPaths as unknown as Record<string, CountryShape>;

interface TipState {
  country: string;
  x: number;
  y: number;
  below: boolean;
}

/**
 * 图例右侧的 12px 状态示意：实心小圆点 = 有节点，颜色 = 最差状态。
 * 和地图上的标记同色，避免图例与数据各说各话。
 */
function StatusLegendGlyph({ status }: { status: WorldNodeStatus }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      data-world-map-legend-glyph={status}
      className="shrink-0"
    >
      <circle
        cx="6"
        cy="6"
        r="2.6"
        fill={STATUS_DOT_FILL[status]}
        data-world-map-legend-glyph-dot={status}
      />
    </svg>
  );
}

/**
 * 概览「资源状态」里的节点分布世界地图。
 *
 * 数据完全来自已缓存的 `useServers`（国家代码 + 状态），不额外请求接口；
 * SVG 路径与每个国家的质心由 `web/scripts/build-world-map.mjs` 在构建期生成。
 * 国家统计走 `worldNodeStats` 纯函数，组件只负责点阵、标记、tooltip 与跳转。
 *
 * 绘制层与探针页点阵地球统一：
 * - 陆地是 `<pattern>` 小圆点（3px 间距、0.8px 半径、--globe-dot 低透明度），
 *   海洋留白；节点数四档只调透明度，hover / focus 换成更深一档 pattern。
 * - 节点标记只表示最差状态：在线小蓝实心点，离线 / 异常红点，没有状态外环。
 *
 * 小地区（HK / SG / MO）的陆地轮廓可能只有一两个像素，所以标记半径按屏幕
 * 像素固定为 3–6px：用 ResizeObserver 量出 SVG 的实际宽度，再把像素半径
 * 换算回 viewBox 单位，390 下也不会缩成看不见的点。点阵间距同理按屏幕像素
 * 固定，缩放时不会糊成实心块。
 */
export default function WorldNodeMap({
  selectedIds,
  filtered,
}: {
  /** 概览级筛选的选中集合；四个 tab 共用。 */
  selectedIds: readonly string[];
  /** 是否真的缩小了范围；全选时展示全部服务器。 */
  filtered: boolean;
}) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const servers = useServers();
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [tip, setTip] = useState<TipState | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [mapWidth, setMapWidth] = useState(0);

  const stats = useMemo(() => {
    const source = servers.data ?? [];
    const selected = new Set(selectedIds);
    const scoped = filtered
      ? source.filter((server) => selected.has(server.id))
      : source;
    return worldNodeStats(
      scoped.map((server) => ({
        id: server.id,
        name: server.name,
        country_code: server.country_code,
        status: worldNodeStatus(server),
      })),
    );
  }, [servers.data, filtered, selectedIds]);

  const byCountry = useMemo(
    () => new Map(stats.map((stat) => [stat.country, stat])),
    [stats],
  );

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const syncWidth = () => {
      const width = svg.getBoundingClientRect().width;
      if (width > 0) {
        setMapWidth((previous) =>
          Math.abs(previous - width) < 0.5 ? previous : width,
        );
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  /** 屏幕 px → viewBox 单位；首帧宽度未知时先按 1 处理，量到后立即校正。 */
  const scale = mapWidth > 0 ? mapWidth / VIEW_WIDTH : 1;
  /** 点阵也按屏幕像素定义：3px 间距 / 0.8px 半径在 390 与 1440 下一致。 */
  const dotSpacing = DOT_SPACING_PX / scale;
  const dotRadius = DOT_RADIUS_PX / scale;

  /**
   * 390 下欧洲的 N 标签会挤在一起（DE / FR 质心只差几个屏幕像素）。
   * 按屏幕坐标做一次简单的下移避让；标签仍在圆点右侧，只是垂直错开 17px。
   */
  const labelOffsets = useMemo(() => {
    const placed: { x: number; y: number }[] = [];
    const offsets = new Map<string, number>();
    const labeled = stats
      .filter((stat) => stat.total >= 2 && COUNTRIES[stat.country])
      .sort(
        (a, b) =>
          COUNTRIES[a.country].c[1] - COUNTRIES[b.country].c[1],
      );
    for (const stat of labeled) {
      const [centroidX, centroidY] = COUNTRIES[stat.country].c;
      const radius = worldNodeMarkerRadius(stat.tier);
      const x = centroidX * scale + radius + MARKER_GAP_PX;
      let offset = 0;
      while (
        placed.some(
          (item) =>
            Math.abs(item.x - x) < 18 &&
            Math.abs(item.y - (centroidY * scale + offset)) < 14,
        )
      ) {
        offset += 17;
      }
      offsets.set(stat.country, offset);
      placed.push({ x, y: centroidY * scale + offset });
    }
    return offsets;
  }, [stats, scale]);

  const tipStat = tip ? byCountry.get(tip.country) : undefined;

  /** 本地化国家名；`Intl.DisplayNames` 失败或环境不支持时回落到 ISO2。 */
  function countryName(code: string): string {
    return countryDisplayName(code, locale) ?? code;
  }

  /** 外环语义的文字版：tooltip 里必须能读到最差状态。 */
  function statusLabel(status: WorldNodeStatus): string {
    return t(
      status === "offline"
        ? "overview.serverHealth.mapStatusOffline"
        : status === "abnormal"
          ? "overview.serverHealth.mapStatusAbnormal"
          : "overview.serverHealth.mapStatusOnline",
    );
  }

  function openCountry(country: string) {
    navigate(`/servers?country=${country}`);
  }

  function showTip(
    country: string,
    target: Element,
    clientX?: number,
    clientY?: number,
  ) {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const x = clientX ?? box.left + box.width / 2;
    const y = clientY ?? box.top + box.height / 2;
    // 最多 240px 宽的浮层，左右各留 120px，避免贴边被裁掉。
    const margin = Math.min(120, wrapRect.width / 2);
    const localX = Math.min(
      Math.max(x - wrapRect.left, margin),
      Math.max(margin, wrapRect.width - margin),
    );
    const localY = y - wrapRect.top;
    const below = localY < 104;
    setTip({
      country,
      x: localX,
      y: localY + (below ? 14 : -10),
      below,
    });
  }

  function onCountryEnter(
    event: MouseEvent<SVGGElement>,
    country: string,
  ) {
    setHovered(country);
    showTip(
      country,
      event.currentTarget,
      event.clientX,
      event.clientY,
    );
  }

  function onCountryLeave() {
    setHovered(null);
    setTip(null);
  }

  function onCountryFocus(
    event: FocusEvent<SVGPathElement>,
    country: string,
  ) {
    setFocused(country);
    const dot = event.currentTarget.parentElement?.querySelector(
      "[data-world-map-dot]",
    );
    showTip(country, dot ?? event.currentTarget);
  }

  function onCountryBlur() {
    setFocused(null);
    setTip(null);
  }

  function onCountryKeyDown(
    event: KeyboardEvent<SVGPathElement>,
    country: string,
  ) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openCountry(country);
  }

  // 香港 / 澳门 / 台湾悬停或聚焦时也描边 CN；普通国家只描自己。
  const outlineCountries = new Set<string>();
  if (hovered) outlineCountries.add(countryOutlineTarget(hovered));
  if (focused) outlineCountries.add(countryOutlineTarget(focused));

  return (
    <Card data-world-map>
      <CardHeader>
        <CardTitle>{t("overview.serverHealth.mapTitle")}</CardTitle>
      </CardHeader>
      <CardContent>
        <div
          ref={wrapRef}
          className="relative w-full"
          data-world-map-canvas
        >
          <svg
            ref={svgRef}
            viewBox={VIEW_BOX}
            className="block h-auto w-full"
            aria-label={t("overview.serverHealth.mapAria")}
            data-world-map-svg
          >
            {/* 陆地只由 pattern 填充，没有实心色块；海洋 = 卡片底色留白。 */}
            <defs>
              {DOT_PATTERNS.map((pattern) => (
                <pattern
                  key={pattern.id}
                  id={pattern.id}
                  width={dotSpacing}
                  height={dotSpacing}
                  patternUnits="userSpaceOnUse"
                  data-world-map-dot-pattern={pattern.id}
                  data-world-map-dot-alpha={pattern.alpha}
                >
                  <circle
                    cx={dotSpacing / 2}
                    cy={dotSpacing / 2}
                    r={dotRadius}
                    fill={DOT_COLOR}
                    // 亮色主题把同一组透明度整体加浓；暗色 strength = 1。
                    style={{
                      fillOpacity: `calc(${pattern.alpha} * var(--world-map-dot-strength, 1))`,
                    }}
                  />
                </pattern>
              ))}
            </defs>
            {Object.entries(COUNTRIES).map(([country, shape]) => {
              const stat = byCountry.get(country);
              if (!stat) {
                return (
                  <path
                    key={country}
                    d={shape.d}
                    fillRule="evenodd"
                    data-country={country}
                    data-tier="none"
                    fill={`url(#${dotPatternId("none", false)})`}
                    data-world-map-dot-pattern={dotPatternId("none", false)}
                    className="stroke-muted-foreground/15"
                    strokeWidth={0.5}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              }
              const active = hovered === country || focused === country;
              const radius = worldNodeMarkerRadius(stat.tier) / scale;
              const [centroidX, centroidY] = shape.c;
              const markerFill = STATUS_DOT_FILL[stat.worst];
              const patternId = dotPatternId(stat.tier, active);
              const dotAlpha = active
                ? TIER_HOVER_DOT_ALPHA[stat.tier]
                : TIER_DOT_ALPHA[stat.tier];
              const labelX = centroidX + radius + MARKER_GAP_PX / scale;
              const labelY =
                centroidY + (labelOffsets.get(country) ?? 0) / scale;
              const labelFontSize = MARKER_LABEL_PX / scale;
              const labelStrokeWidth = 2 / scale;
              return (
                <g
                  key={country}
                  data-world-map-country={country}
                  onMouseEnter={(event) => onCountryEnter(event, country)}
                  onMouseLeave={onCountryLeave}
                  onClick={() => openCountry(country)}
                >
                  {focused === country ? (
                    <path
                      d={shape.d}
                      fill="none"
                      data-world-map-focus-ring
                      className="stroke-focus-ring"
                      strokeWidth={4}
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                  ) : null}
                  <path
                    d={shape.d}
                    fillRule="evenodd"
                    data-country={country}
                    data-tier={String(stat.tier)}
                    data-worst={stat.worst}
                    data-total={String(stat.total)}
                    role="button"
                    tabIndex={0}
                    aria-label={t("overview.serverHealth.mapCountryAria", {
                      country: countryName(country),
                      total: stat.total,
                      online: stat.online,
                      offline: stat.offline,
                      abnormal: stat.abnormal,
                    })}
                    fill={`url(#${patternId})`}
                    data-world-map-dot-pattern={patternId}
                    data-world-map-dot-alpha={dotAlpha}
                    className={cn(
                      "cursor-pointer outline-none",
                      active ? "stroke-primary/60" : "stroke-muted-foreground/25",
                    )}
                    strokeWidth={active ? 1 : 0.5}
                    vectorEffect="non-scaling-stroke"
                    onKeyDown={(event) => onCountryKeyDown(event, country)}
                    onFocus={(event) => onCountryFocus(event, country)}
                    onBlur={onCountryBlur}
                  />
                  <g
                    data-world-map-marker={country}
                    data-world-map-status={stat.worst}
                    aria-hidden="true"
                  >
                    {/* 小圆点 = 这里有节点；颜色 = 最差状态（在线蓝 / 离线红）。 */}
                    <circle
                      data-world-map-dot
                      data-world-map-dot-status={stat.worst}
                      cx={centroidX}
                      cy={centroidY}
                      r={radius}
                      fill={markerFill}
                      className="stroke-card"
                      strokeWidth={MARKER_STROKE_PX}
                      vectorEffect="non-scaling-stroke"
                    />
                    {focused === country ? (
                      <circle
                        cx={centroidX}
                        cy={centroidY}
                        r={radius + MARKER_FOCUS_GAP_PX / scale}
                        className="fill-none stroke-focus-ring"
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    {stat.total >= 2 ? (
                      <text
                        data-world-map-count
                        x={labelX}
                        y={labelY}
                        fontSize={labelFontSize}
                        fill={markerFill}
                        className="font-medium"
                        stroke="var(--card)"
                        strokeWidth={labelStrokeWidth}
                        paintOrder="stroke"
                        dominantBaseline="central"
                        textAnchor="start"
                      >
                        {stat.total}
                      </text>
                    ) : null}
                  </g>
                </g>
              );
            })}
            {outlineCountries.has("CN") && COUNTRIES.CN ? (
              <path
                d={COUNTRIES.CN.d}
                fill="none"
                data-world-map-china-outline
                className="stroke-primary/60"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            ) : null}
          </svg>

          {tip && tipStat ? (
            <div
              role="tooltip"
              data-world-map-tooltip
              className={cn(
                "pointer-events-none absolute z-10 w-max max-w-[240px] -translate-x-1/2 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground shadow-lg/40",
                !tip.below && "-translate-y-full",
              )}
              style={{ left: tip.x, top: tip.y }}
            >
              <p className="text-xs font-medium">
                {countryName(tip.country)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t("overview.serverHealth.mapTooltipCount", {
                  total: tipStat.total,
                  online: tipStat.online,
                })}
              </p>
              <p
                data-world-map-tooltip-status
                className="mt-0.5 text-xs text-muted-foreground"
              >
                {t("overview.serverHealth.mapTooltipStatus", {
                  status: statusLabel(tipStat.worst),
                })}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {tipStat.topNames.join(" · ")}
              </p>
            </div>
          ) : null}
        </div>

        <div
          data-world-map-legend
          className="mt-2 flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 text-xs text-muted-foreground"
        >
          {/* 左段：档位只表示节点数，色块本身也是点阵（不是实心填充）。 */}
          <span
            data-world-map-legend-tiers
            className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1.5"
          >
            <span
              data-world-map-legend-tiers-title
              className="font-medium whitespace-nowrap"
            >
              {t("overview.serverHealth.mapLegendTiersTitle")}
            </span>
            {TIER_RANGES.map((range, tier) => (
              <span
                key={range}
                data-world-map-legend-tier={tier}
                className="inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <span
                  aria-hidden="true"
                  data-world-map-legend-tier-dots={tier}
                  data-world-map-legend-dot-alpha={TIER_DOT_ALPHA[tier]}
                  className="size-2.5 rounded-[2px]"
                  style={{
                    backgroundImage: `radial-gradient(circle, ${DOT_COLOR} ${DOT_RADIUS_PX}px, transparent ${DOT_RADIUS_PX + 0.15}px)`,
                    backgroundSize: `${DOT_SPACING_PX}px ${DOT_SPACING_PX}px`,
                    opacity: `calc(${TIER_DOT_ALPHA[tier]} * var(--world-map-dot-strength, 1))`,
                  }}
                />
                {range === "1"
                  ? t("overview.serverHealth.mapLegendTierOne", { range })
                  : t("overview.serverHealth.mapLegendTier", { range })}
              </span>
            ))}
          </span>
          <span
            aria-hidden="true"
            className="hidden h-3 w-px shrink-0 bg-border sm:inline-block"
          />
          {/* 右段：实心小圆点 = 有节点，颜色 = 最差状态。 */}
          <span
            data-world-map-legend-status
            className="inline-flex flex-wrap items-center gap-x-3 gap-y-1.5"
          >
            <span
              data-world-map-legend-online
              className="inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <StatusLegendGlyph status="online" />
              {t("overview.serverHealth.mapLegendOnline")}
            </span>
            <span
              data-world-map-legend-offline
              className="inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <StatusLegendGlyph status="offline" />
              {t("overview.serverHealth.mapLegendOffline")}
            </span>
            <span
              data-world-map-legend-abnormal
              className="inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <StatusLegendGlyph status="abnormal" />
              {t("overview.serverHealth.mapLegendAbnormal")}
            </span>
          </span>
          {stats.length === 0 ? (
            <span data-world-map-empty>
              {t("overview.serverHealth.mapEmpty")}
            </span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
