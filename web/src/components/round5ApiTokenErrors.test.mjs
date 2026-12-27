/**
 * 第 5 轮：API Token 创建表单的错误归属。
 *
 * 名称 / 到期时间校验错误分别挂到对应字段；接口错误只在表单级显示；
 * 修改对应字段会清掉该字段的错误，不再把「到期时间非法」画在名称输入框下。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const card = read("./settings/ApiTokensCard.tsx");

test("the create form keeps three separate error slots", () => {
  assert.doesNotMatch(card, /\bformError\b/);
  assert.match(card, /const \[nameError, setNameError\] = useState<string \| null>\(null\)/);
  assert.match(card, /const \[expiresError, setExpiresError\] = useState<string \| null>\(null\)/);
  assert.match(card, /const \[rootError, setRootError\] = useState<string \| null>\(null\)/);
});

test("name validation errors go to the name field", () => {
  assert.match(
    card,
    /if \(problem === "empty"\) \{\s*setNameError\(t\("settings\.apiTokens\.nameRequired"\)\);/,
  );
  assert.match(
    card,
    /if \(problem === "too_long"\) \{\s*setNameError\(\s*t\("settings\.apiTokens\.nameTooLong", \{ max: API_TOKEN_NAME_MAX \}\),\s*\);/,
  );
  assert.match(
    card,
    /if \(problem === "control"\) \{\s*setNameError\(t\("settings\.apiTokens\.nameControl"\)\);/,
  );
});

test("the create form disables native validation so field errors are localized", () => {
  // 日期输入带 min；不关掉原生校验的话，过去日期会被浏览器气泡拦下，
  // 永远走不到 expiresError 的本地化错误与 aria-invalid。
  assert.match(card, /<form className="space-y-4" onSubmit=\{submitCreate\} noValidate>/);
});

test("expiry validation errors go to the expires field, not the name field", () => {
  // 两处失败路径（日期无法解析 / 到期时间不在未来）都设置 expiresError。
  assert.equal(
    (card.match(/setExpiresError\(t\("settings\.apiTokens\.expiryInvalid"\)\)/g) ?? []).length,
    2,
  );
  // 到期时间的 FormField 真的接了 error + aria-invalid。
  const expiresStart = card.indexOf('label={t("settings.apiTokens.expires")}');
  assert.notEqual(expiresStart, -1);
  const expiresField = card.slice(expiresStart, expiresStart + 900);
  assert.match(expiresField, /error=\{expiresError \?\? undefined\}/);
  assert.match(expiresField, /aria-invalid=\{Boolean\(expiresError\)\}/);
  // 名称字段只接 nameError，不再接接口错误。
  const nameStart = card.indexOf('label={t("settings.apiTokens.name")}');
  const nameField = card.slice(nameStart, nameStart + 800);
  assert.match(nameField, /error=\{nameError \?\? undefined\}/);
  assert.match(nameField, /aria-invalid=\{Boolean\(nameError\)\}/);
  // 名称字段本身不消费接口 / 根错误（onChange 里清 rootError 是允许的）。
  const nameProps = nameField.slice(0, nameField.indexOf("<Input"));
  assert.doesNotMatch(nameProps, /rootError|formError/);
});

test("API failures show at form level instead of under the name input", () => {
  assert.match(
    card,
    /onError: \(error\) => \{\s*setRootError\(\s*errorText\(error, t\("settings\.apiTokens\.createFailed"\)\),\s*\);\s*\}/,
  );
  assert.match(card, /import \{ FormField, FormRootError \} from "@\/components\/FormField"/);
  assert.match(card, /\{rootError \? <FormRootError message=\{rootError\} \/> : null\}/);
  // 根错误显示在字段之后、DialogFooter 之前（表单级）。
  const rootAt = card.indexOf("rootError ? <FormRootError");
  const footerAt = card.indexOf("<DialogFooter>", rootAt);
  assert.ok(rootAt >= 0 && footerAt > rootAt);
  // 提交开始时清空三类错误，避免旧的接口错误一直留着。
  assert.match(
    card,
    /function submitCreate\(event: FormEvent<HTMLFormElement>\) \{\s*event\.preventDefault\(\);\s*setNameError\(null\);\s*setExpiresError\(null\);\s*setRootError\(null\);/,
  );
});

test("editing a field clears its own error and the form-level error", () => {
  const nameInputStart = card.indexOf('id="api-token-name"');
  const nameInput = card.slice(nameInputStart, nameInputStart + 700);
  assert.match(nameInput, /if \(nameError\) setNameError\(null\)/);
  assert.match(nameInput, /if \(rootError\) setRootError\(null\)/);
  const expiresInputStart = card.indexOf('id="api-token-expires"');
  const expiresInput = card.slice(expiresInputStart, expiresInputStart + 700);
  assert.match(expiresInput, /if \(expiresError\) setExpiresError\(null\)/);
  assert.match(expiresInput, /if \(rootError\) setRootError\(null\)/);
  // 切换 scope 也清掉旧的接口错误。
  assert.match(
    card,
    /onValueChange=\{\(value\) => \{\s*setScope\(value as ApiTokenScope\);\s*if \(rootError\) setRootError\(null\);\s*\}\}/,
  );
  // resetCreateForm 清空全部三类错误。
  const resetStart = card.indexOf("function resetCreateForm()");
  const resetBlock = card.slice(resetStart, resetStart + 350);
  assert.match(resetBlock, /setNameError\(null\)/);
  assert.match(resetBlock, /setExpiresError\(null\)/);
  assert.match(resetBlock, /setRootError\(null\)/);
});
