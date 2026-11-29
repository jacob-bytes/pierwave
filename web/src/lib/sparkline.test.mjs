import assert from "node:assert/strict";
import test from "node:test";
import {
  MIN_SPARKLINE_POINTS,
  SPARKLINE_DROP_THRESHOLD,
  multiSparkGeometry,
  sparklineDrops,
  sparklineGeometry,
} from "./sparkline.ts";

const point = (rx, tx) => ({ rx_bps: rx, tx_bps: tx });

/** 从 path 里取出所有 "x y" 坐标对。 */
function coords(path) {
  return [...path.matchAll(/([ML])([\d.]+) ([\d.]+)/g)].map((match) => ({
    command: match[1],
    x: Number(match[2]),
    y: Number(match[3]),
  }));
}

test("sparkline needs at least three valid points", () => {
  assert.equal(MIN_SPARKLINE_POINTS, 3);
  assert.equal(sparklineGeometry([], 72, 24), null);
  assert.equal(sparklineGeometry(null, 72, 24), null);
  assert.equal(
    sparklineGeometry([point(10, 5), point(20, 8)], 72, 24),
    null,
    "两个点画不出趋势",
  );
  // 两侧都是 null 的点不算有效点。
  assert.equal(
    sparklineGeometry(
      [point(10, 5), point(null, null), point(20, 8)],
      72,
      24,
    ),
    null,
  );
  // 尺寸非法时不输出坐标。
  assert.equal(sparklineGeometry([point(1, 1), point(2, 2), point(3, 3)], 0, 24), null);
  assert.equal(sparklineGeometry([point(1, 1), point(2, 2), point(3, 3)], 72, Number.NaN), null);
});

test("sparkline maps samples to the full viewBox width, ascending x", () => {
  const geometry = sparklineGeometry(
    [point(0, 0), point(10, 10), point(20, 20)],
    72,
    24,
  );
  assert.ok(geometry);
  assert.equal(geometry.count, 3);
  assert.ok(geometry.rx && geometry.tx);
  const rx = coords(geometry.rx);
  assert.equal(rx.length, 3);
  assert.equal(rx[0].x, 0, "第一个点在左边缘");
  assert.equal(rx[2].x, 72, "最后一个点在右边缘");
  assert.ok(rx[0].x < rx[1].x && rx[1].x < rx[2].x);
});

test("sparkline shares one y scale and inverts the axis", () => {
  const geometry = sparklineGeometry(
    [point(0, 0), point(10, 5), point(20, 10)],
    72,
    24,
  );
  assert.ok(geometry?.rx);
  const rx = coords(geometry.rx);
  // 数值越大 y 越小（SVG 原点在左上）；0 贴底，最大值贴顶（上下各留 1px）。
  assert.equal(rx[0].y, 23);
  assert.equal(rx[2].y, 1);
  assert.ok(rx[0].y > rx[1].y && rx[1].y > rx[2].y);
});

test("sparkline treats null as a gap instead of zero", () => {
  const geometry = sparklineGeometry(
    [point(10, 10), point(null, 10), point(20, 10)],
    72,
    24,
  );
  assert.ok(geometry?.rx);
  const rx = coords(geometry.rx);
  assert.equal(
    rx.filter((entry) => entry.command === "M").length,
    2,
    "缺口处抬笔，再以 M 重新开始",
  );
  assert.equal(rx.length, 2, "缺口不生成 L 连线，也不补 0");
  assert.equal(rx[1].x, 72, "缺口仍占一个 x 位置，时间轴不被压缩");
});

test("sparkline skips a direction with fewer than two points", () => {
  const geometry = sparklineGeometry(
    [point(1, null), point(2, null), point(3, null)],
    72,
    24,
  );
  assert.ok(geometry);
  assert.equal(geometry.count, 3);
  assert.ok(geometry.rx);
  assert.equal(geometry.tx, null, "上行没有数据时不画虚线");
});

test("sparkline draws a flat baseline for all-zero traffic", () => {
  const geometry = sparklineGeometry(
    [point(0, 0), point(0, 0), point(0, 0)],
    72,
    24,
  );
  assert.ok(geometry?.rx);
  const rx = coords(geometry.rx);
  assert.ok(rx.every((entry) => entry.y === 23), "0 B/s 是有效数据，贴底画线");
  assert.equal(rx.length, 3);
});

test("sparkline ignores negative and non-finite rates", () => {
  const geometry = sparklineGeometry(
    [point(-1, Number.NaN), point(10, 10), point(20, 20), point(30, 30)],
    72,
    24,
  );
  assert.ok(geometry);
  assert.equal(geometry.count, 3, "脏数据不算有效点");
  assert.ok(geometry.rx);
  assert.ok(geometry.tx);
});

// ---------------------------------------------------------------------------
// `multiSparkGeometry`：hero 三张迷你图用的通用几何。
//
// 与上面 `sparklineGeometry` 的区别：可以只画一条线（延迟 / 可用率），
// 可以用零基线（速率）或 min–max 自适应（延迟 / 可用率），可带面积填充。
// null 一定是缺口，真实 0 一定贴底 —— 这条边界在两种缩放下都不能破。
// ---------------------------------------------------------------------------

const multi = (line, width = 100, height = 40, options) =>
  multiSparkGeometry([line], width, height, options);

test("multi spark geometry refuses empty and all-null data", () => {
  assert.equal(multiSparkGeometry([], 100, 40), null);
  assert.equal(multi({ values: [] }), null);
  assert.equal(
    multiSparkGeometry([{ values: [null, null, null] }], 100, 40),
    null,
    "全 null 必须返回 null，不能画成 0 的平线",
  );
  // 尺寸非法同样不输出坐标。
  assert.equal(multi({ values: [1, 2] }, 0, 40), null);
  assert.equal(multi({ values: [1, 2] }, 100, Number.NaN), null);
  // 调用方可以要求更多有效点（速率图沿用「至少 3 个点」）。
  assert.equal(
    multi({ values: [1, 2] }, 100, 40, { minPoints: 3 }),
    null,
  );
});

test("multi spark geometry treats a real zero as data at the zero baseline", () => {
  const zero = multi({ values: [0, 0, 0], area: true }, 100, 40, {
    zeroBased: true,
  });
  assert.ok(zero, "0 是有效数据，不能进空态");
  const points = coords(zero.series[0].path);
  assert.equal(points.length, 3);
  assert.ok(points.every((point) => point.y === 39), "0 贴底画线");
  assert.equal(
    (zero.series[0].area.match(/Z/g) ?? []).length,
    1,
    "面积闭合到底部",
  );
});

test("multi spark geometry lifts the pen at a null gap", () => {
  const gap = multi({ values: [1, 2, null, 4, 5] });
  assert.ok(gap);
  const points = coords(gap.series[0].path);
  assert.equal(
    points.filter((point) => point.command === "M").length,
    2,
    "缺口两侧各起一段",
  );
  assert.equal(points.length, 4, "缺口不生成连线");
  assert.equal(points[0].x, 0);
  assert.equal(points[1].x, 25);
  assert.equal(points[2].x, 75, "缺口仍占一个 x 位置");
  assert.equal(points[3].x, 100);
});

test("multi spark geometry skips isolated points that cannot form a line", () => {
  const isolated = multi({ values: [10, null, 30] });
  assert.ok(isolated, "两个有效位置仍可进几何层");
  assert.equal(isolated.count, 2);
  assert.equal(isolated.series[0].path, null, "两个孤立点画不成线");
  assert.equal(isolated.series[0].points.length, 3);
  assert.ok(isolated.series[0].points[0]);
  assert.equal(isolated.series[0].points[1], null);
});

test("multi spark geometry auto-scale spreads small variation", () => {
  const auto = multi({ values: [100, 200] });
  const points = coords(auto.series[0].path);
  assert.ok(points[0].y > points[1].y, "数值越大越靠上");
  assert.ok(
    points[0].y - points[1].y > 20,
    "自适应缩放要真的用上高度，而不是几条几像素的线",
  );
  assert.ok(points[1].y >= 1 && points[1].y <= 6);
});

test("multi spark geometry zero baseline anchors the axis at zero", () => {
  const zeroBased = multi({ values: [100, 200] }, 100, 40, {
    zeroBased: true,
  });
  const points = coords(zeroBased.series[0].path);
  assert.equal(points[0].y, 20, "100/200 落在高度的一半");
  assert.equal(points[1].y, 1);
});

test("multi spark geometry shares one y scale across both rate lines", () => {
  const both = multiSparkGeometry(
    [{ values: [100, 100] }, { values: [50, 100] }],
    100,
    40,
    { zeroBased: true },
  );
  const rx = coords(both.series[0].path);
  const tx = coords(both.series[1].path);
  assert.equal(rx[0].y, 1);
  assert.equal(tx[0].y, 20, "下行 100 是共同最大值，上行 50 在它下面");
  assert.equal(rx[1].y, tx[1].y, "同一采样位置共用比例尺");
});

test("multi spark geometry exposes point coordinates for the tooltip", () => {
  const geometry = multi({ values: [10, null, 30] }, 100, 40, {
    zeroBased: true,
  });
  assert.equal(geometry.series[0].points.length, 3);
  assert.equal(geometry.series[0].points[1], null);
  assert.equal(geometry.series[0].points[2].x, 100);
});

test("multi spark geometry closes an area per unbroken run", () => {
  const area = multi({ values: [10, 20, null, 30, 40], area: true }, 100, 40, {
    zeroBased: true,
  });
  assert.equal((area.series[0].area.match(/Z/g) ?? []).length, 2);
  assert.equal((area.series[0].path.match(/M/g) ?? []).length, 2);
});

test("multi spark geometry honours a fixed domain", () => {
  const fixed = multi({ values: [0, 0.5, 1] }, 100, 40, { domain: [0, 1] });
  const points = coords(fixed.series[0].path);
  assert.equal(points[0].y, 39, "0% 贴底");
  assert.equal(points[1].y, 20, "50% 在中线");
  assert.equal(points[2].y, 1, "100% 在顶部");

  // 非法 domain 回落到自适应（min–max），而不是用默认的 0..1。
  const fallback = multi({ values: [10, 20] }, 100, 40, {
    domain: [1, 1],
  });
  const fallbackPoints = coords(fallback.series[0].path);
  assert.ok(fallbackPoints[0].y > fallbackPoints[1].y);
  assert.ok(fallbackPoints[0].y - fallbackPoints[1].y > 20);
});

test("multi spark geometry keeps nonzero rates off the zero baseline", () => {
  const flat = multiSparkGeometry([{ values: [0, 1, 1000] }], 100, 24, {
    zeroBased: true,
    minNonZeroGap: 3,
  });
  const points = coords(flat.series[0].path);
  assert.equal(points[0].y, 23, "0 仍然贴底");
  assert.equal(points[1].y, 21, "非零值至少离底 2 个 CSS 像素（3 个 viewBox 单位）");
  assert.equal(points[2].y, 1);
});

// ---------------------------------------------------------------------------
// `bridgeGaps`：Hero 迷你图不允许把 null 画成断线。
//
// 契约：补线后折线仍然只有 1 个 M（视觉上连续），null 区间沿 viewBox 底部
// 基线（height - 1）画一条平线，由 `gapPath` 单独上色；tooltip 的 `points`
// 仍然把 null 保留为 null（不能把「没有数据」读成 0）。
// ---------------------------------------------------------------------------

test("bridgeGaps connects a null run along the bottom baseline", () => {
  const gap = multi({ values: [10, 20, null, null, 40, 50] }, 100, 40, {
    bridgeGaps: true,
  });
  assert.ok(gap);
  const line = gap.series[0];
  assert.ok(line.path);
  assert.equal(
    (line.path.match(/M/g) ?? []).length,
    1,
    "补线后必须是一条连续折线，不能出现第二个 M",
  );
  const points = coords(line.path);
  assert.deepEqual(
    points.slice(2, 4),
    [
      { command: "L", x: 20, y: 39 },
      { command: "L", x: 80, y: 39 },
    ],
    "两个 null 桶（x 40 / 60）之间沿 y=39 拖一条贴底横线",
  );
  // 前一个有效点先垂直落到基线，再横穿，最后在同一点垂直回到数据线。
  assert.equal(points[1].x, 20);
  assert.equal(points[4].x, 80);
  assert.ok(points[1].y < 39 && points[4].y < 39);
  // tooltip 仍然把缺口读成「没有数据」。
  assert.equal(line.points[2], null);
  assert.equal(line.points[3], null);
});

test("bridgeGaps emits a muted gap path that covers the baseline run", () => {
  const gap = multi({ values: [10, 20, null, 40, 50] }, 100, 40, {
    bridgeGaps: true,
  });
  assert.ok(gap);
  const gapPath = gap.series[0].gapPath;
  assert.ok(gapPath, "有缺口时必须给出补线 path");
  assert.equal((gapPath.match(/M/g) ?? []).length, 1, "一段缺口一个 M");
  const points = coords(gapPath);
  assert.equal(points[0].command, "M");
  assert.equal(points[0].x, 25, "从前一个有效点开始");
  assert.equal(points[0].y, coords(gap.series[0].path)[1].y);
  assert.deepEqual(
    points.slice(1, 3).map((point) => point.y),
    [39, 39],
    "补线的水平段严格落在基线",
  );
  assert.equal(points[3].x, 75, "在下一个有效点收口");
});

test("bridgeGaps also covers leading and trailing no-data intervals", () => {
  const edges = multi({ values: [null, 10, 20, null] }, 100, 40, {
    bridgeGaps: true,
  });
  assert.ok(edges);
  const points = coords(edges.series[0].path);
  assert.equal(points[0].y, 39, "最左端没有数据时从基线起笔");
  assert.equal(points[1].y, 39);
  assert.equal(points[points.length - 1].y, 39, "最右端没有数据时贴底到边缘");
  assert.equal(points[points.length - 1].x, 100);
  assert.equal(
    (edges.series[0].gapPath.match(/M/g) ?? []).length,
    2,
    "首尾两段缺口各一条补线",
  );
  assert.equal(
    (edges.series[0].path.match(/M/g) ?? []).length,
    1,
    "补线不把主折线打断",
  );
});

test("gap bridging is opt-in and does not change the default contract", () => {
  const legacy = multi({ values: [10, 20, null, 40, 50] });
  assert.ok(legacy);
  assert.equal(legacy.series[0].gapPath, null);
  assert.equal(
    (legacy.series[0].path.match(/M/g) ?? []).length,
    2,
    "未开启补线时仍按缺口抬笔",
  );
});

test("gap bridging never draws a line for an all-null series", () => {
  assert.equal(
    multi({ values: [null, null, null] }, 100, 40, { bridgeGaps: true }),
    null,
    "整段无数据仍然是空态，不画基线",
  );
  const both = multiSparkGeometry(
    [
      { values: [10, 20, null, 40, 50] },
      { values: [null, null, null, null, null] },
    ],
    100,
    40,
    { bridgeGaps: true },
  );
  assert.ok(both);
  assert.ok(both.series[0].path, "有数据的一侧连续");
  assert.equal(both.series[1].path, null, "整条没有方向数据时不能补一条假基线");
  assert.equal(both.series[1].gapPath, null);
});

test("bridgeGaps keeps exactly one M per line with several separate gaps", () => {
  const multiple = multi(
    { values: [1, null, 3, 4, null, null, 6] },
    120,
    40,
    { bridgeGaps: true },
  );
  assert.ok(multiple);
  assert.equal((multiple.series[0].path.match(/M/g) ?? []).length, 1);
  assert.equal(
    (multiple.series[0].gapPath.match(/M/g) ?? []).length,
    2,
    "两段缺口、两条补线",
  );
});

// ---------------------------------------------------------------------------
// `smooth`：单调三次 Hermite（Fritsch–Carlson）。
//
// 契约：
// - 整条线只有 M / C，没有 L 阶梯；
// - 每一段的端点严格落在原采样坐标上（曲线穿过原值）；
// - 两个控制点都落在段端点的 y 区间内 —— 三次曲线的凸包性质保证区间内
//   不会冲高 / 压低（no overshoot）；
// - 面积顶边复用同一条曲线并在底部闭合；缺口补线仍是贴底直线（写成共线 C）。
// ---------------------------------------------------------------------------

/** 解析只含 M / C 的 path：返回起点、每段控制点和终点。 */
function cubicPath(path) {
  const segments = [];
  let start = null;
  let current = null;
  for (const match of path.matchAll(/([MC])([^MC]*)/g)) {
    const numbers = match[2]
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
    if (match[1] === "M") {
      start = { x: numbers[0], y: numbers[1] };
      current = start;
      continue;
    }
    const to = { x: numbers[4], y: numbers[5] };
    segments.push({
      from: current,
      c1: { x: numbers[0], y: numbers[1] },
      c2: { x: numbers[2], y: numbers[3] },
      to,
    });
    current = to;
  }
  return { start, segments };
}

test("smooth geometry connects every sample with a cubic and no L staircase", () => {
  const values = [10, 20, 30, 25];
  const smooth = multi({ values, area: true }, 90, 40, { smooth: true });
  const line = smooth.series[0];
  assert.ok(line.path);
  assert.ok(line.area);
  assert.doesNotMatch(line.path, /[Ll]/, "平滑后不能再有 L 阶梯");
  assert.doesNotMatch(line.area, /[Ll]/, "面积顶边同样只能是 C");

  const { start, segments } = cubicPath(line.path);
  assert.equal(segments.length, values.length - 1, "每对相邻采样一段 C");

  // 端点的 x / y 必须与未平滑几何里的采样坐标逐点一致（曲线穿过原值）。
  const straight = multi({ values }, 90, 40);
  const samples = coords(straight.series[0].path);
  const endpoints = [start, ...segments.map((segment) => segment.to)];
  assert.deepEqual(
    endpoints.map((point) => point.x),
    samples.map((point) => point.x),
  );
  assert.deepEqual(
    endpoints.map((point) => point.y),
    samples.map((point) => point.y),
  );
  // 首尾采样仍然贴住 viewBox 左右边缘。
  assert.equal(endpoints[0].x, 0);
  assert.equal(endpoints[endpoints.length - 1].x, 90);
});

test("smooth geometry never overshoots between local extremes", () => {
  const geometry = multi({ values: [10, 10, 50, 10, 10] }, 100, 40, {
    smooth: true,
  });
  const { segments } = cubicPath(geometry.series[0].path);
  assert.equal(segments.length, 4);
  for (const segment of segments) {
    const low = Math.min(segment.from.y, segment.to.y);
    const high = Math.max(segment.from.y, segment.to.y);
    assert.ok(
      segment.c1.y >= low - 0.01 && segment.c1.y <= high + 0.01,
      `控制点 1 越出段端点区间：${JSON.stringify(segment)}`,
    );
    assert.ok(
      segment.c2.y >= low - 0.01 && segment.c2.y <= high + 0.01,
      `控制点 2 越出段端点区间：${JSON.stringify(segment)}`,
    );
  }
});

test("smooth geometry keeps flat runs flat", () => {
  const geometry = multi({ values: [10, 10, 10] }, 100, 40, { smooth: true });
  const { segments } = cubicPath(geometry.series[0].path);
  assert.ok(segments.every((segment) => segment.to.y === segments[0].from.y));
  assert.ok(segments.every((segment) => segment.c1.y === segment.from.y));
  assert.ok(segments.every((segment) => segment.c2.y === segment.to.y));
});

test("smooth area follows the same curve and closes on the baseline", () => {
  const geometry = multi({ values: [10, 20, 15], area: true }, 100, 40, {
    smooth: true,
  });
  const area = geometry.series[0].area;
  const line = geometry.series[0].path;
  assert.ok(area);
  assert.ok(line);
  assert.match(area, /Z$/, "面积 path 必须闭合");
  const areaCurve = cubicPath(area);
  const lineCurve = cubicPath(line);
  // 面积 = 垂直下到第一个点 + 数据段（与折线完全一致）+ 垂直落回底部。
  assert.equal(areaCurve.segments.length, lineCurve.segments.length + 2);
  assert.deepEqual(
    areaCurve.segments.slice(1, 1 + lineCurve.segments.length).map(
      (segment) => ({
        c1: segment.c1,
        c2: segment.c2,
        to: segment.to,
      }),
    ),
    lineCurve.segments.map((segment) => ({
      c1: segment.c1,
      c2: segment.c2,
      to: segment.to,
    })),
    "面积顶边必须与折线是同一条曲线",
  );
  const last = areaCurve.segments[areaCurve.segments.length - 1];
  assert.equal(last.to.y, 40, "面积最后回到 viewBox 底部");
});

test("smooth + bridgeGaps stays one continuous C-only path", () => {
  const geometry = multi(
    { values: [10, 20, null, 40, 50] },
    100,
    40,
    { smooth: true, bridgeGaps: true },
  );
  const line = geometry.series[0];
  assert.ok(line.path);
  assert.ok(line.gapPath);
  assert.equal((line.path.match(/M/g) ?? []).length, 1, "平滑后仍然只有一个 M");
  assert.doesNotMatch(line.path, /[Ll]/);
  assert.doesNotMatch(line.gapPath, /[Ll]/);

  const gap = cubicPath(line.gapPath);
  assert.equal(gap.segments.length, 3, "落到基线 / 横穿 / 回到数据线");
  assert.equal(gap.segments[0].to.y, 39, "先垂直落到基线");
  assert.equal(gap.segments[1].to.y, 39, "横穿段落在基线 y=39");
  assert.equal(gap.segments[2].from.y, 39, "再从基线回到数据线");
  assert.ok(gap.segments[1].to.x > gap.segments[1].from.x);
  // 补线终点与折线在同一个采样点上直接相接。
  const lineCurve = cubicPath(line.path);
  const linePoints = [lineCurve.start, ...lineCurve.segments.map((s) => s.to)];
  assert.ok(
    linePoints.some(
      (point) =>
        Math.abs(point.x - gap.segments[0].from.x) < 0.02 &&
        Math.abs(point.y - gap.segments[0].from.y) < 0.02,
    ),
    "补线起点必须落在折线的有效采样点上",
  );
});

// ---------------------------------------------------------------------------
// `sparklineDrops`：显著下跌点（局部均值 -15%）。
// ---------------------------------------------------------------------------

test("drops need a local low at least 15% below its neighbours", () => {
  assert.equal(SPARKLINE_DROP_THRESHOLD, 0.15);
  assert.deepEqual(sparklineDrops([100, 100, 100]), [], "平线没有下跌");
  // 85 恰好比 100 低 15%：包含；86 只低 14%：不包含。
  assert.deepEqual(
    sparklineDrops([100, 85, 100]).map((drop) => drop.index),
    [1],
    "15% 是包含的下界",
  );
  assert.deepEqual(
    sparklineDrops([100, 86, 100]).map((drop) => drop.index),
    [],
    "14% 不算显著下跌",
  );
  assert.deepEqual(
    sparklineDrops([100, 84, 100]).map((drop) => drop.index),
    [1],
  );
});

test("drops pick the lowest sample of a dip and collapse plateaus", () => {
  assert.deepEqual(
    sparklineDrops([100, 60, 20, 55, 100]).map((drop) => drop.index),
    [2],
    "一个低谷只标最低点",
  );
  const plateau = sparklineDrops([100, 40, 40, 100]);
  assert.equal(plateau.length, 1, "相邻同高的低谷合并成一个点");
  assert.equal(plateau[0].value, 40);
  assert.ok(plateau[0].drop > 0.15);
});

test("drops need valid neighbours and a positive local mean", () => {
  assert.deepEqual(sparklineDrops([100, null, 20, 100]), [], "缺口旁不标点");
  assert.deepEqual(sparklineDrops([null, 20, null]), []);
  assert.deepEqual(sparklineDrops([0, 0, 0]), [], "局部均值为 0 时没有百分比可言");
  assert.deepEqual(sparklineDrops([-5, 10, -5]), [], "负数不是有效读数");
  // 多个独立低谷各标一个点。
  assert.deepEqual(
    sparklineDrops([100, 50, 100, 100, 50, 100]).map((drop) => drop.index),
    [1, 4],
  );
});
