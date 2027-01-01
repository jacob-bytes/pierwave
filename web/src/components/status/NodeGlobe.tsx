import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { countryDisplayName } from "@/lib/country";
import {
  countryContinent,
  type ContinentCode,
} from "@/lib/countryContinents";
import {
  GLOBE_ARC_ALPHA,
  GLOBE_ARC_DASH_PERIOD_MS,
  GLOBE_ARC_DASH_PX,
  GLOBE_ARC_GAP_PX,
  GLOBE_ARC_STROKE_PX,
  GLOBE_DOT_CENTER_ALPHA,
  GLOBE_DOT_CENTER_ALPHA_DARK,
  GLOBE_DOT_EDGE_ALPHA,
  GLOBE_DOT_EDGE_ALPHA_DARK,
  GLOBE_AGGREGATE_BADGE_HEIGHT,
  GLOBE_AGGREGATE_FONT_PX,
  GLOBE_DOT_EDGE_SCALE,
  GLOBE_DRAG_RESUME_MS,
  GLOBE_FIBONACCI_CANDIDATES,
  GLOBE_FOCUS_DIM_ALPHA,
  GLOBE_FOCUS_MS,
  GLOBE_INERTIA_DECAY,
  GLOBE_INERTIA_MAX_MS,
  GLOBE_INERTIA_MIN_SPEED,
  GLOBE_INERTIA_WINDOW_MS,
  GLOBE_LIGHT_STRENGTH,
  GLOBE_MARKER_COLLISION_DISTANCE,
  GLOBE_MARKER_COLLISION_MAX_OFFSET,
  GLOBE_MARKER_EDGE_SCALE,
  GLOBE_MARKER_LIMB_COS,
  GLOBE_NODE_MAX_RADIUS,
  GLOBE_NODE_MIN_RADIUS,
  GLOBE_PITCH_LIMIT_DEG,
  GLOBE_ROTATION_SPEED,
  GLOBE_SWAY_AMPLITUDE_DEG,
  GLOBE_SWAY_PERIOD_MS,
  GLOBE_SWAY_SPAN_DEG,
  GLOBE_TILT_DEG,
  advanceGlobeRotation,
  advanceGlobeSwayPhase,
  clampGlobePitch,
  globeArcDashOffset,
  globeArcSamples,
  globeCountryCentroid,
  globeCountryColorTable,
  globeCountryNodes,
  globeDiscOffset,
  globeDotAlpha,
  globeDotSize,
  globeDragPitch,
  globeDragRotation,
  globeEaseOut,
  globeFibonacciLandSamples,
  globeFacingView,
  globeInertiaStep,
  globeInitialView,
  globeLightFactor,
  globeMarkerCollisionOffsets,
  globeMarkerDepthAlpha,
  globeMarkerDepthScale,
  globeMarkerDepthSquash,
  globeMarkerLimbFade,
  globeMarkerStyle,
  globeMasterArcTargets,
  globeRadialFalloff,
  globeRotationVelocity,
  globeSwayPhaseFor,
  globeSwayRotation,
  globeTweenRotation,
  normalizeGlobeRotation,
  projectGlobePoint,
  type GlobeCountryAtlas,
  type GlobeCountryNode,
  type GlobeCountryStatus,
  type GlobeInertiaState,
  type GlobeMarkerStyle,
  type GlobeRotationSample,
} from "@/lib/globeProjection";
import { useI18n } from "@/i18n";
import { usePrefersReducedMotion } from "@/lib/usePrefersReducedMotion";
import worldMapPaths from "@/lib/worldMapPaths.json";
import { cn } from "@/lib/utils";

/**
 * 状态页头部的可旋转点阵地球。
 *
 * 视觉是「Fibonacci 球面点阵 + 三态节点」：
 * 1. 陆地点阵是中性的地形底纹：22,000 个等面积 Fibonacci 候选点均匀铺满
 *    球面，再用国家图集筛掉海洋（约 6,800 个点）。等面积取点意味着极点附近
 *    不会像经纬网格那样加密，也不会出现同心条纹 / 摩尔纹；海洋完全留白。
 *    暗色点是浅灰蓝、透明度 0.5–0.9（球心高、球缘低），亮色点是 slate、
 *    0.25–0.7；点半径同步随到球心距离收到 0.55。
 * 2. 球体：亮色保持上一版左上 35%/28% 的明暗球；暗色球底提亮一档，并在
 *    左上弧加一圈很淡的蓝色边缘光（环状 mask 只保留最外圈的一段弧，不是
 *    均匀描边）。落影仍是 `0 24px 40px -24px` 的柔和投影。
 * 3. 节点只有三种状态形态，不再用红边表示异常：
 *    - 全部在线：实心点 7px（亮色绿 / 暗色品牌蓝，见 --globe-marker-online）；
 *    - 部分离线（含降级 / 部分在线）：空心圈 9px + 1.5px 描边（亮色琥珀 /
 *      暗色品牌蓝，见 --globe-marker-partial）；
 *    - 全部离线：红色实心点 7px（全图唯一红，也只有它有 2.4s 的淡呼吸脉冲；
 *      reduced-motion 下关闭）。
 *    聚合点只额外挂一个 10px 数字徽标，单点不写数字；悬停仍显示名称 / 延迟 /
 *    状态与最多 3 个节点。靠近球缘的标记按 cos 角缩小并淡出：cos < 0.25 后
 *    线性降到 0，不会出现被画布硬裁的半截点。
 *    屏幕空间距离过近的标记沿两心连线的垂直方向轻推（每点 ≤10px），
 *    绘制与命中共用同一份落点，偏移后仍然可点击 / 悬停。
 * 4. 球轴固定倾斜 18°，北半球略朝观众；待机自转有两种模式：
 *    - 节点经度跨度 ≥120°：0.08 rad/s 整圈自转；
 *    - 跨度 <120°：以节点质心为中心左右摆动 ±35°（24s 一个周期），
 *      初始视角正好落在质心上（典型东亚节点约东经 115° / 北纬 20°）。
 *    俯仰用 `lat − 18°` 抵消固定轴倾角。
 * 5. 球下方另有一层淡椭圆落影（模糊 24px、透明度约 0.1），绝对定位，
 *    不改变页头高度。
 *
 * 点阵透明度与点半径都由 `globeRadialFalloff` / `globeDotSize` /
 * `globeLightFactor` / `globeDotAlpha` 计算，不在组件里另写一套曲线；标记
 * 的深度衰减 / 球缘淡出也走 `globeMarkerDepth*` / `globeMarkerLimbFade`。
 *
 * 交互：
 * - 指针进入球面即暂停自转，移出后恢复；
 * - 拖拽旋转：水平 0.55°/px、垂直 0.35°/px 且俯仰限制在 ±35°；拖动期间
 *   暂停，松手按最后 100ms 的角速度进入惯性（0.94/帧衰减、最长 600ms），
 *   松手 3 秒后才恢复自转；仍在悬停 / 大洲 chip 聚焦时继续暂停；
 * - 大洲 chip 悬停 / 键盘聚焦：600ms ease-out 把该大洲的加权中心转到正面，
 *   暂停自转，并把其它大洲的点阵 / 节点压暗到 0.45；失焦后恢复。
 *   拖动期间 chip 聚焦不生效（拖动优先）；
 * - `prefers-reduced-motion` 下不自动旋转、不播呼吸脉冲，聚焦直接就位，
 *   仍可拖拽。
 *
 * 生命周期由这一层负责：rAF 自转 / 摆动、首帧面向节点质心、
 * IntersectionObserver / `document.hidden` 时暂停、DPR 上限 2、卸载时清理
 * observer / 自转 / 补间 / 恢复计时器 / 指针捕获。主题变化只重读一次计算
 * 样式，不在每一帧调用 `getComputedStyle`。
 */
/** 国家路径的形状；与 `worldMapPaths.json` 的生成脚本一致。 */
interface CountryShape {
  d: string;
  c: [number, number];
}

const COUNTRIES = worldMapPaths as unknown as Record<string, CountryShape>;

/**
 * 国家图集的栅格尺寸：1440×720 下 1.5° ≈ 6px，国界线上的 1px 混色
 * 不会污染采样点；只需构建一次。
 */
const ATLAS_WIDTH = 1440;
const ATLAS_HEIGHT = 720;
/** 归属判定在 5×5 邻域里多数表决，抗锯齿混色不会把点判到邻国。 */
const ATLAS_SAMPLE_RADIUS = 2;
/** 透明度分桶数：20 桶时暗色 0.5 / 0.9、亮色 0.25 / 0.7 都能精确落到 globalAlpha。 */
const DOT_ALPHA_BUCKETS = 20;
/** 圆点半径相对球直径的比例（CSS px）；中心实、边缘小。 */
const DOT_RADIUS_RATIO = 0.0032;
/** 小屏上下限，避免小地球上的点阵糊成一片。 */
const DOT_RADIUS_MIN = 0.9;
/** 悬停命中半径在节点半径之外多给 6px，小点也容易指到。 */
const NODE_HIT_SLOP = 6;
/** 旋转时每 180ms 重新判定一次悬停，不让 tooltip 停在已经转走的国家上。 */
const HOVER_RECHECK_MS = 180;
/**
 * tooltip 与 disc 左右边缘至少留出的距离（tooltip 最宽 220px，半宽 110px
 * 再加 1px 边框），避免贴边时溢出页面造成横向滚动。
 */
const TOOLTIP_EDGE_INSET = 112;
/** 国家和颜色的映射只算一次：ISO2 升序保证同一份地图每次颜色一致。 */
const COUNTRY_CODES = Object.keys(COUNTRIES).sort();
const COUNTRY_COLOR_TABLE = globeCountryColorTable(COUNTRY_CODES);
const COUNTRY_INDEX_BY_CODE = new Map(
  COUNTRY_COLOR_TABLE.map((entry) => [entry.country, entry.index] as const),
);

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
/** 摆动幅度（弧度）；中心 + 幅度 × sin(相位) = 自转角。 */
const SWAY_AMPLITUDE_RAD = GLOBE_SWAY_AMPLITUDE_DEG * DEG;

let countryAtlasCache: GlobeCountryAtlas | null | undefined;

/**
 * 一次构建、模块级缓存：Fibonacci 球面取点 + 国家归属的读数。
 *
 * 旧版用 1.5° 经纬网格采样；极点附近点会挤成一圈、出现同心条纹。现在改成
 * 等面积 Fibonacci 螺旋：候选点均匀铺满球面，再用国家图集筛掉海洋，点密度
 * 处处一致，海面完全留白。
 */
interface GlobeCountryColoring {
  /** 与 `samples` 等长的国家索引；筛选后不会再出现 -1。 */
  indices: Int16Array;
  countries: readonly string[];
  /** 构建图集 + 球面取点 + 归属计算的总耗时（毫秒）。 */
  ms: number;
  /** 至少归到一个国家的陆地点数量。 */
  assigned: number;
  /** 筛完陆地的等面积点。 */
  samples: readonly { lon: number; lat: number }[];
  /** Fibonacci 候选点数量（含海洋）。 */
  candidates: number;
}

let countryColoringCache: GlobeCountryColoring | null = null;

/** `performance.now()` 的安全包装：SSR / 老浏览器没有 performance。 */
function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : 0;
}

/**
 * 构建国家图集：每个国家用 `globeCountryColorTable` 的唯一颜色填一次，
 * 再把整张图的 R 通道读出来。R = 0 是海洋，R = i + 1 是国家 i。
 */
function buildCountryAtlas(): GlobeCountryAtlas | null {
  if (typeof document === "undefined" || typeof Path2D === "undefined") {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_WIDTH;
  canvas.height = ATLAS_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.scale(ATLAS_WIDTH / 1000, ATLAS_HEIGHT / 500);
  for (const entry of COUNTRY_COLOR_TABLE) {
    const shape = COUNTRIES[entry.country];
    if (!shape) continue;
    ctx.fillStyle = entry.color;
    ctx.fill(new Path2D(shape.d), "evenodd");
  }

  const { data } = ctx.getImageData(0, 0, ATLAS_WIDTH, ATLAS_HEIGHT);
  const red = new Uint8Array(ATLAS_WIDTH * ATLAS_HEIGHT);
  for (let index = 0; index < red.length; index += 1) {
    red[index] = data[index * 4];
  }
  return {
    width: ATLAS_WIDTH,
    height: ATLAS_HEIGHT,
    red,
    countries: COUNTRY_COLOR_TABLE.map((entry) => entry.country),
  };
}

/** 图集只栅格化一次；没有 canvas / Path2D 时返回 null。 */
function countryAtlas(): GlobeCountryAtlas | null {
  if (countryAtlasCache === undefined) countryAtlasCache = buildCountryAtlas();
  return countryAtlasCache;
}

/**
 * Fibonacci 取点 + 图集筛陆地 + 国家归属；模块级只算一次。
 *
 * 耗时包含「离屏图集绘制 + 23400 个等面积点 + 邻域表决」。旧版每帧 7000 个
 * 1.5° 网格点，这里约 6800 个，每帧投影成本没有明显变化。
 */
function landCountryColoring(): GlobeCountryColoring {
  if (countryColoringCache) return countryColoringCache;
  const started = nowMs();
  const atlas = countryAtlas();
  if (!atlas) {
    countryColoringCache = {
      indices: new Int16Array(0),
      countries: [],
      ms: 0,
      assigned: 0,
      samples: [],
      candidates: 0,
    };
    return countryColoringCache;
  }
  const sampling = globeFibonacciLandSamples(
    GLOBE_FIBONACCI_CANDIDATES,
    atlas,
    ATLAS_SAMPLE_RADIUS,
  );
  countryColoringCache = {
    indices: sampling.countryIndices,
    countries: atlas.countries,
    ms: Math.max(0, nowMs() - started),
    assigned: sampling.samples.length,
    samples: sampling.samples,
    candidates: sampling.candidates,
  };
  return countryColoringCache;
}

interface GlobeColors {
  /** 陆地中性点阵；暗色是浅色低透明度，亮色是深 slate。 */
  dot: string | null;
  /** 当前主题的点阵透明度区间：暗色 0.5–0.9、亮色 0.25–0.7。 */
  dotCenterAlpha: number;
  dotEdgeAlpha: number;
  /** 在线实心点：亮色绿 / 暗色品牌蓝。 */
  markerOnline: string | null;
  /** 部分离线空心圈：亮色琥珀 / 暗色品牌蓝。 */
  markerPartial: string | null;
  /** 空心圈与数字徽标的底（亮色白 / 暗色球面深底）。 */
  markerFill: string | null;
  markerStroke: string | null;
  /** 聚合数字的墨色。 */
  markerInk: string | null;
  /** 标记外那圈 0.15 透明度的贴面底圈。 */
  markerHalo: string | null;
  /** 含离线聚合的红描边 / 离线单点的实心红；降级永远不用它。 */
  abnormal: string | null;
  /** 主控连线（数据）：保持品牌蓝；缺失时回退到在线标记色。 */
  arc: string | null;
}

/** 读取数值型 CSS 变量；缺失 / 非法时用常量兜底。 */
function readNumber(
  style: CSSStyleDeclaration,
  name: string,
  fallback: number,
): number {
  const raw = style.getPropertyValue(name).trim();
  if (raw.length === 0) return fallback;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 读取当前主题下的 CSS 变量（一次性）。
 *
 * 变量在 `index.css` 里成对定义：`--globe-dot` 是中性陆地点阵，
 * `--globe-dot-center-alpha` / `--globe-dot-edge-alpha` 是透明度区间；
 * `--globe-marker-fill` / `--globe-marker-stroke` / `--globe-marker-ink`
 * 是白底细边的标记；`--globe-marker-halo` 是贴面底圈；
 * `--globe-marker-abnormal` 是含离线标记的红描边 / 离线实心。缺颜色时返回
 * null，对应图层直接不画，不在组件里写死颜色。
 */
function readGlobeColors(): GlobeColors {
  if (typeof document === "undefined") {
    return {
      dot: null,
      dotCenterAlpha: GLOBE_DOT_CENTER_ALPHA,
      dotEdgeAlpha: GLOBE_DOT_EDGE_ALPHA,
      markerOnline: null,
      markerPartial: null,
      markerFill: null,
      markerStroke: null,
      markerInk: null,
      markerHalo: null,
      abnormal: null,
      arc: null,
    };
  }
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => {
    const value = style.getPropertyValue(name).trim();
    return value.length > 0 ? value : null;
  };
  return {
    dot: read("--globe-dot"),
    dotCenterAlpha: readNumber(
      style,
      "--globe-dot-center-alpha",
      GLOBE_DOT_CENTER_ALPHA,
    ),
    dotEdgeAlpha: readNumber(
      style,
      "--globe-dot-edge-alpha",
      GLOBE_DOT_EDGE_ALPHA,
    ),
    markerOnline: read("--globe-marker-online"),
    markerPartial: read("--globe-marker-partial"),
    markerFill: read("--globe-marker-fill"),
    markerStroke: read("--globe-marker-stroke"),
    markerInk: read("--globe-marker-ink"),
    markerHalo: read("--globe-marker-halo"),
    abnormal: read("--globe-marker-abnormal"),
    arc: read("--globe-arc") ?? read("--globe-marker-online"),
  };
}

/** 拖拽的瞬时状态：存在 ref 里，数据 20 秒一刷重建 effect 时不丢。 */
interface GlobeDragState {
  active: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  startRotation: number;
  startPitch: number;
}

/**
 * 大洲 chip 悬停 / 聚焦传给地球的目标。
 *
 * 经度 / 纬度已经由 `continentFocusTarget` 按节点数加权算好；地球只负责
 * 在 600ms 内把这一点转到正面，并压暗其它大洲。
 */
export interface GlobeFocus {
  continent: ContinentCode;
  lon: number;
  lat: number;
}

/** 聚焦补间：从当前视角转到目标视角，`startMs` 是 performance.now()。 */
interface GlobeFocusTween {
  fromRotation: number;
  toRotation: number;
  fromPitch: number;
  toPitch: number;
  startMs: number;
}

/** 三档状态在悬停 tooltip 里的文字；颜色仍只来自 token。 */
const STATUS_LABEL_KEY: Record<GlobeCountryStatus, string> = {
  online: "publicStatus.hero.globeStatusOnline",
  // 国家聚合里的 partial 可能是「有离线」也可能是「只有降级」，统一叫部分异常。
  partial: "publicStatus.hero.globeStatusPartial",
  offline: "publicStatus.hero.globeStatusOffline",
};
/** 单台节点行里的 partial 只可能是「心跳在线但 Xray 停了」= 降级。 */
const NODE_STATUS_LABEL_KEY: Record<GlobeCountryStatus, string> = {
  online: "publicStatus.hero.globeStatusOnline",
  partial: "publicStatus.hero.globeStatusDegraded",
  offline: "publicStatus.hero.globeStatusOffline",
};
/** 状态 Badge 里的标记形状：实心、空心、红点。 */
const STATUS_MARK_CLASS: Record<GlobeCountryStatus, string> = {
  online: "globe-mark globe-mark-online",
  partial: "globe-mark globe-mark-partial",
  offline: "globe-mark globe-mark-offline",
};
const STATUS_BADGE_CLASS: Record<GlobeCountryStatus, string> = {
  online: "border-border bg-muted/30 text-foreground",
  partial: "border-border bg-muted/30 text-foreground",
  offline: "border-destructive/30 bg-destructive/10 text-destructive",
};

/** 悬停中的国家；坐标相对 disc 左上角，tooltip 直接按它定位。 */
interface GlobeTip {
  country: string;
  status: GlobeCountryStatus;
  total: number;
  online: number;
  offline: number;
  nodes: GlobeCountryNode["topNodes"];
  x: number;
  y: number;
}

/**
 * 一帧内一个标记的最终落点（CSS px，相对 disc 中心）。
 *
 * 投影 + 深度缩放 + 碰撞位移都在这里落定；绘制与命中检测共用同一份，
 * 偏移后数字不会互相压住，鼠标也仍然能指到被推开的标记。
 */
interface GlobeMarkerLayout {
  node: GlobeCountryNode;
  /** 相对 disc 中心的最终位置（已含碰撞位移）。 */
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
  alpha: number;
  style: GlobeMarkerStyle;
  /** 碰撞位移量（CSS px）；0 = 没被推开。 */
  offset: number;
}

export interface NodeGlobeProps {
  /** 公开页的节点列表；只读取 id / 名称 / 国家代码 / 状态 / 延迟。 */
  servers: readonly {
    id: string;
    name?: string;
    country_code?: string | null;
    online: boolean;
    /** 心跳在线但 Xray 未运行 = 降级（空心圈）。 */
    xray_running?: boolean | null;
    /** 悬停卡片里的延迟；缺失 / 失败为 null。 */
    latency_ms?: number | null;
  }[];
  /** 大洲 chip 悬停 / 聚焦的目标；null = 没有联动。 */
  focus?: GlobeFocus | null;
  /**
   * 主控所在国家/地区（ISO2）；只有公开且后端配置了才非空。
   *
   * 非空时从该国质心向每个**全部在线**的国家画极细虚线弧；空 / null
   * 时完全不画，保持原页面。离线 / 降级国家不画线。
   */
  masterCountry?: string | null;
  className?: string;
}

export function NodeGlobe({
  servers,
  focus = null,
  masterCountry = null,
  className,
}: NodeGlobeProps) {
  const { t, locale } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<HTMLDivElement>(null);
  /** 跨 effect 重建保留旋转 / 俯仰，数据 20 秒一刷不会把地球「拨回去」。 */
  const rotationRef = useRef(0);
  const pitchRef = useRef(0);
  /** 用户拖过之后，首帧朝向不再覆盖视角。 */
  const hasDraggedRef = useRef(false);
  /** 首帧是否已按「节点最多的大洲」落位；数据刷新时不再拨回去。 */
  const positionedRef = useRef(false);
  const dragRef = useRef<GlobeDragState>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startRotation: 0,
    startPitch: 0,
  });
  /** 拖拽 / 惯性 / 大洲聚焦期间暂停自转；ref 给 rAF 与 observer 读。 */
  const autoPausedRef = useRef(false);
  /** 当前 chip 聚焦目标；draw 的变暗与补间都读它。 */
  const focusRef = useRef<GlobeFocus | null>(null);
  /** 上一次应用的目标 key，避免同一目标重复起补间。 */
  const focusKeyRef = useRef<string | null>(null);
  /** 600ms ease-out 补间；null = 不在补间。 */
  const tweenRef = useRef<GlobeFocusTween | null>(null);
  /** 松手惯性；null = 没有惯性。 */
  const inertiaRef = useRef<GlobeInertiaState | null>(null);
  /** 最后 100ms 的指针旋转采样；松手时算角速度。 */
  const dragSamplesRef = useRef<GlobeRotationSample[]>([]);
  /** 最新一次 effect 里的聚焦切换函数；props 变化时由独立 effect 调用。 */
  const applyFocusRef = useRef<(next: GlobeFocus | null) => void>(() => {});
  const reducedMotion = usePrefersReducedMotion();
  const [tip, setTip] = useState<GlobeTip | null>(null);
  const [dragging, setDragging] = useState(false);
  const [autoPaused, setAutoPaused] = useState(false);
  const [hovering, setHovering] = useState(false);

  const nodes = useMemo(() => globeCountryNodes(servers), [servers]);
  // 初始视角对准节点质心（不是节点最多的国家）；跨度 < 120° 时改用摆动。
  const initialView = useMemo(() => globeInitialView(nodes), [nodes]);
  // 主控连线：目标国家只算一次；master 为空 / 未公开时数组为空，完全不画。
  const masterCentroid = useMemo(
    () => globeCountryCentroid(masterCountry),
    [masterCountry],
  );
  const arcTargets = useMemo(
    () => globeMasterArcTargets(nodes, masterCountry),
    [masterCountry, nodes],
  );
  const spinMode = initialView.mode;
  // 模块级缓存：首帧构建图集 + Fibonacci 取点 + 标注国家。
  const coloring = landCountryColoring();
  const samples = coloring.samples;
  const statusCounts = useMemo(() => {
    const counts: Record<GlobeCountryStatus, number> = {
      online: 0,
      partial: 0,
      offline: 0,
    };
    for (const node of nodes) counts[node.status] += 1;
    return counts;
  }, [nodes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const disc = discRef.current;
    const root = globeRef.current;
    if (!canvas || !disc) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // 一帧内反复读写的小状态集中在一个对象里：rAF / observer / 指针回调改它，
    // 不触发 React 重渲染（linter 也不会把闭包变量误判成 render 变量）。
    const runtime = {
      colors: readGlobeColors(),
      cssSize: 0,
      dpr: 1,
      visible: true,
      running: false,
      disposed: false,
      raf: 0,
      /** 拖拽时的一次性重绘（pointermove 合并到下一帧）。 */
      drawRaf: 0,
      lastTime: 0,
      /** 聚焦补间 / 惯性的独立 rAF；自转循环暂停时它继续画。 */
      motionRaf: 0,
      /** 惯性帧的时间基准；0 = 下一帧只落定 dt。 */
      motionLastTime: 0,
      /** 指针是否停在球面上；悬停期间不自转。 */
      hovering: false,
      /** 松手后 3 秒的恢复计时器；0 = 没有挂起。 */
      resumeTimer: 0,
      /** 拖拽松手的时间戳；`GLOBE_DRAG_RESUME_MS` 之后才允许恢复。 */
      resumeAt: 0,
      /** 最近一次指针位置（client 坐标）；离开球面后为 null。 */
      pointer: null as { x: number; y: number } | null,
      /** 上一次重新判定悬停的时间，旋转时按 `HOVER_RECHECK_MS` 节流。 */
      hoverCheckedAt: 0,
      /** 摆动相位（弧度）；只在 `spinMode === "sway"` 时使用。 */
      swayPhase: 0,
      /** 恢复自转时是否需要从当前视角反解相位（避免跳回中心）。 */
      swaySync: true,
      /** 最近一帧的标记落点（含碰撞位移）；命中检测直接读它。 */
      markers: [] as GlobeMarkerLayout[],
      /** 最近一帧被碰撞推开的标记数，写到 dataset 供验收脚本读取。 */
      collisions: 0,
      /** 最近一帧实际画出的主控连线数（两端都在前半球）。 */
      arcsDrawn: 0,
    };
    const drag = dragRef.current;

    const sampleCountries = coloring.indices;
    // 图集索引 → 大洲。点阵本身是中性色，图集只用来做「聚焦时压暗其它大洲」；
    // 不再按国家状态给整片陆地上色。只在 effect 里算一次，draw 每帧只做比较。
    const continentByIndex = coloring.countries.map((country) =>
      countryContinent(country),
    );
    const tiltRad = () => (GLOBE_TILT_DEG + pitchRef.current) * DEG;

    /**
     * 命中判定：读最近一帧的标记落点（含碰撞位移），返回离指针最近、
     * 且在标记半径 + 6px 内的国家。绘制与命中共用同一份坐标。
     */
    const hitTest = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      let best: { node: GlobeCountryNode; x: number; y: number } | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      const halfWidth = rect.width / 2;
      const halfHeight = rect.height / 2;
      for (const marker of runtime.markers) {
        const reachX = marker.radiusX;
        const reachY = marker.radiusY;
        const markerClientX = centerX + marker.centerX;
        const markerClientY = centerY + marker.centerY;
        const dx = Math.abs(clientX - markerClientX);
        const dy = Math.abs(clientY - markerClientY);
        // 椭圆标记：按长短轴归一化后再比距离，窄球缘标记也能指到。
        const normalized = Math.hypot(
          dx / Math.max(1, reachX + NODE_HIT_SLOP),
          dy / Math.max(1, reachY + NODE_HIT_SLOP),
        );
        const distance = Math.hypot(dx, dy);
        if (normalized <= 1 && distance < bestDistance) {
          // tooltip 用相对 disc 左上角的坐标，不是 client 坐标。
          best = {
            node: marker.node,
            x: halfWidth + marker.centerX,
            y: halfHeight + marker.centerY,
          };
          bestDistance = distance;
        }
      }
      return best;
    };

    const clampLeft = (x: number) => {
      const size = canvas.getBoundingClientRect().width;
      const inset = Math.min(TOOLTIP_EDGE_INSET, size / 2);
      return Math.min(Math.max(x, inset), size - inset);
    };

    /** 指针所在的节点 → tooltip；同一国家同一位置不重复 setState。 */
    const updateHover = () => {
      const pointer = runtime.pointer;
      if (!pointer || drag.active) {
        if (drag.active) setTip(null);
        return;
      }
      const hit = hitTest(pointer.x, pointer.y);
      const next: GlobeTip | null = hit
        ? {
            country: hit.node.country,
            status: hit.node.status,
            total: hit.node.total,
            online: hit.node.online,
            offline: hit.node.offline,
            nodes: hit.node.topNodes,
            x: clampLeft(hit.x),
            y: hit.y,
          }
        : null;
      setTip((previous) => {
        if (previous === null && next === null) return previous;
        if (
          previous &&
          next &&
          previous.country === next.country &&
          Math.round(previous.x) === Math.round(next.x) &&
          Math.round(previous.y) === Math.round(next.y)
        ) {
          return previous;
        }
        return next;
      });
    };

    /** 把当前旋转 / 俯仰写到 data 属性上，验收脚本与截图脚本直接读。 */
    const publishView = () => {
      if (!root) return;
      const rotationDegrees =
        Math.round(
          normalizeGlobeRotation(rotationRef.current) / DEG,
        ) % 360;
      const rotationValue = String(rotationDegrees);
      if (root.dataset.globeRotation !== rotationValue) {
        root.dataset.globeRotation = rotationValue;
      }
      const pitchValue = String(Math.round(pitchRef.current * 10) / 10);
      if (root.dataset.globePitch !== pitchValue) {
        root.dataset.globePitch = pitchValue;
      }
      // 补间 / 惯性状态给验收脚本读：不靠计时器猜「是否还在动」。
      const tweenValue = tweenRef.current ? "true" : "false";
      if (root.dataset.globeTween !== tweenValue) {
        root.dataset.globeTween = tweenValue;
      }
      const inertiaValue = inertiaRef.current ? "true" : "false";
      if (root.dataset.globeInertia !== inertiaValue) {
        root.dataset.globeInertia = inertiaValue;
      }
      const velocityValue = String(
        Math.round((inertiaRef.current?.velocityRadPerSec ?? 0) * 1000) / 1000,
      );
      if (root.dataset.globeInertiaVelocity !== velocityValue) {
        root.dataset.globeInertiaVelocity = velocityValue;
      }
      // 摆动相位 / 碰撞计数给验收脚本读：不靠像素猜「是否在摆 / 推开了几个」。
      const swayValue =
        spinMode === "sway"
          ? String(Math.round((runtime.swayPhase / DEG) * 10) / 10)
          : "";
      if (root.dataset.globeSwayPhase !== swayValue) {
        root.dataset.globeSwayPhase = swayValue;
      }
      const collisionValue = String(runtime.collisions);
      if (root.dataset.globeMarkerCollisions !== collisionValue) {
        root.dataset.globeMarkerCollisions = collisionValue;
      }
    };

    const draw = () => {
      if (runtime.cssSize <= 0) return;
      const pixelWidth = canvas.width;
      const pixelHeight = canvas.height;
      const cx = pixelWidth / 2;
      const cy = pixelHeight / 2;
      // 留 1 个设备像素给球缘，圆不会被画布边缘切掉。
      const radius = Math.max(0, Math.min(pixelWidth, pixelHeight) / 2 - 1);
      const cssCenter = runtime.cssSize / 2;
      const cssRadius = Math.max(0, runtime.cssSize / 2 - 1);
      const rotation = rotationRef.current;
      const tilt = tiltRad();
      publishView();

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);

      // chip 聚焦时：只有该大洲保持正常透明度，其它大洲 ×0.45。拖动期间
      // 聚焦不生效（拖动优先），所以 `drag.active` 为真时整张球恢复原亮度。
      const focusContinent = focusRef.current?.continent ?? null;
      const dimActive = focusContinent !== null && !drag.active;
      const dimFor = (countryIndex: number): number => {
        if (!dimActive) return 1;
        const continent =
          countryIndex >= 0
            ? (continentByIndex[countryIndex] ?? "OTHER")
            : null;
        return continent === focusContinent ? 1 : GLOBE_FOCUS_DIM_ALPHA;
      };

      // 陆地点阵：中性色，球心 0.7 / 球缘 0.25；半径与透明度随到球心距离
      // 余弦衰减，再叠一层左上 → 右下的极轻明暗。按透明度分桶，每桶一次 fill。
      if (samples.length > 0) {
        const baseDotRadius =
          Math.max(DOT_RADIUS_MIN, runtime.cssSize * DOT_RADIUS_RATIO) *
          runtime.dpr;
        const buckets = Array.from(
          { length: DOT_ALPHA_BUCKETS },
          () => new Path2D(),
        );
        for (let index = 0; index < samples.length; index += 1) {
          const sample = samples[index];
          const point = projectGlobePoint(sample.lon, sample.lat, rotation, tilt);
          const offset = globeDiscOffset(point, radius);
          if (!offset) continue;
          const countryIndex =
            index < sampleCountries.length ? sampleCountries[index] : -1;
          const falloff = globeRadialFalloff(offset.x, offset.y, radius);
          if (falloff <= 0) continue;
          const alpha =
            globeDotAlpha(
              offset.x,
              offset.y,
              radius,
              runtime.colors.dotCenterAlpha,
              runtime.colors.dotEdgeAlpha,
            ) * dimFor(countryIndex);
          if (alpha <= 0.002) continue;
          const bucket = Math.min(
            DOT_ALPHA_BUCKETS - 1,
            Math.max(0, Math.ceil(alpha * DOT_ALPHA_BUCKETS) - 1),
          );
          const sx = cx + offset.x;
          const sy = cy + offset.y;
          const dotRadius = baseDotRadius * globeDotSize(falloff);
          const path = buckets[bucket];
          path.moveTo(sx + dotRadius, sy);
          path.arc(sx, sy, dotRadius, 0, TAU);
        }
        if (runtime.colors.dot) {
          ctx.fillStyle = runtime.colors.dot;
          for (let bucket = 0; bucket < DOT_ALPHA_BUCKETS; bucket += 1) {
            ctx.globalAlpha = (bucket + 1) / DOT_ALPHA_BUCKETS;
            ctx.fill(buckets[bucket]);
          }
        }
        ctx.globalAlpha = 1;
      }

      // 主控连线：从主控国家质心向每个**全部在线**的国家画极细虚线弧。
      // 画在点阵之上、标记之下，不遮挡标记；只保留前半球（投影 z > 0）的
      // 连续段，跨到背面的部分直接断开。master 为空 / 未公开 / 不在图上时
      // 完全不画。端点有一端在背面时跳过整条弧，避免出现「指向球背面」的残线。
      let arcsDrawn = 0;
      if (
        runtime.colors.arc &&
        masterCentroid &&
        arcTargets.length > 0
      ) {
        const masterPoint = projectGlobePoint(
          masterCentroid.lon,
          masterCentroid.lat,
          rotation,
          tilt,
        );
        if (masterPoint.visible) {
          const arcPath = new Path2D();
          for (const target of arcTargets) {
            const targetPoint = projectGlobePoint(
              target.lon,
              target.lat,
              rotation,
              tilt,
            );
            if (!targetPoint.visible) continue;
            const arcSamples = globeArcSamples(
              masterCentroid.lon,
              masterCentroid.lat,
              target.lon,
              target.lat,
            );
            let drawing = false;
            let visible = false;
            for (const sample of arcSamples) {
              const point = projectGlobePoint(
                sample.lon,
                sample.lat,
                rotation,
                tilt,
              );
              // 画布按设备像素绘制：这里必须用 cx/cy 与设备半径，
              // 不能用 CSS 尺寸，否则弧线会缩到左上角 1/4 区域。
              const offset = globeDiscOffset(point, radius);
              if (!offset) {
                drawing = false;
                continue;
              }
              const sx = cx + offset.x;
              const sy = cy + offset.y;
              if (!drawing) {
                arcPath.moveTo(sx, sy);
                drawing = true;
                visible = true;
              } else {
                arcPath.lineTo(sx, sy);
              }
            }
            if (visible) arcsDrawn += 1;
          }
          if (arcsDrawn > 0) {
            const dash = GLOBE_ARC_DASH_PX * runtime.dpr;
            const gap = GLOBE_ARC_GAP_PX * runtime.dpr;
            ctx.save();
            ctx.strokeStyle = runtime.colors.arc;
            ctx.lineWidth = GLOBE_ARC_STROKE_PX * runtime.dpr;
            ctx.globalAlpha = GLOBE_ARC_ALPHA;
            ctx.setLineDash([dash, gap]);
            ctx.lineDashOffset = reducedMotion
              ? 0
              : globeArcDashOffset(nowMs(), GLOBE_ARC_DASH_PERIOD_MS, dash, gap);
            ctx.stroke(arcPath);
            ctx.restore();
          }
        }
      }
      runtime.arcsDrawn = arcsDrawn;
      const arcsDrawnValue = String(arcsDrawn);
      if (
        root &&
        root.dataset.globeArcsDrawn !== arcsDrawnValue
      ) {
        root.dataset.globeArcsDrawn = arcsDrawnValue;
      }

      // 节点：一个国家 / 地区只画一盏灯，只有三种状态形态：
      // - 全部在线 → 实心点 7px（亮绿 / 暗蓝）；
      // - 部分离线 / 降级 → 空心圈 9px + 1.5px 描边（亮琥珀 / 暗蓝）；
      // - 全部离线 → 红色实心点 7px（唯一有呼吸脉冲的标记）。
      // 聚合点（total > 1）只额外画一个 10px 数字徽标，单点不写数字。
      // 屏幕空间过近的标记先做碰撞位移（沿两心连线垂直方向轻推），再画；
      // 命中检测读同一份 `runtime.markers`，偏移后仍然可点。
      const placed: {
        node: GlobeCountryNode;
        offset: { x: number; y: number };
        radiusX: number;
        radiusY: number;
        alpha: number;
        style: GlobeMarkerStyle;
      }[] = [];
      for (const node of nodes) {
        const point = projectGlobePoint(node.lon, node.lat, rotation, tilt);
        const offset = globeDiscOffset(point, cssRadius);
        if (!offset) continue;
        const nodeIndex = COUNTRY_INDEX_BY_CODE.get(node.country);
        const nodeDim = nodeIndex === undefined ? 1 : dimFor(nodeIndex);
        const depth = Math.min(1, Math.max(0, point.z));
        const depthScale = globeMarkerDepthScale(depth);
        const depthAlpha = globeMarkerDepthAlpha(depth);
        const squash = globeMarkerDepthSquash(depth);
        // 球缘淡出：cos < 0.25 后线性收到 0；同时按深度缩小。
        const limbFade = globeMarkerLimbFade(depth);
        const style = globeMarkerStyle(node);
        const radiusX = style.radius * depthScale;
        const radiusY = radiusX * squash;
        const alpha = Math.min(
          1,
          nodeDim *
            depthAlpha *
            limbFade *
            (0.94 + 0.06 * globeLightFactor(offset.x, offset.y, cssRadius)),
        );
        if (alpha <= 0.01) continue;
        placed.push({ node, offset, radiusX, radiusY, alpha, style });
      }

      const collisionOffsets = globeMarkerCollisionOffsets(
        placed.map((item) => item.offset),
        GLOBE_MARKER_COLLISION_DISTANCE,
        GLOBE_MARKER_COLLISION_MAX_OFFSET,
      );
      let collisions = 0;
      runtime.markers = placed.map((item, index) => {
        const shift = collisionOffsets[index];
        if (shift.offset >= 0.5) collisions += 1;
        return {
          node: item.node,
          centerX: item.offset.x + shift.dx,
          centerY: item.offset.y + shift.dy,
          radiusX: item.radiusX,
          radiusY: item.radiusY,
          alpha: item.alpha,
          style: item.style,
          offset: shift.offset,
        };
      });
      runtime.collisions = collisions;

      // 红色离线点的呼吸脉冲：约 2.4s 一个周期，透明度 0.06–0.14、半径
      // 1.35–1.5 倍；其它标记完全静态。reduced-motion 下不画脉冲。
      const pulse = 0.5 + 0.5 * Math.sin((nowMs() / 1000) * (TAU / 2.4));
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const marker of runtime.markers) {
        const sx = (cssCenter + marker.centerX) * runtime.dpr;
        const sy = (cssCenter + marker.centerY) * runtime.dpr;
        const radiusX = marker.radiusX * runtime.dpr;
        const radiusY = marker.radiusY * runtime.dpr;
        const alpha = marker.alpha;
        const style = marker.style;

        if (style.shape === "offline" && !reducedMotion && runtime.colors.abnormal) {
          ctx.beginPath();
          ctx.arc(
            sx,
            sy,
            radiusX * (1.35 + 0.15 * pulse),
            0,
            TAU,
          );
          ctx.fillStyle = runtime.colors.abnormal;
          ctx.globalAlpha = alpha * (0.06 + 0.08 * pulse);
          ctx.fill();
          ctx.globalAlpha = 1;
        }

        // 填充：在线点 / 空心圈底 / 离线红点。
        const fill =
          style.fill === "blue"
            ? runtime.colors.markerOnline
            : style.fill === "red"
              ? runtime.colors.abnormal
              : runtime.colors.markerFill;
        if (fill) {
          ctx.beginPath();
          ctx.ellipse(sx, sy, radiusX, radiusY, 0, 0, TAU);
          ctx.fillStyle = fill;
          ctx.globalAlpha = alpha;
          ctx.fill();
          ctx.globalAlpha = 1;
        }

        // 只有部分离线的空心圈有描边：亮色琥珀 / 暗色品牌蓝。
        if (style.stroke === "blue" && runtime.colors.markerPartial) {
          ctx.beginPath();
          ctx.ellipse(sx, sy, radiusX, radiusY, 0, 0, TAU);
          ctx.strokeStyle = runtime.colors.markerPartial;
          ctx.lineWidth = style.strokeWidth * runtime.dpr;
          ctx.globalAlpha = alpha;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }

        // 聚合数字徽标：10px、贴在点右侧，单点不写数字。
        if (style.count > 0 && runtime.colors.markerFill) {
          const ink = runtime.colors.markerInk;
          const digits = String(style.count).length;
          const badgeWidth = 5 + digits * 5.6;
          const badgeHeight = GLOBE_AGGREGATE_BADGE_HEIGHT;
          const badgeCenterX = sx + radiusX + (2 + badgeWidth / 2) * runtime.dpr;
          const badgeCenterY = sy;
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(
              badgeCenterX - (badgeWidth / 2) * runtime.dpr,
              badgeCenterY - (badgeHeight / 2) * runtime.dpr,
              badgeWidth * runtime.dpr,
              badgeHeight * runtime.dpr,
              3 * runtime.dpr,
            );
          } else {
            ctx.rect(
              badgeCenterX - (badgeWidth / 2) * runtime.dpr,
              badgeCenterY - (badgeHeight / 2) * runtime.dpr,
              badgeWidth * runtime.dpr,
              badgeHeight * runtime.dpr,
            );
          }
          ctx.fillStyle = runtime.colors.markerFill;
          ctx.globalAlpha = Math.min(1, alpha + 0.08);
          ctx.fill();
          ctx.globalAlpha = 1;
          if (ink) {
            ctx.font = `600 ${GLOBE_AGGREGATE_FONT_PX * runtime.dpr}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
            ctx.fillStyle = ink;
            ctx.globalAlpha = Math.min(1, alpha + 0.12);
            ctx.fillText(
              String(style.count),
              badgeCenterX,
              badgeCenterY + 0.5 * runtime.dpr,
            );
            ctx.globalAlpha = 1;
          }
        }
      }
    };

    const frame = (time: number) => {
      runtime.raf = 0;
      if (!runtime.running || runtime.disposed) return;
      // 切回页签 / 停掉 observer 再恢复时 lastTime 是 0，这一帧只落定不推进，
      // 避免把暂停的几十秒一次性转完。
      if (runtime.lastTime === 0) runtime.lastTime = time;
      const deltaSeconds = Math.min(
        0.1,
        Math.max(0, (time - runtime.lastTime) / 1000),
      );
      runtime.lastTime = time;
      if (!drag.active && !autoPausedRef.current) {
        if (spinMode === "sway") {
          // 恢复时从当前视角反解相位，摆动从当前位置继续而不是跳回中心。
          if (runtime.swaySync) {
            runtime.swayPhase = globeSwayPhaseFor(
              rotationRef.current,
              initialView.rotationRad,
              SWAY_AMPLITUDE_RAD,
            );
            runtime.swaySync = false;
          }
          runtime.swayPhase = advanceGlobeSwayPhase(
            runtime.swayPhase,
            deltaSeconds,
          );
          rotationRef.current = globeSwayRotation(
            initialView.rotationRad,
            runtime.swayPhase,
            SWAY_AMPLITUDE_RAD,
          );
        } else {
          rotationRef.current = advanceGlobeRotation(
            rotationRef.current,
            deltaSeconds,
          );
        }
      }
      draw();
      // 球在转，指针不动也可能换到另一个国家：按固定间隔重新判定一次。
      if (runtime.pointer && time - runtime.hoverCheckedAt >= HOVER_RECHECK_MS) {
        runtime.hoverCheckedAt = time;
        updateHover();
      }
      if (runtime.running) runtime.raf = requestAnimationFrame(frame);
    };

    const stop = () => {
      runtime.running = false;
      runtime.lastTime = 0;
      if (runtime.raf !== 0) {
        cancelAnimationFrame(runtime.raf);
        runtime.raf = 0;
      }
    };

    const start = () => {
      if (
        runtime.disposed ||
        reducedMotion ||
        runtime.running ||
        !runtime.visible ||
        drag.active ||
        runtime.hovering ||
        autoPausedRef.current
      ) {
        return;
      }
      if (typeof document !== "undefined" && document.hidden) return;
      runtime.running = true;
      runtime.lastTime = 0;
      runtime.swaySync = true;
      runtime.raf = requestAnimationFrame(frame);
    };

    /** 拖拽中的一次性重绘：pointermove 每帧最多画一次，跟手且不空转。 */
    const requestDraw = () => {
      if (runtime.drawRaf !== 0 || runtime.disposed) return;
      runtime.drawRaf = requestAnimationFrame(() => {
        runtime.drawRaf = 0;
        if (runtime.disposed) return;
        draw();
      });
    };

    const measure = () => {
      const rect = disc.getBoundingClientRect();
      const nextSize = Math.max(0, Math.min(rect.width, rect.height));
      const nextDpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      if (Math.abs(nextSize - runtime.cssSize) < 0.5 && nextDpr === runtime.dpr) {
        return;
      }
      runtime.cssSize = nextSize;
      runtime.dpr = nextDpr;
      canvas.width = Math.max(1, Math.round(runtime.cssSize * runtime.dpr));
      canvas.height = Math.max(1, Math.round(runtime.cssSize * runtime.dpr));
      draw();
    };

    /** 拖拽松手后 3 秒再恢复；计时器同一时刻只留一个。 */
    const scheduleResume = (delayMs: number) => {
      if (runtime.resumeTimer !== 0) {
        window.clearTimeout(runtime.resumeTimer);
        runtime.resumeTimer = 0;
      }
      runtime.resumeTimer = window.setTimeout(() => {
        runtime.resumeTimer = 0;
        resumeSpinWhenIdle();
      }, Math.max(0, delayMs));
    };

    /**
     * 惯性 / 补间都结束后才恢复自转。
     *
     * - 拖拽中、chip 聚焦、悬停、惯性 / 补间未结束：继续暂停；
     * - 松手后还没满 3 秒：挂一个计时器，到点再试；
     * - 都满足：清掉暂停标记，恢复 0.08 rad/s 自转。
     */
    const resumeSpinWhenIdle = () => {
      if (
        drag.active ||
        runtime.hovering ||
        focusRef.current !== null ||
        inertiaRef.current !== null ||
        tweenRef.current !== null
      ) {
        return;
      }
      const remaining = runtime.resumeAt - nowMs();
      if (remaining > 0) {
        scheduleResume(remaining);
        return;
      }
      if (runtime.resumeTimer !== 0) {
        window.clearTimeout(runtime.resumeTimer);
        runtime.resumeTimer = 0;
      }
      autoPausedRef.current = false;
      setAutoPaused(false);
      start();
    };

    const stopMotion = () => {
      if (runtime.motionRaf !== 0) {
        cancelAnimationFrame(runtime.motionRaf);
        runtime.motionRaf = 0;
      }
      runtime.motionLastTime = 0;
    };

    /**
     * 聚焦补间 / 惯性的帧循环。
     *
     * 自转循环在暂停时是停掉的（`start()` 直接返回），所以这里单独跑一条
     * rAF：补间按绝对时间算 600ms 进度，惯性按帧推进并衰减；两者都结束后
     * 交给 `resumeSpinWhenIdle()` 决定是否恢复自转。
     */
    const motionFrame = (time: number) => {
      runtime.motionRaf = 0;
      if (runtime.disposed) return;
      let active = false;

      if (tweenRef.current) {
        const tween = tweenRef.current;
        const progress = (time - tween.startMs) / GLOBE_FOCUS_MS;
        const eased = globeEaseOut(progress);
        rotationRef.current = globeTweenRotation(
          tween.fromRotation,
          tween.toRotation,
          progress,
        );
        pitchRef.current = clampGlobePitch(
          tween.fromPitch + (tween.toPitch - tween.fromPitch) * eased,
        );
        if (progress < 1) active = true;
        else tweenRef.current = null;
          draw();
      } else if (inertiaRef.current) {
        const elapsed =
          runtime.motionLastTime === 0
            ? 1000 / 60
            : time - runtime.motionLastTime;
        runtime.motionLastTime = time;
        const step = globeInertiaStep(inertiaRef.current, elapsed);
        rotationRef.current = step.state.rotationRad;
        // 惯性只沿用拖拽结束时的俯仰，并保持在 ±35° 内。
        pitchRef.current = clampGlobePitch(pitchRef.current);
        inertiaRef.current = step.active ? step.state : null;
          draw();
        if (step.active) active = true;
        else runtime.motionLastTime = 0;
      }

      if (active) {
        runtime.motionRaf = requestAnimationFrame(motionFrame);
        return;
      }
      resumeSpinWhenIdle();
    };

    const startMotion = () => {
      if (runtime.disposed || runtime.motionRaf !== 0) return;
      runtime.motionLastTime = 0;
      runtime.motionRaf = requestAnimationFrame(motionFrame);
    };

    /**
     * 应用 chip 聚焦目标（props 变化时由组件级 effect 调用）。
     *
     * - 聚焦：暂停自转、取消惯性，600ms ease-out 转到目标；reduced-motion 下
     *   直接就位。拖动期间只记目标、不转视角 —— 拖动优先。
     * - 失焦：取消补间、恢复亮度；自转等惯性（如果有）结束后再恢复。
     */
    const applyFocus = (next: GlobeFocus | null) => {
      const key = next
        ? `${next.continent}:${next.lon.toFixed(4)}:${next.lat.toFixed(4)}`
        : null;
      if (key === focusKeyRef.current) return;
      focusKeyRef.current = key;
      focusRef.current = next;

      if (next === null) {
        tweenRef.current = null;
        requestDraw();
        resumeSpinWhenIdle();
        return;
      }

      autoPausedRef.current = true;
      setAutoPaused(true);
      inertiaRef.current = null;
      tweenRef.current = null;
      stop();

      if (drag.active) {
        // 拖动期间 chip 聚焦不生效：角度完全跟指针走。
        requestDraw();
        return;
      }

      const target = globeFacingView(next.lon, next.lat);
      if (reducedMotion) {
        rotationRef.current = target.rotationRad;
        pitchRef.current = target.pitchDeg;
        requestDraw();
        return;
      }

      tweenRef.current = {
        fromRotation: rotationRef.current,
        toRotation: target.rotationRad,
        fromPitch: pitchRef.current,
        toPitch: target.pitchDeg,
        startMs: nowMs(),
      };
      startMotion();
    };
    applyFocusRef.current = applyFocus;

    // 首帧：自转与静止版都先面向**节点质心**（没有节点时回落到东经 110° /
    // 北纬 20°），俯仰用 `lat − GLOBE_TILT_DEG` 抵消固定轴倾角。
    // 用户拖过、或数据刷新重建 effect 时保持当前视角，不再拨回去。
    if (!hasDraggedRef.current && !positionedRef.current) {
      rotationRef.current = initialView.rotationRad;
      pitchRef.current = initialView.pitchDeg;
      positionedRef.current = true;
    }

    if (reducedMotion) {
      measure();
      draw();
    } else {
      measure();
      start();
    }

    // 数据刷新重建 effect 时，未完成的补间 / 惯性接着跑（ref 在组件级）。
    if (tweenRef.current !== null || inertiaRef.current !== null) {
      startMotion();
    }

    /** 指针进入球面：停止自转，悬停期间一直保持暂停。 */
    const onPointerEnter = (event: PointerEvent) => {
      runtime.hovering = true;
      runtime.pointer = { x: event.clientX, y: event.clientY };
      setHovering(true);
      autoPausedRef.current = true;
      setAutoPaused(true);
      if (runtime.resumeTimer !== 0) {
        window.clearTimeout(runtime.resumeTimer);
        runtime.resumeTimer = 0;
      }
      stop();
    };

    /** 拖拽起点：记录指针与当时的旋转 / 俯仰，暂停自转。 */
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (drag.active) return;
      hasDraggedRef.current = true;
      runtime.hovering = true;
      runtime.resumeAt = 0;
      setHovering(true);
      drag.active = true;
      drag.pointerId = event.pointerId;
      drag.startX = event.clientX;
      drag.startY = event.clientY;
      drag.startRotation = rotationRef.current;
      drag.startPitch = pitchRef.current;
      // 拖动优先：取消正在进行的聚焦补间 / 惯性，重新开始采样。
      tweenRef.current = null;
      inertiaRef.current = null;
      stopMotion();
      dragSamplesRef.current = [
        { rotationRad: rotationRef.current, timeMs: nowMs() },
      ];
      autoPausedRef.current = true;
      setAutoPaused(true);
      setDragging(true);
      setTip(null);
      stop();
      try {
        disc.setPointerCapture(event.pointerId);
      } catch {
        // 老浏览器 / 合成指针没有捕获：指针离开球面就不再跟着拖。
      }
      event.preventDefault();
    };

    const onPointerMove = (event: PointerEvent) => {
      runtime.pointer = { x: event.clientX, y: event.clientY };
      if (!runtime.hovering && !drag.active) {
        // 触屏 / 合成指针可能没有 pointerenter：移动进来也算悬停。
        runtime.hovering = true;
        setHovering(true);
        autoPausedRef.current = true;
        setAutoPaused(true);
        stop();
      }
      if (drag.active && event.pointerId === drag.pointerId) {
        rotationRef.current = globeDragRotation(
          drag.startRotation,
          event.clientX - drag.startX,
        );
        pitchRef.current = globeDragPitch(
          drag.startPitch,
          event.clientY - drag.startY,
        );
        // 只保留最近一段采样；`globeRotationVelocity` 自己再按 100ms 过滤。
        const sampleTime = nowMs();
        const samples = dragSamplesRef.current;
        samples.push({ rotationRad: rotationRef.current, timeMs: sampleTime });
        while (
          samples.length > 0 &&
          sampleTime - samples[0].timeMs > GLOBE_INERTIA_WINDOW_MS * 2
        ) {
          samples.shift();
        }
        requestDraw();
        return;
      }
      updateHover();
    };

    /**
     * 松手 / 取消：释放捕获，按最后 100ms 的角速度进入惯性。
     *
     * - 速度 ≥ 阈值：0.94/帧衰减，最长 600ms；惯性期间保持拖拽的俯仰限制；
     * - 速度不足 / reduced-motion：停住；
     * - 惯性结束后若没有 chip 聚焦，恢复自转（有聚焦则保持暂停）。
     */
    const finishDrag = (event: PointerEvent) => {
      if (!drag.active || event.pointerId !== drag.pointerId) return;
      drag.active = false;
      drag.pointerId = -1;
      setDragging(false);
      // 松手后至少停 3 秒；仍在悬停 / chip 聚焦时不恢复。
      runtime.resumeAt = nowMs() + GLOBE_DRAG_RESUME_MS;
      if (
        typeof disc.hasPointerCapture === "function" &&
        disc.hasPointerCapture(event.pointerId)
      ) {
        try {
          disc.releasePointerCapture(event.pointerId);
        } catch {
          // 捕获可能已被浏览器释放；忽略。
        }
      }
      const velocity = globeRotationVelocity(
        dragSamplesRef.current,
        nowMs(),
        GLOBE_INERTIA_WINDOW_MS,
      );
      dragSamplesRef.current = [];
      requestDraw();
      if (runtime.pointer) updateHover();
      else setTip(null);

      if (reducedMotion) {
        inertiaRef.current = null;
        autoPausedRef.current = false;
        setAutoPaused(false);
        return;
      }

      if (Math.abs(velocity) >= GLOBE_INERTIA_MIN_SPEED) {
        inertiaRef.current = {
          rotationRad: rotationRef.current,
          velocityRadPerSec: velocity,
          elapsedMs: 0,
        };
        runtime.motionLastTime = 0;
        startMotion();
        return;
      }

      // 没有惯性：没有 chip 聚焦就立刻恢复自转；有聚焦保持暂停。
      resumeSpinWhenIdle();
    };

    const onPointerLeave = () => {
      runtime.pointer = null;
      runtime.hovering = false;
      setHovering(false);
      if (!drag.active) setTip(null);
      // 移出后：若已过 3 秒且没有别的暂停原因，立刻恢复；否则挂计时器。
      if (!drag.active) resumeSpinWhenIdle();
    };

    disc.addEventListener("pointerenter", onPointerEnter);
    disc.addEventListener("pointerdown", onPointerDown);
    disc.addEventListener("pointermove", onPointerMove);
    disc.addEventListener("pointerleave", onPointerLeave);
    disc.addEventListener("pointerup", finishDrag);
    disc.addEventListener("pointercancel", finishDrag);

    const intersectionObserver =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(
            (entries) => {
              runtime.visible = entries.some(
                (entry) => entry.isIntersecting,
              );
              if (runtime.visible) {
                if (tweenRef.current || inertiaRef.current) startMotion();
                start();
              } else {
                stop();
                stopMotion();
              }
            },
            { threshold: 0.01 },
          )
        : null;
    intersectionObserver?.observe(disc);

    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => measure())
        : null;
    resizeObserver?.observe(disc);

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
        stopMotion();
      } else {
        if (tweenRef.current || inertiaRef.current) startMotion();
        start();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    // 主题切换由 `lib/theme.ts` 写 class / data-theme：只在这时重读一次颜色，
    // 不在 rAF 里每帧 getComputedStyle。
    const themeObserver = new MutationObserver(() => {
      runtime.colors = readGlobeColors();
      draw();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });

    return () => {
      runtime.disposed = true;
      stop();
      stopMotion();
      if (runtime.resumeTimer !== 0) {
        window.clearTimeout(runtime.resumeTimer);
        runtime.resumeTimer = 0;
      }
      if (runtime.drawRaf !== 0) {
        cancelAnimationFrame(runtime.drawRaf);
        runtime.drawRaf = 0;
      }
      disc.removeEventListener("pointerenter", onPointerEnter);
      disc.removeEventListener("pointerdown", onPointerDown);
      disc.removeEventListener("pointermove", onPointerMove);
      disc.removeEventListener("pointerleave", onPointerLeave);
      disc.removeEventListener("pointerup", finishDrag);
      disc.removeEventListener("pointercancel", finishDrag);
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    arcTargets,
    coloring,
    initialView,
    masterCentroid,
    nodes,
    reducedMotion,
    samples,
    spinMode,
  ]);

  // chip 悬停 / 聚焦只改这一层：不重建 canvas effect，也不打断拖动采样。
  useEffect(() => {
    applyFocusRef.current(focus);
  }, [focus?.continent, focus?.lon, focus?.lat]);

  const tipCountryName = tip
    ? (countryDisplayName(tip.country, locale) ?? tip.country)
    : null;
  const tipBelow = tip !== null && tip.y < 96;

  return (
    <div
      ref={globeRef}
      data-node-globe
      data-globe-mode={reducedMotion ? "static" : "spin"}
      data-globe-auto={reducedMotion ? "static" : autoPaused ? "paused" : "spinning"}
      data-globe-dragging={dragging ? "true" : "false"}
      data-globe-pitch-limit={GLOBE_PITCH_LIMIT_DEG}
      data-globe-focus-continent={focus?.continent}
      data-globe-focus-lon={
        focus ? Math.round(focus.lon * 10) / 10 : undefined
      }
      data-globe-focus-lat={
        focus ? Math.round(focus.lat * 10) / 10 : undefined
      }
      data-globe-focus-dim-alpha={GLOBE_FOCUS_DIM_ALPHA}
      data-globe-focus-ms={GLOBE_FOCUS_MS}
      data-globe-inertia-window-ms={GLOBE_INERTIA_WINDOW_MS}
      data-globe-inertia-max-ms={GLOBE_INERTIA_MAX_MS}
      data-globe-inertia-decay={GLOBE_INERTIA_DECAY}
      data-globe-inertia-min-speed={GLOBE_INERTIA_MIN_SPEED}
      data-globe-rotation-speed={GLOBE_ROTATION_SPEED}
      data-globe-rotation-period={Math.round((TAU / GLOBE_ROTATION_SPEED) * 10) / 10}
      data-globe-facing={Math.round(initialView.lon * 10) / 10}
      data-globe-centroid-lon={Math.round(initialView.lon * 10) / 10}
      data-globe-centroid-lat={Math.round(initialView.lat * 10) / 10}
      data-globe-span-deg={Math.round(initialView.spanDeg * 10) / 10}
      data-globe-spin-mode={spinMode}
      data-globe-sway-span-deg={GLOBE_SWAY_SPAN_DEG}
      data-globe-sway-amplitude-deg={GLOBE_SWAY_AMPLITUDE_DEG}
      data-globe-sway-period-ms={GLOBE_SWAY_PERIOD_MS}
      data-globe-sampling="fibonacci"
      data-globe-land-candidates={coloring.candidates}
      data-globe-land-samples={samples.length}
      data-globe-country-count={coloring.countries.length}
      data-globe-country-assigned={coloring.assigned}
      data-globe-country-ms={Math.round(coloring.ms * 10) / 10}
      data-globe-tilt-deg={GLOBE_TILT_DEG}
      data-globe-dot-alpha={GLOBE_DOT_CENTER_ALPHA}
      data-globe-dot-edge-alpha={GLOBE_DOT_EDGE_ALPHA}
      data-globe-dot-alpha-dark={GLOBE_DOT_CENTER_ALPHA_DARK}
      data-globe-dot-edge-alpha-dark={GLOBE_DOT_EDGE_ALPHA_DARK}
      data-globe-dot-edge-scale={GLOBE_DOT_EDGE_SCALE}
      data-globe-light-strength={GLOBE_LIGHT_STRENGTH}
      data-globe-marker-radius-min={GLOBE_NODE_MIN_RADIUS}
      data-globe-marker-radius-max={GLOBE_NODE_MAX_RADIUS}
      data-globe-marker-edge-scale={GLOBE_MARKER_EDGE_SCALE}
      data-globe-marker-aggregate-font={GLOBE_AGGREGATE_FONT_PX}
      data-globe-marker-pulse={reducedMotion ? "off" : "offline-only"}
      data-globe-resume-ms={GLOBE_DRAG_RESUME_MS}
      data-globe-nodes={nodes.length}
      data-globe-aggregated={nodes.filter((node) => node.total > 1).length}
      data-globe-master-country={
        typeof masterCountry === "string" && masterCountry.trim() !== ""
          ? masterCountry.trim().toUpperCase()
          : undefined
      }
      data-globe-arcs={arcTargets.length}
      data-globe-arc-stroke-px={GLOBE_ARC_STROKE_PX}
      data-globe-arc-alpha={GLOBE_ARC_ALPHA}
      data-globe-arc-dash={`${GLOBE_ARC_DASH_PX}/${GLOBE_ARC_GAP_PX}`}
      data-globe-arc-dash-period-ms={GLOBE_ARC_DASH_PERIOD_MS}
      data-globe-arc-motion={reducedMotion ? "static" : "flow"}
      data-globe-node-shape-online="blue-dot"
      data-globe-node-shape-partial="blue-ring"
      data-globe-node-shape-offline="red-dot"
      data-globe-node-count="aggregate-badge-10px"
      data-globe-marker-limb-cos={GLOBE_MARKER_LIMB_COS}
      data-globe-marker-collision-distance={GLOBE_MARKER_COLLISION_DISTANCE}
      data-globe-marker-collision-max-offset={GLOBE_MARKER_COLLISION_MAX_OFFSET}
      data-globe-status-online={statusCounts.online}
      data-globe-status-partial={statusCounts.partial}
      data-globe-status-offline={statusCounts.offline}
      data-globe-hovered={tip?.country}
      data-globe-hover={hovering ? "true" : "false"}
      aria-hidden="true"
      className={cn("relative select-none", className)}
    >
      <div
        ref={discRef}
        data-globe-disc
        data-globe-cursor={dragging ? "grabbing" : "grab"}
        className={cn(
          "relative mx-auto aspect-square h-full max-w-full touch-none",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
      >
        {/* 球下方的一层淡椭圆落影：模糊 24px、透明度 0.1，绝对定位，
            不参与文档流，页头高度不变；画在球面之前，重叠部分被球面盖住。 */}
        <div
          aria-hidden="true"
          data-globe-shadow
          className="globe-ground-shadow pointer-events-none absolute"
        />
        {/* 球体：左上亮、右下暗的径向渐变 + 双向内阴影 + 柔和落影；
            没有任何 1px 均匀描边。 */}
        <div
          aria-hidden="true"
          data-globe-base
          className="globe-base pointer-events-none absolute inset-0 rounded-full"
        />
        {/* 左上高光椭圆：很淡的白色反光，让球面像被同一盏灯照到。 */}
        {/* 左上的一圈很淡蓝色边缘光：只出现在球的左上弧，不是均匀描边。 */}
        <div
          aria-hidden="true"
          data-globe-rim-light
          className="globe-rim-light pointer-events-none absolute inset-0 rounded-full"
        />
        <div
          aria-hidden="true"
          data-globe-sheen
          className="globe-sheen pointer-events-none absolute inset-0 rounded-full"
        />
        {/* 点阵画布本身不再套 mask：边缘由逐点余弦衰减 + 深度缩放负责。 */}
        <canvas
          ref={canvasRef}
          data-globe-canvas
          className="pointer-events-none relative block h-full w-full"
        />
        {tip && tipCountryName ? (
          <div
            role="tooltip"
            data-globe-tooltip
            data-globe-tooltip-country={tip.country}
            data-globe-tooltip-status={tip.status}
            className="pointer-events-none absolute z-20 w-max max-w-[220px] rounded-lg border border-border bg-popover px-2.5 py-2 text-xs leading-normal text-popover-foreground shadow-sm"
            style={{
              left: tip.x,
              top: tipBelow ? tip.y + 14 : tip.y - 12,
              transform: `translate(-50%, ${tipBelow ? "0" : "-100%"})`,
            }}
          >
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div
                data-globe-tooltip-name
                className="min-w-0 truncate font-semibold text-foreground"
              >
                {tipCountryName}
              </div>
              <Badge
                variant="outline"
                data-globe-tooltip-status-line
                data-globe-tooltip-status-badge
                data-globe-tooltip-tone={tip.status}
                className={cn(
                  "shrink-0 gap-1 border px-1.5 text-[11px] font-medium",
                  STATUS_BADGE_CLASS[tip.status],
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn("shrink-0", STATUS_MARK_CLASS[tip.status])}
                />
                {t(STATUS_LABEL_KEY[tip.status])}
              </Badge>
            </div>
            <div
              data-globe-tooltip-separator
              aria-hidden="true"
              className="my-1.5 h-px w-full bg-border/60"
            />
            <div
              data-globe-tooltip-counts
              className="tnum tabular-nums flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground"
            >
              <span>{t("publicStatus.hero.globeTotal", { total: tip.total })}</span>
              <span aria-hidden="true">·</span>
              <span>
                {t("publicStatus.hero.globeOnline", { online: tip.online })}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {t("publicStatus.hero.globeOffline", { offline: tip.offline })}
              </span>
            </div>
            {tip.nodes.length > 0 ? (
              <div
                data-globe-tooltip-names
                data-globe-tooltip-nodes
                className="mt-1.5 flex flex-col gap-1"
              >
                {tip.nodes.map((node) => (
                  <div
                    key={node.name}
                    data-globe-tooltip-node
                    data-globe-tooltip-node-tag
                    data-globe-tooltip-node-status={node.status}
                    title={node.name}
                    className="flex min-w-0 items-center gap-1.5 text-[11px] leading-tight"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "shrink-0",
                        STATUS_MARK_CLASS[node.status],
                      )}
                    />
                    <span
                      data-globe-tooltip-node-name
                      className="min-w-0 flex-1 truncate text-foreground"
                    >
                      {node.name}
                    </span>
                    <span
                      data-globe-tooltip-node-latency
                      className="tnum shrink-0 tabular-nums text-muted-foreground"
                    >
                      {node.latencyMs === null ? "—" : `${node.latencyMs} ms`}
                    </span>
                    <span
                      data-globe-tooltip-node-state
                      className="shrink-0 text-muted-foreground"
                    >
                      {t(NODE_STATUS_LABEL_KEY[node.status])}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
