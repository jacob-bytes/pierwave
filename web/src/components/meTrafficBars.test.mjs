import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const BARS = read("components/me/MeTrafficBars.tsx");
const OVERVIEW = read("pages/me/Overview.tsx");
const CSS = read("index.css");

test("7-day usage uses a demo-shaped stacked bar, not the admin recharts chart", () => {
  assert.match(OVERVIEW, /<MeTrafficBars days=\{traffic\.data\?\.days \?\? \[\]\} \/>/);
  assert.doesNotMatch(OVERVIEW, /components\/overview\/TrafficChart/);
  assert.doesNotMatch(BARS, /recharts|ResponsiveContainer|<Bar\b/);
  // 7 个固定槽位，空态也画满 7 根。
  assert.match(BARS, /ME_TRAFFIC_BARS/);
  assert.match(BARS, /Array\.from\(\{ length: ME_TRAFFIC_BARS \}/);
  assert.match(BARS, /data-slot="me-traffic-bar"/);
});

test("bars: downlink and uplink are solid primary fills, no diagonal pattern", () => {
  // 上行不再是斜纹：同一 primary 色相的浅填充（primary/30），图例与柱同色。
  assert.doesNotMatch(BARS, /repeating-linear-gradient/);
  assert.doesNotMatch(BARS, /UPLINK_PATTERN/);
  assert.match(BARS, /className="w-full bg-primary"/);
  assert.match(BARS, /className="w-full bg-primary\/30"/);
  assert.match(
    BARS,
    /className="size-2 rounded-full bg-primary\/30"/,
  );
  // 悬停仍能区分上下行（整根柱提亮），没有引入新色相。
  assert.match(BARS, /group-hover\/day:brightness-\[1\.08\]/);
  // 两段都进同一个 flex-col-reverse 堆叠，下行在底、上行在顶。
  assert.match(BARS, /flex-col-reverse/);
});

test("cumulative line: overlay, warning color, 3-tick right axis, tooltip row", () => {
  assert.match(BARS, /trafficCumulativePoints\(slots\)/);
  assert.match(
    BARS,
    /trafficCumulativePath\(cumulativePoints, \{\s*fromOrigin: true,?\s*\}\)/,
  );
  assert.match(BARS, /trafficCumulativeAxisTicks\(cumulativeTotal\)/);
  assert.match(BARS, /data-slot="me-traffic-cumulative"/);
  assert.match(BARS, /data-slot="me-traffic-cumulative-line"/);
  assert.match(BARS, /stroke="var\(--warning\)"/);
  assert.match(BARS, /vectorEffect="non-scaling-stroke"/);
  assert.match(BARS, /data-slot="me-traffic-cumulative-dot"/);
  assert.match(BARS, /data-cumulative=\{point\.cumulative\}/);
  // 空数据（总量 0）不画曲线 / 右轴。
  assert.match(BARS, /cumulativeTotal > 0 \?/);
  assert.match(BARS, /data-slot="me-traffic-cumulative-tick"/);
  assert.match(BARS, /formatTrafficCumulativeTick\(tick, cumulativeTotal\)/);
  assert.match(BARS, /t\("trafficChart\.cumulative"\)/);
  assert.match(BARS, /formatBytes\(cumulativePoints\[hover\.index\]\?\.cumulative \?\? 0\)/);
});

test("y axis has 4 ticks / 4 dashed gridlines including the 0 baseline", () => {
  // 网格线与 y 轴刻度同源：0 / step / 2·step / 3·step，0 基线不再省略。
  assert.match(BARS, /axis\.ticks\.map/);
  assert.doesNotMatch(BARS, /axis\.ticks\.slice\(1\)/);
  assert.match(BARS, /data-slot="me-traffic-gridline"/);
  assert.match(BARS, /border-dashed/);
  assert.match(BARS, /data-slot="me-traffic-ytick"/);
  assert.match(BARS, /formatMeTrafficTick\(tick, axis\.max\)/);
  assert.match(BARS, /formatTrafficDayLabel\(day\.date\)/);
  // 柱顶 4px 圆角（demo）。
  assert.match(BARS, /rounded-t-\[4px\]/);
});

test("chip and tooltip carry the required demo copy", () => {
  assert.match(BARS, /data-slot="me-traffic-total-chip"/);
  assert.match(BARS, /title=\{t\("me\.traffic\.chipTitle"\)\}/);
  assert.match(BARS, /t\("me\.traffic\.window"\)/);
  assert.match(BARS, /\{total === null \? "—" : formatBytes\(total\)\}/);
  assert.match(BARS, /data-slot="me-traffic-tooltip"/);
  assert.match(BARS, /t\("trafficChart\.downlink"\)/);
  assert.match(BARS, /t\("trafficChart\.uplink"\)/);
  assert.match(BARS, /t\("me\.traffic\.total"\)/);
  assert.match(BARS, /formatTrafficDayLabel\(hovered\.date\)/);
});

test("empty window: 7 two-pixel stubs, no fake 0", () => {
  assert.match(BARS, /ME_TRAFFIC_EMPTY_HEIGHT/);
  assert.match(BARS, /height: `\$\{ME_TRAFFIC_EMPTY_HEIGHT\}px`/);
  assert.match(BARS, /data-empty=\{empty \? "true" : undefined\}/);
  assert.match(BARS, /const empty = dayTotal <= 0/);
});

test("bars grow 420ms with ease-out-soft; reduced motion turns it off", () => {
  assert.match(CSS, /@keyframes me-traffic-grow/);
  assert.match(
    CSS,
    /\.me-traffic-bar \{[^}]*animation: me-traffic-grow 420ms var\(--ease-out-soft\) both;/s,
  );
  assert.match(
    CSS,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.me-traffic-bar \{\s*animation: none;/s,
  );
  assert.match(BARS, /className="me-traffic-bar /);
  assert.match(BARS, /animationDelay: `\$\{index \* 40\}ms`/);
});

test("mouse tooltip is clamped inside the chart so it cannot overflow", () => {
  assert.match(BARS, /getBoundingClientRect\(\)/);
  assert.match(BARS, /clamp\(/);
  assert.match(BARS, /box\.width - TOOLTIP_WIDTH - TOOLTIP_GAP/);
  assert.match(BARS, /box\.height - TOOLTIP_HEIGHT - TOOLTIP_GAP/);
  assert.match(BARS, /pointer-events-none absolute z-10/);
});

test("readers still get the daily numbers through a sr-only table", () => {
  assert.match(BARS, /className="sr-only"/);
  assert.match(BARS, /data-slot="me-traffic-data-table"/);
  assert.match(BARS, /<caption>\{t\("trafficChart\.dataTableCaption"\)\}<\/caption>/);
  assert.match(BARS, /role="img"/);
  assert.match(BARS, /aria-label=\{t\("trafficChart\.aria"\)\}/);
});
