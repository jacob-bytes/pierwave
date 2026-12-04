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

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const card = read("components/me/overview/OverviewCardA.tsx");
const overview = read("pages/me/Overview.tsx");
const subscription = read("pages/me/Subscription.tsx");
const status = read("components/me/MeNodeStatus.tsx");
const usageCard = read("components/me/MeNodeUsageCard.tsx");

/* ------------------------------------------------------------------ */
/* 字段映射：三个后端契约都得有前端形状                                 */
/* ------------------------------------------------------------------ */

test("summary package field is mapped and optional for old backends", () => {
  const block = api.slice(
    api.indexOf("export interface MePackageSummary"),
    api.indexOf("export interface MeUsage"),
  );
  assert.match(block, /speed_limit_kbps\?: number \| null/);
  assert.match(block, /null` \/ `0` 都表示不限/);
});

test("node usage contract maps days + per-node rows", () => {
  const block = api.slice(
    api.indexOf("export interface MeNodeUsageItem"),
    api.indexOf("export interface MeSubscription"),
  );
  for (const field of [
    "node_id: string | null",
    "node_name: string",
    "server_name: string",
    "bytes: number",
    "share: number",
    "node_deleted: boolean",
    "in_scope?: boolean",
    "days: number",
    "items: MeNodeUsageItem[]",
  ]) {
    assert.ok(block.includes(field), `missing ${field}`);
  }
  assert.match(api, /\/api\/v1\/me\/node-usage\?days=/);
});

test("node status contract maps online + nullable 24h metrics", () => {
  const block = api.slice(
    api.indexOf("export interface MeNodeStatusItem"),
    api.indexOf("export interface MeSubscription"),
  );
  for (const field of [
    "node_id: string",
    "online: boolean",
    "latency_ms: number | null",
    "uptime_24h: number | null",
    "last_seen_at: number | null",
    "has_data: boolean",
  ]) {
    assert.ok(block.includes(field), `missing ${field}`);
  }
  assert.match(api, /\/api\/v1\/me\/node-status/);
});

test("queries cache both endpoints and degrade 404 to an empty card", () => {
  assert.match(queries, /meNodeUsage: \(days: number\)/);
  assert.match(queries, /meNodeStatus: \["me", "node-status"\]/);
  assert.match(queries, /export function useMeNodeUsage\(days = 7\)/);
  assert.match(queries, /export function useMeNodeStatus\(\)/);
  // 旧后端 404 → null（查询成功），概览不出现无意义错误卡。
  assert.match(queries, /ApiError && error\.status === 404\) return null/);
});

/* ------------------------------------------------------------------ */
/* 套餐卡：限速三种状态，脚注不挤压到期行                                */
/* ------------------------------------------------------------------ */

test("plan card renders all three speed-limit states from one formatter", () => {
  assert.match(card, /import \{ formatSpeedLimit \} from "@\/lib\/meNodeInsights"/);
  assert.match(card, /const speedLimit = formatSpeedLimit\(plan\.speed_limit_kbps\)/);
  assert.match(card, /speedLimit === null/);
  assert.match(card, /t\("me\.overview\.speedUnlimited"\)/);
  assert.match(card, /t\("me\.overview\.speedLimitLabel"\)/);
  // 标签与数值各自 nowrap：390 只在两者之间换行，不会拆开「limit 2 Mbps」。
  assert.match(
    card,
    /<span className="whitespace-nowrap">\s*\{t\("me\.overview\.speedLimitLabel"\)\}\s*<\/span>\{" "\}\s*<span className="whitespace-nowrap">\{speedLimit\}<\/span>/,
  );
  assert.match(card, /data-slot="me-plan-speed"/);
  assert.match(card, /data-limited=\{speedLimit === null \? "false" : "true"\}/);
  assert.match(card, /title=\{t\("me\.overview\.speedLimitHint"\)\}/);
  assert.match(card, /<GaugeIcon[^>]*aria-hidden="true"/);
});

test("speed limit joins the remaining-% footnote in the first stat cell", () => {
  const expiry = card.indexOf('data-slot="me-plan-expiry"');
  const stats = card.indexOf('data-slot="me-plan-stats"');
  const foot = card.indexOf('data-slot="me-plan-stat-foot"');
  const remaining = card.indexOf('data-slot="me-plan-remaining"');
  const speed = card.indexOf('data-slot="me-plan-speed"');
  // 限速在统计区第一格的 foot 里，紧跟在「剩余 X%」之后，不再单独占行。
  assert.ok(expiry > -1 && stats > expiry && foot > stats);
  assert.ok(remaining > foot && speed > remaining);
  assert.equal((card.match(/data-slot="me-plan-speed"/g) ?? []).length, 1);
  // 到期行自己换行，限速不参与这一行，390 不会把日期 / 重置日挤掉。
  const expiryBlock = card.slice(expiry, stats);
  assert.match(expiryBlock, /flex-wrap items-baseline/);
  assert.equal(expiryBlock.includes("speed_limit_kbps"), false);
  // foot 是同一行的 flex-wrap：390 放不下时限速在同一格内换到第二行，
  // 不会掉到统计区下面成为孤零零的独立块。
  const footBlock = card.slice(foot, speed + 900);
  assert.match(footBlock, /flex min-h-\[18px\][^"]*flex-wrap items-start/);
  assert.match(footBlock, /data-slot="me-plan-remaining"/);
  assert.match(footBlock, /data-slot="me-plan-speed"/);
  assert.match(footBlock, /inline-flex min-w-0 items-center gap-1/);
});

/* ------------------------------------------------------------------ */
/* 订阅页：磁贴状态行 + 卡头汇总                                         */
/* ------------------------------------------------------------------ */

test("subscription nodes fetch status once and index it by node id", () => {
  assert.match(
    subscription,
    /import \{\s*NodeStatusRow,\s*NodeStatusSummary,?\s*\} from "@\/components\/me\/MeNodeStatus"/,
  );
  assert.match(subscription, /useMeNodeStatus/);
  assert.match(subscription, /nodeStatusById\(statusItems\)/);
  assert.match(subscription, /statusById\.get\(node\.id\)/);
  assert.match(subscription, /<NodeStatusRow status=\{statusById\.get\(node\.id\)\} \/>/);
  assert.match(subscription, /<NodeStatusSummary items=\{statusItems\} \/>/);
  assert.equal((subscription.match(/useMeNodeStatus\(/g) ?? []).length, 1);
});

test("status summary reports online / total / average latency", () => {
  assert.match(status, /nodeStatusSummary\(items\)/);
  assert.match(status, /data-online=\{summary\.online\}/);
  assert.match(status, /data-total=\{summary\.total\}/);
  assert.match(
    status,
    /t\("me\.nodes\.status\.summary", \{\s*online: summary\.online,\s*total: summary\.total,\s*latency,/,
  );
  // 没有延迟数据时传「—」，不写成 0 ms。
  assert.match(status, /summary\.averageLatencyMs === null \? "—"/);
});

test("tile status row shows dot + text + latency + uptime, not colour only", () => {
  assert.match(status, /nodeStatusView\(status\)/);
  assert.match(status, /<StatusDot tone=\{view\.tone\} label=\{statusLabel\} \/>/);
  assert.match(status, /t\("me\.nodes\.status\.online"\)/);
  assert.match(status, /t\("me\.nodes\.status\.offline"\)/);
  assert.match(status, /formatLatency\(view\.latencyMs\)/);
  assert.match(status, /formatUptime\(view\.uptimePercent\)/);
  // 可见值固定带 24h 限定，避免被读成「当前延迟 / 当前可用率」。
  assert.match(status, /t\("me\.nodes\.status\.latencyValue", \{/);
  assert.match(status, /t\("me\.nodes\.status\.uptimeValue", \{/);
  assert.match(status, /t\("me\.nodes\.status\.noData"\)/);
  // 无数据 / 未知状态显示 —，且读屏文案明确说「无数据」。
  assert.match(status, /: "—"/);
  assert.match(status, /className="sr-only">\{latencyAria\}/);
  assert.match(status, /className="sr-only">\{uptimeAria\}/);
  assert.match(status, /data-slot="me-node-status"/);
  assert.match(status, /data-tone=\{view\.tone\}/);
  // 可见值与 sr-only 分开：截图断言读 data-slot，读屏读「延迟 42 ms」。
  assert.match(status, /data-slot="me-node-status-text"/);
  assert.match(status, /data-slot="me-node-latency"/);
  assert.match(status, /data-slot="me-node-uptime"/);
  // 390 长文案换行、不横向溢出。
  assert.match(status, /flex min-w-0 flex-wrap items-center/);
});

/* ------------------------------------------------------------------ */
/* 按节点用量：Top 5 + 占比条 + 已删除                                */
/* ------------------------------------------------------------------ */

test("usage card takes the top five and labels deleted nodes", () => {
  assert.match(usageCard, /topNodeUsage\(items\)/);
  assert.match(usageCard, /NODE_USAGE_TOP/);
  assert.match(usageCard, /nodeUsageName\(item, t\("me\.nodeUsage\.deleted"\)\)/);
  assert.match(usageCard, /data-deleted=\{item\.node_deleted \? "true" : "false"\}/);
  assert.match(usageCard, /data-slot="me-node-usage-row"/);
});

test("usage card renders at most one status marker, deleted wins", () => {
  assert.match(usageCard, /nodeUsageState\(item\)/);
  assert.match(usageCard, /const state = nodeUsageState\(item\)/);
  assert.match(usageCard, /data-status=\{state\}/);
  // 徽章只由「失效」这一种状态触发；已删除行不再叠一个「已失效」。
  assert.match(usageCard, /\{state === "out" \? \(/);
  assert.equal(usageCard.includes("{outOfScope ? ("), false);
  assert.equal(
    (usageCard.match(/data-slot="me-node-usage-scope"/g) ?? []).length,
    1,
  );
});

test("usage card badges out-of-scope rows without hiding their usage", () => {
  assert.match(usageCard, /nodeUsageOutOfScope/);
  assert.match(usageCard, /const outOfScope = nodeUsageOutOfScope\(item\)/);
  assert.match(usageCard, /data-scope=\{outOfScope \? "out" : "in"\}/);
  assert.match(usageCard, /data-slot="me-node-usage-scope"/);
  assert.match(usageCard, /t\("me\.nodeUsage\.outOfScope"\)/);
  assert.match(usageCard, /title=\{t\("me\.nodeUsage\.outOfScopeHint"\)\}/);
  // 徽章是 muted 小标，不抢用量 / 占比的注意力；且不随长名字压缩。
  assert.match(usageCard, /shrink-0 rounded-\[4px\] border border-border\/70/);
  assert.match(usageCard, /text-\[11px\].*text-muted-foreground/);
  // 用量与占比仍走原来的 bytesText / percentLabel，不受 in_scope 影响。
  assert.match(usageCard, /\{bytesText\} · \{percentLabel\}%/);
  assert.match(usageCard, /nodeUsageSharePercent\(item, totalBytes\)/);
  // 名字可截断、徽章与读数不换行，390 不横向溢出。
  assert.match(usageCard, /flex min-w-0 flex-1 items-center gap-1\.5/);
  assert.match(usageCard, /min-w-0 truncate text-xs/);
});

test("usage card draws a bounded share bar per node", () => {
  assert.match(usageCard, /nodeUsageSharePercent\(item, totalBytes\)/);
  assert.match(usageCard, /role="progressbar"/);
  assert.match(usageCard, /aria-valuenow=\{percentLabel\}/);
  assert.match(usageCard, /data-slot="me-node-usage-bar"/);
  assert.match(usageCard, /style=\{\{ width: `\$\{percent\}%` \}\}/);
  assert.match(usageCard, /aria-label=\{shareLabel\}/);
});

test("usage card is a short 5-up strip, never a second long card", () => {
  // 5 列（390 单列）；不引入第二个 lg:grid-cols-2 两栏行。
  assert.match(usageCard, /sm:grid-cols-2 lg:grid-cols-5/);
  assert.equal(usageCard.includes("grid-cols-1"), false);
  assert.equal(usageCard.includes("lg:grid-cols-2"), false);
  assert.match(usageCard, /className="min-w-0"/);
  assert.match(usageCard, /min-w-0 truncate/);
  // 四态齐全：骨架 / 错误可重试 / 空态 / 正常。
  assert.match(usageCard, /<Skeleton/);
  assert.match(usageCard, /<ListError/);
  assert.match(usageCard, /onRetry=\{\(\) => void usage\.refetch\(\)\}/);
  assert.match(usageCard, /<EmptyState/);
});

test("overview places the usage strip right below the two-column pair", () => {
  const pairStart = overview.indexOf('data-slot="me-overview-pair"');
  const usage = overview.indexOf("<MeNodeUsageCard />");
  const login = overview.indexOf("<AccountActivityCard");
  assert.ok(pairStart > -1 && usage > pairStart && login > usage);
  // 既有两栏行仍是唯一的 lg:grid-cols-2。
  assert.equal((overview.match(/lg:grid-cols-2/g) ?? []).length, 1);
});

/* ------------------------------------------------------------------ */
/* 双语键                                                              */
/* ------------------------------------------------------------------ */

test("every new node-insight key exists in both dictionaries", () => {
  const keys = [
    "me.overview.speedLimitLabel",
    "me.overview.speedUnlimited",
    "me.overview.speedLimitHint",
    "me.nodes.status.online",
    "me.nodes.status.offline",
    "me.nodes.status.unknown",
    "me.nodes.status.latency",
    "me.nodes.status.uptime",
    "me.nodes.status.latencyValue",
    "me.nodes.status.uptimeValue",
    "me.nodes.status.noData",
    "me.nodes.status.summary",
    "me.nodeUsage.title",
    "me.nodeUsage.top",
    "me.nodeUsage.empty",
    "me.nodeUsage.loadFailed",
    "me.nodeUsage.loadError",
    "me.nodeUsage.deleted",
    "me.nodeUsage.outOfScope",
    "me.nodeUsage.outOfScopeHint",
    "me.nodeUsage.shareAria",
  ];
  for (const key of keys) {
    assert.equal(typeof hasKey(zh, key), "string", `zh-CN missing ${key}`);
    assert.equal(typeof hasKey(en, key), "string", `en missing ${key}`);
  }
  // 中文沿用需求里的三种状态词。
  assert.equal(hasKey(zh, "me.nodes.status.online"), "在线");
  assert.equal(hasKey(zh, "me.nodes.status.offline"), "离线");
  assert.equal(hasKey(zh, "me.nodes.status.noData"), "无数据");
  assert.equal(hasKey(zh, "me.nodes.status.latencyValue"), "24h 平均 {value}");
  assert.equal(hasKey(zh, "me.nodes.status.uptimeValue"), "24h {value}");
  assert.match(hasKey(zh, "me.nodes.status.summary"), /在线节点 24h 平均/);
  assert.equal(hasKey(zh, "me.overview.speedUnlimited"), "不限速");
  // 英文与「remaining %」并排时是紧凑的「Unlimited」。
  assert.equal(hasKey(en, "me.overview.speedUnlimited"), "Unlimited");
  // 限速说的是「主套餐」，title 解释节点实际取所有可用套餐里最严格的一档。
  assert.equal(hasKey(zh, "me.overview.speedLimitLabel"), "主套餐限速");
  assert.equal(hasKey(en, "me.overview.speedLimitLabel"), "Primary plan limit");
  assert.match(hasKey(zh, "me.overview.speedLimitHint"), /最严格的一档/);
  assert.match(hasKey(en, "me.overview.speedLimitHint"), /strictest tier/);
  assert.equal(hasKey(zh, "me.nodeUsage.outOfScope"), "已失效");
  assert.equal(hasKey(en, "me.nodeUsage.outOfScope"), "Out of scope");
});
