// 会员端「套餐限速 / 节点状态 / 按节点用量」验收（静态构建 + API mock）。
//
// 覆盖：
// - 套餐限速三态：限速 2 Mbps / 不限速（null）/ 不限速（0）；
// - 订阅页每枚节点磁贴的状态行：在线 / 离线 / 无数据（延迟与可用率都是 —），
//   可见值固定带 24h 限定；卡头汇总「在线 4 / 6 · 在线节点 24h 平均 48 ms」
//   只统计在线且有采样的节点（离线节点的 118 ms 不计入）；
// - 概览「近 7 天节点用量」Top 5：名称 + 用量 + 占比条 + 「已删除」；
// - 1440 / 390 × 亮 / 暗，所有场景无横向溢出、无 console 错误；
// - 390 下套餐卡到期行不被限速脚注挤压（脚注在统计区之后、自己换行）。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-node-insights.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-node-insights"),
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
    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = path.resolve(DIST, relative);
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
const LIMIT = 50 * GB;
const USED = 24.7 * GB;

const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

// 6 个节点：在线 4、离线 2；其中 n-4（在线）与 n-5（离线）没有 24h 采样。
const NODES = [
  { id: "n-1", name: "香港 01", tag: "hk-01", protocol: "vless", server_name: "香港", address: "hk1.example.com", port: 443 },
  { id: "n-2", name: "东京 01", tag: "jp-01", protocol: "trojan", server_name: "东京", address: "jp1.example.com", port: 8443 },
  { id: "n-3", name: "新加坡 01", tag: "sg-01", protocol: "vless", server_name: "新加坡", address: "sg.example.com", port: 443 },
  { id: "n-4", name: "洛杉矶 01", tag: "us-01", protocol: "vmess", server_name: "洛杉矶", address: "la.example.com", port: 443 },
  { id: "n-5", name: "法兰克福 01", tag: "de-01", protocol: "trojan", server_name: "法兰克福", address: "de.example.com", port: 443 },
  { id: "n-6", name: "香港 02", tag: "hk-02", protocol: "vless", server_name: "香港", address: "hk2.example.com", port: 443 },
];

const NODE_STATUS = {
  items: [
    { node_id: "n-1", node_name: "香港 01", server_name: "香港", online: true, latency_ms: 42, uptime_24h: 99.6, last_seen_at: NOW - 20, has_data: true },
    { node_id: "n-2", node_name: "东京 01", server_name: "东京", online: false, latency_ms: 118, uptime_24h: 92.4, last_seen_at: NOW - 7200, has_data: true },
    { node_id: "n-3", node_name: "新加坡 01", server_name: "新加坡", online: true, latency_ms: 55, uptime_24h: 99.9, last_seen_at: NOW - 30, has_data: true },
    { node_id: "n-4", node_name: "洛杉矶 01", server_name: "洛杉矶", online: true, latency_ms: null, uptime_24h: null, last_seen_at: NOW - 60, has_data: false },
    { node_id: "n-5", node_name: "法兰克福 01", server_name: "法兰克福", online: false, latency_ms: null, uptime_24h: null, last_seen_at: null, has_data: false },
    { node_id: "n-6", node_name: "香港 02", server_name: "香港", online: true, latency_ms: 48, uptime_24h: 100, last_seen_at: NOW - 10, has_data: true },
  ],
};

// 6 行，界面只取 Top 5：第 6 行（法兰克福，0.9 GB）不得出现。
const NODE_USAGE = {
  days: 7,
  items: [
    { node_id: "n-1", node_name: "香港 01", server_name: "香港", bytes: 18.4 * GB, share: 0.4, node_deleted: false },
    { node_id: null, node_name: "已删除", server_name: "东京", bytes: 12.1 * GB, share: 0.26, node_deleted: true },
    { node_id: "n-3", node_name: "新加坡 01", server_name: "新加坡", bytes: 8.6 * GB, share: 0.19, node_deleted: false },
    { node_id: "n-4", node_name: "洛杉矶 01", server_name: "洛杉矶", bytes: 4.2 * GB, share: 0.09, node_deleted: false },
    { node_id: "n-6", node_name: "香港 02", server_name: "香港", bytes: 2.0 * GB, share: 0.04, node_deleted: false },
    { node_id: "n-5", node_name: "法兰克福 01", server_name: "法兰克福", bytes: 0.9 * GB, share: 0.02, node_deleted: false },
  ],
};

const FORWARD_SERVERS = [
  { id: "s-hk", name: "香港出口" },
  { id: "s-jp", name: "东京节点" },
];

const CHAIN_TEMPLATES = [
  {
    id: "t-1",
    name: "香港 → 日本",
    engine: "realm",
    security: "tls",
    transport: "tls",
    protocol: "tcp",
    enabled: true,
    created_at: NOW - 86400,
    groups: [{ seq: 0, strategy: "weighted", servers: ["s-hk", "s-jp"] }],
  },
];

function meSummary({ speed = null } = {}) {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: USED,
      quota_bytes: LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: LIMIT,
      expires_at: NOW + 26 * 86400,
      speed_limit_kbps: speed,
    },
    usage: {
      used_bytes: USED,
      remaining_bytes: LIMIT - USED,
      days_left: 26,
      status: "active",
    },
    nodes: NODES,
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: FORWARD_SERVERS,
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: LIMIT,
        used_bytes: USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
        speed_limit_kbps: speed,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, { speed = null } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: "kenji",
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.5", panel_name: "PierWave" });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary({ speed }));
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/me/node-usage") return json(route, NODE_USAGE);
    if (p === "/api/v1/me/node-status") return json(route, NODE_STATUS);
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/me/login-history") return json(route, { items: [] });
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, { last_fetched_at: NOW - 3600, items: [] });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { limit: 5, used: 0 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, {
        items: CHAIN_TEMPLATES,
        quota: { limit: 5, used: 0 },
      });
    }
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.5",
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
    // 其余用户端接口在截图里用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器                                                              */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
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
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({ width, height, theme, speed = null, locale = "zh-CN" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", locale);
    },
    { theme, locale },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, { speed });
  return { context, page, errors };
}

async function prepare(page) {
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  await page.waitForTimeout(350);
}

async function shot(page, file, fullPage = false) {
  await page.screenshot({ path: path.join(OUT, file), fullPage });
  report.screenshots.push(file);
}

/**
 * 390 的内容在 `#main-content` 自己的滚动容器里，`fullPage` 拍不到下半段；
 * 截图前把视口撑到内容高度，拍完恢复。长卡片的 locator 截图同理。
 */
async function withTallViewport(page, run) {
  const original = page.viewportSize();
  const fullHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (!main) return window.innerHeight;
    return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
  });
  const grew = fullHeight > original.height;
  if (grew) {
    await page.setViewportSize({ width: original.width, height: fullHeight });
    await page.waitForTimeout(180);
  }
  try {
    await run();
  } finally {
    if (grew) {
      await page.setViewportSize(original);
      await page.waitForTimeout(80);
    }
  }
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  // 390 的固定底部导航会盖住长卡片的下半部分（locator 截图不裁剪 fixed 层），
  // 特写期间临时隐藏，拍完恢复。
  const navHidden = await locator.evaluate(() => {
    const nav = document.querySelector('[data-slot="me-bottom-nav"]');
    if (!nav) return false;
    nav.style.visibility = "hidden";
    return true;
  });
  await locator.screenshot({ path: path.join(OUT, file) });
  if (navHidden) {
    await locator.evaluate(() => {
      const nav = document.querySelector('[data-slot="me-bottom-nav"]');
      if (nav) nav.style.visibility = "";
    });
  }
  report.screenshots.push(file);
}

function textOf(element) {
  return element?.textContent?.replace(/\s+/g, " ").trim() ?? null;
}

async function measurePlan(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-slot="me-plan-card"]');
    const expiry = document.querySelector('[data-slot="me-plan-expiry"]');
    const stats = document.querySelector('[data-slot="me-plan-stats"]');
    const speed = document.querySelector('[data-slot="me-plan-speed"]');
    const remaining = document.querySelector('[data-slot="me-plan-remaining"]');
    const feet = [
      ...document.querySelectorAll('[data-slot="me-plan-stat-foot"]'),
    ];
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      card: card
        ? { ...box(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }
        : null,
      expiry: box(expiry),
      stats: box(stats),
      feet: feet.map((foot) => ({
        ...box(foot),
        text: foot.textContent?.replace(/\s+/g, " ").trim() ?? null,
      })),
      speed: box(speed),
      speedText: speed?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      speedLimited: speed?.getAttribute("data-limited") ?? null,
      speedTitle: speed?.getAttribute("title") ?? null,
      remaining: box(remaining),
      remainingText:
        remaining?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      firstFootText: feet[0]?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      expiryText: expiry?.textContent?.replace(/\s+/g, " ").trim() ?? null,
    };
  });
}

async function measureNodes(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-slot="me-nodes-card"]');
    const summary = document.querySelector('[data-slot="me-nodes-status-summary"]');
    const tiles = [...document.querySelectorAll('[data-slot="me-node-tile"]')];
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
    };
    const text = (element) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? null;
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      card: card
        ? { ...box(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }
        : null,
      summary: summary?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      summaryOnline: summary?.getAttribute("data-online") ?? null,
      summaryTotal: summary?.getAttribute("data-total") ?? null,
      dots: [...document.querySelectorAll('[data-slot="me-node-status"] [data-slot="status-dot"]')].map(
        (dot) => ({
          tone: dot.getAttribute("data-status-tone"),
          label: dot.getAttribute("aria-label"),
        }),
      ),
      tiles: tiles.map((tile) => ({
        name: tile.querySelector("span[title]")?.textContent?.trim() ?? "",
        // 只读可见值：sr-only 里的「延迟 42 ms」是给读屏的，不参与视觉断言。
        status: text(tile.querySelector('[data-slot="me-node-status-text"]')),
        latency: text(tile.querySelector('[data-slot="me-node-latency"]')),
        uptime: text(tile.querySelector('[data-slot="me-node-uptime"]')),
        tone: tile
          .querySelector('[data-slot="me-node-status"]')
          ?.getAttribute("data-tone") ?? null,
        hasData: tile
          .querySelector('[data-slot="me-node-status"]')
          ?.getAttribute("data-has-data") ?? null,
        ...box(tile),
      })),
    };
  });
}

async function measureUsage(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-slot="me-node-usage-card"]');
    const rows = [...document.querySelectorAll('[data-slot="me-node-usage-row"]')];
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
    };
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      card: card
        ? { ...box(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }
        : null,
      title:
        card?.querySelector('[data-slot="card-title"]')?.textContent
          ?.replace(/\s+/g, " ")
          .trim() ?? null,
      top:
        card?.querySelector('[data-slot="me-node-usage-top"]')?.textContent?.trim() ??
        null,
      rows: rows.map((row) => {
        const bar = row.querySelector('[data-slot="me-node-usage-bar"]');
        const fill = bar?.firstElementChild;
        return {
          name: row.querySelector("[title]")?.textContent?.trim() ?? null,
          text: row.textContent?.replace(/\s+/g, " ").trim() ?? null,
          deleted: row.getAttribute("data-deleted"),
          percent: bar?.getAttribute("aria-valuenow") ?? null,
          ariaLabel: bar?.getAttribute("aria-label") ?? null,
          width: fill?.style.width ?? null,
          rowRight: row.getBoundingClientRect().right,
          barRight: bar?.getBoundingClientRect().right ?? null,
        };
      }),
    };
  });
}

const EXPECTED_NODE_STATUS = [
  ["香港 01", "在线", "24h 平均 42 ms", "24h 99.6%", "online", "true"],
  ["东京 01", "离线", "24h 平均 118 ms", "24h 92.4%", "offline", "true"],
  ["新加坡 01", "在线", "24h 平均 55 ms", "24h 99.9%", "online", "true"],
  // 无数据：状态仍来自 servers（在线），延迟 / 可用率都是 —。
  ["洛杉矶 01", "在线", "—", "—", "online", "false"],
  ["法兰克福 01", "离线", "—", "—", "offline", "false"],
  ["香港 02", "在线", "24h 平均 48 ms", "24h 100%", "online", "true"],
];

const EXPECTED_USAGE = [
  ["香港 01", "40", "40%"],
  ["已删除", "26", "26%"],
  ["新加坡 01", "19", "19%"],
  ["洛杉矶 01", "9", "9%"],
  ["香港 02", "4", "4%"],
];

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runSpeed({ width, height, theme, speed, label }) {
  const tag = `${label}-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme, speed });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await prepare(page);
    const plan = await measurePlan(page);
    report.metrics[`plan/${tag}`] = plan;

    const expected = speed === null || speed === 0 ? "不限速" : "限速 2 Mbps";
    check(`${tag}: 限速文案 = ${expected}`, plan.speedText === expected, String(plan.speedText));
    check(
      `${tag}: data-limited 正确`,
      plan.speedLimited === (speed === null || speed === 0 ? "false" : "true"),
      String(plan.speedLimited),
    );
    check(
      `${tag}: 套餐卡无横向溢出`,
      plan.card !== null && plan.card.scrollWidth <= plan.card.clientWidth + 1,
      JSON.stringify(plan.card),
    );
    check(
      `${tag}: 页面无横向溢出`,
      plan.documentScrollWidth <= plan.viewport + 1,
      JSON.stringify({ documentScrollWidth: plan.documentScrollWidth, viewport: plan.viewport }),
    );
    // 三处脚注（剩余 / 日均倍数 / 7 天累计）共用同一条行轨道：top 差 ≤1px。
    const footTops = (plan.feet ?? []).map((foot) => foot.top);
    check(
      `${tag}: 三处脚注同一行（top 差 ≤1px）`,
      footTops.length === 3 &&
        Math.max(...footTops) - Math.min(...footTops) <= 1,
      JSON.stringify(footTops),
    );
    // 限速已并进第一格脚注：不再是统计区之后的独立块。
    check(
      `${tag}: 没有独立限速块（speed 在 stats 内）`,
      plan.stats !== null &&
        plan.speed !== null &&
        plan.speed.top >= plan.stats.top - 1 &&
        plan.speed.bottom <= plan.stats.bottom + 1,
      JSON.stringify({ stats: plan.stats, speed: plan.speed }),
    );
    check(
      `${tag}: 限速落在第一格脚注里`,
      plan.feet?.[0] !== undefined &&
        plan.speed !== null &&
        plan.speed.top >= plan.feet[0].top - 1 &&
        plan.speed.bottom <= plan.feet[0].bottom + 1,
      JSON.stringify({ foot: plan.feet?.[0] ?? null, speed: plan.speed }),
    );
    // 1440 一行放得下：剩余 % 与限速首行 top 一致；390 允许限速在格内换到
    // 第二行，但仍必须留在同一格 foot 内。
    const sameLine =
      plan.remaining !== null &&
      plan.speed !== null &&
      Math.abs(plan.remaining.top - plan.speed.top) <= 1;
    check(
      `${tag}: 剩余 % 与限速同一行${width < 640 ? "（窄屏可格内换行）" : ""}`,
      width < 640 ? sameLine || plan.speed.top >= (plan.feet?.[0]?.top ?? 0) : sameLine,
      JSON.stringify({
        remaining: plan.remaining,
        speed: plan.speed,
        foot: plan.feet?.[0] ?? null,
      }),
    );
    // 1440 保留间隔点；390 列窄，点隐藏、靠 8px gap 分隔（需求允许）。
    const compactFoot = plan.firstFootText?.replace(/[·\s]/g, "");
    const spacedFoot = plan.firstFootText?.replaceAll("·", " · ");
    check(
      `${tag}: 脚注文案 = 剩余 + 限速`,
      width >= 640
        ? spacedFoot === `剩余 51% · ${expected}`
        : compactFoot === `剩余51%${expected.replace(/\s+/g, "")}`,
      String(plan.firstFootText),
    );
    // 卡片比旧版（1440 = 243.4px / 390 = 358.4px）更矮：限速块不再单独占行。
    const heightCeiling = width >= 640 ? 244 : 359;
    check(
      `${tag}: 卡高不增加（≤ ${heightCeiling}px）`,
      plan.card !== null && plan.card.height <= heightCeiling,
      String(plan.card?.height ?? null),
    );
    check(
      `${tag}: 到期行仍在卡内`,
      plan.card !== null &&
        plan.expiry !== null &&
        plan.expiry.right <= plan.card.right + 1,
      JSON.stringify({ card: plan.card, expiry: plan.expiry }),
    );

    await shotLocator(page.locator('[data-slot="me-plan-card"]'), `plan-${tag}.png`);
    return { context, page, errors };
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
    await context.close();
    return null;
  }
}

async function runOverview({ width, height, theme }) {
  const tag = `overview-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme, speed: 2048 });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="me-node-usage-card"]', { timeout: 10_000 });
    await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
    await page.waitForTimeout(400);
    const usage = await measureUsage(page);
    report.metrics[`usage/${tag}`] = usage;

    check(
      `${tag}: 节点用量卡标题`,
      usage.title === "近 7 天节点用量" && usage.top === "Top 5",
      JSON.stringify({ title: usage.title, top: usage.top }),
    );
    check(
      `${tag}: Top 5（第 6 行不出现）`,
      usage.rows.length === 5 &&
        !usage.rows.some((row) => row.name === "法兰克福 01"),
      JSON.stringify(usage.rows.map((row) => row.name)),
    );
    const names = usage.rows.map((row) => row.name);
    check(
      `${tag}: 名称顺序与用量降序一致`,
      names.join("|") === EXPECTED_USAGE.map(([name]) => name).join("|"),
      JSON.stringify(names),
    );
    check(
      `${tag}: 已删除行有标记`,
      usage.rows[1]?.deleted === "true" &&
        (usage.rows[1]?.text ?? "").includes("已删除"),
      JSON.stringify(usage.rows[1]),
    );
    check(
      `${tag}: 占比条宽度 = share`,
      usage.rows.every(
        (row, index) =>
          row.percent === EXPECTED_USAGE[index][1] &&
          row.width === `${EXPECTED_USAGE[index][1]}%` &&
          (row.text ?? "").includes(EXPECTED_USAGE[index][2]),
      ),
      JSON.stringify(usage.rows.map((row) => [row.percent, row.width, row.text])),
    );
    check(
      `${tag}: 占比条不超出卡片`,
      usage.card !== null &&
        usage.card.scrollWidth <= usage.card.clientWidth + 1 &&
        usage.rows.every((row) => row.rowRight <= usage.card.right + 1),
      JSON.stringify({ card: usage.card, rows: usage.rows.map((row) => row.rowRight) }),
    );
    check(
      `${tag}: 页面无横向溢出`,
      usage.documentScrollWidth <= usage.viewport + 1,
      JSON.stringify({ documentScrollWidth: usage.documentScrollWidth, viewport: usage.viewport }),
    );
    // 「小卡」：1440 下应该是短横条，不是又一张长卡。
    if (width >= 1024) {
      check(
        `${tag}: 用量卡高度保持紧凑（${Math.round(usage.card?.height ?? 0)}px）`,
        usage.card !== null && usage.card.height <= 200,
        JSON.stringify(usage.card),
      );
    }

    await withTallViewport(page, async () => {
      await shot(page, `${tag}.png`, true);
      await shotLocator(
        page.locator('[data-slot="me-node-usage-card"]'),
        `node-usage-${width}-${theme}.png`,
      );
    });
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

async function runSubscription({ width, height, theme }) {
  const tag = `nodes-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme, speed: 2048 });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="me-nodes-grid"]', { timeout: 10_000 });
    await page.waitForSelector('[data-slot="me-node-status"]', { timeout: 10_000 });
    await page.waitForTimeout(350);
    const nodes = await measureNodes(page);
    report.metrics[`nodes/${tag}`] = nodes;

    check(
      `${tag}: 汇总 = 在线 4 / 6 · 在线节点 24h 平均 48 ms`,
      nodes.summary === "在线 4 / 6 · 在线节点 24h 平均 48 ms" &&
        nodes.summaryOnline === "4" &&
        nodes.summaryTotal === "6",
      JSON.stringify({ summary: nodes.summary, online: nodes.summaryOnline, total: nodes.summaryTotal }),
    );
    // 离线节点 n-2 的 118 ms 与无采样的 n-4 / n-5 都不能参与：
    // 在线且有采样的只有 42 / 55 / 48 → 48 ms（不是 66 / 53）。
    check(
      `${tag}: 平均值只含在线且有采样的节点`,
      !nodes.summary.includes("66") && !nodes.summary.includes("53"),
      String(nodes.summary),
    );
    check(
      `${tag}: 每枚磁贴都有状态行（6/6）`,
      nodes.tiles.length === 6 && nodes.tiles.every((tile) => tile.status !== null),
      JSON.stringify(nodes.tiles.map((tile) => tile.status)),
    );
    const mismatches = [];
    for (const [name, status, latency, uptime, tone, hasData] of EXPECTED_NODE_STATUS) {
      const tile = nodes.tiles.find((item) => item.name === name);
      if (
        !tile ||
        tile.status !== status ||
        tile.latency !== latency ||
        tile.uptime !== uptime ||
        tile.tone !== tone ||
        tile.hasData !== hasData
      ) {
        mismatches.push({
          name,
          expected: { status, latency, uptime, tone, hasData },
          actual: tile ?? null,
        });
      }
    }
    check(
      `${tag}: 在线 / 离线 / 无数据三种状态行正确`,
      mismatches.length === 0,
      JSON.stringify(mismatches),
    );
    check(
      `${tag}: 状态点颜色沿用 success / destructive 且不只靠颜色`,
      nodes.dots.length === 6 &&
        nodes.dots.filter((dot) => dot.tone === "online").length === 4 &&
        nodes.dots.filter((dot) => dot.tone === "offline").length === 2 &&
        nodes.dots.every((dot) => dot.label === "在线" || dot.label === "离线"),
      JSON.stringify(nodes.dots),
    );
    check(
      `${tag}: 节点卡不横向溢出`,
      nodes.card !== null &&
        nodes.card.scrollWidth <= nodes.card.clientWidth + 1 &&
        nodes.tiles.every((tile) => tile.right <= nodes.card.right + 1),
      JSON.stringify({ card: nodes.card, tiles: nodes.tiles.map((tile) => tile.right) }),
    );
    check(
      `${tag}: 页面无横向溢出`,
      nodes.documentScrollWidth <= nodes.viewport + 1,
      JSON.stringify({ documentScrollWidth: nodes.documentScrollWidth, viewport: nodes.viewport }),
    );

    await withTallViewport(page, async () => {
      await shot(page, `subscription-${width}-${theme}.png`, true);
      await shotLocator(
        page.locator('[data-slot="me-nodes-card"]'),
        `nodes-status-${width}-${theme}.png`,
      );
    });
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

/**
 * 英文 390 冒烟：只验证文案换了语言后仍然不横向溢出（i18n 键的运行时证据）。
 */
async function runEnglishSmoke() {
  for (const route of ["/me", "/me/subscription"]) {
    const tag = `en-${route === "/me" ? "overview" : "nodes"}-390-dark`;
    const { context, page, errors } = await newPage({
      width: 390,
      height: 844,
      theme: "dark",
      speed: 2048,
      locale: "en",
    });
    try {
      await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
      await page.waitForSelector(
        route === "/me"
          ? '[data-slot="me-plan-card"]'
          : '[data-slot="me-nodes-status-summary"]',
        { timeout: 10_000 },
      );
      await page.waitForTimeout(400);
      const view = await page.evaluate(() => ({
        width: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        speed:
          document
            .querySelector('[data-slot="me-plan-speed"]')
            ?.textContent?.replace(/\s+/g, " ")
            .trim() ?? null,
        summary:
          document
            .querySelector('[data-slot="me-nodes-status-summary"]')
            ?.textContent?.replace(/\s+/g, " ")
            .trim() ?? null,
        usageTitle:
          document
            .querySelector('[data-slot="me-node-usage-card"] [data-slot="card-title"]')
            ?.textContent?.replace(/\s+/g, " ")
            .trim() ?? null,
      }));
      report.metrics[tag] = view;
      check(
        `${tag}: 英文界面无横向溢出`,
        view.scrollWidth <= view.width + 1,
        JSON.stringify(view),
      );
      if (route === "/me") {
        check(`${tag}: 英文限速文案`, view.speed === "Speed limit 2 Mbps", String(view.speed));
        check(
          `${tag}: 英文用量卡标题`,
          view.usageTitle === "Node usage · last 7 days",
          String(view.usageTitle),
        );
      } else {
        check(
          `${tag}: 英文状态汇总`,
          view.summary === "Online 4 / 6 · online nodes 24h avg 48 ms",
          String(view.summary),
        );
      }
      check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
      await withTallViewport(page, async () => {
        await shot(page, `${tag}.png`, true);
      });
    } catch (error) {
      check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
    } finally {
      await context.close();
    }
  }

  // 英文不限速：脚注读作「51% left · Unlimited」，与中文同一行结构。
  const tag = "en-overview-390-dark-unlimited";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
    speed: null,
    locale: "en",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
    await page.waitForTimeout(400);
    const view = await page.evaluate(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      footText:
        document
          .querySelector('[data-slot="me-plan-stat-foot"]')
          ?.textContent?.replace(/\s+/g, " ")
          .trim() ?? null,
      speedText:
        document
          .querySelector('[data-slot="me-plan-speed"]')
          ?.textContent?.replace(/\s+/g, " ")
          .trim() ?? null,
    }));
    report.metrics[tag] = view;
    check(
      `${tag}: 英文界面无横向溢出`,
      view.scrollWidth <= view.width + 1,
      JSON.stringify(view),
    );
    check(
      `${tag}: 英文脚注 = 51% left · Unlimited`,
      view.footText?.replaceAll("·", " · ") === "51% left · Unlimited",
      String(view.footText),
    );
    check(
      `${tag}: 英文不限速语义`,
      view.speedText === "Unlimited",
      String(view.speedText),
    );
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    await withTallViewport(page, async () => {
      await shot(page, `${tag}.png`, true);
    });
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

try {
  for (const theme of ["dark", "light"]) {
    for (const [width, height] of [
      [1440, 1000],
      [390, 844],
    ]) {
      // 三种限速状态各截一张套餐卡特写。
      for (const [speed, label] of [
        [2048, "limited"],
        [null, "unlimited-null"],
        [0, "unlimited-zero"],
      ]) {
        const run = await runSpeed({ width, height, theme, speed, label });
        if (run) {
          check(
            `plan-${label}-${width}-${theme}: 无 console / page 错误`,
            run.errors.length === 0,
            run.errors.join(" | ") || "none",
          );
          await run.context.close();
        }
      }
      await runOverview({ width, height, theme });
      await runSubscription({ width, height, theme });
    }
  }
  await runEnglishSmoke();
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 会员端限速 / 节点状态 / 按节点用量

**中文**：\`/me\` 与 \`/me/subscription\` 的验收截图（1440 / 390 × 暗 / 亮）。

- \`plan-limited-*\`：主套餐限速 2048 kbps，第一格脚注
  「剩余 51% · 限速 2 Mbps」；
- \`plan-unlimited-null-*\` / \`plan-unlimited-zero-*\`：\`speed_limit_kbps\` 为
  null / 0，第一格脚注「剩余 51% · 不限速」；
- \`nodes-status-*\`：6 枚磁贴分别覆盖在线 / 离线 / 无数据（延迟与 24h 可用率
  显示 \`—\`），可见延迟 / 可用率带 \`24h\` 限定；卡头汇总
  「在线 4 / 6 · 在线节点 24h 平均 48 ms」；
- \`node-usage-*\`：近 7 天 Top 5，名称 + 用量 + 占比条，已删除节点标「已删除」；
- \`overview-*\` / \`subscription-*\`：整页（含 390 单列）；
- \`en-overview-390-dark.png\` / \`en-overview-390-dark-unlimited.png\` /
  \`en-nodes-390-dark.png\`：英文 390 冒烟，\`Unlimited\` 与
  \`Speed limit 2 Mbps\` 两种状态都验。

断言（\`report.json\`）：限速三态文案与 \`data-limited\`；三处脚注
（剩余 % / 日均倍数 / 7 天累计）共用同一条行轨道、top 差 ≤1px；限速在其
第一格脚注内（\`me-plan-stat-foot\`），不再是统计区后的独立块；到期行仍
在卡内且 390 不被挤压；卡高不超过旧版（1440 ≤244px、390 ≤359px）；节点
状态 6 枚磁贴的文案、\`data-tone\`、\`data-has-data\` 与状态点 aria-label；
Top 5 数量、顺序、已删除标记与占比条宽度；所有场景无横向溢出、无 console
错误。共 ${report.checks.length} 项检查，结果见 \`report.json\`。

**English**: Acceptance screenshots for the member speed-limit, per-node
status and per-node usage surfaces at 1440 / 390 in dark and light themes.
The first stat footnote now reads "51% left · Speed limit 2 Mbps" (or
"51% left · Unlimited"); all three footnotes share one subgrid row track.
Checks cover the three speed-limit states, the aligned footnotes, the status
row on every tile (online / offline / no data with \`—\`, values carrying a
24h qualifier), the header summary (48 ms, online sampled nodes only),
the Top 5 usage strip with its share bars and "Deleted" marker, card height
not increasing, and the absence of horizontal overflow or console errors.
The three \`en-*-390-dark*.png\` shots repeat the 390 smoke in English.
${report.checks.length} checks in total; see \`report.json\` for results.
`,
);

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) {
    console.error(`- ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`\nAll ${report.checks.length} checks passed.`);
  console.log(`screenshots: ${path.relative(ROOT, OUT)}`);
}
