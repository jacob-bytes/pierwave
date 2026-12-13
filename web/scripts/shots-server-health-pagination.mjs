// 服务器健康视图分页的浏览器验收：截图 + 运行时断言。
//
// 前置：`cd web && npm run build`（脚本自己复制 dist 快照并起静态服务器，
// 不需要主控 / 数据库 / 真实 Agent；API 全部由 Playwright 拦截）。
// 用法：`node web/scripts/shots-server-health-pagination.mjs`
//   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
//   - `--check`：未指定 OUT_DIR 时落到系统临时目录。
//
// 覆盖：
// - 260 台服务器 / 168 小时：热力图首屏只挂 25 台（25×168 = 4200 格），
//   底部「已加载 25 / 260 台」+「加载更多」；
// - 加载更多 → 50 台（8400 格），DOM 随页数线性增长；全部加载后与首屏
//   的 DOM 对比，证明首屏确实下降；
// - 切换模式（热力图 ↔ 趋势）回到第一页；
// - 筛选变化（清空一个分组）回到第一页，且 KPI 仍显示筛选后的全量口径；
// - 当前资源折线同样每页 25 台，图例只挂 25 个按钮；
// - 1440 / 390、亮 / 暗无横向溢出、无控制台错误。
//
// 截图落在 `web/screenshots/server-health-pagination/`，断言在 report.json。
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
    ? mkdtempSync(resolve(tmpdir(), "pierwave-server-health-page-"))
    : resolve(WEB, "screenshots/server-health-pagination");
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
      resolve(tmpdir(), "pierwave-server-health-page-"),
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
const HOUR = 3_600;
const END = Math.floor(NOW / HOUR) * HOUR;
const SERVERS_TOTAL = 260;
const PAGE_SIZE = 25;

const SERVERS = Array.from({ length: SERVERS_TOTAL }, (_, index) => {
  const number = String(index + 1).padStart(3, "0");
  return {
    id: `srv-${number}`,
    name: `server-${number}`,
    address: `10.0.0.${(index % 250) + 1}`,
    status: "online",
    xray_running: true,
    country_code: ["JP", "SG", "US", "DE", "HK"][index % 5],
    group_name: `group-${String(Math.floor(index / 10) + 1).padStart(2, "0")}`,
    load1: 0.4,
    mem_used: 4_000_000_000,
    mem_total: 8_000_000_000,
    disk_used: 40_000_000_000,
    disk_total: 120_000_000_000,
    latency_ms: 30,
    uptime_secs: 864_000,
    last_seen: NOW - 30,
  };
});

const SERVER_BY_ID = new Map(SERVERS.map((item) => [item.id, item]));

function serverHealth(serverIds) {
  const selected =
    serverIds.length > 0
      ? serverIds
          .map((id) => SERVER_BY_ID.get(id))
          .filter((item) => item !== undefined)
      : SERVERS;
  const start = END - 167 * HOUR;
  const servers = selected.map((item, index) => ({
    id: item.id,
    name: item.name,
    status: "online",
    online_ratio: 0.999,
    current: {
      load1: 0.5 + (index % 7) * 0.2,
      mem_used: 4_000_000_000,
      mem_total: 8_000_000_000,
      disk_used: 40_000_000_000,
      disk_total: 120_000_000_000,
      latency_ms: 30,
    },
    buckets: Array.from({ length: 168 }, (_, hour) => ({
      ts: start + hour * HOUR,
      // 只有前三台在最后一段掉到 90%，制造几条异常窗口；其余全程在线。
      online_ratio: index < 3 && hour >= 150 ? 0.9 : 1,
      load1: 0.5 + (index % 7) * 0.2 + (hour % 6) * 0.05,
      mem_ratio: 0.45 + (index % 4) * 0.05,
      disk_ratio: 0.5,
      samples: 60,
    })),
  }));
  return {
    generated_at: END,
    hours: 168,
    bucket: HOUR,
    summary: {
      online_ratio_24h: 0.999,
      uptime_7d: 0.998,
      abnormal_servers: 3,
      worst_disk_ratio: 0.5,
      servers_without_samples: 0,
    },
    servers,
  };
}

function orders() {
  return { items: [] };
}

function statsOverview(total) {
  return {
    servers: { total, online: total },
    users: { total: 12, active: 10 },
    packages: { total: 4, instances: 7 },
    traffic: { today_bytes: 41 * 1024 ** 3, month_bytes: 620 * 1024 ** 3 },
    alerts: {
      expired_instances: 0,
      exhausted_instances: 0,
      offline_servers: 0,
      expiring_certs: 0,
    },
  };
}

function dayString(index) {
  return new Date(Date.UTC(2026, 11, 6) - (6 - index) * 86_400)
    .toISOString()
    .slice(0, 10);
}

function trafficStats() {
  return { days: [] };
}

function overviewData(total) {
  return {
    kpi: {
      servers_online: total,
      servers_total: total,
      nodes: 6,
      traffic_today: 41 * 1024 ** 3,
      traffic_month: 620 * 1024 ** 3,
      uptime_24h: 99.98,
    },
    series: Array.from({ length: 7 }, (_, index) => ({
      day: dayString(index),
      uplink: 2 * 1024 ** 3,
      downlink: 8 * 1024 ** 3,
    })),
    protocol_series: [],
    protocols: [],
    chains: {
      total: 0,
      degraded: 0,
      blocked: 0,
      forwards_total: 0,
      forwards_failing: 0,
      handshake_failures: 0,
    },
    top: [],
    top_users: [],
    top_nodes: [],
    package_split: [],
    scope: {
      server_ids: [],
      servers_matched: total,
      filtered: false,
      global: true,
    },
    warnings: { unknown_ids: [] },
  };
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

const requests = [];

async function mockApi(page) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    requests.push({ method: request.method(), path: p, url: url.toString() });

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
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
    if (p === "/api/v1/servers") return json(route, { items: SERVERS });
    if (p === "/api/v1/stats/overview") {
      return json(route, statsOverview(SERVERS_TOTAL));
    }
    if (p === "/api/v1/stats/traffic") return json(route, trafficStats());
    if (p === "/api/v1/overview") {
      return json(route, overviewData(SERVERS_TOTAL));
    }
    if (p.startsWith("/api/v1/overview/server-health")) {
      const raw = url.searchParams.get("server_ids");
      const serverIds = raw
        ? raw
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : [];
      return json(route, serverHealth(serverIds));
    }
    if (p === "/api/v1/orders") return json(route, orders());
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/settings") {
      return json(route, { items: {}, secret_errors: null });
    }
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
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
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({ width = 1440, height = 1000, theme = "dark" } = {}) {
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
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page);
  return { context, page, errors };
}

async function shot(page, file, { fullPage = false } = {}) {
  await page.screenshot({ path: resolve(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function shotHeatmap(page, file) {
  const card = page.locator("[data-heatmap-card]");
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: resolve(OUT, file) });
  report.screenshots.push(file);
}

async function settle(page) {
  await page.waitForSelector("[data-heatmap]", { timeout: 30_000 });
  await page.waitForTimeout(400);
}

async function readHeatmap(page) {
  return page.evaluate(() => {
    const wrapper = document.querySelector("[data-heatmap]");
    const pager = wrapper?.querySelector(
      '[data-slot="server-health-pagination"]',
    );
    const count = pager?.querySelector(
      '[data-slot="server-health-pagination-count"]',
    );
    const loadMore = pager?.querySelector(
      '[data-slot="server-health-load-more"]',
    );
    const allLoaded = pager?.querySelector(
      '[data-slot="server-health-all-loaded"]',
    );
    return {
      rows: document.querySelectorAll("[data-heatmap-row]").length,
      cells: document.querySelectorAll("[data-heatmap-cell]").length,
      domNodes: document.querySelectorAll("*").length,
      pager: pager
        ? {
            shown: Number(pager.getAttribute("data-shown")),
            total: Number(pager.getAttribute("data-total")),
            countText: count?.textContent?.trim() ?? "",
            loadMore: Boolean(loadMore),
            allLoaded: Boolean(allLoaded),
          }
        : null,
      resourceLegend: document.querySelectorAll(
        "[data-resource-legend] [data-resource-legend-item]",
      ).length,
      resourcePager: (() => {
        const card = document.querySelector("[data-resource-card]");
        const value = card?.querySelector(
          '[data-slot="server-health-pagination"]',
        );
        return value
          ? {
              shown: Number(value.getAttribute("data-shown")),
              total: Number(value.getAttribute("data-total")),
            }
          : null;
      })(),
      resourceLoadMore: Boolean(
        document.querySelector(
          '[data-resource-card] [data-slot="server-health-load-more"]',
        ),
      ),
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    };
  });
}

async function clickHeatmapLoadMore(page) {
  const button = page.locator(
    '[data-heatmap] [data-slot="server-health-load-more"]',
  );
  await button.scrollIntoViewIfNeeded();
  await button.click();
}

async function loadAll(page) {
  let expected = await page.evaluate(
    () => document.querySelectorAll("[data-heatmap-row]").length,
  );
  for (let step = 0; step < 20; step += 1) {
    const more = page.locator(
      '[data-heatmap] [data-slot="server-health-load-more"]',
    );
    if ((await more.count()) === 0) break;
    expected = Math.min(SERVERS_TOTAL, expected + PAGE_SIZE);
    await clickHeatmapLoadMore(page);
    await page.waitForFunction(
      (rows) => document.querySelectorAll("[data-heatmap-row]").length === rows,
      expected,
      { timeout: 30_000 },
    );
  }
  await page.waitForTimeout(300);
}

function recordMetrics(label, view) {
  report.metrics[label] = {
    rows: view.rows,
    cells: view.cells,
    domNodes: view.domNodes,
    shown: view.pager?.shown ?? null,
    total: view.pager?.total ?? null,
    countText: view.pager?.countText ?? "",
    resourceLegend: view.resourceLegend,
  };
}

/* ------------------------------------------------------------------ */
/* 1440 暗色：首屏 / 加载更多 / 模式重置 / 筛选重置                    */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await newPage();
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);

  const first = await readHeatmap(page);
  recordMetrics("first-1440-dark", first);
  check("首屏只挂 25 台服务器行", first.rows === PAGE_SIZE, `rows=${first.rows}`);
  check(
    "首屏格子数 = 25 × 168",
    first.cells === PAGE_SIZE * 168,
    `cells=${first.cells}`,
  );
  check(
    "首屏分页文案是「已加载 25 / 260 台」",
    first.pager?.shown === 25 &&
      first.pager?.total === 260 &&
      first.pager?.countText.includes("25") &&
      first.pager?.countText.includes("260"),
    JSON.stringify(first.pager),
  );
  check("首屏有加载更多按钮", first.pager?.loadMore === true);
  check(
    "当前资源图例也只挂 25 台",
    first.resourceLegend === PAGE_SIZE,
    `legend=${first.resourceLegend}`,
  );
  // 260 台全量热力图需要 43680 个格子；首屏应至少少一个数量级。
  check(
    "首屏格子数不到全量的 1/10",
    first.cells * 10 <= SERVERS_TOTAL * 168,
    `first=${first.cells} full=${SERVERS_TOTAL * 168}`,
  );
  await shot(page, "server-health-260-first-1440-dark.png");
  await shotHeatmap(page, "server-health-260-first-1440-dark-card.png");
  const resourceCard = page.locator("[data-resource-card]");
  await resourceCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await resourceCard.screenshot({
    path: resolve(OUT, "server-health-260-first-1440-dark-resource.png"),
  });
  report.screenshots.push("server-health-260-first-1440-dark-resource.png");

  await clickHeatmapLoadMore(page);
  await page.waitForFunction(
    () =>
      document.querySelectorAll("[data-heatmap-row]").length === 50,
    undefined,
    { timeout: 10_000 },
  );
  const second = await readHeatmap(page);
  recordMetrics("load-more-1440-dark", second);
  check("加载更多后 50 行", second.rows === 50, `rows=${second.rows}`);
  check("加载更多后 50 × 168 格", second.cells === 50 * 168);
  check(
    "加载更多后文案更新为 50 / 260",
    second.pager?.shown === 50 && second.pager?.countText.includes("50"),
    JSON.stringify(second.pager),
  );
  await shotHeatmap(page, "server-health-260-load-more-1440-dark.png");

  // 切到趋势再切回热力图：分页状态必须回到第一页。
  const modeTabs = page.locator("[data-uptime-mode-tabs]");
  await modeTabs.getByRole("tab", { name: "趋势", exact: true }).click();
  await page.waitForSelector("[data-uptime-trend]", { timeout: 10_000 });
  await modeTabs.getByRole("tab", { name: "热力图", exact: true }).click();
  await page.waitForSelector("[data-heatmap]", { timeout: 10_000 });
  await page.waitForTimeout(250);
  const afterMode = await readHeatmap(page);
  check(
    "切换模式后回到 25 行",
    afterMode.rows === PAGE_SIZE,
    `rows=${afterMode.rows}`,
  );
  await shotHeatmap(page, "server-health-mode-reset-1440-dark.png");

  // 全部加载（260 行）后测量全量 DOM，再改筛选：清空 group-01（10 台）
  // → 250 台，热力图应从 260 行回到第一页 25 行。
  await loadAll(page);
  const full = await readHeatmap(page);
  recordMetrics("all-loaded-1440-dark", full);
  check("全部加载后是 260 行", full.rows === SERVERS_TOTAL, `rows=${full.rows}`);
  check(
    "全量 DOM 明显高于首屏（首屏 < 1/4）",
    first.domNodes * 4 < full.domNodes,
    `first=${first.domNodes} full=${full.domNodes}`,
  );
  report.metrics.domReduction = {
    firstDomNodes: first.domNodes,
    fullDomNodes: full.domNodes,
    ratio: Number((full.domNodes / first.domNodes).toFixed(2)),
  };

  await page.locator("[data-server-filter-trigger]").click();
  await page.locator("[data-server-filter-search]").fill("group-01");
  await page.waitForTimeout(200);
  await page.locator("[data-server-filter-clear]").click();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => {
      const pager = document.querySelector(
        '[data-heatmap] [data-slot="server-health-pagination"]',
      );
      return pager?.getAttribute("data-total") === "250";
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
  const filtered = await readHeatmap(page);
  recordMetrics("filter-reset-1440-dark", filtered);
  check(
    "筛选变化后回到 25 行",
    filtered.rows === PAGE_SIZE,
    `rows=${filtered.rows}`,
  );
  check(
    "筛选后的总数是 250 台",
    filtered.pager?.total === 250,
    JSON.stringify(filtered.pager),
  );
  check(
    "KPI 仍显示筛选后的全量采样台数（250 台）",
    (await page.locator("[data-server-kpis]").innerText()).includes(
      "250 台有采样",
    ),
    "KPI 没有显示筛选后的全量 250 台",
  );
  await shot(page, "server-health-filter-reset-1440-dark.png");
  await shotHeatmap(page, "server-health-filter-reset-1440-dark-card.png");

  check("分页后无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 1440 亮色                                                           */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await newPage({ theme: "light" });
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readHeatmap(page);
  check(
    "亮色首屏仍是 25 行",
    view.rows === PAGE_SIZE,
    `rows=${view.rows}`,
  );
  await shot(page, "server-health-260-first-1440-light.png");
  await shotHeatmap(page, "server-health-260-first-1440-light-card.png");
  check("亮色无控制台错误", errors.length === 0, errors.join("\n").slice(0, 600));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 390 暗色 / 亮色                                                     */
/* ------------------------------------------------------------------ */

for (const theme of ["dark", "light"]) {
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme,
  });
  await page.goto(`${BASE}/?mode=heatmap`, { waitUntil: "networkidle" });
  await settle(page);
  const view = await readHeatmap(page);
  recordMetrics(`first-390-${theme}`, view);
  check(
    `390 ${theme} 首屏 25 行`,
    view.rows === PAGE_SIZE,
    `rows=${view.rows}`,
  );
  check(
    `390 ${theme} 无横向溢出`,
    view.documentScrollWidth <= view.viewport + 1,
    `scrollWidth=${view.documentScrollWidth} viewport=${view.viewport}`,
  );
  check(
    `390 ${theme} 分页文案可见`,
    view.pager?.countText.includes("25") === true,
    JSON.stringify(view.pager),
  );
  await shot(page, `server-health-260-first-390-${theme}.png`);
  await shotHeatmap(page, `server-health-260-first-390-${theme}-card.png`);

  await clickHeatmapLoadMore(page);
  await page.waitForFunction(
    () => document.querySelectorAll("[data-heatmap-row]").length === 50,
    undefined,
    { timeout: 10_000 },
  );
  const after = await readHeatmap(page);
  check(
    `390 ${theme} 加载更多后 50 行`,
    after.rows === 50,
    `rows=${after.rows}`,
  );
  check(
    `390 ${theme} 加载更多后仍无横向溢出`,
    after.documentScrollWidth <= after.viewport + 1,
    `scrollWidth=${after.documentScrollWidth}`,
  );
  await shotHeatmap(page, `server-health-260-load-more-390-${theme}.png`);
  check(
    `390 ${theme} 无控制台错误`,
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
  `server-health-pagination: ${report.checks.length - failed.length}/${report.checks.length} checks passed`,
);
console.log(
  `screenshots: ${report.screenshots.length} · dom ${report.metrics.domReduction?.firstDomNodes} → ${report.metrics.domReduction?.fullDomNodes} (${report.metrics.domReduction?.ratio}×)`,
);
if (failed.length > 0) {
  console.error(failed.map((item) => `- ${item.name}: ${item.detail}`).join("\n"));
  process.exitCode = 1;
}
