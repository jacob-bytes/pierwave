/**
 * 探针页 Hero 里那颗点阵地球的纯逻辑。
 *
 * 这里不碰 DOM、不依赖 React：国家聚合、正交投影、旋转增量与陆地采样判定
 * 都可以直接用 `node --test` 覆盖。组件（`NodeGlobe`）只负责把
 * `worldMapPaths.json` 画进离屏 canvas、再把本模块算出的点投影到屏幕上。
 *
 * 坐标系与 `worldMapPaths.json` 一致：等距圆柱投影（equirectangular），
 * `x = (lon + 180) / 360 * 1000`、`y = (90 - lat) / 180 * 500`。
 * 因此国家质心 `c` 可以直接反解成经纬度，不需要第二份地理数据。
 */
import { normalizeCountryCode } from "./country.ts";
import worldMapPaths from "./worldMapPaths.json" with { type: "json" };

/**
 * 地球自转角速度（弧度/秒）。
 *
 * 0.08 rad/s ≈ 4.58°/s，一圈约 78.5 秒。比旧版 0.16 慢一半，节点集中的
 * 「亮区」能在正面停留更久；拖拽仍按像素跟手，不受这个速度影响。
 */
export const GLOBE_ROTATION_SPEED = 0.08;

/**
 * 固定轴倾角（度）。
 *
 * 18° 落在需求给的 15°–23° 区间：北半球朝观众方向偏 18°，北极圈不会顶到
 * 球顶、赤道也不会横成一条直线，纬线自然弯成弧。俯仰拖拽仍是独立的
 * `GLOBE_PITCH_LIMIT_DEG`，投影 / 命中 / 拖拽共用同一个 tilt，三者不会错位。
 */
export const GLOBE_TILT_DEG = 18;

/**
 * 陆地采样经纬网格步长（度）。
 *
 * 1.5° 而不是 2°：页面头部的球直径到了 460–520px，2° 网格在球面上约 8px
 * 一个点，看起来是一层稀疏的麻点；1.5° 把间距收到约 6px，点阵更密，
 * 也不会把每帧的投影点数推到几万（实际陆地约 7000 点）。
 */
export const GLOBE_SAMPLE_STEP_DEG = 1.5;

/**
 * 采样纬度的上限。JSON 里已经去掉南极洲，±84° 之外只剩零星的岛屿；
 * 如果不截断，极点附近的 180 个经度会叠在同一个屏幕点上，白费 draw call。
 */
export const GLOBE_LAT_LIMIT_DEG = 84;

/** 没有节点时默认面向亚洲（东经 110°，中国中部）。 */
export const GLOBE_DEFAULT_FACING_LON = 110;

/** 没有节点时的默认纬度：与「约北纬 20°」的节点质心同一片区域。 */
export const GLOBE_DEFAULT_FACING_LAT = 20;

/**
 * 节点经度跨度低于这个值（度）时，自转改为以质心为中心的左右摆动。
 *
 * 120° 是需求门槛：节点集中在一个大洲 / 东亚一带时，360° 匀速自转会让大部分
 * 时间对着空海；摆动让节点区一直在正面。跨度 ≥120° 仍恢复整圈自转。
 */
export const GLOBE_SWAY_SPAN_DEG = 120;

/** 摆动的单侧幅度（度）：以节点质心为中心 ±35°。 */
export const GLOBE_SWAY_AMPLITUDE_DEG = 35;

/** 摆动一个完整周期（左 → 右 → 左）的时长：24 秒，比整圈 78.5 秒更耐看。 */
export const GLOBE_SWAY_PERIOD_MS = 24_000;


/**
 * 球面上三种状态标记的半径（CSS px）。
 *
 * - 全部在线：实心点 7px 直径（半径 3.5；亮色绿 / 暗色蓝）；
 * - 部分离线 / 降级：空心圈 9px 直径（半径 4.5）+ 1.5px 描边（亮色琥珀 / 暗色蓝）；
 * - 全部离线：红色实心点 7px 直径（与在线点同尺寸）。
 *
 * 聚合点只额外挂一个 10px 数字徽标，单点不写数字。
 */
export const GLOBE_ONLINE_DOT_RADIUS = 3.5;
export const GLOBE_PARTIAL_RING_RADIUS = 4.5;
export const GLOBE_OFFLINE_DOT_RADIUS = 3.5;
export const GLOBE_PARTIAL_RING_STROKE_PX = 1.5;
/** 聚合数字徽标的字号（CSS px）：需求是 10px。 */
export const GLOBE_AGGREGATE_FONT_PX = 10;
/** 聚合数字徽标的高度（CSS px）。 */
export const GLOBE_AGGREGATE_BADGE_HEIGHT = 12;
/** 兼容旧读数的「最小 / 最大标记半径」；不再按聚合数字位数放大。 */
export const GLOBE_NODE_MIN_RADIUS = GLOBE_ONLINE_DOT_RADIUS;
export const GLOBE_NODE_MAX_RADIUS = GLOBE_PARTIAL_RING_RADIUS;

/**
 * 指针拖拽灵敏度（度 / CSS 像素）。
 *
 * 球在 1440 下直径 326px：横向拖满整个球约转 180°，和「用手拨球」的手感一致；
 * 纵向同理，但会被 `GLOBE_PITCH_LIMIT_DEG` 截断。
 */
export const GLOBE_DRAG_DEG_PER_PX = 0.55;
export const GLOBE_PITCH_DEG_PER_PX = 0.35;

/** 垂直拖拽的俯仰上限（度）：南北极最多翻到 ±35°，不把球翻个底朝天。 */
export const GLOBE_PITCH_LIMIT_DEG = 35;

/**
 * 悬停 / 聚焦大洲 chip 时，地球转到该大洲正面的动画时长（毫秒）。
 *
 * 600ms 是需求上限：足够看清方向，又不会让「悬停」变成一次等待。
 * 缓动是 `ease-out`（`globeEaseOut`），开始快、结束稳。
 */
export const GLOBE_FOCUS_MS = 600;

/**
 * 聚焦某个大洲时，其他大洲陆地点阵 / 节点的不透明度倍率。
 *
 * 0.45 而不是 0：被压暗的区域仍然保留地理轮廓，用户还能看出「球还在」，
 * 但视觉重心明确落在当前大洲上。
 */
export const GLOBE_FOCUS_DIM_ALPHA = 0.45;

/** 计算松手角速度时回看的窗口（毫秒）：只取最后 100ms 的指针采样。 */
export const GLOBE_INERTIA_WINDOW_MS = 100;

/** 惯性最长持续时间（毫秒）；到点无论速度都停。 */
export const GLOBE_INERTIA_MAX_MS = 600;

/** 惯性速度每帧（60fps）衰减系数；0.94 对应约 0.45s 衰减到 1/4。 */
export const GLOBE_INERTIA_DECAY = 0.94;

/** 低于这个角速度（弧度/秒）就停止惯性，避免最后几度拖泥带水。 */
export const GLOBE_INERTIA_MIN_SPEED = 0.05;

/**
 * 中性陆地点在球心的不透明度下限 / 上限（亮色）。
 *
 * 点阵透明度被夹在 **0.25–0.7**：球心 0.7（亮色 `#64748B` 叠在近白球面上
 * 能看清大陆轮廓），到球缘余弦衰减到 0.25 而不是 0；左上亮面再 +0.16、
 * 右下暗面 −0.16，但最终仍钳在这条区间内。不再用一层 mask 把边缘抹掉。
 *
 * 暗色球面更亮一档（`#94A3B8` 点叠在提亮后的深蓝底上），透明度改为
 * **0.5–0.9**：球心 0.9、球缘 0.5，保证大陆轮廓比旧版更清楚，同时海洋留白。
 */
export const GLOBE_DOT_CENTER_ALPHA = 0.7;
export const GLOBE_DOT_EDGE_ALPHA = 0.25;
export const GLOBE_DOT_CENTER_ALPHA_DARK = 0.9;
export const GLOBE_DOT_EDGE_ALPHA_DARK = 0.5;

/** 暗色点阵透明度区间；亮色沿用上面两条旧常量。 */
export interface GlobeDotAlphaRange {
  center: number;
  edge: number;
}

export const GLOBE_DOT_ALPHA_DARK: GlobeDotAlphaRange = {
  center: GLOBE_DOT_CENTER_ALPHA_DARK,
  edge: GLOBE_DOT_EDGE_ALPHA_DARK,
};
export const GLOBE_DOT_ALPHA_LIGHT: GlobeDotAlphaRange = {
  center: GLOBE_DOT_CENTER_ALPHA,
  edge: GLOBE_DOT_EDGE_ALPHA,
};

/** 球缘处点半径相对球心的倍率：中心实、边缘小。 */
export const GLOBE_DOT_EDGE_SCALE = 0.55;

/**
 * 左上光源强度：左上点略亮、右下略暗，只用透明度表达，不画真实阴影。
 * 取值 ±0.16，中心透明度的波动维持在 0.44–0.60。
 */
export const GLOBE_LIGHT_STRENGTH = 0.16;

/** 拖拽松手后多久恢复自转（毫秒）；悬停期间不恢复。 */
export const GLOBE_DRAG_RESUME_MS = 3000;

/** 聚合节点（同国家多台）的基准半径：14px 直径，够容纳 11px 数字。 */
export const GLOBE_AGGREGATE_RADIUS = 7;

/** 聚合节点三位数以上的半径上限：18px 直径。 */
export const GLOBE_AGGREGATE_RADIUS_MAX = 9;

/**
 * 靠近球缘的标记衰减：可见半球上 `z = cos(角距)`，球心 1、球缘 0。
 *
 * - 尺寸收到 70%（球缘）/ 100%（球心）；
 * - 透明度收到 55% / 100%；
 * - 纵向再压扁到 80% / 100%，像贴在球面上被透视。
 */
export const GLOBE_MARKER_EDGE_SCALE = 0.7;
export const GLOBE_MARKER_EDGE_ALPHA = 0.55;
export const GLOBE_MARKER_EDGE_SQUASH = 0.8;

/** 标记外面那圈「贴面」底圈的不透明度；只做一层很淡的托底。 */
export const GLOBE_MARKER_HALO_ALPHA = 0.15;

/**
 * 视线中心余弦低于这个值后，标记开始线性淡出，到球缘（cos = 0）为 0。
 *
 * 旧版球缘仍保留 55% 透明度，标记中心落在球缘外侧时会被画布硬裁成半截；
 * 现在 0.25 以下按 `cos / 0.25` 线性收到 0，最外圈的点完全消失而不是被切。
 */
export const GLOBE_MARKER_LIMB_COS = 0.25;

/** 聚合徽标不再画粗描边；保留常量名给旧调用方。 */
export const GLOBE_AGGREGATE_STROKE_PX = 0;
/** 单点标记的描边宽度（CSS px）；只有空心圈有描边。 */
export const GLOBE_SINGLE_STROKE_PX = GLOBE_PARTIAL_RING_STROKE_PX;
/** 降级单点与部分离线共用同一个空心圈。 */
export const GLOBE_DEGRADED_STROKE_PX = GLOBE_PARTIAL_RING_STROKE_PX;

/**
 * 屏幕空间碰撞：两个标记中心距离小于它时，沿两心连线的垂直方向轻推。
 *
 * 26px 比最大标记（18px 直径）再留 8px：两个聚合数字不会互相压住，
 * 同时偏移量足够小，不会让标记看起来离开了国家位置。
 */
export const GLOBE_MARKER_COLLISION_DISTANCE = 26;

/** 单个标记的碰撞位移上限（CSS px）：轻推，不是重新布局。 */
export const GLOBE_MARKER_COLLISION_MAX_OFFSET = 10;

/** 离屏国家图集最多能编码多少个国家：R 通道 1..255，0 留给海洋。 */
export const GLOBE_ATLAS_MAX_COUNTRIES = 254;

/**
 * 主控连线（master → 在线国家）的绘制参数。
 *
 * - 1px 极细、透明度 0.15、品牌蓝；
 * - 虚线 5px 实线 + 7px 间隔，`lineDashOffset` 每 10 秒走完一个周期；
 * - reduced-motion 下偏移固定为 0，虚线静止。
 *
 * 只画**在线且非降级**的国家：全部离线 / 部分离线 / 降级的国家都不连线，
 * 避免把「主控到一台坏节点」误读成一条健康路径。
 */
export const GLOBE_ARC_STROKE_PX = 1.25;
export const GLOBE_ARC_ALPHA = 0.4;
export const GLOBE_ARC_DASH_PX = 5;
export const GLOBE_ARC_GAP_PX = 7;
export const GLOBE_ARC_DASH_PERIOD_MS = 10_000;
/** 大圆弧的采样段数：48 段在 240–460px 的球上已经看不出折线。 */
export const GLOBE_ARC_SEGMENTS = 48;

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

interface CountryShape {
  d: string;
  c: [number, number];
}

const COUNTRIES = worldMapPaths as unknown as Record<string, CountryShape>;

/** 地球只需要「这个国家在哪里、有几台、是否离线」，不关心地址与 token。 */
export interface GlobeServer {
  id: string;
  name?: string;
  country_code?: string | null;
  online: boolean;
  /** 最近一次探测延迟（毫秒）；缺失 / 失败为 null。 */
  latency_ms?: number | null;
  /** 心跳在线但 Xray 没在跑 = 降级；缺省 / null 视为正常。 */
  xray_running?: boolean | null;
}

/**
 * 国家节点的状态，决定圆点的形状 / 颜色：
 * - `online`  全部在线 → 深灰蓝实心；
 * - `partial` 部分离线或心跳在线但 Xray 停止 → 同色空心圈（降级）；
 * - `offline` 全部离线 → 红色实心（全图唯一彩色）。
 *
 * 三档只由在线 / 离线 / 降级台数推出，不引入第四种状态。
 */
export type GlobeCountryStatus = "online" | "partial" | "offline";

/** 悬停卡片里的一行：节点名、延迟与单机状态。 */
export interface GlobeNodeBrief {
  name: string;
  /** 最近一次探测延迟（毫秒）；null 显示 `—`。 */
  latencyMs: number | null;
  /** 单机状态：在线 / 降级（心跳在线但 Xray 未运行）/ 离线。 */
  status: GlobeCountryStatus;
}

/** 一个国家在地球上的落点：经纬度来自 `worldMapPaths.json` 的质心。 */
export interface GlobeCountryNode {
  /** 两位大写 ISO2。 */
  country: string;
  total: number;
  online: number;
  offline: number;
  /** 心跳在线但 Xray 没在跑的台数；用于把国家标成降级。 */
  degraded: number;
  /** 由在线 / 离线 / 降级台数推出的状态；见 `globeCountryStatus`。 */
  status: GlobeCountryStatus;
  /** 最多 3 个节点：离线优先 → 降级 → 在线，再按名称排序。 */
  topNodes: GlobeNodeBrief[];
  /** 与 `topNodes` 对应的名称列表；保留给只读名称的调用方。 */
  topNames: string[];
  /** 经度，-180..180。 */
  lon: number;
  /** 纬度，-90..90。 */
  lat: number;
}

/** 正交投影后的单位球坐标；`visible = z > 0`。 */
export interface GlobeProjectedPoint {
  x: number;
  y: number;
  z: number;
  visible: boolean;
}

/** 球面上一点投到画面上的偏移量（以球心为原点、向右 / 向下为正，单位 px）。 */
export interface GlobeDiscOffset {
  x: number;
  y: number;
}

/** 陆地采样点，单位是经纬度。 */
export interface GlobeLandSample {
  lon: number;
  lat: number;
}

/**
 * 陆地遮罩：等距圆柱投影下逐像素的 alpha（0..255）。
 *
 * 组件用离屏 canvas 填充 `worldMapPaths.json` 的路径得到它；单测可以直接
 * 构造一个矩形 / 空白遮罩来验证采样行为，不需要浏览器。
 */
export interface GlobeLandMask {
  width: number;
  height: number;
  /** 行优先，长度 >= width * height；值域 0..255。 */
  alpha: ArrayLike<number>;
}

/** 等距圆柱投影的像素 → 经纬度；非法坐标返回 null。 */
export function mapPointToLonLat(
  point: readonly [number, number],
): { lon: number; lat: number } | null {
  const [x, y] = point;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    lon: (x / 1000) * 360 - 180,
    lat: 90 - (y / 500) * 180,
  };
}

/**
 * 在线 / 离线台数 → 国家状态（颜色）。
 *
 * 边界：
 * - 全部在线（`offline === 0` 且至少 1 台在线）→ `online`；
 * - 全部离线（`online === 0`）→ `offline`（0 / 0 也落这一档，调用方不会渲染）；
 * - 其余（都有）→ `partial`。非有限 / 负数按 0 处理。
 */
export function globeCountryStatus(
  online: number,
  offline: number,
  degraded: number = 0,
): GlobeCountryStatus {
  const onlineCount =
    Number.isFinite(online) && online > 0 ? Math.floor(online) : 0;
  const offlineCount =
    Number.isFinite(offline) && offline > 0 ? Math.floor(offline) : 0;
  const degradedCount =
    Number.isFinite(degraded) && degraded > 0 ? Math.floor(degraded) : 0;
  if (onlineCount === 0) return "offline";
  if (offlineCount > 0 || degradedCount > 0) return "partial";
  return "online";
}

/**
 * 悬浮提示里最多列出几个节点名。
 */
export const GLOBE_TOOLTIP_NAMES = 3;

/**
 * 国家聚合：按 ISO2 统计总 / 在线 / 离线，并挂上国家质心、状态与前 3 个节点名。
 * 未知国家代码、白名单外代码、地图里没有路径的地区直接跳过（没有落点）。
 * 返回按国家代码升序，重复执行结果稳定。`topNames` 离线优先，其次按名称
 * 排序——和 `worldNodeStats` 里「先看有问题的」同一口径。
 */
export function globeCountryNodes(
  servers: readonly GlobeServer[],
): GlobeCountryNode[] {
  const byCountry = new Map<
    string,
    {
      total: number;
      online: number;
      offline: number;
      degraded: number;
      nodes: GlobeNodeBrief[];
    }
  >();

  for (const server of servers) {
    const country = normalizeCountryCode(server.country_code);
    if (!country || !COUNTRIES[country]) continue;
    let entry = byCountry.get(country);
    if (!entry) {
      entry = { total: 0, online: 0, offline: 0, degraded: 0, nodes: [] };
      byCountry.set(country, entry);
    }
    entry.total += 1;
    if (server.online) entry.online += 1;
    else entry.offline += 1;
    const degraded = server.online && server.xray_running === false;
    if (degraded) entry.degraded += 1;
    const name = server.name?.trim() || server.id;
    const latency = server.latency_ms;
    const latencyMs =
      typeof latency === "number" && Number.isFinite(latency) && latency >= 0
        ? Math.round(latency)
        : null;
    entry.nodes.push({
      name,
      latencyMs,
      status: !server.online ? "offline" : degraded ? "partial" : "online",
    });
  }

  const result: GlobeCountryNode[] = [];
  for (const [country, entry] of byCountry) {
    const anchor = mapPointToLonLat(COUNTRIES[country].c);
    if (!anchor) continue;
    const rank: Record<GlobeCountryStatus, number> = {
      offline: 0,
      partial: 1,
      online: 2,
    };
    const topNodes = [...entry.nodes]
      .sort((a, b) => {
        if (a.status !== b.status) return rank[a.status] - rank[b.status];
        return a.name.localeCompare(b.name);
      })
      .slice(0, GLOBE_TOOLTIP_NAMES);
    result.push({
      country,
      total: entry.total,
      online: entry.online,
      offline: entry.offline,
      degraded: entry.degraded,
      status: globeCountryStatus(
        entry.online,
        entry.offline,
        entry.degraded,
      ),
      topNodes,
      topNames: topNodes.map((node) => node.name),
      lon: anchor.lon,
      lat: anchor.lat,
    });
  }

  return result.sort((a, b) => a.country.localeCompare(b.country));
}

/**
 * 国家节点数 → 圆点半径（7–9px，屏幕像素；即 14–18px 直径）。
 *
 * 单点固定 7px；多一台只让聚合标记按位数长大，不靠尺寸表达「灯多亮」。
 * 1–8 台 7px、9–64 台 8px、更多封顶 9px。
 */
export function globeNodeRadius(total: number): number {
  const count =
    Number.isFinite(total) && total > 0 ? Math.floor(total) : 1;
  if (count <= 8) return GLOBE_AGGREGATE_RADIUS;
  if (count <= 64) return GLOBE_AGGREGATE_RADIUS + 1;
  return GLOBE_AGGREGATE_RADIUS_MAX;
}

/**
 * 聚合节点半径：只有 1 台时是 7px 单点；同国家多台时按数字位数放大到
 * 14 / 16 / 18px 直径，给 11px 的数字留出空间。
 *
 * 2–9 台 7px、10–99 台 8px、100 台以上封顶 9px。
 */
export function globeNodeMarkerRadius(total: number): number {
  const count =
    Number.isFinite(total) && total > 0 ? Math.floor(total) : 1;
  if (count <= 1) return globeNodeRadius(count);
  return Math.min(
    GLOBE_AGGREGATE_RADIUS_MAX,
    GLOBE_AGGREGATE_RADIUS + (String(count).length - 1),
  );
}

/**
 * 一个标记该画成什么形状。
 *
 * 只有三种状态形态（不再用红边表示异常）：
 * - 全部在线 → **实心点** 7px（亮 `#16A34A` / 暗 `#6B8AF7`）；
 * - 部分离线（含降级 / 部分在线）→ **空心圈** 9px + 1.5px 描边（亮 `#B45309` / 暗 `#6B8AF7`）；
 * - 全部离线 → **红色实心点** 7px（与在线点同尺寸）。
 *
 * 聚合（total > 1）只多一个 `count`，由组件在点旁画 10px 数字徽标；单点
 * `count = 0`，不写数字。红色只出现在 `offline`，降级/部分在线永远是空心圈。
 */
export interface GlobeMarkerStyle {
  /** 三态之一；聚合不再是一种独立形态。 */
  shape: "online" | "partial" | "offline";
  /** 点 / 圈的半径（CSS px，不含描边）。 */
  radius: number;
  /** 填充：品牌蓝 / 红 / 主题球面底色（空心圈）。 */
  fill: "blue" | "red" | "surface";
  /** 描边：空心圈用蓝，实心点无描边。 */
  stroke: "blue" | "none";
  strokeWidth: number;
  /** 聚合数字（>1 才有）；0 表示单点不写数字。 */
  count: number;
}

export function globeMarkerStyle(
  node: Pick<GlobeCountryNode, "total" | "offline" | "degraded" | "status">,
): GlobeMarkerStyle {
  const total =
    Number.isFinite(node.total) && node.total > 0 ? Math.floor(node.total) : 1;

  if (node.status === "offline") {
    return {
      shape: "offline",
      radius: GLOBE_OFFLINE_DOT_RADIUS,
      fill: "red",
      stroke: "none",
      strokeWidth: 0,
      count: total > 1 ? total : 0,
    };
  }

  if (node.status === "partial") {
    return {
      shape: "partial",
      radius: GLOBE_PARTIAL_RING_RADIUS,
      fill: "surface",
      stroke: "blue",
      strokeWidth: GLOBE_PARTIAL_RING_STROKE_PX,
      count: total > 1 ? total : 0,
    };
  }

  return {
    shape: "online",
    radius: GLOBE_ONLINE_DOT_RADIUS,
    fill: "blue",
    stroke: "none",
    strokeWidth: 0,
    count: total > 1 ? total : 0,
  };
}

/** 碰撞偏移的输入：屏幕坐标（disc 左上角为原点）与是否可见。 */
export interface GlobeMarkerPoint {
  x: number;
  y: number;
}

/**
 * 屏幕空间碰撞偏移：把靠得太近的标记沿两心连线的**垂直方向**轻推。
 *
 * 为什么推垂直方向而不是沿连线：两个数字左右 / 上下排开时，沿连线推会把
 * 标记推离国家位置更远，而且视觉上仍像一列；垂直方向让它们错开成两行，
 * 数字更容易读。每轮把重叠量的一半换算成垂直位移
 * `t = 0.5 * sqrt(min² − d²)`，多轮迭代让三点以上的拥挤也收敛；位移总量
 * 钳在 `maxOffset` 内，最后再整体缩放，保证每个标记都还在原位置附近。
 *
 * 返回值与输入等长：`dx / dy` 是**相对原坐标**的位移，`offset` 是位移长度
 * （供验收脚本读数）。非法坐标原样保留、不位移。
 */
export interface GlobeMarkerOffset extends GlobeMarkerPoint {
  dx: number;
  dy: number;
  offset: number;
}

export function globeMarkerCollisionOffsets(
  points: readonly GlobeMarkerPoint[],
  minDistance: number = GLOBE_MARKER_COLLISION_DISTANCE,
  maxOffset: number = GLOBE_MARKER_COLLISION_MAX_OFFSET,
  passes: number = 6,
): GlobeMarkerOffset[] {
  const count = points.length;
  const shiftsX = new Float64Array(count);
  const shiftsY = new Float64Array(count);
  const reach =
    Number.isFinite(minDistance) && minDistance > 0
      ? minDistance
      : GLOBE_MARKER_COLLISION_DISTANCE;
  const limit =
    Number.isFinite(maxOffset) && maxOffset > 0
      ? maxOffset
      : GLOBE_MARKER_COLLISION_MAX_OFFSET;
  const rounds =
    Number.isFinite(passes) && passes > 0 ? Math.floor(passes) : 6;

  for (let pass = 0; pass < rounds; pass += 1) {
    for (let i = 0; i < count; i += 1) {
      const ax = points[i].x;
      const ay = points[i].y;
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
      for (let j = i + 1; j < count; j += 1) {
        const bx = points[j].x;
        const by = points[j].y;
        if (!Number.isFinite(bx) || !Number.isFinite(by)) continue;
        const pax = ax + shiftsX[i];
        const pay = ay + shiftsY[i];
        const pbx = bx + shiftsX[j];
        const pby = by + shiftsY[j];
        const deltaX = pbx - pax;
        const deltaY = pby - pay;
        const distance = Math.hypot(deltaX, deltaY);
        if (distance >= reach) continue;
        // 两个点完全重合时没有连线方向：退化为水平分开。
        const nx = distance > 1e-6 ? -deltaY / distance : 1;
        const ny = distance > 1e-6 ? deltaX / distance : 0;
        // 位移后两心距 = sqrt(d² + (2t)²)，恰好到 reach 时：
        const push =
          distance > 1e-6
            ? 0.5 * Math.sqrt(Math.max(0, reach * reach - distance * distance))
            : reach / 2;
        shiftsX[i] -= nx * push;
        shiftsY[i] -= ny * push;
        shiftsX[j] += nx * push;
        shiftsY[j] += ny * push;
      }
    }
  }

  const result: GlobeMarkerOffset[] = [];
  for (let i = 0; i < count; i += 1) {
    const point = points[i];
    let dx = Number.isFinite(shiftsX[i]) ? shiftsX[i] : 0;
    let dy = Number.isFinite(shiftsY[i]) ? shiftsY[i] : 0;
    const length = Math.hypot(dx, dy);
    if (length > limit) {
      const scale = limit / length;
      dx *= scale;
      dy *= scale;
    }
    const x = point.x;
    const y = point.y;
    result.push({ x, y, dx, dy, offset: Math.hypot(dx, dy) });
  }
  return result;
}

/**
 * 标记按球面深度缩放：`z` 是正交投影的深度（球心 1、球缘 0）。
 *
 * 非法值按球心处理，标记不会因为一次 NaN 缩成 0。
 */
export function globeMarkerDepthScale(z: number): number {
  const depth = Number.isFinite(z) ? Math.min(1, Math.max(0, z)) : 1;
  return GLOBE_MARKER_EDGE_SCALE + (1 - GLOBE_MARKER_EDGE_SCALE) * depth;
}

/** 标记按球面深度淡出：球心 1，球缘 `GLOBE_MARKER_EDGE_ALPHA`。 */
export function globeMarkerDepthAlpha(z: number): number {
  const depth = Number.isFinite(z) ? Math.min(1, Math.max(0, z)) : 1;
  return GLOBE_MARKER_EDGE_ALPHA + (1 - GLOBE_MARKER_EDGE_ALPHA) * depth;
}

/** 标记纵向压扁倍率：球心 1，球缘 `GLOBE_MARKER_EDGE_SQUASH`。 */
export function globeMarkerDepthSquash(z: number): number {
  const depth = Number.isFinite(z) ? Math.min(1, Math.max(0, z)) : 1;
  return GLOBE_MARKER_EDGE_SQUASH + (1 - GLOBE_MARKER_EDGE_SQUASH) * depth;
}

/**
 * 球缘淡出倍率：`cos >= 0.25` 时为 1，向球缘线性收到 0。
 *
 * 0.25 是需求给的门槛。非有限值按 1 处理（不因为一次 NaN 让标记消失）；
 * 0.25 以下严格线性，球缘（cos = 0）恰好为 0，标记不会被硬裁成半截。
 */
export function globeMarkerLimbFade(z: number): number {
  const depth = Number.isFinite(z) ? Math.min(1, Math.max(0, z)) : 1;
  if (depth >= GLOBE_MARKER_LIMB_COS) return 1;
  return depth / GLOBE_MARKER_LIMB_COS;
}

/** 正交投影：经度 / 纬度（度）→ 单位圆内的 x / y 与深度 z。 */
export function projectGlobePoint(
  lonDeg: number,
  latDeg: number,
  rotationRad: number,
  tiltRad: number = GLOBE_TILT_DEG * DEG,
): GlobeProjectedPoint {
  if (
    !Number.isFinite(lonDeg) ||
    !Number.isFinite(latDeg) ||
    !Number.isFinite(rotationRad)
  ) {
    return { x: 0, y: 0, z: 0, visible: false };
  }

  const lon = lonDeg * DEG - rotationRad;
  const lat = latDeg * DEG;
  const cosLat = Math.cos(lat);
  const sinLat = Math.sin(lat);
  const cosTilt = Math.cos(tiltRad);
  const sinTilt = Math.sin(tiltRad);
  const cosLon = Math.cos(lon);
  const sinLon = Math.sin(lon);

  const x = cosLat * sinLon;
  const y = cosTilt * sinLat - sinTilt * cosLat * cosLon;
  const z = sinTilt * sinLat + cosTilt * cosLat * cosLon;

  return { x, y, z, visible: z > 0 };
}

/**
 * 单位球坐标 → 画面上相对球心的偏移（px），屏幕坐标向右 / 向下为正。
 *
 * 组件画点与悬浮命中都走这一处，命中判定不会和画面错位；背面点返回
 * `null`，调用方不必再判一次 `visible`。半径非正 / 非法时按 0 处理。
 */
export function globeDiscOffset(
  point: GlobeProjectedPoint,
  radius: number,
): GlobeDiscOffset | null {
  if (!point.visible) return null;
  const r = Number.isFinite(radius) && radius > 0 ? radius : 0;
  return { x: point.x * r, y: -point.y * r };
}

/** 把弧度归一化到 [0, 2π)；非法值回到 0，避免 NaN 传播到画布。 */
export function normalizeGlobeRotation(rotationRad: number): number {
  if (!Number.isFinite(rotationRad)) return 0;
  return ((rotationRad % TAU) + TAU) % TAU;
}

/**
 * 自转增量：`rotation + speed * dt`，并归一化到 [0, 2π)。
 *
 * 非正 / 非有限 dt 视为「这一帧没走时间」，返回当前角度；页面从后台恢复时
 * 由调用方钳制 dt，避免一转就是好几圈。
 */
export function advanceGlobeRotation(
  rotationRad: number,
  dtSeconds: number,
  speed: number = GLOBE_ROTATION_SPEED,
): number {
  if (
    !Number.isFinite(dtSeconds) ||
    dtSeconds <= 0 ||
    !Number.isFinite(speed)
  ) {
    return normalizeGlobeRotation(rotationRad);
  }
  return normalizeGlobeRotation(rotationRad + speed * dtSeconds);
}

/**
 * 把俯仰限制在 ±`limit` 度。
 *
 * 非有限值回到 0（水平），`limit` 非法时退回 `GLOBE_PITCH_LIMIT_DEG`，
 * 保证拖拽永远不会把球翻到背面。
 */
export function clampGlobePitch(
  pitchDeg: number,
  limit: number = GLOBE_PITCH_LIMIT_DEG,
): number {
  const max =
    Number.isFinite(limit) && limit >= 0 ? Math.abs(limit) : GLOBE_PITCH_LIMIT_DEG;
  if (!Number.isFinite(pitchDeg)) return 0;
  return Math.min(max, Math.max(-max, pitchDeg));
}

/**
 * 水平拖拽 → 新的自转角（弧度，归一化）。
 *
 * 向右拖（dx > 0）时球面跟着向右走，所以旋转角减小；每像素
 * `GLOBE_DRAG_DEG_PER_PX` 度。非有限 dx 视为没拖，返回归一化后的起点。
 */
export function globeDragRotation(
  startRotationRad: number,
  deltaX: number,
): number {
  if (!Number.isFinite(deltaX)) {
    return normalizeGlobeRotation(startRotationRad);
  }
  return normalizeGlobeRotation(
    startRotationRad - deltaX * GLOBE_DRAG_DEG_PER_PX * DEG,
  );
}

/** 垂直拖拽 → 新的俯仰（度，已钳制在 ±35°）。向下拖把北半球带向屏幕下方。 */
export function globeDragPitch(startPitchDeg: number, deltaY: number): number {
  if (!Number.isFinite(deltaY)) return clampGlobePitch(startPitchDeg);
  return clampGlobePitch(startPitchDeg + deltaY * GLOBE_PITCH_DEG_PER_PX);
}

/**
 * 汇总节点：节点数最多的国家。
 *
 * 平手时先比在线数，再按 ISO2 升序，保证同一份数据永远得到同一个节点。
 * 首帧朝向与「哪个国家节点最多」都基于它，选择逻辑只写一份。
 */
export function globeSummaryCountry(
  countries: readonly GlobeCountryNode[],
): GlobeCountryNode | null {
  let best: GlobeCountryNode | null = null;
  for (const country of countries) {
    if (
      best === null ||
      country.total > best.total ||
      (country.total === best.total &&
        (country.online > best.online ||
          (country.online === best.online &&
            country.country < best.country)))
    ) {
      best = country;
    }
  }
  return best;
}

/**
 * 首帧朝向的经度：节点最多的国家质心经度。
 *
 * 自转与 `prefers-reduced-motion` 静止版都从这里起步，打开页面时亮区就在
 * 正面；用户拖过之后不再被数据刷新拨回去。一个能落图的国家都没有时回落到
 * 亚洲（东经 110°）。
 */
export function globeFacingLongitude(
  countries: readonly GlobeCountryNode[],
): number {
  return globeSummaryCountry(countries)?.lon ?? GLOBE_DEFAULT_FACING_LON;
}

/**
 * 节点质心：所有可落图国家按节点数加权的经纬度。
 *
 * 和 `globeFacingLongitude`（节点最多国家的经度）不是一回事：质心回答
 * 「所有节点整体在哪」，跨国家分布时更稳定。空输入返回 null。
 */
export function globeNodeCentroid(
  nodes: readonly GlobeCountryNode[],
): GlobeWeightedCenter | null {
  return globeWeightedCenter(
    nodes.map((node) => ({ country: node.country, total: node.total })),
  );
}

/**
 * 一组经度的最小覆盖弧长（度，0..360）。
 *
 * 先把经度归一化到 [0, 360)，排序后找**最大空隙**，覆盖弧长 = 360 − 最大
 * 空隙。跨 180° 经线时不会把「近在咫尺」算成「绕地球一圈」。
 * 少于两个有效值时返回 0。
 */
export function globeLongitudeSpan(lons: readonly number[]): number {
  const values = lons
    .filter((lon) => Number.isFinite(lon))
    .map((lon) => ((lon % 360) + 360) % 360)
    .sort((a, b) => a - b);
  if (values.length < 2) return 0;
  let maxGap = values[0] + 360 - values[values.length - 1];
  for (let index = 1; index < values.length; index += 1) {
    maxGap = Math.max(maxGap, values[index] - values[index - 1]);
  }
  return Math.max(0, Math.min(360, 360 - maxGap));
}

/** 节点国家的经度跨度（度）：`globeLongitudeSpan` 的节点版本。 */
export function globeNodeLongitudeSpan(
  nodes: readonly GlobeCountryNode[],
): number {
  return globeLongitudeSpan(nodes.map((node) => node.lon));
}

/** 自转方式：整圈 / 以质心为中心的摆动。 */
export type GlobeSpinMode = "orbit" | "sway";

/**
 * 由节点经度跨度决定自转方式：跨度 < `GLOBE_SWAY_SPAN_DEG` 时摆动。
 *
 * 没有节点时仍按整圈处理（空球没有「集中区」可言）。
 */
export function globeSpinMode(
  nodes: readonly GlobeCountryNode[],
  spanDeg: number = GLOBE_SWAY_SPAN_DEG,
): GlobeSpinMode {
  if (nodes.length === 0) return "orbit";
  return globeNodeLongitudeSpan(nodes) < spanDeg ? "sway" : "orbit";
}

/** 由相位算摆动角度：`中心 + 幅度 × sin(相位)`，归一化到 [0, 2π)。 */
export function globeSwayRotation(
  centerRad: number,
  phaseRad: number,
  amplitudeRad: number = GLOBE_SWAY_AMPLITUDE_DEG * DEG,
): number {
  if (
    !Number.isFinite(centerRad) ||
    !Number.isFinite(phaseRad) ||
    !Number.isFinite(amplitudeRad)
  ) {
    return normalizeGlobeRotation(centerRad);
  }
  return normalizeGlobeRotation(
    centerRad + amplitudeRad * Math.sin(phaseRad),
  );
}

/** 按 delta 时间推进摆动相位（弧度，归一化到 [0, 2π)）。 */
export function advanceGlobeSwayPhase(
  phaseRad: number,
  dtSeconds: number,
  periodMs: number = GLOBE_SWAY_PERIOD_MS,
): number {
  if (
    !Number.isFinite(phaseRad) ||
    !Number.isFinite(dtSeconds) ||
    dtSeconds <= 0 ||
    !Number.isFinite(periodMs) ||
    periodMs <= 0
  ) {
    return normalizeGlobeRotation(phaseRad);
  }
  const omega = TAU / (periodMs / 1_000);
  return normalizeGlobeRotation(phaseRad + omega * dtSeconds);
}

/**
 * 反解当前视角对应的摆动相位。
 *
 * 拖拽 / 悬停暂停后恢复时，用当前视角反解相位，摆动会从**当前位置**继续，
 * 而不是先跳回中心。`preferPositive` 选择 `sin` 的两个解里导数为正的那个，
 * 让恢复后的第一帧方向与暂停前一致。幅度为 0 / 非法时返回 0。
 */
export function globeSwayPhaseFor(
  rotationRad: number,
  centerRad: number,
  amplitudeRad: number = GLOBE_SWAY_AMPLITUDE_DEG * DEG,
  preferPositive: boolean = true,
): number {
  if (
    !Number.isFinite(rotationRad) ||
    !Number.isFinite(centerRad) ||
    !Number.isFinite(amplitudeRad) ||
    amplitudeRad <= 0
  ) {
    return 0;
  }
  const ratio = Math.min(
    1,
    Math.max(-1, (rotationRad - centerRad) / amplitudeRad),
  );
  const base = Math.asin(ratio);
  return normalizeGlobeRotation(
    preferPositive ? base : Math.PI - base,
  );
}

/** 初始视角：面向节点质心，并按跨度选择整圈 / 摆动。 */
export interface GlobeInitialView {
  /** 自转角（弧度）。 */
  rotationRad: number;
  /** 俯仰（度，已钳制）。 */
  pitchDeg: number;
  /** 目标经度（-180..180）。 */
  lon: number;
  /** 目标纬度（-90..90）。 */
  lat: number;
  /** 节点经度跨度（度）。 */
  spanDeg: number;
  /** 自转方式。 */
  mode: GlobeSpinMode;
  /** 质心是否来自真实节点（false = 回落到亚洲默认点）。 */
  centered: boolean;
}

/**
 * 首帧视角：把**节点质心**（不是节点最多的国家）转到正面。
 *
 * 质心按节点数加权，典型东亚节点会落在东经 115° / 北纬 20° 附近，俯仰用
 * `lat − GLOBE_TILT_DEG` 抵消固定轴倾角。没有可落图节点时回落到东经 110°、
 * 北纬 20°；跨度 < 120° 时自转方式是 `sway`，否则是 `orbit`。
 */
export function globeInitialView(
  nodes: readonly GlobeCountryNode[],
): GlobeInitialView {
  const centroid = globeNodeCentroid(nodes);
  const lon = centroid?.lon ?? GLOBE_DEFAULT_FACING_LON;
  const lat = centroid?.lat ?? GLOBE_DEFAULT_FACING_LAT;
  const view = globeFacingView(lon, lat);
  return {
    rotationRad: view.rotationRad,
    pitchDeg: view.pitchDeg,
    lon,
    lat,
    spanDeg: globeNodeLongitudeSpan(nodes),
    mode: globeSpinMode(nodes),
    centered: centroid !== null,
  };
}


/** 一个国家在地图数据里的质心；没有该国路径 / 非法代码返回 null。 */
export function globeCountryCentroid(
  country: string | null | undefined,
): { lon: number; lat: number } | null {
  if (typeof country !== "string") return null;
  const shape = COUNTRIES[country.trim().toUpperCase()];
  if (!shape) return null;
  return mapPointToLonLat(shape.c);
}

/**
 * 主控连线的目标国家：**全部在线**且不是主控自己。
 *
 * 规则与需求一致：只连在线国家 / 节点；离线、部分离线（含降级）都不画线。
 * 主控为空、代码非法或不在 `worldMapPaths.json` 里时返回空数组，调用方据此
 * 完全不画弧线（master 未配置 / 未公开的现状保持不变）。
 */
export function globeMasterArcTargets(
  nodes: readonly GlobeCountryNode[],
  masterCountry: string | null | undefined,
): GlobeCountryNode[] {
  const master =
    typeof masterCountry === "string"
      ? masterCountry.trim().toUpperCase()
      : "";
  if (!/^[A-Z]{2}$/.test(master)) return [];
  if (!globeCountryCentroid(master)) return [];
  // 只要该国家还有在线节点就连线：整国离线才不画。
  // 部分离线/降级国家仍会有在线节点，跳过它们会让大多数节点看不到连线。
  return nodes.filter((node) => node.country !== master && node.online > 0);
}

/**
 * 两点之间的大圆采样（经纬度，含首尾）。
 *
 * 用球面线性插值（slerp）而不是经纬度直线：跨 180° 经线或高纬地区时，直线
 * 插值会走到球内、投影后明显变形。`segments` 段返回 `segments + 1` 个点；
 * 非法输入返回空数组，同一点返回空数组（零长度弧没有意义）。
 */
export function globeArcSamples(
  fromLon: number,
  fromLat: number,
  toLon: number,
  toLat: number,
  segments: number = GLOBE_ARC_SEGMENTS,
): GlobeLandSample[] {
  if (
    !Number.isFinite(fromLon) ||
    !Number.isFinite(fromLat) ||
    !Number.isFinite(toLon) ||
    !Number.isFinite(toLat) ||
    !Number.isFinite(segments) ||
    segments < 1
  ) {
    return [];
  }
  const count = Math.max(1, Math.min(256, Math.floor(segments)));
  const from = {
    x: Math.cos(fromLat * DEG) * Math.cos(fromLon * DEG),
    y: Math.sin(fromLat * DEG),
    z: Math.cos(fromLat * DEG) * Math.sin(fromLon * DEG),
  };
  const to = {
    x: Math.cos(toLat * DEG) * Math.cos(toLon * DEG),
    y: Math.sin(toLat * DEG),
    z: Math.cos(toLat * DEG) * Math.sin(toLon * DEG),
  };
  const dot = Math.min(
    1,
    Math.max(-1, from.x * to.x + from.y * to.y + from.z * to.z),
  );
  const omega = Math.acos(dot);
  if (!(omega > 1e-6)) return [];
  const sinOmega = Math.sin(omega);
  const samples: GlobeLandSample[] = [];
  for (let index = 0; index <= count; index += 1) {
    const t = index / count;
    const a = Math.sin((1 - t) * omega) / sinOmega;
    const b = Math.sin(t * omega) / sinOmega;
    const x = from.x * a + to.x * b;
    const y = from.y * a + to.y * b;
    const z = from.z * a + to.z * b;
    const length = Math.hypot(x, y, z) || 1;
    const ny = Math.min(1, Math.max(-1, y / length));
    samples.push({
      lon: Math.round(Math.atan2(z, x) / DEG * 1_000) / 1_000,
      lat: Math.round(Math.asin(ny) / DEG * 1_000) / 1_000,
    });
  }
  return samples;
}

/**
 * 虚线流动偏移（画布坐标）。
 *
 * 负值让虚线沿路径向前走；`elapsedMs` 每走完 `periodMs` 恰好前进一个
 * 「实线 + 间隔」周期，所以看起来是匀速、无缝的。非法输入返回 0。
 */
export function globeArcDashOffset(
  elapsedMs: number,
  periodMs: number = GLOBE_ARC_DASH_PERIOD_MS,
  dashPx: number = GLOBE_ARC_DASH_PX,
  gapPx: number = GLOBE_ARC_GAP_PX,
): number {
  if (
    !Number.isFinite(elapsedMs) ||
    !Number.isFinite(periodMs) ||
    periodMs <= 0 ||
    !Number.isFinite(dashPx) ||
    !Number.isFinite(gapPx) ||
    dashPx <= 0 ||
    gapPx < 0
  ) {
    return 0;
  }
  const pattern = dashPx + gapPx;
  if (pattern <= 0) return 0;
  const phase = (((elapsedMs % periodMs) + periodMs) % periodMs) / periodMs;
  if (phase === 0) return 0;
  return -phase * pattern;
}

/** 加权中心所需的「国家 + 节点数」；`country` 为 null 的节点无法落图。 */
export interface GlobeWeightedCountry {
  country: string | null;
  total: number;
}

/** 一组国家的加权地理中心。 */
export interface GlobeWeightedCenter {
  /** -180..180。 */
  lon: number;
  /** -90..90。 */
  lat: number;
  /** 参与加权的节点总数。 */
  total: number;
  /** 参与加权的国家数。 */
  countries: number;
}

/** 经度归一化到 [-180, 180)。 */
function normalizeLonDeg(lon: number): number {
  if (!Number.isFinite(lon)) return 0;
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * 按节点数加权的地理中心（经纬度）。
 *
 * 经度用圆周平均（`atan2(Σsin, Σcos)`）而不是直接算术平均：跨 180° 经线
 * 的大洲（大洋洲、白令海峡两侧）不会被算到地球另一侧；纬度和权重仍是普通
 * 加权平均。没有可落图的国家 / 权重全为 0 时返回 null。
 *
 * `total` 忽略非有限值与非正数；同一份输入重复执行结果稳定。
 */
export function globeWeightedCenter(
  countries: readonly GlobeWeightedCountry[],
): GlobeWeightedCenter | null {
  let sinSum = 0;
  let cosSum = 0;
  let lonSum = 0;
  let latSum = 0;
  let total = 0;
  let count = 0;

  for (const item of countries) {
    const weight = item.total;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const centroid = globeCountryCentroid(item.country);
    if (!centroid) continue;
    const lonRad = centroid.lon * DEG;
    sinSum += Math.sin(lonRad) * weight;
    cosSum += Math.cos(lonRad) * weight;
    lonSum += centroid.lon * weight;
    latSum += centroid.lat * weight;
    total += weight;
    count += 1;
  }

  if (count === 0 || total <= 0) return null;

  // 等权反向（sin / cos 恰好抵消）时圆周平均没有方向，退回算术平均，
  // 至少仍然按权重落在两者之间，不会突然跳到 0°。
  const magnitude = Math.hypot(sinSum, cosSum);
  const lon =
    magnitude < 1e-9
      ? normalizeLonDeg(lonSum / total)
      : normalizeLonDeg((Math.atan2(sinSum, cosSum) * 180) / Math.PI);

  return { lon, lat: latSum / total, total, countries: count };
}

/**
 * 两个角度（弧度）之间的最短有向差，落在 (-π, π]。
 *
 * 从 350° 转到 10° 是 +20° 而不是 -340°；惯性速度与聚焦补间都走这里，
 * 不会因为 `normalizeGlobeRotation` 的 0..2π 归一化而反向转一整圈。
 */
export function globeAngleDelta(fromRad: number, toRad: number): number {
  if (!Number.isFinite(fromRad) || !Number.isFinite(toRad)) return 0;
  const raw = (((toRad - fromRad) % TAU) + TAU) % TAU;
  return raw > Math.PI ? raw - TAU : raw;
}

/** `ease-out` 三次曲线：0 → 0、1 → 1，前段快后段稳。 */
export function globeEaseOut(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  const clamped = Math.min(1, Math.max(0, progress));
  const inverse = 1 - clamped;
  return 1 - inverse * inverse * inverse;
}

/**
 * 聚焦补间的旋转角：从 `fromRad` 沿最短方向转到 `toRad`。
 *
 * `progress` 是 0..1 的线性时间进度，内部再做 `ease-out`；非法值按 0 处理。
 * 返回值始终归一化到 [0, 2π)。
 */
export function globeTweenRotation(
  fromRad: number,
  toRad: number,
  progress: number,
): number {
  if (!Number.isFinite(fromRad) || !Number.isFinite(toRad)) {
    return normalizeGlobeRotation(fromRad);
  }
  return normalizeGlobeRotation(
    fromRad + globeAngleDelta(fromRad, toRad) * globeEaseOut(progress),
  );
}

/** 让某个经纬度正对屏幕所需的旋转 / 俯仰。 */
export interface GlobeFacingView {
  /** 自转角（弧度，0..2π）。 */
  rotationRad: number;
  /** 俯仰（度，已钳制在 ±35°）。 */
  pitchDeg: number;
}

/**
 * 经纬度 → 正对镜头所需的视角。
 *
 * 正交投影里，`rotation = lon` 使该点落在水平中线上；垂直方向要抵消固定
 * 轴倾角，`pitch = lat - GLOBE_TILT_DEG`，再按拖拽同一把尺子钳到 ±35°。
 * 高纬度地区会因钳制留下几度偏差，这是「不把球翻个底朝天」的代价。
 */
export function globeFacingView(
  lonDeg: number,
  latDeg: number,
): GlobeFacingView {
  if (!Number.isFinite(lonDeg) || !Number.isFinite(latDeg)) {
    return { rotationRad: 0, pitchDeg: 0 };
  }
  return {
    rotationRad: normalizeGlobeRotation(lonDeg * DEG),
    pitchDeg: clampGlobePitch(latDeg - GLOBE_TILT_DEG),
  };
}

/** 指针采样：某时刻的自转角。 */
export interface GlobeRotationSample {
  rotationRad: number;
  timeMs: number;
}

/**
 * 松手角速度（弧度/秒），只取最后 `windowMs` 内的采样。
 *
 * 用逐段最短差累加，跨 0 / 2π 不会算出反向速度；窗口内少于两个有效采样、
 * 时间差非正或采样太旧（最后一条已超出窗口）都返回 0 —— 停住再松手没有惯性。
 */
export function globeRotationVelocity(
  samples: readonly GlobeRotationSample[],
  nowMs: number,
  windowMs: number = GLOBE_INERTIA_WINDOW_MS,
): number {
  if (!Number.isFinite(nowMs) || samples.length < 2) return 0;
  const window =
    Number.isFinite(windowMs) && windowMs > 0
      ? windowMs
      : GLOBE_INERTIA_WINDOW_MS;
  const recent = samples
    .filter(
      (sample) =>
        Number.isFinite(sample.rotationRad) &&
        Number.isFinite(sample.timeMs) &&
        sample.timeMs <= nowMs + 1 &&
        nowMs - sample.timeMs <= window,
    )
    .sort((a, b) => a.timeMs - b.timeMs);
  if (recent.length < 2) return 0;

  let delta = 0;
  for (let index = 1; index < recent.length; index += 1) {
    delta += globeAngleDelta(
      recent[index - 1].rotationRad,
      recent[index].rotationRad,
    );
  }
  const elapsedSeconds = (recent[recent.length - 1].timeMs - recent[0].timeMs) / 1000;
  if (!(elapsedSeconds > 0)) return 0;
  return delta / elapsedSeconds;
}

/** 惯性状态：角度、当前角速度、已持续时间。 */
export interface GlobeInertiaState {
  rotationRad: number;
  velocityRadPerSec: number;
  elapsedMs: number;
}

/** 一帧惯性后的状态；`active = false` 表示惯性结束。 */
export interface GlobeInertiaStep {
  state: GlobeInertiaState;
  active: boolean;
}

/**
 * 推进一帧惯性。
 *
 * - 角速度按 60fps 归一：`velocity *= 0.94^(dt/16.67ms)`，所以掉帧时也是
 *   「0.94/帧」而不是按秒突然衰减；
 * - 角度用衰减后的速度推进，并归一化到 [0, 2π)；
 * - 超过 `GLOBE_INERTIA_MAX_MS` 或速度低于 `GLOBE_INERTIA_MIN_SPEED` 时
 *   `active = false`，该帧的角度仍然返回，调用方停在最后一帧。
 * - 非法 dt 按 0 处理（只返回当前状态），不会产生 NaN。
 */
export function globeInertiaStep(
  state: GlobeInertiaState,
  dtMs: number,
): GlobeInertiaStep {
  const dt =
    Number.isFinite(dtMs) && dtMs > 0 ? Math.min(100, dtMs) : 0;
  const frames = dt / (1000 / 60);
  const velocity = Number.isFinite(state.velocityRadPerSec)
    ? state.velocityRadPerSec * Math.pow(GLOBE_INERTIA_DECAY, frames)
    : 0;
  const rotation = normalizeGlobeRotation(
    state.rotationRad + velocity * (dt / 1000),
  );
  const elapsed = (Number.isFinite(state.elapsedMs) ? state.elapsedMs : 0) + dt;
  const active =
    elapsed < GLOBE_INERTIA_MAX_MS &&
    Math.abs(velocity) >= GLOBE_INERTIA_MIN_SPEED;
  return {
    state: { rotationRad: rotation, velocityRadPerSec: velocity, elapsedMs: elapsed },
    active,
  };
}

/**
 * 到球心的余弦衰减：圆心 1、球缘 0。
 *
 * `x` / `y` 是 `globeDiscOffset` 返回的、相对球心的屏幕偏移（同一单位），
 * `radius` 是球半径。距离超过半径时按 1 处理，不会出现负值。
 */
export function globeRadialFalloff(
  x: number,
  y: number,
  radius: number,
): number {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(radius) ||
    radius <= 0
  ) {
    return 0;
  }
  const distance = Math.min(1, Math.hypot(x, y) / radius);
  return Math.cos((distance * Math.PI) / 2);
}

/** 点大小倍率：球心 1、球缘 `GLOBE_DOT_EDGE_SCALE`。 */
export function globeDotSize(falloff: number): number {
  const clamped = Number.isFinite(falloff)
    ? Math.min(1, Math.max(0, falloff))
    : 0;
  return GLOBE_DOT_EDGE_SCALE + (1 - GLOBE_DOT_EDGE_SCALE) * clamped;
}

/**
 * 左上光源倍率：输入屏幕偏移（向右 / 向下为正），左上 > 1、右下 < 1。
 *
 * 用 `(-nx - ny) / √2` 做方向投影：左上角为 +1、右下角为 -1，中间为 0。
 * 非有限值回到 1，不影响绘制。
 */
export function globeLightFactor(
  x: number,
  y: number,
  radius: number,
): number {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(radius) ||
    radius <= 0
  ) {
    return 1;
  }
  const nx = Math.min(1, Math.max(-1, x / radius));
  const ny = Math.min(1, Math.max(-1, y / radius));
  return 1 + GLOBE_LIGHT_STRENGTH * ((-nx - ny) / Math.SQRT2);
}

/**
 * 陆地点最终透明度：按传入的球心 / 球缘区间做余弦衰减，再乘左上光源。
 *
 * 默认是亮色的 0.25–0.7；暗色传 `0.9 / 0.5`（`GLOBE_DOT_ALPHA_DARK`）。
 * 光源倍率（0.84–1.16）只调整「亮面更实、暗面更淡」的倾向，最终钳在
 * `[edgeAlpha, centerAlpha]` 内；球心不会超过上限，球缘也不会掉到下限以下。
 * `centerAlpha` / `edgeAlpha` 非正或非有限时返回 0（调用方据此跳过该点）；
 * `edgeAlpha` 大于 `centerAlpha` 时自动夹到上限，不会出现反向区间。
 */
export function globeDotAlpha(
  x: number,
  y: number,
  radius: number,
  centerAlpha: number = GLOBE_DOT_CENTER_ALPHA,
  edgeAlpha: number = GLOBE_DOT_EDGE_ALPHA,
): number {
  if (!Number.isFinite(centerAlpha) || centerAlpha <= 0) return 0;
  const center = Math.min(1, centerAlpha);
  const edge =
    Number.isFinite(edgeAlpha) && edgeAlpha > 0
      ? Math.min(edgeAlpha, center)
      : 0;
  const falloff = globeRadialFalloff(x, y, radius);
  const light = globeLightFactor(x, y, radius);
  return Math.min(
    center,
    Math.max(edge, edge + (center - edge) * falloff * light),
  );
}

/**
 * 从陆地遮罩里按经纬网格取点，只保留 alpha 达到阈值的格子。
 *
 * 网格以本初子午线 / 赤道为锚，固定从 -180°、-84° 起步，因此同一份遮罩
 * 每次得到完全相同的点列（顺序、数量、坐标都不抖）。返回顺序为
 * 纬度从南到北、经度从西到东。
 */
export function globeSamplesFromMask(
  mask: GlobeLandMask,
  stepDeg: number = GLOBE_SAMPLE_STEP_DEG,
  alphaThreshold: number = 128,
): GlobeLandSample[] {
  const { width, height, alpha } = mask;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 2 ||
    height < 2 ||
    !alpha ||
    alpha.length < width * height
  ) {
    return [];
  }
  if (!Number.isFinite(stepDeg) || stepDeg <= 0) return [];

  const step = Math.max(0.25, Math.min(30, stepDeg));
  const latRows = Math.floor(GLOBE_LAT_LIMIT_DEG / step);
  const lonColumns = Math.floor(360 / step);
  const samples: GlobeLandSample[] = [];

  const round = (value: number) => Math.round(value * 1_000) / 1_000;

  for (let row = -latRows; row <= latRows; row += 1) {
    const lat = round(row * step);
    const py = Math.min(
      height - 1,
      Math.max(0, Math.round(((90 - lat) / 180) * (height - 1))),
    );
    for (let column = 0; column < lonColumns; column += 1) {
      const lon = round(-180 + column * step);
      const px = Math.min(
        width - 1,
        Math.max(0, Math.round(((lon + 180) / 360) * (width - 1))),
      );
      if (alpha[py * width + px] >= alphaThreshold) {
        samples.push({ lon, lat });
      }
    }
  }

  return samples;
}

/**
 * Fibonacci 球面候选点数。
 *
 * 陆地约占球面 29%，22000 个等面积候选筛完约 6800 个陆地点；和旧版 1.5°
 * 经纬网格的 7000 点左右同一量级，所以每帧投影成本几乎没有变化。
 */
export const GLOBE_FIBONACCI_CANDIDATES = 22_000;

/** 黄金角（度）：相邻候选点的经度差，sphere 上最均匀的螺旋。 */
export const GLOBE_FIBONACCI_GOLDEN_ANGLE_DEG = 137.50776405003785;

/**
 * 在球面上按 Fibonacci 螺旋取 `count` 个**等面积**点。
 *
 * 关键在 `z = 1 − (2i + 1) / count`：z 在 [-1, 1] 上等距，纬度取 `asin(z)`，
 * 因此每个纬度带分到的点数正比于 `cos(lat)`（球面面积元），极点附近不会
 * 像经纬网格那样挤成一圈，也不会出现同心条纹 / 摩尔纹。经度按黄金角递进，
 * 相邻点既不重合也不对齐成经线。
 *
 * 返回顺序为 i 递增（北 → 南）；`latLimit` 之外的点直接丢弃（南极洲已从
 * 地图数据中移除）。非整数 / 非正 count 返回空数组，结果完全确定。
 */
export function globeFibonacciSamples(
  count: number = GLOBE_FIBONACCI_CANDIDATES,
  latLimit: number = GLOBE_LAT_LIMIT_DEG,
): GlobeLandSample[] {
  if (!Number.isInteger(count) || count < 1) return [];
  const limit =
    Number.isFinite(latLimit) && latLimit >= 0
      ? Math.min(90, latLimit)
      : GLOBE_LAT_LIMIT_DEG;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const round = (value: number) => Math.round(value * 1_000) / 1_000;
  const samples: GlobeLandSample[] = [];

  for (let index = 0; index < count; index += 1) {
    // 等面积：z 等距，纬度 asin(z)；+0.5 让点落在每层的中心而不是边界。
    const z = 1 - (2 * index + 1) / count;
    const lat = Math.asin(Math.min(1, Math.max(-1, z))) / DEG;
    if (lat < -limit || lat > limit) continue;
    const lonRad = ((index * golden) % TAU + TAU) % TAU;
    samples.push({
      lon: round(lonRad / DEG - 180),
      lat: round(lat),
    });
  }

  return samples;
}

/** Fibonacci 候选点按国家图集筛完陆地后的结果。 */
export interface GlobeFibonacciLandSampling {
  /** 取了多少个球面候选点（等面积，含海洋）。 */
  candidates: number;
  /** 筛选后的陆地点，顺序与候选点一致。 */
  samples: GlobeLandSample[];
  /** 与 `samples` 等长的国家索引，-1 不会出现在这里（海洋已剔除）。 */
  countryIndices: Int16Array;
}

/**
 * Fibonacci 球面取点 + 国家图集筛陆地。
 *
 * 图集本身就是「这个经纬度属于哪个国家」的权威归属（`worldMapPaths.json`
 * 栅格化而来），所以海洋点（索引 -1）被剔除；留下来的点密度处处一致，
 * 大陆轮廓仍由国家边界决定。`radius` 是图集邻域多数表决半径（默认 2）。
 */
export function globeFibonacciLandSamples(
  candidates: number,
  atlas: GlobeCountryAtlas,
  radius: number = 2,
  latLimit: number = GLOBE_LAT_LIMIT_DEG,
): GlobeFibonacciLandSampling {
  const points = globeFibonacciSamples(candidates, latLimit);
  if (points.length === 0) {
    return {
      candidates: Math.max(0, Math.floor(candidates) || 0),
      samples: [],
      countryIndices: new Int16Array(0),
    };
  }
  const indices = globeSamplesCountryIndices(points, atlas, radius);
  const samples: GlobeLandSample[] = [];
  const kept: number[] = [];
  for (let index = 0; index < points.length; index += 1) {
    if (indices[index] < 0) continue;
    samples.push(points[index]);
    kept.push(indices[index]);
  }
  return {
    candidates: points.length,
    samples,
    countryIndices: Int16Array.from(kept),
  };
}

/** 一个国家在图集里的编码颜色：索引 i 用 R 通道 i+1 表示，0 留给海洋。 */
export interface GlobeCountryColor {
  /** 两位大写 ISO2。 */
  country: string;
  /** 0 起的索引，和 `GlobeCountryAtlas.countries` 的下标一致。 */
  index: number;
  /** 交给 canvas `fillStyle` 的 `rgb(i+1, 0, 0)`。 */
  color: string;
}

/**
 * 国家 → 唯一颜色（R 通道编码）。
 *
 * 去重、按 ISO2 升序，保证同一份地图每次得到同一套颜色（重复执行稳定）。
 * 超过 254 个国家的部分直接丢弃：R 通道只有 1..255，编码不了更多。
 * 只接受 `^[A-Za-z]{2}$`，非法值跳过，避免把脏数据带进图集。
 */
export function globeCountryColorTable(
  countries: readonly string[],
): GlobeCountryColor[] {
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const raw of countries) {
    if (typeof raw !== "string") continue;
    const code = raw.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code) || seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  codes.sort();
  return codes.slice(0, GLOBE_ATLAS_MAX_COUNTRIES).map((country, index) => ({
    country,
    index,
    color: `rgb(${index + 1}, 0, 0)`,
  }));
}

/**
 * 离屏国家图集：等距圆柱投影下逐像素的「国家索引」。
 *
 * 组件把每个国家用 `globeCountryColorTable` 给出的唯一颜色填进同尺寸的
 * 离屏 canvas，再一次性读出 R 通道；`red[i] = 0` 表示海洋 / 没有国家，
 * `red[i] = n` 表示 `countries[n - 1]`。只构建一次并模块级缓存。
 */
export interface GlobeCountryAtlas {
  width: number;
  height: number;
  /** 行优先的 R 通道；值域 0..countries.length。长度 >= width * height。 */
  red: ArrayLike<number>;
  /** 索引 → ISO2，与 `globeCountryColorTable` 的顺序一致。 */
  countries: readonly string[];
}

/**
 * 取邻域里出现次数最多的国家索引（票数相同时取离中心更近的）。
 *
 * 抗锯齿会让国界线上的 1px 混成第三种 R 值，恰好也可能是一个合法索引；
 * 因此不直接读中心像素，而是在 (2r+1)² 邻域里「多数表决」。空邻域返回 -1。
 */
function pickAtlasCountry(
  red: ArrayLike<number>,
  width: number,
  height: number,
  px: number,
  py: number,
  radius: number,
  count: number,
  tally: Uint16Array,
  touched: Int32Array,
): number {
  let touchedCount = 0;
  for (let dy = -radius; dy <= radius; dy += 1) {
    const y = py + dy;
    if (y < 0 || y >= height) continue;
    for (let dx = -radius; dx <= radius; dx += 1) {
      const x = px + dx;
      if (x < 0 || x >= width) continue;
      const value = Math.round(red[y * width + x]);
      if (value < 1 || value > count) continue;
      const index = value - 1;
      if (tally[index] === 0) touched[touchedCount++] = index;
      tally[index] += 1;
    }
  }

  let bestCount = 0;
  for (let i = 0; i < touchedCount; i += 1) {
    const index = touched[i];
    if (tally[index] > bestCount) bestCount = tally[index];
  }

  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  if (bestCount > 0) {
    for (let dy = -radius; dy <= radius; dy += 1) {
      const y = py + dy;
      if (y < 0 || y >= height) continue;
      for (let dx = -radius; dx <= radius; dx += 1) {
        const x = px + dx;
        if (x < 0 || x >= width) continue;
        const value = Math.round(red[y * width + x]);
        if (value < 1 || value > count) continue;
        const index = value - 1;
        if (tally[index] !== bestCount) continue;
        const distance = dx * dx + dy * dy;
        if (distance < bestDistance || (distance === bestDistance && index < bestIndex)) {
          bestDistance = distance;
          bestIndex = index;
        }
      }
    }
  }

  for (let i = 0; i < touchedCount; i += 1) tally[touched[i]] = 0;
  return bestIndex;
}

/** 合法图集：宽高是 >=2 的整数，R 通道长度够，且至少编码了一个国家。 */
function validAtlas(atlas: GlobeCountryAtlas | null | undefined): boolean {
  return (
    atlas !== null &&
    atlas !== undefined &&
    Number.isInteger(atlas.width) &&
    Number.isInteger(atlas.height) &&
    atlas.width >= 2 &&
    atlas.height >= 2 &&
    atlas.countries.length > 0 &&
    atlas.red.length >= atlas.width * atlas.height
  );
}

/**
 * 某个经纬度落在哪个国家（0 起索引），没有国家返回 -1。
 *
 * 图集坐标与 `globeSamplesFromMask` 共用等距圆柱投影（`x = (lon+180)/360*W`、
 * `y = (90-lat)/180*H`），因此同一次采样与归属判定不会错位。`radius` 是
 * 邻域半径（像素），默认 2（5×5 多数表决）；非法 / 越界输入返回 -1。
 */
export function globeCountryIndexAt(
  atlas: GlobeCountryAtlas,
  lon: number,
  lat: number,
  radius: number = 2,
): number {
  if (!validAtlas(atlas)) return -1;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return -1;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return -1;
  const width = atlas.width;
  const height = atlas.height;
  const px = Math.min(
    width - 1,
    Math.max(0, Math.round(((lon + 180) / 360) * (width - 1))),
  );
  const py = Math.min(
    height - 1,
    Math.max(0, Math.round(((90 - lat) / 180) * (height - 1))),
  );
  const reach = Number.isFinite(radius)
    ? Math.min(4, Math.max(0, Math.floor(radius)))
    : 2;
  const count = atlas.countries.length;
  const tally = new Uint16Array(count);
  const touched = new Int32Array(count);
  return pickAtlasCountry(
    atlas.red,
    width,
    height,
    px,
    py,
    reach,
    count,
    tally,
    touched,
  );
}

/**
 * 批量给陆地点标国家：一次分配、复用计票数组，7000 个点也只是一次线性扫描。
 *
 * 返回与 `samples` 等长的 Int16Array，-1 表示没落进任何国家（海岸线 / 无效
 * 图集）。这是「所有陆地点按国家着色」的数据来源，和逐点调用
 * `globeCountryIndexAt` 结果一致，但不会为每个点单独分配数组。
 */
export function globeSamplesCountryIndices(
  samples: readonly GlobeLandSample[],
  atlas: GlobeCountryAtlas,
  radius: number = 2,
): Int16Array {
  const indices = new Int16Array(samples.length).fill(-1);
  if (!validAtlas(atlas) || samples.length === 0) return indices;
  const width = atlas.width;
  const height = atlas.height;
  const count = atlas.countries.length;
  const reach = Number.isFinite(radius)
    ? Math.min(4, Math.max(0, Math.floor(radius)))
    : 2;
  const tally = new Uint16Array(count);
  const touched = new Int32Array(count);

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    const lon = sample.lon;
    const lat = sample.lat;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) continue;
    const px = Math.min(
      width - 1,
      Math.max(0, Math.round(((lon + 180) / 360) * (width - 1))),
    );
    const py = Math.min(
      height - 1,
      Math.max(0, Math.round(((90 - lat) / 180) * (height - 1))),
    );
    indices[i] = pickAtlasCountry(
      atlas.red,
      width,
      height,
      px,
      py,
      reach,
      count,
      tally,
      touched,
    );
  }

  return indices;
}
