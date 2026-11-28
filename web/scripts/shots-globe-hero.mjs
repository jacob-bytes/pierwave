#!/usr/bin/env node
/**
 * 探针页页头「点阵地球 + KPI 卡片」的浏览器验收：截图 + 运行时断言。
 * Browser acceptance for the probe-page globe stage: screenshots + assertions.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-globe-hero.mjs`
 *
 * 覆盖（中文）：
 * - 1440 / 390、亮 / 暗四套整页与页头截图；
 * - 页头与服务器列表共用 4 列栅格：KPI 卡片占 3 列、地球占最后 1 列
 *   （1440 下 326px，300–340 区间）；卡片右缘与第 3 张服务器卡右缘对齐；
 * - 地球独立成块（无背景 / 边框 / 环 / 影）；图例收成右上角问号 button + tooltip；
 * - <lg 地球落到卡片下方，宽度最多 340px；大洲 chips 三色 + 其他 + N，
 *   悬停展开国家明细（最多 8 行 + N）；
 * - 陆地点阵 / 节点对比度实测（暗色 foreground 45%、亮色 #9aa0ad）；
 * - 陆地点阵 1.5° 采样、节点三档状态色（全在线 / 部分离线 / 全离线）像素取样；
 * - 节点直径随台数变大（1 台 4px、4 台 8px）并带 2px 卡片色描边；
 * - 悬停 tooltip：国家名、总 / 在线 / 离线、一行状态文字、最多 3 个节点名，
 *   三档各一张截图；
 * - 问号 tooltip 的中英图例都出现、390 / 768 / 1024 / 1280 无横向溢出；
 * - 自转（1.5s 两次画布不同）、reduced-motion 静止（两次完全相同）、主题切换重绘。
 *
 * Coverage (English): 1440/390 light & dark page + hero shots; the shared 4-col
 * grid (KPI card 3 cols, globe the last col, 326px at 1440) with the card's right
 * edge on the third server card, no card material on the globe, the legend
 * collapsed into a "?" button + tooltip; <lg globe below the card (max 340px);
 * continent chips (three tones + Other + N, country detail on hover) and measured
 * dot/node contrast;
 * 1.5° dot sampling; status-coloured nodes verified from canvas pixels; node
 * radius grows with node count and the node keeps a card-coloured stroke; hover
 * tooltip with country, totals and at most three node names (one shot per
 * status); bilingual hint, no horizontal overflow at 390/768/1024/1280; rotation,
 * reduced-motion freeze and theme redraw.
 *
 * 数据由 Playwright 拦截 `GET /api/v1/public/status` 返回，不启动后端、不写库。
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
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";
import { countryDisplayName } from "../src/lib/country.ts";
import {
  globeCountryNodes,
  globeDiscOffset,
  globeFacingLongitude,
  globeNodeRadius,
  globeSummaryCountry,
  projectGlobePoint,
} from "../src/lib/globeProjection.ts";
import { continentChips } from "../src/lib/statusRegions.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/globe-hero");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// 每次整目录重生成：旧版「卡片内地球」的截图不能和这一版混在一起。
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
 * 节点分布：
 * - JP 4 台全部在线 → 绿色，节点最多 → 静止版面向日本；
 * - CN 3 台 1 离线 → 橙色（部分离线）；
 * - KR 2 台全部离线 → 红色；
 * - SG / AU / HK 全在线（绿色），IN 全离线（红色，1 台 → 最小节点）；
 * - 其余国家在地球背面，用来验证「只给正面节点画点」。
 *
 * JP / CN / KR 都在东半球，静止版面向日本时三点同时可见，方便像素取样。
 */
const COUNTRY_PLAN = [
  { code: "JP", names: ["东京-01", "东京-02", "大阪-01", "名古屋-01"], offline: 0 },
  { code: "CN", names: ["上海-01", "北京-01", "广州-01"], offline: 1 },
  { code: "KR", names: ["首尔-01", "釜山-01"], offline: 2 },
  { code: "SG", names: ["新加坡-01", "新加坡-02"], offline: 0 },
  { code: "IN", names: ["孟买-01"], offline: 1 },
  { code: "AU", names: ["悉尼-01"], offline: 0 },
  { code: "HK", names: ["香港-01"], offline: 0 },
  { code: "US", names: ["美西-01", "美东-01"], offline: 1 },
  { code: "DE", names: ["法兰克福-01", "柏林-01"], offline: 0 },
  { code: "GB", names: ["伦敦-01"], offline: 0 },
  { code: "FR", names: ["巴黎-01"], offline: 0 },
  { code: "BR", names: ["圣保罗-01"], offline: 1 },
  { code: "CA", names: ["多伦多-01"], offline: 0 },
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
        online_ratio:
          hour === 7 && plan.code === "SG" ? 0.4 : 0.97 + (hour % 3) * 0.01,
      }));
      servers.push({
        id: `srv-${String(index).padStart(2, "0")}`,
        name,
        online,
        xray_running: online,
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
        group_name: plan.code === "JP" ? "日本" : plan.code === "US" ? "北美" : "其它",
        billing_hidden: true,
      });
    });
  }
  // 两个没有国家代码的节点：地球不落点，但大洲 chips 必须把它们归到「其他」，
  // 在「其他」chip 的悬停明细里显示为「未分组」一行。
  for (const [name, online] of [
    ["未分组-01", true],
    ["未分组-02", false],
  ]) {
    index += 1;
    servers.push({
      id: `srv-${String(index).padStart(2, "0")}`,
      name,
      online,
      xray_running: online,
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
      country_code: null,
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
      buckets_7d: Array.from({ length: 7 }, (_, day) => ({
        day: "2026-11-22",
        online_ratio: 0.99,
        samples: 1440,
      })),
      group_name: "其它",
      billing_hidden: true,
    });
  }
  return servers;
}

const SERVERS = buildServers();
const NODES = globeCountryNodes(SERVERS);
const REGIONS = continentChips(SERVERS);
const FACING_DEG = globeFacingLongitude(NODES);
const SUMMARY = globeSummaryCountry(NODES);
const STATUS_COUNTS = NODES.reduce(
  (counts, node) => {
    counts[node.status] += 1;
    return counts;
  },
  { online: 0, partial: 0, offline: 0 },
);

const SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
  rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
    index === 9 ? null : 10_800_000 + Math.sin(index) * 900_000,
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

const HINT_ZH = zh.publicStatus.hero.globeHint;
const HINT_EN = en.publicStatus.hero.globeHint;
const HINT_ARIA_ZH = zh.publicStatus.hero.globeHintAria;
const HINT_ARIA_EN = en.publicStatus.hero.globeHintAria;
const HERO_ARIA_ZH = zh.publicStatus.hero.aria;
const LEGEND_ZH = {
  online: zh.publicStatus.hero.globeStatusOnline,
  partial: zh.publicStatus.hero.globeStatusPartial,
  offline: zh.publicStatus.hero.globeStatusOffline,
};
const LEGEND_EN = {
  online: en.publicStatus.hero.globeStatusOnline,
  partial: en.publicStatus.hero.globeStatusPartial,
  offline: en.publicStatus.hero.globeStatusOffline,
};
/** 地球区域宽度的允许区间：跟随最后 1 列，约 300–340px。 */
const GLOBE_MIN = 300;
const GLOBE_MAX = 340;
/** 1440 下 1400 容器（px-6）最后一列的理论宽度：（1352 - 3×16）/ 4。 */
const GLOBE_1440 = 326;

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

/**
 * 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。
 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-globe-hero-"));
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

const report = {
  generatedAt: new Date().toISOString(),
  layout: {
    wide: "same 4-col grid as the server list: [ KPI card 3 cols ] [ globe 1 col ]",
    narrow: "<lg: KPI card / globe below in the last column (max 340px)",
    globeDiameterWide: GLOBE_1440,
    cardRightAlignsThirdServerCard: true,
    legend: "small ? button with a hover/focus tooltip, no standing caption",
    regionChips:
      "max 6 continents, node count desc, +N overflow, country detail on hover",
  },
  fixture: {
    servers: SERVERS.length,
    countries: NODES.length,
    facingLongitude: Math.round(FACING_DEG * 100) / 100,
    summary: SUMMARY?.country ?? null,
    statusCounts: STATUS_COUNTS,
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

async function openPage(
  browser,
  base,
  { width, height, theme, reducedMotion, locale },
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
  await page.route("**/api/v1/**", handleApi);
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
  await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
    timeout: 30_000,
  });
  await page.waitForFunction(
    (expectedNodes) => {
      const canvas = document.querySelector("[data-globe-canvas]");
      const sparklines = document.querySelectorAll(
        '[data-slot="hero-sparkline"]',
      );
      const nodes = document.querySelector("[data-node-globe]");
      const hint = document.querySelector('[data-slot="hero-globe-hint"]');
      return (
        canvas instanceof HTMLCanvasElement &&
        canvas.width > 100 &&
        sparklines.length === 4 &&
        hint !== null &&
        document.querySelectorAll("[data-region-chip]").length > 0 &&
        document.querySelector('[data-slot="status-server-grid"]') !== null &&
        nodes?.getAttribute("data-globe-nodes") === String(expectedNodes)
      );
    },
    NODES.length,
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  return { page, context, consoleErrors };
}

async function capture(page, name, options = {}) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureLocator(page, selector, name) {
  const file = `${name}.png`;
  await page.locator(selector).screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
  return file;
}

async function captureCanvas(page) {
  return page.locator("[data-globe-canvas]").screenshot({
    animations: "disabled",
  });
}

/** 页面内的几何 / 样式读数；不做断言，只负责取样。 */
async function measure(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Number(box.left.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      };
    };
    const surface = (element) => {
      if (!element) return null;
      const style = getComputedStyle(element);
      return {
        backgroundColor: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        borderTopWidth: style.borderTopWidth,
        borderRightWidth: style.borderRightWidth,
        borderBottomWidth: style.borderBottomWidth,
        borderLeftWidth: style.borderLeftWidth,
        boxShadow: style.boxShadow,
        borderRadius: style.borderRadius,
      };
    };
    const text = (element) => (element ? element.textContent : null);
    const hero = document.querySelector("[data-hero]");
    const card = document.querySelector("[data-hero-card]");
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    const serverGrid = document.querySelector('[data-slot="status-server-grid"]');
    const chipRow = document.querySelector('[data-slot="hero-region-chips"]');
    const overflowChip = document.querySelector(
      '[data-slot="hero-region-overflow"]',
    );
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const canvas = document.querySelector("[data-globe-canvas]");
    const hint = document.querySelector('[data-slot="hero-globe-hint"]');
    const hintTooltip = document.querySelector('[data-slot="tooltip-content"]');
    const heroStyle = hero ? getComputedStyle(hero) : null;
    const serverGridStyle = serverGrid ? getComputedStyle(serverGrid) : null;
    const sparklines = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ];
    const kpiColumns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ];
    const tooltip = document.querySelector("[data-globe-tooltip]");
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
    // 把半透明点阵色叠在页面底色上，量真实显示出来的对比度；
    // 状态节点本身不透明，同样按页面底色算非文本对比度。
    const contrastOver = (foreground, background) => {
      const surface = document.createElement("canvas");
      surface.width = 1;
      surface.height = 1;
      const surfaceCtx = surface.getContext("2d", { willReadFrequently: true });
      if (!surfaceCtx) return null;
      const luminance = (pixel) => {
        const channel = (value) => {
          const normalized = value / 255;
          return normalized <= 0.03928
            ? normalized / 12.92
            : ((normalized + 0.055) / 1.055) ** 2.4;
        };
        return (
          0.2126 * channel(pixel[0]) +
          0.7152 * channel(pixel[1]) +
          0.0722 * channel(pixel[2])
        );
      };
      surfaceCtx.fillStyle = background;
      surfaceCtx.fillRect(0, 0, 1, 1);
      const base = [...surfaceCtx.getImageData(0, 0, 1, 1).data];
      surfaceCtx.fillStyle = foreground;
      surfaceCtx.fillRect(0, 0, 1, 1);
      const drawn = [...surfaceCtx.getImageData(0, 0, 1, 1).data];
      const high = Math.max(luminance(base), luminance(drawn));
      const low = Math.min(luminance(base), luminance(drawn));
      return Number(((high + 0.05) / (low + 0.05)).toFixed(2));
    };
    const background = resolveVar("--background");
    const dot = resolveVar("--globe-dot");
    const nodePalette = {
      online: resolveVar("--success"),
      partial: resolveVar("--warning"),
      offline: resolveVar("--destructive"),
    };
    const theme = document.documentElement.dataset.theme;
    // 旧版点阵 = muted-foreground 60%；这里用同一套叠色算法留一个基线，
    // 断言新点阵的实测对比度确实比旧版高（不是只换了注释）。
    const legacyDot = `color-mix(in oklab, ${
      theme === "light" ? "oklch(0.52 0.035 265.1)" : "oklch(0.7 0.015 285)"
    } 60%, transparent)`;
    const contrast = {
      dot: contrastOver(dot, background),
      legacyDot: contrastOver(legacyDot, background),
      online: contrastOver(nodePalette.online, background),
      partial: contrastOver(nodePalette.partial, background),
      offline: contrastOver(nodePalette.offline, background),
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      theme: document.documentElement.dataset.theme ?? null,
      lang: document.documentElement.lang ?? null,
      colors: {
        background,
        dot,
        nodePalette,
      },
      contrast,
      hero: rect(hero),
      heroGrid: heroStyle
        ? {
            gridTemplateColumns: heroStyle.gridTemplateColumns,
            columnGap: heroStyle.columnGap,
            rowGap: heroStyle.rowGap,
            display: heroStyle.display,
          }
        : null,
      card: rect(card),
      cardPaddingX: card
        ? parseFloat(getComputedStyle(card).paddingLeft) +
          parseFloat(getComputedStyle(card).paddingRight)
        : null,
      cardSurface: surface(card),
      stage: rect(stage),
      stageSurface: surface(stage),
      globe: rect(globe),
      globePosition: globe ? getComputedStyle(globe).position : null,
      globeAriaHidden: globe?.getAttribute("aria-hidden") ?? null,
      globeMode: globe?.getAttribute("data-globe-mode") ?? null,
      globeFacing: globe?.getAttribute("data-globe-facing") ?? null,
      globeNodes: globe?.getAttribute("data-globe-nodes") ?? null,
      globeSummary: globe?.getAttribute("data-globe-summary") ?? null,
      globeBreathe: globe?.getAttribute("data-globe-breathe") ?? null,
      globeBreathPeriod:
        globe?.getAttribute("data-globe-breath-period") ?? null,
      globeHovered: globe?.getAttribute("data-globe-hovered") ?? null,
      statusCounts: {
        online: Number(globe?.getAttribute("data-globe-status-online") ?? "-1"),
        partial: Number(globe?.getAttribute("data-globe-status-partial") ?? "-1"),
        offline: Number(globe?.getAttribute("data-globe-status-offline") ?? "-1"),
      },
      globeInsideCard:
        globe instanceof Element && card instanceof Element
          ? card.contains(globe)
          : null,
      landSamples: Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      ),
      disc: rect(disc),
      canvas: canvas
        ? { width: canvas.width, height: canvas.height }
        : null,
      glow: surface(document.querySelector("[data-globe-glow]")),
      outlineExists: document.querySelector("[data-globe-outline]") !== null,
      hint: {
        tag: hint ? hint.tagName : null,
        ariaLabel: hint?.getAttribute("aria-label") ?? null,
        rect: rect(hint),
        tooltip: hintTooltip
          ? {
              text: text(hintTooltip),
              fontSize: getComputedStyle(hintTooltip).fontSize,
              rect: rect(hintTooltip),
            }
          : null,
      },
      heroAria: card?.getAttribute("aria-label") ?? null,
      palette: {
        online: resolveVar("--success"),
        partial: resolveVar("--warning"),
        offline: resolveVar("--destructive"),
      },
      serverGrid: rect(serverGrid),
      serverGridColumns: serverGridStyle
        ? serverGridStyle.gridTemplateColumns
        : null,
      serverGridGap: serverGridStyle ? serverGridStyle.columnGap : null,
      serverCards: serverGrid
        ? [...serverGrid.children].slice(0, 4).map((element) => rect(element))
        : [],
      chipRow: rect(chipRow),
      chips: [...document.querySelectorAll("[data-region-chip]")].map(
        (element) => ({
          ...rect(element),
          continent: element.getAttribute("data-region-continent"),
          status: element.getAttribute("data-region-status"),
          total: Number(element.getAttribute("data-region-total")),
          online: Number(element.getAttribute("data-region-online")),
          countryCount: Number(
            element.getAttribute("data-region-country-count"),
          ),
          ariaLabel: element.getAttribute("aria-label"),
          text: element.textContent,
          background: getComputedStyle(element).backgroundColor,
          color: getComputedStyle(element).color,
        }),
      ),
      overflowChip: overflowChip
        ? {
            ...rect(overflowChip),
            text: overflowChip.textContent,
            title: overflowChip.getAttribute("title"),
            regions: Number(overflowChip.getAttribute("data-region-overflow")),
            nodes: Number(
              overflowChip.getAttribute("data-region-overflow-nodes"),
            ),
          }
        : null,
      sparklines: sparklines.map((element) => ({
        ...rect(element),
        kind: element.getAttribute("data-kind"),
      })),
      kpiColumns: kpiColumns.map((element) => ({
        ...rect(element),
        kpi: element.getAttribute("data-kpi"),
      })),
      tooltip: tooltip
        ? {
            country: tooltip.getAttribute("data-globe-tooltip-country"),
            status: tooltip.getAttribute("data-globe-tooltip-status"),
            name: text(tooltip.querySelector("[data-globe-tooltip-name]")),
            counts: text(tooltip.querySelector("[data-globe-tooltip-counts]")),
            statusLine: text(
              tooltip.querySelector("[data-globe-tooltip-status-line]"),
            ),
            tone: tooltip
              .querySelector("[data-globe-tooltip-status-line]")
              ?.getAttribute("data-globe-tooltip-tone") ?? null,
            statusColor: (() => {
              const line = tooltip.querySelector(
                "[data-globe-tooltip-status-line]",
              );
              return line ? getComputedStyle(line).color : null;
            })(),
            names: text(tooltip.querySelector("[data-globe-tooltip-names]")),
            text: tooltip.textContent,
            rect: rect(tooltip),
          }
        : null,
    };
  });
}

/** 解析 `868px 460px` 这类计算后的 grid 轨道宽度。 */
function parseTracks(value) {
  return (value ?? "")
    .split(" ")
    .map((track) => Number.parseFloat(track))
    .filter((size) => Number.isFinite(size));
}

function assertCommon(label, metrics, hintAria) {
  check(`${label}: 四条迷你趋势线都在`, metrics.sparklines.length === 4);
  check(
    `${label}: 地球 aria-hidden（装饰层，不抢读屏）`,
    metrics.globeAriaHidden === "true",
    String(metrics.globeAriaHidden),
  );
  check(
    `${label}: 13 个国家节点 + 1.5° 陆地点阵已采样`,
    metrics.globeNodes === String(NODES.length) && metrics.landSamples > 6_000,
    JSON.stringify({
      nodes: metrics.globeNodes,
      samples: metrics.landSamples,
    }),
  );
  check(
    `${label}: 三档状态计数（8 绿 / 2 橙 / 3 红）`,
    metrics.statusCounts.online === STATUS_COUNTS.online &&
      metrics.statusCounts.partial === STATUS_COUNTS.partial &&
      metrics.statusCounts.offline === STATUS_COUNTS.offline,
    JSON.stringify(metrics.statusCounts),
  );
  check(
    `${label}: 没有横向溢出`,
    metrics.scrollWidth <= metrics.viewport.width + 1 &&
      metrics.bodyScrollWidth <= metrics.viewport.width + 1,
    JSON.stringify({
      scrollWidth: metrics.scrollWidth,
      bodyScrollWidth: metrics.bodyScrollWidth,
      viewport: metrics.viewport.width,
    }),
  );
  check(
    `${label}: 主题与语言已应用`,
    ["dark", "light"].includes(metrics.theme) && metrics.lang !== null,
    JSON.stringify({ theme: metrics.theme, lang: metrics.lang }),
  );
  // 点 / 节点对比度：用画布把半透明点阵叠在页面底色上实测。
  const contrast = metrics.contrast;
  check(
    `${label}: 陆地点对比度高于旧版（${contrast?.dot}:1 > ${contrast?.legacyDot}:1）`,
    typeof contrast?.dot === "number" &&
      typeof contrast?.legacyDot === "number" &&
      contrast.dot > contrast.legacyDot,
    JSON.stringify(contrast),
  );
  check(
    `${label}: 陆地点对比度达到可读阈值（暗色 ≥4 / 亮色 ≥2.4）`,
    metrics.theme === "dark" ? contrast?.dot >= 4 : contrast?.dot >= 2.4,
    JSON.stringify({ theme: metrics.theme, dot: contrast?.dot }),
  );
  check(
    `${label}: 亮色点阵使用 #9aa0ad`,
    metrics.theme !== "light" || metrics.colors?.dot === "rgb(154, 160, 173)",
    JSON.stringify(metrics.colors?.dot),
  );
  check(
    `${label}: 三档节点色对页面底色 ≥4.5:1`,
    ["online", "partial", "offline"].every(
      (status) => contrast?.[status] >= 4.5,
    ),
    JSON.stringify(contrast),
  );
  // 地球不在卡片里：卡片不再为它留白。
  check(
    `${label}: 地球在 KPI 卡片之外`,
    metrics.globeInsideCard === false,
    String(metrics.globeInsideCard),
  );
  check(
    `${label}: 地球不绝对定位`,
    metrics.globePosition !== "absolute",
    String(metrics.globePosition),
  );
  // 图例是一个带无障碍名称的问号按钮，常驻说明文字已经收进 tooltip。
  check(
    `${label}: 图例是带 aria-label 的问号按钮`,
    metrics.hint.tag === "BUTTON" && metrics.hint.ariaLabel === hintAria,
    JSON.stringify({
      tag: metrics.hint.tag,
      ariaLabel: metrics.hint.ariaLabel,
      expected: hintAria,
    }),
  );
  // 球体不画轮廓，只有一层极淡光晕。
  check(
    `${label}: 不画球体轮廓`,
    metrics.outlineExists === false,
    String(metrics.outlineExists),
  );
}

/**
 * 页头与服务器列表共用同一套 4 列栅格。
 *
 * - KPI 卡片占 3 列 + 2 个 gap，右缘 = 第 3 张服务器卡右缘；
 * - 地球占最后 1 列（1440 下 336px），不套卡片材质；
 * - 卡片高度不超过地球区域，地区 chips 填在卡片下部。
 */
function assertWideLayout(label, metrics) {
  const tracks = parseTracks(metrics.heroGrid?.gridTemplateColumns);
  const gap = Number.parseFloat(metrics.heroGrid?.columnGap ?? "0");
  const serverTracks = parseTracks(metrics.serverGridColumns);
  const serverGap = Number.parseFloat(metrics.serverGridGap ?? "0");
  check(
    `${label}: 页头与列表同为 4 列栅格`,
    tracks.length === 4 &&
      serverTracks.length === 4 &&
      Math.abs(gap - serverGap) <= 0.1,
    JSON.stringify({ hero: metrics.heroGrid, server: metrics.serverGridColumns }),
  );
  const expectedCardWidth =
    tracks.length === 4 ? tracks[0] + tracks[1] + tracks[2] + gap * 2 : 0;
  check(
    `${label}: KPI 卡片占 3 列（${expectedCardWidth.toFixed(1)}px）`,
    metrics.card !== null &&
      Math.abs(metrics.card.width - expectedCardWidth) <= 1,
    JSON.stringify({ card: metrics.card, tracks, gap }),
  );
  check(
    `${label}: 第 3 张服务器卡存在`,
    metrics.serverCards.length >= 3 && metrics.serverCards[2] !== null,
    JSON.stringify(metrics.serverCards.length),
  );
  const thirdCardRight = metrics.serverCards[2]?.right ?? null;
  check(
    `${label}: 卡片右缘 = 第 3 张服务器卡右缘（≤1px）`,
    metrics.card !== null &&
      thirdCardRight !== null &&
      Math.abs(metrics.card.right - thirdCardRight) <= 1,
    JSON.stringify({
      cardRight: metrics.card?.right,
      thirdServerCardRight: thirdCardRight,
      delta:
        metrics.card && thirdCardRight !== null
          ? Number((metrics.card.right - thirdCardRight).toFixed(2))
          : null,
    }),
  );
  check(
    `${label}: 地球占最后 1 列（${tracks[3]?.toFixed(1)}px，300–340）`,
    tracks.length === 4 &&
      tracks[3] >= GLOBE_MIN - 1 &&
      tracks[3] <= GLOBE_MAX + 1 &&
      metrics.disc !== null &&
      Math.abs(metrics.disc.width - tracks[3]) <= 1,
    JSON.stringify({ track: tracks[3], disc: metrics.disc }),
  );
  check(
    `${label}: 1440 地球 336px（误差 ≤1px）`,
    metrics.disc !== null &&
      Math.abs(metrics.disc.width - GLOBE_1440) <= 1 &&
      Math.abs(metrics.disc.height - GLOBE_1440) <= 1,
    JSON.stringify(metrics.disc),
  );
  check(
    `${label}: 球区靠右对齐、与卡片之间留出一个 gap`,
    metrics.stage !== null &&
      metrics.hero !== null &&
      metrics.card !== null &&
      Math.abs(metrics.stage.right - metrics.hero.right) <= 1 &&
      Math.abs(metrics.stage.width - tracks[3]) <= 1 &&
      Math.abs(metrics.stage.left - (metrics.card.right + gap)) <= 1,
    JSON.stringify({
      stage: metrics.stage,
      hero: metrics.hero,
      card: metrics.card,
      gap,
    }),
  );
  check(
    `${label}: 地球区域没有卡片材质（无底色 / 边框 / 环 / 影）`,
    metrics.stageSurface !== null &&
      metrics.stageSurface.backgroundColor === "rgba(0, 0, 0, 0)" &&
      metrics.stageSurface.backgroundImage === "none" &&
      [
        metrics.stageSurface.borderTopWidth,
        metrics.stageSurface.borderRightWidth,
        metrics.stageSurface.borderBottomWidth,
        metrics.stageSurface.borderLeftWidth,
      ].every((width) => width === "0px") &&
      metrics.stageSurface.boxShadow === "none",
    JSON.stringify(metrics.stageSurface),
  );
  check(
    `${label}: 卡片高度不超过地球区域（300–340）`,
    metrics.card !== null &&
      metrics.disc !== null &&
      metrics.card.height <= metrics.disc.height + 1 &&
      metrics.card.height <= GLOBE_MAX + 1,
    JSON.stringify({
      cardHeight: metrics.card?.height,
      discHeight: metrics.disc?.height,
    }),
  );
  check(
    `${label}: 四列 KPI 等分铺满卡片内容宽度`,
    metrics.kpiColumns.length === 4 &&
      metrics.card !== null &&
      metrics.cardPaddingX !== null &&
      Math.abs(
        Math.max(...metrics.kpiColumns.map((column) => column.width)) -
          Math.min(...metrics.kpiColumns.map((column) => column.width)),
      ) <= 2 &&
      Math.abs(
        metrics.kpiColumns[0].left -
          (metrics.card.left + metrics.cardPaddingX / 2),
      ) <= 2 &&
      Math.abs(
        metrics.kpiColumns[3].right -
          (metrics.card.right - metrics.cardPaddingX / 2),
      ) <= 2,
    JSON.stringify({
      widths: metrics.kpiColumns.map((column) => column.width),
      card: metrics.card,
      cardPaddingX: metrics.cardPaddingX,
      firstLeft: metrics.kpiColumns[0]?.left,
      lastRight: metrics.kpiColumns[3]?.right,
    }),
  );
  check(
    `${label}: 问号在球区右上角`,
    metrics.stage !== null &&
      metrics.hint.rect !== null &&
      Math.abs(metrics.hint.rect.right - metrics.stage.right) <= 1 &&
      Math.abs(metrics.hint.rect.top - metrics.stage.top) <= 1,
    JSON.stringify({ stage: metrics.stage, hint: metrics.hint.rect }),
  );
}

function assertNarrowLayout(label, metrics) {
  check(
    `${label}: <lg 地球在 KPI 卡片下方`,
    metrics.card !== null &&
      metrics.stage !== null &&
      metrics.stage.top >= metrics.card.bottom,
    JSON.stringify({ card: metrics.card, stage: metrics.stage }),
  );
  check(
    `${label}: <lg 球宽跟随容器（300–340）`,
    metrics.disc !== null &&
      metrics.disc.width <= GLOBE_MAX + 1 &&
      metrics.disc.width >= GLOBE_MIN,
    JSON.stringify(metrics.disc),
  );
  check(
    `${label}: <lg KPI 卡片满宽、球区水平居中`,
    metrics.card !== null &&
      metrics.hero !== null &&
      Math.abs(metrics.card.width - metrics.hero.width) <= 1 &&
      Math.abs(
        (metrics.stage.left + metrics.stage.right) / 2 -
          (metrics.hero.left + metrics.hero.right) / 2,
      ) <= 1,
    JSON.stringify({ card: metrics.card, hero: metrics.hero, stage: metrics.stage }),
  );
  check(
    `${label}: 迷你图保持 20px 高`,
    metrics.sparklines.every((line) => Math.abs(line.height - 20) <= 0.5),
    JSON.stringify(metrics.sparklines.map((line) => line.height)),
  );
}

/** 用节点质心 + 正交投影算出某个国家在页面上的 client 坐标。 */
function projectNode(country, disc, rotationDegrees) {
  const node = NODES.find((item) => item.country === country);
  if (!node) throw new Error(`fixture has no ${country}`);
  const point = projectGlobePoint(
    node.lon,
    node.lat,
    (rotationDegrees * Math.PI) / 180,
  );
  const radius = Math.min(disc.width, disc.height) / 2 - 1;
  const offset = globeDiscOffset(point, radius);
  if (!offset) throw new Error(`${country} is on the far side`);
  return {
    country,
    status: node.status,
    total: node.total,
    online: node.online,
    offline: node.offline,
    topNames: node.topNames,
    globeRadius: radius,
    nodeRadius: globeNodeRadius(node.total),
    x: disc.left + disc.width / 2 + offset.x,
    y: disc.top + disc.height / 2 + offset.y,
    z: point.z,
  };
}

/**
 * 画布像素取样：国家圆点中心的颜色必须是状态色，圆的直径随台数变大。
 * 读取的是 canvas 原始像素（CSS 遮罩不影响），因此不受球缘渐隐干扰。
 */
async function sampleCanvas(page, targets) {
  return page.evaluate((positions) => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;

    const resolveVar = (name) => {
      const probe = document.createElement("div");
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
      online: resolveVar("--globe-online"),
      partial: resolveVar("--globe-partial"),
      offline: resolveVar("--globe-offline"),
      success: resolveVar("--success"),
      warning: resolveVar("--warning"),
      destructive: resolveVar("--destructive"),
    };

    const pixel = (px, py) => [...ctx.getImageData(px, py, 1, 1).data];
    // 国家整片点阵也用同一个状态色（透明度 0.8），只比 RGB 会把相邻的陆地点
    // 也算进节点直径；节点填充接近不透明（>= 0.88），用 alpha 门槛把点阵排除。
    const same = (data, rgb) =>
      data[3] > 235 &&
      Math.abs(data[0] - rgb[0]) <= 10 &&
      Math.abs(data[1] - rgb[1]) <= 10 &&
      Math.abs(data[2] - rgb[2]) <= 10;

    const samples = positions.map((position) => {
      const px = Math.round((position.x - rect.left) * scaleX);
      const py = Math.round((position.y - rect.top) * scaleY);
      const rgb = palette[position.status];
      let left = px;
      let right = px;
      while (px - left < 24 && same(pixel(left - 1, py), rgb)) left -= 1;
      while (right - px < 24 && same(pixel(right + 1, py), rgb)) right += 1;
      return {
        country: position.country,
        status: position.status,
        nominalRadius: position.radius,
        pixel: pixel(px, py),
        expected: rgb,
        diameter: right - left + 1,
      };
    });

    return { palette, samples };
  }, targets);
}

async function hoverNode(page, target) {
  await page.mouse.move(target.x, target.y);
  await page.waitForFunction(
    (country) =>
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-hovered") === country,
    target.country,
    { timeout: 5_000 },
  );
  await page.waitForSelector("[data-globe-tooltip]", { timeout: 5_000 });
  await page.waitForTimeout(120);
}

/**
 * 悬停/聚焦「?」：tooltip 必须展开为完整的双语图例，而不是常驻在页面里。
 * tooltip 走 Radix Portal，所以截图用整页 / 视口，不能用 hero 局部截图。
 */
async function checkHintTooltip(
  page,
  label,
  expectedText,
  expectedLegends,
  shotName,
) {
  // 先回到页顶：地球绝对定位会向上溢出卡片，滚动后「?」可能被吸顶导航盖住。
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(120);
  const trigger = page.locator('[data-slot="hero-globe-hint"]');
  await trigger.hover();
  await page.waitForSelector('[data-slot="tooltip-content"]', {
    timeout: 5_000,
  });
  await page.waitForTimeout(220);
  const tip = await page.evaluate(() => {
    const element = document.querySelector('[data-slot="tooltip-content"]');
    if (!element) return null;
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
    return {
      hint: element.querySelector("[data-globe-hint-text]")?.textContent ?? null,
      legends: [...element.querySelectorAll("[data-globe-legend]")].map(
        (line) => ({
          status: line.getAttribute("data-globe-legend"),
          text: line.textContent,
          color: getComputedStyle(line).color,
          dot: getComputedStyle(line.firstElementChild).backgroundColor,
        }),
      ),
      palette: {
        online: resolveVar("--success"),
        partial: resolveVar("--warning"),
        offline: resolveVar("--destructive"),
      },
      text: element.textContent,
      fontSize: getComputedStyle(element).fontSize,
      rect: element.getBoundingClientRect().toJSON(),
    };
  });
  report.metrics[`${label}-hint-tooltip`] = tip;
  check(
    `${label}: 问号 tooltip 第一行 = hero.globeHint`,
    tip?.hint === expectedText,
    JSON.stringify({ hint: tip?.hint, expected: expectedText }),
  );
  check(
    `${label}: 图例三行 = 绿 / 黄 / 红文字`,
    ["online", "partial", "offline"].every(
      (status) =>
        tip?.legends?.find((line) => line.status === status)?.text ===
        expectedLegends[status],
    ),
    JSON.stringify(tip?.legends),
  );
  check(
    `${label}: 图例三行颜色 = success / warning / destructive`,
    ["online", "partial", "offline"].every(
      (status) =>
        tip?.legends?.find((line) => line.status === status)?.color ===
        tip.palette[status],
    ),
    JSON.stringify({
      legends: tip?.legends,
      palette: tip?.palette,
    }),
  );
  check(
    `${label}: 问号 tooltip 12px`,
    tip?.fontSize === "12px",
    String(tip?.fontSize),
  );
  if (shotName) await capture(page, shotName);
  // 收起，避免污染后续截图。
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  // 键盘用户同样能展开：聚焦问号按钮即可（Radix Tooltip）。
  await trigger.focus();
  const openedOnFocus = await page
    .waitForSelector('[data-slot="tooltip-content"]', { timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  check(`${label}: 问号键盘聚焦也展开 tooltip`, openedOnFocus);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
}

/** 大洲 chips：数量 / 排序 / 三色映射 / 其他 / +N / 不溢出。 */
function assertRegionChips(label, metrics) {
  const expected = REGIONS.chips;
  check(
    `${label}: 大洲 chips 最多 6 枚`,
    metrics.chips.length === expected.length &&
      metrics.chips.length === Math.min(6, expected.length),
    JSON.stringify({
      rendered: metrics.chips.length,
      expected: expected.length,
    }),
  );
  check(
    `${label}: chips 按节点数降序，顺序与聚合一致`,
    metrics.chips.every(
      (chip, index) =>
        chip.continent === (expected[index]?.continent ?? null) &&
        chip.total === expected[index]?.total &&
        chip.online === expected[index]?.online,
    ),
    JSON.stringify(
      metrics.chips.map((chip) => [chip.continent, chip.total, chip.online]),
    ),
  );
  check(
    `${label}: chips 的节点数单调不增`,
    metrics.chips.every(
      (chip, index) =>
        index === 0 || metrics.chips[index - 1].total >= chip.total,
    ),
    JSON.stringify(metrics.chips.map((chip) => chip.total)),
  );
  // 每枚 chip 的 `在线/总数` 与 aria-label 都来自同一份数据。
  check(
    `${label}: chip 文本含「在线/总数」且 aria-label 完整`,
    metrics.chips.every((chip) => {
      const group = expected.find(
        (item) => item.continent === chip.continent,
      );
      return (
        group !== undefined &&
        chip.text.includes(`${group.online}/${group.total}`) &&
        typeof chip.ariaLabel === "string" &&
        chip.ariaLabel.length > 0 &&
        chip.countryCount === group.countries.length
      );
    }),
    JSON.stringify(
      metrics.chips.map((chip) => [
        chip.text,
        chip.ariaLabel,
        chip.countryCount,
      ]),
    ),
  );
  // 三档状态色在 fixture 里各至少一枚。
  const statuses = new Set(metrics.chips.map((chip) => chip.status));
  check(
    `${label}: 绿 / 黄 / 红三档 chip 同屏`,
    statuses.has("online") &&
      statuses.has("partial") &&
      statuses.has("offline"),
    JSON.stringify([...statuses]),
  );
  // 没有 country_code 的节点归到「其他」，不再单独一枚「未分组」chip。
  const other = metrics.chips.find((chip) => chip.continent === "OTHER");
  check(
    `${label}: 无 country_code 的节点归到「其他」大洲`,
    other !== undefined &&
      other.status === "partial" &&
      (other.text ?? "").startsWith(zh.publicStatus.hero.continents.other),
    JSON.stringify(other),
  );
  const colors = new Map(
    metrics.chips.map((chip) => [chip.status, chip.background]),
  );
  check(
    `${label}: 三档底色互不相同（状态色 8%）`,
    colors.size >= 3 &&
      colors.get("online") !== colors.get("partial") &&
      colors.get("partial") !== colors.get("offline") &&
      colors.get("online") !== colors.get("offline"),
    JSON.stringify([...colors]),
  );
  check(
    `${label}: 超过 6 个大洲才显示 +N`,
    REGIONS.overflow === 0
      ? metrics.overflowChip === null
      : metrics.overflowChip !== null &&
        metrics.overflowChip.text === `+${REGIONS.overflow}` &&
        metrics.overflowChip.regions === REGIONS.overflow &&
        metrics.overflowChip.nodes === REGIONS.hiddenNodes,
    JSON.stringify({
      overflowChip: metrics.overflowChip,
      expected: REGIONS.overflow,
    }),
  );
  check(
    `${label}: chips 行不超出卡片右缘`,
    metrics.chipRow !== null &&
      metrics.card !== null &&
      metrics.chipRow.right <= metrics.card.right - 1,
    JSON.stringify({
      chipRow: metrics.chipRow,
      card: metrics.card,
    }),
  );
}

/**
 * 悬停第一枚大洲 chip：浮层最多 8 行国家明细，每行是「国家名 + 在线/总数」。
 * 截图包含 chips 行与浮层；暗色 / 亮色各一张。
 */
async function checkRegionDetail(page, label, width, theme) {
  const expected = REGIONS.chips[0];
  const chip = page.locator("[data-region-chip]").first();
  await chip.hover();
  await page.waitForSelector("[data-region-detail]", { timeout: 3_000 });
  const detail = page.locator("[data-region-detail]");
  const data = await detail.evaluate((element) => {
    const rows = [...element.querySelectorAll("[data-region-detail-row]")];
    return {
      continent: element.getAttribute("data-region-detail-continent"),
      countryCount: Number(
        element.getAttribute("data-region-detail-country-count"),
      ),
      rows: rows.map((row) => ({
        country: row.getAttribute("data-region-detail-country"),
        online: Number(row.getAttribute("data-region-detail-online")),
        total: Number(row.getAttribute("data-region-detail-total")),
        text: row.textContent,
      })),
    };
  });
  report.metrics[`${label}-region-detail`] = data;

  check(
    `${label}: 悬停展开首枚大洲的国家明细`,
    data.continent === expected.continent &&
      data.countryCount === expected.countries.length,
    JSON.stringify(data),
  );
  check(
    `${label}: 明细行数 = min(8, 国家数)`,
    data.rows.length === Math.min(8, expected.countries.length),
    JSON.stringify({
      rows: data.rows.length,
      expected: Math.min(8, expected.countries.length),
    }),
  );
  check(
    `${label}: 明细每行是「国家名 + 在线/总数」`,
    data.rows.every((row) => {
      const match = expected.countries.find(
        (country) => (country.country ?? "ungrouped") === row.country,
      );
      return (
        match !== undefined &&
        row.online === match.online &&
        row.total === match.total &&
        (row.text ?? "").includes(`${match.online}/${match.total}`)
      );
    }),
    JSON.stringify(data.rows),
  );

  const chipRow = await page
    .locator('[data-slot="hero-region-chips"]')
    .boundingBox();
  const detailBox = await detail.boundingBox();
  if (chipRow !== null && detailBox !== null) {
    const x = Math.max(0, Math.min(chipRow.x, detailBox.x) - 12);
    const y = Math.max(0, detailBox.y - 12);
    const right = Math.min(
      page.viewportSize()?.width ?? 1440,
      Math.max(chipRow.x + chipRow.width, detailBox.x + detailBox.width) + 12,
    );
    const bottom = Math.min(
      page.viewportSize()?.height ?? 900,
      Math.max(chipRow.y + chipRow.height, detailBox.y + detailBox.height) + 12,
    );
    await page.screenshot({
      path: resolve(OUT, `region-detail-hover-${width}-${theme}.png`),
      animations: "disabled",
      clip: {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      },
    });
    report.shots.push({
      name: `region-detail-hover-${width}-${theme}`,
      file: `region-detail-hover-${width}-${theme}.png`,
    });
  }
  await captureLocator(
    page,
    "[data-region-detail]",
    `region-detail-tooltip-${width}-${theme}`,
  );

  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
}

async function runViewport(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_ZH);
  check(
    `${label}: 页头 aria-label 是「服务概况」`,
    metrics.heroAria === HERO_ARIA_ZH,
    metrics.heroAria,
  );
  check(
    `${label}: 汇总节点（JP）与 2.4s 呼吸环`,
    metrics.globeSummary === SUMMARY.country &&
      metrics.globeBreathe === "on" &&
      metrics.globeBreathPeriod === "2400",
    JSON.stringify({
      summary: metrics.globeSummary,
      breathe: metrics.globeBreathe,
      period: metrics.globeBreathPeriod,
    }),
  );

  if (width >= 1024) {
    assertWideLayout(label, metrics);
  } else {
    assertNarrowLayout(label, metrics);
  }
  assertRegionChips(label, metrics);

  await captureLocator(page, '[data-slot="hero-globe-stage"]', `globe-${width}-${theme}`);
  await captureLocator(page, "[data-hero]", `hero-${width}-${theme}`);
  await captureLocator(
    page,
    '[data-slot="hero-region-chips"]',
    `region-chips-${width}-${theme}`,
  );
  if (width < 1024) {
    await capture(page, `page-${width}-${theme}`, { fullPage: true });
  } else {
    await capture(page, `viewport-${width}-${theme}`);
  }

  // 图例已经收进问号：悬停展开 tooltip，单独留一张证据图。
  if (width >= 1024) {
    await checkHintTooltip(
      page,
      label,
      HINT_ZH,
      LEGEND_ZH,
      `hint-tooltip-${width}-${theme}`,
    );
    await checkRegionDetail(page, label, width, theme);
  }

  // 自转：间隔 1.5s 的两张画布截图必须不同（约 13.7°）。
  const first = await captureCanvas(page);
  await page.waitForTimeout(1500);
  const second = await captureCanvas(page);
  check(
    `${label}: 地球在旋转（1.5s 两次截图像素不同）`,
    !first.equals(second),
    `bytes ${first.length} / ${second.length}`,
  );
  writeFileSync(resolve(OUT, `${width}-${theme}-rotation-a.png`), first);
  writeFileSync(resolve(OUT, `${width}-${theme}-rotation-b.png`), second);
  report.shots.push({
    name: `${width}-${theme}-rotation-a`,
    file: `${width}-${theme}-rotation-a.png`,
  });
  report.shots.push({
    name: `${width}-${theme}-rotation-b`,
    file: `${width}-${theme}-rotation-b.png`,
  });

  // 主题切换由 MutationObserver 触发重绘：只改 data-theme 也应该变亮 / 变暗。
  const beforeTheme = await captureCanvas(page);
  await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    root.classList.toggle("dark", root.dataset.theme === "dark");
  });
  await page.waitForTimeout(150);
  const afterTheme = await captureCanvas(page);
  check(
    `${label}: 主题变化触发地球重绘`,
    !beforeTheme.equals(afterTheme),
    `bytes ${beforeTheme.length} / ${afterTheme.length}`,
  );

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** reduced-motion：静止、可悬停、节点三色与 tooltip 的确定性取样。 */
async function runStatic(browser, base) {
  const label = "1440/reduced-motion";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    locale: "zh-CN",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_ZH);
  check(
    `${label}: 地球处于静止模式`,
    metrics.globeMode === "static",
    metrics.globeMode,
  );
  check(
    `${label}: 呼吸环随 reduced-motion 关闭`,
    metrics.globeBreathe === "off",
    String(metrics.globeBreathe),
  );
  check(
    `${label}: 面向节点最多的国家（JP 约东经 137°）`,
    metrics.globeFacing !== null &&
      Math.abs(Number(metrics.globeFacing) - Math.round(FACING_DEG)) <= 1,
    String(metrics.globeFacing),
  );

  // 1.5s 后两张画布截图必须完全相同。
  const first = await captureCanvas(page);
  await page.waitForTimeout(1500);
  const second = await captureCanvas(page);
  check(
    `${label}: 1.5s 两次截图完全相同`,
    first.equals(second),
    `bytes ${first.length} / ${second.length}`,
  );
  writeFileSync(resolve(OUT, "reduced-motion-a.png"), first);
  writeFileSync(resolve(OUT, "reduced-motion-b.png"), second);
  report.shots.push({ name: "reduced-motion-a", file: "reduced-motion-a.png" });
  report.shots.push({ name: "reduced-motion-b", file: "reduced-motion-b.png" });

  await captureLocator(page, "[data-hero]", "hero-reduced-motion-1440-dark");
  await capture(page, "page-reduced-motion-1440-dark");

  // ---- 节点三色：画布像素必须等于 --globe-* 状态色 ----
  const targets = ["JP", "CN", "KR", "HK"].map((country) => {
    const target = projectNode(country, metrics.disc, FACING_DEG);
    return {
      country: target.country,
      status: target.status,
      x: target.x,
      y: target.y,
      radius: target.nodeRadius,
    };
  });
  const sampled = await sampleCanvas(page, targets);
  report.metrics[`${label}-nodes`] = sampled;
  check(
    `${label}: 画布取样可用`,
    sampled !== null && sampled.samples.length === targets.length,
    JSON.stringify(sampled?.samples?.length),
  );
  if (sampled) {
    const { palette, samples } = sampled;
    check(
      `${label}: 状态色 = success / warning / destructive`,
      palette.online.join() === palette.success.join() &&
        palette.partial.join() === palette.warning.join() &&
        palette.offline.join() === palette.destructive.join(),
      JSON.stringify(palette),
    );
    for (const sample of samples) {
      check(
        `${label}: ${sample.country}（${sample.status}）圆点颜色正确`,
        Math.abs(sample.pixel[0] - sample.expected[0]) <= 8 &&
          Math.abs(sample.pixel[1] - sample.expected[1]) <= 8 &&
          Math.abs(sample.pixel[2] - sample.expected[2]) <= 8 &&
          sample.pixel[3] > 32,
        JSON.stringify({ pixel: sample.pixel, expected: sample.expected }),
      );
    }
    const jp = samples.find((sample) => sample.country === "JP");
    const hk = samples.find((sample) => sample.country === "HK");
    check(
      `${label}: 节点直径随台数变大（JP 4 台 8px > HK 1 台 4px）`,
      jp.diameter > hk.diameter &&
        jp.diameter >= 7 &&
        hk.diameter >= 3 &&
        jp.diameter <= 10 &&
        hk.diameter <= 6,
      JSON.stringify({ jp: jp.diameter, hk: hk.diameter }),
    );
    // 1 台 = 半径 2px（直径约 4px），4 台 = 半径 4px（直径约 8px）；
    // 2px 卡片色描边落在填充之外，不改变填充直径。
    check(
      `${label}: 节点直径约等于 2 × 半径（直径 4–9px）`,
      Math.abs(hk.diameter - hk.nominalRadius * 2) <= 2 &&
        Math.abs(jp.diameter - jp.nominalRadius * 2) <= 2 &&
        hk.nominalRadius === 2 &&
        jp.nominalRadius === 4,
      JSON.stringify({
        hk: { diameter: hk.diameter, radius: hk.nominalRadius },
        jp: { diameter: jp.diameter, radius: jp.nominalRadius },
      }),
    );
  }

  // ---- 悬停 tooltip：全在线 / 部分离线 / 全离线各一张 ----
  const expectations = [
    {
      country: "JP",
      status: "online",
      label: zh.publicStatus.hero.globeStatusOnline,
      file: "tooltip-all-online-1440-dark",
    },
    {
      country: "CN",
      status: "partial",
      label: zh.publicStatus.hero.globeStatusPartial,
      file: "tooltip-partial-1440-dark",
    },
    {
      country: "KR",
      status: "offline",
      label: zh.publicStatus.hero.globeStatusOffline,
      file: "tooltip-all-offline-1440-dark",
    },
  ];
  for (const expectation of expectations) {
    const target = projectNode(expectation.country, metrics.disc, FACING_DEG);
    await hoverNode(page, target);
    const hovered = await measure(page);
    report.metrics[`${label}-tooltip-${expectation.country}`] = hovered.tooltip;
    check(
      `${label}: ${expectation.country} 悬停命中`,
      hovered.globeHovered === expectation.country,
      String(hovered.globeHovered),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态 = ${expectation.status}`,
      hovered.tooltip?.status === expectation.status,
      JSON.stringify(hovered.tooltip),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态行 = ${expectation.label}`,
      hovered.tooltip?.statusLine === expectation.label &&
        hovered.tooltip?.tone === expectation.status,
      JSON.stringify({
        statusLine: hovered.tooltip?.statusLine,
        tone: hovered.tooltip?.tone,
      }),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态行用对应状态色`,
      hovered.tooltip?.statusColor === hovered.palette[expectation.status],
      JSON.stringify({
        statusColor: hovered.tooltip?.statusColor,
        expected: hovered.palette[expectation.status],
      }),
    );
    check(
      `${label}: ${expectation.country} tooltip 台数 = ${target.total}/${target.online}/${target.offline}`,
      typeof hovered.tooltip?.counts === "string" &&
        hovered.tooltip.counts.includes(String(target.total)) &&
        hovered.tooltip.counts.includes(String(target.online)) &&
        hovered.tooltip.counts.includes(String(target.offline)),
      JSON.stringify(hovered.tooltip?.counts),
    );
    const shownNames =
      hovered.tooltip?.names === null || hovered.tooltip?.names === undefined
        ? []
        : hovered.tooltip.names.split(" · ");
    check(
      `${label}: ${expectation.country} tooltip 最多 3 个节点名且都来自该国`,
      shownNames.length > 0 &&
        shownNames.length <= 3 &&
        shownNames.every((name) =>
          SERVERS.some(
            (server) =>
              server.name === name && server.country_code === expectation.country,
          ),
        ),
      JSON.stringify(shownNames),
    );
    check(
      `${label}: ${expectation.country} tooltip 国家名是本地化名称`,
      typeof hovered.tooltip?.name === "string" &&
        hovered.tooltip.name.length > 0 &&
        hovered.tooltip.name !== expectation.country,
      JSON.stringify(hovered.tooltip?.name),
    );
    await captureLocator(page, "[data-hero]", expectation.file);
  }
  // 全离线国家（KR）的 tooltip 应该把离线节点排在前面（topNames 口径）。
  const krTooltip = report.metrics[`${label}-tooltip-KR`];
  check(
    `${label}: 全离线国家的 tooltip 列出节点名`,
    typeof krTooltip?.names === "string" && krTooltip.names.length > 0,
    JSON.stringify(krTooltip?.names),
  );

  // 离开球面：tooltip 收起。
  await page.mouse.move(5, 5);
  await page.waitForFunction(
    () => document.querySelector("[data-globe-tooltip]") === null,
    null,
    { timeout: 5_000 },
  );
  check(`${label}: 指针离开后 tooltip 收起`, true);

  // 没有点击行为：点一下不跳转、不弹窗。
  const beforeUrl = page.url();
  const jp = projectNode("JP", metrics.disc, FACING_DEG);
  await page.mouse.click(jp.x, jp.y);
  await page.waitForTimeout(160);
  const clicked = await page.evaluate(
    () => ({
      dialog: document.querySelector('[role="dialog"]') !== null,
      tooltip: document.querySelector("[data-globe-tooltip]") !== null,
    }),
  );
  check(
    `${label}: 点击不产生跳转 / 弹窗`,
    page.url() === beforeUrl && clicked.dialog === false,
    JSON.stringify({ url: page.url(), ...clicked }),
  );

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 英文页：图例与 tooltip 标签都要有英文。 */
async function runEnglish(browser, base) {
  const label = "1440/en";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    locale: "en",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_EN);
  await captureLocator(page, "[data-hero]", "hero-1440-dark-en");
  await checkHintTooltip(
    page,
    label,
    HINT_EN,
    LEGEND_EN,
    "hint-tooltip-1440-dark-en",
  );

  const cn = projectNode("CN", metrics.disc, FACING_DEG);
  await hoverNode(page, cn);
  const hovered = await measure(page);
  report.metrics[`${label}-tooltip`] = hovered.tooltip;
  check(
    `${label}: 英文 tooltip 用 Total / Online / Offline`,
    typeof hovered.tooltip?.counts === "string" &&
      /Total/.test(hovered.tooltip.counts) &&
      /Online/.test(hovered.tooltip.counts) &&
      /Offline/.test(hovered.tooltip.counts),
    JSON.stringify(hovered.tooltip?.counts),
  );
  check(
    `${label}: 英文国家名`,
    hovered.tooltip?.name === "China",
    JSON.stringify(hovered.tooltip?.name),
  );
  await captureLocator(page, "[data-hero]", "tooltip-partial-1440-dark-en");

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 断点之间的横向溢出（1280 / 1024 / 768）。 */
async function runOverflow(browser, base) {
  for (const width of [1280, 1024, 768]) {
    const label = `${width}/overflow`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width,
      height: 900,
      theme: "dark",
      reducedMotion: "reduce",
      locale: "zh-CN",
    });
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    check(
      `${label}: 没有横向溢出`,
      metrics.scrollWidth <= width + 1 &&
        metrics.bodyScrollWidth <= width + 1,
      JSON.stringify({
        scrollWidth: metrics.scrollWidth,
        bodyScrollWidth: metrics.bodyScrollWidth,
      }),
    );
    check(
      `${label}: 迷你图仍在`,
      metrics.sparklines.length === 4 &&
        metrics.sparklines.every((line) => line.height > 0 && line.width > 0),
      JSON.stringify(metrics.sparklines.map((line) => [line.width, line.height])),
    );
    assertRegionChips(label, metrics);
    check(
      `${label}: 无 console 错误`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await context.close();
  }
}

DIST = await snapshotDist();
const { server: staticServer, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
});

try {
  for (const scenario of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 1440, height: 900, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runViewport(browser, BASE, scenario);
  }
  await runStatic(browser, BASE);
  await runEnglish(browser, BASE);
  await runOverflow(browser, BASE);
} finally {
  await browser.close();
  staticServer.close();
  rmSync(DIST, { recursive: true, force: true });
}

const failed = report.checks.filter((item) => !item.ok);
writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const wide = report.metrics["1440/dark"];
const nodeSamples = report.metrics["1440/reduced-motion-nodes"]?.samples ?? [];
const nodeReading = (country) => {
  const sample = nodeSamples.find((item) => item.country === country);
  return sample
    ? `半径 ${Math.round(sample.nominalRadius * 100) / 100}px / 直径 ${sample.diameter}px`
    : "—";
};
writeFileSync(
  resolve(OUT, "README.md"),
  `# 页头栅格 + 点阵地球 + 地区 chips 验收 / Hero grid, globe, region chips

**中文**：探针页（\`/status\`）页头与服务器列表共用同一套栅格
（\`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4\`）。KPI 卡片占
3 列（xl）/ 2 列（lg、sm），地球占最后 1 列；1440 下卡片右缘与第 3 张服务器卡
右缘对齐（误差 ≤1px），地球宽 **${wide?.disc?.width ?? GLOBE_1440}px**。
卡片里的四列 KPI 等分铺满内容宽度，列距 40px，面积图随列宽变长。
地球不套卡片、无边框、无底色，只保留一层 primary 3–4% 的径向光晕；
\`<lg\` 时地球落到卡片下方，宽度最多 340px。

节点按状态着色（绿 = 全部在线、黄 = 部分离线、红 = 全部离线），
**直径 4–9px**（按台数）、外圈 **2px** 卡片色描边；陆地点阵暗色用
foreground 45%、亮色约 #9aa0ad，点半径略增。悬停给出国家名、总 / 在线 /
离线、一行状态文字（绿 / 黄 / 红）与最多 3 个节点名，没有点击行为。
图例收成球右上角的小问号，tooltip 里逐行给出绿 / 黄 / 红三档。

卡片脚注下方新增「地区分布」chips：按大洲聚合，最多 6 枚、按节点数降序，
每枚显示大洲名 + \`在线/总数\`，底色是状态色的 8%；超过 6 个折成 \`+N\`；
没有国家代码的节点归到「其他」。chips 只读；悬停 / 聚焦才展开该大洲内的
国家明细（最多 8 行，其余 \`+N\`），不新增下钻。

\`\`\`
1440（同一套 4 列栅格）
┌──────────────────────────────────────────────┐ ┌───────────────┐
│ KPI 卡片：3 列（1010px）                      │ │            [?]│
│ 结论 · 四列等分铺满 / 40px 列距 · 脚注        │ │  点阵地球 326px│
│ 地区分布 亚洲 6/8 欧洲 4/4 … +1               │ │               │
└──────────────────────────────────────────────┘ └───────────────┘
└─ 与下方第 3 张服务器卡右缘对齐 ─┘

390：KPI 卡片满宽 → 四块 KPI 堆叠 → 大洲 chips 换行 → 地球 340px 居中
\`\`\`

**English**: The probe header now shares the server-list grid
(\`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4\`). The KPI card spans
three columns at xl (two at lg/sm) and the globe takes the last column; at 1440
the card's right edge lands on the third server card's right edge (≤1px) and the
globe is **${wide?.disc?.width ?? GLOBE_1440}px** wide. The four KPI tracks split
the card's content width evenly with a 40px gutter, and the area charts stretch
with them. The globe keeps no card surface, border or fill — only the faint
3–4% primary radial glow; below \`lg\`
it drops under the card at up to 340px.

Nodes are status-coloured (green all online, yellow partially offline, red fully
offline), **4–9px in diameter** by node count with a **2px** card-coloured ring;
the land dot field uses foreground at 45% in dark mode and roughly #9aa0ad in
light, with a slightly larger dot radius. Hovering shows the country name,
total / online / offline, a coloured status line and up to three node names,
with no click. The legend is the small "?" in the globe's top-right corner, whose
tooltip lists the green / yellow / red meanings.

A "Regions" chip row now fills the card's lower blank and aggregates by
continent: at most 6 chips sorted by node count, each showing the continent name +
\`online/total\` on an 8%-opacity status background; beyond six folds into \`+N\`;
nodes without a country code fall under "Other". The chips are read-only;
hovering / focusing one reveals its country breakdown (at most 8 rows, the rest
as \`+N\`) with no drill-down.

## 读数 / Readings (1440)

| 项目 / Item | 值 / Value |
|---|---|
| 地球直径 / globe diameter | ${wide?.disc?.width ?? GLOBE_1440} × ${wide?.disc?.height ?? GLOBE_1440} px |
| 页头高度 / hero height | ${wide?.hero?.height ?? GLOBE_1440} px |
| KPI 卡片 / KPI card | ${wide?.card?.width ?? 1010} × ${wide?.card?.height ?? 326} px |
| 页头栅格 / hero grid | ${wide?.heroGrid?.gridTemplateColumns ?? "326px 326px 326px 326px"} + ${wide?.heroGrid?.columnGap ?? "16px"} |
| 第 3 张服务器卡右缘 / 3rd server-card right | ${wide?.serverCards?.[2]?.right ?? "—"} px |
| 卡片右缘 / card right | ${wide?.card?.right ?? "—"} px |
| 国家节点 / country nodes | ${wide?.globeNodes ?? NODES.length} |
| 陆地点阵 / land samples | ${wide?.landSamples ?? 0} |
| 状态计数 / status counts | ${STATUS_COUNTS.online} green / ${STATUS_COUNTS.partial} yellow / ${STATUS_COUNTS.offline} red |
| JP（4 台）/ JP (4 nodes) | ${nodeReading("JP")} |
| KR（2 台）/ KR (2 nodes) | ${nodeReading("KR")} |
| HK（1 台）/ HK (1 node) | ${nodeReading("HK")} |
| 大洲 chips / continent chips | ${wide?.chips?.length ?? 0} + ${wide?.overflowChip?.text ?? "+0"} / ${REGIONS.overflow} hidden continents |
| 图例 / legend | 右上角「?」按钮，悬停 tooltip ${report.metrics["1440/dark-hint-tooltip"]?.fontSize ?? "12px"} |
| 点阵对比度 / dot contrast | ${wide?.contrast?.dot ?? "—"}:1（旧版 / legacy ${wide?.contrast?.legacyDot ?? "—"}:1） |
| 节点对比度 / node contrast | ${Math.min(
    wide?.contrast?.online ?? 0,
    wide?.contrast?.partial ?? 0,
    wide?.contrast?.offline ?? 0,
  ).toFixed(2)}:1 起 / min |
| 横向溢出 / horizontal overflow | ${wide?.scrollWidth ?? 0} ≤ ${wide?.viewport?.width ?? 1440} |

Screenshots: 1440 / 390 × light / dark, one globe hover per status, the "?"
legend tooltip (zh + en), the continent chips row (1440 / 390, light / dark) and
its country-detail hover (1440 light / dark), the English page and the
reduced-motion still. \`report.json\` holds every assertion
and geometry / pixel reading.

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
