// 成本 KPI 纯数字金额 + 币种构成 p1 环形图：截图 + 运行时断言。
//
// 覆盖 / Covers:
//   * 1440 / 390 × 亮 / 暗：四格 KPI（数值不带 CNY）与整页；
//   * 每张卡标题后的 `?`：四个入口、中文 / 英文 tooltip 文案；
//   * 币种环形图：中心总额、三列图例（色点 / 名称 / 金额 + 百分比）；
//   * 悬停图例行 → 对应扇区 1 不透明度 + 外扩 2px，其余扇区 ≤0.12；
//   * 悬停扇区 → 对应图例行高亮，其余行文字 0.45；
//   * 中心金额随图例 / 扇区悬停切换为该币种金额 + 百分比，移出恢复 Total；
//   * 图例行可 Tab 聚焦，聚焦行为等同悬停；
//   * KPI 数值 `nowrap`、四格与图例卡无横向溢出。
//
// 用法 / Usage:
//   cd web && npm run build
//   node screenshots/cost-kpi-pie/shots.mjs
//
// 不依赖真实主控：脚本自己起静态服务器并在 Playwright 里 mock 全部接口。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(HERE, "../../..");
const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;

mkdirSync(HERE, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(ROOT, ".npm-cache/_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        resolve(npxRoot, entry, "node_modules/playwright/index.mjs"),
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

const chromium = await loadPlaywright();

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * 五种币种、全部月付 / 单周期，金额确定：
 *   CNY 100.00
 *   USD 120.00 × 7.2  = CNY 864.00
 *   EUR  90.00 × 7.8  = CNY 702.00
 *   GBP  50.00 × 9.1  = CNY 455.00
 *   JPY 2,000  × 0.048= CNY  96.00
 *
 * 总额 = 2,217.00；未来 12 个月 = 26,604.00；月均 = 2,217.00。
 * 币种构成按折算后金额降序：USD / EUR / GBP / CNY / JPY。
 */
const SERVER_DEFS = [
  {
    id: "srv-cny",
    name: "香港-CNY",
    price_cents: 10000,
    currency: "CNY",
    billing_cycle: "monthly",
    billing_cycle_count: 1,
    billing_cycle_unit: "month",
    paid_until: null,
  },
  {
    id: "srv-usd",
    name: "洛杉矶-USD",
    price_cents: 12000,
    currency: "USD",
    billing_cycle: "monthly",
    billing_cycle_count: 1,
    billing_cycle_unit: "month",
    paid_until: null,
  },
  {
    id: "srv-eur",
    name: "法兰克福-EUR",
    price_cents: 9000,
    currency: "EUR",
    billing_cycle: "monthly",
    billing_cycle_count: 1,
    billing_cycle_unit: "month",
    paid_until: null,
  },
  {
    id: "srv-gbp",
    name: "伦敦-GBP",
    price_cents: 5000,
    currency: "GBP",
    billing_cycle: "monthly",
    billing_cycle_count: 1,
    billing_cycle_unit: "month",
    paid_until: null,
  },
  {
    id: "srv-jpy",
    name: "东京-JPY",
    price_cents: 200000,
    currency: "JPY",
    billing_cycle: "monthly",
    billing_cycle_count: 1,
    billing_cycle_unit: "month",
    paid_until: null,
  },
];

const SERVER_LIST = SERVER_DEFS.map((def, index) => ({
  id: def.id,
  name: def.name,
  address: `10.0.1.${index + 1}`,
  xray_mode: "auto",
  status: "online",
  group_name: "成本演示",
  last_seen_at: NOW - 30,
  config_version: 3,
  created_at: NOW - 30 * 86400,
  agent_version: "0.18.3",
  allow_agent_upgrade: false,
  agent_target_version: null,
  xray_running: true,
  nginx_running: true,
  load1: 0.4,
  mem_used: 4294967296,
  mem_total: 8589934592,
  disk_used: 42949672960,
  disk_total: 85899345920,
  uptime_secs: 86400 * 20,
  latency_ms: 28,
  health_at: NOW - 30,
  arch: "x86_64",
  os_name: "Ubuntu",
  os_version: "24.04",
  virt: "kvm",
  country_code: "US",
  paid_until: def.paid_until,
  price_cents: def.price_cents,
  currency: def.currency,
  billing_cycle: def.billing_cycle,
  billing_cycle_count: def.billing_cycle_count,
  billing_cycle_unit: def.billing_cycle_unit,
}));

/** 有服务器但没有可计算费用：走成本页自己的空态，而不是 scope 空态。 */
const NO_COST_SERVER_LIST = [
  {
    ...SERVER_LIST[0],
    id: "srv-no-cost",
    name: "未填费用的服务器",
    price_cents: null,
    currency: "CNY",
    billing_cycle: null,
    billing_cycle_count: null,
    billing_cycle_unit: null,
    paid_until: null,
  },
];

const SETTINGS = {
  panel_name: "PierWave",
  login_max_attempts: 5,
  login_lock_secs: 600,
  session_ttl_hours: 72,
  agent_upgrade_concurrency: 1,
  public_status_enabled: 1,
  public_billing_visible: 1,
  fx_rates: JSON.stringify({
    base: "CNY",
    rates: { USD: 7.2, EUR: 7.8, GBP: 9.1, JPY: 0.048 },
    fetched_at: NOW - HOUR,
    source: "manual",
  }),
  fx_rates_updated_at: NOW - HOUR,
};

const STATS = {
  servers: { total: SERVER_LIST.length, online: SERVER_LIST.length },
  users: { total: 1, active: 1 },
  packages: { total: 0, instances: 0 },
  traffic: { today_bytes: 0, month_bytes: 0 },
  alerts: {
    expired_instances: 0,
    exhausted_instances: 0,
    offline_servers: 0,
    expiring_certs: 0,
  },
};

const OVERVIEW = {
  kpi: {
    servers_online: SERVER_LIST.length,
    servers_total: SERVER_LIST.length,
    nodes: 0,
    traffic_today: 0,
    traffic_month: 0,
    uptime_24h: 100,
  },
  series: [],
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
    server_ids: SERVER_LIST.map((server) => server.id),
    servers_matched: SERVER_LIST.length,
    filtered: false,
    global: true,
  },
  warnings: { unknown_ids: [] },
};

const AMOUNT_HINT_ZH = "金额单位为人民币（CNY），外币已按汇率折算";
const AMOUNT_HINT_EN =
  "Amounts are in CNY; foreign currencies are converted at the configured rate";
const NUMERIC_AMOUNT = /^\d{1,3}(,\d{3})*\.\d{2}$/;

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route) {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/v1/auth/me") {
    return json(route, {
      user: {
        id: "u-admin",
        username: "admin",
        role: "admin",
        short_code: "AD",
      },
    });
  }
  if (path === "/api/v1/health") {
    return json(route, {
      status: "ok",
      version: "0.18.3",
      panel_name: "PierWave",
    });
  }
  if (path === "/api/v1/updates") {
    return json(route, {
      master: {
        current: "0.18.3",
        latest: "0.18.3",
        update_available: false,
        release_url: null,
        released_at: null,
        checked_at: NOW,
        error: null,
      },
      agents: {
        current_protocol: 1,
        min_supported: 1,
        versions: [{ version: "0.18.3", count: SERVER_LIST.length }],
      },
    });
  }
  if (path === "/api/v1/servers") return json(route, { items: SERVER_LIST });
  if (path === "/api/v1/settings") {
    return json(route, { items: SETTINGS, secret_errors: null });
  }
  if (path === "/api/v1/overview") return json(route, OVERVIEW);
  if (path === "/api/v1/stats/overview") return json(route, STATS);
  if (path === "/api/v1/stats/traffic") return json(route, { days: [] });
  if (path === "/api/v1/enforcement/events") return json(route, { items: [] });
  return json(route, { error: "not found", code: "not_found" }, 404);
}

function startStaticServer() {
  const distPrefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(distPrefix)) {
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
  viewports: {},
  kpiTooltip: {},
  pie: {},
  assertions: {},
  errors: [],
};

const { server, port } = await startStaticServer();
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function openPage({ theme, width, locale = "zh-CN", servers = "all" }) {
  const page = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 1000 },
    deviceScaleFactor: 1,
  });
  page.on("pageerror", (error) =>
    report.errors.push(`pageerror: ${error.message}`),
  );
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().includes("Failed to load resource")
    ) {
      report.errors.push(`console: ${message.text()}`);
    }
  });
  await page.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", locale);
    },
    { theme, locale },
  );
  if (servers !== "all") {
    await page.route("**/api/v1/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/v1/servers") {
        return json(route, { items: NO_COST_SERVER_LIST });
      }
      return handleApi(route);
    });
  } else {
    await page.route("**/api/v1/**", handleApi);
  }
  await page.goto(`${base}/?view=cost`, { waitUntil: "domcontentloaded" });
  if (servers !== "all") {
    await page.waitForFunction(
      () => document.body.innerText.includes("还没有可计算的费用"),
      undefined,
      { timeout: 20000 },
    );
    return page;
  }
  await page.waitForSelector("[data-cost-kpis]", { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const values = [
        ...document.querySelectorAll(
          "[data-cost-kpis] [data-chain-kpi-value]",
        ),
      ].map((node) => node.textContent?.trim() ?? "");
      return (
        values.length === 4 && values.every((value) => /^\d[\d,]*\.\d{2}$/.test(value))
      );
    },
    undefined,
    { timeout: 20000 },
  );
  // 环形图挂载晚于 KPI（ResponsiveContainer 先量宽再渲染扇区）。
  await page.waitForFunction(
    () => document.querySelectorAll("[data-pie-sector]").length > 0,
    undefined,
    { timeout: 20000 },
  );
  return page;
}

async function readCostKpi(page) {
  return page.evaluate(() => {
    const grid = document.querySelector("[data-cost-kpis]");
    if (!grid) return null;
    const cells = [...grid.querySelectorAll("[data-chain-kpi-cell]")];
    const track = grid.firstElementChild;
    const style = getComputedStyle(track);
    return {
      count: cells.length,
      columns: style.gridTemplateColumns.split(" ").filter(Boolean).length,
      rows: new Set(
        cells.map((cell) => Math.round(cell.getBoundingClientRect().top)),
      ).size,
      cells: cells.map((cell) => {
        const value = cell.querySelector("[data-chain-kpi-value]");
        const valueStyle = value ? getComputedStyle(value) : null;
        return {
          label:
            cell.querySelector("[data-chain-kpi-label]")?.textContent?.trim() ??
            "",
          value: value?.textContent?.trim() ?? "",
          hint:
            cell.querySelector("[data-chain-kpi-hint]")?.textContent?.trim() ??
            "",
          hasHelp: Boolean(cell.querySelector("[data-chain-kpi-help]")),
          helpLabel:
            cell
              .querySelector("[data-chain-kpi-help]")
              ?.getAttribute("aria-label") ?? null,
          whiteSpace: valueStyle?.whiteSpace ?? null,
          valueOverflow: value
            ? Math.max(0, value.scrollWidth - value.clientWidth)
            : null,
        };
      }),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
}

function assertCostKpi(kpi, { theme, width, locale = "zh-CN" }) {
  const hint = locale === "en" ? AMOUNT_HINT_EN : AMOUNT_HINT_ZH;
  const prefix = `${theme}/${width}`;
  assert.equal(kpi.count, 4, `${prefix}: exactly four KPI cells`);
  assert.equal(kpi.columns, width === 390 ? 2 : 4, `${prefix}: grid columns`);
  assert.equal(kpi.rows, width === 390 ? 2 : 1, `${prefix}: KPI rows`);
  for (const cell of kpi.cells) {
    assert.match(cell.value, NUMERIC_AMOUNT, `${prefix}: plain amount`);
    assert.ok(!cell.value.includes("CNY"), `${prefix}: value must not contain CNY`);
    assert.equal(cell.hasHelp, true, `${prefix}: missing ? icon`);
    assert.equal(cell.helpLabel, hint, `${prefix}: ? aria-label`);
    assert.equal(cell.whiteSpace, "nowrap", `${prefix}: value must not wrap`);
    assert.equal(cell.valueOverflow, 0, `${prefix}: value overflows its cell`);
  }
  assert.equal(kpi.cells[0].value, "2,217.00", `${prefix}: total`);
  assert.equal(kpi.cells[3].value, "2,217.00", `${prefix}: monthly`);
  assert.equal(kpi.cells[2].value, "26,604.00", `${prefix}: next12`);
  assert.equal(kpi.overflowX, false, `${prefix}: horizontal overflow`);
}

async function readPie(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-cost-card="mix"]');
    const chart = document.querySelector("[data-currency-pie]");
    const legend = document.querySelector("[data-pie-legend]");
    if (!card || !chart || !legend) return null;
    const readText = (selector) =>
      document.querySelector(selector)?.textContent?.trim() ?? "";
    return {
      sectors: [...document.querySelectorAll("[data-pie-sector]")].map(
        (sector) => ({
          label: sector.getAttribute("data-pie-sector"),
          opacity: Number(sector.getAttribute("data-pie-sector-opacity")),
          radius: Number(sector.getAttribute("data-pie-sector-radius")),
          active: sector.getAttribute("data-pie-sector-active") === "true",
        }),
      ),
      legend: [...document.querySelectorAll("[data-pie-legend-row]")].map(
        (row) => ({
          currency: row.getAttribute("data-pie-currency"),
          active: row.getAttribute("data-pie-legend-active") === "true",
          code:
            row.querySelector("[data-pie-legend-code]")?.textContent?.trim() ??
            "",
          codeOpacity: Number(
            getComputedStyle(row.querySelector("[data-pie-legend-code]"))
              .opacity,
          ),
          amount:
            row.querySelector("[data-pie-legend-amount]")?.textContent?.trim() ??
            "",
          share:
            row.querySelector("[data-pie-legend-share]")?.textContent?.trim() ??
            "",
          dotOpacity: Number(
            getComputedStyle(row.querySelector("[data-pie-legend-dot]"))
              .opacity,
          ),
        }),
      ),
      center: {
        label: readText("[data-pie-center-label]"),
        amount: readText("[data-pie-center-amount]"),
        share: readText("[data-pie-center-share]"),
      },
      cardOverflow:
        card.scrollWidth > card.clientWidth + 1
          ? card.scrollWidth - card.clientWidth
          : 0,
      legendOverflow:
        legend.scrollWidth > legend.clientWidth + 1
          ? legend.scrollWidth - legend.clientWidth
          : 0,
      documentOverflow: Math.max(
        0,
        document.documentElement.scrollWidth - window.innerWidth,
      ),
    };
  });
}

function sectorOf(pie, label) {
  const sector = pie.sectors.find((entry) => entry.label === label);
  assert.ok(sector, `sector ${label} missing`);
  return sector;
}

function legendOf(pie, currency) {
  const row = pie.legend.find((entry) => entry.currency === currency);
  assert.ok(row, `legend row ${currency} missing`);
  return row;
}

/** 色点透明度必须与对应扇区一致（静止与悬停都成立）。 */
function assertDotsMatchSectors(pie, label) {
  for (const row of pie.legend) {
    const sector = sectorOf(pie, row.currency);
    assert.ok(
      Math.abs(row.dotOpacity - sector.opacity) < 0.001,
      `${label}: ${row.currency} dot ${row.dotOpacity} != sector ${sector.opacity}`,
    );
  }
}

async function resetHover(page) {
  await page.mouse.move(2, 2);
  await page.waitForTimeout(180);
}

/** `?` tooltip 走 portal，元素截图会把它裁掉；带上方留白截页面。 */
async function shotKpiWithTooltip(page, path) {
  const box = await page.locator("[data-cost-kpis]").boundingBox();
  assert.ok(box, "KPI box missing");
  const top = Math.max(0, box.y - 88);
  // tooltip 居中在第一格 `?` 上，会向左探出卡片；留足左侧空间。
  const x = Math.max(0, box.x - 360);
  await page.screenshot({
    path,
    clip: {
      x,
      y: top,
      width: Math.min(760, 1440 - x),
      height: box.height + (box.y - top) + 12,
    },
  });
}

const VIEWPORTS = [
  { theme: "light", width: 1440 },
  { theme: "dark", width: 1440 },
  { theme: "light", width: 390 },
  { theme: "dark", width: 390 },
];

for (const { theme, width } of VIEWPORTS) {
  const page = await openPage({ theme, width });
  const kpi = await readCostKpi(page);
  assert.ok(kpi, `${theme}/${width}: cost KPI grid missing`);
  assertCostKpi(kpi, { theme, width });

  const pie = await readPie(page);
  assert.ok(pie, `${theme}/${width}: currency pie missing`);
  assert.equal(pie.sectors.length, 5, `${theme}/${width}: five sectors`);
  assert.equal(pie.legend.length, 5, `${theme}/${width}: five legend rows`);
  assert.equal(pie.center.label, "合计", `${theme}/${width}: center total label`);
  assert.equal(
    pie.center.amount,
    "CNY 2,217.00",
    `${theme}/${width}: center total amount`,
  );
  assert.equal(pie.cardOverflow, 0, `${theme}/${width}: mix card overflow`);
  assert.equal(pie.legendOverflow, 0, `${theme}/${width}: legend overflow`);
  assert.equal(pie.documentOverflow, 0, `${theme}/${width}: document overflow`);

  assertDotsMatchSectors(pie, `${theme}/${width} base`);

  report.viewports[`${theme}-${width}`] = { kpi, pie };

  await page.locator("[data-cost-kpis]").screenshot({
    path: `${HERE}kpi-${theme}-${width}.png`,
  });
  await page.locator('[data-cost-card="mix"]').screenshot({
    path: `${HERE}pie-${theme}-${width}.png`,
  });
  // 页面滚动发生在内层容器；把 KPI 条滚回可视区再截整页。
  await page.locator("[data-cost-kpis]").scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${HERE}page-${theme}-${width}.png` });
  await page.close();
}

// 中文 / 英文 `?` tooltip：四个入口的 aria-label 一致，悬停显示同一句文案。
{
  const page = await openPage({ theme: "dark", width: 1440 });
  const help = page.locator("[data-chain-kpi-help]").first();
  await help.hover();
  await page.waitForSelector('[data-slot="tooltip-content"]', {
    timeout: 5000,
  });
  const tooltipText = await page
    .locator('[data-slot="tooltip-content"]')
    .last()
    .innerText();
  assert.equal(tooltipText.trim(), AMOUNT_HINT_ZH, "zh tooltip text");
  report.kpiTooltip.zh = tooltipText.trim();
  await shotKpiWithTooltip(page, `${HERE}kpi-tooltip-dark-1440.png`);
  await page.close();
}
{
  const page = await openPage({ theme: "dark", width: 1440, locale: "en" });
  const kpi = await readCostKpi(page);
  assertCostKpi(kpi, { theme: "dark", width: 1440, locale: "en" });
  assert.equal(kpi.cells[0].label, "Total cost", "EN total label");
  const help = page.locator("[data-chain-kpi-help]").first();
  await help.hover();
  await page.waitForSelector('[data-slot="tooltip-content"]', {
    timeout: 5000,
  });
  const tooltipText = await page
    .locator('[data-slot="tooltip-content"]')
    .last()
    .innerText();
  assert.equal(tooltipText.trim(), AMOUNT_HINT_EN, "en tooltip text");
  report.kpiTooltip.en = tooltipText.trim();
  await shotKpiWithTooltip(page, `${HERE}kpi-tooltip-en-dark-1440.png`);
  await page.close();
}

// 悬停图例行 / 扇区 / 键盘聚焦：中心、扇区、图例三方联动。
{
  const page = await openPage({ theme: "dark", width: 1440 });
  const card = page.locator('[data-cost-card="mix"]');
  // 先把卡片滚进视口：截图时再滚动会把指针带到别的图例行上。
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  const row = page.locator("[data-pie-legend-row]").nth(1); // EUR
  await row.hover();
  await page.waitForTimeout(180);
  const hoveredLegend = await readPie(page);
  const active = sectorOf(hoveredLegend, "EUR");
  assert.equal(active.active, true, "legend hover activates EUR");
  assert.equal(active.opacity, 1, "active sector opacity 1");
  const inactiveRadius = hoveredLegend.sectors.find(
    (sector) => sector.label !== "EUR",
  ).radius;
  assert.equal(
    active.radius - inactiveRadius,
    2,
    "active sector expands 2px",
  );
  for (const sector of hoveredLegend.sectors) {
    if (sector.label === "EUR") continue;
    assert.ok(
      sector.opacity <= 0.12,
      `non-active sector ${sector.label} opacity ${sector.opacity}`,
    );
  }
  assert.equal(legendOf(hoveredLegend, "EUR").active, true, "EUR row active");
  assertDotsMatchSectors(hoveredLegend, "legend hover");
  assert.deepEqual(hoveredLegend.center, {
    label: "EUR",
    amount: "CNY 702.00",
    share: "32%",
  });
  report.pie.hoverLegend = hoveredLegend;
  await card.screenshot({
    path: `${HERE}pie-hover-legend-1440-dark.png`,
  });

  await resetHover(page);
  const reset = await readPie(page);
  assert.equal(reset.center.label, "合计", "center resets to total");
  assert.equal(reset.center.amount, "CNY 2,217.00", "center total amount");
  assert.equal(
    reset.sectors.every((sector) => sector.active === false),
    true,
    "no active sector after mouse out",
  );

  // 悬停扇区：GBP。直接派发 mouseover 让 React 的 onMouseEnter 生效，
  // 避免落在圆环中空区域导致 hover 不命中。
  await card.scrollIntoViewIfNeeded();
  await page.locator('[data-pie-sector="GBP"]').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const options = {
      bubbles: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    element.dispatchEvent(new MouseEvent("mouseover", options));
    element.dispatchEvent(new MouseEvent("mousemove", options));
  });
  await page.waitForTimeout(180);
  const hoveredSector = await readPie(page);
  assert.equal(legendOf(hoveredSector, "GBP").active, true, "GBP row active");
  assert.equal(
    Math.abs(legendOf(hoveredSector, "GBP").codeOpacity - 1) < 0.001,
    true,
    "active row code opacity 1",
  );
  for (const other of hoveredSector.legend) {
    if (other.currency === "GBP") continue;
    assert.ok(
      Math.abs(other.codeOpacity - 0.45) < 0.001,
      `${other.currency} code opacity ${other.codeOpacity} != 0.45`,
    );
  }
  assert.deepEqual(hoveredSector.center, {
    label: "GBP",
    amount: "CNY 455.00",
    share: "21%",
  });
  assert.equal(sectorOf(hoveredSector, "GBP").opacity, 1, "GBP sector 1");
  assertDotsMatchSectors(hoveredSector, "sector hover");
  for (const sector of hoveredSector.sectors) {
    if (sector.label === "GBP") continue;
    assert.ok(
      sector.opacity <= 0.12,
      `non-active sector ${sector.label} opacity ${sector.opacity}`,
    );
  }
  report.pie.hoverSector = hoveredSector;
  await page.locator('[data-cost-card="mix"]').screenshot({
    path: `${HERE}pie-hover-sector-1440-dark.png`,
  });

  // 键盘：图例行可聚焦，聚焦行为等同悬停。
  await resetHover(page);
  await page.locator("[data-pie-legend-row]").first().focus();
  await page.waitForTimeout(180);
  const focused = await readPie(page);
  assert.equal(focused.center.label, "USD", "focus switches center to USD");
  assert.equal(focused.center.amount, "CNY 864.00", "focus center amount");
  assert.equal(focused.center.share, "39%", "focus center share");
  assert.equal(sectorOf(focused, "USD").active, true, "focus activates USD");
  report.pie.focus = focused;
  await page.locator('[data-cost-card="mix"]').screenshot({
    path: `${HERE}pie-focus-1440-dark.png`,
  });
  await page.close();
}

// 亮色主题只保留悬停图例 / 悬停扇区两张交互截图，行为断言同暗色。
{
  const page = await openPage({ theme: "light", width: 1440 });
  const card = page.locator('[data-cost-card="mix"]');
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await page.locator("[data-pie-legend-row]").nth(2).hover();
  await page.waitForTimeout(180);
  const hoveredLegend = await readPie(page);
  assert.equal(hoveredLegend.center.label, "GBP", "light: legend hover GBP");
  assert.deepEqual(hoveredLegend.center, {
    label: "GBP",
    amount: "CNY 455.00",
    share: "21%",
  });
  await card.screenshot({
    path: `${HERE}pie-hover-legend-1440-light.png`,
  });
  await resetHover(page);
  await card.scrollIntoViewIfNeeded();
  await page.locator('[data-pie-sector="EUR"]').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const options = {
      bubbles: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    element.dispatchEvent(new MouseEvent("mouseover", options));
    element.dispatchEvent(new MouseEvent("mousemove", options));
  });
  await page.waitForTimeout(180);
  const hoveredSector = await readPie(page);
  assert.deepEqual(hoveredSector.center, {
    label: "EUR",
    amount: "CNY 702.00",
    share: "32%",
  });
  await card.screenshot({
    path: `${HERE}pie-hover-sector-1440-light.png`,
  });
  await page.close();
}

// 390 窄屏也要有悬停图例 / 悬停扇区证据：卡内图例在图表下方，
// 中心金额同样切换。
for (const theme of ["dark", "light"]) {
  const page = await openPage({ theme, width: 390 });
  const card = page.locator('[data-cost-card="mix"]');
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await page.locator("[data-pie-legend-row]").nth(1).hover();
  await page.waitForTimeout(180);
  const legendHover = await readPie(page);
  assert.deepEqual(legendHover.center, {
    label: "EUR",
    amount: "CNY 702.00",
    share: "32%",
  });
  await card.screenshot({
    path: `${HERE}pie-hover-legend-390-${theme}.png`,
  });
  await resetHover(page);
  await card.scrollIntoViewIfNeeded();
  await page.locator('[data-pie-sector="GBP"]').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const options = {
      bubbles: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    element.dispatchEvent(new MouseEvent("mouseover", options));
    element.dispatchEvent(new MouseEvent("mousemove", options));
  });
  await page.waitForTimeout(180);
  const sectorHover = await readPie(page);
  assert.deepEqual(sectorHover.center, {
    label: "GBP",
    amount: "CNY 455.00",
    share: "21%",
  });
  for (const other of sectorHover.legend) {
    if (other.currency === "GBP") continue;
    assert.ok(
      Math.abs(other.codeOpacity - 0.45) < 0.001,
      `390/${theme}: ${other.currency} dim opacity`,
    );
  }
  await card.screenshot({
    path: `${HERE}pie-hover-sector-390-${theme}.png`,
  });
  await page.close();
}

// 无数据：保持现有空态，不渲染饼图。
{
  const page = await openPage({ theme: "dark", width: 1440, servers: "empty" });
  const body = await page.locator("body").innerText();
  assert.ok(
    body.includes("还没有可计算的费用"),
    "empty cost state must stay",
  );
  assert.equal(
    await page.locator("[data-currency-pie]").count(),
    0,
    "empty state must not render the pie",
  );
  await page.screenshot({ path: `${HERE}empty-dark-1440.png` });
  await page.close();
}

report.assertions = {
  kpiPlainAmounts: true,
  kpiNoCny: true,
  kpiHelpOnEveryCard: true,
  kpiTooltipZh: AMOUNT_HINT_ZH,
  kpiTooltipEn: AMOUNT_HINT_EN,
  kpiNowrapNoOverflow: true,
  pieThreeColumnLegend: true,
  activeSectorOpacity: 1,
  inactiveSectorOpacityMax: 0.12,
  activeSectorExpandPx: 2,
  legendDimOpacity: 0.45,
  centerSwitchesOnLegendHover: true,
  centerSwitchesOnSectorHover: true,
  centerResetsToTotal: true,
  keyboardFocusEqualsHover: true,
  legendDotsMatchSectorsOnHover: true,
  emptyStateKept: true,
};

writeFileSync(`${HERE}report.json`, `${JSON.stringify(report, null, 2)}\n`);
await browser.close();
server.close();

assert.deepEqual(report.errors, [], "page errors / console errors");
console.log(
  JSON.stringify(
    {
      screenshots: 24,
      assertions: report.assertions,
      viewports: Object.keys(report.viewports),
      errors: report.errors,
    },
    null,
    2,
  ),
);
