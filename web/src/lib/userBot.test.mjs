import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./apiError.ts";
import {
  USER_BOT_ERROR_KEYS,
  buildUserBotPatch,
  isValidUserBotUsername,
  normalizeUserBotUsername,
  userBotConfigured,
  userBotErrorInfo,
  userBotSettingsSupported,
  withBackendCode,
} from "./userBot.ts";

test("username normalization drops the @ and trims", () => {
  assert.equal(normalizeUserBotUsername("  @PierWaveUserBot  "), "PierWaveUserBot");
  assert.equal(normalizeUserBotUsername("PierWaveUserBot"), "PierWaveUserBot");
  assert.equal(normalizeUserBotUsername("   "), "");
});

test("username validation matches the backend 5-32 rule", () => {
  assert.equal(isValidUserBotUsername(""), true, "empty = auto getMe");
  assert.equal(isValidUserBotUsername("  @abcde  "), true);
  assert.equal(isValidUserBotUsername("ab"), false, "too short");
  assert.equal(isValidUserBotUsername("a".repeat(33)), false, "too long");
  assert.equal(isValidUserBotUsername("bad name"), false);
  assert.equal(isValidUserBotUsername("bad-name"), false);
  assert.equal(isValidUserBotUsername("名字名字名字"), false, "ascii only");
});

test("blank token is omitted so the saved secret survives", () => {
  const blank = buildUserBotPatch({
    user_bot_token: "   ",
    user_bot_username: " @PierWaveUserBot ",
    user_bot_enabled: true,
  });
  assert.deepEqual(blank, {
    user_bot_username: "PierWaveUserBot",
    user_bot_enabled: true,
  });
  assert.equal(Object.hasOwn(blank, "user_bot_token"), false);

  const filled = buildUserBotPatch({
    user_bot_token: " 123456:AA-token ",
    user_bot_username: "",
    user_bot_enabled: false,
  });
  assert.deepEqual(filled, {
    user_bot_token: "123456:AA-token",
    user_bot_username: "",
    user_bot_enabled: false,
  });
});

test("support detection only trusts keys the backend actually returned", () => {
  assert.equal(userBotSettingsSupported({}), false);
  assert.equal(userBotSettingsSupported({ user_bot_has_token: false }), true);
  assert.equal(userBotSettingsSupported({ user_bot_username: "" }), true);
  assert.equal(userBotSettingsSupported({ user_bot_enabled: false }), true);
  assert.equal(userBotConfigured({ user_bot_has_token: true }), true);
  assert.equal(userBotConfigured({ user_bot_has_token: false }), false);
  assert.equal(userBotConfigured({}), false);
});

test("known backend codes map to a field and an i18n key", () => {
  const token = userBotErrorInfo(
    new ApiError("bad", 400, "settings.telegram_bot_token_invalid"),
  );
  assert.deepEqual(token, {
    code: "settings.telegram_bot_token_invalid",
    field: "user_bot_token",
    messageKey: "settings.userBot.validation.token",
  });

  const username = userBotErrorInfo(
    new ApiError("bad", 400, "settings.user_bot_username_invalid"),
  );
  assert.equal(username?.field, "user_bot_username");
  assert.equal(username?.messageKey, "settings.userBot.validation.username");

  const overwrite = userBotErrorInfo(
    new ApiError("bad", 409, "settings.secret_overwrite"),
  );
  assert.equal(overwrite?.field, null);
  assert.equal(
    overwrite?.messageKey,
    "settings.userBot.validation.secretOverwrite",
  );

  assert.equal(userBotErrorInfo(new ApiError("bad", 500)), null);
  assert.equal(userBotErrorInfo(new Error("boom")), null);
  assert.equal(
    userBotErrorInfo(new ApiError("bad", 400, "settings.not_ours")),
    null,
  );
  // 每个映射键都必须是本区块里的真实文案键。
  for (const key of Object.values(USER_BOT_ERROR_KEYS)) {
    assert.match(key, /^settings\.userBot\./);
  }
});

test("the backend code is visible exactly once", () => {
  assert.equal(
    withBackendCode("用户名不合法", "settings.user_bot_username_invalid"),
    "用户名不合法 (settings.user_bot_username_invalid)",
  );
  assert.equal(withBackendCode("  用户名不合法  ", null), "用户名不合法");
  assert.equal(withBackendCode("", "settings.unknown_key"), "settings.unknown_key");
  assert.equal(withBackendCode("", ""), "");
});
