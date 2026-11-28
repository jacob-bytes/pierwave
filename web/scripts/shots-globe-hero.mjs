// 探针页 Hero 点阵地球的浏览器验收：截图 + 运行时断言。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-globe-hero.mjs
//
// 覆盖：1440 / 390 的亮暗两套、reduced-motion 静止版；地球直径 240 / 220、
// 右侧出血 20px、呼吸环随 reduced-motion 关闭、三条迷你趋势线仍在、
// 390 无横向溢出、无 console 错误；
// 自转（间隔 1.5s 两次画布截图像素不同）、reduced-motion 下两张完全相同、
// 主题切换触发重绘；另有采样点数量、节点数、遮罩只在 ≥lg 生效等读数。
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

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/globe-hero");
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
 * 节点分布：JP 4（含 1 离线）是节点最多的国家，reduced-motion 应该面向
 * 东经约 136.9°；US 3、DE 2、SG 2，其余各 1。共 20 台 / 12 个国家。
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
  return servers;
}

const SERVERS = buildServers();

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

async function openPage(browser, base, { width, height, theme, reducedMotion }) {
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

async function captureCard(page, name) {
  const file = `${name}.png`;
  await page.locator("[data-hero-card]").screenshot({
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
    const card = document.querySelector("[data-hero-card]");
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const canvas = document.querySelector("[data-globe-canvas]");
    const sparklines = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ];
    const rateFlow = document.querySelector('[data-slot="hero-rate-flow"]');
    const rateValue = document.querySelector('[data-slot="hero-rate-flow"] [data-kpi="rate"]');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      theme: document.documentElement.dataset.theme ?? null,
      card: rect(card),
      globe: rect(globe),
      disc: rect(disc),
      canvas: canvas
        ? { width: canvas.width, height: canvas.height }
        : null,
      globePosition: globe ? getComputedStyle(globe).position : null,
      globePointerEvents: globe ? getComputedStyle(globe).pointerEvents : null,
      globeAriaHidden: globe?.getAttribute("aria-hidden") ?? null,
      globeMode: globe?.getAttribute("data-globe-mode") ?? null,
      globeFacing: globe?.getAttribute("data-globe-facing") ?? null,
      globeNodes: globe?.getAttribute("data-globe-nodes") ?? null,
      globeSummary: globe?.getAttribute("data-globe-summary") ?? null,
      globeBreathe: globe?.getAttribute("data-globe-breathe") ?? null,
      globeBreathPeriod:
        globe?.getAttribute("data-globe-breath-period") ?? null,
      landSamples: Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      ),
      discMaskImage: canvas ? getComputedStyle(canvas).maskImage : null,
      discWebkitMaskImage: canvas
        ? getComputedStyle(canvas).webkitMaskImage
        : null,
      sparklines: sparklines.map((element) => ({
        ...rect(element),
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
      })),
      rateFlow: rect(rateFlow),
      rateValue: rect(rateValue),
    };
  });
}

function assertCommon(label, metrics) {
  check(`${label}: 三条迷你趋势线都在`, metrics.sparklines.length === 3);
  check(
    `${label}: 地球 aria-hidden + pointer-events none`,
    metrics.globeAriaHidden === "true" && metrics.globePointerEvents === "none",
    JSON.stringify({
      ariaHidden: metrics.globeAriaHidden,
      pointerEvents: metrics.globePointerEvents,
    }),
  );
  check(
    `${label}: 12 个有节点的国家 / 陆地点阵已采样`,
    metrics.globeNodes === "12" && metrics.landSamples > 2_000,
    JSON.stringify({
      nodes: metrics.globeNodes,
      samples: metrics.landSamples,
    }),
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
}

async function runViewport(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics);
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
  check(`${label}: 主题已应用`, metrics.theme === theme, metrics.theme);

  // 先截最终主题下的成品，再切主题做重绘验证，避免成品图被后面的切换污染。
  await captureCard(page, `hero-${width}-${theme}`);
  if (width < 1024) {
    await capture(page, `page-${width}-${theme}`, { fullPage: true });
  } else {
    // 1440 补一张首屏，方便看 Hero 在页面里的位置（卡片本身另有特写）。
    await capture(page, `viewport-${width}-${theme}`);
  }

  if (width >= 1024) {
    check(
      `${label}: 地球直径 240px`,
      Math.abs(metrics.disc.width - 380) <= 1 &&
        Math.abs(metrics.disc.height - 380) <= 1,
      JSON.stringify(metrics.disc),
    );
    check(
      `${label}: 卡片右侧出血 20px`,
      Math.abs(metrics.disc.right - metrics.card.right - 20) <= 1,
      JSON.stringify({
        discRight: metrics.disc.right,
        cardRight: metrics.card.right,
      }),
    );
    check(
      `${label}: 地球垂直居中`,
      Math.abs(
        (metrics.disc.top + metrics.disc.bottom) / 2 -
          (metrics.card.top + metrics.card.bottom) / 2,
      ) <= 1.5,
      JSON.stringify({ disc: metrics.disc, card: metrics.card }),
    );
    check(
      `${label}: 卡片至少 250px 高`,
      metrics.card.height >= 250,
      String(metrics.card.height),
    );
    check(
      `${label}: 地球绝对定位`,
      metrics.globePosition === "absolute",
      metrics.globePosition,
    );
    check(
      `${label}: ≥lg 使用径向遮罩`,
      typeof metrics.discMaskImage === "string" &&
        metrics.discMaskImage.includes("radial-gradient"),
      String(metrics.discMaskImage),
    );
    // 列宽封顶 200px 后「↓ 8.22 MB/s ↑ 2.43 MB/s」会自然换成两行；
    // 这里只要求它留在列内，并且不压到右侧地球。
    check(
      `${label}: 速率读数在列内换行、不压到地球`,
      metrics.rateFlow !== null &&
        metrics.rateFlow.height <= 56 &&
        metrics.rateFlow.right <= metrics.disc.left - 20,
      JSON.stringify({
        rateFlow: metrics.rateFlow,
        discLeft: metrics.disc.left,
      }),
    );
  } else {
    check(
      `${label}: 地球静态块 220px 高`,
      Math.abs(metrics.disc.height - 220) <= 1,
      String(metrics.disc.height),
    );
    check(
      `${label}: 地球在三条迷你趋势线下方`,
      metrics.globe.top >=
        Math.max(...metrics.sparklines.map((line) => line.bottom)) - 0.5,
      JSON.stringify({
        globeTop: metrics.globe.top,
        sparklineBottoms: metrics.sparklines.map((line) => line.bottom),
      }),
    );
    check(
      `${label}: <lg 没有出血 / 遮罩裁切`,
      metrics.disc.left >= metrics.card.left - 0.5 &&
        metrics.disc.right <= metrics.card.right + 0.5 &&
        (metrics.discMaskImage === "none" ||
          metrics.discMaskImage === ""),
      JSON.stringify({
        disc: metrics.disc,
        card: metrics.card,
        mask: metrics.discMaskImage,
      }),
    );
    check(
      `${label}: 迷你图保持 20px 高`,
      metrics.sparklines.every((line) => Math.abs(line.height - 20) <= 0.5),
      JSON.stringify(metrics.sparklines.map((line) => line.height)),
    );
    check(
      `${label}: 卡片高度自然增长，不压扁地球`,
      metrics.card.height > 400,
      String(metrics.card.height),
    );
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
  await page.waitForTimeout(120);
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
  assertCommon(label, metrics);
  report.metrics[`${label}-scroll`] = await page.evaluate(() => ({
    x: window.scrollX,
    y: window.scrollY,
    card: document
      .querySelector("[data-hero-card]")
      ?.getBoundingClientRect()
      .toJSON(),
    html: document.documentElement.getBoundingClientRect().toJSON(),
  }));
  check(`${label}: 地球处于静止模式`, metrics.globeMode === "static", metrics.globeMode);
  check(
    `${label}: 呼吸环随 reduced-motion 关闭`,
    metrics.globeBreathe === "off",
    String(metrics.globeBreathe),
  );
  check(
    `${label}: 面向节点最多的亚洲（JP 约东经 137°）`,
    metrics.globeFacing !== null &&
      Math.abs(Number(metrics.globeFacing) - 137) <= 1,
    String(metrics.globeFacing),
  );

  await captureCard(page, "hero-reduced-motion-1440-dark");
  await capture(page, "page-reduced-motion-1440-dark");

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
  `# Hero 点阵地球验收 / Dot-globe hero acceptance

**中文**：探针页（\`/status\`）Hero 右侧可旋转点阵地球的验收截图与读数。
包含 1440 亮暗、390 亮暗、\`prefers-reduced-motion\` 静止版，以及 1.5s
间隔的两张画布截图（自转 ≠、静止 =）。\`report.json\` 里是全部断言与几何读数。

**English**: Acceptance screenshots and measurements for the rotating dot-matrix
globe on the right side of the probe page (\`/status\`) hero. Includes 1440
light/dark, 390 light/dark, the \`prefers-reduced-motion\` static version, and two
canvas captures 1.5s apart (spinning ≠, static =). \`report.json\` holds every
assertion and geometry reading.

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
