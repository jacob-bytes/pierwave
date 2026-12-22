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

/** 造一个 UTC+8 正午的 Unix 秒（04:00Z），避免测试依赖运行机器的时区。 */
function utc8Noon(year, month, day) {
  return Date.UTC(year, month - 1, day, 4, 0, 0, 0) / 1000;
}

test("本月日均：含今天的当月已过天数作为分母", () => {
  // 11 月 10 日 → 10 天；月累计 1500，日均 150；今日 180 → +20%。
  const delta = trafficMonthDailyDelta(180, 1500, utc8Noon(2026, 11, 10));
  assert.ok(delta);
  assert.equal(delta.days, 10);
  assert.equal(delta.average, 150);
  assert.equal(delta.rawPercent, 20);
  assert.equal(delta.percent, 20);
  assert.equal(delta.tone, "up");

  // 1 号只过了 1 天（含今天），分母是 1，不是 0。
  const first = trafficMonthDailyDelta(90, 90, utc8Noon(2026, 11, 1));
  assert.ok(first);
  assert.equal(first.days, 1);
  assert.equal(first.average, 90);
  assert.equal(first.percent, 0);
  assert.equal(first.tone, "flat");
});

test("本月日均：正 / 负 / 持平三档与整数四舍五入", () => {
  const at = utc8Noon(2026, 11, 10); // 10 天，日均 100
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
  const at = utc8Noon(2026, 11, 10);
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

test("本月日均：天数按 UTC+8 业务日，跨时区结果一致", () => {
  const original = process.env.TZ;
  try {
    // 2026-11-30 20:00 UTC = 2026-12-01 04:00 UTC+8：业务日是 12 月 1 日（1 天），
    // 但洛杉矶本地日历仍是 11 月 30 日（30 天）。必须按 UTC+8 算。
    const ts = Date.UTC(2026, 10, 30, 20, 0, 0) / 1000;
    for (const tz of [
      "America/Los_Angeles",
      "America/New_York",
      "UTC",
      "Asia/Shanghai",
      "Pacific/Kiritimati",
    ]) {
      process.env.TZ = tz;
      const delta = trafficMonthDailyDelta(100, 100, ts);
      assert.ok(delta, tz);
      assert.equal(delta.days, 1, `tz=${tz}: 天数必须按 UTC+8 业务日`);
      assert.equal(delta.average, 100, tz);
    }

    // 同一 UTC+8 月内：UTC 15:59 仍是当天，16:00 进入次日。
    process.env.TZ = "America/Los_Angeles";
    const before = Date.UTC(2026, 10, 10, 15, 59, 59) / 1000;
    const after = Date.UTC(2026, 10, 10, 16, 0, 0) / 1000;
    assert.equal(trafficMonthDailyDelta(100, 1000, before)?.days, 10);
    assert.equal(trafficMonthDailyDelta(100, 1000, after)?.days, 11);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
