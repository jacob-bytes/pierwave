/**
 * apply_pending 之后的持续跟踪与 apply_failed 独立展示：
 * - 不能只弹一次「等待确认」然后不刷新；
 * - 写响应里的 config_version 要交给页面轮询到结论；
 * - node.apply_failed 必须区别于「节点配置有问题，已跳过」。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const NODES = read("pages/Nodes.tsx");
const NODE_FORM = read("components/nodes/NodeFormDialog.tsx");
const DELETE_DIALOG = read("components/nodes/DeleteNodeDialog.tsx");
const BADGES = read("components/nodes/NodeProblemBadges.tsx");
const APPLY_STATUS = read("components/servers/ApplyStatus.tsx");
const ZH = read("i18n/zh-CN.ts");
const EN = read("i18n/en.ts");

test("pending apply keeps polling the server list until the version resolves or times out", () => {
  assert.match(NODES, /import \{[\s\S]{0,200}APPLY_POLL_INTERVAL_MS[\s\S]{0,200}\} from "@\/lib\/applyProgress"/);
  assert.match(NODES, /applyWatchPhase\(applyWatch, server, applyWatchNow\)/);
  assert.match(NODES, /useServers\(\s*applyWatch && !applyWatchTimedOut \? APPLY_POLL_INTERVAL_MS : undefined,?\s*\)/);
  assert.match(NODES, /data-slot="apply-watch"/);
  assert.match(NODES, /data-phase=\{applyWatchPhaseValue\}/);
  assert.match(NODES, /applyWatchPhaseValue === "timeout"/);
  assert.match(NODES, /onApplyPending=\{trackApplyPending\}/);
});

test("every node write path hands the pending version to the page-level watcher", () => {
  assert.match(
    NODE_FORM,
    /result\.applied === false[\s\S]{0,250}onApplyPending\(result\.config_version\)/,
  );
  assert.match(
    NODE_FORM,
    /onApplyPending\?: \(version: number\) => void/,
  );
  assert.match(
    DELETE_DIALOG,
    /result\.applied === false[\s\S]{0,250}onApplyPending\?\.\(result\.config_version\)/,
  );
  assert.match(NODES, /<NodeEnabledSwitch[\s\S]{0,200}onApplyPending=\{trackApplyPending\}/);
});

test("apply_failed has its own destructive badge, not the skipped-node wording", () => {
  assert.match(BADGES, /problem\.code === "node\.apply_failed"/);
  assert.match(BADGES, /nodes\.issues\.applyFailedWithServer/);
  assert.match(BADGES, /applyFailed\s*\?[\s\S]{0,200}border-destructive/);
  assert.match(ZH, /applyFailed: "配置应用失败"/);
  assert.match(EN, /applyFailed: "Config apply failed"/);
  // failed 的服务器详情是红框 + 原文错误。
  assert.match(
    APPLY_STATUS,
    /summary\.status === "failed"[\s\S]{0,160}border-destructive\/40 bg-destructive\/5/,
  );
  assert.match(APPLY_STATUS, /\{summary\.error\}/);
});

test("apply_pending copy states the real retry limit and timeout copy is explicit", () => {
  assert.match(ZH, /applyPending:[\s\S]{0,120}最多自动重试 3 次/);
  assert.match(EN, /applyPending:[\s\S]{0,220}up to 3 times/);
  assert.match(ZH, /timeoutTitle:[\s\S]{0,120}等待应用结果超时/);
  assert.match(EN, /timeoutTitle:[\s\S]{0,120}Timed out waiting for the apply result/);
});
