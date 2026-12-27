/**
 * 第 5 轮：备份恢复 409 覆盖交互（配合 Round4 后端 4A）。
 *
 * 已有待恢复备份时后端返回 409 `backup.restore_pending_exists`；前端必须
 * 弹确认，确认后才带 `overwrite=true` 重新提交；取消则不发第二次请求。
 * 同时核对 api / queries 的类型与请求参数。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { ApiError } from "./apiError.ts";
import {
  needsForceRestore,
  needsOverwriteRestore,
  restoreErrorAction,
  restorePath,
} from "./backup.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const pendingExists = () =>
  new ApiError(
    "已有一个待恢复的备份尚未应用；如确认覆盖请加 ?overwrite=true",
    409,
    "backup.restore_pending_exists",
  );

test("restorePath supports overwrite independently from force", () => {
  assert.equal(restorePath(), "/api/v1/backup/restore");
  assert.equal(restorePath(false, false), "/api/v1/backup/restore");
  assert.equal(restorePath(false, true), "/api/v1/backup/restore?overwrite=true");
  assert.equal(restorePath(true), "/api/v1/backup/restore?force=true");
  assert.equal(
    restorePath(true, true),
    "/api/v1/backup/restore?force=true&overwrite=true",
  );
  // overwrite 必须是查询串（请求体是原始文件字节）。
  assert.match(restorePath(false, true), /^\/api\/v1\/backup\/restore\?/);
});

test("needsOverwriteRestore recognizes only 409 backup.restore_pending_exists", () => {
  assert.equal(needsOverwriteRestore(pendingExists()), true);
  // 其它 409 / 500 / 普通错误 / key_mismatch 都不能触发覆盖流程。
  assert.equal(
    needsOverwriteRestore(new ApiError("冲突", 409, "order.duplicate_pending")),
    false,
  );
  // 同样的 code 但状态码不是 409：不是后端约定的冲突响应，按普通失败处理。
  assert.equal(
    needsOverwriteRestore(
      new ApiError("服务器错误", 500, "backup.restore_pending_exists"),
    ),
    false,
  );
  assert.equal(needsOverwriteRestore(new ApiError("服务器错误", 500)), false);
  assert.equal(
    needsOverwriteRestore(
      new ApiError("另一把主密钥", 400, "backup.key_mismatch"),
    ),
    false,
  );
  assert.equal(needsOverwriteRestore(new Error("network")), false);
  assert.equal(needsOverwriteRestore(null), false);
});

test("restoreErrorAction maps 409 -> overwrite, key_mismatch -> force, else error", () => {
  // 默认恢复遇到已有 pending：打开覆盖确认，而不是报错或自动重试。
  assert.equal(restoreErrorAction(pendingExists()), "overwrite");
  assert.equal(restoreErrorAction(pendingExists(), { overwrite: false }), "overwrite");
  // 已经带 overwrite=true 仍 409（并发/竞争）：不再循环弹确认。
  assert.equal(restoreErrorAction(pendingExists(), { overwrite: true }), "error");
  // key_mismatch 仍优先走强制恢复确认。
  const mismatch = new ApiError("另一把主密钥", 400, "backup.key_mismatch");
  assert.equal(restoreErrorAction(mismatch), "force");
  assert.equal(restoreErrorAction(mismatch, { overwrite: true }), "force");
  assert.equal(needsForceRestore(mismatch), true);
  // 其它失败保持普通错误。
  assert.equal(restoreErrorAction(new ApiError("失败", 500)), "error");
  assert.equal(restoreErrorAction(new Error("network down")), "error");
});

test("api.ts and queries.ts carry overwrite and pending digest types", () => {
  const api = read("./api.ts");
  // 请求参数与 path。
  assert.match(
    api,
    /restore: \(\s*file: File,\s*options\?: \{ force\?: boolean; overwrite\?: boolean \},\s*\)/,
  );
  assert.match(api, /restorePath\(options\?\.force, options\?\.overwrite\)/);
  // pending 摘要字段与响应顶层字段。
  const pendingStart = api.indexOf("export interface BackupPending");
  const pendingBlock = api.slice(pendingStart, pendingStart + 600);
  assert.match(pendingBlock, /sha256\?: string \| null/);
  assert.match(pendingBlock, /archive_sha256\?: string \| null/);
  const responseStart = api.indexOf("export interface RestoreBackupResponse");
  const responseBlock = api.slice(responseStart, responseStart + 1400);
  assert.match(responseBlock, /overwritten\?: boolean/);
  assert.match(responseBlock, /sha256\?: string \| null/);
  assert.match(responseBlock, /archive_sha256\?: string \| null/);

  const queries = read("./queries.ts");
  const varsStart = queries.indexOf("export interface RestoreBackupVariables");
  const varsBlock = queries.slice(varsStart, varsStart + 300);
  assert.match(varsBlock, /overwrite\?: boolean/);
  assert.match(
    queries,
    /mutationFn: \(\{ file, force, overwrite \}\) =>\s*api\.backup\.restore\(file, \{ force, overwrite \}\)/,
  );
});

test("BackupCard opens an overwrite confirmation and retries with overwrite=true only on confirm", () => {
  const card = read("../components/settings/BackupCard.tsx");
  // 用纯决策函数分流 force / overwrite / error。
  assert.match(card, /restoreErrorAction\(error, \{ overwrite \}\)/);
  assert.match(card, /import \{[\s\S]{0,500}restoreErrorAction,[\s\S]{0,500}\} from "@\/lib\/backup"/);
  // 状态与提交参数。
  assert.match(card, /const \[overwriteOpen, setOverwriteOpen\] = useState\(false\)/);
  assert.match(card, /const \[overwriteError, setOverwriteError\] = useState<string \| null>\(null\)/);
  assert.match(card, /const submitRestore = \(force: boolean, overwrite = false\) =>/);
  assert.match(card, /\{ file, force, overwrite \},/);
  // 409 分支只打开确认框，不重置文件 / 不自动重试。
  assert.match(
    card,
    /if \(action === "overwrite"\) \{[\s\S]{0,450}setOverwriteOpen\(true\);\s*return;\s*\}/,
  );
  const overwriteBranch = card.slice(
    card.indexOf('if (action === "overwrite")'),
    card.indexOf('if (action === "overwrite")') + 420,
  );
  assert.doesNotMatch(overwriteBranch, /resetSelection|setFile\(|submitRestore\(/);
  // 确认按钮才调用 handleOverwriteRestore → submitRestore(overwriteForce, true)。
  assert.match(
    card,
    /const handleOverwriteRestore = \(\) => \{[\s\S]{0,200}submitRestore\(overwriteForce, true\);/,
  );
  // 取消（关闭对话框）只清错误，不发起第二次提交。
  const dialogStart = card.indexOf("{/*\n       * 后端 4A 起");
  const dialogBlock = card.slice(dialogStart, dialogStart + 500);
  assert.match(dialogBlock, /onOpenChange=\{\(next\) => \{/);
  assert.match(dialogBlock, /setOverwriteOpen\(false\);\s*setOverwriteError\(null\);/);
  assert.doesNotMatch(dialogBlock, /submitRestore|handleOverwriteRestore/);
  // 对话框文案 / 按钮 / 错误提示。
  assert.match(card, /t\("settings\.backup\.overwriteTitle"\)/);
  assert.match(card, /t\("settings\.backup\.overwriteDesc"\)/);
  assert.match(card, /t\("settings\.backup\.overwriteAction"\)/);
  assert.match(card, /t\("settings\.backup\.overwriteActionPending"\)/);
  assert.match(card, /t\("settings\.backup\.overwriteError"\)/);
  // 错误 / 确认过程不清空文件选择：resetSelection 只在成功 / 显式清除时调用。
  const resetCalls = card.match(/resetSelection\(\)/g) ?? [];
  // 只有成功回调里调用 resetSelection()；显式清除按钮用引用 onClick={resetSelection}。
  assert.equal(resetCalls.length, 1);
  assert.match(card, /onClick=\{resetSelection\}/);
  const onErrorStart = card.indexOf("onError: (error) => {");
  const onErrorBlock = card.slice(onErrorStart, card.indexOf(");", onErrorStart));
  assert.doesNotMatch(onErrorBlock, /resetSelection/);
  // 保存 / 调度成功才清空选择并通知父组件。
  assert.match(
    card,
    /onSuccess: \(result\) => \{\s*resetSelection\(\);\s*onScheduled\(result\);/,
  );
});

test("pending digest is shown when the backend returns one", () => {
  const card = read("../components/settings/BackupCard.tsx");
  assert.match(card, /data-slot="backup-pending-sha256"/);
  assert.match(card, /pending\.sha256 \? \(/);
  assert.match(card, /t\("settings\.backup\.pendingDigest", \{\s*digest: pending\.sha256\.slice\(0, 12\),\s*\}\)/);
});

test("backup.restore_pending_exists and overlay copy exist in both locales", () => {
  for (const [dict, name] of [
    [zh, "zh"],
    [en, "en"],
  ]) {
    assert.equal(typeof dict.errors["backup.restore_pending_exists"], "string", `${name} errors`);
    assert.ok(dict.errors["backup.restore_pending_exists"].trim());
    for (const key of [
      "overwriteTitle",
      "overwriteDesc",
      "overwriteAction",
      "overwriteActionPending",
      "overwriteError",
      "pendingDigest",
    ]) {
      assert.equal(typeof dict.settings.backup[key], "string", `${name} backup.${key}`);
      assert.ok(dict.settings.backup[key].trim());
    }
  }
  assert.match(zh.errors["backup.restore_pending_exists"], /覆盖/);
  assert.match(en.errors["backup.restore_pending_exists"], /overwrite/i);
  assert.match(zh.settings.backup.overwriteTitle, /待恢复/);
  assert.match(en.settings.backup.overwriteTitle, /pending/i);
});
