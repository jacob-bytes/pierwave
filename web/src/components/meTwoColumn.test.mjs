import test from "node:test";
import assert from "node:assert/strict";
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

// ---------------------------------------------------------------------------
// 9：我的转发桌面表格 + 390 卡片
// ---------------------------------------------------------------------------
test("forwards render a desktop table with the five required headers", () => {
  const source = read("components/me/MyForwardsCard.tsx");
  assert.match(source, /import \{ useIsDesktop \} from "@\/lib\/useIsDesktop"/);
  assert.match(source, /<TableHeader/);
  assert.match(source, /FORWARD_COLUMNS\.map/);
  assert.match(source, /forwardHeadClass\(column\.key\)/);
  assert.match(source, /forwardCellClass\(/);
  // 表头与单元格都从同一份列定义取文字与对齐。
  for (const key of [
    "me.forwards.columns.entry",
    "me.forwards.columns.target",
    "me.forwards.columns.protocol",
    "me.forwards.columns.billing",
    "me.forwards.columns.enabled",
  ]) {
    assert.match(
      read("lib/meForwardsTable.ts"),
      new RegExp(key.replaceAll(".", "\\.")),
      `column definition must use ${key}`,
    );
  }
});

test("forwards billing switch shows a visible state + reason beside the control", () => {
  const source = read("components/me/MyForwardsCard.tsx");
  // 启用开关仍只保留控件本身（表头 / 字段标签已说明）。
  assert.equal(source.includes('t("common.enabled")'), false);
  assert.equal(source.includes('t("common.disabled")'), false);
  // 计费开关的原因不能只藏在 title / aria-label：必须渲染可见的状态 + 原因。
  assert.match(source, /forwardBillingNotice\(/);
  assert.match(source, /data-slot="billing-state"/);
  assert.match(source, /t\(billing\.stateKey\)/);
  assert.match(source, /t\(billing\.reasonKey\)/);
  assert.match(source, /billing\.billing \? "text-foreground" : "text-muted-foreground"/);
  // 状态仍对读屏可见，且触控热区保持 40px。
  assert.match(source, /me\.forwards\.toggleAria/);
  assert.match(source, /me\.forwards\.countTrafficOnAria/);
  assert.match(source, /me\.forwards\.countTrafficLockedAria/);
  assert.match(source, /disabled=\{update\.isPending \|\| countTraffic\}/);
  assert.match(source, /me\.forwards\.countTrafficLockedHint/);
  assert.equal(
    (source.match(/after:-inset-x-3\.5 after:-inset-y-4/g) ?? []).length,
    2,
  );
});

test("billing copy distinguishes locked-on from admin-disabled and exists in both locales", () => {
  for (const [locale, expected] of [
    [
      zh,
      {
        on: "计费中",
        off: "不计费",
        locked: "仅管理员可关闭",
        adminOff: "管理员已关闭",
      },
    ],
    [
      en,
      {
        on: "Billed",
        off: "Not billed",
        locked: "Admins only",
        adminOff: "Set by admin",
      },
    ],
  ]) {
    assert.equal(locale.me.forwards.countTrafficOn, expected.on);
    assert.equal(locale.me.forwards.countTrafficOff, expected.off);
    assert.equal(locale.me.forwards.countTrafficLockedShort, expected.locked);
    assert.equal(locale.me.forwards.countTrafficAdminOff, expected.adminOff);
    assert.ok(locale.me.forwards.countTrafficLockedHint.length > 0);
  }
  // 中英新增键集合一致。
  assert.deepEqual(
    Object.keys(zh.me.forwards).sort(),
    Object.keys(en.me.forwards).sort(),
  );
});

test("forwards keep a labelled card view below md", () => {
  const source = read("components/me/MyForwardsCard.tsx");
  assert.match(source, /isDesktop \?/);
  assert.match(source, /<MobileDataCard/);
  // 卡片字段用与表头一致的列名，标签明确。
  for (const key of [
    "me.forwards.columns.target",
    "me.forwards.columns.protocol",
    "me.forwards.columns.billing",
    "me.forwards.columns.enabled",
  ]) {
    assert.ok(
      source.includes(`t("${key}")`),
      `mobile card must label ${key}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 12：套餐两栏 + 事件时间线
// ---------------------------------------------------------------------------
test("packages page stacks cards and events in two columns on desktop", () => {
  const source = read("pages/me/Packages.tsx");
  assert.match(source, /lg:grid-cols-/);
  assert.match(source, /min-w-0/);
  // 左栏套餐 + 历史，右栏事件。
  assert.match(source, /<UsageBar/);
  assert.match(source, /me\.packagesPage\.usage/);
  assert.match(source, /history\.length > 0 \? \(/);
  assert.match(source, /<EventsCard events=\{events\} \/>/);
});

test("event rows express the state once and keep a timeline", () => {
  const source = read("pages/me/Packages.tsx");
  // 恢复事件不再同时出现「恢复」和「已恢复」。
  assert.match(source, /eventReasonLabels\(event\.reason, event\.kind, t\)/);
  assert.equal(source.includes("eventReasonLabel("), false);
  // 时间线：统一容器 + 竖线，事件行按时间倒序排列。
  assert.match(source, /data-slot="event-timeline"/);
  assert.match(source, /bg-border/);
});

test("packages columns bottom-align; events scroll inside a capped right card", () => {
  const source = read("pages/me/Packages.tsx");
  // 两栏同高：左栏决定行高，右卡 h-full 并只在 lg 脱离文档流，避免 50 条事件撑高整行。
  assert.match(source, /grid items-stretch gap-4/);
  assert.match(source, /className="flex h-full flex-col gap-4 lg:absolute lg:inset-0"/);
  // 事件列表是卡内唯一滚动容器；390 单列没有高度约束，自然高度、不滚动。
  assert.match(source, /data-slot="me-events-scroll"/);
  assert.match(source, /className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden"/);
  assert.match(source, /EVENTS_LIMIT = 50/);
  assert.match(source, /t\("me\.events\.recentCount", \{ n: count \}\)/);
  assert.match(source, /useMeEvents\(hasInstances \? EVENTS_LIMIT : 0\)/);
  // 细滚动条复用现有样式，不出现第二种滚动条。
  const css = read("index.css");
  assert.match(css, /\[data-slot="me-events-scroll"\] \{\s*scrollbar-width: thin;/s);
  assert.match(css, /\[data-slot="me-events-scroll"\]::-webkit-scrollbar \{\s*width: 8px;/s);
});

test("packages event count key exists in both dictionaries", () => {
  for (const [name, dict] of [["zh-CN", zh], ["en", en]]) {
    assert.equal(typeof hasKey(dict, "me.events.recentCount"), "string", name);
  }
});

test("packages page keeps both empty states", () => {
  const source = read("pages/me/Packages.tsx");
  assert.match(source, /me\.emptyPackages/);
  assert.match(source, /me\.events\.empty/);
  // 纯功能说明已删：事件空态只留标题。
  assert.equal(source.includes("me.events.emptyDesc"), false);
  assert.equal(source.includes("me.packagesPage.currentEmptyDesc"), false);
  assert.match(source, /me\.packagesPage\.historyEmptyLine/);
});

// ---------------------------------------------------------------------------
// i18n：新增键必须中英成对
// ---------------------------------------------------------------------------
test("new table and usage keys exist in both dictionaries", () => {
  const keys = [
    "me.forwards.columns.entry",
    "me.forwards.columns.target",
    "me.forwards.columns.protocol",
    "me.forwards.columns.billing",
    "me.forwards.columns.enabled",
    "me.forwards.columns.actions",
    "me.forwards.tableCaption",
    "me.packagesPage.usage",
  ];
  for (const key of keys) {
    assert.ok(hasKey(zh, key), `zh-CN missing ${key}`);
    assert.ok(hasKey(en, key), `en missing ${key}`);
  }
});
