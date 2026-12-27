/**
 * 第 5 轮收尾：旧后端设置兼容（login_ip_lock_enabled）。
 *
 * 旧主控 GET /settings 不返回该键，PATCH 带未知键会整单拒绝。这里覆盖：
 * - 键存在性判断区分「缺失」与「false」；
 * - PATCH body 在旧后端省略该键、新后端照常发送，其它安全字段始终发送；
 * - 设置页真的按能力隐藏开关并使用统一 builder。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  LOGIN_IP_LOCK_ENABLED_KEY,
  buildSecuritySettingsPatch,
  hasSettingKey,
  supportsLoginIpLock,
} from "./settingsCompat.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const VALUES = {
  login_max_attempts: "5",
  login_lock_secs: "900",
  login_ip_lock_enabled: false,
  session_ttl_hours: "24",
};

test("key presence distinguishes missing from false", () => {
  assert.equal(LOGIN_IP_LOCK_ENABLED_KEY, "login_ip_lock_enabled");
  assert.equal(supportsLoginIpLock({ panel_name: "pierwave" }), false);
  assert.equal(
    supportsLoginIpLock({ panel_name: "pierwave", login_ip_lock_enabled: false }),
    true,
  );
  assert.equal(
    supportsLoginIpLock({ login_ip_lock_enabled: true }),
    true,
  );
  // 明确 undefined / null 对象 / 非对象都按缺失处理。
  assert.equal(supportsLoginIpLock({ login_ip_lock_enabled: undefined }), false);
  assert.equal(supportsLoginIpLock({ login_ip_lock_enabled: null }), false);
  assert.equal(supportsLoginIpLock(null), false);
  assert.equal(supportsLoginIpLock("settings"), false);
  assert.equal(hasSettingKey({ a: 1 }, "a"), true);
  assert.equal(hasSettingKey({ a: 1 }, "b"), false);
  // 原型链上的同名键不算响应里的键。
  assert.equal(hasSettingKey(Object.create({ a: 1 }), "a"), false);
});

test("old backend omits login_ip_lock_enabled but still saves other security fields", () => {
  const oldBody = buildSecuritySettingsPatch(VALUES, {
    loginIpLockSupported: false,
  });
  assert.equal("login_ip_lock_enabled" in oldBody, false);
  assert.deepEqual(oldBody, {
    login_max_attempts: 5,
    login_lock_secs: 900,
    session_ttl_hours: 24,
  });
});

test("new backend sends login_ip_lock_enabled (including false)", () => {
  const newBody = buildSecuritySettingsPatch(VALUES, {
    loginIpLockSupported: true,
  });
  assert.equal("login_ip_lock_enabled" in newBody, true);
  assert.equal(newBody.login_ip_lock_enabled, false);
  assert.equal(newBody.login_max_attempts, 5);
  assert.equal(newBody.login_lock_secs, 900);
  assert.equal(newBody.session_ttl_hours, 24);
});

test("settings security form hides and omits the unsupported key", () => {
  const page = read("../pages/Settings.tsx");
  assert.match(page, /supportsLoginIpLock/);
  assert.match(page, /const loginIpLockSupported = supportsLoginIpLock\(initial\);/);
  assert.match(
    page,
    /updateSettings\.mutateAsync\(\s*buildSecuritySettingsPatch\(values, \{ loginIpLockSupported \}\),?\s*\)/,
  );
  // 旧后端不渲染开关；只有能力为真才出现。
  assert.match(
    page,
    /\{loginIpLockSupported \? \(\s*<FormField\s+label=\{t\("settings\.security\.ipLock"\)\}/,
  );
  // PATCH 不再硬编码始终携带该键。
  assert.doesNotMatch(
    page,
    /login_ip_lock_enabled: values\.login_ip_lock_enabled,/,
  );
  // GET 响应里该键是可选的；旧后端缺键不违反类型。
  const api = read("./api.ts");
  assert.match(api, /login_ip_lock_enabled\?: boolean \| null;/);
  // 表单 schema 不再强制该键（旧后端隐藏时不参与保存）。
  const schemas = read("./schemas.ts");
  assert.match(schemas, /login_ip_lock_enabled: z\.boolean\(\)\.optional\(\)/);
});
