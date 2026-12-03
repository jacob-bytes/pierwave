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
const card = read("components/me/LoginCard.tsx");
const activityList = read("components/me/LoginActivityList.tsx");
const activityLogic = read("lib/loginActivity.ts");

test("overview mounts exactly one merged login card", () => {
  assert.equal(
    (overview.match(/<LoginCard\s*\/>/g) ?? []).length,
    1,
    "overview must mount one LoginCard",
  );
  assert.doesNotMatch(overview, /<LoginDevicesCard|<LoginHistoryCard/);
  for (const legacy of ["LoginDevicesCard", "LoginHistoryCard"]) {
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

test("the card contains one list and no section headings or divider", () => {
  // `<Card\b` 只匹配根 Card，不会命中 CardHeader / CardContent / CardTitle。
  assert.equal((card.match(/<Card\b/g) ?? []).length, 1);
  assert.match(card, /data-slot="me-login-card"/);
  assert.equal(
    (card.match(/<LoginActivityList/g) ?? []).length,
    1,
    "only one merged list mount per card",
  );
  // 旧的上下两段：两个小标题、两条 section、一条分隔线都不再存在。
  assert.equal((card.match(/<section\b/g) ?? []).length, 0);
  assert.doesNotMatch(
    card,
    /me-login-devices-section|me-login-history-section|me-login-devices-heading|me-login-history-heading|me-login-divider/,
  );
  // 卡标题只来自 i18n；两个小标题的键被删除。
  assert.match(card, /t\("me\.loginCard\.title"\)/);
  assert.doesNotMatch(card, /me\.loginCard\.(devices|recentLogins)/);
  assert.doesNotMatch(card, /<h3\b/);

  // 列表组件本身只有一个 <ul>。
  assert.equal((activityList.match(/<ul\b/g) ?? []).length, 1);
  assert.match(activityList, /data-slot="me-login-activity-list"/);
  assert.match(activityList, /data-slot="me-login-activity-row"/);
});

test("one time line merges sessions and history through the pure helper", () => {
  assert.match(card, /mergeLoginActivity\(rows, history\.data\?\.items \?\? \[\]\)/);
  assert.match(activityLogic, /LOGIN_ACTIVITY_LIMIT = 12/);
  assert.match(activityLogic, /dedupeLoginHistory/);
  // 会话行在前，历史行不单独成区。
  assert.match(activityList, /item\.kind === "session"/);
  assert.match(activityList, /data-kind="session"/);
  assert.match(activityList, /data-kind="history"/);
});

test("states are isolated: sessions own the card, history owns a one-line footer", () => {
  assert.match(card, /const sessions = useSessions\(\)/);
  assert.match(card, /const history = useLoginHistory\(\)/);
  assert.match(card, /sessions\.isPending \?/);
  assert.match(card, /sessions\.isError \?/);
  assert.match(card, /onRetry=\{\(\) => void sessions\.refetch\(\)\}/);
  assert.match(card, /me\.loginCard\.historyUnavailable/);
  assert.match(card, /data-slot="me-login-history-unavailable"/);
  assert.match(card, /data-slot="me-login-history-retry"/);
  assert.match(card, /onClick=\{\(\) => void history\.refetch\(\)\}/);
  // 历史失败不进整卡 ListError：只有会话错误分支渲染 ListError。
  const sessionError = card.indexOf("sessions.isError ?");
  const listError = card.indexOf("<ListError");
  const historyFooter = card.indexOf('data-slot="me-login-history-unavailable"');
  assert.ok(sessionError > -1 && listError > sessionError);
  assert.ok(historyFooter > listError);
  // 空态只有一条，不再每个区块各一条。
  assert.equal((card.match(/<EmptyState/g) ?? []).length, 1);
});

test("the single list is height-capped and keyboard focusable", () => {
  assert.match(
    activityList,
    /max-h-\[360px\][\s\S]*?overflow-y-auto[\s\S]*?sm:max-h-\[400px\]/,
  );
  assert.match(activityList, /tabIndex=\{0\}/);
  assert.match(activityList, /aria-label=\{label\}/);
  assert.match(card, /label=\{t\("me\.loginCard\.title"\)\}/);
  assert.match(activityList, /data-visible-rows=\{String\(LOGIN_ACTIVITY_LIMIT\)\}/);
});

test("login-card i18n exists in both languages without duplicated copy", () => {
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
      "me.loginCard.title",
      "me.loginCard.historyUnavailable",
      "me.loginHistory.empty",
      "me.loginHistory.newIp",
      "me.loginHistory.newIpTitle",
    ]) {
      assert.equal(typeof hasKey(dict, key), "string", `${name} missing ${key}`);
      assert.ok(hasKey(dict, key).trim().length > 0, `${name} has empty ${key}`);
    }
    // 被合并掉的两个小标题不能留下死键。
    assert.equal(hasKey(dict, "me.loginCard.devices"), undefined);
    assert.equal(hasKey(dict, "me.loginCard.recentLogins"), undefined);
    assert.equal(hasKey(dict, "me.loginHistory.loadFailed"), undefined);
    // 标题与「当前设备」徽章不是同一句文案。
    assert.notEqual(
      hasKey(dict, "me.loginCard.title"),
      hasKey(dict, "sessions.current"),
      `${name} repeats copy`,
    );
    assert.equal(hasKey(dict, "sessions.title"), undefined, `${name}: dead sessions.title`);
    assert.equal(hasKey(dict, "sessions.history"), undefined, `${name}: dead sessions.history`);
  }
});
