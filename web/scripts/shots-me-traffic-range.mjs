// 概览流量卡 7 天 / 30 天范围切换验收（静态构建 + API mock）。
//
// 覆盖：
// - 默认 7 天：`/me/traffic?days=7` 只请求一次，7 根柱、7 个 x 轴日期刻度；
// - 切到 30 天：发出 `days=30` 请求，30 根细柱、x 轴压到 6 个日期刻度；
// - 切回 7 天：命中 React Query 缓存，不再重复请求；
// - chip 文案随范围变（近 7 天 / 近 30 天），总量与当前范围逐日下行 + 上行一致；
// - tooltip 保留日期 / 下行 / 上行 / 合计；
// - 390 下 30 根柱不撑出横向滚动，切换控件两枚按钮同一行、不换行挤压；
// - 1440 / 390 × 亮 / 暗八张卡片截图，全部场景无 console / page 错误。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-traffic-range.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatByteValue } from "../src/lib/bytes.ts";
import {
  formatTrafficDayLabel,
  trafficXAxisTickIndices,
} from "../src/lib/meTrafficBars.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-traffic-range"),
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

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const DAY_MS = 86_400_000;
const PLAN_LIMIT = 200 * GB;
const PLAN_USED = 87.4 * GB;
const TODAY_BYTES = 3.2 * GB;

/** 固定 30 天窗口：2026-11-02 → 2026-12-01（UTC+8 自然日）。 */
const TRAFFIC_30D = Array.from({ length: 30 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 11, 1) - (29 - index) * DAY_MS)
    .toISOString()
    .slice(0, 10);
  // 第 6 / 17 天为 0：30 根柱里仍能看出空槽；其余是 1.0–3.9 GB 的稳定序列。
  const downlinkGb = index === 5 || index === 16 ? 0 : 1 + ((index * 7) % 30) / 10;
  const uplinkGb = index === 5 || index === 16 ? 0 : 0.2 + ((index * 3) % 12) / 10;
  return {
    date,
    weighted: (downlinkGb + uplinkGb) * GB,
    downlink: downlinkGb * GB,
    uplink: uplinkGb * GB,
  };
});
const TRAFFIC_7D = TRAFFIC_30D.slice(-7);

function seriesTotal(days) {
  return days.reduce((sum, day) => sum + day.downlink + day.uplink, 0);
}

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: PLAN_USED,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "标准 · 200G",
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
    forward_limit: 0,
    forward_servers: [],
    packages: [],
    traffic: {
      today_bytes: TODAY_BYTES,
      month_bytes: 42.6 * GB,
    },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

/* ------------------------------------------------------------------ */
/* API mock 与请求记录                                                  */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/** 本次页面会话里所有 `/me/traffic` 请求的 days 参数。 */
let trafficRequests = [];

async function mockApi(page) {
  trafficRequests = [];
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
        version: "0.19.3",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") {
      const days = Number(url.searchParams.get("days") ?? 7);
      trafficRequests.push({ days, url: `${p}${url.search}` });
      return json(route, { days: days >= 30 ? TRAFFIC_30D : TRAFFIC_7D });
    }
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { limit: 0, used: 0 },
        servers: [],
        available_servers: [],
      });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { limit: 0, used: 0 } });
    }
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.3",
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
    // 其余用户端接口用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与度量                                                        */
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

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

function approx(actual, expected, tolerance = 1) {
  return typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
}

function compact(text) {
  return (text ?? "").replace(/\s+/g, "");
}

async function newPage({ width, height, theme }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme }) => {
      localStorage.setItem("pierwave.theme", theme);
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

async function settle(page) {
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  await page.waitForSelector('[data-slot="me-traffic-card"]', { timeout: 10_000 });
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-slot="me-traffic-bars"]')
        ?.getAttribute("data-bars") === "7",
    null,
    { timeout: 10_000 },
  );
  // 等柱子长完（7 根：240ms 延迟 + 420ms 动画）。
  await page.waitForTimeout(750);
}

async function measure(page) {
  return page.evaluate(() => {
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    const text = (element) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? null;

    const main = document.getElementById("main-content");
    const card = document.querySelector('[data-slot="me-traffic-card"]');
    const bars = document.querySelector('[data-slot="me-traffic-bars"]');
    const barElements = [
      ...document.querySelectorAll('[data-slot="me-traffic-bar"]'),
    ];
    const switchElement = document.querySelector(
      '[data-slot="me-traffic-range"]',
    );
    const options = [
      ...document.querySelectorAll('[data-slot="me-traffic-range-option"]'),
    ].map((element) => ({
      range: element.getAttribute("data-range"),
      text: text(element),
      pressed: element.getAttribute("aria-pressed"),
      ...box(element),
    }));
    const tickElements = [
      ...document.querySelectorAll('[data-slot="me-traffic-xtick"]'),
    ];

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      card: box(card),
      cardScrollWidth: card?.scrollWidth ?? null,
      cardClientWidth: card?.clientWidth ?? null,
      bars: {
        count: barElements.length,
        dataBars: bars?.getAttribute("data-bars") ?? null,
        scrollWidth: bars?.scrollWidth ?? null,
        clientWidth: bars?.clientWidth ?? null,
        first: barElements[0] ? box(barElements[0]) : null,
        last: barElements.at(-1) ? box(barElements.at(-1)) : null,
      },
      range: {
        box: box(switchElement),
        scrollWidth: switchElement?.scrollWidth ?? null,
        clientWidth: switchElement?.clientWidth ?? null,
        options,
        // 两枚按钮的 top 相同 = 同一行；多于一个不同 top 就是换行挤压。
        rows: [...new Set(options.map((option) => Math.round(option.top)))],
      },
      chip: {
        text: text(document.querySelector('[data-slot="me-traffic-total-chip"]')),
        range: document
          .querySelector('[data-slot="me-traffic-total-chip"]')
          ?.getAttribute("data-range"),
      },
      ticks: {
        count: tickElements.length,
        texts: tickElements.map((element) => text(element)),
        first: box(tickElements[0] ?? null),
        last: box(tickElements.at(-1) ?? null),
      },
      chart: box(document.querySelector('[data-slot="me-traffic-chart"]')),
      tooltip: null,
    };
  });
}

async function measureTooltip(page) {
  return page.evaluate(() => {
    const tooltip = document.querySelector('[data-slot="me-traffic-tooltip"]');
    if (!tooltip) return null;
    const box = tooltip.getBoundingClientRect();
    return {
      text: tooltip.textContent?.replace(/\s+/g, " ").trim() ?? "",
      box: {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      },
    };
  });
}

async function shotPage(page, file, fullPage = false) {
  await page.screenshot({ path: path.join(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function shotCard(page, file) {
  const card = page.locator('[data-slot="me-traffic-card"]');
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

function checkNoOverflow(label, metrics) {
  check(
    `${label}: 没有横向溢出`,
    metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
      metrics.mainScrollWidth <= metrics.mainClientWidth + 1 &&
      metrics.cardScrollWidth <= metrics.cardClientWidth + 1 &&
      metrics.bars.scrollWidth <= metrics.bars.clientWidth + 1,
    JSON.stringify({
      documentScrollWidth: metrics.documentScrollWidth,
      viewport: metrics.viewport,
      mainScrollWidth: metrics.mainScrollWidth,
      mainClientWidth: metrics.mainClientWidth,
      cardScrollWidth: metrics.cardScrollWidth,
      cardClientWidth: metrics.cardClientWidth,
      barsScrollWidth: metrics.bars.scrollWidth,
      barsClientWidth: metrics.bars.clientWidth,
    }),
  );
}

function checkSwitchOnOneRow(label, metrics) {
  const { options, box, scrollWidth, clientWidth } = metrics.range;
  check(
    `${label}: 7 / 30 切换控件两枚按钮同一行、不换行`,
    options.length === 2 &&
      metrics.range.rows.length === 1 &&
      // `Button` 在 <sm 有 40px 的触控下限，切换组外框最多再高 6px（p-0.5）。
      options.every((option) => option.height <= 44 && option.width >= 40) &&
      box !== null &&
      box.height <= 48 &&
      scrollWidth <= clientWidth + 1,
    JSON.stringify({
      options,
      rows: metrics.range.rows,
      box,
      scrollWidth,
      clientWidth,
    }),
  );
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runViewport({ width, height, theme }) {
  const label = `${width}/${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);

    /* ---------------------------- 7 天 ---------------------------- */
    const seven = await measure(page);
    report.metrics[`${label}/7d`] = seven;

    const request7 = trafficRequests.filter((item) => item.days === 7);
    const request30 = trafficRequests.filter((item) => item.days === 30);
    check(
      `${label}: 默认只请求 7 天且只发一次（套餐卡与流量卡共用缓存）`,
      request7.length === 1 && request30.length === 0,
      JSON.stringify(trafficRequests),
    );
    check(
      `${label}: 7 天 = 7 根柱 / 7 个日期刻度`,
      seven.bars.count === 7 &&
        seven.bars.dataBars === "7" &&
        seven.ticks.count === 7,
      JSON.stringify({ bars: seven.bars, ticks: seven.ticks }),
    );
    check(
      `${label}: chip 是「近 7 天」且总量 = 7 天下行 + 上行`,
      seven.chip.range === "7" &&
        (seven.chip.text ?? "").startsWith("近 7 天") &&
        compact(seven.chip.text).includes(
          compact(formatByteValue(seriesTotal(TRAFFIC_7D))),
        ),
      JSON.stringify({
        chip: seven.chip,
        expected: formatByteValue(seriesTotal(TRAFFIC_7D)),
      }),
    );
    check(
      `${label}: 7 天 x 轴日期逐日显示`,
      JSON.stringify(seven.ticks.texts) ===
        JSON.stringify(TRAFFIC_7D.map((day) => formatTrafficDayLabel(day.date))),
      JSON.stringify(seven.ticks.texts),
    );
    checkNoOverflow(`${label}/7d`, seven);
    checkSwitchOnOneRow(`${label}/7d`, seven);
    check(
      `${label}/7d: 7 天时切换按钮「近 7 天」为选中态`,
      seven.range.options.find((option) => option.range === "7")?.pressed ===
        "true" &&
        seven.range.options.find((option) => option.range === "30")?.pressed ===
          "false",
      JSON.stringify(seven.range.options),
    );

    await shotCard(page, `traffic-7d-${width}-${theme}.png`);
    if (width === 1440 && theme === "dark") {
      await shotPage(page, "overview-7d-1440-dark.png", true);
    }

    /* --------------------------- 切到 30 天 --------------------------- */
    await page
      .locator('[data-slot="me-traffic-range-option"][data-range="30"]')
      .click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-slot="me-traffic-bars"]')
          ?.getAttribute("data-bars") === "30",
      null,
      { timeout: 10_000 },
    );
    // 30 根：348ms 延迟 + 420ms 动画。
    await page.waitForTimeout(900);

    const thirty = await measure(page);
    report.metrics[`${label}/30d`] = thirty;

    check(
      `${label}: 切到 30 天触发一次 days=30 请求`,
      trafficRequests.filter((item) => item.days === 30).length === 1 &&
        trafficRequests.some((item) => item.days === 30),
      JSON.stringify(trafficRequests),
    );
    check(
      `${label}: 30 天 = 30 根柱 / 6 个日期刻度`,
      thirty.bars.count === 30 &&
        thirty.bars.dataBars === "30" &&
        thirty.ticks.count === 6,
      JSON.stringify({ bars: thirty.bars, ticks: thirty.ticks }),
    );
    const expected30Ticks = trafficXAxisTickIndices(30).map((index) =>
      formatTrafficDayLabel(TRAFFIC_30D[index].date),
    );
    check(
      `${label}: 30 天 x 轴保留首尾共 6 个刻度`,
      JSON.stringify(thirty.ticks.texts) === JSON.stringify(expected30Ticks) &&
        thirty.ticks.texts[0] === formatTrafficDayLabel(TRAFFIC_30D[0].date) &&
        thirty.ticks.texts.at(-1) ===
          formatTrafficDayLabel(TRAFFIC_30D.at(-1).date),
      JSON.stringify({ actual: thirty.ticks.texts, expected: expected30Ticks }),
    );
    check(
      `${label}: chip 是「近 30 天」且总量 = 30 天下行 + 上行`,
      thirty.chip.range === "30" &&
        (thirty.chip.text ?? "").startsWith("近 30 天") &&
        compact(thirty.chip.text).includes(
          compact(formatByteValue(seriesTotal(TRAFFIC_30D))),
        ),
      JSON.stringify({
        chip: thirty.chip,
        expected: formatByteValue(seriesTotal(TRAFFIC_30D)),
      }),
    );
    check(
      `${label}: 30 根柱比 7 根更细（柱槽宽度随范围缩小）`,
      seven.bars.first &&
        thirty.bars.first &&
        thirty.bars.first.width < seven.bars.first.width,
      JSON.stringify({
        width7: seven.bars.first?.width,
        width30: thirty.bars.first?.width,
      }),
    );
    checkNoOverflow(`${label}/30d`, thirty);
    checkSwitchOnOneRow(`${label}/30d`, thirty);
    check(
      `${label}/30d: 30 天时切换按钮「近 30 天」为选中态`,
      thirty.range.options.find((option) => option.range === "30")?.pressed ===
        "true" &&
        thirty.range.options.find((option) => option.range === "7")?.pressed ===
          "false",
      JSON.stringify(thirty.range.options),
    );

    /* ---------------------------- tooltip ---------------------------- */
    const last = page.locator('[data-slot="me-traffic-bar"]').last();
    await last.hover({ position: { x: 3, y: 80 } });
    await page.waitForSelector('[data-slot="me-traffic-tooltip"]', {
      timeout: 5_000,
    });
    const tooltip = await measureTooltip(page);
    thirty.tooltip = tooltip;
    const lastDay = TRAFFIC_30D.at(-1);
    check(
      `${label}: 30 天 tooltip 保留日期 / 下行 / 上行 / 合计`,
      tooltip !== null &&
        tooltip.text.includes(formatTrafficDayLabel(lastDay.date)) &&
        compact(tooltip.text).includes(compact(formatByteValue(lastDay.downlink))) &&
        compact(tooltip.text).includes(compact(formatByteValue(lastDay.uplink))) &&
        compact(tooltip.text).includes(
          compact(formatByteValue(lastDay.downlink + lastDay.uplink)),
        ) &&
        tooltip.box.left >= 0 &&
        tooltip.box.right <= thirty.viewport.width + 1,
      JSON.stringify({ tooltip, lastDay }),
    );
    // 先留一张带 tooltip 的特写（只有 1440 暗色一张，避免刷屏）。
    if (width === 1440 && theme === "dark") {
      await shotCard(page, "traffic-30d-tooltip-1440-dark.png");
    }
    await page.mouse.move(0, 0);
    await page.waitForTimeout(200);

    await shotCard(page, `traffic-30d-${width}-${theme}.png`);
    if (width === 1440 && theme === "dark") {
      await shotPage(page, "overview-30d-1440-dark.png", true);
    }

    /* --------------------------- 切回 7 天 --------------------------- */
    await page
      .locator('[data-slot="me-traffic-range-option"][data-range="7"]')
      .click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-slot="me-traffic-bars"]')
          ?.getAttribute("data-bars") === "7",
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(600);
    const back = await measure(page);
    report.metrics[`${label}/7d-back`] = back;
    check(
      `${label}: 切回 7 天命中缓存，不再重复请求 days=7`,
      trafficRequests.filter((item) => item.days === 7).length === 1 &&
        back.bars.count === 7 &&
        back.chip.range === "7",
      JSON.stringify({ requests: trafficRequests, bars: back.bars, chip: back.chip }),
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
  for (const theme of ["dark", "light"]) {
    await runViewport({ width: 1440, height: 1000, theme });
    await runViewport({ width: 390, height: 844, theme });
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
  `# 概览流量卡：7 天 / 30 天切换 · 验收截图 / Traffic range switch · acceptance

**中文** —— 独立「用量」页删除后，概览「流量用量」卡承担日常查看：卡头新增
**近 7 天 / 近 30 天** segmented 切换，默认 7 天。

- 7 天：\`/me/traffic?days=7\` 只请求一次（套餐卡与流量卡共用缓存），7 根柱、
  7 个日期刻度，chip 为「近 7 天」；
- 30 天：切到 30 天发出一次 \`days=30\` 请求，30 根细柱、x 轴压到 6 个日期刻度
  （首尾必选），chip 为「近 30 天」；累计线与总量都按 30 天窗口累计；
- 切回 7 天命中 React Query 缓存，不重复请求；
- tooltip 保留日期 / 下行 / 上行 / 合计；
- 390 下 30 根柱不撑出横向滚动，切换控件两枚按钮同一行、不换行挤压；
- 1440 / 390 × 亮 / 暗均无 console / page 错误。

截图 / Files:

| 文件 | 内容 |
|---|---|
| \`traffic-7d-{1440,390}-{dark,light}.png\` | 默认 7 天：7 根柱、7 个日期刻度、chip 近 7 天 |
| \`traffic-30d-{1440,390}-{dark,light}.png\` | 30 天：30 根细柱、6 个日期刻度、chip 近 30 天 |
| \`overview-7d-1440-dark.png\` / \`overview-30d-1440-dark.png\` | 1440 整页上下文 |
| \`traffic-30d-tooltip-1440-dark.png\` | 30 天 tooltip（日期 / 下行 / 上行 / 合计） |

复现 / Reproduce:

\`\`\`bash
cd web
npm run build
node scripts/shots-me-traffic-range.mjs
\`\`\`

脚本用 Playwright 直接服务 \`web/dist\` 并在浏览器里 mock API，不需要主控或数据库；
\`report.json\` 记录每个视口的请求次数、柱数、刻度、chip 文案与溢出读数。

**English** — With the standalone Usage page removed, the overview "Traffic
usage" card is the day-to-day view: its header now has a **Last 7 days / Last
30 days** segmented switch, defaulting to 7 days.

- 7 days: a single \`/me/traffic?days=7\` request (the plan card and the traffic
  card share the cache), 7 bars, 7 date ticks and a "Last 7 days" chip.
- 30 days: one \`days=30\` request, 30 thin bars, the x axis downsampled to 6
  date ticks (first and last always kept), a "Last 30 days" chip, and both the
  cumulative line and total accumulated over the whole 30-day window.
- Switching back to 7 days hits the React Query cache and does not refetch.
- Tooltip keeps date / downlink / uplink / total.
- At 390 the 30 bars never cause horizontal scrolling and the two switch
  buttons stay on one row without squeezing.
- No console / page errors at 1440 / 390 in either theme.

Checks in \`report.json\`: request counts per range, bar counts (7 / 30), x tick
counts (7 / 6), chip copy, range totals, bar thickness, one-row switch, tooltip
fields and overflow readings.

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
