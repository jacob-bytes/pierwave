/**
 * 用户自助概览「近 7 天用量」柱状图的验收截图 + 断言。
 *
 * 覆盖 / Covers:
 * - 1440 / 390 × 亮 / 暗四张整页截图；
 * - 7 根柱、下行实色 primary、上行 135° 斜纹、4 条虚线网格（含 0 基线）、
 *   4 个 y 轴刻度；
 * - 右上图例 + 「近 7 天 10.4 GB」chip（title = 按 UTC+8 自然日统计）；
 * - 悬停 tooltip 的日期 / 下行 / 上行 / 合计；
 * - 无数据：7 根 2px 空柱 + chip 显示 —（不显示 0）；
 * - 420ms / ease-out-soft 生长动画，prefers-reduced-motion 下 animation: none；
 * - 1440 / 390 / tooltip / 空态均无横向溢出。
 *
 * 运行 / Usage:
 *   cd web && npm run build
 *   node screenshots/me-traffic-bars/shots.mjs
 *
 * 脚本用 Playwright 直接服务 `web/dist` 并在浏览器里 mock API，
 * 不需要主控、数据库或登录态；同时把对照用的 demo 截到同目录。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "/Users/jlthzy/Documents/mmrust/.npm-cache/_npx/e78b33305587cb7c/node_modules/playwright/index.mjs";

const OUT = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(OUT, "../../dist");
const DEMO = "/tmp/pw-accept/me-portal-demo.html";
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const GB = 1024 ** 3;
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

mkdirSync(OUT, { recursive: true });

const checks = [];
const screenshots = [];
const measurements = {};

function check(name, expected, actual) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  checks.push({ name, ok, expected, actual });
  if (!ok) console.error(`FAIL ${name}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}

function checkTruthy(name, actual, expected = true) {
  const ok = Boolean(actual) === expected;
  checks.push({ name, ok, expected, actual });
  if (!ok) console.error(`FAIL ${name}: expected ${expected} got ${JSON.stringify(actual)}`);
}

/* ------------------------------------------------------------------ */
/* 假数据 / Fixtures                                                   */
/* ------------------------------------------------------------------ */

// 与 demo 的 DAYS 同一组：0.98 / 1.31 / 4.65 / 1.02 / 0.58 / 0.74 / 1.10 GB
const DEMO_DAYS = [
  ["11/24", 0.98],
  ["11/25", 1.31],
  ["11/26", 4.65],
  ["11/27", 1.02],
  ["11/28", 0.58],
  ["11/29", 0.74],
  ["11/30", 1.10],
];

const TRAFFIC_DAYS = DEMO_DAYS.map(([label, totalGb], index) => {
  const [month, day] = label.split("/").map(Number);
  const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const total = Math.round(totalGb * GB);
  const uplink = Math.round(total * 0.08);
  return {
    date,
    downlink: total - uplink,
    uplink,
    weighted: total,
    index,
  };
});

const SUMMARY = {
  user: {
    id: "u-demo",
    username: "demo",
    email: null,
    role: "user",
    short_code: "DE",
    used_bytes: Math.round(23.4 * GB),
    quota_bytes: 100 * GB,
    quota_exceeded: false,
  },
  package: {
    name: "月卡·100G",
    traffic_limit: 100 * GB,
    expires_at: NOW + 19 * DAY,
  },
  usage: {
    used_bytes: Math.round(23.4 * GB),
    remaining_bytes: Math.round(76.6 * GB),
    days_left: 19,
    status: "active",
  },
  nodes: [],
  nodes_unavailable: 0,
  subscription: {
    url: "https://pw.example.com/api/v1/subscribe/DE7k2a9x",
    updated_at: NOW - 3 * DAY,
  },
  forward_limit: 5,
  forward_servers: [],
  forward_servers_reason: null,
  packages: [
    {
      id: "up-1",
      package_id: "p-month-100",
      package_name: "月卡·100G",
      quota_override: null,
      quota_bytes: 100 * GB,
      used_bytes: Math.round(23.4 * GB),
      expires_at: NOW + 19 * DAY,
      reset_day: 1,
      status: "active",
      direction: "both",
      node_ratio: 1,
    },
  ],
  traffic: { today_bytes: Math.round(4.2 * GB), month_bytes: Math.round(23.4 * GB) },
  subscription_url: "https://pw.example.com/api/v1/subscribe/DE7k2a9x",
};

const SESSIONS = [
  {
    id: "ses-1",
    user_id: "u-demo",
    user_agent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
    ip: "203.0.113.24",
    created_at: NOW - 6 * 3600,
    last_seen_at: NOW - 20,
    expires_at: NOW + 7 * DAY,
    current: true,
  },
  {
    id: "ses-2",
    user_id: "u-demo",
    user_agent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    ip: "198.51.100.7",
    created_at: NOW - 2 * DAY,
    last_seen_at: NOW - 30 * 3600,
    expires_at: NOW + 5 * DAY,
    current: false,
  },
];

/* ------------------------------------------------------------------ */
/* 静态服务 + API mock                                                 */
/* ------------------------------------------------------------------ */

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function startStaticServer() {
  const distPrefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(distPrefix)) {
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

const { server, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route, { trafficMode = "data" } = {}) {
  const pathname = new URL(route.request().url()).pathname;

  if (pathname === "/api/v1/auth/me") {
    return json(route, {
      user: { id: "u-demo", username: "demo", role: "user", short_code: "DE" },
    });
  }
  if (pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.18.1", panel_name: "PierWave" });
  }
  if (pathname === "/api/v1/updates") {
    return json(route, {
      master: {
        current: "0.18.1",
        latest: "0.18.1",
        update_available: false,
        release_url: null,
        released_at: null,
        checked_at: NOW,
        error: null,
      },
      agents: { current_protocol: 1, min_supported: 1, versions: [] },
    });
  }
  if (pathname === "/api/v1/me/summary") return json(route, SUMMARY);
  if (pathname === "/api/v1/me/traffic") {
    if (trafficMode === "empty") {
      return json(route, {
        days: TRAFFIC_DAYS.map((day) => ({
          date: day.date,
          downlink: 0,
          uplink: 0,
          weighted: 0,
        })),
      });
    }
    return json(route, { days: TRAFFIC_DAYS });
  }
  if (pathname === "/api/v1/me/events") return json(route, { items: [] });
  if (pathname === "/api/v1/me/forwards") {
    return json(route, { items: [], quota: { used: 0, limit: 5 }, servers: [], available_servers: [] });
  }
  if (pathname === "/api/v1/me/chains") return json(route, { items: [], quota: { used: 0, limit: 0 } });
  if (pathname === "/api/v1/me/chain-templates") return json(route, { items: [], quota: { used: 0, limit: 0 } });
  if (pathname === "/api/v1/sessions") return json(route, { items: SESSIONS });
  return json(route, { error: "not found", code: "not_found" }, 404);
}

async function openMe({
  width,
  height,
  theme,
  locale = "zh-CN",
  reducedMotion = "no-preference",
  trafficMode = "data",
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    reducedMotion,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", locale);
    },
    { theme, locale },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.route("**/api/v1/**", (route) => handleApi(route, { trafficMode }));
  await page.goto(`${BASE}/me`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="me-traffic-chart"]', { timeout: 20_000 });
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(900);
  return { context, page, errors };
}

async function shot(page, name, options = {}) {
  const file = `${OUT}/${name}.png`;
  await page.screenshot({ path: file, animations: "disabled", ...options });
  screenshots.push(name);
  return file;
}

async function readChart(page) {
  return page.evaluate(() => {
    const qa = (selector) => [...document.querySelectorAll(selector)];
    const q = (selector) => document.querySelector(selector);
    const style = (element) => (element ? getComputedStyle(element) : null);
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
        right: Math.round(box.right),
        bottom: Math.round(box.bottom),
      };
    };

    const probe = document.createElement("span");
    probe.style.color = "var(--primary)";
    probe.style.backgroundColor = "var(--primary)";
    document.body.append(probe);
    const primary = getComputedStyle(probe).backgroundColor;
    probe.remove();

    const stack = q('[data-slot="me-traffic-bar-stack"]');
    const down = q('[data-slot="me-traffic-bar-down"]');
    const up = q('[data-slot="me-traffic-bar-up"]');
    const chip = q('[data-slot="me-traffic-total-chip"]');
    const legend = q('[data-slot="me-traffic-legend"]');
    const chart = q('[data-slot="me-traffic-chart"]');
    const card = q('[data-slot="me-traffic-card"]');

    return {
      bars: qa('[data-slot="me-traffic-bar"]').length,
      emptyBars: qa('[data-slot="me-traffic-bar"][data-empty="true"]').length,
      downBars: qa('[data-slot="me-traffic-bar-down"]').length,
      upBars: qa('[data-slot="me-traffic-bar-up"]').length,
      stacks: qa('[data-slot="me-traffic-bar-stack"]').length,
      gridlines: qa('[data-slot="me-traffic-gridline"]').length,
      yTicks: qa('[data-slot="me-traffic-ytick"]').map((node) => node.textContent.trim()),
      dateLabels: [...chart.querySelectorAll(".grid.grid-cols-7 > span")].map((node) =>
        node.textContent.trim(),
      ),
      chipText: chip?.textContent.replace(/\s+/g, " ").trim() ?? null,
      chipTitle: chip?.getAttribute("title") ?? null,
      legendText: legend?.textContent.replace(/\s+/g, " ").trim() ?? null,
      primary,
      downColor: style(down)?.backgroundColor ?? null,
      upColor: style(up)?.backgroundColor ?? null,
      upPattern: style(up)?.backgroundImage ?? null,
      animation: stack
        ? {
            name: style(stack).animationName,
            duration: style(stack).animationDuration,
            timing: style(stack).animationTimingFunction,
            delays: qa('[data-slot="me-traffic-bar-stack"]').map(
              (node) => getComputedStyle(node).animationDelay,
            ),
            transform: style(stack).transform,
          }
        : null,
      barHeights: qa('[data-slot="me-traffic-bar-stack"]').map((node) =>
        Math.round(node.getBoundingClientRect().height * 10) / 10,
      ),
      headerRects: {
        header: rect(q('[data-slot="me-traffic-card"] [data-slot="card-header"]')),
        title: rect(q('[data-slot="me-traffic-card"] [data-slot="card-title"]')),
        actions: rect(q('[data-slot="me-traffic-actions"]')),
        minHeight: style(
          q('[data-slot="me-traffic-card"] [data-slot="card-header"]'),
        )?.minHeight ?? null,
      },
      barRadius:
        style(q('[data-slot="me-traffic-bar-stack"]'))?.borderTopLeftRadius ?? null,
      overflow: {
        viewport: window.innerWidth,
        html: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        cardRight: Math.round(card.getBoundingClientRect().right),
        chart: rect(chart),
      },
    };
  });
}

/* ------------------------------------------------------------------ */
/* 1. 1440 / 390 × 亮 / 暗                                             */
/* ------------------------------------------------------------------ */

const VIEWPORTS = [
  { width: 1440, height: 1400, theme: "light" },
  { width: 1440, height: 1400, theme: "dark" },
  { width: 390, height: 844, theme: "light" },
  { width: 390, height: 844, theme: "dark" },
];

for (const view of VIEWPORTS) {
  const { context, page, errors } = await openMe(view);
  const metrics = await readChart(page);
  measurements[`${view.width}-${view.theme}`] = metrics;

  check(`bars@${view.width}-${view.theme}`, 7, metrics.bars);
  check(`gridlines@${view.width}-${view.theme}`, 4, metrics.gridlines);
  check(`ytick-count@${view.width}-${view.theme}`, 4, metrics.yTicks.length);
  check(`down-bars@${view.width}-${view.theme}`, 7, metrics.downBars);
  check(`up-bars@${view.width}-${view.theme}`, 7, metrics.upBars);
  check(
    `downlink-solid-primary@${view.width}-${view.theme}`,
    metrics.primary,
    metrics.downColor,
  );
  checkTruthy(
    `uplink-pattern@${view.width}-${view.theme}`,
    typeof metrics.upPattern === "string" &&
      metrics.upPattern.includes("repeating-linear-gradient") &&
      metrics.upPattern.includes("135deg"),
  );
  check(
    `chip@${view.width}-${view.theme}`,
    "近 7 天 10.4 GB",
    metrics.chipText,
  );
  check(
    `chip-title@${view.width}-${view.theme}`,
    "按 UTC+8 自然日统计",
    metrics.chipTitle,
  );
  checkTruthy(
    `legend@${view.width}-${view.theme}`,
    metrics.legendText?.includes("下行") && metrics.legendText?.includes("上行"),
  );
  check(
    `ytick-labels@${view.width}-${view.theme}`,
    ["0", "2 GB", "4 GB", "6 GB"],
    metrics.yTicks,
  );
  check(
    `animation@${view.width}-${view.theme}`,
    {
      name: "me-traffic-grow",
      duration: "0.42s",
      timing: "cubic-bezier(0.22, 1, 0.36, 1)",
    },
    {
      name: metrics.animation?.name,
      duration: metrics.animation?.duration,
      timing: metrics.animation?.timing,
    },
  );
  check(
    `animation-delays@${view.width}-${view.theme}`,
    ["0s", "0.04s", "0.08s", "0.12s", "0.16s", "0.2s", "0.24s"],
    metrics.animation?.delays,
  );
  // 流量卡头部 min-height 28px、柱顶 4px 圆角（demo）。
  check(
    `header-min-height@${view.width}-${view.theme}`,
    "28px",
    metrics.headerRects.minHeight,
  );
  checkTruthy(
    `header-height@${view.width}-${view.theme}`,
    metrics.headerRects.header?.height >= 28,
  );
  check(`bar-radius@${view.width}-${view.theme}`, "4px", metrics.barRadius);
  check(
    `no-overflow@${view.width}-${view.theme}`,
    metrics.overflow.viewport,
    metrics.overflow.html,
  );
  check(
    `no-body-overflow@${view.width}-${view.theme}`,
    metrics.overflow.viewport,
    metrics.overflow.body,
  );
  checkTruthy(
    `card-inside-viewport@${view.width}-${view.theme}`,
    metrics.overflow.cardRight <= metrics.overflow.viewport,
  );
  check(`no-page-errors@${view.width}-${view.theme}`, [], errors);

  await shot(page, `me-traffic-${view.width}-${view.theme}`, { fullPage: true });

  if (view.width === 1440 && view.theme === "dark") {
    // 悬停第 3 天（11/26，4.65 GB 的尖峰）。
    const bar = page.locator('[data-slot="me-traffic-bar"]').nth(2);
    const box = await bar.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.55);
    await page.waitForSelector('[data-slot="me-traffic-tooltip"]');
    await page.waitForTimeout(80);
    const tooltip = await page.evaluate(() => {
      const node = document.querySelector('[data-slot="me-traffic-tooltip"]');
      const box = node.getBoundingClientRect();
      return {
        text: node.textContent.replace(/\s+/g, " ").trim(),
        rows: [...node.querySelectorAll("div.flex.items-center.justify-between")].map(
          (row) => row.textContent.replace(/\s+/g, " ").trim(),
        ),
        rect: {
          x: Math.round(box.x),
          y: Math.round(box.y),
          right: Math.round(box.right),
          bottom: Math.round(box.bottom),
        },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    });
    measurements.tooltip = tooltip;
    checkTruthy("tooltip-date", tooltip.text.includes("11/26"));
    checkTruthy("tooltip-rows", tooltip.rows.length === 3, true);
    checkTruthy("tooltip-downlink", tooltip.rows[0]?.includes("下行"));
    checkTruthy("tooltip-uplink", tooltip.rows[1]?.includes("上行"));
    checkTruthy("tooltip-total", tooltip.rows[2]?.includes("合计"));
    checkTruthy(
      "tooltip-inside-viewport",
      tooltip.rect.x >= 0 &&
        tooltip.rect.y >= 0 &&
        tooltip.rect.right <= tooltip.viewport.width &&
        tooltip.rect.bottom <= tooltip.viewport.height,
    );
    await page.locator('[data-slot="me-traffic-card"]').screenshot({
      path: `${OUT}/me-traffic-tooltip-1440-dark.png`,
      animations: "disabled",
    });
    screenshots.push("me-traffic-tooltip-1440-dark");
  }

  if (view.width === 390 && view.theme === "dark") {
    const bar = page.locator('[data-slot="me-traffic-bar"]').nth(4);
    const box = await bar.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.5);
    await page.waitForSelector('[data-slot="me-traffic-tooltip"]');
    const tooltip = await page.evaluate(() => {
      const node = document.querySelector('[data-slot="me-traffic-tooltip"]');
      const box = node.getBoundingClientRect();
      return {
        text: node.textContent.replace(/\s+/g, " ").trim(),
        rect: { x: Math.round(box.x), y: Math.round(box.y), right: Math.round(box.right), bottom: Math.round(box.bottom) },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        pageWidth: document.documentElement.scrollWidth,
      };
    });
    measurements["tooltip-390"] = tooltip;
    checkTruthy(
      "tooltip-390-inside-viewport",
      tooltip.rect.x >= 0 &&
        tooltip.rect.right <= tooltip.viewport.width &&
        tooltip.pageWidth === tooltip.viewport.width,
    );
    await page.locator('[data-slot="me-traffic-card"]').screenshot({
      path: `${OUT}/me-traffic-tooltip-390-dark.png`,
      animations: "disabled",
    });
    screenshots.push("me-traffic-tooltip-390-dark");
  }

  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1b. 英文 390：长标签仍不横向溢出                                      */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await openMe({
    width: 390,
    height: 844,
    theme: "dark",
    locale: "en",
  });
  const metrics = await readChart(page);
  measurements["390-dark-en"] = metrics;
  check("en-no-overflow@390", metrics.overflow.viewport, metrics.overflow.html);
  check("en-no-body-overflow@390", metrics.overflow.viewport, metrics.overflow.body);
  check("en-bars@390", 7, metrics.bars);
  check("en-no-page-errors@390", [], errors);
  await shot(page, "me-traffic-390-dark-en", { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 2. 空态 / Empty                                                     */
/* ------------------------------------------------------------------ */

for (const view of [
  { width: 1440, height: 1200, theme: "light" },
  { width: 1440, height: 1200, theme: "dark" },
  { width: 390, height: 844, theme: "dark" },
]) {
  const { context, page, errors } = await openMe({ ...view, trafficMode: "empty" });
  const metrics = await readChart(page);
  const key = `empty-${view.width}-${view.theme}`;
  measurements[key] = metrics;
  check(`empty-bars@${key}`, 7, metrics.bars);
  check(`empty-stub-bars@${key}`, 7, metrics.emptyBars);
  check(`empty-no-stacks@${key}`, 0, metrics.stacks);
  check(`empty-chip@${key}`, "近 7 天 —", metrics.chipText);
  checkTruthy(`empty-chip-has-no-zero@${key}`, !metrics.chipText.includes("0"), true);
  check(`empty-ytick-count@${key}`, 4, metrics.yTicks.length);
  checkTruthy(
    `empty-stub-height@${key}`,
    await page.evaluate(() => {
      const node = document.querySelector('[data-slot="me-traffic-bar-empty"]');
      return Math.round(node.getBoundingClientRect().height) === 2;
    }),
  );
  check(`empty-no-overflow@${key}`, metrics.overflow.viewport, metrics.overflow.html);
  check(`empty-no-page-errors@${key}`, [], errors);
  await shot(page, `me-traffic-empty-${view.width}-${view.theme}`, { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 3. reduced-motion                                                   */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await openMe({
    width: 1440,
    height: 1200,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const metrics = await readChart(page);
  measurements.reducedMotion = metrics;
  check("reduced-motion-animation-name", "none", metrics.animation?.name);
  checkTruthy(
    "reduced-motion-no-transform",
    metrics.animation?.transform === "none" || metrics.animation?.transform === "matrix(1, 0, 0, 1, 0, 0)",
  );
  check("reduced-motion-no-page-errors", [], errors);
  await shot(page, "me-traffic-reduced-motion-1440-dark", { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 4. demo 对照截图                                                    */
/* ------------------------------------------------------------------ */

const demoShots = [];
if (existsSync(DEMO)) {
  try {
    for (const theme of ["light", "dark"]) {
      for (const width of [1440, 390]) {
        const context = await browser.newContext({
          viewport: { width, height: width < 600 ? 844 : 900 },
          deviceScaleFactor: 1,
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.goto(
          `${pathToFileURL(DEMO).href}?bare=1&page=overview&theme=${theme}`,
          { waitUntil: "load" },
        );
        await page.waitForTimeout(900);
        const name = `demo-overview-${width}-${theme}`;
        await page.screenshot({
          path: `${OUT}/${name}.png`,
          fullPage: true,
          animations: "disabled",
        });
        screenshots.push(name);
        demoShots.push(name);
        measurements[`demo-${width}-${theme}`] = await page.evaluate(() => {
          const card = [...document.querySelectorAll(".card")].find((node) =>
            node.textContent.includes("近 7 天用量"),
          );
          const chart = card?.querySelector(".chart");
          return {
            card: card
              ? (() => {
                  const box = card.getBoundingClientRect();
                  return {
                    width: Math.round(box.width),
                    height: Math.round(box.height),
                    padding: getComputedStyle(card).padding,
                  };
                })()
              : null,
            chart: chart
              ? (() => {
                  const box = chart.getBoundingClientRect();
                  return { width: Math.round(box.width), height: Math.round(box.height) };
                })()
              : null,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        await context.close();
      }
    }
  } catch (error) {
    console.error("demo screenshot failed:", error);
  }
} else {
  console.warn(`demo not found at ${DEMO}`);
}

/* ------------------------------------------------------------------ */
/* 报告 / Report                                                       */
/* ------------------------------------------------------------------ */

const report = {
  captured_at: new Date().toISOString(),
  base: BASE,
  dist: DIST,
  demo: DEMO,
  checks,
  screenshots,
  demo_shots: demoShots,
  measurements,
};
writeFileSync(`${OUT}/report.json`, `${JSON.stringify(report, null, 2)}\n`);

const failed = checks.filter((item) => !item.ok);
console.log(`checks: ${checks.length - failed.length}/${checks.length} pass`);
console.log(`screenshots: ${screenshots.length}`);
if (failed.length) {
  console.error(failed.map((item) => `${item.name}: ${JSON.stringify(item.actual)}`).join("\n"));
}

await browser.close();
server.close();
process.exitCode = failed.length ? 1 : 0;
