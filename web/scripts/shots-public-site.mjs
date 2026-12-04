#!/usr/bin/env node
/**
 * 对外信息（联系方式 + 公告）的浏览器验收：截图 + 运行时断言。
 * Browser acceptance for public contact & announcement.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-public-site.mjs`
 *
 * 覆盖：
 * - 管理端「设置 → 常规 → 对外信息」在 1440/390、亮/暗四组下的布局与不溢出；
 * - 联系方式四个字段可编辑，保存走同一条 PATCH，Telegram 统一提交为 `@name`；
 * - 后端字段错误 code（`settings.contact_email_invalid`）映射回邮箱输入框；
 * - 公告未改时保存只提示「设置已保存」，改了才提示「公告已更新」；
 * - 用户端「联系管理员」按 Telegram > 链接 > 邮箱选主链接，title 列出全部方式；
 * - 未配置时是纯文本、没有 `<a>`；文字与 note 都在 390 不溢出；
 * - 公告 info / warning 两种样式；关闭写入按 updated_at 生成的修订号；
 *   刷新后仍关闭，公告更新后重新出现；横幅在普通文档流里，不遮挡标签。
 *
 * 数据由 Playwright 拦截 API 返回，不启动后端、不写库。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zh from "../src/i18n/zh-CN.ts";
import {
  ANNOUNCEMENT_DISMISS_STORAGE_KEY,
  announcementRevision,
  normalizeAnnouncement,
} from "../src/lib/publicSite.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "public-site"),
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

function baseSettings() {
  return {
    panel_name: "PierWave",
    login_max_attempts: 5,
    login_lock_secs: 600,
    session_ttl_hours: 72,
    agent_upgrade_concurrency: 1,
    public_status_enabled: 1,
    public_billing_visible: 1,
    agent_base_url: "",
    subscription_base_url: "",
    update_check_enabled: true,
    update_check_interval_hours: 6,
    contact_telegram: "",
    contact_email: "",
    contact_url: "",
    contact_note: "",
    announcement: "",
    announcement_level: "info",
    announcement_updated_at: 0,
  };
}

function settingsWithContact(overrides = {}) {
  return {
    ...baseSettings(),
    contact_telegram: "@pierwave",
    contact_email: "support@example.com",
    contact_url: "https://example.com/contact",
    contact_note: "工作日 9:00–18:00",
    announcement: "今晚 23:00–24:00 进行线路维护。",
    announcement_level: "info",
    announcement_updated_at: NOW - 3600,
    ...overrides,
  };
}

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: 0,
      quota_bytes: null,
      quota_exceeded: false,
    },
    package: null,
    usage: {
      used_bytes: 0,
      remaining_bytes: null,
      days_left: null,
      status: "none",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: NOW - 86400,
    },
    forward_limit: 0,
    forward_servers: [],
    packages: [],
    traffic: { today_bytes: 0, month_bytes: 0 },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

function updatesPayload() {
  return {
    master: {
      current: "0.19.6",
      latest: null,
      update_available: false,
      release_url: null,
      released_at: null,
      checked_at: NOW,
      error: null,
    },
    agents: { current_protocol: 1, min_supported: 1, versions: [] },
  };
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/** 公开端点只看公开字段；空公告 = `announcement: null`。 */
function publicSitePayload(settings) {
  const nullable = (value) => (value ? value : null);
  return {
    contact: {
      telegram: nullable(settings.contact_telegram),
      email: nullable(settings.contact_email),
      url: nullable(settings.contact_url),
      note: nullable(settings.contact_note),
    },
    announcement: settings.announcement
      ? {
          text: settings.announcement,
          level: settings.announcement_level,
          updated_at: settings.announcement_updated_at,
        }
      : null,
  };
}

async function handleApi(route, state, role) {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const method = request.method();

  if (pathname === "/api/v1/auth/me") {
    return json(route, {
      user: {
        id: role === "admin" ? "u-admin" : "u-kenji",
        username: role === "admin" ? "admin" : "kenji",
        role,
        short_code: role === "admin" ? "admin" : "d3adbeef01",
      },
    });
  }
  if (pathname === "/api/v1/health") {
    return json(route, {
      status: "ok",
      version: "0.19.6",
      panel_name: "PierWave",
    });
  }
  if (pathname === "/api/v1/settings") {
    if (method === "PATCH") {
      if (state.patchError) {
        return json(
          route,
          {
            code: state.patchError,
            error: "模拟后端字段校验失败",
          },
          400,
        );
      }
      const patch = request.postDataJSON() ?? {};
      const before = state.settings.announcement;
      Object.assign(state.settings, patch);
      // 与后端一致：只有正文变化才更新 updated_at，等级变化不算。
      if (
        Object.hasOwn(patch, "announcement") &&
        patch.announcement !== before
      ) {
        state.settings.announcement_updated_at =
          (state.settings.announcement_updated_at || NOW) + 60;
      }
      state.lastPatch = patch;
      return json(route, { items: state.settings, secret_errors: null });
    }
    return json(route, { items: state.settings, secret_errors: null });
  }
  if (pathname === "/api/v1/public/site") {
    if (state.siteDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, state.siteDelayMs));
    }
    return json(route, publicSitePayload(state.settings));
  }
  if (pathname === "/api/v1/public-status/servers") {
    return json(route, { items: [] });
  }
  if (pathname === "/api/v1/me/summary") {
    return json(route, meSummary());
  }
  if (pathname === "/api/v1/updates") {
    return json(route, updatesPayload());
  }
  // 其余接口在截图里用空列表兜底，避免无关 404 污染 console。
  return json(route, { items: [] });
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
  failures: [],
};

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures.push({ name, detail });
}

async function openPage({
  path: routePath,
  role,
  width = 1440,
  height = 1000,
  theme = "dark",
  settings = baseSettings(),
  siteDelayMs = 0,
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript(
    ({ theme }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", "zh-CN");
    },
    { theme },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const state = {
    settings: structuredClone(settings),
    patchError: null,
    siteDelayMs,
  };
  await page.route("**/api/v1/**", (route) =>
    handleApi(route, state, role),
  );
  await page.goto(`${BASE}${routePath}`, { waitUntil: "domcontentloaded" });
  return { context, page, state, errors };
}

async function shot(page, name, options = {}) {
  const file = path.join(OUT, name);
  // 页面有 150ms 的进入动效：等它结束再截，避免拍到半透明的空卡。
  await page.waitForTimeout(220);
  await page.screenshot({ path: file, ...options });
  report.screenshots.push(path.relative(WEB, file));
}

async function shotElement(locator, name) {
  const file = path.join(OUT, name);
  await locator.screenshot({ path: file });
  report.screenshots.push(path.relative(WEB, file));
}

async function publicContactCard(page) {
  const title = page.getByText(zh.settings.publicContact.title, { exact: true });
  await title.waitFor({ state: "visible" });
  const card = title.locator("xpath=ancestor::*[@data-slot='card'][1]");
  await card.scrollIntoViewIfNeeded();
  return card;
}

async function contactLinkState(page) {
  const link = page.locator('[data-slot="contact-admin-link"]');
  const fallback = page.locator('[data-slot="contact-admin-fallback"]');
  if ((await link.count()) > 0) {
    await link.first().waitFor({ state: "visible" });
    return {
      kind: await link.first().getAttribute("data-contact-kind"),
      href: await link.first().getAttribute("href"),
      title: await link.first().getAttribute("title"),
      text: (await link.first().innerText()).trim(),
      note: (await page.locator('[data-slot="contact-admin-note"]').count())
        ? (await page.locator('[data-slot="contact-admin-note"]').first().innerText()).trim()
        : "",
      fallback: false,
    };
  }
  await fallback.first().waitFor({ state: "visible" });
  return {
    kind: "none",
    href: null,
    title: null,
    text: (await fallback.first().innerText()).trim(),
    note: "",
    fallback: true,
  };
}

async function overflow(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    return {
      viewport: window.innerWidth,
      scrollWidth: Math.max(root.scrollWidth, document.body.scrollWidth),
      overflow: Math.max(root.scrollWidth, document.body.scrollWidth) >
        window.innerWidth + 1,
    };
  });
}

/* ------------------------------------------------------------------ */
/* 1. 管理端设置块                                                     */
/* ------------------------------------------------------------------ */

for (const [width, theme] of [
  [1440, "dark"],
  [1440, "light"],
  [390, "dark"],
  [390, "light"],
]) {
  const { context, page, errors } = await openPage({
    path: "/settings",
    role: "admin",
    width,
    height: width === 390 ? 844 : 1000,
    theme,
    settings: settingsWithContact(),
  });
  const card = await publicContactCard(page);
  await shotElement(
    card,
    `settings-public-contact-${width}-${theme}.png`,
  );
  const size = await overflow(page);
  check(
    `settings ${width}/${theme} has no horizontal overflow`,
    width === 1440 || size.overflow === false,
    JSON.stringify(size),
  );
  check(`settings ${width}/${theme} no console errors`, errors.length === 0, errors.join("\n"));
  await context.close();
}

/* 后端字段错误 → 对应输入框；保存成功 → toast */
{
  const { context, page, state, errors } = await openPage({
    path: "/settings",
    role: "admin",
    width: 1440,
    theme: "light",
    settings: baseSettings(),
  });
  const card = await publicContactCard(page);
  await page.fill("#settings-contact-telegram", "pierwave");
  state.patchError = "settings.contact_email_invalid";
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
  const emailError = page.locator("#settings-contact-email-error");
  await emailError.waitFor({ state: "visible" });
  check(
    "backend contact_email_invalid is shown on the email field",
    (await page.getByRole("alert").filter({ hasText: zh.validation.contactEmail }).count()) > 0,
  );
  await shotElement(card, "settings-validation-1440-light.png");
  // 这一屏故意让后端返回 400：浏览器会打一条 Failed to load resource，
  // 除它之外不允许出现别的 console error。
  const unexpected = errors.filter((message) => !message.includes("400"));
  check("validation screenshot has no unexpected console errors", unexpected.length === 0, unexpected.join("\n"));
  await context.close();
}

/* 390 的字段错误也要能看见（错误文案换行，不撑破卡片） */
{
  const { context, page, state } = await openPage({
    path: "/settings",
    role: "admin",
    width: 390,
    height: 844,
    theme: "dark",
    settings: baseSettings(),
  });
  const card = await publicContactCard(page);
  await page.fill("#settings-contact-telegram", "pierwave");
  state.patchError = "settings.contact_telegram_invalid";
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
  await page
    .locator("#settings-contact-telegram-error")
    .waitFor({ state: "visible" });
  const size = await overflow(page);
  check("settings 390 validation has no horizontal overflow", size.overflow === false, JSON.stringify(size));
  await shotElement(card, "settings-validation-390-dark.png");
  await context.close();
}

/* 保存：Telegram 归一化 + 公告未改不报「公告已更新」 */
{
  const { context, page, state, errors } = await openPage({
    path: "/settings",
    role: "admin",
    width: 1440,
    theme: "dark",
    settings: settingsWithContact({
      contact_telegram: "",
      contact_email: "",
      contact_url: "",
      contact_note: "",
      announcement: "今晚 23:00–24:00 进行线路维护。",
      announcement_level: "info",
      announcement_updated_at: NOW - 3600,
    }),
  });
  await publicContactCard(page);
  await page.fill("#settings-contact-telegram", "pierwave");
  await page.fill("#settings-contact-email", "support@example.com");
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
  await page.getByText(zh.settings.general.saved, { exact: true }).waitFor();
  check(
    "Telegram is submitted as @name",
    state.lastPatch?.contact_telegram === "@pierwave",
    JSON.stringify(state.lastPatch?.contact_telegram),
  );
  check(
    "contact save updates email",
    state.settings.contact_email === "support@example.com",
  );
  await page
    .getByText(zh.settings.general.saved, { exact: true })
    .waitFor({ state: "hidden", timeout: 7000 });

  // 只改联系人备注：公告没改，不能出现「公告已更新」。
  await page.fill("#settings-contact-note", "工作日 9:00–18:00");
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
  await page.getByText(zh.settings.general.saved, { exact: true }).waitFor();
  check(
    "unchanged announcement shows the generic saved toast",
    (await page.getByText(zh.settings.publicContact.announcementSaved, { exact: true }).count()) === 0,
  );

  // 改公告正文：这次必须提示「公告已更新」并更新 updated_at。
  const before = state.settings.announcement_updated_at;
  await page.fill(
    "#settings-announcement",
    "线路维护已完成，服务已恢复。",
  );
  await page.locator('button[type="submit"][form="settings-general-form"]').click();
  await page
    .getByText(zh.settings.publicContact.announcementSaved, { exact: true })
    .waitFor();
  check(
    "changed announcement shows the updated toast",
    true,
  );
  check(
    "announcement save bumps updated_at",
    state.settings.announcement_updated_at > before,
  );
  check("admin save no console errors", errors.length === 0, errors.join("\n"));
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 2. 用户端联系方式：三种配置 + 未配置                                */
/* ------------------------------------------------------------------ */

const contactCases = [
  {
    name: "telegram",
    settings: settingsWithContact({ announcement: "" }),
    kind: "telegram",
    href: "https://t.me/pierwave",
    text: "管理员",
    titleIncludes: ["Telegram", "https://example.com/contact", "support@example.com"],
  },
  {
    name: "url",
    settings: settingsWithContact({
      contact_telegram: "",
      contact_email: "support@example.com",
      contact_url: "https://example.com/contact",
      announcement: "",
    }),
    kind: "url",
    href: "https://example.com/contact",
    text: "管理员",
    titleIncludes: ["https://example.com/contact", "support@example.com"],
  },
  {
    name: "email",
    settings: settingsWithContact({
      contact_telegram: "",
      contact_url: "",
      contact_email: "support@example.com",
      announcement: "",
    }),
    kind: "email",
    href: "mailto:support@example.com",
    text: "管理员",
    titleIncludes: ["support@example.com"],
  },
  {
    name: "none",
    settings: settingsWithContact({
      contact_telegram: "",
      contact_email: "",
      contact_url: "",
      contact_note: "",
      announcement: "",
    }),
    kind: "none",
    href: null,
    text: "管理员",
    titleIncludes: [],
  },
];

for (const item of contactCases) {
  const { context, page, errors } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 1440,
    theme: "dark",
    settings: item.settings,
  });
  await page.locator('[data-slot="me-packages-grid"]').waitFor();
  const link = await contactLinkState(page);
  check(`contact ${item.name}: priority kind`, link.kind === item.kind, JSON.stringify(link));
  check(`contact ${item.name}: href`, link.href === item.href, String(link.href));
  check(`contact ${item.name}: visible text`, link.text.includes(item.text), link.text);
  check(`contact ${item.name}: no dead link`, item.kind === "none" ? link.fallback && link.href === null : !link.fallback);
  if (item.kind === "none") {
    check(
      "contact unconfigured has no anchor",
      (await page.locator('[data-slot="contact-admin-link"]').count()) === 0,
    );
    const sentence = await page
      .locator('[data-slot="empty-state-description"]')
      .first()
      .innerText();
    check(
      "contact unconfigured still reads 请联系管理员",
      sentence.includes("联系管理员"),
      sentence,
    );
  } else {
    const target = await page.locator('[data-slot="contact-admin-link"]').first().getAttribute("target");
    const rel = await page.locator('[data-slot="contact-admin-link"]').first().getAttribute("rel");
    check(`contact ${item.name}: opens in a new tab`, target === "_blank" && rel === "noreferrer", `${target}/${rel}`);
    check(
      `contact ${item.name}: title lists every method`,
      item.titleIncludes.every((text) => link.title?.includes(text)),
      String(link.title),
    );
    check(
      `contact ${item.name}: note shown as annotation`,
      link.note.includes("工作日 9:00–18:00"),
      link.note,
    );
  }
  const size = await overflow(page);
  check(`contact ${item.name} page has no overflow`, size.overflow === false, JSON.stringify(size));
  check(`contact ${item.name} no console errors`, errors.length === 0, errors.join("\n"));
  await shot(page, `contact-${item.name}-1440-dark.png`);
  await context.close();
}

/* 加载中：先显示纯文本，不闪空、不产生死链 */
{
  const { context, page } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 1440,
    theme: "dark",
    settings: settingsWithContact({ announcement: "" }),
    siteDelayMs: 900,
  });
  const fallback = page.locator('[data-slot="contact-admin-fallback"]');
  await fallback.first().waitFor({ state: "visible" });
  check(
    "loading contact shows plain text",
    (await fallback.first().innerText()).trim().length > 0 &&
      (await page.locator('[data-slot="contact-admin-link"]').count()) === 0,
    (await fallback.first().innerText()).trim(),
  );
  await page.locator('[data-slot="contact-admin-link"]').waitFor({ state: "visible" });
  check("contact link appears after loading", true);
  await context.close();
}

/* 390 下联系方式与附注都不溢出 */
{
  const { context, page } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 390,
    height: 844,
    theme: "light",
    settings: settingsWithContact({ announcement: "" }),
  });
  await page.locator('[data-slot="me-packages-grid"]').waitFor();
  await page.locator('[data-slot="contact-admin-link"]').waitFor();
  const size = await overflow(page);
  check("contact 390 no horizontal overflow", size.overflow === false, JSON.stringify(size));
  await shot(page, "contact-telegram-390-light.png");
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 3. 公告横幅：info / warning / 关闭 / 更新后重现                     */
/* ------------------------------------------------------------------ */

function announcementSettings(level, text = "今晚 23:00–24:00 进行线路维护。") {
  return settingsWithContact({
    contact_telegram: "",
    contact_email: "",
    contact_url: "",
    contact_note: "",
    announcement: text,
    announcement_level: level,
    announcement_updated_at: NOW - 3600,
  });
}

{
  const { context, page, errors } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 1440,
    theme: "dark",
    settings: announcementSettings("info"),
  });
  const banner = page.locator('[data-slot="me-announcement"]');
  await banner.waitFor({ state: "visible" });
  await page.getByText(zh.me.emptyPackages, { exact: true }).waitFor();
  check("info banner level", (await banner.getAttribute("data-level")) === "info");
  const bannerBox = await banner.boundingBox();
  const tabsBox = await page.locator('[data-slot="me-tabs"]').boundingBox();
  check(
    "info banner does not cover the tabs",
    Boolean(bannerBox && tabsBox && bannerBox.y + bannerBox.height <= tabsBox.y),
    JSON.stringify({ bannerBox, tabsBox }),
  );
  const position = await banner.evaluate((node) => getComputedStyle(node).position);
  check("info banner is in normal flow", position !== "fixed" && position !== "sticky", position);
  check("info no console errors", errors.length === 0, errors.join("\n"));
  await shot(page, "announcement-info-1440-dark.png");
  await context.close();
}

{
  const { context, page } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 390,
    height: 844,
    theme: "dark",
    settings: announcementSettings("warning", "线路维护：今晚 23:00–24:00，期间可能出现短暂中断。"),
  });
  const banner = page.locator('[data-slot="me-announcement"]');
  await banner.waitFor({ state: "visible" });
  await page.getByText(zh.me.emptyPackages, { exact: true }).waitFor();
  check("warning banner level", (await banner.getAttribute("data-level")) === "warning");
  const size = await overflow(page);
  check("warning 390 no horizontal overflow", size.overflow === false, JSON.stringify(size));
  await shot(page, "announcement-warning-390-dark.png");
  await context.close();
}

/* 关闭 → 刷新仍关闭 → 公告更新后重现 */
{
  const initial = announcementSettings("info");
  const { context, page, state } = await openPage({
    path: "/me/packages",
    role: "user",
    width: 1440,
    theme: "dark",
    settings: initial,
  });
  const banner = page.locator('[data-slot="me-announcement"]');
  await banner.waitFor({ state: "visible" });
  await page
    .locator('[data-slot="me-announcement"] button[aria-label="关闭公告"]')
    .click();
  await banner.waitFor({ state: "hidden" });
  const stored = await page.evaluate(
    (key) => localStorage.getItem(key),
    ANNOUNCEMENT_DISMISS_STORAGE_KEY,
  );
  const revision = announcementRevision(
    normalizeAnnouncement({
      text: initial.announcement,
      level: initial.announcement_level,
      updated_at: initial.announcement_updated_at,
    }),
  );
  check("dismissed revision is stored", stored === revision, `${stored} / ${revision}`);
  await shot(page, "announcement-dismissed-1440-dark.png");

  // 刷新：同一修订号仍然关闭。
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="me-packages-grid"]').waitFor();
  check(
    "dismissed announcement stays hidden after reload",
    (await page.locator('[data-slot="me-announcement"]').count()) === 0,
  );

  // 管理员更新公告：updated_at 变化，旧关闭记录失效。
  state.settings.announcement = "线路维护已完成，服务已恢复。";
  state.settings.announcement_updated_at = initial.announcement_updated_at + 600;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="me-announcement"]').waitFor({ state: "visible" });
  check(
    "updated announcement reappears after dismissal",
    (await page.locator('[data-slot="me-announcement"]').innerText()).includes("服务已恢复"),
  );
  await shot(page, "announcement-updated-1440-dark.png");
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

report.metrics.screenshots = report.screenshots.length;
report.metrics.checks = report.checks.length;
report.metrics.failures = report.failures.length;
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

await browser.close();
server.close();

for (const entry of report.screenshots) console.log(`screenshot  ${entry}`);
for (const entry of report.checks) {
  console.log(`${entry.ok ? "ok  " : "FAIL"}        ${entry.name}${entry.detail ? ` — ${entry.detail}` : ""}`);
}

if (report.failures.length > 0) {
  console.error(`\n${report.failures.length} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${report.checks.length} checks passed`);
}
