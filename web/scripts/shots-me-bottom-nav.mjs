// 390 门户底部导航验收：截图 + 运行时读数（静态构建 + API mock）。
//
// 覆盖：
// - 390 / 768 / 1440：底部导航只在 <768px 出现（`md:hidden`），768 与 1440
//   的定位元素 rect 为 0；
// - 五页各一张 390 整页（亮 / 暗），并逐页量：5 项、等分 78px、高 56px、
//   ≥44px 触控、恰好一个 `aria-current="page"`、激活项 primary + 10% 底、
//   图标 20px 且 aria-hidden、标签 11px；
// - 内容区底部留白 56px + 安全区：滚到底后最后一张卡与导航条之间仍有间距；
//   滚动容器的 `scroll-padding-bottom` 与内容留白同源；
// - 安全区：用 CDP 把底部安全区设成 34px，导航 padding 与内容留白同步 +34；
// - 顶部标签保留但不 sticky：滚下去以后 tabs 离开视口，只剩底部导航；
// - 弹窗：底部导航 z-40 < Dialog z-50，遮罩盖住导航、弹窗卡片不与导航重叠、
//   导航在弹窗打开时仍停在原位（不被推走）；
// - 五页都无横向溢出、无 console / page 错误。
//
// 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-bottom-nav.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zh from "../src/i18n/zh-CN.ts";
import {
  ME_BOTTOM_NAV_BREAKPOINT_PX,
  ME_BOTTOM_NAV_ROW_PX,
  meBottomNavInsetPx,
  meBottomNavItemWidthPx,
  showsMeBottomNav,
} from "../src/lib/meBottomNav.ts";
import { meSections } from "../src/lib/meSections.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-bottom-nav"),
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
/* fixtures：五页都要有真实卡片，最后一张卡才是有意义的量测对象          */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const PLAN_LIMIT = 50 * GB;
const PLAN_USED = 24.7 * GB;
const USERNAME = "kenji";

const FORWARD_SERVERS = [
  { id: "srv-hk-1", name: "香港-01", online: true },
  { id: "srv-jp-1", name: "东京-01", online: false },
];

const NODES = [
  { id: "n1", name: "Tokyo 02", tag: "tokyo", protocol: "vmess", server_name: "jp-1", address: "tokyo.example.com", port: 443 },
  { id: "n2", name: "Osaka 01", tag: "osaka", protocol: "vless", server_name: "jp-2", address: "osaka.example.com", port: 8443 },
  { id: "n3", name: "Hong Kong 01", tag: "hk", protocol: "trojan", server_name: "hk-1", address: "hk.example.com", port: 443 },
];

const TEMPLATE = {
  id: "tpl-hk-osaka",
  name: "香港 → 大阪 · 三跳",
  online_servers: 3,
  total_servers: 3,
  entry_port_start: 24000,
  entry_port_end: 24999,
  groups: [
    { seq: 0, strategy: "weighted", server_ids: ["hk-1"], servers: [{ id: "hk-1", name: "香港-01" }] },
    { seq: 1, strategy: "weighted", server_ids: ["jp-1"], servers: [{ id: "jp-1", name: "东京-01" }] },
    { seq: 2, strategy: "weighted", server_ids: ["osaka-1"], servers: [{ id: "osaka-1", name: "大阪-01" }] },
  ],
};

const FORWARD = {
  id: "fwd-1",
  server_id: "srv-hk-1",
  server_name: "香港-01",
  listen_port: 24123,
  entry_address: "203.0.113.10:24123",
  target_host: "10.0.0.8",
  target_port: 443,
  protocol: "tcp",
  enabled: true,
  count_traffic: true,
  created_at: NOW - 86400 * 3,
};

const CHAIN = {
  id: "chain-1",
  name: "香港 → 大阪",
  template_id: TEMPLATE.id,
  template_name: TEMPLATE.name,
  target_host: "10.0.0.8",
  target_port: 443,
  engine: "realm",
  security: "none",
  transport: "none",
  protocol: "tcp",
  enabled: true,
  entry_address: "203.0.113.10:24200",
  entry_server_id: "srv-hk-1",
  entry_server_name: "香港-01",
  groups: [],
  blocked_code: null,
  blocked_reason: null,
  created_at: NOW - 86400 * 2,
  updated_at: NOW - 3600,
};

const TRAFFIC_DAYS = (() => {
  const days = [];
  for (let index = 13; index >= 0; index -= 1) {
    const date = new Date((NOW - index * 86400) * 1000)
      .toISOString()
      .slice(0, 10);
    const downlink = (2.2 + (index % 3) * 0.9) * GB;
    const uplink = (0.6 + (index % 2) * 0.4) * GB;
    days.push({ date, downlink, uplink, weighted: downlink + uplink });
  }
  return days;
})();

function summaryFull() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: PLAN_USED,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: PLAN_LIMIT,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: PLAN_USED,
      remaining_bytes: PLAN_LIMIT - PLAN_USED,
      days_left: 26,
      status: "active",
    },
    nodes: NODES,
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: FORWARD_SERVERS,
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: PLAN_LIMIT,
        used_bytes: PLAN_USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const UPDATES = {
  master: {
    current: "0.19.4",
    latest: null,
    update_available: false,
    release_url: null,
    released_at: null,
    checked_at: NOW,
    error: null,
  },
  agents: { current_protocol: 1, min_supported: 1, versions: [] },
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: USERNAME,
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.4", panel_name: "PierWave" });
    }
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/me/summary") return json(route, summaryFull());
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_DAYS });
    if (p === "/api/v1/sessions") {
      return json(route, {
        items: [
          {
            id: "sess-current",
            user_id: "u-kenji",
            user_agent: "Mozilla/5.0 (Macintosh) Chrome/131",
            ip: "198.51.100.7",
            created_at: NOW - 7200,
            last_seen_at: NOW - 60,
            expires_at: NOW + 86400,
            current: true,
          },
        ],
      });
    }
    if (p === "/api/v1/me/events") {
      return json(route, {
        items: [
          {
            id: "ev-1",
            kind: "removed",
            user_id: "u-kenji",
            username: USERNAME,
            server_id: "srv-hk-1",
            server_name: "香港-01",
            reason: "exhausted",
            message: "额度用尽",
            created_at: NOW - 3600,
          },
        ],
      });
    }
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [FORWARD],
        quota: { used: 1, limit: 5 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, {
        totals: { bytes: 6.8 * GB, weighted: 7.4 * GB },
        days: [
          { day: "2026-11-30", bytes: 2.1 * GB, weighted: 2.3 * GB },
          { day: "2026-12-01", bytes: 4.7 * GB, weighted: 5.1 * GB },
        ],
        by_forward: [
          {
            forward_id: FORWARD.id,
            name: "香港入口",
            user_id: "u-kenji",
            bytes: 6.8 * GB,
            weighted: 7.4 * GB,
          },
        ],
      });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [CHAIN], quota: { used: 1, limit: 1 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [TEMPLATE], quota: { used: 1, limit: 1 } });
    }
    // 其余用户端接口在截图里用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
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
  breakpoint: ME_BOTTOM_NAV_BREAKPOINT_PX,
  rowHeight: ME_BOTTOM_NAV_ROW_PX,
  screenshots: [],
  checks: [],
  metrics: {},
  safeArea: { supported: null, bottomPx: 34 },
};
const failures = [];

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  if (!ok) failures.push({ name, detail: String(detail) });
}

async function newPage({ width, height, theme, safeAreaBottomPx = 0 }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", "zh-CN");
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  let safeAreaApplied = false;
  if (safeAreaBottomPx > 0) {
    // `env(safe-area-inset-bottom)` 在桌面 Chrome 里恒为 0：用 DevTools 协议
    // 覆盖安全区，才能真正验证导航 padding 与内容留白一起抬高。
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", {
        insets: { top: 0, left: 0, right: 0, bottom: safeAreaBottomPx },
      });
      safeAreaApplied = true;
    } catch {
      safeAreaApplied = false;
    }
  }
  await mockApi(page);
  return { context, page, errors, safeAreaApplied };
}

async function goto(page, route, { mobile }) {
  await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
  await page.waitForSelector(
    mobile
      ? '[data-slot="me-bottom-nav"]'
      : '[data-slot="me-tabs"]',
    { state: "visible", timeout: 15_000 },
  );
  // 内容也要出来：只等壳层会量到空的 content-frame。
  await page.waitForFunction(
    () => {
      const inset = document.querySelector('[data-slot="me-bottom-inset"]');
      return Boolean(inset && inset.getBoundingClientRect().height > 80);
    },
    { timeout: 15_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

async function shot(page, file) {
  await page.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

/**
 * 量：导航几何 / 每项 / 激活态 / 图标与字号 / 留白 / 溢出 / 层级。
 * 内容是否被遮在 `measureScrolledOut` 里量（要先滚到底）。
 */
async function measure(page) {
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
    const frame = document.querySelector('[data-slot="content-frame"]');
    const inset = document.querySelector('[data-slot="me-bottom-inset"]');
    const nav = document.querySelector('[data-slot="me-bottom-nav"]');
    const tabsWrap = document.querySelector('[data-slot="me-tabs"]');
    const navStyle = nav ? getComputedStyle(nav) : null;
    const grid = nav?.firstElementChild ?? null;
    const items = [...(nav?.querySelectorAll("a") ?? [])].map((link) => {
      const style = getComputedStyle(link);
      const icon = link.querySelector("svg");
      const iconStyle = icon ? getComputedStyle(icon) : null;
      const label = link.querySelector("span:last-child");
      const labelStyle = label ? getComputedStyle(label) : null;
      const pill = link.querySelector("span:first-child");
      const pillStyle = pill ? getComputedStyle(pill) : null;
      return {
        text: link.textContent?.replace(/\s+/g, " ").trim() ?? null,
        path: link.getAttribute("href"),
        ariaCurrent: link.getAttribute("aria-current"),
        box: box(link),
        color: style.color,
        fontWeight: style.fontWeight,
        icon: icon
          ? {
              ariaHidden: icon.getAttribute("aria-hidden"),
              width: icon.getBoundingClientRect().width,
              height: icon.getBoundingClientRect().height,
              display: iconStyle.display,
            }
          : null,
        labelFontSize: labelStyle?.fontSize ?? null,
        pill: pillStyle
          ? {
              background: pillStyle.backgroundColor,
              width: pill.getBoundingClientRect().width,
              height: pill.getBoundingClientRect().height,
            }
          : null,
      };
    });
    const focusables = main
      ? [
          ...main.querySelectorAll(
            'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            getComputedStyle(element).visibility !== "hidden"
          );
        })
      : [];
    const firstFocusable = focusables[0] ?? null;
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      tokens: {
        primary: rootStyle.getPropertyValue("--primary").trim(),
        mutedForeground: rootStyle
          .getPropertyValue("--muted-foreground")
          .trim(),
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      nav: nav
        ? {
            box: box(nav),
            display: navStyle.display,
            position: navStyle.position,
            zIndex: navStyle.zIndex,
            paddingBottom: navStyle.paddingBottom,
            backgroundColor: navStyle.backgroundColor,
            borderTopWidth: navStyle.borderTopWidth,
            scrollWidth: nav.scrollWidth,
            clientWidth: nav.clientWidth,
            label: nav.getAttribute("aria-label"),
          }
        : null,
      navCount: document.querySelectorAll('[data-slot="me-bottom-nav"]').length,
      grid: grid
        ? {
            box: box(grid),
            gridTemplateColumns: getComputedStyle(grid).gridTemplateColumns,
          }
        : null,
      // 同一屏带高亮的条目：display:none 子树里的不算（读屏也不读）。
      // 键盘 / 读屏顺序：内容区里第一个可聚焦元素应是导航项
      // （导航在 DOM 里排在内容之前，fixed 只影响视觉位置）。
      firstFocusable: {
        slot:
          firstFocusable
            ?.closest("[data-slot]")
            ?.getAttribute("data-slot") ?? null,
        inBottomNav: Boolean(
          firstFocusable?.closest('[data-slot="me-bottom-nav"]'),
        ),
      },
      visibleCurrent: [...document.querySelectorAll('[aria-current="page"]')]
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            getComputedStyle(element).visibility !== "hidden"
          );
        })
        .map((element) => ({
          path: element.getAttribute("href"),
          inBottomNav: Boolean(
            element.closest('[data-slot="me-bottom-nav"]'),
          ),
        })),
      items,
      topTabs: tabsWrap
        ? {
            box: box(tabsWrap),
            display: getComputedStyle(tabsWrap).display,
            position: getComputedStyle(tabsWrap).position,
            errors: null,
          }
        : null,
      topTabsCount: document.querySelectorAll('[data-slot="me-tabs"]').length,
      content: {
        frame: box(frame),
        insetPaddingBottom: inset ? getComputedStyle(inset).paddingBottom : null,
        mainScrollPaddingBottom: main
          ? getComputedStyle(main).scrollPaddingBottom
          : null,
        mainScrollTop: main?.scrollTop ?? null,
        mainScrollHeight: main?.scrollHeight ?? null,
        mainClientHeight: main?.clientHeight ?? null,
      },
      overflow: {
        documentScrollWidth: document.documentElement.scrollWidth,
        mainScrollWidth: main?.scrollWidth ?? null,
        mainClientWidth: main?.clientWidth ?? null,
      },
    };
  });
}

/** 滚到内容底部：最后一张卡与导航条之间必须还有间距。 */
async function measureScrolledOut(page) {
  return page.evaluate(async () => {
    const main = document.getElementById("main-content");
    const frame = document.querySelector('[data-slot="content-frame"]');
    const nav = document.querySelector('[data-slot="me-bottom-nav"]');
    if (!main || !frame || !nav) return null;
    const nextFrame = () =>
      new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const tabsBefore = document
      .querySelector('[data-slot="me-tabs"]')
      ?.getBoundingClientRect().top ?? null;
    main.scrollTop = main.scrollHeight;
    await nextFrame();
    await nextFrame();
    if (main.scrollTop < 400) {
      // 内容不够长时也往下滚一段，验证顶栏确实会离开视口。
      main.scrollTop = Math.min(400, main.scrollHeight);
      await nextFrame();
      await nextFrame();
    }
    const contentBottom = (() => {
      let bottom = -Infinity;
      for (const element of frame.querySelectorAll("*")) {
        if (element.closest('[data-slot="me-bottom-nav"]')) continue;
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (style.position === "fixed") continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        // 用内容盒下缘：带底部留白的包裹层本身不算「内容」，
        // 否则量到的是留白边缘而不是最后一张卡。
        const inset =
          Number.parseFloat(style.paddingBottom || "0") +
          Number.parseFloat(style.borderBottomWidth || "0");
        bottom = Math.max(bottom, rect.bottom - inset);
      }
      return bottom;
    })();
    const navRect = nav.getBoundingClientRect();
    const tabsAfter = document
      .querySelector('[data-slot="me-tabs"]')
      ?.getBoundingClientRect().top ?? null;
    return {
      scrollTop: main.scrollTop,
      maxScroll: main.scrollHeight - main.clientHeight,
      contentBottom: Number.isFinite(contentBottom) ? contentBottom : null,
      navTop: navRect.top,
      clearance: Number.isFinite(contentBottom)
        ? navRect.top - contentBottom
        : null,
      tabsTopBefore: tabsBefore,
      tabsTopAfter: tabsAfter,
      navBoxAfter: {
        top: navRect.top,
        bottom: navRect.bottom,
        height: navRect.height,
      },
    };
  });
}

async function resetScroll(page) {
  await page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (main) main.scrollTop = 0;
  });
  await page.waitForTimeout(80);
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

function labelOf(key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), zh) ?? key;
}

/*
 * 页面清单不写死：顺序、路径、文案都来自 meSections()。
 * 删掉「用量」以后这里自动变成四页，截图与断言一起跟着变。
 */
const PAGES = meSections().map((section) => ({
  id: section.id,
  path: section.path,
  label: labelOf(section.labelKey),
}));
const SECTION_COUNT = PAGES.length;

/**
 * 归一成 `oklch(l c h / a)`：CSS 变量可能是 `66.2% .179 264.6` 的百分比
 * 写法，而 `getComputedStyle` 给的是 `0.662 0.179 264.6`，两边都要能读。
 */
function parseOklch(value) {
  const match =
    /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)(%?)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/.exec(
      value ?? "",
    );
  if (!match) return null;
  return {
    l: Number(match[1]) / (match[2] === "%" ? 100 : 1),
    c: Number(match[3]) / (match[4] === "%" ? 100 : 1),
    h: Number(match[5]),
    alpha:
      match[6] === undefined
        ? 1
        : Number(match[6]) / (match[7] === "%" ? 100 : 1),
  };
}

/**
 * 取一个计算色的 alpha：`oklch(... / .1)` / `rgba(..., .1)` /
 * `color(srgb r g b / .1)` 都能读；`transparent` 记 0。
 */
function colorAlpha(value) {
  if (!value) return null;
  if (value.trim() === "transparent") return 0;
  const slash = /\/\s*([\d.]+)\s*\)/.exec(value);
  if (slash) return Number(slash[1]);
  const rgba = /^rgba\(([^)]+)\)$/.exec(value.trim());
  if (rgba) {
    const parts = rgba[1].split(",").map((part) => Number(part));
    return parts.length === 4 ? parts[3] : 1;
  }
  return 1;
}

function sameOklch(actual, expected, tolerance = 0.02) {
  const a = parseOklch(actual);
  const b = parseOklch(expected);
  if (!a || !b) return false;
  return (
    Math.abs(a.l - b.l) <= tolerance &&
    Math.abs(a.c - b.c) <= tolerance &&
    Math.abs(a.h - b.h) <= tolerance
  );
}

async function runMobile({ width, height, theme, pageInfo }) {
  const label = `${pageInfo.id}-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await goto(page, pageInfo.path, { mobile: showsMeBottomNav(width) });
    const metrics = await measure(page);
    report.metrics[label] = metrics;

    const expectedItemWidth = meBottomNavItemWidthPx(width);
    const nav = metrics.nav;
    check(`${label}: 只有一条底部导航`, metrics.navCount === 1, metrics.navCount);
    check(
      `${label}: 底部导航固定贴底（position=fixed, bottom=${nav?.box?.bottom}）`,
      nav?.position === "fixed" &&
        Math.abs(nav.box.bottom - metrics.viewport.height) <= 0.5,
      JSON.stringify({ position: nav?.position, box: nav?.box }),
    );
    check(
      `${label}: 底部导航左右拉满（宽 ${nav?.box?.width}）`,
      Math.abs((nav?.box?.width ?? 0) - width) <= 0.5,
      String(nav?.box?.width),
    );
    check(
      `${label}: ${SECTION_COUNT} 个入口等分，每项 ${expectedItemWidth}px`,
      metrics.items.length === SECTION_COUNT &&
        metrics.items.every(
          (item) => Math.abs(item.box.width - expectedItemWidth) <= 0.5,
        ),
      JSON.stringify(metrics.items.map((item) => item.box.width)),
    );
    // 列数必须等于 meSections().length：写死 5 列时删掉「用量」会留下空格子。
    const tracks = (metrics.grid?.gridTemplateColumns ?? "")
      .split(/\s+/)
      .filter(Boolean);
    check(
      `${label}: 导航列数 = 入口数（${SECTION_COUNT}）`,
      tracks.length === SECTION_COUNT &&
        tracks.every(
          (track) => Math.abs(Number.parseFloat(track) - expectedItemWidth) <= 0.5,
        ),
      JSON.stringify(tracks),
    );
    check(
      `${label}: 每项高 56px（≥44px 触控下限）`,
      metrics.items.length === SECTION_COUNT &&
        metrics.items.every((item) => item.box.height >= 44) &&
        metrics.items.every((item) => item.box.height <= 56.5),
      JSON.stringify(metrics.items.map((item) => item.box.height)),
    );
    // 恰好一个 aria-current，且就是当前页。
    const current = metrics.items.filter(
      (item) => item.ariaCurrent === "page",
    );
    check(
      `${label}: 恰好一个 aria-current="page"，指向 ${pageInfo.path}`,
      current.length === 1 &&
        current[0].path === pageInfo.path &&
        current[0].text === pageInfo.label,
      JSON.stringify(current.map((item) => [item.text, item.path])),
    );
    check(
      `${label}: 其余四项不带 aria-current`,
      metrics.items.length - current.length === SECTION_COUNT - 1 &&
        metrics.items
          .filter((item) => item.ariaCurrent !== "page")
          .every((item) => item.ariaCurrent === null),
      JSON.stringify(metrics.items.map((item) => item.ariaCurrent)),
    );
    // 激活态：primary 文字 + primary/10 底；未激活 muted。
    check(
      `${label}: 激活项用 token primary 文字 + 10% primary 底`,
      current.length === 1 &&
        sameOklch(current[0].color, metrics.tokens.primary) &&
        current[0].pill !== null &&
        Math.abs((colorAlpha(current[0].pill.background) ?? 1) - 0.1) <= 0.01,
      JSON.stringify({
        color: current[0]?.color,
        token: metrics.tokens.primary,
        pill: current[0]?.pill,
      }),
    );
    check(
      `${label}: 未激活项用 token muted-foreground 且没有底色`,
      metrics.items
        .filter((item) => item.ariaCurrent !== "page")
        .every(
          (item) =>
            sameOklch(item.color, metrics.tokens.mutedForeground) &&
            item.pill !== null &&
            (colorAlpha(item.pill.background) ?? 1) === 0,
        ),
      JSON.stringify(
        metrics.items
          .filter((item) => item.ariaCurrent !== "page")
          .map((item) => [item.color, item.pill?.background]),
      ),
    );
    // 图标 20px + aria-hidden；标签 11px。
    check(
      `${label}: 图标 20px 且 aria-hidden（有文字标签）`,
      metrics.items.length === SECTION_COUNT &&
        metrics.items.every(
          (item) =>
            item.icon !== null &&
            Math.abs(item.icon.width - 20) <= 0.5 &&
            Math.abs(item.icon.height - 20) <= 0.5 &&
            item.icon.ariaHidden === "true",
        ),
      JSON.stringify(metrics.items.map((item) => item.icon)),
    );
    check(
      `${label}: 标签 11px（全站字号下限）`,
      metrics.items.length === SECTION_COUNT &&
        metrics.items.every((item) => item.labelFontSize === "11px"),
      JSON.stringify(metrics.items.map((item) => item.labelFontSize)),
    );
    // 安全区：默认 env=0；单独的场景用 CDP 覆盖成 34px。
    check(
      `${label}: 导航带安全区内边距（默认 env=0 → ${nav?.paddingBottom}）`,
      nav?.paddingBottom === "0px",
      String(nav?.paddingBottom),
    );
    // 内容留白 + scroll-padding 同源：56px。
    check(
      `${label}: 内容区底部留白 ${ME_BOTTOM_NAV_ROW_PX}px`,
      metrics.content.insetPaddingBottom === `${ME_BOTTOM_NAV_ROW_PX}px`,
      String(metrics.content.insetPaddingBottom),
    );
    check(
      `${label}: 滚动容器 scroll-padding-bottom 同为 ${ME_BOTTOM_NAV_ROW_PX}px`,
      metrics.content.mainScrollPaddingBottom === `${ME_BOTTOM_NAV_ROW_PX}px`,
      String(metrics.content.mainScrollPaddingBottom),
    );
    // 无横向溢出。
    check(
      `${label}: 文档 / 内容区 / 导航都没有横向溢出`,
      metrics.overflow.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.overflow.mainScrollWidth <=
          metrics.overflow.mainClientWidth + 1 &&
        nav !== null &&
        nav.scrollWidth <= nav.clientWidth + 1 &&
        metrics.items.every((item) => item.box.right <= width + 0.5),
      JSON.stringify({ ...metrics.overflow, nav: nav?.scrollWidth }),
    );
    check(
      `${label}: 底部导航 z-40（低于 Dialog 的 z-50）`,
      nav?.zIndex === "40",
      String(nav?.zIndex),
    );
    check(
      `${label}: 导航有独立 landmark 名称`,
      nav?.label === "个人中心底部导航",
      String(nav?.label),
    );
    check(
      `${label}: 键盘从页面顶部先到导航（内容区第一个可聚焦元素在导航内）`,
      metrics.firstFocusable.inBottomNav === true &&
        metrics.firstFocusable.slot === "me-bottom-nav",
      JSON.stringify(metrics.firstFocusable),
    );

    // 首屏截图（亮 / 暗各一张）。
    await shot(page, `${pageInfo.id}-${width}-${theme}.png`);

    // 滚到底：最后一张卡不能被导航条盖住。
    const scrolled = await measureScrolledOut(page);
    report.metrics[`${label}/scrolled`] = scrolled;
    check(
      `${label}: 滚到底后最后一张卡与导航条留 ${scrolled?.clearance?.toFixed?.(1)}px`,
      scrolled !== null &&
        scrolled.contentBottom !== null &&
        scrolled.clearance !== null &&
        scrolled.clearance >= 8,
      JSON.stringify(scrolled),
    );
    // 顶部标签在 <md 整条隐藏：同一屏只有底部导航带高亮（无双高亮）。
    check(
      `${label}: 顶部标签在 390 隐藏（DOM 仍在，视觉高度 0）`,
      metrics.topTabsCount === 1 &&
        metrics.topTabs !== null &&
        metrics.topTabs.box.width === 0 &&
        metrics.topTabs.box.height === 0,
      JSON.stringify(metrics.topTabs),
    );
    check(
      `${label}: 同一屏只有一个可见的 aria-current（在底部导航里）`,
      metrics.visibleCurrent.length === 1 &&
        metrics.visibleCurrent[0].inBottomNav === true &&
        metrics.visibleCurrent[0].path === pageInfo.path,
      JSON.stringify(metrics.visibleCurrent),
    );
    check(
      `${label}: 滚到底后底部导航仍在原位（${scrolled?.navBoxAfter?.bottom}）`,
      scrolled !== null && Math.abs(scrolled.navBoxAfter.bottom - height) <= 0.5,
      JSON.stringify(scrolled?.navBoxAfter),
    );
    if (theme === "dark") {
      await shot(page, `${pageInfo.id}-${width}-${theme}-bottom.png`);
      // 键盘焦点：真的用 Tab 走到导航（程序 focus 不触发 :focus-visible）。
      let focus = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await page.keyboard.press("Tab");
        focus = await page.evaluate(() => {
          const element = document.activeElement;
          const style = element ? getComputedStyle(element) : null;
          return {
            inNav: Boolean(element?.closest('[data-slot="me-bottom-nav"]')),
            outlineWidth: style?.outlineWidth ?? null,
            outlineStyle: style?.outlineStyle ?? null,
            outlineOffset: style?.outlineOffset ?? null,
          };
        });
        if (focus.inNav) break;
      }
      check(
        `${label}: Tab 能走到导航，焦点环 2px 且向内偏移（${focus?.outlineOffset}）`,
        focus?.inNav === true &&
          Number.parseFloat(focus.outlineWidth) >= 2 &&
          focus.outlineStyle === "solid" &&
          Number.parseFloat(focus.outlineOffset) === -2,
        JSON.stringify(focus),
      );
      await shot(page, `nav-focus-${width}-${theme}.png`);
      await page.evaluate(() => document.activeElement?.blur());
      await shotLocator(
        page.locator('[data-slot="me-bottom-nav"]'),
        `nav-${pageInfo.id}-${width}-${theme}.png`,
      );
    }
    await resetScroll(page);

    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

async function runDesktop({ width, height, theme }) {
  const label = `desktop-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await goto(page, "/me", { mobile: false });
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    // 768 / 1440：底部导航不渲染高度，顶部标签接管。
    check(
      `${label}: 底部导航 ${width}px 下不显示（display=${metrics.nav?.display}）`,
      showsMeBottomNav(width) === false &&
        metrics.nav?.display === "none" &&
        (metrics.nav?.box?.width ?? 0) === 0,
      JSON.stringify({ display: metrics.nav?.display, box: metrics.nav?.box }),
    );
    check(
      `${label}: 顶部标签在 ${width}px 可见（唯一导航）`,
      metrics.topTabs !== null &&
        metrics.topTabs.display !== "none" &&
        metrics.topTabs.box.width > 0,
      JSON.stringify(metrics.topTabs),
    );
    check(
      `${label}: 内容区没有底部留白（md:pb-0）`,
      metrics.content.insetPaddingBottom === "0px",
      String(metrics.content.insetPaddingBottom),
    );
    check(
      `${label}: 滚动容器没有 scroll-padding-bottom`,
      metrics.content.mainScrollPaddingBottom === "0px",
      String(metrics.content.mainScrollPaddingBottom),
    );
    check(
      `${label}: 没有横向溢出`,
      metrics.overflow.documentScrollWidth <= width + 1,
      JSON.stringify(metrics.overflow),
    );
    await shot(page, `desktop-${width}-${theme}.png`);
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/** 安全区：把底部安全区设成 34px，导航与内容留白必须一起抬高。 */
async function runSafeArea({ width, height, theme }) {
  const label = `safe-area-${width}-${theme}`;
  const { context, page, errors, safeAreaApplied } = await newPage({
    width,
    height,
    theme,
    safeAreaBottomPx: report.safeArea.bottomPx,
  });
  report.safeArea.supported = safeAreaApplied;
  try {
    await goto(page, "/me", { mobile: true });
    const metrics = await measure(page);
    const expectedInset = meBottomNavInsetPx(report.safeArea.bottomPx);
    report.metrics[label] = { ...metrics, expectedInset, safeAreaApplied };
    check(
      `${label}: 导航 padding-bottom = ${report.safeArea.bottomPx}px（安全区生效）`,
      safeAreaApplied && metrics.nav?.paddingBottom === `${report.safeArea.bottomPx}px`,
      JSON.stringify({
        supported: safeAreaApplied,
        padding: metrics.nav?.paddingBottom,
      }),
    );
    check(
      `${label}: 内容留白 = 56 + 34 = ${expectedInset}px`,
      metrics.content.insetPaddingBottom === `${expectedInset}px`,
      String(metrics.content.insetPaddingBottom),
    );
    check(
      `${label}: scroll-padding-bottom 同步 ${expectedInset}px`,
      metrics.content.mainScrollPaddingBottom === `${expectedInset}px`,
      String(metrics.content.mainScrollPaddingBottom),
    );
    const scrolled = await measureScrolledOut(page);
    report.metrics[`${label}/scrolled`] = scrolled;
    check(
      `${label}: 安全区下最后一张卡仍不被遮（留 ${scrolled?.clearance?.toFixed?.(1)}px）`,
      scrolled !== null && scrolled.clearance !== null && scrolled.clearance >= 8,
      JSON.stringify(scrolled),
    );
    await page.evaluate(() => {
      const main = document.getElementById("main-content");
      if (main) main.scrollTop = 0;
    });
    await page.waitForTimeout(120);
    await shot(page, `safe-area-${width}-${theme}.png`);
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/** 弹窗：遮罩盖住导航、弹窗卡片不压到导航、导航不被推走。 */
async function runDialog({ width, height, theme }) {
  const label = `dialog-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await goto(page, "/me/subscription", { mobile: true });
    const navBefore = await page.evaluate(() => {
      const nav = document.querySelector('[data-slot="me-bottom-nav"]');
      const rect = nav.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    await page.locator('[data-slot="me-subscription-qr"]').click();
    await page.waitForSelector('[data-slot="dialog-content"]', {
      state: "visible",
      timeout: 10_000,
    });
    await page.waitForTimeout(260);
    const metrics = await page.evaluate(() => {
      const box = (element) => {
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
      const nav = document.querySelector('[data-slot="me-bottom-nav"]');
      const dialog = document.querySelector('[data-slot="dialog-content"]');
      const overlay = document.querySelector('[data-slot="dialog-overlay"]');
      const navRect = nav.getBoundingClientRect();
      const hit = document.elementFromPoint(
        navRect.left + navRect.width / 2,
        navRect.top + navRect.height / 2,
      );
      return {
        nav: {
          box: box(nav),
          zIndex: getComputedStyle(nav).zIndex,
          pointerEvents: getComputedStyle(nav).pointerEvents,
        },
        dialog: {
          box: box(dialog),
          zIndex: getComputedStyle(dialog).zIndex,
        },
        overlay: {
          exists: overlay !== null,
          zIndex: overlay ? getComputedStyle(overlay).zIndex : null,
          pointerEvents: overlay ? getComputedStyle(overlay).pointerEvents : null,
        },
        // 导航中心点现在被谁接住：应该是遮罩，而不是导航本身。
        hit: {
          slot: hit?.closest("[data-slot]")?.getAttribute("data-slot") ?? null,
          isNav: Boolean(hit?.closest('[data-slot="me-bottom-nav"]')),
          isDialog: Boolean(hit?.closest('[data-slot="dialog-content"]')),
        },
        bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
      };
    });
    report.metrics[label] = { ...metrics, navBefore };
    check(
      `${label}: 弹窗 z-50 高于底部导航 z-40`,
      metrics.dialog.zIndex === "50" && metrics.nav.zIndex === "40",
      JSON.stringify({ dialog: metrics.dialog.zIndex, nav: metrics.nav.zIndex }),
    );
    check(
      `${label}: 遮罩盖住导航（点导航位置命中遮罩，不触发跳转）`,
      metrics.overlay.exists &&
        metrics.overlay.pointerEvents !== "none" &&
        metrics.hit.isNav === false &&
        metrics.hit.isDialog === false &&
        metrics.hit.slot === "dialog-overlay",
      JSON.stringify({ hit: metrics.hit, overlay: metrics.overlay }),
    );
    check(
      `${label}: 弹窗卡片不与底部导航重叠`,
      metrics.dialog.box.bottom <= metrics.nav.box.top + 0.5,
      JSON.stringify({
        dialogBottom: metrics.dialog.box.bottom,
        navTop: metrics.nav.box.top,
      }),
    );
    check(
      `${label}: 弹窗打开时导航停在原位（未被推走/压缩）`,
      Math.abs(metrics.nav.box.top - navBefore.top) <= 0.5 &&
        Math.abs(metrics.nav.box.bottom - navBefore.bottom) <= 0.5,
      JSON.stringify({ before: navBefore, after: metrics.nav.box }),
    );
    await shot(page, `dialog-${width}-${theme}.png`);
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

try {
  // 1) 390 五页 × 亮暗。
  for (const theme of ["dark", "light"]) {
    for (const pageInfo of PAGES) {
      await runMobile({ width: 390, height: 844, theme, pageInfo });
    }
  }
  // 2) 安全区（34px，CDP 覆盖）。
  await runSafeArea({ width: 390, height: 844, theme: "dark" });
  // 3) 768 边界与 1440：底部导航不显示。
  for (const theme of ["dark", "light"]) {
    await runDesktop({ width: 768, height: 1024, theme });
    await runDesktop({ width: 1440, height: 1000, theme });
  }
  // 4) 弹窗层级。
  for (const theme of ["dark", "light"]) {
    await runDialog({ width: 390, height: 844, theme });
  }
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const passed = report.checks.filter((item) => item.ok).length;
const summary = `${passed}/${report.checks.length} checks passed`;
writeFileSync(
  path.join(OUT, "README.md"),
  `# 390 门户底部导航验收 / Mobile bottom navigation

**中文**：\`/me\` 各页在 390 的底部导航，以及 768 / 1440 / 弹窗 / 安全区的读数。
截图与断言由 \`node web/scripts/shots-me-bottom-nav.mjs\` 生成（静态构建 + API mock）。

- \`{${PAGES.map((page) => page.id).join(",")}}-390-{dark,light}.png\`：
  ${PAGES.length} 页首屏，共 ${PAGES.length * 2} 张；
- \`{page}-390-dark-bottom.png\`：滚到底的最后一张卡与导航条，共 ${PAGES.length} 张；
- \`nav-{page}-390-dark.png\`：导航条特写（激活态换到每一页），共 ${PAGES.length} 张；
- \`nav-focus-{page}-390-dark.png\`：键盘焦点在导航项上的 2px 向内焦点环；
- \`safe-area-390-dark.png\`：底部安全区 34px 时导航与内容一起抬高；
- \`desktop-768-{dark,light}.png\` / \`desktop-1440-{dark,light}.png\`：md 边界与
  桌面端，底部导航不显示；
- \`dialog-390-{dark,light}.png\`：订阅二维码弹窗打开时的层级。

断言（\`report.json\`，${summary}）：底部导航只在 <768px 出现；入口数量与列数
都等于 \`meSections().length\`（当前 ${SECTION_COUNT} 项，390 下每项等分、高 56px、
≥44px 触控）；恰好一个 \`aria-current="page"\` 且指向
当前页；激活项 primary 文字 + 10% primary 底（不新增色相）；图标 20px 且
\`aria-hidden\`；标签 11px；导航 padding-bottom 走 \`env(safe-area-inset-bottom)\`
（CDP 覆盖 34px 时同步生效）；内容区底部留白与 \`scroll-padding-bottom\` 都是
56px + 安全区，滚到底最后一张卡仍高出导航条；弹窗 z-50 高于导航 z-40，遮罩
盖住导航、卡片不与导航重叠；各页在 390 都没有横向溢出、没有 console 错误。

**顶部标签 / 键盘**：390 整条隐藏（\`max-md:hidden\`），由底部导航单独高亮
当前页，同一屏只有一个高亮；\`md:\` 起顶部标签接管、底部导航消失——两边共用
768 这一个断点。导航在 DOM 里排在内容之前（fixed 只改视觉位置），键盘用户从
页头按 Tab 先到导航，\`<nav aria-label>\` 提供 landmark 名称，焦点环 2px 向内。

**English**: The 390 bottom navigation for the \`/me\` pages (currently ${SECTION_COUNT}), plus readings
at 768 / 1440, with a dialog open, and with a 34px safe-area inset.

- \`{${PAGES.map((page) => page.id).join(",")}}-390-{dark,light}.png\`:
  ${PAGES.length * 2} first-viewport shots;
- \`{page}-390-dark-bottom.png\`: ${PAGES.length} shots scrolled to the last card;
- \`nav-{page}-390-dark.png\`: ${PAGES.length} close-ups of the bar (active item per page);
- \`nav-focus-{page}-390-dark.png\`: the 2px inset focus ring on a nav item;
- \`safe-area-390-dark.png\`: bar and content lift together with a 34px inset;
- \`desktop-768-{dark,light}.png\` / \`desktop-1440-{dark,light}.png\`: the md
  boundary and desktop, where the bar is not rendered;
- \`dialog-390-{dark,light}.png\`: stacking with the subscription QR dialog.

Checks in \`report.json\` (${summary}): the bar only appears below 768px; the
item count and column count both equal \`meSections().length\` (${SECTION_COUNT}
today, each item an equal share of the 390px viewport, 56px tall and above the
44px touch floor); exactly one
\`aria-current="page"\` pointing at the current page; the active item uses
primary text plus a 10% primary tint (no new hue); 20px \`aria-hidden\` icons
with 11px labels; the bar pads \`env(safe-area-inset-bottom)\` (verified with a
34px CDP override); content bottom padding and \`scroll-padding-bottom\` both
reserve 56px plus the inset, so the last card clears the bar; the dialog's
z-50 sits above the bar's z-40, its overlay covers the bar, and its card never
overlaps it; no page overflows horizontally and no console errors.

**Top tabs / keyboard**: the 390 top tabs are hidden (\`max-md:hidden\`); the
bottom bar is the only navigation that highlights the current page, so there is
never a double highlight. \`md:\` and up keeps the top tabs and hides the bar —
both use the same 768px breakpoint. The bar comes before the content in DOM
order (\`fixed\` only moves it visually), so Tab from the page header reaches the
navigation before the page content, the \`<nav aria-label>\` landmark is named,
and the focus ring is 2px drawn inside the item.

Generated: ${report.generatedAt}
`,
);

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) {
    console.error(`- ${failure.name} → ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`\nall ${report.checks.length} checks passed`);
}
console.log(`screenshots: ${path.relative(ROOT, OUT)}`);
