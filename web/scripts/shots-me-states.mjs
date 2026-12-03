// 用户门户四页（概览 / 订阅 / 转发 / 套餐）空态、错误态与无障碍验收脚本。
//
// 产出（默认 web/screenshots/me-states/）：
// - 空态 / 错误态截图：1440 / 390 × 亮 / 暗 × 四页；组件局部图；
// - report.json / report.md：统一尺寸、错误重试、ARIA 关联、焦点归还、
//   表格 scope、触控尺寸、对比度实测与失败清单；
// - contrast-report.md：按真实渲染颜色计算的 WCAG 对比度报告。
//
// 运行时断言：
// - EmptyState / ListError 尺寸（icon 28、标题 13–14、正文 12、上下 24–32）；
// - 错误态「重试」可恢复（首屏失败、点击后成功）；
// - 表单错误 aria-describedby / aria-invalid、必填 aria-required；
// - 弹窗焦点锁定、Esc 关闭、关闭后焦点回到触发元素；
// - 表头 scope=col、状态点有 aria-label；
// - 390 触控目标 ≥40px（含 switch 的 ::after 热区）；
// - 正文 / 次要文字（含 11px）对比度 ≥4.5:1。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-states.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-states"),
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
const USERNAME = "kenji";

const FORWARD_SERVERS = [
  { id: "srv-hk-1", name: "香港-01", online: true },
  { id: "srv-jp-1", name: "东京-01", online: false },
  { id: "srv-sg-1", name: "新加坡-03" },
];

const NODES = [
  { id: "n1", name: "Tokyo 02", tag: "tokyo", protocol: "vmess", server_name: "jp-1", address: "tokyo.example.com", port: 443 },
  { id: "n2", name: "Osaka 01", tag: "osaka", protocol: "vless", server_name: "jp-2", address: "osaka.example.com", port: 8443 },
  { id: "n3", name: "Hong Kong 01", tag: "hk", protocol: "trojan", server_name: "hk-1", address: "hk.example.com", port: 443 },
];

const TEMPLATE = {
  id: "tpl-hk-osaka",
  name: "香港 → 大阪 · 三跳",
  online_servers: 3,
  total_servers: 3,
  entry_port_start: 24000,
  entry_port_end: 24999,
  groups: [
    { seq: 0, strategy: "weighted", server_ids: ["hk-1"], servers: [{ id: "hk-1", name: "香港-01" }] },
    { seq: 1, strategy: "weighted", server_ids: ["jp-1"], servers: [{ id: "jp-1", name: "东京-01" }] },
    { seq: 2, strategy: "weighted", server_ids: ["osaka-1"], servers: [{ id: "osaka-1", name: "大阪-01" }] },
  ],
};

const FORWARD = {
  id: "fwd-1",
  server_id: "srv-hk-1",
  server_name: "香港-01",
  listen_port: 24123,
  entry_address: "203.0.113.10:24123",
  target_host: "10.0.0.8",
  target_port: 443,
  protocol: "tcp",
  enabled: true,
  count_traffic: true,
  created_at: NOW - 86400 * 3,
};

const CHAIN = {
  id: "chain-1",
  name: "香港 → 大阪",
  template_id: TEMPLATE.id,
  template_name: TEMPLATE.name,
  target_host: "10.0.0.8",
  target_port: 443,
  engine: "realm",
  security: "none",
  transport: "none",
  protocol: "tcp",
  enabled: true,
  entry_address: "203.0.113.10:24200",
  entry_server_id: "srv-hk-1",
  entry_server_name: "香港-01",
  groups: [],
  blocked_code: null,
  blocked_reason: null,
  created_at: NOW - 86400 * 2,
  updated_at: NOW - 3600,
};

const TRAFFIC_DAYS = (() => {
  const days = [];
  for (let index = 6; index >= 0; index -= 1) {
    const date = new Date((NOW - index * 86400) * 1000)
      .toISOString()
      .slice(0, 10);
    const downlink = (2.2 + (index % 3) * 0.9) * GB;
    const uplink = (0.6 + (index % 2) * 0.4) * GB;
    days.push({ date, downlink, uplink, weighted: downlink + uplink });
  }
  return days;
})();

function summaryFull(overrides = {}) {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: PLAN_USED,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: PLAN_LIMIT,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: PLAN_USED,
      remaining_bytes: PLAN_LIMIT - PLAN_USED,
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
        quota_bytes: PLAN_LIMIT,
        used_bytes: PLAN_USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
    ...overrides,
  };
}

function summaryNoPackage() {
  return summaryFull({
    package: null,
    usage: {
      used_bytes: 0,
      remaining_bytes: null,
      days_left: null,
      status: "none",
    },
    nodes: [],
    nodes_unavailable: 0,
    forward_limit: 0,
    forward_servers: [],
    packages: [],
    traffic: { today_bytes: 0, month_bytes: 0 },
  });
}

function forwardsResponse(scenario) {
  if (scenario.forwards === "empty") {
    return {
      items: [],
      quota: { used: 0, limit: 5 },
      servers: FORWARD_SERVERS,
      available_servers: FORWARD_SERVERS,
    };
  }
  return {
    items: [FORWARD],
    quota: { used: 1, limit: 5 },
    servers: FORWARD_SERVERS,
    available_servers: FORWARD_SERVERS,
  };
}

function chainsResponse(scenario) {
  return scenario.chains === "empty"
    ? { items: [], quota: { used: 0, limit: 1 } }
    : { items: [CHAIN], quota: { used: 1, limit: 1 } };
}

function usageResponse(scenario) {
  if (scenario.usage === "empty") {
    return { totals: { bytes: 0, weighted: 0 }, days: [], by_forward: [] };
  }
  return {
    totals: { bytes: 6.8 * GB, weighted: 7.4 * GB },
    days: [
      { day: "2026-11-30", bytes: 2.1 * GB, weighted: 2.3 * GB },
      { day: "2026-12-01", bytes: 4.7 * GB, weighted: 5.1 * GB },
    ],
    by_forward: [
      {
        forward_id: FORWARD.id,
        name: "香港入口",
        user_id: "u-kenji",
        bytes: 6.8 * GB,
        weighted: 7.4 * GB,
      },
    ],
  };
}

function eventsResponse(scenario) {
  if (scenario.events === "empty") return { items: [] };
  return {
    items: [
      {
        id: "ev-1",
        kind: "removed",
        user_id: "u-kenji",
        username: USERNAME,
        server_id: "srv-hk-1",
        server_name: "香港-01",
        reason: "exhausted",
        message: "额度用尽",
        created_at: NOW - 3600,
      },
    ],
  };
}

function sessionsResponse(scenario) {
  if (scenario.sessions === "empty") return { items: [] };
  return {
    items: [
      {
        id: "sess-current",
        user_id: "u-kenji",
        user_agent: "Mozilla/5.0 (Macintosh) Chrome/131",
        ip: "198.51.100.7",
        created_at: NOW - 7200,
        last_seen_at: NOW - 60,
        expires_at: NOW + 86400,
        current: true,
      },
      {
        id: "sess-other",
        user_id: "u-kenji",
        user_agent: "Mozilla/5.0 (iPhone) Safari/17",
        ip: "203.0.113.9",
        created_at: NOW - 86400,
        last_seen_at: NOW - 3600,
        expires_at: NOW + 43200,
        current: false,
      },
    ],
  };
}

const UPDATES = {
  master: {
    current: "0.19.4",
    latest: null,
    update_available: false,
    release_url: null,
    released_at: null,
    checked_at: NOW,
    error: null,
  },
  agents: { current_protocol: 1, min_supported: 1, versions: [] },
};

/* ------------------------------------------------------------------ */
/* 请求 mock                                                           */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

const DEFAULT_SCENARIO = {
  summary: "full", // full | noPackage | noNodes
  forwards: "one", // one | empty
  chains: "one", // one | empty
  usage: "one", // one | empty
  events: "one", // one | empty
  sessions: "two", // two | empty
  failOnce: {}, // pathname → 需要连续失败的次数
};

function createMock(scenario) {
  const failCounts = new Map(Object.entries(scenario.failOnce ?? {}));
  const requests = new Map();
  const handler = async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    requests.set(p, (requests.get(p) ?? 0) + 1);
    const remainingFailures = failCounts.get(p) ?? 0;
    if (remainingFailures > 0) {
      failCounts.set(p, remainingFailures - 1);
      return json(
        route,
        { error: "服务器暂时不可用，请稍后重试", code: "internal" },
        500,
      );
    }
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: USERNAME,
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.4", panel_name: "PierWave" });
    }
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/me/summary") {
      if (scenario.summary === "noPackage") return json(route, summaryNoPackage());
      if (scenario.summary === "noNodes") {
        return json(route, summaryFull({ nodes: [] }));
      }
      return json(route, summaryFull());
    }
    if (p === "/api/v1/me/traffic") {
      return json(route, {
        days: scenario.traffic === "empty" ? [] : TRAFFIC_DAYS,
      });
    }
    if (p === "/api/v1/sessions") return json(route, sessionsResponse(scenario));
    if (p === "/api/v1/me/events") return json(route, eventsResponse(scenario));
    if (p === "/api/v1/me/forwards") return json(route, forwardsResponse(scenario));
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, usageResponse(scenario));
    }
    if (p === "/api/v1/me/chains") return json(route, chainsResponse(scenario));
    if (p === "/api/v1/me/chain-templates") {
      return json(route, {
        items: scenario.chains === "empty" && scenario.templates === "empty" ? [] : [TEMPLATE],
        quota: { used: scenario.chains === "empty" ? 0 : 1, limit: 1 },
      });
    }
    return json(route, { items: [] });
  };
  return { handler, requests };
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
  contrast: {},
};
const failures = [];

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail: String(detail) });
}

async function newPage({ width, height = 1000, theme, scenario = {} }) {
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
  const mock = createMock({ ...DEFAULT_SCENARIO, ...scenario });
  await page.route("**/api/v1/**", mock.handler);
  return { context, page, errors, mock };
}

async function goto(page, route) {
  await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
  try {
    await page.waitForFunction(
      () => {
        const visible = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        return (
          visible('[data-slot="me-bottom-nav"]') ||
          visible('[data-slot="me-tabs"]') ||
          visible('[data-slot="list-error"]')
        );
      },
      null,
      { timeout: 15_000 },
    );
  } catch (error) {
    console.error("goto failed", route, page.url());
    console.error(await page.evaluate(() => document.body.innerText.slice(0, 1200)));
    await page.screenshot({ path: "/tmp/me-states-fail.png" });
    throw error;
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

async function growViewport(page, width, height) {
  const fullHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (!main) return window.innerHeight;
    return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
  });
  if (fullHeight > height) {
    await page.setViewportSize({ width, height: fullHeight });
    await page.waitForTimeout(180);
  }
}

async function shot(page, file) {
  await page.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

/* ------------------------------------------------------------------ */
/* 状态尺寸度量                                                        */
/* ------------------------------------------------------------------ */

async function inspectStates(page) {
  return page.evaluate(() => {
    const px = (element, property) =>
      element ? Number.parseFloat(getComputedStyle(element)[property]) : null;
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
      };
    };
    const empty = [
      ...document.querySelectorAll('[data-slot="empty-state"]'),
    ].map((element) => {
      const icon = element.querySelector('[data-slot="empty-state-icon"]');
      const title = element.querySelector('[data-slot="empty-state-title"]');
      const description = element.querySelector(
        '[data-slot="empty-state-description"]',
      );
      const style = getComputedStyle(element);
      return {
        text: element.textContent.replace(/\s+/g, " ").trim(),
        // default = 独立卡片空态；sm = 紧凑卡内嵌空态（登录设备 / 节点用量），
        // 后者不参与「四页主空态一致」的比较，但仍逐项校验几何。
        size: element.getAttribute("data-size"),
        icon: box(icon),
        titleSize: px(title, "fontSize"),
        descriptionSize: px(description, "fontSize"),
        paddingTop: px(element, "paddingTop"),
        paddingBottom: px(element, "paddingBottom"),
        gap: px(element, "rowGap"),
        actions: element.querySelectorAll(
          'button, a[href], [role="button"]',
        ).length,
      };
    });
    const listError = [
      ...document.querySelectorAll('[data-slot="list-error"]'),
    ].map((element) => {
      const icon = element.querySelector('[data-slot="list-error-icon"]');
      const title = element.querySelector('[data-slot="list-error-title"]');
      const message = element.querySelector('[data-slot="list-error-message"]');
      const retry = element.querySelector("button");
      return {
        role: element.getAttribute("role"),
        text: element.textContent.replace(/\s+/g, " ").trim(),
        icon: box(icon),
        titleSize: px(title, "fontSize"),
        messageSize: px(message, "fontSize"),
        paddingTop: px(element, "paddingTop"),
        paddingBottom: px(element, "paddingBottom"),
        retryText: retry?.textContent.replace(/\s+/g, " ").trim() ?? null,
        retryDisabled: retry ? retry.disabled : null,
      };
    });
    const resourceErrors = [
      ...document.querySelectorAll('[data-slot="me-resource-error"]'),
    ].map((element) => ({
      role: element.getAttribute("role"),
      retry: Boolean(element.querySelector("button")),
      text: element.textContent.replace(/\s+/g, " ").trim(),
    }));
    return { empty, listError, resourceErrors };
  });
}

function sameSignature(entries, keys, label) {
  if (entries.length === 0) return;
  const first = JSON.stringify(keys.map((key) => entries[0][key]));
  for (const entry of entries) {
    const current = JSON.stringify(keys.map((key) => entry[key]));
    check(
      `${label}: 统一尺寸 ${keys.join("/")}`,
      current === first,
      `${current} vs ${first}`,
    );
  }
}

function assertEmptyGeometry(label, entries) {
  check(`${label}: 至少一个统一空态`, entries.length > 0, entries.length);
  for (const entry of entries) {
    check(`${label}: 空态图标 28px`, entry.icon?.width === 28 && entry.icon?.height === 28, JSON.stringify(entry.icon));
    check(
      `${label}: 空态标题 13–14px`,
      entry.titleSize >= 13 && entry.titleSize <= 14,
      entry.titleSize,
    );
    check(
      `${label}: 空态描述 13px`,
      entry.descriptionSize === null || entry.descriptionSize === 13,
      entry.descriptionSize,
    );
    check(
      `${label}: 空态上下 24–32px`,
      [24, 32].includes(entry.paddingTop) && [24, 32].includes(entry.paddingBottom),
      `${entry.paddingTop}/${entry.paddingBottom}`,
    );
    check(`${label}: 空态最多一个动作`, entry.actions <= 1, entry.actions);
  }
}

function assertErrorGeometry(label, entries) {
  check(`${label}: 至少一个统一错误态`, entries.length > 0, entries.length);
  for (const entry of entries) {
    check(`${label}: 错误态 role=alert`, entry.role === "alert", entry.role);
    check(`${label}: 错误图标 28px`, entry.icon?.width === 28 && entry.icon?.height === 28, JSON.stringify(entry.icon));
    check(
      `${label}: 错误标题 14px`,
      entry.titleSize === 14,
      entry.titleSize,
    );
    check(
      `${label}: 错误说明 13px`,
      entry.messageSize === 13,
      entry.messageSize,
    );
    check(
      `${label}: 错误态上下 32px`,
      entry.paddingTop === 32 && entry.paddingBottom === 32,
      `${entry.paddingTop}/${entry.paddingBottom}`,
    );
    check(
      `${label}: 错误态有可用的重试按钮`,
      Boolean(entry.retryText) && entry.retryDisabled === false,
      `${entry.retryText}/${entry.retryDisabled}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* 对比度                                                              */
/* ------------------------------------------------------------------ */

async function collectContrast(page, rootSelector = "#main-content") {
  return page.evaluate((selector) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });

    function parseColor(value) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "rgba(0,0,0,0)";
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const data = context.getImageData(0, 0, 1, 1).data;
      return [data[0] / 255, data[1] / 255, data[2] / 255, data[3] / 255];
    }
    function over(fg, bg) {
      return [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
        bg[3] + fg[3] * (1 - bg[3]),
      ];
    }
    function channel(value) {
      const clamped = Math.max(0, Math.min(1, value));
      return clamped <= 0.04045
        ? clamped / 12.92
        : ((clamped + 0.055) / 1.055) ** 2.4;
    }
    function luminance(rgb) {
      return (
        0.2126 * channel(rgb[0]) +
        0.7152 * channel(rgb[1]) +
        0.0722 * channel(rgb[2])
      );
    }
    function ratio(a, b) {
      const first = luminance(a);
      const second = luminance(b);
      return (
        (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
      );
    }
    function pathOf(element) {
      const parts = [];
      let node = element;
      while (node && node.nodeType === 1 && parts.length < 6) {
        const slot = node.getAttribute("data-slot");
        const id = node.id ? `#${node.id}` : "";
        const tag = node.tagName.toLowerCase();
        parts.unshift(slot ? `${tag}[${slot}]` : `${tag}${id}`);
        node = node.parentElement;
      }
      return parts.join(">");
    }
    function hex(rgb) {
      return (
        "#" +
        rgb
          .slice(0, 3)
          .map((value) =>
            Math.round(value * 255)
              .toString(16)
              .padStart(2, "0"),
          )
          .join("")
      );
    }

    const root =
      document.querySelector(selector) ?? document.body;
    const htmlBackground = parseColor(
      getComputedStyle(document.documentElement).backgroundColor,
    );
    const baseBackground =
      htmlBackground[3] > 0 ? over(htmlBackground, [1, 1, 1, 1]) : [1, 1, 1, 1];

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    const rows = [];
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.replace(/\s+/g, " ").trim();
      if (!text) continue;
      const element = walker.currentNode.parentElement;
      if (!element || seen.has(element)) continue;
      seen.add(element);
      if (
        ["SCRIPT", "STYLE", "NOSCRIPT", "OPTION", "TITLE"].includes(
          element.tagName,
        )
      ) {
        continue;
      }
      if (element.closest("button:disabled, [aria-disabled='true']")) continue;
      const style = getComputedStyle(element);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;

      let opacity = 1;
      const chain = [];
      for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
        const nodeStyle = getComputedStyle(node);
        opacity *= Number.parseFloat(nodeStyle.opacity || "1");
        chain.push(node);
      }
      chain.reverse();

      let background = baseBackground;
      for (const node of chain) {
        const layer = parseColor(getComputedStyle(node).backgroundColor);
        if (layer[3] > 0) background = over(layer, background);
      }

      const color = parseColor(style.color);
      color[3] = Math.min(1, color[3] * opacity);
      const foreground = over(color, background);

      const fontSize = Number.parseFloat(style.fontSize);
      const weight = Number.parseInt(style.fontWeight, 10) || 400;
      const threshold =
        fontSize >= 24 || (fontSize >= 18.66 && weight >= 700) ? 3 : 4.5;
      const ratioValue = ratio(foreground, background);
      rows.push({
        text: text.slice(0, 80),
        selector: pathOf(element),
        fontSize,
        threshold,
        ratio: Math.round(ratioValue * 100) / 100,
        foreground: hex(foreground),
        background: hex(background),
        pass: ratioValue >= threshold,
      });
    }
    rows.sort((a, b) => a.ratio - b.ratio);
    return {
      total: rows.length,
      failures: rows.filter((row) => !row.pass),
      worst: rows.slice(0, 12),
    };
  }, rootSelector);
}

function registerContrast(label, result) {
  report.contrast[label] = result;
  check(
    `${label}: 文本对比度全部 ≥4.5:1`,
    result.failures.length === 0,
    result.failures
      .slice(0, 8)
      .map(
        (row) =>
          `${row.ratio}:1 ${row.fontSize}px "${row.text}" (${row.selector})`,
      )
      .join(" | "),
  );
}

/* ------------------------------------------------------------------ */
/* 无障碍运行时检查                                                    */
/* ------------------------------------------------------------------ */

async function inspectAria(page) {
  return page.evaluate(() => {
    const nameOf = (element) =>
      (
        element.getAttribute("aria-label") ||
        element.textContent ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
    const namelessButtons = [
      ...document.querySelectorAll("button, [role='button']"),
    ]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !element.disabled;
      })
      .filter((element) => nameOf(element).length === 0)
      .map((element) => element.outerHTML.slice(0, 160));
    const statusDots = [
      ...document.querySelectorAll('[data-slot="status-dot"]'),
    ].map((element) => ({
      role: element.getAttribute("role"),
      label: element.getAttribute("aria-label"),
    }));
    const headers = [...document.querySelectorAll("th")].map((element) => ({
      scope: element.getAttribute("scope"),
      text: element.textContent.replace(/\s+/g, " ").trim(),
    }));
    return { namelessButtons, statusDots, headers };
  });
}

async function inspectTouchTargets(page) {
  return page.evaluate(() => {
    const nodes = [
      ...document.querySelectorAll(
        'main a[href], main button, main input, main select, main [role="switch"], main [role="button"]',
      ),
    ];
    const rows = [];
    for (const element of nodes) {
      if (element.disabled) continue;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      let hitWidth = rect.width;
      let hitHeight = rect.height;
      if (element.matches("[data-slot='switch']")) {
        const after = getComputedStyle(element, "::after");
        const top = Math.abs(Number.parseFloat(after.top) || 0);
        const bottom = Math.abs(Number.parseFloat(after.bottom) || 0);
        const left = Math.abs(Number.parseFloat(after.left) || 0);
        const right = Math.abs(Number.parseFloat(after.right) || 0);
        hitWidth += left + right;
        hitHeight += top + bottom;
      }
      rows.push({
        label: (
          element.getAttribute("aria-label") ||
          element.textContent ||
          element.getAttribute("placeholder") ||
          element.tagName
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 48),
        slot: element.getAttribute("data-slot"),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        hitWidth: Math.round(hitWidth),
        hitHeight: Math.round(hitHeight),
      });
    }
    return rows;
  });
}

/* ------------------------------------------------------------------ */
/* 场景：空态 / 错误态截图 + 断言                                      */
/* ------------------------------------------------------------------ */

const PAGE_CASES = [
  {
    id: "overview",
    path: "/me",
    empty: { summary: "noPackage", traffic: "empty", sessions: "empty" },
    error: { failOnce: { "/api/v1/me/traffic": 2 } },
    emptyWait: '[data-slot="empty-state"]',
    errorWait: '[data-slot="me-traffic-card"] [data-slot="list-error"]',
  },
  {
    id: "subscription",
    path: "/me/subscription",
    empty: { summary: "noNodes" },
    error: { failOnce: { "/api/v1/me/summary": 2 } },
    emptyWait: '[data-slot="me-nodes-card"] [data-slot="empty-state"]',
    errorWait: '[data-slot="list-error"]',
  },
  {
    id: "forwards",
    path: "/me/forwards",
    empty: { forwards: "empty", chains: "empty", usage: "empty" },
    error: {
      // forwards / chains / usage 的 query 都是 retry:false，首屏只请求一次。
      failOnce: {
        "/api/v1/me/forwards": 1,
        "/api/v1/me/chains": 1,
        "/api/v1/me/forward-traffic": 1,
      },
    },
    emptyWait: '[data-slot="me-forwards-card"] [data-slot="empty-state"]',
    errorWait: '[data-slot="me-forwards-card"] [data-slot="list-error"]',
  },
  {
    id: "packages",
    path: "/me/packages",
    empty: { summary: "noPackage", events: "empty" },
    // events 的 query 是 retry:false。
    error: { failOnce: { "/api/v1/me/events": 1 } },
    emptyWait: '[data-slot="me-packages-grid"] [data-slot="empty-state"]',
    errorWait: '[data-slot="event-timeline"] [data-slot="list-error"], [data-slot="me-events-scroll"] [data-slot="list-error"]',
  },
];

const emptySignatures = [];
const errorSignatures = [];

for (const width of [1440, 390]) {
  for (const theme of ["dark", "light"]) {
    for (const pageCase of PAGE_CASES) {
      for (const kind of ["empty", "error"]) {
        const label = `${pageCase.id}-${kind}-${width}-${theme}`;
        const { context, page, errors, mock } = await newPage({
          width,
          height: 1000,
          theme,
          scenario: kind === "empty" ? pageCase.empty : pageCase.error,
        });
        try {
          await goto(page, pageCase.path);
          await page.waitForSelector(
            kind === "empty" ? pageCase.emptyWait : pageCase.errorWait,
            { timeout: 15_000 },
          );
          await page.waitForTimeout(200);

          const states = await inspectStates(page);
          report.metrics[`${label}/states`] = states;
          if (kind === "empty") {
            assertEmptyGeometry(`${label}`, states.empty);
            for (const entry of states.empty) {
              // 紧凑卡（登录设备、节点用量）的内嵌空态用 sm；主空态仍要求
              // 四页完全一致，不能因为内嵌卡把两种尺寸混进同一个集合。
              if (entry.size === "sm") continue;
              emptySignatures.push({
                label,
                icon: entry.icon?.width,
                title: entry.titleSize,
                padding: entry.paddingTop,
                actions: entry.actions,
              });
            }
          } else {
            assertErrorGeometry(`${label}`, states.listError);
            for (const entry of states.listError) {
              errorSignatures.push({
                label,
                icon: entry.icon?.width,
                title: entry.titleSize,
                message: entry.messageSize,
                padding: entry.paddingTop,
              });
            }
          }

          await growViewport(page, width, 1000);
          await shot(page, `${label}.png`);
          const firstState = await page.$(
            kind === "empty"
              ? '[data-slot="empty-state"]'
              : '[data-slot="list-error"]',
          );
          if (firstState) {
            await shotLocator(
              firstState,
              `${pageCase.id}-${kind}-component-${width}-${theme}.png`,
            );
          }

          // 错误态：点「重试」必须恢复（首屏失败 2 次已耗尽，下一次成功）。
          if (kind === "error") {
            const retry = page
              .locator('[data-slot="list-error"] button')
              .first();
            await retry.click();
            if (pageCase.id === "overview") {
              await page
                .waitForFunction(
                  () =>
                    document.querySelectorAll(
                      '[data-slot="me-traffic-card"] [data-slot="list-error"]',
                    ).length === 0,
                  null,
                  { timeout: 10_000 },
                )
                .catch(() => {});
              check(
                `${label}: 重试后流量错误消失`,
                (await page.locator('[data-slot="me-traffic-card"] [data-slot="list-error"]').count()) === 0,
                "",
              );
            } else if (pageCase.id === "subscription") {
              // 重试后壳层恢复的信号是「顶部标签回到 DOM」；<md 它整条隐藏，
              // 不能用可见性判断（底部导航在错误态就已经可见了）。
              await page
                .waitForFunction(
                  () =>
                    document.querySelectorAll('[data-slot="me-tabs"]').length ===
                    1,
                  null,
                  { timeout: 10_000 },
                )
                .catch(() => {});
              check(
                `${label}: 重试后个人中心恢复`,
                (await page.locator('[data-slot="me-tabs"]').count()) === 1,
                "",
              );
            } else if (pageCase.id === "forwards") {
              await page
                .waitForFunction(
                  () =>
                    document.querySelectorAll(
                      '[data-slot="me-forwards-card"] [data-slot="table-row"], [data-slot="me-forwards-card"] [data-slot="mobile-data-card"]',
                    ).length >= 1,
                  null,
                  { timeout: 10_000 },
                )
                .catch(() => {});
              check(
                `${label}: 重试后转发列表恢复`,
                (await page.locator(
                  '[data-slot="me-forwards-card"] [data-slot="table-row"], [data-slot="me-forwards-card"] [data-slot="mobile-data-card"]',
                ).count()) >= 1,
                "",
              );
            } else if (pageCase.id === "packages") {
              await page
                .waitForFunction(
                  () =>
                    document.querySelectorAll(
                      '[data-slot="me-events-scroll"] [data-slot="list-error"]',
                    ).length === 0,
                  null,
                  { timeout: 10_000 },
                )
                .catch(() => {});
              check(
                `${label}: 重试后事件列表恢复`,
                (await page.locator('[data-slot="me-events-scroll"] [data-slot="list-error"]').count()) === 0,
                "",
              );
            }
            const retryRequests = mock.requests.get(
              pageCase.id === "overview"
                ? "/api/v1/me/traffic"
                : pageCase.id === "subscription"
                  ? "/api/v1/me/summary"
                  : pageCase.id === "forwards"
                    ? "/api/v1/me/forwards"
                    : "/api/v1/me/events",
            );
            // 默认重试策略的 query 首屏会请求 2 次（含一次自动重试），
            // retry:false 的 query 只请求 1 次；再点「重试」各多 1 次。
            const expectedRetryRequests =
              pageCase.id === "overview" || pageCase.id === "subscription"
                ? 3
                : 2;
            check(
              `${label}: 重试真的重新发请求`,
              retryRequests >= expectedRetryRequests,
              `${retryRequests}/${expectedRetryRequests}`,
            );
          }

          // 错误态场景本来就会收到 500；忽略这类网络日志，只关心脚本异常。
          const unexpectedErrors = errors.filter(
            (message) =>
              !/Failed to load resource: the server responded with a status of 500/.test(
                message,
              ),
          );
          check(
            `${label}: 无 console / page 错误`,
            unexpectedErrors.length === 0,
            unexpectedErrors.join(" | ") || "none",
          );
        } finally {
          await context.close();
        }
      }
    }
  }
}

// 四页统一性：图标 / 标题字号 / 上下间距在所有空态里完全一致。
const emptyShapes = new Set(
  emptySignatures.map((entry) =>
    JSON.stringify([entry.icon, entry.title, entry.padding]),
  ),
);
check(
  "四页空态视觉一致（图标/标题/间距）",
  emptyShapes.size === 1,
  [...emptyShapes].join(" vs "),
);
const errorShapes = new Set(
  errorSignatures.map((entry) =>
    JSON.stringify([entry.icon, entry.title, entry.message, entry.padding]),
  ),
);
check(
  "四页错误态视觉一致（图标/标题/正文/间距）",
  errorShapes.size === 1,
  [...errorShapes].join(" vs "),
);

/* ------------------------------------------------------------------ */
/* 场景：正常数据下的对比度 / ARIA / 触控                              */
/* ------------------------------------------------------------------ */

async function runNormalPage({ width, theme, route, label }) {
  const { context, page, errors } = await newPage({
    width,
    height: 1000,
    theme,
    scenario: {},
  });
  try {
    await goto(page, route);
    const contrast = await collectContrast(page);
    registerContrast(`${label}`, contrast);
    report.metrics[`${label}/contrast`] = {
      total: contrast.total,
      failures: contrast.failures.length,
      worst: contrast.worst,
    };

    const aria = await inspectAria(page);
    check(
      `${label}: 没有无名按钮`,
      aria.namelessButtons.length === 0,
      aria.namelessButtons.join(" | "),
    );
    if (route === "/me/forwards" && width === 1440) {
      check(
        `${label}: 转发表头 scope=col`,
        aria.headers.length > 0 &&
          aria.headers.every((header) => header.scope === "col"),
        JSON.stringify(aria.headers),
      );
    }

    if (width === 390) {
      const targets = await inspectTouchTargets(page);
      report.metrics[`${label}/touch`] = targets;
      const small = targets.filter(
        (target) => target.hitHeight < 40 || target.hitWidth < 40,
      );
      check(
        `${label}: 390 触控目标 ≥40px`,
        small.length === 0,
        small
          .slice(0, 10)
          .map(
            (target) =>
              `${target.hitWidth}×${target.hitHeight} ${target.label} (${target.slot})`,
          )
          .join(" | "),
      );
    }

    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

for (const theme of ["dark", "light"]) {
  for (const pageCase of PAGE_CASES) {
    await runNormalPage({
      width: 1440,
      theme,
      route: pageCase.path,
      label: `normal-${pageCase.id}-1440-${theme}`,
    });
  }
}

for (const theme of ["dark", "light"]) {
  for (const pageCase of PAGE_CASES) {
    await runNormalPage({
      width: 390,
      theme,
      route: pageCase.path,
      label: `normal-${pageCase.id}-390-${theme}`,
    });
  }
}

/* ------------------------------------------------------------------ */
/* 场景：弹窗焦点 / 表单 ARIA / 状态点                                 */
/* ------------------------------------------------------------------ */

async function runDialogChecks() {
  const { context, page, errors } = await newPage({
    width: 1440,
    theme: "dark",
    // 转发链留空，让「新建转发链」可点（1/1 配额会禁用按钮）。
    scenario: { chains: "empty" },
  });
  try {
    await goto(page, "/me/forwards");
    const trigger = page.getByRole("button", {
      name: "新建转发",
      exact: true,
    });
    await trigger.evaluate((element) =>
      element.setAttribute("data-test-trigger", "forward-add"),
    );
    await trigger.click();
    await page.waitForSelector('[data-slot="dialog-content"]');
    await page.waitForTimeout(200);

    check(
      "新建转发弹窗：打开后焦点落在弹窗内",
      await page.evaluate(() => {
        const dialog = document.querySelector('[data-slot="dialog-content"]');
        return Boolean(dialog && dialog.contains(document.activeElement));
      }),
      "",
    );

    // 焦点锁定：连续 Tab 不离开弹窗。
    const focusStayed = [];
    for (let index = 0; index < 14; index += 1) {
      await page.keyboard.press("Tab");
      focusStayed.push(
        await page.evaluate(() => {
          const dialog = document.querySelector('[data-slot="dialog-content"]');
          return Boolean(dialog && dialog.contains(document.activeElement));
        }),
      );
    }
    check(
      "新建转发弹窗：Tab 焦点锁定在弹窗内",
      focusStayed.every(Boolean),
      focusStayed.join(","),
    );

    // 空表单提交：错误必须和输入框关联。
    await page
      .getByRole("button", { name: "创建转发", exact: true })
      .click();
    await page.waitForTimeout(300);
    const association = await page.evaluate(() => {
      const host = document.querySelector("#my-forward-target-host");
      const describedBy = host?.getAttribute("aria-describedby") ?? "";
      const error = describedBy ? document.getElementById(describedBy) : null;
      const server = document.querySelector("#my-forward-server");
      return {
        hostInvalid: host?.getAttribute("aria-invalid"),
        hostDescribedBy: describedBy,
        errorText: error?.textContent?.trim() ?? "",
        focusedId: document.activeElement?.id ?? "",
        serverRequired: server?.getAttribute("aria-required"),
        serverInvalid: server?.getAttribute("aria-invalid"),
        serverDescribedBy: server?.getAttribute("aria-describedby") ?? "",
      };
    });
    check(
      "新建转发表单：输入框 aria-invalid + aria-describedby 指向错误",
      association.hostInvalid === "true" &&
        association.hostDescribedBy === "my-forward-target-host-error" &&
        association.errorText.length > 0,
      JSON.stringify(association),
    );
    check(
      "新建转发表单：校验失败后焦点在第一个错误字段",
      association.focusedId === "my-forward-server",
      association.focusedId,
    );
    check(
      "新建转发表单：服务器必填 aria-required 且错误关联",
      association.serverRequired === "true" &&
        association.serverInvalid === "true" &&
        association.serverDescribedBy === "my-forward-server-error",
      JSON.stringify(association),
    );

    await shotLocator(
      page.locator('[data-slot="dialog-content"]'),
      "forward-dialog-errors-1440-dark.png",
    );
    const dialogContrast = await collectContrast(page, '[data-slot="dialog-content"]');
    registerContrast("dialog-forward-dark", dialogContrast);

    // Esc 关闭 + 焦点归还触发按钮。
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-slot="dialog-content"]', {
      state: "detached",
    });
    await page.waitForTimeout(200);
    check(
      "新建转发弹窗：Esc 关闭后焦点回到触发按钮",
      await page.evaluate(
        () =>
          document.activeElement?.getAttribute("data-test-trigger") ===
          "forward-add",
      ),
      await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120)),
    );

    // 建链弹窗：字段错误 + 焦点 + 状态点名称。
    const chainTrigger = page
      .getByRole("button", { name: "新建转发链", exact: true })
      .first();
    await chainTrigger.evaluate((element) =>
      element.setAttribute("data-test-trigger", "chain-add"),
    );
    await chainTrigger.click();
    await page.waitForSelector(
      '[data-slot="dialog-content"] #my-chain-target-host',
    );
    await page.waitForTimeout(200);
    await page
      .getByRole("button", { name: "创建转发链", exact: true })
      .click();
    await page.waitForTimeout(300);
    const chainAssociation = await page.evaluate(() => {
      const host = document.querySelector("#my-chain-target-host");
      const describedBy = host?.getAttribute("aria-describedby") ?? "";
      const error = describedBy ? document.getElementById(describedBy) : null;
      return {
        invalid: host?.getAttribute("aria-invalid"),
        describedBy,
        errorText: error?.textContent?.trim() ?? "",
        focusedId: document.activeElement?.id ?? "",
      };
    });
    check(
      "新建转发链：目标地址错误通过 aria-describedby 关联",
      chainAssociation.invalid === "true" &&
        chainAssociation.describedBy === "my-chain-target-host-error" &&
        chainAssociation.errorText.length > 0,
      JSON.stringify(chainAssociation),
    );
    check(
      "新建转发链：校验失败后焦点在第一个错误字段",
      chainAssociation.focusedId === "my-chain-target-host",
      chainAssociation.focusedId,
    );

    // 状态点：打开模板下拉后，每个点都有 role=img + aria-label。
    await page.click("#my-chain-template");
    await page.waitForSelector('[data-slot="status-dot"]', { timeout: 5_000 });
    const dots = await page.evaluate(() =>
      [...document.querySelectorAll('[data-slot="status-dot"]')].map(
        (element) => ({
          role: element.getAttribute("role"),
          label:
            element.getAttribute("aria-label") ??
            element.querySelector(".sr-only")?.textContent ??
            "",
        }),
      ),
    );
    check(
      "状态点不只靠颜色：role=img + aria-label",
      dots.length > 0 &&
        dots.every((dot) => dot.role === "img" && dot.label.trim() !== ""),
      JSON.stringify(dots),
    );
    const templateContrast = await collectContrast(page, '[role="listbox"]');
    registerContrast("dialog-chain-template-dark", templateContrast);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-slot="dialog-content"]', {
      state: "detached",
    });
    await page.waitForTimeout(200);
    check(
      "新建转发链弹窗：Esc 关闭后焦点回到触发按钮",
      await page.evaluate(
        () =>
          document.activeElement?.getAttribute("data-test-trigger") ===
          "chain-add",
      ),
      await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120)),
    );

    // 订阅二维码弹窗：Esc 关闭 + 焦点归还。
    await goto(page, "/me/subscription");
    const qrTrigger = page.getByRole("button", { name: "二维码", exact: true });
    await qrTrigger.evaluate((element) =>
      element.setAttribute("data-test-trigger", "qr-open"),
    );
    await qrTrigger.click();
    await page.waitForSelector('[role="dialog"]');
    await page.waitForTimeout(250);
    const qrContrast = await collectContrast(page, '[role="dialog"]');
    registerContrast("dialog-qr-dark", qrContrast);
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    await page.waitForTimeout(200);
    check(
      "二维码弹窗：Esc 关闭后焦点回到触发按钮",
      await page.evaluate(
        () =>
          document.activeElement?.getAttribute("data-test-trigger") ===
          "qr-open",
      ),
      await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120)),
    );

    check(
      "弹窗场景：无 console / page 错误",
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

await runDialogChecks();

/** 亮色弹窗的对比度也要实测（错误文案 / 二维码说明在小字号下最容易掉线）。 */
async function runLightDialogChecks() {
  const { context, page, errors } = await newPage({
    width: 390,
    height: 1000,
    theme: "light",
    scenario: {},
  });
  try {
    await goto(page, "/me/forwards");
    await page
      .getByRole("button", { name: "新建转发", exact: true })
      .click();
    await page.waitForSelector('[data-slot="dialog-content"]');
    await page
      .getByRole("button", { name: "创建转发", exact: true })
      .click();
    await page.waitForTimeout(300);
    await shotLocator(
      page.locator('[data-slot="dialog-content"]'),
      "forward-dialog-errors-390-light.png",
    );
    registerContrast(
      "dialog-forward-light",
      await collectContrast(page, '[data-slot="dialog-content"]'),
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-slot="dialog-content"]', {
      state: "detached",
    });

    await goto(page, "/me/subscription");
    await page.getByRole("button", { name: "二维码", exact: true }).click();
    await page.waitForSelector('[role="dialog"]');
    await page.waitForTimeout(250);
    await shotLocator(page.locator('[role="dialog"]'), "qr-dialog-390-light.png");
    registerContrast(
      "dialog-qr-light",
      await collectContrast(page, '[role="dialog"]'),
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    check(
      "亮色弹窗场景：无 console / page 错误",
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

await runLightDialogChecks();

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

function markdownReport() {
  const lines = [];
  lines.push("# 用户门户空态 / 错误态 / 无障碍验收报告");
  lines.push("# Portal empty / error state & accessibility report");
  lines.push("");
  lines.push(`生成时间 / Generated：${report.generatedAt}`);
  lines.push(`构建目录 / Build：\`${report.dist}\``);
  lines.push("");
  lines.push("## 截图 / Screenshots");
  lines.push("");
  for (const file of report.screenshots) {
    lines.push(`- ![](${file})`);
  }
  lines.push("");
  lines.push("## 断言 / Checks");
  lines.push("");
  lines.push("| 检查 / Check | 结果 / Result | 详情 / Detail |");
  lines.push("| --- | --- | --- |");
  for (const item of report.checks) {
    lines.push(
      `| ${item.name} | ${item.ok ? "✅" : "❌"} | ${String(item.detail ?? "").replace(/\|/g, "\\|").slice(0, 220)} |`,
    );
  }
  lines.push("");
  lines.push("## 对比度最差样本 / Worst contrast samples（按主题 / 页面）");
  lines.push("");
  for (const [label, result] of Object.entries(report.contrast)) {
    lines.push(`### ${label}`);
    lines.push("");
    lines.push("| 比例 | 字号 | 文本 | 前景 / 背景 |");
    lines.push("| --- | --- | --- | --- |");
    for (const row of result.worst.slice(0, 6)) {
      lines.push(
        `| ${row.ratio}:1 | ${row.fontSize}px | ${row.text.replace(/\|/g, "\\|")} | ${row.foreground} / ${row.background} |`,
      );
    }
    lines.push("");
  }
  lines.push("## 失败 / Failures");
  lines.push("");
  if (failures.length === 0) {
    lines.push("无 / None.");
  } else {
    for (const failure of failures) {
      lines.push(`- ${failure.name}：${failure.detail}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function contrastMarkdown() {
  const lines = [];
  lines.push("# 用户门户对比度实测报告 / Portal contrast report");
  lines.push("");
  lines.push(`生成时间 / Generated：${report.generatedAt}`);
  lines.push("");
  lines.push(
    "用 headless Chrome 读取真实渲染后的前景色 / 背景色（含半透明叠加），" +
      "按 WCAG 2.x 计算对比度；正文与次要文字阈值 4.5:1（大字 3:1）。",
  );
  lines.push("");
  lines.push(
    "Measured in headless Chrome from rendered colours (including alpha " +
      "compositing) and computed with the WCAG 2.x formula; body and " +
      "supporting text use the 4.5:1 threshold (3:1 for large text).",
  );
  lines.push("");
  lines.push("| 场景 | 文本节点 | 最低比例 | 结果 |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const [label, result] of Object.entries(report.contrast)) {
    const worst = result.worst[0];
    lines.push(
      `| ${label} | ${result.total} | ${worst ? `${worst.ratio}:1` : "—"} | ${result.failures.length === 0 ? "✅ 全部达标" : `❌ ${result.failures.length} 处未达标`} |`,
    );
  }
  lines.push("");
  const allFailures = Object.entries(report.contrast).flatMap(
    ([label, result]) => result.failures.map((row) => ({ label, row })),
  );
  lines.push("## 未达标明细 / Failures");
  lines.push("");
  if (allFailures.length === 0) {
    lines.push("无 / None.");
  } else {
    lines.push("| 场景 | 比例 | 字号 | 文本 | 选择器 | 前景 / 背景 |");
    lines.push("| --- | ---: | ---: | --- | --- | --- |");
    for (const { label, row } of allFailures) {
      lines.push(
        `| ${label} | ${row.ratio}:1 | ${row.fontSize}px | ${row.text.replace(/\|/g, "\\|")} | \`${row.selector}\` | ${row.foreground} / ${row.background} |`,
      );
    }
  }
  lines.push("");
  lines.push("## 最差样本 / Worst samples");
  lines.push("");
  const worst = Object.entries(report.contrast)
    .flatMap(([label, result]) => result.worst.map((row) => ({ label, row })))
    .sort((a, b) => a.row.ratio - b.row.ratio)
    .slice(0, 30);
  lines.push("| 场景 | 比例 | 字号 | 文本 | 前景 / 背景 |");
  lines.push("| --- | ---: | ---: | --- | --- |");
  for (const { label, row } of worst) {
    lines.push(
      `| ${label} | ${row.ratio}:1 | ${row.fontSize}px | ${row.text.replace(/\|/g, "\\|")} | ${row.foreground} / ${row.background} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

report.failures = failures;
writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
writeFileSync(path.join(OUT, "report.md"), markdownReport());
writeFileSync(path.join(OUT, "contrast-report.md"), contrastMarkdown());

await browser.close();
server.close();

console.log(
  JSON.stringify(
    {
      out: path.relative(ROOT, OUT),
      screenshots: report.screenshots.length,
      checks: report.checks.length,
      failures: failures.length,
      contrastScenes: Object.keys(report.contrast).length,
    },
    null,
    2,
  ),
);
if (failures.length > 0) {
  console.error("FAILED");
  for (const failure of failures.slice(0, 30)) {
    console.error(`- ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
