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
const list = read("components/sessions/SessionList.tsx");
const queries = read("lib/queries.ts");
const helpers = read("lib/sessions.ts");
const css = read("index.css");

test("the member card protects the current session", () => {
  // 卡片把保护开关交给共享列表；管理员对话框不受影响（默认 false）。
  assert.match(card, /protectCurrent/);
  assert.match(list, /protectCurrent\?: boolean/);
  assert.match(
    list,
    /session\.current && protectCurrent/,
    "current row must be excluded from the revoke action",
  );
  // 当前设备仍要显示徽章。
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
  // 设备区小标题旁的「退出其他设备」同样有 loading 文案。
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
  // 390 单列：允许换行、文本可截断，不会把卡片撑破。
  assert.match(list, /flex flex-wrap items-start justify-between gap-3/);
  assert.match(list, /min-w-0/);
  assert.match(list, /truncate/);
  assert.match(list, /whitespace-nowrap/);
  // 未知 IP 用占位符而不是 0 / 空串。
  assert.match(list, /title=\{ip === "—" \? t\("sessions\.unknownIp"\) : undefined\}/);
});

test("a long device list scrolls inside a capped height, with the section heading outside", () => {
  // 共享列表有默认限高；合并卡给设备区单独收一档（390 -> 190，sm+ -> 210）。
  assert.match(list, /scrollable\?: boolean/);
  assert.match(list, /scrollClassName\?: string/);
  assert.match(list, /max-h-\[320px\] sm:max-h-\[360px\]/);
  assert.match(card, /DEVICES_SCROLL_HEIGHT = "max-h-\[190px\] sm:max-h-\[210px\]"/);
  assert.match(card, /scrollClassName=\{DEVICES_SCROLL_HEIGHT\}/);
  // 滚动区可被键盘聚焦（方向键 / PageDown 可滚），且有可访问名称。
  assert.match(
    list,
    /data-slot=\{scrollable \? "session-list-scroll" : undefined\}/,
  );
  assert.match(list, /tabIndex=\{scrollable \? 0 : undefined\}/);
  assert.match(list, /aria-label=\{listLabel\}/);
  assert.match(card, /listLabel=\{t\("me\.loginCard\.devices"\)\}/);
  // 细滚动条复用既有 8px 样式，不出现第二种滚动条。
  assert.match(
    css,
    /\[data-slot="session-list-scroll"\] \{\s*scrollbar-width: thin;/s,
  );
  assert.match(
    css,
    /\[data-slot="session-list-scroll"\]::-webkit-scrollbar \{\s*width: 8px;/s,
  );
  // 设备区小标题（含「退出其他设备」）在 SessionList 之前，不在滚动容器里。
  const heading = card.indexOf('data-slot="me-login-devices-heading"');
  const sessionList = card.indexOf("<SessionList");
  assert.ok(heading > -1 && heading < sessionList, "heading must precede the list");
  assert.equal(
    (card.match(/<SessionList/g) ?? []).length,
    1,
    "only one list mount per card",
  );
});

test("loading / empty / error keep natural height, outside the scroll cap", () => {
  // 三种非正常态都在限高渲染之前提前返回，不会被限高框裁切。
  const pending = list.indexOf("if (pending)");
  const error = list.indexOf("if (error)");
  const empty = list.indexOf("if (rows.length === 0)");
  const scroll = list.indexOf(
    'data-slot={scrollable ? "session-list-scroll" : undefined}',
  );
  assert.ok(pending > -1 && error > pending && empty > error);
  assert.ok(scroll > empty, "scroll container only exists in the data branch");
  // 高度约束 / 滚动条只写一次，且只挂在数据态的滚动容器上。
  assert.equal((list.match(/max-h-\[320px\]/g) ?? []).length, 1);
  assert.equal((list.match(/overflow-y-auto/g) ?? []).length, 1);
});
