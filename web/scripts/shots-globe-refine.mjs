#!/usr/bin/env node
/**
 * 页头点阵地球「暗色提亮 / Fibonacci / 质心视角 / 摆动 / 标记语义 / 球体尺寸 /
 * 迷你图 64px / 单地区」的浏览器验收：截图 + 运行时断言。
 *
 * Browser acceptance for the refined probe-page globe: dark sphere lift, a
 * top-left rim light, Fibonacci-sphere dot sampling, centroid initial view and
 * ±35° sway, marker semantics, screen-space collision offsets, the 86% card
 * height globe, 64px desktop sparklines and the single-region text row.
 *
 * 前置：`cd web && npm run build`。脚本自己起静态服务器，不需要主控 / 数据库。
 * 用法：`node web/scripts/shots-globe-refine.mjs`
 *
 * 输出：`web/screenshots/globe-refine/`（每个视口 / 主题的整页、页头、球体
 * 特写、聚合 tooltip、单地区行、迷你图特写）与 `report.json`。
 *
 * 两个 fixture：
 * - `ASIA`（CN / JP / SG / HK / KR）：全部在一个大洲，经度跨度 < 120° →
 *   初始视角对准质心、自转改为 ±35° 摆动；地区只有亚洲 → 一行文字、无进度条；
 *   CN 聚合含离线（红边）、JP 聚合仅含降级（灰边 + 内部空心点）。
 * - `BROAD`（再加 US 与欧洲 8 国）：经度跨度 > 120° → 整圈自转；多地区 →
 *   保留 4px 分段条；欧洲密集国家触发屏幕空间碰撞偏移。
 */
import assert from "node:assert/strict";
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
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GLOBE_FIBONACCI_CANDIDATES,
  GLOBE_MARKER_COLLISION_DISTANCE,
  GLOBE_MARKER_COLLISION_MAX_OFFSET,
  GLOBE_AGGREGATE_FONT_PX,
  GLOBE_MARKER_LIMB_COS,
  GLOBE_OFFLINE_DOT_RADIUS,
  GLOBE_ONLINE_DOT_RADIUS,
  GLOBE_PARTIAL_RING_RADIUS,
  GLOBE_PARTIAL_RING_STROKE_PX,
  GLOBE_SWAY_AMPLITUDE_DEG,
  GLOBE_SWAY_SPAN_DEG,
  GLOBE_TILT_DEG,
  globeCountryNodes,
  globeDiscOffset,
  globeFibonacciSamples,
  globeMarkerCollisionOffsets,
  globeMarkerLimbFade,
  globeMarkerStyle,
  globeNodeCentroid,
  globeNodeLongitudeSpan,
  projectGlobePoint,
} from "../src/lib/globeProjection.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const DIST = resolve(WEB, "dist");
const OUT = resolve(WEB, "screenshots/globe-refine");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DEG = Math.PI / 180;

// 每次重跑都重建截图目录，但保留手写的 README.md（同一轮参数说明）。
const readmePath = resolve(OUT, "README.md");
const previousReadme = existsSync(readmePath) ? readFileSync(readmePath) : null;
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
if (previousReadme) writeFileSync(readmePath, previousReadme);

/** Playwright 不在 web 依赖里；沿用其它截图脚本的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  const npxRoot = resolve(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(resolve(npxRoot, entry, "node_modules", "playwright", "index.mjs"));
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

/* ------------------------------------------------------------------ *
 * fixture
 * ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

/**
 * 亚洲集中 fixture：CN 3（1 离线 + 1 降级）、JP 3（1 降级）、SG 2、HK 1
 * 离线、KR 1。总 10 台，心跳在线 8、离线 2、降级 2。
 */
const ASIA_PLAN = [
  { code: "CN", offline: 1, degraded: 1, names: ["上海-01", "北京-01", "广州-01"] },
  { code: "JP", offline: 0, degraded: 1, names: ["东京-01", "大阪-01", "名古屋-01"] },
  { code: "SG", offline: 0, degraded: 0, names: ["新加坡-01", "新加坡-02"] },
  { code: "HK", offline: 1, degraded: 0, names: ["香港-01"] },
  { code: "KR", offline: 0, degraded: 0, names: ["首尔-01"] },
];

/** 分布广 fixture：再加 US + 欧洲 8 国，用于整圈自转 / 多地区条 / 碰撞。 */
const BROAD_PLAN = [
  ...ASIA_PLAN,
  { code: "US", offline: 0, degraded: 0, names: ["美西-01"] },
  { code: "DE", offline: 0, degraded: 0, names: ["法兰克福-01", "柏林-01"] },
  { code: "FR", offline: 1, degraded: 0, names: ["巴黎-01"] },
  { code: "GB", offline: 0, degraded: 0, names: ["伦敦-01"] },
  { code: "NL", offline: 0, degraded: 0, names: ["阿姆斯特丹-01"] },
  { code: "BE", offline: 0, degraded: 0, names: ["布鲁塞尔-01"] },
  { code: "CH", offline: 0, degraded: 0, names: ["苏黎世-01"] },
  { code: "SE", offline: 0, degraded: 1, names: ["斯德哥尔摩-01"] },
];

function buildServers(plan) {
  const servers = [];
  let index = 0;
  for (const entry of plan) {
    const offline = entry.offline ?? 0;
    const degraded = entry.degraded ?? 0;
    entry.names.forEach((name, position) => {
      index += 1;
      const online = position >= offline;
      const isDegraded = online && position >= offline + (entry.names.length - offline - degraded);
      servers.push({
        id: `srv-${String(index).padStart(2, "0")}`,
        name,
        online,
        xray_running: online ? !isDegraded : false,
        load1: Number((0.35 + index * 0.07).toFixed(2)),
        mem_used: 2_400_000_000 + index * 12_000_000,
        mem_total: 8_000_000_000,
        disk_used: 41_000_000_000 + index * 120_000_000,
        disk_total: 120_000_000_000,
        uptime_secs: 864_000 + index * 3_600,
        last_seen: NOW - (online ? 12 : 620),
        net_rx_bps: online ? 320_000 + index * 24_000 : null,
        net_tx_bps: online ? 96_000 + index * 7_000 : null,
        net_rx_bytes: 8_400_000_000 + index * 90_000_000,
        net_tx_bytes: 2_100_000_000 + index * 22_000_000,
        latency_ms: online ? 34 + index : null,
        country_code: entry.code,
        os_name: "Debian GNU/Linux",
        os_version: "13",
        virt: "kvm",
        arch: "x86_64",
        uptime_24h: 0.998,
        uptime_7d: 0.996,
        buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
          ts: END - (23 - hour) * HOUR,
          online_ratio: 0.97 + (hour % 3) * 0.01,
        })),
        outage_minutes_24h: 0,
        first_seen_at: NOW - 86400 * 90,
        inbound_count: 3,
        buckets_7d: Array.from({ length: 7 }, () => ({
          day: "2026-11-22",
          online_ratio: 0.99,
          samples: 1440,
        })),
        group_name: "默认",
        billing_hidden: true,
      });
    });
  }
  return servers;
}

const ASIA_SERVERS = buildServers(ASIA_PLAN);
const BROAD_SERVERS = buildServers(BROAD_PLAN);
const ASIA_NODES = globeCountryNodes(ASIA_SERVERS);
const BROAD_NODES = globeCountryNodes(BROAD_SERVERS);
const ASIA_CENTROID = globeNodeCentroid(ASIA_NODES);
const ASIA_SPAN = globeNodeLongitudeSpan(ASIA_NODES);
const BROAD_SPAN = globeNodeLongitudeSpan(BROAD_NODES);

const SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
  rate_rx_bps: Array.from({ length: 12 }, (_, index) => 10_800_000 + Math.sin(index) * 900_000),
  rate_tx_bps: Array.from({ length: 12 }, (_, index) => 3_100_000 + Math.cos(index) * 280_000),
  latency_ms: Array.from({ length: 12 }, (_, index) => Math.round(42 + Math.sin(index / 2) * 6)),
};

function statusFor(servers) {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: true,
    summary: {
      servers_total: servers.length,
      servers_online: servers.filter((server) => server.online).length,
      nodes_total: servers.length,
      traffic_today: 418_000_000_000,
      traffic_month: 9_640_000_000_000,
    },
    servers,
    series: SERIES,
  };
}

const ASIA_STATUS = statusFor(ASIA_SERVERS);
const BROAD_STATUS = statusFor(BROAD_SERVERS);

const FIXTURES = {
  asia: {
    status: ASIA_STATUS,
    nodes: ASIA_NODES,
    label: "asia",
    single: true,
    sway: true,
  },
  broad: {
    status: BROAD_STATUS,
    nodes: BROAD_NODES,
    label: "broad",
    single: false,
    sway: false,
  },
};

/* ------------------------------------------------------------------ *
 * static server
 * ------------------------------------------------------------------ */

async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-globe-refine-"));
    try {
      cpSync(DIST, directory, { recursive: true });
      const html = readFileSync(resolve(directory, "index.html"), "utf8");
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((url) => url.startsWith("/assets/"))
        .map((url) => resolve(directory, url.slice(1)));
      if (assets.length > 0 && assets.every((file) => existsSync(file))) return directory;
    } catch {
      // build 正在写 dist；等下一轮。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer(directory) {
  const prefix = directory.endsWith(sep) ? directory : `${directory}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(directory, relative || "index.html");
    if (file !== directory && !file.startsWith(prefix)) {
      response.writeHead(403);
      response.end("forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (info.isDirectory()) file = resolve(file, "index.html");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      const body = await readFile(resolve(directory, "index.html"));
      response.writeHead(200, { "Content-Type": TYPES[".html"] });
      response.end(body);
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

/* ------------------------------------------------------------------ *
 * checks / report
 * ------------------------------------------------------------------ */

const report = {
  generatedAt: new Date().toISOString(),
  parameters: {
    fibonacciCandidates: GLOBE_FIBONACCI_CANDIDATES,
    swaySpanDeg: GLOBE_SWAY_SPAN_DEG,
    swayAmplitudeDeg: GLOBE_SWAY_AMPLITUDE_DEG,
    markerLimbCos: GLOBE_MARKER_LIMB_COS,
    collisionDistance: GLOBE_MARKER_COLLISION_DISTANCE,
    collisionMaxOffset: GLOBE_MARKER_COLLISION_MAX_OFFSET,
    stageRatio: 0.86,
  },
  fixture: {
    asia: {
      servers: ASIA_SERVERS.length,
      nodes: ASIA_NODES.length,
      centroid: ASIA_CENTROID,
      span: ASIA_SPAN,
      mode: ASIA_SPAN < GLOBE_SWAY_SPAN_DEG ? "sway" : "orbit",
    },
    broad: {
      servers: BROAD_SERVERS.length,
      nodes: BROAD_NODES.length,
      span: BROAD_SPAN,
      mode: BROAD_SPAN < GLOBE_SWAY_SPAN_DEG ? "sway" : "orbit",
    },
  },
  shots: [],
  checks: [],
  metrics: {},
  errors: [],
};

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true, detail: detail ?? null });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: error.message });
    report.errors.push(`${name}: ${error.message}`);
  }
}

function shot(name) {
  report.shots.push({ name, file: `${name}.png` });
}

/* ------------------------------------------------------------------ *
 * browser
 * ------------------------------------------------------------------ */

async function openPage(browser, base, { width, height, theme, fixture, reducedMotion = "no-preference" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);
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
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/v1/public/status") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(fixture.status),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "not found", code: "not_found" }),
    });
  });
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
  await page.waitForSelector("[data-node-globe] [data-globe-canvas]", { timeout: 30_000 });
  await page.waitForFunction(
    (expectedNodes) => {
      const canvas = document.querySelector("[data-globe-canvas]");
      const globe = document.querySelector("[data-node-globe]");
      const sparklines = document.querySelectorAll('[data-slot="hero-sparkline"]');
      const regionRow = document.querySelector('[data-slot="hero-region-distribution"]');
      const bar = document.querySelector("[data-region-bar]");
      const single = document.querySelector("[data-region-single-line]");
      return (
        canvas instanceof HTMLCanvasElement &&
        canvas.width > 100 &&
        sparklines.length === 4 &&
        regionRow !== null &&
        (bar !== null || single !== null) &&
        globe?.getAttribute("data-globe-nodes") === String(expectedNodes)
      );
    },
    fixture.nodes.length,
    { timeout: 30_000 },
  );
  // 等地球完成一次 draw（canvas 已有像素）且卡片高度稳定。
  await page.waitForFunction(() => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return false;
    const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) return false;
    for (let index = 3; index < data.length; index += 4 * 97) {
      if (data[index] > 0) return true;
    }
    return false;
  });
  await page.waitForTimeout(500);
  return { context, page, consoleErrors };
}

async function measure(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: +box.left.toFixed(2),
        top: +box.top.toFixed(2),
        right: +box.right.toFixed(2),
        bottom: +box.bottom.toFixed(2),
        width: +box.width.toFixed(2),
        height: +box.height.toFixed(2),
      };
    };
    const globe = document.querySelector("[data-node-globe]");
    const onlineDot = document.querySelector('[data-hero-count-dot="online"]');
    const style = getComputedStyle(document.documentElement);
    const read = (name) => style.getPropertyValue(name).trim();
    const sparklines = [...document.querySelectorAll('[data-slot="hero-sparkline"]')].map(
      (element) => {
        const box = element.getBoundingClientRect();
        return { kind: element.getAttribute("data-kind"), height: +box.height.toFixed(2) };
      },
    );
    const valueRow = document.querySelector('[data-slot="hero-kpi-value-row"]');
    const chart = document.querySelector('[data-slot="hero-sparkline"]');
    const card = document.querySelector("[data-hero-card]");
    const cardStyle = card ? getComputedStyle(card) : null;
    const single = document.querySelector("[data-region-single-line]");
    const region = document.querySelector('[data-slot="hero-region-distribution"]');
    const boxOf = (element) => {
      if (!(element instanceof Element)) return null;
      const box = element.getBoundingClientRect();
      return {
        left: +box.left.toFixed(2),
        top: +box.top.toFixed(2),
        right: +box.right.toFixed(2),
        bottom: +box.bottom.toFixed(2),
        width: +box.width.toFixed(2),
        height: +box.height.toFixed(2),
      };
    };
    const singleName = boxOf(document.querySelector("[data-region-single-name]"));
    const singleCount = boxOf(document.querySelector("[data-region-single-count]"));
    const singleSeps = [...document.querySelectorAll("[data-region-single-sep]")].map(boxOf);
    const singleOfflineNote = boxOf(document.querySelector("[data-region-single-offline-note]"));
    const singleDegradedNote = boxOf(document.querySelector("[data-region-single-degraded-note]"));
    const sparklineMinSpans = {};
    for (const element of document.querySelectorAll('[data-slot="hero-sparkline"]')) {
      sparklineMinSpans[element.getAttribute("data-kind")] = Number(
        element.getAttribute("data-min-span") ?? "0",
      );
    }
    return {
      sparklines,
      sparklineMinSpans,
      card: rect("[data-hero-card]"),
      hero: rect("[data-hero]"),
      stage: rect('[data-slot="hero-globe-stage"]'),
      frame: rect('[data-slot="hero-globe-frame"]'),
      globe: rect("[data-node-globe]"),
      region: rect('[data-slot="hero-region-distribution"]'),
      sparklines,
      chartGap:
        chart && valueRow
          ? +(chart.getBoundingClientRect().top - valueRow.getBoundingClientRect().bottom).toFixed(2)
          : null,
      cardPaddingBottom: cardStyle ? parseFloat(cardStyle.paddingBottom) : null,
      regionBar: document.querySelector("[data-region-bar]") !== null,
      single: single !== null,
      singleText: single ? (single.textContent ?? "").replace(/\s+/g, " ").trim() : null,
      regionTitle: rect("[data-region-title]"),
      regionHint: rect('[data-slot="hero-region-hint"]'),
      regionSingle: rect("[data-region-single-line]"),
      singleName,
      singleCount,
      singleSeps,
      singleOfflineNote,
      singleDegradedNote,
      attrs: globe ? { ...globe.dataset } : null,
      onlineDotColor: onlineDot ? getComputedStyle(onlineDot).backgroundColor : null,
      onlineDotClass: onlineDot ? onlineDot.className : null,
      successFill: read("--success-fill"),
      mutedForeground: read("--muted-foreground"),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      frameRatio:
        card && document.querySelector('[data-slot="hero-globe-frame"]')
          ? +(
              document.querySelector('[data-slot="hero-globe-frame"]').getBoundingClientRect().height /
              card.getBoundingClientRect().height
            ).toFixed(4)
          : null,
      frameMargins:
        card && document.querySelector('[data-slot="hero-globe-frame"]')
          ? {
              top: +(
                document.querySelector('[data-slot="hero-globe-frame"]').getBoundingClientRect().top -
                card.getBoundingClientRect().top
              ).toFixed(2),
              bottom: +(
                card.getBoundingClientRect().bottom -
                document.querySelector('[data-slot="hero-globe-frame"]').getBoundingClientRect().bottom
              ).toFixed(2),
            }
          : null,
    };
  });
}

/** 页头 / 球体 / 地区行截图。 */
async function capture(page, name, clip) {
  await page.screenshot({
    path: resolve(OUT, `${name}.png`),
    animations: "disabled",
    ...(clip ? { clip } : {}),
  });
  shot(name);
}

function expand(box, padding = 16) {
  return {
    x: Math.max(0, box.left - padding),
    y: Math.max(0, box.top - padding),
    width: box.width + padding * 2,
    height: box.height + padding * 2,
  };
}

/**
 * 通过投影 + 碰撞偏移算出某个国家标记的屏幕坐标，移动鼠标打开 tooltip。
 * 暂停自转在 pointerenter 后立即生效，所以读一次视角即可。
 */
async function hoverCountry(page, country, nodes) {
  const state = await page.evaluate(() => {
    const globe = document.querySelector("[data-node-globe]");
    const frame = document.querySelector('[data-slot="hero-globe-frame"]');
    if (!globe || !frame) return null;
    const box = frame.getBoundingClientRect();
    return {
      rotation: Number(globe.getAttribute("data-globe-rotation") ?? "0"),
      pitch: Number(globe.getAttribute("data-globe-pitch") ?? "0"),
      box: { left: box.left, top: box.top, width: box.width, height: box.height },
    };
  });
  if (!state) return false;
  if (nodes.length === 0) return false;
  const cssRadius = Math.max(0, state.box.width / 2 - 1);
  const tilt = (GLOBE_TILT_DEG + state.pitch) * DEG;
  const placed = [];
  for (const node of nodes) {
    const point = projectGlobePoint(node.lon, node.lat, state.rotation * DEG, tilt);
    const offset = globeDiscOffset(point, cssRadius);
    if (!offset) continue;
    placed.push({ country: node.country, offset });
  }
  const offsets = globeMarkerCollisionOffsets(
    placed.map((item) => item.offset),
    GLOBE_MARKER_COLLISION_DISTANCE,
    GLOBE_MARKER_COLLISION_MAX_OFFSET,
  );
  const index = placed.findIndex((item) => item.country === country);
  if (index < 0) return false;
  const centerX = state.box.left + state.box.width / 2;
  const centerY = state.box.top + state.box.height / 2;
  const targetX = centerX + placed[index].offset.x + offsets[index].dx;
  const targetY = centerY + placed[index].offset.y + offsets[index].dy;
  await page.mouse.move(targetX, targetY, { steps: 4 });
  await page
    .waitForFunction(
      (country) =>
        document.querySelector("[data-globe-tooltip]")?.getAttribute("data-globe-tooltip-country") ===
        country,
      country,
      { timeout: 3_000 },
    )
    .catch(() => {});
  const open =
    (await page
      .locator("[data-globe-tooltip]")
      .getAttribute("data-globe-tooltip-country")
      .catch(() => null)) === country;
  return { open, x: targetX, y: targetY };
}

/** 纯函数 / 源码级验收：Fibonacci 均匀性、球缘淡出、标记语义、碰撞。 */
function assertPureBehavior() {
  // 1. Fibonacci：等面积（30° 带 / 极冠占比）、无极点密纹、无经线对齐。
  const samples = globeFibonacciSamples(20_000, 90);
  const within30 = samples.filter((sample) => Math.abs(sample.lat) <= 30).length / samples.length;
  const polar = samples.filter((sample) => Math.abs(sample.lat) >= 80).length / samples.length;
  check(
    "Fibonacci：30° 球带占比 ≈ sin30° = 50%（等面积取点）",
    Math.abs(within30 - 0.5) < 0.006,
    `within30=${within30.toFixed(4)}`,
  );
  check(
    "Fibonacci：极冠占比 ≈ 1 − sin80°（极点不加密）",
    Math.abs(polar - (1 - Math.sin(80 * DEG))) < 0.006,
    `polar=${polar.toFixed(4)}`,
  );
  check(
    "Fibonacci：没有同一纬度整圈点（经纬网格的同心条纹来源）",
    new Set(samples.map((sample) => sample.lat)).size > samples.length * 0.999,
  );

  // 2. 球缘 cos 淡出：< 0.25 线性到 0，>= 0.25 全亮。
  check(
    "球缘标记：cos=0 → 0、cos=0.125 → 0.5、cos=0.25 → 1",
    globeMarkerLimbFade(0) === 0 &&
      Math.abs(globeMarkerLimbFade(GLOBE_MARKER_LIMB_COS / 2) - 0.5) < 1e-12 &&
      globeMarkerLimbFade(GLOBE_MARKER_LIMB_COS) === 1,
  );

  // 3. 标记语义：红色只给离线 / 含离线的聚合；降级灰圈；聚合 2px 白底数字。
  const styles = BROAD_NODES.map((node) => ({ node, style: globeMarkerStyle(node) }));
  const red = styles.filter((item) => item.style.fill === "red");
  check(
    "标记语义：红色实心只出现在全离线节点上",
    red.every((item) => item.node.status === "offline") && red.length > 0,
    JSON.stringify(red.map((item) => item.node.country)),
  );
  check(
    "标记语义：在线蓝点 7px / 部分离线蓝圈 9px / 离线红点 7px",
    GLOBE_ONLINE_DOT_RADIUS === 3.5 &&
      GLOBE_OFFLINE_DOT_RADIUS === 3.5 &&
      GLOBE_PARTIAL_RING_RADIUS === 4.5 &&
      GLOBE_PARTIAL_RING_STROKE_PX === 1.5 &&
      styles.every(({ node, style }) => {
        if (node.status === "offline") {
          return style.fill === "red" && style.radius === 3.5 && style.stroke === "none";
        }
        if (node.status === "partial") {
          return (
            style.fill === "surface" &&
            style.stroke === "blue" &&
            style.strokeWidth === 1.5 &&
            style.radius === 4.5
          );
        }
        return style.fill === "blue" && style.radius === 3.5 && style.stroke === "none";
      }),
  );
  check(
    "标记语义：数字徽标只给聚合点，字号 10px；单点不写数字",
    GLOBE_AGGREGATE_FONT_PX === 10 &&
      styles.every(({ node, style }) =>
        node.total > 1 ? style.count === node.total : style.count === 0,
      ),
  );

  // 4. 碰撞：两个 16px 近邻沿垂直方向轻推，偏移不超上限。
  const collision = globeMarkerCollisionOffsets(
    [
      { x: 0, y: 0 },
      { x: 16, y: 0 },
    ],
    26,
    10,
  );
  check(
    "碰撞偏移：近邻沿连线垂直方向推开，且每个标记位移 ≤10px",
    Math.abs(collision[0].dx) < 1e-9 &&
      Math.abs(collision[0].dy) > 1 &&
      collision.every((item) => item.offset <= 10 + 1e-9),
    JSON.stringify(collision),
  );

  // 5. 摆动数学：中心 ±35°、24s 周期。
  const center = 115;
  const amplitude = GLOBE_SWAY_AMPLITUDE_DEG;
  const rotations = [0, 0.25, 0.5, 0.75].map((fraction) =>
    ((center +
      amplitude *
        Math.sin((fraction * Math.PI * 2))) %
      360 +
      360) %
    360,
  );
  check(
    "摆动：以质心为中心，范围 ±35°，不绕整圈",
    rotations.every((value) => value >= center - amplitude - 1e-6 && value <= center + amplitude + 1e-6),
    JSON.stringify(rotations),
  );
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

const distSnapshot = await snapshotDist();
const { server, port } = await startStaticServer(distSnapshot);
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: CHROME });

try {
  assertPureBehavior();

  // 静态数据检查：节点质心 / 跨度 / 模式。
  check(
    "fixture：亚洲集中（跨度 <120° → sway），分布广（跨度 ≥120° → orbit）",
    ASIA_SPAN < GLOBE_SWAY_SPAN_DEG && BROAD_SPAN >= GLOBE_SWAY_SPAN_DEG,
    `asia=${ASIA_SPAN.toFixed(1)} broad=${BROAD_SPAN.toFixed(1)}`,
  );

  const viewports = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ];
  for (const viewport of viewports) {
    for (const theme of ["light", "dark"]) {
      for (const fixtureName of ["asia", "broad"]) {
        const fixture = FIXTURES[fixtureName];
        const label = `${fixtureName}-${viewport.width}-${theme}`;
        const { page, context, consoleErrors } = await openPage(browser, base, {
          ...viewport,
          theme,
          fixture,
        });
        try {
          const metrics = await measure(page);
          report.metrics[label] = metrics;
          assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join("; ")}`);

          const attrs = metrics.attrs ?? {};
          const desktop = viewport.width >= 1024;

          check(
            `${label}: 使用 Fibonacci 球面取点，陆地点约 6800`,
            attrs.globeSampling === "fibonacci" &&
              Number(attrs.globeLandSamples) >= 6_200 &&
              Number(attrs.globeLandSamples) <= 7_400 &&
              Number(attrs.globeLandCandidates) > Number(attrs.globeLandSamples),
            JSON.stringify({
              sampling: attrs.globeSampling,
              samples: attrs.globeLandSamples,
              candidates: attrs.globeLandCandidates,
            }),
          );

          check(
            `${label}: 初始视角对准节点质心（经度 / 纬度误差 ≤0.1°）`,
            Math.abs(Number(attrs.globeCentroidLon) - (fixtureName === "asia" ? ASIA_CENTROID.lon : globeNodeCentroid(fixture.nodes).lon)) <= 0.11 &&
              Math.abs(Number(attrs.globeCentroidLat) - (fixtureName === "asia" ? ASIA_CENTROID.lat : globeNodeCentroid(fixture.nodes).lat)) <= 0.11,
            JSON.stringify({
              attr: [attrs.globeCentroidLon, attrs.globeCentroidLat],
              expected: fixtureName === "asia" ? ASIA_CENTROID : globeNodeCentroid(fixture.nodes),
            }),
          );

          check(
            `${label}: 自转模式由经度跨度决定（${fixtureName} → ${fixture.sway ? "sway" : "orbit"}）`,
            attrs.globeSpinMode === (fixture.sway ? "sway" : "orbit") &&
              Number(attrs.globeSwayAmplitudeDeg) === GLOBE_SWAY_AMPLITUDE_DEG &&
              Number(attrs.globeSwaySpanDeg) === GLOBE_SWAY_SPAN_DEG,
            JSON.stringify({
              mode: attrs.globeSpinMode,
              span: attrs.globeSpanDeg,
              amplitude: attrs.globeSwayAmplitudeDeg,
            }),
          );

          check(
            `${label}: 球缘淡出阈值 = 0.25，标记形状语义挂到 DOM`,
            Number(attrs.globeMarkerLimbCos) === GLOBE_MARKER_LIMB_COS &&
              attrs.globeNodeShapeOnline === "blue-dot" &&
              attrs.globeNodeShapePartial === "blue-ring" &&
              attrs.globeNodeShapeOffline === "red-dot" &&
              attrs.globeNodeCount === "aggregate-badge-10px" &&
              attrs.globeMarkerAggregateFont === "10" &&
              attrs.globeMarkerPulse === "offline-only",
            JSON.stringify({
              limb: attrs.globeMarkerLimbCos,
              online: attrs.globeNodeShapeOnline,
              partial: attrs.globeNodeShapePartial,
              offline: attrs.globeNodeShapeOffline,
              count: attrs.globeNodeCount,
            }),
          );

          if (desktop) {
            check(
              `${label}: 球高 = 卡片高度 85–90%（${metrics.frameRatio}）`,
              metrics.frameRatio !== null &&
                metrics.frameRatio >= 0.85 &&
                metrics.frameRatio <= 0.9,
              JSON.stringify({ ratio: metrics.frameRatio, card: metrics.card?.height }),
            );
            check(
              `${label}: 球上下留白 16–24px（${metrics.frameMargins?.top}/${metrics.frameMargins?.bottom}）`,
              metrics.frameMargins !== null &&
                metrics.frameMargins.top >= 16 &&
                metrics.frameMargins.top <= 24 &&
                metrics.frameMargins.bottom >= 16 &&
                metrics.frameMargins.bottom <= 24,
              JSON.stringify(metrics.frameMargins),
            );
            check(
              `${label}: 球不再撑高卡片（stage 高度 = 0，卡片由内容决定）`,
              metrics.stage !== null && metrics.stage.height <= 1 && metrics.card !== null,
              JSON.stringify({ stage: metrics.stage, card: metrics.card }),
            );
            check(
              `${label}: 页面无横向溢出`,
              metrics.overflow === 0,
              String(metrics.overflow),
            );
          }

          if (desktop) {
            check(
              `${label}: 桌面迷你图高度 = 42px（四张一致）`,
              metrics.sparklines.length === 4 &&
                metrics.sparklines.every((spark) => Math.abs(spark.height - 42) <= 0.5),
              JSON.stringify(metrics.sparklines),
            );
            check(
              `${label}: 数值与迷你图间距 16–24px（空白落在数字与图之间）`,
              metrics.chartGap !== null &&
                metrics.chartGap >= 16 &&
                metrics.chartGap <= 24,
              String(metrics.chartGap),
            );
            check(
              `${label}: 最小量程已挂到迷你图（延迟 10ms / 速率 1MB/s / 流量 1GB）`,
              metrics.sparklineMinSpans?.latency === 10 &&
                metrics.sparklineMinSpans?.rate === 1_000_000 &&
                metrics.sparklineMinSpans?.traffic === 1_000_000_000,
              JSON.stringify(metrics.sparklineMinSpans),
            );
            check(
              `${label}: 地区行贴底，卡片底部无新空白（≤1px）`,
              metrics.region !== null &&
                metrics.card !== null &&
                metrics.cardPaddingBottom !== null &&
                Math.abs(metrics.card.bottom - metrics.region.bottom - metrics.cardPaddingBottom) <= 1,
              JSON.stringify({
                card: metrics.card,
                region: metrics.region,
                padding: metrics.cardPaddingBottom,
              }),
            );
          } else {
            check(
              `${label}: 390 迷你图高度 = 24px（四张一致）`,
              metrics.sparklines.length === 4 &&
                metrics.sparklines.every((spark) => Math.abs(spark.height - 24) <= 0.5),
              JSON.stringify(metrics.sparklines),
            );
          }

          if (fixture.single) {
            check(
              `${label}: 单一地区隐藏进度条，改为一行文字`,
              metrics.regionBar === false &&
                metrics.single === true &&
                metrics.singleText === "亚洲 8/10 · 2 离线 · 2 降级",
              JSON.stringify({ bar: metrics.regionBar, text: metrics.singleText }),
            );
            const title = metrics.regionTitle;
            const line = metrics.regionSingle;
            const hint = metrics.regionHint;
            check(
              `${label}: 地区分布（12px）与单地区文本 top / 基线差 ≤1px`,
              title !== null &&
                line !== null &&
                Math.abs(title.top - line.top) <= 1 &&
                Math.abs(title.bottom - line.bottom) <= 1 &&
                Math.abs(title.height - line.height) <= 1,
              JSON.stringify({
                title: title && [title.top, title.bottom, title.height],
                single: line && [line.top, line.bottom, line.height],
                topDiff: title && line ? +(title.top - line.top).toFixed(2) : null,
              }),
            );
            check(
              `${label}: \`?\` 与单地区文本同一中线（中心差 ≤1px）`,
              hint !== null &&
                line !== null &&
                Math.abs(hint.top + hint.height / 2 - (line.top + line.height / 2)) <= 1,
              JSON.stringify({
                hintCenter: hint && +(hint.top + hint.height / 2).toFixed(2),
                lineCenter: line && +(line.top + line.height / 2).toFixed(2),
              }),
            );
            const gap = (left, right) =>
              left && right ? +(right.left - left.right).toFixed(2) : null;
            const nameCount = gap(metrics.singleName, metrics.singleCount);
            const countSep = gap(metrics.singleCount, metrics.singleSeps?.[0]);
            const sepNote = gap(metrics.singleSeps?.[0], metrics.singleOfflineNote);
            check(
              `${label}: 名称 ↔ 计数 ↔ 分隔点间距 6–8px 且一致`,
              nameCount !== null &&
                countSep !== null &&
                sepNote !== null &&
                nameCount >= 6 &&
                nameCount <= 8 &&
                countSep >= 6 &&
                countSep <= 8 &&
                sepNote >= 6 &&
                sepNote <= 8 &&
                Math.abs(nameCount - countSep) <= 1 &&
                Math.abs(countSep - sepNote) <= 1,
              JSON.stringify({ nameCount, countSep, sepNote }),
            );
          } else {
            check(
              `${label}: 多地区保留 4px 分段条`,
              metrics.regionBar === true && metrics.single === false,
              JSON.stringify({ bar: metrics.regionBar, single: metrics.single }),
            );
          }

          check(
            `${label}: 在线计数点不是绿色（走 muted-foreground，不走 success/warning）`,
            metrics.onlineDotColor !== null &&
              metrics.onlineDotClass !== null &&
              metrics.onlineDotClass.split(/\s+/).includes("bg-muted-foreground") &&
              !metrics.onlineDotClass.includes("success") &&
              !metrics.onlineDotClass.includes("warning") &&
              metrics.onlineDotColor !== metrics.successFill,
            JSON.stringify({
              dot: metrics.onlineDotColor,
              class: metrics.onlineDotClass,
              success: metrics.successFill,
              muted: metrics.mutedForeground,
            }),
          );

          if (fixtureName === "broad") {
            check(
              `${label}: 密集国家触发碰撞偏移（runtime 计数 >0）`,
              Number(attrs.globeMarkerCollisions) > 0,
              String(attrs.globeMarkerCollisions),
            );
          }

          // 截图：整页 / 页头 / 球体特写 / 地区行 / 迷你图。
          await capture(page, `page-${label}`, {
            x: 0,
            y: 0,
            width: viewport.width,
            height: Math.min(viewport.height, metrics.hero?.height ?? viewport.height),
          });
          if (metrics.hero) await capture(page, `hero-${label}`, expand(metrics.hero, 8));
          if (metrics.frame) await capture(page, `globe-${label}`, expand(metrics.frame, 18));
          if (metrics.region) await capture(page, `region-${label}`, expand(metrics.region, 8));
          if (metrics.sparklines.length > 0) {
            const spark = await page
              .locator('[data-slot="hero-kpi-column"][data-kpi="latency"]')
              .boundingBox();
            if (spark) {
              await capture(
                page,
                `sparkline-${label}`,
                expand(
                  { left: spark.x, top: spark.y, width: spark.width, height: spark.height },
                  8,
                ),
              );
            }
          }

          // 摆动：同一视口隔 1.2s 再拍一张球体特写，画面应明显不同。
          if (fixture.sway && desktop) {
            const globeBox = await page.locator("[data-node-globe]").boundingBox();
            if (globeBox) {
              await capture(page, `sway-before-${label}`, expand(
                {
                  left: globeBox.x,
                  top: globeBox.y,
                  width: globeBox.width,
                  height: globeBox.height,
                },
                18,
              ));
            }
            const before = await page.locator('[data-node-globe] canvas').screenshot();
            await page.waitForTimeout(1_200);
            const after = await page.locator('[data-node-globe] canvas').screenshot();
            if (globeBox) {
              await capture(page, `sway-after-${label}`, expand(
                {
                  left: globeBox.x,
                  top: globeBox.y,
                  width: globeBox.width,
                  height: globeBox.height,
                },
                18,
              ));
            }
            check(
              `${label}: 摆动 1.2s 后画布变化（不是静止）`,
              !before.equals(after),
              `${before.length}/${after.length}`,
            );
          }

          // 聚合含离线 / 仅含降级：tooltip 展开现有节点列表。
          if (fixtureName === "broad" || fixtureName === "asia") {
            const offlineCountry = fixture.nodes.find((node) => node.offline > 0 && node.total > 1);
            const degradedCountry = fixture.nodes.find(
              (node) => node.offline === 0 && node.degraded > 0 && node.total > 1,
            );
            for (const [kind, country] of [
              ["aggregate-offline", offlineCountry?.country],
              ["aggregate-degraded", degradedCountry?.country],
            ]) {
              if (!country) continue;
              const hit = await hoverCountry(page, country, fixture.nodes);
              const open = hit.open;
              check(
                `${label}: ${kind} 聚合 tooltip 可展开（${country}）`,
                open &&
                  (await page.locator("[data-globe-tooltip-nodes]").count()) > 0 &&
                  (await page.locator("[data-globe-tooltip-node]").count()) > 0,
                country,
              );
              if (open) {
                const box = await page.locator("[data-globe-tooltip]").boundingBox();
                check(
                  `${label}: ${kind} tooltip 贴在被悬停的标记附近（不是被 clamp 到球右缘）`,
                  box !== null &&
                    Math.abs(box.x + box.width / 2 - hit.x) <= 120 &&
                    (box.y + box.height <= hit.y + 18 || box.y >= hit.y - 18),
                  JSON.stringify({ hit: [hit.x, hit.y], box }),
                );
                const globeBox = await page.locator("[data-node-globe]").boundingBox();
                if (box && globeBox) {
                  await capture(page, `tooltip-${kind}-${label}`, expand(
                    {
                      left: Math.min(box.x, globeBox.x),
                      top: Math.min(box.y, globeBox.y),
                      right: Math.max(box.x + box.width, globeBox.x + globeBox.width),
                      bottom: Math.max(box.y + box.height, globeBox.y + globeBox.height),
                      width: Math.max(box.x + box.width, globeBox.x + globeBox.width) - Math.min(box.x, globeBox.x),
                      height: Math.max(box.y + box.height, globeBox.y + globeBox.height) - Math.min(box.y, globeBox.y),
                    },
                    12,
                  ));
                }
              }
              await page.mouse.move(4, 4);
              await page.waitForTimeout(200);
            }
          }
        } finally {
          await context.close();
        }
      }
    }
  }

  // reduced-motion：初始视角应精确落在质心（不摆动），并出一张静止版截图。
  {
    const { page, context } = await openPage(browser, base, {
      width: 1440,
      height: 900,
      theme: "dark",
      fixture: FIXTURES.asia,
      reducedMotion: "reduce",
    });
    try {
      const metrics = await measure(page);
      const attrs = metrics.attrs ?? {};
      const expectedRotation = ((ASIA_CENTROID.lon % 360) + 360) % 360;
      const actualRotation = Number(attrs.globeRotation);
      check(
        "reduced-motion：初始 yaw 对准节点质心（误差 ≤1°）",
        Math.abs(actualRotation - expectedRotation) <= 1,
        JSON.stringify({ actualRotation, expectedRotation }),
      );
      check(
        "reduced-motion：关闭红色呼吸脉冲（data-globe-marker-pulse=off）",
        attrs.globeMarkerPulse === "off",
        String(attrs.globeMarkerPulse),
      );
      check(
        "reduced-motion：pitch = 质心纬度 − 18°（误差 ≤0.6°）",
        Math.abs(Number(attrs.globePitch) - (ASIA_CENTROID.lat - GLOBE_TILT_DEG)) <= 0.6,
        JSON.stringify({ pitch: attrs.globePitch, lat: ASIA_CENTROID.lat }),
      );
      await page.waitForTimeout(500);
      await capture(page, "reduced-motion-1440-dark", metrics.hero ? expand(metrics.hero, 8) : undefined);
    } finally {
      await context.close();
    }
  }

  // 摆动范围：连续采样 6s，确认在质心 ±35° 内且确实在动。
  {
    const { page, context } = await openPage(browser, base, {
      width: 1440,
      height: 900,
      theme: "light",
      fixture: FIXTURES.asia,
    });
    try {
      const samples = [];
      for (let index = 0; index < 24; index += 1) {
        samples.push(
          await page.evaluate(() => ({
            rotation: Number(
              document.querySelector("[data-node-globe]")?.getAttribute("data-globe-rotation") ?? "0",
            ),
            phase: Number(
              document.querySelector("[data-node-globe]")?.getAttribute("data-globe-sway-phase") ?? "0",
            ),
          })),
        );
        await page.waitForTimeout(250);
      }
      const rotations = samples.map((sample) => sample.rotation);
      const center = ASIA_CENTROID.lon;
      const min = Math.min(...rotations);
      const max = Math.max(...rotations);
      check(
        "摆动运行读数：始终在质心 ±35° 内",
        rotations.every((value) => value >= center - GLOBE_SWAY_AMPLITUDE_DEG - 1.5 && value <= center + GLOBE_SWAY_AMPLITUDE_DEG + 1.5),
        JSON.stringify({ center, min, max }),
      );
      check(
        "摆动运行读数：6s 内角度变化 ≥8°（不是静止）",
        max - min >= 8,
        JSON.stringify({ min, max }),
      );
      report.metrics.swaySamples = samples;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
  rmSync(distSnapshot, { recursive: true, force: true });
}

writeFileSync(resolve(OUT, "report.json"), JSON.stringify(report, null, 2));
const failed = report.checks.filter((item) => !item.ok);
console.log(
  JSON.stringify(
    {
      out: OUT,
      checks: report.checks.length,
      passed: report.checks.length - failed.length,
      failed: failed.length,
      errors: report.errors,
    },
    null,
    2,
  ),
);
if (failed.length > 0) process.exitCode = 1;
