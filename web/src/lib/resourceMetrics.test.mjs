import assert from "node:assert/strict";
import test from "node:test";
import {
  isolatedIndices,
  metricDisplay,
  metricNumber,
  metricPercent,
  resourceTabs,
  resourceTrendData,
  usedPercent,
} from "./resourceMetrics.ts";

/**
 * 公开详情「资源趋势」的纯逻辑契约：
 * - CPU / 内存 / 硬盘按各自字段映射，连接 / 进程只在两条数组都存在时出现；
 * - null 是缺口：折线断开、摘要当前为 —，不拿 0 或旧值补位；
 * - 0 是有效读数：摘要写 0，折线画在基线，不进入空态；
 * - 空数组 / 全 null 不画假线；时间与横轴按数组下标对齐。
 */

const STEP = 300;
const START = 1_790_000_000;

function metrics(overrides = {}) {
  const t = Array.from({ length: 6 }, (_, index) => START + index * STEP);
  return {
    step_secs: STEP,
    start: START,
    t,
    cpu_percent: [10, null, 30, 0, null, 55],
    mem_used: [4, 8, null, 3, 2, 5],
    mem_total: [8, 8, 8, 0, 8, 8],
    disk_used: [30, 60, 90, 120, null, 15],
    disk_total: [120, 120, 120, 120, 120, 120],
    ...overrides,
  };
}

test("Tab 可用性：连接 / 进程两条数组都存在才追加", () => {
  assert.deepEqual(resourceTabs({}), ["cpu", "memory", "disk"]);
  assert.deepEqual(
    resourceTabs({ conn_count: [1], process_count: undefined }),
    ["cpu", "memory", "disk"],
  );
  assert.deepEqual(
    resourceTabs({ conn_count: [], process_count: [] }),
    ["cpu", "memory", "disk", "conn"],
  );
  assert.deepEqual(
    resourceTabs({ conn_count: [1], process_count: [2] }),
    ["cpu", "memory", "disk", "conn"],
  );
});

test("CPU：按 cpu_percent 映射，当前 / 均值 / 峰值只跳过 null", () => {
  const data = resourceTrendData(metrics(), "cpu");
  const line = data.lines[0];

  assert.deepEqual(line.values, [10, null, 30, 0, null, 55]);
  assert.equal(line.samples, 4);
  assert.equal(data.total, 6);
  assert.deepEqual(data.times, [
    START,
    START + STEP,
    START + 2 * STEP,
    START + 3 * STEP,
    START + 4 * STEP,
    START + 5 * STEP,
  ]);
  assert.deepEqual(line.summary, { current: 55, average: 23.75, peak: 55 });
  assert.equal(data.axisTop, 100);
  assert.deepEqual(data.yTicks, [0, 50, 100]);
  assert.equal(data.empty, false);
  // 4 个时刻刻度 + 组件右端的「现在」。
  assert.equal(data.tickIndices.length, 4);
});

test("缺口断开：两个连续段 + 两个孤立点，不跨 null 连线", () => {
  const data = resourceTrendData(
    metrics({ cpu_percent: [10, 11, null, 30, 40, 0] }),
    "cpu",
  );
  const geometry = data.lines[0].geometry;

  assert.equal(geometry.segments, 2);
  assert.equal(geometry.points, 5);
  assert.equal((geometry.line?.match(/M/g) ?? []).length, 2);
  // 0 画在 0 基线（viewBox 96），是有效读数而不是缺口。
  assert.match(geometry.line ?? "", /96\.00/);
  assert.ok(geometry.area !== null);
  assert.deepEqual(isolatedIndices([10, null, 30, 40, null, 0]), [0, 5]);
  assert.deepEqual(isolatedIndices([null, 7, null, 8, 9]), [1]);
});

test("0 是有效读数：摘要当前为 0%，不进入空态", () => {
  const data = resourceTrendData(
    metrics({ cpu_percent: [null, null, null, null, null, 0] }),
    "cpu",
  );
  assert.equal(data.empty, false);
  assert.equal(data.samples, 1);
  assert.deepEqual(data.lines[0].summary, {
    current: 0,
    average: 0,
    peak: 0,
  });
  // 孤立点画不成线，但仍然是有效采样。
  assert.equal(data.lines[0].geometry.line, null);
  assert.deepEqual(isolatedIndices(data.lines[0].values), [5]);
  assert.equal(metricDisplay(0), "0");
  assert.equal(metricDisplay(12.6), "13");
  assert.equal(metricDisplay(null), "—");
});

test("空数组 / 全 null：不画坐标轴、不画假线", () => {
  for (const cpu of [[], [null, null, null]]) {
    const data = resourceTrendData(metrics({ cpu_percent: cpu }), "cpu");
    assert.equal(data.empty, true);
    assert.equal(data.samples, 0);
    assert.equal(data.lines[0].geometry.line, null);
    assert.equal(data.lines[0].geometry.area, null);
    assert.equal(data.tickIndices.length, cpu.length === 0 ? 0 : 3);
    assert.deepEqual(data.lines[0].summary, {
      current: null,
      average: null,
      peak: null,
    });
  }
});

test("内存：used / total → 已用%，当前桶给 used/total 摘要", () => {
  const data = resourceTrendData(metrics(), "memory");
  const line = data.lines[0];

  assert.deepEqual(line.values, [50, 100, null, null, 25, 62.5]);
  assert.equal(line.samples, 4);
  assert.deepEqual(line.summary, {
    current: 62.5,
    average: (50 + 100 + 25 + 62.5) / 4,
    peak: 100,
  });
  assert.deepEqual(data.pair, { used: 5, total: 8 });
  assert.equal(data.empty, false);
});

test("内存 / 硬盘：最后一桶缺失时当前为 null，pair 也为 null", () => {
  const memory = resourceTrendData(
    metrics({
      mem_used: [4, 8, null, 3, 2, null],
      mem_total: [8, 8, 8, 0, 8, 8],
    }),
    "memory",
  );
  assert.equal(memory.lines[0].summary.current, null);
  assert.equal(memory.pair, null);
  assert.equal(memory.lines[0].summary.peak, 100);

  const disk = resourceTrendData(
    metrics({
      disk_used: [30, 60, 90, 120, null, 15],
      disk_total: [120, 120, 120, 120, 120, 120],
    }),
    "disk",
  );
  assert.deepEqual(
    disk.lines[0].values,
    [25, 50, 75, 100, null, 12.5],
  );
  assert.deepEqual(disk.pair, { used: 15, total: 120 });
});

test("已用百分比：缺失 / 总量非正数返回 null，越界夹到 100，0 合法", () => {
  assert.equal(usedPercent(4, 8), 50);
  assert.equal(usedPercent(0, 8), 0);
  assert.equal(usedPercent(120, 100), 100);
  assert.equal(usedPercent(4, 0), null);
  assert.equal(usedPercent(null, 8), null);
  assert.equal(usedPercent(4, null), null);
  assert.equal(usedPercent(Number.NaN, 8), null);
  assert.equal(metricPercent(120), 100);
  assert.equal(metricPercent(-1), null);
  assert.equal(metricNumber(0), 0);
  assert.equal(metricNumber(Number.POSITIVE_INFINITY), null);
  assert.equal(metricNumber(undefined), null);
});

test("时间戳非法时为 null，读数仍按原下标保留", () => {
  const data = resourceTrendData(
    metrics({ t: [Number.NaN, undefined, "x", START + 900, START + 1200, null] }),
    "cpu",
  );
  assert.deepEqual(data.times, [
    null,
    null,
    null,
    START + 900,
    START + 1200,
    null,
  ]);
  assert.equal(data.lines[0].samples, 4);
});

test("连接：两条线按 conn_count / process_count 映射，共用整齐纵轴", () => {
  const data = resourceTrendData(
    metrics({
      conn_count: [0, 2, null, 0, 1, 4],
      process_count: [null, 5, 7, null, 6, 0],
    }),
    "conn",
  );
  const [conn, process] = data.lines;

  assert.equal(data.tab, "conn");
  assert.deepEqual(conn.values, [0, 2, null, 0, 1, 4]);
  assert.deepEqual(process.values, [null, 5, 7, null, 6, 0]);
  assert.deepEqual(conn.summary, {
    current: 4,
    average: (0 + 2 + 0 + 1 + 4) / 5,
    peak: 4,
  });
  assert.deepEqual(process.summary, {
    current: 0,
    average: (5 + 7 + 6 + 0) / 4,
    peak: 7,
  });
  assert.equal(data.samples, 9);
  assert.equal(data.empty, false);
  assert.equal(data.pair, null);
  // 峰值 7 → 整齐上界 8，中间刻度 4。
  assert.equal(data.axisTop, 8);
  assert.deepEqual(data.yTicks, [0, 4, 8]);
  assert.equal(conn.geometry.segments, 2);
  assert.equal(process.geometry.segments, 2);
});

test("连接数组为空时 Tab 存在但为空态，不产生两条假线", () => {
  const data = resourceTrendData(
    metrics({ conn_count: [], process_count: [] }),
    "conn",
  );
  assert.equal(data.empty, true);
  assert.equal(data.total, 0);
  assert.equal(data.samples, 0);
  for (const line of data.lines) {
    assert.equal(line.geometry.line, null);
    assert.equal(line.geometry.area, null);
  }
});

test("连接 / 进程计数轴取整，步长至少 1，不出现 2.5 / 1.3", () => {
  const data = resourceTrendData(
    metrics({
      conn_count: [1, 2, 3, 2, 1, 3],
      process_count: [1, 1, 2, 2, 1, 2],
    }),
    "conn",
  );
  for (const tick of data.yTicks) {
    assert.equal(Number.isInteger(tick), true, `${tick} 不是整数`);
  }
  assert.ok(data.yTicks[1] >= 1);
  assert.equal(data.axisTop, data.yTicks[2]);

  // 只有 1 个连接 / 1 个进程时，上界也必须是整数，不能是 1.5 或 0.5。
  const one = resourceTrendData(
    metrics({ conn_count: [1], process_count: [1] }),
    "conn",
  );
  assert.deepEqual(one.yTicks, [0, 1, 2]);
  assert.equal(Number.isInteger(one.axisTop), true);
});

test("连接只缺主序列时仍画进程线，不进入整 Tab 空态", () => {
  const data = resourceTrendData(
    metrics({
      conn_count: [null, null, null, null, null, null],
      process_count: [3, 4, 5, 6, null, 7],
    }),
    "conn",
  );
  const [conn, process] = data.lines;
  assert.equal(data.empty, false);
  assert.equal(conn.values.every((value) => value === null), true);
  assert.equal(process.samples, 5);
  assert.equal(data.samples, 5);
  assert.notEqual(process.geometry.line, null);
  assert.equal(conn.geometry.line, null);
});
