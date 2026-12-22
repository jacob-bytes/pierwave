/**
 * 概览 KPI 条统一 / 链路二级下划线子页 / 热力图折叠 / 流量榜负载标注的
 * 源码级回归测试。
 *
 * 这些是跨组件的视觉契约（同一栅格、同一字号、同一位置），单靠纯函数
 * 测不到；这里直接断言组件结构与 CSS，防止下一次改版又分裂成两套。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const kpi = read("components/overview/ChainKpi.tsx");
const server = read("components/overview/ServerHealthView.tsx");
const cost = read("components/overview/CostView.tsx");
const chainList = read("components/overview/ChainLatencyList.tsx");
const templateKpi = read("components/overview/ChainTemplateKpis.tsx");
const chainSectionTabs = read("components/overview/ChainSectionTabs.tsx");
const tabs = read("components/ui/tabs.tsx");
const traffic = read("components/overview/TrafficView.tsx");
const css = read("index.css");
const zh = read("i18n/zh-CN.ts");
const en = read("i18n/en.ts");

function includes(source, patterns, label) {
  for (const pattern of patterns) {
    assert.ok(source.includes(pattern), `${label} missing: ${pattern}`);
  }
}

test("KPI 唯一栅格：390 2×2、桌面 4 列、28px 数字、13px 副行、内容决定高度", () => {
  includes(
    kpi,
    [
      "grid-cols-2",
      "sm:grid-cols-4",
      "gap-px",
      "bg-border",
      "min-w-0",
      "py-3.5",
      "line-clamp-1",
      "text-[28px]",
      "text-[13px]",
      "break-words",
    ],
    "ChainKpi",
  );
  // 不允许再用固定 min-h 凑高度：高度 = 内容 + 固定 padding。
  assert.ok(!kpi.includes("min-h-["), "KPI cell must not set min-h");
  // 共用同一份实现：四个有 KPI 的视图都走 ChainKpi 的栅格 / 单元格。
  assert.match(chainList, /ChainKpiGrid/);
  assert.match(chainList, /ChainKpiCell/);
  assert.match(templateKpi, /ChainKpiGrid/);
  assert.match(templateKpi, /ChainKpiCell/);
  assert.match(server, /<ChainKpiGrid data-server-kpis>/);
  assert.match(server, /<ChainKpiCell/);
  assert.match(cost, /<ChainKpiGrid data-cost-kpis>/);
  assert.match(cost, /<ChainKpiCell/);
  // 旧的「始终三列、24px 数字」组件已经删掉，不允许再长回来。
  assert.equal(
    existsSync(
      fileURLToPath(
        new URL("../components/overview/InsightMetrics.tsx", import.meta.url),
      ),
    ),
    false,
    "InsightMetrics must not come back as a second KPI implementation",
  );
  for (const [label, source] of [
    ["ServerHealthView", server],
    ["CostView", cost],
  ]) {
    assert.ok(
      !source.includes("InsightMetrics"),
      `${label} must not use the old InsightMetrics`,
    );
    assert.ok(
      !source.includes("text-xl"),
      `${label} must not override the KPI value to 20px`,
    );
  }
});

test("资源状态四格：在线率 / 采样覆盖 / 异常 / 磁盘，桌面 4 列", () => {
  const start = server.indexOf("<ChainKpiGrid");
  const grid = server.slice(start, server.indexOf("</ChainKpiGrid>", start));
  assert.equal(
    (grid.match(/<ChainKpiCell/g) ?? []).length,
    4,
    "ServerHealthView must render four KPI cells",
  );
  assert.ok(
    !grid.includes("col-span-2"),
    "four health KPI cells must not span columns",
  );
  assert.match(grid, /overview\.serverHealth\.samplingCoverage/);
});

test("成本四格：桌面 4 列、390 2×2，首格不再跨列", () => {
  const start = cost.indexOf("<ChainKpiGrid");
  const grid = cost.slice(start, cost.indexOf("</ChainKpiGrid>", start));
  assert.equal(
    (grid.match(/<ChainKpiCell/g) ?? []).length,
    4,
    "CostView must render exactly four KPI cells",
  );
  // 四格不额外跨列：共用栅格的 grid-cols-2 / sm:grid-cols-4 直接给出
  // 390 2×2、桌面 4 列。
  assert.ok(
    !grid.includes("col-span-2"),
    "four cost KPI cells must not span columns",
  );
  for (const key of [
    "overview.cost.total",
    "overview.cost.currentYear",
    "overview.cost.next12",
    "overview.cost.monthly",
  ]) {
    assert.ok(grid.includes(key), `CostView KPI missing ${key}`);
  }
  assert.match(kpi, /grid-cols-2/);
  assert.match(kpi, /sm:grid-cols-4/);
  // 月均副行必须写明不含一次性；未来 12 个月副行只保留一句短句。
  assert.ok(grid.includes("overview.cost.monthlyHint"), "monthly hint missing");
  assert.ok(grid.includes("overview.cost.next12Hint"), "next12 hint missing");
  assert.ok(
    zh.includes('monthly: "月均开销"'),
    "zh-CN monthly label missing",
  );
  assert.ok(
    en.includes('monthly: "Monthly average"'),
    "en monthly label missing",
  );
  assert.ok(
    zh.includes('monthlyHint: "不含一次性"'),
    "zh-CN monthly hint missing",
  );
  assert.ok(
    en.includes('monthlyHint: "One-time excluded"'),
    "en monthly hint missing",
  );
  assert.ok(
    zh.includes('next12Hint: "按到期日排期累加 · 月付计 12 次"'),
    "zh-CN next12 hint missing",
  );
  assert.ok(
    en.includes('next12Hint: "Due-date schedule · monthly ×12"'),
    "en next12 hint missing",
  );
  // 四指标的链路 / 模板子页不额外跨列，桌面就是四等分。
  assert.ok(!chainList.includes("col-span-2"));
  assert.ok(!templateKpi.includes("col-span-2"));
});

test("链路二级子页：12px 下划线 tab，选中 primary、未选中 muted，位置不变", () => {
  includes(
    chainSectionTabs,
    [
      'variant="line"',
      'className="chain-section-tabs shrink-0"',
      "data-chain-section-tabs",
    ],
    "ChainSectionTabs",
  );
  // 子页仍由 OverviewInsight 渲染在筛选器右侧的同一组里（只在链路 tab）。
  const shell = read("components/overview/OverviewInsight.tsx");
  includes(
    shell,
    ["<ServerFilter", "<ChainSectionTabs", 'view === "chain" ?'],
    "OverviewInsight",
  );
  assert.ok(
    shell.indexOf("<ChainSectionTabs") > shell.indexOf("<ServerFilter"),
    "sub tabs must stay to the right of the server filter",
  );
  // 文字仍是 12px、未选中 muted、选中 primary；2px primary 下划线由
  // TabsList 的 SlidingIndicator 统一画（line variant → underline），
  // 不再由触发器自己的 `::after` 提供。
  includes(
    css,
    [
      ".chain-section-tabs {",
      '.chain-section-tabs [data-slot="tabs-trigger"]',
      "font-size: 0.75rem",
      "color: var(--muted-foreground)",
      '.chain-section-tabs [data-slot="tabs-trigger"][data-state="active"]',
      "color: var(--primary)",
    ],
    "index.css",
  );
  includes(
    tabs,
    ['variant === "line" ? "underline" : "pill"', '"rounded-none bg-primary"'],
    "Tabs",
  );
  const start = css.indexOf(".chain-section-tabs {");
  const end = css.indexOf("\n/*", start);
  assert.doesNotMatch(css.slice(start, end), /::after/);
});

test("热力图：全程无在线样本折叠成一行，可展开 / 收起且名称进 tooltip", () => {
  includes(
    server,
    [
      "buildHeatmapRows",
      "offlineExpanded",
      "data-heatmap-offline-row",
      "data-heatmap-offline-row-name",
      "aria-expanded={offlineExpanded}",
      "overview.serverHealth.offlineGroup",
      "overview.serverHealth.offlineGroupTooltip",
      "offlineServers.map((server) => server.name).join",
      "data-row={rowIndex}",
    ],
    "ServerHealthView heatmap",
  );
  // 聚合行只是折叠开关，本身不参与格子的键盘遍历；展开后的服务器行
  // 才重新拿到 data-heatmap-cell / data-row。
  const groupStart = server.indexOf("data-heatmap-offline-row\n");
  const groupEnd = server.indexOf("data-heatmap-row", groupStart);
  const groupBlock = server.slice(groupStart, groupEnd);
  assert.ok(groupStart > 0 && groupEnd > groupStart);
  assert.ok(
    !groupBlock.includes("data-heatmap-cell"),
    "collapsed aggregate row must not render keyboard cells",
  );
  // 图例 / 筛选逻辑没有被折叠分支改动。
  assert.match(server, /data-heatmap-legend/);
  assert.match(server, /<UptimeLegend approximate=/);
  // 新增文案必须中英成对。
  for (const key of [
    "offlineGroup",
    "offlineGroupTooltip",
    "offlineGroupExpand",
    "offlineGroupCollapse",
  ]) {
    assert.ok(zh.includes(`      ${key}:`), `zh-CN missing ${key}`);
    assert.ok(en.includes(`      ${key}:`), `en missing ${key}`);
  }
  for (const [locale, source] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const tooltip = source.match(/offlineGroupTooltip:\s*"([^"]*)"/);
    assert.ok(tooltip, `${locale} missing offlineGroupTooltip`);
    assert.ok(tooltip[1].includes("{n}"), `${locale} tooltip dropped {n}`);
    assert.ok(tooltip[1].includes("{names}"), `${locale} tooltip dropped {names}`);
  }
});

test("流量榜单：桌面端也标注「负载」，390 现有标注保留", () => {
  includes(
    traffic,
    [
      't("overview.loadLabel")',
      "<span className=\"md:hidden\">{loadLabel}</span>",
      'hidden font-sans text-[11px] text-muted-foreground md:inline',
      '<span className="hidden md:inline">{load}</span>',
    ],
    "TrafficView leaderboard",
  );
  // 新文案必须双语齐全。
  assert.ok(zh.includes('loadLabel: "负载"'), "zh-CN loadLabel missing");
  assert.ok(en.includes('loadLabel: "Load"'), "en loadLabel missing");
});
