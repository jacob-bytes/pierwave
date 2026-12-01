// 用户端顶栏身份行验收：四页顶部在 1440/390、亮暗下的截图与读数。
//
// 覆盖：
// - 顶部不再有头像 / 用户名 / 状态徽章这一行（`me-profile-header` 为 0）；
// - `PierWave › 我的` 面包屑仍在，账号菜单仍是页面上唯一显示用户名的地方；
// - 每页唯一的 h1 仍是 `sr-only` 的当前标签名；
// - 内容区顶部到 tabs 24px、tabs 到首卡 24px，没有新的顶部空洞；
// - 概览套餐卡仍显示状态徽章（状态信息在卡内，不再在页头重复）；
// - 四页在 1440 / 390 无横向溢出、无 console / page 错误。
//
// 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-identity.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-identity"),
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
const USERNAME = "kenji";
const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

function meSummary() {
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
        used_bytes: PLAN_USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: {
      today_bytes: 3.4 * GB,
      month_bytes: 31.2 * GB,
    },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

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
      return json(route, {
        status: "ok",
        version: "0.19.3",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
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
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: [],
        available_servers: [],
      });
    }
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, {
        totals: { bytes: 0, weighted: 0 },
        days: [],
        by_forward: [],
      });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 1 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { used: 0, limit: 1 } });
    }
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

async function newPage({ width, height, theme }) {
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
  await mockApi(page);
  return { context, page, errors };
}

const PAGES = [
  { id: "overview", path: "/me", heading: "概览" },
  { id: "subscription", path: "/me/subscription", heading: "我的订阅" },
  { id: "forwards", path: "/me/forwards", heading: "我的转发" },
  { id: "packages", path: "/me/packages", heading: "套餐" },
];

async function settle(page) {
  // <md 顶部标签整条隐藏（390 由底部导航接管），可见的导航元素随之不同。
  await page.waitForFunction(
    () => {
      const visible = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return (
        visible('[data-slot="me-bottom-nav"]') ||
        visible('[data-slot="me-tabs"]')
      );
    },
    null,
    { timeout: 10000 },
  );
  // 页面内容（`Outlet` 的根节点）是 tabs 的下一个兄弟节点；等到它出来再量间距。
  await page.waitForFunction(
    () => {
      const tabs = document.querySelector('[data-slot="me-tabs"]');
      // tabs 外面是 ScrollFade；页面内容挂在 ScrollFade 的下一个兄弟节点上。
      const content = tabs?.parentElement?.nextElementSibling;
      return Boolean(content && content.getBoundingClientRect().height > 40);
    },
    { timeout: 10_000 },
  );
  await page.waitForTimeout(300);
}

async function measure(page) {
  return page.evaluate((username) => {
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

    const main = document.getElementById("main-content");
    const frame = document.querySelector('[data-slot="content-frame"]');
    const mainRect = main?.getBoundingClientRect() ?? null;
    const frameRect = frame?.getBoundingClientRect() ?? null;
    const tabs = document.querySelector('[data-slot="me-tabs"]');
    const tabsRect = tabs?.getBoundingClientRect() ?? null;
    const content = tabs?.parentElement?.nextElementSibling;
    const contentRect = content?.getBoundingClientRect() ?? null;
    const h1 = main?.querySelector("h1");
    const planCard = main?.querySelector('[data-slot="me-plan-card"]');
    const accountTrigger = document.querySelector(
      'header button[aria-label*="' + username + '"]',
    );
    const breadcrumb = document.querySelector(
      'header nav[aria-label="面包屑"]',
    );
    const allBadges = [...(main?.querySelectorAll('[data-slot="badge"]') ?? [])];
    const badgesAboveTabs = tabsRect
      ? allBadges.filter(
          (badge) => badge.getBoundingClientRect().bottom <= tabsRect.top + 1,
        ).length
      : allBadges.length;

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      main: box(main),
      frame: box(frame),
      tabs: box(tabs),
      firstCard: box(content),
      h1: {
        count: main?.querySelectorAll("h1").length ?? 0,
        className: h1?.className ?? null,
        text: h1?.textContent?.trim() ?? null,
        box: box(h1),
      },
      profileHeader: box(
        document.querySelector('[data-slot="me-profile-header"]'),
      ),
      badgesAboveTabs,
      planCardStatus:
        planCard?.querySelector('[data-slot="badge"]')?.textContent?.trim() ??
        null,
      mainVisibleText: visibleText(main),
      headerVisibleText: visibleText(document.querySelector("header")),
      accountTrigger: {
        found: accountTrigger !== null,
        ariaLabel: accountTrigger?.getAttribute("aria-label") ?? null,
        usernameVisible:
          accountTrigger === null
            ? false
            : visibleText(accountTrigger).includes(username),
        box: box(accountTrigger),
      },
      breadcrumb: {
        found: breadcrumb !== null,
        text: breadcrumb?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        display: breadcrumb === null ? null : getComputedStyle(breadcrumb).display,
        box: box(breadcrumb),
      },
      bottomNav: {
        found: document.querySelector('[data-slot="me-bottom-nav"]') !== null,
        display:
          document.querySelector('[data-slot="me-bottom-nav"]') === null
            ? null
            : getComputedStyle(
                document.querySelector('[data-slot="me-bottom-nav"]'),
              ).display,
      },
      gaps: {
        topToTabs:
          tabsRect && mainRect ? tabsRect.top - mainRect.top : null,
        tabsToCard:
          contentRect && tabsRect ? contentRect.top - tabsRect.bottom : null,
        // <md 没有那条标签行：内容直接跟在告警 / 内容区顶部后面。
        topToContent:
          contentRect && mainRect ? contentRect.top - mainRect.top : null,
      },
      url: window.location.pathname,
    };
  }, USERNAME);
}

async function runScenario({ width, height, theme, pageInfo }) {
  const label = `${pageInfo.id}-${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await page.goto(`${BASE}${pageInfo.path}`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;

    // 1) 重复身份行与用户名 / 状态徽章不再出现在页面内容里。
    check(
      `${label}: 顶部身份行已移除`,
      metrics.profileHeader === null,
      JSON.stringify(metrics.profileHeader),
    );
    check(
      `${label}: 页面内容里不再出现用户名 ${USERNAME}`,
      !metrics.mainVisibleText.includes(USERNAME),
      metrics.mainVisibleText.slice(0, 160),
    );
    check(
      `${label}: tabs 之上没有状态徽章`,
      metrics.badgesAboveTabs === 0,
      String(metrics.badgesAboveTabs),
    );
    // 账号菜单仍是唯一显示用户名的地方（390 只留 aria-label，不显示文字）。
    check(
      `${label}: 账号菜单仍带用户名`,
      metrics.accountTrigger.found &&
        (metrics.accountTrigger.ariaLabel ?? "").includes(USERNAME),
      JSON.stringify(metrics.accountTrigger),
    );

    // 2) 面包屑与 sr-only h1。
    check(
      `${label}: PierWave › 我的 面包屑仍在`,
      metrics.breadcrumb.found &&
        (metrics.breadcrumb.text ?? "").includes("PierWave") &&
        (metrics.breadcrumb.text ?? "").includes("我的"),
      JSON.stringify(metrics.breadcrumb),
    );
    if (width === 1440) {
      check(
        `${label}: 宽屏上面包屑可见`,
        metrics.breadcrumb.display !== "none",
        String(metrics.breadcrumb.display),
      );
    } else {
      // 390 沿用既有折叠：面包屑 nav 仍在 DOM，顶栏显示当前分区名。
      const mobileLabel = pageInfo.id === "overview" ? "我的" : pageInfo.heading;
      check(
        `${label}: 390 顶栏折叠为当前分区名「${mobileLabel}」`,
        (metrics.headerVisibleText ?? "").includes(mobileLabel),
        metrics.headerVisibleText,
      );
    }
    check(
      `${label}: 页面唯一 h1 为 sr-only 的「${pageInfo.heading}」`,
      metrics.h1.count === 1 &&
        /sr-only/.test(metrics.h1.className ?? "") &&
        metrics.h1.text === pageInfo.heading &&
        (metrics.h1.box?.width ?? 99) <= 1,
      JSON.stringify(metrics.h1),
    );

    // 3) 间距：md 起顶部 → tabs = 内容区 p-6（24px）、tabs → 首卡 =
    //    space-y-6（24px）；<md 没有标签行，由底部导航接管，内容直接
    //    跟在内容区顶部后（同样是 24px，不留空洞）。
    if (width >= 768) {
      check(
        `${label}: 顶部到 tabs 为 24px（16–24 区间）`,
        metrics.gaps.topToTabs !== null &&
          metrics.gaps.topToTabs >= 16 &&
          metrics.gaps.topToTabs <= 24.5,
        String(metrics.gaps.topToTabs),
      );
      check(
        `${label}: tabs 到首卡为 24px（16–24 区间）`,
        metrics.gaps.tabsToCard !== null &&
          metrics.gaps.tabsToCard >= 16 &&
          metrics.gaps.tabsToCard <= 24.5,
        String(metrics.gaps.tabsToCard),
      );
    } else {
      check(
        `${label}: 390 顶部标签隐藏（底部导航接管，不双高亮）`,
        metrics.tabs !== null &&
          metrics.tabs.width === 0 &&
          metrics.tabs.height === 0 &&
          metrics.bottomNav.found === true &&
          metrics.bottomNav.display !== "none",
        JSON.stringify({
          tabs: metrics.tabs,
          bottomNav: metrics.bottomNav,
        }),
      );
      check(
        `${label}: 390 内容区顶部到首卡仍是 24px（16–24 区间）`,
        metrics.gaps.topToContent !== null &&
          metrics.gaps.topToContent >= 16 &&
          metrics.gaps.topToContent <= 24.5,
        String(metrics.gaps.topToContent),
      );
    }

    // 4) 概览的状态徽章仍在套餐卡内（不再在页头重复）。
    if (pageInfo.id === "overview") {
      check(
        `${label}: 概览套餐卡仍显示状态徽章（正常）`,
        metrics.planCardStatus === "正常",
        String(metrics.planCardStatus),
      );
    }

    // 5) 无横向溢出、无 console / page 错误。
    check(
      `${label}: 没有横向溢出`,
      metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
        metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
      JSON.stringify({
        documentScrollWidth: metrics.documentScrollWidth,
        viewport: metrics.viewport,
        mainScrollWidth: metrics.mainScrollWidth,
        mainClientWidth: metrics.mainClientWidth,
      }),
    );
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );

    const file = `${pageInfo.id}-${width}-${theme}.png`;
    await page.screenshot({ path: path.join(OUT, file) });
    report.screenshots.push(file);
  } finally {
    await context.close();
  }
}

try {
  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    for (const theme of ["dark", "light"]) {
      for (const pageInfo of PAGES) {
        await runScenario({ ...viewport, theme, pageInfo });
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);

writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 用户端顶部身份行移除验收

**中文**：\`/me\` 四页顶部在 1440 / 390、亮暗下的截图与读数。

- \`{overview,subscription,forwards,packages}-{1440,390}-{dark,light}.png\`：
  整页首屏（顶部 + tabs + 首卡），共 16 张；
- 断言（\`report.json\`）：顶部不再有头像 / 用户名 / 状态徽章
  （\`me-profile-header\` 为 0）；页面内容不出现用户名 \`kenji\`；
  tabs 之上没有状态徽章；账号菜单仍带用户名；\`PierWave › 我的\` 面包屑仍在
  （1440 可见完整两级；390 沿用既有折叠，顶栏显示当前分区名）；
  每页唯一 h1 仍是 \`sr-only\` 的当前标签名；内容区顶部到 tabs 24px、
  tabs 到首卡 24px；概览套餐卡内仍显示「正常」；四页无横向溢出、无 console 错误。

**English**: Evidence for removing the duplicated identity row at the top of
the four \`/me\` pages, at 1440 / 390 in dark and light.

- \`{overview,subscription,forwards,packages}-{1440,390}-{dark,light}.png\`:
  16 first-viewport shots (top + tabs + first card);
- Checks in \`report.json\`: the avatar / username / status row is gone
  (\`me-profile-header\` count is 0); the username \`kenji\` no longer appears in
  page content; no status badge above the tabs; the account menu still carries
  the username; the \`PierWave › 我的\` breadcrumb remains (fully visible at
  1440; at 390 it keeps the existing collapse to the current section name); each page keeps one
  \`sr-only\` h1 with the current tab name; content-top to tabs is 24px and tabs
  to the first card is 24px; the overview plan card still shows "正常"; no page
  overflows horizontally and no console errors.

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
