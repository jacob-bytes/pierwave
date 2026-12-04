// 会员端「主套餐限速」文案与节点用量 `in_scope` 状态的验收截图 + 断言。
//
// 覆盖 / Covers:
// - 1440 / 390 × 亮 / 暗：套餐卡第一格脚注为「剩余 51% · 主套餐限速 2 Mbps」，
//   `me-plan-speed` 的 title 说明「节点实际限速取所有可用套餐中最严格的一档」；
// - 「不限速」保持原样（speed_limit_kbps = null），title 仍在；
// - 节点用量行：
//   * in_scope = false → 低调「已失效」徽章，用量 / 占比照常展示；
//   * node_deleted = true → 名称「已删除」；
//   * 两者同时出现 → 只显示「已删除」（删除优先），一行最多一个状态标记；
//   * 旧后端缺 in_scope → 不显示徽章（向后兼容）；
// - 英文 390 冒烟：Primary plan limit / Out of scope / Deleted；
// - 所有场景无横向溢出（页面 / 卡片 / 行 / 徽章），无 console 错误。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/screenshots/me-node-scope/shots.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(process.env.OUT_DIR ?? HERE);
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
const LIMIT = 50 * GB;
const USED = 24.7 * GB;

const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

const NODES = [
  { id: "n-1", name: "香港 01", tag: "hk-01", protocol: "vless", server_name: "香港", address: "hk1.example.com", port: 443 },
  { id: "n-2", name: "东京 01", tag: "jp-01", protocol: "trojan", server_name: "东京", address: "jp1.example.com", port: 8443 },
  { id: "n-5", name: "新加坡 01", tag: "sg-01", protocol: "vless", server_name: "新加坡", address: "sg.example.com", port: 443 },
];

/**
 * 5 行覆盖全部组合（顺序 = bytes 降序）：
 * 1 覆盖中；2 仅失效；3 已删除 + 失效（删除优先）；4 仅已删除；
 * 5 旧后端缺 in_scope。
 */
const NODE_USAGE = {
  days: 7,
  items: [
    { node_id: "n-1", node_name: "香港 01", server_name: "香港", bytes: 18.4 * GB, share: 0.4, node_deleted: false, in_scope: true },
    { node_id: "n-2", node_name: "东京 01", server_name: "东京", bytes: 12.1 * GB, share: 0.26, node_deleted: false, in_scope: false },
    { node_id: null, node_name: "已删除", server_name: "大阪", bytes: 8.6 * GB, share: 0.19, node_deleted: true, in_scope: false },
    { node_id: null, node_name: "已删除", server_name: "洛杉矶", bytes: 4.2 * GB, share: 0.09, node_deleted: true },
    { node_id: "n-5", node_name: "新加坡 01", server_name: "新加坡", bytes: 2.6 * GB, share: 0.06, node_deleted: false },
  ],
};

const NODE_STATUS = { items: [] };
const FORWARD_SERVERS = [{ id: "s-hk", name: "香港出口" }];

function meSummary({ speed }) {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: USED,
      quota_bytes: LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: LIMIT,
      expires_at: NOW + 26 * 86400,
      speed_limit_kbps: speed,
    },
    usage: {
      used_bytes: USED,
      remaining_bytes: LIMIT - USED,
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
        quota_bytes: LIMIT,
        used_bytes: USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
        speed_limit_kbps: speed,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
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

async function mockApi(page, { speed }) {
  await page.route("**/api/v1/**", async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: "kenji",
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.5", panel_name: "PierWave" });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary({ speed }));
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/me/node-usage") return json(route, NODE_USAGE);
    if (p === "/api/v1/me/node-status") return json(route, NODE_STATUS);
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/me/login-history") return json(route, { items: [] });
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, { last_fetched_at: NOW - 3600, items: [] });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { limit: 5, used: 0 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { limit: 5, used: 0 } });
    }
    if (p === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.5",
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
    // 其余用户端接口用空列表兜底，避免无关 404 污染 console。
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
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

async function newPage({ width, height, theme, speed, locale = "zh-CN" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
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
  await mockApi(page, { speed });
  return { context, page, errors };
}

async function prepare(page) {
  await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  await page.waitForSelector('[data-slot="me-node-usage-card"]', { timeout: 10_000 });
  await page.waitForTimeout(450);
}

async function shot(page, file, fullPage = false) {
  await page.screenshot({ path: path.join(OUT, file), fullPage });
  report.screenshots.push(file);
}

/** 390 的内容在主区自己的滚动容器里，撑高视口再整页截图。 */
async function withTallViewport(page, run) {
  const original = page.viewportSize();
  const fullHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (!main) return window.innerHeight;
    return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
  });
  const grew = fullHeight > original.height;
  if (grew) {
    await page.setViewportSize({ width: original.width, height: fullHeight });
    await page.waitForTimeout(180);
  }
  try {
    await run();
  } finally {
    if (grew) {
      await page.setViewportSize(original);
      await page.waitForTimeout(80);
    }
  }
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  const navHidden = await locator.evaluate(() => {
    const nav = document.querySelector('[data-slot="me-bottom-nav"]');
    if (!nav) return false;
    nav.style.visibility = "hidden";
    return true;
  });
  await locator.screenshot({ path: path.join(OUT, file) });
  if (navHidden) {
    await locator.evaluate(() => {
      const nav = document.querySelector('[data-slot="me-bottom-nav"]');
      if (nav) nav.style.visibility = "";
    });
  }
  report.screenshots.push(file);
}

async function measure(page) {
  return page.evaluate(() => {
    const box = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    const text = (element) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? null;
    const qa = (selector) => [...document.querySelectorAll(selector)];
    const count = (value, needle) =>
      value === null ? 0 : value.split(needle).length - 1;

    const probe = document.createElement("span");
    document.body.append(probe);
    probe.style.color = "var(--muted-foreground)";
    const mutedForeground = getComputedStyle(probe).color;
    probe.remove();

    const planCard = document.querySelector('[data-slot="me-plan-card"]');
    const speed = document.querySelector('[data-slot="me-plan-speed"]');
    const usageCard = document.querySelector('[data-slot="me-node-usage-card"]');
    const rows = qa('[data-slot="me-node-usage-row"]');

    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      plan: {
        card: planCard
          ? {
              ...box(planCard),
              scrollWidth: planCard.scrollWidth,
              clientWidth: planCard.clientWidth,
            }
          : null,
        speedText: text(speed),
        speedTitle: speed?.getAttribute("title") ?? null,
        speedLimited: speed?.getAttribute("data-limited") ?? null,
        firstFootText: text(qa('[data-slot="me-plan-stat-foot"]')[0])?.replace(
          /\s*·\s*/g,
          " · ",
        ),
      },
      usage: {
        card: usageCard
          ? {
              ...box(usageCard),
              scrollWidth: usageCard.scrollWidth,
              clientWidth: usageCard.clientWidth,
            }
          : null,
        badgeCount: qa('[data-slot="me-node-usage-scope"]').length,
        mutedForeground,
        rows: rows.map((row) => {
          const name = row.querySelector('[data-slot="me-node-usage-name"]');
          const metric = row.querySelector('[data-slot="me-node-usage-metric"]');
          const badge = row.querySelector('[data-slot="me-node-usage-scope"]');
          const bar = row.querySelector('[data-slot="me-node-usage-bar"]');
          const fill = bar?.firstElementChild;
          const rowText = text(row);
          const badgeStyle = badge ? getComputedStyle(badge) : null;
          return {
            name: text(name),
            metric: text(metric),
            text: rowText,
            scope: row.getAttribute("data-scope"),
            status: row.getAttribute("data-status"),
            deleted: row.getAttribute("data-deleted"),
            badge: text(badge),
            badgeCount: row.querySelectorAll(
              '[data-slot="me-node-usage-scope"]',
            ).length,
            badgeTitle: badge?.getAttribute("title") ?? null,
            badgeFontSize: badgeStyle?.fontSize ?? null,
            badgeColor: badgeStyle?.color ?? null,
            badgeBorderRadius: badgeStyle?.borderRadius ?? null,
            deletedCount: count(rowText, "已删除"),
            outOfScopeCount: count(rowText, "已失效"),
            percent: bar?.getAttribute("aria-valuenow") ?? null,
            width: fill?.style.width ?? null,
            rowRight: row.getBoundingClientRect().right,
            badgeRight: badge?.getBoundingClientRect().right ?? null,
          };
        }),
      },
    };
  });
}

const EXPECTED_ROWS = [
  // [name, scope, deleted, status, badge, metric]
  ["香港 01", "in", "false", "active", null, "18.4 GB · 40%"],
  ["东京 01", "out", "false", "out", "已失效", "12.1 GB · 26%"],
  ["已删除", "out", "true", "deleted", null, "8.6 GB · 19%"],
  ["已删除", "in", "true", "deleted", null, "4.2 GB · 9%"],
  ["新加坡 01", "in", "false", "active", null, "2.6 GB · 6%"],
];

const SPEED_TITLE_ZH = "节点实际限速取所有可用套餐中最严格的一档";
const SPEED_TITLE_EN =
  "A node's actual speed limit is the strictest tier among all active packages.";

async function runView({ width, height, theme }) {
  const tag = `${width}-${theme}`;
  const { context, page, errors } = await newPage({
    width,
    height,
    theme,
    speed: 2048,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await prepare(page);
    const view = await measure(page);
    report.metrics[`view/${tag}`] = view;
    const { plan, usage } = view;

    check(
      `${tag}: 限速文案 = 主套餐限速 2 Mbps`,
      plan.speedText === "主套餐限速 2 Mbps",
      String(plan.speedText),
    );
    check(
      `${tag}: 限速 title = 最严格的一档`,
      plan.speedTitle === SPEED_TITLE_ZH,
      String(plan.speedTitle),
    );
    check(
      `${tag}: data-limited = true`,
      plan.speedLimited === "true",
      String(plan.speedLimited),
    );
    check(
      `${tag}: 第一格脚注仍与剩余 % 同行`,
      plan.firstFootText === "剩余 51% · 主套餐限速 2 Mbps",
      String(plan.firstFootText),
    );

    check(
      `${tag}: 用量卡 5 行、顺序稳定`,
      usage.rows.length === 5,
      JSON.stringify(usage.rows.map((row) => row.name)),
    );
    check(
      `${tag}: 名称 / 作用域 / 已删除 / 状态 / 徽章 / 用量占比`,
      usage.rows.every((row, index) => {
        const [name, scope, deleted, status, badge, metric] =
          EXPECTED_ROWS[index];
        return (
          row.name === name &&
          row.scope === scope &&
          row.deleted === deleted &&
          row.status === status &&
          row.badge === badge &&
          row.metric === metric
        );
      }),
      JSON.stringify(usage.rows),
    );
    check(
      `${tag}: 失效行仍显示用量与占比`,
      usage.rows[1]?.metric === "12.1 GB · 26%" &&
        usage.rows[1]?.percent === "26" &&
        usage.rows[1]?.width === "26%" &&
        usage.rows[2]?.metric === "8.6 GB · 19%" &&
        usage.rows[2]?.percent === "19" &&
        usage.rows[2]?.width === "19%",
      JSON.stringify(usage.rows.slice(1, 3)),
    );
    check(
      `${tag}: 两者同时为真时只显示「已删除」（删除优先）`,
      usage.rows[2]?.status === "deleted" &&
        usage.rows[2]?.name === "已删除" &&
        usage.rows[2]?.badge === null &&
        usage.rows[2]?.deletedCount === 1 &&
        usage.rows[2]?.outOfScopeCount === 0 &&
        usage.rows[1]?.status === "out" &&
        usage.rows[1]?.badge === "已失效" &&
        usage.rows[1]?.outOfScopeCount === 1 &&
        usage.rows[3]?.status === "deleted" &&
        usage.rows[3]?.badge === null &&
        usage.rows[3]?.deletedCount === 1,
      JSON.stringify(
        usage.rows.map((row) => ({
          name: row.name,
          status: row.status,
          badge: row.badge,
          deleted: row.deletedCount,
          out: row.outOfScopeCount,
        })),
      ),
    );
    check(
      `${tag}: 每行状态标记 / 徽章数量 ≤ 1`,
      usage.rows.every(
        (row) =>
          row.badgeCount <= 1 &&
          row.deletedCount + row.outOfScopeCount <= 1,
      ) &&
        usage.rows.every(
          (row) => row.status !== "active" || row.badge === null,
        ) &&
        usage.badgeCount === 1,
      JSON.stringify({
        totalBadges: usage.badgeCount,
        rows: usage.rows.map((row) => ({
          name: row.name,
          status: row.status,
          badgeCount: row.badgeCount,
          markers: row.deletedCount + row.outOfScopeCount,
        })),
      }),
    );
    check(
      `${tag}: 旧后端缺 in_scope 的行不显示徽章`,
      usage.rows[4]?.status === "active" &&
        usage.rows[4]?.badge === null &&
        usage.badgeCount === 1,
      JSON.stringify({ row: usage.rows[4], badgeCount: usage.badgeCount }),
    );
    check(
      `${tag}: 徽章低调（11px / muted）`,
      usage.rows[1]?.badgeFontSize === "11px" &&
        usage.rows[1]?.badgeColor === usage.mutedForeground &&
        usage.rows[1]?.badgeBorderRadius === "4px" &&
        usage.rows[1]?.badgeTitle === "当前套餐已不再覆盖该节点，历史用量仍保留",
      JSON.stringify({
        size: usage.rows[1]?.badgeFontSize,
        color: usage.rows[1]?.badgeColor,
        muted: usage.mutedForeground,
        title: usage.rows[1]?.badgeTitle,
      }),
    );
    check(
      `${tag}: 页面无横向溢出`,
      view.documentScrollWidth <= view.viewport + 1,
      JSON.stringify({
        documentScrollWidth: view.documentScrollWidth,
        viewport: view.viewport,
      }),
    );
    check(
      `${tag}: 用量卡 / 行 / 徽章不超出卡片`,
      usage.card !== null &&
        usage.card.scrollWidth <= usage.card.clientWidth + 1 &&
        usage.rows.every(
          (row) =>
            row.rowRight <= usage.card.right + 1 &&
            (row.badgeRight === null || row.badgeRight <= usage.card.right + 1),
        ),
      JSON.stringify({
        card: usage.card,
        rows: usage.rows.map((row) => [row.rowRight, row.badgeRight]),
      }),
    );
    check(
      `${tag}: 套餐卡不横向溢出`,
      plan.card !== null && plan.card.scrollWidth <= plan.card.clientWidth + 1,
      JSON.stringify(plan.card),
    );
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");

    await withTallViewport(page, async () => {
      await shot(page, `overview-${tag}.png`, true);
      await shotLocator(
        page.locator('[data-slot="me-plan-card"]'),
        `plan-limit-${tag}.png`,
      );
      await shotLocator(
        page.locator('[data-slot="me-node-usage-card"]'),
        `node-usage-${tag}.png`,
      );
    });
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

/** 「不限速」保持不变：不出现「主套餐限速」，title 仍解释最严格一档。 */
async function runUnlimited() {
  const tag = "unlimited-390-dark";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
    speed: null,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await prepare(page);
    const view = await measure(page);
    report.metrics[tag] = view.plan;
    check(
      `${tag}: 不限速文案保持「不限速」`,
      view.plan.speedText === "不限速",
      String(view.plan.speedText),
    );
    check(
      `${tag}: 不限速不出现「主套餐限速」`,
      view.plan.firstFootText === "剩余 51% · 不限速" &&
        !view.plan.firstFootText.includes("主套餐"),
      String(view.plan.firstFootText),
    );
    check(
      `${tag}: 不限速 title 仍是同一说明`,
      view.plan.speedTitle === SPEED_TITLE_ZH,
      String(view.plan.speedTitle),
    );
    check(
      `${tag}: data-limited = false`,
      view.plan.speedLimited === "false",
      String(view.plan.speedLimited),
    );
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    await withTallViewport(page, async () => {
      await shotLocator(
        page.locator('[data-slot="me-plan-card"]'),
        "plan-unlimited-390-dark.png",
      );
    });
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

/** 英文 390 冒烟：Primary plan limit / Out of scope / Deleted。 */
async function runEnglish() {
  const tag = "en-390-dark";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
    speed: 2048,
    locale: "en",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await prepare(page);
    const view = await measure(page);
    report.metrics[tag] = view;
    check(
      `${tag}: 英文限速文案 = Primary plan limit 2 Mbps`,
      view.plan.speedText === "Primary plan limit 2 Mbps",
      String(view.plan.speedText),
    );
    check(
      `${tag}: 英文 title 说明最严格一档`,
      view.plan.speedTitle === SPEED_TITLE_EN,
      String(view.plan.speedTitle),
    );
    check(
      `${tag}: 英文徽章 = Out of scope / 删除 = Deleted（只一个）`,
      view.usage.rows[1]?.badge === "Out of scope" &&
        view.usage.rows[1]?.status === "out" &&
        view.usage.rows[2]?.name === "Deleted" &&
        view.usage.rows[2]?.status === "deleted" &&
        view.usage.rows[2]?.badge === null &&
        view.usage.badgeCount === 1,
      JSON.stringify(
        view.usage.rows.map((row) => [row.name, row.status, row.badge]),
      ),
    );
    check(
      `${tag}: 英文界面无横向溢出`,
      view.documentScrollWidth <= view.viewport + 1,
      JSON.stringify({
        documentScrollWidth: view.documentScrollWidth,
        viewport: view.viewport,
      }),
    );
    check(`${tag}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    await withTallViewport(page, async () => {
      await shotLocator(
        page.locator('[data-slot="me-plan-card"]'),
        "plan-limit-en-390-dark.png",
      );
      await shotLocator(
        page.locator('[data-slot="me-node-usage-card"]'),
        "node-usage-en-390-dark.png",
      );
    });
  } catch (error) {
    check(`${tag}: 场景执行`, false, String(error?.stack ?? error));
  } finally {
    await context.close();
  }
}

try {
  for (const theme of ["dark", "light"]) {
    for (const [width, height] of [
      [1440, 1000],
      [390, 844],
    ]) {
      await runView({ width, height, theme });
    }
  }
  await runUnlimited();
  await runEnglish();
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
  `# 主套餐限速文案与节点用量 in_scope / Primary plan limit & node in_scope

**中文**：\`/me\` 的验收截图（1440 / 390 × 暗 / 亮），脚本用 Playwright
直接服务 \`web/dist\` 并 mock \`/api/v1/**\`，不需要主控 / 数据库。

- \`plan-limit-*\`：套餐卡第一格脚注
  「剩余 51% · 主套餐限速 2 Mbps」，\`me-plan-speed\` 的 \`title\` 为
  「节点实际限速取所有可用套餐中最严格的一档」；
- \`plan-unlimited-390-dark.png\`：\`speed_limit_kbps = null\` 时仍显示
  「不限速」，不出现「主套餐」；
- \`node-usage-*\`：5 行覆盖 in_scope = true / false、node_deleted = true /
  false、两者同时、旧后端缺字段；失效行显示低调「已失效」徽章，用量与
  占比照常；已删除行名称仍为「已删除」，两者同时为真时只显示「已删除」
  （删除优先），每行最多一个状态标记；
- \`node-usage-en-390-dark.png\`：英文 \`Out of scope\` / \`Deleted\`；
- \`overview-*\`：整页。

断言（\`report.json\`）：限速文案与 title、不限速保持原样、\`data-limited\`；
每行的 \`data-scope\` / \`data-deleted\` / \`data-status\` / 名称 / 徽章 /
用量与占比；徽章 11px 且取 \`--muted-foreground\`；每行徽章数量 ≤ 1；
已删除 + 失效同时出现时只保留「已删除」；缺字段不显示徽章；页面 / 卡片 /
行 / 徽章均无横向溢出、无 console 错误。共
${report.checks.length} 项检查，失败 ${failures.length} 项。

**English**: Acceptance screenshots for the member overview at 1440 / 390 in
dark and light themes. The speed footnote reads "51% left · Primary plan limit
2 Mbps" with a title explaining that the node's actual cap is the strictest
tier among all active packages; "Unlimited" is unchanged. The node-usage strip
covers in_scope true / false, deleted rows, both flags together, and a legacy
row without the field: out-of-scope rows get a muted 11px "Out of scope" badge
while still showing bytes and share. When both flags are true only "Deleted"
is shown (deleted wins), so every row carries at most one status marker and at
most one badge. No horizontal overflow or console errors in any scenario.
${report.checks.length} checks in total, ${failures.length} failed.
`,
);

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) {
    console.error(`- ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `${report.checks.length} checks passed, ${report.screenshots.length} screenshots written to ${OUT}`,
  );
}
