/**
 * 第 5 轮：顶栏刷新只反映手动刷新。
 *
 * 后台轮询（refetchInterval）不应该让刷新按钮置灰 / 转圈；手动刷新本身
 * 仍要防重入，并在成功或失败后恢复。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ManualRefreshGate } from "./manualRefresh.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("manual refresh gate is re-entrant-safe and resets after completion", () => {
  const gate = new ManualRefreshGate();
  assert.equal(gate.active, false);
  assert.equal(gate.begin(), true);
  assert.equal(gate.active, true);
  // 防重入：第二次点击不会并发触发第二次 refetch。
  assert.equal(gate.begin(), false);
  gate.end();
  assert.equal(gate.active, false);
  assert.equal(gate.begin(), true);
  gate.end();
});

test("the gate releases even when the refresh task throws", async () => {
  const gate = new ManualRefreshGate();
  await assert.rejects(async () => {
    if (!gate.begin()) return;
    try {
      throw new Error("refetch failed");
    } finally {
      gate.end();
    }
  });
  assert.equal(gate.active, false);
  assert.equal(gate.begin(), true);
  gate.end();
});

test("AppShell tracks only manual refresh, not background fetches", () => {
  const shell = read("../components/AppShell.tsx");
  // 不再用全局 isFetching 决定按钮状态（后台轮询会让它一直为真）。
  assert.doesNotMatch(shell, /useIsFetching/);
  assert.match(shell, /import \{ ManualRefreshGate \} from "@\/lib\/manualRefresh"/);
  assert.match(shell, /const refreshGate = useRef\(new ManualRefreshGate\(\)\)/);
  assert.match(shell, /const \[manualRefreshing, setManualRefreshing\] = useState\(false\)/);
  assert.match(shell, /if \(!refreshGate\.current\.begin\(\)\) return;/);
  assert.match(shell, /setManualRefreshing\(true\)/);
  assert.match(shell, /try \{\s*await queryClient\.refetchQueries\(\{ type: "active" \}\);\s*\} finally \{/);
  assert.match(shell, /refreshGate\.current\.end\(\)/);
  assert.match(shell, /setManualRefreshing\(false\)/);
  // 按钮禁用与转圈都只读 manualRefreshing。
  assert.match(shell, /disabled=\{manualRefreshing\}/);
  assert.match(shell, /manualRefreshing && "animate-spin"/);
  assert.doesNotMatch(shell, /\bfetching\b/);
});
