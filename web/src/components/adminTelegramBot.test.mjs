import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import {
  adminBotSettingsSupported,
  buildAlertSettingsPatch,
  parseTelegramAdminChatIds,
  TELEGRAM_ADMIN_CHAT_IDS_MAX,
} from "../lib/alerts.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("admin command bot copy exists in both locales without duplicating the token field", () => {
  for (const dictionary of [zh, en]) {
    const copy = dictionary.settings.alerts.adminBot;
    for (const key of [
      "title",
      "desc",
      "enabled",
      "enabledHint",
      "chatIds",
      "chatIdsHint",
      "chatIdsPlaceholder",
      "incomplete",
      "unsupported",
    ]) {
      assert.equal(typeof copy[key], "string", key);
      assert.ok(copy[key].length > 0, key);
    }
    assert.match(copy.desc, /Token/i);
    assert.match(copy.chatIdsHint, /逗号|换行|comma|new line/i);
    for (const key of ["tooLong", "idTooLong", "invalid", "tooMany"]) {
      assert.equal(typeof copy.validation[key], "string", key);
    }
  }
  const alertsCard = read("components/settings/AlertsCard.tsx");
  // 复用告警组已有的 telegram_bot_token 字段，不新建第二个 token 输入框。
  assert.equal((alertsCard.match(/name="telegram_bot_token"|register\("telegram_bot_token"\)/g) ?? []).length, 1);
  assert.match(alertsCard, /form\.register\("telegram_admin_chat_ids"\)/);
  assert.match(alertsCard, /setValue\("telegram_bot_enabled"/);
  assert.match(alertsCard, /<Textarea[\s\S]*telegram_admin_chat_ids/);
  assert.match(alertsCard, /<Switch[\s\S]*telegram_bot_enabled/);
  assert.match(alertsCard, /adminBotSettingsSupported\(initial\)/);
  assert.match(alertsCard, /adminBotSupported/);
  assert.match(alertsCard, /telegram_admin_chat_ids: items\.telegram_admin_chat_ids \?\? ""/);
  assert.match(alertsCard, /telegram_bot_enabled: items\.telegram_bot_enabled === true/);
});

test("admin bot settings are part of the Settings contract and the saved payload", () => {
  const api = read("lib/api.ts");
  assert.match(api, /telegram_admin_chat_ids\?: string \| null/);
  assert.match(api, /telegram_bot_enabled\?: boolean \| null/);
  const schema = read("lib/alertsSchema.ts");
  assert.match(schema, /telegram_admin_chat_ids: z/);
  assert.match(schema, /telegram_bot_enabled: z\.boolean\(\)/);
  assert.match(schema, /parseTelegramAdminChatIds\(value\)/);

  const values = {
    telegram_bot_token: "123:abc",
    telegram_chat_id: "-100123",
    webhook_url: "",
    alert_events: ["server_offline"],
    alert_cooldown_secs: "600",
    user_bot_token: "",
    user_bot_username: "",
    user_bot_enabled: false,
    telegram_admin_chat_ids: " 42,\n -100123\r\n42, ",
    telegram_bot_enabled: true,
  };
  const payload = buildAlertSettingsPatch(values, { adminBotSupported: true });
  assert.equal(payload.telegram_admin_chat_ids, "42,-100123");
  assert.equal(payload.telegram_bot_enabled, true);

  // 旧后端不返回这两个键：整单不提交它们，避免 unknown_key 拒绝保存。
  const legacy = buildAlertSettingsPatch(values, { adminBotSupported: false });
  assert.equal(Object.hasOwn(legacy, "telegram_admin_chat_ids"), false);
  assert.equal(Object.hasOwn(legacy, "telegram_bot_enabled"), false);
  assert.equal(adminBotSettingsSupported({ telegram_bot_enabled: false }), true);
  assert.equal(adminBotSettingsSupported({}), false);
});

test("chat id parsing matches the backend: comma/newline, trim, dedupe, limits", () => {
  assert.deepEqual(parseTelegramAdminChatIds(" 42,\n -100123\r\n42, "), {
    ok: true,
    ids: ["42", "-100123"],
    value: "42,-100123",
  });
  assert.deepEqual(parseTelegramAdminChatIds(""), {
    ok: true,
    ids: [],
    value: "",
  });
  assert.deepEqual(parseTelegramAdminChatIds("1\n\n2\r\n1").value, "1,2");

  const tooMany = Array.from({ length: TELEGRAM_ADMIN_CHAT_IDS_MAX + 1 }, (_, i) =>
    String(i + 1),
  ).join("\n");
  assert.equal(parseTelegramAdminChatIds(tooMany).error, "tooMany");
  assert.equal(parseTelegramAdminChatIds("1 2,3").error, "invalid");
  assert.equal(parseTelegramAdminChatIds("x".repeat(129)).error, "idTooLong");
  assert.equal(parseTelegramAdminChatIds("x".repeat(513)).error, "tooLong");
});
