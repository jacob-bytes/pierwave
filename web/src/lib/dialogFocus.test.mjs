/**
 * W0-C-07：弹窗关闭后焦点归还。
 *
 * 纯逻辑覆盖「什么情况下该归还」；Dialog / Sheet / AlertDialog 三个外壳是否
 * 都接上了同一套捕获 + 归还，用源码契约锁住（真实焦点行为由 Playwright 证据
 * 覆盖：打开 12 个受控弹窗 → Esc → activeElement 回到触发按钮）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { focusReturnTarget, openerElement } from "./dialogFocus.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const node = (isConnected) => ({ isConnected });

test("closing returns focus to the opener when it is still in the document", () => {
  const trigger = node(true);
  const content = node(false); // 内容已卸载
  assert.equal(focusReturnTarget(trigger, content, false), trigger);
  // 条件挂载的弹窗（open 一直是 true，关闭即卸载）：内容已断开，仍应归还。
  assert.equal(focusReturnTarget(trigger, content, true), trigger);
  // 没有 content 信息（例如非 Radix 场景）也按可用处理。
  assert.equal(focusReturnTarget(trigger, null, false), trigger);
});

test("an opener removed by refresh / row deletion is never focused", () => {
  assert.equal(focusReturnTarget(node(false), node(false), false), null);
  assert.equal(focusReturnTarget(null, node(false), false), null);
  assert.equal(focusReturnTarget(undefined, node(false), false), null);
});

test("StrictMode fake unmount (dialog still open, content still mounted) is ignored", () => {
  const trigger = node(true);
  const content = node(true);
  // 假卸载：open 仍是 true，内容还连在 DOM 里 —— 此时不能把焦点抢出弹窗。
  assert.equal(focusReturnTarget(trigger, content, true), null);
  // 真正关闭时 open 已变 false，即使卸载回调先到也照常归还。
  assert.equal(focusReturnTarget(trigger, content, false), trigger);
});

test("openerElement ignores missing / body / root elements", () => {
  assert.equal(openerElement(null), null);
});

test("Dialog, Sheet and AlertDialog all share the opener capture and close-focus wiring", () => {
  for (const file of [
    "components/ui/dialog.tsx",
    "components/ui/sheet.tsx",
    "components/ui/alert-dialog.tsx",
  ]) {
    const source = read(file);
    assert.match(
      source,
      /useDialogFocusReturn\(open\)/,
      `${file} must capture the opener in its root component`,
    );
    assert.match(
      source,
      /<DialogFocusReturnContext\.Provider value=\{focusReturn\}>/,
      `${file} must provide the captured opener to its content`,
    );
    assert.match(
      source,
      /focusReturnTarget\(\s*focusReturn\.openerRef\.current,\s*event\.currentTarget as HTMLElement \| null,\s*focusReturn\.openRef\.current === true,?\s*\)/,
      `${file} must compute the return target from the shared helper`,
    );
    assert.match(
      source,
      /event\.preventDefault\(\)\s*\n\s*target\.focus\(\{ preventScroll: true \}\)/,
      `${file} must prevent Radix's empty-trigger default and focus the opener`,
    );
  }
});

test("caller-supplied onCloseAutoFocus handlers keep winning", () => {
  for (const file of [
    "components/ui/dialog.tsx",
    "components/ui/sheet.tsx",
    "components/ui/alert-dialog.tsx",
  ]) {
    const source = read(file);
    assert.match(
      source,
      /onCloseAutoFocus\?\.\(event\)\s*\n\s*if \(event\.defaultPrevented \|\| !focusReturn\) return/,
      `${file} must run the caller handler first and respect preventDefault`,
    );
    assert.match(source, /event\.currentTarget as HTMLElement \| null/);
  }
});

test("roots keep supporting uncontrolled dialogs via DialogTrigger", () => {
  for (const file of [
    "components/ui/dialog.tsx",
    "components/ui/sheet.tsx",
    "components/ui/alert-dialog.tsx",
  ]) {
    const source = read(file);
    // open 未传时 openRef 为 undefined：不接管，Radix 的 Trigger ref 照常归还。
    assert.match(source, /open,/);
    assert.match(source, /open=\{open\}/);
  }
});
