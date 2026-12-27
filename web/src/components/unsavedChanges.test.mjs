/**
 * 未保存改动保护 + 证书新窗口 + 一次性 token 关闭确认的源码级回归。
 *
 * 纯逻辑（是否 dirty、哪个按钮触发确认）由浏览器截图脚本实测；这里锁定
 * 共享 guard / 确认框真的被接入，以及容易回退的几处文案与链接形态。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const guard = read("../lib/useUnsavedChangesGuard.ts");
const alert = read("./common/UnsavedChangesAlert.tsx");
const nodeForm = read("./nodes/NodeFormDialog.tsx");
const servers = read("../pages/Servers.tsx");
const serverEdit = read("./servers/ServerEditDialog.tsx");

const GUARDED_DIALOGS = [
  "./nodes/NodeFormDialog.tsx",
  "./servers/ServerEditDialog.tsx",
  "./packages/PackageFormDialog.tsx",
  "./rules/RuleTemplateFormDialog.tsx",
  "./users/UserFormDialog.tsx",
  "./certificates/CertificateFormDialog.tsx",
  "./forwards/ForwardFormDialog.tsx",
  "./outbounds/OutboundFormDialog.tsx",
  "./outbounds/RoutingRuleFormDialog.tsx",
  "./chains/ChainFormDialog.tsx",
  "./chains/ChainTemplateFormDialog.tsx",
  "./chains/ChainFromTemplateDialog.tsx",
  "./settings/SubscriptionTemplateFormDialog.tsx",
  "./me/MyChainFormDialog.tsx",
  "./me/MyChainEditDialog.tsx",
  "./me/MyForwardFormDialog.tsx",
];

test("the shared guard asks before closing dirty forms and warns on unload", () => {
  assert.match(guard, /beforeunload/);
  assert.match(guard, /event\.preventDefault\(\)/);
  assert.match(guard, /if \(dirty\) \{\s*setConfirmOpen\(true\);\s*return;/);
  assert.match(guard, /if \(pending\) return;/);
  assert.match(alert, /common\.unsavedChangesTitle/);
  assert.match(alert, /onDiscard/);
});

test("all resource form dialogs route close through the unsaved guard", () => {
  for (const file of GUARDED_DIALOGS) {
    assert.ok(existsSync(fileURLToPath(new URL(file, import.meta.url))), file);
    const source = read(file);
    assert.match(source, /useUnsavedChangesGuard\(/, `${file} missing hook`);
    assert.match(source, /UnsavedChangesAlert/, `${file} missing confirm alert`);
    assert.match(
      source,
      /<Dialog[\s\S]{0,160}onOpenChange=\{unsavedGuard\.handleOpenChange\}/,
      `${file} bypasses the guard on Dialog close`,
    );
  }
});

test("unsaved copy exists in both locales", () => {
  for (const locale of [zh, en]) {
    for (const key of [
      "unsavedChangesTitle",
      "unsavedChangesDesc",
      "keepEditing",
      "discardChanges",
    ]) {
      assert.equal(typeof locale.common[key], "string", key);
    }
  }
  assert.equal(zh.common.keepEditing, "继续编辑");
  assert.equal(en.common.discardChanges, "Discard changes");
});

test("certificate link opens a new window and keeps the node form mounted", () => {
  assert.match(nodeForm, /data-slot="cert-new-window-link"/);
  assert.match(nodeForm, /href="\/settings\?tab=certificates"/);
  assert.match(nodeForm, /target="_blank"/);
  assert.match(nodeForm, /rel="noopener noreferrer"/);
  assert.doesNotMatch(nodeForm, /<Link[\s\S]{0,120}to="\/settings\?tab=certificates"/);
  // 从证书窗口返回后刷新证书列表（全局 refetchOnWindowFocus 是 false）。
  assert.match(nodeForm, /window\.addEventListener\("focus", refresh\)/);
  assert.match(nodeForm, /certificatesRefetch\(\)/);
});

test("server edit and create forms guard unsaved input", () => {
  assert.match(serverEdit, /useUnsavedChangesGuard\(\{/);
  assert.match(serverEdit, /const dirty =[\s\S]{0,400}name !== server\.name/);
  assert.match(servers, /const createGuard = useUnsavedChangesGuard\(\{/);
  assert.match(servers, /dirty: createDirty/);
  assert.match(servers, /onClick=\{\(\) => createGuard\.handleOpenChange\(false\)\}/);
});

test("closing the one-time token dialog requires explicit confirmation unless copied", () => {
  assert.match(servers, /const \[tokenCopied, setTokenCopied\] = useState\(false\)/);
  assert.match(servers, /const tokenGuard = useUnsavedChangesGuard\(\{/);
  assert.match(servers, /dirty: Boolean\(created\) && !tokenCopied/);
  assert.match(servers, /if \(created\) setTokenCopied\(true\)/);
  assert.match(servers, /title=\{t\("servers\.tokenDialog\.closeTitle"\)\}/);
  assert.match(servers, /description=\{t\("servers\.tokenDialog\.closeDesc"\)\}/);
  assert.match(servers, /confirmLabel=\{t\("servers\.tokenDialog\.closeConfirm"\)\}/);
  // 点「我已保存」是显式确认，直接关闭，不再套一层确认。
  assert.match(
    servers,
    /<Button onClick=\{\(\) => handleTokenOpenChange\(false\)\}>\s*\{t\("servers\.tokenDialog\.saved"\)\}/,
  );
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.servers.tokenDialog.closeTitle, "string");
    assert.equal(typeof locale.servers.tokenDialog.closeDesc, "string");
  }
});

test("resetting a connection token guards closing until the token or command is copied", () => {
  const resetDialog = read("./servers/ServerTokenResetDialog.tsx");
  assert.match(resetDialog, /import \{ UnsavedChangesAlert \} from "@\/components\/common\/UnsavedChangesAlert"/);
  assert.match(resetDialog, /const \[tokenCopied, setTokenCopied\] = useState\(false\)/);
  assert.match(resetDialog, /const \[commandCopied, setCommandCopied\] = useState\(false\)/);
  assert.match(resetDialog, /const unsavedGuard = useUnsavedChangesGuard\(\{/);
  // dirty：新 token 已返回，且 token / 命令都还没复制 → 关闭前确认。
  assert.match(
    resetDialog,
    /dirty: result !== null && !tokenCopied && !commandCopied/,
  );
  assert.match(resetDialog, /pending: resetToken\.isPending/);
  // Esc / 遮罩 / 右上角关闭都经过 guard；「完成」也走 guard，而不是直接关闭。
  assert.match(resetDialog, /<Dialog open=\{open\} onOpenChange=\{unsavedGuard\.handleOpenChange\}>/);
  assert.match(
    resetDialog,
    /<Button onClick=\{\(\) => unsavedGuard\.handleOpenChange\(false\)\}>\s*\{t\("servers\.tokenReset\.done"\)\}/,
  );
  assert.match(resetDialog, /<UnsavedChangesAlert/);
  assert.match(resetDialog, /open=\{unsavedGuard\.confirmOpen\}/);
  assert.match(resetDialog, /onDiscard=\{unsavedGuard\.discard\}/);
  assert.match(resetDialog, /title=\{t\("servers\.tokenDialog\.closeTitle"\)\}/);
  assert.match(resetDialog, /description=\{t\("servers\.tokenDialog\.closeDesc"\)\}/);
  // 复制成功才解除 dirty：token 与安装命令分别置位。
  assert.match(resetDialog, /if \(kind === "token"\) setTokenCopied\(true\);/);
  assert.match(resetDialog, /else setCommandCopied\(true\);/);
  // 未成功返回 token 时（还没有 result）不拦截关闭。
  assert.doesNotMatch(resetDialog, /dirty: true/);
});
