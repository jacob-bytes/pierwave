/**
 * 服务器详情 Agent 身份展示（协议 38 / 迁移 0094）的纯逻辑与源码契约。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { hasAgentIdentity, shortAgentInstanceId } from "./agentIdentity.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const servers = read("pages/Servers.tsx");

function block(startMarker, endMarker) {
  const start = servers.indexOf(startMarker);
  const end = servers.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, `找不到源码块：${startMarker}`);
  return servers.slice(start, end);
}

test("instance id 截短：前 8 位 + … + 后 4 位，短值不截短，空值 null", () => {
  assert.equal(
    shortAgentInstanceId("12345678-1111-4111-8111-123456789abc"),
    "12345678…9abc",
  );
  assert.equal(shortAgentInstanceId("  short-id  "), "short-id");
  assert.equal(shortAgentInstanceId("1234567890123"), "1234567890123");
  assert.equal(shortAgentInstanceId("12345678901234"), "12345678…1234");
  assert.equal(shortAgentInstanceId(""), null);
  assert.equal(shortAgentInstanceId("   "), null);
  assert.equal(shortAgentInstanceId(null), null);
  assert.equal(shortAgentInstanceId(undefined), null);
});

test("身份判定：hostname 或 instance 任一非空才显示", () => {
  assert.equal(hasAgentIdentity("hk-1", null), true);
  assert.equal(hasAgentIdentity(null, "inst-1"), true);
  assert.equal(hasAgentIdentity("hk-1", "inst-1"), true);
  assert.equal(hasAgentIdentity(null, null), false);
  assert.equal(hasAgentIdentity("  ", "  "), false);
  assert.equal(hasAgentIdentity(undefined, undefined), false);
});

test("详情 Popover 显示 hostname / instance，不单独显示 boot_id", () => {
  const popover = block(
    "function ServerDetailsPopover",
    "function SelectAllCheckbox",
  );
  assert.match(popover, /server\.agent_hostname/);
  assert.match(popover, /server\.agent_instance_id/);
  assert.match(
    popover,
    /hasAgentIdentity\(\s*agentHostname,\s*agentInstanceId,?\s*\)/,
  );
  assert.match(popover, /showAgentIdentity \? \(/);
  assert.match(popover, /t\("servers\.detail\.agentHostname"\)/);
  assert.match(popover, /t\("servers\.detail\.agentInstance"\)/);
  assert.match(popover, /shortAgentInstanceId\(agentInstanceId\)/);
  assert.match(popover, /title=\{agentInstanceId \?\? undefined\}/);
  assert.match(popover, /t\("common\.notReported"\)/);
  assert.match(popover, /tone=\{agentHostname \? "default" : "muted"\}/);
  assert.match(popover, /tone=\{agentInstanceId \? "default" : "muted"\}/);
  assert.doesNotMatch(
    popover,
    /agent_boot_id/,
    "boot_id 只留作诊断，不在详情里单独展示",
  );
});

test("详情入口所有宽度可见，aria-label 不变", () => {
  assert.doesNotMatch(
    servers,
    /xl:hidden/,
    "详情入口不能再被 xl:hidden 藏起来（桌面端也要能打开）",
  );
  const trigger = block(
    "function ServerDetailsPopover",
    "<PopoverContent",
  );
  assert.match(trigger, /aria-label=\{t\("servers\.detailsAria", \{ name: server\.name \}\)\}/);
  // 详情 Popover 放宽并增加内边距，节点摘要改为独立浅底卡片。
  assert.match(servers, /w-\[min\(22rem,calc\(100vw-1rem\)\)\]/);
  assert.match(servers, /data-server-details-popover/);
  assert.match(servers, /overflow-y-auto p-3\.5/);
  assert.match(servers, /flex flex-col gap-2\.5 text-\[13px\]/);
  assert.match(servers, /data-server-node-summary/);
  assert.match(servers, /rounded-lg border border-border\/70 bg-muted\/20/);

});

test("DetailRow 支持 title，且保留既有 tone 行为", () => {
  const row = block("function DetailRow", "function LimitedNodesRow");
  assert.match(row, /title,\s*\n?\s*tone = "default",/);
  assert.match(row, /<dd\s*\n?\s*title=\{title\}/);
  assert.match(row, /tone === "muted" && "text-muted-foreground"/);
});

test("i18n：servers.detail.agentHostname / agentInstance 中英成对", () => {
  assert.equal(zh.servers.detail.agentHostname, "主机名");
  assert.equal(zh.servers.detail.agentInstance, "Agent 实例");
  assert.equal(en.servers.detail.agentHostname, "Hostname");
  assert.equal(en.servers.detail.agentInstance, "Agent instance");
});

test("api.ts 的 Server 带可选 Agent 身份字段（旧后端兼容）", () => {
  const api = read("lib/api.ts");
  assert.match(api, /\bagent_hostname\?: string \| null;/);
  assert.match(api, /\bagent_instance_id\?: string \| null;/);
  assert.match(api, /\bagent_boot_id\?: string \| null;/);
});
