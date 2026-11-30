/**
 * 用户自助概览「套餐卡」按 demo 还原的验收截图 + 断言。
 *
 * 覆盖 / Covers:
 * - 1440 / 390 × 亮 / 暗整页截图；
 * - 套餐卡整卡、136px 剩余环特写、三格指标 + 脚注特写；
 * - 环：136px、轨道 muted / 进度 primary、中心 `77 GB` / `剩余流量`、
 *   700ms ease-out-soft 绘制动画、reduced-motion 下 animation: none；
 * - 到期行：`19` 大字 + `天后到期` + 日期 + `· 每月 1 日重置`；
 * - 三格：上边框 + 2 条竖分隔线、`已用额度 23 GB / 100 GB`、
 *   `今日用量 4.2 GB`、`近 7 天日均 1.48 GB`；
 * - 三条脚注：`剩余 77%` / `约为日均的 2.8 倍` / `7 天共 10.4 GB`；
 * - 迷你柱：7 根、末根 primary、其余 primary 55%、无数据 2px 空柱；
 * - 流量卡头部 min-height 28px、4 条网格线（含 0 基线）、柱顶 4px 圆角；
 * - 1440 / 390 无横向溢出。
 *
 * 运行 / Usage:
 *   cd web && npm run build
 *   node screenshots/me-plan-card/shots.mjs
 *
 * 脚本用 Playwright 直接服务 `web/dist` 并在浏览器里 mock API，
 * 不需要主控、数据库或登录态；同时把 demo 的套餐卡截到同目录。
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
const EXPIRES_AT = NOW + 19 * DAY;
const UTC8_MS = 8 * 3_600_000;
/** 到期行显示的日期（与 formatDate 的 UTC+8 口径一致）。 */
const EXPIRY_DATE = new Date((EXPIRES_AT + UTC8_MS / 1_000) * 1_000)
  .toISOString()
  .slice(0, 10);

mkdirSync(OUT, { recursive: true });

const checks = [];
const screenshots = [];
const measurements = {};

function check(name, expected, actual) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  checks.push({ name, ok, expected, actual });
  if (!ok) {
    console.error(
      `FAIL ${name}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`,
    );
  }
}

function checkTruthy(name, actual, expected = true) {
  const ok = Boolean(actual) === expected;
  checks.push({ name, ok, expected, actual });
  if (!ok) {
    console.error(`FAIL ${name}: expected ${expected} got ${JSON.stringify(actual)}`);
  }
}

function checkClose(name, expected, actual, tolerance) {
  const ok =
    typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
  checks.push({ name, ok, expected, actual });
  if (!ok) {
    console.error(`FAIL ${name}: expected ~${expected} got ${actual}`);
  }
}

/* ------------------------------------------------------------------ */
/* 假数据 / Fixtures：与 demo 的 23 / 100 GB、19 天、0.98…1.10 GB 一致   */
/* ------------------------------------------------------------------ */

const TRAFFIC_VALUES = [0.98, 1.31, 4.65, 1.02, 0.58, 0.74, 1.1];
const TRAFFIC_DATES = [
  "2026-11-24",
  "2026-11-25",
  "2026-11-26",
  "2026-11-27",
  "2026-11-28",
  "2026-11-29",
  "2026-11-30",
];

const TRAFFIC_DAYS = TRAFFIC_VALUES.map((gb, index) => {
  const total = Math.round(gb * GB);
  const uplink = Math.round(total * 0.08);
  return {
    date: TRAFFIC_DATES[index],
    downlink: total - uplink,
    uplink,
    weighted: total,
  };
});

const SUMMARY = {
  user: {
    id: "u-demo",
    username: "demo",
    email: null,
    role: "user",
    short_code: "DE",
    used_bytes: 23 * GB,
    quota_bytes: 100 * GB,
    quota_exceeded: false,
  },
  package: {
    name: "月卡·100G",
    traffic_limit: 100 * GB,
    expires_at: EXPIRES_AT,
  },
  usage: {
    used_bytes: 23 * GB,
    remaining_bytes: 77 * GB,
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
      used_bytes: 23 * GB,
      expires_at: EXPIRES_AT,
      reset_day: 1,
      status: "active",
      direction: "both",
      node_ratio: 1,
    },
  ],
  traffic: { today_bytes: 4.2 * GB, month_bytes: 23 * GB },
  subscription_url: "https://pw.example.com/api/v1/subscribe/DE7k2a9x",
};

function summaryFor(variant) {
  if (variant !== "unlimited") return SUMMARY;
  return {
    ...SUMMARY,
    package: { ...SUMMARY.package, traffic_limit: null },
    usage: { ...SUMMARY.usage, remaining_bytes: null, status: "active" },
  };
}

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

async function handleApi(route, { variant = "default", trafficMode = "data" } = {}) {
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
  if (pathname === "/api/v1/me/summary") return json(route, summaryFor(variant));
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
    return json(route, {
      items: [],
      quota: { used: 0, limit: 5 },
      servers: [],
      available_servers: [],
    });
  }
  if (pathname === "/api/v1/me/chains") {
    return json(route, { items: [], quota: { used: 0, limit: 0 } });
  }
  if (pathname === "/api/v1/me/chain-templates") {
    return json(route, { items: [], quota: { used: 0, limit: 0 } });
  }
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
  variant = "default",
  deviceScaleFactor = 1,
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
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
  await page.route("**/api/v1/**", (route) =>
    handleApi(route, { variant, trafficMode }),
  );
  await page.goto(`${BASE}/me`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 20_000 });
  await page.evaluate(() => document.fonts?.ready);
  // 等环 / 迷你柱动画走完，读数与截图都落在终态。
  await page.waitForTimeout(1_000);
  return { context, page, errors };
}

async function shot(page, name, options = {}) {
  await page.screenshot({ path: `${OUT}/${name}.png`, ...options });
  screenshots.push(name);
}

async function shotElement(page, selector, name, options = {}) {
  await page.locator(selector).screenshot({ path: `${OUT}/${name}.png`, ...options });
  screenshots.push(name);
}

/* ------------------------------------------------------------------ */
/* 读数 / Metrics                                                      */
/* ------------------------------------------------------------------ */

async function readPlan(page) {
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
    const clean = (value) => (value ?? "").replace(/\s+/g, " ").trim();

    // 用元素探针把 CSS 变量解析成和 stroke 相同序列化的颜色。
    const probe = document.createElement("span");
    document.body.append(probe);
    probe.style.color = "var(--primary)";
    probe.style.backgroundColor = "var(--primary)";
    const primary = style(probe).color;
    const primaryBackground = style(probe).backgroundColor;
    probe.style.color = "var(--muted)";
    const muted = style(probe).color;
    probe.remove();

    const card = q('[data-slot="me-plan-card"]');
    const ring = q('[data-slot="me-plan-ring"]');
    const fill = q('[data-slot="me-plan-ring-fill"]');
    const track = q('[data-slot="me-plan-ring-track"]');
    const stats = q('[data-slot="me-plan-stats"]');
    const statNodes = qa('[data-slot="me-plan-stat"]');
    const values = qa('[data-slot="me-plan-stat-value"]').map((node) =>
      // 「23 GB」+「/ 100 GB」在 DOM 里是两段，统一成 demo 的 `23 GB / 100 GB`。
      clean(node.textContent).replace(/\s*\/\s*/g, " / "),
    );
    const sparkBars = qa('[data-slot="me-plan-spark-bar"]');
    const header = q('[data-slot="me-traffic-card"] [data-slot="card-header"]');
    const chart = q('[data-slot="me-traffic-chart"]');

    const fillStyle = style(fill);
    const numbers = (value) =>
      (value ?? "")
        .split(/[,\s]+/)
        .map((part) => Number.parseFloat(part))
        .filter((item) => Number.isFinite(item));

    return {
      ring: {
        rect: rect(ring),
        value: clean(q('[data-slot="me-plan-ring-value"]')?.textContent),
        label: clean(ring?.querySelector("span")?.textContent),
        aria: ring?.getAttribute("aria-label") ?? null,
        trackStroke: style(track)?.stroke ?? null,
        fillStroke: fillStyle?.stroke ?? null,
        dashArray: numbers(fillStyle?.strokeDasharray)[0] ?? null,
        dashOffset: numbers(fillStyle?.strokeDashoffset)[0] ?? null,
        primary,
        primaryBackground,
        muted,
        animation: {
          name: fillStyle?.animationName ?? null,
          duration: fillStyle?.animationDuration ?? null,
          timing: fillStyle?.animationTimingFunction ?? null,
          delay: fillStyle?.animationDelay ?? null,
        },
      },
      card: {
        rect: rect(card),
        padding: style(card)?.padding ?? null,
      },
      title: clean(q('[data-slot="me-plan-card"] [data-slot="card-title"]')?.textContent),
      badge: clean(card?.querySelector('[data-slot="badge"]')?.textContent),
      expiry: {
        text: clean(q('[data-slot="me-plan-expiry"]')?.textContent),
        days: clean(q('[data-slot="me-plan-expiry"] b')?.textContent),
      },
      stats: {
        count: statNodes.length,
        labels: qa('[data-slot="me-plan-stat-label"]').map((node) => clean(node.textContent)),
        values,
        footnotes: qa('[data-slot="me-plan-stat-foot"]')
          .map((node) => clean(node.textContent))
          .filter((text) => text.length > 0),
        borderTopWidth: style(stats)?.borderTopWidth ?? null,
        borderTopStyle: style(stats)?.borderTopStyle ?? null,
        dividerLeftWidths: statNodes.map(
          (node) => style(node)?.borderLeftWidth ?? null,
        ),
      },
      spark: {
        count: sparkBars.length,
        heights: sparkBars.map(
          (node) => Math.round(node.getBoundingClientRect().height * 10) / 10,
        ),
        backgrounds: sparkBars.map((node) => style(node)?.backgroundColor ?? null),
        empty: sparkBars.map((node) => node.dataset.empty === "true"),
        animation: {
          name: style(sparkBars[0])?.animationName ?? null,
          duration: style(sparkBars[0])?.animationDuration ?? null,
          delays: sparkBars.map((node) => style(node)?.animationDelay ?? null),
        },
      },
      traffic: {
        headerMinHeight: style(header)?.minHeight ?? null,
        headerHeight: rect(header)?.height ?? null,
        gridlines: qa('[data-slot="me-traffic-gridline"]').length,
        /** 0 基线网格线的 inline top（应为 100%）。 */
        gridlineTops: qa('[data-slot="me-traffic-gridline"]').map(
          (node) => node.style.top,
        ),
        yTicks: qa('[data-slot="me-traffic-ytick"]').map((node) =>
          clean(node.textContent),
        ),
        barRadius: style(q('[data-slot="me-traffic-bar-stack"]'))?.borderTopLeftRadius ?? null,
        chart: rect(chart),
      },
      overflow: {
        viewport: window.innerWidth,
        html: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        cardRight: card ? Math.round(card.getBoundingClientRect().right) : null,
      },
    };
  });
}

/* ------------------------------------------------------------------ */
/* 1. 1440 / 390 × 亮 / 暗                                             */
/* ------------------------------------------------------------------ */

for (const view of [
  { width: 1440, height: 1400, theme: "light" },
  { width: 1440, height: 1400, theme: "dark" },
  { width: 390, height: 844, theme: "light" },
  { width: 390, height: 844, theme: "dark" },
]) {
  const { context, page, errors } = await openMe(view);
  const metrics = await readPlan(page);
  const key = `${view.width}-${view.theme}`;
  measurements[key] = metrics;

  // 环：136px、中心 77 GB / 剩余流量。
  check(`ring-size@${key}`, { width: 136, height: 136 }, {
    width: metrics.ring.rect?.width,
    height: metrics.ring.rect?.height,
  });
  check(`ring-value@${key}`, "77 GB", metrics.ring.value);
  check(`ring-label@${key}`, "剩余流量", metrics.ring.label);
  check(`ring-aria@${key}`, "剩余流量 77 GB，共 100 GB", metrics.ring.aria);
  // 轨道 muted、进度 primary。
  check(`ring-track-muted@${key}`, metrics.ring.muted, metrics.ring.trackStroke);
  check(`ring-fill-primary@${key}`, metrics.ring.primary, metrics.ring.fillStroke);
  // 周长 2πr、77% 剩余 → offset 23%。
  checkClose(`ring-circumference@${key}`, 2 * Math.PI * 58, metrics.ring.dashArray, 0.5);
  checkClose(`ring-offset-77pct@${key}`, 2 * Math.PI * 58 * 0.23, metrics.ring.dashOffset, 0.6);
  check(
    `ring-animation@${key}`,
    {
      name: "me-plan-ring-in",
      duration: "0.7s",
      timing: "cubic-bezier(0.22, 1, 0.36, 1)",
      delay: "0.12s",
    },
    metrics.ring.animation,
  );

  // 卡片 24px 内边距；标题行 + 状态徽章。
  check(`card-padding@${key}`, "24px", metrics.card.padding);
  check(`plan-name@${key}`, "月卡·100G", metrics.title);
  check(`plan-badge@${key}`, "正常", metrics.badge);

  // 到期行：19 天后到期 + 日期 + 重置日。
  check(`expiry-days@${key}`, "19", metrics.expiry.days);
  checkTruthy(
    `expiry-suffix@${key}`,
    metrics.expiry.text.includes("天后到期"),
  );
  checkTruthy(
    `expiry-date@${key}`,
    metrics.expiry.text.includes(EXPIRY_DATE),
  );
  checkTruthy(
    `expiry-reset@${key}`,
    metrics.expiry.text.includes("每月 1 日重置"),
  );

  // 三格指标 + 上边框 + 竖分隔线。
  check(`stat-count@${key}`, 3, metrics.stats.count);
  check(
    `stat-labels@${key}`,
    ["已用额度", "今日用量", "近 7 天日均"],
    metrics.stats.labels,
  );
  check(
    `stat-values@${key}`,
    ["23 GB / 100 GB", "4.2 GB", "1.48 GB"],
    metrics.stats.values,
  );
  check(`stats-top-border@${key}`, ["1px", "solid"], [
    metrics.stats.borderTopWidth,
    metrics.stats.borderTopStyle,
  ]);
  check(`stats-dividers@${key}`, ["0px", "1px", "1px"], metrics.stats.dividerLeftWidths);

  // 三条脚注 + 迷你柱。
  check(
    `stat-footnotes@${key}`,
    ["剩余 77%", "约为日均的 2.8 倍", "7 天共 10.4 GB"],
    metrics.stats.footnotes,
  );
  check(`spark-count@${key}`, 7, metrics.spark.count);
  check(
    `spark-animation@${key}`,
    {
      name: "me-plan-spark-grow",
      duration: "0.32s",
      delays: ["0s", "0.03s", "0.06s", "0.09s", "0.12s", "0.15s", "0.18s"],
    },
    metrics.spark.animation,
  );
  const sparkHeights = metrics.spark.heights;
  checkClose(`spark-tallest@${key}`, 28, Math.max(...sparkHeights), 0.5);
  checkTruthy(
    `spark-baseline-min@${key}`,
    Math.min(...sparkHeights) >= 2,
  );
  // 末根 primary、其余 primary 55%。
  check(
    `spark-last-primary@${key}`,
    metrics.ring.primaryBackground,
    metrics.spark.backgrounds.at(-1),
  );
  const others = metrics.spark.backgrounds.slice(0, -1);
  checkTruthy(
    `spark-others-not-primary@${key}`,
    others.every((color) => color !== metrics.ring.primaryBackground),
  );
  checkTruthy(
    `spark-others-same@${key}`,
    others.every((color) => color === others[0]),
  );

  // 流量卡：头部 28px、4 条网格线（含 0 基线）、柱顶 4px 圆角。
  check(`traffic-header-min-height@${key}`, "28px", metrics.traffic.headerMinHeight);
  checkTruthy(
    `traffic-header-height@${key}`,
    metrics.traffic.headerHeight >= 28,
  );
  check(`gridline-count@${key}`, 4, metrics.traffic.gridlines);
  check(`gridline-zero-baseline@${key}`, "100%", metrics.traffic.gridlineTops[0]);
  check(
    `ytick-labels@${key}`,
    ["0", "2 GB", "4 GB", "6 GB"],
    metrics.traffic.yTicks,
  );
  check(`bar-radius@${key}`, "4px", metrics.traffic.barRadius);

  // 无横向溢出。
  check(`no-overflow@${key}`, metrics.overflow.viewport, metrics.overflow.html);
  check(`no-body-overflow@${key}`, metrics.overflow.viewport, metrics.overflow.body);
  checkTruthy(
    `card-inside-viewport@${key}`,
    metrics.overflow.cardRight <= metrics.overflow.viewport,
  );
  check(`no-page-errors@${key}`, [], errors);

  await shot(page, `me-plan-${view.width}-${view.theme}`, { fullPage: true });

  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1a. 1440 整卡 / 环特写 / 三格与脚注特写（2x 输出，便于看细节）        */
/* ------------------------------------------------------------------ */

for (const theme of ["light", "dark"]) {
  const { context, page } = await openMe({
    width: 1440,
    height: 1200,
    theme,
    deviceScaleFactor: 2,
  });
  await shotElement(page, '[data-slot="me-plan-card"]', `me-plan-card-1440-${theme}`);
  await shotElement(page, '[data-slot="me-plan-ring"]', `me-plan-ring-1440-${theme}`);
  await shotElement(page, '[data-slot="me-plan-stats"]', `me-plan-stats-1440-${theme}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1b. 英文 390：长文案仍不横向溢出                                     */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await openMe({
    width: 390,
    height: 844,
    theme: "dark",
    locale: "en",
  });
  const metrics = await readPlan(page);
  measurements["390-dark-en"] = metrics;
  check("en-ring-value@390", "77 GB", metrics.ring.value);
  check("en-no-overflow@390", metrics.overflow.viewport, metrics.overflow.html);
  check("en-no-body-overflow@390", metrics.overflow.viewport, metrics.overflow.body);
  check("en-no-page-errors@390", [], errors);
  await shot(page, "me-plan-390-dark-en", { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 2. 无采样：只有「剩余 77%」脚注，迷你柱 7 根 2px 空柱                 */
/* ------------------------------------------------------------------ */

for (const view of [
  { width: 1440, height: 1200, theme: "light" },
  { width: 1440, height: 1200, theme: "dark" },
  { width: 390, height: 844, theme: "dark" },
]) {
  const { context, page, errors } = await openMe({ ...view, trafficMode: "empty" });
  const metrics = await readPlan(page);
  const key = `empty-${view.width}-${view.theme}`;
  measurements[key] = metrics;

  check(`empty-footnotes@${key}`, ["剩余 77%"], metrics.stats.footnotes);
  check(`empty-values@${key}`, ["23 GB / 100 GB", "—", "—"], metrics.stats.values);
  check(`empty-spark-count@${key}`, 7, metrics.spark.count);
  checkTruthy(`empty-spark-all-empty@${key}`, metrics.spark.empty.every(Boolean));
  check(
    `empty-spark-height@${key}`,
    Array.from({ length: 7 }, () => 2),
    metrics.spark.heights,
  );
  checkTruthy(
    `empty-spark-muted@${key}`,
    metrics.spark.backgrounds.every(
      (color) => color !== metrics.ring.primaryBackground,
    ),
  );
  check(`empty-no-overflow@${key}`, metrics.overflow.viewport, metrics.overflow.html);
  check(`empty-no-page-errors@${key}`, [], errors);
  await shot(page, `me-plan-empty-${view.width}-${view.theme}`, { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 3. 不限量：满环、中心「不限」、没有「剩余 %」脚注                     */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await openMe({
    width: 1440,
    height: 1200,
    theme: "dark",
    variant: "unlimited",
  });
  const metrics = await readPlan(page);
  measurements.unlimited = metrics;
  check("unlimited-ring-value", "不限", metrics.ring.value);
  checkClose("unlimited-ring-full", 0, metrics.ring.dashOffset, 0.5);
  check("unlimited-footnotes", ["约为日均的 2.8 倍", "7 天共 10.4 GB"], metrics.stats.footnotes);
  check("unlimited-no-page-errors", [], errors);
  await shot(page, "me-plan-unlimited-1440-dark", { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 4. reduced-motion：环与迷你柱都不做动画，终态仍是 77%                 */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await openMe({
    width: 1440,
    height: 1200,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const metrics = await readPlan(page);
  measurements.reducedMotion = metrics;
  check("reduced-motion-ring-animation", "none", metrics.ring.animation.name);
  check("reduced-motion-spark-animation", "none", metrics.spark.animation.name);
  checkClose(
    "reduced-motion-ring-terminal",
    2 * Math.PI * 58 * 0.23,
    metrics.ring.dashOffset,
    0.6,
  );
  check("reduced-motion-no-page-errors", [], errors);
  await shot(page, "me-plan-reduced-motion-1440-dark", { fullPage: true });
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 5. demo 对照截图                                                    */
/* ------------------------------------------------------------------ */

if (existsSync(DEMO)) {
  try {
    for (const theme of ["light", "dark"]) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
        colorScheme: theme,
      });
      const page = await context.newPage();
      await page.goto(
        `${pathToFileURL(DEMO).href}?bare=1&page=overview&theme=${theme}`,
        { waitUntil: "load" },
      );
      await page.waitForTimeout(1_200);
      await page.locator("#view-overview .card").first().screenshot({
        path: `${OUT}/demo-plan-card-1440-${theme}.png`,
        animations: "disabled",
      });
      screenshots.push(`demo-plan-card-1440-${theme}`);
      await page.locator("#view-overview .ring").screenshot({
        path: `${OUT}/demo-plan-ring-1440-${theme}.png`,
        animations: "disabled",
      });
      screenshots.push(`demo-plan-ring-1440-${theme}`);
      measurements[`demo-${theme}`] = await page.evaluate(() => {
        const q = (selector) => document.querySelector(selector);
        const style = (element) => (element ? getComputedStyle(element) : null);
        const rect = (element) => {
          const box = element.getBoundingClientRect();
          return { width: Math.round(box.width), height: Math.round(box.height) };
        };
        const card = q("#view-overview .card");
        const ring = q("#view-overview .ring");
        const stats = q("#view-overview .stats");
        return {
          card: { padding: style(card)?.padding, rect: rect(card) },
          ring: rect(ring),
          stats: {
            count: document.querySelectorAll("#view-overview .stat").length,
            borderTop: style(stats)?.borderTopWidth,
            dividers: [...document.querySelectorAll("#view-overview .stat")].map(
              (node) => style(node)?.borderLeftWidth,
            ),
          },
          spark: {
            count: document.querySelectorAll("#view-overview .spark i").length,
            lastBackground: style(
              [...document.querySelectorAll("#view-overview .spark i")].at(-1),
            )?.backgroundColor,
          },
        };
      });
      await context.close();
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
  expires_at: EXPIRES_AT,
  expires_date: EXPIRY_DATE,
  checks,
  screenshots,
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
