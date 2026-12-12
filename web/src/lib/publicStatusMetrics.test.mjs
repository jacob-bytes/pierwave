import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./apiError.ts";
import {
  DEFAULT_PUBLIC_METRIC_RANGE,
  formatMetricAxisTick,
  isDateAxisRange,
  isLegacyPublicMetricsError,
  isPublicMetricRange,
  nearestMetricIndex,
  PUBLIC_METRIC_RANGE_POINTS,
  PUBLIC_METRIC_RANGES,
  publicStatusMetricsPath,
  isMetricRangeCacheFresh,
  metricAxisRightEdge,
  PUBLIC_METRIC_NOW_TOLERANCE_SECS,
  PUBLIC_METRIC_RANGE_CACHE_TTL_MS,
} from "./publicStatusMetrics.ts";

test("public metric ranges keep the backend order and 24h default", () => {
  assert.deepEqual([...PUBLIC_METRIC_RANGES], ["1h", "6h", "24h", "7d", "30d"]);
  assert.equal(DEFAULT_PUBLIC_METRIC_RANGE, "24h");
  assert.equal(isPublicMetricRange("6h"), true);
  assert.equal(isPublicMetricRange("90d"), false);
  assert.equal(isPublicMetricRange(null), false);
});

test("public metric ranges map to the contract point counts", () => {
  // 这些数字是验收断言：1h×60s、6h/24h×5min、7d×1h、30d×6h。
  assert.deepEqual(PUBLIC_METRIC_RANGE_POINTS, {
    "1h": 60,
    "6h": 72,
    "24h": 288,
    "7d": 168,
    "30d": 120,
  });
});

test("publicStatusMetricsPath encodes the server id and range", () => {
  assert.equal(
    publicStatusMetricsPath("srv-1", "24h"),
    "/api/v1/public/status/srv-1/metrics?range=24h",
  );
  assert.equal(
    publicStatusMetricsPath("srv /?&", "7d"),
    "/api/v1/public/status/srv%20%2F%3F%26/metrics?range=7d",
  );
});

test("only 404 means the endpoint is missing", () => {
  assert.equal(isLegacyPublicMetricsError(new ApiError("not found", 404)), true);
  // 500 / 网络错误是可重试的失败，不能悄悄退化成「只有 24 小时」。
  assert.equal(isLegacyPublicMetricsError(new ApiError("boom", 500)), false);
  assert.equal(isLegacyPublicMetricsError(new Error("offline")), false);
  assert.equal(isLegacyPublicMetricsError(undefined), false);
});

test("axis ticks use clock within a day and month/day past a day", () => {
  // 2026-12-12 05:00 UTC = 2026-12-12 13:00 UTC+8
  const ts = Date.UTC(2026, 11, 12, 5, 0, 0) / 1_000;
  assert.equal(formatMetricAxisTick(ts, "1h"), "13:00");
  assert.equal(formatMetricAxisTick(ts, "6h"), "13:00");
  assert.equal(formatMetricAxisTick(ts, "24h"), "13:00");
  assert.equal(formatMetricAxisTick(ts, "7d"), "12/12");
  assert.equal(formatMetricAxisTick(ts, "30d"), "12/12");
  assert.equal(formatMetricAxisTick(null, "24h"), "—");
  assert.equal(formatMetricAxisTick(Number.NaN, "7d"), "—");
  assert.equal(isDateAxisRange("7d"), true);
  assert.equal(isDateAxisRange("30d"), true);
  assert.equal(isDateAxisRange("24h"), false);
});

test("nearestMetricIndex snaps to the closest bucket and clamps to edges", () => {
  assert.equal(nearestMetricIndex(100, 100, 1_000, 288), 0);
  assert.equal(nearestMetricIndex(1_100, 100, 1_000, 288), 287);
  // 中点是第 143.5 桶，四舍五入到 144。
  assert.equal(nearestMetricIndex(600, 100, 1_000, 288), 144);
  // 指针移出绘图区仍读端点，而不是让 tooltip 消失。
  assert.equal(nearestMetricIndex(-500, 100, 1_000, 288), 0);
  assert.equal(nearestMetricIndex(5_000, 100, 1_000, 288), 287);
  // 单点居中；空序列没有可吸附的桶。
  assert.equal(nearestMetricIndex(999, 100, 1_000, 1), 0);
  assert.equal(nearestMetricIndex(500, 100, 1_000, 0), null);
  assert.equal(nearestMetricIndex(500, 100, 0, 60), 0);
  assert.equal(nearestMetricIndex(Number.NaN, 100, 1_000, 60), 0);
});

test("range cache expires after the 60s TTL", () => {
  const fetchedAt = 1_800_000_000_000;
  const ready = { status: "ready", fetchedAt };
  assert.equal(isMetricRangeCacheFresh(ready, fetchedAt), true);
  assert.equal(
    isMetricRangeCacheFresh(ready, fetchedAt + PUBLIC_METRIC_RANGE_CACHE_TTL_MS - 1),
    true,
  );
  assert.equal(
    isMetricRangeCacheFresh(ready, fetchedAt + PUBLIC_METRIC_RANGE_CACHE_TTL_MS),
    false,
    "到 TTL 就必须视为过期，不能无限期展示旧曲线",
  );
  // loading / error 都不算新鲜缓存；没有 fetchedAt 的旧形状也不能冒充新鲜。
  assert.equal(isMetricRangeCacheFresh({ status: "loading" }, fetchedAt), false);
  assert.equal(isMetricRangeCacheFresh({ status: "error" }, fetchedAt), false);
  assert.equal(isMetricRangeCacheFresh({ status: "ready" }, fetchedAt), false);
  assert.equal(isMetricRangeCacheFresh(null, fetchedAt), false);
});

test("right edge says now only when the last bucket is actually current", () => {
  const now = 1_800_000_000;
  const current = [now - 120, now - 60, now - 5];
  assert.deepEqual(metricAxisRightEdge(current, now), { kind: "now" });

  // 数据末端比现在早 20 分钟：显示真实时间而不是「现在」。
  const stale = [now - 1_500, now - 1_300, now - 1_200];
  assert.deepEqual(metricAxisRightEdge(stale, now), {
    kind: "time",
    time: now - 1_200,
  });

  // 容差边界
  const edge = [now - PUBLIC_METRIC_NOW_TOLERANCE_SECS];
  assert.deepEqual(metricAxisRightEdge(edge, now), { kind: "now" });
  assert.deepEqual(
    metricAxisRightEdge([now - PUBLIC_METRIC_NOW_TOLERANCE_SECS - 1], now),
    { kind: "time", time: now - PUBLIC_METRIC_NOW_TOLERANCE_SECS - 1 },
  );
});

test("right edge skips null tails and never fakes a time from an empty axis", () => {
  const now = 1_800_000_000;
  // 尾部 null 跳过：最后真实桶仍在容差内 → now。
  assert.deepEqual(
    metricAxisRightEdge([now - 300, now - 60, null, null], now),
    { kind: "now" },
  );
  assert.deepEqual(
    metricAxisRightEdge([now - 1_500, now - 1_200, null, null], now),
    { kind: "time", time: now - 1_200 },
  );
  assert.deepEqual(metricAxisRightEdge([], now), { kind: "unknown" });
  assert.deepEqual(metricAxisRightEdge([null, NaN], now), { kind: "unknown" });
});
