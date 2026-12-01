// 「用量」页验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 1440 / 390 × 亮 / 暗 四套整页截图；
// - KPI（30 天总量 / 日均 / 峰值日）与 fixture 数值逐项对齐；
// - 30 根 SVG 堆叠柱、6 个 x 轴日期刻度、3 档 y 轴、3 条网格线；
// - 悬停 tooltip（日期 / 下行 / 上行 / 合计）；
// - 按转发 Top 5 的排序、名称与占比条；
// - 最近 7 天明细表的行数、scope=col / scope=row、每日数值；
// - CSV download：文件名含日期、每日段 30 行、按转发段 6 行、转义与占比；
// - 四态：loading / empty / error（可重试恢复）/ 正常；
// - 390 单列无横向溢出（页面与表格容器都不溢出）。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-usage.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-usage"),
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
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      const mod = await import(
        candidate === "playwright" ? candidate : pathToFileURL(candidate).href
      );
      if (mod.chromium) return mod.chromium;
    } catch {
      /* try next */
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE");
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

const GB = 1024 ** 3;
const USERNAME = "kenji";
const NOW = Math.floor(Date.now() / 1000);

/** 固定 30 天窗口：2026-11-02 → 2026-12-01（UTC+8 自然日）。 */
const DATES = Array.from({ length: 30 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 10, 2) + index * 86_400_000);
  return date.toISOString().slice(0, 10);
});
const PEAK_INDEX = 17;

const TRAFFIC_DAYS = DATES.map((date, index) => {
  const downGb = index === PEAK_INDEX ? 8.6 : 0.7 + ((index * 5) % 9) * 0.35;
  const upGb = index === PEAK_INDEX ? 1.2 : 0.12 + (index % 4) * 0.09;
  const downlink = Math.round(downGb * GB);
  const uplink = Math.round(upGb * GB);
  return { date, downlink, uplink, weighted: downlink + uplink };
});

const FORWARD_ROWS = [
  {
    forward_id: "fwd-hk",
    name: "香港入口",
    user_id: "u-kenji",
    bytes: Math.round(8 * GB),
    weighted: Math.round(9 * GB),
  },
  {
    forward_id: "fwd-jp",
    name: '日本 "B", 入口',
    user_id: "u-kenji",
    bytes: Math.round(5 * GB),
    weighted: Math.round(5.5 * GB),
  },
  {
    forward_id: "fwd-sg",
    name: "新加坡入口",
    user_id: "u-kenji",
    bytes: Math.round(3.2 * GB),
    weighted: Math.round(3.2 * GB),
  },
  {
    forward_id: "fwd-us",
    name: "美西入口（洛杉矶）— 备用线路",
    user_id: "u-kenji",
    bytes: Math.round(1.8 * GB),
    weighted: Math.round(1.8 * GB),
  },
  {
    forward_id: "fwd-de",
    name: "已删除的转发",
    forward_deleted: true,
    user_id: "u-kenji",
    bytes: Math.round(0.9 * GB),
    weighted: Math.round(0.9 * GB),
  },
  {
    forward_id: "fwd-other",
    name: "其他",
    user_id: "u-kenji",
    bytes: Math.round(0.4 * GB),
    weighted: Math.round(0.4 * GB),
  },
];

const FORWARD_TOTAL = FORWARD_ROWS.reduce((sum, row) => sum + row.bytes, 0);
const TRAFFIC_TOTAL = TRAFFIC_DAYS.reduce(
  (sum, day) => sum + day.downlink + day.uplink,
  0,
);
const TRAFFIC_AVERAGE = TRAFFIC_TOTAL / TRAFFIC_DAYS.length;
const PEAK_DAY = TRAFFIC_DAYS[PEAK_INDEX];
const PEAK_TOTAL = PEAK_DAY.downlink + PEAK_DAY.uplink;
const TOP_FORWARDS = [...FORWARD_ROWS]
  .sort((left, right) => right.bytes - left.bytes)
  .slice(0, 5);

const FORWARD_SERVERS = [
  { id: "srv-hk-1", name: "香港-01", online: true },
];

function summaryFull() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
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
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86_400,
    },
    forward_limit: 5,
    forward_servers: FORWARD_SERVERS,
    packages: [],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const UPDATES = {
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
};

/* ------------------------------------------------------------------ */
/* 请求 mock                                                           */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

const DEFAULT_SCENARIO = {
  traffic: "full", // full | empty
  forwards: "full", // full | empty
  failOnce: {}, // pathname → 需要连续失败的次数
  delayMs: 0, // /me/traffic 与 /me/forward-traffic 的响应延迟
};

function createMock(scenario) {
  const failCounts = new Map(Object.entries(scenario.failOnce ?? {}));
  const requests = new Map();
  const handler = async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    requests.set(p, (requests.get(p) ?? 0) + 1);
    const remainingFailures = failCounts.get(p) ?? 0;
    if (remainingFailures > 0) {
      failCounts.set(p, remainingFailures - 1);
      return json(
        route,
        { error: "服务器暂时不可用，请稍后重试", code: "internal" },
        500,
      );
    }
    if (
      scenario.delayMs > 0 &&
      (p === "/api/v1/me/traffic" || p === "/api/v1/me/forward-traffic")
    ) {
      await new Promise((resolve) => setTimeout(resolve, scenario.delayMs));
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
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/me/summary") return json(route, summaryFull());
    if (p === "/api/v1/me/traffic") {
      return json(route, {
        days: scenario.traffic === "empty" ? [] : TRAFFIC_DAYS,
      });
    }
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, {
        totals: {
          bytes: scenario.forwards === "empty" ? 0 : FORWARD_TOTAL,
          weighted: scenario.forwards === "empty" ? 0 : FORWARD_TOTAL,
        },
        days: [],
        by_forward: scenario.forwards === "empty" ? [] : FORWARD_ROWS,
      });
    }
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    return json(route, { items: [] });
  };
  return { handler, requests };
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

const report = {
  base: BASE,
  dist: path.relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {},
};
const failures = [];

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail: String(detail) });
}

async function newPage({
  width,
  height = 1000,
  theme,
  locale = "zh-CN",
  scenario = {},
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    acceptDownloads: true,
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
  const mock = createMock({ ...DEFAULT_SCENARIO, ...scenario });
  await page.route("**/api/v1/**", mock.handler);
  return { context, page, errors, mock };
}

async function goto(page, route, { waitUntil = "networkidle" } = {}) {
  await page.goto(`${BASE}${route}`, { waitUntil });
  await page.waitForSelector('[data-slot="me-tabs"]', { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);
}

async function growViewport(page, width, height) {
  const fullHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (!main) return window.innerHeight;
    return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
  });
  if (fullHeight > height) {
    await page.setViewportSize({ width, height: fullHeight });
    await page.waitForTimeout(180);
  }
}

async function shot(page, file) {
  await page.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

/* ------------------------------------------------------------------ */
/* 数值格式（与 web/src/lib/bytes.ts 同规则）                          */
/* ------------------------------------------------------------------ */

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

function formatBytes(value) {
  const absolute = Math.abs(value);
  if (absolute < 1024) return `${Math.round(absolute)} B`;
  const exponent = Math.min(
    Math.floor(Math.log(absolute) / Math.log(1024)),
    UNITS.length - 1,
  );
  const scaled = absolute / 1024 ** exponent;
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  const fixed = scaled.toFixed(digits);
  const text = fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
  return `${text} ${UNITS[exponent]}`;
}

function roundPercent(value) {
  return Math.round(value * 10) / 10;
}

/* ------------------------------------------------------------------ */
/* 正常态：截图 + KPI / 图 / Top / 表 / CSV 断言                        */
/* ------------------------------------------------------------------ */

async function verifyNormal(page, { width, theme }) {
  await page.waitForSelector('[data-slot="usage-kpis"]', { timeout: 15_000 });
  await page.waitForSelector('[data-slot="usage-chart-bar"]', {
    timeout: 15_000,
  });

  // KPI 原始字节与 fixture 一致；展示文本用同一套 1024 进位格式化。
  const kpi = await page.evaluate(() => {
    const read = (slot) => {
      const element = document.querySelector(`[data-slot="${slot}"]`);
      return element
        ? {
            bytes: Number(element.getAttribute("data-bytes")),
            date: element.getAttribute("data-date"),
            text: element.textContent.replace(/\s+/g, " ").trim(),
          }
        : null;
    };
    return {
      total: read("usage-kpi-total"),
      average: read("usage-kpi-average"),
      peak: read("usage-kpi-peak"),
      exportDisabled: document
        .querySelector('[data-slot="usage-export"]')
        ?.disabled,
    };
  });
  check(
    `${width}-${theme}: KPI 总量 data-bytes 与 fixture 一致`,
    kpi.total?.bytes === TRAFFIC_TOTAL,
    `${kpi.total?.bytes} / ${TRAFFIC_TOTAL}`,
  );
  check(
    `${width}-${theme}: KPI 总量文案 ${formatBytes(TRAFFIC_TOTAL)}`,
    // MeNumber 把数值与单位拆成两个 span（视觉上用 gap 分隔），
    // textContent 不会带空格；比对时双方都去掉空白。
    kpi.total?.text.replace(/\s+/g, "").includes(
      formatBytes(TRAFFIC_TOTAL).replace(/\s+/g, ""),
    ),
    kpi.total?.text,
  );
  check(
    `${width}-${theme}: KPI 日均 data-bytes 与总量 / 30 一致`,
    Math.abs((kpi.average?.bytes ?? 0) - TRAFFIC_AVERAGE) < 0.001,
    `${kpi.average?.bytes} / ${TRAFFIC_AVERAGE}`,
  );
  check(
    `${width}-${theme}: KPI 日均文案 ${formatBytes(TRAFFIC_AVERAGE)}`,
    kpi.average?.text.replace(/\s+/g, "").includes(
      formatBytes(TRAFFIC_AVERAGE).replace(/\s+/g, ""),
    ),
    kpi.average?.text,
  );
  check(
    `${width}-${theme}: KPI 峰值日 = ${PEAK_DAY.date}`,
    kpi.peak?.date === PEAK_DAY.date && kpi.peak?.bytes === PEAK_TOTAL,
    `${kpi.peak?.date} / ${kpi.peak?.bytes}`,
  );
  check(
    `${width}-${theme}: 峰值日显示日期与数值`,
    kpi.peak?.text.includes("11/19") &&
      kpi.peak?.text.replace(/\s+/g, "").includes(
        formatBytes(PEAK_TOTAL).replace(/\s+/g, ""),
      ),
    kpi.peak?.text,
  );
  check(`${width}-${theme}: 正常态导出可用`, kpi.exportDisabled === false);

  const chart = await page.evaluate(() => {
    const count = (slot) =>
      document.querySelectorAll(`[data-slot="${slot}"]`).length;
    return {
      bars: count("usage-chart-bar"),
      xTicks: count("usage-chart-xtick"),
      yTicks: count("usage-chart-ytick"),
      gridlines: count("usage-chart-gridline"),
      xLabels: [...document.querySelectorAll('[data-slot="usage-chart-xtick"]')]
        .map((element) => element.textContent.trim())
        .join(","),
      yLabels: [...document.querySelectorAll('[data-slot="usage-chart-ytick"]')]
        .map((element) => element.textContent.trim())
        .join(","),
      firstBar: (() => {
        const bar = document.querySelector('[data-slot="usage-chart-bar"]');
        return bar
          ? {
              date: bar.getAttribute("data-date"),
              total: Number(bar.getAttribute("data-total")),
            }
          : null;
      })(),
    };
  });
  check(`${width}-${theme}: 趋势图 30 根柱`, chart.bars === 30, chart.bars);
  check(`${width}-${theme}: x 轴 6 个日期刻度`, chart.xTicks === 6, chart.xTicks);
  check(`${width}-${theme}: y 轴 3 档`, chart.yTicks === 3, chart.yTicks);
  check(
    `${width}-${theme}: 3 条网格线`,
    chart.gridlines === 3,
    chart.gridlines,
  );
  check(
    `${width}-${theme}: y 轴刻度落在 0 / 5 / 10 GB`,
    chart.yLabels === "0,5 GB,10 GB",
    chart.yLabels,
  );
  check(
    `${width}-${theme}: x 轴首尾日期`,
    chart.xLabels === "11/2,11/8,11/14,11/19,11/25,12/1",
    chart.xLabels,
  );
  check(
    `${width}-${theme}: 首根柱来自 fixture 第一天`,
    chart.firstBar?.date === DATES[0] &&
      chart.firstBar?.total ===
        TRAFFIC_DAYS[0].downlink + TRAFFIC_DAYS[0].uplink,
    JSON.stringify(chart.firstBar),
  );

  // tooltip：悬停峰值日，日期 / 下行 / 上行 / 合计都要在。
  const hit = page.locator('[data-slot="usage-chart-hit"]').nth(PEAK_INDEX);
  await hit.hover();
  await page.waitForSelector('[data-slot="usage-chart-tooltip"]', {
    timeout: 5000,
  });
  const tooltip = await page
    .locator('[data-slot="usage-chart-tooltip"]')
    .innerText();
  check(
    `${width}-${theme}: tooltip 含日期 / 下行 / 上行 / 合计`,
    tooltip.includes(PEAK_DAY.date) &&
      tooltip.includes("下行") &&
      tooltip.includes(formatBytes(PEAK_DAY.downlink)) &&
      tooltip.includes("上行") &&
      tooltip.includes(formatBytes(PEAK_DAY.uplink)) &&
      tooltip.includes("合计") &&
      tooltip.includes(formatBytes(PEAK_TOTAL)),
    tooltip.replace(/\s+/g, " "),
  );
  if (width === 1440 && theme === "dark") {
    await shotLocator(
      page.locator('[data-slot="usage-trend-card"]'),
      "usage-tooltip-1440-dark.png",
    );
  }
  await page.mouse.move(0, 0);

  const top = await page.evaluate(() =>
    [...document.querySelectorAll('[data-slot="usage-forward-row"]')].map(
      (row) => ({
        id: row.getAttribute("data-id"),
        bytes: Number(row.getAttribute("data-bytes")),
        percent: Number(row.getAttribute("data-percent")),
        text: row.textContent.replace(/\s+/g, " ").trim(),
        barWidth: row.querySelector('[data-slot="usage-forward-bar"]')?.style
          .width,
      }),
    ),
  );
  check(`${width}-${theme}: Top 列表 5 条`, top.length === 5, top.length);
  check(
    `${width}-${theme}: Top 按用量降序`,
    top.every(
      (row, index) =>
        index === 0 || top[index - 1].bytes >= row.bytes,
    ),
    top.map((row) => row.bytes).join(","),
  );
  check(
    `${width}-${theme}: Top 第一行 = 香港入口`,
    top[0]?.id === "fwd-hk" && top[0]?.text.includes("香港入口"),
    top[0]?.text,
  );
  check(
    `${width}-${theme}: Top 不含第 6 条`,
    !top.some((row) => row.id === "fwd-other"),
    top.map((row) => row.id).join(","),
  );
  check(
    `${width}-${theme}: 已删除转发显示占位名`,
    top.some((row) => row.id === "fwd-de" && row.text.includes("已删除")),
    top.map((row) => row.text).join(" | "),
  );
  const expectedTop = TOP_FORWARDS.map((row) => ({
    id: row.forward_id,
    percent: roundPercent((row.bytes / FORWARD_TOTAL) * 100),
  }));
  check(
    `${width}-${theme}: Top 占比按全部转发用量计算`,
    top.every(
      (row, index) =>
        row.id === expectedTop[index].id &&
        Math.abs(roundPercent(row.percent) - expectedTop[index].percent) <
          0.11,
    ),
    JSON.stringify(top.map((row) => [row.id, roundPercent(row.percent)])),
  );
  check(
    `${width}-${theme}: 占比条宽度 = 百分比`,
    top.every((row, index) => {
      const width = Number.parseFloat(row.barWidth ?? "0");
      return Math.abs(width - expectedTop[index].percent) < 0.11;
    }),
    top.map((row) => row.barWidth).join(","),
  );

  const table = await page.evaluate(() => {
    const headSelectors = [
      ...document.querySelectorAll(
        '[data-slot="usage-day-table"] thead th[scope="col"]',
      ),
    ].map((element) => element.textContent.trim());
    const rows = [
      ...document.querySelectorAll('[data-slot="usage-day-row"]'),
    ].map((row) => ({
      date: row.getAttribute("data-date"),
      total: Number(row.getAttribute("data-total")),
      cells: [...row.children].map((cell) => cell.textContent.trim()),
      rowHeader: row.querySelector('th[scope="row"]') !== null,
    }));
    return { headSelectors, rows };
  });
  check(
    `${width}-${theme}: 表头 4 列且 scope=col`,
    table.headSelectors.length === 4 &&
      table.headSelectors.join(",") === "日期,下行,上行,合计",
    table.headSelectors.join(","),
  );
  check(
    `${width}-${theme}: 明细表最近 7 天`,
    table.rows.length === 7 && table.rows[0]?.date === DATES[29],
    `${table.rows.length} / ${table.rows[0]?.date}`,
  );
  check(
    `${width}-${theme}: 明细表日期倒序`,
    table.rows.every(
      (row, index) => index === 0 || table.rows[index - 1].date > row.date,
    ),
    table.rows.map((row) => row.date).join(","),
  );
  check(
    `${width}-${theme}: 明细表每行有 scope=row`,
    table.rows.every((row) => row.rowHeader),
    table.rows.map((row) => row.rowHeader).join(","),
  );
  const latest = TRAFFIC_DAYS[29];
  check(
    `${width}-${theme}: 最新一行数值与 fixture 一致`,
    table.rows[0]?.cells[0] === "12/1" &&
      table.rows[0]?.cells[1] === formatBytes(latest.downlink) &&
      table.rows[0]?.cells[2] === formatBytes(latest.uplink) &&
      table.rows[0]?.cells[3] ===
        formatBytes(latest.downlink + latest.uplink),
    table.rows[0]?.cells.join(" | "),
  );

  // 390：页面与表格容器都不能横向溢出。
  if (width === 390) {
    const overflow = await page.evaluate(() => {
      const documentOverflow =
        document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const main = document.getElementById("main-content");
      const mainOverflow = main ? main.scrollWidth - main.clientWidth : 0;
      const table = document.querySelector(
        '[data-slot="usage-day-table"]',
      )?.closest('[data-slot="table-container"]');
      const tableOverflow = table ? table.scrollWidth - table.clientWidth : 0;
      const wide = [...document.querySelectorAll('[data-slot="usage-kpis"], [data-slot="usage-trend-card"], [data-slot="usage-forward-card"], [data-slot="usage-daily-card"]')]
        .map((element) => element.getBoundingClientRect())
        .filter((rect) => rect.right > window.innerWidth + 1)
        .length;
      return { documentOverflow, mainOverflow, tableOverflow, wide };
    });
    check(
      `${width}-${theme}: 390 页面无横向溢出`,
      overflow.documentOverflow <= 1 && overflow.mainOverflow <= 1,
      JSON.stringify(overflow),
    );
    check(
      `${width}-${theme}: 390 明细表不横向溢出`,
      overflow.tableOverflow <= 1,
      String(overflow.tableOverflow),
    );
    check(
      `${width}-${theme}: 390 卡片都在视口内`,
      overflow.wide === 0,
      String(overflow.wide),
    );
  }

  // CSV：文件名含 UTC+8 日期，内容含两段、30 行每日、6 行按转发。
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10_000 }),
    page.locator('[data-slot="usage-export"]').click(),
  ]);
  const filename = download.suggestedFilename();
  const utc8 = new Date(Date.now() + 8 * 3_600_000);
  const stamp = `${utc8.getUTCFullYear()}-${String(utc8.getUTCMonth() + 1).padStart(2, "0")}-${String(utc8.getUTCDate()).padStart(2, "0")}`;
  check(
    `${width}-${theme}: CSV 文件名含日期`,
    filename === `pierwave-usage-${stamp}.csv`,
    filename,
  );
  const downloadPath = await download.path();
  check(
    `${width}-${theme}: CSV download 可读取`,
    Boolean(downloadPath),
    downloadPath,
  );
  if (downloadPath) {
    const raw = readFileSync(downloadPath, "utf8");
    check(
      `${width}-${theme}: CSV 带 UTF-8 BOM`,
      raw.charCodeAt(0) === 0xfeff,
      `0x${raw.charCodeAt(0).toString(16)}`,
    );
    const lines = raw.replace(/^\ufeff/, "").split("\r\n");
    check(
      `${width}-${theme}: CSV 每日段标题与表头`,
      lines[0] === "每日用量" &&
        lines[1] === "日期,下行 (B),上行 (B),合计 (B)",
      lines.slice(0, 2).join(" / "),
    );
    const dailyRows = lines.slice(2, 32);
    check(
      `${width}-${theme}: CSV 每日段 30 行`,
      dailyRows.length === 30,
      dailyRows.length,
    );
    const firstDay = TRAFFIC_DAYS[0];
    check(
      `${width}-${theme}: CSV 首日原始字节`,
      dailyRows[0] ===
        `${firstDay.date},${firstDay.downlink},${firstDay.uplink},${firstDay.downlink + firstDay.uplink}`,
      dailyRows[0],
    );
    const lastDay = TRAFFIC_DAYS[29];
    check(
      `${width}-${theme}: CSV 末日原始字节`,
      dailyRows[29] ===
        `${lastDay.date},${lastDay.downlink},${lastDay.uplink},${lastDay.downlink + lastDay.uplink}`,
      dailyRows[29],
    );
    const forwardSection = lines.indexOf("按转发");
    check(
      `${width}-${theme}: CSV 含按转发段`,
      forwardSection > 0 &&
        lines[forwardSection + 1] === "转发,用量 (B),占比",
      lines[forwardSection + 1],
    );
    const forwardLines = lines.slice(forwardSection + 2, forwardSection + 8);
    check(
      `${width}-${theme}: CSV 按转发 6 行`,
      forwardLines.length === 6 && lines[forwardSection + 8] === "",
      forwardLines.length,
    );
    const sorted = [...FORWARD_ROWS].sort(
      (left, right) => right.bytes - left.bytes,
    );
    const expectedFirstPercent = Math.round(
      (sorted[0].bytes / FORWARD_TOTAL) * 100,
    );
    check(
      `${width}-${theme}: CSV 第一行按用量降序且占比正确`,
      forwardLines[0] ===
        `香港入口,${sorted[0].bytes},${expectedFirstPercent}%`,
      forwardLines[0],
    );
    check(
      `${width}-${theme}: CSV 引号 / 逗号名称被转义`,
      forwardLines.some((line) =>
        line.startsWith('"日本 ""B"", 入口",'),
      ),
      forwardLines.find((line) => line.includes("日本")),
    );
    check(
      `${width}-${theme}: CSV 已删除转发用占位名`,
      forwardLines.some((line) => line.startsWith("已删除,")),
      forwardLines.find((line) => line.includes("已删除")),
    );
  }
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

const normalMetrics = {};

for (const width of [1440, 390]) {
  for (const theme of ["dark", "light"]) {
    const label = `${width}-${theme}`;
    const height = width === 390 ? 844 : 1000;
    const { context, page, errors } = await newPage({ width, height, theme });
    try {
      await goto(page, "/me/usage");
      await verifyNormal(page, { width, theme });
      await growViewport(page, width, height);
      await shot(page, `usage-${label}.png`);
      if (width === 1440 && theme === "dark") {
        await shotLocator(
          page.locator('[data-slot="usage-trend-card"]'),
          "usage-trend-1440-dark.png",
        );
        await shotLocator(
          page.locator('[data-slot="usage-forward-card"]'),
          "usage-top-1440-dark.png",
        );
        await shotLocator(
          page.locator('[data-slot="usage-daily-card"]'),
          "usage-table-1440-dark.png",
        );
        await shotLocator(
          page.locator('[data-slot="usage-kpis"]'),
          "usage-kpi-1440-dark.png",
        );
        const box = await page
          .locator('[data-slot="usage-chart"]')
          .boundingBox();
        normalMetrics.trend = box;
      }
      // 正常态没有页面异常；网络 500 场景不在这一轮。
      check(
        `${label}: 正常态无 pageerror / console error`,
        errors.length === 0,
        errors.join(" | "),
      );
      // 标签顺序：概览 / 我的订阅 / 用量 / 我的转发 / 套餐。
      const tabs = await page.evaluate(() =>
        [...document.querySelectorAll('[data-slot="me-tabs"] a')].map(
          (link) => ({
            text: link.textContent.trim(),
            href: link.getAttribute("href"),
            current: link.getAttribute("aria-current"),
          }),
        ),
      );
      check(
        `${label}: 标签顺序含「用量」且位于订阅与转发之间`,
        tabs.map((tab) => tab.text).join("|") ===
          "概览|我的订阅|用量|我的转发|套餐",
        tabs.map((tab) => tab.text).join("|"),
      );
      check(
        `${label}: 当前标签 aria-current=page`,
        tabs.find((tab) => tab.href === "/me/usage")?.current === "page",
        JSON.stringify(tabs.find((tab) => tab.href === "/me/usage")),
      );
    } finally {
      await context.close();
    }
  }
}

/* -------------------------- loading --------------------------------- */

{
  const { context, page } = await newPage({
    width: 1440,
    height: 1000,
    theme: "light",
    scenario: { delayMs: 900 },
  });
  try {
    await goto(page, "/me/usage", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-slot="usage-skeleton"]', {
      timeout: 10_000,
    });
    const loading = await page.evaluate(() => ({
      skeleton: Boolean(document.querySelector('[data-slot="usage-skeleton"]')),
      exportDisabled: document.querySelector('[data-slot="usage-export"]')
        ?.disabled,
    }));
    check("loading: 骨架屏可见", loading.skeleton === true);
    check("loading: 导出按钮禁用", loading.exportDisabled === true);
    await shot(page, "usage-loading-1440-light.png");
    await page.waitForSelector('[data-slot="usage-kpis"]', { timeout: 10_000 });
    check(
      "loading: 数据返回后进入正常态",
      (await page.locator('[data-slot="usage-skeleton"]').count()) === 0,
    );
  } finally {
    await context.close();
  }
}

/* --------------------------- English -------------------------------- */

{
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "light",
    locale: "en",
  });
  try {
    await goto(page, "/me/usage");
    await page.waitForSelector('[data-slot="usage-kpis"]', { timeout: 15_000 });
    const english = await page.evaluate(() => {
      const text = (selector) =>
        document.querySelector(selector)?.textContent.replace(/\s+/g, " ").trim();
      const tabs = [...document.querySelectorAll('[data-slot="me-tabs"] a')].map(
        (link) => link.textContent.trim(),
      );
      const main = document.getElementById("main-content");
      return {
        tabs,
        total: text('[data-slot="usage-kpi-total"]'),
        tableTitle: text('[data-slot="usage-daily-card"] [data-slot="card-title"]'),
        docOverflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        mainOverflow: main ? main.scrollWidth - main.clientWidth : 0,
      };
    });
    check(
      "en-390: 标签为英文且含 Usage",
      english.tabs.join("|") === "Overview|Subscription|Usage|Forwards|Packages",
      english.tabs.join("|"),
    );
    check(
      "en-390: KPI 文案为英文",
      english.total.includes("30-day total"),
      english.total,
    );
    check(
      "en-390: 明细表标题为英文",
      english.tableTitle === "Last 7 days",
      english.tableTitle,
    );
    check(
      "en-390: 英文下无横向溢出",
      english.docOverflow <= 1 && english.mainOverflow <= 1,
      JSON.stringify(english),
    );
    check(
      "en-390: 无 pageerror / console error",
      errors.length === 0,
      errors.join(" | "),
    );
    await growViewport(page, 390, 844);
    await shot(page, "usage-390-en-light.png");
  } finally {
    await context.close();
  }
}

/* --------------------------- empty ---------------------------------- */

for (const { width, theme } of [
  { width: 1440, theme: "dark" },
  { width: 390, theme: "light" },
]) {
  const label = `${width}-${theme}`;
  const { context, page } = await newPage({
    width,
    height: width === 390 ? 844 : 1000,
    theme,
    scenario: { traffic: "empty", forwards: "empty" },
  });
  try {
    await goto(page, "/me/usage");
    await page.waitForSelector(
      '[data-slot="usage-empty-card"] [data-slot="empty-state"]',
      { timeout: 10_000 },
    );
    const state = await page.evaluate(() => ({
      empty: Boolean(
        document.querySelector(
          '[data-slot="usage-empty-card"] [data-slot="empty-state"]',
        ),
      ),
      title: document
        .querySelector('[data-slot="usage-empty-card"] [data-slot="empty-state-title"]')
        ?.textContent.trim(),
      bars: document.querySelectorAll('[data-slot="usage-chart-bar"]').length,
      exportDisabled: document.querySelector('[data-slot="usage-export"]')
        ?.disabled,
    }));
    check(`empty-${label}: 空态可见`, state.empty === true);
    check(
      `empty-${label}: 空态文案`,
      state.title === "近 30 天没有用量",
      state.title,
    );
    check(`empty-${label}: 不画柱子`, state.bars === 0, state.bars);
    check(
      `empty-${label}: 空数据导出禁用`,
      state.exportDisabled === true,
    );
    await growViewport(page, width, width === 390 ? 844 : 1000);
    await shot(page, `usage-empty-${label}.png`);
  } finally {
    await context.close();
  }
}

/* --------------------------- error ---------------------------------- */

{
  const { context, page, mock } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: {
      failOnce: {
        "/api/v1/me/traffic": 2,
        "/api/v1/me/forward-traffic": 1,
      },
    },
  });
  try {
    await goto(page, "/me/usage");
    await page.waitForSelector(
      '[data-slot="usage-error-card"] [data-slot="list-error"]',
      { timeout: 20_000 },
    );
    const errorState = await page.evaluate(() => {
      const error = document.querySelector(
        '[data-slot="usage-error-card"] [data-slot="list-error"]',
      );
      return {
        visible: Boolean(error),
        title: error
          ?.querySelector('[data-slot="list-error-title"]')
          ?.textContent.trim(),
        retryDisabled: error?.querySelector("button")?.disabled,
      };
    });
    check("error: 错误态可见", errorState.visible === true);
    check(
      "error: 标题为「用量加载失败」",
      errorState.title === "用量加载失败",
      errorState.title,
    );
    check("error: 重试按钮可用", errorState.retryDisabled === false);
    await growViewport(page, 1440, 1000);
    await shot(page, "usage-error-1440-dark.png");
    await page
      .locator(
        '[data-slot="usage-error-card"] [data-slot="list-error"] button',
      )
      .click();
    await page.waitForSelector('[data-slot="usage-kpis"]', { timeout: 15_000 });
    check(
      "error: 重试后恢复正常态",
      (await page.locator('[data-slot="usage-error-card"]').count()) === 0,
    );
    check(
      "error: traffic 请求次数 2 → 3（含一次自动重试）",
      mock.requests.get("/api/v1/me/traffic") === 3,
      mock.requests.get("/api/v1/me/traffic"),
    );
    check(
      "error: forward-traffic 请求次数 1 → 2",
      mock.requests.get("/api/v1/me/forward-traffic") === 2,
      mock.requests.get("/api/v1/me/forward-traffic"),
    );
    check(
      "error: 恢复后导出可用",
      (await page.locator('[data-slot="usage-export"]').isDisabled()) === false,
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

report.metrics = { ...report.metrics, ...normalMetrics };
report.failures = failures;
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
const markdown = [
  "# 用量页验收报告 / Usage page verification",
  "",
  `- 生成时间：${report.generatedAt}`,
  `- dist：${report.dist}`,
  `- 断言：${report.checks.length} 项，失败 ${failures.length} 项`,
  "",
  "## 截图 / Screenshots",
  "",
  ...report.screenshots.map((file) => `- ${file}`),
  "",
  "## 断言 / Checks",
  "",
  ...report.checks.map(
    (entry) =>
      `- ${entry.ok ? "PASS" : "FAIL"} ${entry.name}${entry.detail ? ` — ${entry.detail}` : ""}`,
  ),
  "",
].join("\n");
writeFileSync(path.join(OUT, "report.md"), markdown);

await browser.close();
server.close();

console.log(`screenshots: ${OUT}`);
console.log(
  `checks: ${report.checks.length - failures.length}/${report.checks.length} passed`,
);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
