// 可用率格子「即时浮层」验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-availability-tooltip.mjs
//
// 覆盖：
// - 卡片 / 详情条都只有 1 个浮层，portal 到 body，fixed 定位不被卡片裁切；
// - 悬停 12/05 06:00–12:00 段：标题 + 状态点 +「在线 83.3%」+「5 个采样」；
// - 无数据段 / 空槽：显示「无数据」，不写 0%；
// - 浮层始终在视口内（390 / 1440、亮 / 暗），且不产生横向溢出；
// - 键盘聚焦打开、Esc 关闭；每格 aria-label 完整；
// - 浮层 token 与站内 tooltip 一致（popover 底、border、12px）。
//
// 截图落在 `web/screenshots/availability-tooltip/`，断言报告在 `report.json`。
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

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/availability-tooltip");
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

const DAYS = [
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
];

/** UTC+8 业务日的某个整点 → UTC Unix 秒。 */
function startTs(day, hour) {
  const [year, month, date] = day.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, date, hour - 8) / 1_000);
}

function segmentBuckets(ratioAt, samplesAt) {
  return DAYS.flatMap((day, dayIndex) =>
    [0, 6, 12, 18].map((hour, segmentIndex) => {
      const index = dayIndex * 4 + segmentIndex;
      const ratio = ratioAt(index);
      return {
        day,
        start_ts: startTs(day, hour),
        online_ratio: ratio,
        samples: samplesAt !== undefined ? samplesAt(index, ratio) : ratio === null ? 0 : 72,
      };
    }),
  );
}

// 12/05 06–12 段：6 个采样里在线 5 个 = 83.333…%。
const SEGMENTS = segmentBuckets(
  (index) => (index === 17 ? 5 / 6 : index === 5 ? null : 1),
  // 83.3% 段带 5 个采样；无数据段 0；其余 72。
  (index, ratio) => (ratio === null ? 0 : index === 17 ? 5 : 72),
);

// 整段缺失：day / 采样都没有，格子只剩「无数据」。
SEGMENTS[1] = null;

function buildServer({ id, name, code }) {
  return {
    id,
    name,
    online: true,
    xray_running: true,
    load1: 0.42,
    cpu_percent: 23,
    mem_used: 3_200_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000,
    last_seen: NOW - 12,
    net_rx_bps: 320_000,
    net_tx_bps: 96_000,
    net_rx_bytes: 8_400_000_000,
    net_tx_bytes: 2_100_000_000,
    latency_ms: 28,
    country_code: code,
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 0.998,
    uptime_7d: 0.994,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: END - (23 - hour) * HOUR,
      online_ratio: 0.99,
    })),
    buckets_7d_6h: SEGMENTS,
    outage_minutes_24h: 0,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    group_name: "测试分组",
    billing_hidden: true,
  };
}

const CARD = buildServer({ id: "srv-seg-833", name: "首尔-01", code: "KR" });
const SERVERS = [CARD];

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: SERVERS.length,
    servers_online: SERVERS.length,
    nodes_total: SERVERS.length,
    traffic_today: 154 * 1024 ** 3,
    traffic_month: 714 * 1024 ** 3,
  },
  servers: SERVERS,
  series: null,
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
  // 详情页页头用公开 /health 取面板名（不再拉整份状态列表）。
  if (url.pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave Status" });
  }
  if (url.pathname === "/api/v1/public/status") {
    return json(route, PUBLIC_STATUS);
  }
  if (url.pathname === `/api/v1/public/status/${CARD.id}`) {
    return json(route, { server: CARD, series_24h: null });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-availability-tooltip-"));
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

const TOOLTIP_SELECTOR = '[data-slot="availability-tooltip"]';

/** 浮层的位置、样式、内容与它和格子的几何关系。 */
async function measureTooltip(page, cell) {
  const locator = typeof cell === "string" ? page.locator(cell) : cell;
  // 等 150ms 入场动画结束，也等首帧布局（地球 / 字体）把格子推到位。
  await page.waitForTimeout(180);
  return locator.evaluate((cellEl, tooltipSelector) => {
    const round = (value) => Number(value.toFixed(2));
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
    const token = (name) =>
      colorToRgba(
        getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
      );

    const nodes = [...document.querySelectorAll(tooltipSelector)];
    const el = nodes[0] ?? null;
    if (!el) {
      return { count: nodes.length, present: false, cell: null, tooltip: null };
    }
    const box = el.getBoundingClientRect();
    const cellBox = cellEl.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      count: nodes.length,
      present: true,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      cell: {
        left: round(cellBox.left),
        top: round(cellBox.top),
        right: round(cellBox.right),
        bottom: round(cellBox.bottom),
        width: round(cellBox.width),
        height: round(cellBox.height),
        ariaLabel: cellEl.getAttribute("aria-label"),
        tabIndex: cellEl.tabIndex,
        title: cellEl.getAttribute("title"),
      },
      tooltip: {
        left: round(box.left),
        top: round(box.top),
        right: round(box.right),
        bottom: round(box.bottom),
        width: round(box.width),
        height: round(box.height),
        text: el.innerText.replace(/\s+/g, " ").trim(),
        side: el.getAttribute("data-side"),
        parentIsBody: el.parentElement === document.body,
        position: style.position,
        zIndex: style.zIndex,
        fontSize: style.fontSize,
        borderRadius: style.borderRadius,
        borderWidth: style.borderTopWidth,
        pointerEvents: style.pointerEvents,
        background: colorToRgba(style.backgroundColor),
        popover: token("--popover"),
        role: el.getAttribute("role"),
      },
      layout: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      },
    };
  }, TOOLTIP_SELECTOR);
}

function closeEnough(a, b, tolerance = 1) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.slice(0, 3).every((value, index) => Math.abs(value - b[index]) <= tolerance)
  );
}

async function openPage(browser, base, { width, height, theme, locale, path }) {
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
    { theme, locale },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route));
  await page.goto(`${base}${path}`, { waitUntil: "domcontentloaded" });
  if (path === "/status") {
    await page.waitForSelector('[data-slot="status-server-grid"]', {
      timeout: 30_000,
    });
    await page.waitForSelector('[data-slot="availability-strip"]', {
      timeout: 30_000,
    });
  } else {
    await page.waitForSelector('[data-slot="detail-days"]', {
      timeout: 30_000,
    });
  }
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  return { page, context, consoleErrors };
}

async function capture(page, name) {
  await page.screenshot({ path: resolve(OUT, `${name}.png`), animations: "disabled" });
  report.shots.push({ name, file: `${name}.png` });
}

const RUNS = [
  { width: 1440, height: 900, theme: "light", locale: "zh-CN", label: "1440-light" },
  { width: 1440, height: 900, theme: "dark", locale: "zh-CN", label: "1440-dark" },
  { width: 390, height: 844, theme: "light", locale: "zh-CN", label: "390-light" },
  { width: 390, height: 844, theme: "dark", locale: "zh-CN", label: "390-dark" },
  { width: 390, height: 844, theme: "light", locale: "en", label: "390-light-en" },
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

const copy = {
  "zh-CN": {
    online: "在线 83.3%",
    noData: "无数据",
    samples: "5 个采样",
    range: "12/05 06:00–12:00",
    emptyRange: "12/02 06:00–12:00",
  },
  en: {
    online: "83.3% online",
    noData: "No data",
    samples: "5 samples",
    range: "12/05 06:00–12:00",
    emptyRange: "12/02 06:00–12:00",
  },
};

for (const run of RUNS) {
  const words = copy[run.locale];
  const prefix = '[data-slot="availability-strip"]';

  // ── 卡片：83.3% 段 ─────────────────────────────────────────────
  {
    const { page, context, consoleErrors } = await openPage(browser, base, {
      ...run,
      path: "/status",
    });
    try {
      const cards = page.locator(`${prefix}`);
      check(`${run.label}: 页面只有一张卡的 28 格点阵`, (await cards.count()) === 1);

      const cell17Locator = page
        .locator(`${prefix} [data-slot="availability-cell"]`)
        .nth(17);
      await cell17Locator.scrollIntoViewIfNeeded();
      const before = await page.evaluate(
        ({ tooltip }) => document.querySelectorAll(tooltip).length,
        { tooltip: TOOLTIP_SELECTOR },
      );
      check(`${run.label}: 未悬停时没有浮层`, before === 0);

      await cell17Locator.hover();
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "visible" });
      await page.waitForFunction(
        ({ selector, expected }) => {
          const el = document.querySelector(selector);
          return el !== null && el.innerText.includes(expected);
        },
        { selector: TOOLTIP_SELECTOR, expected: words.range },
        { timeout: 5_000 },
      );
      const data = await measureTooltip(page, cell17Locator);
      report.metrics[`card-${run.label}`] = data;

      check(`${run.label}: 浮层只有 1 个`, data.count === 1, `count=${data.count}`);
      check(
        `${run.label}: 浮层内容是时段 + 在线 83.3%`,
        data.tooltip?.text.includes(words.range) === true &&
          data.tooltip?.text.includes(words.online) === true,
        `text=${data.tooltip?.text}`,
      );
      check(
        `${run.label}: 83.3% 段带 5 个采样`,
        data.tooltip?.text.includes(words.samples) === true,
        `text=${data.tooltip?.text}`,
      );
      check(
        `${run.label}: 浮层是 tooltip 角色、portal 到 body、fixed 定位`,
        data.tooltip?.role === "tooltip" &&
          data.tooltip?.parentIsBody === true &&
          data.tooltip?.position === "fixed",
        JSON.stringify(data.tooltip),
      );
      check(
        `${run.label}: 浮层不被卡片 overflow-hidden 裁切（z-index 50）`,
        data.tooltip?.zIndex === "50" && data.tooltip?.pointerEvents === "none",
        JSON.stringify(data.tooltip),
      );
      check(
        `${run.label}: 浮层沿用 popover 底 / border / 12px`,
        closeEnough(data.tooltip?.background, data.tooltip?.popover) &&
          data.tooltip?.fontSize === "12px" &&
          data.tooltip?.borderWidth === "1px",
        JSON.stringify({
          background: data.tooltip?.background,
          popover: data.tooltip?.popover,
          fontSize: data.tooltip?.fontSize,
          border: data.tooltip?.borderWidth,
        }),
      );
      check(
        `${run.label}: 浮层在格子正上方或正下方`,
        data.tooltip?.side === "top"
          ? data.tooltip.bottom <= data.cell.top + 1
          : data.tooltip?.side === "bottom"
            ? data.tooltip.top >= data.cell.bottom - 1
            : false,
        JSON.stringify({ side: data.tooltip?.side, tooltip: data.tooltip, cell: data.cell }),
      );
      check(
        `${run.label}: 浮层完全在视口内（左右各留 8px）`,
        data.tooltip.left >= 7.5 &&
          data.tooltip.top >= 7.5 &&
          data.tooltip.right <= data.viewport.width - 7.5 &&
          data.tooltip.bottom <= data.viewport.height - 7.5,
        JSON.stringify({ tooltip: data.tooltip, viewport: data.viewport }),
      );
      check(
        `${run.label}: 390 / 1440 下没有横向溢出`,
        data.layout.scrollWidth === data.layout.clientWidth &&
          data.layout.clientWidth === run.width,
        JSON.stringify(data.layout),
      );
      check(
        `${run.label}: aria-label = 时段 + 在线 83.3%，且没有原生 title`,
        data.cell.ariaLabel ===
          `${words.range} · ${run.locale === "en" ? "83.3% online" : "在线 83.3%"}` &&
          data.cell.title === null &&
          data.cell.tabIndex === 0,
        JSON.stringify(data.cell),
      );

      await capture(page, `card-833-${run.label}`);

      // ── 无数据段 ─────────────────────────────────────────────
      const cell5 = page
        .locator(`${prefix} [data-slot="availability-cell"]`)
        .nth(5);
      await cell5.hover();
      await page.waitForFunction(
        ({ selector, expected }) => {
          const el = document.querySelector(selector);
          return el !== null && el.innerText.includes(expected);
        },
        { selector: TOOLTIP_SELECTOR, expected: words.noData },
        { timeout: 5_000 },
      );
      const noData = await measureTooltip(page, cell5);
      report.metrics[`card-nodata-${run.label}`] = noData;
      check(
        `${run.label}: 无数据段标题仍是时段，内容是「无数据」`,
        noData.tooltip?.text.includes(words.emptyRange) === true &&
          noData.tooltip?.text.includes(words.noData) === true &&
          noData.tooltip?.text.includes("0%") === false,
        `text=${noData.tooltip?.text}`,
      );
      check(
        `${run.label}: 无数据段浮层也只有 1 个、不溢出视口`,
        noData.count === 1 &&
          noData.tooltip.left >= 7.5 &&
          noData.tooltip.right <= noData.viewport.width - 7.5,
        JSON.stringify(noData),
      );
      await capture(page, `card-nodata-${run.label}`);

      // ── 键盘聚焦 + Esc ───────────────────────────────────────
      await page.mouse.move(0, 0);
      const focusCell = page
        .locator(`${prefix} [data-slot="availability-cell"]`)
        .nth(17);
      await focusCell.focus();
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "visible" });
      const focused = await measureTooltip(page, focusCell);
      check(
        `${run.label}: 键盘聚焦也打开同一个浮层`,
        focused.count === 1 &&
          focused.tooltip?.text.includes(words.online) === true &&
          focused.cell.ariaLabel ===
            `${words.range} · ${run.locale === "en" ? "83.3% online" : "在线 83.3%"}`,
        JSON.stringify(focused.tooltip),
      );
      await capture(page, `card-focus-${run.label}`);

      await page.keyboard.press("Escape");
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "detached" });
      const afterEsc = await page.evaluate(
        ({ tooltip }) => ({
          tooltips: document.querySelectorAll(tooltip).length,
          stillFocused:
            document.activeElement ===
            document.querySelectorAll('[data-slot="availability-cell"]')[17],
        }),
        { tooltip: TOOLTIP_SELECTOR },
      );
      check(
        `${run.label}: Esc 关闭浮层且焦点仍在格子上`,
        afterEsc.tooltips === 0 && afterEsc.stillFocused === true,
        JSON.stringify(afterEsc),
      );

      // 空槽（整段缺失）：只剩「无数据」，不再重复标题。
      const emptyCell = page
        .locator(`${prefix} [data-slot="availability-cell"]`)
        .nth(1);
      await emptyCell.hover();
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "visible" });
      const empty = await measureTooltip(page, emptyCell);
      check(
        `${run.label}: 整段缺失的格子显示「无数据」`,
        empty.tooltip?.text === words.noData &&
          empty.cell.ariaLabel === words.noData,
        JSON.stringify(empty),
      );
      await capture(page, `card-empty-${run.label}`);

      check(
        `${run.label}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
    } finally {
      await context.close();
    }
  }

  // ── 详情页 ───────────────────────────────────────────────────
  {
    const { page, context, consoleErrors } = await openPage(browser, base, {
      ...run,
      path: `/status/${CARD.id}`,
    });
    try {
      const days = page.locator('[data-slot="detail-days"]');
      check(`${run.label}/detail: 详情 7 天条存在`, (await days.count()) === 1);

      const cell17 = page
        .locator('[data-slot="detail-days-cell"]')
        .nth(17);
      await cell17.scrollIntoViewIfNeeded();
      await cell17.hover();
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "visible" });
      await page.waitForFunction(
        ({ selector, expected }) => {
          const el = document.querySelector(selector);
          return el !== null && el.innerText.includes(expected);
        },
        { selector: TOOLTIP_SELECTOR, expected: words.range },
        { timeout: 5_000 },
      );
      const data = await measureTooltip(page, cell17);
      report.metrics[`detail-${run.label}`] = data;

      check(
        `${run.label}/detail: 只有 1 个浮层，内容与卡片一致`,
        data.count === 1 &&
          data.tooltip?.text.includes(words.range) === true &&
          data.tooltip?.text.includes(words.online) === true,
        `text=${data.tooltip?.text} count=${data.count}`,
      );
      check(
        `${run.label}/detail: 浮层在视口内且不被详情卡裁切`,
        data.tooltip?.parentIsBody === true &&
          data.tooltip.left >= 7.5 &&
          data.tooltip.top >= 7.5 &&
          data.tooltip.right <= data.viewport.width - 7.5 &&
          data.tooltip.bottom <= data.viewport.height - 7.5,
        JSON.stringify({ tooltip: data.tooltip, viewport: data.viewport }),
      );
      check(
        `${run.label}/detail: aria-label 完整、无原生 title`,
        data.cell.ariaLabel ===
          `${words.range} · ${run.locale === "en" ? "83.3% online" : "在线 83.3%"}` &&
          data.cell.title === null,
        JSON.stringify(data.cell),
      );
      check(
        `${run.label}/detail: 没有横向溢出`,
        data.layout.scrollWidth === data.layout.clientWidth,
        JSON.stringify(data.layout),
      );
      await capture(page, `detail-833-${run.label}`);

      // 无数据段
      const cell5 = page.locator('[data-slot="detail-days-cell"]').nth(5);
      await cell5.hover();
      await page.waitForFunction(
        ({ selector, expected }) => {
          const el = document.querySelector(selector);
          return el !== null && el.innerText.includes(expected);
        },
        { selector: TOOLTIP_SELECTOR, expected: words.noData },
        { timeout: 5_000 },
      );
      const noData = await measureTooltip(page, cell5);
      check(
        `${run.label}/detail: 无数据段显示时段 + 无数据`,
        noData.tooltip?.text.includes(words.emptyRange) === true &&
          noData.tooltip?.text.includes(words.noData) === true,
        `text=${noData.tooltip?.text}`,
      );
      await capture(page, `detail-nodata-${run.label}`);

      // 键盘 + Esc
      await page.mouse.move(0, 0);
      await page.locator('[data-slot="detail-days-cell"]').nth(17).focus();
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "visible" });
      await capture(page, `detail-focus-${run.label}`);
      await page.keyboard.press("Escape");
      await page.waitForSelector(TOOLTIP_SELECTOR, { state: "detached" });
      check(
        `${run.label}/detail: Esc 关闭浮层`,
        (await page.locator(TOOLTIP_SELECTOR).count()) === 0,
      );

      check(
        `${run.label}/detail: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
    } finally {
      await context.close();
    }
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
