import assert from "node:assert/strict";
import test from "node:test";
import {
  countReading,
  coverageTier,
  isolatedIndices,
  loadReading,
  metricDisplay,
  metricNumber,
  metricPercent,
  pairReading,
  percentReading,
  rateReading,
  RATE_FLOOR,
  resourcePanels,
  resourceTabs,
  resourceTrendData,
  resourceValueReading,
  resourceY,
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

/* ------------------------------------------------------------------ */
/* 覆盖率感知：分档、首末有效时间、当前 / 最后值                       */
/* ------------------------------------------------------------------ */

/** 288 个 5 分钟桶，只有 validIndices 里的桶有读数。 */
function coverageMetrics(validIndices, length = 288) {
  const valid = new Set(validIndices);
  const t = Array.from({ length }, (_, index) => START + index * STEP);
  const maybe = (index, value) => (valid.has(index) ? value : null);
  return {
    step_secs: STEP,
    start: START,
    t,
    cpu_percent: t.map((_, index) => maybe(index, 20 + (index % 5))),
    mem_used: t.map((_, index) => maybe(index, 2_000_000_000)),
    mem_total: t.map(() => 8_000_000_000),
    disk_used: t.map((_, index) => maybe(index, 40_000_000_000)),
    disk_total: t.map(() => 120_000_000_000),
    conn_count: t.map((_, index) => maybe(index, 10)),
    process_count: t.map((_, index) => maybe(index, 20)),
  };
}

test("覆盖率分档：<10% 积累、10%–90% 稀疏、>90% 完整", () => {
  assert.equal(coverageTier(0), "accumulating");
  assert.equal(coverageTier(0.05), "accumulating");
  assert.equal(coverageTier(0.0999), "accumulating");
  // 边界：正好 10% 进入稀疏档，正好 90% 仍是稀疏档，高于 90% 才是完整曲线。
  assert.equal(coverageTier(0.1), "sparse");
  assert.equal(coverageTier(0.5), "sparse");
  assert.equal(coverageTier(0.9), "sparse");
  assert.equal(coverageTier(0.9001), "full");
  assert.equal(coverageTier(1), "full");
  // 非法输入按「没有覆盖」处理，不能因为 NaN 画出大图。
  assert.equal(coverageTier(Number.NaN), "accumulating");
  assert.equal(coverageTier(-1), "accumulating");
});

test("1 / 288：积累档，首末有效时间与最后值都来自唯一有效桶", () => {
  const data = resourceTrendData(coverageMetrics([0]), "cpu");

  assert.equal(data.empty, false);
  assert.equal(data.total, 288);
  assert.equal(data.samples, 1);
  assert.deepEqual(data.coverage, {
    tier: "accumulating",
    covered: 1,
    total: 288,
    ratio: 1 / 288,
    firstTime: START,
    lastTime: START,
  });
  // 最后一个桶是缺口：当前为 null，但历史最后有效值仍能给出数值 + 时间。
  assert.equal(data.lines[0].summary.current, null);
  assert.deepEqual(data.lines[0].last, {
    value: 20,
    index: 0,
    time: START,
  });
});

test("30 / 288：稀疏档，30 个孤立点没有连线；200 / 288：缺口仍断开", () => {
  // 均匀分布的 30 个点，彼此至少隔 9 个桶：每一段都只有一个点。
  const sparse30 = Array.from({ length: 30 }, (_, index) =>
    Math.round((index * 287) / 29),
  );
  const data30 = resourceTrendData(coverageMetrics(sparse30), "cpu");
  assert.equal(data30.coverage.tier, "sparse");
  assert.equal(data30.coverage.covered, 30);
  assert.equal(data30.coverage.total, 288);
  assert.equal(data30.lines[0].geometry.points, 30);
  assert.equal(data30.lines[0].geometry.segments, 0);
  assert.equal(data30.lines[0].geometry.line, null);
  assert.equal(data30.lines[0].geometry.area, null);
  assert.equal(isolatedIndices(data30.lines[0].values).length, 30);
  assert.deepEqual(data30.coverage.firstTime, START);
  assert.deepEqual(data30.coverage.lastTime, START + 287 * STEP);

  // 两段各 100 点、中间 88 个空桶：覆盖 200 / 288，折线是两段而不是一条假线。
  const sparse200 = [
    ...Array.from({ length: 100 }, (_, index) => index),
    ...Array.from({ length: 100 }, (_, index) => 188 + index),
  ];
  const data200 = resourceTrendData(coverageMetrics(sparse200), "cpu");
  assert.equal(data200.coverage.tier, "sparse");
  assert.equal(data200.coverage.covered, 200);
  assert.equal(data200.lines[0].geometry.points, 200);
  assert.equal(data200.lines[0].geometry.segments, 2);
  assert.equal((data200.lines[0].geometry.line?.match(/M/g) ?? []).length, 2);
  assert.equal(isolatedIndices(data200.lines[0].values).length, 0);
  assert.deepEqual(data200.coverage.firstTime, START);
  assert.deepEqual(data200.coverage.lastTime, START + 287 * STEP);
});

test("288 / 288：完整档，连续曲线与面积都只有一段", () => {
  const data = resourceTrendData(
    coverageMetrics(Array.from({ length: 288 }, (_, index) => index)),
    "disk",
  );
  assert.equal(data.coverage.tier, "full");
  assert.equal(data.coverage.covered, 288);
  assert.equal(data.coverage.ratio, 1);
  assert.equal(data.lines[0].geometry.segments, 1);
  assert.equal(data.lines[0].geometry.points, 288);
  assert.notEqual(data.lines[0].geometry.line, null);
  assert.notEqual(data.lines[0].geometry.area, null);
  assert.equal(data.lines[0].summary.current, data.lines[0].last.value);
});

test("首末有效时间跳过缺失 / 非法时间戳，未知保持 null", () => {
  const data = resourceTrendData(
    metrics({
      t: [null, START + STEP, Number.NaN, START + 3 * STEP, "x", null],
      cpu_percent: [10, 20, null, 30, null, null],
    }),
    "cpu",
  );
  // 第 0 个有效桶的时间缺失：首末时间取之后真正可用的时间戳。
  assert.deepEqual(data.coverage.firstTime, START + STEP);
  assert.deepEqual(data.coverage.lastTime, START + 3 * STEP);
  assert.deepEqual(data.lines[0].last, {
    value: 30,
    index: 3,
    time: START + 3 * STEP,
  });

  const noTimes = resourceTrendData(
    metrics({ t: [null, null, null, null, null, null] }),
    "cpu",
  );
  assert.equal(noTimes.coverage.firstTime, null);
  assert.equal(noTimes.coverage.lastTime, null);
  assert.equal(noTimes.lines[0].last.time, null);
});

test("当前 / 最后值：当前桶缺口时 last 回退到更早的有效读数", () => {
  const data = resourceTrendData(
    metrics({ cpu_percent: [10, 20, 30, 40, null, null] }),
    "cpu",
  );
  assert.equal(data.lines[0].summary.current, null);
  assert.deepEqual(data.lines[0].last, {
    value: 40,
    index: 3,
    time: START + 3 * STEP,
  });

  const latest = resourceTrendData(
    metrics({ cpu_percent: [10, 20, 30, 40, 50, 60] }),
    "cpu",
  );
  assert.equal(latest.lines[0].summary.current, 60);
  assert.deepEqual(latest.lines[0].last, {
    value: 60,
    index: 5,
    time: START + 5 * STEP,
  });
});

test("连接 Tab 的覆盖率按两条线的并集算，不是把点数相加", () => {
  const data = resourceTrendData(
    metrics({
      conn_count: [1, null, 1, null, null, null],
      process_count: [null, 2, 2, null, null, null],
    }),
    "conn",
  );
  assert.equal(data.samples, 4);
  assert.equal(data.coverage.covered, 3);
  assert.equal(data.coverage.total, 6);
  assert.equal(data.coverage.ratio, 0.5);
  assert.equal(data.coverage.tier, "sparse");
  assert.deepEqual(data.coverage.firstTime, START);
  assert.deepEqual(data.coverage.lastTime, START + 2 * STEP);
  // 主序列（连接）最后有效值是第 2 桶；进程线自己的最后值单独保留。
  assert.deepEqual(data.lines[0].last, {
    value: 1,
    index: 2,
    time: START + 2 * STEP,
  });
  assert.deepEqual(data.lines[1].last, {
    value: 2,
    index: 2,
    time: START + 2 * STEP,
  });
});

/* ------------------------------------------------------------------ */
/* 多面板：CPU / 内存 / 硬盘 / 网络速率 / 连接与进程                    */
/* ------------------------------------------------------------------ */


const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** 288 个桶的完整面板数据；可按需覆盖任意字段。 */
function panelMetrics(length = 288, overrides = {}) {
  const t = Array.from({ length }, (_, index) => START + index * STEP);
  return {
    step_secs: STEP,
    start: START,
    t,
    cpu_percent: t.map((_, index) => (index % 17 === 0 ? null : 20 + (index % 11))),
    load1: t.map((_, index) => 0.4 + (index % 7) * 0.1),
    rx_bps: t.map((_, index) => 2000 + (index % 5) * 1000),
    tx_bps: t.map((_, index) => 800 + (index % 3) * 400),
    mem_used: t.map((_, index) => 400 * MIB + (index % 4) * 10 * MIB),
    mem_total: t.map(() => 960 * MIB),
    disk_used: t.map((_, index) => 6 * GIB + (index % 3) * 0.1 * GIB),
    disk_total: t.map(() => 39.1 * GIB),
    conn_count: t.map((_, index) => 30 + (index % 6)),
    process_count: t.map((_, index) => 110 + (index % 9)),
    ...overrides,
  };
}

test("多面板：完整数据返回 5 张面板，顺序固定且共享 x 轴", () => {
  const panels = resourcePanels(panelMetrics());
  assert.deepEqual(
    panels.map((panel) => panel.key),
    ["cpu", "memory", "disk", "network", "connProcess"],
  );
  const shared = panels[0];
  for (const panel of panels) {
    assert.equal(panel.total, 288);
    assert.deepEqual(panel.times, shared.times);
    assert.deepEqual(panel.tickIndices, shared.tickIndices);
    assert.equal(panel.tickIndices.length, 4);
    assert.equal(panel.empty, false);
    assert.equal(panel.coverage.tier, "full");
    assert.equal(panel.left.ticks.length, 4);
    if (panel.right !== null) assert.equal(panel.right.ticks.length, 4);
  }
});

test("CPU 与负载：双轴、左轴至少 4%、右轴按负载取整齐上界", () => {
  const [cpu] = resourcePanels(
    panelMetrics(288, {
      cpu_percent: Array.from({ length: 288 }, () => 0.6),
      load1: Array.from({ length: 288 }, () => 0.03),
    }),
  );
  assert.deepEqual(
    cpu.lines.map((line) => [line.key, line.side]),
    [
      ["cpu", "left"],
      ["load", "right"],
    ],
  );
  assert.ok(cpu.left.top >= 4 && cpu.left.top <= 100);
  assert.equal(cpu.left.ticks.length, 4);
  assert.equal(cpu.left.ticks[0].value, 0);
  assert.equal(cpu.left.ticks[3].value, cpu.left.top);
  assert.ok(cpu.right !== null);
  assert.ok(cpu.right.top >= 0.03);
  assert.equal(cpu.right.ticks.length, 4);
  assert.equal(cpu.lines[0].last.value, 0.6);
  assert.equal(cpu.lines[1].last.value, 0.03);
  assert.equal(percentReading(0.6), "0.6");
  assert.equal(loadReading(0.03), "0.03");
});

test("内存 / 硬盘：字节轴 0 到容量，标题取最后有效 total，pair 取最后同时有效桶", () => {
  const panels = resourcePanels(
    panelMetrics(6, {
      mem_used: [400 * MIB, 420 * MIB, null, 419 * MIB, 500 * MIB, null],
      mem_total: [960 * MIB, 960 * MIB, 960 * MIB, 960 * MIB, 960 * MIB, null],
      disk_used: [6.1 * GIB, 6.2 * GIB, null, 6.19 * GIB, null, null],
      disk_total: [39.1 * GIB, 39.1 * GIB, 39.1 * GIB, 39.1 * GIB, 39.1 * GIB, 39.1 * GIB],
    }),
  );
  const memory = panels[1];
  const disk = panels[2];
  assert.equal(memory.left.kind, "bytes");
  assert.equal(memory.left.top, 960 * MIB);
  assert.deepEqual(memory.left.ticks.map((tick) => tick.value), [
    0,
    320 * MIB,
    640 * MIB,
    960 * MIB,
  ]);
  // 当前桶 mem_total 是 null：标题容量回退到最后一个有效 total；
  // pair 也回退到最后一个 used + total 同时有效的桶（第 3 号）。
  assert.equal(memory.titleTotal, 960 * MIB);
  assert.deepEqual(memory.pair, {
    used: 500 * MIB,
    total: 960 * MIB,
    index: 4,
    time: START + 4 * STEP,
  });
  assert.equal(pairReading(419 * MIB, 960 * MIB), "419 MB / 960 MB");
  assert.equal(disk.left.top, 39.1 * GIB);
  assert.equal(disk.pair?.total, 39.1 * GIB);
  assert.equal(pairReading(6.19 * GIB, 39.1 * GIB), "6.19 GB / 39.1 GB");
});

test("网络速率：对数轴、地板 1 KB/s，0 落在地板但头部仍读 0 B/s", () => {
  const panels = resourcePanels(
    panelMetrics(6, {
      rx_bps: [0, RATE_FLOOR / 4, 2_355, 2_355, null, 2_355],
      tx_bps: [0, 512, 3_789, 3_789, 3_789, null],
    }),
  );
  const network = panels[3];
  assert.equal(network.left.log, true);
  assert.equal(network.left.bottom, RATE_FLOOR);
  assert.ok(network.left.top >= 3_789);
  assert.equal(network.left.ticks.length, 4);
  for (let index = 1; index < 4; index += 1) {
    assert.ok(network.left.ticks[index].value > network.left.ticks[index - 1].value);
  }
  // 0 / 低于地板的读数都画在地板（96），不画出面板外。
  assert.equal(resourceY(0, network.left), 96);
  assert.equal(resourceY(1, network.left), 96);
  assert.equal(
    network.lines.find((line) => line.key === "rx").last.value,
    2_355,
  );
  assert.equal(rateReading(0), "0 B/s");
  assert.equal(rateReading(2_355), "2.3 KB/s");
  // null 仍断开，不把缺失桶当 0 连起来。
  const rx = network.lines.find((line) => line.key === "rx");
  assert.equal(rx.geometry.segments, 1);
  assert.deepEqual(isolatedIndices(rx.values), [5]);
});

test("连接与进程：双轴、4 档整数刻度；缺一条时另一条照画", () => {
  const panels = resourcePanels(
    panelMetrics(6, {
      conn_count: [30, 31, 32, null, 34, 34],
      process_count: [110, 111, null, 113, 115, 116],
    }),
  );
  const conn = panels[4];
  assert.equal(conn.left.kind, "count");
  assert.equal(conn.right?.kind, "count");
  assert.equal(conn.left.ticks.length, 4);
  assert.equal(conn.right?.ticks.length, 4);
  for (const tick of [...conn.left.ticks, ...(conn.right?.ticks ?? [])]) {
    assert.equal(Number.isInteger(tick.value), true);
  }
  assert.equal(conn.lines.find((line) => line.key === "conn")?.side, "left");
  assert.equal(conn.lines.find((line) => line.key === "process")?.side, "right");
  assert.equal(countReading(116), "116");

  const processOnly = resourcePanels(
    panelMetrics(6, {
      conn_count: [null, null, null, null, null, null],
      process_count: [1, 2, 3, 4, 5, 6],
    }),
  )[4];
  assert.equal(processOnly.empty, false);
  const processLine = processOnly.lines.find((line) => line.key === "process");
  const connLine = processOnly.lines.find((line) => line.key === "conn");
  assert.notEqual(processLine.geometry.line, null);
  assert.equal(connLine.geometry.line, null);
});

test("连接 / 进程两条数组都缺失时不渲染第五张面板", () => {
  const metrics = panelMetrics(288, {
    conn_count: undefined,
    process_count: undefined,
  });
  const panels = resourcePanels(metrics);
  assert.deepEqual(
    panels.map((panel) => panel.key),
    ["cpu", "memory", "disk", "network"],
  );
});

test("每张面板按自己的序列判断覆盖率：只有 CPU 积累时其它面板照常画", () => {
  const length = 288;
  const t = Array.from({ length }, (_, index) => START + index * STEP);
  const onlyFirst = (value) =>
    t.map((_, index) => (index === 0 ? value : null));
  const metrics = {
    t,
    cpu_percent: onlyFirst(20),
    load1: onlyFirst(0.4),
    rx_bps: t.map(() => 2_000),
    tx_bps: t.map(() => 1_000),
    mem_used: t.map(() => 400 * MIB),
    mem_total: t.map(() => 960 * MIB),
    disk_used: t.map(() => 6 * GIB),
    disk_total: t.map(() => 39 * GIB),
  };
  const panels = resourcePanels(metrics);
  assert.equal(panels[0].coverage.tier, "accumulating");
  assert.equal(panels[1].coverage.tier, "full");
  assert.equal(panels[2].coverage.tier, "full");
  assert.equal(panels[3].coverage.tier, "full");
});

test("数组短于 t 时补 null，各面板 x 轴仍是同一组桶", () => {
  const panels = resourcePanels(
    panelMetrics(6, {
      cpu_percent: [10, 20],
      load1: [0.1],
      mem_used: [],
      mem_total: [],
    }),
  );
  for (const panel of panels) assert.equal(panel.total, 6);
  assert.equal(panels[0].lines[0].values.length, 6);
  assert.deepEqual(panels[0].lines[0].values.slice(2), [null, null, null, null]);
  assert.equal(panels[1].empty, true);
});

test("容量全 0 / 缺失：退回已用最大值，不把 used 夹成 0、标题不写 0 B", () => {
  const panels = resourcePanels(
    panelMetrics(3, {
      mem_used: [400 * MIB, 500 * MIB, 600 * MIB],
      mem_total: [0, 0, 0],
    }),
  );
  const memory = panels[1];
  assert.equal(memory.titleTotal, null);
  assert.equal(memory.left.top, 600 * MIB);
  assert.deepEqual(memory.lines[0].values, [400 * MIB, 500 * MIB, 600 * MIB]);
  assert.equal(memory.pair, null);
});

test("resourceValueReading formats every tooltip series without faking zeros", () => {
  assert.equal(resourceValueReading("cpu", 3.24), "3.2%");
  assert.equal(resourceValueReading("load", 0.384), "0.38");
  assert.equal(resourceValueReading("memory", 419 * MIB), "419 MB");
  assert.equal(resourceValueReading("disk", 6.19 * GIB), "6.19 GB");
  assert.equal(resourceValueReading("rx", 2.3 * 1024), "2.3 KB/s");
  assert.equal(resourceValueReading("tx", 0), "0 B/s");
  assert.equal(resourceValueReading("conn", 34.4), "34");
  assert.equal(resourceValueReading("process", 116.6), "117");
  // null 是缺口：tooltip 写 —，不写 0。
  for (const key of [
    "cpu",
    "load",
    "memory",
    "disk",
    "rx",
    "tx",
    "conn",
    "process",
  ]) {
    assert.equal(resourceValueReading(key, null), "—", key);
  }
  // 0 是有效读数：CPU 0%、内存 0 B 都照常显示。
  assert.equal(resourceValueReading("cpu", 0), "0%");
  assert.equal(resourceValueReading("memory", 0), "0 B");
});
