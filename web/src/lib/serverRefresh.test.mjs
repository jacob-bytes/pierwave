import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  AGENT_UPGRADE_POLL_MS,
  OVERVIEW_STATS_POLL_MS,
  SERVER_ATTENTION_POLL_MS,
  SERVER_IDLE_POLL_MS,
  overviewStatsRefetchInterval,
  serverNeedsAttention,
  serverRefetchInterval,
} from "./serverRefresh.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const online = (overrides = {}) => ({
  status: "online",
  last_seen_at: 1_700_000_000,
  agent_version: "0.20.7",
  agent_target_version: null,
  ...overrides,
});

test("constants: offline/new servers refresh fast, idle 15s, never high-frequency", () => {
  assert.equal(SERVER_ATTENTION_POLL_MS, 5_000);
  assert.equal(SERVER_IDLE_POLL_MS, 15_000);
  assert.equal(AGENT_UPGRADE_POLL_MS, 15_000);
  assert.equal(OVERVIEW_STATS_POLL_MS, 15_000);
  // 短轮询也只到 5 秒，不能比 apply 等待（1.5s）更密。
  assert.ok(SERVER_ATTENTION_POLL_MS >= 5_000);
  assert.ok(SERVER_IDLE_POLL_MS <= 30_000);
});

test("serverNeedsAttention covers offline and never-seen servers only", () => {
  assert.equal(serverNeedsAttention(online()), false);
  assert.equal(serverNeedsAttention(online({ status: "offline" })), true);
  // 新建后等待首次心跳：离线且 last_seen_at 为空。
  assert.equal(
    serverNeedsAttention(online({ status: "offline", last_seen_at: null })),
    true,
  );
  assert.equal(serverNeedsAttention(online({ last_seen_at: null })), true);
  // 在线但 Xray 停止仍是常规节奏，由 15 秒轮询覆盖，不永久 5 秒。
  assert.equal(serverNeedsAttention(online({ xray_running: false })), false);
});

test("all online without pending upgrades polls at 15s", () => {
  assert.equal(serverRefetchInterval([online(), online()]), SERVER_IDLE_POLL_MS);
  assert.equal(serverRefetchInterval([]), SERVER_IDLE_POLL_MS);
  assert.equal(serverRefetchInterval(null), SERVER_IDLE_POLL_MS);
  assert.equal(serverRefetchInterval(undefined), SERVER_IDLE_POLL_MS);
});

test("offline or newly created server triggers short polling (5s)", () => {
  assert.equal(
    serverRefetchInterval([online(), online({ status: "offline" })]),
    SERVER_ATTENTION_POLL_MS,
  );
  // 新建服务器：还没有 last_seen_at。
  assert.equal(
    serverRefetchInterval([online({ status: "offline", last_seen_at: null })]),
    SERVER_ATTENTION_POLL_MS,
  );
  assert.equal(
    serverRefetchInterval([online({ last_seen_at: null })]),
    SERVER_ATTENTION_POLL_MS,
  );
});

test("pending agent upgrade keeps its 15s poll; offline + pending uses 5s", () => {
  const pending = online({ agent_version: "0.20.7", agent_target_version: "0.20.8" });
  assert.equal(serverRefetchInterval([pending]), AGENT_UPGRADE_POLL_MS);
  assert.equal(
    serverRefetchInterval([pending, online({ status: "offline" })]),
    SERVER_ATTENTION_POLL_MS,
  );
  // 目标版本与当前版本相同（含 v 前缀/大小写归一）不算 pending。
  assert.equal(
    serverRefetchInterval([
      online({ agent_version: "v0.20.8", agent_target_version: "0.20.8" }),
    ]),
    SERVER_IDLE_POLL_MS,
  );
});

test("applyPollMs wins while waiting for apply; poll:false preserves legacy behavior", () => {
  // apply 等待（1.5s）优先于所有状态轮询。
  assert.equal(serverRefetchInterval([online()], { applyPollMs: 1_500 }), 1_500);
  assert.equal(
    serverRefetchInterval([online({ status: "offline" })], { applyPollMs: 1_500 }),
    1_500,
  );
  // 全局 ApplyPendingWatcher 关闭默认状态轮询：在线/离线都不轮询。
  assert.equal(serverRefetchInterval([online()], { poll: false }), false);
  assert.equal(
    serverRefetchInterval([online({ status: "offline" })], { poll: false }),
    false,
  );
  // 但升级在途的原有 15s 轮询保留（不因 poll:false 丢掉）。
  assert.equal(
    serverRefetchInterval(
      [online({ agent_target_version: "0.20.8" })],
      { poll: false },
    ),
    AGENT_UPGRADE_POLL_MS,
  );
});

test("overview stats poll fast when servers are offline, otherwise 15s", () => {
  assert.equal(overviewStatsRefetchInterval(undefined), OVERVIEW_STATS_POLL_MS);
  assert.equal(overviewStatsRefetchInterval(null), OVERVIEW_STATS_POLL_MS);
  assert.equal(
    overviewStatsRefetchInterval({ alerts: { offline_servers: 0 } }),
    OVERVIEW_STATS_POLL_MS,
  );
  assert.equal(
    overviewStatsRefetchInterval({ alerts: { offline_servers: 2 } }),
    SERVER_ATTENTION_POLL_MS,
  );
  assert.equal(
    overviewStatsRefetchInterval(
      { alerts: { offline_servers: 2 } },
      { poll: false },
    ),
    false,
  );
});

test("queries wire the polling helpers into useServers and useOverviewStats", () => {
  const queries = read("lib/queries.ts");
  assert.match(queries, /serverRefetchInterval\(query\.state\.data/);
  assert.match(queries, /overviewStatsRefetchInterval\(query\.state\.data/);
  assert.match(
    queries,
    /export function useOverviewStats\(\s*options: \{ enabled\?: boolean; poll\?: boolean \} = \{\},?\s*\)/,
  );
  assert.match(
    queries,
    /export function useServers\(\s*applyPollMs\?: number,\s*enabled = true,\s*options: \{ poll\?: boolean \} = \{\},?\s*\)/,
  );
  // 页签隐藏时不轮询：两个 query 都要显式关闭后台 interval。
  const overviewBlock = queries.slice(
    queries.indexOf("export function useOverviewStats("),
    queries.indexOf("export function useOverview("),
  );
  assert.match(overviewBlock, /refetchIntervalInBackground: false/);
  const serversBlock = queries.slice(
    queries.indexOf("export function useServers("),
    queries.indexOf("export function useServerMetrics("),
  );
  assert.match(serversBlock, /refetchIntervalInBackground: false/);
});

test("admin pages use default polling; global watcher opts out, non-admin still disabled", () => {
  const servers = read("pages/Servers.tsx");
  assert.match(servers, /const servers = useServers\(\);/);
  const overviewScope = read("components/overview/useOverviewScope.ts");
  assert.match(overviewScope, /const query = useServers\(\);/);
  const overview = read("pages/Overview.tsx");
  assert.match(overview, /const statsQuery = useOverviewStats\(\);/);
  const watcher = read("components/servers/ApplyPendingWatcher.tsx");
  // 全局 Provider 显式退出默认状态轮询，避免每个管理页都多打服务器请求；
  // 普通用户 enabled=false 仍不会请求 /servers。
  assert.match(
    watcher,
    /useServers\([\s\S]{0,220}canPollServers && withinDeadline \? APPLY_POLL_INTERVAL_MS : undefined,[\s\S]{0,240}\{ poll: false \}/,
  );
  // 只做 id→名称翻译 / 下拉选择的调用方也不轮询。
  const audit = read("components/logs/AuditPanel.tsx");
  assert.match(audit, /useServers\(undefined, true, \{ poll: false \}\)/);
  const multiSelect = read("components/servers/ServerMultiSelectField.tsx");
  assert.match(multiSelect, /useServers\(undefined, true, \{ poll: false \}\)/);
});
