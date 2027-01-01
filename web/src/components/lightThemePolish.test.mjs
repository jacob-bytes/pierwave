/**
 * 亮色视觉精修（方案 A）的源码契约。
 *
 * 只改亮色：下面每个新样式都必须带 `dark:` 回退，暗色仍保持原有层次与状态色。
 * 语义约定：绿色圆点表示在线 / 健康，蓝色只留给交互与数据；状态胶囊在亮色
 * 下改为白底描边（有圆点时）或绿色浅底（无圆点时）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { kpiToneIconClass } from "../lib/overviewKpiLinks.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const css = read("index.css");
const shell = read("components/AppShell.tsx");
const overview = read("pages/Overview.tsx");
const chainKpi = read("components/overview/ChainKpi.tsx");
const serverCard = read("components/status/ServerCard.tsx");
const meter = read("components/status/Meter.tsx");
const skeleton = read("components/status/StatusSkeleton.tsx");
const statusHeader = read("components/status/StatusHeader.tsx");
const hero = read("components/status/Hero.tsx");
const globe = read("components/status/NodeGlobe.tsx");
const worldMap = read("components/overview/WorldNodeMap.tsx");
const meTrafficBars = read("components/me/MeTrafficBars.tsx");
const forwardUsage = read("components/me/MyForwardUsageCard.tsx");
const servers = read("pages/Servers.tsx");
const users = read("pages/Users.tsx");
const statusDetail = read("pages/StatusDetail.tsx");
const forwardsPage = read("pages/Forwards.tsx");
const packageTone = read("components/packages/packageTone.ts");
const trafficView = read("components/overview/TrafficView.tsx");
const chainBadge = read("components/overview/ChainStatusBadge.tsx");
const chainsPage = read("pages/Chains.tsx");
const flowCard = read("components/overview/chain-template-flow/FlowCard.tsx");
const templateList = read("components/overview/ChainTemplateInsightList.tsx");
const eventsPanel = read("components/logs/EventsPanel.tsx");
const accountActivity = read("components/me/AccountActivityList.tsx");
const mePackages = read("pages/me/Packages.tsx");
const serverFilter = read("components/overview/ServerFilter.tsx");
const serverHealth = read("components/overview/ServerHealthView.tsx");
const segmentChart = read("components/overview/ChainSegmentTrendChart.tsx");
const upgradeHistory = read("components/servers/AgentUpgradeHistoryDialog.tsx");
const batchUpgrade = read(
  "components/servers/AgentBatchUpgradeProgressDialog.tsx",
);

test("light shell uses white chrome over a cool canvas; dark keeps the old layers", () => {
  assert.match(shell, /bg-card[^"]*dark:bg-background/);
  assert.match(shell, /bg-background dark:bg-card\/40/);
  assert.match(
    shell,
    /border-b border-border bg-card px-4 sm:px-6 dark:bg-transparent/,
  );
});

test("light hover/pop shadows are defined once and consumed by interactive cards", () => {
  assert.match(css, /--card-shadow-hover:/);
  assert.match(css, /--card-shadow-pop:/);
  assert.match(
    css,
    /--shadow-card-hover:\s*var\(--card-shadow-hover\);/,
  );
  assert.match(css, /--shadow-pop:\s*var\(--card-shadow-pop\);/);

  assert.match(overview, /light:group-hover:shadow-card-hover/);
  assert.match(overview, /dark:group-hover:bg-muted\/40/);
  assert.match(serverCard, /group-hover:shadow-card-hover/);
  assert.match(serverCard, /dark:group-hover:ring-primary\/70/);
  assert.match(serverCard, /dark:group-hover:shadow-sm/);

  for (const file of [
    "components/ui/popover.tsx",
    "components/ui/dropdown-menu.tsx",
    "components/ui/select.tsx",
    "components/ui/dialog.tsx",
    "components/ui/alert-dialog.tsx",
    "components/ui/sheet.tsx",
  ]) {
    assert.match(read(file), /light:shadow-pop/, `${file} should use the light pop shadow`);
  }
});

test("KPI keeps 28px values and gets stronger light weight + neutral light icons", () => {
  assert.match(overview, /text-\[28px\][^"]*font-semibold/);
  assert.match(overview, /dark:font-medium/);
  assert.match(chainKpi, /text-\[28px\][^"]*font-semibold/);
  assert.match(chainKpi, /dark:font-medium/);

  for (const tone of ["warning", "destructive"]) {
    const classes = kpiToneIconClass(tone);
    assert.match(classes, /^bg-muted text-muted-foreground /);
    assert.match(classes, /dark:/);
  }
});

test("public status meters keep the original narrow 4px track in both themes", () => {
  assert.match(meter, /mt-2 h-1/);
  assert.match(
    meter,
    /mt-2 h-1 w-full overflow-hidden rounded-full bg-muted-foreground\/20/,
  );
  assert.match(skeleton, /mt-2 h-1 w-full rounded-full/);
  assert.doesNotMatch(meter, /h-2/);
  assert.doesNotMatch(skeleton, /h-2/);
});

test("data series use a cool second colour in light; dark keeps warning orange", () => {
  assert.match(css, /--chart-secondary:\s*var\(--warning\);/);
  assert.match(css, /--chart-secondary:\s*var\(--chart-4\);/);
  for (const source of [meTrafficBars, forwardUsage]) {
    assert.match(source, /var\(--chart-secondary\)/);
    assert.doesNotMatch(source, /var\(--warning\)/);
  }
  assert.match(forwardUsage, /bg-chart-secondary/);
});

test("light globe / map markers follow green online and amber partial; dark stays blue", () => {
  assert.match(css, /--globe-marker-online: #16a34a;/);
  assert.match(css, /--globe-marker-partial: #b45309;/);
  assert.match(css, /--globe-arc: #3b5bdb;/);
  // Dark block still carries the original brand blue for online + partial.
  assert.match(css, /--globe-marker-online: #6b8af7;/);
  assert.match(css, /--globe-marker-partial: #6b8af7;/);
  assert.match(css, /\.globe-mark-partial[\s\S]{0,120}var\(--globe-marker-partial\)/);
  assert.match(globe, /read\("--globe-marker-partial"\)/);
  assert.match(globe, /runtime\.colors\.markerPartial/);
  assert.match(worldMap, /online: "var\(--globe-marker-online\)"/);
});

test("online dots are green in light while dark keeps brand blue", () => {
  assert.match(
    serverCard,
    /bg-success ring-2 ring-success\/25 dark:bg-primary dark:ring-primary\/25/,
  );
  assert.match(statusHeader, /"bg-success dark:bg-primary"/);
  assert.match(statusDetail, /className: "bg-success dark:bg-primary"/);
  assert.match(hero, /live: "bg-success dark:bg-primary"/);
  assert.match(hero, /online: "bg-success dark:bg-muted-foreground"/);
  assert.match(trafficView, /bg-success status-breathe dark:bg-primary/);
  assert.match(servers, /dot: "bg-success dark:bg-primary"/);
  assert.match(servers, /bg-success status-breathe dark:bg-primary/);
  assert.match(users, /bg-success motion-safe:animate-pulse dark:bg-primary/);
  assert.match(serverFilter, /"bg-success dark:bg-primary"/);
  assert.match(serverHealth, /"bg-success dark:bg-primary"/);
  assert.match(forwardsPage, /labelKey: "forwards\.status\.listening",\s*dot: "bg-success dark:bg-primary"/);
  assert.match(segmentChart, /if \(status === "online"\) return "bg-success dark:bg-primary";/);
  assert.match(flowCard, /if \(status === "online"\) return "bg-success dark:bg-primary";/);
  assert.match(
    templateList,
    /dot: "bg-success dark:bg-primary"/,
  );
  assert.match(
    upgradeHistory,
    /badgeClass: "bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary"/,
  );
  assert.match(
    batchUpgrade,
    /badgeClass: "bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary"/,
  );
  // Positive activity events (recovered) read green; removed stays destructive.
  assert.match(
    eventsPanel,
    /badge: "bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary"/,
  );
  assert.match(eventsPanel, /dot: "bg-success dark:bg-primary"/);
  assert.match(
    accountActivity,
    /restored: "bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary"/,
  );
  assert.match(
    mePackages,
    /bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary/,
  );
});

test("status chips stop using blue in light; dark keeps the old blue tint", () => {
  // Server / user "online · active" chips: white outline + green dot in light.
  assert.match(
    servers,
    /border-border bg-card text-foreground dark:border-transparent dark:bg-primary\/10 dark:text-primary/,
  );
  assert.match(
    users,
    /border-border bg-card text-foreground dark:border-transparent dark:bg-primary\/10 dark:text-primary/,
  );
  // Text-only positive chips use a subtle green tint (5% keeps WCAG AA).
  assert.match(
    packageTone,
    /primary: "bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary"/,
  );
  assert.match(
    users,
    /border-transparent bg-success\/5 text-success dark:bg-primary\/10 dark:text-primary/,
  );
  // Chain health / listening / target-reachable read as healthy, not as "blue".
  assert.match(chainBadge, /dot: "bg-success dark:bg-primary"/);
  assert.match(
    chainBadge,
    /badge: "border-success\/40 text-success dark:border-primary\/40 dark:text-primary"/,
  );
  assert.match(chainsPage, /dot: "bg-success dark:bg-primary"/);
  assert.match(chainsPage, /text-success dark:text-primary/);
});
