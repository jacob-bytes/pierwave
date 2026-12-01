import assert from "node:assert/strict";
import test from "node:test";
import {
  USAGE_TABLE_DAYS,
  USAGE_TOP_LIMIT,
  USAGE_X_TICKS,
  buildUsageCsv,
  formatUsagePercent,
  forwardSharePercent,
  forwardUsageTotal,
  hasForwardUsage,
  hasUsageSamples,
  isUsageEmpty,
  lastUsageDays,
  sortForwardUsageRows,
  topForwardUsage,
  usageAxis,
  usageBarLayout,
  usageCsvFilename,
  usageDateLabel,
  usageDateTicks,
  usageDayTotal,
  usageSummary,
  usageTickLabel,
} from "./meUsage.ts";

const GB = 1024 ** 3;

function day(date, downlink, uplink = 0) {
  return { date, downlink, uplink };
}

function forward(overrides = {}) {
  return {
    forward_id: "fwd-a",
    name: "香港入口",
    bytes: 1 * GB,
    weighted: 1.2 * GB,
    ...overrides,
  };
}

test("usageDayTotal sums downlink + uplink and ignores invalid values", () => {
  assert.equal(usageDayTotal(day("2026-11-01", 3, 2)), 5);
  assert.equal(usageDayTotal({ date: "x", downlink: Number.NaN, uplink: 4 }), 4);
  assert.equal(
    usageDayTotal({ date: "x", downlink: -1, uplink: Number.POSITIVE_INFINITY }),
    0,
  );
  assert.equal(usageDayTotal(null), 0);
});

test("usageSummary returns total, average and the latest peak", () => {
  const days = [
    day("2026-11-01", 1 * GB, 1 * GB),
    day("2026-11-02", 3 * GB, 1 * GB),
    day("2026-11-03", 2 * GB, 2 * GB),
    day("2026-11-04", 0, 0),
  ];
  const summary = usageSummary(days);
  assert.equal(summary.total, 10 * GB);
  assert.equal(summary.average, 2.5 * GB);
  assert.equal(summary.days, 4);
  assert.deepEqual(summary.peak, { date: "2026-11-03", bytes: 4 * GB });
});

test("usageSummary keeps the later day when the peak ties", () => {
  const summary = usageSummary([
    day("2026-11-01", 5 * GB),
    day("2026-11-02", 5 * GB),
  ]);
  assert.equal(summary.peak.date, "2026-11-02");
});

test("usageSummary handles empty and all-zero windows without NaN", () => {
  const empty = usageSummary([]);
  assert.deepEqual(empty, { total: 0, average: 0, peak: null, days: 0 });
  const zeros = usageSummary([
    day("2026-11-01", 0, 0),
    day("2026-11-02", 0, 0),
  ]);
  assert.equal(zeros.total, 0);
  assert.equal(zeros.average, 0);
  assert.equal(zeros.peak, null);
  assert.equal(zeros.days, 2);
});

test("usageAxis always returns 3 ticks and a max at or above the data", () => {
  const axis = usageAxis(2.5 * GB);
  assert.equal(axis.ticks.length, 3);
  assert.equal(axis.ticks[0], 0);
  assert.equal(axis.ticks[1], axis.max / 2);
  assert.ok(axis.max >= 2.5 * GB);
  assert.equal(usageAxis(0).ticks.length, 0);
  assert.equal(usageAxis(Number.NaN).max, 0);
  assert.equal(usageTickLabel(0, axis.max), "0");
  assert.match(usageTickLabel(axis.max, axis.max), /GB$/);
  // 9.8 GB 的峰值应该得到 0 / 5 / 10 GB 的二进制刻度，
  // 而不是直接对字节取十进制步长的 9.3 / 18.6 GB。
  const peakAxis = usageAxis(9.8 * GB);
  assert.equal(peakAxis.max, 10 * GB);
  assert.deepEqual(peakAxis.ticks, [0, 5 * GB, 10 * GB]);
  assert.equal(usageTickLabel(peakAxis.max, peakAxis.max), "10 GB");
});

test("usageDateTicks spreads about six unique ticks and keeps the ends", () => {
  const days = Array.from({ length: 30 }, (_, index) =>
    day(`2026-11-${String(index + 1).padStart(2, "0")}`, index),
  );
  const ticks = usageDateTicks(days);
  assert.equal(ticks.length, USAGE_X_TICKS);
  assert.deepEqual(
    ticks.map((tick) => tick.index),
    [0, 6, 12, 17, 23, 29],
  );
  assert.equal(ticks[0].label, "11/1");
  assert.equal(ticks.at(-1).label, "11/30");
  // 只有 3 天时不重复、不越界。
  assert.deepEqual(
    usageDateTicks(days.slice(0, 3)).map((tick) => tick.index),
    [0, 1, 2],
  );
  assert.deepEqual(usageDateTicks([]), []);
});

test("usageDateLabel formats ISO dates and leaves odd values untouched", () => {
  assert.equal(usageDateLabel("2026-11-04"), "11/4");
  assert.equal(usageDateLabel("2026-11-04T00:00:00Z"), "2026-11-04T00:00:00Z");
  assert.equal(usageDateLabel(null), "");
});

test("usageBarLayout produces one bar per day with stacked heights", () => {
  const days = [day("2026-11-01", 2, 1), day("2026-11-02", 0, 3)];
  const bars = usageBarLayout(days, 4, { width: 300, height: 100 });
  assert.equal(bars.length, 2);
  assert.equal(bars[0].downHeight, 50);
  assert.equal(bars[0].upHeight, 25);
  assert.equal(bars[0].top, 25);
  assert.equal(bars[1].downHeight, 0);
  assert.equal(bars[1].upHeight, 75);
  // 两根柱子不重叠。
  assert.ok(bars[0].x + bars[0].width <= bars[1].x);
  // 空输入 / 零轴不产生 NaN。
  assert.deepEqual(usageBarLayout([], 4, { width: 300, height: 100 }), []);
  const zeroAxis = usageBarLayout(days, 0, { width: 300, height: 100 });
  assert.equal(zeroAxis[0].downHeight, 0);
  assert.equal(zeroAxis[0].top, 100);
});

test("sortForwardUsageRows orders by bytes then weighted then name", () => {
  const rows = [
    forward({ forward_id: "small", name: "B", bytes: 1 * GB }),
    forward({ forward_id: "big", name: "A", bytes: 5 * GB }),
    forward({ forward_id: "tie-b", name: "Z", bytes: 3 * GB, weighted: 4 * GB }),
    forward({ forward_id: "tie-a", name: "Y", bytes: 3 * GB, weighted: 4 * GB }),
  ];
  assert.deepEqual(
    sortForwardUsageRows(rows).map((row) => row.forward_id),
    ["big", "tie-a", "tie-b", "small"],
  );
  // 不改输入。
  assert.equal(rows[0].forward_id, "small");
});

test("topForwardUsage caps at 5 and shares use the full forward total", () => {
  const rows = Array.from({ length: 7 }, (_, index) =>
    forward({
      forward_id: `f-${index}`,
      name: `转发 ${index}`,
      bytes: (index + 1) * GB,
    }),
  );
  const top = topForwardUsage(rows);
  assert.equal(top.length, USAGE_TOP_LIMIT);
  assert.deepEqual(
    top.map((entry) => entry.row.forward_id),
    ["f-6", "f-5", "f-4", "f-3", "f-2"],
  );
  // 分母是全部 7 条（28 GB），不是 Top 5 的 25 GB。
  assert.equal(forwardUsageTotal(rows), 28 * GB);
  assert.equal(Math.round(top[0].percent * 10) / 10, 25);
  assert.equal(topForwardUsage([]).length, 0);
});

test("forwardSharePercent and formatUsagePercent handle zero and small shares", () => {
  assert.equal(forwardSharePercent(0, 0), 0);
  assert.equal(forwardSharePercent(1, 4), 25);
  assert.equal(formatUsagePercent(33.333), "33%");
  assert.equal(formatUsagePercent(3.333), "3.3%");
  assert.equal(formatUsagePercent(0), "0%");
  assert.equal(formatUsagePercent(Number.NaN), "0%");
});

test("hasUsageSamples / hasForwardUsage / isUsageEmpty treat zeros as empty", () => {
  assert.equal(hasUsageSamples([day("2026-11-01", 0, 0)]), false);
  assert.equal(hasUsageSamples([day("2026-11-01", 0, 1)]), true);
  assert.equal(hasForwardUsage([forward({ bytes: 0, weighted: 0 })]), false);
  assert.equal(hasForwardUsage([forward({ bytes: 0, weighted: 1 })]), true);
  assert.equal(isUsageEmpty([day("2026-11-01", 0, 0)], []), true);
  assert.equal(isUsageEmpty([], [forward({ bytes: 0, weighted: 0 })]), true);
  assert.equal(isUsageEmpty([], [forward()]), false);
});

test("lastUsageDays keeps the most recent 7 days", () => {
  const days = Array.from({ length: 30 }, (_, index) =>
    day(`2026-11-${String(index + 1).padStart(2, "0")}`, index),
  );
  const recent = lastUsageDays(days);
  assert.equal(recent.length, USAGE_TABLE_DAYS);
  assert.equal(recent[0].date, "2026-11-24");
  assert.equal(recent.at(-1).date, "2026-11-30");
  assert.deepEqual(lastUsageDays(null), []);
  assert.deepEqual(lastUsageDays(days, 0), []);
});

test("buildUsageCsv writes daily and by-forward sections with escaping", () => {
  const days = [
    day("2026-11-01", 3 * GB, 1 * GB),
    day("2026-11-02", 0, 2 * GB),
  ];
  const byForward = [
    forward({
      forward_id: "f-1",
      name: '香港 "入口", A',
      bytes: 3 * GB,
    }),
    forward({
      forward_id: "f-2",
      name: "日本入口",
      bytes: 1 * GB,
    }),
  ];
  const csv = buildUsageCsv({
    days,
    byForward,
    labels: {
      dailySection: "每日用量",
      forwardSection: "按转发",
      date: "日期",
      downlink: "下行 (B)",
      uplink: "上行 (B)",
      total: "合计 (B)",
      forward: "转发",
      usage: "用量 (B)",
      share: "占比",
    },
  });
  const lines = csv.split("\r\n");
  assert.equal(lines[0], "每日用量");
  assert.equal(lines[1], "日期,下行 (B),上行 (B),合计 (B)");
  assert.equal(lines[2], `2026-11-01,${3 * GB},${1 * GB},${4 * GB}`);
  assert.equal(lines[3], `2026-11-02,0,${2 * GB},${2 * GB}`);
  assert.equal(lines[4], "");
  assert.equal(lines[5], "按转发");
  assert.equal(lines[6], "转发,用量 (B),占比");
  // 按 bytes 降序：3GB → 1GB；含逗号/引号的名称被转义。
  assert.equal(lines[7], `"香港 ""入口"", A",${3 * GB},75%`);
  assert.equal(lines[8], `日本入口,${1 * GB},25%`);
  assert.equal(lines.at(-1), "");
  // 行尾统一 CRLF。
  assert.ok(csv.includes("\r\n"));
  assert.ok(!/[^\r]\n/.test(csv));
});

test("buildUsageCsv falls back to the id when the name is missing", () => {
  const csv = buildUsageCsv({
    days: [],
    byForward: [forward({ forward_id: "fwd-9", name: "  " })],
    labels: {
      dailySection: "Daily",
      forwardSection: "Forward",
      date: "Date",
      downlink: "Down",
      uplink: "Up",
      total: "Total",
      forward: "Forward",
      usage: "Usage",
      share: "Share",
    },
  });
  assert.match(csv, /fwd-9,1073741824,100%/);
});

test("usageCsvFilename uses the UTC+8 calendar day", () => {
  assert.equal(
    usageCsvFilename(new Date("2026-11-30T15:59:00Z")),
    "pierwave-usage-2026-11-30.csv",
  );
  // 16:00Z = 次日 00:00（UTC+8）。
  assert.equal(
    usageCsvFilename(new Date("2026-11-30T16:00:00Z")),
    "pierwave-usage-2026-12-01.csv",
  );
});
