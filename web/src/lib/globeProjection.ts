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

/** 地球自转角速度（弧度/秒）。与需求一致：约 9.2°/s，一圈约 39 秒。 */
export const GLOBE_ROTATION_SPEED = 0.16;

/**
 * 固定轴倾角。不是需求里的「旋转」，只是让极点稍微偏出画面中线，
 * 陆地不至于上下对称；所有投影共用同一个值，方便单测。
 */
export const GLOBE_TILT_DEG = 12;

/** 陆地采样经纬网格步长（度）。 */
export const GLOBE_SAMPLE_STEP_DEG = 2;

/**
 * 采样纬度的上限。JSON 里已经去掉南极洲，±84° 之外只剩零星的岛屿；
 * 如果不截断，极点附近的 180 个经度会叠在同一个屏幕点上，白费 draw call。
 */
export const GLOBE_LAT_LIMIT_DEG = 84;

/** 没有节点时默认面向亚洲（东经 110°，中国中部）。 */
export const GLOBE_DEFAULT_FACING_LON = 110;

/** 节点圆点半径（屏幕 CSS 像素）下限 / 上限。 */
export const GLOBE_NODE_MIN_RADIUS = 3;
export const GLOBE_NODE_MAX_RADIUS = 6;

/** 点阵透明度随正交深度衰减的指数：`alpha ≈ z^0.22`。 */
export const GLOBE_DEPTH_EXPONENT = 0.22;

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

/** 一个国家在地球上的落点：经纬度来自 `worldMapPaths.json` 的质心。 */
export interface GlobeCountryNode {
  /** 两位大写 ISO2。 */
  country: string;
  total: number;
  online: number;
  offline: number;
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
 * 国家聚合：按 ISO2 统计总 / 在线 / 离线，并挂上国家质心。
 *
 * 未知国家代码、白名单外代码、地图里没有路径的地区直接跳过（没有落点）。
 * 返回按国家代码升序，重复执行结果稳定。
 */
export function globeCountryNodes(
  servers: readonly GlobeServer[],
): GlobeCountryNode[] {
  const byCountry = new Map<
    string,
    { total: number; online: number; offline: number }
  >();

  for (const server of servers) {
    const country = normalizeCountryCode(server.country_code);
    if (!country || !COUNTRIES[country]) continue;
    let entry = byCountry.get(country);
    if (!entry) {
      entry = { total: 0, online: 0, offline: 0 };
      byCountry.set(country, entry);
    }
    entry.total += 1;
    if (server.online) entry.online += 1;
    else entry.offline += 1;
  }

  const result: GlobeCountryNode[] = [];
  for (const [country, entry] of byCountry) {
    const anchor = mapPointToLonLat(COUNTRIES[country].c);
    if (!anchor) continue;
    result.push({
      country,
      total: entry.total,
      online: entry.online,
      offline: entry.offline,
      lon: anchor.lon,
      lat: anchor.lat,
    });
  }

  return result.sort((a, b) => a.country.localeCompare(b.country));
}

/**
 * 国家节点数 → 圆点半径（3–6px，屏幕像素）。
 *
 * 用 log2 而不是线性：1 台 3px、2 台 4px、4 台 5px、8 台封顶 6px；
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
 * `prefers-reduced-motion` 时静止面向的经度：节点最多的国家质心经度。
 *
 * 一个能落图的国家都没有时回落到亚洲（东经 110°）。
 */
export function globeFacingLongitude(
  countries: readonly GlobeCountryNode[],
): number {
  return globeSummaryCountry(countries)?.lon ?? GLOBE_DEFAULT_FACING_LON;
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
