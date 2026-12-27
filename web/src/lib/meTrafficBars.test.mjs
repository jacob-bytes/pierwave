import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TRAFFIC_AXIS_MAX,
  ME_TRAFFIC_BARS,
  ME_TRAFFIC_EMPTY_HEIGHT,
  ME_TRAFFIC_RANGES,
  ME_TRAFFIC_X_TICK_LIMIT,
  formatMeTrafficTick,
  formatTrafficCumulativeTick,
  formatTrafficDayLabel,
  meTrafficAxis,
  meTrafficSlots,
  trafficBarDelayMs,
  trafficBarPercent,
  trafficBarTotal,
  trafficCumulativeAxisTicks,
  trafficCumulativePath,
  trafficCumulativePoints,
  trafficDayTotal,
  trafficWeightedCumulativePoints,
  trafficWeightedDayTotal,
  trafficXAxisTickIndices,
} from "./meTrafficBars.ts";
import { trafficWindowTotal } from "./meOverview.ts";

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

test("meTrafficSlots: 7 天窗口 7 个槽位，30 天窗口 30 个槽位", () => {
  const days = Array.from({ length: 30 }, (_, index) => ({
    date: `2026-11-${String(index + 1).padStart(2, "0")}`,
    downlink: index,
    uplink: 0,
  }));

  const seven = meTrafficSlots(days, 7);
  assert.equal(seven.length, 7);
  // 最近的一天固定在最右；30 天数据切 7 天只保留最后 7 天。
  assert.equal(seven.at(-1)?.date, "2026-11-30");
  assert.equal(seven[0]?.date, "2026-11-24");

  const thirty = meTrafficSlots(days, 30);
  assert.equal(thirty.length, 30);
  assert.equal(thirty[0]?.date, "2026-11-01");
  assert.equal(thirty.at(-1)?.date, "2026-11-30");

  // 数据不足时左侧补 null（靠右对齐），不伪造早期的柱。
  const short = meTrafficSlots(days.slice(-3), 7);
  assert.equal(short.length, 7);
  assert.deepEqual(short.slice(0, 4), [null, null, null, null]);
  assert.equal(short[4]?.date, "2026-11-28");
  // 空 / 脏输入仍是固定槽位，不会返回 NaN 长度的数组。
  assert.equal(meTrafficSlots(null, 7).length, 7);
  assert.equal(meTrafficSlots(undefined, 30).length, 30);
  assert.equal(meTrafficSlots([], 0).length, ME_TRAFFIC_BARS);
});

test("trafficXAxisTickIndices: 7 天全显示，30 天均匀压到 6 个", () => {
  assert.deepEqual(ME_TRAFFIC_RANGES, [7, 30]);
  assert.equal(ME_TRAFFIC_X_TICK_LIMIT, 6);

  // 7 天及以内：每个日期都留，刻度数 = 柱数。
  assert.deepEqual(trafficXAxisTickIndices(7), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(trafficXAxisTickIndices(5), [0, 1, 2, 3, 4]);

  // 30 天：首尾都在、严格递增、正好 6 个，避免 30 个日期挤成黑边。
  const ticks = trafficXAxisTickIndices(30);
  assert.equal(ticks.length, 6);
  assert.equal(ticks[0], 0);
  assert.equal(ticks.at(-1), 29);
  for (let index = 1; index < ticks.length; index += 1) {
    assert.ok(ticks[index] > ticks[index - 1], `ticks not increasing: ${ticks}`);
  }

  assert.deepEqual(trafficXAxisTickIndices(0), []);
  assert.deepEqual(trafficXAxisTickIndices(Number.NaN), []);
});

test("trafficBarDelayMs: 30 根柱压缩入场节奏，整组仍在 360ms 内", () => {
  assert.equal(trafficBarDelayMs(7, 0), 0);
  assert.equal(trafficBarDelayMs(7, 6), 240);
  assert.equal(trafficBarDelayMs(30, 0), 0);
  assert.equal(trafficBarDelayMs(30, 29), 348);
  assert.equal(trafficBarDelayMs(30, -1), 0);
});

test("trafficCumulativePoints: 30 天窗口按 30 个槽位排布 x 坐标", () => {
  const slots = Array.from({ length: 30 }, () => ({
    downlink: GB,
    uplink: 0,
  }));
  const points = trafficCumulativePoints(slots, 30);
  assert.equal(points.length, 30);
  assert.equal(points[0].x, (0.5 / 30) * 100);
  assert.ok(Math.abs(points.at(-1).x - (29.5 / 30) * 100) < 1e-9);
  assert.equal(points.at(-1).cumulative, 30 * GB);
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

test("weighted 合计与 raw 柱口径分离：UI 总量用 weighted，柱总量仍保留 raw", () => {
  const slots = [
    { downlink: 4 * GB, uplink: GB, weighted: 40 * GB },
    { downlink: 2 * GB, uplink: 0, weighted: 20 * GB },
  ];
  // 堆叠柱仍是原始上下行（raw helper 语义不变）。
  assert.equal(trafficBarTotal(slots), 7 * GB);
  // 顶部 chip / 套餐卡统一用计费量 weighted。
  assert.equal(trafficWindowTotal(slots), 60 * GB);
  assert.equal(trafficWeightedDayTotal(slots[0]), 40 * GB);
});

test("weighted day total falls back to raw only when weighted is missing/invalid", () => {
  // weighted 显式 0 是真实值（0 比率的节点），不能回落成 raw。
  assert.equal(trafficWeightedDayTotal({ downlink: 2 * GB, uplink: GB, weighted: 0 }), 0);
  assert.equal(trafficWeightedDayTotal({ downlink: 2 * GB, uplink: GB }), 3 * GB);
  assert.equal(
    trafficWeightedDayTotal({ downlink: 2 * GB, uplink: GB, weighted: Number.NaN }),
    3 * GB,
  );
  assert.equal(
    trafficWeightedDayTotal({ downlink: 2 * GB, uplink: GB, weighted: -1 }),
    3 * GB,
  );
  assert.equal(trafficWeightedDayTotal(null), 0);
});

test("weighted cumulative points follow weighted totals, not raw bars", () => {
  const slots = [
    { downlink: 4 * GB, uplink: GB, weighted: 40 * GB },
    { downlink: 0, uplink: 0, weighted: 0 },
    null,
    { downlink: 2 * GB, uplink: 0.5 * GB, weighted: 15 * GB },
  ];
  const raw = trafficCumulativePoints(slots);
  const weighted = trafficWeightedCumulativePoints(slots);
  assert.deepEqual(
    raw.map((point) => point.cumulative),
    [5 * GB, 5 * GB, 5 * GB, 7.5 * GB],
  );
  assert.deepEqual(
    weighted.map((point) => point.cumulative),
    [40 * GB, 40 * GB, 40 * GB, 55 * GB],
  );
  assert.equal(weighted.at(-1).cumulative, trafficWindowTotal(slots));
  assert.equal(weighted.length, 4);
  assert.equal(weighted.at(-1).y, 0);
  // 空槽位 / 全 0 时仍然全部落在基线，组件据此不画线。
  assert.ok(
    trafficWeightedCumulativePoints([null, null]).every(
      (point) => point.cumulative === 0 && point.y === 100,
    ),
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
