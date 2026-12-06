#!/usr/bin/env node
/**
 * 公开状态卡 OS 角标 + 「卡内无延迟」截图 / OS badge acceptance.
 *
 * 前置 / Prerequisite:
 *   cd web && npm run build
 * 用法 / Usage:
 *   node web/scripts/shots-os-logo.mjs
 *
 * 脚本自己起静态服务器并 mock `GET /api/v1/public/status`，不需要主控 / 数据库。
 * 覆盖 / Coverage:
 * - Debian / Ubuntu / Alpine / Arch / CentOS / Windows / macOS / 未知（NixOS）；
 * - 1440 / 390 × 亮 / 暗，共 4 组场景；
 * - 每张卡副行只有 OS 角标 + `发行版 版本 · 虚拟化 · 架构`，不再有 `延迟 xx ms`；
 * - 角标 14×14、`aria-hidden="true"`、在发行版文本左侧、与文本垂直重叠；
 * - `data-os-brand` 与发行版映射一致；未知回退 `unknown`（TerminalIcon）；
 * - 390 不横向溢出；副行文本 `truncate` 优先（ellipsis / nowrap / hidden）。
 *
 * 截图落在 `web/screenshots/os-logo/`，断言报告在 `report.json`。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const DIST = resolve(WEB, "dist");
const OUT = resolve(WEB, "screenshots/os-logo");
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

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

const NOW = Math.floor(Date.parse("2026-12-06T12:00:00Z") / 1000);

/**
 * 8 种发行版，全部带 `latency_ms`：截图里仍不能出现卡内延迟。
 * `spec` 是副行应该显示的完整文本（发行版 版本 · 虚拟化 · 架构）。
 */
const CASES = [
  {
    key: "debian",
    name: "法兰克福-Debian",
    os_name: "Debian GNU/Linux",
    os_version: "12",
    virt: "kvm",
    arch: "x86_64",
    brand: "debian",
    spec: "Debian GNU/Linux 12 · kvm · x86_64",
  },
  {
    key: "ubuntu",
    name: "东京-Ubuntu",
    os_name: "Ubuntu",
    os_version: "22.04.3 LTS",
    virt: "kvm",
    arch: "x86_64",
    brand: "ubuntu",
    spec: "Ubuntu 22.04.3 LTS · kvm · x86_64",
  },
  {
    key: "alpine",
    name: "新加坡-Alpine",
    os_name: "Alpine Linux",
    os_version: "3.19",
    virt: "lxc",
    arch: "x86_64",
    brand: "alpine",
    spec: "Alpine Linux 3.19 · lxc · x86_64",
  },
  {
    key: "arch",
    name: "洛杉矶-Arch",
    os_name: "Arch Linux",
    os_version: null,
    virt: "kvm",
    arch: "x86_64",
    brand: "arch",
    spec: "Arch Linux · kvm · x86_64",
  },
  {
    key: "centos",
    name: "首尔-CentOS",
    os_name: "CentOS Linux",
    os_version: "7",
    virt: "kvm",
    arch: "x86_64",
    brand: "centos",
    spec: "CentOS Linux 7 · kvm · x86_64",
  },
  {
    key: "windows",
    name: "悉尼-Windows",
    os_name: "Microsoft Windows Server",
    os_version: "2022",
    virt: "kvm",
    arch: "x86_64",
    brand: "windows",
    spec: "Microsoft Windows Server 2022 · kvm · x86_64",
  },
  {
    key: "macos",
    name: "温哥华-macOS",
    os_name: "macOS",
    os_version: "14.5",
    virt: "none",
    arch: "aarch64",
    brand: "macos",
    spec: "macOS 14.5 · aarch64",
  },
  {
    key: "unknown",
    name: "未知系统节点",
    os_name: "NixOS",
    os_version: "24.05",
    virt: "kvm",
    arch: "aarch64",
    brand: "unknown",
    spec: "NixOS 24.05 · kvm · aarch64",
  },
];

function bucketList() {
  return Array.from({ length: 24 }, () => ({
    ts: NOW - 3_600,
    online_ratio: 0.99,
  }));
}

function servers() {
  return CASES.map((item, index) => ({
    id: `srv-os-${item.key}`,
    name: item.name,
    online: true,
    xray_running: true,
    load1: 0.4 + index * 0.1,
    cpu_percent: 24 + index * 4,
    mem_used: 2_400_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000 + index * 3_600,
    last_seen: NOW - 12,
    net_rx_bps: 320_000 + index * 24_000,
    net_tx_bps: 96_000 + index * 7_000,
    net_rx_bytes: 8_400_000_000,
    net_tx_bytes: 2_100_000_000,
    // 卡内不再渲染，但留着证明「有数据也不显示」。
    latency_ms: 28 + index,
    country_code: "JP",
    os_name: item.os_name,
    os_version: item.os_version,
    virt: item.virt,
    arch: item.arch,
    uptime_24h: 0.998,
    uptime_7d: 0.996,
    buckets_24h: bucketList(),
    outage_minutes_24h: 0,
    first_seen_at: NOW - 86_400 * 90,
    inbound_count: 3,
    buckets_7d: Array.from({ length: 7 }, () => ({
      day: "2026-12-05",
      online_ratio: 0.99,
      samples: 1_440,
    })),
    group_name: "公开节点",
    billing_hidden: true,
  }));
}

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: CASES.length,
    servers_online: CASES.length,
    nodes_total: CASES.length,
    traffic_today: 28.8 * 1024 ** 3,
    traffic_month: 151 * 1024 ** 3,
  },
  servers: servers(),
  series: {
    window_secs: 3_600,
    step_secs: 300,
    t: Array.from({ length: 12 }, (_, index) => NOW - (11 - index) * 300),
    rate_rx_bps: Array.from({ length: 12 }, () => 10_800_000),
    rate_tx_bps: Array.from({ length: 12 }, () => 3_100_000),
    latency_ms: Array.from({ length: 12 }, () => 42),
  },
};

function startStaticServer() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relativePath =
      url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    let file = resolve(DIST, relativePath);
    if (!file.startsWith(DIST)) {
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
      // SPA 路由回落到 index.html。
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
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () =>
      done({ server, port: server.address().port }),
    );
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

    const grid = document.querySelector('[data-slot="status-server-grid"]');
    const cards = grid
      ? [...grid.querySelectorAll(":scope > a")].map((card) => {
          const logo = card.querySelector('[data-slot="server-os-logo"]');
          const spec = card.querySelector('[data-slot="server-spec"]');
          const specText = card.querySelector(
            '[data-slot="server-spec-text"]',
          );
          const specTextStyle = specText ? getComputedStyle(specText) : null;
          return {
            name: card.querySelector("h3")?.textContent?.trim() ?? null,
            text: card.textContent?.replace(/\s+/g, " ").trim() ?? "",
            card: rect(card),
            logo: rect(logo),
            logoBrand: logo?.getAttribute("data-os-brand") ?? null,
            logoAriaHidden: logo?.getAttribute("aria-hidden") ?? null,
            logoTag: logo?.tagName ?? null,
            spec: rect(spec),
            specTitle: spec?.getAttribute("title") ?? null,
            specText: specText?.textContent?.trim() ?? null,
            specTextRect: rect(specText),
            specTextStyle: specTextStyle
              ? {
                  overflow: specTextStyle.overflow,
                  textOverflow: specTextStyle.textOverflow,
                  whiteSpace: specTextStyle.whiteSpace,
                }
              : null,
            latencySlot: card.querySelector('[data-slot="server-latency"]'),
            latencyText:
              (card.textContent ?? "").match(/(?:延迟|Latency)\s*\d+\s*ms/i)?.[0] ??
              (card.textContent ?? "").match(/\b\d+\s*ms\b/i)?.[0] ??
              null,
          };
        })
      : [];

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
      cards,
    };
  });
}

function assertCards(label, metrics) {
  check(
    `${label}: 8 张服务器卡按 fixture 顺序渲染`,
    metrics.cards.length === CASES.length,
    `got ${metrics.cards.length}`,
  );

  metrics.cards.forEach((card, index) => {
    const want = CASES[index];
    if (!want) return;

    check(
      `${label} ${want.key}: 品牌映射 = ${want.brand}`,
      card.logoBrand === want.brand,
      JSON.stringify({ got: card.logoBrand, want: want.brand }),
    );
    check(
      `${label} ${want.key}: 副行文本 = ${want.spec}`,
      card.specText === want.spec,
      JSON.stringify({ got: card.specText, want: want.spec }),
    );
    check(
      `${label} ${want.key}: 角标 14×14`,
      card.logo !== null &&
        near(card.logo.width, 14, 0.5) &&
        near(card.logo.height, 14, 0.5),
      JSON.stringify(card.logo),
    );
    check(
      `${label} ${want.key}: 角标 aria-hidden`,
      card.logoAriaHidden === "true",
      String(card.logoAriaHidden),
    );
    check(
      `${label} ${want.key}: 角标在发行版文本左侧`,
      card.logo !== null &&
        card.specTextRect !== null &&
        card.logo.right <= card.specTextRect.left + 0.5 &&
        card.logo.left < card.specTextRect.left,
      JSON.stringify({ logo: card.logo, text: card.specTextRect }),
    );
    check(
      `${label} ${want.key}: 角标与文本同一基线行`,
      card.logo !== null &&
        card.specTextRect !== null &&
        card.logo.top >= card.specTextRect.top - 2 &&
        card.logo.bottom <= card.specTextRect.bottom + 1 &&
        near(
          (card.logo.top + card.logo.bottom) / 2,
          (card.specTextRect.top + card.specTextRect.bottom) / 2,
          3,
        ),
      JSON.stringify({ logo: card.logo, text: card.specTextRect }),
    );
    check(
      `${label} ${want.key}: 卡内没有延迟`,
      card.latencySlot === null &&
        card.latencyText === null &&
        !/延迟|Latency/i.test(card.text),
      JSON.stringify({
        slot: card.latencySlot !== null,
        latencyText: card.latencyText,
        text: card.text,
      }),
    );
    check(
      `${label} ${want.key}: 副行文本 truncate 优先（ellipsis / nowrap / hidden）`,
      card.specTextStyle !== null &&
        card.specTextStyle.textOverflow === "ellipsis" &&
        card.specTextStyle.whiteSpace === "nowrap" &&
        card.specTextStyle.overflow === "hidden",
      JSON.stringify(card.specTextStyle),
    );
    check(
      `${label} ${want.key}: 副行不超出卡片`,
      card.spec !== null &&
        card.card !== null &&
        card.spec.right <= card.card.right + 0.5 &&
        card.card.right <= metrics.clientWidth + 0.5,
      JSON.stringify({ spec: card.spec, card: card.card }),
    );
  });

  check(
    `${label}: 页面无横向溢出`,
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${metrics.scrollWidth} > ${metrics.clientWidth}`,
  );
}

async function captureLocator(page, locator, name) {
  const file = `${name}.png`;
  await locator.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
}

const { server, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  headless: true,
  ...(existsSync(CHROME) ? { executablePath: CHROME } : {}),
});

try {
  for (const theme of ["dark", "light"]) {
    for (const { width, height } of [
      { width: 1440, height: 1_000 },
      { width: 390, height: 844 },
    ]) {
      const label = `os-logo-${width}-${theme}`;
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
      await page.route("**/api/v1/**", (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/v1/public/status") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(PUBLIC_STATUS),
          });
        }
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "not found", code: "not_found" }),
        });
      });
      await page.goto(`${BASE}/status`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-hero-card]', { timeout: 30_000 });
      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-slot="server-os-logo"]').length ===
          expected,
        CASES.length,
        { timeout: 30_000 },
      );
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);

      const metrics = await measure(page);
      report.measurements[label] = metrics;
      assertCards(label, metrics);
      check(
        `${label}: 无 console 错误`,
        consoleErrors.length === 0,
        consoleErrors.join(" | ") || "none",
      );

      const grid = page.locator('[data-slot="status-server-grid"]');
      await captureLocator(page, grid, `${label}-cards`);
      const links = page.locator('[data-slot="status-server-grid"] > a');
      for (const [index, item] of CASES.entries()) {
        await captureLocator(
          page,
          links.nth(index),
          `${label}-${item.key}`,
        );
      }

      await context.close();
      console.log(
        `ok  ${label.padEnd(24)} ${metrics.scrollWidth}×${metrics.viewport.height}  cards=${metrics.cards.length}`,
      );
    }
  }
} finally {
  await browser.close();
  server.close();
}

writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const failures = report.checks.filter((item) => !item.ok);
console.log(
  `\n${report.shots.length} 张截图 / screenshots → ${relative(process.cwd(), OUT) || "."}`,
);
console.log(
  `${report.checks.length - failures.length}/${report.checks.length} checks passed`,
);
if (failures.length > 0) {
  console.error(`\n${failures.length} 个检查失败 / failed checks:`);
  for (const failure of failures) {
    console.error(`- ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
