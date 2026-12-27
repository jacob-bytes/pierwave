/**
 * 本轮 UI 契约的源码级回归（node:test 没有 DOM 运行时）：
 *
 * - 首次接入三步引导：0 台服务器时不渲染全 `—` KPI，安装命令走 publicBase；
 * - 服务器列表名称前的国旗：有合法 country_code 才渲染，缺失不占位；
 * - 侧栏「订单」待处理角标：0 隐藏、pending + paid 都计数、数量进 aria-label、
 *   60 秒轮询、桌面侧栏与 390 抽屉共用同一个 SidebarBody。
 *
 * 运行时几何 / 截图由 `web/scripts/shots-onboarding-flags-orders.mjs` 复验。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { countryCodeToFlag } from "../lib/country.ts";
import { pendingOrderBadge } from "../lib/navBadge.ts";
import {
  agentInstallPreview,
  resolvePublicBase,
} from "../lib/publicBase.ts";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const OVERVIEW = read("pages/Overview.tsx");
const SERVERS = read("pages/Servers.tsx");
const APP_SHELL = read("components/AppShell.tsx");
const QUERIES = read("lib/queries.ts");

/* ------------------------------------------------------------------------- */
/* 1. 首次启动接入引导                                                       */
/* ------------------------------------------------------------------------- */

test("empty overview renders three numbered onboarding steps, no empty KPIs", () => {
  assert.match(OVERVIEW, /data-slot="overview-onboarding"/);
  assert.equal(
    (OVERVIEW.match(/<OnboardingStepCard/g) ?? []).length,
    3,
    "引导必须恰好三步",
  );
  for (const step of [1, 2, 3]) {
    assert.match(
      OVERVIEW,
      new RegExp(`index=\\{${step}\\}`),
      `缺少第 ${step} 步`,
    );
  }
  // 三步都有编号、图标与标题；390 单列，md 起三列。
  assert.match(OVERVIEW, /data-slot="overview-onboarding-step-number"/);
  assert.match(OVERVIEW, /grid min-w-0 gap-3 md:grid-cols-3/);
  // 0 台服务器 / 列表为空都走引导；不再渲染旧的全屏空态。
  assert.match(
    OVERVIEW,
    /stats\.servers\.total === 0 \|\| scope\.servers\.length === 0/,
  );
  assert.match(OVERVIEW, /<OnboardingGuide \/>/);
  assert.doesNotMatch(OVERVIEW, /<EmptyOverview/);
});

test("onboarding step 2 copies the publicBase install template", () => {
  assert.match(OVERVIEW, /useSettings\(\)/);
  assert.match(
    OVERVIEW,
    /resolvePublicBase\(\s*settings\.data\?\.agent_base_url/,
  );
  assert.match(OVERVIEW, /agentInstallPreview\(publicBase\)/);
  assert.match(OVERVIEW, /data-slot="overview-onboarding-install-url"/);
  assert.match(OVERVIEW, /<CopyButton[\s\S]{0,240}value=\{installCommand\}/);
  // 没有服务器时复制模板，并明确说明 token 随后生成。
  assert.match(OVERVIEW, /data-slot="overview-onboarding-token-note"/);
  assert.match(OVERVIEW, /overview\.onboarding\.install\.tokenNote/);
  // 复制按钮与长 URL 都不能撑破 390：URL break-all、按钮 shrink-0。
  assert.match(OVERVIEW, /min-w-0 flex-1 break-words font-mono/);
  assert.match(OVERVIEW, /className="shrink-0"/);
});

test("onboarding links to /servers from step 1 and step 3", () => {
  const addAt = OVERVIEW.indexOf('data-slot="overview-onboarding-add-link"');
  const serversAt = OVERVIEW.indexOf(
    'data-slot="overview-onboarding-servers-link"',
  );
  assert.ok(addAt > -1, "step 1 must link to /servers");
  assert.ok(serversAt > addAt, "step 3 must link to /servers");
  assert.equal(
    (OVERVIEW.match(/to="\/servers"/g) ?? []).length,
    2,
    "新增 / 查看服务器都应跳到 /servers",
  );
});

test("publicBase install template is a complete command and keeps the token placeholder", () => {
  const configured = resolvePublicBase(
    "https://panel.example.com",
    "",
    "agent",
    "http://127.0.0.1:8787",
  );
  assert.equal(configured, "https://panel.example.com");
  const httpsCommand = agentInstallPreview(configured);
  // 与后端同构的完整可执行命令，不再只是裸 URL。
  assert.equal(
    httpsCommand,
    `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "https://panel.example.com/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")`,
  );
  assert.match(httpsCommand, /sudo bash/);
  assert.match(httpsCommand, /<token>/);
  assert.ok(!httpsCommand.startsWith("https://"), "安装命令不能是裸 URL");

  const fallback = resolvePublicBase(
    "",
    "",
    "agent",
    "http://127.0.0.1:8787/",
  );
  const loopbackCommand = agentInstallPreview(fallback);
  assert.equal(
    loopbackCommand,
    `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=http' -fsSL "http://127.0.0.1:8787/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")`,
  );
  assert.doesNotMatch(loopbackCommand, /--tlsv1\.2/);
});

test("onboarding copy exists in both dictionaries", () => {
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const key of [
      "overview.onboarding.title",
      "overview.onboarding.add.title",
      "overview.onboarding.add.desc",
      "overview.onboarding.add.action",
      "overview.onboarding.install.title",
      "overview.onboarding.install.desc",
      "overview.onboarding.install.copyLabel",
      "overview.onboarding.install.tokenNote",
      "overview.onboarding.online.title",
      "overview.onboarding.online.desc",
      "overview.onboarding.online.action",
    ]) {
      assert.equal(
        typeof hasKey(dict, key),
        "string",
        `${name} missing ${key}`,
      );
    }
    assert.match(hasKey(dict, "overview.onboarding.install.tokenNote"), /<token>/);
  }
});

/* ------------------------------------------------------------------------- */
/* 2. 服务器列表国旗                                                         */
/* ------------------------------------------------------------------------- */

test("server name renders a flag only when country_code is valid", () => {
  assert.match(SERVERS, /normalizeCountryCode\(server\.country_code\)/);
  assert.match(SERVERS, /countryCodeToFlag\(server\.country_code\)/);
  assert.match(SERVERS, /if \(!country \|\| !flag\) return null;/);
  assert.match(SERVERS, /data-slot="server-flag"/);
  assert.match(SERVERS, /data-country=\{country\}/);
  assert.match(SERVERS, /role="img"/);
  assert.match(SERVERS, /aria-label=\{title\}/);
  // 旗帜是装饰性 emoji，真正读的是国家名 / 代码。
  assert.match(SERVERS, /<span aria-hidden="true">\{flag\}<\/span>/);
  assert.equal(countryCodeToFlag("CN"), "🇨🇳");
  assert.equal(countryCodeToFlag(""), null);
});

test("table flag sits before the name; mobile card title also carries it", () => {
  const flagCall = SERVERS.indexOf("{renderServerFlag(server)}");
  const tableName = SERVERS.indexOf('data-slot="server-name"');
  assert.ok(flagCall > -1, "flag helper not used");
  assert.ok(tableName > flagCall, "flag must come before the name cell");

  const cardTitle = SERVERS.slice(
    SERVERS.indexOf("<MobileDataCard"),
    SERVERS.indexOf("subtitle={groupName || undefined}", SERVERS.indexOf("<MobileDataCard")),
  );
  assert.match(cardTitle, /renderServerFlag\(server\)/);
  assert.match(cardTitle, /min-w-0 truncate/);
  // 390 不被挤：旗帜 shrink-0，名称让位省略。
  assert.match(SERVERS, /shrink-0 text-sm leading-none select-none/);
  assert.match(SERVERS, /className="min-w-0 truncate"/);
});

/* ------------------------------------------------------------------------- */
/* 3. 订单待处理角标（pending + paid）                                       */
/* ------------------------------------------------------------------------- */

test("badge is hidden at 0 and caps at 99+", () => {
  assert.equal(pendingOrderBadge(0), null);
  assert.equal(pendingOrderBadge(-1), null);
  assert.equal(pendingOrderBadge(Number.NaN), null);
  assert.equal(pendingOrderBadge(3), "3");
  assert.equal(pendingOrderBadge(3.9), "3");
  assert.equal(pendingOrderBadge(99), "99");
  assert.equal(pendingOrderBadge(100), "99+");
  assert.equal(pendingOrderBadge(1_000), "99+");
});

test("sidebar fetches all orders and polls every 60s, counting pending + paid", () => {
  assert.match(APP_SHELL, /useOrders\("", \{/);
  assert.match(APP_SHELL, /enabled: isAdmin/);
  assert.match(APP_SHELL, /refetchInterval: 60_000/);
  assert.match(QUERIES, /refetchInterval: options\.refetchInterval \?\? false/);
  // 待处理 = pending + paid：mark-paid 后角标不降，paid 未开通仍提醒。
  assert.match(APP_SHELL, /const pendingOrderCount = adminTodoOrderCount\(todoOrders\.data\)/);
  assert.doesNotMatch(APP_SHELL, /useOrders\("pending"/);
});

test("badge count is 11px primary and included in the link aria-label", () => {
  assert.match(APP_SHELL, /pendingOrderBadge\(badgeCount\)/);
  assert.match(APP_SHELL, /data-slot="nav-pending-badge"/);
  assert.match(APP_SHELL, /text-\[11px\]/);
  assert.match(APP_SHELL, /bg-primary\/10/);
  assert.match(APP_SHELL, /font-medium text-primary/);
  assert.match(APP_SHELL, /aria-hidden="true"/);
  assert.match(APP_SHELL, /t\("nav\.pendingOrdersAria", \{ n: badgeCount \}\)/);
  assert.match(APP_SHELL, /aria-label=\{accessibleLabel\}/);
  // 0 时整个角标节点不存在，不只是透明。
  assert.match(APP_SHELL, /badge === null \? null : \(/);
  assert.equal(
    hasKey(zh, "nav.pendingOrdersAria"),
    "订单，{n} 个待处理",
  );
  assert.equal(
    hasKey(en, "nav.pendingOrdersAria"),
    "Orders, {n} awaiting action",
  );
});

test("desktop sidebar and mobile drawer both receive the pending count", () => {
  assert.equal(
    (APP_SHELL.match(/pendingOrderCount=\{pendingOrderCount\}/g) ?? []).length,
    2,
    "桌面侧栏与抽屉都要传数量",
  );
  assert.match(
    APP_SHELL,
    /item\.to === "\/orders" \? pendingOrderCount : 0/,
  );
  // 抽屉与桌面侧栏共用 SidebarBody，不允许出现第二套角标逻辑。
  assert.match(APP_SHELL, /<SidebarBody[\s\S]{0,400}pendingOrderCount=\{pendingOrderCount\}/);
});
