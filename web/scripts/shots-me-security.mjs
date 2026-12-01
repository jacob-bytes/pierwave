/**
 * 「账户安全」卡 + 改密对话框验收：截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 概览页「登录设备」卡下方新增「账户安全」卡，1440 / 390 × 亮 / 暗（含 en）；
 * - 卡内只有一条事实说明（改密后其他设备退出、当前设备保留），不含用户名；
 * - 点「修改密码」打开对话框：当前密码 / 新密码 / 确认新密码；
 * - 三条校验规则逐字段报错，`aria-describedby` 指向真实错误文本、`aria-invalid`
 *   与 `aria-required` 齐全；校验失败不会发请求；
 * - 密码显示 / 隐藏按钮可用（`aria-label` / `aria-pressed` / type 切换）；
 * - 提交 payload 恰好是 `{ old_password, new_password }`（不含确认密码）；
 * - 成功 toast 写清其他设备已下线，对话框关闭；
 * - 失败（旧密码错误，401 + `auth.wrong_password`）留在对话框里显示后端错误，
 *   不被全局 401 处理器踢回登录页；
 * - 1440 / 390 全程无横向溢出、无未预期的 console / page 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-me-security.mjs`
 *
 * 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-security"),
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
const USERNAME = "kenji";
const TRAFFIC_7D = [
  { date: "2026-11-24", weighted: 2.1 * GB, downlink: 1.8 * GB, uplink: 0.3 * GB },
  { date: "2026-11-25", weighted: 3.6 * GB, downlink: 3.1 * GB, uplink: 0.5 * GB },
  { date: "2026-11-26", weighted: 0, downlink: 0, uplink: 0 },
  { date: "2026-11-27", weighted: 4.8 * GB, downlink: 4.1 * GB, uplink: 0.7 * GB },
  { date: "2026-11-28", weighted: 6.2 * GB, downlink: 5.4 * GB, uplink: 0.8 * GB },
  { date: "2026-11-29", weighted: 1.3 * GB, downlink: 1.1 * GB, uplink: 0.2 * GB },
  { date: "2026-11-30", weighted: 3.4 * GB, downlink: 2.9 * GB, uplink: 0.5 * GB },
];

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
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
        quota_bytes: PLAN_LIMIT,
        used_bytes: PLAN_USED,
        status: "active",
        expires_at: NOW + 26 * 86400,
        reset_day: 12,
        node_ratio: 1,
      },
    ],
    traffic: { today_bytes: 3.4 * GB, month_bytes: 31.2 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const SESSIONS = {
  items: [
    {
      id: "ses-current",
      user_id: "u-kenji",
      user_agent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
      ip: "203.0.113.24",
      created_at: NOW - 6 * 3600,
      last_seen_at: NOW - 20,
      expires_at: NOW + 7 * 86400,
      current: true,
    },
    {
      id: "ses-phone",
      user_id: "u-kenji",
      user_agent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      ip: "198.51.100.7",
      created_at: NOW - 2 * 86400,
      last_seen_at: NOW - 30 * 3600,
      expires_at: NOW + 7 * 86400,
      current: false,
    },
  ],
};

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * mock 用户端接口；`password` 的返回由测试按成功 / 失败切换。
 * 失败分支刻意复用后端真实形状：401 + `code: "auth.wrong_password"`。
 */
async function mockApi(page) {
  const state = { passwordOk: true, passwordRequests: [] };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    if (p === "/api/v1/me/password") {
      const raw = route.request().postData() ?? "";
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      state.passwordRequests.push({
        method: route.request().method(),
        body,
      });
      if (!state.passwordOk) {
        return json(
          route,
          { error: "旧密码错误", code: "auth.wrong_password" },
          401,
        );
      }
      return json(route, { ok: true });
    }

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-kenji",
          username: USERNAME,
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
      return json(route, { days: TRAFFIC_7D });
    }
    if (p === "/api/v1/sessions") return json(route, SESSIONS);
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
    // 其余用户端接口用空列表兜底，避免无关 404 污染 console。
    return json(route, { items: [] });
  });
  return state;
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    cardTitle: "账户安全",
    action: "修改密码",
    note: "修改后其他设备会退出登录，需要重新登录；当前设备保持登录。",
    dialogTitle: "修改密码",
    oldLabel: "当前密码",
    newLabel: "新密码",
    confirmLabel: "确认新密码",
    min: "新密码至少 8 位",
    mismatch: "两次输入的新密码不一致",
    same: "新密码不能与当前密码相同",
    success: "密码已修改，其它设备已下线",
    successDesc: "当前设备的会话仍然有效，无需重新登录。",
    wrong: "旧密码错误",
    rootTitle: "操作失败",
    show: "显示密码",
    hide: "隐藏密码",
  },
  en: {
    cardTitle: "Account security",
    action: "Change password",
    note: "After a change, other devices are signed out and must sign in again; this device stays signed in.",
    dialogTitle: "Change password",
    oldLabel: "Current password",
    newLabel: "New password",
    confirmLabel: "Confirm new password",
    min: "New password must be at least 8 characters",
    mismatch: "The two new passwords do not match",
    same: "The new password must differ from the current password",
    success: "Password changed; other devices signed out",
    successDesc: "The current device stays signed in; no need to sign in again.",
    wrong: "Current password is incorrect",
    rootTitle: "Operation failed",
    show: "Show password",
    hide: "Hide password",
  },
};

/* ------------------------------------------------------------------ */
/* 报告                                                                */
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
  if (!ok) {
    report.failures = [...(report.failures ?? []), { name, detail: String(detail) }];
  }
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

async function newPage({ width, height, theme, locale }) {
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
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  return { context, page, pageErrors, consoleErrors };
}

const CARD = '[data-slot="me-account-security-card"]';
const LOGIN = '[data-slot="me-login-devices-card"]';
const ACTION = '[data-slot="me-change-password"]';
const DIALOG = '[data-slot="dialog-content"]';

async function settle(page) {
  await page.waitForSelector(CARD, { timeout: 10_000 });
  await page.waitForFunction(
    () => {
      const card = document.querySelector(
        '[data-slot="me-account-security-card"]',
      );
      return Boolean(card && card.getBoundingClientRect().height > 40);
    },
    { timeout: 10_000 },
  );
  await page.waitForTimeout(350);
}

async function box(locator) {
  const box = await locator.boundingBox();
  return box === null ? null : box;
}

async function pageSize(page) {
  return page.evaluate(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    theme: document.documentElement.dataset.theme ?? null,
    dark: document.documentElement.classList.contains("dark"),
  }));
}

async function fieldState(page, id) {
  return page.evaluate((id) => {
    const input = document.getElementById(id);
    const describedBy = input?.getAttribute("aria-describedby") ?? "";
    const node = describedBy ? document.getElementById(describedBy) : null;
    return {
      found: input !== null,
      type: input?.getAttribute("type") ?? null,
      autoComplete: input?.getAttribute("autocomplete") ?? null,
      invalid: input?.getAttribute("aria-invalid") ?? null,
      required: input?.getAttribute("aria-required") ?? null,
      describedBy,
      description: node?.textContent?.trim() ?? null,
      label:
        document
          .querySelector(`label[for="${id}"]`)
          ?.textContent?.trim()
          .replace(/\s+/g, " ") ?? null,
    };
  }, id);
}

async function waitFieldError(page, id, expected) {
  await page.waitForFunction(
    ({ id, expected }) => {
      const input = document.getElementById(id);
      const describedBy = input?.getAttribute("aria-describedby");
      const node = describedBy ? document.getElementById(describedBy) : null;
      return (node?.textContent ?? "").trim() === expected;
    },
    { id, expected },
    { timeout: 5_000 },
  );
  // 输入框有 `transition-colors`：等边框从「错误红」过渡回常态，截图才是终态。
  await page.waitForTimeout(250);
}

async function toastText(page) {
  await page.waitForSelector("[data-sonner-toast]", {
    state: "visible",
    timeout: 5_000,
  });
  // 等 open 动画落定（150–200ms），截图里 toast 不能是半透明的。
  await page.waitForTimeout(250);
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-sonner-toast]")]
      .map((node) => node.innerText.replace(/\s+/g, " ").trim())
      .join(" | "),
  );
}

async function fillForm(page, { old: oldPassword, next, confirm }) {
  await page.fill("#change-password-old", oldPassword);
  await page.fill("#change-password-new", next);
  await page.fill("#change-password-confirm", confirm);
}

async function openDialog(page) {
  await page.click(ACTION);
  const dialog = page.locator(DIALOG);
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(250);
  return dialog;
}

async function submit(page) {
  await page.click('button[form="change-password-form"]');
}

async function screenshot(page, file, locator) {
  if (locator) {
    await locator.screenshot({ path: path.join(OUT, file) });
  } else {
    await page.screenshot({ path: path.join(OUT, file) });
  }
  report.screenshots.push(file);
}

async function runScenario({ width, height, theme, locale }) {
  const suffix = locale === "en" ? "-en" : "";
  const tag = `${suffix}-${width}-${theme}`;
  const label = `${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
  });
  const state = await mockApi(page);
  const metrics = {};

  try {
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);

    const card = page.locator(CARD);
    const cardBox = await box(card);
    const loginBox = await box(page.locator(LOGIN));
    const size = await pageSize(page);
    const cardText = (await card.innerText()).replace(/\s+/g, " ").trim();
    metrics.size = size;
    metrics.card = cardBox;
    metrics.loginCard = loginBox;
    metrics.cardText = cardText;

    check(`${label}: theme applied`, size.dark === (theme === "dark"), JSON.stringify(size));
    check(
      `${label}: card is below the login-devices card`,
      Boolean(cardBox && loginBox && cardBox.y >= loginBox.y + loginBox.height - 1),
      JSON.stringify({ card: cardBox, login: loginBox }),
    );
    check(`${label}: card title`, cardText.includes(copy.cardTitle), cardText);
    check(`${label}: card action`, cardText.includes(copy.action), cardText);
    check(`${label}: card states the consequence`, cardText.includes(copy.note), cardText);
    check(`${label}: no username inside the card`, !cardText.includes(USERNAME), cardText);
    check(
      `${label}: card fits the viewport`,
      Boolean(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= width + 1),
      JSON.stringify(cardBox),
    );
    check(
      `${label}: no horizontal overflow (card state)`,
      size.scrollWidth <= size.innerWidth + 1,
      JSON.stringify(size),
    );
    await screenshot(page, `card${suffix}-${width}-${theme}.png`, card);
    // 元素截图会把页面滚到卡片处；回到顶部，让对话框 / toast 的背景是整页首屏。
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);

    /* ---------------- 对话框 ---------------- */
    const dialog = await openDialog(page);
    const dialogText = (await dialog.innerText()).replace(/\s+/g, " ").trim();
    metrics.dialogText = dialogText;
    check(`${label}: dialog opens with the title`, dialogText.includes(copy.dialogTitle), dialogText);
    check(`${label}: three labelled password fields`,
      dialogText.includes(copy.oldLabel) &&
        dialogText.includes(copy.newLabel) &&
        dialogText.includes(copy.confirmLabel),
      dialogText);

    const initial = {
      old: await fieldState(page, "change-password-old"),
      next: await fieldState(page, "change-password-new"),
      confirm: await fieldState(page, "change-password-confirm"),
    };
    metrics.initialFields = initial;
    for (const [key, expected] of [
      ["old", copy.oldLabel],
      ["next", copy.newLabel],
      ["confirm", copy.confirmLabel],
    ]) {
      const field = initial[key];
      check(`${label}: ${key} field exists and is masked`, field.found && field.type === "password", JSON.stringify(field));
      check(
        `${label}: ${key} field label`,
        (field.label ?? "").replace(/\s*\*$/, "") === expected,
        String(field.label),
      );
      check(`${label}: ${key} field is required for AT`, field.required === "true", String(field.required));
    }
    check(
      `${label}: autocomplete hints`,
      initial.old.autoComplete === "current-password" &&
        initial.next.autoComplete === "new-password" &&
        initial.confirm.autoComplete === "new-password",
      JSON.stringify(initial),
    );

    const dialogBox = await box(dialog);
    check(
      `${label}: dialog fits the viewport`,
      Boolean(dialogBox && dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= width + 1),
      JSON.stringify(dialogBox),
    );
    await screenshot(page, `dialog${suffix}-${width}-${theme}.png`);

    /* ---------------- 显示 / 隐藏密码 ---------------- */
    // 先写点内容再切换可见性：截图要能看出「明文」，而不只是一个高亮按钮。
    await page.fill("#change-password-old", "old-password-123");
    const toggle = dialog.locator('[data-slot="password-input"] button').first();
    await toggle.click();
    await page.waitForTimeout(120);
    const revealed = await page.evaluate(() => {
      const input = document.getElementById("change-password-old");
      const button = document.querySelector(
        '[data-slot="password-input"] button',
      );
      return {
        type: input?.getAttribute("type") ?? null,
        label: button?.getAttribute("aria-label") ?? null,
        pressed: button?.getAttribute("aria-pressed") ?? null,
      };
    });
    metrics.revealed = revealed;
    check(
      `${label}: reveal turns the field into text`,
      revealed.type === "text" && revealed.pressed === "true" && revealed.label === copy.hide,
      JSON.stringify(revealed),
    );
    if (width === 390 && theme === "light") {
      await screenshot(page, `reveal${suffix}-${width}-${theme}.png`);
    }
    await toggle.click();
    await page.waitForTimeout(120);

    /* ---------------- 校验规则 ---------------- */
    // 1) ≥ 8 位
    await fillForm(page, {
      old: "old-password-123",
      next: "short",
      confirm: "short",
    });
    await submit(page);
    await waitFieldError(page, "change-password-new", copy.min);
    const minFields = {
      old: await fieldState(page, "change-password-old"),
      next: await fieldState(page, "change-password-new"),
      confirm: await fieldState(page, "change-password-confirm"),
    };
    metrics.minFields = minFields;
    check(`${label}: short password rejected`, minFields.next.description === copy.min, JSON.stringify(minFields.next));
    check(
      `${label}: min error is wired with aria-describedby + aria-invalid`,
      minFields.next.describedBy === "change-password-new-error" &&
        minFields.next.invalid === "true",
      JSON.stringify(minFields.next),
    );
    check(
      `${label}: min error does not flag the other fields`,
      minFields.old.description === null && minFields.confirm.description === null,
      JSON.stringify(minFields),
    );
    check(`${label}: invalid form sends no request`, state.passwordRequests.length === 0, JSON.stringify(state.passwordRequests));
    await screenshot(page, `validation-min${suffix}-${width}-${theme}.png`);

    // 2) 两次一致
    await fillForm(page, {
      old: "old-password-123",
      next: "new-password-123",
      confirm: "new-password-456",
    });
    await submit(page);
    await waitFieldError(page, "change-password-confirm", copy.mismatch);
    const mismatchFields = {
      next: await fieldState(page, "change-password-new"),
      confirm: await fieldState(page, "change-password-confirm"),
    };
    metrics.mismatchFields = mismatchFields;
    check(
      `${label}: confirmation mismatch rejected`,
      mismatchFields.confirm.description === copy.mismatch &&
        mismatchFields.confirm.invalid === "true" &&
        mismatchFields.confirm.describedBy === "change-password-confirm-error",
      JSON.stringify(mismatchFields),
    );
    check(
      `${label}: mismatch clears the min error`,
      mismatchFields.next.invalid === "false" &&
        !mismatchFields.next.describedBy.endsWith("-error"),
      JSON.stringify(mismatchFields.next),
    );
    check(`${label}: still no request on mismatch`, state.passwordRequests.length === 0, String(state.passwordRequests.length));
    await screenshot(page, `validation-mismatch${suffix}-${width}-${theme}.png`);

    // 3) 新旧不能相同
    await fillForm(page, {
      old: "same-password-123",
      next: "same-password-123",
      confirm: "same-password-123",
    });
    await submit(page);
    await waitFieldError(page, "change-password-new", copy.same);
    const sameFields = {
      next: await fieldState(page, "change-password-new"),
      confirm: await fieldState(page, "change-password-confirm"),
    };
    metrics.sameFields = sameFields;
    check(
      `${label}: new == old rejected`,
      sameFields.next.description === copy.same &&
        sameFields.next.invalid === "true" &&
        sameFields.next.describedBy === "change-password-new-error",
      JSON.stringify(sameFields),
    );
    check(
      `${label}: same-as-old clears the mismatch error`,
      sameFields.confirm.invalid === "false" &&
        !sameFields.confirm.describedBy.endsWith("-error"),
      JSON.stringify(sameFields.confirm),
    );
    check(`${label}: still no request on same-as-old`, state.passwordRequests.length === 0, String(state.passwordRequests.length));
    await screenshot(page, `validation-same${suffix}-${width}-${theme}.png`);

    /* ---------------- 成功 ---------------- */
    state.passwordOk = true;
    await fillForm(page, {
      old: "old-password-123",
      next: "new-password-123",
      confirm: "new-password-123",
    });
    await submit(page);
    const successToast = await toastText(page);
    metrics.successToast = successToast;
    metrics.successRequests = state.passwordRequests.map((entry) => ({ ...entry }));
    const sent = state.passwordRequests.at(-1);
    check(
      `${label}: submit payload is exactly old + new`,
      sent?.method === "POST" &&
        Object.keys(sent?.body ?? {}).join(",") === "old_password,new_password" &&
        sent?.body.old_password === "old-password-123" &&
        sent?.body.new_password === "new-password-123",
      JSON.stringify(sent),
    );
    check(`${label}: success toast names the other-device sign-out`, successToast.includes(copy.success), successToast);
    check(`${label}: success toast explains the current device stays signed in`, successToast.includes(copy.successDesc), successToast);
    await page.waitForFunction(
      () => document.querySelector('[data-slot="dialog-content"]') === null,
      undefined,
      { timeout: 5_000 },
    );
    check(`${label}: dialog closes after success`, (await page.locator(DIALOG).count()) === 0, "dialog still open");
    const afterSuccess = await pageSize(page);
    check(`${label}: no horizontal overflow (success)`, afterSuccess.scrollWidth <= afterSuccess.innerWidth + 1, JSON.stringify(afterSuccess));
    await screenshot(page, `success${suffix}-${width}-${theme}.png`);

    /* ---------------- 失败：旧密码错误 ---------------- */
    // reload 清掉成功 toast，失败截图里只留一条错误 toast。
    await page.goto(`${BASE}/me`, { waitUntil: "networkidle" });
    await settle(page);
    state.passwordOk = false;
    state.passwordRequests.length = 0;
    const failDialog = await openDialog(page);
    await fillForm(page, {
      old: "wrong-password-123",
      next: "new-password-123",
      confirm: "new-password-123",
    });
    await submit(page);
    const failureToast = await toastText(page);
    const failText = (await failDialog.innerText()).replace(/\s+/g, " ").trim();
    metrics.failureToast = failureToast;
    metrics.failureDialogText = failText;
    metrics.failurePath = new URL(page.url()).pathname;
    check(`${label}: failure toast shows the backend reason`, failureToast.includes(copy.wrong), failureToast);
    check(`${label}: failure stays inline in the dialog`, failText.includes(copy.wrong) && failText.includes(copy.rootTitle), failText);
    check(`${label}: dialog stays open after failure`, (await page.locator(DIALOG).count()) === 1, "dialog closed");
    check(
      `${label}: wrong password does not redirect to /login`,
      new URL(page.url()).pathname === "/me",
      page.url(),
    );
    check(
      `${label}: failure payload is the attempted change`,
      state.passwordRequests.length === 1 &&
        state.passwordRequests[0].body.old_password === "wrong-password-123" &&
        Object.keys(state.passwordRequests[0].body).length === 2,
      JSON.stringify(state.passwordRequests),
    );
    metrics.failureRequests = state.passwordRequests.map((entry) => ({ ...entry }));
    const afterFailure = await pageSize(page);
    check(`${label}: no horizontal overflow (failure)`, afterFailure.scrollWidth <= afterFailure.innerWidth + 1, JSON.stringify(afterFailure));
    await screenshot(page, `failure${suffix}-${width}-${theme}.png`);

    /* ---------------- 错误收集 ---------------- */
    // 失败态会有预期的 401 资源错误；其余 console 错误仍然算失败。
    const unexpectedConsole = consoleErrors.filter(
      (message) => !/Failed to load resource/i.test(message),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(`${label}: no unexpected console errors`, unexpectedConsole.length === 0, unexpectedConsole.join(" | ") || "none");

    report.metrics[`${locale}-${width}-${theme}`] = metrics;
  } finally {
    await context.close();
  }
}

const scenarios = [];
for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["dark", "light"]) {
    scenarios.push({ ...viewport, theme, locale: "zh-CN" });
  }
}
// 英文只跑 390 亮：证明双语都落到卡片 / 对话框 / 错误上，不重复放大截图量。
scenarios.push({ width: 390, height: 844, theme: "light", locale: "en" });

try {
  for (const scenario of scenarios) {
    await runScenario(scenario);
  }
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
  `# 账户安全卡 + 修改密码验收

**中文**：\`/me\` 概览页「登录设备」下方的「账户安全」卡与改密对话框，1440 / 390、亮 / 暗。

- \`card-*.png\`：卡片本身（标题 + 说明 + 修改密码按钮），含 en；
- \`dialog-*.png\`：三个密码字段的对话框；
- \`reveal-*.png\`：显示密码后的状态（按钮 \`aria-pressed=true\`，输入框变 text）；
- \`validation-min-*.png\` / \`validation-mismatch-*.png\` / \`validation-same-*.png\`：
  新密码 <8 位、两次不一致、新旧相同三条规则，错误都挂在对应字段上；
- \`success-*.png\`：成功 toast（其它设备已下线、当前设备保持登录），对话框关闭；
- \`failure-*.png\`：旧密码错误（后端 401 + \`auth.wrong_password\`）留在对话框内，
  页面没有被全局 401 处理器踢回登录页。

\`report.json\` 里的断言：卡片在登录设备卡下方；卡内不含用户名；三个字段的
\`aria-describedby\` 指向真实错误文本、\`aria-invalid\` / \`aria-required\` 齐全；
校验失败不发请求；提交 payload 恰好 \`{old_password, new_password}\`；
成功 / 失败 toast 文案；1440 / 390 全程无横向溢出、无未预期的 console 错误。

**English**: The "Account security" card under "Login devices" on \`/me\`, plus
the change-password dialog, at 1440 / 390 in dark and light.

- \`card-*.png\`: the card itself (title + factual note + change-password action), en included;
- \`dialog-*.png\`: the dialog with the three password fields;
- \`reveal-*.png\`: fields revealed (\`aria-pressed=true\`, input type becomes text);
- \`validation-min-*.png\` / \`validation-mismatch-*.png\` / \`validation-same-*.png\`:
  the three rules (shorter than 8, confirmation mismatch, new equals old), each error
  attached to its own field;
- \`success-*.png\`: success toast (other devices signed out, this device stays), dialog closed;
- \`failure-*.png\`: wrong current password (backend 401 + \`auth.wrong_password\`) stays
  inside the dialog; the global 401 handler does not bounce the page to \`/login\`.

Checks in \`report.json\`: the card follows the login-devices card; no username in it;
every field's \`aria-describedby\` resolves to the real error text with
\`aria-invalid\` / \`aria-required\`; invalid forms send nothing; the payload is exactly
\`{old_password, new_password}\`; success / failure toast copy; no horizontal overflow
and no unexpected console errors at 1440 / 390.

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

console.log(`saved ${report.screenshots.length} screenshots to ${path.relative(ROOT, OUT)}`);
