#!/usr/bin/env node
/**
 * 主控位置（设置区块 + 探针连线）的浏览器验收：截图 + 运行时断言。
 * Browser acceptance for controller location: settings block + probe arcs.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-master-location.mjs`
 *
 * 覆盖：
 * - 设置 → 常规 → 主控位置：自动探测结果（已探测 / 尚未探测）、可搜索国家选择、
 *   清空回自动、自动探测开关、自定义 https 端点、公开开关默认关；
 * - 国家选择写入 PATCH、公开开关提交 1、自动探测关闭提交 false、端点 trim；
 * - 后端 `settings.master_geo_url_invalid` / `settings.master_country_override_invalid`
 *   映射回对应字段；旧后端（缺键）整块降级且不提交未知键；
 * - 探针：有 master 时 `data-globe-arcs` 数量正确、reduced-motion 下 arc 静止；
 *   无 master / 全离线 / 全降级时 0 条；亮暗、1440/390、无横向溢出。
 *
 * 数据由 Playwright 拦截 API 返回，不启动后端、不写库。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zh from "../src/i18n/zh-CN.ts";
import {
  GLOBE_ARC_ALPHA,
  GLOBE_ARC_DASH_PERIOD_MS,
  GLOBE_ARC_DASH_PX,
  GLOBE_ARC_GAP_PX,
  GLOBE_ARC_STROKE_PX,
  globeCountryNodes,
  globeMasterArcTargets,
} from "../src/lib/globeProjection.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "master-location"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 依赖里；与其它截图脚本相同的候选顺序。 */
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
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      const mod = await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
      if (mod.chromium) return mod.chromium;
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

/* ------------------------------------------------------------------ */
/* 静态服务器                                                          */
/* ------------------------------------------------------------------ */

const MIME = {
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
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

function baseSettings(overrides = {}) {
  return {
    panel_name: "PierWave",
    login_max_attempts: 5,
    login_lock_secs: 600,
    session_ttl_hours: 72,
    agent_upgrade_concurrency: 1,
    public_status_enabled: 1,
    public_billing_visible: 1,
    agent_base_url: "",
    subscription_base_url: "",
    update_check_enabled: true,
    update_check_interval_hours: 6,
    contact_telegram: "",
    contact_email: "",
    contact_url: "",
    contact_note: "",
    announcement: "",
    announcement_level: "info",
    announcement_updated_at: 0,
    master_country_override: "",
    master_country_detected: "JP",
    master_geo_auto: true,
    master_geo_url: "",
    public_master_location: false,
    ...overrides,
  };
}

const SERVER_PLAN = [
  { code: "DE", name: "法兰克福-01", online: true },
  { code: "FR", name: "巴黎-01", online: true },
  { code: "GB", name: "伦敦-01", online: true },
  { code: "NL", name: "阿姆斯特丹-01", online: true },
  { code: "CN", name: "上海-01", online: true },
  { code: "SG", name: "新加坡-01", online: true },
  { code: "JP", name: "东京-01", online: true },
  { code: "US", name: "美西-01", online: false },
  { code: "CA", name: "多伦多-01", online: true, degraded: true },
];

function buildServers(plan, mode = "normal") {
  return plan.map((entry, index) => {
    const online = mode === "offline" ? false : Boolean(entry.online);
    const degraded = mode === "degraded" ? true : Boolean(entry.degraded);
    return {
      id: `srv-${String(index + 1).padStart(2, "0")}`,
      name: entry.name,
      online,
      xray_running: online ? !degraded : false,
      load1: 0.42 + index * 0.03,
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
      country_code: entry.code,
      os_name: "Debian GNU/Linux",
      os_version: "13",
      virt: "kvm",
      arch: "x86_64",
      uptime_24h: 0.998,
      uptime_7d: 0.996,
      buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
        ts: END - (23 - hour) * HOUR,
        online_ratio: 0.97 + (hour % 3) * 0.01,
      })),
      outage_minutes_24h: 0,
      first_seen_at: NOW - 86400 * 90,
      inbound_count: 3,
      buckets_7d: Array.from({ length: 7 }, () => ({
        day: "2026-11-22",
        online_ratio: 0.99,
        samples: 1440,
      })),
      group_name: "默认",
      billing_hidden: true,
    };
  });
}

const NORMAL_SERVERS = buildServers(SERVER_PLAN);
const OFFLINE_SERVERS = buildServers(SERVER_PLAN, "offline");
const DEGRADED_SERVERS = buildServers(SERVER_PLAN, "degraded");
const NORMAL_NODES = globeCountryNodes(NORMAL_SERVERS);
const OFFLINE_NODES = globeCountryNodes(OFFLINE_SERVERS);
const DEGRADED_NODES = globeCountryNodes(DEGRADED_SERVERS);
const MASTER_COUNTRY = "DE";
const EXPECTED_ARCS = globeMasterArcTargets(NORMAL_NODES, MASTER_COUNTRY).length;
const EXPECTED_OFFLINE_ARCS = globeMasterArcTargets(OFFLINE_NODES, MASTER_COUNTRY).length;
const EXPECTED_DEGRADED_ARCS = globeMasterArcTargets(DEGRADED_NODES, MASTER_COUNTRY).length;

function statusFor(servers, masterCountryCode) {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: true,
    summary: {
      servers_total: servers.length,
      servers_online: servers.filter((item) => item.online).length,
      nodes_total: servers.length,
      traffic_today: 418_000_000_000,
      traffic_month: 9_640_000_000_000,
      master_country_code: masterCountryCode,
    },
    servers,
    series: null,
  };
}

function updatesPayload() {
  return {
    master: {
      current: "0.19.6",
      latest: null,
      update_available: false,
      release_url: null,
      released_at: null,
      checked_at: NOW,
      error: null,
    },
    agents: { current_protocol: 1, min_supported: 1, versions: [] },
  };
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route, state) {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const method = request.method();

  if (pathname === "/api/v1/auth/me") {
    return json(route, {
      user: { id: "u-admin", username: "admin", role: "admin" },
    });
  }
  if (pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave" });
  }
  if (pathname === "/api/v1/settings") {
    if (method === "PATCH") {
      if (state.patchError) {
        return json(
          route,
          { code: state.patchError, error: "模拟后端字段校验失败" },
          400,
        );
      }
      const patch = request.postDataJSON() ?? {};
      Object.assign(state.settings, patch);
      state.lastPatch = patch;
      return json(route, { items: state.settings, secret_errors: null });
    }
    return json(route, { items: state.settings, secret_errors: null });
  }
  if (pathname === "/api/v1/public/status") {
    return json(route, state.publicStatus);
  }
  if (pathname === "/api/v1/public-status/servers") {
    return json(route, { items: [] });
  }
  if (pathname === "/api/v1/updates") {
    return json(route, updatesPayload());
  }
  // 设置页其它 tab 也走 forceMount；空列表兜底，避免无关 404 污染 console。
  return json(route, { items: [] });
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
  parameters: {
    strokePx: GLOBE_ARC_STROKE_PX,
    alpha: GLOBE_ARC_ALPHA,
    dashPx: GLOBE_ARC_DASH_PX,
    gapPx: GLOBE_ARC_GAP_PX,
    dashPeriodMs: GLOBE_ARC_DASH_PERIOD_MS,
    masterCountry: MASTER_COUNTRY,
    expectedArcs: EXPECTED_ARCS,
    expectedOfflineArcs: EXPECTED_OFFLINE_ARCS,
    expectedDegradedArcs: EXPECTED_DEGRADED_ARCS,
  },
  screenshots: [],
  checks: [],
  metrics: {},
  failures: [],
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures.push({ name, detail });
}

async function openPage({
  routePath,
  width = 1440,
  height = 1000,
  theme = "dark",
  locale = "zh-CN",
  reducedMotion = "no-preference",
  deviceScaleFactor = 1,
  settings = baseSettings(),
  publicStatus = statusFor(NORMAL_SERVERS, MASTER_COUNTRY),
  patchError = null,
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    colorScheme: theme,
    reducedMotion,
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
  const state = {
    settings: structuredClone(settings),
    publicStatus,
    patchError,
    lastPatch: null,
  };
  await page.route("**/api/v1/**", (route) => handleApi(route, state));
  await page.goto(`${BASE}${routePath}`, { waitUntil: "domcontentloaded" });
  return { context, page, state, errors };
}

async function shot(page, name) {
  const file = path.join(OUT, name);
  // 页面有 150ms 的进入动效：等它结束再截，避免拍到半透明的空卡。
  await page.waitForTimeout(240);
  await page.screenshot({ path: file });
  report.screenshots.push(path.relative(WEB, file));
}

async function shotElement(locator, name) {
  const file = path.join(OUT, name);
  await locator.screenshot({ path: file });
  report.screenshots.push(path.relative(WEB, file));
}

async function overflow(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const scrollWidth = Math.max(root.scrollWidth, document.body.scrollWidth);
    return {
      viewport: window.innerWidth,
      scrollWidth,
      overflow: scrollWidth > window.innerWidth + 1,
    };
  });
}

async function masterCard(page) {
  const title = page.getByText(zh.settings.masterLocation.title, { exact: true });
  await title.waitFor({ state: "visible" });
  const card = title.locator("xpath=ancestor::*[@data-slot='card'][1]");
  await card.scrollIntoViewIfNeeded();
  return card;
}

async function saveGeneral(page) {
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
}

async function selectCountry(page, code) {
  await page.locator("#settings-master-country-override").click();
  const search = page.getByPlaceholder(
    zh.settings.masterLocation.searchPlaceholder,
  );
  await search.waitFor({ state: "visible" });
  await search.fill(code);
  const option = page.getByRole("option").first();
  await option.waitFor({ state: "visible" });
  const text = (await option.innerText()).trim();
  check(
    `country option for ${code} is filtered to that code`,
    text.includes(code),
    text,
  );
  await option.click();
}

async function switchState(page, selector) {
  return page.locator(selector).getAttribute("aria-checked");
}

/* ------------------------------------------------------------------ */
/* 1. 设置区块：自动 / 手动公开开 / 未探测 / 校验错误                    */
/* ------------------------------------------------------------------ */

const settingsCases = [
  {
    name: "automatic-off",
    width: 1440,
    theme: "dark",
    settings: baseSettings(),
  },
  {
    name: "manual-on",
    width: 1440,
    theme: "light",
    settings: baseSettings({
      master_country_override: "DE",
      master_geo_url: "https://geo.example.test/trace",
      public_master_location: true,
    }),
  },
  {
    name: "automatic-off-390",
    width: 390,
    theme: "light",
    settings: baseSettings(),
  },
  {
    name: "manual-on-390",
    width: 390,
    theme: "dark",
    settings: baseSettings({
      master_country_override: "DE",
      master_geo_url: "https://geo.example.test/trace",
      public_master_location: true,
    }),
  },
  {
    name: "not-detected",
    width: 1440,
    theme: "dark",
    settings: baseSettings({
      master_country_detected: "",
      public_master_location: false,
    }),
  },
  {
    name: "not-detected-390",
    width: 390,
    theme: "dark",
    settings: baseSettings({ master_country_detected: "" }),
  },
];

for (const item of settingsCases) {
  const { context, page, errors } = await openPage({
    routePath: "/settings",
    width: item.width,
    height: item.width === 390 ? 844 : 1000,
    theme: item.theme,
    settings: item.settings,
  });
  const card = await masterCard(page);
  const detected = await page
    .locator('[data-slot="settings-master-detected"]')
    .getAttribute("data-detected-country");
  check(
    `settings ${item.name}: detected country readout`,
    detected === (item.settings.master_country_detected || ""),
    String(detected),
  );
  check(
    `settings ${item.name}: auto switch default`,
    (await switchState(page, "#settings-master-geo-auto")) ===
      (item.settings.master_geo_auto ? "true" : "false"),
  );
  check(
    `settings ${item.name}: public switch reflects saved value`,
    (await switchState(page, "#settings-public-master-location")) ===
      (item.settings.public_master_location ? "true" : "false"),
  );
  const size = await overflow(page);
  check(
    `settings ${item.name}: no horizontal overflow`,
    !size.overflow,
    JSON.stringify(size),
  );
  check(
    `settings ${item.name}: no console errors`,
    errors.length === 0,
    errors.join("\n"),
  );
  await shotElement(card, `settings-master-location-${item.name}.png`);
  await context.close();
}

/* 手动配置：搜索选国家、关自动、填端点、开公开，一次 PATCH 提交。 */
{
  const { context, page, state, errors } = await openPage({
    routePath: "/settings",
    width: 1440,
    theme: "dark",
    settings: baseSettings({ master_country_detected: "JP" }),
  });
  const card = await masterCard(page);
  check(
    "public switch defaults to off",
    (await switchState(page, "#settings-public-master-location")) === "false",
  );
  check(
    "auto detection defaults to on",
    (await switchState(page, "#settings-master-geo-auto")) === "true",
  );

  await selectCountry(page, "DE");
  // 先填端点再关自动探测：关闭后端点按依赖关系禁用。
  await page.fill(
    "#settings-master-geo-url",
    "  https://geo.example.test/trace  ",
  );
  await page.locator("#settings-master-geo-auto").click();
  check(
    "turning auto detection off disables the endpoint input",
    await page.locator("#settings-master-geo-url").isDisabled(),
  );
  await page.locator("#settings-public-master-location").click();
  check(
    "public note explains what becomes visible",
    (await card.innerText()).includes(zh.settings.masterLocation.publicNote),
  );
  await saveGeneral(page);
  await page.getByText(zh.settings.general.saved, { exact: true }).waitFor();

  check(
    "PATCH includes manual country override",
    state.lastPatch?.master_country_override === "DE",
    JSON.stringify(state.lastPatch),
  );
  check(
    "PATCH includes auto switch false",
    state.lastPatch?.master_geo_auto === false,
    JSON.stringify(state.lastPatch?.master_geo_auto),
  );
  check(
    "PATCH trims the custom endpoint",
    state.lastPatch?.master_geo_url === "https://geo.example.test/trace",
    JSON.stringify(state.lastPatch?.master_geo_url),
  );
  check(
    "PATCH includes public switch as 1",
    state.lastPatch?.public_master_location === 1,
    JSON.stringify(state.lastPatch?.public_master_location),
  );
  check(
    "PATCH never submits the read-only detected country",
    !Object.hasOwn(state.lastPatch ?? {}, "master_country_detected"),
    JSON.stringify(state.lastPatch),
  );
  check("manual save no console errors", errors.length === 0, errors.join("\n"));
  await shotElement(card, "settings-master-location-saved-1440-dark.png");
  await context.close();
}

/* 清空回自动：只改国家 → 清空，PATCH 提交空串。 */
{
  const { context, page, state } = await openPage({
    routePath: "/settings",
    width: 1440,
    theme: "light",
    settings: baseSettings({ master_country_override: "DE" }),
  });
  const card = await masterCard(page);
  await page.locator("#settings-master-country-override").click();
  await page.getByText(zh.settings.masterLocation.clear, { exact: true }).click();
  await saveGeneral(page);
  await page.getByText(zh.settings.general.saved, { exact: true }).waitFor();
  check(
    "clearing the override submits an empty string",
    state.lastPatch?.master_country_override === "",
    JSON.stringify(state.lastPatch?.master_country_override),
  );
  await shotElement(card, "settings-master-location-cleared-1440-light.png");
  await context.close();
}

/* 后端字段错误：端点 / 国家各自的 code 映射回字段，文案跟随语言。 */
{
  const { context, page, state, errors } = await openPage({
    routePath: "/settings",
    width: 1440,
    theme: "dark",
    settings: baseSettings(),
    patchError: "settings.master_geo_url_invalid",
  });
  const card = await masterCard(page);
  await page.fill("#settings-master-geo-url", "https://geo.example.test");
  await saveGeneral(page);
  const error = page.locator("#settings-master-geo-url-error");
  await error.waitFor({ state: "visible" });
  check(
    "backend master_geo_url_invalid is shown on the endpoint field",
    (await error.innerText()).trim() === zh.validation.masterGeoUrl,
    await error.innerText(),
  );
  await shotElement(card, "settings-master-location-validation-geo-1440-dark.png");
  // 这一屏故意让后端返回 400：浏览器会打一条 Failed to load resource，
  // 除它之外不允许出现别的 console error。
  const unexpected = errors.filter((message) => !message.includes("400"));
  check(
    "geo validation screenshot has no unexpected console errors",
    unexpected.length === 0,
    unexpected.join("\n"),
  );
  await context.close();
}

/* 前端校验：非 https 端点不发请求，错误直接落在字段上。 */
{
  const { context, page, state } = await openPage({
    routePath: "/settings",
    width: 1440,
    theme: "light",
    settings: baseSettings(),
  });
  const card = await masterCard(page);
  await page.fill("#settings-master-geo-url", "http://geo.example.test");
  await saveGeneral(page);
  const error = page.locator("#settings-master-geo-url-error");
  await error.waitFor({ state: "visible" });
  check(
    "client validation rejects non-https endpoints before PATCH",
    (await error.innerText()).trim() === zh.validation.masterGeoUrl &&
      state.lastPatch === null,
    `${await error.innerText()} / ${JSON.stringify(state.lastPatch)}`,
  );
  await shotElement(card, "settings-master-location-validation-client-1440-light.png");
  await context.close();
}

{
  const { context, page } = await openPage({
    routePath: "/settings",
    width: 390,
    height: 844,
    theme: "light",
    settings: baseSettings(),
    patchError: "settings.master_country_override_invalid",
  });
  const card = await masterCard(page);
  // 表单没有改动时保存栏是禁用的；先改一个无关字段让保存可点。
  await page.fill("#settings-panel-name", "PierWave Validation");
  await saveGeneral(page);
  const error = page.locator("#settings-master-country-override-error");
  await error.waitFor({ state: "visible" });
  check(
    "backend master_country_override_invalid is shown on the country field",
    (await error.innerText()).trim() === zh.validation.masterCountryCode,
    await error.innerText(),
  );
  const size = await overflow(page);
  check(
    "390 validation error has no horizontal overflow",
    !size.overflow,
    JSON.stringify(size),
  );
  await shotElement(card, "settings-master-location-validation-country-390-light.png");
  await context.close();
}

/* 旧后端：GET 不含这些键 → 整块降级，PATCH 不提交未知键。 */
{
  const legacy = baseSettings();
  for (const key of [
    "master_country_override",
    "master_country_detected",
    "master_geo_auto",
    "master_geo_url",
    "public_master_location",
  ]) {
    delete legacy[key];
  }
  const { context, page, state } = await openPage({
    routePath: "/settings",
    width: 1440,
    theme: "dark",
    settings: legacy,
  });
  const card = await masterCard(page);
  const unsupported = await card
    .getByText(zh.settings.masterLocation.unsupported)
    .count();
  check("legacy backend shows the unsupported notice", unsupported > 0);
  await page.fill("#settings-panel-name", "PierWave Legacy");
  await saveGeneral(page);
  await page.getByText(zh.settings.general.saved, { exact: true }).waitFor();
  const keys = Object.keys(state.lastPatch ?? {});
  check(
    "legacy backend never receives master location keys",
    !keys.some((key) => key.startsWith("master_") || key === "public_master_location"),
    keys.join(","),
  );
  await shotElement(card, "settings-master-location-unsupported-1440-dark.png");
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 2. 探针：有连线 / 无 master / 全离线 / 全降级 / reduced-motion       */
/* ------------------------------------------------------------------ */

async function openProbe({
  width = 1440,
  height = 1000,
  theme = "dark",
  reducedMotion = "no-preference",
  deviceScaleFactor = 1,
  masterCountryCode = MASTER_COUNTRY,
  servers = NORMAL_SERVERS,
}) {
  const opened = await openPage({
    routePath: "/status",
    width,
    height,
    theme,
    reducedMotion,
    deviceScaleFactor,
    publicStatus: statusFor(servers, masterCountryCode),
  });
  const { page } = opened;
  await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
  await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
    timeout: 30_000,
  });
  await page.waitForFunction(
    (expectedNodes) =>
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-nodes") === String(expectedNodes),
    globeCountryNodes(servers).length,
    { timeout: 30_000 },
  );
  await page.waitForFunction(() => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return false;
    const data = canvas
      .getContext("2d")
      ?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) return false;
    for (let index = 3; index < data.length; index += 4 * 97) {
      if (data[index] > 0) return true;
    }
    return false;
  });
  return opened;
}

async function globeAttrs(page) {
  return page.evaluate(() => {
    const globe = document.querySelector("[data-node-globe]");
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    return {
      master: globe?.getAttribute("data-globe-master-country"),
      arcs: globe?.getAttribute("data-globe-arcs"),
      drawn: globe?.getAttribute("data-globe-arcs-drawn"),
      stroke: globe?.getAttribute("data-globe-arc-stroke-px"),
      alpha: globe?.getAttribute("data-globe-arc-alpha"),
      dash: globe?.getAttribute("data-globe-arc-dash"),
      period: globe?.getAttribute("data-globe-arc-dash-period-ms"),
      motion: globe?.getAttribute("data-globe-arc-motion"),
      stageWidth: stage ? Math.round(stage.getBoundingClientRect().width) : 0,
    };
  });
}

async function canvasHash(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const context = canvas.getContext("2d");
    const data = context?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) return null;
    let hash = 2166136261;
    for (let index = 0; index < data.length; index += 1) {
      hash ^= data[index];
      hash = Math.imul(hash, 16777619);
    }
    return {
      hash: hash >>> 0,
      width: canvas.width,
      height: canvas.height,
    };
  });
}

async function captureGlobe(page, name) {
  // stage 在 ≥lg 时高度由内部绝对定位的球框决定，自身可能是 0 高；
  // 直接截地球根元素，既包含球面也包含标记与连线。
  const globe = page.locator("[data-node-globe]");
  await globe.waitFor({ state: "visible" });
  await shotElement(globe, `${name}.png`);
}

const probeCases = [
  { name: "arcs-1440-dark", width: 1440, theme: "dark" },
  { name: "arcs-1440-light", width: 1440, theme: "light" },
  { name: "arcs-390-dark", width: 390, theme: "dark" },
  { name: "arcs-390-light", width: 390, theme: "light" },
];

for (const item of probeCases) {
  const { context, page, errors } = await openProbe({
    width: item.width,
    height: item.width === 390 ? 844 : 1000,
    theme: item.theme,
  });
  const attrs = await globeAttrs(page);
  check(
    `probe ${item.name}: master country is exposed`,
    attrs.master === MASTER_COUNTRY,
    JSON.stringify(attrs),
  );
  check(
    `probe ${item.name}: arc count matches online targets`,
    attrs.arcs === String(EXPECTED_ARCS),
    JSON.stringify({ arcs: attrs.arcs, expected: EXPECTED_ARCS }),
  );
  check(
    `probe ${item.name}: at least one arc is drawn on the front hemisphere`,
    Number(attrs.drawn) > 0 && Number(attrs.drawn) <= EXPECTED_ARCS,
    JSON.stringify(attrs),
  );
  check(
    `probe ${item.name}: arc drawing parameters`,
    attrs.stroke === String(GLOBE_ARC_STROKE_PX) &&
      attrs.alpha === String(GLOBE_ARC_ALPHA) &&
      attrs.dash === `${GLOBE_ARC_DASH_PX}/${GLOBE_ARC_GAP_PX}` &&
      attrs.period === String(GLOBE_ARC_DASH_PERIOD_MS) &&
      attrs.motion === "flow",
    JSON.stringify(attrs),
  );
  if (item.width === 390) {
    const size = await overflow(page);
    check(
      `probe ${item.name}: no horizontal overflow`,
      !size.overflow,
      JSON.stringify(size),
    );
  }
  check(`probe ${item.name}: no console errors`, errors.length === 0, errors.join("\n"));
  await captureGlobe(page, `probe-${item.name}`);
  await context.close();
}

/* 2x 截图：1 CSS px 的弧线在 retina 上是 2 物理 px，方便肉眼核对。 */
{
  const { context, page } = await openProbe({
    width: 1440,
    theme: "dark",
    deviceScaleFactor: 2,
  });
  const attrs = await globeAttrs(page);
  check(
    "2x probe: arcs still present",
    attrs.arcs === String(EXPECTED_ARCS) && Number(attrs.drawn) > 0,
    JSON.stringify(attrs),
  );
  await captureGlobe(page, "probe-arcs-1440-dark-2x");
  await context.close();
}

/* 无 master：完全不画线。 */
{
  const { context, page, errors } = await openProbe({
    width: 1440,
    theme: "dark",
    masterCountryCode: null,
  });
  const attrs = await globeAttrs(page);
  check(
    "no master: no master country attribute",
    attrs.master === null,
    JSON.stringify(attrs),
  );
  check("no master: zero arc targets", attrs.arcs === "0", JSON.stringify(attrs));
  check("no master: nothing drawn", attrs.drawn === "0", JSON.stringify(attrs));
  check("no master: no console errors", errors.length === 0, errors.join("\n"));
  await captureGlobe(page, "probe-no-master-1440-dark");
  await context.close();
}

/* 全离线：即使公开了 master 也不画线。 */
{
  const { context, page } = await openProbe({
    width: 1440,
    theme: "light",
    servers: OFFLINE_SERVERS,
  });
  const attrs = await globeAttrs(page);
  check(
    "offline fixture: expected zero arc targets",
    EXPECTED_OFFLINE_ARCS === 0,
    String(EXPECTED_OFFLINE_ARCS),
  );
  check("offline: zero arc targets", attrs.arcs === "0", JSON.stringify(attrs));
  check("offline: nothing drawn", attrs.drawn === "0", JSON.stringify(attrs));
  await captureGlobe(page, "probe-offline-1440-light");
  await context.close();
}

/* 降级：心跳在线但 Xray 停止，仍算「有在线节点」，应连线；只有整国离线才跳过。 */
{
  const { context, page } = await openProbe({
    width: 1440,
    theme: "dark",
    servers: DEGRADED_SERVERS,
  });
  const attrs = await globeAttrs(page);
  check(
    "degraded fixture: partial countries still have arc targets",
    EXPECTED_DEGRADED_ARCS > 0,
    String(EXPECTED_DEGRADED_ARCS),
  );
  check(
    "degraded: arcs match targets",
    attrs.arcs === String(EXPECTED_DEGRADED_ARCS),
    JSON.stringify(attrs),
  );
  check(
    "degraded: all targets drawn",
    attrs.drawn === String(EXPECTED_DEGRADED_ARCS),
    JSON.stringify(attrs),
  );
  await captureGlobe(page, "probe-degraded-1440-dark");
  await context.close();
}

/* reduced-motion：虚线静止（画布 600ms 内完全不变），不自动旋转。 */
{
  const { context, page } = await openProbe({
    width: 1440,
    theme: "dark",
    reducedMotion: "reduce",
  });
  await page.waitForFunction(
    () =>
      Number(
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-arcs-drawn") ?? 0,
      ) > 0,
    { timeout: 30_000 },
  );
  const attrs = await globeAttrs(page);
  check(
    "reduced-motion: arcs are present but static",
    attrs.motion === "static" && Number(attrs.drawn) > 0,
    JSON.stringify(attrs),
  );
  const first = await canvasHash(page);
  await page.waitForTimeout(650);
  const second = await canvasHash(page);
  check(
    "reduced-motion: canvas is identical after 650ms",
    first !== null &&
      second !== null &&
      first.hash === second.hash &&
      first.width === second.width,
    JSON.stringify({ first, second }),
  );
  report.metrics.reducedMotionHash = first;
  await captureGlobe(page, "probe-reduced-motion-1440-dark");
  await context.close();
}

/* 连线存在性：同一稳定视角下，有 master 与无 master 的画布必须不同。 */
{
  const master = await openProbe({
    width: 1440,
    theme: "dark",
    reducedMotion: "reduce",
    masterCountryCode: MASTER_COUNTRY,
  });
  const masterAttrs = await globeAttrs(master.page);
  await master.page.waitForFunction(
    () =>
      Number(
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-arcs-drawn") ?? 0,
      ) > 0,
    { timeout: 30_000 },
  );
  const masterHash = await canvasHash(master.page);
  await captureGlobe(master.page, "probe-arcs-static-1440-dark");
  await master.context.close();

  const without = await openProbe({
    width: 1440,
    theme: "dark",
    reducedMotion: "reduce",
    masterCountryCode: null,
  });
  const withoutAttrs = await globeAttrs(without.page);
  check(
    "without master: arcs attribute is zero",
    withoutAttrs.arcs === "0" && withoutAttrs.drawn === "0",
    JSON.stringify(withoutAttrs),
  );
  const withoutHash = await canvasHash(without.page);
  await captureGlobe(without.page, "probe-no-arcs-static-1440-dark");
  await without.context.close();

  check(
    "same view: master arcs change the canvas pixels",
    masterHash !== null &&
      withoutHash !== null &&
      masterHash.hash !== withoutHash.hash,
    JSON.stringify({ masterHash, withoutHash, masterAttrs, withoutAttrs }),
  );
  report.metrics.arcCanvasHashes = {
    withMaster: masterHash,
    withoutMaster: withoutHash,
  };
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

server.close();
await browser.close();

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const readme = `# 主控位置验收截图 / Controller location acceptance

本目录由 \`web/scripts/shots-master-location.mjs\` 生成；数据由 Playwright 拦截
API 返回，不启动主控、不写库。运行前先 \`make web-build\`。

Generated by \`web/scripts/shots-master-location.mjs\`. API responses are mocked
by Playwright; no controller or database is started. Run \`make web-build\` first.

## 绘制参数 / Drawing parameters

- 连线线宽 / stroke width: \`${GLOBE_ARC_STROKE_PX}px\`
- 透明度 / alpha: \`${GLOBE_ARC_ALPHA}\`
- 虚线 / dash: \`${GLOBE_ARC_DASH_PX}px\` 实线 + \`${GLOBE_ARC_GAP_PX}px\` 间隔
- 虚线周期 / dash cycle: \`${GLOBE_ARC_DASH_PERIOD_MS}ms\`
- 颜色 / color: \`--globe-arc\`（品牌蓝 / brand blue）
- 主控国家 / master country: \`${MASTER_COUNTRY}\`
- 在线目标数 / expected online targets: \`${EXPECTED_ARCS}\`
- 全离线 / all offline targets: \`${EXPECTED_OFFLINE_ARCS}\`
- 全降级 / all degraded targets: \`${EXPECTED_DEGRADED_ARCS}\`
- 只画前半球；离线 / 降级 / 主控自己都不连线。
  Front hemisphere only; fully offline countries and the master's own country are skipped, while degraded countries still connect through their online nodes.

## 检查 / Checks

\`report.json\` 包含全部断言与画布读数。All assertions and canvas readings live in
\`report.json\`.
`;
writeFileSync(path.join(OUT, "README.md"), readme);

console.log(
  `master-location: ${report.checks.length - report.failures.length}/${report.checks.length} checks passed, ` +
    `${report.screenshots.length} screenshots -> ${path.relative(ROOT, OUT)}`,
);
if (report.failures.length > 0) {
  for (const failure of report.failures) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
