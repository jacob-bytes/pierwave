import assert from "node:assert/strict";
import test from "node:test";
import {
  ME_FORWARD_CHAIN_DAYS,
  forwardChainAxis,
  forwardChainChart,
  forwardChainDayLabel,
  forwardChainDayPositions,
  forwardChainSeries,
  isForwardChainEmpty,
} from "./meForwardChainUsage.ts";
import { formatByteAxisTick } from "./chartAxis.ts";

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * MB;
const TB = 1024 * GB;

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

/* ------------------------------------------------------------------ */
/* y 轴                                                               */
/* ------------------------------------------------------------------ */

test("y 轴按两条线的最大值取 3–4 档，含 0，落在 MB / GB / TB 上", () => {
  const cases = [
    [256 * MB, ["0", "100 MB", "200 MB", "300 MB"]],
    [64 * MB, ["0", "25 MB", "50 MB", "75 MB"]],
    [46.6 * GB, ["0", "20 GB", "40 GB", "60 GB"]],
    [3.2 * TB, ["0", "2 TB", "4 TB"]],
  ];
  for (const [peak, labels] of cases) {
    const axis = forwardChainAxis(peak);
    assert.deepEqual(axis.labels, labels);
    assert.equal(axis.ticks[0], 0, "0 刻度必须在");
    assert.equal(axis.ticks.length, labels.length);
    assert.ok(axis.max >= peak, `顶档 ${axis.max} 必须覆盖 ${peak}`);
    assert.equal(axis.max, axis.ticks.at(-1));
    for (let index = 1; index < axis.ticks.length; index += 1) {
      assert.ok(axis.ticks[index] > axis.ticks[index - 1], "刻度严格递增");
    }
  }
});

test("y 轴任意峰值都给 3–4 档（1 B 除外只剩两档）", () => {
  const peaks = [
    2,
    1 * KB,
    1023 * KB,
    1 * MB,
    1.5 * MB,
    7.3 * MB,
    1 * GB,
    1.5 * GB,
    999 * GB,
    1 * TB,
    7.7 * TB,
  ];
  for (const peak of peaks) {
    const axis = forwardChainAxis(peak);
    assert.ok(
      axis.ticks.length >= 3 && axis.ticks.length <= 4,
      `${peak}: ${axis.ticks.length} 档`,
    );
    assert.equal(axis.ticks[0], 0);
    assert.ok(axis.max >= peak, `${peak}: max ${axis.max}`);
  }
});

test("y 轴标签沿用 formatBytes 口径：0 无单位，其余 1024 进位", () => {
  for (const peak of [256 * MB, 46.6 * GB, 3.2 * TB]) {
    const axis = forwardChainAxis(peak);
    assert.equal(axis.labels[0], "0");
    axis.ticks.forEach((tick, index) => {
      assert.equal(axis.labels[index], formatByteAxisTick(tick));
    });
  }
  assert.deepEqual(forwardChainAxis(1 * GB).labels, ["0", "512 MB", "1 GB"]);
});

test("峰值恰好是 1 个 1024 单位时补到 3 档，不出现重复标签", () => {
  assert.deepEqual(forwardChainAxis(1 * MB).labels, ["0", "512 KB", "1 MB"]);
  assert.deepEqual(forwardChainAxis(1 * KB).labels, ["0", "512 B", "1 KB"]);
  // 1 B 无法再拆半步：保留 0 与 1 B 两档，不造重复标签。
  assert.deepEqual(forwardChainAxis(1).labels, ["0", "1 B"]);
});

test("两条线都为 0 / 脏值：只有 0 一档", () => {
  for (const value of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    undefined,
  ]) {
    const axis = forwardChainAxis(value);
    assert.deepEqual(axis.ticks, [0], String(value));
    assert.deepEqual(axis.labels, ["0"]);
    assert.equal(axis.max, 0);
  }
});

test("折线纵轴与 y 轴共用上界：峰值落在 256/300 的高度，不贴顶", () => {
  const series = forwardChainSeries(FILLED_DAYS);
  const chart = forwardChainChart(series, [], 100, 100);
  assert.ok(chart);
  assert.deepEqual(chart.axis.labels, ["0", "100 MB", "200 MB", "300 MB"]);
  const peak = Math.min(...pathYValues(chart.forward));
  // 99 - (256/300) * 98 = 15.37
  assert.ok(Math.abs(peak - 15.37) < 0.05, `peak ${peak}`);
  assert.ok(peak > 5, "顶档 300 MB 时 256 MB 不能画到顶");
});

test("两条线都为 0 但还有明细：贴底平线 + 0 一档轴，图不折叠成空态", () => {
  const series = forwardChainSeries(
    FILLED_DAYS.map((row) => ({
      ...row,
      weighted: 0,
      bytes: 0,
      chain_weighted: 0,
      chain_bytes: 0,
    })),
  );
  const chart = forwardChainChart(series, [{ forward_id: "fwd-a" }], 100, 100);
  assert.ok(chart);
  assert.deepEqual(chart.axis.ticks, [0]);
  assert.deepEqual(chart.axis.labels, ["0"]);
  for (const path of [chart.forward, chart.chain]) {
    const values = pathYValues(path);
    assert.equal(values.length, 7);
    assert.equal(new Set(values).size, 1);
    assert.equal(values[0], 99);
  }
});

test("显式传入 y 轴时按该上界缩放（0 基线不变）", () => {
  const axis = { max: 1 * GB, ticks: [0, 1 * GB], labels: ["0", "1 GB"] };
  const chart = forwardChainChart(
    forwardChainSeries(FILLED_DAYS),
    [],
    100,
    100,
    axis,
  );
  assert.ok(chart);
  assert.equal(chart.axis, axis);
  const peak = Math.min(...pathYValues(chart.forward));
  // 99 - (256/1024) * 98 = 74.5
  assert.ok(Math.abs(peak - 74.5) < 0.05, `peak ${peak}`);
});
