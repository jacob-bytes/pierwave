import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TRAFFIC_AXIS_MAX,
  ME_TRAFFIC_BARS,
  ME_TRAFFIC_EMPTY_HEIGHT,
  formatMeTrafficTick,
  formatTrafficCumulativeTick,
  formatTrafficDayLabel,
  meTrafficAxis,
  trafficBarPercent,
  trafficBarTotal,
  trafficCumulativeAxisTicks,
  trafficCumulativePath,
  trafficCumulativePoints,
  trafficDayTotal,
} from "./meTrafficBars.ts";

const GB = 1024 ** 3;

test("meTrafficAxis: 7 天柱图固定 4 个标签 / 3 个区间，demo 的 0/2/4/6 GB", () => {
  const axis = meTrafficAxis(4.65 * GB);
  assert.equal(axis.ticks.length, 4);
  assert.deepEqual(
    axis.ticks.map((tick) => formatMeTrafficTick(tick, axis.max)),
    ["0", "2 GB", "4 GB", "6 GB"],
  );
  assert.ok(axis.max >= 4.65 * GB, "top tick must cover the tallest bar");
});

test("meTrafficAxis: 数据更大时只换步长，标签数量仍是 4 个", () => {
  const axis = meTrafficAxis(12 * GB);
  assert.equal(axis.ticks.length, 4);
  assert.deepEqual(
    axis.ticks.map((tick) => formatMeTrafficTick(tick, axis.max)),
    ["0", "5 GB", "10 GB", "15 GB"],
  );

  const big = meTrafficAxis(64 * GB);
  assert.equal(big.ticks.length, 4);
  assert.ok(big.max >= 64 * GB);
  // 轴顶一定等于最后一档，柱高不会被裁到 100% 以外。
  assert.equal(big.ticks.at(-1), big.max);
});

test("meTrafficAxis: 小于 1 GB 时整条轴切到 MB，不混排单位", () => {
  const axis = meTrafficAxis(0.42 * GB);
  assert.equal(axis.ticks.length, 4);
  assert.deepEqual(
    axis.ticks.map((tick) => formatMeTrafficTick(tick, axis.max)),
    ["0", "200 MB", "400 MB", "600 MB"],
  );
});

test("meTrafficAxis: 无数据 / 脏数据回落到 0/2/4/6 GB 参考轴", () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const axis = meTrafficAxis(value);
    assert.equal(axis.max, DEFAULT_TRAFFIC_AXIS_MAX);
    assert.deepEqual(
      axis.ticks.map((tick) => formatMeTrafficTick(tick, axis.max)),
      ["0", "2 GB", "4 GB", "6 GB"],
    );
  }
});

test("trafficDayTotal 只累加有限的正数上下行", () => {
  assert.equal(trafficDayTotal({ downlink: 4 * GB, uplink: GB }), 5 * GB);
  assert.equal(trafficDayTotal({ downlink: 0, uplink: 0 }), 0);
  assert.equal(
    trafficDayTotal({ downlink: Number.NaN, uplink: Number.POSITIVE_INFINITY }),
    0,
  );
  assert.equal(trafficDayTotal({ downlink: -2, uplink: 3 }), 3);
  assert.equal(trafficDayTotal(null), 0);
});

test("trafficBarTotal: 整窗没采样是 null（显示 —），有采样才求和", () => {
  assert.equal(trafficBarTotal([]), null);
  assert.equal(trafficBarTotal(null), null);
  assert.equal(trafficBarTotal(undefined), null);
  assert.equal(
    trafficBarTotal([
      { downlink: 0, uplink: 0, weighted: 0 },
      { downlink: 0, uplink: 0, weighted: 2 * GB },
    ]),
    null,
    "只有计费量没有上下行时柱子是空的，chip 也不能显示 0",
  );
  assert.equal(
    trafficBarTotal([
      { downlink: 4 * GB, uplink: GB, weighted: 40 * GB },
      { downlink: 2 * GB, uplink: 0, weighted: 20 * GB },
    ]),
    7 * GB,
    "chip 必须和堆叠柱同口径（下行 + 上行），不是 weighted",
  );
});

test("trafficBarPercent 压到 0–100，轴顶不会溢出一条柱", () => {
  assert.equal(trafficBarPercent(0, 6 * GB), 0);
  assert.equal(trafficBarPercent(3 * GB, 6 * GB), 50);
  assert.equal(trafficBarPercent(12 * GB, 6 * GB), 100);
  assert.equal(trafficBarPercent(-1, 6 * GB), 0);
  assert.equal(trafficBarPercent(Number.NaN, 6 * GB), 0);
  assert.equal(trafficBarPercent(1, 0), 0);
});

test("trafficCumulativePoints: 从 0 累加到 7 天总量，终点等于柱图总量", () => {
  const slots = [
    { downlink: 4 * GB, uplink: GB },
    { downlink: 0, uplink: 0 },
    null,
    { downlink: 2 * GB, uplink: 0.5 * GB },
    { downlink: 0, uplink: 0 },
    { downlink: 1 * GB, uplink: 0.5 * GB },
    { downlink: 3 * GB, uplink: GB },
  ];
  const points = trafficCumulativePoints(slots);
  assert.equal(points.length, 7);
  assert.deepEqual(
    points.map((point) => point.cumulative),
    [5 * GB, 5 * GB, 5 * GB, 7.5 * GB, 7.5 * GB, 9 * GB, 13 * GB],
  );
  assert.equal(points.at(-1).cumulative, trafficBarTotal(slots));
  // 7 根柱的中心：12.5% → 87.5%。
  assert.equal(points[0].x, (0.5 / 7) * 100);
  assert.ok(Math.abs(points.at(-1).x - (6.5 / 7) * 100) < 1e-9);
  // 累计只增不减，所以 y 只降不升；终点在轴顶（y=0）。
  for (let index = 1; index < points.length; index += 1) {
    assert.ok(points[index].y <= points[index - 1].y);
  }
  assert.equal(points.at(-1).y, 0);
});

test("trafficCumulativePoints: 空数据全在基线，组件据此不画线", () => {
  const points = trafficCumulativePoints(Array.from({ length: 7 }, () => null));
  assert.equal(points.length, 7);
  assert.ok(points.every((point) => point.cumulative === 0 && point.y === 100));
  assert.deepEqual(trafficCumulativePoints([]), []);
});

test("trafficCumulativePath: 单调三次曲线，起点/终点与采样点一致且不回弹", () => {
  const points = trafficCumulativePoints([
    { downlink: 1 * GB, uplink: 0 },
    { downlink: 0, uplink: 0 },
    { downlink: 3 * GB, uplink: 0 },
    { downlink: 1 * GB, uplink: 0 },
    { downlink: 2 * GB, uplink: 0 },
    { downlink: 0.5 * GB, uplink: 0 },
    { downlink: 1.5 * GB, uplink: 0 },
  ]);
  const path = trafficCumulativePath(points);
  assert.match(path, /^M [\d.]+ [\d.]+/);
  assert.equal((path.match(/ C /g) ?? []).length, 6);
  const last = points.at(-1);
  assert.ok(path.endsWith(`${last.x.toFixed(3).replace(/\.?0+$/, "")} 0`));

  // 解析每段 Beziér 的控制点 / 终点，采样并确认曲线没有向下回弹。
  const numbers = path
    .replace(/[MC]/g, " ")
    .trim()
    .split(/\s+/)
    .map(Number);
  let previousY = numbers[1];
  for (let index = 2; index + 5 < numbers.length; index += 6) {
    const control1Y = numbers[index + 1];
    const control2Y = numbers[index + 3];
    const endY = numbers[index + 5];
    // 单调递减：两个控制点必须夹在起终点之间，曲线不会回弹。
    if (
      control1Y > previousY ||
      control2Y > previousY ||
      control1Y < endY ||
      control2Y < endY ||
      endY > previousY
    ) {
      assert.fail(`curve rebounds at segment ${index}: ${control1Y}/${control2Y}/${endY}`);
    }
    previousY = endY;
  }
  assert.equal(trafficCumulativePath([]), "");

  // 窗口开始时的累计是 0：曲线从绘图区左下角出发，终点仍是 7 天总量。
  const fromOrigin = trafficCumulativePath(points, { fromOrigin: true });
  assert.match(fromOrigin, /^M 0 100/);
  assert.ok(fromOrigin.endsWith(`${last.x.toFixed(3).replace(/\.?0+$/, "")} 0`));
});

test("cumulative axis: 3 ticks (0 / half / total), GB or TB", () => {
  const ticks = trafficCumulativeAxisTicks(21.4 * GB);
  assert.equal(ticks.length, 3);
  assert.deepEqual(ticks, [0, 10.7 * GB, 21.4 * GB]);
  assert.deepEqual(
    ticks.map((tick) => formatTrafficCumulativeTick(tick, 21.4 * GB)),
    ["0", "10.7 GB", "21.4 GB"],
  );

  const tb = 2 * 1024 ** 4;
  assert.deepEqual(
    trafficCumulativeAxisTicks(tb).map((tick) =>
      formatTrafficCumulativeTick(tick, tb),
    ),
    ["0", "1 TB", "2 TB"],
  );
  assert.deepEqual(trafficCumulativeAxisTicks(0), []);
  assert.deepEqual(trafficCumulativeAxisTicks(Number.NaN), []);
});

test("formatTrafficDayLabel 把 ISO 自然日缩成 M/D，其它格式原样返回", () => {
  assert.equal(formatTrafficDayLabel("2026-11-24"), "11/24");
  assert.equal(formatTrafficDayLabel("2026-01-05"), "1/5");
  assert.equal(formatTrafficDayLabel("11/24"), "11/24");
  assert.equal(formatTrafficDayLabel(""), "");
});

test("常量与 demo 对齐：7 根柱、空柱 2px", () => {
  assert.equal(ME_TRAFFIC_BARS, 7);
  assert.equal(ME_TRAFFIC_EMPTY_HEIGHT, 2);
  assert.equal(DEFAULT_TRAFFIC_AXIS_MAX, 6 * GB);
});
