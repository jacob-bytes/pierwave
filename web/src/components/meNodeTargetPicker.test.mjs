import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zhCN from "../i18n/zh-CN.ts";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function lookup(messages, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), messages);
}

const SUBSCRIPTION = "pages/me/Subscription.tsx";
const PICKER = "components/me/MeNodeTargetPicker.tsx";
const FORWARD = "components/me/MyForwardFormDialog.tsx";
const CHAIN = "components/me/MyChainFormDialog.tsx";

test("node tile renders the subscription endpoint as one monospace line", () => {
  const source = read(SUBSCRIPTION);
  // 端点行在磁贴内、等宽、单行截断，完整值在 title 里。
  const tile = source.slice(source.indexOf('data-slot="me-node-tile"'));
  assert.match(source, /data-slot="me-node-endpoint"/);
  assert.match(
    source,
    /className="mt-1 block min-w-0 truncate font-mono text-xs tabular-nums text-muted-foreground"/,
  );
  assert.match(source, /title=\{nodeTargetEndpoint\(node\)\}/);
  assert.match(source, /\{nodeTargetEndpoint\(node\)\}/);
  // 地址为空 / 端口非法时展示「—」由纯函数负责，磁贴不自己拼地址。
  assert.match(tile, /nodeTargetEndpoint\(node\)/);
  assert.doesNotMatch(tile, /node\.address|node\.port/);
});

test("the picker derives its value from the typed target fields", () => {
  const source = read(PICKER);
  assert.match(source, /const value = nodeTargetValue\(nodes, host, port\)/);
  assert.match(source, /value=\{value\}/);
  assert.match(source, /onValueChange=\{\(next\) =>/);
  // 手动填写 = 通知调用方清空目标字段；输入框不会反向 setState。
  assert.match(source, /if \(next === MANUAL_TARGET_VALUE\) \{\s*onPick\(null\);\s*return;/);
  assert.doesNotMatch(source, /useState/);
  assert.doesNotMatch(source, /selectedNodeId/);
});

test("unusable nodes stay listed but disabled with a visible reason", () => {
  const source = read(PICKER);
  assert.match(source, /const problem = nodeTargetProblem\(node\)/);
  assert.match(source, /disabled=\{problem !== null\}/);
  assert.match(source, /data-slot="me-node-target-reason"/);
  assert.match(source, /\{t\(problem\)\}/);
  assert.match(source, /data-slot="me-node-target-endpoint"/);
  assert.match(source, /\{nodeTargetEndpoint\(node\)\}/);
  // 每一行都是单行截断，长地址 / 长节点名都不会把下拉撑宽。
  assert.match(source, /flex w-full min-w-0 items-center gap-2/);
  assert.match(source, /min-w-0 flex-1 truncate/);
  assert.match(source, /max-w-\[45%\] shrink-0 truncate font-mono/);
});

test("the picker trigger does not overflow a 390 dialog", () => {
  const source = read(PICKER);
  assert.match(source, /id=\{id\}/);
  assert.match(source, /className="w-full min-w-0"/);
  assert.match(source, /max-w-\[calc\(100vw-2rem\)\]/);
  // 两个对话框都用同一份选择器，并把当前手填值传进去。
  for (const path of [FORWARD, CHAIN]) {
    const dialog = read(path);
    assert.match(dialog, /<MeNodeTargetPicker/);
    assert.match(dialog, /host=\{targetHost\}/);
    assert.match(dialog, /port=\{targetPort\}/);
  }
});

test("selecting a node fills the target and manual edits then show 手动填写", () => {
  const forward = read(FORWARD);
  assert.match(forward, /function pickTargetNode\(node: MeNode \| null\)/);
  assert.match(forward, /const values = node \? nodeTargetValues\(node\) : \{ host: "", port: "" \}/);
  assert.match(forward, /form\.setValue\("target_host", values\.host/);
  assert.match(forward, /form\.setValue\("target_port", values\.port/);
  // 手填的 onChange 只写字段本身；选择器由 nodeTargetValue 反推，
  // 所以改过值后自然显示「手动填写」，无需手动重置选择器状态。
  // 手写 setValue 必须标脏，否则 Esc / 关闭确认会把编辑当成没改过。
  assert.match(
    forward,
    /form\.setValue\("target_host", event\.target\.value, \{[\s\S]{0,40}shouldDirty: true/,
  );
  assert.match(
    forward,
    /form\.setValue\("target_port", event\.target\.value, \{[\s\S]{0,40}shouldDirty: true/,
  );

  const chain = read(CHAIN);
  assert.match(chain, /function pickTargetNode\(node: MeNode \| null\)/);
  assert.match(chain, /const values = node \? nodeTargetValues\(node\) : \{ host: "", port: "" \}/);
  assert.match(chain, /setTargetHost\(values\.host\)/);
  assert.match(chain, /setTargetPort\(values\.port\)/);
  assert.match(chain, /onChange=\{\(event\) => \{\s*setTargetHost\(event\.target\.value\)/);
  assert.match(chain, /setTargetPort\(event\.target\.value\)/);
});

test("choosing 手动填写 clears both target fields so the picker cannot snap back", () => {
  // 回归：当前值恰好等于某节点的地址 / 端口时，只 return 会让 nodeTargetValue
  // 立刻反推出该节点，「手动填写」看起来完全没生效。两个对话框都必须清空。
  for (const path of [FORWARD, CHAIN]) {
    const dialog = read(path);
    assert.match(
      dialog,
      /const values = node \? nodeTargetValues\(node\) : \{ host: "", port: "" \}/,
      path,
    );
    assert.match(dialog, /values\.host/, path);
    assert.match(dialog, /values\.port/, path);
  }
});

test("both dialogs get nodes from the /me summary, not a second request", () => {
  const forwards = read("components/me/MyForwardsCard.tsx");
  assert.match(forwards, /nodes=\{summary\.nodes\}/);
  const page = read("pages/me/Forwards.tsx");
  assert.match(page, /<MyChainsCard nodes=\{summary\.nodes\} \/>/);
  const chains = read("components/me/MyChainsCard.tsx");
  assert.match(chains, /nodes=\{nodes\}/);
});

test("node target copy exists in both languages", () => {
  for (const [locale, messages] of [
    ["zh-CN", zhCN],
    ["en", en],
  ]) {
    for (const key of [
      "me.nodeTarget.label",
      "me.nodeTarget.aria",
      "me.nodeTarget.manual",
      "me.nodeTarget.addressMissing",
      "me.nodeTarget.portInvalid",
    ]) {
      const value = lookup(messages, key);
      assert.equal(typeof value, "string", `${locale} is missing ${key}`);
      assert.ok(value.trim().length > 0, `${locale} has an empty ${key}`);
    }
  }
  assert.equal(lookup(zhCN, "me.nodeTarget.label"), "从我的节点选择");
  assert.equal(lookup(zhCN, "me.nodeTarget.manual"), "手动填写");
  assert.equal(lookup(en, "me.nodeTarget.manual"), "Enter manually");
  assert.match(lookup(zhCN, "me.nodes.searchPlaceholder"), /地址/);
  assert.match(lookup(en, "me.nodes.searchPlaceholder"), /addresses/);
});
