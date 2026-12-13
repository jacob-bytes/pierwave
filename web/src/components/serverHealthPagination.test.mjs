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

test("热力图只把当前页交给 buildHeatmapRows，并渲染底部加载更多", () => {
  assert.match(view, /useState\(SERVER_HEALTH_PAGE_SIZE\)/);
  assert.match(
    view,
    /const visibleServers = useMemo\(\s*\(\) => servers\.slice\(0, visibleCount\)/,
  );
  assert.match(
    view,
    /buildHeatmapRows\(visibleServers, columns, stepSecs/,
  );
  assert.doesNotMatch(
    view,
    /buildHeatmapRows\(servers, columns, stepSecs/,
    "全量 servers 不能再进入热力图渲染",
  );
  // 首次渲染的格子数 = 25 台 × 168 小时，而不是 260 × 168。
  assert.match(view, /data-slot="server-health-pagination"/);
  assert.match(view, /data-slot="server-health-load-more"/);
  assert.match(view, /data-slot="server-health-pagination-count"/);
  assert.match(
    view,
    /nextServerHealthVisible\(current, servers\.length\)/,
  );
  assert.match(view, /t\("overview\.serverHealth\.paginationLoaded"/);
});

test("切换筛选 / 模式 / 资源指标都回到第一页", () => {
  // 热力图：mode 与筛选集合一起组成 pageKey，render 期间重置。
  assert.match(
    view,
    /const pageKey = `\$\{mode\}\|\$\{scopeKey\}`/,
  );
  assert.match(
    view,
    /if \(pageKey !== trackedPageKey\) \{\s*\/\/[^\n]*\n\s*setTrackedPageKey\(pageKey\);\s*setVisibleCount\(SERVER_HEALTH_PAGE_SIZE\);/,
  );
  // 当前资源折线：指标 + 筛选集合同样重置。
  assert.match(view, /const pageKey = `\$\{metric\}\|\$\{scopeKey\}`/);
  assert.match(
    view,
    /selectedRows\.slice\(0, visibleCount\)/,
  );
  assert.match(
    view,
    /nextServerHealthVisible\(current, selectedRows\.length\)/,
  );
  // 筛选集合由父级传入两张卡，避免各自用数组身份判断。
  assert.match(view, /scopeKey=\{effectiveSelectedIds\.join\(","\)\}/);
});

test("KPI 仍取 summary 全量口径，异常窗口只挂前 50 条", () => {
  // KPI 数字没有被切片影响：仍读 scopedSnapshot.summary。
  assert.match(view, /scopedSnapshot\.summary\.uptime24h/);
  assert.match(view, /scopedSnapshot\.summary\.anomalyServers/);
  assert.match(view, /ANOMALY_VISIBLE_LIMIT = 50/);
  assert.match(view, /windows\.slice\(0, ANOMALY_VISIBLE_LIMIT\)/);
  assert.match(
    view,
    /t\("overview\.serverHealth\.anomalyTruncated"/,
  );
});

test("分页文案中英成对", () => {
  for (const key of [
    "paginationAria",
    "paginationLoaded",
    "paginationLoadMore",
    "paginationLoadMoreAria",
    "paginationAllLoaded",
    "anomalyTruncated",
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
