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

test("per-kind optimistic rollback keeps other concurrent toggles intact", () => {
  // 同时切换 renewal=false 与 leak=true；两类请求各自失败 / 成功时只回滚
  // 或合并自己那一类，不能被整份旧快照覆盖掉对方的改动。
  let prefs = { renewal: true, login_new_ip: true, enforcement: true, leak: false };
  const renewalPrevious = prefs.renewal;
  prefs = nextTelegramPrefs(prefs, "renewal", false); // A 乐观
  const leakPrevious = prefs.leak;
  prefs = nextTelegramPrefs(prefs, "leak", true); // B 乐观

  // A 失败：只恢复 renewal，B 的 leak=true 保留。
  prefs = nextTelegramPrefs(prefs, "renewal", renewalPrevious);
  assert.deepEqual(prefs, {
    renewal: true,
    login_new_ip: true,
    enforcement: true,
    leak: true,
  });

  // B 成功：只合并 leak 的权威值；renewal 保持 A 回滚后的值。
  prefs = nextTelegramPrefs(prefs, "leak", true);
  assert.equal(prefs.leak, true);
  assert.equal(prefs.renewal, true);

  // 反向：A 成功、B 失败，只恢复 B 的 leak=false，保留 A 的 renewal=false。
  let second = { renewal: true, login_new_ip: true, enforcement: true, leak: false };
  second = nextTelegramPrefs(second, "renewal", false);
  second = nextTelegramPrefs(second, "leak", true);
  second = nextTelegramPrefs(second, "renewal", false); // A 成功合并权威值
  second = nextTelegramPrefs(second, "leak", leakPrevious); // B 回滚
  assert.deepEqual(second, {
    renewal: false,
    login_new_ip: true,
    enforcement: true,
    leak: false,
  });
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
