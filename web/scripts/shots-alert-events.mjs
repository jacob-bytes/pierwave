/**
 * 告警事件列表：新增 `server_cpu_sustained` / `server_conn_spike` 的截图与运行时验收。
 *
 * 覆盖 / Covers:
 * - 事件列表从 9 项扩到 11 项，新事件排在最后（与后端契约顺序一致）；
 * - 默认开启：后端不返回 `alert_events`（null）时，两个新事件默认勾选；
 * - 旧四事件数据解析：只勾选原来的四项，新事件不会被悄悄打开；
 * - 新事件开关：勾选 / 取消即时生效，保存序列化按契约顺序写在末尾；
 * - 中英标签与说明都存在；
 * - 1440 / 390、亮 / 暗，无横向溢出、无 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-alert-events.mjs`
 *
 * 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED / ONLY
 */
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "alert-events"),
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

const ALL_EVENTS = [
  "server_offline",
  "user_exhausted",
  "chain_degraded",
  "upgrade_failed",
  "backup_failed",
  "update_available",
  "login_failed",
  "login_new_ip",
  "subscription_new_client",
  "server_cpu_sustained",
  "server_conn_spike",
];

const DEFAULT_EVENTS = ALL_EVENTS.filter((event) => event !== "upgrade_failed");

const LEGACY_EVENTS = [
  "server_offline",
  "user_exhausted",
  "chain_degraded",
  "upgrade_failed",
];

const NEW_EVENTS = ["server_cpu_sustained", "server_conn_spike"];

const COPY = {
  "zh-CN": {
    title: "事件",
    labels: {
      server_cpu_sustained: "CPU 持续高",
      server_conn_spike: "连接暴涨",
    },
    descriptions: {
      server_cpu_sustained: "CPU 持续 10 分钟以上超过 90%",
      server_conn_spike: "连接数达到基线的 3 倍并持续 3 分钟",
    },
  },
  en: {
    title: "Events",
    labels: {
      server_cpu_sustained: "Sustained high CPU",
      server_conn_spike: "Connection spike",
    },
    descriptions: {
      server_cpu_sustained: "above 90% for more than 10 minutes",
      server_conn_spike: "3× the baseline",
    },
  },
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/** 设置接口的完整 fixture：其它 tab 也会 forceMount，字段宁多勿缺。 */
function settingsFixture({ alertEvents = null } = {}) {
  return {
    panel_name: "PierWave",
    login_max_attempts: 5,
    login_lock_secs: 900,
    session_ttl_hours: 72,
    agent_upgrade_concurrency: 1,
    agent_base_url: "",
    subscription_base_url: "",
    update_check_enabled: true,
    update_check_interval_hours: 24,
    public_status_enabled: 1,
    public_billing_visible: 1,
    contact_telegram: "@pierwave",
    contact_email: "",
    contact_url: "",
    contact_note: "",
    announcement: "",
    announcement_level: "info",
    telegram_bot_token: "",
    telegram_bot_has_token: true,
    telegram_chat_id: "-1001234567890",
    webhook_url: "",
    webhook_has_url: false,
    alert_events: alertEvents,
    alert_cooldown_secs: 600,
    user_bot_token: "",
    user_bot_has_token: false,
    user_bot_username: "",
    user_bot_enabled: false,
    backup_encrypt: true,
    fx_rates: "",
    fx_rates_updated_at: 0,
  };
}

function createState({ alertEvents = null } = {}) {
  return {
    settings: settingsFixture({ alertEvents }),
    patches: [],
  };
}

/* ------------------------------------------------------------------ */
/* API mocks                                                           */
/* ------------------------------------------------------------------ */

async function mockApi(page, state) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const p = url.pathname;

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "ADMIN",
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
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    if (p === "/api/v1/settings") {
      if (method === "PATCH") {
        const patch = request.postDataJSON() ?? {};
        state.patches.push(patch);
        Object.assign(state.settings, patch);
        return json(route, {
          items: state.settings,
          secret_errors: null,
        });
      }
      return json(route, { items: state.settings, secret_errors: null });
    }
    if (p === "/api/v1/public-status/servers") return json(route, { items: [] });
    if (p === "/api/v1/api-tokens") return json(route, { items: [] });
    if (p === "/api/v1/rule-templates") return json(route, { items: [] });
    if (p === "/api/v1/subscription-templates") return json(route, { items: [] });
    if (p === "/api/v1/certificates") return json(route, { items: [] });
    if (p === "/api/v1/backup/info") {
      return json(route, {
        db_bytes: 12 * 1024 * 1024,
        too_large: false,
        max_bytes: 512 * 1024 * 1024,
        pending: null,
      });
    }
    if (p === "/api/v1/backup/remote") {
      return json(route, {
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        files: [],
      });
    }
    // 其余接口用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 报告与浏览器                                                        */
/* ------------------------------------------------------------------ */

const report = {
  base: BASE,
  dist: path.relative(ROOT, DIST),
  generatedAt: new Date().toISOString(),
  screenshots: [],
  checks: [],
  metrics: {},
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  if (!ok) report.failures = [...(report.failures ?? []), { name, detail }];
}

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: HEADLESS,
  args: ["--disable-gpu"],
});

async function newPage({ width, height, theme, locale, state }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  await context.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", locale);
    },
    { theme, locale },
  );
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await mockApi(page, state);
  return { context, page, pageErrors, consoleErrors };
}

const LIST = '[data-slot="settings-alert-events"]';
const CARD = `${LIST} >> xpath=ancestor::div[@data-slot="card"]`;
const SAVE = 'button[type="submit"][form="settings-alerts-form"]';
const BOX = (event) => `${LIST} [data-slot="checkbox"]#settings-alert-event-${event}`;
const LABEL = (event) => `${LIST} label[for="settings-alert-event-${event}"]`;

async function gotoAlerts(page) {
  await page.goto(`${BASE}/settings?tab=alerts`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector(LIST, { timeout: 15_000 });
  await page.locator(LIST).waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

async function pageSize(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      dark: document.documentElement.classList.contains("dark"),
    };
  });
}

async function eventSnapshot(page) {
  const boxes = page.locator(`${LIST} [data-slot="checkbox"]`);
  const count = await boxes.count();
  const checked = await boxes.evaluateAll((nodes) =>
    nodes
      .filter((node) => node.getAttribute("aria-checked") === "true")
      .map((node) => node.id.replace("settings-alert-event-", "")),
  );
  const labelFor = async (event) =>
    (await page.locator(LABEL(event)).innerText()).replace(/\s+/g, " ").trim();
  const describe = async (event) =>
    (
      await page
        .locator(`${LIST} #settings-alert-event-${event}`)
        .locator("xpath=../div/p")
        .innerText()
    )
      .replace(/\s+/g, " ")
      .trim();
  return { count, checked, labelFor, describe };
}

function assertNoOverflow(label, size, box) {
  check(
    `${label}: no page horizontal overflow`,
    size.scrollWidth <= size.innerWidth + 1 &&
      (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
    JSON.stringify(size),
  );
  check(
    `${label}: events card fits the viewport horizontally`,
    Boolean(box && box.x >= -1 && box.x + box.width <= size.innerWidth + 1),
    JSON.stringify(box),
  );
}

async function screenshot(page, file, locator) {
  if (locator) {
    /*
     * 390 下事件卡高于视口，而主内容区是内部滚动容器：直接截元素只会截到
     * 当前视口那一屏（末尾两个新事件会被裁掉）。先把视口临时拉高到能容纳
     * 整张卡，再截元素，得到完整的事件区且不影响宽度断点。
     */
    const viewport = page.viewportSize();
    const box = await locator.boundingBox();
    if (viewport && box && box.height + 80 > viewport.height) {
      await page.setViewportSize({
        width: viewport.width,
        height: Math.ceil(box.height + 160),
      });
      await page.waitForTimeout(250);
    }
    await locator.screenshot({ path: path.join(OUT, file) });
  } else {
    await page.screenshot({ path: path.join(OUT, file) });
  }
  report.screenshots.push(file);
}

/* ------------------------------------------------------------------ */
/* 场景：默认值（新事件默认开启）                                      */
/* ------------------------------------------------------------------ */

async function runDefaults({ width, height, theme, locale }) {
  const label = `defaults ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createState({ alertEvents: null });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
  });
  try {
    await gotoAlerts(page);
    const snapshot = await eventSnapshot(page);
    const size = await pageSize(page);
    const card = page.locator(CARD).first();
    const box = await card.boundingBox();
    report.metrics[`defaults-${locale}-${width}-${theme}`] = {
      ...snapshot,
      size,
      box,
    };

    check(`${label}: has exactly 11 events`, snapshot.count === 11, snapshot.count);
    check(
      `${label}: new events default on`,
      NEW_EVENTS.every((event) => snapshot.checked.includes(event)),
      snapshot.checked.join(","),
    );
    check(
      `${label}: defaults match the backend list`,
      JSON.stringify(snapshot.checked) === JSON.stringify(DEFAULT_EVENTS),
      snapshot.checked.join(","),
    );
    check(
      `${label}: upgrade failure stays off by default`,
      !snapshot.checked.includes("upgrade_failed"),
      snapshot.checked.join(","),
    );
    for (const event of NEW_EVENTS) {
      check(
        `${label}: ${event} label`,
        (await snapshot.labelFor(event)) === copy.labels[event],
        await snapshot.labelFor(event),
      );
      check(
        `${label}: ${event} description`,
        (await snapshot.describe(event)).includes(copy.descriptions[event]),
        await snapshot.describe(event),
      );
    }
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );

    await screenshot(
      page,
      `alert-events-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
      card,
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景：旧四事件数据解析                                              */
/* ------------------------------------------------------------------ */

async function runLegacy({ width, height, theme, locale }) {
  const label = `legacy ${locale} ${width}x${height} ${theme}`;
  const state = createState({ alertEvents: LEGACY_EVENTS.join(",") });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
  });
  try {
    await gotoAlerts(page);
    // 旧数据里可能混入未知值，事件列表仍须按契约顺序展示 11 项。
    const snapshot = await eventSnapshot(page);
    const size = await pageSize(page);
    const card = page.locator(CARD).first();
    const box = await card.boundingBox();

    check(`${label}: still renders 11 events`, snapshot.count === 11, snapshot.count);
    check(
      `${label}: only the four legacy events are checked`,
      JSON.stringify(snapshot.checked) === JSON.stringify(LEGACY_EVENTS),
      snapshot.checked.join(","),
    );
    check(
      `${label}: new events are not silently enabled`,
      NEW_EVENTS.every((event) => !snapshot.checked.includes(event)),
      snapshot.checked.join(","),
    );
    check(
      `${label}: legacy events keep their canonical order`,
      JSON.stringify(snapshot.checked) ===
        JSON.stringify(ALL_EVENTS.filter((event) => LEGACY_EVENTS.includes(event))),
      snapshot.checked.join(","),
    );
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );

    await screenshot(page, `alert-events-legacy-${width}-${theme}.png`, card);
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 场景：新事件开关 + 保存序列化                                       */
/* ------------------------------------------------------------------ */

async function runToggleAndSave({ width, height, theme, locale }) {
  const label = `toggle/save ${locale} ${width}x${height} ${theme}`;
  // 空串 = 显式一个都不勾选，便于单独观察两个新事件的开关。
  const state = createState({ alertEvents: "" });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
  });
  try {
    await gotoAlerts(page);
    const before = await eventSnapshot(page);
    check(`${label}: empty list starts with nothing checked`, before.checked.length === 0, before.checked.join(","));
    check(
      `${label}: both new switches start off`,
      NEW_EVENTS.every((event) => !before.checked.includes(event)),
      before.checked.join(","),
    );

    for (const event of NEW_EVENTS) {
      await page.locator(BOX(event)).click();
      await page.waitForTimeout(80);
    }
    const after = await eventSnapshot(page);
    check(
      `${label}: clicking both new switches turns them on`,
      NEW_EVENTS.every((event) => after.checked.includes(event)),
      after.checked.join(","),
    );
    check(
      `${label}: aria-checked reflects the switch state`,
      (await page.locator(BOX("server_cpu_sustained")).getAttribute("aria-checked")) ===
        "true" &&
        (await page.locator(BOX("server_conn_spike")).getAttribute("aria-checked")) ===
          "true",
      "aria-checked",
    );
    const saveEnabled = await page.locator(SAVE).isEnabled();
    check(`${label}: save bar is enabled after toggling`, saveEnabled, saveEnabled);

    const card = page.locator(CARD).first();
    await screenshot(page, `alert-events-new-switches-${width}-${theme}.png`, card);

    await page.locator(SAVE).click();
    await page.waitForTimeout(700);
    const patch = state.patches.at(-1) ?? {};
    check(`${label}: one PATCH was sent`, state.patches.length === 1, state.patches.length);
    check(
      `${label}: new events serialize in canonical order at the end`,
      patch.alert_events === "server_cpu_sustained,server_conn_spike",
      JSON.stringify(patch.alert_events),
    );
    check(
      `${label}: other alert keys stay in the same payload`,
      typeof patch.alert_cooldown_secs === "number" &&
        typeof patch.telegram_chat_id === "string",
      JSON.stringify(patch),
    );
    const size = await pageSize(page);
    const box = await card.boundingBox();
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 执行                                                                */
/* ------------------------------------------------------------------ */

const only = process.env.ONLY;
const scenarios = [
  ["defaults-1440-dark", () => runDefaults({ width: 1440, height: 1000, theme: "dark", locale: "zh-CN" })],
  ["defaults-1440-light", () => runDefaults({ width: 1440, height: 1000, theme: "light", locale: "zh-CN" })],
  ["defaults-390-dark", () => runDefaults({ width: 390, height: 844, theme: "dark", locale: "zh-CN" })],
  ["defaults-390-light", () => runDefaults({ width: 390, height: 844, theme: "light", locale: "zh-CN" })],
  ["defaults-1440-dark-en", () => runDefaults({ width: 1440, height: 1000, theme: "dark", locale: "en" })],
  ["legacy-390-light", () => runLegacy({ width: 390, height: 844, theme: "light", locale: "zh-CN" })],
  ["toggle-1440-dark", () => runToggleAndSave({ width: 1440, height: 1000, theme: "dark", locale: "zh-CN" })],
  ["toggle-390-light", () => runToggleAndSave({ width: 390, height: 844, theme: "light", locale: "zh-CN" })],
];

for (const [name, run] of scenarios) {
  if (only && !name.includes(only)) continue;
  await run();
}

await browser.close();
server.close();

report.summary = {
  checks: report.checks.length,
  passed: report.checks.filter((entry) => entry.ok).length,
  failed: report.checks.filter((entry) => !entry.ok).length,
};
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

if (report.summary.failed > 0) {
  console.error(
    `FAILED: ${report.summary.failed}/${report.summary.checks} checks`,
  );
  for (const failure of report.failures) {
    console.error(`- ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `OK: ${report.summary.passed}/${report.summary.checks} checks, ${report.screenshots.length} screenshots`,
  );
}
