// 长列表分页 / 增量加载的浏览器验收：截图 + 运行时断言。
//
// 前置：`cd web && npm run build`（脚本自己复制 dist 快照并起静态服务器，
// 不需要主控 / 数据库 / 真实 Agent；API 与实时速率都由 Playwright 拦截）。
// 用法：`node web/scripts/shots-list-pagination.mjs`
//   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
//   - `--check`：未指定 OUT_DIR 时落到系统临时目录，供 `make check` 使用。
//
// 覆盖：
// - 公开状态页 260 台：首屏只挂 40 张卡、底部「已加载 40 / 260 台」+「加载更多」；
//   点一次 → 80 台；一路点完 → 260 台；首屏 DOM ≈ 全量 DOM 的 1/6；
// - 列表视图同样只挂 40 行，加载更多 → 80 行；
// - 筛选 / 搜索 / 分组变化回到第一页（40 台），清除后也回到 40；
// - 实时速率 WebSocket 帧仍能更新卡片上的下行速率（不因分页被卸载）；
// - 后台服务器列表 260 行：每页 50，页脚「第 1–50 台，共 260 台」、
//   上一页 / 下一页 / 页码 1–6；翻页、末页 10 行、筛选变化回第一页；
// - 批量选择跨页保留：第 1 页选 3 台 → 第 2 页选 1 台 → 回第 1 页仍是 4 台，
//   批量条写明「跨页保留」；表头全选只作用于当前页；
// - 390 服务器卡片同样每页 50，翻页后仍是卡片；
// - 用户列表 200 条：服务端每页 50（limit=50&offset=N），total 驱动 4 页；
//   翻到第 4 页、搜索从第 4 页重置到第 1 页且只剩匹配项，清除搜索回第 1 页；
// - 1440 / 390、亮 / 暗无横向溢出、无控制台错误。
//
// 截图落在 `web/screenshots/list-pagination/`，断言报告在 report.json。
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
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
const CHECK = process.argv.includes("--check");
const OUT = process.env.OUT_DIR
  ? resolve(process.env.OUT_DIR)
  : CHECK
    ? mkdtempSync(resolve(tmpdir(), "pierwave-list-pagination-"))
    : resolve(WEB, "screenshots/list-pagination");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 的依赖里；与其它截图脚本相同的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(WEB, "..", ".npm-cache", "_npx");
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

/** 复制一份 `dist` 快照：并行 lane 正在 rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-list-pagination-"));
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
    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = resolve(DIST, relative);
    if (!file.startsWith(DIST + sep) && file !== DIST) throw new Error("path escape");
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

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3_600;
const GB = 1024 ** 3;

/** 260 台公开节点：名称 / 分组 / 在线状态都可预测。 */
function publicServers() {
  const groups = ["日本", "北美", "其它"];
  return Array.from({ length: 260 }, (_, index) => {
    const online = index % 13 !== 0 && index % 17 !== 0;
    const group = groups[Math.floor(index / 87)] ?? "其它";
    return {
      id: `srv-${String(index + 1).padStart(3, "0")}`,
      name: `srv-${String(index + 1).padStart(3, "0")}`,
      online,
      xray_running: online,
      load1: Number((0.4 + (index % 12) * 0.12).toFixed(2)),
      mem_used: 2_400_000_000 + (index % 20) * 40_000_000,
      mem_total: 8_000_000_000,
      disk_used: 41_000_000_000 + (index % 15) * 90_000_000,
      disk_total: 120_000_000_000,
      uptime_secs: 864_000 + index * 3_600,
      last_seen: NOW - (online ? 12 : 620),
      net_rx_bps: online ? 320_000 + index * 24_000 : null,
      net_tx_bps: online ? 96_000 + index * 7_000 : null,
      net_rx_bytes: 8_400_000_000 + index * 90_000_000,
      net_tx_bytes: 2_100_000_000 + index * 22_000_000,
      latency_ms: online ? 34 + (index % 40) : null,
      country_code: ["JP", "US", "SG", "DE"][index % 4],
      os_name: "Debian GNU/Linux",
      os_version: "13",
      virt: "kvm",
      arch: "x86_64",
      uptime_24h: online ? 0.998 : 0.6,
      uptime_7d: online ? 0.996 : 0.7,
      buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
        ts: NOW - (23 - hour) * HOUR,
        online_ratio: online ? 0.99 : 0.6,
      })),
      outage_minutes_24h: online ? 0 : 120,
      first_seen_at: NOW - 86_400 * 90,
      inbound_count: 3,
      buckets_7d: Array.from({ length: 7 }, () => ({
        day: "2026-12-01",
        online_ratio: online ? 0.99 : 0.7,
        samples: 1440,
      })),
      group_name: group,
      billing_hidden: true,
    };
  });
}

const PUBLIC_SERVERS = publicServers();
const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: PUBLIC_SERVERS.length,
    servers_online: PUBLIC_SERVERS.filter((server) => server.online).length,
    nodes_total: PUBLIC_SERVERS.length,
    traffic_today: 154 * GB,
    traffic_month: 714 * GB,
  },
  servers: PUBLIC_SERVERS,
  series: {
    window_secs: 3_600,
    step_secs: 300,
    t: Array.from({ length: 12 }, (_, index) => NOW - (11 - index) * 300),
    rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
      10_800_000 + Math.sin(index) * 900_000,
    ),
    rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
      3_100_000 + Math.cos(index) * 280_000,
    ),
    latency_ms: Array.from({ length: 12 }, (_, index) =>
      Math.round(42 + Math.sin(index / 2) * 6),
    ),
  },
};

/** 260 台后台服务器；分组 100 / 100 / 60，全部允许批量升级。 */
function adminServers() {
  return Array.from({ length: 260 }, (_, index) => {
    const high = index >= 200;
    return {
      id: `srv-${String(index + 1).padStart(3, "0")}`,
      name: `srv-${String(index + 1).padStart(3, "0")}`,
      address: `srv-${String(index + 1).padStart(3, "0")}.example.com`,
      xray_mode: "external",
      status: high && index % 2 === 0 ? "offline" : "online",
      last_seen_at: NOW - 12,
      config_version: 12,
      created_at: NOW - 30 * 86_400,
      agent_version: "0.19.6",
      allow_agent_upgrade: true,
      agent_target_version: null,
      xray_running: high && index % 2 === 0 ? false : true,
      nginx_running: true,
      load1: 0.42,
      mem_used: 4 * GB,
      mem_total: 8 * GB,
      disk_used: 60 * GB,
      disk_total: 120 * GB,
      uptime_secs: 864_000,
      latency_ms: 28,
      net_rx_bps: 320_000,
      net_tx_bps: 96_000,
      health_at: NOW - 12,
      arch: "x86_64",
      os_name: "Debian GNU/Linux",
      os_version: "12",
      virt: "kvm",
      country_code: index < 100 ? "HK" : index < 200 ? "JP" : "US",
      group_name: index < 100 ? "香港" : index < 200 ? "日本" : "北美",
      port_start: 30_000,
      port_end: 31_000,
      port_allow: [],
      internal_address: null,
      nic_name: null,
    };
  });
}

const ADMIN_SERVERS = adminServers();

/** 200 个用户；搜索 `member-01` 命中 10 个。 */
function adminUsers() {
  return Array.from({ length: 200 }, (_, index) => {
    const number = String(index + 1).padStart(3, "0");
    return {
      id: `u-${number}`,
      username: `member-${number}`,
      role: "user",
      status: index % 29 === 0 ? "disabled" : "active",
      short_code: `code${number}`,
      quota_bytes: null,
      used_bytes: (index % 7) * GB,
      quota_exceeded: false,
      created_at: NOW - (index + 1) * 86_400,
      package_count: 0,
      packages: [],
      package_quota_bytes: 0,
      package_used_bytes: 0,
      package_worst_status: "none",
      rule_template_id: null,
      subscription_template_id: null,
    };
  });
}

const ADMIN_USERS = adminUsers();

const UPDATES = {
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
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------------------------ */
/* API mock                                                            */
/* ------------------------------------------------------------------ */

/** 只给用户列表加延迟，用于验证翻页请求期间不显示上一页行。 */
let usersDelayMs = 0;

async function mockApi(page) {
  const requests = [];
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();
    requests.push({ method, path: pathname, search: url.search });

    if (pathname === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
        },
      });
    }
    if (pathname === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.6",
        panel_name: "PierWave",
      });
    }
    if (pathname === "/api/v1/updates") return json(route, UPDATES);
    if (pathname === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    if (pathname === "/api/v1/orders") return json(route, { items: [] });
    if (pathname === "/api/v1/public/status") {
      return json(route, PUBLIC_STATUS);
    }
    if (pathname === "/api/v1/public-status/servers") {
      return json(route, { items: [] });
    }
    if (pathname === "/api/v1/servers") {
      return json(route, { items: ADMIN_SERVERS });
    }
    if (pathname === "/api/v1/users" && method === "GET") {
      if (usersDelayMs > 0) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, usersDelayMs));
      }
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const matched = q
        ? ADMIN_USERS.filter(
            (user) =>
              user.username.toLowerCase().includes(q) ||
              user.short_code.toLowerCase().includes(q),
          )
        : ADMIN_USERS;
      // 新主控契约：limit 1..200、offset >= 0，响应回显 total/limit/offset。
      const limit = Math.min(
        200,
        Math.max(1, Number(url.searchParams.get("limit") ?? 200) || 200),
      );
      const offset = Math.max(
        0,
        Number(url.searchParams.get("offset") ?? 0) || 0,
      );
      return json(route, {
        items: matched.slice(offset, offset + limit),
        total: matched.length,
        limit,
        offset,
      });
    }
    return json(route, { items: [] });
  });
  return requests;
}

/* ------------------------------------------------------------------ */
/* 浏览器                                                              */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: process.env.HEADED !== "1",
  args: ["--disable-gpu"],
});

const report = {
  base: BASE,
  checks: [],
  metrics: {},
  screenshots: [],
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

/**
 * 一个页面：固定主题 / 语言，拦截 API，并把 WebSocket 换成一个可由测试
 * 手动推帧的假连接。公开实时速率的前端代码不需要改动。
 */
async function newPage({ width = 1440, height = 900, theme = "dark" } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme: initialTheme }) => {
      localStorage.setItem("pierwave.theme", initialTheme);
      localStorage.setItem("pierwave.locale", "zh-CN");
      class FakeWebSocket {
        constructor(url) {
          this.url = String(url);
          this.readyState = 0;
          window.__pierwaveSocket = this;
          setTimeout(() => {
            this.readyState = 1;
            this.onopen?.({ type: "open" });
          }, 0);
        }
        send() {}
        close() {
          this.readyState = 3;
        }
      }
      window.WebSocket = FakeWebSocket;
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const requests = await mockApi(page);
  return { context, page, errors, requests };
}

async function shot(page, name) {
  const file = resolve(OUT, `${name}.png`);
  await page.screenshot({ path: file, animations: "disabled" });
  report.screenshots.push({ name, file: file.slice(WEB.length + 1) });
  return file;
}

async function countDom(page) {
  return page.evaluate(() => document.getElementsByTagName("*").length);
}

async function overflow(page) {
  return page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
  }));
}

async function noOverflow(label, page) {
  const metrics = await overflow(page);
  check(
    `${label}: no horizontal overflow`,
    metrics.document <= metrics.viewport + 1,
    JSON.stringify(metrics),
  );
}

function cardCount(page) {
  return page.locator('[data-slot="status-server-card"]').count();
}

async function waitCards(page, count) {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[data-slot="status-server-card"]').length ===
      expected,
    count,
  );
}

/** 点一次「加载更多」，等卡片数量严格增加（筛选后的总数未知）。 */
async function loadMoreOnce(page) {
  const before = await cardCount(page);
  await page.locator('[data-slot="status-load-more"]').click();
  await page.waitForFunction(
    (previous) =>
      document.querySelectorAll('[data-slot="status-server-card"]').length >
      previous,
    before,
  );
  return cardCount(page);
}

async function publicTableRows(page) {
  return page.locator('[data-slot="status-table"] tbody tr').count();
}

async function serverRows(page) {
  return page.locator("table tbody tr").count();
}

async function waitServerRows(page, count) {
  await page.waitForFunction(
    (expected) => document.querySelectorAll("table tbody tr").length === expected,
    count,
  );
}

async function waitServerCards(page, count) {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[data-slot="mobile-data-card"]').length ===
      expected,
    count,
  );
}

function paginationSummary(page) {
  return page.locator('[data-slot="list-pagination-summary"]').textContent();
}

/* ------------------------------------------------------------------ */
/* 公开状态页                                                          */
/* ------------------------------------------------------------------ */

async function checkPublicDesktop() {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await waitCards(page, 40);

  const firstNodes = await countDom(page);
  const countText = await page
    .locator('[data-slot="status-pagination-count"]')
    .textContent();
  check("public/1440: first screen renders exactly 40 cards", (await cardCount(page)) === 40);
  check(
    "public/1440: footer reports loaded 40 / 260",
    /已加载\s*40\s*\/\s*260/.test(countText ?? ""),
    countText ?? "",
  );
  assert.equal(await page.locator('[data-slot="status-load-more"]').count(), 1);
  await shot(page, "public-260-first-1440-dark");
  // 单独截页脚：首屏上方是 Hero + 卡片，控件在列表尽头。
  await page.locator('[data-slot="status-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "public-260-first-footer-1440-dark");

  // 点一次「加载更多」→ 80 台；滚动位置不能被重置（停在原列表附近）。
  const scrollBeforeLoadMore = await page.evaluate(() => window.scrollY);
  await page.locator('[data-slot="status-load-more"]').click();
  await waitCards(page, 80);
  const scrollAfterLoadMore = await page.evaluate(() => window.scrollY);
  check(
    "public/1440: load more keeps the scroll position",
    Math.abs(scrollAfterLoadMore - scrollBeforeLoadMore) <= 2,
    `${scrollBeforeLoadMore} -> ${scrollAfterLoadMore}`,
  );
  const loadMoreText = await page
    .locator('[data-slot="status-pagination-count"]')
    .textContent();
  check(
    "public/1440: load more appends one page to 80 / 260",
    /已加载\s*80\s*\/\s*260/.test(loadMoreText ?? ""),
    loadMoreText ?? "",
  );
  await shot(page, "public-260-load-more-1440-dark");
  await page.locator('[data-slot="status-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "public-260-load-more-footer-1440-dark");

  // 一路加载完：既验证按钮会消失，也拿到「全量 260 台」的 DOM 基线。
  for (let index = 0; index < 10; index += 1) {
    const button = page.locator('[data-slot="status-load-more"]');
    if ((await button.count()) === 0) break;
    const before = await cardCount(page);
    await button.click();
    await waitCards(page, Math.min(260, before + 40));
  }
  await waitCards(page, 260);
  const allNodes = await countDom(page);
  await page.locator('[data-slot="status-all-loaded"]').waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("data-slot") === "status-all-loaded",
  );
  const allLoadedFocus = await page.evaluate(() => ({
    slot: document.activeElement?.getAttribute("data-slot") ?? null,
    tabIndex: (document.activeElement instanceof HTMLElement)
      ? document.activeElement.tabIndex
      : null,
  }));
  check(
    "public/1440: focus moves to the all-loaded state on the last page",
    allLoadedFocus.slot === "status-all-loaded" && allLoadedFocus.tabIndex === -1,
    JSON.stringify(allLoadedFocus),
  );
  check(
    "public/1440: first-screen DOM is about one sixth of all 260 nodes",
    firstNodes * 5.5 <= allNodes,
    `first=${firstNodes}, all=${allNodes}, ratio=${(firstNodes / allNodes).toFixed(3)}`,
  );
  // 需求给出的旧基线是 260 台约 36,000 节点；1/6 即 6,000。
  check(
    "public/1440: first-screen DOM is below the 36k / 6 target",
    firstNodes <= 6_000,
    String(firstNodes),
  );
  report.metrics.public = { firstNodes, allNodes, ratio: firstNodes / allNodes };
  await shot(page, "public-260-all-loaded-1440-dark");

  await context.close();
  check("public/1440: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkPublicFilters() {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await waitCards(page, 40);

  // 先加载到 80，再切换状态筛选，确认回到第一页（40）而不是保留 80。
  await loadMoreOnce(page);
  await page
    .locator('[data-slot="status-toolbar"] button')
    .filter({ hasText: "在线" })
    .first()
    .click();
  await waitCards(page, 40);
  check("public/1440: status filter resets to the first page (40)", true);

  // 再追加一页，切换分组，仍回到 40。
  await loadMoreOnce(page);
  await page.getByRole("button", { name: /^日本/ }).click();
  await waitCards(page, 40);
  check("public/1440: group filter resets to the first page (40)", true);

  // 再追加一页，输入搜索，仍回到 40。
  await loadMoreOnce(page);
  await page
    .getByRole("searchbox", { name: "按名称搜索节点" })
    .fill("srv-0");
  await waitCards(page, 40);
  check("public/1440: search resets to the first page (40)", true);
  await shot(page, "public-filter-reset-1440-dark");
  await page.locator('[data-slot="status-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "public-filter-reset-footer-1440-dark");

  // 清除筛选（分组 + 搜索 + 状态）后仍是第一页。
  await page.getByRole("button", { name: "清除筛选" }).click();
  await waitCards(page, 40);
  check("public/1440: clearing filters stays on the first page (40)", true);
  await noOverflow("public/1440", page);

  await context.close();
  check("public-filters: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkPublicRealtime() {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await waitCards(page, 40);
  await page.waitForFunction(
    () =>
      window.__pierwaveSocket !== undefined &&
      window.__pierwaveSocket.onmessage !== null,
  );

  // 第一台（srv-001）故意是离线：离线卡片的速率会一直显示 —。用第二张
  // 在线卡片验证实时帧，避免把「离线不显示速率」误判成分页没更新。
  const cell = page
    .locator('[data-slot="status-server-card"]')
    .nth(1)
    .locator(
      '[data-slot="traffic-value"][data-traffic-kind="rate"][data-rate-direction="rx"]',
    );
  const before = await cell.textContent();
  await page.evaluate(() => {
    window.__pierwaveSocket.onmessage?.({
      data: JSON.stringify({
        type: "rates",
        at: Math.floor(Date.now() / 1000),
        servers: [{ id: "srv-002", rx_bps: 123_456_789, tx_bps: 2_345_678 }],
      }),
    });
  });
  await page.waitForFunction(
    (previous) => {
      const node = document.querySelectorAll(
        '[data-slot="status-server-card"] [data-slot="traffic-value"][data-traffic-kind="rate"][data-rate-direction="rx"]',
      )[1];
      return node !== undefined && node.textContent !== previous;
    },
    before,
  );
  const after = await cell.textContent();
  check(
    "public/1440: WebSocket rate frame still updates a mounted card",
    after !== before,
    `${before} -> ${after}`,
  );
  await shot(page, "public-realtime-1440-dark");

  await context.close();
  check("public-realtime: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkPublicListView() {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await waitCards(page, 40);
  await page.locator('button[title="列表视图"]').click();
  await page.locator('[data-slot="status-table"]').waitFor();
  check(
    "public/1440 list: first page renders 40 rows",
    (await publicTableRows(page)) === 40,
  );
  await shot(page, "public-list-first-1440-dark");
  await page.locator('[data-slot="status-load-more"]').click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-slot="status-table"] tbody tr').length === 80,
  );
  check(
    "public/1440 list: load more appends to 80 rows",
    (await publicTableRows(page)) === 80,
  );
  await shot(page, "public-list-load-more-1440-dark");
  await noOverflow("public-list/1440", page);

  await context.close();
  check("public-list: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkPublicMobile() {
  const { context, page, errors } = await newPage({ width: 390, height: 844 });
  await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
  await waitCards(page, 40);
  check("public/390: first screen renders exactly 40 cards", (await cardCount(page)) === 40);
  await noOverflow("public/390", page);
  await shot(page, "public-260-first-390-dark");
  await page.locator('[data-slot="status-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "public-260-first-footer-390-dark");
  await page.locator('[data-slot="status-load-more"]').click();
  await waitCards(page, 80);
  check("public/390: load more appends to 80 cards", (await cardCount(page)) === 80);
  await noOverflow("public-390-load-more", page);
  // 点完按钮后滚动位置仍在原卡片附近（增量加载不跳回顶部）。
  await shot(page, "public-260-load-more-390-dark");
  await page.locator('[data-slot="status-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "public-260-load-more-footer-390-dark");

  await context.close();
  check("public/390: no runtime errors", errors.length === 0, errors.join("\n"));
}

/* ------------------------------------------------------------------ */
/* 后台服务器列表                                                      */
/* ------------------------------------------------------------------ */

async function selectGroup(page, name) {
  await page.getByRole("combobox", { name: "按分组筛选服务器" }).click();
  await page.getByRole("option", { name, exact: true }).click();
}

async function checkServersDesktop() {
  const { context, page, errors, requests } = await newPage({
    width: 1440,
    height: 900,
  });
  await page.goto(`${BASE}/servers`, { waitUntil: "domcontentloaded" });
  await waitServerRows(page, 50);

  check("servers/1440: first page renders exactly 50 rows", (await serverRows(page)) === 50);
  check(
    "servers/1440: footer shows 1–50 of 260",
    /第\s*1[–-]50\s*台，共\s*260\s*台/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  const firstPageNodes = await countDom(page);
  check(
    "servers/1440: first-page DOM is well below the old 19k baseline",
    firstPageNodes <= 9_500,
    String(firstPageNodes),
  );
  const serverRequestsAfterLoad = requests.filter(
    (item) => item.path === "/api/v1/servers",
  ).length;
  report.metrics.servers = { firstPageNodes };
  await shot(page, "servers-260-first-1440-dark");
  await page.locator('[data-slot="server-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "servers-260-first-footer-1440-dark");

  // 下一页 → 51–100，首行换成 srv-051；页面滚回列表顶部。
  const serverScrollBefore = await page
    .locator("#main-content")
    .evaluate((element) => element.scrollTop);
  await page.locator('[data-slot="list-page-next"]').click();
  await waitServerRows(page, 50);
  await page.waitForFunction(
    (previous) =>
      document.querySelector("#main-content")?.scrollTop < previous,
    serverScrollBefore,
  );
  const serverScrollAfter = await page
    .locator("#main-content")
    .evaluate((element) => element.scrollTop);
  check(
    "servers/1440: page change scrolls back to the list top",
    serverScrollAfter < serverScrollBefore,
    `before=${serverScrollBefore}, after=${serverScrollAfter}`,
  );
  check(
    "servers/1440: next page shows 51–100",
    /第\s*51[–-]100\s*台，共\s*260\s*台/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  const secondFirstRow = await page.locator("tbody tr").first().textContent();
  check("servers/1440: page 2 starts at srv-051", /srv-051/.test(secondFirstRow ?? ""));
  await shot(page, "servers-260-page-2-1440-dark");

  // 末页 → 10 行（251–260）。
  await page.locator('[data-slot="list-page-number"]').last().click();
  await waitServerRows(page, 10);
  check(
    "servers/1440: last page has 10 rows (251–260)",
    /第\s*251[–-]260\s*台，共\s*260\s*台/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  await shot(page, "servers-260-last-page-1440-dark");

  // 翻回第 3 页，再选分组：筛选变化必须回第一页。
  await page.locator('[data-slot="list-page-number"]').filter({ hasText: /^3$/ }).click();
  await waitServerRows(page, 50);
  await selectGroup(page, "香港");
  await waitServerRows(page, 50);
  const filteredSummary = (await paginationSummary(page)) ?? "";
  check(
    "servers/1440: group filter resets to page 1 (1–50 of 100)",
    /第\s*1[–-]50\s*台，共\s*100\s*台/.test(filteredSummary),
    filteredSummary,
  );
  check(
    "servers/1440: group filter applies to the visible rows",
    /srv-001/.test((await page.locator("tbody tr").first().textContent()) ?? ""),
  );
  await shot(page, "servers-filter-reset-1440-dark");
  await page.locator('[data-slot="server-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "servers-filter-reset-footer-1440-dark");

  // 批量选择：第 1 页选 3 台，第 2 页选 1 台，回第 1 页仍是 4 台。
  const checkbox = (name) =>
    page.getByRole("checkbox", { name: `选择 ${name} 参与批量升级` });
  for (const name of ["srv-001", "srv-002", "srv-003"]) {
    await checkbox(name).click();
  }
  await page
    .locator('[data-slot="batch-selection-scope"]')
    .waitFor();
  check(
    "servers/1440: batch bar explains cross-page selection",
    /跨页保留/.test(
      (await page.locator('[data-slot="batch-selection-scope"]').textContent()) ??
        "",
    ),
  );
  await page.locator('[data-slot="list-page-next"]').click();
  await waitServerRows(page, 50);
  await checkbox("srv-051").click();
  check(
    "servers/1440: selection survives a page change (4 selected)",
    /已选\s*4\s*台/.test(await page.getByText(/已选\s*\d+\s*台/).first().textContent() ?? ""),
  );
  await page.locator('[data-slot="list-page-prev"]').click();
  await waitServerRows(page, 50);
  check(
    "servers/1440: page 1 checkboxes remain checked after returning",
    (await checkbox("srv-001").isChecked()) &&
      (await checkbox("srv-002").isChecked()) &&
      (await checkbox("srv-003").isChecked()),
  );
  await shot(page, "servers-selection-1440-dark");

  // 表头全选只作用于当前页：第 1 页 50 台 + 第 2 页的 1 台 = 51。
  await page
    .getByRole("checkbox", { name: "全选当前页可批量升级的服务器" })
    .click();
  await page.waitForFunction(
    () => /已选\s*51\s*台/.test(document.body.textContent ?? ""),
  );
  check(
    "servers/1440: select-all only adds the current page (51 total)",
    true,
  );
  await page.getByRole("button", { name: "取消选择" }).click();

  const serverRequestsAfterPaging = requests.filter(
    (item) => item.path === "/api/v1/servers",
  ).length;
  check(
    "servers/1440: pagination does not refetch the server list",
    serverRequestsAfterPaging === serverRequestsAfterLoad,
    `${serverRequestsAfterLoad} -> ${serverRequestsAfterPaging}`,
  );
  report.metrics.servers.firstPageNodes = firstPageNodes;

  await context.close();
  check("servers/1440: no runtime errors", errors.length === 0, errors.join("\n"));
}

/** 链路拓扑深链 `?highlight=` 指向第 3 页的服务器时，必须自动翻到那一页。 */
async function checkServerHighlight() {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/servers?highlight=srv-120`, {
    waitUntil: "domcontentloaded",
  });
  await waitServerRows(page, 50);
  await page.waitForFunction(
    () => /第\s*101[–-]150\s*台，共\s*260\s*台/.test(document.body.textContent ?? ""),
  );
  check(
    "servers/1440: highlight deep link jumps to the target page (3)",
    (await page.locator('[data-slot="list-pagination"]').getAttribute("data-page")) ===
      "3",
  );
  check(
    "servers/1440: highlighted row is rendered after the page jump",
    (await page.locator("#server-row-srv-120").count()) === 1,
  );
  await shot(page, "servers-highlight-page-3-1440-dark");

  await context.close();
  check("servers-highlight: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkServersMobile() {
  const { context, page, errors } = await newPage({ width: 390, height: 844 });
  await page.goto(`${BASE}/servers`, { waitUntil: "domcontentloaded" });
  await waitServerCards(page, 50);
  check("servers/390: first page renders exactly 50 cards", true);
  await noOverflow("servers/390", page);
  await shot(page, "servers-260-first-390-dark");
  await page.locator('[data-slot="server-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "servers-260-first-footer-390-dark");
  await page.locator('[data-slot="list-page-next"]').click();
  await waitServerCards(page, 50);
  check(
    "servers/390: page 2 still renders 50 cards",
    /第\s*51[–-]100\s*台，共\s*260\s*台/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  await noOverflow("servers-390-page-2", page);
  await shot(page, "servers-260-page-2-390-dark");
  await page.locator('[data-slot="server-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "servers-260-page-2-footer-390-dark");

  await context.close();
  check("servers/390: no runtime errors", errors.length === 0, errors.join("\n"));
}

/* ------------------------------------------------------------------ */
/* 用户列表                                                            */
/* ------------------------------------------------------------------ */

async function checkUsersDesktop() {
  const { context, page, errors, requests } = await newPage({
    width: 1440,
    height: 900,
  });
  await page.goto(`${BASE}/users`, { waitUntil: "domcontentloaded" });
  await waitServerRows(page, 50);

  check("users/1440: first page renders exactly 50 rows", (await serverRows(page)) === 50);
  check(
    "users/1440: footer shows 1–50 of 200",
    /第\s*1[–-]50\s*个，共\s*200\s*个/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  const usersRequests = requests.filter(
    (item) => item.path === "/api/v1/users" && item.method === "GET",
  );
  const firstPageParams = new URLSearchParams(usersRequests[0]?.search ?? "");
  check(
    "users/1440: first request is limit=50&offset=0",
    firstPageParams.get("limit") === "50" &&
      firstPageParams.get("offset") === "0",
    usersRequests[0]?.search ?? "",
  );
  check(
    "users/1440: truncation notice is gone",
    (await page.locator('[data-slot="users-list-truncated"]').count()) === 0,
  );
  await shot(page, "users-200-first-1440-dark");
  await page.locator('[data-slot="users-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "users-200-first-footer-1440-dark");

  const scrollBeforeLastPage = await page
    .locator("#main-content")
    .evaluate((element) => element.scrollTop);
  usersDelayMs = 700;
  const lastPageRequest = page.waitForRequest((request) => {
    if (!request.url().includes("/api/v1/users")) return false;
    return new URL(request.url()).searchParams.get("offset") === "150";
  });
  await page.locator('[data-slot="list-page-number"]').last().click();
  const lastPage = await lastPageRequest;
  // 请求还没回来：旧页行必须已被骨架替换，页脚页码已经指向第 4 页。
  await page.waitForTimeout(120);
  const pendingOldRow = await page
    .getByText("member-001", { exact: true })
    .count();
  const pendingBusy = await page
    .locator('[data-slot="card-content"][aria-busy="true"]')
    .count();
  check(
    "users/1440: pending page shows a skeleton, never the previous rows",
    pendingOldRow === 0 && pendingBusy > 0,
    `oldRow=${pendingOldRow}, busy=${pendingBusy}`,
  );
  await page.getByText("member-151", { exact: true }).waitFor();
  usersDelayMs = 0;
  await page.waitForFunction(
    (previous) =>
      document.querySelector("#main-content")?.scrollTop < previous,
    scrollBeforeLastPage,
  );
  const scrollAfterLastPage = await page
    .locator("#main-content")
    .evaluate((element) => element.scrollTop);
  check(
    "users/1440: page change scrolls back to the list top",
    scrollAfterLastPage < scrollBeforeLastPage,
    `before=${scrollBeforeLastPage}, after=${scrollAfterLastPage}`,
  );
  check(
    "users/1440: last page has 50 rows (151–200)",
    /第\s*151[–-]200\s*个，共\s*200\s*个/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  const lastPageParams = new URL(lastPage.url()).searchParams;
  check(
    "users/1440: last page request is limit=50&offset=150",
    lastPageParams.get("limit") === "50" &&
      lastPageParams.get("offset") === "150",
    lastPageParams.toString(),
  );
  await shot(page, "users-200-last-page-1440-dark");

  // 搜索：从第 4 页发起，结果只有 10 条；必须回到第 1 页且页脚消失。
  const searchRequest = page.waitForRequest((request) => {
    if (!request.url().includes("/api/v1/users")) return false;
    return new URL(request.url()).searchParams.get("q") === "member-01";
  });
  await page.getByRole("textbox", { name: "搜索用户" }).fill("member-01");
  const search = await searchRequest;
  await waitServerRows(page, 10);
  check(
    "users/1440: search resets to page 1 and shows 10 matches",
    (await page.locator('[data-slot="list-pagination"]').count()) === 0,
  );
  check(
    "users/1440: search matches the expected 10 users",
    (await serverRows(page)) === 10,
  );
  const searchParams = new URL(search.url()).searchParams;
  check(
    "users/1440: search request is limit=50&offset=0&q=member-01",
    searchParams.get("limit") === "50" &&
      searchParams.get("offset") === "0" &&
      searchParams.get("q") === "member-01",
    searchParams.toString(),
  );
  await shot(page, "users-search-reset-1440-dark");

  await page.getByRole("button", { name: "清空搜索" }).click();
  await waitServerRows(page, 50);
  check(
    "users/1440: clearing search returns to the first 50-row page",
    /第\s*1[–-]50\s*个，共\s*200\s*个/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );

  await context.close();
  check("users/1440: no runtime errors", errors.length === 0, errors.join("\n"));
}

async function checkUsersMobile() {
  const { context, page, errors, requests } = await newPage({
    width: 390,
    height: 844,
  });
  await page.goto(`${BASE}/users`, { waitUntil: "domcontentloaded" });
  await waitServerCards(page, 50);
  check("users/390: first page renders exactly 50 cards", true);
  await noOverflow("users/390", page);
  await shot(page, "users-200-first-390-dark");
  await page.locator('[data-slot="users-list-pagination"]').scrollIntoViewIfNeeded();
  await shot(page, "users-200-first-footer-390-dark");
  await page.locator('[data-slot="list-page-next"]').click();
  await waitServerCards(page, 50);
  check(
    "users/390: page 2 still renders 50 cards",
    /第\s*51[–-]100\s*个，共\s*200\s*个/.test((await paginationSummary(page)) ?? ""),
    (await paginationSummary(page)) ?? "",
  );
  const page2Params = new URLSearchParams(
    requests.filter((item) => item.path === "/api/v1/users").at(-1)?.search ?? "",
  );
  check(
    "users/390: page 2 requests offset=50",
    page2Params.get("limit") === "50" && page2Params.get("offset") === "50",
    page2Params.toString(),
  );
  await noOverflow("users-390-page-2", page);
  await shot(page, "users-200-page-2-390-dark");

  await context.close();
  check("users/390: no runtime errors", errors.length === 0, errors.join("\n"));
}

/** 亮色主题下再看一眼三个页脚：颜色走 CSS 变量，不能只验暗色。 */
async function checkLightFooters() {
  const cases = [
    {
      path: "/status",
      wait: async (page) => waitCards(page, 40),
      slot: '[data-slot="status-pagination"]',
      name: "public-footer-1440-light",
      label: "public/light",
    },
    {
      path: "/servers",
      wait: async (page) => waitServerRows(page, 50),
      slot: '[data-slot="server-list-pagination"]',
      name: "servers-footer-1440-light",
      label: "servers/light",
    },
    {
      path: "/users",
      wait: async (page) => waitServerRows(page, 50),
      slot: '[data-slot="users-list-pagination"]',
      name: "users-footer-1440-light",
      label: "users/light",
    },
  ];

  for (const item of cases) {
    const { context, page, errors } = await newPage({
      width: 1440,
      height: 900,
      theme: "light",
    });
    await page.goto(`${BASE}${item.path}`, { waitUntil: "domcontentloaded" });
    await item.wait(page);
    await page.locator(item.slot).scrollIntoViewIfNeeded();
    await noOverflow(item.label, page);
    await shot(page, item.name);
    await context.close();
    check(
      `${item.label}: no runtime errors`,
      errors.length === 0,
      errors.join("\n"),
    );
  }
}

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

await checkPublicDesktop();
await checkPublicFilters();
await checkPublicRealtime();
await checkPublicListView();
await checkPublicMobile();
await checkServersDesktop();
await checkServerHighlight();
await checkServersMobile();
await checkUsersDesktop();
await checkUsersMobile();
await checkLightFooters();

await browser.close();
server.close();
rmSync(DIST, { recursive: true, force: true });

const failures = report.failures ?? [];
report.ok = failures.length === 0;
writeFileSync(resolve(OUT, "report.json"), JSON.stringify(report, null, 2));

for (const item of report.checks) {
  console.log(`${item.ok ? "ok" : "FAIL"}  ${item.name}`);
  if (!item.ok && item.detail) console.log(`      ${item.detail}`);
}
console.log(
  `checks: ${report.checks.filter((item) => item.ok).length}/${report.checks.length} passed`,
);
console.log(`screenshots → ${OUT}`);

if (failures.length > 0) {
  process.exitCode = 1;
}
