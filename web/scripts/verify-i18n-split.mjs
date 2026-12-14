// 语言拆包验收：网络请求 + 首访无中文闪烁 + 中英渲染 + 截图。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/verify-i18n-split.mjs`
//
// 覆盖：
// 1. 中文首访：只请求中文 i18n chunk，不请求 i18n-en；语言切到英文后才请求
//    i18n-en，且切换后页面文案立即变英文；
// 2. 英文首访（浏览器语言 en-US）：只请求 i18n-en（不请求 i18n-zh）；延迟
//    该 chunk 时 #root 为空占位，全程不出现中文（MutationObserver 记录）；
//    之后切到中文才按需下载 i18n-zh；
// 3. 公开 /status 页英文首访也只请求 i18n-en，不请求 i18n-zh；
// 4. 中英首页与公开页英文截图。
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";


const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "i18n-split"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
const NOW = Math.floor(Date.now() / 1000);
mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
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
      /* try next */
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

/* ------------------------------------------------------------------ */
/* 静态服务器（dist 快照，避免和并行 rebuild 抢文件）                  */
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

let SERVE = DIST;
if (process.env.DIST_DIR === undefined) {
  SERVE = mkdtempSync(path.join(tmpdir(), "pierwave-i18n-split-"));
  cpSync(DIST, SERVE, { recursive: true });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = path.resolve(SERVE, relative);
    if (!file.startsWith(SERVE)) throw new Error("path escape");
    let info = await stat(file).catch(() => null);
    if (info === null || info.isDirectory()) {
      file = path.join(SERVE, "index.html");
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
/* fixtures：概览页需要的 admin 数据                                   */
/* ------------------------------------------------------------------ */

const GB = 1024 ** 3;
const HOUR = 3600;
const START = Math.floor(NOW / HOUR) * HOUR - 167 * HOUR;

const PLAN = [
  { code: "US", names: { zh: ["美西-01", "美西-02"], en: ["us-west-01", "us-west-02"] }, group: { zh: "北美", en: "North America" } },
  { code: "JP", names: { zh: ["东京-01", "东京-02"], en: ["tokyo-01", "tokyo-02"] }, group: { zh: "日本", en: "Japan" } },
  { code: "DE", names: { zh: ["法兰克福-01"], en: ["frankfurt-01"] }, group: { zh: "欧洲", en: "Europe" } },
  { code: "SG", names: { zh: ["新加坡-01"], en: ["singapore-01"] }, group: { zh: "东南亚", en: "Southeast Asia" } },
];

function buildServers(english) {
  const items = [];
  let index = 0;
  for (const plan of PLAN) {
    for (const name of plan.names[english ? "en" : "zh"]) {
      index += 1;
      const offline = index === 6;
      items.push({
        id: `srv-${index}`,
        name,
        address: `10.10.0.${index}`,
        xray_mode: "auto",
        status: offline ? "offline" : "online",
        last_seen_at: offline ? NOW - 7 * HOUR : NOW - 30,
        config_version: 3,
        created_at: NOW - 30 * 86400,
        group_name: plan.group[english ? "en" : "zh"],
        agent_version: "0.19.3",
        allow_agent_upgrade: false,
        agent_target_version: null,
        xray_running: offline ? null : true,
        nginx_running: offline ? null : true,
        load1: offline ? null : 0.4,
        mem_used: offline ? null : 5 * GB,
        mem_total: offline ? null : 8 * GB,
        disk_used: offline ? null : 45 * GB,
        disk_total: offline ? null : 80 * GB,
        uptime_secs: offline ? null : 20 * 86400,
        latency_ms: offline ? null : 30 + index,
        health_at: offline ? null : NOW - 30,
        arch: "x86_64",
        os_name: "Ubuntu",
        os_version: "24.04",
        virt: "kvm",
        country_code: plan.code,
        paid_until: null,
        price_cents: null,
        currency: null,
        billing_cycle: null,
        billing_cycle_count: null,
        billing_cycle_unit: null,
      });
    }
  }
  return items;
}

function buildHealth(servers) {
  const buckets = (server) =>
    Array.from({ length: 168 }, (_, i) => ({
      ts: START + i * HOUR,
      online: server.status === "online",
      online_ratio: server.status === "online" ? 1 : 0,
      load1: server.status === "online" ? 0.4 : null,
      mem_ratio: server.status === "online" ? 0.6 : null,
      disk_ratio: server.status === "online" ? 0.55 : null,
      samples: 12,
    }));
  return {
    generated_at: NOW,
    hours: 168,
    bucket: HOUR,
    summary: { online_ratio_24h: 0.96, abnormal_servers: 1, worst_disk_ratio: 0.55 },
    servers: servers.map((s) => ({
      id: s.id,
      name: s.name,
      online_ratio: s.status === "online" ? 1 : 0,
      buckets: buckets(s),
    })),
  };
}

const STATS = {
  servers: { total: 6, online: 5 },
  users: { total: 5, active: 5 },
  packages: { total: 2, instances: 3 },
  traffic: { today_bytes: 32 * GB, month_bytes: 254 * GB },
  alerts: {
    expired_instances: 0,
    exhausted_instances: 0,
    offline_servers: 1,
    expiring_certs: 0,
  },
};

const TRAFFIC_DAYS = Array.from({ length: 7 }, (_, index) => ({
  date: `2026-11-${16 + index}`,
  uplink: (index + 2) * GB,
  downlink: (index + 5) * GB,
  weighted: (index + 7) * GB,
}));

const AGGREGATE = {
  kpi: {
    servers_online: 5,
    servers_total: 6,
    nodes: 6,
    traffic_today: 32 * GB,
    traffic_month: 254 * GB,
    uptime_24h: 96.4,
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
};

const SETTINGS = {
  panel_name: "PierWave",
  login_max_attempts: 5,
  login_lock_secs: 600,
  session_ttl_hours: 72,
  agent_upgrade_concurrency: 1,
  public_status_enabled: 1,
  public_billing_visible: 1,
  fx_rates: "",
  fx_rates_updated_at: 0,
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function handleApi(route, { english }) {
  const url = new URL(route.request().url());
  const pathname = url.pathname;
  const servers = buildServers(english);

  if (pathname === "/api/v1/auth/me") {
    return json(route, {
      user: { id: "u-admin", username: "admin", role: "admin", short_code: "AD" },
    });
  }
  if (pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.3", panel_name: "PierWave" });
  }
  if (pathname === "/api/v1/settings") {
    return json(route, { items: SETTINGS, secret_errors: null });
  }
  if (pathname === "/api/v1/updates") {
    return json(route, {
      master: {
        current: "0.19.3",
        latest: "0.19.3",
        update_available: false,
        release_url: null,
        released_at: null,
        checked_at: NOW,
        error: null,
      },
      agents: { current_protocol: 1, min_supported: 1, versions: [{ version: "0.19.3", count: servers.length }] },
    });
  }
  if (pathname === "/api/v1/servers") return json(route, { items: servers });
  if (pathname === "/api/v1/nodes") {
    return json(route, { items: [], total: 0, page: 1, per_page: 200 });
  }
  if (pathname === "/api/v1/overview/server-health") {
    return json(route, buildHealth(servers));
  }
  if (pathname === "/api/v1/overview") return json(route, AGGREGATE);
  if (pathname === "/api/v1/stats/overview") return json(route, STATS);
  if (pathname === "/api/v1/stats/traffic") return json(route, { days: TRAFFIC_DAYS });
  if (pathname === "/api/v1/chains") return json(route, { items: [] });
  if (pathname === "/api/v1/enforcement/events") return json(route, { items: [] });
  if (pathname === "/api/v1/me/summary") {
    return json(route, { items: [] });
  }
  if (pathname === "/api/v1/public/status") {
    return json(route, {
      panel_name: "PierWave Status",
      generated_at: NOW,
      billing_hidden: false,
      summary: {
        servers_total: 0,
        servers_online: 0,
        nodes_total: 0,
        traffic_today: 0,
        traffic_month: 0,
        master_country_code: "JP",
      },
      servers: [],
      groups: [],
      series: null,
    });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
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
  chunks: findChunks(),
  checks: [],
  requests: {},
  screenshots: [],
};

function findChunks() {
  const assets = readdirSync(path.join(DIST, "assets"));
  const sizes = {};
  for (const name of assets) {
    // 只统计语言词典块（i18n-zh-* / i18n-en-*）；i18n-<hash>.js 是
    // 不含文案的 i18n 运行时代码块，不属于「语言包」。
    if (!/^i18n-(zh|en)-.*\.js$/.test(name)) continue;
    const file = path.join(DIST, "assets", name);
    sizes[name] = {
      raw: statSync(file).size,
      // 与基线测量保持一致：`gzip -9` 的字节数（Node 内置 zlib 的结果略大）。
      gzip: Number(
        execFileSync("sh", ["-c", `gzip -9 -c ${JSON.stringify(file)} | wc -c`], {
          encoding: "utf8",
        }).trim(),
      ),
    };
  }
  return sizes;
}

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const INDEX_HTML = readFileSync(path.join(DIST, "index.html"), "utf8");
const CHUNK_NAMES = Object.keys(report.chunks);
check(
  "中英词典各自成块（不把中文静态塞进入口）",
  CHUNK_NAMES.some((name) => /^i18n-zh-/.test(name)) &&
    CHUNK_NAMES.some((name) => /^i18n-en-/.test(name)),
  CHUNK_NAMES.join(","),
);
check(
  "index.html 不预加载任何语言 chunk",
  !/\/assets\/i18n-(zh|en)-[^"]+\.js/.test(INDEX_HTML),
  (INDEX_HTML.match(/\/assets\/i18n-(zh|en)-[^"]+\.js/g) ?? []).join(","),
);

/** 记录 JS 请求：用于证明「首屏只有当前语言，切换后才拉另一种语言」。 */
function trackRequests(page, bucket) {
  page.on("request", (request) => {
    if (request.resourceType() !== "script") return;
    bucket.push({ url: request.url(), at: Date.now() });
  });
}

async function newPage({ language, storedLocale, englishData, delayEnMs = 0 }) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    colorScheme: "dark",
    locale: language,
  });
  await context.addInitScript(
    ({ storedLocale }) => {
      localStorage.setItem("pierwave.theme", "dark");
      if (storedLocale) localStorage.setItem("pierwave.locale", storedLocale);
      // 记录 #root 里是否出现过中文：英文首访如果先渲染中文，这里一定抓得到。
      window.__cjkSeen = [];
      const cjk = /[\u4e00-\u9fff]/;
      const scan = () => {
        const root = document.getElementById("root");
        const text = root?.innerText ?? "";
        if (cjk.test(text)) window.__cjkSeen.push(text.slice(0, 120));
      };
      new MutationObserver(scan).observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    },
    { storedLocale },
  );
  const page = await context.newPage();
  await page.route("**/api/v1/**", (route) =>
    handleApi(route, { english: englishData }),
  );
  if (delayEnMs > 0) {
    await page.route("**/i18n-en-*.js", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, delayEnMs));
      await route.continue();
    });
  }
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  return { context, page, errors };
}

async function waitForOverview(page) {
  await page.waitForSelector('[data-slot="content-frame"]', { timeout: 30_000 });
  await page.waitForFunction(
    () => document.body.innerText.trim().length > 200,
    undefined,
    { timeout: 30_000 },
  );
  // 图表与卡片渐入（动效 150–220ms），等稳定后再截图。
  await page.waitForTimeout(900);
}

async function visibleText(page) {
  return page.evaluate(() => {
    const walker = document.createTreeWalker(
      document.getElementById("main-content") ?? document.body,
      NodeFilter.SHOW_TEXT,
    );
    let text = "";
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentElement;
      if (
        parent &&
        !parent.closest(".sr-only") &&
        parent.getClientRects().length > 0 &&
        getComputedStyle(parent).visibility !== "hidden"
      ) {
        text += node.textContent ?? "";
      }
      node = walker.nextNode();
    }
    return text.replace(/\s+/g, " ").trim();
  });
}

async function switchLocale(page, label) {
  const trigger = page.getByRole("button", { name: /账号菜单|Account menu/ });
  await trigger.click();
  const language = page.getByRole("menuitem", { name: /语言 \/ Language|Language \/ 语言/ });
  await language.hover();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

/* ------------------------------------------------------------------ */
/* 场景 1：中文首访 + 切到英文                                         */
/* ------------------------------------------------------------------ */

{
  const requests = [];
  report.requests.zhFirstVisit = requests;
  const { context, page, errors } = await newPage({
    language: "zh-CN",
    storedLocale: "zh-CN",
    englishData: false,
  });
  trackRequests(page, requests);
  await page.goto(BASE, { waitUntil: "load" });
  await waitForOverview(page);

  const enRequests = requests.filter((r) => /\/i18n-en-/.test(r.url));
  check("中文首访不请求英文 chunk", enRequests.length === 0, JSON.stringify(enRequests));
  check(
    "中文首访只请求一个 i18n chunk（中文）",
    requests.filter((r) => /\/i18n-zh-/.test(r.url)).length === 1,
    requests
      .filter((r) => /\/i18n-zh-/.test(r.url))
      .map((r) => r.url.split("/").pop())
      .join(","),
  );
  check(
    "html lang = zh-CN",
    (await page.evaluate(() => document.documentElement.lang)) === "zh-CN",
  );
  check(
    "中文文案渲染正常",
    (await page.getByRole("link", { name: "概览" }).count()) > 0 &&
      (await visibleText(page)).includes("服务器"),
  );

  // 首屏（切换前）实际请求的脚本清单，作为「只请求当前语言」的证据。
  report.requests.zhFirstScreen = requests.map((r) => ({ ...r }));
  await page.screenshot({ path: path.join(OUT, "home-zh.png") });
  report.screenshots.push("home-zh.png");

  // 切到英文：点击之后才允许出现 i18n-en 请求。
  const clickedAt = Date.now();
  await switchLocale(page, "English");
  await page.waitForFunction(
    () => document.documentElement.lang === "en",
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(400);

  report.requests.zhSwitch = { clickedAt, requests: requests.map((r) => ({ ...r })) };
  const after = requests.filter(
    (r) => /\/i18n-en-/.test(r.url) && r.at >= clickedAt,
  );
  check(
    "切换语言后英文 chunk 才加载",
    after.length === 1,
    JSON.stringify(after.map((r) => r.url.split("/").pop())),
  );
  check(
    "切换后 html lang = en",
    (await page.evaluate(() => document.documentElement.lang)) === "en",
  );
  const textAfterSwitch = await visibleText(page);
  check(
    "切换后页面文案立即变英文",
    (await page.getByRole("link", { name: "Overview" }).count()) > 0 &&
      textAfterSwitch.includes("Servers") &&
      !textAfterSwitch.includes("概览"),
  );

  await page.screenshot({ path: path.join(OUT, "home-en.png") });
  report.screenshots.push("home-en.png");

  // 英文页里再切回中文：中文词典在首屏，零额外请求。
  const beforeBack = requests.length;
  await switchLocale(page, "简体中文");
  await page.waitForFunction(
    () => document.documentElement.lang === "zh-CN",
    undefined,
    { timeout: 15_000 },
  );
  check(
    "切回中文不产生额外 chunk 请求",
    requests.length === beforeBack,
    `${beforeBack} → ${requests.length}`,
  );

  // 英文 chunk 已缓存：再切回英文不应重复下载。
  const enBeforeSecondSwitch = requests.filter((r) => /\/i18n-en-/.test(r.url)).length;
  await switchLocale(page, "English");
  await page.waitForFunction(
    () => document.documentElement.lang === "en",
    undefined,
    { timeout: 15_000 },
  );
  const enAfterSecondSwitch = requests.filter((r) => /\/i18n-en-/.test(r.url)).length;
  check(
    "再次切到英文使用缓存，不重复请求",
    enBeforeSecondSwitch === 1 && enAfterSecondSwitch === 1,
    `${enBeforeSecondSwitch} → ${enAfterSecondSwitch}`,
  );

  check("无未捕获脚本错误", errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 2：英文首访（延迟 en chunk，验证无中文闪烁）                    */
/* ------------------------------------------------------------------ */

{
  const requests = [];
  report.requests.enFirstVisit = requests;
  const { context, page, errors } = await newPage({
    language: "en-US",
    storedLocale: null,
    englishData: true,
    delayEnMs: 700,
  });
  trackRequests(page, requests);
  await page.goto(BASE, { waitUntil: "load" });

  // chunk 还在延迟：此时页面只能是空占位，不能有中文，也不能有键名。
  await page.waitForTimeout(250);
  const placeholderText = await page.evaluate(
    () => document.getElementById("root")?.innerText ?? "",
  );
  check(
    "英文首访加载期间是空占位（无中文）",
    placeholderText.trim() === "",
    JSON.stringify(placeholderText.slice(0, 80)),
  );
  await page.screenshot({ path: path.join(OUT, "home-en-loading.png") });
  report.screenshots.push("home-en-loading.png");

  await waitForOverview(page);
  const enRequests = requests.filter((r) => /\/i18n-en-/.test(r.url));
  check(
    "英文首访在首帧前请求英文 chunk",
    enRequests.length === 1,
    JSON.stringify(enRequests.map((r) => r.url.split("/").pop())),
  );
  const zhRequests = requests.filter((r) => /\/i18n-zh-/.test(r.url));
  check(
    "英文首访不请求中文 chunk",
    zhRequests.length === 0,
    JSON.stringify(zhRequests.map((r) => r.url.split("/").pop())),
  );
  const cjkSeen = await page.evaluate(() => window.__cjkSeen ?? []);
  check("英文首访全程无中文闪烁", cjkSeen.length === 0, JSON.stringify(cjkSeen));
  check(
    "英文首访 html lang = en",
    (await page.evaluate(() => document.documentElement.lang)) === "en",
  );
  const text = await visibleText(page);
  check(
    "英文首访渲染英文文案",
    (await page.getByRole("link", { name: "Overview" }).count()) > 0 &&
      text.includes("Servers"),
  );
  report.requests.enFirstScreen = requests.map((r) => ({ ...r }));
  await page.screenshot({ path: path.join(OUT, "home-en-first-visit.png") });
  report.screenshots.push("home-en-first-visit.png");

  // 英文首访后再切到中文：中文 chunk 在这一刻才按需下载，不能重新请求英文。
  const switchToZhAt = Date.now();
  await switchLocale(page, "简体中文");
  await page.waitForFunction(
    () => document.documentElement.lang === "zh-CN",
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(300);
  const zhAfterSwitch = requests.filter(
    (r) => /\/i18n-zh-/.test(r.url) && r.at >= switchToZhAt,
  );
  check(
    "英文首访切到中文后才加载中文 chunk",
    zhAfterSwitch.length === 1,
    JSON.stringify(zhAfterSwitch.map((r) => r.url.split("/").pop())),
  );
  const zhText = await visibleText(page);
  check(
    "英文首访切到中文后页面文案变中文",
    (await page.getByRole("link", { name: "概览" }).count()) > 0 &&
      zhText.includes("服务器"),
  );
  check("英文首访无未捕获脚本错误", errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 场景 3：公开页英文首访只请求英文词典                                */
/* ------------------------------------------------------------------ */

{
  const requests = [];
  report.requests.publicEnFirstVisit = requests;
  const { context, page, errors } = await newPage({
    language: "en-US",
    storedLocale: null,
    englishData: true,
  });
  trackRequests(page, requests);
  await page.goto(`${BASE}/status`, { waitUntil: "load" });
  await page.waitForSelector("header[data-status-header]", {
    timeout: 30_000,
  });
  await page.waitForTimeout(500);
  const zhRequests = requests.filter((r) => /\/i18n-zh-/.test(r.url));
  const enRequests = requests.filter((r) => /\/i18n-en-/.test(r.url));
  check(
    "公开页英文首访只请求英文 chunk",
    enRequests.length === 1 && zhRequests.length === 0,
    JSON.stringify({
      en: enRequests.map((r) => r.url.split("/").pop()),
      zh: zhRequests.map((r) => r.url.split("/").pop()),
    }),
  );
  check(
    "公开页英文首访不请求中文 chunk",
    zhRequests.length === 0,
    JSON.stringify(zhRequests.map((r) => r.url.split("/").pop())),
  );
  check(
    "公开页英文首访 html lang = en",
    (await page.evaluate(() => document.documentElement.lang)) === "en",
  );
  report.requests.publicEnFirstScreen = requests.map((r) => ({ ...r }));
  await page.screenshot({ path: path.join(OUT, "public-en-first-visit.png") });
  report.screenshots.push("public-en-first-visit.png");
  check("公开页英文首访无未捕获脚本错误", errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

await browser.close();
server.close();
writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(`\nscreenshots → ${path.relative(WEB, OUT)}`);
if (report.failures?.length) {
  console.error(`\n${report.failures.length} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${report.checks.length} checks passed`);
}
