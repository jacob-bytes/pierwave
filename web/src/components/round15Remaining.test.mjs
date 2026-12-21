/**
 * Round 15 remaining P2/P3 regressions:
 * - apply confirmation refetches chain / topology snapshots;
 * - offline wait copy substitutes the saved version;
 * - server edit apply failures are not dropped and Servers mounts the notice;
 * - neutral rate-missing copy;
 * - bilingual copy for certificate references, multiline rules and reserved
 *   proxy group names.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const WATCHER = read("components/servers/ApplyPendingWatcher.tsx");
const QUERIES = read("lib/queries.ts");
const SERVERS = read("pages/Servers.tsx");
const EDIT_DIALOG = read("components/servers/ServerEditDialog.tsx");
const ZH = read("i18n/zh-CN.ts");
const EN = read("i18n/en.ts");

test("apply confirmation invalidates chain (and its topology) queries", () => {
  assert.match(
    WATCHER,
    /const invalidateChainViews = useCallback\(\(\) => \{[\s\S]{0,260}queryClient\.invalidateQueries\(\{ queryKey: queryKeys\.chains \}\)/,
  );
  assert.match(
    WATCHER,
    /queryClient\.invalidateQueries\(\{ queryKey: queryKeys\.servers \}\)/,
  );
  // phase ok（Agent 确认）与 applied=true（同步确认）两条路径都要刷新。
  assert.match(WATCHER, /phase === "ok"[\s\S]{0,320}invalidateChainViews\(\)/);
  assert.match(
    WATCHER,
    /isApplyConfirmedResponse\(response\)[\s\S]{0,220}invalidateChainViews\(\)/,
  );
});

test("offline wait copy substitutes the saved version in both languages", () => {
  assert.match(
    WATCHER,
    /t\("applyWatch\.offlineDesc", \{ version: watch\.version \}\)/,
  );
  assert.doesNotMatch(WATCHER, /t\("applyWatch\.offlineDesc"\)/);
  assert.match(ZH, /offlineDesc:[\s\S]{0,120}版本 v\{version\} 已保存/);
  assert.match(EN, /offlineDesc:[\s\S]{0,160}Version v\{version\} is saved/);
});

test("server edits keep the apply result and render the shared notice", () => {
  assert.match(
    QUERIES,
    /export function useUpdateServer\(\) \{[\s\S]{0,500}const applyWatch = useApplyPendingWatcher\(\);/,
  );
  assert.match(
    QUERIES,
    /export function useUpdateServer\(\) \{[\s\S]{0,900}trackApplyRequest\(\s*applyWatch,[\s\S]{0,160}api\.updateServer\(id, input\)/,
  );
  assert.match(SERVERS, /useApplyPendingWatcher/);
  assert.match(SERVERS, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/);
  assert.match(EDIT_DIALOG, /isApplySavedFailureError/);
  assert.match(EDIT_DIALOG, /isApplySavedFailureError\(submitError\)[\s\S]{0,160}onOpenChange\(false\)/);
});

test("missing rate data is described neutrally in both languages", () => {
  assert.match(ZH, /rateUnknown: "暂无速率数据"/);
  assert.doesNotMatch(ZH, /rateUnknown:[^\n]*旧 Agent/);
  assert.match(EN, /rateUnknown: "No rate data available"/);
});

test("certificate delete copy covers nodes or chains bilingually", () => {
  assert.match(ZH, /"certificate\.in_use": "该证书被 \{references\} 个节点或链引用/);
  assert.match(
    EN,
    /"certificate\.in_use": "This certificate is referenced by \{references\} nodes or chains/,
  );
});

test("new rule / group validation keys exist in both dictionaries", () => {
  assert.match(ZH, /"rule_template\.rule_multiline":/);
  assert.match(EN, /"rule_template\.rule_multiline":/);
  assert.match(ZH, /换行/);
  assert.match(EN, /line break/i);
  assert.match(ZH, /"subscription_template\.group_name_reserved":/);
  assert.match(EN, /"subscription_template\.group_name_reserved":/);
  assert.match(ZH, /direct \/ selector \/ blocker \/ AUTO/);
  assert.match(EN, /direct \/ selector \/ blocker \/ AUTO/);
});

test("chain template request failures show an error state, not an empty state", () => {
  const CARD = read("components/me/MyChainsCard.tsx");
  assert.match(
    CARD,
    /templates\.isError \? \([\s\S]{0,240}ListError[\s\S]{0,320}templatesLoadFailed/,
  );
  assert.match(CARD, /templates\.isError \? \([\s\S]{0,400}templateLoadError/);
  assert.match(CARD, /onRetry=\{\(\) => void templates\.refetch\(\)\}/);
  assert.match(CARD, /!templates\.isPending && !templates\.isError/);
  assert.match(ZH, /templatesLoadFailed: "转发链模板加载失败"/);
  assert.match(EN, /templatesLoadFailed: "Could not load the forward chain templates"/);
});
