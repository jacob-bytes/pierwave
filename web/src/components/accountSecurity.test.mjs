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

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const card = read("components/me/AccountSecurityCard.tsx");
const overview = read("pages/me/Overview.tsx");
const dialog = read("components/settings/ChangePasswordDialog.tsx");
const schemas = read("lib/schemas.ts");
const queries = read("lib/queries.ts");
const passwordInput = read("components/ui/password-input.tsx");
const formField = read("components/FormField.tsx");
const main = read("main.tsx");

/**
 * 「账户安全」卡 + 改密对话框的契约。
 *
 * 组件级渲染断言需要 DOM 运行时（项目只装了 node:test），这里对源文件做
 * 契约检查；真正的渲染 / 交互 / 无障碍关联在 `web/scripts/shots-me-security.mjs`
 * 里用 Playwright 跑（校验三规则、提交 payload、成功 / 失败 toast、aria 关联、
 * 390 不溢出）。
 */

/* ------------------------------------------------------------------------- */
/* 位置：登录设备卡下方，独占整宽                                             */
/* ------------------------------------------------------------------------- */

test("the security card sits below the login devices card, outside the 2-col row", () => {
  assert.match(
    overview,
    /import \{ AccountSecurityCard \} from "@\/components\/me\/AccountSecurityCard"/,
  );
  assert.match(overview, /<AccountSecurityCard \/>/);

  const pairStart = overview.indexOf('data-slot="me-overview-pair"');
  const loginIndex = overview.indexOf("<LoginDevicesCard />");
  const securityIndex = overview.indexOf("<AccountSecurityCard />");
  assert.ok(pairStart > -1, "overview needs a me-overview-pair wrapper");
  assert.ok(loginIndex > pairStart, "login devices must follow the pair");
  assert.ok(
    securityIndex > loginIndex,
    "security card must come after login devices",
  );

  // 两栏行仍然只有流量 + 资源；账户安全不进网格，避免 390 出现半个格子。
  const pair = overview.slice(pairStart, loginIndex);
  assert.match(pair, /lg:grid-cols-2/);
  assert.doesNotMatch(pair, /AccountSecurityCard/);
  assert.equal(
    (overview.match(/lg:grid-cols-2/g) ?? []).length,
    1,
    "only the traffic + resources row is two-column",
  );
});

test("the card is a header + one factual line, with the action on the right", () => {
  // 标题在左、动作在右，与登录设备卡同构。
  assert.match(card, /data-slot="me-account-security-card"/);
  assert.match(card, /<CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">/);
  assert.match(card, /data-slot="me-change-password"/);
  assert.match(card, /t\("me\.accountSecurityTitle"\)/);
  assert.match(card, /t\("me\.changePassword"\)/);
  // 只有一条说明，且没有用户名（顶栏账号菜单是唯一显示用户名的地方）。
  assert.equal(
    (card.match(/data-slot="me-account-security-note"/g) ?? []).length,
    1,
  );
  assert.match(card, /t\("me\.accountSecurityDesc"\)/);
  assert.doesNotMatch(card, /username|userMenu\./);
});

/* ------------------------------------------------------------------------- */
/* 改密对话框：三字段、逐字段错误、可见性切换                                 */
/* ------------------------------------------------------------------------- */

test("the card reuses the single ChangePasswordDialog instead of duplicating a form", () => {
  assert.match(
    card,
    /import \{ ChangePasswordDialog \} from "@\/components\/settings\/ChangePasswordDialog"/,
  );
  assert.match(card, /<ChangePasswordDialog open=\{open\} onOpenChange=\{setOpen\} \/>/);
  // 对话框本身仍然只有一个实现，两处入口共享。
  assert.match(dialog, /old_password/);
  assert.match(dialog, /new_password/);
  assert.match(dialog, /confirm_password/);
});

test("validation rules: 8-char minimum, confirmation match, old != new", () => {
  assert.match(
    schemas,
    /new_password: z\.string\(\)\.min\(8, t\("validation\.newPasswordMin"\)\)/,
  );
  assert.match(
    schemas,
    /if \(values\.confirm_password !== values\.new_password\)[\s\S]*?path: \["confirm_password"\][\s\S]*?validation\.confirmMismatch/,
  );
  assert.match(
    schemas,
    /if \(values\.new_password && values\.new_password === values\.old_password\)[\s\S]*?path: \["new_password"\][\s\S]*?validation\.sameAsOld/,
  );
  // 对话框按字段渲染错误，并且沿用 FormField 注入 aria-describedby。
  assert.match(dialog, /form\.formState\.errors\.old_password\?\.message/);
  assert.match(dialog, /form\.formState\.errors\.new_password\?\.message/);
  assert.match(dialog, /form\.formState\.errors\.confirm_password\?\.message/);
  assert.match(formField, /const errorId = `\$\{baseId\}-error`/);
  assert.match(formField, /describedBy = error \? errorId : hint \? hintId : undefined/);
  assert.match(formField, /"aria-describedby": describedBy/);
  assert.match(formField, /"aria-invalid": true/);
  assert.match(formField, /"aria-required": true/);
});

test("password fields can be revealed and stay labelled", () => {
  assert.match(dialog, /<PasswordInput/);
  assert.match(passwordInput, /type=\{visible \? "text" : "password"\}/);
  assert.match(passwordInput, /aria-label=\{label\}/);
  assert.match(passwordInput, /aria-pressed=\{visible\}/);
  assert.match(passwordInput, /common\.showPassword/);
  assert.match(passwordInput, /common\.hidePassword/);
  // 切换按钮是 type=button，不会误提交表单。
  assert.match(passwordInput, /type="button"/);
});

/* ------------------------------------------------------------------------- */
/* 提交 / 成功 / 失败                                                         */
/* ------------------------------------------------------------------------- */

test("submitting sends exactly old_password + new_password to /me/password", () => {
  assert.match(
    dialog,
    /changePassword\.mutateAsync\(\{\s*old_password: values\.old_password,\s*new_password: values\.new_password,\s*\}\)/,
  );
  // 确认密码只用于本地校验，不进 payload。
  assert.doesNotMatch(dialog, /confirm_password: values\.confirm_password/);
  assert.match(
    queries,
    /useMutation<\{ ok: true \}, Error, ChangePasswordInput>\(\{\s*mutationFn: \(input\) => api\.me\.changePassword\(input\)/,
  );
  assert.match(
    read("lib/api.ts"),
    /changePassword: \(input: ChangePasswordInput\) =>\s*request<\{ ok: true \}>\("\/api\/v1\/me\/password", \{\s*method: "POST",\s*body: JSON\.stringify\(input\)/,
  );
});

test("success toasts and closes; failure surfaces the backend error", () => {
  // 成功：toast 写清其他设备已下线 / 当前设备保持登录（后端 delete_others）。
  assert.match(dialog, /toast\.success\(t\("changePassword\.success"\)/);
  assert.match(dialog, /description: t\("changePassword\.successDesc"\)/);
  assert.match(dialog, /onOpenChange\(false\)/);
  // 失败：不吞错误——根错误 + toast，文案优先取后端 code / 原文。
  assert.match(dialog, /form\.setError\("root", \{ message \}\)/);
  assert.match(dialog, /toast\.error\(message\)/);
  assert.match(dialog, /errorText\(error, fallback\)/);
  assert.match(dialog, /ApiError && error\.status === 404/);
  // 错误码在两种语言里都可翻译（当前密码错误）。
  for (const dict of [zh, en]) {
    assert.equal(typeof hasKey(dict, "errors")["auth.wrong_password"], "string");
  }
});

test("a wrong current password (401) is not treated as an expired session", () => {
  // 后端 AppError::WrongPassword 返回 401，全局 401 处理器必须放过它，
  // 否则用户被踢回登录页、对话框里的后端错误永远看不见。
  assert.match(main, /error\.code === "auth\.wrong_password"/);
  assert.match(
    main,
    /if \(!isUnauthorized\(error\)\) return;\s*if \(error instanceof ApiError && error\.code === "auth\.wrong_password"\) return;/,
  );
});

/* ------------------------------------------------------------------------- */
/* 390 不溢出                                                                 */
/* ------------------------------------------------------------------------- */

test("the card cannot overflow at 390px", () => {
  // 标题可截断、按钮不压缩不换行、按钮在换行后仍靠右。
  assert.match(card, /CardTitle className="min-w-0 truncate text-sm font-medium"/);
  assert.match(card, /className="ms-auto shrink-0 whitespace-nowrap"/);
  // 说明文字可换行（flex 子项 min-w-0），不撑破卡片。
  assert.match(card, /<span className="min-w-0">/);
  // 对话框沿用共享外壳：移动端 max-w = 100% - 2rem。
  assert.match(
    read("components/ui/dialog.tsx"),
    /w-full max-w-\[calc\(100%-2rem\)\]/,
  );
  assert.match(dialog, /<DialogContent className="sm:max-w-sm">/);
});

/* ------------------------------------------------------------------------- */
/* i18n：中英同时存在，且卡内只讲事实                                         */
/* ------------------------------------------------------------------------- */

test("security card copy exists in both dictionaries and states only the consequence", () => {
  for (const dict of [zh, en]) {
    assert.equal(typeof hasKey(dict, "me.accountSecurityTitle"), "string");
    assert.equal(typeof hasKey(dict, "me.accountSecurityDesc"), "string");
    assert.equal(typeof hasKey(dict, "me.changePassword"), "string");
  }
  assert.equal(hasKey(zh, "me.accountSecurityTitle"), "账户安全");
  assert.match(hasKey(en, "me.accountSecurityTitle"), /account security/i);
  assert.equal(hasKey(zh, "me.changePassword"), "修改密码");
  assert.match(hasKey(en, "me.changePassword"), /change password/i);

  // 卡内说明只保留事实：其他设备退出、当前设备保留。不再夹带「定期更换密码」。
  const zhDesc = hasKey(zh, "me.accountSecurityDesc");
  const enDesc = hasKey(en, "me.accountSecurityDesc");
  assert.match(zhDesc, /其他设备/);
  assert.match(zhDesc, /当前设备/);
  assert.doesNotMatch(zhDesc, /定期/);
  assert.match(enDesc, /other devices/i);
  assert.match(enDesc, /this device/i);
  assert.doesNotMatch(enDesc, /regularly/i);
});
