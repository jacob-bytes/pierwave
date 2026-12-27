/**
 * 第 5 轮：公开节点白名单错误分类。
 *
 * 只有 404 / `settings.unknown_key` 是「旧后端不支持」；500 / 403 等真实
 * 失败必须显示行内错误 + 重试，不能继续误报「当前后端不支持该功能」。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ApiError } from "./apiError.ts";
import { publicWhitelistErrorKind } from "./publicStatusSettings.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("404 and settings.unknown_key mean unsupported; everything else is an error", () => {
  assert.equal(
    publicWhitelistErrorKind(new ApiError("Not Found", 404)),
    "unsupported",
  );
  assert.equal(
    publicWhitelistErrorKind(
      new ApiError("未知设置键", 400, "settings.unknown_key"),
    ),
    "unsupported",
  );
  // 即使状态码不是 404，明确的 unknown_key 也说明旧后端不认识该设置。
  assert.equal(
    publicWhitelistErrorKind(
      new ApiError("未知设置键", 422, "settings.unknown_key"),
    ),
    "unsupported",
  );
});

test("500 / 403 / network / unknown shapes are real errors", () => {
  for (const error of [
    new ApiError("服务器内部错误", 500),
    new ApiError("没有权限", 403),
    new ApiError("请求失败", 400, "request.invalid_json"),
    new ApiError("网关错误", 502),
    new Error("network down"),
    null,
    undefined,
    "boom",
    { status: 404 },
  ]) {
    // 普通对象没有 ApiError 的稳定 code 语义；这里只有真实 ApiError 才被识别。
    assert.equal(publicWhitelistErrorKind(error), "error", String(error));
  }
});

test("the query retries real failures but not unsupported backends", () => {
  const queries = read("./queries.ts");
  const start = queries.indexOf("export function usePublicStatusServers()");
  const end = queries.indexOf("export function ", start + 10);
  const hook = queries.slice(start, end);
  assert.match(hook, /publicWhitelistErrorKind\(error\) === "error" && failureCount < 1/);
  assert.doesNotMatch(hook, /retry:\s*false/);
  // 成功路径（列表请求 / 30s stale）保持不变。
  assert.match(hook, /api\.publicStatusServers\.list\(\)/);
  assert.match(hook, /staleTime: 30_000/);
});

test("the card renders unsupported, inline error + retry, and normal summary separately", () => {
  const card = read("../components/settings/PublicStatusCard.tsx");
  assert.match(
    card,
    /const whitelistErrorKind = servers\.isError\s*\?\s*publicWhitelistErrorKind\(servers\.error\)\s*:\s*null;/,
  );
  assert.match(card, /const whitelistUnsupported = whitelistErrorKind === "unsupported";/);
  assert.match(card, /const whitelistFailed = whitelistErrorKind === "error";/);
  // 行内错误复用 ListError，并给 refetch 重试。
  assert.match(card, /whitelistFailed \? \(\s*<ListError/);
  assert.match(card, /title=\{t\("settings\.publicStatus\.whitelist\.loadFailed"\)\}/);
  assert.match(card, /onRetry=\{\(\) => void servers\.refetch\(\)\}/);
  // 旧后端不支持的分支仍保留，不再把任何 isError 当成它。
  assert.match(card, /whitelistUnsupported \? \(/);
  assert.match(card, /t\("settings\.publicStatus\.whitelist\.unsupported"\)/);
  assert.doesNotMatch(card, /const whitelistUnsupported = servers\.isError/);
  // 成功路径的摘要 / 选择按钮仍在。
  assert.match(card, /settings\.publicStatus\.whitelist\.summary/);
  assert.match(card, /settings\.publicStatus\.whitelist\.choose/);
});

test("whitelist error copy exists in both locales", () => {
  const readMessage = (file, key) => {
    const source = read(file);
    assert.ok(source.includes(`${key}:`), `${file} missing ${key}`);
  };
  for (const file of ["../i18n/zh-CN.ts", "../i18n/en.ts"]) {
    readMessage(file, "loadFailed");
    readMessage(file, "loadError");
  }
  const zh = read("../i18n/zh-CN.ts");
  const en = read("../i18n/en.ts");
  assert.match(zh, /loadFailed: "公开节点加载失败"/);
  assert.match(en, /loadFailed: "Public nodes failed to load"/);
});
