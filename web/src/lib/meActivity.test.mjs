import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import {
  LOGIN_HISTORY_LIMIT,
  SUBSCRIPTION_ACTIVITY_VISIBLE_ROWS,
  SUBSCRIPTION_FETCHES_LIMIT,
  SUBSCRIPTION_FETCH_CLIENTS,
  activityTime,
  isNewClient,
  isNewIp,
  isSubscriptionFetchClient,
  loginDeviceLabel,
  subscriptionClientKey,
  textOrDash,
} from "./meActivity.ts";

test("fetch limits and visible row counts match the UI contract", () => {
  assert.equal(SUBSCRIPTION_FETCHES_LIMIT, 50);
  assert.equal(LOGIN_HISTORY_LIMIT, 50);
  assert.equal(SUBSCRIPTION_ACTIVITY_VISIBLE_ROWS, 5);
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
  assert.equal(loginDeviceLabel("Chrome", "macOS"), "Chrome · macOS");
  assert.equal(loginDeviceLabel("Chrome", null), "Chrome · —");
  assert.equal(loginDeviceLabel(undefined, "Linux"), "— · Linux");
  assert.equal(loginDeviceLabel(null, null), "— · —");
  assert.equal(loginDeviceLabel("  ", "  "), "— · —");
});

test("textOrDash only replaces empty values", () => {
  assert.equal(textOrDash("203.0.113.9"), "203.0.113.9");
  assert.equal(textOrDash("  198.51.100.7  "), "198.51.100.7");
  assert.equal(textOrDash(""), "—");
  assert.equal(textOrDash("   "), "—");
  assert.equal(textOrDash(null), "—");
  assert.equal(textOrDash(undefined), "—");
});

test("new-client / new-IP flags require the boolean true", () => {
  assert.equal(isNewClient(true), true);
  assert.equal(isNewIp(true), true);
  for (const value of [false, 1, 0, "true", "1", null, undefined, {}]) {
    assert.equal(isNewClient(value), false, String(value));
    assert.equal(isNewIp(value), false, String(value));
  }
});

test("relative and absolute timestamps share one source value", () => {
  // node 的 navigator.language 通常是 en-US；相对时间断言固定用中文词典。
  setCurrentLocale("zh-CN");
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const fetchedAt = Math.floor(now / 1000) - 3 * 60;
  const label = activityTime(fetchedAt, now);
  assert.equal(label.relative, "3 分钟前");
  assert.match(label.absolute, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  // 空值不产生 `NaN` / 空白：相对时间与 title 都有可读回退。
  const missing = activityTime(null, now);
  assert.equal(typeof missing.relative, "string");
  assert.notEqual(missing.relative, "");
  assert.equal(missing.absolute, "从未在线");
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
    for (const key of ["title", "empty", "loadFailed", "newClient"]) {
      assert.equal(
        typeof dictionary.me.subscription.activity[key],
        "string",
        key,
      );
    }
  }
});

test("login-activity copy exists in both locales (single-list titles included)", () => {
  for (const dictionary of [zh, en]) {
    for (const key of ["empty", "newIp", "loadError"]) {
      assert.equal(typeof dictionary.me.loginHistory[key], "string", key);
    }
    // 合并成一份时间线后只剩卡标题与历史失败提示；两个小标题是死键。
    for (const key of ["title", "historyUnavailable"]) {
      assert.equal(typeof dictionary.me.loginCard[key], "string", key);
    }
    assert.equal(dictionary.me.loginHistory.title, undefined);
    assert.equal(dictionary.me.loginHistory.loadFailed, undefined);
    assert.equal(dictionary.me.loginCard.devices, undefined);
    assert.equal(dictionary.me.loginCard.recentLogins, undefined);
    assert.match(dictionary.me.loginHistory.newIpTitle, /\S/);
    assert.match(dictionary.me.subscription.activity.newClientTitle, /\S/);
  }
});
