// 概览「到期 / 流量」提醒的验收脚本（静态构建 + API mock）。
//
// 覆盖：
// - 四种条件（已过期 / 已用尽 / 7 天内到期 / 用量 ≥90%）在 1440、390、
//   亮色与暗色下各一张截图；
// - 优先级 1>2>3>4、文案与数值、CTA `href=/store`、`role=status`、
//   关闭按钮 aria-label；
// - 关闭后 write localStorage、刷新仍隐藏、注入 25 小时前的时间戳后重现；
// - 条件升级（expiring → expired）不被旧的关闭记录吞掉；
// - 同一视口下四种提醒的占位高度一致；加载后无 layout shift（CLS 采样）。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-renewal.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-renewal"),
);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS = process.env.HEADED !== "1";
mkdirSync(OUT, { recursive: true });

// 关闭状态按登录用户隔离（mock 的 summary.user.id = u-kenji），不再共用旧 key。
const STORAGE_KEY = "pierwave.me.renewalNotice.dismissed:u-kenji";
const TTL_MS = 24 * 60 * 60 * 1000;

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

const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

/**
 * 每种场景只描述与提醒相关的差异；其余字段固定，避免无关数据干扰读数。
 * `expect` 是断言用的期望（kind / 文案 / 色调）。
 */
const SCENARIOS = {
  expired: {
    daysLeft: 0,
    remainingBytes: 20 * GB,
    usedBytes: 30 * GB,
    status: "expired",
    expiresAt: NOW - 86400,
    expect: {
      kind: "expired",
      tone: "destructive",
      text: "套餐已过期，转发与订阅可能已停止",
    },
  },
  exhausted: {
    daysLeft: 20,
    remainingBytes: 0,
    usedBytes: LIMIT,
    status: "exhausted",
    expiresAt: NOW + 20 * 86400,
    expect: {
      kind: "exhausted",
      tone: "destructive",
      text: "可用额度已用尽，节点暂时不可用",
    },
  },
  expiring: {
    daysLeft: 3,
    remainingBytes: 30 * GB,
    usedBytes: 20 * GB,
    status: "active",
    expiresAt: NOW + 3 * 86400,
    expect: { kind: "expiring", tone: "warning", text: "套餐将在 3 天后到期" },
  },
  usage: {
    daysLeft: 26,
    remainingBytes: 5 * GB,
    usedBytes: 45 * GB,
    status: "active",
    expiresAt: NOW + 26 * 86400,
    expect: {
      kind: "usage",
      tone: "warning",
      text: "套餐额度已用 90%",
    },
  },
  // 优先级断言（不截图）：
  all: {
    daysLeft: 0,
    remainingBytes: 0,
    usedBytes: LIMIT,
    status: "expired",
    expiresAt: NOW - 86400,
    expect: {
      kind: "expired",
      tone: "destructive",
      text: "套餐已过期，转发与订阅可能已停止",
    },
  },
  exhaustedNotExpired: {
    daysLeft: 3,
    remainingBytes: 0,
    usedBytes: LIMIT,
    status: "exhausted",
    expiresAt: NOW + 3 * 86400,
    expect: {
      kind: "exhausted",
      tone: "destructive",
      text: "可用额度已用尽，节点暂时不可用",
    },
  },
  expiringNotUsage: {
    daysLeft: 3,
    remainingBytes: 1 * GB,
    usedBytes: 49 * GB,
    status: "active",
    expiresAt: NOW + 3 * 86400,
    expect: { kind: "expiring", tone: "warning", text: "套餐将在 3 天后到期" },
  },
  healthy: {
    daysLeft: 26,
    remainingBytes: 20 * GB,
    usedBytes: 30 * GB,
    status: "active",
    expiresAt: NOW + 26 * 86400,
    expect: null,
  },
  belowThreshold: {
    daysLeft: 26,
    remainingBytes: 5.5 * GB,
    usedBytes: 44.5 * GB,
    status: "active",
    expiresAt: NOW + 26 * 86400,
    expect: null,
  },
};

function meSummary(scenario) {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: scenario.usedBytes,
      quota_bytes: LIMIT,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: LIMIT,
      expires_at: scenario.expiresAt,
    },
    usage: {
      used_bytes: scenario.usedBytes,
      remaining_bytes: scenario.remainingBytes,
      days_left: scenario.daysLeft,
      // 新后端契约：只统计 active 实例的最早到期；无 active / 永久卡为 null。
      next_expires_at: scenario.status === "active" ? scenario.expiresAt : null,
      status: scenario.status,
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
        quota_bytes: LIMIT,
        used_bytes: scenario.usedBytes,
        status: scenario.status,
        expires_at: scenario.expiresAt,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: {
      today_bytes: 3.4 * GB,
      month_bytes: scenario.usedBytes,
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

/** `current` 可变：同一 context 里换场景后 reload 就能测条件升级。 */
function mockApi(page, current) {
  return page.route("**/api/v1/**", async (route) => {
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
        version: "0.19.3",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary(current.scenario));
    if (p === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_7D });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { limit: 0, used: 0 } });
    }
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { limit: 5, used: 0 },
        servers: [],
        available_servers: [],
      });
    }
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
  scenario = "healthy",
  dismissedAt = null,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme, dismissedAt, storageKey }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", "zh-CN");
      if (dismissedAt !== null) {
        localStorage.setItem(storageKey, dismissedAt);
      }
      // CLS 采样：只收集非用户输入引起的 layout shift。
      window.__layoutShifts = { value: 0, entries: [] };
      if (typeof PerformanceObserver !== "undefined") {
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.hadRecentInput) continue;
              window.__layoutShifts.value += entry.value;
              window.__layoutShifts.entries.push({
                value: entry.value,
                startTime: entry.startTime,
                sources: (entry.sources ?? []).map(
                  (source) =>
                    source.node?.getAttribute?.("data-slot") ??
                    source.node?.nodeName ??
                    null,
                ),
              });
            }
          }).observe({ type: "layout-shift", buffered: true });
        } catch {
          /* layout-shift unsupported */
        }
      }
    },
    { theme, dismissedAt, storageKey: STORAGE_KEY },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => { console.error("PAGEERROR", error.stack ?? String(error)); errors.push(error.stack ?? String(error)); });
  page.on("console", (message) => {
    if (message.type() === "error") { console.error("CONSOLE", message.text()); errors.push(message.text()); }
  });
  const current = { scenario: SCENARIOS[scenario] };
  await mockApi(page, current);
  return { context, page, errors, current };
}

async function settle(page) {
  try {
    await page.waitForSelector('[data-slot="me-plan-card"]', { timeout: 10_000 });
  } catch (error) {
    console.error("SETTLE FAILED url=", page.url());
    console.error("BODY=", (await page.locator("body").innerText()).slice(0, 2000));
    await page.screenshot({
      path: path.join(OUT, "debug-settle.png"),
      fullPage: true,
    });
    throw error;
  }
  await page.waitForSelector('[data-slot="me-traffic-mini-bars"]', {
    timeout: 10_000,
  });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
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
    const notice = document.querySelector('[data-slot="me-renewal-notice"]');
    const message = document.querySelector('[data-slot="me-renewal-message"]');
    const cta = document.querySelector("[data-renewal-cta]");
    const close = document.querySelector('[data-slot="me-renewal-dismiss"]');
    const tabs = document.querySelector('[data-slot="me-tabs"]');
    const plan = document.querySelector('[data-slot="me-plan-card"]');
    const style = notice ? getComputedStyle(notice) : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      notice: {
        count: document.querySelectorAll('[data-slot="me-renewal-notice"]')
          .length,
        kind: notice?.getAttribute("data-kind") ?? null,
        tone: notice?.getAttribute("data-tone") ?? null,
        role: notice?.getAttribute("role") ?? null,
        ariaLive: notice?.getAttribute("aria-live") ?? null,
        ariaAtomic: notice?.getAttribute("aria-atomic") ?? null,
        text: message?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        box: box(notice),
        color: style?.color ?? null,
        background: style?.backgroundColor ?? null,
        borderColor: style?.borderColor ?? null,
      },
      cta: {
        count: document.querySelectorAll("[data-renewal-cta]").length,
        text: cta?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        href: cta?.getAttribute("href") ?? null,
        box: box(cta),
      },
      close: {
        count: document.querySelectorAll('[data-slot="me-renewal-dismiss"]')
          .length,
        ariaLabel: close?.getAttribute("aria-label") ?? null,
        title: close?.getAttribute("title") ?? null,
        box: box(close),
      },
      tabs: box(tabs),
      plan: box(plan),
      shellAlerts: {
        count: document.querySelectorAll('main [data-slot="alert"]').length,
        text:
          [...document.querySelectorAll('main [data-slot="alert"]')]
            .map((element) => element.textContent?.replace(/\s+/g, " ").trim())
            .join(" | ") || null,
      },
      stored: (() => {
        try {
          return localStorage.getItem(
            "pierwave.me.renewalNotice.dismissed:u-kenji",
          );
        } catch {
          return null;
        }
      })(),
      cls: JSON.parse(JSON.stringify(window.__layoutShifts ?? { value: 0, entries: [] })),
      url: window.location.pathname,
    };
  });
}

async function shotPage(page, file) {
  await page.screenshot({ path: path.join(OUT, file), fullPage: true });
  report.screenshots.push(file);
}

async function shotNotice(page, file) {
  const locator = page.locator('[data-slot="me-renewal-notice"]');
  if ((await locator.count()) === 0) return;
  await locator.scrollIntoViewIfNeeded();
  await locator.screenshot({ path: path.join(OUT, file) });
  report.screenshots.push(file);
}

/** 重置并采样窗口内的非输入 layout shift。 */
async function sampleCls(page, label) {
  await page.evaluate(() => {
    window.__layoutShifts = { value: 0, entries: [] };
  });
  await page.waitForTimeout(800);
  const cls = await measure(page);
  report.metrics[`${label}-cls`] = cls.cls;
  check(
    `${label}: 稳定后无 layout shift（CLS ${cls.cls.value.toFixed(4)}）`,
    cls.cls.value <= 0.01,
    JSON.stringify(cls.cls),
  );
  return cls;
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

const VIEWPORTS = [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
];
const THEMES = ["dark", "light"];
const SHOT_SCENARIOS = ["expired", "exhausted", "expiring", "usage"];
const heights = new Map();

/** 四种条件 × 1440/390 × 亮暗：截图 + 文案 / CTA / role / 高度断言。 */
async function runScenarioMatrix() {
  for (const { width, height } of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const name of SHOT_SCENARIOS) {
        const scenario = SCENARIOS[name];
        const label = `${name}-${width}-${theme}`;
        const { context, page, errors } = await newPage({
          width,
          height,
          theme,
          scenario: name,
        });
        try {
          await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
          await settle(page);
          const metrics = await measure(page);
          report.metrics[label] = metrics;

          check(
            `${label}: 命中 ${scenario.expect.kind}，优先级场景只渲染一条`,
            metrics.notice.count === 1 &&
              metrics.notice.kind === scenario.expect.kind,
            JSON.stringify(metrics.notice),
          );
          check(
            `${label}: 文案与数值精确（${scenario.expect.text}）`,
            metrics.notice.text === scenario.expect.text,
            String(metrics.notice.text),
          );
          check(
            `${label}: 色调为 ${scenario.expect.tone}`,
            metrics.notice.tone === scenario.expect.tone,
            String(metrics.notice.tone),
          );
          check(
            `${label}: 概览不再重复壳层的套餐告警`,
            metrics.shellAlerts.count === 0,
            JSON.stringify(metrics.shellAlerts),
          );
          check(
            `${label}: role=status + aria-live=polite`,
            metrics.notice.role === "status" &&
              metrics.notice.ariaLive === "polite" &&
              metrics.notice.ariaAtomic === "true",
            JSON.stringify({
              role: metrics.notice.role,
              ariaLive: metrics.notice.ariaLive,
              ariaAtomic: metrics.notice.ariaAtomic,
            }),
          );
          check(
            `${label}: CTA 文案「前往商店续费」且 href=/store`,
            metrics.cta.count === 1 &&
              metrics.cta.text === "前往商店续费" &&
              metrics.cta.href === "/store",
            JSON.stringify(metrics.cta),
          );
          check(
            `${label}: 关闭按钮有中文 aria-label`,
            metrics.close.count === 1 &&
              metrics.close.ariaLabel === "关闭提醒",
            JSON.stringify(metrics.close),
          );
          check(
            `${label}: 提醒位于套餐卡上方且不横向溢出`,
            metrics.notice.box !== null &&
              metrics.plan !== null &&
              metrics.notice.box.bottom <= metrics.plan.top + 0.5 &&
              metrics.notice.box.top >= metrics.tabs.bottom - 0.5 &&
              metrics.documentScrollWidth <= metrics.viewport.width + 1,
            JSON.stringify({
              notice: metrics.notice.box,
              plan: metrics.plan,
              tabs: metrics.tabs,
              scrollWidth: metrics.documentScrollWidth,
              viewport: metrics.viewport,
            }),
          );

          const key = `${width}-${theme}`;
          const bannerHeight = metrics.notice.box?.height;
          if (typeof bannerHeight === "number") {
            heights.set(key, [...(heights.get(key) ?? []), bannerHeight]);
          }

          await shotPage(page, `notice-${label}.png`);
          await shotNotice(page, `notice-${label}-crop.png`);
          await sampleCls(page, label);
          check(
            `${label}: 无 console / page 错误`,
            errors.length === 0,
            errors.join(" | ") || "none",
          );
        } finally {
          await context.close();
        }
      }
    }
  }

  for (const [key, values] of heights) {
    const min = Math.min(...values);
    const max = Math.max(...values);
    check(
      `占位高度稳定 ${key}: 四种提醒高度一致（${values.map((v) => v.toFixed(1)).join(" / ")}px）`,
      max - min <= 1,
      JSON.stringify(values),
    );
  }
}

/** 优先级：DOM 层再验一次 1>2>3>4 与 90% 边界、无提醒时不占空间。 */
async function runPriority() {
  for (const name of [
    "all",
    "exhaustedNotExpired",
    "expiringNotUsage",
    "healthy",
    "belowThreshold",
  ]) {
    const scenario = SCENARIOS[name];
    const label = `priority-${name}`;
    const { context, page, errors } = await newPage({
      width: 1440,
      height: 1000,
      theme: "dark",
      scenario: name,
    });
    try {
      await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
      await settle(page);
      const metrics = await measure(page);
      report.metrics[label] = metrics;

      if (scenario.expect === null) {
        check(
          `${label}: 不渲染、不占空间（无 notice 节点）`,
          metrics.notice.count === 0 &&
            metrics.plan !== null &&
            metrics.tabs !== null &&
            Math.abs(metrics.plan.top - metrics.tabs.bottom - 24) <= 1,
          JSON.stringify({
            notice: metrics.notice.count,
            tabsBottom: metrics.tabs?.bottom,
            planTop: metrics.plan?.top,
          }),
        );
      } else {
        check(
          `${label}: 取最高优先级 ${scenario.expect.kind}`,
          metrics.notice.count === 1 &&
            metrics.notice.kind === scenario.expect.kind &&
            metrics.notice.text === scenario.expect.text,
          JSON.stringify(metrics.notice),
        );
      }
      check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
    } finally {
      await context.close();
    }
  }
}

/** 关闭 → 刷新仍隐藏 → 25 小时前的时间戳注入后重现。 */
async function runDismissal() {
  const label = "dismiss-1440-dark";
  const { context, page, errors } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: "expiring",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);

    const before = await measure(page);
    check(
      `${label}: 关闭前提醒可见`,
      before.notice.count === 1 && before.notice.kind === "expiring",
      JSON.stringify(before.notice),
    );

    await sampleCls(page, `${label}-before`);
    await page.getByRole("button", { name: "关闭提醒" }).click();
    await page.waitForTimeout(250);

    const afterClose = await measure(page);
    report.metrics[`${label}-closed`] = afterClose;
    const stored = afterClose.stored ? JSON.parse(afterClose.stored) : null;
    check(
      `${label}: 关闭后提醒移除且套餐卡上移`,
      afterClose.notice.count === 0 &&
        afterClose.plan !== null &&
        before.plan !== null &&
        afterClose.plan.top < before.plan.top,
      JSON.stringify({ before: before.plan, after: afterClose.plan }),
    );
    check(
      `${label}: localStorage 记录 kind=expiring 与关闭时间`,
      stored?.kind === "expiring" &&
        typeof stored.at === "number" &&
        Math.abs(Date.now() - stored.at) < 60_000,
      afterClose.stored ?? "null",
    );
    await shotPage(page, "dismissed-1440-dark.png");

    // 关闭后新增的 layout shift 全部由用户点击引起，CLS 不应计入。
    const afterClick = await sampleCls(page, `${label}-after-click`);
    check(
      `${label}: 关闭动作不计入 CLS`,
      afterClick.cls.value <= 0.01,
      JSON.stringify(afterClick.cls),
    );

    await page.reload({ waitUntil: "networkidle" });
    await settle(page);
    const reloaded = await measure(page);
    report.metrics[`${label}-reloaded`] = reloaded;
    check(
      `${label}: 24 小时内刷新仍隐藏`,
      reloaded.notice.count === 0,
      JSON.stringify(reloaded.notice),
    );

    // 注入 25 小时前的时间戳：模拟关闭已超过 24 小时。
    await page.evaluate(
      ({ key, value }) => localStorage.setItem(key, value),
      {
        key: STORAGE_KEY,
        value: JSON.stringify({
          kind: "expiring",
          at: Date.now() - TTL_MS - 60 * 60 * 1000,
        }),
      },
    );
    await page.reload({ waitUntil: "networkidle" });
    await settle(page);
    const reappeared = await measure(page);
    report.metrics[`${label}-reappeared`] = reappeared;
    check(
      `${label}: 超过 24 小时后重新出现，文案仍带 3 天`,
      reappeared.notice.count === 1 &&
        reappeared.notice.kind === "expiring" &&
        reappeared.notice.text === "套餐将在 3 天后到期",
      JSON.stringify(reappeared.notice),
    );
    await shotPage(page, "reappeared-1440-dark.png");
    await shotNotice(page, "reappeared-1440-dark-crop.png");
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }

  // 390 的关闭 / 重现各一张，确认窄屏也不留空白。
  const mobile = await newPage({
    width: 390,
    height: 844,
    theme: "dark",
    scenario: "expiring",
  });
  try {
    await mobile.page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(mobile.page);
    await mobile.page.getByRole("button", { name: "关闭提醒" }).click();
    await mobile.page.waitForTimeout(250);
    check(
      "dismiss-390-dark: 关闭后提醒移除",
      (await mobile.page.locator('[data-slot="me-renewal-notice"]').count()) === 0,
      "",
    );
    await shotPage(mobile.page, "dismissed-390-dark.png");
    await mobile.page.evaluate(
      ({ key, value }) => localStorage.setItem(key, value),
      {
        key: STORAGE_KEY,
        value: JSON.stringify({
          kind: "expiring",
          at: Date.now() - TTL_MS - 60 * 60 * 1000,
        }),
      },
    );
    await mobile.page.reload({ waitUntil: "networkidle" });
    await settle(mobile.page);
    check(
      "dismiss-390-dark: 24 小时后重新出现",
      (await mobile.page.locator('[data-slot="me-renewal-notice"]').count()) === 1,
      "",
    );
    await shotPage(mobile.page, "reappeared-390-dark.png");
    check(
      "dismiss-390-dark: 无 console / page 错误",
      mobile.errors.length === 0,
      mobile.errors.join(" | ") || "none",
    );
  } finally {
    await mobile.context.close();
  }
}

/** 条件升级：旧的 expiring 关闭记录不能吞掉新的 expired 提醒。 */
async function runEscalation() {
  const label = "escalation";
  const stale = JSON.stringify({
    kind: "expiring",
    at: Date.now() - 60 * 60 * 1000,
  });
  const { context, page, errors } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: "expired",
    dismissedAt: stale,
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    check(
      `${label}: 已关闭的 expiring 不吞掉 expired`,
      metrics.notice.count === 1 &&
        metrics.notice.kind === "expired" &&
        metrics.notice.text === "套餐已过期，转发与订阅可能已停止",
      JSON.stringify(metrics.notice),
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

/** 概览去重不能把壳层告警从其它分页一起删掉。 */
async function runShellAlertPersistence() {
  const label = "shell-alert-other-pages";
  const { context, page, errors } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: "expired",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    const overview = await measure(page);
    check(
      `${label}: 概览只有一条续费提醒，没有重复的壳层告警`,
      overview.notice.count === 1 && overview.shellAlerts.count === 0,
      JSON.stringify({ notice: overview.notice, shellAlerts: overview.shellAlerts }),
    );

    // 续费提醒 CTA 现在去商店；套餐分页仍保留壳层告警，这里直接访问验证。
    await page.goto(`${BASE}/me/packages`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-slot="me-tabs"]', { timeout: 10_000 });
    await page.waitForTimeout(400);
    const packages = await measure(page);
    check(
      `${label}: 套餐页仍保留「节点暂时不可用」告警`,
      packages.shellAlerts.count === 1 &&
        (packages.shellAlerts.text ?? "").includes("节点暂时不可用"),
      JSON.stringify(packages.shellAlerts),
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

/** CTA 真跳转：点击后到商店 /store。 */
async function runCtaNavigation() {
  const label = "cta-nav";
  const { context, page, errors } = await newPage({
    width: 1440,
    height: 1000,
    theme: "dark",
    scenario: "usage",
  });
  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    await page.locator("[data-renewal-cta]").click();
    await page.waitForURL("**/store", { timeout: 10_000 });
    await page.waitForTimeout(300);
    const metrics = await measure(page);
    check(
      `${label}: 点击 CTA 跳到 /store`,
      metrics.url === "/store",
      metrics.url,
    );
    check(`${label}: 无 console / page 错误`, errors.length === 0, errors.join(" | ") || "none");
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 执行                                                                */
/* ------------------------------------------------------------------ */

try {
  await runScenarioMatrix();
  await runPriority();
  await runDismissal();
  await runEscalation();
  await runShellAlertPersistence();
  await runCtaNavigation();
} catch (error) {
  report.error = error?.stack ?? String(error);
  check("脚本执行完成", false, report.error);
} finally {
  writeFileSync(
    path.join(OUT, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

const failures = report.failures ?? [];
const passed = report.checks.filter((item) => item.ok).length;
console.log(
  `me-renewal: ${passed}/${report.checks.length} checks passed, ${report.screenshots.length} screenshots`,
);
for (const failure of failures) {
  console.error(`FAIL ${failure.name}${failure.detail ? ` — ${failure.detail}` : ""}`);
}
if (report.error) console.error(report.error);
process.exitCode = failures.length > 0 || report.error ? 1 : 0;
