import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const card = read("components/me/AccountActivityCard.tsx");
const list = read("components/me/AccountActivityList.tsx");
const adminList = read("components/sessions/SessionList.tsx");
const queries = read("lib/queries.ts");
const protect = read("lib/oneClickProtect.ts");
const resetDialog = read("components/me/ResetSubscriptionDialog.tsx");

test("any successful reset dismisses the now-stale leak warning", () => {
  // 订阅页与预警条共用同一个确认框：旧链接失效后，「可能被他人使用」
  // 说的是刚被替换掉的链接，本次会话内不应再出现。
  assert.match(
    resetDialog,
    /dismissSubscriptionAlertForSession\(undefined, username\)/,
  );
  // 账户动态卡仍要把本地 state 收起，避免等待重新拉取时闪回。
  assert.match(card, /onResetSuccess=\{\(\) => setAlertDismissed\(true\)\}/);
  // 预警条重置成功后该条提示会消失，焦点回退到卡头的「一键防护」。
  assert.match(card, /resetFocus\.restore\(protectButtonRef\.current\)/);
});

test("the member timeline protects the current session", () => {
  // 当前设备行只展示、不渲染退出按钮；管理端共享列表的行为不变。
  assert.match(list, /\{session\.current \? null : \(/);
  assert.match(list, /data-current=\{session\.current \? "true" : undefined\}/);
  assert.match(list, /sessions\.current/);
  assert.match(adminList, /SessionList/);
});

test("one-click protect is the only destructive header action", () => {
  assert.match(card, /data-slot="me-one-click-protect"/);
  assert.doesNotMatch(card, /data-slot="me-revoke-others"/);
  // 文案左、动作右，动作在列表之前且不在滚动容器里。
  const title = card.indexOf('t("me.accountActivity.title")');
  const button = card.indexOf('data-slot="me-one-click-protect"');
  const listMount = card.indexOf("<AccountActivityList");
  const header = card.indexOf("<CardHeader");
  assert.ok(header > -1 && title > header && button > title && button < listMount);
});

test("the confirm dialog states both consequences and keeps this device signed in", () => {
  assert.match(card, /t\("me\.accountActivity\.protect\.title"\)/);
  assert.match(card, /t\("me\.accountActivity\.protect\.desc"\)/);
  assert.match(card, /t\("me\.accountActivity\.protect\.confirm"\)/);
  assert.match(card, /AlertDialogDescription/);
  assert.match(card, /AlertDialogAction/);
  // 二次确认是实心破坏性动作；取消与确认都禁用 loading。
  assert.match(card, /variant="destructive-solid"/);
  assert.match(card, /disabled=\{protect\.isPending\}/);
});

test("protect runs revoke others before reset and never hides a failed step", () => {
  assert.match(queries, /export function useOneClickProtect\(/);
  assert.match(queries, /runOneClickProtect\(\{/);
  assert.match(queries, /revokeOthers: \(\) => api\.sessions\.revokeOthers\(\)/);
  assert.match(queries, /resetSubscription: \(\) => api\.me\.resetSubscription\(\)/);
  // 顺序写在纯函数里：先 revoke，再 reset。
  assert.match(protect, /await deps\.revokeOthers\(\)/);
  assert.match(protect, /await deps\.resetSubscription\(\)/);
  assert.ok(
    protect.indexOf("deps.revokeOthers") < protect.indexOf("deps.resetSubscription"),
  );
  assert.match(protect, /new OneClickProtectError\("revoke"/);
  assert.match(protect, /new OneClickProtectError\("reset"/);

  // UI 区分「踢人失败」与「踢人成功但重置失败」，并给出重试提示。
  assert.match(card, /error instanceof OneClickProtectError/);
  assert.match(card, /protect\.revokeFailed/);
  assert.match(card, /protect\.resetFailed/);
  assert.match(card, /role="alert"/);
  assert.match(card, /data-slot="me-one-click-protect-error"/);
  assert.match(card, /toast\.error\(message\)/);
  assert.match(card, /toast\.success\(message\)/);
});

test("protect and reset refresh sessions, summary and the alert", () => {
  assert.match(
    queries,
    /onSuccess: \(\) => \{\s*void queryClient\.invalidateQueries\(\{ queryKey: queryKeys\.sessions \}\)/s,
  );
  assert.match(
    queries,
    /onSuccess: \(\) => \{\s*void queryClient\.invalidateQueries\(\{ queryKey: queryKeys\.me \}\)/s,
  );
  assert.match(queries, /queryKeys\.meSubscriptionAlert/);
  // 第二步失败时第一步已经生效：错误路径刷新会话列表。
  assert.match(
    queries,
    /onError: \(\) => \{\s*\/\/ revoke[\s\S]*?invalidateQueries\(\{ queryKey: queryKeys\.sessions \}\)/,
  );
});

test("single-session revoke keeps a confirmation and never swallows errors", () => {
  assert.match(list, /t\("sessions\.kickDesc"\)/);
  assert.match(list, /t\("sessions\.kickConfirm"\)/);
  assert.match(list, /variant="destructive-solid"/);
  assert.match(list, /Loader2Icon/);
  assert.match(list, /sessions\.kicking/);
  assert.match(list, /sessions\.kickAria/);
  assert.match(card, /toast\.success\(t\("sessions\.kicked"/);
  assert.match(card, /toast\.error\(errorText\(error, t\("sessions\.kickFailed"\)\)\)/);
  assert.match(queries, /export function useRevokeSession/);
});

test("rows keep device, times and IP without overflowing at 390", () => {
  // 设备摘要 + 登录时间 + 最近活跃 + IP 都在同一行组里。
  assert.match(list, /deviceSummary\(session\.user_agent\)/);
  assert.match(list, /sessions\.signedInAt/);
  assert.match(list, /lastSeenAt\(session\)/);
  assert.match(list, /ipLabel\(session\.ip\)/);
  assert.match(list, /activityTime\(/);
  assert.match(list, /data-slot="me-account-activity-time"/);
  // 390 允许换行；名称 / IP / 服务器可截断，时间与动作不换行。
  for (const token of ["flex flex-wrap", "min-w-0", "truncate", "whitespace-nowrap"]) {
    assert.ok(list.includes(token), `missing ${token}`);
  }
  assert.match(list, /title=\{ip === "—" \? t\("sessions\.unknownIp"\) : undefined\}/);
});

test("the single activity list scrolls inside a capped height", () => {
  assert.match(
    list,
    /max-h-\[420px\] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1/,
  );
  assert.match(list, /data-slot="me-account-activity-list"/);
  assert.match(list, /tabIndex=\{0\}/);
  assert.match(list, /aria-label=\{label\}/);
  assert.match(card, /label=\{t\("me\.accountActivity\.title"\)\}/);
  const header = card.indexOf("<CardHeader");
  const listMount = card.indexOf("<AccountActivityList");
  assert.ok(header > -1 && header < listMount, "header must precede the list");
});
