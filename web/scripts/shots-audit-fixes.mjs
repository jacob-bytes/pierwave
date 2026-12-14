// 本轮修复的浏览器验收：外层错误边界恢复、履约后用户列表刷新、详情页请求体积。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-audit-fixes.mjs`
//
// 覆盖：
// 1. /login 的外层 chunk 失败（自动 reload 一次后仍失败）→ 点「返回首页」→
//    整页重新加载并恢复登录表单；导航次数有限，不循环刷新；
// 2. 管理员先去 /users，再去 /orders 履约「已支付」订单 → ["users"] 失效 →
//    /orders 当前用户查询重取；回 /users 重新请求并显示新套餐 / 流量；
// 3. /status/:id 只请求单机详情接口（+ 极小的 /health 页头字段），不再请求
//    /api/v1/public/status 整份列表；报告记录前后响应体积。
//
// 环境变量：DIST_DIR / OUT_DIR / BASELINE=1（只跑详情体积测量）/ CHROME_PATH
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
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zh from "../src/i18n/zh-CN.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "audit-fixes"),
);
const BASELINE = process.env.BASELINE === "1";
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
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      const mod = await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
      if (mod.chromium) return mod.chromium;
    } catch {
      /* try next */
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

/* ------------------------------------------------------------------ */
/* 静态服务器（dist 快照）                                             */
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

let SERVE = DIST;
if (process.env.DIST_DIR === undefined) {
  SERVE = mkdtempSync(path.join(tmpdir(), "pierwave-audit-fixes-"));
  cpSync(DIST, SERVE, { recursive: true });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = path.resolve(SERVE, relative);
    if (!file.startsWith(SERVE)) throw new Error("path escape");
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = path.join(SERVE, "index.html");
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
/* 通用                                                                */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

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
  baseline: BASELINE,
  checks: [],
  screenshots: [],
  requests: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function newPage({ locale = "zh-CN", width = 1440, height = 900 } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: "dark",
  });
  await context.addInitScript(
    ({ locale }) => {
      localStorage.setItem("pierwave.theme", "dark");
      localStorage.setItem("pierwave.locale", locale);
    },
    { locale },
  );
  const page = await context.newPage();
  return { context, page };
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(OUT, name) });
  report.screenshots.push(name);
}

/* ------------------------------------------------------------------ */
/* 场景 1：外层错误边界「返回首页」恢复                                */
/* ------------------------------------------------------------------ */

async function loginChunkRecoveryScenario() {
  const { context, page } = await newPage();
  const navigations = [];
  let chunkAttempts = 0;
  try {
    await page.route("**/api/v1/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/v1/auth/me") {
        return json(
          route,
          { error: "未登录", code: "auth.unauthorized" },
          401,
        );
      }
      if (url.pathname === "/api/v1/health") {
        return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave" });
      }
      if (url.pathname === "/api/v1/updates") {
        return json(route, {
          master: {
            current: "0.19.6",
            latest: null,
            update_available: false,
            release_url: null,
            released_at: null,
            checked_at: Math.floor(Date.now() / 1000),
            error: null,
          },
          agents: { current_protocol: 1, min_supported: 1, versions: [] },
        });
      }
      return json(route, { items: [] });
    });
    // 前两次 Login chunk 都失败（首访 + 自动 reload 一次）；之后放行，
    // 用来验证用户点「返回首页」后整页导航能拿到新资源。
    await page.route("**/assets/Login-*.js", async (route) => {
      chunkAttempts += 1;
      if (chunkAttempts <= 2) return route.abort();
      return route.continue();
    });
    page.on("request", (request) => {
      if (request.isNavigationRequest()) navigations.push(request.url());
    });

    await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(
      '[data-slot="route-error-boundary"][data-error-kind="chunk"]',
      { timeout: 20_000 },
    );
    await page.waitForTimeout(700);
    const navBeforeClick = navigations.length;
    check(
      "chunk failure: auto reload happens exactly once",
      navBeforeClick === 2,
      `navigations=${navBeforeClick}`,
    );
    await shot(page, "login-boundary-chunk.png");

    const home = page.locator('[data-slot="route-error-boundary"] a[href="/login"]');
    check("boundary: back-home link points at /login", (await home.count()) === 1);
    await home.click();
    await page.waitForSelector("#login-username", { timeout: 20_000 });
    await page.waitForTimeout(1_200);
    const navAfter = navigations.length;
    check(
      "boundary: back-home forces one document navigation and recovers",
      navAfter === navBeforeClick + 1 && chunkAttempts === 3,
      `navigations=${navBeforeClick}→${navAfter}, chunkAttempts=${chunkAttempts}`,
    );
    check(
      "boundary: login form is back after home click",
      (await page.locator('[data-slot="route-error-boundary"]').count()) === 0 &&
        (await page.locator("#login-username").isVisible()),
    );
    check(
      "boundary: no reload loop after recovery",
      navigations.length === navAfter,
      `stable navigations=${navigations.length}`,
    );
    await shot(page, "login-recovered.png");
    report.requests.loginChunk = {
      navigationCount: navAfter,
      chunkAttempts,
      navigations,
    };
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景 2：履约后用户列表缓存失效                                      */
/* ------------------------------------------------------------------ */

async function fulfillRefreshesUsersScenario() {
  const GB = 1024 ** 3;
  const NOW = Math.floor(Date.now() / 1000);
  let fulfilled = false;
  const requests = [];
  report.requests.fulfillUsers = requests;

  const packageRow = {
    id: "up-alice",
    package_id: "pkg-lite",
    package_name: "轻量 50G",
    quota_override: null,
    quota_bytes: 50 * GB,
    used_bytes: 12 * GB,
    expires_at: NOW + 30 * 86_400,
    reset_day: 1,
    status: "active",
    direction: "both",
    node_ratio: 1,
  };
  const user = () => ({
    id: "u-alice",
    username: "alice",
    role: "user",
    status: "active",
    short_code: "alice01",
    quota_bytes: null,
    used_bytes: fulfilled ? 12 * GB : 0,
    quota_exceeded: false,
    created_at: NOW - 10 * 86_400,
    package_count: fulfilled ? 1 : 0,
    packages: fulfilled ? [packageRow] : [],
    package_quota_bytes: fulfilled ? 50 * GB : 0,
    package_used_bytes: fulfilled ? 12 * GB : 0,
    package_worst_status: fulfilled ? "active" : "none",
    rule_template_id: null,
    subscription_template_id: null,
  });
  const order = () => ({
    id: "ord-1",
    user_id: "u-alice",
    username: "alice",
    package_id: "pkg-lite",
    package_name: "轻量 50G",
    amount_cents: 2_900,
    currency: "CNY",
    status: fulfilled ? "fulfilled" : "paid",
    created_at: NOW - 3_600,
    paid_at: NOW - 1_800,
    fulfilled_at: fulfilled ? NOW : null,
  });

  const { context, page } = await newPage();
  try {
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const pathname = url.pathname;
      requests.push({
        method,
        path: pathname,
        search: url.search,
        at: Date.now(),
      });

      if (pathname === "/api/v1/auth/me") {
        return json(route, {
          user: { id: "u-admin", username: "admin", role: "admin", short_code: "admin" },
        });
      }
      if (pathname === "/api/v1/health") {
        return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave" });
      }
      if (pathname === "/api/v1/updates") {
        return json(route, {
          master: {
            current: "0.19.6",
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
      if (pathname === "/api/v1/orders" && method === "GET") {
        const status = url.searchParams.get("status") ?? "";
        if (status === "pending") return json(route, { items: [] });
        return json(route, { items: [order()] });
      }
      if (pathname === "/api/v1/orders/ord-1/fulfill" && method === "POST") {
        fulfilled = true;
        return json(route, { order: order() });
      }
      if (pathname === "/api/v1/users" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "50");
        const users = [user()];
        return json(route, {
          items: users,
          total: users.length,
          limit,
          offset: Number(url.searchParams.get("offset") ?? "0"),
        });
      }
      if (pathname === "/api/v1/users" && method === "PATCH") {
        return json(route, { user: user() });
      }
      if (pathname === "/api/v1/packages") return json(route, { items: [] });
      if (pathname === "/api/v1/subscriptions") return json(route, { items: [] });
      if (pathname === "/api/v1/public/site") {
        return json(route, { contact: {}, announcement: null });
      }
      return json(route, { items: [] });
    });

    // 先去用户页建立分页列表缓存，再看订单页履约后回用户页是否重新请求。
    await page.goto(`${BASE}/users`, { waitUntil: "domcontentloaded" });
    const userRow = page.locator("tbody tr").filter({ hasText: "alice" }).first();
    await userRow.waitFor({ state: "visible", timeout: 30_000 });
    const beforeText = await userRow.innerText();
    const usersPageRequestsBefore = requests.filter(
      (item) =>
        item.method === "GET" &&
        item.path === "/api/v1/users" &&
        item.search.includes("limit=50"),
    ).length;
    check(
      "users page initially shows no package",
      beforeText.includes(zh.users.packageWorst.noPackage) &&
        beforeText.includes(zh.users.packageCount.replace("{n}", "0")),
      beforeText.replace(/\s+/g, " ").slice(0, 160),
    );

    await page.locator('a[href="/orders"]').first().click();
    await page.waitForSelector('[data-slot="admin-order-row"]', { timeout: 30_000 });

    const fulfillAt = Date.now();
    const fulfillResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/orders/ord-1/fulfill" &&
        response.request().method() === "POST",
    );
    // 订单页自己的 useUsers("")（limit=200）在失效后必须重新请求。
    const usersRefetchAfterFulfill = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/v1/users" &&
        response.request().method() === "GET" &&
        url.searchParams.get("limit") === "200"
      );
    });
    await page.locator('[data-slot="admin-order-row"] button').first().click();
    await page.waitForSelector('[data-slot="alert-dialog-content"]', { timeout: 10_000 });
    await page
      .locator('[data-slot="alert-dialog-content"]')
      .getByRole("button", { name: zh.orders.fulfill })
      .click();
    await fulfillResponse;
    await usersRefetchAfterFulfill;
    const afterFulfillUsers = requests.filter(
      (item) =>
        item.method === "GET" &&
        item.path === "/api/v1/users" &&
        item.at >= fulfillAt,
    );
    check(
      "fulfill refetches the active users query",
      afterFulfillUsers.length >= 1,
      JSON.stringify(afterFulfillUsers),
    );
    const meRefetch = requests.filter(
      (item) =>
        item.method === "GET" &&
        item.path === "/api/v1/auth/me" &&
        item.at >= fulfillAt,
    );
    check(
      "fulfill invalidates the me query",
      meRefetch.length >= 1,
      JSON.stringify(meRefetch),
    );

    const usersPageResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/users" &&
        response.request().method() === "GET" &&
        (new URL(response.url()).searchParams.get("limit") ?? "") === "50",
    );
    await page.locator('a[href="/users"]').first().click();
    await usersPageResponse;
    await page.waitForFunction(
      (packageCountLabel) =>
        [...document.querySelectorAll("tbody tr")].some((row) =>
          row.textContent?.includes("alice") &&
          row.textContent?.includes(packageCountLabel),
        ),
      zh.users.packageCount.replace("{n}", "1"),
      { timeout: 15_000 },
    );
    const afterText = await page.locator("tbody tr").filter({ hasText: "alice" }).first().innerText();
    const usersPageRequestsAfter = requests.filter(
      (item) =>
        item.method === "GET" &&
        item.path === "/api/v1/users" &&
        item.search.includes("limit=50") &&
        item.at >= fulfillAt,
    );
    const usersPageRequestsTotal = requests.filter(
      (item) =>
        item.method === "GET" &&
        item.path === "/api/v1/users" &&
        item.search.includes("limit=50"),
    ).length;
    check(
      "users page refetches after fulfill",
      usersPageRequestsAfter.length >= 1 &&
        usersPageRequestsTotal > usersPageRequestsBefore,
      `${usersPageRequestsBefore} → ${usersPageRequestsTotal} (after fulfill: ${usersPageRequestsAfter.length})`,
    );
    check(
      "users page shows the new package and traffic",
      !afterText.includes(zh.users.packageWorst.noPackage) &&
        afterText.includes(zh.users.packageCount.replace("{n}", "1")),
      afterText.replace(/\s+/g, " ").slice(0, 160),
    );
    await shot(page, "users-after-fulfill.png");
    report.requests.fulfillUsers = requests;
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景 3：公开详情页只请求单机详情                                    */
/* ------------------------------------------------------------------ */

const SERVER_COUNT = 120;
const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3_600;

function buildPublicServer(index, detailed) {
  const id = `srv-${index}`;
  const buckets24h = Array.from({ length: 24 }, (_, hour) => ({
    ts: NOW - (23 - hour) * HOUR,
    online_ratio: 0.99,
  }));
  const buckets7d = Array.from({ length: 7 }, (_, day) => ({
    day: `2026-12-${String(8 + day).padStart(2, "0")}`,
    online_ratio: 0.98,
    samples: 288,
  }));
  const buckets7d6h = Array.from({ length: 28 }, (_, segment) => ({
    day: `2026-12-${String(8 + Math.floor(segment / 4)).padStart(2, "0")}`,
    start_ts: NOW - (27 - segment) * 6 * HOUR,
    online_ratio: 0.99,
    samples: 72,
  }));
  return {
    id,
    name: `节点-${String(index).padStart(3, "0")}`,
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
    latency_ms: 30 + (index % 10),
    country_code: "JP",
    group_name: "亚太",
    paid_until: null,
    price_cents: null,
    currency: null,
    billing_cycle_count: null,
    billing_cycle_unit: null,
    billing_cycle: null,
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 0.99,
    uptime_7d: 0.98,
    buckets_24h: buckets24h,
    outage_minutes_24h: 0,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    buckets_7d: buckets7d,
    buckets_7d_6h: buckets7d6h,
    ...(detailed
      ? {
          series_24h: {
            window_secs: 86_400,
            step_secs: HOUR,
            t: Array.from({ length: 24 }, (_, i) => NOW - (23 - i) * HOUR),
            rate_rx_bps: Array.from({ length: 24 }, () => 320_000),
            rate_tx_bps: Array.from({ length: 24 }, () => 96_000),
            latency_ms: Array.from({ length: 24 }, () => 30),
          },
        }
      : {}),
  };
}

function publicListBody() {
  const servers = Array.from({ length: SERVER_COUNT }, (_, index) =>
    buildPublicServer(index, false),
  );
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: false,
    summary: {
      servers_total: servers.length,
      servers_online: servers.length,
      nodes_total: servers.length * 2,
      traffic_today: 154 * 1024 ** 3,
      traffic_month: 714 * 1024 ** 3,
      master_country_code: "JP",
    },
    servers,
    groups: [{ name: "亚太", servers: servers.length, online: servers.length, uptime_24h: 0.99 }],
    series: {
      window_secs: 3_600,
      step_secs: 300,
      t: Array.from({ length: 12 }, (_, i) => NOW - (11 - i) * 300),
      rate_rx_bps: Array.from({ length: 12 }, () => 1_500_000),
      rate_tx_bps: Array.from({ length: 12 }, () => 400_000),
      latency_ms: Array.from({ length: 12 }, () => 31),
    },
  };
}

function publicDetailBody(index) {
  return {
    server: buildPublicServer(index, false),
    series_24h: {
      window_secs: 86_400,
      step_secs: HOUR,
      t: Array.from({ length: 24 }, (_, i) => NOW - (23 - i) * HOUR),
      rate_rx_bps: Array.from({ length: 24 }, () => 320_000),
      rate_tx_bps: Array.from({ length: 24 }, () => 96_000),
      latency_ms: Array.from({ length: 24 }, () => 30),
    },
    metrics_24h: null,
  };
}

async function detailRequestScenario() {
  const requests = [];
  const seen = { list: [], detail: [], health: [] };
  const { context, page } = await newPage();
  try {
    const targetIndex = 42;
    const targetId = `srv-${targetIndex}`;
    await page.route("**/api/v1/**", async (route) => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      let body;
      let bucket;
      if (pathname === "/api/v1/health") {
        body = { status: "ok", version: "0.19.6", panel_name: "PierWave Status" };
        bucket = seen.health;
      } else if (pathname === "/api/v1/public/status") {
        body = publicListBody();
        bucket = seen.list;
      } else if (pathname === `/api/v1/public/status/${targetId}`) {
        body = publicDetailBody(targetIndex);
        bucket = seen.detail;
      } else {
        return json(route, { error: "not found", code: "not_found" }, 404);
      }
      const bytes = Buffer.byteLength(JSON.stringify(body));
      const entry = { path: pathname, bytes, at: Date.now() };
      requests.push(entry);
      bucket.push(entry);
      return json(route, body);
    });

    const payloads = {
      listBytes: Buffer.byteLength(JSON.stringify(publicListBody())),
      detailBytes: Buffer.byteLength(JSON.stringify(publicDetailBody(targetIndex))),
      healthBytes: Buffer.byteLength(
        JSON.stringify({ status: "ok", version: "0.19.6", panel_name: "PierWave Status" }),
      ),
      servers: SERVER_COUNT,
    };

    await page.goto(`${BASE}/status/${targetId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-slot="detail-overview"]', { timeout: 30_000 });
    await page.waitForTimeout(600);

    const listBytes = seen.list.reduce((sum, item) => sum + item.bytes, 0);
    const detailBytes = seen.detail.reduce((sum, item) => sum + item.bytes, 0);
    const healthBytes = seen.health.reduce((sum, item) => sum + item.bytes, 0);
    const totalBytes = listBytes + detailBytes + healthBytes;
    report.detail = {
      baseline: BASELINE,
      servers: SERVER_COUNT,
      listRequests: seen.list.length,
      detailRequests: seen.detail.length,
      healthRequests: seen.health.length,
      listBytes,
      detailBytes,
      healthBytes,
      totalResponseBytes: totalBytes,
      fixtureListBytes: payloads.listBytes,
      fixtureDetailBytes: payloads.detailBytes,
      fixtureHealthBytes: payloads.healthBytes,
      requests,
    };
    console.log(
      `detail payload: list=${seen.list.length}×${listBytes}B detail=${seen.detail.length}×${detailBytes}B health=${seen.health.length}×${healthBytes}B total=${totalBytes}B`,
    );

    if (!BASELINE) {
      check(
        "detail: never requests the full status list snapshot",
        seen.list.length === 0,
        `listRequests=${seen.list.length} bytes=${listBytes}`,
      );
      check(
        "detail: uses the single-server detail endpoint",
        seen.detail.length === 1 && detailBytes > 0,
        `detailRequests=${seen.detail.length} bytes=${detailBytes}`,
      );
      check(
        "detail: page still renders the server and panel name",
        (await page.locator('[data-slot="detail-overview"]').count()) === 1 &&
          (await page.locator("body").innerText()).includes("节点-042") &&
          (await page.locator("body").innerText()).includes("PierWave Status"),
      );
      check(
        "detail: total API response stays far below the old list snapshot",
        totalBytes < payloads.listBytes,
        `${totalBytes}B < ${payloads.listBytes}B (list fixture)`,
      );
      await shot(page, "detail-single-request.png");
    }
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 执行                                                                */
/* ------------------------------------------------------------------ */

try {
  if (!BASELINE) {
    await loginChunkRecoveryScenario();
    await fulfillRefreshesUsersScenario();
  }
  await detailRequestScenario();
} finally {
  await browser.close();
  server.close();
  if (process.env.DIST_DIR === undefined) {
    rmSync(SERVE, { recursive: true, force: true });
  }
}

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(`screenshots → ${path.relative(WEB, OUT)}`);
if (!BASELINE && report.failures?.length) {
  console.error(`\n${report.failures.length} check(s) failed`);
  process.exitCode = 1;
} else if (!BASELINE) {
  console.log(`\nall ${report.checks.length} checks passed`);
}
