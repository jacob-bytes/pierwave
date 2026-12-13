import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";
import {
  DEFAULT_PUBLIC_METRIC_RANGE,
  PUBLIC_METRIC_RANGES,
} from "../lib/publicStatusMetrics.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const TREND = read("components/status/ResourceTrend.tsx");
const controlSlot = TREND.indexOf('data-slot="resource-ranges"');
const controlStart = TREND.lastIndexOf('role="group"', controlSlot);
const controlEnd = TREND.indexOf("{legacy ?", controlStart);
const CONTROL = TREND.slice(controlStart, controlEnd);
assert.ok(controlStart >= 0 && controlSlot > controlStart, "range control block not found");

test("range labels read as human durations, 24h shows as 1 day / 1d", () => {
  assert.deepEqual(
    PUBLIC_METRIC_RANGES.map((range) => zh.publicStatus.detail[
      range === "24h" ? "resourceRange" : `resourceRange${range}`
    ]),
    ["1 小时", "6 小时", "1 天", "7 天", "30 天"],
  );
  assert.deepEqual(
    PUBLIC_METRIC_RANGES.map((range) => en.publicStatus.detail[
      range === "24h" ? "resourceRange" : `resourceRange${range}`
    ]),
    ["1h", "6h", "1d", "7d", "30d"],
  );
  // 契约短码仍是 24h：只改显示文案，不改后端参数与缓存键。
  assert.equal(DEFAULT_PUBLIC_METRIC_RANGE, "24h");
  assert.deepEqual([...PUBLIC_METRIC_RANGES], ["1h", "6h", "24h", "7d", "30d"]);
});

test("one pill container wraps all five mutually exclusive options", () => {
  assert.match(CONTROL, /role="group"/);
  assert.match(CONTROL, /aria-label=\{t\("publicStatus\.detail\.resourceRangeAria"\)\}/);
  assert.match(CONTROL, /data-slot="resource-ranges"/);
  // 整组只有一个外框：胶囊、卡片底、2px 内边距、无换行。
  assert.match(CONTROL, /inline-flex/);
  assert.match(CONTROL, /rounded-full/);
  assert.match(CONTROL, /border border-border/);
  assert.match(CONTROL, /bg-card/);
  assert.match(CONTROL, /p-0\.5/);
  assert.match(CONTROL, /flex-nowrap/);
  assert.doesNotMatch(CONTROL, /flex-wrap(?!-)/);
  // 390 放不下时在胶囊内部横向滚动，不把文档撑宽。
  assert.match(CONTROL, /min-w-0/);
  assert.match(CONTROL, /max-w-full/);
  assert.match(CONTROL, /overflow-x-auto/);
  // 组内没有逐项分隔线。
  assert.doesNotMatch(CONTROL, /divide-/);
  assert.match(CONTROL, /PUBLIC_METRIC_RANGES\.map/);
});

test("options are ghost segments, not individually outlined pills", () => {
  assert.match(CONTROL, /<button/);
  assert.doesNotMatch(CONTROL, /<Button/);
  assert.doesNotMatch(CONTROL, /variant="outline"/);
  assert.doesNotMatch(CONTROL, /size="xs"/);
  // 28px 高、10px 左右内边距、12px 字、6px 圆角，无边框无 outline。
  assert.match(CONTROL, /h-7/);
  assert.match(CONTROL, /px-2\.5/);
  assert.match(CONTROL, /text-xs/);
  assert.match(CONTROL, /rounded-md/);
  assert.match(CONTROL, /border-0/);
  assert.match(CONTROL, /outline-none/);
  assert.match(CONTROL, /shrink-0/);
  assert.match(CONTROL, /whitespace-nowrap/);
  // 选中：浅主色底 + 主色文字，没有描边 / 外圈。
  assert.match(CONTROL, /bg-primary\/10 text-primary/);
  assert.doesNotMatch(CONTROL, /border-primary/);
  assert.doesNotMatch(CONTROL, /ring-primary/);
  // 未选中：muted 文字，悬停才出现 mute 底；禁用不响应悬停。
  assert.match(CONTROL, /text-muted-foreground enabled:hover:bg-muted/);
  assert.match(CONTROL, /disabled:cursor-not-allowed disabled:opacity-50/);
  // 验收锚点仍保留。
  assert.match(CONTROL, /aria-pressed=\{active\}/);
  assert.match(
    CONTROL,
    /data-slot=\{active \? "resource-range" : "resource-range-chip"\}/,
  );
  assert.match(CONTROL, /data-range=\{option\}/);
  assert.match(CONTROL, /disabled=\{disabled\}/);
  assert.match(CONTROL, /title=\{\s*disabled\s*\?\s*t\("publicStatus\.detail\.resourceRangeLegacy"\)/);
});

test("legacy note names the 1-day window shown by the active option", () => {
  assert.match(zh.publicStatus.detail.resourceRangeLegacy, /1 天/);
  assert.match(en.publicStatus.detail.resourceRangeLegacy, /1-day/);
});

test("active non-24h ranges refresh on the TTL, not only when switching back", () => {
  // 停留 7d / 30d 时也要按 TTL 轮询；否则曲线会永远停在第一次拉取的时间。
  assert.match(TREND, /refreshWhenStale/);
  assert.match(TREND, /setInterval\(/);
  assert.match(TREND, /PUBLIC_METRIC_RANGE_CACHE_TTL_MS/);
  assert.match(TREND, /isMetricRangeCacheFresh\(entry, Date\.now\(\)\)/);
  assert.match(TREND, /load\(range, \{ silent: entry\?\.status === "ready" \}\)/);
  // 后台刷新不闪骨架：已有数据时保持 ready，成功后再替换。
  assert.match(TREND, /if \(!silent \|\| previous\?\.data === undefined\)/);
  // 右端时间仍取数据最后桶，不用「现在」冒充。
  assert.match(TREND, /metricAxisRightEdge\(data\?\.t \?\? \[\], nowSeconds\)/);
  assert.match(TREND, /data-edge-time=/);
});
