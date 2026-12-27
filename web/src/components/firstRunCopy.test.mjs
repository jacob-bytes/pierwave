/**
 * 首次接入与连接令牌文案的源码级回归：
 * - onboarding 三步写明 HTTPS / Xray / Agent 安装包前置条件；
 * - 安装命令不可用时展示提示，而不是坏命令；
 * - token 长期有效、重置失效，不再出现「删除服务器重新创建」；
 * - 空状态页的实时速率提示保持中性。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function value(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const OVERVIEW = read("pages/Overview.tsx");
const SERVERS = read("pages/Servers.tsx");
const SETTINGS = read("pages/Settings.tsx");
const RESET_DIALOG = read("components/servers/ServerTokenResetDialog.tsx");

test("onboarding states the HTTPS, Xray and Agent-package prerequisites", () => {
  assert.match(OVERVIEW, /data-slot="overview-onboarding-prereqs"/);
  assert.match(OVERVIEW, /overview\.onboarding\.prereqs\.https/);
  assert.match(OVERVIEW, /overview\.onboarding\.prereqs\.xray/);
  assert.match(OVERVIEW, /overview\.onboarding\.prereqs\.agentPackage/);
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of [
      "overview.onboarding.prereqs.title",
      "overview.onboarding.prereqs.https",
      "overview.onboarding.prereqs.xray",
      "overview.onboarding.prereqs.agentPackage",
    ]) {
      assert.equal(typeof value(dict, key), "string", `${name} missing ${key}`);
    }
  }
  assert.match(
    value(zh, "overview.onboarding.prereqs.https"),
    /HTTPS.*回环/,
  );
  assert.match(
    value(en, "overview.onboarding.prereqs.https"),
    /HTTPS.*loopback/i,
  );
  assert.match(value(zh, "overview.onboarding.prereqs.xray"), /Xray/);
  assert.match(value(zh, "overview.onboarding.prereqs.agentPackage"), /PIERWAVE_AGENT_DIST/);
});

test("onboarding hides the broken install command when the base is plaintext HTTP", () => {
  assert.match(OVERVIEW, /agentInstallCommandAvailable\(publicBase\)/);
  assert.match(
    OVERVIEW,
    /data-slot="overview-onboarding-install-unavailable"/,
  );
  assert.match(
    OVERVIEW,
    /\{installAvailable \? \([\s\S]*?overview-onboarding-install-url[\s\S]*?\) : \(/,
  );
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const copy = value(dict, "overview.onboarding.install.unavailable");
    assert.equal(typeof copy, "string", `${name} missing unavailable copy`);
    assert.match(copy, /HTTPS/);
    assert.match(copy, /agent_base_url/);
  }
});

test("token copy is long-lived until reset and never tells users to delete the server", () => {
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of [
      "overview.onboarding.install.tokenNote",
      "servers.createDialog.desc",
      "servers.tokenDialog.desc",
      "servers.tokenDialog.descNoName",
      "servers.tokenReset.successDesc",
    ]) {
      const copy = value(dict, key);
      assert.equal(typeof copy, "string", `${name} missing ${key}`);
      if (name === "zh-CN") {
        assert.match(copy, /长期有效/, `${key} must say 长期有效`);
        assert.match(copy, /重置/, `${key} must mention reset`);
      } else {
        assert.match(copy, /stays valid|stays valid until/i, key);
        assert.match(copy, /reset/i, key);
      }
    }
    const warning = value(dict, "servers.tokenDialog.rootWarning");
    assert.equal(typeof warning, "string", `${name} missing rootWarning`);
    assert.match(warning, /重置|reset/i);
  }
  assert.doesNotMatch(JSON.stringify(zh), /删除服务器并重新创建/);
  assert.doesNotMatch(JSON.stringify(en), /delete the server and create it again/i);
});

test("install command notices are shown as notices, not as copyable commands", () => {
  assert.match(SERVERS, /isRunnableInstallCommand/);
  assert.match(SERVERS, /data-slot="token-install-unavailable"/);
  assert.match(RESET_DIALOG, /isRunnableInstallCommand/);
  assert.match(RESET_DIALOG, /data-slot="token-reset-install-unavailable"/);
  // 设置页示例也遵守同一道 HTTPS 门禁。
  assert.match(SETTINGS, /agentInstallCommandAvailable\(agentExampleBase\)/);
  assert.match(SETTINGS, /data-slot="settings-install-unavailable"/);
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of [
      "servers.tokenDialog.installUnavailable",
      "servers.tokenReset.installUnavailable",
      "settings.publicBase.installUnavailable",
    ]) {
      assert.equal(typeof value(dict, key), "string", `${name} missing ${key}`);
    }
  }
});

test("settings install preview explains how to replace the token placeholder", () => {
  assert.match(SETTINGS, /settings\.publicBase\.agentPreviewHint/);
  assert.match(SETTINGS, /data-slot="settings-install-token-note"/);
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const copy = value(dict, "settings.publicBase.agentPreviewHint");
    assert.equal(typeof copy, "string", `${name} missing agentPreviewHint`);
    assert.match(copy, /<token>/);
    assert.match(copy, /sudo/);
    if (name === "zh-CN") assert.match(copy, /替换/);
    else assert.match(copy, /replace/i);
  }
});

test("login page omits the admin password recovery hint", () => {
  assert.equal(value(zh, "login.hint"), undefined);
  assert.equal(value(en, "login.hint"), undefined);
  assert.doesNotMatch(read("pages/Login.tsx"), /login\.hint/);
  assert.doesNotMatch(read("pages/LoginSkeleton.tsx"), /login\.hint/);
});

test("empty status page uses neutral live-rate wording", () => {
  assert.equal(value(zh, "publicStatus.realtime.paused"), "实时速率未连接");
  assert.equal(value(en, "publicStatus.realtime.paused"), "Live rates not connected");
  assert.doesNotMatch(value(zh, "publicStatus.realtime.paused"), /暂停/);
  assert.doesNotMatch(value(en, "publicStatus.realtime.paused"), /paused/i);
});

test("login username starts empty and keeps only the admin placeholder", () => {
  const login = read("pages/Login.tsx");
  // 默认留空：登录页同时服务管理员与会员，不能预填 admin。
  assert.match(login, /const \[username, setUsername\] = useState\(""\)/);
  assert.doesNotMatch(login, /useState\("admin"\)/);
  assert.match(login, /placeholder="admin"/);
  // 空用户名时提交按钮禁用逻辑仍存在，避免空表单提交。
  assert.match(login, /disabled=\{login\.isPending \|\| !username\.trim\(\) \|\| !password\}/);
});
