import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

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

test("AppShell defaults non-admins to the collapsed sidebar on /me/*", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /resolveSidebarCollapsed\(\{/);
  assert.match(shell, /role: user\.role/);
  assert.match(shell, /pathname,/);
  assert.match(shell, /readSidebarPreference\(\)/);
  // 用户手动切换后写回 localStorage。
  assert.match(shell, /persistSidebarPreference\(next\)/);
  assert.match(shell, /localStorage\.setItem\(SIDEBAR_KEY/);
  // 折叠后的图标仍有可读名称与 tooltip。
  assert.match(shell, /aria-label=\{collapsed \? t\(item\.labelKey\) : undefined\}/);
  assert.match(shell, /title=\{collapsed \? t\(item\.labelKey\) : undefined\}/);
  // 移动端抽屉仍按展开态渲染，不受桌面折叠影响。
  assert.match(shell, /<Sheet open=\{mobileNavOpen\}/);
  assert.match(shell, /collapsed=\{false\}/);
});

test("user content is capped at 1200px and centred only on /me", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /isMePath\(pathname\)/);
  assert.match(shell, /mx-auto max-w-\[1200px\]/);
  assert.match(shell, /"w-full"/);
  // 390 的页面内边距不变。
  assert.match(shell, /overflow-y-auto overscroll-y-contain p-6/);
});

test("MeShell header keeps only avatar, username and status", () => {
  const shell = read("components/me/MeShell.tsx");
  // 唯一的 h1 是 sr-only，内容 = 当前标签名。
  assert.match(shell, /<h1 className="sr-only">\{heading\}<\/h1>/);
  assert.match(shell, /section\?\.labelKey \?\? "me\.tabs\.overview"/);
  // 加载 / 错误 / 正常三条路径都挂同一个 sr-only h1；正常态只渲染一个。
  assert.equal(
    (shell.match(/<h1 className="sr-only">\{heading\}<\/h1>/g) ?? []).length,
    3,
  );
  assert.doesNotMatch(shell, /<h1 className="text-xl/);
  // 重复的「只显示你自己的数据」与页面级刷新都不再出现。
  assert.doesNotMatch(shell, /onlyOwnData/);
  assert.doesNotMatch(shell, /refreshAll|RefreshCwIcon|common\.refresh/);
  // 页头内容：头像 + 用户名 + 状态徽章。
  assert.match(shell, /<Avatar size="lg">/);
  assert.match(shell, /\{data\.user\.username\}/);
  assert.match(shell, /<MeStatusBadge status=\{data\.usage\.status\}/);
});

test("me tabs reuse the sliding underline while keeping routes", () => {
  const shell = read("components/me/MeShell.tsx");
  assert.match(shell, /import \{ SlidingIndicator \}/);
  assert.match(shell, /<SlidingIndicator/);
  assert.match(shell, /activeSelector='a\[aria-selected="true"\]'/);
  assert.match(shell, /placement="underline"/);
  assert.match(shell, /bg-primary/);
  assert.match(shell, /to=\{section\.path\}/);
  assert.match(shell, /aria-selected=\{isActive\}/);
  assert.match(shell, /aria-current=\{isActive \? "page" : undefined\}/);
  // 选中线不再由每个链接自己的 border-b-2 画。
  assert.doesNotMatch(shell, /border-b-2/);
});

test("overview package card is re-laid out without the ring", () => {
  const card = read("components/me/overview/OverviewCardA.tsx");
  // 标题行：套餐名 + 状态徽章。
  assert.match(card, /<CardTitle[^>]*>\s*\{plan\.name\}/);
  assert.match(card, /<MeStatusBadge status=\{usage\.status\}/);
  // 到期天数是大字。
  assert.match(card, /text-4xl[^"]*tabular-nums/);
  // 三格 + 竖分隔线：已用 / 今日 / 7 天日均。
  assert.match(card, /grid grid-cols-3 divide-x divide-border/);
  assert.match(card, /me\.overview\.used/);
  assert.match(card, /me\.overview\.todayUsage/);
  assert.match(card, /me\.overview\.dailyAverage/);
  // 7 天日均后有一排迷你柱。
  assert.match(card, /<TrafficBars days=\{trafficDays\} \/>/);
  assert.match(card, /data-slot="me-traffic-mini-bars"/);
  assert.match(card, /BAR_SLOTS = 7/);
  // 环形指标彻底移除。
  assert.doesNotMatch(card, /RING_|<svg|remainingTraffic|strokeDash/);
});

test("overview traffic card shows one total and keeps the UTC+8 note in a tooltip", () => {
  const overview = read("pages/me/Overview.tsx");
  assert.match(overview, /t\("me\.traffic\.window"\)/);
  assert.match(overview, /formatBytes\(total\)/);
  // 旧版总量 chip 与「近 7 天用量」页头都撤销，只留一处。
  assert.doesNotMatch(overview, /me\.traffic\.total/);
  assert.doesNotMatch(overview, /me\.traffic\.title/);
  assert.doesNotMatch(overview, /CardDescription/);
  // 口径说明收进 title tooltip。
  assert.match(overview, /title=\{\s*hasSamples/);
  assert.match(overview, /t\("me\.traffic\.desc"\)/);
  // 总计数字 22px 等宽。
  assert.match(overview, /text-\[22px\][^"]*tabular-nums/);
  // 图例不再重复累计总量。
  assert.match(overview, /showCumulative=\{false\}/);
  const chart = read("components/overview/TrafficChart.tsx");
  assert.match(chart, /showCumulative = true/);
  assert.match(chart, /showCumulative\?: boolean/);
});

test("overview passes the 7-day series to the package card", () => {
  const overview = read("pages/me/Overview.tsx");
  assert.match(overview, /trafficDays: traffic\.data\?\.days \?\? null/);
  const types = read("components/me/overview/types.ts");
  assert.match(types, /trafficDays: readonly TrafficDay\[\] \| null/);
});

test("new me i18n keys exist in both dictionaries and dead keys are gone", () => {
  assert.equal(typeof hasKey(zh, "me.traffic.window"), "string");
  assert.equal(typeof hasKey(en, "me.traffic.window"), "string");
  assert.equal(hasKey(zh, "me.traffic.window"), "近 7 天");
  assert.match(hasKey(en, "me.traffic.window"), /last 7 days/i);
  assert.match(hasKey(zh, "me.traffic.desc"), /UTC\+8/);
  assert.match(hasKey(en, "me.traffic.desc"), /UTC\+8/);
  for (const dict of [zh, en]) {
    assert.equal(hasKey(dict, "me.onlyOwnData"), undefined);
    assert.equal(hasKey(dict, "me.traffic.title"), undefined);
    assert.equal(hasKey(dict, "me.traffic.total"), undefined);
  }
});
