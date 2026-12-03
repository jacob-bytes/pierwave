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

const activityCard = read("components/me/SubscriptionActivityCard.tsx");
const loginCard = read("components/me/LoginCard.tsx");
const activityList = read("components/me/LoginActivityList.tsx");
const subscriptionPage = read("pages/me/Subscription.tsx");
const overviewPage = read("pages/me/Overview.tsx");
const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const css = read("index.css");

test("activity stays below the subscription card; login data uses one merged card", () => {
  const subscription = subscriptionPage.indexOf("<SubscriptionCard");
  const activity = subscriptionPage.indexOf("<SubscriptionActivityCard");
  const nodes = subscriptionPage.indexOf("<NodesCard");
  assert.ok(subscription > -1 && subscription < activity && activity < nodes);

  // 设备与记录合并成一张卡，概览不再分别挂两个组件。
  assert.equal((overviewPage.match(/<LoginCard \/>/g) ?? []).length, 1);
  assert.doesNotMatch(overviewPage, /LoginDevicesCard|LoginHistoryCard/);
});

test("the API client calls the documented endpoints with the 50-row limit", () => {
  assert.match(
    api,
    /subscriptionFetches: \(limit = 50\)[\s\S]*?\/api\/v1\/me\/subscription\/fetches\?limit=\$\{encodeURIComponent\(String\(limit\)\)\}/,
  );
  assert.match(
    api,
    /loginHistory: \(limit = 50\)[\s\S]*?\/api\/v1\/me\/login-history\?limit=\$\{encodeURIComponent\(String\(limit\)\)\}/,
  );
  assert.match(queries, /export function useSubscriptionFetches\(/);
  assert.match(queries, /export function useLoginHistory\(/);
  assert.match(queries, /api\.me\.subscriptionFetches\(limit\)/);
  assert.match(queries, /api\.me\.loginHistory\(limit\)/);
  assert.match(queries, /SUBSCRIPTION_FETCHES_LIMIT/);
  assert.match(queries, /LOGIN_HISTORY_LIMIT/);
});

test("new-client and new-IP badges only render behind the strict true guards", () => {
  assert.match(
    activityCard,
    /\{isNewClient\(item\.is_new_client\) \? \(/,
  );
  assert.match(activityCard, /data-slot="me-subscription-fetch-new-client"/);
  assert.match(activityCard, /title=\{t\("me\.subscription\.activity\.newClientTitle"\)\}/);
  assert.match(activityList, /\{isNewIp\(entry\.is_new_ip\) \? \(/);
  assert.match(activityList, /data-slot="me-login-history-new-ip"/);
  assert.match(activityList, /title=\{t\("me\.loginHistory\.newIpTitle"\)\}/);
  // 标记行本身也带 data 属性，截图脚本可直接断言行数。
  assert.match(activityCard, /data-new-client=\{isNewClient\(item\.is_new_client\) \? "true" : undefined\}/);
  assert.match(activityList, /data-new-ip=\{isNewIp\(entry\.is_new_ip\) \? "true" : undefined\}/);
});

test("times are relative in the row and absolute in title", () => {
  for (const source of [activityCard, activityList]) {
    assert.match(source, /activityTime\(/);
    assert.match(source, /title=\{time\.absolute\}/);
    assert.match(source, /\{time\.relative\}/);
    assert.match(source, /dateTime=\{new Date\([\w.]+ \* 1000\)\.toISOString\(\)\}/);
  }
  // 订阅动态卡头：最近拉取时间同样是相对 + 绝对 title。
  assert.match(activityCard, /me\.subscription\.activity\.lastFetched/);
  assert.match(activityCard, /data-slot="me-subscription-activity-last-fetch"[\s\S]*?title=\{lastFetched\.absolute\}/);
});

test("missing browser / os and IP render an em dash", () => {
  assert.match(activityList, /loginDeviceLabel\(entry\.browser, entry\.os\)/);
  assert.match(activityList, /textOrDash\(entry\.ip\)/);
  assert.match(activityCard, /textOrDash\(item\.ip\)/);
  assert.match(activityList, /t\("sessions\.unknownIp"\)/);
});

test("long lists scroll inside a capped height with the header outside", () => {
  assert.match(
    activityCard,
    /data-slot="me-subscription-activity-scroll"[\s\S]*?className="max-h-\[320px\] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1"/,
  );
  assert.match(
    activityList,
    /data-slot="me-login-activity-list"[\s\S]*?max-h-\[360px\][\s\S]*?overflow-y-auto/,
  );
  // 滚动容器可键盘聚焦；卡头在 <ul> 之前，不在滚动区内。
  assert.match(activityCard, /data-slot="me-subscription-activity-scroll"[\s\S]*?tabIndex=\{0\}/);
  assert.match(activityList, /data-slot="me-login-activity-list"[\s\S]*?tabIndex=\{0\}/);
  const activityHeader = activityCard.indexOf("<CardHeader");
  const activityListIndex = activityCard.indexOf('data-slot="me-subscription-activity-scroll"');
  assert.ok(activityHeader > -1 && activityHeader < activityListIndex);
  const loginHeader = loginCard.indexOf("<CardHeader");
  const loginList = loginCard.indexOf("<LoginActivityList");
  assert.ok(loginHeader > -1 && loginHeader < loginList);
  // 细滚动条复用统一样式。
  assert.match(css, /\[data-slot="me-subscription-activity-scroll"\],\s*\[data-slot="me-login-activity-list"\] \{\s*scrollbar-width: thin;/s);
});

test("the login timeline keeps twelve rows and the activity list keeps five visible", () => {
  assert.match(loginCard, /mergeLoginActivity\(/);
  assert.match(activityList, /data-visible-rows=\{String\(LOGIN_ACTIVITY_LIMIT\)\}/);
  assert.match(activityCard, /data-visible-rows="5"/);
});

test("loading, empty and error states are all present with retry", () => {
  for (const source of [activityCard, loginCard]) {
    assert.match(source, /isPending/);
    assert.match(source, /isError/);
    assert.match(source, /EmptyState/);
    assert.match(source, /ListError/);
    assert.match(source, /onRetry=\{\(\) => void [\w]+\.refetch\(\)\}/);
    assert.match(source, /meErrorText\(/);
  }
  assert.match(activityCard, /me\.subscription\.activity\.empty/);
  assert.match(loginCard, /me\.loginHistory\.empty/);
});

test("390px rows use two compact lines, sm+ rows use one", () => {
  assert.match(activityCard, /flex flex-wrap items-start justify-between/);
  assert.match(activityList, /grid grid-cols-\[minmax\(0,1fr\)_auto\]/);
  assert.match(activityList, /sm:grid-cols-\[/);
  assert.match(activityList, /col-span-2 row-start-2/);
  assert.match(activityList, /sm:hidden/);
  for (const source of [activityCard, activityList]) {
    assert.match(source, /min-w-0/);
    assert.match(source, /truncate/);
  }
  assert.match(activityList, /whitespace-nowrap/);
});
