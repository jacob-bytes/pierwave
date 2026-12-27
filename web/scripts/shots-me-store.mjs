// 商店 / 订单 / 兑换码的验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 用户端 /store（顶层页，不套 MeShell）：有 / 无当前套餐、空商店、购买确认、
//   订单付款说明、兑换成功 / 失败；390 与 1440、亮暗主题。
// - 导航：/me 顶部标签只剩四项（无商店）；1440 侧栏「自助」组有「我的 / 商店」；
//   390 商店从侧栏抽屉进入（底部导航仍只有四个门户页）。
// - 旧书签 /me/store 重定向到 /store。
// - 管理端：套餐列表的「已上架 / 未上架」列、套餐表单商店区块（含空价格
//   阻止提交）、订单页三态与状态筛选、兑换码生成 / 未使用码。
// - 读数：门户容器宽度（1440 = 1200）、网格列数（1440 = 3 / 390 = 1）、
//   卡片顺序 = store_sort、当前套餐徽章唯一、进行中 CTA 禁用、价格格式、
//   无横向溢出、无内部字段泄漏。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-store.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-store"),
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
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const DAY = 86_400;

/**
 * 刻意让 API 顺序与 store_sort 不一致，并混入一条显式未上架的套餐：
 * 商店页必须自己过滤 + 排序，不能依赖后端返回顺序。
 */
const STORE_PACKAGES = [
  {
    id: "pkg-year",
    name: "年付 1T",
    price_cents: 99_000,
    currency: "CNY",
    period_days: 365,
    quota_bytes: 1024 * GB,
    speed_limit_kbps: 0,
    forward_limit: 20,
    chain_limit: 10,
    store_note: "长期使用更划算；不限速。",
    store_sort: 30,
    store_visible: true,
  },
  {
    id: "pkg-lite",
    name: "轻量 50G",
    price_cents: 2_900,
    currency: "CNY",
    period_days: 30,
    quota_bytes: 50 * GB,
    speed_limit_kbps: 100_000,
    forward_limit: 3,
    chain_limit: 1,
    store_note: "适合轻度使用，三台设备以内。",
    store_sort: 10,
    store_visible: true,
  },
  {
    id: "pkg-pro",
    name: "进阶 200G",
    price_cents: 9_950,
    currency: "CNY",
    period_days: 30,
    quota_bytes: 200 * GB,
    speed_limit_kbps: 300_000,
    forward_limit: 10,
    chain_limit: 3,
    store_note: null,
    store_sort: 20,
    store_visible: true,
  },
  {
    // 后端按契约不会返回；这里放进来验证前端也挡得住。
    id: "pkg-hidden",
    name: "未上架套餐",
    price_cents: 1_900,
    period_days: 30,
    quota_bytes: 10 * GB,
    speed_limit_kbps: 50_000,
    forward_limit: 0,
    chain_limit: 0,
    store_note: "不应该出现在商店里",
    store_sort: 5,
    store_visible: false,
  },
];

const MY_ORDERS = [
  {
    id: "ord-2026-0001",
    user_id: "u-kenji",
    package_id: "pkg-pro",
    package_name_snapshot: "进阶 200G",
    amount_cents: 9_950,
    currency: "CNY",
    provider: "manual",
    status: "pending",
    note: "请在工作日开通",
    created_at: NOW - 2 * 3600,
  },
  {
    id: "ord-2026-0002",
    user_id: "u-kenji",
    package_id: "pkg-lite",
    package_name_snapshot: "轻量 50G",
    amount_cents: 2_900,
    currency: "CNY",
    provider: "manual",
    status: "paid",
    created_at: NOW - 26 * 3600,
  },
  {
    id: "ord-2025-1188",
    user_id: "u-kenji",
    package_id: "pkg-year",
    package_name_snapshot: "年付 1T",
    amount_cents: 99_000,
    currency: "CNY",
    provider: "manual",
    status: "fulfilled",
    created_at: NOW - 9 * DAY,
  },
  {
    id: "ord-2025-1170",
    user_id: "u-kenji",
    package_id: "pkg-pro",
    package_name_snapshot: "进阶 200G",
    amount_cents: 9_950,
    currency: "CNY",
    provider: "manual",
    status: "cancelled",
    created_at: NOW - 12 * DAY,
  },
];

const USERS = [
  { id: "u-kenji", username: "kenji", role: "user" },
  { id: "u-mio", username: "mio", role: "user" },
  { id: "u-lin", username: "lin", role: "user" },
];

const ADMIN_ORDERS = [
  { ...MY_ORDERS[0], user_id: "u-kenji" },
  { ...MY_ORDERS[1], user_id: "u-mio" },
  { ...MY_ORDERS[2], user_id: "u-lin" },
  { ...MY_ORDERS[3], user_id: "u-kenji" },
];

const ADMIN_PACKAGES = STORE_PACKAGES.map((item, index) => ({
  id: item.id,
  name: item.name,
  quota_bytes: item.quota_bytes,
  period_days: item.period_days,
  direction: "both",
  node_ratio: 1,
  node_scope: "all",
  node_ids: [],
  node_count: 4,
  user_count: [2, 7, 1, 0][index],
  rule_template_id: null,
  subscription_template_id: null,
  forward_limit: item.forward_limit,
  forward_server_ids: [],
  chain_limit: item.chain_limit,
  chain_template_ids: [],
  store_visible: item.store_visible,
  price_cents: item.price_cents,
  store_sort: item.store_sort,
  store_note: item.store_note,
}));

/** 英文场景的商店数据：套餐名 / 卖点是管理员内容，截图里也应该是英文。 */
const EN_NAMES = {
  "pkg-year": "Yearly 1T",
  "pkg-lite": "Lite 50G",
  "pkg-pro": "Pro 200G",
};
const EN_NOTES = {
  "pkg-year": "Cheaper for the long run; no speed limit.",
  "pkg-lite": "Great for light use, up to three devices.",
  "pkg-pro": null,
  "pkg-hidden": "Should never appear in the store",
};
const STORE_PACKAGES_EN = STORE_PACKAGES.map((item) => ({
  ...item,
  name: EN_NAMES[item.id] ?? item.name,
  store_note: EN_NOTES[item.id] ?? item.store_note,
}));
const MY_ORDERS_EN = MY_ORDERS.map((order) => ({
  ...order,
  package_name_snapshot:
    EN_NAMES[order.package_id] ?? order.package_name_snapshot,
}));

function meSummary({ withPackage = true, english = false } = {}) {
  const packageName = english ? "Lite 50G" : "轻量 50G";
  const used = 24.7 * GB;
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: used,
      quota_bytes: 50 * GB,
      quota_exceeded: false,
    },
    package: withPackage
      ? { name: packageName, traffic_limit: 50 * GB, expires_at: NOW + 26 * DAY }
      : null,
    usage: {
      used_bytes: withPackage ? used : 0,
      remaining_bytes: withPackage ? 50 * GB - used : 0,
      days_left: withPackage ? 26 : 0,
      // 无套餐用 `none`：避免站点把「从没开通」渲染成「已过期」告警。
      status: withPackage ? "active" : "none",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - DAY,
    },
    forward_limit: 3,
    forward_servers: [],
    packages: withPackage
      ? [
          {
            id: "pkg-instance-1",
            package_id: "pkg-lite",
            package_name: packageName,
            quota_override: null,
            quota_bytes: 50 * GB,
            used_bytes: used,
            status: "active",
            expires_at: NOW + 26 * DAY,
            reset_day: 12,
            direction: "both",
            node_ratio: 1,
          },
        ]
      : [],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const PUBLIC_SITE = {
  contact: {
    telegram: "@pierwave_support",
    email: "support@pierwave.dev",
    note: "工作日 10:00–19:00",
  },
  announcement: null,
};

const UPDATES = {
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

/* ------------------------------------------------------------------ */
/* mock                                                               */
/* ------------------------------------------------------------------ */

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function mockState(options) {
  return {
    role: "user",
    emptyStore: false,
    withPackage: true,
    redeem: "success",
    emptyOrders: false,
    ...options,
  };
}

async function mockApi(page, rawOptions = {}) {
  const options = mockState(rawOptions);
  const requests = [];
  const english = options.locale === "en";
  const storePackages = english ? STORE_PACKAGES_EN : STORE_PACKAGES;
  // 每个场景一份可变副本：取消场景会在同一页面里改状态并重新拉取。
  const myOrders = (english ? MY_ORDERS_EN : MY_ORDERS).map((order) => ({
    ...order,
  }));
  const adminOrders = ADMIN_ORDERS.map((order) => ({ ...order }));

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    requests.push({ method: request.method(), path: p, url: url.toString() });

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: options.role === "admin" ? "u-admin" : "u-kenji",
          username: options.role === "admin" ? "admin" : "kenji",
          role: options.role,
          short_code: options.role === "admin" ? "admin" : "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave" });
    }
    if (p === "/api/v1/public/site") return json(route, PUBLIC_SITE);
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/me/summary") {
      return json(
        route,
        meSummary({ withPackage: options.withPackage, english }),
      );
    }
    if (p === "/api/v1/me/store") {
      if (options.emptyStore) {
        return json(route, {
          packages: [],
          current_package_ids: [],
          pending_orders: [],
        });
      }
      return json(route, {
        packages: storePackages,
        current_package_ids: options.withPackage ? ["pkg-lite"] : [],
        pending_orders: myOrders
          // 新契约：进行中订单（待支付 + 已支付待开通）都占用购买 CTA。
          .filter((order) => order.status === "pending" || order.status === "paid")
          .map((order) => ({
            id: order.id,
            package_id: order.package_id,
            status: order.status,
          })),
      });
    }
    if (p === "/api/v1/me/store/orders") {
      return json(route, { items: options.emptyOrders ? [] : myOrders });
    }
    if (
      /^\/api\/v1\/me\/store\/orders\/[^/]+\/cancel$/.test(p) &&
      request.method() === "POST"
    ) {
      const id = decodeURIComponent(p.split("/")[6]);
      const target = myOrders.find((order) => order.id === id);
      if (!target) {
        return json(
          route,
          { error: "订单不存在", code: "order.not_found" },
          404,
        );
      }
      if (target.status === "cancelled") {
        return json(route, { order: target, already_cancelled: true });
      }
      if (target.status !== "pending") {
        return json(
          route,
          {
            error: "订单当前状态不允许取消",
            code: "order.status_conflict",
            params: {
              order_id: target.id,
              current_status: target.status,
              required_status: "pending",
            },
          },
          409,
        );
      }
      target.status = "cancelled";
      target.cancelled_at = NOW;
      return json(route, { order: target, already_cancelled: false });
    }
    if (p === "/api/v1/me/store/redeem" && request.method() === "POST") {
      if (options.redeem === "error") {
        return json(route, { error: "兑换码无效或已使用" }, 400);
      }
      return json(route, {
        package_instance_id: "pkg-instance-redeemed",
        package_name: english ? "Lite 50G" : "轻量 50G",
        expires_at: NOW + 30 * DAY,
        period_days: 30,
        stacked: true,
      });
    }
    if (p === "/api/v1/packages") return json(route, { items: ADMIN_PACKAGES });
    if (p === "/api/v1/rule-templates") return json(route, { items: [] });
    if (p === "/api/v1/subscription-templates") return json(route, { items: [] });
    if (p === "/api/v1/chain-templates") return json(route, { items: [] });
    if (p === "/api/v1/users") return json(route, { items: USERS });
    if (p === "/api/v1/servers") return json(route, { items: [] });
    if (p.startsWith("/api/v1/nodes")) {
      return json(route, { items: [], total: 0, page: 1, per_page: 100 });
    }
    if (p === "/api/v1/orders") {
      const status = url.searchParams.get("status");
      const items = options.emptyOrders
        ? []
        : status
          ? adminOrders.filter((order) => order.status === status)
          : adminOrders;
      return json(route, { items });
    }
    if (/^\/api\/v1\/orders\/[^/]+\/(mark-paid|fulfill)$/.test(p)) {
      const id = decodeURIComponent(p.split("/")[4]);
      const target = adminOrders.find((order) => order.id === id);
      return json(route, {
        order: {
          ...(target ?? adminOrders[0]),
          status: p.endsWith("mark-paid") ? "paid" : "fulfilled",
        },
      });
    }
    if (p === "/api/v1/redeem-codes" && request.method() === "POST") {
      const body = request.postDataJSON();
      const count = Math.min(100, Math.max(1, Number(body.count) || 1));
      return json(route, {
        codes: Array.from(
          { length: count },
          (_, index) => `PW-${String(index + 1).padStart(2, "0")}-K7QM`,
        ),
        count,
        package_id: body.package_id,
        expires_at: body.expires_at ?? null,
      });
    }
    if (p === "/api/v1/redeem-codes") {
      return json(route, {
        items: [
          { code: "PW-UN-01-H2ZK", package_id: "pkg-lite", expires_at: NOW + 30 * DAY },
          { code: "PW-UN-02-9XQD", package_id: "pkg-lite", expires_at: null },
          { code: "PW-UN-03-LM4V", package_id: "pkg-lite", expires_at: NOW + 90 * DAY },
        ],
      });
    }
    // 其余接口用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });

  return requests;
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

async function newPage(options = {}) {
  const {
    width = 1440,
    height = 1000,
    theme = "dark",
    role = "user",
    emptyStore = false,
    withPackage = true,
    redeem = "success",
    emptyOrders = false,
    locale = "zh-CN",
  } = options;
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    permissions: ["clipboard-read", "clipboard-write"],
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
  const requests = await mockApi(page, {
    role,
    emptyStore,
    withPackage,
    redeem,
    emptyOrders,
    locale,
  });
  return { context, page, errors, requests };
}

async function settleStore(page) {
  await page.waitForSelector('[data-slot="me-store"]', { timeout: 10_000 });
  await page.waitForTimeout(300);
}

async function gotoStore(page) {
  await page.goto(`${BASE}/store`, { waitUntil: "networkidle" });
  await settleStore(page);
}

async function measureStore(page) {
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
    const main = document.getElementById("main-content");
    const cards = [...document.querySelectorAll('[data-slot="me-store-card"]')];
    const text = (element) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const storePage = document.querySelector('[data-slot="store-page"]');
    const aside = document.querySelector("aside");
    const asideStyle = aside ? getComputedStyle(aside) : null;
    const activeSidebar = aside?.querySelector('a[aria-current="page"]');
    const h1 = document.querySelector("main h1");
    const breadcrumb = document.querySelector('header nav[aria-label="面包屑"]');
    const internalFieldNames = ["node_ratio", "store_visible", "price_cents", "direction"];
    const mainText = main?.innerText ?? "";
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      storePage: box(storePage),
      storePageMaxWidth: storePage
        ? getComputedStyle(storePage).maxWidth
        : null,
      h1: {
        count: document.querySelectorAll("main h1").length,
        text: text(h1),
        srOnly: h1?.classList.contains("sr-only") ?? false,
      },
      breadcrumb: text(breadcrumb),
      documentTitle: document.title,
      hasTabs: Boolean(document.querySelector('[data-slot="me-tabs"]')),
      hasBottomNav: Boolean(
        document.querySelector('[data-slot="me-bottom-nav"]'),
      ),
      aside: {
        display: asideStyle?.display ?? null,
        width: aside?.getBoundingClientRect().width ?? null,
        text: aside?.innerText?.replace(/\s+/g, " ").trim() ?? null,
        active: text(activeSidebar),
      },
      cards: cards.map((card) => {
        const note = card.querySelector('[data-slot="me-store-note"]');
        const buy = card.querySelector('[data-slot="me-store-buy"]');
        return {
          id: card.dataset.packageId,
          box: box(card),
          name: text(card.querySelector('[data-slot="me-store-name"]')),
          price: text(card.querySelector('[data-slot="me-store-price"]')),
          noteText: note ? text(note) : null,
          noteHeight: note ? note.getBoundingClientRect().height : null,
          currentBadges: card.querySelectorAll(
            '[data-slot="me-store-current-badge"]',
          ).length,
          buy: {
            disabled: buy ? buy.disabled : null,
            text: text(buy),
          },
          scrollWidth: card.scrollWidth,
          clientWidth: card.clientWidth,
        };
      }),
      currentBar: box(document.querySelector('[data-slot="me-store-current"]')),
      empty: Boolean(document.querySelector('[data-slot="me-store-empty"]')),
      orders: [...document.querySelectorAll('[data-slot="me-store-orders"] li')].map(
        (row) => text(row),
      ),
      internalFieldLeak: internalFieldNames.filter((name) =>
        mainText.includes(name),
      ),
      // i18n 漏键会以原始键名出现（例如 me.store.purchase.amount）。
      rawKeyLeak: /\b(?:me|packages|orders)\.[a-z][\w.]*\b/.test(mainText),
    };
  });
}

async function shotPage(page, file) {
  await page.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

const COLUMNS_BY_WIDTH = { 1440: 3, 390: 1 };

function assertStorePage(label, metrics, width) {
  const expected = COLUMNS_BY_WIDTH[width];
  const lefts = new Set(metrics.cards.map((card) => Math.round(card.box.left)));
  const ids = metrics.cards.map((card) => card.id);

  check(
    `${label}: 上架过滤后只剩 3 张卡（未上架被挡）`,
    metrics.cards.length === 3 && !ids.includes("pkg-hidden"),
    JSON.stringify(ids),
  );
  check(
    `${label}: 卡片按 store_sort 降序（${ids.join(" → ")}）`,
    JSON.stringify(ids) === JSON.stringify(["pkg-year", "pkg-pro", "pkg-lite"]),
    JSON.stringify(ids),
  );
  check(
    `${label}: 网格 ${expected} 列（实测 ${lefts.size}）`,
    lefts.size === expected,
    JSON.stringify([...lefts]),
  );
  const widths = metrics.cards.map((card) => card.box.width);
  check(
    `${label}: 同列卡片等宽（${widths.map((w) => w.toFixed(1)).join(" / ")}）`,
    Math.max(...widths) - Math.min(...widths) <= 1,
    JSON.stringify(widths),
  );
  check(
    `${label}: 当前套餐徽章只在 pkg-lite 上出现一次`,
    metrics.cards.filter((card) => card.currentBadges > 0).length === 1 &&
      metrics.cards.find((card) => card.id === "pkg-lite")?.currentBadges === 1,
    JSON.stringify(metrics.cards.map((card) => [card.id, card.currentBadges])),
  );
  check(
    `${label}: 进行中套餐（pending / paid）CTA 禁用并显示「进行中」`,
    metrics.cards.find((card) => card.id === "pkg-pro")?.buy.disabled === true &&
      metrics.cards.find((card) => card.id === "pkg-pro")?.buy.text === "进行中" &&
      metrics.cards.find((card) => card.id === "pkg-lite")?.buy.disabled === true &&
      metrics.cards.find((card) => card.id === "pkg-lite")?.buy.text === "进行中",
    JSON.stringify(
      metrics.cards.map((card) => [card.id, card.buy]),
    ),
  );
  check(
    `${label}: 其余套餐 CTA 可购买`,
    metrics.cards
      .filter((card) => card.id !== "pkg-pro" && card.id !== "pkg-lite")
      .every((card) => card.buy.disabled === false && card.buy.text === "购买"),
    JSON.stringify(metrics.cards.map((card) => [card.id, card.buy])),
  );
  check(
    `${label}: 价格格式为 ¥ + 整数 / 两位小数（${metrics.cards
      .map((card) => card.price)
      .join(" / ")}）`,
    JSON.stringify(metrics.cards.map((card) => card.price)) ===
      JSON.stringify(["¥990", "¥99.50", "¥29"]),
    JSON.stringify(metrics.cards.map((card) => card.price)),
  );
  check(
    `${label}: 卖点最多一行（高度 ≤ 20px）`,
    metrics.cards
      .filter((card) => card.noteHeight !== null)
      .every((card) => card.noteHeight <= 20),
    JSON.stringify(metrics.cards.map((card) => [card.id, card.noteHeight])),
  );
  check(
    `${label}: 页面 / 内容区 / 卡片均无横向溢出`,
    metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
      metrics.mainScrollWidth <= metrics.mainClientWidth + 1 &&
      metrics.cards.every((card) => card.scrollWidth <= card.clientWidth + 1),
    JSON.stringify({
      doc: metrics.documentScrollWidth,
      viewport: metrics.viewport.width,
      main: [metrics.mainScrollWidth, metrics.mainClientWidth],
      cards: metrics.cards.map((card) => [card.scrollWidth, card.clientWidth]),
    }),
  );
  // 商店是顶层页：门户容器由页面自己提供，1440 下实测正好 1200px。
  const expectedPageWidth = width >= 1200 ? 1200 : metrics.viewport.width;
  check(
    `${label}: 门户容器宽度 ${expectedPageWidth}px（实测 ${metrics.storePage?.width}px）`,
    metrics.storePage !== null &&
      Math.abs(metrics.storePage.width - expectedPageWidth) <= 1 &&
      metrics.storePageMaxWidth === "1200px",
    JSON.stringify({
      width: metrics.storePage?.width,
      maxWidth: metrics.storePageMaxWidth,
      expectedPageWidth,
    }),
  );
  check(
    `${label}: 页面唯一的 h1 是 sr-only 的「商店」`,
    metrics.h1.count === 1 &&
      metrics.h1.text === "商店" &&
      metrics.h1.srOnly === true,
    JSON.stringify(metrics.h1),
  );
  check(
    `${label}: 商店页不渲染「我的」顶部标签（标签里没有商店）`,
    metrics.hasTabs === false,
    String(metrics.hasTabs),
  );
  if (width >= 768) {
    check(
      `${label}: 侧栏「自助」组有「我的 / 商店」`,
      metrics.aside.display !== "none" &&
        (metrics.aside.text ?? "").includes("我的") &&
        (metrics.aside.text ?? "").includes("商店"),
      JSON.stringify(metrics.aside),
    );
    check(
      `${label}: 侧栏的「商店」处于激活态`,
      metrics.aside.active === "商店",
      String(metrics.aside.active),
    );
    check(
      `${label}: 面包屑与文档标题显示「商店」`,
      metrics.breadcrumb.includes("商店") && metrics.documentTitle.includes("商店"),
      JSON.stringify({
        breadcrumb: metrics.breadcrumb,
        title: metrics.documentTitle,
      }),
    );
  } else {
    check(
      `${label}: 390 商店页没有底部导航（底部仍只有四个门户页）`,
      metrics.hasBottomNav === false,
      String(metrics.hasBottomNav),
    );
  }
  check(
    `${label}: 不出现内部字段名`,
    metrics.internalFieldLeak.length === 0,
    JSON.stringify(metrics.internalFieldLeak),
  );
  check(
    `${label}: 不出现原始 i18n 键名`,
    metrics.rawKeyLeak === false,
    String(metrics.rawKeyLeak),
  );
  check(
    `${label}: 当前套餐条显示名称 / 剩余天数 / 已用额度`,
    metrics.currentBar !== null,
    String(metrics.currentBar),
  );
  const ordersText = metrics.orders.join(" ");
  check(
    `${label}: 我的订单四种状态齐全`,
    ["待支付", "已支付", "已开通", "已取消"].every((status) =>
      ordersText.includes(status),
    ),
    ordersText,
  );
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runStoreViewport({ width, height, theme }) {
  const label = `store-${width}/${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await gotoStore(page);
    const metrics = await measureStore(page);
    report.metrics[label] = metrics;
    assertStorePage(label, metrics, width);
    await shotPage(page, `store-${width}-${theme}.png`);
    if (width === 1440) {
      // 侧栏截图：自助组里的「我的 / 商店」及商店的选中态。
      await shotLocator(
        page.locator("aside"),
        `store-sidebar-1440-${theme}.png`,
      );
    }

    // 购买确认（pkg-lite 有已支付进行中订单、pkg-pro 有待支付订单，
    // 点唯一可购买的 pkg-year）：金额 / 周期 / 并存说明。
    await page
      .locator('[data-slot="me-store-card"][data-package-id="pkg-year"] [data-slot="me-store-buy"]')
      .click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: "visible" });
    const dialogText = (await dialog.innerText()).replace(/\s+/g, " ");
    check(
      `${label}: 购买确认写明金额 / 周期 / 并存规则`,
      dialogText.includes("¥990") &&
        dialogText.includes("365 天") &&
        dialogText.includes("新套餐与现有套餐并存，用量优先计入较早开通的套餐"),
      dialogText,
    );
    await shotLocator(dialog, `purchase-dialog-${width}-${theme}.png`);
    await page.getByRole("button", { name: "取消" }).click();
    await dialog.waitFor({ state: "hidden" });

    // 订单付款说明：订单号 + 联系管理员 + 管理员确认后开通。
    // pending 与 paid 行现在都有说明入口；付款说明用例针对 pending 行。
    await page
      .locator('[data-slot="me-store-order"][data-order-status="pending"]')
      .getByRole("button", { name: "付款说明" })
      .click();
    const note = page.locator('[data-slot="me-store-payment-note"]');
    await note.waitFor({ state: "visible" });
    // 顶层商店没有 MeShell 的公告栏，公开联系方式在这里才首次请求；
    // 等链接渲染完再断言，避免把「正在加载」误判成配置缺失。
    await note
      .locator('[data-slot="contact-admin-link"]')
      .waitFor({ state: "visible", timeout: 5_000 });
    const noteText = (await note.innerText()).replace(/\s+/g, " ");
    check(
      `${label}: 付款说明含订单号 / 联系管理员入口 / 人工开通边界`,
      noteText.includes("ord-2026-0001") &&
        noteText.includes("管理员") &&
        noteText.includes("管理员确认后开通"),
      noteText,
    );
    check(
      `${label}: 付款说明里联系管理员是可点链接`,
      (await note.locator('[data-slot="contact-admin-link"]').count()) === 1,
      noteText,
    );
    await shotPage(page, `order-note-${width}-${theme}.png`);

    // 兑换成功：套餐名 / 到期 / 并存。
    await page.getByRole("button", { name: "我有兑换码" }).click();
    const redeemDialog = page.locator('[role="dialog"]');
    await redeemDialog.waitFor({ state: "visible" });
    await redeemDialog.locator("#me-store-redeem-code").fill("PW-TEST-1234");
    await redeemDialog.getByRole("button", { name: "兑换", exact: true }).click();
    const success = page.locator('[data-slot="me-store-redeem-success"]');
    await success.waitFor({ state: "visible" });
    const successText = (await success.innerText()).replace(/\s+/g, " ");
    check(
      `${label}: 兑换成功展示套餐名 / 到期 / 并存说明`,
      successText.includes("兑换成功") &&
        successText.includes("轻量 50G") &&
        successText.includes("与现有套餐并存"),
      successText,
    );
    await shotLocator(redeemDialog, `redeem-success-${width}-${theme}.png`);

    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

/** 待支付订单：取消按钮只在 pending 行出现，确认后调用接口并刷新列表 / 商店。 */
async function runStoreCancel({ width, theme }) {
  const label = `store-cancel-${width}/${theme}`;
  const { context, page, errors, requests } = await newPage({
    width,
    height: width === 1440 ? 1000 : 844,
    theme,
  });
  try {
    await gotoStore(page);
    const pendingRow = page.locator(
      '[data-slot="me-store-order"][data-order-status="pending"]',
    );
    check(
      `${label}: pending 订单行有「取消订单」按钮`,
      (await pendingRow.count()) === 1 &&
        (await pendingRow.getByRole("button", { name: "取消订单" }).count()) === 1,
      String(await pendingRow.count()),
    );
    const nonPending = page.locator(
      '[data-slot="me-store-order"]:not([data-order-status="pending"])',
    );
    const nonPendingCount = await nonPending.count();
    check(
      `${label}: paid / fulfilled / cancelled 行不显示取消按钮`,
      nonPendingCount === 3 &&
        (await nonPending.getByRole("button", { name: "取消订单" }).count()) === 0,
      JSON.stringify({
        nonPendingCount,
        cancelButtons: await nonPending
          .getByRole("button", { name: "取消订单" })
          .count(),
      }),
    );
    const buy = page.locator(
      '[data-slot="me-store-card"][data-package-id="pkg-pro"] [data-slot="me-store-buy"]',
    );
    check(
      `${label}: 取消前同套餐 CTA 为禁用的「进行中」`,
      (await buy.isDisabled()) && (await buy.innerText()).trim() === "进行中",
      await buy.innerText(),
    );
    await shotLocator(pendingRow, `store-cancel-pending-${width}-${theme}.png`);

    await pendingRow.getByRole("button", { name: "取消订单" }).click();
    const confirm = page.locator('[role="alertdialog"]');
    await confirm.waitFor({ state: "visible" });
    const confirmText = (await confirm.innerText()).replace(/\s+/g, " ");
    check(
      `${label}: 取消确认写明不可恢复与可重新下单`,
      confirmText.includes("取消后订单无法恢复，该套餐可以重新下单。"),
      confirmText,
    );
    await shotLocator(confirm, `store-cancel-confirm-${width}-${theme}.png`);
    await confirm.getByRole("button", { name: "确认取消" }).click();
    await confirm.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () =>
        document
          .querySelector(
            '[data-slot="me-store-order"][data-order-id="ord-2026-0001"]',
          )
          ?.getAttribute("data-order-status") === "cancelled",
    );
    const cancelledRow = page.locator(
      '[data-slot="me-store-order"][data-order-id="ord-2026-0001"]',
    );
    check(
      `${label}: 确认后调用取消接口且行状态变为已取消、按钮消失`,
      requests.some(
        (item) =>
          item.method === "POST" &&
          item.path === "/api/v1/me/store/orders/ord-2026-0001/cancel",
      ) &&
        (await cancelledRow.getByRole("button", { name: "取消订单" }).count()) ===
          0,
      JSON.stringify(
        requests
          .filter((item) => item.method === "POST")
          .map((item) => item.path),
      ),
    );
    await page.waitForFunction(
      () =>
        document.querySelector(
          '[data-slot="me-store-card"][data-package-id="pkg-pro"] [data-slot="me-store-buy"]',
        )?.disabled === false,
    );
    check(
      `${label}: 取消后刷新商店，同套餐 CTA 恢复为「购买」`,
      (await buy.innerText()).trim() === "购买",
      await buy.innerText(),
    );
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    check(
      `${label}: 无横向溢出`,
      overflow.doc <= overflow.viewport + 1,
      JSON.stringify(overflow),
    );
    await shotPage(page, `store-cancel-${width}-${theme}.png`);
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

/** 断点读数：sm（640–1023）必须是 2 列，lg（≥1024）起 3 列。 */
async function runStoreBreakpoint() {
  const label = "store-768/dark";
  const { context, page, errors } = await newPage({
    width: 768,
    height: 900,
    theme: "dark",
  });
  try {
    await gotoStore(page);
    const metrics = await measureStore(page);
    const lefts = new Set(metrics.cards.map((card) => Math.round(card.box.left)));
    report.metrics[label] = {
      columns: lefts.size,
      cardWidths: metrics.cards.map((card) => Math.round(card.box.width)),
      documentScrollWidth: metrics.documentScrollWidth,
      viewport: metrics.viewport,
    };
    check(
      `${label}: sm 断点 2 列（实测 ${lefts.size}）`,
      lefts.size === 2,
      JSON.stringify([...lefts]),
    );
    check(
      `${label}: 无横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1,
      JSON.stringify({
        doc: metrics.documentScrollWidth,
        viewport: metrics.viewport.width,
      }),
    );
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
    await shotPage(page, "store-768-dark.png");
  } finally {
    await context.close();
  }
}

async function runStoreState({
  width,
  height = 1000,
  theme,
  emptyStore = false,
  withPackage = true,
  emptyOrders = false,
  file,
}) {
  const label = `${file}`;
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    emptyStore,
    withPackage,
    emptyOrders,
  });
  try {
    await gotoStore(page);
    const metrics = await measureStore(page);
    report.metrics[label] = {
      cards: metrics.cards.length,
      currentBar: metrics.currentBar !== null,
      empty: metrics.empty,
      internalFieldLeak: metrics.internalFieldLeak,
      documentScrollWidth: metrics.documentScrollWidth,
      viewport: metrics.viewport,
      storePageWidth: metrics.storePage?.width ?? null,
      h1: metrics.h1,
    };

    if (emptyStore) {
      check(
        `${label}: 空商店显示「商店暂未开放」`,
        metrics.empty === true && metrics.cards.length === 0,
        JSON.stringify(metrics),
      );
    }
    if (!withPackage) {
      const badgeCount = metrics.cards.reduce(
        (sum, card) => sum + card.currentBadges,
        0,
      );
      check(
        `${label}: 无生效套餐时不显示当前套餐条 / 徽章`,
        metrics.currentBar === null && badgeCount === 0,
        JSON.stringify({ currentBar: metrics.currentBar, badgeCount }),
      );
    }
    check(
      `${label}: 无横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1,
      JSON.stringify({
        doc: metrics.documentScrollWidth,
        viewport: metrics.viewport.width,
      }),
    );
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
    await shotPage(page, file);
  } finally {
    await context.close();
  }
}

async function runRedeemError() {
  const label = "redeem-error/1440";
  const { context, page, errors } = await newPage({ redeem: "error" });
  try {
    await gotoStore(page);
    await page.getByRole("button", { name: "我有兑换码" }).click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("#me-store-redeem-code").fill("PW-USED-0001");
    await dialog.getByRole("button", { name: "兑换", exact: true }).click();
    const alert = dialog.locator('[role="alert"]');
    await alert.waitFor({ state: "visible" });
    const alertText = (await alert.innerText()).trim();
    check(
      `${label}: 兑换失败在弹窗内给出可读错误`,
      alertText.length > 0 && alertText.includes("兑换码"),
      alertText,
    );
    check(
      `${label}: 失败后输入框标记 aria-invalid`,
      (await dialog.locator("#me-store-redeem-code").getAttribute("aria-invalid")) ===
        "true",
      String(
        await dialog.locator("#me-store-redeem-code").getAttribute("aria-invalid"),
      ),
    );
    check(
      `${label}: 失败后弹窗保留，可直接重试`,
      await dialog.isVisible(),
      "dialog visible",
    );
    await shotLocator(dialog, "redeem-error-1440-dark.png");
    // 兑换失败会有一条浏览器级的 400 资源日志，属于预期，不算脚本错误。
    const unexpected = errors.filter(
      (message) => !/status of 400/.test(message),
    );
    check(
      `${label}: 除预期的 400 外没有 console / page 错误`,
      unexpected.length === 0,
      unexpected.join("\n"),
    );
  } finally {
    await context.close();
  }
}

async function runAdminPackages() {
  const label = "admin-packages/1440";
  const { context, page, errors, requests } = await newPage({ role: "admin" });
  try {
    await page.goto(`${BASE}/packages`, { waitUntil: "networkidle" });
    await page.waitForSelector("table", { timeout: 10_000 });
    await page.waitForTimeout(200);

    const headerText = (
      await page.locator("table thead").innerText()
    ).replace(/\s+/g, " ");
    check(
      `${label}: 套餐列表有「商店」列`,
      headerText.includes("商店"),
      headerText,
    );
    const packagesPageText = (
      await page.locator("main").innerText()
    ).replace(/\s+/g, " ");
    check(
      `${label}: 不出现原始 i18n 键名`,
      !/\b(?:me|packages|orders)\.[a-z][\w.]*\b/.test(packagesPageText),
      packagesPageText.slice(0, 300),
    );

    const bodyText = (await page.locator("table tbody").innerText()).replace(
      /\s+/g,
      " ",
    );
    check(
      `${label}: 已上架显示价格、未上架显示未上架`,
      bodyText.includes("已上架 ¥29") &&
        bodyText.includes("已上架 ¥99.50") &&
        bodyText.includes("已上架 ¥990") &&
        bodyText.includes("未上架"),
      bodyText,
    );
    await shotPage(page, "admin-packages-1440-dark.png");

    // 编辑第一行：商店区块回填 + 空价格阻止提交。
    await page.getByRole("button", { name: "操作 轻量 50G" }).click();
    await page.getByRole("menuitem", { name: "编辑" }).click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: "visible" });
    const section = page.locator('[data-slot="package-store-section"]');
    await section.waitFor({ state: "visible" });

    check(
      `${label}: 表单商店区块回填上架 / 价格 / 排序 / 卖点`,
      (await section.locator("#package-store-visible").getAttribute("data-state")) ===
        "checked" &&
        (await section.locator("#package-store-price").inputValue()) === "29" &&
        (await section.locator("#package-store-sort").inputValue()) === "10" &&
        (await section.locator("#package-store-note").inputValue()) ===
          "适合轻度使用，三台设备以内。",
      JSON.stringify({
        state: await section
          .locator("#package-store-visible")
          .getAttribute("data-state"),
        price: await section.locator("#package-store-price").inputValue(),
        sort: await section.locator("#package-store-sort").inputValue(),
      }),
    );
    await section.scrollIntoViewIfNeeded();
    await shotLocator(dialog, "admin-package-store-form-1440-dark.png");
    await shotLocator(section, "admin-package-store-section-1440-dark.png");

    const storePatchBefore = requests.filter(
      (item) => item.method === "PATCH" && item.path.endsWith("/store"),
    ).length;
    await section.locator("#package-store-price").fill("");
    await dialog.getByRole("button", { name: "保存修改" }).click();
    const priceError = section.locator('p[role="alert"]');
    await priceError.waitFor({ state: "visible" });
    const errorTextValue = (await priceError.innerText()).trim();
    const storePatchAfter = requests.filter(
      (item) => item.method === "PATCH" && item.path.endsWith("/store"),
    ).length;
    check(
      `${label}: 上架但价格为空时前端阻止提交并提示`,
      errorTextValue.includes("上架到商店需要填写价格") &&
        storePatchAfter === storePatchBefore,
      JSON.stringify({ errorTextValue, storePatchBefore, storePatchAfter }),
    );
    await priceError.scrollIntoViewIfNeeded();
    await shotLocator(section, "admin-package-store-error-1440-dark.png");
    await dialog.getByRole("button", { name: "取消" }).click();
    await dialog.waitFor({ state: "hidden" });

    // 兑换码：生成 + 查看未使用码。
    await page.getByRole("button", { name: "操作 轻量 50G" }).click();
    await page.getByRole("menuitem", { name: "兑换码" }).click();
    const redeemDialog = page.locator('[role="dialog"]');
    await redeemDialog.waitFor({ state: "visible" });
    check(
      `${label}: 兑换码弹窗数量默认合法（1–100）`,
      (await redeemDialog.locator("#redeem-count").inputValue()) === "10",
      await redeemDialog.locator("#redeem-count").inputValue(),
    );
    await redeemDialog.getByRole("button", { name: "生成", exact: true }).click();
    const generated = page.locator('[data-slot="redeem-generated"]');
    await generated.waitFor({ state: "visible" });
    const generatedCodes = await generated.locator("li").count();
    check(
      `${label}: 生成后展示 10 个明文码`,
      generatedCodes === 10,
      String(generatedCodes),
    );
    await shotLocator(redeemDialog, "admin-redeem-codes-generated-1440-dark.png");

    await redeemDialog.getByRole("button", { name: "查看未使用码" }).click();
    const unusedList = page.locator('[data-slot="redeem-unused-list"]');
    await unusedList.waitFor({ state: "visible" });
    check(
      `${label}: 未使用码列表有 3 条且带到期说明`,
      (await unusedList.locator("li").count()) === 3 &&
        (await unusedList.innerText()).includes("长期有效"),
      (await unusedList.innerText()).replace(/\s+/g, " "),
    );
    await shotLocator(redeemDialog, "admin-redeem-codes-unused-1440-dark.png");
    await page.keyboard.press("Escape");
    await redeemDialog.waitFor({ state: "hidden" });

    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

async function runAdminOrders({ width = 1440, theme = "dark", empty = false }) {
  const label = `admin-orders-${width}/${theme}${empty ? "/empty" : ""}`;
  const { context, page, errors, requests } = await newPage({
    role: "admin",
    width,
    theme,
    emptyOrders: empty,
  });
  try {
    await page.goto(`${BASE}/orders`, { waitUntil: "networkidle" });
    await page.waitForSelector("h1", { timeout: 10_000 });
    await page.waitForTimeout(250);

    const pageText = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(
      `${label}: 不出现原始 i18n 键名`,
      !/\b(?:me|packages|orders)\.[a-z][\w.]*\b/.test(pageText),
      pageText.slice(0, 300),
    );
    if (empty) {
      check(
        `${label}: 空态提示「还没有订单」`,
        pageText.includes("还没有订单"),
        pageText,
      );
      await shotPage(page, "admin-orders-empty-1440-dark.png");
    } else if (width < 768) {
      // 390 用移动卡片：只验内容与操作，不依赖桌面表格行。
      check(
        `${label}: 390 移动卡片展示订单状态与金额`,
        pageText.includes("待支付") &&
          pageText.includes("已支付") &&
          pageText.includes("已开通") &&
          pageText.includes("已取消") &&
          pageText.includes("¥99.50"),
        pageText,
      );
      check(
        `${label}: 390 行内操作按钮可用`,
        (await page.getByRole("button", { name: "标记已支付" }).count()) >= 1 &&
          (await page.getByRole("button", { name: "开通套餐" }).count()) >= 1,
        JSON.stringify({
          markPaid: await page.getByRole("button", { name: "标记已支付" }).count(),
          fulfill: await page.getByRole("button", { name: "开通套餐" }).count(),
        }),
      );
      const metrics390 = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      }));
      check(
        `${label}: 390 无横向溢出`,
        metrics390.doc <= metrics390.viewport + 1,
        JSON.stringify(metrics390),
      );
      await shotPage(page, `admin-orders-${width}-${theme}.png`);
    } else {
      const rows = page.locator('[data-slot="admin-order-row"]');
      check(`${label}: 4 条订单`, (await rows.count()) === 4, String(await rows.count()));
      const pendingRow = page.locator(
        '[data-slot="admin-order-row"][data-order-status="pending"]',
      );
      const paidRow = page.locator(
        '[data-slot="admin-order-row"][data-order-status="paid"]',
      );
      const fulfilledRow = page.locator(
        '[data-slot="admin-order-row"][data-order-status="fulfilled"]',
      );
      check(
        `${label}: pending 行 = 标记已支付；paid 行 = 开通套餐；已开通只读`,
        (await pendingRow.getByRole("button", { name: "标记已支付" }).count()) === 1 &&
          (await paidRow.getByRole("button", { name: "开通套餐" }).count()) === 1 &&
          (await fulfilledRow.getByRole("button").count()) === 0,
        JSON.stringify({
          pending: await pendingRow.getByRole("button").count(),
          paid: await paidRow.getByRole("button").count(),
          fulfilled: await fulfilledRow.getByRole("button").count(),
        }),
      );
      check(
        `${label}: 列含用户 / 套餐 / 金额 / 状态 / 时间`,
        ["用户", "套餐", "金额", "状态", "时间"].every((labelText) =>
          pageText.includes(labelText),
        ),
        pageText,
      );
      // 后端订单只有 user_id：管理端用用户列表补全用户名。
      check(
        `${label}: 订单用户列显示用户名（kenji / mio / lin）`,
        ["kenji", "mio", "lin"].every((name) => pageText.includes(name)),
        pageText.slice(0, 300),
      );
      await shotPage(page, `admin-orders-${width}-${theme}.png`);

      // 状态筛选：请求带 ?status=paid，列表只剩 1 行。
      await page.getByRole("combobox", { name: "状态筛选" }).click();
      await page.getByRole("option", { name: "已支付" }).click();
      await page.waitForTimeout(300);
      const filtered = (await page.locator("table tbody").innerText()).replace(
        /\s+/g,
        " ",
      );
      check(
        `${label}: 筛选已支付只显示 paid 行`,
        (await page.locator('[data-slot="admin-order-row"]').count()) === 1 &&
          filtered.includes("mio"),
        filtered,
      );
      check(
        `${label}: 筛选通过 ?status=paid 请求`,
        requests.some(
          (item) =>
            item.path === "/api/v1/orders" &&
            item.url.includes("status=paid"),
        ),
        JSON.stringify(requests.filter((item) => item.path === "/api/v1/orders")),
      );

      // 标记已支付：先确认，确认后才发请求。
      await page.getByRole("combobox", { name: "状态筛选" }).click();
      await page.getByRole("option", { name: "全部状态" }).click();
      await page.waitForTimeout(300);
      await page
        .locator('[data-slot="admin-order-row"][data-order-status="pending"]')
        .getByRole("button", { name: "标记已支付" })
        .click();
      const confirm = page.locator('[role="alertdialog"]');
      await confirm.waitFor({ state: "visible" });
      const confirmText = (await confirm.innerText()).replace(/\s+/g, " ");
      check(
        `${label}: 标记已支付二次确认写清「只记录收款，不开通套餐」`,
        confirmText.includes("只记录收款状态，不会开通套餐"),
        confirmText,
      );
      await shotLocator(
        confirm,
        `admin-order-mark-paid-confirm-1440-${theme}.png`,
      );
      await confirm.getByRole("button", { name: "标记已支付" }).click();
      await page.waitForTimeout(400);
      check(
        `${label}: 确认后调用 mark-paid`,
        requests.some(
          (item) =>
            item.method === "POST" &&
            item.path === "/api/v1/orders/ord-2026-0001/mark-paid",
        ),
        JSON.stringify(
          requests.filter((item) => item.method === "POST").map((item) => item.path),
        ),
      );
    }

    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

async function runStoreEnglish() {
  for (const width of [1440, 390]) {
    const label = `store-${width}/en`;
    const { context, page, errors } = await newPage({
      width,
      height: width === 1440 ? 1000 : 844,
      theme: "dark",
      locale: "en",
    });
    try {
      await gotoStore(page);
      const metrics = await measureStore(page);
      report.metrics[label] = {
        cards: metrics.cards.length,
        asideActive: metrics.aside.active,
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        internalFieldLeak: metrics.internalFieldLeak,
      };
      const mainText = await page.locator("main").innerText();
      check(
        `${label}: 英文文案齐全（Store / Buy / Pending / Cancel order / Current package）`,
        mainText.includes("Store") &&
          mainText.includes("Buy") &&
          mainText.includes("Pending") &&
          mainText.includes("Cancel order") &&
          mainText.includes("Current package") &&
          mainText.includes("My orders"),
        mainText.replace(/\s+/g, " ").slice(0, 400),
      );
      check(
        `${label}: 英文价格仍是 ¥ + 整数 / 两位小数`,
        metrics.cards.every((card) => /^¥\d+(\.\d{2})?$/.test(card.price)),
        JSON.stringify(metrics.cards.map((card) => card.price)),
      );
      if (width === 1440) {
        check(
          `${label}: 英文侧栏「Store」处于激活态`,
          metrics.aside.active === "Store",
          String(metrics.aside.active),
        );
      }
      check(
        `${label}: 英文不影响列数与横向溢出`,
        new Set(metrics.cards.map((card) => Math.round(card.box.left))).size ===
          (width === 1440 ? 3 : 1) &&
          metrics.documentScrollWidth <= metrics.viewport.width + 1,
        JSON.stringify({
          columns: new Set(
            metrics.cards.map((card) => Math.round(card.box.left)),
          ).size,
          doc: metrics.documentScrollWidth,
          viewport: metrics.viewport.width,
        }),
      );
      check(
        `${label}: 不出现内部字段名`,
        metrics.internalFieldLeak.length === 0,
        JSON.stringify(metrics.internalFieldLeak),
      );
      check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
      await shotPage(page, `store-${width}-en-dark.png`);
    } finally {
      await context.close();
    }
  }
}

/** `/me` 顶部标签 / 390 底部导航都不再包含商店。 */
async function runMeNavigationWithoutStore() {
  for (const width of [1440, 390]) {
    const label = `me-nav-${width}/dark`;
    const { context, page, errors } = await newPage({
      width,
      height: width === 1440 ? 1000 : 844,
      theme: "dark",
    });
    try {
      await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
      await page.waitForSelector("main h1", { timeout: 10_000 });
      await page.waitForTimeout(300);
      const nav = await page.evaluate((viewportWidth) => {
        const tabs = document.querySelector('[data-slot="me-tabs"]');
        const bottom = document.querySelector('[data-slot="me-bottom-nav"]');
        const scoped = viewportWidth >= 768 ? tabs : bottom;
        const aside = document.querySelector("aside");
        return {
          labels: scoped
            ? [...scoped.querySelectorAll("a")].map((link) =>
                link.textContent.replace(/\s+/g, " ").trim(),
              )
            : [],
          tabsLabels: tabs
            ? [...tabs.querySelectorAll("a")].map((link) =>
                link.textContent.replace(/\s+/g, " ").trim(),
              )
            : [],
          asideText: aside?.innerText?.replace(/\s+/g, " ").trim() ?? "",
        };
      }, width);
      report.metrics[label] = nav;
      const expected = ["概览", "我的订阅", "我的转发", "套餐"];
      check(
        `${label}: 顶部标签 / 底部导航只有 4 个门户页（${nav.labels.join(" / ")}）`,
        JSON.stringify(nav.labels) === JSON.stringify(expected),
        JSON.stringify(nav.labels),
      );
      check(
        `${label}: 导航里没有「商店」`,
        !nav.labels.includes("商店"),
        JSON.stringify(nav.labels),
      );
      if (width === 1440) {
        check(
          `${label}: 侧栏仍有「我的 / 商店」两个入口`,
          nav.asideText.includes("我的") && nav.asideText.includes("商店"),
          nav.asideText,
        );
      }
      check(
        `${label}: 没有 console / page 错误`,
        errors.length === 0,
        errors.join("\n"),
      );
    } finally {
      await context.close();
    }
  }
}

/** 旧书签 /me/store 在浏览器端重定向到 /store。 */
async function runLegacyStoreRedirect() {
  const label = "legacy-/me/store";
  const { context, page, errors } = await newPage({ width: 1440, theme: "dark" });
  try {
    await page.goto(`${BASE}/me/store`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="store-page"]', { timeout: 10_000 });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => ({
      pathname: window.location.pathname,
      h1: document.querySelector("main h1")?.textContent?.trim() ?? null,
    }));
    report.metrics[label] = state;
    check(
      `${label}: 导航到 /store（实际 ${state.pathname}）`,
      state.pathname === "/store",
      state.pathname,
    );
    check(
      `${label}: 重定向后渲染商店页`,
      state.h1 === "商店",
      String(state.h1),
    );
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

/** 管理员：侧栏没有商店入口，但 /store 路由与面包屑仍可用。 */
async function runAdminStoreRoute() {
  const label = "admin-store/1440";
  const { context, page, errors } = await newPage({
    role: "admin",
    width: 1440,
    theme: "dark",
  });
  try {
    await page.goto(`${BASE}/store`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="store-page"]', { timeout: 10_000 });
    await page.waitForTimeout(300);
    const metrics = await measureStore(page);
    report.metrics[label] = metrics;
    check(
      `${label}: 管理员直接访问 /store 仍渲染商店页`,
      metrics.h1.text === "商店" && metrics.storePage !== null,
      JSON.stringify(metrics.h1),
    );
    check(
      `${label}: 管理员侧栏没有「商店」入口`,
      !(metrics.aside.text ?? "").includes("商店"),
      metrics.aside.text,
    );
    check(
      `${label}: 管理员面包屑与文档标题仍显示「商店」`,
      metrics.breadcrumb.includes("商店") && metrics.documentTitle.includes("商店"),
      JSON.stringify({
        breadcrumb: metrics.breadcrumb,
        title: metrics.documentTitle,
      }),
    );
    await shotPage(page, "store-admin-1440-dark.png");

    await page.goto(`${BASE}/me/store`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="store-page"]', { timeout: 10_000 });
    await page.waitForTimeout(200);
    const pathname = await page.evaluate(() => window.location.pathname);
    check(
      `${label}: 管理员访问旧 /me/store 也重定向到 /store`,
      pathname === "/store",
      pathname,
    );
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

/** 390 通过侧栏抽屉进入商店（底部导航不增加第 5 项）。 */
async function runStoreDrawer() {
  const label = "390/dark/store-drawer";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
  });
  try {
    await gotoStore(page);
    await page.getByRole("button", { name: "打开导航" }).click();
    await page.waitForSelector('[role="dialog"]', { timeout: 3_000 });
    await page.waitForTimeout(350);
    const drawer = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const links = [...(dialog?.querySelectorAll("a") ?? [])].map((link) => ({
        href: link.getAttribute("href"),
        text: link.textContent.replace(/\s+/g, " ").trim(),
        active: link.getAttribute("aria-current") === "page",
      }));
      return {
        width: dialog?.getBoundingClientRect().width ?? null,
        text: dialog?.innerText?.replace(/\s+/g, " ").trim() ?? "",
        links,
      };
    });
    report.metrics[label] = drawer;
    check(
      `${label}: 抽屉里有「我的 / 商店」`,
      drawer.text.includes("我的") && drawer.text.includes("商店"),
      drawer.text,
    );
    check(
      `${label}: 抽屉里的「商店」指向 /store 且处于激活态`,
      drawer.links.some(
        (link) =>
          link.href === "/store" && link.text === "商店" && link.active === true,
      ),
      JSON.stringify(drawer.links),
    );
    await shotPage(page, "store-drawer-390-dark.png");
    check(`${label}: 没有 console / page 错误`, errors.length === 0, errors.join("\n"));
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 执行                                                                */
/* ------------------------------------------------------------------ */

const started = Date.now();
try {
  for (const theme of ["dark", "light"]) {
    for (const width of [1440, 390]) {
      await runStoreViewport({ width, height: width === 1440 ? 1000 : 844, theme });
    }
  }
  for (const width of [1440, 390]) {
    await runStoreCancel({ width, theme: "dark" });
  }
  await runStoreState({
    width: 1440,
    height: 1000,
    theme: "dark",
    withPackage: false,
    file: "store-no-current-1440-dark.png",
  });
  await runStoreState({
    width: 390,
    height: 844,
    theme: "dark",
    withPackage: false,
    file: "store-no-current-390-dark.png",
  });
  for (const width of [1440, 390]) {
    await runStoreState({
      width,
      height: width === 1440 ? 1000 : 844,
      theme: "dark",
      emptyStore: true,
      withPackage: false,
      emptyOrders: true,
      file: `store-empty-${width}-dark.png`,
    });
    await runStoreState({
      width,
      height: width === 1440 ? 1000 : 844,
      theme: "light",
      emptyStore: true,
      withPackage: false,
      emptyOrders: true,
      file: `store-empty-${width}-light.png`,
    });
  }
  await runStoreBreakpoint();
  await runStoreEnglish();
  await runMeNavigationWithoutStore();
  await runLegacyStoreRedirect();
  await runStoreDrawer();
  await runAdminStoreRoute();
  await runRedeemError();
  await runAdminPackages();
  await runAdminOrders({ width: 1440, theme: "dark" });
  await runAdminOrders({ width: 1440, theme: "light" });
  await runAdminOrders({ width: 390, theme: "dark" });
  await runAdminOrders({ empty: true });
} finally {
  report.durationMs = Date.now() - started;
  report.failed = report.failures?.length ?? 0;
  report.passed = report.checks.filter((item) => item.ok).length;
  await writeFile(
    path.join(OUT, "report.json"),
    JSON.stringify(report, null, 2),
  );
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

const failures = report.failures ?? [];
console.log(
  `\n${report.passed} checks passed, ${failures.length} failed, ${report.screenshots.length} screenshots`,
);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`✖ ${failure.name}${failure.detail ? ` — ${failure.detail}` : ""}`);
  }
  process.exitCode = 1;
} else {
  console.log(`报告：${path.join(OUT, "report.json")}`);
}
