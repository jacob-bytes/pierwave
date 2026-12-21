import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import { enforcementEventMessage } from "../lib/meEvents.ts";
import {
  BUILTIN_DEFAULT_RULE_TEMPLATE_DESCRIPTION,
  BUILTIN_DEFAULT_RULE_TEMPLATE_ID,
  BUILTIN_DEFAULT_RULE_TEMPLATE_NAME,
  isBuiltinDefaultRuleTemplate,
  ruleTemplateDisplayDescription,
  ruleTemplateDisplayName,
  subscriptionRuleTemplateName,
} from "../lib/builtinRuleTemplate.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function readRepo(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../../../${relative}`, import.meta.url)),
    "utf8",
  );
}

function lookup(messages, key) {
  let node = messages;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = node[part];
  }
  return typeof node === "string" ? node : undefined;
}

function translateWith(messages) {
  return (key, values) => {
    const template = lookup(messages, key) ?? key;
    if (!values) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      values[name] === undefined ? match : String(values[name]),
    );
  };
}

const removedEvent = {
  id: "evt-1",
  kind: "removed",
  user_id: "u-1",
  username: "alice",
  server_id: "s-1",
  server_name: "hk-1",
  reason: "expired,exhausted",
  message: "用户 alice 因套餐已到期、额度用尽，已从服务器 hk-1 的配置中移除",
  created_at: 1_700_000_000,
};

const restoredEvent = {
  ...removedEvent,
  id: "evt-2",
  kind: "restored",
  username: "bob",
  server_name: "jp-1",
  reason: "recovered",
  message: "用户 bob 因套餐恢复可用，已加入服务器 jp-1 的配置",
};

test("enforcement events render localized messages from structured fields", () => {
  const zhText = translateWith(zh);
  const enText = translateWith(en);
  assert.equal(enforcementEventMessage(removedEvent, zhText), removedEvent.message);
  assert.equal(enforcementEventMessage(restoredEvent, zhText), restoredEvent.message);

  const enRemoved = enforcementEventMessage(removedEvent, enText);
  const enRestored = enforcementEventMessage(restoredEvent, enText);
  assert.match(enRemoved, /alice/);
  assert.match(enRemoved, /hk-1/);
  assert.match(enRemoved, /expired/i);
  assert.match(enRemoved, /exhausted/i);
  assert.match(enRestored, /bob/);
  assert.match(enRestored, /jp-1/);
  assert.match(enRestored, /available again/i);
  // 英文界面不能混排中文。
  assert.doesNotMatch(enRemoved, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enRestored, /[\u4e00-\u9fff]/);
  // 未知原因码保留原样，未知 kind 回落后端 message（旧/未来事件兼容）。
  assert.match(
    enforcementEventMessage({ ...removedEvent, reason: "paused" }, enText),
    /paused/,
  );
  assert.equal(
    enforcementEventMessage({ ...removedEvent, kind: "future-kind" }, enText),
    removedEvent.message,
  );
  assert.equal(zh.events.message.removed, removedEvent.message.replace("套餐已到期、额度用尽", "{reason}").replace("alice", "{username}").replace("hk-1", "{server}"));
  assert.ok(en.events.message.removed.length > 0);
  assert.ok(en.events.message.restored.length > 0);
});

test("events panel renders the localized message instead of the stored Chinese message", () => {
  const panel = read("components/logs/EventsPanel.tsx");
  assert.match(panel, /enforcementEventMessage\(event, t\)/);
  assert.doesNotMatch(panel, /\{event\.message\}/);
  const meEvents = read("lib/meEvents.ts");
  assert.match(meEvents, /events\.message\.removed/);
  assert.match(meEvents, /events\.message\.restored/);
  assert.match(meEvents, /EVENT_MESSAGE_KEYS\[event\.kind\]/);
});

test("overview series uses real weighted traffic and labels the old-controller fallback", () => {
  const api = read("lib/api.ts");
  assert.match(api, /export interface OverviewSeriesPoint[\s\S]{0,500}weighted\?: number/);
  const view = read("components/overview/TrafficView.tsx");
  assert.match(view, /point\.weighted/);
  assert.doesNotMatch(view, /weighted:\s*point\.uplink\s*\+\s*point\.downlink/);
  assert.match(view, /data-traffic-weighted-fallback/);
  assert.match(view, /overview\.trafficWeightedFallback/);
  assert.equal(typeof zh.overview.trafficWeightedFallback, "string");
  assert.equal(typeof en.overview.trafficWeightedFallback, "string");
  assert.match(zh.overview.trafficWeightedFallback, /原始流量/);
  assert.match(en.overview.trafficWeightedFallback, /raw traffic/i);

  const repo = readRepo("crates/domain/src/repo.rs");
  assert.match(repo, /pub struct SeriesPoint[\s\S]{0,500}pub weighted: i64/);
  // 全站与筛选两条路径都 SELECT SUM(weighted)。
  const weightedSums = repo.match(/COALESCE\(SUM\(weighted\), 0\)/g) ?? [];
  assert.ok(weightedSums.length >= 2);
  assert.match(repo, /COALESCE\(SUM\(weighted\), 0\)\n\s+FROM traffic_daily_rollup/);
  const overview = readRepo("crates/master/src/routes/overview.rs");
  assert.match(overview, /overview_series_carries_real_weighted_traffic_for_all_and_scoped_requests/);
});

test("built-in default rule template is localized in both languages, custom templates unchanged", () => {
  const builtin = {
    id: BUILTIN_DEFAULT_RULE_TEMPLATE_ID,
    name: BUILTIN_DEFAULT_RULE_TEMPLATE_NAME,
    description: BUILTIN_DEFAULT_RULE_TEMPLATE_DESCRIPTION,
  };
  assert.equal(isBuiltinDefaultRuleTemplate(builtin), true);
  assert.equal(ruleTemplateDisplayName(builtin, translateWith(en)), "Default");
  assert.equal(
    ruleTemplateDisplayDescription(builtin, translateWith(en)),
    en.rules.builtinDefaultDescription,
  );
  assert.equal(ruleTemplateDisplayName(builtin, translateWith(zh)), "默认");
  assert.equal(
    ruleTemplateDisplayDescription(builtin, translateWith(zh)),
    "大陆直连，其余走代理",
  );
  assert.match(en.rules.builtinDefaultDescription, /Mainland China/);
  assert.doesNotMatch(en.rules.builtinDefaultName, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(en.rules.builtinDefaultDescription, /[\u4e00-\u9fff]/);

  const custom = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "My rules",
    description: "custom description",
  };
  assert.equal(ruleTemplateDisplayName(custom, translateWith(en)), "My rules");
  assert.equal(
    ruleTemplateDisplayDescription(custom, translateWith(en)),
    "custom description",
  );

  // 管理员改过内置模板：按自定义模板原样显示，不回退成 “Default”。
  const edited = { ...builtin, name: "My default", description: "my desc" };
  assert.equal(isBuiltinDefaultRuleTemplate(edited), false);
  assert.equal(ruleTemplateDisplayName(edited, translateWith(en)), "My default");
  assert.equal(ruleTemplateDisplayDescription(edited, translateWith(en)), "my desc");

  // 订阅管理列表行只带 id + 生效名称：内置默认也要本地化。
  assert.equal(
    subscriptionRuleTemplateName(
      { rule_template_id: BUILTIN_DEFAULT_RULE_TEMPLATE_ID, rule_template_name: "默认" },
      translateWith(en),
    ),
    "Default",
  );
  assert.equal(
    subscriptionRuleTemplateName(
      { rule_template_id: BUILTIN_DEFAULT_RULE_TEMPLATE_ID, rule_template_name: "用户模板" },
      translateWith(en),
    ),
    "用户模板",
  );
  assert.equal(
    subscriptionRuleTemplateName({ rule_template_id: null, rule_template_name: null }, translateWith(en)),
    "",
  );
});

test("every rule-template display site uses the localization helpers", () => {
  const panel = read("components/settings/RuleTemplatesPanel.tsx");
  assert.match(panel, /ruleTemplateDisplayName\(item, t\)/);
  assert.match(panel, /ruleTemplateDisplayDescription\(/);
  const select = read("components/subscriptions/RuleTemplateSelect.tsx");
  assert.match(select, /ruleTemplateDisplayName\(item, t\)/);
  assert.match(select, /ruleTemplateDisplayName\(selected, t\)/);
  assert.match(select, /ruleTemplateDisplayDescription\(item, t\)/);
  const binding = read("components/rules/RuleTemplateBindingField.tsx");
  assert.match(binding, /ruleTemplateDisplayName\(item, t\)/);
  const sheet = read("components/users/UserSubscriptionSheet.tsx");
  assert.match(sheet, /subscriptionRuleTemplateName\(row, t\)/);
  const form = read("components/rules/RuleTemplateFormDialog.tsx");
  assert.match(form, /isBuiltinDefaultRuleTemplate\(template\)/);
  assert.match(form, /ruleTemplateDisplayName\(template, translate\)/);
  assert.match(form, /keepStoredName/);
  assert.match(form, /dirtyFields\.name/);
  const dialog = read("components/rules/DeleteRuleTemplateDialog.tsx");
  assert.match(dialog, /ruleTemplateDisplayName\(template, t\)/);
  const audit = read("components/logs/AuditPanel.tsx");
  assert.match(audit, /ruleTemplateDisplayName\(item, translate\)/);
});
