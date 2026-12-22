import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function read(relative) {
  return readFileSync(path.join(SRC, relative), "utf8");
}

/** 递归收集 `src/` 下的 TS / TSX 源文件（测试文件不算 UI 入口）。 */
function sourceFiles(dir = SRC, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

/**
 * 改密入口的唯一性与对话框契约。
 *
 * 背景：概览页曾有一张「账户安全」卡，和顶栏账号菜单共用同一个
 * `ChangePasswordDialog`。两个入口指向同一份实现，功能没有重复，但入口重复；
 * 现在只保留顶栏账号菜单（管理员与普通用户都能用），概览不再挂载对话框。
 *
 * 组件级渲染断言需要 DOM 运行时（项目只装了 node:test），这里对源文件做
 * 契约检查；仓库目前没有覆盖改密对话框的常驻 Playwright 脚本。
 */

const dialog = read("components/settings/ChangePasswordDialog.tsx");
const shell = read("components/AppShell.tsx");
const overview = read("pages/me/Overview.tsx");
const schemas = read("lib/schemas.ts");
const queries = read("lib/queries.ts");
const passwordInput = read("components/ui/password-input.tsx");
const formField = read("components/FormField.tsx");
const main = read("main.tsx");

/* ------------------------------------------------------------------------- */
/* 唯一入口                                                                   */
/* ------------------------------------------------------------------------- */

test("ChangePasswordDialog is mounted exactly once, from the top-bar account menu", () => {
  const referrers = sourceFiles()
    .filter((file) => readFileSync(file, "utf8").includes("ChangePasswordDialog"))
    .map((file) => path.relative(SRC, file))
    .sort();

  // 只有对话框自己的定义与 AppShell 的挂载点；页面 / 卡片不得再实例化它。
  assert.deepEqual(referrers, [
    "components/AppShell.tsx",
    "components/settings/ChangePasswordDialog.tsx",
  ]);
  assert.equal(
    (shell.match(/<ChangePasswordDialog/g) ?? []).length,
    1,
    "AppShell must mount exactly one dialog instance",
  );
  assert.match(
    shell,
    /<ChangePasswordDialog\s+open=\{passwordOpen\}\s+onOpenChange=\{setPasswordOpen\}\s+\/>/,
  );
  // 入口在账号菜单里，与角色无关（管理员与普通用户共用同一个 AppShell 顶栏）。
  assert.match(shell, /onSelect=\{\(\) => setPasswordOpen\(true\)\}/);
  assert.match(shell, /t\("userMenu\.changePassword"\)/);
  assert.doesNotMatch(shell, /role\s*===\s*"admin"\s*&&[\s\S]{0,120}setPasswordOpen/);
});

test("the duplicate account-security card is fully removed", () => {
  assert.equal(
    existsSync(path.join(SRC, "components/me/AccountSecurityCard.tsx")),
    false,
    "AccountSecurityCard.tsx must be deleted",
  );
  for (const file of sourceFiles()) {
    const relative = path.relative(SRC, file);
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /AccountSecurityCard/, relative);
    assert.doesNotMatch(source, /me-account-security|me-change-password/, relative);
  }
  // 概览只剩登录设备一张卡，不再引用任何账户安全卡。
  assert.doesNotMatch(overview, /AccountSecurityCard|accountSecurity/);
  assert.match(overview, /<AccountActivityCard username=\{summary\.user\.username\} \/>/);
});

test("security-card copy is removed from both dictionaries", () => {
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    assert.equal(hasKey(dict, "me.accountSecurityTitle"), undefined, name);
    assert.equal(hasKey(dict, "me.accountSecurityDesc"), undefined, name);
    assert.equal(hasKey(dict, "me.changePassword"), undefined, name);
  }
  // 保留下来的入口文案仍然中英齐全。
  assert.equal(hasKey(zh, "userMenu.changePassword"), "修改密码");
  assert.match(hasKey(en, "userMenu.changePassword"), /change password/i);
  assert.equal(typeof hasKey(zh, "changePassword.title"), "string");
  assert.equal(typeof hasKey(en, "changePassword.title"), "string");
});

/* ------------------------------------------------------------------------- */
/* 对话框：三字段、逐字段错误、可见性切换                                     */
/* ------------------------------------------------------------------------- */

test("the dialog keeps all three password fields", () => {
  assert.match(dialog, /old_password/);
  assert.match(dialog, /new_password/);
  assert.match(dialog, /confirm_password/);
});

test("validation rules: 8-char minimum, confirmation match, old != new", () => {
  assert.match(
    schemas,
    /new_password: z\s*\.string\(\)\s*\.min\(8, t\("validation\.newPasswordMin"\)\)/,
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
  // 成功：toast 写清其他设备已下线、当前设备保持登录、API Token 已失效
  // （后端 delete_others + set_password 吊销全部 API Token）。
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

test("the dialog and success toast spell out that API tokens are revoked", () => {
  // 后端 set_password 在同一事务里吊销该用户名下的全部 API Token，
  // 提示不能只说「其它设备下线」，否则用户会在下一次 API 调用 401 时困惑。
  for (const [name, dictionary, keywords] of [
    [
      "zh-CN",
      zh,
      ["API Token", "失效", "重新签发"],
    ],
    [
      "en",
      en,
      ["API tokens", "revoked", "reissue"],
    ],
  ]) {
    const copy = dictionary.changePassword;
    for (const field of ["desc", "success", "successDesc"]) {
      assert.equal(typeof copy[field], "string", `${name}.${field}`);
    }
    const combined = `${copy.desc} ${copy.success} ${copy.successDesc}`;
    for (const keyword of keywords) {
      assert.ok(
        combined.includes(keyword),
        `${name} 的改密提示需要提到 ${keyword}：${combined}`,
      );
    }
    assert.match(
      copy.desc,
      /其它设备|other sessions/i,
      `${name} 仍要说明其它设备会下线`,
    );
    assert.match(
      copy.successDesc,
      /当前设备|this session|this device/i,
      `${name} 仍要说明当前会话保留`,
    );
  }
  // 对话框确实渲染这两处文案，而不是只存在于词典里。
  assert.match(dialog, /t\("changePassword\.desc"\)/);
  assert.match(dialog, /t\("changePassword\.success"\)/);
  assert.match(dialog, /description: t\("changePassword\.successDesc"\)/);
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

test("the dialog cannot overflow at 390px", () => {
  // 对话框沿用共享外壳：移动端 max-w = 100% - 2rem。
  assert.match(
    read("components/ui/dialog.tsx"),
    /w-full max-w-\[calc\(100%-2rem\)\]/,
  );
  assert.match(dialog, /<DialogContent className="sm:max-w-sm">/);
});
