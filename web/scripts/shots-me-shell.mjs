// 用户端壳层 / 概览的验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 非管理员在 `/me/*` 默认折叠侧栏，管理员保持展开；手动展开 / 折叠写
//   localStorage 并在刷新后保持；移动端抽屉仍是展开态；
// - 页头不再有重复的身份行（头像 / 用户名 / 状态），顶栏面包屑仍在；
//   页面唯一 h1 是 `sr-only` 的当前标签名，不再有页面级刷新按钮与
//   重复的「只显示你自己的数据」；
// - 内容区最大 1200px 且居中（390 不溢出）；
// - 标签复用 SlidingIndicator 下划线，切换后位置跟当前项；
// - 概览套餐卡：标题行套餐名 + 状态徽章、到期大字、三格竖分隔线、
//   7 天日均后的 7 根迷你柱（无采样时一排空态柱 + —）；
// - 流量卡只保留一处「近 7 天 X」，口径说明在 title tooltip，数字 22px 等宽。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-shell.mjs`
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-shell"),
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
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const NOW = Math.floor(Date.now() / 1000);
const GB = 1024 ** 3;
const PLAN_LIMIT = 50 * GB;
const PLAN_USED = 24.7 * GB;
const TODAY_BYTES = 3.4 * GB;
const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];
const EMPTY_7D = TRAFFIC_7D.map((day) => ({
  date: day.date,
  weighted: 0,
  downlink: 0,
  uplink: 0,
}));

function meSummary({ empty = false } = {}) {
  const used = empty ? 0 : PLAN_USED;
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: used,
      quota_bytes: PLAN_LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: PLAN_LIMIT,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: used,
      remaining_bytes: PLAN_LIMIT - used,
      days_left: 26,
      status: "active",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: [],
    packages: [
      {
        id: "pkg-instance-1",
        package_id: "pkg-1",
        package_name: "轻量 · 50G",
        quota_bytes: PLAN_LIMIT,
        used_bytes: used,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: {
      today_bytes: empty ? 0 : TODAY_BYTES,
      month_bytes: empty ? 0 : 31.2 * GB,
    },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const SESSIONS = {
  items: [
    {
      id: "sess-current",
      user_id: "u-kenji",
      user_agent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0 Safari/537.36",
      ip: "203.0.113.24",
      created_at: NOW - 3 * 3600,
      last_seen_at: NOW - 60,
      expires_at: NOW + 7 * 86400,
      current: true,
    },
    {
      id: "sess-phone",
      user_id: "u-kenji",
      user_agent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      ip: "198.51.100.8",
      created_at: NOW - 2 * 86400,
      last_seen_at: NOW - 5 * 3600,
      expires_at: NOW + 5 * 86400,
      current: false,
    },
  ],
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, { role = "user", empty = false } = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: role === "admin" ? "u-admin" : "u-kenji",
          username: role === "admin" ? "admin" : "kenji",
          role,
          short_code: role === "admin" ? "admin" : "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.3",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary({ empty }));
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: empty ? EMPTY_7D : TRAFFIC_7D });
    }
    if (p === "/api/v1/sessions") return json(route, SESSIONS);
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.3",
          latest: null,
          update_available: false,
          release_url: null,
          released_at: null,
          checked_at: NOW,
          error: null,
        },
        agents: { current_protocol: 1, min_supported: 1, versions: [] },
      });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    // 其余用户端接口在截图里用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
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

async function newPage({
  width = 1440,
  height = 1000,
  theme = "dark",
  role = "user",
  empty = false,
  sidebar = null,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme, sidebar }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", "zh-CN");
      // 每个 context 的 localStorage 本来就是空的；有显式偏好时才写入，
      // 不要在每次 reload 时清掉用户刚做的选择。
      if (sidebar) localStorage.setItem("pierwave.sidebar", sidebar);
    },
    { theme, sidebar },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, { role, empty });
  return { context, page, errors };
}

async function settle(page) {
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  await page.waitForSelector('[data-slot="me-traffic-mini-bars"]', {
    timeout: 10_000,
  });
  await page.waitForTimeout(350);
}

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
    const aside = document.querySelector("aside");
    const main = document.getElementById("main-content");
    const frame = document.querySelector('[data-slot="content-frame"]');
    const mainRect = main?.getBoundingClientRect() ?? null;
    const mainStyle = main ? getComputedStyle(main) : null;
    const frameRect = frame?.getBoundingClientRect() ?? null;
    const nav = document.querySelector('[data-slot="me-tabs"]');
    const indicator = nav?.querySelector('[data-slot="sliding-indicator"]');
    const active = nav?.querySelector('a[aria-current="page"]');
    const navRect = nav?.getBoundingClientRect() ?? null;
    const indicatorRect = indicator?.getBoundingClientRect() ?? null;
    const activeRect = active?.getBoundingClientRect() ?? null;
    const plan = document.querySelector('[data-slot="me-plan-card"]');
    const stats = [...document.querySelectorAll('[data-slot="me-plan-stat"]')];
    const bars = [
      ...document.querySelectorAll(
        '[data-slot="me-traffic-mini-bars"] > span',
      ),
    ];
    const total = document.querySelector('[data-slot="me-traffic-total"]');
    const totalValue = total?.querySelector('[data-slot="me-number-value"]');
    const totalChip = document.querySelector(
      '[data-slot="me-traffic-total-chip"]',
    );
    const pageHeader = document.querySelector("header");
    const breadcrumbNav = pageHeader?.querySelector("nav") ?? null;
    const h1 = document.querySelector("main h1");
    const asideStyle = aside ? getComputedStyle(aside) : null;
    const totalValueStyle = totalValue ? getComputedStyle(totalValue) : null;
    const trafficCard = document.querySelector('[data-slot="me-traffic-card"]');
    const visibleText = (root) => {
      if (!root) return "";
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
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
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      aside: box(aside),
      asideDisplay: asideStyle?.display ?? null,
      asideWidth: asideRectWidth(aside),
      frame: box(frame),
      main: box(main),
      mainPadding: mainStyle
        ? {
            left: Number.parseFloat(mainStyle.paddingLeft),
            right: Number.parseFloat(mainStyle.paddingRight),
          }
        : null,
      contentGapLeft:
        frameRect && mainRect
          ? frameRect.left -
            (mainRect.left + Number.parseFloat(mainStyle.paddingLeft))
          : null,
      contentGapRight:
        frameRect && mainRect
          ? mainRect.right -
            Number.parseFloat(mainStyle.paddingRight) -
            frameRect.right
          : null,
      nav: box(nav),
      indicator: box(indicator),
      activeTab: box(active),
      indicatorOffset: {
        left:
          indicatorRect && navRect
            ? indicatorRect.left - navRect.left
            : null,
        width: indicatorRect?.width ?? null,
        height: indicatorRect?.height ?? null,
      },
      activeOffset: {
        left: activeRect && navRect ? activeRect.left - navRect.left : null,
        width: activeRect?.width ?? null,
      },
      plan: box(plan),
      stats: stats.map((element) => ({
        ...box(element),
        borderLeftWidth: Number.parseFloat(
          getComputedStyle(element).borderLeftWidth,
        ),
        borderRightWidth: Number.parseFloat(
          getComputedStyle(element).borderRightWidth,
        ),
        borderTopWidth: Number.parseFloat(
          getComputedStyle(element).borderTopWidth,
        ),
        label: element.querySelector("p")?.textContent?.trim() ?? "",
      })),
      bars: bars.map((element) => ({
        ...box(element),
        height: element.getBoundingClientRect().height,
      })),
      total: {
        text: total?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        chipCount: document.querySelectorAll(
          '[data-slot="me-traffic-total-chip"]',
        ).length,
        chipText:
          totalChip?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        chipTitle: totalChip?.getAttribute("title") ?? null,
        fontSize: totalValueStyle?.fontSize ?? null,
        fontVariantNumeric: totalValueStyle?.fontVariantNumeric ?? null,
      },
      header: {
        page: box(pageHeader),
        text:
          pageHeader?.innerText?.replace(/\s+/g, " ").trim() ?? null,
        profileRows:
          document.querySelectorAll('[data-slot="me-profile-header"]').length,
        breadcrumb: {
          count: pageHeader?.querySelectorAll("nav").length ?? 0,
          label: breadcrumbNav?.getAttribute("aria-label") ?? null,
          text:
            breadcrumbNav?.innerText?.replace(/\s+/g, " ").trim() ?? null,
          visible: breadcrumbNav
            ? breadcrumbNav.getBoundingClientRect().width > 0
            : false,
        },
      },
      h1: {
        count: document.querySelectorAll("main h1").length,
        className: h1?.className ?? null,
        text: h1?.textContent?.trim() ?? null,
        box: box(h1),
      },
      mainRefreshButtons: [...document.querySelectorAll("main button")].filter(
        (button) =>
          /刷新|refresh/i.test(
            button.getAttribute("aria-label") ??
              button.getAttribute("title") ??
              "",
          ),
      ).length,
      topbarRefreshButtons: [
        ...document.querySelectorAll("header button"),
      ].filter((button) =>
        /刷新|refresh/i.test(
          button.getAttribute("aria-label") ??
            button.getAttribute("title") ??
            "",
        ),
      ).length,
      ownDataText: (
        document.querySelector("main")?.innerText ?? ""
      ).includes("这里只显示你自己的数据"),
      trafficVisibleText: visibleText(trafficCard),
      url: window.location.pathname,
    };

    function asideRectWidth(element) {
      if (!element) return null;
      const style = getComputedStyle(element);
      if (style.display === "none") return 0;
      return element.getBoundingClientRect().width;
    }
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

/**
 * 顶部区域特写：顶栏（面包屑）+ 标签栏。
 *
 * 这两块分属 AppShell 与 MeShell，没有共同祖先可以 `locator.screenshot`，
 * 所以按两块的矩形取一段 clip：从顶栏顶部到标签栏底部留 8px。
 * <md 顶部标签整条隐藏（390 由底部导航接管），此时只拍到顶栏底部。
 */
async function shotTopArea(page, file) {
  await page.evaluate(() => window.scrollTo(0, 0));
  const clip = await page.evaluate(() => {
    const pageHeader = document.querySelector("header");
    const tabs = document.querySelector('[data-slot="me-tabs"]');
    if (!pageHeader || !tabs) return null;
    const headerRect = pageHeader.getBoundingClientRect();
    const tabsRect = tabs.getBoundingClientRect();
    const top = Math.max(0, headerRect.top);
    const anchorBottom =
      tabsRect.height > 0 ? tabsRect.bottom : headerRect.bottom;
    return {
      x: 0,
      y: top,
      width: window.innerWidth,
      height: Math.ceil(anchorBottom + 8 - top),
    };
  });
  if (!clip) throw new Error(`top area is missing: ${file}`);
  await page.screenshot({ path: path.join(OUT, file), clip });
  report.screenshots.push(file);
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

async function runViewport({ width, height, theme, role = "user", empty = false, sidebar = null }) {
  const label = `${width}/${theme}${
    role === "admin" ? "/admin" : sidebar === "expanded" ? "/expanded" : ""
  }`;
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    role,
    empty,
    sidebar,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;

    // 1) 侧栏默认值 / 管理员不折叠 / 移动端抽屉。
    if (width === 1440) {
      if (role === "admin") {
        check(
          `${label}: 管理员侧栏保持展开（${metrics.asideWidth}px）`,
          metrics.asideWidth === 240,
          String(metrics.asideWidth),
        );
      } else if (sidebar === "expanded") {
        check(
          `${label}: localStorage 里的展开选择生效（${metrics.asideWidth}px）`,
          metrics.asideWidth === 240,
          String(metrics.asideWidth),
        );
      } else {
        check(
          `${label}: 非管理员在 /me 默认折叠（${metrics.asideWidth}px）`,
          metrics.asideWidth === 56,
          String(metrics.asideWidth),
        );
      }
    } else {
      check(
        `${label}: 390 桌面侧栏隐藏`,
        metrics.asideDisplay === "none" || metrics.asideWidth === 0,
        JSON.stringify({ display: metrics.asideDisplay, width: metrics.asideWidth }),
      );
    }

    // 2) 内容限宽 / 居中 / 无横向溢出。
    check(
      `${label}: 内容宽度 ≤1200px（实测 ${metrics.frame?.width}px）`,
      metrics.frame !== null && metrics.frame.width <= 1200.5,
      String(metrics.frame?.width),
    );
    if (width === 1440 && role !== "admin" && sidebar !== "expanded") {
      check(
        `${label}: 1200px 内容区水平居中（左右 ${metrics.contentGapLeft} / ${metrics.contentGapRight}px）`,
        Math.abs(metrics.contentGapLeft - metrics.contentGapRight) <= 1 &&
          Math.abs(metrics.frame.width - 1200) <= 1,
        JSON.stringify({
          left: metrics.contentGapLeft,
          right: metrics.contentGapRight,
          width: metrics.frame?.width,
        }),
      );
    }
    check(
      `${label}: 文档 / 内容区没有横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport.width,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );

    // 3) 页头：唯一 h1 为 sr-only 的「概览」、无身份行、面包屑仍在、
    //    无页面级刷新、无重复声明。
    check(
      `${label}: 页面只有一个 h1 且 sr-only（${metrics.h1.text}）`,
      metrics.h1.count === 1 &&
        metrics.h1.text === "概览" &&
        /sr-only/.test(metrics.h1.className ?? "") &&
        (metrics.h1.box?.width ?? 99) <= 1,
      JSON.stringify(metrics.h1),
    );
    check(
      `${label}: 页面内不再有身份行（me-profile-header）`,
      metrics.header.profileRows === 0,
      String(metrics.header.profileRows),
    );
    check(
      `${label}: 顶栏面包屑仍在（窄屏折叠为当前页标题）`,
      metrics.header.breadcrumb.count === 1 &&
        metrics.header.breadcrumb.label === "面包屑" &&
        (metrics.header.breadcrumb.text ?? "").includes("我的") &&
        (width < 640
          ? (metrics.header.text ?? "").includes("我的")
          : metrics.header.breadcrumb.visible),
      JSON.stringify(metrics.header),
    );
    check(
      `${label}: 页面级刷新按钮已移除（顶栏保留 1 个）`,
      metrics.mainRefreshButtons === 0 &&
        metrics.topbarRefreshButtons === 1,
      JSON.stringify({
        main: metrics.mainRefreshButtons,
        topbar: metrics.topbarRefreshButtons,
      }),
    );
    check(
      `${label}: 不再出现「这里只显示你自己的数据」`,
      metrics.ownDataText === false,
      String(metrics.ownDataText),
    );

    // 4) 套餐卡：三格（窄屏 2 列）、1px 分隔线；7 天柱存在。
    const [first, second, third] = metrics.stats;
    check(
      `${label}: 套餐卡三格（已用 / 今日 / 7 天日均）`,
      metrics.stats.length === 3 &&
        /已用/.test(first?.label ?? "") &&
        /今日/.test(second?.label ?? "") &&
        /7 天日均/.test(third?.label ?? ""),
      JSON.stringify(metrics.stats.map((item) => item.label)),
    );
    // 宽屏三列：第二、三格各一条 border-left；窄屏两列：第三格整行
    // 落在下一行，用 border-top 分隔。
    check(
      `${label}: 三格之间用 1px 分隔线（宽屏竖线 / 窄屏 1 竖 1 横）`,
      metrics.stats.length === 3 &&
        first.borderLeftWidth === 0 &&
        second.borderLeftWidth === 1 &&
        Math.abs(second.left - first.right) <= 1 &&
        (width >= 640
          ? third.borderLeftWidth === 1 &&
            Math.abs(third.left - second.right) <= 1
          : third.borderLeftWidth === 0 &&
            third.borderTopWidth === 1 &&
            Math.abs(third.left - first.left) <= 1 &&
            third.top >= second.bottom - 1),
      JSON.stringify(
        metrics.stats.map((item) => [
          item.borderLeftWidth,
          item.borderTopWidth,
          item.left,
          item.top,
        ]),
      ),
    );
    check(
      `${label}: 7 天日均后有一排 7 根迷你柱`,
      metrics.bars.length === 7,
      String(metrics.bars.length),
    );
    check(
      `${label}: 柱子高度按日用量变化（非全 0）`,
      metrics.bars.some((bar) => bar.height > 2.5) &&
        metrics.bars.every((bar) => bar.width > 0),
      JSON.stringify(metrics.bars.map((bar) => [bar.height, bar.width])),
    );

    // 5) 流量卡：总量只在右上角 chip 出现一次、chip 数值 13px 等宽、
    //    口径在 chip 的 title tooltip。
    check(
      `${label}: 流量卡只有一个总量 chip`,
      metrics.total.chipCount === 1 &&
        (metrics.total.chipText ?? "").startsWith("近 7 天"),
      JSON.stringify(metrics.total),
    );
    check(
      `${label}: 图例不再重复累计总量`,
      !metrics.trafficVisibleText.includes("累计"),
      metrics.trafficVisibleText,
    );
    check(
      `${label}: chip 数值 13px 且 tabular-nums`,
      metrics.total.fontSize === "13px" &&
        /tabular-nums/.test(metrics.total.fontVariantNumeric ?? ""),
      JSON.stringify(metrics.total),
    );
    check(
      `${label}: 口径说明在 chip title 且包含 UTC+8`,
      /UTC\+8/.test(metrics.total.chipTitle ?? ""),
      String(metrics.total.chipTitle),
    );

    // 6) md 起：标签下划线位置 = 当前选中项。
    //    <md：顶部标签隐藏，由底部导航承担（同一屏只有一个高亮）。
    if (width >= 768) {
      check(
        `${label}: 下划线贴底、高 2px、与当前标签同宽`,
        Math.abs(metrics.indicatorOffset.height - 2) <= 0.5 &&
          Math.abs(
            metrics.indicatorOffset.width - metrics.activeOffset.width,
          ) <= 1 &&
          Math.abs(
            metrics.indicatorOffset.left - metrics.activeOffset.left,
          ) <= 1,
        JSON.stringify({
          indicator: metrics.indicatorOffset,
          active: metrics.activeOffset,
        }),
      );
    } else {
      check(
        `${label}: 390 顶部标签隐藏、由底部导航接管`,
        metrics.nav !== null &&
          metrics.nav.width === 0 &&
          (metrics.indicatorOffset.width ?? 0) === 0 &&
          (await page.evaluate(
            () =>
              document.querySelectorAll(
                '[data-slot="me-bottom-nav"] a[aria-current="page"]',
              ).length,
          )) === 1,
        JSON.stringify({
          tabs: metrics.nav,
          indicator: metrics.indicatorOffset,
        }),
      );
    }

    // 截图。展开 / 管理员场景单独命名，避免覆盖默认折叠场景的整页截图。
    const variant =
      role === "admin" ? "admin-" : sidebar === "expanded" ? "expanded-" : "";
    const prefix = `${empty ? "empty-" : ""}${variant}`;
    await shotPage(page, `${prefix}overview-${width}-${theme}.png`);
    if (width === 1440) {
      await shotLocator(
        page.locator("aside"),
        `sidebar-${width}-${theme}-${role === "admin" ? "admin" : sidebar === "expanded" ? "expanded" : "collapsed"}.png`,
      );
    }
    await shotTopArea(page, `${prefix}top-${width}-${theme}.png`);
    await shotLocator(
      page.locator('[data-slot="me-plan-card"]'),
      `${prefix}plan-card-${width}-${theme}.png`,
    );
    await shotLocator(
      page.locator('[data-slot="me-traffic-card"]'),
      `${prefix}traffic-card-${width}-${theme}.png`,
    );
    await shotLocator(
      page.locator('[data-slot="me-traffic-mini-bars"]'),
      `${prefix}mini-bars-${width}-${theme}.png`,
    );

    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    void context;
  } finally {
    await context.close();
  }
}

async function runSidebarPersistence() {
  const label = "1440/dark/persistence";
  const { context, page, errors } = await newPage({ width: 1440, theme: "dark" });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    let metrics = await measure(page);
    report.metrics[`${label}-default`] = metrics;
    check(
      `${label}: 首次进入默认折叠`,
      metrics.asideWidth === 56,
      String(metrics.asideWidth),
    );

    await page.getByRole("button", { name: "展开侧边栏" }).click();
    await page.waitForTimeout(300);
    metrics = await measure(page);
    report.metrics[`${label}-expanded`] = metrics;
    check(
      `${label}: 手动展开后侧栏 240px`,
      metrics.asideWidth === 240,
      String(metrics.asideWidth),
    );
    check(
      `${label}: 手动展开写入 localStorage=expanded`,
      (await page.evaluate(() => localStorage.getItem("pierwave.sidebar"))) ===
        "expanded",
      "",
    );

    await page.reload({ waitUntil: "networkidle" });
    await settle(page);
    metrics = await measure(page);
    report.metrics[`${label}-reloaded-expanded`] = metrics;
    check(
      `${label}: 刷新后仍是展开（按用户选择）`,
      metrics.asideWidth === 240,
      String(metrics.asideWidth),
    );

    await page.getByRole("button", { name: "收起侧边栏" }).click();
    await page.waitForTimeout(300);
    check(
      `${label}: 手动折叠写入 localStorage=collapsed`,
      (await page.evaluate(() => localStorage.getItem("pierwave.sidebar"))) ===
        "collapsed",
      "",
    );
    await page.reload({ waitUntil: "networkidle" });
    await settle(page);
    metrics = await measure(page);
    report.metrics[`${label}-reloaded-collapsed`] = metrics;
    check(
      `${label}: 刷新后仍是折叠`,
      metrics.asideWidth === 56,
      String(metrics.asideWidth),
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

async function runIndicatorSlide() {
  const label = "1440/dark/tabs";
  const { context, page, errors } = await newPage({ width: 1440, theme: "dark" });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const before = await measure(page);
    report.metrics[`${label}-before`] = before;
    await shotLocator(page.locator('[data-slot="me-tabs"]'), "tabs-before-1440-dark.png");

    await page.getByRole("link", { name: "我的订阅" }).click();
    await page.waitForURL("**/me/subscription");
    await page.waitForTimeout(400);
    const after = await measure(page);
    report.metrics[`${label}-after`] = after;
    await shotLocator(page.locator('[data-slot="me-tabs"]'), "tabs-after-1440-dark.png");

    check(
      `${label}: 切换标签后下划线滑动（${before.indicatorOffset.left} → ${after.indicatorOffset.left}px）`,
      after.indicatorOffset.left > before.indicatorOffset.left + 20 &&
        Math.abs(after.indicatorOffset.left - after.activeOffset.left) <= 1 &&
        Math.abs(after.indicatorOffset.width - after.activeOffset.width) <= 1,
      JSON.stringify({
        before: before.indicatorOffset,
        after: after.indicatorOffset,
        active: after.activeOffset,
        url: after.url,
      }),
    );
    check(
      `${label}: 路由仍是真实 URL（${after.url}）`,
      after.url === "/me/subscription",
      after.url,
    );
    check(
      `${label}: 切页后 sr-only h1 跟着当前标签（${after.h1.text}）`,
      after.h1.count === 1 && after.h1.text === "我的订阅",
      JSON.stringify(after.h1),
    );
    check(
      `${label}: 切页后面包屑末级是「我的订阅」`,
      (after.header.breadcrumb.text ?? "").includes("我的订阅"),
      JSON.stringify(after.header.breadcrumb),
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

async function runMobileDrawer() {
  const label = "390/dark/drawer";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    await page.getByRole("button", { name: "打开导航" }).click();
    await page.waitForSelector('[role="dialog"]', { timeout: 3_000 });
    await page.waitForTimeout(350);
    const drawer = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const box = dialog?.getBoundingClientRect() ?? null;
      return {
        width: box?.width ?? null,
        text: dialog?.innerText ?? "",
      };
    });
    report.metrics[label] = drawer;
    check(
      `${label}: 抽屉仍按展开态渲染（75% 视口宽）`,
      Math.abs((drawer.width ?? 0) - 390 * 0.75) <= 1,
      JSON.stringify(drawer),
    );
    check(
      `${label}: 抽屉里有完整导航文案`,
      drawer.text.includes("我的"),
      drawer.text,
    );
    await shotPage(page, "drawer-390-dark.png");
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

async function runEmptyTraffic() {
  const label = "1440/dark/empty-traffic";
  const { context, page, errors } = await newPage({
    width: 1440,
    theme: "dark",
    empty: true,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    check(
      `${label}: 无采样时日均显示 —`,
      (await page
        .locator('[data-slot="me-plan-stat"]')
        .nth(2)
        .innerText()).includes("—"),
      "",
    );
    check(
      `${label}: 无采样时 7 根空态柱高度都 ≤2.5px`,
      metrics.bars.length === 7 &&
        metrics.bars.every((bar) => bar.height <= 2.5),
      JSON.stringify(metrics.bars.map((bar) => bar.height)),
    );
    check(
      `${label}: 总量显示 — 且 chip title 仍说明口径`,
      (metrics.total.text ?? "").replace(/\s+/g, "") === "—" &&
        /UTC\+8/.test(metrics.total.chipTitle ?? ""),
      JSON.stringify(metrics.total),
    );
    await shotLocator(
      page.locator('[data-slot="me-plan-card"]'),
      "empty-plan-card-1440-dark.png",
    );
    await shotLocator(
      page.locator('[data-slot="me-traffic-mini-bars"]'),
      "empty-mini-bars-1440-dark.png",
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

try {
  for (const scenario of [
    { width: 1440, height: 1000, theme: "dark" },
    { width: 1440, height: 1000, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runViewport(scenario);
  }
  await runViewport({
    width: 1440,
    height: 1000,
    theme: "dark",
    sidebar: "expanded",
  });
  await runViewport({
    width: 1440,
    height: 1000,
    theme: "dark",
    role: "admin",
  });
  await runSidebarPersistence();
  await runIndicatorSlide();
  await runMobileDrawer();
  await runEmptyTraffic();
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);
const wide = report.metrics["1440/dark"];

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 用户端壳层 / 概览验收

**中文**：\`/me\` 壳层与概览卡验收截图。

- \`overview-{1440,390}-{dark,light}.png\`：整页首屏（默认折叠）；
- \`expanded-overview-1440-dark.png\` / \`admin-overview-1440-dark.png\`：
  手动展开与管理员访问 \`/me\` 的对照；
- \`sidebar-1440-{dark,light}-collapsed.png\` / \`sidebar-1440-dark-expanded.png\`：
  侧栏折叠 / 展开；
- \`sidebar-1440-dark-admin.png\`：管理员访问 \`/me\` 时侧栏保持展开；
- \`top-{1440,390}-{dark,light}.png\`（另含 \`expanded-top-1440-dark.png\` /
  \`admin-top-1440-dark.png\`）：顶部区域（面包屑 + 标签栏）；
- \`plan-card-{1440,390}-{dark,light}.png\`：套餐卡（到期大字 + 三格 + 7 天柱）；
- \`traffic-card-{1440,390}-{dark,light}.png\`：流量卡（右上角「近 7 天」总量 chip + 7 根柱）；
- \`mini-bars-*.png\` / \`tabs-before|after-1440-dark.png\`：迷你柱与下划线滑动特写；
- \`empty-plan-card-1440-dark.png\` / \`empty-mini-bars-1440-dark.png\`：无采样空态；
- \`drawer-390-dark.png\`：移动端抽屉仍是展开态。

断言（\`report.json\`）：非管理员 \`/me\` 默认侧栏 56px、管理员保持 240px；
手动展开 / 折叠写入 \`pierwave.sidebar\` 且刷新后保持；390 桌面侧栏隐藏、
抽屉仍按视口 75% 展开（390 下 292.5px）；内容区 ≤1200px 且水平居中；页面唯一 h1 为 sr-only 的当前
标签名（\`概览\` / \`我的订阅\`）；页面级刷新按钮移除（顶栏保留 1 个）；无重复「这里只显示你自己的数据」；
页面内不再有身份行（\`me-profile-header\`），顶栏面包屑仍在（窄屏折叠为当前页标题）；
套餐卡三格用 1px 分隔线（宽屏 2 条竖线、窄屏 1 竖 1 横），7 天日均后有 7 根迷你柱（无采样时全为
空态柱 + —）；流量卡总量只在右上角 chip 出现一次，chip 数值 13px \`tabular-nums\`，
UTC+8 口径在 chip title tooltip；标签下划线高 2px、切换后与当前标签同宽同偏移；
所有场景无横向溢出、无 console 错误。

**English**: Acceptance screenshots for the \`/me\` shell and overview.

- \`overview-{1440,390}-{dark,light}.png\`: first viewport (default collapsed);
- \`expanded-overview-1440-dark.png\` / \`admin-overview-1440-dark.png\`:
  manual-expanded and admin-on-\`/me\` controls;
- \`sidebar-1440-{dark,light}-collapsed.png\` / \`sidebar-1440-dark-expanded.png\`:
  collapsed / expanded sidebar;
- \`sidebar-1440-dark-admin.png\`: sidebar stays expanded for an admin on \`/me\`;
- \`top-{1440,390}-{dark,light}.png\` (plus \`expanded-top-1440-dark.png\` /
  \`admin-top-1440-dark.png\`): top area (breadcrumb + tab bar);
- \`plan-card-{1440,390}-{dark,light}.png\`: package card (large days + three cells + 7 bars);
- \`traffic-card-{1440,390}-{dark,light}.png\`: traffic card (top-right "Last 7 days" total chip + 7 bars);
- \`mini-bars-*.png\` / \`tabs-before|after-1440-dark.png\`: close-ups;
- \`empty-plan-card-1440-dark.png\` / \`empty-mini-bars-1440-dark.png\`: no-sample state;
- \`drawer-390-dark.png\`: the mobile drawer still renders expanded.

Checks in \`report.json\`: non-admins default to a 56px sidebar on \`/me\` while
admins keep 240px; manual expand / collapse persists in \`pierwave.sidebar\`
across reloads; the desktop sidebar is hidden at 390 and the drawer still opens
at 75% of the viewport (292.5px at 390);
content is ≤1200px and horizontally centred; the only h1 is an \`sr-only\`
current-tab name (Overview / Subscription); the identity row
(\`me-profile-header\`) is gone while the top-bar breadcrumb remains (collapsed
to the current page title on narrow screens); the page-level refresh button is
gone (the top bar keeps one);
the repeated "only your own data" line is gone; the package card has three cells
with 1px dividers (two vertical on wide screens, one vertical and one horizontal
on narrow ones) and seven mini bars after the 7-day average (all empty-state
bars plus "—" without samples); the traffic card shows its total once in the
top-right chip, at 13px \`tabular-nums\` with the UTC+8 note in the chip title
tooltip; the tab underline is 2px and matches the active tab after switching;
no scenario overflows horizontally or logs a console error.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  for (const item of failures) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
