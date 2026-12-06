#!/usr/bin/env node
/**
 * CPU 指标 + 可用率配色截图 / CPU meter and uptime-colour screenshots.
 *
 * 用法 / Usage:
 *   cd web && npm run build
 *   node web/scripts/shots-cpu-uptime.mjs
 *
 * 脚本自己复制一份 `web/dist` 快照并起静态服务器，mock `GET /api/v1/public/status`；
 * 不需要主控、数据库或真实 Agent。
 *
 * 覆盖 / Coverage:
 * - 6 张服务器卡：CPU 0 / 45 / 85 / 97 / 未知 / 离线；
 * - 24h 可用率大数字 90%（destructive），但某小时 100%：线条 / 面积 / 末端点
 *   保持中性，小时 tooltip 数字用前景色；dip 圆点仍是 destructive；
 * - 1440 / 390 × 亮 / 暗；
 * - 390 无横向溢出；CPU 条与内存条同左缘、同宽、同高。
 */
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
import { extname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
const OUT = resolve(WEB, "screenshots/cpu-uptime");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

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
const browser = await chromium.launch({
  headless: true,
  ...(existsSync(CHROME) ? { executablePath: CHROME } : {}),
});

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

/** 固定时间，保证 tooltip 的钟点与截图可复现。 */
const NOW = Math.floor(Date.parse("2026-12-05T12:00:00Z") / 1000);
const HOUR = 3_600;
const END = Math.floor(NOW / HOUR) * HOUR;
/** 这个小时是 100%，但 24h 平均值只有 90% —— 需求里的那张 tooltip。 */
const FULL_HOUR_INDEX = 10;
/** 一个真正低迷的小时，用于验证 dip 圆点仍然是 destructive。 */
const DIP_HOUR_INDEX = 3;

/**
 * 6 张卡的 CPU 状态：0 / 45 / 85 / 97 / 未知 / 离线（未知）。
 * 未知卡仍然带 load1，验证副行「1 分钟负载 …」照常显示。
 */
const CASES = [
  {
    id: "srv-cpu-0",
    name: "东京-空闲节点",
    country_code: "JP",
    cpu: 0,
    load: 0.12,
    online: true,
  },
  {
    id: "srv-cpu-45",
    name: "新加坡-正常节点",
    country_code: "SG",
    cpu: 45,
    load: 0.39,
    online: true,
  },
  {
    id: "srv-cpu-85",
    name: "法兰克福-告警节点",
    country_code: "DE",
    cpu: 85,
    load: 3.84,
    online: true,
  },
  {
    id: "srv-cpu-97",
    name: "洛杉矶-危险节点",
    country_code: "US",
    cpu: 97,
    load: 7.92,
    online: true,
  },
  {
    id: "srv-cpu-unknown",
    name: "圣何塞-未知节点",
    country_code: "US",
    cpu: null,
    load: 0.66,
    online: true,
  },
  {
    id: "srv-cpu-offline",
    name: "首尔-离线节点",
    country_code: "KR",
    cpu: null,
    load: 0.39,
    online: false,
  },
];

function buckets() {
  return Array.from({ length: 24 }, (_, index) => ({
    ts: END - (23 - index) * HOUR,
    online_ratio:
      index === FULL_HOUR_INDEX
        ? 1
        : index === DIP_HOUR_INDEX
          ? 0.55
          : 0.9,
  }));
}

function servers() {
  return CASES.map((item, index) => ({
    id: item.id,
    name: item.name,
    online: item.online,
    xray_running: item.online ? true : false,
    load1: item.load,
    cpu_percent: item.cpu,
    mem_used: 2_400_000_000 + index * 180_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000 + index * 420_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: item.online ? 864_000 + index * 3_600 : null,
    last_seen: item.online ? NOW - 12 : NOW - 3 * HOUR,
    net_rx_bps: item.online ? 320_000 + index * 24_000 : null,
    net_tx_bps: item.online ? 96_000 + index * 7_000 : null,
    net_rx_bytes: 8_400_000_000 + index * 90_000_000,
    net_tx_bytes: 2_100_000_000 + index * 22_000_000,
    latency_ms: item.online ? 34 + index : null,
    country_code: item.country_code,
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    // 24 小时平均值固定在 90%（大数字红色），桶里有一小时 100%。
    uptime_24h: 0.9,
    uptime_7d: 0.9,
    buckets_24h: buckets(),
    outage_minutes_24h: 144,
    first_seen_at: NOW - 86_400 * 90,
    inbound_count: 3,
    buckets_7d: Array.from({ length: 7 }, () => ({
      day: "2026-11-29",
      online_ratio: 0.99,
      samples: 1_440,
    })),
    group_name: "公开节点",
    billing_hidden: true,
  }));
}

function series() {
  return {
    window_secs: 3_600,
    step_secs: 300,
    t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
    rate_rx_bps: Array.from(
      { length: 12 },
      (_, index) => 10_800_000 + Math.sin(index) * 900_000,
    ),
    rate_tx_bps: Array.from(
      { length: 12 },
      (_, index) => 3_100_000 + Math.cos(index) * 280_000,
    ),
    latency_ms: Array.from({ length: 12 }, (_, index) =>
      Math.round(42 + Math.sin(index / 2) * 6),
    ),
  };
}

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: CASES.length,
    servers_online: CASES.filter((item) => item.online).length,
    nodes_total: CASES.length,
    traffic_today: 28.8 * 1024 ** 3,
    traffic_month: 151 * 1024 ** 3,
  },
  servers: servers(),
  series: series(),
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, PUBLIC_STATUS);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/** 复制一份 dist 快照：并行 rebuild 时不会拿到半截资源。 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-cpu-uptime-"));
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
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer(dist) {
  const prefix = dist.endsWith(sep) ? dist : `${dist}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const clean = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(dist, clean || "index.html");
    if (file !== dist && !file.startsWith(prefix)) {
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
        const body = await readFile(resolve(dist, "index.html"));
        response.writeHead(200, { "Content-Type": TYPES[".html"] });
        response.end(body);
      } catch {
        response.writeHead(404);
        response.end("not found");
      }
    }
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      done({ server, port: server.address().port });
    });
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  shots: [],
  checks: [],
  measurements: {},
  errors: [],
};

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: error.message });
    report.errors.push(`${name}: ${error.message}`);
  }
}

function near(a, b, tolerance = 1) {
  return Math.abs(a - b) <= tolerance;
}

async function captureClip(page, name, clip) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    clip,
    animations: "disabled",
  });
  report.shots.push({ name, file });
}

async function measure(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Number(box.left.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      };
    };
    const probe = (property, token) => {
      const element = document.createElement("span");
      element.style[property] = `var(${token})`;
      document.body.append(element);
      const computed = getComputedStyle(element)[property];
      element.remove();
      return computed;
    };

    const cards = [...document.querySelectorAll('[data-slot="server-cpu-meter"]')].map(
      (cpuMeter) => {
        const card = cpuMeter.closest('[data-slot="card"]');
        const meters = [...card.querySelectorAll('[data-slot="meter-bar"]')].map(
          (bar) => {
            const fill = bar.querySelector('[data-slot="meter-fill"]');
            return {
              label: bar
                .closest(".min-w-0")
                ?.querySelector('[data-slot="meter-label"]')?.textContent,
              rect: rect(bar),
              fillRect: rect(fill),
              fillColor: fill ? getComputedStyle(fill).backgroundColor : null,
              tone: fill?.getAttribute("data-meter-tone") ?? null,
              percent: Number(bar.getAttribute("data-meter-percent")),
            };
          },
        );
        const cpuBar =
          meters.find((meter) => meter.label === "CPU") ?? null;
        const memoryBar =
          meters.find((meter) => meter.label === "内存") ?? null;
        return {
          name: card.querySelector("h3")?.textContent?.trim() ?? null,
          text: card.textContent?.replace(/\s+/g, " ").trim() ?? "",
          cpuPercent: cpuMeter.getAttribute("data-cpu-percent"),
          cpuTone: cpuMeter.getAttribute("data-cpu-tone"),
          value: cpuMeter
            .querySelector('[data-slot="meter-value"]')
            ?.textContent?.replace(/\s+/g, "")
            .trim(),
          valueColor: cpuMeter.querySelector('[data-slot="meter-value"]')
            ? getComputedStyle(
                cpuMeter.querySelector('[data-slot="meter-value"]'),
              ).color
            : null,
          foot: cpuMeter
            .querySelector('[data-slot="meter-foot"]')
            ?.textContent?.trim(),
          hasBar: cpuBar !== null,
          spacer: cpuMeter.querySelector('[data-slot="meter-bar-spacer"]') !== null,
          cpuBar,
          memoryBar,
          cardRect: rect(card),
        };
      },
    );

    const hero = document.querySelector("[data-hero-card]");
    const uptimeColumn = document.querySelector(
      '[data-slot="hero-kpi-column"][data-kpi="uptime"]',
    );
    const uptimeValue = uptimeColumn?.querySelector('[data-slot="hero-kpi-value"]');
    const uptimeChart = uptimeColumn?.querySelector(
      '[data-slot="hero-sparkline"][data-kind="uptime"]',
    );
    const uptimeLine = uptimeChart?.querySelector(
      '[data-slot="hero-sparkline-line"]',
    );
    const uptimeGradient = uptimeChart?.querySelector("linearGradient");
    const uptimeEndDot = uptimeChart?.querySelector(
      '[data-slot="hero-sparkline-end-dot-core"]',
    );
    const dipDot = uptimeChart?.querySelector(
      '[data-slot="hero-sparkline-drop-dot"]',
    );
    const grid = document.querySelector('[data-slot="status-server-grid"]');

    return {
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      theme: document.documentElement.classList.contains("dark")
        ? "dark"
        : "light",
      tokens: {
        primary: probe("backgroundColor", "--primary"),
        warning: probe("backgroundColor", "--warning"),
        destructive: probe("backgroundColor", "--destructive"),
        foreground: probe("color", "--foreground"),
        mutedForeground: probe("color", "--muted-foreground"),
      },
      cards,
      hero: rect(hero),
      grid: rect(grid),
      uptime: {
        valueText:
          uptimeValue?.textContent?.replace(/\s+/g, "").trim() ?? null,
        valueColor: uptimeValue ? getComputedStyle(uptimeValue).color : null,
        column: rect(uptimeColumn),
        chart: rect(uptimeChart),
        lineColor: uptimeLine ? getComputedStyle(uptimeLine).stroke : null,
        linePath: uptimeLine?.getAttribute("d") ?? null,
        areaClass: uptimeGradient?.getAttribute("class") ?? null,
        endDotColor: uptimeEndDot
          ? getComputedStyle(uptimeEndDot).backgroundColor
          : null,
        dipCount: uptimeChart?.querySelectorAll(
          '[data-slot="hero-sparkline-drop"]',
        ).length,
        dipColor: dipDot ? getComputedStyle(dipDot).backgroundColor : null,
      },
    };
  });
}

async function hoverFullHour(page) {
  const chart = page.locator(
    '[data-slot="hero-sparkline"][data-kind="uptime"]',
  );
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  assert.ok(box, "uptime sparkline has no box");
  const ratio = FULL_HOUR_INDEX / 23;
  await page.mouse.move(box.x + box.width * ratio, box.y + box.height / 2);
  await page.waitForSelector('[data-slot="hero-sparkline-tooltip"]', {
    timeout: 5_000,
  });
  await page.evaluate(() =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const tooltip = page.locator('[data-slot="hero-sparkline-tooltip"]');
  const reading = await tooltip.evaluate((element) => {
    const value = element.querySelector(
      '[data-slot="hero-sparkline-tooltip-value"]',
    );
    return {
      text: element.textContent?.replace(/\s+/g, " ").trim() ?? "",
      valueText: value?.textContent?.trim() ?? null,
      valueColor: value ? getComputedStyle(value).color : null,
      rect: (() => {
        const box = element.getBoundingClientRect();
        return {
          left: box.left,
          top: box.top,
          right: box.right,
          bottom: box.bottom,
          width: box.width,
          height: box.height,
        };
      })(),
    };
  });
  const columnBox = await page
    .locator('[data-slot="hero-kpi-column"][data-kpi="uptime"]')
    .boundingBox();
  assert.ok(columnBox, "uptime column has no box");
  const pad = 10;
  const left = Math.max(
    0,
    Math.min(columnBox.x, reading.rect.left) - pad,
  );
  const top = Math.max(
    0,
    Math.min(columnBox.y, reading.rect.top) - pad,
  );
  const right = Math.max(
    columnBox.x + columnBox.width,
    reading.rect.right,
  ) + pad;
  const bottom = Math.max(
    columnBox.y + columnBox.height,
    reading.rect.bottom,
  ) + pad;
  return {
    reading,
    clip: { x: left, y: top, width: right - left, height: bottom - top },
  };
}

function assertCpuCards(label, metrics) {
  const expected = [
    { name: "东京-空闲节点", percent: "0", tone: "ok", value: "0%", foot: "1 分钟负载 0.12", bar: true },
    { name: "新加坡-正常节点", percent: "45", tone: "ok", value: "45%", foot: "1 分钟负载 0.39", bar: true },
    { name: "法兰克福-告警节点", percent: "85", tone: "warn", value: "85%", foot: "1 分钟负载 3.84", bar: true },
    { name: "洛杉矶-危险节点", percent: "97", tone: "severe", value: "97%", foot: "1 分钟负载 7.92", bar: true },
    { name: "圣何塞-未知节点", percent: null, tone: null, value: "—", foot: "1 分钟负载 0.66", bar: false },
    { name: "首尔-离线节点", percent: null, tone: null, value: "—", foot: "1 分钟负载 0.39", bar: false },
  ];
  check(
    `${label}: six cards in fixture order`,
    metrics.cards.length === 6,
    `got ${metrics.cards.length}`,
  );
  metrics.cards.forEach((card, index) => {
    const want = expected[index];
    check(
      `${label}: ${want.name} CPU value`,
      card.name === want.name &&
        card.cpuPercent === want.percent &&
        card.cpuTone === want.tone &&
        card.value === want.value,
      JSON.stringify({
        name: card.name,
        percent: card.cpuPercent,
        tone: card.cpuTone,
        value: card.value,
      }),
    );
    check(
      `${label}: ${want.name} load foot`,
      card.foot === want.foot,
      `got ${card.foot}`,
    );
    check(
      `${label}: ${want.name} bar visibility`,
      card.hasBar === want.bar &&
        card.spacer === !want.bar &&
        (want.bar ? card.cpuBar !== null : card.cpuBar === null),
      JSON.stringify({
        hasBar: card.hasBar,
        spacer: card.spacer,
      }),
    );
    // 数值文字不跟着填充色变红 / 黄：已知读数走前景色，未知的 — 才是 muted。
    const wantValueColor = want.bar
      ? metrics.tokens.foreground
      : metrics.tokens.mutedForeground;
    check(
      `${label}: ${want.name} CPU value colour`,
      card.valueColor === wantValueColor,
      JSON.stringify({
        got: card.valueColor,
        want: wantValueColor,
      }),
    );
    check(
      `${label}: ${want.name} 卡内没有延迟`,
      !/延迟|Latency/i.test(card.text) && !/\b\d+\s*ms\b/i.test(card.text),
      card.text,
    );
    if (!want.bar) return;
    const bar = card.cpuBar;
    const wantFill =
      want.tone === "severe"
        ? metrics.tokens.destructive
        : want.tone === "warn"
          ? metrics.tokens.warning
          : metrics.tokens.primary;
    check(
      `${label}: ${want.name} bar length`,
      near(bar.percent, Number(want.percent), 0.01),
      `${bar.percent} vs ${want.percent}`,
    );
    check(
      `${label}: ${want.name} fill colour`,
      bar.fillColor === wantFill,
      JSON.stringify({ got: bar.fillColor, want: wantFill }),
    );
    // 0% 画 0 宽填充（不是不画条，也不是 —）。
    if (want.value === "0%") {
      check(
        `${label}: ${want.name} zero keeps a bar with no fill`,
        bar.fillRect !== null && bar.fillRect.width <= 1,
        JSON.stringify(bar.fillRect),
      );
    }
    // CPU 与内存同处 2×2 网格的同一行：顶端 / 宽度 / 高度一致
    //（左右两列，左缘本来就不同；对齐的是同一条水平基线与同宽）。
    check(
      `${label}: ${want.name} CPU bar aligns with memory`,
      card.memoryBar !== null &&
        near(bar.rect.top, card.memoryBar.rect.top, 1) &&
        near(bar.rect.width, card.memoryBar.rect.width, 1) &&
        near(bar.rect.height, 4, 0.5) &&
        near(card.memoryBar.rect.height, 4, 0.5),
      JSON.stringify({
        cpu: bar.rect,
        memory: card.memoryBar?.rect,
      }),
    );
  });
}

function assertUptime(label, metrics) {
  const uptime = metrics.uptime;
  check(
    `${label}: 24h average stays 90% in destructive`,
    uptime.valueText === "90%" &&
      uptime.valueColor === metrics.tokens.destructive,
    JSON.stringify({ text: uptime.valueText, color: uptime.valueColor }),
  );
  check(
    `${label}: uptime line is neutral primary`,
    uptime.lineColor === metrics.tokens.primary,
    JSON.stringify({
      got: uptime.lineColor,
      primary: metrics.tokens.primary,
      destructive: metrics.tokens.destructive,
    }),
  );
  check(
    `${label}: uptime area follows the neutral line`,
    uptime.areaClass?.includes("text-primary") === true,
    uptime.areaClass,
  );
  check(
    `${label}: uptime end dot is neutral`,
    uptime.endDotColor === metrics.tokens.primary,
    `got ${uptime.endDotColor}`,
  );
  check(
    `${label}: dip dot is still destructive`,
    uptime.dipCount === 1 &&
      uptime.dipColor === metrics.tokens.destructive,
    JSON.stringify({ dips: uptime.dipCount, color: uptime.dipColor }),
  );
  check(
    `${label}: no horizontal overflow`,
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${metrics.scrollWidth} > ${metrics.clientWidth}`,
  );
}

const distSnapshot = await snapshotDist();
const { server, port } = await startStaticServer(distSnapshot);
const BASE = `http://127.0.0.1:${port}`;

try {
  for (const theme of ["dark", "light"]) {
    for (const { width, height } of [
      { width: 1440, height: 1_000 },
      { width: 390, height: 844 },
    ]) {
      const label = `cpu-uptime-${width}-${theme}`;
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
        colorScheme: theme,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      const consoleErrors = [];
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
      });
      page.on("pageerror", (error) => consoleErrors.push(error.message));
      await page.addInitScript(
        ({ theme }) => {
          try {
            localStorage.setItem("pierwave.theme", theme);
            localStorage.setItem("pierwave.locale", "zh-CN");
          } catch {
            // ignore
          }
        },
        { theme },
      );
      await page.route("**/api/v1/**", (route) => handleApi(route));
      await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-hero-card]', { timeout: 30_000 });
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-slot="server-cpu-meter"]').length ===
          6,
        null,
        { timeout: 30_000 },
      );
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);

      const metrics = await measure(page);
      report.measurements[label] = metrics;
      assertCpuCards(label, metrics);
      assertUptime(label, metrics);
      check(
        `${label}: no console errors`,
        consoleErrors.length === 0,
        JSON.stringify(consoleErrors),
      );

      // 整页 + 服务器卡网格（CPU 六态）。
      const pageFile = `${label}-page.png`;
      await page.screenshot({
        path: resolve(OUT, pageFile),
        fullPage: true,
        animations: "disabled",
      });
      report.shots.push({ name: `${label}-page`, file: pageFile });

      const grid = page.locator('[data-slot="status-server-grid"]');
      const gridFile = `${label}-cards.png`;
      await grid.screenshot({
        path: resolve(OUT, gridFile),
        animations: "disabled",
      });
      report.shots.push({ name: `${label}-cards`, file: gridFile });

      // 90% 大数字 + 100% 小时的 tooltip 特写。
      const { reading, clip } = await hoverFullHour(page);
      check(
        `${label}: tooltip shows the 100% hour`,
        reading.valueText === "100%",
        reading.text,
      );
      check(
        `${label}: tooltip value is foreground, not red / yellow`,
        reading.valueColor === metrics.tokens.foreground,
        JSON.stringify({
          got: reading.valueColor,
          foreground: metrics.tokens.foreground,
          destructive: metrics.tokens.destructive,
        }),
      );
      check(
        `${label}: line stays neutral while the tooltip is open`,
        (await page
          .locator(
            '[data-slot="hero-sparkline"][data-kind="uptime"] [data-slot="hero-sparkline-line"]',
          )
          .evaluate((element) => getComputedStyle(element).stroke)) ===
          metrics.tokens.primary,
      );
      await captureClip(page, `${label}-uptime-tooltip`, clip);

      await context.close();
      console.log(
        `ok  ${label.padEnd(22)} ${metrics.scrollWidth}×${metrics.viewport.height}  cards=${metrics.cards.length}  tooltip=${reading.valueText}`,
      );
    }
  }
} finally {
  await browser.close();
  server.close();
  rmSync(distSnapshot, { recursive: true, force: true });
}

writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failures = report.checks.filter((item) => !item.ok);
console.log(
  `\n${report.shots.length} 张截图 / screenshots → ${relative(process.cwd(), OUT) || "."}`,
);
console.log(`${report.checks.length - failures.length}/${report.checks.length} checks passed`);
if (failures.length > 0) {
  console.error(`\n${failures.length} 个检查失败 / failed checks:`);
  for (const failure of failures) console.error(`- ${failure.name}: ${failure.detail}`);
  process.exitCode = 1;
}
