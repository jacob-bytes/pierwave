import assert from "node:assert/strict";
import test from "node:test";
import {
  LOW_DAYS_LEFT,
  LOW_TRAFFIC_RATIO,
  OVERVIEW_TEXT_CLASS,
  dailyAverage,
  daysTone,
  hasTrafficSamples,
  planResetDay,
  priorDaysAverage,
  proportionalHeight,
  remainingPercent,
  remainingRatio,
  todayOverAverage,
  trafficWindowTotal,
  trafficTone,
} from "./meOverview.ts";

const GB = 1024 ** 3;
const LIMIT = 100 * GB;

test("trafficTone keeps unlimited packages at the default tone", () => {
  assert.equal(trafficTone(null, LIMIT), "default");
  assert.equal(trafficTone(undefined, null), "default");
  // 显式不限（quota = 0）时后端可能仍给出剩余值：分母非正数不告警。
  assert.equal(trafficTone(50 * GB, 0), "default");
  assert.equal(trafficTone(50 * GB, null), "default");
});

test("trafficTone marks exhausted quota as destructive before ratio", () => {
  assert.equal(trafficTone(0, LIMIT), "destructive");
  // 防御：脏数据出现负剩余时也按已用尽处理，而不是画成 warning。
  assert.equal(trafficTone(-1, LIMIT), "destructive");
  assert.equal(trafficTone(0, 0), "destructive");
});

test("trafficTone warns only below the 20% line", () => {
  const low = LIMIT * LOW_TRAFFIC_RATIO;
  assert.equal(trafficTone(low - 1, LIMIT), "warning");
  // 边界：恰好 20% 仍是安全区。
  assert.equal(trafficTone(low, LIMIT), "default");
  assert.equal(trafficTone(LIMIT / 2, LIMIT), "default");
  // 剩余为 1 字节时是 warning，不会因为四舍五入丢掉告警。
  assert.equal(trafficTone(1, LIMIT), "warning");
});

test("trafficTone tolerates non-finite input", () => {
  assert.equal(trafficTone(Number.NaN, LIMIT), "default");
  assert.equal(trafficTone(Number.POSITIVE_INFINITY, LIMIT), "default");
  assert.equal(trafficTone(10 * GB, Number.NaN), "default");
});

test("daysTone warns at 7 days or fewer", () => {
  assert.equal(daysTone(LOW_DAYS_LEFT), "warning");
  assert.equal(daysTone(LOW_DAYS_LEFT - 1), "warning");
  assert.equal(daysTone(0), "warning");
  assert.equal(daysTone(-3), "warning");
  // 边界外侧不告警。
  assert.equal(daysTone(LOW_DAYS_LEFT + 1), "default");
  assert.equal(daysTone(365), "default");
});

test("daysTone leaves never-expiring and missing values neutral", () => {
  assert.equal(daysTone(null), "default");
  assert.equal(daysTone(undefined), "default");
  assert.equal(daysTone(Number.NaN), "default");
});

test("tone maps only reuse existing warning / destructive tokens", () => {
  assert.equal(OVERVIEW_TEXT_CLASS.default, "");
  assert.equal(OVERVIEW_TEXT_CLASS.warning, "text-warning");
  assert.equal(OVERVIEW_TEXT_CLASS.destructive, "text-destructive");
});

test("dailyAverage returns null when the window has no data", () => {
  // 没有序列（未加载 / 查询失败）时不能画成 0。
  assert.equal(dailyAverage([]), null);
  assert.equal(dailyAverage(null), null);
  assert.equal(dailyAverage(undefined), null);
});

test("dailyAverage divides by every day of the window, zeros included", () => {
  // 只有 1 天时，日均就是当天的值。
  assert.equal(dailyAverage([{ weighted: 800 }]), 800);
  // 0 是「缺失日补 0」的真实数据，仍占分母，不能被当成没数据丢掉。
  assert.equal(dailyAverage([{ weighted: 0 }]), 0);
  assert.equal(
    dailyAverage([
      { weighted: 700 },
      { weighted: 0 },
      { weighted: 0 },
      { weighted: 100 },
    ]),
    200,
  );
  // 7 天窗口：总和 / 7，而不是「有流量的天数」。
  assert.equal(
    dailyAverage([
      0, 0, 0, 0, 0, 0, 1200,
    ].map((weighted) => ({ weighted }))),
    1200 / 7,
  );
});

test("dailyAverage skips corrupted entries instead of blanking the metric", () => {
  // 非有限值不参与求和与分母，其他天仍能给出日均。
  assert.equal(
    dailyAverage([
      { weighted: 100 },
      { weighted: Number.NaN },
      { weighted: 300 },
    ]),
    200,
  );
  assert.equal(dailyAverage([{ weighted: Number.POSITIVE_INFINITY }]), null);
  assert.equal(dailyAverage([{ weighted: Number.NEGATIVE_INFINITY }]), null);
});

test("priorDaysAverage excludes today so a spike does not produce a 7x ratio", () => {
  const GB = 1024 ** 3;
  // 7 天窗口：前 6 天每天 1 GB，今天 7 GB。包含今天时均值约 1.86 GB，
  // today / average 约 3.8 倍；排除今天的基线是 1 GB，倍数才是 7。
  const days = [
    ...Array.from({ length: 6 }, () => ({ weighted: 1 * GB })),
    { weighted: 7 * GB },
  ];
  assert.equal(priorDaysAverage(days), 1 * GB);
  assert.equal(todayOverAverage(7 * GB, priorDaysAverage(days)), 7);
  // 旧的错误基线（含今天）确定性地偏高。
  assert.notEqual(dailyAverage(days), 1 * GB);
});

test("priorDaysAverage keeps zero-filled history and needs a prior day", () => {
  // 历史天里缺失日补的 0 仍计入分母：5 天 0 + 1 天 6 GB => 1 GB。
  assert.equal(
    priorDaysAverage([
      { weighted: 0 },
      { weighted: 0 },
      { weighted: 0 },
      { weighted: 0 },
      { weighted: 0 },
      { weighted: 6 },
      { weighted: 99 },
    ]),
    1,
  );
  // 历史上没有任何流量时均值为 0，今天的倍数没有可比基线。
  assert.equal(
    todayOverAverage(
      7,
      priorDaysAverage([
        { weighted: 0 },
        { weighted: 0 },
        { weighted: 0 },
        { weighted: 7 },
      ]),
    ),
    null,
  );
  // 只有今天（或空序列）时没有历史基线。
  assert.equal(priorDaysAverage([{ weighted: 7 }]), null);
  assert.equal(priorDaysAverage([]), null);
  assert.equal(priorDaysAverage(null), null);
  assert.equal(priorDaysAverage(undefined), null);
  // 历史天里的脏数据同样跳过，其余历史天照常给值。
  assert.equal(
    priorDaysAverage([
      { weighted: 100 },
      { weighted: Number.NaN },
      { weighted: 300 },
      { weighted: 999 },
    ]),
    200,
  );
});

// ---------------------------------------------------------------------------
// U3：无采样 vs 真实 0
// ---------------------------------------------------------------------------
test("hasTrafficSamples separates no samples from a real zero", () => {
  // 没加载 / 查询失败 / 后端返回空窗口：无采样。
  assert.equal(hasTrafficSamples([]), false);
  assert.equal(hasTrafficSamples(null), false);
  assert.equal(hasTrafficSamples(undefined), false);
  // 后端会把缺失日补 0；整窗全 0 视为「没有采样」，界面显示 — 而不是 0 B。
  assert.equal(hasTrafficSamples([{ weighted: 0 }]), false);
  assert.equal(
    hasTrafficSamples([
      { weighted: 0, uplink: 0, downlink: 0 },
      { weighted: 0, uplink: 0, downlink: 0 },
    ]),
    false,
  );
  // 任一天有真实流量 → 整窗有采样；其余天的 0 是真实 0，照常显示 0 B。
  assert.equal(hasTrafficSamples([{ weighted: 0 }, { weighted: 1 }]), true);
  assert.equal(hasTrafficSamples([{ weighted: 0, downlink: 5 }]), true);
  assert.equal(hasTrafficSamples([{ weighted: 0, uplink: 7 }]), true);
  // 脏数据不算采样。
  assert.equal(hasTrafficSamples([{ weighted: Number.NaN }]), false);
  assert.equal(
    hasTrafficSamples([{ weighted: Number.POSITIVE_INFINITY }]),
    false,
  );
});

test("trafficWindowTotal hides an empty window and sums a sampled one", () => {
  assert.equal(trafficWindowTotal([]), null);
  assert.equal(trafficWindowTotal(null), null);
  assert.equal(trafficWindowTotal(undefined), null);
  assert.equal(trafficWindowTotal([{ weighted: 0 }, { weighted: 0 }]), null);
  assert.equal(trafficWindowTotal([{ weighted: 0 }, { weighted: 1024 }]), 1024);
  // 脏数据跳过，其余天仍能给出总量。
  assert.equal(
    trafficWindowTotal([
      { weighted: 100 },
      { weighted: Number.NaN },
      { weighted: 300 },
    ]),
    400,
  );
});

test("planResetDay matches the primary instance by name and expiry", () => {
  const plan = { name: "月卡", expires_at: 1_800_000_000 };
  const packages = [
    { package_name: "月卡", expires_at: 1_700_000_000, reset_day: 3 },
    { package_name: "月卡", expires_at: 1_800_000_000, reset_day: 5 },
    { package_name: "年卡", expires_at: 1_800_000_000, reset_day: 1 },
  ];
  assert.equal(planResetDay(plan, packages), 5, "同名旧实例不参与匹配");
  // 同一份明细里两张完全匹配：取最后一张，和后端「最新可用」一致。
  assert.equal(
    planResetDay(plan, [
      ...packages,
      { package_name: "月卡", expires_at: 1_800_000_000, reset_day: 9 },
    ]),
    9,
  );
});

test("planResetDay distinguishes no reset from unknown data", () => {
  const plan = { name: "月卡", expires_at: 1_800_000_000 };
  assert.equal(
    planResetDay(plan, [
      { package_name: "月卡", expires_at: 1_800_000_000, reset_day: null },
    ]),
    null,
    "实例明确不重置",
  );
  assert.equal(
    planResetDay(plan, [
      { package_name: "月卡", expires_at: 1_800_000_000 },
    ]),
    null,
    "字段缺失按「不重置」处理（与后端 null 同义）",
  );
  assert.equal(
    planResetDay(plan, [
      { package_name: "年卡", expires_at: 1_800_000_000, reset_day: 5 },
    ]),
    undefined,
    "匹配不到实例时不能谎报重置日",
  );
  assert.equal(
    planResetDay(null, [{ package_name: "月卡", expires_at: null }]),
    undefined,
  );
  assert.equal(planResetDay(plan, null), undefined);
  assert.equal(planResetDay(plan, []), undefined);
});

// ---------------------------------------------------------------------------
// 套餐卡：剩余环 / 脚注 / 迷你柱
// ---------------------------------------------------------------------------
test("remainingRatio draws the demo ring from the remaining share", () => {
  // 77 / 100 = 0.77 → 环画到 77%。
  assert.equal(remainingRatio(77 * GB, 100 * GB), 0.77);
  assert.equal(remainingRatio(0, 100 * GB), 0);
  // 剩余大于额度（脏数据）时夹到满环，不画出超过一圈的进度。
  assert.equal(remainingRatio(120 * GB, 100 * GB), 1);
  assert.equal(remainingRatio(-5 * GB, 100 * GB), 0);
  // 不限量画满环。
  assert.equal(remainingRatio(null, null), 1);
  assert.equal(remainingRatio(null, 0), 1);
  // 有限额度但剩余缺失：不知道就画 0，不冒充满环。
  assert.equal(remainingRatio(null, 100 * GB), 0);
  assert.equal(remainingRatio(Number.NaN, 100 * GB), 0);
});

test("remainingPercent gives the demo footnote and hides it when unknown", () => {
  assert.equal(remainingPercent(77 * GB, 100 * GB), 77);
  // 23.4 GB 已用 → 76.6% → 四舍五入 77%。
  assert.equal(remainingPercent(76.6 * GB, 100 * GB), 77);
  assert.equal(remainingPercent(34 * GB, 100 * GB), 34);
  // 不限量 / 分母非正数 / 剩余缺失：不写「剩余 xx%」。
  assert.equal(remainingPercent(null, null), null);
  assert.equal(remainingPercent(null, 100 * GB), null);
  assert.equal(remainingPercent(50 * GB, 0), null);
  assert.equal(remainingPercent(50 * GB, null), null);
  // 夹到 0..100。
  assert.equal(remainingPercent(130 * GB, 100 * GB), 100);
  assert.equal(remainingPercent(-1, 100 * GB), 0);
});

test("todayOverAverage matches the demo ratio and needs a baseline", () => {
  // 4.2 / 1.48 = 2.84 → 2.8（与 demo 的「约为日均的 2.8 倍」一致）。
  assert.equal(todayOverAverage(4.2 * GB, 1.48 * GB), 2.8);
  assert.equal(todayOverAverage(2 * GB, 2 * GB), 1);
  // 今天真的没用流量：0 倍是有效对比，不能当成「无数据」。
  assert.equal(todayOverAverage(0, 2 * GB), 0);
  // 没有基线（日均缺失 / <= 0）或今日缺失时省略脚注。
  assert.equal(todayOverAverage(4.2 * GB, null), null);
  assert.equal(todayOverAverage(4.2 * GB, 0), null);
  assert.equal(todayOverAverage(4.2 * GB, undefined), null);
  assert.equal(todayOverAverage(null, 1.48 * GB), null);
  assert.equal(todayOverAverage(Number.NaN, 1.48 * GB), null);
});

test("proportionalHeight keeps the 2px baseline and caps at the full height", () => {
  // demo 的 4.65 GB 尖峰 = 100%；0.98 GB ≈ 21%。
  assert.equal(proportionalHeight(4.65, 4.65, 28, 2), 28);
  assert.equal(Math.round(proportionalHeight(0.98, 4.65, 28, 2)), 6);
  // 缺失 / 0 / 脏数据只留 2px 基线。
  assert.equal(proportionalHeight(0, 4.65, 28, 2), 2);
  assert.equal(proportionalHeight(null, 4.65, 28, 2), 2);
  assert.equal(proportionalHeight(Number.NaN, 4.65, 28, 2), 2);
  assert.equal(proportionalHeight(1, 0, 28, 2), 2);
  assert.equal(proportionalHeight(1, null, 28, 2), 2);
  // 超过最大值时压到满高，柱不会溢出容器。
  assert.equal(proportionalHeight(9, 4.65, 28, 2), 28);
});

test("planResetDay ignores non-finite reset days", () => {
  const plan = { name: "月卡", expires_at: null };
  assert.equal(
    planResetDay(plan, [
      { package_name: "月卡", expires_at: null, reset_day: Number.NaN },
    ]),
    null,
  );
});
