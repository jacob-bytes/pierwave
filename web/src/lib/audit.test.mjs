import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import {
  AUDIT_ACTION_KEYS,
  auditActionKey,
  auditActionLabel,
  auditActionTone,
  auditTargetKind,
  resolveAuditTarget,
  shortAuditId,
} from "./audit.ts";
import {
  AUDIT_CATEGORY_GROUPS,
  AUDIT_CATEGORY_IDS,
  auditCategoryAction,
  auditCategoryForAction,
} from "./auditCategories.ts";

const UUID = "80b918f8-6a7c-4b1d-9f02-3c5e8d7a1b64";

/**
 * 后端当前会写入的全部 action code（crates/master 的 audit::record 调用）。
 * 新增后端动作却忘了补前端词典时，这条用例会先红。
 */
const BACKEND_ACTIONS = [
  "agent.upgrade",
  "agent.upgrade.batch",
  "agent.upgrade.cancel",
  "api_token.create",
  "api_token.revoke",
  "auth.login",
  "auth.login_failed",
  "auth.logout",
  "auth.session_kick",
  "auth.sessions_kick_others",
  "backup.export",
  "backup.remote.upload",
  "backup.restore.apply",
  "backup.restore.cancel",
  "backup.restore.schedule",
  "certificate.delete",
  "certificate.upload",
  "chain.create",
  "chain.delete",
  "chain.update",
  "chain_template.create",
  "chain_template.delete",
  "chain_template.update",
  "config.apply",
  "event.cleanup",
  "forward.create",
  "forward.delete",
  "forward.update",
  "node.create",
  "node.delete",
  "node.tcping",
  "node.update",
  "outbound.create",
  "outbound.delete",
  "outbound.update",
  "package.create",
  "package.delete",
  "package.update",
  "package.store_update",
  "package_instance.batch_renew",
  "password.change",
  "order.cancel",
  "order.mark_paid",
  "order.fulfill",
  "redeem_code.create",
  "routing_rule.create",
  "routing_rule.delete",
  "routing_rule.reorder",
  "routing_rule.update",
  "rule_template.create",
  "rule_template.delete",
  "rule_template.update",
  "server.create",
  "server.delete",
  "server.token_rotated",
  "server.update",
  "settings.update",
  "settings.public_status_servers",
  "settings.reset_subscription_secret",
  "subscription_template.create",
  "subscription_template.delete",
  "subscription_template.update",
  "updates.check",
  "user.bulk_disable_over_quota",
  "user.create",
  "user.delete",
  "user.reset_account_usage",
  "user.reset_subscription",
  "user.update",
  "user_chain.create",
  "user_chain.delete",
  "user_chain.update",
  "user_forward.create",
  "user_forward.delete",
  "user_package.bind",
  "user_package.unbind",
  "user_package.update",
];

function withLocale(locale, fn) {
  setCurrentLocale(locale);
  try {
    fn();
  } finally {
    setCurrentLocale("zh-CN");
  }
}

function lookup(messages, key) {
  let node = messages;
  for (const part of key.split(".")) node = node?.[part];
  return node;
}

test("every backend action has a dictionary key in both locales", () => {
  for (const action of BACKEND_ACTIONS) {
    const key = auditActionKey(action);
    assert.ok(key, `missing audit action key: ${action}`);
    assert.equal(typeof lookup(zh, key), "string", `zh missing ${key}`);
    assert.equal(typeof lookup(en, key), "string", `en missing ${key}`);
  }
  // 词典里的键都指向 audit.action.*，避免误抄成 changes 字段。
  for (const key of Object.values(AUDIT_ACTION_KEYS)) {
    assert.match(key, /^audit\.action\./);
  }
});

test("known codes translate to readable labels", () => {
  withLocale("zh-CN", () => {
    assert.equal(auditActionLabel("chain.create"), "创建转发链");
    assert.equal(auditActionLabel("chain_template.create"), "创建链模板");
    assert.equal(auditActionLabel("api_token.revoke"), "吊销 API Token");
    assert.equal(auditActionLabel("node.tcping"), "探测节点");
    assert.equal(
      auditActionLabel("agent.upgrade.cancel"),
      "取消 Agent 升级",
    );
  });
  withLocale("en", () => {
    assert.equal(auditActionLabel("chain.create"), "Create forward chain");
    assert.equal(auditActionLabel("chain_template.create"), "Created chain template");
    assert.equal(auditActionLabel("api_token.revoke"), "Revoked API token");
    assert.equal(
      auditActionLabel("agent.upgrade.cancel"),
      "Cancel agent upgrade",
    );
  });
});

test("cancel agent upgrade is classified as a server action in the system group", () => {
  assert.equal(auditTargetKind("agent.upgrade.cancel"), "server");
  assert.equal(auditCategoryForAction("agent.upgrade.cancel"), "system");
  assert.notEqual(auditActionTone("agent.upgrade.cancel"), "warning");
});

test("unknown codes keep the raw action behind an explicit unknown tag", () => {
  assert.equal(auditActionKey("mystery.action"), null);
  withLocale("zh-CN", () => {
    assert.equal(
      auditActionLabel("mystery.action"),
      "未知动作 · mystery.action",
    );
  });
  withLocale("en", () => {
    assert.equal(
      auditActionLabel("mystery.action"),
      "Unknown action · mystery.action",
    );
  });
});

test("success actions no longer use the amber warning tone", () => {
  for (const action of [
    "auth.login",
    "settings.update",
    "rule_template.create",
    "rule_template.update",
    "rule_template.delete",
    "config.apply",
    "password.change",
    "mystery.action",
  ]) {
    assert.notEqual(
      auditActionTone(action),
      "warning",
      `${action} must not be amber`,
    );
  }
  // 删除 / 失败才是红色；普通的模板删除属于 destructive，不是 amber。
  assert.equal(auditActionTone("rule_template.delete"), "destructive");
  assert.equal(auditActionTone("chain.delete"), "destructive");
  assert.equal(auditActionTone("auth.login_failed"), "destructive");
  assert.equal(auditActionTone("api_token.revoke"), "destructive");
  // amber 只留给真正的告警动作。
  assert.equal(auditActionTone("backup.restore.apply"), "warning");
  assert.equal(auditActionTone("user.bulk_disable_over_quota"), "warning");
  assert.equal(auditActionTone("server.token_rotated"), "warning");
});

test("target kind distinguishes chain from chain template", () => {
  assert.equal(auditTargetKind("chain.create"), "chain");
  assert.equal(auditTargetKind("chain_template.create"), "chain_template");
  assert.equal(auditTargetKind("user_chain.update"), "chain");
  assert.equal(auditTargetKind("user_forward.delete"), "forward");
  assert.equal(auditTargetKind("forward.update"), "forward");
  assert.equal(auditTargetKind("node.tcping"), "node");
  assert.equal(auditTargetKind("certificate.upload"), "certificate");
  assert.equal(auditTargetKind("api_token.create"), "api_token");
  assert.equal(auditTargetKind("settings.update"), "settings");
  assert.equal(auditTargetKind("agent.upgrade"), "server");
  assert.equal(auditTargetKind("mystery.action"), null);
});

test("unresolved object falls back to a readable type + short id", () => {
  withLocale("zh-CN", () => {
    const target = resolveAuditTarget("forward.update", UUID, () => undefined);
    assert.equal(target.resolved, false);
    assert.equal(target.label, `转发 ${UUID.slice(0, 8)}`);
    assert.equal(target.title, UUID);
    // 不能把完整 UUID 直接当 label。
    assert.ok(!target.label.includes(UUID));
  });
  withLocale("en", () => {
    const target = resolveAuditTarget("chain.delete", UUID, () => undefined);
    assert.equal(target.label, `Forward chain ${UUID.slice(0, 8)}`);
  });
});

test("object names resolve from cache, then from detail", () => {
  const resolve = (kind, id) =>
    kind === "forward" && id === UUID ? "港-办公转发" : undefined;
  assert.deepEqual(resolveAuditTarget("forward.update", UUID, resolve), {
    label: "港-办公转发",
    title: UUID,
    resolved: true,
  });

  // 缓存里没有（对象已删除）时，detail 里的 name 仍然可读。
  const target = resolveAuditTarget(
    "chain_template.delete",
    UUID,
    () => undefined,
    { name: "单跳模板" },
  );
  assert.equal(target.label, "单跳模板");
  assert.equal(target.resolved, true);

  // user_package.* 的 target 是套餐实例 id，detail 里只有 package_name。
  assert.equal(
    resolveAuditTarget("user_package.bind", UUID, () => undefined, {
      package_name: "月卡",
    }).label,
    "月卡",
  );
});

test("settings target and empty target keep readable labels", () => {
  assert.deepEqual(resolveAuditTarget("settings.update", "settings", () => undefined), {
    label: "系统设置",
    resolved: true,
  });
  assert.deepEqual(resolveAuditTarget("settings.update", null, () => undefined), {
    label: "—",
    resolved: true,
  });
  // 未知动作 + 目标 id：至少只显示短 id，不铺满整列。
  assert.equal(resolveAuditTarget("mystery.action", UUID, () => undefined).label, shortAuditId(UUID));
});


test("audit categories collapse twelve tabs into four groups + all", () => {
  assert.equal(AUDIT_CATEGORY_IDS.length, 5);
  assert.deepEqual(
    AUDIT_CATEGORY_GROUPS.map((group) => group.value),
    ["all", "account", "resource", "forwarding", "system"],
  );
  assert.equal(auditCategoryAction("all"), undefined);
  assert.match(auditCategoryAction("account"), /user\./);
  assert.match(auditCategoryAction("forwarding"), /chain\./);
  // 每个非「全部」组都有前缀，否则点下去等于没筛。
  for (const group of AUDIT_CATEGORY_GROUPS) {
    if (group.value === "all") continue;
    assert.ok(group.prefixes.length > 0, `${group.value} has no prefix`);
    assert.equal(auditCategoryAction(group.value), group.prefixes.join(","));
  }
});

test("audit category labels exist in both locales", () => {
  for (const group of AUDIT_CATEGORY_GROUPS) {
    assert.equal(typeof lookup(zh, group.labelKey), "string", `zh missing ${group.labelKey}`);
    assert.equal(typeof lookup(en, group.labelKey), "string", `en missing ${group.labelKey}`);
  }
});

test("every backend audit action belongs to exactly one visible group", () => {
  const known = new Set(AUDIT_CATEGORY_GROUPS.map((group) => group.value));
  for (const action of BACKEND_ACTIONS) {
    const category = auditCategoryForAction(action);
    assert.ok(category, `action ${action} does not match any group`);
    assert.ok(known.has(category), `action ${action} got unknown group`);
    // 后端是 LIKE 'prefix%'；用 startsWith 做同一断言，避免点开组是空列表。
    const prefixes = AUDIT_CATEGORY_GROUPS.find(
      (group) => group.value === category,
    ).prefixes;
    assert.ok(
      prefixes.some((prefix) => action.startsWith(prefix)),
      `${action} is not matched by ${category}`,
    );
  }
  // 带点号的前缀必须把 user_chain / user_forward 归到转发，而不是账号。
  assert.equal(auditCategoryForAction("user_chain.create"), "forwarding");
  assert.equal(auditCategoryForAction("user_forward.delete"), "forwarding");
  assert.equal(auditCategoryForAction("chain_template.update"), "forwarding");
  assert.equal(auditCategoryForAction("user.create"), "account");
  assert.equal(auditCategoryForAction("package_instance.batch_renew"), "account");
  assert.equal(auditCategoryForAction("routing_rule.create"), "resource");
  assert.equal(auditCategoryForAction("subscription_template.create"), "system");
  assert.equal(auditCategoryForAction("mystery.action"), null);
});

test("the seven store/settings actions have localized labels", () => {
  const expected = {
    "order.cancel": ["取消订单", "Cancel order"],
    "order.mark_paid": ["订单标记已支付", "Mark order as paid"],
    "order.fulfill": ["订单开通套餐", "Activate order package"],
    "package.store_update": ["修改套餐商店设置", "Update store settings"],
    "redeem_code.create": ["生成兑换码", "Generate redeem code"],
    "settings.public_status_servers": [
      "修改公开状态页服务器",
      "Update public status servers",
    ],
    "settings.reset_subscription_secret": [
      "重置订阅密钥",
      "Reset subscription secret",
    ],
  };
  withLocale("zh-CN", () => {
    for (const [action, [zhLabel]] of Object.entries(expected)) {
      assert.equal(auditActionLabel(action), zhLabel, action);
    }
  });
  withLocale("en", () => {
    for (const [action, [, enLabel]] of Object.entries(expected)) {
      assert.equal(auditActionLabel(action), enLabel, action);
    }
  });
});
