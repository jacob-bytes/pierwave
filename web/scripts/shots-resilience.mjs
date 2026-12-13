#!/usr/bin/env node
/**
 * 公开页 / 登录页前端韧性验收 / Front-end resilience acceptance.
 *
 * 覆盖本轮修复的 D1–D7：
 * - D1 卡片抛错只替换那一张卡；登录页抛错不白屏；
 * - D2 旧标签页 chunk 失效 → 自动 reload 一次，之后给手动刷新；
 * - D3 WS 半开（30s 无帧）→ 状态降 fallback、速率回退 HTTP、自动重连；
 * - D4 轮询瞬时失败 → 保留旧数据与筛选 / 搜索，只加非阻塞提示条；
 * - D5 实时速率更新不再重播淡入；
 * - D6 时间标注 UTC+8；
 * - D7 非 24h 范围缓存超过 60s 重新请求；右端「现在」基于数据最后时间。
 *
 * 前置：`cd web && npm run build`。脚本自己起静态服务器，用 Playwright
 * 路由拦截公开接口，不需要主控 / 数据库 / 真实 Agent。
 *
 * 用法：
 *   node web/scripts/shots-resilience.mjs
 *   OUT_DIR=/tmp/xxx node web/scripts/shots-resilience.mjs
 *
 * 截图与 report.json 落在 `web/screenshots/resilience/`。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rateParts } from "../src/lib/netRate.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = process.env.OUT_DIR
  ? path.resolve(process.env.OUT_DIR)
  : path.join(WEB, "screenshots", "resilience");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";

mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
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
/* fixtures (runtime now so "现在" is actually now)                     */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1_000);
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** 卡片崩溃探针：只有 ServerCard 的字节格式化会拿这个值调 Math.log。 */
const CRASH_MEM_USED = 987_654_321;
/** 登录页崩溃探针：usePanelName() 会对 panel_name 调 trim()。 */
const CRASH_PANEL_NAME = "CRASH_LOGIN_PANEL";

const HTTP_RATES = {
  "hk-1": { rx: 1_200_000, tx: 340_000 },
  "jp-1": { rx: 780_000, tx: 91_000 },
  "de-1": { rx: 900_000, tx: 120_000 },
};

let crashCard = false;
let failStatus = false;

function baseServer({
  id,
  name,
  online,
  country,
  group,
  osName,
  osVersion,
  memUsed,
}) {
  const http = HTTP_RATES[id];
  return {
    id,
    name,
    online,
    xray_running: online ? true : null,
    load1: online ? 0.42 : null,
    cpu_percent: online ? 23 : null,
    mem_used: memUsed ?? (online ? 3_200_000_000 : null),
    mem_total: online ? 8_000_000_000 : null,
    disk_used: online ? 41_000_000_000 : null,
    disk_total: online ? 120_000_000_000 : null,
    uptime_secs: online ? 864_000 : null,
    last_seen: NOW - (online ? 8 : 3_600),
    net_rx_bps: http.rx,
    net_tx_bps: http.tx,
    net_rx_bytes: 8_400_000_000,
    net_tx_bytes: 2_100_000_000,
    latency_ms: online ? 34 : null,
    country_code: country,
    os_name: osName,
    os_version: osVersion,
    virt: online ? "kvm" : null,
    arch: "x86_64",
    uptime_24h: online ? 0.997 : 0.812,
    uptime_7d: online ? 0.994 : 0.864,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: NOW - (23 - hour) * 3_600,
      online_ratio: online ? (hour === 7 ? 0.5 : 0.99) : hour >= 19 ? 0 : 0.6,
    })),
    outage_minutes_24h: online ? 3 : 420,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: online ? 3 : 0,
    paid_until: "2027-01-15",
    price_cents: 26_800,
    currency: "CNY",
    billing_cycle: "monthly",
    billing_cycle_unit: "month",
    billing_cycle_count: 1,
    group_name: group,
    buckets_7d_6h: [],
    buckets_7d: [],
  };
}

function serversFixture() {
  return [
    baseServer({
      id: "hk-1",
      name: "香港-01",
      online: true,
      country: "HK",
      group: "亚太",
      osName: "Debian GNU/Linux",
      osVersion: "13",
      memUsed: crashCard ? CRASH_MEM_USED : undefined,
    }),
    baseServer({
      id: "jp-1",
      name: "东京-02",
      online: true,
      country: "JP",
      group: "亚太",
      osName: "Ubuntu",
      osVersion: "24.04",
    }),
    baseServer({
      id: "de-1",
      name: "法兰克福-03",
      online: false,
      country: "DE",
      group: "欧洲",
      osName: "Alpine Linux",
      osVersion: "3.21",
    }),
  ];
}

const SERIES_POINTS = 13;
function seriesFixture() {
  return {
    window_secs: 3_600,
    step_secs: 300,
    t: Array.from(
      { length: SERIES_POINTS },
      (_, index) => NOW - (SERIES_POINTS - 1 - index) * 300,
    ),
    rate_rx_bps: Array.from({ length: SERIES_POINTS }, (_, index) =>
      1_500_000 + index * 120_000,
    ),
    rate_tx_bps: Array.from({ length: SERIES_POINTS }, (_, index) =>
      400_000 + index * 30_000,
    ),
    latency_ms: Array.from({ length: SERIES_POINTS }, (_, index) => 30 + (index % 6)),
  };
}

function statusBody() {
  const servers = serversFixture();
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: false,
    summary: {
      servers_total: servers.length,
      servers_online: servers.filter((server) => server.online).length,
      nodes_total: 5,
      traffic_today: 154 * GIB,
      traffic_month: 714 * GIB,
      master_country_code: "JP",
    },
    servers,
    groups: [],
    series: seriesFixture(),
  };
}

const RANGE_META = {
  "1h": { count: 60, step: 60 },
  "6h": { count: 72, step: 300 },
  "24h": { count: 288, step: 300 },
  "7d": { count: 168, step: 3_600 },
  "30d": { count: 120, step: 21_600 },
};

/**
 * 资源趋势 fixture。`stale` 让窗口末端停在 20 分钟前，用来验证 x 轴
 * 右端显示最后桶时间而不是「现在」（「现在」的容差是 10 分钟）。
 */
function metricsFixture(range, { stale = false } = {}) {
  const meta = RANGE_META[range] ?? RANGE_META["24h"];
  const end = stale ? NOW - 1_200 : NOW;
  const start = end - (meta.count - 1) * meta.step;
  const t = Array.from({ length: meta.count }, (_, index) => start + index * meta.step);
  const wave = (index) => 20 + 15 * (0.5 + 0.5 * Math.sin(index / 9));
  return {
    step_secs: meta.step,
    start,
    t,
    cpu_percent: t.map((_, index) => wave(index)),
    load1: t.map((_, index) => 0.3 + 0.3 * Math.abs(Math.sin(index / 7))),
    rx_bps: t.map((_, index) => 20_000 + 10_000 * Math.abs(Math.sin(index / 5))),
    tx_bps: t.map((_, index) => 8_000 + 4_000 * Math.abs(Math.cos(index / 6))),
    mem_used: t.map(() => 3_200_000_000),
    mem_total: t.map(() => 8_000_000_000),
    disk_used: t.map(() => 41_000_000_000),
    disk_total: t.map(() => 120_000_000_000),
    conn_count: t.map((_, index) => 30 + Math.round(8 * Math.abs(Math.sin(index / 4)))),
    process_count: t.map(() => 116),
  };
}

function detailBody() {
  const server = serversFixture()[0];
  return {
    server,
    series_24h: seriesFixture(),
    metrics_24h: metricsFixture("24h"),
  };
}

/* ------------------------------------------------------------------ */
/* static server                                                       */
/* ------------------------------------------------------------------ */

function startStaticServer() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = path.resolve(DIST, relative || "index.html");
    const prefix = DIST.endsWith(path.sep) ? DIST : `${DIST}${path.sep}`;
    if (file !== DIST && !file.startsWith(prefix)) {
      response.writeHead(403);
      response.end("forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (info.isDirectory()) file = path.resolve(file, "index.html");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      try {
        const body = await readFile(path.resolve(DIST, "index.html"));
        response.writeHead(200, { "Content-Type": TYPES[".html"] });
        response.end(body);
      } catch {
        response.writeHead(404);
        response.end("not found");
      }
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

if (!existsSync(path.join(DIST, "index.html"))) {
  throw new Error("web/dist looks incomplete; run `cd web && npm run build` first");
}

const { server: staticServer, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

const report = { base: BASE, generatedAt: new Date().toISOString(), shots: [], checks: [], errors: [] };

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true, detail: detail ?? null });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: `${error.message}` });
    report.errors.push(`${name}: ${error.message}`);
  }
}

async function shot(page, name) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  await page.screenshot({
    path: path.resolve(OUT, `${name}.png`),
    animations: "disabled",
    fullPage: true,
  });
  report.shots.push({ name, file: `${name}.png` });
}

function fulfillJson(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

let metricsRequests = {};
let crashLogin = false;

async function handleApi(route) {
  const url = new URL(route.request().url());
  const pathname = url.pathname;

  if (pathname === "/api/v1/public/status") {
    if (failStatus) {
      return fulfillJson(route, { error: "boom", code: "internal" }, 500);
    }
    return fulfillJson(route, statusBody());
  }

  const metrics = /^\/api\/v1\/public\/status\/([^/]+)\/metrics$/.exec(pathname);
  if (metrics) {
    const range = url.searchParams.get("range") ?? "24h";
    metricsRequests[range] = (metricsRequests[range] ?? 0) + 1;
    return fulfillJson(route, metricsFixture(range, { stale: range === "1h" }));
  }

  const detail = /^\/api\/v1\/public\/status\/([^/]+)$/.exec(pathname);
  if (detail) return fulfillJson(route, detailBody());

  if (pathname === "/api/v1/health") {
    return fulfillJson(route, {
      status: "ok",
      version: "0.0.0-test",
      panel_name: crashLogin ? CRASH_PANEL_NAME : "PierWave Status",
    });
  }

  if (pathname === "/api/v1/auth/me") {
    return fulfillJson(
      route,
      { error: "unauthorized", code: "auth.unauthorized" },
      401,
    );
  }

  return fulfillJson(route, { error: "not found", code: "not_found" }, 404);
}

/* ------------------------------------------------------------------ */
/* init scripts: fake WS + crash probes + heartbeat time compression    */
/* ------------------------------------------------------------------ */

function installFakeRates() {
  const instances = [];
  const log = [];
  let failAll = false;

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor() {
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.id = instances.length;
      instances.push(this);
      log.push({ kind: "connect", id: this.id });
      setTimeout(() => {
        if (failAll) {
          this.readyState = 3;
          log.push({ kind: "error", id: this.id });
          this.onerror?.(new Event("error"));
          this.onclose?.(new CloseEvent("close", { code: 1006 }));
          return;
        }
        if (this.readyState !== 0) return;
        this.readyState = 1;
        log.push({ kind: "open", id: this.id });
        this.onopen?.(new Event("open"));
      }, 5);
    }

    send() {}
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.(new CloseEvent("close"));
    }
  }

  Object.defineProperty(window, "WebSocket", {
    configurable: true,
    writable: true,
    value: FakeWebSocket,
  });

  window.__fakeRates = {
    log,
    connections: () => log.filter((entry) => entry.kind === "connect").length,
    open: () => instances.filter((instance) => instance.readyState === 1),
    failAll(on = true) {
      failAll = on;
    },
    send(frame) {
      const target = [...instances].reverse().find((instance) => instance.readyState === 1);
      if (!target) throw new Error("no open fake websocket");
      target.onmessage?.({ data: JSON.stringify(frame) });
    },
  };
}

function crashProbes() {
  // 卡片崩溃：只对 magic 值抛错，其它 Math.log 调用不受影响。
  const originalLog = Math.log;
  Math.log = function (value) {
    if (value === 987_654_321) {
      throw new Error("injected card render failure");
    }
    return originalLog.call(Math, value);
  };
  // 登录页崩溃：只对 magic panel_name 抛错。
  const originalTrim = String.prototype.trim;
  String.prototype.trim = function () {
    if (this.valueOf() === "CRASH_LOGIN_PANEL") {
      throw new Error("injected login render failure");
    }
    return originalTrim.call(this);
  };
}

/**
 * 把 30s 心跳阈值压缩到 5s，截图脚本不用真的等半分钟；5s 足够
 * 页面加载并发出第一帧（350ms 会在首屏前就判定半开）。
 * 只改 `setTimeout` 的精确 30s，不碰重连退避（1s / 2s / …）。
 */
function compressHeartbeat() {
  const nativeSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...args) =>
    nativeSetTimeout(callback, delay === 30_000 ? 5_000 : delay, ...args);
}

async function openPage({ width = 1440, height = 900, theme = "light", probe = false } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.addInitScript(
    ({ theme }) => {
      try {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", "zh-CN");
      } catch {
        // ignore
      }
    },
    { theme },
  );
  await page.addInitScript(installFakeRates);
  await page.addInitScript(compressHeartbeat);
  if (probe) await page.addInitScript(crashProbes);
  await page.route("**/api/v1/**", handleApi);
  return { context, page, consoleErrors };
}

async function waitCards(page) {
  await page.locator('[data-server-id="hk-1"]').waitFor({ state: "visible", timeout: 30_000 });
}

function normalizeText(value) {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** Hero / card 的 DOM 文本没有分隔空格：value 与 unit 是两个相邻 span。 */
function rateText(bps) {
  const parts = rateParts(bps);
  return parts ? `${parts.value}${parts.unit}` : "—";
}

function containsStack(text) {
  return /(?:^|\n)\s+at\s+\w|ChunkLoadError|injected .* failure|\.js:\d+:\d+/i.test(
    text,
  );
}

/* ------------------------------------------------------------------ */
/* scenarios                                                           */
/* ------------------------------------------------------------------ */

async function cardErrorScenario() {
  console.log("[scenario] card error start");
  crashCard = true;
  failStatus = false;
  crashLogin = false;
  let opened;
  try {
    opened = await openPage({ probe: true });
    const { page, consoleErrors } = opened;
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-slot="card-error-boundary"]', { timeout: 20_000 });
    await page.locator('[data-server-id="jp-1"]').waitFor({ state: "visible" });

    const cardErrors = await page.locator('[data-slot="card-error-boundary"]').count();
    const bodyText = await page.locator("body").innerText();
    check("card error: only the broken card is replaced", cardErrors === 1, `count=${cardErrors}`);
    check(
      "card error: the rest of the page still renders",
      (await page.locator('[data-server-id="jp-1"]').count()) === 1 &&
        (await page.locator("header[data-status-header]").count()) === 1,
    );
    check("card error: no stack / internal path exposed", !containsStack(bodyText));
    check(
      "card error: retry affordance present",
      (await page.locator('[data-slot="card-error-boundary"] button').count()) === 1,
    );
    check(
      "card error: no full-page blank",
      (await page.locator("main").innerText()).trim().length > 0,
    );
    await shot(page, "card-error");
    report.cardConsoleErrors = consoleErrors.slice(0, 3);
  } finally {
    await opened?.context.close();
    crashCard = false;
  }
}

async function loginErrorScenario() {
  console.log("[scenario] login error start");
  crashCard = false;
  crashLogin = true;
  let opened;
  try {
    opened = await openPage({ probe: true });
    const { page } = opened;
    await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-slot="route-error-boundary"]', { timeout: 20_000 });
    const bodyText = await page.locator("body").innerText();
    check(
      "login error: route boundary replaces the page",
      (await page.locator('[data-slot="route-error-boundary"]').count()) === 1,
    );
    check("login error: no blank screen", bodyText.trim().length > 0);
    check("login error: no stack / internal path exposed", !containsStack(bodyText));
    check(
      "login error: back target stays on login",
      (await page.locator('[data-slot="route-error-boundary"] a').getAttribute("href")) === "/login",
    );
    await shot(page, "login-error");
  } finally {
    await opened?.context.close();
    crashLogin = false;
  }
}

async function chunkFailureScenario() {
  console.log("[scenario] chunk failure start");
  let opened;
  const navigations = [];
  try {
    opened = await openPage();
    const { page } = opened;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) navigations.push(request.url());
    });
    // 让懒加载的 Status chunk 404：模拟发版后旧标签页引用旧哈希文件。
    await page.route("**/assets/Status-*.js", (route) => route.abort());
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(
      '[data-slot="route-error-boundary"][data-error-kind="chunk"]',
      { timeout: 20_000 },
    );
    // 自动 reload 已经把文档导航次数推高一次；冷却期内不再刷第二次。
    await page.waitForTimeout(1_000);
    const navigated = navigations.filter((url) => url.includes("/status")).length;
    const bodyText = await page.locator("body").innerText();
    check(
      "chunk failure: recovers with exactly one automatic reload",
      navigated === 2,
      `navigations=${navigated}`,
    );
    check(
      "chunk failure: refresh button remains after the single auto reload",
      (await page.locator('[data-slot="route-error-boundary"] button').count()) === 1,
    );
    check("chunk failure: no stack / internal path exposed", !containsStack(bodyText));
    check(
      "chunk failure: no white screen",
      (await page.locator('[data-slot="route-error-boundary"]').innerText()).trim().length > 0,
    );
    await shot(page, "chunk-failure");
  } finally {
    await opened?.context.close();
  }
}

async function wsHalfOpenScenario() {
  console.log("[scenario] ws half-open start");
  failStatus = false;
  let opened;
  try {
    opened = await openPage();
    const { page } = opened;
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await waitCards(page);
    await page.waitForFunction(
      () => (window.__fakeRates?.open().length ?? 0) > 0,
      null,
      { timeout: 10_000 },
    );

    const firstFrame = {
      type: "rates",
      seq: 1,
      at: NOW,
      servers: [{ id: "hk-1", rx_bps: 2_500_000, tx_bps: 512_000 }],
    };
    await page.evaluate((frame) => window.__fakeRates.send(frame), firstFrame);
    await page.waitForFunction(
      () =>
        document.querySelector('[data-slot="hero-rate-realtime"]')?.getAttribute(
          "data-realtime-status",
        ) === "live",
      null,
      { timeout: 5_000 },
    );
    const heroRx = normalizeText(
      await page
        .locator('[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="rx"]')
        .first()
        .textContent(),
    );
    check("ws half-open: live frame updates the hero", heroRx !== "", heroRx);

    // 350ms 内没有新帧 = 半开。状态必须降 fallback，速率回退 HTTP。
    await page.waitForFunction(
      () =>
        document.querySelector('[data-slot="hero-rate-realtime"]')?.getAttribute(
          "data-realtime-status",
        ) === "fallback",
      null,
      { timeout: 12_000 },
    );
    await page.evaluate(() => window.__fakeRates.failAll(true));
    const cardRx = normalizeText(
      await page
        .locator(
          '[data-server-id="hk-1"] [data-slot="traffic-value"][data-traffic-kind="rate"][data-rate-direction="rx"]',
        )
        .textContent(),
    );
    // HTTP 快照里的 1_200_000 B/s；卡片按 rateParts 四舍五入。
    const httpRx = rateText(1_200_000);
    check("ws half-open: status drops to fallback", true);
    check(
      "ws half-open: rate falls back to the HTTP snapshot",
      cardRx.replace(/\s+/g, "") === httpRx.replace(/\s+/g, ""),
      `card=${cardRx} http=${httpRx}`,
    );
    await page.waitForFunction(
      () => window.__fakeRates.connections() >= 2,
      null,
      { timeout: 5_000 },
    );
    check(
      "ws half-open: a reconnect was attempted",
      (await page.evaluate(() => window.__fakeRates.connections())) >= 2,
    );
    await shot(page, "ws-half-open");
  } finally {
    await opened?.context.close();
  }
}

async function pollFailureScenario() {
  console.log("[scenario] poll failure start");
  failStatus = false;
  let opened;
  try {
    opened = await openPage();
    const { page } = opened;
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await waitCards(page);

    const search = page.locator('input[type="search"]');
    await search.fill("香港");
    await page.waitForFunction(() => {
      const cards = document.querySelectorAll("[data-server-id]").length;
      return cards === 1;
    });

    failStatus = true;
    // 恢复可见会触发一次补拉；这里用它代替等 20 秒轮询。
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForSelector('[data-slot="public-status-stale-banner"]', {
      timeout: 10_000,
    });

    const bannerText = normalizeText(
      await page.locator('[data-slot="public-status-stale-banner"]').innerText(),
    );
    check(
      "poll failure: non-blocking banner explains the stale snapshot",
      bannerText.length > 0 && bannerText.includes("刷新失败"),
      bannerText,
    );
    check(
      "poll failure: search text is preserved",
      (await search.inputValue()) === "香港",
    );
    check(
      "poll failure: the filtered card is still rendered",
      (await page.locator('[data-server-id="hk-1"]').count()) === 1,
    );
    check(
      "poll failure: last-good data is still on screen",
      (await page.locator('[data-slot="status-server-grid"]').count()) === 1,
    );
    await shot(page, "poll-failure");

    failStatus = false;
    await page.locator('[data-slot="public-status-stale-banner"] button').click();
    await page.waitForFunction(
      () => !document.querySelector('[data-slot="public-status-stale-banner"]'),
      null,
      { timeout: 10_000 },
    );
    check(
      "poll failure: retry recovers without clearing filters",
      (await search.inputValue()) === "香港",
    );
    await shot(page, "poll-failure-recovered");
  } finally {
    await opened?.context.close();
    failStatus = false;
  }
}

async function noFadeScenario() {
  console.log("[scenario] no-fade start");
  failStatus = false;
  let opened;
  try {
    opened = await openPage();
    const { page } = opened;
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await waitCards(page);
    await page.waitForFunction(
      () => (window.__fakeRates?.open().length ?? 0) > 0,
      null,
      { timeout: 10_000 },
    );
    await page.evaluate(() =>
      window.__fakeRates.send({
        type: "rates",
        seq: 1,
        at: Math.floor(Date.now() / 1_000),
        servers: [{ id: "hk-1", rx_bps: 2_500_000, tx_bps: 512_000 }],
      }),
    );
    // 等首次入场 150ms 动画结束。
    await page.waitForTimeout(400);
    const before = await page.evaluate(() => {
      const element = document.querySelector(
        '[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="rx"]',
      );
      window.__rateValueEl = element;
      return (element?.textContent ?? "").replace(/\s+/g, " ").trim();
    });

    const nextRate = 3_600_000;
    await page.evaluate(
      (rx) =>
        window.__fakeRates.send({
          type: "rates",
          seq: 2,
          at: Math.floor(Date.now() / 1_000),
          servers: [{ id: "hk-1", rx_bps: rx, tx_bps: 128_000 }],
        }),
      nextRate,
    );
    // Hero 是「在线节点实时值之和」，不只 hk-1 一台；只断言数字确实变了。
    await page.waitForFunction(
      (previous) =>
        (document.querySelector(
          '[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="rx"]',
        )?.textContent ?? "").replace(/\s+/g, " ").trim() !== previous,
      before,
      { timeout: 5_000 },
    );
    const result = await page.evaluate(() => {
      const element = document.querySelector(
        '[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="rx"]',
      );
      const running = element
        .getAnimations()
        .filter((animation) => animation.animationName === "value-settle")
        .filter((animation) => animation.playState === "running");
      return {
        sameNode: window.__rateValueEl === element,
        animations: running.length,
        text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
      };
    });
    check(
      "no fade: the rate value node is reused (no remount)",
      result.sameNode,
      JSON.stringify(result),
    );
    check(
      "no fade: no value-settle animation replays on update",
      result.animations === 0,
      `running=${result.animations}`,
    );
    await shot(page, "no-fade");
  } finally {
    await opened?.context.close();
  }
}

async function timezoneScenario() {
  console.log("[scenario] timezone start");
  failStatus = false;
  let opened;
  try {
    opened = await openPage();
    const { page } = opened;
    await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
    await waitCards(page);
    const headerText = normalizeText(
      await page.locator("header[data-status-header]").innerText(),
    );
    check("timezone: public header labels UTC+8", headerText.includes("UTC+8"), headerText);

    await page.goto(`${BASE}/status/hk-1`, { waitUntil: "domcontentloaded" });
    await page
      .locator('[data-slot="detail-resource-trend"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const pageText = normalizeText(await page.locator("body").innerText());
    const zoneTags = await page
      .locator('[data-slot="resource-timezone"]')
      .allInnerTexts();
    check(
      "timezone: availability / latency / resource headers all label UTC+8",
      pageText.includes("UTC+8") &&
        zoneTags.some((value) => normalizeText(value) === "UTC+8"),
      JSON.stringify(zoneTags),
    );
    await shot(page, "timezone");
  } finally {
    await opened?.context.close();
  }
}

async function rangeExpiryScenario() {
  console.log("[scenario] range expiry start");
  failStatus = false;
  metricsRequests = {};
  let opened;
  try {
    opened = await openPage();
    const { page } = opened;
    await page.goto(`${BASE}/status/hk-1`, { waitUntil: "domcontentloaded" });
    await page
      .locator('[data-slot="detail-resource-trend"]')
      .waitFor({ state: "visible", timeout: 20_000 });

    // 1 小时的 fixture 末端停在 10 分钟前：右端必须显示最后桶时间。
    await page.locator('[data-slot="resource-range-chip"][data-range="1h"]').click();
    await page
      .locator('[data-slot="resource-panels"]')
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(
      () => !!document.querySelector('[data-slot="resource-xaxis-label"][data-edge-time]'),
      null,
      { timeout: 5_000 },
    );
    const edge = await page.evaluate(() => {
      const element = document.querySelector(
        '[data-slot="resource-xaxis-label"][data-edge-time]',
      );
      return {
        text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        now: element.getAttribute("data-now"),
        edgeTime: element.getAttribute("data-edge-time"),
      };
    });
    check(
      "range expiry: right edge shows the last bucket, not 'now'",
      edge.now === null && edge.text !== "现在" && edge.edgeTime !== null,
      JSON.stringify(edge),
    );
    check(
      "range expiry: the stale window is visible in the chart",
      (await page.locator('[data-slot="resource-xaxis-label"][data-edge-time]').count()) > 0,
    );
    await shot(page, "range-stale-edge");

    // 24h 与 1h 已各自缓存一次；推进 61s 后切回 1h，TTL 过期必须重新请求。
    const before = metricsRequests["1h"] ?? 0;
    await page.locator('[data-slot="resource-range-chip"][data-range="24h"]').click();
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const realNow = Date.now;
      window.__clockOffset = 61_000;
      Date.now = () => realNow() + window.__clockOffset;
    });
    await page.locator('[data-slot="resource-range-chip"][data-range="1h"]').click();
    await page.waitForTimeout(1_500);
    const after = metricsRequests["1h"] ?? 0;
    check(
      "range expiry: a stale range cache is refetched after the TTL",
      after >= before + 1,
      `before=${before} after=${after}`,
    );
    await shot(page, "range-refetch");

    // 停留在 7d（不切走）也要按 TTL 主动刷新，而不是只拉一次。
    const sevenBefore = metricsRequests["7d"] ?? 0;
    const sevenRequest = page.waitForRequest((request) =>
      request.url().includes("/api/v1/public/status/hk-1/metrics") &&
      new URL(request.url()).searchParams.get("range") === "7d",
    );
    await page.locator('[data-slot="resource-range-chip"][data-range="7d"]').click();
    await sevenRequest;
    await page
      .locator('[data-slot="resource-panels"]')
      .waitFor({ state: "visible", timeout: 10_000 });
    // 把浏览器时钟推过 60s TTL；组件每 15s 检查一次是否过期。
    await page.evaluate(() => {
      window.__clockOffset = (window.__clockOffset ?? 0) + 61_000;
    });
    await page.waitForTimeout(16_000);
    const sevenAfter = metricsRequests["7d"] ?? 0;
    check(
      "range refresh: an active 7d range refetches after the TTL",
      sevenAfter >= sevenBefore + 2,
      `before=${sevenBefore} after=${sevenAfter}`,
    );
    await shot(page, "range-7d-refresh");

    report.metricsRequests = { ...metricsRequests };
  } finally {
    await opened?.context.close();
  }
}

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: HEADLESS,
  args: ["--hide-scrollbars"],
});

try {
  await cardErrorScenario();
  await loginErrorScenario();
  await chunkFailureScenario();
  await wsHalfOpenScenario();
  await pollFailureScenario();
  await noFadeScenario();
  await timezoneScenario();
  await rangeExpiryScenario();
} finally {
  await browser.close();
  staticServer.closeAllConnections?.();
  staticServer.close();
}

writeFileSync(
  path.resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failed = report.checks.filter((entry) => !entry.ok);
console.log(`screenshots: ${report.shots.length} → ${OUT}`);
console.log(`checks: ${report.checks.length - failed.length}/${report.checks.length} passed`);
if (failed.length > 0) {
  for (const entry of failed) console.error(`FAIL ${entry.name}: ${entry.detail}`);
  process.exitCode = 1;
}
