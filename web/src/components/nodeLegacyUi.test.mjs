/**
 * 存量旧节点的可见性与可编辑性：
 * - 列表 / 详情常驻「不支持该组合，已跳过」；
 * - 编辑弹窗显示真实三件套，不再锁死只读；
 * - 停用 / 删除后的 servers 缓存刷新。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(SRC, file), "utf8");

const NODES = read("pages/Nodes.tsx");
const SHEET = read("components/nodes/NodeTrafficSheet.tsx");
const BADGES = read("components/nodes/NodeProblemBadges.tsx");
const DIALOG = read("components/nodes/NodeFormDialog.tsx");
const SCHEMAS = read("lib/schemas.ts");
const QUERIES = read("lib/queries.ts");

function section(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `缺少 ${startMarker}`);
  const next = source.indexOf("\nexport function ", start + startMarker.length);
  return source.slice(start, next === -1 ? source.length : next);
}

test("legacy skip markers come from the server problems and are bilingual", () => {
  assert.match(
    NODES,
    /import \{\s*NodeProblemBadges,\s*visibleNodeProblems,\s*\} from "@\/components\/nodes\/NodeProblemBadges"/,
  );
  assert.match(NODES, /<NodeProblemBadges node=\{node\} \/>/);
  assert.match(SHEET, /<NodeProblemBadges node=\{node\} \/>/);
  assert.match(BADGES, /data-slot="node-problem"/);
  assert.match(BADGES, /problem\.code === "node\.combo_unsupported"/);
  assert.match(BADGES, /nodes\.issues\.comboUnsupported/);
  assert.equal(zh.nodes.issues.comboUnsupported, "不支持该组合，已跳过");
  assert.equal(en.nodes.issues.comboUnsupported, "Unsupported combination, skipped");
  assert.equal(zh.nodes.issues.tlsCertMissing, "TLS 缺少证书，已跳过");
  assert.equal(en.nodes.issues.tlsCertMissing, "TLS certificate missing, skipped");
});

test("the edit dialog keeps the real legacy combo and unlocks all three selects", () => {
  // 不再有「协议/传输/安全层创建后只读」。
  assert.match(DIALOG, /nodeCombo\(node\)/);
  assert.match(DIALOG, /protocolOptions\.map/);
  assert.doesNotMatch(DIALOG, /disabled=\{isEdit \|\| pending\}/);
  assert.doesNotMatch(DIALOG, /nodes\.form\.readOnly/);
  assert.doesNotMatch(DIALOG, /nodes\.form\.securityReadOnlyHint/);
  // 编辑组合时同步写回片段，保存按钮在旧组合未改时仍可用。
  assert.match(DIALOG, /withNodeStream/);
  assert.match(DIALOG, /comboValid \|\| \(isEdit && !comboDirty\)/);
  assert.match(DIALOG, /protocol: values\.protocol/);
  // 表单校验允许旧组合未改时通过，以及旧 TLS 缺证书时改名。
  assert.match(SCHEMAS, /allowUnsupportedCombo/);
  assert.match(SCHEMAS, /comboUnchanged/);
  assert.match(SCHEMAS, /allowMissingCert/);
});

test("node mutations invalidate the servers cache after stop / delete", () => {
  const update = section(QUERIES, "export function useUpdateNode(");
  assert.match(update, /onSettled:[\s\S]*queryKeys\.servers/);
  const remove = section(QUERIES, "export function useDeleteNode(");
  assert.match(remove, /queryKeys\.servers/);
  const create = section(QUERIES, "export function useCreateNode(");
  assert.match(create, /queryKeys\.servers/);
});
