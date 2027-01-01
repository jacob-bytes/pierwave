/**
 * 浏览器模式回归：首屏只按需加载英文词典（没有 zh 词典），此时遇到词典
 * 未收录的后端错误码也必须回退到后端原文，不能因为查缺失的 zh 词典而抛错。
 *
 * `node --test` 每个文件独立进程；这里先伪造 `window` 再动态导入，绕开
 * `dictionaries.ts` 在 Node 下“自动加载两份词典”的测试便利逻辑，复现真实
 * 浏览器首屏的词典状态。
 */
import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {};

const { isDictionaryLoaded, loadDictionary } = await import(
  "../i18n/dictionaries.ts"
);
const { setCurrentLocale } = await import("../i18n/locale.ts");
const { ApiError } = await import("./apiError.ts");
const { errorText } = await import("./errors.ts");

await loadDictionary("en");
setCurrentLocale("en");

test("English-only session does not throw on an unknown error code", () => {
  assert.equal(isDictionaryLoaded("zh-CN"), false, "本用例要求 zh 词典未加载");
  assert.doesNotThrow(() => {
    errorText(new ApiError("后端原文", 500, "some.future_code"), "fallback");
  });
  assert.equal(
    errorText(new ApiError("后端原文", 500, "some.future_code"), "fallback"),
    "后端原文",
  );
});

test("English-only session translates real backend codes that were missing", () => {
  assert.equal(
    errorText(
      new ApiError("联系邮箱格式不正确", 400, "settings.contact_email_invalid"),
      "fallback",
    ),
    "Contact email is invalid",
  );
  assert.equal(
    errorText(
      new ApiError("当前套餐未包含自助转发额度", 400, "package.forward_limit_zero"),
      "fallback",
    ),
    "Self-service forwarding is not included in this package",
  );
});
