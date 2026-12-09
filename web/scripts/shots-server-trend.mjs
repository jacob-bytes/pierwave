#!/usr/bin/env node
/**
 * 服务器「趋势」抽屉截图 / Server trend drawer screenshots.
 *
 * 前置 / Prerequisite:
 *   cd web && npm run build
 * 用法 / Usage:
 *   node web/scripts/shots-server-trend.mjs
 *
 * 脚本自己起静态服务器并 mock API，不需要主控 / 数据库 / Agent。
 * 覆盖 / Coverage:
 * - CPU / 内存 / 网络 / 硬盘 / 连接五个 tab × 1440 / 390 × 亮 / 暗 = 20 张；
 * - range 从 24h 切到 7d 的重新请求与截图；
 * - 空数据、接口错误（带重试）、加载中三种状态；
 * - 390 全宽抽屉、无横向溢出；1440 抽屉宽度 ≥ 720px；
 * - 一次请求喂五个 tab：切 tab 不增加 metrics 请求；
 * - 请求 range 参数、null 缺口断开（data-points < total）、真实 0 的摘要显示；
 * - 主序列全 null、次序列有数据（CPU load-only / 网络 tx-only / 连接 process-only）；
 * - 打开焦点落在抽屉容器而不是 1h；Tab 焦点陷阱；Esc / X 关闭动画与焦点归还；
 * - 加载骨架按当前 tab 铺统计 / 主图 / 负载小图 / 时间轴；
 * - 英文 390 亮色一张，确认文案双语。
 *
 * 截图落在 `web/screenshots/server-trend/`，断言报告在 `report.json`。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "server-trend"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------------ */
/* Playwright                                                          */
/* ------------------------------------------------------------------ */

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = path.join(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        path.join(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      const mod = await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
      if (mod.chromium) return mod.chromium;
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  throw new Error(
    "Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright",
  );
}

/* ------------------------------------------------------------------ */
/* 静态服务器                                                          */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relativePath =
      url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = path.resolve(DIST, relativePath);
    if (!file.startsWith(DIST)) throw new Error("path escape");
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = path.join(DIST, "index.html");
      info = await stat(file).catch(() => null);
    }
    if (info === null) throw new Error("missing dist");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

/** 固定「现在」：UTC+8 2026-12-09 12:00，截图与时间轴可复现。 */
const NOW = Math.floor(Date.parse("2026-12-09T04:00:00Z") / 1_000);
const GB = 1024 ** 3;

const SERVER = {
  id: "srv-trend",
  name: "东京-01",
  address: "tokyo1.example.com",
  xray_mode: "external",
  status: "online",
  last_seen_at: NOW - 12,
  config_version: 12,
  created_at: NOW - 30 * 86_400,
  agent_version: "0.19.6",
  allow_agent_upgrade: true,
  agent_target_version: null,
  xray_running: true,
  nginx_running: true,
  load1: 0.42,
  mem_used: 4 * GB,
  mem_total: 8 * GB,
  disk_used: 60 * GB,
  disk_total: 120 * GB,
  uptime_secs: 864_000,
  latency_ms: 28,
  net_rx_bps: 320_000,
  net_tx_bps: 96_000,
  health_at: NOW - 12,
  arch: "x86_64",
  os_name: "Debian GNU/Linux",
  os_version: "12",
  virt: "kvm",
  country_code: "JP",
  group_name: "亚太",
  port_start: 30_000,
  port_end: 31_000,
  port_allow: [],
  internal_address: null,
  nic_name: null,
};

const SETTINGS = {
  panel_name: "PierWave",
  agent_base_url: "https://panel.example.com",
  subscription_base_url: "",
  login_max_attempts: 5,
  login_lock_secs: 300,
  session_ttl_hours: 24,
  agent_upgrade_concurrency: 1,
  public_status_enabled: 1,
  public_billing_visible: 1,
  update_check_enabled: true,
  update_check_interval_hours: 6,
};

const UPDATES = {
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
};

const RANGE_POINTS = {
  "1h": { points: 60, step: 60 },
  "24h": { points: 288, step: 300 },
  "7d": { points: 168, step: 3_600 },
  "30d": { points: 120, step: 21_600 },
  "90d": { points: 90, step: 86_400 },
};

/**
 * 生成一组可复现的序列：
 * - 最后一点 CPU / 速率 / 连接数都是 **0**，验证 0 不会被当成缺数据；
 * - 中间插入若干 null，验证折线断开、样本数 < 桶数；
 * - 内存最后 4GB / 8GB、硬盘 60GB / 120GB，摘要可核对。
 */
function metricsFixture(range) {
  const { points, step } = RANGE_POINTS[range];
  const end = Math.floor(NOW / step) * step + step;
  const start = end - points * step;
  const t = Array.from({ length: points }, (_, index) => start + index * step);
  const last = points - 1;
  const cpuGap = new Set([Math.floor(points * 0.38), Math.floor(points * 0.38) + 1]);
  const rxGap = new Set([Math.floor(points * 0.62), Math.floor(points * 0.62) + 1]);
  const connGap = new Set([Math.floor(points * 0.74)]);

  const cpu = t.map((_, index) => {
    if (cpuGap.has(index)) return null;
    if (index === last) return 0;
    return Math.round(28 + 34 * Math.sin(index / 7) + (index % 19) * 0.7);
  });
  const load1 = t.map((_, index) => {
    if (index >= 24 && index < 28) return null;
    if (index === last) return 0;
    return Number((0.32 + 0.6 * Math.abs(Math.sin(index / 11))).toFixed(2));
  });
  const memUsed = t.map((_, index) =>
    index === last ? 4 * GB : (2.6 + 1.2 * Math.abs(Math.sin(index / 9))) * GB,
  );
  const memTotal = t.map(() => 8 * GB);
  const diskUsed = t.map((_, index) =>
    index === last ? 60 * GB : (54 + (index % 6)) * GB,
  );
  const diskTotal = t.map(() => 120 * GB);
  const rx = t.map((_, index) => {
    if (rxGap.has(index)) return null;
    if (index === last) return 0;
    return Math.round(420_000 + 380_000 * Math.abs(Math.sin(index / 5)));
  });
  const tx = t.map((_, index) => {
    if (index === last) return 0;
    return Math.round(90_000 + 70_000 * Math.abs(Math.cos(index / 6)));
  });
  const conn = t.map((_, index) => {
    if (connGap.has(index)) return null;
    if (index === last) return 0;
    return Math.round(38 + 22 * Math.abs(Math.sin(index / 4)));
  });
  const process = t.map((_, index) => 132 + (index % 11));

  return {
    start,
    end,
    step_secs: step,
    t,
    cpu_percent: cpu,
    load1,
    mem_used: memUsed,
    mem_total: memTotal,
    disk_used: diskUsed,
    disk_total: diskTotal,
    rx_bps: rx,
    tx_bps: tx,
    conn_count: conn,
    process_count: process,
  };
}

function emptyMetrics(range) {
  const { points, step } = RANGE_POINTS[range];
  const end = Math.floor(NOW / step) * step + step;
  const start = end - points * step;
  const t = Array.from({ length: points }, (_, index) => start + index * step);
  const empty = () => t.map(() => null);
  return {
    start,
    end,
    step_secs: step,
    t,
    cpu_percent: empty(),
    load1: empty(),
    mem_used: empty(),
    mem_total: empty(),
    disk_used: empty(),
    disk_total: empty(),
    rx_bps: empty(),
    tx_bps: empty(),
    conn_count: empty(),
    process_count: empty(),
  };
}

/**
 * 主序列全 null、次序列有数据的场景：
 * - CPU tab：只有 1 分钟负载；
 * - 网络 tab：只有上传；
 * - 连接 tab：只有进程数。
 */
function secondaryMetrics(range) {
  const { points, step } = RANGE_POINTS[range];
  const end = Math.floor(NOW / step) * step + step;
  const start = end - points * step;
  const t = Array.from({ length: points }, (_, index) => start + index * step);
  const empty = () => t.map(() => null);
  const load = t.map((_, index) =>
    Number((0.4 + 0.5 * Math.abs(Math.sin(index / 8))).toFixed(2)),
  );
  const tx = t.map((_, index) =>
    Math.round(60_000 + 40_000 * Math.abs(Math.cos(index / 7))),
  );
  const process = t.map((_, index) => 120 + (index % 9));
  return {
    start,
    end,
    step_secs: step,
    t,
    cpu_percent: empty(),
    load1: load,
    mem_used: empty(),
    mem_total: empty(),
    disk_used: empty(),
    disk_total: empty(),
    rx_bps: empty(),
    tx_bps: tx,
    conn_count: empty(),
    process_count: process,
  };
}

/* ------------------------------------------------------------------ */
/* mock                                                               */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, options) {
  const requests = [];
  const metricsRequests = [];
  const scenario = options.scenario ?? "normal";

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    requests.push({ method: request.method(), path: p, url: url.toString() });

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.6",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/settings") {
      return json(route, { items: SETTINGS, secret_errors: null });
    }
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/servers") return json(route, { items: [SERVER] });
    if (p === "/api/v1/orders") return json(route, { items: [] });
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    if (p === "/api/v1/nodes") {
      return json(route, { items: [], total: 0, page: 1, per_page: 100 });
    }
    if (/^\/api\/v1\/servers\/[^/]+\/metrics$/.test(p)) {
      const range = url.searchParams.get("range") ?? "";
      metricsRequests.push({ range, url: url.toString() });
      if (!(range in RANGE_POINTS)) {
        return json(route, { error: "bad range" }, 400);
      }
      if (scenario === "error") {
        return json(
          route,
          { error: "指标服务暂时不可用，请稍后重试" },
          500,
        );
      }
      if (scenario === "loading") {
        await new Promise((resolve) => setTimeout(resolve, 4_000));
      }
      return json(
        route,
        scenario === "empty"
          ? emptyMetrics(range)
          : scenario === "secondary"
            ? secondaryMetrics(range)
            : metricsFixture(range),
      );
    }
    return json(route, { items: [] });
  });

  return { requests, metricsRequests };
}

/* ------------------------------------------------------------------ */
/* 浏览器与断言                                                        */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: HEADLESS,
  args: ["--disable-gpu"],
});

const report = {
  base: BASE,
  dist: path.relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) {
    report.failures = [...(report.failures ?? []), { name, detail }];
  }
}

const TABS = ["cpu", "memory", "network", "disk", "connections"];

async function newPage({ width, height, theme, locale = "zh-CN", scenario }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme: initialTheme, locale: initialLocale }) => {
      localStorage.setItem("pierwave.theme", initialTheme);
      localStorage.setItem("pierwave.locale", initialLocale);
    },
    { theme, locale },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    // error 场景故意返回 500，浏览器会记一条资源加载失败；那不是 JS 运行时错误。
    if (
      message.type() === "error" &&
      !message.text().startsWith("Failed to load resource:")
    ) {
      errors.push(message.text());
    }
  });
  const requests = await mockApi(page, { scenario });
  return { context, page, errors, ...requests };
}

async function shot(page, label) {
  const file = path.join(OUT, `${label}.png`);
  await page.screenshot({ path: file, fullPage: false });
  report.screenshots.push({ label, file: path.relative(ROOT, file) });
  return file;
}

async function openDrawer(page) {
  await page.goto(`${BASE}/servers`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#server-row-srv-trend", { timeout: 15_000 });
  await page
    .locator('#server-row-srv-trend button[aria-haspopup="menu"]')
    .first()
    .click();
  await page.waitForSelector('[data-slot="server-trend-open"]');
  await page.click('[data-slot="server-trend-open"]');
  await page.waitForSelector('[data-slot="server-trend-drawer"]');
}

async function measure(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('[data-slot="server-trend-drawer"]');
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    const panel = document.querySelector('[data-slot="server-trend-panel"]');
    const chart = document.querySelector('[data-slot="server-trend-chart"]');
    const rangeButton = document.querySelector(
      '[data-slot="server-trend-range"][data-active="true"]',
    );
    const stats = [
      ...document.querySelectorAll('[data-slot="server-trend-stat"]'),
    ].map((element) => ({
      key: element.getAttribute("data-stat"),
      value: element.getAttribute("data-value"),
      text:
        element
          .querySelector('[data-slot="server-trend-stat-value"]')
          ?.textContent?.trim() ?? "",
    }));
    const legends = [
      ...document.querySelectorAll('[data-slot="server-trend-legend"]'),
    ].map((element) => element.getAttribute("data-series"));
    const charts = [
      ...document.querySelectorAll('[data-slot="server-trend-chart"]'),
    ].map((element) => ({
      key: element.getAttribute("data-chart"),
      series: element.getAttribute("data-series"),
      points: Number(element.getAttribute("data-points") ?? "0"),
      validPoints: Number(element.getAttribute("data-valid-points") ?? "0"),
      segments: Number(element.getAttribute("data-segments") ?? "0"),
    }));
    const empty = document.querySelector('[data-slot="server-trend-empty"]');
    const loading = document.querySelector('[data-slot="server-trend-loading"]');
    const loadingStats = document.querySelector(
      '[data-slot="server-trend-loading-stats"]',
    );
    const loadingCharts = [
      ...document.querySelectorAll('[data-slot="server-trend-loading-chart"]'),
    ].map((element) => element.getAttribute("data-chart"));
    const loadingAxes = document.querySelectorAll(
      '[data-slot="server-trend-loading-axis"]',
    ).length;
    const paths = {};
    for (const path of document.querySelectorAll(
      '[data-slot="server-trend-chart"] path[data-series]',
    )) {
      const key = path.getAttribute("data-series");
      paths[key] = (paths[key] ?? 0) + 1;
    }
    const sheetElement = document.querySelector('[data-slot="sheet-content"]');
    const sheetStyle =
      sheetElement === null
        ? null
        : window.getComputedStyle(sheetElement);
    const error = document.querySelector('[data-slot="list-error"]');
    const status = document.querySelector('[data-slot="server-trend-status"]');
    const samples = document.querySelector('[data-slot="server-trend-samples"]');
    const foot = document.querySelector('[data-slot="server-trend-foot"]');
    const rect = (element) =>
      element === null ? null : element.getBoundingClientRect().width;
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      sheetWidth: rect(sheet),
      drawerScrollWidth: drawer?.scrollWidth ?? null,
      drawerClientWidth: drawer?.clientWidth ?? null,
      sheetScrollWidth: sheet?.scrollWidth ?? null,
      sheetClientWidth: sheet?.clientWidth ?? null,
      panelTab: panel?.getAttribute("data-tab") ?? null,
      hasPanel: panel !== null,
      hasChart: chart !== null,
      charts,
      stats,
      legends,
      range: rangeButton?.getAttribute("data-range") ?? null,
      emptyText: empty?.textContent?.trim() ?? null,
      loading: loading !== null,
      loadingTab: loading?.getAttribute("data-tab") ?? null,
      loadingStats: loadingStats?.children.length ?? 0,
      loadingCharts,
      loadingAxes,
      paths,
      sheetState: sheetElement?.getAttribute("data-state") ?? null,
      sheetAnimation: sheetStyle?.animationName ?? null,
      errorText: error?.textContent?.trim() ?? null,
      status: status?.getAttribute("data-status") ?? null,
      samplesText: samples?.textContent?.trim() ?? null,
      footText: foot?.textContent?.trim() ?? null,
    };
  });
}

function checkNoOverflow(label, info) {
  check(
    `${label}: document no horizontal overflow`,
    info.documentScrollWidth <= info.viewport + 1,
    JSON.stringify(info),
  );
  check(
    `${label}: drawer no horizontal overflow`,
    info.drawerScrollWidth !== null &&
      info.drawerClientWidth !== null &&
      info.drawerScrollWidth <= info.drawerClientWidth + 1,
    `${info.drawerScrollWidth} / ${info.drawerClientWidth}`,
  );
  check(
    `${label}: sheet no horizontal overflow`,
    info.sheetScrollWidth !== null &&
      info.sheetClientWidth !== null &&
      info.sheetScrollWidth <= info.sheetClientWidth + 1,
    `${info.sheetScrollWidth} / ${info.sheetClientWidth}`,
  );
}

async function selectTab(page, tab) {
  const current = await page.evaluate(
    () =>
      document
        .querySelector('[data-slot="server-trend-panel"]')
        ?.getAttribute("data-tab") ?? null,
  );
  if (current === tab) return;
  await page.click(`[data-slot="tabs-trigger"][data-tab="${tab}"]`);
  await page.waitForFunction(
    (next) =>
      document
        .querySelector('[data-slot="server-trend-panel"]')
        ?.getAttribute("data-tab") === next,
    tab,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(120);
}

/* ------------------------------------------------------------------ */
/* 场景 1：五 tab × 1440/390 × 亮暗                                    */
/* ------------------------------------------------------------------ */

for (const [width, height] of [
  [1440, 1000],
  [390, 844],
]) {
  for (const theme of ["dark", "light"]) {
    const { context, page, errors, metricsRequests } = await newPage({
      width,
      height,
      theme,
      scenario: "normal",
    });
    await openDrawer(page);
    await page.waitForSelector('[data-slot="server-trend-panel"]', {
      timeout: 15_000,
    });
    await page.waitForTimeout(150);

    check(
      `${width}-${theme}: one metrics request after opening`,
      metricsRequests.length === 1,
      JSON.stringify(metricsRequests),
    );
    check(
      `${width}-${theme}: initial request range=24h`,
      metricsRequests[0]?.range === "24h",
      JSON.stringify(metricsRequests),
    );
    const initialInfo = await measure(page);
    check(
      `${width}-${theme}: drawer width`,
      width === 390
        ? initialInfo.sheetWidth === 390
        : initialInfo.sheetWidth >= 720,
      String(initialInfo.sheetWidth),
    );

    for (const tab of TABS) {
      await selectTab(page, tab);
      const info = await measure(page);
      const label = `tabs-${tab}-${width}-${theme}`;
      await shot(page, label);
      report.metrics[label] = info;
      checkNoOverflow(label, info);
      check(`${label}: panel is the selected tab`, info.panelTab === tab, String(info.panelTab));
      check(
        `${label}: summary count`,
        info.stats.length === (tab === "cpu" || tab === "memory" || tab === "disk" ? 3 : 4),
        String(info.stats.length),
      );
      check(
        `${label}: chart count`,
        info.charts.length === (tab === "cpu" ? 2 : 1),
        JSON.stringify(info.charts),
      );
      if (tab === "network") {
        check(
          `${label}: rx/tx legend`,
          info.legends.join(",") === "rx,tx",
          info.legends.join(","),
        );
        check(
          `${label}: zero current rate is rendered`,
          info.stats.find((stat) => stat.key === "currentRx")?.text === "0 B/s" &&
            info.stats.find((stat) => stat.key === "currentTx")?.text === "0 B/s",
          JSON.stringify(info.stats),
        );
      }
      if (tab === "connections") {
        check(
          `${label}: conn/process legend`,
          info.legends.join(",") === "connections,process",
          info.legends.join(","),
        );
        check(
          `${label}: zero connections are rendered`,
          info.stats.find((stat) => stat.key === "currentConn")?.text === "0",
          JSON.stringify(info.stats),
        );
      }
      if (tab === "cpu") {
        check(
          `${label}: zero CPU is rendered`,
          info.stats.find((stat) => stat.key === "current")?.text === "0%",
          JSON.stringify(info.stats),
        );
        const main = info.charts.find((chart) => chart.key === "main");
        check(
          `${label}: null CPU gap breaks the line`,
          main.validPoints < main.points && main.segments >= 2,
          JSON.stringify(main),
        );
      }
      if (tab === "memory") {
        check(
          `${label}: memory used/total summary`,
          (info.footText ?? "").includes("4 GB / 8 GB"),
          String(info.footText),
        );
      }
      if (tab === "disk") {
        check(
          `${label}: disk used/total summary`,
          (info.footText ?? "").includes("60 GB / 120 GB"),
          String(info.footText),
        );
      }
    }

    check(
      `${width}-${theme}: switching tabs did not refetch metrics`,
      metricsRequests.length === 1,
      JSON.stringify(metricsRequests),
    );

    // range 切换：24h → 7d，必须重新请求，且切 tab 仍不重复请求。
    await page.click('[data-slot="server-trend-range"][data-range="7d"]');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-slot="server-trend-range"][data-range="7d"]')
          ?.getAttribute("data-active") === "true",
    );
    await page.waitForSelector('[data-slot="server-trend-panel"]', {
      timeout: 15_000,
    });
    await page.waitForTimeout(150);
    check(
      `${width}-${theme}: range switch requests 7d`,
      metricsRequests.length === 2 && metricsRequests[1]?.range === "7d",
      JSON.stringify(metricsRequests),
    );
    await selectTab(page, "cpu");
    check(
      `${width}-${theme}: tab switch after range did not refetch`,
      metricsRequests.length === 2,
      JSON.stringify(metricsRequests),
    );
    const rangeInfo = await measure(page);
    const rangeLabel = `range-7d-${width}-${theme}`;
    await shot(page, rangeLabel);
    report.metrics[rangeLabel] = rangeInfo;
    checkNoOverflow(rangeLabel, rangeInfo);
    check(
      `${rangeLabel}: 7d active and samples updated`,
      rangeInfo.range === "7d" && (rangeInfo.samplesText ?? "").includes("168"),
      `${rangeInfo.range} / ${rangeInfo.samplesText}`,
    );

    // 切回 24h 也必须重新请求（staleTime=0），不能吃缓存。
    await page.click('[data-slot="server-trend-range"][data-range="24h"]');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-slot="server-trend-range"][data-range="24h"]')
          ?.getAttribute("data-active") === "true",
    );
    await page.waitForSelector('[data-slot="server-trend-panel"]', {
      timeout: 15_000,
    });
    await page.waitForTimeout(150);
    check(
      `${width}-${theme}: switching back to 24h refetches`,
      metricsRequests.length === 3 && metricsRequests[2]?.range === "24h",
      JSON.stringify(metricsRequests),
    );

    check(
      `${width}-${theme}: no runtime errors`,
      errors.length === 0,
      errors.join("\n"),
    );
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景 2：英文 390 亮色                                                */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "light",
    locale: "en",
    scenario: "normal",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-panel"]');
  await page.waitForTimeout(150);
  const info = await measure(page);
  const label = "tabs-cpu-390-light-en";
  await shot(page, label);
  report.metrics[label] = info;
  checkNoOverflow(label, info);
  check(
    `${label}: English tabs`,
    (await page.textContent('[data-slot="tabs-trigger"][data-tab="memory"]'))?.trim() ===
      "Memory",
    await page.textContent('[data-slot="tabs-trigger"][data-tab="memory"]'),
  );
  check(
    `${label}: English legend`,
    (await page.textContent('[data-slot="server-trend-legend"][data-series="cpu"]'))?.includes("CPU"),
    await page.textContent('[data-slot="server-trend-legend"][data-series="cpu"]'),
  );
  check(`${label}: no runtime errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 3：空数据                                                      */
/* ------------------------------------------------------------------ */

for (const [width, height, theme] of [
  [1440, 1000, "dark"],
  [390, 844, "light"],
]) {
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    scenario: "empty",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-empty"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(120);
  const info = await measure(page);
  const label = `empty-${width}-${theme}`;
  await shot(page, label);
  report.metrics[label] = info;
  checkNoOverflow(label, info);
  check(`${label}: empty state`, info.emptyText === "这个时间范围内没有采样", String(info.emptyText));
  check(`${label}: no chart in empty state`, info.charts.length === 0);
  check(`${label}: no stats in empty state`, info.stats.length === 0);
  check(`${label}: no runtime errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 4：接口错误 + 重试                                              */
/* ------------------------------------------------------------------ */

for (const [width, height, theme] of [
  [1440, 1000, "dark"],
  [390, 844, "light"],
]) {
  const { context, page, errors, metricsRequests } = await newPage({
    width,
    height,
    theme,
    scenario: "error",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="list-error"]', { timeout: 15_000 });
  await page.waitForTimeout(120);
  const info = await measure(page);
  const label = `error-${width}-${theme}`;
  await shot(page, label);
  report.metrics[label] = info;
  checkNoOverflow(label, info);
  check(
    `${label}: error is visible`,
    (info.errorText ?? "").includes("指标服务暂时不可用"),
    String(info.errorText),
  );
  check(
    `${label}: retry button is visible`,
    (await page.locator('[data-slot="list-error"] button').count()) === 1,
    String(await page.locator('[data-slot="list-error"] button').count()),
  );
  await page.click('[data-slot="list-error"] button');
  await page.waitForFunction(
    () => document.querySelector('[data-slot="list-error"]') !== null,
  );
  await page.waitForTimeout(150);
  check(
    `${label}: retry issues another request`,
    metricsRequests.length >= 2,
    JSON.stringify(metricsRequests),
  );
  check(`${label}: no runtime errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 5：加载中                                                      */
/* ------------------------------------------------------------------ */

for (const [width, height, theme] of [
  [1440, 1000, "dark"],
  [390, 844, "light"],
]) {
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    scenario: "loading",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-loading"]', {
    timeout: 10_000,
  });
  // 等抽屉入场动画（200ms）结束，截图里才是完整的不透明面板。
  await page.waitForTimeout(300);
  const info = await measure(page);
  const label = `loading-${width}-${theme}`;
  await shot(page, label);
  report.metrics[label] = info;
  checkNoOverflow(label, info);
  check(`${label}: loading state`, info.loading === true);
  check(`${label}: no panel while loading`, info.hasPanel === false);
  check(`${label}: no runtime errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 6：主序列全 null、次序列有数据                                  */
/* ------------------------------------------------------------------ */

for (const [width, height, theme] of [
  [1440, 1000, "dark"],
  [390, 844, "light"],
]) {
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    scenario: "secondary",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-panel"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(150);

  // CPU：主序列全 null，1 分钟负载仍有线；「当前」按最后桶显示 —。
  const cpu = await measure(page);
  const cpuLabel = `secondary-cpu-${width}-${theme}`;
  await shot(page, cpuLabel);
  report.metrics[cpuLabel] = cpu;
  checkNoOverflow(cpuLabel, cpu);
  check(
    `${cpuLabel}: CPU 主线无数据但负载小图有线，不进入空态`,
    cpu.loading === false &&
      cpu.emptyText === null &&
      cpu.charts.length === 2 &&
      cpu.charts[0].validPoints === 0 &&
      cpu.charts[1].validPoints > 0 &&
      cpu.charts[1].segments > 0 &&
      (cpu.paths.load ?? 0) > 0,
    JSON.stringify({ charts: cpu.charts, paths: cpu.paths, empty: cpu.emptyText }),
  );
  check(
    `${cpuLabel}: 最后桶 CPU 为缺口时当前是 —，不拿旧值补位`,
    cpu.stats.find((stat) => stat.key === "current")?.text === "—",
    JSON.stringify(cpu.stats),
  );

  // 网络：下载全 null，上传仍有线；当前 ↓ 是 —，当前 ↑ 是有效值。
  await selectTab(page, "network");
  const network = await measure(page);
  const networkLabel = `secondary-network-${width}-${theme}`;
  await shot(page, networkLabel);
  report.metrics[networkLabel] = network;
  checkNoOverflow(networkLabel, network);
  check(
    `${networkLabel}: 下载全空时仍画上传线`,
    network.emptyText === null &&
      network.charts.length === 1 &&
      network.charts[0].segments > 0 &&
      (network.paths.tx ?? 0) > 0 &&
      (network.paths.rx ?? 0) === 0,
    JSON.stringify({ charts: network.charts, paths: network.paths }),
  );
  check(
    `${networkLabel}: 当前 ↓ 为 —、当前 ↑ 有值，采样数不是 0`,
    network.stats.find((stat) => stat.key === "currentRx")?.text === "—" &&
      network.stats.find((stat) => stat.key === "currentTx")?.text !== "—" &&
      !(network.samplesText ?? "").startsWith("0 /"),
    JSON.stringify({ stats: network.stats, samples: network.samplesText }),
  );

  // 连接：连接数全 null，进程数仍有线。
  await selectTab(page, "connections");
  const connections = await measure(page);
  const connLabel = `secondary-conn-${width}-${theme}`;
  await shot(page, connLabel);
  report.metrics[connLabel] = connections;
  checkNoOverflow(connLabel, connections);
  check(
    `${connLabel}: 连接全空时仍画进程线`,
    connections.emptyText === null &&
      connections.charts.length === 1 &&
      connections.charts[0].segments > 0 &&
      (connections.paths.process ?? 0) > 0 &&
      (connections.paths.connections ?? 0) === 0,
    JSON.stringify({
      charts: connections.charts,
      paths: connections.paths,
    }),
  );
  check(
    `${connLabel}: 当前连接为 —、当前进程有值，采样数不是 0`,
    connections.stats.find((stat) => stat.key === "currentConn")?.text === "—" &&
      connections.stats.find((stat) => stat.key === "currentProcess")?.text !==
        "—" &&
      !(connections.samplesText ?? "").startsWith("0 /"),
    JSON.stringify({
      stats: connections.stats,
      samples: connections.samplesText,
    }),
  );
  check(`${connLabel}: no runtime errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 7：焦点：打开不落 1h、Tab 陷阱、Esc 关闭动画与焦点归还          */
/* ------------------------------------------------------------------ */

async function focusInfo(page) {
  return page.evaluate(() => {
    const active = document.activeElement;
    const drawer = document.querySelector('[data-slot="server-trend-drawer"]');
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    return {
      slot: active?.getAttribute("data-slot") ?? null,
      tag: active?.tagName ?? null,
      range: active?.getAttribute("data-range") ?? null,
      insideDrawer: drawer !== null && drawer.contains(active),
      insideSheet: sheet !== null && sheet.contains(active),
      drawerFocused: active === drawer,
      triggerFocused:
        active?.getAttribute("data-slot") === "server-trend-trigger",
      sheetState: sheet?.getAttribute("data-state") ?? null,
    };
  });
}

for (const [width, height, theme] of [
  [1440, 1000, "dark"],
  [390, 844, "light"],
]) {
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    scenario: "normal",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-panel"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(150);

  const opened = await focusInfo(page);
  const openLabel = `focus-open-${width}-${theme}`;
  await shot(page, openLabel);
  report.metrics[openLabel] = opened;
  check(
    `${openLabel}: 打开时焦点在抽屉容器，不是 1h range 按钮`,
    opened.drawerFocused === true &&
      opened.insideDrawer === true &&
      opened.range === null,
    JSON.stringify(opened),
  );

  // 连按 Tab：焦点必须留在抽屉 / Sheet 内，没有逃到背后的页面。
  let trapped = true;
  const trail = [];
  for (let index = 0; index < 12; index += 1) {
    await page.keyboard.press("Tab");
    const info = await focusInfo(page);
    trail.push({ slot: info.slot, tag: info.tag, inside: info.insideSheet });
    if (!info.insideSheet) trapped = false;
  }
  check(
    `focus-trap-${width}-${theme}: Tab 焦点始终在 Sheet 内`,
    trapped,
    JSON.stringify(trail),
  );

  // Esc：组件不能同步卸载；关闭态仍在 DOM 里，动画结束才消失。
  await page.keyboard.press("Escape");
  await page.waitForTimeout(30);
  const closing = await page.evaluate(() => {
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    return {
      alive: sheet !== null,
      state: sheet?.getAttribute("data-state") ?? null,
      animation:
        sheet === null ? null : window.getComputedStyle(sheet).animationName,
    };
  });
  const closeLabel = `focus-closing-${width}-${theme}`;
  await shot(page, closeLabel);
  report.metrics[closeLabel] = closing;
  check(
    `${closeLabel}: 关闭动画保留（Sheet 仍在 DOM 且有退出动画）`,
    closing.alive === true &&
      closing.state === "closed" &&
      closing.animation !== null &&
      closing.animation !== "none",
    JSON.stringify(closing),
  );

  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("data-slot") ===
      "server-trend-trigger",
    { timeout: 3_000 },
  );
  await page.waitForSelector('[data-slot="sheet-content"]', {
    state: "detached",
    timeout: 3_000,
  });
  const returned = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      slot: active?.getAttribute("data-slot") ?? null,
      serverId: active?.getAttribute("data-server-id") ?? null,
      sheetGone: document.querySelector('[data-slot="sheet-content"]') === null,
    };
  });
  const returnLabel = `focus-return-${width}-${theme}`;
  await shot(page, returnLabel);
  report.metrics[returnLabel] = returned;
  check(
    `${returnLabel}: Esc 关闭后焦点回到触发按钮`,
    returned.slot === "server-trend-trigger" && returned.sheetGone === true,
    JSON.stringify(returned),
  );

  // X 与 Esc 走同一条 onCloseAutoFocus；再开一次，用关闭按钮验证。
  await page.locator('[data-slot="server-trend-trigger"]').click();
  await page.waitForSelector('[data-slot="server-trend-open"]');
  await page.click('[data-slot="server-trend-open"]');
  await page.waitForSelector('[data-slot="server-trend-drawer"]');
  await page.waitForSelector('[data-slot="server-trend-panel"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(150);
  await page.click(
    '[data-slot="sheet-content"] [data-slot="sheet-close"]',
  );
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("data-slot") ===
      "server-trend-trigger",
    { timeout: 3_000 },
  );
  const xReturned = await page.evaluate(() => ({
    slot: document.activeElement?.getAttribute("data-slot") ?? null,
    sheetGone: document.querySelector('[data-slot="sheet-content"]') === null,
  }));
  const xLabel = `focus-return-x-${width}-${theme}`;
  await shot(page, xLabel);
  report.metrics[xLabel] = xReturned;
  check(
    `${xLabel}: X 关闭后焦点回到触发按钮`,
    xReturned.slot === "server-trend-trigger" && xReturned.sheetGone === true,
    JSON.stringify(xReturned),
  );

  check(
    `focus-${width}-${theme}: no runtime errors`,
    errors.length === 0,
    errors.join("\n"),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 8：加载骨架按当前 tab 换高度（CPU 含负载小图）                  */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: "loading",
  });
  await openDrawer(page);
  await page.waitForSelector('[data-slot="server-trend-loading"]', {
    timeout: 10_000,
  });
  // 等抽屉入场动画（200ms）结束，截图里才是完整的不透明面板。
  await page.waitForTimeout(300);
  const cpu = await measure(page);
  const cpuLabel = "loading-tab-cpu-1440-dark";
  await shot(page, cpuLabel);
  report.metrics[cpuLabel] = cpu;
  checkNoOverflow(cpuLabel, cpu);
  check(
    `${cpuLabel}: CPU 加载骨架 3 个统计 + 主图 + 负载小图`,
    cpu.loadingTab === "cpu" &&
      cpu.loadingStats === 3 &&
      JSON.stringify(cpu.loadingCharts) === JSON.stringify(["main", "load"]) &&
      cpu.loadingAxes === 1,
    JSON.stringify({
      tab: cpu.loadingTab,
      stats: cpu.loadingStats,
      charts: cpu.loadingCharts,
    }),
  );

  await page.click('[data-slot="tabs-trigger"][data-tab="network"]');
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-slot="server-trend-loading"]')
        ?.getAttribute("data-tab") === "network",
    { timeout: 10_000 },
  );
  const network = await measure(page);
  const networkLabel = "loading-tab-network-1440-dark";
  await shot(page, networkLabel);
  report.metrics[networkLabel] = network;
  checkNoOverflow(networkLabel, network);
  check(
    `${networkLabel}: 网络加载骨架 4 个统计 + 单张主图`,
    network.loadingTab === "network" &&
      network.loadingStats === 4 &&
      JSON.stringify(network.loadingCharts) === JSON.stringify(["main"]) &&
      network.loadingAxes === 1,
    JSON.stringify({
      tab: network.loadingTab,
      stats: network.loadingStats,
      charts: network.loadingCharts,
    }),
  );

  await page.click('[data-slot="tabs-trigger"][data-tab="memory"]');
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-slot="server-trend-loading"]')
        ?.getAttribute("data-tab") === "memory",
    { timeout: 10_000 },
  );
  const memory = await measure(page);
  const memoryLabel = "loading-tab-memory-1440-dark";
  await shot(page, memoryLabel);
  report.metrics[memoryLabel] = memory;
  check(
    `${memoryLabel}: 内存加载骨架 3 个统计 + 单张主图`,
    memory.loadingTab === "memory" &&
      memory.loadingStats === 3 &&
      JSON.stringify(memory.loadingCharts) === JSON.stringify(["main"]) &&
      memory.loadingAxes === 1,
    JSON.stringify({
      tab: memory.loadingTab,
      stats: memory.loadingStats,
      charts: memory.loadingCharts,
    }),
  );
  check(
    "loading-tab: no runtime errors",
    errors.length === 0,
    errors.join("\n"),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */

server.close();

report.summary = {
  screenshots: report.screenshots.length,
  checks: report.checks.length,
  failures: report.failures?.length ?? 0,
};
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

// Playwright 在部分沙箱里 browser.close() 会挂住；报告已落盘，最多等 2 秒。
await Promise.race([
  browser.close().catch(() => {}),
  new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000)),
]);

if (report.failures?.length) {
  console.error(JSON.stringify(report.failures, null, 2));
  console.error(
    `✖ ${report.failures.length} checks failed / ${report.checks.length}`,
  );
  process.exit(1);
} else {
  console.log(
    `✓ ${report.screenshots.length} screenshots, ${report.checks.length} checks passed`,
  );
  console.log(`  screenshots: ${path.relative(ROOT, OUT)}`);
  process.exit(0);
}
