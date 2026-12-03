// 用户端「我的订阅」验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 常用客户端快捷选择（Clash Verge / mihomo、Shadowrocket、sing-box、v2rayN）
//   映射到现有订阅格式：clash / shadowrocket / singbox / v2ray；
// - deep link：clash://install-config、sing-box://import-remote-profile、
//   shadowrocket://add/sub://<base64>；不支持 deep link 的格式不显示按钮；
// - 二维码导出 PNG：Playwright download 事件，文件名带格式；
// - 节点磁贴：搜索（节点名 / 服务器名）、协议 chips（含数量）、排序
//   （名称 / 协议）、筛选计数、空结果与清除筛选；
// - 1440 / 390、亮 / 暗无横向溢出；390 下筛选 chips 换行。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-subscription.mjs`
//
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-subscription"),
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

const NODES = [
  {
    id: "n1",
    name: "Tokyo 02",
    tag: "tokyo",
    protocol: "vmess",
    server_name: "jp-1",
    address: "tokyo.example.com",
    port: 443,
  },
  {
    id: "n2",
    name: "Osaka 01",
    tag: "osaka",
    protocol: "vless",
    server_name: "jp-2",
    // 历史脏数据：地址空 / 端口 0，磁贴必须显示「—」。
    address: "",
    port: 0,
  },
  {
    id: "n3",
    name: "Hong Kong 01",
    tag: "hk",
    protocol: "vmess",
    server_name: "hk-1",
    address: "hk1.example.com",
    port: 443,
  },
  {
    id: "n4",
    name: "Singapore 01",
    tag: "sg",
    protocol: "trojan",
    server_name: "sg-1",
    address: "sg.example.com",
    port: 8443,
  },
  {
    id: "n5",
    name: "Hong Kong 02",
    tag: "hk",
    protocol: "vless",
    server_name: "hk-2",
    address: "hk2.example.com",
    port: 443,
  },
  {
    id: "n6",
    name: "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped",
    tag: "long",
    protocol: "hysteria2",
    server_name: "long-server-name.example.internal",
    address:
      "a-very-long-host-name-for-overflow-testing.subdomain.example.internal",
    port: 65000,
  },
];

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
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
          username: "kenji",
          role: "user",
          short_code: "d3adbeef01",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.4",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") {
      return json(route, { days: [] });
    }
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/updates") {
      return json(route, {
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
      });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 浏览器与断言                                                        */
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

async function newPage({ width = 1440, height = 1000, theme = "dark" } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    acceptDownloads: true,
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
  await mockApi(page);
  return { context, page, errors };
}

async function settle(page) {
  await page.waitForSelector('[data-slot="me-nodes-grid"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(300);
}

async function shotPage(page, file, { fullPage = false } = {}) {
  await page.screenshot({ path: path.join(OUT, file), fullPage });
  report.screenshots.push(file);
}

async function shotLocator(locator, file) {
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

function readAddress(page) {
  return page
    .locator('[data-slot="me-subscription-address"]')
    .innerText()
    .then((text) => text.trim());
}

function readDeepLink(page) {
  return page
    .locator('[data-slot="me-subscription-deeplink"]')
    .getAttribute("href");
}

async function readTokens(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-slot="me-node-tile"]')].map((tile) => {
      const endpoint = tile.querySelector('[data-slot="me-node-endpoint"]');
      const endpointStyle = endpoint ? getComputedStyle(endpoint) : null;
      return {
        name: tile.querySelector("span[title]")?.textContent?.trim() ?? "",
        protocol:
          tile.querySelector('[data-slot="badge"]')?.textContent?.trim() ?? "",
        endpoint: endpoint?.textContent?.trim() ?? null,
        endpointTitle: endpoint?.getAttribute("title") ?? null,
        endpointNowrap: endpointStyle?.whiteSpace ?? null,
        endpointOverflow: endpointStyle?.textOverflow ?? null,
        endpointTruncated: endpoint
          ? endpoint.scrollWidth > endpoint.clientWidth + 1
          : null,
        endpointRight: endpoint
          ? Math.round(endpoint.getBoundingClientRect().right)
          : null,
        tileRight: Math.round(tile.getBoundingClientRect().right),
        height: tile.getBoundingClientRect().height,
        width: tile.getBoundingClientRect().width,
      };
    }),
  );
}

async function readNodeView(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-slot="me-nodes-card"]');
    const grid = document.querySelector('[data-slot="me-nodes-grid"]');
    const chips = [
      ...document.querySelectorAll('[data-slot="me-nodes-protocol"]'),
    ];
    const count = document.querySelector('[data-slot="me-nodes-filter-count"]');
    const empty = card?.querySelector('[data-slot="empty-state"]');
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
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      card: card
        ? {
            ...rect(card),
            scrollWidth: card.scrollWidth,
            clientWidth: card.clientWidth,
          }
        : null,
      grid: grid
        ? {
            ...rect(grid),
            scrollWidth: grid.scrollWidth,
            clientWidth: grid.clientWidth,
            columns: getComputedStyle(grid).gridTemplateColumns,
          }
        : null,
      chips: chips.map((chip) => ({
        protocol: chip.getAttribute("data-protocol"),
        text: chip.textContent.replace(/\s+/g, " ").trim(),
        pressed: chip.getAttribute("aria-pressed"),
        ...rect(chip),
      })),
      countText: count?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      emptyText: empty?.textContent?.replace(/\s+/g, " ").trim() ?? null,
    };
  });
}

async function waitForTiles(page, count) {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[data-slot="me-node-tile"]').length ===
      expected,
    count,
    { timeout: 5_000 },
  );
}

/* ------------------------------------------------------------------ */
/* 场景：整页截图 + 无溢出                                             */
/* ------------------------------------------------------------------ */

async function runViewport({ width, height, theme }) {
  const label = `${width}/${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await settle(page);
    const view = await readNodeView(page);
    report.metrics[`${label}/layout`] = view;

    check(
      `${label}: 页面无横向溢出`,
      view.documentScrollWidth <= view.viewport + 1,
      JSON.stringify({
        documentScrollWidth: view.documentScrollWidth,
        viewport: view.viewport,
      }),
    );
    check(
      `${label}: 节点卡内容不溢出`,
      view.card !== null && view.card.scrollWidth <= view.card.clientWidth + 1,
      JSON.stringify(view.card),
    );
    check(
      `${label}: 磁贴全部落在卡片内`,
      view.card !== null &&
        view.grid !== null &&
        view.grid.right <= view.card.right + 1 &&
        view.grid.left >= view.card.left - 1,
      JSON.stringify({ grid: view.grid, card: view.card }),
    );
    check(
      `${label}: 默认按名称排序，6 个节点`,
      (await readTokens(page)).map((node) => node.name).join("|") ===
        [
          "Hong Kong 01",
          "Hong Kong 02",
          "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped",
          "Osaka 01",
          "Singapore 01",
          "Tokyo 02",
        ].join("|"),
      JSON.stringify((await readTokens(page)).map((node) => node.name)),
    );
    check(
      `${label}: 协议 chips = 全部 + 4 个协议，带数量`,
      view.chips.length === 5 &&
        view.chips[0].protocol === "all" &&
        view.chips[0].text.startsWith("全部") &&
        view.chips.map((chip) => chip.protocol).join(",") ===
          "all,hysteria2,trojan,vless,vmess" &&
        view.chips.every((chip) => /\d/.test(chip.text)),
      JSON.stringify(view.chips.map((chip) => chip.text)),
    );
    check(
      `${label}: 未筛选时显示总数`,
      view.countText === "共 6 个节点",
      String(view.countText),
    );

    // 磁贴连接端点：正常节点是等宽 address:port，脏数据显示「—」。
    const tokens = await readTokens(page);
    const byName = Object.fromEntries(tokens.map((node) => [node.name, node]));
    check(
      `${label}: 磁贴显示 address:port`,
      byName["Tokyo 02"]?.endpoint === "tokyo.example.com:443" &&
        byName["Hong Kong 01"]?.endpoint === "hk1.example.com:443" &&
        byName["Singapore 01"]?.endpoint === "sg.example.com:8443",
      JSON.stringify(tokens.map((node) => [node.name, node.endpoint])),
    );
    check(
      `${label}: 地址缺失 / 端口非法显示「—」`,
      byName["Osaka 01"]?.endpoint === "—" &&
        byName["Osaka 01"]?.endpointTitle === "—",
      JSON.stringify(byName["Osaka 01"]),
    );
    check(
      `${label}: 端点单行截断且 title 保留完整值`,
      byName[
        "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped"
      ]?.endpointNowrap === "nowrap" &&
        byName[
          "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped"
        ]?.endpointOverflow === "ellipsis" &&
        byName[
          "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped"
        ]?.endpointTitle ===
          "a-very-long-host-name-for-overflow-testing.subdomain.example.internal:65000" &&
        tokens.every(
          (node) =>
            node.endpointRight === null || node.endpointRight <= node.tileRight + 1,
        ),
      JSON.stringify(
        tokens.map((node) => [node.endpoint, node.endpointTitle, node.endpointTruncated]),
      ),
    );

    // 390：筛选区必须换行；1440：单行排布。
    const tops = new Set(view.chips.map((chip) => Math.round(chip.top)));
    if (width <= 390) {
      check(
        `${label}: 筛选 chips 在 390 下换行（${tops.size} 行）`,
        tops.size > 1,
        JSON.stringify([...tops]),
      );
      check(
        `${label}: 搜索/排序控件不超出卡片右边界`,
        view.card !== null &&
          view.chips.every((chip) => chip.right <= view.card.right + 1),
        JSON.stringify(view.card),
      );
    } else {
      check(
        `${label}: 宽屏筛选 chips 保持单行`,
        tops.size === 1,
        JSON.stringify([...tops]),
      );
    }

    // 内容区是 `main` 自己的滚动容器，`fullPage` 拿不到隐藏部分；
    // 把视口高度撑到内容高度再截，保证 390 也能看到完整订阅卡 + 节点卡。
    const fullHeight = await page.evaluate(() => {
      const main = document.getElementById("main-content");
      if (!main) return window.innerHeight;
      return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
    });
    if (fullHeight > height) {
      await page.setViewportSize({ width, height: fullHeight });
      await page.waitForTimeout(200);
    }
    await shotPage(page, `subscription-${width}-${theme}.png`);
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      `nodes-${width}-${theme}.png`,
    );
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景：客户端快捷 + deep link + 二维码下载                            */
/* ------------------------------------------------------------------ */

function decodeShadowrocket(href) {
  const prefix = "shadowrocket://add/sub://";
  if (!href?.startsWith(prefix)) return null;
  return Buffer.from(href.slice(prefix.length), "base64").toString("utf8");
}

function decodeQueryUrl(href) {
  try {
    return new URL(href).searchParams.get("url");
  } catch {
    return null;
  }
}

async function runImportFlow() {
  const label = "1440/dark/import";
  const { context, page, errors } = await newPage({ width: 1440, theme: "dark" });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await settle(page);
    const cleanAddress = await readAddress(page);

    // 默认 clash：Clash Verge chip 选中，链接干净，clash deep link。
    check(
      `${label}: 默认选中 Clash Verge，链接不带 target`,
      (await page
        .locator('[data-slot="me-subscription-client"][data-client="clashVerge"]')
        .getAttribute("aria-pressed")) === "true" &&
        !cleanAddress.includes("target="),
      cleanAddress,
    );
    check(
      `${label}: clash deep link 整段编码地址`,
      (await readDeepLink(page)) ===
        `clash://install-config?url=${encodeURIComponent(cleanAddress)}`,
      String(await readDeepLink(page)),
    );
    check(
      `${label}: deep link 旁说明「需要先安装客户端」`,
      (await page.locator('[data-slot="me-subscription-open"]').innerText())
        .replace(/\s+/g, " ")
        .includes("需要先安装客户端"),
      "",
    );

    // Shadowrocket：格式映射 + base64 deep link。
    await page.click('[data-slot="me-subscription-client"][data-client="shadowrocket"]');
    await page.waitForTimeout(150);
    const shadowAddress = await readAddress(page);
    const shadowHref = await readDeepLink(page);
    check(
      `${label}: Shadowrocket → target=shadowrocket`,
      shadowAddress === `${cleanAddress}?target=shadowrocket`,
      shadowAddress,
    );
    check(
      `${label}: shadowrocket deep link 是 base64 原始地址`,
      decodeShadowrocket(shadowHref) === shadowAddress,
      `${shadowHref} → ${decodeShadowrocket(shadowHref)}`,
    );
    check(
      `${label}: Shadowrocket chip 呈选中态`,
      (await page
        .locator('[data-slot="me-subscription-client"][data-client="shadowrocket"]')
        .getAttribute("aria-pressed")) === "true",
      "",
    );
    await shotLocator(
      page.locator('[data-slot="me-subscription-card"]'),
      "clients-1440-dark.png",
    );

    // sing-box：百分号编码 deep link。
    await page.click('[data-slot="me-subscription-client"][data-client="singbox"]');
    await page.waitForTimeout(150);
    const singboxAddress = await readAddress(page);
    const singboxHref = await readDeepLink(page);
    check(
      `${label}: sing-box → target=singbox`,
      singboxAddress === `${cleanAddress}?target=singbox`,
      singboxAddress,
    );
    check(
      `${label}: sing-box deep link 可还原地址`,
      singboxHref?.startsWith("sing-box://import-remote-profile?url=") &&
        decodeQueryUrl(singboxHref) === singboxAddress,
      `${singboxHref} → ${decodeQueryUrl(singboxHref)}`,
    );
    await shotLocator(
      page.locator('[data-slot="me-subscription-import"]'),
      "deeplink-1440-dark.png",
    );

    // v2rayN：格式存在但没有 deep link，按钮与安装提示都不渲染。
    await page.click('[data-slot="me-subscription-client"][data-client="v2rayn"]');
    await page.waitForTimeout(150);
    check(
      `${label}: v2rayN → target=v2ray`,
      (await readAddress(page)) === `${cleanAddress}?target=v2ray`,
      await readAddress(page),
    );
    check(
      `${label}: v2ray 无 deep link 时不显示按钮与提示`,
      (await page.locator('[data-slot="me-subscription-deeplink"]').count()) === 0 &&
        (await page.locator('[data-slot="me-subscription-open"]').count()) === 0,
      "",
    );

    // 二维码下载：格式回到 Shadowrocket，文件名带格式。
    await page.click('[data-slot="me-subscription-client"][data-client="shadowrocket"]');
    await page.waitForTimeout(150);
    await page.click('[data-slot="me-subscription-qr"]');
    await page.waitForSelector('[role="dialog"]', { timeout: 3_000 });
    await page.waitForTimeout(250);
    const dialogLayout = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return null;
      const box = (element) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      };
      return {
        ...box(dialog),
        scrollWidth: dialog.scrollWidth,
        clientWidth: dialog.clientWidth,
        footer: box(dialog.querySelector('[data-slot="dialog-footer"]')),
        code: box(dialog.querySelector("code")),
      };
    });
    check(
      `${label}: 二维码对话框内容不横向溢出`,
      dialogLayout !== null &&
        dialogLayout.scrollWidth <= dialogLayout.clientWidth + 1 &&
        (dialogLayout.footer?.right ?? Infinity) <=
          dialogLayout.right + 1 &&
        (dialogLayout.code?.right ?? Infinity) <= dialogLayout.right + 1,
      JSON.stringify(dialogLayout),
    );
    await shotLocator(
      page.locator('[role="dialog"]'),
      "qr-dialog-1440-dark.png",
    );
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 5_000 }),
      page.click('[data-slot="subscription-qr-download"]'),
    ]);
    const filename = download.suggestedFilename();
    check(
      `${label}: 二维码下载触发 Playwright download 事件`,
      filename === "subscription-kenji-shadowrocket.png",
      filename,
    );
    const failure = await download.failure();
    check(`${label}: 下载文件可正常生成`, failure === null, String(failure));
    const savedPath = await download.path();
    const savedBytes = savedPath ? (await stat(savedPath)).size : 0;
    check(
      `${label}: 下载的是非空 PNG（${savedBytes} 字节）`,
      savedBytes > 1_000,
      String(savedBytes),
    );
    await download.saveAs(path.join(OUT, "qr-download-shadowrocket.png"));
    report.screenshots.push("qr-download-shadowrocket.png");
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景：节点搜索 / 协议筛选 / 排序 / 空结果                            */
/* ------------------------------------------------------------------ */

async function runNodeFlow() {
  const label = "1440/dark/nodes";
  const { context, page, errors } = await newPage({ width: 1440, theme: "dark" });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await settle(page);
    const search = page.locator('[data-slot="me-nodes-search"]');

    // 搜索：按节点名。
    await search.fill("hong");
    await waitForTiles(page, 2);
    let view = await readNodeView(page);
    report.metrics[`${label}/search-name`] = view;
    check(
      `${label}: 搜索节点名命中 2 个`,
      (await readTokens(page)).map((node) => node.name).join("|") ===
        "Hong Kong 01|Hong Kong 02",
      JSON.stringify((await readTokens(page)).map((node) => node.name)),
    );
    check(
      `${label}: 筛选后计数为「显示 2 / 6」`,
      view.countText === "显示 2 / 6 个节点",
      String(view.countText),
    );
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      "nodes-search-1440-dark.png",
    );

    // 搜索：按连接地址（大小写不敏感）。
    await search.fill("HK1.EXAMPLE.COM");
    await waitForTiles(page, 1);
    check(
      `${label}: 搜索服务器地址命中 1 个`,
      (await readTokens(page)).map((node) => node.name).join("|") ===
        "Hong Kong 01",
      JSON.stringify((await readTokens(page)).map((node) => node.name)),
    );
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      "nodes-search-address-1440-dark.png",
    );

    // 搜索：按服务器名（大小写不敏感）+ 协议 chip 组合。
    await search.fill("HK-");
    await waitForTiles(page, 2);
    await page.click('[data-slot="me-nodes-protocol"][data-protocol="vless"]');
    await waitForTiles(page, 1);
    view = await readNodeView(page);
    report.metrics[`${label}/search-server+protocol`] = view;
    check(
      `${label}: 搜索服务器名 + vless 筛选剩 1 个`,
      (await readTokens(page)).map((node) => node.name).join("|") ===
        "Hong Kong 02",
      JSON.stringify((await readTokens(page)).map((node) => node.name)),
    );
    check(
      `${label}: 组合筛选计数为「显示 1 / 6」`,
      view.countText === "显示 1 / 6 个节点",
      String(view.countText),
    );
    check(
      `${label}: vless chip 呈选中态且带数量 2`,
      view.chips.find((chip) => chip.protocol === "vless")?.pressed === "true" &&
        view.chips.find((chip) => chip.protocol === "vless")?.text === "vless 2",
      JSON.stringify(view.chips.find((chip) => chip.protocol === "vless")),
    );

    // 排序：清掉搜索与协议筛选后切「协议」。
    await search.fill("");
    await page.click('[data-slot="me-nodes-protocol"][data-protocol="all"]');
    await waitForTiles(page, 6);
    await page.click('[data-slot="me-nodes-sort"]');
    await page.getByRole("option", { name: "协议" }).click();
    await page.waitForTimeout(200);
    view = await readNodeView(page);
    report.metrics[`${label}/sort-protocol`] = view;
    const tokens = await readTokens(page);
    check(
      `${label}: 按协议排序后协议分组有序`,
      tokens.map((node) => node.protocol).join("|") ===
        "hysteria2|trojan|vless|vless|vmess|vmess",
      JSON.stringify(tokens.map((node) => [node.name, node.protocol])),
    );
    check(
      `${label}: 协议组内按名称排序`,
      tokens.map((node) => node.name).join("|") ===
        [
          "Long node name that wraps onto a second line and must not push the server row outside the tile - this extra suffix forces a third line to be clamped",
          "Singapore 01",
          "Hong Kong 02",
          "Osaka 01",
          "Hong Kong 01",
          "Tokyo 02",
        ].join("|"),
      JSON.stringify(tokens.map((node) => node.name)),
    );
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      "nodes-filter-1440-dark.png",
    );

    // 空结果 + 清除筛选。
    await search.fill("zzz-not-found");
    await waitForTiles(page, 0);
    view = await readNodeView(page);
    report.metrics[`${label}/empty`] = view;
    check(
      `${label}: 空结果显示「没有匹配的节点」与清除按钮`,
      (view.emptyText ?? "").includes("没有匹配的节点") &&
        (await page.locator('[data-slot="me-nodes-clear"]').count()) === 1,
      String(view.emptyText),
    );
    check(
      `${label}: 空结果时计数为「显示 0 / 6」`,
      view.countText === "显示 0 / 6 个节点",
      String(view.countText),
    );
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      "nodes-empty-1440-dark.png",
    );
    await page.click('[data-slot="me-nodes-clear"]');
    await waitForTiles(page, 6);
    view = await readNodeView(page);
    check(
      `${label}: 清除筛选后恢复全部节点与总数`,
      view.countText === "共 6 个节点" &&
        view.chips.find((chip) => chip.protocol === "all")?.pressed === "true" &&
        view.chips
          .filter((chip) => chip.protocol !== "all")
          .every((chip) => chip.pressed === "false"),
      JSON.stringify({
        count: view.countText,
        chips: view.chips.map((chip) => [chip.protocol, chip.pressed]),
      }),
    );

    // 长名称两行截断：line-clamp-2 + overflow hidden，磁贴高度不随文本增长。
    // 上限从 110 调到 150：磁贴新增了 24px 的节点状态行（在线/离线 + 延迟 +
    // 24h 可用率），截断行为本身不变。
    const longTile = await page.evaluate(() => {
      const tile = [...document.querySelectorAll('[data-slot="me-node-tile"]')]
        .find((item) => (item.textContent ?? "").includes("Long node name"));
      const name = tile?.querySelector("span[title]");
      if (!tile || !name) return null;
      const style = getComputedStyle(name);
      return {
        lineClamp: style.webkitLineClamp,
        overflow: style.overflow,
        lineHeight: Number.parseFloat(style.lineHeight),
        height: name.getBoundingClientRect().height,
        tileHeight: tile.getBoundingClientRect().height,
      };
    });
    check(
      `${label}: 节点名两行截断（line-clamp-2）`,
      longTile?.lineClamp === "2" &&
        longTile.overflow === "hidden" &&
        longTile.height <= longTile.lineHeight * 2 + 1 &&
        longTile.tileHeight <= 150,
      JSON.stringify(longTile),
    );

    // 磁贴 hover 反馈：底色 / 边框至少有一项变化；tabIndex 保留键盘焦点。
    const firstTile = page.locator('[data-slot="me-node-tile"]').first();
    const hoverStyle = () =>
      firstTile.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          border: style.borderTopColor,
          tabIndex: element.getAttribute("tabindex"),
          className: element.className,
        };
      });
    const beforeHover = await hoverStyle();
    await firstTile.hover();
    await page.waitForTimeout(200);
    const afterHover = await hoverStyle();
    check(
      `${label}: 磁贴 hover 有视觉反馈且可聚焦`,
      (beforeHover.background !== afterHover.background ||
        beforeHover.border !== afterHover.border) &&
        afterHover.tabIndex === "0" &&
        afterHover.className.includes("focus-visible:outline-2"),
      JSON.stringify({ beforeHover, afterHover }),
    );
    check(
      `${label}: 无 console / page 错误`,
      errors.length === 0,
      errors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景：390 筛选换行 + 交互后仍无溢出                                  */
/* ------------------------------------------------------------------ */

async function runMobileFilters() {
  const label = "390/dark/filters";
  const { context, page, errors } = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
  });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await settle(page);
    await page.locator('[data-slot="me-nodes-search"]').fill("hong");
    await waitForTiles(page, 2);
    const view = await readNodeView(page);
    report.metrics[label] = view;
    const tops = new Set(view.chips.map((chip) => Math.round(chip.top)));
    check(
      `${label}: 搜索后筛选 chips 仍换行（${tops.size} 行）`,
      tops.size > 1,
      JSON.stringify([...tops]),
    );
    check(
      `${label}: 搜索后无横向溢出`,
      view.documentScrollWidth <= view.viewport + 1 &&
        view.card !== null &&
        view.card.scrollWidth <= view.card.clientWidth + 1 &&
        view.chips.every((chip) => chip.right <= view.card.right + 1),
      JSON.stringify({
        documentScrollWidth: view.documentScrollWidth,
        card: view.card,
      }),
    );
    await shotLocator(
      page.locator('[data-slot="me-nodes-card"]'),
      "nodes-search-390-dark.png",
    );
    await shotLocator(
      page.locator('[data-slot="me-subscription-card"]'),
      "clients-390-dark.png",
    );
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
  for (const scenario of [
    { width: 1440, height: 1000, theme: "dark" },
    { width: 1440, height: 1000, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runViewport(scenario);
  }
  await runImportFlow();
  await runNodeFlow();
  await runMobileFilters();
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
  `# 我的订阅：导入体验与节点磁贴验收

**中文**：\`/me/subscription\` 的订阅导入与节点筛选验收截图与断言。

- \`subscription-{1440,390}-{dark,light}.png\`：整页（订阅卡 + 节点卡）；
- \`clients-{1440,390}-dark.png\`：常用客户端快捷选择与 deep link 按钮；
- \`deeplink-1440-dark.png\`：sing-box deep link 特写；
- \`qr-dialog-1440-dark.png\`：二维码对话框（含「下载 PNG」）；
- \`qr-download-shadowrocket.png\`：实际导出的 Shadowrocket PNG（512×512）；
- \`nodes-{1440,390}-{dark,light}.png\`：节点磁贴默认态；
- \`nodes-search-*.png\` / \`nodes-filter-*.png\` / \`nodes-empty-*.png\`：
  搜索、协议筛选 + 排序、空结果。

断言（\`report.json\`）：常用客户端映射到 clash / shadowrocket / singbox /
v2ray 四个现有格式；clash 与 sing-box deep link 对整段地址做
\`encodeURIComponent\`，Shadowrocket 做标准 base64；v2ray 等无 scheme 的格式
不渲染按钮。二维码下载通过 Playwright download 事件验证，文件名带格式
（\`subscription-kenji-shadowrocket.png\`）。节点默认按名称排序；搜索节点名 /
服务器名（大小写不敏感）、协议 chips 带数量、名称 / 协议排序、筛选计数
（\`显示 2 / 6 个节点\`）、空结果「没有匹配的节点」与一键清除筛选全部通过。
1440 / 390、亮 / 暗均无横向溢出；390 下筛选 chips 换行。

**English**: Acceptance screenshots and assertions for \`/me/subscription\`.

- \`subscription-{1440,390}-{dark,light}.png\`: full page (subscription + nodes);
- \`clients-{1440,390}-dark.png\`: quick client selection and deep-link button;
- \`deeplink-1440-dark.png\`: sing-box deep-link close-up;
- \`qr-dialog-1440-dark.png\`: QR dialog with "Download PNG";
- \`qr-download-shadowrocket.png\`: the actual exported Shadowrocket PNG (512x512);
- \`nodes-{1440,390}-{dark,light}.png\`: node tiles at rest;
- \`nodes-search-*.png\` / \`nodes-filter-*.png\` / \`nodes-empty-*.png\`:
  search, protocol filter + sort, and empty result.

Checks in \`report.json\`: common clients map to the existing clash /
shadowrocket / singbox / v2ray formats; clash and sing-box deep links
percent-encode the whole URL while Shadowrocket uses standard base64; formats
without a scheme (v2ray) render no button. QR download is verified through the
Playwright download event and the filename carries the format
(\`subscription-kenji-shadowrocket.png\`). Node tiles sort by name by default;
search by node / server name (case-insensitive), protocol chips with counts,
name / protocol sorting, filtered counts (\`Showing 2 of 6\`), the "No matching
nodes" empty state and one-click clear all pass. No horizontal overflow at
1440 / 390 in either theme; the filter chips wrap at 390.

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
