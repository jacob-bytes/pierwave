// 探针页 Hero 的 KPI 收窄 + 迷你趋势线补线 + 地球微调的浏览器验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-hero-kpi.mjs
//
// 覆盖：
// - 1440 亮 / 暗：三列宽度 ≤240px、列距 ≥40px、整体不铺满、数值 24px、
//   标签 / 数值 / 趋势线左对齐、地球 280px + 右侧出血 34px + 呼吸环；
// - 390 亮 / 暗：三行堆叠、无横向溢出；
// - 无数据缺口：折线仍然只有 1 个 M，补线水平段落在 viewBox 基线 y=23，
//   补线首尾与数据线坐标重合（视觉上直接相接）；
// - hover 无：截图时不悬停，页面上没有 tooltip；
// - `prefers-reduced-motion`：呼吸环关闭。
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

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/hero-kpi");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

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
 * 节点分布：JP 4（含 1 离线）是节点最多的国家，呼吸环应该落在 JP；
 * US 3、DE 2、SG 2，其余各 1。共 20 台 / 12 个国家。
 */
const COUNTRY_PLAN = [
  { code: "JP", names: ["东京-01", "东京-02", "大阪-01", "名古屋-01"], offline: 1 },
  { code: "US", names: ["美西-01", "美东-01", "美中-01"], offline: 1 },
  { code: "DE", names: ["法兰克福-01", "柏林-01"], offline: 0 },
  { code: "SG", names: ["新加坡-01", "新加坡-02"], offline: 1 },
  { code: "FR", names: ["巴黎-01"], offline: 0 },
  { code: "GB", names: ["伦敦-01"], offline: 0 },
  { code: "AU", names: ["悉尼-01"], offline: 0 },
  { code: "BR", names: ["圣保罗-01"], offline: 1 },
  { code: "CA", names: ["多伦多-01"], offline: 0 },
  { code: "IN", names: ["孟买-01"], offline: 0 },
  { code: "ZA", names: ["开普敦-01"], offline: 0 },
  { code: "HK", names: ["香港-01"], offline: 0 },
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
        buckets_7d: Array.from({ length: 7 }, () => ({
          day: "2026-11-22",
          online_ratio: 0.99,
          samples: 1440,
        })),
        group_name: plan.code === "JP" ? "日本" : plan.code === "US" ? "北美" : "其它",
        billing_hidden: true,
      });
    });
  }
  return servers;
}

const SERVERS = buildServers();

/**
 * 刻意留出可见缺口：
 * - 延迟在第 5 / 6 个桶（index 4、5）没有采样；
 * - 下行速率在第 8 / 9 个桶（index 7、8）没有采样。
 * 上行速率保持完整，用来验证「一条线有缺口、另一条没有」也能正常渲染。
 */
const SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
  rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
    index === 7 || index === 8
      ? null
      : 10_800_000 + Math.sin(index) * 900_000,
  ),
  rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
    3_100_000 + Math.cos(index) * 280_000,
  ),
  latency_ms: Array.from({ length: 12 }, (_, index) =>
    index === 4 || index === 5
      ? null
      : Math.round(42 + Math.sin(index / 2) * 6),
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
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-hero-kpi-"));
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
  { width, height, theme, reducedMotion = "no-preference", deviceScaleFactor = 1 },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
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
    { theme, locale: "zh-CN" },
  );
  await page.route("**/api/v1/**", handleApi);
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
  await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
    timeout: 30_000,
  });
  await page.waitForFunction(
    () => {
      const canvas = document.querySelector("[data-globe-canvas]");
      const sparklines = document.querySelectorAll(
        '[data-slot="hero-sparkline"]',
      );
      const nodes = document.querySelector("[data-node-globe]");
      return (
        canvas instanceof HTMLCanvasElement &&
        canvas.width > 100 &&
        sparklines.length === 3 &&
        nodes?.getAttribute("data-globe-nodes") === "12"
      );
    },
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  // 鼠标停在左上角：截图里不出现 hover / tooltip。
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
  return { page, context, consoleErrors };
}

async function captureCard(page, name) {
  const file = `${name}.png`;
  await page.locator("[data-hero-card]").screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
  return file;
}

async function capturePage(page, name, options = {}) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureLocator(locator, name, options = {}) {
  const file = `${name}.png`;
  await locator.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

function rect(element) {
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
}

function parsePath(d) {
  if (typeof d !== "string") return { mCount: 0, points: [] };
  return {
    mCount: (d.match(/M/g) ?? []).length,
    points: [...d.matchAll(/([ML])([\d.-]+) ([\d.-]+)/g)].map((match) => ({
      command: match[1],
      x: Number(match[2]),
      y: Number(match[3]),
    })),
  };
}

function hasBaselineRun(points, baseline) {
  return points.some(
    (point, index) =>
      index > 0 &&
      point.y === baseline &&
      points[index - 1].y === baseline &&
      point.x > points[index - 1].x,
  );
}

function samePoint(a, b) {
  return Math.abs(a.x - b.x) < 0.02 && Math.abs(a.y - b.y) < 0.02;
}

/**
 * 最小 PNG 解码（只支持 8-bit RGB / RGBA，Playwright 截图就是这两种）。
 *
 * 用 `zlib.inflateSync` 解 IDAT、再按 PNG 规范做 5 种行过滤。只为了在 Node
 * 里读回卡片截图、扫描地球区域的横线，不引入图像依赖。
 */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("not a PNG");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels || bitDepth !== 8) {
    throw new Error(`unsupported PNG (type ${colorType}, depth ${bitDepth})`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const row = raw.subarray(cursor, cursor + stride);
    cursor += stride;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const previous =
      y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? out[x - channels] : 0;
      const up = previous ? previous[x] : 0;
      const upLeft = previous && x >= channels ? previous[x - channels] : 0;
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[x] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function pixelAt(png, x, y) {
  const index = (y * png.width + x) * png.channels;
  return [
    png.pixels[index],
    png.pixels[index + 1],
    png.pixels[index + 2],
  ];
}

/**
 * 在地球区域逐行找「与卡片背景明显不同的最长连续横线」。
 *
 * 点阵 / 节点是稀疏的，单行最多连 1–2 像素；一条分隔线会连续几十上百像素。
 * 背景色取该区域出现次数最多的颜色，避免受主题影响。
 */
function longestHorizontalRun(png, { x0, x1, y0, y1 }, threshold = 10) {
  const counts = new Map();
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const [r, g, b] = pixelAt(png, x, y);
      const key = `${r},${g},${b}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let background = null;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      background = key.split(",").map(Number);
    }
  }

  let longest = { length: 0, row: null, start: null };
  let run = 0;
  let start = 0;
  for (let y = y0; y <= y1; y += 1) {
    run = 0;
    for (let x = x0; x <= x1; x += 1) {
      const [r, g, b] = pixelAt(png, x, y);
      const distance = Math.hypot(
        r - background[0],
        g - background[1],
        b - background[2],
      );
      if (distance > threshold) {
        run += 1;
        if (run === 1) start = x;
        if (run > longest.length) {
          longest = { length: run, row: y, start };
        }
      } else {
        run = 0;
      }
    }
  }
  return { background, ...longest };
}

async function measure(page) {
  return page.evaluate(() => {
    const card = document.querySelector("[data-hero-card]");
    const grid = document.querySelector('[data-slot="hero-kpi-grid"]');
    const kpiSection = document.querySelector(
      '[data-slot="hero-kpi-section"]',
    );
    const footerLine = document.querySelector('[data-slot="hero-footer-line"]');
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const canvas = document.querySelector("[data-globe-canvas]");
    const cardStyle = card ? getComputedStyle(card) : null;
    const paddingX = cardStyle
      ? parseFloat(cardStyle.paddingLeft) + parseFloat(cardStyle.paddingRight)
      : 0;
    const cardBox = card?.getBoundingClientRect();
    const contentWidth = cardBox ? cardBox.width - paddingX : null;

    const toRect = (element) => {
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

    const columns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ].map((column) => {
      const label = column.querySelector('[data-slot="hero-kpi-label"]');
      const value = column.querySelector('[data-slot="hero-kpi-value"]');
      const rateFlow = column.querySelector('[data-slot="hero-rate-flow"]');
      const chart = column.querySelector('[data-slot="hero-sparkline"]');
      return {
        kpi: column.getAttribute("data-kpi"),
        ...toRect(column),
        labelLeft: label ? Number(label.getBoundingClientRect().left.toFixed(2)) : null,
        valueLeft: value
          ? Number(value.getBoundingClientRect().left.toFixed(2))
          : null,
        rateFlowLeft: rateFlow
          ? Number(rateFlow.getBoundingClientRect().left.toFixed(2))
          : null,
        valueFontSize: value
          ? parseFloat(getComputedStyle(value).fontSize)
          : null,
        chart: toRect(chart),
      };
    });

    const charts = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ].map((element) => {
      const linePaths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ].map((path) => path.getAttribute("d") ?? "");
      const gapPaths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-gap"]'),
      ].map((path) => path.getAttribute("d") ?? "");
      const parse = (d) => ({
        mCount: (d.match(/M/g) ?? []).length,
        points: [...d.matchAll(/([ML])([\d.-]+) ([\d.-]+)/g)].map((match) => ({
          command: match[1],
          x: Number(match[2]),
          y: Number(match[3]),
        })),
      });
      return {
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        aria: element.getAttribute("aria-label"),
        ...toRect(element),
        linePaths: linePaths.map(parse),
        gapPaths: gapPaths.map(parse),
        tooltipCount: element.querySelectorAll(
          '[data-slot="hero-sparkline-tooltip"]',
        ).length,
      };
    });

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      theme: document.documentElement.dataset.theme ?? null,
      card: toRect(card),
      contentWidth,
      grid: toRect(grid),
      kpiSection: toRect(kpiSection),
      footerLine: toRect(footerLine),
      columns,
      charts,
      tooltipCount: document.querySelectorAll(
        '[data-slot="hero-sparkline-tooltip"]',
      ).length,
      globe: toRect(globe),
      disc: toRect(disc),
      canvas: canvas ? { width: canvas.width, height: canvas.height } : null,
      globePosition: globe ? getComputedStyle(globe).position : null,
      globeSummary: globe?.getAttribute("data-globe-summary") ?? null,
      globeBreathe: globe?.getAttribute("data-globe-breathe") ?? null,
      globeBreathPeriod:
        globe?.getAttribute("data-globe-breath-period") ?? null,
      globeNodes: globe?.getAttribute("data-globe-nodes") ?? null,
      landSamples: Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      ),
    };
  });
}

const BASELINE_Y = 23;
const VALUE_FONT_1440 = 24;

function assertChartContinuity(label, metrics) {
  for (const chart of metrics.charts) {
    assert.ok(chart.linePaths.length >= 1, `${label}: ${chart.kind} 没有折线`);
    for (const line of chart.linePaths) {
      assert.equal(
        line.mCount,
        1,
        `${label}: ${chart.kind} 的折线必须只有 1 个 M（无断点），实测 ${line.mCount}`,
      );
    }
  }

  const latency = metrics.charts.find((chart) => chart.kind === "latency");
  const rate = metrics.charts.find((chart) => chart.kind === "rate");
  assert.ok(latency, `${label}: 缺少延迟图`);
  assert.ok(rate, `${label}: 缺少速率图`);

  // 延迟：一个内部缺口 → 一条补线；水平段在基线 y=23。
  assert.equal(
    latency.gapPaths.length,
    1,
    `${label}: 延迟图应有 1 段贴底补线`,
  );
  assert.ok(
    hasBaselineRun(latency.gapPaths[0].points, BASELINE_Y),
    `${label}: 延迟补线没有落在基线 y=${BASELINE_Y}：${JSON.stringify(latency.gapPaths[0].points)}`,
  );
  const latencyLine = latency.linePaths[0].points;
  const latencyGap = latency.gapPaths[0].points;
  assert.ok(
    samePoint(latencyGap[0], latencyLine.find((point) => samePoint(point, latencyGap[0])) ?? { x: NaN, y: NaN }),
    `${label}: 延迟补线起点没有接上数据线`,
  );
  assert.ok(
    samePoint(
      latencyGap[latencyGap.length - 1],
      latencyLine.find((point) =>
        samePoint(point, latencyGap[latencyGap.length - 1]),
      ) ?? { x: NaN, y: NaN },
    ),
    `${label}: 延迟补线终点没有接上数据线`,
  );

  // 速率：下行有缺口 → 补线；上行完整 → 不应有补线。
  const rateLines = rate.linePaths;
  assert.equal(rateLines.length, 2, `${label}: 速率图应有上下行两条线`);
  assert.equal(rate.gapPaths.length, 1, `${label}: 速率图应只有下行一条补线`);
  assert.ok(
    hasBaselineRun(rate.gapPaths[0].points, BASELINE_Y),
    `${label}: 速率补线没有落在基线`,
  );
}

async function runViewport(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  check(`${label}: 主题已应用`, metrics.theme === theme, metrics.theme);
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
    `${label}: 三张迷你图都在`,
    metrics.charts.length === 3 &&
      metrics.charts.every((chart) => chart.state === "ready"),
    JSON.stringify(metrics.charts.map((chart) => [chart.kind, chart.state])),
  );
  check(
    `${label}: 截图时没有 hover / tooltip`,
    metrics.tooltipCount === 0,
    String(metrics.tooltipCount),
  );

  // 无论断点，折线都不能断；补线水平段必须落在基线。
  assertChartContinuity(label, metrics);

  check(
    `${label}: 12 个有节点的国家 / 陆地点阵已采样`,
    metrics.globeNodes === "12" && metrics.landSamples > 2_000,
    JSON.stringify({
      nodes: metrics.globeNodes,
      samples: metrics.landSamples,
    }),
  );
  check(
    `${label}: 汇总节点（JP）与 2.4s 呼吸环`,
    metrics.globeSummary === "JP" &&
      metrics.globeBreathe === "on" &&
      metrics.globeBreathPeriod === "2400",
    JSON.stringify({
      summary: metrics.globeSummary,
      breathe: metrics.globeBreathe,
      period: metrics.globeBreathPeriod,
    }),
  );

  if (width >= 1024) {
    const widths = metrics.columns.map((column) => column.width);
    check(
      `${label}: 三列宽度 220–240px`,
      widths.length === 3 &&
        widths.every((value) => value >= 220 && value <= 240.5),
      JSON.stringify(widths),
    );
    const gaps = metrics.columns
      .slice(1)
      .map((column, index) =>
        Number((column.left - metrics.columns[index].right).toFixed(2)),
      );
    check(
      `${label}: 列间距 40–56px`,
      gaps.length === 2 && gaps.every((gap) => gap >= 40 && gap <= 56),
      JSON.stringify(gaps),
    );
    const gridWidth =
      metrics.columns[2].right - metrics.columns[0].left;
    check(
      `${label}: 统计区不铺满内容宽度`,
      gridWidth < metrics.contentWidth * 0.75 &&
        gridWidth <= 3 * 240 + 2 * 56,
      JSON.stringify({ gridWidth, contentWidth: metrics.contentWidth }),
    );
    check(
      `${label}: 统计区右侧留出地球空间`,
      metrics.columns[2].right <= metrics.disc.left - 20,
      JSON.stringify({
        lastColumnRight: metrics.columns[2].right,
        discLeft: metrics.disc.left,
      }),
    );
    check(
      `${label}: 数值字号 24px`,
      metrics.columns.every(
        (column) => column.valueFontSize === VALUE_FONT_1440,
      ),
      JSON.stringify(
        metrics.columns.map((column) => [
          column.kpi,
          column.valueFontSize,
        ]),
      ),
    );
    check(
      `${label}: 标签 / 数值 / 趋势线左对齐`,
      metrics.columns.every((column) => {
        const anchor =
          column.kpi === "rate" ? column.rateFlowLeft : column.valueLeft;
        return (
          Math.abs(column.labelLeft - column.left) <= 0.5 &&
          Math.abs(anchor - column.left) <= 0.5 &&
          Math.abs(column.chart.left - column.left) <= 0.5
        );
      }),
      JSON.stringify(
        metrics.columns.map((column) => ({
          kpi: column.kpi,
          columnLeft: column.left,
          labelLeft: column.labelLeft,
          valueLeft: column.valueLeft,
          rateFlowLeft: column.rateFlowLeft,
          chartLeft: column.chart?.left,
        })),
      ),
    );
    check(
      `${label}: 趋势线宽度跟随列宽`,
      metrics.columns.every(
        (column) =>
          column.chart !== null &&
          Math.abs(column.chart.width - column.width) <= 0.5,
      ),
      JSON.stringify(
        metrics.columns.map((column) => [column.kpi, column.chart?.width, column.width]),
      ),
    );
    check(
      `${label}: 地球直径 280px`,
      Math.abs(metrics.disc.width - 280) <= 1 &&
        Math.abs(metrics.disc.height - 280) <= 1,
      JSON.stringify(metrics.disc),
    );
    check(
      `${label}: 卡片右侧出血 34px`,
      Math.abs(metrics.disc.right - metrics.card.right - 34) <= 1,
      JSON.stringify({
        discRight: metrics.disc.right,
        cardRight: metrics.card.right,
      }),
    );
    check(
      `${label}: 地球绝对定位`,
      metrics.globePosition === "absolute",
      metrics.globePosition,
    );
    // 统计区上边线与脚注上边线都必须止于地球左缘之前；footer 的 border
    // 如果挂在带 lg:pr 的外层，会横穿地球。
    const lineRight = Math.max(
      metrics.kpiSection?.right ?? 0,
      metrics.footerLine?.right ?? 0,
    );
    check(
      `${label}: 分隔线止于地球左缘之前`,
      metrics.kpiSection !== null &&
        metrics.footerLine !== null &&
        lineRight <= metrics.disc.left - 4,
      JSON.stringify({
        kpiSectionRight: metrics.kpiSection?.right,
        footerLineRight: metrics.footerLine?.right,
        discLeft: metrics.disc.left,
        gap: Number((metrics.disc.left - lineRight).toFixed(2)),
      }),
    );

    const cardFile = await captureCard(page, `hero-${width}-${theme}`);
    // 像素级兜底：地球区域逐行扫描，最长连续非背景横线必须很短。
    const png = decodePng(readFileSync(resolve(OUT, cardFile)));
    // 只扫球体内部 80%：圆形轮廓在顶部/底部有一段近似水平的切线，
    // 那是有意画的边，不是穿过球的分隔线。
    const insetX = Math.round(metrics.disc.width * 0.1);
    const insetY = Math.round(metrics.disc.height * 0.1);
    const region = {
      x0: Math.max(4, Math.round(metrics.disc.left - metrics.card.left) + insetX),
      x1: Math.min(png.width - 8, Math.round(metrics.disc.right - metrics.card.left) - insetX),
      y0: Math.round(metrics.disc.top - metrics.card.top) + insetY,
      y1: Math.round(metrics.disc.bottom - metrics.card.top) - insetY,
    };
    const scan = longestHorizontalRun(png, region);
    report.metrics[`${label}-globe-scan`] = { region, ...scan };
    check(
      `${label}: 地球区域没有被横线穿过`,
      scan.length < 24,
      JSON.stringify({ region, ...scan }),
    );

    await capturePage(page, `viewport-${width}-${theme}`);
  } else {
    const ys = metrics.columns.map((column) => column.top);
    check(
      `${label}: 390 三列堆叠`,
      ys.length === 3 && ys[0] < ys[1] && ys[1] < ys[2],
      JSON.stringify(ys),
    );
    check(
      `${label}: 390 三行同宽同左边缘`,
      metrics.columns.every(
        (column) =>
          Math.abs(column.left - metrics.columns[0].left) <= 1 &&
          Math.abs(column.width - metrics.columns[0].width) <= 1,
      ),
      JSON.stringify(metrics.columns.map((column) => [column.left, column.width])),
    );
    check(
      `${label}: 390 地球静态块 220px`,
      Math.abs(metrics.disc.height - 220) <= 1,
      String(metrics.disc.height),
    );
    await captureCard(page, `hero-${width}-${theme}`);
    await capturePage(page, `page-${width}-${theme}`, { fullPage: true });
  }

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

async function runGapCloseup(browser, base) {
  const label = "1440/dark-closeup";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertChartContinuity(label, metrics);

  const column = page.locator(
    '[data-slot="hero-kpi-column"][data-kpi="latency"]',
  );
  await captureLocator(column, "no-data-gap-closeup-1440-dark");
  const sparkline = column.locator('[data-slot="hero-sparkline"]');
  await captureLocator(sparkline, "no-data-gap-sparkline-1440-dark");
  check(
    `${label}: 特写里没有 hover`,
    metrics.tooltipCount === 0,
    String(metrics.tooltipCount),
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 呼吸环证据：等 12s（5 个 2.4s 周期）让节点最多的 JP 转到正面，
 * 截一张含环的卡片。其余截图都在页面刚打开时拍，环可能在背面。
 */
async function runRingEvidence(browser, base) {
  const label = "1440/ring";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
  });
  await page.waitForTimeout(12_000);
  // 呼吸环在 pulse≈1 时半径为最大、透明度为 0；等相位回到 0（环最清楚）
  // 再截图，否则可能刚好拍到「已淡出」的一帧。
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const tick = () => {
          if (performance.now() % 2400 < 40) resolve();
          else requestAnimationFrame(tick);
        };
        tick();
      }),
  );
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  check(
    `${label}: 汇总节点 JP 仍在呼吸`,
    metrics.globeSummary === "JP" && metrics.globeBreathe === "on",
    JSON.stringify({
      summary: metrics.globeSummary,
      breathe: metrics.globeBreathe,
    }),
  );
  await captureCard(page, "hero-breathing-ring-1440-dark");
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 分隔线 / 地球左缘的 3x 特写：证明统计区上边线与脚注上边线都止于
 * 地球之前，而不是从点阵中间穿过去。亮暗各一张。
 */
async function runSeparatorCloseup(browser, base, theme) {
  const label = `1440/${theme}-separator`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  const lineRight = Math.max(
    metrics.kpiSection?.right ?? 0,
    metrics.footerLine?.right ?? 0,
  );
  check(
    `${label}: 分隔线止于地球左缘之前`,
    metrics.kpiSection !== null &&
      metrics.footerLine !== null &&
      lineRight <= metrics.disc.left - 4,
    JSON.stringify({
      kpiSectionRight: metrics.kpiSection?.right,
      footerLineRight: metrics.footerLine?.right,
      discLeft: metrics.disc.left,
      gap: Number((metrics.disc.left - lineRight).toFixed(2)),
    }),
  );

  const x = Math.max(0, metrics.disc.left - 150);
  const y = Math.max(0, metrics.card.top + 24);
  const right = Math.min(metrics.viewport.width, metrics.disc.left + 110);
  const bottom = metrics.card.bottom - 24;
  await capturePage(page, `separator-closeup-1440-${theme}`, {
    clip: {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    },
  });
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

async function runReducedMotion(browser, base) {
  const label = "1440/reduced-motion";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertChartContinuity(label, metrics);
  check(
    `${label}: 呼吸环随 reduced-motion 关闭`,
    metrics.globeBreathe === "off" && metrics.globeSummary === "JP",
    JSON.stringify({
      breathe: metrics.globeBreathe,
      summary: metrics.globeSummary,
    }),
  );
  await captureCard(page, "hero-reduced-motion-1440-dark");
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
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
  await runGapCloseup(browser, BASE);
  await runSeparatorCloseup(browser, BASE, "dark");
  await runSeparatorCloseup(browser, BASE, "light");
  await runRingEvidence(browser, BASE);
  await runReducedMotion(browser, BASE);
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

writeFileSync(
  resolve(OUT, "README.md"),
  `# Hero KPI 收窄 / 补线 / 地球微调验收

**中文**：探针页（\`/status\`）Hero 的验收截图与读数。

- \`hero-1440-dark.png\` / \`hero-1440-light.png\`：1x 卡片整体；
- \`viewport-1440-dark.png\` / \`viewport-1440-light.png\`：1440 首屏；
- \`hero-390-dark.png\` / \`hero-390-light.png\`：390 卡片；
- \`page-390-dark.png\` / \`page-390-light.png\`：390 整页；
- \`no-data-gap-closeup-1440-dark.png\`：延迟列（含无数据缺口）3x 特写；
- \`no-data-gap-sparkline-1440-dark.png\`：迷你图 3x 特写；
- \`separator-closeup-1440-dark.png\` / \`separator-closeup-1440-light.png\`：
  分隔线收口与地球左缘的 3x 特写（不应有线穿过球体）；
- \`hero-breathing-ring-1440-dark.png\`：等 12s 让 JP 转到正面后的呼吸环；
- \`hero-reduced-motion-1440-dark.png\`：减动效下呼吸环关闭。

断言（\`report.json\`）：三列宽度 ≤240px、列间距 40–56px、统计区不铺满、
数值 24px、标签 / 数值 / 趋势线左对齐、趋势线宽度跟随列宽、折线只有 1 个 M、
补线水平段落在 y=23 基线、390 无横向溢出、地球 280px + 右侧出血 34px、
统计区 / 脚注分隔线止于地球左缘之前（8px 空隙）、地球区域逐行像素扫描
没有连续横线、呼吸环 2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- \`hero-1440-{dark,light}.png\`: the card at 1440;
- \`viewport-1440-{dark,light}.png\`: first viewport at 1440;
- \`hero-390-{dark,light}.png\` / \`page-390-{dark,light}.png\`: card and full page at 390;
- \`no-data-gap-closeup-1440-dark.png\`: 3x close-up of the latency column with a no-data gap;
- \`no-data-gap-sparkline-1440-dark.png\`: 3x sparkline close-up;
- \`separator-closeup-1440-{dark,light}.png\`: 3x close-up of the separator ends
  and the globe limb (no line may cross the sphere);
- \`hero-breathing-ring-1440-dark.png\`: the breathing ring once JP rotates to the front (12s wait);
- \`hero-reduced-motion-1440-dark.png\`: reduced motion, breathing ring off.

Checks in \`report.json\`: columns ≤240px, 40–56px gaps, stats do not fill the
content width, 24px values, label/value/chart left-aligned, chart width follows
the column, exactly one \`M\` per line, the bridge's flat segment sits on the
y=23 baseline, no horizontal overflow at 390, a 240px globe bleeding 34px past
the card, separator lines that stop 8px before the globe limb, a pixel scan of
the globe area with no continuous horizontal line, a 2.4s breathing ring that
turns off under reduced motion, and no hover tooltip in any screenshot.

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
