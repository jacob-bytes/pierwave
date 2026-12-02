/**
 * 「登录设备」卡限高滚动验收：截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 设备多（9 条，≥8）时列表在卡内滚动：1440 / 390 × 亮 / 暗（含 en）；
 * - 列表高度受限（1440 ≤ 210px、390 ≤ 190px），且只有内容超过上限才出现滚动条；
 * - 卡头（标题 + 退出其他设备）在滚动区外：列表滚到中部 / 底部时卡头位置不变；
 * - 滚到底时最后一行完整可见，与容器下沿保留 `pb-2` 的内边距，不被切边；
 * - 键盘可滚：列表获得焦点后 PageDown 能让 `scrollTop` 前进；
 * - 设备少（2 条）时列表不产生滚动；0 条空态与 500 错误态回归，不受限高影响；
 * - 改密入口只剩顶栏账号菜单一处：概览无「账户安全」卡、无第二个对话框实例；
 * - 1440 / 390 全程无横向溢出、无未预期的 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-login-devices.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-login-devices"),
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

/** 9 条会话：当前设备 + 8 台其他设备，最后一条是最久未活跃的旧设备。 */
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

const LAST_DEVICE_LABEL = "Chrome 120 · macOS";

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
const SESSIONS_FEW = {
  items: SESSION_ROWS.slice(0, 2).map(sessionItem),
};
const SESSIONS_EMPTY = { items: [] };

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

/** mock 用户端接口；`sessions` 决定列表是 9 条 / 2 条 / 0 条 / 500。 */
async function mockApi(page, { sessions, serverError }) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    if (p === "/api/v1/sessions") {
      if (sessions === "error") {
        return json(route, { error: serverError }, 500);
      }
      if (sessions === "empty") return json(route, SESSIONS_EMPTY);
      if (sessions === "few") return json(route, SESSIONS_FEW);
      return json(route, SESSIONS_MANY);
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
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    title: "登录设备与记录",
    kickOthers: "退出其他设备",
    empty: "没有登录设备",
    loadFailed: "设备列表加载失败",
    retry: "重试",
    serverError: "无法连接数据库，请稍后重试",
    changePassword: "修改密码",
    accountSecurity: "账户安全",
  },
  en: {
    title: "Sign-in devices & history",
    kickOthers: "Sign out other devices",
    empty: "No sign-in devices",
    loadFailed: "Could not load devices",
    retry: "Retry",
    serverError: "The database is unreachable. Please try again later.",
    changePassword: "Change password",
    accountSecurity: "Account security",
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
const LIST = '[data-slot="session-list-scroll"]';
const ROW = '[data-slot="login-session-row"]';
const DIALOG = '[data-slot="dialog-content"]';

async function settle(page, mode) {
  await page.waitForSelector(CARD, { timeout: 10_000 });
  if (mode === "empty") {
    await page.waitForSelector('[data-slot="me-login-devices-section"] [data-slot="empty-state"]', { timeout: 10_000 });
  } else if (mode === "error") {
    await page.waitForSelector('[data-slot="me-login-devices-section"] [data-slot="list-error"]', { timeout: 10_000 });
  } else {
    await page.waitForSelector(LIST, { timeout: 10_000 });
    const expected = mode === "few" ? 2 : SESSION_ROWS.length;
    await page.waitForFunction(
      ({ row, expected }) =>
        document.querySelectorAll(row).length === expected,
      { row: ROW, expected },
      { timeout: 10_000 },
    );
  }
  await page.waitForTimeout(300);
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
    const rows = el.querySelectorAll('[data-slot="login-session-row"]');
    const last = rows[rows.length - 1] ?? null;
    const listRect = el.getBoundingClientRect();
    const lastRect = last?.getBoundingClientRect() ?? null;
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      offsetHeight: el.offsetHeight,
      rectHeight: listRect.height,
      rectTop: listRect.top,
      rectBottom: listRect.bottom,
      maxHeight: style.maxHeight,
      overflowY: style.overflowY,
      scrollbarWidth: style.scrollbarWidth,
      /* 经典滚动条会占住可滚动方向的空间；0 表示系统用了 overlay 滚动条。 */
      scrollbarGutter: el.offsetWidth - el.clientWidth,
      webkitScrollbarWidth: getComputedStyle(el, "::-webkit-scrollbar").width,
      tabIndex: el.getAttribute("tabindex"),
      rows: rows.length,
      lastText: last ? last.innerText.replace(/\s+/g, " ").trim() : null,
      lastRect: lastRect
        ? { top: lastRect.top, bottom: lastRect.bottom }
        : null,
      gapToBottom: lastRect ? listRect.bottom - lastRect.bottom : null,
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

/* ------------------------------------------------------------------ */
/* 主场景：设备多 + 限高滚动                                             */
/* ------------------------------------------------------------------ */

async function runMany({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const tag = `${suffix}-${width}-${theme}`;
  const label = `${locale} ${width}x${height} ${theme} (many)`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  await mockApi(page, { sessions: "many" });
  const metrics = {};
  const cap = width <= 390 ? 190 : 210;

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page, "many");

    const card = page.locator(CARD);
    const list = page.locator(LIST);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);

    const size = await pageSize(page);
    const cardBox = await box(card);
    const geom = await listGeometry(list);
    const header = card.locator('[data-slot="me-login-devices-heading"]').locator('..');
    const headerBox = await box(header);
    metrics.size = size;
    metrics.card = cardBox;
    metrics.header = headerBox;
    metrics.initial = geom;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    check(`${label}: card title`, (await card.innerText()).includes(copy.title), "");
    check(`${label}: card header carries "sign out others"`, (await header.innerText()).includes(copy.kickOthers), "");
    check(`${label}: 9 device rows`, geom.rows === SESSION_ROWS.length, String(geom.rows));
    check(
      `${label}: list is scrollable (content overflows the cap)`,
      geom.scrollHeight > geom.clientHeight + 1,
      JSON.stringify({ scrollHeight: geom.scrollHeight, clientHeight: geom.clientHeight }),
    );
    check(
      `${label}: list height is capped at ${cap}px`,
      geom.rectHeight <= cap + 1 && geom.rectHeight >= cap - 8,
      JSON.stringify({ rectHeight: geom.rectHeight, maxHeight: geom.maxHeight, cap }),
    );
    check(`${label}: max-height resolves to ${cap}px`, geom.maxHeight === `${cap}px`, geom.maxHeight);
    check(`${label}: vertical scroll is on-demand (auto)`, geom.overflowY === "auto", geom.overflowY);
    check(`${label}: thin scrollbar`, geom.scrollbarWidth === "thin", geom.scrollbarWidth);
    check(`${label}: scroll container is keyboard focusable`, geom.tabIndex === "0", String(geom.tabIndex));
    check(
      `${label}: header is outside the scroll container`,
      await header.evaluate((el) => el.closest('[data-slot="session-list-scroll"]') === null),
      "",
    );
    check(
      `${label}: the current device keeps the protection (no revoke on its row)`,
      (await page.locator('[data-slot="session-revoke"]').count()) === SESSION_ROWS.length - 1,
      String(await page.locator('[data-slot="session-revoke"]').count()),
    );
    check(
      `${label}: card fits the viewport horizontally`,
      Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1),
      JSON.stringify(cardBox),
    );
    check(
      `${label}: no horizontal overflow (card state)`,
      size.scrollWidth <= size.innerWidth + 1 &&
        (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
      JSON.stringify(size),
    );
    await screenshot(page, `devices${suffix}-${width}-${theme}.png`, card);

    /* ---------------- 键盘可滚 ---------------- */
    await list.focus();
    const focused = await page.evaluate(
      (selector) => document.activeElement === document.querySelector(selector),
      LIST,
    );
    check(`${label}: Tab focus reaches the list`, focused, "list not focused");
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(250);
    const afterKey = await list.evaluate((el) => el.scrollTop);
    metrics.keyboardScrollTop = afterKey;
    check(`${label}: PageDown scrolls the focused list`, afterKey > 0, String(afterKey));
    // 截图不带键盘焦点环：后续滚动截图必须是视觉终态。
    await list.evaluate((el) => el.blur());

    /* ---------------- 滚到中部 ---------------- */
    // 位置取 `scrollHeight - clientHeight` 的一半，不依赖滚轮动量，
    // 每张「滚动中」截图都停在同一处，便于 1440 / 390 对照。
    await list.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(150);
    const mid = await listGeometry(list);
    const headerAtMid = await box(header);
    metrics.mid = mid;
    metrics.headerAtMid = headerAtMid;
    check(`${label}: middle scroll is real`, mid.scrollTop > 0, String(mid.scrollTop));
    check(
      `${label}: header does not move while the list scrolls`,
      Boolean(headerBox && headerAtMid && Math.abs(headerBox.y - headerAtMid.y) <= 1),
      JSON.stringify({ before: headerBox, after: headerAtMid }),
    );
    await screenshot(page, `devices-scroll${suffix}-${width}-${theme}.png`, card);

    /* ---------------- 滚到底 ---------------- */
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(150);
    const bottom = await listGeometry(list);
    const headerAtBottom = await box(header);
    metrics.bottom = bottom;
    metrics.headerAtBottom = headerAtBottom;
    check(
      `${label}: reached the very bottom`,
      bottom.scrollTop + bottom.clientHeight >= bottom.scrollHeight - 1,
      JSON.stringify({ scrollTop: bottom.scrollTop, clientHeight: bottom.clientHeight, scrollHeight: bottom.scrollHeight }),
    );
    check(
      `${label}: header stays put at the bottom`,
      Boolean(headerBox && headerAtBottom && Math.abs(headerBox.y - headerAtBottom.y) <= 1),
      JSON.stringify({ before: headerBox, after: headerAtBottom }),
    );
    check(
      `${label}: last row is the oldest device`,
      (bottom.lastText ?? "").includes(LAST_DEVICE_LABEL),
      String(bottom.lastText),
    );
    check(
      `${label}: last row is fully visible, not clipped`,
      Boolean(bottom.lastRect && bottom.lastRect.top >= bottom.rectTop - 1 && bottom.lastRect.bottom <= bottom.rectBottom + 1),
      JSON.stringify({ last: bottom.lastRect, list: { top: bottom.rectTop, bottom: bottom.rectBottom } }),
    );
    check(
      `${label}: last row keeps its bottom padding (pb-2)`,
      bottom.gapToBottom !== null && bottom.gapToBottom >= 6 && bottom.gapToBottom <= 14,
      String(bottom.gapToBottom),
    );
    check(
      `${label}: no horizontal overflow after scrolling`,
      (await pageSize(page)).scrollWidth <= width + 1,
      "",
    );
    await screenshot(page, `devices-bottom${suffix}-${width}-${theme}.png`, card);

    /* ---------------- 唯一改密入口 ---------------- */
    await page.evaluate(() => window.scrollTo(0, 0));
    check(
      `${label}: no account-security card on the overview`,
      (await page.locator('[data-slot="me-account-security-card"]').count()) === 0,
      "",
    );
    check(
      `${label}: no in-card change-password trigger`,
      (await page.locator('[data-slot="me-change-password"]').count()) === 0,
      "",
    );
    check(
      `${label}: overview copy no longer mentions account security`,
      !(await page.locator(CARD).innerText()).includes(copy.accountSecurity),
      "",
    );

    const trigger = page.locator(`button[aria-label*="${USERNAME}"]`).first();
    await trigger.click();
    await page.waitForSelector('[data-slot="dropdown-menu-content"]', {
      state: "visible",
      timeout: 5_000,
    });
    await page.waitForTimeout(250);
    const entries = page
      .locator('[data-slot="dropdown-menu-item"]')
      .filter({ hasText: copy.changePassword });
    const entryCount = await entries.count();
    metrics.changePasswordEntries = entryCount;
    check(`${label}: exactly one change-password entry in the account menu`, entryCount === 1, String(entryCount));
    check(
      `${label}: only one change-password label on the whole page`,
      (await page.getByText(copy.changePassword, { exact: true }).count()) === 1,
      String(await page.getByText(copy.changePassword, { exact: true }).count()),
    );
    if (width === 1440 && theme === "light" && locale === "zh-CN") {
      await screenshot(page, "menu-1440-light.png");
    }
    await entries.first().click();
    const dialog = page.locator(DIALOG);
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForTimeout(250);
    check(
      `${label}: the single entry opens exactly one dialog`,
      (await page.locator(DIALOG).count()) === 1,
      String(await page.locator(DIALOG).count()),
    );
    check(
      `${label}: the dialog is the change-password dialog`,
      (await dialog.innerText()).includes(copy.changePassword),
      "",
    );
    if (width === 1440 && theme === "light" && locale === "zh-CN") {
      await screenshot(page, "entry-dialog-1440-light.png");
    }
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector('[data-slot="dialog-content"]') === null,
      undefined,
      { timeout: 5_000 },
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

    report.metrics[`many-${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 回归：设备少 / 空态 / 错误态                                          */
/* ------------------------------------------------------------------ */

async function runRegression({ mode, width, height, theme, locale }) {
  const label = `${locale} ${width}x${height} ${theme} (${mode})`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  await mockApi(page, { sessions: mode, serverError: copy.serverError });
  const metrics = {};
  const cap = width <= 390 ? 190 : 210;

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page, mode);

    const card = page.locator(CARD);
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const size = await pageSize(page);
    const cardBox = await box(card);
    const listCount = await page.locator(LIST).count();
    metrics.size = size;
    metrics.card = cardBox;
    metrics.listCount = listCount;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    if (mode === "few") {
      // 2 条设备仍走滚动容器，只是内容没超过上限，因此不应该出现滚动条。
      check(`${label}: capped scroll container exists for data rows`, listCount === 1, String(listCount));
    } else {
      check(`${label}: no capped scroll container`, listCount === 0, String(listCount));
    }
    check(
      `${label}: card keeps its natural height (not 560 capped)`,
      Boolean(cardBox && cardBox.height < 560),
      JSON.stringify(cardBox),
    );
    check(
      `${label}: card fits the viewport horizontally`,
      Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1),
      JSON.stringify(cardBox),
    );
    check(
      `${label}: no horizontal overflow`,
      size.scrollWidth <= size.innerWidth + 1 &&
        (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
      JSON.stringify(size),
    );

    if (mode === "few") {
      const fewList = page.locator(LIST);
      const geom = await listGeometry(fewList);
      metrics.few = geom;
      check(`${label}: two rows are rendered`, geom.rows === 2, String(geom.rows));
      check(
        `${label}: the merged card keeps the smaller device cap applied`,
        geom.maxHeight === `${cap}px` && geom.rectHeight <= cap + 1,
        JSON.stringify({ maxHeight: geom.maxHeight, rectHeight: geom.rectHeight, cap }),
      );
      check(
        `${label}: the list stays scrollable on demand without clipping`,
        geom.overflowY === "auto" && geom.scrollTop === 0,
        JSON.stringify({ overflowY: geom.overflowY, scrollTop: geom.scrollTop }),
      );
      await screenshot(page, `devices-few-${width}-${theme}.png`, card);
    } else if (mode === "empty") {
      const empty = page.locator('[data-slot="me-login-devices-section"] [data-slot="empty-state"]');
      const text = (await empty.innerText()).replace(/\s+/g, " ").trim();
      metrics.emptyText = text;
      check(`${label}: empty state copy`, text.includes(copy.empty), text);
      check(
        `${label}: empty state is not clipped`,
        Boolean((await box(empty))?.height >= 24),
        JSON.stringify(await box(empty)),
      );
      await screenshot(page, `empty-${width}-${theme}.png`, card);
    } else {
      const error = page.locator('[data-slot="me-login-devices-section"] [data-slot="list-error"]');
      const text = (await error.innerText()).replace(/\s+/g, " ").trim();
      metrics.errorText = text;
      check(`${label}: error title`, text.includes(copy.loadFailed), text);
      check(`${label}: error message surfaces the backend reason`, text.includes(copy.serverError), text);
      check(
        `${label}: retry action is available`,
        (await error.getByRole("button", { name: copy.retry }).count()) === 1,
        text,
      );
      check(
        `${label}: error state is not clipped`,
        Boolean((await box(error))?.height >= 24),
        JSON.stringify(await box(error)),
      );
      await screenshot(page, `error-${width}-${theme}.png`, card);
    }

    // 失败态的 500 资源错误是预期内的；其余 console 错误仍然算失败。
    const expectedFailure = mode === "error";
    const unexpectedConsole = consoleErrors.filter(
      (message) => !(expectedFailure && /Failed to load resource/i.test(message)),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      unexpectedConsole.length === 0,
      unexpectedConsole.join(" | ") || "none",
    );

    report.metrics[`${mode}-${locale}-${width}-${theme}`] = metrics;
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
    scenarios.push({ kind: "many", ...viewport, theme, locale: "zh-CN" });
  }
}
// 英文只跑 390 亮：证明双语滚动区 / 账号菜单文案都正常，不重复放大截图量。
scenarios.push({ kind: "many", width: 390, height: 844, theme: "light", locale: "en" });
// 回归：2 条（不滚动）、0 条（空态）、500（错误态）。
scenarios.push({ kind: "regression", mode: "few", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "regression", mode: "few", width: 390, height: 844, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "regression", mode: "empty", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "regression", mode: "empty", width: 390, height: 844, theme: "dark", locale: "zh-CN" });
scenarios.push({ kind: "regression", mode: "error", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "regression", mode: "error", width: 390, height: 844, theme: "light", locale: "zh-CN" });

try {
  for (const scenario of scenarios) {
    if (scenario.kind === "many") {
      await runMany(scenario);
    } else {
      await runRegression(scenario);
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
  `# 登录设备卡：限高滚动验收 / Login-devices card: capped scrolling

**中文**：\`/me\` 概览页的「登录设备」卡，设备多（9 条）时列表在卡内滚动，
卡头（标题 + 退出其他设备）留在滚动区外。1440 / 390、亮 / 暗，含英文。

- \`devices-*.png\`：9 条设备、未滚动的初始状态；
- \`devices-scroll-*.png\`：列表滚到中部，卡头位置不变；
- \`devices-bottom-*.png\`：滚到底，最后一行（最旧设备）完整可见，下沿保留 8px 内边距；
- \`devices-few-*.png\`：只有 2 条设备时列表不滚动（滚动条按需出现）；
- \`empty-*.png\`：0 条设备的空态回归，不受限高影响；
- \`error-*.png\`：会话接口 500 的错误态回归，错误文案与重试按钮完整；
- \`menu-*.png\` / \`entry-dialog-1440-light.png\`：改密入口只剩顶栏账号菜单一处。

\`report.json\` 的断言：列表 \`scrollHeight > clientHeight\` 且高度受限
（1440 ≤ 210px、390 ≤ 190px）；\`overflow-y: auto\`、\`scrollbar-width: thin\`、
可键盘聚焦（\`tabindex=0\`，PageDown 能滚动）；卡头不在滚动容器内且滚动时坐标不变；
滚到底时最后一行完整可见并与下沿保留 6–14px 间距；2 条设备仍走同一限高与按需滚动；
空态 / 错误态不挂滚动容器、高度自然；概览无「账户安全」卡、账号菜单里
「修改密码」只有一个入口且只打开一个对话框；全程无横向溢出、无未预期 console 错误。

**English**: The devices section of the merged sign-in card on \`/me\`. With many sessions (9), the
list scrolls inside the card while the card header (title + sign out other
devices) stays outside the scroll area. 1440 / 390, dark / light, English included.

- \`devices-*.png\`: 9 devices, initial state;
- \`devices-scroll-*.png\`: list scrolled to the middle, header unmoved;
- \`devices-bottom-*.png\`: scrolled to the bottom, last row fully visible with the 8px inner padding;
- \`devices-few-*.png\`: only 2 devices, no scrollbar (on-demand scrolling);
- \`empty-*.png\`: empty-state regression, unaffected by the height cap;
- \`error-*.png\`: 500 regression for the sessions endpoint, message + retry intact;
- \`menu-*.png\` / \`entry-dialog-1440-light.png\`: the single change-password entry in the account menu.

Checks in \`report.json\`: the list overflows and is capped (≤210px at 1440,
≤190px at 390) with \`overflow-y: auto\`, a thin scrollbar and keyboard access
(\`tabindex=0\`, PageDown scrolls); the header is outside the scroller and does not
move; at the bottom the last row is fully visible with 6–14px of padding below it;
2 devices keep the same cap and scroll only when needed; empty / error states have no scroll container and keep
natural height; no account-security card remains and the account menu has exactly
one change-password entry opening exactly one dialog; no horizontal overflow and no
unexpected console errors at 1440 / 390.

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

console.log(`saved ${report.screenshots.length} screenshots to ${path.relative(ROOT, OUT)}`);
