import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  availabilityPercentText,
  availabilityTone,
  weekAvailability,
  weekAvailabilitySlots,
} from "../lib/publicStatus.ts";

/**
 * 服务器卡底部点阵的语义守卫。
 *
 * 卡片右侧写的是 `uptime_7d`、标签是「7 天可用率」，点阵必须同样来自
 * `buckets_7d`（7 个日桶），而不是 `buckets_24h`。24 小时全蓝 + 7 天
 * 98.13% 曾经被误读成「全蓝就应该 100%」。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("weekAvailabilitySlots always yields seven slots, gray when the field is missing", () => {
  // 旧后端不返回 buckets_7d：卡片仍然要画 7 个灰格，不能塌成 24 格或整条消失。
  for (const missing of [undefined, null, []]) {
    const slots = weekAvailabilitySlots(missing);
    assert.equal(slots.length, 7);
    for (const slot of slots) {
      assert.equal(slot.day, null);
      assert.equal(slot.ratio, null);
      assert.equal(availabilityTone(slot.ratio), "unknown");
    }
  }

  const days = weekAvailabilitySlots([
    { day: "2026-12-01", online_ratio: 0.9813, samples: 288 },
    null,
    { day: "2026-12-03", online_ratio: 0.94, samples: 288 },
    { day: "2026-12-04", online_ratio: 0.89, samples: 288 },
    { day: "2026-12-05", online_ratio: 1, samples: 288 },
    { day: "2026-12-06", online_ratio: 0.96, samples: 288 },
    { day: "2026-12-07", online_ratio: 0.99, samples: 288 },
  ]);
  assert.equal(days.length, 7);
  assert.deepEqual(days, weekAvailability([
    { day: "2026-12-01", online_ratio: 0.9813, samples: 288 },
    null,
    { day: "2026-12-03", online_ratio: 0.94, samples: 288 },
    { day: "2026-12-04", online_ratio: 0.89, samples: 288 },
    { day: "2026-12-05", online_ratio: 1, samples: 288 },
    { day: "2026-12-06", online_ratio: 0.96, samples: 288 },
    { day: "2026-12-07", online_ratio: 0.99, samples: 288 },
  ]));
  // 98.13 / 94 / 89 三档必须落在同一套色阶上。
  assert.equal(availabilityPercentText(days[0].ratio), "98.13");
  assert.equal(availabilityTone(days[0].ratio), "ok");
  assert.equal(availabilityTone(days[2].ratio), "warn");
  assert.equal(availabilityTone(days[3].ratio), "down");
  assert.equal(availabilityTone(days[1].ratio), "unknown");
});

test("the card strip renders seven day buckets from buckets_7d and hides cells from AT", () => {
  const source = read("./status/Availability.tsx");
  assert.match(source, /server\.buckets_7d/);
  assert.doesNotMatch(source, /server\.buckets_24h/);
  // 7 格等宽，不能又退回 24 列。
  assert.match(source, /grid-cols-\[repeat\(7,minmax\(0,1fr\)\)\]/);
  assert.match(source, /data-slot="availability-strip"/);
  assert.match(source, /data-source="buckets_7d"/);
  assert.match(source, /data-slot="availability-day"/);
  // 每个日桶对读屏隐藏；整组用一条 7 天可用率的 aria-label 说明。
  assert.match(source, /aria-hidden="true"/);
  assert.match(source, /publicStatus\.server\.availabilityAria/);
  // 标题由日期 + 当日百分比组成；没有采样写作「无数据」。
  assert.match(source, /publicStatus\.server\.dayTitle/);
  assert.match(source, /publicStatus\.server\.dayNoSampleTitle/);
  // 灰色格仍走 availabilityTone 的 unknown 色，不另造一套颜色。
  assert.match(source, /const tone = availabilityTone\(day\.ratio\)/);
  assert.match(source, /AVAILABILITY_BAR_CLASS\[tone\]/);
});

test("ServerCard keeps uptime_7d on the right and the strip on the left", () => {
  const card = read("./status/ServerCard.tsx");
  assert.match(card, /<AvailabilityStrip server=\{server\} \/>/);
  assert.match(card, /<AvailabilityValue ratio=\{server\.uptime_7d\} \/>/);
  assert.match(card, /publicStatus\.server\.availability7d/);
});

test("both locales describe the strip as seven-day availability", () => {
  const zh = read("../i18n/zh-CN.ts");
  const en = read("../i18n/en.ts");
  assert.match(zh, /availabilityAria: "\{name\} 的 7 天可用率"/);
  assert.match(en, /availabilityAria: "7-day availability for \{name\}"/);
  for (const source of [zh, en]) {
    assert.match(source, /dayTitle: "[^"]*\{day\}[^"]*\{percent\}%[^"]*"/);
    assert.match(source, /dayNoSampleTitle: "[^"]*\{day\}[^"]*"/);
  }
});
