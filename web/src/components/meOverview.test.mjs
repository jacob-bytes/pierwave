import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("/me overview keeps login devices full-width below the two-column row", () => {
  const overview = read("pages/me/Overview.tsx");
  // 两栏行只放流量卡 + 资源卡；登录设备仍在网格外面、独占整宽。
  assert.match(overview, /<LoginDevicesCard \/>/);
  assert.doesNotMatch(overview, /RecentLoginsCard/);
  const pairStart = overview.indexOf('data-slot="me-overview-pair"');
  const loginIndex = overview.indexOf("<LoginDevicesCard />");
  assert.ok(pairStart > -1, "overview needs a me-overview-pair wrapper");
  assert.ok(loginIndex > pairStart, "login devices must follow the pair");
  const pair = overview.slice(pairStart, loginIndex);
  assert.match(pair, /lg:grid-cols-2/);
  assert.doesNotMatch(pair, /LoginDevicesCard/);
  // 两栏之外不再有多余的并排网格。
  assert.equal(
    (overview.match(/lg:grid-cols-2/g) ?? []).length,
    1,
    "only the traffic + resources row is two-column",
  );

  const card = read("components/me/LoginDevicesCard.tsx");
  assert.doesNotMatch(card, /RecentLoginsCard|sessions\.history/);
  // 数据层也只剩会话列表，不再请求/定义登录历史。
  const queries = read("lib/queries.ts");
  assert.doesNotMatch(queries, /recentLogins|useRecentLogins|RecentLogin/);
  assert.doesNotMatch(read("lib/api.ts"), /RecentLogin|me\/logins/);
  assert.doesNotMatch(read("lib/sessions.ts"), /formatLoginTime|LOGINS_EMPTY_KEY/);

  // 中英词典都不得留下死键。
  const deadKey = ["sessions", "history"].join(".");
  for (const dictionary of [zh, en]) {
    assert.equal(hasKey(dictionary, deadKey), undefined);
  }
});
