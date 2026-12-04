import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import {
  LOGIN_HISTORY_LIMIT,
  SUBSCRIPTION_FETCHES_LIMIT,
  SUBSCRIPTION_FETCH_CLIENTS,
  activityDateTime,
  activityTime,
  isNewClient,
  isNewDevice,
  isNewIp,
  isSubscriptionFetchClient,
  loginDeviceLabel,
  subscriptionClientKey,
  textOrDash,
} from "./meActivity.ts";

test("fetch limits match the UI contract", () => {
  assert.equal(SUBSCRIPTION_FETCHES_LIMIT, 50);
  assert.equal(LOGIN_HISTORY_LIMIT, 50);
});

test("client whitelist covers the backend values in order", () => {
  assert.deepEqual(SUBSCRIPTION_FETCH_CLIENTS, [
    "clash",
    "singbox",
    "v2rayn",
    "shadowrocket",
    "browser",
    "other",
  ]);
  for (const client of SUBSCRIPTION_FETCH_CLIENTS) {
    assert.equal(isSubscriptionFetchClient(client), true, client);
    assert.equal(
      subscriptionClientKey(client),
      `me.subscription.activity.clients.${client}`,
    );
  }
});

test("unknown client values fall back to the other label", () => {
  for (const value of ["stash", "Clash", "", null, undefined, 42]) {
    assert.equal(isSubscriptionFetchClient(value), false, String(value));
    assert.equal(
      subscriptionClientKey(value),
      "me.subscription.activity.clients.other",
    );
  }
});

test("missing browser / os render as an em dash per field", () => {
  setCurrentLocale("zh-CN");
  assert.equal(loginDeviceLabel("Chrome", "macOS"), "Chrome · macOS");
  assert.equal(loginDeviceLabel("Chrome", null), "Chrome · —");
  assert.equal(loginDeviceLabel(undefined, "Linux"), "— · Linux");
  // 两侧都没有可识别信息时，不再拼出「— · —」，而是给出可读的设备名。
  assert.equal(loginDeviceLabel(null, null), "未知设备");
  assert.equal(loginDeviceLabel("  ", "  "), "未知设备");
});

test("backend 'other' is unknown, not a device name", () => {
  setCurrentLocale("zh-CN");
  // 后端解析失败时返回固定枚举 "other"；它不能原样出现在中文界面里。
  assert.equal(loginDeviceLabel("other", "other"), "未知设备");
  assert.equal(loginDeviceLabel("other", "Windows"), "— · Windows");
  assert.equal(loginDeviceLabel("curl", "other"), "curl · —");
  // 两侧都解析失败但还有原始 UA：回退到 UA 解析 / 截断。
  assert.equal(
    loginDeviceLabel(
      "other",
      "other",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ),
    "Chrome 131 · macOS",
  );
  assert.equal(loginDeviceLabel("other", "other", "curl/8.5.0"), "curl/8.5.0");
});

test("textOrDash only replaces empty values", () => {
  assert.equal(textOrDash("203.0.113.9"), "203.0.113.9");
  assert.equal(textOrDash("  198.51.100.7  "), "198.51.100.7");
  assert.equal(textOrDash(""), "—");
  assert.equal(textOrDash("   "), "—");
  assert.equal(textOrDash(null), "—");
  assert.equal(textOrDash(undefined), "—");
});

test("new-client / new-IP / new-device flags require the boolean true", () => {
  assert.equal(isNewClient(true), true);
  assert.equal(isNewIp(true), true);
  assert.equal(isNewDevice(true), true);
  for (const value of [false, 1, 0, "true", "1", null, undefined, {}]) {
    assert.equal(isNewClient(value), false, String(value));
    assert.equal(isNewIp(value), false, String(value));
    assert.equal(isNewDevice(value), false, String(value));
  }
});

test("is_new_device shows the badge only for true / false / missing", () => {
  // 真实后端契约：首次 UA 为 true，之后的登录为 false，旧后端可能没有该字段。
  assert.equal(isNewDevice(true), true);
  assert.equal(isNewDevice(false), false);
  assert.equal(isNewDevice(undefined), false);
});

test("relative and absolute timestamps share one source value", () => {
  // node 的 navigator.language 通常是 en-US；相对时间断言固定用中文词典。
  setCurrentLocale("zh-CN");
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const fetchedAt = Math.floor(now / 1000) - 3 * 60;
  const label = activityTime(fetchedAt, now);
  assert.equal(label.relative, "3 分钟前");
  assert.match(label.absolute, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  // 空值不产生 `NaN` / 空白，也不能声称「从未在线」——那不是这条记录的事实。
  const missing = activityTime(null, now);
  assert.deepEqual(missing, { relative: "—", absolute: "—" });
  assert.deepEqual(activityTime(Number.NaN, now), {
    relative: "—",
    absolute: "—",
  });
});

test("activityDateTime omits invalid timestamps instead of throwing", () => {
  assert.equal(
    activityDateTime(1_700_000_000),
    new Date(1_700_000_000 * 1_000).toISOString(),
  );
  for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(activityDateTime(value), undefined, String(value));
  }
});

test("every client label exists in both locales", () => {
  for (const dictionary of [zh, en]) {
    for (const client of SUBSCRIPTION_FETCH_CLIENTS) {
      assert.equal(
        typeof dictionary.me.subscription.activity.clients[client],
        "string",
        client,
      );
    }
    for (const key of ["newClient", "newClientTitle"]) {
      assert.equal(
        typeof dictionary.me.subscription.activity[key],
        "string",
        key,
      );
    }
  }
});

test("account-activity copy exists in both locales", () => {
  for (const dictionary of [zh, en]) {
    for (const key of [
      "empty",
      "newIp",
      "newIpTitle",
      "newDevice",
      "newDeviceTitle",
      "loadError",
    ]) {
      assert.equal(typeof dictionary.me.loginHistory[key], "string", key);
    }
    for (const key of ["title", "empty", "loadFailed", "partial", "fetch"]) {
      assert.equal(typeof dictionary.me.accountActivity[key], "string", key);
    }
    assert.equal(dictionary.me.loginCard, undefined);
    assert.equal(dictionary.me.loginHistory.title, undefined);
    assert.equal(dictionary.me.loginHistory.loadFailed, undefined);
    assert.match(dictionary.me.loginHistory.newIpTitle, /\S/);
    assert.match(dictionary.me.loginHistory.newDeviceTitle, /\S/);
    assert.match(dictionary.me.subscription.activity.newClientTitle, /\S/);
  }
});
