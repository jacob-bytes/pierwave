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

const card = read("components/me/LoginCard.tsx");
const list = read("components/me/LoginActivityList.tsx");
const adminList = read("components/sessions/SessionList.tsx");
const queries = read("lib/queries.ts");
const helpers = read("lib/sessions.ts");
const css = read("index.css");

test("the member card protects the current session", () => {
  // 当前设备行只展示、不渲染退出按钮；管理端共享列表的行为不变。
  assert.match(list, /\{session\.current \? null : \(/);
  assert.match(list, /data-current=\{session\.current \? "true" : undefined\}/);
  assert.match(list, /sessions\.current/);
});

test("exit-others is disabled (not hidden) when the current session is alone", () => {
  assert.match(card, /const hasOthers = hasOtherSessions\(rows\)/);
  assert.match(
    card,
    /data-slot="me-revoke-others"[\s\S]*?disabled=\{!hasOthers \|\| revokeOthers\.isPending\}/,
  );
  // 原因既挂 title 也在卡片里可见，键盘/读屏都能拿到。
  assert.match(card, /title=\{hasOthers \? undefined : t\("sessions\.onlyCurrent"\)\}/);
  assert.match(card, /data-slot="me-only-current"/);
  assert.match(card, /sessions\.onlyCurrent/);
});

test("both destructive confirmations state the consequence before acting", () => {
  // 单个退出：对话框文案写清「立即失效」。
  assert.match(list, /t\("sessions\.kickDesc"\)/);
  // 退出其他：文案带数量，由纯函数按 1 / N 选单复数。
  assert.match(card, /othersKickDescription\(othersCount\)/);
  assert.match(helpers, /sessions\.kickOthersDescOne/);
  assert.match(helpers, /sessions\.kickOthersDesc/);
  assert.match(card, /AlertDialogDescription/);
  assert.match(card, /AlertDialogAction/);
});

test("revoking shows a spinner, disables actions, and never swallows errors", () => {
  // 列表行按钮与确认按钮都有 loading 态。
  assert.match(list, /Loader2Icon/);
  assert.match(list, /animate-spin/);
  assert.match(list, /sessions\.kicking/);
  // 卡头「退出其他设备」同样有 loading 文案。
  assert.match(card, /Loader2Icon/);
  assert.match(card, /sessions\.kicking/);
  // 成功 toast + 失效查询；失败 toast 用 errorText，不是空 catch。
  assert.match(card, /toast\.success\(t\("sessions\.kickedOthers"/);
  assert.match(card, /toast\.error\(errorText\(error, t\("sessions\.kickFailed"\)\)\)/);
  assert.match(list, /onRevoke/);
  assert.match(queries, /useRevokeSession/);
  assert.match(queries, /useRevokeOtherSessions/);
  assert.match(queries, /invalidateQueries\(\{ queryKey: queryKeys\.sessions \}\)/);
  // 刷新必须完成后再让 mutation 结束，避免 toast 时列表还是旧数据。
  assert.match(
    queries,
    /mutationFn: \(id\) => api\.sessions\.revoke\(id\),[\s\S]*?onSuccess: async \(\) => \{\s*await queryClient\.invalidateQueries/,
  );
});

test("rows keep device, sign-in time, activity and IP without overflowing", () => {
  // 设备摘要 + 登录时间 + 最后活跃 + IP 都在同一行组里。
  assert.match(list, /deviceSummary\(session\.user_agent\)/);
  assert.match(list, /sessions\.signedInAt/);
  assert.match(list, /sessions\.lastSeen/);
  assert.match(list, /ipLabel\(session\.ip\)/);
  // 390 两行、sm+ 单行：设备列可截断，动作列不换行。
  assert.match(list, /grid grid-cols-\[minmax\(0,1fr\)_auto\]/);
  assert.match(
    list,
    /sm:grid-cols-\[minmax\(0,1fr\)_7\.5rem_9rem_8\.5rem_auto\]/,
  );
  // 历史行复用同一套列宽，IP / 时间 / 徽章不会在两种行之间跳动。
  assert.equal(
    (list.match(/sm:grid-cols-\[minmax\(0,1fr\)_7\.5rem_9rem_8\.5rem_auto\]/g) ?? []).length,
    2,
  );
  assert.match(list, /col-span-2 row-start-2/);
  assert.match(list, /min-w-0/);
  assert.match(list, /truncate/);
  assert.match(list, /whitespace-nowrap/);
  // 未知 IP 用占位符而不是 0 / 空串。
  assert.match(list, /title=\{ip === "—" \? t\("sessions\.unknownIp"\) : undefined\}/);
});

test("the single activity list scrolls inside a capped height, no section heading", () => {
  // 一个列表承载设备与历史，390 -> 420，sm+ -> 460。
  assert.match(
    list,
    /max-h-\[360px\] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1 sm:max-h-\[400px\]/,
  );
  // 滚动区可被键盘聚焦（方向键 / PageDown 可滚），且有可访问名称。
  assert.match(list, /data-slot="me-login-activity-list"/);
  assert.match(list, /tabIndex=\{0\}/);
  assert.match(list, /aria-label=\{label\}/);
  assert.match(card, /label=\{t\("me\.loginCard\.title"\)\}/);
  // 细滚动条复用既有 8px 样式，不出现第二种滚动条。
  assert.match(
    css,
    /\[data-slot="me-login-activity-list"\] \{\s*scrollbar-width: thin;/s,
  );
  assert.match(
    css,
    /\[data-slot="me-login-activity-list"\]::-webkit-scrollbar \{\s*width: 8px;/s,
  );
  // 卡标题（含「退出其他设备」）在列表之前，不在滚动容器里。
  const header = card.indexOf("<CardHeader");
  const listMount = card.indexOf("<LoginActivityList");
  assert.ok(header > -1 && header < listMount, "header must precede the list");
  assert.equal(
    (card.match(/<LoginActivityList/g) ?? []).length,
    1,
    "only one list mount per card",
  );
  assert.equal(
    (card.match(/<ul\b/g) ?? []).length,
    0,
    "the card itself must not render another list",
  );
});

test("loading / empty / error all settle before the merged list mounts", () => {
  // 三种非正常态都在列表渲染之前提前返回，不会被限高框裁切。
  const pending = card.indexOf("sessions.isPending ?");
  const error = card.indexOf("sessions.isError ?");
  const empty = card.indexOf("items.length === 0 ?");
  const merged = card.indexOf("<LoginActivityList");
  assert.ok(pending > -1 && error > pending && empty > error);
  assert.ok(merged > empty, "the list only exists in the data branch");
  // 空态只有一条，历史失败时仍保留会话行，不出现整卡错误。
  assert.equal((card.match(/<EmptyState/g) ?? []).length, 1);
  assert.match(card, /me\.loginHistory\.empty/);
});
