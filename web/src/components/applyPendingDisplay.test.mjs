/**
 * apply_pending 的统一等待 / 失败红框 / 30s 超时：
 * - 只有一份 `useApplyPendingWatcher` + `ApplyPendingNotice` 实现；
 * - 所有会返回 apply 字段的写页面都挂上全局提示，mutation 在返回 pending
 *   时统一上报目标版本（含多服务器 apply_targets）；
 * - 节点页旧的页面级轮询已移除，不再复制多份等待逻辑。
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

const HOOK = read("lib/useApplyPendingWatcher.ts");
const PURIST = read("lib/applyProgress.ts");
const WATCHER = read("components/servers/ApplyPendingWatcher.tsx");
const APP_SHELL = read("components/AppShell.tsx");
const QUERIES = read("lib/queries.ts");
const NODES = read("pages/Nodes.tsx");
const NODE_FORM = read("components/nodes/NodeFormDialog.tsx");
const DELETE_DIALOG = read("components/nodes/DeleteNodeDialog.tsx");
const BADGES = read("components/nodes/NodeProblemBadges.tsx");
const APPLY_STATUS = read("components/servers/ApplyStatus.tsx");
const ZH = read("i18n/zh-CN.ts");
const EN = read("i18n/en.ts");

test("one shared watcher hook drives a single poller and 30s timeout", () => {
  assert.match(HOOK, /export function useApplyPendingWatcher\(\)/);
  assert.match(WATCHER, /export function ApplyPendingProvider\(/);
  assert.match(WATCHER, /export function ApplyPendingNotice\(/);
  assert.match(WATCHER, /useServers\([\s\S]{0,160}canPollServers && withinDeadline \? APPLY_POLL_INTERVAL_MS : undefined/);
  assert.match(WATCHER, /APPLY_FOLLOW_TIMEOUT_MS/);
  assert.match(APP_SHELL, /<ApplyPendingProvider canPollServers=\{isAdmin\}>/);
  assert.match(WATCHER, /data-slot="apply-watch"/);
  assert.match(WATCHER, /data-phase=\{phase\}/);
  assert.match(WATCHER, /data-slot="apply-error"/);
  assert.match(WATCHER, /failedState\.error \?\? t\("applyWatch\.noError"\)/);
  // failed 必须是红色 destructive 框并原样输出 apply_error。
  assert.match(
    WATCHER,
    /data-phase="failed"[\s\S]{0,200}border-destructive\/40 bg-destructive\/5/,
  );
  assert.match(WATCHER, /t\("applyWatch\.timeoutTitle"/);
});

test("every apply-writing page mounts the shared notice hook", () => {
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
    "pages/me/Forwards.tsx",
    "pages/me/Store.tsx",
  ]) {
    const source = read(page);
    assert.match(source, /useApplyPendingWatcher/, page);
    assert.match(source, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/, page);
  }
});

test("all apply-returning mutation categories report through the shared hook", () => {
  // 节点 / 出站 / 路由 / 转发 / 链 / 用户 / 套餐绑定续费 / 订单履约 / 兑换。
  for (const hook of [
    "useCreateNode",
    "useUpdateNode",
    "useDeleteNode",
    "useUpdateServer",
    "useCreateOutbound",
    "useUpdateOutbound",
    "useDeleteOutbound",
    "useCreateRoutingRule",
    "useUpdateRoutingRule",
    "useDeleteRoutingRule",
    "useReorderRoutingRules",
    "useCreateForward",
    "useUpdateForward",
    "useDeleteForward",
    "useCreateChain",
    "useUpdateChain",
    "useDeleteChain",
    "useUpdateUser",
    "useDeleteUser",
    "useBindUserPackage",
    "useBindUserPackageForCreate",
    "useUpdateUserPackage",
    "useUnbindUserPackage",
    "useBatchRenewUserPackages",
    "useBatchDisableOverQuotaUsers",
    "useFulfillOrder",
    "useRedeemStoreCode",
    "useCreateMyForward",
    "useUpdateMyForward",
    "useDeleteMyForward",
    "useCreateMyChain",
    "useUpdateMyChain",
    "useDeleteMyChain",
  ]) {
    const start = QUERIES.indexOf(`export function ${hook}(`);
    assert.notEqual(start, -1, `${hook} 必须存在`);
    const next = QUERIES.indexOf("\nexport function ", start + 1);
    const block = QUERIES.slice(start, next === -1 ? undefined : next);
    assert.match(block, /const applyWatch = useApplyPendingWatcher\(\);/, hook);
    assert.match(block, /trackApplyRequest\(\s*applyWatch/, hook);
  }
});

test("Nodes no longer duplicates the old page-level apply polling", () => {
  assert.doesNotMatch(NODES, /applyWatchPhase\(applyWatch, server, applyWatchNow\)/);
  assert.doesNotMatch(NODES, /setApplyWatch\(/);
  assert.match(NODES, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/);
  assert.match(NODE_FORM, /result\.applied === false/);
  assert.doesNotMatch(NODE_FORM, /onApplyPending/);
  assert.doesNotMatch(DELETE_DIALOG, /onApplyPending/);
  // action 文案仍提示等待；旧测试保留文案约束。
  assert.match(ZH, /applyPending:[\s\S]{0,160}最多自动重试 1 次/);
  assert.match(EN, /applyPending:[\s\S]{0,260}retries automatically once/);
});

test("apply_failed has its own destructive badge, not the skipped-node wording", () => {
  assert.match(BADGES, /problem\.code === "node\.apply_failed"/);
  assert.match(BADGES, /nodes\.issues\.applyFailedWithServer/);
  assert.match(BADGES, /applyFailed\s*\?[\s\S]{0,200}border-destructive/);
  assert.match(ZH, /applyFailed: "配置应用失败"/);
  assert.match(EN, /applyFailed: "Config apply failed"/);
  assert.match(
    APPLY_STATUS,
    /summary\.status === "failed"[\s\S]{0,160}border-destructive\/40 bg-destructive\/5/,
  );
  assert.match(APPLY_STATUS, /\{summary\.error\}/);
});

test("shared apply watch copy exists in both languages and keeps raw error", () => {
  assert.match(ZH, /applyWatch:[\s\S]{0,400}pendingTitle: "等待 Agent 确认应用/);
  assert.match(EN, /applyWatch:[\s\S]{0,500}pendingTitle: "Waiting for the Agent/);
  // 手动应用时 Agent 离线必须明确等待 + 上线后自动下发，而不是已成功。
  assert.match(ZH, /offlineTitle: "等待 Agent 确认（Agent 不在线，上线后自动下发）"/);
  assert.match(ZH, /offlineDesc:[\s\S]{0,140}上线后会自动收到并应用/);
  assert.match(EN, /offlineTitle:[\s\S]{0,140}Agent offline; it will apply automatically when online/);
  assert.match(EN, /offlineDesc:[\s\S]{0,220}automatically once it comes online/);
  assert.match(WATCHER, /isApplyOfflineResponse/);
  assert.match(WATCHER, /applyInlineFailureFromResponse/);
  assert.match(WATCHER, /offlineTitle/);
  assert.match(WATCHER, /data-offline=/);
  assert.match(ZH, /timeoutTitle:[\s\S]{0,80}等待应用结果超时/);
  assert.match(EN, /timeoutTitle:[\s\S]{0,100}Timed out waiting for the apply result/);
  assert.match(PURIST, /applyWatchTargetsFromResponse/);
  assert.match(PURIST, /applyWatchTargetsPhase/);
});

test("member write failure list is shown to admins and 502 closes the dialog", () => {
  const HOOK = read("lib/useApplyPendingWatcher.ts");
  const WATCHER = read("components/servers/ApplyPendingWatcher.tsx");
  const QUERIES = read("lib/queries.ts");
  // 200 + applied=false + apply_failures：解析逐台失败并展示列表。
  assert.match(WATCHER, /applyFailuresFromResponse/);
  assert.match(WATCHER, /data-slot="apply-failures"/);
  assert.match(WATCHER, /data-slot="apply-failure-row"/);
  assert.match(WATCHER, /savedFailedTitle/);
  // 502 apply.failed：原样展示 + 刷新列表（trackError 里 invalidate）。
  assert.match(WATCHER, /queryClient\.invalidateQueries\(\)/);
  assert.match(HOOK, /isApplySavedFailureError/);
  // 对话框在「已保存、应用失败」时关闭，避免重复创建。
  for (const file of [
    "components/nodes/NodeFormDialog.tsx",
    "components/outbounds/OutboundFormDialog.tsx",
    "components/forwards/ForwardFormDialog.tsx",
    "components/chains/ChainFormDialog.tsx",
    "components/users/UserFormDialog.tsx",
    "components/overview/BatchRenewDialog.tsx",
  ]) {
    const source = read(file);
    assert.match(source, /isApplySavedFailureError/, file);
    assert.match(source, /onOpenChange\(false\)/, file);
  }
  // 会员兑换也接入 apply watcher：写库成功但 Agent 尚未确认时只显示中性
  // 「已保存 / 等待生效」，失败细节仅管理员可见（由 Provider 按角色区分）。
  const redeemStart = QUERIES.indexOf("export function useRedeemStoreCode()");
  const redeemEnd = QUERIES.indexOf("\nexport function ", redeemStart + 1);
  const redeemBlock = QUERIES.slice(redeemStart, redeemEnd);
  assert.match(redeemBlock, /const applyWatch = useApplyPendingWatcher\(\);/);
  assert.match(
    redeemBlock,
    /trackApplyRequest\(applyWatch, \(\) => api\.me\.store\.redeem\(code\)\)/,
  );
  assert.match(redeemBlock, /api\.me\.store\.redeem\(code\)/);
  const REDEEM_DIALOG = read("components/me/store/StoreRedeemDialog.tsx");
  assert.match(REDEEM_DIALOG, /isApplyPendingResponse\(result\)/);
  assert.match(REDEEM_DIALOG, /t\("me\.store\.redeem\.applyPending"\)/);
  assert.match(REDEEM_DIALOG, /<ApplyPendingNotice watcher=\{applyWatch\} \/>/);
});

test("mock redeem response applied:false + apply_pending:true maps to member saved state", async () => {
  const { isApplyPendingResponse, applyWatchTargetsFromResponse } = await import(
    "../lib/applyProgress.ts"
  );
  const response = {
    package_instance_id: "p1",
    package_name: "月卡",
    expires_at: 1_900_000_000,
    period_days: 30,
    stacked: true,
    applied: false,
    apply_pending: true,
    config_version: 12,
    apply_targets: [{ server_id: "s1", config_version: 12 }],
  };
  assert.equal(isApplyPendingResponse(response), true);
  assert.deepEqual(applyWatchTargetsFromResponse(response), [
    { serverId: "s1", version: 12 },
  ]);
  // 会员端不会进入管理员失败列表展示；Provider 对 canPollServers=false
  // 的响应只设置 passive saved。
  const WATCHER = read("components/servers/ApplyPendingWatcher.tsx");
  assert.match(WATCHER, /if \(!canPollServers\) \{/);
  assert.match(WATCHER, /passive: !canPollServers/);
  assert.match(WATCHER, /if \(!pendingApply && failures\.length === 0 && !inlineFailure\) return false;/);
});

test("write requests have a longer timeout than the master apply wait", () => {
  const api = read("lib/api.ts");
  assert.match(api, /requestTimeoutMs\(init\?\.method\)/);
  const timeout = read("lib/requestTimeout.ts");
  assert.match(timeout, /REQUEST_TIMEOUT_MS = 15_000/);
  assert.match(timeout, /WRITE_TIMEOUT_MS = 45_000/);
});

test("members get the neutral saved notice without polling or a 30s timeout", () => {
  // 会员没有 GET /servers 权限：写入返回 pending 后立即显示中性提示，不能
  // 进入 loading 30 秒再报红「请检查 Agent 是否在线」。
  assert.match(WATCHER, /passive: !canPollServers/);
  assert.match(WATCHER, /watch\.passive/);
  assert.match(WATCHER, /data-phase="saved"/);
  assert.match(WATCHER, /circlecheckicon|CircleCheckIcon/i);
  assert.match(WATCHER, /t\("applyWatch\.memberSavedTitle"\)/);
  assert.match(WATCHER, /t\("applyWatch\.memberSavedDesc"\)/);
  assert.match(APP_SHELL, /canPollServers=\{isAdmin\}/);
  assert.match(PURIST, /passive\?: boolean/);
  assert.match(ZH, /memberSavedTitle: "已保存，Agent 上线后自动生效"/);
  assert.match(
    ZH,
    /memberSavedDesc:[\s\S]{0,120}Agent 上线后会自动收到并应用/,
  );
  assert.match(
    EN,
    /memberSavedTitle: "Saved — applies automatically once the Agent is online"/,
  );
  assert.match(
    EN,
    /memberSavedDesc:[\s\S]{0,200}receive and apply it automatically once it comes online/,
  );
  // 会员仍然不轮询服务器接口。
  assert.match(
    WATCHER,
    /useServers\([\s\S]{0,160}canPollServers && withinDeadline \? APPLY_POLL_INTERVAL_MS : undefined/,
  );
});
