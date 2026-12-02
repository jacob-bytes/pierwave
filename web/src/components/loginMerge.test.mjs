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
const sessionList = read("components/sessions/SessionList.tsx");

test("overview mounts exactly one merged login card", () => {
  assert.equal(
    (overview.match(/<LoginCard\s*\/>/g) ?? []).length,
    1,
    "overview must mount one LoginCard",
  );
  assert.doesNotMatch(overview, /<LoginDevicesCard|<LoginHistoryCard/);
  assert.equal(
    existsSync(
      fileURLToPath(
        new URL("../components/me/LoginDevicesCard.tsx", import.meta.url),
      ),
    ),
    false,
    "the old devices card must be gone",
  );
  assert.equal(
    existsSync(
      fileURLToPath(
        new URL("../components/me/LoginHistoryCard.tsx", import.meta.url),
      ),
    ),
    false,
    "the old history card must be gone",
  );
});

test("one card root contains two labelled sections and a divider", () => {
  // `<Card\b` 只匹配根 Card，不会命中 CardHeader / CardContent / CardTitle。
  assert.equal((card.match(/<Card\b/g) ?? []).length, 1);
  assert.equal((card.match(/<section\b/g) ?? []).length, 2);
  assert.match(card, /data-slot="me-login-card"/);
  assert.match(card, /data-slot="me-login-devices-section"/);
  assert.match(card, /aria-labelledby="me-login-devices-heading"/);
  assert.match(card, /data-slot="me-login-devices-heading"/);
  assert.match(card, /data-slot="me-login-history-section"/);
  assert.match(card, /aria-labelledby="me-login-history-heading"/);
  assert.match(card, /data-slot="me-login-history-heading"/);
  assert.match(card, /data-slot="me-login-divider"/);
  // 两个小标题的文案都来自 i18n，不是硬编码中文。
  assert.match(card, /t\("me\.loginCard\.devices"\)/);
  assert.match(card, /t\("me\.loginCard\.recentLogins"\)/);
  // 旧的两张卡槽位不再存在，避免运行时被断言抓到「还是两张卡」。
  assert.doesNotMatch(card, /me-login-devices-card|me-login-history-card/);
});

test("the two sections keep independent queries, states and retries", () => {
  assert.match(card, /const sessions = useSessions\(\)/);
  assert.match(card, /const history = useLoginHistory\(\)/);
  assert.match(card, /pending=\{sessions\.isPending\}/);
  assert.match(card, /error=\{sessions\.isError \? sessions\.error : null\}/);
  assert.match(card, /onRetry=\{\(\) => void sessions\.refetch\(\)\}/);
  assert.match(card, /history\.isPending \?/);
  assert.match(card, /history\.isError \?/);
  assert.match(card, /onRetry=\{\(\) => void history\.refetch\(\)\}/);
  // 历史错误只包住下半区；设备区（含 SessionList）不被 history 状态包裹。
  const devicesStart = card.indexOf('data-slot="me-login-devices-section"');
  const historyStart = card.indexOf('data-slot="me-login-history-section"');
  assert.ok(devicesStart > -1 && historyStart > devicesStart);
  const devices = card.slice(devicesStart, historyStart);
  assert.match(devices, /<SessionList/);
  assert.doesNotMatch(devices, /history\.isError|history\.isPending/);
  const history = card.slice(historyStart);
  assert.match(history, /me\.loginHistory\.loadFailed/);
  assert.match(history, /me\.loginHistory\.empty/);
});

test("both scroll areas are keyboard focusable and height-capped", () => {
  assert.match(card, /DEVICES_SCROLL_HEIGHT = "max-h-\[190px\] sm:max-h-\[210px\]"/);
  assert.match(card, /HISTORY_SCROLL_HEIGHT = "max-h-\[170px\] sm:max-h-\[190px\]"/);
  assert.match(card, /scrollClassName=\{DEVICES_SCROLL_HEIGHT\}/);
  assert.match(card, /data-slot="me-login-history-scroll"/);
  assert.match(card, /tabIndex=\{0\}/);
  assert.match(card, /aria-label=\{t\("me\.loginCard\.recentLogins"\)\}/);
  // SessionList 的滚动列表同样有关键盘入口与可访问名称。
  assert.match(sessionList, /tabIndex=\{scrollable \? 0 : undefined\}/);
  assert.match(sessionList, /aria-label=\{listLabel\}/);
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
      "me.loginCard.devices",
      "me.loginCard.recentLogins",
    ]) {
      assert.equal(typeof hasKey(dict, key), "string", `${name} missing ${key}`);
      assert.ok(hasKey(dict, key).trim().length > 0, `${name} has empty ${key}`);
    }
    // 同一张卡里不重复使用同一句文案：标题、两个小标题互不相同，
    // 也不与「当前设备」徽章撞文案。
    const labels = [
      hasKey(dict, "me.loginCard.title"),
      hasKey(dict, "me.loginCard.devices"),
      hasKey(dict, "me.loginCard.recentLogins"),
      hasKey(dict, "sessions.current"),
    ];
    assert.equal(new Set(labels).size, labels.length, `${name} repeats copy`);
    // 被合并掉的旧卡标题不再保留死键。
    assert.equal(hasKey(dict, "sessions.title"), undefined, `${name}: dead sessions.title`);
    assert.equal(hasKey(dict, "me.loginHistory.title"), undefined, `${name}: dead loginHistory.title`);
    assert.equal(hasKey(dict, "sessions.history"), undefined, `${name}: dead sessions.history`);
  }
});
