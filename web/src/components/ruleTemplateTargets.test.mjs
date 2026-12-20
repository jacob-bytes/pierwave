import test from "node:test";
import assert from "node:assert/strict";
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

test("unsupported rule targets have bilingual error copy with index and clients", () => {
  for (const dictionary of [zh, en]) {
    const code = dictionary.errors["rule_template.rule_unsupported_by_target"];
    assert.equal(typeof code, "string");
    assert.match(code, /\{index\}/);
    assert.match(code, /\{rule\}/);
    assert.match(code, /\{targets\}/);
  }
  assert.match(zh.errors["rule_template.rule_unsupported_by_target"], /丢弃/);
  assert.match(en.errors["rule_template.rule_unsupported_by_target"], /dropped/);
  for (const dictionary of [zh, en]) {
    const hint = dictionary.rules.form.supportedHint;
    for (const kind of [
      "DOMAIN",
      "DOMAIN-SUFFIX",
      "DOMAIN-KEYWORD",
      "IP-CIDR",
      "IP-CIDR6",
      "GEOIP",
      "MATCH",
      "GEOSITE",
      "DST-PORT",
    ]) {
      assert.ok(hint.includes(kind), kind);
    }
  }
});

test("rule template form surfaces backend errors and scopes the supported syntax", () => {
  const dialog = read("components/rules/RuleTemplateFormDialog.tsx");
  assert.match(dialog, /t\("rules\.form\.supportedHint"\)/);
  assert.match(dialog, /form\.setError\("root", \{ message \}\)/);
  assert.match(dialog, /toast\.error\(message\)/);
  assert.match(dialog, /<FormRootError message=\{form\.formState\.errors\.root\?\.message\} \/>/);
  assert.match(dialog, /errorText\(error, t\("rules\.form\.error"\)\)/);
});
