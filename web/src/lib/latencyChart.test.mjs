import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  LATENCY_TIME_TICKS,
  LATENCY_Y_BOTTOM,
  LATENCY_Y_TOP,
  latencyAxis,
  latencyChartData,
  latencyGeometry,
  latencyPercentile,
  latencyTickIndices,
  latencyY,
} from "./latencyChart.ts";

/**
 * 24 小时延迟趋势的纯逻辑契约：
 * - null 是缺口，统计与几何都跳过，不用 0 / 插值补齐；
 * - p50 / p95 / 当前（server.latency_ms，由组件取）分开计算；
 * - y 轴固定 3 档，x 轴 4 个时刻 + 右端「现在」；
 * - 空数据返回 null，卡片据此显示「暂无延迟数据」。
 */

const HOUR = 3_600;
const START = 1_790_000_000;

/** 24 个整点桶，`values[i]` 直接映射到第 i 个小时。 */
function seriesOf(values) {
  return {
    window_secs: 86_400,
    step_secs: HOUR,
    t: Array.from({ length: values.length }, (_, index) => START + index * HOUR),
    latency_ms: values,
  };
}

test("24 个整点桶：缺口跳过、p50/p95 只算有效点", () => {
  // 20 个有效点：18–37 ms；第 3 / 9 / 15 / 21 小时无数据。
  const values = Array.from({ length: 24 }, (_, index) =>
    [3, 9, 15, 21].includes(index) ? null : 18 + (index % 10),
  );
  const data = latencyChartData(seriesOf(values));

  assert.equal(data.total, 24);
  assert.equal(data.samples, 20);
  assert.equal(data.points.length, 24);
  assert.equal(data.points[3].ms, null);
  assert.equal(data.points[3].ts, START + 3 * HOUR);
  // 20 个有效值的 R-7 中位数落在 21/22 之间 → 22；p95 接近尾部 → 26。
  assert.equal(data.p50, 22);
  assert.equal(data.p95, 26);
  assert.equal(data.max, 27);
  assert.deepEqual(data.tickIndices, [0, 6, 12, 18]);
});

test("t 字段缺失 / 脏数据时 ts 为 null，但读数仍可用", () => {
  const data = latencyChartData({
    latency_ms: [20, 30, 40],
    t: [Number.NaN, undefined, "x"],
  });
  assert.deepEqual(
    data.points.map((point) => point.ts),
    [null, null, null],
  );
  assert.equal(data.samples, 3);
  assert.equal(data.p50, 30);
});

test("全空 / 旧后端缺字段 → 没有摘要，也不产生假折线", () => {
  for (const series of [null, undefined, {}, { latency_ms: [null, null] }]) {
    const data = latencyChartData(series);
    assert.equal(data.samples, 0);
    assert.equal(data.p50, null);
    assert.equal(data.p95, null);
    assert.equal(data.max, null);
    const geometry = latencyGeometry(data.values, latencyAxis(data.max).top);
    assert.equal(geometry.line, null);
    assert.equal(geometry.area, null);
    assert.equal(geometry.segments, 0);
  }
});

test("分位数线性插值，p50 / p95 边界稳定", () => {
  assert.equal(latencyPercentile([], 0.5), null);
  assert.equal(latencyPercentile([null, Number.NaN, -1], 0.5), null);
  assert.equal(latencyPercentile([28], 0.5), 28);
  assert.equal(latencyPercentile([20, 30], 0.5), 25);
  assert.equal(latencyPercentile([20, 30], 0.95), 30);
  const values = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(latencyPercentile(values, 0.5), 51);
  assert.equal(latencyPercentile(values, 0.95), 95);
});

test("y 轴固定 3 档，上界贴合数据且不出现 NaN", () => {
  assert.deepEqual(latencyAxis(null), {
    top: 1,
    mid: 0.5,
    ticks: [0, 0.5, 1],
  });
  assert.deepEqual(latencyAxis(43), { top: 50, mid: 25, ticks: [0, 25, 50] });
  assert.deepEqual(latencyAxis(110), {
    top: 150,
    mid: 75,
    ticks: [0, 75, 150],
  });
  assert.deepEqual(latencyAxis(8), { top: 10, mid: 5, ticks: [0, 5, 10] });
  assert.deepEqual(latencyAxis(0), { top: 1, mid: 0.5, ticks: [0, 0.5, 1] });
  for (const value of [null, 0, 1, 43, 110, 8_000]) {
    const axis = latencyAxis(value);
    assert.equal(axis.ticks.length, 3);
    assert.ok(axis.top >= (value ?? 0));
    assert.ok(axis.mid > 0 && axis.mid < axis.top);
  }
  assert.equal(latencyY(50, 50), LATENCY_Y_TOP);
  assert.equal(latencyY(0, 50), LATENCY_Y_BOTTOM);
  assert.ok(Number.isFinite(latencyY(25, 0)));
});

test("折线在缺口处抬笔：不插值、不跨缺口连线", () => {
  const values = [10, null, 20, 30, null, null, 40, 50];
  const geometry = latencyGeometry(values, 50);

  assert.equal(geometry.points, 5);
  assert.equal(geometry.segments, 2);
  // 两段各一个 M：10 是孤立点不画；20–30 与 40–50 各一段。
  assert.equal((geometry.line.match(/M/g) ?? []).length, 2);
  assert.equal((geometry.line.match(/L/g) ?? []).length, 2);
  assert.equal((geometry.area.match(/Z/g) ?? []).length, 2);
  // 20 的 x = 2/7 × 100 = 28.57；30 = 42.86；40 = 85.71；50 = 100。
  assert.match(geometry.line, /M28\.57 /);
  assert.match(geometry.line, /L42\.86 /);
  assert.match(geometry.line, /M85\.71 /);
  assert.doesNotMatch(geometry.line, /M0\.00 /);
});

test("x 轴刻度：24 桶 → 0/6/12/18，288 桶 → 每 6 小时，短数组去重", () => {
  assert.equal(LATENCY_TIME_TICKS, 4);
  assert.deepEqual(latencyTickIndices(24), [0, 6, 12, 18]);
  assert.deepEqual(latencyTickIndices(288), [0, 72, 144, 216]);
  assert.deepEqual(latencyTickIndices(1), [0]);
  assert.deepEqual(latencyTickIndices(2), [0, 1]);
  assert.deepEqual(latencyTickIndices(0), []);
});

test("i18n：新键在中英两边都齐全，文案固定", () => {
  assert.equal(zh.publicStatus.detail.latencyOver24h, "24 小时延迟趋势");
  assert.equal(en.publicStatus.detail.latencyOver24h, "24h latency trend");
  assert.equal(zh.publicStatus.detail.latencyEmpty, "暂无延迟数据");
  assert.equal(en.publicStatus.detail.latencyEmpty, "No latency data");
  // 序列是 24 个小时均值：标签必须写明口径，不能把小时均值分位冒充样本分位。
  assert.match(zh.publicStatus.detail.latencyP50, /小时均值/);
  assert.match(en.publicStatus.detail.latencyP50, /hourly avg/i);
  assert.match(zh.publicStatus.detail.latencyP95, /小时均值/);
  assert.match(en.publicStatus.detail.latencyP95, /hourly avg/i);
  assert.equal(zh.publicStatus.detail.latencyCurrent, "当前");
  assert.equal(en.publicStatus.detail.latencyCurrent, "Current");
  assert.equal(
    zh.publicStatus.detail.viewAvailabilityDetails,
    "查看可用性明细",
  );
  assert.equal(
    en.publicStatus.detail.viewAvailabilityDetails,
    "View availability details",
  );
});
