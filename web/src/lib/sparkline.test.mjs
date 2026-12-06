import assert from "node:assert/strict";
import test from "node:test";
import {
  GAP_TRANSITION_SLOTS,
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

test("multi spark geometry supports a minimum domain span", () => {
  // 100 → 100.5 的窄区间：最小量程 10 让它保持近乎水平，而不是拉满整张图。
  const shallow = multi({ values: [100, 100.5, 101] }, 100, 42, { minSpan: 10 });
  const shallowPoints = coords(shallow.series[0].path);
  const shallowSpread = Math.abs(shallowPoints[0].y - shallowPoints[2].y);
  assert.ok(shallowSpread <= 5, `spread ${shallowSpread}`);

  // 没有 minSpan 时同一份数据会占满高度，证明最小量程真的生效。
  const loud = multi({ values: [100, 100.5, 101] }, 100, 42);
  const loudPoints = coords(loud.series[0].path);
  assert.ok(Math.abs(loudPoints[0].y - loudPoints[2].y) > 20);

  // 0 仍然贴底，1 只抬起约 1/10 的高度（domain 0..10）。
  const fromZero = multi({ values: [0, 1] }, 100, 42, { minSpan: 10 });
  const zeroPoints = coords(fromZero.series[0].path);
  assert.equal(zeroPoints[0].y, 41);
  assert.ok(zeroPoints[1].y > 30, `y ${zeroPoints[1].y}`);

  // 完整平线：domain 撑到 minSpan 后仍然居中、保持平。
  const flat = multi({ values: [5, 5, 5] }, 100, 42, { minSpan: 10 });
  const flatPoints = coords(flat.series[0].path);
  assert.equal(new Set(flatPoints.map((point) => point.y)).size, 1);
  assert.ok(flatPoints[0].y > 15 && flatPoints[0].y < 30);

  // 固定 domain / 非法 minSpan：不改变原有行为。
  const fixed = multi({ values: [0, 0.5, 1] }, 100, 40, {
    domain: [0, 1],
    minSpan: 10,
  });
  const fixedPoints = coords(fixed.series[0].path);
  assert.equal(fixedPoints[1].y, 20);
  const ignored = multi({ values: [100, 101] }, 100, 42, { minSpan: Number.NaN });
  assert.ok(ignored);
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
  assert.equal(gap.segments.length, 3, "落下 / 贴底 / 抬升");
  assert.equal(gap.segments[0].to.y, 39, "先弯到基线");
  assert.equal(gap.segments[1].to.y, 39, "横穿段落在基线 y=39");
  assert.equal(gap.segments[2].from.y, 39, "再从基线弯回数据线");
  assert.ok(gap.segments[1].to.x > gap.segments[1].from.x);
  // 补线起点与折线在同一个采样点上直接相接。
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
// 缺口边缘的平滑过渡：不再是「垂直落到基线 → 贴底 → 垂直抬回」的方波。
//
// 契约：
// - 缺口两侧各让出 GAP_TRANSITION_SLOTS（0.5）个采样槽，用两端水平切线的三次
//   贝塞尔弯到 / 离开基线；缺口中间仍然贴底（无数据 = 贴底，语义不变）；
// - 整条 path 仍然只有 M / C，任何一段的两个控制点都有横向位移（不存在竖直
//   切线 ⇒ 缺口边缘没有 90° 直角）；
// - 曲线仍然逐点穿过原采样坐标（数据值不变），面积顶边复用同一条数据曲线；
// - `bridgeGaps: false` 的调用方（RateTrend 等）完全不受影响。
// ---------------------------------------------------------------------------

test("gap transitions bend into the baseline over half a sample slot", () => {
  assert.equal(GAP_TRANSITION_SLOTS, 0.5);
  const values = [10, 20, null, 40, 50];
  const geometry = multi({ values }, 100, 40, {
    smooth: true,
    bridgeGaps: true,
  });
  const gap = cubicPath(geometry.series[0].gapPath);
  const slot = 100 / (values.length - 1);
  const [fall, flat, rise] = gap.segments;

  // 数据点在 x=25 与 x=75；缺口两槽 → 过渡各占半槽：25→37.5，62.5→75。
  assert.equal(fall.from.x, 25);
  assert.ok(Math.abs(fall.to.x - (25 + slot * GAP_TRANSITION_SLOTS)) < 0.02);
  assert.equal(fall.to.y, 39);
  assert.ok(Math.abs(flat.from.x - fall.to.x) < 0.02);
  assert.ok(Math.abs(flat.to.x - (75 - slot * GAP_TRANSITION_SLOTS)) < 0.02);
  assert.equal(flat.to.y, 39);
  assert.ok(Math.abs(rise.from.x - flat.to.x) < 0.02);
  assert.equal(rise.to.x, 75);
  assert.ok(rise.to.y < 39, "抬升回到数据值");

  // 两端切线水平：控制点与端点同高，横向位移 > 0 ⇒ 不是竖直直角。
  for (const segment of [fall, rise]) {
    assert.ok(Math.abs(segment.c1.y - segment.from.y) < 0.02);
    assert.ok(Math.abs(segment.c2.y - segment.to.y) < 0.02);
    assert.ok(segment.c1.x - segment.from.x > 0.01);
    assert.ok(segment.to.x - segment.c2.x > 0.01);
  }
});

test("smooth bridgeGaps never emits a vertical segment anywhere", () => {
  const geometry = multi(
    { values: [10, 20, null, 40, 50, null, 15, 30] },
    100,
    40,
    { smooth: true, bridgeGaps: true },
  );
  const { segments } = cubicPath(geometry.series[0].path);
  assert.ok(segments.length > 0);
  for (const segment of segments) {
    assert.ok(
      segment.c1.x - segment.from.x > 0.01 &&
        segment.to.x - segment.c2.x > 0.01,
      `控制点与端点同 x 意味着竖直切线（90° 直角）：${JSON.stringify(segment)}`,
    );
  }
});

test("smooth bridgeGaps keeps every sample value and the gap length", () => {
  const values = [10, 20, null, 40, 50];
  const geometry = multi({ values }, 100, 40, {
    smooth: true,
    bridgeGaps: true,
  });
  const line = geometry.series[0];
  const lineCurve = cubicPath(line.path);
  const endpoints = [lineCurve.start, ...lineCurve.segments.map((s) => s.to)];
  // 未平滑几何的端点就是原始采样坐标：平滑后必须逐点重合（值不变）。
  const straight = multi({ values }, 100, 40);
  for (const sample of coords(straight.series[0].path)) {
    assert.ok(
      endpoints.some(
        (point) =>
          Math.abs(point.x - sample.x) < 0.02 &&
          Math.abs(point.y - sample.y) < 0.02,
      ),
      `曲线必须穿过采样点 (${sample.x}, ${sample.y})`,
    );
  }
  // tooltip 仍然把缺口读成「没有数据」。
  assert.equal(line.points[2], null);
});

test("smooth gap transitions keep the area on the same data curve", () => {
  const values = [10, 20, null, 40, 50];
  const geometry = multi({ values, area: true }, 100, 40, {
    smooth: true,
    bridgeGaps: true,
  });
  const line = geometry.series[0];
  assert.ok(line.area);
  assert.match(line.area, /Z$/);
  assert.equal(
    (line.area.match(/Z/g) ?? []).length,
    2,
    "两段连续数据各自闭合，缺口下方不填空面积",
  );

  const lineCurve = cubicPath(line.path);
  const areaCurve = cubicPath(line.area);
  const areaKeys = new Set(
    areaCurve.segments.map((segment) =>
      JSON.stringify([segment.c1, segment.c2, segment.to]),
    ),
  );
  let topSegments = 0;
  for (const segment of lineCurve.segments) {
    // 只有缺口中间的贴底横线没有面积；数据段与缺口边缘的过渡段都必须
    // 以同一条曲线出现在面积顶边上。
    if (segment.from.y === 39 && segment.to.y === 39) continue;
    topSegments += 1;
    assert.ok(
      areaKeys.has(JSON.stringify([segment.c1, segment.c2, segment.to])),
      "面积顶边必须复用折线的数据段 / 过渡段曲线",
    );
  }
  assert.equal(topSegments, 4, "数据段 + 两侧过渡段");

  // 面积沿过渡收口到基线：闭合边落在基线上（高度归零），不在数据点旁边
  // 留一条竖直的填充边。
  const [runBeforeGap, runAfterGap] = line.area
    .split("Z")
    .filter(Boolean)
    .map((d) => cubicPath(d));
  const fall = runBeforeGap.segments[runBeforeGap.segments.length - 2];
  assert.equal(fall.to.y, 39);
  assert.ok(Math.abs(fall.to.x - (25 + 12.5)) < 0.02);
  const fallClose = runBeforeGap.segments[runBeforeGap.segments.length - 1];
  assert.equal(fallClose.from.y, 39);
  assert.equal(fallClose.to.y, 40);
  assert.equal(fallClose.to.x, fall.to.x);

  const rise = runAfterGap.segments[1];
  assert.equal(rise.from.y, 39);
  assert.ok(rise.to.y < 39);
  assert.ok(Math.abs(rise.from.x - (75 - 12.5)) < 0.02);
  const riseClose = runAfterGap.segments[0];
  assert.equal(riseClose.from.y, 40);
  assert.equal(riseClose.to.y, 39);
  assert.equal(riseClose.to.x, rise.from.x);
});

test("smooth bridgeGaps keeps a one-slot baseline run for one missing sample", () => {
  // 相邻两个有效采样之间夹 1 个 null：横向占 2 个槽，两端各让出半槽后，
  // 中间正好剩 1 个槽的贴底横线。
  const geometry = multi({ values: [10, null, 20, 30] }, 100, 40, {
    smooth: true,
    bridgeGaps: true,
  });
  const gap = cubicPath(geometry.series[0].gapPath);
  assert.equal(gap.segments.length, 3);
  const [fall, flat, rise] = gap.segments;
  const slot = 100 / 3;
  assert.ok(Math.abs(fall.to.x - slot * 0.5) < 0.02, "从数据点后半个槽落到基线");
  assert.equal(fall.to.y, 39);
  assert.ok(
    Math.abs(rise.from.x - (slot * 2 - slot * 0.5)) < 0.02,
    "下一个数据点前半个槽开始抬升",
  );
  assert.ok(Math.abs(flat.from.x - fall.to.x) < 0.02);
  assert.ok(Math.abs(flat.to.x - rise.from.x) < 0.02);
  assert.ok(flat.to.x - flat.from.x > slot * 0.9, "中间贴底横线约剩一个槽");
  assert.ok(fall.to.x > fall.from.x && rise.to.x > rise.from.x);
});

test("smooth bridgeGaps eases leading and trailing no-data edges", () => {
  const geometry = multi({ values: [null, 10, 20, null] }, 100, 40, {
    smooth: true,
    bridgeGaps: true,
  });
  const gap = cubicPath(geometry.series[0].gapPath);
  assert.equal(gap.segments.length, 4, "首段：贴底 + 抬升；尾段：落下 + 贴底");
  const [leadFlat, leadRise, trailFall, trailFlat] = gap.segments;
  assert.equal(leadFlat.from.y, 39);
  assert.equal(leadFlat.to.y, 39);
  assert.ok(leadRise.to.y < 39, "抬到第一个有效值");
  assert.ok(trailFall.from.y < 39, "从最后一个有效值落下");
  assert.equal(trailFall.to.y, 39);
  assert.equal(trailFlat.to.x, 100);
  assert.equal(trailFlat.to.y, 39);

  // 抬升 / 落下同样是两端水平切线，且横向位移 > 0。
  for (const segment of [leadRise, trailFall]) {
    assert.ok(Math.abs(segment.c1.y - segment.from.y) < 0.02);
    assert.ok(Math.abs(segment.c2.y - segment.to.y) < 0.02);
    assert.ok(segment.c1.x > segment.from.x && segment.c2.x < segment.to.x);
  }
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

// ---------------------------------------------------------------------------
// `dashedGaps`：Hero 迷你图的新缺口语义。
//
// 契约：
// - 前导 / 尾部空数据**完全不画**：折线从第一个有效点起笔，到最后一个有效点
//   收笔，不能用 0 平台冒充历史；
// - 内部缺口：数据线抬笔（各段独立 M），`gapPath` 用一条直连两侧读数的线表示
//   「中间没有采样」，由组件画成 muted 虚线 —— 不贴底、不伪造成 0；
// - x 仍按完整时间轴排布，空白就是空白。
// ---------------------------------------------------------------------------

test("dashedGaps trims leading and trailing no-data intervals", () => {
  const geometry = multi(
    { values: [null, null, 10, 20, 30, null, null] },
    120,
    40,
    { dashedGaps: true },
  );
  assert.ok(geometry);
  const points = coords(geometry.series[0].path);
  assert.equal(points[0].command, "M");
  assert.equal(points[0].x, 40, "从第一个有数据的采样点起笔");
  assert.equal(points[points.length - 1].x, 80, "到最后一个有数据的采样点收笔");
  assert.equal(geometry.series[0].gapPath, null, "首尾缺口不产生幽灵补线");
  assert.equal(geometry.series[0].points[0], null, "tooltip 仍把前导读成没有数据");
});

test("dashedGaps lifts the pen and bridges internal gaps with one segment", () => {
  const geometry = multi(
    { values: [10, 20, null, null, 40, 50] },
    100,
    40,
    { dashedGaps: true },
  );
  const line = geometry.series[0];
  const points = coords(line.path);
  assert.equal(
    points.filter((point) => point.command === "M").length,
    2,
    "内部缺口两侧各起一段，数据线不再穿过缺口",
  );
  // 缺口两侧的读数都不在底部（min–max 缩放），虚线段也不贴底。
  assert.ok(points.every((point) => point.y < 39));
  const gap = coords(line.gapPath);
  assert.equal(gap.length, 2);
  assert.equal(gap[0].x, 20);
  assert.equal(gap[1].x, 80);
  assert.ok(gap.every((point) => point.y < 39), "虚线连接的是两个真实读数");
});

test("dashedGaps still returns null for a single isolated point", () => {
  const geometry = multiSparkGeometry(
    [
      { values: [null, 10, null, null] },
      { values: [null, 20, 30, 40] },
    ],
    100,
    40,
    { dashedGaps: true },
  );
  // 一个有效点画不成趋势；该方向不能画孤点 / 假补线。
  assert.ok(geometry);
  assert.equal(geometry.series[0].path, null);
  assert.equal(geometry.series[0].gapPath, null);
});

// ---------------------------------------------------------------------------
// `step`：24h 可用率的阶梯线。
//
// 只有在 `step: true` 时 path 才允许出现 L；每段先水平保持当前值、再垂直跳变。
// 其它图（延迟 / 速率 / 流量）仍是平滑曲线，不能退化成台阶。
// ---------------------------------------------------------------------------

test("step geometry holds each hourly value before jumping", () => {
  const geometry = multi({ values: [0.9, 0.8, 1] }, 100, 40, {
    domain: [0, 1],
    step: true,
  });
  const path = geometry.series[0].path;
  assert.match(path, /L/, "阶梯线必须出现 L");
  assert.doesNotMatch(path, /C/, "阶梯线不做平滑");
  // 0% 贴底、100% 贴顶；90% / 80% 各自保持到下一个采样位置才跳变。
  const segments = [...path.matchAll(/L([\d.]+) ([\d.]+)/g)].map((match) => ({
    x: Number(match[1]),
    y: Number(match[2]),
  }));
  const first = segments[0];
  assert.equal(first.x, 50, "先横移到下一个采样位置");
  assert.equal(first.y, 4.8, "横移时保持旧值 90%");
  const second = segments[1];
  assert.equal(second.x, 50, "再在同一个 x 垂直跳变");
  assert.equal(second.y, 8.6, "跳到 80%");
});

test("step area follows the same staircase and closes at the bottom", () => {
  const geometry = multi({ values: [0.9, 0.8], area: true }, 100, 40, {
    domain: [0, 1],
    step: true,
  });
  const area = geometry.series[0].area;
  assert.ok(area);
  assert.match(area, /L/);
  assert.match(area, /Z$/);
  assert.ok(
    coords(area).some((point) => point.y === 4.8),
    "面积顶边保留第一步的水平段",
  );
});

test("auto min–max keeps points off the zero baseline", () => {
  const geometry = multi({ values: [100, 120, 110] }, 100, 40);
  assert.equal(geometry.min, 100);
  assert.equal(geometry.max, 120);
  const points = coords(geometry.series[0].path);
  assert.ok(points.every((point) => point.y > 1 && point.y < 39));
  assert.ok(Math.abs(points[0].y - (1 + 38 * (1 - 10 / 140))) < 0.6);
});
