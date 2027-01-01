/**
 * 宽屏核心表格（Servers / Forward chains）的列宽与信息优先级回归。
 *
 * 1440 是主管理界面的标准桌面宽度。两张表曾经在 1440 触发「Swipe to see
 * more」，链列表甚至把目标列压在 sticky 操作列下面。这里锁住让它们收进
 * 一屏的布局契约：
 * - Servers：1280–1439 收起最后心跳 / Agent 版本；1440 起恢复全部 10 列；
 *   1536–1679 不启用「模式 + 配置版本」（1680 起才有余量）；
 * - Forward chains：px-2 单元格内边距、链名 / 策略徽标只铺一个 +N、
 *   Entry / Target 11px 截断、状态详情按断点收起、启用列只留开关。
 *
 * 真实像素宽度由浏览器验收与 /tmp 测量脚本覆盖；这里只锁源码契约。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const servers = read("pages/Servers.tsx");
const chains = read("pages/Chains.tsx");
const tableColumns = read("lib/tableColumns.ts");

function sliceSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `找不到源码块：${startMarker}`);
  return source.slice(start, end);
}

test("Servers：1440 才恢复最后心跳 / Agent 版本，1280 不再被 1100px 最小宽撑出滚动", () => {
  assert.match(
    servers,
    /hidden px-2 text-\[13px\] text-muted-foreground min-\[1440px\]:table-cell/,
  );
  assert.match(
    servers,
    /<TableCell className="hidden px-2 min-\[1440px\]:table-cell">/,
  );
  // 1100px 的最小宽只在 1440 起生效；1280 内容区只有 992px。
  assert.match(
    servers,
    /tableClassName="min-w-0 min-\[1440px\]:min-w-\[1100px\]"/,
  );
  assert.match(
    servers,
    /<Table className="min-w-0 min-\[1440px\]:min-w-\[1100px\]">/,
  );
  assert.doesNotMatch(servers, /xl:min-w-\[1100px\]/);
});

test("Servers：模式列与配置版本推迟到 1680，1536 不再出现横向滚动", () => {
  assert.match(
    servers,
    /hidden px-2 text-\[13px\] text-muted-foreground min-\[1680px\]:table-cell/,
  );
  assert.match(servers, /hidden min-\[1680px\]:inline/);
  assert.doesNotMatch(servers, /hidden 2xl:inline/);
  assert.doesNotMatch(servers, /2xl:table-cell/);
});

test("Servers：应用结果徽标移到第二行，名称不再被长徽标压成一个字", () => {
  const body = sliceSource(
    servers,
    "function renderServerName",
    "function renderServerMode",
  );
  const nameRowStart = body.indexOf(
    '<div className="flex min-w-0 items-center gap-1.5">',
  );
  const metaRowStart = body.indexOf(
    "metaText || nicNeedsAttention || apply ?",
  );
  assert.ok(nameRowStart >= 0 && metaRowStart > nameRowStart);
  const nameRow = body.slice(nameRowStart, metaRowStart);
  const metaRow = body.slice(metaRowStart);

  assert.match(body, /const apply = applySummary\(server\);/);
  // 第一行只有旗帜 + 名称，名称拿到完整 208px。
  assert.doesNotMatch(nameRow, /ApplyStatusBadge/);
  assert.match(
    nameRow,
    /data-slot="server-name"[\s\S]{0,120}\{server\.name\}/,
  );
  // 第二行保留 meta / NIC，并带上应用结果徽标；无 meta 时徽标也能单独成行。
  assert.match(
    metaRow,
    /<ApplyStatusBadge server=\{server\} className="shrink-0" \/>/,
  );
  assert.match(metaRow, /data-slot="server-meta"/);
  assert.match(metaRow, /<NicBadge server=\{server\} compact className="shrink-0" \/>/);
});

test("Servers：操作列收紧 8px，1440 英文列头下留出余量", () => {
  assert.match(servers, /className="flex items-center gap-0"/);
  assert.match(servers, /"pl-0\.5 pr-1\.5",/);
  assert.match(tableColumns, /headClassName: "pl-0\.5 pr-1\.5"/);
});

test("Forward chains：表头 / 单元格统一 px-2，行内不再有 px-4", () => {
  assert.match(
    chains,
    /const HEAD_CLASS =\s*"h-9 px-2 text-xs font-medium tracking-wide text-muted-foreground"/,
  );
  const row = sliceSource(chains, "function renderRow", "function renderCard");
  assert.equal(
    (row.match(/className="px-2(?:\s|")/g) ?? []).length,
    8,
    "8 个单元格都应为 px-2",
  );
  assert.doesNotMatch(row, /className="px-4/);
  assert.match(row, /renderChainEntry\(chain, true\)/);
  assert.match(row, /renderChainTarget\(chain, true\)/);
  assert.match(row, /<ChainStatusCell chain=\{chain\} dense \/>/);
  assert.match(row, /<ChainEnabledSwitch chain=\{chain\} showLabel=\{false\} \/>/);
});

test("Forward chains：列出 8 列，可用率表头用短名 Uptime / 可用率", () => {
  const header = sliceSource(chains, "t(\"chains.list.columns.name\")", "].map((label, index, columns)");
  for (const key of [
    "chains.list.columns.name",
    "chains.list.columns.groups",
    "chains.list.columns.entry",
    "chains.list.columns.target",
    "chains.list.columns.status",
    "chains.list.columns.uptime",
    "chains.list.columns.enabled",
    "common.actions",
  ]) {
    assert.ok(header.includes(`t("${key}")`), `表头缺少 ${key}`);
  }
  assert.ok(!header.includes('t("chains.list.columns.availability")'));
  assert.equal(en.chains.list.columns.uptime, "Uptime");
  assert.equal(zh.chains.list.columns.uptime, "可用率");
});

test("Forward chains：链名收窄，徽标只铺第一个，其余 +N 且 title 完整", () => {
  const nameFn = sliceSource(
    chains,
    "function renderChainName",
    "function renderChainGroups",
  );
  assert.match(
    nameFn,
    /compact && "max-w-32 shrink-0 min-\[1440px\]:max-w-36"/,
  );
  assert.match(nameFn, /const MAX_VISIBLE_BADGES = compact \? 1 : badges\.length;/);
  assert.match(nameFn, /const visibleBadges = badges\.slice\(0, MAX_VISIBLE_BADGES\);/);
  assert.match(nameFn, /const hiddenBadges = badges\.slice\(MAX_VISIBLE_BADGES\);/);
  assert.match(nameFn, /const hiddenBadgeTitle = hiddenBadges/);
  assert.match(nameFn, /title=\{\s*hiddenBadgeTitle \|\|/);
  assert.match(nameFn, /\+\{hiddenBadges\.length\}/);
  // 所有徽标类型仍在这份数组里（不能为了收窄把信息删掉）。
  for (const key of [
    "source",
    "path-mode",
    "blocked",
    "engine",
    "tunnel-security",
    "protocol",
    "proxy-protocol",
    "tls",
  ]) {
    assert.ok(nameFn.includes(`key: "${key}"`), `链名徽标缺少 ${key}`);
  }
  // 移动卡片（compact=false）仍展示全部徽标。
  assert.match(nameFn, /const MAX_VISIBLE_BADGES = compact \? 1 : badges\.length;/);
  assert.ok(!nameFn.includes("compact && hiddenBadges"));
  // 桌面行只铺一个，移动卡片标题仍用完整徽标。
  assert.match(chains, /renderChainName\(chain, true\)/);
  assert.match(chains, /title=\{renderChainName\(chain\)\}/);
});

test("Forward chains：策略徽标 1440 才显示一个 +N，1280 只留跳数（title 完整）", () => {
  const groupsFn = sliceSource(
    chains,
    "function renderChainGroups",
    "function renderChainEntry",
  );
  assert.match(groupsFn, /const MAX_VISIBLE_BADGES = 1;/);
  assert.match(
    groupsFn,
    /className="hidden items-center gap-1 min-\[1440px\]:flex"/,
  );
  assert.match(groupsFn, /title=\{strategyTitle\}/);
  assert.match(groupsFn, /\+\{hiddenCount\}/);
  // title 里仍保留完整策略列表。
  assert.match(groupsFn, /title=\{\[countLabel, strategyTitle\]/);
});

test("Forward chains：状态列桌面只留主标签（原因在 title），移动卡片保留详情", () => {
  const statusFn = sliceSource(
    chains,
    "function ChainStatusCell",
    "function GroupMemberRow",
  );
  assert.match(statusFn, /dense = false/);
  assert.match(
    statusFn,
    /dense \? "max-w-32 min-\[1440px\]:max-w-40" : "max-w-64"/,
  );
  assert.match(statusFn, /\{compactDetail && !dense \? \(/);
  assert.doesNotMatch(statusFn, /min-\[1440px\]:block/);
  // 桌面行把完整原因（降级详情 / 引擎缺失）放进 title，信息不丢。
  assert.match(statusFn, /new Set\(\[detailTitle, compactDetail, title\]/);
  assert.match(statusFn, /title=\{dense \? denseTitle : detailTitle \|\| title\}/);
  assert.match(statusFn, /title=\{dense \? denseTitle : title\}/);
  // 移动卡片里的状态字段不传 dense，仍显示完整降级说明。
  const card = chains.slice(chains.indexOf("function renderCard"), chains.indexOf("function renderCard") + 2400);
  assert.match(card, /<ChainStatusCell chain=\{chain\} \/>/);
});

test("Forward chains：Entry / Target 桌面 11px 截断并带 title，移动卡片不截断", () => {
  const entryFn = sliceSource(
    chains,
    "function renderChainEntry",
    "function renderChainTarget",
  );
  const targetFn = sliceSource(
    chains,
    "function renderChainTarget",
    "function renderChainActions",
  );
  assert.match(entryFn, /function renderChainEntry\(chain: Chain, compact = false\)/);
  assert.match(
    entryFn,
    /compact\s*\?\s*"inline-block max-w-28 truncate align-bottom font-mono text-\[11px\]"/,
  );
  assert.match(entryFn, /: "break-all font-mono text-xs"/);
  assert.match(entryFn, /title=\{`\$\{endpoint\} · \$\{hint\}`\}/);
  assert.match(targetFn, /function renderChainTarget\(chain: Chain, compact = false\)/);
  assert.match(
    targetFn,
    /compact\s*\?\s*"inline-block max-w-32 truncate align-bottom font-mono text-\[11px\] text-muted-foreground"/,
  );
  assert.match(targetFn, /: "break-all font-mono text-xs text-muted-foreground"/);
  assert.match(targetFn, /title=\{target\}/);
  // 移动卡片仍按原样调用（不传 compact）。
  const card = chains.slice(chains.indexOf("function renderCard"), chains.indexOf("function renderCard") + 2400);
  assert.match(card, /value: renderChainEntry\(chain\),/);
  assert.match(card, /value: renderChainTarget\(chain\),/);
});

test("Forward chains：启用列桌面只留开关，移动卡片仍带文字标签", () => {
  const switchFn = sliceSource(
    chains,
    "function ChainEnabledSwitch",
    "function EmptyRow",
  );
  assert.match(switchFn, /showLabel = true/);
  assert.match(switchFn, /\{showLabel \? \(/);
  const card = chains.slice(chains.indexOf("function renderCard"), chains.indexOf("function renderCard") + 2400);
  assert.match(card, /<ChainEnabledSwitch chain=\{chain\} \/>/);
});

test("新文案 / 短表头同时进了中英词典", () => {
  for (const key of ["heartbeatShort", "lastHeartbeat"]) {
    assert.equal(typeof en.servers.detail[key], "string", `en servers.detail.${key}`);
    assert.equal(typeof zh.servers.detail[key], "string", `zh servers.detail.${key}`);
  }
  assert.equal(en.servers.detail.heartbeatShort, "Heartbeat");
  assert.equal(zh.servers.detail.heartbeatShort, "心跳");
  for (const list of [en.chains.list, zh.chains.list]) {
    assert.equal(typeof list.moreBadges, "string");
    assert.match(list.moreBadges, /\{n\}/);
  }
  assert.equal(en.chains.list.moreBadges, "{n} more badges");
  assert.equal(zh.chains.list.moreBadges, "另有 {n} 个徽标");
});
