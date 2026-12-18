// 第九轮截图：管理员 apply 失败列表红框 / 已吊销 token 无「吊销」按钮。
//
// 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
// 用法：`node web/scripts/shots-round9.mjs`
// 环境变量：DIST_DIR / OUT_DIR / PLAYWRIGHT_MODULE / CHROME_PATH / HEADED
//
// Round 9 screenshots: admin apply-failure list/red box and revoked API token
// rows without a "revoke" button. Static build + API mocks only.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const DIST = path.resolve(ROOT, process.env.DIST_DIR ?? path.join(WEB, "dist"));
const OUT = path.resolve(process.env.OUT_DIR ?? path.join(WEB, "screenshots", "round9"));
const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  const npxRoot = path.join(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(path.join(npxRoot, entry, "node_modules", "playwright", "index.mjs"));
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
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(await readFile(file));
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const NOW = Math.floor(Date.now() / 1000);

const SETTINGS = {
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
  master_country_override: "",
  master_country_detected: "JP",
  master_geo_auto: true,
  master_geo_url: "",
  public_master_location: false,
};

const ERR_A = "[agent.port_preflight] port 443 is already in use (tcp)";
const ERR_B = "xray health check failed: connection refused";

function user(index, status = "active") {
  const number = String(index).padStart(3, "0");
  return {
    id: `u-${number}`,
    username: `member-${number}`,
    role: "user",
    status,
    short_code: `code${number}`,
    quota_bytes: null,
    used_bytes: 0,
    quota_exceeded: false,
    created_at: NOW - index * 86_400,
    package_count: 0,
    packages: [],
    package_quota_bytes: 0,
    package_used_bytes: 0,
    package_worst_status: "none",
    rule_template_id: null,
    subscription_template_id: null,
  };
}

const report = { checks: [], screenshots: [], failures: [] };
function check(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) report.failures.push({ name, detail });
}

const browser = await (await loadPlaywright()).launch({
  executablePath: existsSync(CHROME) ? CHROME : undefined,
  headless: true,
  args: ["--disable-gpu"],
});

try {
  /* ---------- admin red box with per-server failure list ---------- */
  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      colorScheme: "dark",
    });
    await context.addInitScript(() => {
      localStorage.setItem("pierwave.theme", "dark");
      localStorage.setItem("pierwave.locale", "zh-CN");
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const users = [user(1), user(2, "disabled")];
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const p = url.pathname;
      const method = request.method();
      const json = (body, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (p === "/api/v1/auth/me") {
        return json({
          user: { id: "u-admin", username: "admin", role: "admin", short_code: "admin" },
        });
      }
      if (p === "/api/v1/health") return json({ status: "ok", version: "0.19.19", panel_name: "PierWave" });
      if (p === "/api/v1/updates") {
        return json({
          master: { current: "0.19.19", latest: null, update_available: false, release_url: null, released_at: null, checked_at: NOW, error: null },
          agents: { current_protocol: 36, min_supported: 1, versions: [] },
        });
      }
      if (p === "/api/v1/public/site") return json({ contact: {}, announcement: null });
      if (p === "/api/v1/settings") return json({ items: SETTINGS, secret_errors: null });
      if (p === "/api/v1/servers") return json({ items: [] });
      if (p === "/api/v1/packages") return json({ items: [] });
      if (p === "/api/v1/users" && method === "GET") {
        return json({ items: users, total: users.length, limit: 200, offset: 0 });
      }
      if (p === "/api/v1/users/u-001" && method === "PATCH") {
        users[0] = { ...users[0], status: "disabled" };
        return json({
          user: users[0],
          applied: false,
          apply_pending: false,
          config_version: 7,
          apply_status: "partial",
          apply_error: ERR_A,
          warnings: [],
          delivered: 2,
          apply_targets: [
            { server_id: "srv-hk", config_version: 7, apply_status: "failed", apply_error: ERR_A },
            { server_id: "srv-jp", config_version: 7, apply_status: "partial", apply_error: ERR_B },
          ],
          apply_failures: [
            { server_id: "srv-hk", server_name: "香港-01", config_version: 7, apply_status: "failed", apply_error: ERR_A },
            { server_id: "srv-jp", server_name: "东京-01", config_version: 7, apply_status: "partial", apply_error: ERR_B },
          ],
        });
      }
      return json({ items: [] });
    });
    await page.goto(`${BASE}/users`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "操作 member-001" }).click();
    await page.getByRole("menuitem", { name: "禁用" }).click();
    const watch = page.locator('[data-slot="apply-watch"]');
    await watch.waitFor({ state: "visible", timeout: 10_000 });
    const rows = page.locator('[data-slot="apply-failure-row"]');
    check("admin failure box lists both failed servers", (await rows.count()) === 2);
    const text = await watch.innerText();
    check("failure list includes raw apply errors", text.includes(ERR_A) && text.includes(ERR_B), text);
    check("failure box says saved + failed", text.includes("已保存，应用 v7 失败"), text);
    check("no raw i18n key leaked", !/applyWatch\.[a-zA-Z]/.test(text));
    const file = path.join(OUT, "admin-apply-failures.png");
    await page.screenshot({ path: file, animations: "disabled" });
    report.screenshots.push(path.relative(WEB, file));
    check("users page has no console page errors", errors.length === 0, errors.join("\n"));
    await context.close();
  }

  /* ---------- revoked token row has no revoke button ---------- */
  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    });
    await context.addInitScript(() => {
      localStorage.setItem("pierwave.theme", "light");
      localStorage.setItem("pierwave.locale", "zh-CN");
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const p = url.pathname;
      const json = (body, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (p === "/api/v1/auth/me") {
        return json({
          user: { id: "u-admin", username: "admin", role: "admin", short_code: "admin" },
        });
      }
      if (p === "/api/v1/health") return json({ status: "ok", version: "0.19.19", panel_name: "PierWave" });
      if (p === "/api/v1/updates") {
        return json({
          master: { current: "0.19.19", latest: null, update_available: false, release_url: null, released_at: null, checked_at: NOW, error: null },
          agents: { current_protocol: 36, min_supported: 1, versions: [] },
        });
      }
      if (p === "/api/v1/public/site") return json({ contact: {}, announcement: null });
      if (p === "/api/v1/settings") return json({ items: SETTINGS, secret_errors: null });
      if (p === "/api/v1/api-tokens") {
        return json({
          items: [
            {
              id: "tok-active",
              name: "CI deploy",
              scope: "read",
              owner_user_id: "u-admin",
              created_at: NOW - 86400,
              last_used_at: NOW - 3600,
              expires_at: null,
              revoked_at: null,
            },
            {
              id: "tok-revoked",
              name: "old automation",
              scope: "admin",
              owner_user_id: "u-admin",
              created_at: NOW - 5 * 86400,
              last_used_at: NOW - 2 * 86400,
              expires_at: null,
              revoked_at: NOW - 86400,
            },
          ],
        });
      }
      return json({ items: [] });
    });
    await page.goto(`${BASE}/settings?tab=security`, { waitUntil: "domcontentloaded" });
    await page.getByText("old automation", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    const revokedRow = page.locator("tr", { hasText: "old automation" });
    const activeRow = page.locator("tr", { hasText: "CI deploy" });
    check(
      "revoked token row has no revoke button",
      (await revokedRow.getByRole("button", { name: "吊销" }).count()) === 0,
    );
    check(
      "active token row still has its revoke button",
      (await activeRow.getByRole("button", { name: "吊销" }).count()) === 1,
    );
    await revokedRow.scrollIntoViewIfNeeded();
    const file = path.join(OUT, "api-tokens-revoked.png");
    await page.screenshot({ path: file, animations: "disabled" });
    report.screenshots.push(path.relative(WEB, file));
    check("settings page has no console page errors", errors.length === 0, errors.join("\n"));
    await context.close();
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  report.failed = report.failures.length;
  report.passed = report.checks.filter((item) => item.ok).length;
  writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
}

console.log(`${report.passed} checks passed, ${report.failed} failed, ${report.screenshots.length} screenshots`);
for (const failure of report.failures) {
  console.error(`✖ ${failure.name}${failure.detail ? ` — ${failure.detail}` : ""}`);
}
if (report.failed > 0) process.exitCode = 1;
