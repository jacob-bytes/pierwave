/**
 * 「登录活动」合并时间线验收：截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 一份列表：活跃会话行 + 历史登录行按时间倒序混排，当前设备固定第一；
 * - 行布局：sm+ 单行（设备 / IP / 登录于 / 最后活跃 / 动作），390 两行
 *   （设备 + 徽章 + 动作 / `IP · 登录于 X · 最后活跃 Y`）；历史行同样单行；
 * - 行高：1440 ≤64px、390 ≤72px；与改前三行布局的卡高做对比；
 * - 去重：历史行 `user_agent` 与 `ip` 完全等于某条活跃会话时不再单独出现；
 * - 卡内只有卡标题，没有「已登录设备 / 最近登录」两个小标题与分隔线；
 * - 当前设备行没有退出按钮；非当前设备可退出；卡头「退出其他设备」可用；
 * - 列表最多 12 行、限高滚动（390 / 1440）、键盘可聚焦并 PageDown 滚动；
 * - 1440 / 390、亮 / 暗、390 英文；混合列表 / 达到 12 行 / 历史失败 /
 *   会话失败 / 空态；
 * - 失败隔离：历史失败只出底部一行提示 + 重试，会话行照常可用；
 *   会话失败才整卡错误；
 * - 全程无横向溢出、无未预期 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-login-activity.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-login-activity"),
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
  macChromeOld:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

/** 5 条活跃会话：当前设备 + 4 台其他设备。 */
const SESSION_ROWS = [
  { id: "ses-current", ua: UA.macSafari, ip: "203.0.113.24", created: 6 * 3600, seen: 15, current: true },
  { id: "ses-win", ua: UA.winChrome, ip: "198.51.100.7", created: 2 * 86400, seen: 5 * 60, current: false },
  { id: "ses-iphone", ua: UA.iphoneSafari, ip: "198.51.100.23", created: 3 * 86400, seen: 2 * 3600, current: false },
  { id: "ses-linux", ua: UA.linuxFirefox, ip: "192.0.2.44", created: 5 * 86400, seen: 3 * 3600, current: false },
  { id: "ses-edge", ua: UA.winEdge, ip: "192.0.2.90", created: 6 * 86400, seen: 6 * 3600, current: false },
];

/**
 * 7 条历史登录，其中 2 条与活跃会话 UA + IP 完全相同（去重后应消失）：
 * - h-dup-win    匹配 ses-win（同 UA、同 IP）
 * - h-dup-iphone 匹配 ses-iphone（同 UA、同 IP）
 * 另有一条「同 UA、不同 IP」必须保留，证明去重不是只按 UA。
 */
const HISTORY_ROWS = [
  { id: "h-new-ip", browser: "Chrome", os: "macOS", ip: "203.0.113.24", ua: UA.macChromeOld, ago: 8 * 60, isNew: true },
  { id: "h-dup-win", browser: "Chrome", os: "Windows", ip: "198.51.100.7", ua: UA.winChrome, ago: 35 * 60, isNew: false },
  { id: "h-dup-iphone", browser: "Safari", os: "iOS", ip: "198.51.100.23", ua: UA.iphoneSafari, ago: 2 * 3600, isNew: false },
  { id: "h-safari-away", browser: "Safari", os: "iOS", ip: "198.51.100.77", ua: UA.iphoneSafari, ago: 5 * 3600, isNew: false },
  { id: "h-edge-other-ip", browser: "Edge", os: "Windows", ip: "192.0.2.91", ua: UA.winEdge, ago: 10 * 3600, isNew: 1 },
  { id: "h-chrome-here", browser: "Chrome", os: "macOS", ip: "203.0.113.24", ua: UA.macChromeOld, ago: 20 * 3600, isNew: false },
  { id: "h-unknown", browser: null, os: null, ip: null, ua: null, ago: 2 * 86400, isNew: false },
];

const DEDUPED_HISTORY = ["h-dup-win", "h-dup-iphone"];
const KEPT_HISTORY = HISTORY_ROWS.map((row) => row.id).filter(
  (id) => !DEDUPED_HISTORY.includes(id),
);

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

function historyItem(row) {
  return {
    id: row.id,
    at: NOW - row.ago,
    ip: row.ip,
    user_agent: row.ua,
    browser: row.browser,
    os: row.os,
    is_new_ip: row.isNew,
  };
}

const SESSIONS_MIXED = { items: SESSION_ROWS.map(sessionItem) };
const HISTORY_MIXED = { items: HISTORY_ROWS.map(historyItem) };
const SESSIONS_EMPTY = { items: [] };
const HISTORY_EMPTY = { items: [] };

/** 12 条会话 + 12 条历史 = 24 条，去重 0；合并后只应保留 12 行。 */
const LIMIT_SESSIONS = Array.from({ length: 12 }, (_, index) =>
  sessionItem({
    id: `limit-s-${index}`,
    ua:
      index === 0
        ? UA.macSafari
        : `Mozilla/5.0 (X11; Linux x86_64) ExtraDevice/${index}`,
    ip: `10.0.${index}.1`,
    created: 30 * 86400 + index,
    seen: 20 * 86400 + index * 60,
    current: index === 0,
  }),
);
const LIMIT_HISTORY = Array.from({ length: 12 }, (_, index) =>
  historyItem({
    id: `limit-h-${index}`,
    browser: "Chrome",
    os: "macOS",
    ip: `10.1.${index}.1`,
    ua: `Mozilla/5.0 (Macintosh) HistoryDevice/${index}`,
    ago: index * 60,
    isNew: false,
  }),
);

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

/** `sessions` / `history`：mixed / limit / empty / error。 */
async function mockApi(page, { sessions, history, serverError }) {
  const calls = { sessions: [], history: [] };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    if (p === "/api/v1/sessions") {
      calls.sessions.push(url.pathname);
      if (sessions === "error") return json(route, { error: serverError }, 500);
      if (sessions === "empty") return json(route, SESSIONS_EMPTY);
      if (sessions === "limit") return json(route, { items: LIMIT_SESSIONS });
      return json(route, SESSIONS_MIXED);
    }
    if (p === "/api/v1/me/login-history") {
      calls.history.push(url.pathname + url.search);
      if (history === "error") return json(route, { error: serverError }, 500);
      if (history === "empty") return json(route, HISTORY_EMPTY);
      if (history === "limit") return json(route, { items: LIMIT_HISTORY });
      return json(route, HISTORY_MIXED);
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
      return json(route, { status: "ok", version: "0.19.4", panel_name: "PierWave" });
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
    return json(route, { items: [] });
  });
  return calls;
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    title: "登录活动",
    kickOthers: "退出其他设备",
    historyUnavailable: "登录历史暂不可用",
    empty: "暂无登录记录",
    devicesError: "设备列表加载失败",
    retry: "重试",
    serverError: "无法连接数据库，请稍后重试",
  },
  en: {
    title: "Sign-in activity",
    kickOthers: "Sign out other devices",
    historyUnavailable: "Sign-in history is unavailable",
    empty: "No sign-in history yet",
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
  dedupe: {
    sessions: SESSION_ROWS.length,
    history: HISTORY_ROWS.length,
    droppedHistory: DEDUPED_HISTORY,
    keptHistory: KEPT_HISTORY,
    expectedRows: SESSION_ROWS.length + KEPT_HISTORY.length,
  },
};

/**
 * 改前（三行/两段布局）混合卡高度，来自上一轮 report.json：
 * 10 行内容时 1440 为 532px、390 为 504px。用于计算改后节省的高度。
 */
const BEFORE_CARD_HEIGHT = {
  "zh-CN-1440-light": 532,
  "zh-CN-1440-dark": 532,
  "zh-CN-390-light": 504,
  "zh-CN-390-dark": 504,
  "en-390-light": 504,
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
const LIST = '[data-slot="me-login-activity-list"]';
const ROW = '[data-slot="me-login-activity-row"]';
const SESSION_ROW = `${ROW}[data-kind="session"]`;
const HISTORY_ROW = `${ROW}[data-kind="history"]`;
const REVOKE_OTHERS = '[data-slot="me-revoke-others"]';
const REVOKE_ONE = '[data-slot="session-revoke"]';
const CURRENT_ROW = `${SESSION_ROW}[data-current="true"]`;
const HISTORY_UNAVAILABLE = '[data-slot="me-login-history-unavailable"]';
const HISTORY_RETRY = '[data-slot="me-login-history-retry"]';
const ALERT = '[data-slot="alert-dialog-content"]';

async function gotoMe(page) {
  // 不用 networkidle：页面有后台轮询，网络空闲可能永远等不到。
  await page.goto(`${BASE}/me`, {
    waitUntil: "domcontentloaded",
    timeout: 20_000,
  });
  await page.waitForSelector(CARD, { timeout: 10_000 });
}

async function waitForCard(page) {
  await page.waitForSelector(CARD, { timeout: 10_000 });
}

async function waitForRows(page, count) {
  await page.waitForFunction(
    ({ selector, expected }) =>
      document.querySelectorAll(selector).length === expected,
    { selector: ROW, expected: count },
    { timeout: 10_000 },
  );
  await page.waitForTimeout(200);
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
      dark: document.documentElement.classList.contains("dark"),
    };
  });
}

async function cardGeometry(card) {
  return card.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, x: rect.x };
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
      rectHeight: rect.height,
      maxHeight: style.maxHeight,
      overflowY: style.overflowY,
      tabIndex: el.getAttribute("tabindex"),
      ariaLabel: el.getAttribute("aria-label"),
      rows: el.querySelectorAll('[data-slot="me-login-activity-row"]').length,
      sessions: el.querySelectorAll('[data-kind="session"]').length,
      history: el.querySelectorAll('[data-kind="history"]').length,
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
  if (await page.locator(ALERT).count()) {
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

function noOverflow(size, width) {
  return (
    size.scrollWidth <= size.innerWidth + 1 &&
    (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1 &&
    size.innerWidth === width
  );
}

function expectCleanConsole(label, pageErrors, consoleErrors) {
  const unexpectedConsole = consoleErrors.filter(
    (message) => !/Failed to load resource/i.test(message),
  );
  check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
  check(
    `${label}: no unexpected console errors`,
    unexpectedConsole.length === 0,
    unexpectedConsole.join(" | ") || "none",
  );
}

/* ------------------------------------------------------------------ */
/* 主场景：混合时间线 + 去重 + 操作                                       */
/* ------------------------------------------------------------------ */

async function runMixed({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const label = `${locale} ${width}x${height} ${theme} (mixed)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, {
    sessions: "mixed",
    history: "mixed",
    serverError: copy.serverError,
  });
  const cap = width <= 390 ? 360 : 400;
  const metrics = {};

  try {
    await gotoMe(page);
    await waitForRows(page, report.dedupe.expectedRows);

    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const list = page.locator(LIST);
    const geom = await listGeometry(list);
    const cardBox = await cardGeometry(card);
    const size = await pageSize(page);
    metrics.card = cardBox;
    metrics.list = geom;
    metrics.size = size;

    const rowHeights = await page
      .locator(ROW)
      .evaluateAll((rows) =>
        rows.map((row) => Math.round(row.getBoundingClientRect().height * 10) / 10),
      );
    const maxRowHeight = Math.max(...rowHeights);
    const rowCap = width <= 390 ? 72 : 64;
    metrics.rowHeights = rowHeights;
    metrics.maxRowHeight = maxRowHeight;

    check(`${label}: exactly one sign-in card`, (await page.locator(CARD).count()) === 1, "");
    check(`${label}: exactly one activity list`, (await page.locator(LIST).count()) === 1, String(await page.locator(LIST).count()));
    check(`${label}: card has exactly one <ul>`, (await card.locator("ul").count()) === 1, String(await card.locator("ul").count()));
    check(
      `${label}: every row lives in the single list`,
      await page
        .locator(ROW)
        .evaluateAll((rows) =>
          rows.every((row) => row.closest('[data-slot="me-login-activity-list"]') !== null),
        ),
      "",
    );

    // 只有卡标题：两个小标题、两条 section、分隔线都不存在。
    check(`${label}: one card title`, (await card.locator('[data-slot="card-title"]').count()) === 1, "");
    check(`${label}: card title copy`, (await card.innerText()).includes(copy.title), "");
    check(`${label}: no section headings`, (await card.locator("h3").count()) === 0, String(await card.locator("h3").count()));
    check(
      `${label}: old headings and divider are gone`,
      (await page.locator('[data-slot="me-login-devices-heading"], [data-slot="me-login-history-heading"], [data-slot="me-login-divider"], [data-slot="me-login-devices-section"], [data-slot="me-login-history-section"]').count()) === 0,
      "",
    );

    // 行数与去重读数：5 会话 + (7 - 2) 历史 = 10 行。
    check(`${label}: merged row count`, geom.rows === report.dedupe.expectedRows, JSON.stringify({ rows: geom.rows, expected: report.dedupe.expectedRows }));
    check(`${label}: session rows`, geom.sessions === SESSION_ROWS.length, String(geom.sessions));
    check(`${label}: history rows after dedupe`, geom.history === KEPT_HISTORY.length, String(geom.history));
    for (const id of DEDUPED_HISTORY) {
      check(`${label}: deduped ${id} is absent`, (await page.locator(`[data-entry-id="${id}"]`).count()) === 0, "");
    }
    for (const id of KEPT_HISTORY) {
      check(`${label}: kept ${id} is present`, (await page.locator(`[data-entry-id="${id}"]`).count()) === 1, "");
    }
    check(
      `${label}: dedupe is UA + IP, not UA alone`,
      (await page.locator('[data-entry-id="h-safari-away"]').count()) === 1,
      "same UA but different IP must survive",
    );
    check(
      `${label}: current device is the first row`,
      (await page.locator(`${LIST} ${ROW}`).first().getAttribute("data-current")) === "true",
      "",
    );
    check(
      `${label}: new-IP badge appears exactly once`,
      (await page.locator('[data-slot="me-login-history-new-ip"]').count()) === 1,
      "",
    );
    check(
      `${label}: the numeric 1 is not treated as a new IP`,
      (await page.locator(`${HISTORY_ROW}[data-new-ip="true"]`).count()) === 1,
      "",
    );
    // 历史行仍展示浏览器 · OS、IP 与时间。
    check(
      `${label}: history row shows browser and OS`,
      (await page.locator('[data-entry-id="h-new-ip"]').innerText()).includes("Chrome"),
      await page.locator('[data-entry-id="h-new-ip"]').innerText(),
    );
    check(
      `${label}: history row shows the IP`,
      (await page.locator('[data-entry-id="h-new-ip"]').innerText()).includes("203.0.113.24"),
      "",
    );
    check(
      `${label}: missing browser / OS and IP use an em dash`,
      (await page.locator('[data-entry-id="h-unknown"]').innerText()).includes("— · —") &&
        (await page.locator('[data-entry-id="h-unknown"]').innerText()).includes("—"),
      await page.locator('[data-entry-id="h-unknown"]').innerText(),
    );

    // 当前设备没有退出；其余 4 台都有。
    check(
      `${label}: current device has no sign-out`,
      (await page.locator(`${CURRENT_ROW} ${REVOKE_ONE}`).count()) === 0,
      "",
    );
    check(
      `${label}: every non-current device keeps sign-out`,
      (await page.locator(REVOKE_ONE).count()) === SESSION_ROWS.length - 1,
      String(await page.locator(REVOKE_ONE).count()),
    );

    // 列表限高 + 卡内滚动 + 键盘可达。
    check(`${label}: list max-height is ${cap}px`, geom.maxHeight === `${cap}px`, geom.maxHeight);
    check(`${label}: list respects its cap`, geom.rectHeight <= cap + 1, JSON.stringify({ rectHeight: geom.rectHeight, cap }));
    check(
      `${label}: list overflows the cap`,
      geom.scrollHeight > geom.clientHeight + 1,
      JSON.stringify({ scrollHeight: geom.scrollHeight, clientHeight: geom.clientHeight }),
    );
    check(`${label}: scroll is on demand (auto)`, geom.overflowY === "auto", geom.overflowY);
    check(`${label}: list is keyboard focusable`, geom.tabIndex === "0", String(geom.tabIndex));
    check(`${label}: list has an aria label`, geom.ariaLabel === copy.title, String(geom.ariaLabel));
    check(
      `${label}: card heading sits outside the list`,
      (await card.locator('[data-slot="card-header"]').evaluate((el) => el.closest('[data-slot="me-login-activity-list"]') === null)),
      "",
    );

    check(`${label}: card fits the viewport horizontally`, cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1, JSON.stringify(cardBox));
    check(
      `${label}: every row is at most ${rowCap}px tall`,
      maxRowHeight <= rowCap + 0.5,
      JSON.stringify({ maxRowHeight, rowHeights }),
    );
    check(
      `${label}: rows are horizontal at sm+ / two lines at 390`,
      (await page.locator('[data-slot="login-session-mobile-meta"]').first().isVisible()) ===
        (width <= 390) &&
        (await page.locator('[data-slot="login-session-signed-in"]').first().isVisible()) ===
          (width > 390),
      JSON.stringify({ width }),
    );
    const beforeHeight = BEFORE_CARD_HEIGHT[`${locale}-${width}-${theme}`];
    check(
      `${label}: card is shorter than the three-line layout`,
      beforeHeight !== undefined && cardBox.height < beforeHeight,
      JSON.stringify({ before: beforeHeight, after: cardBox.height }),
    );
    metrics.beforeCardHeight = beforeHeight;
    metrics.heightDelta = beforeHeight === undefined ? null : beforeHeight - cardBox.height;
    check(`${label}: no horizontal overflow`, noOverflow(size, width), JSON.stringify(size));

    await screenshot(page, `page${suffix}-${width}-${theme}.png`);
    await screenshot(page, `card${suffix}-${width}-${theme}.png`, card);

    // 键盘：聚焦列表后 PageDown 滚动；焦点环只留 390 亮色一张。
    await list.focus();
    const focused = await page.evaluate(
      (selector) => document.activeElement === document.querySelector(selector),
      LIST,
    );
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(250);
    const keyScroll = await list.evaluate((el) => el.scrollTop);
    if (width === 390 && theme === "light" && locale === "zh-CN") {
      await screenshot(page, "focus-390-light.png", card);
    }
    await list.evaluate((el) => el.blur());
    check(`${label}: focus reaches the list`, focused, "not focused");
    check(`${label}: PageDown scrolls the list`, keyScroll > 0, String(keyScroll));

    // 滚到底能看全最后一行。
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(150);
    const bottom = await listGeometry(list);
    check(
      `${label}: list reaches the bottom`,
      bottom.scrollTop + bottom.clientHeight >= bottom.scrollHeight - 1,
      JSON.stringify({ scrollTop: bottom.scrollTop, clientHeight: bottom.clientHeight, scrollHeight: bottom.scrollHeight }),
    );
    await list.evaluate((el) => (el.scrollTop = 0));

    // 退出其他设备 / 单条退出都还能打开确认框。
    const others = page.locator(REVOKE_OTHERS);
    check(`${label}: sign-out-others is enabled`, await others.isEnabled(), "disabled");
    await others.click();
    await page.waitForSelector(ALERT, { state: "visible", timeout: 5_000 });
    check(
      `${label}: sign-out-others opens the confirmation`,
      (await page.locator(ALERT).innerText()).includes(copy.kickOthers),
      "",
    );
    await closeAlert(page);

    await page.locator(REVOKE_ONE).first().click();
    await page.waitForSelector(ALERT, { state: "visible", timeout: 5_000 });
    check(`${label}: single sign-out opens the confirmation`, (await page.locator(ALERT).count()) === 1, "");
    await closeAlert(page);

    check(`${label}: sessions endpoint called once`, calls.sessions.length === 1, JSON.stringify(calls.sessions));
    expectCleanConsole(label, pageErrors, consoleErrors);

    report.metrics[`mixed-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 上限：24 条数据 -> 12 行                                              */
/* ------------------------------------------------------------------ */

async function runLimit({ width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (limit 12)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  await mockApi(page, { sessions: "limit", history: "limit", serverError: copy.serverError });
  const metrics = {};

  try {
    await gotoMe(page);
    await waitForRows(page, 12);
    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const geom = await listGeometry(page.locator(LIST));
    metrics.list = geom;
    check(`${label}: exactly twelve rows`, geom.rows === 12, String(geom.rows));
    check(`${label}: only the current session is active in the window`, geom.sessions === 1, String(geom.sessions));
    check(`${label}: the newest history rows fill the rest`, geom.history === 11, String(geom.history));
    check(
      `${label}: the oldest history row is cut by the limit`,
      (await page.locator('[data-entry-id="limit-h-11"]').count()) === 0,
      "",
    );
    check(
      `${label}: the last kept history row is present`,
      (await page.locator('[data-entry-id="limit-h-10"]').count()) === 1,
      "",
    );
    check(
      `${label}: twelve rows still overflow the cap`,
      geom.scrollHeight > geom.clientHeight + 1,
      JSON.stringify({ scrollHeight: geom.scrollHeight, clientHeight: geom.clientHeight }),
    );
    const size = await pageSize(page);
    check(`${label}: no horizontal overflow`, noOverflow(size, width), JSON.stringify(size));
    await screenshot(page, `limit-card-${width}-${theme}.png`, card);
    expectCleanConsole(label, pageErrors, consoleErrors);
    report.metrics[`limit-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 历史失败：会话行照常，底部一行提示 + 重试                              */
/* ------------------------------------------------------------------ */

async function runHistoryError({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const label = `${locale} ${width}x${height} ${theme} (history error)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, {
    sessions: "mixed",
    history: "error",
    serverError: copy.serverError,
  });
  const metrics = {};

  try {
    await gotoMe(page);
    await waitForRows(page, SESSION_ROWS.length);
    await page.waitForSelector(HISTORY_UNAVAILABLE, { timeout: 10_000 });
    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);

    const footer = page.locator(HISTORY_UNAVAILABLE);
    check(`${label}: history warning is visible`, (await footer.count()) === 1, "");
    check(
      `${label}: warning copy`,
      (await footer.innerText()).includes(copy.historyUnavailable),
      await footer.innerText(),
    );
    check(
      `${label}: only the history footer shows an error`,
      (await page.locator('[data-slot="list-error"]').count()) === 0 && (await footer.count()) === 1,
      "",
    );
    check(
      `${label}: session rows survive a history failure`,
      (await page.locator(SESSION_ROW).count()) === SESSION_ROWS.length,
      String(await page.locator(SESSION_ROW).count()),
    );
    check(
      `${label}: history rows are absent while history is down`,
      (await page.locator(HISTORY_ROW).count()) === 0,
      "",
    );
    check(
      `${label}: device sign-out actions stay enabled`,
      (await page.locator(`${REVOKE_ONE}:enabled`).count()) === SESSION_ROWS.length - 1,
      "",
    );
    check(`${label}: sign-out-others stays enabled`, await page.locator(REVOKE_OTHERS).isEnabled(), "disabled");

    const before = calls.history.length;
    await page.locator(HISTORY_RETRY).click();
    await page.waitForTimeout(600);
    check(
      `${label}: retry refetches only history`,
      calls.history.length > before && calls.sessions.length === 1,
      JSON.stringify(calls),
    );

    const size = await pageSize(page);
    check(`${label}: no horizontal overflow`, noOverflow(size, width), JSON.stringify(size));
    await screenshot(page, `history-error-page${suffix}-${width}-${theme}.png`);
    await screenshot(page, `history-error-card${suffix}-${width}-${theme}.png`, card);
    expectCleanConsole(label, pageErrors, consoleErrors);
    metrics.card = await cardGeometry(card);
    report.metrics[`history-error-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 会话失败：整卡错误 + 重试                                             */
/* ------------------------------------------------------------------ */

async function runSessionsError({ width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (sessions error)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const calls = await mockApi(page, {
    sessions: "error",
    history: "mixed",
    serverError: copy.serverError,
  });
  const metrics = {};

  try {
    await gotoMe(page);
    await page.waitForSelector(`${CARD} [data-slot="list-error"]`, { timeout: 10_000 });
    await page.waitForTimeout(200);
    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();

    const errorText = await card.locator('[data-slot="list-error"]').innerText();
    metrics.card = await cardGeometry(card);
    check(`${label}: whole card shows the error`, errorText.includes(copy.devicesError), errorText);
    check(`${label}: no activity list while sessions are down`, (await page.locator(LIST).count()) === 0, "");
    check(`${label}: history rows do not leak in`, (await page.locator(HISTORY_ROW).count()) === 0, "");
    check(`${label}: no history footer in the card error state`, (await page.locator(HISTORY_UNAVAILABLE).count()) === 0, "");

    const size = await pageSize(page);
    check(`${label}: no horizontal overflow`, noOverflow(size, width), JSON.stringify(size));
    // 截图必须在重试之前：重试会短暂回到骨架屏，不能拿加载态冒充错误态。
    await screenshot(page, `sessions-error-card-${width}-${theme}.png`, card);

    const before = calls.sessions.length;
    await card.locator('[data-slot="list-error"] button').click();
    await page.waitForTimeout(600);
    check(
      `${label}: retry refetches sessions`,
      calls.sessions.length > before,
      JSON.stringify(calls),
    );
    expectCleanConsole(label, pageErrors, consoleErrors);
    report.metrics[`sessions-error-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 空态：单条空态，没有列表                                             */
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
  await mockApi(page, { sessions: "empty", history: "empty", serverError: copy.serverError });
  const metrics = {};

  try {
    await gotoMe(page);
    await page.waitForSelector(`${CARD} [data-slot="empty-state"]`, { timeout: 10_000 });
    await page.waitForTimeout(200);
    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    metrics.card = await cardGeometry(card);

    check(`${label}: one empty state only`, (await card.locator('[data-slot="empty-state"]').count()) === 1, String(await card.locator('[data-slot="empty-state"]').count()));
    check(`${label}: empty copy`, (await card.innerText()).includes(copy.empty), await card.innerText());
    check(`${label}: no activity list`, (await page.locator(LIST).count()) === 0, "");
    check(`${label}: no rows`, (await page.locator(ROW).count()) === 0, "");
    check(`${label}: sign-out-others is disabled`, await page.locator(REVOKE_OTHERS).isDisabled(), "enabled");
    check(`${label}: no history footer`, (await page.locator(HISTORY_UNAVAILABLE).count()) === 0, "");
    check(`${label}: no horizontal overflow`, noOverflow(await pageSize(page), width), "");
    await screenshot(page, `empty-card-${width}-${theme}.png`, card);
    expectCleanConsole(label, pageErrors, consoleErrors);
    report.metrics[`empty-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景编排                                                            */
/* ------------------------------------------------------------------ */

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["light", "dark"]) {
    await runMixed({ ...viewport, theme, locale: "zh-CN" });
  }
}

// 英文 390 亮色：卡标题、退出其他设备、历史提示在窄屏下的换行。
await runMixed({ width: 390, height: 844, theme: "light", locale: "en" });

await runLimit({ width: 1440, height: 900, theme: "light", locale: "zh-CN" });
await runLimit({ width: 390, height: 844, theme: "dark", locale: "zh-CN" });

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["light", "dark"]) {
    await runHistoryError({ ...viewport, theme, locale: "zh-CN" });
  }
}
await runHistoryError({ width: 390, height: 844, theme: "light", locale: "en" });

await runSessionsError({ width: 1440, height: 900, theme: "light", locale: "zh-CN" });
await runSessionsError({ width: 390, height: 844, theme: "dark", locale: "zh-CN" });

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  await runEmpty({ ...viewport, theme: "light", locale: "zh-CN" });
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

await browser.close();
server.close();

const failures = report.checks.filter((item) => !item.ok);
writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

const mixedEntries = Object.entries(report.metrics).filter(([key]) =>
  key.startsWith("mixed-"),
);
const desktopMixed = mixedEntries.find(([key]) => key.includes("-1440-"))?.[1];
const mobileMixed = mixedEntries.find(([key]) => key.includes("-390-"))?.[1];
const desktopCard = desktopMixed?.card.height ?? 0;
const mobileCard = mobileMixed?.card.height ?? 0;
const desktopRow = desktopMixed?.maxRowHeight ?? 0;
const mobileRow = mobileMixed?.maxRowHeight ?? 0;
const desktopBefore = desktopMixed?.beforeCardHeight ?? 0;
const mobileBefore = mobileMixed?.beforeCardHeight ?? 0;
const desktopDelta = desktopMixed?.heightDelta ?? 0;
const mobileDelta = mobileMixed?.heightDelta ?? 0;

const mixed = Object.entries(report.metrics)
  .filter(([key]) => key.startsWith("mixed-"))
  .map(
    ([key, value]) =>
      `${key}: ${value.list.rows} rows (${value.list.sessions} sessions + ${value.list.history} history), card ${Math.round(value.card.height)}px (before ${value.beforeCardHeight}px, -${Math.round(value.heightDelta)}px), max row ${value.maxRowHeight}px`,
  )
  .join("\n");

writeFileSync(
  path.join(OUT, "README.md"),
  `# 登录活动：一份横向时间线 / Sign-in activity: one horizontal time line

**中文**：\`/me\` 概览下方的登录卡是一份按时间倒序的列表。活跃会话行与历史
登录行混排：当前设备固定第一，其余按最近活跃 / 登录时间倒序，最多 12 行。

- **sm+ 单行**：设备名 + 当前设备徽章 ｜ IP（等宽）｜ 登录于 X ｜ 最后活跃 Y ｜
  右侧动作；五列 grid，列宽固定，长设备名只截断自己那一列；
- **390 两行**：第一行设备 + 徽章 + 退出；第二行 \`IP · 登录于 X · 活跃 Y\`；
- 历史行同样单行：浏览器 · OS ｜ IP ｜ 时间（右对齐）｜ 新 IP 徽章；
- 当前设备没有退出按钮；卡头保留「退出其他设备」；
- 历史行若与某条活跃会话 \`user_agent\`、\`ip\` 完全相同就不再单独出现
  （由会话行代表）；同 UA 不同 IP 仍保留。

**改前 / 改后卡高（10 行混合列表）**：

| 视口 | 改前三行布局 | 改后横向布局 | 节省 |
|---|---:|---:|---:|
| 1440 亮 / 暗 | ${Math.round(desktopBefore)}px | ${Math.round(desktopCard)}px | ${Math.round(desktopDelta)}px |
| 390 亮 / 暗 / 英文 | ${Math.round(mobileBefore)}px | ${Math.round(mobileCard)}px | ${Math.round(mobileDelta)}px |

行高：1440 最大 ${desktopRow}px（目标 ≤64），390 最大 ${mobileRow}px（目标 ≤72）。列表内容上限
12 行，视口限高 390 → 360px、sm+ → 400px，超出在卡内滚动。

- 去重读数 / Dedupe readout：会话 ${SESSION_ROWS.length} 条、历史 ${HISTORY_ROWS.length} 条，
  去掉 ${DEDUPED_HISTORY.length} 条重复（${DEDUPED_HISTORY.join(", ")}），
  混合列表应有 ${report.dedupe.expectedRows} 行；
- \`before/card-*.png\` / \`before/report.json\`：改前三行布局的卡与读数（同一份 fixture）；
- \`page-*.png\` / \`card-*.png\`：改后 1440 / 390、亮 / 暗的整页与卡；
- \`limit-card-*.png\`：24 条数据只保留 12 行；
- \`history-error-*.png\`：历史 500，会话行照常显示，底部一行「登录历史暂不可用」+ 重试；
- \`sessions-error-*.png\`：会话 500，整卡错误 + 重试；
- \`empty-card-*.png\`：单条空态；
- \`focus-390-light.png\`：列表键盘焦点环（PageDown 已滚动）。

\`report.json\` 的断言：卡内只有一个列表、没有两个小标题 / 分隔线 / 两条 section；
行高在 1440 ≤64px、390 ≤72px；390 显示第二行元信息、sm+ 显示独立列；卡高比改前
三行布局小；历史去重按 UA + IP 精确匹配；当前设备行没有退出按钮；「退出其他设备」
可打开确认框；列表 390 限高 360px / 1440 限高 400px、\`overflow-y: auto\`、
\`tabindex=0\` 且 PageDown 可滚；历史失败只出底部提示并只重拉历史，会话失败整卡
错误；空态只有一条；390 / 1440 全程无横向溢出、无未预期 console / page 错误。

**English**: The sign-in card under \`/me\` is one newest-first list mixing active
sessions and finished sign-ins. The current device is always first, the rest sort
by latest activity / sign-in time, at most 12 rows.

- **sm+ single row**: device + current-device badge | IP (monospace) | signed-in
  time | last-active time | action; a five-column grid with stable widths, so a
  long device name truncates only its own column;
- **390 two lines**: device + badge + sign-out on the first line, then
  \`IP · signed-in time · active time\`;
- history rows are one line: browser · OS | IP | time (right-aligned) | new-IP badge;
- the current device has no sign-out action; the card header keeps “Sign out other devices”;
- a history row whose \`user_agent\` and \`ip\` exactly match an active session is
  dropped (the session row represents it); same UA with a different IP survives.

**Card height, before / after (10-row mixed list)**:

| Viewport | Three-line layout | Horizontal layout | Saved |
|---|---:|---:|---:|
| 1440 light / dark | ${Math.round(desktopBefore)}px | ${Math.round(desktopCard)}px | ${Math.round(desktopDelta)}px |
| 390 light / dark / English | ${Math.round(mobileBefore)}px | ${Math.round(mobileCard)}px | ${Math.round(mobileDelta)}px |

Row heights: at most ${desktopRow}px at 1440 (target ≤64), ${mobileRow}px at 390 (target ≤72). The
list keeps at most 12 rows and is viewport-capped at 360px (390) / 400px (sm+),
scrolling inside the card.

- Dedupe: ${SESSION_ROWS.length} sessions + ${HISTORY_ROWS.length} history −
  ${DEDUPED_HISTORY.length} duplicates (${DEDUPED_HISTORY.join(", ")}) =
  ${report.dedupe.expectedRows} rows;
- \`before/card-*.png\` / \`before/report.json\`: the previous three-line card and
  readouts from the same fixture;
- \`page-*.png\` / \`card-*.png\`: full page and card at 1440 / 390, light / dark;
- \`limit-card-*.png\`: 24 records capped at 12 rows;
- \`history-error-*.png\`: history 500 while sessions stay usable, with a one-line
  “Sign-in history is unavailable” + retry footer;
- \`sessions-error-*.png\`: sessions 500 turns the whole card into an error + retry;
- \`empty-card-*.png\`: a single empty state;
- \`focus-390-light.png\`: keyboard focus ring on the list (PageDown already scrolled it).

Checks in \`report.json\`: one list and no section headings / divider / two
sections; every row ≤64px at 1440 and ≤72px at 390; the mobile meta line is shown
at 390 while separate columns are shown at sm+; the card is shorter than the
three-line layout; dedupe by exact UA + IP; no sign-out on the current device;
“Sign out other devices” opens its confirmation; the list is capped at 360px at
390 / 400px at 1440, uses \`overflow-y: auto\`, is focusable with PageDown
scrolling; a history failure only renders the footer and refetches history, while
a sessions failure errors the whole card; empty state is a single one; no
horizontal overflow and no unexpected console / page errors.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed

Mixed geometry:
\`\`\`
${mixed}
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
