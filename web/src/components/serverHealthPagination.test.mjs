/**
 * 服务器健康视图的客户端分页：纯逻辑 + 源码级接线。
 *
 * 真实首屏行数 / DOM 节点数 / 加载更多 / 筛选重置由
 * `scripts/shots-server-health-pagination.mjs` 在浏览器里量；这里锁住
 * 页大小、切片顺序、重置时机与 i18n 成对。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import {
  SERVER_HEALTH_PAGE_SIZE,
  nextServerHealthVisible,
} from "../lib/serverHealthView.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const view = read("components/overview/ServerHealthView.tsx");
const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const overview = read("components/overview/OverviewInsight.tsx");

test("页大小是 25，加载更多一次加一页并夹到总数", () => {
  assert.equal(SERVER_HEALTH_PAGE_SIZE, 25);
  assert.equal(nextServerHealthVisible(25, 260), 50);
  assert.equal(nextServerHealthVisible(250, 260), 260);
  assert.equal(nextServerHealthVisible(260, 260), 260);
  // 非法 / 空输入按第一页处理，不会出现 0 或 NaN。
  assert.equal(nextServerHealthVisible(0, 260), 25);
  assert.equal(nextServerHealthVisible(-3, 260), 25);
  assert.equal(nextServerHealthVisible(Number.NaN, 260), 25);
  // 空列表没有加载更多。
  assert.equal(nextServerHealthVisible(0, 0), 0);
  // 非法页大小回落到 25。
  assert.equal(nextServerHealthVisible(25, 260, 0), 50);
  assert.equal(nextServerHealthVisible(25, 260, Number.NaN), 50);
});

test("两个请求：summary_only + 全量 id 取 KPI，普通请求 + 当前页 id 取桶", () => {
  // 全量 id 由父级传入，切页顺序沿用 /servers 的 created_at DESC。
  assert.match(view, /allServerIds: readonly string\[\]/);
  assert.match(
    view,
    /const pageIds = useMemo\(\s*\(\) => scopeIds\.slice\(0, visibleCount\)/,
  );
  // 请求 1：全量筛选 id + summary_only。
  assert.match(
    view,
    /useServerHealthSummary\(\s*168,\s*3600,\s*filtered \? scopeIds : \[\]/,
  );
  // 请求 2：当前页 id（加载更多时 pageIds 增长）。
  assert.match(view, /useServerHealth\(\s*168,\s*3600,\s*pageIds/);
  // summary_only 参数只在 api.ts 拼一次。
  assert.match(api, /summaryOnly = false/);
  assert.match(api, /if \(summaryOnly\) params\.set\("summary_only", "1"\)/);
  // 两个请求的 query key 必须分开，否则互相覆盖缓存。
  assert.match(queries, /summaryOnly \? "summary" : "full"/);
  assert.match(
    queries,
    /queryKeys\.serverHealth\(hours, bucket, serverIds, true\)/,
  );
  // 热力图只拿已加载页，不再对全量数组做前端切片。
  assert.match(view, /buildHeatmapRows\(servers, columns, stepSecs/);
  assert.doesNotMatch(
    view,
    /buildHeatmapRows\(visibleServers/,
    "热力图不能再吃前端切片后的全量数组",
  );
  assert.match(view, /data-slot="server-health-pagination"/);
  assert.match(view, /data-slot="server-health-load-more"/);
  assert.match(view, /data-slot="server-health-pagination-count"/);
  assert.match(view, /data-loading=\{loading \? "true" : "false"\}/);
  assert.match(view, /disabled=\{loading\}/);
  assert.match(view, /t\("overview\.serverHealth\.paginationLoaded"/);
});

test("KPI 取 summary_only 的全量口径，不随分页变化", () => {
  assert.match(view, /isSummaryOnlyServerHealth\(summaryRaw\)/);
  assert.match(view, /normalizeServerHealthKpi\(summaryRaw\)/);
  assert.match(view, /kpi\.uptime24h/);
  assert.match(view, /kpi\.anomalyServers/);
  assert.match(view, /kpi\.diskMax/);
  // 采样台数的分母是全量筛选口径，不是当前页。
  assert.match(view, /const sampleServers = Math\.max\(\s*0,\s*scopeCount -/);
  assert.match(
    view,
    /const total = legacy \? anomalySnapshot\.servers\.length : scopeIds\.length/,
  );
  // summary_only 没有 7 天可用率 / 异常拆分时用不依赖明细的文案。
  assert.match(view, /overview\.serverHealth\.uptimeHintNoWeek/);
  assert.match(view, /overview\.serverHealth\.samplingCoverage/);
  assert.match(view, /overview\.serverHealth\.samplingHint/);
  assert.match(view, /overview\.serverHealth\.anomalyHintSummary/);
  assert.match(view, /overview\.serverHealth\.diskHintNoName/);
});

test("旧后端忽略 summary_only 时降级：全量快照 + 本地切页", () => {
  // 非空 servers = 旧主控，用这份全量数据当快照，第 2 个请求的数据不参与。
  assert.match(view, /legacy = true/);
  assert.match(view, /legacyServers\.slice\(0, visibleCount\)/);
  assert.match(view, /loadedOnly=\{!legacy\}/);
  // 旧路径仍使用服务端 summary（筛选后全量），异常列表也回到全量。
  assert.match(view, /anomalySnapshot\.summary\.uptime24h/);
});

test("切换筛选 / 模式回到第一页；加载更多基于已加载台数追加", () => {
  assert.match(view, /const pageKey = `\$\{mode\}\|\$\{scopeKey\}`/);
  assert.match(
    view,
    /setTrackedPageKey\(pageKey\);\s*setVisibleCount\(SERVER_HEALTH_PAGE_SIZE\);/,
  );
  assert.match(view, /nextServerHealthVisible\(/);
  // 菜单里把全量 id 传给 ServerHealthView。
  assert.match(overview, /allServerIds=\{allServerIds\}/);
  assert.match(overview, /scope\.servers\.map\(\(server\) => server\.id\)/);
});

test("KPI 全量口径，异常窗口只挂前 50 条并说明已加载范围", () => {
  assert.match(view, /ANOMALY_VISIBLE_LIMIT = 50/);
  assert.match(view, /windows\.slice\(0, ANOMALY_VISIBLE_LIMIT\)/);
  assert.match(view, /t\("overview\.serverHealth\.anomalyTruncated"/);
  assert.match(view, /t\("overview\.serverHealth\.anomalyLoadedOnly"/);
  assert.match(view, /loadedOnly && loaded < total/);
});

test("分页文案中英成对", () => {
  for (const key of [
    "paginationAria",
    "paginationLoaded",
    "paginationLoadMore",
    "paginationLoadMoreAria",
    "paginationAllLoaded",
    "anomalyTruncated",
    "anomalyLoadedOnly",
    "uptimeHintNoWeek",
    "samplingCoverage",
    "samplingHint",
    "samplingHintNone",
    "samplingHintUnknown",
    "anomalyHintSummary",
    "anomalyHintSummaryNone",
    "diskHintNoName",
  ]) {
    assert.ok(
      zh.overview.serverHealth[key],
      `zh-CN missing overview.serverHealth.${key}`,
    );
    assert.ok(
      en.overview.serverHealth[key],
      `en missing overview.serverHealth.${key}`,
    );
  }
});

test("当前资源空态填满卡片剩余高度，不在说明下方留白", () => {
  assert.match(view, /<CardContent className="flex min-h-0 min-w-0 flex-1/);
  const line = read("components/overview/ResourceLineChart.tsx");
  assert.match(line, /className="flex-1 py-12"/);
});
