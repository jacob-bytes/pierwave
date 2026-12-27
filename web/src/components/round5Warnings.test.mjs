/**
 * 第 5 轮收尾：写响应 warnings / applied=false 的统一展示。
 *
 * 组件无法在 node:test 里挂载，这里覆盖：
 * 1. 纯解析 `applyWarningsFromResponse` 的边界；
 * 2. Provider.track 在任意写响应上提取 warnings，Notice 用中性 warning 展示
 *    （不当作失败、可逐条阅读 / 关闭）；
 * 3. 覆盖 with_write_fields 相关写路径：节点 / 转发 / 链 / 套餐 / 用户 /
 *    商店兑换 & 履约 / 手动 apply / 设置；页面都挂了全局提示；
 * 4. applied=false 不显示「已生效」成功文案。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { applyWarningsFromResponse } from "../lib/applyProgress.ts";

function read(relative) {
  return readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
}

const WATCHER = read("components/servers/ApplyPendingWatcher.tsx");
const LIB_WATCHER = read("lib/useApplyPendingWatcher.ts");
const QUERIES = read("lib/queries.ts");
const NODES = read("pages/Nodes.tsx");
const SETTINGS = read("pages/Settings.tsx");

function hookBlock(name) {
  const start = QUERIES.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `${name} 必须存在`);
  const next = QUERIES.indexOf("\nexport function ", start + 1);
  return QUERIES.slice(start, next === -1 ? undefined : next);
}

test("warnings parser keeps only non-empty unique strings in order", () => {
  assert.deepEqual(
    applyWarningsFromResponse({
      warnings: [" 转发 A 未下发 ", "", "转发 A 未下发", null, 7, "链 B 未下发"],
    }),
    ["转发 A 未下发", "链 B 未下发"],
  );
  assert.deepEqual(applyWarningsFromResponse({}), []);
  assert.deepEqual(applyWarningsFromResponse({ warnings: "not-array" }), []);
  assert.deepEqual(applyWarningsFromResponse(null), []);
});

test("controller exposes warnings and a separate dismiss action", () => {
  assert.match(LIB_WATCHER, /warnings: string\[\];/);
  assert.match(LIB_WATCHER, /dismissWarnings: \(\) => void;/);
  assert.match(LIB_WATCHER, /warnings: \[\],/);
  assert.match(LIB_WATCHER, /dismissWarnings: \(\) => \{\},/);
});

test("provider reads warnings from every tracked write response", () => {
  assert.match(WATCHER, /applyWarningsFromResponse/);
  assert.match(WATCHER, /const \[warnings, setWarnings\] = useState<string\[\]>\(\[\]\)/);
  // 提取发生在 track 入口，与 apply 字段是否存在无关。
  assert.match(
    WATCHER,
    /const track = useCallback\(\s*\(response: unknown, fallbackServerId\?: string\) => \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*setWarnings\(applyWarningsFromResponse\(response\)\);/,
  );
  assert.match(WATCHER, /const dismissWarnings = useCallback\(\(\) => \{\s*setWarnings\(\[\]\);\s*\}, \[\]\);/);
  assert.match(WATCHER, /warnings,\s*track,\s*trackError,\s*dismiss,\s*dismissWarnings,/);
});

test("notice renders neutral warnings with every message and a dismiss button", () => {
  // 中性警告（warning 色），不能是 destructive 失败框。
  assert.match(WATCHER, /data-slot="apply-warnings"/);
  assert.match(
    WATCHER,
    /data-slot="apply-warnings"[\s\S]{0,200}border-warning\/40 bg-warning\/5 text-warning/,
  );
  assert.match(WATCHER, /t\("applyWatch\.warningsTitle", \{ n: warningList\.length \}\)/);
  assert.match(WATCHER, /data-slot="apply-warning-row"/);
  assert.match(WATCHER, /\{warning\}/);
  assert.match(WATCHER, /aria-label=\{t\("applyWatch\.closeWarning"\)\}/);
  assert.match(WATCHER, /onClick=\{dismissWarnings\}/);
  // 即使没有 apply 等待 / 失败，只要有 warnings 也渲染。
  assert.match(
    WATCHER,
    /if \(!watchNotice && !warningsNotice\) return null;/,
  );
  assert.match(WATCHER, /data-slot="apply-notices"/);
  // 下一次写响应（空 warnings）会清掉旧提示。
  assert.match(WATCHER, /setWarnings\(applyWarningsFromResponse\(response\)\)/);
});

test("warning copy exists in both locales and is neutral", () => {
  for (const [locale, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    assert.equal(typeof dict.applyWatch.warningsTitle, "string", locale);
    assert.equal(typeof dict.applyWatch.closeWarning, "string", locale);
    assert.match(dict.applyWatch.warningsTitle, /\{n\}/, locale);
  }
  assert.match(zh.applyWatch.warningsTitle, /警告/);
  assert.match(en.applyWatch.warningsTitle, /warning/i);
});

test("write paths with warnings / apply fields report through the shared watcher", () => {
  for (const hook of [
    // 节点保存 / 删除 / 手动 apply
    "useCreateNode",
    "useUpdateNode",
    "useDeleteNode",
    "useApplyServer",
    // 转发 / 链
    "useCreateForward",
    "useUpdateForward",
    "useDeleteForward",
    "useCreateChain",
    "useUpdateChain",
    "useDeleteChain",
    "useCreateMyForward",
    "useUpdateMyForward",
    "useDeleteMyForward",
    "useCreateMyChain",
    "useUpdateMyChain",
    "useDeleteMyChain",
    // 套餐（5B 单请求保存商店字段）
    "useCreatePackage",
    "useUpdatePackage",
    "useDeletePackage",
    // 用户 / 用户套餐
    "useCreateUser",
    "useUpdateUser",
    "useDeleteUser",
    "useBindUserPackage",
    "useBindUserPackageForCreate",
    "useUpdateUserPackage",
    "useUnbindUserPackage",
    // 商店履约 / 兑换
    "useFulfillOrder",
    "useRedeemStoreCode",
    // 设置
    "useUpdateSettings",
  ]) {
    const block = hookBlock(hook);
    assert.match(block, /const applyWatch = useApplyPendingWatcher\(\);/, hook);
    assert.match(block, /trackApplyRequest\(\s*applyWatch/, hook);
  }
});

test("every page that can surface warnings mounts the shared notice", () => {
  for (const page of [
    "pages/Nodes.tsx",
    "pages/Users.tsx",
    "pages/Forwards.tsx",
    "pages/Chains.tsx",
    "pages/Outbounds.tsx",
    "pages/Servers.tsx",
    "pages/Overview.tsx",
    "pages/Orders.tsx",
    "pages/Packages.tsx",
    "pages/Settings.tsx",
    "pages/me/Forwards.tsx",
    "pages/me/Store.tsx",
    "pages/me/Subscription.tsx",
  ]) {
    const source = read(page);
    assert.match(source, /useApplyPendingWatcher/, page);
    assert.match(source, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/, page);
  }
  // 设置页把提示放在页面顶部。
  assert.match(SETTINGS, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/);
});

test("applied=false is shown as waiting, never as a success/effective toast", () => {
  // 节点手动 apply 在 applied=false 时只让全局 watcher 显示等待，不弹成功。
  const handleApply = NODES.slice(
    NODES.indexOf("function handleApply()"),
    NODES.indexOf("function renderNodeActions"),
  );
  assert.match(handleApply, /if \(result\.applied === false\) return;/);
  assert.match(handleApply, /toast\.success\(/);
  // 成功 toast 一定在 applied===false 分支之后。
  assert.ok(
    handleApply.indexOf("if (result.applied === false) return;") <
      handleApply.indexOf("toast.success("),
  );
  // Provider 把 applied=false 视为 pending，而不是 confirmed。
  assert.match(
    WATCHER,
    /if \(isApplyConfirmedResponse\(response\)\) \{/,
  );
  assert.match(WATCHER, /if \(!pendingApply\) return false;/);
  assert.match(WATCHER, /pendingTitle/);
  // 节点页的本地 warnings 提示已合并到全局 ApplyPendingNotice，不再重复渲染。
  assert.doesNotMatch(NODES, /nodes\.warningsTitle/);
  assert.doesNotMatch(NODES, /setWarnings\(/);
});
