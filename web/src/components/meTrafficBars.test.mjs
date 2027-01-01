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

test("traffic card uses a demo-shaped stacked bar, not the admin recharts chart", () => {
  assert.match(OVERVIEW, /<MeTrafficBars days=\{traffic\.data\?\.days \?\? \[\]\} range=\{range\} \/>/);
  assert.doesNotMatch(OVERVIEW, /components\/overview\/TrafficChart/);
  assert.doesNotMatch(BARS, /recharts|ResponsiveContainer|<Bar\b/);
  // 槽位数由范围决定：7 天 7 根、30 天 30 根，空态也画满。
  assert.match(BARS, /meTrafficSlots\(days, range\)/);
  assert.match(BARS, /repeat\(\$\{slots\.length\}, minmax\(0, 1fr\)\)/);
  assert.match(BARS, /data-slot="me-traffic-bar"/);
});

test("7 / 30 day switch lives in the card header and never wraps", () => {
  assert.match(OVERVIEW, /<MeTrafficRangeSwitch value=\{range\} onChange=\{setRange\} \/>/);
  // 默认 7 天；两档来自同一份常量。
  assert.match(OVERVIEW, /useState<MeTrafficRange>\(7\)/);
  assert.match(BARS, /ME_TRAFFIC_RANGES\.map/);
  assert.match(BARS, /aria-pressed=\{range === value\}/);
  // 390 下「近 30 天」不能被拆行，整组不能被挤扁。
  assert.match(BARS, /whitespace-nowrap/);
  assert.match(BARS, /shrink-0 items-center gap-0\.5/);
});

test("30 bars stay narrow and the x axis keeps about 6 date ticks", () => {
  assert.match(BARS, /trafficXAxisTickIndices\(slots\.length\)/);
  assert.match(BARS, /data-slot="me-traffic-x-axis"/);
  assert.match(BARS, /data-ticks=\{tickIndices\.length\}/);
  // 标签绝对定位在柱中心，不再用 1/7 或 1/30 的小格子截断文字。
  assert.match(BARS, /left: `\$\{\(\(index \+ 0\.5\) \/ slots\.length\) \* 100\}%`/);
  assert.match(BARS, /-translate-x-1\/2 whitespace-nowrap/);
  // 30 根柱的入场延迟压缩，不会让最后一根等一秒多。
  assert.match(BARS, /trafficBarDelayMs\(slots\.length, index\)/);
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

test("cumulative line: overlay, chart-secondary color, 3-tick right axis, tooltip row", () => {
  // 累计线按计费量（weighted）累加，与顶部 chip / 套餐卡同一口径。
  assert.match(BARS, /trafficWeightedCumulativePoints\(slots, range\)/);
  assert.match(BARS, /trafficWeightedDayTotal\(hovered\)/);
  assert.match(
    BARS,
    /trafficCumulativePath\(cumulativePoints, \{\s*fromOrigin: true,?\s*\}\)/,
  );
  assert.match(BARS, /trafficCumulativeAxisTicks\(cumulativeTotal\)/);
  assert.match(BARS, /data-slot="me-traffic-cumulative"/);
  assert.match(BARS, /data-slot="me-traffic-cumulative-line"/);
  assert.match(BARS, /stroke="var\(--chart-secondary\)"/);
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
  assert.match(BARS, /formatTrafficDayLabel\(slots\[index\]\.date\)/);
  // 柱顶 4px 圆角（demo）。
  assert.match(BARS, /rounded-t-\[4px\]/);
});

test("chip and tooltip carry the required demo copy", () => {
  assert.match(BARS, /data-slot="me-traffic-total-chip"/);
  assert.match(BARS, /data-range=\{range\}/);
  // 顶部总量标注为计费量（weighted），与原始上下行柱区分。
  assert.match(BARS, /data-metering="weighted"/);
  assert.match(BARS, /data-slot="me-traffic-weighted-tag"/);
  assert.match(BARS, /t\("me\.traffic\.weightedTag"\)/);
  assert.match(BARS, /title=\{t\("me\.traffic\.chipTitle"\)\}/);
  assert.match(BARS, /t\(range === 30 \? "me\.traffic\.range30" : "me\.traffic\.range7"\)/);
  assert.match(BARS, /\{total === null \? "—" : formatBytes\(total\)\}/);
  assert.match(BARS, /data-slot="me-traffic-tooltip"/);
  assert.match(BARS, /t\("trafficChart\.downlink"\)/);
  assert.match(BARS, /t\("trafficChart\.uplink"\)/);
  assert.match(BARS, /t\("me\.traffic\.total"\)/);
  assert.match(BARS, /t\("trafficChart\.weighted"\)/);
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
  assert.match(BARS, /trafficBarDelayMs\(slots\.length, index\)/);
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
  // 读屏表同时给出原始上下行合计与计费量两列，避免两套口径混在一起。
  assert.match(BARS, /<th scope="col">\{t\("me\.traffic\.total"\)\}<\/th>/);
  assert.match(BARS, /<th scope="col">\{t\("trafficChart\.weighted"\)\}<\/th>/);
  assert.match(BARS, /formatBytes\(trafficWeightedDayTotal\(day\)\)/);
});
