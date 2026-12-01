/**
 * 登录设备卡验收截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 1440 / 390 × 亮 / 暗：列表、单个退出确认、退出其他确认、只有当前设备、失败态；
 * - 当前设备行有「当前设备」徽章且没有退出按钮；
 * - 只有当前会话时「退出其他设备」禁用、title 与可见说明都给出原因；
 * - 单个退出确认写明「该设备的登录会立即失效」，退出其他确认写明数量；
 * - 撤销中按钮 loading / 禁用，成功后列表刷新，失败显示错误 toast；
 * - IP 缺失显示 `—`（title 是「IP 未知」），不是 0 / 空；
 * - 390 无横向溢出；键盘 Tab/Enter 可打开确认框，焦点锁在对话框内，Esc 关闭。
 *
 * 运行 / Usage:
 *   cd web && npm run build
 *   node screenshots/login-devices/shots.mjs
 *
 * 脚本直接服务 `web/dist` 并在浏览器里 mock API，不需要主控、数据库或登录态。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path, { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "/Users/jlthzy/Documents/mmrust/.npm-cache/_npx/e78b33305587cb7c/node_modules/playwright/index.mjs";

const OUT = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(OUT, "../../dist");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

mkdirSync(OUT, { recursive: true });

const checks = [];
const screenshots = [];
const measurements = {};

function check(name, expected, actual) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  checks.push({ name, ok, expected, actual });
  if (!ok) {
    console.error(
      `FAIL ${name}: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`,
    );
  }
}

function checkTruthy(name, actual, expected = true) {
  const ok = Boolean(actual) === expected;
  checks.push({ name, ok, expected, actual });
  if (!ok) {
    console.error(`FAIL ${name}: expected ${expected} got ${JSON.stringify(actual)}`);
  }
}

/* ------------------------------------------------------------------ */
/* 假数据 / Fixtures                                                   */
/* ------------------------------------------------------------------ */

const UA_MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const UA_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const UA_WINDOWS_EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0";
const UA_ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36";

function session(id, overrides = {}) {
  return {
    id,
    user_id: "u-demo",
    user_agent: UA_MAC_SAFARI,
    ip: "203.0.113.24",
    created_at: NOW - 6 * 3600,
    last_seen_at: NOW - 20,
    expires_at: NOW + 7 * DAY,
    current: false,
    ...overrides,
  };
}

const CURRENT = session("ses-current", {
  user_agent: UA_MAC_SAFARI,
  ip: "203.0.113.24",
  created_at: NOW - 6 * 3600,
  last_seen_at: NOW - 20,
  current: true,
});

const PHONE = session("ses-phone", {
  user_agent: UA_IPHONE,
  ip: "198.51.100.7",
  created_at: NOW - 2 * DAY,
  last_seen_at: NOW - 30 * 3600,
});

// IP 缺失：界面必须回退到 —。
const WINDOWS = session("ses-windows", {
  user_agent: UA_WINDOWS_EDGE,
  ip: null,
  created_at: NOW - 1 * DAY,
  last_seen_at: NOW - 5 * 60,
});

const ANDROID = session("ses-android", {
  user_agent: UA_ANDROID_CHROME,
  ip: "2001:db8::1",
  created_at: NOW - 4 * DAY,
  last_seen_at: NOW - 2 * 3600,
});

const SUMMARY = {
  user: {
    id: "u-demo",
    username: "demo",
    email: null,
    role: "user",
    short_code: "DE",
    used_bytes: 23 * 1024 ** 3,
    quota_bytes: 100 * 1024 ** 3,
    quota_exceeded: false,
  },
  package: {
    name: "月卡·100G",
    traffic_limit: 100 * 1024 ** 3,
    expires_at: NOW + 19 * DAY,
  },
  usage: {
    used_bytes: 23 * 1024 ** 3,
    remaining_bytes: 77 * 1024 ** 3,
    days_left: 19,
    status: "active",
  },
  nodes: [],
  nodes_unavailable: 0,
  subscription: {
    url: "https://pw.example.com/api/v1/subscribe/DE7k2a9x",
    updated_at: NOW - 3 * DAY,
  },
  forward_limit: 5,
  forward_servers: [],
  forward_servers_reason: null,
  packages: [],
  traffic: {
    today_bytes: Math.round(4.2 * 1024 ** 3),
    month_bytes: Math.round(23.4 * 1024 ** 3),
  },
  subscription_url: "https://pw.example.com/api/v1/subscribe/DE7k2a9x",
};

const TRAFFIC_DAYS = Array.from({ length: 7 }, (_, index) => ({
  date: `2026-11-${String(24 + index).padStart(2, "0")}`,
  downlink: 1.1 * 1024 ** 3,
  uplink: 0.1 * 1024 ** 3,
  weighted: 1.2 * 1024 ** 3,
}));

/* ------------------------------------------------------------------ */
/* 静态服务                                                            */
/* ------------------------------------------------------------------ */

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function startStaticServer() {
  const distPrefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(distPrefix)) {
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

const { server, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * 每个场景一份独立 state，互不污染。
 * - sessions: 列表接口的当前内容
 * - failDelete: DELETE 是否返回 500
 * - delayDeleteMs: 延迟响应，用来看 loading 态
 */
async function makeApiHandler(state) {
  return async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();

    if (pathname === "/api/v1/auth/me") {
      return json(route, {
        user: { id: "u-demo", username: "demo", role: "user", short_code: "DE" },
      });
    }
    if (pathname === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.4", panel_name: "PierWave" });
    }
    if (pathname === "/api/v1/updates") {
      return json(route, {
        master: {
          current: "0.19.4",
          latest: "0.19.4",
          update_available: false,
          release_url: null,
          released_at: null,
          checked_at: NOW,
          error: null,
        },
        agents: { current_protocol: 1, min_supported: 1, versions: [] },
      });
    }
    if (pathname === "/api/v1/me/summary") return json(route, SUMMARY);
    if (pathname === "/api/v1/me/traffic") return json(route, { days: TRAFFIC_DAYS });
    if (pathname === "/api/v1/me/events") return json(route, { items: [] });
    if (pathname === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: [],
        available_servers: [],
      });
    }
    if (pathname === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }
    if (pathname === "/api/v1/me/chain-templates") {
      return json(route, { items: [], quota: { used: 0, limit: 0 } });
    }

    if (pathname === "/api/v1/sessions" && method === "GET") {
      return json(route, { items: state.sessions.map((item) => ({ ...item })) });
    }
    if (pathname === "/api/v1/sessions" && method === "DELETE") {
      if (state.delayDeleteMs) {
        await new Promise((resolvePromise) =>
          setTimeout(resolvePromise, state.delayDeleteMs),
        );
      }
      if (state.failOthersDelete) {
        return json(route, { error: "退出其他设备失败：数据库写入失败" }, 500);
      }
      const others = state.sessions.filter((item) => !item.current);
      state.sessions = state.sessions.filter((item) => item.current);
      state.revoked = others.length;
      return json(route, { ok: true, revoked: others.length });
    }
    if (pathname.startsWith("/api/v1/sessions/") && method === "DELETE") {
      if (state.delayDeleteMs) {
        await new Promise((resolvePromise) =>
          setTimeout(resolvePromise, state.delayDeleteMs),
        );
      }
      if (state.failDelete) {
        return json(route, { error: "退出失败：数据库写入失败" }, 500);
      }
      const id = decodeURIComponent(pathname.slice("/api/v1/sessions/".length));
      state.sessions = state.sessions.filter((item) => item.id !== id);
      return json(route, { ok: true, current: false });
    }

    return json(route, { error: "not found", code: "not_found" }, 404);
  };
}

async function openMe({
  width,
  height,
  theme,
  locale = "zh-CN",
  sessions,
  failDelete = false,
  failOthersDelete = false,
  delayDeleteMs = 0,
}) {
  const state = {
    sessions: sessions.map((item) => ({ ...item })),
    failDelete,
    failOthersDelete,
    delayDeleteMs,
    revoked: 0,
  };
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion: "reduce",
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
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  await page.route("**/api/v1/**", await makeApiHandler(state));
  await page.goto(`${BASE}/me`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-slot="me-login-devices-card"]', {
    timeout: 20_000,
  });
  await page.waitForFunction(
    () =>
      !document.querySelector('[data-slot="me-login-devices-card"] [aria-busy="true"]'),
    { timeout: 10_000 },
  );
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(450);
  return { context, page, state, errors };
}

async function shot(page, name, { fullPage = true } = {}) {
  const file = `${OUT}/${name}.png`;
  await page.screenshot({ path: file, fullPage, animations: "disabled" });
  screenshots.push(`${name}.png`);
  return file;
}

/** 卡片特写：390 下页面本身不滚动，整页图截不到卡片，必须按元素截图。 */
async function shotCard(page, name) {
  const card = page.locator('[data-slot="me-login-devices-card"]');
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  const file = `${OUT}/${name}.png`;
  await card.screenshot({ path: file, animations: "disabled" });
  screenshots.push(`${name}.png`);
  return file;
}

/** 先把卡片滚进视口，再截当前视口（用于失败 toast / 成功 toast）。 */
async function shotViewportWithCard(page, name) {
  await page.locator('[data-slot="me-login-devices-card"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  return shot(page, name, { fullPage: false });
}

function rectOf(locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
      right: Math.round(box.right),
      bottom: Math.round(box.bottom),
    };
  });
}

async function pageMetrics(page) {
  return page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
}

async function assertNoOverflow(page, label) {
  const metrics = await pageMetrics(page);
  measurements[label] = metrics;
  checkTruthy(
    `${label}: no horizontal page overflow`,
    metrics.documentScrollWidth <= metrics.innerWidth + 1,
  );

  const rows = page.locator('[data-slot="login-session-row"]');
  const count = await rows.count();
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const values = await row.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      right: Math.round(element.getBoundingClientRect().right),
    }));
    checkTruthy(
      `${label}: row ${index} does not overflow its box`,
      values.scrollWidth <= values.clientWidth + 1,
    );
    checkTruthy(
      `${label}: row ${index} stays inside the viewport`,
      values.right <= metrics.innerWidth + 1,
    );
  }
}

async function assertDialogFocused(page, label) {
  const activeInside = await page.evaluate(() => {
    const dialog = document.querySelector('[role="alertdialog"]');
    return Boolean(dialog && dialog.contains(document.activeElement));
  });
  checkTruthy(`${label}: focus is trapped inside the alert dialog`, activeInside);
}

async function cardText(page) {
  return page.locator('[data-slot="me-login-devices-card"]').innerText();
}

/* ------------------------------------------------------------------ */
/* 场景                                                               */
/* ------------------------------------------------------------------ */

const THEMES = ["dark", "light"];
const SIZES = [
  { width: 1440, height: 1000, name: "1440" },
  { width: 390, height: 844, name: "390" },
];

const LIST_SESSIONS = [CURRENT, PHONE, WINDOWS, ANDROID];

for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `list-${size.name}-${theme}`;
    const { context, page, errors } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: LIST_SESSIONS,
    });

    await shotCard(page, label);
    const text = await cardText(page);
    const rows = page.locator('[data-slot="login-session-row"]');
    const currentRow = page.locator(
      '[data-slot="login-session-row"][data-current="true"]',
    );
    const currentRevoke = currentRow.locator('[data-slot="session-revoke"]');
    const otherRevoke = page.locator('[data-slot="session-revoke"]');
    const currentBadge = currentRow.locator('[data-slot="login-session-current"]');

    check(`${label}: session rows`, 4, await rows.count());
    check(`${label}: current rows`, 1, await currentRow.count());
    check(`${label}: current badge text`, "当前设备", (await currentBadge.innerText()).trim());
    check(`${label}: current row has no revoke button`, 0, await currentRevoke.count());
    check(`${label}: other rows keep revoke buttons`, 3, await otherRevoke.count());

    // IP 缺失的行显示 —，完整说明只在 title 里。
    const windowsIp = page
      .locator('[data-slot="login-session-row"]')
      .filter({ hasText: "Edge" })
      .locator('[data-slot="login-session-ip"]');
    check(`${label}: missing IP renders the dash`, "—", (await windowsIp.innerText()).trim());
    check(
      `${label}: missing IP keeps the readable title`,
      "IP 未知",
      await windowsIp.getAttribute("title"),
    );
    checkTruthy(`${label}: sign-in time is present`, text.includes("登录于"));
    checkTruthy(`${label}: last-active time is present`, text.includes("最后活跃"));

    // 标题与动作在同一行（垂直方向有重叠）。
    const header = page.locator('[data-slot="me-login-devices-card"] [data-slot="card-header"]');
    const headerTitle = header.locator('text="登录设备"');
    const headerButton = page.locator('[data-slot="me-revoke-others"]');
    const titleRect = await rectOf(headerTitle);
    const buttonRect = await rectOf(headerButton);
    checkTruthy(
      `${label}: header action shares the title row`,
      Math.min(titleRect.bottom, buttonRect.bottom) -
        Math.max(titleRect.y, buttonRect.y) >
        0,
    );
    checkTruthy(`${label}: exit-others is enabled with other devices`, !(await headerButton.isDisabled()));

    // 键盘：聚焦行内退出按钮 → Enter 打开确认框 → 焦点在框内 → Esc 关闭。
    const firstOther = otherRevoke.first();
    await firstOther.focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator('[role="alertdialog"]');
    await dialog.waitFor({ state: "visible" });
    await assertDialogFocused(page, label);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    await assertNoOverflow(page, label);
    check(`${label}: no page errors`, 0, errors.length);
    measurements[`${label}: errors`] = errors;
    await context.close();
  }
}

/* 单个退出确认 */
for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `single-confirm-${size.name}-${theme}`;
    const { context, page } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: LIST_SESSIONS,
    });
    await page
      .locator('[data-slot="login-session-row"]')
      .filter({ hasText: "198.51.100.7" })
      .locator('[data-slot="session-revoke"]')
      .click();
    const dialog = page.locator('[role="alertdialog"]');
    await dialog.waitFor({ state: "visible" });
    await page.waitForTimeout(200);
    const dialogText = await dialog.innerText();
    checkTruthy(
      `${label}: confirms the sign-in dies immediately`,
      dialogText.includes("该设备的登录会立即失效"),
    );
    checkTruthy(`${label}: names the device being signed out`, dialogText.includes("退出这个设备"));
    await assertDialogFocused(page, label);
    await shot(page, label, { fullPage: false });
    await assertNoOverflow(page, label);
    await context.close();
  }
}

/* 退出其他设备确认：数量必须写进文案 */
for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `others-confirm-${size.name}-${theme}`;
    const { context, page } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: LIST_SESSIONS,
    });
    await page.locator('[data-slot="me-revoke-others"]').click();
    const dialog = page.locator('[role="alertdialog"]');
    await dialog.waitFor({ state: "visible" });
    await page.waitForTimeout(200);
    const dialogText = await dialog.innerText();
    checkTruthy(
      `${label}: confirmation includes the count`,
      /除当前设备外的\s*3\s*个会话会被退出/.test(dialogText),
    );
    await assertDialogFocused(page, label);
    await shot(page, label, { fullPage: false });
    await assertNoOverflow(page, label);
    await context.close();
  }
}

/* 只有当前设备 */
for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `only-current-${size.name}-${theme}`;
    const { context, page } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: [CURRENT],
    });
    await shotCard(page, label);
    const button = page.locator('[data-slot="me-revoke-others"]');
    const note = page.locator('[data-slot="me-only-current"]');
    const text = await cardText(page);
    checkTruthy(`${label}: exit-others is disabled`, await button.isDisabled());
    check(
      `${label}: disabled reason on the button`,
      "只有当前设备在登录",
      await button.getAttribute("title"),
    );
    check(
      `${label}: visible reason below the list`,
      "只有当前设备在登录",
      (await note.innerText()).trim(),
    );
    check(`${label}: no revoke buttons at all`, 0, await page.locator('[data-slot="session-revoke"]').count());
    checkTruthy(`${label}: only-current copy is visible`, text.includes("只有当前设备在登录"));
    await assertNoOverflow(page, label);
    await context.close();
  }
}

/* 失败态：错误必须显示，列表不能被清空 */
for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `failure-${size.name}-${theme}`;
    const { context, page } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: LIST_SESSIONS,
      failDelete: true,
    });
    await page
      .locator('[data-slot="login-session-row"]')
      .filter({ hasText: "198.51.100.7" })
      .locator('[data-slot="session-revoke"]')
      .click();
    await page.locator('[data-slot="session-revoke-confirm"]').click();
    const toast = page.locator("[data-sonner-toast]").first();
    await toast.waitFor({ state: "visible" });
    const toastText = await toast.innerText();
    checkTruthy(
      `${label}: failure is surfaced, not swallowed`,
      toastText.includes("数据库写入失败") || toastText.includes("退出失败"),
    );
    check(
      `${label}: failed revoke keeps every row`,
      4,
      await page.locator('[data-slot="login-session-row"]').count(),
    );
    await page.waitForTimeout(250);
    await shotViewportWithCard(page, label);
    await assertNoOverflow(page, label);
    await context.close();
  }
}

/* 成功刷新 + loading + 退出其他设备的成功路径 */
for (const theme of THEMES) {
  for (const size of SIZES) {
    const label = `success-${size.name}-${theme}`;
    const { context, page } = await openMe({
      width: size.width,
      height: size.height,
      theme,
      sessions: LIST_SESSIONS,
      delayDeleteMs: 600,
    });

    // 单个退出：确认按钮进入 loading 且禁用。
    await page
      .locator('[data-slot="login-session-row"]')
      .filter({ hasText: "198.51.100.7" })
      .locator('[data-slot="session-revoke"]')
      .click();
    const confirm = page.locator('[data-slot="session-revoke-confirm"]');
    await confirm.click();
    await page.waitForTimeout(120);
    checkTruthy(`${label}: confirm button disabled while pending`, await confirm.isDisabled());
    checkTruthy(
      `${label}: confirm button shows the loading copy`,
      (await confirm.innerText()).includes("退出中"),
    );
    check(
      `${label}: spinner is rendered while pending`,
      1,
      await confirm.locator("svg.animate-spin").count(),
    );

    await page
      .locator("[data-sonner-toast]")
      .first()
      .waitFor({ state: "visible" });
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-slot="login-session-row"]').length === 3,
      { timeout: 10_000 },
    );
    check(
      `${label}: list refreshes after a successful revoke`,
      3,
      await page.locator('[data-slot="login-session-row"]').count(),
    );
    checkTruthy(
      `${label}: success toast is shown`,
      (await page.locator("[data-sonner-toast]").first().innerText()).includes("已退出该设备"),
    );
    await shotViewportWithCard(page, label);

    // 退出其他设备：确认框按钮 loading，成功后只剩当前设备。
    await page.locator('[data-slot="me-revoke-others"]').click();
    const othersConfirm = page.locator('[data-slot="me-revoke-others-confirm"]');
    await othersConfirm.click();
    await page.waitForTimeout(80);
    checkTruthy(
      `${label}: exit-others confirm is disabled while pending`,
      await othersConfirm.isDisabled(),
    );
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-slot="login-session-row"]').length === 1,
      { timeout: 10_000 },
    );
    const button = page.locator('[data-slot="me-revoke-others"]');
    checkTruthy(`${label}: exit-others disables after the last other device leaves`, await button.isDisabled());
    check(
      `${label}: only-current note appears after revoking everyone`,
      "只有当前设备在登录",
      (await page.locator('[data-slot="me-only-current"]').innerText()).trim(),
    );
    await shotCard(page, `success-only-current-${size.name}-${theme}`);
    await assertNoOverflow(page, `${label}-after`);
    await context.close();
  }
}

/* 英文文案在 1440 / 390 下的宽度：英文按钮更长，必须同样不溢出。 */
for (const item of [
  { width: 1440, height: 1000, name: "1440", theme: "dark" },
  { width: 390, height: 844, name: "390", theme: "light" },
]) {
  const label = `list-en-${item.name}-${item.theme}`;
  const { context, page, errors } = await openMe({
    width: item.width,
    height: item.height,
    theme: item.theme,
    locale: "en",
    sessions: LIST_SESSIONS,
  });
  await shotCard(page, label);
  check(
    `${label}: current badge is localised`,
    "This device",
    (await page.locator('[data-slot="login-session-current"]').innerText()).trim(),
  );
  check(
    `${label}: exit-others label is localised`,
    "Sign out other devices",
    (await page.locator('[data-slot="me-revoke-others"]').innerText()).trim(),
  );
  check(`${label}: no page errors`, 0, errors.length);
  await assertNoOverflow(page, label);

  if (item.name === "390") {
    await page.locator('[data-slot="me-revoke-others"]').click();
    const dialog = page.locator('[role="alertdialog"]');
    await dialog.waitFor({ state: "visible" });
    const dialogText = await dialog.innerText();
    checkTruthy(
      `${label}: English confirmation includes the count`,
      /3 other sessions/.test(dialogText),
    );
    await shot(page, `others-confirm-en-390-${item.theme}`, { fullPage: false });
    await assertNoOverflow(page, `others-confirm-en-390-${item.theme}`);
  }
  await context.close();
}

/* 英文只有当前设备：按钮禁用 + 说明文案。 */
{
  const label = "only-current-en-390-light";
  const { context, page } = await openMe({
    width: 390,
    height: 844,
    theme: "light",
    locale: "en",
    sessions: [CURRENT],
  });
  await shotCard(page, label);
  check(
    `${label}: visible reason is localised`,
    "Only this device is signed in",
    (await page.locator('[data-slot="me-only-current"]').innerText()).trim(),
  );
  await assertNoOverflow(page, label);
  await context.close();
}

await browser.close();
server.close();

const failed = checks.filter((item) => !item.ok);
const report = {
  base: BASE,
  dist: "web/dist",
  generatedAt: new Date().toISOString(),
  screenshots,
  measurements,
  checks,
  summary: {
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
  },
};
writeFileSync(`${OUT}/report.json`, `${JSON.stringify(report, null, 2)}\n`);

console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length > 0) {
  console.error(`${failed.length} checks failed`);
  for (const item of failed) console.error(`- ${item.name}`);
  process.exitCode = 1;
} else {
  console.log(`saved ${screenshots.length} screenshots to ${OUT}`);
}
