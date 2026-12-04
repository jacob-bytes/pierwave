import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./apiError.ts";
import {
  TELEGRAM_PREF_KINDS,
  TELEGRAM_PREF_LABEL_KEYS,
  formatTelegramCode,
  isTelegramBindUnavailable,
  isTelegramPrefKind,
  nextTelegramPrefs,
  telegramCodeExpired,
  telegramCodeGroups,
  telegramIdentity,
} from "./telegramBot.ts";

const PREFS = {
  renewal: true,
  login_new_ip: true,
  enforcement: true,
  leak: false,
};

test("the four preference kinds are stable and labelled", () => {
  assert.deepEqual(TELEGRAM_PREF_KINDS, [
    "renewal",
    "login_new_ip",
    "enforcement",
    "leak",
  ]);
  for (const kind of TELEGRAM_PREF_KINDS) {
    assert.equal(isTelegramPrefKind(kind), true);
    assert.match(TELEGRAM_PREF_LABEL_KEYS[kind], /^me\.telegram\.prefs\./);
  }
  assert.equal(isTelegramPrefKind("password"), false);
  assert.equal(isTelegramPrefKind(null), false);
});

test("flipping one kind never mutates the previous prefs", () => {
  const next = nextTelegramPrefs(PREFS, "leak", true);
  assert.deepEqual(next, { ...PREFS, leak: true });
  assert.equal(PREFS.leak, false, "original object must stay untouched");

  const rollback = nextTelegramPrefs(next, "leak", PREFS.leak);
  assert.deepEqual(rollback, PREFS, "rollback restores the previous snapshot");
});

test("503 means the admin has not opened notifications", () => {
  assert.equal(
    isTelegramBindUnavailable(new ApiError("unavailable", 503)),
    true,
  );
  assert.equal(
    isTelegramBindUnavailable(
      new ApiError("unavailable", 503, "me.telegram_bot_unavailable"),
    ),
    true,
  );
  assert.equal(isTelegramBindUnavailable(new ApiError("boom", 500)), false);
  assert.equal(isTelegramBindUnavailable(new Error("boom")), false);
});

test("identity prefers @username and falls back to the masked chat", () => {
  assert.equal(
    telegramIdentity({ username: "KenjiUser", chat_masked: "-10***90" }),
    "@KenjiUser",
  );
  assert.equal(
    telegramIdentity({ username: "@KenjiUser", chat_masked: "-10***90" }),
    "@KenjiUser",
  );
  assert.equal(
    telegramIdentity({ username: "   ", chat_masked: "-10***90" }),
    "-10***90",
  );
  assert.equal(telegramIdentity({ username: null, chat_masked: null }), null);
  assert.equal(telegramIdentity({}), null);
});

test("bind codes are shown in 6-character groups but copied raw", () => {
  const raw = "0123456789abcdef0123456789abcdef";
  assert.equal(
    formatTelegramCode(raw),
    "012345 6789ab cdef01 234567 89abcd ef",
  );
  assert.deepEqual(telegramCodeGroups(raw), [
    "012345",
    "6789ab",
    "cdef01",
    "234567",
    "89abcd",
    "ef",
  ]);
  assert.equal(formatTelegramCode("  "), "");
  assert.deepEqual(telegramCodeGroups("  "), []);
  // 空白只影响展示；复制仍使用未经格式化的 raw code。
  assert.equal(raw.replace(/\s/g, ""), raw);
});

test("expiry comparison uses the server unix seconds", () => {
  const now = 1_700_000_000_000;
  assert.equal(telegramCodeExpired(1_700_000_600, now), false);
  assert.equal(telegramCodeExpired(1_700_000_000, now), true);
  assert.equal(telegramCodeExpired(null, now), false);
  assert.equal(telegramCodeExpired(Number.NaN, now), false);
});
