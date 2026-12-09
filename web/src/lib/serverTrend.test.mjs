import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  alignedSeries,
  buildTrendPanel,
  cpuSeries,
  DEFAULT_METRIC_RANGE,
  formatAxisTick,
  formatRateAxis,
  formatTrendTick,
  isMetricRange,
  lastBytePair,
  METRIC_RANGES,
  metricTimes,
  metricValue,
  percentAxis,
  percentSeries,
  percentValue,
  rateAxis,
  seriesMax,
  seriesStats,
  serverMetricsPath,
  TREND_Y_BOTTOM,
  TREND_Y_TOP,
  trendGeometry,
  trendTimeTicks,
  trendX,
  trendY,
  valueAxis,
} from "./serverTrend.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function read(relative) {
  return readFileSync(path.resolve(HERE, relative), "utf8");
}

/** 5 个桶；故意混入 null / 0，覆盖缺口与真实零值。 */
const T = [0, 300, 600, 900, 1_200];

function metrics(overrides = {}) {
  return {
    start: 0,
    end: 1_500,
    step_secs: 300,
    t: T,
    cpu_percent: [10, null, 30, 0, 50],
    load1: [1, 2, null, 0, 3],
    mem_used: [1, 2, null, 0, 5],
    mem_total: [10, 10, 10, 10, 10],
    disk_used: [3, 3, 3, 3, 3],
    disk_total: [10, 10, 10, 10, 10],
    rx_bps: [100, 0, null, 400, 500],
    tx_bps: [10, 20, 30, 40, 50],
    conn_count: [0, 2, null, 4, 5],
    process_count: [100, 101, 102, 103, 104],
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 请求与参数                                                          */
/* ------------------------------------------------------------------ */

test("metrics 请求路径：range 进 query，id 正确编码", () => {
  assert.equal(
    serverMetricsPath("srv-1", "24h"),
    "/api/v1/servers/srv-1/metrics?range=24h",
  );
  assert.equal(
    serverMetricsPath("a/b c", "7d"),
    "/api/v1/servers/a%2Fb%20c/metrics?range=7d",
  );
  assert.deepEqual([...METRIC_RANGES], ["1h", "24h", "7d", "30d", "90d"]);
  assert.equal(DEFAULT_METRIC_RANGE, "24h");
  for (const range of METRIC_RANGES) assert.ok(isMetricRange(range));
  assert.equal(isMetricRange("2h"), false);
  assert.equal(isMetricRange(null), false);
});

/* ------------------------------------------------------------------ */
/* 数组映射 / null 语义                                                */
/* ------------------------------------------------------------------ */

test("时间轴与序列按下标对齐：缺项补 null，不压缩时间", () => {
  const times = metricTimes([10, "x", 30, null, 50]);
  assert.deepEqual(times, [10, null, 30, null, 50]);

  assert.deepEqual(alignedSeries(times, [0, 1]), [0, 1, null, null, null]);
  assert.deepEqual(alignedSeries(times, undefined), [
    null,
    null,
    null,
    null,
    null,
  ]);
  assert.deepEqual(alignedSeries(times, ["9", -1, Number.NaN, Infinity, 0]), [
    null,
    null,
    null,
    null,
    0,
  ]);
  assert.deepEqual(metricTimes(undefined), []);
});

test("0 是有效读数，负数 / NaN / Infinity 是缺口", () => {
  assert.equal(metricValue(0), 0);
  assert.equal(metricValue(12.5), 12.5);
  assert.equal(metricValue(-1), null);
  assert.equal(metricValue(Number.NaN), null);
  assert.equal(metricValue(Number.POSITIVE_INFINITY), null);
  assert.equal(percentValue(0), 0);
  assert.equal(percentValue(140), 100);
  assert.equal(percentValue(-3), 0);
  assert.deepEqual(cpuSeries([0, 1, 2], [5, null, -2]), [5, null, 0]);
});

test("内存 / 硬盘百分比逐桶计算，总量为 0 或缺失时该点断开", () => {
  const times = metricTimes([0, 1, 2, 3]);
  assert.deepEqual(percentSeries(times, [0, 5, 10, 1], [10, 10, 0, null]), [
    0,
    50,
    null,
    null,
  ]);
  assert.deepEqual(lastBytePair(times, [0, 5, 10, 1], [10, 10, 0, null]), {
    used: 5,
    total: 10,
  });
  assert.equal(lastBytePair(times, [1], [null]), null);
});

test("摘要：当前严格取最后一个桶，最后是缺口时显示 —", () => {
  const stats = seriesStats([10, null, 30, 0]);
  assert.equal(stats.current, 0);
  assert.equal(stats.peak, 30);
  assert.equal(stats.samples, 3);
  assert.equal(stats.mean, 40 / 3);

  // 公开端与管理端同一口径：不拿更早的有效读数冒充「当前」。
  assert.equal(seriesStats([10, 20, null]).current, null);
  assert.equal(seriesStats([10, 20, null]).peak, 20);
  assert.equal(seriesStats([]).current, null);

  assert.deepEqual(seriesStats([null, null]), {
    current: null,
    mean: null,
    peak: null,
    samples: 0,
  });
  assert.deepEqual(seriesStats([0, 0]), {
    current: 0,
    mean: 0,
    peak: 0,
    samples: 2,
  });
  assert.equal(seriesMax([null, 0, 7, 3]), 7);
  assert.equal(seriesMax([null]), null);
});

/* ------------------------------------------------------------------ */
/* 坐标轴                                                              */
/* ------------------------------------------------------------------ */

test("百分比轴固定 0–100，3 档", () => {
  assert.deepEqual(percentAxis(), {
    top: 100,
    ticks: [0, 50, 100],
    unit: "percent",
  });
});

test("速率 / 负载 / 计数轴：3–4 档、0 起、覆盖数据上界", () => {
  for (const value of [0.42, 1, 5, 105, 9_000, 1.5 * 1024 ** 3]) {
    const axis = valueAxis("rate", value);
    assert.equal(axis.ticks[0], 0);
    assert.ok(axis.ticks.length >= 3 && axis.ticks.length <= 4, `${value}`);
    assert.ok(axis.top >= value, `${axis.top} < ${value}`);
    assert.equal(axis.ticks[axis.ticks.length - 1], axis.top);
  }

  const countAxis = valueAxis("count", 5);
  assert.equal(countAxis.unit, "count");
  assert.ok(countAxis.ticks.length >= 3);
  assert.ok(countAxis.ticks.length <= 4);
  for (const tick of countAxis.ticks) {
    assert.equal(Number.isInteger(tick), true, `${tick} 不是整数`);
  }

  // 全是 0 时也要有一个可读的上界，不能是 0..0。
  assert.deepEqual(valueAxis("count", 0), {
    top: 2,
    ticks: [0, 1, 2],
    unit: "count",
  });
  assert.deepEqual(valueAxis("rate", null).ticks, [0, 1, 2]);
});

test("速率轴按 1024 取整，不出现 488.3K / 976.6K 这种刻度", () => {
  const axis = rateAxis(800_000);
  assert.deepEqual(
    axis.ticks.map((tick) => formatAxisTick(tick, axis.unit)),
    ["0", "512K", "1M"],
  );
  assert.ok(axis.top >= 800_000);
  assert.ok(axis.ticks.length >= 3 && axis.ticks.length <= 4);

  const mega = rateAxis(1.5 * 1024 ** 2);
  assert.deepEqual(
    mega.ticks.map((tick) => formatAxisTick(tick, mega.unit)),
    ["0", "1M", "2M"],
  );
});

test("刻度文案：0 正常显示，百分比带 %，速率压缩到 K/M/G", () => {
  assert.equal(formatAxisTick(0, "percent"), "0%");
  assert.equal(formatAxisTick(50, "percent"), "50%");
  assert.equal(formatAxisTick(0, "count"), "0");
  assert.equal(formatAxisTick(0, "load"), "0");
  assert.equal(formatAxisTick(0.25, "load"), "0.25");
  assert.equal(formatAxisTick(0, "rate"), "0");
  assert.equal(formatRateAxis(1.5 * 1024 ** 2), "1.5M");
  assert.equal(formatRateAxis(512 * 1024), "512K");
  assert.equal(formatRateAxis(0), "0");
});

/* ------------------------------------------------------------------ */
/* 折线几何                                                            */
/* ------------------------------------------------------------------ */

test("缺口处抬笔：两段独立 M，不在缺口位置插值", () => {
  const geometry = trendGeometry([10, 20, null, 30, 40], percentAxis());
  assert.equal(geometry.segments, 2);
  assert.equal((geometry.line.match(/M/g) ?? []).length, 2);
  assert.equal(geometry.isolated.length, 0);
  // x 仍按完整下标：第二段从下标 3 的 75% 起笔，缺口处的 50 没有点。
  assert.match(geometry.line, /M0\.00/);
  assert.match(geometry.line, /M75\.00/);
  assert.doesNotMatch(geometry.line, /M50\.00/);

  // 缺口两侧都只剩单点时画不成线，各自退化成圆点，也不跨缺口连。
  const isolated = trendGeometry([10, null, 30], percentAxis());
  assert.equal(isolated.line, null);
  assert.deepEqual(
    isolated.isolated.map((point) => point.x),
    [0, 100],
  );
});

test("孤立有效点画圆点，0 贴底、100 顶格", () => {
  const isolated = trendGeometry([null, 7, null], percentAxis());
  assert.equal(isolated.line, null);
  assert.equal(isolated.isolated.length, 1);
  assert.equal(isolated.isolated[0].x, 50);

  const flatZero = trendGeometry([0, 0], percentAxis());
  assert.equal(flatZero.line !== null, true);
  assert.equal(trendY(0, percentAxis()), TREND_Y_BOTTOM);
  assert.equal(trendY(100, percentAxis()), TREND_Y_TOP);
  assert.match(flatZero.line, /96\.00/);
  assert.equal(trendX(0, 3), 0);
  assert.equal(trendX(2, 3), 100);
  assert.equal(trendX(0, 1), 50);
});

test("面积只覆盖连续数据段，不跨缺口填充", () => {
  const geometry = trendGeometry([10, 20, null, 30, 40], percentAxis());
  assert.equal(geometry.segments, 2);
  assert.equal((geometry.area.match(/M/g) ?? []).length, 2);
  assert.equal((geometry.area.match(/Z/g) ?? []).length, 2);
});

/* ------------------------------------------------------------------ */
/* 时间轴                                                              */
/* ------------------------------------------------------------------ */

test("时间刻度等距取 5 个下标，1h/24h 用钟点、7d 以上用月日", () => {
  const base = Date.UTC(2026, 11, 9, 3, 0, 0) / 1_000; // UTC+8 11:00
  const times = Array.from({ length: 5 }, (_, index) => base + index * 900);
  const ticks = trendTimeTicks(times, "1h");
  assert.deepEqual(
    ticks.map((tick) => tick.index),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(
    ticks.map((tick) => tick.label),
    ["11:00", "11:15", "11:30", "11:45", "12:00"],
  );
  assert.equal(formatTrendTick(base, "24h"), "11:00");
  assert.equal(formatTrendTick(base, "7d"), "12/09");
  assert.equal(formatTrendTick(base, "90d"), "12/09");
  assert.equal(formatTrendTick(null, "7d"), "—");
  assert.deepEqual(trendTimeTicks([], "7d"), []);
  assert.deepEqual(
    trendTimeTicks([base], "24h").map((tick) => tick.label),
    ["11:00"],
  );
});

/* ------------------------------------------------------------------ */
/* Tab 投影                                                            */
/* ------------------------------------------------------------------ */

test("CPU tab：CPU% 主线 + 1 分钟负载第二行小图，摘要 当前/均值/峰值", () => {
  const panel = buildTrendPanel(metrics(), "cpu");
  assert.equal(panel.tab, "cpu");
  assert.equal(panel.charts.length, 2);
  assert.deepEqual(panel.charts[0].lines[0].values, [10, null, 30, 0, 50]);
  assert.deepEqual(panel.charts[1].lines[0].values, [1, 2, null, 0, 3]);
  assert.equal(panel.charts[0].axis.unit, "percent");
  assert.equal(panel.charts[1].axis.unit, "load");
  assert.equal(panel.charts[0].showTimeAxis, false);
  assert.equal(panel.charts[1].showTimeAxis, true);
  assert.deepEqual(
    panel.stats.map((stat) => [stat.key, stat.value]),
    [
      ["current", 50],
      ["mean", 22.5],
      ["peak", 50],
    ],
  );
  assert.equal(panel.foot, null);
  assert.equal(panel.empty, false);
});

test("内存 tab：逐桶 used/total，摘要带当前 used/total", () => {
  const panel = buildTrendPanel(metrics(), "memory");
  assert.equal(panel.charts.length, 1);
  assert.deepEqual(panel.charts[0].lines[0].values, [10, 20, null, 0, 50]);
  assert.equal(panel.charts[0].lines[0].key, "memory");
  assert.deepEqual(panel.foot, { used: 5, total: 10 });
  assert.deepEqual(
    panel.stats.map((stat) => [stat.key, stat.value]),
    [
      ["current", 50],
      ["mean", 20],
      ["peak", 50],
    ],
  );
});

test("网络 tab：↓/↑ 两条线共用速率轴，摘要当前/峰值", () => {
  const panel = buildTrendPanel(metrics(), "network");
  const lines = panel.charts[0].lines;
  assert.deepEqual(lines.map((line) => line.key), ["rx", "tx"]);
  assert.deepEqual(lines[0].values, [100, 0, null, 400, 500]);
  assert.deepEqual(lines[1].values, [10, 20, 30, 40, 50]);
  assert.equal(panel.charts[0].axis.unit, "rate");
  assert.ok(panel.charts[0].axis.top >= 500);
  assert.deepEqual(
    panel.stats.map((stat) => [stat.key, stat.value]),
    [
      ["currentRx", 500],
      ["currentTx", 50],
      ["peakRx", 500],
      ["peakTx", 50],
    ],
  );
});

test("硬盘 tab：已用% 折线 + used/total", () => {
  const panel = buildTrendPanel(metrics(), "disk");
  assert.deepEqual(panel.charts[0].lines[0].values, [30, 30, 30, 30, 30]);
  assert.deepEqual(panel.stats.map((stat) => stat.value), [30, 30, 30]);
  assert.deepEqual(panel.foot, { used: 3, total: 10 });
});

test("连接 tab：连接数 + 进程数两条线，图例可区分", () => {
  const panel = buildTrendPanel(metrics(), "connections");
  const lines = panel.charts[0].lines;
  assert.deepEqual(lines.map((line) => line.key), [
    "connections",
    "process",
  ]);
  assert.equal(lines[0].tone, "primary");
  assert.equal(lines[1].tone, "muted");
  assert.equal(lines[1].dashed, true);
  assert.equal(panel.charts[0].axis.unit, "count");
  assert.deepEqual(
    panel.stats.map((stat) => [stat.key, stat.value]),
    [
      ["currentConn", 5],
      ["currentProcess", 104],
      ["peakConn", 5],
      ["peakProcess", 104],
    ],
  );
});

test("主序列全 null、次序列有数据时仍画次序列，不整 tab 空态", () => {
  const network = buildTrendPanel(
    metrics({
      rx_bps: [null, null, null, null, null],
      tx_bps: [10, 20, 30, 40, 50],
    }),
    "network",
  );
  assert.equal(network.empty, false);
  assert.equal(network.charts[0].lines[0].values.every((value) => value === null), true);
  assert.equal(network.charts[0].lines[1].values.at(-1), 50);
  assert.equal(network.charts[0].lines[1].values.filter((value) => value !== null).length, 5);
  assert.deepEqual(network.stats.map((stat) => stat.value), [null, 50, null, 50]);

  const connections = buildTrendPanel(
    metrics({
      conn_count: [null, null, null, null, null],
      process_count: [10, 20, 30, 40, 50],
    }),
    "connections",
  );
  assert.equal(connections.empty, false);
  assert.equal(
    connections.charts[0].lines[0].values.every((value) => value === null),
    true,
  );
  assert.equal(connections.charts[0].lines[1].values.at(-1), 50);
  assert.deepEqual(
    connections.stats.map((stat) => stat.value),
    [null, 50, null, 50],
  );

  const cpu = buildTrendPanel(
    metrics({
      cpu_percent: [null, null, null, null, null],
      load1: [1, 2, 3, 4, 5],
    }),
    "cpu",
  );
  assert.equal(cpu.empty, false);
  assert.equal(cpu.charts[0].lines[0].values.every((value) => value === null), true);
  assert.equal(cpu.charts[1].lines[0].values.at(-1), 5);
  assert.deepEqual(cpu.stats.map((stat) => stat.value), [null, null, null]);
});

test("空数据空态；全 0 不是空数据", () => {
  const empty = buildTrendPanel(
    metrics({
      cpu_percent: [null, null, null, null, null],
      load1: [null, null, null, null, null],
      mem_used: [null, null, null, null, null],
      mem_total: [null, null, null, null, null],
      rx_bps: [null, null, null, null, null],
      tx_bps: [null, null, null, null, null],
      conn_count: [null, null, null, null, null],
      process_count: [null, null, null, null, null],
    }),
    "network",
  );
  assert.equal(empty.empty, true);
  assert.deepEqual(empty.samples, { valid: 0, total: 5 });
  assert.equal(empty.stats.every((stat) => stat.value === null), true);

  const zero = buildTrendPanel(
    metrics({
      cpu_percent: [0, 0, 0, 0, 0],
      load1: [0, 0, 0, 0, 0],
    }),
    "cpu",
  );
  assert.equal(zero.empty, false);
  assert.deepEqual(zero.samples, { valid: 5, total: 5 });
  assert.deepEqual(
    zero.stats.map((stat) => stat.value),
    [0, 0, 0],
  );

  // 全 0 网络也要画一条贴底实线，摘要显示 0 B/s，而不是空态。
  const zeroNetwork = buildTrendPanel(
    metrics({
      rx_bps: [0, 0, 0, 0, 0],
      tx_bps: [0, 0, 0, 0, 0],
    }),
    "network",
  );
  assert.equal(zeroNetwork.empty, false);
  assert.deepEqual(zeroNetwork.charts[0].axis.ticks, [0, 1, 2]);
  assert.equal(zeroNetwork.stats[0].value, 0);
  assert.equal(zeroNetwork.stats[1].value, 0);
});

/* ------------------------------------------------------------------ */
/* 请求次数：tab 不进 key，range 进 key                                 */
/* ------------------------------------------------------------------ */

test("query key 只含 server + range；切 tab 不会换查询", () => {
  const queries = read("queries.ts");
  assert.match(
    queries,
    /serverMetrics: \(serverId: string, range: MetricRange\) =>\s*\["server-metrics", serverId, range\] as const/,
  );

  const start = queries.indexOf("export function useServerMetrics(");
  assert.ok(start >= 0, "useServerMetrics 缺失");
  const next = queries.indexOf("export function ", start + 10);
  const hook = queries.slice(start, next < 0 ? undefined : next);
  assert.match(hook, /queryKey: queryKeys\.serverMetrics\(serverId, range\)/);
  assert.doesNotMatch(hook, /\btab\b/i);

  const sheet = read("../components/servers/ServerTrendSheet.tsx");
  assert.equal((sheet.match(/useServerMetrics\(/g) ?? []).length, 1);
  assert.match(sheet, /useServerMetrics\(server\.id, range, open\)/);
  // 查询在 Tabs 之外创建：tab 状态变化只重渲染，不重新挂载查询。
  assert.ok(
    sheet.indexOf("useServerMetrics(") < sheet.indexOf("<Tabs"),
    "查询必须在 Tabs 之前创建",
  );
  assert.match(sheet, /onClick=\{\(\) => setRange\(option\)\}/);
});

test("服务器行操作菜单挂了「趋势」，页面渲染趋势抽屉", () => {
  const servers = read("../pages/Servers.tsx");
  assert.match(servers, /data-slot="server-trend-open"/);
  assert.match(servers, /setTrendServerId\(server\.id\)/);
  assert.match(servers, /<ServerTrendSheet/);
  assert.match(servers, /t\("servers\.trend\.action"\)/);
});

test("中英词典都有趋势文案与五个 range 标签", () => {
  assert.equal(typeof zh.servers.trend.action, "string");
  assert.equal(typeof en.servers.trend.action, "string");
  for (const range of METRIC_RANGES) {
    assert.ok(zh.servers.trend.rangeLabel[range]);
    assert.ok(en.servers.trend.rangeLabel[range]);
  }
  assert.equal(Object.keys(zh.servers.trend.tabs).length, 5);
  assert.equal(Object.keys(en.servers.trend.tabs).length, 5);
  for (const key of Object.keys(zh.servers.trend.stats)) {
    assert.ok(en.servers.trend.stats[key], `en 缺 stats.${key}`);
  }
});

/* ------------------------------------------------------------------ */
/* 抽屉焦点与加载骨架                                                  */
/* ------------------------------------------------------------------ */

test("趋势抽屉：打开聚焦容器，关闭显式归还触发按钮，保留关闭动画", () => {
  const sheet = read("../components/servers/ServerTrendSheet.tsx");
  const servers = read("../pages/Servers.tsx");

  assert.match(sheet, /onOpenAutoFocus/);
  assert.match(sheet, /event\.preventDefault\(\)/);
  assert.match(sheet, /drawerRef\.current\?\.focus\(/);
  assert.match(sheet, /tabIndex=\{-1\}/);
  assert.match(sheet, /onCloseAutoFocus/);
  assert.match(sheet, /returnFocus/);
  assert.match(sheet, /pickConnectedFocusTarget/);
  assert.doesNotMatch(sheet, /autoFocus/);
  // 关闭时不能由页面立即卸载：open 状态单独控制，focus 归还发生在关闭动画之后。
  assert.match(servers, /const \[trendOpen, setTrendOpen\]/);
  assert.match(servers, /<ServerTrendSheet[\s\S]{0,140}open=\{trendOpen\}/);
  assert.match(servers, /data-slot="server-trend-trigger"/);
  assert.match(servers, /setTrendOpen\(true\)/);
  assert.doesNotMatch(servers, /if \(!open\) setTrendServerId\(null\)/);
});

test("加载骨架按当前 tab 铺统计与图表，CPU tab 含负载小图", () => {
  const sheet = read("../components/servers/ServerTrendSheet.tsx");
  assert.match(sheet, /<TrendLoading tab=\{tab\} \/>/);
  assert.match(sheet, /function TrendLoading\(\{ tab \}/);
  assert.match(sheet, /stats\.length === 4 \? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"/);
  assert.match(sheet, /tab === "cpu"/);
  assert.match(sheet, /h-\[72px\] sm:h-\[84px\]/);
  assert.match(sheet, /h-\[180px\] w-full sm:h-\[220px\]/);
  // 时间轴也占位：网络 / 内存 / 硬盘主图、CPU 负载小图都有 x 轴。
  assert.match(sheet, /data-slot="server-trend-loading-axis"/);
});
