// 探针页 Hero 的主状态 / 比例条 / KPI 排版 / 迷你图 / 地区分布截图验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-hero-kpi.mjs
//
// 覆盖（每种状态 × 1440/390 × 亮/暗）：
// - 主状态标签：淡色底 + 图标 + 13px semibold 文案，warning / success /
//   destructive 按结论；在线 / 降级 / 离线是同一组里的三个台数 + 分段比例条；
// - 「N 台可用率偏低」不再有独立红色胶囊，只作为 24h 可用率卡的副标；
// - 四列 KPI 左右内边距 24–32px（md 起）、竖分隔线仍在；标签 muted、
//   数字 bold、单位 11px 且与数字 baseline 对齐；
// - 四张迷你图统一高度 / 基线，可用率是单线 + 面积渐变，dip 只留圆点，
//   最后一个采样点有当前值圆点；无数据缺口仍贴底，不伪造采样；
// - 图例色块与条复用同一档品牌色阶，状态由 6px 独立状态点 + title 承担；
// - 流量副标（累计 / 较本月日均）在今日数字右侧同一行，390 允许整组换行；
// - 地区分布与上方图表间距 16–20px；
// - 四种状态（正常 / 部分异常 / 全部离线 / 低可用率）、亮暗、390 无溢出；
// - reduced-motion 下当前值圆点 / dip 圆点都没有动画。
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
import { formatByteValue } from "../src/lib/bytes.ts";
import {
  REGION_SEGMENT_GAP,
  REGION_SEGMENT_HEIGHT,
} from "../src/lib/statusRegions.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
const OUT = resolve(WEB, "screenshots/hero-status");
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

/** 固定响应时间：保证「今日 vs 本月日均」可复现（12 月 5 日 → 5 天）。 */
const GENERATED_AT = Math.floor(Date.parse("2026-12-05T12:00:00Z") / 1000);
const HOUR = 3600;
const END = Math.floor(GENERATED_AT / HOUR) * HOUR;
const LOW_AVAILABILITY_COUNT = 5;

/**
 * 15 台节点 / 8 个国家 / 5 个大洲。partial 状态刻意凑成 8 在线 + 2 降级 +
 * 5 离线，让分段比例条正好是需求里的 8 : 2 : 5。
 */
const NODES = [
  { code: "JP", name: "东京-01", state: "online" },
  { code: "JP", name: "东京-02", state: "online" },
  { code: "JP", name: "东京-03", state: "offline" },
  { code: "JP", name: "东京-04", state: "abnormal" },
  { code: "SG", name: "新加坡-01", state: "online" },
  { code: "SG", name: "新加坡-02", state: "offline" },
  { code: "US", name: "美西-01", state: "online" },
  { code: "US", name: "美东-01", state: "abnormal" },
  { code: "US", name: "美中-01", state: "offline" },
  { code: "DE", name: "法兰克福-01", state: "online" },
  { code: "DE", name: "柏林-01", state: "offline" },
  { code: "FR", name: "巴黎-01", state: "online" },
  { code: "GB", name: "伦敦-01", state: "online" },
  { code: "AU", name: "悉尼-01", state: "offline" },
  { code: "BR", name: "圣保罗-01", state: "online" },
];

const STATE_PLAN = {
  normal: NODES.map(() => "online"),
  partial: NODES.map((node) => node.state),
  offline: NODES.map(() => "offline"),
  low: NODES.map(() => "online"),
};

/** 全部未采样的旧后端响应：用于确认空态不伪造平线。 */
function buildServers(stateName) {
  const plan = STATE_PLAN[stateName];
  assert.ok(plan, `unknown state ${stateName}`);
  return NODES.map((node, index) => {
    const state = plan[index];
    const online = state !== "offline";
    const low = stateName === "low" && index < LOW_AVAILABILITY_COUNT;
    const uptime = low ? 0.9 : 0.998;
    const buckets = Array.from({ length: 24 }, (_, hour) => {
      // partial 的第 18 个桶（index 17）统一掉到 55%，用来验证 dip 圆点。
      const dip = stateName === "partial" && hour === 17 ? 0.55 : uptime;
      return {
        ts: END - (23 - hour) * HOUR,
        online_ratio: dip,
      };
    });
    return {
      id: `srv-${String(index + 1).padStart(2, "0")}`,
      name: node.name,
      online,
      xray_running: online ? state !== "abnormal" : false,
      load1: Number((0.35 + index * 0.07).toFixed(2)),
      mem_used: 2_400_000_000 + index * 12_000_000,
      mem_total: 8_000_000_000,
      disk_used: 41_000_000_000 + index * 120_000_000,
      disk_total: 120_000_000_000,
      uptime_secs: 864_000 + index * 3_600,
      last_seen: GENERATED_AT - (online ? 12 : 620),
      net_rx_bps: online ? 320_000 + index * 24_000 : null,
      net_tx_bps: online ? 96_000 + index * 7_000 : null,
      net_rx_bytes: 8_400_000_000 + index * 90_000_000,
      net_tx_bytes: 2_100_000_000 + index * 22_000_000,
      latency_ms: online ? 34 + index : null,
      country_code: node.code,
      os_name: "Debian GNU/Linux",
      os_version: "13",
      virt: "kvm",
      arch: "x86_64",
      uptime_24h: uptime,
      uptime_7d: 0.996,
      buckets_24h: buckets,
      outage_minutes_24h: low ? 144 : 0,
      first_seen_at: GENERATED_AT - 86400 * 90,
      inbound_count: 3,
      buckets_7d: Array.from({ length: 7 }, () => ({
        day: "2026-11-29",
        online_ratio: 0.99,
        samples: 1440,
      })),
      group_name: node.code === "JP" ? "日本" : node.code === "US" ? "北美" : "其它",
      billing_hidden: true,
    };
  });
}

/**
 * 最近一小时趋势：12 个采样。延迟在第 5/6 个桶缺数据、下行速率在第 8/9
 * 个桶缺数据，用来验证「缺口贴底、不伪造采样」；partial 的延迟第 10 个点
 * 掉到 18ms，用来验证 dip 圆点。最后一个点始终有效 → 当前值圆点。
 */
const BASE_LATENCY = Array.from({ length: 12 }, (_, index) =>
  Math.round(42 + Math.sin(index / 2) * 6),
);

function buildSeries(stateName) {
  if (stateName === "offline") return null;
  return {
    window_secs: 3600,
    step_secs: 300,
    t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
    rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
      index === 7 || index === 8
        ? null
        : 10_800_000 + Math.sin(index) * 900_000,
    ),
    rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
      3_100_000 + Math.cos(index) * 280_000,
    ),
    // 缺口在 4 / 5；只有 partial 的 index 9 掉到 18ms 作为 dip 样本。
    latency_ms: BASE_LATENCY.map((value, index) =>
      index === 4 || index === 5
        ? null
        : stateName === "partial" && index === 9
          ? 18
          : value,
    ),
  };
}

const TRAFFIC_TODAY = 28.8 * 1024 ** 3;
const TRAFFIC_MONTH = 151 * 1024 ** 3;

const PUBLIC_STATUS = Object.fromEntries(
  Object.keys(STATE_PLAN).map((stateName) => [
    stateName,
    {
      panel_name: "PierWave Status",
      generated_at: GENERATED_AT,
      billing_hidden: true,
      summary: {
        servers_total: NODES.length,
        servers_online:
          stateName === "offline"
            ? 0
            : stateName === "partial"
              ? 10
              : NODES.length,
        nodes_total: NODES.length,
        traffic_today: TRAFFIC_TODAY,
        traffic_month: TRAFFIC_MONTH,
      },
      servers: buildServers(stateName),
      // 全部离线状态没有最近一小时序列：三张图进空态，可用率图仍由
      // buckets_24h 现算。这里刻意不给 0 假线。
      series: buildSeries(stateName),
    },
  ]),
);

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route, status) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, status);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 dist 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-hero-status-"));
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

function startStaticServer(dist) {
  const prefix = dist.endsWith(sep) ? dist : `${dist}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(dist, relative || "index.html");
    if (file !== dist && !file.startsWith(prefix)) {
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
        const body = await readFile(resolve(dist, "index.html"));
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

async function openPage(
  browser,
  base,
  {
    width,
    height,
    theme,
    state,
    reducedMotion = "no-preference",
    deviceScaleFactor = 1,
    locale = "zh-CN",
  },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    colorScheme: theme,
    reducedMotion,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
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
  await page.route("**/api/v1/**", (route) =>
    handleApi(route, PUBLIC_STATUS[state]),
  );
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-slot="hero-sparkline"]').length === 4,
        null,
        { timeout: 30_000 },
      );
      break;
    } catch (error) {
      if (attempt >= 1) throw error;
      await page.reload({ waitUntil: "domcontentloaded" });
    }
  }
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  return { page, context, consoleErrors };
}

function capture(locator, name, options = {}) {
  const file = `${name}.png`;
  return locator
    .screenshot({
      path: resolve(OUT, file),
      animations: "disabled",
      ...options,
    })
    .then(() => {
      report.shots.push({ name, file });
      return file;
    });
}

async function measure(page) {
  return page.evaluate(() => {
    const card = document.querySelector("[data-hero-card]");
    const hero = document.querySelector("[data-hero]");
    const grid = document.querySelector('[data-slot="hero-kpi-grid"]');
    const kpiSection = document.querySelector('[data-slot="hero-kpi-section"]');
    const statusLabel = document.querySelector('[data-slot="hero-status-label"]');
    const breakdown = document.querySelector(
      '[data-slot="hero-status-breakdown"]',
    );
    const statusBar = document.querySelector('[data-slot="hero-status-bar"]');
    const counts = [...document.querySelectorAll("[data-hero-count]")].map(
      (element) => {
        const number = element.querySelector("[data-hero-count-number]");
        const label = element.querySelector("[data-hero-count-label]");
        return {
          kind: element.getAttribute("data-hero-count"),
          value: Number(element.getAttribute("data-hero-count-value")),
          share: Number(element.getAttribute("data-hero-count-share")),
          text: element.textContent,
          numberFontSize: number
            ? parseFloat(getComputedStyle(number).fontSize)
            : null,
          numberFontWeight: number
            ? getComputedStyle(number).fontWeight
            : null,
          labelColor: label ? getComputedStyle(label).color : null,
        };
      },
    );
    const segments = [
      ...document.querySelectorAll("[data-hero-status-segment]"),
    ].map((element) => {
      const box = element.getBoundingClientRect();
      return {
        kind: element.getAttribute("data-hero-status-segment"),
        value: Number(element.getAttribute("data-hero-status-value")),
        share: Number(element.getAttribute("data-hero-status-share")),
        width: Number(box.width.toFixed(2)),
        color: getComputedStyle(element).backgroundColor,
        title: element.getAttribute("title"),
      };
    });
    const region = document.querySelector(
      '[data-slot="hero-region-distribution"]',
    );
    const regionTitle = document.querySelector("[data-region-title]");
    const regionBar = document.querySelector("[data-region-bar]");
    const regionSegments = [
      ...document.querySelectorAll("[data-region-segment]"),
    ].map((element) => {
      const box = element.getBoundingClientRect();
      return {
        continent: element.getAttribute("data-region-continent"),
        status: element.getAttribute("data-region-status"),
        online: Number(element.getAttribute("data-region-online")),
        total: Number(element.getAttribute("data-region-total")),
        width: Number(box.width.toFixed(2)),
        color: getComputedStyle(element).backgroundColor,
        ramp: Number(element.getAttribute("data-region-ramp-opacity")),
        borderRightWidth: Number.parseFloat(
          getComputedStyle(element).borderRightWidth,
        ),
        title: element.getAttribute("title"),
      };
    });
    const regionLabels = [
      ...document.querySelectorAll("[data-region-label]"),
    ].map((element) => {
      const swatch = element.querySelector("[data-region-label-swatch]");
      const statusDot = element.querySelector("[data-region-label-status]");
      const count = element.querySelector("[data-region-label-count]");
      return {
        continent: element.getAttribute("data-region-continent"),
        status: element.getAttribute("data-region-status"),
        online: Number(element.getAttribute("data-region-online")),
        total: Number(element.getAttribute("data-region-total")),
        text: element.textContent,
        title: element.getAttribute("title"),
        aria: element.getAttribute("aria-label"),
        ramp: Number(element.getAttribute("data-region-label-ramp-opacity")),
        swatchColor: swatch ? getComputedStyle(swatch).backgroundColor : null,
        swatchWidth: swatch
          ? Number(swatch.getBoundingClientRect().width.toFixed(2))
          : null,
        statusDotColor: statusDot
          ? getComputedStyle(statusDot).backgroundColor
          : null,
        statusDotWidth: statusDot
          ? Number(statusDot.getBoundingClientRect().width.toFixed(2))
          : null,
        countText: count?.textContent ?? null,
      };
    });
    const columns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ].map((column) => {
      const label = column.querySelector('[data-slot="hero-kpi-label"]');
      const value = column.querySelector('[data-slot="hero-kpi-value"]');
      const unit = column.querySelector('[data-slot="hero-kpi-unit"]');
      const chart = column.querySelector('[data-slot="hero-sparkline"]');
      const fixed = column.querySelector('[data-slot="hero-kpi-fixed"]');
      const valueRow = column.querySelector('[data-slot="hero-kpi-value-row"]');
      const subrow = column.querySelector('[data-slot="hero-kpi-subrow"]');
      const inlineSub = column.querySelector(
        '[data-slot="hero-kpi-inline-sub"]',
      );
      const low = column.querySelector(
        '[data-slot="hero-kpi-low-availability"]',
      );
      const dividerStyle = getComputedStyle(column, "::before");
      const toRect = (element) => {
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return {
          left: Number(box.left.toFixed(2)),
          top: Number(box.top.toFixed(2)),
          right: Number(box.right.toFixed(2)),
          bottom: Number(box.bottom.toFixed(2)),
          width: Number(box.width.toFixed(2)),
          height: Number(box.height.toFixed(2)),
          centerY: Number((box.top + box.height / 2).toFixed(2)),
        };
      };
      return {
        kpi: column.getAttribute("data-kpi"),
        rect: toRect(column),
        label: label
          ? {
              ...toRect(label),
              color: getComputedStyle(label).color,
              fontSize: parseFloat(getComputedStyle(label).fontSize),
              fontWeight: getComputedStyle(label).fontWeight,
              text: label.textContent,
            }
          : null,
        value: value
          ? {
              ...toRect(value),
              color: getComputedStyle(value).color,
              fontSize: parseFloat(getComputedStyle(value).fontSize),
              fontWeight: getComputedStyle(value).fontWeight,
              alignItems: getComputedStyle(value).alignItems,
              text: value.textContent,
            }
          : null,
        unit: unit
          ? {
              ...toRect(unit),
              color: getComputedStyle(unit).color,
              fontSize: parseFloat(getComputedStyle(unit).fontSize),
              parentAlignItems: unit.parentElement
                ? getComputedStyle(unit.parentElement).alignItems
                : null,
              text: unit.textContent,
            }
          : null,
        fixed: toRect(fixed),
        valueRow: valueRow ? toRect(valueRow) : null,
        subrow: subrow ? toRect(subrow) : null,
        inlineSub: inlineSub
          ? {
              ...toRect(inlineSub),
              color: getComputedStyle(inlineSub).color,
              fontSize: parseFloat(getComputedStyle(inlineSub).fontSize),
              text: inlineSub.textContent,
              insideValueRow:
                valueRow !== null && valueRow.contains(inlineSub),
            }
          : null,
        subvalue: column.querySelector('[data-slot="hero-kpi-subvalue"]')
          ? {
              ...toRect(
                column.querySelector('[data-slot="hero-kpi-subvalue"]'),
              ),
              text: column.querySelector(
                '[data-slot="hero-kpi-subvalue"]',
              ).textContent,
              whiteSpace: getComputedStyle(
                column.querySelector('[data-slot="hero-kpi-subvalue"]'),
              ).whiteSpace,
            }
          : null,
        delta: column.querySelector('[data-slot="hero-traffic-delta"]')
          ? {
              ...toRect(
                column.querySelector('[data-slot="hero-traffic-delta"]'),
              ),
              text: column.querySelector(
                '[data-slot="hero-traffic-delta"]',
              ).textContent,
              whiteSpace: getComputedStyle(
                column.querySelector('[data-slot="hero-traffic-delta"]'),
              ).whiteSpace,
            }
          : null,
        divider: {
          content: dividerStyle.content,
          width: parseFloat(dividerStyle.width),
          backgroundColor: dividerStyle.backgroundColor,
        },
        lowAvailability: low
          ? {
              ...toRect(low),
              text: low.textContent,
              color: getComputedStyle(low).color,
              background: getComputedStyle(low).backgroundColor,
              border: getComputedStyle(low).borderTopWidth,
              count: Number(
                low.getAttribute("data-hero-low-availability"),
              ),
            }
          : null,
        chart: toRect(chart),
      };
    });
    const charts = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ].map((element) => {
      const lines = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ];
      const areas = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-area"]'),
      ];
      const gaps = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-gap"]'),
      ];
      const endDots = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-end-dot"]'),
      ].map((dot) => {
        const core = dot.querySelector(
          '[data-slot="hero-sparkline-end-dot-core"]',
        );
        const box = core.getBoundingClientRect();
        return {
          series: Number(dot.getAttribute("data-end-series")),
          index: Number(dot.getAttribute("data-end-index")),
          value: Number(dot.getAttribute("data-end-value")),
          centerX: Number((box.left + box.width / 2).toFixed(2)),
          centerY: Number((box.top + box.height / 2).toFixed(2)),
          color: getComputedStyle(core).backgroundColor,
          animationName: getComputedStyle(core).animationName,
          width: Number(box.width.toFixed(2)),
        };
      });
      const drops = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-drop"]'),
      ].map((drop) => {
        const core = drop.querySelector(
          '[data-slot="hero-sparkline-drop-dot"]',
        );
        return {
          index: Number(drop.getAttribute("data-drop-index")),
          value: Number(drop.getAttribute("data-drop-value")),
          color: getComputedStyle(core).backgroundColor,
          animationName: getComputedStyle(core).animationName,
          animationDuration: getComputedStyle(core).animationDuration,
          animationIterationCount: getComputedStyle(core)
            .animationIterationCount,
        };
      });
      return {
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        linePaths: lines.map((line) => line.getAttribute("d") ?? ""),
        gapPaths: gaps.map((gap) => gap.getAttribute("d") ?? ""),
        rect: (() => {
          const box = element.getBoundingClientRect();
          return {
            left: Number(box.left.toFixed(2)),
            top: Number(box.top.toFixed(2)),
            right: Number(box.right.toFixed(2)),
            bottom: Number(box.bottom.toFixed(2)),
            width: Number(box.width.toFixed(2)),
            height: Number(box.height.toFixed(2)),
          };
        })(),
        lineCount: lines.length,
        lineColors: lines.map((line) => getComputedStyle(line).stroke),
        areaCount: areas.length,
        gapCount: gaps.length,
        endDots,
        drops,
      };
    });
    const readColor = (className) => {
      const probe = document.createElement("span");
      probe.className = className;
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    };
    const readVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const gridStyle = grid ? getComputedStyle(grid) : null;
    const statusStyle = statusLabel ? getComputedStyle(statusLabel) : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      theme: document.documentElement.dataset.theme ?? null,
      card: card
        ? (() => {
            const box = card.getBoundingClientRect();
            return {
              left: Number(box.left.toFixed(2)),
              top: Number(box.top.toFixed(2)),
              right: Number(box.right.toFixed(2)),
              bottom: Number(box.bottom.toFixed(2)),
              width: Number(box.width.toFixed(2)),
              height: Number(box.height.toFixed(2)),
              scrollWidth: card.scrollWidth,
              clientWidth: card.clientWidth,
            };
          })()
        : null,
      hero: hero
        ? (() => {
            const box = hero.getBoundingClientRect();
            return {
              width: Number(box.width.toFixed(2)),
              height: Number(box.height.toFixed(2)),
            };
          })()
        : null,
      grid: grid
        ? {
            ...(() => {
              const box = grid.getBoundingClientRect();
              return {
                left: Number(box.left.toFixed(2)),
                right: Number(box.right.toFixed(2)),
                width: Number(box.width.toFixed(2)),
              };
            })(),
            paddingLeft: parseFloat(gridStyle.paddingLeft),
            paddingRight: parseFloat(gridStyle.paddingRight),
            columnGap: parseFloat(gridStyle.columnGap) || 0,
          }
        : null,
      kpiSection: kpiSection
        ? (() => {
            const box = kpiSection.getBoundingClientRect();
            return {
              top: Number(box.top.toFixed(2)),
              bottom: Number(box.bottom.toFixed(2)),
            };
          })()
        : null,
      status: {
        verdict: statusLabel?.getAttribute("data-hero-verdict") ?? null,
        text: statusLabel?.textContent ?? null,
        fontSize: statusStyle ? parseFloat(statusStyle.fontSize) : null,
        fontWeight: statusStyle?.fontWeight ?? null,
        background: statusStyle?.backgroundColor ?? null,
        color: statusStyle?.color ?? null,
        borderColor: statusStyle?.borderColor ?? null,
        borderRadius: statusStyle?.borderRadius ?? null,
        iconCount: statusLabel?.querySelectorAll("svg").length ?? 0,
        kind:
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-headline-kind") ?? null,
        online: Number(
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-online") ?? NaN,
        ),
        abnormal: Number(
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-abnormal") ?? NaN,
        ),
        offline: Number(
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-offline") ?? NaN,
        ),
        total: Number(
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-total") ?? NaN,
        ),
        lowAvailability: Number(
          document
            .querySelector("[data-hero-headline]")
            ?.getAttribute("data-hero-low-availability") ?? NaN,
        ),
        badgeCount: document.querySelectorAll(
          "[data-hero-low-availability-badge]",
        ).length,
      },
      counts,
      breakdown: breakdown
        ? (() => {
            const box = breakdown.getBoundingClientRect();
            return {
              top: Number(box.top.toFixed(2)),
              bottom: Number(box.bottom.toFixed(2)),
              width: Number(box.width.toFixed(2)),
              containsBar: statusBar !== null && breakdown.contains(statusBar),
              containsCounts:
                breakdown.querySelectorAll("[data-hero-count]").length ===
                counts.length,
            };
          })()
        : null,
      statusBar: statusBar
        ? (() => {
            const box = statusBar.getBoundingClientRect();
            return {
              width: Number(box.width.toFixed(2)),
              height: Number(box.height.toFixed(2)),
              borderRadius: getComputedStyle(statusBar).borderRadius,
              aria: statusBar.getAttribute("aria-label"),
              segments,
            };
          })()
        : null,
      region: region
        ? (() => {
            const box = region.getBoundingClientRect();
            return {
              top: Number(box.top.toFixed(2)),
              bottom: Number(box.bottom.toFixed(2)),
              width: Number(box.width.toFixed(2)),
            };
          })()
        : null,
      regionTitle: regionTitle
        ? { top: Number(regionTitle.getBoundingClientRect().top.toFixed(2)) }
        : null,
      regionBar: regionBar
        ? (() => {
            const box = regionBar.getBoundingClientRect();
            return {
              top: Number(box.top.toFixed(2)),
              width: Number(box.width.toFixed(2)),
              height: Number(box.height.toFixed(2)),
              radius: getComputedStyle(regionBar).borderRadius,
            };
          })()
        : null,
      regionSegments,
      regionLabels,
      columns,
      charts,
      fillColors: {
        success: readColor("bg-success-fill"),
        warning: readColor("bg-warning-fill"),
        destructive: readColor("bg-destructive-fill"),
        primary: readColor("bg-primary"),
        muted: readColor("bg-muted"),
      },
      tokens: {
        success: readVar("--success"),
        warning: readVar("--warning"),
        destructive: readVar("--destructive"),
        mutedForeground: readVar("--muted-foreground"),
      },
      rampColors: [0.85, 0.65, 0.5, 0.38, 0.26, 0.18].map((opacity) => {
        const probe = document.createElement("span");
        probe.style.pointerEvents = "none";
        probe.style.backgroundColor = `color-mix(in oklab, var(--primary) ${opacity * 100}%, transparent)`;
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      }),
    };
  });
}

const VERDICT_EXPECT = {
  normal: "all-online",
  partial: "partial",
  offline: "all-offline",
  low: "all-online",
};

const VERDICT_TEXT = {
  normal: zh.publicStatus.hero.verdictAllOnline,
  partial: zh.publicStatus.hero.verdictPartial,
  offline: zh.publicStatus.hero.verdictAllOffline,
  low: zh.publicStatus.hero.verdictAllOnline,
};

const STATUS_TEXT = {
  online: zh.publicStatus.hero.regionStatusHealthy,
  partial: zh.publicStatus.hero.regionStatusPartial,
  offline: zh.publicStatus.hero.regionStatusOffline,
};

const FILL_BY_STATUS = {
  online: "success",
  partial: "warning",
  offline: "destructive",
};

function near(a, b, tolerance) {
  return Math.abs(a - b) <= tolerance;
}

function expectedCounts(stateName) {
  if (stateName === "normal" || stateName === "low") return [15, 0, 0];
  if (stateName === "offline") return [0, 0, 15];
  return [8, 2, 5];
}

function textWithCount(template, count) {
  return template.replace(/\{count\}/g, String(count));
}

function assertHero(label, stateName, metrics) {
  check(
    `${label}: 主题已应用`,
    metrics.theme === (label.includes("-light") ? "light" : "dark"),
    metrics.theme,
  );
  check(
    `${label}: 没有横向溢出`,
    metrics.scrollWidth <= metrics.viewport.width + 1 &&
      metrics.bodyScrollWidth <= metrics.viewport.width + 1,
    JSON.stringify({
      scrollWidth: metrics.scrollWidth,
      bodyScrollWidth: metrics.bodyScrollWidth,
      viewport: metrics.viewport.width,
    }),
  );

  // 主状态标签：淡色底 + 图标 + 13px semibold。
  check(
    `${label}: 主状态标签是 13px semibold + 图标 + 淡色底`,
    metrics.status.fontSize === 13 &&
      Number(metrics.status.fontWeight) >= 600 &&
      metrics.status.iconCount === 1 &&
      metrics.status.background !== "rgba(0, 0, 0, 0)" &&
      metrics.status.text === VERDICT_TEXT[stateName] &&
      metrics.status.verdict === VERDICT_EXPECT[stateName],
    JSON.stringify(metrics.status),
  );
  check(
    `${label}: 主状态标签与结论色一致`,
    metrics.status.color ===
      metrics.tokens[
        stateName === "normal" || stateName === "low"
          ? "success"
          : stateName === "offline"
            ? "destructive"
            : "warning"
      ],
    JSON.stringify({
      color: metrics.status.color,
      expected:
        metrics.tokens[
          stateName === "normal" || stateName === "low"
            ? "success"
            : stateName === "offline"
              ? "destructive"
              : "warning"
        ],
    }),
  );

  // 台数与分段比例条同组。
  const expected = expectedCounts(stateName);
  check(
    `${label}: 在线 / 降级 / 离线三个数字常驻且与筛选口径一致`,
    metrics.counts.length === 3 &&
      metrics.counts.map((item) => item.kind).join(",") ===
        "online,abnormal,offline" &&
      metrics.counts.map((item) => item.value).join(",") ===
        expected.join(",") &&
      metrics.counts.map((item) => item.numberFontWeight).every(
        (weight) => Number(weight) >= 600,
      ),
    JSON.stringify(metrics.counts),
  );
  check(
    `${label}: 比例条与数字在同一个分组，宽度按台数占比`,
    metrics.breakdown !== null &&
      metrics.breakdown.containsBar &&
      metrics.breakdown.containsCounts &&
      metrics.statusBar !== null &&
      metrics.statusBar.height === 6 &&
      Number(metrics.statusBar.borderRadius.replace("px", "")) >= 999 / 2,
    JSON.stringify({
      breakdown: metrics.breakdown,
      bar: metrics.statusBar,
    }),
  );
  if (metrics.statusBar) {
    const sum = metrics.statusBar.segments.reduce(
      (total, segment) => total + segment.width,
      0,
    );
    const proportional =
      metrics.statusBar.segments.length ===
        expected.filter((value) => value > 0).length &&
      metrics.statusBar.segments.every((segment) => {
        const share = sum > 0 ? segment.width / sum : 0;
        return near(share, segment.share, 0.02);
      });
    check(
      `${label}: 8 : 2 : 5 的比例条逐段命中台数占比`,
      proportional &&
        metrics.statusBar.segments.every(
          (segment) => segment.color !== "rgba(0, 0, 0, 0)",
        ),
      JSON.stringify(metrics.statusBar.segments),
    );
    check(
      `${label}: 比例条三段色 = 在线 / 降级 / 离线填充色`,
      metrics.statusBar.segments.every(
        (segment) =>
          segment.color ===
          metrics.fillColors[
            segment.kind === "online"
              ? "success"
              : segment.kind === "abnormal"
                ? "warning"
                : "destructive"
          ],
      ),
      JSON.stringify(
        metrics.statusBar.segments.map((segment) => [
          segment.kind,
          segment.color,
        ]),
      ),
    );
  }

  // 低可用率并入 24h 可用率副标。
  const uptimeColumn = metrics.columns.find((column) => column.kpi === "uptime");
  check(
    `${label}: 低可用率没有独立红色胶囊`,
    metrics.status.badgeCount === 0,
    String(metrics.status.badgeCount),
  );
  if (stateName === "low") {
    check(
      `${label}: 低可用率台数并入 24h 可用率卡副标`,
      uptimeColumn?.lowAvailability?.count === LOW_AVAILABILITY_COUNT &&
        uptimeColumn.lowAvailability.text ===
          textWithCount(
            zh.publicStatus.hero.lowAvailability,
            LOW_AVAILABILITY_COUNT,
          ) &&
        uptimeColumn.lowAvailability.color ===
          metrics.tokens.mutedForeground &&
        uptimeColumn.lowAvailability.background === "rgba(0, 0, 0, 0)" &&
        uptimeColumn.lowAvailability.border === "0px",
      JSON.stringify(uptimeColumn?.lowAvailability),
    );
  } else {
    check(
      `${label}: 其它状态没有低可用率副标`,
      metrics.columns.every((column) => column.lowAvailability === null),
      JSON.stringify(metrics.columns.map((column) => column.lowAvailability)),
    );
  }

  // KPI 排版。
  if (metrics.viewport.width >= 768) {
    const padding = metrics.grid
      ? Math.min(metrics.grid.paddingLeft, metrics.grid.paddingRight)
      : 0;
    check(
      `${label}: 四列左右内边距 24–32px`,
      padding >= 24 && padding <= 32,
      JSON.stringify(metrics.grid),
    );
  }
  // 全部离线时延迟 / 速率没有读数（—），本来就没有单位；只检查有单位的列。
  const units = metrics.columns
    .map((column) => column.unit)
    .filter((unit) => unit !== null);
  check(
    `${label}: 有读数的单位都是 11px 且与数字 baseline 对齐`,
    units.length >= 2 &&
      units.every(
        (unit) =>
          unit.fontSize === 11 &&
          unit.parentAlignItems === "baseline" &&
          unit.color === metrics.tokens.mutedForeground,
      ),
    JSON.stringify(units),
  );
  check(
    `${label}: 数字字重 700，单位中心低于数字中心（不是垂直居中）`,
    metrics.columns.every((column) => Number(column.value?.fontWeight) >= 700) &&
      metrics.columns
        .filter((column) => column.value && column.unit)
        .every(
          (column) => column.unit.centerY > column.value.centerY + 0.5,
        ),
    JSON.stringify(
      metrics.columns.map((column) => ({
        kpi: column.kpi,
        valueWeight: column.value?.fontWeight,
        valueY: column.value?.centerY,
        unitY: column.unit?.centerY,
      })),
    ),
  );
  if (metrics.viewport.width >= 768) {
    check(
      `${label}: 四列竖分隔线保留（第 2–4 列左缘 1px）`,
      metrics.columns.every((column, index) =>
        index === 0
          ? column.divider.content === "none"
          : column.divider.content !== "none" &&
            near(column.divider.width, 1, 0.01) &&
            column.divider.backgroundColor !== "rgba(0, 0, 0, 0)",
      ),
      JSON.stringify(metrics.columns.map((column) => column.divider)),
    );
  }
  check(
    `${label}: 标签使用 muted-foreground`,
    metrics.columns.every(
      (column) => column.label?.color === metrics.tokens.mutedForeground,
    ),
    JSON.stringify(metrics.columns.map((column) => column.label?.color)),
  );

  // 四张迷你图：统一高度 / 基线。
  check(
    `${label}: 四张迷你图高度一致`,
    metrics.charts.length === 4 &&
      new Set(metrics.charts.map((chart) => chart.rect.height)).size === 1 &&
      metrics.charts.every((chart) =>
        metrics.viewport.width >= 768
          ? near(chart.rect.height, 24, 0.5)
          : near(chart.rect.height, 20, 0.5),
      ),
    JSON.stringify(metrics.charts.map((chart) => chart.rect)),
  );
  if (metrics.viewport.width >= 768) {
    const tops = metrics.charts.map((chart) => chart.rect.top);
    const bottoms = metrics.charts.map((chart) => chart.rect.bottom);
    check(
      `${label}: 1440/宽屏四张图共享同一条基线`,
      Math.max(...tops) - Math.min(...tops) <= 1 &&
        Math.max(...bottoms) - Math.min(...bottoms) <= 1,
      JSON.stringify({ tops, bottoms }),
    );
  }

  // 可用率图：单线 + 面积渐变；dip 只留圆点。
  const uptimeChart = metrics.charts.find((chart) => chart.kind === "uptime");
  check(
    `${label}: 24h 可用率是单线 + 面积渐变，没有第二条折线`,
    uptimeChart?.state === "ready" &&
      uptimeChart.lineCount === 1 &&
      uptimeChart.areaCount === 1,
    JSON.stringify({
      state: uptimeChart?.state,
      lines: uptimeChart?.lineCount,
      areas: uptimeChart?.areaCount,
    }),
  );

  // 当前值圆点：只落在最后一个采样点，静态、无动画。
  const expectedEndDots = {
    latency: stateName === "offline" ? 0 : 1,
    uptime: 1,
    rate: stateName === "offline" ? 0 : 2,
    traffic: stateName === "offline" ? 0 : 1,
  };
  check(
    `${label}: 最后一个采样点有当前值圆点`,
    metrics.charts.every((chart) => {
      const expectedDots = expectedEndDots[chart.kind];
      if (chart.state === "empty") return chart.endDots.length === 0;
      return (
        chart.endDots.length === expectedDots &&
        chart.endDots.every(
          (dot) =>
            dot.color !== "rgba(0, 0, 0, 0)" &&
            dot.animationName === "none" &&
            near(dot.centerX, chart.rect.right, 2.5),
        )
      );
    }) && metrics.charts.filter((chart) => chart.state === "ready").length >= 1,
    JSON.stringify(
      metrics.charts.map((chart) => ({
        kind: chart.kind,
        state: chart.state,
        endDots: chart.endDots,
      })),
    ),
  );
  check(
    `${label}: 折线仍是单调三次平滑（只有 M / C，没有 L 台阶）`,
    metrics.charts
      .filter((chart) => chart.state === "ready")
      .every(
        (chart) =>
          chart.linePaths.length > 0 &&
          chart.linePaths.every(
            (path) => /C/.test(path) && !/[LQTSA]/.test(path),
          ),
      ),
    JSON.stringify(
      metrics.charts.map((chart) => [chart.kind, chart.linePaths]),
    ),
  );
  check(
    `${label}: 无数据缺口贴底补线，不伪造采样`,
    metrics.charts.every((chart) => {
      if (chart.state === "empty") return true;
      if (chart.kind === "latency" || chart.kind === "rate") {
        return (
          chart.gapPaths.length === 1 &&
          chart.gapPaths[0].includes("23.00")
        );
      }
      return chart.gapPaths.length === 0;
    }),
    JSON.stringify(
      metrics.charts.map((chart) => ({
        kind: chart.kind,
        gaps: chart.gapPaths,
      })),
    ),
  );
  check(
    `${label}: 当前值圆点位于最后一个采样点`,
    metrics.charts.every((chart) => {
      if (chart.state === "empty") return true;
      const lastIndex = chart.kind === "uptime" ? 23 : 11;
      return chart.endDots.every((dot) => dot.index === lastIndex);
    }),
    JSON.stringify(
      metrics.charts.map((chart) => ({
        kind: chart.kind,
        indexes: chart.endDots.map((dot) => dot.index),
      })),
    ),
  );
  if (stateName === "partial") {
    const latencyChart = metrics.charts.find(
      (chart) => chart.kind === "latency",
    );
    check(
      `${label}: 延迟 dip 只保留圆点，不画第二条折线`,
      latencyChart?.drops.length === 1 &&
        latencyChart.lineCount === 1 &&
        uptimeChart?.drops.length === 1,
      JSON.stringify({
        latency: latencyChart?.drops,
        latencyLines: latencyChart?.lineCount,
        uptime: uptimeChart?.drops,
      }),
    );
  } else {
    check(
      `${label}: 平稳数据没有 dip 圆点`,
      metrics.charts.every((chart) => chart.drops.length === 0),
      JSON.stringify(
        metrics.charts.map((chart) => [chart.kind, chart.drops.length]),
      ),
    );
  }

  // 地区分布。
  // 15 台节点落在 5 个大洲，四种状态的地区结构相同。
  const expectedSegments = 5;
  check(
    `${label}: 地区条与图例一一对应`,
    metrics.regionSegments.length === expectedSegments &&
      metrics.regionLabels.length === expectedSegments &&
      metrics.regionBar !== null &&
      near(metrics.regionBar.height, REGION_SEGMENT_HEIGHT, 0.5) &&
      Number.parseFloat(metrics.regionBar.radius) > 0,
    JSON.stringify({
      segments: metrics.regionSegments.length,
      labels: metrics.regionLabels.length,
      bar: metrics.regionBar,
    }),
  );
  check(
    `${label}: 图例色块与条复用同一组品牌色阶（同 opacity）`,
    metrics.regionLabels.every((label) => {
      const segment = metrics.regionSegments.find(
        (item) => item.continent === label.continent,
      );
      return (
        segment !== undefined &&
        label.swatchColor === segment.color &&
        label.ramp === segment.ramp &&
        label.swatchColor !== "rgba(0, 0, 0, 0)" &&
        near(label.swatchWidth, 8, 0.5)
      );
    }) &&
      metrics.regionSegments.every((segment) =>
        metrics.rampColors.includes(segment.color),
      ),
    JSON.stringify({
      labels: metrics.regionLabels.map((label) => [
        label.continent,
        label.swatchColor,
        label.ramp,
      ]),
      segments: metrics.regionSegments.map((segment) => [
        segment.continent,
        segment.color,
        segment.ramp,
      ]),
    }),
  );
  check(
    `${label}: 健康状态由独立的 6px 状态点 + title 承担`,
    metrics.regionLabels.every((label) => {
      const expectedFill =
        metrics.fillColors[FILL_BY_STATUS[label.status]];
      return (
        label.statusDotColor === expectedFill &&
        near(label.statusDotWidth, 6, 0.6) &&
        label.title.includes(STATUS_TEXT[label.status]) &&
        label.text.includes(`${label.online}/${label.total}`) &&
        label.aria.includes(STATUS_TEXT[label.status])
      );
    }),
    JSON.stringify(
      metrics.regionLabels.map((label) => ({
        status: label.status,
        dot: label.statusDotColor,
        width: label.statusDotWidth,
        title: label.title,
      })),
    ),
  );
  check(
    `${label}: 地区条段间保留 1px 缝`,
    metrics.regionSegments.every(
      (segment, index) =>
        (index === metrics.regionSegments.length - 1
          ? segment.borderRightWidth === 0
          : near(segment.borderRightWidth, REGION_SEGMENT_GAP, 0.01)),
    ),
    JSON.stringify(
      metrics.regionSegments.map((segment) => segment.borderRightWidth),
    ),
  );
  if (metrics.kpiSection && metrics.regionTitle) {
    const gap = metrics.regionTitle.top - metrics.kpiSection.bottom;
    check(
      `${label}: 地区分布与上方图表间距 16–20px`,
      gap >= 15.5 && gap <= 20.5,
      JSON.stringify({ gap, region: metrics.region, kpi: metrics.kpiSection }),
    );
  }

  // 流量副标在今日数字右侧同一行；390 允许整组换行但不拆散。
  const traffic = metrics.columns.find((column) => column.kpi === "traffic");
  check(
    `${label}: 累计 / 较本月日均在今日数字右侧同一行`,
    traffic?.inlineSub !== null &&
      traffic.inlineSub.insideValueRow &&
      traffic.inlineSub.fontSize === 11 &&
      traffic.inlineSub.color === metrics.tokens.mutedForeground &&
      traffic.inlineSub.text.includes(zh.publicStatus.hero.trafficTotal) &&
      (traffic.inlineSub.text.includes("较本月日均") ||
        traffic.inlineSub.text.includes("与本月日均持平")) &&
      traffic.inlineSub.text.includes(formatByteValue(TRAFFIC_MONTH)) &&
      traffic.subrow === null,
    JSON.stringify(traffic),
  );
  if (metrics.viewport.width >= 768) {
    check(
      `${label}: 流量副标与数字同一水平线`,
      traffic.inlineSub.left >= traffic.value.right - 1 &&
        traffic.inlineSub.top < traffic.value.bottom &&
        traffic.inlineSub.bottom > traffic.value.top,
      JSON.stringify({
        value: traffic.value,
        inlineSub: traffic.inlineSub,
      }),
    );
  } else {
    check(
      `${label}: 390 流量副标允许换行但不拆散`,
      traffic.subvalue.whiteSpace === "nowrap" &&
        traffic.delta.whiteSpace === "nowrap" &&
        traffic.inlineSub.width <= traffic.valueRow.width + 1,
      JSON.stringify({
        subvalue: traffic.subvalue,
        delta: traffic.delta,
        row: traffic.valueRow,
      }),
    );
  }
}

async function runState(browser, base, { stateName, width, height, theme }) {
  const label = `hero-${stateName}-${width}-${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    state: stateName,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertHero(label, stateName, metrics);
  check(
    `${label}: 没有控制台错误`,
    consoleErrors.length === 0,
    JSON.stringify(consoleErrors),
  );
  await capture(page.locator("[data-hero-card]"), label);
  if (stateName === "partial") {
    await capture(page.locator("[data-slot='hero-region-distribution']"), `${label}-region`);
    if (width === 1440) {
      await capture(page, `${label}-page`, { fullPage: true });
    }
  }
  await context.close();
}

async function runEnglish(browser, base) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    const label = `hero-normal-${width}-light-en`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width,
      height,
      theme: "light",
      state: "normal",
      locale: "en",
    });
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    const traffic = metrics.columns.find((column) => column.kpi === "traffic");
    check(
      `${label}: English layout has no overflow`,
      metrics.scrollWidth <= metrics.viewport.width + 1 &&
        metrics.bodyScrollWidth <= metrics.viewport.width + 1,
      JSON.stringify({
        scrollWidth: metrics.scrollWidth,
        viewport: metrics.viewport.width,
      }),
    );
    check(
      `${label}: English status / traffic copy fits the card`,
      metrics.status.text === "All normal" &&
        traffic?.inlineSub !== null &&
        traffic.inlineSub.insideValueRow &&
        traffic.inlineSub.text.includes("Total") &&
        traffic.inlineSub.text.includes("below the monthly daily average") &&
        (width < 768
          ? true
          : traffic.inlineSub.left >= traffic.value.right - 1),
      JSON.stringify({
        status: metrics.status.text,
        traffic: traffic?.inlineSub,
        value: traffic?.value,
      }),
    );
    check(
      `${label}: English has no console errors`,
      consoleErrors.length === 0,
      JSON.stringify(consoleErrors),
    );
    await capture(page.locator("[data-hero-card]"), label);
    await context.close();
  }
}

async function runReducedMotion(browser, base) {
  const label = "hero-partial-1440-dark-reduced-motion";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    state: "partial",
    reducedMotion: "reduce",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  check(
    `${label}: reduced-motion 下当前值 / dip 圆点都不闪`,
    metrics.charts.every(
      (chart) =>
        chart.endDots.every((dot) => dot.animationName === "none") &&
        chart.drops.every((dot) => dot.animationName === "none"),
    ),
    JSON.stringify(
      metrics.charts.map((chart) => ({
        kind: chart.kind,
        end: chart.endDots.map((dot) => dot.animationName),
        drops: chart.drops.map((dot) => [
          dot.animationName,
          dot.animationIterationCount,
        ]),
      })),
    ),
  );
  check(
    `${label}: 没有控制台错误`,
    consoleErrors.length === 0,
    JSON.stringify(consoleErrors),
  );
  await capture(page.locator("[data-hero-card]"), label);
  await context.close();
}

const distSnapshot = await snapshotDist();
const { server, port } = await startStaticServer(distSnapshot);
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
});

try {
  for (const stateName of ["normal", "partial", "offline", "low"]) {
    for (const theme of ["light", "dark"]) {
      for (const [width, height] of [
        [1440, 900],
        [390, 844],
      ]) {
        await runState(browser, BASE, { stateName, width, height, theme });
      }
    }
  }
  await runEnglish(browser, BASE);
  await runReducedMotion(browser, BASE);
} finally {
  await browser.close();
  server.close();
  rmSync(distSnapshot, { recursive: true, force: true });
}

function summarize(metrics) {
  return {
    viewport: metrics.viewport,
    scrollWidth: metrics.scrollWidth,
    status: metrics.status,
    counts: metrics.counts,
    statusBar: metrics.statusBar,
    grid: metrics.grid,
    units: metrics.columns.map((column) => ({
      kpi: column.kpi,
      value: column.value && {
        fontSize: column.value.fontSize,
        fontWeight: column.value.fontWeight,
        centerY: column.value.centerY,
      },
      unit: column.unit && {
        fontSize: column.unit.fontSize,
        centerY: column.unit.centerY,
        parentAlignItems: column.unit.parentAlignItems,
      },
    })),
    charts: metrics.charts.map((chart) => ({
      kind: chart.kind,
      state: chart.state,
      height: chart.rect.height,
      top: chart.rect.top,
      endDots: chart.endDots.map((dot) => ({
        index: dot.index,
        animationName: dot.animationName,
      })),
      drops: chart.drops.length,
      gapPaths: chart.gapPaths.length,
    })),
    regionGap:
      metrics.regionTitle && metrics.kpiSection
        ? Number(
            (
              metrics.regionTitle.top - metrics.kpiSection.bottom
            ).toFixed(2),
          )
        : null,
    regionSegments: metrics.regionSegments,
    regionLabels: metrics.regionLabels,
    traffic: (() => {
      const column = metrics.columns.find((item) => item.kpi === "traffic");
      return column
        ? {
            value: column.value,
            inlineSub: column.inlineSub,
            subvalue: column.subvalue,
            delta: column.delta,
          }
        : null;
    })(),
    lowAvailability:
      metrics.columns.find((column) => column.kpi === "uptime")
        ?.lowAvailability ?? null,
  };
}

const readings = Object.fromEntries(
  [
    "hero-normal-1440-light",
    "hero-partial-1440-dark",
    "hero-offline-1440-dark",
    "hero-low-1440-dark",
    "hero-partial-390-light",
    "hero-offline-390-light",
    "hero-low-390-light",
    "hero-partial-1440-dark-reduced-motion",
  ]
    .filter((label) => report.metrics[label])
    .map((label) => [label, summarize(report.metrics[label])]),
);
writeFileSync(
  resolve(OUT, "report.json"),
  JSON.stringify(
    {
      generatedAt: report.generatedAt,
      ok: report.errors.length === 0,
      passed: report.checks.filter((item) => item.ok).length,
      failed: report.checks.filter((item) => !item.ok).length,
      shots: report.shots.length,
      readings,
    },
    null,
    2,
  ),
);

const passed = report.checks.filter((item) => item.ok).length;
const failed = report.checks.filter((item) => !item.ok);
console.log(
  JSON.stringify(
    {
      ok: failed.length === 0,
      passed,
      failed: failed.length,
      shots: report.shots.length,
      output: OUT,
      errors: report.errors.slice(0, 20),
    },
    null,
    2,
  ),
);
if (failed.length > 0) {
  for (const item of failed.slice(0, 20)) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
}
