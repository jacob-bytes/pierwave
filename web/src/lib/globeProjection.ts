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
 * 固定轴倾角。不是需求里的「旋转」，只是让极点稍微偏出画面中线，
 * 陆地不至于上下对称；所有投影共用同一个值，方便单测。
 */
export const GLOBE_TILT_DEG = 12;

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

/**
 * 节点圆点半径（屏幕 CSS 像素）下限 / 上限。
 *
 * 2–4.5px：1 台 2px（d4）、2 台 3px（d6）、4 台 4px（d8）、8 台 4.5px（d9）。
 * 节点数再多也不超过 9px 直径：球面上是「一盏灯」，不是一块色斑；描边
 * 2px 卡片色在圆点外侧再补一圈，小地方也能从点阵里跳出来。
 */
export const GLOBE_NODE_MIN_RADIUS = 2;
export const GLOBE_NODE_MAX_RADIUS = 4.5;

/** 点阵透明度随正交深度衰减的指数：`alpha ≈ z^0.22`。 */
export const GLOBE_DEPTH_EXPONENT = 0.22;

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
 * 松手后恢复自动旋转的等待时间（毫秒）。
 *
 * 保留旧导出给仍引用它的验收脚本；新惯性链路以 `GLOBE_INERTIA_MAX_MS`
 * 为准，松手后惯性结束即恢复自转。
 */
export const GLOBE_DRAG_RESUME_MS = 1500;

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
 * 有节点的国家，陆地点阵的不透明度。
 *
 * 与中性陆地点（0.35）拉开层级：亮区压不过节点圆点本身，但要明显高于
 * 没有节点的陆地点；颜色仍只来自 `--globe-online` / `--globe-partial` /
 * `--globe-offline`。
 */
export const GLOBE_COUNTRY_DOT_ALPHA = 0.8;

/**
 * 没有节点的国家，陆地点阵的不透明度。
 *
 * 降到 0.35：中性陆地退成一层很淡的底纹，「哪些国家有节点」一眼可见。
 * 亮色下 `--globe-dot` 取 #727a8c，0.35 叠在页面底色上约 #c9ccd4。
 */
export const GLOBE_NEUTRAL_DOT_ALPHA = 0.35;

/** 离屏国家图集最多能编码多少个国家：R 通道 1..255，0 留给海洋。 */
export const GLOBE_ATLAS_MAX_COUNTRIES = 254;

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

interface CountryShape {
  d: string;
  c: [number, number];
}

const COUNTRIES = worldMapPaths as unknown as Record<string, CountryShape>;

/** 地球只需要「这个国家在哪里、有几台、是否离线」，不关心地址与名称。 */
export interface GlobeServer {
  id: string;
  name?: string;
  country_code?: string | null;
  online: boolean;
}

/**
 * 国家节点的状态，决定圆点颜色：
 * - `online`  该国全部在线 → success（绿）；
 * - `partial` 该国部分离线 → warning（橙）；
 * - `offline` 该国全部离线 → destructive（红）。
 *
 * 三档只由「在线 / 离线台数」推出，不引入第四种状态，也不自造颜色。
 */
export type GlobeCountryStatus = "online" | "partial" | "offline";

/** 一个国家在地球上的落点：经纬度来自 `worldMapPaths.json` 的质心。 */
export interface GlobeCountryNode {
  /** 两位大写 ISO2。 */
  country: string;
  total: number;
  online: number;
  offline: number;
  /** 由在线 / 离线台数推出的状态色；见 `globeCountryStatus`。 */
  status: GlobeCountryStatus;
  /** 最多 3 个节点名：离线优先，其余按名称排序，重复执行稳定。 */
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
): GlobeCountryStatus {
  const onlineCount =
    Number.isFinite(online) && online > 0 ? Math.floor(online) : 0;
  const offlineCount =
    Number.isFinite(offline) && offline > 0 ? Math.floor(offline) : 0;
  if (onlineCount > 0 && offlineCount === 0) return "online";
  if (onlineCount === 0) return "offline";
  return "partial";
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
      names: { name: string; offline: boolean }[];
    }
  >();

  for (const server of servers) {
    const country = normalizeCountryCode(server.country_code);
    if (!country || !COUNTRIES[country]) continue;
    let entry = byCountry.get(country);
    if (!entry) {
      entry = { total: 0, online: 0, offline: 0, names: [] };
      byCountry.set(country, entry);
    }
    entry.total += 1;
    if (server.online) entry.online += 1;
    else entry.offline += 1;
    const name = server.name?.trim() || server.id;
    entry.names.push({ name, offline: !server.online });
  }

  const result: GlobeCountryNode[] = [];
  for (const [country, entry] of byCountry) {
    const anchor = mapPointToLonLat(COUNTRIES[country].c);
    if (!anchor) continue;
    const topNames = [...entry.names]
      .sort((a, b) => {
        if (a.offline !== b.offline) return a.offline ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, GLOBE_TOOLTIP_NAMES)
      .map((item) => item.name);
    result.push({
      country,
      total: entry.total,
      online: entry.online,
      offline: entry.offline,
      status: globeCountryStatus(entry.online, entry.offline),
      topNames,
      lon: anchor.lon,
      lat: anchor.lat,
    });
  }

  return result.sort((a, b) => a.country.localeCompare(b.country));
}

/**
 * 国家节点数 → 圆点半径（2–4.5px，屏幕像素）。
 *
 * 1 台 2px、2 台 3px、4 台 4px、8 台及以上封顶 4.5px；直径落在 4–9px。
 * 小地区（HK / SG）与大国用同一套尺寸，不靠文字说明。
 */
export function globeNodeRadius(total: number): number {
  const count =
    Number.isFinite(total) && total > 0 ? Math.floor(total) : 1;
  return Math.min(
    GLOBE_NODE_MAX_RADIUS,
    GLOBE_NODE_MIN_RADIUS + Math.log2(count),
  );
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
 * 「呼吸环」与 reduced-motion 的朝向都基于它，选择逻辑只写一份。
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

/** 一个国家在地图数据里的质心；没有该国路径 / 非法代码返回 null。 */
export function globeCountryCentroid(
  country: string | null | undefined,
): { lon: number; lat: number } | null {
  if (typeof country !== "string") return null;
  const shape = COUNTRIES[country.trim().toUpperCase()];
  if (!shape) return null;
  return mapPointToLonLat(shape.c);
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

/** 汇总节点呼吸环的周期（毫秒）。 */
export const GLOBE_BREATH_PERIOD_MS = 2400;

/**
 * 呼吸环相位：0 → 1 → 0 的余弦波，周期 2.4s。
 *
 * 环半径与透明度都由这一个 0..1 值推导，避免在组件里再写一份时间计算。
 * 非有限值返回 0（环落在最小半径），负时间按周期取模。
 */
export function globeRingPulse(nowMs: number): number {
  if (!Number.isFinite(nowMs)) return 0;
  const cycle =
    ((nowMs % GLOBE_BREATH_PERIOD_MS) + GLOBE_BREATH_PERIOD_MS) /
    GLOBE_BREATH_PERIOD_MS;
  const phase = (cycle % 1) * TAU;
  return (1 - Math.cos(phase)) / 2;
}

/** 深度 z → 点阵透明度；0 完全隐去，1 为满不透明度。 */
export function globeDepthAlpha(z: number): number {
  if (!Number.isFinite(z)) return 0;
  const clamped = Math.min(1, Math.max(0, z));
  return Math.pow(clamped, GLOBE_DEPTH_EXPONENT);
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
