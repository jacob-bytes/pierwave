/**
 * P14.5「用户通知 Bot」的管理端设置区块 + 用户端「通知」卡的截图与运行时验收。
 *
 * 覆盖 / Covers:
 * - 管理端：Token 密码输入且不回显、已配置 / 未配置状态、用户名可空、启用开关；
 *   保存走现有通知表单（留空 Token 不提交）、后端错误 code 可见；
 * - 用户端未绑定：说明 + 连接按钮；点击生成绑定码（locale 跟随界面语言）；
 * - 绑定码弹窗：码、深链新窗口、复制、10 分钟提示、「我已连接」刷新；
 * - 503：不打开弹窗，卡片显示「通知暂未开放」；
 * - 已绑定：@username / 打码 chat、状态点、解绑二次确认、四类开关各自 PATCH；
 * - 开关失败：乐观更新回滚 + 提示；
 * - 1440 / 390、亮 / 暗，全程无横向溢出、无未预期 console 错误。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-user-telegram.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "user-telegram"),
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
const USERNAME = "kenji";
const BIND_CODE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const BOT_USERNAME = "PierWaveUserBot";
const DEEP_LINK = `https://t.me/${BOT_USERNAME}?start=${BIND_CODE}`;
const SERVER_ERROR = "无法写入设置，请稍后重试";

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function settingsFixture(opts = {}) {
  const configured = opts.configured !== false;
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
    alert_events: "server_offline,login_new_ip",
    alert_cooldown_secs: 600,
    user_bot_token: "",
    user_bot_has_token: configured,
    user_bot_username: configured ? BOT_USERNAME : "",
    user_bot_enabled: configured,
    backup_encrypt: true,
    fx_rates: "",
    fx_rates_updated_at: 0,
  };
}

function createSettingsState(opts = {}) {
  return {
    settings: settingsFixture(opts),
    patches: [],
    patchError: null,
  };
}

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: 12 * 1024 ** 3,
      quota_bytes: 50 * 1024 ** 3,
      quota_exceeded: false,
    },
    package: {
      name: "轻量 · 50G",
      traffic_limit: 50 * 1024 ** 3,
      expires_at: NOW + 26 * 86_400,
    },
    usage: {
      used_bytes: 12 * 1024 ** 3,
      remaining_bytes: 38 * 1024 ** 3,
      days_left: 26,
      status: "active",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86_400,
    },
    forward_limit: 0,
    forward_servers: [],
    packages: [],
    traffic: { today_bytes: 0, month_bytes: 12 * 1024 ** 3 },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

function createMeState(opts = {}) {
  return {
    bound: opts.bound === true,
    username:
      opts.bound === true && opts.maskOnly !== true ? "kenji_wave" : null,
    chat_masked: opts.bound === true ? "-10***90" : null,
    prefs: {
      renewal: true,
      login_new_ip: true,
      enforcement: true,
      leak: false,
    },
    bindCalls: [],
    prefCalls: [],
    unbindCalls: 0,
    telegramGets: 0,
    bindStatus: opts.bindStatus ?? 200,
    patchFailKind: opts.patchFailKind ?? null,
  };
}

function telegramPayload(state) {
  return {
    bound: state.bound,
    username: state.username,
    chat_masked: state.chat_masked,
    prefs: state.prefs,
  };
}

/* ------------------------------------------------------------------ */
/* API mocks                                                           */
/* ------------------------------------------------------------------ */

function commonAdmin(role) {
  return async (route, request, url, method) => {
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: role === "admin" ? "u-admin" : "u-kenji",
          username: role === "admin" ? "admin" : USERNAME,
          role,
          short_code: role === "admin" ? "ADMIN" : "d3adbeef01",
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
    return null;
  };
}

async function mockSettingsApi(page, state) {
  const common = commonAdmin("admin");
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const p = url.pathname;

    const handled = await common(route, request, url, method);
    if (handled !== null) return;

    if (p === "/api/v1/settings") {
      if (method === "PATCH") {
        const patch = request.postDataJSON() ?? {};
        state.patches.push(patch);
        if (state.patchError) {
          return json(
            route,
            { code: state.patchError, error: SERVER_ERROR },
            400,
          );
        }
        Object.assign(state.settings, patch);
        // 与后端一致：Token 不回显，只翻 has_token。
        if (typeof patch.user_bot_token === "string") {
          state.settings.user_bot_has_token = patch.user_bot_token !== "";
          state.settings.user_bot_token = "";
        }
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

async function mockMeApi(page, state) {
  const common = commonAdmin("user");
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const p = url.pathname;

    const handled = await common(route, request, url, method);
    if (handled !== null) return;

    if (p === "/api/v1/me/telegram") {
      if (method === "GET") {
        state.telegramGets += 1;
        return json(route, telegramPayload(state));
      }
      if (method === "DELETE") {
        state.unbindCalls += 1;
        state.bound = false;
        state.username = null;
        state.chat_masked = null;
        return json(route, { ok: true, bound: false, removed: 1 });
      }
    }
    if (p === "/api/v1/me/telegram/bind-code" && method === "POST") {
      const body = request.postDataJSON() ?? {};
      state.bindCalls.push(body);
      if (state.bindStatus === 503) {
        return json(
          route,
          {
            code: "me.telegram_bot_unavailable",
            error: "管理员尚未配置用户 Telegram Bot",
          },
          503,
        );
      }
      if (state.bindStatus !== 200) {
        return json(route, {}, state.bindStatus);
      }
      return json(route, {
        code: BIND_CODE,
        deep_link: DEEP_LINK,
        expires_at: NOW + 600,
      });
    }
    if (p === "/api/v1/me/telegram/prefs" && method === "PATCH") {
      const body = request.postDataJSON() ?? {};
      state.prefCalls.push(body);
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (body.kind === state.patchFailKind) {
        return json(route, { error: SERVER_ERROR }, 500);
      }
      state.prefs = { ...state.prefs, [body.kind]: body.enabled === true };
      return json(route, { ok: true, prefs: state.prefs });
    }

    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") return json(route, { days: [] });
    if (p === "/api/v1/me/node-usage") return json(route, { items: [] });
    if (p === "/api/v1/me/node-status") return json(route, { items: [] });
    if (p === "/api/v1/me/forward-traffic") return json(route, { days: [] });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
    if (p === "/api/v1/me/login-history") return json(route, { items: [] });
    if (p === "/api/v1/me/subscription/fetches") {
      return json(route, { last_fetched_at: null, items: [] });
    }
    if (p === "/api/v1/me/events") return json(route, { items: [] });
    if (p === "/api/v1/me/security/subscription-alert") {
      return json(route, {
        suspected: false,
        reasons: [],
        window_seconds: 600,
        distinct_ips: 0,
        fetch_count: 0,
        last_fetched_at: null,
      });
    }
    if (p === "/api/v1/me/forward-traffic") return json(route, { days: [] });
    return json(route, { items: [] });
  });
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const COPY = {
  "zh-CN": {
    settingsTitle: "用户通知 Bot",
    tokenConfigured: "已配置",
    tokenNotConfigured: "未配置",
    savedPlaceholder: "已保存，留空保持不变",
    username: "Bot 用户名",
    enabled: "启用用户通知",
    save: "保存",
    cardTitle: "通知",
    unboundDesc: "通过 Telegram 接收续费与安全提醒",
    connect: "连接 Telegram",
    unavailable: "通知暂未开放",
    bindTitle: "连接 Telegram",
    open: "打开 Telegram",
    copy: "复制 绑定码",
    done: "我已连接",
    notYet: "还没有检测到连接",
    connected: "已连接",
    unbind: "解绑",
    unbindTitle: "解绑 Telegram？",
    unbindConfirm: "确认解绑",
    prefs: {
      renewal: "续费提醒",
      login_new_ip: "新 IP 登录",
      enforcement: "断流 / 恢复",
      leak: "订阅泄露",
    },
    prefError: "通知开关保存失败，已恢复原状态",
  },
  en: {
    settingsTitle: "Member bot",
    tokenConfigured: "Configured",
    tokenNotConfigured: "Not configured",
    savedPlaceholder: "Saved; leave empty to keep it",
    username: "Bot username",
    enabled: "Enable member notifications",
    save: "Save",
    cardTitle: "Notifications",
    unboundDesc: "Get renewal and security reminders on Telegram",
    connect: "Connect Telegram",
    unavailable: "Notifications are not available yet",
    bindTitle: "Connect Telegram",
    open: "Open Telegram",
    copy: "Copy bind code",
    done: "I've connected",
    notYet: "No connection detected",
    connected: "Connected",
    unbind: "Unbind",
    unbindTitle: "Unbind Telegram?",
    unbindConfirm: "Unbind",
    prefs: {
      renewal: "Renewal reminders",
      login_new_ip: "New IP sign-in",
      enforcement: "Cut-off / restore",
      leak: "Subscription leak",
    },
    prefError:
      "Could not save the notification setting; the previous state was restored.",
  },
};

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
}

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: HEADLESS,
  args: ["--disable-gpu"],
});

async function newPage({ width, height, theme, locale, state, kind }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: BASE,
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
  if (kind === "settings") await mockSettingsApi(page, state);
  else await mockMeApi(page, state);
  return { context, page, pageErrors, consoleErrors };
}

async function settle(page) {
  await page.waitForTimeout(350);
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

async function screenshot(page, file, locator) {
  if (locator) {
    await locator.screenshot({ path: path.join(OUT, file) });
  } else {
    await page.screenshot({ path: path.join(OUT, file) });
  }
  report.screenshots.push(file);
}

function assertNoOverflow(label, size, box) {
  check(
    `${label}: no page horizontal overflow`,
    size.scrollWidth <= size.innerWidth + 1 &&
      (size.mainScrollWidth ?? 0) <= (size.mainClientWidth ?? 0) + 1,
    JSON.stringify(size),
  );
  check(
    `${label}: card fits the viewport horizontally`,
    Boolean(box && box.x >= 0 && box.x + box.width <= size.innerWidth + 1),
    JSON.stringify(box),
  );
}

function ignoreExpectedConsoleErrors(messages, expectedFailure) {
  return messages.filter(
    (message) =>
      !(expectedFailure && /Failed to load resource/i.test(message)),
  );
}

/* ------------------------------------------------------------------ */
/* 管理端设置                                                          */
/* ------------------------------------------------------------------ */

const SETTINGS_BLOCK = '[data-slot="settings-user-bot"]';
const SETTINGS_SAVE =
  '[data-slot="settings-savebar"]:visible button[type="submit"]';

async function gotoAlertsSettings(page) {
  await page.goto(`${BASE}/settings?tab=alerts`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector(SETTINGS_BLOCK, { timeout: 15_000 });
  await page.locator(SETTINGS_BLOCK).waitFor({ state: "visible" });
}

async function userBotText(page) {
  return (await page.locator(SETTINGS_BLOCK).innerText())
    .replace(/\s+/g, " ")
    .trim();
}

async function runSettingsShot({ width, height, theme, locale, configured }) {
  const label = `settings ${locale} ${width}x${height} ${theme}${configured ? "" : " unconfigured"}`;
  const copy = COPY[locale];
  const state = createSettingsState({ configured });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "settings",
  });
  try {
    await gotoAlertsSettings(page);
    await settle(page);

    const block = page.locator(SETTINGS_BLOCK);
    const text = await userBotText(page);
    const size = await pageSize(page);
    const box = await block.boundingBox();
    report.metrics[
      `settings-${configured ? "configured" : "unconfigured"}-${locale}-${width}-${theme}`
    ] = { text, size, box, configured };

    check(`${label}: block title`, text.includes(copy.settingsTitle), text);
    check(
      `${label}: separation from the admin alert bot is stated`,
      locale === "en"
        ? text.toLowerCase().includes("separate from the admin alert bot")
        : text.includes("独立于管理员告警 Bot"),
      text,
    );
    check(
      `${label}: disabled members see the unavailable wording in the description`,
      locale === "en"
        ? text.toLowerCase().includes("notifications unavailable")
        : text.includes("通知未开放"),
      text,
    );

    const token = page.locator("#settings-user-bot-token");
    check(
      `${label}: token field is a password input`,
      (await token.getAttribute("type")) === "password",
      String(await token.getAttribute("type")),
    );
    check(
      `${label}: saved token is never echoed`,
      (await token.inputValue()) === "",
      JSON.stringify(await token.inputValue()),
    );

    const username = page.locator("#settings-user-bot-username");
    const enabled = page.locator("#settings-user-bot-enabled");
    if (configured) {
      check(`${label}: configured status`, text.includes(copy.tokenConfigured), text);
      check(
        `${label}: saved placeholder`,
        (await token.getAttribute("placeholder")) === copy.savedPlaceholder,
        String(await token.getAttribute("placeholder")),
      );
      check(
        `${label}: username is shown`,
        (await username.inputValue()) === BOT_USERNAME,
        await username.inputValue(),
      );
      check(
        `${label}: switch is on`,
        (await enabled.getAttribute("aria-checked")) === "true",
        String(await enabled.getAttribute("aria-checked")),
      );
    } else {
      check(
        `${label}: unconfigured status`,
        text.includes(copy.tokenNotConfigured),
        text,
      );
      check(
        `${label}: unconfigured placeholder is the input example`,
        (await token.getAttribute("placeholder")) === "123456789:AA...",
        String(await token.getAttribute("placeholder")),
      );
      check(
        `${label}: username is empty`,
        (await username.inputValue()) === "",
        await username.inputValue(),
      );
      check(
        `${label}: switch is off`,
        (await enabled.getAttribute("aria-checked")) === "false",
        String(await enabled.getAttribute("aria-checked")),
      );
    }

    assertNoOverflow(label, size, box);
    check(
      `${label}: card width is usable at this viewport`,
      (box?.width ?? 0) >= Math.min(300, width - 32),
      JSON.stringify(box),
    );
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );

    await screenshot(
      page,
      `settings-user-bot-${width}-${theme}${locale === "en" ? "-en" : ""}${configured ? "" : "-unconfigured"}.png`,
      block,
    );
  } finally {
    await context.close();
  }
}

async function runSettingsSave({ width, height, theme, locale }) {
  const label = `settings save ${locale} ${width}x${height} ${theme}`;
  const state = createSettingsState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "settings",
  });
  try {
    await gotoAlertsSettings(page);
    await settle(page);

    await page.locator("#settings-user-bot-username").fill("  @PierWaveMemberBot  ");
    await page.locator("#settings-user-bot-enabled").click();
    await page.waitForTimeout(100);
    await page.locator(SETTINGS_SAVE).click();
    // 等 PATCH 返回并重置表单。
    await page.waitForTimeout(600);

    const patch = state.patches.at(-1) ?? {};
    check(`${label}: save went through the existing alerts form`, state.patches.length === 1, String(state.patches.length));
    check(
      `${label}: blank token is omitted (keeps the saved secret)`,
      Object.hasOwn(patch, "user_bot_token") === false,
      JSON.stringify(patch),
    );
    check(
      `${label}: username is normalized without @`,
      patch.user_bot_username === "PierWaveMemberBot",
      JSON.stringify(patch.user_bot_username),
    );
    check(
      `${label}: enabled switch is submitted`,
      patch.user_bot_enabled === false,
      JSON.stringify(patch.user_bot_enabled),
    );
    check(
      `${label}: other alert keys stay in the same payload`,
      typeof patch.alert_cooldown_secs === "number" &&
        typeof patch.alert_events === "string",
      JSON.stringify(patch),
    );

    const size = await pageSize(page);
    const box = await page.locator(SETTINGS_BLOCK).boundingBox();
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

async function runSettingsError({ width, height, theme, locale }) {
  const label = `settings error ${locale} ${width}x${height} ${theme}`;
  const state = createSettingsState();
  state.patchError = "settings.user_bot_username_invalid";
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "settings",
  });
  try {
    await gotoAlertsSettings(page);
    await settle(page);
    await page.locator("#settings-user-bot-username").fill("bad name");
    // 前端 schema 也会拦；这里改成合法值，让请求真正到达后端并返回 code。
    await page.locator("#settings-user-bot-username").fill("PierWaveMemberBot");
    await page.locator(SETTINGS_SAVE).click();
    await page.waitForTimeout(700);

    const text = await userBotText(page);
    check(
      `${label}: backend code is visible`,
      text.includes("settings.user_bot_username_invalid"),
      text,
    );
    check(
      `${label}: backend saves were attempted`,
      state.patches.length === 1,
      String(state.patches.length),
    );
    const size = await pageSize(page);
    const box = await page.locator(SETTINGS_BLOCK).boundingBox();
    assertNoOverflow(label, size, box);
    await screenshot(page, `settings-user-bot-error-${width}-${theme}.png`, page.locator(SETTINGS_BLOCK));
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      ignoreExpectedConsoleErrors(consoleErrors, true).length === 0,
      consoleErrors.join(" | ") || "none",
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 用户端「通知」卡                                                    */
/* ------------------------------------------------------------------ */

const CARD = '[data-slot="me-telegram-card"]';
const CONNECT = '[data-slot="me-telegram-connect"]';
const UNAVAILABLE = '[data-slot="me-telegram-unavailable"]';
const DIALOG = '[role="dialog"][data-slot="dialog-content"]';
const PREF = '[data-slot="me-telegram-pref"]';

async function gotoMe(page) {
  await page.goto(`${BASE}/me`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(CARD, { timeout: 15_000 });
  await page.locator(CARD).waitFor({ state: "visible" });
}

async function cardBox(page) {
  return page.locator(CARD).boundingBox();
}

async function cardText(page) {
  return (await page.locator(CARD).innerText()).replace(/\s+/g, " ").trim();
}

async function runUnbound({ width, height, theme, locale }) {
  const label = `unbound ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    const text = await cardText(page);
    const size = await pageSize(page);
    const box = await cardBox(page);
    report.metrics[`unbound-${locale}-${width}-${theme}`] = { text, size, box };

    check(`${label}: card title`, text.includes(copy.cardTitle), text);
    check(`${label}: unbound description`, text.includes(copy.unboundDesc), text);
    check(
      `${label}: connect action`,
      (await page.getByRole("button", { name: copy.connect }).count()) === 1,
      text,
    );
    check(
      `${label}: no switches before binding`,
      (await page.locator(PREF).count()) === 0,
      "prefs",
    );
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(
      page,
      `me-telegram-unbound-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
      page.locator(CARD),
    );
  } finally {
    await context.close();
  }
}

async function runBindDialog({ width, height, theme, locale, keyboard = false }) {
  const label = `bind dialog ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    const connect = page.getByRole("button", { name: copy.connect });
    if (keyboard) {
      await connect.focus();
      await page.keyboard.press("Enter");
    } else {
      await connect.click();
    }
    await page.waitForSelector(DIALOG, { timeout: 5_000 });
    await page.waitForTimeout(300);

    check(
      `${label}: bind request carries the UI locale`,
      state.bindCalls.length === 1 &&
        state.bindCalls[0].locale === locale,
      JSON.stringify(state.bindCalls),
    );

    const dialog = page.locator(DIALOG);
    const text = (await dialog.innerText()).replace(/\s+/g, " ").trim();
    check(`${label}: dialog title`, text.includes(copy.bindTitle), text);
    check(
      `${label}: ten-minute validity is stated`,
      locale === "en" ? text.includes("10 minutes") : text.includes("10 分钟"),
      text,
    );

    const codeText = (
      (await page.locator('[data-slot="me-telegram-code"]').innerText()) ?? ""
    ).trim();
    check(
      `${label}: full code is visible (grouped for reading)`,
      codeText.replace(/\s/g, "") === BIND_CODE,
      codeText,
    );

    const link = page.locator('[data-slot="me-telegram-deep-link"]');
    check(
      `${label}: deep link target`,
      (await link.getAttribute("href")) === DEEP_LINK,
      String(await link.getAttribute("href")),
    );
    check(
      `${label}: deep link opens a new window`,
      (await link.getAttribute("target")) === "_blank" &&
        ((await link.getAttribute("rel")) ?? "").includes("noopener"),
      `${await link.getAttribute("target")} / ${await link.getAttribute("rel")}`,
    );

    const copyButton = dialog.getByRole("button", {
      name: new RegExp(`${COPY["zh-CN"].copy}|${COPY.en.copy}`, "i"),
    });
    check(
      `${label}: copy action exists`,
      (await copyButton.count()) === 1,
      String(await copyButton.count()),
    );
    if ((await copyButton.count()) === 1) {
      await copyButton.click();
      await page.waitForTimeout(200);
      const clipboard = await page.evaluate(() => navigator.clipboard.readText());
      check(`${label}: copied value is the raw code`, clipboard === BIND_CODE, clipboard);
    }

    if (keyboard) {
      const inside = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]');
        return dialog ? dialog.contains(document.activeElement) : false;
      });
      check(`${label}: focus moves into the dialog`, inside, "focus");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      const restored = await page.evaluate(
        () =>
          document.querySelector('[data-slot="me-telegram-connect"]') ===
          document.activeElement,
      );
      check(`${label}: Escape returns focus to the connect button`, restored, "focus return");
      // 重新打开，继续验证「我已连接」。
      await page.keyboard.press("Enter");
      await page.waitForSelector(DIALOG, { timeout: 5_000 });
      await page.waitForTimeout(300);
    }

    // 模拟用户在 Telegram 里完成了绑定，再点「我已连接」。
    state.bound = true;
    state.username = "kenji_wave";
    state.chat_masked = "-10***90";
    await page.locator('[data-slot="me-telegram-check"]').click();
    await page.waitForTimeout(500);
    check(
      `${label}: confirm refreshes the binding`,
      state.telegramGets >= 2,
      String(state.telegramGets),
    );
    check(
      `${label}: dialog closes after a successful refresh`,
      (await page.locator(DIALOG).count()) === 0,
      "dialog",
    );
    const after = await cardText(page);
    check(
      `${label}: card switches to the bound state`,
      after.includes("@kenji_wave") && after.includes(copy.connected),
      after,
    );

    const size = await pageSize(page);
    const box = await cardBox(page);
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(
      page,
      `me-telegram-bound-after-confirm-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
      page.locator(CARD),
    );
  } finally {
    await context.close();
  }
}

async function runBindDialogShot({ width, height, theme, locale }) {
  const label = `bind dialog shot ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState();
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    await page.getByRole("button", { name: copy.connect }).click();
    await page.waitForSelector(DIALOG, { timeout: 5_000 });
    await page.waitForTimeout(300);
    const size = await pageSize(page);
    const box = await page.locator(DIALOG).boundingBox();
    check(`${label}: dialog is usable at 390`, (box?.width ?? 0) >= Math.min(300, width - 32), JSON.stringify(box));
    check(
      `${label}: dialog fits the viewport`,
      Boolean(box && box.x >= 0 && box.x + box.width <= size.innerWidth + 1),
      JSON.stringify(box),
    );
    assertNoOverflow(label, size, await cardBox(page));
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no console errors`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(
      page,
      `me-telegram-bind-dialog-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
      page.locator(DIALOG),
    );
  } finally {
    await context.close();
  }
}

async function runUnavailable({ width, height, theme, locale }) {
  const label = `503 ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState({ bindStatus: 503 });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    await page.getByRole("button", { name: copy.connect }).click();
    await page.waitForSelector(UNAVAILABLE, { timeout: 5_000 });
    await page.waitForTimeout(250);
    const text = (await page.locator(UNAVAILABLE).innerText())
      .replace(/\s+/g, " ")
      .trim();
    check(`${label}: unavailable wording`, text.includes(copy.unavailable), text);
    check(
      `${label}: no broken deep link dialog`,
      (await page.locator(DIALOG).count()) === 0,
      "dialog",
    );
    check(
      `${label}: 503 was requested`,
      state.bindCalls.length === 1,
      JSON.stringify(state.bindCalls),
    );
    const size = await pageSize(page);
    const box = await cardBox(page);
    assertNoOverflow(label, size, box);
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      ignoreExpectedConsoleErrors(consoleErrors, true).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(
      page,
      `me-telegram-unavailable-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
      page.locator(CARD),
    );
  } finally {
    await context.close();
  }
}

async function readPrefs(page) {
  return page.locator(PREF).evaluateAll((nodes) =>
    nodes.map((node) => ({
      kind: node.getAttribute("data-kind"),
      checked: node.getAttribute("data-checked"),
      aria:
        node.querySelector('[data-slot="switch"]')?.getAttribute("aria-checked") ??
        null,
      text: node.innerText.replace(/\s+/g, " ").trim(),
    })),
  );
}

async function runBound({ width, height, theme, locale, maskOnly = false }) {
  const label = `bound${maskOnly ? " chat-mask" : ""} ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState({ bound: true, maskOnly });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    const text = await cardText(page);
    const size = await pageSize(page);
    const box = await cardBox(page);
    report.metrics[`bound-${locale}-${width}-${theme}`] = { text, size, box };

    check(
      `${label}: identity falls back to the masked chat`,
      maskOnly
        ? text.includes("-10***90") && !text.includes("@kenji_wave")
        : text.includes("@kenji_wave"),
      text,
    );
    check(`${label}: connected state`, text.includes(copy.connected), text);
    check(
      `${label}: status dot is visible`,
      (await page.locator(`${CARD} [data-slot="status-dot"]`).count()) === 1,
      "dot",
    );

    const prefs = await readPrefs(page);
    check(`${label}: exactly four switches`, prefs.length === 4, JSON.stringify(prefs));
    check(
      `${label}: switch kinds are the contract order`,
      prefs.map((pref) => pref.kind).join(",") ===
        "renewal,login_new_ip,enforcement,leak",
      prefs.map((pref) => pref.kind).join(","),
    );
    for (const kind of ["renewal", "login_new_ip", "enforcement", "leak"]) {
      const row = prefs.find((pref) => pref.kind === kind);
      check(
        `${label}: ${kind} label`,
        row?.text.includes(copy.prefs[kind]) === true,
        row?.text ?? "missing",
      );
      check(
        `${label}: ${kind} state matches the fixture`,
        row?.aria === (kind === "leak" ? "false" : "true"),
        JSON.stringify(row),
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
      `me-telegram-bound-${width}-${theme}${locale === "en" ? "-en" : ""}${maskOnly ? "-chat-mask" : ""}.png`,
      page.locator(CARD),
    );
    await screenshot(
      page,
      `me-telegram-switches-${width}-${theme}${locale === "en" ? "-en" : ""}${maskOnly ? "-chat-mask" : ""}.png`,
      page.locator(CARD).locator('[role="group"]'),
    );
  } finally {
    await context.close();
  }
}

async function runBindError({ width, height, theme, locale }) {
  const label = `bind error ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState({ bindStatus: 500 });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    await page.getByRole("button", { name: copy.connect }).click();
    await page.waitForSelector('[data-slot="me-telegram-bind-error"]', {
      timeout: 5_000,
    });
    await page.waitForTimeout(250);
    const text = (
      await page.locator('[data-slot="me-telegram-bind-error"]').innerText()
    )
      .replace(/\s+/g, " ")
      .trim();
    check(`${label}: failure is shown inline`, text.length > 0, text);
    check(
      `${label}: no dialog for a failed request`,
      (await page.locator(DIALOG).count()) === 0,
      "dialog",
    );
    const toastText = (
      await page.locator("[data-sonner-toast]").first().innerText()
    )
      .replace(/\s+/g, " ")
      .trim();
    check(`${label}: failure toast`, toastText.length > 0, toastText);
    const size = await pageSize(page);
    assertNoOverflow(label, size, await cardBox(page));
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      ignoreExpectedConsoleErrors(consoleErrors, true).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(page, `me-telegram-bind-error-${width}-${theme}.png`, page.locator(CARD));
  } finally {
    await context.close();
  }
}

async function runPrefToggle({ width, height, theme, locale }) {
  const label = `pref toggle ${locale} ${width}x${height} ${theme}`;
  const state = createMeState({ bound: true });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    const leak = page.locator(`${PREF}[data-kind="leak"] [data-slot="switch"]`);
    await leak.click();
    await page.waitForTimeout(400);

    check(
      `${label}: one PATCH per toggle`,
      state.prefCalls.length === 1,
      JSON.stringify(state.prefCalls),
    );
    check(
      `${label}: PATCH payload carries kind + enabled`,
      state.prefCalls[0]?.kind === "leak" && state.prefCalls[0]?.enabled === true,
      JSON.stringify(state.prefCalls[0]),
    );
    check(
      `${label}: switch is now on`,
      (await leak.getAttribute("aria-checked")) === "true",
      String(await leak.getAttribute("aria-checked")),
    );
    check(
      `${label}: server state is updated`,
      state.prefs.leak === true,
      JSON.stringify(state.prefs),
    );

    // 再关回去，断言方向也能正确提交。
    await leak.click();
    await page.waitForTimeout(400);
    check(
      `${label}: toggling back sends enabled=false`,
      state.prefCalls.length === 2 && state.prefCalls[1]?.enabled === false,
      JSON.stringify(state.prefCalls),
    );
    check(
      `${label}: switch is off again`,
      (await leak.getAttribute("aria-checked")) === "false",
      String(await leak.getAttribute("aria-checked")),
    );

    const size = await pageSize(page);
    assertNoOverflow(label, size, await cardBox(page));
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

async function runPrefRollback({ width, height, theme, locale }) {
  const label = `pref rollback ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState({ bound: true, patchFailKind: "renewal" });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    const renewal = page.locator(
      `${PREF}[data-kind="renewal"] [data-slot="switch"]`,
    );
    check(
      `${label}: starts on`,
      (await renewal.getAttribute("aria-checked")) === "true",
      String(await renewal.getAttribute("aria-checked")),
    );
    await renewal.click();
    // 乐观更新先变 false，请求失败后回滚到 true。
    await page.waitForTimeout(500);

    check(
      `${label}: failure was requested`,
      state.prefCalls.length === 1 &&
        state.prefCalls[0].kind === "renewal" &&
        state.prefCalls[0].enabled === false,
      JSON.stringify(state.prefCalls),
    );
    check(
      `${label}: server value is unchanged`,
      state.prefs.renewal === true,
      JSON.stringify(state.prefs),
    );
    check(
      `${label}: switch rolled back to on`,
      (await renewal.getAttribute("aria-checked")) === "true",
      String(await renewal.getAttribute("aria-checked")),
    );
    const toastText = (
      await page.locator("[data-sonner-toast]").first().innerText()
    )
      .replace(/\s+/g, " ")
      .trim();
    check(`${label}: rollback toast`, toastText.includes(copy.prefError), toastText);

    const size = await pageSize(page);
    assertNoOverflow(label, size, await cardBox(page));
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      ignoreExpectedConsoleErrors(consoleErrors, true).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(page, `me-telegram-pref-rollback-${width}-${theme}.png`);
  } finally {
    await context.close();
  }
}

async function runUnbind({ width, height, theme, locale }) {
  const label = `unbind ${locale} ${width}x${height} ${theme}`;
  const copy = COPY[locale];
  const state = createMeState({ bound: true });
  const { context, page, pageErrors, consoleErrors } = await newPage({
    width,
    height,
    theme,
    locale,
    state,
    kind: "me",
  });
  try {
    await gotoMe(page);
    await settle(page);
    await page.getByRole("button", { name: copy.unbind, exact: true }).click();
    await page.waitForSelector('[role="alertdialog"]', { timeout: 5_000 });
    await page.waitForTimeout(250);
    const dialog = page.locator('[role="alertdialog"]');
    const text = (await dialog.innerText()).replace(/\s+/g, " ").trim();
    check(`${label}: confirmation title`, text.includes(copy.unbindTitle), text);
    check(
      `${label}: confirmation names the consequence`,
      locale === "en"
        ? text.includes("stop receiving")
        : text.includes("不再接收"),
      text,
    );
    await screenshot(
      page,
      `me-telegram-unbind-confirm-${width}-${theme}${locale === "en" ? "-en" : ""}.png`,
    );

    await page
      .getByRole("button", { name: copy.unbindConfirm, exact: true })
      .click();
    await page.waitForTimeout(600);
    check(`${label}: DELETE was called`, state.unbindCalls === 1, String(state.unbindCalls));
    check(
      `${label}: card returns to unbound`,
      (await page.getByRole("button", { name: copy.connect }).count()) === 1,
      "unbound",
    );
    check(
      `${label}: switches are gone`,
      (await page.locator(PREF).count()) === 0,
      "prefs",
    );

    const size = await pageSize(page);
    assertNoOverflow(label, size, await cardBox(page));
    check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(" | ") || "none");
    check(
      `${label}: no unexpected console errors`,
      ignoreExpectedConsoleErrors(consoleErrors, true).length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await screenshot(page, `me-telegram-unbound-after-${width}-${theme}.png`, page.locator(CARD));
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 运行                                                                */
/* ------------------------------------------------------------------ */

const scenarios = [];
for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  for (const theme of ["light", "dark"]) {
    scenarios.push({ kind: "settings", ...viewport, theme, locale: "zh-CN", configured: true });
    scenarios.push({ kind: "unbound", ...viewport, theme, locale: "zh-CN" });
    scenarios.push({ kind: "bound", ...viewport, theme, locale: "zh-CN" });
  }
}
scenarios.push({ kind: "settings", width: 390, height: 844, theme: "light", locale: "en", configured: true });
scenarios.push({ kind: "settings", width: 1440, height: 1000, theme: "light", locale: "zh-CN", configured: false });
scenarios.push({ kind: "settings-save", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "settings-error", width: 1440, height: 1000, theme: "dark", locale: "zh-CN" });
scenarios.push({ kind: "bind-shot", width: 1440, height: 1000, theme: "dark", locale: "zh-CN" });
scenarios.push({ kind: "bind-shot", width: 390, height: 844, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "bind-shot", width: 390, height: 844, theme: "dark", locale: "en" });
scenarios.push({ kind: "bind", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "bind", width: 390, height: 844, theme: "dark", locale: "zh-CN", keyboard: true });
scenarios.push({ kind: "unavailable", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "unavailable", width: 390, height: 844, theme: "dark", locale: "zh-CN" });
scenarios.push({ kind: "bind-error", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "bound", width: 1440, height: 1000, theme: "light", locale: "zh-CN", maskOnly: true });
scenarios.push({ kind: "bound", width: 390, height: 844, theme: "dark", locale: "en", maskOnly: true });
scenarios.push({ kind: "pref-toggle", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "pref-rollback", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "unbind", width: 1440, height: 1000, theme: "light", locale: "zh-CN" });
scenarios.push({ kind: "unbind", width: 390, height: 844, theme: "dark", locale: "zh-CN" });

const only = process.env.ONLY ?? "";
const selected =
  only === ""
    ? scenarios
    : scenarios.filter((scenario) =>
        `${scenario.kind} ${scenario.locale ?? ""} ${scenario.theme ?? ""} ${scenario.maskOnly ? "chat-mask" : ""}`.includes(
          only,
        ),
      );

try {
  for (const scenario of selected) {
    if (scenario.kind === "settings") {
      await runSettingsShot(scenario);
    } else if (scenario.kind === "settings-save") {
      await runSettingsSave(scenario);
    } else if (scenario.kind === "settings-error") {
      await runSettingsError(scenario);
    } else if (scenario.kind === "unbound") {
      await runUnbound(scenario);
    } else if (scenario.kind === "bind-shot") {
      await runBindDialogShot(scenario);
    } else if (scenario.kind === "bind") {
      await runBindDialog(scenario);
    } else if (scenario.kind === "unavailable") {
      await runUnavailable(scenario);
    } else if (scenario.kind === "bind-error") {
      await runBindError(scenario);
    } else if (scenario.kind === "bound") {
      await runBound(scenario);
    } else if (scenario.kind === "pref-toggle") {
      await runPrefToggle(scenario);
    } else if (scenario.kind === "pref-rollback") {
      await runPrefRollback(scenario);
    } else {
      await runUnbind(scenario);
    }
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
  `# 用户通知 Bot：管理端设置 + 用户端「通知」卡验收截图

**中文**：管理端在设置 →「通知」里新增独立的「用户通知 Bot」区块（与管理员
告警 Bot 分开）：Token 密码输入且不回显，只显示已配置 / 未配置；用户名可空
（空 = 自动获取）；启用开关随现有通知表单保存，错误显示后端 code。用户端
\`/me\` 概览在「账户动态」之后新增「通知」卡：未绑定时通过按钮生成 10 分钟
单次绑定码并展示深链 / 复制；已绑定显示 \`@username\`（缺失时 chat 打码）、
状态点、解绑二次确认与四个通知开关，切换失败会回滚。

- \`settings-user-bot-*.png\`：管理端区块（1440 / 390、亮 / 暗，含英文与未配置态）；
- \`settings-user-bot-error-*.png\`：保存失败时展示后端 code；
- \`me-telegram-unbound-*.png\`：未绑定；
- \`me-telegram-bind-dialog-*.png\`：绑定码弹窗（码、深链、复制、10 分钟提示）；
- \`me-telegram-bound-*.png\` / \`me-telegram-switches-*.png\`：已绑定与四个开关；
- \`me-telegram-unbind-confirm-*.png\`：解绑二次确认；
- \`me-telegram-unavailable-*.png\`：503「通知暂未开放」；
- \`me-telegram-pref-rollback-*.png\`：开关失败回滚。

\`report.json\` 断言：Token 不回显 / 留空不提交、用户名去 @、启用开关提交；
深链指向 \`t.me/<bot>?start=<code>\` 且新窗口打开、复制得到原始 code、
「我已连接」刷新后进入已绑定；四个开关各发一次 PATCH、失败回滚并提示；
503 不打开弹窗；1440 / 390 无横向溢出、无未预期 console 错误。

**English**: The admin settings "Notifications" tab gains a separate "Member bot"
section (distinct from the admin alert bot): the token is a password field and is
never echoed (only configured / not configured), the username may be empty
(auto-fetched), and the enable switch saves with the existing notifications form
with backend codes shown on error. \`/me\` gains a "Notifications" card after
"Account activity": unbound shows a connect action that creates a single-use
10-minute bind code with a deep link and copy; bound shows \`@username\` (masked
chat when missing), a status dot, unbind confirmation and four notification
switches whose failures roll back.

Checks in \`report.json\`: token never echoed and blank is omitted; username
normalized without @; enable submitted; deep link points at
\`t.me/<bot>?start=<code>\` and opens a new window; copying yields the raw code;
"I've connected" refreshes into the bound state; each switch sends one PATCH and
failures roll back with a toast; 503 opens no dialog; no horizontal overflow and
no unexpected console errors at 1440 / 390.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failures.length}/${report.checks.length} passed
`,
);

if (failures.length > 0) {
  console.error(`✗ user-telegram acceptance: ${failures.length} check(s) failed`);
  for (const failure of failures) {
    console.error(`  - ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `✓ user-telegram acceptance: ${report.checks.length} checks, ${report.screenshots.length} screenshots → ${path.relative(ROOT, OUT)}`,
  );
}
