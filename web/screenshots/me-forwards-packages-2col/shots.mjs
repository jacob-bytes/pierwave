// 9 / 12 的截图与断言：转发表格 + 套餐两栏。
//   ME_SESSION=<cookie value> LANE_BASE=http://127.0.0.1:8814 \
//     node web/screenshots/me-forwards-packages-2col/shots.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "/Users/jlthzy/Documents/mmrust/.npm-cache/_npx/e78b33305587cb7c/node_modules/playwright/index.mjs";

const BASE = process.env.LANE_BASE ?? "http://127.0.0.1:8814";
const SESSION = process.env.ME_SESSION;
if (!SESSION) throw new Error("missing ME_SESSION");
const OUT = "web/screenshots/me-forwards-packages-2col";
mkdirSync(OUT, { recursive: true });
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const results = { base: BASE, captured_at: new Date().toISOString() };

const GB = 1024 ** 3;
const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

function summary({ packages = [], forwardServers = [] } = {}) {
  const current = packages.filter((item) => item.status !== "expired");
  const main = current[0] ?? packages[0] ?? null;
  return {
    user: {
      id: "u1",
      username: "kenji",
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: main?.used_bytes ?? 0,
      quota_bytes: null,
      quota_exceeded: false,
    },
    package: main
      ? {
          name: main.package_name,
          traffic_limit: main.quota_bytes,
          expires_at: main.expires_at,
        }
      : null,
    usage: main
      ? {
          used_bytes: main.used_bytes,
          remaining_bytes:
            main.quota_bytes === null
              ? null
              : Math.max(0, main.quota_bytes - main.used_bytes),
          days_left: main.expires_at
            ? Math.max(0, Math.round((main.expires_at - now) / DAY))
            : null,
          status: main.status,
        }
      : { used_bytes: 0, remaining_bytes: null, days_left: null, status: "none" },
    nodes: [],
    nodes_unavailable: 0,
    subscription: {
      url: `${BASE}/api/v1/sub/d3adbeef01`,
      updated_at: now - 3600,
    },
    packages,
    forward_limit: 5,
    forward_servers: forwardServers,
    traffic: { today_bytes: 1.2 * GB, month_bytes: 9.4 * GB },
    subscription_url: `${BASE}/api/v1/sub/d3adbeef01`,
  };
}

const PACKAGES = [
  {
    id: "p1",
    package_id: "pk1",
    package_name: "轻量 · 50G",
    quota_override: null,
    quota_bytes: 50 * GB,
    used_bytes: 24.7 * GB,
    expires_at: now + 22 * DAY,
    reset_day: 1,
    status: "active",
    direction: "both",
    node_ratio: 1,
  },
  {
    id: "p2",
    package_id: "pk2",
    package_name: "团队 · 1T",
    quota_override: null,
    quota_bytes: 1024 * GB,
    used_bytes: 1024 * GB,
    expires_at: now + 8 * DAY,
    reset_day: 1,
    status: "exhausted",
    direction: "both",
    node_ratio: 1.5,
  },
  {
    id: "p3",
    package_id: "pk3",
    package_name: "试用 · 10G",
    quota_override: null,
    quota_bytes: 10 * GB,
    used_bytes: 9.8 * GB,
    expires_at: now - 3 * DAY,
    reset_day: null,
    status: "expired",
    direction: "both",
    node_ratio: 1,
  },
];

const EVENTS = [
  {
    id: "e1",
    kind: "removed",
    user_id: "u1",
    username: "kenji",
    server_id: "s1",
    server_name: "香港-01",
    reason: "exhausted",
    message: "额度用尽，已断流",
    created_at: now - 3600,
  },
  {
    id: "e2",
    kind: "removed",
    user_id: "u1",
    username: "kenji",
    server_id: "s2",
    server_name: "东京-02",
    reason: "expired,disabled",
    message: "套餐过期并停用，已断流",
    created_at: now - 2 * 3600,
  },
  {
    id: "e3",
    kind: "restored",
    user_id: "u1",
    username: "kenji",
    server_id: "s1",
    server_name: "香港-01",
    reason: "recovered",
    message: "已恢复",
    created_at: now - DAY,
  },
  {
    id: "e4",
    kind: "restored",
    user_id: "u1",
    username: "kenji",
    server_id: "s2",
    server_name: "东京-02",
    reason: "recovered,expired",
    message: "已恢复",
    created_at: now - 2 * DAY,
  },
];

const FORWARDS = [
  {
    id: "f1",
    server_id: "s1",
    server_name: "香港-01",
    listen_port: 24123,
    entry_address: "203.0.113.10:24123",
    target_host: "10.0.0.8",
    target_port: 443,
    protocol: "both",
    enabled: true,
    count_traffic: true,
    created_at: now - 30 * DAY,
  },
  {
    id: "f2",
    server_id: "s1",
    server_name: "香港-01",
    listen_port: 24124,
    entry_address: "203.0.113.10:24124",
    target_host: "db.internal.example.com",
    target_port: 5432,
    protocol: "tcp",
    enabled: false,
    count_traffic: false,
    created_at: now - 20 * DAY,
  },
  {
    id: "f3",
    server_id: "s2",
    server_name: "东京-02",
    listen_port: 24125,
    entry_address: "203.0.113.10:24125",
    target_host: "192.168.10.20",
    target_port: 8080,
    protocol: "tcp",
    enabled: true,
    count_traffic: false,
    created_at: now - 10 * DAY,
  },
];

async function open(
  path,
  { width = 1440, height = 1000, theme = "dark", locale = "zh-CN", mocks = {} } = {},
) {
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
  await context.addCookies([
    {
      name: "pierwave_session",
      value: SESSION,
      url: BASE,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const page = await context.newPage();

  for (const [pathname, body] of Object.entries(mocks)) {
    await page.route(
      (url) => url.origin === BASE && url.pathname === pathname,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        }),
    );
  }
  await page.goto(BASE + path, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  return { context, page };
}

async function shot(page, name, fullPage = true) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage, animations: "disabled" });
  return `${OUT}/${name}.png`;
}

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT: ${message}`);
}

async function overflow(page) {
  return page.evaluate(() => ({
    inner: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    overflow:
      document.documentElement.scrollWidth > window.innerWidth + 1 ||
      document.body.scrollWidth > window.innerWidth + 1,
  }));
}

// ---------------------------------------------------------------------------
// 9：我的转发
// ---------------------------------------------------------------------------
async function forwards(theme, width) {
  const height = width === 1440 ? 1000 : 844;
  const mocks = {
    "/api/v1/me/summary": summary({
      packages: PACKAGES,
      forwardServers: [
        { id: "s1", name: "香港-01" },
        { id: "s2", name: "东京-02" },
      ],
    }),
    "/api/v1/me/forwards": { items: FORWARDS, quota: { used: 3, limit: 5 } },
    "/api/v1/me/chains": { items: [], quota: { used: 0, limit: 1 } },
    "/api/v1/me/chain-templates": { items: [], quota: { used: 0, limit: 1 } },
    "/api/v1/me/forward-traffic": {
      totals: { bytes: 0, weighted: 0 },
      days: [],
      by_forward: [],
    },
  };
  const { context, page } = await open("/me/forwards", {
    width,
    height,
    theme,
    mocks,
  });
  await page
    .locator('table[data-slot="table"], [data-slot="mobile-data-card"]')
    .first()
    .waitFor();
  await page.waitForTimeout(250);

  const common = {
    overflow: await overflow(page),
    screenshot: await shot(page, `forwards-${width}-${theme}`),
  };
  assert(!common.overflow.overflow, `forwards ${width} ${theme} no overflow`);

  if (width === 1440) {
    const table = page.locator('[data-slot="table"]');
    assert((await table.count()) === 1, "desktop renders one table");
    const readout = await page.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(1), w: +r.width.toFixed(1) };
      };
      const headers = [...document.querySelectorAll('table thead th')];
      const rows = [...document.querySelectorAll("table tbody tr")];
      return {
        headers: headers.map((th) => ({
          text: th.innerText.trim(),
          align: getComputedStyle(th).textAlign,
          ...rect(th),
        })),
        rows: rows.length,
        first_row: rows[0]
          ? [...rows[0].querySelectorAll("td")].map((td) => ({
              ...rect(td),
              align: getComputedStyle(td).textAlign,
            }))
          : [],
        switches: [...document.querySelectorAll('table tbody tr [role="switch"]')].map(
          (el) => ({
            label: el.getAttribute("aria-label"),
            wrapper_text: el.parentElement.innerText.trim(),
          }),
        ),
        row_texts: rows.map((row) => row.innerText),
      };
    });
    assert(
      JSON.stringify(readout.headers.map((h) => h.text)) ===
        JSON.stringify(["入口", "目标", "协议", "计费", "启用", "操作"]),
      `headers are ${readout.headers.map((h) => h.text).join(" / ")}`,
    );
    assert(
      JSON.stringify(readout.headers.map((h) => h.align)) ===
        JSON.stringify(["left", "left", "left", "center", "center", "right"]),
      "header alignment",
    );
    assert(readout.rows === FORWARDS.length, "one row per forward");
    for (const [index, cell] of readout.first_row.entries()) {
      assert(
        Math.abs(cell.x - readout.headers[index].x) <= 1,
        `column ${index} aligns (header ${readout.headers[index].x}, cell ${cell.x})`,
      );
      assert(
        cell.align === readout.headers[index].align,
        `column ${index} cell alignment follows header`,
      );
    }
    assert(readout.switches.length === FORWARDS.length * 2, "two switches per row");
    for (const control of readout.switches) {
      assert(control.label && control.label.length > 0, "switch keeps aria-label");
    }
    // 计费原因必须可见（不只在 title / aria-label）：每行开关旁显示状态 + 原因；
    // 启用开关仍只保留控件（列头 / 字段标签已说明）。
    const billingSwitches = readout.switches.filter((control) =>
      /计费中|不计费/.test(control.wrapper_text),
    );
    const enabledSwitches = readout.switches.filter(
      (control) => !/计费中|不计费/.test(control.wrapper_text),
    );
    assert(billingSwitches.length === FORWARDS.length, "billing state is visible");
    assert(enabledSwitches.length === FORWARDS.length, "enabled switches stay");
    for (const control of enabledSwitches) {
      assert(control.wrapper_text === "", "enabled switch has no duplicated text");
    }
    for (const [index, text] of readout.row_texts.entries()) {
      const billing = FORWARDS[index].count_traffic;
      assert(
        text.includes(billing ? "计费中" : "不计费") &&
          text.includes(billing ? "仅管理员可关闭" : "管理员已关闭"),
        `row ${index} shows state + reason`,
      );
      if (!billing) {
        assert(!text.includes("仅管理员可关闭"), `row ${index} not locked`);
      }
      assert(!/已启用|已停用/.test(text), "no duplicated enabled copy");
    }
    await context.close();
    return { ...common, table: readout };
  }

  const cards = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-slot="mobile-data-card"]')];
    return {
      count: nodes.length,
      fields: nodes.map((card) => card.innerText),
      switches: nodes.flatMap((card) =>
        [...card.querySelectorAll('[role="switch"]')].map((el) => ({
          label: el.getAttribute("aria-label"),
          wrapper_text: el.closest("dd")?.innerText.trim() ?? "",
        })),
      ),
    };
  });
  assert((await page.locator("table").count()) === 0, "no table on 390");
  assert(cards.count === FORWARDS.length, "one card per forward");
  for (const [index, text] of cards.fields.entries()) {
    for (const label of ["目标", "协议", "计费", "启用"]) {
      assert(text.includes(label), `390 card labels ${label}`);
    }
    const billing = FORWARDS[index].count_traffic;
    assert(
      text.includes(billing ? "计费中" : "不计费") &&
        text.includes(billing ? "仅管理员可关闭" : "管理员已关闭"),
      `390 card ${index} shows billing state + reason`,
    );
    if (!billing) {
      assert(!text.includes("仅管理员可关闭"), `390 card ${index} not locked`);
    }
    assert(!/已启用|已停用/.test(text), "no duplicated enabled copy");
  }
  assert(cards.switches.length === FORWARDS.length * 2, "two switches per card");
  for (const control of cards.switches) {
    assert(control.label && control.label.length > 0, "card switch aria-label");
  }
  const billingCards = cards.switches.filter((control) =>
    /计费中|不计费/.test(control.wrapper_text),
  );
  assert(billingCards.length === FORWARDS.length, "390 billing state visible");
  for (const control of cards.switches.filter(
    (item) => !/计费中|不计费/.test(item.wrapper_text),
  )) {
    assert(control.wrapper_text === "", "390 enabled switch has no duplicated text");
  }
  await context.close();
  return { ...common, cards };
}

// ---------------------------------------------------------------------------
// 12：套餐两栏 + 事件时间线
// ---------------------------------------------------------------------------
async function packages(theme, width) {
  const height = width === 1440 ? 1000 : 844;
  const mocks = {
    "/api/v1/me/summary": summary({ packages: PACKAGES }),
    "/api/v1/me/events": { items: EVENTS },
  };
  const { context, page } = await open("/me/packages", {
    width,
    height,
    theme,
    mocks,
  });
  await page.locator('[data-slot="event-timeline"]').waitFor();
  await page.waitForTimeout(250);

  const readout = await page.evaluate(() => {
    const grid = document.querySelector('[data-slot="me-packages-grid"]');
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return {
        x: +r.x.toFixed(1),
        y: +r.y.toFixed(1),
        w: +r.width.toFixed(1),
        h: +r.height.toFixed(1),
        right: +r.right.toFixed(1),
        bottom: +r.bottom.toFixed(1),
      };
    };
    const children = grid ? [...grid.children].map(rect) : [];
    const timeline = document.querySelector('[data-slot="event-timeline"]');
    const historyCard = [...document.querySelectorAll('[data-slot="card"]')].find(
      (card) => card.innerText.includes("历史套餐"),
    );
    const currentCard = [...document.querySelectorAll('[data-slot="card"]')].find(
      (card) => card.innerText.includes("已开通套餐"),
    );
    const text = document.body.innerText;
    return {
      columns: grid
        ? getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length
        : null,
      children,
      progressbars: document.querySelectorAll('[role="progressbar"]').length,
      timeline_rows: timeline ? timeline.querySelectorAll("li").length : 0,
      restored_text: (text.match(/恢复/g) ?? []).length,
      recovered_duplicate: text.includes("已恢复"),
      removed_reason: text.includes("额度用尽"),
      history_visible: !!historyCard,
      history_text: historyCard?.innerText ?? "",
      current_text: currentCard?.innerText ?? "",
      history_rect: historyCard ? rect(historyCard) : null,
      current_rect: currentCard ? rect(currentCard) : null,
      timeline_rect: timeline ? rect(timeline) : null,
      timeline_text: timeline?.innerText ?? "",
      text: text.slice(0, 500),
    };
  });
  const overflowReadout = await overflow(page);
  const screenshot = await shot(page, `packages-${width}-${theme}`);

  assert(!overflowReadout.overflow, `packages ${width} ${theme} no overflow`);
  assert(
    readout.progressbars >= 2,
    `current packages have usage bars (${readout.progressbars})`,
  );
  assert(readout.history_visible, "history packages are visible");
  assert(readout.history_text.includes("试用 · 10G"), "expired instance listed");
  assert(readout.removed_reason, "removed event keeps its reason");
  assert(!readout.recovered_duplicate, "restored event never repeats 已恢复");
  assert(readout.restored_text >= 2, "restored events still say 恢复 once each");
  assert(readout.timeline_rows === EVENTS.length, "one timeline row per event");

  if (width === 1440) {
    assert(readout.columns === 2, `desktop two-column grid (${readout.columns})`);
    assert(
      readout.children[1]?.x >= readout.children[0]?.right - 1,
      "events sit to the right of the package column",
    );
    assert(
      readout.timeline_rect?.x > readout.current_rect?.x,
      "timeline is in the right column",
    );
  } else {
    assert(readout.columns === 1, `390 single column (${readout.columns})`);
    assert(
      readout.children[1]?.y >= readout.children[0]?.bottom - 1,
      "events stack below packages on 390",
    );
  }
  await context.close();
  return { ...readout, overflow: overflowReadout, screenshot };
}

// ---------------------------------------------------------------------------
// 空态
// ---------------------------------------------------------------------------
async function emptyStates() {
  const out = {};
  {
    const { context, page } = await open("/me/packages", {
      width: 1440,
      theme: "light",
      mocks: { "/api/v1/me/summary": summary({ packages: [] }) },
    });
    await page.waitForTimeout(300);
    const text = await page.locator("main").innerText();
    out.noPackages = {
      text: text.slice(0, 240),
      one_column:
        (await page.evaluate(
          () =>
            getComputedStyle(
              document.querySelector('[data-slot="me-packages-grid"]'),
            ).gridTemplateColumns.split(" ").filter(Boolean).length,
        )) === 1,
      screenshot: await shot(page, "packages-empty-1440-light"),
    };
    assert(text.includes("还没有套餐"), "page-level empty state");
    assert(out.noPackages.one_column, "empty page is single column");
    await context.close();
  }
  {
    const { context, page } = await open("/me/packages", {
      width: 390,
      height: 844,
      theme: "dark",
      mocks: {
        "/api/v1/me/summary": summary({ packages: PACKAGES }),
        "/api/v1/me/events": { items: [] },
      },
    });
    await page.waitForTimeout(350);
    const text = await page.locator("main").innerText();
    out.noEvents = {
      text: text.slice(0, 400),
      empty: text.includes("暂无事件"),
      screenshot: await shot(page, "packages-no-events-390-dark"),
    };
    assert(out.noEvents.empty, "events empty state");
    await context.close();
  }
  return out;
}

// ---------------------------------------------------------------------------
// 英文 390：标签更长时也不能横向溢出
// ---------------------------------------------------------------------------
async function english() {
  const out = {};
  {
    const { context, page } = await open("/me/forwards", {
      width: 390,
      height: 844,
      theme: "light",
      locale: "en",
      mocks: {
        "/api/v1/me/summary": summary({
          packages: PACKAGES,
          forwardServers: [{ id: "s1", name: "香港-01" }],
        }),
        "/api/v1/me/forwards": { items: FORWARDS, quota: { used: 3, limit: 5 } },
        "/api/v1/me/chains": { items: [], quota: { used: 0, limit: 1 } },
        "/api/v1/me/chain-templates": { items: [], quota: { used: 0, limit: 1 } },
        "/api/v1/me/forward-traffic": {
          totals: { bytes: 0, weighted: 0 },
          days: [],
          by_forward: [],
        },
      },
    });
    await page.locator('[data-slot="mobile-data-card"]').first().waitFor();
    await page.waitForTimeout(250);
    out.forwards = { overflow: await overflow(page) };
    out.forwards.screenshot = await shot(page, "forwards-390-en-light");
    assert(!out.forwards.overflow.overflow, "EN forwards 390 no overflow");
    await context.close();
  }
  {
    const { context, page } = await open("/me/packages", {
      width: 1440,
      theme: "light",
      locale: "en",
      mocks: {
        "/api/v1/me/summary": summary({ packages: PACKAGES }),
        "/api/v1/me/events": { items: EVENTS },
      },
    });
    await page.locator('[data-slot="event-timeline"]').waitFor();
    await page.waitForTimeout(250);
    const text = await page.locator("main").innerText();
    out.packages = {
      overflow: await overflow(page),
      columns: await page.evaluate(
        () =>
          getComputedStyle(
            document.querySelector('[data-slot="me-packages-grid"]'),
          ).gridTemplateColumns.split(" ").filter(Boolean).length,
      ),
      history: text.includes("Package history"),
      noDuplicate: !text.includes("Recovered"),
      text: text.slice(0, 300),
    };
    out.packages.screenshot = await shot(page, "packages-1440-en-light");
    assert(!out.packages.overflow.overflow, "EN packages 1440 no overflow");
    assert(out.packages.columns === 2, "EN packages 1440 two columns");
    assert(out.packages.history, "EN history visible");
    assert(out.packages.noDuplicate, "EN restored event not duplicated");
    await context.close();
  }
  return out;
}

try {
  results.forwards = {};
  for (const theme of ["dark", "light"]) {
    for (const width of [1440, 390]) {
      results.forwards[`${width}-${theme}`] = await forwards(theme, width);
    }
  }
  results.packages = {};
  for (const theme of ["dark", "light"]) {
    for (const width of [1440, 390]) {
      results.packages[`${width}-${theme}`] = await packages(theme, width);
    }
  }
  results.empty = await emptyStates();
  results.english = await english();
  results.ok = true;
} catch (error) {
  results.ok = false;
  results.error = String(error?.stack ?? error);
} finally {
  writeFileSync(`${OUT}/readout.json`, JSON.stringify(results, null, 2));
  await browser.close();
}
console.log(JSON.stringify(results, null, 2));
if (!results.ok) process.exitCode = 1;
