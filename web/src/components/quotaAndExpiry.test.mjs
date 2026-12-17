import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

/**
 * 额度输入与实例到期的页面接线。
 *
 * 纯换算与「0 非法」判定在 `lib/quota.test.mjs` / `lib/time.test.mjs`；这里
 * 锁住 schema 与表单确实用了那套判定，避免以后又退回「0 = 不限」或
 * 「编辑一次就把到期改成当天 23:59:59」。
 */

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const SCHEMAS = read("lib/schemas.ts");
const USER_FORM = read("components/users/UserFormDialog.tsx");
const PACKAGE_FORM = read("components/packages/PackageFormDialog.tsx");
const SHEET = read("components/users/UserPackagesSheet.tsx");
const USERS = read("pages/Users.tsx");

test("account and package-template quota fields reject 0", () => {
  assert.match(
    SCHEMAS,
    /function quotaGbField\(t: TFunction\)[\s\S]{0,260}isValidQuotaGbInput/,
  );
  assert.match(SCHEMAS, /quota_gb: quotaGbField\(t\)/);
  // 用户表单与套餐模板都走同一个正数校验。
  assert.equal((SCHEMAS.match(/quota_gb: quotaGbField\(t\)/g) ?? []).length, 2);
  // 实例覆写仍保留 0 = 显式不限。
  assert.match(
    SCHEMAS,
    /function gbField\(t: TFunction\)[\s\S]{0,220}isValidQuotaOverrideGbInput/,
  );
  assert.match(SCHEMAS, /quota_override_gb: gbField\(t\)/);
});

test("quota hints say 0 is not unlimited in both languages", () => {
  for (const dictionary of [zh, en]) {
    assert.match(dictionary.users.form.quotaHint, /0/);
    assert.match(dictionary.packages.form.quotaHint, /0/);
  }
  assert.match(zh.users.form.quotaHint, /0 不是不限/);
  assert.match(zh.packages.form.quotaHint, /0 不是不限/);
  assert.match(en.users.form.quotaHint, /0 is not unlimited/);
  assert.match(en.packages.form.quotaHint, /0 is not unlimited/);
  assert.equal(typeof zh.validation.gbPositive, "string");
  assert.equal(typeof en.validation.gbPositive, "string");
});

test("account quota display never turns 0 into unlimited", () => {
  // 账户额度 0 在 domain 里是「立即超额」，不是不限；展示侧不能套
  // `zeroAsUnlimited`（只有套餐实例 quota_override=0 才有这个语义）。
  assert.doesNotMatch(
    USERS,
    /formatBytes\(user\.quota_bytes, \{\s*zeroAsUnlimited/,
  );
  assert.match(USERS, /formatBytes\(user\.quota_bytes\)/);
  // 套餐实例的 0 = 显式不限，保留。
  assert.match(USERS, /formatBytes\(item\.quota_bytes, \{ zeroAsUnlimited: true \}\)/);
});

test("both quota forms submit through the shared GB parser", () => {
  for (const source of [USER_FORM, PACKAGE_FORM]) {
    assert.match(source, /parseGbInput\(values\.quota_gb\)/);
    assert.match(source, /bytesToGbInput\(/);
  }
});

test("editing a package instance preserves the original expiry instant", () => {
  assert.match(SHEET, /const originalExpiresDate = toDateInputValue\(item\.expires_at\)/);
  assert.match(
    SHEET,
    /expiryAfterDateEdit\(\s*item\.expires_at,\s*originalExpiresDate,\s*values\.expires_at,?\s*\)/,
  );
  // 编辑分支不能退回无条件 dateInputToUnixEndOfDay(values.expires_at)。
  const editStart = SHEET.indexOf("function EditUserPackageDialog");
  assert.ok(editStart >= 0);
  const edit = SHEET.slice(editStart);
  assert.doesNotMatch(
    edit,
    /expires_at: dateInputToUnixEndOfDay\(values\.expires_at\)/,
  );
});
test("binding a package with a blank expiry follows the package period", () => {
  const bindStart = SHEET.indexOf("function BindPackageForm");
  const editStart = SHEET.indexOf("function EditUserPackageDialog");
  assert.ok(bindStart >= 0 && editStart > bindStart);
  const bind = SHEET.slice(bindStart, editStart);
  // 留空必须省略 expires_at（后端按 period_days 算），不能发送显式 null（永久）。
  assert.match(bind, /const expiresAt = dateInputToUnixEndOfDay\(values\.expires_at\)/);
  assert.match(bind, /expiresAt === null \? \{\} : \{ expires_at: expiresAt \}/);
  assert.doesNotMatch(bind, /expires_at: dateInputToUnixEndOfDay\(values\.expires_at\)/);
  assert.match(zh.users.packagesSheet.bind.expireHint, /周期/);
  assert.match(en.users.packagesSheet.bind.expireHint, /package period/i);
});
