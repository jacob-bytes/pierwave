// 详情页运行环境的即时提示验收。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：node web/scripts/shots-runtime-tooltips.mjs
//
// 覆盖：
// - CPU 环副行「1 分钟负载 0.43」悬停展开即时 Tooltip，文案精确匹配；
// - CPU 环 aria-label 写「CPU 使用率 23%」；
// - 「发行版 / 虚拟化 / 架构」值单行截断，悬停显示完整值；
// - 键盘 Tab 能聚焦三行值，Tooltip 随焦点打开，焦点环可见；
// - 空值 `—` 不弹浮层、不写原生 title、不可聚焦；
// - 浮层 portal 到 body，390 下仍完整落在视口内，不被卡片 overflow-hidden 裁切；
// - 浮层 12px、popover 底色 + 边框，复用 ui/tooltip；
// - 不再出现原生 title 双提示（内存 / 硬盘副行的 title 是既有行为，保留）；
// - 运行环境卡底部不再有重复的「延迟趋势 / xx ms」；Xray / 入站间距不塌；
// - 1440 / 390 × 亮 / 暗，页面无横向溢出。
//
// 截图落在 `web/screenshots/runtime-tooltips/`，断言报告在 `report.json`。
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/runtime-tooltips");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 的依赖里；与其它截图脚本相同的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(WEB, "..", ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        resolve(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      return await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

const { chromium } = await loadPlaywright();

const TYPES = {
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

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;

const LONG_OS =
  "Debian GNU/Linux 13 (trixie) with Linux kernel 6.12.9-amd64-longversion-backports";
const LONG_VIRT = "KVM (QEMU virtual machine, nested virtualization enabled)";
const LONG_ARCH = "x86_64 (AMD EPYC 7B13, 8 vCPU, AES-NI / AVX-512)";

function buildServer({ id = "srv-runtime", virt = LONG_VIRT, arch = LONG_ARCH } = {}) {
  return {
    id,
    name: "东京-01",
    online: true,
    xray_running: true,
    load1: 0.43,
    cpu_percent: 23,
    mem_used: 3_200_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000,
    last_seen: NOW - 12,
    net_rx_bps: 320_000,
    net_tx_bps: 96_000,
    net_rx_bytes: 8_400_000_000,
    net_tx_bytes: 2_100_000_000,
    latency_ms: 28,
    country_code: "JP",
    os_name: LONG_OS,
    os_version: null,
    virt,
    arch,
    uptime_24h: 0.998,
    uptime_7d: 0.994,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: NOW - (23 - hour) * HOUR,
      online_ratio: 0.99,
    })),
    outage_minutes_24h: 0,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    group_name: "测试分组",
    billing_hidden: true,
    buckets_7d: [
      { day: "2026-12-01", online_ratio: 0.9813, samples: 288 },
      { day: "2026-12-02", online_ratio: 1, samples: 288 },
      { day: "2026-12-03", online_ratio: 0.94, samples: 288 },
      { day: "2026-12-04", online_ratio: 0.89, samples: 288 },
      { day: "2026-12-05", online_ratio: 1, samples: 288 },
      { day: "2026-12-06", online_ratio: 0.96, samples: 288 },
      { day: "2026-12-07", online_ratio: 0.99, samples: 288 },
    ],
  };
}

const SCENARIOS = {
  long: { server: buildServer(), path: "/status/srv-runtime" },
  // 旧 Agent：virt 为空串、arch 只有空白，都应显示 — 且不弹浮层。
  empty: {
    server: buildServer({ id: "srv-runtime", virt: "", arch: "   " }),
    path: "/status/srv-runtime",
  },
};

let scenario = SCENARIOS.long;

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function publicStatusBody(server) {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: true,
    summary: {
      servers_total: 1,
      servers_online: 1,
      nodes_total: 3,
      traffic_today: 154 * 1024 ** 3,
      traffic_month: 714 * 1024 ** 3,
    },
    servers: [server],
    series: null,
  };
}

async function handleApi(route) {
  const url = new URL(route.request().url());
  // 详情页页头用公开 /health 取面板名（不再拉整份状态列表）。
  if (url.pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave Status" });
  }
  if (url.pathname === "/api/v1/public/status") {
    return json(route, publicStatusBody(scenario.server));
  }
  if (
    url.pathname ===
    `/api/v1/public/status/${encodeURIComponent(scenario.server.id)}`
  ) {
    return json(route, {
      server: scenario.server,
      series_24h: {
        ts: [NOW - 2 * HOUR, NOW - HOUR, NOW],
        latency_ms: [28, 28, 28],
        net_rx_bps: [310_000, 320_000, 320_000],
        net_tx_bps: [90_000, 96_000, 96_000],
        online_ratio: [1, 1, 1],
      },
    });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-runtime-tips-"));
    try {
      cpSync(BUILD_DIST, directory, { recursive: true });
      const html = readFileSync(resolve(directory, "index.html"), "utf8");
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((url) => url.startsWith("/assets/"))
        .map((url) => resolve(directory, url.slice(1)));
      if (assets.length > 0 && assets.every((file) => existsSync(file))) {
        return directory;
      }
    } catch {
      // build 正在写 dist；等下一轮再试。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer() {
  const prefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(prefix)) {
      response.writeHead(403);
      response.end("forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (info.isDirectory()) file = resolve(file, "index.html");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      try {
        const body = await readFile(resolve(DIST, "index.html"));
        response.writeHead(200, { "Content-Type": TYPES[".html"] });
        response.end(body);
      } catch {
        response.writeHead(404);
        response.end("not found");
      }
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  shots: [],
  checks: [],
  metrics: {},
  errors: [],
};

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true, detail: detail ?? null });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: `${error.message}` });
    report.errors.push(`${name}: ${error.message}`);
  }
}

async function openPage(browser, base, run) {
  const context = await browser.newContext({
    viewport: { width: run.width, height: run.height },
    deviceScaleFactor: 1,
    locale: run.locale,
    colorScheme: run.theme,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.addInitScript(
    ({ theme, locale }) => {
      try {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", locale);
      } catch {
        // ignore
      }
    },
    { theme: run.theme, locale: run.locale },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route));
  await page.goto(`${base}${scenario.path}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="detail-runtime"]', {
    timeout: 30_000,
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-ring="cpu"] [data-slot="detail-ring-foot"]')
        ?.textContent?.includes("0.43") ?? false,
    undefined,
    { timeout: 30_000 },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  return { page, context, consoleErrors };
}

async function capturePage(page, name, fullPage) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage,
  });
  report.shots.push({ name, file });
  return file;
}

/** 读运行环境卡的结构、行值、aria、footer 间距。 */
async function measureRuntime(page) {
  return page.evaluate(() => {
    const round = (value) => Number(value.toFixed(2));
    const card = document.querySelector('[data-slot="detail-runtime"]');
    if (!card) return { present: false };
    const cpu = card.querySelector('[data-ring="cpu"]');
    const cpuImg = cpu?.querySelector('[role="img"]');
    const cpuFoot = cpu?.querySelector('[data-slot="detail-ring-foot"]');
    const foot = card.querySelector('[data-slot="runtime-foot"]');
    const footStyle = foot ? getComputedStyle(foot) : null;
    const rows = [
      ...card.querySelectorAll('[data-slot="detail-system-value"]'),
    ].map((value) => {
      const style = getComputedStyle(value);
      return {
        field: value.getAttribute("data-system-field"),
        text: value.textContent?.trim() ?? "",
        title: value.getAttribute("title"),
        tabIndex: value.tabIndex,
        empty: value.getAttribute("data-system-value-empty"),
        cursor: style.cursor,
        textOverflow: style.textOverflow,
        whiteSpace: style.whiteSpace,
        overflow: style.overflow,
        fontSize: style.fontSize,
      };
    });
    return {
      present: true,
      cardText: card.innerText ?? "",
      cpuAria: cpuImg?.getAttribute("aria-label") ?? null,
      cpuFoot: {
        text: cpuFoot?.textContent?.trim() ?? null,
        title: cpuFoot?.getAttribute("title") ?? null,
        tabIndex: cpuFoot?.tabIndex ?? null,
        cursor: cpuFoot ? getComputedStyle(cpuFoot).cursor : null,
      },
      memoryFootTitle:
        card
          .querySelector('[data-ring="memory"] [data-slot="detail-ring-foot"]')
          ?.getAttribute("title") ?? null,
      rows,
      foot: foot
        ? {
            text: foot.textContent?.trim() ?? "",
            height: round(foot.getBoundingClientRect().height),
            marginTop: footStyle?.marginTop ?? null,
            paddingTop: footStyle?.paddingTop ?? null,
            borderTopWidth: footStyle?.borderTopWidth ?? null,
            xray: foot.querySelector('[data-slot="xray-status"]') !== null,
            inbound: /承载 \d+ 个入站|carr/.test(foot.textContent ?? ""),
          }
        : null,
      latencySlot: card.querySelector('[data-slot="runtime-latency"]') !== null,
      latencyText: /延迟趋势|Latency trend/.test(card.innerText ?? ""),
      msText: /\b\d+(?:\.\d+)?\s*ms\b/.test(card.innerText ?? ""),
    };
  });
}

/** 当前打开的 tooltip（Radix 关闭动画期间 data-state=closed，过滤掉）。 */
async function measureTooltip(page, expectedText) {
  return page.evaluate((expected) => {
    const round = (value) => Number(value.toFixed(2));
    const tips = [
      ...document.querySelectorAll('[data-slot="tooltip-content"]'),
    ].filter(
      (element) =>
        element.getAttribute("data-state") !== "closed" &&
        element.getBoundingClientRect().width > 0,
    );
    const match = (element) => {
      const text = element.textContent?.trim() ?? "";
      return expected === undefined || text === expected;
    };
    const element = tips.filter(match).at(-1);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      text: element.textContent?.trim() ?? "",
      rect: {
        left: round(rect.left),
        top: round(rect.top),
        right: round(rect.right),
        bottom: round(rect.bottom),
        width: round(rect.width),
        height: round(rect.height),
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      },
      fontSize: style.fontSize,
      background: style.backgroundColor,
      color: style.color,
      borderWidth: style.borderTopWidth,
      insideCard: element.closest('[data-slot="card"]') !== null,
      cardParent:
        element.closest('[data-slot="detail-runtime"]') !== null,
      portalParent: element.parentElement?.tagName ?? null,
      classes: element.className,
    };
  }, expectedText);
}

async function openByHover(page, selector, expectedText) {
  const trigger = page.locator(selector);
  await trigger.scrollIntoViewIfNeeded();
  await trigger.hover();
  await page.waitForFunction(
    (text) =>
      [...document.querySelectorAll('[data-slot="tooltip-content"]')].some(
        (element) =>
          element.getAttribute("data-state") !== "closed" &&
          element.getBoundingClientRect().width > 0 &&
          element.textContent?.trim() === text,
      ),
    expectedText,
    { timeout: 5_000 },
  );
  // 等浮层定位完成后读取 rect。
  await page.waitForTimeout(80);
  return trigger;
}

async function closeTooltips(page) {
  await page.mouse.move(1, 1);
  // 鼠标移开在部分场景下不会触发 pointerleave（浮层恰好盖住下一行），
  // 再显式派发一次 pointerout（React 的 pointerleave 合成入口）并让出焦点。
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    for (const trigger of document.querySelectorAll(
      '[data-slot="detail-ring-foot"], [data-slot="detail-system-value"]',
    )) {
      trigger.dispatchEvent(
        new PointerEvent("pointerout", {
          bubbles: true,
          pointerType: "mouse",
        }),
      );
    }
  });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
}

function inViewport(tooltip) {
  if (!tooltip) return false;
  const { rect, viewport } = tooltip;
  return (
    rect.left >= -0.5 &&
    rect.top >= -0.5 &&
    rect.right <= viewport.width + 0.5 &&
    rect.bottom <= viewport.height + 0.5
  );
}

function tooltipWithinWidth(tooltip) {
  if (!tooltip) return false;
  return (
    tooltip.rect.right <= tooltip.viewport.width + 0.5 &&
    tooltip.viewport.scrollWidth === tooltip.viewport.clientWidth
  );
}

const ALL_RUNS = [
  {
    width: 1440,
    height: 900,
    theme: "light",
    label: "1440-light",
    locale: "zh-CN",
    scenarioKey: "long",
  },
  {
    width: 1440,
    height: 900,
    theme: "dark",
    label: "1440-dark",
    locale: "zh-CN",
    scenarioKey: "long",
  },
  {
    width: 390,
    height: 844,
    theme: "light",
    label: "390-light",
    locale: "zh-CN",
    scenarioKey: "long",
  },
  {
    width: 390,
    height: 844,
    theme: "dark",
    label: "390-dark",
    locale: "zh-CN",
    scenarioKey: "long",
  },
  // 英文长句也要在 390 / 1440 的浮层里换行而不溢出。
  {
    width: 390,
    height: 844,
    theme: "light",
    label: "390-light-en",
    locale: "en",
    scenarioKey: "long",
  },
  {
    width: 1440,
    height: 900,
    theme: "dark",
    label: "1440-dark-empty",
    locale: "zh-CN",
    scenarioKey: "empty",
  },
  {
    width: 390,
    height: 844,
    theme: "light",
    label: "390-light-empty",
    locale: "zh-CN",
    scenarioKey: "empty",
  },
];

const RUNS = process.env.RUN_FILTER
  ? ALL_RUNS.filter((run) => run.label === process.env.RUN_FILTER)
  : ALL_RUNS;

let instance;
try {
  instance = await snapshotDist();
  DIST = instance;
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const { server, port } = await startStaticServer();
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--hide-scrollbars"],
});

for (const run of RUNS) {
  scenario = SCENARIOS[run.scenarioKey];
  const isEmpty = run.scenarioKey === "empty";
  const { page, context, consoleErrors } = await openPage(browser, base, run);
  const strings = run.locale === "en" ? en : zh;
  try {
    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      innerWidth: window.innerWidth,
    }));
    report.metrics[`layout-${run.label}`] = layout;
    check(
      `${run.label}: 页面没有横向溢出`,
      layout.scrollWidth === layout.clientWidth &&
        layout.clientWidth === run.width,
      `scrollWidth=${layout.scrollWidth} clientWidth=${layout.clientWidth}`,
    );

    const runtime = await measureRuntime(page);
    report.metrics[`runtime-${run.label}`] = runtime;
    check(`${run.label}: 运行环境卡存在`, runtime.present === true);
    check(
      `${run.label}: CPU 环 aria-label 含「CPU 使用率 23%」`,
      runtime.cpuAria === `${strings.publicStatus.server.cpuUsage} 23%`,
      `aria-label=${runtime.cpuAria}`,
    );
    check(
      `${run.label}: CPU 副行写 1 分钟负载 0.43`,
      runtime.cpuFoot.text ===
        strings.publicStatus.server.loadFoot.replace("{value}", "0.43"),
      `foot=${runtime.cpuFoot.text}`,
    );
    check(
      `${run.label}: CPU 副行可聚焦且是 help 光标`,
      runtime.cpuFoot.tabIndex === 0 && runtime.cpuFoot.cursor === "help",
      `tabIndex=${runtime.cpuFoot.tabIndex} cursor=${runtime.cpuFoot.cursor}`,
    );
    check(
      `${run.label}: CPU 副行没有原生 title（避免双提示）`,
      runtime.cpuFoot.title === null,
      `title=${runtime.cpuFoot.title}`,
    );
    // 内存 / 硬盘副行保留既有原生 title，这里只说明没有被误删。
    check(
      `${run.label}: 内存副行的原生 title 保持既有行为`,
      typeof runtime.memoryFootTitle === "string" &&
        runtime.memoryFootTitle.length > 0,
      `title=${runtime.memoryFootTitle}`,
    );

    check(
      `${run.label}: 三行系统信息齐全（发行版 / 虚拟化 / 架构）`,
      runtime.rows.map((row) => row.field).join(",") === "os,virt,arch",
      `fields=${runtime.rows.map((row) => row.field).join(",")}`,
    );
    check(
      `${run.label}: 三行值仍然单行截断`,
      runtime.rows.every(
        (row) =>
          row.whiteSpace === "nowrap" &&
          row.textOverflow === "ellipsis" &&
          row.overflow === "hidden",
      ),
      JSON.stringify(
        runtime.rows.map((row) => ({
          field: row.field,
          whiteSpace: row.whiteSpace,
          textOverflow: row.textOverflow,
          overflow: row.overflow,
        })),
      ),
    );

    check(
      `${run.label}: 运行环境卡不再出现「延迟趋势」或 ms 值`,
      runtime.latencyText === false &&
        runtime.msText === false &&
        runtime.latencySlot === false,
      `latencyText=${runtime.latencyText} ms=${runtime.msText} slot=${runtime.latencySlot}`,
    );
    check(
      `${run.label}: 底栏保留 Xray / 入站，间距不塌`,
      runtime.foot !== null &&
        runtime.foot.text.length > 0 &&
        runtime.foot.height > 0 &&
        runtime.foot.borderTopWidth === "1px" &&
        runtime.foot.paddingTop === "8px" &&
        runtime.foot.marginTop === "8px",
      JSON.stringify(runtime.foot),
    );

    await capturePage(page, `${isEmpty ? "empty" : "runtime"}-${run.label}`, true);

    if (!isEmpty) {
      // 1) CPU 负载 hover：即时 Tooltip + 精确文案 + 视口内。
      await openByHover(
        page,
        '[data-ring="cpu"] [data-slot="detail-ring-foot"]',
        strings.publicStatus.server.loadTooltip,
      );
      const loadTip = await measureTooltip(
        page,
        strings.publicStatus.server.loadTooltip,
      );
      report.metrics[`load-tooltip-${run.label}`] = loadTip;
      check(
        `${run.label}: 负载 Tooltip 文案精确`,
        loadTip?.text === strings.publicStatus.server.loadTooltip,
        `text=${loadTip?.text}`,
      );
      check(
        `${run.label}: 负载 Tooltip 完整落在视口内`,
        inViewport(loadTip),
        JSON.stringify(loadTip?.rect),
      );
      check(
        `${run.label}: 负载 Tooltip 的 12px / popover / 边框`,
        loadTip?.fontSize === "12px" &&
          loadTip.borderWidth === "1px" &&
          /text-popover-foreground/.test(loadTip.classes) &&
          /bg-popover/.test(loadTip.classes),
        `font=${loadTip?.fontSize} border=${loadTip?.borderWidth}`,
      );
      check(
        `${run.label}: 负载 Tooltip portal 到 body，不被卡片裁切`,
        loadTip?.cardParent === false && loadTip?.insideCard === false,
        `cardParent=${loadTip?.cardParent} insideCard=${loadTip?.insideCard} parent=${loadTip?.portalParent}`,
      );
      check(
        `${run.label}: 负载 Tooltip 打开时无横向溢出`,
        tooltipWithinWidth(loadTip),
        `right=${loadTip?.rect.right} width=${loadTip?.viewport.width} scroll=${loadTip?.viewport.scrollWidth}`,
      );
      await capturePage(page, `load-hover-${run.label}`, false);
      await closeTooltips(page);
      const afterLoad = await measureTooltip(page);
      check(
        `${run.label}: 移开后负载 Tooltip 关闭`,
        afterLoad === null,
        `tooltip=${afterLoad?.text}`,
      );

      // 2) 超长 Debian hover：完整值 + 390 视口内。
      await openByHover(
        page,
        '[data-slot="detail-system-value"][data-system-field="os"]',
        LONG_OS,
      );
      const osTip = await measureTooltip(page, LONG_OS);
      report.metrics[`os-tooltip-${run.label}`] = osTip;
      check(
        `${run.label}: 发行版 Tooltip 显示完整值`,
        osTip?.text === LONG_OS,
        `text=${osTip?.text}`,
      );
      check(
        `${run.label}: 发行版 Tooltip 完整落在视口内`,
        inViewport(osTip),
        JSON.stringify(osTip?.rect),
      );
      check(
        `${run.label}: 发行版 Tooltip 宽度不超过视口`,
        osTip !== null && osTip.rect.width <= run.width - 8,
        `width=${osTip?.rect.width} viewport=${run.width}`,
      );
      check(
        `${run.label}: 发行版 Tooltip 打开时无横向溢出`,
        tooltipWithinWidth(osTip),
        `right=${osTip?.rect.right} scroll=${osTip?.viewport.scrollWidth}`,
      );
      check(
        `${run.label}: 发行版 Tooltip portal 到 body`,
        osTip?.cardParent === false && osTip?.insideCard === false,
        `cardParent=${osTip?.cardParent} insideCard=${osTip?.insideCard} parent=${osTip?.portalParent}`,
      );
      check(
        `${run.label}: 行值没有原生 title（避免双提示）`,
        runtime.rows.every((row) => row.title === null),
        JSON.stringify(runtime.rows.map((row) => row.title)),
      );
      await capturePage(page, `os-hover-${run.label}`, false);
      await closeTooltips(page);

      // 虚拟化 / 架构与发行版同一套行为：完整值、视口内、无横向溢出。
      for (const [field, expected] of [
        ["virt", LONG_VIRT],
        ["arch", LONG_ARCH],
      ]) {
        await openByHover(
          page,
          `[data-slot="detail-system-value"][data-system-field="${field}"]`,
          expected,
        );
        const rowTip = await measureTooltip(page, expected);
        check(
          `${run.label}: ${field} Tooltip 显示完整值`,
          rowTip?.text === expected,
          `text=${rowTip?.text}`,
        );
        check(
          `${run.label}: ${field} Tooltip 完整落在视口内`,
          inViewport(rowTip),
          JSON.stringify(rowTip?.rect),
        );
        check(
          `${run.label}: ${field} Tooltip 打开时无横向溢出`,
          tooltipWithinWidth(rowTip),
          `right=${rowTip?.rect.right} scroll=${rowTip?.viewport.scrollWidth}`,
        );
        await closeTooltips(page);
      }

      // 3) 键盘聚焦：先把发行版滚进视口，再从前一个 tab 停靠点（CPU 副行）
      //    按 Tab 到它。只走相邻焦点，避免浏览器把远处元素滚入视口时
      //    Radix 的 close-on-scroll 把刚打开的浮层关掉（真实键盘操作也是
      //    在可见区域内 Tab）。
      const osSelector =
        '[data-slot="detail-system-value"][data-system-field="os"]';
      await page.locator(osSelector).scrollIntoViewIfNeeded();
      await page
        .locator('[data-ring="cpu"] [data-slot="detail-ring-foot"]')
        .focus();
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        (text) =>
          [...document.querySelectorAll('[data-slot="tooltip-content"]')].some(
            (element) =>
              element.getAttribute("data-state") !== "closed" &&
              element.getBoundingClientRect().width > 0 &&
              element.textContent?.trim() === text,
          ),
        LONG_OS,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(80);
      const focus = await page.evaluate(() => {
        const element = document.querySelector(
          '[data-slot="detail-system-value"][data-system-field="os"]',
        );
        const style = element ? getComputedStyle(element) : null;
        return {
          focused: document.activeElement === element,
          focusVisible: element?.matches(":focus-visible") ?? false,
          outlineStyle: style?.outlineStyle ?? null,
          outlineWidth: style?.outlineWidth ?? null,
          outlineColor: style?.outlineColor ?? null,
        };
      });
      report.metrics[`keyboard-tabs-${run.label}`] = 1;
      report.metrics[`focus-${run.label}`] = focus;
      check(
        `${run.label}: 键盘 Tab 从 CPU 副行到达发行版行值`,
        focus.focused === true,
        JSON.stringify(focus),
      );
      check(
        `${run.label}: 键盘焦点在发行版行值上且 :focus-visible`,
        focus.focused === true && focus.focusVisible === true,
        JSON.stringify(focus),
      );
      check(
        `${run.label}: 聚焦时有可见焦点环（≥2px outline）`,
        focus.outlineStyle === "solid" &&
          Number.parseFloat(focus.outlineWidth ?? "0") >= 2,
        `outline=${focus.outlineStyle} ${focus.outlineWidth}`,
      );
      const focusTip = await measureTooltip(page, LONG_OS);
      check(
        `${run.label}: 键盘聚焦也打开完整值 Tooltip`,
        focusTip?.text === LONG_OS,
        `text=${focusTip?.text}`,
      );
      await capturePage(page, `keyboard-focus-${run.label}`, false);
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
    } else {
      // 空值：— 不弹浮层、不写 title、不可 Tab 聚焦。
      const virt = runtime.rows.find((row) => row.field === "virt");
      const arch = runtime.rows.find((row) => row.field === "arch");
      const os = runtime.rows.find((row) => row.field === "os");
      check(
        `${run.label}: 空虚拟化 / 空白架构显示 —`,
        virt?.text === "—" &&
          arch?.text === "—" &&
          virt.empty === "true" &&
          arch.empty === "true",
        `virt=${JSON.stringify(virt)} arch=${JSON.stringify(arch)}`,
      );
      check(
        `${run.label}: 空值不可聚焦、无原生 title、不是 help 光标`,
        virt !== undefined &&
          arch !== undefined &&
          virt.tabIndex === -1 &&
          arch.tabIndex === -1 &&
          virt.title === null &&
          arch.title === null &&
          virt.cursor !== "help" &&
          arch.cursor !== "help",
        JSON.stringify({ virt, arch }),
      );
      check(
        `${run.label}: 空值旁边的发行版仍有完整值`,
        os?.text === LONG_OS,
        `os=${os?.text}`,
      );
      for (const field of ["virt", "arch"]) {
        await page
          .locator(`[data-slot="detail-system-value"][data-system-field="${field}"]`)
          .hover();
        await page.waitForTimeout(250);
        const emptyTip = await measureTooltip(page);
        check(
          `${run.label}: 悬停空值 ${field} 不弹浮层`,
          emptyTip === null,
          `tooltip=${emptyTip?.text}`,
        );
      }
      // 发行版仍能正常弹完整值，说明不是整卡 Tooltip 失效。
      await openByHover(
        page,
        '[data-slot="detail-system-value"][data-system-field="os"]',
        LONG_OS,
      );
      const emptyOsTip = await measureTooltip(page, LONG_OS);
      check(
        `${run.label}: 空值场景下发行版仍弹完整值`,
        emptyOsTip?.text === LONG_OS,
        `text=${emptyOsTip?.text}`,
      );
      await capturePage(page, `empty-hover-${run.label}`, false);
      await closeTooltips(page);
    }

    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

await browser.close();
server.close();
rmSync(instance, { recursive: true, force: true });

writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failed = report.checks.filter((entry) => !entry.ok);
for (const entry of report.checks) {
  console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`);
  if (!entry.ok) console.log(`        ${entry.detail}`);
}
console.log(
  `\n${report.checks.length - failed.length}/${report.checks.length} checks passed`,
);
console.log(`screenshots → ${OUT}`);
process.exitCode = failed.length > 0 ? 1 : 0;
