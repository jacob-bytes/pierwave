// `/me/subscription` 节点分页的浏览器验收：截图 + 运行时断言。
//
// 前置：`cd web && npm run build`（脚本自己复制 dist 快照并起静态服务器，
// 不需要主控 / 数据库；API 全部由 Playwright 拦截）。
// 用法：`node web/scripts/shots-me-subscription-pagination.mjs`
//   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
//   - `--check`：未指定 OUT_DIR 时落到系统临时目录。
//
// 覆盖：
// - 直接打开 /me/subscription：`/me/summary` 只发一次，且带
//   `nodes_limit=100`（不再拉完整 260 个节点）；
// - 首屏只挂 100 个磁贴，底部「已加载 100 / 260 个节点」+「加载更多」；
// - 加载更多按 offset=100 / 200 追加 → 200 → 260，最后显示「已全部加载」；
// - 其它 /me 页面（概览）仍走不传参数的旧 summary，节点计数仍是 260；
// - 1440 / 390、亮 / 暗无横向溢出、无控制台错误；
// - 记录完整 summary 与 100 节点首页的 JSON 字节数，作为 payload 对比。
//
// 截图落在 `web/screenshots/me-subscription-pagination/`，断言在 report.json。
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
import { extname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
const CHECK = process.argv.includes("--check");
const OUT = process.env.OUT_DIR
  ? resolve(process.env.OUT_DIR)
  : CHECK
    ? mkdtempSync(resolve(tmpdir(), "pierwave-me-subscription-page-"))
    : resolve(WEB, "screenshots", "me-subscription-pagination");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(ROOT, ".npm-cache", "_npx");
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

/* ------------------------------------------------------------------ */
/* dist 快照 + 静态服务器                                              */
/* ------------------------------------------------------------------ */

async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(
      resolve(tmpdir(), "pierwave-me-subscription-page-"),
    );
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
      // dist 正在被写入；等下一轮。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

const DIST = await snapshotDist();
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relativePath =
      url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = resolve(DIST, relativePath);
    if (!file.startsWith(DIST + sep) && file !== DIST) {
      throw new Error("path escape");
    }
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = resolve(DIST, "index.html");
      info = await stat(file).catch(() => null);
    }
    if (info === null) throw new Error("missing dist");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  }
});
await new Promise((resolvePromise) =>
  server.listen(0, "127.0.0.1", resolvePromise),
);
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.parse("2026-12-13T04:00:00Z") / 1000);
const GB = 1024 ** 3;
const TOTAL_NODES = 260;
const PAGE_SIZE = 100;

const NODES = Array.from({ length: TOTAL_NODES }, (_, index) => {
  const number = String(index + 1).padStart(3, "0");
  return {
    id: `node-${number}`,
    name: `Node ${number}`,
    tag: `node-${number}`,
    protocol: ["vmess", "vless", "trojan", "hysteria2"][index % 4],
    server_name: `server-${String((index % 26) + 1).padStart(3, "0")}`,
    address: `node-${number}.example.com`,
    port: 443 + (index % 3),
  };
});

function baseSummary() {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: 24.7 * GB,
      quota_bytes: 50 * GB,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: 50 * GB,
      expires_at: NOW + 26 * 86_400,
    },
    usage: {
      used_bytes: 24.7 * GB,
      remaining_bytes: 25.3 * GB,
      days_left: 26,
      status: "active",
    },
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86_400,
    },
    forward_limit: 5,
    forward_servers: [],
    packages: [],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

/** 按查询参数切页；不传 nodes_limit = 旧契约（完整数组）。 */
function meSummary(searchParams) {
  const rawLimit = searchParams.get("nodes_limit");
  const limit = rawLimit === null ? null : Number(rawLimit);
  const offset = Number(searchParams.get("nodes_offset") ?? "0") || 0;
  const nodes =
    limit === null ? NODES : NODES.slice(offset, offset + Math.max(0, limit));
  const hasMore = offset + nodes.length < NODES.length;
  return {
    ...baseSummary(),
    nodes,
    nodes_total: NODES.length,
    nodes_offset: offset,
    nodes_limit: limit ?? 0,
    nodes_has_more: hasMore,
    nodes_next_offset: hasMore ? offset + nodes.length : null,
  };
}

function nodeStatus() {
  return {
    items: NODES.map((node, index) => ({
      node_id: node.id,
      node_name: node.name,
      server_name: node.server_name,
      online: index % 13 !== 0,
      latency_ms: index % 13 !== 0 ? 28 + (index % 40) : null,
      uptime_24h: index % 13 !== 0 ? 99.6 - (index % 5) * 0.2 : null,
      last_seen_at: NOW - index,
      has_data: index % 13 !== 0,
    })),
  };
}

const FULL_BYTES = Buffer.byteLength(JSON.stringify(meSummary(new URLSearchParams())));
const PAGE_BYTES = Buffer.byteLength(
  JSON.stringify(meSummary(new URLSearchParams("nodes_limit=100&nodes_offset=0"))),
);

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/** 每个页面单独记录请求，便于断言「旧页面不传参数 / 订阅页只发一次」。 */
async function mockApi(page, sink, { legacyPagination = false } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    sink.push({ method: request.method(), path: p, url: url.toString() });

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
        version: "0.19.6",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") {
      // 旧后端：忽略 nodes_limit，仍返回完整数组（nodes_limit 回显 0）。
      return json(
        route,
        meSummary(legacyPagination ? new URLSearchParams() : url.searchParams),
      );
    }
    if (p === "/api/v1/me/traffic") return json(route, { days: [] });
    if (p === "/api/v1/me/node-usage") return json(route, { days: 7, items: [] });
    if (p === "/api/v1/me/node-status") return json(route, nodeStatus());
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, { items: [], quota: { used: 0, limit: 5 } });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, { items: [] });
    }
    if (p === "/api/v1/me/login-history") return json(route, { items: [] });
    if (p === "/api/v1/me/security/subscription-alert") {
      return json(route, {
        suspected: false,
        level: "info",
        reasons: [],
        window_seconds: 600,
        distinct_ips: 0,
        fetch_count: 0,
        last_fetched_at: null,
      });
    }
    if (p === "/api/v1/me/telegram") {
      return json(route, {
        bound: false,
        username: null,
        chat_masked: null,
        prefs: {
          renewal: true,
          login_new_ip: true,
          enforcement: true,
          leak: false,
        },
      });
    }
    if (p === "/api/v1/orders") return json(route, { items: [] });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/updates") {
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
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与断言                                                        */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: true,
  args: ["--disable-gpu"],
});

const report = {
  base: BASE,
  dist: relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {
    nodesTotal: TOTAL_NODES,
    pageSize: PAGE_SIZE,
    fullSummaryBytes: FULL_BYTES,
    pageSummaryBytes: PAGE_BYTES,
    payloadReductionPct: Number(
      ((1 - PAGE_BYTES / FULL_BYTES) * 100).toFixed(1),
    ),
  },
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({
  width = 1440,
  height = 1000,
  theme = "dark",
  legacyPagination = false,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(
    ({ theme: initialTheme }) => {
      localStorage.setItem("pierwave.theme", initialTheme);
      localStorage.setItem("pierwave.locale", "zh-CN");
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, requests, { legacyPagination });
  return { context, page, errors, requests };
}

async function shot(page, file, { fullPage = false } = {}) {
  await page.screenshot({ path: resolve(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function settle(page) {
  await page.waitForSelector('[data-slot="me-nodes-grid"]', {
    timeout: 30_000,
  });
  await page.waitForTimeout(300);
}

async function readNodes(page) {
  return page.evaluate(() => {
    const pagination = document.querySelector(
      '[data-slot="me-nodes-pagination"]',
    );
    const count = pagination?.querySelector(
      '[data-slot="me-nodes-pagination-count"]',
    );
    const loadMore = pagination?.querySelector(
      '[data-slot="me-nodes-load-more"]',
    );
    const allLoaded = pagination?.querySelector(
      '[data-slot="me-nodes-all-loaded"]',
    );
    const badge = document.querySelector('[data-slot="me-nodes-count"]');
    return {
      tiles: document.querySelectorAll('[data-slot="me-node-tile"]').length,
      badge: badge?.textContent?.trim() ?? "",
      pagination: pagination
        ? {
            shown: Number(pagination.getAttribute("data-shown")),
            total: Number(pagination.getAttribute("data-total")),
            countText: count?.textContent?.trim() ?? "",
            loadMore: Boolean(loadMore),
            allLoaded: Boolean(allLoaded),
          }
        : null,
      filterCount:
        document
          .querySelector('[data-slot="me-nodes-filter-count"]')
          ?.textContent?.trim() ?? "",
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    };
  });
}

function summaryRequests(requests) {
  return requests.filter((request) => request.path === "/api/v1/me/summary");
}

function paginatedSummaryRequests(requests) {
  return summaryRequests(requests).filter(
    (request) => new URL(request.url).searchParams.get("nodes_limit") !== null,
  );
}

async function clickLoadMore(page) {
  const button = page.locator('[data-slot="me-nodes-load-more"]');
  await button.scrollIntoViewIfNeeded();
  await button.click();
}

async function scrollToPagination(page) {
  await page
    .locator('[data-slot="me-nodes-pagination"]')
    .scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
}

/* ------------------------------------------------------------------ */
/* 1440 暗色：订阅页首屏 / 加载更多 / 全部加载                         */
/* ------------------------------------------------------------------ */

let subscriptionSummaryRequests;
{
  const { context, page, errors, requests } = await newPage();
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await settle(page);

  subscriptionSummaryRequests = summaryRequests(requests);
  check(
    "订阅页首次只发一次 summary 请求",
    subscriptionSummaryRequests.length === 1,
    `requests=${subscriptionSummaryRequests.length}`,
  );
  check(
    "订阅页首次请求带 nodes_limit=100",
    subscriptionSummaryRequests[0] !== undefined &&
      new URL(subscriptionSummaryRequests[0].url).searchParams.get(
        "nodes_limit",
      ) === "100",
    subscriptionSummaryRequests[0]?.url ?? "no request",
  );
  check(
    "订阅页没有拉完整节点数组",
    paginatedSummaryRequests(requests).length === subscriptionSummaryRequests.length,
    `all=${subscriptionSummaryRequests.length} paged=${paginatedSummaryRequests(requests).length}`,
  );

  const first = await readNodes(page);
  report.metrics.first1440Dark = first;
  check("首屏只挂 100 个节点磁贴", first.tiles === PAGE_SIZE, `tiles=${first.tiles}`);
  check("徽章显示节点总数 260", first.badge === "260", `badge=${first.badge}`);
  check(
    "首屏分页文案是「已加载 100 / 260 个节点」",
    first.pagination?.shown === 100 &&
      first.pagination?.total === 260 &&
      first.pagination?.countText.includes("100") &&
      first.pagination?.countText.includes("260"),
    JSON.stringify(first.pagination),
  );
  check("首屏有加载更多按钮", first.pagination?.loadMore === true);
  check(
    "非筛选计数显示总数 260",
    first.filterCount.includes("260"),
    first.filterCount,
  );
  await shot(page, "me-subscription-260-first-1440-dark.png");
  await scrollToPagination(page);
  await shot(page, "me-subscription-260-first-1440-dark-pager.png");

  await clickLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-slot="me-node-tile"]').length === 200,
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(250);
  const second = await readNodes(page);
  check("加载更多后 200 个磁贴", second.tiles === 200, `tiles=${second.tiles}`);
  check(
    "第二次分页请求 offset=100",
    paginatedSummaryRequests(requests).some(
      (request) =>
        new URL(request.url).searchParams.get("nodes_offset") === "100",
    ),
    paginatedSummaryRequests(requests).map((request) => request.url).join("\n"),
  );
  await scrollToPagination(page);
  await shot(page, "me-subscription-260-load-more-1440-dark-pager.png");

  await clickLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-slot="me-node-tile"]').length === 260,
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(250);
  const last = await readNodes(page);
  check("再次加载后 260 个磁贴", last.tiles === 260, `tiles=${last.tiles}`);
  check(
    "第三次分页请求 offset=200",
    paginatedSummaryRequests(requests).some(
      (request) =>
        new URL(request.url).searchParams.get("nodes_offset") === "200",
    ),
    paginatedSummaryRequests(requests).map((request) => request.url).join("\n"),
  );
  check(
    "全部加载后显示「已全部加载」",
    last.pagination?.allLoaded === true &&
      last.pagination?.loadMore === false,
    JSON.stringify(last.pagination),
  );
  await scrollToPagination(page);
  await shot(page, "me-subscription-260-all-loaded-1440-dark-pager.png");
  report.metrics.paginationRequests = paginatedSummaryRequests(requests).map(
    (request) => {
      const params = new URL(request.url).searchParams;
      return {
        nodes_limit: params.get("nodes_limit"),
        nodes_offset: params.get("nodes_offset"),
      };
    },
  );
  check(
    "1440 无横向溢出",
    last.documentScrollWidth <= last.viewport + 1,
    `scrollWidth=${last.documentScrollWidth} viewport=${last.viewport}`,
  );
  check("订阅页无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 旧 summary：/me 概览仍取完整数组                                    */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors, requests } = await newPage();
  await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-slot="me-resource-nodes-count"]', {
    timeout: 30_000,
  });
  await page.waitForTimeout(300);
  const summary = summaryRequests(requests);
  check(
    "概览页 summary 请求不带 nodes_limit",
    summary.length > 0 &&
      summary.every(
        (request) =>
          new URL(request.url).searchParams.get("nodes_limit") === null,
      ),
    summary.map((request) => request.url).join("\n"),
  );
  const countText = await page
    .locator('[data-slot="me-resource-nodes-count"]')
    .innerText();
  check(
    "概览页资源卡仍显示完整 260 个节点",
    countText.includes("260"),
    countText,
  );
  await shot(page, "me-overview-full-summary-1440-dark.png");

  // 从概览点进订阅页：placeholder 用完整 summary 本地切出 100 个，
  // 不闪整页骨架，也不会先渲染 260 个磁贴；后台仍只发一页请求。
  await page
    .locator('[data-slot="me-tabs"] a[href="/me/subscription"]')
    .click();
  await page.waitForSelector('[data-slot="me-nodes-grid"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(400);
  const afterNav = await readNodes(page);
  check(
    "从概览切到订阅页首屏仍是 100 个磁贴（不闪全量）",
    afterNav.tiles === PAGE_SIZE,
    `tiles=${afterNav.tiles}`,
  );
  check(
    "切到订阅页后请求带 nodes_limit=100",
    paginatedSummaryRequests(requests).length === 1,
    paginatedSummaryRequests(requests).map((request) => request.url).join("\n"),
  );
  await shot(page, "me-subscription-from-overview-1440-dark.png");
  check("概览页无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 旧后端：忽略 nodes_limit 时继续用完整数组                            */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors, requests } = await newPage({
    legacyPagination: true,
  });
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readNodes(page);
  check(
    "旧后端返回完整数组时仍渲染 260 个磁贴",
    view.tiles === TOTAL_NODES,
    `tiles=${view.tiles}`,
  );
  check(
    "旧后端不显示分页页脚",
    view.pagination === null,
    JSON.stringify(view.pagination),
  );
  await page.waitForTimeout(400);
  check(
    "旧后端不会为第二页再发请求",
    summaryRequests(requests).length === 1,
    summaryRequests(requests).map((request) => request.url).join("\n"),
  );
  await shot(page, "me-subscription-legacy-full-1440-dark.png");
  check(
    "旧后端无控制台错误",
    errors.length === 0,
    errors.join("\n").slice(0, 600),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1440 亮色 + 390 亮暗                                                */
/* ------------------------------------------------------------------ */

for (const variant of [
  { width: 1440, height: 1000, theme: "light", label: "1440-light" },
  { width: 390, height: 844, theme: "dark", label: "390-dark" },
  { width: 390, height: 844, theme: "light", label: "390-light" },
]) {
  const { context, page, errors, requests } = await newPage(variant);
  await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
  await settle(page);
  const first = await readNodes(page);
  report.metrics[`first-${variant.label}`] = first;
  check(
    `${variant.label} 首屏 100 个磁贴`,
    first.tiles === PAGE_SIZE,
    `tiles=${first.tiles}`,
  );
  check(
    `${variant.label} summary 请求带 nodes_limit=100`,
    paginatedSummaryRequests(requests).length === 1,
    paginatedSummaryRequests(requests).map((request) => request.url).join("\n"),
  );
  check(
    `${variant.label} 无横向溢出`,
    first.documentScrollWidth <= first.viewport + 1,
    `scrollWidth=${first.documentScrollWidth} viewport=${first.viewport}`,
  );
  await shot(page, `me-subscription-260-first-${variant.label}.png`);
  await scrollToPagination(page);
  await shot(page, `me-subscription-260-first-${variant.label}-pager.png`);

  await clickLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-slot="me-node-tile"]').length === 200,
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(250);
  const second = await readNodes(page);
  check(
    `${variant.label} 加载更多后 200 个磁贴`,
    second.tiles === 200,
    `tiles=${second.tiles}`,
  );
  check(
    `${variant.label} 加载更多后无横向溢出`,
    second.documentScrollWidth <= second.viewport + 1,
    `scrollWidth=${second.documentScrollWidth} viewport=${second.viewport}`,
  );
  await scrollToPagination(page);
  await shot(page, `me-subscription-260-load-more-${variant.label}-pager.png`);
  check(
    `${variant.label} 无控制台错误`,
    errors.length === 0,
    errors.join("\n").slice(0, 600),
  );
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

await browser.close();
server.close();
writeFileSync(
  resolve(OUT, "report.json"),
  JSON.stringify(report, null, 2),
);

const failed = report.checks.filter((item) => !item.ok);
console.log(
  `me-subscription-pagination: ${report.checks.length - failed.length}/${report.checks.length} checks passed`,
);
console.log(
  `screenshots: ${report.screenshots.length} · summary ${FULL_BYTES} → ${PAGE_BYTES} bytes (-${report.metrics.payloadReductionPct}%)`,
);
if (failed.length > 0) {
  console.error(failed.map((item) => `- ${item.name}: ${item.detail}`).join("\n"));
  process.exitCode = 1;
}
