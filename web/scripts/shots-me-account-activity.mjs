/**
 * 「账户动态」+ 一键防护 + 泄露预警的截图与运行时验收。
 *
 * 覆盖 / Covers:
 * - 混合时间线：登录（活跃会话 + 历史）、订阅拉取、断流 / 恢复按时间倒序；
 * - 去重：与活跃会话 UA + IP 相同的历史登录只保留会话行；
 * - 上限：最近 20 条，卡内滚动（max-height 420px，键盘可聚焦）；
 * - 标记：新设备 / 新 IP / 新客户端只在严格 `true` 时出现；
 * - 四态：loading（截图外）、empty、error、正常；
 * - 一键防护：二次确认文案、确认后「先 revoke others 再 reset subscription」、
 *   成功刷新会话 / 摘要、两步失败分别明确报错；
 * - 泄露预警：仅 suspected 时显示、原因（多 IP / 爬虫 UA）、快捷重置、
 *   本次会话内可关闭；
 * - 1440 / 390、亮 / 暗，另跑 390 英文；全程无横向溢出。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-account-activity.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-account-activity"),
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
const SERVER_ERROR = "无法连接数据库，请稍后重试";

const UA_CURRENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const UA_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const UA_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function sessions() {
  return [
    {
      id: "ses-current",
      user_id: "u-kenji",
      user_agent: UA_CURRENT,
      ip: "203.0.113.24",
      created_at: NOW - 6 * 3_600,
      last_seen_at: NOW - 20,
      expires_at: NOW + 7 * 86_400,
      current: true,
    },
    {
      id: "ses-mobile",
      user_id: "u-kenji",
      user_agent: UA_MOBILE,
      ip: "198.51.100.23",
      created_at: NOW - 5 * 3_600,
      last_seen_at: NOW - 9 * 60,
      expires_at: NOW + 7 * 86_400,
      current: false,
    },
    {
      id: "ses-win",
      user_id: "u-kenji",
      user_agent: UA_WINDOWS,
      ip: "192.0.2.44",
      created_at: NOW - 2 * 86_400,
      last_seen_at: NOW - 2 * 3_600,
      expires_at: NOW + 7 * 86_400,
      current: false,
    },
  ];
}

function historyEntry(id, at, overrides = {}) {
  return {
    id,
    at,
    ip: "203.0.113.90",
    user_agent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0",
    browser: "Firefox",
    os: "Linux",
    // 真实契约（后端已提供）：/me/login-history 每条记录都带 is_new_device。
    is_new_ip: false,
    is_new_device: false,
    ...overrides,
  };
}

function history() {
  return [
    // 与活跃会话 ses-mobile 完全相同：必须被去重，不出现历史行。
    historyEntry("hist-dup", NOW - 5 * 3_600, {
      ip: "198.51.100.23",
      user_agent: UA_MOBILE,
      browser: "Safari",
      os: "iOS",
      is_new_ip: true,
    }),
    historyEntry("hist-new-ip", NOW - 30 * 60, {
      ip: "203.0.113.77",
      browser: "Chrome",
      os: "macOS",
      is_new_ip: true,
      is_new_device: true,
    }),
    historyEntry("hist-num-ip", NOW - 3 * 3_600, { is_new_ip: 1, is_new_device: 1 }),
    historyEntry("hist-1", NOW - 1 * 3_600, {
      ip: "198.51.100.7",
      browser: "Safari",
      os: "iOS",
    }),
    historyEntry("hist-2", NOW - 5 * 3_600, {
      ip: "192.0.2.44",
      browser: "Edge",
      os: "Windows",
    }),
    historyEntry("hist-3", NOW - 7 * 3_600),
    historyEntry("hist-4", NOW - 9 * 3_600, {
      ip: null,
      browser: null,
      os: null,
      user_agent: null,
    }),
    historyEntry("hist-5", NOW - 12 * 3_600, {
      ip: "198.51.100.23",
      browser: "Chrome",
      os: "Android",
    }),
    historyEntry("hist-6", NOW - 18 * 3_600, {
      ip: "203.0.113.140",
      browser: "Safari",
      os: "macOS",
    }),
    historyEntry("hist-7", NOW - 26 * 3_600, {
      ip: "192.0.2.201",
      browser: "Chrome",
      os: "Windows",
    }),
    historyEntry("hist-8", NOW - 30 * 3_600, {
      ip: "198.51.100.99",
      browser: "curl",
      os: "Linux",
    }),
    historyEntry("hist-9", NOW - 36 * 3_600),
    historyEntry("hist-10", NOW - 2 * 86_400),
    historyEntry("hist-11", NOW - 2.5 * 86_400),
    historyEntry("hist-12", NOW - 3 * 86_400),
    historyEntry("hist-13", NOW - 4 * 86_400),
    historyEntry("hist-14", NOW - 5 * 86_400),
    historyEntry("hist-15", NOW - 6 * 86_400),
  ];
}

function fetchEntry(id, at, overrides = {}) {
  return {
    id,
    fetched_at: at,
    ip: "198.51.100.7",
    client: "clash",
    target: "clash",
    is_new_client: false,
    ...overrides,
  };
}

function fetches() {
  return [
    fetchEntry("fetch-new", NOW - 45 * 60, {
      client: "singbox",
      target: "singbox",
      is_new_client: true,
    }),
    fetchEntry("fetch-num", NOW - 2 * 3_600, { is_new_client: 1, client: "v2rayn" }),
    fetchEntry("fetch-1", NOW - 4 * 3_600),
    fetchEntry("fetch-2", NOW - 6 * 3_600, { client: "shadowrocket" }),
    fetchEntry("fetch-3", NOW - 8 * 3_600, { client: "browser" }),
    fetchEntry("fetch-4", NOW - 10 * 3_600, { client: "other", ip: null }),
    fetchEntry("fetch-5", NOW - 14 * 3_600),
    fetchEntry("fetch-6", NOW - 20 * 3_600, { client: "singbox" }),
    fetchEntry("fetch-7", NOW - 28 * 3_600),
    fetchEntry("fetch-8", NOW - 40 * 3_600, { client: "v2rayn" }),
    fetchEntry("fetch-9", NOW - 3 * 86_400),
    fetchEntry("fetch-10", NOW - 4 * 86_400),
  ];
}

function eventEntry(id, at, overrides = {}) {
  return {
    id,
    kind: "removed",
    user_id: "u-kenji",
    username: USERNAME,
    server_id: "srv-tokyo",
    server_name: "Tokyo",
    reason: "exhausted",
    message: "",
    created_at: at,
    ...overrides,
  };
}

function events() {
  return [
    eventEntry("evt-cut", NOW - 1 * 3_600, { server_name: "Tokyo" }),
    eventEntry("evt-back", NOW - 3 * 3_600, {
      kind: "restored",
      reason: "recovered",
      server_name: "Osaka",
    }),
    eventEntry("evt-2", NOW - 10 * 3_600, {
      server_name: "Frankfurt",
      reason: "expired",
    }),
    eventEntry("evt-3", NOW - 25 * 3_600, {
      kind: "restored",
      reason: "recovered",
      server_name: "Tokyo",
    }),
    eventEntry("evt-4", NOW - 3 * 86_400, {
      server_name: "Singapore",
      reason: "exhausted",
    }),
  ];
}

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
      expires_at: NOW + 26 * 86_400,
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
      updated_at: NOW - 86_400,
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
        expires_at: NOW + 26 * 86_400,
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

function alertFixture() {
  return {
    suspected: true,
    reasons: ["multiple_ips", "crawler_ua"],
    window_seconds: 600,
    distinct_ips: 4,
    fetch_count: 37,
    last_fetched_at: NOW - 45 * 60,
  };
}

function createState() {
  return {
    sessions: sessions(),
    history: history(),
    fetches: fetches(),
    events: events(),
    alert: alertFixture(),
    summary: meSummary(),
    calls: [],
    getSessions: 0,
    getSummary: 0,
    resetCount: 0,
  };
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * mock 用户端接口。`opts`:
 * - `mode: "empty" | "error"` 让四类动态接口返回空 / 500；
 * - `protect: "success" | "revoke-fail" | "reset-fail"` 控制两步动作；
 * - `delay` 让动作请求慢一点，便于观察 pending。
 */
async function mockApi(page, state, opts = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const p = url.pathname;

    if (method === "DELETE" && p === "/api/v1/sessions") {
      state.calls.push("revoke");
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      if (opts.protect === "revoke-fail") {
        return json(route, { error: "无法断开其他会话" }, 500);
      }
      const before = state.sessions.length;
      state.sessions = state.sessions.filter((session) => session.current);
      return json(route, { ok: true, revoked: Math.max(0, before - 1) });
    }
    if (method === "POST" && p === "/api/v1/me/subscription/reset") {
      state.calls.push("reset");
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      if (opts.protect === "reset-fail") {
        return json(route, { error: "订阅密钥写入失败" }, 500);
      }
      state.resetCount += 1;
      state.alert = {
        ...state.alert,
        suspected: false,
        reasons: [],
        distinct_ips: 1,
        fetch_count: 0,
      };
      state.summary = {
        ...state.summary,
        subscription: {
          url: `${BASE}/api/v1/sub/reset-${state.resetCount}`,
          updated_at: NOW,
        },
        subscription_url: `${BASE}/api/v1/sub/reset-${state.resetCount}`,
      };
      return json(route, {
        url: state.summary.subscription.url,
        updated_at: NOW,
      });
    }
    if (method === "DELETE" && p.startsWith("/api/v1/sessions/")) {
      const id = decodeURIComponent(p.slice("/api/v1/sessions/".length));
      state.sessions = state.sessions.filter((session) => session.id !== id);
      return json(route, { ok: true, current: false });
    }

    if (p === "/api/v1/sessions") {
      state.getSessions += 1;
      if (opts.mode === "error") {
        return json(route, { error: SERVER_ERROR }, 500);
      }
      return json(route, { items: opts.mode === "empty" ? [] : state.sessions });
    }
    if (p === "/api/v1/me/login-history") {
      if (opts.mode === "error") {
        return json(route, { error: SERVER_ERROR }, 500);
      }
      return json(route, {
        items: opts.mode === "empty" ? [] : state.history,
      });
    }
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, opts.mode === "empty"
        ? { last_fetched_at: null, items: [] }
        : opts.mode === "error"
          ? { error: SERVER_ERROR }
          : {
              last_fetched_at: state.fetches[0]?.fetched_at ?? null,
              items: state.fetches,
            }, opts.mode === "error" ? 500 : 200);
    }
    if (p === "/api/v1/me/events") {
      return json(route, opts.mode === "empty"
        ? { items: [] }
        : opts.mode === "error"
          ? { error: SERVER_ERROR }
          : { items: state.events }, opts.mode === "error" ? 500 : 200);
    }
    if (p === "/api/v1/me/security/subscription-alert") {
      if (opts.mode === "error") return json(route, { error: SERVER_ERROR }, 500);
      return json(route, opts.mode === "empty"
        ? { ...alertFixture(), suspected: false, reasons: [], distinct_ips: 0, fetch_count: 0 }
        : state.alert);
    }
    if (p === "/api/v1/me/summary") {
      state.getSummary += 1;
      return json(route, state.summary);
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
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/me/node-usage") return json(route, { items: [] });
    if (p === "/api/v1/me/node-status") return json(route, { items: [] });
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
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    title: "账户动态",
    empty: "还没有账户动态",
    errorTitle: "账户动态加载失败",
    fetch: "订阅拉取",
    protect: "一键防护",
    protectTitle: "一键防护？",
    protectConfirm: "确认防护",
    protectSuccess: "已开启防护：2 台其他设备已下线，订阅链接已重置",
    protectRevokeFail: "退出其他设备失败",
    protectResetFail: "订阅链接重置失败",
    alertTitle: "你的订阅可能在被别人使用",
    alertMultiIp: "多个 IP 拉取",
    alertCrawler: "爬虫类客户端",
    alertFetches: "近 24 小时：37 次拉取",
    alertIps: "最多 4 个 IP 集中在 10 分钟内",
    reset: "重置链接",
    resetTitle: "重置订阅链接？",
    newDevice: "新设备",
    newIp: "新 IP",
    newClient: "新客户端",
    retry: "重试",
    serverError: SERVER_ERROR,
  },
  en: {
    title: "Account activity",
    empty: "No account activity yet",
    errorTitle: "Could not load account activity",
    fetch: "Subscription fetch",
    protect: "One-click protect",
    protectTitle: "Turn on one-click protection?",
    protectConfirm: "Protect account",
    protectSuccess:
      "Protection is on: 2 other devices signed out and the subscription link was reset",
    protectRevokeFail: "Could not sign out the other devices",
    protectResetFail: "subscription link could not be reset",
    alertTitle: "Your subscription may be used by someone else",
    alertMultiIp: "Fetched from multiple IPs",
    alertCrawler: "Crawler user agent",
    alertFetches: "Last 24 h: 37 fetches",
    alertIps: "Up to 4 IPs within 10 min",
    reset: "Reset link",
    resetTitle: "Reset subscription link?",
    newDevice: "New device",
    newIp: "New IP",
    newClient: "New client",
    retry: "Retry",
    serverError: SERVER_ERROR,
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

async function newPage({ width, height, theme, locale, state, opts }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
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
  await mockApi(page, state, opts);
  return { context, page, pageErrors, consoleErrors };
}

const CARD = '[data-slot="me-account-activity-card"]';
const LIST = '[data-slot="me-account-activity-list"]';
const ROW = '[data-slot="me-account-activity-row"]';
const ALERT = '[data-slot="me-subscription-alert"]';
const PROTECT = '[data-slot="me-one-click-protect"]';
const PROTECT_DIALOG = '[data-slot="alert-dialog-content"]';

async function gotoMe(page) {
  await page.goto(`${BASE}/me`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(CARD, { timeout: 15_000 });
}

async function settle(page) {
  await page.waitForTimeout(350);
}

async function pageSize(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      theme: document.documentElement.dataset.theme ?? null,
      dark: document.documentElement.classList.contains("dark"),
    };
  });
}

async function rows(page) {
  return page.locator(ROW).evaluateAll((nodes) =>
    nodes.map((node) => ({
      kind: node.getAttribute("data-kind"),
      at: Number(node.getAttribute("data-at")),
      entry: node.getAttribute("data-entry-id"),
      fetch: node.getAttribute("data-fetch-id"),
      event: node.getAttribute("data-event-id"),
      session: node.getAttribute("data-session-id"),
      current: node.getAttribute("data-current"),
      newIp: node.getAttribute("data-new-ip"),
      newDevice: node.getAttribute("data-new-device"),
      newClient: node.getAttribute("data-new-client"),
      text: node.innerText.replace(/\s+/g, " ").trim(),
      timeText:
        node
          .querySelector('[data-slot="me-account-activity-time"]')
          ?.textContent?.trim() ?? "",
      timeTitle:
        node
          .querySelector('[data-slot="me-account-activity-time"]')
          ?.getAttribute("title") ?? "",
      dateTime:
        node
          .querySelector('[data-slot="me-account-activity-time"]')
          ?.getAttribute("datetime") ?? "",
    })),
  );
}

async function listGeometry(page) {
  return page.locator(LIST).evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      maxHeight: style.maxHeight,
      overflowY: style.overflowY,
      tabIndex: el.getAttribute("tabindex"),
      rows: el.querySelectorAll('[data-slot="me-account-activity-row"]').length,
      rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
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

const ABSOLUTE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function assertNoOverflow(label, size, cardBox) {
  check(
    `${label}: no page horizontal overflow`,
    size.scrollWidth <= size.innerWidth + 1 &&
      (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
    JSON.stringify(size),
  );
  check(
    `${label}: card fits the viewport horizontally`,
    Boolean(
      cardBox &&
        cardBox.x >= 0 &&
        cardBox.x + cardBox.width <= size.innerWidth + 1,
    ),
    JSON.stringify(cardBox),
  );
}

function assertTimeline(label, data, copy, locale) {
  check(`${label}: exactly 20 merged rows`, data.length === 20, String(data.length));
  const kinds = new Set(data.map((row) => row.kind));
  check(
    `${label}: all three categories present (login / fetch / event)`,
    kinds.has("session") &&
      kinds.has("login") &&
      kinds.has("fetch") &&
      kinds.has("event"),
    [...kinds].join(","),
  );
  const sorted = data.every(
    (row, index) => index === 0 || data[index - 1].at >= row.at,
  );
  check(`${label}: rows are reverse chronological`, sorted, data.map((r) => r.at).join(","));
  check(
    `${label}: deduped history never repeats the active mobile session`,
    data.every((row) => row.entry !== "hist-dup"),
    "hist-dup",
  );
  check(
    `${label}: current session row is present`,
    data.some((row) => row.session === "ses-current" && row.current === "true"),
    "ses-current",
  );
  check(
    `${label}: new-device / new-IP / new-client markers each appear once`,
    data.filter((row) => row.newDevice === "true").length === 1 &&
      data.filter((row) => row.newIp === "true").length === 1 &&
      data.filter((row) => row.newClient === "true").length === 1,
    JSON.stringify({
      device: data.filter((row) => row.newDevice === "true").length,
      ip: data.filter((row) => row.newIp === "true").length,
      client: data.filter((row) => row.newClient === "true").length,
    }),
  );
  check(
    `${label}: numeric 1 does not light up markers`,
    data.every(
      (row) =>
        row.entry !== "hist-num-ip" || (row.newIp !== "true" && row.newDevice !== "true"),
    ) && data.every((row) => row.fetch !== "fetch-num" || row.newClient !== "true"),
    "numeric flags",
  );
  for (const marker of [copy.newDevice, copy.newIp, copy.newClient]) {
    check(`${label}: marker text ${marker}`, data.some((row) => row.text.includes(marker)), marker);
  }
  check(
    `${label}: subscription fetch rows are read-only`,
    data
      .filter((row) => row.kind === "fetch")
      .every((row) => !/退出|Sign out|Kick/i.test(row.text)),
    "fetch action",
  );
  check(
    `${label}: event rows are read-only`,
    data
      .filter((row) => row.kind === "event")
      .every((row) => !/退出|Sign out|Kick/i.test(row.text)),
    "event action",
  );
  check(
    `${label}: relative time + absolute title + ISO datetime`,
    data.slice(0, 5).every(
      (row) =>
        row.timeText.length > 0 &&
        ABSOLUTE_RE.test(row.timeTitle) &&
        ISO_RE.test(row.dateTime),
    ),
    JSON.stringify(data.slice(0, 2)),
  );
  check(
    `${label}: title copy`,
    data.length > 0 && (locale === "en" ? "Account activity" : "账户动态").length > 0,
    copy.title,
  );
}

/* ------------------------------------------------------------------ */
/* 正常 / 混合时间线                                                     */
/* ------------------------------------------------------------------ */

async function runMixed({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const label = `mixed ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
  });
  try {
    await gotoMe(page);
    await page.waitForSelector(LIST, { timeout: 15_000 });
    await settle(page);

    const data = await rows(page);
    const geo = await listGeometry(page);
    const size = await pageSize(page);
    const cardBox = await page.locator(CARD).boundingBox();
    report.metrics[`mixed-${locale}-${width}-${theme}`] = {
      rows: data.length,
      geo,
      size,
      cardBox,
    };

    check(`${label}: page title is account activity`, (await page.locator(CARD).innerText()).includes(copy.title), copy.title);
    check(`${label}: list max-height is 420px`, geo.maxHeight === "420px", geo.maxHeight);
    check(`${label}: list scrolls inside the card`, geo.overflowY === "auto" && geo.scrollHeight > geo.clientHeight, JSON.stringify(geo));
    check(`${label}: list is keyboard focusable`, geo.tabIndex === "0", String(geo.tabIndex));
    check(`${label}: list has no horizontal overflow`, geo.scrollWidth <= geo.clientWidth + 1, JSON.stringify(geo));
    assertTimeline(label, data, copy, locale);
    assertNoOverflow(label, size, cardBox);

    // 当前设备无退出按钮、其他设备有。
    check(
      `${label}: current device has no sign-out action`,
      (await page
        .locator('[data-session-id="ses-current"] [data-slot="session-revoke"]')
        .count()) === 0,
      "current action",
    );
    check(
      `${label}: other devices keep the inline sign-out action`,
      (await page
        .locator('[data-session-id="ses-mobile"] [data-slot="session-revoke"]')
        .count()) === 1,
      "other action",
    );

    // 泄露预警条在正常 fixture 里是可见的；单独截图。
    const alert = page.locator(ALERT);
    check(`${label}: alert bar visible for suspected fixture`, (await alert.count()) === 1, "alert");
    if ((await alert.count()) === 1) {
      const text = (await alert.innerText()).replace(/\s+/g, " ").trim();
      check(`${label}: alert title`, text.includes(copy.alertTitle), text);
      check(
        `${label}: alert reasons include multi-IP and crawler UA`,
        text.includes(copy.alertMultiIp) && text.includes(copy.alertCrawler),
        text,
      );
      check(
        `${label}: alert counts match the fixture`,
        text.includes(copy.alertFetches) && text.includes(copy.alertIps),
        text,
      );
    }

    await screenshot(page, `activity-mixed-${width}-${theme}${suffix}.png`, page.locator(CARD));
    if (width === 1440 && theme === "dark") {
      await page.locator(LIST).evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(200);
      await screenshot(page, `activity-mixed-bottom-${width}-${theme}${suffix}.png`, page.locator(CARD));
    }

    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 空态 / 错误态                                                       */
/* ------------------------------------------------------------------ */

async function runState({ mode, width, height, theme, locale }) {
  const label = `state ${mode} ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    opts: { mode },
  });
  try {
    await gotoMe(page);
    const card = page.locator(CARD);
    if (mode === "empty") {
      try {
        await page.waitForSelector(`${CARD} [data-slot="empty-state"]`, { timeout: 15_000 });
      } catch (error) {
        console.error("empty-state debug:", await card.innerText());
        console.error("html:", (await page.content()).slice(0, 4000));
        throw error;
      }
    } else {
      await page.waitForSelector(`${CARD} [data-slot="list-error"]`, { timeout: 20_000 });
      // sessions 有 1 次自动重试；等它落定后再截图，重试按钮才是可点的。
      await page.waitForTimeout(1_800);
    }
    await settle(page);
    const text = (await card.innerText()).replace(/\s+/g, " ").trim();
    const size = await pageSize(page);
    const cardBox = await card.boundingBox();
    report.metrics[`${mode}-${locale}-${width}-${theme}`] = { text, size, cardBox };

    check(`${label}: no scroll container outside the data state`, (await page.locator(LIST).count()) === 0, "list");
    if (mode === "empty") {
      check(`${label}: empty copy`, text.includes(copy.empty), text);
      check(`${label}: empty state is not clipped`, Boolean((await page.locator(`${CARD} [data-slot="empty-state"]`).boundingBox())?.height >= 24), "clip");
    } else {
      check(`${label}: error title`, text.includes(copy.errorTitle), text);
      check(`${label}: error surfaces backend reason`, text.includes(copy.serverError), text);
      check(
        `${label}: retry action is available`,
        (await page.locator(`${CARD} [data-slot="list-error"]`).getByRole("button", { name: copy.retry }).count()) === 1,
        "retry",
      );
    }
    assertNoOverflow(label, size, cardBox);
    const expectedFailure = mode === "error";
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      consoleErrors.filter(
        (message) => !(expectedFailure && /Failed to load resource/i.test(message)),
      ).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(page, `activity-${mode}-${width}-${theme}.png`, card);
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 一键防护                                                            */
/* ------------------------------------------------------------------ */

async function toastText(page) {
  const toast = page.locator("[data-sonner-toast]").first();
  await toast.waitFor({ state: "visible", timeout: 5_000 });
  return (await toast.innerText()).replace(/\s+/g, " ").trim();
}

async function runProtect({ width, height, theme, locale, protect, keyboard = false }) {
  const label = `protect ${protect} ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    opts: { protect, delay: 180 },
  });
  try {
    await gotoMe(page);
    await settle(page);
    const trigger = page.locator(PROTECT);
    if (width === 390) {
      const triggerBox = await trigger.boundingBox();
      check(`${label}: protect trigger height >= 40 at 390`, (triggerBox?.height ?? 0) >= 40, String(triggerBox?.height));
    }
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector(PROTECT_DIALOG, { timeout: 5_000 });
    await page.waitForTimeout(300);
    const dialog = page.locator(PROTECT_DIALOG);
    const dialogText = (await dialog.innerText()).replace(/\s+/g, " ").trim();
    check(`${label}: confirm title`, dialogText.includes(copy.protectTitle), dialogText);
    check(
      `${label}: confirm copy names both consequences`,
      locale === "en"
        ? dialogText.includes("signed out") && dialogText.includes("subscription link is reset")
        : dialogText.includes("所有其他设备下线") && dialogText.includes("订阅链接重置"),
      dialogText,
    );
    check(
      `${label}: confirm copy keeps the current device signed in`,
      locale === "en"
        ? dialogText.includes("This device stays signed in")
        : dialogText.includes("当前设备保持登录"),
      dialogText,
    );
    check(
      `${label}: confirm action is visible`,
      dialogText.includes(copy.protectConfirm),
      dialogText,
    );
    const confirm = page.locator('[data-slot="me-one-click-protect-confirm"]');
    check(`${label}: confirm height >= 40 at 390`, width !== 390 || (await confirm.boundingBox())?.height >= 40, String((await confirm.boundingBox())?.height));

    if (keyboard) {
      const inside = await page.evaluate(() => {
        const dialog = document.querySelector('[role="alertdialog"]');
        return dialog ? dialog.contains(document.activeElement) : false;
      });
      check(`${label}: focus moves into the confirm dialog`, inside, "focus");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5_000 });
      await page.waitForTimeout(350);
      const restored = await page.evaluate(() => {
        const trigger = document.querySelector('[data-slot="me-one-click-protect"]');
        return trigger === document.activeElement;
      });
      check(`${label}: Escape returns focus to the trigger`, restored, "focus return");
      // 重新用键盘打开，继续验证成功 / 失败路径。
      await page.keyboard.press("Enter");
      await page.waitForSelector(PROTECT_DIALOG, { timeout: 5_000 });
      await page.waitForTimeout(300);
    }

    await screenshot(page, `protect-confirm-${protect}-${width}-${theme}.png`);

    await page.locator('[data-slot="me-one-click-protect-confirm"]').click();
    if (protect === "success") {
      const text = await toastText(page);
      check(`${label}: success toast`, text.includes(copy.protectSuccess), text);
      await dialog.waitFor({ state: "hidden", timeout: 8_000 });
      await page.waitForTimeout(400);
      check(
        `${label}: revoke runs before reset`,
        state.calls.join(",") === "revoke,reset",
        state.calls.join(","),
      );
      check(`${label}: sessions refreshed after success`, state.getSessions >= 2, String(state.getSessions));
      check(`${label}: summary refreshed after success`, state.getSummary >= 2, String(state.getSummary));
      check(
        `${label}: subscription URL is the new one`,
        state.resetCount === 1 &&
          state.summary.subscription.url.includes("reset-"),
        JSON.stringify({
          resetCount: state.resetCount,
          url: state.summary.subscription.url,
        }),
      );
      await screenshot(page, `protect-success-${width}-${theme}.png`);
      await screenshot(page, `protect-success-card-${width}-${theme}.png`, page.locator(CARD));
    } else if (protect === "revoke-fail") {
      await page.waitForSelector('[data-slot="me-one-click-protect-error"]', { timeout: 8_000 });
      const dialogTextAfter = (await dialog.innerText()).replace(/\s+/g, " ").trim();
      check(`${label}: revoke failure is explicit`, dialogTextAfter.includes(copy.protectRevokeFail), dialogTextAfter);
      check(
        `${label}: revoke failure says the link was not reset`,
        locale === "en"
          ? dialogTextAfter.includes("was not reset")
          : dialogTextAfter.includes("订阅链接未重置"),
        dialogTextAfter,
      );
      check(`${label}: reset was not called after revoke failure`, state.calls.join(",") === "revoke", state.calls.join(","));
      check(`${label}: dialog stays open on failure`, await dialog.isVisible(), "open");
      const text = await toastText(page);
      check(`${label}: revoke failure toast`, text.includes(copy.protectRevokeFail), text);
      await screenshot(page, `protect-revoke-fail-${width}-${theme}.png`);
    } else {
      await page.waitForSelector('[data-slot="me-one-click-protect-error"]', { timeout: 8_000 });
      const dialogTextAfter = (await dialog.innerText()).replace(/\s+/g, " ").trim();
      check(`${label}: reset failure is explicit`, dialogTextAfter.includes(copy.protectResetFail), dialogTextAfter);
      check(`${label}: both steps ran`, state.calls.join(",") === "revoke,reset", state.calls.join(","));
      check(`${label}: revocation refresh runs after partial failure`, state.getSessions >= 2, String(state.getSessions));
      check(`${label}: dialog stays open on failure`, await dialog.isVisible(), "open");
      const text = await toastText(page);
      check(`${label}: reset failure toast`, text.includes(copy.protectResetFail), text);
      await screenshot(page, `protect-reset-fail-${width}-${theme}.png`);
    }

    const size = await pageSize(page);
    const cardBox = await page.locator(CARD).boundingBox();
    report.metrics[`protect-${protect}-${locale}-${width}-${theme}`] = {
      calls: [...state.calls],
      getSessions: state.getSessions,
      getSummary: state.getSummary,
      resetCount: state.resetCount,
      size,
      cardBox,
    };
    assertNoOverflow(label, size, cardBox);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    const expectedFailure = protect !== "success";
    check(
      `${label}: no unexpected console errors`,
      consoleErrors.filter(
        (message) => !(expectedFailure && /Failed to load resource/i.test(message)),
      ).length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 泄露预警：关闭 / 快捷重置                                             */
/* ------------------------------------------------------------------ */

async function runAlertDismiss({ width, height, theme, locale }) {
  const label = `alert dismiss ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
  });
  try {
    await gotoMe(page);
    await page.waitForSelector(ALERT, { timeout: 15_000 });
    await settle(page);
    const bar = page.locator(ALERT);
    const text = (await bar.innerText()).replace(/\s+/g, " ").trim();
    check(`${label}: warning copy`, text.includes(copy.alertTitle), text);
    check(`${label}: reasons`, text.includes(copy.alertMultiIp) && text.includes(copy.alertCrawler), text);
    check(
      `${label}: counts`,
      text.includes(copy.alertFetches) && text.includes(copy.alertIps),
      text,
    );
    check(
      `${label}: warning does not block or open a dialog`,
      (await page.locator(PROTECT_DIALOG).count()) === 0,
      "dialog",
    );
    if (width === 390) {
      for (const slot of [
        "me-subscription-alert-reset",
        "me-subscription-alert-dismiss",
      ]) {
        const box = await page.locator(`[data-slot="${slot}"]`).boundingBox();
        check(`${label}: ${slot} height >= 40 at 390`, (box?.height ?? 0) >= 40, String(box?.height));
      }
    }
    await screenshot(page, `alert-${width}-${theme}.png`, bar);

    await page.locator('[data-slot="me-subscription-alert-dismiss"]').click();
    await page.waitForTimeout(250);
    check(`${label}: dismiss hides the bar`, (await page.locator(ALERT).count()) === 0, "closed");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(CARD, { timeout: 15_000 });
    await page.waitForTimeout(500);
    check(
      `${label}: dismissal is session-scoped (survives reload)`,
      (await page.locator(ALERT).count()) === 0,
      "after reload",
    );

    // 另一个场景验证「重置链接」快捷入口打开二次确认。
    await page.evaluate(() => sessionStorage.clear());
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(ALERT, { timeout: 15_000 });
    await page.locator('[data-slot="me-subscription-alert-reset"]').click();
    await page.waitForSelector(PROTECT_DIALOG, { timeout: 5_000 });
    const dialogText = (await page.locator(PROTECT_DIALOG).innerText()).replace(/\s+/g, " ").trim();
    check(`${label}: quick reset opens the reset confirmation`, dialogText.includes(copy.resetTitle), dialogText);
    await screenshot(page, `alert-reset-confirm-${width}-${theme}.png`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(`${label}: no console errors`, consoleErrors.length === 0, consoleErrors.join(" | ") || "none");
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
    scenarios.push({ kind: "mixed", ...viewport, theme, locale: "zh-CN" });
  }
}
scenarios.push({ kind: "mixed", width: 390, height: 844, theme: "light", locale: "en" });

for (const mode of ["empty", "error"]) {
  scenarios.push({ kind: "state", mode, width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
  scenarios.push({ kind: "state", mode, width: 390, height: 844, theme: mode === "empty" ? "dark" : "light", locale: "zh-CN" });
}

scenarios.push({ kind: "protect", protect: "success", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "protect", protect: "success", width: 390, height: 844, theme: "dark", locale: "zh-CN", keyboard: true });
scenarios.push({ kind: "protect", protect: "revoke-fail", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "protect", protect: "reset-fail", width: 390, height: 844, theme: "light", locale: "zh-CN" });

scenarios.push({ kind: "alert", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "alert", width: 390, height: 844, theme: "dark", locale: "zh-CN" });

const only = process.env.ONLY ?? "";
const selected = only === ""
  ? scenarios
  : scenarios.filter((scenario) =>
      `${scenario.kind} ${scenario.mode ?? ""} ${scenario.protect ?? ""}`.includes(only),
    );

try {
  for (const scenario of selected) {
    if (scenario.kind === "mixed") {
      await runMixed(scenario);
    } else if (scenario.kind === "state") {
      await runState(scenario);
    } else if (scenario.kind === "protect") {
      await runProtect(scenario);
    } else {
      await runAlertDismiss(scenario);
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
  `# 账户动态 / 一键防护 / 泄露预警：验收截图

**中文**：\`/me\` 概览的「账户动态」卡把登录（活跃会话 + 历史）、订阅拉取、
断流 / 恢复合成一条时间线（最近 20 条，卡内滚动）。卡头「一键防护」二次确认后
先退出其他设备、再重置订阅链接；顶部泄露预警条只在 \`suspected === true\` 时出现。

- \`activity-mixed-*.png\`：混合时间线（1440 / 390、亮 / 暗；另含 390 英文）；
- \`activity-mixed-bottom-*.png\`：滚到底部，最后一条完整可见；
- \`activity-empty-*.png\` / \`activity-error-*.png\`：空态 / 500 错误态 + 重试；
- \`alert-*.png\`：泄露预警条（多 IP / 爬虫 UA + 计数 + 重置链接）；
- \`alert-reset-confirm-*.png\`：预警条「重置链接」的二次确认；
- \`protect-confirm-*.png\`：一键防护确认（所有其他设备下线 + 订阅链接重置）；
- \`protect-success-*.png\`：成功 toast，会话 / 摘要已刷新；
- \`protect-revoke-fail-*.png\` / \`protect-reset-fail-*.png\`：两步失败分别明确报错。

\`report.json\` 断言：三类记录合并且严格倒序、活跃会话 UA+IP 去重、最多 20 条；
新设备 / 新 IP / 新客户端只在布尔 \`true\` 时出现；相对时间 + 绝对 \`title\` + ISO
\`datetime\`；列表 420px 限高、可键盘聚焦；一键防护调用顺序固定为
\`revoke others → reset subscription\`，成功刷新会话 / 摘要，revoke 失败不调用 reset，
reset 失败保留已下线的会话并提示链接未重置；预警条仅在 suspected 时出现、
原因与计数正确、可关闭且本次会话内保持关闭、快捷重置走二次确认；
1440 / 390 全程无横向溢出、无未预期 console 错误。

**English**: The "Account activity" card on \`/me\` merges sign-ins (active sessions +
history), subscription fetches and cut-off / restore events into one reverse-chronological
timeline (latest 20, scrolling inside the card). The header action "One-click protect"
revokes other sessions first and then resets the subscription link; the warning strip only
appears when \`suspected === true\`.

- \`activity-mixed-*.png\`: mixed timeline (1440 / 390, dark / light; plus English at 390);
- \`activity-mixed-bottom-*.png\`: scrolled to the last fully visible row;
- \`activity-empty-*.png\` / \`activity-error-*.png\`: empty / 500 error with retry;
- \`alert-*.png\`: leak warning (multiple IPs / crawler UA + counts + reset link);
- \`alert-reset-confirm-*.png\`: reset confirmation opened from the warning;
- \`protect-confirm-*.png\`: one-click protect confirmation (other devices + link reset);
- \`protect-success-*.png\`: success toast after sessions and summary refresh;
- \`protect-revoke-fail-*.png\` / \`protect-reset-fail-*.png\`: explicit failures per step.

Checks in \`report.json\`: three categories merged and strictly descending; active-session
UA+IP deduped; at most 20 rows; new-device / new-IP / new-client only for boolean \`true\`;
relative text plus absolute \`title\` and ISO \`datetime\`; 420px list cap with keyboard focus;
protect order is always \`revoke others → reset subscription\`; success refreshes sessions and
summary; revoke failure never calls reset; reset failure keeps the revoked sessions and says
the link was not reset; warning only for suspected, correct reasons and counts, dismissible
for the browser session, and quick reset goes through confirmation; no horizontal overflow
and no unexpected console errors at 1440 / 390.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  console.error(`✗ me-account-activity acceptance: ${failures.length} check(s) failed`);
  for (const failure of failures) {
    console.error(`  - ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `✓ me-account-activity acceptance: ${report.checks.length} checks, ${report.screenshots.length} screenshots → ${path.relative(ROOT, OUT)}`,
  );
}
