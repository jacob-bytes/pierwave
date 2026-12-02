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

test("/me overview keeps the merged login card full-width below the two-column row", () => {
  const overview = read("pages/me/Overview.tsx");
  // 两栏行只放流量卡 + 资源卡；合并后的登录卡仍在网格外面、独占整宽。
  assert.match(overview, /<LoginCard \/>/);
  assert.doesNotMatch(overview, /RecentLoginsCard/);
  const pairStart = overview.indexOf('data-slot="me-overview-pair"');
  const loginIndex = overview.indexOf("<LoginCard />");
  assert.ok(pairStart > -1, "overview needs a me-overview-pair wrapper");
  assert.ok(loginIndex > pairStart, "login devices must follow the pair");
  const pair = overview.slice(pairStart, loginIndex);
  assert.match(pair, /lg:grid-cols-2/);
  assert.doesNotMatch(pair, /LoginCard/);
  // 两栏之外不再有多余的并排网格。
  assert.equal(
    (overview.match(/lg:grid-cols-2/g) ?? []).length,
    1,
    "only the traffic + resources row is two-column",
  );

  const card = read("components/me/LoginCard.tsx");
  assert.doesNotMatch(card, /RecentLoginsCard/);
  // 合并卡同时接会话与登录记录两条查询，但仍是同一张卡、同一份布局。
  assert.match(card, /const sessions = useSessions\(\)/);
  assert.match(card, /const history = useLoginHistory\(\)/);
  const queries = read("lib/queries.ts");
  assert.match(queries, /export function useSessions\(/);
  assert.match(queries, /export function useLoginHistory\(/);
  assert.doesNotMatch(queries, /recentLogins|useRecentLogins|RecentLogin/);
  assert.doesNotMatch(read("lib/api.ts"), /RecentLogin|me\/logins/);
  assert.doesNotMatch(read("lib/sessions.ts"), /formatLoginTime|LOGINS_EMPTY_KEY/);

  // 中英词典都不得留下死键。
  const deadKey = ["sessions", "history"].join(".");
  for (const dictionary of [zh, en]) {
    assert.equal(hasKey(dictionary, deadKey), undefined);
  }
});
