import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const card = read("components/me/AccountActivityCard.tsx");
const list = read("components/me/AccountActivityList.tsx");
const alertBar = read("components/me/SubscriptionAlertBar.tsx");
const subscriptionPage = read("pages/me/Subscription.tsx");
const overviewPage = read("pages/me/Overview.tsx");
const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const css = read("index.css");

test("the subscription page keeps only the subscription card and nodes", () => {
  assert.doesNotMatch(subscriptionPage, /SubscriptionActivityCard/);
  const subscription = subscriptionPage.indexOf("<SubscriptionCard");
  const nodes = subscriptionPage.indexOf("<NodesCard");
  assert.ok(subscription > -1 && subscription < nodes);
  assert.equal((subscriptionPage.match(/<NodesCard/g) ?? []).length, 1);
});

test("the API client calls the documented endpoints with the right limits", () => {
  assert.match(
    api,
    /subscriptionFetches: \(limit = 50\)[\s\S]*?\/api\/v1\/me\/subscription\/fetches\?limit=\$\{encodeURIComponent\(String\(limit\)\)\}/,
  );
  assert.match(
    api,
    /loginHistory: \(limit = 50\)[\s\S]*?\/api\/v1\/me\/login-history\?limit=\$\{encodeURIComponent\(String\(limit\)\)\}/,
  );
  assert.match(api, /events: \(limit: number\)[\s\S]*?\/api\/v1\/me\/events\?limit=/);
  assert.match(
    api,
    /subscriptionAlert: \(\) =>\s*request<SubscriptionAlert>\("\/api\/v1\/me\/security\/subscription-alert"\)/,
  );
  for (const hook of [
    "useSubscriptionFetches",
    "useLoginHistory",
    "useMeEvents",
    "useSubscriptionAlert",
  ]) {
    assert.match(queries, new RegExp(`export function ${hook}\\(`));
  }
});

test("new-device, new-IP and new-client badges only render behind strict true", () => {
  assert.match(list, /\{isNewDevice\(entry\.is_new_device\) \? \(/);
  assert.match(list, /"me-login-history-new-device"/);
  assert.match(list, /me\.loginHistory\.newDeviceTitle/);

  assert.match(list, /\{isNewIp\(entry\.is_new_ip\) \? \(/);
  assert.match(list, /"me-login-history-new-ip"/);
  assert.match(list, /me\.loginHistory\.newIpTitle/);

  assert.match(list, /\{isNewClient\(fetch\.is_new_client\) \? \(/);
  assert.match(list, /"me-subscription-fetch-new-client"/);
  assert.match(list, /me\.subscription\.activity\.newClientTitle/);

  // 标记行本身也带 data 属性，截图脚本可直接断言行数。
  assert.match(
    list,
    /data-new-device=\{isNewDevice\(entry\.is_new_device\) \? "true" : undefined\}/,
  );
  assert.match(list, /data-new-ip=\{isNewIp\(entry\.is_new_ip\) \? "true" : undefined\}/);
  assert.match(
    list,
    /data-new-client=\{isNewClient\(fetch\.is_new_client\) \? "true" : undefined\}/,
  );
});

test("times are relative in the row and absolute in title", () => {
  assert.match(list, /activityTime\(/);
  assert.match(list, /title=\{time\.absolute\}/);
  assert.match(list, /\{time\.relative\}/);
  assert.match(list, /dateTime=\{activityDateTime\(at\)\}/);
  assert.match(list, /activityDateTime\(/);
});

test("missing browser / os and IP render an em dash", () => {
  assert.match(
    list,
    /loginDeviceLabel\(entry\.browser, entry\.os, entry\.user_agent\)/,
  );
  assert.match(list, /textOrDash\(entry\.ip\)/);
  assert.match(list, /textOrDash\(fetch\.ip\)/);
  assert.match(list, /t\("sessions\.unknownIp"\)/);
});

test("long lists scroll inside a capped height with the header outside", () => {
  assert.match(
    list,
    /data-slot="me-account-activity-list"[\s\S]*?max-h-\[420px\][\s\S]*?overflow-y-auto/,
  );
  assert.match(list, /data-slot="me-account-activity-list"[\s\S]*?tabIndex=\{0\}/);
  const header = card.indexOf("<CardHeader");
  const listMount = card.indexOf("<AccountActivityList");
  assert.ok(header > -1 && header < listMount);
  // 细滚动条复用统一样式。
  assert.match(
    css,
    /\[data-slot="me-account-activity-list"\] \{\s*scrollbar-width: thin;/,
  );
});

test("loading, empty, error and partial states are all present", () => {
  assert.match(card, /isPending/);
  assert.match(card, /isError/);
  assert.match(card, /EmptyState/);
  assert.match(card, /ListError/);
  assert.match(card, /meErrorText\(/);
  assert.match(card, /onRetry=\{retryFailed\}/);
  assert.match(card, /data-slot="me-account-activity-partial"/);
  assert.match(card, /me\.accountActivity\.empty/);
  assert.match(card, /me\.accountActivity\.loadFailed/);
});

test("the alert bar is warning-only, dismissible and never blocks the page", () => {
  assert.match(card, /isSubscriptionAlertSuspected\(alert\.data\.suspected\)/);
  assert.match(card, /!alertDismissed/);
  assert.match(card, /SubscriptionAlertBar/);
  assert.match(card, /dismissSubscriptionAlertForSession/);
  assert.match(alertBar, /me\.securityAlert\.title/);
  assert.match(alertBar, /me\.securityAlert\.detailFetches/);
  assert.match(alertBar, /me\.securityAlert\.detailIps/);
  assert.match(alertBar, /subscriptionAlertReasonLabels\(alert\.reasons, t\)/);
  assert.match(alertBar, /data-slot="me-subscription-alert-reasons"/);
  assert.match(alertBar, /data-slot="me-subscription-alert-reset"/);
  assert.match(alertBar, /data-slot="me-subscription-alert-dismiss"/);
  assert.match(alertBar, /aria-label=\{t\("me\.securityAlert\.dismiss"\)\}/);
  assert.match(alertBar, /role="status"/);
  // 不拦截、不弹窗：提示条只是内联内容，没有 AlertDialog / Dialog。
  assert.doesNotMatch(alertBar, /AlertDialog|Dialog/);
  // 重置走二次确认（不可逆动作），不在提示条里直接执行。
  assert.match(card, /resetOpen/);
  assert.match(card, /ResetSubscriptionDialog/);
  // 重置成功 / 一键防护成功后，本会话不再重复提示同一条预警。
  assert.match(card, /onResetSuccess=/);
  assert.match(card, /setAlertDismissed\(true\)/);
});

test("390px rows use wrapping flex lines and never overflow horizontally", () => {
  assert.match(list, /flex items-start gap-3/);
  assert.match(list, /flex flex-wrap items-center/);
  assert.match(list, /ms-auto flex shrink-0/);
  for (const source of [list, alertBar]) {
    assert.match(source, /min-w-0/);
    assert.match(source, /truncate|flex-wrap/);
  }
  assert.match(alertBar, /flex flex-wrap items-start/);
  assert.match(alertBar, /basis-56/);
  assert.match(alertBar, /shrink-0/);
  // 用户端概览只保留这一张动态卡。
  assert.equal((overviewPage.match(/<AccountActivityCard\b/g) ?? []).length, 1);
});
