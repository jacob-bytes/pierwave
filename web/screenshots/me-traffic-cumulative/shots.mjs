// 用户门户本轮验收：上行实色浅填充、近 7 天累计曲线、套餐两栏底部对齐、
// 最近事件 50 条卡内滚动。
//
// 前置：`cd web && npm run build`（脚本自己起 dist 静态服务器，mock `/api/v1/**`；
// 不需要主控、数据库或登录态）。
// 用法：`node web/screenshots/me-traffic-cumulative/shots.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH。
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(process.env.OUT_DIR ?? HERE);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  const npxRoot = path.join(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        path.join(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const mod = await import(pathToFileURL(candidate).href);
      if (mod.chromium) return mod.chromium;
    } catch {
      /* try next */
    }
  }
  const mod = await import("playwright");
  return mod.chromium;
}

/* ------------------------------------------------------------------ */
/* 静态服务器                                                          */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = path.resolve(DIST, relative);
    if (!file.startsWith(DIST)) throw new Error("path escape");
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = path.join(DIST, "index.html");
      info = await stat(file).catch(() => null);
    }
    if (info === null) throw new Error("missing dist");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const PLAN_LIMIT = 50 * GB;
const PLAN_USED = 24.7 * GB;
const TODAY_BYTES = 3.4 * GB;
const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];
const EMPTY_7D = TRAFFIC_7D.map((day) => ({
  date: day.date,
  weighted: 0,
  downlink: 0,
  uplink: 0,
}));
const TRAFFIC_TOTAL = TRAFFIC_7D.reduce(
  (total, day) => total + day.downlink + day.uplink,
  0,
);

function packageInstance(overrides = {}) {
  return {
    id: "pkg-instance-1",
    package_id: "pkg-1",
    package_name: "轻量 · 50G",
    quota_override: null,
    quota_bytes: PLAN_LIMIT,
    used_bytes: PLAN_USED,
    status: "active",
    direction: "both",
    expires_at: NOW + 26 * 86400,
    reset_day: 12,
    node_ratio: 1,
    ...overrides,
  };
}

const ACTIVE_PACKAGE = packageInstance();
const HISTORY_PACKAGES = [
  packageInstance({
    id: "pkg-instance-0",
    package_id: "pkg-0",
    package_name: "试用 · 10G",
    quota_bytes: 10 * GB,
    used_bytes: 9.82 * GB,
    status: "expired",
    expires_at: NOW - 32 * 86400,
    reset_day: null,
  }),
  packageInstance({
    id: "pkg-instance-00",
    package_id: "pkg-00",
    package_name: "活动 · 20G",
    quota_bytes: 20 * GB,
    used_bytes: 20 * GB,
    status: "expired",
    expires_at: NOW - 70 * 86400,
    reset_day: 1,
  }),
];

function meSummary({ empty = false } = {}) {
  const used = empty ? 0 : PLAN_USED;
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: used,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: empty
      ? null
      : {
          name: "轻量 · 50G",
          traffic_limit: PLAN_LIMIT,
          expires_at: NOW + 26 * 86400,
        },
    usage: {
      used_bytes: used,
      remaining_bytes: empty ? null : PLAN_LIMIT - used,
      days_left: empty ? null : 26,
      status: empty ? "none" : "active",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: [],
    packages: empty ? [] : [ACTIVE_PACKAGE, ...HISTORY_PACKAGES],
    traffic: {
      today_bytes: empty ? 0 : TODAY_BYTES,
      month_bytes: empty ? 0 : 31.2 * GB,
    },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const EVENTS = {
  items: Array.from({ length: 50 }, (_, index) => {
    const removed = index % 2 === 0;
    return {
      id: `ev-${index + 1}`,
      kind: removed ? "removed" : "restored",
      user_id: "u-kenji",
      username: "kenji",
      server_id: `srv-${(index % 3) + 1}`,
      server_name: ["香港-01", "东京-02", "新加坡-03"][index % 3],
      reason: removed
        ? ["exhausted", "expired", "disabled"][index % 3]
        : "recovered",
      message: removed ? "套餐额度用尽，已断流" : "套餐恢复可用",
      created_at: NOW - index * 1800,
    };
  }),
};

const SESSIONS = {
  items: [
    {
      id: "sess-current",
      user_id: "u-kenji",
      user_agent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0 Safari/537.36",
      ip: "203.0.113.24",
      created_at: NOW - 3 * 3600,
      last_seen_at: NOW - 60,
      expires_at: NOW + 7 * 86400,
      current: true,
    },
  ],
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

const observed = { eventsPath: null, eventsLimit: null };

async function mockApi(page, { empty = false } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: "kenji",
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.3",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary({ empty }));
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: empty ? EMPTY_7D : TRAFFIC_7D });
    }
    if (p === "/api/v1/me/events") {
      observed.eventsPath = p;
      observed.eventsLimit = url.searchParams.get("limit");
      return json(route, empty ? { items: [] } : EVENTS);
    }
    if (p === "/api/v1/sessions") return json(route, SESSIONS);
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.3",
          latest: null,
          update_available: false,
          release_url: null,
          released_at: null,
          checked_at: NOW,
          error: null,
        },
        agents: { current_protocol: 1, min_supported: 1, versions: [] },
      });
    }
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与度量                                                        */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--disable-gpu"],
});

const report = {
  base: BASE,
  dist: path.relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  fixtures: {
    trafficTotal: TRAFFIC_TOTAL,
    events: EVENTS.items.length,
    requestedEventsLimit: null,
    eventsPath: null,
  },
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({ width = 1440, height = 1000, theme = "dark", empty = false } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", "zh-CN");
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, { empty });
  return { context, page, errors };
}

async function settle(page, selector) {
  await page.waitForSelector(selector, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

async function shot(page, file) {
  await page.screenshot({
    path: path.join(OUT, file),
    animations: "disabled",
  });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({
    path: path.join(OUT, file),
    animations: "disabled",
  });
  report.screenshots.push(file);
}

async function overviewMetrics(page) {
  return page.evaluate(() => {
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
    const style = (element) => (element ? getComputedStyle(element) : null);
    const downs = [...document.querySelectorAll('[data-slot="me-traffic-bar-down"]')];
    const ups = [...document.querySelectorAll('[data-slot="me-traffic-bar-up"]')];
    const legend = [...document.querySelectorAll('[data-slot="me-traffic-legend"] i')];
    const line = document.querySelector('[data-slot="me-traffic-cumulative-line"]');
    const svg = document.querySelector('[data-slot="me-traffic-cumulative"]');
    const dots = [...document.querySelectorAll('[data-slot="me-traffic-cumulative-dot"]')];
    const ticks = [...document.querySelectorAll('[data-slot="me-traffic-cumulative-tick"]')];
    const total = document.querySelector('[data-slot="me-traffic-total"]');
    const card = document.querySelector('[data-slot="me-traffic-card"]');
    const main = document.getElementById("main-content");
    const gradientElements = [...(card?.querySelectorAll("*") ?? [])].filter(
      (element) => /gradient/i.test(style(element).backgroundImage),
    );
    const visibleText = (root) => (root?.innerText ?? "").replace(/\s+/g, " ").trim();

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      card: rect(card),
      total: {
        text: total?.textContent ?? null,
        title: total?.getAttribute("title") ?? null,
      },
      bars: downs.map((down, index) => ({
        down: {
          backgroundImage: style(down).backgroundImage,
          backgroundColor: style(down).backgroundColor,
        },
        up: {
          backgroundImage: style(ups[index]).backgroundImage,
          backgroundColor: style(ups[index]).backgroundColor,
        },
        rect: rect(ups[index]?.parentElement),
      })),
      legend: legend.map((element) => ({
        backgroundImage: style(element).backgroundImage,
        backgroundColor: style(element).backgroundColor,
      })),
      gradientElements: gradientElements.length,
      cumulative: {
        exists: Boolean(svg),
        pathLength: line?.getAttribute("d")?.length ?? 0,
        endY: line?.getAttribute("d")?.match(/([-\d.]+) ([-\d.]+)$/)?.slice(1) ?? null,
        dots: dots.map((dot) => ({
          cumulative: Number(dot.getAttribute("data-cumulative")),
          top: dot.style.top,
          left: dot.style.left,
        })),
        ticks: ticks.map((tick) => ({
          text: tick.textContent,
          top: style(tick).top,
        })),
        axisCount: ticks.length,
        totalText: ticks.at(-1)?.textContent ?? null,
      },
      emptyBars: document.querySelectorAll('[data-slot="me-traffic-bar-empty"]').length,
      visibleText: visibleText(card),
    };
  });
}

async function packagesMetrics(page) {
  return page.evaluate(() => {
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
    const main = document.getElementById("main-content");
    const grid = document.querySelector('[data-slot="me-packages-grid"]');
    const left = grid?.children?.[0] ?? null;
    const rightColumn = grid?.children?.[1] ?? null;
    const scroll = document.querySelector('[data-slot="me-events-scroll"]');
    const card = scroll?.closest('[data-slot="card"]') ?? null;
    const header = card?.querySelector('[data-slot="card-header"]');
    const count = header?.querySelector('[data-slot="card-action"]')?.textContent ?? null;
    const style = scroll ? getComputedStyle(scroll) : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      grid: rect(grid),
      left: rect(left),
      leftColumn: rect(rightColumn),
      card: rect(card),
      cardPosition: card ? getComputedStyle(card).position : null,
      cardHeight: card?.getBoundingClientRect().height ?? null,
      cardParentHeight: rightColumn?.getBoundingClientRect().height ?? null,
      bottomDelta:
        left && card
          ? Math.abs(left.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom)
          : null,
      count,
      scroll: scroll
        ? {
            clientHeight: scroll.clientHeight,
            scrollHeight: scroll.scrollHeight,
            clientWidth: scroll.clientWidth,
            scrollWidth: scroll.scrollWidth,
            overflowY: style.overflowY,
            overflowX: style.overflowX,
            scrollbarWidth: style.scrollbarWidth,
            canScroll: scroll.scrollHeight > scroll.clientHeight + 1,
          }
        : null,
      eventRows: document.querySelectorAll('[data-slot="event-timeline"] > li').length,
      innerScrollbars: [...document.querySelectorAll("*")].filter((element) => {
        const computed = getComputedStyle(element);
        return computed.overflowY === "auto" && element.scrollHeight > element.clientHeight + 1;
      }).length,
    };
  });
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runOverview({ width, height, theme, empty = false }) {
  const label = `overview-${width}-${theme}${empty ? "-empty" : ""}`;
  const { context, page, errors } = await newPage({ width, height, theme, empty });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page, '[data-slot="me-traffic-card"]');
    const metrics = await overviewMetrics(page);
    report.metrics[label] = metrics;

    if (!empty) {
      const total = metrics.bars.length > 0 ? metrics.bars[0] : null;
      check(
        `${label}: 上行柱是实色浅填充，不再是渐变/斜纹`,
        total !== null &&
          total.up.backgroundImage === "none" &&
          total.up.backgroundColor !== total.down.backgroundColor,
        JSON.stringify({ up: total?.up, down: total?.down }),
      );
      check(
        `${label}: 图例样本与柱子同色`,
        metrics.legend.length === 2 &&
          metrics.legend[1].backgroundImage === "none" &&
          metrics.legend[1].backgroundColor === total.up.backgroundColor &&
          metrics.legend[0].backgroundColor === total.down.backgroundColor,
        JSON.stringify(metrics.legend),
      );
      check(
        `${label}: 图表里没有斜纹 / 渐变填充`,
        metrics.gradientElements === 0,
        String(metrics.gradientElements),
      );
      check(
        `${label}: 累计曲线存在，终点 = 7 天总量`,
        metrics.cumulative.exists &&
          metrics.cumulative.pathLength > 0 &&
          metrics.cumulative.dots.length === 7 &&
          metrics.cumulative.dots.at(-1).cumulative === TRAFFIC_TOTAL &&
          metrics.cumulative.dots.at(-1).top === "0%",
        JSON.stringify(metrics.cumulative),
      );
      check(
        `${label}: 右轴 3 个刻度（0 / 中点 / 总量）`,
        metrics.cumulative.axisCount === 3 &&
          metrics.cumulative.ticks[0].text === "0" &&
          /10\.7 GB/.test(metrics.cumulative.ticks[1].text) &&
          /21\.4 GB/.test(metrics.cumulative.ticks[2].text),
        JSON.stringify(metrics.cumulative.ticks),
      );
      check(
        `${label}: chip 总量与累计终点一致`,
        /21\.4\s?GB/.test(metrics.total.text ?? ""),
        String(metrics.total.text),
      );
    } else {
      check(
        `${label}: 空数据不画累计线 / 右轴`,
        metrics.cumulative.exists === false &&
          metrics.cumulative.axisCount === 0 &&
          metrics.emptyBars === 7,
        JSON.stringify({
          cumulative: metrics.cumulative,
          emptyBars: metrics.emptyBars,
        }),
      );
    }

    check(
      `${label}: 文档 / 内容区无横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );

    await shot(page, `${label}.png`);
    await shotLocator(
      page.locator('[data-slot="me-traffic-card"]'),
      `traffic-card-${width}-${theme}${empty ? "-empty" : ""}.png`,
    );

    if (!empty) {
      // 悬停累计值最高的那天（11/28），tooltip 必须多出「累计」一项。
      await page.locator('[data-slot="me-traffic-bar"]').nth(4).hover();
      await page.waitForSelector('[data-slot="me-traffic-tooltip"]', {
        timeout: 3_000,
      });
      const tooltip = (
        await page.locator('[data-slot="me-traffic-tooltip"]').innerText()
      ).replace(/\s+/g, " ");
      report.metrics[`${label}-tooltip`] = tooltip;
      check(
        `${label}: tooltip 增加「累计」且数值正确`,
        tooltip.includes("累计") && tooltip.includes("16.7 GB"),
        tooltip,
      );
      const tooltipBox = await page
        .locator('[data-slot="me-traffic-tooltip"]')
        .boundingBox();
      check(
        `${label}: tooltip 完整落在视口内`,
        tooltipBox !== null &&
          tooltipBox.x >= 0 &&
          tooltipBox.y >= 0 &&
          tooltipBox.x + tooltipBox.width <= width + 1 &&
          tooltipBox.y + tooltipBox.height <= height + 1,
        JSON.stringify(tooltipBox),
      );
      await shot(page, `tooltip-${width}-${theme}.png`);
      await shotLocator(
        page.locator('[data-slot="me-traffic-tooltip"]'),
        `tooltip-only-${width}-${theme}.png`,
      );
    }
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

async function runPackages({ width, height, theme }) {
  const label = `packages-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await page.goto(`${BASE}/me/packages`, { waitUntil: "networkidle" });
    await settle(page, '[data-slot="me-packages-grid"]');
    const metrics = await packagesMetrics(page);
    report.metrics[label] = metrics;
    report.fixtures.requestedEventsLimit = observed.eventsLimit;
    report.fixtures.eventsPath = observed.eventsPath;

    check(
      `${label}: 事件来源是 GET /api/v1/me/events 且 limit=50`,
      observed.eventsPath === "/api/v1/me/events" &&
        observed.eventsLimit === "50",
      JSON.stringify(observed),
    );
    check(
      `${label}: 卡头显示「最近 N 条」`,
      (metrics.count ?? "").includes("最近 50 条"),
      String(metrics.count),
    );
    check(
      `${label}: 两张卡底部对齐（差 ≤1px）`,
      width === 390
        ? metrics.cardPosition !== "absolute"
        : metrics.bottomDelta !== null && metrics.bottomDelta <= 1,
      JSON.stringify({
        bottomDelta: metrics.bottomDelta,
        position: metrics.cardPosition,
      }),
    );

    if (width === 1440) {
      check(
        `${label}: 右卡高度由左栏决定，事件列表在卡内滚动`,
        metrics.cardPosition === "absolute" &&
          metrics.scroll !== null &&
          metrics.scroll.canScroll &&
          metrics.scroll.scrollHeight > metrics.scroll.clientHeight + 1 &&
          metrics.scroll.overflowY === "auto" &&
          metrics.eventRows === 50,
        JSON.stringify({
          position: metrics.cardPosition,
          scroll: metrics.scroll,
          rows: metrics.eventRows,
        }),
      );
      check(
        `${label}: 卡内只有一条竖向滚动条，没有横向溢出`,
        metrics.innerScrollbars === 1 &&
          metrics.scroll.scrollWidth <= metrics.scroll.clientWidth + 1 &&
          metrics.scroll.overflowX === "hidden",
        JSON.stringify(metrics.scroll),
      );
      check(
        `${label}: 卡片没有把两栏撑高`,
        metrics.card.height <= (metrics.left?.height ?? 0) + 1,
        JSON.stringify({ card: metrics.card.height, left: metrics.left?.height }),
      );
    } else {
      check(
        `${label}: 390 单列取消卡内滚动（自然高度）`,
        metrics.cardPosition !== "absolute" &&
          metrics.scroll !== null &&
          !metrics.scroll.canScroll &&
          metrics.scroll.overflowY === "auto" &&
          metrics.eventRows === 50,
        JSON.stringify({ scroll: metrics.scroll, rows: metrics.eventRows }),
      );
    }

    check(
      `${label}: 文档 / 内容区无横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );

    await shot(page, `${label}.png`);
    if (width === 390) {
      // 390 单列是自然高度（50 条事件 ≈ 2900px），滚动的是页面主容器。
      // 再截一张滚到底的首屏，证明列表没有被卡内滚动截断。
      await page.evaluate(() => {
        const main = document.getElementById("main-content");
        if (main) main.scrollTop = main.scrollHeight;
      });
      await page.waitForTimeout(250);
      await shot(page, `packages-390-${theme}-bottom.png`);
    } else {
      await shotLocator(
        page.locator('[data-slot="me-packages-grid"]'),
        `packages-grid-${width}-${theme}.png`,
      );
    }
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

try {
  for (const width of [1440, 390]) {
    const height = width === 390 ? 844 : 1000;
    for (const theme of ["dark", "light"]) {
      await runOverview({ width, height, theme });
      await runPackages({ width, height, theme });
    }
  }
  for (const width of [1440, 390]) {
    await runOverview({
      width,
      height: width === 390 ? 844 : 1000,
      theme: "dark",
      empty: true,
    });
  }
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);
report.fixtures.requestedEventsLimit = observed.eventsLimit;
report.fixtures.eventsPath = observed.eventsPath;

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 近 7 天累计曲线 / 套餐两栏 / 最近事件

**中文**：用户门户本轮验收截图与读数。累计曲线按天累加 \`down + up\`，右轴
0 / 中点 / 总量；上行改为 \`primary/30\` 实色浅填充；套餐两栏底部对齐，
最近事件取 50 条并在卡内滚动。

- \`overview-{1440,390}-{dark,light}.png\`：概览整页；
- \`traffic-card-{1440,390}-{dark,light}.png\`：流量卡近景（新上行色 + 累计线）；
- \`tooltip-{1440,390}-{dark,light}.png\` / \`tooltip-only-*.png\`：悬停 tooltip
  （多出「累计」一行）；
- \`overview-{1440,390}-dark-empty.png\` / \`traffic-card-*-empty.png\`：空数据
  不画累计线；
- \`packages-{1440,390}-{dark,light}.png\`：套餐页首屏；
- \`packages-grid-1440-{dark,light}.png\`：两栏卡片近景（底部对齐、事件卡内滚动）；
- \`packages-390-{dark,light}-bottom.png\`：390 单列滚到底（自然高度、无卡内滚动）。

**English**: Acceptance screenshots and readings for this member-portal pass.
The cumulative line sums \`down + up\` per day with a 0 / mid / total right
axis; upload bars are now a solid \`primary/30\` fill; the package columns
share a bottom edge, and the 50 recent events scroll inside the right card.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  for (const item of failures) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
