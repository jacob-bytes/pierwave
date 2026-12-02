// 用户端概览「近 7 天用量 + 资源概览」双栏验收（静态构建 + API mock）。
//
// 覆盖：
// - ≥lg 时两张卡同一行：左卡宽度约占一半（±5%）、两张卡底边差 ≤1px；
// - 390 单列堆叠：资源卡在流量卡下方、左对齐；
// - 资源概览三块数据全部对得上接口（节点数 / 协议分布 / 可转发服务器 /
//   转发链模板 / 模板配额），且不出现用户端拿不到的在线 / 离线状态；
// - 空态：无节点 → — +「暂无可用节点」；未授权 →「未授权」；无模板 →「未绑定」；
// - 旧后端缺失 summary.forward_servers 时回落到 /me/forwards；
// - 所有场景无横向溢出、无 console 错误。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-resources.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-resources"),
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
const PLAN_LIMIT = 50 * GB;
const PLAN_USED = 24.7 * GB;
const TODAY_BYTES = 3.4 * GB;

const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];
const EMPTY_7D = TRAFFIC_7D.map((day) => ({
  date: day.date,
  weighted: 0,
  downlink: 0,
  uplink: 0,
}));

// 协议分布：vless 3 / trojan 2 / vmess 1 —— 用来核对 chips 与接口一致。
const NODES = [
  { id: "n-1", name: "香港 01", tag: "hk-01", protocol: "vless", server_name: "香港", address: "hk1.example.com", port: 443 },
  { id: "n-2", name: "香港 02", tag: "hk-02", protocol: "vless", server_name: "香港", address: "hk2.example.com", port: 443 },
  { id: "n-3", name: "东京 01", tag: "jp-01", protocol: "vless", server_name: "东京", address: "jp1.example.com", port: 8443 },
  { id: "n-4", name: "东京 02", tag: "jp-02", protocol: "trojan", server_name: "东京", address: "jp2.example.com", port: 443 },
  { id: "n-5", name: "新加坡 01", tag: "sg-01", protocol: "trojan", server_name: "新加坡", address: "sg.example.com", port: 443 },
  { id: "n-6", name: "洛杉矶 01", tag: "us-01", protocol: "vmess", server_name: "洛杉矶", address: "la.example.com", port: 443 },
];

const FORWARD_SERVERS = [
  { id: "s-hk", name: "香港出口" },
  { id: "s-sg", name: "新加坡中转" },
  { id: "s-jp", name: "东京节点" },
  { id: "s-us", name: "洛杉矶备用" },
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
  {
    id: "t-2",
    name: "新加坡 → 洛杉矶",
    engine: "realm",
    security: "tls",
    transport: "tls",
    protocol: "both",
    enabled: true,
    created_at: NOW - 7200,
    groups: [{ seq: 0, strategy: "failover", servers: ["s-sg", "s-us"] }],
  },
  {
    id: "t-3",
    name: "东京 → 香港",
    engine: "native",
    security: "none",
    transport: "none",
    protocol: "tcp",
    enabled: true,
    created_at: NOW - 3600,
    groups: [{ seq: 0, strategy: "weighted", servers: ["s-jp", "s-hk"] }],
  },
];

const CHAIN_QUOTA = { limit: 5, used: 2 };

function meSummary({ empty = false, fallbackForwards = false } = {}) {
  const used = empty ? 0 : PLAN_USED;
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: used,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: PLAN_LIMIT,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: used,
      remaining_bytes: PLAN_LIMIT - used,
      days_left: 26,
      status: "active",
    },
    nodes: empty ? [] : NODES,
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    // 旧后端才缺字段；正常契约里空数组也代表「一个都不允许」。
    forward_servers: fallbackForwards ? null : empty ? [] : FORWARD_SERVERS,
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: PLAN_LIMIT,
        used_bytes: used,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: {
      today_bytes: empty ? 0 : TODAY_BYTES,
      month_bytes: empty ? 0 : 31.2 * GB,
    },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const SESSIONS = { items: [] };

const FALLBACK_SERVERS = [
  { id: "s-fb-1", name: "回落的香港入口" },
  { id: "s-fb-2", name: "回落的东京入口" },
];

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, { empty = false, fallbackForwards = false } = {}) {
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
      return json(route, { status: "ok", version: "0.19.3", panel_name: "PierWave" });
    }
    if (p === "/api/v1/me/summary") {
      return json(route, meSummary({ empty, fallbackForwards }));
    }
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: empty ? EMPTY_7D : TRAFFIC_7D });
    }
    if (p === "/api/v1/sessions") return json(route, SESSIONS);
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.3",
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
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { limit: 5, used: 0 },
        servers: fallbackForwards ? undefined : empty ? [] : FORWARD_SERVERS,
        available_servers: fallbackForwards
          ? FALLBACK_SERVERS
          : empty
            ? []
            : FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, {
        items: empty ? [] : CHAIN_TEMPLATES,
        quota: empty ? { limit: 0, used: 0 } : CHAIN_QUOTA,
      });
    }
    // 其余用户端接口在截图里用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与度量                                                        */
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

async function newPage({ width = 1440, height = 1000, theme = "dark", empty = false, fallbackForwards = false } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme }) => {
      localStorage.setItem("pierwave.theme", theme);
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
  await mockApi(page, { empty, fallbackForwards });
  return { context, page, errors };
}

async function settle(page) {
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  await page.waitForSelector('[data-slot="me-traffic-chart"]', { timeout: 10_000 });
  await page.waitForSelector('[data-slot="me-resources-card"]', { timeout: 10_000 });
  await page.waitForTimeout(450);
}

async function measure(page) {
  return page.evaluate(() => {
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    const text = (element) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? null;

    const main = document.getElementById("main-content");
    const pair = document.querySelector('[data-slot="me-overview-pair"]');
    const traffic = document.querySelector('[data-slot="me-traffic-card"]');
    const resources = document.querySelector('[data-slot="me-resources-card"]');
    const login = document.querySelector('[data-slot="me-login-card"]');
    const blocks = [...document.querySelectorAll('[data-slot="me-resource-block"]')];

    const visibleText = (root) => {
      if (!root) return "";
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let value = "";
      let node = walker.nextNode();
      while (node) {
        const parent = node.parentElement;
        if (
          parent &&
          !parent.closest(".sr-only") &&
          parent.getClientRects().length > 0 &&
          getComputedStyle(parent).visibility !== "hidden"
        ) {
          value += node.textContent ?? "";
        }
        node = walker.nextNode();
      }
      return value.replace(/\s+/g, " ").trim();
    };

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      pair: box(pair),
      traffic: box(traffic),
      resources: box(resources),
      login: box(login),
      pairColumns: pair ? getComputedStyle(pair).gridTemplateColumns : null,
      blocks: blocks.map((element) => ({
        resource: element.getAttribute("data-resource"),
        ...box(element),
      })),
      text: {
        card: visibleText(resources),
        nodesCount: text(
          document.querySelector('[data-slot="me-resource-nodes-count"]'),
        ),
        nodesEmpty: text(
          document.querySelector('[data-slot="me-resource-nodes-empty"]'),
        ),
        protocols: [
          ...document.querySelectorAll('[data-slot="me-resource-protocol"]'),
        ].map((element) => ({
          protocol: element.getAttribute("data-protocol"),
          count: element.getAttribute("data-count"),
          text: text(element),
        })),
        forwardCount: text(
          document.querySelector('[data-slot="me-resource-forward-count"]'),
        ),
        forwardAuthorized: text(
          document.querySelector('[data-slot="me-resource-forwards-authorized"]'),
        ),
        forwardNames: text(
          document.querySelector('[data-slot="me-resource-forward-names"]'),
        ),
        templateCount: text(
          document.querySelector('[data-slot="me-resource-template-count"]'),
        ),
        templateNames: text(
          document.querySelector('[data-slot="me-resource-template-names"]'),
        ),
        templateQuota: text(
          document.querySelector('[data-slot="me-resource-template-quota"]'),
        ),
      },
    };
  });
}

async function shotPage(page, file, fullPage = false) {
  await page.screenshot({ path: path.join(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

function approx(actual, expected, tolerance = 1) {
  return typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runViewport({ width, height, theme, empty = false }) {
  const label = `${width}/${theme}${empty ? "/empty" : ""}`;
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    empty,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    const { traffic, resources, pair, text } = metrics;

    check(`${label}: 两张卡都存在`, Boolean(traffic && resources), JSON.stringify({ traffic, resources }));
    check(
      `${label}: 没有横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );

    if (width >= 1024) {
      // 同一行、底边对齐、左卡约占一半。
      check(
        `${label}: 两张卡同一行且底边差 ≤1px`,
        traffic && resources &&
          approx(traffic.top, resources.top) &&
          approx(traffic.bottom, resources.bottom),
        JSON.stringify({
          trafficTop: traffic?.top,
          trafficBottom: traffic?.bottom,
          resourcesTop: resources?.top,
          resourcesBottom: resources?.bottom,
        }),
      );
      const ratio = pair && traffic ? traffic.width / pair.width : null;
      check(
        `${label}: 左卡宽度约占一半（±5%，实测 ${(ratio * 100)?.toFixed(1)}%）`,
        ratio !== null && ratio >= 0.45 && ratio <= 0.55,
        JSON.stringify({ trafficWidth: traffic?.width, pairWidth: pair?.width, ratio }),
      );
      check(
        `${label}: 资源卡在流量卡右侧（无重叠）`,
        traffic && resources && resources.left >= traffic.right - 0.5,
        JSON.stringify({ trafficRight: traffic?.right, resourcesLeft: resources?.left }),
      );
    } else {
      // 390 单列：资源卡换行到流量卡下方，左边缘对齐。
      check(
        `${label}: 单列堆叠，资源卡在流量卡下方`,
        traffic && resources &&
          resources.top >= traffic.bottom - 1 &&
          approx(resources.left, traffic.left),
        JSON.stringify({
          trafficBottom: traffic?.bottom,
          resourcesTop: resources?.top,
          trafficLeft: traffic?.left,
          resourcesLeft: resources?.left,
        }),
      );
      check(
        `${label}: 资源卡与流量卡等宽（同列）`,
        traffic && resources && approx(traffic.width, resources.width),
        JSON.stringify({ trafficWidth: traffic?.width, resourcesWidth: resources?.width }),
      );
    }

    check(
      `${label}: 登录设备整宽在两张卡下方`,
      metrics.login &&
        pair &&
        approx(metrics.login.left, pair.left) &&
        approx(metrics.login.width, pair.width) &&
        metrics.login.top >= Math.max(traffic?.bottom ?? 0, resources?.bottom ?? 0) - 1,
      JSON.stringify({ login: metrics.login, pair }),
    );

    check(
      `${label}: 三块资源齐全（节点 / 服务器 / 模板）`,
      metrics.blocks.length === 3 &&
        metrics.blocks.map((block) => block.resource).join(",") ===
          "nodes,forwards,templates",
      JSON.stringify(metrics.blocks),
    );

    if (!empty) {
      check(
        `${label}: 节点数与接口一致（6 台）`,
        text.nodesCount === "6 台",
        String(text.nodesCount),
      );
      check(
        `${label}: 协议分布按 nodes[].protocol 聚合（VLESS 3 / TROJAN 2 / VMESS 1）`,
        JSON.stringify(text.protocols) ===
          JSON.stringify([
            { protocol: "vless", count: "3", text: "VLESS3" },
            { protocol: "trojan", count: "2", text: "TROJAN2" },
            { protocol: "vmess", count: "1", text: "VMESS1" },
          ]),
        JSON.stringify(text.protocols),
      );
      check(
        `${label}: 可转发服务器数 4、已授权、最多 3 个名字 + +1`,
        text.forwardCount === "4 台" &&
          text.forwardAuthorized === "已授权" &&
          (text.forwardNames ?? "").includes("香港出口") &&
          (text.forwardNames ?? "").includes("新加坡中转") &&
          (text.forwardNames ?? "").includes("东京节点") &&
          (text.forwardNames ?? "").includes("+1") &&
          !(text.forwardNames ?? "").includes("洛杉矶备用"),
        JSON.stringify({
          count: text.forwardCount,
          authorized: text.forwardAuthorized,
          names: text.forwardNames,
        }),
      );
      check(
        `${label}: 转发链模板 3 个、3 个名字、额度 5`,
        text.templateCount === "3 个" &&
          (text.templateNames ?? "").includes("香港 → 日本") &&
          (text.templateNames ?? "").includes("新加坡 → 洛杉矶") &&
          (text.templateNames ?? "").includes("东京 → 香港") &&
          text.templateQuota === "额度 5",
        JSON.stringify({
          count: text.templateCount,
          names: text.templateNames,
          quota: text.templateQuota,
        }),
      );
      check(
        `${label}: 不出现用户端拿不到的在线 / 离线状态`,
        !/在线|离线/.test(text.card ?? "") && (text.card ?? "").includes("已授权"),
        text.card,
      );
      check(
        `${label}: 卡头是「资源概览」且三块标题齐全`,
        (text.card ?? "").includes("资源概览") &&
          (text.card ?? "").includes("可用节点") &&
          (text.card ?? "").includes("可转发服务器") &&
          (text.card ?? "").includes("转发链模板"),
        text.card,
      );
    } else {
      check(
        `${label}: 无节点显示 — 与「暂无可用节点」`,
        text.nodesCount === "—" && text.nodesEmpty === "暂无可用节点",
        JSON.stringify({ count: text.nodesCount, empty: text.nodesEmpty }),
      );
      check(
        `${label}: 未授权转发服务器显示「未授权」`,
        text.forwardCount === "未授权" && text.forwardAuthorized === null,
        JSON.stringify({ count: text.forwardCount, authorized: text.forwardAuthorized }),
      );
      check(
        `${label}: 未绑定模板显示「未绑定」且没有配额行`,
        text.templateCount === "未绑定" && text.templateQuota === null,
        JSON.stringify({ count: text.templateCount, quota: text.templateQuota }),
      );
    }

    const prefix = empty ? "empty-" : "";
    await shotPage(page, `${prefix}overview-${width}-${theme}.png`, true);
    // pair 特写对 390 也拍：一张图里能直接看到单列堆叠的顺序。
    await shotLocator(
      page.locator('[data-slot="me-overview-pair"]'),
      `${prefix}pair-${width}-${theme}.png`,
    );
    await shotLocator(
      page.locator('[data-slot="me-resources-card"]'),
      `${prefix}resources-card-${width}-${theme}.png`,
    );

    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

/** 旧后端没有 summary.forward_servers：资源卡要回落到 /me/forwards。 */
async function runForwardsFallback() {
  const label = "1440/dark/fallback";
  const { context, page, errors } = await newPage({
    width: 1440,
    theme: "dark",
    fallbackForwards: true,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    check(
      `${label}: summary 缺 forward_servers 时回落到 /me/forwards（2 台）`,
      metrics.text.forwardCount === "2 台" &&
        (metrics.text.forwardNames ?? "").includes("回落的香港入口") &&
        (metrics.text.forwardNames ?? "").includes("回落的东京入口"),
      JSON.stringify({
        count: metrics.text.forwardCount,
        names: metrics.text.forwardNames,
      }),
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    await shotPage(page, "fallback-1440-dark.png", true);
  } finally {
    await context.close();
  }
}

try {
  for (const theme of ["dark", "light"]) {
    await runViewport({ width: 1440, height: 1000, theme });
    await runViewport({ width: 390, height: 844, theme });
    await runViewport({ width: 1440, height: 1000, theme, empty: true });
    await runViewport({ width: 390, height: 844, theme, empty: true });
  }
  await runForwardsFallback();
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
  `# 概览：资源概览卡（方案 2）

**中文**：\`/me\` 概览页「近 7 天用量 + 资源概览」两栏布局与数据验收截图。

- \`overview-{1440,390}-{dark,light}.png\`：整页（1440 两栏 / 390 单列）；
- \`pair-1440-{dark,light}.png\`：两栏行特写（左卡约占一半、底边对齐）；
- \`resources-card-{1440,390}-{dark,light}.png\`：资源概览卡（节点 / 可转发服务器 / 转发链模板）；
- \`empty-overview-{1440,390}-{dark,light}.png\` / \`empty-pair-1440-{dark,light}.png\` /
  \`empty-resources-card-{1440,390}-{dark,light}.png\`：三块空态；
- \`fallback-1440-dark.png\`：旧后端缺 \`summary.forward_servers\` 时回落到
  \`/me/forwards\` 的 \`available_servers\`。

断言（\`report.json\`）：1440 下两张卡同一行、底边差 ≤1px，左卡宽度占
两栏行 45%–55%；390 单列，资源卡在流量卡下方且同宽；登录设备保持整宽在
两卡下方；节点数 / 协议 chips（VLESS 3、TROJAN 2、VMESS 1）/ 可转发服务器
（4 台、已授权、3 个名字 + +1）/ 转发链模板（3 个、3 个名字、额度 5）都与
mock 接口一致；卡片不出现「在线 / 离线」；空态分别为「— + 暂无可用节点」、
「未授权」、「未绑定」；所有场景无横向溢出、无 console 错误。

**English**: Acceptance screenshots for the overview "Last 7 days usage +
Resource overview" two-column layout.

- \`overview-{1440,390}-{dark,light}.png\`: full page (two columns at 1440,
  stacked at 390);
- \`pair-1440-{dark,light}.png\`: close-up of the two-column row;
- \`resources-card-{1440,390}-{dark,light}.png\`: the resource card (nodes /
  forward servers / chain templates);
- \`empty-*\`: all three empty states;
- \`fallback-1440-dark.png\`: old backends without \`summary.forward_servers\`
  fall back to \`/me/forwards\`.

Checks in \`report.json\`: at 1440 both cards share a row with bottoms within
1px and the left card covers 45%–55% of the row; at 390 the resource card
stacks below the traffic card at the same width; login devices stay full-width
below the pair; node count, protocol chips, forward servers and chain templates
match the mocked API; no online/offline state is shown; empty states are
"— / No nodes available", "Not authorized" and "Not bound"; no scenario
overflows horizontally or logs a console error.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  for (const item of failures) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
