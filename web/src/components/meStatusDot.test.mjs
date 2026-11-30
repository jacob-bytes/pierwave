import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const dot = read("components/me/StatusDot.tsx");
const status = read("lib/serverStatusDot.ts");
const forward = read("components/me/MyForwardFormDialog.tsx");
const chain = read("components/me/MyChainFormDialog.tsx");
const zh = read("i18n/zh-CN.ts");
const en = read("i18n/en.ts");
const css = read("index.css");

/** 截取 `<SelectItem` … `</SelectItem>` 之间的选项内容。 */
function selectItems(source) {
  const items = [];
  let cursor = source.indexOf("<SelectItem");
  while (cursor >= 0) {
    const end = source.indexOf("</SelectItem>", cursor);
    assert.ok(end > cursor, "SelectItem 必须闭合");
    items.push(source.slice(cursor, end));
    cursor = source.indexOf("<SelectItem", end);
  }
  return items;
}

/* ------------------------------------------------------------------ */
/* 状态点本身                                                          */
/* ------------------------------------------------------------------ */

test("status dot is 6–8px and carries an accessible name", () => {
  assert.match(dot, /data-slot="status-dot"/);
  assert.match(dot, /role="img"/);
  assert.match(dot, /aria-label=\{label\}/);
  // size-2 = 8px，落在 6–8px 区间；不允许退回到 4/6px 的小点。
  assert.match(dot, /"size-2 shrink-0 rounded-full"/);
  assert.doesNotMatch(dot, /size-1(\.5)?\b/);
});

test("breathing is gated by the tone meta, never by the component caller", () => {
  assert.match(dot, /meta\.breathe && "status-breathe"/);
  // 颜色 / 呼吸只在 lib 里声明一次。
  assert.match(
    status,
    /online: \{ dotClass: "bg-success-fill", breathe: true \}/,
  );
  for (const tone of ["partial", "offline", "unknown"]) {
    assert.match(
      status,
      new RegExp(`${tone}: \\{ dotClass: "[^"]+", breathe: false \\}`),
    );
  }
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /\.status-breathe[\s\S]{0,220}animation: none/);
});

/* ------------------------------------------------------------------ */
/* 新建转发：服务器下拉                                                  */
/* ------------------------------------------------------------------ */

test("forward server options prefix every row with a status dot", () => {
  assert.match(forward, /forwardServerStatus\(server\)/);
  assert.match(forward, /<StatusDot tone=\{status\.tone\} label=\{label\} \/>/);
  // 状态点的无障碍名称同时进 option 文本，SR 读选项名时不会丢状态。
  assert.match(forward, /<span className="sr-only">\{label\}<\/span>/);
  assert.match(forward, /title=\{t\(status\.titleKey\)\}/);
  assert.match(forward, /textValue=\{server\.name\}/);
});

test("forward server option keeps name truncation inside 390 dialogs", () => {
  const items = selectItems(forward);
  assert.equal(items.length, 1);
  assert.match(items[0], /flex w-full min-w-0 items-center gap-2/);
  assert.match(items[0], /min-w-0 flex-1 truncate/);
  // 触发器只显示名称：显式给 SelectValue 子节点，避免 Radix portal 回选中的整段内容。
  assert.match(forward, /<SelectValue[\s\S]*?\{[\s\S]*?servers\.find[\s\S]*?<\/SelectValue>/);
});

/* ------------------------------------------------------------------ */
/* 新建转发链：模板下拉                                                  */
/* ------------------------------------------------------------------ */

test("chain template options prefix every row with a status dot", () => {
  assert.match(chain, /chainTemplateStatus\(item\)/);
  assert.match(chain, /<StatusDot/);
  assert.match(chain, /label=\{t\(status\.labelKey\)\}/);
  assert.match(chain, /title=\{t\(status\.titleKey, status\.titleValues\)\}/);
  assert.match(chain, /textValue=\{item\.name\}/);
});

test("chain template option shows a visible summary on the right", () => {
  const items = selectItems(chain);
  assert.equal(items.length, 1);
  // 两行方案没有采用；这里断言「单行 + 右侧小字」的关键约束。
  assert.match(items[0], /data-slot="status-summary"/);
  assert.match(items[0], /shrink-0/);
  assert.match(items[0], /tabular-nums/);
  assert.match(items[0], /text-\[11px\]/);
  assert.match(items[0], /min-w-0 flex-1 truncate/);
  assert.match(
    items[0],
    /t\(\s*status\.summaryKey \?\? status\.labelKey,\s*status\.summaryValues,\s*\)/,
  );
});

/* ------------------------------------------------------------------ */
/* 双语键                                                              */
/* ------------------------------------------------------------------ */

test("status copy exists in both locales", () => {
  for (const source of [zh, en]) {
    for (const key of [
      "serverStatus: {",
      "onlineHint:",
      "offlineHint:",
      "unknownHint:",
      "statusDot: {",
      "allOnlineHint:",
      "partialHint:",
      "allOfflineHint:",
      "summary:",
    ]) {
      assert.ok(source.includes(key), `missing ${key}`);
    }
  }
  // 中文标签沿用需求里的四个词。
  assert.match(zh, /allOnline: "全部在线"/);
  assert.match(zh, /partial: "部分离线"/);
  assert.match(zh, /allOffline: "全部离线"/);
  assert.match(zh, /unknown: "状态未知"/);
  // tooltip 示例：3 台全部在线 / 1/3 台在线。
  assert.match(zh, /allOnlineHint: "\{total\} 台服务器全部在线"/);
  assert.match(zh, /partialHint: "\{online\}\/\{total\} 台在线"/);
});
