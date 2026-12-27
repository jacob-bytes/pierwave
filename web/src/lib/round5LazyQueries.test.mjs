/**
 * 第 5 轮：避免不必要的全量请求。
 *
 * - 设置页 7 个 tab、日志页 2 个 tab 都改成「首次激活才挂载，访问过保留」，
 *   未访问 tab 不请求接口；已访问 tab 切走再切回状态不丢；
 * - 模板 / 证书 tab 不依赖 /settings，页面级设置查询按 tab 门控；
 * - 订单都带 username 时不再拉 200 条 /users，旧后端缺 username 时仍回退。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ordersNeedUsernameFallback } from "./store.ts";
import {
  SETTINGS_TAB_IDS,
  settingsTabNeedsSettings,
} from "./settingsTabs.ts";
import { addVisitedTab, hasVisitedTab } from "./visitedTabs.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("visited tab tracking keeps already-visited tabs and returns the same array", () => {
  const initial = addVisitedTab([], "general");
  assert.deepEqual(initial, ["general"]);
  const next = addVisitedTab(initial, "backup");
  assert.deepEqual(next, ["general", "backup"]);
  // 再次访问同一 tab 不产生新数组（避免无意义重渲染）。
  assert.equal(addVisitedTab(next, "general"), next);
  assert.equal(hasVisitedTab(next, "general"), true);
  assert.equal(hasVisitedTab(next, "certificates"), false);
});

test("settings tabs that read /settings are gated correctly", () => {
  const needs = SETTINGS_TAB_IDS.filter(settingsTabNeedsSettings);
  assert.deepEqual(needs, ["general", "security", "alerts", "backup"]);
  // 三个列表 tab 只读各自接口，不拉 /settings。
  for (const tab of ["templates", "subscription-templates", "certificates"]) {
    assert.equal(settingsTabNeedsSettings(tab), false, tab);
  }
});

test("Settings only mounts visited tab content and gates the settings query", () => {
  const page = read("../pages/Settings.tsx");
  assert.match(
    page,
    /const \[visitedTabs, setVisitedTabs\] = useState<readonly SettingsTabId\[\]>\(\[\s*tab,?\s*\]\)/,
  );
  assert.match(page, /setVisitedTabs\(\(previous\) => addVisitedTab\(previous, tab\)\)/);
  assert.match(page, /setVisitedTabs\(\(previous\) => addVisitedTab\(previous, nextTab\)\)/);
  assert.match(
    page,
    /const settings = useSettings\(\{ enabled: settingsTabNeedsSettings\(tab\) \}\)/,
  );
  // 7 个 TabsContent 全部按访问记录决定 forceMount，没有裸 forceMount。
  const contents = page.split("<TabsContent").slice(1);
  assert.equal(contents.length, 7);
  for (const block of contents) {
    assert.match(
      block.slice(0, 220),
      /forceMount=\{\s*hasVisitedTab\(visitedTabs, "[a-z-]+"\) \|\| undefined\s*\}/,
    );
  }
  // 每个 tab id 都被覆盖，避免漏挂载某个 tab。
  for (const tab of SETTINGS_TAB_IDS) {
    assert.ok(
      page.includes(`hasVisitedTab(visitedTabs, "${tab}")`),
      `missing lazy mount for ${tab}`,
    );
  }
  // 注释 / 代码里不应再有旧的“无条件 forceMount”写法。
  assert.doesNotMatch(page, /\n\s*forceMount\s*\n\s*aria-label=/);
});

test("Logs only mounts the active panel first and keeps visited panels mounted", () => {
  const page = read("../pages/Logs.tsx");
  assert.match(page, /const \[visitedTabs, setVisitedTabs\] = useState<readonly LogsTabId\[\]>\(\[\s*tab,?\s*\]\)/);
  assert.match(page, /setVisitedTabs\(\(previous\) => addVisitedTab\(previous, tab\)\)/);
  assert.match(page, /setVisitedTabs\(\(previous\) => addVisitedTab\(previous, nextTab\)\)/);
  const contents = page.split("<TabsContent").slice(1);
  assert.equal(contents.length, 2);
  assert.match(contents[0].slice(0, 220), /forceMount=\{hasVisitedTab\(visitedTabs, "events"\) \|\| undefined\}/);
  assert.match(contents[1].slice(0, 220), /forceMount=\{hasVisitedTab\(visitedTabs, "audit"\) \|\| undefined\}/);
  // 审计面板只在 audit tab 的内容里；未访问时整棵子树不挂载 → 不发那 9 份参照请求。
  assert.match(contents[1], /<AuditPanel \/>/);
  assert.match(contents[0], /<EventsPanel \/>/);
  assert.doesNotMatch(page, /\n\s*forceMount\s*\n\s*aria-label=/);
});

test("orders only fetch the 200-user fallback when a username is actually missing", () => {
  // 新后端：订单自带 username，不请求 /users。
  assert.equal(
    ordersNeedUsernameFallback([
      { username: "alice", user_id: "u1" },
      { username: "bob", user_id: "u2" },
    ]),
    false,
  );
  // nested user.username 也算已带用户名。
  assert.equal(
    ordersNeedUsernameFallback([{ username: null, user: { username: "carol" } }]),
    false,
  );
  // 旧后端：至少一单缺 username → 启用兜底。
  assert.equal(
    ordersNeedUsernameFallback([
      { username: "alice" },
      { user_id: "u2" },
    ]),
    true,
  );
  assert.equal(ordersNeedUsernameFallback([{ username: "" }]), true);
  assert.equal(ordersNeedUsernameFallback([]), false);
});

test("Orders wires the conditional users query and useUsers accepts enabled", () => {
  const orders = read("../pages/Orders.tsx");
  assert.match(
    orders,
    /const needsUsernameFallback = ordersNeedUsernameFallback\(orders\.data \?\? \[\]\)/,
  );
  assert.match(
    orders,
    /const users = useUsers\("", \{ enabled: needsUsernameFallback \}\)/,
  );
  // hook 仍无条件调用，只是 enabled 条件化。
  assert.equal((orders.match(/useUsers\(/g) ?? []).length, 1);
  const queries = read("./queries.ts");
  const usersStart = queries.indexOf("export function useUsers(");
  const usersEnd = queries.indexOf("export function ", usersStart + 10);
  const usersHook = queries.slice(usersStart, usersEnd);
  assert.match(usersHook, /options: \{ enabled\?: boolean \} = \{\}/);
  assert.match(usersHook, /enabled: options\.enabled \?\? true/);
  // 商店摘要查询也支持按需启用（续费提醒只在有提醒时查商店）。
  const storeStart = queries.indexOf("export function useMeStore(");
  const storeEnd = queries.indexOf("export function ", storeStart + 10);
  const storeHook = queries.slice(storeStart, storeEnd);
  assert.match(storeHook, /options: \{ poll\?: boolean; enabled\?: boolean \} = \{\}/);
  assert.match(storeHook, /enabled: options\.enabled \?\? true/);
});
