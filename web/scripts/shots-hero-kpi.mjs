// 探针页 Hero 的 KPI 等分 + 面积图 + 卡片间距的浏览器验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-hero-kpi.mjs
//
// 覆盖：
// - 1440 亮 / 暗：四列等分铺满卡片内容宽度（误差 ≤2px）、列距 32–44px、
//   数值 24px（速率 20px）、标签 / 数值 / 趋势线左对齐、地球定尺 240×240 在
//   最后 1 列居中、页头高度 ≤240px、卡片右缘 = 第 3 张服务器卡右缘 + 56px、
//   卡片段间距 12–16px；
// - 卡片向右与地球重叠 40px（32–48px 区间）：背景 58% 后淡出、边框右端不可见；
// - 速率为两条 1.5px 曲线、**没有面积**；延迟 / 可用率 / 流量仍各一片面积
//   （顶部 15% → 底部 0，颜色跟随线色）；
// - 四列数值区固定 48px：四张图 top / bottom 差 ≤1px；390 每张图在各自行内居中；
// - 速率 ≥sm 单行（↓ 20.3 MB/s ↑ 6 MB/s，数字 20px / 单位 11px），390 回退两行；
// - 第四块流量：今日大数字 / 累计副行来自 summary，副行 nowrap + 截断只占 1 行；
// - 顶部胶囊 = 定性结论 + 分色计数（异常为 0 时无降级项），数字与筛选 Tab 一致；
// - 最忙节点收成 badge，与标题胶囊同一行右对齐（justify-between）：
//   CpuIcon + 最高负载 + 节点名 + (load)，负载 warning 色；
// - 地区分布：标题 + 图例 tags 在条上方，tags 可换行、不按段宽对齐、不压条；
//   条段只用 --primary 品牌色阶（0.85→0.18，无红 / 橙），健康只留三色圆点；
// - 四列 KPI：≥md 时列间 3 条 1px `border/60` 伪元素竖线，390 堆叠时隐藏；
//   竖线只在统计区内，不贯穿标题行 / 地区分布；
// - 390 亮 / 暗：四行堆叠、无横向溢出、段间距 ≤28px、地球 200px；
// - 1024 / 1280 只量不截图：三段完整待在卡片内、间距 ≤28px，
//   四列仍然等分铺满；
// - 无数据缺口：折线仍然只有 1 个 M，补线水平段落在 viewBox 基线 y=23，
//   补线首尾与数据线坐标重合（视觉上直接相接）；
// - 缺口过渡：平滑 + 补线时，缺口两侧各让出 0.5 个采样槽，用两端水平切线的
//   三次贝塞尔落到 / 抬离基线（控制点横向位移 > 0 ⇒ 没有 90° 直角），
//   缺口中间仍贴底；延迟与速率的缺口特写各拍 1440 / 390、亮 / 暗；
// - 平滑曲线：四张图的折线只用 M / C（单调三次 Hermite），没有 L 阶梯；
//   每个 C 端点落在原采样点的 x 槽位（或缺口边缘的半槽过渡点）上，两个
//   控制点都不越出段端点的 y 区间（凸包性质 ⇒ 不过冲）；面积 path 闭合；
// - 下跌点：延迟 / 24h 可用率出现比前后局部均值低 ≥15% 的低谷时，在最低点
//   画 2.5px 半径的语义色圆点（可用率 destructive / 延迟 primary）；只淡入
//   一次 200ms，`prefers-reduced-motion` 下无动画仍可见；悬停圆点 tooltip
//   仍显示该点数值；
// - hover 无：截图时不悬停，页面上没有 tooltip；
// - `prefers-reduced-motion`：呼吸环关闭。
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
import { GAP_TRANSITION_SLOTS } from "../src/lib/sparkline.ts";
import {
  REGION_SEGMENT_HEIGHT,
  REGION_SEGMENT_GAP,
  REGION_SEGMENT_RAMP,
  continentGroups,
  regionSegments,
} from "../src/lib/statusRegions.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/hero-kpi");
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

/**
 * 节点分布：JP 4（含 1 离线）是节点最多的国家，呼吸环应该落在 JP；
 * US 3、DE 2、SG 2，其余各 1。共 20 台 / 12 个国家。
 */
const COUNTRY_PLAN = [
  { code: "JP", names: ["东京-01", "东京-02", "大阪-01", "名古屋-01"], offline: 1 },
  { code: "US", names: ["美西-01", "美东-01", "美中-01"], offline: 1 },
  { code: "DE", names: ["法兰克福-01", "柏林-01"], offline: 0 },
  { code: "SG", names: ["新加坡-01", "新加坡-02"], offline: 1 },
  { code: "FR", names: ["巴黎-01"], offline: 0 },
  { code: "GB", names: ["伦敦-01"], offline: 0 },
  { code: "AU", names: ["悉尼-01"], offline: 0 },
  { code: "BR", names: ["圣保罗-01"], offline: 1 },
  { code: "CA", names: ["多伦多-01"], offline: 0 },
  { code: "IN", names: ["孟买-01"], offline: 0 },
  { code: "ZA", names: ["开普敦-01"], offline: 0 },
  { code: "HK", names: ["香港-01"], offline: 0 },
];

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

/**
 * 两台「心跳在线、Xray 停了」的异常节点：顶部胶囊必须是
 * `部分节点异常 | 13 在线 · 2 降级 · 4 离线`，三个数字与筛选 Tab 完全一致。
 */
const ABNORMAL_NAMES = new Set(["东京-02", "美东-01"]);

function buildServers() {
  const servers = [];
  let index = 0;
  for (const plan of COUNTRY_PLAN) {
    plan.names.forEach((name, position) => {
      index += 1;
      const online = position >= plan.offline;
      const buckets = Array.from({ length: 24 }, (_, hour) => ({
        ts: END - (23 - hour) * HOUR,
        online_ratio: 0.97 + (hour % 3) * 0.01,
      }));
      servers.push({
        id: `srv-${String(index).padStart(2, "0")}`,
        name,
        online,
        xray_running: online ? !ABNORMAL_NAMES.has(name) : false,
        load1: Number((0.35 + index * 0.07).toFixed(2)),
        mem_used: 2_400_000_000 + index * 12_000_000,
        mem_total: 8_000_000_000,
        disk_used: 41_000_000_000 + index * 120_000_000,
        disk_total: 120_000_000_000,
        uptime_secs: 864_000 + index * 3_600,
        last_seen: NOW - (online ? 12 : 620),
        net_rx_bps: online ? 320_000 + index * 24_000 : null,
        net_tx_bps: online ? 96_000 + index * 7_000 : null,
        net_rx_bytes: 8_400_000_000 + index * 90_000_000,
        net_tx_bytes: 2_100_000_000 + index * 22_000_000,
        latency_ms: online ? 34 + index : null,
        country_code: plan.code,
        os_name: "Debian GNU/Linux",
        os_version: "13",
        virt: "kvm",
        arch: "x86_64",
        uptime_24h: 0.998,
        uptime_7d: 0.996,
        buckets_24h: buckets,
        outage_minutes_24h: 0,
        first_seen_at: NOW - 86400 * 90,
        inbound_count: 3,
        buckets_7d: Array.from({ length: 7 }, () => ({
          day: "2026-11-22",
          online_ratio: 0.99,
          samples: 1440,
        })),
        group_name: plan.code === "JP" ? "日本" : plan.code === "US" ? "北美" : "其它",
        billing_hidden: true,
      });
    });
  }
  return servers;
}

const SERVERS = buildServers();
const GROUPS = continentGroups(SERVERS);
const SEGMENTS = regionSegments(GROUPS);

/**
 * 刻意留出可见缺口：
 * - 延迟在第 5 / 6 个桶（index 4、5）没有采样；
 * - 下行速率在第 8 / 9 个桶（index 7、8）没有采样。
 * 上行速率保持完整，用来验证「一条线有缺口、另一条没有」也能正常渲染。
 */
const SERIES = {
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
  latency_ms: Array.from({ length: 12 }, (_, index) =>
    index === 4 || index === 5
      ? null
      : Math.round(42 + Math.sin(index / 2) * 6),
  ),
};

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: SERVERS.length,
    servers_online: SERVERS.filter((server) => server.online).length,
    nodes_total: SERVERS.length,
    traffic_today: 154 * 1024 ** 3,
    traffic_month: 714 * 1024 ** 3,
  },
  servers: SERVERS,
  series: SERIES,
};

/**
 * 下跌点验收 fixture：
 * - 延迟第 10 个采样（index 9）从 ~36ms 掉到 18ms；
 * - 所有机器的 24h 第 18 个桶（index 17）掉到 55%，聚合后同样是 55%。
 * 两处都低于前后局部均值 >15%，各自应出现且只出现一个下跌点。默认
 * `PUBLIC_STATUS` 保持平稳，四张图不应有圆点。
 */
const DROP_LATENCY_INDEX = 9;
const DROP_LATENCY_MS = 18;
const DROP_UPTIME_INDEX = 17;
const DROP_UPTIME_RATIO = 0.55;
const DROP_SERIES = {
  ...SERIES,
  latency_ms: SERIES.latency_ms.map((value, index) =>
    index === DROP_LATENCY_INDEX ? DROP_LATENCY_MS : value,
  ),
};
const DROP_STATUS = {
  ...PUBLIC_STATUS,
  servers: SERVERS.map((server) => ({
    ...server,
    buckets_24h: server.buckets_24h.map((bucket, index) =>
      index === DROP_UPTIME_INDEX
        ? { ...bucket, online_ratio: DROP_UPTIME_RATIO }
        : bucket,
    ),
  })),
  series: DROP_SERIES,
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route, status = PUBLIC_STATUS) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, status);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-hero-kpi-"));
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

async function openPage(
  browser,
  base,
  {
    width,
    height,
    theme,
    reducedMotion = "no-preference",
    deviceScaleFactor = 1,
    status = PUBLIC_STATUS,
  },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    colorScheme: theme,
    reducedMotion,
  });
  const page = await context.newPage();
  // 3x 截图 + 像素扫描在忙碌机器上偶尔会超过 Playwright 默认 30s；
  // 只放宽整体默认超时，显式传入的短超时（如 tooltip 3s）不受影响。
  page.setDefaultTimeout(90_000);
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
    { theme, locale: "zh-CN" },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route, status));
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  // 连续创建大量 context 时偶发首帧空白；重载一次即可恢复，不改变断言。
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
      await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
        timeout: 30_000,
      });
      await page.waitForFunction(
        () => {
          const canvas = document.querySelector("[data-globe-canvas]");
          const sparklines = document.querySelectorAll(
            '[data-slot="hero-sparkline"]',
          );
          const nodes = document.querySelector("[data-node-globe]");
          return (
            canvas instanceof HTMLCanvasElement &&
            canvas.width > 100 &&
            sparklines.length === 4 &&
            nodes?.getAttribute("data-globe-nodes") === "12"
          );
        },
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
  // 鼠标停在左上角：截图里不出现 hover / tooltip。
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
  return { page, context, consoleErrors };
}

async function captureCard(page, name) {
  const file = `${name}.png`;
  await page.locator("[data-hero-card]").screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
  return file;
}

async function capturePage(page, name, options = {}) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureLocator(locator, name, options = {}) {
  const file = `${name}.png`;
  await locator.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

function rect(element) {
  if (!element) return null;
  const box = element.getBoundingClientRect();
  return {
    left: Number(box.left.toFixed(2)),
    top: Number(box.top.toFixed(2)),
    right: Number(box.right.toFixed(2)),
    bottom: Number(box.bottom.toFixed(2)),
    width: Number(box.width.toFixed(2)),
    height: Number(box.height.toFixed(2)),
  };
}

function parsePath(d) {
  if (typeof d !== "string") return { mCount: 0, points: [] };
  return {
    mCount: (d.match(/M/g) ?? []).length,
    points: [...d.matchAll(/([ML])([\d.-]+) ([\d.-]+)/g)].map((match) => ({
      command: match[1],
      x: Number(match[2]),
      y: Number(match[3]),
    })),
  };
}

function hasBaselineRun(points, baseline) {
  return points.some(
    (point, index) =>
      index > 0 &&
      point.y === baseline &&
      points[index - 1].y === baseline &&
      point.x > points[index - 1].x,
  );
}

function samePoint(a, b) {
  return Math.abs(a.x - b.x) < 0.02 && Math.abs(a.y - b.y) < 0.02;
}

async function measure(page) {
  return page.evaluate(() => {
    const card = document.querySelector("[data-hero-card]");
    const hero = document.querySelector("[data-hero]");
    const serverGrid = document.querySelector('[data-slot="status-server-grid"]');
    const grid = document.querySelector('[data-slot="hero-kpi-grid"]');
    const kpiSection = document.querySelector(
      '[data-slot="hero-kpi-section"]',
    );
    const headline = document.querySelector('[data-slot="hero-headline"]');
    const headlineRow = document.querySelector(
      '[data-slot="hero-headline-row"]',
    );
    const regionChips = document.querySelector(
      '[data-slot="hero-region-distribution"]',
    );
    const regionBar = document.querySelector("[data-region-bar]");
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    const frame = document.querySelector('[data-slot="hero-globe-frame"]');
    const canvas = document.querySelector("[data-globe-canvas]");
    const cardStyle = card ? getComputedStyle(card) : null;
    const heroStyle = hero ? getComputedStyle(hero) : null;
    const paddingX = cardStyle
      ? parseFloat(cardStyle.paddingLeft) + parseFloat(cardStyle.paddingRight)
      : 0;
    const cardBox = card?.getBoundingClientRect();
    const contentWidth = cardBox ? cardBox.width - paddingX : null;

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
      };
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

    const columns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ].map((column) => {
      const label = column.querySelector('[data-slot="hero-kpi-label"]');
      const value = column.querySelector('[data-slot="hero-kpi-value"]');
      const subvalue = column.querySelector('[data-slot="hero-kpi-subvalue"]');
      const delta = column.querySelector('[data-slot="hero-traffic-delta"]');
      const rateFlow = column.querySelector('[data-slot="hero-rate-flow"]');
      const chart = column.querySelector('[data-slot="hero-sparkline"]');
      const unit = column.querySelector('[data-slot="hero-kpi-unit"]');
      const fixed = column.querySelector('[data-slot="hero-kpi-fixed"]');
      const valueRow = column.querySelector(
        '[data-slot="hero-kpi-value-row"]',
      );
      const subrow = column.querySelector('[data-slot="hero-kpi-subrow"]');
      const subrowStyle = subrow ? getComputedStyle(subrow) : null;
      const rateRows = [
        ...column.querySelectorAll('[data-slot="hero-rate-row"]'),
      ].map((row) => {
        const rowValue = row.querySelector('[data-slot="hero-kpi-value"]');
        return {
          direction: row.getAttribute("data-rate-direction"),
          muted: row.getAttribute("data-rate-muted"),
          ...toRect(row),
          text: row.textContent,
          color: rowValue ? getComputedStyle(rowValue).color : null,
          fontVariantNumeric: rowValue
            ? getComputedStyle(rowValue).fontVariantNumeric
            : null,
          fontSize: rowValue
            ? parseFloat(getComputedStyle(rowValue).fontSize)
            : null,
        };
      });
      const columnStyle = getComputedStyle(column);
      const dividerStyle = getComputedStyle(column, "::before");
      return {
        kpi: column.getAttribute("data-kpi"),
        ...toRect(column),
        paddingTop: parseFloat(columnStyle.paddingTop),
        paddingBottom: parseFloat(columnStyle.paddingBottom),
        borderLeftWidth: parseFloat(columnStyle.borderLeftWidth),
        borderRightWidth: parseFloat(columnStyle.borderRightWidth),
        borderRightColor: columnStyle.borderRightColor,
        divider: {
          content: dividerStyle.content,
          position: dividerStyle.position,
          width: dividerStyle.width,
          height: dividerStyle.height,
          left: dividerStyle.left,
          backgroundColor: dividerStyle.backgroundColor,
        },
        labelLeft: label ? Number(label.getBoundingClientRect().left.toFixed(2)) : null,
        valueLeft: value
          ? Number(value.getBoundingClientRect().left.toFixed(2))
          : null,
        subvalueLeft: subvalue
          ? Number(subvalue.getBoundingClientRect().left.toFixed(2))
          : null,
        rateFlowLeft: rateFlow
          ? Number(rateFlow.getBoundingClientRect().left.toFixed(2))
          : null,
        valueFontSize: value
          ? parseFloat(getComputedStyle(value).fontSize)
          : null,
        unitFontSize: unit ? parseFloat(getComputedStyle(unit).fontSize) : null,
        unitWhiteSpace: unit ? getComputedStyle(unit).whiteSpace : null,
        unitText: unit?.textContent ?? null,
        valueText: value?.textContent ?? null,
        valueRow: toRect(valueRow),
        fixed: toRect(fixed),
        fixedHeight: fixed
          ? parseFloat(getComputedStyle(fixed).height)
          : null,
        subrow: subrow
          ? {
              ...toRect(subrow),
              whiteSpace: subrowStyle.whiteSpace,
              overflow: subrowStyle.overflow,
              height: parseFloat(subrowStyle.height),
              lineHeight: subrowStyle.lineHeight,
              scrollWidth: subrow.scrollWidth,
              clientWidth: subrow.clientWidth,
            }
          : null,
        rateRows,
        subvalueText: subvalue?.textContent ?? null,
        trafficToday: value?.getAttribute("data-traffic-today") ?? null,
        trafficTotal: subvalue?.getAttribute("data-traffic-total") ?? null,
        trafficDelta: delta?.getAttribute("data-traffic-delta") ?? null,
        trafficDeltaTone:
          delta?.getAttribute("data-traffic-delta-tone") ?? null,
        trafficDeltaAvg:
          delta?.getAttribute("data-traffic-month-avg") ?? null,
        trafficDeltaDays:
          delta?.getAttribute("data-traffic-month-days") ?? null,
        trafficDeltaText: delta?.textContent ?? null,
        trafficDeltaColor: delta ? getComputedStyle(delta).color : null,
        chart: toRect(chart),
      };
    });

    const charts = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ].map((element) => {
      const linePaths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ].map((path) => path.getAttribute("d") ?? "");
      const gapPaths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-gap"]'),
      ].map((path) => path.getAttribute("d") ?? "");
      const areaPaths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-area"]'),
      ].map((path) => {
        const fill = path.getAttribute("fill") ?? "";
        const id = fill.match(/^url\(#(.+)\)$/)?.[1] ?? null;
        const gradient = id
          ? element.querySelector(`[id="${id}"]`)
          : null;
        const stops = gradient
          ? [...gradient.querySelectorAll("stop")].map((stop) => ({
              color: getComputedStyle(stop).stopColor,
              opacity: Number(getComputedStyle(stop).stopOpacity),
            }))
          : [];
        return {
          series: Number(path.getAttribute("data-series")),
          d: path.getAttribute("d") ?? "",
          fill,
          gradient: gradient !== null,
          stops,
          maxOpacity: stops.length
            ? Math.max(...stops.map((stop) => stop.opacity))
            : 0,
        };
      });
      const lineColors = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ].map((path) => getComputedStyle(path).stroke);
      const lineWidths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-line"]'),
      ].map((path) => parseFloat(getComputedStyle(path).strokeWidth));
      const gapWidths = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-gap"]'),
      ].map((path) => parseFloat(getComputedStyle(path).strokeWidth));
      const parse = (d) => {
        const start = d.match(/M([\d.-]+) ([\d.-]+)/);
        const curves = [
          ...d.matchAll(
            /C([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+)/g,
          ),
        ].map((match) => ({
          c1x: Number(match[1]),
          c1y: Number(match[2]),
          c2x: Number(match[3]),
          c2y: Number(match[4]),
          x: Number(match[5]),
          y: Number(match[6]),
        }));
        return {
          d,
          mCount: (d.match(/M/g) ?? []).length,
          commands: [...d.matchAll(/[A-Za-z]/g)].map((match) => match[0]),
          curves,
          // 采样点 / 补线端点的顺序坐标：M 起点 + 每个 C 的终点。
          points: [
            ...(start
              ? [{ command: "M", x: Number(start[1]), y: Number(start[2]) }]
              : []),
            ...curves.map((curve) => ({
              command: "C",
              x: curve.x,
              y: curve.y,
            })),
          ],
        };
      };
      const drops = [
        ...element.querySelectorAll('[data-slot="hero-sparkline-drop"]'),
      ].map((drop) => {
        const dot = drop.querySelector('[data-slot="hero-sparkline-drop-dot"]');
        const style = dot ? getComputedStyle(dot) : null;
        const box = drop.getBoundingClientRect();
        return {
          index: Number(drop.getAttribute("data-drop-index")),
          value: Number(drop.getAttribute("data-drop-value")),
          ratio: Number(drop.getAttribute("data-drop-ratio")),
          x: Number(drop.getAttribute("data-drop-x")),
          y: Number(drop.getAttribute("data-drop-y")),
          width: Number(box.width.toFixed(2)),
          height: Number(box.height.toFixed(2)),
          centerX: Number((box.left + box.width / 2).toFixed(2)),
          centerY: Number((box.top + box.height / 2).toFixed(2)),
          color: style?.backgroundColor ?? null,
          animationName: style?.animationName ?? null,
          animationDuration: style?.animationDuration ?? null,
          animationIterationCount: style?.animationIterationCount ?? null,
          opacity: style?.opacity ?? null,
        };
      });
      return {
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        aria: element.getAttribute("aria-label"),
        ...toRect(element),
        linePaths: linePaths.map(parse),
        gapPaths: gapPaths.map(parse),
        areaPaths,
        lineColors,
        lineWidths,
        gapWidths,
        drops,
        tooltipCount: element.querySelectorAll(
          '[data-slot="hero-sparkline-tooltip"]',
        ).length,
      };
    });

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      theme: document.documentElement.dataset.theme ?? null,
      hero: toRect(hero),
      card: toRect(card),
      heroGrid: heroStyle
        ? {
            gridTemplateColumns: heroStyle.gridTemplateColumns,
            columnGap: heroStyle.columnGap,
          }
        : null,
      serverCards: serverGrid
        ? [...serverGrid.children].slice(0, 4).map((element) => toRect(element))
        : [],
      contentWidth,
      grid: toRect(grid),
      kpiSection: toRect(kpiSection),
      headline: toRect(headline),
      headlineStats: (() => {
        const element = document.querySelector('[data-slot="hero-headline"]');
        if (!element) return null;
        return {
          text: element.textContent,
          kind: element.getAttribute("data-hero-headline-kind"),
          verdict: element.getAttribute("data-hero-headline-verdict"),
          online: Number(element.getAttribute("data-hero-online")),
          abnormal: Number(element.getAttribute("data-hero-abnormal")),
          offline: Number(element.getAttribute("data-hero-offline")),
          total: Number(element.getAttribute("data-hero-total")),
          lowAvailability: Number(
            element.getAttribute("data-hero-low-availability"),
          ),
        };
      })(),
      headlineCapsule: (() => {
        const capsule = document.querySelector("[data-hero-headline-capsule]");
        if (!capsule) return null;
        const style = getComputedStyle(capsule);
        const verdict = capsule.querySelector("[data-hero-headline-verdict]");
        const verdictText = capsule.querySelector(
          "[data-hero-headline-verdict-text]",
        );
        const dot = capsule.querySelector("[data-hero-headline-dot]");
        const badge = capsule.querySelector(
          "[data-hero-low-availability-badge]",
        );
        const counts = [...capsule.querySelectorAll("[data-hero-count]")].map(
          (element) => {
            const number = element.querySelector("[data-hero-count-number]");
            const label = element.querySelector("[data-hero-count-label]");
            const countDot = element.querySelector("[data-hero-count-dot]");
            return {
              kind: element.getAttribute("data-hero-count"),
              value: Number(element.getAttribute("data-hero-count-value")),
              text: element.textContent,
              numberFontWeight: number
                ? getComputedStyle(number).fontWeight
                : null,
              labelColor: label ? getComputedStyle(label).color : null,
              dot: countDot ? getComputedStyle(countDot).backgroundColor : null,
            };
          },
        );
        const order = [...capsule.children]
          .map((element) => {
            if (element.hasAttribute("data-hero-headline-verdict")) {
              return "verdict";
            }
            if (element.hasAttribute("data-hero-headline-separator")) {
              return "separator";
            }
            if (element.hasAttribute("data-hero-headline-counts")) {
              return "counts";
            }
            if (element.hasAttribute("data-hero-low-availability-badge")) {
              return "badge";
            }
            return null;
          })
          .filter(Boolean);
        return {
          rect: toRect(capsule),
          text: capsule.textContent,
          verdict: {
            kind: verdict?.getAttribute("data-hero-verdict") ?? null,
            text: verdictText?.textContent ?? null,
            fontWeight: verdictText
              ? getComputedStyle(verdictText).fontWeight
              : null,
          },
          dot: dot
            ? {
                ...toRect(dot),
                backgroundColor: getComputedStyle(dot).backgroundColor,
                animationName: getComputedStyle(dot).animationName,
                animationDuration: getComputedStyle(dot).animationDuration,
                animationIterationCount: getComputedStyle(dot)
                  .animationIterationCount,
              }
            : null,
          counts,
          order,
          separators: capsule.querySelectorAll(
            "[data-hero-headline-separator]",
          ).length,
          badge: badge
            ? {
                text: badge.textContent,
                count: Number(
                  badge.getAttribute("data-hero-low-availability"),
                ),
                backgroundColor: getComputedStyle(badge).backgroundColor,
                color: getComputedStyle(badge).color,
                fontSize: getComputedStyle(badge).fontSize,
                borderRadius: getComputedStyle(badge).borderRadius,
              }
            : null,
          display: style.display,
          flexWrap: style.flexWrap,
          fontSize: style.fontSize,
          backgroundColor: style.backgroundColor,
          borderRadius: style.borderRadius,
        };
      })(),
      filterCounts: (() => {
        const group = document.querySelector(
          '[role="group"][aria-label="筛选节点"]',
        );
        if (!group) return null;
        return [...group.querySelectorAll("button")].map((button) => ({
          // 文字按钮没有 aria-label；从「在线 13」里取标签，数字单独解析。
          label:
            button.getAttribute("aria-label") ??
            (button.textContent ?? "").replace(/\d+\s*$/, "").trim(),
          text: button.textContent,
        }));
      })(),
      warningColor: readVar("--warning"),
      mutedForeground: readVar("--muted-foreground"),
      primaryColor: readVar("--primary"),
      palette: {
        online: readVar("--success"),
        partial: readVar("--warning"),
        offline: readVar("--destructive"),
      },
      busiest: (() => {
        const badge = document.querySelector(
          '[data-slot="hero-busiest-badge"]',
        );
        if (!badge) return null;
        const style = getComputedStyle(badge);
        const icon = badge.querySelector('[data-slot="hero-busiest-icon"]');
        const name = badge.querySelector('[data-slot="hero-busiest-name"]');
        const load = badge.querySelector('[data-slot="hero-busiest-load"]');
        return {
          ...toRect(badge),
          text: badge.textContent,
          background: style.backgroundColor,
          borderRadius: style.borderRadius,
          fontSize: style.fontSize,
          icon: icon ? toRect(icon) : null,
          name: name?.textContent ?? null,
          nameTitle: name?.getAttribute("title") ?? null,
          load: load
            ? { text: load.textContent, color: getComputedStyle(load).color }
            : null,
          loadValue: load
            ? Number((load.textContent ?? "").replace(/[()]/g, ""))
            : null,
        };
      })(),
      headlineRow: toRect(headlineRow),
      regionChips: toRect(regionChips),
      regionHeader: toRect(document.querySelector("[data-region-header]")),
      regionTitle: toRect(
        document.querySelector("[data-region-title]"),
      ),
      regionLabelRow: toRect(
        document.querySelector("[data-region-labels]"),
      ),
      regionLabelRows: [
        ...document.querySelectorAll("[data-region-label]"),
      ].map((element) =>
        Number(element.getBoundingClientRect().top.toFixed(2)),
      ),
      regionBar: toRect(regionBar),
      regionBarRadius: regionBar
        ? getComputedStyle(regionBar).borderRadius
        : null,
      regionBarBackground: regionBar
        ? getComputedStyle(regionBar).backgroundColor
        : null,
      // 与 Hero 相同的 `color-mix` 公式：段底色必须逐档命中品牌色阶。
      regionRampColors: [0.85, 0.65, 0.5, 0.38, 0.26, 0.18].map((opacity) => {
        const probe = document.createElement("span");
        probe.style.pointerEvents = "none";
        probe.style.backgroundColor = `color-mix(in oklab, var(--primary) ${opacity * 100}%, transparent)`;
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      }),
      regionStatusColors: (() => {
        const read = (className) => {
          const probe = document.createElement("span");
          probe.className = className;
          probe.style.pointerEvents = "none";
          document.body.appendChild(probe);
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        };
        return {
          online: read("bg-success-fill"),
          partial: read("bg-warning-fill"),
          offline: read("bg-destructive-fill"),
        };
      })(),
      regionSegmentsList: [
        ...document.querySelectorAll("[data-region-segment]"),
      ].map((element) => ({
        ...toRect(element),
        continent: element.getAttribute("data-region-continent"),
        status: element.getAttribute("data-region-status"),
        total: Number(element.getAttribute("data-region-total")),
        online: Number(element.getAttribute("data-region-online")),
        share: Number(element.getAttribute("data-region-share")),
        fill: element.getAttribute("data-region-fill"),
        ramp: Number(element.getAttribute("data-region-ramp-opacity")),
        opacity: Number(getComputedStyle(element).opacity),
        background: getComputedStyle(element).backgroundColor,
        borderRadius: getComputedStyle(element).borderRadius,
        borderRightWidth: Number.parseFloat(
          getComputedStyle(element).borderRightWidth,
        ),
        ariaLabel: element.getAttribute("aria-label"),
      })),
      regionLabelsList: [
        ...document.querySelectorAll("[data-region-label]"),
      ].map((element) => {
        const style = getComputedStyle(element);
        return {
          ...toRect(element),
          continent: element.getAttribute("data-region-continent"),
          status: element.getAttribute("data-region-status"),
          total: Number(element.getAttribute("data-region-total")),
          online: Number(element.getAttribute("data-region-online")),
          share: Number(element.getAttribute("data-region-share")),
          text: element.textContent,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          color: style.color,
          whiteSpace: style.whiteSpace,
          borderRightWidth: Number.parseFloat(style.borderRightWidth),
          count: Number(
            (element.textContent ?? "").match(/(\d+)\/(\d+)$/)?.[1] ?? NaN,
          ),
          countText: element.textContent ?? "",
          dot: (() => {
            const dot = element.querySelector("[data-region-label-dot]");
            return dot ? getComputedStyle(dot).backgroundColor : null;
          })(),
        };
      }),
      sections: [
        { name: "headline", rect: toRect(headlineRow) },
        { name: "stats", rect: toRect(kpiSection) },
        { name: "regions", rect: toRect(regionChips), insetTop: regionChips
            ? parseFloat(getComputedStyle(regionChips).paddingTop)
            : 0 },
      ].filter((section) => section.rect !== null),
      columns,
      charts,
      tooltipCount: document.querySelectorAll(
        '[data-slot="hero-sparkline-tooltip"]',
      ).length,
      globe: toRect(globe),
      disc: toRect(disc),
      stage: toRect(stage),
      frame: toRect(frame),
      canvas: canvas ? { width: canvas.width, height: canvas.height } : null,
      globePosition: globe ? getComputedStyle(globe).position : null,
      globeSummary: globe?.getAttribute("data-globe-summary") ?? null,
      globeBreathe: globe?.getAttribute("data-globe-breathe") ?? null,
      globeBreathPeriod:
        globe?.getAttribute("data-globe-breath-period") ?? null,
      globeNodes: globe?.getAttribute("data-globe-nodes") ?? null,
      landSamples: Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      ),
    };
  });
}

const BASELINE_Y = 23;
const SPARK_WIDTH = 240;
const SPARK_HEIGHT = 24;
/** 下跌点半径 2.5px → 直径 5px。 */
const DROP_DIAMETER = 5;
const VALUE_FONT_1440 = 24;
/** 卡片为向右渐隐多占的距离：`lg:-mr-14` = 56px。 */
const CARD_FADE_EXTEND = 56;
/** 卡片右缘越过地球左缘的重叠区间（56px − 16px 栏距 = 40px）。 */
const CARD_GLOBE_OVERLAP_MIN = 32;
const CARD_GLOBE_OVERLAP_MAX = 48;

function assertChartContinuity(label, metrics) {
  for (const chart of metrics.charts) {
    assert.ok(chart.linePaths.length >= 1, `${label}: ${chart.kind} 没有折线`);
    for (const line of chart.linePaths) {
      assert.equal(
        line.mCount,
        1,
        `${label}: ${chart.kind} 的折线必须只有 1 个 M（无断点），实测 ${line.mCount}`,
      );
    }
  }

  const latency = metrics.charts.find((chart) => chart.kind === "latency");
  const rate = metrics.charts.find((chart) => chart.kind === "rate");
  const traffic = metrics.charts.find((chart) => chart.kind === "traffic");
  assert.ok(latency, `${label}: 缺少延迟图`);
  assert.ok(rate, `${label}: 缺少速率图`);
  assert.ok(traffic, `${label}: 缺少流量图`);

  // 延迟：一个内部缺口 → 一条补线；水平段在基线 y=23。
  assert.equal(
    latency.gapPaths.length,
    1,
    `${label}: 延迟图应有 1 段贴底补线`,
  );
  assert.ok(
    hasBaselineRun(latency.gapPaths[0].points, BASELINE_Y),
    `${label}: 延迟补线没有落在基线 y=${BASELINE_Y}：${JSON.stringify(latency.gapPaths[0].points)}`,
  );
  const latencyLine = latency.linePaths[0].points;
  const latencyGap = latency.gapPaths[0].points;
  assert.ok(
    samePoint(latencyGap[0], latencyLine.find((point) => samePoint(point, latencyGap[0])) ?? { x: NaN, y: NaN }),
    `${label}: 延迟补线起点没有接上数据线`,
  );
  assert.ok(
    samePoint(
      latencyGap[latencyGap.length - 1],
      latencyLine.find((point) =>
        samePoint(point, latencyGap[latencyGap.length - 1]),
      ) ?? { x: NaN, y: NaN },
    ),
    `${label}: 延迟补线终点没有接上数据线`,
  );

  // 速率：下行有缺口 → 补线；上行完整 → 不应有补线。
  const rateLines = rate.linePaths;
  assert.equal(rateLines.length, 2, `${label}: 速率图应有上下行两条线`);
  assert.equal(rate.gapPaths.length, 1, `${label}: 速率图应只有下行一条补线`);
  assert.ok(
    hasBaselineRun(rate.gapPaths[0].points, BASELINE_Y),
    `${label}: 速率补线没有落在基线`,
  );

  // 流量是累计曲线：缺口沿用上一个累计值，因此只有一条连续折线、没有补线。
  assert.equal(
    traffic.linePaths.length,
    1,
    `${label}: 流量图应只有一条累计折线`,
  );
  assert.equal(
    traffic.gapPaths.length,
    0,
    `${label}: 流量图不应出现回到基线的补线`,
  );
}

/**
 * 平滑曲线验收：折线只有 M / C，没有 L 阶梯；每段两个控制点都在段端点的
 * y 区间内（三次贝塞尔的凸包性质 ⇒ 区间内不过冲）；无缺口的那条线 C 段数
 * = 采样数 − 1，且每个端点都落在原采样的 x 槽位上（曲线穿过每个采样点）。
 */
function assertSmoothCurves(label, metrics) {
  for (const chart of metrics.charts) {
    for (const line of chart.linePaths) {
      assert.ok(line.d.length > 0, `${label}: ${chart.kind} 折线为空`);
      assert.doesNotMatch(line.d, /[Ll]/, `${label}: ${chart.kind} 仍有 L 阶梯`);
      assert.ok(
        line.commands.every((command) => command === "M" || command === "C"),
        `${label}: ${chart.kind} 折线出现 M / C 之外的命令：${line.commands.join("")}`,
      );
      assert.ok(line.curves.length >= 1, `${label}: ${chart.kind} 没有 C 段`);
      let previous = line.points[0];
      assert.ok(previous, `${label}: ${chart.kind} 没有起点`);
      for (const curve of line.curves) {
        const low = Math.min(previous.y, curve.y) - 0.02;
        const high = Math.max(previous.y, curve.y) + 0.02;
        assert.ok(
          curve.c1y >= low && curve.c1y <= high,
          `${label}: ${chart.kind} 控制点 1 越出端点区间（会过冲）`,
        );
        assert.ok(
          curve.c2y >= low && curve.c2y <= high,
          `${label}: ${chart.kind} 控制点 2 越出端点区间（会过冲）`,
        );
        previous = curve;
      }
    }

    // 面积 path 也必须只有 M / C：面积顶边复用同一条平滑曲线，底边是共线
    // 三次贝塞尔，整条曲线里不应出现 L 阶梯。
    for (const area of chart.areaPaths) {
      assert.doesNotMatch(
        area.d,
        /[Ll]/,
        `${label}: ${chart.kind} 面积 path 仍有 L 阶梯`,
      );
      assert.ok(
        [...area.d.matchAll(/[A-Za-z]/g)].every((match) =>
          ["M", "C", "Z"].includes(match[0]),
        ),
        `${label}: ${chart.kind} 面积 path 出现 M / C / Z 之外的命令`,
      );
    }

    // 延迟图有内部缺口，端点里混入基线补线坐标；它只校验「所有端点都在
    // 采样槽位上」。没有缺口的线再校验 C 段数 = 采样数 − 1（每对相邻点一段）。
    const expectation =
      chart.kind === "uptime"
        ? { sampleCount: 24, lineIndex: 0 }
        : chart.kind === "rate"
          ? { sampleCount: 12, lineIndex: 1 }
          : chart.kind === "traffic"
            ? { sampleCount: 12, lineIndex: 0 }
            : null;
    if (expectation !== null) {
      const full = chart.linePaths[expectation.lineIndex];
      assert.ok(full, `${label}: ${chart.kind} 缺少完整折线`);
      assert.equal(
        full.curves.length,
        expectation.sampleCount - 1,
        `${label}: ${chart.kind} 的 C 段数应等于采样数 − 1`,
      );
      full.points.forEach((point, index) => {
        const expected =
          (index / (expectation.sampleCount - 1)) * SPARK_WIDTH;
        assert.ok(
          Math.abs(point.x - expected) <= 0.02,
          `${label}: ${chart.kind} 第 ${index} 个采样点 x=${point.x}，应为 ${expected}`,
        );
      });
    }

    const sampleCount = chart.kind === "uptime" ? 24 : 12;
    const slot = SPARK_WIDTH / (sampleCount - 1);
    for (const point of chart.linePaths.flatMap((line) => line.points)) {
      const onSlot = Array.from({ length: sampleCount }, (_, index) =>
        Math.abs(point.x - index * slot) <= 0.02,
      ).some(Boolean);
      // 平滑 + bridgeGaps 下，缺口两侧各留半个采样槽做过渡，端点会落在
      // 半槽位置上（例如 10.91 / 32.73 …），这不是采样点，但必须仍然可解释。
      const onTransition = Array.from(
        { length: sampleCount - 1 },
        (_, index) => Math.abs(point.x - (index + 0.5) * slot) <= 0.02,
      ).some(Boolean);
      assert.ok(
        onSlot || onTransition,
        `${label}: ${chart.kind} 端点 x=${point.x} 不在采样槽位或半槽过渡点上`,
      );
    }
  }

  assertGapBends(label, metrics);
}

/**
 * 缺口过渡验收：缺口两侧各 0.5 个采样槽（`GAP_TRANSITION_SLOTS`），用两端
 * 水平切线的三次贝塞尔弯到 / 离开基线；缺口中间仍然贴底。控制点的横向位移
 * > 0 ⇒ 切线不是竖直的，缺口边缘不会出现 90° 直角（旧版截图里的方波）。
 */
function assertGapBends(label, metrics) {
  for (const chart of metrics.charts) {
    const sampleCount = chart.kind === "uptime" ? 24 : 12;
    const slot = SPARK_WIDTH / (sampleCount - 1);
    const half = slot * GAP_TRANSITION_SLOTS;
    for (const gap of chart.gapPaths) {
      assert.ok(
        gap.curves.length >= 2,
        `${label}: ${chart.kind} 补线没有曲线段`,
      );
      gap.curves.forEach((curve, index) => {
        const from = gap.points[index];
        assert.ok(from, `${label}: ${chart.kind} 补线缺少起点`);
        // 任何一段都不能是竖直线：控制点必须相对端点有横向位移。
        assert.ok(
          Math.abs(curve.c1x - from.x) > 0.01 &&
            Math.abs(curve.c2x - curve.x) > 0.01,
          `${label}: ${chart.kind} 补线出现竖直切线（90° 直角）：${JSON.stringify({
            from,
            curve,
          })}`,
        );
        const fromBase = Math.abs(from.y - BASELINE_Y) <= 0.02;
        const toBase = Math.abs(curve.y - BASELINE_Y) <= 0.02;
        if (fromBase !== toBase) {
          // 落到 / 抬离基线的那一段，横向跨度 = 半个采样槽。
          assert.ok(
            Math.abs(Math.abs(curve.x - from.x) - half) <= 0.03,
            `${label}: ${chart.kind} 缺口过渡横向宽度应为半个采样槽（${half.toFixed(2)}），实测 ${Math.abs(curve.x - from.x).toFixed(2)}`,
          );
          // 两端切线水平：控制点与各自端点同高。
          assert.ok(
            Math.abs(curve.c1y - from.y) <= 0.02 &&
              Math.abs(curve.c2y - curve.y) <= 0.02,
            `${label}: ${chart.kind} 缺口过渡端点切线不是水平的`,
          );
        }
      });
    }
  }
}

function chartPalette(page) {
  return page.evaluate(() => {
    const read = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    return {
      primary: read("--primary"),
      destructive: read("--destructive"),
    };
  });
}

/**
 * 下跌点验收：
 * - 延迟 / 可用率各一个点，位置 = 采样点 viewBox 坐标换算到 CSS 像素；
 * - 点正好落在折线的采样端点上，并且是这一带最低（y 最大）的点；
 * - 直径 5px（半径 2.5px），颜色按语义（可用率 destructive、延迟 primary）；
 * - 只播一次 200ms 淡入；速率 / 流量不标点。
 */
function assertDropMarks(label, metrics, palette, { expected }) {
  const expectedByKind = {
    latency: { index: DROP_LATENCY_INDEX, value: DROP_LATENCY_MS },
    uptime: { index: DROP_UPTIME_INDEX, value: DROP_UPTIME_RATIO },
  };
  for (const kind of ["latency", "uptime"]) {
    const chart = metrics.charts.find((item) => item.kind === kind);
    assert.ok(chart, `${label}: 缺少 ${kind} 图`);
    assert.equal(chart.drops.length, 1, `${label}: ${kind} 应只有一个下跌点`);
    const drop = chart.drops[0];
    const target = expectedByKind[kind];
    assert.equal(drop.index, target.index, `${label}: ${kind} 下跌点下标`);
    assert.ok(
      Math.abs(drop.value - target.value) < 1e-9,
      `${label}: ${kind} 下跌点数值 ${drop.value}，应为 ${target.value}`,
    );
    assert.ok(drop.ratio >= 0.15, `${label}: ${kind} 跌幅 ${drop.ratio} 应 ≥15%`);

    assert.ok(
      Math.abs(drop.width - DROP_DIAMETER) <= 0.01 &&
        Math.abs(drop.height - DROP_DIAMETER) <= 0.01,
      `${label}: ${kind} 圆点应 ${DROP_DIAMETER}px 直径（2.5px 半径），实测 ${drop.width}×${drop.height}`,
    );
    assert.equal(
      drop.color,
      kind === "uptime" ? palette.destructive : palette.primary,
      `${label}: ${kind} 圆点颜色不对`,
    );
    assert.ok(
      Math.abs(
        drop.centerX - (chart.left + (drop.x / SPARK_WIDTH) * chart.width),
      ) <= 0.6,
      `${label}: ${kind} 圆点 x 不在采样点上`,
    );
    assert.ok(
      Math.abs(
        drop.centerY - (chart.top + (drop.y / SPARK_HEIGHT) * chart.height),
      ) <= 0.6,
      `${label}: ${kind} 圆点 y 不在曲线上`,
    );

    const line = chart.linePaths[0];
    assert.ok(
      line.points.some(
        (point) =>
          Math.abs(point.x - drop.x) <= 0.02 &&
          Math.abs(point.y - drop.y) <= 0.02,
      ),
      `${label}: ${kind} 圆点必须落在折线的采样点上`,
    );
    const step = SPARK_WIDTH / (chart.kind === "uptime" ? 23 : 11);
    const nearby = line.points.filter(
      (point) => Math.abs(point.x - drop.x) <= step * 1.01,
    );
    assert.ok(
      nearby.every((point) => point.y <= drop.y + 0.02),
      `${label}: ${kind} 圆点必须是这一带的最低点`,
    );

    if (expected === "animated") {
      assert.equal(
        drop.animationDuration,
        "0.2s",
        `${label}: ${kind} 淡入时长应为 200ms`,
      );
      assert.equal(
        drop.animationIterationCount,
        "1",
        `${label}: ${kind} 只允许淡入一次`,
      );
      assert.notEqual(drop.animationName, "none", `${label}: ${kind} 没有淡入`);
      assert.equal(drop.opacity, "1", `${label}: ${kind} 淡入后应为终态`);
    } else {
      assert.equal(
        drop.animationName,
        "none",
        `${label}: ${kind} reduced-motion 下不应有动画`,
      );
      assert.equal(drop.opacity, "1", `${label}: ${kind} 应直接显示`);
    }
  }

  for (const kind of ["rate", "traffic"]) {
    const chart = metrics.charts.find((item) => item.kind === kind);
    assert.ok(chart, `${label}: 缺少 ${kind} 图`);
    assert.equal(chart.drops.length, 0, `${label}: ${kind} 不应有下跌点`);
  }
}

function sectionGaps(metrics) {
  return metrics.sections.slice(1).map((section, index) => {
    const previous = metrics.sections[index];
    return {
      from: previous.name,
      to: section.name,
      // `hero-region-distribution` 的 pt-3 属于这段内容的内部留白，读数时算进
      // 「统计 → 地区分布」的实际视觉间距，而不是当成 0。
      gap: Number(
        (
          section.rect.top +
          (section.insetTop ?? 0) -
          previous.rect.bottom
        ).toFixed(2),
      ),
    };
  });
}

const MAX_SECTION_GAP = 28;

/**
 * 面积图验收：延迟 / 可用率 / 流量各一片面积，渐变从线色淡到底
 * （顶部 15% → 底部 0），面积色 = 该线的颜色；速率图**没有面积**，
 * 只保留 primary + muted 两条 1.5px 平滑曲线（两条半透明填充并排会糊成色块）。
 */
function assertAreaFills(label, metrics) {
  for (const chart of metrics.charts) {
    const expected = chart.kind === "rate" ? 0 : 1;
    assert.equal(
      chart.areaPaths.length,
      expected,
      `${label}: ${chart.kind} 应有 ${expected} 片面积，实测 ${chart.areaPaths.length}`,
    );
    for (const area of chart.areaPaths) {
      assert.match(area.d, /Z/, `${label}: ${chart.kind} 面积没有闭合`);
      assert.ok(area.gradient, `${label}: ${chart.kind} 面积没有渐变`);
      assert.ok(
        Number.isFinite(area.maxOpacity) &&
          area.maxOpacity > 0 &&
          area.maxOpacity <= 0.15,
        `${label}: ${chart.kind} 面积透明度应 ≤0.15，实测 ${area.maxOpacity}`,
      );
      assert.ok(
        area.stops.every(
          (stop) => stop.color === chart.lineColors[area.series],
        ),
        `${label}: ${chart.kind} series ${area.series} 的面积色没有跟随线色`,
      );
      assert.ok(
        area.stops.some((stop) => stop.opacity === 0),
        `${label}: ${chart.kind} 面积底部没有淡出到透明`,
      );
    }
  }

  const rate = metrics.charts.find((chart) => chart.kind === "rate");
  assert.ok(rate, `${label}: 缺少速率图`);
  assert.equal(
    rate.linePaths.length,
    2,
    `${label}: 速率图应只有上下行两条曲线`,
  );
  assert.deepEqual(
    rate.lineColors.slice(0, 2),
    [metrics.primaryColor, metrics.mutedForeground],
    `${label}: 速率图两条线必须是 primary + muted`,
  );

  const traffic = metrics.charts.find((chart) => chart.kind === "traffic");
  assert.ok(traffic, `${label}: 缺少流量图`);
  assert.equal(
    traffic.areaPaths.length,
    1,
    `${label}: 流量图应有一片累计面积`,
  );
}


/**
 * 四列 KPI 的 1px 竖线：≥md 时 3 条（第 2–4 列左缘外 20px 的 ::before），
 * 390 堆叠时完全隐藏；竖线只属于四列统计区，不伸到标题行 / 地区分布。
 */
function assertKpiDividers(label, metrics) {
  const columns = metrics.columns;
  const wide = metrics.viewport.width >= 768;
  const hidden = (column) =>
    column.divider.position === "static" ||
    column.divider.backgroundColor === "rgba(0, 0, 0, 0)";
  if (!wide) {
    check(
      `${label}: 390 四列堆叠时没有竖线`,
      columns.length === 4 &&
        columns.every(
          (column) =>
            hidden(column) &&
            column.borderLeftWidth === 0 &&
            column.borderRightWidth === 0,
        ),
      JSON.stringify(
        columns.map((column) => [
          column.kpi,
          column.divider.position,
          column.divider.backgroundColor,
          column.borderLeftWidth,
          column.borderRightWidth,
        ]),
      ),
    );
    return;
  }
  const stats = metrics.sections.find((section) => section.name === "stats")
    ?.rect;
  const regions = metrics.sections.find((section) => section.name === "regions")
    ?.rect;
  check(
    `${label}: ≥md 四列之间恰好 3 条 1px 竖线`,
    columns.length === 4 &&
      hidden(columns[0]) &&
      columns.slice(1).every(
        (column) =>
          column.divider.position === "absolute" &&
          column.divider.content !== "none" &&
          column.divider.width === "1px" &&
          column.divider.height === `${column.height}px` &&
          column.divider.left === "-20px" &&
          column.divider.backgroundColor !== "rgba(0, 0, 0, 0)",
      ),
    JSON.stringify(
      columns.map((column) => [
        column.kpi,
        column.divider.position,
        column.divider.width,
        column.divider.height,
        column.divider.left,
        column.divider.backgroundColor,
      ]),
    ),
  );
  check(
    `${label}: 竖线只在四列统计区内（不贯穿标题 / 地区分布）`,
    stats !== undefined &&
      regions !== undefined &&
      columns.every(
        (column) =>
          column.top >= stats.top - 0.5 &&
          column.top + column.height <= stats.top + stats.height + 0.5,
      ) &&
      stats.top + stats.height <= regions.top + 0.5,
    JSON.stringify({
      stats,
      regions,
      columns: columns.map((column) => [
        column.kpi,
        column.top,
        column.height,
      ]),
    }),
  );
}

async function runViewport(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  check(`${label}: 主题已应用`, metrics.theme === theme, metrics.theme);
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
  check(
    `${label}: 四张迷你图都在`,
    metrics.charts.length === 4 &&
      metrics.charts.every((chart) => chart.state === "ready"),
    JSON.stringify(metrics.charts.map((chart) => [chart.kind, chart.state])),
  );
  check(
    `${label}: 折线与补线保持 1.5px`,
    metrics.charts.every(
      (chart) =>
        chart.lineWidths.length >= 1 &&
        chart.lineWidths.every((width) => Math.abs(width - 1.5) <= 0.01) &&
        chart.gapWidths.every((width) => Math.abs(width - 1.5) <= 0.01),
    ),
    JSON.stringify(
      metrics.charts.map((chart) => [
        chart.kind,
        chart.lineWidths,
        chart.gapWidths,
      ]),
    ),
  );
  check(
    `${label}: 截图时没有 hover / tooltip`,
    metrics.tooltipCount === 0,
    String(metrics.tooltipCount),
  );

  // 无论断点，折线都不能断；补线水平段必须落在基线。
  assertChartContinuity(label, metrics);
  // 相邻采样点之间必须是单调三次曲线（M / C），不是阶梯 / 折线。
  assertSmoothCurves(label, metrics);
  // 四张图都有面积填充，透明度 ≤15%，颜色跟随各自的线色。
  assertAreaFills(label, metrics);
  check(
    `${label}: 默认数据没有显著下跌点`,
    metrics.charts.every((chart) => chart.drops.length === 0),
    JSON.stringify(metrics.charts.map((chart) => [chart.kind, chart.drops.length])),
  );
  // 卡片三段（标题 / 统计 / 地区分布）之间不超过 28px。
  const gaps = sectionGaps(metrics);
  metrics.sectionGaps = gaps;
  check(
    `${label}: 卡片三段间距 ≤${MAX_SECTION_GAP}px`,
    gaps.length === 2 &&
      gaps.every(
        (item) => item.gap >= 0 && item.gap <= MAX_SECTION_GAP,
      ),
    JSON.stringify(gaps),
  );

  check(
    `${label}: 12 个有节点的国家 / 陆地点阵已采样`,
    metrics.globeNodes === "12" && metrics.landSamples > 2_000,
    JSON.stringify({
      nodes: metrics.globeNodes,
      samples: metrics.landSamples,
    }),
  );
  check(
    `${label}: 汇总节点（JP）与 2.4s 呼吸环`,
    metrics.globeSummary === "JP" &&
      metrics.globeBreathe === "on" &&
      metrics.globeBreathPeriod === "2400",
    JSON.stringify({
      summary: metrics.globeSummary,
      breathe: metrics.globeBreathe,
      period: metrics.globeBreathPeriod,
    }),
  );

  check(
    `${label}: 图例 tags = 状态点 + 大洲名 + 在线/总数（11px、单行）`,
    metrics.regionLabelsList.length > 0 &&
      metrics.regionLabelsList.every(
        (item) =>
          item.fontSize === "11px" &&
          item.whiteSpace === "nowrap" &&
          item.dot !== null &&
          (item.text ?? "").includes(`${item.online}/${item.total}`),
      ),
    JSON.stringify(
      metrics.regionLabelsList.map((item) => [
        item.continent,
        item.fontSize,
        item.dot,
        item.text,
      ]),
    ),
  );
  // 文字与条彻底分离：标题和 tags 都在条的上面，tags 的 bottom ≤ 条 top。
  check(
    `${label}: 标题 + tags 在条上方，标签与条无重叠`,
    metrics.regionHeader !== null &&
      metrics.regionTitle !== null &&
      metrics.regionLabelRow !== null &&
      metrics.regionBar !== null &&
      metrics.regionLabelsList.length > 0 &&
      metrics.regionTitle.top >= metrics.regionHeader.top - 0.5 &&
      metrics.regionLabelRow.top >= metrics.regionHeader.top - 0.5 &&
      Math.abs(metrics.regionTitle.top - metrics.regionLabelRow.top) <= 2 &&
      metrics.regionTitle.right <= metrics.regionLabelRow.left + 0.5 &&
      metrics.regionLabelsList.every(
        (item) => item.bottom <= metrics.regionBar.top - 0.5,
      ),
    JSON.stringify({
      header: metrics.regionHeader,
      title: metrics.regionTitle,
      labelRow: metrics.regionLabelRow,
      labels: metrics.regionLabelsList.map((item) => [
        item.continent,
        item.top,
        item.bottom,
      ]),
      bar: metrics.regionBar,
    }),
  );
  check(
    `${label}: 条整宽（= 地区分布内容宽）、圆角、段间 1px 背景色缝`,
    metrics.regionBar !== null &&
      metrics.regionChips !== null &&
      Math.abs(metrics.regionBar.width - metrics.regionChips.width) <= 1 &&
      metrics.regionBarRadius !== "0px" &&
      Math.abs(metrics.regionBar.height - REGION_SEGMENT_HEIGHT) <= 0.5,
    JSON.stringify({
      bar: metrics.regionBar,
      row: metrics.regionChips,
      radius: metrics.regionBarRadius,
      height: metrics.regionBar.height,
    }),
  );
  const aligned = metrics.regionLabelsList.filter((item, index) => {
    const segment = metrics.regionSegmentsList[index];
    return (
      segment !== undefined &&
      Math.abs(item.left - segment.left) <= 1 &&
      Math.abs(item.width - segment.width) <= 1
    );
  });
  if (width >= 1024) {
    check(
      `${label}: tags 不再按段宽对齐`,
      aligned.length === 0 &&
        metrics.regionLabelsList.every(
          (item) => item.borderRightWidth === 0,
        ) &&
        new Set(metrics.regionLabelRows.map((top) => Math.round(top))).size ===
          1,
      JSON.stringify({
        aligned,
        widths: metrics.regionLabelsList.map((item) => item.width),
        tops: metrics.regionLabelRows,
      }),
    );
  } else {
    check(
      `${label}: 390 tags 换行且标题仍在首行，不溢出`,
      new Set(metrics.regionLabelRows.map((top) => Math.round(top))).size >= 2 &&
        metrics.regionTitle !== null &&
        Math.abs(
          metrics.regionTitle.top -
            Math.min(...metrics.regionLabelRows),
        ) <= 2 &&
        metrics.scrollWidth <= metrics.viewport.width + 1,
      JSON.stringify({
        title: metrics.regionTitle,
        rows: metrics.regionLabelRows,
        scrollWidth: metrics.scrollWidth,
        viewport: metrics.viewport.width,
      }),
    );
  }

  // ---- 固定高度数值区 / 速率单行（390 两行）/ 流量辅助行单行 ----
  check(
    `${label}: 四列数值区固定 48px（主数值 + 1 行辅助）`,
    metrics.columns.length === 4 &&
      metrics.columns.every(
        (column) =>
          Math.abs((column.fixedHeight ?? 0) - 48) <= 0.5 &&
          column.valueRow !== null &&
          column.valueRow.height > 0 &&
          column.valueRow.height <= 48,
      ),
    JSON.stringify(
      metrics.columns.map((column) => [
        column.kpi,
        column.fixedHeight,
        column.valueRow?.height,
      ]),
    ),
  );
  const trafficColumn = metrics.columns.find(
    (column) => column.kpi === "traffic",
  );
  check(
    `${label}: 流量辅助行强制单行（nowrap + 截断，高度 = 1 行）`,
    trafficColumn?.subrow !== null &&
      trafficColumn?.subrow !== undefined &&
      trafficColumn.subrow.whiteSpace === "nowrap" &&
      trafficColumn.subrow.overflow === "hidden" &&
      trafficColumn.subrow.height <= 14 &&
      trafficColumn.subrow.bottom <=
        (trafficColumn.fixed?.bottom ?? 0) + 0.5,
    JSON.stringify(trafficColumn?.subrow ?? null),
  );
  const rateColumn = metrics.columns.find((column) => column.kpi === "rate");
  check(
    `${label}: 速率数字 20px、上行 muted、两方向 tabular-nums`,
    rateColumn !== undefined &&
      rateColumn.rateRows.length === 2 &&
      rateColumn.rateRows[0].direction === "rx" &&
      rateColumn.rateRows[1].direction === "tx" &&
      rateColumn.rateRows[1].muted === "true" &&
      rateColumn.rateRows[0].muted === "false" &&
      rateColumn.rateRows.every(
        (row) =>
          row.fontSize === 20 &&
          row.fontVariantNumeric === "tabular-nums",
      ) &&
      rateColumn.rateRows[1].color !== rateColumn.rateRows[0].color,
    JSON.stringify(rateColumn?.rateRows ?? null),
  );
  if (width >= 640) {
    check(
      `${label}: 速率单行（↓ 与 ↑ 同一水平线，不换行）`,
      rateColumn !== undefined &&
        Math.abs(rateColumn.rateRows[0].top - rateColumn.rateRows[1].top) <=
          1 &&
        rateColumn.rateRows[0].right <= rateColumn.rateRows[1].left + 0.5 &&
        (rateColumn.rateRows[1].left - rateColumn.rateRows[0].right) <= 12,
      JSON.stringify(rateColumn?.rateRows ?? null),
    );
  } else {
    check(
      `${label}: 390 速率回退两行（↓ 在上、↑ 在下、左对齐）`,
      rateColumn !== undefined &&
        rateColumn.rateRows[0].bottom <= rateColumn.rateRows[1].top + 0.5 &&
        Math.abs(rateColumn.rateRows[0].left - rateColumn.rateRows[1].left) <=
          0.5,
      JSON.stringify(rateColumn?.rateRows ?? null),
    );
  }

  // ---- 顶部口径与筛选 Tab 完全一致 ----
  const tabCounts = Object.fromEntries(
    (metrics.filterCounts ?? []).map((button) => [
      button.label,
      Number((button.text ?? "").match(/(\d+)\s*$/)?.[1] ?? NaN),
    ]),
  );
  const headlineStats = metrics.headlineStats;
  const capsule = metrics.headlineCapsule;
  const headlineCounts = capsule?.counts ?? [];
  const countByKind = Object.fromEntries(
    headlineCounts.map((item) => [item.kind, item]),
  );
  check(
    `${label}: 顶部数字 = 筛选 Tab 数字（在线/异常/离线/总数）`,
    headlineStats !== null &&
      Number.isFinite(tabCounts["在线"]) &&
      headlineStats.online === tabCounts["在线"] &&
      headlineStats.abnormal === tabCounts["异常"] &&
      headlineStats.offline === tabCounts["离线"] &&
      headlineStats.total === tabCounts["全部"] &&
      countByKind.online?.value === tabCounts["在线"] &&
      countByKind.abnormal?.value === tabCounts["异常"] &&
      countByKind.offline?.value === tabCounts["离线"],
    JSON.stringify({ headlineStats, tabCounts, headlineCounts }),
  );
  check(
    `${label}: 胶囊结构 = 定性 → 分隔线 → 计数（异常>0 含降级）→ 无低可用率徽章`,
    capsule !== null &&
      headlineStats !== null &&
      capsule.order[0] === "verdict" &&
      capsule.order[1] === "separator" &&
      capsule.order[2] === "counts" &&
      capsule.order.length === 3 &&
      capsule.separators === 1 &&
      capsule.verdict.kind === "partial" &&
      capsule.verdict.text === zh.publicStatus.hero.verdictPartial &&
      Number(capsule.verdict.fontWeight) >= 600 &&
      headlineCounts.map((item) => item.kind).join(",") ===
        "online,abnormal,offline" &&
      headlineCounts.every(
        (item) =>
          Number(item.numberFontWeight) >= 600 &&
          item.labelColor === metrics.mutedForeground &&
          item.dot !== null,
      ) &&
      capsule.badge === null &&
      headlineStats.lowAvailability === 0,
    JSON.stringify({
      order: capsule?.order,
      verdict: capsule?.verdict,
      counts: headlineCounts,
      badge: capsule?.badge,
    }),
  );
  check(
    `${label}: 异常为 0 时不显示降级项（本 fixture 异常为 2，应有降级项）`,
    headlineStats?.abnormal === 2 &&
      countByKind.abnormal !== undefined &&
      countByKind.abnormal.text.includes("降级"),
    JSON.stringify({ abnormal: headlineStats?.abnormal, counts: headlineCounts }),
  );

  const expectedUnitSize = width >= 1024 ? 12 : 11;
  check(
    `${label}: KPI 单位 11px（速率）/ 12px（其余，390 下 11px）、muted、不换行`,
    metrics.columns.length === 4 &&
      metrics.columns.every(
        (column) =>
          column.unitFontSize ===
            (column.kpi === "rate" ? 11 : expectedUnitSize) &&
          column.unitWhiteSpace === "nowrap" &&
          (column.unitText ?? "").trim().length > 0,
      ),
    JSON.stringify(
      metrics.columns.map((column) => [
        column.kpi,
        column.unitText,
        column.unitFontSize,
        column.unitWhiteSpace,
      ]),
    ),
  );

  await captureLocator(
    page.locator('[data-slot="hero-kpi-grid"]'),
    `kpi-grid-${width}-${theme}`,
  );

  if (width >= 1024) {
    assertKpiDividers(label, metrics);
    const widths = metrics.columns.map((column) => column.width);
    check(
      `${label}: 四列等分（最大差 ≤2px）`,
      widths.length === 4 &&
        Math.max(...widths) - Math.min(...widths) <= 2,
      JSON.stringify(widths),
    );
    const gaps = metrics.columns
      .slice(1)
      .map((column, index) =>
        Number((column.left - metrics.columns[index].right).toFixed(2)),
      );
    check(
      `${label}: 列距 32–44px`,
      gaps.length === 3 && gaps.every((gap) => gap >= 32 && gap <= 44),
      JSON.stringify(gaps),
    );
    const gridWidth = metrics.columns[3].right - metrics.columns[0].left;
    check(
      `${label}: 四列铺满卡片内容宽度（误差 ≤2px）`,
      Math.abs(metrics.columns[0].left - metrics.kpiSection.left) <= 2 &&
        Math.abs(metrics.columns[3].right - metrics.kpiSection.right) <= 2 &&
        Math.abs(gridWidth - metrics.contentWidth) <= 2,
      JSON.stringify({
        gridWidth,
        contentWidth: metrics.contentWidth,
        kpiSection: metrics.kpiSection,
        firstColumnLeft: metrics.columns[0].left,
        lastColumnRight: metrics.columns[3].right,
      }),
    );
    check(
      `${label}: 数值字号 24px（速率 20px）`,
      metrics.columns.every(
        (column) =>
          column.valueFontSize ===
          (column.kpi === "rate" ? 20 : VALUE_FONT_1440),
      ),
      JSON.stringify(
        metrics.columns.map((column) => [
          column.kpi,
          column.valueFontSize,
        ]),
      ),
    );
    check(
      `${label}: 标签 / 数值 / 趋势线左对齐`,
      metrics.columns.every((column) => {
        const anchor =
          column.kpi === "rate" ? column.rateFlowLeft : column.valueLeft;
        return (
          Math.abs(column.labelLeft - column.left) <= 0.5 &&
          Math.abs(anchor - column.left) <= 0.5 &&
          Math.abs(column.chart.left - column.left) <= 0.5
        );
      }),
      JSON.stringify(
        metrics.columns.map((column) => ({
          kpi: column.kpi,
          columnLeft: column.left,
          labelLeft: column.labelLeft,
          valueLeft: column.valueLeft,
          rateFlowLeft: column.rateFlowLeft,
          chartLeft: column.chart?.left,
        })),
      ),
    );
    check(
      `${label}: 趋势线宽度跟随列宽`,
      metrics.columns.every(
        (column) =>
          column.chart !== null &&
          Math.abs(column.chart.width - column.width) <= 0.5,
      ),
      JSON.stringify(
        metrics.columns.map((column) => [column.kpi, column.chart?.width, column.width]),
      ),
    );
    const chartTops = metrics.columns.map((column) => column.chart.top);
    const chartBottoms = metrics.columns.map((column) => column.chart.bottom);
    check(
      `${label}: 四张趋势图 top 差 ≤1px、bottom 差 ≤1px`,
      chartTops.length === 4 &&
        Math.max(...chartTops) - Math.min(...chartTops) <= 1 &&
        Math.max(...chartBottoms) - Math.min(...chartBottoms) <= 1,
      JSON.stringify({ chartTops, chartBottoms }),
    );

    const traffic = metrics.columns.find((column) => column.kpi === "traffic");
    check(
      `${label}: 第四块显示今日流量 / 累计副行`,
      traffic !== undefined &&
        traffic.trafficToday === String(PUBLIC_STATUS.summary.traffic_today) &&
        traffic.trafficTotal === String(PUBLIC_STATUS.summary.traffic_month) &&
        (traffic.valueText ?? "").replace(/\s/g, "") ===
          formatByteValue(PUBLIC_STATUS.summary.traffic_today).replace(
            /\s/g,
            "",
          ) &&
        (traffic.subvalueText ?? "").includes(
          formatByteValue(PUBLIC_STATUS.summary.traffic_month),
        ),
      JSON.stringify({
        todayAttr: traffic?.trafficToday,
        totalAttr: traffic?.trafficTotal,
        valueText: traffic?.valueText,
        subvalueText: traffic?.subvalueText,
        expectedToday: formatByteValue(PUBLIC_STATUS.summary.traffic_today),
        expectedTotal: formatByteValue(PUBLIC_STATUS.summary.traffic_month),
      }),
    );

    check(
      `${label}: 最忙节点收成 badge（CpuIcon + 最高负载 + 节点名 + (load)）`,
      metrics.busiest !== null &&
        metrics.busiest.icon !== null &&
        (metrics.busiest.text ?? "").includes("最高负载") &&
        metrics.busiest.name !== null &&
        (metrics.busiest.text ?? "").includes(metrics.busiest.name) &&
        metrics.busiest.load !== null &&
        metrics.busiest.load.text === `(${metrics.busiest.loadValue})`,
      JSON.stringify(metrics.busiest),
    );
    check(
      `${label}: 最高负载与状态胶囊同一行、右对齐`,
      metrics.busiest !== null &&
        metrics.headline !== null &&
        metrics.headlineRow !== null &&
        metrics.busiest.left >= metrics.headline.right - 0.5 &&
        metrics.busiest.top < metrics.headline.bottom - 0.5 &&
        metrics.busiest.bottom > metrics.headline.top + 0.5 &&
        metrics.busiest.right <= metrics.headlineRow.right + 0.5,
      JSON.stringify({
        busiest: metrics.busiest,
        headline: metrics.headline,
        row: metrics.headlineRow,
      }),
    );
    check(
      `${label}: badge 背景 muted/40、6px 圆角、11px、负载 warning 色`,
      metrics.busiest !== null &&
        metrics.busiest.borderRadius === "6px" &&
        metrics.busiest.fontSize === "11px" &&
        metrics.busiest.background !== "rgba(0, 0, 0, 0)" &&
        metrics.busiest.load !== null &&
        metrics.busiest.load.color === metrics.warningColor,
      JSON.stringify({
        background: metrics.busiest?.background,
        radius: metrics.busiest?.borderRadius,
        fontSize: metrics.busiest?.fontSize,
        load: metrics.busiest?.load,
        warning: metrics.warningColor,
      }),
    );

    check(
      `${label}: 堆叠条每段对应一个大洲（${REGION_SEGMENT_HEIGHT}px 高）`,
      metrics.regionSegmentsList.length === GROUPS.length &&
        metrics.regionBar !== null &&
        Math.abs(
          metrics.regionBar.height - REGION_SEGMENT_HEIGHT,
        ) <= 0.5 &&
        metrics.regionSegmentsList.every(
          (segment, index) =>
            Math.abs(
              segment.borderRightWidth -
                (index < metrics.regionSegmentsList.length - 1
                  ? REGION_SEGMENT_GAP
                  : 0),
            ) <= 0.1,
        ),
      JSON.stringify({
        rendered: metrics.regionSegmentsList.length,
        expected: GROUPS.length,
        bar: metrics.regionBar,
        gaps: metrics.regionSegmentsList.map((segment) => segment.borderRightWidth),
      }),
    );
    check(
      `${label}: 段按节点数降序，在线/总数与聚合一致`,
      metrics.regionSegmentsList.every((segment, index) => {
        const expected = GROUPS[index];
        return (
          expected !== undefined &&
          segment.continent === expected.continent &&
          segment.total === expected.total &&
          segment.online === expected.online &&
          typeof segment.ariaLabel === "string" &&
          segment.ariaLabel.includes(`${expected.online}`) &&
          segment.ariaLabel.includes(`${expected.total}`)
        );
      }),
      JSON.stringify(
        metrics.regionSegmentsList.map((segment) => [
          segment.continent,
          segment.total,
          segment.online,
        ]),
      ),
    );
    check(
      `${label}: 段宽比例 = 节点占比（误差 ≤1%）`,
      metrics.regionBar !== null &&
        metrics.regionSegmentsList.length === SEGMENTS.length &&
        metrics.regionSegmentsList.every(
          (segment, index) =>
            Math.abs(
              segment.width / metrics.regionBar.width -
                SEGMENTS[index].share,
            ) <= 0.01,
        ),
      JSON.stringify(
        metrics.regionSegmentsList.map((segment, index) => [
          segment.continent,
          Number((segment.width / metrics.regionBar.width).toFixed(4)),
          Number(SEGMENTS[index].share.toFixed(4)),
        ]),
      ),
    );
    check(
      `${label}: 条段只用品牌色阶（--primary 0.85→0.18），没有 warning / destructive 底色`,
      metrics.regionSegmentsList.every((segment, index) => {
        const expected =
          metrics.regionRampColors[
            Math.min(index, metrics.regionRampColors.length - 1)
          ];
        return (
          segment.fill === "primary" &&
          segment.ramp ===
            REGION_SEGMENT_RAMP[
              Math.min(index, REGION_SEGMENT_RAMP.length - 1)
            ] &&
          segment.background === expected &&
          segment.background !== "rgba(0, 0, 0, 0)"
        );
      }),
      JSON.stringify({
        segments: metrics.regionSegmentsList.map((segment, index) => [
          segment.continent,
          segment.status,
          segment.fill,
          segment.ramp,
          segment.background,
          metrics.regionRampColors[
            Math.min(index, metrics.regionRampColors.length - 1)
          ],
        ]),
        ramp: REGION_SEGMENT_RAMP,
      }),
    );
    check(
      `${label}: 三档健康状态同屏，但只由圆点表达`,
      new Set(metrics.regionSegmentsList.map((segment) => segment.status))
        .size >= 3 &&
        new Set(metrics.regionLabelsList.map((item) => item.dot)).size === 3 &&
        metrics.regionLabelsList.every(
          (item) => item.dot === metrics.regionStatusColors?.[item.status],
        ),
      JSON.stringify({
        statuses: metrics.regionSegmentsList.map((segment) => [
          segment.continent,
          segment.status,
        ]),
        dots: metrics.regionLabelsList.map((item) => [item.status, item.dot]),
      }),
    );
    check(
      `${label}: tags 与段一一对应（颜色/数字），但宽度不按占比`,
      metrics.regionLabelsList.length === metrics.regionSegmentsList.length &&
        metrics.regionLabelsList.every((item, index) => {
          const segment = metrics.regionSegmentsList[index];
          return (
            segment !== undefined &&
            item.continent === segment.continent &&
            item.status === segment.status &&
            item.online === segment.online &&
            item.total === segment.total &&
            item.borderRightWidth === 0
          );
        }),
      JSON.stringify({
        labels: metrics.regionLabelsList.map((item) => [
          item.continent,
          item.left,
          item.width,
        ]),
        segments: metrics.regionSegmentsList.map((segment) => [
          segment.continent,
          segment.left,
          segment.width,
        ]),
      }),
    );
    const tracks = (metrics.heroGrid?.gridTemplateColumns ?? "")
      .split(" ")
      .map((track) => Number.parseFloat(track))
      .filter((size) => Number.isFinite(size));
    const lastTrackCenter =
      metrics.hero !== null && tracks.length === 4
        ? metrics.hero.right - tracks[3] / 2
        : Number.NaN;
    check(
      `${label}: 地球定尺 240×240 并在最后一列居中`,
      metrics.disc !== null &&
        metrics.frame !== null &&
        Math.abs(metrics.disc.width - 240) <= 1 &&
        Math.abs(metrics.disc.height - 240) <= 1 &&
        tracks.length === 4 &&
        Math.abs(
          (metrics.frame.left + metrics.frame.right) / 2 - lastTrackCenter,
        ) <= 1,
      JSON.stringify({
        disc: metrics.disc,
        frame: metrics.frame,
        tracks,
        lastTrackCenter,
      }),
    );
    check(
      `${label}: 页头高度 ≤240px（实测 ${metrics.hero?.height}px）`,
      metrics.hero !== null &&
        metrics.card !== null &&
        metrics.hero.height <= 240.5 &&
        metrics.card.height <= 240.5,
      JSON.stringify({ hero: metrics.hero, card: metrics.card }),
    );
    check(
      `${label}: 卡片右缘 = 第 3 张服务器卡右缘 + ${CARD_FADE_EXTEND}px（≤1px）`,
      metrics.card !== null &&
        metrics.serverCards[2] !== null &&
        Math.abs(
          metrics.card.right - metrics.serverCards[2].right - CARD_FADE_EXTEND,
        ) <= 1,
      JSON.stringify({
        cardRight: metrics.card?.right,
        thirdServerCardRight: metrics.serverCards[2]?.right,
        extend: CARD_FADE_EXTEND,
      }),
    );
    check(
      `${label}: 卡片高度不超过地球（240px）`,
      metrics.card !== null &&
        metrics.disc !== null &&
        metrics.card.height <= metrics.disc.height + 1 &&
        metrics.card.height <= 240.5,
      JSON.stringify({
        cardHeight: metrics.card?.height,
        discHeight: metrics.disc?.height,
      }),
    );
    check(
      `${label}: 地球不再绝对定位`,
      metrics.globePosition !== "absolute",
      metrics.globePosition,
    );
    const overlap =
      metrics.card !== null && metrics.stage !== null
        ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
        : null;
    check(
      `${label}: 卡片向右与球区重叠 ${overlap ?? "—"}px（32–48px）`,
      overlap !== null &&
        overlap >= CARD_GLOBE_OVERLAP_MIN &&
        overlap <= CARD_GLOBE_OVERLAP_MAX,
      JSON.stringify({
        cardRight: metrics.card?.right,
        stageLeft: metrics.stage?.left,
        overlap,
      }),
    );

    await captureCard(page, `hero-${width}-${theme}`);
    await capturePage(page, `viewport-${width}-${theme}`);
  } else {
    assertKpiDividers(label, metrics);
    const ys = metrics.columns.map((column) => column.top);
    check(
      `${label}: 390 四列堆叠`,
      ys.length === 4 &&
        ys[0] < ys[1] &&
        ys[1] < ys[2] &&
        ys[2] < ys[3],
      JSON.stringify(ys),
    );
    check(
      `${label}: 390 四行同宽同左边缘`,
      metrics.columns.every(
        (column) =>
          Math.abs(column.left - metrics.columns[0].left) <= 1 &&
          Math.abs(column.width - metrics.columns[0].width) <= 1,
      ),
      JSON.stringify(metrics.columns.map((column) => [column.left, column.width])),
    );
    // 390 四列是堆叠的四行（不是四条并排轨道），图表跟随各自行垂直居中；
    // 数值区都是 48px，所以「值 → 图」的相对位置四行一致。
    check(
      `${label}: 390 每行面积图在行内垂直居中（误差 ≤1px）`,
      metrics.columns.every(
        (column) =>
          column.chart !== null &&
          Math.abs(
            column.chart.top +
              column.chart.height / 2 -
              (column.top +
                column.paddingTop +
                (column.height - column.paddingTop - column.paddingBottom) / 2),
          ) <= 1,
      ),
      JSON.stringify(
        metrics.columns.map((column) => [
          column.kpi,
          column.chart?.top,
          column.chart?.height,
          column.top,
          column.height,
        ]),
      ),
    );
    check(
      `${label}: 390 最高负载换到胶囊下方并居中`,
      metrics.busiest !== null &&
        metrics.headline !== null &&
        metrics.headlineRow !== null &&
        metrics.busiest.top >= metrics.headline.bottom - 0.5 &&
        Math.abs(
          (metrics.busiest.left + metrics.busiest.right) / 2 -
            (metrics.headlineRow.left + metrics.headlineRow.right) / 2,
        ) <= 1,
      JSON.stringify({
        busiest: metrics.busiest,
        headline: metrics.headline,
        row: metrics.headlineRow,
      }),
    );
    check(
      `${label}: 390 地球 200px`,
      metrics.disc !== null &&
        Math.abs(metrics.disc.width - 200) <= 1 &&
        Math.abs(metrics.disc.height - 200) <= 1,
      JSON.stringify(metrics.disc),
    );
    check(
      `${label}: 390 地球在卡片下方水平居中`,
      metrics.hero !== null &&
        metrics.frame !== null &&
        Math.abs(
          (metrics.frame.left + metrics.frame.right) / 2 -
            (metrics.hero.left + metrics.hero.right) / 2,
        ) <= 1,
      JSON.stringify({ hero: metrics.hero, frame: metrics.frame }),
    );
    await captureCard(page, `hero-${width}-${theme}`);
    await capturePage(page, `page-${width}-${theme}`, { fullPage: true });
  }

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 中间断点的回归：lg（1024）与 xl（1280）卡片都与 240px 地球同排，
 * 这两档最容易出现「三段 + 间距超出卡片高度被 overflow-hidden 裁掉」。
 * 只量不截图，断言间距 ≤28px、三段完整落在卡片内、四列仍等分铺满。
 */
async function runBreakpoint(browser, base, width) {
  const label = `${width}/dark-breakpoint`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height: 900,
    theme: "dark",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertKpiDividers(label, metrics);
  assertSmoothCurves(label, metrics);
  const gaps = sectionGaps(metrics);
  metrics.sectionGaps = gaps;
  check(
    `${label}: 卡片三段间距 ≤${MAX_SECTION_GAP}px`,
    gaps.length === 2 &&
      gaps.every((item) => item.gap >= 0 && item.gap <= MAX_SECTION_GAP),
    JSON.stringify(gaps),
  );
  check(
    `${label}: 地球 240×240、页头高度 ≤240px`,
    metrics.disc !== null &&
      metrics.hero !== null &&
      Math.abs(metrics.disc.width - 240) <= 1 &&
      Math.abs(metrics.disc.height - 240) <= 1 &&
      metrics.hero.height <= 240.5,
    JSON.stringify({ disc: metrics.disc, hero: metrics.hero }),
  );
  check(
    `${label}: 三段都完整落在卡片内（不被 overflow-hidden 裁掉）`,
    metrics.headline !== null &&
      metrics.regionChips !== null &&
      metrics.headline.top >= metrics.card.top - 0.5 &&
      metrics.regionChips.bottom <= metrics.card.bottom + 0.5 &&
      metrics.headline.top - metrics.card.top >= 16 &&
      metrics.card.bottom - metrics.regionChips.bottom >= 16,
    JSON.stringify({
      card: metrics.card,
      headlineTop: metrics.headline?.top,
      regionsBottom: metrics.regionChips?.bottom,
    }),
  );
  check(
    `${label}: 四列等分铺满内容宽度`,
    metrics.columns.length === 4 &&
      Math.abs(metrics.columns[0].left - metrics.kpiSection.left) <= 2 &&
      Math.abs(metrics.columns[3].right - metrics.kpiSection.right) <= 2 &&
      Math.max(...metrics.columns.map((column) => column.width)) -
        Math.min(...metrics.columns.map((column) => column.width)) <=
        2,
    JSON.stringify(
      metrics.columns.map((column) => [column.left, column.width]),
    ),
  );
  check(
    `${label}: 没有横向溢出`,
    metrics.scrollWidth <= metrics.viewport.width + 1,
    JSON.stringify({
      scrollWidth: metrics.scrollWidth,
      viewport: metrics.viewport.width,
    }),
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 面积图 3x 特写：四张迷你图并排（看等分列宽 + 面积），再单独拍速率图
 * （上下行两片面积叠在一起时仍然透）与流量累计图。亮暗各一组。
 */
async function runAreaCloseup(browser, base, theme) {
  const label = `1440/${theme}-area`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertAreaFills(label, metrics);
  assertSmoothCurves(label, metrics);
  const gaps = sectionGaps(metrics);
  metrics.sectionGaps = gaps;
  check(
    `${label}: 卡片三段间距 ≤${MAX_SECTION_GAP}px`,
    gaps.length === 2 &&
      gaps.every((item) => item.gap >= 0 && item.gap <= MAX_SECTION_GAP),
    JSON.stringify(gaps),
  );

  await captureLocator(
    page.locator('[data-slot="hero-kpi-grid"]'),
    `area-charts-1440-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="latency"]'),
    `unit-scale-1440-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="rate"]'),
    `rate-line-closeup-1440-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-headline-row"]'),
    `headline-busiest-1440-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="traffic"]'),
    `area-traffic-closeup-1440-${theme}`,
  );
  check(
    `${label}: 特写里没有 hover`,
    metrics.tooltipCount === 0,
    String(metrics.tooltipCount),
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 图例 tags + 悬停国家明细：悬停第一段（fixture 里是亚洲），断言
 * 浮层行数 = min(8, 国家数)、每行都有「在线/总数」，并截下 tags 行 + 浮层。
 * 亮暗各一组。
 */
async function runRegionDetail(browser, base, theme) {
  const label = `1440/${theme}-region-detail`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    deviceScaleFactor: 2,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  const expected = SEGMENTS[0].group;
  const segment = page.locator("[data-region-segment]").first();
  await segment.hover();
  await page.waitForSelector("[data-region-detail]", { timeout: 3_000 });
  const detail = page.locator("[data-region-detail]");
  const detailMetrics = await detail.evaluate((element) => {
    const rows = [...element.querySelectorAll("[data-region-detail-row]")];
    return {
      continent: element.getAttribute("data-region-detail-continent"),
      countryCount: Number(
        element.getAttribute("data-region-detail-country-count"),
      ),
      mode: document
        .querySelector("[data-region-tooltip-mode]")
        ?.getAttribute("data-region-tooltip-mode"),
      rows: rows.map((row) => {
        const fill = row.querySelector("[data-region-mini-fill]");
        return {
          country: row.getAttribute("data-region-detail-country"),
          online: Number(row.getAttribute("data-region-detail-online")),
          total: Number(row.getAttribute("data-region-detail-total")),
          text: row.textContent,
          flag: row.querySelector("[data-region-flag]")?.textContent ?? "",
          miniFill: fill ? parseFloat(fill.style.width) : null,
        };
      }),
      more: element.querySelector("[data-region-detail-more]")?.textContent ?? null,
    };
  });
  report.metrics[`${label}-detail`] = detailMetrics;

  check(
    `${label}: 悬停展开的是第一枚大洲 chip 的国家明细`,
    detailMetrics.continent === expected.continent &&
      detailMetrics.countryCount === expected.countries.length,
    JSON.stringify({
      continent: detailMetrics.continent,
      countryCount: detailMetrics.countryCount,
      expected: expected.continent,
      expectedCountries: expected.countries.length,
    }),
  );
  check(
    `${label}: 明细行数 = min(8, 国家数)`,
    detailMetrics.rows.length === Math.min(8, expected.countries.length),
    JSON.stringify({
      rows: detailMetrics.rows.length,
      expected: Math.min(8, expected.countries.length),
    }),
  );
  check(
    `${label}: 每行都是国家名 + 在线/总数`,
    detailMetrics.rows.every((row) => {
      const match = expected.countries.find(
        (country) => (country.country ?? "ungrouped") === row.country,
      );
      return (
        match !== undefined &&
        row.online === match.online &&
        row.total === match.total &&
        (row.text ?? "").includes(`${match.online}/${match.total}`)
      );
    }),
    JSON.stringify(detailMetrics.rows),
  );
  check(
    `${label}: 悬停段时 tooltip 只显示该大洲的国家明细`,
    detailMetrics.mode === "country",
    String(detailMetrics.mode),
  );
  check(
    `${label}: 明细每行都有国旗与在线比例迷你条`,
    detailMetrics.rows.every(
      (row) =>
        row.flag !== "" &&
        row.miniFill !== null &&
        Math.abs(row.miniFill - (row.online / row.total) * 100) <= 1,
    ),
    JSON.stringify(
      detailMetrics.rows.map((row) => [row.country, row.flag, row.miniFill]),
    ),
  );

  const detailBox = await detail.boundingBox();
  const row = metrics.regionChips;
  if (detailBox !== null && row !== null) {
    const x = Math.max(
      0,
      Math.min(row.left, detailBox.x) - 12,
    );
    const y = Math.max(0, detailBox.y - 12);
    const right = Math.min(
      metrics.viewport.width,
      Math.max(row.right, detailBox.x + detailBox.width) + 12,
    );
    const bottom = Math.min(
      metrics.viewport.height,
      Math.max(row.bottom, detailBox.y + detailBox.height) + 12,
    );
    await page.screenshot({
      path: resolve(OUT, `region-detail-hover-1440-${theme}.png`),
      animations: "disabled",
      clip: {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      },
    });
    report.shots.push({
      name: `region-detail-hover-1440-${theme}`,
      file: `region-detail-hover-1440-${theme}.png`,
    });
  }
  await captureLocator(detail, `region-detail-tooltip-1440-${theme}`);
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

async function runGapCloseup(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}-closeup`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    deviceScaleFactor: 4,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertChartContinuity(label, metrics);
  assertSmoothCurves(label, metrics);
  assertAreaFills(label, metrics);

  // 延迟与速率各截一列 + 只截迷你图：速率的下行曲线在 fixture 里也有缺口，
  // 两张图必须一起看才能确认「下落 / 抬升」不再是竖直方波。
  for (const kind of ["latency", "rate"]) {
    const column = page.locator(
      `[data-slot="hero-kpi-column"][data-kpi="${kind}"]`,
    );
    const prefix = kind === "latency" ? "no-data-gap" : "rate-gap";
    await captureLocator(column, `${prefix}-closeup-${width}-${theme}`);
    await captureLocator(
      column.locator('[data-slot="hero-sparkline"]'),
      `${prefix}-sparkline-${width}-${theme}`,
    );
  }
  check(
    `${label}: 特写里没有 hover`,
    metrics.tooltipCount === 0,
    String(metrics.tooltipCount),
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 呼吸环证据：等 12s（5 个 2.4s 周期）让节点最多的 JP 转到正面，
 * 截一张含环的卡片。其余截图都在页面刚打开时拍，环可能在背面。
 */
async function runRingEvidence(browser, base) {
  const label = "1440/ring";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
  });
  await page.waitForTimeout(12_000);
  // 呼吸环在 pulse≈1 时半径为最大、透明度为 0；等相位回到 0（环最清楚）
  // 再截图，否则可能刚好拍到「已淡出」的一帧。
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const tick = () => {
          if (performance.now() % 2400 < 40) resolve();
          else requestAnimationFrame(tick);
        };
        tick();
      }),
  );
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  check(
    `${label}: 汇总节点 JP 仍在呼吸`,
    metrics.globeSummary === "JP" && metrics.globeBreathe === "on",
    JSON.stringify({
      summary: metrics.globeSummary,
      breathe: metrics.globeBreathe,
    }),
  );
  await captureCard(page, "hero-breathing-ring-1440-dark");
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 卡片右缘 / 地球左缘的 3x 特写：卡片向右越过 16px 栏距、压住地球左缘 40px，
 * 背景与边框在交界处淡出。亮暗各一张。
 */
async function runCardGlobeGap(browser, base, theme) {
  const label = `1440/${theme}-card-globe-gap`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  check(
    `${label}: 卡片右缘 = 第 3 张服务器卡右缘 + ${CARD_FADE_EXTEND}px（≤1px）`,
    metrics.card !== null &&
      metrics.serverCards[2] !== null &&
      Math.abs(
        metrics.card.right - metrics.serverCards[2].right - CARD_FADE_EXTEND,
      ) <= 1,
    JSON.stringify({
      cardRight: metrics.card?.right,
      thirdServerCardRight: metrics.serverCards[2]?.right,
    }),
  );
  const overlap =
    metrics.card !== null && metrics.stage !== null
      ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
      : null;
  check(
    `${label}: 卡片向右与球区重叠 ${overlap ?? "—"}px（32–48px）`,
    overlap !== null &&
      overlap >= CARD_GLOBE_OVERLAP_MIN &&
      overlap <= CARD_GLOBE_OVERLAP_MAX,
    JSON.stringify({
      cardRight: metrics.card?.right,
      stageLeft: metrics.stage?.left,
      overlap,
    }),
  );

  // 特写以交界为中心：左侧留 130px 看卡片淡出，右侧留 130px 看地球点阵。
  const x = Math.max(0, metrics.disc.left - 130);
  const y = Math.max(0, metrics.card.top + 12);
  const right = Math.min(metrics.viewport.width, metrics.disc.left + 130);
  const bottom = metrics.card.bottom - 12;
  await capturePage(page, `card-globe-merge-1440-${theme}`, {
    clip: {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    },
  });
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

async function runReducedMotion(browser, base) {
  const label = "1440/reduced-motion";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertChartContinuity(label, metrics);
  assertSmoothCurves(label, metrics);
  check(
    `${label}: 呼吸环随 reduced-motion 关闭`,
    metrics.globeBreathe === "off" && metrics.globeSummary === "JP",
    JSON.stringify({
      breathe: metrics.globeBreathe,
      summary: metrics.globeSummary,
    }),
  );
  await captureCard(page, "hero-reduced-motion-1440-dark");
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 今日 vs 本月日均：正 / 负 / 持平 / 隐藏四种读数。
 *
 * 固定 `generated_at` 为本地 11 月 10 日中午 → 当月已过 10 天（含今天）；
 * 月累计 2000 GB → 日均 200 GB。今日 224 / 160 / 200 GB 分别得到
 * +12% / -20% / 持平；月累计为 0 或字段缺失时整句隐藏。
 */
async function runTrafficDelta(browser, base) {
  const GB = 1024 ** 3;
  const generatedAt = new Date(2026, 10, 10, 12, 0, 0, 0).getTime() / 1000;
  const makeStatus = (summaryPatch, { includeMonth = true } = {}) => {
    const summary = { ...PUBLIC_STATUS.summary, ...summaryPatch };
    if (!includeMonth) delete summary.traffic_month;
    return { ...PUBLIC_STATUS, generated_at: generatedAt, summary };
  };
  const scenarios = [
    {
      name: "up",
      status: makeStatus({ traffic_today: 224 * GB, traffic_month: 2000 * GB }),
      percent: 12,
      tone: "up",
      text: zh.publicStatus.hero.trafficVsMonthUp.replace("{percent}", "12"),
    },
    {
      name: "down",
      status: makeStatus({ traffic_today: 160 * GB, traffic_month: 2000 * GB }),
      percent: -20,
      tone: "down",
      text: zh.publicStatus.hero.trafficVsMonthDown.replace("{percent}", "20"),
    },
    {
      name: "flat",
      status: makeStatus({ traffic_today: 200 * GB, traffic_month: 2000 * GB }),
      percent: 0,
      tone: "flat",
      text: zh.publicStatus.hero.trafficVsMonthFlat,
    },
    {
      name: "hidden-zero",
      status: makeStatus({ traffic_today: 100 * GB, traffic_month: 0 }),
      hidden: true,
    },
    {
      name: "hidden-missing",
      status: makeStatus({ traffic_today: 100 * GB }, { includeMonth: false }),
      hidden: true,
    },
  ];

  for (const scenario of scenarios) {
    const label = `1440/dark/traffic-${scenario.name}`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width: 1440,
      height: 900,
      theme: "dark",
      reducedMotion: "reduce",
      status: scenario.status,
    });
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    const palette = await page.evaluate(() => {
      const read = (name) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${name})`;
        probe.style.position = "absolute";
        probe.style.pointerEvents = "none";
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      return {
        success: read("--success"),
        warning: read("--warning"),
        muted: read("--muted-foreground"),
      };
    });
    report.metrics[`${label}-palette`] = palette;
    const traffic = metrics.columns.find((column) => column.kpi === "traffic");
    report.metrics[`${label}-delta`] = traffic;

    if (scenario.hidden) {
      check(
        `${label}: 日均缺失 / 为 0 时整句隐藏`,
        traffic !== undefined &&
          traffic.trafficDelta === null &&
          traffic.trafficDeltaText === null,
        JSON.stringify({
          delta: traffic?.trafficDelta,
          text: traffic?.trafficDeltaText,
          total: traffic?.subvalueText,
        }),
      );
    } else {
      check(
        `${label}: 差值 = ${scenario.percent}%`,
        traffic?.trafficDelta === String(scenario.percent) &&
          traffic?.trafficDeltaTone === scenario.tone,
        JSON.stringify({
          delta: traffic?.trafficDelta,
          tone: traffic?.trafficDeltaTone,
        }),
      );
      check(
        `${label}: 本月日均 = 200 GB、已过 10 天`,
        traffic?.trafficDeltaAvg === String(200 * GB) &&
          traffic?.trafficDeltaDays === "10",
        JSON.stringify({
          avg: traffic?.trafficDeltaAvg,
          days: traffic?.trafficDeltaDays,
        }),
      );
      check(
        `${label}: 文案 = ${scenario.text}`,
        traffic?.trafficDeltaText === scenario.text,
        JSON.stringify(traffic?.trafficDeltaText),
      );
      if (scenario.tone === "up") {
        check(
          `${label}: 正数用 success 色`,
          traffic?.trafficDeltaColor === palette.success,
          JSON.stringify({
            color: traffic?.trafficDeltaColor,
            expected: palette.success,
          }),
        );
      } else if (scenario.tone === "down") {
        check(
          `${label}: 负数用 warning 色`,
          traffic?.trafficDeltaColor === palette.warning,
          JSON.stringify({
            color: traffic?.trafficDeltaColor,
            expected: palette.warning,
          }),
        );
      } else {
        check(
          `${label}: 持平不用 success / warning`,
          traffic?.trafficDeltaColor !== palette.success &&
            traffic?.trafficDeltaColor !== palette.warning,
          JSON.stringify(traffic?.trafficDeltaColor),
        );
      }
      await captureLocator(
        page.locator('[data-kpi="traffic"]').first(),
        `traffic-delta-${scenario.name}`,
      );
    }

    check(
      `${label}: 无 console 错误`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await context.close();
  }
}

/**
 * 平滑曲线 3x 特写：延迟列（带内部缺口）与速率列（上下行两条平滑曲线）。
 * 同时断言 M / C、采样端点、控制点不过冲与面积闭合。
 */
async function runSmoothCloseup(browser, base, theme) {
  const label = `1440/${theme}-smooth`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertChartContinuity(label, metrics);
  assertSmoothCurves(label, metrics);
  assertAreaFills(label, metrics);

  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="latency"]'),
    `smooth-curve-closeup-1440-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="rate"]'),
    `smooth-rate-closeup-1440-${theme}`,
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 下跌点验收：默认 fixture 没有显著低谷，这里单独换成 DROP_STATUS，
 * 断言圆点的位置 / 数值 / 颜色 / 200ms 一次性淡入，并截 3x 特写；
 * 最后把鼠标移到圆点上，确认 tooltip 仍按原逻辑显示该点数值。
 */
async function runDropCloseup(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}-drops`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    deviceScaleFactor: 3,
    status: DROP_STATUS,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const palette = await chartPalette(page);
  report.metrics[`${label}-palette`] = palette;

  assertSmoothCurves(label, metrics);
  assertDropMarks(label, metrics, palette, { expected: "animated" });

  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="latency"]'),
    `drop-marker-latency-${width}-${theme}`,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="uptime"]'),
    `drop-marker-uptime-${width}-${theme}`,
  );

  const latency = metrics.charts.find((chart) => chart.kind === "latency");
  assert.ok(latency?.drops[0], `${label}: 缺少延迟下跌点坐标`);
  await page.mouse.move(latency.drops[0].centerX, latency.drops[0].centerY);
  await page.waitForSelector('[data-slot="hero-sparkline-tooltip"]', {
    timeout: 3_000,
  });
  const tooltipText = await page
    .locator('[data-slot="hero-sparkline-tooltip"]')
    .textContent();
  check(
    `${label}: 悬停下跌点 tooltip 仍显示 ${DROP_LATENCY_MS} ms`,
    (tooltipText ?? "").includes(`${DROP_LATENCY_MS} ms`),
    tooltipText,
  );
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="latency"]'),
    `drop-tooltip-latency-${width}-${theme}`,
  );
  await page.mouse.move(0, 0);

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 减弱动效：圆点仍在，但没有动画（直接呈现终态）。 */
async function runDropReducedMotion(browser, base) {
  const label = "1440/reduced-motion-drops";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    deviceScaleFactor: 2,
    status: DROP_STATUS,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const palette = await chartPalette(page);
  assertSmoothCurves(label, metrics);
  assertDropMarks(label, metrics, palette, { expected: "static" });
  await captureLocator(
    page.locator('[data-slot="hero-kpi-column"][data-kpi="uptime"]'),
    "drop-marker-reduced-motion-1440-dark",
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

DIST = await snapshotDist();
const { server: staticServer, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  // headless + GPU 合成器在本机会让 CSS 过渡 / rAF tween 停在首帧；
  // 软件光栅化下 hover 与 600ms 聚焦动画都能正常落定，截图也更确定。
  args: ["--disable-gpu"],
});

try {
  for (const scenario of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 1440, height: 900, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runViewport(browser, BASE, scenario);
  }
  for (const theme of ["dark", "light"]) {
    await runGapCloseup(browser, BASE, { width: 1440, height: 900, theme });
    await runGapCloseup(browser, BASE, { width: 390, height: 844, theme });
  }
  await runAreaCloseup(browser, BASE, "dark");
  await runAreaCloseup(browser, BASE, "light");
  await runSmoothCloseup(browser, BASE, "dark");
  await runSmoothCloseup(browser, BASE, "light");
  await runDropCloseup(browser, BASE, {
    width: 1440,
    height: 900,
    theme: "dark",
  });
  await runDropCloseup(browser, BASE, {
    width: 1440,
    height: 900,
    theme: "light",
  });
  await runDropCloseup(browser, BASE, {
    width: 390,
    height: 844,
    theme: "dark",
  });
  await runDropCloseup(browser, BASE, {
    width: 390,
    height: 844,
    theme: "light",
  });
  await runDropReducedMotion(browser, BASE);
  await runRegionDetail(browser, BASE, "dark");
  await runRegionDetail(browser, BASE, "light");
  await runBreakpoint(browser, BASE, 1024);
  await runBreakpoint(browser, BASE, 1280);
  await runCardGlobeGap(browser, BASE, "dark");
  await runCardGlobeGap(browser, BASE, "light");
  await runRingEvidence(browser, BASE);
  await runReducedMotion(browser, BASE);
  await runTrafficDelta(browser, BASE);
} finally {
  await browser.close();
  staticServer.close();
  rmSync(DIST, { recursive: true, force: true });
}

const failed = report.checks.filter((item) => !item.ok);
const wide = report.metrics["1440/dark"];
const narrow = report.metrics["390/dark"];
const gapText = (wide?.sectionGaps ?? [])
  .map((item) => `${item.from}→${item.to} ${item.gap}px`)
  .join(" / ");
const narrowGapText = (narrow?.sectionGaps ?? [])
  .map((item) => `${item.from}→${item.to} ${item.gap}px`)
  .join(" / ");
const columnText = (wide?.columns ?? [])
  .map((column) => `${column.kpi} ${column.width}px`)
  .join(" / ");
writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  resolve(OUT, "README.md"),
  `# Hero KPI 四列 / 趋势图 / 大洲堆叠条验收

**中文**：探针页（\`/status\`）Hero 的验收截图与读数。

- \`hero-1440-dark.png\` / \`hero-1440-light.png\`：1x 卡片整体（四列 KPI）；
- \`viewport-1440-dark.png\` / \`viewport-1440-light.png\`：1440 首屏；
- \`hero-390-dark.png\` / \`hero-390-light.png\`：390 卡片（四块堆叠）；
- \`page-390-dark.png\` / \`page-390-light.png\`：390 整页；
- \`area-charts-1440-dark.png\` / \`area-charts-1440-light.png\`：四张趋势图并排 3x 特写；
- \`kpi-grid-1440-{dark,light}.png\`：四列 KPI 统计区特写（含 3 条 1px 竖线）；
- \`kpi-grid-390-{dark,light}.png\`：390 四行堆叠统计区（无竖线）；
- \`unit-scale-1440-dark.png\` / \`unit-scale-1440-light.png\`：延迟列 3x 特写，
  看 24px 主数值与 12px muted 单位的层级（390 下单位 11px）；
- \`rate-line-closeup-1440-dark.png\` / \`rate-line-closeup-1440-light.png\`：
  速率列 3x 特写（单行 ↓ / ↑，两条 1.5px 平滑曲线、没有面积）；
- \`headline-busiest-1440-{dark,light}.png\`：标题行 3x 特写（状态胶囊 +
  最高负载 badge 同一行，badge 右对齐）；
- \`area-traffic-closeup-1440-dark.png\` / \`area-traffic-closeup-1440-light.png\`：
  流量列（今日 / 累计 + 最近一小时由速率积分出的累计面积图）3x 特写；
- \`region-detail-hover-1440-dark.png\` / \`region-detail-hover-1440-light.png\`：
  大洲堆叠条 + 悬停某段时的国家明细（国旗 + 国家名 + 在线/总数 + 迷你条）；
- \`region-detail-tooltip-1440-dark.png\` / \`region-detail-tooltip-1440-light.png\`：
  国家明细浮层单独特写；
- \`no-data-gap-closeup-{1440,390}-{dark,light}.png\`：延迟列（含无数据缺口）4x 特写；
- \`no-data-gap-sparkline-{1440,390}-{dark,light}.png\`：延迟迷你图 4x 特写
  （缺口两侧各 0.5 个采样槽的 S 形下坠 / 抬升，中间仍贴底）；
- \`rate-gap-closeup-{1440,390}-{dark,light}.png\`：速率列 4x 特写（下行同样有缺口）；
- \`rate-gap-sparkline-{1440,390}-{dark,light}.png\`：速率迷你图 4x 特写
  （primary / muted 两条线，下行缺口的过渡不出现直角）；
- \`smooth-curve-closeup-1440-{dark,light}.png\`：延迟列平滑曲线 3x 特写
  （平滑穿过每个采样点，内部无数据段贴底连续）；
- \`smooth-rate-closeup-1440-{dark,light}.png\`：速率列上下行平滑曲线 3x 特写；
- \`drop-marker-latency-{1440,390}-{dark,light}.png\` / \`drop-marker-uptime-…\`：
  下跌点 3x 特写（延迟 18ms、可用率 55%，语义色圆点落在最低点）；
- \`drop-tooltip-latency-{1440,390}-{dark,light}.png\`：悬停下跌点时的 tooltip；
- \`drop-marker-reduced-motion-1440-dark.png\`：减弱动效下圆点直接显示、无动画；
- \`card-globe-merge-1440-dark.png\` / \`card-globe-merge-1440-light.png\`：
  卡片右缘 / 地球左缘的 3x 特写：卡片向右压住地球 40px，背景与边框在交界处淡出；
- \`hero-breathing-ring-1440-dark.png\`：等 12s 让 JP 转到正面后的呼吸环；
- \`hero-reduced-motion-1440-dark.png\`：减动效下呼吸环关闭。

断言（\`report.json\`）：四列等分铺满卡片内容宽度（误差 ≤2px，实测
${columnText}）、列距 32–44px、卡片三段间距 ≤28px（1440 实测 ${gapText}；
390 实测 ${narrowGapText}；1024 / 1280 只量不截图，三段同样完整落在卡片内）、
数值 24px（速率 20px）、单位 11px（速率）/ 12px（其余，390 下 11px）且不换行、
标签 / 数值 / 趋势线左对齐、趋势线宽度跟随列宽、四列数值区固定 48px
（四张图 top / bottom 差 ≤1px；390 每张图在各自行内垂直居中）、
速率 ≥sm 单行（↓ 20.3 MB/s ↑ 6 MB/s，数字 20px、单位 11px、间距 8px；
390 回退两行，上行略 muted、两方向 tabular-nums）、
顶部胶囊 = 定性结论 + 分隔线 + 分色计数（在线 / 降级 / 离线，异常为 0 时
无降级项），数字与筛选 Tab 一致、异常为 2 时计数顺序为在线 → 降级 → 离线、
无低可用率徽章（本 fixture 0 台偏低）、
折线与补线保持 1.5px、折线只由 M / C 组成（单调三次 Hermite，无 L 阶梯；
每个 C 端点落在原采样点 x 槽位或缺口边缘的半槽过渡点上，控制点不越出段
端点 y 区间 ⇒ 不过冲；缺口两侧各 0.5 个采样槽的 S 形过渡，控制点横向位移
> 0 ⇒ 没有 90° 直角，中段仍贴底）、
延迟 / 24h 可用率 / 累计流量各一片面积（顶部 15% → 底部 0、颜色跟随线色、
面积闭合），速率图没有面积、只有 primary + muted 两条 1.5px 平滑曲线、延迟 / 24h 可用率各有一个下跌点（位置 = 采样点、直径 5px、
可用率 destructive / 延迟 primary、只淡入一次 200ms、reduced-motion 无动画、
悬停 tooltip 仍显示该点数值）、流量图只有一条累计折线且没有回落基线、
第四块今日数值 = \`summary.traffic_today\`、副行累计 = \`summary.traffic_month\`、
副行的「较本月日均」= (今日 - 月累计/含今天已过天数) / 日均（四舍五入整数，
正数 success / 负数 warning / |Δ|<1% 持平；日均 0 或字段缺失整句不渲染）、
副行强制单行（nowrap + 溢出截断）、最忙节点收成 badge 并与状态胶囊同一行
右对齐（390 换行到胶囊下方并居中；CpuIcon + 最高负载 + 节点名 + (load)，
负载 warning 色、bg-muted/40、6px 圆角、11px）、
地区分布第一行是标题 + 图例 tags（tags 宽度由内容决定、390 换行、不压条）、
第二行是整宽 4px 圆角堆叠条（段间 1px 背景色缝、每段宽度 = 节点占比 ≤1%）、
条段只用 \`--primary\` 品牌色阶（0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18，
整条没有 warning / destructive 底色）、三档健康状态只由 tags 的三色圆点
（success-fill / warning-fill / destructive-fill）表达、
tags 显示「状态点 + 大洲名 + 在线/总数」且不再按段宽对齐、
四列 KPI 在 ≥md 时列间有 3 条 1px \`border/60\` 伪元素竖线（390 堆叠时
完全隐藏），竖线高度 = 统计区高度、不贯穿标题行 / 地区分布、
悬停明细行数 = min(8, 国家数) 且每行是「国旗 + 国家名 + 在线/总数 + 迷你条」、
390 无横向溢出、页头高度 ≤240px、地球定尺 240×240（390 下 200px）、
卡片右缘 = 第 3 张服务器卡
右缘 + 56px 渐隐延伸、卡片高度不超过地球、卡片向右与地球重叠 40px（32–48px）、
呼吸环 2.4s 且 reduced-motion 关闭、截图时没有 hover。

**English**: Acceptance screenshots and measurements for the public status hero.

- \`hero-1440-{dark,light}.png\`: the card at 1440 (four KPI columns);
- \`viewport-1440-{dark,light}.png\`: first viewport at 1440;
- \`hero-390-{dark,light}.png\` / \`page-390-{dark,light}.png\`: card and full page at 390;
- \`area-charts-1440-{dark,light}.png\`: 3x close-up of the four trend charts side by side;
- \`kpi-grid-1440-{dark,light}.png\`: the four KPI columns (with the three 1px dividers);
- \`kpi-grid-390-{dark,light}.png\`: the four stacked KPI rows (no dividers);
- \`unit-scale-1440-{dark,light}.png\`: 3x close-up of the latency column showing
  the 24px value and the 12px muted unit (11px at 390);
- \`rate-line-closeup-1440-{dark,light}.png\`: 3x close-up of the rate column
  (one line "↓ … ↑ …", two 1.5px smoothed curves, no area fill);
- \`headline-busiest-1440-{dark,light}.png\`: 3x close-up of the headline row
  (verdict capsule + busiest badge on the same line, badge right-aligned);
- \`area-traffic-closeup-1440-{dark,light}.png\`: 3x close-up of the traffic column
  (today / cumulative + the cumulative area chart integrated from the last hour's rate series);
- \`traffic-delta-up.png\` / \`traffic-delta-down.png\` / \`traffic-delta-flat.png\`:
  the traffic column with "vs. monthly daily average" at +12% (success), -20%
  (warning) and flat (muted), driven by a fixed \`generated_at\` of Nov 10, a
  2000 GB month-to-date and 200 GB daily average;
- \`region-detail-hover-1440-{dark,light}.png\`: the continent stack + the hovered
  continent's country breakdown (flag + name + online/total + mini bar);
- \`region-detail-tooltip-1440-{dark,light}.png\`: the country breakdown tooltip alone;
- \`no-data-gap-closeup-{1440,390}-{dark,light}.png\`: 4x close-up of the latency column with a no-data gap;
- \`no-data-gap-sparkline-{1440,390}-{dark,light}.png\`: 4x latency sparkline close-up
  (the curve eases down to the baseline and back up over half a sample slot either side
  of the gap, staying on the baseline in between);
- \`rate-gap-closeup-{1440,390}-{dark,light}.png\`: 4x close-up of the rate column
  (the download line has a gap too);
- \`rate-gap-sparkline-{1440,390}-{dark,light}.png\`: 4x rate sparkline close-up
  (primary / muted lines, the download gap has no square corner);
- \`smooth-curve-closeup-1440-{dark,light}.png\`: 3x close-up of the latency
  column (the curve passes through every sample; no-data buckets stay on the baseline);
- \`smooth-rate-closeup-1440-{dark,light}.png\`: 3x close-up of the smoothed rate lines;
- \`drop-marker-{latency,uptime}-{1440,390}-{dark,light}.png\`: 3x drop-marker
  close-ups (latency 18 ms, uptime 55%, semantic-coloured dot on the low point);
- \`drop-tooltip-latency-{1440,390}-{dark,light}.png\`: tooltip while hovering the drop;
- \`drop-marker-reduced-motion-1440-dark.png\`: the dot shown instantly with no animation;
- \`card-globe-merge-1440-{dark,light}.png\`: 3x close-up of the card's right
  edge and the globe's left edge: the card reaches 40px over the globe and its
  background and border dissolve across the seam;
- \`hero-breathing-ring-1440-dark.png\`: the breathing ring once JP rotates to the front (12s wait);
- \`hero-reduced-motion-1440-dark.png\`: reduced motion, breathing ring off.

Checks in \`report.json\`: four equal tracks filling the card's content width
(≤2px error; measured ${columnText}), a 32–44px gutter, every card section gap
≤28px (1440: ${gapText}; 390: ${narrowGapText}; 1024 / 1280 are
measurement-only, with every section still inside the card), 24px values
(20px for the rate), 11px rate units / 12px other units (11px at 390) that never
wrap, label/value/chart left-aligned, chart width follows the column, a fixed
48px value box (all four charts within 1px of the same top / bottom; each chart
vertically centred in its own row at 390), a single-line rate block at ≥sm
(↓ 20.3 MB/s ↑ 6 MB/s, 20px numbers, 11px units, 8px gap; two lines at 390,
upload slightly muted, both tabular-nums), the
headline verdict + separator + coloured counts (online / degraded / offline;
no degraded item when abnormal is 0) matching the filter tabs, no
low-availability badge on this fixture, 1.5px lines and
bridge strokes, M / C-only lines (monotone cubic Hermite, no L staircase; every C
endpoint sits on an original sample x slot or on a half-slot gap-edge transition,
both control points stay inside the segment's y band, so there is no overshoot;
each gap edge eases to / from the baseline over 0.5 sample slots with horizontal
control-point tangents, so there is no 90° square corner and the middle still
runs on the baseline), an area fill on latency / uptime / traffic
(15% at the top → 0 at the bottom, colour following the line, every area closed)
but no fill on the rate chart (two 1.5px smoothed primary + muted curves only),
one drop marker each on latency / uptime
(position on the sample, 5px diameter, destructive for uptime / primary for
latency, one 200ms fade-in, no animation under reduced motion, hover tooltip
unchanged), a single monotonic
traffic line with no reset to the baseline, today's traffic equals
\`summary.traffic_today\`, the cumulative subline equals \`summary.traffic_month\`,
the subline's "vs. monthly daily average" = (today − month-to-date / elapsed days
including today) / daily average (rounded to an integer; positive = success,
negative = warning, |Δ|<1% = flat; hidden when the average is 0 or a field is
missing), the subline forced onto one line (nowrap + ellipsis), the busiest node as a
badge on the headline row, right-aligned with the verdict capsule (below it and
centred at 390; CpuIcon + peak load + name + (load), warning-coloured load,
bg-muted/40, 6px radius, 11px), a region header with the title plus legend tags
(content-sized, wrapping at 390, never over the bar), a full-width 4px rounded
bar below it (1px background-coloured seams, segment widths matching node shares
≤1%), the bar itself using only the \`--primary\` ramp
(0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18, no warning or destructive tint) while
the three-colour legend dots (success-fill / warning-fill / destructive-fill)
still carry health, tags showing dot + continent + online/total and
no longer aligned to segment widths, 3 × 1px \`border/60\` pseudo-element dividers
between the four KPI columns at ≥md (none when stacked at 390, height equal to
the stats row so they never reach the headline or the region row), the hover
breakdown rows = min(8, countries) with
"flag + country name + online/total + mini bar", no horizontal overflow at 390, the hero ≤240px tall, a 240×240 globe
(200px at 390), the card's right edge 56px past the third server
card's right edge, the card no taller than the globe, a 40px overlap between the
card and the globe (32–48px), a 2.4s breathing ring that turns off under reduced
motion, and no hover tooltip in any screenshot.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failed.length}/${report.checks.length} passed
`,
);

if (failed.length > 0) {
  for (const item of failed) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
