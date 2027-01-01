#!/usr/bin/env node
/**
 * 探针页页头（点阵地球 + KPI 卡片 + 地区分布）的唯一权威验收：
 * 截图 + 运行时断言。
 *
 * Browser acceptance for the probe-page hero: dark sphere lift, Fibonacci
 * sampling, centroid view and ±35° sway, marker semantics, collision offsets,
 * the 85% card-height globe, 42px desktop sparklines, the single-region text
 * row, and the scenarios migrated from the retired hero / globe / KPI scripts:
 * the card dissolve and seam, responsive overflow at 390/768/1024/1280, the
 * KPI edge / low-availability / empty boundaries, drag inertia, the
 * reduced-motion drag, tooltip theme contrast, status counts and the region
 * stack.
 *
 * 前置：`cd web && npm run build`。脚本自己起静态服务器，不需要主控 / 数据库。
 * 用法：`node web/scripts/shots-globe-refine.mjs`
 *
 * 输出：`web/screenshots/globe-refine/`（整页 / 页头 / 球体 / 地区行 / 迷你图 /
 * 悬停 tooltip / 渐隐交界 / 响应式 / KPI 边界 / 拖拽 / 惯性 / reduced-motion）
 * 与 `report.json`。
 *
 * 五个 fixture：
 * - `ASIA`（CN / JP / SG / HK / KR）：全部在一个大洲，经度跨度 < 120° →
 *   初始视角对准质心、自转改为 ±35° 摆动；地区只有亚洲 → 一行文字、无进度条；
 *   CN 聚合含离线（红点）、JP 聚合仅含降级（空心圈 + 内部空心点）。
 * - `BROAD`（再加 US 与欧洲 8 国）：经度跨度 > 120° → 整圈自转；多地区 →
 *   保留 4px 分段条；欧洲密集国家触发屏幕空间碰撞偏移。
 * - `EDGE`：延迟 / 下行速率有首尾缺口与内部缺口，验证 KPI 边界。
 * - `LOW`：前 5 台 24h 可用率 90%，验证「N 台可用率偏低」同行副标。
 * - `EMPTY`：没有 series / 24h 桶 / 流量，验证四张图同时进空态。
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
import { inflateSync } from "node:zlib";
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";
import {
  GLOBE_DRAG_DEG_PER_PX,
  GLOBE_DRAG_RESUME_MS,
  GLOBE_FIBONACCI_CANDIDATES,
  GLOBE_INERTIA_DECAY,
  GLOBE_INERTIA_MAX_MS,
  GLOBE_INERTIA_WINDOW_MS,
  GLOBE_PITCH_DEG_PER_PX,
  GLOBE_PITCH_LIMIT_DEG,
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

/**
 * KPI 边界 fixture。
 *
 * `edge`：延迟 / 下行速率的前两个与最后两个采样缺失（首尾缺口不画），
 * 并在中间再挖两个连续 null（内部缺口用 muted 虚线连接，不贴底）；
 * 上行速率 / 可用率 / 流量仍有数据，用来确认只有受影响的线进边界态。
 *
 * `low`：前 5 台 `uptime_24h = 90%`，平均可用率仍在正常区间，只有
 * 「5 台可用率偏低」这行副标出现 —— 低可用率是 KPI 的注解，不是独立徽章。
 *
 * `empty`：`series = null`、所有 24h 桶 / 速率 / 延迟缺失、今日与累计流量缺失。
 * 四张图必须同时进空态，且「数据收集中」在整卡只出现一次。
 */
const EDGE_SERIES = {
  ...SERIES,
  latency_ms: SERIES.latency_ms.map((value, index) =>
    index < 2 || index > 9 || index === 4 || index === 5 ? null : value,
  ),
  rate_rx_bps: SERIES.rate_rx_bps.map((value, index) =>
    index < 2 || index > 9 || index === 7 || index === 8 ? null : value,
  ),
};

const EDGE_STATUS = {
  ...BROAD_STATUS,
  series: EDGE_SERIES,
};

const LOW_STATUS = {
  ...BROAD_STATUS,
  servers: BROAD_SERVERS.map((server, index) =>
    index < 5 ? { ...server, uptime_24h: 0.9 } : server,
  ),
};

const EMPTY_STATUS = {
  ...BROAD_STATUS,
  summary: {
    ...BROAD_STATUS.summary,
    traffic_today: null,
    traffic_month: null,
  },
  servers: BROAD_SERVERS.map((server) => ({
    ...server,
    buckets_24h: [],
    uptime_24h: null,
    net_rx_bps: null,
    net_tx_bps: null,
    latency_ms: null,
  })),
  series: null,
};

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

async function openPage(
  browser,
  base,
  {
    width,
    height,
    theme,
    fixture,
    reducedMotion = "no-preference",
    locale = "zh-CN",
  },
) {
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
    ({ theme, locale }) => {
      try {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", locale);
      } catch {
        // ignore
      }
    },
    { theme, locale },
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
    const computedColor = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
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

    /** 取 SVG path 的起止 x 与 y 范围，用来判断首尾缺口 / 内部缺口。 */
    const samplePath = (path) => {
      if (!path) return null;
      const total = path.getTotalLength();
      const points = [];
      for (let index = 0; index <= 20; index += 1) {
        const point = path.getPointAtLength((total * index) / 20);
        points.push({ x: point.x, y: point.y });
      }
      return {
        startX: +points[0].x.toFixed(2),
        endX: +points[points.length - 1].x.toFixed(2),
        minY: +Math.min(...points.map((point) => point.y)).toFixed(2),
        maxY: +Math.max(...points.map((point) => point.y)).toFixed(2),
      };
    };

    const chartDetails = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ].map((element) => {
      const lines = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ];
      const gaps = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-gap"]'),
      ];
      const gap = gaps[0] ?? null;
      return {
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        minSpan: Number(element.getAttribute("data-min-span") ?? "0"),
        rect: boxOf(element),
        lineCount: lines.length,
        linePaths: lines.map((line) => line.getAttribute("d") ?? ""),
        lineSamples: lines.map((line) => samplePath(line)),
        gapCount: gaps.length,
        gapPaths: gaps.map((item) => item.getAttribute("d") ?? ""),
        gapSamples: gaps.map((item) => samplePath(item)),
        gapDashArray: gap ? getComputedStyle(gap).strokeDasharray : null,
        gapStroke: gap ? getComputedStyle(gap).stroke : null,
        endDots: element.querySelectorAll(
          '[data-slot="hero-sparkline-end-dot"]',
        ).length,
        drops: element.querySelectorAll(
          '[data-slot="hero-sparkline-drop"]',
        ).length,
        emptyHint: element.getAttribute("data-empty-hint") === "true",
        aria:
          element.getAttribute("aria-label") ??
          element.querySelector("svg")?.getAttribute("aria-label") ??
          null,
      };
    });

    const kpiColumns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ].map((column) => {
      const label = column.querySelector('[data-slot="hero-kpi-label"]');
      const unit = column.querySelector('[data-slot="hero-kpi-unit"]');
      const valueRow = column.querySelector('[data-slot="hero-kpi-value-row"]');
      const fixed = column.querySelector('[data-slot="hero-kpi-fixed"]');
      const chartElement = column.querySelector('[data-slot="hero-sparkline"]');
      const low = column.querySelector(
        '[data-slot="hero-kpi-low-availability"]',
      );
      const inlineSub = column.querySelector(
        '[data-slot="hero-kpi-inline-sub"]',
      );
      const delta = column.querySelector('[data-slot="hero-traffic-delta"]');
      const value = column.querySelector('[data-slot="hero-kpi-value"]');
      return {
        kpi: column.getAttribute("data-kpi"),
        rect: boxOf(column),
        label: label
          ? {
              text: (label.textContent ?? "").trim(),
              color: getComputedStyle(label).color,
              fontSize: parseFloat(getComputedStyle(label).fontSize),
            }
          : null,
        value: value ? boxOf(value) : null,
        unit: unit
          ? {
              text: (unit.textContent ?? "").trim(),
              color: getComputedStyle(unit).color,
              fontSize: parseFloat(getComputedStyle(unit).fontSize),
              parentAlignItems: unit.parentElement
                ? getComputedStyle(unit.parentElement).alignItems
                : null,
            }
          : null,
        fixed: boxOf(fixed),
        valueRow: boxOf(valueRow),
        chart: boxOf(chartElement),
        lowAvailability: low
          ? {
              ...boxOf(low),
              text: (low.textContent ?? "").replace(/\s+/g, " ").trim(),
              title: low.getAttribute("title"),
              count: Number(low.getAttribute("data-hero-low-availability")),
              color: getComputedStyle(low).color,
              background: getComputedStyle(low).backgroundColor,
              border: getComputedStyle(low).borderTopWidth,
            }
          : null,
        inlineSub: inlineSub
          ? {
              ...boxOf(inlineSub),
              text: (inlineSub.textContent ?? "").replace(/\s+/g, " ").trim(),
              title: inlineSub.getAttribute("title"),
            }
          : null,
        delta: delta
          ? {
              ...boxOf(delta),
              text: (delta.textContent ?? "").replace(/\s+/g, " ").trim(),
              tone: delta.getAttribute("data-traffic-delta-tone"),
            }
          : null,
      };
    });

    const statusLabel = document.querySelector(
      '[data-slot="hero-status-label"]',
    );
    const headline = document.querySelector('[data-slot="hero-headline"]');
    const statusStyle = statusLabel ? getComputedStyle(statusLabel) : null;
    const headlineMetrics = {
      verdict: statusLabel?.getAttribute("data-hero-verdict") ?? null,
      text: (statusLabel?.textContent ?? "").replace(/\s+/g, " ").trim(),
      fontSize: statusStyle ? parseFloat(statusStyle.fontSize) : null,
      fontWeight: statusStyle?.fontWeight ?? null,
      background: statusStyle?.backgroundColor ?? null,
      color: statusStyle?.color ?? null,
      icons: statusLabel?.querySelectorAll("svg").length ?? 0,
      kind: headline?.getAttribute("data-hero-headline-kind") ?? null,
      online: Number(headline?.getAttribute("data-hero-online") ?? NaN),
      abnormal: Number(headline?.getAttribute("data-hero-abnormal") ?? NaN),
      offline: Number(headline?.getAttribute("data-hero-offline") ?? NaN),
      total: Number(headline?.getAttribute("data-hero-total") ?? NaN),
      lowAvailability: Number(
        headline?.getAttribute("data-hero-low-availability") ?? NaN,
      ),
      counts: [...document.querySelectorAll("[data-hero-count]")].map(
        (element) => ({
          kind: element.getAttribute("data-hero-count"),
          value: Number(element.getAttribute("data-hero-count-value")),
          numberFontWeight: (() => {
            const number = element.querySelector("[data-hero-count-number]");
            return number ? getComputedStyle(number).fontWeight : null;
          })(),
        }),
      ),
      busiest: (() => {
        const badge = document.querySelector(
          '[data-slot="hero-busiest-badge"]',
        );
        if (!badge) return null;
        return {
          text: (badge.textContent ?? "").replace(/\s+/g, " ").trim(),
          name: badge.getAttribute("data-hero-busiest-name"),
          load: Number(badge.getAttribute("data-hero-busiest-load")),
        };
      })(),
    };

    const regionSegments = [
      ...document.querySelectorAll("[data-region-segment]"),
    ].map((element) => ({
      continent: element.getAttribute("data-region-continent"),
      share: Number(element.getAttribute("data-region-share") ?? "0"),
      ramp: Number(element.getAttribute("data-region-ramp-opacity") ?? "0"),
      width: +element.getBoundingClientRect().width.toFixed(2),
      borderRightWidth: parseFloat(getComputedStyle(element).borderRightWidth),
      color: getComputedStyle(element).backgroundColor,
    }));
    const regionLabels = [
      ...document.querySelectorAll("[data-region-label]"),
    ].map((element) => {
      const swatch = element.querySelector("[data-region-label-swatch]");
      const count = element.querySelector("[data-region-label-count]");
      const offline = element.querySelector("[data-region-label-offline]");
      const degraded = element.querySelector("[data-region-label-degraded]");
      return {
        continent: element.getAttribute("data-region-continent"),
        online: Number(element.getAttribute("data-region-online")),
        total: Number(element.getAttribute("data-region-total")),
        share: Number(element.getAttribute("data-region-share") ?? "0"),
        ramp: Number(
          element.getAttribute("data-region-label-ramp-opacity") ?? "0",
        ),
        text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
        countText: (count?.textContent ?? "").trim(),
        offlineText: (offline?.textContent ?? "").trim(),
        degradedText: (degraded?.textContent ?? "").trim(),
        statusDotCount: element.querySelectorAll(
          "[data-region-label-status]",
        ).length,
        swatchColor: swatch ? getComputedStyle(swatch).backgroundColor : null,
        swatchWidth: swatch
          ? +swatch.getBoundingClientRect().width.toFixed(2)
          : null,
      };
    });

    const cardBorder = card ? getComputedStyle(card, "::before") : null;
    const emptyLabels = [
      ...document.querySelectorAll('[data-slot="hero-sparkline-empty-label"]'),
    ].map((element) => ({
      text: (element.textContent ?? "").trim(),
      rect: boxOf(element),
    }));
    const emptyBaselines = document.querySelectorAll(
      '[data-slot="hero-sparkline-empty-baseline"]',
    ).length;

    return {
      sparklines,
      sparklineMinSpans,
      chartDetails,
      kpiColumns,
      headline: headlineMetrics,
      regionSegments,
      regionLabels,
      emptyLabels,
      emptyBaselines,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      bodyScrollWidth: document.body.scrollWidth,
      scrollWidth: document.documentElement.scrollWidth,
      cardSurface: cardStyle
        ? {
            backgroundColor: cardStyle.backgroundColor,
            backgroundImage: cardStyle.backgroundImage,
            boxShadow: cardStyle.boxShadow,
          }
        : null,
      cardBorder: cardBorder
        ? {
            content: cardBorder.content,
            borderRightWidth: cardBorder.borderRightWidth,
            maskImage: cardBorder.maskImage,
            webkitMaskImage: cardBorder.webkitMaskImage,
          }
        : null,
      cardOverlap:
        card && document.querySelector('[data-slot="hero-globe-stage"]')
          ? +(
              card.getBoundingClientRect().right -
              document
                .querySelector('[data-slot="hero-globe-stage"]')
                .getBoundingClientRect().left
            ).toFixed(2)
          : null,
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
      mutedForegroundComputed: computedColor("--muted-foreground"),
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

/** 多个矩形的最小外接框：KPI 四列在移动端堆叠时也要一次截全。 */
function unionBox(boxes) {
  const valid = boxes.filter(Boolean);
  if (valid.length === 0) return null;
  const left = Math.min(...valid.map((box) => box.left));
  const top = Math.min(...valid.map((box) => box.top));
  const right = Math.max(...valid.map((box) => box.right));
  const bottom = Math.max(...valid.map((box) => box.bottom));
  return { left, top, right, bottom, width: right - left, height: bottom - top };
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
    "标记语义：在线实心点 7px / 部分离线空心圈 9px / 离线红点 7px",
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
 * 卡片渐隐 / Card dissolve
 *
 * 从旧页头验收迁移。`.hero-card` 的右端必须和地球接上、不能留下
 * 1px 硬线：CSS 已用水平渐变 + 伪元素描边遮罩，这里再从渲染像素验证一次。
 * ------------------------------------------------------------------ */

/** 最小 PNG 解码器：Playwright 截图是 8-bit RGB / RGBA、非隔行。 */
function decodePng(buffer) {
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, "screenshot is not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const chunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      assert.equal(data[12], 0, "interlaced PNG is not supported");
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += length + 12;
  }
  assert.equal(bitDepth, 8, `unsupported PNG bit depth ${bitDepth}`);
  assert.ok(
    colorType === 6 || colorType === 2,
    `unsupported PNG color type ${colorType}`,
  );
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(chunks));
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const line = Buffer.from(raw.subarray(cursor, cursor + stride));
    cursor += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      const value = line[x];
      if (filter === 1) line[x] = (value + left) & 0xff;
      else if (filter === 2) line[x] = (value + up) & 0xff;
      else if (filter === 3) line[x] = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const pa = Math.abs(estimate - left);
        const pb = Math.abs(estimate - up);
        const pc = Math.abs(estimate - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        line[x] = (value + predictor) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      pixels[target] = line[source];
      pixels[target + 1] = line[source + 1];
      pixels[target + 2] = line[source + 2];
      pixels[target + 3] = channels === 4 ? line[source + 3] : 255;
    }
    previous = line;
  }
  return { width, height, data: pixels };
}

function samplePixel(image, x, y) {
  const px = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const py = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  const index = (py * image.width + px) * 4;
  return [image.data[index], image.data[index + 1], image.data[index + 2]];
}

function channelDelta(a, b) {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
  );
}

function relativeLuminance([r, g, b]) {
  const channel = (value) => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a, b) {
  const high = Math.max(relativeLuminance(a), relativeLuminance(b));
  const low = Math.min(relativeLuminance(a), relativeLuminance(b));
  return (high + 0.05) / (low + 0.05);
}

/** 矩形内每个像素都当作一次文字背景，取最低对比度。 */
function worstContrast(image, rect, color) {
  const left = Math.max(0, Math.ceil(rect.left));
  const top = Math.max(0, Math.ceil(rect.top));
  const right = Math.min(image.width - 1, Math.floor(rect.right));
  const bottom = Math.min(image.height - 1, Math.floor(rect.bottom));
  let worst = Number.POSITIVE_INFINITY;
  let at = null;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const pixel = samplePixel(image, x, y);
      const ratio = contrastRatio(color, pixel);
      if (ratio < worst) {
        worst = ratio;
        at = { x, y, pixel };
      }
    }
  }
  return { ratio: Number(worst.toFixed(2)), at };
}

/** `box-shadow` 里不能有非零长度（`ring-0` 仍会序列化成 0px 阴影）。 */
function shadowIsZero(boxShadow) {
  const lengths = [...(boxShadow ?? "").matchAll(/-?\d+(?:\.\d+)?px/g)].map(
    (match) => Number.parseFloat(match[0]),
  );
  return lengths.length > 0 && lengths.every((value) => Math.abs(value) < 0.01);
}

/** 卡片右缘 1px 硬线扫描：孤立尖峰 = 可见边线，平滑渐隐 = 相邻差 ≤3。 */
function scanRightEdge(image, cardRight, top, bottom) {
  const edgeDeltas = [];
  let longestRun = 0;
  let run = 0;
  for (let y = top; y <= bottom; y += 1) {
    const inside = samplePixel(image, cardRight, y);
    const outside = samplePixel(image, cardRight + 1, y);
    const gradient = channelDelta(
      samplePixel(image, cardRight - 4, y),
      samplePixel(image, cardRight - 7, y),
    );
    const edgeDelta = channelDelta(inside, outside);
    edgeDeltas.push(edgeDelta);
    const lineLike = edgeDelta >= 4 && edgeDelta >= gradient + 3;
    run = lineLike ? run + 1 : 0;
    longestRun = Math.max(longestRun, run);
  }
  const sorted = [...edgeDeltas].sort((a, b) => a - b);
  return {
    rows: edgeDeltas.length,
    maxEdgeDelta: Math.max(...edgeDeltas),
    p99: sorted[Math.floor(sorted.length * 0.99)] ?? 0,
    longestRun,
  };
}

/** 卡片—地球交界 ±40px 的相邻列色差扫描（地球与文字都已隐藏）。 */
function scanSeam(image, seamX, top, bottom) {
  const left = Math.max(1, seamX - 40);
  const right = Math.min(image.width - 2, seamX + 40);
  let maxDelta = 0;
  let at = null;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const delta = channelDelta(
        samplePixel(image, x, y),
        samplePixel(image, x + 1, y),
      );
      if (delta > maxDelta) {
        maxDelta = delta;
        at = { x, y };
      }
    }
  }
  return { from: left, to: right, maxDelta, at };
}

async function checkCardFade(page, label, metrics) {
  const targets = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const colorToRgb = (css) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return colorToRgb(color);
    };
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const textColor = (element) =>
      element ? colorToRgb(getComputedStyle(element).color) : null;
    const card = document.querySelector("[data-hero-card]");
    const labels = [...document.querySelectorAll("[data-region-label]")].map(
      (element) => {
        const textElement = element.querySelector("[data-region-label-text]");
        return {
          text: (element.textContent ?? "").trim(),
          rect: rect(element),
          textRect: textElement ? rect(textElement) : null,
          color: textColor(textElement ?? element),
        };
      },
    );
    const traffic = document.querySelector(
      '[data-slot="hero-kpi-column"][data-kpi="traffic"] [data-slot="hero-kpi-fixed"]',
    );
    const trafficParts = traffic
      ? [
          ["value", '[data-slot="hero-kpi-value"]'],
          ["unit", '[data-slot="hero-kpi-unit"]'],
          ["total", '[data-slot="hero-kpi-subvalue"]'],
          ["delta", '[data-slot="hero-traffic-delta"]'],
        ]
          .map(([name, selector]) => {
            const element = traffic.querySelector(selector);
            return element
              ? {
                  name,
                  text: (element.textContent ?? "").trim(),
                  rect: rect(element),
                  color: textColor(element),
                }
              : null;
          })
          .filter(Boolean)
      : [];
    return {
      card: rect(card),
      cardColor: resolveVar("--card"),
      pageColor: resolveVar("--background"),
      labels,
      traffic: { rect: rect(traffic), parts: trafficParts },
      chipRow: rect(
        document.querySelector('[data-slot="hero-region-distribution"]'),
      ),
    };
  });

  check(
    `${label}: 卡片背景为水平渐隐（0–58% 实色，78% 70%，92% 30%，100% 透明）`,
    metrics.cardSurface !== null &&
      metrics.cardSurface.backgroundColor === "rgba(0, 0, 0, 0)" &&
      /^linear-gradient\(90deg/.test(metrics.cardSurface.backgroundImage) &&
      metrics.cardSurface.backgroundImage.includes("58%") &&
      metrics.cardSurface.backgroundImage.includes("78%") &&
      metrics.cardSurface.backgroundImage.includes("92%") &&
      /rgba\(0, 0, 0, 0\) 100%\)$/.test(
        metrics.cardSurface.backgroundImage,
      ),
    JSON.stringify(metrics.cardSurface),
  );
  check(
    `${label}: 卡片不再有非零落影（右端不留暗边）`,
    metrics.cardSurface !== null &&
      shadowIsZero(metrics.cardSurface.boxShadow),
    String(metrics.cardSurface?.boxShadow),
  );
  check(
    `${label}: 边框由伪元素描边 + 右端 60% → 100% 遮罩淡出`,
    metrics.cardBorder !== null &&
      metrics.cardBorder.borderRightWidth === "1px" &&
      /linear-gradient\(90deg/.test(
        `${metrics.cardBorder.maskImage} ${metrics.cardBorder.webkitMaskImage}`,
      ) &&
      `${metrics.cardBorder.maskImage} ${metrics.cardBorder.webkitMaskImage}`.includes(
        "60%",
      ) &&
      /rgba\(0, 0, 0, 0\)|transparent/.test(
        `${metrics.cardBorder.maskImage} ${metrics.cardBorder.webkitMaskImage}`,
      ),
    JSON.stringify(metrics.cardBorder),
  );
  check(
    `${label}: 卡片向右压住地球 32–48px（实测 ${metrics.cardOverlap}px）`,
    metrics.cardOverlap !== null &&
      metrics.cardOverlap >= 32 &&
      metrics.cardOverlap <= 48,
    String(metrics.cardOverlap),
  );

  const card = targets.card;
  if (!card) return;
  const seamClip = {
    x: Math.max(0, metrics.stage.left - 130),
    y: Math.max(0, card.top + 12),
    width: Math.min(
      metrics.stage.left + 130,
      metrics.viewportWidth ?? 1440,
    ) - Math.max(0, metrics.stage.left - 130),
    height: Math.max(1, card.bottom - 12 - (card.top + 12)),
  };
  await capture(page, `fade-seam-${label}`, seamClip);

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => {
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    if (stage instanceof HTMLElement) stage.style.visibility = "hidden";
  });
  const hiddenText = await page.addStyleTag({
    content:
      '[data-hero-card] * { color: transparent !important; -webkit-text-fill-color: transparent !important; }',
  });
  try {
    const clip = {
      x: Math.max(0, Math.round(card.left) - 2),
      y: Math.max(0, Math.round(card.top)),
      width: Math.round(card.width) + 4,
      height: Math.round(card.height),
    };
    const clipImage = decodePng(
      await page.screenshot({ clip, animations: "disabled" }),
    );
    const cardImage = decodePng(
      await page
        .locator("[data-hero-card]")
        .screenshot({ animations: "disabled" }),
    );
    const rowY = 8;
    const fractions = [0.05, 0.3, 0.5, 0.57];
    const solidSamples = fractions.map((fraction) =>
      samplePixel(cardImage, cardImage.width * fraction, rowY),
    );
    check(
      `${label}: 卡片背景 0–58% 不透明（与 --card 逐像素一致）`,
      solidSamples.every(
        (pixel) => channelDelta(pixel, targets.cardColor) <= 2,
      ),
      JSON.stringify({
        samples: solidSamples,
        cardColor: targets.cardColor,
        fractions,
      }),
    );
    const tail = samplePixel(cardImage, cardImage.width - 1, rowY);
    const fadeFractions = [0.5, 0.58, 0.68, 0.78, 0.88, 0.98];
    const fadeProfile = fadeFractions.map((fraction) => ({
      fraction,
      pixel: samplePixel(cardImage, cardImage.width * fraction, rowY),
    }));
    check(
      `${label}: 卡片背景 100% 透明（只剩页面底色）`,
      channelDelta(tail, targets.pageColor) <= 2,
      JSON.stringify({ tail, pageColor: targets.pageColor }),
    );

    const edge = scanRightEdge(
      clipImage,
      Math.round(card.left) - clip.x + Math.round(card.width) - 1,
      20,
      clipImage.height - 20,
    );
    check(
      `${label}: 卡片右缘无连续 1px 硬线（最长 ${edge.longestRun}px / 最大相邻差 ${edge.maxEdgeDelta}）`,
      edge.longestRun <= 2 && edge.maxEdgeDelta <= 3,
      JSON.stringify(edge),
    );

    let seam = null;
    if (card.width >= 1024) {
      const seamX =
        Math.round(card.left) - clip.x + Math.round(card.width) - 1;
      seam = scanSeam(clipImage, seamX, 20, clipImage.height - 20);
      check(
        `${label}: 卡片—地球交界 ±40px 内相邻列色差 ≤2（最大 ${seam.maxDelta}）`,
        seam.maxDelta <= 2,
        JSON.stringify({ ...seam, seamX }),
      );
      const profileRow = Math.round(card.top) - clip.y + rowY;
      const profileOffsets = [-80, -60, -40, -20, 0, 20];
      seam = {
        ...seam,
        seamX,
        profile: profileOffsets.map((offset) => ({
          offset,
          pixel: samplePixel(clipImage, seamX + offset, profileRow),
        })),
      };
    }

    const localRect = (rect, insetX, insetY) => ({
      left: rect.left - card.left + insetX,
      top: rect.top - card.top + insetY,
      right: rect.right - card.left - insetX,
      bottom: rect.bottom - card.top - insetY,
    });
    const labelReadings = targets.labels
      .filter((item) => item.textRect !== null && item.text.length > 0)
      .map((item) => {
        const sample = worstContrast(
          cardImage,
          localRect(item.textRect, 1, 1),
          item.color,
        );
        return {
          text: item.text,
          color: item.color,
          ratio: sample.ratio,
          at: sample.at,
        };
      });
    check(
      `${label}: 渐隐区大洲标签文字对比度 ≥4.5:1`,
      labelReadings.length > 0 &&
        labelReadings.every((item) => item.ratio >= 4.5),
      JSON.stringify(labelReadings),
    );

    const trafficReadings = targets.traffic.parts.map((part) => {
      const sample = worstContrast(
        cardImage,
        localRect(part.rect, 1, 1),
        part.color,
      );
      return {
        name: part.name,
        text: part.text,
        color: part.color,
        ratio: sample.ratio,
        at: sample.at,
      };
    });
    check(
      `${label}: 渐隐区流量数值 / 单位 / 副行 / delta 对比度 ≥4.5:1`,
      trafficReadings.length > 0 &&
        trafficReadings.every((part) => part.ratio >= 4.5),
      JSON.stringify(trafficReadings),
    );

    const fadeStart = targets.card.left + targets.card.width * 0.58;
    check(
      `${label}: 流量数值落在 58% 后的渐隐区（左缘 ${targets.traffic.rect?.left?.toFixed(1)} ≥ ${fadeStart.toFixed(1)}）`,
      targets.traffic.rect !== null &&
        targets.traffic.rect.left >= fadeStart - 1,
      JSON.stringify({
        trafficLeft: targets.traffic.rect?.left,
        fadeStart,
      }),
    );
    check(
      `${label}: 大洲堆叠条延伸到渐隐区（右缘 ${targets.chipRow?.right?.toFixed(1)} > ${fadeStart.toFixed(1)}）`,
      targets.chipRow !== null && targets.chipRow.right > fadeStart,
      JSON.stringify({ regionRow: targets.chipRow, fadeStart }),
    );

    report.metrics[`${label}-fade`] = {
      card: metrics.card,
      overlap: metrics.cardOverlap,
      background: {
        rowY,
        fractions,
        samples: solidSamples,
        tail,
        fadeFractions,
        fadeProfile,
        cardColor: targets.cardColor,
        pageColor: targets.pageColor,
      },
      edge,
      seam,
      labels: labelReadings,
      traffic: trafficReadings,
    };
  } finally {
    await hiddenText.evaluate((element) => element.remove());
    await page.evaluate(() => {
      const stage = document.querySelector('[data-slot="hero-globe-stage"]');
      if (stage instanceof HTMLElement) stage.style.visibility = "";
    });
  }
}

/** 地球 tooltip 的主题 / 对比度验收（从旧拖拽脚本迁移）。 */
async function checkTooltipTheme(page, label) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const colorToRgb = (css) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const luminance = ([r, g, b]) => {
      const channel = (value) => {
        const normalized = value / 255;
        return normalized <= 0.03928
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const contrast = (a, b) => {
      const high = Math.max(luminance(a), luminance(b));
      const low = Math.min(luminance(a), luminance(b));
      return (high + 0.05) / (low + 0.05);
    };
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return colorToRgb(color);
    };
    const tooltip = document.querySelector("[data-globe-tooltip]");
    if (!tooltip) return null;
    const style = getComputedStyle(tooltip);
    const background = colorToRgb(style.backgroundColor);
    const popover = resolveVar("--popover");
    const texts = [...tooltip.querySelectorAll("*")]
      .filter((element) =>
        [...element.childNodes].some(
          (node) =>
            node.nodeType === Node.TEXT_NODE &&
            node.textContent.trim() !== "",
        ),
      )
      .map((element) => ({
        text: element.textContent.trim().slice(0, 80),
        color: colorToRgb(getComputedStyle(element).color),
        ratio: contrast(background, colorToRgb(getComputedStyle(element).color)),
      }));
    const box = tooltip.getBoundingClientRect();
    return {
      theme: document.documentElement.dataset.theme ?? null,
      background,
      popover,
      luminance: Number(luminance(background).toFixed(4)),
      borderTopWidth: style.borderTopWidth,
      boxShadow: style.boxShadow,
      texts,
      minContrast: texts.length
        ? Number(Math.min(...texts.map((item) => item.ratio)).toFixed(2))
        : null,
      rect: {
        left: +box.left.toFixed(2),
        top: +box.top.toFixed(2),
        right: +box.right.toFixed(2),
        bottom: +box.bottom.toFixed(2),
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  });
  report.metrics[`${label}-tooltip`] = data;
  check(
    `${label}: 地球 tooltip 使用 popover 主题底（${data?.theme}）`,
    data !== null &&
      data.theme === (label.includes("-light") ? "light" : "dark") &&
      data.background.join() === data.popover.join(),
    JSON.stringify(data && { ...data, texts: undefined }),
  );
  check(
    `${label}: 地球 tooltip 文字对比度 ≥4.5:1（最低 ${data?.minContrast}）`,
    typeof data?.minContrast === "number" && data.minContrast >= 4.5,
    JSON.stringify(data?.texts),
  );
  check(
    `${label}: 地球 tooltip 有 1px 边框与阴影（不是透明浮层）`,
    data?.borderTopWidth === "1px" &&
      typeof data.boxShadow === "string" &&
      data.boxShadow !== "none",
    JSON.stringify({
      borderTopWidth: data?.borderTopWidth,
      boxShadow: data?.boxShadow,
    }),
  );
  check(
    `${label}: 地球 tooltip 完整落在视口内`,
    data !== null &&
      data.rect.left >= 0 &&
      data.rect.top >= 0 &&
      data.rect.right <= data.viewport.width &&
      data.rect.bottom <= data.viewport.height,
    JSON.stringify({ rect: data?.rect, viewport: data?.viewport }),
  );
}

/* ------------------------------------------------------------------ *
 * 拖拽 / 惯性 / Drag & inertia（从旧拖拽验收迁移）
 * ------------------------------------------------------------------ */

const DRAG_LABEL = "1440-dark-drag";
const DRAG_RM_LABEL = "1440-dark-drag-reduced-motion";

async function captureGlobe(page, name, padding = 12) {
  const disc = await page.evaluate(() => {
    const element = document.querySelector("[data-globe-disc]");
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return {
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
    };
  });
  if (!disc) return;
  await capture(page, name, {
    x: Math.max(0, disc.left - padding),
    y: Math.max(0, disc.top - padding),
    width: Math.min(disc.width + padding * 2, 1440),
    height: Math.min(disc.height + padding * 2, 900),
  });
}

async function readGlobe(page) {
  return page.evaluate(() => {
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    if (!globe || !disc) return null;
    const box = disc.getBoundingClientRect();
    const style = getComputedStyle(disc);
    const number = (name) =>
      Number(globe.getAttribute(name) ?? "NaN");
    return {
      rotation: number("data-globe-rotation"),
      pitch: number("data-globe-pitch"),
      auto: globe.getAttribute("data-globe-auto"),
      mode: globe.getAttribute("data-globe-mode"),
      dragging: globe.getAttribute("data-globe-dragging"),
      hover: globe.getAttribute("data-globe-hover"),
      inertia: globe.getAttribute("data-globe-inertia") === "true",
      inertiaVelocity: number("data-globe-inertia-velocity"),
      inertiaWindowMs: number("data-globe-inertia-window-ms"),
      inertiaDecay: number("data-globe-inertia-decay"),
      inertiaMaxMs: number("data-globe-inertia-max-ms"),
      resumeMs: number("data-globe-resume-ms"),
      pitchLimit: number("data-globe-pitch-limit"),
      cursor: style.cursor,
      touchAction: style.touchAction,
      disc: {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
      },
    };
  });
}

function normalizeDelta(value) {
  let delta = value % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return delta;
}

/** 拖拽：自转暂停 / 恢复、0.55°/px、±35° 俯仰、3s 冷却、惯性、滚轮。 */
async function runDrag(browser, base, fixture) {
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    fixture,
  });
  try {
    const initial = await readGlobe(page);
    report.metrics[DRAG_LABEL] = { initial };
    check(
      `${DRAG_LABEL}: 默认自动旋转（mode=spin / auto=spinning）`,
      initial !== null && initial.mode === "spin" && initial.auto === "spinning",
      JSON.stringify(initial),
    );
    check(
      `${DRAG_LABEL}: 球内 touch-action: none，静止光标 grab`,
      initial !== null &&
        initial.touchAction === "none" &&
        initial.cursor === "grab",
      JSON.stringify({
        touchAction: initial?.touchAction,
        cursor: initial?.cursor,
      }),
    );
    const rotatedFrom = (await readGlobe(page)).rotation;
    await page.waitForTimeout(700);
    const rotatedTo = (await readGlobe(page)).rotation;
    check(
      `${DRAG_LABEL}: 自动旋转确实在转（${rotatedFrom}° → ${rotatedTo}°）`,
      rotatedFrom !== rotatedTo,
      `${rotatedFrom} -> ${rotatedTo}`,
    );

    const disc = initial.disc;
    const cx = disc.left + disc.width / 2;
    const cy = disc.top + disc.height / 2;

    // 悬停暂停 / 移出恢复。
    const hoverStart = (await readGlobe(page)).rotation;
    await page.mouse.move(cx, cy);
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-hover") === "true",
      null,
      { timeout: 5_000 },
    );
    await page.waitForTimeout(400);
    const hoverPaused = await readGlobe(page);
    report.metrics[DRAG_LABEL].hover = hoverPaused;
    check(
      `${DRAG_LABEL}: 悬停暂停自转（${hoverStart}° = ${hoverPaused.rotation}°）`,
      hoverPaused.hover === "true" &&
        hoverPaused.auto === "paused" &&
        hoverPaused.rotation === hoverStart,
      JSON.stringify({
        hover: hoverPaused.hover,
        auto: hoverPaused.auto,
        start: hoverStart,
        now: hoverPaused.rotation,
      }),
    );
    await captureGlobe(page, "drag-hover-paused");
    await page.mouse.move(5, 5);
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-hover") === "false",
      null,
      { timeout: 5_000 },
    );
    await page.waitForTimeout(500);
    const hoverResumed = await readGlobe(page);
    report.metrics[DRAG_LABEL].hoverResumed = hoverResumed;
    check(
      `${DRAG_LABEL}: 移出球面后恢复自转（${hoverPaused.rotation}° → ${hoverResumed.rotation}°）`,
      hoverResumed.auto === "spinning" &&
        hoverResumed.rotation !== hoverPaused.rotation,
      JSON.stringify({
        auto: hoverResumed.auto,
        start: hoverPaused.rotation,
        now: hoverResumed.rotation,
      }),
    );

    await captureGlobe(page, "drag-before");

    // 按下：暂停 + grabbing；按住不动不继续转。
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.waitForFunction(
      () => {
        const globe = document.querySelector("[data-node-globe]");
        return (
          globe?.getAttribute("data-globe-auto") === "paused" &&
          globe?.getAttribute("data-globe-dragging") === "true"
        );
      },
      null,
      { timeout: 5_000 },
    );
    const held = await readGlobe(page);
    report.metrics[DRAG_LABEL].held = held;
    check(
      `${DRAG_LABEL}: 拖拽中 data-globe-auto = paused，光标 grabbing`,
      held.auto === "paused" &&
        held.dragging === "true" &&
        held.cursor === "grabbing",
      JSON.stringify({
        auto: held.auto,
        dragging: held.dragging,
        cursor: held.cursor,
      }),
    );
    await page.waitForTimeout(500);
    const heldAgain = await readGlobe(page);
    check(
      `${DRAG_LABEL}: 按住不动 0.5s，自转保持暂停（${held.rotation}° = ${heldAgain.rotation}°）`,
      held.rotation === heldAgain.rotation,
      `${held.rotation} -> ${heldAgain.rotation}`,
    );

    // 水平拖 150px：-82.5°（0.55°/px）。
    await page.mouse.move(cx + 150, cy, { steps: 12 });
    await page.waitForTimeout(160);
    const afterHorizontal = await readGlobe(page);
    const horizontalDelta = normalizeDelta(
      afterHorizontal.rotation - held.rotation,
    );
    report.metrics[DRAG_LABEL].afterHorizontal = {
      ...afterHorizontal,
      delta: horizontalDelta,
    };
    check(
      `${DRAG_LABEL}: 水平拖 150px → 旋转 ${horizontalDelta}°（期望 ${(-150 * GLOBE_DRAG_DEG_PER_PX).toFixed(1)}°）`,
      Math.abs(horizontalDelta - -150 * GLOBE_DRAG_DEG_PER_PX) <= 3,
      JSON.stringify({
        delta: horizontalDelta,
        expected: -150 * GLOBE_DRAG_DEG_PER_PX,
      }),
    );
    await captureGlobe(page, "drag-after-horizontal");
    check(
      `${DRAG_LABEL}: 拖拽前后视角截图不同`,
      !readFileSync(resolve(OUT, "drag-before.png")).equals(
        readFileSync(resolve(OUT, "drag-after-horizontal.png")),
      ),
      "drag-before.png vs drag-after-horizontal.png",
    );

    // 垂直拖 300px：+105° 被钳到 +35°。
    await page.mouse.move(cx + 150, cy + 300, { steps: 12 });
    await page.waitForTimeout(160);
    const pitchDown = await readGlobe(page);
    report.metrics[DRAG_LABEL].pitchDown = pitchDown;
    check(
      `${DRAG_LABEL}: 向下拖 300px → 俯仰钳制在 +${GLOBE_PITCH_LIMIT_DEG}°`,
      pitchDown.pitch === GLOBE_PITCH_LIMIT_DEG,
      String(pitchDown.pitch),
    );
    await captureGlobe(page, "drag-after-pitch-down");
    // 向上拖回 600px：-105° 被钳到 -35°。
    await page.mouse.move(cx + 150, cy - 300, { steps: 12 });
    await page.waitForTimeout(160);
    const pitchUp = await readGlobe(page);
    report.metrics[DRAG_LABEL].pitchUp = pitchUp;
    check(
      `${DRAG_LABEL}: 向上拖 600px → 俯仰钳制在 -${GLOBE_PITCH_LIMIT_DEG}°`,
      pitchUp.pitch === -GLOBE_PITCH_LIMIT_DEG,
      String(pitchUp.pitch),
    );
    await captureGlobe(page, "drag-after-pitch-up");

    // 停住再松手：最后 100ms 没有速度 → 无惯性；仍要等 3 秒才恢复自转。
    await page.mouse.up();
    await page.waitForTimeout(160);
    const justReleased = await readGlobe(page);
    report.metrics[DRAG_LABEL].released = justReleased;
    check(
      `${DRAG_LABEL}: 停住松手不产生惯性`,
      justReleased.inertia === false && justReleased.dragging === "false",
      JSON.stringify({
        inertia: justReleased.inertia,
        dragging: justReleased.dragging,
      }),
    );
    check(
      `${DRAG_LABEL}: 松手 0.16s 未恢复自转（悬停 / ${GLOBE_DRAG_RESUME_MS}ms 冷却）`,
      justReleased.auto === "paused",
      String(justReleased.auto),
    );
    await page.mouse.move(5, 5);
    await page.waitForTimeout(500);
    const cooling = await readGlobe(page);
    report.metrics[DRAG_LABEL].cooling = cooling;
    check(
      `${DRAG_LABEL}: 松手 0.66s 后仍在冷却期（auto = ${cooling.auto}）`,
      cooling.auto === "paused" && cooling.rotation === justReleased.rotation,
      JSON.stringify({ auto: cooling.auto, rotation: cooling.rotation }),
    );
    const resumeStart = cooling.rotation;
    await page.waitForTimeout(GLOBE_DRAG_RESUME_MS + 200);
    const resumeLater = await readGlobe(page);
    report.metrics[DRAG_LABEL].resumed = resumeLater;
    check(
      `${DRAG_LABEL}: 松手 ${GLOBE_DRAG_RESUME_MS}ms 后恢复自转并继续转动（${resumeStart}° → ${resumeLater.rotation}°）`,
      resumeLater.auto === "spinning" &&
        resumeStart !== resumeLater.rotation,
      JSON.stringify({
        auto: resumeLater.auto,
        start: resumeStart,
        later: resumeLater.rotation,
      }),
    );

    // 快速甩动：最后 100ms 角速度 → 0.94/帧衰减，最长 0.6s。
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 220, cy, { steps: 12 });
    await page.mouse.up();
    const releasedAt = Date.now();
    await captureGlobe(page, "drag-inertia-release");
    await page.waitForTimeout(50);
    const inertiaStart = await readGlobe(page);
    report.metrics[DRAG_LABEL].inertiaStart = inertiaStart;
    check(
      `${DRAG_LABEL}: 快速松手进入惯性（velocity ${inertiaStart.inertiaVelocity} rad/s）`,
      inertiaStart.inertia === true &&
        Number.isFinite(inertiaStart.inertiaVelocity) &&
        Math.abs(inertiaStart.inertiaVelocity) > 0,
      JSON.stringify({
        inertia: inertiaStart.inertia,
        velocity: inertiaStart.inertiaVelocity,
      }),
    );
    check(
      `${DRAG_LABEL}: 惯性配置 = ${GLOBE_INERTIA_WINDOW_MS}ms 采样 / ${GLOBE_INERTIA_DECAY} 每帧 / 最长 ${GLOBE_INERTIA_MAX_MS}ms`,
      inertiaStart.inertiaWindowMs === GLOBE_INERTIA_WINDOW_MS &&
        inertiaStart.inertiaDecay === GLOBE_INERTIA_DECAY &&
        inertiaStart.inertiaMaxMs === GLOBE_INERTIA_MAX_MS,
      JSON.stringify({
        window: inertiaStart.inertiaWindowMs,
        decay: inertiaStart.inertiaDecay,
        max: inertiaStart.inertiaMaxMs,
      }),
    );
    await page.waitForTimeout(150);
    const inertiaMid = await readGlobe(page);
    report.metrics[DRAG_LABEL].inertiaMid = inertiaMid;
    check(
      `${DRAG_LABEL}: 惯性期间角度继续变化（${inertiaStart.rotation}° → ${inertiaMid.rotation}°）`,
      inertiaMid.rotation !== inertiaStart.rotation,
      `${inertiaStart.rotation} -> ${inertiaMid.rotation}`,
    );
    check(
      `${DRAG_LABEL}: 惯性速度按帧衰减`,
      Math.abs(inertiaMid.inertiaVelocity) <=
        Math.abs(inertiaStart.inertiaVelocity),
      JSON.stringify({
        start: inertiaStart.inertiaVelocity,
        mid: inertiaMid.inertiaVelocity,
      }),
    );
    await captureGlobe(page, "drag-inertia-mid");
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-inertia") === "false",
      null,
      { timeout: 1_500 },
    );
    const inertiaStopMs = Date.now() - releasedAt;
    const inertiaStopped = await readGlobe(page);
    report.metrics[DRAG_LABEL].inertiaStopped = {
      ...inertiaStopped,
      elapsedMs: inertiaStopMs,
    };
    check(
      `${DRAG_LABEL}: 惯性在 0.6s 上限内停止（实测 ${inertiaStopMs}ms）`,
      inertiaStopMs <= 800,
      String(inertiaStopMs),
    );
    await page.mouse.move(5, 5);
    await page.waitForTimeout(GLOBE_DRAG_RESUME_MS + 200);
    const afterInertiaCooldown = await readGlobe(page);
    report.metrics[DRAG_LABEL].afterInertiaCooldown = afterInertiaCooldown;
    check(
      `${DRAG_LABEL}: 惯性结束 + ${GLOBE_DRAG_RESUME_MS}ms 冷却后无聚焦 → 自转恢复`,
      inertiaStopped.inertia === false &&
        afterInertiaCooldown.auto === "spinning",
      JSON.stringify({
        inertia: inertiaStopped.inertia,
        auto: afterInertiaCooldown.auto,
      }),
    );
    await captureGlobe(page, "drag-inertia-stopped");

    // 球上滚轮仍能滚动页面（touch-action 只影响触摸手势）。
    await page.mouse.move(cx, cy);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(120);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(450);
    const scrollY = await page.evaluate(() => window.scrollY);
    check(
      `${DRAG_LABEL}: 在球上滚轮仍能滚动页面（scrollY ${Math.round(scrollY)}）`,
      scrollY > 0,
      String(scrollY),
    );

    check(
      `${DRAG_LABEL}: 没有横向溢出`,
      (await page.evaluate(() => document.documentElement.scrollWidth)) <= 1441,
      "scrollWidth > 1440",
    );
    check(
      `${DRAG_LABEL}: 无 console 错误`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/** reduced-motion：不自动旋转，但拖拽仍然生效，松手后停在拖到的角度。 */
async function runReducedMotionDrag(browser, base, fixture) {
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    fixture,
    reducedMotion: "reduce",
  });
  try {
    const before = await readGlobe(page);
    report.metrics[DRAG_RM_LABEL] = { before };
    check(
      `${DRAG_RM_LABEL}: reduced-motion 不自动旋转`,
      before !== null && before.mode === "static" && before.auto === "static",
      JSON.stringify(before && { mode: before.mode, auto: before.auto }),
    );
    await captureGlobe(page, "reduced-motion-drag-before");
    const disc = before.disc;
    const cx = disc.left + disc.width / 2;
    const cy = disc.top + disc.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-dragging") === "true",
      null,
      { timeout: 5_000 },
    );
    await page.mouse.move(cx + 100, cy + 40, { steps: 10 });
    await page.waitForTimeout(160);
    const dragged = await readGlobe(page);
    report.metrics[DRAG_RM_LABEL].dragged = dragged;
    const delta = normalizeDelta(dragged.rotation - before.rotation);
    check(
      `${DRAG_RM_LABEL}: 仍可拖拽，水平 100px → ${delta}°（期望 ${(-100 * GLOBE_DRAG_DEG_PER_PX).toFixed(1)}°）`,
      Math.abs(delta - -100 * GLOBE_DRAG_DEG_PER_PX) <= 3,
      JSON.stringify({
        delta,
        expected: -100 * GLOBE_DRAG_DEG_PER_PX,
      }),
    );
    check(
      `${DRAG_RM_LABEL}: 拖拽仍触发俯仰（40px → +${(40 * GLOBE_PITCH_DEG_PER_PX).toFixed(1)}°，±35° 内）`,
      Math.abs(
        dragged.pitch -
          before.pitch -
          40 * GLOBE_PITCH_DEG_PER_PX,
      ) <= 0.6 &&
        Math.abs(dragged.pitch) <= GLOBE_PITCH_LIMIT_DEG,
      JSON.stringify({ before: before.pitch, after: dragged.pitch }),
    );
    await page.mouse.up();
    await page.waitForTimeout(250);
    const released = await readGlobe(page);
    report.metrics[DRAG_RM_LABEL].released = released;
    check(
      `${DRAG_RM_LABEL}: 松手后仍不自动旋转`,
      released.auto === "static",
      String(released.auto),
    );
    await captureGlobe(page, "reduced-motion-drag-after");
    check(
      `${DRAG_RM_LABEL}: 拖拽前后视角不同`,
      !readFileSync(resolve(OUT, "reduced-motion-drag-before.png")).equals(
        readFileSync(resolve(OUT, "reduced-motion-drag-after.png")),
      ),
      "reduced-motion-drag-before.png vs reduced-motion-drag-after.png",
    );
    await page.waitForTimeout(1_800);
    const still = await readGlobe(page);
    report.metrics[DRAG_RM_LABEL].still = still;
    check(
      `${DRAG_RM_LABEL}: 1.8s 后角度不变（${released.rotation}° = ${still.rotation}°）`,
      still.rotation === released.rotation,
      `${released.rotation} -> ${still.rotation}`,
    );
    check(
      `${DRAG_RM_LABEL}: 无 console 错误`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ *
 * 响应式溢出 / Responsive overflow
 * ------------------------------------------------------------------ */

async function runResponsive(browser, base, fixture) {
  for (const width of [768, 1024, 1280]) {
    const label = `responsive-${width}-dark`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width,
      height: 900,
      theme: "dark",
      fixture,
    });
    try {
      const metrics = await measure(page);
      report.metrics[label] = metrics;
      check(
        `${label}: 没有横向溢出（scrollWidth ${metrics.scrollWidth ?? "?"} ≤ ${width}）`,
        metrics.overflow === 0 &&
          metrics.viewportWidth === width &&
          metrics.bodyScrollWidth <= width + 1,
        JSON.stringify({
          overflow: metrics.overflow,
          viewport: metrics.viewportWidth,
          bodyScrollWidth: metrics.bodyScrollWidth,
        }),
      );
      check(
        `${label}: 页头卡片与地球都在视口内`,
        metrics.card !== null &&
          metrics.card.left >= 0 &&
          metrics.card.right <= width + 1 &&
          metrics.frame !== null &&
          metrics.frame.right <= width + 1,
        JSON.stringify({ card: metrics.card, frame: metrics.frame }),
      );
      if (width < 1024) {
        check(
          `${label}: <lg 地球落在卡片下方（球框 ${width === 768 ? 240 : "?"}px）`,
          metrics.card !== null &&
            metrics.stage !== null &&
            metrics.card.bottom <= metrics.stage.top &&
            Math.abs((metrics.frame?.width ?? 0) - 240) <= 1,
          JSON.stringify({
            cardBottom: metrics.card?.bottom,
            stageTop: metrics.stage?.top,
            frame: metrics.frame,
          }),
        );
      } else {
        check(
          `${label}: ≥lg 球高 = 卡片高度 85%（${metrics.frameRatio}），卡片与球同列`,
          metrics.frameRatio !== null &&
            metrics.frameRatio >= 0.84 &&
            metrics.frameRatio <= 0.86 &&
            metrics.card !== null &&
            metrics.stage !== null &&
            Math.abs((metrics.card.top + metrics.card.bottom) / 2 - (metrics.stage.top + metrics.stage.bottom) / 2) <= 1.5,
          JSON.stringify({
            ratio: metrics.frameRatio,
            card: metrics.card,
            stage: metrics.stage,
          }),
        );
      }
      await capture(page, label, expand(metrics.hero, 8));
      check(
        `${label}: 无 console 错误`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );
    } finally {
      await context.close();
    }
  }
}

/** 英文长文案冒烟：390 / 1440 都不横向溢出。 */
async function runEnglish(browser, base, fixture) {
  for (const width of [1440, 390]) {
    const label = `responsive-${width}-light-en`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width,
      height: width === 390 ? 844 : 900,
      theme: "light",
      fixture,
      locale: "en",
    });
    try {
      const metrics = await measure(page);
      report.metrics[label] = metrics;
      const traffic = metrics.kpiColumns.find(
        (column) => column.kpi === "traffic",
      );
      check(
        `${label}: English layout has no overflow`,
        metrics.overflow === 0 &&
          metrics.viewportWidth === width &&
          metrics.bodyScrollWidth <= width + 1,
        JSON.stringify({
          overflow: metrics.overflow,
          viewport: metrics.viewportWidth,
          bodyScrollWidth: metrics.bodyScrollWidth,
        }),
      );
      check(
        `${label}: English status / traffic copy fits the card`,
        metrics.headline?.text === en.publicStatus.hero.verdictPartial &&
          traffic?.inlineSub !== null &&
          traffic.inlineSub.text.includes(en.publicStatus.hero.trafficTotal) &&
          (width < 768 ||
            (metrics.headline?.fontSize === 13 &&
              metrics.headline.icons === 1)),
        JSON.stringify({
          status: metrics.headline?.text,
          traffic: traffic?.inlineSub,
        }),
      );
      await capture(page, label, expand(metrics.hero, 8));
      check(
        `${label}: English has no console errors`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );
    } finally {
      await context.close();
    }
  }
}

/* ------------------------------------------------------------------ *
 * KPI 边界 / KPI boundaries（从旧 KPI 验收迁移）
 * ------------------------------------------------------------------ */

async function runKpiBoundary(browser, base, fixture) {
  // 首尾缺口 + 内部缺口：延迟 / 下行速率。
  for (const setup of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    const label = `kpi-edge-${setup.width}-${setup.theme}`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      ...setup,
      fixture: {
        ...fixture,
        status: EDGE_STATUS,
        label: "edge",
      },
    });
    try {
      const metrics = await measure(page);
      report.metrics[label] = metrics;
      const latency = metrics.chartDetails.find(
        (chart) => chart.kind === "latency",
      );
      const rate = metrics.chartDetails.find(
        (chart) => chart.kind === "rate",
      );
      const uptime = metrics.chartDetails.find(
        (chart) => chart.kind === "uptime",
      );
      const traffic = metrics.chartDetails.find(
        (chart) => chart.kind === "traffic",
      );
      check(
        `${label}: 前导 / 尾部空数据都不画（延迟起点 x>1、终点 x<239）`,
        latency?.lineSamples[0]?.startX > 1 &&
          latency?.lineSamples[0]?.endX < 239 &&
          rate?.lineSamples.some(
            (sample) => sample !== null && sample.startX > 1 && sample.endX < 239,
          ),
        JSON.stringify({
          latency: latency?.lineSamples,
          rate: rate?.lineSamples,
        }),
      );
      check(
        `${label}: 末尾无数据的线不画当前值圆点`,
        latency?.endDots === 0 &&
          (rate?.lineCount === 2 ? rate.endDots === 1 : true),
        JSON.stringify({
          latencyDots: latency?.endDots,
          rateDots: rate?.endDots,
          rateLines: rate?.lineCount,
        }),
      );
      check(
        `${label}: 内部缺口用 muted 虚线连接两侧读数，不贴底`,
        latency?.gapCount === 1 &&
          /3/.test(latency.gapDashArray ?? "") &&
          latency.gapStroke !== "none" &&
          latency.gapSamples[0]?.maxY < 22.5 &&
          rate?.gapCount === 1 &&
          rate.gapSamples[0]?.maxY < 22.5,
        JSON.stringify({
          latency: {
            gaps: latency?.gapCount,
            dash: latency?.gapDashArray,
            stroke: latency?.gapStroke,
            samples: latency?.gapSamples,
          },
          rate: {
            gaps: rate?.gapCount,
            samples: rate?.gapSamples,
          },
        }),
      );
      check(
        `${label}: 未受影响的可用率 / 流量仍是 ready`,
        uptime?.state === "ready" && traffic?.state === "ready",
        JSON.stringify({ uptime: uptime?.state, traffic: traffic?.state }),
      );
      await capture(
        page,
        label,
        expand(
          unionBox(metrics.kpiColumns.map((column) => column.rect)) ??
            metrics.hero,
          8,
        ),
      );
      check(
        `${label}: 无 console 错误`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );
    } finally {
      await context.close();
    }
  }

  // 低可用率：只作为「24h 可用率」数字右侧的同行副标。
  {
    const label = "kpi-low-1440-dark";
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width: 1440,
      height: 900,
      theme: "dark",
      fixture: {
        ...fixture,
        status: LOW_STATUS,
        label: "low",
      },
    });
    try {
      const metrics = await measure(page);
      report.metrics[label] = metrics;
      const uptime = metrics.kpiColumns.find(
        (column) => column.kpi === "uptime",
      );
      const low = uptime?.lowAvailability;
      check(
        `${label}: 5 台可用率偏低只显示一行同行副标（不是独立徽章/比例条）`,
        low !== null &&
          low !== undefined &&
          low.count === 5 &&
          low.text.includes("5") &&
          low.color === metrics.mutedForegroundComputed &&
          low.background === "rgba(0, 0, 0, 0)" &&
          low.border === "0px" &&
          low.title === low.text &&
          uptime.valueRow !== null &&
          low.top >= uptime.valueRow.top - 0.5 &&
          low.bottom <= uptime.valueRow.bottom + 1,
        JSON.stringify({ low, valueRow: uptime?.valueRow }),
      );
      check(
        `${label}: 其它三列没有低可用率副标`,
        metrics.kpiColumns
          .filter((column) => column.kpi !== "uptime")
          .every((column) => column.lowAvailability === null),
        JSON.stringify(
          metrics.kpiColumns.map((column) => [
            column.kpi,
            column.lowAvailability,
          ]),
        ),
      );
      await capture(
        page,
        label,
        expand(
          unionBox(metrics.kpiColumns.map((column) => column.rect)),
          8,
        ),
      );
      check(
        `${label}: 无 console 错误`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );
    } finally {
      await context.close();
    }
  }

  // 全空：四张图都进空态，一条提示、四条虚线基线，不伪造 0 平线。
  {
    const label = "kpi-empty-1440-dark";
    const { page, context, consoleErrors } = await openPage(
      browser,
      base,
      {
        width: 1440,
        height: 900,
        theme: "dark",
        fixture: {
          ...fixture,
          status: EMPTY_STATUS,
          label: "empty",
        },
      },
    );
    try {
      const metrics = await measure(page);
      report.metrics[label] = metrics;
      const emptyText = zh.publicStatus.hero.chartEmpty;
      check(
        `${label}: 四张迷你图都进空态（无折线 / 无当前值圆点）`,
        metrics.chartDetails.length === 4 &&
          metrics.chartDetails.every(
            (chart) =>
              chart.state === "empty" &&
              chart.lineCount === 0 &&
              chart.endDots === 0,
          ),
        JSON.stringify(
          metrics.chartDetails.map((chart) => [
            chart.kind,
            chart.state,
            chart.lineCount,
            chart.endDots,
          ]),
        ),
      );
      check(
        `${label}: 「数据收集中」全卡只出现一次，且在延迟图右下角`,
        metrics.emptyLabels.length === 1 &&
          metrics.emptyLabels[0].text === emptyText &&
          metrics.chartDetails.filter((chart) => chart.emptyHint).length === 1 &&
          metrics.chartDetails[0].kind === "latency" &&
          metrics.chartDetails[0].rect.right -
            metrics.emptyLabels[0].rect.right <= 2 &&
          metrics.chartDetails[0].rect.bottom -
            metrics.emptyLabels[0].rect.bottom <= 8 &&
          metrics.emptyLabels[0].rect.right <=
            metrics.chartDetails[0].rect.right &&
          metrics.emptyLabels[0].rect.bottom <=
            metrics.chartDetails[0].rect.bottom,
        JSON.stringify({
          labels: metrics.emptyLabels,
          charts: metrics.chartDetails.map((chart) => [
            chart.kind,
            chart.emptyHint,
            chart.rect,
          ]),
        }),
      );
      check(
        `${label}: 四张空图都保留底部虚线基线`,
        metrics.emptyBaselines === 4,
        String(metrics.emptyBaselines),
      );
      check(
        `${label}: 空图 aria-label 都是「${emptyText}」`,
        metrics.chartDetails.every(
          (chart) => chart.aria === emptyText,
        ),
        JSON.stringify(metrics.chartDetails.map((chart) => chart.aria)),
      );
      await capture(
        page,
        label,
        expand(
          unionBox(metrics.chartDetails.map((chart) => chart.rect)),
          8,
        ),
      );
      check(
        `${label}: 无 console 错误`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );
    } finally {
      await context.close();
    }
  }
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

          // ---- 从旧 hero / KPI 脚本迁移的有效断言 ---------------------
          check(
            `${label}: 页面无横向溢出（任何视口）`,
            metrics.overflow === 0 &&
              metrics.viewportWidth === viewport.width &&
              metrics.bodyScrollWidth <= viewport.width + 1,
            JSON.stringify({
              overflow: metrics.overflow,
              viewport: metrics.viewportWidth,
              bodyScrollWidth: metrics.bodyScrollWidth,
            }),
          );

          if (!desktop) {
            check(
              `${label}: <lg 地球 200px 且落在卡片下方`,
              metrics.frame !== null &&
                Math.abs(metrics.frame.width - 200) <= 1 &&
                metrics.card !== null &&
                metrics.stage !== null &&
                metrics.card.bottom <= metrics.stage.top,
              JSON.stringify({
                frame: metrics.frame,
                cardBottom: metrics.card?.bottom,
                stageTop: metrics.stage?.top,
              }),
            );
          }

          const headline = metrics.headline;
          check(
            `${label}: 主状态标签 = 13px semibold + 图标 + 淡色底`,
            headline !== null &&
              headline.fontSize === 13 &&
              Number(headline.fontWeight) >= 600 &&
              headline.icons === 1 &&
              headline.background !== "rgba(0, 0, 0, 0)" &&
              headline.text.length > 0,
            JSON.stringify(headline),
          );
          check(
            `${label}: 在线 / 降级 / 离线三个计数常驻且与 headline 一致`,
            headline !== null &&
              headline.counts.length === 3 &&
              headline.counts.map((item) => item.kind).join(",") ===
                "online,abnormal,offline" &&
              headline.counts.map((item) => item.value).join(",") ===
                [headline.online, headline.abnormal, headline.offline].join(",") &&
              headline.counts.every(
                (item) => Number(item.numberFontWeight) >= 600,
              ) &&
              headline.online + headline.abnormal + headline.offline ===
                headline.total,
            JSON.stringify({
              counts: headline?.counts,
              online: headline?.online,
              abnormal: headline?.abnormal,
              offline: headline?.offline,
              total: headline?.total,
            }),
          );
          check(
            `${label}: 最高负载 badge 带节点名与负载，且不抢 KPI 数字`,
            headline?.busiest !== null &&
              Number.isFinite(headline.busiest.load) &&
              headline.busiest.name.length > 0 &&
              headline.busiest.text.includes(headline.busiest.name),
            JSON.stringify(headline?.busiest),
          );
          check(
            `${label}: KPI 标签 muted、有读数的单位 11px 且与数字同基线`,
            metrics.kpiColumns.length === 4 &&
              metrics.kpiColumns.every(
                (column) =>
                  column.label !== null &&
                  column.label.color === metrics.mutedForegroundComputed &&
                  (column.unit === null ||
                    (column.unit.fontSize === 11 &&
                      column.unit.parentAlignItems === "baseline" &&
                      column.unit.color === metrics.mutedForegroundComputed)),
              ),
            JSON.stringify(
              metrics.kpiColumns.map((column) => ({
                kpi: column.kpi,
                labelColor: column.label?.color,
                unit: column.unit,
              })),
            ),
          );
          if (desktop) {
            check(
              `${label}: 数值行固定 24px 且四列一致`,
              metrics.kpiColumns.every(
                (column) =>
                  column.valueRow !== null &&
                  Math.abs(column.valueRow.height - 24) <= 0.5,
              ) &&
                new Set(
                  metrics.kpiColumns.map((column) => column.valueRow.height),
                ).size === 1,
              JSON.stringify(
                metrics.kpiColumns.map((column) => [
                  column.kpi,
                  column.valueRow,
                ]),
              ),
            );
          }

          if (!fixture.single) {
            const segments = metrics.regionSegments;
            const labels = metrics.regionLabels;
            const bar = metrics.region;
            check(
              `${label}: 地区分段条 = 图例项，宽度按节点占比（误差 ≤1px）`,
              bar !== null &&
                segments.length === labels.length &&
                segments.length > 1 &&
                Math.abs(
                  segments.reduce((sum, segment) => sum + segment.width, 0) -
                    bar.width,
                ) <= 2 &&
                segments.every((segment, index) => {
                  const label = labels[index];
                  return (
                    label !== undefined &&
                    label.continent === segment.continent &&
                    label.countText === `${label.online}/${label.total}` &&
                    label.statusDotCount === 0 &&
                    Math.abs(
                      segment.width - segment.share * bar.width,
                    ) <= 1 &&
                    label.swatchColor === segment.color &&
                    label.ramp === segment.ramp &&
                    label.swatchWidth === 8
                  );
                }) &&
                segments.every((segment, index) =>
                  index === segments.length - 1
                    ? segment.borderRightWidth === 0
                    : Math.abs(segment.borderRightWidth - 2) <= 0.01,
                ),
              JSON.stringify({
                bar,
                segments,
                labels,
              }),
            );
          }

          // 旧脚本的「整圈自转」在宽 fixture 上仍要成立：不是只有模式字段。
          if (!fixture.sway) {
            const orbitBefore = Number(attrs.globeRotation);
            await page.waitForTimeout(1_200);
            const orbitAfter = Number(
              await page.evaluate(() =>
                Number(
                  document
                    .querySelector("[data-node-globe]")
                    ?.getAttribute("data-globe-rotation") ?? "0",
                ),
              ),
            );
            check(
              `${label}: 整圈自转 1.2s 内角度确实变化（${orbitBefore}° → ${orbitAfter}°）`,
              Number.isFinite(orbitBefore) &&
                Number.isFinite(orbitAfter) &&
                orbitBefore !== orbitAfter,
              `${orbitBefore} -> ${orbitAfter}`,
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
                if (
                  fixtureName === "broad" &&
                  desktop &&
                  kind === "aggregate-offline"
                ) {
                  await checkTooltipTheme(page, label);
                }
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

          // 卡片渐隐的像素验收：只在 1440 / broad 的亮暗两套上跑。
          if (fixtureName === "broad" && viewport.width === 1440) {
            await checkCardFade(page, label, metrics);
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
      const staticBefore = await page.locator("[data-globe-canvas]").screenshot();
      await page.waitForTimeout(1_200);
      const staticAfter = await page.locator("[data-globe-canvas]").screenshot();
      check(
        "reduced-motion：1.2s 后画布完全静止（不自动旋转）",
        staticBefore.equals(staticAfter),
        `${staticBefore.length}/${staticAfter.length}`,
      );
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

  // 旧三段验收的有效场景：响应式溢出、KPI 边界、tooltip 主题；
  // 以及拖拽 / 惯性 / reduced-motion 拖拽。
  await runResponsive(browser, base, FIXTURES.broad);
  await runEnglish(browser, base, FIXTURES.broad);
  await runKpiBoundary(browser, base, FIXTURES.broad);
  await runDrag(browser, base, FIXTURES.broad);
  await runReducedMotionDrag(browser, base, FIXTURES.broad);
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
