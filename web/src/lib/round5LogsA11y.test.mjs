/**
 * 第 5 轮：日志页筛选控件可访问名称。
 *
 * 状态 / 类型 / 分类三组 TabsList 与「每页条数」Select 都要有可读名称；
 * 否则读屏只会念“tab”或“combobox”，不知道在筛什么。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const events = read("../components/logs/EventsPanel.tsx");
const audit = read("../components/logs/AuditPanel.tsx");

test("every TabsList in the logs panels has an accessible name", () => {
  for (const [name, source] of [
    ["events", events],
    ["audit", audit],
  ]) {
    const lists = [...source.matchAll(/<TabsList([^>]*)>/g)];
    assert.ok(lists.length > 0, `${name}: no TabsList found`);
    for (const [, attrs] of lists) {
      assert.match(attrs, /aria-label=\{t\("[^"]+"\)\}/, `${name}: unnamed TabsList`);
    }
  }
  const eventLabels = [...events.matchAll(/<TabsList aria-label=\{t\("([^"]+)"\)\}/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(eventLabels, ["events.statusAria", "events.filterAria"]);
  assert.match(audit, /<TabsList\s+aria-label=\{t\("audit\.categoryAria"\)\}/);
});

test("the page-size Select triggers are labelled in both logs panels", () => {
  // 每个 SelectTrigger 都要带 aria-label（目前各面板一个）。
  for (const [name, source, key] of [
    ["events", events, "events.limitAria"],
    ["audit", audit, "audit.limitAria"],
  ]) {
    const triggers = [...source.matchAll(/<SelectTrigger([^>]*)>/g)];
    assert.ok(triggers.length > 0, `${name}: no SelectTrigger found`);
    for (const [, attrs] of triggers) {
      assert.match(
        attrs,
        new RegExp(`aria-label=\\{t\\("${key.replace(".", "\\.")}"\\)\\}`),
        `${name}: unnamed SelectTrigger`,
      );
    }
  }
});

test("the new accessible names exist in zh-CN and en", () => {
  for (const [dict, name] of [
    [zh, "zh"],
    [en, "en"],
  ]) {
    for (const key of [
      "statusAria",
      "filterAria",
      "limitAria",
    ]) {
      assert.equal(typeof dict.events[key], "string", `${name} events.${key}`);
      assert.ok(dict.events[key].trim());
      assert.ok(!dict.events[key].includes("events."), `${name} events.${key} looks untranslated`);
    }
    for (const key of ["categoryAria", "limitAria"]) {
      assert.equal(typeof dict.audit[key], "string", `${name} audit.${key}`);
      assert.ok(dict.audit[key].trim());
    }
  }
  assert.match(zh.events.statusAria, /确认状态/);
  assert.match(zh.events.filterAria, /事件类型/);
  assert.match(zh.audit.categoryAria, /分类/);
  assert.match(en.audit.categoryAria, /category/i);
  assert.match(en.events.filterAria, /type/i);
});
