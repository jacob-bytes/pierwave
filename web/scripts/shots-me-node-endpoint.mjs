// 节点连接端点（address:port）与「从我的节点选择」验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 节点磁贴新增等宽 `address:port`：正常节点、地址缺失 / 端口非法的「—」；
//   长地址单行省略、title 保留完整值，不撑破磁贴；
// - 1440 / 390、亮 / 暗：磁贴截图、页面与卡片无横向溢出；
// - 新建转发：选择器打开 → 选项带端点、脏数据禁用并注明原因 → 选中后回填
//   目标地址 / 端口 → 选「手动填写」清空字段且不弹回节点 → 手改地址后选择器
//   回到「手动填写」；
// - 新建转发链：同一选择器在 390 弹窗内同样回填、不溢出；
// - 无 console / page 错误。
//
// 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-node-endpoint.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-node-endpoint"),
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
const LONG_ADDRESS =
  "a-very-long-host-name-for-overflow-testing.subdomain.example.internal";

const NODES = [
  {
    id: "n-hk",
    name: "Hong Kong 01",
    tag: "hk",
    protocol: "vless",
    server_name: "hk-1",
    address: "hk.example.com",
    port: 443,
  },
  {
    id: "n-sg",
    name: "Singapore 02",
    tag: "sg",
    protocol: "trojan",
    server_name: "sg-1",
    address: "sg.example.com",
    port: 8443,
  },
  {
    id: "n-long",
    name: "Long host name that must truncate inside the picker",
    tag: "long",
    protocol: "vmess",
    server_name: "long-1",
    address: LONG_ADDRESS,
    port: 65000,
  },
  {
    id: "n-no-address",
    name: "Tokyo 03 · no address",
    tag: "tokyo",
    protocol: "vmess",
    server_name: "jp-1",
    // 地址缺失：磁贴显示「—」，选择器禁用并注明原因。
    address: "",
    port: 443,
  },
  {
    id: "n-bad-port",
    name: "Osaka 04 · bad port",
    tag: "osaka",
    protocol: "vless",
    server_name: "jp-2",
    address: "osaka.example.com",
    port: 0,
  },
];

const FORWARD_SERVERS = [
  { id: "srv-hk", name: "香港-01", online: true },
  { id: "srv-jp", name: "东京-01", online: true },
];

const CHAIN_TEMPLATES = [
  {
    id: "tpl-hk-jp",
    name: "香港 → 东京",
    engine: "native",
    security: "tls",
    transport: "none",
    protocol: "tcp",
    enabled: true,
    entry_port_start: 24000,
    entry_port_end: 24999,
    online_servers: 2,
    total_servers: 2,
    created_at: NOW,
    groups: [
      {
        seq: 0,
        strategy: "weighted",
        server_ids: ["srv-hk"],
        servers: [{ id: "srv-hk", name: "香港-01" }],
      },
      {
        seq: 1,
        strategy: "weighted",
        server_ids: ["srv-jp"],
        servers: [{ id: "srv-jp", name: "东京-01" }],
      },
    ],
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
      used_bytes: 24.7 * GB,
      quota_bytes: 50 * GB,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: 50 * GB,
      expires_at: NOW + 26 * 86400,
    },
    usage: {
      used_bytes: 24.7 * GB,
      remaining_bytes: 50 * GB - 24.7 * GB,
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
    packages: [],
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
        version: "0.19.5",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") return json(route, { days: [] });
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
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
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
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
      return json(route, {
        items: CHAIN_TEMPLATES,
        quota: { used: 0, limit: 1 },
      });
    }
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
const failures = [];

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail });
}

async function newPage({ width, height = 1000, theme = "dark" } = {}) {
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
  await mockApi(page);
  return { context, page, errors };
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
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

/** 磁贴读数：名字、端点、截断样式、磁贴右缘。 */
function readTiles(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-slot="me-node-tile"]')].map((tile) => {
      const endpoint = tile.querySelector('[data-slot="me-node-endpoint"]');
      const style = endpoint ? getComputedStyle(endpoint) : null;
      const rect = tile.getBoundingClientRect();
      const endpointRect = endpoint?.getBoundingClientRect() ?? null;
      return {
        name: tile.querySelector("span[title]")?.textContent?.trim() ?? "",
        endpoint: endpoint?.textContent?.trim() ?? null,
        title: endpoint?.getAttribute("title") ?? null,
        whiteSpace: style?.whiteSpace ?? null,
        textOverflow: style?.textOverflow ?? null,
        overflow: style?.overflow ?? null,
        truncated: endpoint ? endpoint.scrollWidth > endpoint.clientWidth + 1 : null,
        endpointRight: endpointRect ? Math.round(endpointRect.right) : null,
        tileRight: Math.round(rect.right),
        tileHeight: Math.round(rect.height),
      };
    }),
  );
}

function readLayout(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-slot="me-nodes-card"]');
    const grid = document.querySelector('[data-slot="me-nodes-grid"]');
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Math.round(box.left),
        right: Math.round(box.right),
        width: Math.round(box.width),
      };
    };
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      card: card
        ? { ...rect(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }
        : null,
      grid: rect(grid),
    };
  });
}

/** 对话框几何：自身、选择器触发器、所有子元素右缘。 */
function readDialog(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[data-slot="dialog-content"]');
    if (!dialog) return { missing: true };
    const rect = dialog.getBoundingClientRect();
    const trigger = dialog.querySelector('[data-slot="me-node-target"]');
    const triggerRect = trigger?.getBoundingClientRect() ?? null;
    const offenders = [];
    for (const element of dialog.querySelectorAll("*")) {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      if (box.right > rect.right + 0.5 || box.left < rect.left - 0.5) {
        offenders.push({
          tag: element.tagName.toLowerCase(),
          slot: element.getAttribute("data-slot"),
          right: Math.round(box.right),
        });
      }
    }
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      dialog: {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        scrollWidth: dialog.scrollWidth,
        clientWidth: dialog.clientWidth,
      },
      trigger: triggerRect
        ? {
            left: Math.round(triggerRect.left),
            right: Math.round(triggerRect.right),
            width: Math.round(triggerRect.width),
            scrollWidth: trigger.scrollWidth,
            clientWidth: trigger.clientWidth,
            text: trigger.textContent?.replace(/\s+/g, " ").trim() ?? "",
          }
        : null,
      offenders,
    };
  });
}

/** 下拉读数：内容几何、每个选项的端点 / 禁用原因。 */
async function readDropdown(page) {
  await page.waitForSelector('[role="option"]', { timeout: 10_000 });
  await page.waitForTimeout(250);
  return page.evaluate(() => {
    const content = document.querySelector('[data-slot="select-content"]');
    if (!content) return { missing: true };
    const rect = content.getBoundingClientRect();
    const round = (value) => Math.round(value * 100) / 100;
    const options = [...content.querySelectorAll('[role="option"]')].map(
      (option) => {
        const box = option.getBoundingClientRect();
        const endpoint = option.querySelector(
          '[data-slot="me-node-target-endpoint"]',
        );
        const reason = option.querySelector('[data-slot="me-node-target-reason"]');
        return {
          text: option.textContent?.replace(/\s+/g, " ").trim() ?? "",
          endpoint: endpoint?.textContent?.trim() ?? null,
          reason: reason?.textContent?.trim() ?? null,
          disabled:
            option.getAttribute("aria-disabled") === "true" ||
            option.hasAttribute("data-disabled"),
          left: round(box.left),
          right: round(box.right),
          scrollWidth: option.scrollWidth,
          clientWidth: option.clientWidth,
        };
      },
    );
    return {
      viewport: window.innerWidth,
      content: {
        left: round(rect.left),
        right: round(rect.right),
        width: round(rect.width),
        scrollWidth: content.scrollWidth,
        clientWidth: content.clientWidth,
      },
      options,
    };
  });
}

function readTargetFields(page, prefix) {
  return page.evaluate((prefix) => {
    const host = document.querySelector(`#${prefix}-target-host`);
    const port = document.querySelector(`#${prefix}-target-port`);
    return {
      host: host?.value ?? null,
      port: port?.value ?? null,
    };
  }, prefix);
}

function readTriggerText(page, id) {
  return page
    .locator(`#${id}`)
    .innerText()
    .then((text) => text.replace(/\s+/g, " ").trim());
}

async function openDialog(page, label) {
  const action = page.getByRole("button", { name: label }).first();
  await action.waitFor({ state: "visible", timeout: 10_000 });
  await action.scrollIntoViewIfNeeded();
  await action.click();
  await page.waitForSelector('[data-slot="dialog-content"]', {
    timeout: 10_000,
  });
  await settle(page);
}

/* ------------------------------------------------------------------ */
/* 场景 1：节点磁贴（1440 / 390 × 亮暗）                               */
/* ------------------------------------------------------------------ */

async function runTiles({ width, height, theme }) {
  const label = `tiles ${width}/${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });
  try {
    await page.goto(`${BASE}/me/subscription`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="me-node-tile"]', { timeout: 15_000 });
    await settle(page);

    const tiles = await readTiles(page);
    const layout = await readLayout(page);
    report.metrics[`${label}`] = { tiles, layout };
    const byName = Object.fromEntries(tiles.map((tile) => [tile.name, tile]));

    check(
      `${label}: 磁贴显示 address:port`,
      byName["Hong Kong 01"]?.endpoint === "hk.example.com:443" &&
        byName["Singapore 02"]?.endpoint === "sg.example.com:8443",
      JSON.stringify(tiles.map((tile) => [tile.name, tile.endpoint])),
    );
    check(
      `${label}: 地址缺失 / 端口非法显示「—」`,
      byName["Tokyo 03 · no address"]?.endpoint === "—" &&
        byName["Osaka 04 · bad port"]?.endpoint === "—",
      JSON.stringify(
        tiles
          .filter((tile) => tile.endpoint === "—")
          .map((tile) => tile.name),
      ),
    );
    const longTile = byName["Long host name that must truncate inside the picker"];
    check(
      `${label}: 长地址单行省略、title 完整`,
      longTile?.endpoint === `${LONG_ADDRESS}:65000` &&
        longTile?.title === `${LONG_ADDRESS}:65000` &&
        longTile?.whiteSpace === "nowrap" &&
        longTile?.textOverflow === "ellipsis" &&
        longTile?.overflow === "hidden" &&
        longTile?.truncated === true,
      JSON.stringify(longTile),
    );
    check(
      `${label}: 端点不越出磁贴`,
      tiles.every(
        (tile) =>
          tile.endpointRight === null ||
          tile.endpointRight <= tile.tileRight + 1,
      ),
      JSON.stringify(tiles.map((tile) => [tile.endpointRight, tile.tileRight])),
    );
    check(
      `${label}: 页面无横向溢出`,
      layout.documentScrollWidth <= layout.viewport + 1,
      JSON.stringify(layout),
    );
    check(
      `${label}: 节点卡内容不溢出`,
      layout.card !== null &&
        layout.card.scrollWidth <= layout.card.clientWidth + 1 &&
        layout.grid !== null &&
        layout.grid.right <= layout.card.right + 1,
      JSON.stringify(layout),
    );

    // 内容区是 main 自己的滚动容器；把视口撑到内容高度再截，390 也能看全卡片。
    const fullHeight = await page.evaluate(() => {
      const main = document.getElementById("main-content");
      if (!main) return window.innerHeight;
      return Math.ceil(main.getBoundingClientRect().top + main.scrollHeight + 8);
    });
    if (fullHeight > height) {
      await page.setViewportSize({ width, height: fullHeight });
      await page.waitForTimeout(200);
    }
    await shotPage(page, `tiles-${width}-${theme}.png`);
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
/* 场景 2：新建转发选择器（1440）                                      */
/* ------------------------------------------------------------------ */

async function runForwardPicker() {
  const label = "forward picker 1440/dark";
  const { context, page, errors } = await newPage({ width: 1440, height: 1000 });
  try {
    await page.goto(`${BASE}/me/forwards`, { waitUntil: "networkidle" });
    await openDialog(page, "新建转发");
    const closed = await readDialog(page);
    report.metrics[`${label}/closed`] = closed;
    check(
      `${label}: 选择器默认显示「手动填写」`,
      (await readTriggerText(page, "my-forward-target-node")) === "手动填写",
      await readTriggerText(page, "my-forward-target-node"),
    );
    check(
      `${label}: 选择器位于目标地址 / 端口上方`,
      await page.evaluate(() => {
        const picker = document.querySelector("#my-forward-target-node");
        const host = document.querySelector("#my-forward-target-host");
        const port = document.querySelector("#my-forward-target-port");
        if (!picker || !host || !port) return false;
        return (
          picker.getBoundingClientRect().bottom <=
          host.getBoundingClientRect().top + 1 &&
          host.getBoundingClientRect().bottom <=
          port.getBoundingClientRect().top + 1
        );
      }),
      "",
    );

    // 打开下拉：所有节点都列出，脏数据禁用并注明原因。
    await page.locator("#my-forward-target-node").click();
    const dropdown = await readDropdown(page);
    report.metrics[`${label}/open`] = dropdown;
    await shotPage(page, "forward-picker-open-1440-dark.png");
    check(
      `${label}: 下拉含「手动填写」与全部节点`,
      dropdown.options.length === NODES.length + 1 &&
        dropdown.options[0].text.includes("手动填写"),
      JSON.stringify(dropdown.options.map((option) => option.text)),
    );
    check(
      `${label}: 选项展示 address:port`,
      dropdown.options.some(
        (option) => option.endpoint === "hk.example.com:443",
      ) &&
        dropdown.options.some(
          (option) => option.endpoint === `${LONG_ADDRESS}:65000`,
        ),
      JSON.stringify(dropdown.options.map((option) => option.endpoint)),
    );
    const noAddress = dropdown.options.find((option) =>
      option.text.includes("no address"),
    );
    const badPort = dropdown.options.find((option) =>
      option.text.includes("bad port"),
    );
    check(
      `${label}: 地址缺失的节点禁用并注明原因`,
      noAddress?.disabled === true && noAddress?.reason === "地址缺失",
      JSON.stringify(noAddress),
    );
    check(
      `${label}: 端口非法的节点禁用并注明原因`,
      badPort?.disabled === true && badPort?.reason === "端口无效",
      JSON.stringify(badPort),
    );
    check(
      `${label}: 下拉不超出视口`,
      dropdown.content.right <= dropdown.viewport + 0.5 &&
        dropdown.options.every(
          (option) =>
            option.left >= dropdown.content.left - 0.5 &&
            option.right <= dropdown.content.right + 0.5 &&
            option.scrollWidth <= option.clientWidth + 1,
        ),
      JSON.stringify(dropdown),
    );

    // 选中可用节点 → 回填目标地址 / 端口。
    await page.getByRole("option", { name: /Hong Kong 01/ }).click();
    await page.waitForTimeout(250);
    let fields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 选中节点回填 target_host / target_port`,
      fields.host === "hk.example.com" && fields.port === "443",
      JSON.stringify(fields),
    );
    check(
      `${label}: 选中后触发器显示节点名`,
      (await readTriggerText(page, "my-forward-target-node")) ===
        "Hong Kong 01",
      await readTriggerText(page, "my-forward-target-node"),
    );
    await shotPage(page, "forward-picker-selected-1440-dark.png");

    // 选「手动填写」：目标字段必须清空，否则当前值仍等于香港节点，反推会
    // 立刻把选择器弹回「Hong Kong 01」，手动填写看起来没生效。
    await page.locator("#my-forward-target-node").click();
    await page.getByRole("option", { name: "手动填写" }).click();
    await page.waitForTimeout(250);
    fields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 手动填写清空目标地址 / 端口`,
      fields.host === "" && fields.port === "",
      JSON.stringify(fields),
    );
    check(
      `${label}: 手动填写后选择器不弹回节点`,
      (await readTriggerText(page, "my-forward-target-node")) === "手动填写",
      await readTriggerText(page, "my-forward-target-node"),
    );
    await shotPage(page, "forward-picker-manual-cleared-1440-dark.png");

    // 重新选中节点，继续验证「手改字段 → 回到手动填写」的既有路径。
    await page.locator("#my-forward-target-node").click();
    await page.getByRole("option", { name: /Hong Kong 01/ }).click();
    await page.waitForTimeout(250);
    fields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 重新选中节点后再次回填`,
      fields.host === "hk.example.com" && fields.port === "443",
      JSON.stringify(fields),
    );

    // 手改地址：仍可编辑，且选择器自动回到「手动填写」。
    await page.locator("#my-forward-target-host").fill("manual.example.com");
    await page.waitForTimeout(200);
    fields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 选中后仍可手改目标地址`,
      fields.host === "manual.example.com" && fields.port === "443",
      JSON.stringify(fields),
    );
    check(
      `${label}: 手改后选择器显示「手动填写」`,
      (await readTriggerText(page, "my-forward-target-node")) === "手动填写",
      await readTriggerText(page, "my-forward-target-node"),
    );
    await shotPage(page, "forward-picker-manual-after-edit-1440-dark.png");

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
/* 场景 3：390 选择器（转发 + 转发链）                                  */
/* ------------------------------------------------------------------ */

async function runMobilePickers() {
  const label = "pickers 390/dark";
  const { context, page, errors } = await newPage({ width: 390, height: 844 });
  try {
    await page.goto(`${BASE}/me/forwards`, { waitUntil: "networkidle" });

    // 新建转发：下拉在 390 视口内，选中后仍不溢出。
    await openDialog(page, "新建转发");
    await page.locator("#my-forward-target-node").click();
    const dropdown = await readDropdown(page);
    report.metrics[`${label}/forward-open`] = dropdown;
    await shotPage(page, "forward-picker-disabled-390-dark.png");
    check(
      `${label}: 390 下拉不超出视口`,
      dropdown.content.right <= dropdown.viewport + 0.5 &&
        dropdown.content.left >= 0 &&
        dropdown.content.scrollWidth <= dropdown.content.clientWidth + 1,
      JSON.stringify(dropdown.content),
    );
    check(
      `${label}: 390 禁用原因可见`,
      dropdown.options.some(
        (option) => option.disabled && option.reason === "地址缺失",
      ) &&
        dropdown.options.some(
          (option) => option.disabled && option.reason === "端口无效",
        ),
      JSON.stringify(dropdown.options.map((option) => [option.reason, option.disabled])),
    );
    await page.getByRole("option", { name: /Singapore 02/ }).click();
    await page.waitForTimeout(250);
    const forwardFields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 390 转发选中后回填`,
      forwardFields.host === "sg.example.com" && forwardFields.port === "8443",
      JSON.stringify(forwardFields),
    );
    const forwardDialog = await readDialog(page);
    report.metrics[`${label}/forward-selected`] = forwardDialog;
    check(
      `${label}: 390 转发弹窗无横向溢出`,
      forwardDialog.dialog?.scrollWidth <= forwardDialog.dialog?.clientWidth + 1 &&
        forwardDialog.trigger !== null &&
        forwardDialog.trigger.right <= forwardDialog.dialog.right + 0.5 &&
        forwardDialog.trigger.left >= forwardDialog.dialog.left - 0.5 &&
        forwardDialog.trigger.scrollWidth <= forwardDialog.trigger.clientWidth + 1 &&
        forwardDialog.offenders.length === 0 &&
        forwardDialog.documentScrollWidth <= forwardDialog.viewport + 1,
      JSON.stringify(forwardDialog),
    );
    await shotPage(page, "forward-picker-selected-390-dark.png");

    // 390 同样验证「手动填写」清空且不弹回节点。
    await page.locator("#my-forward-target-node").click();
    await page.getByRole("option", { name: "手动填写" }).click();
    await page.waitForTimeout(250);
    const clearedFields = await readTargetFields(page, "my-forward");
    check(
      `${label}: 390 手动填写清空目标地址 / 端口`,
      clearedFields.host === "" && clearedFields.port === "",
      JSON.stringify(clearedFields),
    );
    check(
      `${label}: 390 手动填写后选择器不弹回节点`,
      (await readTriggerText(page, "my-forward-target-node")) === "手动填写",
      await readTriggerText(page, "my-forward-target-node"),
    );
    await shotPage(page, "forward-picker-manual-cleared-390-dark.png");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));

    // 新建转发链：同一选择器回填，弹窗 + 选择器仍不溢出。
    await openDialog(page, "新建转发链");
    const chainClosed = await readDialog(page);
    report.metrics[`${label}/chain-closed`] = chainClosed;
    await page.locator("#my-chain-target-node").click();
    const chainDropdown = await readDropdown(page);
    report.metrics[`${label}/chain-open`] = chainDropdown;
    check(
      `${label}: 390 转发链下拉不超出视口`,
      chainDropdown.content.right <= chainDropdown.viewport + 0.5 &&
        chainDropdown.content.left >= 0 &&
        chainDropdown.content.scrollWidth <=
          chainDropdown.content.clientWidth + 1,
      JSON.stringify(chainDropdown.content),
    );
    await shotPage(page, "chain-picker-open-390-dark.png");
    await page.getByRole("option", { name: /Hong Kong 01/ }).click();
    await page.waitForTimeout(250);
    const chainFields = await readTargetFields(page, "my-chain");
    check(
      `${label}: 390 转发链选中后回填`,
      chainFields.host === "hk.example.com" && chainFields.port === "443",
      JSON.stringify(chainFields),
    );
    const chainDialog = await readDialog(page);
    report.metrics[`${label}/chain-selected`] = chainDialog;
    check(
      `${label}: 390 转发链弹窗无横向溢出`,
      chainDialog.dialog?.scrollWidth <= chainDialog.dialog?.clientWidth + 1 &&
        chainDialog.trigger !== null &&
        chainDialog.trigger.right <= chainDialog.dialog.right + 0.5 &&
        chainDialog.trigger.left >= chainDialog.dialog.left - 0.5 &&
        chainDialog.trigger.scrollWidth <= chainDialog.trigger.clientWidth + 1 &&
        chainDialog.offenders.length === 0 &&
        chainDialog.documentScrollWidth <= chainDialog.viewport + 1,
      JSON.stringify(chainDialog),
    );
    await shotPage(page, "chain-picker-selected-390-dark.png");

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
    await runTiles(scenario);
  }
  await runForwardPicker();
  await runMobilePickers();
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

writeFileSync(
  path.join(OUT, "README.md"),
  `# 节点连接端点与「从我的节点选择」验收

**中文**：\`/me/subscription\` 的节点磁贴与 \`/me/forwards\` 两个新建弹窗的端点 /
选择器截图与断言。

- \`tiles-{1440,390}-{dark,light}.png\`：整页（含订阅卡 + 节点磁贴）；
- \`nodes-{1440,390}-{dark,light}.png\`：节点磁贴特写；
- \`forward-picker-open-1440-dark.png\`：新建转发 → 选择器展开（含禁用项与原因）；
- \`forward-picker-selected-{1440,390}-dark.png\`：选中节点后回填目标地址 / 端口；
- \`forward-picker-manual-cleared-{1440,390}-dark.png\`：选中「手动填写」后目标字段
  清空，选择器保持「手动填写」而不是弹回刚选中的节点；
- \`forward-picker-manual-after-edit-1440-dark.png\`：手改地址后选择器回到「手动填写」；
- \`forward-picker-disabled-390-dark.png\`：390 下选择器展开，禁用项原因仍可见；
- \`chain-picker-open-390-dark.png\` / \`chain-picker-selected-390-dark.png\`：
  新建转发链的同一选择器。

断言（\`report.json\`）：磁贴用等宽 \`address:port\`（如 \`hk.example.com:443\`）；
地址为空或端口非法显示 \`—\`；长地址单行省略、\`title\` 保留完整端点且不越出磁贴；
1440 / 390、亮 / 暗均无横向溢出。选择器可留空手填；选中节点回填
\`target_host\` / \`target_port\` 后仍可手改，手改后选择器自动显示「手动填写」；
选择「手动填写」会清空目标字段，选择器不会因反推又弹回刚才的节点；
地址缺失 / 端口非法的节点禁用并分别注明「地址缺失」「端口无效」；
390 下选择器、输入框与弹窗均无横向溢出。

**English**: Screenshots and assertions for node endpoints on
\`/me/subscription\` and the picker in both self-service create dialogs.

- \`tiles-{1440,390}-{dark,light}.png\`: full page (subscription + node tiles);
- \`nodes-{1440,390}-{dark,light}.png\`: node tiles close-up;
- \`forward-picker-open-1440-dark.png\`: new-forward picker open, including
  disabled options and their reasons;
- \`forward-picker-selected-{1440,390}-dark.png\`: target host / port filled from
  a node;
- \`forward-picker-manual-cleared-{1440,390}-dark.png\`: choosing "Enter manually"
  clears both fields and the picker does not snap back to the node;
- \`forward-picker-manual-after-edit-1440-dark.png\`: hand-editing returns the
  picker to "Enter manually";
- \`forward-picker-disabled-390-dark.png\`: picker open at 390 with disabled
  reasons still visible;
- \`chain-picker-open-390-dark.png\` / \`chain-picker-selected-390-dark.png\`:
  the same picker in the new-chain dialog.

Checks in \`report.json\`: tiles show a monospace \`address:port\`
(\`hk.example.com:443\`); missing addresses or invalid ports show \`—\`; long
addresses truncate to one line with the full endpoint in \`title\` and never
cross the tile edge; no horizontal overflow at 1440 / 390 in either theme. The
picker may be left unset for manual entry; picking a node fills
\`target_host\` / \`target_port\`, the fields remain editable, and manual editing
returns the picker to "Enter manually". Choosing "Enter manually" clears both
fields, so the derived value cannot snap back to the node just picked. Nodes
with a missing address or invalid port are disabled with a visible reason. At 390 the picker, inputs and dialogs
have no horizontal overflow.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
