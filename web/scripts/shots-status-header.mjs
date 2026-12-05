// 公开探针页 sticky 页头的不透明背景 + 滚动落影 + 锚点补偿验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-status-header.mjs
//
// 覆盖（亮 / 暗 × 1440 / 390）：
// - 页头背景是不透明 `--card` 实色（canvas 合成 alpha = 255、RGB 与 `--card` 一致），
//   不再是 card/background 的 80% 混色；
// - 页头在顶部时 `data-scrolled="false"`、`box-shadow: none`；滚动后出现一条
//   极淡落影（不是常驻阴影），滚回顶部立即撤掉；
// - 滚到 hero 中部（KPI 数值行压在页头下面）时，对页头底部 8px 条带做逐像素
//   取样：整条（除底部 1px 分隔线外）都是 `--card` 实色，不能有任何 hero
//   文字 / 卡片的颜色混入；
// - `html { scroll-padding-top }` 等于页头实测高度；`scrollIntoView({block:"start"})`
//   跳转到节点网格时，目标顶端停在页头下沿（≥ 页头高度），不被 sticky 页头盖住；
// - 滚动 / 跳转前后页头高度、文档 scrollHeight / scrollWidth 不变（无布局跳动）；
// - `?` 提示 tooltip（地球右下角图例）、地球拖拽、筛选栏交互仍正常。
//
// 截图落在 `web/screenshots/status-header/`，断言报告在 `report.json`。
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
import zh from "../src/i18n/zh-CN.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/status-header");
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
  const npxRoot = resolve(WEB, "..", ".npm-cache", "_npx");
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

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

const SERVER_PLAN = [
  { code: "JP", name: "东京-01", online: true },
  { code: "JP", name: "大阪-01", online: false },
  { code: "SG", name: "新加坡-01", online: true },
  { code: "SG", name: "新加坡-02", online: true },
  { code: "DE", name: "法兰克福-01", online: true },
  { code: "US", name: "美西-01", online: false },
  // 多给几台，让页面高度足够把节点网格 scrollIntoView 到页头下沿；
  // 否则文档太短、滚动到最大值也只是恰好露出来，测不出锚点补偿。
  { code: "FR", name: "巴黎-01", online: true },
  { code: "GB", name: "伦敦-01", online: true },
  { code: "CA", name: "多伦多-01", online: true },
  { code: "AU", name: "悉尼-01", online: true },
  { code: "IN", name: "孟买-01", online: true },
  { code: "BR", name: "圣保罗-01", online: true },
  { code: "ZA", name: "开普敦-01", online: true },
  { code: "HK", name: "香港-01", online: true },
];

const OFFLINE_COUNT = SERVER_PLAN.filter((plan) => !plan.online).length;

function buildServers() {
  return SERVER_PLAN.map((plan, index) => {
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      ts: END - (23 - hour) * HOUR,
      online_ratio: plan.online ? 0.99 : 0.6,
    }));
    return {
      id: `srv-${String(index + 1).padStart(2, "0")}`,
      name: plan.name,
      online: plan.online,
      xray_running: plan.online,
      load1: Number((0.4 + index * 0.12).toFixed(2)),
      mem_used: 2_400_000_000 + index * 40_000_000,
      mem_total: 8_000_000_000,
      disk_used: 41_000_000_000 + index * 90_000_000,
      disk_total: 120_000_000_000,
      uptime_secs: 864_000 + index * 3_600,
      last_seen: NOW - (plan.online ? 12 : 620),
      net_rx_bps: plan.online ? 320_000 + index * 24_000 : null,
      net_tx_bps: plan.online ? 96_000 + index * 7_000 : null,
      net_rx_bytes: 8_400_000_000 + index * 90_000_000,
      net_tx_bytes: 2_100_000_000 + index * 22_000_000,
      latency_ms: plan.online ? 34 + index : null,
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
    };
  });
}

const SERVERS = buildServers();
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
    traffic_today: 154 * 1024 ** 3,
    traffic_month: 714 * 1024 ** 3,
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
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-status-header-"));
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

function closeEnough(a, b, tolerance = 1) {
  return a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
}

/* ------------------------------------------------------------------ *
 * 最小 PNG 解码器：Playwright 截图是 8-bit RGB / RGBA、非隔行。
 * ------------------------------------------------------------------ */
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

/* ------------------------------------------------------------------ */

async function openPage(browser, base, { width, height, theme }) {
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
  await page.route("**/api/v1/**", (route) => handleApi(route));
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
  await page.waitForSelector("[data-status-header]", { timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const header = document.querySelector("[data-status-header]");
      const canvas = document.querySelector("[data-globe-canvas]");
      return (
        header instanceof HTMLElement &&
        header.getBoundingClientRect().height > 0 &&
        document.documentElement.style.getPropertyValue(
          "--status-header-height",
        ) !== "" &&
        canvas instanceof HTMLCanvasElement &&
        canvas.width > 100
      );
    },
    null,
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
  return { page, context, consoleErrors };
}

/**
 * 页头 / 页面几何与颜色取样。`--card` 与页头背景都先画到 1×1 canvas 上再读
 * sRGB：canvas 的 alpha 就是颜色自身的 alpha，能区分「实色」和「半透明」；
 * 同时把 oklch() 归一成和截图同口径的 8-bit RGB。
 */
async function measure(page) {
  return page.evaluate(() => {
    const header = document.querySelector("[data-status-header]");
    const hero = document.querySelector("[data-hero]");
    const heroCard = document.querySelector("[data-hero-card]");
    const target = document.querySelector('[data-slot="hero-kpi-value"]');
    const grid = document.querySelector('[data-slot="status-server-grid"]');
    const root = document.documentElement;
    const headerBox = header.getBoundingClientRect();
    const headerStyle = getComputedStyle(header);
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const colorToRgba = (color) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const cardToken = getComputedStyle(root).getPropertyValue("--card").trim();
    const cardRgba = colorToRgba(cardToken);
    const bgRgba = colorToRgba(headerStyle.backgroundColor);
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
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollY: Number(window.scrollY.toFixed(2)),
      scrollHeight: root.scrollHeight,
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      innerWidth: window.innerWidth,
      headerRect: toRect(header),
      headerHeight: Number(headerBox.height.toFixed(2)),
      headerPosition: headerStyle.position,
      headerBorderBottom: headerStyle.borderBottomWidth,
      headerShadow: headerStyle.boxShadow,
      headerBg: headerStyle.backgroundColor,
      headerBgRgba: bgRgba,
      cardRgba,
      scrolled: header.getAttribute("data-scrolled"),
      scrollPaddingTop: getComputedStyle(root).scrollPaddingTop,
      headerHeightVar: root.style.getPropertyValue("--status-header-height"),
      hero: toRect(hero),
      heroCard: toRect(heroCard),
      kpiValue: toRect(target),
      grid: toRect(grid),
      filterButton: toRect(
        document.querySelector('[data-slot="hero-region-hint"]'),
      ),
    };
  });
}

async function capturePage(page, name) {
  const file = `${name}.png`;
  await page.screenshot({ path: resolve(OUT, file), animations: "disabled" });
  report.shots.push({ name, file });
  return file;
}

async function captureClip(page, name, clip) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    clip,
  });
  report.shots.push({ name, file });
  return file;
}

const RUNS = [
  { width: 1440, height: 900, theme: "light", label: "1440-light", smoke: true },
  { width: 1440, height: 900, theme: "dark", label: "1440-dark", smoke: true },
  { width: 390, height: 844, theme: "light", label: "390-light", smoke: true },
  { width: 390, height: 844, theme: "dark", label: "390-dark", smoke: true },
];

let instance;
try {
  instance = await snapshotDist();
  DIST = instance;
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const { server, port } = await startStaticServer();
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--hide-scrollbars"],
});

for (const run of RUNS) {
  const { page, context, consoleErrors } = await openPage(browser, base, run);
  try {
    // --- 1. 顶部静止态 -------------------------------------------------
    const top = await measure(page);
    const headerHeight = top.headerHeight;
    const headerWidth = top.headerRect?.width ?? 0;
    check(
      `${run.label}: 页头背景 alpha = 1（不透明）`,
      top.headerBgRgba[3] === 255,
      `computed=${top.headerBg} rgba=${top.headerBgRgba.join(",")}`,
    );
    check(
      `${run.label}: 页头背景 RGB = --card 实色`,
      closeEnough(top.headerBgRgba.slice(0, 3), top.cardRgba.slice(0, 3), 1),
      `header=${top.headerBgRgba.join(",")} card=${top.cardRgba.join(",")}`,
    );
    check(
      `${run.label}: 顶部无落影`,
      top.scrolled === "false" && top.headerShadow === "none",
      `scrolled=${top.scrolled} shadow=${top.headerShadow}`,
    );
    check(
      `${run.label}: scroll-padding-top = 页头高度`,
      Math.abs(parseFloat(top.scrollPaddingTop) - headerHeight) <= 0.5,
      `scroll-padding-top=${top.scrollPaddingTop} header=${headerHeight}`,
    );
    check(
      `${run.label}: --status-header-height = 页头高度`,
      Math.abs(parseFloat(top.headerHeightVar) - headerHeight) <= 0.5,
      `var=${top.headerHeightVar} header=${headerHeight}`,
    );
    check(
      `${run.label}: sticky 定位与 1px 分隔线保留`,
      top.headerPosition === "sticky" &&
        Math.abs(parseFloat(top.headerBorderBottom) - 1) <= 0.01,
      `position=${top.headerPosition} border=${top.headerBorderBottom}`,
    );

    // --- 2. 既有交互回归（tooltip / 地球拖拽 / 筛选） -----------------
    if (run.smoke) {
      // 「地区分布」行末的 `?` 图例 tooltip。
      await page.locator('[data-slot="hero-region-hint"]').hover();
      let tooltipVisible = true;
      try {
        await page
          .locator('[data-slot="tooltip-content"]')
          .first()
          .waitFor({ state: "visible", timeout: 3000 });
      } catch {
        tooltipVisible = false;
      }
      check(`${run.label}: 地球图例 tooltip（?）仍可展开`, tooltipVisible);
      // 与现有截图脚本一致：Esc 关闭（tooltip 内容会盖住地球中心，不关掉
      // 后面的拖拽测试会命中 tooltip 而不是球面）。
      await page.keyboard.press("Escape");
      await page
        .locator('[data-slot="tooltip-content"]')
        .first()
        .waitFor({ state: "detached", timeout: 3000 });
      await page.mouse.move(0, 0);
      await page.waitForTimeout(150);

      // 地球拖拽：按下后进入 dragging，松开后退出。390 下地球在首屏外，
      // 先滚到可见再拖，避免鼠标坐标落在视口外。
      const globeCanvas = page.locator("[data-globe-disc]");
      await globeCanvas.scrollIntoViewIfNeeded();
      const globe = await globeCanvas.boundingBox();
      let draggingDuring = false;
      let autoDuring = null;
      let draggingAfter = null;
      let globeBox = null;
      let hit = null;
      if (globe) {
        const cx = globe.x + globe.width / 2;
        const cy = globe.y + globe.height / 2;
        globeBox = {
          x: Number(globe.x.toFixed(1)),
          y: Number(globe.y.toFixed(1)),
          width: Number(globe.width.toFixed(1)),
          height: Number(globe.height.toFixed(1)),
        };
        hit = await page.evaluate(
          ({ x, y }) => {
            const element = document.elementFromPoint(x, y);
            const tip = document.querySelector('[data-slot="tooltip-content"]');
            const tipBox = tip?.getBoundingClientRect();
            const chain = [];
            let node = element;
            for (let depth = 0; node && depth < 5; depth += 1) {
              chain.push({
                tag: node.tagName,
                slot: node.getAttribute?.("data-slot") ?? null,
                cls:
                  typeof node.className === "string"
                    ? node.className.slice(0, 80)
                    : null,
              });
              node = node.parentElement;
            }
            const style = element ? getComputedStyle(element) : null;
            return {
              tag: element?.tagName ?? null,
              slot: element?.getAttribute("data-slot") ?? null,
              inGlobe: element?.closest("[data-node-globe]") !== null,
              disc: element?.closest("[data-globe-disc]") !== null,
              pointerEvents: style?.pointerEvents ?? null,
              zIndex: style?.zIndex ?? null,
              html: element?.outerHTML.slice(0, 160) ?? null,
              chain,
              tooltip: tip
                ? {
                    state: tip.getAttribute("data-state"),
                    x: Number(tipBox.x.toFixed(1)),
                    y: Number(tipBox.y.toFixed(1)),
                    w: Number(tipBox.width.toFixed(1)),
                    h: Number(tipBox.height.toFixed(1)),
                  }
                : null,
            };
          },
          { x: cx, y: cy },
        );
        report.metrics[`globe-hit-${run.label}`] = hit;
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 36, cy + 10, { steps: 6 });
        // React 状态在事件结束后提交，读到属性前先等它落盘。
        try {
          await page.waitForFunction(
            () =>
              document
                .querySelector("[data-node-globe]")
                ?.getAttribute("data-globe-dragging") === "true",
            null,
            { timeout: 2000 },
          );
          draggingDuring = true;
        } catch {
          draggingDuring = false;
        }
        autoDuring = await page
          .locator("[data-node-globe]")
          .getAttribute("data-globe-auto");
        await page.mouse.up();
        try {
          await page.waitForFunction(
            () =>
              document
                .querySelector("[data-node-globe]")
                ?.getAttribute("data-globe-dragging") === "false",
            null,
            { timeout: 2000 },
          );
          draggingAfter = "false";
        } catch {
          draggingAfter = await page
            .locator("[data-node-globe]")
            .getAttribute("data-globe-dragging");
        }
      }
      check(
        `${run.label}: 地球拖拽仍可命中（dragging true → false，自转暂停）`,
        draggingDuring && draggingAfter === "false" && autoDuring === "paused",
        `box=${JSON.stringify(globeBox)} hit=${JSON.stringify(hit)} during=${draggingDuring} auto=${autoDuring} after=${draggingAfter}`,
      );
      await page.mouse.move(0, 0);

      // 筛选栏：点「离线」后网格只剩离线节点，再点「全部」恢复。
      const offlineLabel = zh.publicStatus.filter.offline;
      const allLabel = zh.publicStatus.filter.all;
      // 只在「筛选节点」这组里点，避免和分组标签里的「全部节点」撞名。
      const filterGroup = page.locator(
        `[role="group"][aria-label="${zh.publicStatus.toolbar.filter}"]`,
      );
      const gridLinks = page.locator(
        '[data-slot="status-server-grid"] a[href^="/status/"]',
      );
      await filterGroup
        .getByRole("button", { name: new RegExp(`^${offlineLabel}`) })
        .click();
      await page.waitForTimeout(150);
      const offlineCount = await gridLinks.count();
      await filterGroup
        .getByRole("button", { name: new RegExp(`^${allLabel}`) })
        .click();
      await page.waitForTimeout(150);
      const allCount = await gridLinks.count();
      check(
        `${run.label}: 筛选栏仍可切换（离线 ${offlineCount} → 全部 ${allCount}）`,
        offlineCount === OFFLINE_COUNT && allCount === SERVERS.length,
        `offline=${offlineCount} all=${allCount}`,
      );
      // 交互冒烟会带着页面滚动（390 下地球 / 筛选在首屏外），回到顶部
      // 再截「静止态」页头，保证四组截图状态一致。
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.mouse.move(0, 0);
      await page.waitForFunction(
        () =>
          document
            .querySelector("[data-status-header]")
            ?.getAttribute("data-scrolled") === "false",
        null,
        { timeout: 3000 },
      );
      await page.waitForTimeout(260);
    }

    await captureClip(page, `header-top-${run.label}`, {
      x: 0,
      y: 0,
      width: Math.round(headerWidth),
      height: Math.ceil(headerHeight),
    });

    // --- 3. 滚到 hero 中部：KPI 数值行压在页头下面 ---------------------
    await page.evaluate((headerHeightPx) => {
      const target = document.querySelector('[data-slot="hero-kpi-value"]');
      const rect = target.getBoundingClientRect();
      const center = rect.top + window.scrollY + rect.height / 2;
      // 目标中心落在页头高度的 45% 处：hero 的中部内容正被 sticky 页头盖住。
      window.scrollTo(0, Math.max(0, center - headerHeightPx * 0.45));
    }, headerHeight);
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-status-header]")
          ?.getAttribute("data-scrolled") === "true",
      null,
      { timeout: 3000 },
    );
    // 落影有 180ms 过渡，等它稳定后再取样 / 截图。
    await page.waitForTimeout(260);
    const mid = await measure(page);

    check(
      `${run.label}: 滚动后页头仍在顶部且高度不变`,
      Math.abs((mid.headerRect?.top ?? -1)) <= 0.5 &&
        Math.abs(mid.headerHeight - headerHeight) <= 0.5,
      `top=${mid.headerRect?.top} height=${mid.headerHeight} vs ${headerHeight}`,
    );
    check(
      `${run.label}: 滚动后出现落影（且不是常驻阴影）`,
      mid.scrolled === "true" && mid.headerShadow !== "none",
      `scrolled=${mid.scrolled} shadow=${mid.headerShadow}`,
    );
    check(
      `${run.label}: hero 中部确实压在页头下（卡片顶端 < 0，底端 > 页头）`,
      (mid.heroCard?.top ?? 1) < 0 && (mid.heroCard?.bottom ?? 0) > headerHeight,
      `heroCard=${JSON.stringify(mid.heroCard)} header=${headerHeight}`,
    );
    check(
      `${run.label}: KPI 数值行与页头矩形相交（存在内容混入风险）`,
      (mid.kpiValue?.top ?? Infinity) < headerHeight &&
        (mid.kpiValue?.bottom ?? -1) > 0,
      `kpiValue=${JSON.stringify(mid.kpiValue)} header=${headerHeight}`,
    );
    check(
      `${run.label}: 滚动前后文档宽度不变（无横向布局跳动）`,
      mid.scrollWidth === top.scrollWidth &&
        mid.clientWidth === top.clientWidth,
      `before=${top.scrollWidth}/${top.clientWidth} after=${mid.scrollWidth}/${mid.clientWidth}`,
    );

    await capturePage(page, `header-scrolled-${run.label}`);
    const band = await captureClip(page, `header-band-${run.label}`, {
      x: 0,
      y: 0,
      width: Math.round(headerWidth),
      height: Math.ceil(headerHeight),
    });
    await captureClip(page, `header-edge-${run.label}`, {
      x: 0,
      y: 0,
      width: Math.round(headerWidth),
      height: Math.ceil(headerHeight) + 64,
    });

    // --- 4. 页头底部 8px 条带逐像素 = --card 实色 ----------------------
    const image = decodePng(await readFile(resolve(OUT, band)));
    const headerPixel = Math.floor(headerHeight);
    // 页头内容盒是 64px（65px 含底部 1px 边框），取边框上方最后 8px：
    // 56..63。边框本身保留，不属于背景条带。
    const bandStart = headerPixel - 9;
    const bandEnd = headerPixel - 1;
    const baseline = samplePixel(
      image,
      2,
      Math.max(1, Math.floor(headerHeight / 2)),
    );
    const sampleX = Math.max(1, Math.round(headerWidth / 2));
    const sampleY = Math.max(1, Math.min(bandEnd - 1, bandStart + 1));
    const bandPixel = samplePixel(image, sampleX, sampleY);
    const unique = new Set();
    let mismatched = 0;
    let worst = 0;
    for (let y = bandStart; y < bandEnd; y += 1) {
      for (let x = 1; x < Math.round(headerWidth) - 1; x += 1) {
        const px = samplePixel(image, x, y);
        unique.add(px.join(","));
        const delta = Math.max(
          Math.abs(px[0] - bandPixel[0]),
          Math.abs(px[1] - bandPixel[1]),
          Math.abs(px[2] - bandPixel[2]),
        );
        worst = Math.max(worst, delta);
        if (delta > 1) mismatched += 1;
      }
    }
    const cardRgb = top.cardRgba.slice(0, 3);
    report.metrics[`band-${run.label}`] = {
      headerHeight,
      bandRows: [bandStart, bandEnd - 1],
      sampledPixel: bandPixel,
      headerMiddlePixel: baseline,
      cardRgb,
      distinctColors: unique.size,
      mismatchedPixels: mismatched,
      worstChannelDelta: worst,
    };
    check(
      `${run.label}: 页头底部 8px 条带无内容混入（单色）`,
      unique.size === 1,
      `distinct=${[...unique].join(" | ")}`,
    );
    check(
      `${run.label}: 底部条带像素 = --card 实色`,
      closeEnough(bandPixel, cardRgb, 1),
      `band=${bandPixel.join(",")} card=${cardRgb.join(",")}`,
    );
    check(
      `${run.label}: 条带全宽逐像素与 --card 一致（容差 1）`,
      mismatched === 0,
      `mismatched=${mismatched} worst=${worst} rows=${bandStart}..${bandEnd - 1}`,
    );
    check(
      `${run.label}: 页头背景色在画面里只出现一种（无半透明叠色）`,
      closeEnough(baseline, bandPixel, 0),
      `middle=${baseline.join(",")} band=${bandPixel.join(",")}`,
    );

    // --- 5. 锚点跳转：目标不被页头盖住 ---------------------------------
    await page.evaluate(() => {
      document
        .querySelector('[data-slot="status-server-grid"]')
        ?.scrollIntoView({ block: "start", behavior: "instant" });
    });
    await page.waitForTimeout(260);
    const anchored = await measure(page);
    const gridTop = anchored.grid?.top ?? -999;
    check(
      `${run.label}: 锚点跳转后节点网格贴在页头下沿（不被遮挡）`,
      gridTop >= headerHeight - 1 && gridTop <= headerHeight + 2,
      `grid.top=${gridTop} header=${headerHeight} scrollY=${anchored.scrollY}`,
    );
    check(
      `${run.label}: 跳转后 scroll-padding-top 仍等于页头高度`,
      Math.abs(parseFloat(anchored.scrollPaddingTop) - headerHeight) <= 0.5,
      `scroll-padding-top=${anchored.scrollPaddingTop} header=${headerHeight}`,
    );
    check(
      `${run.label}: 跳转前后页头高度 / 文档高度不变（无布局跳动）`,
      Math.abs(anchored.headerHeight - headerHeight) <= 0.5 &&
        anchored.scrollHeight === top.scrollHeight,
      `height=${anchored.headerHeight} vs ${headerHeight} scrollHeight=${anchored.scrollHeight} vs ${top.scrollHeight}`,
    );
    await capturePage(page, `anchor-jump-${run.label}`);

    // --- 6. 滚回顶部：落影撤掉 ------------------------------------------
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-status-header]")
          ?.getAttribute("data-scrolled") === "false",
      null,
      { timeout: 3000 },
    );
    await page.waitForTimeout(260);
    const back = await measure(page);
    check(
      `${run.label}: 滚回顶部后落影消失`,
      back.scrolled === "false" && back.headerShadow === "none",
      `scrolled=${back.scrolled} shadow=${back.headerShadow}`,
    );

    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

await browser.close();
server.close();
rmSync(instance, { recursive: true, force: true });

writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failed = report.checks.filter((entry) => !entry.ok);
for (const entry of report.checks) {
  console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`);
  if (!entry.ok) console.log(`        ${entry.detail}`);
}
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed`);
console.log(`screenshots → ${OUT}`);
process.exitCode = failed.length > 0 ? 1 : 0;
