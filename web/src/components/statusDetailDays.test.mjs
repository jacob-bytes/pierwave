import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  availabilitySegmentPercentText,
  availabilityStripModel,
  segmentAvailabilitySlots,
  weekAvailability,
} from "../lib/publicStatus.ts";

/**
 * 详情页底部 7 天条的语义守卫。
 *
 * 它必须和卡片底部点阵同一口径：新后端用 `buckets_7d_6h` 的 28 个 6 小时段
 * （7 天 × 4 段），旧后端回退 `buckets_7d` 的 7 个日格，两者都没有时整条隐藏。
 * 这里用纯函数固定格数与回退顺序，再读组件源码固定分组 / 间隙 / 文案 /
 * sr-only 列表这些渲染契约。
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

const DAY_BUCKETS = [
  { day: "2026-12-01", online_ratio: 0.9813, samples: 288 },
  null,
  { day: "2026-12-03", online_ratio: 0.94, samples: 288 },
  { day: "2026-12-04", online_ratio: 0.89, samples: 288 },
  { day: "2026-12-05", online_ratio: 1, samples: 288 },
  { day: "2026-12-06", online_ratio: 0.96, samples: 288 },
  { day: "2026-12-07", online_ratio: 0.99, samples: 288 },
];

test("detail strip prefers 28 six-hour cells, four per day", () => {
  const ratios = Array(28).fill(1);
  // 12/05 06–12 段离线 1 小时 → 5/6 = 83.333…%
  ratios[17] = 5 / 6;
  ratios[5] = null;
  const model = availabilityStripModel(segments(ratios), DAY_BUCKETS);

  assert.equal(model.source, "buckets_7d_6h");
  assert.equal(model.granularity, "6h");
  assert.equal(model.cellsPerDay, 4);
  assert.equal(model.cells.length, 28);
  assert.equal(model.cells[17].range, "12/05 06:00–12:00");
  assert.equal(availabilitySegmentPercentText(model.cells[17].ratio), "83.3");
  assert.equal(model.cells[5].ratio, null);
  assert.equal(model.cells[5].range, "12/02 06:00–12:00");
});

test("detail strip falls back to the seven day cells when the 6h field is absent", () => {
  for (const missing of [undefined, null, []]) {
    const model = availabilityStripModel(missing, DAY_BUCKETS);
    assert.equal(model.source, "buckets_7d");
    assert.equal(model.granularity, "day");
    assert.equal(model.cellsPerDay, 1);
    assert.equal(model.cells.length, 7);
    assert.equal(model.cells[0].day, "2026-12-01");
    assert.equal(model.cells[0].ratio, 0.9813);
    assert.equal(model.cells[1].ratio, null);
    // 日格没有段起点；title 仍用原日条文案。
    assert.ok(model.cells.every((cell) => cell.range === null));
  }

  // `weekAvailability` 仍是日桶的兜底：空数组 / 缺失返回 null（组件据此隐藏）。
  assert.equal(weekAvailability(undefined), null);
  assert.equal(weekAvailability([]), null);
  assert.equal(weekAvailability(DAY_BUCKETS).length, 7);
});

test("both fields missing means the detail strip is hidden, not 28 gray cells", () => {
  for (const missing of [undefined, null, []]) {
    // 卡片会画 28 个灰格；详情页必须区分 `none` 并整条隐藏。
    assert.equal(availabilityStripModel(missing, missing).source, "none");
  }

  const source = read("./status/AvailabilityDays.tsx");
  assert.match(source, /if \(model\.source === "none"\) return null/);
});

test("the detail strip renders seven day groups, 2px / 1px gaps and segment titles", () => {
  const source = read("./status/AvailabilityDays.tsx");

  // 数据与卡片同源：优先 6h，旧后端回退日桶。
  assert.match(source, /availabilityStripModel\(buckets6h, buckets7d\)/);
  assert.match(source, /const isSegment = model\.granularity === "6h"/);

  // 外层 7 天 × 2px 天间距；内层 4 段 × 1px 段间距。
  assert.match(source, /grid-cols-7 gap-\[2px\]/);
  assert.match(source, /isSegment \? "grid-cols-4 gap-px" : "grid-cols-1"/);
  assert.match(source, /data-slot="detail-days"/);
  assert.match(source, /data-slot="detail-days-day"/);
  assert.match(source, /data-slot="detail-days-cell"/);

  // 整条点阵一个 Tab 停靠点（roving tabindex），每格仍带完整 aria-label；
  // 悬停 / 聚焦共用容器里的唯一浮层。
  assert.match(source, /useAvailabilityKeyboard\(/);
  assert.match(
    source,
    /tabIndex=\{flatIndex === keyboard\.activeIndex \? 0 : -1\}/,
  );
  assert.match(source, /aria-label=\{cellAriaLabel\(cell\)\}/);
  assert.match(source, /<AvailabilityTooltip\b/);
  assert.match(source, /useAvailabilityTooltip\(/);
  // 格子不再挂原生 title，避免延迟提示与浮层叠成两份。
  assert.doesNotMatch(source, /title=\{cellTitle\(cell\)\}/);

  // 文案与卡片一致；无采样写「无数据」，不写 0%。
  assert.match(source, /availabilitySegmentPercentText/);
  assert.match(source, /publicStatus\.server\.dayTitle/);
  assert.match(source, /publicStatus\.server\.dayNoSampleTitle/);
  assert.match(source, /publicStatus\.availability\.unknown/);

  // 日格回退保留原有文案 / sr 列表。
  assert.match(source, /publicStatus\.detail\.dayTitle/);
  assert.match(source, /publicStatus\.detail\.noSample/);
  assert.match(source, /<ul className="sr-only">/);

  // 390 空间不足时整条换行，但点阵本身是 grid（不会被拆成多行）。
  assert.match(source, /flex-wrap/);
  assert.match(source, /basis-\[200px\]/);
});

test("the detail page passes both bucket fields to AvailabilityDays", () => {
  const page = read("../pages/StatusDetail.tsx");
  assert.match(page, /buckets6h=\{server\.buckets_7d_6h\}/);
  assert.match(page, /buckets7d=\{server\.buckets_7d\}/);
});

test("both locales carry the 6-hour label and aria description", () => {
  const zh = read("../i18n/zh-CN.ts");
  const en = read("../i18n/en.ts");

  assert.match(zh, /last7Days6h: "近 7 天 · 每 6 小时"/);
  assert.match(en, /last7Days6h: "Last 7 days · every 6 hours"/);
  assert.match(zh, /segmentAvailabilityAria: "近 7 天可用率，每 6 小时一格"/);
  assert.match(
    en,
    /segmentAvailabilityAria: "7-day availability, one cell per 6 hours"/,
  );
  // 旧后端的日条标签与 aria 不能被删掉。
  assert.match(zh, /last7Days: "近 7 天"/);
  assert.match(en, /last7Days: "Last 7 days"/);
  assert.match(zh, /dayAvailabilityAria: "近 7 天可用率"/);
  assert.match(en, /dayAvailabilityAria: "7-day availability"/);
});

test("segment slots keep 28 cells even when the array is short or dirty", () => {
  const slots = segmentAvailabilitySlots([
    {
      day: "2026-12-07",
      start_ts: ts("2026-12-07", 18),
      online_ratio: 0.9,
      samples: 72,
    },
  ]);
  assert.equal(slots.length, 28);
  assert.equal(slots[0].range, null);
  assert.equal(slots[27].range, "12/07 18:00–24:00");
});
