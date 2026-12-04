import assert from "node:assert/strict";
import test from "node:test";

import {
  NODE_USAGE_TOP,
  formatLatency,
  formatSpeedLimit,
  formatUptime,
  nodeOnlineTone,
  nodeStatusById,
  nodeStatusSummary,
  nodeStatusView,
  nodeUsageBytes,
  nodeUsageName,
  nodeUsageOutOfScope,
  nodeUsageSharePercent,
  nodeUsageState,
  topNodeUsage,
} from "./meNodeInsights.ts";

/* ------------------------------------------------------------------ */
/* 套餐限速：null / 0 / 正数三种状态                                     */
/* ------------------------------------------------------------------ */

test("formatSpeedLimit treats null, 0 and dirty values as unlimited", () => {
  // 后端契约：null = 未配置、0 = 显式不限，两者都显示「不限速」。
  assert.equal(formatSpeedLimit(null), null);
  assert.equal(formatSpeedLimit(undefined), null);
  assert.equal(formatSpeedLimit(0), null);
  // 脏数据不画成限速档位。
  assert.equal(formatSpeedLimit(-1), null);
  assert.equal(formatSpeedLimit(Number.NaN), null);
  assert.equal(formatSpeedLimit(Number.POSITIVE_INFINITY), null);
});

test("formatSpeedLimit converts kbps to Mbps / Gbps with one decimal", () => {
  assert.equal(formatSpeedLimit(2000), "2 Mbps");
  // 后端示例档位 2048 kbps 是近似 2 Mbps，不显示 2.048。
  assert.equal(formatSpeedLimit(2048), "2 Mbps");
  assert.equal(formatSpeedLimit(1500), "1.5 Mbps");
  assert.equal(formatSpeedLimit(512), "0.5 Mbps");
  assert.equal(formatSpeedLimit(100), "0.1 Mbps");
  // 1 Gbps 起改用 Gbps；1,000,000 kbps 正好是 1 Gbps。
  assert.equal(formatSpeedLimit(1_000_000), "1 Gbps");
  assert.equal(formatSpeedLimit(2_500_000), "2.5 Gbps");
  // 上限 10 Gbps（后端校验 0..=10_000_000）。
  assert.equal(formatSpeedLimit(10_000_000), "10 Gbps");
});

test("a positive sub-1 Mbps limit never rounds down to 0 Mbps", () => {
  // 后端单位是 kbps 且允许 1..10_000_000；1 kbps 是合法的限速档。
  assert.equal(formatSpeedLimit(1), "0.001 Mbps");
  assert.equal(formatSpeedLimit(40), "0.04 Mbps");
  assert.equal(formatSpeedLimit(99), "0.1 Mbps");
  assert.equal(formatSpeedLimit(100), "0.1 Mbps");
  assert.equal(formatSpeedLimit(512), "0.5 Mbps");
  // 1 Mbps 起回到一位小数的档位显示。
  assert.equal(formatSpeedLimit(1_000), "1 Mbps");
  assert.equal(formatSpeedLimit(1_234), "1.2 Mbps");
});

/* ------------------------------------------------------------------ */
/* 节点状态：在线 / 离线 / 未知                                          */
/* ------------------------------------------------------------------ */

test("nodeOnlineTone only trusts strict booleans", () => {
  assert.equal(nodeOnlineTone(true), "online");
  assert.equal(nodeOnlineTone(false), "offline");
  // 旧后端缺字段 / 脏值时不能猜在线。
  assert.equal(nodeOnlineTone(undefined), "unknown");
  assert.equal(nodeOnlineTone(null), "unknown");
  assert.equal(nodeOnlineTone("true"), "unknown");
  assert.equal(nodeOnlineTone(1), "unknown");
});

test("nodeStatusView maps online / latency / uptime fields", () => {
  const view = nodeStatusView({
    node_id: "n-1",
    node_name: "香港 01",
    server_name: "香港",
    online: true,
    latency_ms: 42,
    uptime_24h: 99.6,
    last_seen_at: 1_700_000_000,
    has_data: true,
  });
  assert.deepEqual(view, {
    tone: "online",
    statusKey: "online",
    latencyMs: 42,
    uptimePercent: 99.6,
  });

  const offline = nodeStatusView({
    node_id: "n-2",
    node_name: "东京 01",
    server_name: "东京",
    online: false,
    latency_ms: 80,
    uptime_24h: 97,
    last_seen_at: null,
    has_data: true,
  });
  assert.equal(offline.tone, "offline");
  assert.equal(offline.statusKey, "offline");
});

test("nodeStatusView keeps — for no-data windows and missing items", () => {
  // has_data=false 时即使字段里残留数字也不能展示（后端语义是没有采样）。
  const noData = nodeStatusView({
    node_id: "n-3",
    node_name: "洛杉矶 01",
    server_name: "洛杉矶",
    online: true,
    latency_ms: 55,
    uptime_24h: 99.9,
    last_seen_at: null,
    has_data: false,
  });
  assert.equal(noData.tone, "online");
  assert.equal(noData.latencyMs, null);
  assert.equal(noData.uptimePercent, null);

  // 旧后端 404 / 节点不在列表：整行 —，状态点灰色未知。
  for (const missing of [null, undefined]) {
    const view = nodeStatusView(missing);
    assert.equal(view.tone, "unknown");
    assert.equal(view.statusKey, null);
    assert.equal(view.latencyMs, null);
    assert.equal(view.uptimePercent, null);
  }
});

test("latency / uptime formatting keeps — instead of 0", () => {
  assert.equal(formatLatency(42), "42 ms");
  assert.equal(formatLatency(42.4), "42 ms");
  assert.equal(formatLatency(0), "0 ms");
  assert.equal(formatLatency(null), "—");
  assert.equal(formatLatency(undefined), "—");
  assert.equal(formatLatency(-3), "—");
  assert.equal(formatLatency(Number.NaN), "—");

  assert.equal(formatUptime(99.6), "99.6%");
  assert.equal(formatUptime(99), "99%");
  assert.equal(formatUptime(100), "100%");
  assert.equal(formatUptime(99.96), "100%");
  assert.equal(formatUptime(0), "0%");
  assert.equal(formatUptime(null), "—");
  // 越界 / 脏数据不编造百分比。
  assert.equal(formatUptime(-1), "—");
  assert.equal(formatUptime(120), "—");
  assert.equal(formatUptime(Number.NaN), "—");
});

test("nodeStatusSummary counts online nodes and averages only online sampled latency", () => {
  const items = [
    online("n-1", 40),
    online("n-2", 50),
    online("n-3", null),
    { ...online("n-4", 70), online: false },
    { ...online("n-5", 90), has_data: false },
  ];
  const summary = nodeStatusSummary(items);
  assert.equal(summary.total, 5);
  // n-1 / n-2 / n-3 / n-5 在线（n-5 只是没有采样，online 仍来自 servers）；
  // n-4 显式离线。
  assert.equal(summary.online, 4);
  // 只算在线且有 24h 采样的 40 / 50：离线 n-4 的 70 与没有采样的 90
  // 都不能参与，否则「当前离线」或「没有采样」会被算进 24h 均值。
  assert.equal(summary.averageLatencyMs, 45);
});

test("nodeStatusSummary returns null average when nothing has data", () => {
  assert.deepEqual(nodeStatusSummary([]), {
    total: 0,
    online: 0,
    averageLatencyMs: null,
  });
  const items = [
    { ...online("n-1", 42), has_data: false },
    { ...online("n-2", null) },
  ];
  assert.equal(nodeStatusSummary(items).averageLatencyMs, null);
});

test("nodeStatusById keys by node id and tolerates missing lists", () => {
  const byId = nodeStatusById([online("n-1", 42), online("n-2", 50)]);
  assert.equal(byId.get("n-1")?.latency_ms, 42);
  assert.equal(byId.size, 2);
  assert.equal(nodeStatusById(null).size, 0);
  assert.equal(nodeStatusById(undefined).size, 0);
});

/* ------------------------------------------------------------------ */
/* 按节点用量                                                          */
/* ------------------------------------------------------------------ */

function usage(nodeId, bytes, share, deleted = false) {
  return {
    node_id: deleted ? null : nodeId,
    node_name: deleted ? "已删除" : nodeId,
    server_name: "server",
    bytes,
    share,
    node_deleted: deleted,
  };
}

test("topNodeUsage keeps the top five by bytes, stable on ties", () => {
  assert.equal(NODE_USAGE_TOP, 5);
  const items = [
    usage("a", 10, 0.1),
    usage("b", 90, 0.9),
    usage("c", 50, 0.5),
    usage("d", 70, 0.7),
    usage("e", 30, 0.3),
    usage("f", 20, 0.2),
    usage("g", 5, 0.05),
  ];
  assert.deepEqual(
    topNodeUsage(items).map((item) => item.node_id),
    ["b", "d", "c", "e", "f"],
  );
  assert.equal(topNodeUsage(items).length, 5);
  // 同值保持后端顺序（稳定排序）。
  assert.deepEqual(
    topNodeUsage([usage("x", 1, 0.5), usage("y", 1, 0.5)]).map(
      (item) => item.node_id,
    ),
    ["x", "y"],
  );
  // 空 / 非法 limit 不抛错。
  assert.deepEqual(topNodeUsage(null), []);
  assert.deepEqual(topNodeUsage([], 5), []);
  assert.deepEqual(topNodeUsage(items, 0), []);
});

test("nodeUsageSharePercent prefers share and falls back to bytes / total", () => {
  assert.equal(nodeUsageSharePercent({ share: 0.42, bytes: 999 }, 100), 42);
  // share 缺失 / 越界时用 bytes 算；没有总量时是 0。
  assert.equal(nodeUsageSharePercent({ share: Number.NaN, bytes: 25 }, 100), 25);
  assert.equal(nodeUsageSharePercent({ share: -1, bytes: 25 }, 100), 25);
  assert.equal(nodeUsageSharePercent({ share: 0.5, bytes: 25 }, 0), 50);
  // 夹到 0..100，脏 share 不会画出溢出条。
  assert.equal(nodeUsageSharePercent({ share: 8, bytes: 0 }, 100), 100);
  assert.equal(nodeUsageSharePercent({ share: Number.NaN, bytes: 0 }, 0), 0);
});

test("nodeUsageBytes rejects dirty rows", () => {
  assert.equal(nodeUsageBytes(usage("a", 0, 0)), 0);
  assert.equal(nodeUsageBytes(usage("a", 12, 0.1)), 12);
  assert.equal(nodeUsageBytes({ ...usage("a", -5, 0) }), null);
  assert.equal(nodeUsageBytes({ ...usage("a", Number.NaN, 0) }), null);
});

test("nodeUsageName localizes deleted rows and never renders empty names", () => {
  assert.equal(nodeUsageName(usage("Hong Kong 01", 1, 0.5), "已删除"), "Hong Kong 01");
  assert.equal(nodeUsageName(usage("a", 1, 0.5, true), "已删除"), "已删除");
  assert.equal(
    nodeUsageName({ node_deleted: false, node_name: "   " }, "Deleted"),
    "—",
  );
});

test("nodeUsageOutOfScope only trusts a strict false", () => {
  // 旧后端没有该字段 → 覆盖中；true → 覆盖中。
  assert.equal(nodeUsageOutOfScope({}), false);
  assert.equal(nodeUsageOutOfScope({ in_scope: undefined }), false);
  assert.equal(nodeUsageOutOfScope({ in_scope: true }), false);
  assert.equal(nodeUsageOutOfScope({ in_scope: false }), true);
  // 脏值不误判成失效。
  assert.equal(nodeUsageOutOfScope({ in_scope: "false" }), false);
  assert.equal(nodeUsageOutOfScope({ in_scope: 0 }), false);
});

test("nodeUsageState gives deleted priority over out-of-scope", () => {
  // 正常 / 仅失效 / 仅删除。
  assert.equal(nodeUsageState(usage("hk-01", 42, 0.6)), "active");
  assert.equal(
    nodeUsageState({ ...usage("hk-01", 42, 0.6), in_scope: true }),
    "active",
  );
  assert.equal(
    nodeUsageState({ ...usage("hk-01", 42, 0.6), in_scope: false }),
    "out",
  );
  assert.equal(nodeUsageState(usage("jp-01", 8, 0.2, true)), "deleted");
  // 两者同时为真只保留「已删除」这一种状态（徽章不叠加）。
  const both = { ...usage("jp-01", 8, 0.2, true), in_scope: false };
  assert.equal(nodeUsageState(both), "deleted");
  // 脏值不误判：in_scope 只有严格 false 才算失效。
  assert.equal(nodeUsageState({ ...usage("a", 1, 0.5), in_scope: "false" }), "active");
  assert.equal(nodeUsageState({ ...usage("a", 1, 0.5), in_scope: 0 }), "active");
});

test("in_scope=false keeps historical bytes, share and name", () => {
  const item = { ...usage("hk-01", 42, 0.6), in_scope: false };
  assert.equal(nodeUsageOutOfScope(item), true);
  assert.equal(nodeUsageState(item), "out");
  // 失效只加徽章，不影响历史用量 / 占比 / 名称。
  assert.equal(nodeUsageBytes(item), 42);
  assert.equal(nodeUsageSharePercent(item, 100), 60);
  assert.equal(nodeUsageName(item, "已删除"), "hk-01");
  // 与 node_deleted 同时出现时只显示「已删除」；历史用量照常。
  const both = { ...usage("jp-01", 8, 0.2, true), in_scope: false };
  assert.equal(nodeUsageOutOfScope(both), true);
  assert.equal(nodeUsageState(both), "deleted");
  assert.equal(nodeUsageName(both, "已删除"), "已删除");
  assert.equal(nodeUsageBytes(both), 8);
});

/** 一条最小可用的状态记录；`latency` 为 null 表示没有有效延迟。 */
function online(nodeId, latency) {
  return {
    node_id: nodeId,
    node_name: nodeId,
    server_name: "server",
    online: true,
    latency_ms: latency,
    uptime_24h: latency === null ? null : 99.6,
    last_seen_at: 1_700_000_000,
    has_data: true,
  };
}
