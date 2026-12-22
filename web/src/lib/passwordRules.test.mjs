import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import {
  PASSWORD_MAX_BYTES,
  passwordWithinMaxBytes,
  utf8ByteLength,
} from "./passwordRules.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("utf8ByteLength counts bytes, not UTF-16 code units", () => {
  assert.equal(PASSWORD_MAX_BYTES, 256);
  assert.equal(utf8ByteLength(""), 0);
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("密"), 3);
  assert.equal(utf8ByteLength("🔐"), 4);
  assert.equal("密".length, 1);
});

test("password byte limit matches backend boundaries: 255 / 256 / 257", () => {
  const exactly255 = "密".repeat(85); // 85 × 3 = 255 bytes
  const exactly256 = exactly255 + "a"; // 256 bytes
  const exactly257 = exactly255 + "ab"; // 257 bytes
  assert.equal(utf8ByteLength(exactly255), 255);
  assert.equal(utf8ByteLength(exactly256), 256);
  assert.equal(utf8ByteLength(exactly257), 257);
  assert.equal(passwordWithinMaxBytes(exactly255), true);
  assert.equal(passwordWithinMaxBytes(exactly256), true);
  assert.equal(passwordWithinMaxBytes(exactly257), false);
  assert.equal(passwordWithinMaxBytes("a".repeat(256)), true);
  assert.equal(passwordWithinMaxBytes("a".repeat(257)), false);
});

test("all password forms enforce the 256-byte cap with bilingual messages", () => {
  const schemas = read("lib/schemas.ts");
  assert.match(schemas, /passwordWithinMaxBytes\(values\.password\)/);
  assert.match(schemas, /passwordWithinMaxBytes\(value\)/);
  assert.match(schemas, /validation\.passwordMax/);
  assert.match(schemas, /validation\.passwordMaxOptional/);
  assert.match(schemas, /validation\.newPasswordMax/);
  for (const dictionary of [zh, en]) {
    for (const key of ["passwordMax", "passwordMaxOptional", "newPasswordMax"]) {
      const message = dictionary.validation[key];
      assert.equal(typeof message, "string", key);
      assert.match(message, /256|byte|字节/i, key);
    }
  }
  assert.match(zh.validation.passwordMax, /字节/);
  assert.match(en.validation.passwordMax, /bytes/i);
});
