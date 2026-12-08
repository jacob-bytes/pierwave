/**
 * 「订阅并入用户」验收脚本：截图 + 运行时断言。
 *
 * 覆盖 / Covers:
 * - 侧栏没有「订阅」入口；/subscriptions 重定向到 /users；
 * - 用户页有套餐「已开通」/ 无套餐「未绑定」，1440 表格 + 390 移动卡片；
 * - 行操作「订阅」打开抽屉：链接、格式、复制、二维码、规则模板；
 * - 无套餐：只显示「未绑定套餐，暂无订阅」，不渲染链接 / 复制 / 二维码；
 * - 创建用户可选套餐：先 POST /users，再 POST /users/:id/packages；
 * - 第二步失败：提示用户已创建、套餐未绑定，不重复创建；
 * - 1440 / 390、亮 / 暗，无横向溢出。
 *
 * 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库 / 登录态）。
 * 用法：`node web/scripts/shots-users-subscription.mjs`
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
  process.env.OUT_DIR ??
    path.join(WEB, "screenshots", "users-subscription"),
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
const ALICE_URL = `${BASE}/api/v1/sub/alice01`;

const ALICE_PACKAGE = {
  id: "up-alice",
  package_id: "pkg-lite",
  package_name: "轻量 50G",
  quota_override: null,
  quota_bytes: 50 * GB,
  used_bytes: 24.7 * GB,
  expires_at: NOW + 20 * 86_400,
  reset_day: 1,
  status: "active",
  direction: "both",
  node_ratio: 1,
};

const ALICE = {
  id: "u-alice",
  username: "alice",
  role: "user",
  status: "active",
  short_code: "alice01",
  quota_bytes: null,
  used_bytes: 24.7 * GB,
  quota_exceeded: false,
  created_at: NOW - 10 * 86_400,
  package_count: 1,
  packages: [ALICE_PACKAGE],
  package_quota_bytes: 50 * GB,
  package_used_bytes: 24.7 * GB,
  package_worst_status: "active",
  rule_template_id: null,
  subscription_template_id: null,
};

const BOB = {
  id: "u-bob",
  username: "bob",
  role: "user",
  status: "active",
  short_code: "bob02",
  quota_bytes: null,
  used_bytes: 0,
  quota_exceeded: false,
  created_at: NOW - 3 * 86_400,
  package_count: 0,
  packages: [],
  package_quota_bytes: 0,
  package_used_bytes: 0,
  package_worst_status: "none",
  rule_template_id: null,
  subscription_template_id: null,
};

const SUBSCRIPTIONS = [
  {
    id: ALICE.id,
    username: ALICE.username,
    short_code: ALICE.short_code,
    subscription_url: ALICE_URL,
    used_bytes: ALICE.used_bytes,
    quota_bytes: null,
    package_count: 1,
    packages: [ALICE_PACKAGE],
    package_quota_bytes: 50 * GB,
    package_used_bytes: 24.7 * GB,
    rule_template_id: "rule-stream",
    rule_template_name: "流媒体",
  },
  {
    id: BOB.id,
    username: BOB.username,
    short_code: BOB.short_code,
    subscription_url: `${BASE}/api/v1/sub/bob02`,
    used_bytes: 0,
    quota_bytes: null,
    package_count: 0,
    packages: [],
    package_quota_bytes: 0,
    package_used_bytes: 0,
    rule_template_id: null,
    rule_template_name: null,
  },
];

const PACKAGES = [
  {
    id: "pkg-lite",
    name: "轻量 50G",
    quota_bytes: 50 * GB,
    period_days: 30,
    direction: "both",
    node_ratio: 1,
    speed_limit_kbps: 0,
    created_at: NOW - 20 * 86_400,
    node_scope: "all",
    node_ids: [],
    node_count: 6,
    user_count: 1,
    rule_template_id: null,
  },
  {
    id: "pkg-pro",
    name: "标准 200G",
    quota_bytes: 200 * GB,
    period_days: 30,
    direction: "both",
    node_ratio: 1,
    speed_limit_kbps: 0,
    created_at: NOW - 20 * 86_400,
    node_scope: "all",
    node_ids: [],
    node_count: 6,
    user_count: 0,
    rule_template_id: null,
  },
];

const RULE_TEMPLATES = [
  {
    id: "rule-default",
    name: "默认规则",
    description: "",
    rules: [],
    is_default: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: "rule-stream",
    name: "流媒体",
    description: "解锁流媒体，其余直连",
    rules: [],
    is_default: false,
    created_at: NOW,
    updated_at: NOW,
  },
];

const UPDATES = {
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

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function newUser(input) {
  return {
    ...BOB,
    id: `u-${input.username}`,
    username: input.username,
    short_code: `code-${input.username}`,
    created_at: NOW,
  };
}

async function mockApi(page, options = {}) {
  const requests = [];
  const state = { bindStatus: options.bindStatus ?? 200 };
  const packages = options.packages ?? PACKAGES;
  let created = null;

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const method = request.method();
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {
      body = null;
    }
    requests.push({ method, path: p, search: url.search, body });

    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
        },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, {
        status: "ok",
        version: "0.19.6",
        panel_name: "PierWave",
      });
    }
    if (p === "/api/v1/updates") return json(route, UPDATES);
    if (p === "/api/v1/orders") return json(route, { items: [] });
    if (p === "/api/v1/rule-templates") {
      return json(route, { items: RULE_TEMPLATES });
    }
    if (p === "/api/v1/subscription-templates") {
      return json(route, { items: [] });
    }
    if (p === "/api/v1/packages") return json(route, { items: packages });
    if (p === "/api/v1/public/site") {
      return json(route, { contact: {}, announcement: null });
    }
    if (p === "/api/v1/users" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const items = [ALICE, BOB].filter(
        (item) =>
          !q ||
          item.username.toLowerCase().includes(q) ||
          item.short_code.toLowerCase().includes(q),
      );
      return json(route, { items });
    }
    if (p === "/api/v1/users" && method === "POST") {
      created = newUser(body ?? {});
      return json(route, { user: created });
    }
    if (/^\/api\/v1\/users\/[^/]+\/packages$/.test(p) && method === "POST") {
      if (state.bindStatus !== 200) {
        return json(
          route,
          { error: "套餐模板已被删除，请重新选择" },
          state.bindStatus,
        );
      }
      return json(route, {
        item: {
          ...ALICE_PACKAGE,
          id: "up-new",
          package_id: body?.package_id ?? "pkg-lite",
          package_name:
            PACKAGES.find((item) => item.id === body?.package_id)?.name ??
            "轻量 50G",
          used_bytes: 0,
        },
      });
    }
    if (p === "/api/v1/subscriptions") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      return json(route, {
        items: SUBSCRIPTIONS.filter(
          (item) =>
            !q ||
            item.username.toLowerCase().includes(q) ||
            item.short_code.toLowerCase().includes(q),
        ),
      });
    }
    return json(route, { items: [] });
  });

  return { requests, state, created: () => created };
}

/* ------------------------------------------------------------------ */
/* 浏览器与断言                                                        */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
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
  height = 900,
  theme = "dark",
  bindStatus = 200,
  packages,
} = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addInitScript(
    ({ theme: initialTheme }) => {
      localStorage.setItem("pierwave.theme", initialTheme);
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
  const mock = await mockApi(page, { bindStatus, packages });
  return { context, page, errors, ...mock };
}

async function shot(page, label) {
  const file = path.join(OUT, `${label}.png`);
  await page.screenshot({ path: file, fullPage: false });
  report.screenshots.push({ label, file: path.relative(ROOT, file) });
  return file;
}

async function noOverflow(page) {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    const dialog = document.querySelector('[data-slot="dialog-content"]');
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main?.scrollWidth ?? null,
      mainClientWidth: main?.clientWidth ?? null,
      sheetWidth: sheet?.getBoundingClientRect().width ?? null,
      sheetRight: sheet?.getBoundingClientRect().right ?? null,
      dialogWidth: dialog?.getBoundingClientRect().width ?? null,
      dialogRight: dialog?.getBoundingClientRect().right ?? null,
    };
  });
}

function assertNoOverflow(label, metrics) {
  const fitsMain =
    metrics.mainScrollWidth === null ||
    metrics.mainScrollWidth <= metrics.mainClientWidth + 1;
  const fitsSheet =
    metrics.sheetRight === null || metrics.sheetRight <= metrics.viewport + 1;
  const fitsDialog =
    metrics.dialogRight === null || metrics.dialogRight <= metrics.viewport + 1;
  check(
    `${label}: no horizontal overflow`,
    metrics.documentScrollWidth <= metrics.viewport + 1 &&
      fitsMain &&
      fitsSheet &&
      fitsDialog,
    JSON.stringify(metrics),
  );
}

async function openUserMenu(page, username) {
  await page.getByRole("button", { name: `操作 ${username}` }).click();
}

async function openSubscription(page, username) {
  await openUserMenu(page, username);
  await page.getByRole("menuitem", { name: "订阅" }).click();
  await page.waitForSelector('[data-slot="user-subscription-sheet"]');
  // 抽屉滑入 200ms：等动画结束再测右沿 / 截图，否则会量到中间帧。
  await page.waitForTimeout(250);
}

async function waitUsers(page) {
  await page.waitForSelector(
    page.viewportSize().width >= 768
      ? "table tbody tr"
      : '[data-slot="mobile-data-card"]',
  );
  await page.getByText("订阅", { exact: true }).first().waitFor();
}

async function readSubUrl(page) {
  return page
    .locator('[data-slot="user-subscription-url"]')
    .getAttribute("href");
}

/* ------------------------------------------------------------------ */
/* 场景                                                                */
/* ------------------------------------------------------------------ */

const CAPABILITY_DONE = { value: false };

for (const theme of ["light", "dark"]) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    const tag = `${theme}-${width}`;
    const { context, page, errors } = await newPage({ width, height, theme });
    const only = process.env.ONLY;
    if (only && !tag.includes(only)) {
      await context.close();
      continue;
    }

    await page.goto(`${BASE}/users`);
    await waitUsers(page);

    // 侧栏不再单列订阅；用户列表两种状态都在。
    check(
      `${tag}: sidebar has no /subscriptions entry`,
      (await page.locator('aside a[href="/subscriptions"]').count()) === 0,
    );
    const bodyText = await page.locator("body").innerText();
    check(
      `${tag}: users page shows 已开通 and 未绑定`,
      bodyText.includes("已开通") && bodyText.includes("未绑定"),
      bodyText.slice(0, 200),
    );
    let metrics = await noOverflow(page);
    report.metrics[`users-${tag}`] = metrics;
    assertNoOverflow(`users-${tag}`, metrics);
    await shot(page, `users-${theme}-${width}`);

    // 有套餐：抽屉显示链接 + 格式 + 规则模板 + 复制 / 二维码。
    await openSubscription(page, "alice");
    await page.waitForSelector('[data-slot="user-subscription-content"]');
    const aliceUrl = await readSubUrl(page);
    check(
      `${tag}: subscription drawer shows the user URL`,
      aliceUrl === ALICE_URL,
      aliceUrl ?? "null",
    );
    check(
      `${tag}: format selector exists`,
      (await page.locator("#subscription-format").count()) === 1,
    );
    check(
      `${tag}: rule template selector exists`,
      (await page
        .locator('button[aria-label="alice 的规则模板"]')
        .count()) === 1,
    );
    check(
      `${tag}: copy + QR buttons exist`,
      (await page.locator('[data-slot="user-subscription-copy"]').count()) === 1 &&
        (await page.locator('[data-slot="user-subscription-qr"]').count()) === 1,
    );
    metrics = await noOverflow(page);
    report.metrics[`drawer-alice-${tag}`] = metrics;
    assertNoOverflow(`drawer-alice-${tag}`, metrics);
    await shot(page, `subscription-alice-${theme}-${width}`);

    if (!CAPABILITY_DONE.value) {
      CAPABILITY_DONE.value = true;

      // 格式：选 mihomo 后链接带 target，复制拿到同一条链接。
      await page.locator("#subscription-format").click();
      await page
        .locator('[data-slot="select-content"]')
        .getByRole("option", { name: "mihomo", exact: true })
        .click();
      const formatted = await readSubUrl(page);
      check(
        "format selection updates the URL",
        Boolean(formatted?.includes("target=mihomo")),
        formatted ?? "null",
      );

      // 规则模板：选非默认模板后链接带 rule 参数。
      await page.locator('button[aria-label="alice 的规则模板"]').click();
      await page
        .locator('[data-slot="select-content"]')
        .getByRole("option", { name: "流媒体", exact: true })
        .click();
      const ruled = await readSubUrl(page);
      check(
        "rule template selection updates the URL",
        Boolean(ruled?.includes("rule=rule-stream")),
        ruled ?? "null",
      );

      // 复制：剪贴板 == 当前链接，并有成功提示。
      await page.locator('[data-slot="user-subscription-copy"]').click();
      await page.waitForTimeout(150);
      const clipboard = await page.evaluate(() => navigator.clipboard.readText());
      check("copy writes the current URL to the clipboard", clipboard === ruled, clipboard);
      check(
        "copy shows a success toast",
        (await page.locator("[data-sonner-toast]").innerText()).includes("已复制"),
      );

      // 等 toast 消失、弹窗动画结束，再截二维码。
      const copyToast = page.locator("[data-sonner-toast]");
      if ((await copyToast.count()) > 0) {
        await copyToast
          .first()
          .waitFor({ state: "detached", timeout: 8_000 })
          .catch(() => {});
      }

      // 二维码：能打开并渲染 SVG。
      await page.locator('[data-slot="user-subscription-qr"]').click();
      const dialog = page.locator('[data-slot="dialog-content"]');
      await dialog.waitFor();
      await page.waitForTimeout(350);
      check(
        "QR dialog renders a code",
        (await dialog.locator("svg").count()) > 0,
      );
      await shot(page, `subscription-qr-${theme}-${width}`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
    }

    await page.keyboard.press("Escape");
    await page
      .locator('[data-slot="user-subscription-sheet"]')
      .waitFor({ state: "detached" });

    // 等复制成功的 toast 自行消失，避免盖住下一张抽屉截图。
    const toast = page.locator("[data-sonner-toast]");
    if ((await toast.count()) > 0) {
      await toast.first().waitFor({ state: "detached", timeout: 8_000 }).catch(() => {});
    }

    // 无套餐：只给事实边界，不出现链接 / 复制 / 二维码 / 格式 / 模板。
    await openSubscription(page, "bob");
    const bobSheet = page.locator('[data-slot="user-subscription-sheet"]');
    await bobSheet.waitFor();
    const bobText = await bobSheet.innerText();
    check(
      `${tag}: no-package drawer explains the boundary`,
      bobText.includes("未绑定套餐，暂无订阅"),
      bobText.slice(0, 120),
    );
    check(
      `${tag}: no-package drawer has no clickable subscription link`,
      (await bobSheet.locator('a[href*="/api/v1/sub/"]').count()) === 0,
    );
    check(
      `${tag}: no-package drawer has no copy/QR/format/template controls`,
      (await bobSheet.locator('[data-slot="user-subscription-copy"]').count()) === 0 &&
        (await bobSheet.locator('[data-slot="user-subscription-qr"]').count()) === 0 &&
        (await bobSheet.locator("#subscription-format").count()) === 0 &&
        (await bobSheet.locator('button[aria-label*="规则模板"]').count()) === 0,
    );
    metrics = await noOverflow(page);
    report.metrics[`drawer-bob-${tag}`] = metrics;
    assertNoOverflow(`drawer-bob-${tag}`, metrics);
    await shot(page, `subscription-bob-${theme}-${width}`);
    await page.keyboard.press("Escape");
    await bobSheet.waitFor({ state: "detached" });

    // 创建用户：套餐可选，列表里能选到套餐。
    await page.getByRole("button", { name: "新建用户" }).click();
    const createDialog = page.locator('[data-slot="dialog-content"]');
    await createDialog.waitFor();
    await page.locator("#user-username").fill("carol");
    await page.locator("#user-password").fill("password123");
    await page.locator("#user-package").click();
    await page
      .locator('[data-slot="select-content"] [role="option"]')
      .filter({ hasText: "轻量 50G" })
      .first()
      .click();
    check(
      `${tag}: create dialog offers an optional package`,
      (await page.locator("#user-package").innerText()).includes("轻量 50G"),
    );
    await page.locator("#user-package").scrollIntoViewIfNeeded();
    metrics = await noOverflow(page);
    report.metrics[`create-${tag}`] = metrics;
    assertNoOverflow(`create-${tag}`, metrics);
    await shot(page, `create-user-package-${theme}-${width}`);
    await page.getByRole("button", { name: "取消" }).click();
    await createDialog.waitFor({ state: "detached" });

    check(`${tag}: no page errors`, errors.filter((item) => !item.includes("favicon")).length === 0, errors.join(" | "));
    await context.close();
  }
}

// 套餐列表为空：说明事实边界，仍允许不绑定创建。
{
  const { context, page, requests } = await newPage({
    width: 1440,
    height: 900,
    theme: "light",
    packages: [],
  });
  await page.goto(`${BASE}/users`);
  await waitUsers(page);
  await page.getByRole("button", { name: "新建用户" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]');
  await dialog.waitFor();
  check(
    "empty package list states the no-subscription boundary",
    (await dialog.innerText()).includes("暂无套餐，创建后不会生成订阅"),
  );
  check(
    "empty package list offers no package select",
    (await dialog.locator("#user-package").count()) === 0,
  );
  await page.locator("#user-username").fill("erin");
  await page.locator("#user-password").fill("password123");
  await shot(page, "create-user-no-packages-light-1440");
  await page.getByRole("button", { name: "创建用户" }).click();
  await dialog.waitFor({ state: "detached" });
  const writes = requests.filter(
    (item) => item.method === "POST" && item.path.startsWith("/api/v1/users"),
  );
  check(
    "empty package list still allows creating without a package",
    writes.length === 1 && writes[0].path === "/api/v1/users",
    JSON.stringify(writes.map((item) => item.path)),
  );
  await context.close();
}

// 编辑用户不出现套餐选择：不强制改套餐。
{
  const { context, page } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/users`);
  await waitUsers(page);
  await page.getByRole("button", { name: "操作 bob" }).click();
  await page.getByRole("menuitem", { name: "编辑" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]');
  await dialog.waitFor();
  check(
    "edit user does not ask for a package",
    (await dialog.locator("#user-package").count()) === 0,
  );
  await page.getByRole("button", { name: "取消" }).click();
  await context.close();
}

// 路由重定向：旧书签 /subscriptions 落到 /users，不 404。
{
  const { context, page } = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/subscriptions`);
  await page.waitForURL("**/users");
  await page.waitForSelector("table tbody tr");
  check(
    "legacy /subscriptions redirects to /users",
    new URL(page.url()).pathname === "/users",
    page.url(),
  );
  check(
    "legacy route renders the users page",
    await page.getByRole("heading", { name: "用户", exact: true }).isVisible(),
  );
  await context.close();
}

// 创建 + 绑定顺序：先 POST /users，再 POST /users/:id/packages。
{
  const { context, page, requests, errors } = await newPage({
    width: 1440,
    height: 900,
    theme: "light",
  });
  await page.goto(`${BASE}/users`);
  await waitUsers(page);
  await page.getByRole("button", { name: "新建用户" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]');
  await dialog.waitFor();
  await page.locator("#user-username").fill("carol");
  await page.locator("#user-password").fill("password123");
  await page.locator("#user-package").click();
  await page
    .locator('[data-slot="select-content"] [role="option"]')
    .filter({ hasText: "轻量 50G" })
    .first()
    .click();
  await page.getByRole("button", { name: "创建用户" }).click();
  await dialog.waitFor({ state: "detached" });

  const writes = requests.filter(
    (item) => item.method === "POST" && item.path.startsWith("/api/v1/users"),
  );
  check(
    "create flow writes user before package",
    writes.length === 2 &&
      writes[0].path === "/api/v1/users" &&
      /^\/api\/v1\/users\/[^/]+\/packages$/.test(writes[1].path),
    JSON.stringify(writes.map((item) => item.path)),
  );
  check(
    "package binding sends the selected package id",
    writes[1]?.body?.package_id === "pkg-lite",
    JSON.stringify(writes[1]?.body ?? null),
  );
  check(
    "create + bind success is reported",
    (await page.locator("[data-sonner-toast]").innerText()).includes("已创建并绑定套餐"),
  );
  check(
    "create flow has no page errors",
    errors.filter((item) => !item.includes("favicon")).length === 0,
    errors.join(" | "),
  );
  await context.close();
}

// 绑定失败：用户已创建，不重复创建，明确指出套餐未绑定。
{
  const { context, page, requests, errors } = await newPage({
    width: 1440,
    height: 900,
    theme: "light",
    bindStatus: 400,
  });
  await page.goto(`${BASE}/users`);
  await waitUsers(page);
  await page.getByRole("button", { name: "新建用户" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]');
  await dialog.waitFor();
  await page.locator("#user-username").fill("dave");
  await page.locator("#user-password").fill("password123");
  await page.locator("#user-package").click();
  await page
    .locator('[data-slot="select-content"] [role="option"]')
    .filter({ hasText: "轻量 50G" })
    .first()
    .click();
  await page.getByRole("button", { name: "创建用户" }).click();
  await page.getByText("用户已创建，套餐未绑定").waitFor();

  const writes = requests.filter(
    (item) => item.method === "POST" && item.path.startsWith("/api/v1/users"),
  );
  check(
    "bind failure does not create the user twice",
    writes.filter((item) => item.path === "/api/v1/users").length === 1,
    JSON.stringify(writes.map((item) => item.path)),
  );
  check(
    "bind failure keeps the created user and shows the backend reason",
    (await dialog.innerText()).includes("套餐模板已被删除"),
  );
  check(
    "bind failure points to the package drawer for retry",
    (await dialog.innerText()).includes("管理套餐"),
  );
  check(
    "bind failure closes the create form (no duplicate submit)",
    (await dialog.getByRole("button", { name: "创建用户" }).count()) === 0,
  );
  await shot(page, "create-user-bind-failed-light-1440");
  check(
    "bind failure has no page errors",
    errors.filter(
      (item) =>
        !item.includes("favicon") && !item.includes("Failed to load resource"),
    ).length === 0,
    errors.join(" | "),
  );
  await context.close();
}

await browser.close();
server.close();

const failures = report.failures ?? [];
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
writeFileSync(
  path.join(OUT, "report.md"),
  [
    "# 订阅并入用户 · 验收",
    "",
    `- 生成时间 / Generated: ${report.generatedAt}`,
    `- 截图 / Screenshots: ${report.screenshots.length}`,
    `- 断言 / Checks: ${report.checks.length - failures.length}/${report.checks.length}`,
    "",
    "## 断言 / Checks",
    "",
    ...report.checks.map(
      (item) => `- ${item.ok ? "✅" : "❌"} ${item.name}${item.ok ? "" : ` — ${item.detail}`}`,
    ),
    "",
  ].join("\n"),
);

console.log(`screenshots: ${report.screenshots.length} -> ${path.relative(ROOT, OUT)}`);
console.log(`checks: ${report.checks.length - failures.length}/${report.checks.length}`);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
