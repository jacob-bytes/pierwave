import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TRAFFIC_AXIS_MAX,
  ME_TRAFFIC_BARS,
  ME_TRAFFIC_EMPTY_HEIGHT,
  formatMeTrafficTick,
  formatTrafficDayLabel,
  meTrafficAxis,
  trafficBarPercent,
  trafficBarTotal,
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
