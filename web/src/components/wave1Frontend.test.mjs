/**
 * Wave 1 前端修复的源码级回归（W0-C-02/03/04/05/06/08/12/13/14）。
 *
 * 真实像素与运行时行为（320/360/390/430/768/1440 的姓名宽度、进度条、
 * 弹窗焦点、popover 可访问名称、登录 aria-invalid）由
 * `/tmp/pw-verify/wave1/frontend/measure-fixed.json` 与截图覆盖；这里锁住
 * 那些不能只靠一次浏览器测量防止回退的结构与文案契约。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("W0-C-02: status filter group may wrap on 320px screens instead of overflowing", () => {
  const toolbar = read("components/status/Toolbar.tsx");
  // 筛选按钮组（不是视图切换组）在 max-sm 放开宽度/高度并允许换行。
  const filterStart = toolbar.indexOf("items={filters}");
  const viewStart = toolbar.indexOf("items={views}");
  assert.ok(filterStart > 0 && viewStart > filterStart);
  const filterCall = toolbar.slice(filterStart, viewStart);
  assert.match(
    filterCall,
    /className="max-sm:max-w-full max-sm:flex-wrap max-\[359px\]:h-auto!"/,
  );
  // 高度只在 <360 放开：360–430 仍是原来的 48px 单行，不产生视觉回归。
  // （max-sm:h-12 在生成的 CSS 里排在后面，必须用 ! 才能让极窄屏的 auto 生效。）
  assert.match(filterCall, /max-\[359px\]:h-auto!/);
  // 工具栏本身仍是 flex-wrap：筛选组换行后不会把页面撑出横向滚动。
  assert.match(toolbar, /data-slot="status-toolbar"[\s\S]{0,120}flex flex-wrap/);
  // 视图切换组只有两个图标按钮，不需要跟着换行。
  assert.doesNotMatch(toolbar.slice(viewStart), /max-sm:flex-wrap/);
});

test("W0-C-03: mobile card title keeps a minimum width and lets badge/actions wrap", () => {
  const card = read("components/common/MobileDataCard.tsx");
  assert.ok(
    card.includes(
      'className="flex flex-wrap items-start gap-2 border-b border-border px-3 py-2.5"',
    ),
    "mobile card header must allow wrapping",
  );
  assert.ok(
    card.includes('className="min-w-0 flex-1 basis-24"'),
    "title must keep a 6rem basis so server names stay readable",
  );
  assert.ok(
    card.includes('className="ml-auto flex shrink-0 items-center gap-2"'),
    "badge + actions must move as one right-aligned group",
  );
  assert.ok(
    card.includes('{badge ? <div className="shrink-0">{badge}</div> : null}'),
  );
  assert.ok(card.includes('{actions ? ('));

  const servers = read("pages/Servers.tsx");
  // 服务器卡片的名称仍可截断（超长名称），但带有 title 可看全名。
  assert.match(
    servers,
    /<span\s+data-slot="server-name"\s+className="min-w-0 truncate"\s+title=\{server\.name\}\s*>/,
  );
});

test("W0-C-04: user traffic bar is capped at 12rem and shrinks to fit its container", () => {
  const users = read("pages/Users.tsx");
  // `w-48 max-w-full`：桌面表格仍保持 192px（1440 不回归），窄屏卡片里
  // 自动收缩到 dd 可用宽度，320px 不再溢出卡片。
  assert.ok(!users.includes("w-full max-w-48"));
  const fluid = users.match(/w-48 max-w-full/g) ?? [];
  assert.equal(
    fluid.length,
    2,
    "both the UsageBar and the no-package placeholder cap at 192px but allow shrinking",
  );
  assert.match(
    users,
    /<UsageBar[\s\S]{0,220}className="w-48 max-w-full"/,
  );
});

test("W0-C-05: audit summary items may wrap inside the 320px mobile card", () => {
  const panel = read("components/logs/AuditPanel.tsx");
  assert.ok(
    panel.includes(
      'className="min-w-0 max-w-full break-words whitespace-nowrap max-sm:whitespace-normal"',
    ),
    "long single summary items (login failed etc.) must wrap on narrow screens",
  );
});

test("W0-C-12: backup status values wrap instead of truncating at 320/768", () => {
  const card = read("components/settings/RemoteBackupCard.tsx");
  const rows =
    card.match(
      /className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0\.5 rounded-lg border bg-muted\/20 px-3 py-2"/g,
    ) ?? [];
  assert.equal(rows.length, 2, "both Last success and Last failure rows wrap");
  const values =
    card.match(
      /className="ml-auto min-w-0 text-right font-medium break-words tabular-nums"/g,
    ) ?? [];
  assert.ok(values.length >= 1, "last success value must be allowed to wrap");
  assert.doesNotMatch(
    card,
    /truncate font-medium tabular-nums/,
    "status values must not be truncated",
  );
  // 「No successful upload yet」在窄屏该完整可见。
  assert.match(card, /settings\.backup\.remote\.never/);
});

test("W0-C-12: 768px header uses the single-line page title instead of squashed breadcrumbs", () => {
  const shell = read("components/AppShell.tsx");
  // 640–767 面包屑；768–1023 单行标题；>=1024 恢复面包屑。
  assert.ok(
    shell.includes(
      'className="hidden min-w-0 items-center gap-1.5 text-sm sm:flex md:hidden lg:flex"',
    ),
  );
  assert.ok(
    shell.includes(
      'className="min-w-0 truncate text-sm font-medium sm:hidden md:inline lg:hidden"',
    ),
  );
});

test("W0-C-06: singular i18n keys exist in both dictionaries and are used for count 1", () => {
  assert.equal(en.overview.usersAndPackagesHintOne, "{packages} package template");
  assert.equal(zh.overview.usersAndPackagesHintOne, "{packages} 个套餐模板");
  assert.equal(en.overview.serverHealth.mapLegendTierOne, "{range} node");
  assert.equal(zh.overview.serverHealth.mapLegendTierOne, "{range} 台");
  assert.equal(
    en.users.packageBreakdown.descOne,
    "{count} package instance; quota and status are calculated at this moment.",
  );
  assert.equal(zh.users.packageBreakdown.descOne, zh.users.packageBreakdown.desc);
  assert.equal(
    en.users.packageBreakdown.triggerTitleOne,
    "{count} package; click to view details",
  );
  assert.equal(
    zh.users.packageBreakdown.triggerTitleOne,
    zh.users.packageBreakdown.triggerTitle,
  );
  assert.equal(
    en.users.packageBreakdown.ariaOne,
    "View {count} package detail for {username}",
  );
  assert.equal(zh.users.packageBreakdown.ariaOne, zh.users.packageBreakdown.aria);
  // 复数形式保持原样（count != 1）。
  assert.equal(en.overview.usersAndPackagesHint, "{packages} package templates");
  assert.equal(en.overview.serverHealth.mapLegendTier, "{range} nodes");
  assert.equal(
    en.users.packageBreakdown.desc,
    "{count} package instances; quota and status are calculated at this moment.",
  );

  const overview = read("pages/Overview.tsx");
  assert.match(
    overview,
    /stats\.packages\.total === 1\s*\n?\s*\? t\("overview\.usersAndPackagesHintOne"/,
  );
  assert.match(overview, /t\("overview\.usersAndPackagesHint"/);
  const map = read("components/overview/WorldNodeMap.tsx");
  assert.match(
    map,
    /range === "1"\s*\n?\s*\? t\("overview\.serverHealth\.mapLegendTierOne"/,
  );
  const users = read("pages/Users.tsx");
  assert.match(users, /count === 1\s*\n?\s*\? t\("users\.packageBreakdown\.triggerTitleOne"/);
  assert.match(users, /count === 1\s*\n?\s*\? t\("users\.packageBreakdown\.descOne"/);
  assert.match(users, /count === 1\s*\n?\s*\? t\("users\.packageBreakdown\.ariaOne"/);
});

test("W0-C-08: server-detail and package-detail popovers have accessible names", () => {
  for (const file of ["pages/Servers.tsx", "pages/Users.tsx"]) {
    const source = read(file);
    assert.match(source, /const titleId = useId\(\);/, `${file} must create an id`);
    assert.match(source, /aria-labelledby=\{titleId\}/, `${file} popover content`);
    assert.match(source, /<PopoverTitle id=\{titleId\}/, `${file} popover title`);
    assert.match(source, /useId\b/, `${file} must import useId`);
  }
});

test("W0-C-13: failed login marks both fields aria-invalid", () => {
  const login = read("pages/Login.tsx");
  const invalid = login.match(/aria-invalid=\{errorMessage !== null\}/g) ?? [];
  assert.equal(invalid.length, 2, "username and password both get aria-invalid");
  // 仍在错误文案渲染时生效，未失败时字段无 describedby/alert。
  assert.match(login, /aria-describedby=\{errorMessage \? "login-error" : undefined\}/);
  assert.match(login, /id="login-error"[\s\S]{0,80}role="alert"/);
});

test("W0-C-14: API token table has an sr-only caption in both languages", () => {
  const card = read("components/settings/ApiTokensCard.tsx");
  assert.match(card, /import \{[\s\S]*?\bTableCaption\b[\s\S]*?\} from "@\/components\/ui\/table"/);
  assert.match(
    card,
    /<TableCaption className="sr-only">\s*\{t\("settings\.apiTokens\.tableCaption"\)\}\s*<\/TableCaption>/,
  );
  assert.equal(en.settings.apiTokens.tableCaption, "API token list");
  assert.equal(zh.settings.apiTokens.tableCaption, "API Token 列表");
});
