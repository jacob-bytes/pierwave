import assert from "node:assert/strict";
import test from "node:test";
import {
  ANNOUNCEMENT_DISMISS_STORAGE_KEY,
  announcementRevision,
  characterCount,
  dismissAnnouncementRevision,
  isAnnouncementDismissed,
  isValidAnnouncementInput,
  isValidContactEmailInput,
  isValidContactNoteInput,
  isValidContactUrlInput,
  isValidTelegramInput,
  normalizeAnnouncement,
  normalizeAnnouncementTimestamp,
  normalizeContactEmail,
  normalizeContactUrl,
  normalizeSiteContact,
  normalizeTelegramUsername,
  publicContactErrorField,
  readDismissedAnnouncementRevision,
  telegramSettingValue,
} from "./publicSite.ts";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

// ---------------------------------------------------------------------------
// 联系方式归一化
// ---------------------------------------------------------------------------
test("Telegram usernames accept @ and t.me forms, reject invalid ones", () => {
  for (const raw of ["pierwave", "@pierwave", "https://t.me/pierwave", "t.me/pierwave/"]) {
    assert.equal(normalizeTelegramUsername(raw), "pierwave", raw);
  }
  // 5–32 位；后端同样按这个范围校验。
  assert.equal(normalizeTelegramUsername("abcde"), "abcde");
  assert.equal(normalizeTelegramUsername("a".repeat(32)), "a".repeat(32));
  for (const raw of [
    "",
    "   ",
    "abcd",
    "a".repeat(33),
    "pier wave",
    "pier-wave",
    "https://example.com/pierwave",
    "@",
  ]) {
    assert.equal(normalizeTelegramUsername(raw), null, JSON.stringify(raw));
  }
  assert.equal(isValidTelegramInput(""), true);
  assert.equal(isValidTelegramInput("@pierwave"), true);
  assert.equal(isValidTelegramInput("no"), false);
  // 提交前统一成后端接受的 @name；裸用户名 / t.me 链接也都能落成标准形式。
  assert.equal(telegramSettingValue("pierwave"), "@pierwave");
  assert.equal(telegramSettingValue(" @pierwave "), "@pierwave");
  assert.equal(telegramSettingValue("https://t.me/pierwave"), "@pierwave");
  assert.equal(telegramSettingValue("bad"), "");
});

test("emails accept a simple local@domain.tld and reject malformed values", () => {
  assert.equal(normalizeContactEmail(" support@example.com "), "support@example.com");
  assert.equal(normalizeContactEmail("a.b+tag@sub.example.co"), "a.b+tag@sub.example.co");
  for (const raw of [
    "",
    "support",
    "support@",
    "@example.com",
    "a@b",
    "a b@example.com",
    "a@example",
    "a..b@example.com",
    ".a@example.com",
    "a.@example.com",
    "a@-example.com",
    "a@example..com",
    "a@example-.com",
    "a@exa_mple.com",
  ]) {
    assert.equal(normalizeContactEmail(raw), null, JSON.stringify(raw));
  }
  assert.equal(isValidContactEmailInput(""), true);
  assert.equal(isValidContactEmailInput("support@example.com"), true);
  assert.equal(isValidContactEmailInput("not-an-email"), false);
});

test("contact URLs require https with a host but allow paths and queries", () => {
  assert.deepEqual(normalizeContactUrl("https://example.com/contact?from=panel"), {
    href: "https://example.com/contact?from=panel",
    display: "https://example.com/contact?from=panel",
  });
  for (const raw of [
    "",
    "example.com",
    "http://example.com",
    "ftp://example.com",
    "javascript:alert(1)",
    "https://",
    "https://exa mple.com",
    "https://user:pass@example.com/contact",
  ]) {
    assert.equal(normalizeContactUrl(raw), null, JSON.stringify(raw));
  }
  assert.equal(isValidContactUrlInput(""), true);
  assert.equal(isValidContactUrlInput("https://example.com/contact"), true);
  assert.equal(isValidContactUrlInput("http://example.com/contact"), false);
  assert.equal(isValidContactUrlInput("example.com/contact"), false);
});

test("contact note and announcement length use code-point counts", () => {
  assert.equal(characterCount("公告🙂"), 3);
  assert.equal(isValidContactNoteInput("a".repeat(120)), true);
  assert.equal(isValidContactNoteInput("a".repeat(121)), false);
  assert.equal(isValidAnnouncementInput("a".repeat(2000)), true);
  assert.equal(isValidAnnouncementInput("a".repeat(2001)), false);
});

// ---------------------------------------------------------------------------
// 优先级：Telegram > 链接 > 邮箱；未配置不产生死链
// ---------------------------------------------------------------------------
test("contact methods follow Telegram > URL > email priority", () => {
  const contact = normalizeSiteContact({
    telegram: "@pierwave",
    email: "support@example.com",
    url: "https://example.com/contact",
    note: "工作日 9:00–18:00",
  });
  assert.deepEqual(
    contact.methods.map((method) => method.kind),
    ["telegram", "url", "email"],
  );
  assert.equal(contact.primary.kind, "telegram");
  assert.equal(contact.primary.href, "https://t.me/pierwave");
  assert.equal(contact.methods[1].href, "https://example.com/contact");
  assert.equal(contact.methods[2].href, "mailto:support@example.com");
  assert.equal(contact.note, "工作日 9:00–18:00");

  const urlOnly = normalizeSiteContact({ email: "support@example.com", url: "https://example.com/contact" });
  assert.equal(urlOnly.primary.kind, "url");
  const emailOnly = normalizeSiteContact({ email: "support@example.com" });
  assert.equal(emailOnly.primary.kind, "email");
  const none = normalizeSiteContact({ telegram: "bad", email: "bad", url: "bad" });
  assert.equal(none.primary, null);
  assert.deepEqual(none.methods, []);
  assert.equal(normalizeSiteContact(null).primary, null);
});

test("the highest-priority method is the only href the link should use", () => {
  const contact = normalizeSiteContact({
    telegram: "@pierwave",
    url: "https://example.com/contact",
  });
  assert.equal(contact.primary.href, "https://t.me/pierwave");
  // 邮箱缺失时 mailto 不会出现。
  assert.equal(contact.methods.some((method) => method.kind === "email"), false);
});

// ---------------------------------------------------------------------------
// 公告与关闭状态
// ---------------------------------------------------------------------------
test("announcement normalizes level and timestamp; empty text means no banner", () => {
  assert.equal(normalizeAnnouncement(null), null);
  assert.equal(normalizeAnnouncement({ text: "   " }), null);
  assert.deepEqual(normalizeAnnouncement({ text: "维护", level: "warning", updated_at: 1730000000 }), {
    text: "维护",
    level: "warning",
    updatedAt: "1730000000",
  });
  // 未知等级按 info，避免样式选择器拿到未定义值。
  assert.equal(normalizeAnnouncement({ text: "维护", level: "critical" }).level, "info");
  assert.equal(normalizeAnnouncement({ text: "维护", level: null }).level, "info");
});

test("announcement timestamps accept seconds, milliseconds and ISO strings", () => {
  assert.equal(normalizeAnnouncementTimestamp(1730000000), "1730000000");
  assert.equal(normalizeAnnouncementTimestamp(1730000000123), "1730000000");
  assert.equal(normalizeAnnouncementTimestamp("1730000000"), "1730000000");
  assert.equal(
    normalizeAnnouncementTimestamp("2024-10-27T05:33:20.000Z"),
    "1730007200",
  );
  assert.equal(normalizeAnnouncementTimestamp(null), "");
  assert.equal(normalizeAnnouncementTimestamp(""), "");
});

test("announcement revision changes when updated_at or content changes", () => {
  const first = normalizeAnnouncement({ text: "维护", level: "info", updated_at: 100 });
  const same = normalizeAnnouncement({ text: "维护", level: "info", updated_at: 100 });
  const later = normalizeAnnouncement({ text: "维护", level: "info", updated_at: 101 });
  const edited = normalizeAnnouncement({ text: "维护完成", level: "info", updated_at: 100 });
  const warning = normalizeAnnouncement({ text: "维护", level: "warning", updated_at: 100 });
  assert.equal(announcementRevision(first), announcementRevision(same));
  assert.notEqual(announcementRevision(first), announcementRevision(later));
  assert.notEqual(announcementRevision(first), announcementRevision(edited));
  assert.notEqual(announcementRevision(first), announcementRevision(warning));
});

test("dismissal persists by revision and a newer announcement reappears", () => {
  const storage = memoryStorage();
  const first = normalizeAnnouncement({ text: "维护", level: "info", updated_at: 100 });
  const later = normalizeAnnouncement({ text: "维护", level: "info", updated_at: 200 });

  assert.equal(readDismissedAnnouncementRevision(storage), null);
  assert.equal(isAnnouncementDismissed(first, storage), false);

  dismissAnnouncementRevision(announcementRevision(first), storage);
  assert.equal(
    storage.dump()[ANNOUNCEMENT_DISMISS_STORAGE_KEY],
    announcementRevision(first),
  );
  assert.equal(isAnnouncementDismissed(first, storage), true);
  // 公告更新后同一份存储记录不再匹配，横幅重新出现。
  assert.equal(isAnnouncementDismissed(later, storage), false);
});

test("dismissal helpers tolerate missing or throwing storage", () => {
  assert.equal(readDismissedAnnouncementRevision(null), null);
  dismissAnnouncementRevision("x", null);
  const throwing = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(readDismissedAnnouncementRevision(throwing), null);
  assert.doesNotThrow(() => dismissAnnouncementRevision("x", throwing));
});

// ---------------------------------------------------------------------------
// 后端字段错误 → 设置页字段
// ---------------------------------------------------------------------------
test("settings error codes map back to the matching field", () => {
  assert.equal(publicContactErrorField("settings.contact_telegram_invalid"), "contact_telegram");
  assert.equal(publicContactErrorField("settings.contact_telegram_length_invalid"), "contact_telegram");
  assert.equal(publicContactErrorField("settings.contact_email_invalid"), "contact_email");
  assert.equal(publicContactErrorField("settings.contact_url_invalid"), "contact_url");
  assert.equal(publicContactErrorField("settings.contact_note_length_invalid"), "contact_note");
  assert.equal(publicContactErrorField("settings.announcement_length_invalid"), "announcement");
  assert.equal(publicContactErrorField("settings.announcement_level_invalid"), "announcement_level");
  // 与对外信息无关的 code 不乱指字段。
  assert.equal(publicContactErrorField("settings.int_out_of_range"), null);
  assert.equal(publicContactErrorField("me.forward_quota_exceeded"), null);
  assert.equal(publicContactErrorField(null), null);
});
