// 服务器卡底部「7 天可用率」点阵验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-server-availability.mjs
//
// 覆盖：
// - 点阵优先用 `buckets_7d_6h`：固定 28 格（7 天 × 4 个 6 小时段）；
// - 每天 4 格，天与天之间 2px、段与段之间 1px；颜色走
//   `availabilityTone` 的 ok / warn / down / unknown 色阶；
// - 每格 title = 时段 + 段内百分比；无采样段显示「无数据」灰格；
// - 整组 aria-label 说明「7 天可用率，每 6 小时一格」，逐格 aria-hidden；
// - 右侧 `uptime_7d` 与「7 天可用率」标签保留；
// - 全部 100%、1 小时离线段 83.3%、94%、89%、无采样灰格；
// - 旧后端只有 `buckets_7d` 时回退 7 个日格；两个字段都没有时 28 个灰格；
// - 1440 / 390 × 亮 / 暗，390 每格 ≥ 7px、无横向溢出。
//
// 截图落在 `web/screenshots/server-availability/`，断言报告在 `report.json`。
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
const OUT = resolve(WEB, "screenshots/server-availability");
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

const ALL_100 = segmentBuckets(() => 1);
// 12/05 06–12 段离线 1 小时 → 5/6 = 83.333…%
const ONE_HOUR_OFFLINE = segmentBuckets((index) => (index === 17 ? 5 / 6 : 1));
const WARN_94 = segmentBuckets(() => 0.94);
const DOWN_89 = segmentBuckets(() => 0.89);

const NO_DATA = segmentBuckets(() => 1);
NO_DATA[1] = null; // 整段缺失：day 也是 null，title 只剩「无数据」
NO_DATA[5] = {
  day: DAYS[1],
  start_ts: startTs(DAYS[1], 6),
  online_ratio: null,
  samples: 0,
};
NO_DATA[9] = {
  day: DAYS[2],
  start_ts: startTs(DAYS[2], 6),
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

const CARD_PLAN = [
  {
    id: "srv-all-100",
    name: "东京-01",
    code: "JP",
    buckets_7d_6h: ALL_100,
    // 同时给日桶：新字段存在时必须优先用 6 小时段。
    buckets_7d: LEGACY_DAYS,
    uptime_7d: 1,
    note: "28 格全 100%",
  },
  {
    id: "srv-seg-833",
    name: "首尔-01",
    code: "KR",
    buckets_7d_6h: ONE_HOUR_OFFLINE,
    uptime_7d: 0.994,
    note: "12/05 06–12 段离线 1 小时（83.3%）",
  },
  {
    id: "srv-warn-94",
    name: "新加坡-01",
    code: "SG",
    buckets_7d_6h: WARN_94,
    uptime_7d: 0.94,
    note: "94% 段（warn）",
  },
  {
    id: "srv-down-89",
    name: "法兰克福-01",
    code: "DE",
    buckets_7d_6h: DOWN_89,
    uptime_7d: 0.89,
    note: "89% 段（down）",
  },
  {
    id: "srv-no-data",
    name: "大阪-01",
    code: "JP",
    buckets_7d_6h: NO_DATA,
    uptime_7d: 0.969,
    note: "整段缺失 + 段内无采样（三个灰格）",
  },
  {
    id: "srv-legacy",
    name: "旧主控-01",
    code: "US",
    // 旧后端只有日桶：回退到 7 格，不复制成 4 段。
    buckets_7d: LEGACY_DAYS,
    uptime_7d: 0.96,
    note: "旧后端无 buckets_7d_6h，回退 7 格",
  },
  {
    id: "srv-legacy-empty",
    name: "旧主控-02",
    code: "US",
    // 两个字段都没有：28 个灰格，几何与新后端一致。
    uptime_7d: null,
    note: "旧后端无任何桶，28 个灰格",
  },
];

function buildServers() {
  return CARD_PLAN.map((plan, index) => ({
    id: plan.id,
    name: plan.name,
    online: true,
    xray_running: true,
    load1: Number((0.4 + index * 0.12).toFixed(2)),
    cpu_percent: 18 + index * 7,
    mem_used: 2_400_000_000 + index * 40_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000 + index * 90_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000 + index * 3_600,
    last_seen: NOW - 12,
    net_rx_bps: 320_000 + index * 24_000,
    net_tx_bps: 96_000 + index * 7_000,
    net_rx_bytes: 8_400_000_000 + index * 90_000_000,
    net_tx_bytes: 2_100_000_000 + index * 22_000_000,
    latency_ms: 34 + index,
    country_code: plan.code,
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 0.998,
    uptime_7d: plan.uptime_7d,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: END - (23 - hour) * HOUR,
      online_ratio: 0.99,
    })),
    ...(plan.buckets_7d_6h === undefined
      ? {}
      : { buckets_7d_6h: plan.buckets_7d_6h }),
    ...(plan.buckets_7d === undefined ? {} : { buckets_7d: plan.buckets_7d }),
    outage_minutes_24h: 0,
    first_seen_at: NOW - 86400 * 90,
    inbound_count: 3,
    group_name: "测试分组",
    billing_hidden: true,
  }));
}

const SERVERS = buildServers();
const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: SERVERS.length,
    servers_online: SERVERS.length,
    nodes_total: SERVERS.length,
    traffic_today: 154 * 1024 ** 3,
    traffic_month: 714 * 1024 ** 3,
  },
  servers: SERVERS,
  series: null,
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, PUBLIC_STATUS);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-card-availability-"));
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

/** 读一张卡的点阵、右侧数值与几何；颜色用 canvas 归一成 8-bit RGB。 */
async function measureCard(card) {
  return card.evaluate((cardEl) => {
    const root = document.documentElement;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const colorToRgba = (color) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const token = (name) =>
      colorToRgba(getComputedStyle(root).getPropertyValue(name).trim());

    const strip = cardEl.querySelector('[data-slot="availability-strip"]');
    const summary = cardEl.querySelector('[data-slot="availability-summary"]');
    const groups = strip
      ? [...strip.querySelectorAll('[data-slot="availability-day"]')]
      : [];
    const groupCells = groups.map((group) => [
      ...group.querySelectorAll('[data-slot="availability-cell"]'),
    ]);
    const cells = groupCells.flat();
    const cardBox = cardEl.getBoundingClientRect();
    const stripBox = strip?.getBoundingClientRect();
    const summaryValue = summary?.querySelector("[data-availability-tone]");
    const summaryLabel = summary?.querySelector("span:first-child");
    const summaryText = summary?.lastElementChild?.textContent?.trim() ?? null;

    const groupGeometry = groups.map((group, index) => {
      const box = group.getBoundingClientRect();
      const rects = groupCells[index].map((cell) =>
        cell.getBoundingClientRect(),
      );
      return {
        day: group.getAttribute("data-day"),
        left: Number(box.left.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        cellCount: rects.length,
        cellWidths: rects.map((rect) => Number(rect.width.toFixed(2))),
        cellRects: rects.map((rect) => ({
          left: Number(rect.left.toFixed(2)),
          right: Number(rect.right.toFixed(2)),
        })),
      };
    });

    const dayGaps = groupGeometry
      .slice(1)
      .map((group, index) =>
        Number((group.left - groupGeometry[index].right).toFixed(2)),
      );
    const segmentGaps = groupGeometry.flatMap((group) =>
      group.cellRects
        .slice(1)
        .map((rect, index) =>
          Number((rect.left - group.cellRects[index].right).toFixed(2)),
        ),
    );

    return {
      card: {
        left: Number(cardBox.left.toFixed(2)),
        right: Number(cardBox.right.toFixed(2)),
        width: Number(cardBox.width.toFixed(2)),
        height: Number(cardBox.height.toFixed(2)),
      },
      strip: strip
        ? {
            ariaLabel: strip.getAttribute("aria-label"),
            source: strip.getAttribute("data-source"),
            granularity: strip.getAttribute("data-granularity"),
            role: strip.getAttribute("role"),
            width: Number(stripBox.width.toFixed(2)),
            left: Number(stripBox.left.toFixed(2)),
            right: Number(stripBox.right.toFixed(2)),
          }
        : null,
      dayGroupCount: groupGeometry.length,
      groups: groupGeometry.map(({ cellRects: _cellRects, ...rest }) => rest),
      dayGaps,
      segmentGaps,
      cellCount: cells.length,
      cellWidths: cells.map((cell) =>
        Number(cell.getBoundingClientRect().width.toFixed(2)),
      ),
      cells: cells.map((cell) => ({
        day: cell.getAttribute("data-day") ?? null,
        range: cell.getAttribute("data-range") ?? null,
        tone: cell.getAttribute("data-availability-tone"),
        ariaLabel: cell.getAttribute("aria-label"),
        tabIndex: cell.tabIndex,
        bg: colorToRgba(getComputedStyle(cell).backgroundColor),
      })),
      summary: summary
        ? {
            label: summaryLabel?.textContent?.trim() ?? null,
            value: summaryText,
            tone: summaryValue?.getAttribute("data-availability-tone") ?? null,
          }
        : null,
      tokens: {
        primary: token("--primary"),
        warning: token("--warning"),
        destructive: token("--destructive"),
      },
    };
  });
}

function closeEnough(a, b, tolerance = 1) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.slice(0, 3).every((value, index) => Math.abs(value - b[index]) <= tolerance)
  );
}

async function openPage(browser, base, { width, height, theme, locale }) {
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
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="status-server-grid"]', {
    timeout: 30_000,
  });
  await page.waitForFunction(
    (count) =>
      document.querySelectorAll(
        '[data-slot="status-server-grid"] a[href^="/status/"] [data-slot="availability-strip"]',
      ).length === count,
    CARD_PLAN.length,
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

async function captureCard(card, name) {
  const file = `${name}.png`;
  await card.screenshot({ path: resolve(OUT, file), animations: "disabled" });
  report.shots.push({ name, file });
  return file;
}

const RUNS = [
  { width: 1440, height: 900, theme: "light", label: "1440-light", locale: "zh-CN" },
  { width: 1440, height: 900, theme: "dark", label: "1440-dark", locale: "zh-CN" },
  { width: 390, height: 844, theme: "light", label: "390-light", locale: "zh-CN" },
  { width: 390, height: 844, theme: "dark", label: "390-dark", locale: "zh-CN" },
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

    // 整页 + 每张卡特写。
    await capturePage(page, `cards-${run.label}`);

    const measured = {};
    for (const plan of CARD_PLAN) {
      const card = page.locator(
        `[data-slot="status-server-grid"] a[href="/status/${plan.id}"]`,
      );
      check(`${run.label}/${plan.id}: 卡片存在`, (await card.count()) === 1);
      const data = await measureCard(card);
      measured[plan.id] = data;
      await captureCard(card, `card-${plan.id}-${run.label}`);

      const legacy = plan.id === "srv-legacy";
      const legacyEmpty = plan.id === "srv-legacy-empty";
      const expectedCells = legacy ? 7 : 28;
      const expectedPerDay = legacy ? 1 : 4;

      // 通用契约：28 格（7 天 × 4 段）、7 个天组、2px / 1px 间隙、
      // 逐格 aria-hidden、title 有时段与百分比。
      check(
        `${run.label}/${plan.id}: 点阵是 ${expectedCells} 格`,
        data.cellCount === expectedCells,
        `cells=${data.cellCount}`,
      );
      check(
        `${run.label}/${plan.id}: 固定 7 个天组`,
        data.dayGroupCount === 7,
        `groups=${data.dayGroupCount}`,
      );
      check(
        `${run.label}/${plan.id}: 每天 ${expectedPerDay} 格`,
        data.groups.every((group) => group.cellCount === expectedPerDay),
        `perDay=${data.groups.map((group) => group.cellCount).join(",")}`,
      );
      check(
        `${run.label}/${plan.id}: 天与天之间 2px 间隙`,
        data.dayGaps.length === 6 &&
          data.dayGaps.every((gap) => gap >= 1.5 && gap <= 2.5),
        `dayGaps=${data.dayGaps.join(",")}`,
      );
      if (!legacy) {
        check(
          `${run.label}/${plan.id}: 段与段之间 1px 间隙`,
          data.segmentGaps.length === 21 &&
            data.segmentGaps.every((gap) => gap >= 0.5 && gap <= 1.5),
          `segmentGaps=${data.segmentGaps.join(",")}`,
        );
      }

      const expectedSource = legacy
        ? "buckets_7d"
        : legacyEmpty
          ? "none"
          : "buckets_7d_6h";
      check(
        `${run.label}/${plan.id}: 点阵来源是 ${expectedSource}`,
        data.strip?.source === expectedSource,
        `source=${data.strip?.source}`,
      );
      check(
        `${run.label}/${plan.id}: 粒度是 ${legacy ? "day" : "6h"}`,
        data.strip?.granularity === (legacy ? "day" : "6h"),
        `granularity=${data.strip?.granularity}`,
      );
      check(
        `${run.label}/${plan.id}: aria-label 说明 7 天可用率与粒度`,
        typeof data.strip?.ariaLabel === "string" &&
          data.strip.ariaLabel.includes("7 天可用率") &&
          data.strip.ariaLabel.includes(plan.name) &&
          data.strip.ariaLabel.includes(
            legacy ? "每天一格" : "每 6 小时一格",
          ),
        `aria-label=${data.strip?.ariaLabel}`,
      );
      check(
        `${run.label}/${plan.id}: 单格全部 aria-hidden（不逐格读屏）`,
        data.cells.every((cell) => cell.tabIndex === 0),
        JSON.stringify(data.cells.map((cell) => cell.tabIndex)),
      );
      check(
        `${run.label}/${plan.id}: 所有格子等宽`,
        data.cellWidths.length === expectedCells &&
          Math.max(...data.cellWidths) - Math.min(...data.cellWidths) <= 0.2,
        `widths=${data.cellWidths.join(",")}`,
      );
      check(
        `${run.label}/${plan.id}: 点阵不超出卡片内容区`,
        data.strip !== null &&
          data.strip.left >= data.card.left &&
          data.strip.right <= data.card.right + 0.5,
        `strip=${JSON.stringify(data.strip)} card=${JSON.stringify(data.card)}`,
      );
      check(
        `${run.label}/${plan.id}: 右侧仍是 uptime_7d，标签是 7 天可用率`,
        data.summary?.label === zh.publicStatus.server.availability7d,
        `summary=${JSON.stringify(data.summary)}`,
      );
      if (run.width === 390) {
        check(
          `${run.label}/${plan.id}: 390 下每格 ≥ 7px`,
          Math.min(...data.cellWidths) >= 7,
          `min=${Math.min(...data.cellWidths)} widths=${data.cellWidths.join(",")}`,
        );
      }

      if (plan.id === "srv-all-100") {
        check(
          `${run.label}: 全部 100% 时右侧读数是 100%`,
          data.summary?.value === "100%" && data.summary?.tone === "ok",
          `summary=${JSON.stringify(data.summary)}`,
        );
        check(
          `${run.label}: 28 格全部 ok`,
          data.cells.every((cell) => cell.tone === "ok"),
          `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 28 格渲染颜色 = --primary`,
          data.cells.every((cell) => closeEnough(cell.bg, data.tokens.primary)),
          `primary=${data.tokens.primary}`,
        );
        check(
          `${run.label}: 每格 title 都是时段 + 在线 100%`,
          data.cells.every((cell) =>
            /^12\/0[1-7] (?:00|06|12|18):00–(?:06|12|18|24):00 · 在线 100%$/.test(
              cell.ariaLabel ?? "",
            ),
          ) && data.cells[17].ariaLabel === "12/05 06:00–12:00 · 在线 100%",
          `titles=${JSON.stringify(data.cells.map((cell) => cell.ariaLabel))}`,
        );
      }

      if (plan.id === "srv-seg-833") {
        const segment = data.cells[17];
        check(
          `${run.label}: 12/05 06–12 段 title = 83.3%`,
          segment.ariaLabel === "12/05 06:00–12:00 · 在线 83.3%",
          `title=${segment.ariaLabel}`,
        );
        check(
          `${run.label}: 83.3% 段是 down 色阶`,
          segment.tone === "down",
          `tone=${segment.tone}`,
        );
        check(
          `${run.label}: 83.3% 段渲染颜色 = --destructive`,
          closeEnough(segment.bg, data.tokens.destructive),
          `bg=${segment.bg} destructive=${data.tokens.destructive}`,
        );
        check(
          `${run.label}: 1 小时离线时其余 27 段仍是 ok`,
          data.cells.filter((cell) => cell.tone === "ok").length === 27,
          `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 1 小时离线时 7 天读数 99.4%（ok）`,
          data.summary?.value === "99.4%" && data.summary?.tone === "ok",
          `summary=${JSON.stringify(data.summary)}`,
        );
      }

      if (plan.id === "srv-warn-94") {
        const warn = data.cells[17];
        check(
          `${run.label}: 94% 段是 warn 色阶`,
          data.cells.every((cell) => cell.tone === "warn"),
          `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 94% 段 title 含时段与 94%`,
          warn.ariaLabel === "12/05 06:00–12:00 · 在线 94%",
          `title=${warn.ariaLabel}`,
        );
        check(
          `${run.label}: 94% 段渲染颜色 = --warning`,
          closeEnough(warn.bg, data.tokens.warning),
          `bg=${warn.bg} warning=${data.tokens.warning}`,
        );
        check(
          `${run.label}: 94% 的 7 天读数也是 warn`,
          data.summary?.tone === "warn" && data.summary?.value === "94%",
          `summary=${JSON.stringify(data.summary)}`,
        );
      }

      if (plan.id === "srv-down-89") {
        const down = data.cells[17];
        check(
          `${run.label}: 89% 段是 down 色阶`,
          data.cells.every((cell) => cell.tone === "down"),
          `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 89% 段 title 含时段与 89%`,
          down.ariaLabel === "12/05 06:00–12:00 · 在线 89%",
          `title=${down.ariaLabel}`,
        );
        check(
          `${run.label}: 89% 段渲染颜色 = --destructive`,
          closeEnough(down.bg, data.tokens.destructive),
          `bg=${down.bg} destructive=${data.tokens.destructive}`,
        );
        check(
          `${run.label}: 89% 的 7 天读数也是 down`,
          data.summary?.tone === "down" && data.summary?.value === "89%",
          `summary=${JSON.stringify(data.summary)}`,
        );
      }

      if (plan.id === "srv-no-data") {
        const gray = data.cells.filter((cell) => cell.tone === "unknown");
        check(
          `${run.label}: 无采样的三个 6 小时段是灰格（unknown）`,
          gray.length === 3,
          `unknown=${gray.length} tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 整段缺失的格子 title = 无数据`,
          data.cells[1].ariaLabel === zh.publicStatus.availability.unknown,
          `label=${data.cells[1].ariaLabel}`,
        );
        check(
          `${run.label}: 段内无采样时 title = 时段 + 无数据`,
          data.cells[5].ariaLabel === "12/02 06:00–12:00 · 无数据" &&
            data.cells[9].ariaLabel === "12/03 06:00–12:00 · 无数据",
          `titles=${JSON.stringify(gray.map((cell) => cell.ariaLabel))}`,
        );
        check(
          `${run.label}: 无数据段不画成 0%（灰格不是 down）`,
          gray.every((cell) => cell.tone !== "down"),
          `tones=${gray.map((cell) => cell.tone).join(",")}`,
        );
      }

      if (plan.id === "srv-legacy") {
        check(
          `${run.label}: 旧后端只有 buckets_7d 时回退成 7 个日格`,
          data.cellCount === 7 && data.strip?.source === "buckets_7d",
          `cells=${data.cellCount} source=${data.strip?.source}`,
        );
        check(
          `${run.label}: 日格的 title 仍写日期 + 当日百分比`,
          data.cells[0].ariaLabel === "2026-12-01 · 在线 98.13%" &&
            data.cells[1].ariaLabel === "2026-12-02 · 无数据" &&
            data.cells[2].ariaLabel === "2026-12-03 · 在线 94%",
          `titles=${JSON.stringify(data.cells.map((cell) => cell.ariaLabel))}`,
        );
        check(
          `${run.label}: 日格色阶分别是 ok / unknown / warn / down`,
          data.cells[0].tone === "ok" &&
            data.cells[1].tone === "unknown" &&
            data.cells[2].tone === "warn" &&
            data.cells[3].tone === "down",
          `tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 旧后端回退时右侧仍显示 uptime_7d`,
          data.summary?.value === "96%" && data.summary?.tone === "ok",
          `summary=${JSON.stringify(data.summary)}`,
        );
      }

      if (plan.id === "srv-legacy-empty") {
        check(
          `${run.label}: 旧后端两个字段都没有时仍是 28 个灰格`,
          data.cellCount === 28 &&
            data.strip?.source === "none" &&
            data.cells.every((cell) => cell.tone === "unknown"),
          `cells=${data.cellCount} source=${data.strip?.source} tones=${data.cells.map((cell) => cell.tone).join(",")}`,
        );
        check(
          `${run.label}: 28 个灰格的 title 都是无数据`,
          data.cells.every(
            (cell) => cell.ariaLabel === zh.publicStatus.availability.unknown,
          ),
          `titles=${JSON.stringify(data.cells.map((cell) => cell.ariaLabel))}`,
        );
        check(
          `${run.label}: 旧后端没有 7 天读数时右侧显示 —（不是 0%）`,
          data.summary?.value === "—" && data.summary?.tone === null,
          `summary=${JSON.stringify(data.summary)}`,
        );
      }
    }

    // 7 天点阵只出现一次：卡片里不再有 24 小时点阵。
    const stripsPerCard = await page.evaluate(() =>
      [...document.querySelectorAll(
        '[data-slot="status-server-grid"] a[href^="/status/"]',
      )].map((card) => card.querySelectorAll('[data-slot="availability-strip"]').length),
    );
    check(
      `${run.label}: 每张卡只有一条点阵（没有 24h 点阵残留）`,
      stripsPerCard.every((count) => count === 1),
      `counts=${stripsPerCard.join(",")}`,
    );

    report.metrics[`cards-${run.label}`] = measured;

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
