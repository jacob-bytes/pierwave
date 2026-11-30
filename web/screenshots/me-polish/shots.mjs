// 用户门户本轮（数字样式 / 390 套餐卡 / 订阅单行 / 节点磁贴 / 文案瘦身）
// 的前后对照截图与断言。
//
// 用法：
//   cd web && npm run build
//   PHASE=before node screenshots/me-polish/shots.mjs
//   # 改代码并重新 build
//   PHASE=after  node screenshots/me-polish/shots.mjs
//
// 脚本自己起静态服务器并在 Playwright 内 mock `/api/v1/**`；不需要主控、
// 数据库或种子数据。Playwright 复用仓库 `.npm-cache/_npx` 里的缓存。
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(process.env.DIST_DIR ?? path.join(WEB, "dist"));
const PHASE = process.env.PHASE === "before" ? "before" : "after";
const OUT = path.resolve(HERE, PHASE);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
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

const LONG_SUB_PATH = `/api/v1/sub/d3adbeef01/${"a".repeat(120)}`;

function packageInstance(overrides = {}) {
  return {
    id: "pkg-instance-1",
    package_id: "pkg-1",
    package_name: "轻量 · 50G",
    quota_override: null,
    quota_bytes: PLAN_LIMIT,
    used_bytes: PLAN_USED,
    status: "active",
    direction: "both",
    expires_at: NOW + 26 * 86400,
    reset_day: 12,
    node_ratio: 1,
    ...overrides,
  };
}

const ACTIVE_PACKAGE = packageInstance();
const HISTORY_PACKAGES = [
  packageInstance({
    id: "pkg-instance-0",
    package_id: "pkg-0",
    package_name: "试用 · 10G",
    quota_bytes: 10 * GB,
    used_bytes: 9.82 * GB,
    status: "expired",
    expires_at: NOW - 32 * 86400,
    reset_day: null,
  }),
  packageInstance({
    id: "pkg-instance-00",
    package_id: "pkg-00",
    package_name: "活动 · 20G",
    quota_bytes: 20 * GB,
    used_bytes: 20 * GB,
    status: "expired",
    expires_at: NOW - 70 * 86400,
    reset_day: 1,
  }),
];

const NODES = [
  { id: "n1", name: "香港 · IPLC 01", tag: "hk", protocol: "vless", server_name: "香港-01" },
  { id: "n2", name: "香港 · IPLC 02", tag: "hk", protocol: "vless", server_name: "香港-01" },
  { id: "n3", name: "东京 · BGP", tag: "jp", protocol: "vmess", server_name: "东京-02" },
  { id: "n4", name: "大阪 · IIJ", tag: "jp", protocol: "trojan", server_name: "大阪-01" },
  { id: "n5", name: "新加坡 · CN2", tag: "sg", protocol: "shadowsocks", server_name: "新加坡-03" },
  { id: "n6", name: "洛杉矶 · 9929", tag: "us", protocol: "vless", server_name: "洛杉矶-01" },
];

function meSummary({ empty = false, emptyNodes = false, noCurrent = false, noHistory = false } = {}) {
  const used = empty ? 0 : PLAN_USED;
  const packages = noCurrent
    ? HISTORY_PACKAGES
    : noHistory
      ? [ACTIVE_PACKAGE]
      : [ACTIVE_PACKAGE, ...HISTORY_PACKAGES];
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
    package: empty || noCurrent
      ? null
      : { name: "轻量 · 50G", traffic_limit: PLAN_LIMIT, expires_at: NOW + 26 * 86400 },
    usage: {
      used_bytes: used,
      remaining_bytes: empty || noCurrent ? null : PLAN_LIMIT - used,
      days_left: empty || noCurrent ? null : 26,
      status: empty || noCurrent ? "none" : "active",
    },
    nodes: emptyNodes || empty ? [] : NODES,
    nodes_unavailable: empty ? 0 : 2,
    subscription: {
      url: LONG_SUB_PATH,
      updated_at: NOW - 86400,
    },
    forward_limit: 5,
    forward_servers: [
      { id: "srv-hk-01", name: "香港-01" },
      { id: "srv-jp-01", name: "东京-02" },
    ],
    packages,
    traffic: {
      today_bytes: empty ? 0 : TODAY_BYTES,
      month_bytes: empty ? 0 : 31.2 * GB,
    },
    subscription_url: LONG_SUB_PATH,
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

const EVENTS = {
  items: [
    {
      id: "ev-1",
      user_id: "u-kenji",
      package_id: "pkg-1",
      server_id: "srv-hk-01",
      server_name: "香港-01",
      kind: "removed",
      reason: "exhausted",
      created_at: NOW - 2 * 86400,
    },
    {
      id: "ev-2",
      user_id: "u-kenji",
      package_id: "pkg-1",
      server_id: "srv-hk-01",
      server_name: "香港-01",
      kind: "restored",
      reason: "recovered",
      created_at: NOW - 86400,
    },
    {
      id: "ev-3",
      user_id: "u-kenji",
      package_id: "pkg-1",
      server_id: "srv-jp-01",
      server_name: "东京-02",
      kind: "removed",
      reason: "disabled",
      created_at: NOW - 3600,
    },
  ],
};

const FORWARDS = {
  items: [
    {
      id: "f1",
      server_id: "srv-hk-01",
      server_name: "香港-01",
      listen_port: 24123,
      entry_address: "203.0.113.10:24123",
      target_host: "10.0.0.8",
      target_port: 443,
      protocol: "tcp",
      enabled: true,
      count_traffic: true,
      created_at: NOW - 8 * 86400,
    },
    {
      id: "f2",
      server_id: "srv-jp-01",
      server_name: "东京-02",
      listen_port: 25188,
      entry_address: "203.0.113.11:25188",
      target_host: "10.0.0.9",
      target_port: 8443,
      protocol: "both",
      enabled: false,
      count_traffic: false,
      created_at: NOW - 3 * 86400,
    },
  ],
  quota: { used: 2, limit: 5 },
  servers: [
    { id: "srv-hk-01", name: "香港-01" },
    { id: "srv-jp-01", name: "东京-02" },
  ],
};

const CHAINS = {
  items: [
    {
      id: "c1",
      name: "香港 → 东京",
      template_id: "tpl-1",
      template_name: "港日两跳",
      target_host: "10.0.0.8",
      target_port: 443,
      engine: "native",
      security: "tls",
      transport: "tcp",
      protocol: "tcp",
      enabled: true,
      entry_address: "203.0.113.7:20001",
      entry_server_id: "srv-hk-01",
      entry_server_name: "香港-01",
      groups: [
        { seq: 0, strategy: "single", servers: [{ server_id: "srv-hk-01", server_name: "香港-01", listen_port: 20001 }] },
        { seq: 1, strategy: "single", servers: [{ server_id: "srv-jp-01", server_name: "东京-02", listen_port: 20002 }] },
      ],
      created_at: NOW - 6 * 86400,
      updated_at: NOW - 6 * 86400,
    },
    {
      id: "c2",
      name: "香港 → 大阪",
      template_id: "tpl-1",
      template_name: "港日两跳",
      target_host: "10.0.0.9",
      target_port: 8443,
      engine: "native",
      security: "tls",
      transport: "tcp",
      protocol: "tcp",
      enabled: false,
      entry_address: null,
      entry_server_id: null,
      entry_server_name: null,
      groups: [],
      created_at: NOW - 2 * 86400,
      updated_at: NOW - 2 * 86400,
    },
  ],
  quota: { used: 2, limit: 5 },
};

const FORWARD_USAGE = {
  totals: { bytes: 12.4 * GB, weighted: 9.2 * GB },
  days: TRAFFIC_7D.map((day) => ({
    day: day.date,
    bytes: day.downlink + day.uplink,
    weighted: day.weighted,
  })),
  by_forward: [
    { forward_id: "f1", name: "203.0.113.10:24123", user_id: "u-kenji", bytes: 8.2 * GB, weighted: 6.1 * GB },
    { forward_id: "f2", name: "203.0.113.11:25188", user_id: "u-kenji", bytes: 4.2 * GB, weighted: 3.1 * GB },
  ],
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page, options = {}) {
  const {
    empty = false,
    emptyNodes = false,
    noCurrent = false,
    noHistory = false,
    emptyForwards = false,
    emptyEvents = false,
  } = options;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: { id: "u-kenji", username: "kenji", role: "user", short_code: "d3adbeef01" },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.3", panel_name: "PierWave" });
    }
    if (p === "/api/v1/me/summary") {
      return json(route, meSummary({ empty, emptyNodes, noCurrent, noHistory }));
    }
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: empty ? TRAFFIC_7D.map((d) => ({ ...d, weighted: 0, downlink: 0, uplink: 0 })) : TRAFFIC_7D });
    }
    if (p === "/api/v1/me/forward-traffic") return json(route, FORWARD_USAGE);
    if (p === "/api/v1/me/events") {
      return json(route, emptyEvents ? { items: [] } : EVENTS);
    }
    if (p === "/api/v1/me/forwards") {
      return json(route, emptyForwards ? { items: [], quota: { used: 0, limit: 5 }, servers: FORWARDS.servers } : FORWARDS);
    }
    if (p === "/api/v1/me/chains") {
      return json(route, emptyForwards ? { items: [], quota: { used: 0, limit: 5 } } : CHAINS);
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { used: 0, limit: 5 } });
    }
    if (p === "/api/v1/sessions") return json(route, SESSIONS);
    if (p === "/api/v1/updates") {
      return json(route, {
        master: { current: "0.19.3", latest: null, update_available: false, release_url: null, released_at: null, checked_at: NOW, error: null },
        agents: { current_protocol: 1, min_supported: 1, versions: [] },
      });
    }
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* browser + metrics                                                   */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--disable-gpu"],
});

const report = {
  phase: PHASE,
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

async function newPage({ width = 1440, height = 1000, theme = "dark", options = {} } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(({ theme }) => {
    localStorage.setItem("pierwave.theme", theme);
    localStorage.setItem("pierwave.locale", "zh-CN");
  }, { theme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await mockApi(page, options);
  return { context, page, errors };
}

async function settle(page, selector) {
  await page.waitForSelector(selector, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
}

async function shot(page, file, { fullPage = false } = {}) {
  await page.screenshot({ path: path.join(OUT, file), fullPage, animations: "disabled" });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file), animations: "disabled" });
  report.screenshots.push(file);
}

const VISIBLE_TEXT = () => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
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

const TITLE_TEXT = () =>
  [...document.querySelectorAll("[title]")]
    .map((element) => element.getAttribute("title") ?? "")
    .join(" | ");

async function pageCopy(page) {
  return page.evaluate(
    ({ visible, titles }) => {
      const fn = new Function(`return (${visible})();`);
      const tn = new Function(`return (${titles})();`);
      return `${fn()} | ${tn()}`.replace(/\s+/g, " ").trim();
    },
    { visible: VISIBLE_TEXT.toString(), titles: TITLE_TEXT.toString() },
  );
}

async function layoutMetrics(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const style = (element) => (element ? getComputedStyle(element) : null);
    const plan = document.querySelector('[data-slot="me-plan-card"]');
    const statsRoot = document.querySelector('[data-slot="me-plan-stats"]');
    const stats = [...document.querySelectorAll('[data-slot="me-plan-stat"]')];
    const numberValues = [...document.querySelectorAll('[data-slot="me-number-value"]')];
    const numberUnits = [...document.querySelectorAll('[data-slot="me-number-unit"]')];
    const subscription = document.querySelector('[data-slot="me-subscription-card"]');
    const format = document.querySelector('[data-slot="me-subscription-format"]');
    const address = document.querySelector('[data-slot="me-subscription-address"]');
    const copy = document.querySelector('[data-slot="me-subscription-copy"]');
    const qr = document.querySelector('[data-slot="me-subscription-qr"]');
    const nodesGrid = document.querySelector('[data-slot="me-nodes-grid"]');
    const tiles = [...document.querySelectorAll('[data-slot="me-node-tile"]')];
    const loginCard = document.querySelector('[data-slot="me-login-devices-card"]');
    const loginHeader = loginCard?.querySelector('[data-slot="card-header"]');
    const loginTitle = loginCard?.querySelector('[data-slot="card-title"]');
    const revokeOthers = document.querySelector('[data-slot="me-revoke-others"]');
    const loginList = loginCard?.querySelector("ul");
    const main = document.getElementById("main-content");
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      plan: rect(plan),
      statsRoot: statsRoot
        ? {
            ...rect(statsRoot),
            columns: getComputedStyle(statsRoot).gridTemplateColumns.split(" ").filter(Boolean),
          }
        : null,
      stats: stats.map((element) => ({
        ...rect(element),
        label: element.querySelector('[data-slot="me-plan-stat-label"]')?.textContent?.trim() ?? "",
        borderLeft: getComputedStyle(element).borderLeftWidth,
        borderTop: getComputedStyle(element).borderTopWidth,
      })),
      numbers: numberValues.slice(0, 8).map((element) => {
        const computed = getComputedStyle(element);
        return {
          text: element.textContent?.trim() ?? "",
          fontSize: computed.fontSize,
          fontWeight: computed.fontWeight,
          fontVariantNumeric: computed.fontVariantNumeric,
          color: computed.color,
        };
      }),
      units: numberUnits.slice(0, 8).map((element) => {
        const computed = getComputedStyle(element);
        return {
          text: element.textContent?.trim() ?? "",
          fontSize: computed.fontSize,
          color: computed.color,
        };
      }),
      subscription: {
        card: rect(subscription),
        format: rect(format),
        address: rect(address),
        copy: rect(copy),
        qr: rect(qr),
        addressOverflow:
          address === null
            ? null
            : {
                scrollWidth: address.scrollWidth,
                clientWidth: address.clientWidth,
                whiteSpace: getComputedStyle(address).whiteSpace,
                textOverflow: getComputedStyle(address).textOverflow,
              },
        copyBackground: style(copy)?.backgroundColor ?? null,
        copyColor: style(copy)?.color ?? null,
        copyClass: copy?.className ?? null,
      },
      nodes: {
        grid: rect(nodesGrid),
        columns: nodesGrid
          ? getComputedStyle(nodesGrid).gridTemplateColumns.split(" ").filter(Boolean)
          : [],
        tiles: tiles.map((tile) => ({
          ...rect(tile),
          text: tile.innerText.replace(/\s+/g, " ").trim(),
        })),
      },
      loginDevices: {
        card: rect(loginCard),
        header: rect(loginHeader),
        headerContentRight: loginHeader
          ? loginHeader.getBoundingClientRect().right -
            Number.parseFloat(getComputedStyle(loginHeader).paddingRight)
          : null,
        title: rect(loginTitle),
        button: rect(revokeOthers),
        list: rect(loginList),
      },
    };
  });
}

async function checkNoOverflow(page, label) {
  const metrics = await layoutMetrics(page);
  check(
    `${label}: 没有横向溢出（文档 ${metrics.documentScrollWidth} / 视口 ${metrics.viewport.width}）`,
    metrics.documentScrollWidth <= metrics.viewport.width + 1 &&
      metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
    JSON.stringify({
      documentScrollWidth: metrics.documentScrollWidth,
      viewport: metrics.viewport.width,
      mainScrollWidth: metrics.mainScrollWidth,
      mainClientWidth: metrics.mainClientWidth,
    }),
  );
  return metrics;
}

/* ------------------------------------------------------------------ */
/* scenarios                                                           */
/* ------------------------------------------------------------------ */

const REMOVED_COPY = {
  "/me": [
    { text: "这里只显示你自己的数据", note: "上一轮已删除的重复声明" },
  ],
  "/me/subscription": [
    { text: "这些节点来自你当前可用的套餐", note: "节点卡功能导语" },
    { text: "套餐生效后节点会自动出现在这里", note: "节点空态功能说明" },
    { text: "调整后这里的额度与状态会自动更新", note: "订阅卡功能说明" },
    { text: "复制、二维码与导入链接都会使用这个格式", note: "格式选择的功能说明（title）" },
  ],
  "/me/packages": [
    { text: "套餐过期后会归入这里", note: "历史区功能说明" },
    { text: "过期的套餐已归入下方历史", note: "当前套餐空态功能说明" },
    { text: "一切正常时这里不会出现记录", note: "事件空态功能说明" },
  ],
  "/me/forwards": [
    { text: "新建后，入口地址会显示在这里", note: "转发空态功能说明" },
    { text: "选择转发链模板并填写目标后，入口地址会显示在这里", note: "转发链空态功能说明" },
  ],
};

const KEPT_COPY = {
  "/me/subscription": ["不显示服务器地址", "修改套餐请联系管理员"],
  "/me/forwards": ["入口端口由系统自动分配", "关闭开关会暂停转发"],

};

async function runPageScenario({
  pathName,
  route,
  width,
  height = 1000,
  theme = "dark",
  options = {},
  copyList = [],
  label,
  fullPage = false,
}) {
  const { context, page, errors } = await newPage({ width, height, theme, options });
  const name = label ?? `${pathName.replaceAll("/", "-")}-${width}-${theme}`;
  try {
    await page.goto(`${BASE}${pathName}`, { waitUntil: "networkidle" });
    await settle(page, route);
    const metrics = await layoutMetrics(page);
    const copy = await pageCopy(page);
    report.metrics[name] = metrics;
    report.metrics[`${name}-copy`] = copy;
    await shot(page, `${name}.png`, { fullPage });
    if (copyList.length > 0) {
      for (const phrase of copyList) {
        const present = copy.includes(phrase);
        const removed = REMOVED_COPY[pathName]?.some((item) => item.text === phrase);
        check(
          `${name}: “${phrase}”${removed ? "已不在 DOM" : "仍在 DOM"}`,
          removed ? !present : present,
          String(present),
        );
      }
    }
    check(`${name}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    return { page, context, metrics, copy };
  } finally {
    await context.close();
  }
}

async function runViewportScenarios() {
  for (const width of [1440, 390]) {
    for (const theme of ["dark", "light"]) {
      const height = width === 390 ? 844 : 1000;
      await runPageScenario({
        pathName: "/me",
        route: '[data-slot="me-plan-card"]',
        width,
        height,
        theme,
        label: `overview-${width}-${theme}`,
      });
      await runPageScenario({
        pathName: "/me/subscription",
        route: '[data-slot="me-nodes-card"]',
        width,
        height,
        theme,
        label: `subscription-${width}-${theme}`,
      });
      await runPageScenario({
        pathName: "/me/packages",
        route: '[data-slot="me-packages-grid"]',
        width,
        height,
        theme,
        label: `packages-${width}-${theme}`,
      });
      await runPageScenario({
        pathName: "/me/forwards",
        route: '[data-slot="me-forwards-card"]',
        width,
        height,
        theme,
        label: `forwards-${width}-${theme}`,
      });
    }
  }
}

async function runCloseups() {
  // 套餐卡近景（390 两列 / 1440 三列）。
  for (const [width, theme, height] of [
    [390, "dark", 844],
    [390, "light", 844],
    [1440, "dark", 1000],
  ]) {
    const { context, page } = await newPage({ width, height, theme });
    try {
      await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-plan-card"]');
      await shotLocator(page.locator('[data-slot="me-plan-card"]'), `plan-card-${width}-${theme}.png`);
      await shotLocator(page.locator('[data-slot="me-traffic-card"]'), `traffic-card-${width}-${theme}.png`);
    } finally {
      await context.close();
    }
  }

  // 订阅卡近景（1440 单行 / 390 两行）与节点磁贴。
  for (const [width, theme, height] of [
    [1440, "dark", 1000],
    [390, "dark", 844],
  ]) {
    const { context, page } = await newPage({ width, height, theme });
    try {
      await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-nodes-card"]');
      await shotLocator(page.locator('[data-slot="me-subscription-card"]'), `subscription-card-${width}-${theme}.png`);
      await shotLocator(page.locator('[data-slot="me-nodes-card"]'), `nodes-card-${width}-${theme}.png`);
    } finally {
      await context.close();
    }
  }
}

async function runEmptyStates() {
  // 空态文案对照：订阅（无节点）、转发 / 转发链、套餐（无当前套餐 + 无事件）。
  const scenarios = [
    {
      pathName: "/me/subscription",
      route: '[data-slot="me-nodes-card"]',
      options: { empty: true },
      label: "empty-subscription-1440-dark",
    },
    {
      pathName: "/me/forwards",
      route: '[data-slot="me-forwards-card"]',
      options: { emptyForwards: true },
      label: "empty-forwards-1440-dark",
    },
    {
      pathName: "/me/packages",
      route: '[data-slot="me-packages-grid"]',
      options: { noCurrent: true, emptyEvents: true },
      label: "empty-packages-1440-dark",
    },
  ];
  for (const scenario of scenarios) {
    await runPageScenario({
      ...scenario,
      width: 1440,
      theme: "dark",
      copyList: REMOVED_COPY[scenario.pathName].map((item) => item.text),
    });
  }
}

async function runLayoutAssertions() {
  /* ---------------- overview ---------------- */
  for (const theme of ["dark", "light"]) {
    const { context, page } = await newPage({ width: 390, height: 844, theme });
    try {
      await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-plan-card"]');
      const metrics = await layoutMetrics(page);
      report.metrics[`check-overview-390-${theme}`] = metrics;

      check(
        `390/${theme}: 套餐卡指标是 2 列（${metrics.statsRoot?.columns.length} 列）`,
        metrics.statsRoot?.columns.length === 2,
        JSON.stringify(metrics.statsRoot?.columns),
      );
      const [first, second, third] = metrics.stats;
      check(
        `390/${theme}: 第三格横跨两列（宽 ${third?.width} = ${metrics.statsRoot?.width}）`,
        first !== undefined &&
          second !== undefined &&
          third !== undefined &&
          Math.abs(third.width - (metrics.statsRoot?.width ?? 0)) <= 1 &&
          Math.abs(first.width - second.width) <= 1,
        JSON.stringify({ first, second, third }),
      );
      check(
        `390/${theme}: 套餐卡数字 22px / 600 / tabular-nums`,
        metrics.numbers.length >= 4 &&
          metrics.numbers.slice(0, 4).every(
            (item) =>
              item.fontSize === "22px" &&
              Number(item.fontWeight) >= 600 &&
              /tabular-nums/.test(item.fontVariantNumeric),
          ),
        JSON.stringify(metrics.numbers.slice(0, 4)),
      );
      check(
        `390/${theme}: 数字单位 12px muted`,
        metrics.units.length >= 3 &&
          metrics.units.slice(0, 3).every((item) => item.fontSize === "12px"),
        JSON.stringify(metrics.units.slice(0, 3)),
      );
      await page.waitForSelector('[data-slot="me-revoke-others"]', { timeout: 5_000 });
      const login = (await layoutMetrics(page)).loginDevices;
      report.metrics[`check-login-devices-390-${theme}`] = login;
      check(
        `390/${theme}: 登录设备标题与「退出其他设备」同组且按钮贴内容右缘`,
        login.button !== null &&
          login.header !== null &&
          Math.abs(login.button.right - login.headerContentRight) <= 1 &&
          login.button.top < (login.list?.top ?? Infinity),
        JSON.stringify(login),
      );
      await checkNoOverflow(page, `390/${theme} overview`);
      await shotLocator(page.locator('[data-slot="me-plan-card"]'), `plan-card-390-${theme}.png`);
      await shotLocator(page.locator('[data-slot="me-login-devices-card"]'), `login-devices-390-${theme}.png`);
    } finally {
      await context.close();
    }
  }

  {
    const { context, page } = await newPage({ width: 1440, height: 1000, theme: "dark" });
    try {
      await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-plan-card"]');
      const metrics = await layoutMetrics(page);
      report.metrics["check-overview-1440-dark"] = metrics;
      check(
        `1440/dark: 套餐卡指标仍是 3 列`,
        metrics.statsRoot?.columns.length === 3,
        JSON.stringify(metrics.statsRoot?.columns),
      );
      await page.waitForSelector('[data-slot="me-revoke-others"]', { timeout: 5_000 });
      const login = (await layoutMetrics(page)).loginDevices;
      report.metrics["check-login-devices-1440-dark"] = login;
      check(
        `1440/dark: 登录设备标题与按钮顶部差 ≤1px`,
        login.title !== null &&
          login.button !== null &&
          Math.abs(login.title.top - login.button.top) <= 1,
        JSON.stringify(login),
      );
      check(
        `1440/dark: 退出其他设备贴卡片内容右缘`,
        login.button !== null &&
          login.header !== null &&
          Math.abs(login.button.right - login.headerContentRight) <= 1,
        JSON.stringify(login),
      );
      check(
        `1440/dark: 退出其他设备在会话列表上方`,
        login.button !== null &&
          login.list !== null &&
          login.button.top < login.list.top,
        JSON.stringify(login),
      );
      await shotLocator(page.locator('[data-slot="me-login-devices-card"]'), "login-devices-1440-dark.png");
      await checkNoOverflow(page, "1440/dark overview");
    } finally {
      await context.close();
    }
  }

  // 高度对比：读 before 报告。
  if (PHASE === "after") {
    const beforePath = path.join(HERE, "before", "report.json");
    if (existsSync(beforePath)) {
      const before = JSON.parse(readFileSync(beforePath, "utf8"));
      const beforeHeight =
        before.metrics["check-overview-390-dark"]?.plan?.height ??
        before.metrics["overview-390-dark"]?.plan?.height;
      const { context, page } = await newPage({ width: 390, height: 844, theme: "dark" });
      try {
        await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
        await settle(page, '[data-slot="me-plan-card"]');
        const afterHeight = (await layoutMetrics(page)).plan?.height;
        report.metrics.planHeight = { before: beforeHeight, after: afterHeight };
        check(
          `390: 套餐卡高度下降 ≥60px（${beforeHeight} → ${afterHeight}）`,
          typeof beforeHeight === "number" &&
            typeof afterHeight === "number" &&
            beforeHeight - afterHeight >= 60,
          JSON.stringify({ before: beforeHeight, after: afterHeight }),
        );
      } finally {
        await context.close();
      }
    }
  }

  /* ---------------- subscription ---------------- */
  {
    const { context, page } = await newPage({ width: 1440, height: 1000, theme: "dark" });
    try {
      await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-nodes-card"]');
      const metrics = await layoutMetrics(page);
      report.metrics["check-subscription-1440-dark"] = metrics;
      const { format, address, copy, qr } = metrics.subscription;
      const centers = [format, address, copy, qr].map((box) => (box.top + box.bottom) / 2);
      check(
        "1440: 格式 / 地址 / 复制 / 二维码在同一行",
        Math.max(...centers) - Math.min(...centers) <= 2,
        JSON.stringify(centers),
      );
      check(
        "1440: 地址过长时截断且不换行",
        metrics.subscription.addressOverflow?.scrollWidth >
          metrics.subscription.addressOverflow?.clientWidth &&
          metrics.subscription.addressOverflow?.whiteSpace === "nowrap" &&
          metrics.subscription.addressOverflow?.textOverflow === "ellipsis",
        JSON.stringify(metrics.subscription.addressOverflow),
      );
      check(
        "1440: 复制是 primary 实色按钮",
        /bg-primary/.test(metrics.subscription.copyClass ?? "") &&
          metrics.subscription.copyBackground !== "rgba(0, 0, 0, 0)",
        JSON.stringify({
          class: metrics.subscription.copyClass,
          background: metrics.subscription.copyBackground,
        }),
      );
      await checkNoOverflow(page, "1440 subscription");
      await shotLocator(page.locator('[data-slot="me-subscription-card"]'), "subscription-card-1440-dark.png");
    } finally {
      await context.close();
    }
  }

  {
    const { context, page } = await newPage({ width: 390, height: 844, theme: "dark" });
    try {
      await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-nodes-card"]');
      const metrics = await layoutMetrics(page);
      report.metrics["check-subscription-390-dark"] = metrics;
      const { format, address, copy, qr } = metrics.subscription;
      check(
        "390: 地址独占一行，操作在下一行",
        address.bottom <= format.top + 1 &&
          Math.abs(format.bottom - copy.bottom) <= 2 &&
          Math.abs(format.bottom - qr.bottom) <= 2,
        JSON.stringify({ address, format, copy, qr }),
      );
      await checkNoOverflow(page, "390 subscription");
      await shotLocator(page.locator('[data-slot="me-subscription-card"]'), "subscription-card-390-dark.png");
    } finally {
      await context.close();
    }
  }

  /* ---------------- nodes ---------------- */
  for (const [width, expected, theme, height] of [
    [1440, 3, "dark", 1000],
    [768, 2, "dark", 900],
    [390, 1, "dark", 844],
  ]) {
    const { context, page } = await newPage({ width, height, theme });
    try {
      await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
      await settle(page, '[data-slot="me-nodes-card"]');
      const metrics = await layoutMetrics(page);
      report.metrics[`check-nodes-${width}-${theme}`] = metrics.nodes;
      check(
        `${width}: 节点是 ${expected} 列磁贴网格（实测 ${metrics.nodes.columns.length} 列）`,
        metrics.nodes.columns.length === expected && metrics.nodes.tiles.length === NODES.length,
        JSON.stringify({ columns: metrics.nodes.columns, tiles: metrics.nodes.tiles.length }),
      );
      check(
        `${width}: 每枚磁贴含节点名 / 协议 / 服务器名`,
        metrics.nodes.tiles.every(
          (tile) => /香港|东京|大阪|新加坡|洛杉矶/.test(tile.text) && /vless|vmess|trojan|shadowsocks/i.test(tile.text) && /-0[123]/.test(tile.text),
        ),
        JSON.stringify(metrics.nodes.tiles.map((tile) => tile.text)),
      );
      await checkNoOverflow(page, `${width} nodes`);
      await shotLocator(page.locator('[data-slot="me-nodes-card"]'), `nodes-card-${width}-${theme}.png`);
    } finally {
      await context.close();
    }
  }
}

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

try {
  await runViewportScenarios();
  await runCloseups();
  if (PHASE === "before") {
    // before 只采基线：确认待删文案当前确实在 DOM 里。
    // 主数据下能直接看到的待删文案；空态里的文案在 after 的 empty 场景里验证。
    const BEFORE_VISIBLE = new Set([
      "这些节点来自你当前可用的套餐",
      "调整后这里的额度与状态会自动更新",
      "复制、二维码与导入链接都会使用这个格式",
      "套餐过期后会归入这里",
    ]);
    for (const [pathName, items] of Object.entries(REMOVED_COPY)) {
      const { context, page } = await newPage({
        width: 1440,
        height: 1000,
        theme: "dark",
        options: pathName === "/me/packages" ? { noHistory: true } : {},
      });
      try {
        await page.goto(`${BASE}${pathName}`, { waitUntil: "networkidle" });
        await page.waitForTimeout(900);
        const copy = await pageCopy(page);
        report.metrics[`copy-before-${pathName.replaceAll("/", "-")}`] = copy;
        for (const item of items) {
          if (!BEFORE_VISIBLE.has(item.text)) continue;
          check(
            `before ${pathName}: “${item.text}”在 DOM`,
            copy.includes(item.text),
            item.note,
          );
        }
      } finally {
        await context.close();
      }
    }
  } else {
    await runEmptyStates();
    await runLayoutAssertions();
    for (const [pathName, items] of Object.entries(REMOVED_COPY)) {
      const { context, page } = await newPage({
        width: 1440,
        height: 1000,
        theme: "dark",
        options: pathName === "/me/packages" ? { noHistory: true } : {},
      });
      try {
        await page.goto(`${BASE}${pathName}`, { waitUntil: "networkidle" });
        await page.waitForTimeout(900);
        const copy = await pageCopy(page);
        report.metrics[`copy-after-${pathName.replaceAll("/", "-")}`] = copy;
        for (const item of items) {
          check(
            `after ${pathName}: “${item.text}”不在 DOM`,
            !copy.includes(item.text),
            item.note,
          );
        }
        for (const phrase of KEPT_COPY[pathName] ?? []) {
          check(
            `after ${pathName}: 保留文案“${phrase}”仍在 DOM`,
            copy.includes(phrase),
            "",
          );
        }
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

const failures = report.checks.filter((item) => !item.ok);
writeFileSync(path.join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

if (failures.length > 0) {
  for (const item of failures) console.error(`FAIL ${item.name}: ${item.detail}`);
  process.exitCode = 1;
} else {
  console.log(`${PHASE}: all ${report.checks.length} checks passed`);
}
