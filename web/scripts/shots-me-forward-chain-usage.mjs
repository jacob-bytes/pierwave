// 会员端「近 7 天用量」卡验收（静态构建 + API mock）。
//
// 覆盖：
// - 卡头两段汇总：转发 / 转发链，等宽数字 + 小字单位；
// - 双线折线图：普通转发 primary、转发链 warning，7 个日期 x 轴；
// - 悬停 tooltip：日期 + 两条线的值；
// - 只有链有数据：普通转发线贴底为 0，仍画两条 path；
// - 空数据：两条线都不画，只显示空态；
// - 明细表只列普通转发；
// - 1440 / 390 × 亮 / 暗（含 390 英文），全程无横向溢出、无 console 错误。
//
// 前置：`cd web && npm run build`（脚本自己起 dist 静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-forward-chain-usage.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-forward-chain-usage"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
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
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const DAYS = [
  "2026-11-24",
  "2026-11-25",
  "2026-11-26",
  "2026-11-27",
  "2026-11-28",
  "2026-11-29",
  "2026-11-30",
];

/** 普通转发每日计费值；合计 1474 MB（显示 1.44 GB）。 */
const FORWARD_MB = [192, 224, 256, 192, 256, 224, 130];
/** 转发链入口每日计费值；合计 328 MB（显示 0.32 GB 的自动进位）。 */
const CHAIN_MB = [32, 48, 40, 64, 48, 64, 32];

const FORWARD_TOTAL = FORWARD_MB.reduce((sum, value) => sum + value, 0) * MB;
const CHAIN_TOTAL = CHAIN_MB.reduce((sum, value) => sum + value, 0) * MB;

const FORWARD_ROWS = [
  {
    forward_id: "fwd-hk",
    name: "香港-01 · 8443",
    user_id: "u-kenji",
    bytes: 368 * MB,
    weighted: 736 * MB,
  },
  {
    forward_id: "fwd-tokyo",
    name: "东京-01 · 9443",
    user_id: "u-kenji",
    bytes: 246 * MB,
    weighted: 492 * MB,
  },
  {
    forward_id: "fwd-sg",
    name: "新加坡-03 · 10443",
    user_id: "u-kenji",
    bytes: 123 * MB,
    weighted: 246 * MB,
  },
];

function usageDay(index, mode) {
  const forward = mode === "chain-only" || mode === "empty" ? 0 : FORWARD_MB[index];
  const chain = mode === "empty" ? 0 : CHAIN_MB[index];
  return {
    day: DAYS[index],
    // 原始字节始终约为计费值的一半（倍率 2），与现有卡片的 raw/billed 一致。
    bytes: Math.round(forward / 2) * MB,
    weighted: forward * MB,
    chain_bytes: Math.round(chain / 2) * MB,
    chain_weighted: chain * MB,
  };
}

function usageResponse(mode) {
  const days = DAYS.map((_, index) => usageDay(index, mode));
  const forwardBytes = days.reduce((sum, day) => sum + day.bytes, 0);
  const forwardWeighted = days.reduce((sum, day) => sum + day.weighted, 0);
  const chainBytes = days.reduce((sum, day) => sum + day.chain_bytes, 0);
  const chainWeighted = days.reduce((sum, day) => sum + day.chain_weighted, 0);
  return {
    totals: { bytes: forwardBytes, weighted: forwardWeighted },
    chain_totals: { bytes: chainBytes, weighted: chainWeighted },
    days,
    // 链没有 by_chain：明细表只有普通转发；链-only / 空态下明细为空。
    by_forward: mode === "chain-only" || mode === "empty" ? [] : FORWARD_ROWS,
  };
}

function meSummary() {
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
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: 24.7 * GB,
      remaining_bytes: 25.3 * GB,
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
    forward_servers: [
      { id: "srv-hk-01", name: "香港-01", online: true },
      { id: "srv-tokyo-01", name: "东京-01", online: true },
    ],
    forward_servers_reason: null,
    packages: [],
    traffic: { today_bytes: 1.2 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const FORWARDS = {
  items: [
    {
      id: "fwd-hk",
      server_id: "srv-hk-01",
      server_name: "香港-01",
      listen_port: 24001,
      entry_address: "203.0.113.11:24001",
      target_host: "10.0.0.8",
      target_port: 8443,
      protocol: "both",
      enabled: true,
      count_traffic: true,
      created_at: NOW - 5 * 86400,
    },
    {
      id: "fwd-tokyo",
      server_id: "srv-tokyo-01",
      server_name: "东京-01",
      listen_port: 24002,
      entry_address: "203.0.113.21:24002",
      target_host: "10.0.0.9",
      target_port: 9443,
      protocol: "tcp",
      enabled: true,
      count_traffic: true,
      created_at: NOW - 4 * 86400,
    },
    {
      id: "fwd-sg",
      server_id: "srv-sg-01",
      server_name: "新加坡-03",
      listen_port: 24003,
      entry_address: "203.0.113.31:24003",
      target_host: "10.0.0.10",
      target_port: 10443,
      protocol: "tcp",
      enabled: false,
      count_traffic: true,
      created_at: NOW - 3 * 86400,
    },
  ],
  quota: { used: 3, limit: 5 },
  servers: [
    { id: "srv-hk-01", name: "香港-01", online: true },
    { id: "srv-tokyo-01", name: "东京-01", online: true },
  ],
  available_servers: [
    { id: "srv-hk-01", name: "香港-01", online: true },
    { id: "srv-tokyo-01", name: "东京-01", online: true },
  ],
};

const CHAINS = {
  items: [
    {
      id: "chain-1",
      name: "港日专线",
      template_id: "tpl-1",
      template_name: "港日双路",
      target_host: "10.0.0.8",
      target_port: 8443,
      engine: "realm",
      security: "none",
      transport: "none",
      protocol: "tcp",
      enabled: true,
      entry_address: "203.0.113.11:25001",
      entry_server_id: "srv-hk-01",
      entry_server_name: "香港-01",
      groups: [
        {
          seq: 1,
          strategy: "failover",
          servers: [
            { server_id: "srv-hk-01", server_name: "香港-01", listen_port: 25001 },
          ],
        },
        {
          seq: 2,
          strategy: "failover",
          servers: [
            {
              server_id: "srv-tokyo-01",
              server_name: "东京-01",
              listen_port: 25002,
            },
          ],
        },
      ],
      blocked_code: null,
      blocked_reason: null,
      created_at: NOW - 2 * 86400,
      updated_at: NOW - 3600,
    },
  ],
  quota: { limit: 3, used: 1 },
};

const observed = { usagePath: null, usageDays: null };

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, mode) {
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
        version: "0.20.0",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/forwards") return json(route, FORWARDS);
    if (p === "/api/v1/me/chains") return json(route, CHAINS);
    if (p === "/api/v1/me/chain-templates") {
      return json(route, {
        items: [],
        quota: { limit: 3, used: 1 },
      });
    }
    if (p === "/api/v1/me/forward-traffic") {
      observed.usagePath = p;
      observed.usageDays = url.searchParams.get("days");
      return json(route, usageResponse(mode));
    }
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.20.0",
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
    forwardTotal: FORWARD_TOTAL,
    chainTotal: CHAIN_TOTAL,
    usageRequest: null,
  },
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
}

async function newPage({ width = 1440, height = 1000, theme = "dark", locale = "zh-CN", mode = "both" } = {}) {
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
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, mode);
  return { context, page, errors };
}

async function settle(page, selector) {
  await page.waitForSelector(selector, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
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

async function cardMetrics(page) {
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
    const text = (root) => (root?.innerText ?? "").replace(/\s+/g, " ").trim();
    const valueOf = (selector) =>
      document
        .querySelector(`${selector} [data-slot="me-number-value"]`)
        ?.textContent?.trim() ?? null;
    const unitOf = (selector) =>
      document
        .querySelector(`${selector} [data-slot="me-number-unit"]`)
        ?.textContent?.trim() ?? null;
    const pathY = (d) =>
      [...(d ?? "").matchAll(/[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g)].map((match) =>
        Number(match[2]),
      );

    const card = document.querySelector('[data-slot="me-forward-usage-card"]');
    const plot = document.querySelector('[data-slot="me-forward-usage-plot"]');
    const forwardPath = document.querySelector(
      '[data-slot="me-forward-usage-line-forward"]',
    );
    const chainPath = document.querySelector(
      '[data-slot="me-forward-usage-line-chain"]',
    );
    const days = [
      ...document.querySelectorAll('[data-slot="me-forward-usage-day"]'),
    ];
    const legend = document.querySelector(
      '[data-slot="me-forward-usage-legend"]',
    );
    const main = document.getElementById("main-content");

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      card: rect(card),
      plot: rect(plot),
      cardText: text(card),
      title:
        card?.querySelector('[data-slot="card-title"]')?.textContent?.trim() ??
        null,
      summary: {
        exists: Boolean(
          document.querySelector('[data-slot="me-forward-usage-summary"]'),
        ),
        text: text(document.querySelector('[data-slot="me-forward-usage-summary"]')),
        forwardValue: valueOf('[data-slot="me-forward-usage-forward"]'),
        forwardUnit: unitOf('[data-slot="me-forward-usage-forward"]'),
        chainValue: valueOf('[data-slot="me-forward-usage-chain"]'),
        chainUnit: unitOf('[data-slot="me-forward-usage-chain"]'),
      },
      legend: {
        exists: Boolean(legend),
        text: text(legend),
        swatches: [...(legend?.querySelectorAll("span[aria-hidden]") ?? [])].map(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      },
      forwardPath: {
        exists: Boolean(forwardPath),
        length: forwardPath?.getAttribute("d")?.length ?? 0,
        d: forwardPath?.getAttribute("d") ?? "",
        stroke: forwardPath ? getComputedStyle(forwardPath).stroke : null,
        yValues: pathY(forwardPath?.getAttribute("d")),
      },
      chainPath: {
        exists: Boolean(chainPath),
        length: chainPath?.getAttribute("d")?.length ?? 0,
        d: chainPath?.getAttribute("d") ?? "",
        stroke: chainPath ? getComputedStyle(chainPath).stroke : null,
        yValues: pathY(chainPath?.getAttribute("d")),
      },
      dayLabels: days.map((element) => ({
        text: element.textContent,
        rect: rect(element),
      })),
      emptyState: {
        exists: Boolean(card?.querySelector('[data-slot="empty-state"]')),
        title:
          card
            ?.querySelector('[data-slot="empty-state-title"]')
            ?.textContent?.trim() ?? null,
      },
      byForward: {
        exists: Boolean(
          document.querySelector('[data-slot="me-forward-usage-by-forward"]'),
        ),
        rows: document.querySelectorAll(
          '[data-slot="me-forward-usage-by-forward"] li',
        ).length,
      },
      chartBlock: Boolean(
        document.querySelector('[data-slot="me-forward-usage-chart-block"]'),
      ),
    };
  });
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function run({ width, height, theme, locale = "zh-CN", mode = "both", hover = true }) {
  const kind = mode === "both" ? "usage" : mode;
  const label = `${kind}-${width}-${theme}${locale === "en" ? "-en" : ""}`;
  const { context, page, errors } = await newPage({ width, height, theme, locale, mode });
  try {
    await page.goto(`${BASE}/me/forwards`, { waitUntil: "networkidle" });
    await settle(page, '[data-slot="me-forward-usage-card"]');
    // 页面级截图：滚动到用量卡，保留页面上下文；卡片近景在最后单独截。
    await page
      .locator('[data-slot="me-forward-usage-card"]')
      .scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await shot(page, `${label}.png`);
    const metrics = await cardMetrics(page);
    report.metrics[label] = metrics;
    report.fixtures.usageRequest = {
      path: observed.usagePath,
      days: observed.usageDays,
    };

    check(
      `${label}: 请求 /api/v1/me/forward-traffic?days=7`,
      observed.usagePath === "/api/v1/me/forward-traffic" &&
        observed.usageDays === "7",
      JSON.stringify({ path: observed.usagePath, days: observed.usageDays }),
    );
    check(`${label}: 无横向溢出`, metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
      metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );

    if (mode === "both") {
      const english = locale === "en";
      const expectedForward = { value: "1.44", unit: "GB" };
      const expectedChain = { value: "328", unit: "MB" };
      check(
        `${label}: 标题 = ${english ? "Usage · last 7 days" : "近 7 天用量"}`,
        metrics.title === (english ? "Usage · last 7 days" : "近 7 天用量"),
        String(metrics.title),
      );
      check(
        `${label}: 卡头两段汇总 = 转发 1.44 GB · 转发链 328 MB（= 0.32 GB）`,
        metrics.summary.forwardValue === expectedForward.value &&
          metrics.summary.forwardUnit === expectedForward.unit &&
          metrics.summary.chainValue === expectedChain.value &&
          metrics.summary.chainUnit === expectedChain.unit,
        JSON.stringify(metrics.summary),
      );
      check(
        `${label}: 两条 path 都画出来，且颜色不同（primary / warning）`,
        metrics.forwardPath.exists &&
          metrics.chainPath.exists &&
          metrics.forwardPath.length > 20 &&
          metrics.chainPath.length > 20 &&
          metrics.forwardPath.stroke !== metrics.chainPath.stroke,
        JSON.stringify({
          forward: metrics.forwardPath.stroke,
          chain: metrics.chainPath.stroke,
        }),
      );
      const legendLabels = english
        ? ["Forwards", "Chains"]
        : ["转发", "转发链"];
      check(
        `${label}: 图例列出转发 / 转发链，样本与线同色`,
        metrics.legend.exists &&
          metrics.legend.text.includes(legendLabels[0]) &&
          metrics.legend.text.includes(legendLabels[1]) &&
          metrics.legend.swatches.length === 2 &&
          metrics.legend.swatches[0] !== metrics.legend.swatches[1],
        JSON.stringify(metrics.legend),
      );
      check(
        `${label}: x 轴 7 个日期，首尾吸附在卡片内`,
        metrics.dayLabels.length === 7 &&
          metrics.dayLabels[0].text === "11/24" &&
          metrics.dayLabels.at(-1).text === "11/30" &&
          metrics.dayLabels.every(
            (label) =>
              metrics.card &&
              label.rect.left >= metrics.card.left - 1 &&
              label.rect.right <= metrics.card.right + 1,
          ),
        JSON.stringify(metrics.dayLabels.map((item) => item.text)),
      );
      check(
        `${label}: 明细表只列普通转发（3 行）`,
        metrics.byForward.exists && metrics.byForward.rows === 3,
        JSON.stringify(metrics.byForward),
      );

      if (hover && !english) {
        const plot = page.locator('[data-slot="me-forward-usage-plot"]');
        await plot.scrollIntoViewIfNeeded();
        const box = await plot.boundingBox();
        if (!box) throw new Error("usage plot has no bounding box");
        await page.mouse.move(
          box.x + box.width * (4 / 6),
          box.y + box.height / 2,
        );
        await page.waitForSelector('[data-slot="me-forward-usage-tooltip"]', {
          timeout: 3_000,
        });
        const tooltip = (
          await page.locator('[data-slot="me-forward-usage-tooltip"]').innerText()
        ).replace(/\s+/g, " ");
        report.metrics[`${label}-tooltip`] = tooltip;
        check(
          `${label}: tooltip = 日期 + 转发 256 MB + 转发链 48 MB`,
          tooltip.includes("2026-11-28") &&
            tooltip.includes("转发") &&
            tooltip.includes("256 MB") &&
            tooltip.includes("转发链") &&
            tooltip.includes("48 MB"),
          tooltip,
        );
        const tooltipBox = await page
          .locator('[data-slot="me-forward-usage-tooltip"]')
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
        const dots = await page
          .locator('[data-slot^="me-forward-usage-dot-"]')
          .count();
        check(`${label}: 悬停点两条线各一个`, dots === 2, String(dots));
        await shot(page, `tooltip-${width}-${theme}${locale === "en" ? "-en" : ""}.png`);
        await shotLocator(
          page.locator('[data-slot="me-forward-usage-tooltip"]'),
          `tooltip-only-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
        );
      }
    }

    if (mode === "chain-only") {
      const forwardY = metrics.forwardPath.yValues;
      const chainY = metrics.chainPath.yValues;
      check(
        `${label}: 链-only 仍画两条 path`,
        metrics.forwardPath.exists && metrics.chainPath.exists,
        JSON.stringify({
          forward: metrics.forwardPath.exists,
          chain: metrics.chainPath.exists,
        }),
      );
      check(
        `${label}: 普通转发线贴底为 0（所有 y 相同且 = 99）`,
        forwardY.length === 7 &&
          new Set(forwardY).size === 1 &&
          Math.abs(forwardY[0] - 99) < 0.01,
        JSON.stringify(forwardY),
      );
      check(
        `${label}: 链线仍有起伏`,
        new Set(chainY).size > 1,
        JSON.stringify(chainY),
      );
      check(
        `${label}: 汇总 = 转发 0 B · 转发链 328 MB`,
        metrics.summary.forwardValue === "0" &&
          metrics.summary.forwardUnit === "B" &&
          metrics.summary.chainValue === "328" &&
          metrics.summary.chainUnit === "MB",
        JSON.stringify(metrics.summary),
      );
      check(
        `${label}: 没有逐转发明细时不渲染表格，也不显示空态`,
        metrics.byForward.exists === false && metrics.emptyState.exists === false,
        JSON.stringify({
          byForward: metrics.byForward,
          empty: metrics.emptyState,
        }),
      );
    }

    if (mode === "empty") {
      check(
        `${label}: 空数据两条线都不画`,
        metrics.forwardPath.exists === false &&
          metrics.chainPath.exists === false &&
          metrics.chartBlock === false,
        JSON.stringify({
          forward: metrics.forwardPath.exists,
          chain: metrics.chainPath.exists,
          chartBlock: metrics.chartBlock,
        }),
      );
      check(
        `${label}: 显示空态标题`,
        metrics.emptyState.exists &&
          (metrics.emptyState.title ?? "").includes("没有转发或转发链用量"),
        JSON.stringify(metrics.emptyState),
      );
      check(
        `${label}: 空态不显示汇总 / 图例 / 明细表`,
        metrics.summary.exists === false &&
          metrics.legend.exists === false &&
          metrics.byForward.exists === false,
        JSON.stringify({
          summary: metrics.summary.exists,
          legend: metrics.legend.exists,
          byForward: metrics.byForward.exists,
        }),
      );
    }

    // 关掉悬停态再截卡片，避免 tooltip 叠在近景里（tooltip 有自己的截图）。
    await page.mouse.move(1, 1);
    await page.waitForTimeout(150);
    await shotLocator(
      page.locator('[data-slot="me-forward-usage-card"]'),
      `card-${label}.png`,
    );

    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

try {
  for (const width of [1440, 390]) {
    const height = width === 390 ? 844 : 1000;
    for (const theme of ["dark", "light"]) {
      await run({ width, height, theme, mode: "both" });
      await run({ width, height, theme, mode: "chain-only", hover: false });
      await run({ width, height, theme, mode: "empty", hover: false });
    }
  }
  // 英文 390：标题 / 图例 / tooltip 标签不撑破卡片。
  await run({ width: 390, height: 844, theme: "light", locale: "en", mode: "both" });
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);
report.fixtures.usageRequest = {
  path: observed.usagePath,
  days: observed.usageDays,
};

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 近 7 天用量卡：端口转发 + 转发链 / Forward + chain usage card

**中文**：\`/me/forwards\` 的「近 7 天用量」卡。卡头两段汇总（转发 / 转发链）与
双线折线图都使用 \`weighted\`（计费口径）：普通转发 \`--primary\`、转发链
\`--warning\`；x 轴 7 个业务日，悬停 tooltip 同时给出两条线的值。明细表仍只列
普通转发——链没有 \`by_chain\`，不伪造逐链明细。

- \`usage-{1440,390}-{dark,light}.png\`：滚动到用量卡的页面截图（保留上下文）；
  \`card-usage-*.png\`：卡片近景；
- \`tooltip-*.png\` / \`tooltip-only-*.png\`：悬停 2026-11-28，tooltip 显示
  转发 256 MB · 转发链 48 MB；
- \`chain-only-*.png\`：只有链有数据——普通转发线贴底为 0，链线正常起伏；
- \`empty-*.png\`：空数据两条线都不画，只留空态；
- \`usage-390-light-en.png\` / \`card-usage-390-light-en.png\`：390 英文。

**English**: The "Usage · last 7 days" card on \`/me/forwards\`. The two header
figures (forwards / chains) and both lines use the billed (\`weighted\`) figure:
forwards in \`--primary\`, chains in \`--warning\`. Seven business-day x labels and
a hover tooltip list both values. The detail table still lists port forwards
only — chains have no \`by_chain\` breakdown and none is invented.

Readings: forward 1.44 GB, chain 328 MB (0.32 GB, auto-scaled by the shared
byte formatter). Checks in \`report.json\`: two paths, distinct primary/warning
strokes, legend, 7 date labels, header figures, tooltip date + two values,
chain-only flat zero forward line, empty state with no paths, no horizontal
overflow at 1440 / 390, and no console errors.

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
