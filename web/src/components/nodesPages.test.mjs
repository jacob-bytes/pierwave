/**
 * 节点相关页面的源码级回归：卡片 / 页头 / 进场动画 / 版本文案 / 窄屏形态。
 *
 * 这些是跨文件的视觉约定（`Card`、`PageHeader`、`animate-enter`），
 * 用源码断言守住，避免以后又写回手写卡片或另一套页面头部。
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

test("the standalone NodesIndex server-card page is removed; /nodes only redirects", () => {
  const app = read("App.tsx");
  assert.ok(!app.includes("NodesIndexPage"), "App must not lazy-load NodesIndex");
  assert.match(app, /function NodesRedirect\(\)/);
  assert.match(app, /<Route path="nodes" element=\{<NodesRedirect \/>\} \/>/);
  assert.match(app, /URLSearchParams\(search\)\.get\("server"\)/);
  assert.match(app, /\/servers\/\$\{encodeURIComponent\(server\)\}\/nodes/);
  assert.doesNotMatch(app, /const NodesIndexPage/);

  const shell = read("components/AppShell.tsx");
  assert.ok(!shell.includes("nav.nodes"), "sidebar must not render a Nodes nav item");
  assert.ok(shell.includes("nodes|outbounds|forwards"), "servers nav also owns server node routes");

  const scope = read("components/packages/PackageNodeScopeField.tsx");
  assert.ok(!scope.includes('to="/nodes"'), "package scope link must not target /nodes");
  assert.ok(scope.includes('to="/servers"'));
  const traffic = read("components/overview/TrafficView.tsx");
  assert.ok(!traffic.includes('to="/nodes"'), "traffic leaderboard must not target /nodes");
  assert.ok(traffic.includes('to="/servers"'));
});

test("server details popover carries the node summary from the removed page", () => {
  const servers = read("pages/Servers.tsx");
  assert.match(servers, /function ServerNodeSummaryRow/);
  assert.match(servers, /from "@\/lib\/nodeServerCards"/);
  assert.match(servers, /nodeSummary\(server\)/);
  assert.match(servers, /protocolChips\(server\.node_protocols\)/);
  assert.match(servers, /data-server-node-summary/);
  assert.match(servers, /to=\{`\/servers\/\$\{server\.id\}\/nodes`\}/);
  assert.match(servers, /<ServerNodeSummaryRow server=\{server\} \/>/);
});

test("Nodes shares PageHeader and animate-enter", () => {
  const source = read("pages/Nodes.tsx");
  assert.ok(source.includes("PageHeader"), "pages/Nodes.tsx imports and renders PageHeader");
  assert.match(source, /<PageHeader/, "pages/Nodes.tsx renders the shared PageHeader");
  assert.ok(
    source.includes('className="animate-enter space-y-6"'),
    "pages/Nodes.tsx enters with animate-enter",
  );
  assert.ok(!source.includes("animate-in"), "pages/Nodes.tsx no longer uses the old animate-in entrance");
});

test("the config version badge says 配置 vN instead of a bare vN", () => {
  const nodes = read("pages/Nodes.tsx");
  assert.ok(nodes.includes('t("servers.configVersion"'), "config version reuses the shared label");
  assert.ok(!nodes.includes("v{server.config_version}"), "no bare vN badge is left behind");
  assert.ok(
    nodes.includes('title={t("servers.detail.configVersion")}'),
    "the node page badge explains it is the config version",
  );
  assert.equal(zh.servers.configVersion, "配置 v{version}");
  assert.equal(en.servers.configVersion, "Config v{version}");
  assert.equal(zh.servers.detail.configVersion, "配置版本");
  assert.equal(en.servers.detail.configVersion, "Config version");
});

test("Nodes renders mobile cards instead of the table at narrow widths", () => {
  const source = read("pages/Nodes.tsx");

  assert.ok(source.includes("useIsDesktop"), "the page picks the layout from the breakpoint");
  assert.match(source, /\{isDesktop \? \(/, "desktop table is gated behind isDesktop");
  assert.ok(
    source.includes("{!nodes.isPending && !isDesktop ? ("),
    "mobile card list renders only below the breakpoint",
  );
  assert.ok(
    source.includes("<MobileDataCard"),
    "narrow screens use the shared MobileDataCard",
  );
  assert.ok(
    source.includes("moreFields={"),
    "config fields use MobileDataCard's collapsible moreFields",
  );
  for (const label of [
    't("nodes.columns.port")',
    't("nodes.traffic.column")',
    't("nodes.columns.updatedAt")',
  ]) {
    assert.ok(
      source.includes(label),
      `config field ${label} lives in the More section`,
    );
  }
  assert.ok(
    !/<Table(?:\s|>)[^>]*className="[^"]*hidden[^"]*"/.test(source),
    "the table is not merely hidden with CSS",
  );
});

test("the desktop node table keeps the name and action columns sticky", () => {
  const source = read("pages/Nodes.tsx");

  assert.ok(source.includes('<TableCell sticky="left"'), "name column sticks left");
  assert.ok(source.includes('<TableCell sticky="right"'), "actions column sticks right");
  assert.ok(
    /index === COLUMN_COUNT - 1\s*\?\s*"right"/.test(source),
    "the last header sticks right",
  );
  assert.ok(
    /index === 0\s*\?\s*"left"/.test(source),
    "the first header sticks left",
  );
});

test("node mobile copy is bilingual", () => {
  assert.equal(zh.common.showMore, "更多");
  assert.equal(en.common.showMore, "More");
  assert.equal(zh.nodes.speedLimit.label, "限速");
  assert.equal(en.nodes.speedLimit.label, "Speed limit");
});
