#!/usr/bin/env node
/**
 * 首程引导 / apply 失败常驻 / 今日用量基线 / 订阅更新时间 / 空状态 /
 * 手机点按目标的截图与运行时断言。
 *
 * 前置 / Prerequisite:
 *   cd web && npm run build
 * 用法 / Usage:
 *   node web/scripts/shots-first-run-fixes.mjs
 *
 * 脚本自己起静态服务器并 mock API，不需要主控 / 数据库。
 * 环境变量 / Env: DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "first-run-fixes"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
mkdirSync(OUT, { recursive: true });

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
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const mod = await import(pathToFileURL(candidate).href);
      if (mod.chromium) return mod.chromium;
    } catch {
      /* try next */
    }
  }
  const mod = await import("playwright");
  return mod.chromium;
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
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const RFC_KEY = "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo";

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

const SETTINGS_HTTPS = {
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

const SETTINGS_HTTP = {
  ...SETTINGS_HTTPS,
  agent_base_url: "http://panel.example.com",
};

function serverFixture(overrides) {
  return {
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
    country_code: "CN",
    address: "node.example.com",
    ...overrides,
  };
}

const SERVERS = [
  serverFixture({
    id: "srv-failed",
    name: "香港-失败",
    apply_status: "failed",
    apply_error:
      "[agent.apply_files.failed] write /etc/pierwave/xray/config.json: Permission denied\nline 2: /etc/pierwave/xray/server.key",
    apply_partial: null,
  }),
  serverFixture({
    id: "srv-partial",
    name: "东京-部分",
    apply_status: "partial",
    apply_error: "[agent.apply_files.partial] commit failed",
    apply_partial: {
      stage: "提交 rename / commit",
      effective: ["/etc/pierwave/xray/config.json"],
      effective_count: 1,
      total: 3,
    },
  }),
  serverFixture({
    id: "srv-ok",
    name: "新加坡-正常",
    apply_status: "ok",
    apply_error: null,
    apply_partial: null,
  }),
];

function nodeFixture(overrides) {
  return {
    id: "node",
    server_id: "srv-failed",
    tag: "hk",
    name: "节点",
    protocol: "vless",
    transport: "tcp",
    security: "reality",
    port: 443,
    public_port: null,
    config: {
      settings: { clients: [], decryption: "none" },
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: {
          show: false,
          dest: "www.example.com:443",
          xver: 0,
          serverNames: ["www.example.com"],
          privateKey: RFC_KEY,
          shortIds: [""],
        },
      },
    },
    enabled: 1,
    created_at: NOW - 86_400,
    tags: [],
    region: "HK",
    ...overrides,
  };
}

const NODES = [
  nodeFixture({
    id: "node-bad",
    name: "REALITY 缺私钥",
    tag: "bad",
    config: {
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: { privateKey: "", dest: "www.example.com:443" },
      },
    },
  }),
  nodeFixture({
    id: "node-invalid",
    name: "REALITY 私钥无效",
    tag: "invalid",
    config: {
      streamSettings: {
        network: "tcp",
        security: "reality",
        realitySettings: { privateKey: "AAAA", dest: "www.example.com:443" },
      },
    },
  }),
  nodeFixture({ id: "node-good", name: "正常 REALITY 节点", tag: "good" }),
];

function overviewStats(total) {
  return {
    servers: { total, online: total },
    users: { total: 0, active: 0 },
    packages: { total: 0, instances: 0 },
    traffic: { today_bytes: 0, month_bytes: 0 },
    alerts: {
      expired_instances: 0,
      exhausted_instances: 0,
      offline_servers: 0,
      expiring_certs: 0,
    },
  };
}

function trafficSeries() {
  return Array.from({ length: 7 }, (_, index) => ({
    date: `2026-12-${String(index + 1).padStart(2, "0")}`,
    uplink: GB,
    downlink: 2 * GB,
    weighted: 3 * GB,
  }));
}

function overviewData(total) {
  return {
    kpi: {
      servers_online: total,
      servers_total: total,
      nodes: 0,
      traffic_today: 0,
      traffic_month: 0,
      uptime_24h: 100,
    },
    series: [],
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

function serverHealth(total) {
  return {
    generated_at: NOW,
    hours: 168,
    bucket: 3_600,
    summary: {
      online_ratio_24h: 1,
      uptime_7d: 1,
      abnormal_servers: 0,
      worst_disk_ratio: 0,
      servers_without_samples: total,
    },
    servers: [],
  };
}

function daysWith(todayBytes, historyBytes) {
  return [
    ...Array.from({ length: 6 }, (_, index) => ({
      date: `2026-12-${String(index + 1).padStart(2, "0")}`,
      uplink: historyBytes / 2,
      downlink: historyBytes / 2,
      weighted: historyBytes,
    })),
    {
      date: "2026-12-07",
      uplink: todayBytes / 2,
      downlink: todayBytes / 2,
      weighted: todayBytes,
    },
  ];
}

function meSummary({ todayBytes, contentUpdatedAt, linkUpdatedAt, nodes }) {
  const meNodes = nodes ?? [
    {
      id: "n1",
      name: "Tokyo 02",
      tag: "tokyo",
      protocol: "vmess",
      server_name: "jp-1",
      address: "tokyo.example.com",
      port: 443,
    },
  ];
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: 24.7 * GB,
      quota_bytes: 50 * GB,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: 50 * GB,
      expires_at: NOW + 26 * 86_400,
    },
    usage: {
      used_bytes: 24.7 * GB,
      remaining_bytes: 25.3 * GB,
      days_left: 26,
      status: "active",
    },
    nodes: meNodes,
    nodes_unavailable: 0,
    nodes_total: meNodes.length,
    nodes_offset: 0,
    nodes_limit: 0,
    nodes_has_more: false,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: linkUpdatedAt ?? NOW - 86_400,
      ...(contentUpdatedAt !== undefined
        ? { content_updated_at: contentUpdatedAt }
        : {}),
    },
    forward_limit: 5,
    forward_servers: [],
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: 50 * GB,
        used_bytes: 24.7 * GB,
        status: "active",
        expires_at: NOW + 26 * 86_400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: { today_bytes: todayBytes, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const EMPTY_PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: 0,
    servers_online: 0,
    nodes_total: 0,
    traffic_today: 0,
    traffic_month: 0,
  },
  servers: [],
  series: {
    window_secs: 3_600,
    step_secs: 300,
    t: [],
    rate_rx_bps: [],
    rate_tx_bps: [],
    latency_ms: [],
  },
};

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

async function mockApi(page, scenario) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const servers = scenario.servers ?? [];
    if (p === "/api/v1/auth/me") {
      if (scenario.loggedOut) {
        return json(
          route,
          { error: "未登录", code: "auth.unauthorized" },
          401,
        );
      }
      return json(route, {
        user: {
          id: scenario.role === "user" ? "u-kenji" : "u-admin",
          username: scenario.role === "user" ? "kenji" : "admin",
          role: scenario.role ?? "admin",
          short_code: scenario.role === "user" ? "d3adbeef01" : "admin",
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
      return json(route, {
        items: scenario.settings ?? SETTINGS_HTTPS,
        secret_errors: null,
      });
    }
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/servers") return json(route, { items: servers });
    if (p === "/api/v1/stats/overview") {
      return json(route, overviewStats(servers.length));
    }
    if (p === "/api/v1/stats/traffic") {
      return json(route, { days: trafficSeries() });
    }
    if (p === "/api/v1/stats/nodes") return json(route, { items: [] });
    if (p.startsWith("/api/v1/overview/server-health")) {
      return json(route, serverHealth(servers.length));
    }
    if (p === "/api/v1/overview") {
      return json(route, overviewData(servers.length));
    }
    const nodeMatch = p.match(/^\/api\/v1\/servers\/([^/]+)\/nodes$/);
    if (nodeMatch && request.method() === "GET") {
      const items = scenario.nodes?.[decodeURIComponent(nodeMatch[1])] ?? [];
      return json(route, {
        items,
        total: items.length,
        page: 1,
        per_page: 50,
      });
    }
    if (p === "/api/v1/certificates") return json(route, { items: [] });
    if (p === "/api/v1/me/summary") {
      return json(route, scenario.summary ?? meSummary({ todayBytes: 0 }));
    }
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: scenario.trafficDays ?? trafficSeries() });
    }
    if (p === "/api/v1/me/node-status") return json(route, { items: [] });
    if (p === "/api/v1/me/node-usage") {
      return json(route, { days: 7, items: [] });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: [],
        available_servers: [],
      });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, {
        totals: { bytes: 0, weighted: 0 },
        days: [],
        by_forward: [],
      });
    }
    if (p === "/api/v1/me/login-history" || p === "/api/v1/sessions") {
      return json(route, { items: [] });
    }
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, { items: [] });
    }
    if (
      p === "/api/v1/me/security/subscription-alert" ||
      p === "/api/v1/me/telegram"
    ) {
      return json(route, { error: "not found", code: "not_found" }, 404);
    }
    if (p === "/api/v1/public/status") {
      return json(route, scenario.publicStatus ?? EMPTY_PUBLIC_STATUS);
    }
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    if (p === "/api/v1/public-status/servers") {
      return json(route, { items: [] });
    }
    return json(route, { items: [] });
  });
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
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
}

async function newPage({
  width = 1440,
  height = 1000,
  theme = "dark",
  locale = "zh-CN",
  ...scenario
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    permissions: ["clipboard-read", "clipboard-write"],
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
  await mockApi(page, scenario);
  return { context, page, errors };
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

async function assertNoOverflow(label, page) {
  const metrics = await noOverflow(page);
  report.metrics[`${label}:overflow`] = metrics;
  check(
    `${label}: no horizontal overflow`,
    metrics.documentScrollWidth <= metrics.viewport + 1 &&
      (metrics.mainScrollWidth === null ||
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1),
    JSON.stringify(metrics),
  );
}

/**
 * 390 下可见的输入 / 下拉 / 开关 / 按钮（含图标按钮）逐个量尺寸。
 * 文字链接不是本项要求的控件，不纳入。
 */
async function smallControls(page) {
  return page.evaluate(() => {
    const selector =
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]),' +
      'select, button, [role="button"], [data-slot="switch"],' +
      '[data-slot="select-trigger"]';
    const result = [];
    for (const element of document.querySelectorAll(selector)) {
      if (
        element.disabled === true ||
        element.getAttribute("aria-disabled") === "true"
      ) {
        continue;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "none") continue;
      // 开关等控件用 ::after 扩大命中区，尺寸要按伪元素一起算。
      let width = rect.width;
      let height = rect.height;
      const pseudo = getComputedStyle(element, "::after");
      const expand = (size, start, end) =>
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        start < 0 &&
        end < 0
          ? size - start - end
          : size;
      if (pseudo.content !== "none" && pseudo.position === "absolute") {
        width = expand(
          width,
          Number.parseFloat(pseudo.left),
          Number.parseFloat(pseudo.right),
        );
        height = expand(
          height,
          Number.parseFloat(pseudo.top),
          Number.parseFloat(pseudo.bottom),
        );
      }
      if (width < 43.5 || height < 43.5) {
        result.push({
          tag: element.tagName.toLowerCase(),
          slot: element.getAttribute("data-slot"),
          label:
            element.getAttribute("aria-label") ||
            element.textContent?.trim().slice(0, 40) ||
            "",
          width: Math.round(width * 10) / 10,
          height: Math.round(height * 10) / 10,
        });
      }
    }
    return result;
  });
}

async function assertTapTargets(label, page) {
  const small = await smallControls(page);
  report.metrics[`${label}:smallControls`] = small;
  check(
    `${label}: mobile controls are >= 44px`,
    small.length === 0,
    JSON.stringify(small),
  );
}

/* ------------------------------------------------------------------ */
/* 1. onboarding：前置条件 / 安装命令可用与不可用 / token 文案         */
/* ------------------------------------------------------------------ */

const INSTALL_COMMAND =
  "(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f \"$TMP\"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL \"https://panel.example.com/api/agent/install.sh?token=<token>\" -o \"$TMP\" && sudo bash \"$TMP\")";

for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 1000;
  const { context, page } = await newPage({
    width,
    height,
    servers: [],
    settings: SETTINGS_HTTPS,
  });
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='overview-onboarding']");
  await page.waitForTimeout(150);
  const label = `onboarding-https-${width}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const prereqs = [
      ...document.querySelectorAll("[data-slot='overview-onboarding-prereq']"),
    ].map((item) => item.textContent?.trim() ?? "");
    const install = document.querySelector(
      "[data-slot='overview-onboarding-install-url']",
    );
    const tokenNote = document.querySelector(
      "[data-slot='overview-onboarding-token-note']",
    );
    const unavailable = document.querySelector(
      "[data-slot='overview-onboarding-install-unavailable']",
    );
    return {
      prereqs,
      installUrl: install?.textContent?.trim() ?? null,
      unavailable: unavailable !== null,
      tokenNote: tokenNote?.textContent?.trim() ?? "",
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: three prerequisites`,
    metrics.prereqs.length === 3 &&
      metrics.prereqs.some((text) => /HTTPS/.test(text)) &&
      metrics.prereqs.some((text) => /Xray/.test(text)) &&
      metrics.prereqs.some((text) => /PIERWAVE_AGENT_DIST/.test(text)),
    JSON.stringify(metrics.prereqs),
  );
  check(
    `${label}: HTTPS base shows install command`,
    metrics.installUrl === INSTALL_COMMAND && !metrics.unavailable,
    JSON.stringify(metrics),
  );
  check(
    `${label}: token note says long-lived until reset`,
    /长期有效/.test(metrics.tokenNote) && /重置/.test(metrics.tokenNote),
    metrics.tokenNote,
  );
  await assertNoOverflow(label, page);
  if (width === 390) await assertTapTargets(label, page);
  await context.close();
}

for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 1000;
  const { context, page } = await newPage({
    width,
    height,
    servers: [],
    settings: SETTINGS_HTTP,
  });
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='overview-onboarding']");
  await page.waitForTimeout(150);
  const label = `onboarding-http-${width}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const install = document.querySelector(
      "[data-slot='overview-onboarding-install-url']",
    );
    const unavailable = document.querySelector(
      "[data-slot='overview-onboarding-install-unavailable']",
    );
    return {
      installUrl: install?.textContent?.trim() ?? null,
      unavailableText: unavailable?.textContent?.trim() ?? "",
      hasCopy: document.querySelector(
        "[data-slot='overview-onboarding-install'] button",
      )
        ? true
        : false,
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: no broken install command is rendered`,
    metrics.installUrl === null && metrics.hasCopy === false,
    JSON.stringify(metrics),
  );
  check(
    `${label}: HTTP base shows HTTPS hint`,
    /HTTPS/.test(metrics.unavailableText) &&
      /agent_base_url/.test(metrics.unavailableText),
    metrics.unavailableText,
  );
  await assertNoOverflow(label, page);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 2. 服务器行 / 节点页的 apply 失败与 REALITY 私钥警示                 */
/* ------------------------------------------------------------------ */

for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 1000;
  const { context, page } = await newPage({
    width,
    height,
    servers: SERVERS,
    nodes: { "srv-failed": NODES },
  });
  await page.goto(`${BASE}/servers`, { waitUntil: "networkidle" });
  await page.waitForSelector("#server-row-srv-failed");
  await page.waitForTimeout(150);
  const label = `servers-apply-failed-${width}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const failed = document.querySelector("#server-row-srv-failed");
    const partial = document.querySelector("#server-row-srv-partial");
    const ok = document.querySelector("#server-row-srv-ok");
    const badge = (row) =>
      row?.querySelector("[data-slot='apply-status']")?.textContent?.trim() ?? null;
    return {
      failedBadge: badge(failed),
      partialBadge: badge(partial),
      okBadge: badge(ok),
      failedStatus: failed
        ?.querySelector("[data-slot='apply-status']")
        ?.getAttribute("data-status"),
      failedAria: failed
        ?.querySelector("[data-slot='apply-status']")
        ?.getAttribute("aria-label"),
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: failed and partial rows keep apply badges`,
    metrics.failedStatus === "failed" &&
      /应用失败/.test(metrics.failedBadge ?? "") &&
      /部分应用/.test(metrics.partialBadge ?? "") &&
      metrics.okBadge === null,
    JSON.stringify(metrics),
  );
  check(
    `${label}: failed badge names the failure for assistive tech`,
    /应用失败/.test(metrics.failedAria ?? ""),
    String(metrics.failedAria),
  );
  await assertNoOverflow(label, page);
  if (width === 390) await assertTapTargets(label, page);
  await context.close();
}

for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 1000;
  const { context, page } = await newPage({
    width,
    height,
    servers: SERVERS,
    nodes: { "srv-failed": NODES },
  });
  await page.goto(`${BASE}/servers/srv-failed/nodes`, {
    waitUntil: "networkidle",
  });
  await page.waitForSelector("[data-slot='apply-status-section']");
  await page.waitForTimeout(150);
  const label = `nodes-apply-reality-${width}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const section = document.querySelector("[data-slot='apply-status-section']");
    const issues = [
      ...document.querySelectorAll("[data-slot='node-reality-issue']"),
    ];
    return {
      applyText: section?.textContent?.trim() ?? "",
      issueCount: issues.length,
      issueTexts: issues.map((item) => item.textContent?.trim() ?? ""),
      issueTitles: issues.map((item) => item.getAttribute("title") ?? ""),
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: server apply failure is visible on the nodes page`,
    /应用失败/.test(metrics.applyText) &&
      /Permission denied/.test(metrics.applyText),
    metrics.applyText.slice(0, 200),
  );
  check(
    `${label}: invalid / missing REALITY keys are flagged on nodes`,
    metrics.issueCount >= 2 &&
      metrics.issueTexts.some((text) => /缺少 REALITY 私钥/.test(text)) &&
      metrics.issueTexts.some((text) => /REALITY 私钥无效/.test(text)),
    JSON.stringify(metrics),
  );
  await assertNoOverflow(label, page);
  if (width === 390) await assertTapTargets(label, page);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 3. /me 今日用量基线排除今天                                         */
/* ------------------------------------------------------------------ */

for (const scenario of [
  {
    name: "history",
    today: 7 * GB,
    history: 2 * GB,
    expectedAverage: /2\s*GB/,
    expectedRatio: /3\.5/,
    forbiddenRatio: /2\.6/,
  },
  {
    name: "today-only",
    today: 7 * GB,
    history: 0,
    expectedAverage: /0\s*B/,
    expectedRatio: null,
    forbiddenRatio: /7 倍/,
  },
]) {
  const { context, page } = await newPage({
    width: 1440,
    height: 1000,
    role: "user",
    summary: meSummary({ todayBytes: scenario.today }),
    trafficDays: daysWith(scenario.today, scenario.history),
  });
  await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='me-plan-card']");
  await page.waitForTimeout(150);
  const label = `me-today-usage-${scenario.name}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const stats = [...document.querySelectorAll("[data-slot='me-plan-stat']")];
    return stats.map((stat) => ({
      label:
        stat.querySelector("[data-slot='me-plan-stat-label']")?.textContent?.trim() ??
        "",
      value:
        stat.querySelector("[data-slot='me-plan-stat-value']")?.textContent?.trim() ??
        "",
      foot:
        stat.querySelector("[data-slot='me-plan-stat-foot']")?.textContent?.trim() ??
        "",
    }));
  });
  report.metrics[label] = metrics;
  const todayStat = metrics[1];
  const averageStat = metrics[2];
  check(
    `${label}: daily average excludes today`,
    scenario.expectedAverage.test(averageStat?.value ?? ""),
    JSON.stringify(averageStat),
  );
  if (scenario.expectedRatio) {
    check(
      `${label}: ratio uses the historical baseline`,
      scenario.expectedRatio.test(todayStat?.foot ?? "") &&
        !scenario.forbiddenRatio.test(todayStat?.foot ?? ""),
      JSON.stringify(todayStat),
    );
  } else {
    check(
      `${label}: no 7x ratio when the historical baseline is zero`,
      !/约为日均/.test(todayStat?.foot ?? "") &&
        !scenario.forbiddenRatio.test(todayStat?.foot ?? ""),
      JSON.stringify(todayStat),
    );
  }
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 4. /me/subscription 的真实更新时间                                  */
/* ------------------------------------------------------------------ */

{
  const { context, page } = await newPage({
    width: 1440,
    height: 1000,
    role: "user",
    summary: meSummary({
      todayBytes: 0,
      contentUpdatedAt: NOW - 3600,
      linkUpdatedAt: NOW - 86_400,
    }),
  });
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='me-subscription-updated']");
  const label = "me-subscription-updated";
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const updated = document.querySelector("[data-slot='me-subscription-updated']");
    return {
      text: updated?.textContent?.trim() ?? "",
      source: updated?.getAttribute("data-source") ?? null,
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: visible update label uses subscription content time`,
    metrics.source === "content" &&
      /更新于/.test(metrics.text) &&
      !/链接更新于/.test(metrics.text),
    JSON.stringify(metrics),
  );
  await context.close();
}

{
  // 旧后端没有 content_updated_at、节点也没有 updated_at：退回链接时间并标明是链接，
  // 不能把短码重置时间伪装成配置更新时间。
  const { context, page } = await newPage({
    width: 1440,
    height: 1000,
    role: "user",
    summary: meSummary({ todayBytes: 0, linkUpdatedAt: NOW - 86_400 }),
  });
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='me-subscription-updated']");
  const metrics = await page.evaluate(() => {
    const updated = document.querySelector("[data-slot='me-subscription-updated']");
    return {
      text: updated?.textContent?.trim() ?? "",
      source: updated?.getAttribute("data-source") ?? null,
    };
  });
  report.metrics["me-subscription-updated-fallback"] = metrics;
  check(
    "me-subscription-updated-fallback: labels the fallback as link time",
    metrics.source === "link" && /链接更新于/.test(metrics.text),
    JSON.stringify(metrics),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 5. 空 /status：实时速率文案中性                                     */
/* ------------------------------------------------------------------ */

for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 1000;
  const { context, page } = await newPage({
    width,
    height,
    loggedOut: true,
    publicStatus: EMPTY_PUBLIC_STATUS,
  });
  await page.goto(`${BASE}/status`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='hero-rate-label']");
  await page.waitForTimeout(150);
  const label = `status-empty-${width}`;
  await shot(page, label);
  const metrics = await page.evaluate(() => {
    const labelNode = document.querySelector("[data-slot='hero-rate-label']");
    const dot = document.querySelector("[data-slot='hero-rate-realtime']");
    return {
      title: labelNode?.getAttribute("title") ?? "",
      status: dot?.getAttribute("data-realtime-status") ?? null,
      body: document.body.innerText,
    };
  });
  report.metrics[label] = metrics;
  check(
    `${label}: empty status does not say the live rates are paused`,
    metrics.title === "实时速率未连接" &&
      !metrics.body.includes("实时速率已暂停"),
    JSON.stringify({ title: metrics.title, status: metrics.status }),
  );
  if (width === 390) await assertTapTargets(label, page);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 6. 移动端点按目标                                                   */
/* ------------------------------------------------------------------ */

{
  const { context, page } = await newPage({
    width: 390,
    height: 844,
    role: "user",
    summary: meSummary({ todayBytes: 0 }),
    trafficDays: daysWith(0, GB),
  });
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-slot='me-subscription-card']");
  await page.waitForTimeout(150);
  await shot(page, "me-subscription-390");
  await assertTapTargets("me-subscription-390", page);
  await assertNoOverflow("me-subscription-390", page);
  await context.close();
}

{
  const { context, page } = await newPage({
    width: 390,
    height: 844,
    loggedOut: true,
  });
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.waitForSelector("form");
  const label = "login-390";
  await shot(page, label);
  const small = await smallControls(page);
  report.metrics[`${label}:smallControls`] = small;
  check(
    `${label}: mobile controls are >= 44px`,
    small.length === 0,
    JSON.stringify(small),
  );
  const hint = await page.evaluate(
    () => document.body.innerText,
  );
  check(
    `${label}: login hint explains no recovery path`,
    /无找回|无法找回/.test(hint) && /PIERWAVE_ADMIN_PASSWORD/.test(hint),
    hint.slice(0, 300),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);
report.ok = failures.length === 0;
writeFileSync(
  path.join(OUT, "report.json"),
  JSON.stringify(report, null, 2),
);
const lines = [
  "# 首程引导 / apply 失败 / 今日用量 / 空状态 / 点按目标 截图报告",
  "",
  `- 生成时间：${report.generatedAt}`,
  `- 检查：${report.checks.length} 项，失败 ${failures.length} 项`,
  `- 截图：${report.screenshots.length} 张（同目录）`,
  "",
  "## 检查结果",
  "",
  ...report.checks.map(
    (item) => `- ${item.ok ? "✅" : "❌"} ${item.name}${item.ok ? "" : ` — ${item.detail}`}`,
  ),
  "",
];
writeFileSync(path.join(OUT, "README.md"), lines.join("\n"));
console.log(`checks: ${report.checks.length} (${failures.length} failed)`);
console.log(`screenshots: ${report.screenshots.length}`);
for (const failure of failures) {
  console.log(`FAIL ${failure.name}: ${failure.detail}`);
}
await browser.close();
await new Promise((resolve) => server.close(resolve));
process.exitCode = failures.length > 0 ? 1 : 0;
