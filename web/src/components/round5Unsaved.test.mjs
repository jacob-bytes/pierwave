/**
 * 第 5 轮：未保存改动保护（页面级表单 + 白名单对话框 + 站内路由拦截）。
 *
 * 组件无法在 node:test 里挂载，这里覆盖三块：
 * 1. 纯判断 `shouldBlockUnsavedNavigation` 的边界；
 * 2. 共享 guard / provider 的接线（只有一个 blocker、beforeunload、保存后不拦）；
 * 3. 常规 / 安全 / 告警 / 异地备份表单与白名单对话框真的接入了 guard。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  anyUnsavedGuardActive,
  shouldBlockUnsavedNavigation,
} from "../lib/unsavedNavigation.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const guard = read("../lib/useUnsavedChangesGuard.ts");
const provider = read("./common/UnsavedChangesProvider.tsx");
const main = read("../main.tsx");
const settings = read("../pages/Settings.tsx");
const alertsCard = read("./settings/AlertsCard.tsx");
const remoteBackupCard = read("./settings/RemoteBackupCard.tsx");
const publicStatusCard = read("./settings/PublicStatusCard.tsx");

test("navigation is blocked only when a dirty guard exists and the pathname changes", () => {
  assert.equal(
    shouldBlockUnsavedNavigation({
      active: true,
      currentPathname: "/settings",
      nextPathname: "/logs",
    }),
    true,
  );
  // 同一路径只改查询串（切设置 tab / 翻页）不算离开表单。
  assert.equal(
    shouldBlockUnsavedNavigation({
      active: true,
      currentPathname: "/settings",
      nextPathname: "/settings",
    }),
    false,
  );
  // 没有未保存改动时任何导航都放行（保存成功后不会被拦）。
  assert.equal(
    shouldBlockUnsavedNavigation({
      active: false,
      currentPathname: "/settings",
      nextPathname: "/logs",
    }),
    false,
  );
  // 浏览器后退跨页面同样按 pathname 变化拦截。
  assert.equal(
    shouldBlockUnsavedNavigation({
      active: true,
      currentPathname: "/servers",
      nextPathname: "/",
    }),
    true,
  );
  assert.equal(
    shouldBlockUnsavedNavigation({
      active: false,
      currentPathname: "/servers",
      nextPathname: "/",
    }),
    false,
  );
});

test("any active guard suppresses navigation; empty / all-clean allows it", () => {
  assert.equal(anyUnsavedGuardActive([]), false);
  assert.equal(anyUnsavedGuardActive([false, false]), false);
  assert.equal(anyUnsavedGuardActive([false, true, false]), true);
  assert.equal(anyUnsavedGuardActive(new Set([true]).values()), true);
});

test("the shared guard still warns on unload and registers open && dirty", () => {
  assert.match(guard, /const active = open && dirty;/);
  assert.match(guard, /registry\.setActive\(guardId, active\)/);
  assert.match(guard, /return \(\) => registry\.remove\(guardId\)/);
  assert.match(guard, /beforeunload/);
  assert.match(guard, /event\.preventDefault\(\)/);
  assert.match(guard, /if \(dirty\) \{\s*setConfirmOpen\(true\);\s*return;/);
  assert.match(guard, /if \(pending\) return;/);
  // 页面级表单不传 onOpenChange 也能用；回调是可选参数。
  assert.match(guard, /onOpenChange\?: \(open: boolean\) => void;/);
});

test("exactly one router blocker exists, with proceed/reset and clean auto-proceed", () => {
  // React Router 只支持一个 blocker：多个表单必须经由 provider 汇总。
  assert.equal((provider.match(/useBlocker\(/g) ?? []).length, 1);
  assert.match(provider, /shouldBlockUnsavedNavigation\(/);
  assert.match(provider, /blocker\.state === "blocked"/);
  assert.match(provider, /blocker\.reset\(\)/);
  assert.match(provider, /blocker\.proceed\(\)/);
  assert.match(provider, /<UnsavedChangesAlert/);
  assert.match(provider, /open=\{blocked\}/);
  // 被拦后所有 guard 都变干净（保存成功 / 重置）→ 自动放行这次导航。
  assert.match(
    provider,
    /if \(blocker\.state === "blocked" && !anyActive\) blocker\.proceed\(\);/,
  );
  // 多个 guard 的登记表只汇总 boolean，不保留单个表单的闭包。
  assert.match(provider, /new Map<string, boolean>\(\)/);
});

test("the app uses a data router so useBlocker is legal, with no BrowserRouter left", () => {
  assert.match(main, /createBrowserRouter/);
  assert.match(main, /RouterProvider/);
  assert.match(main, /path: "\*"/);
  assert.match(main, /<UnsavedChangesProvider>/);
  assert.doesNotMatch(main, /<BrowserRouter/);
  assert.doesNotMatch(main, /import \{[^}]*\bBrowserRouter\b[^}]*\} from "react-router-dom"/);
  // 路由仍是同一个 App，不迁移任何既有 URL。
  assert.match(main, /<UnsavedChangesProvider>\s*<App \/>\s*<\/UnsavedChangesProvider>/);
});

test("all four page-level Settings forms register open && dirty", () => {
  const generalStart = settings.indexOf("function GeneralForm");
  const securityStart = settings.indexOf("function SecurityForm");
  assert.ok(generalStart >= 0 && securityStart > generalStart);
  const general = settings.slice(generalStart, securityStart);
  const security = settings.slice(securityStart);

  assert.match(
    general,
    /useUnsavedChangesGuard\(\{\s*open: true,\s*dirty: form\.formState\.isDirty,\s*pending: updateSettings\.isPending,\s*\}\)/,
  );
  // 保存成功用 PATCH 返回值 reset 表单 → isDirty 变 false，guard 自动解除。
  assert.match(general, /form\.reset\(toGeneralFormValues\(items\)\)/);

  assert.match(
    security,
    /useUnsavedChangesGuard\(\{\s*open: true,\s*dirty: form\.formState\.isDirty,\s*pending: updateSettings\.isPending,\s*\}\)/,
  );
  assert.match(security, /form\.reset\(toSecurityFormValues\(items\)\)/);

  assert.match(
    alertsCard,
    /useUnsavedChangesGuard\(\{\s*open: true,\s*dirty,\s*pending: updateSettings\.isPending,\s*\}\)/,
  );
  assert.match(alertsCard, /form\.reset\(toAlertFormValues\(items\)\)/);

  assert.match(
    remoteBackupCard,
    /useUnsavedChangesGuard\(\{\s*open: true,\s*dirty,\s*pending: saving,\s*\}\)/,
  );
  assert.match(remoteBackupCard, /setDirty\(false\)/);
});

test("the public-status whitelist dialog confirms before dropping dirty edits", () => {
  assert.match(
    publicStatusCard,
    /const unsavedGuard = useUnsavedChangesGuard\(\{\s*open: dialogOpen,\s*dirty,\s*pending: updateServers\.isPending,\s*onOpenChange: setDialogOpen,\s*\}\)/,
  );
  assert.match(
    publicStatusCard,
    /<Dialog\s+open=\{dialogOpen\}\s+onOpenChange=\{unsavedGuard\.handleOpenChange\}/,
  );
  // 取消按钮走 guard，而不是直接 setDialogOpen(false)。
  assert.match(
    publicStatusCard,
    /onClick=\{\(\) => unsavedGuard\.handleOpenChange\(false\)\}/,
  );
  assert.match(publicStatusCard, /<UnsavedChangesAlert/);
  assert.match(publicStatusCard, /open=\{unsavedGuard\.confirmOpen\}/);
  assert.match(publicStatusCard, /onOpenChange=\{unsavedGuard\.setConfirmOpen\}/);
  assert.match(publicStatusCard, /onDiscard=\{unsavedGuard\.discard\}/);
  // 保存成功直接关闭对话框（不经过 guard），不会弹确认。
  assert.match(
    publicStatusCard,
    /onSuccess: \(\) => \{\s*setDialogOpen\(false\);\s*toast\.success/,
  );
});

test("the guard does not block the save-success path", () => {
  // 保存成功路径里不能出现 handleOpenChange / setConfirmOpen(true)。
  for (const [name, source] of [
    ["general", settings.slice(settings.indexOf("function GeneralForm"), settings.indexOf("function SecurityForm"))],
    ["security", settings.slice(settings.indexOf("function SecurityForm"))],
    ["alerts", alertsCard],
    ["remote-backup", remoteBackupCard],
  ]) {
    assert.doesNotMatch(
      source,
      /onSuccess[\s\S]{0,300}handleOpenChange/,
      `${name}: save success must not be intercepted by the guard`,
    );
  }
});
