import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  HIGH_USAGE_RATIO,
  RENEWAL_NOTICE_STORAGE_KEY,
  RENEWAL_NOTICE_TTL_MS,
  dismissalActive,
  parseRenewalDismissal,
  renewalNotice,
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

test("bilingual copy matches the required wording and has every key", () => {
  assert.equal(zh.me.renewal.expired, "套餐已过期，转发与订阅可能已停止");
  assert.equal(zh.me.renewal.exhausted, "可用额度已用尽，节点暂时不可用");
  assert.equal(zh.me.renewal.expiringSoon, "套餐将在 {days} 天后到期");
  assert.equal(zh.me.renewal.expiringSoonOne, "套餐将在 1 天后到期");
  assert.equal(zh.me.renewal.usageHigh, "本月流量已用 {percent}%");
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
    "You have used {percent}% of this month's traffic",
  );
  assert.equal(en.me.renewal.viewPackages, "View packages");
  assert.equal(en.me.renewal.dismiss, "Dismiss reminder");

  assert.deepEqual(Object.keys(zh.me.renewal).sort(), Object.keys(en.me.renewal).sort());
});
