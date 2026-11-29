import assert from "node:assert/strict";
import test from "node:test";
import {
  trafficDayOverDay,
  trafficMonthDailyDelta,
} from "./trafficDelta.ts";

const day = (date, weighted) => ({ date, weighted, uplink: 0, downlink: 0 });

test("trafficDayOverDay returns null when there is no previous period", () => {
  assert.equal(trafficDayOverDay(undefined), null);
  assert.equal(trafficDayOverDay([]), null);
  assert.equal(trafficDayOverDay([day("2026-11-08", 100)]), null);
});

test("trafficDayOverDay returns null when yesterday is zero or missing", () => {
  assert.equal(
    trafficDayOverDay([day("2026-11-07", 0), day("2026-11-08", 100)]),
    null,
  );
  assert.equal(
    trafficDayOverDay([day("2026-11-07", -5), day("2026-11-08", 100)]),
    null,
  );
  assert.equal(
    trafficDayOverDay([
      day("2026-11-07", Number.NaN),
      day("2026-11-08", 100),
    ]),
    null,
  );
});

test("trafficDayOverDay computes increase and decrease from the last two days", () => {
  assert.equal(
    trafficDayOverDay([
      day("2026-11-05", 999),
      day("2026-11-07", 90),
      day("2026-11-08", 99),
    ]),
    10,
  );
  assert.equal(
    trafficDayOverDay([day("2026-11-07", 200), day("2026-11-08", 150)]),
    -25,
  );
  assert.equal(
    trafficDayOverDay([day("2026-11-07", 100), day("2026-11-08", 0)]),
    -100,
  );
});

/** 用本地时间构造函数造 generated_at，避免测试依赖运行机器的时区。 */
function localNoon(year, month, day) {
  return new Date(year, month - 1, day, 12, 0, 0, 0).getTime() / 1000;
}

test("本月日均：含今天的当月已过天数作为分母", () => {
  // 11 月 10 日 → 10 天；月累计 1500，日均 150；今日 180 → +20%。
  const delta = trafficMonthDailyDelta(180, 1500, localNoon(2026, 11, 10));
  assert.ok(delta);
  assert.equal(delta.days, 10);
  assert.equal(delta.average, 150);
  assert.equal(delta.rawPercent, 20);
  assert.equal(delta.percent, 20);
  assert.equal(delta.tone, "up");

  // 1 号只过了 1 天（含今天），分母是 1，不是 0。
  const first = trafficMonthDailyDelta(90, 90, localNoon(2026, 11, 1));
  assert.ok(first);
  assert.equal(first.days, 1);
  assert.equal(first.average, 90);
  assert.equal(first.percent, 0);
  assert.equal(first.tone, "flat");
});

test("本月日均：正 / 负 / 持平三档与整数四舍五入", () => {
  const at = localNoon(2026, 11, 10); // 10 天，日均 100
  const up = trafficMonthDailyDelta(112, 1000, at);
  assert.ok(up);
  assert.equal(up.percent, 12);
  assert.equal(up.tone, "up");

  const down = trafficMonthDailyDelta(80, 1000, at);
  assert.ok(down);
  assert.equal(down.percent, -20);
  assert.equal(down.tone, "down");

  // |Δ| < 1% 一律持平，即使四舍五入是 0。
  const flatUp = trafficMonthDailyDelta(100.5, 1000, at);
  assert.ok(flatUp);
  assert.equal(flatUp.percent, 1);
  assert.equal(flatUp.tone, "flat");

  const flatDown = trafficMonthDailyDelta(99.5, 1000, at);
  assert.ok(flatDown);
  assert.equal(flatDown.percent, 0);
  assert.equal(flatDown.tone, "flat");

  // -0.5% 四舍五入为 -0，必须归一成 0。
  const negativeZero = trafficMonthDailyDelta(99.5, 1000, at);
  assert.ok(negativeZero);
  assert.equal(Object.is(negativeZero.percent, -0), false);
  assert.equal(negativeZero.percent, 0);
});

test("本月日均：字段缺失 / 日均 0 / 非法时间时整句隐藏", () => {
  const at = localNoon(2026, 11, 10);
  assert.equal(trafficMonthDailyDelta(undefined, 1000, at), null);
  assert.equal(trafficMonthDailyDelta(100, undefined, at), null);
  assert.equal(trafficMonthDailyDelta(100, 0, at), null);
  assert.equal(trafficMonthDailyDelta(0, 0, at), null);
  assert.equal(trafficMonthDailyDelta(-1, 1000, at), null);
  assert.equal(trafficMonthDailyDelta(100, 1000, undefined), null);
  assert.equal(trafficMonthDailyDelta(100, 1000, 0), null);
  assert.equal(trafficMonthDailyDelta(100, 1000, Number.NaN), null);
  assert.equal(trafficMonthDailyDelta(100, 1000, Number.POSITIVE_INFINITY), null);
  // 真实的 0 今日流量可以算，只是差值 -100%。
  const zero = trafficMonthDailyDelta(0, 1000, at);
  assert.ok(zero);
  assert.equal(zero.percent, -100);
  assert.equal(zero.tone, "down");
});
