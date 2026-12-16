/**
 * apply 失败的常驻展示：
 * - 服务器行 / 手机卡片 / 详情 popover 在 partial / failed 时渲染应用结果徽标；
 * - 节点页在服务器 apply 失败时展示同一份 ApplyStatusSection，而不是只靠 toast；
 * - REALITY 私钥无效的节点在节点行和手机卡片里有常驻警示。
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

const SERVERS = read("pages/Servers.tsx");
const NODES = read("pages/Nodes.tsx");
const BADGE = read("components/servers/ApplyStatus.tsx");

test("server row, mobile card and detail always carry the apply failure badge", () => {
  // 桌面身份列：不依赖 toast，线上有 apply_status 就渲染。
  assert.match(SERVERS, /<ApplyStatusBadge server=\{server\} className="shrink-0" \/>/);
  // 手机卡片：字段只在 summary 非空时加入，failed/partial 常驻。
  assert.match(
    SERVERS,
    /\.\.\.\(applySummary\(server\)\s*\?\s*\[[\s\S]{0,220}ApplyStatusBadge server=\{server\}/,
  );
  // 详情 popover 有完整错误原文与阶段信息。
  assert.match(SERVERS, /<ApplyStatusSection server=\{server\} \/>/);
  // 徽标组件在 ok / null / 未知状态不制造噪音；failed 原样展示 apply_error。
  assert.match(BADGE, /if \(!summary\) return null;/);
  assert.match(BADGE, /summary\.error/);
  assert.match(BADGE, /data-slot="apply-status"/);
  assert.match(BADGE, /type-micro/);
});

test("nodes page shows the server apply failure persistently", () => {
  assert.match(
    NODES,
    /import \{ ApplyStatusSection \} from "@\/components\/servers\/ApplyStatus"/,
  );
  assert.match(NODES, /\{server \? <ApplyStatusSection server=\{server\} \/> : null\}/);
  // 不是只用 toast；toast 仍在，但页面有持久展示。
  assert.match(NODES, /toast\.error\(errorText\(error, t\("nodes\.applyError"\)\)\)/);
});

test("invalid REALITY private keys are visible on node rows and mobile cards", () => {
  assert.match(NODES, /realityPrivateKeyIssue/);
  assert.match(NODES, /data-slot="node-reality-issue"/);
  assert.match(NODES, /nodes\.issues\.realityPrivateKeyInvalid/);
  assert.match(NODES, /nodes\.issues\.realityPrivateKeyMissing/);
  // 桌面行把问题徽标放在名称下方的独立可换行区域，避免挤占名称宽度。
  assert.match(
    NODES,
    /data-slot="node-issue-row"[\s\S]{0,400}<NodeRealityIssueBadge node=\{node\} \/>/,
  );
  assert.doesNotMatch(
    NODES,
    /<SpeedLimitBadge kbps=\{node\.bandwidth_kbps\} \/>\s*<NodeRealityIssueBadge node=\{node\} \/>/,
  );
  assert.match(
    NODES,
    /label: t\("nodes\.issues\.label"\),\s*value: <NodeRealityIssueBadge node=\{node\} \/>/,
  );
  // 徽标文本常驻，不是只有 hover 才出现的图标。
  assert.match(NODES, /<TriangleAlertIcon className="size-3" aria-hidden="true" \/>\s*\{text\}/);
});
