#!/usr/bin/env node
/**
 * 链模板图标的运行时截图 / Chain-template icon runtime shots.
 *
 * 覆盖：管理端侧栏「链模板」、转发链列表「从模板创建」按钮、链模板列表行、
 * 390 抽屉导航。断言图标换成 `lucide-route`、尺寸不变（nav 16 / 按钮 14 /
 * 行 16px）、页面里不再有 `lucide-braces`、无横向溢出。
 *
 * 前置：`cd web && npm run build`，并起一个静态服务器（与
 * `screenshots/status-detail/shots.mjs` 相同）：
 *   npx vite preview --port 4173 --strictPort
 *   BASE_URL=http://localhost:4173 node screenshots/chain-template-icons/shots.mjs
 *
 * 环境变量：BASE_URL / PLAYWRIGHT_MODULE / CHROME_PATH。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../..");
const ROOT = path.resolve(WEB, "..");
const BASE_URL = process.env.BASE_URL ?? "http://localhost:4173";
const THEMES = ["dark", "light"];
const TARGETS = [
  { page: "chains", path: "/chains" },
  { page: "templates", path: "/chain-templates" },
];
mkdirSync(HERE, { recursive: true });

const NOW = Math.floor(Date.now() / 1000);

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
      // 继续尝试下一个候选路径。
    }
  }
  const mod = await import("playwright");
  return mod.chromium;
}

function member(name, port = 18443) {
  return {
    server_id: `srv-${name}`,
    server_name: name,
    listen_port: port,
    priority: 0,
    weight: 1,
    forward_id: `fwd-${name}`,
    listening: true,
    target_ok: true,
    target_error: null,
    last_seen_at: new Date(NOW * 1_000).toISOString(),
    traffic_in: 1024 * 1024 * 320,
    traffic_out: 1024 * 1024 * 96,
    latency_ms: 18,
    target_latency_ms: 22,
    degraded: false,
    availability_24h: 0.999,
    loss_24h: 0.001,
  };
}

function group(seq, name) {
  return {
    id: `grp-${seq}-${name}`,
    seq,
    name: null,
    strategy: "ip_hashed",
    cert_id: null,
    public_port: null,
    use_internal_address: false,
    degraded: false,
    members: [member(name, 18443 + seq)],
  };
}

const CHAINS = [
  {
    id: "chain-hk-tokyo",
    name: "香港 → 东京",
    target_host: "1.2.3.4",
    target_port: 443,
    enabled: true,
    engine: "realm",
    protocol: "tcp",
    udp: false,
    proxy_protocol: false,
    transport: "none",
    blocked_code: null,
    blocked_reason: null,
    source: "admin",
    template_id: null,
    owner_user_id: null,
    entry_address: "香港-01:18443",
    degraded: false,
    path_mode: "single",
    total_latency_ms: 40,
    availability_24h: 0.999,
    loss_24h: 0.001,
    probe_attempts_24h: 288,
    availability_threshold_percent: 99,
    groups: [group(0, "香港-01"), group(1, "东京-02")],
    created_at: NOW - 86_400,
    updated_at: NOW - 3_600,
  },
  {
    id: "chain-sg-la",
    name: "新加坡 → 洛杉矶",
    target_host: "5.6.7.8",
    target_port: 8443,
    enabled: true,
    engine: "tunnel",
    protocol: "tcp",
    udp: false,
    proxy_protocol: true,
    transport: "tls",
    tunnel_security: "tls",
    blocked_code: null,
    blocked_reason: null,
    source: "user",
    template_id: "tpl-hk",
    owner_user_id: "u-1",
    entry_address: "新加坡-01:28443",
    degraded: false,
    path_mode: "single",
    total_latency_ms: 168,
    availability_24h: 0.997,
    loss_24h: 0.003,
    probe_attempts_24h: 288,
    availability_threshold_percent: 99,
    groups: [group(0, "新加坡-01"), group(1, "洛杉矶-01")],
    created_at: NOW - 172_800,
    updated_at: NOW - 7_200,
  },
];

function template(id, name, servers) {
  return {
    id,
    name,
    engine: "realm",
    security: "tls",
    transport: "none",
    protocol: "tcp",
    enabled: true,
    entry_port_start: 18000,
    entry_port_end: 18999,
    online_servers: servers.length,
    total_servers: servers.length,
    created_at: NOW - 86_400,
    groups: [
      {
        seq: 0,
        strategy: "ip_hashed",
        server_ids: servers.map((server) => server.id),
        servers,
      },
    ],
  };
}

const TEMPLATES = [
  template("tpl-hk", "香港入口 · 东京落地", [
    { id: "srv-香港-01", name: "香港-01" },
    { id: "srv-东京-02", name: "东京-02" },
  ]),
  template("tpl-sg", "新加坡入口 · 洛杉矶落地", [
    { id: "srv-新加坡-01", name: "新加坡-01" },
    { id: "srv-洛杉矶-01", name: "洛杉矶-01" },
  ]),
  template("tpl-de", "法兰克福入口 · 伦敦落地", [
    { id: "srv-法兰克福-01", name: "法兰克福-01" },
    { id: "srv-伦敦-01", name: "伦敦-01" },
  ]),
];

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mockApi(page) {
  await page.route("**/api/v1/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/v1/auth/me") {
      return json(route, {
        user: {
          id: "u-admin",
          username: "admin",
          role: "admin",
          short_code: "admin",
        },
      });
    }
    if (pathname === "/api/v1/health") {
      return json(route, {
        status: "ok",
        panel_name: "PierWave",
        version: "0.1.0",
      });
    }
    if (pathname === "/api/v1/orders") return json(route, { items: [] });
    if (pathname === "/api/v1/chains") return json(route, { items: CHAINS });
    if (pathname === "/api/v1/servers") return json(route, { items: [] });
    if (pathname === "/api/v1/chain-templates") {
      return json(route, { items: TEMPLATES });
    }
    if (pathname === "/api/v1/updates" || pathname === "/api/v1/updates/check") {
      return json(route, {
        master: {
          current: "0.1.0",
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
    return json(route, {});
  });
}

const chromium = await loadPlaywright();
const executablePath = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
]
  .filter(Boolean)
  .find((candidate) => existsSync(candidate));
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

const results = [];
const failures = [];

async function iconInfo(page, selector, position = "first") {
  return page.locator(selector)[position]().evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      className: element.getAttribute("class") ?? "",
      width: Math.round(box.width * 100) / 100,
      height: Math.round(box.height * 100) / 100,
      ariaHidden: element.getAttribute("aria-hidden"),
    };
  });
}

/** 1440 的链列表 / 模板列表：侧栏 + 页面图标。 */
for (const target of TARGETS) {
  for (const theme of THEMES) {
    const job = {
      ...target,
      theme,
      width: 1440,
      height: 1000,
      locale: "zh-CN",
      mobile: false,
    };
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
    });
    page.on("pageerror", (error) =>
      failures.push(`${target.page} ${theme}: ${error.message}`),
    );
    await page.addInitScript(
      ({ theme: nextTheme, locale }) => {
        localStorage.setItem("pierwave.theme", nextTheme);
        localStorage.setItem("pierwave.locale", locale);
      },
      { theme, locale: "zh-CN" },
    );
    await mockApi(page);
    try {
      await page.goto(`${BASE_URL}${target.path}`, { waitUntil: "load" });
      await page.getByRole("heading", { level: 1 }).waitFor({ timeout: 15_000 });
      await page.evaluate(() => document.fonts.ready);

      const navIcon = await iconInfo(
        page,
        'aside a[href="/chain-templates"] svg',
      );
      assert.match(navIcon.className, /lucide-route/);
      assert.ok(!navIcon.className.includes("lucide-braces"));
      assert.equal(navIcon.width, 16, "侧栏图标仍是 icon-md 16px");
      assert.equal(navIcon.height, 16);
      assert.equal(navIcon.ariaHidden, "true", "装饰图标对读屏隐藏");

      let actionIcon = null;
      if (target.page === "chains") {
        actionIcon = await iconInfo(
          page,
          'button:has-text("从模板创建") svg',
        );
        assert.match(actionIcon.className, /lucide-route/);
        assert.equal(actionIcon.width, 14, "「从模板创建」仍是 size-3.5");
        assert.equal(actionIcon.height, 14);
        await page.getByText("香港 → 东京").first().waitFor();
      } else {
        actionIcon = await iconInfo(
          page,
          'tbody tr:first-child td:first-child svg',
        );
        assert.match(actionIcon.className, /lucide-route/);
        assert.equal(actionIcon.width, 16, "模板列表行图标仍是 size-4");
        assert.equal(actionIcon.height, 16);
        const rows = await page.locator("tbody tr").count();
        assert.equal(rows, 3, "三张模板都应渲染");
      }

      const braces = await page.locator("svg.lucide-braces").count();
      assert.equal(braces, 0, "页面里不应再出现 {} 图标");
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1);

      const out = path.join(HERE, `${target.page}-1440-${theme}.png`);
      await page.screenshot({ path: out, animations: "disabled" });
      results.push({
        ...job,
        file: path.relative(HERE, out),
        navIcon,
        actionIcon,
        overflow,
      });
      console.log(`ok  ${path.basename(out)}`);
    } catch (error) {
      failures.push(`chains ${target.page} ${theme}: ${error.message}`);
      console.error(`FAIL ${target.page} ${theme}: ${error.message}`);
    } finally {
      await page.close();
    }
  }
}

/** 390：列表页 + 抽屉导航。 */
for (const target of TARGETS) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on("pageerror", (error) =>
    failures.push(`${target.page} 390: ${error.message}`),
  );
  await page.addInitScript(() => {
    localStorage.setItem("pierwave.theme", "dark");
    localStorage.setItem("pierwave.locale", "zh-CN");
  });
  await mockApi(page);
  try {
    await page.goto(`${BASE_URL}${target.path}`, { waitUntil: "load" });
    await page.getByRole("heading", { level: 1 }).waitFor({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    const listOut = path.join(HERE, `${target.page}-390-dark.png`);
    await page.screenshot({ path: listOut, animations: "disabled" });

    // 打开移动端抽屉，链模板入口图标与桌面端同尺寸。
    await page.locator('button[aria-label="打开导航"]').click();
    await page.locator('a[href="/chain-templates"]').last().waitFor({
      timeout: 5_000,
    });
    const navIcon = await iconInfo(
      page,
      'a[href="/chain-templates"] svg',
      "last",
    );
    assert.match(navIcon.className, /lucide-route/);
    assert.equal(navIcon.width, 16);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1);
    const navOut = path.join(HERE, `nav-390-dark-${target.page}.png`);
    await page.screenshot({ path: navOut, animations: "disabled" });
    results.push({
      ...target,
      theme: "dark",
      width: 390,
      height: 844,
      locale: "zh-CN",
      mobile: true,
      file: path.relative(HERE, listOut),
      navFile: path.relative(HERE, navOut),
      navIcon,
      overflow,
    });
    console.log(`ok  ${path.basename(listOut)} + ${path.basename(navOut)}`);
  } catch (error) {
    failures.push(`chains ${target.page} 390: ${error.message}`);
    console.error(`FAIL ${target.page} 390: ${error.message}`);
  } finally {
    await page.close();
  }
}

await browser.close();
writeFileSync(
  path.join(HERE, "report.json"),
  `${JSON.stringify({ baseUrl: BASE_URL, results, failures }, null, 2)}\n`,
);
console.log(`\n${results.length} jobs / ${failures.length} failures`);
if (failures.length > 0) process.exitCode = 1;
