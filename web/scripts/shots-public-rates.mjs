#!/usr/bin/env node
/**
 * 公开状态页实时速率的浏览器验收 / Browser acceptance for public real-time rates.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-public-rates.mjs`
 *   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
 *   - `--check`：未指定 OUT_DIR 时落到系统临时目录，供 `make check` 使用。
 *
 * 覆盖：
 * - 页面先拿到 HTTP 快照（卡片 / Hero 显示 HTTP 速率），WS 才连接；
 * - 首帧全量替换、增量按 id 合并、removed 删除后回退 HTTP；
 * - Hero 总速率 = 在线可见服务器的实时值之和（缺方向回退 HTTP）；
 * - 离线服务器即使出现在帧里也不显示实时值；
 * - 只有 rate 变更：20 秒内 HTTP 请求数不增加，非速率字段 / DOM 不被改动；
 * - 断线清空实时值并回退 HTTP；重连 1s → 2s 退避（30s 上限由单测覆盖）；
 * - 页面隐藏暂停（不重连），恢复可见立即重连；
 * - WS 升级失败（超限 503 在浏览器里同样表现为 error + close）不打断页面，
 *   继续用 HTTP 轮询；
 * - 1440 / 390、亮 / 暗四组截图，无横向溢出。
 *
 * 用注入的假 WebSocket 模拟服务端；HTTP `/api/v1/public/status` 由 Playwright
 * 路由拦截。截图落在 `web/screenshots/public-rates/`，断言报告在 report.json。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rateParts } from "../src/lib/netRate.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const CHECK = process.argv.includes("--check");
const OUT = process.env.OUT_DIR
  ? path.resolve(process.env.OUT_DIR)
  : CHECK
    ? mkdtempSync(path.join(tmpdir(), "pierwave-public-rates-"))
    : path.join(WEB, "screenshots", "public-rates");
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
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.parse("2026-12-09T12:00:00Z") / 1_000);
const GIB = 1024 ** 3;

// HTTP 快照里的速率：WS 未到 / 断线 / removed 后卡片应该显示这一组。
const HTTP_RATES = {
  "hk-1": { rx: 120_000, tx: 34_000 },
  "jp-1": { rx: 780_000, tx: 91_000 },
  "de-1": { rx: 900_000, tx: 120_000 },
};

// 运行时可替换的 HTTP 快照：用来模拟「隐藏 15s 后 HTTP 已刷新」和
// 「HTTP 里出现极端脏值」；每个场景结束时必须复位。
let activeHttpRates = HTTP_RATES;

// 与后端 MAX_PLAUSIBLE_NET_BPS 一致（1 Tbps）。超过它的速率必须被丢弃。
const MAX_RATE_BPS = 1.25e11;

// WS 首帧：de-1 也在帧里，但它离线，必须被忽略。
const FIRST_FRAME = {
  "hk-1": { rx: 2_500_000, tx: 512_000 },
  "jp-1": { rx: 1_200_000, tx: 300_000 },
  "de-1": { rx: 8_888_888, tx: 8_888_888 },
};

// 增量帧只改 hk-1；jp-1 / de-1 必须保持原值。
const INCREMENT = {
  "hk-1": { rx: 3_100_000, tx: 128_000 },
};

function rateText(bps) {
  const parts = rateParts(bps);
  return parts ? `${parts.value} ${parts.unit}` : "—";
}

function heroRateText(bps) {
  const parts = rateParts(bps);
  return parts ? `${parts.value}${parts.unit}` : "—";
}

function baseServer({
  id,
  name,
  online,
  country,
  group,
  osName,
  osVersion,
}) {
  const http = HTTP_RATES[id];
  return {
    id,
    name,
    online,
    xray_running: online ? true : null,
    load1: online ? 0.42 : null,
    cpu_percent: online ? 23 : null,
    mem_used: online ? 3_200_000_000 : null,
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
      online_ratio:
        online ? (hour === 7 ? 0.5 : 0.99) : hour >= 19 ? 0 : 0.6,
    })),
    outage_minutes_24h: online ? 3 : 420,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: online ? 3 : 0,
    paid_until: "2027-01-15",
    price_cents: 26800,
    currency: "CNY",
    billing_cycle: "monthly",
    billing_cycle_unit: "month",
    billing_cycle_count: 1,
    group_name: group,
    buckets_7d_6h: [],
    buckets_7d: [],
  };
}

const SERVERS = [
  baseServer({
    id: "hk-1",
    name: "香港-01",
    online: true,
    country: "HK",
    group: "亚太",
    osName: "Debian GNU/Linux",
    osVersion: "13",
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

const SERIES_POINTS = 13;
const SERIES = {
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
  latency_ms: Array.from({ length: SERIES_POINTS }, (_, index) =>
    30 + (index % 6),
  ),
};

function publicStatusBody() {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: false,
    summary: {
      servers_total: SERVERS.length,
      servers_online: SERVERS.filter((server) => server.online).length,
      nodes_total: 5,
      traffic_today: 154 * GIB,
      traffic_month: 714 * GIB,
      master_country_code: "JP",
    },
    servers: SERVERS.map((server) => {
      const rate = activeHttpRates[server.id] ?? HTTP_RATES[server.id];
      // 离线机器的 HTTP 速率同样保留：卡片不应该用，但接口确实会给。
      return { ...server, net_rx_bps: rate.rx, net_tx_bps: rate.tx };
    }),
    groups: [],
    series: SERIES,
  };
}

/* ------------------------------------------------------------------ */
/* 静态服务器                                                          */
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
/* 报告                                                               */
/* ------------------------------------------------------------------ */

const report = {
  base: BASE,
  generatedAt: new Date().toISOString(),
  shots: [],
  checks: [],
  metrics: {},
  frames: [],
  errors: [],
};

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
  const file = `${name}.png`;
  const scrollY = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  await page.screenshot({
    path: path.resolve(OUT, file),
    animations: "disabled",
    fullPage: true,
  });
  await page.evaluate((y) => window.scrollTo(0, y), scrollY);
  report.shots.push({ name, file, fullPage: true });
}

/* ------------------------------------------------------------------ */
/* 假 WebSocket                                                        */
/* ------------------------------------------------------------------ */

/**
 * 注入到页面里的假 WebSocket。
 *
 * - 正常连接：5ms 后 open；
 * - `failNext()` 后建立的下一条连接：5ms 后 error + close（模拟 503 升级被拒）；
 * - `send()` 把服务端帧投递给最近一条 OPEN 连接；
 * - `drop()` 模拟服务端主动断开；
 * - `setHidden()` 覆写 document.hidden / visibilityState 并派发事件。
 */
function installFakeRates() {
  const log = [];
  const instances = [];
  let failNext = false;
  let failAll = false;
  let forcedHidden = false;

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.id = instances.length;
      const shouldFail = failNext || failAll;
      failNext = false;
      instances.push(this);
      log.push({
        kind: "connect",
        id: this.id,
        at: performance.now(),
        fail: shouldFail,
      });

      if (shouldFail) {
        setTimeout(() => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          log.push({ kind: "error", id: this.id, at: performance.now() });
          this.onerror?.(new Event("error"));
          log.push({ kind: "close", id: this.id, at: performance.now() });
          this.onclose?.(new CloseEvent("close", { code: 1006 }));
        }, 5);
      } else {
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          log.push({ kind: "open", id: this.id, at: performance.now() });
          this.onopen?.(new Event("open"));
        }, 5);
      }
    }

    send() {
      // 客户端只发控制帧；这里不需要处理。
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      log.push({
        kind: "close",
        id: this.id,
        at: performance.now(),
        by: "client",
      });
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
    instances,
    failNext() {
      failNext = true;
    },
    failAll(on = true) {
      failAll = on;
    },
    connections() {
      return log.filter((entry) => entry.kind === "connect").length;
    },
    open() {
      return instances.filter((instance) => instance.readyState === 1);
    },
    send(frame) {
      const target = [...instances]
        .reverse()
        .find((instance) => instance.readyState === 1);
      if (!target) throw new Error("no open fake websocket");
      target.onmessage?.({
        data: typeof frame === "string" ? frame : JSON.stringify(frame),
      });
    },
    drop() {
      const target = [...instances]
        .reverse()
        .find((instance) => instance.readyState === 1);
      if (!target) throw new Error("no open fake websocket");
      target.readyState = 3;
      log.push({
        kind: "close",
        id: target.id,
        at: performance.now(),
        by: "server",
      });
      target.onclose?.(new CloseEvent("close", { code: 1011 }));
    },
    setHidden(hidden) {
      forcedHidden = hidden;
      try {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => (forcedHidden ? "hidden" : "visible"),
        });
        Object.defineProperty(document, "hidden", {
          configurable: true,
          get: () => forcedHidden,
        });
      } catch {
        // 极少见：浏览器不允许覆写时，用事件仍然能触发监听器。
      }
      document.dispatchEvent(new Event("visibilitychange"));
    },
    dropLocalOverride() {
      forcedHidden = false;
    },
  };
}

/* ------------------------------------------------------------------ */
/* HTTP 路由                                                           */
/* ------------------------------------------------------------------ */

let statusRequests = 0;

function fulfillJson(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function apiHandler(route) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    statusRequests += 1;
    report.metrics.statusRequests = statusRequests;
    return fulfillJson(route, publicStatusBody());
  }
  return fulfillJson(route, { error: "not found", code: "not_found" }, 404);
}

/* ------------------------------------------------------------------ */
/* 页面工具                                                            */
/* ------------------------------------------------------------------ */

async function openPage({ width, height, theme }) {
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
  await page.route("**/api/v1/**", apiHandler);
  // 每个页面重新计数：断言「WS 更新期间没有额外 HTTP 请求」。
  statusRequests = 0;
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => document.fonts.ready);
  await page.locator('[data-server-id="hk-1"]').waitFor({
    state: "visible",
    timeout: 30_000,
  });
  await page.waitForFunction(
    () => (window.__fakeRates?.open().length ?? 0) > 0,
    null,
    { timeout: 10_000 },
  );
  return { context, page, consoleErrors };
}

function cardRateSelector(id, direction) {
  return `[data-server-id="${id}"] [data-slot="traffic-value"][data-traffic-kind="rate"][data-rate-direction="${direction}"]`;
}

function heroRateSelector(direction) {
  return `[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="${direction}"]`;
}

function normalizeText(value) {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

async function cardRate(page, id, direction) {
  const text = await page.locator(cardRateSelector(id, direction)).textContent();
  return normalizeText(text);
}

async function heroRate(page, direction) {
  const text = await page.locator(heroRateSelector(direction)).first().textContent();
  return normalizeText(text);
}

async function waitCardRate(page, id, direction, expected) {
  await page.waitForFunction(
    ({ id, direction, expected }) => {
      const element = document.querySelector(
        `[data-server-id="${id}"] [data-slot="traffic-value"][data-traffic-kind="rate"][data-rate-direction="${direction}"]`,
      );
      return (element?.textContent ?? "").replace(/\s+/g, " ").trim() === expected;
    },
    { id, direction, expected },
    { timeout: 6_000 },
  );
}

async function waitHeroRate(page, direction, expected) {
  await page.waitForFunction(
    ({ direction, expected }) => {
      const element = document.querySelector(
        `[data-slot="hero-kpi-value"][data-kpi="rate"][data-rate-direction="${direction}"]`,
      );
      return (element?.textContent ?? "").replace(/\s+/g, "").trim() === expected;
    },
    { direction, expected },
    { timeout: 6_000 },
  );
}

async function waitStatus(page, status) {
  await page.waitForFunction(
    (status) =>
      document.querySelector('[data-slot="hero-rate-realtime"]')?.getAttribute(
        "data-realtime-status",
      ) === status,
    status,
    { timeout: 8_000 },
  );
}

async function sendFrame(page, frame) {
  report.frames.push(frame);
  await page.evaluate((payload) => {
    window.__fakeRates.send(payload);
  }, frame);
}

async function layout(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

function noOverflow(layoutInfo, width) {
  return (
    layoutInfo.scrollWidth === layoutInfo.clientWidth &&
    layoutInfo.clientWidth === width &&
    layoutInfo.bodyScrollWidth <= width + 1
  );
}

/** Hero 四列的几何：列是否互相重叠、数值是否溢出自己的列。 */
async function heroGeometry(page) {
  return page.evaluate(() => {
    const columns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ].map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        kpi: element.getAttribute("data-kpi"),
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      };
    });

    const overlaps = [];
    for (let i = 0; i < columns.length; i += 1) {
      for (let j = i + 1; j < columns.length; j += 1) {
        const a = columns[i];
        const b = columns[j];
        if (
          a.left < b.right - 0.5 &&
          b.left < a.right - 0.5 &&
          a.top < b.bottom - 0.5 &&
          b.top < a.bottom - 0.5
        ) {
          overlaps.push([a.kpi, b.kpi]);
        }
      }
    }

    const contentSelector = [
      '[data-slot="hero-kpi-label"]',
      '[data-slot="hero-kpi-value-row"]',
      '[data-slot="hero-kpi-value"]',
      '[data-slot="hero-rate-row"]',
      '[data-slot="hero-rate-flow"]',
    ].join(",");
    const spills = [];
    for (const column of document.querySelectorAll(
      '[data-slot="hero-kpi-column"]',
    )) {
      const columnRect = column.getBoundingClientRect();
      for (const element of column.querySelectorAll(contentSelector)) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (
          rect.right > columnRect.right + 1 ||
          rect.left < columnRect.left - 1
        ) {
          spills.push({
            kpi: column.getAttribute("data-kpi"),
            slot: element.getAttribute("data-slot"),
            text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
            right: rect.right,
            columnRight: columnRect.right,
            left: rect.left,
            columnLeft: columnRect.left,
          });
        }
      }
    }

    const clipped = [];
    for (const element of document.querySelectorAll(
      '[data-slot="hero-kpi-value-row"], [data-slot="hero-rate-flow"], [data-slot="hero-kpi-value"]',
    )) {
      if (element.scrollWidth > element.clientWidth + 1) {
        clipped.push({
          slot: element.getAttribute("data-slot"),
          text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        });
      }
    }

    return { columns, overlaps, spills, clipped };
  });
}

async function checkHeroLayout(prefix, page) {
  const hero = await heroGeometry(page);
  check(
    `${prefix}: hero KPI columns do not overlap`,
    hero.overlaps.length === 0,
    JSON.stringify(hero.overlaps),
  );
  check(
    `${prefix}: hero values stay inside their columns`,
    hero.spills.length === 0,
    JSON.stringify(hero.spills.slice(0, 3)),
  );
  check(
    `${prefix}: hero values are not clipped`,
    hero.clipped.length === 0,
    JSON.stringify(hero.clipped.slice(0, 3)),
  );
  return hero;
}

async function themeOf(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    return {
      classDark: root.classList.contains("dark"),
      dataTheme: root.getAttribute("data-theme"),
    };
  });
}

/* ------------------------------------------------------------------ */
/* 布局 / 四组截图                                                     */
/* ------------------------------------------------------------------ */

async function layoutScenario({ width, height, theme, prefix, fullStates }) {
  console.log(`[scenario] ${prefix} start`);
  const { context, page, consoleErrors } = await openPage({
    width,
    height,
    theme,
  });
  const themeInfo = await themeOf(page);
  check(
    `${prefix}: ${theme} theme applied`,
    theme === "dark" ? themeInfo.classDark : !themeInfo.classDark,
    JSON.stringify(themeInfo),
  );

  // HTTP 先到：首帧还没发，卡片必须是 HTTP 快照的值。
  await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
  await waitCardRate(page, "hk-1", "tx", rateText(HTTP_RATES["hk-1"].tx));
  await waitCardRate(page, "jp-1", "rx", rateText(HTTP_RATES["jp-1"].rx));
  await waitCardRate(page, "jp-1", "tx", rateText(HTTP_RATES["jp-1"].tx));
  check(
    `${prefix}: HTTP snapshot is shown before the first WS frame`,
    true,
  );
  check(
    `${prefix}: offline server never shows the HTTP rate`,
    (await cardRate(page, "de-1", "rx")) === "—",
  );

  await sendFrame(page, {
    type: "rates",
    seq: 1,
    at: NOW + 1,
    servers: Object.entries(FIRST_FRAME).map(([id, rate]) => ({
      id,
      rx_bps: rate.rx,
      tx_bps: rate.tx,
    })),
  });

  await waitCardRate(page, "hk-1", "rx", rateText(FIRST_FRAME["hk-1"].rx));
  await waitCardRate(page, "hk-1", "tx", rateText(FIRST_FRAME["hk-1"].tx));
  await waitCardRate(page, "jp-1", "rx", rateText(FIRST_FRAME["jp-1"].rx));
  await waitCardRate(page, "jp-1", "tx", rateText(FIRST_FRAME["jp-1"].tx));
  await waitHeroRate(
    page,
    "rx",
    heroRateText(FIRST_FRAME["hk-1"].rx + FIRST_FRAME["jp-1"].rx),
  );
  await waitHeroRate(
    page,
    "tx",
    heroRateText(FIRST_FRAME["hk-1"].tx + FIRST_FRAME["jp-1"].tx),
  );
  await waitStatus(page, "live");
  check(
    `${prefix}: first frame replaces rates for every online card`,
    true,
  );
  check(
    `${prefix}: offline server ignores its realtime row`,
    (await cardRate(page, "de-1", "rx")) === "—",
  );

  const firstOverflow = await layout(page);
  check(
    `${prefix}: no horizontal overflow after first frame`,
    noOverflow(firstOverflow, width),
    JSON.stringify(firstOverflow),
  );
  await shot(page, `${prefix}-first-frame`);

  if (fullStates) {
    // 只更新 hk-1：jp-1 的 DOM 文本不能变，且只允许速率单元格发生变更。
    await page.evaluate(() => {
      const card = document.querySelector('[data-server-id="hk-1"]');
      const watched = card.querySelector('[data-slot="server-cpu-meter"]');
      window.__rateMutationLog = [];
      const observe = (element, label) => {
        if (!element) return;
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            window.__rateMutationLog.push({
              label,
              type: record.type,
              text: (record.target.textContent ?? "").replace(/\s+/g, " ").trim(),
            });
          }
        });
        observer.observe(element, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        });
        window.__rateMutationObservers ??= [];
        window.__rateMutationObservers.push(observer);
      };
      observe(card.querySelector("h3"), "title");
      observe(watched, "cpu");
    });

    const jpBefore = await page
      .locator('[data-server-id="jp-1"]')
      .innerText();

    await sendFrame(page, {
      type: "rates",
      seq: 2,
      at: NOW + 2,
      servers: Object.entries(INCREMENT).map(([id, rate]) => ({
        id,
        rx_bps: rate.rx,
        tx_bps: rate.tx,
      })),
    });

    await waitCardRate(page, "hk-1", "rx", rateText(INCREMENT["hk-1"].rx));
    await waitCardRate(page, "hk-1", "tx", rateText(INCREMENT["hk-1"].tx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(INCREMENT["hk-1"].rx + FIRST_FRAME["jp-1"].rx),
    );
    await waitHeroRate(
      page,
      "tx",
      heroRateText(INCREMENT["hk-1"].tx + FIRST_FRAME["jp-1"].tx),
    );
    check(
      `${prefix}: incremental frame merges by id`,
      true,
    );
    check(
      `${prefix}: unrelated card DOM is untouched`,
      (await page.locator('[data-server-id="jp-1"]').innerText()) === jpBefore,
    );

    const mutations = await page.evaluate(() => {
      for (const observer of window.__rateMutationObservers ?? []) {
        observer.disconnect();
      }
      return window.__rateMutationLog ?? [];
    });
    check(
      `${prefix}: only rate cells mutated`,
      mutations.length === 0,
      JSON.stringify(mutations.slice(0, 5)),
    );
    check(
      `${prefix}: no extra HTTP request during WS updates`,
      statusRequests === 1,
      `statusRequests=${statusRequests}`,
    );
    await shot(page, `${prefix}-incremental`);

    // removed：jp-1 从实时 map 消失，卡片回到 HTTP 值。
    await sendFrame(page, {
      type: "removed",
      seq: 3,
      ids: ["jp-1"],
    });
    await waitCardRate(page, "jp-1", "rx", rateText(HTTP_RATES["jp-1"].rx));
    await waitCardRate(page, "jp-1", "tx", rateText(HTTP_RATES["jp-1"].tx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(INCREMENT["hk-1"].rx + HTTP_RATES["jp-1"].rx),
    );
    await waitHeroRate(
      page,
      "tx",
      heroRateText(INCREMENT["hk-1"].tx + HTTP_RATES["jp-1"].tx),
    );
    check(
      `${prefix}: removed id falls back to HTTP and leaves the Hero sum`,
      true,
    );
    await shot(page, `${prefix}-removed`);

    // 服务端断开：清空实时值 → 全部回退 HTTP；状态点变 fallback。
    // 先安排下一次握手失败，截图期间状态点不会被 1s 后的重连翻回 live。
    await page.evaluate(() => {
      window.__fakeRates.failNext();
      window.__fakeRates.drop();
    });
    await waitStatus(page, "fallback");
    await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
    await waitCardRate(page, "hk-1", "tx", rateText(HTTP_RATES["hk-1"].tx));
    await waitCardRate(page, "jp-1", "rx", rateText(HTTP_RATES["jp-1"].rx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(HTTP_RATES["hk-1"].rx + HTTP_RATES["jp-1"].rx),
    );
    await waitHeroRate(
      page,
      "tx",
      heroRateText(HTTP_RATES["hk-1"].tx + HTTP_RATES["jp-1"].tx),
    );
    check(
      `${prefix}: disconnect clears realtime rates and falls back to HTTP`,
      true,
    );
    await shot(page, `${prefix}-fallback`);

    const finalLayout = await layout(page);
    check(
      `${prefix}: no horizontal overflow after fallback`,
      noOverflow(finalLayout, width),
      JSON.stringify(finalLayout),
    );
  }

  check(
    `${prefix}: no console / page errors`,
    consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(" | "),
  );

  console.log(`[scenario] ${prefix} done, shots=${report.shots.length}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 主场景：重连退避 / 隐藏暂停 / 升级失败回退                            */
/* ------------------------------------------------------------------ */

async function runtimeScenario() {
  console.log("[scenario] runtime start");
  const { context, page, consoleErrors } = await openPage({
    width: 1440,
    height: 900,
    theme: "light",
  });
  const prefix = "1440-light";

  await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
  await sendFrame(page, {
    type: "rates",
    seq: 1,
    at: NOW + 1,
    servers: Object.entries(FIRST_FRAME).map(([id, rate]) => ({
      id,
      rx_bps: rate.rx,
      tx_bps: rate.tx,
    })),
  });
  await waitStatus(page, "live");
  await waitCardRate(page, "hk-1", "rx", rateText(FIRST_FRAME["hk-1"].rx));

  // --- 重连 1s / 2s 退避 --------------------------------------------
  const liveConnections = await page.evaluate(() =>
    window.__fakeRates.connections(),
  );
  await page.evaluate(() => window.__fakeRates.drop());
  await waitStatus(page, "fallback");
  await page.waitForFunction(
    (count) => window.__fakeRates.connections() > count,
    liveConnections,
    { timeout: 4_000 },
  );
  await waitStatus(page, "live");
  const reconnectState = await page.evaluate(() => ({
    connections: window.__fakeRates.connections(),
    log: window.__fakeRates.log.slice(),
  }));
  const plainDrop = [...reconnectState.log]
    .reverse()
    .find((entry) => entry.kind === "close" && entry.by === "server");
  const plainReconnect = [...reconnectState.log]
    .reverse()
    .find((entry) => entry.kind === "connect");
  const firstDelay = plainReconnect.at - plainDrop.at;
  check(
    `${prefix}: first reconnect waits ~1s`,
    firstDelay >= 700 && firstDelay <= 1_800,
    `delay=${Math.round(firstDelay)}ms`,
  );

  // 发一帧证明连接可用：退避计数归零，下一轮才能从 1s 重新开始。
  await sendFrame(page, {
    type: "rates",
    seq: 4,
    at: NOW + 4,
    servers: [
      {
        id: "hk-1",
        rx_bps: FIRST_FRAME["hk-1"].rx,
        tx_bps: FIRST_FRAME["hk-1"].tx,
      },
    ],
  });
  await waitCardRate(page, "hk-1", "rx", rateText(FIRST_FRAME["hk-1"].rx));

  // 连续失败：第 1 次握手失败在 1s 后；失败后第 2 次在 2s 后。
  const beforeFailure = await page.evaluate(() =>
    window.__fakeRates.connections(),
  );
  await page.evaluate(() => {
    window.__fakeRates.failNext();
    window.__fakeRates.drop();
  });
  await waitStatus(page, "fallback");
  await page.waitForFunction(
    (count) => window.__fakeRates.connections() > count,
    beforeFailure,
    { timeout: 4_000 },
  );
  const failedState = await page.evaluate(() => ({
    connections: window.__fakeRates.connections(),
    log: window.__fakeRates.log.slice(),
  }));
  const failureDrop = [...failedState.log]
    .reverse()
    .find((entry) => entry.kind === "close" && entry.by === "server");
  const failedConnect = [...failedState.log]
    .reverse()
    .find((entry) => entry.kind === "connect");
  const failedDelay = failedConnect.at - failureDrop.at;
  check(
    `${prefix}: first failed handshake is retried after ~1s`,
    failedDelay >= 700 && failedDelay <= 1_800,
    `delay=${Math.round(failedDelay)}ms`,
  );

  // 失败后 2s 内不能再连：1.2s 时连接数应保持不变。
  await page.waitForTimeout(1_200);
  const survived = await page.evaluate(
    (count) => window.__fakeRates.connections() === count,
    failedState.connections,
  );
  check(`${prefix}: backoff does not reconnect early`, survived);

  await page.waitForFunction(
    (count) => window.__fakeRates.connections() > count,
    failedState.connections,
    { timeout: 4_000 },
  );
  const secondConnectState = await page.evaluate(() => ({
    log: window.__fakeRates.log.slice(),
  }));
  const secondReconnect = [...secondConnectState.log]
    .reverse()
    .find((entry) => entry.kind === "connect");
  const secondDelay = secondReconnect.at - failedConnect.at;
  check(
    `${prefix}: second consecutive failure waits ~2s`,
    secondDelay >= 1_600 && secondDelay <= 3_000,
    `delay=${Math.round(secondDelay)}ms`,
  );
  await waitStatus(page, "live");
  await sendFrame(page, {
    type: "rates",
    seq: 5,
    at: NOW + 5,
    servers: [
      {
        id: "hk-1",
        rx_bps: FIRST_FRAME["hk-1"].rx,
        tx_bps: FIRST_FRAME["hk-1"].tx,
      },
    ],
  });
  await waitCardRate(page, "hk-1", "rx", rateText(FIRST_FRAME["hk-1"].rx));
  check(
    `${prefix}: WS frames alone caused no HTTP refetch`,
    statusRequests === 1,
    `statusRequests=${statusRequests}`,
  );

  // --- 页面隐藏：暂停 + 不重连；恢复可见：立即重连 --------------------
  const beforeHidden = await page.evaluate(() => ({
    connections: window.__fakeRates.connections(),
  }));
  await page.evaluate(() => window.__fakeRates.setHidden(true));
  await waitStatus(page, "paused");
  await page.waitForTimeout(1_300);
  const hiddenStable = await page.evaluate(
    (count) => window.__fakeRates.connections() === count,
    beforeHidden.connections,
  );
  check(`${prefix}: hidden page pauses and does not reconnect`, hiddenStable);
  check(
    `${prefix}: hidden page does not poll either`,
    statusRequests === 1,
    `statusRequests=${statusRequests}`,
  );

  await page.evaluate(() => {
    window.__fakeRates.setHidden(false);
    window.__fakeRates.dropLocalOverride();
  });
  await waitStatus(page, "live");
  await page.waitForFunction(
    (count) => window.__fakeRates.connections() > count,
    beforeHidden.connections,
    { timeout: 3_000 },
  );
  check(`${prefix}: visible page reconnects immediately`, true);
  // `useRefetchWhenVisible` 在恢复可见时补拉一次，这是既有行为，不是风暴。
  await page.waitForTimeout(400);
  check(
    `${prefix}: visibility resume refetches exactly once`,
    statusRequests === 2,
    `statusRequests=${statusRequests}`,
  );

  // --- 升级失败（503 同路径）：不打断页面，继续 HTTP -------------------
  const beforeFail = await page.evaluate(() => ({
    connections: window.__fakeRates.connections(),
  }));
  await page.evaluate(() => {
    window.__fakeRates.failNext();
    window.__fakeRates.drop();
  });
  await waitStatus(page, "fallback");
  await page.waitForFunction(
    (count) => window.__fakeRates.connections() > count,
    beforeFail.connections,
    { timeout: 4_000 },
  );
  await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
  await waitCardRate(page, "hk-1", "tx", rateText(HTTP_RATES["hk-1"].tx));
  await waitCardRate(page, "jp-1", "rx", rateText(HTTP_RATES["jp-1"].rx));
  await waitCardRate(page, "jp-1", "tx", rateText(HTTP_RATES["jp-1"].tx));
  await waitHeroRate(
    page,
    "rx",
    heroRateText(HTTP_RATES["hk-1"].rx + HTTP_RATES["jp-1"].rx),
  );
  await waitHeroRate(
    page,
    "tx",
    heroRateText(HTTP_RATES["hk-1"].tx + HTTP_RATES["jp-1"].tx),
  );
  await waitStatus(page, "fallback");
  check(
    `${prefix}: rejected upgrade falls back to HTTP without breaking the page`,
    true,
  );
  await shot(page, "1440-light-ws-unavailable");

  check(
    `${prefix}: HTTP polling was not hammered by reconnects`,
    statusRequests === 2,
    `statusRequests=${statusRequests}`,
  );
  check(
    `${prefix}: no console / page errors after reconnect + failure`,
    consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(" | "),
  );

  console.log("[scenario] runtime done");
  await context.close();
}


/* ------------------------------------------------------------------ */
/* 隐藏 15s → 恢复：HTTP 先刷新、WS 首帧未到                              */
/* ------------------------------------------------------------------ */

// 恢复后、WS 首帧前的 HTTP 快照：与隐藏前的实时值、隐藏前的 HTTP 值都不同，
// 一眼就能看出页面显示的是哪一组。
const RESUME_HTTP_RATES = {
  "hk-1": { rx: 4_200_000, tx: 610_000 },
  "jp-1": { rx: 2_100_000, tx: 320_000 },
  "de-1": { rx: 900_000, tx: 120_000 },
};

// 隐藏前的实时值（WS 首帧）。
const PRE_HIDDEN_FRAME = {
  "hk-1": { rx: 2_500_000, tx: 512_000 },
  "jp-1": { rx: 1_200_000, tx: 300_000 },
};

// 恢复后的 WS 首帧：必须整体替换，不能合并。
const RESUME_FIRST_FRAME = {
  "hk-1": { rx: 7_300_000, tx: 880_000 },
  "jp-1": { rx: 3_100_000, tx: 410_000 },
};

async function resumeScenario() {
  console.log("[scenario] resume start");
  const prefix = "1440-light";
  try {
    const { context, page, consoleErrors } = await openPage({
      width: 1440,
      height: 900,
      theme: "light",
    });

    await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
    await sendFrame(page, {
      type: "rates",
      seq: 1,
      at: NOW + 1,
      servers: Object.entries(PRE_HIDDEN_FRAME).map(([id, rate]) => ({
        id,
        rx_bps: rate.rx,
        tx_bps: rate.tx,
      })),
    });
    await waitStatus(page, "live");
    await waitCardRate(page, "hk-1", "rx", rateText(PRE_HIDDEN_FRAME["hk-1"].rx));
    await waitCardRate(page, "hk-1", "tx", rateText(PRE_HIDDEN_FRAME["hk-1"].tx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(PRE_HIDDEN_FRAME["hk-1"].rx + PRE_HIDDEN_FRAME["jp-1"].rx),
    );
    check(`${prefix}: pre-hidden realtime values are on screen`, true);
    await shot(page, "1440-light-hidden-before");

    const beforeHidden = await page.evaluate(() => ({
      connections: window.__fakeRates.connections(),
    }));
    const requestsBeforeHidden = statusRequests;

    // --- 隐藏 15s ------------------------------------------------------
    await page.evaluate(() => window.__fakeRates.setHidden(true));
    await waitStatus(page, "paused");
    // 隐藏与断线同一条路径：立即清空实时 map，卡片回退隐藏前最后一次 HTTP。
    await waitCardRate(page, "hk-1", "rx", rateText(HTTP_RATES["hk-1"].rx));
    await waitCardRate(page, "jp-1", "rx", rateText(HTTP_RATES["jp-1"].rx));
    check(
      `${prefix}: hiding clears realtime values and falls back to HTTP`,
      true,
    );

    // 隐藏期间 HTTP 轮询停掉；页面在这 15 秒里没有新连接、没有新请求。
    activeHttpRates = RESUME_HTTP_RATES;
    await page.waitForTimeout(15_000);

    const hiddenState = await page.evaluate(
      (count) => ({
        connections: window.__fakeRates.connections(),
        sameCount: window.__fakeRates.connections() === count,
      }),
      beforeHidden.connections,
    );
    check(
      `${prefix}: 15s hidden pauses reconnects`,
      hiddenState.sameCount,
      JSON.stringify(hiddenState),
    );
    check(
      `${prefix}: 15s hidden pauses HTTP polling`,
      statusRequests === requestsBeforeHidden,
      `before=${requestsBeforeHidden} after=${statusRequests}`,
    );

    // --- 恢复可见：让重连握手持续失败，保证「HTTP 已刷新但 WS 未连上」 ---
    await page.evaluate(() => {
      window.__fakeRates.failAll(true);
      window.__fakeRates.setHidden(false);
      window.__fakeRates.dropLocalOverride();
    });

    // 恢复可见会立即补拉一次 HTTP：新快照必须先出现。
    await waitCardRate(page, "hk-1", "rx", rateText(RESUME_HTTP_RATES["hk-1"].rx));
    await waitCardRate(page, "hk-1", "tx", rateText(RESUME_HTTP_RATES["hk-1"].tx));
    await waitCardRate(page, "jp-1", "rx", rateText(RESUME_HTTP_RATES["jp-1"].rx));
    await waitCardRate(page, "jp-1", "tx", rateText(RESUME_HTTP_RATES["jp-1"].tx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(RESUME_HTTP_RATES["hk-1"].rx + RESUME_HTTP_RATES["jp-1"].rx),
    );
    await waitHeroRate(
      page,
      "tx",
      heroRateText(RESUME_HTTP_RATES["hk-1"].tx + RESUME_HTTP_RATES["jp-1"].tx),
    );

    check(
      `${prefix}: resume refetches HTTP exactly once`,
      statusRequests === requestsBeforeHidden + 1,
      `before=${requestsBeforeHidden} after=${statusRequests}`,
    );
    check(
      `${prefix}: before the new first frame the card shows the fresh HTTP value`,
      (await cardRate(page, "hk-1", "rx")) ===
        rateText(RESUME_HTTP_RATES["hk-1"].rx),
    );
    check(
      `${prefix}: pre-hidden realtime value did not survive the resume`,
      (await cardRate(page, "hk-1", "rx")) !==
        rateText(PRE_HIDDEN_FRAME["hk-1"].rx) &&
        (await cardRate(page, "jp-1", "rx")) !==
          rateText(PRE_HIDDEN_FRAME["jp-1"].rx),
    );
    check(
      `${prefix}: HTTP value is shown while the WS is still disconnected`,
      (await page.evaluate(() => window.__fakeRates.open().length)) === 0,
    );
    await shot(page, "1440-light-resume-before-first-frame");

    // --- 首帧到达：全量替换，Hero 切到实时值 ---------------------------
    await page.evaluate(() => window.__fakeRates.failAll(false));
    await page.waitForFunction(
      () => (window.__fakeRates?.open().length ?? 0) > 0,
      null,
      { timeout: 8_000 },
    );
    await sendFrame(page, {
      type: "rates",
      seq: 2,
      at: NOW + 20,
      servers: Object.entries(RESUME_FIRST_FRAME).map(([id, rate]) => ({
        id,
        rx_bps: rate.rx,
        tx_bps: rate.tx,
      })),
    });
    await waitCardRate(page, "hk-1", "rx", rateText(RESUME_FIRST_FRAME["hk-1"].rx));
    await waitCardRate(page, "hk-1", "tx", rateText(RESUME_FIRST_FRAME["hk-1"].tx));
    await waitCardRate(page, "jp-1", "rx", rateText(RESUME_FIRST_FRAME["jp-1"].rx));
    await waitHeroRate(
      page,
      "rx",
      heroRateText(RESUME_FIRST_FRAME["hk-1"].rx + RESUME_FIRST_FRAME["jp-1"].rx),
    );
    await waitHeroRate(
      page,
      "tx",
      heroRateText(RESUME_FIRST_FRAME["hk-1"].tx + RESUME_FIRST_FRAME["jp-1"].tx),
    );
    check(
      `${prefix}: first frame after resume replaces the HTTP display`,
      true,
    );
    await shot(page, "1440-light-resume-first-frame");

    check(
      `${prefix}: resume scenario has no console / page errors`,
      consoleErrors.length === 0,
      consoleErrors.slice(0, 3).join(" | "),
    );

    const finalLayout = await layout(page);
    check(
      `${prefix}: no horizontal overflow after resume`,
      noOverflow(finalLayout, 1440),
      JSON.stringify(finalLayout),
    );
    await checkHeroLayout(prefix, page);
    console.log("[scenario] resume done");
    await context.close();
  } finally {
    activeHttpRates = HTTP_RATES;
  }
}

/* ------------------------------------------------------------------ */
/* 极端值：1e308 必须被丢弃，合法上限仍能正常排版                        */
/* ------------------------------------------------------------------ */

const EXTREME_HTTP_RATES = {
  // HTTP 里的脏值同样不能借「回退」进入 Hero。
  "hk-1": { rx: 1e308, tx: 34_000 },
  "jp-1": { rx: 780_000, tx: 91_000 },
  "de-1": { rx: 900_000, tx: 120_000 },
};

async function extremeScenario({ width, height, theme, prefix }) {
  console.log(`[scenario] extreme ${prefix} start`);
  activeHttpRates = EXTREME_HTTP_RATES;
  try {
    const { context, page, consoleErrors } = await openPage({
      width,
      height,
      theme,
    });

    // HTTP 的 1e308 被丢弃：hk-1 的下行显示 —，上行仍是正常读数。
    await waitCardRate(page, "hk-1", "rx", "—");
    await waitCardRate(page, "hk-1", "tx", rateText(34_000));
    await waitCardRate(page, "jp-1", "rx", rateText(780_000));
    await waitHeroRate(page, "rx", heroRateText(780_000));
    await waitHeroRate(page, "tx", heroRateText(34_000 + 91_000));
    check(
      `${prefix}: extreme HTTP rate is dropped, not rendered`,
      (await cardRate(page, "hk-1", "rx")) === "—",
    );

    const textOfRates = async () =>
      page.evaluate(() =>
        [
          ...document.querySelectorAll("[data-hero-card], [data-server-id]"),
        ]
          .map((element) => element.textContent ?? "")
          .join(" "),
      );
    const initialText = await textOfRates();
    check(
      `${prefix}: no scientific-notation / PB/s values in the initial render`,
      !/[0-9]e\+\d/i.test(initialText) && !initialText.includes("PB/s"),
      initialText.slice(0, 200),
    );

    const initialLayout = await layout(page);
    check(
      `${prefix}: no horizontal overflow with extreme HTTP value`,
      noOverflow(initialLayout, width),
      JSON.stringify(initialLayout),
    );
    await checkHeroLayout(prefix, page);
    await shot(page, `${prefix}-extreme-http-dropped`);

    // WS 里的 1e308：解析层整行丢弃，卡片 / Hero 保持 HTTP 值。
    await sendFrame(page, {
      type: "rates",
      seq: 90,
      at: NOW + 30,
      servers: [
        { id: "hk-1", rx_bps: 1e308, tx_bps: 1e308 },
        { id: "jp-1", rx_bps: 1e308, tx_bps: 1e308 },
      ],
    });
    await page.waitForTimeout(150);
    await waitCardRate(page, "hk-1", "rx", "—");
    await waitHeroRate(page, "rx", heroRateText(780_000));
    const afterExtreme = await textOfRates();
    check(
      `${prefix}: WS 1e308 frame is discarded by the parser`,
      !/[0-9]e\+\d/i.test(afterExtreme) && !afterExtreme.includes("PB/s"),
      afterExtreme.slice(0, 200),
    );
    check(
      `${prefix}: WS extreme frame does not change the HTTP display`,
      (await cardRate(page, "hk-1", "rx")) === "—" &&
        (await cardRate(page, "jp-1", "rx")) === rateText(780_000),
    );

    // 合法上限（1 Tbps）仍应正常显示，且不挤压布局。
    await sendFrame(page, {
      type: "rates",
      seq: 91,
      at: NOW + 31,
      servers: [
        { id: "hk-1", rx_bps: MAX_RATE_BPS, tx_bps: MAX_RATE_BPS },
        { id: "jp-1", rx_bps: MAX_RATE_BPS, tx_bps: MAX_RATE_BPS },
      ],
    });
    await waitCardRate(page, "hk-1", "rx", rateText(MAX_RATE_BPS));
    await waitHeroRate(page, "rx", heroRateText(2 * MAX_RATE_BPS));
    const maxLayout = await layout(page);
    check(
      `${prefix}: plausible max rate does not overflow`,
      noOverflow(maxLayout, width),
      JSON.stringify(maxLayout),
    );
    await checkHeroLayout(prefix, page);
    await shot(page, `${prefix}-extreme-max`);

    check(
      `${prefix}: extreme scenario has no console / page errors`,
      consoleErrors.length === 0,
      consoleErrors.slice(0, 3).join(" | "),
    );
    console.log(`[scenario] extreme ${prefix} done`);
    await context.close();
  } finally {
    activeHttpRates = HTTP_RATES;
  }
}

/* ------------------------------------------------------------------ */
/* 运行                                                                */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: HEADLESS,
  args: ["--hide-scrollbars"],
});

try {
  await layoutScenario({
    width: 1440,
    height: 900,
    theme: "light",
    prefix: "1440-light",
    fullStates: true,
  });
  await layoutScenario({
    width: 1440,
    height: 900,
    theme: "dark",
    prefix: "1440-dark",
    fullStates: true,
  });
  await layoutScenario({
    width: 390,
    height: 844,
    theme: "light",
    prefix: "390-light",
    fullStates: true,
  });
  await layoutScenario({
    width: 390,
    height: 844,
    theme: "dark",
    prefix: "390-dark",
    fullStates: true,
  });
  await runtimeScenario();
  await resumeScenario();
  await extremeScenario({
    width: 1440,
    height: 900,
    theme: "light",
    prefix: "1440-light",
  });
  await extremeScenario({
    width: 390,
    height: 844,
    theme: "light",
    prefix: "390-light",
  });
} finally {
  await browser.close();
  staticServer.closeAllConnections?.();
  staticServer.close();
}

report.metrics.statusRequests = statusRequests;
writeFileSync(
  path.resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failed = report.checks.filter((entry) => !entry.ok);
console.log(`screenshots: ${report.shots.length} → ${OUT}`);
console.log(
  `checks: ${report.checks.length - failed.length}/${report.checks.length} passed`,
);
if (failed.length > 0) {
  for (const entry of failed) console.error(`FAIL ${entry.name}: ${entry.detail}`);
  console.error(`frames: ${JSON.stringify(report.frames.slice(0, 3))}`);
  process.exitCode = 1;
}
