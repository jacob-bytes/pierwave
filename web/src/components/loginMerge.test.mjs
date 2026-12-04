import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

function flatten(object, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(object)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") {
      out[path] = value;
    } else if (value !== null && typeof value === "object") {
      flatten(value, path, out);
    }
  }
  return out;
}

const overview = read("pages/me/Overview.tsx");
const card = read("components/me/AccountActivityCard.tsx");
const activityList = read("components/me/AccountActivityList.tsx");
const activityLogic = read("lib/accountActivity.ts");

test("overview mounts exactly one account-activity card", () => {
  assert.equal(
    (overview.match(/<AccountActivityCard\b/g) ?? []).length,
    1,
    "overview must mount one AccountActivityCard",
  );
  assert.doesNotMatch(overview, /<LoginCard|<LoginDevicesCard|<LoginHistoryCard/);
  for (const legacy of [
    "LoginCard",
    "LoginActivityList",
    "SubscriptionActivityCard",
  ]) {
    assert.equal(
      existsSync(
        fileURLToPath(
          new URL(`../components/me/${legacy}.tsx`, import.meta.url),
        ),
      ),
      false,
      `the old ${legacy} must be gone`,
    );
  }
});

test("the card contains one merged list and no section headings or divider", () => {
  // `<Card\b` 只匹配根 Card，不会命中 CardHeader / CardContent / CardTitle。
  assert.equal((card.match(/<Card\b/g) ?? []).length, 1);
  assert.match(card, /data-slot="me-account-activity-card"/);
  assert.equal(
    (card.match(/<AccountActivityList/g) ?? []).length,
    1,
    "only one merged list mount per card",
  );
  assert.equal((card.match(/<ul\b/g) ?? []).length, 0, "the card itself must not render a list");
  assert.doesNotMatch(card, /<h3\b/);
  assert.doesNotMatch(card, /me-subscription-activity-card/);

  // 列表组件本身只有一个 <ul>，四类行共用。
  assert.equal((activityList.match(/<ul\b/g) ?? []).length, 1);
  assert.match(activityList, /data-slot="me-account-activity-list"/);
  assert.match(activityList, /data-slot="me-account-activity-row"/);
});

test("one time line merges logins, fetches and enforcement events", () => {
  assert.match(card, /mergeAccountActivity\(\{/);
  assert.match(card, /sessions: sessionRows/);
  assert.match(card, /history: history\.data\?\.items \?\? \[\]/);
  assert.match(card, /fetches: fetches\.data\?\.items \?\? \[\]/);
  assert.match(card, /events: events\.data \?\? \[\]/);
  assert.match(activityLogic, /ACCOUNT_ACTIVITY_LIMIT = 20/);
  assert.match(activityLogic, /dedupe|mergeLoginActivity/);
  assert.match(activityList, /item\.kind === "session"/);
  assert.match(activityList, /item\.kind === "login"/);
  assert.match(activityList, /item\.kind === "fetch"/);
  assert.match(activityList, /data-kind="session"/);
  assert.match(activityList, /data-kind="login"/);
  assert.match(activityList, /data-kind="fetch"/);
  assert.match(activityList, /data-kind="event"/);
});

test("states are isolated: all pending, all failed, partial, empty and normal", () => {
  assert.match(card, /const sessions = useSessions\(\)/);
  assert.match(card, /const history = useLoginHistory\(/);
  assert.match(card, /const fetches = useSubscriptionFetches\(/);
  assert.match(card, /const events = useMeEvents\(/);
  // 展示态由一个纯函数判定：先等所有来源结束，再决定整卡错误。
  assert.match(
    card,
    /accountActivityViewState\(\s*queries,\s*items\.length,?\s*\)/,
  );
  assert.match(activityLogic, /export function accountActivityViewState\(/);
  assert.match(activityLogic, /itemCount === 0 && !pending && failed/);
  assert.match(card, /data-slot="me-account-activity-partial"/);
  assert.match(card, /onRetry=\{retryFailed\}/);
  assert.match(card, /me\.accountActivity\.empty/);
  // 部分失败不进整卡 ListError，只给底部提示。
  const listError = card.indexOf("<ListError");
  const partial = card.indexOf('data-slot="me-account-activity-partial"');
  assert.ok(listError > -1 && partial > listError);
  // 空态只有一条。
  assert.equal((card.match(/<EmptyState/g) ?? []).length, 1);
});

test("the single list is height-capped and keyboard focusable", () => {
  assert.match(
    activityList,
    /max-h-\[420px\][\s\S]*?overflow-y-auto/,
  );
  assert.match(activityList, /tabIndex=\{0\}/);
  assert.match(activityList, /aria-label=\{label\}/);
  assert.match(activityList, /data-visible-rows=\{String\(ACCOUNT_ACTIVITY_LIMIT\)\}/);
});

test("account-activity i18n exists in both languages without duplicated copy", () => {
  const zhFlat = flatten(zh);
  const enFlat = flatten(en);
  assert.deepEqual(
    Object.keys(zhFlat).sort(),
    Object.keys(enFlat).sort(),
    "zh-CN and en must expose the same key set",
  );

  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of [
      "me.accountActivity.title",
      "me.accountActivity.empty",
      "me.accountActivity.loadFailed",
      "me.accountActivity.loadError",
      "me.accountActivity.partial",
      "me.accountActivity.fetch",
      "me.accountActivity.protect.action",
      "me.accountActivity.protect.title",
      "me.accountActivity.protect.desc",
      "me.accountActivity.protect.confirm",
      "me.loginHistory.newDevice",
      "me.loginHistory.newDeviceTitle",
      "me.securityAlert.title",
      "me.securityAlert.detailFetches",
      "me.securityAlert.detailIps",
      "me.securityAlert.dismiss",
      "me.securityAlert.reasons.multipleIps",
      "me.securityAlert.reasons.crawlerUa",
    ]) {
      assert.equal(typeof hasKey(dict, key), "string", `${name} missing ${key}`);
      assert.ok(hasKey(dict, key).trim().length > 0, `${name} has empty ${key}`);
    }
    // 被合并掉的登录卡标题不能再留死键。
    assert.equal(hasKey(dict, "me.loginCard.title"), undefined);
    assert.equal(hasKey(dict, "me.loginCard.historyUnavailable"), undefined);
    // 标题与「当前设备」徽章不是同一句文案。
    assert.notEqual(
      hasKey(dict, "me.accountActivity.title"),
      hasKey(dict, "sessions.current"),
      `${name} repeats copy`,
    );
  }
});
