import assert from "node:assert/strict";
import test from "node:test";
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

function readRepo(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../../../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("backup encryption key notice and restore consequences are in both locales", () => {
  for (const dictionary of [zh, en]) {
    const backup = dictionary.settings.backup;
    for (const key of [
      "confirmListLabel",
      "confirmPasswords",
      "confirmTokens",
      "confirmSessions",
    ]) {
      assert.equal(typeof backup[key], "string", key);
      assert.ok(backup[key].length > 0, key);
    }
    assert.match(backup.encrypt.keyNotice, /secret\.key/);
  }
  assert.match(zh.settings.backup.encrypt.keyNotice, /同一份 secret\.key/);
  assert.match(zh.settings.backup.confirmPasswords, /密码/);
  assert.match(zh.settings.backup.confirmTokens, /API Token/);
  assert.match(zh.settings.backup.confirmSessions, /会话/);
  assert.match(en.settings.backup.confirmPasswords, /password/i);
  assert.match(en.settings.backup.confirmTokens, /token/i);
  assert.match(en.settings.backup.confirmSessions, /session/i);
});

test("BackupCard renders the key notice and all three restore consequences", () => {
  const source = read("components/settings/BackupCard.tsx");
  assert.match(source, /settings\.backup\.encrypt\.keyNotice/);
  assert.match(source, /settings\.backup\.confirmListLabel/);
  assert.match(source, /settings\.backup\.confirmPasswords/);
  assert.match(source, /settings\.backup\.confirmTokens/);
  assert.match(source, /settings\.backup\.confirmSessions/);
  assert.match(source, /backup-secret-key-notice/);
});

test("immediate backup timeout covers the synchronous backend upload limit", () => {
  const api = read("lib/api.ts");
  assert.match(api, /export const BACKUP_REMOTE_RUN_TIMEOUT_MS = 16 \* 60_000/);
  const literal = api.match(
    /export const BACKUP_REMOTE_RUN_TIMEOUT_MS = (\d[\d_]*) \* (\d[\d_]*)/,
  );
  assert.ok(literal);
  const timeoutMs =
    Number(literal[1].replaceAll("_", "")) *
    Number(literal[2].replaceAll("_", ""));
  assert.ok(timeoutMs >= 15 * 60_000, "至少覆盖后端约 15 分钟同步上传");
  assert.match(
    api,
    /"\/api\/v1\/backup\/remote\/run",[\s\S]{0,220}signal: AbortSignal\.timeout\(BACKUP_REMOTE_RUN_TIMEOUT_MS\)/,
  );
  // 后端契约：单次 300s × 最多 3 次 + 退避（2s/4s）≈ 906s；前端必须大于它。
  const webdav = readRepo("crates/master/src/webdav.rs");
  assert.match(webdav, /const REQUEST_TIMEOUT: Duration = Duration::from_secs\(300\)/);
  const state = readRepo("crates/master/src/state.rs");
  assert.match(state, /max_attempts: 3/);
  assert.ok(timeoutMs > 3 * 300_000 + 6_000);
});

test("session TTL shortening applies to already issued sessions on the next check", () => {
  const repo = readRepo("crates/domain/src/repo.rs");
  assert.match(repo, /pub async fn authenticate_with_ttl/);
  assert.match(repo, /s\.created_at \+ \? > \?/);
  const auth = readRepo("crates/master/src/auth.rs");
  assert.match(auth, /authenticate_with_ttl\(&state\.db\.pool, &token, session_ttl_secs\)/);
  assert.match(auth, /get_or_load\(&state\.db\)[\s\S]{0,120}session_ttl_secs/);
  const testSource = readRepo("crates/master/src/routes/settings.rs");
  assert.match(
    testSource,
    /shortening_session_ttl_invalidates_already_issued_sessions_on_next_check/,
  );
});

test("sing-box shortcut defaults to the full config and the fragment copy reflects 1.12+ support", () => {
  const clients = read("lib/subscriptionClients.ts");
  assert.match(clients, /\{ id: "singbox", format: "singbox-full" \}/);
  // 片段已适配 sing-box 1.12+（rule_set / action: reject），不再标成「仅兼容旧版」，
  // 也不再提示 1.13+ 会拒绝加载；推荐项仍是完整配置。
  assert.match(clients, /片段已适配 1\.12\+/);
  for (const dictionary of [zh, en]) {
    assert.match(dictionary.subscriptions.formats.singbox, /片段|fragment/i);
    assert.doesNotMatch(
      dictionary.subscriptions.formats.singbox,
      /仅兼容旧版|legacy only/i,
    );
    assert.match(
      dictionary.subscriptions.formatDescriptions.singbox,
      /1\.12\+/,
    );
    assert.match(
      dictionary.subscriptions.formatDescriptions.singbox,
      /完整配置|full config/i,
    );
    assert.match(
      dictionary.subscriptions.formatDescriptions.singboxFull,
      /1\.12\+/,
    );
    const notice =
      dictionary.subscriptions.formatDescriptions.singboxLegacyNotice;
    assert.match(notice, /1\.12\+/);
    assert.match(notice, /完整配置|full config/i);
    assert.doesNotMatch(notice, /1\.13/);
    assert.doesNotMatch(notice, /会拒绝|refuses|rejects/i);
  }
  const mePage = read("pages/me/Subscription.tsx");
  assert.match(mePage, /format === "singbox"[\s\S]{0,400}singboxLegacyNotice/);
  const sheet = read("components/users/UserSubscriptionSheet.tsx");
  assert.match(sheet, /format === "singbox"[\s\S]{0,400}singboxLegacyNotice/);
  // 既有片段格式仍保留在选择列表里。
  const formats = read("lib/subscriptionFormats.ts");
  assert.match(formats, /"singbox",/);
});

test("redeem codes expose a revoke API, UI and explicit template-delete protection", () => {
  const api = read("lib/api.ts");
  assert.match(api, /revokeRedeemCode: \(code: string\)/);
  assert.match(api, /\/api\/v1\/redeem-codes\/\$\{encodeURIComponent\(code\)\}\/revoke/);
  const queries = read("lib/queries.ts");
  assert.match(queries, /export function useRevokeRedeemCode\(\)/);
  const dialog = read("components/packages/RedeemCodesDialog.tsx");
  assert.match(dialog, /useRevokeRedeemCode\(\)/);
  assert.match(dialog, /packages\.redeem\.revokeTitle/);
  assert.match(dialog, /packages\.redeem\.revokeAction/);
  assert.match(dialog, /confirmRevoke/);
  const migration = readRepo(
    "crates/domain/migrations/0100_redeem_code_revoked_at.sql",
  );
  assert.match(migration, /ALTER TABLE redeem_codes ADD COLUMN revoked_at INTEGER NULL/);
  const route = readRepo("crates/master/src/routes/store.rs");
  assert.match(route, /pub async fn revoke_redeem_code/);
  assert.match(route, /RevokeRedeemOutcome::Used/);
  const app = readRepo("crates/master/src/app.rs");
  assert.match(app, /\/api\/v1\/redeem-codes\/\{code\}\/revoke/);
  assert.equal(typeof zh.errors["redeem_code.used"], "string");
  assert.equal(typeof en.errors["redeem_code.used"], "string");
  assert.equal(typeof zh.errors["package.open_redeem_codes"], "string");
  assert.equal(typeof en.errors["package.open_redeem_codes"], "string");
  for (const dictionary of [zh, en]) {
    for (const key of ["revoke", "revokeTitle", "revokeDesc", "revokeAction", "revokedStatus"]) {
      assert.equal(typeof dictionary.packages.redeem[key], "string", key);
    }
  }
});

test("admin orders show a full copyable order id and the note column", () => {
  const orders = read("pages/Orders.tsx");
  assert.match(orders, /const COLUMN_COUNT = 8/);
  assert.match(orders, /function renderOrderId\(order: Order\)/);
  assert.match(orders, /function renderNote\(order: Order\)/);
  assert.match(orders, /<CopyButton[\s\S]{0,120}value=\{order\.id\}/);
  assert.match(orders, /orders\.columns\.id/);
  assert.match(orders, /orders\.columns\.note/);
  const store = read("lib/store.ts");
  assert.match(store, /return userNames\?\.get\(id\) \?\? id;/);
  for (const dictionary of [zh, en]) {
    assert.equal(typeof dictionary.orders.columns.id, "string");
    assert.equal(typeof dictionary.orders.columns.note, "string");
  }
});
