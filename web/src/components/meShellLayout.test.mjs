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
  // 折叠后的图标仍有可读名称与 tooltip；有计数角标时名称里带数量。
  assert.match(
    shell,
    /const accessibleLabel = badgeLabel \?\? \(collapsed \? label : undefined\)/,
  );
  assert.match(shell, /aria-label=\{accessibleLabel\}/);
  assert.match(shell, /title=\{accessibleLabel\}/);
  // 移动端抽屉仍按展开态渲染，不受桌面折叠影响。
  assert.match(shell, /<Sheet open=\{mobileNavOpen\}/);
  assert.match(shell, /collapsed=\{false\}/);
});

test("user content is capped at 1200px and centred on /me", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /isMePath\(pathname\)/);
  assert.match(shell, /mx-auto max-w-\[1200px\]/);
  assert.match(shell, /"w-full"/);
  // 商店页自己的门户容器负责宽度与内边距，其它页面仍是 p-6。
  assert.match(shell, /overflow-y-auto overscroll-y-contain/);
  assert.match(shell, /storePage \? "p-0" : "p-6"/);
});

test("MeShell drops the duplicate identity row and keeps the sr-only h1", () => {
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
  /*
   * 顶部身份行（头像 / 用户名 / 状态徽章）已删除：账号菜单有头像与用户名，
   * 套餐状态由套餐卡承担，页内不再重复。
   */
  assert.doesNotMatch(shell, /me-profile-header/);
  assert.doesNotMatch(shell, /<Avatar/);
  assert.doesNotMatch(shell, /data\.user\.username/);
  assert.doesNotMatch(shell, /MeStatusBadge/);
  // 状态仍在概览套餐卡里出现。
  const card = read("components/me/overview/OverviewCardA.tsx");
  assert.match(card, /<MeStatusBadge status=\{usage\.status\}/);
  /*
   * h1 留在 space-y 容器之外：sr-only 也参与 sibling 间距，
   * 放进去会给标签额外加 24px 顶部空洞（内容区本身已有 p-6）。
   */
  assert.match(
    shell,
    /<\/h1>\s*\{[\s\S]*?<div className="space-y-6">[\s\S]*?<StatusAlerts/
  );
  assert.doesNotMatch(shell, /animate-in space-y-6/);
});

test("AppShell keeps the PierWave › 我的 breadcrumb on /me", () => {
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /aria-label=\{t\("app\.breadcrumb"\)\}/);
  assert.match(shell, /\{panelName\}/);
  assert.match(shell, /\{pageLabel\}/);
  assert.match(shell, /labelKey: "nav\.me"/);
  assert.equal(hasKey(zh, "nav.me"), "我的");
  assert.equal(hasKey(en, "nav.me"), "My account");
});

test("me tabs reuse the sliding underline while keeping routes", () => {
  const shell = read("components/me/MeShell.tsx");
  assert.match(shell, /import \{ SlidingIndicator \}/);
  assert.match(shell, /<SlidingIndicator/);
  assert.match(shell, /activeSelector='a\[aria-current="page"\]'/);
  assert.match(shell, /placement="underline"/);
  assert.match(shell, /bg-primary/);
  assert.match(shell, /to=\{section\.path\}/);
  // 导航链接只保留 aria-current；aria-selected 对 role=link 无效。
  assert.doesNotMatch(shell, /aria-selected=/);
  assert.match(shell, /aria-current=\{isActive \? "page" : undefined\}/);
  // 选中线不再由每个链接自己的 border-b-2 画。
  assert.doesNotMatch(shell, /border-b-2/);
});

test("overview plan card follows the demo: ring, expiry row, stats and footnotes", () => {
  const card = read("components/me/overview/OverviewCardA.tsx");
  // 1440 保持 24px 内边距；390 收紧到 16px 以降低卡片高度。
  assert.match(card, /<Card data-slot="me-plan-card" className="p-3.5 sm:p-6">/);
  // 左侧剩余环：桌面 136px、390 120px；轨道 muted、进度 primary、中心「剩余流量」。
  assert.match(card, /size-\[120px\][^"]*sm:size-\[136px\]/);
  assert.match(card, /RING_RADIUS = 58/);
  assert.match(card, /RING_CIRCUMFERENCE/);
  assert.match(card, /data-slot="me-plan-ring-fill"/);
  assert.match(card, /stroke-muted/);
  assert.match(card, /stroke-primary/);
  assert.match(card, /t\("me\.overview\.remainingTraffic"\)/);
  assert.match(card, /t\("me\.overview\.ringAria"/);
  // 标题行：套餐名 + 状态徽章。
  assert.match(card, /<CardTitle[^>]*>\s*\{plan\.name\}/);
  assert.match(card, /<MeStatusBadge status=\{usage\.status\}/);
  // 到期行：天数大字 + 「天后到期」+ 日期 + 重置日。
  assert.match(card, /text-2xl[^"]*tabular-nums/);
  assert.match(card, /t\("me\.overview\.daysLeftSuffix"\)/);
  assert.match(card, /t\("me\.overview\.resetInline"/);
  assert.match(card, /expiryMeta\.join\(" · "\)/);
  // 三格指标（上边框 + 竖分隔线）：已用 / 今日 / 7 天日均。
  assert.equal((card.match(/data-slot="me-plan-stat"/g) ?? []).length, 3);
  // 三格共用一个 3 列 × label/value/foot 的行轨道网格：subgrid 让三处
  // 脚注无论数值/迷你柱多高都落在同一条基线上（1440 与 390 同构）。
  assert.match(card, /grid grid-cols-3 grid-rows-\[auto_auto_auto\] border-t border-border sm:mt-4/);
  assert.equal((card.match(/row-span-3 grid[^"]*grid-rows-subgrid/g) ?? []).length, 3);
  assert.equal((card.match(/border-l border-border/g) ?? []).length, 2);
  assert.match(card, /me\.overview\.used/);
  assert.match(card, /me\.overview\.todayUsage/);
  assert.match(card, /me\.overview\.dailyAverage/);
  // 每格脚注固定在 18px 高的行里、顶部对齐；不再按断点隐藏。
  assert.equal((card.match(/data-slot="me-plan-stat-foot"/g) ?? []).length, 3);
  assert.match(card, /data-slot="me-plan-stat-foot"[\s\S]*?min-h-\[18px\][^"]*items-start/);
  assert.match(card, /me\.overview\.remainingFootnote/);
  assert.match(card, /me\.overview\.vsAverage/);
  assert.match(card, /me\.overview\.windowTotal/);
  // 限速与「剩余 X%」并进第一格脚注，同一行由 gap 分隔。
  const foot = card.indexOf('data-slot="me-plan-stat-foot"');
  const remaining = card.indexOf('data-slot="me-plan-remaining"');
  const speed = card.indexOf('data-slot="me-plan-speed"');
  assert.ok(foot > -1 && remaining > foot && speed > remaining);
  assert.equal((card.match(/data-slot="me-plan-speed"/g) ?? []).length, 1);
  assert.match(card, /remainingPct === null \? null : \(/);
  // 迷你柱：7 根，末根 primary、其余 primary 55%，无数据 2px 空柱。
  assert.match(card, /BAR_SLOTS = 7/);
  assert.match(card, /BAR_HEIGHT = 28/);
  assert.match(card, /BAR_MIN_HEIGHT = 2/);
  assert.match(card, /<TrafficBars days=\{trafficDays\} \/>/);
  assert.match(card, /data-slot="me-traffic-mini-bars"/);
  assert.match(card, /data-slot="me-plan-spark-bar"/);
  assert.match(card, /bg-primary\/55/);
  assert.match(card, /index === BAR_SLOTS - 1 && day \? "bg-primary"/);
  assert.match(card, /rounded-\[2px\]/);
  assert.doesNotMatch(card, /text-4xl/);
});

test("plan-card animations respect prefers-reduced-motion", () => {
  const css = read("index.css");
  assert.match(css, /@keyframes me-plan-ring-in/);
  assert.match(css, /animation: me-plan-ring-in 700ms 120ms var\(--ease-out-soft\) both/);
  assert.match(css, /@keyframes me-plan-spark-grow/);
  assert.match(css, /\.me-plan-spark-bar \{[\s\S]*?animation: me-plan-spark-grow 320ms var\(--ease-out-soft\) both/);
  assert.match(css, /\.me-plan-ring-fill,\s*\.me-plan-spark-bar \{\s*animation: none;/);
  // 终态写在元素上，animation: none 时不会回到空环。
  assert.match(css, /stroke-dashoffset: var\(--ring-offset\);/);
});

test("overview traffic card matches the demo: title + legend + 7/30 switch + total chip", () => {
  const overview = read("pages/me/Overview.tsx");
  // 卡片头：标题在左，图例 + 范围切换 + 「近 7 / 30 天 X」chip 在右。
  assert.match(overview, /t\("me\.traffic\.title"\)/);
  assert.match(overview, /<MeTrafficLegend \/>/);
  assert.match(overview, /<MeTrafficRangeSwitch value=\{range\} onChange=\{setRange\} \/>/);
  assert.match(overview, /<MeTrafficTotalChip total=\{total\} range=\{range\} \/>/);
  // 总量用计费量（weighted），与套餐卡「7 天共」同一口径；原始上下行柱保留。
  assert.match(overview, /trafficWindowTotal\(meTrafficSlots\(traffic\.data\?\.days, range\)\)/);
  assert.doesNotMatch(overview, /trafficBarTotal\(/);
  assert.match(overview, /<MeTrafficBars days=\{traffic\.data\?\.days \?\? \[\]\} range=\{range\} \/>/);
  // 概览不再复用管理端的 recharts 流量图 / 图例。
  assert.doesNotMatch(overview, /components\/overview\/TrafficChart/);
  assert.doesNotMatch(overview, /<TrafficChart/);
  assert.doesNotMatch(overview, /<TrafficLegend/);
  assert.doesNotMatch(overview, /formatBytes\(total\)/);
  // 口径说明只放在 chip 的 title 里，不再单独占一行。
  assert.doesNotMatch(overview, /CardDescription/);
  const bars = read("components/me/MeTrafficBars.tsx");
  assert.match(bars, /title=\{t\("me\.traffic\.chipTitle"\)\}/);
  assert.match(bars, /total === null \? "—"/);
  // chip 顶部数字明确标注「计费」，与原始上下行柱区分开。
  assert.match(bars, /t\("me\.traffic\.weightedTag"\)/);
  assert.match(bars, /data-metering="weighted"/);
  // 卡片头 min-height 28px（demo）。
  assert.match(overview, /min-h-7/);
  // 4 条虚线网格含 0 基线；柱顶 4px 圆角。
  assert.match(bars, /axis\.ticks\.map/);
  assert.doesNotMatch(bars, /axis\.ticks\.slice\(1\)/);
  assert.match(bars, /rounded-t-\[4px\]/);
});

test("overview passes the 7-day series to the package card", () => {
  const overview = read("pages/me/Overview.tsx");
  assert.match(overview, /trafficDays: traffic\.data\?\.days \?\? null/);
  const types = read("components/me/overview/types.ts");
  assert.match(types, /trafficDays: readonly TrafficDay\[\] \| null/);
});

test("new me i18n keys exist in both dictionaries and dead keys are gone", () => {
  for (const dict of [zh, en]) {
    assert.equal(typeof hasKey(dict, "me.traffic.range7"), "string");
    assert.equal(typeof hasKey(dict, "me.traffic.range30"), "string");
    assert.equal(typeof hasKey(dict, "me.traffic.rangeAria"), "string");
    assert.equal(typeof hasKey(dict, "me.traffic.title"), "string");
    assert.equal(typeof hasKey(dict, "me.traffic.total"), "string");
    assert.equal(typeof hasKey(dict, "me.traffic.chipTitle"), "string");
    assert.equal(hasKey(dict, "me.onlyOwnData"), undefined);
    // 独立用量页删除后，这些键不能再留在词典里。
    assert.equal(hasKey(dict, ["me", "tabs", "usage"].join(".")), undefined);
    assert.equal(
      hasKey(dict, ["me", "pages", "usage", "title"].join(".")),
      undefined,
    );
    assert.equal(hasKey(dict, ["me", "usage"].join(".")), undefined);
  }
  assert.equal(hasKey(zh, "me.traffic.range7"), "近 7 天");
  assert.match(hasKey(en, "me.traffic.range7"), /last 7 days/i);
  assert.equal(hasKey(zh, "me.traffic.range30"), "近 30 天");
  assert.match(hasKey(en, "me.traffic.range30"), /last 30 days/i);
  assert.equal(hasKey(zh, "me.traffic.title"), "流量用量");
  assert.match(hasKey(en, "me.traffic.title"), /traffic usage/i);
  assert.equal(hasKey(zh, "me.traffic.total"), "上下行合计");
  assert.match(hasKey(en, "me.traffic.total"), /total/i);
  assert.match(hasKey(zh, "me.traffic.chipTitle"), /UTC\+8/);
  assert.match(hasKey(zh, "me.traffic.chipTitle"), /计费量/);
  assert.match(hasKey(en, "me.traffic.chipTitle"), /weighted/i);
  assert.match(hasKey(en, "me.traffic.chipTitle"), /UTC\+8/);
  assert.equal(hasKey(zh, "me.traffic.weightedTag"), "计费");
  assert.match(hasKey(en, "me.traffic.weightedTag"), /metered/i);
  assert.equal(hasKey(zh, "me.traffic.desc"), undefined);
  assert.equal(hasKey(en, "me.traffic.desc"), undefined);
  // 套餐卡新增文案：两条都必须在两个词典里。
  for (const dict of [zh, en]) {
    for (const key of [
      "me.overview.daysLeftSuffix",
      "me.overview.resetInline",
      "me.overview.remainingFootnote",
      "me.overview.vsAverage",
      "me.overview.windowTotal",
      "me.overview.ringAria",
      "me.overview.ringAriaUnlimited",
    ]) {
      assert.equal(typeof hasKey(dict, key), "string", `缺少 ${key}`);
    }
  }
  assert.equal(hasKey(zh, "me.overview.used"), "已用额度");
  assert.match(hasKey(en, "me.overview.used"), /usage/i);
  assert.equal(hasKey(zh, "me.overview.daysLeftSuffix"), "天后到期");
  assert.match(hasKey(zh, "me.overview.resetInline"), /\{day\}/);
  assert.equal(hasKey(zh, "me.overview.remainingFootnote"), "剩余 {percent}%");
  assert.match(hasKey(zh, "me.overview.vsAverage"), /\{ratio\}/);
  assert.match(hasKey(zh, "me.overview.windowTotal"), /\{total\}/);
  assert.match(hasKey(en, "me.overview.windowTotal"), /\{total\}/);
  // 环的无障碍描述：限量给「剩余 + 共」，不限量不带分母。
  assert.match(hasKey(zh, "me.overview.ringAria"), /剩余流量 \{remaining\}，共 \{total\}/);
  assert.match(hasKey(en, "me.overview.ringAriaUnlimited"), /\{remaining\}/);
});
