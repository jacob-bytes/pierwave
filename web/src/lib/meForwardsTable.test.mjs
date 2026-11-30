import assert from "node:assert/strict";
import test from "node:test";
import {
  FORWARD_COLUMN_COUNT,
  FORWARD_COLUMNS,
  forwardCellClass,
  forwardHeadClass,
} from "./meForwardsTable.ts";

const REQUIRED = [
  ["entry", "me.forwards.columns.entry"],
  ["target", "me.forwards.columns.target"],
  ["protocol", "me.forwards.columns.protocol"],
  ["billing", "me.forwards.columns.billing"],
  ["enabled", "me.forwards.columns.enabled"],
];

test("forward table declares the five required columns in order", () => {
  assert.deepEqual(
    FORWARD_COLUMNS.slice(0, REQUIRED.length).map((column) => [
      column.key,
      column.labelKey,
    ]),
    REQUIRED,
  );
  // 删除按钮单独占一列，所以总列数比五列多一列。
  assert.equal(FORWARD_COLUMN_COUNT, REQUIRED.length + 1);
  assert.equal(
    new Set(FORWARD_COLUMNS.map((column) => column.key)).size,
    FORWARD_COLUMNS.length,
    "列 key 不重复",
  );
});

test("header and cells share one alignment source", () => {
  for (const column of FORWARD_COLUMNS) {
    const align = column.align;
    assert.ok(
      forwardHeadClass(column.key).includes(`text-${align}`),
      `${column.key} header align`,
    );
    assert.ok(
      forwardCellClass(column.key).includes(`text-${align}`),
      `${column.key} cell align`,
    );
  }
  // 开关列居中，操作列贴右：列与列之间不会因为内容宽度互相推挤。
  assert.match(forwardHeadClass("billing"), /text-center/);
  assert.match(forwardHeadClass("enabled"), /text-center/);
  assert.match(forwardHeadClass("actions"), /text-right/);
});

test("numeric columns use monospace tabular figures", () => {
  for (const key of ["entry", "target"]) {
    assert.match(forwardCellClass(key), /font-mono/);
    assert.match(forwardCellClass(key), /tabular-nums/);
    assert.match(forwardCellClass(key), /text-\[13px\]/);
  }
  // 协议 / 开关 / 操作不是数字列，不套等宽数字。
  for (const key of ["protocol", "billing", "enabled", "actions"]) {
    assert.doesNotMatch(forwardCellClass(key), /tabular-nums/);
  }
});
