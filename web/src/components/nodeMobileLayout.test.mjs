/**
 * 390 节点卡片布局：SS 名称不被徽标挤窄、开关不被拉成长条。
 *
 * 真实像素（SS 标题 196px、开关 24×14px、1440 名称列 ≥96px）由
 * web/screenshots/residual-ui/shots.mjs 在浏览器里断言；这里锁住结构。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const nodes = readFileSync(
  fileURLToPath(new URL("../pages/Nodes.tsx", import.meta.url)),
  "utf8",
);

test("SS method / speed badges move out of the name row into a wrapping meta row", () => {
  const nameRowStart = nodes.indexOf(
    '<div className="flex min-w-0 items-center gap-1.5">',
  );
  const metaRowStart = nodes.indexOf('data-slot="node-meta-row"');
  assert.ok(nameRowStart > 0 && metaRowStart > nameRowStart);
  const nameRow = nodes.slice(nameRowStart, metaRowStart);
  assert.doesNotMatch(nameRow, /<SsMethodBadge/);
  assert.doesNotMatch(nameRow, /<SpeedLimitBadge/);
  assert.match(
    nodes.slice(metaRowStart, metaRowStart + 400),
    /<SsMethodBadge node=\{node\} \/>[\s\S]{0,120}<SpeedLimitBadge kbps=\{node\.bandwidth_kbps\} \/>/,
  );
  assert.match(nodes.slice(metaRowStart, metaRowStart + 400), /flex-wrap/);
});

test("390 mobile card moves the enable switch into its own field row", () => {
  // 卡头不再挂 NodeEnabledSwitch badge，标题因此从 132px 回到 196px。
  assert.doesNotMatch(
    nodes,
    /badge=\{<NodeEnabledSwitch serverId=\{serverId\} node=\{node\} \/>\}/,
  );
  assert.match(
    nodes,
    /label: t\("nodes\.columns\.enabled"\)[\s\S]{0,220}<NodeEnabledSwitch[\s\S]{0,160}showLabel=\{false\}/,
  );
  // 开关容器必须只占内容宽度（inline-flex + w-auto + shrink-0），
  // 不能被 dd 拉成整行 / 长条。
  assert.match(nodes, /data-slot="node-enabled-switch"/);
  assert.match(nodes, /className="inline-flex w-auto shrink-0 items-center gap-2"/);
  assert.match(nodes, /<Switch[\s\S]{0,80}className="shrink-0"/);
});
