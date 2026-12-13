// 服务器健康视图的**服务端分页**浏览器验收：截图 + 运行时断言。
//
// 前置：`cd web && npm run build`（脚本自己复制 dist 快照并起静态服务器，
// 不需要主控 / 数据库 / 真实 Agent；API 全部由 Playwright 拦截）。
// 用法：`node web/scripts/shots-server-health-pagination.mjs`
//   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
//   - `--check`：未指定 OUT_DIR 时落到系统临时目录。
//
// 覆盖：
// - 260 台服务器 / 168 小时：两个请求——`summary_only=1` + 全量 id 取 KPI，
//   普通请求 + 当前页 25 个 id 取热力图 / 当前资源；首屏 payload 不到全量 1/10；
// - 加载更多：请求累计 50 个 id，热力图 50 行（50×168 格）；
// - 切换模式（热力图 ↔ 趋势）回到第一页；
// - 筛选变化（清空一个分组）回到第一页，KPI 仍显示筛选后的全量口径；
// - 旧主控忽略 `summary_only`、返回全量桶：识别为降级，仍只挂 25 行、KPI 全量；
// - 1440 / 390、亮 / 暗无横向溢出、无控制台错误。
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
const CHECK = process.argv.includes("--check");
const OUT = process.env.OUT_DIR
  ? resolve(process.env.OUT_DIR)
  : CHECK
    ? mkdtempSync(resolve(tmpdir(), "pierwave-server-health-page-"))
    : resolve(WEB, "screenshots/server-health-pagination");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 的依赖里；与其它截图脚本相同的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        resolve(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      return await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

const { chromium } = await loadPlaywright();

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/* ------------------------------------------------------------------ */
/* dist 快照 + 静态服务器                                              */
/* ------------------------------------------------------------------ */

async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(
      resolve(tmpdir(), "pierwave-server-health-page-"),
    );
    try {
      cpSync(BUILD_DIST, directory, { recursive: true });
      const html = readFileSync(resolve(directory, "index.html"), "utf8");
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((url) => url.startsWith("/assets/"))
        .map((url) => resolve(directory, url.slice(1)));
      if (assets.length > 0 && assets.every((file) => existsSync(file))) {
        return directory;
      }
    } catch {
      // dist 正在被写入；等下一轮。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

const DIST = await snapshotDist();
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relativePath =
      url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = resolve(DIST, relativePath);
    if (!file.startsWith(DIST + sep) && file !== DIST) {
      throw new Error("path escape");
    }
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = resolve(DIST, "index.html");
      info = await stat(file).catch(() => null);
    }
    if (info === null) throw new Error("missing dist");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  }
});
await new Promise((resolvePromise) =>
  server.listen(0, "127.0.0.1", resolvePromise),
);
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.parse("2026-12-13T04:00:00Z") / 1000);
const HOUR = 3_600;
const END = Math.floor(NOW / HOUR) * HOUR;
const SERVERS_TOTAL = 260;
const PAGE_SIZE = 25;

const SERVERS = Array.from({ length: SERVERS_TOTAL }, (_, index) => {
  const number = String(index + 1).padStart(3, "0");
  return {
    id: `srv-${number}`,
    name: `server-${number}`,
    address: `10.0.0.${(index % 250) + 1}`,
    status: "online",
    xray_running: true,
    country_code: ["JP", "SG", "US", "DE", "HK"][index % 5],
    group_name: `group-${String(Math.floor(index / 10) + 1).padStart(2, "0")}`,
    load1: 0.4,
    mem_used: 4_000_000_000,
    mem_total: 8_000_000_000,
    disk_used: 40_000_000_000,
    disk_total: 120_000_000_000,
    latency_ms: 30,
    uptime_secs: 864_000,
    last_seen: NOW - 30,
  };
});

const SERVER_BY_ID = new Map(SERVERS.map((item) => [item.id, item]));

function selectedServers(serverIds) {
  return serverIds.length > 0
    ? serverIds
        .map((id) => SERVER_BY_ID.get(id))
        .filter((item) => item !== undefined)
    : SERVERS;
}

/** 普通请求：每台服务器 168 个小时桶（首屏只该请求当前页）。 */
function serverHealthBody(serverIds) {
  const selected = selectedServers(serverIds);
  const start = END - 167 * HOUR;
  const servers = selected.map((item, index) => ({
    id: item.id,
    name: item.name,
    status: "online",
    online_ratio: 0.999,
    current: {
      load1: 0.5 + (index % 7) * 0.2,
      mem_used: 4_000_000_000,
      mem_total: 8_000_000_000,
      disk_used: 40_000_000_000,
      disk_total: 120_000_000_000,
      latency_ms: 30,
    },
    buckets: Array.from({ length: 168 }, (_, hour) => ({
      ts: start + hour * HOUR,
      // 只有前三台在最后一段掉到 90%，制造几条异常窗口；其余全程在线。
      online_ratio: index < 3 && hour >= 150 ? 0.9 : 1,
      load1: 0.5 + (index % 7) * 0.2 + (hour % 6) * 0.05,
      mem_ratio: 0.45 + (index % 4) * 0.05,
      disk_ratio: 0.5,
      samples: 60,
    })),
  }));
  return {
    generated_at: END,
    hours: 168,
    bucket: HOUR,
    summary: summaryOf(selected),
    servers,
    scope: scopeOf(selected, serverIds.length > 0),
    warnings: { unknown_ids: [] },
  };
}

/** `summary_only=1`：servers 恒为 []，summary / scope 仍覆盖全部筛选 id。 */
function serverHealthSummaryBody(serverIds) {
  const selected = selectedServers(serverIds);
  return {
    generated_at: END,
    hours: 168,
    bucket: HOUR,
    summary: summaryOf(selected),
    servers: [],
    scope: scopeOf(selected, serverIds.length > 0),
    warnings: { unknown_ids: [] },
  };
}

function summaryOf(selected) {
  return {
    online_ratio_24h: 0.999,
    abnormal_servers: selected.filter(
      (item) => Number(item.id.slice(4)) <= 3,
    ).length,
    worst_disk_ratio: 0.5,
  };
}

function scopeOf(selected, filtered) {
  return {
    server_ids: filtered ? selected.map((item) => item.id) : [],
    servers_matched: filtered ? selected.length : 0,
    filtered,
  };
}

const FULL_BYTES = Buffer.byteLength(JSON.stringify(serverHealthBody([])));

function orders() {
  return { items: [] };
}

function statsOverview(total) {
  return {
    servers: { total, online: total },
    users: { total: 12, active: 10 },
    packages: { total: 4, instances: 7 },
    traffic: { today_bytes: 41 * 1024 ** 3, month_bytes: 620 * 1024 ** 3 },
    alerts: {
      expired_instances: 0,
      exhausted_instances: 0,
      offline_servers: 0,
      expiring_certs: 0,
    },
  };
}

function dayString(index) {
  return new Date(Date.UTC(2026, 11, 6) - (6 - index) * 86_400)
    .toISOString()
    .slice(0, 10);
}

function trafficStats() {
  return { days: [] };
}

function overviewData(total) {
  return {
    kpi: {
      servers_online: total,
      servers_total: total,
      nodes: 6,
      traffic_today: 41 * 1024 ** 3,
      traffic_month: 620 * 1024 ** 3,
      uptime_24h: 99.98,
    },
    series: Array.from({ length: 7 }, (_, index) => ({
      day: dayString(index),
      uplink: 2 * 1024 ** 3,
      downlink: 8 * 1024 ** 3,
    })),
    protocol_series: [],
    protocols: [],
    chains: {
      total: 0,
      degraded: 0,
      blocked: 0,
      forwards_total: 0,
      forwards_failing: 0,
      handshake_failures: 0,
    },
    top: [],
    top_users: [],
    top_nodes: [],
    package_split: [],
    scope: {
      server_ids: [],
      servers_matched: total,
      filtered: false,
      global: true,
    },
    warnings: { unknown_ids: [] },
  };
}

/* ------------------------------------------------------------------ */
/* API mock + 请求日志                                                 */
/* ------------------------------------------------------------------ */

async function mockApi(page, log, { oldBackend = false } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const serverIds = query.server_ids
      ? query.server_ids
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : [];

    const respond = (body, status = 200) => {
      const payload = JSON.stringify(body);
      log.push({
        method: request.method(),
        path: p,
        query,
        status,
        bytes: Buffer.byteLength(payload),
      });
      return route.fulfill({
        status,
        contentType: "application/json",
        body: payload,
      });
    };

    if (p === "/api/v1/auth/me") {
      return respond({
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
        },
      });
    }
    if (p === "/api/v1/health") {
      return respond({ status: "ok", version: "0.19.6", panel_name: "PierWave" });
    }
    if (p === "/api/v1/servers") return respond({ items: SERVERS });
    if (p === "/api/v1/stats/overview") {
      return respond(statsOverview(SERVERS_TOTAL));
    }
    if (p === "/api/v1/stats/traffic") return respond(trafficStats());
    if (p === "/api/v1/overview") {
      return respond(overviewData(SERVERS_TOTAL));
    }
    if (p.startsWith("/api/v1/overview/server-health")) {
      // 旧主控不认识 summary_only：照常返回全量桶（降级信号 = servers 非空）。
      const summaryOnly = !oldBackend && query.summary_only === "1";
      return respond(
        summaryOnly
          ? serverHealthSummaryBody(serverIds)
          : serverHealthBody(serverIds),
      );
    }
    if (p === "/api/v1/orders") return respond(orders());
    if (p === "/api/v1/sessions") return respond({ items: [] });
    if (p === "/api/v1/settings") {
      return respond({ items: {}, secret_errors: null });
    }
    if (p === "/api/v1/public/site") {
      return respond({ contact: {}, announcement: null });
    }
    if (p === "/api/v1/updates") {
      return respond({
        master: {
          current: "0.19.6",
          latest: null,
          update_available: false,
          release_url: null,
          released_at: null,
          checked_at: NOW,
          error: null,
        },
        agents: { current_protocol: 1, min_supported: 1, versions: [] },
      });
    }
    return respond({ items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与断言                                                        */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: true,
  args: ["--disable-gpu"],
});

const report = {
  base: BASE,
  dist: relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {},
};
report.metrics.fixtures = {
  servers: SERVERS_TOTAL,
  hours: 168,
  pageSize: PAGE_SIZE,
  fullBytes: FULL_BYTES,
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({
  width = 1440,
  height = 1000,
  theme = "dark",
  oldBackend = false,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(
    ({ theme: initialTheme }) => {
      localStorage.setItem("pierwave.theme", initialTheme);
      localStorage.setItem("pierwave.locale", "zh-CN");
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  const log = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, log, { oldBackend });
  return { context, page, errors, log };
}

async function shot(page, file, { fullPage = false } = {}) {
  await page.screenshot({ path: resolve(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function shotLocator(page, selector, file) {
  const locator = page.locator(selector);
  await locator.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await locator.screenshot({ path: resolve(OUT, file) });
  report.screenshots.push(file);
}

async function shotHeatmap(page, file) {
  await shotLocator(page, "[data-heatmap-card]", file);
}

async function settle(page) {
  await page.waitForSelector("[data-heatmap]", { timeout: 30_000 });
  await page.waitForTimeout(400);
}

function healthRequests(log) {
  return log.filter(
    (entry) => entry.path === "/api/v1/overview/server-health",
  );
}

function requestIds(entry) {
  return entry.query.server_ids
    ? entry.query.server_ids
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : [];
}

function summaryRequest(log) {
  return healthRequests(log)
    .filter((entry) => entry.query.summary_only === "1")
    .at(-1);
}

function pageRequest(log) {
  return healthRequests(log)
    .filter((entry) => entry.query.summary_only === undefined)
    .at(-1);
}

async function readHeatmap(page) {
  return page.evaluate(() => {
    const wrapper = document.querySelector("[data-heatmap]");
    const pager = wrapper?.querySelector(
      '[data-slot="server-health-pagination"]',
    );
    const count = pager?.querySelector(
      '[data-slot="server-health-pagination-count"]',
    );
    const loadMore = pager?.querySelector(
      '[data-slot="server-health-load-more"]',
    );
    const allLoaded = pager?.querySelector(
      '[data-slot="server-health-all-loaded"]',
    );
    return {
      rows: document.querySelectorAll("[data-heatmap-row]").length,
      cells: document.querySelectorAll("[data-heatmap-cell]").length,
      domNodes: document.querySelectorAll("*").length,
      pager: pager
        ? {
            shown: Number(pager.getAttribute("data-shown")),
            total: Number(pager.getAttribute("data-total")),
            loading: pager.getAttribute("data-loading"),
            countText: count?.textContent?.trim() ?? "",
            loadMore: Boolean(loadMore),
            allLoaded: Boolean(allLoaded),
          }
        : null,
      resourceLegend: document.querySelectorAll(
        "[data-resource-legend] [data-resource-legend-item]",
      ).length,
      resourcePager: (() => {
        const card = document.querySelector("[data-resource-card]");
        const value = card?.querySelector(
          '[data-slot="server-health-pagination"]',
        );
        return value
          ? {
              shown: Number(value.getAttribute("data-shown")),
              total: Number(value.getAttribute("data-total")),
            }
          : null;
      })(),
      resourceLoadMore: Boolean(
        document.querySelector(
          '[data-resource-card] [data-slot="server-health-load-more"]',
        ),
      ),
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    };
  });
}

async function clickHeatmapLoadMore(page) {
  const button = page.locator(
    '[data-heatmap] [data-slot="server-health-load-more"]',
  );
  await button.scrollIntoViewIfNeeded();
  await button.click();
}

async function loadAll(page) {
  let expected = await page.evaluate(
    () => document.querySelectorAll("[data-heatmap-row]").length,
  );
  for (let step = 0; step < 20; step += 1) {
    const more = page.locator(
      '[data-heatmap] [data-slot="server-health-load-more"]',
    );
    if ((await more.count()) === 0) break;
    expected = Math.min(SERVERS_TOTAL, expected + PAGE_SIZE);
    await clickHeatmapLoadMore(page);
    await page.waitForFunction(
      (rows) => document.querySelectorAll("[data-heatmap-row]").length === rows,
      expected,
      { timeout: 30_000 },
    );
  }
  await page.waitForTimeout(300);
}

function recordMetrics(label, view) {
  report.metrics[label] = {
    rows: view.rows,
    cells: view.cells,
    domNodes: view.domNodes,
    shown: view.pager?.shown ?? null,
    total: view.pager?.total ?? null,
    countText: view.pager?.countText ?? "",
    resourceLegend: view.resourceLegend,
  };
}

/* ------------------------------------------------------------------ */
/* 1440 暗色：首屏 / 加载更多 / 模式重置 / 筛选重置                    */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors, log } = await newPage();
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);

  const first = await readHeatmap(page);
  recordMetrics("first-1440-dark", first);
  check("首屏只挂 25 台服务器行", first.rows === PAGE_SIZE, `rows=${first.rows}`);
  check(
    "首屏格子数 = 25 × 168",
    first.cells === PAGE_SIZE * 168,
    `cells=${first.cells}`,
  );
  check(
    "首屏分页文案是「已加载 25 / 260 台」",
    first.pager?.shown === 25 &&
      first.pager?.total === 260 &&
      first.pager?.countText.includes("25") &&
      first.pager?.countText.includes("260"),
    JSON.stringify(first.pager),
  );
  check("首屏有加载更多按钮", first.pager?.loadMore === true);
  check(
    "当前资源图例也只挂 25 台",
    first.resourceLegend === PAGE_SIZE,
    `legend=${first.resourceLegend}`,
  );
  // 260 台全量热力图需要 43680 个格子；首屏应至少少一个数量级。
  check(
    "首屏格子数不到全量的 1/10",
    first.cells * 10 <= SERVERS_TOTAL * 168,
    `first=${first.cells} full=${SERVERS_TOTAL * 168}`,
  );

  // ---- 服务端分页契约：两个请求 ----
  const summary = summaryRequest(log);
  const page1 = pageRequest(log);
  check(
    "KPI 请求带 summary_only=1 且不带 server_ids（未筛选 = 全量）",
    summary !== undefined &&
      summary.query.summary_only === "1" &&
      summary.query.server_ids === undefined,
    JSON.stringify(summary?.query ?? null),
  );
  check(
    "首屏桶请求只带当前页 25 个 server_ids",
    page1 !== undefined && requestIds(page1).length === PAGE_SIZE,
    `ids=${requestIds(page1 ?? { query: {} }).length}`,
  );
  check(
    "summary_only 响应没有 buckets（servers 为空）",
    summary !== undefined &&
      summary.bytes < 2_000 &&
      summary.bytes * 10 < page1.bytes,
    `summary=${summary?.bytes}B page=${page1?.bytes}B`,
  );
  const firstBytes = (summary?.bytes ?? 0) + (page1?.bytes ?? 0);
  const ratio = firstBytes > 0 ? FULL_BYTES / firstBytes : 0;
  report.metrics.payload = {
    fullBytes: FULL_BYTES,
    summaryBytes: summary?.bytes ?? null,
    firstPageBytes: page1?.bytes ?? null,
    firstScreenBytes: firstBytes,
    ratio: Number(ratio.toFixed(2)),
  };
  check(
    "首屏 payload（summary + 首页）约为全量的 1/10",
    firstBytes * 10 <= FULL_BYTES,
    `first=${firstBytes}B full=${FULL_BYTES}B ratio=1/${ratio.toFixed(2)}`,
  );

  // KPI 仍是全量口径（260 台），不随分页变化。
  const kpiText = await page.locator("[data-server-kpis]").innerText();
  check(
    "KPI 显示全量 260 台有采样",
    kpiText.includes("260 台有采样"),
    kpiText,
  );
  // 异常列表的数据源只有已加载页的桶：卡底必须写清范围。
  const anomalyNote = await page
    .locator('[data-slot="server-health-anomaly-loaded"]')
    .innerText()
    .catch(() => "");
  check(
    "异常窗口注明只统计已加载的 25/260 台",
    anomalyNote.includes("25/260"),
    anomalyNote,
  );
  await shot(page, "server-health-260-first-1440-dark.png");
  await shotLocator(page, "[data-server-kpis]", "server-health-summary-1440-dark.png");
  await shotHeatmap(page, "server-health-260-first-1440-dark-card.png");
  await shotLocator(
    page,
    "[data-resource-card]",
    "server-health-260-first-1440-dark-resource.png",
  );

  await clickHeatmapLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll("[data-heatmap-row]").length === 50,
    undefined,
    { timeout: 10_000 },
  );
  const second = await readHeatmap(page);
  recordMetrics("load-more-1440-dark", second);
  check("加载更多后 50 行", second.rows === 50, `rows=${second.rows}`);
  check("加载更多后 50 × 168 格", second.cells === 50 * 168);
  check(
    "加载更多后文案更新为 50 / 260",
    second.pager?.shown === 50 && second.pager?.countText.includes("50"),
    JSON.stringify(second.pager),
  );
  const page2 = pageRequest(log);
  check(
    "加载更多请求累计 50 个 server_ids",
    page2 !== undefined && requestIds(page2).length === 50,
    `ids=${requestIds(page2 ?? { query: {} }).length}`,
  );
  check(
    "加载更多响应比首页大（多了 25 台的桶）",
    page2 !== undefined && page1 !== undefined && page2.bytes > page1.bytes,
    `first=${page1?.bytes}B second=${page2?.bytes}B`,
  );
  report.metrics.payload.loadMoreBytes = page2?.bytes ?? null;
  await shotHeatmap(page, "server-health-260-load-more-1440-dark.png");

  // 切到趋势再切回热力图：分页状态必须回到第一页。
  const modeTabs = page.locator("[data-uptime-mode-tabs]");
  await modeTabs.getByRole("tab", { name: "趋势", exact: true }).click();
  await page.waitForSelector("[data-uptime-trend]", { timeout: 10_000 });
  await modeTabs.getByRole("tab", { name: "热力图", exact: true }).click();
  await page.waitForSelector("[data-heatmap]", { timeout: 10_000 });
  await page.waitForTimeout(250);
  const afterMode = await readHeatmap(page);
  check(
    "切换模式后回到 25 行",
    afterMode.rows === PAGE_SIZE,
    `rows=${afterMode.rows}`,
  );
  await shotHeatmap(page, "server-health-mode-reset-1440-dark.png");

  // 全部加载（260 行）后测量全量 DOM，再改筛选：清空 group-01（10 台）
  // → 250 台，热力图应从 260 行回到第一页 25 行。
  await loadAll(page);
  const full = await readHeatmap(page);
  recordMetrics("all-loaded-1440-dark", full);
  check("全部加载后是 260 行", full.rows === SERVERS_TOTAL, `rows=${full.rows}`);
  check(
    "全量 DOM 明显高于首屏（首屏 < 1/4）",
    first.domNodes * 4 < full.domNodes,
    `first=${first.domNodes} full=${full.domNodes}`,
  );
  report.metrics.domReduction = {
    firstDomNodes: first.domNodes,
    fullDomNodes: full.domNodes,
    ratio: Number((full.domNodes / first.domNodes).toFixed(2)),
  };

  await page.locator("[data-server-filter-trigger]").click();
  await page.locator("[data-server-filter-search]").fill("group-01");
  await page.waitForTimeout(200);
  await page.locator("[data-server-filter-clear]").click();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => {
      const pager = document.querySelector(
        '[data-heatmap] [data-slot="server-health-pagination"]',
      );
      return pager?.getAttribute("data-total") === "250";
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForFunction(
    () => document.querySelectorAll("[data-heatmap-row]").length === 25,
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
  const filtered = await readHeatmap(page);
  recordMetrics("filter-reset-1440-dark", filtered);
  check(
    "筛选变化后回到 25 行",
    filtered.rows === PAGE_SIZE,
    `rows=${filtered.rows}`,
  );
  check(
    "筛选后的总数是 250 台",
    filtered.pager?.total === 250,
    JSON.stringify(filtered.pager),
  );
  check(
    "KPI 仍显示筛选后的全量采样台数（250 台）",
    (await page.locator("[data-server-kpis]").innerText()).includes(
      "250 台有采样",
    ),
    "KPI 没有显示筛选后的全量 250 台",
  );
  // 筛选后的 summary 请求带全部 250 个 id；桶请求只带当前页 25 个。
  const filteredSummary = summaryRequest(log);
  const filteredPage = pageRequest(log);
  check(
    "筛选后 summary_only 请求带全部 250 个 id",
    filteredSummary !== undefined &&
      requestIds(filteredSummary).length === 250,
    `ids=${requestIds(filteredSummary ?? { query: {} }).length}`,
  );
  check(
    "筛选后桶请求仍只带 25 个 id",
    filteredPage !== undefined && requestIds(filteredPage).length === 25,
    `ids=${requestIds(filteredPage ?? { query: {} }).length}`,
  );
  await shot(page, "server-health-filter-reset-1440-dark.png");
  await shotLocator(
    page,
    "[data-server-kpis]",
    "server-health-summary-filtered-1440-dark.png",
  );
  await shotHeatmap(page, "server-health-filter-reset-1440-dark-card.png");

  check("分页后无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 旧主控降级：忽略 summary_only，返回全量桶                            */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors, log } = await newPage({ oldBackend: true });
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readHeatmap(page);
  const summary = summaryRequest(log);
  check(
    "旧主控：summary 请求仍被发出，但响应是全量桶（降级信号）",
    summary !== undefined && summary.bytes > FULL_BYTES * 0.9,
    `summary=${summary?.bytes}B full=${FULL_BYTES}B`,
  );
  check(
    "旧主控降级：仍只挂首屏 25 行（本地切片，不白屏）",
    view.rows === PAGE_SIZE,
    `rows=${view.rows}`,
  );
  check(
    "旧主控降级：KPI 仍是全量 260 台",
    (await page.locator("[data-server-kpis]").innerText()).includes(
      "260 台有采样",
    ),
    "旧后端降级后 KPI 丢了口径",
  );
  check(
    "旧主控降级：分页总数仍是 260",
    view.pager?.total === 260,
    JSON.stringify(view.pager),
  );
  await clickHeatmapLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll("[data-heatmap-row]").length === 50,
    undefined,
    { timeout: 10_000 },
  );
  const after = await readHeatmap(page);
  check(
    "旧主控降级：加载更多本地追加到 50 行",
    after.rows === 50,
    `rows=${after.rows}`,
  );
  check(
    "旧主控降级：异常列表覆盖全量，不显示已加载范围提示",
    (await page
      .locator('[data-slot="server-health-anomaly-loaded"]')
      .count()) === 0,
  );
  check(
    "旧主控降级：无控制台错误",
    errors.length === 0,
    errors.join("\n").slice(0, 600),
  );
  await shot(page, "server-health-old-backend-1440-dark.png");
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1440 亮色                                                           */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await newPage({ theme: "light" });
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readHeatmap(page);
  check(
    "亮色首屏仍是 25 行",
    view.rows === PAGE_SIZE,
    `rows=${view.rows}`,
  );
  await shot(page, "server-health-260-first-1440-light.png");
  await shotHeatmap(page, "server-health-260-first-1440-light-card.png");
  check("亮色无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 390 暗色 / 亮色                                                     */
/* ------------------------------------------------------------------ */

for (const theme of ["dark", "light"]) {
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme,
  });
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readHeatmap(page);
  recordMetrics(`first-390-${theme}`, view);
  check(
    `390 ${theme} 首屏 25 行`,
    view.rows === PAGE_SIZE,
    `rows=${view.rows}`,
  );
  check(
    `390 ${theme} 无横向溢出`,
    view.documentScrollWidth <= view.viewport + 1,
    `scrollWidth=${view.documentScrollWidth} viewport=${view.viewport}`,
  );
  check(
    `390 ${theme} 分页文案可见`,
    view.pager?.countText.includes("25") === true,
    JSON.stringify(view.pager),
  );
  await shot(page, `server-health-260-first-390-${theme}.png`);
  await shotHeatmap(page, `server-health-260-first-390-${theme}-card.png`);

  await clickHeatmapLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll("[data-heatmap-row]").length === 50,
    undefined,
    { timeout: 10_000 },
  );
  const after = await readHeatmap(page);
  check(
    `390 ${theme} 加载更多后 50 行`,
    after.rows === 50,
    `rows=${after.rows}`,
  );
  check(
    `390 ${theme} 加载更多后仍无横向溢出`,
    after.documentScrollWidth <= after.viewport + 1,
    `scrollWidth=${after.documentScrollWidth} viewport=${after.viewport}`,
  );
  await shotHeatmap(page, `server-health-260-load-more-390-${theme}.png`);
  check(
    `390 ${theme} 无控制台错误`,
    errors.length === 0,
    errors.join("\n").slice(0, 600),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

await browser.close();
server.close();
writeFileSync(
  resolve(OUT, "report.json"),
  JSON.stringify(report, null, 2),
);

const failed = report.checks.filter((item) => !item.ok);
console.log(
  `server-health-pagination: ${report.checks.length - failed.length}/${report.checks.length} checks passed`,
);
console.log(
  `screenshots: ${report.screenshots.length} · payload ${report.metrics.payload?.firstScreenBytes}B → ${report.metrics.payload?.fullBytes}B (1/${report.metrics.payload?.ratio})`,
);
if (failed.length > 0) {
  console.error(failed.map((item) => `- ${item.name}: ${item.detail}`).join("\n"));
  process.exitCode = 1;
}
