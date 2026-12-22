import assert from "node:assert/strict";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  ALERT_COOLDOWN_MAX,
  ALERT_COOLDOWN_MIN,
  ALERT_EVENTS,
  DEFAULT_ALERT_COOLDOWN_SECS,
  DEFAULT_ALERT_EVENTS,
  alertTestOutcome,
  buildAlertSettingsPatch,
  clearWebhookPatch,
  hasConfiguredAlertChannel,
  hasWhitespaceOrControl,
  isHttpUrl,
  isTelegramIncomplete,
  maskSecret,
  normalizeAlertTestResults,
  parseAlertEvents,
  serializeAlertEvents,
  toggleAlertEvent,
  webhookFieldState,
} from "./alerts.ts";

test("defaults match the alert design", () => {
  assert.equal(DEFAULT_ALERT_COOLDOWN_SECS, 600);
  assert.equal(ALERT_COOLDOWN_MIN, 0);
  assert.equal(ALERT_COOLDOWN_MAX, 86400);
  assert.deepEqual(DEFAULT_ALERT_EVENTS, [
    "server_offline",
    "user_exhausted",
    "chain_degraded",
    "upgrade_failed",
    "backup_failed",
    "update_available",
    "login_failed",
    "login_new_ip",
    "subscription_new_client",
    "server_cpu_sustained",
    "server_conn_spike",
  ]);
  assert.deepEqual(ALERT_EVENTS, [
    "server_offline",
    "user_exhausted",
    "chain_degraded",
    "upgrade_failed",
    "backup_failed",
    "update_available",
    "login_failed",
    "login_new_ip",
    "subscription_new_client",
    "server_cpu_sustained",
    "server_conn_spike",
  ]);
});

test("the default event list has all eleven entries in ALERT_EVENTS order", () => {
  assert.equal(DEFAULT_ALERT_EVENTS.length, 11);
  assert.deepEqual(DEFAULT_ALERT_EVENTS, [...ALERT_EVENTS]);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("upgrade_failed"), true);
});

test("an old stored list does not turn upgrade_failed on by default", () => {
  // 迁移 0086 之前的默认串：10 项，没有 upgrade_failed。
  const legacy =
    "server_offline,user_exhausted,chain_degraded,backup_failed,update_available,login_failed,login_new_ip,subscription_new_client,server_cpu_sustained,server_conn_spike";
  const parsed = parseAlertEvents(legacy);
  assert.equal(parsed.includes("upgrade_failed"), false);
  assert.deepEqual(parsed, legacy.split(","));
});

test("the event list has exactly eleven entries and the login events default on", () => {
  assert.equal(ALERT_EVENTS.length, 11);
  assert.equal(new Set(ALERT_EVENTS).size, 11, "事件不能重复");
  assert.equal(
    DEFAULT_ALERT_EVENTS.includes("backup_failed"),
    true,
    "异地备份失败默认开启",
  );
  assert.equal(
    ALERT_EVENTS[ALERT_EVENTS.length - 1],
    "server_conn_spike",
  );
  // 后端新增的两个事件排在现有事件之后。
  assert.deepEqual(ALERT_EVENTS.slice(-2), [
    "server_cpu_sustained",
    "server_conn_spike",
  ]);
  assert.equal(ALERT_EVENTS.includes("update_available"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("update_available"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("login_failed"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("login_new_ip"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("subscription_new_client"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("server_cpu_sustained"), true);
  assert.equal(DEFAULT_ALERT_EVENTS.includes("server_conn_spike"), true);
  // 迁移后的旧数据（四事件）不会把新事件悄悄打开。
  assert.equal(
    parseAlertEvents(
      "server_offline,user_exhausted,chain_degraded,upgrade_failed",
    ).includes("update_available"),
    false,
  );
  assert.equal(
    parseAlertEvents(
      "server_offline,user_exhausted,chain_degraded,upgrade_failed",
    ).includes("login_failed"),
    false,
  );
  // 订阅链接外泄是新增事件，旧的非空列表也不会被悄悄打开。
  assert.equal(
    parseAlertEvents(
      "server_offline,user_exhausted,chain_degraded,upgrade_failed",
    ).includes("subscription_new_client"),
    false,
  );
  // 旧四事件数据同样不会把 CPU / 连接两个新事件悄悄打开。
  for (const event of ["server_cpu_sustained", "server_conn_spike"]) {
    assert.equal(
      parseAlertEvents(
        "server_offline,user_exhausted,chain_degraded,upgrade_failed",
      ).includes(event),
      false,
      `${event} 不能被旧列表默认打开`,
    );
  }
  // 旧的非空列表原样保留，解析结果仍是那四个事件。
  assert.deepEqual(
    parseAlertEvents(
      "server_offline,user_exhausted,chain_degraded,upgrade_failed",
    ),
    ["server_offline", "user_exhausted", "chain_degraded", "upgrade_failed"],
  );
});

test("toggleAlertEvent adds/removes events in canonical order", () => {
  const initial = ["server_offline", "chain_degraded"];
  const added = toggleAlertEvent(initial, "update_available", true);
  assert.deepEqual(added, [
    "server_offline",
    "chain_degraded",
    "update_available",
  ]);
  assert.notEqual(added, initial, "必须返回新数组，表单才会置脏");
  assert.deepEqual(initial, ["server_offline", "chain_degraded"], "不改原数组");

  assert.deepEqual(
    toggleAlertEvent(added, "update_available", false),
    ["server_offline", "chain_degraded"],
  );
  assert.deepEqual(toggleAlertEvent([], "upgrade_failed", true), [
    "upgrade_failed",
  ]);
  assert.deepEqual(toggleAlertEvent([], "upgrade_failed", false), []);
  // 未知值与重复值被丢掉，顺序按 ALERT_EVENTS 重排。
  assert.deepEqual(
    toggleAlertEvent(["update_available", "nope", "server_offline"], "update_available", true),
    ["server_offline", "update_available"],
  );
});

test("event selection survives a save and reload round trip", () => {
  // 「勾选 → 保存（序列化）→ 回显（解析）」之后勾选状态必须一致。
  const selected = toggleAlertEvent(
    ["server_offline", "update_available"],
    "update_available",
    false,
  );
  const stored = serializeAlertEvents(selected);
  assert.equal(stored, "server_offline");
  assert.deepEqual(parseAlertEvents(stored), selected);

  const all = toggleAlertEvent(ALERT_EVENTS, "update_available", true);
  assert.equal(serializeAlertEvents(all), ALERT_EVENTS.join(","));
  assert.deepEqual(parseAlertEvents(serializeAlertEvents(all)), all);
});

test("the new server events toggle and serialize after the existing ones", () => {
  const cpu = toggleAlertEvent([], "server_cpu_sustained", true);
  assert.deepEqual(cpu, ["server_cpu_sustained"]);

  const spike = toggleAlertEvent(cpu, "server_conn_spike", true);
  assert.deepEqual(spike, ["server_cpu_sustained", "server_conn_spike"]);
  assert.equal(
    serializeAlertEvents(spike),
    "server_cpu_sustained,server_conn_spike",
  );
  // 保存 → 回显后勾选状态与顺序不变。
  assert.deepEqual(parseAlertEvents(serializeAlertEvents(spike)), spike);

  assert.deepEqual(
    toggleAlertEvent(spike, "server_cpu_sustained", false),
    ["server_conn_spike"],
  );
  // 全部 11 项序列化后与契约顺序完全一致。
  assert.equal(serializeAlertEvents(ALERT_EVENTS), ALERT_EVENTS.join(","));
  assert.equal(
    serializeAlertEvents(ALERT_EVENTS),
    "server_offline,user_exhausted,chain_degraded,upgrade_failed,backup_failed,update_available,login_failed,login_new_ip,subscription_new_client,server_cpu_sustained,server_conn_spike",
  );
});

test("parseAlertEvents treats a missing key as defaults and empty string as none", () => {
  assert.deepEqual(parseAlertEvents(null), [...DEFAULT_ALERT_EVENTS]);
  assert.deepEqual(parseAlertEvents(undefined), [...DEFAULT_ALERT_EVENTS]);
  assert.deepEqual(parseAlertEvents(""), []);
  assert.deepEqual(parseAlertEvents("   "), []);
});

test("parseAlertEvents ignores unknown values, dedupes and keeps canonical order", () => {
  assert.deepEqual(
    parseAlertEvents("upgrade_failed, chain_degraded ,server_offline"),
    ["server_offline", "chain_degraded", "upgrade_failed"],
  );
  assert.deepEqual(
    parseAlertEvents("server_offline,server_offline,nope,UPGRADE_FAILED"),
    ["server_offline"],
  );
});

test("serializeAlertEvents writes the canonical comma-separated form", () => {
  assert.equal(
    serializeAlertEvents([
      "upgrade_failed",
      "server_offline",
      "upgrade_failed",
      "unknown",
    ]),
    "server_offline,upgrade_failed",
  );
  assert.equal(serializeAlertEvents([]), "");
  assert.equal(
    serializeAlertEvents(["chain_degraded", "user_exhausted"]),
    "user_exhausted,chain_degraded",
  );
});

test("parse/serialize round-trips every non-empty subset", () => {
  for (let mask = 1; mask < 1 << ALERT_EVENTS.length; mask += 1) {
    const selected = ALERT_EVENTS.filter((_, index) => mask & (1 << index));
    assert.deepEqual(parseAlertEvents(serializeAlertEvents(selected)), selected);
  }
});

test("isHttpUrl accepts only absolute https URLs", () => {
  assert.equal(isHttpUrl("https://example.com/hooks/pierwave"), true);
  assert.equal(isHttpUrl("HTTPS://Example.com:8443/hook?a=1"), true);
  assert.equal(isHttpUrl("  https://example.com  "), true);
  assert.equal(isHttpUrl("http://example.com"), false);
  assert.equal(isHttpUrl("http://127.0.0.1:8787/hook"), false);
});

test("isHttpUrl rejects plaintext http, other schemes, relative paths and malformed input", () => {
  assert.equal(isHttpUrl(""), false);
  assert.equal(isHttpUrl("   "), false);
  assert.equal(isHttpUrl("example.com/hook"), false);
  assert.equal(isHttpUrl("//example.com/hook"), false);
  assert.equal(isHttpUrl("ftp://example.com"), false);
  assert.equal(isHttpUrl("javascript:alert(1)"), false);
  assert.equal(isHttpUrl("http://"), false);
  assert.equal(isHttpUrl("https:// example.com"), false);
  assert.equal(isHttpUrl("https://example.com:bad"), false);
});

test("maskSecret never exposes the full saved value", () => {
  assert.equal(maskSecret(""), "");
  assert.equal(maskSecret("   "), "");
  assert.equal(maskSecret("12345678"), "••••••••");
  assert.equal(maskSecret("short"), "•••••");

  const token = "123456789:AAHfake-token-value-0123456789";
  const masked = maskSecret(token);
  assert.ok(masked.endsWith("6789"));
  assert.ok(masked.startsWith("••••••••"));
  assert.equal(masked.includes(token), false);
  assert.equal(masked.length, 12);
});

test("maskSecret keeps an already masked value untouched", () => {
  assert.equal(maskSecret("••••••••6789"), "••••••••6789");
});

test("hasConfiguredAlertChannel requires a complete Telegram pair or a webhook", () => {
  assert.equal(
    hasConfiguredAlertChannel({
      telegramBotToken: "123:abc",
      telegramChatId: "-100123",
    }),
    true,
  );
  assert.equal(
    hasConfiguredAlertChannel({ telegramBotToken: "123:abc" }),
    false,
  );
  assert.equal(
    hasConfiguredAlertChannel({ telegramChatId: "-100123" }),
    false,
  );
  assert.equal(
    hasConfiguredAlertChannel({ webhookUrl: "https://example.com/hook" }),
    true,
  );
  assert.equal(
    hasConfiguredAlertChannel({ webhookUrl: "   " }),
    false,
  );
  assert.equal(hasConfiguredAlertChannel({}), false);
});

test("a saved-but-masked telegram token counts as configured", () => {
  // 后端不再回显 token，只返回 telegram_bot_has_token；前端必须据此判断已保存。
  assert.equal(
    hasConfiguredAlertChannel({
      telegramBotTokenSaved: true,
      telegramChatId: "-100123",
    }),
    true,
  );
  assert.equal(
    hasConfiguredAlertChannel({ telegramBotTokenSaved: true }),
    false,
  );
  assert.equal(
    isTelegramIncomplete({
      telegramBotTokenSaved: true,
      telegramChatId: "-100123",
    }),
    false,
  );
  assert.equal(isTelegramIncomplete({ telegramBotTokenSaved: true }), true);
});

test("isTelegramIncomplete flags exactly one filled field", () => {
  assert.equal(
    isTelegramIncomplete({ telegramBotToken: "123:abc" }),
    true,
  );
  assert.equal(
    isTelegramIncomplete({ telegramChatId: "-100123" }),
    true,
  );
  assert.equal(
    isTelegramIncomplete({
      telegramBotToken: "123:abc",
      telegramChatId: "-100123",
    }),
    false,
  );
  assert.equal(isTelegramIncomplete({}), false);
});

test("hasWhitespaceOrControl matches the backend's whitespace/control rule", () => {
  assert.equal(hasWhitespaceOrControl("123456:ABC-_x"), false);
  assert.equal(hasWhitespaceOrControl("@channel_name"), false);
  assert.equal(hasWhitespaceOrControl(""), false);
  assert.equal(hasWhitespaceOrControl("123 456"), true);
  assert.equal(hasWhitespaceOrControl("123\t456"), true);
  assert.equal(hasWhitespaceOrControl("123\n456"), true);
  assert.equal(hasWhitespaceOrControl("123\u0000456"), true);
  assert.equal(hasWhitespaceOrControl("123\u007f456"), true);
  assert.equal(hasWhitespaceOrControl("123\u009f456"), true);
});

test("normalizeAlertTestResults sorts known channels and keeps unknown ones", () => {
  const results = normalizeAlertTestResults({
    results: [
      { channel: "webhook", ok: false, error: " 500 " },
      { channel: "sms", ok: true, error: "" },
      { channel: "telegram", ok: true, error: "" },
    ],
  });

  assert.deepEqual(results, [
    { channel: "telegram", ok: true, error: "" },
    { channel: "webhook", ok: false, error: "500" },
    { channel: "sms", ok: true, error: "" },
  ]);
});

test("normalizeAlertTestResults falls back on malformed payloads", () => {
  assert.deepEqual(normalizeAlertTestResults(null), []);
  assert.deepEqual(normalizeAlertTestResults({}), []);
  assert.deepEqual(normalizeAlertTestResults({ results: "nope" }), []);
  assert.deepEqual(
    normalizeAlertTestResults({
      results: [
        null,
        "telegram",
        { channel: "", ok: true },
        { channel: "telegram", ok: "true", error: 42 },
        { channel: "telegram", ok: true, error: "first" },
      ],
    }),
    [{ channel: "telegram", ok: false, error: "" }],
  );
});

test("alertTestOutcome distinguishes empty, ok, partial and failed", () => {
  assert.equal(alertTestOutcome([]), "empty");
  assert.equal(
    alertTestOutcome([{ channel: "telegram", ok: true, error: "" }]),
    "ok",
  );
  assert.equal(
    alertTestOutcome([
      { channel: "telegram", ok: true, error: "" },
      { channel: "webhook", ok: false, error: "timeout" },
    ]),
    "partial",
  );
  assert.equal(
    alertTestOutcome([
      { channel: "telegram", ok: false, error: "401" },
      { channel: "webhook", ok: false, error: "timeout" },
    ]),
    "failed",
  );
});

test("every alert event has a label and description in both locales", () => {
  const pick = (dictionary, path) =>
    path.split(".").reduce((node, part) => node?.[part], dictionary);

  for (const event of ALERT_EVENTS) {
    assert.equal(
      typeof pick(zh.settings.alerts.events, event),
      "string",
      `zh ${event}`,
    );
    assert.equal(
      typeof pick(en.settings.alerts.events, event),
      "string",
      `en ${event}`,
    );
    assert.equal(
      typeof pick(zh.settings.alerts.events, `${event}Desc`),
      "string",
      `zh ${event}Desc`,
    );
    assert.equal(
      typeof pick(en.settings.alerts.events, `${event}Desc`),
      "string",
      `en ${event}Desc`,
    );
  }
});

test("the new server events use the agreed bilingual copy", () => {
  assert.equal(zh.settings.alerts.events.server_cpu_sustained, "CPU 持续高");
  assert.ok(
    zh.settings.alerts.events.server_cpu_sustainedDesc.includes(
      "CPU 持续 10 分钟以上超过 90%",
    ),
  );
  assert.equal(zh.settings.alerts.events.server_conn_spike, "连接暴涨");
  assert.ok(
    zh.settings.alerts.events.server_conn_spikeDesc.includes(
      "连接数达到基线的 3 倍并持续 3 分钟",
    ),
  );

  assert.equal(
    en.settings.alerts.events.server_cpu_sustained,
    "Sustained high CPU",
  );
  assert.ok(en.settings.alerts.events.server_cpu_sustainedDesc.includes("90%"));
  assert.equal(en.settings.alerts.events.server_conn_spike, "Connection spike");
  assert.ok(en.settings.alerts.events.server_conn_spikeDesc.includes("3×"));
});

test("notification labels are renamed in both locales", () => {
  assert.equal(zh.settings.tabs.alerts, "通知");
  assert.equal(en.settings.tabs.alerts, "Notifications");
  assert.equal(zh.settings.alerts.events.title, "事件");
  assert.equal(en.settings.alerts.events.title, "Events");
  assert.equal(zh.settings.alerts.events.update_available, "发现新版本");
  assert.equal(en.settings.alerts.events.update_available, "New release");
  // 常规页「版本更新」卡不再有通知开关，旧文案随字段一起删除。
  assert.equal("notify" in zh.settings.updates, false);
  assert.equal("notify" in en.settings.updates, false);
});

test("the masked telegram token copy exists in both locales", () => {
  for (const dictionary of [zh, en]) {
    assert.equal(
      typeof dictionary.settings.alerts.telegram.savedHint,
      "string",
    );
    assert.equal(
      typeof dictionary.settings.alerts.telegram.savedPlaceholder,
      "string",
    );
  }
  assert.ok(
    zh.settings.alerts.telegram.savedHint.includes("留空"),
    "中文提示要说明留空不改",
  );
  assert.ok(
    en.settings.alerts.telegram.savedHint.toLowerCase().includes("blank"),
    "英文提示要说明留空不改",
  );
});

// ---------------------------------------------------------------------------
// B13：Webhook 不再回显；has_url 决定状态提示，留空不改，null 才清空
// ---------------------------------------------------------------------------

test("webhook_has_url drives the saved state and the configured channel", () => {
  assert.equal(webhookFieldState({ webhookHasUrl: true }), "saved");
  assert.equal(webhookFieldState({ webhookHasUrl: false }), "empty");
  assert.equal(webhookFieldState({}), "empty", "旧后端没有 has_url 时按未配置");
  assert.equal(
    webhookFieldState({ webhookUrl: "https://example.com/hook" }),
    "saved",
    "旧后端仍回显地址时也要认已配置",
  );

  assert.equal(hasConfiguredAlertChannel({ webhookHasUrl: true }), true);
  assert.equal(
    hasConfiguredAlertChannel({ webhookHasUrl: false, webhookUrl: "" }),
    false,
  );
  // 已保存的 Webhook 参与「能不能发测试」的判断，与 Telegram 的 has_token 对齐。
  assert.equal(
    hasConfiguredAlertChannel({
      webhookHasUrl: true,
      telegramBotTokenSaved: false,
    }),
    true,
  );
});

test("a legacy invalid webhook is not considered a usable alert channel", () => {
  assert.equal(
    hasConfiguredAlertChannel({ webhookHasUrl: true, webhookInvalid: true }),
    false,
    "旧 http 地址存在但无效：不能声称已配置可用",
  );
  assert.equal(
    hasConfiguredAlertChannel({
      webhookHasUrl: true,
      webhookInvalid: true,
      telegramBotTokenSaved: true,
      telegramChatId: "-100123",
    }),
    true,
    "Telegram 渠道仍然可用",
  );
  assert.ok(zh.settings.alerts.webhook.invalidHint.includes("{url}"));
  assert.ok(en.settings.alerts.webhook.invalidHint.includes("https://"));
});

test("the webhook saved copy exists in both locales", () => {
  for (const dictionary of [zh, en]) {
    for (const key of [
      "savedHint",
      "savedPlaceholder",
      "clear",
      "clearTitle",
      "clearDesc",
      "clearConfirm",
      "clearing",
      "cleared",
      "clearError",
    ]) {
      assert.equal(
        typeof dictionary.settings.alerts.webhook[key],
        "string",
        key,
      );
    }
  }
  assert.ok(
    zh.settings.alerts.webhook.savedHint.includes("留空"),
    "中文提示要说明留空不修改",
  );
  assert.ok(
    en.settings.alerts.webhook.savedHint.toLowerCase().includes("blank"),
    "英文提示要说明留空不修改",
  );
  assert.ok(
    zh.settings.alerts.webhook.savedPlaceholder.includes("留空"),
    "placeholder 要说明留空保持现有地址",
  );
});

test("saving with a blank webhook omits the field instead of clearing it", () => {
  const base = {
    telegram_bot_token: "123:abc",
    telegram_chat_id: "-100123",
    alert_events: ["server_offline"],
    alert_cooldown_secs: "600",
  };

  for (const webhook_url of ["", "   "]) {
    const payload = buildAlertSettingsPatch({ ...base, webhook_url });
    assert.equal(
      Object.hasOwn(payload, "webhook_url"),
      false,
      "留空必须不传 webhook_url（空串也是「不改动」）",
    );
    assert.equal(payload.webhook_url, undefined);
  }

  const filled = buildAlertSettingsPatch({
    ...base,
    webhook_url: "  https://example.com/hook  ",
  });
  assert.equal(filled.webhook_url, "https://example.com/hook");
  assert.equal(filled.alert_events, "server_offline");
  assert.equal(filled.alert_cooldown_secs, 600);
});

test("clearing the webhook is an explicit null PATCH", () => {
  assert.deepEqual(clearWebhookPatch(), { webhook_url: null });
  const payload = clearWebhookPatch();
  assert.equal(
    payload.webhook_url,
    null,
    "只有显式 null 才表示清空，空串会保留原地址",
  );
});
