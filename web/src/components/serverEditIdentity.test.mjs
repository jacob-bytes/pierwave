/**
 * 服务器编辑弹窗的名称 / 地址：源码级契约。
 *
 * 真实浏览器行为由 web/screenshots/residual-ui/shots.mjs 覆盖；这里锁住
 * 字段存在、PATCH 载荷、前后端错误码映射与中英文案，防止回退成只读。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const dialog = read("./servers/ServerEditDialog.tsx");
const api = read("../lib/api.ts");

test("server edit dialog has editable name and address fields", () => {
  assert.match(dialog, /const \[name, setName\] = useState\(\(\) => server\.name\)/);
  assert.match(dialog, /const \[address, setAddress\] = useState\(\(\) => server\.address\)/);
  assert.match(dialog, /id="server-edit-name"/);
  assert.match(dialog, /id="server-edit-address"/);
  assert.match(dialog, /label=\{t\("servers\.createDialog\.name"\)\}/);
  assert.match(dialog, /label=\{t\("servers\.createDialog\.address"\)\}/);
  assert.match(dialog, /maxLength=\{64\}/);
});

test("PATCH includes trimmed name/address and keeps them absent from old comment", () => {
  assert.match(api, /export interface UpdateServerInput \{[\s\S]*?name\?: string;/);
  assert.match(api, /export interface UpdateServerInput \{[\s\S]*?address\?: string;/);
  assert.match(dialog, /name: trimmedName,\s*address: trimmedAddress,/);
  const inputBlock = dialog.slice(
    dialog.indexOf("await updateServer.mutateAsync({"),
    dialog.indexOf("toast.success(t(\"servers.editDialog.saved\"))"),
  );
  assert.match(inputBlock, /name: trimmedName/);
  assert.match(inputBlock, /address: trimmedAddress/);
  assert.doesNotMatch(dialog, /只允许改「是否允许下发升级」/);
});

test("client validation catches empty/short values and maps backend error codes", () => {
  assert.match(dialog, /Array\.from\(trimmedName\)\.length > 64/);
  assert.match(dialog, /!trimmedName/);
  assert.match(dialog, /!trimmedAddress/);
  assert.match(dialog, /submitError instanceof ApiError/);
  for (const code of [
    "server.name_required",
    "server.name_address_required",
    "server.name_too_long",
    "server.address_required",
  ]) {
    assert.ok(dialog.includes(`"${code}"`), `missing backend mapping for ${code}`);
  }
});

test("validation copy exists in both locales", () => {
  for (const locale of [zh, en]) {
    const block = locale.servers.editDialog;
    assert.equal(typeof block.nameRequired, "string");
    assert.equal(typeof block.nameTooLong, "string");
    assert.equal(typeof block.addressRequired, "string");
  }
  assert.equal(zh.servers.editDialog.nameRequired, "服务器名称不能为空");
  assert.equal(en.servers.editDialog.addressRequired, "Server address is required");
});
