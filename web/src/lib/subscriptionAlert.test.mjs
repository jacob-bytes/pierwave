import assert from "node:assert/strict";
import test from "node:test";
import {
  SUBSCRIPTION_ALERT_DISMISS_KEY,
  dismissSubscriptionAlertForSession,
  subscriptionAlertDismissKey,
  isSubscriptionAlertDismissed,
  isSubscriptionAlertSuspected,
  subscriptionAlertCounts,
  subscriptionAlertReasonLabels,
  subscriptionAlertWindow,
  subscriptionAlertWindowText,
} from "./subscriptionAlert.ts";

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

const translate = (key, values) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

test("only a strict boolean true is treated as suspected", () => {
  assert.equal(isSubscriptionAlertSuspected(true), true);
  for (const value of [
    false,
    "true",
    1,
    0,
    null,
    undefined,
    {},
    [],
  ]) {
    assert.equal(isSubscriptionAlertSuspected(value), false, String(value));
  }
});

test("known reason codes translate, aliases collapse, unknowns stay visible", () => {
  assert.deepEqual(
    subscriptionAlertReasonLabels(
      ["multiple_ips", "crawler_ua", "multi_ip", "brand_new_code"],
      translate,
    ),
    [
      "me.securityAlert.reasons.multipleIps",
      "me.securityAlert.reasons.crawlerUa",
      "brand_new_code",
    ],
  );
  assert.deepEqual(
    subscriptionAlertReasonLabels([" bot_ua ", "bot_ua"], translate),
    ["me.securityAlert.reasons.crawlerUa"],
  );
  assert.deepEqual(subscriptionAlertReasonLabels(null, translate), []);
  assert.deepEqual(subscriptionAlertReasonLabels("multiple_ips", translate), []);
  assert.deepEqual(subscriptionAlertReasonLabels([42, null], translate), []);
});

test("window seconds pick the largest readable unit", () => {
  assert.deepEqual(subscriptionAlertWindow(86_400), {
    key: "me.securityAlert.window.hours",
    n: 24,
  });
  assert.deepEqual(subscriptionAlertWindow(7 * 86_400), {
    key: "me.securityAlert.window.days",
    n: 7,
  });
  assert.deepEqual(subscriptionAlertWindow(3_600), {
    key: "me.securityAlert.window.hours",
    n: 1,
  });
  assert.deepEqual(subscriptionAlertWindow(5_400), {
    key: "me.securityAlert.window.hours",
    n: 2,
  });
  assert.deepEqual(subscriptionAlertWindow(600), {
    key: "me.securityAlert.window.minutes",
    n: 10,
  });
  // 缺失 / 非法 / 0 都回落到 1 分钟，不出现「近 0 分钟」。
  for (const value of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(subscriptionAlertWindow(value), {
      key: "me.securityAlert.window.minutes",
      n: 1,
    });
  }
  assert.equal(
    subscriptionAlertWindowText(86_400, translate),
    'me.securityAlert.window.hours:{"n":24}',
  );
});

test("dismissal is session-scoped and survives read/write failures", () => {
  const storage = fakeStorage();
  assert.equal(isSubscriptionAlertDismissed(storage), false);
  dismissSubscriptionAlertForSession(storage);
  assert.equal(storage.values.get(SUBSCRIPTION_ALERT_DISMISS_KEY), "1");
  assert.equal(isSubscriptionAlertDismissed(storage), true);

  const throwing = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(isSubscriptionAlertDismissed(throwing), false);
  assert.doesNotThrow(() => dismissSubscriptionAlertForSession(throwing));
});

test("dismissal is scoped per account, not per browser tab", () => {
  const storage = fakeStorage();
  // 未登录 / 没有账号名时沿用旧键，保持向后兼容。
  assert.equal(subscriptionAlertDismissKey(), SUBSCRIPTION_ALERT_DISMISS_KEY);
  assert.equal(
    subscriptionAlertDismissKey("  "),
    SUBSCRIPTION_ALERT_DISMISS_KEY,
  );
  assert.equal(
    subscriptionAlertDismissKey(" alice "),
    `${SUBSCRIPTION_ALERT_DISMISS_KEY}:alice`,
  );

  dismissSubscriptionAlertForSession(storage, "alice");
  // alice 关掉之后，同一标签页里换成 bob 不能继承这个关闭状态。
  assert.equal(isSubscriptionAlertDismissed(storage, "alice"), true);
  assert.equal(isSubscriptionAlertDismissed(storage, "bob"), false);
  assert.equal(storage.getItem(subscriptionAlertDismissKey("bob")), null);

  dismissSubscriptionAlertForSession(storage, "bob");
  assert.equal(isSubscriptionAlertDismissed(storage, "bob"), true);
  assert.equal(isSubscriptionAlertDismissed(storage, "alice"), true);
  // 带账号名的关闭状态不会污染全局键。
  assert.equal(storage.getItem(SUBSCRIPTION_ALERT_DISMISS_KEY), null);
});

test("counts are clamped to non-negative integers", () => {
  assert.deepEqual(
    subscriptionAlertCounts({ distinct_ips: 3.9, fetch_count: 42 }),
    { ips: 3, fetches: 42 },
  );
  assert.deepEqual(
    subscriptionAlertCounts({
      distinct_ips: Number.NaN,
      fetch_count: -2,
    }),
    { ips: 0, fetches: 0 },
  );
});
