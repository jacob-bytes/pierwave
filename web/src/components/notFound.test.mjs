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

test("404 is mounted in both the public area and the signed-in console", () => {
  const app = read("App.tsx");
  // 公开区：/status/* 有自己的 *，且不经过 useMe 的登录守卫。
  assert.match(app, /path="\*"\s*\n\s*element=\{<NotFoundPage homePath="\/" standalone \/>\}/);
  // 管理员与普通用户的 * 都渲染 NotFoundPage，不再 Navigate。
  assert.match(app, /<NotFoundPage homePath="\/" \/>/);
  assert.match(
    app,
    /<NotFoundPage\s+homePath="\/me"\s+homeLabelKey="notFound\.backAccount"\s+\/>/,
  );
  assert.doesNotMatch(app, /<Route path="\*" element=\{<Navigate to="\/" replace \/>\} \/>/);
  // 未登录访问受保护路径仍然先去登录，而不是把鉴权改成 404。
  assert.match(
    app,
    /<Route path="\*" element=\{<Navigate to="\/login" replace \/>\} \/>/,
  );
});

test("404 page exposes the three exits and both languages", () => {
  const page = read("pages/NotFound.tsx");
  for (const key of ["notFound.console", "notFound.status", "notFound.back"]) {
    assert.match(page, new RegExp(key.replaceAll(".", "\\.")));
  }
  for (const dict of [zh, en]) {
    for (const key of [
      "notFound.description",
      "notFound.pageTitle",
      "notFound.console",
      "notFound.backAccount",
      "notFound.status",
      "notFound.back",
    ]) {
      assert.equal(typeof hasKey(dict, key), "string", `${key} is missing`);
    }
  }
});

test("404 sets its own document title and uses a role-appropriate home label", () => {
  const page = read("pages/NotFound.tsx");
  // 标题：AppShell 会把未知路径当概览；404 自己按 notFound.pageTitle 覆盖。
  assert.match(page, /useDocumentTitle\(`\$\{t\("notFound\.pageTitle"\)\} · \$\{panelName\}`\)/);
  assert.match(page, /usePanelName\(\)/);
  // 主按钮默认「回控制台」；会员路由传 homeLabelKey 覆盖为「返回我的账户」。
  assert.match(page, /homeLabelKey = "notFound\.console"/);
  assert.match(page, /\{t\(homeLabelKey\)\}/);
  assert.equal(hasKey(en, "notFound.pageTitle"), "Page not found");
  assert.equal(hasKey(zh, "notFound.pageTitle"), "页面不存在");
  assert.equal(hasKey(en, "notFound.backAccount"), "Back to my account");
  assert.equal(hasKey(zh, "notFound.backAccount"), "返回我的账户");
  // 管理员仍看到「回控制台」，不跟着会员改措辞。
  assert.match(page, /homeLabelKey = "notFound\.console"/);
});

test("AppShell titles unknown console routes as page-not-found, not Overview", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /isKnownConsolePath\(pathname, user\.role\)/);
  assert.match(shell, /: t\("notFound\.pageTitle"\)/);
  // 侧栏不会为未知路径点亮任何入口（current 只用于 pageLabel）。
  assert.match(shell, /import \{[\s\S]*?isKnownConsolePath[\s\S]*?\} from "@\/lib\/shellLayout"/);
});
