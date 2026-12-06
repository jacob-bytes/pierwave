/**
 * 概览页 Top 服务器 mini 折线的纯几何计算（不依赖 React / DOM / recharts）。
 *
 * 输入是后端按 `ts` 升序返回的最近 N 个 `server_samples`：每个点带
 * `rx_bps` / `tx_bps`（字节/秒，任一侧可能为 null）。
 *
 * 约定：
 * - **有效点** = rx 或 tx 至少一侧是有限非负数；有效点少于
 *   [`MIN_SPARKLINE_POINTS`] 时返回 `null`，页面显示 `—`，不画线；
 * - 两个方向共用同一个 y 轴最大值，这样两条线的斜率可以直接比较；
 * - null 是**缺口**而不是 0：该点不连线，但仍占一个 x 位置，时间轴不被压缩；
 * - 单个方向少于 2 个有效点时不画该方向的线（一个点画不成趋势）；
 * - 只表达趋势：没有坐标轴、刻度与 tooltip。
 */

/** 少于 3 个有效点画不出趋势，页面显示 `—`。 */
export const MIN_SPARKLINE_POINTS = 3;

/** 输入点：字段名与 `OverviewRatePoint` 保持一致。 */
export interface SparklineInputPoint {
  ts?: number;
  rx_bps?: number | null;
  tx_bps?: number | null;
}

/** 输出：SVG path 的 `d`；某方向没有足够点时为 null。 */
export interface SparklineGeometry {
  rx: string | null;
  tx: string | null;
  /** 有效点数（下发给 aria-label / 测试断言）。 */
  count: number;
}

type Direction = "rx" | "tx";

/** null / 负数 / 非有限数都是「没有数据」，不参与归一化。 */
function valid(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * 把采样点映射成两条 SVG path（0..width / 0..height 的 viewBox 坐标）。
 *
 * `points` 为空、尺寸非法、或有效点不足时返回 `null`。返回值里的 `rx` /
 * `tx` 可能各自为 `null`（该方向没有足够点），但 `count` 一定 >= 3。
 */
export function sparklineGeometry(
  points: readonly SparklineInputPoint[] | null | undefined,
  width: number,
  height: number,
): SparklineGeometry | null {
  if (!points?.length) return null;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  const values = points.map((point) => ({
    rx: valid(point.rx_bps),
    tx: valid(point.tx_bps),
  }));
  let count = 0;
  let max = 0;
  for (const point of values) {
    if (point.rx === null && point.tx === null) continue;
    count += 1;
    max = Math.max(max, point.rx ?? 0, point.tx ?? 0);
  }
  if (count < MIN_SPARKLINE_POINTS) return null;
  // 全是 0 时用 1 做分母，画一条贴底的直线，而不是 NaN。
  const scale = Math.max(1, max);

  // 上下各留 1px，避免 1.25px 的描边在 viewBox 边缘被裁掉。
  const innerHeight = Math.max(0, height - 2);
  const x = (index: number) =>
    values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
  const y = (value: number) => height - 1 - (value / scale) * innerHeight;

  const path = (direction: Direction): string | null => {
    let drawn = 0;
    let penDown = false;
    let d = "";
    values.forEach((point, index) => {
      const value = point[direction];
      if (value === null) {
        // 缺口：抬笔，但下标不变，时间位置仍然保留。
        penDown = false;
        return;
      }
      d += `${penDown ? "L" : "M"}${x(index).toFixed(2)} ${y(value).toFixed(2)} `;
      penDown = true;
      drawn += 1;
    });
    return drawn >= 2 ? d.trim() : null;
  };

  return { rx: path("rx"), tx: path("tx"), count };
}

/**
 * hero 三张迷你图用的通用几何：支持 1–2 条线、零基线或自适应纵轴、面积填充。
 *
 * 与上面的 `sparklineGeometry` 刻意分开：那个函数服务于概览页 Top 服务器
 * （固定零基线、双方向、没有面积），已经被现有页面与测试钉住；这里不复制
 * 它的边界，而是补上 hero 需要的三种能力：
 *
 * - **单线**：延迟 / 可用率只画一条折线；
 * - **自适应纵轴**（`zeroBased: false`）：延迟 18–62 ms、可用率 97–100%
 *   这种窄区间，零基线会把变化压成一条直线，看不出趋势；
 * - **面积**：延迟 / 可用率 / 累计流量在线下方填一层淡渐变，面积从零基线
 *   闭合，不另造色相；hero 的速率图不启用面积，只画两条线。
 *
 * 三条不变量：
 * - null / 负数 / 非有限数是**缺口**，不是 0：默认抬笔不连线，但保留 x 位置；
 *   打开 `bridgeGaps` 时改为沿底部基线连续走，缺口段由 `gapPath` 单独上色；
 *   平滑模式下缺口两侧各让出 [`GAP_TRANSITION_SLOTS`] 个采样槽做 S 形过渡，
 *   下落 / 抬升不再是竖直直角，中段仍然贴底；
 * - 真实 0 是有效数据：零基线下贴底画线；
 * - 一条线里没有任何**连续两个**有效点时，`path` 为 null（孤立点画不成趋势）。
 */
export interface MultiSparkSeriesInput {
  values: readonly (number | null | undefined)[];
  /** true 时额外输出闭合到底部的面积 path。 */
  area?: boolean;
}

export interface MultiSparkSeriesGeometry {
  /** 折线 path；没有连续两个有效点时为 null。 */
  path: string | null;
  /** 面积 path；每段独立闭合，没有可画线段时为 null。 */
  area: string | null;
  /**
   * 无数据区间的贴底补线；`bridgeGaps` 关闭、没有缺口、或整条线没有数据时为 null。
   * 由调用方用 muted 色画在折线之上，折线本身仍是一条连续 path。平滑模式下
   * 补线还包含缺口两侧的 S 形过渡，和主折线的同一段逐点重合。
   */
  gapPath: string | null;
  /** 每个采样位置的坐标；null = 该位置没有数据（tooltip 取数用）。 */
  points: ({ x: number; y: number } | null)[];
}

export interface MultiSparkGeometry {
  series: MultiSparkSeriesGeometry[];
  /** 至少一条线有数据的采样位置数。 */
  count: number;
  /** 参与归一化的最小值（原始单位）。 */
  min: number;
  /** 参与归一化的最大值（原始单位）。 */
  max: number;
}

export interface MultiSparkOptions {
  /** true：纵轴底固定为 0（速率）；false：按 min–max 自适应（延迟）。 */
  zeroBased?: boolean;
  /**
   * 固定纵轴范围，优先于 `zeroBased`。可用率用 `[0, 1]`：100% 永远在顶部，
   * 99% 与 93% 的差别不会被自适应放大成满屏锯齿。
   */
  domain?: readonly [number, number];
  /**
   * 自适应纵轴的**最小量程**（原始单位）。数据跨度小于它时，把 domain 以
   * 数据中点为圆心撑到 minSpan，让近乎平的数据保持平，而不是把 1–2 个单位的
   * 噪声放大成满屏锯齿。`domain` / `zeroBased` 优先，传了它们就忽略 minSpan。
   *
   * Hero 各图的取值：延迟 10ms、速率 1MB/s、流量 1GB；可用率固定 0–100%，
   * 本身就是 100 个百分点量程，不需要再设最小跨度。
   */
  minSpan?: number;
  /** 至少多少个有效位置才返回几何；默认 2。 */
  minPoints?: number;
  /**
   * 非零值的最小可见高度（viewBox 单位）。30 倍、1000 倍的量级突变下，
   * 小值会贴到 0 基线上；给一个 2px 的地板，才能区分「有流量 / 真 0」。
   * 0 值不受影响，仍然贴底。
   */
  minNonZeroGap?: number;
  /**
   * true：null 区间不抬笔，折线沿底部基线（`height - 1`）连续走完，
   * 缺口部分另输出 `gapPath` 供调用方用 muted 色覆盖。
   *
   * 只给 Hero 迷你图用；概览页 / 详情的 `RateTrend` 仍保留「缺口语义」，
   * 所以默认关闭。整条线没有任何读数时永远返回 `null`，不补假基线。
   * 与 `smooth` 同时打开时，缺口两侧各有半个采样槽的 S 形过渡（不再是直角）。
   *
   * @deprecated Hero 已改用 `dashedGaps`：不再把缺口画成贴底平台（
   * 「没有数据」和「0」在视觉上会混淆），保留这个开关只为既有调用方 / 测试。
   */
  bridgeGaps?: boolean;
  /**
   * true：**无数据就是空白**。
   *
   * - 前导 / 尾部缺口不画：折线从第一个有数据的采样点起笔，到最后一个有数据的
   *   采样点收笔，不用 0 平台冒充历史；
   * - 内部缺口抬笔（数据线断开），另输出一条 `gapPath` 从缺口前的读数直连缺口后
   *   的读数，由调用方用 muted 虚线绘制 —— 虚线表示「中间这段没有采样」，而不是
   *   贴底画一条实线把缺口伪装成 0；
   * - 至少两个有效点才输出 path；整条无数据仍返回 `null`。
   *
   * 与 `bridgeGaps` 互斥，`dashedGaps` 优先。
   */
  dashedGaps?: boolean;
  /**
   * true：阶梯线（step-after）。每个采样值保持到下一个采样位置再垂直跳变，
   * 适合「按小时聚合」的 24h 可用率：它没有连续变化的语义，平滑曲线只会
   * 制造不存在的锯齿。
   *
   * 打开后数据段的 path 会出现 `L`（横向保持 + 纵向跳变）；面积顶边复用同一条
   * 阶梯。默认关闭，概览页 / `RateTrend` 仍是折线 / 平滑曲线。
   */
  step?: boolean;
  /**
   * true：连续数据段用**单调三次 Hermite**（Fritsch–Carlson）平滑，端点严格
   * 落在采样点上，区间内不会过冲；面积填充沿用同一条曲线。缺口两侧的过渡用
   * 两端水平切线的三次贝塞尔（见 [`GAP_TRANSITION_SLOTS`]），缺口中间的贴底
   * 段与面积底边仍写成共线的三次贝塞尔 —— 整条 path 只有 M / C。
   *
   * 默认关闭：概览页 / `RateTrend` 等既有调用方保留原来的折线外观；只有
   * Hero 的四张迷你图打开。
   */
  smooth?: boolean;
}

/** 迷你图曲线上的一个点（viewBox 坐标）。 */
interface CurvePoint {
  x: number;
  y: number;
}

/**
 * 缺口边缘过渡的横向宽度 = 多少个采样槽。
 *
 * 0.5 个槽足以把「竖直落下 → 贴底 → 竖直抬起」换成两段 S 形弯折：缺口仍然
 * 沿基线走（无数据 = 贴底），但不再出现像方波一样的 90° 直角。
 */
export const GAP_TRANSITION_SLOTS = 0.5;

/** 统一保留两位小数：path 字符串稳定，截图断言不会因浮点噪声抖动。 */
function fixed(value: number): string {
  return value.toFixed(2);
}

/**
 * 单调三次 Hermite（Fritsch–Carlson）在每一段两端的切线。
 *
 * 切线被限制在 `3 × 割线斜率` 以内，因此每段的两个控制点都落在两端点的 y
 * 值之间：曲线穿过每个采样点，但不会在两点之间冲高 / 压低（overshoot）。
 * 平段（割线斜率为 0）两端切线固定为 0，不会把「持平」画成小鼓包。
 */
function monotoneTangents(points: readonly CurvePoint[]): number[] {
  const count = points.length;
  const tangents = new Array<number>(count).fill(0);
  if (count < 2) return tangents;

  const slopes = new Array<number>(count - 1).fill(0);
  for (let index = 0; index < count - 1; index += 1) {
    const dx = points[index + 1].x - points[index].x;
    slopes[index] =
      dx === 0 ? 0 : (points[index + 1].y - points[index].y) / dx;
  }

  tangents[0] = slopes[0];
  tangents[count - 1] = slopes[count - 2];
  for (let index = 1; index < count - 1; index += 1) {
    const before = slopes[index - 1];
    const after = slopes[index];
    tangents[index] = before * after <= 0 ? 0 : (before + after) / 2;
  }

  // 限制器：任一区间如果切线超过 3 倍割线，就把两端切线同比例压回去。
  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index];
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    let before = tangents[index] / slope;
    let after = tangents[index + 1] / slope;
    if (before < 0) before = 0;
    if (after < 0) after = 0;
    const magnitude = before * before + after * after;
    const scale = magnitude > 9 ? 3 / Math.sqrt(magnitude) : 1;
    tangents[index] = scale * before * slope;
    tangents[index + 1] = scale * after * slope;
  }
  return tangents;
}

/** 直线段也写成三次贝塞尔：整条 path 只有 M / C，不再出现 L 阶梯。 */
function straightSegment(from: CurvePoint, to: CurvePoint): string {
  const dx = (to.x - from.x) / 3;
  const dy = (to.y - from.y) / 3;
  return `C${fixed(from.x + dx)} ${fixed(from.y + dy)} ${fixed(from.x + dx * 2)} ${fixed(from.y + dy * 2)} ${fixed(to.x)} ${fixed(to.y)}`;
}

/**
 * 缺口边缘过渡：从数据值弯到基线（或反向抬升）。
 *
 * 两个控制点分别与起点 / 终点同高，因此两端切线都是**水平**的：曲线离开
 * 采样点时先横向走、到达基线时也横向收口，不会出现 90° 的竖直直角。横向
 * 位移由调用方给（半个采样槽），控制点 y 始终落在两端 y 之间，没有过冲。
 */
function gapTransitionSegment(from: CurvePoint, to: CurvePoint): string {
  const dx = (to.x - from.x) / 3;
  return `C${fixed(from.x + dx)} ${fixed(from.y)} ${fixed(to.x - dx)} ${fixed(to.y)} ${fixed(to.x)} ${fixed(to.y)}`;
}

/** 单调 Hermite 段：控制点由两端切线决定，端点严格落在采样点上。 */
function hermiteSegment(
  from: CurvePoint,
  to: CurvePoint,
  fromTangent: number,
  toTangent: number,
): string {
  const dx = (to.x - from.x) / 3;
  return `C${fixed(from.x + dx)} ${fixed(from.y + fromTangent * dx)} ${fixed(to.x - dx)} ${fixed(to.y - toTangent * dx)} ${fixed(to.x)} ${fixed(to.y)}`;
}

interface CurvePathBuilder {
  move(point: CurvePoint): void;
  /** 数据段：smooth 时用两端切线，否则写折线。 */
  curve(point: CurvePoint, fromTangent?: number, toTangent?: number): void;
  /** 缺口 / 面积底边：smooth 时仍写共线的三次贝塞尔，保持 C-only。 */
  line(point: CurvePoint): void;
  /**
   * 缺口边缘过渡：smooth 时写两端水平切线的三次贝塞尔（从当前值弯到基线，
   * 或从基线抬到数据值）；未平滑时退回折线，保持旧的直角补线外观。
   */
  transition(point: CurvePoint): void;
  toString(): string | null;
}

function createCurvePathBuilder(
  smooth: boolean,
  step = false,
): CurvePathBuilder {
  const parts: string[] = [];
  let current: CurvePoint | null = null;

  const move = (point: CurvePoint) => {
    parts.push(`M${fixed(point.x)} ${fixed(point.y)}`);
    current = point;
  };

  const curve = (
    point: CurvePoint,
    fromTangent?: number,
    toTangent?: number,
  ) => {
    if (current === null) {
      move(point);
      return;
    }
    if (step) {
      // 阶梯线：先保持当前值横移到下一个采样位置，再垂直跳到新值。
      // 24h 可用率是按小时聚合的，两个采样点之间没有「连续变化」可言。
      // 值没变时只画横线，避免输出重复端点。
      if (point.x === current.x) {
        if (point.y !== current.y) {
          parts.push(`L${fixed(point.x)} ${fixed(point.y)}`);
        }
      } else {
        parts.push(`L${fixed(point.x)} ${fixed(current.y)}`);
        if (point.y !== current.y) {
          parts.push(`L${fixed(point.x)} ${fixed(point.y)}`);
        }
      }
    } else if (!smooth) {
      parts.push(`L${fixed(point.x)} ${fixed(point.y)}`);
    } else if (fromTangent === undefined || toTangent === undefined) {
      parts.push(straightSegment(current, point));
    } else {
      parts.push(hermiteSegment(current, point, fromTangent, toTangent));
    }
    current = point;
  };

  const line = (point: CurvePoint) => {
    if (current === null) {
      move(point);
      return;
    }
    parts.push(
      smooth
        ? straightSegment(current, point)
        : `L${fixed(point.x)} ${fixed(point.y)}`,
    );
    current = point;
  };

  const transition = (point: CurvePoint) => {
    if (current === null) {
      move(point);
      return;
    }
    parts.push(
      smooth
        ? gapTransitionSegment(current, point)
        : `L${fixed(point.x)} ${fixed(point.y)}`,
    );
    current = point;
  };

  return {
    move,
    curve,
    line,
    transition,
    toString: () => (parts.length > 0 ? parts.join(" ") : null),
  };
}

/**
 * 显著下跌点：局部最低，且比**前后相邻采样**的均值低至少 `threshold`。
 *
 * 只服务于会画「下跌点」的两张图（24h 可用率 / 延迟），因此：
 * - 相邻位置必须有读数：缺口旁边没有可比基线，不标点；
 * - 局部均值 <= 0 时（例如延迟 0 ms）没有「低 15%」可言，跳过；
 * - 平台型低谷（两个相邻点同高）只保留一个点；
 * - 连续多个点下降但只有一个最低点时，只标最低点。
 */
export const SPARKLINE_DROP_THRESHOLD = 0.15;

export interface SparklineDrop {
  /** 在对齐数组里的下标（与 x 位置、tooltip 的 index 一致）。 */
  index: number;
  /** 最低点的原始读数。 */
  value: number;
  /** 前后相邻采样的均值（原始单位）。 */
  localMean: number;
  /** 比局部均值低多少：0.15 = 低 15%。 */
  drop: number;
}

export function sparklineDrops(
  values: readonly (number | null | undefined)[],
  threshold: number = SPARKLINE_DROP_THRESHOLD,
): SparklineDrop[] {
  const readings = values.map(valid);
  const minDrop = Number.isFinite(threshold)
    ? Math.max(0, threshold)
    : SPARKLINE_DROP_THRESHOLD;
  const candidates: SparklineDrop[] = [];

  for (let index = 1; index < readings.length - 1; index += 1) {
    const previous = readings[index - 1];
    const current = readings[index];
    const next = readings[index + 1];
    if (previous === null || current === null || next === null) continue;
    // 必须是局部最低（允许与一侧同高，平台在下面合并）。
    if (current > previous || current > next) continue;
    const localMean = (previous + next) / 2;
    if (!(localMean > 0)) continue;
    const drop = (localMean - current) / localMean;
    if (drop < minDrop) continue;
    candidates.push({ index, value: current, localMean, drop });
  }

  const merged: SparklineDrop[] = [];
  for (const candidate of candidates) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.index === candidate.index - 1) {
      if (candidate.value < last.value) merged[merged.length - 1] = candidate;
      continue;
    }
    merged.push(candidate);
  }
  return merged;
}

export function multiSparkGeometry(
  series: readonly MultiSparkSeriesInput[],
  width: number,
  height: number,
  options: MultiSparkOptions = {},
): MultiSparkGeometry | null {
  if (!series.length) return null;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  const minPoints = Math.max(
    2,
    Number.isFinite(options.minPoints)
      ? Math.floor(options.minPoints as number)
      : 2,
  );
  const length = series.reduce(
    (longest, line) => Math.max(longest, line.values.length),
    0,
  );
  if (length === 0) return null;

  // 先对齐到同一组 x 位置：短数组缺的位置就是 null 缺口。
  const values = series.map((line) =>
    Array.from({ length }, (_, index) => valid(line.values[index])),
  );

  let count = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < length; index += 1) {
    let sampled = false;
    for (const line of values) {
      const value = line[index];
      if (value === null) continue;
      sampled = true;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    if (sampled) count += 1;
  }
  if (count < minPoints || !Number.isFinite(min) || !Number.isFinite(max)) {
    return null;
  }

  // 纵轴：固定 domain > 零基线 0..max > 自适应（min–max 外各留 10%）。
  // 自适应下所有值相等时按当前值上下各撑 10%，画一条居中的平线。
  let bottom = 0;
  let top = 1;
  const domain = options.domain;
  const fixedDomain =
    domain !== undefined &&
    Number.isFinite(domain[0]) &&
    Number.isFinite(domain[1]) &&
    domain[1] > domain[0];

  if (fixedDomain && domain) {
    [bottom, top] = domain;
  } else if (options.zeroBased) {
    top = Math.max(1, max);
  } else {
    const span = max - min;
    const minSpan =
      Number.isFinite(options.minSpan) && (options.minSpan ?? 0) > 0
        ? (options.minSpan as number)
        : 0;
    // 先按 10% 边距算自然量程，再用最小量程兜底；两者取大。
    const padded = span > 0 ? span * 1.2 : Math.max(Math.abs(max) * 0.2, 1);
    const range = Math.max(padded, minSpan);
    const center = (min + max) / 2;
    bottom = center - range / 2;
    top = center + range / 2;
    // 延迟 / 速率 / 流量都是非负量：domain 不越过 0，避免把线推到负半轴。
    if (bottom < 0) {
      bottom = 0;
      top = Math.max(range, max + (range - (max - min)) / 2);
    }
    if (!(top > bottom)) {
      bottom = min - 0.5;
      top = max + 0.5;
    }
  }

  const innerHeight = Math.max(0, height - 2);
  const x = (index: number) =>
    length === 1 ? width / 2 : (index / (length - 1)) * width;
  const floorGap =
    Number.isFinite(options.minNonZeroGap) && (options.minNonZeroGap ?? 0) > 0
      ? Math.min(height - 2, options.minNonZeroGap as number)
      : 0;
  const y = (value: number) => {
    const mapped = Math.min(
      height - 1,
      Math.max(
        1,
        height - 1 - ((value - bottom) / (top - bottom)) * innerHeight,
      ),
    );
    // 只抬非零值：0 必须仍然贴底，否则「没有流量」会被画成有一条线。
    return floorGap > 0 && value > 0
      ? Math.min(mapped, height - floorGap)
      : mapped;
  };
  /** 底部基线：与 y(0) 重合，补线沿它走。 */
  const baseline = height - 1;
  const smooth = options.smooth === true;
  const step = options.step === true;
  const slot = length > 1 ? width / (length - 1) : width;
  /** 缺口边缘过渡的横向宽度；只有 smooth + bridgeGaps 才真的让出空间。 */
  const gapBend = options.bridgeGaps && smooth ? slot * GAP_TRANSITION_SLOTS : 0;

  const built = values.map((line, lineIndex) => {
    const points: (CurvePoint | null)[] = line.map((value, index) =>
      value === null ? null : { x: x(index), y: y(value) },
    );

    // 切线只在「一段连续有效数据」内部计算：缺口两侧不共享斜率，否则补线
    // 的竖直落差会把数据段的切线拽弯。
    const tangents = new Map<number, number>();
    if (smooth) {
      let runStart = 0;
      while (runStart < length) {
        if (line[runStart] === null) {
          runStart += 1;
          continue;
        }
        let runEnd = runStart;
        while (runEnd < length && line[runEnd] !== null) runEnd += 1;
        if (runEnd - runStart >= 2) {
          const runPoints = points.slice(runStart, runEnd) as CurvePoint[];
          monotoneTangents(runPoints).forEach((value, offset) => {
            tangents.set(runStart + offset, value);
          });
        }
        runStart = runEnd;
      }
    }
    const tangentAt = (index: number) => tangents.get(index);

    const path = createCurvePathBuilder(smooth, step);
    const gapPath = createCurvePathBuilder(smooth, step);
    const areaSegments: string[] = [];

    // 面积始终按连续有效段闭合：缺口中间没有真实面积，不跨缺口填色。
    // 顶边复用同一条曲线；开了缺口过渡时，顶边沿着过渡收口到基线（闭合处
    // 高度为 0），不会在数据点旁边留下一条竖直的填充边。底边垂直回落到
    // viewBox 底部后闭合。
    let runStart = 0;
    while (runStart < length) {
      if (line[runStart] === null) {
        runStart += 1;
        continue;
      }
      let runEnd = runStart;
      while (runEnd < length && line[runEnd] !== null) runEnd += 1;

      if (series[lineIndex].area && runEnd - runStart >= 2) {
        const segment = createCurvePathBuilder(smooth, step);
        const first = points[runStart] as CurvePoint;
        if (gapBend > 0 && runStart > 0) {
          // 前面是缺口：顶边从基线抬升的过渡开始，与主折线同一段曲线。
          const riseStart = { x: first.x - gapBend, y: baseline };
          segment.move({ x: riseStart.x, y: height });
          segment.line(riseStart);
          segment.transition(first);
        } else {
          segment.move({ x: first.x, y: height });
          segment.line(first);
        }
        for (let index = runStart + 1; index < runEnd; index += 1) {
          segment.curve(
            points[index] as CurvePoint,
            tangentAt(index - 1),
            tangentAt(index),
          );
        }
        const last = points[runEnd - 1] as CurvePoint;
        if (gapBend > 0 && runEnd < length) {
          // 后面是缺口：顶边沿着下落的过渡收口到基线。
          const fallEnd = { x: last.x + gapBend, y: baseline };
          segment.transition(fallEnd);
          segment.line({ x: fallEnd.x, y: height });
        } else {
          segment.line({ x: last.x, y: height });
        }
        const d = segment.toString();
        if (d !== null) areaSegments.push(`${d} Z`);
      }

      runStart = runEnd;
    }

    if (options.bridgeGaps) {
      // 只有「确实有数据、且至少两个有效点」的线才补线；整条全 null 的
      // 方向仍然保持 null（不能把「没有读数」画成 0 的平线）。
      const validCount = line.reduce<number>(
        (count, value) => (value === null ? count : count + 1),
        0,
      );
      if (validCount >= 2) {
        const first = line.findIndex((value) => value !== null);
        // 平滑模式下缺口两侧各让出半个采样槽做过渡（gapBend）；未平滑时
        // 宽度为 0，输出与旧的竖直补线完全一致。
        const bend = gapBend;

        if (first > 0) {
          // 首段缺口：从左边贴底走到过渡起点，再平滑抬到第一个有效值。
          path.move({ x: 0, y: baseline });
          gapPath.move({ x: 0, y: baseline });
          const lift = { x: x(first) - bend, y: baseline };
          path.line(lift);
          gapPath.line(lift);
          path.transition(points[first] as CurvePoint);
          gapPath.transition(points[first] as CurvePoint);
        } else {
          path.move(points[0] as CurvePoint);
        }

        // 主折线始终只有一个 M：有效点之间平滑相连；缺口先弯到基线、沿基线
        // 走完，再从基线弯回下一个有效点。`gapPath` 用 muted 色覆盖同一段
        // （包括两次弯折），所以缺口段不会以主色描边「串」过去。
        let previous = first;
        let index = first + 1;
        while (index < length) {
          if (line[index] !== null) {
            path.curve(
              points[index] as CurvePoint,
              tangentAt(previous),
              tangentAt(index),
            );
            previous = index;
            index += 1;
            continue;
          }

          let end = index;
          while (end < length && line[end] === null) end += 1;
          const previousPoint = points[previous] as CurvePoint;
          const down = { x: previousPoint.x + bend, y: baseline };
          gapPath.move(previousPoint);
          path.transition(down);
          gapPath.transition(down);

          if (end < length) {
            // 两段过渡之间沿基线横穿；若两段过渡已经相接（更窄的缺口），
            // 就不再补一段零长度的直线。
            const across = { x: x(end) - bend, y: baseline };
            if (across.x > down.x) {
              path.line(across);
              gapPath.line(across);
            }
            path.transition(points[end] as CurvePoint);
            gapPath.transition(points[end] as CurvePoint);
            previous = end;
            index = end + 1;
          } else {
            // 末尾缺口：贴底画到右边缘，时间轴不被压缩。
            path.line({ x: width, y: baseline });
            gapPath.line({ x: width, y: baseline });
            index = length;
          }
        }
      }
    } else if (options.dashedGaps) {
      // 无数据 = 空白：首尾缺口完全不画，内部缺口用一条独立的 `gapPath`
      // 连接两侧读数（调用方画成 muted 虚线），数据线在缺口处抬笔。
      // x 位置仍按完整时间轴计算，前导 / 尾部的空白因此保留为真正的空白，
      // 而不是一段贴底平台。
      const validCount = line.reduce<number>(
        (total, value) => (value === null ? total : total + 1),
        0,
      );
      let lastValid = -1;
      if (validCount >= 2) {
        for (let index = 0; index < length; index += 1) {
          if (line[index] !== null) {
            const point = points[index] as CurvePoint;
            if (lastValid < 0) {
              path.move(point);
            } else {
              path.curve(point, tangentAt(lastValid), tangentAt(index));
            }
            lastValid = index;
            continue;
          }

          // 缺口：找到下一个有效点，用虚线连接两侧读数。
          let end = index;
          while (end < length && line[end] === null) end += 1;
          if (end >= length) break; // 尾部缺口：不画。
          if (lastValid >= 0) {
            gapPath.move(points[lastValid] as CurvePoint);
            gapPath.line(points[end] as CurvePoint);
          }
          path.move(points[end] as CurvePoint);
          lastValid = end;
          index = end;
        }
      }
    } else {
      // 原有语义：null 处抬笔，缺口两侧各起一段；x 位置仍然保留。
      let index = 0;
      while (index < length) {
        if (line[index] === null) {
          index += 1;
          continue;
        }
        let end = index;
        while (end < length && line[end] !== null) end += 1;

        if (end - index >= 2) {
          path.move(points[index] as CurvePoint);
          for (let offset = index + 1; offset < end; offset += 1) {
            path.curve(
              points[offset] as CurvePoint,
              tangentAt(offset - 1),
              tangentAt(offset),
            );
          }
        }

        index = end;
      }
    }

    return {
      path: path.toString(),
      area: areaSegments.join(" ") || null,
      gapPath: gapPath.toString(),
      points,
    };
  });

  return { series: built, count, min, max };
}
