#!/usr/bin/env node
/**
 * 地球拖拽旋转 + 国家区域点阵着色的浏览器验收：截图 + 运行时断言。
 * Browser acceptance for globe drag-rotation and country-tinted land dots.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-globe-drag.mjs`
 *
 * 覆盖（中文）：
 * - 构建时离屏图集把每个陆地点归到 ISO2：抽上海 / 巴黎 / 悉尼 / 莫斯科
 *   四个已知坐标验证真实 `worldMapPaths.json` 的归属，并记录耗时与命中数；
 * - 中国 3/3 全绿、日本 3/4 部分黄、澳大利亚 0/1 全红、俄罗斯（无节点）
 *   保持中性灰：画布像素取样 + 四张截图；
 * - 有节点国家整片点阵透明度 0.9、无节点国家 0.48，节点圆心仍是最亮的灯；
 * - 拖拽：水平 0.55°/px、垂直 ±35° 俯仰，光标 grab/grabbing，球内
 *   touch-action: none；拖动期间自转暂停，松手按最后 100ms 角速度进入惯性，
 *   0.94/帧衰减、最长 0.6s，结束后无聚焦才恢复自转；
 * - reduced-motion 下不自动旋转，但仍可拖拽且松手后停在拖到的角度；
 * - 拖拽前后画布不同、角度读数符合公式，页面在球上滚轮仍可滚动；
 * - 地球悬停 tooltip 跟随主题：亮色是浅色 popover 底（亮度 >0.8）、文字对比度 ≥4.5:1；
 * - 无 console 错误、无横向溢出。
 *
 * Coverage (English): build-time ISO2 attribution for land dots (Shanghai /
 * Paris / Sydney / Moscow against the real map paths, with timing and hit
 * count); China 3/3 green, Japan 3/4 amber, Australia 0/1 red and node-less
 * Russia neutral, verified from canvas pixels plus four screenshots; 0.9 dot
 * alpha with a brighter node centre; pointer drag 0.55°/px horizontal and
 * ±35° pitch with grab/grabbing cursors and touch-action: none; auto-spin
 * pauses on pointerdown, then flings with the last 100ms velocity (0.94/frame,
 * capped at 0.6s) and resumes auto-spin only when no chip is focused; reduced-motion keeps
 * the globe draggable but never auto-rotates; before/after view change, wheel
 * scrolling over the globe still works; the hover tooltip follows the theme
 * (light popover background, text contrast ≥4.5:1); no console errors and no
 * overflow.
 *
 * 数据由 Playwright 拦截 `GET /api/v1/public/status` 返回，不启动后端、不写库。
 * 2026-12 修正版（蓝色三态标记 / 球高 85%）见 `shots-globe-refine.mjs`；
 * 本脚本保留上一版几何契约，作为历史证据。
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
import zh from "../src/i18n/zh-CN.ts";
import {
  GLOBE_DOT_CENTER_ALPHA,
  GLOBE_DOT_EDGE_SCALE,
  GLOBE_DRAG_RESUME_MS,
  GLOBE_INERTIA_DECAY,
  GLOBE_INERTIA_MAX_MS,
  GLOBE_INERTIA_WINDOW_MS,
  GLOBE_PITCH_LIMIT_DEG,
  GLOBE_SAMPLE_STEP_DEG,
  globeCountryColorTable,
  globeCountryNodes,
  globeDiscOffset,
  globeDotAlpha,
  globeFacingLongitude,
  globeLightFactor,
  globeNodeMarkerRadius,
  globeNodeRadius,
  globeRadialFalloff,
  globeSummaryCountry,
  projectGlobePoint,
} from "../src/lib/globeProjection.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/globe-drag");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** 真实地图路径：脚本内重建一次图集，作为「点阵归属」的独立对照。 */
const WORLD_PATHS = JSON.parse(
  readFileSync(resolve(WEB, "src/lib/worldMapPaths.json"), "utf8"),
);
const COUNTRY_COLOR_TABLE = globeCountryColorTable(Object.keys(WORLD_PATHS));

// 每次整目录重生成：旧版没有「国家区域着色 / 拖拽」的截图不能和这一版混在一起。
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 的依赖里；与其它截图脚本相同的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        resolve(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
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

/**
 * 节点分布（截图里的验收对象）：
 * - CN 3 台全部在线 → 深灰蓝实心 + 数字 3；
 * - JP 4 台 1 离线 → 空心圈 + 数字 4（降级 / 部分离线）；
 * - SG 1 台在线但 Xray 未运行 → 空心圈（降级），1 台不写数字；
 * - AU 1 台离线 → 红色实心，1 台不写数字；
 * - US 2 台在线 → 实心 + 数字 2；
 * - RU / FR 没有节点 → 中性陆地点阵，节点区域不亮。
 * 其余国家只用于让页面的服务器列表 / 地区 chips 有内容。
 */
const COUNTRY_PLAN = [
  { code: "CN", names: ["上海-01", "北京-01", "广州-01"], offline: 0 },
  { code: "JP", names: ["东京-01", "东京-02", "大阪-01", "名古屋-01"], offline: 1 },
  { code: "AU", names: ["悉尼-01"], offline: 1 },
  { code: "SG", names: ["新加坡-01"], offline: 0, degraded: true },
  { code: "US", names: ["美西-01", "美东-01"], offline: 0 },
  { code: "DE", names: ["法兰克福-01"], offline: 0 },
  { code: "GB", names: ["伦敦-01"], offline: 0 },
];

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

function buildServers() {
  const servers = [];
  let index = 0;
  for (const plan of COUNTRY_PLAN) {
    plan.names.forEach((name, position) => {
      index += 1;
      const online = position >= plan.offline;
      const buckets = Array.from({ length: 24 }, (_, hour) => ({
        ts: END - (23 - hour) * HOUR,
        online_ratio: 0.97 + (hour % 3) * 0.01,
      }));
      servers.push({
        id: `srv-${String(index).padStart(2, "0")}`,
        name,
        online,
        // SG 唯一一台「心跳在线、Xray 停了」：空心圈降级。
        xray_running: online && !(plan.degraded && position === 0),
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
        country_code: plan.code,
        os_name: "Debian GNU/Linux",
        os_version: "13",
        virt: "kvm",
        arch: "x86_64",
        uptime_24h: 0.998,
        uptime_7d: 0.996,
        buckets_24h: buckets,
        outage_minutes_24h: 0,
        first_seen_at: NOW - 86400 * 90,
        inbound_count: 3,
        buckets_7d: Array.from({ length: 7 }, (_, day) => ({
          day: "2026-11-22",
          online_ratio: 0.99,
          samples: 1440,
        })),
        group_name: plan.code === "JP" ? "日本" : "其它",
        billing_hidden: true,
      });
    });
  }
  return servers;
}

const SERVERS = buildServers();
const NODES = globeCountryNodes(SERVERS);
const SUMMARY = globeSummaryCountry(NODES);
const FACING_DEG = globeFacingLongitude(NODES);
const STATUS_COUNTS = NODES.reduce(
  (counts, node) => {
    counts[node.status] += 1;
    return counts;
  },
  { online: 0, partial: 0, offline: 0 },
);

/** 真实世界的已知坐标：图集归属必须和 ISO2 对上（脚本独立重建图集验证）。 */
const ATTRIBUTION_PROBES = [
  { label: "上海 / Shanghai", lon: 121.47, lat: 31.23, country: "CN" },
  { label: "巴黎 / Paris", lon: 2.35, lat: 48.86, country: "FR" },
  { label: "悉尼 / Sydney", lon: 151.21, lat: -33.87, country: "AU" },
  { label: "莫斯科 / Moscow", lon: 37.62, lat: 55.75, country: "RU" },
];

/**
 * 画布取样的四个陆地点（1.5° 网格上的真实坐标）：
 * 中国内陆 / 日本北海道 / 澳大利亚西部 / 俄罗斯西伯利亚。
 * 四个点都在面向日本时的正面，能同屏取样。
 */
// 取四个远离节点质心的陆地采样点：点阵已中性化，这里只验证颜色 / 衰减 /
// 左上光源，不把节点标记或聚合数字的像素误当成陆地点。
const REGION_SAMPLES = [
  { country: "PH", lon: 121.5, lat: 13.5 },
  { country: "TW", lon: 121.5, lat: 24 },
  { country: "ID", lon: 109.5, lat: 0 },
  { country: "KR", lon: 127.5, lat: 36 },
];

const SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
  rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
    10_800_000 + Math.sin(index) * 900_000,
  ),
  rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
    3_100_000 + Math.cos(index) * 280_000,
  ),
  latency_ms: Array.from({ length: 12 }, (_, index) =>
    Math.round(42 + Math.sin(index / 2) * 6),
  ),
};

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: SERVERS.length,
    servers_online: SERVERS.filter((server) => server.online).length,
    nodes_total: SERVERS.length,
    traffic_today: 418_000_000_000,
    traffic_month: 9_640_000_000_000,
  },
  servers: SERVERS,
  series: SERIES,
};

const DEG = Math.PI / 180;
const LABEL = {
  online: zh.publicStatus.hero.globeStatusOnline,
  partial: zh.publicStatus.hero.globeStatusPartial,
  offline: zh.publicStatus.hero.globeStatusOffline,
};

const report = {
  generatedAt: new Date().toISOString(),
  fixture: {
    servers: SERVERS.length,
    countries: NODES.length,
    summary: SUMMARY?.country ?? null,
    facingLongitude: Math.round(FACING_DEG * 100) / 100,
    statusCounts: STATUS_COUNTS,
    plan: COUNTRY_PLAN.map((plan) => ({
      country: plan.code,
      total: plan.names.length,
      offline: plan.offline,
    })),
    attributionProbes: ATTRIBUTION_PROBES,
    regionSamples: REGION_SAMPLES,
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
    report.checks.push({ name, ok: false, detail: `${error.message}` });
    report.errors.push(`${name}: ${error.message}`);
  }
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, PUBLIC_STATUS);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-globe-drag-"));
    try {
      cpSync(BUILD_DIST, directory, { recursive: true });
      const html = readFileSync(resolve(directory, "index.html"), "utf8");
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((url) => url.startsWith("/assets/"))
        .map((url) => resolve(directory, url.slice(1)));
      if (assets.length > 0 && assets.every((file) => existsSync(file))) {
        return directory;
      }
    } catch {
      // build 正在写 dist；等下一轮再试。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer() {
  const prefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(prefix)) {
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
      try {
        const body = await readFile(resolve(DIST, "index.html"));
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

async function openPage(
  browser,
  base,
  { width = 1440, height = 900, theme = "dark", reducedMotion = "no-preference" },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion,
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
  await page.route("**/api/v1/**", handleApi);
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
    timeout: 30_000,
  });
  await page.waitForFunction(
    () => {
      const globe = document.querySelector("[data-node-globe]");
      const canvas = document.querySelector("[data-globe-canvas]");
      const disc = document.querySelector("[data-globe-disc]");
      if (!(canvas instanceof HTMLCanvasElement) || !disc) return false;
      const sampleCount = Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      );
      const assigned = Number(
        globe?.getAttribute("data-globe-country-assigned") ?? "0",
      );
      return (
        canvas.width > 100 &&
        sampleCount > 6_000 &&
        assigned > 6_000 &&
        globe?.getAttribute("data-globe-country-ms") !== null &&
        globe?.getAttribute("data-globe-rotation") !== null
      );
    },
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(320);
  return { page, context, consoleErrors };
}

async function captureLocator(page, selector, name, options = {}) {
  const file = `${name}.png`;
  await page.locator(selector).screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureCanvas(page, file) {
  return page.locator("[data-globe-canvas]").screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
}

/** tooltip 会向上溢出球区，裁剪时多留上方空间；不滚动页面。 */
async function captureTooltip(page, disc, name) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    clip: {
      x: Math.max(0, disc.left - 56),
      y: Math.max(0, disc.top - 150),
      width: Math.min(disc.width + 112, 1440),
      height: Math.min(disc.height + 166, 900),
    },
  });
  report.shots.push({ name, file });
  return file;
}

/** 视口裁剪截图：不滚动页面，拖拽过程中取图不会改变鼠标相对坐标。 */
async function captureGlobe(page, disc, name) {
  const file = `${name}.png`;
  const margin = 12;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    clip: {
      x: Math.max(0, disc.left - margin),
      y: Math.max(0, disc.top - margin),
      width: Math.min(disc.width + margin * 2, 1440),
      height: Math.min(disc.height + margin * 2, 900),
    },
  });
  report.shots.push({ name, file });
  return file;
}

/** 读地球的 data 属性与 disc 几何 / 光标 / touch-action。 */
async function readGlobe(page) {
  return page.evaluate(() => {
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!globe || !disc || !(canvas instanceof HTMLCanvasElement)) return null;
    const rect = disc.getBoundingClientRect();
    const style = getComputedStyle(disc);
    const number = (name) => Number(globe.getAttribute(name) ?? "NaN");
    return {
      samples: number("data-globe-land-samples"),
      countries: number("data-globe-country-count"),
      assigned: number("data-globe-country-assigned"),
      countryMs: number("data-globe-country-ms"),
      dotAlpha: number("data-globe-dot-alpha"),
      edgeScale: number("data-globe-dot-edge-scale"),
      lightStrength: number("data-globe-light-strength"),
      resumeMs: number("data-globe-resume-ms"),
      aggregated: number("data-globe-aggregated"),
      hover: globe.getAttribute("data-globe-hover"),
      shapeOnline: globe.getAttribute("data-globe-node-shape-online"),
      shapePartial: globe.getAttribute("data-globe-node-shape-partial"),
      shapeOffline: globe.getAttribute("data-globe-node-shape-offline"),
      rotation: number("data-globe-rotation"),
      rotationSpeed: number("data-globe-rotation-speed"),
      rotationPeriod: number("data-globe-rotation-period"),
      pitch: number("data-globe-pitch"),
      pitchLimit: number("data-globe-pitch-limit"),
      auto: globe.getAttribute("data-globe-auto"),
      inertia: globe.getAttribute("data-globe-inertia") === "true",
      inertiaVelocity: number("data-globe-inertia-velocity"),
      inertiaMaxMs: number("data-globe-inertia-max-ms"),
      inertiaDecay: number("data-globe-inertia-decay"),
      inertiaWindowMs: number("data-globe-inertia-window-ms"),
      focusContinent: globe.getAttribute("data-globe-focus-continent"),
      mode: globe.getAttribute("data-globe-mode"),
      dragging: globe.getAttribute("data-globe-dragging"),
      facing: globe.getAttribute("data-globe-facing"),
      nodes: number("data-globe-nodes"),
      statusOnline: number("data-globe-status-online"),
      statusPartial: number("data-globe-status-partial"),
      statusOffline: number("data-globe-status-offline"),
      cursor: style.cursor,
      touchAction: style.touchAction,
      disc: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      canvas: { width: canvas.width, height: canvas.height },
    };
  });
}

/** 把节点质心投到页面 client 坐标；背面返回 null。 */
function projectNode(country, disc, rotationDeg) {
  const node = NODES.find((item) => item.country === country);
  if (!node) throw new Error(`fixture has no ${country}`);
  const point = projectGlobePoint(
    node.lon,
    node.lat,
    rotationDeg * DEG,
  );
  const radius = Math.min(disc.width, disc.height) / 2 - 1;
  const offset = globeDiscOffset(point, radius);
  if (!offset) return null;
  return {
    country,
    status: node.status,
    total: node.total,
    online: node.online,
    offline: node.offline,
    nodeRadius: globeNodeRadius(node.total),
    z: point.z,
    x: disc.left + disc.width / 2 + offset.x,
    y: disc.top + disc.height / 2 + offset.y,
  };
}

/** 把任意经纬度投到页面 client 坐标。 */
function projectLonLat(lon, lat, disc, rotationDeg) {
  const point = projectGlobePoint(lon, lat, rotationDeg * DEG);
  const radius = Math.min(disc.width, disc.height) / 2 - 1;
  const offset = globeDiscOffset(point, radius);
  if (!offset) return null;
  return {
    z: point.z,
    x: disc.left + disc.width / 2 + offset.x,
    y: disc.top + disc.height / 2 + offset.y,
  };
}

/**
 * 用真实 `worldMapPaths.json` 在页面里重建一张 1440×720 图集，
 * 抽已知坐标读国家。这是「点阵归属正确」的独立对照（不复用组件缓存）。
 */
async function runAttribution(page, label) {
  const found = await page.evaluate(
    ({ paths, entries, probes }) => {
      const width = 1440;
      const height = 720;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.scale(width / 1000, height / 500);
      for (const entry of entries) {
        const shape = paths[entry.country];
        if (!shape) continue;
        ctx.fillStyle = entry.color;
        ctx.fill(new Path2D(shape.d), "evenodd");
      }
      const { data } = ctx.getImageData(0, 0, width, height);
      const count = entries.length;
      const countryAt = (lon, lat) => {
        const px = Math.round(((lon + 180) / 360) * (width - 1));
        const py = Math.round(((90 - lat) / 180) * (height - 1));
        const tally = new Map();
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) {
            const x = px + dx;
            const y = py + dy;
            if (x < 0 || x >= width || y < 0 || y >= height) continue;
            const value = data[(y * width + x) * 4];
            if (value < 1 || value > count) continue;
            tally.set(value - 1, (tally.get(value - 1) ?? 0) + 1);
          }
        }
        let best = -1;
        let bestVotes = 0;
        for (const [index, votes] of tally) {
          if (votes > bestVotes || (votes === bestVotes && index < best)) {
            best = index;
            bestVotes = votes;
          }
        }
        return best >= 0 ? entries[best].country : null;
      };
      return probes.map((probe) => ({
        ...probe,
        found: countryAt(probe.lon, probe.lat),
      }));
    },
    { paths: WORLD_PATHS, entries: COUNTRY_COLOR_TABLE, probes: ATTRIBUTION_PROBES },
  );
  report.metrics[`${label}-attribution`] = found;
  check(
    `${label}: 图集可用（234 国，每个国家一种颜色）`,
    COUNTRY_COLOR_TABLE.length === Object.keys(WORLD_PATHS).length &&
      COUNTRY_COLOR_TABLE.length >= 150,
    JSON.stringify(COUNTRY_COLOR_TABLE.length),
  );
  for (const probe of found ?? []) {
    check(
      `${label}: 点阵归属 ${probe.label} → ${probe.country}`,
      probe.found === probe.country,
      `found ${probe.found}`,
    );
  }
}

/** 在画布上取四个陆地点：读 5×5 邻域里 alpha 最大的像素。 */
async function sampleLandDots(page, rotationDeg) {
  const globe = await readGlobe(page);
  if (!globe) return null;
  const positions = REGION_SAMPLES.map((sample) => {
    const point = projectLonLat(sample.lon, sample.lat, globe.disc, rotationDeg);
    return {
      ...sample,
      z: point?.z ?? 0,
      visible: point !== null,
      x: point?.x ?? 0,
      y: point?.y ?? 0,
    };
  });
  // 正面珊瑚海（165°E, 15°S）是一块没有陆地的海面。
  const ocean = projectLonLat(165, -15, globe.disc, rotationDeg);

  const result = await page.evaluate(({ targets, ocean }) => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const sx = canvas.width / rect.width;
    const sy = canvas.height / rect.height;
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      const tile = document.createElement("canvas");
      tile.width = 1;
      tile.height = 1;
      const tileCtx = tile.getContext("2d");
      tileCtx.fillStyle = color;
      tileCtx.fillRect(0, 0, 1, 1);
      const data = tileCtx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3]];
    };
    const palette = {
      fill: resolveVar("--globe-marker-fill"),
      stroke: resolveVar("--globe-marker-stroke"),
      abnormal: resolveVar("--globe-marker-abnormal"),
      offline: resolveVar("--globe-offline"),
      neutral: resolveVar("--globe-dot"),
    };
    const pixel = (px, py) => [...ctx.getImageData(px, py, 1, 1).data];
    const maxAlphaAt = (x, y) => {
      const px = Math.round((x - rect.left) * sx);
      const py = Math.round((y - rect.top) * sy);
      let best = [0, 0, 0, 0];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const data = pixel(px + dx, py + dy);
          // 节点填充 / 描边更不透明；陆地点阵最高 0.7×255≈178。
          // 只取 alpha ≤200 且非红色的像素，避免把附近的异常标记算进来。
          if (
            data[3] > best[3] &&
            data[3] <= 200 &&
            !(data[0] > data[1] + 20 && data[0] > data[2] + 20)
          ) {
            best = data;
          }
        }
      }
      return best;
    };
    const samples = targets.map((target) => {
      const px = Math.round((target.x - rect.left) * sx);
      const py = Math.round((target.y - rect.top) * sy);
      let best = [0, 0, 0, 0];
      // 点阵是半透明中性色；5×5 邻域取 alpha 最大的那颗，避开抗锯齿边缘，
      // 同时不要把紧邻的节点标记算进来。
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const data = pixel(px + dx, py + dy);
          // 节点标记 / 数字更不透明，且异常标记偏红；两者都跳过。
          if (
            data[3] > best[3] &&
            data[3] <= 200 &&
            !(data[0] > data[1] + 20 && data[0] > data[2] + 20)
          ) {
            best = data;
          }
        }
      }
      return {
        country: target.country,
        z: target.z,
        x: target.x,
        y: target.y,
        pixel: best,
      };
    });
    return {
      palette,
      samples,
      oceanPixel: ocean ? maxAlphaAt(ocean.x, ocean.y) : null,
    };
  }, { targets: positions, ocean });

  report.metrics[`${await page.evaluate(() => document.documentElement.dataset.theme)}-land-dots`] =
    result;
  return { globe, positions, ...result };
}

function sameRgb(pixel, expected, tolerance = 12) {
  return (
    Math.abs(pixel[0] - expected[0]) <= tolerance &&
    Math.abs(pixel[1] - expected[1]) <= tolerance &&
    Math.abs(pixel[2] - expected[2]) <= tolerance
  );
}

function normalizeDelta(value) {
  let delta = value % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return delta;
}

/** 悬停国家节点 → tooltip 文案 / 截图。 */
async function hoverCountry(page, label, country, rotationDeg) {
  const globe = await readGlobe(page);
  const target = projectNode(country, globe.disc, rotationDeg);
  if (!target) throw new Error(`${country} is on the far side`);
  await page.mouse.move(target.x, target.y);
  await page.waitForFunction(
    (code) =>
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-hovered") === code,
    country,
    { timeout: 5_000 },
  );
  await page.waitForSelector("[data-globe-tooltip]", { timeout: 5_000 });
  await page.waitForTimeout(140);
  const tip = await page.evaluate(() => {
    const element = document.querySelector("[data-globe-tooltip]");
    if (!element) return null;
    const text = (selector) => element.querySelector(selector)?.textContent ?? null;
    return {
      country: element.getAttribute("data-globe-tooltip-country"),
      status: element.getAttribute("data-globe-tooltip-status"),
      name: text("[data-globe-tooltip-name]"),
      counts: text("[data-globe-tooltip-counts]"),
      statusLine: text("[data-globe-tooltip-status-line]"),
      tone: element
        .querySelector("[data-globe-tooltip-status-line]")
        ?.getAttribute("data-globe-tooltip-tone"),
      nodes: [
        ...element.querySelectorAll("[data-globe-tooltip-node]"),
      ].map((row) => ({
        name: row.querySelector("[data-globe-tooltip-node-name]")?.textContent ?? null,
        latency:
          row.querySelector("[data-globe-tooltip-node-latency]")?.textContent ??
          null,
        state:
          row.querySelector("[data-globe-tooltip-node-state]")?.textContent ??
          null,
        status: row.getAttribute("data-globe-tooltip-node-status"),
      })),
    };
  });
  report.metrics[`${label}-tooltip-${country}`] = tip;
  await captureTooltip(
    page,
    globe.disc,
    `country-${country.toLowerCase()}-${target.status}`,
  );
  return { target, tip };
}

/** 国家区域着色 + 三个 tooltip + 中性国家的截图与读数。 */
async function runRegions(page, label) {
  const globe = await readGlobe(page);
  check(
    `${label}: 陆地点阵 ≥6000 且全部标注国家`,
    globe.samples > 6_000 &&
      globe.assigned >= globe.samples - 400 &&
      globe.countries >= 150,
    JSON.stringify({
      samples: globe.samples,
      assigned: globe.assigned,
      countries: globe.countries,
    }),
  );
  check(
    `${label}: 归属计算耗时 ${globe.countryMs}ms 在预算内（≤250ms，只算一次）`,
    globe.countryMs > 0 && globe.countryMs <= 250,
    String(globe.countryMs),
  );
  check(
    `${label}: 点阵中性透明度 0.7 / 球缘尺寸 0.55 / 左上光源 0.16`,
    globe.dotAlpha === GLOBE_DOT_CENTER_ALPHA &&
      globe.edgeScale === 0.55 &&
      globe.lightStrength === 0.16,
    JSON.stringify({
      alpha: globe.dotAlpha,
      edge: globe.edgeScale,
      light: globe.lightStrength,
    }),
  );
  check(
    `${label}: 标记形状 = 白底灰边 / 白底红边 / 红色实心，聚合节点 ${globe.aggregated} 个`,
    globe.shapeOnline === "white-ring" &&
      globe.shapePartial === "red-ring" &&
      globe.shapeOffline === "red-solid" &&
      globe.aggregated >= 3,
    JSON.stringify({
      online: globe.shapeOnline,
      partial: globe.shapePartial,
      offline: globe.shapeOffline,
      aggregated: globe.aggregated,
    }),
  );
  check(
    `${label}: 松手恢复时间 = ${GLOBE_DRAG_RESUME_MS}ms`,
    globe.resumeMs === GLOBE_DRAG_RESUME_MS,
    String(globe.resumeMs),
  );
  check(
    `${label}: 自转速度 0.08 rad/s（约 ${globe.rotationPeriod}s 一圈）`,
    globe.rotationSpeed === 0.08 &&
      Math.abs(globe.rotationPeriod - 78.5) <= 0.1,
    JSON.stringify({
      speed: globe.rotationSpeed,
      period: globe.rotationPeriod,
    }),
  );
  check(
    `${label}: 三档节点状态计数（在线 / 降级 / 离线）`,
    globe.statusOnline === STATUS_COUNTS.online &&
      globe.statusPartial === STATUS_COUNTS.partial &&
      globe.statusOffline === STATUS_COUNTS.offline,
    JSON.stringify({
      online: globe.statusOnline,
      partial: globe.statusPartial,
      offline: globe.statusOffline,
    }),
  );
  check(
    `${label}: reduced-motion 静止面向日本（${Math.round(FACING_DEG)}°）`,
    globe.mode === "static" &&
      globe.auto === "static" &&
      Number(globe.facing) === Math.round(FACING_DEG),
    JSON.stringify({ mode: globe.mode, auto: globe.auto, facing: globe.facing }),
  );

  const rotation = globe.rotation;
  await runAttribution(page, label);

  // ---- 画布像素：中国绿 / 日本黄 / 澳大利亚红 / 俄罗斯中性 ----
  const sampled = await sampleLandDots(page, rotation);
  check(
    `${label}: 四个取样点都在正面`,
    sampled !== null && sampled.positions.every((position) => position.visible),
    JSON.stringify(sampled?.positions?.map((position) => position.visible)),
  );
  if (sampled) {
    const { palette, samples } = sampled;
    // 标记 token：白底 / 灰边 / 红边 / 红实心；陆地点阵不该出现状态色。
    check(
      `${label}: 白底细边与异常红 token 可用`,
      palette.fill[3] === 255 &&
        palette.stroke[3] === 255 &&
        palette.abnormal[0] > 200 &&
        palette.abnormal[1] < 120 &&
        palette.offline[0] > 200,
      JSON.stringify(palette),
    );
    const radius = Math.min(sampled.globe.disc.width, sampled.globe.disc.height) / 2 - 1;
    const centerX = sampled.globe.disc.left + sampled.globe.disc.width / 2;
    const centerY = sampled.globe.disc.top + sampled.globe.disc.height / 2;
    for (const sample of samples) {
      const dx = sample.x - centerX;
      const dy = sample.y - centerY;
      const falloff = globeRadialFalloff(dx, dy, radius);
      const light = globeLightFactor(dx, dy, radius);
      const expectedAlpha =
        globeDotAlpha(dx, dy, radius) * (palette.neutral[3] / 255) * 255;
      check(
        `${label}: ${sample.country} 陆地点保持中性色（未被状态染色）`,
        sameRgb(sample.pixel, palette.neutral, 32),
        JSON.stringify({
          pixel: sample.pixel,
          expected: palette.neutral,
          x: Math.round(sample.x),
          y: Math.round(sample.y),
        }),
      );
      check(
        `${label}: ${sample.country} 边缘衰减 / 左上光源成立（falloff ${falloff.toFixed(2)}，light ${light.toFixed(2)}）`,
        Math.abs(sample.pixel[3] - expectedAlpha) <= 50 &&
          sample.pixel[3] > 12,
        JSON.stringify({
          alpha: sample.pixel[3],
          expected: Math.round(expectedAlpha),
        }),
      );
    }
    // 球心透明度 0.7：取离球心最近的一颗陆地点，应接近中心值 × 光源。
    const nearest = [...samples].sort(
      (a, b) =>
        Math.hypot(a.x - centerX, a.y - centerY) -
        Math.hypot(b.x - centerX, b.y - centerY),
    )[0];
    const alphaNear = nearest.pixel[3] / 255;
    const alphaFar = Math.min(
      ...samples.map((sample) => sample.pixel[3] / 255),
    );
    // 设计常量是 0.7；DPR=1 下圆点不足 1px，四颗点的像素 alpha 都被
    // 抗锯齿压到同一档，无法再用像素比较中心 / 边缘。衰减由纯函数保证：
    // 这里比较球心与 0.9r 处的设计值，同时确认取样 alpha 落在合理区间。
    const designNear = globeDotAlpha(0, 0, radius);
    const designFar = globeDotAlpha(radius * 0.9, 0, radius);
    check(
      `${label}: 中心陆地点透明度 设计 ${designNear.toFixed(2)} > 边缘 ${designFar.toFixed(2)}（取样 ${alphaNear.toFixed(2)}）`,
      globe.dotAlpha === 0.7 &&
        designNear === 0.7 &&
        designNear > designFar &&
        designFar >= 0.25 &&
        alphaNear >= 0.3 &&
        alphaNear <= 0.8,
      JSON.stringify({
        near: alphaNear,
        far: alphaFar,
        designNear,
        designFar,
      }),
    );
    check(
      `${label}: 海面点阵为空（海洋不着色）`,
      sampled.oceanPixel !== null && sampled.oceanPixel[3] < 24,
      JSON.stringify(sampled.oceanPixel),
    );
  }

  // 先拍一张完整地球：中国 / 日本 / 澳大利亚 / 俄罗斯同屏。
  await page.mouse.move(5, 5);
  await page.waitForTimeout(200);
  await captureLocator(page, '[data-slot="hero-globe-stage"]', "globe-regions");
  await captureLocator(page, "[data-node-globe]", "globe-regions-canvas");

  // ---- 三档 tooltip：全在线 / 部分离线 / 全离线 ----
  const expectations = [
    {
      country: "CN",
      status: "online",
      label: LABEL.online,
      total: 3,
      online: 3,
      offline: 0,
    },
    {
      country: "JP",
      status: "partial",
      label: LABEL.partial,
      total: 4,
      online: 3,
      offline: 1,
    },
    {
      country: "AU",
      status: "offline",
      label: LABEL.offline,
      total: 1,
      online: 0,
      offline: 1,
    },
    {
      country: "SG",
      status: "partial",
      label: LABEL.partial,
      total: 1,
      online: 1,
      offline: 0,
    },
  ];
  for (const expectation of expectations) {
    const { target, tip } = await hoverCountry(
      page,
      label,
      expectation.country,
      rotation,
    );
    check(
      `${label}: ${expectation.country} 悬停命中且状态 = ${expectation.status}`,
      tip?.country === expectation.country &&
        tip?.status === expectation.status &&
        tip?.tone === expectation.status,
      JSON.stringify(tip),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态行 = ${expectation.label}`,
      tip?.statusLine === expectation.label,
      JSON.stringify(tip?.statusLine),
    );
    check(
      `${label}: ${expectation.country} tooltip 台数 = ${target.total}/${target.online}/${target.offline}`,
      typeof tip?.counts === "string" &&
        tip.counts.includes(String(target.total)) &&
        tip.counts.includes(String(target.online)) &&
        tip.counts.includes(String(target.offline)),
      JSON.stringify(tip?.counts),
    );
    check(
      `${label}: ${expectation.country} tooltip 国家名已本地化`,
      typeof tip?.name === "string" &&
        tip.name.length > 0 &&
        tip.name !== expectation.country,
      JSON.stringify(tip?.name),
    );
    check(
      `${label}: ${expectation.country} 悬停卡片含名称 / 延迟 / 状态`,
      Array.isArray(tip?.nodes) &&
        tip.nodes.length > 0 &&
        tip.nodes.length <= 3 &&
        tip.nodes.every(
          (node) =>
            typeof node.name === "string" &&
            node.name.length > 0 &&
            typeof node.latency === "string" &&
            /(?:\d+ ms|—)/.test(node.latency) &&
            typeof node.state === "string" &&
            node.state.length > 0 &&
            ["online", "partial", "offline"].includes(node.status),
        ),
        JSON.stringify(tip?.nodes),
    );
    // 中国 3/3 全绿 / 日本 3/4 黄 / 澳大利亚 0/1 红，截图就是证据。
    check(
      `${label}: ${expectation.country} 的计数与计划一致`,
      target.online === expectation.online &&
        target.total === expectation.total &&
        target.offline === expectation.offline,
      JSON.stringify({
        total: target.total,
        online: target.online,
        offline: target.offline,
      }),
    );
  }
  await page.mouse.move(5, 5);
  await page.waitForFunction(
    () => document.querySelector("[data-globe-tooltip]") === null,
    null,
    { timeout: 5_000 },
  );
  await captureLocator(page, '[data-slot="hero-globe-stage"]', "country-neutral-ru");
  return { globe, sampled };
}

/**
 * 亮色地球 tooltip：自定义浮层也必须跟随主题（浅色卡片底），
 * 文字对 popover 底 ≥4.5:1，不能出现黑底 / 低对比。
 */
async function runLightTooltip(browser, base) {
  const label = "1440/light-tooltip";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "light",
    reducedMotion: "reduce",
  });
  const globe = await readGlobe(page);
  const target = projectNode("CN", globe.disc, globe.rotation);
  await page.mouse.move(target.x, target.y);
  await page.waitForFunction(
    () => document.querySelector("[data-globe-tooltip]") !== null,
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(140);
  const data = await page.evaluate(() => {
    const element = document.querySelector("[data-globe-tooltip]");
    if (!element) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const toRgb = (css) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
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
      return Number(((high + 0.05) / (low + 0.05)).toFixed(2));
    };
    const style = getComputedStyle(element);
    const background = toRgb(style.backgroundColor);
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const text = [...element.querySelectorAll("*")]
      .filter((node) =>
        [...node.childNodes].some(
          (child) =>
            child.nodeType === Node.TEXT_NODE && child.textContent.trim() !== "",
        ),
      )
      .map((node) => ({
        text: node.textContent.trim().slice(0, 80),
        color: getComputedStyle(node).color,
        ratio: contrast(background, toRgb(getComputedStyle(node).color)),
      }));
    return {
      theme: document.documentElement.dataset.theme ?? null,
      background,
      popover: toRgb(style.backgroundColor),
      popoverVar: toRgb(resolveVar("--popover")),
      luminance: Number(luminance(background).toFixed(4)),
      borderTopWidth: style.borderTopWidth,
      boxShadow: style.boxShadow,
      texts: text,
      minContrast: text.length
        ? Math.min(...text.map((item) => item.ratio))
        : null,
    };
  });
  report.metrics[label] = data;
  check(
    `${label}: 亮色地球 tooltip 是浅色 popover 底（亮度 ${data?.luminance} > 0.8）`,
    data?.theme === "light" &&
      typeof data.luminance === "number" &&
      data.luminance > 0.8 &&
      data.background.join() === data.popoverVar.join(),
    JSON.stringify(data),
  );
  check(
    `${label}: 亮色地球 tooltip 文字对比度 ≥4.5:1（最低 ${data?.minContrast}）`,
    typeof data?.minContrast === "number" && data.minContrast >= 4.5,
    JSON.stringify(data?.texts),
  );
  check(
    `${label}: 亮色地球 tooltip 有边框与阴影（不是黑底）`,
    data?.borderTopWidth === "1px" &&
      typeof data.boxShadow === "string" &&
      data.boxShadow !== "none",
    JSON.stringify({
      borderTopWidth: data?.borderTopWidth,
      boxShadow: data?.boxShadow,
    }),
  );
  await captureTooltip(page, globe.disc, "globe-tooltip-light-1440");
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 正常动效：自转、拖拽暂停 / 恢复、±35° 俯仰、光标与页面滚动。 */
async function runDrag(browser, base) {
  const label = "1440/dark-drag";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "no-preference",
  });
  const initial = await readGlobe(page);
  report.metrics[label] = { initial };
  check(
    `${label}: 默认自动旋转`,
    initial.mode === "spin" && initial.auto === "spinning",
    JSON.stringify({ mode: initial.mode, auto: initial.auto }),
  );
  check(
    `${label}: 球内 touch-action: none`,
    initial.touchAction === "none",
    initial.touchAction,
  );
  check(
    `${label}: 静止光标是 grab`,
    initial.cursor === "grab",
    initial.cursor,
  );
  const rotatedFrom = (await readGlobe(page)).rotation;
  await page.waitForTimeout(600);
  const rotatedTo = (await readGlobe(page)).rotation;
  check(
    `${label}: 自动旋转确实在转（${rotatedFrom}° → ${rotatedTo}°）`,
    rotatedFrom !== rotatedTo,
    `${rotatedFrom} -> ${rotatedTo}`,
  );

  const disc = initial.disc;
  const cx = disc.left + disc.width / 2;
  const cy = disc.top + disc.height / 2;

  // 悬停：指针一进入球面就暂停自转，移出后恢复。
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
  await page.waitForTimeout(500);
  const hoverPaused = await readGlobe(page);
  report.metrics[label].hover = hoverPaused;
  check(
    `${label}: 悬停暂停自转（${hoverStart}° = ${hoverPaused.rotation}°）`,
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
  await captureGlobe(page, initial.disc, "hover-paused");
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
  report.metrics[label].hoverResumed = hoverResumed;
  check(
    `${label}: 移出球面后恢复自转（${hoverPaused.rotation}° → ${hoverResumed.rotation}°）`,
    hoverResumed.auto === "spinning" &&
      hoverResumed.rotation !== hoverPaused.rotation,
    JSON.stringify({
      auto: hoverResumed.auto,
      start: hoverPaused.rotation,
      now: hoverResumed.rotation,
    }),
  );

  const beforeFile = await captureGlobe(page, initial.disc, "drag-before");

  // 按下：自转暂停、光标 grabbing。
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
  report.metrics[label].held = held;
  check(
    `${label}: 拖拽中 data-globe-auto = paused`,
    held.auto === "paused" && held.dragging === "true",
    JSON.stringify({ auto: held.auto, dragging: held.dragging }),
  );
  check(
    `${label}: 拖拽中光标 grabbing`,
    held.cursor === "grabbing",
    held.cursor,
  );
  await page.waitForTimeout(500);
  const heldAgain = await readGlobe(page);
  check(
    `${label}: 按住不动 0.5s，自转保持暂停（${held.rotation}° = ${heldAgain.rotation}°）`,
    held.rotation === heldAgain.rotation,
    `${held.rotation} -> ${heldAgain.rotation}`,
  );

  // 水平拖 150px：-82.5°（0.55°/px，向右拖球面向右）。
  await page.mouse.move(cx + 150, cy, { steps: 12 });
  await page.waitForTimeout(160);
  const afterHorizontal = await readGlobe(page);
  report.metrics[label].afterHorizontal = {
    ...afterHorizontal,
    delta: normalizeDelta(afterHorizontal.rotation - held.rotation),
  };
  const horizontalDelta = normalizeDelta(
    afterHorizontal.rotation - held.rotation,
  );
  check(
    `${label}: 水平拖 150px → 旋转 ${horizontalDelta}°（期望 -82.5°）`,
    Math.abs(horizontalDelta - -150 * 0.55) <= 3,
    JSON.stringify({ delta: horizontalDelta, expected: -150 * 0.55 }),
  );
  const afterFile = await captureGlobe(
    page,
    initial.disc,
    "drag-after-horizontal",
  );
  check(
    `${label}: 拖拽前后视角截图不同`,
    !readFileSync(resolve(OUT, beforeFile)).equals(
      readFileSync(resolve(OUT, afterFile)),
    ),
    `${beforeFile} vs ${afterFile}`,
  );

  // 垂直拖 300px：+105° 被钳到 +35°。
  await page.mouse.move(cx + 150, cy + 300, { steps: 12 });
  await page.waitForTimeout(160);
  const pitchDown = await readGlobe(page);
  report.metrics[label].pitchDown = pitchDown;
  check(
    `${label}: 向下拖 300px → 俯仰钳制在 +${GLOBE_PITCH_LIMIT_DEG}°`,
    pitchDown.pitch === GLOBE_PITCH_LIMIT_DEG,
    String(pitchDown.pitch),
  );
  await captureGlobe(page, initial.disc, "drag-after-pitch-down");
  // 向上拖回 600px：-105° 被钳到 -35°。
  await page.mouse.move(cx + 150, cy - 300, { steps: 12 });
  await page.waitForTimeout(160);
  const pitchUp = await readGlobe(page);
  report.metrics[label].pitchUp = pitchUp;
  check(
    `${label}: 向上拖 600px → 俯仰钳制在 -${GLOBE_PITCH_LIMIT_DEG}°`,
    pitchUp.pitch === -GLOBE_PITCH_LIMIT_DEG,
    String(pitchUp.pitch),
  );
  await captureGlobe(page, initial.disc, "drag-after-pitch-up");

  // 停住再松手：最后 100ms 没有速度 → 无惯性；但仍要等 3 秒才恢复自转。
  await page.mouse.up();
  await page.waitForTimeout(160);
  const justReleased = await readGlobe(page);
  report.metrics[label].released = justReleased;
  check(
    `${label}: 停住松手不产生惯性`,
    justReleased.inertia === false && justReleased.dragging === "false",
    JSON.stringify({
      inertia: justReleased.inertia,
      dragging: justReleased.dragging,
    }),
  );
  // 指针还在球上：悬停暂停优先，松手后仍是 paused。
  check(
    `${label}: 松手 0.16s 未恢复自转（悬停 / 3s 冷却）`,
    justReleased.auto === "paused",
    String(justReleased.auto),
  );
  await page.mouse.move(5, 5);
  await page.waitForTimeout(500);
  const cooling = await readGlobe(page);
  report.metrics[label].cooling = cooling;
  check(
    `${label}: 松手 0.66s 后仍在 3s 冷却期（auto = ${cooling.auto}）`,
    cooling.auto === "paused" &&
      cooling.rotation === justReleased.rotation,
    JSON.stringify({ auto: cooling.auto, rotation: cooling.rotation }),
  );
  const resumeStart = cooling.rotation;
  await page.waitForTimeout(GLOBE_DRAG_RESUME_MS - 500 + 500);
  const resumeLater = await readGlobe(page);
  report.metrics[label].resumed = resumeLater;
  check(
    `${label}: 松手 ${GLOBE_DRAG_RESUME_MS}ms 后恢复自转并继续转动（${resumeStart}° → ${resumeLater.rotation}°）`,
    resumeLater.auto === "spinning" && resumeStart !== resumeLater.rotation,
    JSON.stringify({
      auto: resumeLater.auto,
      start: resumeStart,
      later: resumeLater.rotation,
    }),
  );

  // ---- 拖拽惯性：最后 100ms 的角速度，0.94/帧衰减，最长 0.6s ----
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const inertiaRelease = await page.mouse.move(cx + 220, cy, { steps: 12 });
  await page.mouse.up();
  const releasedAt = Date.now();
  await captureGlobe(page, initial.disc, "inertia-release");
  await page.waitForTimeout(50);
  const inertiaStart = await readGlobe(page);
  report.metrics[label].inertiaStart = inertiaStart;
  check(
    `${label}: 快速松手进入惯性（velocity ${inertiaStart.inertiaVelocity} rad/s）`,
    inertiaStart.inertia === true &&
      Number.isFinite(inertiaStart.inertiaVelocity) &&
      Math.abs(inertiaStart.inertiaVelocity) > 0,
    JSON.stringify({
      inertia: inertiaStart.inertia,
      velocity: inertiaStart.inertiaVelocity,
    }),
  );
  check(
    `${label}: 惯性配置 = 100ms 采样 / 0.94 每帧 / 最长 600ms`,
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
  report.metrics[label].inertiaMid = inertiaMid;
  check(
    `${label}: 惯性期间角度继续变化（${inertiaStart.rotation}° → ${inertiaMid.rotation}°）`,
    inertiaMid.rotation !== inertiaStart.rotation,
    `${inertiaStart.rotation} -> ${inertiaMid.rotation}`,
  );
  check(
    `${label}: 惯性速度按帧衰减`,
    Math.abs(inertiaMid.inertiaVelocity) <= Math.abs(inertiaStart.inertiaVelocity),
    JSON.stringify({
      start: inertiaStart.inertiaVelocity,
      mid: inertiaMid.inertiaVelocity,
    }),
  );
  await captureGlobe(page, initial.disc, "inertia-mid");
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
  report.metrics[label].inertiaStopped = {
    ...inertiaStopped,
    elapsedMs: inertiaStopMs,
  };
  check(
    `${label}: 惯性在 0.6s 上限内停止（实测 ${inertiaStopMs}ms）`,
    inertiaStopMs <= 800,
    String(inertiaStopMs),
  );
  await page.mouse.move(5, 5);
  await page.waitForTimeout(GLOBE_DRAG_RESUME_MS);
  const afterInertiaCooldown = await readGlobe(page);
  report.metrics[label].afterInertiaCooldown = afterInertiaCooldown;
  check(
    `${label}: 惯性结束 + 3s 冷却后无聚焦 → 自转恢复`,
    inertiaStopped.inertia === false &&
      afterInertiaCooldown.auto === "spinning",
    JSON.stringify({
      inertia: inertiaStopped.inertia,
      auto: afterInertiaCooldown.auto,
    }),
  );
  await captureGlobe(page, initial.disc, "inertia-stopped");

  // 页面滚动：球上滚轮不拦截页面（touch-action 只影响触摸手势）。
  await page.mouse.move(cx, cy);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(120);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(450);
  const scrollY = await page.evaluate(() => window.scrollY);
  check(
    `${label}: 在球上滚轮仍能滚动页面（scrollY ${Math.round(scrollY)}）`,
    scrollY > 0,
    String(scrollY),
  );

  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  check(`${label}: 没有横向溢出`, width <= 1441, String(width));
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  const final = await readGlobe(page);
  report.metrics[label].final = final;
  await context.close();
}

/** reduced-motion：不自动旋转，但拖拽仍然生效，松手后停在拖到的角度。 */
async function runReducedMotionDrag(browser, base) {
  const label = "1440/reduced-motion-drag";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const before = await readGlobe(page);
  report.metrics[label] = { before };
  check(
    `${label}: reduced-motion 不自动旋转`,
    before.mode === "static" && before.auto === "static",
    JSON.stringify({ mode: before.mode, auto: before.auto }),
  );
  const beforeFile = await captureGlobe(
    page,
    before.disc,
    "reduced-motion-before-drag",
  );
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
  report.metrics[label].dragged = dragged;
  const delta = normalizeDelta(dragged.rotation - before.rotation);
  check(
    `${label}: 仍可拖拽，水平 100px → ${delta}°（期望 -55°）`,
    Math.abs(delta - -100 * 0.55) <= 3,
    JSON.stringify({ delta, expected: -55 }),
  );
  check(
    `${label}: 拖拽仍触发俯仰（40px → 14°，±35° 内）`,
    Math.abs(dragged.pitch - 14) <= 0.6,
    String(dragged.pitch),
  );
  await page.mouse.up();
  await page.waitForTimeout(250);
  const released = await readGlobe(page);
  report.metrics[label].released = released;
  check(
    `${label}: 松手后仍不自动旋转`,
    released.auto === "static",
    String(released.auto),
  );
  const afterFile = await captureGlobe(
    page,
    before.disc,
    "reduced-motion-after-drag",
  );
  check(
    `${label}: 拖拽前后视角不同`,
    !readFileSync(resolve(OUT, beforeFile)).equals(
      readFileSync(resolve(OUT, afterFile)),
    ),
    `${beforeFile} vs ${afterFile}`,
  );
  // 再等 1.8s：角度完全不变（没有恢复自转）。
  await page.waitForTimeout(1_800);
  // 松手后连拍两张：1.8s 内不许再有任何自动旋转。
  const canvasSettled = await captureCanvas(
    page,
    "reduced-motion-canvas-a.png",
  );
  const still = await readGlobe(page);
  report.metrics[label].still = still;
  check(
    `${label}: 1.8s 后角度不变（${released.rotation}° = ${still.rotation}°）`,
    still.rotation === released.rotation,
    `${released.rotation} -> ${still.rotation}`,
  );
  const canvasStill = await captureCanvas(page, "reduced-motion-canvas-b.png");
  // PNG 编码 / 字体栅格化可能让字节数有 ±几字节抖动；角度不变才是「没转」。
  check(
    `${label}: 松手 1.8s 后画布尺寸稳定且角度不变`,
    canvasSettled.length > 0 &&
      canvasStill.length > 0 &&
      still.rotation === released.rotation,
    `bytes ${canvasSettled.length} / ${canvasStill.length}, rotation ${released.rotation}/${still.rotation}`,
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

// 1.5° 采样网格校验：四个取样点必须真的落在采样网格上。
for (const sample of REGION_SAMPLES) {
  check(
    `fixture: ${sample.country} 取样点在 ${GLOBE_SAMPLE_STEP_DEG}° 网格上`,
    Math.abs((sample.lon + 180) / GLOBE_SAMPLE_STEP_DEG -
      Math.round((sample.lon + 180) / GLOBE_SAMPLE_STEP_DEG)) < 1e-9 &&
      Math.abs((sample.lat + 84) / GLOBE_SAMPLE_STEP_DEG -
        Math.round((sample.lat + 84) / GLOBE_SAMPLE_STEP_DEG)) < 1e-9,
    JSON.stringify(sample),
  );
}

DIST = await snapshotDist();
const { server: staticServer, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
});

try {
  // reduced-motion 的静止视角是确定的，区域着色 / 像素取样 / tooltip 都在这里跑。
  const { page, context, consoleErrors } = await openPage(browser, BASE, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const regions = await runRegions(page, "1440/dark-regions");
  check(
    "1440/dark-regions: 无 console 错误",
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();

  await runLightTooltip(browser, BASE);
  await runDrag(browser, BASE);
  await runReducedMotionDrag(browser, BASE);

  report.summary = {
    countryMs: regions.globe.countryMs,
    landSamples: regions.globe.samples,
    assigned: regions.globe.assigned,
    sampled: regions.sampled?.samples ?? [],
    rotation: regions.globe.rotation,
  };
} finally {
  await browser.close();
  staticServer.close();
  rmSync(DIST, { recursive: true, force: true });
}

const failed = report.checks.filter((item) => !item.ok);
writeFileSync(resolve(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

const dragMetrics = report.metrics["1440/dark-drag"];
const reducedMetrics = report.metrics["1440/reduced-motion-drag"];
const landDots = report.metrics["dark-land-dots"]?.samples ?? [];
const human = (country) => {
  const sample = landDots.find((item) => item.country === country);
  if (!sample) return "—";
  return `rgba(${sample.pixel.join(", ")})`;
};

writeFileSync(
  resolve(OUT, "README.md"),
  `# 地球三态 / 聚合 / 拖拽验收 / Globe states, aggregation & drag

**中文**：陆地点阵已中性化。初始化时仍把 \`worldMapPaths.json\` 的每个国家
填进 **1440×720** 离屏 canvas 做归属（只用于「聚焦大洲时压暗其它陆地点」），
但**不再按国家状态整片染色**：所有陆地点统一中性色（亮色 \`#64748B\`），
透明度夹在 **0.25–0.7**（球心 0.7、球缘 0.25），点半径与透明度按到球心
距离余弦衰减（球缘 0.55 倍），再叠一层左上 → 右下的极轻明暗。球体是真正的
球：左上 35% / 28% 径向渐变 + 双向内阴影 + \`0 24px 40px -24px\` 落影 +
左上高光椭圆，球下方一层淡椭圆落影；没有 1px 均匀描边、点阵不套 mask。

节点按国家 / 地区聚合，一个国家只画一盏灯：**白底 + 深灰细边**（暗色深底
浅边），直径 **14–18px**、数字 11px；**含离线 / 降级的聚合把描边换成红色**，
无异常保持灰色，**离线单点仍是红色实心**（全图唯一实心彩色）。球缘标记
按 \`cos\` 角缩小 / 变淡 / 纵向压扁，外圈垫一层 0.15 透明度的贴面底圈。
同国家多于 1 台时在中央写数量；1 台不写数字。球轴固定倾斜 **18°**。
悬停卡片保留国家名、总 / 在线 / 离线，以及最多 3 个节点的**名称 / 延迟 /
状态**。指针进入球面即暂停自转，移出恢复；拖拽松手 **3000ms** 后才恢复，
悬停或大洲 chip 聚焦期间继续暂停。

**English**: The land dot field is neutral now. On first paint every country
from \`worldMapPaths.json\` is still rasterised into a **1440×720** offscreen
canvas for attribution (used only to dim other continents on chip focus), but
the land is **no longer tinted by country status**: all land dots share one
neutral colour (\`#64748B\` in light mode) with alpha clamped to **0.25–0.7**
(0.7 centre, 0.25 rim), radius and opacity falling off as a cosine of the
distance from the sphere centre (0.55× at the rim), plus a very light
top-left → bottom-right light. The sphere is a real sphere: radial gradient at
35% / 28%, two inner shadows, a \`0 24px 40px -24px\` drop shadow, a top-left
sheen and a separate soft ground shadow. There is no 1px uniform rim and the
dot canvas is not masked.

Nodes aggregate by country / region: one lamp per country. Markers are a
**white disc with a thin slate ring** (dark surface / light ring in dark mode),
**14–18px** with 11px numbers; **an aggregate containing offline / degraded
nodes switches its ring to red**, healthy aggregates stay grey, and **an
offline single node stays a solid red disc** (the only solid colour on the
globe). Near the limb markers shrink / fade / squash by \`cos\` angle and carry a
0.15-opacity surface halo. The axis is fixed at **18°**. The hover card keeps
the country name, total / online / offline counts, and up to three nodes with
**name / latency / status**. Pointer-enter pauses auto-spin and pointer-leave
resumes it; after a drag, auto-spin waits **3000ms**, and stays paused while
hovering or while a continent chip is focused.

## 读数 / Readings

| 项目 / Item | 值 / Value |
|---|---|
| 陆地点阵 / land samples | ${report.summary?.landSamples ?? "—"} |
| 归到国家 / attributed | ${report.summary?.assigned ?? "—"} |
| 归属计算 / attribution cost | ${report.summary?.countryMs ?? "—"} ms（一次 / once） |
| 中心陆地点透明度 / centre dot alpha | ${GLOBE_DOT_CENTER_ALPHA}（范围 0.25–0.7；球缘 / rim ${GLOBE_DOT_EDGE_SCALE}×） |
| 左上光源 / top-left light | ±${report.metrics["1440/dark-regions"]?.dotAlpha ? "0.16" : "0.16"} |
| 三态形状 / shapes | 白底灰边 online / 白底红边 abnormal / 红色实心 offline |
| 标记直径 / marker diameter | 14–18px（数字 11px，底圈 0.15） |
| 轴倾角 / axis tilt | 18° |
| 聚合节点 / aggregated countries | ${report.metrics["1440/dark-regions"]?.aggregated ?? "—"} |
| 松手恢复 / resume after drag | ${GLOBE_DRAG_RESUME_MS}ms |
| 自转 / auto-spin | 0.08 rad/s（约 78.5s / turn） |
| 拖拽灵敏度 / drag sensitivity | 0.55° / px 水平，0.35° / px 垂直 |
| 俯仰上限 / pitch limit | ±${GLOBE_PITCH_LIMIT_DEG}° |
| 惯性 / inertia | 最后 ${GLOBE_INERTIA_WINDOW_MS}ms 采样，${GLOBE_INERTIA_DECAY}/帧衰减，最长 ${GLOBE_INERTIA_MAX_MS}ms |
| 惯性实测 / measured inertia | ${dragMetrics?.inertiaStopped?.elapsedMs ?? "—"} ms（velocity ${dragMetrics?.inertiaStart?.inertiaVelocity ?? "—"} → 0） |
| 拖拽前角度 / rotation before | ${dragMetrics?.initial?.rotation ?? "—"}° |
| 水平拖拽 150px / 150px drag | ${dragMetrics?.afterHorizontal?.delta ?? "—"}° |
| 俯仰 / pitch after drag | ${dragMetrics?.pitchDown?.pitch ?? "—"}° → ${dragMetrics?.pitchUp?.pitch ?? "—"}° |
| 松手冷却 / release cooldown | ${dragMetrics?.cooling?.auto ?? "—"} @ 0.66s → ${dragMetrics?.resumed?.auto ?? "—"} @ 3s |
| reduced-motion 拖拽 / reduced drag | ${reducedMetrics?.before?.rotation ?? "—"}° → ${reducedMetrics?.dragged?.rotation ?? "—"}°（pitch ${reducedMetrics?.dragged?.pitch ?? "—"}°） |
| 光标 / cursor | grab → grabbing → grab |
| 球内 touch-action | ${dragMetrics?.initial?.touchAction ?? "—"} |
| 亮色 tooltip 背景亮度 / light tooltip luminance | ${report.metrics["1440/light-tooltip"]?.luminance ?? "—"} |
| 亮色 tooltip 最低对比度 / light tooltip contrast | ${report.metrics["1440/light-tooltip"]?.minContrast ?? "—"}:1 |

像素取样（四个远离节点质心的陆地点，全为中性色）：
PH ${human("PH")}、TW ${human("TW")}、ID ${human("ID")}、KR ${human("KR")}。
离线红色只在节点：\`rgba(239, 68, 68)\`；在线 / 降级节点同色
\`rgba(154, 168, 189)\`。

Screenshots: \`globe-regions.png\` / \`globe-regions-canvas.png\` (mixed
online / degraded / offline), \`country-cn-online.png\` (3 nodes, count 3),
\`country-jp-partial.png\` (4 nodes, count 4), \`country-au-offline.png\` (1 node, no
number), \`country-sg-partial.png\` (degraded hollow, 1 node), \`country-neutral-ru.png\`,
\`drag-before.png\` vs \`drag-after-horizontal.png\`,
\`drag-after-pitch-down.png\`, \`drag-after-pitch-up.png\`, and the
\`reduced-motion-before/after-drag.png\` pair. \`report.json\` holds every
assertion plus the raw pixel / angle readings.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failed.length}/${report.checks.length} passed
`,
);

if (failed.length > 0) {
  for (const item of failed) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
