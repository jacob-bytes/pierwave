// 「新建转发 / 新建转发链」下拉状态点验收：1440 / 390、亮暗下的截图与读数。
//
// 覆盖：
// - 转发服务器：online true / false / 缺失 → 绿 / 红 / 灰「状态未知」；
// - 链模板：3/3 → 绿、1/3 → 琥珀、0/3 → 红、字段缺失 → 灰；
// - 状态点 8px，只有绿点带 `status-breathe`（动画名 status-breathe），其余静止；
// - 每个点都有 aria-label；选项 title 给出「3 台服务器全部在线」「1/3 台在线」；
// - 链模板选项右侧有可见小字 3/3 在线 / 状态未知，窄屏不被挤断（无横向溢出）；
// - 触发器仍只显示名称，不因状态内容被撑开；
// - 无 console / page 错误。
//
// 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-me-status-dots.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "me-status-dots"),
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

// 转发服务器：覆盖三种状态 + 一个超长名字（390 下必须截断而不是撑破）。
const FORWARD_SERVERS = [
  { id: "srv-online", name: "东京 01", online: true },
  { id: "srv-offline", name: "法兰克福 02", online: false },
  {
    id: "srv-unknown",
    name: "新加坡 03 · 后端未上报在线状态的旧节点",
  },
  { id: "srv-online-2", name: "圣保罗 04", online: true },
];

// 链模板：3/3、1/3、0/3、字段缺失；名字同样带一个超长项。
const CHAIN_TEMPLATES = [
  {
    id: "tpl-all",
    name: "东京 → 洛杉矶（三跳）",
    online_servers: 3,
    total_servers: 3,
    groups: [
      { seq: 0, strategy: "weighted", server_ids: ["srv-online"], servers: [{ id: "srv-online", name: "东京 01" }] },
      { seq: 1, strategy: "weighted", server_ids: ["srv-online-2"], servers: [{ id: "srv-online-2", name: "洛杉矶 02" }] },
      { seq: 2, strategy: "weighted", server_ids: ["srv-offline"], servers: [{ id: "srv-offline", name: "法兰克福 03" }] },
    ],
  },
  {
    id: "tpl-partial",
    name: "香港 → 法兰克福（双击切换）",
    online_servers: 1,
    total_servers: 3,
    groups: [
      { seq: 0, strategy: "weighted", server_ids: ["srv-offline"], servers: [{ id: "srv-offline", name: "法兰克福 03" }] },
      { seq: 1, strategy: "weighted", server_ids: ["srv-online"], servers: [{ id: "srv-online", name: "香港 01" }] },
    ],
  },
  {
    id: "tpl-offline",
    name: "新加坡 → 悉尼（两跳）",
    online_servers: 0,
    total_servers: 3,
    groups: [
      { seq: 0, strategy: "weighted", server_ids: ["srv-unknown"], servers: [{ id: "srv-unknown", name: "新加坡 03" }] },
      { seq: 1, strategy: "weighted", server_ids: ["srv-offline"], servers: [{ id: "srv-offline", name: "悉尼 04" }] },
    ],
  },
  {
    id: "tpl-unknown",
    name: "旧主控模板 · 不带在线统计的一份很长很长的模板名称",
    groups: [
      { seq: 0, strategy: "weighted", server_ids: ["srv-online"], servers: [{ id: "srv-online", name: "东京 01" }] },
    ],
  },
];

function meSummary() {
  return {
    user: {
      id: "u-kenji",
      username: USERNAME,
      email: null,
      role: "user",
      short_code: "d3adbeef01",
      used_bytes: 0,
      quota_bytes: 50 * 1024 ** 3,
      quota_exceeded: false,
    },
    package: { name: "轻量 · 50G", traffic_limit: 50 * 1024 ** 3, expires_at: NOW + 26 * 86400 },
    usage: {
      used_bytes: 0,
      remaining_bytes: 50 * 1024 ** 3,
      days_left: 26,
      status: "active",
    },
    nodes: [],
    nodes_unavailable: 0,
    subscription: { url: `${BASE}/api/v1/sub/d3adbeef01`, updated_at: NOW - 86400 },
    forward_limit: 5,
    forward_servers: FORWARD_SERVERS,
    packages: [],
    traffic: { today_bytes: 0, month_bytes: 0 },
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

async function mockApi(page) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === "/api/v1/auth/me") {
      return json(route, {
        user: { id: "u-kenji", username: USERNAME, role: "user", short_code: "d3adbeef01" },
      });
    }
    if (p === "/api/v1/health") {
      return json(route, { status: "ok", version: "0.19.3", panel_name: "PierWave" });
    }
    if (p === "/api/v1/me/summary") return json(route, meSummary());
    if (p === "/api/v1/me/traffic") return json(route, { days: [] });
    if (p === "/api/v1/sessions") return json(route, { items: [] });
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
    if (p === "/api/v1/me/forwards") {
      return json(route, {
        items: [],
        quota: { used: 0, limit: 5 },
        servers: FORWARD_SERVERS,
        available_servers: FORWARD_SERVERS,
      });
    }
    if (p === "/api/v1/me/forward-traffic") {
      return json(route, { totals: { bytes: 0, weighted: 0 }, days: [], by_forward: [] });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 1 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, { items: CHAIN_TEMPLATES, quota: { used: 0, limit: 1 } });
    }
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

async function newPage({ width, height, theme }) {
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
  await mockApi(page);
  return { context, page, errors };
}

async function openDropdown(page, { button, trigger }) {
  const action = page.getByRole("button", { name: button }).first();
  await action.waitFor({ state: "visible", timeout: 10_000 });
  await action.scrollIntoViewIfNeeded();
  await action.click();
  await page.waitForSelector(`#${trigger}`, { timeout: 10_000 });
  await page.locator(`#${trigger}`).click();
  await page.waitForSelector('[role="option"]', { timeout: 10_000 });
  // 下拉动画 200ms；等稳定后再截图 / 量。
  await page.waitForTimeout(350);
}

async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => !document.querySelector('[role="dialog"]'),
    undefined,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(200);
}

async function measure(page, label) {
  return page.evaluate((label) => {
    const toneOf = (dot) => dot?.getAttribute("data-status-tone") ?? null;
    const text = (node) => node?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const rgb = (value) => {
      const probe = document.createElement("span");
      probe.style.color = value;
      document.body.append(probe);
      const computed = getComputedStyle(probe).color;
      probe.remove();
      return computed;
    };
    const tokens = {
      success: rgb("var(--success-fill)"),
      warning: rgb("var(--warning-fill)"),
      destructive: rgb("var(--destructive-fill)"),
    };
    const options = [...document.querySelectorAll('[role="option"]')];
    const content = document.querySelector('[data-slot="select-content"]');
    const contentRect = content?.getBoundingClientRect() ?? null;
    const triggerText = {
      forward: text(document.querySelector('[data-slot="select-value"]')),
    };
    return {
      label,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      content: contentRect
        ? {
            left: contentRect.left,
            right: contentRect.right,
            top: contentRect.top,
            bottom: contentRect.bottom,
            scrollWidth: content.scrollWidth,
            clientWidth: content.clientWidth,
          }
        : null,
      triggerText,
      options: options.map((option) => {
        const dot = option.querySelector('[data-slot="status-dot"]');
        const summary = option.querySelector('[data-slot="status-summary"]');
        const name = option.querySelector(".truncate");
        const dotStyle = dot ? getComputedStyle(dot) : null;
        const rect = option.getBoundingClientRect();
        return {
          name: text(name),
          tone: toneOf(dot),
          ariaLabel: dot?.getAttribute("aria-label") ?? null,
          title: option.getAttribute("title"),
          summary: summary ? text(summary) : null,
          dot: dotStyle
            ? {
                width: dotStyle.width,
                height: dotStyle.height,
                backgroundColor: dotStyle.backgroundColor,
                animationName: dotStyle.animationName,
              }
            : null,
          nameStyle: name
            ? {
                overflow: getComputedStyle(name).overflow,
                textOverflow: getComputedStyle(name).textOverflow,
                whiteSpace: getComputedStyle(name).whiteSpace,
              }
            : null,
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height },
          scrollWidth: option.scrollWidth,
          clientWidth: option.clientWidth,
        };
      }),
      tokens,
    };
  }, label);
}

/* ------------------------------------------------------------------ */
/* 断言                                                                */
/* ------------------------------------------------------------------ */

const FORWARD_EXPECT = [
  { tone: "online", label: "在线", title: "该服务器在线", summary: null, color: "success", breathe: true },
  { tone: "offline", label: "离线", title: "该服务器离线", summary: null, color: "destructive", breathe: false },
  { tone: "unknown", label: "状态未知", title: "后端暂未提供该服务器的在线状态", summary: null, color: "muted", breathe: false },
  { tone: "online", label: "在线", title: "该服务器在线", summary: null, color: "success", breathe: true },
];

const CHAIN_EXPECT = [
  { tone: "online", label: "全部在线", title: "3 台服务器全部在线", summary: "3/3 在线", color: "success", breathe: true },
  { tone: "partial", label: "部分离线", title: "1/3 台在线", summary: "1/3 在线", color: "warning", breathe: false },
  { tone: "offline", label: "全部离线", title: "3 台服务器全部离线", summary: "0/3 在线", color: "destructive", breathe: false },
  { tone: "unknown", label: "状态未知", title: "后端暂未提供模板服务器的在线状态", summary: "状态未知", color: "muted", breathe: false },
];

function verify(kind, data, expected, viewportLabel) {
  check(`${kind} ${viewportLabel}: 选项数量`, data.options.length === expected.length, `${data.options.length}/${expected.length}`);
  const toneCounts = data.options.reduce((acc, option) => {
    acc[option.tone] = (acc[option.tone] ?? 0) + 1;
    return acc;
  }, {});
  report.metrics[`${kind}-${viewportLabel}`] = {
    tones: toneCounts,
    options: data.options.map((option) => ({
      tone: option.tone,
      ariaLabel: option.ariaLabel,
      title: option.title,
      summary: option.summary,
      dot: option.dot,
    })),
  };

  expected.forEach((want, index) => {
    const option = data.options[index];
    check(`${kind} ${viewportLabel} #${index}: tone`, option?.tone === want.tone, `${option?.tone}`);
    check(`${kind} ${viewportLabel} #${index}: aria-label`, option?.ariaLabel === want.label, `${option?.ariaLabel}`);
    check(
      `${kind} ${viewportLabel} #${index}: tooltip`,
      typeof option?.title === "string" && option.title.includes(want.title),
      `${option?.title}`,
    );
    check(`${kind} ${viewportLabel} #${index}: 8px dot`, option?.dot?.width === "8px" && option?.dot?.height === "8px", JSON.stringify(option?.dot));
    check(
      `${kind} ${viewportLabel} #${index}: 呼吸仅绿点`,
      want.breathe
        ? option?.dot?.animationName === "status-breathe"
        : option?.dot?.animationName === "none",
      `${option?.dot?.animationName}`,
    );
    if (want.color === "muted") {
      check(
        `${kind} ${viewportLabel} #${index}: 灰点不动`,
        option?.dot?.backgroundColor !== data.tokens.success &&
          option?.dot?.backgroundColor !== data.tokens.warning &&
          option?.dot?.backgroundColor !== data.tokens.destructive,
        `${option?.dot?.backgroundColor}`,
      );
    } else {
      check(
        `${kind} ${viewportLabel} #${index}: 颜色 ${want.color}`,
        option?.dot?.backgroundColor === data.tokens[want.color],
        `${option?.dot?.backgroundColor} != ${data.tokens[want.color]}`,
      );
    }
    if (want.summary !== null) {
      check(`${kind} ${viewportLabel} #${index}: 可见小字`, option?.summary === want.summary, `${option?.summary}`);
    }
    check(
      `${kind} ${viewportLabel} #${index}: 单行不换行`,
      option?.rect?.height > 0 && option.rect.height <= 40,
      `height=${option?.rect?.height}`,
    );
    check(
      `${kind} ${viewportLabel} #${index}: 选项无横向溢出`,
      option?.scrollWidth <= option?.clientWidth + 1,
      `${option?.scrollWidth}/${option?.clientWidth}`,
    );
    check(
      `${kind} ${viewportLabel} #${index}: 名称可截断`,
      option?.nameStyle?.overflow === "hidden" && option?.nameStyle?.textOverflow === "ellipsis",
      JSON.stringify(option?.nameStyle),
    );
  });

  check(
    `${kind} ${viewportLabel}: 页面无横向溢出`,
    data.documentScrollWidth <= data.viewport.width,
    `${data.documentScrollWidth}/${data.viewport.width}`,
  );
  check(
    `${kind} ${viewportLabel}: 下拉在视口内`,
    Boolean(data.content) &&
      data.content.left >= 0 &&
      data.content.right <= data.viewport.width + 0.5,
    JSON.stringify(data.content),
  );
}

/* ------------------------------------------------------------------ */
/* 跑组合                                                              */
/* ------------------------------------------------------------------ */

const CASES = [
  { width: 1440, height: 1000, theme: "dark" },
  { width: 1440, height: 1000, theme: "light" },
  { width: 390, height: 844, theme: "dark" },
  { width: 390, height: 844, theme: "light" },
];

for (const { width, height, theme } of CASES) {
  const viewportLabel = `${width}-${theme}`;
  const { context, page, errors } = await newPage({ width, height, theme });

  await page.goto(`${BASE}/me/forwards`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => {
      const visible = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return (
        visible('[data-slot="me-bottom-nav"]') ||
        visible('[data-slot="me-tabs"]')
      );
    },
    null,
    { timeout: 10000 },
  );

  // 新建转发
  await openDropdown(page, {
    button: "新建转发",
    trigger: "my-forward-server",
  });
  const forwardData = await measure(page, `forward-${viewportLabel}`);
  const forwardFile = path.join(OUT, `forward-${viewportLabel}.png`);
  await page.screenshot({ path: forwardFile });
  report.screenshots.push(path.relative(ROOT, forwardFile));
  verify("forward", forwardData, FORWARD_EXPECT, viewportLabel);
  check(
    `forward ${viewportLabel}: 触发器未被状态内容撑开`,
    /^(选择服务器|东京 01)$/.test(forwardData.triggerText.forward),
    forwardData.triggerText.forward,
  );
  // 选中后触发器仍是纯名称：Radix 不会把状态点 / 小字 portal 回触发器。
  await page.getByRole("option").first().click();
  await page.waitForTimeout(200);
  const forwardTriggerAfter = (
    await page.locator('[data-slot="select-value"]').innerText()
  ).trim();
  check(
    `forward ${viewportLabel}: 选中后触发器只显示名称`,
    forwardTriggerAfter === "东京 01",
    forwardTriggerAfter,
  );
  await closeDialog(page);

  // 新建转发链（同一页下方的卡片）
  await openDropdown(page, {
    button: "新建转发链",
    trigger: "my-chain-template",
  });
  const chainData = await measure(page, `chain-${viewportLabel}`);
  const chainFile = path.join(OUT, `chain-${viewportLabel}.png`);
  await page.screenshot({ path: chainFile });
  report.screenshots.push(path.relative(ROOT, chainFile));
  verify("chain", chainData, CHAIN_EXPECT, viewportLabel);
  check(
    `chain ${viewportLabel}: 触发器只显示名称`,
    chainData.triggerText.forward === "东京 → 洛杉矶（三跳）",
    chainData.triggerText.forward,
  );
  await page.getByRole("option").nth(1).click();
  await page.waitForTimeout(200);
  const chainTriggerAfter = (
    await page.locator('[data-slot="select-value"]').innerText()
  ).trim();
  check(
    `chain ${viewportLabel}: 选中后触发器只显示名称`,
    chainTriggerAfter === "香港 → 法兰克福（双击切换）",
    chainTriggerAfter,
  );

  check(`${viewportLabel}: 无 console / page 错误`, errors.length === 0, errors.join(" | "));
  await context.close();
}

await browser.close();
server.close();

const passed = report.checks.filter((item) => item.ok).length;
const failed = report.checks.filter((item) => !item.ok).length;
report.summary = { total: report.checks.length, passed, failed };
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

writeFileSync(
  path.join(OUT, "README.md"),
  `# 新建转发 / 新建转发链下拉状态点验收

**中文**：两种下拉在 1440 / 390、亮暗下的截图与读数。

- \`{forward,chain}-{1440,390}-{dark,light}.png\`：共 8 张，打开下拉后的整屏；
- 转发服务器：绿（在线）/ 红（离线）/ 灰（状态未知）；
- 链模板：绿（3/3 全部在线）/ 琥珀（1/3 部分在线）/ 红（0/3 全部离线）/ 灰（旧后端缺字段）；
- 状态点 8px，只有绿点带 \`status-breathe\`（2s 呼吸，reduced-motion 下关闭）；
- 每个点都有 \`aria-label\`（在线 / 离线 / 状态未知 / 全部在线 / 部分离线 / 全部离线）；
- 选项 \`title\` 是悬停 tooltip：例如「3 台服务器全部在线」「1/3 台在线」；
- 链模板选项右侧显示「3/3 在线」「1/3 在线」「0/3 在线」「状态未知」；
- 390 下名称截断、状态点与小字都在选项内，页面无横向溢出；
- 触发器仍只显示名称，不因状态点 / 小字被撑开。

**English**: Evidence for the status dots in the two self-service create dialogs,
at 1440 / 390 in dark and light.

- \`{forward,chain}-{1440,390}-{dark,light}.png\`: 8 full-screen shots with the
  dropdown open;
- Forward servers: green (online) / red (offline) / gray (unknown);
- Chain templates: green (3/3 all online) / amber (1/3 partially online) /
  red (0/3 all offline) / gray (legacy backend without the fields);
- Dots are 8px; only the green dot breathes via \`status-breathe\` (2s, disabled
  under reduced motion);
- Every dot has an \`aria-label\` (Online / Offline / Status unknown / All online /
  Partially offline / All offline);
- The option \`title\` is the hover tooltip, e.g. "All 3 servers online" /
  "1/3 servers online";
- Chain option shows a visible summary on the right: "3/3 online", "1/3 online",
  "0/3 online", "Status unknown";
- At 390 names truncate; dots and summary stay inside the option and the page
  never overflows horizontally;
- The trigger still shows the name only.

Generated: ${report.generatedAt}
Checks: ${passed}/${report.checks.length} passed
`,
);

console.log(`screenshots: ${report.screenshots.length}`);
console.log(`checks: ${passed}/${report.checks.length} passed, ${failed} failed`);
if (failed > 0) {
  for (const failure of report.failures ?? []) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
