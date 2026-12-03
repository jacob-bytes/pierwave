import assert from "node:assert/strict";
import test from "node:test";
import {
  ME_FORWARD_CHAIN_DAYS,
  forwardChainChart,
  forwardChainDayLabel,
  forwardChainDayPositions,
  forwardChainSeries,
  isForwardChainEmpty,
} from "./meForwardChainUsage.ts";

const MB = 1024 * 1024;

const day = (overrides = {}) => ({
  day: "2026-11-24",
  bytes: 100,
  weighted: 120,
  chain_bytes: 0,
  chain_weighted: 0,
  ...overrides,
});

test("窗口固定 7 天，与请求参数对齐", () => {
  assert.equal(ME_FORWARD_CHAIN_DAYS, 7);
});

test("forwardChainSeries 分开累计普通转发与链入口的计费值", () => {
  const days = [
    day({ day: "2026-11-24", weighted: 192 * MB, chain_weighted: 32 * MB }),
    day({ day: "2026-11-25", weighted: 224 * MB, chain_weighted: 48 * MB }),
    day({ day: "2026-11-26", weighted: 0, chain_weighted: 0 }),
  ];
  const series = forwardChainSeries(days);

  assert.deepEqual(series.dates, ["2026-11-24", "2026-11-25", "2026-11-26"]);
  assert.deepEqual(series.forward, [192 * MB, 224 * MB, 0]);
  assert.deepEqual(series.chain, [32 * MB, 48 * MB, 0]);
  assert.deepEqual(series.totals, { forward: 416 * MB, chain: 80 * MB });
});

test("forwardChainSeries 把缺失的链字段当 0，不伪造数据", () => {
  const series = forwardChainSeries([
    { day: "2026-11-24", bytes: 10, weighted: 12 },
    { day: "2026-11-25", bytes: 20, weighted: 24, chain_bytes: null, chain_weighted: null },
  ]);
  assert.deepEqual(series.forward, [12, 24]);
  assert.deepEqual(series.chain, [0, 0]);
  assert.deepEqual(series.totals, { forward: 36, chain: 0 });
  assert.deepEqual(series.bytes, { forward: 30, chain: 0 });
});

test("forwardChainSeries 过滤 NaN / Infinity / 负数，输入不被修改", () => {
  const days = [
    day({ weighted: Number.NaN, chain_weighted: Number.POSITIVE_INFINITY }),
    day({ weighted: -100, chain_weighted: -1 }),
    day({ weighted: 50, chain_weighted: 50, bytes: -1, chain_bytes: -1 }),
  ];
  const series = forwardChainSeries(days);
  assert.deepEqual(series.forward, [0, 0, 50]);
  assert.deepEqual(series.chain, [0, 0, 50]);
  assert.deepEqual(series.totals, { forward: 50, chain: 50 });
  assert.deepEqual(series.bytes, { forward: 200, chain: 0 });
  assert.equal(days[0].weighted, Number.NaN);
});

test("空输入返回等长的空序列与 0 合计", () => {
  for (const input of [null, undefined, []]) {
    const series = forwardChainSeries(input);
    assert.deepEqual(series.dates, []);
    assert.deepEqual(series.forward, []);
    assert.deepEqual(series.chain, []);
    assert.deepEqual(series.totals, { forward: 0, chain: 0 });
    assert.deepEqual(series.bytes, { forward: 0, chain: 0 });
  }
});

test("空态：两边都没有流量且没有明细行", () => {
  const empty = forwardChainSeries([
    day({ weighted: 0, chain_weighted: 0, bytes: 0, chain_bytes: 0 }),
  ]);
  assert.equal(isForwardChainEmpty(empty, []), true);
  assert.equal(isForwardChainEmpty(empty, null), true);
  assert.equal(isForwardChainEmpty(empty, undefined), true);
  // 有明细行就不算空：有转发但暂时没流量，不能折叠成空卡。
  assert.equal(isForwardChainEmpty(empty, [{ forward_id: "fwd-a" }]), false);
});

test("链-only：没有普通转发明细与计费值，但链有数据 → 不是空态", () => {
  const series = forwardChainSeries([
    day({ weighted: 0, bytes: 0, chain_weighted: 32 * MB, chain_bytes: 40 * MB }),
  ]);
  assert.equal(series.totals.forward, 0);
  assert.equal(series.totals.chain, 32 * MB);
  assert.equal(isForwardChainEmpty(series, []), false);
});

test("只有原始字节也算有流量，不误判成空态", () => {
  const series = forwardChainSeries([
    day({ weighted: 0, bytes: 4096, chain_weighted: 0, chain_bytes: 0 }),
  ]);
  assert.equal(isForwardChainEmpty(series, []), false);
});

test("日期标签：YYYY-MM-DD → MM/DD，异常值不抛错", () => {
  assert.equal(forwardChainDayLabel("2026-11-24"), "11/24");
  assert.equal(forwardChainDayLabel(" 2026-01-02 "), "01/02");
  assert.equal(forwardChainDayLabel(""), "—");
  assert.equal(forwardChainDayLabel("2026-11-24T00:00:00Z"), "11/24");
  assert.equal(forwardChainDayLabel("not-a-date"), "not-a-date");
});

test("日期位置：首点 0%、末点 100%，单点居中", () => {
  assert.deepEqual(forwardChainDayPositions(0), []);
  assert.deepEqual(forwardChainDayPositions(-3), []);
  assert.deepEqual(forwardChainDayPositions(1), [50]);
  const positions = forwardChainDayPositions(7);
  assert.equal(positions.length, 7);
  assert.equal(positions[0], 0);
  assert.equal(positions.at(-1), 100);
  positions.forEach((position, index) => {
    assert.ok(Math.abs(position - (index * 100) / 6) < 1e-9);
  });
});

/** 从 `M0.00 99.00 L16.67 99.00 …` 里取每个点的 y。 */
function pathYValues(path) {
  const pairs = [...path.matchAll(/[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g)];
  return pairs.map((match) => Number(match[2]));
}

const FILLED_DAYS = [
  day({ day: "2026-11-24", weighted: 192 * MB, chain_weighted: 32 * MB }),
  day({ day: "2026-11-25", weighted: 224 * MB, chain_weighted: 48 * MB }),
  day({ day: "2026-11-26", weighted: 256 * MB, chain_weighted: 40 * MB }),
  day({ day: "2026-11-27", weighted: 192 * MB, chain_weighted: 64 * MB }),
  day({ day: "2026-11-28", weighted: 256 * MB, chain_weighted: 48 * MB }),
  day({ day: "2026-11-29", weighted: 224 * MB, chain_weighted: 64 * MB }),
  day({ day: "2026-11-30", weighted: 130 * MB, chain_weighted: 32 * MB }),
];

test("双线：两条 path 都存在、坐标点与日期一一对应", () => {
  const series = forwardChainSeries(FILLED_DAYS);
  const chart = forwardChainChart(series, [], 100, 100);
  assert.ok(chart);
  assert.match(chart.forward, /^M/);
  assert.match(chart.chain, /^M/);
  assert.notEqual(chart.forward, chart.chain);
  assert.equal(chart.points.length, 7);
  for (const point of chart.points) {
    assert.ok(point.forward && point.chain);
  }
  // 两条线共用零基线：0 值贴底（height - 1），峰值贴顶（1）。
  const yValues = [...pathYValues(chart.forward), ...pathYValues(chart.chain)];
  assert.ok(Math.min(...yValues) >= 1 - 1e-6);
  assert.ok(Math.max(...yValues) <= 99 + 1e-6);
  assert.ok(Math.max(...pathYValues(chart.forward)) > 1, "转发峰值抬高");
});

test("链-only：普通转发线是一条 0 的平线，链线正常起伏", () => {
  const series = forwardChainSeries(
    FILLED_DAYS.map((row) => ({
      ...row,
      weighted: 0,
      bytes: 0,
      chain_weighted: row.chain_weighted,
    })),
  );
  const chart = forwardChainChart(series, [], 100, 100);
  assert.ok(chart);
  assert.match(chart.forward, /^M/);
  const forwardY = pathYValues(chart.forward);
  assert.equal(forwardY.length, 7);
  assert.equal(new Set(forwardY).size, 1, "普通转发线必须贴底且为平线");
  assert.equal(forwardY[0], 99);
  const chainY = pathYValues(chart.chain);
  assert.ok(new Set(chainY).size > 1, "链线仍要有起伏");
  // 每个点都有坐标，悬停可以落在任意一天。
  assert.equal(chart.points.length, 7);
  assert.ok(chart.points.every((point) => point.forward && point.chain));
});

test("普通转发-only：链线也是贴底平线，不空窗", () => {
  const series = forwardChainSeries(
    FILLED_DAYS.map((row) => ({ ...row, chain_weighted: 0, chain_bytes: 0 })),
  );
  const chart = forwardChainChart(series, [], 100, 100);
  assert.ok(chart);
  const chainY = pathYValues(chart.chain);
  assert.equal(new Set(chainY).size, 1);
  assert.equal(chainY[0], 99);
});

test("空数据：两条线都不画（chart 为 null）", () => {
  const series = forwardChainSeries(
    FILLED_DAYS.map((row) => ({
      ...row,
      weighted: 0,
      bytes: 0,
      chain_weighted: 0,
      chain_bytes: 0,
    })),
  );
  assert.equal(forwardChainChart(series, [], 100, 100), null);
});

test("有效点不足 2 个时不画线", () => {
  const series = forwardChainSeries([
    day({ weighted: 192 * MB, chain_weighted: 32 * MB }),
  ]);
  assert.equal(forwardChainChart(series, [], 100, 100), null);
});

test("尺寸非法时不画线", () => {
  const series = forwardChainSeries(FILLED_DAYS);
  assert.equal(forwardChainChart(series, [], 0, 100), null);
  assert.equal(forwardChainChart(series, [], 100, -1), null);
});
