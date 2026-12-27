#!/usr/bin/env node
/**
 * 首次接入引导 / 服务器国旗 / 订单角标的截图与运行时断言。
 *
 * 前置 / Prerequisite:
 *   cd web && npm run build
 * 用法 / Usage:
 *   node web/scripts/shots-onboarding-flags-orders.mjs
 *
 * 脚本自己起静态服务器并 mock API，不需要主控 / 数据库。
 * 覆盖 / Coverage:
 * - 空概览：1440 / 390 × 亮 / 暗，三步引导（编号 1/2/3、安装模板、复制、
 *   去服务器页），不再出现全 `—` KPI；
 * - 有服务器概览：既有 4 张 KPI 与底部视图保持原样，引导不出现；
 * - 服务器列表：有 country_code 显示国旗（CN），未填写不显示；
 * - 侧栏「订单」角标：0 隐藏、3 显示且 aria-label 带数量；390 抽屉同样显示；
 * - 所有 390 页面无横向溢出。
 *
 * 截图落在 `web/screenshots/onboarding-flags-orders/`，断言报告在 `report.json`。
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
  process.env.OUT_DIR ??
    path.join(WEB, "screenshots", "onboarding-flags-orders"),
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

const NOW = Math.floor(Date.parse("2026-12-06T12:00:00Z") / 1000);
const GB = 1024 ** 3;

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

/** 两台服务器：一台填了 CN，一台没填；390 卡片与 1440 表格共用。 */
function serverFixtures() {
  const base = {
    xray_mode: "external",
    status: "online",
    last_seen_at: NOW - 10,
    config_version: 12,
    created_at: NOW - 30 * 86_400,
    agent_version: "0.19.6",
    allow_agent_upgrade: false,
    agent_target_version: null,
    xray_running: true,
    nginx_running: true,
    load1: 0.42,
    mem_used: 2_400_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000,
    latency_ms: 28,
    net_rx_bps: 320_000,
    net_tx_bps: 96_000,
    health_at: NOW - 12,
    arch: "x86_64",
    os_name: "Debian GNU/Linux",
    os_version: "12",
    virt: "kvm",
    port_start: 30_000,
    port_end: 31_000,
    port_allow: [],
    internal_address: null,
    nic_name: null,
    group_name: "亚太",
    commands: undefined,
  };
  return [
    {
      ...base,
      id: "srv-cn",
      name: "香港-01",
      address: "hk1.example.com",
      country_code: "CN",
    },
    {
      ...base,
      id: "srv-none",
      name: "未填国家节点",
      address: "node2.example.com",
      country_code: null,
      status: "offline",
      xray_running: null,
      health_at: NOW - 3_600,
      net_rx_bps: null,
      net_tx_bps: null,
      load1: null,
      mem_used: null,
      mem_total: null,
      disk_used: null,
      disk_total: null,
      uptime_secs: null,
      latency_ms: null,
      agent_version: null,
    },
  ];
}

function overviewStats(total) {
  return {
    servers: { total, online: total },
    users: { total: 12, active: 10 },
    packages: { total: 4, instances: 7 },
    traffic: { today_bytes: 41 * GB, month_bytes: 620 * GB },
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
  return {
    days: Array.from({ length: 7 }, (_, index) => ({
      date: dayString(index),
      uplink: 2 * GB + index * 100_000_000,
      downlink: 8 * GB + index * 200_000_000,
      weighted: 10 * GB + index * 300_000_000,
    })),
  };
}

function overviewData(total) {
  const series = Array.from({ length: 7 }, (_, index) => ({
    day: dayString(index),
    uplink: 2 * GB + index * 100_000_000,
    downlink: 8 * GB + index * 200_000_000,
  }));
  return {
    kpi: {
      servers_online: total,
      servers_total: total,
      nodes: 6,
      traffic_today: 41 * GB,
      traffic_month: 620 * GB,
      uptime_24h: 99.98,
    },
    series,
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
    scope: { server_ids: [], servers_matched: total, filtered: false, global: true },
    warnings: { unknown_ids: [] },
  };
}

function serverHealth() {
  const start = NOW - 24 * 3_600;
  const servers = serverFixtures().map((item, index) => ({
    id: item.id,
    name: item.name,
    status: item.status,
    online_ratio: item.status === "online" ? 0.999 : 0.92,
    current: {
      load1: item.load1 ?? 0.6,
      mem_used: item.mem_used ?? 3_000_000_000,
      mem_total: item.mem_total ?? 8_000_000_000,
      disk_used: item.disk_used ?? 42_000_000_000,
      disk_total: item.disk_total ?? 120_000_000_000,
      latency_ms: item.latency_ms ?? 32,
    },
    buckets: Array.from({ length: 24 }, (_, hour) => ({
      ts: start + hour * 3_600,
      online_ratio: item.status === "online" ? 1 : 0.9,
      load1: 0.35 + index * 0.18 + hour * 0.004,
      mem_ratio: 0.32 + index * 0.08,
      disk_ratio: 0.35,
      samples: 60,
    })),
  }));
  return {
    generated_at: NOW,
    hours: 168,
    bucket: 3_600,
    summary: {
      online_ratio_24h: 0.999,
      uptime_7d: 0.998,
      abnormal_servers: 1,
      worst_disk_ratio: 0.35,
      servers_without_samples: 0,
    },
    servers,
  };
}

function pendingOrders(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `ord-${index + 1}`,
    user_id: `u-${index + 1}`,
    username: `user${index + 1}`,
    package_id: "pkg-lite",
    package_name: "轻量 50G",
    amount_cents: 2_900,
    currency: "CNY",
    status: "pending",
    created_at: NOW - index * 3_600,
  }));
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
  const servers = options.withServers ? serverFixtures() : [];
  const total = servers.length;
  const pending = pendingOrders(options.pending);

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    requests.push({ method: request.method(), path: p, url: url.toString() });

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: { id: "u-admin", username: "admin", role: "admin", short_code: "admin" },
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
    if (p === "/api/v1/servers") return json(route, { items: servers });
    if (p === "/api/v1/stats/overview") {
      return json(route, overviewStats(total));
    }
    if (p === "/api/v1/stats/traffic") return json(route, trafficStats());
    if (p.startsWith("/api/v1/overview/server-health")) {
      return json(route, serverHealth());
    }
    if (p === "/api/v1/overview") return json(route, overviewData(total));
    if (p === "/api/v1/orders") {
      return json(route, {
        items: url.searchParams.get("status") === "pending" ? pending : pending,
      });
    }
    if (p === "/api/v1/users") return json(route, { items: [] });
    if (p === "/api/v1/nodes") {
      return json(route, { items: [], total: 0, page: 1, per_page: 100 });
    }
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    return json(route, { items: [] });
  });

  return requests;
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

async function newPage({ width = 1440, height = 1000, theme = "dark", ...opts }) {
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
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const requests = await mockApi(page, opts);
  return { context, page, errors, requests };
}

async function shot(page, label) {
  const file = path.join(OUT, `${label}.png`);
  await page.screenshot({ path: file, fullPage: false });
  report.screenshots.push({ label, file: path.relative(ROOT, file) });
  return file;
}

async function noOverflow(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
    };
  });
}

function assertNoOverflow(label, metrics) {
  check(
    `${label}: no horizontal overflow`,
    metrics.documentScrollWidth <= metrics.viewport + 1 &&
      metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
    JSON.stringify(metrics),
  );
}

async function measureOnboarding(page) {
  return page.evaluate(() => {
    const steps = [...document.querySelectorAll("[data-slot='overview-onboarding-step']")];
    const numbers = steps.map(
      (step) =>
        step.querySelector("[data-slot='overview-onboarding-step-number']")
          ?.textContent?.trim() ?? "",
    );
    const install = document.querySelector(
      "[data-slot='overview-onboarding-install-url']",
    );
    const copy = document
      .querySelector("[data-slot='overview-onboarding-install']")
      ?.querySelector("button");
    const kpis = document.querySelector("[data-overview-kpis]");
    const link = document.querySelector(
      "[data-slot='overview-onboarding-add-link']",
    );
    const serversLink = document.querySelector(
      "[data-slot='overview-onboarding-servers-link']",
    );
    const onboarding = document.querySelector("[data-slot='overview-onboarding']");
    return {
      steps: steps.length,
      numbers,
      installUrl: install?.textContent?.trim() ?? null,
      copyAria: copy?.getAttribute("aria-label") ?? null,
      hasKpis: kpis !== null,
      addHref: link?.getAttribute("href") ?? null,
      serversHref: serversLink?.getAttribute("href") ?? null,
      onboardingHeight: onboarding?.getBoundingClientRect().height ?? null,
      mainText: document.getElementById("main-content")?.innerText ?? "",
    };
  });
}

async function measureServers(page) {
  return page.evaluate(() => {
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    const cn = document.querySelector("#server-row-srv-cn");
    const none = document.querySelector("#server-row-srv-none");
    const cnFlag = cn?.querySelector("[data-slot='server-flag']");
    const noneFlag = none?.querySelector("[data-slot='server-flag']");
    const cnName = cn?.querySelector("[data-slot='server-name']");
    const cnOrder = document.querySelector("aside a[href='/orders']");
    const asideBadge = document.querySelector(
      "aside [data-slot='nav-pending-badge']",
    );
    return {
      cnFlagText: cnFlag?.textContent?.trim() ?? null,
      cnFlagCountry: cnFlag?.getAttribute("data-country") ?? null,
      cnFlagAria: cnFlag?.getAttribute("aria-label") ?? null,
      noneFlag: noneFlag !== null,
      flagBeforeName:
        cnFlag !== null &&
        cnName !== null &&
        box(cnFlag).right <= box(cnName).left + 1,
      cnNameWidth: box(cnName)?.width ?? null,
      badgeText: asideBadge?.textContent?.trim() ?? null,
      badgeCount: asideBadge?.getAttribute("data-count") ?? null,
      ordersAria: cnOrder?.getAttribute("aria-label") ?? null,
      badgeFontSize: asideBadge
        ? getComputedStyle(asideBadge).fontSize
        : null,
      badgeColor: asideBadge ? getComputedStyle(asideBadge).color : null,
    };
  });
}

async function openDrawer(page) {
  await page.locator('header button[aria-label="打开导航"]').click();
  await page.waitForSelector("[data-slot='sheet-content']");
  await page.waitForTimeout(200);
}

/* ------------------------------------------------------------------ */
/* 场景                                                               */
/* ------------------------------------------------------------------ */

const INSTALL_COMMAND =
  "(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f \"$TMP\"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL \"https://panel.example.com/api/agent/install.sh?token=<token>\" -o \"$TMP\" && sudo bash \"$TMP\")";

// 1. 空概览：1440 / 390 × 亮 / 暗。
for (const [width, height] of [
  [1440, 1000],
  [390, 844],
]) {
  for (const theme of ["dark", "light"]) {
    const { context, page, errors } = await newPage({
      width,
      height,
      theme,
      withServers: false,
      pending: 0,
    });
    const label = `overview-empty-${width}-${theme}`;
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.waitForSelector("[data-slot='overview-onboarding']");
    await page.waitForTimeout(150);

    await shot(page, label);
    const metrics = await measureOnboarding(page);
    report.metrics[label] = metrics;
    check(`${label}: exactly 3 steps`, metrics.steps === 3, String(metrics.steps));
    check(
      `${label}: steps numbered 1/2/3`,
      metrics.numbers.join(",") === "1,2,3",
      metrics.numbers.join(","),
    );
    check(
      `${label}: install template uses publicBase`,
      metrics.installUrl === INSTALL_COMMAND,
      String(metrics.installUrl),
    );
    check(
      `${label}: copy button names the install command`,
      (metrics.copyAria ?? "").includes("安装命令"),
      String(metrics.copyAria),
    );
    check(`${label}: onboarding replaces KPI grid`, metrics.hasKpis === false);
    check(
      `${label}: step 1 links to /servers`,
      metrics.addHref === "/servers",
      String(metrics.addHref),
    );
    check(
      `${label}: step 3 links to /servers`,
      metrics.serversHref === "/servers",
      String(metrics.serversHref),
    );
    check(
      `${label}: onboarding is not an empty page`,
      (metrics.onboardingHeight ?? 0) > 220,
      String(metrics.onboardingHeight),
    );
    assertNoOverflow(label, await noOverflow(page));

    // 点击复制，剪贴板里必须是同一条完整安装命令。
    const copyButton = page
      .locator("[data-slot='overview-onboarding-install']")
      .getByRole("button");
    await copyButton.click();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    check(`${label}: copy writes the install command`, clipboard === INSTALL_COMMAND, clipboard);

    // 引导里的「添加服务器」确实跳到 /servers（最后做，避免离开截图页）。
    if (width === 1440 && theme === "dark") {
      await page.locator("[data-slot='overview-onboarding-add-link']").click();
      await page.waitForURL("**/servers");
      check(
        "onboarding step 1 navigates to /servers",
        new URL(page.url()).pathname === "/servers",
        page.url(),
      );
    }

    check(`${label}: no console errors`, errors.length === 0, errors.join("\n"));
    await context.close();
  }
}

// 2. 有服务器：原概览保持不变（KPI + 视图）。
for (const [width, height] of [
  [1440, 1000],
  [390, 844],
]) {
  const theme = "dark";
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    withServers: true,
    pending: 0,
  });
  const label = `overview-servers-${width}-${theme}`;
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-overview-kpis]");
  await page.waitForTimeout(250);
  await shot(page, label);

  const metrics = await page.evaluate(() => ({
    kpis: document.querySelectorAll("[data-kpi-card]").length,
    onboarding: document.querySelector("[data-slot='overview-onboarding']") !== null,
    insight: document.querySelector("[data-overview-insight]") !== null,
    documentScrollWidth: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
    mainScrollWidth: document.getElementById("main-content")?.scrollWidth ?? null,
    mainClientWidth: document.getElementById("main-content")?.clientWidth ?? null,
  }));
  report.metrics[label] = metrics;
  check(`${label}: 4 KPI cards remain`, metrics.kpis === 4, String(metrics.kpis));
  check(`${label}: onboarding hidden with servers`, metrics.onboarding === false);
  check(`${label}: overview views remain`, metrics.insight === true);
  assertNoOverflow(label, {
    viewport: metrics.viewport,
    documentScrollWidth: metrics.documentScrollWidth,
    mainScrollWidth: metrics.mainScrollWidth,
    mainClientWidth: metrics.mainClientWidth,
  });
  check(`${label}: no console errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

// 3. 服务器列表：CN 有旗、未填写无旗；0 / 3 角标。
// 390 只看 pending=3 的列表（0 的隐藏证据在 1440 与下方抽屉）。
for (const { width, height, pending } of [
  { width: 1440, height: 1000, pending: 3 },
  { width: 1440, height: 1000, pending: 0 },
  { width: 390, height: 844, pending: 3 },
]) {
  {
    const theme = "dark";
    const { context, page, errors } = await newPage({
      width,
      height,
      theme,
      withServers: true,
      pending,
    });
    const label = `servers-flags-badge${pending}-${width}-${theme}`;
    await page.goto(`${BASE}/servers`, { waitUntil: "networkidle" });
    await page.waitForSelector("#server-row-srv-cn");
    await page.waitForTimeout(200);
    await shot(page, label);

    const metrics = await measureServers(page);
    report.metrics[label] = metrics;
    check(
      `${label}: CN row shows 🇨🇳`,
      metrics.cnFlagText === "🇨🇳" && metrics.cnFlagCountry === "CN",
      JSON.stringify(metrics),
    );
    check(
      `${label}: flag aria-label includes country`,
      (metrics.cnFlagAria ?? "").includes("中国") &&
        (metrics.cnFlagAria ?? "").includes("CN"),
      String(metrics.cnFlagAria),
    );
    check(
      `${label}: no country_code → no flag`,
      metrics.noneFlag === false,
      String(metrics.noneFlag),
    );
    check(
      `${label}: flag sits before the name`,
      metrics.flagBeforeName === true,
      JSON.stringify(metrics),
    );
    check(
      `${label}: name keeps usable width`,
      (metrics.cnNameWidth ?? 0) >= 40,
      String(metrics.cnNameWidth),
    );
    if (pending === 3) {
      check(`${label}: badge shows 3`, metrics.badgeText === "3", String(metrics.badgeText));
      check(`${label}: badge 11px`, metrics.badgeFontSize === "11px", String(metrics.badgeFontSize));
      check(
        `${label}: orders aria-label includes count`,
        (metrics.ordersAria ?? "").includes("3"),
        String(metrics.ordersAria),
      );
    } else {
      check(`${label}: badge hidden at 0`, metrics.badgeText === null, String(metrics.badgeText));
    }
    assertNoOverflow(label, await noOverflow(page));
    check(`${label}: no console errors`, errors.length === 0, errors.join("\n"));
    await context.close();
  }
}

// 4. 390 抽屉：3 显示角标，0 隐藏。
for (const pending of [3, 0]) {
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
    withServers: true,
    pending,
  });
  const label = `orders-badge-390-drawer-${pending}-dark`;
  await page.goto(`${BASE}/servers`, { waitUntil: "networkidle" });
  await page.waitForSelector("#server-row-srv-cn");
  await openDrawer(page);
  await shot(page, label);

  const metrics = await page.evaluate(() => {
    const sheet = document.querySelector("[data-slot='sheet-content']");
    const badge = sheet?.querySelector("[data-slot='nav-pending-badge']");
    const orders = sheet?.querySelector("a[href='/orders']");
    return {
      badgeText: badge?.textContent?.trim() ?? null,
      badgeCount: badge?.getAttribute("data-count") ?? null,
      ordersAria: orders?.getAttribute("aria-label") ?? null,
      documentScrollWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    };
  });
  report.metrics[label] = metrics;
  if (pending === 3) {
    check(
      `${label}: drawer badge shows 3`,
      metrics.badgeText === "3",
      String(metrics.badgeText),
    );
    check(
      `${label}: drawer orders aria-label includes count`,
      (metrics.ordersAria ?? "").includes("3"),
      String(metrics.ordersAria),
    );
  } else {
    check(
      `${label}: drawer badge hidden at 0`,
      metrics.badgeText === null,
      String(metrics.badgeText),
    );
  }
  check(
    `${label}: drawer does not overflow`,
    metrics.documentScrollWidth <= metrics.viewport + 1,
    JSON.stringify(metrics),
  );
  check(`${label}: no console errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

await browser.close();
server.close();

report.ok = !report.failures || report.failures.length === 0;
writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));

console.log(
  `${report.ok ? "PASS" : "FAIL"} ${report.checks.length} checks, ${report.screenshots.length} screenshots → ${path.relative(process.cwd(), OUT)}`,
);
for (const failure of report.failures ?? []) {
  console.error(`- ${failure.name}: ${failure.detail}`);
}
process.exit(report.ok ? 0 : 1);
