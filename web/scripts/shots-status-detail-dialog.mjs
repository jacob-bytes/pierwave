// 详情页「可用性明细弹窗 + 24 小时延迟趋势」验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-status-detail-dialog.mjs
//
// 覆盖：
// - 可用性明细不再常驻页面：打开前 DOM 里没有 `[data-slot="detail-availability"]`；
// - 24h 可用率 KPI 右侧的小图标按钮带 aria-label="查看可用性明细"；
// - 点击后页面中央 Dialog 展示原有明细卡完整内容（6 个指标 + 28 段 7 天条）；
// - 1440 宽约 720px、390 全宽减 2rem；内容 overflow-y-auto 可滚动；
// - Escape / 关闭按钮两条路径关闭后焦点回到触发按钮；
// - 右栏「24 小时延迟趋势」：20/24 个有效点、4 段（缺口断开）、3 档 y 轴、
//   5 个 x 轴标签（4 个时刻 + 现在）、p50 / p95 / 当前；
// - 空态只显示「暂无延迟数据」，不画折线 / 面积；
// - 1440 两栏：延迟在上、费用在下；390 单列：头部 → 可用率 → 延迟 → 运行环境 → 费用；
// - 亮 / 暗、1440 / 390 均无横向溢出，卡片内没有大块空白。
//
// 截图落在 `web/screenshots/status-detail-dialog/`，断言报告在 `report.json`。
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
import zh from "../src/i18n/zh-CN.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/status-detail-dialog");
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

const NOW = Math.floor(Date.now() / 1_000);
const HOUR = 3_600;
const END = Math.floor(NOW / HOUR) * HOUR;
const TIMES = Array.from({ length: 24 }, (_, index) => END - (23 - index) * HOUR);

/** 24 个整点桶里 4 个缺口：0–3 / 5–10 / 12–16 / 18–21 四段 + 末尾孤立点。 */
const GAPS = new Set([4, 11, 17, 22]);
const LATENCY = Array.from({ length: 24 }, (_, index) =>
  GAPS.has(index) ? null : 20 + ((index * 7) % 13),
);
const SERIES = {
  window_secs: 86_400,
  step_secs: HOUR,
  t: TIMES,
  latency_ms: LATENCY,
};
const EMPTY_SERIES = {
  window_secs: 86_400,
  step_secs: HOUR,
  t: TIMES,
  latency_ms: TIMES.map(() => null),
};

const DAYS = [
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
];

function startTs(day, hour) {
  const [year, month, date] = day.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, date, hour - 8) / 1_000);
}

/** 7 天 × 4 段的 28 个 6 小时桶，全部有采样；用于弹窗里的「近 7 天」条。 */
const SEGMENTS = DAYS.flatMap((day, dayIndex) =>
  [0, 6, 12, 18].map((hour, segmentIndex) => ({
    day,
    start_ts: startTs(day, hour),
    online_ratio: dayIndex === 4 && segmentIndex === 2 ? 5 / 6 : 1,
    samples: 72,
  })),
);

function buildServer() {
  return {
    id: "srv-dialog",
    name: "东京-01",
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
    // 空态只清掉 24h 序列；当前值仍有心跳读数，摘要「当前」必须显示 34 ms。
    latency_ms: 34,
    country_code: "JP",
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    // 23/24 小时在线：19:00 整点中断 1 小时，精确中断 7 分钟（弹窗据此出结论）。
    uptime_24h: 23 / 24,
    uptime_7d: 0.994,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: END - (23 - hour) * HOUR,
      online_ratio: hour === 7 ? 0 : 0.99,
    })),
    outage_minutes_24h: 7,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    group_name: "测试分组",
    billing_hidden: true,
    buckets_7d_6h: SEGMENTS,
    buckets_7d: DAYS.map((day, index) => ({
      day,
      online_ratio: index === 2 ? 0.94 : 0.99,
      samples: 288,
    })),
  };
}

const SCENARIOS = {
  data: {
    empty: false,
    server: buildServer(),
    series: SERIES,
  },
  empty: {
    empty: true,
    server: buildServer(),
    series: EMPTY_SERIES,
  },
};

let scenario = SCENARIOS.data;

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function publicStatusBody(server) {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: true,
    summary: {
      servers_total: 1,
      servers_online: 1,
      nodes_total: 3,
      traffic_today: 154 * 1024 ** 3,
      traffic_month: 714 * 1024 ** 3,
    },
    servers: [server],
    series: null,
  };
}

async function handleApi(route) {
  const url = new URL(route.request().url());
  // 详情页页头用公开 /health 取面板名（不再拉整份状态列表）。
  if (url.pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave Status" });
  }
  if (url.pathname === "/api/v1/public/status") {
    return json(route, publicStatusBody(scenario.server));
  }
  if (
    url.pathname ===
    `/api/v1/public/status/${encodeURIComponent(scenario.server.id)}`
  ) {
    return json(route, {
      server: scenario.server,
      series_24h: scenario.series,
    });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-detail-dialog-"));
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
      // build 正在写 dist；等下一轮再试。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer() {
  const prefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(prefix)) {
      response.writeHead(403);
      response.end("forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (info.isDirectory()) file = resolve(file, "index.html");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      try {
        const body = await readFile(resolve(DIST, "index.html"));
        response.writeHead(200, { "Content-Type": TYPES[".html"] });
        response.end(body);
      } catch {
        response.writeHead(404);
        response.end("not found");
      }
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  shots: [],
  checks: [],
  metrics: {},
  errors: [],
};

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true, detail: detail ?? null });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: `${error.message}` });
    report.errors.push(`${name}: ${error.message}`);
  }
}

/** 独立实现的 R-7 分位数，避免拿被测 lib 的结果当预期。 */
function percentile(values, p) {
  const sorted = values
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.min(sorted.length - 1, lower + 1);
  return Math.round(
    sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower),
  );
}

const EXPECTED = {
  samples: LATENCY.filter((value) => value !== null).length,
  segments: 4,
  // 4 段可画折线（共 19 个点）+ 末尾 1 个孤立点：L 的数量 = 19 - 4 = 15。
  lineMoves: 15,
  p50: percentile(LATENCY, 0.5),
  p95: percentile(LATENCY, 0.95),
  current: 34,
};

function round(value) {
  return Number(value.toFixed(2));
}

async function openPage(browser, base, run) {
  scenario = SCENARIOS[run.scenarioKey];
  const context = await browser.newContext({
    viewport: { width: run.width, height: run.height },
    deviceScaleFactor: 1,
    colorScheme: run.theme,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.addInitScript(
    ({ theme, locale }) => {
      try {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", locale);
      } catch {
        // ignore
      }
    },
    { theme: run.theme, locale: "zh-CN" },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route));
  await page.goto(`${base}/status/srv-dialog`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="detail-overview"]', {
    timeout: 30_000,
  });
  await page.waitForSelector('[data-slot="availability-details-trigger"]', {
    timeout: 30_000,
  });
  await page.waitForFunction(
    (empty) => {
      const card = document.querySelector('[data-slot="detail-latency-trend"]');
      if (!card) return false;
      return empty
        ? card.querySelector('[data-slot="latency-empty"]') !== null
        : card.querySelector('[data-slot="latency-plot"]') !== null;
    },
    run.scenarioKey === "empty",
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  return { page, context, consoleErrors };
}

async function capturePage(page, name, { fullPage = true } = {}) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage,
  });
  report.shots.push({ name, file });
  return file;
}

async function measurePage(page) {
  return page.evaluate(() => {
    const rectOf = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Number(box.left.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      };
    };
    const latency = document.querySelector('[data-slot="detail-latency-trend"]');
    const plot = latency?.querySelector('[data-slot="latency-plot"]');
    const line = latency?.querySelector('[data-slot="latency-line"]');
    const empty = latency?.querySelector('[data-slot="latency-empty"]');
    const stats = {};
    for (const stat of latency?.querySelectorAll('[data-slot="latency-stat"]') ?? []) {
      const key = stat.getAttribute("data-stat");
      const value = stat.querySelector('[data-slot="latency-stat-value"]');
      if (key) stats[key] = value?.textContent?.trim() ?? null;
    }
    const yTicks = [
      ...(latency?.querySelectorAll('[data-slot="latency-yaxis"] [data-tick]') ?? []),
    ].map((tick) => tick.getAttribute("data-tick"));
    const xAxis = latency?.querySelector('[data-slot="latency-xaxis"]');
    const xLabels = [...(xAxis?.children ?? [])].map((child) =>
      child.textContent?.trim(),
    );
    const visualLast =
      xAxis ?? empty ?? latency?.querySelector('[data-slot="latency-summary"]');
    const latencyBox = latency?.getBoundingClientRect();
    const lastBox = visualLast?.getBoundingClientRect();
    const path = line?.getAttribute("d") ?? "";
    return {
      layout: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
      },
      cards: {
        overview: rectOf('[data-slot="detail-overview"]'),
        latency: rectOf('[data-slot="detail-latency-trend"]'),
        runtime: rectOf('[data-slot="detail-runtime"]'),
        billing: rectOf('[data-slot="detail-billing"]'),
      },
      residentAvailability: document.querySelectorAll(
        '[data-slot="detail-availability"]',
      ).length,
      latency: {
        present: latency !== null,
        plot: plot !== null,
        empty: empty?.textContent?.trim() ?? null,
        points: plot?.getAttribute("data-points") ?? null,
        segments: plot?.getAttribute("data-segments") ?? null,
        pathMs: (path.match(/M/g) ?? []).length,
        pathLs: (path.match(/L/g) ?? []).length,
        hasArea: latency?.querySelector('[data-slot="latency-area"]') !== null,
        stats,
        yTicks,
        xLabels,
        xLabelCount: xLabels.length,
        samplesLabel: latency
          ?.querySelector("h2")
          ?.parentElement?.querySelector("span")
          ?.textContent?.trim(),
        bottomGap:
          latencyBox && lastBox
            ? Number((latencyBox.bottom - lastBox.bottom).toFixed(2))
            : null,
      },
    };
  });
}

async function measureDialog(page) {
  return page.evaluate(() => {
    const content = document.querySelector('[data-slot="availability-details-dialog"]');
    if (!content) return { present: false };
    const box = content.getBoundingClientRect();
    const style = getComputedStyle(content);
    const close = content.querySelector('[data-slot="dialog-close"]');
    const title = content.querySelector('[data-slot="dialog-title"]');
    return {
      present: true,
      rect: {
        left: Number(box.left.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      },
      centerOffsetX: Number(Math.abs(box.left + box.width / 2 - window.innerWidth / 2).toFixed(2)),
      centerOffsetY: Number(Math.abs(box.top + box.height / 2 - window.innerHeight / 2).toFixed(2)),
      overflowY: style.overflowY,
      maxHeight: style.maxHeight,
      scrollHeight: content.scrollHeight,
      clientHeight: content.clientHeight,
      scrollWidth: content.scrollWidth,
      clientWidth: content.clientWidth,
      title: title?.textContent?.trim() ?? null,
      closeAria: close?.getAttribute("aria-label") ?? null,
      focusInside: content.contains(document.activeElement),
      activeSlot: document.activeElement?.getAttribute("data-slot") ?? null,
      availabilitySlot: content.querySelector('[data-slot="detail-availability"]') !== null,
      metricCount: content.querySelectorAll('[data-slot="detail-metric"]').length,
      dayCells: content.querySelectorAll('[data-slot="detail-days-cell"]').length,
      summary: content.querySelector('[data-slot="availability-summary"]')?.textContent?.trim() ?? null,
      rootScrollWidth: document.documentElement.scrollWidth,
      rootClientWidth: document.documentElement.clientWidth,
    };
  });
}

async function waitFocusReturn(page) {
  await page.evaluate(
    () =>
      new Promise((resolvePromise) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => setTimeout(resolvePromise, 40));
        });
      }),
  );
  return page.evaluate(() => ({
    slot: document.activeElement?.getAttribute("data-slot") ?? null,
    aria: document.activeElement?.getAttribute("aria-label") ?? null,
    tag: document.activeElement?.tagName ?? null,
  }));
}

async function openDialog(page) {
  await page.click('[data-slot="availability-details-trigger"]');
  await page.waitForSelector('[data-slot="availability-details-dialog"]', {
    state: "visible",
    timeout: 10_000,
  });
  // 关闭动画结束 / 焦点进入弹窗后再测量。
  await page.waitForTimeout(260);
}

async function closeWithEscape(page) {
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-slot="availability-details-dialog"]', {
    state: "detached",
    timeout: 10_000,
  });
  return waitFocusReturn(page);
}

async function closeWithButton(page) {
  await page.click('[data-slot="availability-details-dialog"] [data-slot="dialog-close"]');
  await page.waitForSelector('[data-slot="availability-details-dialog"]', {
    state: "detached",
    timeout: 10_000,
  });
  await page.waitForTimeout(60);
  return waitFocusReturn(page);
}

const RUNS = [
  {
    width: 1440,
    height: 900,
    theme: "light",
    label: "1440-light",
    scenarioKey: "data",
  },
  {
    width: 1440,
    height: 900,
    theme: "dark",
    label: "1440-dark",
    scenarioKey: "data",
  },
  {
    width: 390,
    height: 844,
    theme: "light",
    label: "390-light",
    scenarioKey: "data",
  },
  {
    width: 390,
    height: 844,
    theme: "dark",
    label: "390-dark",
    scenarioKey: "data",
  },
  {
    width: 1440,
    height: 900,
    theme: "light",
    label: "empty-1440-light",
    scenarioKey: "empty",
  },
  {
    width: 1440,
    height: 900,
    theme: "dark",
    label: "empty-1440-dark",
    scenarioKey: "empty",
  },
  {
    width: 390,
    height: 844,
    theme: "light",
    label: "empty-390-light",
    scenarioKey: "empty",
  },
  {
    width: 390,
    height: 844,
    theme: "dark",
    label: "empty-390-dark",
    scenarioKey: "empty",
  },
];

let instance;
try {
  instance = await snapshotDist();
  DIST = instance;
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const { server, port } = await startStaticServer();
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--hide-scrollbars"],
});

for (const run of RUNS) {
  const { page, context, consoleErrors } = await openPage(browser, base, run);
  try {
    const data = await measurePage(page);
    report.metrics[`page-${run.label}`] = data;

    check(
      `${run.label}: 页面无横向溢出`,
      data.layout.scrollWidth === data.layout.clientWidth &&
        data.layout.clientWidth === run.width,
      `scrollWidth=${data.layout.scrollWidth} clientWidth=${data.layout.clientWidth} innerWidth=${data.layout.innerWidth}`,
    );

    // 明细卡不常驻：打开前 DOM 里没有 detail-availability。
    check(
      `${run.label}: 可用性明细不在页面常驻`,
      data.residentAvailability === 0,
      `count=${data.residentAvailability}`,
    );
    const triggerAria = await page
      .locator('[data-slot="availability-details-trigger"]')
      .getAttribute("aria-label");
    check(
      `${run.label}: 触发按钮存在且 aria-label 正确`,
      triggerAria === zh.publicStatus.detail.viewAvailabilityDetails,
      `aria-label=${triggerAria}`,
    );

    const latency = data.latency;
    check(
      `${run.label}: 延迟趋势卡存在`,
      data.cards.latency !== null && latency.present,
      JSON.stringify(data.cards.latency),
    );

    if (run.scenarioKey === "empty") {
      check(
        `${run.label}: 空态显示「${zh.publicStatus.detail.latencyEmpty}」`,
        latency.empty === zh.publicStatus.detail.latencyEmpty,
        `empty=${latency.empty}`,
      );
      check(
        `${run.label}: 空态不画折线 / 面积`,
        !latency.plot && !latency.hasArea && latency.pathMs === 0,
        `plot=${latency.plot} area=${latency.hasArea} path=${latency.pathMs}`,
      );
      check(
        `${run.label}: 空态 p50 / p95 为 —，当前仍有心跳读数`,
        latency.stats.p50 === "—" &&
          latency.stats.p95 === "—" &&
          latency.stats.current === String(EXPECTED.current),
        JSON.stringify(latency.stats),
      );
      check(
        `${run.label}: 空态采样标签 0/24`,
        latency.samplesLabel ===
          zh.publicStatus.detail.samples
            .replace("{sampled}", "0")
            .replace("{total}", "24"),
        `label=${latency.samplesLabel}`,
      );
    } else {
      check(
        `${run.label}: 延迟曲线点数 = ${EXPECTED.samples}`,
        latency.points === String(EXPECTED.samples) && latency.pathMs === EXPECTED.segments,
        `points=${latency.points} M=${latency.pathMs} segments=${latency.segments}`,
      );
      check(
        `${run.label}: 缺口断开成 ${EXPECTED.segments} 段、不插值`,
        latency.segments === String(EXPECTED.segments) &&
          latency.pathLs === EXPECTED.lineMoves &&
          latency.hasArea,
        `segments=${latency.segments} L=${latency.pathLs} area=${latency.hasArea}`,
      );
      check(
        `${run.label}: p50 / p95 / 当前读数`,
        latency.stats.p50 === String(EXPECTED.p50) &&
          latency.stats.p95 === String(EXPECTED.p95) &&
          latency.stats.current === String(EXPECTED.current),
        JSON.stringify(latency.stats),
      );
      check(
        `${run.label}: 采样标签 ${EXPECTED.samples}/24`,
        latency.samplesLabel ===
          zh.publicStatus.detail.samples
            .replace("{sampled}", String(EXPECTED.samples))
            .replace("{total}", "24"),
        `label=${latency.samplesLabel}`,
      );
      check(
        `${run.label}: y 轴 3 档`,
        latency.yTicks.length === 3,
        `ticks=${JSON.stringify(latency.yTicks)}`,
      );
      check(
        `${run.label}: x 轴 4 个时刻 + 现在（5 个刻度）`,
        latency.xLabelCount === 5 &&
          latency.xLabels.slice(0, 4).every((label) => /^\d{2}:\d{2}$/.test(label ?? "")) &&
          latency.xLabels[4] === zh.publicStatus.detail.now,
        `labels=${JSON.stringify(latency.xLabels)}`,
      );
    }

    // 卡片内容贴底：x 轴 / 空态与卡片底边只差卡片 padding，没有大块空白。
    check(
      `${run.label}: 延迟卡没有大块底部空白`,
      latency.bottomGap !== null && latency.bottomGap <= 24,
      `gap=${latency.bottomGap}`,
    );

    if (run.width === 1440) {
      const { overview, latency: latencyCard, runtime, billing } = data.cards;
      check(
        `${run.label}: 右栏延迟趋势在费用与流量上方`,
        latencyCard.left >= overview.right &&
          Math.abs(latencyCard.top - overview.top) <= 1 &&
          billing.top >= latencyCard.bottom - 1 &&
          Math.abs(billing.left - latencyCard.left) <= 1,
        JSON.stringify({ overview, latencyCard, billing }),
      );
      check(
        `${run.label}: 左栏仍是头部 + 24h 可用率 + 运行环境`,
        Math.abs(runtime.left - overview.left) <= 1 &&
          runtime.top >= overview.bottom - 1,
        JSON.stringify({ overview, runtime }),
      );
    } else {
      const { overview, latency: latencyCard, runtime, billing } = data.cards;
      check(
        `${run.label}: 390 单列顺序 头部/可用率 → 延迟 → 运行环境 → 费用`,
        latencyCard.top >= overview.bottom - 1 &&
          runtime.top >= latencyCard.bottom - 1 &&
          billing.top >= runtime.bottom - 1,
        JSON.stringify({ overview, latencyCard, runtime, billing }),
      );
    }

    await capturePage(page, `detail-${run.label}`);

    if (run.scenarioKey === "empty") {
      check(
        `${run.label}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
      continue;
    }

    await openDialog(page);
    const dialog = await measureDialog(page);
    report.metrics[`dialog-${run.label}`] = dialog;
    check(`${run.label}: 弹窗打开`, dialog.present === true);
    check(
      `${run.label}: 弹窗标题是「${zh.publicStatus.detail.availabilityDetails}」`,
      dialog.title === zh.publicStatus.detail.availabilityDetails,
      `title=${dialog.title}`,
    );
    check(
      `${run.label}: 明细完整（6 指标 + 28 段 7 天条）`,
      dialog.availabilitySlot === true &&
        dialog.metricCount === 6 &&
        dialog.dayCells === 28 &&
        typeof dialog.summary === "string" &&
        dialog.summary.length > 0,
      JSON.stringify({
        slot: dialog.availabilitySlot,
        metrics: dialog.metricCount,
        days: dialog.dayCells,
        summary: dialog.summary,
      }),
    );
    check(
      `${run.label}: 弹窗水平居中`,
      dialog.centerOffsetX <= 1 && dialog.centerOffsetY <= 1,
      `x=${dialog.centerOffsetX} y=${dialog.centerOffsetY}`,
    );
    if (run.width === 1440) {
      check(
        `${run.label}: 弹窗最大宽约 720px`,
        dialog.rect.width >= 700 && dialog.rect.width <= 721,
        `width=${dialog.rect.width}`,
      );
    } else {
      check(
        `${run.label}: 390 弹窗全宽减 2rem 边距`,
        Math.abs(dialog.rect.width - (run.width - 32)) <= 1 &&
          dialog.rect.left >= 15 &&
          dialog.rect.right <= run.width - 15,
        `width=${dialog.rect.width} left=${dialog.rect.left} right=${dialog.rect.right}`,
      );
    }
    check(
      `${run.label}: 弹窗内容可滚动且不出视口`,
      dialog.overflowY === "auto" &&
        dialog.rect.top >= 8 &&
        dialog.rect.bottom <= run.height - 8 &&
        dialog.scrollWidth <= dialog.clientWidth + 1 &&
        dialog.rootScrollWidth === dialog.rootClientWidth,
      JSON.stringify({
        overflowY: dialog.overflowY,
        maxHeight: dialog.maxHeight,
        rect: dialog.rect,
        scrollWidth: dialog.scrollWidth,
        clientWidth: dialog.clientWidth,
      }),
    );
    check(
      `${run.label}: 打开后焦点在弹窗内`,
      dialog.focusInside === true,
      `activeSlot=${dialog.activeSlot}`,
    );
    check(
      `${run.label}: 关闭按钮有 aria-label（${zh.common.close}）`,
      dialog.closeAria === zh.common.close,
      `aria=${dialog.closeAria}`,
    );

    await capturePage(page, `dialog-${run.label}`, { fullPage: false });

    const escapeFocus = await closeWithEscape(page);
    check(
      `${run.label}: Escape 关闭后焦点回到触发按钮`,
      escapeFocus.slot === "availability-details-trigger",
      JSON.stringify(escapeFocus),
    );
    await capturePage(page, `focus-return-${run.label}`, { fullPage: false });

    // 第二条关闭路径：右上角 X。焦点同样要回到触发按钮。
    await openDialog(page);
    const buttonFocus = await closeWithButton(page);
    check(
      `${run.label}: 关闭按钮关闭后焦点回到触发按钮`,
      buttonFocus.slot === "availability-details-trigger",
      JSON.stringify(buttonFocus),
    );

    const afterClose = await page.evaluate(() => ({
      resident: document.querySelectorAll('[data-slot="detail-availability"]').length,
      dialog: document.querySelectorAll('[data-slot="availability-details-dialog"]').length,
    }));
    check(
      `${run.label}: 关闭后明细不残留、弹窗已卸载`,
      afterClose.resident === 0 && afterClose.dialog === 0,
      JSON.stringify(afterClose),
    );

    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

await browser.close();
server.close();
rmSync(instance, { recursive: true, force: true });

writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failed = report.checks.filter((entry) => !entry.ok);
for (const entry of report.checks) {
  console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`);
  if (!entry.ok) console.log(`        ${entry.detail}`);
}
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed`);
console.log(`screenshots → ${OUT}`);
process.exitCode = failed.length > 0 ? 1 : 0;
