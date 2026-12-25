import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { forwardBillingNotice } from "./meForwardBilling.ts";

function pick(dictionary, path) {
  return path.split(".").reduce((node, part) => node?.[part], dictionary);
}

test("billing on is visibly locked to admins, not just an aria hint", () => {
  const on = forwardBillingNotice(true);
  assert.equal(on.billing, true);
  assert.equal(on.stateKey, "me.forwards.countTrafficOn");
  assert.equal(on.reasonKey, "me.forwards.countTrafficLockedShort");
  assert.equal(pick(zh, on.stateKey), "计费中");
  assert.equal(pick(zh, on.reasonKey), "仅管理员可关闭");
  assert.equal(pick(en, on.stateKey), "Billed");
  assert.equal(pick(en, on.reasonKey), "Admins only");
});

test("billing off never claims admins-only-locked; it says admins turned it off", () => {
  const off = forwardBillingNotice(false);
  assert.equal(off.billing, false);
  assert.equal(off.stateKey, "me.forwards.countTrafficOff");
  assert.equal(off.reasonKey, "me.forwards.countTrafficAdminOff");
  assert.notEqual(off.reasonKey, "me.forwards.countTrafficLockedShort");
  assert.equal(pick(zh, off.stateKey), "不计费");
  assert.equal(pick(zh, off.reasonKey), "管理员已关闭");
  assert.equal(pick(en, off.stateKey), "Not billed");
  assert.equal(pick(en, off.reasonKey), "Set by admin");
});

test("all visible billing keys exist in both locales with the same shape", () => {
  for (const key of [
    "me.forwards.countTrafficOn",
    "me.forwards.countTrafficOff",
    "me.forwards.countTrafficLockedShort",
    "me.forwards.countTrafficAdminOff",
  ]) {
    assert.equal(typeof pick(zh, key), "string", `zh missing ${key}`);
    assert.equal(typeof pick(en, key), "string", `en missing ${key}`);
    assert.notEqual(pick(zh, key), "", `zh empty ${key}`);
    assert.notEqual(pick(en, key), "", `en empty ${key}`);
  }
  // 两种语气的中文原因不能混用；英文亦然。
  for (const locale of [zh, en]) {
    assert.notEqual(
      locale.me.forwards.countTrafficLockedShort,
      locale.me.forwards.countTrafficAdminOff,
    );
  }
});
