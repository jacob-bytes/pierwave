// 「新建转发链 / 新建转发」弹窗在 1440 / 390、亮暗下的宽度与溢出验收。
//
// 覆盖：
// - 弹窗固定宽度：1440 下 640px（`w-full sm:max-w-[640px]`），390 下 = 390-32；
// - 弹窗 scrollWidth == clientWidth，没有任何子元素右缘超出弹窗；
// - 模板下拉触发器 `w-full min-w-0`，选项状态点 / 名称在窄宽度下截断；
// - 模板路径换行（≥2 行、无 nowrap、无横向滚动），不是单行撑宽；
// - 底部按钮完全落在弹窗内，1440 右对齐；
// - 页面无横向溢出；
// - 「新建转发」弹窗同样不溢出；
// - 无 console / page 错误。
//
// 前置：`make web-build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-my-chain-dialog-fit.mjs`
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
  process.env.OUT_DIR ?? path.join(WEB, "screenshots", "my-chain-dialog-fit"),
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

const FORWARD_SERVERS = [
  { id: "srv-hk-1", name: "香港-01", online: true },
  { id: "srv-jp-1", name: "东京-01 · 备用入口", online: false },
  {
    id: "srv-sg-1",
    name: "新加坡-03 · 后端未上报在线状态的旧节点",
  },
];

// 第一个模板是默认选中项：8 跳、首跳 4 个候选，路径 640px 一行放不下。
const LONG_PATH = [
  "香港-01 / 香港-02 / 香港-03 / 香港-04",
  "东京-01",
  "首尔-02",
  "新加坡-03",
  "曼谷-04",
  "洛杉矶-05",
  "法兰克福-06",
  "大阪-01",
];
const LONG_PATH_TEXT = LONG_PATH.join(" → ");

const CHAIN_TEMPLATES = [
  {
    id: "tpl-long",
    name: "香港 → 大阪 · 八跳 · 长期回归线路",
    online_servers: 6,
    total_servers: 6,
    entry_port_start: 24000,
    entry_port_end: 24999,
    groups: LONG_PATH.map((label, seq) => ({
      seq,
      strategy: "weighted",
      server_ids: label.split(" / "),
      servers: label.split(" / ").map((name) => ({ id: name, name })),
    })),
  },
  {
    id: "tpl-short",
    name: "东京 → 洛杉矶（三跳）",
    online_servers: 2,
    total_servers: 3,
    entry_port_start: 24000,
    entry_port_end: 24999,
    groups: [
      { seq: 0, strategy: "weighted", servers: [{ id: "a", name: "东京-01" }] },
      { seq: 1, strategy: "weighted", servers: [{ id: "b", name: "洛杉矶-02" }] },
      { seq: 2, strategy: "weighted", servers: [{ id: "c", name: "法兰克福-03" }] },
    ],
  },
  {
    id: "tpl-unknown",
    name: "旧主控模板 · 不带在线统计的一份很长很长的模板名称",
    groups: [{ seq: 0, strategy: "weighted", servers: [{ id: "a", name: "东京-01" }] }],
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
    package: {
      name: "轻量 · 50G",
      traffic_limit: 50 * 1024 ** 3,
      expires_at: NOW + 26 * 86400,
    },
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
        user: {
          id: "u-kenji",
          username: USERNAME,
          role: "user",
          short_code: "d3adbeef01",
        },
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
      return json(route, {
        totals: { bytes: 0, weighted: 0 },
        days: [],
        by_forward: [],
      });
    }
    if (p === "/api/v1/me/chains") {
      return json(route, { items: [], quota: { used: 0, limit: 1 } });
    }
    if (p === "/api/v1/me/chain-templates") {
      return json(route, {
        items: CHAIN_TEMPLATES,
        quota: { used: 0, limit: 1 },
      });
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
  expected: { longPath: LONG_PATH_TEXT },
  screenshots: [],
  checks: [],
  metrics: {},
};
const failures = [];

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail });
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

async function shot(page, name) {
  const file = path.join(OUT, `${name}.png`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: file });
  report.screenshots.push(path.relative(ROOT, file));
}

async function openChainDialog(page) {
  const action = page.getByRole("button", { name: "新建转发链" }).first();
  await action.waitFor({ state: "visible", timeout: 10_000 });
  await action.scrollIntoViewIfNeeded();
  await action.click();
  await page.waitForSelector('[data-slot="dialog-content"]', {
    timeout: 10_000,
  });
  await page.waitForTimeout(350);
}

async function openForwardDialog(page) {
  const action = page.getByRole("button", { name: "新建转发" }).first();
  await action.waitFor({ state: "visible", timeout: 10_000 });
  await action.scrollIntoViewIfNeeded();
  await action.click();
  await page.waitForSelector("#my-forward-server", { timeout: 10_000 });
  await page.waitForTimeout(350);
}

async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => !document.querySelector('[role="dialog"]'),
    undefined,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(200);
}

/**
 * 弹窗几何读数：弹窗自身、内部所有元素右缘、路径行、页脚按钮、下拉触发器。
 */
async function measureDialog(page, label) {
  return page.evaluate((label) => {
    const round = (value) => Math.round(value * 100) / 100;
    const text = (node) => node?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const dialog = document.querySelector('[data-slot="dialog-content"]');
    if (!dialog) return { label, missing: true };
    const rect = dialog.getBoundingClientRect();
    const style = getComputedStyle(dialog);

    // 弹窗内所有可见后代（不含 fixed 定位的关闭按钮外的 portal 内容）。
    const offenders = [];
    for (const element of dialog.querySelectorAll("*")) {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      if (box.right > rect.right + 0.5 || box.left < rect.left - 0.5) {
        offenders.push({
          tag: element.tagName.toLowerCase(),
          slot: element.getAttribute("data-slot"),
          className:
            typeof element.className === "string"
              ? element.className.slice(0, 90)
              : null,
          left: round(box.left),
          right: round(box.right),
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        });
      }
    }

    const form = dialog.querySelector("form");
    const pathNode = dialog.querySelector('[data-slot="chain-path"]');
    const pathStyle = pathNode ? getComputedStyle(pathNode) : null;
    const pathBox = pathNode?.getBoundingClientRect() ?? null;
    const lineHeight = pathStyle
      ? Number.parseFloat(pathStyle.lineHeight) ||
        Number.parseFloat(pathStyle.fontSize) * 1.5
      : 0;
    const pathLines = pathBox && lineHeight ? pathBox.height / lineHeight : 0;

    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    const footerStyle = footer ? getComputedStyle(footer) : null;
    const footerRect = footer?.getBoundingClientRect() ?? null;
    const buttons = [...(footer?.querySelectorAll("button") ?? [])].map(
      (button) => {
        const box = button.getBoundingClientRect();
        return {
          label: text(button),
          left: round(box.left),
          right: round(box.right),
          top: round(box.top),
          bottom: round(box.bottom),
          width: round(box.width),
        };
      },
    );

    const trigger = dialog.querySelector('[data-slot="select-trigger"]');
    const triggerRect = trigger?.getBoundingClientRect() ?? null;
    const triggerStyle = trigger ? getComputedStyle(trigger) : null;
    const selectValue = dialog.querySelector('[data-slot="select-value"]');

    return {
      label,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement.scrollWidth,
      dialog: {
        left: round(rect.left),
        right: round(rect.right),
        top: round(rect.top),
        bottom: round(rect.bottom),
        width: round(rect.width),
        height: round(rect.height),
        scrollWidth: dialog.scrollWidth,
        clientWidth: dialog.clientWidth,
        overflow: style.overflow,
        maxWidth: style.maxWidth,
      },
      form: form
        ? {
            width: round(form.getBoundingClientRect().width),
            scrollWidth: form.scrollWidth,
            clientWidth: form.clientWidth,
            minWidth: getComputedStyle(form).minWidth,
          }
        : null,
      offenders,
      path: pathNode
        ? {
            text: text(pathNode),
            whiteSpace: pathStyle.whiteSpace,
            overflow: pathStyle.overflow,
            overflowWrap: pathStyle.overflowWrap,
            scrollWidth: pathNode.scrollWidth,
            clientWidth: pathNode.clientWidth,
            height: round(pathBox.height),
            lineHeight: round(lineHeight),
            lines: round(pathLines),
          }
        : null,
      footer: footer
        ? {
            left: round(footerRect.left),
            right: round(footerRect.right),
            width: round(footerRect.width),
            scrollWidth: footer.scrollWidth,
            clientWidth: footer.clientWidth,
            flexDirection: footerStyle.flexDirection,
            justifyContent: footerStyle.justifyContent,
            buttons,
          }
        : null,
      trigger: trigger
        ? {
            left: round(triggerRect.left),
            right: round(triggerRect.right),
            width: round(triggerRect.width),
            scrollWidth: trigger.scrollWidth,
            clientWidth: trigger.clientWidth,
            minWidth: triggerStyle.minWidth,
            text: text(selectValue),
          }
        : null,
    };
  }, label);
}

/** 下拉展开后的几何读数。 */
async function measureDropdown(page, label) {
  await page.waitForSelector('[role="option"]', { timeout: 10_000 });
  await page.waitForTimeout(300);
  return page.evaluate((label) => {
    const round = (value) => Math.round(value * 100) / 100;
    const text = (node) => node?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const content = document.querySelector('[data-slot="select-content"]');
    if (!content) return { label, missing: true };
    const rect = content.getBoundingClientRect();
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (option) => {
        const box = option.getBoundingClientRect();
        const name = option.querySelector(".truncate");
        const nameStyle = name ? getComputedStyle(name) : null;
        const dot = option.querySelector('[data-slot="status-dot"]');
        const summary = option.querySelector('[data-slot="status-summary"]');
        return {
          name: text(option.querySelector(".truncate")),
          height: round(box.height),
          left: round(box.left),
          right: round(box.right),
          scrollWidth: option.scrollWidth,
          clientWidth: option.clientWidth,
          dotVisible: Boolean(dot && dot.getBoundingClientRect().width > 0),
          summaryRight: summary
            ? round(summary.getBoundingClientRect().right)
            : null,
          nameStyle: nameStyle
            ? {
                overflow: nameStyle.overflow,
                textOverflow: nameStyle.textOverflow,
                whiteSpace: nameStyle.whiteSpace,
              }
            : null,
          nameWidth: name ? round(name.getBoundingClientRect().width) : null,
          nameScrollWidth: name ? name.scrollWidth : null,
        };
      },
    );
    return {
      label,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      content: {
        left: round(rect.left),
        right: round(rect.right),
        top: round(rect.top),
        bottom: round(rect.bottom),
        width: round(rect.width),
        scrollWidth: content.scrollWidth,
        clientWidth: content.clientWidth,
      },
      options,
    };
  }, label);
}

/* ------------------------------------------------------------------ */
/* 断言                                                                */
/* ------------------------------------------------------------------ */

function verifyDialog(
  data,
  { viewportWidth, label, expectPath, maxWidth = 640, hideOverflow = true },
) {
  const { dialog } = data;
  check(
    `${label}: 弹窗 scrollWidth == clientWidth`,
    dialog.scrollWidth === dialog.clientWidth,
    `${dialog.scrollWidth}/${dialog.clientWidth}`,
  );
  if (hideOverflow) {
    check(
      `${label}: 弹窗 overflow-hidden`,
      dialog.overflow === "hidden",
      dialog.overflow,
    );
  }
  check(
    `${label}: 弹窗在视口内`,
    dialog.left >= 0 && dialog.right <= viewportWidth + 0.5,
    JSON.stringify({ left: dialog.left, right: dialog.right }),
  );
  if (viewportWidth >= 640) {
    check(
      `${label}: 弹窗宽度 ${maxWidth}`,
      Math.abs(dialog.width - maxWidth) <= 1,
      `${dialog.width}`,
    );
  } else {
    check(
      `${label}: 窄屏弹窗 = 视口 - 32`,
      Math.abs(dialog.width - (viewportWidth - 32)) <= 1,
      `${dialog.width}`,
    );
  }
  check(
    `${label}: 无子元素右缘越界`,
    data.offenders.length === 0,
    JSON.stringify(data.offenders),
  );
  check(
    `${label}: 表单宽度不超出内容区`,
    data.form !== null &&
      data.form.width <= dialog.clientWidth &&
      data.form.scrollWidth <= data.form.clientWidth + 1,
    JSON.stringify(data.form),
  );

  if (expectPath) {
    check(`${label}: 路径文本完整`, data.path?.text === LONG_PATH_TEXT, data.path?.text);
    check(
      `${label}: 路径不 nowrap`,
      data.path?.whiteSpace !== "nowrap",
      data.path?.whiteSpace,
    );
    check(
      `${label}: 路径换行 ≥2 行`,
      (data.path?.lines ?? 0) >= 1.5,
      `lines=${data.path?.lines} h=${data.path?.height} lh=${data.path?.lineHeight}`,
    );
    check(
      `${label}: 路径无横向滚动`,
      data.path?.scrollWidth <= data.path?.clientWidth + 1,
      `${data.path?.scrollWidth}/${data.path?.clientWidth}`,
    );
  }

  if (data.footer) {
    check(
      `${label}: 页脚在弹窗内`,
      data.footer.left >= dialog.left - 0.5 &&
        data.footer.right <= dialog.right + 0.5,
      JSON.stringify({ left: data.footer.left, right: data.footer.right, dialog: dialog.right }),
    );
    check(
      `${label}: 页脚无横向溢出`,
      data.footer.scrollWidth <= data.footer.clientWidth + 1,
      `${data.footer.scrollWidth}/${data.footer.clientWidth}`,
    );
    check(
      `${label}: 页脚按钮 ≥2`,
      data.footer.buttons.length >= 2,
      `${data.footer.buttons.length}`,
    );
    for (const button of data.footer.buttons) {
      check(
        `${label}: 按钮「${button.label}」在弹窗内`,
        button.left >= dialog.left - 0.5 &&
          button.right <= dialog.right + 0.5 &&
          button.bottom <= dialog.bottom + 0.5,
        JSON.stringify({ button, right: dialog.right, bottom: dialog.bottom }),
      );
    }
    if (viewportWidth >= 640) {
      check(
        `${label}: 1440 页脚右对齐`,
        ["flex-end", "flow-end", "end", "right"].includes(
          data.footer.justifyContent,
        ),
        data.footer.justifyContent,
      );
      const last = data.footer.buttons.at(-1);
      const rightPad = dialog.right - last.right;
      check(
        `${label}: 右对齐贴边（≤16px）`,
        rightPad >= 0 && rightPad <= 16,
        `rightPad=${rightPad}`,
      );
    }
  }

  if (data.trigger) {
    check(
      `${label}: 下拉触发器在弹窗内`,
      data.trigger.left >= dialog.left - 0.5 &&
        data.trigger.right <= dialog.right + 0.5,
      JSON.stringify(data.trigger),
    );
    check(
      `${label}: 触发器 w-full`,
      Math.abs(data.trigger.width - (dialog.scrollWidth - 32)) <= 1,
      JSON.stringify(data.trigger),
    );
    check(
      `${label}: 触发器文本截断`,
      data.trigger.scrollWidth <= data.trigger.clientWidth + 1,
      `${data.trigger.scrollWidth}/${data.trigger.clientWidth}`,
    );
  }

  check(
    `${label}: 页面无横向溢出`,
    data.documentScrollWidth <= data.viewport.width,
    `${data.documentScrollWidth}/${data.viewport.width}`,
  );
}

function verifyDropdown(data, { viewportWidth, label }) {
  check(
    `${label}: 下拉展开宽度合理`,
    data.content.width > 0 && data.content.right <= viewportWidth + 0.5,
    JSON.stringify(data.content),
  );
  check(
    `${label}: 下拉无横向溢出`,
    data.content.scrollWidth <= data.content.clientWidth + 1,
    `${data.content.scrollWidth}/${data.content.clientWidth}`,
  );
  check(
    `${label}: 选项都在下拉内`,
    data.options.every(
      (option) =>
        option.left >= data.content.left - 0.5 &&
        option.right <= data.content.right + 0.5,
    ),
    JSON.stringify(data.options.map((o) => ({ l: o.left, r: o.right }))),
  );
  for (const option of data.options) {
    check(
      `${label}: 选项「${option.name.slice(0, 12)}」无横向溢出`,
      option.scrollWidth <= option.clientWidth + 1,
      `${option.scrollWidth}/${option.clientWidth}`,
    );
    check(
      `${label}: 选项「${option.name.slice(0, 12)}」单行`,
      option.height > 0 && option.height <= 40,
      `height=${option.height}`,
    );
  }
  const wrapped = data.options.filter(
    (option) => option.nameScrollWidth > option.nameWidth + 1,
  );
  for (const option of wrapped) {
    check(
      `${label}: 超长选项「${option.name.slice(0, 12)}」截断`,
      option.nameStyle?.overflow === "hidden" &&
        option.nameStyle?.textOverflow === "ellipsis",
      JSON.stringify(option.nameStyle),
    );
  }
  check(
    `${label}: 状态点在选项内`,
    data.options.every(
      (option) =>
        option.dotVisible &&
        (option.summaryRight === null || option.summaryRight <= option.right + 0.5),
    ),
    JSON.stringify(data.options.map((o) => o.summaryRight)),
  );
}

/* ------------------------------------------------------------------ */
/* 跑组合                                                              */
/* ------------------------------------------------------------------ */

const CASES = [
  { width: 1440, height: 1000, theme: "light" },
  { width: 1440, height: 1000, theme: "dark" },
  { width: 390, height: 844, theme: "light" },
  { width: 390, height: 844, theme: "dark" },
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

  // 新建转发链：默认选中第一条（长路径）模板。
  await openChainDialog(page);
  const closed = await measureDialog(page, `chain-closed-${viewportLabel}`);
  await shot(page, `chain-dialog-${viewportLabel}`);
  report.metrics[`dialog-chain-${viewportLabel}`] = closed;
  verifyDialog(closed, {
    viewportWidth: width,
    label: `chain ${viewportLabel}`,
    expectPath: true,
  });

  // 下拉展开。
  await page.locator("#my-chain-template").click();
  const dropdown = await measureDropdown(page, `chain-dropdown-${viewportLabel}`);
  const dropdownFile = path.join(OUT, `chain-dropdown-${viewportLabel}.png`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: dropdownFile });
  report.screenshots.push(path.relative(ROOT, dropdownFile));
  report.metrics[`dropdown-chain-${viewportLabel}`] = dropdown;
  verifyDropdown(dropdown, { viewportWidth: width, label: `chain ${viewportLabel}` });

  // 选「三跳」模板后，路径变短，弹窗仍然贴合。
  await page.getByRole("option", { name: /东京 → 洛杉矶/ }).click();
  await page.waitForTimeout(250);
  const shortPath = await measureDialog(page, `chain-short-${viewportLabel}`);
  report.metrics[`dialog-chain-short-${viewportLabel}`] = shortPath;
  await shot(page, `chain-dialog-short-path-${viewportLabel}`);
  verifyDialog(shortPath, {
    viewportWidth: width,
    label: `chain-short ${viewportLabel}`,
  });
  check(
    `chain-short ${viewportLabel}: 路径文本正确`,
    shortPath.path?.text === "东京-01 → 洛杉矶-02 → 法兰克福-03",
    shortPath.path?.text,
  );

  await closeDialog(page);

  // 新建转发：同一套外壳。
  await openForwardDialog(page);
  const forward = await measureDialog(page, `forward-${viewportLabel}`);
  await shot(page, `forward-dialog-${viewportLabel}`);
  report.metrics[`dialog-forward-${viewportLabel}`] = forward;
  verifyDialog(forward, {
    viewportWidth: width,
    label: `forward ${viewportLabel}`,
    maxWidth: 448,
    hideOverflow: false,
  });
  await page.locator("#my-forward-server").click();
  await page.waitForSelector('[role="option"]', { timeout: 10_000 });
  const forwardDropdown = await measureDropdown(
    page,
    `forward-dropdown-${viewportLabel}`,
  );
  const forwardFile = path.join(OUT, `forward-dropdown-${viewportLabel}.png`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: forwardFile });
  report.screenshots.push(path.relative(ROOT, forwardFile));
  report.metrics[`dropdown-forward-${viewportLabel}`] = forwardDropdown;
  verifyDropdown(forwardDropdown, {
    viewportWidth: width,
    label: `forward ${viewportLabel}`,
  });

  check(
    `${viewportLabel}: 无 console / page 错误`,
    errors.length === 0,
    errors.join(" | "),
  );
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
  `# 新建转发链 / 新建转发 弹窗宽度与溢出验收

**中文**：1440 / 390、亮暗下，两个自助创建弹窗的截图与读数。

- \`chain-dialog-{1440,390}-{light,dark}.png\`：默认选中八跳长路径模板时的弹窗整体；
- \`chain-dialog-short-path-{1440,390}-{light,dark}.png\`：切到三跳短路径模板；
- \`chain-dropdown-{1440,390}-{light,dark}.png\`：模板下拉展开（含超长模板名 / 状态点）；
- \`forward-dialog-{1440,390}-{light,dark}.png\`：新建转发弹窗；
- \`forward-dropdown-{1440,390}-{light,dark}.png\`：转发服务器下拉展开；
- 弹窗 \`w-full sm:max-w-[640px] overflow-hidden\`（sm 起 640，窄屏保留 2rem 边距），
  1440 下实测宽 640，390 下 = 视口 - 32；
- 弹窗 \`scrollWidth == clientWidth\`，无任何子元素右缘超出弹窗；
- 模板路径 \`line-clamp-2 break-words\`，长路径换行（≥2 行）、无横向滚动；
- 模板下拉触发器 \`w-full min-w-0\`，选项名称截断、状态点与小字留在选项内；
- 页脚按钮完全落在弹窗内，1440 下右对齐；
- 页面无横向溢出。

**English**: Evidence for the two self-service create dialogs at 1440 / 390 in
light and dark.

- \`chain-dialog-{1440,390}-{light,dark}.png\`: the chain dialog with the default
  eight-hop long-path template;
- \`chain-dialog-short-path-{1440,390}-{light,dark}.png\`: switched to the
  three-hop short-path template;
- \`chain-dropdown-{1440,390}-{light,dark}.png\`: the template select open, with
  the over-long template name and status dot;
- \`forward-dialog-{1440,390}-{light,dark}.png\`: the forward dialog;
- \`forward-dropdown-{1440,390}-{light,dark}.png\`: the forward server select open;
- The dialog uses \`w-full sm:max-w-[640px] overflow-hidden\` (640 from the sm
  breakpoint, 2rem gutter below it); measured 640 at 1440,
  viewport-32 at 390;
- \`scrollWidth == clientWidth\` on the dialog, and no descendant crosses its right
  edge;
- The template path uses \`line-clamp-2 break-words\`, wraps to at least two lines
  and never scrolls horizontally;
- The template trigger is \`w-full min-w-0\`; option names truncate and the status
  dot / summary stay inside the option;
- Footer buttons stay inside the dialog and are right aligned at 1440;
- No horizontal page overflow.

Generated: ${report.generatedAt}
Checks: ${passed}/${report.checks.length} passed
`,
);

console.log(`screenshots: ${report.screenshots.length}`);
console.log(`checks: ${passed}/${report.checks.length} passed, ${failed} failed`);
if (failed > 0) {
  for (const failure of failures.slice(0, 12)) {
    console.error(`FAIL ${failure.name}: ${failure.detail}`);
  }
  process.exitCode = 1;
}
