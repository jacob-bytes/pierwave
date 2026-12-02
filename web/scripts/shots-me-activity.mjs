/**
 * 「订阅动态」与「登录记录」两张卡的截图 + 运行时验收。
 *
 * 覆盖 / Covers:
 * - 有记录：订阅动态 8 条（首屏约 5 行，卡内限高滚动）、登录记录 10 条；
 *   1440 / 390、亮 / 暗，另跑一遍 390 英文；
 * - 新客户端 / 新 IP 标记：只有一个 `true` 行出现标记，`1` 这类非布尔值不点亮；
 * - 时间：行内相对时间、`title` 绝对时间（UTC+8）与 `<time datetime>` 三者一致；
 * - 浏览器 / OS 缺失显示 `—`，IP 缺失显示 `—`；
 * - 空态「还没有拉取记录」/「暂无登录记录」；错误态带重试；
 * - 接口调用：`/api/v1/me/subscription/fetches?limit=50` 与
 *   `/api/v1/me/login-history?limit=50`；
 * - 1440 / 390 全程无横向溢出、无未预期 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-activity.mjs`
 *
 * 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-activity"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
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
const USERNAME = "kenji";

/**
 * 8 条订阅拉取记录：第 1 条是新客户端（clash），第 7 条是另一条 clash 的
 * 老记录；第 5 条故意用数字 `1` 冒充 `is_new_client`，验证标记只认布尔 true。
 */
const FETCH_ROWS = [
  { id: "f-1", client: "clash", ip: "203.0.113.24", ago: 90, isNew: true },
  { id: "f-2", client: "singbox", ip: "198.51.100.7", ago: 35 * 60, isNew: false },
  { id: "f-3", client: "v2rayn", ip: "192.0.2.44", ago: 2 * 3600, isNew: false },
  { id: "f-4", client: "shadowrocket", ip: "198.51.100.23", ago: 5 * 3600, isNew: false },
  { id: "f-5", client: "browser", ip: "192.0.2.90", ago: 9 * 3600, isNew: 1 },
  { id: "f-6", client: "other", ip: null, ago: 26 * 3600, isNew: false },
  { id: "f-7", client: "clash", ip: "203.0.113.77", ago: 3 * 86400, isNew: false },
  { id: "f-8", client: "browser", ip: "198.51.100.99", ago: 9 * 86400, isNew: false },
];
const FETCH_MANY = {
  last_fetched_at: NOW - FETCH_ROWS[0].ago,
  items: FETCH_ROWS.map((row) => ({
    id: row.id,
    fetched_at: NOW - row.ago,
    ip: row.ip,
    client: row.client,
    target: row.client === "clash" ? "clash" : row.client,
    is_new_client: row.isNew,
  })),
};
const FETCH_EMPTY = { last_fetched_at: null, items: [] };

/** 12 条登录记录，页面只取最近 10 条；第 1 条为新 IP，第 3 条用数字 1 冒充。 */
const HISTORY_ROWS = [
  { id: "l-1", browser: "Chrome", os: "macOS", ip: "203.0.113.24", ago: 8 * 60, isNew: true },
  { id: "l-2", browser: "Safari", os: "iOS", ip: "198.51.100.7", ago: 2 * 3600, isNew: false },
  { id: "l-3", browser: "Firefox", os: "Linux", ip: "192.0.2.44", ago: 6 * 3600, isNew: 1 },
  { id: "l-4", browser: "Edge", os: "Windows", ip: "203.0.113.77", ago: 12 * 3600, isNew: false },
  { id: "l-5", browser: null, os: null, ip: null, ago: 20 * 3600, isNew: false },
  { id: "l-6", browser: "Chrome", os: "Android", ip: "198.51.100.23", ago: 30 * 3600, isNew: false },
  { id: "l-7", browser: "Safari", os: "macOS", ip: "203.0.113.140", ago: 2 * 86400, isNew: false },
  { id: "l-8", browser: "Chrome", os: "Windows", ip: "192.0.2.201", ago: 4 * 86400, isNew: false },
  { id: "l-9", browser: "curl", os: "Linux", ip: "198.51.100.99", ago: 6 * 86400, isNew: false },
  { id: "l-10", browser: "Chrome", os: "macOS", ip: "203.0.113.24", ago: 8 * 86400, isNew: false },
  { id: "l-11", browser: "Opera", os: "Windows", ip: "192.0.2.90", ago: 12 * 86400, isNew: false },
  { id: "l-12", browser: "Safari", os: "iOS", ip: "198.51.100.7", ago: 20 * 86400, isNew: false },
];
const HISTORY_MANY = {
  items: HISTORY_ROWS.map((row) => ({
    id: row.id,
    at: NOW - row.ago,
    ip: row.ip,
    user_agent: row.browser ? `${row.browser} on ${row.os}` : null,
    browser: row.browser,
    os: row.os,
    is_new_ip: row.isNew,
  })),
};
const HISTORY_EMPTY = { items: [] };

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: PLAN_USED,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: PLAN_LIMIT,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: PLAN_USED,
      remaining_bytes: PLAN_LIMIT - PLAN_USED,
      days_left: 26,
      status: "active",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: [],
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: PLAN_LIMIT,
        used_bytes: PLAN_USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

const SESSION_ROWS = [
  { id: "ses-current", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15", ip: "203.0.113.24", created: 6 * 3600, seen: 20, current: true },
  { id: "ses-win", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", ip: "198.51.100.7", created: 2 * 86400, seen: 35 * 60, current: false },
];

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * mock 用户端接口。`activity` / `history` 决定各自是 many / empty / error。
 * 返回的 `calls` 记录两个新接口的真实请求 URL，用来断言 limit=50。
 */
async function mockApi(page, { activity, history, serverError }) {
  const calls = { fetches: [], history: [] };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    if (p === "/api/v1/me/subscription/fetches") {
      calls.fetches.push(url.pathname + url.search);
      if (activity === "error") {
        return json(route, { error: serverError }, 500);
      }
      return json(route, activity === "empty" ? FETCH_EMPTY : FETCH_MANY);
    }
    if (p === "/api/v1/me/login-history") {
      calls.history.push(url.pathname + url.search);
      if (history === "error") {
        return json(route, { error: serverError }, 500);
      }
      return json(route, history === "empty" ? HISTORY_EMPTY : HISTORY_MANY);
    }
    if (p === "/api/v1/sessions") {
      return json(route, {
        items: SESSION_ROWS.map((row) => ({
          id: row.id,
          user_id: "u-kenji",
          user_agent: row.ua,
          ip: row.ip,
          created_at: NOW - row.created,
          last_seen_at: NOW - row.seen,
          expires_at: NOW + 7 * 86400,
          current: row.current,
        })),
      });
    }
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: USERNAME,
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.4",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.4",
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
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    // 其余用户端接口用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
  return calls;
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    activityTitle: "订阅动态",
    activityEmpty: "还没有拉取记录",
    activityError: "订阅动态加载失败",
    historyTitle: "登录设备与记录",
    historyEmpty: "暂无登录记录",
    historyError: "登录记录加载失败",
    newClient: "新客户端",
    newClientTitle: "第一次从这个客户端拉取",
    newIp: "新 IP",
    newIpTitle: "第一次从这个 IP 登录",
    lastFetchedPrefix: "最近拉取",
    retry: "重试",
    serverError: "无法连接数据库，请稍后重试",
  },
  en: {
    activityTitle: "Subscription activity",
    activityEmpty: "No fetch records yet",
    activityError: "Could not load subscription activity",
    historyTitle: "Sign-in devices & history",
    historyEmpty: "No sign-in history yet",
    historyError: "Could not load sign-in history",
    newClient: "New client",
    newClientTitle: "First fetch from this client",
    newIp: "New IP",
    newIpTitle: "First sign-in from this IP",
    lastFetchedPrefix: "Last fetch",
    retry: "Retry",
    serverError: "The database is unreachable. Please try again later.",
  },
};

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const report = {
  base: BASE,
  dist: path.relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
}

/* ------------------------------------------------------------------ */
/* 浏览器                                                              */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: HEADLESS,
  args: ["--disable-gpu"],
});

async function newPage({ width, height, theme, locale }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  return { context, page, pageErrors, consoleErrors };
}

const ACTIVITY_CARD = '[data-slot="me-subscription-activity-card"]';
const ACTIVITY_LIST = '[data-slot="me-subscription-activity-scroll"]';
const ACTIVITY_ROW = '[data-slot="me-subscription-fetch-row"]';
const HISTORY_CARD = '[data-slot="me-login-card"]';
const HISTORY_LIST = '[data-slot="me-login-history-scroll"]';
const HISTORY_ROW = '[data-slot="me-login-history-row"]';

async function settle(page, { card, list, row, mode, expected }) {
  await page.waitForSelector(card, { timeout: 10_000 });
  if (mode === "empty") {
    await page.waitForSelector(`${card} [data-slot="empty-state"]`, {
      timeout: 10_000,
    });
  } else if (mode === "error") {
    await page.waitForSelector(`${card} [data-slot="list-error"]`, {
      timeout: 10_000,
    });
  } else {
    await page.waitForSelector(list, { timeout: 10_000 });
    await page.waitForFunction(
      ({ row, expected }) =>
        document.querySelectorAll(row).length === expected,
      { row, expected },
      { timeout: 10_000 },
    );
  }
  await page.waitForTimeout(300);
}

async function pageSize(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      theme: document.documentElement.dataset.theme ?? null,
      dark: document.documentElement.classList.contains("dark"),
    };
  });
}

async function listGeometry(list) {
  return list.evaluate((el) => {
    const style = getComputedStyle(el);
    const rows = el.querySelectorAll(
      '[data-slot="me-subscription-fetch-row"], [data-slot="me-login-history-row"]',
    );
    const last = rows[rows.length - 1] ?? null;
    const rect = el.getBoundingClientRect();
    const lastRect = last?.getBoundingClientRect() ?? null;
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      rectHeight: rect.height,
      rectTop: rect.top,
      rectBottom: rect.bottom,
      maxHeight: style.maxHeight,
      overflowY: style.overflowY,
      scrollbarWidth: style.scrollbarWidth,
      tabIndex: el.getAttribute("tabindex"),
      rows: rows.length,
      lastText: last ? last.innerText.replace(/\s+/g, " ").trim() : null,
      lastRect: lastRect
        ? { top: lastRect.top, bottom: lastRect.bottom }
        : null,
    };
  });
}

async function rowTimes(page, slot) {
  return page.locator(`[data-slot="${slot}"]`).evaluateAll((nodes) =>
    nodes.map((node) => ({
      text: (node.textContent ?? "").trim(),
      title: node.getAttribute("title") ?? "",
      dateTime: node.getAttribute("datetime") ?? "",
    })),
  );
}

async function screenshot(page, file, locator) {
  if (locator) {
    await locator.screenshot({ path: path.join(OUT, file) });
  } else {
    await page.screenshot({ path: path.join(OUT, file) });
  }
  report.screenshots.push(file);
}

const ABSOLUTE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/* ------------------------------------------------------------------ */
/* 有记录：订阅动态                                                     */
/* ------------------------------------------------------------------ */

async function runActivity({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const label = `${locale} ${width}x${height} ${theme} (activity many)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, { activity: "many", history: "many" });
  const metrics = {};
  const cap = 320;

  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await settle(page, {
      card: ACTIVITY_CARD,
      list: ACTIVITY_LIST,
      row: ACTIVITY_ROW,
      mode: "many",
      expected: FETCH_ROWS.length,
    });

    const card = page.locator(ACTIVITY_CARD);
    const list = page.locator(ACTIVITY_LIST);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const size = await pageSize(page);
    const cardBox = await card.boundingBox();
    const geom = await listGeometry(list);
    const header = card.locator('[data-slot="card-header"]');
    const headerBox = await header.boundingBox();
    const times = await rowTimes(page, "me-subscription-fetch-time");
    metrics.size = size;
    metrics.card = cardBox;
    metrics.header = headerBox;
    metrics.list = geom;
    metrics.times = times;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    check(`${label}: card title`, (await card.innerText()).includes(copy.activityTitle), "");
    check(`${label}: fetch endpoint called once with limit=50`, calls.fetches.length === 1 && calls.fetches[0].endsWith("/api/v1/me/subscription/fetches?limit=50"), JSON.stringify(calls.fetches));
    check(`${label}: 8 fetch rows`, geom.rows === FETCH_ROWS.length, String(geom.rows));

    const headerText = (await header.innerText()).replace(/\s+/g, " ").trim();
    const lastFetch = card.locator('[data-slot="me-subscription-activity-last-fetch"]');
    const lastFetchTitle = await lastFetch.getAttribute("title");
    metrics.lastFetch = { text: headerText, title: lastFetchTitle };
    check(`${label}: header shows the last fetch time`, headerText.includes(copy.lastFetchedPrefix), headerText);
    check(`${label}: last fetch title is absolute time`, ABSOLUTE_RE.test(lastFetchTitle ?? ""), String(lastFetchTitle));

    check(`${label}: every row time is relative (+ absolute title)`, times.length === FETCH_ROWS.length && times.every((item) => item.text.length > 0 && ABSOLUTE_RE.test(item.title) && item.dateTime.endsWith("Z")), JSON.stringify(times));
    check(`${label}: "new client" badge appears exactly once`, (await page.locator('[data-slot="me-subscription-fetch-new-client"]').count()) === 1, String(await page.locator('[data-slot="me-subscription-fetch-new-client"]').count()));
    const newClientBadge = page.locator('[data-slot="me-subscription-fetch-new-client"]');
    check(`${label}: new-client badge copy`, (await newClientBadge.innerText()).trim() === copy.newClient, await newClientBadge.innerText());
    check(`${label}: new-client badge explains itself in title`, (await newClientBadge.getAttribute("title")) === copy.newClientTitle, String(await newClientBadge.getAttribute("title")));
    check(`${label}: the numeric 1 is not treated as a new client`, (await page.locator('[data-slot="me-subscription-fetch-row"][data-new-client="true"]').count()) === 1, String(await page.locator('[data-slot="me-subscription-fetch-row"][data-new-client="true"]').count()));

    check(`${label}: list is capped at ${cap}px`, geom.rectHeight <= cap + 1 && geom.rectHeight >= cap - 8, JSON.stringify({ rectHeight: geom.rectHeight, maxHeight: geom.maxHeight }));
    check(`${label}: max-height resolves to ${cap}px`, geom.maxHeight === `${cap}px`, geom.maxHeight);
    check(`${label}: content overflows the cap`, geom.scrollHeight > geom.clientHeight + 1, JSON.stringify({ scrollHeight: geom.scrollHeight, clientHeight: geom.clientHeight }));
    check(`${label}: overflow-y is auto`, geom.overflowY === "auto", geom.overflowY);
    check(`${label}: thin scrollbar`, geom.scrollbarWidth === "thin", geom.scrollbarWidth);
    check(`${label}: list is keyboard focusable`, geom.tabIndex === "0", String(geom.tabIndex));
    check(`${label}: header is outside the scroll container`, await header.evaluate((el) => el.closest('[data-slot="me-subscription-activity-scroll"]') === null), "");
    check(`${label}: card fits the viewport horizontally`, Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1), JSON.stringify(cardBox));
    check(`${label}: no horizontal overflow`, size.scrollWidth <= size.innerWidth + 1 && (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1, JSON.stringify(size));
    await screenshot(page, `activity${suffix}-${width}-${theme}.png`, card);

    // 滚到中部：卡头不动，滚动真实发生；再滚到底截图，证明限高区可用。
    await list.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(150);
    const mid = await listGeometry(list);
    const headerAtMid = await header.boundingBox();
    check(`${label}: middle scroll is real`, mid.scrollTop > 0, String(mid.scrollTop));
    check(`${label}: header stays put while scrolling`, Boolean(headerBox && headerAtMid && Math.abs(headerBox.y - headerAtMid.y) <= 1), JSON.stringify({ before: headerBox, after: headerAtMid }));
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(150);
    const bottom = await listGeometry(list);
    check(`${label}: reached the bottom`, bottom.scrollTop + bottom.clientHeight >= bottom.scrollHeight - 1, JSON.stringify(bottom));
    check(`${label}: last row is fully visible`, Boolean(bottom.lastRect && bottom.lastRect.top >= bottom.rectTop - 1 && bottom.lastRect.bottom <= bottom.rectBottom + 1), JSON.stringify({ last: bottom.lastRect, list: { top: bottom.rectTop, bottom: bottom.rectBottom } }));
    await screenshot(page, `activity-bottom${suffix}-${width}-${theme}.png`, card);
    check(`${label}: no horizontal overflow after scrolling`, (await pageSize(page)).scrollWidth <= width + 1, "");

    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(`${label}: no unexpected console errors`, consoleErrors.filter((m) => !/Failed to load resource/i.test(m)).length === 0, consoleErrors.join(" | ") || "none");
    report.metrics[`activity-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 有记录：登录记录                                                     */
/* ------------------------------------------------------------------ */

async function runHistory({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const label = `${locale} ${width}x${height} ${theme} (history many)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, { activity: "many", history: "many" });
  const metrics = {};
  const cap = width <= 390 ? 170 : 190;

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page, {
      card: HISTORY_CARD,
      list: HISTORY_LIST,
      row: HISTORY_ROW,
      mode: "many",
      expected: 10,
    });

    const card = page.locator(HISTORY_CARD);
    const list = page.locator(HISTORY_LIST);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const size = await pageSize(page);
    const cardBox = await card.boundingBox();
    const geom = await listGeometry(list);
    const header = card.locator('[data-slot="me-login-history-heading"]');
    const headerBox = await header.boundingBox();
    const times = await rowTimes(page, "me-login-history-time");
    metrics.size = size;
    metrics.card = cardBox;
    metrics.header = headerBox;
    metrics.list = geom;
    metrics.times = times;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    check(`${label}: card title`, (await card.innerText()).includes(copy.historyTitle), "");
    check(`${label}: history endpoint called once with limit=50`, calls.history.length === 1 && calls.history[0].endsWith("/api/v1/me/login-history?limit=50"), JSON.stringify(calls.history));
    check(`${label}: the latest 10 rows are rendered`, geom.rows === 10, String(geom.rows));
    check(`${label}: every row time is relative (+ absolute title)`, times.length === 10 && times.every((item) => item.text.length > 0 && ABSOLUTE_RE.test(item.title) && item.dateTime.endsWith("Z")), JSON.stringify(times));
    check(`${label}: "new IP" badge appears exactly once`, (await page.locator('[data-slot="me-login-history-new-ip"]').count()) === 1, String(await page.locator('[data-slot="me-login-history-new-ip"]').count()));
    const newIpBadge = page.locator('[data-slot="me-login-history-new-ip"]');
    check(`${label}: new-IP badge copy`, (await newIpBadge.innerText()).trim() === copy.newIp, await newIpBadge.innerText());
    check(`${label}: new-IP badge explains itself in title`, (await newIpBadge.getAttribute("title")) === copy.newIpTitle, String(await newIpBadge.getAttribute("title")));
    check(`${label}: the numeric 1 is not treated as a new IP`, (await page.locator('[data-slot="me-login-history-row"][data-new-ip="true"]').count()) === 1, String(await page.locator('[data-slot="me-login-history-row"][data-new-ip="true"]').count()));
    check(`${label}: missing browser/os render an em dash`, (await card.innerText()).includes("— · —"), "");

    check(`${label}: list is capped at ${cap}px`, geom.rectHeight <= cap + 1 && geom.rectHeight >= cap - 8, JSON.stringify({ rectHeight: geom.rectHeight, maxHeight: geom.maxHeight }));
    check(`${label}: max-height resolves to ${cap}px`, geom.maxHeight === `${cap}px`, geom.maxHeight);
    check(`${label}: content overflows the cap`, geom.scrollHeight > geom.clientHeight + 1, JSON.stringify({ scrollHeight: geom.scrollHeight, clientHeight: geom.clientHeight }));
    check(`${label}: overflow-y is auto`, geom.overflowY === "auto", geom.overflowY);
    check(`${label}: thin scrollbar`, geom.scrollbarWidth === "thin", geom.scrollbarWidth);
    check(`${label}: list is keyboard focusable`, geom.tabIndex === "0", String(geom.tabIndex));
    check(`${label}: header is outside the scroll container`, await header.evaluate((el) => el.closest('[data-slot="me-login-history-scroll"]') === null), "");
    check(`${label}: card fits the viewport horizontally`, Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1), JSON.stringify(cardBox));
    check(`${label}: no horizontal overflow`, size.scrollWidth <= size.innerWidth + 1 && (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1, JSON.stringify(size));
    await screenshot(page, `login-history${suffix}-${width}-${theme}.png`, card);

    await list.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(150);
    const mid = await listGeometry(list);
    const headerAtMid = await header.boundingBox();
    check(`${label}: middle scroll is real`, mid.scrollTop > 0, String(mid.scrollTop));
    check(`${label}: header stays put while scrolling`, Boolean(headerBox && headerAtMid && Math.abs(headerBox.y - headerAtMid.y) <= 1), JSON.stringify({ before: headerBox, after: headerAtMid }));
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(150);
    const bottom = await listGeometry(list);
    check(`${label}: reached the bottom`, bottom.scrollTop + bottom.clientHeight >= bottom.scrollHeight - 1, JSON.stringify(bottom));
    check(`${label}: last row is fully visible`, Boolean(bottom.lastRect && bottom.lastRect.top >= bottom.rectTop - 1 && bottom.lastRect.bottom <= bottom.rectBottom + 1), JSON.stringify({ last: bottom.lastRect, list: { top: bottom.rectTop, bottom: bottom.rectBottom } }));
    await screenshot(page, `login-history-bottom${suffix}-${width}-${theme}.png`, card);
    check(`${label}: no horizontal overflow after scrolling`, (await pageSize(page)).scrollWidth <= width + 1, "");

    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(`${label}: no unexpected console errors`, consoleErrors.filter((m) => !/Failed to load resource/i.test(m)).length === 0, consoleErrors.join(" | ") || "none");
    report.metrics[`history-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 空态 / 错误态                                                        */
/* ------------------------------------------------------------------ */

async function runState({ cardKind, mode, width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (${cardKind} ${mode})`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const options = {
    activity: cardKind === "activity" ? mode : "many",
    history: cardKind === "history" ? mode : "many",
  };
  const calls = await mockApi(page, {
    ...options,
    serverError: copy.serverError,
  });
  const isActivity = cardKind === "activity";
  const card = isActivity ? ACTIVITY_CARD : HISTORY_CARD;
  const pathname = isActivity ? "/me/subscription" : "/me";
  const metrics = {};

  try {
    await page.goto(`${BASE}${pathname}`, { waitUntil: "networkidle" });
    await settle(page, {
      card,
      list: isActivity ? ACTIVITY_LIST : HISTORY_LIST,
      row: isActivity ? ACTIVITY_ROW : HISTORY_ROW,
      mode,
      expected: 0,
    });

    const locator = page.locator(card);
    await locator.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const size = await pageSize(page);
    const cardBox = await locator.boundingBox();
    const scrollCount = await page.locator(isActivity ? ACTIVITY_LIST : HISTORY_LIST).count();
    metrics.size = size;
    metrics.card = cardBox;
    metrics.scrollCount = scrollCount;
    metrics.calls = calls;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    check(`${label}: no scroll container outside the data state`, scrollCount === 0, String(scrollCount));
    check(`${label}: card keeps its natural height`, Boolean(cardBox && cardBox.height < (isActivity ? 320 : 560)), JSON.stringify(cardBox));
    check(`${label}: card fits the viewport horizontally`, Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1), JSON.stringify(cardBox));
    check(`${label}: no horizontal overflow`, size.scrollWidth <= size.innerWidth + 1 && (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1, JSON.stringify(size));

    if (mode === "empty") {
      const empty = locator.locator('[data-slot="empty-state"]');
      const text = (await empty.innerText()).replace(/\s+/g, " ").trim();
      const expected = isActivity ? copy.activityEmpty : copy.historyEmpty;
      metrics.emptyText = text;
      check(`${label}: empty-state copy`, text.includes(expected), text);
      check(`${label}: empty state is not clipped`, Boolean((await empty.boundingBox())?.height >= 24), "");
      await screenshot(page, `${cardKind}-empty-${width}-${theme}.png`, locator);
    } else {
      const error = locator.locator('[data-slot="list-error"]');
      const text = (await error.innerText()).replace(/\s+/g, " ").trim();
      const expected = isActivity ? copy.activityError : copy.historyError;
      metrics.errorText = text;
      check(`${label}: error title`, text.includes(expected), text);
      check(`${label}: error message surfaces the backend reason`, text.includes(copy.serverError), text);
      check(`${label}: retry action is available`, (await error.getByRole("button", { name: copy.retry }).count()) === 1, text);
      check(`${label}: error state is not clipped`, Boolean((await error.boundingBox())?.height >= 24), "");
      await screenshot(page, `${cardKind}-error-${width}-${theme}.png`, locator);
    }

    // 失败态 500 是预期内的；其余 console 错误仍然算失败。
    const expectedFailure = mode === "error";
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      consoleErrors.filter(
        (message) => !(expectedFailure && /Failed to load resource/i.test(message)),
      ).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    report.metrics[`${cardKind}-${mode}-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景清单                                                            */
/* ------------------------------------------------------------------ */

const scenarios = [];
for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["dark", "light"]) {
    scenarios.push({ kind: "activity", ...viewport, theme, locale: "zh-CN" });
    scenarios.push({ kind: "history", ...viewport, theme, locale: "zh-CN" });
  }
}
// 英文只跑 390 亮：证明双语标题 / 标记 / 空态文案都正常，不放大截图量。
scenarios.push({ kind: "activity", width: 390, height: 844, theme: "light", locale: "en" });
scenarios.push({ kind: "history", width: 390, height: 844, theme: "light", locale: "en" });
// 空态 / 错误态：两张卡各跑 1440 亮与 390 暗。
for (const cardKind of ["activity", "history"]) {
  scenarios.push({ kind: "state", cardKind, mode: "empty", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
  scenarios.push({ kind: "state", cardKind, mode: "empty", width: 390, height: 844, theme: "dark", locale: "zh-CN" });
  scenarios.push({ kind: "state", cardKind, mode: "error", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
  scenarios.push({ kind: "state", cardKind, mode: "error", width: 390, height: 844, theme: "light", locale: "zh-CN" });
}

try {
  for (const scenario of scenarios) {
    if (scenario.kind === "activity") {
      await runActivity(scenario);
    } else if (scenario.kind === "history") {
      await runHistory(scenario);
    } else {
      await runState(scenario);
    }
  }
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 订阅动态 / 登录记录：验收截图 / Subscription activity & sign-in history

**中文**：\`/me/subscription\` 的「订阅动态」卡与 \`/me\` 概览的「登录记录」卡。
有记录时订阅动态 8 条（首屏约 5 行，卡内限高滚动），登录卡下半区展示最近 10 条；
1440 / 390、亮 / 暗，含 390 英文、空态、错误态。

- \`activity-*.png\`：订阅动态 8 条记录、新客户端标记、卡头最近拉取时间；
- \`activity-bottom-*.png\`：滚动到底，最后一条完整可见；
- \`login-history-*.png\`：最近 10 条登录、浏览器 · OS、IP、新 IP 标记；
- \`login-history-bottom-*.png\`：滚动到底；
- \`activity-empty-*.png\` / \`login-history-empty-*.png\`：空态；
- \`activity-error-*.png\` / \`login-history-error-*.png\`：500 错误态 + 重试。

\`report.json\` 的断言：两个新接口带 \`limit=50\` 且各调用一次；所有行内时间
相对显示、\`title\` 为 \`YYYY-MM-DD HH:mm:ss\`（UTC+8）、\`<time datetime>\` 为 ISO；
「新客户端 / 新 IP」只在布尔 \`true\` 时出现，数字 \`1\` 不点亮；浏览器 / OS 缺失
显示 \`—\`；列表限高（订阅动态 320px、登录记录在合并卡内 390px 下 170px / 1440px 下 190px）、
\`overflow-y: auto\`、细滚动条、可键盘聚焦，卡头在滚动区外且滚动时不动；
空态 / 错误态不挂滚动容器、保持自然高度且错误态有唯一重试按钮；
1440 / 390 全程无横向溢出、无未预期 console 错误。

**English**: The "Subscription activity" card on \`/me/subscription\` and the
sign-in history section inside the merged sign-in card on \`/me\`. Activity shows 8 records (about 5 visible rows,
capped scrolling); history shows the latest 10 rows. 1440 / 390, dark / light,
plus English at 390, empty and error states.

- \`activity-*.png\`: 8 fetch records, new-client badge, last-fetch header;
- \`activity-bottom-*.png\`: scrolled to the bottom, last row fully visible;
- \`login-history-*.png\`: latest 10 sign-ins with browser · OS, IP, new-IP badge;
- \`login-history-bottom-*.png\`: scrolled to the bottom;
- \`activity-empty-*.png\` / \`login-history-empty-*.png\`: empty states;
- \`activity-error-*.png\` / \`login-history-error-*.png\`: 500 errors with retry.

Checks in \`report.json\`: both endpoints are called once with \`limit=50\`; every row
shows a relative time with an absolute \`title\` and ISO \`<time datetime>\`; the
new-client / new-IP badges only appear for boolean \`true\` (numeric \`1\` does not
qualify); missing browser / OS render \`—\`; lists are capped (320px for activity,
170px / 190px for history inside the merged card), use \`overflow-y: auto\` with a thin scrollbar and
keyboard focus, and the header stays outside and immobile; empty / error states have
no scroll container, keep natural height, and the error state has exactly one retry
button; no horizontal overflow and no unexpected console errors at 1440 / 390.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  console.error(`✗ me-activity acceptance: ${failures.length} check(s) failed`);
  for (const failure of failures) {
    console.error(`  - ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `✓ me-activity acceptance: ${report.checks.length} checks, ${report.screenshots.length} screenshots → ${path.relative(ROOT, OUT)}`,
  );
}
