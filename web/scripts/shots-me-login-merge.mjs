/**
 * 「登录设备与记录」合并卡验收：截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 概览下方只有一张登录卡（旧设备卡 / 记录卡槽位不存在）；
 * - 卡内两个小标题「已登录设备」「最近登录」，中间一条细分隔线；
 * - 设备区 9 条、记录区最近 10 条；两个列表各自限高、可键盘滚动；
 * - 卡整体高度 ≤ 560px；1440 / 390、亮 / 暗、390 英文；
 * - 设备操作仍可用：单条退出 + 退出其他设备都能打开确认框；
 * - 历史失败隔离：记录区 500 时设备行、退出按钮仍可用，重试只重拉记录；
 * - 设备失败隔离：会话 500 时记录照常显示；
 * - 历史加载中 / 设备加载中互不阻塞；
 * - 两区都为空时的空态；全程无横向溢出、无未预期 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-login-merge.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-login-merge"),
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

const UA = {
  macSafari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  winChrome:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  linuxFirefox:
    "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
  winEdge:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  ipadChrome:
    "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
  androidChrome:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  winOpera:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
  macChromeOld:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

/** 9 条会话：当前设备 + 8 台其他设备。 */
const SESSION_ROWS = [
  { id: "ses-current", ua: UA.macSafari, ip: "203.0.113.24", created: 6 * 3600, seen: 20, current: true, label: "Safari 17 · macOS" },
  { id: "ses-win", ua: UA.winChrome, ip: "198.51.100.7", created: 2 * 86400, seen: 35 * 60, current: false, label: "Chrome 131 · Windows" },
  { id: "ses-iphone", ua: UA.iphoneSafari, ip: "198.51.100.23", created: 3 * 86400, seen: 2 * 3600, current: false, label: "Safari 17 · iOS" },
  { id: "ses-linux", ua: UA.linuxFirefox, ip: "192.0.2.44", created: 5 * 86400, seen: 3 * 3600, current: false, label: "Firefox 128 · Linux" },
  { id: "ses-edge", ua: UA.winEdge, ip: "192.0.2.90", created: 6 * 86400, seen: 6 * 3600, current: false, label: "Edge 131 · Windows" },
  { id: "ses-ipad", ua: UA.ipadChrome, ip: "203.0.113.77", created: 9 * 86400, seen: 11 * 3600, current: false, label: "Chrome 131 · iOS" },
  { id: "ses-android", ua: UA.androidChrome, ip: "203.0.113.140", created: 12 * 86400, seen: 20 * 3600, current: false, label: "Chrome 131 · Android" },
  { id: "ses-opera", ua: UA.winOpera, ip: "192.0.2.201", created: 15 * 86400, seen: 30 * 3600, current: false, label: "Opera 115 · Windows" },
  { id: "ses-old", ua: UA.macChromeOld, ip: "198.51.100.99", created: 30 * 86400, seen: 44 * 3600, current: false, label: "Chrome 120 · macOS" },
];

function sessionItem(row) {
  return {
    id: row.id,
    user_id: "u-kenji",
    user_agent: row.ua,
    ip: row.ip,
    created_at: NOW - row.created,
    last_seen_at: NOW - row.seen,
    expires_at: NOW + 7 * 86400,
    current: row.current,
  };
}

const SESSIONS_MANY = { items: SESSION_ROWS.map(sessionItem) };
const SESSIONS_EMPTY = { items: [] };

/** 12 条登录记录，页面只取最近 10 条；第 1 条是新 IP，第 3 条用数字 1 冒充。 */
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
  { id: "l-11", browser: "Safari", os: "macOS", ip: "198.51.100.7", ago: 10 * 86400, isNew: false },
  { id: "l-12", browser: "Edge", os: "Windows", ip: "192.0.2.44", ago: 12 * 86400, isNew: false },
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

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * mock 用户端接口。`sessions` / `history` 各自独立：
 * many / empty / error；`*Delay` 用来观察另一区的加载态。
 */
async function mockApi(page, { sessions, history, serverError, sessionsDelay = 0, historyDelay = 0 }) {
  const calls = { sessions: [], history: [] };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    if (p === "/api/v1/sessions") {
      calls.sessions.push(url.pathname);
      if (sessionsDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, sessionsDelay));
      }
      if (sessions === "error") return json(route, { error: serverError }, 500);
      if (sessions === "empty") return json(route, SESSIONS_EMPTY);
      return json(route, SESSIONS_MANY);
    }
    if (p === "/api/v1/me/login-history") {
      calls.history.push(url.pathname + url.search);
      if (historyDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, historyDelay));
      }
      if (history === "error") return json(route, { error: serverError }, 500);
      if (history === "empty") return json(route, HISTORY_EMPTY);
      return json(route, HISTORY_MANY);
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
    title: "登录设备与记录",
    devices: "已登录设备",
    recentLogins: "最近登录",
    kickOthers: "退出其他设备",
    historyError: "登录记录加载失败",
    historyEmpty: "暂无登录记录",
    devicesEmpty: "没有登录设备",
    devicesError: "设备列表加载失败",
    retry: "重试",
    serverError: "无法连接数据库，请稍后重试",
  },
  en: {
    title: "Sign-in devices & history",
    devices: "Signed-in devices",
    recentLogins: "Recent sign-ins",
    kickOthers: "Sign out other devices",
    historyError: "Could not load sign-in history",
    historyEmpty: "No sign-in history yet",
    devicesEmpty: "No sign-in devices",
    devicesError: "Could not load devices",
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

const CARD = '[data-slot="me-login-card"]';
const DEVICES_SECTION = '[data-slot="me-login-devices-section"]';
const HISTORY_SECTION = '[data-slot="me-login-history-section"]';
const DEVICES_HEADING = '[data-slot="me-login-devices-heading"]';
const HISTORY_HEADING = '[data-slot="me-login-history-heading"]';
const DEVICES_LIST = '[data-slot="session-list-scroll"]';
const HISTORY_LIST = '[data-slot="me-login-history-scroll"]';
const DEVICE_ROW = '[data-slot="login-session-row"]';
const HISTORY_ROW = '[data-slot="me-login-history-row"]';
const REVOKE_OTHERS = '[data-slot="me-revoke-others"]';
const REVOKE_ONE = '[data-slot="session-revoke"]';
const ALERT = '[data-slot="alert-dialog-content"]';

async function waitForCard(page) {
  await page.waitForSelector(CARD, { timeout: 10_000 });
}

async function waitForRows(page, { devices, history }) {
  if (typeof devices === "number") {
    await page.waitForFunction(
      ({ selector, expected }) =>
        document.querySelectorAll(selector).length === expected,
      { selector: DEVICE_ROW, expected: devices },
      { timeout: 10_000 },
    );
  }
  if (typeof history === "number") {
    await page.waitForFunction(
      ({ selector, expected }) =>
        document.querySelectorAll(selector).length === expected,
      { selector: HISTORY_ROW, expected: history },
      { timeout: 10_000 },
    );
  }
  await page.waitForTimeout(250);
}

async function box(locator) {
  return (await locator.boundingBox()) ?? null;
}

async function pageSize(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      theme: document.documentElement.dataset.theme ?? null,
      dark: document.documentElement.classList.contains("dark"),
    };
  });
}

async function cardGeometry(card) {
  return card.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      x: rect.x,
    };
  });
}

async function listGeometry(list) {
  return list.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      offsetHeight: el.offsetHeight,
      rectHeight: rect.height,
      rectTop: rect.top,
      rectBottom: rect.bottom,
      maxHeight: style.maxHeight,
      overflowY: style.overflowY,
      scrollbarWidth: style.scrollbarWidth,
      tabIndex: el.getAttribute("tabindex"),
      ariaLabel: el.getAttribute("aria-label"),
      rows: el.querySelectorAll(
        '[data-slot="login-session-row"], [data-slot="me-login-history-row"]',
      ).length,
    };
  });
}

async function screenshot(page, file, locator) {
  if (locator) {
    await locator.screenshot({ path: path.join(OUT, file) });
  } else {
    await page.screenshot({ path: path.join(OUT, file) });
  }
  report.screenshots.push(file);
}

async function closeAlert(page) {
  const alert = page.locator(ALERT);
  if (await alert.count()) {
    await page.keyboard.press("Escape");
    await page
      .waitForFunction(
        () => document.querySelector('[data-slot="alert-dialog-content"]') === null,
        undefined,
        { timeout: 5_000 },
      )
      .catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* 主场景：设备多 + 记录多 + 设备操作可用                                 */
/* ------------------------------------------------------------------ */

async function runMerged({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const tag = `${suffix}-${width}-${theme}`;
  const label = `${locale} ${width}x${height} ${theme} (merged)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, {
    sessions: "many",
    history: "many",
    serverError: copy.serverError,
  });
  const metrics = {};
  const devCap = width <= 390 ? 190 : 210;
  const histCap = width <= 390 ? 170 : 190;

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await waitForCard(page);
    await waitForRows(page, { devices: SESSION_ROWS.length, history: 10 });

    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const size = await pageSize(page);
    const cardBox = await cardGeometry(card);
    const devicesList = page.locator(DEVICES_LIST);
    const historyList = page.locator(HISTORY_LIST);
    const devicesGeom = await listGeometry(devicesList);
    const historyGeom = await listGeometry(historyList);
    metrics.size = size;
    metrics.card = cardBox;
    metrics.devices = devicesGeom;
    metrics.history = historyGeom;

    check(`${label}: only one login card`, (await page.locator(CARD).count()) === 1, String(await page.locator(CARD).count()));
    check(
      `${label}: old device/history cards are gone`,
      (await page.locator('[data-slot="me-login-devices-card"], [data-slot="me-login-history-card"]').count()) === 0,
      "",
    );
    check(`${label}: card title`, (await card.innerText()).includes(copy.title), "");
    check(
      `${label}: exactly two section headings`,
      (await page.locator(`${DEVICES_HEADING}, ${HISTORY_HEADING}`).count()) === 2,
      String(await page.locator(`${DEVICES_HEADING}, ${HISTORY_HEADING}`).count()),
    );
    check(`${label}: devices heading copy`, (await page.locator(DEVICES_HEADING).innerText()) === copy.devices, "");
    check(`${label}: history heading copy`, (await page.locator(HISTORY_HEADING).innerText()) === copy.recentLogins, "");
    check(
      `${label}: each heading appears once`,
      (await page.getByText(copy.devices, { exact: true }).count()) === 1 &&
        (await page.getByText(copy.recentLogins, { exact: true }).count()) === 1,
      "",
    );
    check(`${label}: 9 device rows`, devicesGeom.rows === SESSION_ROWS.length, String(devicesGeom.rows));
    check(`${label}: latest 10 history rows`, historyGeom.rows === 10, String(historyGeom.rows));
    check(
      `${label}: new-IP badge appears exactly once`,
      (await page.locator('[data-slot="me-login-history-new-ip"]').count()) === 1,
      "",
    );
    check(
      `${label}: card height stays under 560px`,
      cardBox.height <= 560 + 1,
      String(cardBox.height),
    );
    check(
      `${label}: card fits the viewport horizontally`,
      cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1,
      JSON.stringify(cardBox),
    );
    check(
      `${label}: no horizontal overflow`,
      size.scrollWidth <= size.innerWidth + 1 &&
        (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
      JSON.stringify(size),
    );

    check(
      `${label}: devices list is capped at ${devCap}px`,
      devicesGeom.rectHeight <= devCap + 1 && devicesGeom.rectHeight >= devCap - 8,
      JSON.stringify({ rectHeight: devicesGeom.rectHeight, maxHeight: devicesGeom.maxHeight }),
    );
    check(`${label}: devices max-height is ${devCap}px`, devicesGeom.maxHeight === `${devCap}px`, devicesGeom.maxHeight);
    check(
      `${label}: devices list overflows its cap`,
      devicesGeom.scrollHeight > devicesGeom.clientHeight + 1,
      JSON.stringify({ scrollHeight: devicesGeom.scrollHeight, clientHeight: devicesGeom.clientHeight }),
    );
    check(`${label}: devices scroll is on-demand (auto)`, devicesGeom.overflowY === "auto", devicesGeom.overflowY);
    check(`${label}: devices list is keyboard focusable`, devicesGeom.tabIndex === "0", String(devicesGeom.tabIndex));
    check(`${label}: devices list has an aria label`, devicesGeom.ariaLabel === copy.devices, String(devicesGeom.ariaLabel));

    check(
      `${label}: history list is capped at ${histCap}px`,
      historyGeom.rectHeight <= histCap + 1 && historyGeom.rectHeight >= histCap - 8,
      JSON.stringify({ rectHeight: historyGeom.rectHeight, maxHeight: historyGeom.maxHeight }),
    );
    check(`${label}: history max-height is ${histCap}px`, historyGeom.maxHeight === `${histCap}px`, historyGeom.maxHeight);
    check(
      `${label}: history list overflows its cap`,
      historyGeom.scrollHeight > historyGeom.clientHeight + 1,
      JSON.stringify({ scrollHeight: historyGeom.scrollHeight, clientHeight: historyGeom.clientHeight }),
    );
    check(`${label}: history scroll is on-demand (auto)`, historyGeom.overflowY === "auto", historyGeom.overflowY);
    check(`${label}: history list is keyboard focusable`, historyGeom.tabIndex === "0", String(historyGeom.tabIndex));
    check(`${label}: history list has an aria label`, historyGeom.ariaLabel === copy.recentLogins, String(historyGeom.ariaLabel));
    check(
      `${label}: headings sit outside both scroll containers`,
      (await page.locator(DEVICES_HEADING).evaluate((el) => el.closest('[data-slot="session-list-scroll"]') === null)) &&
        (await page.locator(HISTORY_HEADING).evaluate((el) => el.closest('[data-slot="me-login-history-scroll"]') === null)),
      "",
    );

    await screenshot(page, `page${suffix}-${width}-${theme}.png`);
    await screenshot(page, `card${suffix}-${width}-${theme}.png`, card);
    await screenshot(page, `devices-section${suffix}-${width}-${theme}.png`, page.locator(DEVICES_SECTION));
    await screenshot(page, `history-section${suffix}-${width}-${theme}.png`, page.locator(HISTORY_SECTION));

    /* ---------------- 键盘可滚 ---------------- */
    await devicesList.focus();
    const devicesFocused = await page.evaluate(
      (selector) => document.activeElement === document.querySelector(selector),
      DEVICES_LIST,
    );
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(250);
    const devicesKeyScroll = await devicesList.evaluate((el) => el.scrollTop);
    // 焦点环截图只留一张，之后统一失焦，保持视觉终态干净。
    if (width === 390 && theme === "light" && locale === "zh-CN") {
      await screenshot(page, "devices-focus-390-light.png", page.locator(DEVICES_SECTION));
    }
    await devicesList.evaluate((el) => el.blur());
    check(`${label}: focus reaches the devices list`, devicesFocused, "not focused");
    check(`${label}: PageDown scrolls devices`, devicesKeyScroll > 0, String(devicesKeyScroll));

    await historyList.focus();
    const historyFocused = await page.evaluate(
      (selector) => document.activeElement === document.querySelector(selector),
      HISTORY_LIST,
    );
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(250);
    const historyKeyScroll = await historyList.evaluate((el) => el.scrollTop);
    if (width === 390 && theme === "light" && locale === "zh-CN") {
      await screenshot(page, "history-focus-390-light.png", page.locator(HISTORY_SECTION));
    }
    await historyList.evaluate((el) => el.blur());
    check(`${label}: focus reaches the history list`, historyFocused, "not focused");
    check(`${label}: PageDown scrolls history`, historyKeyScroll > 0, String(historyKeyScroll));

    /* ---------------- 滚到底：最后一行完整可见 ---------------- */
    await devicesList.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await historyList.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(150);
    const devicesBottom = await listGeometry(devicesList);
    const historyBottom = await listGeometry(historyList);
    metrics.devicesBottom = devicesBottom;
    metrics.historyBottom = historyBottom;
    check(
      `${label}: devices reach the bottom`,
      devicesBottom.scrollTop + devicesBottom.clientHeight >= devicesBottom.scrollHeight - 1,
      JSON.stringify({ scrollTop: devicesBottom.scrollTop, clientHeight: devicesBottom.clientHeight, scrollHeight: devicesBottom.scrollHeight }),
    );
    check(
      `${label}: history reaches the bottom`,
      historyBottom.scrollTop + historyBottom.clientHeight >= historyBottom.scrollHeight - 1,
      JSON.stringify({ scrollTop: historyBottom.scrollTop, clientHeight: historyBottom.clientHeight, scrollHeight: historyBottom.scrollHeight }),
    );
    await devicesList.evaluate((el) => (el.scrollTop = 0));
    await historyList.evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(100);

    /* ---------------- 设备操作仍可用 ---------------- */
    const others = page.locator(REVOKE_OTHERS);
    check(`${label}: sign-out-others is enabled with other sessions`, await others.isEnabled(), "disabled");
    await others.click();
    await page.waitForSelector(ALERT, { state: "visible", timeout: 5_000 });
    check(
      `${label}: sign-out-others opens the confirmation`,
      (await page.locator(ALERT).innerText()).includes(copy.kickOthers),
      "",
    );
    await closeAlert(page);

    const single = page.locator(REVOKE_ONE).first();
    check(
      `${label}: every non-current device keeps a sign-out action`,
      (await page.locator(REVOKE_ONE).count()) === SESSION_ROWS.length - 1,
      String(await page.locator(REVOKE_ONE).count()),
    );
    check(`${label}: single sign-out action is enabled`, await single.isEnabled(), "disabled");
    await single.click();
    await page.waitForSelector(ALERT, { state: "visible", timeout: 5_000 });
    check(`${label}: single sign-out opens the confirmation`, (await page.locator(ALERT).count()) === 1, "");
    await closeAlert(page);

    const unexpectedConsole = consoleErrors.filter(
      (message) => !/Failed to load resource/i.test(message),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      unexpectedConsole.length === 0,
      unexpectedConsole.join(" | ") || "none",
    );
    check(`${label}: sessions endpoint called once`, calls.sessions.length === 1, JSON.stringify(calls.sessions));

    report.metrics[`merged-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 隔离：历史失败 / 设备失败 / 历史加载中 / 设备加载中                    */
/* ------------------------------------------------------------------ */

async function runIsolation({ mode, width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (${mode})`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const delay = mode.endsWith("loading") ? 1_500 : 0;
  const calls = await mockApi(page, {
    sessions:
      mode === "devices-error" ? "error" : mode === "devices-loading" ? "many" : "many",
    history:
      mode === "history-error" ? "error" : mode === "history-loading" ? "many" : "many",
    serverError: copy.serverError,
    sessionsDelay: mode === "devices-loading" ? delay : 0,
    historyDelay: mode === "history-loading" ? delay : 0,
  });
  const metrics = {};

  try {
    // 加载态场景要抢在延迟返回之前截图，所以不等 networkidle。
    await page.goto(`${BASE}/me`, {
      waitUntil: mode.endsWith("loading") ? "domcontentloaded" : "networkidle",
    });
    await waitForCard(page);

    if (mode === "history-error") {
      await waitForRows(page, { devices: SESSION_ROWS.length, history: 0 });
      await page.waitForSelector(`${HISTORY_SECTION} [data-slot="list-error"]`, { timeout: 10_000 });
      await page.waitForTimeout(250);
      await page.locator(CARD).scrollIntoViewIfNeeded();

      const card = page.locator(CARD);
      const cardBox = await cardGeometry(card);
      metrics.card = cardBox;
      const historyError = await page.locator(`${HISTORY_SECTION} [data-slot="list-error"]`).innerText();
      check(`${label}: history error is visible`, historyError.includes(copy.historyError), historyError);
      check(`${label}: device rows survive a history failure`, (await page.locator(DEVICE_ROW).count()) === SESSION_ROWS.length, String(await page.locator(DEVICE_ROW).count()));
      check(
        `${label}: device sign-out actions stay enabled`,
        (await page.locator(`${REVOKE_ONE}:enabled`).count()) === SESSION_ROWS.length - 1,
        String(await page.locator(`${REVOKE_ONE}:enabled`).count()),
      );
      check(`${label}: sign-out-others stays enabled`, await page.locator(REVOKE_OTHERS).isEnabled(), "disabled");
      check(`${label}: only history shows an error`, (await page.locator('[data-slot="list-error"]').count()) === 1, String(await page.locator('[data-slot="list-error"]').count()));

      await page.locator(REVOKE_OTHERS).click();
      await page.waitForSelector(ALERT, { state: "visible", timeout: 5_000 });
      check(
        `${label}: devices are still operable while history is down`,
        (await page.locator(ALERT).innerText()).includes(copy.kickOthers),
        "",
      );
      await closeAlert(page);

      const historyCallsBefore = calls.history.length;
      await page.locator(`${HISTORY_SECTION} [data-slot="list-error"] button`).click();
      await page.waitForTimeout(600);
      check(
        `${label}: retry refetches only history`,
        calls.history.length > historyCallsBefore && calls.sessions.length === 1,
        JSON.stringify(calls),
      );

      await screenshot(page, `history-error-page-${width}-${theme}.png`);
      await screenshot(page, `history-error-card-${width}-${theme}.png`, card);
      report.metrics[`history-error-${locale}-${width}-${theme}`] = metrics;
    } else if (mode === "devices-error") {
      await waitForRows(page, { devices: 0, history: 10 });
      await page.waitForSelector(`${DEVICES_SECTION} [data-slot="list-error"]`, { timeout: 20_000 });
      await page.waitForTimeout(250);
      await page.locator(CARD).scrollIntoViewIfNeeded();

      const card = page.locator(CARD);
      metrics.card = await cardGeometry(card);
      const devicesError = await page.locator(`${DEVICES_SECTION} [data-slot="list-error"]`).innerText();
      check(`${label}: device error is visible`, devicesError.includes(copy.devicesError), devicesError);
      check(`${label}: history rows survive a devices failure`, (await page.locator(HISTORY_ROW).count()) === 10, String(await page.locator(HISTORY_ROW).count()));
      check(
        `${label}: history stays scrollable`,
        (await page.locator(HISTORY_LIST).evaluate((el) => el.scrollHeight > el.clientHeight + 1)),
        "",
      );
      check(`${label}: only devices show an error`, (await page.locator('[data-slot="list-error"]').count()) === 1, String(await page.locator('[data-slot="list-error"]').count()));
      await screenshot(page, `devices-error-card-${width}-${theme}.png`, card);
      report.metrics[`devices-error-${locale}-${width}-${theme}`] = metrics;
    } else if (mode === "history-loading") {
      await waitForRows(page, { devices: SESSION_ROWS.length });
      // 设备区已就绪，记录区仍在骨架屏；此时设备仍可操作。
      check(
        `${label}: history skeleton is visible while loading`,
        (await page.locator(`${HISTORY_SECTION} [aria-busy="true"]`).count()) === 1,
        "",
      );
      check(`${label}: devices are ready before history`, (await page.locator(DEVICE_ROW).count()) === SESSION_ROWS.length, String(await page.locator(DEVICE_ROW).count()));
      await page.locator(CARD).scrollIntoViewIfNeeded();
      metrics.card = await cardGeometry(page.locator(CARD));
      await screenshot(page, `history-loading-card-${width}-${theme}.png`, page.locator(CARD));
      await waitForRows(page, { history: 10 });
      report.metrics[`history-loading-${locale}-${width}-${theme}`] = metrics;
    } else if (mode === "devices-loading") {
      await waitForRows(page, { history: 10 });
      check(
        `${label}: devices skeleton is visible while loading`,
        (await page.locator(`${DEVICES_SECTION} [aria-busy="true"]`).count()) === 1,
        "",
      );
      check(`${label}: history is ready before devices`, (await page.locator(HISTORY_ROW).count()) === 10, String(await page.locator(HISTORY_ROW).count()));
      await page.locator(CARD).scrollIntoViewIfNeeded();
      metrics.card = await cardGeometry(page.locator(CARD));
      await screenshot(page, `devices-loading-card-${width}-${theme}.png`, page.locator(CARD));
      await waitForRows(page, { devices: SESSION_ROWS.length });
      report.metrics[`devices-loading-${locale}-${width}-${theme}`] = metrics;
    }

    const size = await pageSize(page);
    check(
      `${label}: no horizontal overflow`,
      size.scrollWidth <= size.innerWidth + 1 &&
        (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
      JSON.stringify(size),
    );
    const unexpectedConsole = consoleErrors.filter(
      (message) => !/Failed to load resource/i.test(message),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      unexpectedConsole.length === 0,
      unexpectedConsole.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 空态：两个区块都没有数据                                              */
/* ------------------------------------------------------------------ */

async function runEmpty({ width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (empty)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  await mockApi(page, {
    sessions: "empty",
    history: "empty",
    serverError: copy.serverError,
  });
  const metrics = {};

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await waitForCard(page);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-slot="me-login-devices-section"] [data-slot="empty-state"], [data-slot="me-login-history-section"] [data-slot="empty-state"]',
        ).length === 2,
      undefined,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(250);
    await page.locator(CARD).scrollIntoViewIfNeeded();

    const card = page.locator(CARD);
    metrics.card = await cardGeometry(card);
    const text = await card.innerText();
    check(`${label}: device empty copy`, text.includes(copy.devicesEmpty), text);
    check(`${label}: history empty copy`, text.includes(copy.historyEmpty), text);
    check(`${label}: two empty states`, (await page.locator(`${DEVICES_SECTION} [data-slot="empty-state"], ${HISTORY_SECTION} [data-slot="empty-state"]`).count()) === 2, "");
    check(`${label}: no device scroll container in empty state`, (await page.locator(DEVICES_LIST).count()) === 0, "");
    check(`${label}: no history scroll container in empty state`, (await page.locator(HISTORY_LIST).count()) === 0, "");
    check(`${label}: card keeps a natural height`, metrics.card.height < 560, String(metrics.card.height));
    check(`${label}: two headings remain in empty state`, (await page.locator(`${DEVICES_HEADING}, ${HISTORY_HEADING}`).count()) === 2, "");
    await screenshot(page, `empty-card-${width}-${theme}.png`, card);

    const size = await pageSize(page);
    check(
      `${label}: no horizontal overflow`,
      size.scrollWidth <= size.innerWidth + 1 &&
        (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
      JSON.stringify(size),
    );
    const unexpectedConsole = consoleErrors.filter(
      (message) => !/Failed to load resource/i.test(message),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      unexpectedConsole.length === 0,
      unexpectedConsole.join(" | ") || "none",
    );
    report.metrics[`empty-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景编排                                                            */
/* ------------------------------------------------------------------ */

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
const THEMES = ["light", "dark"];

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    await runMerged({ ...viewport, theme, locale: "zh-CN" });
    await runIsolation({ mode: "history-error", ...viewport, theme, locale: "zh-CN" });
    await runEmpty({ ...viewport, theme, locale: "zh-CN" });
  }
}

// 英文 390 亮色：卡片标题 / 小标题 / 操作按钮在窄屏下的换行与截断。
await runMerged({ width: 390, height: 844, theme: "light", locale: "en" });

// 反向隔离 + 两个加载态：各取一个宽 / 暗色组合，避免重复 8 次慢场景。
await runIsolation({ mode: "devices-error", width: 1440, height: 900, theme: "light", locale: "zh-CN" });
await runIsolation({ mode: "devices-error", width: 390, height: 844, theme: "dark", locale: "zh-CN" });
await runIsolation({ mode: "history-loading", width: 1440, height: 900, theme: "light", locale: "zh-CN" });
await runIsolation({ mode: "history-loading", width: 390, height: 844, theme: "dark", locale: "zh-CN" });
await runIsolation({ mode: "devices-loading", width: 1440, height: 900, theme: "light", locale: "zh-CN" });
await runIsolation({ mode: "devices-loading", width: 390, height: 844, theme: "dark", locale: "zh-CN" });

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

await browser.close();
server.close();

const failures = report.checks.filter((item) => !item.ok);
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const cardHeights = Object.entries(report.metrics)
  .filter(([key]) => key.startsWith("merged-"))
  .map(([key, value]) => `${key}: ${value.card.height}px`)
  .join("\n");

writeFileSync(
  path.join(OUT, "README.md"),
  `# 登录设备与记录合并卡：验收截图 / Merged sign-in card

**中文**：\`/me\` 概览下方原「登录设备」与「登录记录」两张卡合并为一张
「登录设备与记录」卡：上半是已登录设备（当前设备标记、单条退出、退出其他设备），
中间细分隔线 + 小标题「最近登录」，下半是最近 10 条登录记录（浏览器 · OS、IP、
时间、新 IP 标记）。两个列表各自限高滚动，卡整体 ≤ 560px。

- \`page-*.png\` / \`card-*.png\`：1440 / 390、亮 / 暗的整页与合并卡；
- \`devices-section-*.png\` / \`history-section-*.png\`：两个区块分别截图；
- \`history-error-*.png\`：登录记录 500，设备列表、退出按钮仍可用；
- \`devices-error-*.png\`：会话 500，登录记录照常显示（反向隔离）；
- \`history-loading-*.png\` / \`devices-loading-*.png\`：一侧加载中不阻塞另一侧；
- \`empty-card-*.png\`：两个区块都为空；
- \`devices-focus-390-light.png\` / \`history-focus-390-light.png\`：键盘焦点环。

\`report.json\` 的断言：概览只有一张登录卡、旧卡槽位不存在、两个小标题各出现一次；
设备 9 行 / 记录最近 10 行；两个列表 \`scrollHeight > clientHeight\` 且分别限高
（设备 390 190px / 1440 210px，记录 390 170px / 1440 190px），\`overflow-y: auto\`、
细滚动条、\`tabindex=0\` 且 PageDown 可滚；卡高 ≤ 560px；设备操作能打开确认框；
历史失败时设备仍可用且重试只重拉历史；设备失败时历史照常；两区空态不出现滚动容器；
全程无横向溢出、无未预期 console / page 错误。

**English**: The former "Sign-in devices" and "Sign-in history" cards under
\`/me\` are now one "Sign-in devices & history" card. The top half lists signed-in
devices (current-device badge, per-device sign-out, sign out other devices), a thin
divider and the "Recent sign-ins" heading follow, and the bottom half shows the latest
10 sign-ins (browser · OS, IP, time, new-IP badge). Each list is height-capped and
scrolls internally; the card stays at or below 560px.

- \`page-*.png\` / \`card-*.png\`: full page and merged card at 1440 / 390, light / dark;
- \`devices-section-*.png\` / \`history-section-*.png\`: the two sections;
- \`history-error-*.png\`: history 500 while devices and their actions stay usable;
- \`devices-error-*.png\`: sessions 500 while history still renders (reverse isolation);
- \`history-loading-*.png\` / \`devices-loading-*.png\`: one section loading does not block the other;
- \`empty-card-*.png\`: both sections empty;
- \`devices-focus-390-light.png\` / \`history-focus-390-light.png\`: keyboard focus rings.

Checks in \`report.json\`: exactly one login card and no legacy card slots; both
section headings appear once; 9 device rows and the latest 10 history rows; both
lists overflow their caps (devices 190px at 390 / 210px at 1440, history 170px /
190px), use \`overflow-y: auto\` with a thin scrollbar, are keyboard focusable
(\`tabindex=0\`, PageDown scrolls); the card is ≤ 560px tall; device actions open
their confirmations; a history failure leaves devices usable and its retry refetches
only history; a devices failure leaves history intact; empty sections have no scroll
container; no horizontal overflow and no unexpected console / page errors.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed

Card heights:
\`\`\`
${cardHeights}
\`\`\`
`,
);

console.log(`saved ${report.screenshots.length} screenshots to ${path.relative(ROOT, OUT)}`);
if (failures.length > 0) {
  console.error(`${failures.length}/${report.checks.length} checks failed:`);
  for (const failure of failures) {
    console.error(`- ${failure.name} :: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
