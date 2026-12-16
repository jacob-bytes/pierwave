#!/usr/bin/env node
/**
 * 本轮剩余界面 / 运维项的浏览器验收（真实主控）。
 *
 * 覆盖 / Covers:
 *   - 8 张表在 1024 下无卡片内横向滚动，1440 / 390 不回归（度量写 report.json）；
 *   - 服务器编辑弹窗的 name / address 可编辑、必填校验、未保存关闭确认；
 *   - 新建服务器关闭确认 + 一次性 token 关闭确认；
 *   - 节点表单 SNI 写回 REALITY serverNames / TLS serverName 的 JSON；
 *   - 节点 390 开关宽度、SS 长名称不被挤成几像素；
 *   - 管理端 pending 订单的取消入口与确认框（不真的提交，避免破坏数据）。
 *
 * 前置 / Prerequisite:
 *   master 已启动，admin / devpass 可登录；建议使用 data/preview.db 的临时副本。
 *   PIERWAVE_ADMIN_PASSWORD=devpass PIERWAVE_ADDR=127.0.0.1:8798 \
 *   PIERWAVE_DB='sqlite:///tmp/pw-residual-ui.db?mode=rwc' \
 *   ./target/debug/pierwave-master
 *
 * 用法 / Usage:
 *   BASE=http://127.0.0.1:8798 node web/screenshots/residual-ui/shots.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const BASE = process.env.BASE ?? "http://127.0.0.1:8798";
const PASSWORD = process.env.ADMIN_PASSWORD ?? "devpass";
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = HERE;
mkdirSync(OUT, { recursive: true });

const REPORT = {
  base: BASE,
  generatedAt: new Date().toISOString(),
  tables: [],
  dialogs: {},
  nodes: {},
  shots: [],
};

function log(message) {
  console.log(message);
}

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  const npxRoot = path.join(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        path.join(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      const mod = await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
      if (mod.chromium) return mod.chromium;
    } catch {
      /* try next */
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or install playwright");
}

async function login() {
  const response = await fetch(`${BASE}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD }),
  });
  assert.equal(response.status, 200, `login failed: ${response.status}`);
  const cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .find((item) => item.startsWith("pierwave_session="));
  assert.ok(cookie, "no session cookie");
  const [name, value] = cookie.split("=");
  return { name, value, raw: cookie };
}

const session = await login();
const cookieHeader = { Cookie: session.raw };

async function api(method, pathname, body) {
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...cookieHeader,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const value = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${pathname} -> ${response.status}: ${text.slice(0, 400)}`);
  return value;
}

/* ------------------------------------------------------------------ */
/* 夹具 / Fixtures                                                     */
/* ------------------------------------------------------------------ */

async function ensureSeed() {
  const servers = (await api("GET", "/api/v1/servers")).items;
  let server = servers.find((item) => item.name === "Residual UI 验证");
  if (!server) {
    server = (
      await api("POST", "/api/v1/servers", {
        name: "Residual UI 验证",
        address: "203.0.113.99",
        xray_mode: "external",
      })
    ).server;
  }

  const certificates = (await api("GET", "/api/v1/certificates")).items;
  let certificate = certificates.find(
    (item) => item.name === "residual-ui.example.com",
  );
  if (!certificate) {
    const dir = mkdtempSync(path.join(tmpdir(), "pw-residual-ui-"));
    const certFile = path.join(dir, "cert.pem");
    const keyFile = path.join(dir, "key.pem");
    try {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyFile,
          "-out",
          certFile,
          "-days",
          "365",
          "-subj",
          "/CN=residual.example.com",
          "-addext",
          "subjectAltName=DNS:residual.example.com",
        ],
        { stdio: "ignore" },
      );
      certificate = (
        await api("POST", "/api/v1/certificates", {
          name: "residual-ui.example.com",
          cert_pem: readFileSync(certFile, "utf8"),
          key_pem: readFileSync(keyFile, "utf8"),
        })
      ).certificate;
    } catch (error) {
      log(`SKIP certificate seed: ${error}`);
    }
  }

  const nodesResponse = await api("GET", `/api/v1/servers/${server.id}/nodes`);
  const existing = new Map(
    (nodesResponse.items ?? []).map((node) => [node.name, node]),
  );
  if (!existing.has("residual-reality")) {
    await api("POST", `/api/v1/servers/${server.id}/nodes`, {
      name: "residual-reality",
      protocol: "vless",
      transport: "tcp",
      security: "reality",
      port: 34443,
      config: {
        settings: { clients: [], decryption: "none" },
        streamSettings: {
          network: "tcp",
          security: "reality",
          realitySettings: {
            show: false,
            dest: "www.example.com:443",
            xver: 0,
            serverNames: ["old.example.com"],
            privateKey: "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo",
            shortIds: ["abcd1234"],
          },
        },
      },
    });
  }
  if (certificate && !existing.has("residual-tls")) {
    await api("POST", `/api/v1/servers/${server.id}/nodes`, {
      name: "residual-tls",
      protocol: "trojan",
      transport: "tcp",
      security: "tls",
      port: 34444,
      cert_id: certificate.id,
      config: {
        settings: { clients: [] },
        streamSettings: {
          network: "tcp",
          security: "tls",
          tlsSettings: { serverName: "old-tls.example.com" },
        },
      },
    });
  }
  const ssName = "residual-shadowsocks-用于移动端与名称列布局验证";
  if (!existing.has(ssName)) {
    await api("POST", `/api/v1/servers/${server.id}/nodes`, {
      name: ssName,
      protocol: "shadowsocks",
      transport: "tcp",
      security: "none",
      port: 34445,
      config: {
        settings: {
          method: "2022-blake3-chacha20-poly1305",
          password: Buffer.alloc(32, 7).toString("base64"),
          network: "tcp",
        },
        stream: { network: "tcp", security: "none" },
      },
    });
  }
  return { server, ssName };
}

const { server, ssName } = await ensureSeed();
const pendingOrders = (await api("GET", "/api/v1/orders?status=pending")).items;

/* ------------------------------------------------------------------ */
/* 浏览器                                                              */
/* ------------------------------------------------------------------ */

const chromium = await loadPlaywright();
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function open({ width, height = 900, theme = "light", locale = "zh-CN" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    locale,
  });
  await context.addCookies([
    {
      name: session.name,
      value: session.value,
      url: `${BASE}/`,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await context.addInitScript(
    ({ theme, locale }) => {
      localStorage.setItem("pierwave.theme", theme);
      localStorage.setItem("pierwave.locale", locale);
    },
    { theme, locale },
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return { context, page, errors };
}

async function shot(page, name, { fullPage = false } = {}) {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, fullPage, animations: "disabled" });
  REPORT.shots.push(name);
  log(`saved ${name}.png`);
}

async function goto(page, pathname) {
  await page.goto(`${BASE}${pathname}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(350);
}

const TABLE_PAGES = [
  { key: "servers", path: "/servers", mobileCards: true },
  { key: "nodes", path: `/servers/${server.id}/nodes`, mobileCards: true },
  { key: "users", path: "/users", mobileCards: true },
  { key: "packages", path: "/packages", mobileCards: true },
  { key: "orders", path: "/orders", mobileCards: true },
  { key: "audit", path: "/logs?tab=audit", mobileCards: true },
  { key: "rules", path: "/settings?tab=templates", mobileCards: false },
  { key: "certificates", path: "/settings?tab=certificates", mobileCards: false },
];

for (const width of [1024, 1440, 390]) {
  const { context, page, errors } = await open({
    width,
    height: width === 390 ? 844 : 900,
  });
  for (const entry of TABLE_PAGES) {
    await goto(page, entry.path);
    const metrics = await page.evaluate(() => {
      const containers = [
        ...document.querySelectorAll('[data-slot="table-container"]'),
      ].filter((node) => node.clientWidth > 0);
      return {
        viewport: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        tables: containers.map((node) => ({
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          overflowing: node.scrollWidth > node.clientWidth + 1,
        })),
        mobileCards: document.querySelectorAll(
          '[data-slot="mobile-data-card"]',
        ).length,
      };
    });
    assert(
      metrics.docScrollWidth <= width + 1,
      `${width} ${entry.key}: 页面不能出现横向滚动（${metrics.docScrollWidth}）`,
    );
    if (width === 1024) {
      for (const table of metrics.tables) {
        assert(
          !table.overflowing,
          `${width} ${entry.key}: 表格不能卡片内横向滚动（${table.scrollWidth} > ${table.clientWidth}）`,
        );
      }
    }
    if (width === 1440) {
      for (const table of metrics.tables) {
        assert(!table.overflowing, `1440 ${entry.key}: 表格应完整显示`);
      }
    }
    if (width === 390 && entry.mobileCards) {
      assert(metrics.mobileCards > 0, `390 ${entry.key}: 应使用移动卡片`);
    }
    REPORT.tables.push({ width, key: entry.key, ...metrics });
    await shot(page, `tables-${width}-${entry.key}`);
  }
  assert.equal(errors.length, 0, `${width}: console/page errors: ${errors.join(" | ")}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 390 节点：开关 + SS 名称                                             */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await open({ width: 390, height: 844 });
  await goto(page, `/servers/${server.id}/nodes`);
  const layout = await page.evaluate((ssName) => {
    const cards = [...document.querySelectorAll('[data-slot="mobile-data-card"]')];
    const ssCard = cards.find((card) => card.textContent.includes(ssName));
    const title = ssCard?.querySelector("div.truncate");
    const switches = [...document.querySelectorAll('[data-slot="switch"]')].map(
      (node) => {
        const rect = node.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      },
    );
    return {
      switchSizes: switches,
      ssCardFound: Boolean(ssCard),
      ssTitleWidth: title ? Math.round(title.getBoundingClientRect().width) : 0,
      cardOverflow: cards.some((card) => card.scrollWidth > card.clientWidth + 1),
    };
  }, ssName);
  assert(layout.ssCardFound, "390 节点卡片应包含 SS 节点");
  for (const size of layout.switchSizes) {
    assert(
      size.width > 0 && size.width <= 40 && size.height <= 24,
      `390 节点开关不能被拉成长条：${size.width}×${size.height}`,
    );
  }
  assert(
    layout.ssTitleWidth >= 150,
    `390 SS 名称不应被挤窄（${layout.ssTitleWidth}px）`,
  );
  assert(!layout.cardOverflow, "390 节点卡片不能横向溢出");
  REPORT.nodes.mobile = layout;
  await shot(page, "nodes-390-light", { fullPage: true });
  // main 是内部滚动容器，fullPage 不会把它整页截下来；把 SS 卡片滚进视口另存一张。
  await page
    .locator('[data-slot="mobile-data-card"]')
    .filter({ hasText: ssName })
    .scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot(page, "nodes-390-ss-light");
  assert.equal(errors.length, 0, `390 nodes: ${errors.join(" | ")}`);
  await context.close();

  const desktop = await open({ width: 1440, height: 900 });
  await goto(desktop.page, `/servers/${server.id}/nodes`);
  const names = await desktop.page.evaluate((ssName) => {
    const rows = [...document.querySelectorAll("tbody tr")];
    return rows.map((row) => {
      const node = row.querySelector('[data-slot="node-name"]');
      return {
        name: node?.textContent?.trim() ?? "",
        width: node ? Math.round(node.getBoundingClientRect().width) : 0,
      };
    }).filter((entry) => entry.name === ssName || entry.name === "residual-reality");
  }, ssName);
  for (const entry of names) {
    assert(entry.width >= 96, `1440 ${entry.name}: 名称列被挤压（${entry.width}px）`);
  }
  REPORT.nodes.desktop = names;
  await shot(desktop.page, "nodes-1440-light");
  assert.equal(desktop.errors.length, 0, `1440 nodes: ${desktop.errors.join(" | ")}`);
  await desktop.context.close();
}

/* ------------------------------------------------------------------ */
/* 服务器编辑：name / address、校验、未保存确认                          */
/* ------------------------------------------------------------------ */

async function openServerEdit(page) {
  const row = page.getByRole("row").filter({ hasText: "Residual UI 验证" }).first();
  await row.locator('button[aria-haspopup="menu"]').click();
  await page.getByRole("menuitem", { name: "编辑服务器" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

{
  const { context, page, errors } = await open({ width: 1024, height: 900 });
  await goto(page, "/servers");
  const dialog = await openServerEdit(page);
  assert.equal(await dialog.locator("#server-edit-name").inputValue(), "Residual UI 验证");
  assert.equal(await dialog.locator("#server-edit-address").inputValue(), "203.0.113.99");
  await shot(page, "server-edit-1024-light");

  // 必填校验：清空名称并提交，应显示行内错误，不发 PATCH。
  await dialog.locator("#server-edit-name").fill("");
  await dialog.getByRole("button", { name: "保存修改" }).click();
  await dialog.getByText("服务器名称不能为空").waitFor();
  REPORT.dialogs.serverEditValidation = true;
  await shot(page, "server-edit-validation-1024-light");

  // 未保存关闭确认：改回名称后再改一个字符，点 X。
  await dialog.locator("#server-edit-name").fill("Residual UI 验证 改");
  await dialog.locator('[data-slot="dialog-close"]').click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /放弃未保存的修改/);
  REPORT.dialogs.serverEditUnsaved = true;
  await shot(page, "server-edit-unsaved-1024-light");
  await confirm.getByRole("button", { name: "继续编辑" }).click();
  await dialog.locator("#server-edit-name").fill("Residual UI 验证");
  await dialog.locator('[data-slot="dialog-close"]').click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(errors.length, 0, `server edit: ${errors.join(" | ")}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 节点表单 SNI                                                         */
/* ------------------------------------------------------------------ */

async function openNodeEdit(page, name) {
  const row = page.getByRole("row").filter({ hasText: name }).first();
  await row.locator('button[aria-haspopup="menu"]').click();
  await page.getByRole("menuitem", { name: "编辑" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

for (const [name, initial, expectedPath] of [
  ["residual-reality", "old.example.com", "serverNames"],
  ["residual-tls", "old-tls.example.com", "tlsSettings"],
]) {
  const { context, page, errors } = await open({ width: 1024, height: 900 });
  await goto(page, `/servers/${server.id}/nodes`);
  const dialog = await openNodeEdit(page, name);
  const sni = dialog.locator("#node-sni");
  await sni.waitFor();
  assert.equal(await sni.inputValue(), initial, `${name}: SNI 应回填`);
  await shot(page, `node-form-sni-${name === "residual-reality" ? "reality" : "tls"}-1024-light`);
  await sni.fill("new.example.com");
  const json = await dialog.locator("#node-config").inputValue();
  assert.ok(json.includes("new.example.com"), `${name}: SNI 应写回 JSON`);
  assert.ok(json.includes(expectedPath), `${name}: JSON 应包含 ${expectedPath}`);
  // 未保存关闭确认。
  await dialog.locator('[data-slot="dialog-close"]').click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /放弃未保存的修改/);
  await confirm.getByRole("button", { name: "放弃修改" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  REPORT.dialogs[`nodeSni_${name}`] = { initial, written: "new.example.com" };
  assert.equal(errors.length, 0, `node ${name}: ${errors.join(" | ")}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 证书链接：新窗口 + 原表单草稿仍在                                     */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await open({ width: 1024, height: 900 });
  // 当前库里已经有证书；拦截成空列表以重现「去证书页上传」入口。
  await page.route("**/api/v1/certificates", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [] }),
    }),
  );
  await goto(page, `/servers/${server.id}/nodes`);
  const dialog = await openNodeEdit(page, "residual-tls");
  const link = dialog.locator('[data-slot="cert-new-window-link"]');
  await link.waitFor();
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await link.getAttribute("href"), "/settings?tab=certificates");
  const [newPage] = await Promise.all([
    context.waitForEvent("page"),
    link.click(),
  ]);
  await newPage.waitForLoadState("networkidle");
  assert.ok(
    newPage.url().includes("/settings?tab=certificates"),
    `certificate link opened wrong URL: ${newPage.url()}`,
  );
  // 原表单还在、SNI 草稿没有丢。
  assert(await dialog.isVisible(), "node form dialog must stay mounted");
  assert.equal(await dialog.locator("#node-sni").inputValue(), "old-tls.example.com");
  REPORT.dialogs.certificateNewWindow = true;
  await shot(page, "certificate-new-window-original-form-1024-light");
  await newPage.close();
  assert.equal(errors.length, 0, `certificate new window: ${errors.join(" | ")}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 新建服务器：未保存确认 + 一次性 token 关闭确认                        */
/* ------------------------------------------------------------------ */

{
  const { context, page, errors } = await open({ width: 1024, height: 900 });
  await goto(page, "/servers");
  await page.getByRole("button", { name: "添加服务器" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await dialog.locator("#server-name").fill("被放弃的服务器");
  await dialog.getByRole("button", { name: "取消" }).click();
  let confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /放弃未保存的修改/);
  REPORT.dialogs.serverCreateUnsaved = true;
  await shot(page, "server-create-unsaved-1024-light");
  await confirm.getByRole("button", { name: "放弃修改" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });

  await page.getByRole("button", { name: "添加服务器" }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const suffix = Date.now().toString(36);
  await dialog.locator("#server-name").fill(`Residual token ${suffix}`);
  await dialog.locator("#server-address").fill("203.0.113.101");
  await dialog.getByRole("button", { name: "创建服务器" }).click();
  await page.getByText("服务器已创建").waitFor();
  const tokenDialog = page.getByRole("dialog");
  await tokenDialog.locator('[data-slot="dialog-close"]').click();
  confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /token/);
  REPORT.dialogs.tokenCloseConfirm = true;
  await shot(page, "token-close-confirm-1024-light");
  await confirm.getByRole("button", { name: "仍要关闭" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(errors.length, 0, `server create/token: ${errors.join(" | ")}`);
  await context.close();
}

/* ------------------------------------------------------------------ */
/* 管理端 pending 订单取消入口                                           */
/* ------------------------------------------------------------------ */

if (pendingOrders.length > 0) {
  const { context, page, errors } = await open({ width: 1024, height: 900 });
  await goto(page, "/orders");
  const cancelButton = page.getByRole("button", { name: "取消订单" }).first();
  await cancelButton.waitFor();
  REPORT.dialogs.orderCancelButton = true;
  await shot(page, "orders-cancel-1024-light");
  await cancelButton.click();
  const confirm = page.getByRole("alertdialog");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /取消这笔待支付订单/);
  REPORT.dialogs.orderCancelConfirm = true;
  await shot(page, "orders-cancel-confirm-1024-light");
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await confirm.waitFor({ state: "detached" });
  assert.equal(errors.length, 0, `orders cancel: ${errors.join(" | ")}`);
  await context.close();
} else {
  log("SKIP orders cancel screenshot: no pending order in DB");
}

/* ------------------------------------------------------------------ */

await browser.close();
writeFileSync(
  path.join(OUT, "report.json"),
  `${JSON.stringify(REPORT, null, 2)}\n`,
);
log(
  `done: ${REPORT.tables.length} table measurements, ${REPORT.shots.length} screenshots`,
);
