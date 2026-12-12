import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  availabilitySegmentPercentText,
  availabilityStripModel,
  availabilityTone,
  segmentAvailabilitySlots,
} from "../lib/publicStatus.ts";

/**
 * 服务器卡底部点阵的语义守卫。
 *
 * 卡片右侧写的是 `uptime_7d`、标签是「7 天可用率」，点阵必须同样来自
 * 7 天窗口：新后端用 `buckets_7d_6h`（7 天 × 4 段 = 28 格），旧后端回退到
 * `buckets_7d`（7 个日格）。24 小时点阵不能回来冒充 7 天。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const DAYS = [
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
];

/** UTC+8 业务日的某个整点 → UTC Unix 秒。 */
function ts(day, hour) {
  const [year, month, date] = day.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, date, hour - 8) / 1_000);
}

function segments(ratios) {
  return DAYS.flatMap((day, dayIndex) =>
    [0, 6, 12, 18].map((hour, segmentIndex) => {
      const ratio = ratios[dayIndex * 4 + segmentIndex];
      return ratio === undefined || ratio === null
        ? { day, start_ts: ts(day, hour), online_ratio: null, samples: 0 }
        : { day, start_ts: ts(day, hour), online_ratio: ratio, samples: 72 };
    }),
  );
}

test("segmentAvailabilitySlots always yields 28 cells, four per day, oldest first", () => {
  const buckets = segments([
    1, 0.8333, 0.94, 0.89,
    0.99, null, 1, 1,
    1, 1, 1, 1,
    1, 1, 1, 1,
    1, 1, 1, 1,
    1, 1, 1, 1,
    1, 1, 1, 0.9999,
  ]);
  const slots = segmentAvailabilitySlots(buckets);

  assert.equal(slots.length, 28);
  // 每天 4 段：00–06 / 06–12 / 12–18 / 18–24。
  assert.equal(slots[0].range, "12/01 00:00–06:00");
  assert.equal(slots[1].range, "12/01 06:00–12:00");
  assert.equal(slots[2].range, "12/01 12:00–18:00");
  assert.equal(slots[3].range, "12/01 18:00–24:00");
  assert.equal(slots[4].day, "2026-12-02");
  assert.equal(slots[4].range, "12/02 00:00–06:00");
  assert.equal(slots[27].range, "12/07 18:00–24:00");

  // 1 小时离线 = 5/6 = 83.333…%，title 用 1 位小数。
  assert.equal(availabilitySegmentPercentText(slots[1].ratio), "83.3");
  assert.equal(availabilitySegmentPercentText(slots[2].ratio), "94");
  assert.equal(availabilitySegmentPercentText(slots[3].ratio), "89");
  assert.equal(availabilitySegmentPercentText(slots[0].ratio), "100");
  assert.equal(availabilitySegmentPercentText(slots[27].ratio), "99.9");
  assert.equal(availabilityTone(slots[1].ratio), "down");
  assert.equal(availabilityTone(slots[2].ratio), "warn");
  assert.equal(availabilityTone(slots[3].ratio), "down");

  // 段内没有采样：灰格，不是 0%。
  assert.equal(slots[5].ratio, null);
  assert.equal(slots[5].samples, 0);
  assert.equal(availabilityTone(slots[5].ratio), "unknown");
});

test("segmentAvailabilitySlots pads short arrays and keeps only the latest 28", () => {
  const short = segmentAvailabilitySlots([
    { day: "2026-12-07", start_ts: ts("2026-12-07", 18), online_ratio: 0.9, samples: 72 },
  ]);
  assert.equal(short.length, 28);
  assert.equal(short[0].day, null);
  assert.equal(short[0].range, null);
  assert.equal(short[27].range, "12/07 18:00–24:00");

  const long = segmentAvailabilitySlots(
    Array.from({ length: 32 }, (_, index) => ({
      day: "2026-12-07",
      start_ts: ts("2026-12-07", (index % 4) * 6),
      online_ratio: 1,
      samples: 72,
    })),
  );
  assert.equal(long.length, 28);

  // start_ts 缺失时仍按 28 格下标回落到当天的 18–24 段，不写成 00–06。
  const dirtyStart = segmentAvailabilitySlots([
    {
      day: "2026-12-07",
      start_ts: Number.NaN,
      online_ratio: 1,
      samples: 72,
    },
  ]);
  assert.equal(dirtyStart[27].range, "12/07 18:00–24:00");

  // 旧后端 / 空数组 → 28 个灰格，不是 7 格。
  for (const missing of [undefined, null, []]) {
    const slots = segmentAvailabilitySlots(missing);
    assert.equal(slots.length, 28);
    assert.ok(slots.every((slot) => slot.ratio === null && slot.range === null));
  }
});

test("availabilityStripModel prefers 6h, falls back to 7 days, then 28 gray cells", () => {
  const dayBuckets = [
    { day: "2026-12-01", online_ratio: 0.9813, samples: 288 },
    null,
    { day: "2026-12-03", online_ratio: 0.94, samples: 288 },
    { day: "2026-12-04", online_ratio: 0.89, samples: 288 },
    { day: "2026-12-05", online_ratio: 1, samples: 288 },
    { day: "2026-12-06", online_ratio: 0.96, samples: 288 },
    { day: "2026-12-07", online_ratio: 0.99, samples: 288 },
  ];

  const preferred = availabilityStripModel(segments(Array(28).fill(1)), dayBuckets);
  assert.equal(preferred.source, "buckets_7d_6h");
  assert.equal(preferred.granularity, "6h");
  assert.equal(preferred.cellsPerDay, 4);
  assert.equal(preferred.cells.length, 28);

  // 旧后端只有日桶 → 7 格，每格一个业务日，不复制成 4 段。
  for (const sixHour of [undefined, null, []]) {
    const fallback = availabilityStripModel(sixHour, dayBuckets);
    assert.equal(fallback.source, "buckets_7d");
    assert.equal(fallback.granularity, "day");
    assert.equal(fallback.cellsPerDay, 1);
    assert.equal(fallback.cells.length, 7);
    assert.ok(fallback.cells.every((cell) => cell.range === null));
    assert.equal(fallback.cells[0].ratio, 0.9813);
    assert.equal(fallback.cells[1].ratio, null);
  }

  // 两个字段都没有 → 28 个灰格；几何与新后端一致，不整条消失。
  const empty = availabilityStripModel(undefined, undefined);
  assert.equal(empty.source, "none");
  assert.equal(empty.granularity, "6h");
  assert.equal(empty.cellsPerDay, 4);
  assert.equal(empty.cells.length, 28);
  assert.ok(empty.cells.every((cell) => cell.ratio === null));
});

test("the card strip renders 28 cells in seven day groups with 2px / 1px gaps", () => {
  const source = read("./status/Availability.tsx");
  assert.match(source, /server\.buckets_7d_6h/);
  assert.match(source, /availabilityStripModel/);
  assert.doesNotMatch(source, /server\.buckets_24h/);

  // 外层 7 天 × 2px 天间距；内层 4 段 × 1px 段间距。
  assert.match(source, /grid-cols-7 gap-\[2px\]/);
  assert.match(source, /grid-cols-4 gap-px/);
  assert.match(source, /data-slot="availability-strip"/);
  assert.match(source, /data-slot="availability-day"/);
  assert.match(source, /data-slot="availability-cell"/);

  // 整条点阵一个 Tab 停靠点（roving tabindex），每格仍带完整 aria-label；
  // 整组仍用一条带粒度的 aria-label。原生 title 已删除，避免和即时浮层叠成两份提示。
  assert.match(source, /useAvailabilityKeyboard\(/);
  assert.match(
    source,
    /tabIndex=\{flatIndex === keyboard\.activeIndex \? 0 : -1\}/,
  );
  assert.match(source, /aria-label=\{cellAriaLabel\(cell\)\}/);
  // 逐格不再 aria-hidden（可聚焦元素必须对读屏可见）；汇总条的
  // 色盲填充条仍保留 aria-hidden，所以只检查格子本身。
  const cellStart = source.indexOf('data-slot="availability-cell"');
  const cellEnd = source.indexOf("/>", cellStart);
  assert.doesNotMatch(
    source.slice(cellStart, cellEnd),
    /aria-hidden="true"/,
  );
  assert.doesNotMatch(source, /title=\{cellTitle\(cell\)\}/);
  assert.match(source, /<AvailabilityTooltip\b/);
  assert.match(source, /useAvailabilityTooltip\(/);
  assert.match(source, /publicStatus\.server\.availabilityAria/);
  assert.match(source, /publicStatus\.server\.availabilityAriaDaily/);

  // 标题由「时段 + 百分比」组成；没有采样写作「无数据」。
  assert.match(source, /publicStatus\.server\.dayTitle/);
  assert.match(source, /publicStatus\.server\.dayNoSampleTitle/);
  assert.match(source, /availabilitySegmentPercentText/);

  // 灰色格仍走 availabilityTone 的 unknown 色，不另造一套颜色。
  assert.match(source, /const tone = availabilityTone\(cell\.ratio\)/);
  assert.match(source, /AVAILABILITY_BAR_CLASS\[tone\]/);
});

test("ServerCard keeps uptime_7d on the right and the strip on the left", () => {
  const card = read("./status/ServerCard.tsx");
  assert.match(card, /<AvailabilityStrip server=\{server\} \/>/);
  assert.match(card, /<AvailabilityValue ratio=\{server\.uptime_7d\} \/>/);
  assert.match(card, /publicStatus\.server\.availability7d/);
});

test("both locales describe the strip as 7-day availability with 6-hour cells", () => {
  const zh = read("../i18n/zh-CN.ts");
  const en = read("../i18n/en.ts");
  assert.match(zh, /availabilityAria: "\{name\} 的 7 天可用率，每 6 小时一格"/);
  assert.match(
    en,
    /availabilityAria: "7-day availability for \{name\}, one cell per 6 hours"/,
  );
  assert.match(zh, /availabilityAriaDaily: "\{name\} 的 7 天可用率，每天一格"/);
  assert.match(
    en,
    /availabilityAriaDaily: "7-day availability for \{name\}, one cell per day"/,
  );
  for (const source of [zh, en]) {
    assert.match(source, /dayTitle: "[^"]*\{day\}[^"]*\{percent\}%[^"]*"/);
    assert.match(source, /dayNoSampleTitle: "[^"]*\{day\}[^"]*"/);
  }
});
