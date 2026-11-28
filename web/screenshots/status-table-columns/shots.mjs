#!/usr/bin/env node
/**
 * 公开状态页列表三列：在线时间 / 到期时间 / 续费。
 *
 * 覆盖 / Covers:
 *   - 1440 十列表格：三列插在「24h 可用率」与「最后心跳」之间，页面不横向滚动；
 *   - 390 卡片：在线时间（状态 chip）、到期与续费仍在既有字段区，页面不横向滚动；
 *   - 亮 / 暗两套主题；
 *   - 字段缺失：每一项独立降级成 `—`，不出现 0 / 空串；
 *   - 已过期：`已过期` + warning 色；临近到期：日期 + warning 色；
 *   - `billing_hidden = true`：列表与卡片都显示「未公开」（不是 `—`）；
 *   - 整行点击仍跳 `/status/:id`。
 *
 * 数据由 Playwright 拦截 `GET /api/v1/public/status` 返回，不启动后端、不写库；
 * 三列的价格 / 日期 / 周期全部走前端既有格式化函数，截图里是 fixture。
 *
 * 前置 / Prerequisite:
 *   (cd web && npm run build)
 *   (cd web && npx vite preview --port 4173 --strictPort)
 *
 * 用法 / Usage:
 *   BASE_URL=http://127.0.0.1:4173 node web/screenshots/status-table-columns/shots.mjs
 *
 * 环境变量：BASE_URL、PLAYWRIGHT_MODULE、CHROME_PATH。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:4173";
const THEMES = ["dark", "light"];
const LOCALE = "zh-CN";
const VIEW_W = 1440;
const VIEW_H = 1100;
const MOBILE_W = 390;
const MOBILE_H = 844;

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;
const TB = 1024 * GB;
const DAY_MS = 24 * 60 * 60 * 1_000;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1_000;

mkdirSync(HERE, { recursive: true });

/** 今天（UTC+8）+ N 天的 YYYY-MM-DD；与前端 publicBilling 的到期口径一致。 */
function utc8DateAfterDays(days) {
  const date = new Date(Date.now() + UTC8_OFFSET_MS + days * DAY_MS);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function hourlyBuckets(seed) {
  const now = Math.floor(Date.now() / 1_000);
  return Array.from({ length: 24 }, (_, index) => ({
    ts: now - (23 - index) * 3_600,
    online_ratio: (index + seed) % 11 === 0 ? 0.5 : 1,
  }));
}

/** 一台完整的公开状态页服务器；billing 传 null / 删字段即测降级。 */
function server({
  id,
  name,
  country = "HK",
  group = "亚太",
  seed = 1,
  uptime = 13 * 86_400 + 4 * 3_600,
  billing = {},
  online = true,
  billing_hidden = false,
}) {
  return {
    id,
    name,
    online,
    xray_running: true,
    load1: 0.44,
    mem_used: 3.2 * GB,
    mem_total: 8 * GB,
    disk_used: 42.6 * GB,
    disk_total: 80 * GB,
    uptime_secs: uptime,
    last_seen: Math.floor(Date.now() / 1_000) - 12,
    net_rx_bps: 12 * MB,
    net_tx_bps: 1.5 * MB,
    net_rx_bytes: 1.24 * TB,
    net_tx_bytes: 186 * GB,
    latency_ms: 18,
    country_code: country,
    os_name: "Debian GNU/Linux",
    os_version: "12",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 1,
    uptime_7d: 1,
    buckets_24h: hourlyBuckets(seed),
    group_name: group,
    billing_hidden,
    ...billing,
  };
}

/**
 * 主场景：三种周期 + 三种到期状态 + 两类 warning。
 *
 * `paid_until` 是字符串日期（现有契约），不是 Unix 秒；日期与「还剩几天」
 * 由前端 `publicBilling` 按 UTC+8 计算。
 */
function fullServers() {
  return [
    server({
      id: "srv-hk",
      name: "香港-亚太边缘入口",
      uptime: 13 * 86_400 + 4 * 3_600,
      billing: {
        paid_until: utc8DateAfterDays(27),
        price_cents: 26800,
        currency: "CNY",
        billing_cycle: "monthly",
      },
    }),
    server({
      id: "srv-tokyo",
      name: "东京-中转备用入口",
      country: "JP",
      uptime: 4 * 3_600,
      billing: {
        paid_until: utc8DateAfterDays(120),
        price_cents: 99900,
        currency: "CNY",
        billing_cycle: "yearly",
      },
    }),
    server({
      id: "srv-sg",
      name: "新加坡-专线节点",
      country: "SG",
      uptime: null,
      online: false,
      billing: {
        // 今天到期：不是 expired，写入远日期时也保持 soon 的边界。
        paid_until: utc8DateAfterDays(0),
        price_cents: 19900,
        currency: "USD",
        billing_cycle: "once",
      },
    }),
    server({
      id: "srv-la",
      name: "洛杉矶-美洲测试节点",
      country: "US",
      group: "美洲",
      uptime: 46 * 86_400,
      billing: {
        // 未知币种显示代码；3 个月为一期写成「每 3 个月」。
        paid_until: utc8DateAfterDays(-3),
        price_cents: 128000,
        currency: "JPY",
        billing_cycle_count: 3,
        billing_cycle_unit: "month",
      },
    }),
    server({
      id: "srv-fra",
      name: "法兰克福-欧洲入口",
      country: "DE",
      group: "欧洲",
      uptime: 2 * 3_600,
      billing: {
        // 5 天后到期：日期用 warning 色，但仍显示日期而不是「已过期」。
        paid_until: utc8DateAfterDays(5),
        price_cents: 50000,
        currency: "EUR",
        billing_cycle_count: 2,
        billing_cycle_unit: "year",
      },
    }),
    server({
      id: "srv-hidden",
      name: "苏黎世-账期隐藏",
      country: "CH",
      group: "欧洲",
      uptime: 9 * 86_400,
      // 每台一份 billing_hidden：即使字段有值，也必须先显示「未公开」。
      billing_hidden: true,
      billing: {
        paid_until: utc8DateAfterDays(40),
        price_cents: 12300,
        currency: "CHF",
        billing_cycle: "monthly",
      },
    }),
  ];
}

/** 字段缺失：一项一项地缺，最后一行全缺；`—` 只表示确实没有配置。 */
function missingServers() {
  const base = {
    paid_until: utc8DateAfterDays(27),
    price_cents: 26800,
    currency: "CNY",
    billing_cycle: "monthly",
  };
  const rows = [
    ["srv-full", "完整字段（对照）", { ...base }, 13 * 86_400 + 4 * 3_600],
    ["srv-no-date", "缺 paid_until", { ...base, paid_until: null }, null],
    ["srv-no-price", "缺 price_cents", { ...base, price_cents: null }, null],
    ["srv-no-currency", "缺 currency", { ...base, currency: null }, null],
    ["srv-no-cycle", "缺计费周期", { ...base, billing_cycle: null }, 4 * 3_600],
    [
      "srv-none",
      "全缺（只剩在线时间）",
      { paid_until: null, price_cents: null, currency: null, billing_cycle: null },
      2 * 86_400,
    ],
  ];
  return rows.map(([id, name, billing, uptime], index) =>
    server({
      id,
      name,
      country: "US",
      group: "测试",
      seed: index + 1,
      online: index % 2 === 0,
      uptime,
      billing,
    }),
  );
}

/**
 * 全局隐藏：顶层 `billing_hidden = true`，由 `withBillingVisibility` 合并到
 * 每台服务器。账期字段同时为 null —— 如果前端只看字段，就会误写成 `—`。
 */
function hiddenStatusFixture() {
  const servers = ["srv-h1", "srv-h2", "srv-h3"].map((id, index) =>
    server({
      id,
      name: ["香港-账期隐藏", "东京-账期隐藏", "新加坡-账期隐藏"][index],
      country: ["HK", "JP", "SG"][index],
      seed: index + 1,
      uptime: index === 0 ? 13 * 86_400 + 4 * 3_600 : index === 1 ? 4 * 3_600 : null,
      billing: {
        paid_until: null,
        price_cents: null,
        currency: null,
        billing_cycle: null,
      },
    }),
  );
  return statusFixture(servers, { billingHidden: true });
}

function statusFixture(servers, { billingHidden = false } = {}) {
  return {
    panel_name: "PierWave · 亚太边缘",
    generated_at: Math.floor(Date.now() / 1_000),
    ...(billingHidden ? { billing_hidden: true } : {}),
    summary: {
      servers_total: servers.length,
      servers_online: servers.filter((item) => item.online).length,
      nodes_total: 32,
      traffic_today: 472 * GB,
      traffic_month: 2.92 * TB,
    },
    servers,
  };
}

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
      const mod = await import(pathToFileURL(candidate).href);
      if (mod.chromium) return mod.chromium;
    } catch {
      /* 试下一个 */
    }
  }
  const mod = await import("playwright");
  return mod.chromium;
}

function chromePath() {
  return [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ]
    .filter(Boolean)
    .find((candidate) => existsSync(candidate));
}

const chromium = await loadPlaywright();
const executablePath = chromePath();
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

const results = [];
const failures = [];
const geometry = {};

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => {
      results.push({ name, ok: true, detail });
    })
    .catch((error) => {
      results.push({ name, ok: false, detail: error.message });
      failures.push(`${name}: ${error.message}`);
    });
}

/**
 * 打开公开页：固定主题 / 语言 / 版式，拦截公开状态接口。
 *
 * `view` 写 `localStorage`（grid / list），页面首帧就读到，不依赖点按钮。
 */
async function openPage({ theme, width, height = VIEW_H, fixture, view }) {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  page.on("pageerror", (error) => failures.push(`${width}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      failures.push(`${width}: console ${message.text()}`);
    }
  });

  await page.addInitScript(
    ({ theme, locale, view }) => {
      window.localStorage.setItem("pierwave.theme", theme);
      window.localStorage.setItem("pierwave.locale", locale);
      window.localStorage.setItem("pierwave.status.view", view);
    },
    { theme, locale: LOCALE, view },
  );

  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/v1/public/status") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(fixture),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: "{}",
    });
  });

  await page.goto(`${BASE_URL}/status`, { waitUntil: "load" });
  await page
    .locator(`[role="group"][aria-label="服务概况"]`)
    .waitFor({ state: "visible", timeout: 15_000 });
  if (view === "list") {
    await page
      .locator('[data-slot="status-table"] tbody tr')
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
  } else {
    await page.locator("main h3").first().waitFor({ state: "visible" });
  }
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  return page;
}

async function screenshot(page, name) {
  await page.screenshot({
    path: path.join(HERE, name),
    fullPage: true,
    animations: "disabled",
  });
}


async function tones(page) {
  return page
    .locator('[data-column="expires"] [data-expiry-tone]')
    .evaluateAll((nodes) => nodes.map((node) => node.dataset.expiryTone));
}

async function rowTexts(page, column) {
  return page
    .locator(`tbody tr [data-column="${column}"]`)
    .evaluateAll((nodes) => nodes.map((node) => node.innerText.trim()));
}

async function assertNoPageOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: 页面横向溢出 ${metrics.scrollWidth} > ${metrics.clientWidth}`,
  );
  return metrics;
}

const hkDate = utc8DateAfterDays(27);
const tokyoDate = utc8DateAfterDays(120);
const fraDate = utc8DateAfterDays(5);
const laDate = utc8DateAfterDays(-3);

/* ------------------------------------------------------------------ */
/* 1440 列表：十列、三列内容、无页面横向滚动                          */
/* ------------------------------------------------------------------ */

for (const theme of THEMES) {
  const page = await openPage({
    theme,
    width: VIEW_W,
    view: "list",
    fixture: statusFixture(fullServers()),
  });

  await check(`${theme}/1440 表头是十列且顺序正确`, async () => {
    const headers = (await page.locator("thead th").allTextContents()).map(
      (text) => text.trim(),
    );
    assert.deepEqual(headers, [
      "节点",
      "环境",
      "负载",
      "内存",
      "硬盘",
      "24h 可用率",
      "在线时间",
      "到期时间",
      "续费",
      "最后心跳",
    ]);
    return headers;
  });

  await check(`${theme}/1440 三列内容正确`, async () => {
    const uptime = await rowTexts(page, "uptime");
    const expires = await rowTexts(page, "expires");
    const renewal = await rowTexts(page, "renewal");
    assert.deepEqual(uptime, [
      "13 天 4 小时",
      "4 小时",
      "—",
      "46 天",
      "2 小时",
      "9 天",
    ]);
    assert.equal(expires[0], hkDate, "未来到期应显示 YYYY-MM-DD");
    assert.match(expires[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(expires[1], tokyoDate);
    assert.equal(expires[2], utc8DateAfterDays(0));
    assert.equal(expires[3], "已过期");
    assert.equal(expires[4], fraDate);
    assert.equal(renewal[0], "¥268.00 / 月");
    assert.equal(renewal[1], "¥999.00 / 年");
    assert.equal(renewal[2], "$199.00 / 一次性");
    assert.equal(renewal[3], "JPY 1,280.00 每 3 个月");
    assert.equal(renewal[4], "€500.00 每 2 年");
    // 每台一份 billing_hidden：字段有值也必须写「未公开」。
    assert.equal(expires[5], "未公开");
    assert.equal(renewal[5], "未公开");
    return { uptime, expires, renewal };
  });

  await check(`${theme}/1440 已过期 warning、临近到期 warning`, async () => {
    const tone = await tones(page);
    // 27 天 / 120 天：muted；今天到期（soon）：warning；已过期：warning；
    // 5 天后到期（soon）：warning；隐藏：muted。
    assert.deepEqual(tone, ["muted", "muted", "warning", "warning", "warning", "muted"]);
    return tone;
  });

  await check(`${theme}/1440 没有页面横向滚动`, async () => {
    const metrics = await assertNoPageOverflow(page, `${theme}/1440`);
    const tableMetrics = await page.evaluate(() => {
      const wrapper = document.querySelector('[data-slot="status-table-scroll"]');
      const table = document.querySelector('[data-slot="status-table"]');
      return {
        wrapperScrollWidth: wrapper.scrollWidth,
        wrapperClientWidth: wrapper.clientWidth,
        tableWidth: Math.round(table.getBoundingClientRect().width),
        columnWidths: [...table.querySelectorAll("thead th")].map((th) =>
          Math.round(th.getBoundingClientRect().width),
        ),
      };
    });
    assert.ok(
      tableMetrics.wrapperScrollWidth <= tableMetrics.wrapperClientWidth + 1,
      `1440 表格不应内部横向滚动：${tableMetrics.wrapperScrollWidth} > ${tableMetrics.wrapperClientWidth}`,
    );
    geometry[`${theme}-1440`] = { ...metrics, ...tableMetrics };
    return { ...metrics, ...tableMetrics };
  });

  await check(`${theme}/1440 主题与表格固定布局`, async () => {
    const meta = await page.evaluate(() => {
      const table = document.querySelector('[data-slot="status-table"]');
      return {
        dark: document.documentElement.classList.contains("dark"),
        tableLayout: getComputedStyle(table).tableLayout,
      };
    });
    assert.equal(meta.dark, theme === "dark");
    assert.equal(meta.tableLayout, "fixed");
    return meta;
  });

  await screenshot(page, `list-full-${theme}-1440.png`);
  await page
    .locator("tbody tr")
    .nth(3)
    .screenshot({
      path: path.join(HERE, `row-expired-${theme}-1440.png`),
      animations: "disabled",
    });
  await page.close();
}

/* ------------------------------------------------------------------ */
/* 1440 字段缺失：逐项 —                                             */
/* ------------------------------------------------------------------ */

for (const theme of THEMES) {
  const page = await openPage({
    theme,
    width: VIEW_W,
    view: "list",
    fixture: statusFixture(missingServers()),
  });

  await check(`${theme}/1440 缺字段回退为 —`, async () => {
    const uptime = await rowTexts(page, "uptime");
    const expires = await rowTexts(page, "expires");
    const renewal = await rowTexts(page, "renewal");

    // 第一行完整：三项都有值。
    assert.equal(uptime[0], "13 天 4 小时");
    assert.equal(expires[0], hkDate);
    assert.equal(renewal[0], "¥268.00 / 月");

    // 缺 paid_until：到期 —，续费仍完整；缺价格 / 币种 / 周期：续费 —。
    assert.equal(expires[1], "—");
    assert.equal(renewal[1], "¥268.00 / 月");
    assert.equal(expires[2], hkDate);
    assert.equal(renewal[2], "—");
    assert.equal(renewal[3], "—");
    assert.equal(renewal[4], "—");
    // 全缺：到期与续费都是 —，只剩在线时间。
    assert.equal(expires[5], "—");
    assert.equal(renewal[5], "—");
    assert.equal(uptime[5], "2 天");

    // 任何单元格都不是空串或 0。
    for (const value of [...uptime, ...expires, ...renewal]) {
      assert.notEqual(value, "");
      assert.notEqual(value, "0");
    }
    return { uptime, expires, renewal };
  });

  await screenshot(page, `list-missing-${theme}-1440.png`);
  await page.close();
}

/* ------------------------------------------------------------------ */
/* 1440 / 390 全站隐藏：未公开 ≠ 未配置                               */
/* ------------------------------------------------------------------ */

for (const theme of THEMES) {
  const page = await openPage({
    theme,
    width: VIEW_W,
    view: "list",
    fixture: hiddenStatusFixture(),
  });

  await check(`${theme}/1440 billing_hidden 列表写「未公开」`, async () => {
    const expires = await rowTexts(page, "expires");
    const renewal = await rowTexts(page, "renewal");
    const uptime = await rowTexts(page, "uptime");
    assert.deepEqual(expires, ["未公开", "未公开", "未公开"]);
    assert.deepEqual(renewal, ["未公开", "未公开", "未公开"]);
    // 隐藏的只有账期；在线时间照常。
    assert.deepEqual(uptime, ["13 天 4 小时", "4 小时", "—"]);
    return { expires, renewal, uptime };
  });

  await screenshot(page, `list-hidden-${theme}-1440.png`);
  await page.close();

  const cards = await openPage({
    theme,
    width: MOBILE_W,
    height: MOBILE_H,
    view: "grid",
    fixture: hiddenStatusFixture(),
  });

  await check(`${theme}/390 billing_hidden 卡片写「未公开」`, async () => {
    const metrics = await assertNoPageOverflow(cards, `${theme}/390 hidden`);
    const text = await cards.locator("main").innerText();
    assert.equal(
      (text.match(/未公开/g) ?? []).length,
      3,
      "三张卡片都应写「未公开」：\n" + text,
    );
    assert.doesNotMatch(text, /未配置/, "字段被后端清空时不能误写成「未配置」");
    return metrics;
  });

  await screenshot(cards, `cards-hidden-${theme}-390.png`);
  await cards.close();
}

/* ------------------------------------------------------------------ */
/* 390 卡片：在线时间 / 到期 / 续费已有，且不横向滚动                 */
/* ------------------------------------------------------------------ */

for (const theme of THEMES) {
  const page = await openPage({
    theme,
    width: MOBILE_W,
    height: MOBILE_H,
    view: "grid",
    fixture: statusFixture(fullServers()),
  });

  await check(`${theme}/390 卡片三项可读且无横向滚动`, async () => {
    const metrics = await assertNoPageOverflow(page, `${theme}/390 cards`);
    const hk = page
      .locator("main a")
      .filter({ hasText: "香港-亚太边缘入口" })
      .first();
    const hkText = (await hk.innerText()).replace(/\s+/g, " ");
    assert.match(hkText, /13 天 4 小时/, "在线时间在状态 chip 里");
    assert.match(hkText, /27 天后到期/, "到期在账期组里");
    assert.match(hkText, /¥268\.00 \/ 月/, "续费在账期组里");

    const la = page
      .locator("main a")
      .filter({ hasText: "洛杉矶-美洲测试节点" })
      .first();
    assert.match((await la.innerText()).replace(/\s+/g, " "), /已过期/);

    const hidden = page
      .locator("main a")
      .filter({ hasText: "苏黎世-账期隐藏" })
      .first();
    assert.match((await hidden.innerText()).replace(/\s+/g, " "), /未公开/);

    geometry[`${theme}-390-cards`] = metrics;
    return { metrics, hkText };
  });

  await screenshot(page, `cards-full-${theme}-390.png`);
  await page.close();
}

/* ------------------------------------------------------------------ */
/* 390 列表：内部滚动可看完整十列，页面本身不溢出                     */
/* ------------------------------------------------------------------ */

for (const theme of THEMES) {
  const page = await openPage({
    theme,
    width: MOBILE_W,
    height: MOBILE_H,
    view: "list",
    fixture: statusFixture(fullServers()),
  });

  await check(`${theme}/390 列表内部滚动、页面不横向溢出`, async () => {
    const metrics = await assertNoPageOverflow(page, `${theme}/390 list`);
    const wrapper = await page.evaluate(() => {
      const node = document.querySelector('[data-slot="status-table-scroll"]');
      return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
    });
    assert.ok(
      wrapper.scrollWidth > wrapper.clientWidth,
      "390 下列表应在卡片内部横向滚动",
    );
    geometry[`${theme}-390-list`] = { ...metrics, ...wrapper };
    return { metrics, wrapper };
  });

  // 滚到最右，三列 + 最后心跳进入视野；页面本身仍不滚动。
  await page
    .locator('[data-slot="status-table-scroll"]')
    .evaluate((node) => {
      node.scrollLeft = node.scrollWidth;
    });
  await page.waitForTimeout(100);
  await screenshot(page, `list-columns-${theme}-390.png`);
  await page.close();
}

/* ------------------------------------------------------------------ */
/* 整行点击仍可用                                                     */
/* ------------------------------------------------------------------ */

{
  const page = await openPage({
    theme: "dark",
    width: VIEW_W,
    view: "list",
    fixture: statusFixture(fullServers()),
  });
  await check("整行点击跳到详情页", async () => {
    await page.locator("tbody tr").first().click({ position: { x: 20, y: 20 } });
    await page.waitForURL(/\/status\/srv-hk$/, { timeout: 10_000 });
    return page.url();
  });
  await check("Enter 键仍可打开详情", async () => {
    await page.goto(page.url().replace("/status/srv-hk", "/status"));
    await page
      .locator('[data-slot="status-table"] tbody tr')
      .first()
      .waitFor({ state: "visible" });
    await page.locator("tbody tr").first().focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/status\/srv-hk$/, { timeout: 10_000 });
    return page.url();
  });
  await page.close();
}

await browser.close();

const report = {
  generated_at: new Date().toISOString(),
  base_url: BASE_URL,
  viewport: {
    list: { width: VIEW_W, height: VIEW_H },
    card: { width: MOBILE_W, height: MOBILE_H },
  },
  fixtures: {
    hk_date: hkDate,
    tokyo_date: tokyoDate,
    fra_date: fraDate,
    la_date: laDate,
    hk_uptime_secs: 13 * 86_400 + 4 * 3_600,
    expected_uptime: "13 天 4 小时",
  },
  geometry,
  checks: results,
  failures,
  summary: {
    total: results.length,
    passed: results.filter((result) => result.ok).length,
    failed: failures.length,
  },
};

writeFileSync(
  path.join(HERE, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败 / ${failures.length} failed:`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(
  `${results.length} 项检查全部通过 / ${results.length} checks passed`,
);
