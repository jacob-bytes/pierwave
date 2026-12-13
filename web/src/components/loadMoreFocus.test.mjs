import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 「加载更多」最后一页的焦点交接。
 *
 * 按钮在 hasNext=false 时被替换成静态文案；如果不把焦点移过去，键盘 / 读屏
 * 用户会掉回 body。这里锁住三处列表的接线与 hook 的触发条件。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const HOOK = read("../lib/useLoadMoreFocus.ts");
const STATUS = read("../pages/Status.tsx");
const ME = read("../pages/me/Subscription.tsx");
const AUDIT = read("../components/logs/AuditPanel.tsx");

test("useLoadMoreFocus only takes over when focus fell back to body", () => {
  assert.match(HOOK, /const previousHasNext = useRef\(hasNext\)/);
  assert.match(HOOK, /if \(!wasLoadingMore \|\| hasNext\) return/);
  assert.match(HOOK, /active !== document\.body/);
  assert.match(HOOK, /active\.isConnected/);
  assert.match(HOOK, /focus\(\{ preventScroll: true \}\)/);
});

test("all three load-more lists focus the all-loaded status", () => {
  for (const [name, source] of [
    ["status", STATUS],
    ["me-subscription", ME],
    ["audit", AUDIT],
  ]) {
    assert.match(source, /useLoadMoreFocus</, `${name}: hook missing`);
  }

  // 公开状态页
  assert.match(
    STATUS,
    /allLoadedRef = useLoadMoreFocus<HTMLSpanElement>\(remaining > 0\)/,
  );
  assert.match(STATUS, /ref=\{allLoadedRef\}/);
  assert.match(STATUS, /data-slot="status-all-loaded"[\s\S]{0,200}tabIndex=\{-1\}/);

  // 个人订阅节点
  assert.match(
    ME,
    /allNodesLoadedRef = useLoadMoreFocus<HTMLSpanElement>\(hasNextNodesPage\)/,
  );
  assert.match(ME, /ref=\{allNodesLoadedRef\}/);
  assert.match(
    ME,
    /data-slot="me-nodes-all-loaded"[\s\S]{0,200}tabIndex=\{-1\}/,
  );

  // 审计日志
  assert.match(
    AUDIT,
    /allLoadedRef = useLoadMoreFocus<HTMLParagraphElement>\(audit\.hasNextPage\)/,
  );
  assert.match(AUDIT, /ref=\{allLoadedRef\}/);
  assert.match(
    AUDIT,
    /data-slot="audit-all-loaded"[\s\S]{0,200}tabIndex=\{-1\}/,
  );
});

test("all-loaded nodes expose role=status for assistive tech", () => {
  for (const [name, source, slot] of [
    ["status", STATUS, "status-all-loaded"],
    ["me-subscription", ME, "me-nodes-all-loaded"],
    ["audit", AUDIT, "audit-all-loaded"],
  ]) {
    const start = source.indexOf(`data-slot="${slot}"`);
    assert.ok(start >= 0, `${name}: ${slot} missing`);
    const block = source.slice(start, source.indexOf(">", start));
    assert.match(block, /role="status"/, `${name}: role missing`);
    assert.match(block, /tabIndex=\{-1\}/, `${name}: not programmatically focusable`);
  }
});
