// 探针页 Hero 的主状态 / 台数 / KPI 排版 / 迷你图 / 地区分布截图验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-hero-kpi.mjs
//
// 覆盖（每种状态 × 1440/390 × 亮/暗；另加 1440 暗 / 390 亮的 edge 场景）：
// - 主状态标签：淡色底 + 图标 + 13px semibold 文案；在线 / 降级 / 离线是
//   同一组里的三个台数（点 + 数字 + 标签）；所有者要求删除的绿 / 黄 / 红
//   比例条不再出现在 DOM / 样式里；
// - 状态行三组元素（胶囊 / 计数 / 最高负载）共用一条垂直中线，宽屏中心 y
//   差 ≤1px；390 三组放不下时 badge 换行并水平居中（保留节点名），此时断言
//   胶囊与计数同中心、badge 自身水平居中；
// - 「N 台可用率偏低」与「累计 · delta」都在主数值**右侧同一行**（11px
//   muted、items-baseline、truncate + title），不再占第二行；
// - **同一容器同一 padding**：状态胶囊 / 四列 / 地区标题 / 地区条左缘同 x；
//   地区条右端与最右列迷你图右端同 x；竖分隔线仍在列间；
// - 卡片与地球同高：≥lg 卡片 bottom = 地球 bottom（≤1px）、高度 240px，
//   工具栏 top = 卡片 bottom + 16px（±1）；地区分布行用 mt-auto 贴到卡片底部；
// - 四张迷你图统一高度 / 基线（1440 28px、390 20px）；延迟 / 速率 / 流量按
//   min–max 缩放（不贴底、非 0 起点），速率两条线共用一组 min–max；可用率
//   固定 0–100% 且为阶梯线，保留面积渐变与 dip 圆点；四张图末端有数据就画圆点；
// - 前导 / 尾部空数据不画；内部缺口用 muted 虚线连接两侧读数，不画实线贴底；
//   ↓ / ↑ 速率箭头与蓝 / 灰两条线同色，没有图例；
// - 地区图例每项只有中性色块 + `亚洲 10/13`，没有孤立状态点；只有该洲有
//   离线 / 降级时追加 `2 离线`（destructive）/ `1 降级`（warning）小字；
// - 「地区分布」行末是 `?` 说明入口（原地球右下角按钮），tooltip 保留手势
//   与图例；地球球框里不再有悬浮按钮；
// - 四种状态（正常 / 部分异常 / 全部离线 / 低可用率）、亮暗、390 无溢出；
// - reduced-motion 下当前值圆点 / dip 圆点都没有动画。
// 2026-12 修正版（42px 迷你图 / 球高 85% / 单地区行）见
// `shots-globe-refine.mjs`；本脚本保留上一版几何契约，作为历史证据。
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
  continentGroups,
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
 * 5 离线，让三种台数正好是需求里的 8 : 2 : 5。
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
  // 只用于「前导 / 尾部空数据不画」的几何断言，不参与四种状态的截图矩阵。
  edge: NODES.map(() => "online"),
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
      // partial：内部缺口（第 8/9 个采样）验证虚线。
      stateName === "partial" && (index === 7 || index === 8)
        ? null
        : // edge：前导两个 + 尾部两个缺口，两个方向都验证「不画」。
          stateName === "edge" && (index < 2 || index > 9)
          ? null
          : 10_800_000 + Math.sin(index) * 900_000,
    ),
    rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
      3_100_000 + Math.cos(index) * 280_000,
    ),
    // partial 的前两个点没有采样（前导缺口），4/5 是内部缺口；
    // edge 的尾部两个点没有采样（尾部缺口）。
    latency_ms: BASE_LATENCY.map((value, index) => {
      if (stateName === "partial" && (index < 2 || index === 4 || index === 5)) {
        return null;
      }
      if (stateName === "edge" && (index < 2 || index > 9)) return null;
      return stateName === "partial" && index === 9 ? 18 : value;
    }),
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
    const kpiSection = document.querySelector('[data-slot="hero-kpi-section"]');
    const statusLabel = document.querySelector('[data-slot="hero-status-label"]');
    const headlineRow = document.querySelector('[data-slot="hero-headline-row"]');
    const headlineCounts = document.querySelector(
      '[data-slot="hero-headline-counts"]',
    );
    const busiestBadge = document.querySelector(
      '[data-slot="hero-busiest-badge"]',
    );
    const busiestHint = document.querySelector(
      '[data-slot="hero-busiest-hint"]',
    );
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
        centerX: Number((box.left + box.width / 2).toFixed(2)),
        centerY: Number((box.top + box.height / 2).toFixed(2)),
      };
    };
    const counts = [...document.querySelectorAll("[data-hero-count]")].map(
      (element) => {
        const number = element.querySelector("[data-hero-count-number]");
        const label = element.querySelector("[data-hero-count-label]");
        return {
          kind: element.getAttribute("data-hero-count"),
          value: Number(element.getAttribute("data-hero-count-value")),
          text: element.textContent,
          numberFontWeight: number
            ? getComputedStyle(number).fontWeight
            : null,
          labelColor: label ? getComputedStyle(label).color : null,
        };
      },
    );
    const region = document.querySelector(
      '[data-slot="hero-region-distribution"]',
    );
    const regionHeader = document.querySelector("[data-region-header]");
    const regionTitle = document.querySelector("[data-region-title]");
    const regionBar = document.querySelector("[data-region-bar]");
    const regionHint = document.querySelector('[data-slot="hero-region-hint"]');
    const globeStage = document.querySelector('[data-slot="hero-globe-stage"]');
    const globeFrame = document.querySelector('[data-slot="hero-globe-frame"]');
    const toolbar = document.querySelector('[data-slot="status-toolbar"]');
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
      const count = element.querySelector("[data-region-label-count]");
      const offline = element.querySelector("[data-region-label-offline]");
      const degraded = element.querySelector("[data-region-label-degraded]");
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
        swatchWidth: swatch ? toRect(swatch).width : null,
        statusDotCount: element.querySelectorAll(
          "[data-region-label-status]",
        ).length,
        offlineText: offline?.textContent ?? null,
        offlineColor: offline ? getComputedStyle(offline).color : null,
        degradedText: degraded?.textContent ?? null,
        degradedColor: degraded ? getComputedStyle(degraded).color : null,
        countText: count?.textContent ?? null,
        whiteSpace: getComputedStyle(element).whiteSpace,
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
      const inlineSub = column.querySelector(
        '[data-slot="hero-kpi-inline-sub"]',
      );
      const subvalue = column.querySelector('[data-slot="hero-kpi-subvalue"]');
      const delta = column.querySelector('[data-slot="hero-traffic-delta"]');
      const deltaArrow = column.querySelector(
        '[data-slot="hero-traffic-delta-arrow"]',
      );
      const low = column.querySelector(
        '[data-slot="hero-kpi-low-availability"]',
      );
      const dividerStyle = getComputedStyle(column, "::before");
      return {
        kpi: column.getAttribute("data-kpi"),
        rect: toRect(column),
        label: label
          ? {
              ...toRect(label),
              color: getComputedStyle(label).color,
              fontSize: parseFloat(getComputedStyle(label).fontSize),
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
        valueRow: toRect(valueRow),
        inlineSub: inlineSub
          ? {
              ...toRect(inlineSub),
              text: inlineSub.textContent,
              title: inlineSub.getAttribute("title"),
            }
          : null,
        subvalue: subvalue
          ? {
              ...toRect(subvalue),
              text: subvalue.textContent,
              whiteSpace: getComputedStyle(subvalue).whiteSpace,
            }
          : null,
        delta: delta
          ? {
              ...toRect(delta),
              text: delta.textContent,
              tone: delta.getAttribute("data-traffic-delta-tone"),
              direction: deltaArrow
                ? deltaArrow.getAttribute("data-traffic-delta-direction")
                : null,
              arrowColor: deltaArrow
                ? getComputedStyle(deltaArrow).color
                : null,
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
              title: low.getAttribute("title"),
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
        return {
          series: Number(dot.getAttribute("data-end-series")),
          index: Number(dot.getAttribute("data-end-index")),
          value: Number(dot.getAttribute("data-end-value")),
          ...toRect(core),
          color: getComputedStyle(core).backgroundColor,
          animationName: getComputedStyle(core).animationName,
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
          animationIterationCount: getComputedStyle(core)
            .animationIterationCount,
        };
      });
      const gap = gaps[0] ?? null;
      const samplePath = (path) => {
        if (!path) return null;
        const total = path.getTotalLength();
        const points = [];
        for (let index = 0; index <= 20; index += 1) {
          const point = path.getPointAtLength((total * index) / 20);
          points.push({ x: point.x, y: point.y });
        }
        return {
          startX: Number(points[0].x.toFixed(2)),
          endX: Number(points[points.length - 1].x.toFixed(2)),
          minY: Number(Math.min(...points.map((point) => point.y)).toFixed(2)),
          maxY: Number(Math.max(...points.map((point) => point.y)).toFixed(2)),
        };
      };
      return {
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        linePaths: lines.map((line) => line.getAttribute("d") ?? ""),
        gapPaths: gaps.map((item) => item.getAttribute("d") ?? ""),
        gapDashArray: gap ? getComputedStyle(gap).strokeDasharray : null,
        gapStroke: gap ? getComputedStyle(gap).stroke : null,
        rect: toRect(element),
        lineCount: lines.length,
        lineColors: lines.map((line) => getComputedStyle(line).stroke),
        areaCount: areas.length,
        gapCount: gaps.length,
        lineSamples: samplePath(lines[0] ?? null),
        gapSamples: samplePath(gap),
        endDots,
        drops,
      };
    });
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
    const statusStyle = statusLabel ? getComputedStyle(statusLabel) : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      // 卡内副行只应有「发行版 · 虚拟化 · 架构」；延迟不许再出现。
      serverCardTexts: [
        ...document.querySelectorAll('[data-slot="status-server-grid"] > a'),
      ].map(
        (element) => element.textContent?.replace(/\s+/g, " ").trim() ?? "",
      ),
      theme: document.documentElement.dataset.theme ?? null,
      card: toRect(card),
      cardPaddingBottom: card
        ? parseFloat(getComputedStyle(card).paddingBottom)
        : null,
      hero: hero ? toRect(hero) : null,
      kpiSection: kpiSection ? toRect(kpiSection) : null,
      globeStage: globeStage ? toRect(globeStage) : null,
      globeFrame: globeFrame ? toRect(globeFrame) : null,
      toolbar: toolbar ? toRect(toolbar) : null,
      statusLabelLeft: statusLabel ? toRect(statusLabel).left : null,
      rateArrows: [
        ...document.querySelectorAll('[data-slot="hero-rate-arrow"]'),
      ].map((element) => getComputedStyle(element).color),
      status: {
        verdict: statusLabel?.getAttribute("data-hero-verdict") ?? null,
        text: statusLabel?.textContent ?? null,
        fontSize: statusStyle ? parseFloat(statusStyle.fontSize) : null,
        fontWeight: statusStyle?.fontWeight ?? null,
        background: statusStyle?.backgroundColor ?? null,
        color: statusStyle?.color ?? null,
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
      headlineGroups: {
        row: toRect(headlineRow),
        status: toRect(statusLabel),
        counts: toRect(headlineCounts),
        busiest: toRect(busiestBadge ?? busiestHint),
        rightmost: busiestBadge ? "badge" : "hint",
      },
      region: region ? toRect(region) : null,
      regionHeader: toRect(regionHeader),
      regionTitle: toRect(regionTitle),
      regionBar: regionBar
        ? {
            ...toRect(regionBar),
            radius: getComputedStyle(regionBar).borderRadius,
          }
        : null,
      regionHint: regionHint
        ? {
            ...toRect(regionHint),
            aria: regionHint.getAttribute("aria-label"),
            insideRegionHeader:
              regionHeader !== null && regionHeader.contains(regionHint),
            insideGlobeFrame:
              globeFrame !== null && globeFrame.contains(regionHint),
            placement: regionHint.getAttribute("data-globe-hint-placement"),
          }
        : null,
      regionSegments,
      regionLabels,
      columns,
      charts,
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
  edge: "all-online",
};

const VERDICT_TEXT = {
  normal: zh.publicStatus.hero.verdictAllOnline,
  partial: zh.publicStatus.hero.verdictPartial,
  offline: zh.publicStatus.hero.verdictAllOffline,
  low: zh.publicStatus.hero.verdictAllOnline,
  edge: zh.publicStatus.hero.verdictAllOnline,
};

const STATUS_TEXT = {
  online: zh.publicStatus.hero.regionStatusHealthy,
  partial: zh.publicStatus.hero.regionStatusPartial,
  offline: zh.publicStatus.hero.regionStatusOffline,
};

function near(a, b, tolerance) {
  return Math.abs(a - b) <= tolerance;
}

function expectedCounts(stateName) {
  if (
    stateName === "normal" ||
    stateName === "low" ||
    stateName === "edge"
  ) {
    return [15, 0, 0];
  }
  if (stateName === "offline") return [0, 0, 15];
  return [8, 2, 5];
}

/** 每张图的「末尾是否有数据」→ 末尾圆点数量；速率上下行各一个。 */
const EXPECTED_END_DOTS = {
  normal: { latency: 1, uptime: 1, rate: 2, traffic: 1 },
  low: { latency: 1, uptime: 1, rate: 2, traffic: 1 },
  partial: { latency: 1, uptime: 1, rate: 2, traffic: 1 },
  offline: { latency: 0, uptime: 1, rate: 0, traffic: 0 },
  // edge 的延迟 / 下行速率末尾是缺口：不画圆点，不伪造「现在」。
  edge: { latency: 0, uptime: 1, rate: 1, traffic: 1 },
};

function textWithCount(template, count) {
  return template.replace(/\{count\}/g, String(count));
}

function assertHero(label, stateName, metrics) {
  const wide = metrics.viewport.width >= 768;
  const desktop = metrics.viewport.width >= 1024;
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
        stateName === "normal" || stateName === "low" || stateName === "edge"
          ? "success"
          : stateName === "offline"
            ? "destructive"
            : "warning"
      ],
    JSON.stringify({
      color: metrics.status.color,
      expected:
        metrics.tokens[
          stateName === "normal" || stateName === "low" || stateName === "edge"
            ? "success"
            : stateName === "offline"
              ? "destructive"
              : "warning"
        ],
    }),
  );

  // 台数。
  const expected = expectedCounts(stateName);
  check(
    `${label}: 在线 / 降级 / 离线三个数字常驻且与筛选口径一致`,
    metrics.counts.length === 3 &&
      metrics.counts.map((item) => item.kind).join(",") ===
        "online,abnormal,offline" &&
      metrics.counts.map((item) => item.value).join(",") ===
        expected.join(",") &&
      metrics.counts.every(
        (item) => Number(item.numberFontWeight) >= 600,
      ),
    JSON.stringify(metrics.counts),
  );
  // 三组元素（状态胶囊 / 三个计数 / 最高负载）共用一条垂直中线。
  const groups = metrics.headlineGroups;
  const groupCenters = [
    groups.status?.centerY,
    groups.counts?.centerY,
    groups.busiest?.centerY,
  ];
  const centersValid = groupCenters.every((value) =>
    Number.isFinite(value),
  );
  if (wide) {
    check(
      `${label}: 状态胶囊 / 计数 / 最高负载三组中心 y 差 ≤1px`,
      centersValid &&
        Math.max(...groupCenters) - Math.min(...groupCenters) <= 1,
      JSON.stringify({
        centers: groupCenters,
        groups,
      }),
    );
  } else {
    // 390 整行仍会换行（badge 落到第二行居中）；给出读数并保证胶囊与
    // 计数这两个同排元素共用中线。
    check(
      `${label}: 390 状态胶囊与计数中心 y 差 ≤1px；最高负载换行后水平居中`,
      Number.isFinite(groups.status?.centerY) &&
        Number.isFinite(groups.counts?.centerY) &&
        near(groups.status.centerY, groups.counts.centerY, 1) &&
        Number.isFinite(groups.busiest?.centerX) &&
        Number.isFinite(groups.row?.centerX) &&
        near(groups.busiest.centerX, groups.row.centerX, 1),
      JSON.stringify({ centers: groupCenters, groups }),
    );
  }

  // ---- 左 / 右边缘对齐 -------------------------------------------------
  const columnLeft = metrics.columns[0].rect.left;
  const columnRight = metrics.columns[metrics.columns.length - 1].rect.right;
  const lastChart = metrics.columns[metrics.columns.length - 1].chart;
  const contentRight = lastChart.right;
  check(
    `${label}: 状态胶囊 / 四列 / 地区标题 / 地区条共用同一条左缘`,
    typeof metrics.statusLabelLeft === "number" &&
      metrics.regionTitle !== null &&
      metrics.regionBar !== null &&
      near(metrics.statusLabelLeft, columnLeft, 1) &&
      near(metrics.regionTitle.left, columnLeft, 1) &&
      near(metrics.regionBar.left, columnLeft, 1),
    JSON.stringify({
      columnLeft,
      statusLabel: metrics.statusLabelLeft,
      regionTitle: metrics.regionTitle?.left ?? null,
      regionBar: metrics.regionBar?.left ?? null,
    }),
  );
  check(
    `${label}: 地区条右端与最右列迷你图右端对齐`,
    metrics.regionBar !== null &&
      near(metrics.regionBar.right, contentRight, 0.75),
    JSON.stringify({
      contentRight,
      lastChart: lastChart.right,
      regionBar: metrics.regionBar,
    }),
  );
  check(
    `${label}: 卡片内边距 16px（1440 右侧 48px 让给地球），四列严格落在内容盒里`,
    near(columnLeft - metrics.card.left, 16, 1) &&
      near(
        metrics.card.right - contentRight,
        desktop ? 48 : 16,
        1,
      ) &&
      near(columnRight, contentRight, 0.5),
    JSON.stringify({
      card: metrics.card,
      columnLeft,
      columnRight,
      contentRight,
    }),
  );
  if (wide) {
    check(
      `${label}: 四列宽度一致（最后一列略宽）且竖分隔线仍在列间`,
      metrics.columns.every(
        (column, index) =>
          index === 0
            ? column.divider.content === "none"
            : column.divider.content !== "none" &&
              near(column.divider.width, 1, 0.01) &&
              column.divider.backgroundColor !== "rgba(0, 0, 0, 0)",
      ) &&
        metrics.columns.slice(0, 3).every((column) =>
          near(column.rect.width, metrics.columns[0].rect.width, 0.5),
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
  // 有效读数的单位仍是 11px、与数字 baseline 对齐。
  const units = metrics.columns
    .map((column) => column.unit)
    .filter((unit) => unit !== null);
  if (units.length > 0) {
    check(
      `${label}: 有读数的单位都是 11px 且与数字 baseline 对齐`,
      units.every(
        (unit) =>
          unit.fontSize === 11 &&
          unit.parentAlignItems === "baseline" &&
          unit.color === metrics.tokens.mutedForeground,
      ),
      JSON.stringify(units),
    );
  }

  // ---- 列内信息位置（所有者更正：副标在数值右侧同一行）------------------
  check(
    `${label}: 数值行固定 24px（宽屏），没有第二行副标占位`,
    metrics.columns.every(
      (column) =>
        column.valueRow !== null &&
        column.fixed !== null &&
        column.fixed.height === column.valueRow.height &&
        (!wide ||
          (near(column.valueRow.height, 24, 0.5) &&
            near(column.fixed.height, 24, 0.5))),
    ) &&
      metrics.columns
        .filter((column) => column.kpi === "latency" || column.kpi === "rate")
        .every((column) => column.inlineSub === null) &&
      (!wide ||
        new Set(metrics.columns.map((column) => column.valueRow.height))
          .size === 1),
    JSON.stringify(
      metrics.columns.map((column) => ({
        kpi: column.kpi,
        valueRow: column.valueRow,
        fixed: column.fixed,
        inlineSub: column.inlineSub,
      })),
    ),
  );
  if (wide) {
    // 数值与图之间 16px：比旧版 48px 数值区 + 4px 内距收紧 12px。
    check(
      `${label}: 数值与图之间只隔 16px（不再空一行）`,
      metrics.columns.every(
        (column) =>
          column.chart !== null &&
          column.valueRow !== null &&
          near(column.chart.top - column.valueRow.bottom, 16, 0.75),
      ),
      JSON.stringify(
        metrics.columns.map((column) => ({
          kpi: column.kpi,
          gap:
            column.chart && column.valueRow
              ? column.chart.top - column.valueRow.bottom
              : null,
        })),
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
        uptimeColumn.lowAvailability.border === "0px" &&
        uptimeColumn.lowAvailability.title ===
          textWithCount(
            zh.publicStatus.hero.lowAvailability,
            LOW_AVAILABILITY_COUNT,
          ) &&
        uptimeColumn.lowAvailability.top >= uptimeColumn.valueRow.top - 0.5 &&
        uptimeColumn.lowAvailability.bottom <=
          uptimeColumn.valueRow.bottom + 0.5 &&
        uptimeColumn.lowAvailability.left >=
          uptimeColumn.value.right - 1,
      JSON.stringify({
        low: uptimeColumn?.lowAvailability,
        value: uptimeColumn?.value,
      }),
    );
  } else {
    check(
      `${label}: 其它状态没有低可用率副标`,
      metrics.columns.every((column) => column.lowAvailability === null),
      JSON.stringify(metrics.columns.map((column) => column.lowAvailability)),
    );
  }

  // 流量副标：累计 + delta 与今日数字同一行、同一基线。
  const traffic = metrics.columns.find((column) => column.kpi === "traffic");
  check(
    `${label}: 累计 / delta 在今日数字右侧同一行`,
    traffic !== undefined &&
      traffic.inlineSub !== null &&
      traffic.subvalue !== null &&
      traffic.delta !== null &&
      traffic.inlineSub.top >= traffic.valueRow.top - 0.5 &&
      traffic.inlineSub.bottom <= traffic.valueRow.bottom + 0.5 &&
      traffic.subvalue.top >= traffic.valueRow.top - 0.5 &&
      traffic.delta.top >= traffic.valueRow.top - 0.5 &&
      (traffic.inlineSub.left >= traffic.value.right - 1 ||
        !wide) &&
      traffic.inlineSub.title ===
        `${traffic.subvalue.text} · ${traffic.delta.text}`,
    JSON.stringify({
      value: traffic.value,
      inlineSub: traffic.inlineSub,
      subvalue: traffic.subvalue,
      delta: traffic.delta,
    }),
  );
  check(
    `${label}: 累计包含月流量，delta 方向带 ↓ / ↑ 小箭头`,
    traffic.subvalue.text.includes(zh.publicStatus.hero.trafficTotal) &&
      traffic.subvalue.text.includes(formatByteValue(TRAFFIC_MONTH)) &&
      traffic.delta.text.includes("较本月日均") &&
      (traffic.delta.direction === traffic.delta.tone ||
        (traffic.delta.tone === "flat" && traffic.delta.direction === null)) &&
      traffic.delta.arrowColor !== null &&
      (traffic.delta.tone === "flat" ||
        traffic.delta.arrowColor !== "rgba(0, 0, 0, 0)"),
    JSON.stringify({
      subvalue: traffic.subvalue,
      delta: traffic.delta,
    }),
  );

  // 两列（uptime / traffic）都有副标时：数值行顶与副标顶分别对齐（≤1px）。
  if (stateName === "low") {
    const uptimeInline = uptimeColumn?.lowAvailability;
    const trafficInline = traffic?.inlineSub;
    check(
      `${label}: 两列数值 / 副标顶部对齐（≤1px）`,
      uptimeColumn !== undefined &&
        traffic !== undefined &&
        uptimeInline !== null &&
        trafficInline !== null &&
        (wide
          ? near(uptimeColumn.valueRow.top, traffic.valueRow.top, 1) &&
            near(uptimeInline.top, trafficInline.top, 1)
          : // 390 四列堆叠成行，比较的是「同一行内数值与副标」：
            // 副标必须与主数值同处一个 24px 基线行，且底边只差 ≤1px。
            uptimeInline.top >= uptimeColumn.valueRow.top - 0.5 &&
            uptimeInline.bottom <= uptimeColumn.valueRow.bottom + 1 &&
            trafficInline.top >= traffic.valueRow.top - 0.5 &&
            trafficInline.bottom <= traffic.valueRow.bottom + 1),
      JSON.stringify({
        valueTop: [uptimeColumn?.valueRow?.top, traffic?.valueRow?.top],
        subTop: [uptimeInline?.top, trafficInline?.top],
        valueBottom: [
          uptimeColumn?.valueRow?.bottom,
          traffic?.valueRow?.bottom,
        ],
      }),
    );
  }

  // ---- 迷你图 ----------------------------------------------------------
  check(
    `${label}: 四张迷你图高度一致（1440 = 28px / 390 = 20px）`,
    metrics.charts.length === 4 &&
      new Set(metrics.charts.map((chart) => chart.rect.height)).size === 1 &&
      metrics.charts.every((chart) =>
        wide
          ? near(chart.rect.height, 28, 0.5)
          : near(chart.rect.height, 20, 0.5),
      ),
    JSON.stringify(metrics.charts.map((chart) => chart.rect.height)),
  );
  if (wide) {
    const tops = metrics.charts.map((chart) => chart.rect.top);
    const bottoms = metrics.charts.map((chart) => chart.rect.bottom);
    const lefts = metrics.charts.map((chart) => chart.rect.left);
    check(
      `${label}: 四张图共享同一条顶 / 底基线，且首图与四列左缘对齐`,
      Math.max(...tops) - Math.min(...tops) <= 1 &&
        Math.max(...bottoms) - Math.min(...bottoms) <= 1 &&
        near(lefts[0], columnLeft, 0.5),
      JSON.stringify({ tops, bottoms, lefts, columnLeft }),
    );
  }

  // 可用率：单线 + 面积渐变 + 阶梯；dip 只留圆点。
  const uptimeChart = metrics.charts.find((chart) => chart.kind === "uptime");
  const uptimeReady = uptimeChart?.state === "ready";
  check(
    `${label}: 24h 可用率是单线 + 面积渐变，没有第二条折线`,
    uptimeReady && uptimeChart.lineCount === 1 && uptimeChart.areaCount === 1,
    JSON.stringify({
      state: uptimeChart?.state,
      lines: uptimeChart?.lineCount,
      areas: uptimeChart?.areaCount,
    }),
  );
  check(
    `${label}: 可用率是按小时阶梯线（path 含 L、不含 C），其它图仍平滑`,
    uptimeReady &&
      uptimeChart.linePaths.length === 1 &&
      /L/.test(uptimeChart.linePaths[0]) &&
      !/C/.test(uptimeChart.linePaths[0]) &&
      metrics.charts
        .filter(
          (chart) =>
            chart.state === "ready" &&
            chart.kind !== "uptime",
        )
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

  // 纵轴 min–max：延迟 / 速率 / 流量不再贴底，非 0 起点。
  check(
    `${label}: 延迟 / 速率 / 流量按 min–max 缩放，不贴底、不从 0 起`,
    metrics.charts
      .filter(
        (chart) =>
          chart.state === "ready" &&
          chart.kind !== "uptime" &&
          chart.lineSamples !== null,
      )
      .every(
        (chart) =>
          chart.lineSamples.minY > 1 &&
          chart.lineSamples.maxY < 24 - 1.5,
      ),
    JSON.stringify(
      metrics.charts.map((chart) => [chart.kind, chart.lineSamples]),
    ),
  );

  // 端点圆点：四张图统一，有数据都加。
  const expectedDots = EXPECTED_END_DOTS[stateName];
  check(
    `${label}: 末端有数据就有当前值圆点（四张图统一）`,
    metrics.charts.every((chart) => {
      const expectedCount = expectedDots[chart.kind];
      if (chart.state === "empty") return chart.endDots.length === 0;
      return (
        chart.endDots.length === expectedCount &&
        chart.endDots.every(
          (dot) =>
            dot.color !== "rgba(0, 0, 0, 0)" &&
            dot.animationName === "none" &&
            near(dot.centerX, chart.rect.right, 2.5),
        )
      );
    }),
    JSON.stringify(
      metrics.charts.map((chart) => ({
        kind: chart.kind,
        state: chart.state,
        endDots: chart.endDots,
      })),
    ),
  );

  // 前导 / 尾部空数据：不画。
  if (stateName === "partial") {
    const latency = metrics.charts.find((chart) => chart.kind === "latency");
    check(
      `${label}: 前导空数据不画（从第一个有数据的点起笔）`,
      latency?.lineSamples?.startX > 1,
      JSON.stringify(latency?.lineSamples),
    );
  }
  if (stateName === "edge") {
    const latency = metrics.charts.find((chart) => chart.kind === "latency");
    const rate = metrics.charts.find((chart) => chart.kind === "rate");
    check(
      `${label}: 前导 / 尾部空数据都不画（不拿 0 平台冒充历史）`,
      latency?.lineSamples?.startX > 1 &&
        latency?.lineSamples?.endX < 239 &&
        rate?.lineSamples?.startX > 1 &&
        rate?.lineSamples?.endX < 239 &&
        latency?.endDots.length === 0,
      JSON.stringify({
        latency: latency?.lineSamples,
        rate: rate?.lineSamples,
        latencyDots: latency?.endDots,
      }),
    );
  }

  // 内部缺口：虚线、连接两侧读数、不贴底。
  const gapCharts = metrics.charts.filter((chart) => chart.gapCount > 0);
  if (stateName === "partial") {
    check(
      `${label}: 内部缺口用 muted 虚线连接两侧读数，不画实线贴底`,
      gapCharts.length === 2 &&
        gapCharts.every(
          (chart) =>
            /3/.test(chart.gapDashArray ?? "") &&
            chart.gapStroke !== null &&
            chart.gapSamples !== null &&
            chart.gapSamples.maxY < 24 - 1.5,
        ) &&
        gapCharts.map((chart) => chart.kind).sort().join(",") ===
          "latency,rate",
      JSON.stringify(
        gapCharts.map((chart) => ({
          kind: chart.kind,
          dash: chart.gapDashArray,
          stroke: chart.gapStroke,
          samples: chart.gapSamples,
        })),
      ),
    );
  } else {
    check(
      `${label}: 无内部缺口时不画虚线`,
      gapCharts.length === 0,
      JSON.stringify(gapCharts.map((chart) => chart.kind)),
    );
  }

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

  // 速率箭头与两条线同色。
  const rateChart = metrics.charts.find((chart) => chart.kind === "rate");
  const arrows = metrics.rateArrows ?? [];
  check(
    `${label}: ↓ / ↑ 箭头颜色分别与蓝 / 灰两条线一致，没有图例`,
    rateChart?.state === "empty"
      ? arrows.length === 0
      : rateChart !== undefined &&
        rateChart.lineColors.length === 2 &&
        arrows.length === 2 &&
        arrows[0] === rateChart.lineColors[0] &&
        arrows[1] === rateChart.lineColors[1],
    JSON.stringify({ arrows, lines: rateChart?.lineColors }),
  );

  // ---- 地区图例 --------------------------------------------------------
  const expectedGroups = continentGroups(buildServers(stateName));
  const expectedByContinent = new Map(
    expectedGroups.map((group) => [group.continent, group]),
  );
  check(
    `${label}: 地区条与图例一一对应`,
    metrics.regionSegments.length === expectedGroups.length &&
      metrics.regionLabels.length === expectedGroups.length &&
      metrics.regionBar !== null &&
      near(metrics.regionBar.height, REGION_SEGMENT_HEIGHT, 0.5) &&
      Number.parseFloat(metrics.regionBar.radius) > 0,
    JSON.stringify({
      segments: metrics.regionSegments.length,
      groups: expectedGroups.length,
      labels: metrics.regionLabels.length,
      bar: metrics.regionBar,
    }),
  );
  check(
    `${label}: 图例色块与条复用同一组品牌色阶，且每项没有孤立状态圆点`,
    metrics.regionLabels.every((item) => {
      const segment = metrics.regionSegments.find(
        (entry) => entry.continent === item.continent,
      );
      return (
        segment !== undefined &&
        item.swatchColor === segment.color &&
        item.ramp === segment.ramp &&
        item.swatchColor !== "rgba(0, 0, 0, 0)" &&
        near(item.swatchWidth, 8, 0.5) &&
        item.statusDotCount === 0 &&
        item.whiteSpace === "nowrap"
      );
    }) &&
      metrics.regionSegments.every((segment) =>
        metrics.rampColors.includes(segment.color),
      ),
    JSON.stringify(
      metrics.regionLabels.map((item) => [
        item.continent,
        item.swatchColor,
        item.ramp,
        item.statusDotCount,
        item.whiteSpace,
      ]),
    ),
  );
  check(
    `${label}: 图例文案与离线 / 降级小字只在该洲有时出现`,
    metrics.regionLabels.every((item) => {
      const group = expectedByContinent.get(item.continent);
      if (!group) return false;
      const offlineText =
        group.offline > 0
          ? textWithCount(zh.publicStatus.hero.countOffline, group.offline)
          : null;
      const degradedText =
        group.degraded > 0
          ? textWithCount(zh.publicStatus.hero.countAbnormal, group.degraded)
          : null;
      return (
        item.online === group.online &&
        item.total === group.total &&
        item.countText === `${group.online}/${group.total}` &&
        item.offlineText === offlineText &&
        item.degradedText === degradedText &&
        (offlineText === null ||
          item.offlineColor === metrics.tokens.destructive) &&
        (degradedText === null ||
          item.degradedColor === metrics.tokens.warning) &&
        item.title.includes(STATUS_TEXT[group.status]) &&
        item.aria.includes(STATUS_TEXT[group.status])
      );
    }),
    JSON.stringify(
      metrics.regionLabels.map((item) => ({
        continent: item.continent,
        online: item.online,
        total: item.total,
        offline: item.offlineText,
        degraded: item.degradedText,
      })),
    ),
  );
  check(
    `${label}: 地区条段间 2px 缝，容器两端圆角`,
    metrics.regionSegments.every(
      (segment, index) =>
        (index === metrics.regionSegments.length - 1
          ? segment.borderRightWidth === 0
          : near(segment.borderRightWidth, REGION_SEGMENT_GAP, 0.01)),
    ) &&
      metrics.regionBar !== null &&
      Number.parseFloat(metrics.regionBar.radius) > 0,
    JSON.stringify(
      metrics.regionSegments.map((segment) => segment.borderRightWidth),
    ),
  );

  // `?` 在地理分布行末尾，不再悬浮在地球角落。
  check(
    `${label}: 说明入口 ? 在「地区分布」行末尾，不在球框角落`,
    metrics.regionHint !== null &&
      metrics.regionHint.insideRegionHeader &&
      !metrics.regionHint.insideGlobeFrame &&
      metrics.regionHint.placement === "region-row" &&
      metrics.regionHint.aria !== null &&
      metrics.regionHeader !== null &&
      near(metrics.regionHint.right, metrics.regionHeader.right, 1) &&
      metrics.regionTitle !== null &&
      metrics.regionHint.left > metrics.regionTitle.right,
    JSON.stringify({
      hint: metrics.regionHint,
      header: metrics.regionHeader,
      title: metrics.regionTitle,
    }),
  );

  // 图表与地区分布分离：地区行贴底后中间是呼吸空间，不能压到图上。
  if (metrics.regionTitle !== null && metrics.charts.length === 4) {
    const chartBottom = Math.max(
      ...metrics.charts.map((chart) => chart.rect.bottom),
    );
    const gap = metrics.regionTitle.top - chartBottom;
    check(
      `${label}: 地区分布与图表之间 ≥12px（不与进度条重叠）`,
      gap >= 12,
      JSON.stringify({
        gap,
        chartBottom,
        regionTop: metrics.regionTitle.top,
      }),
    );
  }

  if (desktop) {
    // 目标 A：卡片随栅格行拉伸到地球同高，下方不再有 52px 缺口。
    check(
      `${label}: 卡片 bottom = 地球 bottom（≤1px）`,
      metrics.card !== null &&
        metrics.globeFrame !== null &&
        near(metrics.card.bottom, metrics.globeFrame.bottom, 1),
      JSON.stringify({
        cardBottom: metrics.card?.bottom,
        globeBottom: metrics.globeFrame?.bottom,
        stageBottom: metrics.globeStage?.bottom,
        delta:
          metrics.card && metrics.globeFrame
            ? Number((metrics.card.bottom - metrics.globeFrame.bottom).toFixed(2))
            : null,
      }),
    );
    check(
      `${label}: ≥lg 卡片高度 = 地球 240px`,
      metrics.card !== null && near(metrics.card.height, 240, 1),
      JSON.stringify({
        cardHeight: metrics.card?.height,
        globeHeight: metrics.globeFrame?.height,
      }),
    );
    check(
      `${label}: 工具栏 top = 卡片 bottom + 16px（±1）`,
      metrics.card !== null &&
        metrics.toolbar !== null &&
        near(metrics.toolbar.top - metrics.card.bottom, 16, 1),
      JSON.stringify({
        toolbarTop: metrics.toolbar?.top,
        cardBottom: metrics.card?.bottom,
        gap:
          metrics.toolbar && metrics.card
            ? Number((metrics.toolbar.top - metrics.card.bottom).toFixed(2))
            : null,
      }),
    );
    check(
      `${label}: 地区分布行贴到卡片底部（条 bottom = card.bottom − 16）`,
      metrics.card !== null &&
        metrics.regionBar !== null &&
        metrics.cardPaddingBottom !== null &&
        near(
          metrics.regionBar.bottom,
          metrics.card.bottom - metrics.cardPaddingBottom,
          1,
        ),
      JSON.stringify({
        regionBarBottom: metrics.regionBar?.bottom,
        cardBottom: metrics.card?.bottom,
        paddingBottom: metrics.cardPaddingBottom,
      }),
    );
  } else {
    // 390：地球在下一行，卡片保持自然高度，不强行拉伸。
    check(
      `${label}: 390 卡片不被拉伸，地球在卡片下方`,
      metrics.card !== null &&
        metrics.globeStage !== null &&
        metrics.card.bottom <= metrics.globeStage.top,
      JSON.stringify({
        cardBottom: metrics.card?.bottom,
        stageTop: metrics.globeStage?.top,
        cardHeight: metrics.card?.height,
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
    `${label}: 服务器卡副行不再显示延迟`,
    metrics.serverCardTexts.length > 0 &&
      metrics.serverCardTexts.every(
        (cardText) =>
          !/延迟|Latency/i.test(cardText) &&
          !/\b\d+\s*ms\b/i.test(cardText),
      ),
    JSON.stringify(metrics.serverCardTexts.slice(0, 3)),
  );
  check(
    `${label}: 没有控制台错误`,
    consoleErrors.length === 0,
    JSON.stringify(consoleErrors),
  );
  await capture(page.locator("[data-hero-card]"), label);
  // 卡片与地球同高特写：整行 hero（左卡片 + 右地球）在同一张图里，
  // 底边齐平、下方只留 16px 到工具栏。
  if (width === 1440 && stateName === "partial") {
    await capture(page.locator("[data-hero]"), `${label}-hero-globe`);
  }
  if (stateName === "partial") {
    await capture(page.locator("[data-slot='hero-region-distribution']"), `${label}-region`);
    await capture(page.locator('[data-slot="hero-kpi-section"]'), `${label}-charts`);
    for (const kind of ["latency", "uptime", "rate", "traffic"]) {
      await capture(
        page.locator(`[data-slot="hero-sparkline"][data-kind="${kind}"]`),
        `${label}-chart-${kind}`,
      );
    }
    if (width === 1440) {
      await capture(page, `${label}-page`, { fullPage: true });
    }
  }
  if (stateName === "edge") {
    await capture(page.locator('[data-slot="hero-kpi-section"]'), `${label}-charts`);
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
        traffic?.subvalue !== null &&
        traffic.subvalue.text.includes("Total") &&
        traffic.delta !== null &&
        traffic.delta.text.includes("below the monthly daily average") &&
        traffic.delta.direction === "down" &&
        traffic.inlineSub !== null &&
        (width < 768
          ? true
          : traffic.inlineSub.left >= traffic.value.right - 1 &&
            traffic.inlineSub.top >= traffic.valueRow.top - 0.5 &&
            traffic.inlineSub.bottom <= traffic.valueRow.bottom + 0.5),
      JSON.stringify({
        status: metrics.status.text,
        subvalue: traffic?.subvalue,
        delta: traffic?.delta,
        inlineSub: traffic?.inlineSub,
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
  // 前导 / 尾部空数据：单独两个尺寸跑几何断言，不混进四种状态的截图矩阵。
  await runState(browser, BASE, {
    stateName: "edge",
    width: 1440,
    height: 900,
    theme: "dark",
  });
  await runState(browser, BASE, {
    stateName: "edge",
    width: 390,
    height: 844,
    theme: "light",
  });
  await runEnglish(browser, BASE);
  await runReducedMotion(browser, BASE);
} finally {
  await browser.close();
  server.close();
  rmSync(distSnapshot, { recursive: true, force: true });
}

function summarize(metrics) {
  const columns = metrics.columns.map((column) => ({
    kpi: column.kpi,
    left: column.rect.left,
    right: column.rect.right,
    valueRow: column.valueRow && {
      height: column.valueRow.height,
      bottom: column.valueRow.bottom,
    },
    inlineSub: column.inlineSub && {
      top: column.inlineSub.top,
      bottom: column.inlineSub.bottom,
      left: column.inlineSub.left,
    },
    lowAvailability: column.lowAvailability && {
      top: column.lowAvailability.top,
      bottom: column.lowAvailability.bottom,
      left: column.lowAvailability.left,
    },
    chart: column.chart && {
      left: column.chart.left,
      right: column.chart.right,
      top: column.chart.top,
    },
  }));
  return {
    viewport: metrics.viewport,
    scrollWidth: metrics.scrollWidth,
    theme: metrics.theme,
    card: metrics.card,
    cardPaddingBottom: metrics.cardPaddingBottom,
    globeFrame: metrics.globeFrame,
    globeStage: metrics.globeStage,
    toolbar: metrics.toolbar,
    heightGeometry: {
      cardHeight: metrics.card?.height ?? null,
      cardBottom: metrics.card?.bottom ?? null,
      globeBottom: metrics.globeFrame?.bottom ?? null,
      cardToGlobeBottomDelta:
        metrics.card && metrics.globeFrame
          ? Number((metrics.card.bottom - metrics.globeFrame.bottom).toFixed(2))
          : null,
      toolbarGap:
        metrics.card && metrics.toolbar
          ? Number((metrics.toolbar.top - metrics.card.bottom).toFixed(2))
          : null,
      regionBarToCardBottom:
        metrics.regionBar && metrics.card && metrics.cardPaddingBottom !== null
          ? Number(
              (
                metrics.card.bottom -
                metrics.cardPaddingBottom -
                metrics.regionBar.bottom
              ).toFixed(2),
            )
          : null,
      chartHeights: metrics.charts.map((chart) => chart.rect.height),
      regionGapToCharts:
        metrics.regionTitle && metrics.charts.length === 4
          ? Number(
              (
                metrics.regionTitle.top -
                Math.max(...metrics.charts.map((chart) => chart.rect.bottom))
              ).toFixed(2),
            )
          : null,
    },
    status: metrics.status,
    counts: metrics.counts,
    regionBar: metrics.regionBar,
    regionTitle: metrics.regionTitle && { left: metrics.regionTitle.left },
    regionHint: metrics.regionHint,
    regionLabels: metrics.regionLabels,
    headlineGroups: metrics.headlineGroups,
    alignment: {
      columns,
      statusLabelLeft: metrics.statusLabelLeft,
      regionBarLeft: metrics.regionBar?.left ?? null,
      regionBarRight: metrics.regionBar?.right ?? null,
      lastChartRight:
        metrics.columns[metrics.columns.length - 1].chart?.right ?? null,
    },
    charts: metrics.charts.map((chart) => ({
      kind: chart.kind,
      state: chart.state,
      height: chart.rect.height,
      top: chart.rect.top,
      lineSamples: chart.lineSamples,
      gapSamples: chart.gapSamples,
      gapDashArray: chart.gapDashArray,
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
    traffic: (() => {
      const column = metrics.columns.find((item) => item.kpi === "traffic");
      return column
        ? {
            value: column.value,
            subvalue: column.subvalue,
            delta: column.delta,
          }
        : null;
    })(),
    lowAvailability:
      metrics.columns.find((column) => column.kpi === "uptime")
        ?.lowAvailability ?? null,
    subAlignment: (() => {
      const uptimeColumn = metrics.columns.find(
        (column) => column.kpi === "uptime",
      );
      const trafficColumn = metrics.columns.find(
        (column) => column.kpi === "traffic",
      );
      return {
        valueTop: [
          uptimeColumn?.valueRow?.top ?? null,
          trafficColumn?.valueRow?.top ?? null,
        ],
        subTop: [
          uptimeColumn?.lowAvailability?.top ?? null,
          trafficColumn?.inlineSub?.top ?? null,
        ],
      };
    })(),
  };
}

const readings = Object.fromEntries(
  [
    "hero-normal-1440-light",
    "hero-partial-1440-dark",
    "hero-offline-1440-dark",
    "hero-low-1440-dark",
    "hero-partial-390-light",
    "hero-normal-390-light",
    "hero-offline-390-light",
    "hero-low-390-light",
    "hero-edge-1440-dark",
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
