import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function valueAt(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

/** 用户门户里所有含「联系管理员」的整句。 */
const CONTACT_SENTENCE_KEYS = [
  "me.emptyPackagesDesc",
  "me.alerts.quotaExceededDesc",
  "me.alerts.exhaustedDesc",
  "me.alerts.expiredDesc",
  "me.alerts.disabledDesc",
  "me.overview.noPackageDesc",
  "me.subscription.hint",
  "me.nodes.emptyDesc",
  "me.nodes.emptyActiveDesc",
  "me.nodes.unavailableDesc",
  "me.forwards.unsupportedDesc",
  "me.forwards.noServersDesc",
  "me.forwards.serverEmptyDesc",
  "me.chains.unsupportedDesc",
  "me.chains.noTemplateDesc",
  "me.secretError.description",
];

test("every contact sentence keeps the whole sentence in both dictionaries", () => {
  for (const key of CONTACT_SENTENCE_KEYS) {
    for (const [locale, dict] of [
      ["zh-CN", zh],
      ["en", en],
    ]) {
      const text = valueAt(dict, key);
      assert.equal(typeof text, "string", `${locale} missing ${key}`);
      assert.match(text, /\{contact\}/, `${locale} ${key} has no {contact}`);
    }
  }
  assert.deepEqual(
    CONTACT_SENTENCE_KEYS.filter((key) => valueAt(zh, key).includes("联系管理员")),
    [],
  );
});

test("the inline label makes both languages read naturally", () => {
  assert.equal(valueAt(zh, "me.contactAdmin.link"), "联系管理员");
  assert.equal(valueAt(zh, "me.contactAdmin.inline"), "管理员");
  assert.equal(valueAt(en, "me.contactAdmin.link"), "Contact an administrator");
  assert.equal(valueAt(en, "me.contactAdmin.inline"), "an administrator");
  // 中文「请联系{contact}」+「管理员」；英文「Ask {contact}」+「an administrator」。
  assert.match(valueAt(zh, "me.subscription.hint"), /^修改套餐请联系\{contact\}。$/);
  assert.match(valueAt(en, "me.subscription.hint"), /^Contact \{contact\} to change packages\.$/);
});

test("ContactAdminLink uses GET /public/site with a text-only fallback", () => {
  const source = read("components/me/ContactAdminLink.tsx");
  assert.match(source, /usePublicSite\(\)/);
  assert.match(source, /site\.isPending \|\| site\.isError \|\| primary === null/);
  // 未配置 / 加载中只渲染纯文本，不产生死链。
  assert.doesNotMatch(
    source,
    /data-slot="contact-admin-fallback"[\s\S]{0,200}<a /,
  );
  assert.match(source, /data-slot="contact-admin-fallback"/);
  assert.match(source, /target="_blank"/);
  assert.match(source, /rel="noreferrer"/);
  // 多个方式并存时 title 列出全部联系方式。
  assert.match(source, /contact\.methods\.map/);
  assert.match(source, /title=\{titleLines\.join\("\\n"\)\}/);
  assert.match(source, /contact\.note/);
});

test("all visible contact-admin copy is rendered through the shared component", () => {
  const files = [
    "components/me/MeStatus.tsx",
    "components/me/overview/OverviewCardA.tsx",
    "components/me/MyForwardsCard.tsx",
    "components/me/MyChainsCard.tsx",
    "components/me/MyForwardFormDialog.tsx",
    "components/me/MeShell.tsx",
    "pages/me/Subscription.tsx",
    "pages/me/Packages.tsx",
  ];
  for (const file of files) {
    const source = read(file);
    assert.match(
      source,
      /ContactAdminText/,
      `${file} must render contact sentences through ContactAdminText`,
    );
  }
  // 16 处整句都应落在组件里；模板字符串 `t(reason.desc)` 同样走组件。
  const source = files.map(read).join("\n");
  assert.equal((source.match(/<ContactAdminText/g) ?? []).length >= 16, true);
});

test("MeShell puts the announcement above the tabs without covering them", () => {
  const shell = read("components/me/MeShell.tsx");
  assert.match(shell, /import \{ AnnouncementBanner \}/);
  assert.match(shell, /<AnnouncementBanner \/>/);
  assert.ok(
    shell.indexOf("<AnnouncementBanner />") < shell.indexOf("<MeTabs />"),
    "announcement must be in normal flow before the tabs",
  );
  assert.doesNotMatch(shell, /fixed[^\n]*Announcement/);
});

test("AnnouncementBanner is dismissible and keyed to announcement updates", () => {
  const source = read("components/me/AnnouncementBanner.tsx");
  assert.match(source, /normalizeAnnouncement/);
  assert.match(source, /announcementRevision/);
  assert.match(source, /readDismissedAnnouncementRevision/);
  assert.match(source, /dismissAnnouncementRevision/);
  assert.match(source, /data-level=\{announcement\.level\}/);
  assert.match(source, /aria-label=\{t\("me\.announcement\.dismiss"\)\}/);
  // 390 的正文可以断行，长串不会把卡片撑出视口。
  assert.match(source, /break-words/);
  assert.match(source, /\[overflow-wrap:anywhere\]/);
});

test("settings adds a public contact & announcement card with validation and save", () => {
  const settings = read("pages/Settings.tsx");
  assert.match(settings, /<PublicContactSection/);
  assert.match(settings, /contact_telegram: telegramSettingValue\(values\.contact_telegram\)/);
  assert.match(settings, /announcement_level: values\.announcement_level/);
  assert.match(settings, /publicContactError\(error\)/);
  assert.match(settings, /form\.setError\(mapped\.field, \{ message \}\)/);
  // 公告没改时不显示「公告已更新」。
  assert.match(settings, /announcementDidChange/);
  assert.match(settings, /settings\.publicContact\.announcementSaved/);
  assert.match(settings, /settings\.general\.saved/);

  const section = read("components/settings/PublicContactSection.tsx");
  for (const key of [
    "settings.publicContact.title",
    "settings.publicContact.telegram",
    "settings.publicContact.email",
    "settings.publicContact.url",
    "settings.publicContact.note",
    "settings.publicContact.announcementText",
    "settings.publicContact.announcementInfo",
    "settings.publicContact.announcementWarning",
  ]) {
    assert.match(section, new RegExp(key.replaceAll(".", "\\.")));
  }
});
