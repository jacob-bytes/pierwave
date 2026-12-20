import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const servers = read("pages/Servers.tsx");
const deleteDialog = read("components/servers/DeleteServerDialog.tsx");
const appShell = read("components/AppShell.tsx");

test("server row menu exposes delete on desktop and mobile with a destructive confirmation", () => {
  assert.match(
    api,
    /deleteServer: \(id: string\) =>[\s\S]{0,180}method: "DELETE"/,
  );
  assert.match(queries, /export function useDeleteServer\(\)/);
  assert.match(queries, /api\.deleteServer\(id\)/);
  assert.match(
    queries,
    /queryKeys\.servers[\s\S]{0,200}server\.id !== id/,
  );
  assert.match(servers, /import \{ DeleteServerDialog \}/);
  assert.match(servers, /setDeleteServerId\(server\.id\)/);
  assert.match(
    servers,
    /variant="destructive"[\s\S]{0,160}setDeleteServerId\(server\.id\)/,
  );
  assert.equal(
    (servers.match(/renderServerActions\(server\)/g) ?? []).length >= 2,
    true,
    "桌面行与移动卡片都要复用同一个操作菜单",
  );
  assert.match(
    servers,
    /<DeleteServerDialog[\s\S]{0,500}onDeleted=\{\(id\) => \{[\s\S]{0,160}setSelection\(\(current\) => current\.filter\(\(item\) => item !== id\)\)/,
  );
  assert.match(
    deleteDialog,
    /t\("servers\.deleteDialog\.desc", \{ name: server\.name \}\)/,
  );
  assert.match(deleteDialog, /useDeleteServer\(\)/);
  assert.match(deleteDialog, /onSuccess:[\s\S]{0,200}toast\.success/);
  assert.match(deleteDialog, /onError:[\s\S]{0,500}errorText\(/);
  assert.match(deleteDialog, /setError\(message\)/);
  assert.match(deleteDialog, /toast\.error\(message\)/);
  const errorBlock = deleteDialog.slice(deleteDialog.indexOf("onError:"));
  assert.doesNotMatch(
    errorBlock,
    /toast\.success/,
    "409 等删除失败不能误报成功",
  );
});

test("server delete dialog and 409 errors have bilingual copy", () => {
  for (const dictionary of [zh, en]) {
    for (const key of ["title", "desc", "action", "success", "error"]) {
      assert.equal(
        typeof dictionary.servers.deleteDialog[key],
        "string",
        `servers.deleteDialog.${key}`,
      );
    }
    assert.match(dictionary.servers.deleteDialog.desc, /\{name\}/);
    for (const code of [
      "server.in_use_by_chain",
      "server.in_use_by_chain_template",
      "server.in_use_by_chain_snapshot",
      "server.not_found",
    ]) {
      assert.equal(typeof dictionary.errors[code], "string", code);
    }
  }
});

test("P3 copy uses a real redeem code shape and accurate quota/download wording", () => {
  for (const dictionary of [zh, en]) {
    const placeholder = dictionary.me.store.redeem.codePlaceholder;
    const example = placeholder.match(/[A-Z2-7]{24}/)?.[0];
    assert.ok(example, `placeholder 缺少 24 位真实格式示例：${placeholder}`);
    assert.doesNotMatch(placeholder, /[a-z]*-[A-Z0-9]+/, "示例不能带连字符");

    const criteria = dictionary.overview.disableDialog.criteria;
    assert.doesNotMatch(criteria, /任一未过期|any unexpired/i);
    assert.match(dictionary.downloadHint ?? dictionary.settings.backup.downloadHint, /\.db\.gz\.enc/);
  }
  assert.match(zh.overview.disableDialog.criteria, /所有/);
  assert.match(zh.overview.disableDialog.criteria, /才视为超额/);
  assert.match(en.overview.disableDialog.criteria, /every active package instance/i);
  assert.match(en.overview.disableDialog.criteria, /only when/i);
});

test("authenticated version endpoint replaces the anonymous health version", () => {
  assert.match(
    api,
    /version: \(\) => request<\{ version: string \}>\("\/api\/v1\/version"\)/,
  );
  assert.match(queries, /export function useServerVersion\(\)/);
  assert.match(queries, /queryFn: api\.version/);
  assert.match(appShell, /useServerVersion\(\)/);
  assert.match(appShell, /serverVersion\.data\?\.version/);
  assert.doesNotMatch(appShell, /health\.data\?\.version/);
});
