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

test("the overview uses the backend usage.quota_bytes and only reports exhausted from usage.status", () => {
  const overview = read("pages/me/Overview.tsx");
  // used / quota must come from the same summary fields (multi-card aggregate),
  // falling back to package.traffic_limit only for old backends.
  assert.match(overview, /usage\.quota_bytes !== undefined/);
  assert.match(overview, /usage\.status === "exhausted"/);
  assert.doesNotMatch(
    overview,
    /const overQuota = !unlimited && usage\.used_bytes >= limit/,
    "must not recompute over-quota from used >= latest-card limit",
  );
  assert.match(overview, /limitBytes=\{limit\}/);

  const card = read("components/me/overview/OverviewCardA.tsx");
  assert.match(card, /usage\.quota_bytes !== undefined/);
  assert.match(card, /plan\.traffic_limit/);
});

test("the store current-package bar aggregates used/quota from /me/summary", () => {
  const store = read("pages/me/Store.tsx");
  assert.match(store, /usage\?\.used_bytes/);
  assert.match(store, /usage\?\.quota_bytes !== undefined/);
  assert.match(store, /<CurrentPackageBar instances=\{current\} usage=\{summary\.data\?\.usage\} \/>/);
});

test("the API type exposes usage.quota_bytes and the quota copy no longer claims only package quota", () => {
  const api = read("lib/api.ts");
  assert.match(api, /export interface MeUsage \{[\s\S]*?quota_bytes\?: number \| null;/);

  assert.equal(zh.me.overview.overQuota, "可用额度已用尽，节点已暂停使用");
  assert.equal(en.me.overview.overQuota, "Your available quota is used up; nodes are paused");
  assert.equal(zh.me.renewal.exhausted, "可用额度已用尽，节点暂时不可用");
  assert.equal(
    en.me.renewal.exhausted,
    "Your available quota is used up; nodes are unavailable",
  );
});
