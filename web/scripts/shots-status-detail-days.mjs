// 详情页底部「近 7 天 · 每 6 小时」点阵验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-status-detail-days.mjs
//
// 覆盖：
// - 详情页的 7 天条优先用 `buckets_7d_6h`：固定 28 格（7 天 × 4 个 6 小时段）；
// - 每天 4 格，天与天之间 2px、段与段之间 1px；
// - 每格 title 与卡片一致：`12/05 06:00–12:00 · 在线 83.3%`，无采样写「无数据」；
// - 标签是「近 7 天 · 每 6 小时」，390 放不下时整条换行但 grid 不被拆断；
// - 旧后端只有 `buckets_7d` 时回退 7 个日格，保留日 title / sr 列表；
// - 两个字段都没有时整条隐藏；
// - 1440 / 390 × 亮 / 暗，无横向溢出，点阵不超出卡片。
//
// 截图落在 `web/screenshots/status-detail-days/`，断言报告在 `report.json`。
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
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/status-detail-days");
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

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

const DAYS = [
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
];

/** UTC+8 业务日的某个整点 → UTC Unix 秒。 */
function startTs(day, hour) {
  const [year, month, date] = day.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, date, hour - 8) / 1_000);
}

/** 7 天 × 4 段的 28 个 6 小时桶；`ratioAt(index)` 返回 null 表示无采样。 */
function segmentBuckets(ratioAt) {
  return DAYS.flatMap((day, dayIndex) =>
    [0, 6, 12, 18].map((hour, segmentIndex) => {
      const ratio = ratioAt(dayIndex * 4 + segmentIndex);
      return {
        day,
        start_ts: startTs(day, hour),
        online_ratio: ratio,
        samples: ratio === null ? 0 : 72,
      };
    }),
  );
}

// 12/05 06–12 段离线 1 小时 → 5/6 = 83.333…%
const ONE_HOUR_OFFLINE = segmentBuckets((index) => (index === 17 ? 5 / 6 : 1));
// 整段缺失（day = null）+ 段内无采样，各留一个灰格。
ONE_HOUR_OFFLINE[1] = null;
ONE_HOUR_OFFLINE[5] = {
  day: DAYS[1],
  start_ts: startTs(DAYS[1], 6),
  online_ratio: null,
  samples: 0,
};

/** 旧后端的 7 个日桶；用来验证没有 6 小时字段时的回退。 */
const LEGACY_DAYS = [
  { day: DAYS[0], online_ratio: 0.9813, samples: 288 },
  { day: DAYS[1], online_ratio: null, samples: 0 },
  { day: DAYS[2], online_ratio: 0.94, samples: 288 },
  { day: DAYS[3], online_ratio: 0.89, samples: 288 },
  { day: DAYS[4], online_ratio: 1, samples: 288 },
  { day: DAYS[5], online_ratio: 0.96, samples: 288 },
  { day: DAYS[6], online_ratio: 0.99, samples: 288 },
];

function buildServer({ id, name, code, buckets6h, buckets7d, uptime7d }) {
  return {
    id,
    name,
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
    latency_ms: 28,
    country_code: code,
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 0.998,
    uptime_7d: uptime7d,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: END - (23 - hour) * HOUR,
      online_ratio: 0.99,
    })),
    outage_minutes_24h: 0,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    group_name: "测试分组",
    billing_hidden: true,
    ...(buckets6h === undefined ? {} : { buckets_7d_6h: buckets6h }),
    ...(buckets7d === undefined ? {} : { buckets_7d: buckets7d }),
  };
}

const MODERN_SERVER = buildServer({
  id: "srv-detail",
  name: "东京-01",
  code: "JP",
  buckets6h: ONE_HOUR_OFFLINE,
  // 同时给日桶：新字段存在时必须优先用 6 小时段。
  buckets7d: LEGACY_DAYS,
  uptime7d: 0.994,
});

const LEGACY_SERVER = buildServer({
  id: "srv-detail",
  name: "旧主控-01",
  code: "US",
  // 旧后端只有日桶：回退到 7 格，不复制成 4 段。
  buckets7d: LEGACY_DAYS,
  uptime7d: 0.96,
});

const HIDDEN_SERVER = buildServer({
  id: "srv-detail",
  name: "无桶节点",
  code: "DE",
  uptime7d: null,
});

const SCENARIOS = {
  modern: { server: MODERN_SERVER, path: "/status/srv-detail" },
  legacy: { server: LEGACY_SERVER, path: "/status/srv-detail" },
  hidden: { server: HIDDEN_SERVER, path: "/status/srv-detail" },
};

let scenario = SCENARIOS.modern;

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
    return json(route, { server: scenario.server, series_24h: null });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-detail-days-"));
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

/** 读详情页底部 7 天条：分组、格宽、间隙、title、标签与 sr 列表。 */
async function measureDays(page) {
  return page.evaluate(() => {
    const round = (value) => Number(value.toFixed(2));
    const card = document.querySelector('[data-slot="detail-availability"]');
    const days = document.querySelector('[data-slot="detail-days"]');
    if (!card || !days) return { present: false };
    const strip = days.querySelector('[data-slot="detail-days-strip"]');
    const label = days.querySelector('[data-slot="detail-days-label"]');
    const groups = [...days.querySelectorAll('[data-slot="detail-days-day"]')];
    const groupCells = groups.map((group) => [
      ...group.querySelectorAll('[data-slot="detail-days-cell"]'),
    ]);
    const cells = groupCells.flat();
    const cardBox = card.getBoundingClientRect();
    const daysBox = days.getBoundingClientRect();
    const stripBox = strip.getBoundingClientRect();

    const groupGeometry = groups.map((group, index) => {
      const box = group.getBoundingClientRect();
      const rects = groupCells[index].map((cell) => cell.getBoundingClientRect());
      return {
        day: group.getAttribute("data-day"),
        left: round(box.left),
        right: round(box.right),
        top: round(box.top),
        bottom: round(box.bottom),
        cellCount: rects.length,
        cellRects: rects.map((rect) => ({
          left: round(rect.left),
          right: round(rect.right),
          top: round(rect.top),
        })),
      };
    });
    const dayGaps = groupGeometry
      .slice(1)
      .map((group, index) =>
        round(group.left - groupGeometry[index].right),
      );
    const segmentGaps = groupGeometry.flatMap((group) =>
      group.cellRects
        .slice(1)
        .map((rect, index) => round(rect.left - group.cellRects[index].right)),
    );

    return {
      present: true,
      source: days.getAttribute("data-source"),
      granularity: days.getAttribute("data-granularity"),
      label: label?.textContent?.trim() ?? null,
      ariaLabel: strip?.getAttribute("aria-label") ?? null,
      role: strip?.getAttribute("role"),
      card: {
        left: round(cardBox.left),
        right: round(cardBox.right),
        width: round(cardBox.width),
      },
      days: {
        left: round(daysBox.left),
        right: round(daysBox.right),
        width: round(daysBox.width),
        height: round(daysBox.height),
      },
      strip: {
        left: round(stripBox.left),
        right: round(stripBox.right),
        width: round(stripBox.width),
        top: round(stripBox.top),
      },
      groupCount: groupGeometry.length,
      groups: groupGeometry.map(({ cellRects: _cellRects, ...rest }) => rest),
      dayGaps,
      segmentGaps,
      cellCount: cells.length,
      cellWidths: cells.map((cell) =>
        round(cell.getBoundingClientRect().width),
      ),
      cellHeights: cells.map((cell) =>
        round(cell.getBoundingClientRect().height),
      ),
      cells: cells.map((cell) => ({
        day: cell.getAttribute("data-day") ?? null,
        range: cell.getAttribute("data-range") ?? null,
        tone: cell.getAttribute("data-availability-tone"),
        ariaLabel: cell.getAttribute("aria-label"),
        tabIndex: cell.tabIndex,
      })),
      srItems: [...days.querySelectorAll("ul.sr-only > li")].map((item) =>
        item.textContent.trim(),
      ),
      daysText: days.textContent.replace(/\s+/g, " ").trim(),
    };
  });
}

async function openPage(browser, base, { width, height, theme, locale, scenarioKey }) {
  scenario = SCENARIOS[scenarioKey];
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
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
    { theme, locale },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route));
  await page.goto(`${base}${scenario.path}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="availability-details-trigger"]', {
    timeout: 30_000,
  });
  // 可用性明细已移入弹窗：先打开，再测量底部的 7 天条。
  await page.click('[data-slot="availability-details-trigger"]');
  await page.waitForSelector('[data-slot="detail-availability"]', {
    timeout: 30_000,
  });
  // 等详情请求把 grid 从列表兜底切到最终数据。
  await page.waitForFunction(
    (source) => {
      if (source === "none") {
        return document.querySelector('[data-slot="detail-days"]') === null;
      }
      return (
        document.querySelector('[data-slot="detail-days"]')?.getAttribute(
          "data-source",
        ) === source
      );
    },
    scenarioKey === "hidden"
      ? "none"
      : scenarioKey === "legacy"
        ? "buckets_7d"
        : "buckets_7d_6h",
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  return { page, context, consoleErrors };
}

async function capturePage(page, name) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage: true,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureDays(page, name) {
  const file = `${name}.png`;
  await page.locator('[data-slot="detail-days"]').screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
  return file;
}

const RUNS = [
  { width: 1440, height: 900, theme: "light", label: "1440-light", locale: "zh-CN", scenarioKey: "modern" },
  { width: 1440, height: 900, theme: "dark", label: "1440-dark", locale: "zh-CN", scenarioKey: "modern" },
  { width: 390, height: 844, theme: "light", label: "390-light", locale: "zh-CN", scenarioKey: "modern" },
  { width: 390, height: 844, theme: "dark", label: "390-dark", locale: "zh-CN", scenarioKey: "modern" },
  { width: 1440, height: 900, theme: "light", label: "legacy-1440-light", locale: "zh-CN", scenarioKey: "legacy" },
  { width: 1440, height: 900, theme: "dark", label: "legacy-1440-dark", locale: "zh-CN", scenarioKey: "legacy" },
  { width: 390, height: 844, theme: "light", label: "legacy-390-light", locale: "zh-CN", scenarioKey: "legacy" },
  { width: 390, height: 844, theme: "dark", label: "legacy-390-dark", locale: "zh-CN", scenarioKey: "legacy" },
  { width: 390, height: 844, theme: "light", label: "hidden-390-light", locale: "zh-CN", scenarioKey: "hidden" },
  // 英文标签更长：验证 390 放不下时整条换行，点阵仍是一整条。
  { width: 390, height: 844, theme: "light", label: "390-light-en", locale: "en", scenarioKey: "modern" },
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
    const layout = await page.evaluate(() => {
      const root = document.documentElement;
      return {
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
        innerWidth: window.innerWidth,
      };
    });
    report.metrics[`layout-${run.label}`] = layout;
    check(
      `${run.label}: 页面没有横向溢出（scrollWidth = clientWidth）`,
      layout.scrollWidth === layout.clientWidth &&
        layout.clientWidth === run.width,
      `scrollWidth=${layout.scrollWidth} clientWidth=${layout.clientWidth} innerWidth=${layout.innerWidth}`,
    );

    const data = await measureDays(page);
    report.metrics[`days-${run.label}`] = data;

    if (run.locale === "en") {
      check(
        `${run.label}: 英文标签是「${en.publicStatus.detail.last7Days6h}」`,
        data.label === en.publicStatus.detail.last7Days6h,
        `label=${data.label}`,
      );
      check(
        `${run.label}: 英文 aria 说明 6 小时粒度`,
        data.ariaLabel === en.publicStatus.detail.segmentAvailabilityAria,
        `aria-label=${data.ariaLabel}`,
      );
      check(
        `${run.label}: 英文下仍是 28 格 / 每天 4 格`,
        data.cellCount === 28 &&
          data.groupCount === 7 &&
          data.groups.every((group) => group.cellCount === 4),
        `cells=${data.cellCount} groups=${data.groupCount} perDay=${data.groups
          .map((group) => group.cellCount)
          .join(",")}`,
      );
      check(
        `${run.label}: 换行时点阵仍是一整条（7 组同一行）`,
        data.groups.every(
          (group) => Math.abs(group.top - data.groups[0].top) <= 0.5,
        ),
        `tops=${data.groups.map((group) => group.top).join(",")}`,
      );
      check(
        `${run.label}: 点阵不超出卡片`,
        data.strip.left >= data.card.left &&
          data.strip.right <= data.card.right + 0.5,
        `strip=${JSON.stringify(data.strip)} card=${JSON.stringify(data.card)}`,
      );
      await capturePage(page, `detail-${run.label}`);
      check(
        `${run.label}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
      continue;
    }

    if (run.scenarioKey === "hidden") {
      check(
        `${run.label}: 两个桶字段都没有时整条隐藏`,
        data.present === false,
        JSON.stringify(data),
      );
      await capturePage(page, `detail-${run.label}`);
      check(
        `${run.label}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
      continue;
    }

    const legacy = run.scenarioKey === "legacy";
    const expectedCells = legacy ? 7 : 28;
    const expectedPerDay = legacy ? 1 : 4;
    const expectedSource = legacy ? "buckets_7d" : "buckets_7d_6h";

    check(`${run.label}: 7 天条存在`, data.present === true);
    check(
      `${run.label}: 标签是「${
        legacy ? zh.publicStatus.detail.last7Days : zh.publicStatus.detail.last7Days6h
      }」`,
      data.label ===
        (legacy
          ? zh.publicStatus.detail.last7Days
          : zh.publicStatus.detail.last7Days6h),
      `label=${data.label}`,
    );
    check(
      `${run.label}: 点阵来源是 ${expectedSource}`,
      data.source === expectedSource,
      `source=${data.source}`,
    );
    check(
      `${run.label}: 粒度是 ${legacy ? "day" : "6h"}`,
      data.granularity === (legacy ? "day" : "6h"),
      `granularity=${data.granularity}`,
    );
    check(
      `${run.label}: 点阵是 ${expectedCells} 格`,
      data.cellCount === expectedCells,
      `cells=${data.cellCount}`,
    );
    check(
      `${run.label}: 固定 7 个天组`,
      data.groupCount === 7,
      `groups=${data.groupCount}`,
    );
    check(
      `${run.label}: 每天 ${expectedPerDay} 格`,
      data.groups.every((group) => group.cellCount === expectedPerDay),
      `perDay=${data.groups.map((group) => group.cellCount).join(",")}`,
    );
    check(
      `${run.label}: 天与天之间 2px 间隙`,
      data.dayGaps.length === 6 &&
        data.dayGaps.every((gap) => gap >= 1.5 && gap <= 2.5),
      `dayGaps=${data.dayGaps.join(",")}`,
    );
    if (!legacy) {
      check(
        `${run.label}: 段与段之间 1px 间隙`,
        data.segmentGaps.length === 21 &&
          data.segmentGaps.every((gap) => gap >= 0.5 && gap <= 1.5),
        `segmentGaps=${data.segmentGaps.join(",")}`,
      );
    }
    check(
      `${run.label}: 所有格子等宽`,
      data.cellWidths.length === expectedCells &&
        Math.max(...data.cellWidths) - Math.min(...data.cellWidths) <= 0.2,
      `widths=${data.cellWidths.join(",")}`,
    );
    check(
      `${run.label}: 所有格子等高（6px）`,
      data.cellHeights.every((height) => Math.abs(height - 6) <= 0.2),
      `heights=${data.cellHeights.join(",")}`,
    );
    check(
      `${run.label}: 点阵是单行（换行时也只换整条，不拆格）`,
      data.groups.every(
        (group) => Math.abs(group.top - data.groups[0].top) <= 0.5,
      ),
      `tops=${data.groups.map((group) => group.top).join(",")}`,
    );
    check(
      `${run.label}: 点阵不超出卡片内容区`,
      data.strip.left >= data.card.left &&
        data.strip.right <= data.card.right + 0.5,
      `strip=${JSON.stringify(data.strip)} card=${JSON.stringify(data.card)}`,
    );
    check(
      `${run.label}: 整条在卡片内、无横向滚动`,
      data.days.right <= data.card.right + 0.5,
      `days=${JSON.stringify(data.days)} card=${JSON.stringify(data.card)}`,
    );
    check(
      `${run.label}: aria-label 说明 7 天可用率与粒度`,
      data.ariaLabel ===
        (legacy
          ? zh.publicStatus.detail.dayAvailabilityAria
          : zh.publicStatus.detail.segmentAvailabilityAria),
      `aria-label=${data.ariaLabel}`,
    );
    check(
      `${run.label}: 单格全部 aria-hidden（不逐格读屏）`,
      data.cells.every((cell) => cell.tabIndex === 0),
      JSON.stringify(data.cells.map((cell) => cell.tabIndex)),
    );
    check(
      `${run.label}: sr 列表有 ${expectedCells} 项`,
      data.srItems.length === expectedCells,
      `sr=${data.srItems.length}`,
    );

    if (legacy) {
      check(
        `${run.label}: 旧后端回退成 7 个日格`,
        data.cellCount === 7 && data.source === "buckets_7d",
        `cells=${data.cellCount} source=${data.source}`,
      );
      check(
        `${run.label}: 日格 title 保留日期 + 当日百分比`,
        data.cells[0].ariaLabel === "2026-12-01 · 98.13%" &&
          data.cells[1].ariaLabel === zh.publicStatus.detail.noSample &&
          data.cells[2].ariaLabel === "2026-12-03 · 94%",
        `titles=${JSON.stringify(data.cells.map((cell) => cell.ariaLabel))}`,
      );
      check(
        `${run.label}: 旧后端 sr 列表保留日粒度的完整日期 / 比例`,
        data.srItems[0] === "2026-12-01 · 98.13%" &&
          data.srItems[1] === zh.publicStatus.detail.noSample,
        `sr=${JSON.stringify(data.srItems)}`,
      );
      check(
        `${run.label}: 日格色阶分别是 ok / unknown / warn / down`,
        data.cells[0].tone === "ok" &&
          data.cells[1].tone === "unknown" &&
          data.cells[2].tone === "warn" &&
          data.cells[3].tone === "down",
        `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
      );
    } else {
      check(
        `${run.label}: 12/05 06–12 段 title = 在线 83.3%`,
        data.cells[17].ariaLabel === "12/05 06:00–12:00 · 在线 83.3%",
        `label=${data.cells[17].ariaLabel}`,
      );
      check(
        `${run.label}: 83.3% 段落到 down 色阶`,
        data.cells[17].tone === "down",
        `tone=${data.cells[17].tone}`,
      );
      check(
        `${run.label}: 整段缺失的格子 title = 无数据`,
        data.cells[1].ariaLabel === zh.publicStatus.availability.unknown,
        `label=${data.cells[1].ariaLabel}`,
      );
      check(
        `${run.label}: 段内无采样 title = 时段 + 无数据`,
        data.cells[5].ariaLabel === "12/02 06:00–12:00 · 无数据",
        `label=${data.cells[5].ariaLabel}`,
      );
      check(
        `${run.label}: sr 列表包含 83.3% 段的完整读数`,
        data.srItems[17] === "12/05 06:00–12:00 · 在线 83.3%" &&
          data.srItems[5] === "12/02 06:00–12:00 · 无数据" &&
          data.srItems[1] === zh.publicStatus.availability.unknown,
        `sr=${JSON.stringify(data.srItems)}`,
      );
      check(
        `${run.label}: 28 格里只有 1 格不是 ok（且不是全灰）`,
        data.cells.filter((cell) => cell.tone === "ok").length === 25 &&
          data.cells.filter((cell) => cell.tone === "down").length === 1 &&
          data.cells.filter((cell) => cell.tone === "unknown").length === 2,
        `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
      );
      check(
        `${run.label}: 每格 title 都是「时段 · 在线 / 无数据」`,
        data.cells.every((cell) =>
          cell.ariaLabel === zh.publicStatus.availability.unknown ||
          /^12\/0[1-7] (?:00|06|12|18):00–(?:06|12|18|24):00 · (?:在线 \d+(?:\.\d)?%|无数据)$/.test(
            cell.ariaLabel ?? "",
          ),
        ),
        `titles=${JSON.stringify(data.cells.map((cell) => cell.ariaLabel))}`,
      );
    }

    await capturePage(page, `detail-${run.label}`);
    if (run.label === "1440-light" || run.label === "390-dark") {
      await captureDays(page, `days-${run.label}`);
    }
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
