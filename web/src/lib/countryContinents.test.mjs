import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTINENT_CODES,
  CONTINENT_COUNTRY_CODES,
  continentNameKey,
  continentShortNameKey,
  countryContinent,
} from "./countryContinents.ts";

/**
 * ISO2 → 大洲映射。
 *
 * 只钉住公开页会遇到的边界：
 * 1. 常见国家落在正确的大洲；
 * 2. 大小写 / 首尾空白先归一；
 * 3. null / 空串 / 白名单外代码一律回退 `OTHER`（不抛错、不猜）；
 * 4. 每个国家只登记一次，不出现「同一台机器被算进两个大洲」。
 */

test("常见国家映射到正确的大洲", () => {
  const cases = [
    ["CN", "AS"],
    ["JP", "AS"],
    ["HK", "AS"],
    ["SG", "AS"],
    ["IN", "AS"],
    ["TR", "AS"],
    ["AE", "AS"],
    ["DE", "EU"],
    ["FR", "EU"],
    ["GB", "EU"],
    ["RU", "EU"],
    ["US", "NA"],
    ["CA", "NA"],
    ["MX", "NA"],
    ["BR", "SA"],
    ["AR", "SA"],
    ["ZA", "AF"],
    ["EG", "AF"],
    ["NG", "AF"],
    ["AU", "OC"],
    ["NZ", "OC"],
    ["AQ", "AN"],
  ];
  for (const [code, continent] of cases) {
    assert.equal(countryContinent(code), continent, `${code} 应属于 ${continent}`);
  }
});

test("大小写与首尾空白会先归一", () => {
  assert.equal(countryContinent("jp"), "AS");
  assert.equal(countryContinent(" Us "), "NA");
  assert.equal(countryContinent("dE"), "EU");
});

test("未知 / 空值回退「其他」，不抛错", () => {
  for (const code of [null, undefined, "", "   ", "ZZ", "??", "X", "123"]) {
    assert.equal(countryContinent(code), "OTHER", `${String(code)} → OTHER`);
  }
});

test("每个国家只登记一次，代码都是两位大写字母", () => {
  assert.ok(CONTINENT_COUNTRY_CODES.length > 200);
  assert.equal(
    new Set(CONTINENT_COUNTRY_CODES).size,
    CONTINENT_COUNTRY_CODES.length,
    "同一个国家不能在两个大洲里重复登记",
  );
  for (const code of CONTINENT_COUNTRY_CODES) {
    assert.match(code, /^[A-Z]{2}$/);
  }
});

test("大洲代码集合包含 7 个大洲 + 其他，且没有重复", () => {
  assert.deepEqual(CONTINENT_CODES, [
    "AS",
    "EU",
    "NA",
    "SA",
    "AF",
    "OC",
    "AN",
    "OTHER",
  ]);
  assert.equal(new Set(CONTINENT_CODES).size, CONTINENT_CODES.length);
});

test("i18n 键按大洲代码生成，大小写稳定", () => {
  assert.equal(
    continentNameKey("AS"),
    "publicStatus.hero.continents.as",
  );
  assert.equal(
    continentNameKey("OTHER"),
    "publicStatus.hero.continents.other",
  );
});

test("简称键与全称键并列，用于 <10% 的窄标签", () => {
  assert.equal(
    continentShortNameKey("SA"),
    "publicStatus.hero.continentsShort.sa",
  );
  assert.equal(
    continentShortNameKey("NA"),
    "publicStatus.hero.continentsShort.na",
  );
  assert.equal(
    continentShortNameKey("OTHER"),
    "publicStatus.hero.continentsShort.other",
  );
  // 每个大洲都有简称键，UI 不会出现空标签。
  for (const continent of CONTINENT_CODES) {
    assert.match(
      continentShortNameKey(continent),
      /^publicStatus\.hero\.continentsShort\.[a-z]+$/,
    );
  }
});
