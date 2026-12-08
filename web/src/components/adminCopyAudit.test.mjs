/**
 * 后台文案审计：纯解释性副标题/卡片说明删除后的防回归。
 *
 * Source-level regression guard for the admin copy audit:
 * - explanation-only page subtitles and list-card descriptions stay deleted
 *   from both dictionaries;
 * - boundary / precondition copy stays and is not accidentally reworded away;
 * - headers keep rendering the description only when one exists (no empty
 *   paragraph left behind, which would create a gap under the title).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(messages, key) {
  let node = messages;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object" || !(part in node)) {
      return false;
    }
    node = node[part];
  }
  return typeof node === "string";
}

function value(messages, key) {
  let node = messages;
  for (const part of key.split(".")) node = node[part];
  return node;
}

/** 纯解释性文案：页面副标题与列表卡说明，中英两份都必须已删除。 */
const REMOVED = [
  "overview.subtitle",
  "overview.alertsDesc",
  "servers.subtitle",
  "users.subtitle",
  "users.desc",
  "users.columnTitles.status",
  "users.columnTitles.packages",
  "users.columnTitles.trafficHint",
  "users.columnTitles.traffic",
  "subscriptions.subtitle",
  "subscriptions.desc",
  "subscriptions.formatHint",
  "packages.subtitle",
  "packages.desc",
  "certificates.subtitle",
  "events.subtitle",
  "audit.subtitle",
  "audit.desc",
  "logs.subtitle",
  "rules.subtitle",
  "settings.subtitle",
  "settings.tabs.regularDesc",
  "settings.tabs.securityDesc",
  "settings.tabs.alertsDesc",
  "settings.tabs.backupDesc",
  "settings.tabs.templatesDesc",
  "settings.tabs.subscriptionTemplatesDesc",
  "settings.tabs.certificatesDesc",
  "settings.panel.desc",
  "settings.security.desc",
  "settings.publicBase.desc",
  "settings.agentUpgrade.desc",
  "settings.publicStatus.desc",
  "settings.masterLocation.desc",
  "settings.publicContact.desc",
  "settings.updates.desc",
  "settings.userBot.desc",
  "chains.list.desc",
  "chains.detail.hint",
  "chains.form.groupsHint",
  "chains.list.emptyDesc",
  "forwards.list.emptyDesc",
  "chainTemplates.subtitle",
  "chainTemplates.desc",
];

/** 保留的边界 / 前置条件文案：删掉会让用户误判或做错事。 */
const KEPT = {
  "nodes.subtitle": ["应用配置"],
  "forwards.subtitle": ["计费", "套餐用量"],
  "chains.subtitle": ["6 跳", "延迟"],
  "nodes.desc": ["停用的节点不会被写入下发的配置"],
  "forwards.list.desc": ["与节点端口冲突时后端会拒绝保存"],
  "events.desc": ["筛选在已加载的记录内生效"],
  "forwards.relayNote": ["不验证目标地址", "可达"],
  "chains.relayNote": ["不验证下一跳"],
  "chainTemplates.emptyDesc": ["套餐"],
  "settings.apiTokens.desc": ["哈希", "一次"],
  "settings.backup.remote.desc": ["只清理本产品写入的旧文件"],
};

test("纯解释性页面副标题与卡片说明已从双语词典删除", () => {
  for (const key of REMOVED) {
    assert.equal(
      hasKey(zh, key),
      false,
      `zh-CN 仍有解释性文案 ${key}`,
    );
    assert.equal(
      hasKey(en, key),
      false,
      `en 仍有解释性文案 ${key}`,
    );
  }
});

test("边界 / 前置条件文案保留，且内容仍说清事实", () => {
  for (const [key, fragments] of Object.entries(KEPT)) {
    assert.equal(hasKey(zh, key), true, `zh-CN 缺少保留键 ${key}`);
    assert.equal(hasKey(en, key), true, `en 缺少保留键 ${key}`);
    for (const fragment of fragments) {
      assert.ok(
        value(zh, key).includes(fragment),
        `zh-CN ${key} 应保留「${fragment}」`,
      );
    }
  }
});

test("11 个后台页面：删掉的副标题不渲染，边界副标题保留", () => {
  const pages = {
    "pages/Overview.tsx": [],
    "pages/Servers.tsx": [],
    "pages/Nodes.tsx": ["nodes.subtitle"],
    "pages/Users.tsx": [],
    "pages/Subscriptions.tsx": [],
    "pages/Packages.tsx": [],
    "pages/Forwards.tsx": ["forwards.subtitle"],
    "pages/Chains.tsx": ["chains.subtitle"],
    "pages/ChainTemplates.tsx": [],
    "pages/Logs.tsx": [],
    "pages/Settings.tsx": [],
  };
  const removed = [
    "overview.subtitle",
    "servers.subtitle",
    "users.subtitle",
    "subscriptions.subtitle",
    "packages.subtitle",
    "chainTemplates.subtitle",
    "logs.subtitle",
    "settings.subtitle",
  ];
  for (const [page, kept] of Object.entries(pages)) {
    const source = read(page);
    for (const key of removed) {
      assert.ok(
        !source.includes(`"${key}"`),
        `${page} 仍在渲染已删除的 ${key}`,
      );
    }
    for (const key of kept) {
      assert.ok(
        source.includes(`"${key}"`),
        `${page} 应保留边界副标题 ${key}`,
      );
    }
  }
});

test("标题与内容间距：只在有说明时渲染说明段落，不留下空 p", () => {
  const header = read("components/common/PageHeader.tsx");
  assert.match(header, /description \? \(/);
  assert.match(header, /<p className="mt-1 text-sm leading-normal text-muted-foreground">/);
  for (const page of ["pages/Logs.tsx", "pages/Settings.tsx"]) {
    const source = read(page);
    assert.ok(
      !/<p className="mt-1 text-sm text-muted-foreground">\s*\{t\("(?:logs|settings)\.subtitle"\)\}/.test(
        source,
      ),
      `${page} 仍有空副标题段落`,
    );
  }
});
