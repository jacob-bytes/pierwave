/**
 * 源码里的字面量 `t("...")` 必须在中英词典里都有非空文案。
 *
 * 动态 key（带 `${}`）由各自模块的测试覆盖；这里防的是漏键在构建时
 * 不报错、运行时把 key 名直接渲染给用户。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const info = statSync(file);
    if (info.isDirectory()) {
      if (name === "node_modules") continue;
      files.push(...sourceFiles(file));
    } else if (/\.(ts|tsx)$/.test(name)) {
      files.push(file);
    }
  }
  return files;
}

function hasString(dict, key) {
  let node = dict;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object" || !(part in node)) {
      return false;
    }
    node = node[part];
  }
  return typeof node === "string" && node.trim().length > 0;
}

/** 去掉块注释：`PageHeader` 的示例注释里有 `t("xxx.title")`，不是真 key。 */
function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

test("every literal t() key exists in both dictionaries", () => {
  const missing = [];
  for (const file of sourceFiles(SRC)) {
    if (file.endsWith(".test.mjs")) continue;
    const source = stripBlockComments(readFileSync(file, "utf8"));
    for (const match of source.matchAll(
      /\bt\(\s*["'`]([A-Za-z0-9_.-]+)["'`]/g,
    )) {
      const key = match[1];
      if (hasString(zh, key) && hasString(en, key)) continue;
      missing.push({
        key,
        file: path.relative(SRC, file),
        zh: hasString(zh, key),
        en: hasString(en, key),
      });
    }
  }
  assert.deepEqual(missing, []);
});
