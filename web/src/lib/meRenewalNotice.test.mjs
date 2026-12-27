import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  HIGH_USAGE_RATIO,
  RENEWAL_NOTICE_STORAGE_KEY,
  RENEWAL_NOTICE_TTL_MS,
  daysLeftUntil,
  dismissalActive,
  parseRenewalDismissal,
  readRenewalDismissal,
  renewalDaysLeft,
  renewalNotice,
  renewalNoticeStorageKey,
  writeRenewalDismissal,
} from "./meRenewalNotice.ts";

const GB = 1024 ** 3;
const LIMIT = 50 * GB;

/** 默认是一张健康套餐，用例只覆写关心的字段。 */
function notice(overrides = {}) {
  return renewalNotice({
    daysLeft: 26,
    remainingBytes: 20 * GB,
    usedBytes: 30 * GB,
    limitBytes: LIMIT,
    ...overrides,
  });
}

test("healthy package renders nothing", () => {
  assert.equal(notice(), null);
  // 不限量、无到期、无套餐也都不渲染。
  assert.equal(notice({ remainingBytes: null }), null);
  assert.equal(
    notice({ daysLeft: null, remainingBytes: null, limitBytes: null }),
    null,
  );
});

test("expired wins over every other condition", () => {
  const expired = notice({ daysLeft: 0, remainingBytes: 0, usedBytes: LIMIT });
  assert.deepEqual(expired, { kind: "expired", tone: "destructive" });
  // 防御脏数据：负数也按已过期处理，不画成「即将到期」。
  assert.equal(notice({ daysLeft: -1 }).kind, "expired");
});

test("exhausted is next when the package is not expired", () => {
  const exhausted = notice({ daysLeft: 26, remainingBytes: 0, usedBytes: LIMIT });
  assert.deepEqual(exhausted, { kind: "exhausted", tone: "destructive" });
  // 剩余为负同样视作已用尽。
  assert.equal(notice({ remainingBytes: -1 }).kind, "exhausted");
  // 到期日与用尽同时命中时，到期优先。
  assert.equal(notice({ daysLeft: 0, remainingBytes: 0 }).kind, "expired");
});

test("expiring within 7 days beats high usage", () => {
  const soon = notice({
    daysLeft: 7,
    remainingBytes: 1 * GB,
    usedBytes: 49 * GB,
  });
  assert.deepEqual(soon, { kind: "expiring", tone: "warning", daysLeft: 7 });
  assert.equal(notice({ daysLeft: 1 }).kind, "expiring");
  // 8 天不告警，留给用量规则。
  assert.equal(notice({ daysLeft: 8, usedBytes: 10 * GB })?.kind, undefined);
  // 已用尽优先于即将到期。
  assert.equal(notice({ daysLeft: 3, remainingBytes: 0 }).kind, "exhausted");
});

test("usage warning starts exactly at 90% and needs a finite remaining", () => {
  const atLine = notice({ daysLeft: 30, usedBytes: 45 * GB, remainingBytes: 5 * GB });
  assert.deepEqual(atLine, { kind: "usage", tone: "warning", percent: 90 });
  // 阈值下方（89.99%）不渲染。
  assert.equal(
    notice({ daysLeft: 30, usedBytes: Math.floor(LIMIT * 0.8999), remainingBytes: 6 * GB }),
    null,
  );
  assert.equal(HIGH_USAGE_RATIO, 0.9);
  // 未用尽但比例过高时四舍五入不能显示成 100%。
  assert.equal(
    notice({ daysLeft: 30, usedBytes: LIMIT - 1, remainingBytes: 1 }).percent,
    99,
  );
  // 无额度 / 不限量 / 剩余未知时不按比例告警。
  assert.equal(notice({ limitBytes: null, remainingBytes: 1 }), null);
  assert.equal(notice({ limitBytes: 0, remainingBytes: 1 }), null);
  assert.equal(notice({ remainingBytes: null }), null);
});

test("priority order is expired > exhausted > expiring > usage", () => {
  const all = notice({
    daysLeft: 0,
    remainingBytes: 0,
    usedBytes: LIMIT,
  });
  assert.equal(all.kind, "expired");

  const withoutExpiry = notice({
    daysLeft: null,
    remainingBytes: 0,
    usedBytes: LIMIT,
  });
  assert.equal(withoutExpiry.kind, "exhausted");

  const withoutExhaustion = notice({
    daysLeft: 2,
    remainingBytes: 1,
    usedBytes: LIMIT - 1,
  });
  assert.equal(withoutExhaustion.kind, "expiring");

  const onlyUsage = notice({
    daysLeft: 90,
    remainingBytes: 1,
    usedBytes: LIMIT - 1,
  });
  assert.equal(onlyUsage.kind, "usage");
  assert.equal(onlyUsage.percent, 99);
});

test("non-finite inputs never produce a notice", () => {
  assert.equal(notice({ daysLeft: Number.NaN }), null);
  assert.equal(notice({ remainingBytes: Number.NaN }), null);
  assert.equal(notice({ usedBytes: Number.NaN }), null);
  assert.equal(notice({ limitBytes: Number.POSITIVE_INFINITY }), null);
});

/* ------------------------------------------------------------------ */
/* 多卡 / 永久卡 / 旧后端回退：到期提醒只看最早有效到期               */
/* ------------------------------------------------------------------ */

const NOW = 1_800_000_000;
const DAY = 86_400;

function healthy(overrides = {}) {
  return {
    daysLeft: 40,
    remainingBytes: 20 * GB,
    usedBytes: 30 * GB,
    limitBytes: LIMIT,
    nowSeconds: NOW,
    ...overrides,
  };
}

test("daysLeftUntil matches backend rounding and saturates expired at zero", () => {
  assert.equal(daysLeftUntil(NOW + 30 * DAY, NOW), 30);
  assert.equal(daysLeftUntil(NOW + 1, NOW), 1);
  assert.equal(daysLeftUntil(NOW, NOW), 0);
  assert.equal(daysLeftUntil(NOW - DAY, NOW), 0);
  assert.equal(daysLeftUntil(null, NOW), null);
  assert.equal(daysLeftUntil(undefined, NOW), null);
  assert.equal(daysLeftUntil(Number.NaN, NOW), null);
});

test("old backend without next_expires_at uses the earliest active package", () => {
  const packages = [
    // 后端的「主套餐」可能是较晚到期的新卡；提醒必须落到最早到期的那张。
    { status: "active", expires_at: NOW + 40 * DAY },
    { status: "active", expires_at: NOW + 3 * DAY },
    { status: "expired", expires_at: NOW - DAY },
  ];
  assert.equal(
    renewalDaysLeft({ packages, nowSeconds: NOW }),
    3,
  );
  assert.deepEqual(
    renewalNotice(healthy({ packages })),
    { kind: "expiring", tone: "warning", daysLeft: 3 },
  );
});

test("an active permanent card suppresses the expiry reminder even with a finite card", () => {
  const packages = [
    { status: "active", expires_at: null },
    { status: "active", expires_at: NOW + 2 * DAY },
  ];
  assert.equal(renewalDaysLeft({ packages, nowSeconds: NOW }), null);
  // 旧后端 days_left 可能仍指向有限卡：有 active 永久卡时不再误报到期。
  assert.equal(
    renewalNotice(healthy({ daysLeft: 2, packages })),
    null,
  );
});

test("no active instance means no expiry reminder", () => {
  const packages = [
    { status: "expired", expires_at: NOW - DAY },
    { status: "exhausted", expires_at: NOW + 2 * DAY },
    { status: "disabled", expires_at: NOW + 2 * DAY },
  ];
  assert.equal(renewalDaysLeft({ packages, nowSeconds: NOW }), null);
  // 没有 active 实例时不再拿 usage.days_left 误报。
  assert.equal(renewalNotice(healthy({ daysLeft: 0, packages })), null);
  assert.equal(renewalDaysLeft({ packages: [], nowSeconds: NOW }), null);
});

test("an explicitly expired account still gets the expired reminder", () => {
  // next_expires_at 只统计 active 实例：全部过期时它为 null，但用户仍需
  // 看到「套餐已过期」的续费提示；由 usage.status === "expired" 显式带入。
  const packages = [{ status: "expired", expires_at: NOW - DAY }];
  assert.equal(renewalDaysLeft({ packages, nowSeconds: NOW }), null);
  assert.deepEqual(
    renewalNotice(healthy({ daysLeft: 0, packages, expired: true })),
    { kind: "expired", tone: "destructive" },
  );
  // expired=true 也优先于已用尽（与原优先级一致）。
  assert.equal(
    renewalNotice(
      healthy({
        daysLeft: 0,
        remainingBytes: 0,
        packages,
        expired: true,
      }),
    ).kind,
    "expired",
  );
});

test("next_expires_at wins over packages and days_left for new backends", () => {
  const packages = [{ status: "active", expires_at: NOW + 2 * DAY }];
  assert.equal(
    renewalDaysLeft({
      nextExpiresAt: NOW + 40 * DAY,
      packages,
      fallbackDaysLeft: 2,
      nowSeconds: NOW,
    }),
    40,
  );
  // 新后端显式 null = 有永久卡 / 无有效卡：即使 packages 有有限卡也不提醒。
  assert.equal(
    renewalNotice(
      healthy({ daysLeft: 2, nextExpiresAt: null, packages }),
    ),
    null,
  );
  // 已过期 = 0，仍按 destructive 提醒。
  assert.equal(
    renewalNotice(
      healthy({ nextExpiresAt: NOW - 1, packages: undefined }),
    ).kind,
    "expired",
  );
});

test("legacy backends without packages still fall back to days_left", () => {
  assert.equal(
    renewalDaysLeft({ fallbackDaysLeft: 5, nowSeconds: NOW }),
    5,
  );
  assert.equal(renewalDaysLeft({ fallbackDaysLeft: null, nowSeconds: NOW }), null);
  assert.equal(renewalDaysLeft({ nowSeconds: NOW }), null);
  assert.equal(
    renewalNotice(healthy({ daysLeft: 5, packages: undefined })).kind,
    "expiring",
  );
});

test("dismissal parsing rejects junk and accepts a stored record", () => {
  assert.equal(parseRenewalDismissal(null), null);
  assert.equal(parseRenewalDismissal(""), null);
  assert.equal(parseRenewalDismissal("not json"), null);
  assert.equal(parseRenewalDismissal("{}"), null);
  assert.equal(parseRenewalDismissal('{"kind":"nope","at":1}'), null);
  assert.equal(parseRenewalDismissal('{"kind":"expired","at":0}'), null);
  assert.equal(parseRenewalDismissal('{"kind":"expired","at":"1"}'), null);
  assert.deepEqual(
    parseRenewalDismissal('{"kind":"expiring","at":1700000000000}'),
    { kind: "expiring", at: 1700000000000 },
  );
  assert.equal(RENEWAL_NOTICE_STORAGE_KEY, "pierwave.me.renewalNotice.dismissed");
});

test("a dismissal hides only its own kind for 24 hours", () => {
  const at = 1_700_000_000_000;
  const record = { kind: "expiring", at };

  assert.equal(dismissalActive(record, "expiring", at + 1), true);
  assert.equal(
    dismissalActive(record, "expiring", at + RENEWAL_NOTICE_TTL_MS - 1),
    true,
  );
  // 到点立即重新出现，不需要刷新页面。
  assert.equal(
    dismissalActive(record, "expiring", at + RENEWAL_NOTICE_TTL_MS),
    false,
  );
  // 条件升级后是新提醒，不能被旧的关闭状态吞掉。
  assert.equal(dismissalActive(record, "expired", at + 1), false);
  assert.equal(dismissalActive(record, "exhausted", at + 1), false);
  // 没有记录 / 时钟脏数据时保持可见。
  assert.equal(dismissalActive(null, "expiring", at), false);
  assert.equal(dismissalActive(record, "expiring", Number.NaN), false);
  assert.equal(RENEWAL_NOTICE_TTL_MS, 24 * 60 * 60 * 1000);
});

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    has: (key) => map.has(key),
  };
}

test("renewal dismissal storage keys are scoped per user, not shared", () => {
  const alice = renewalNoticeStorageKey("alice");
  const bob = renewalNoticeStorageKey("bob");
  assert.notEqual(alice, bob);
  assert.notEqual(alice, RENEWAL_NOTICE_STORAGE_KEY);
  assert.ok(alice.startsWith(`${RENEWAL_NOTICE_STORAGE_KEY}:`));
  // 用户 id 里的特殊字符编码进 key，不能拼出两个账号相同的 key。
  assert.equal(
    renewalNoticeStorageKey("a/b"),
    `${RENEWAL_NOTICE_STORAGE_KEY}:a%2Fb`,
  );
});

test("dismissing for one account never hides the reminder for another", () => {
  const storage = memoryStorage();
  const record = { kind: "expiring", at: 1_700_000_000_000 };

  writeRenewalDismissal(storage, "alice", record);
  assert.deepEqual(readRenewalDismissal(storage, "alice"), record);
  // B 登录同一浏览器：没有自己的关闭记录，提醒照常出现。
  assert.equal(readRenewalDismissal(storage, "bob"), null);
  // 新写入绝不落到旧共享 key。
  assert.equal(storage.getItem(RENEWAL_NOTICE_STORAGE_KEY), null);
  assert.equal(storage.has(renewalNoticeStorageKey("bob")), false);
});

test("the legacy shared key migrates once to the first account and is cleaned up", () => {
  const record = { kind: "usage", at: 1_700_000_000_000 };
  const storage = memoryStorage({
    [RENEWAL_NOTICE_STORAGE_KEY]: JSON.stringify(record),
  });

  // 第一个读它的账号继承旧关闭状态（保留旧 key 兼容）。
  assert.deepEqual(readRenewalDismissal(storage, "alice"), record);
  // 旧 key 随即删除，第二个账号不会继承 alice 的关闭状态。
  assert.equal(storage.getItem(RENEWAL_NOTICE_STORAGE_KEY), null);
  assert.deepEqual(
    JSON.parse(storage.getItem(renewalNoticeStorageKey("alice"))),
    record,
  );
  assert.equal(readRenewalDismissal(storage, "bob"), null);

  // 旧 key 里的脏数据也清掉，不反复解析。
  const junk = memoryStorage({ [RENEWAL_NOTICE_STORAGE_KEY]: "not json" });
  assert.equal(readRenewalDismissal(junk, "alice"), null);
  assert.equal(junk.getItem(RENEWAL_NOTICE_STORAGE_KEY), null);
});

test("the notice component and overview wire the user id into storage", () => {
  const component = readFileSync(
    new URL("../components/me/MeRenewalNotice.tsx", import.meta.url),
    "utf8",
  );
  assert.match(component, /userId: string/);
  assert.match(component, /readRenewalDismissal\(window\.localStorage, userId\)/);
  assert.match(
    component,
    /writeRenewalDismissal\(window\.localStorage, userId, record\)/,
  );
  assert.match(component, /persistDismissal\(userId, record\)/);

  const overview = readFileSync(
    new URL("../pages/me/Overview.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    overview,
    /<MeRenewalNotice[\s\S]{0,160}userId=\{summary\.user\.id\}/,
  );
  // 换账号时强制重挂载，关闭状态不会带着上一个账号的内存状态。
  assert.match(overview, /key=\{summary\.user\.id\}/);
  // 到期判断优先接后端新字段，旧后端回退 packages 明细。
  assert.match(overview, /nextExpiresAt=\{usage\.next_expires_at\}/);
  assert.match(overview, /packages=\{summary\.packages\}/);
  assert.match(overview, /expired=\{usage\.status === "expired"\}/);
  // 续费 CTA 直接去商店（/store），不再指向只读的 /me/packages。
  assert.match(
    component,
    /<Link to="\/store" data-renewal-cta="true">/,
  );
  assert.match(component, /t\("me\.renewal\.renewCta"\)/);
  assert.doesNotMatch(component, /to="\/me\/packages"/);
});

test("bilingual copy matches the required wording and has every key", () => {
  assert.equal(zh.me.renewal.expired, "套餐已过期，转发与订阅可能已停止");
  assert.equal(zh.me.renewal.exhausted, "可用额度已用尽，节点暂时不可用");
  assert.equal(zh.me.renewal.expiringSoon, "套餐将在 {days} 天后到期");
  assert.equal(zh.me.renewal.expiringSoonOne, "套餐将在 1 天后到期");
  assert.equal(zh.me.renewal.usageHigh, "套餐额度已用 {percent}%");
  assert.equal(zh.me.renewal.renewCta, "前往商店续费");
  assert.equal(zh.me.renewal.viewPackages, "查看套餐");
  assert.equal(zh.me.renewal.dismiss, "关闭提醒");

  assert.equal(
    en.me.renewal.expired,
    "Your package has expired; forwarding and subscriptions may have stopped",
  );
  assert.equal(
    en.me.renewal.exhausted,
    "Your available quota is used up; nodes are unavailable",
  );
  assert.equal(en.me.renewal.expiringSoon, "Your package expires in {days} days");
  assert.equal(en.me.renewal.expiringSoonOne, "Your package expires in 1 day");
  assert.equal(
    en.me.renewal.usageHigh,
    "You have used {percent}% of your package quota",
  );
  assert.equal(en.me.renewal.renewCta, "Renew in store");
  assert.equal(en.me.renewal.viewPackages, "View packages");
  assert.equal(en.me.renewal.dismiss, "Dismiss reminder");

  assert.deepEqual(Object.keys(zh.me.renewal).sort(), Object.keys(en.me.renewal).sort());
});
