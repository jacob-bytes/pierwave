import assert from "node:assert/strict";
import test from "node:test";
import {
  clampPage,
  DEFAULT_PAGE_SIZE,
  pageCount,
  paginationItems,
  pageSlice,
  PAGINATION_MAX_BUTTONS,
} from "./pagination.ts";

/**
 * 客户端列表分页的纯逻辑。
 *
 * 后台服务器 / 用户列表依赖这里的空列表、越界页与非法页大小兜底；
 * 页码窗口固定最多 7 个槽位，避免 260 行时页码按钮把页脚撑爆。
 */

function numbered(count) {
  return Array.from({ length: count }, (_, index) => index + 1);
}

test("pageCount always shows at least one page and normalizes dirty totals", () => {
  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(-10), 1);
  assert.equal(pageCount(Number.NaN), 1);
  assert.equal(pageCount(1), 1);
  assert.equal(pageCount(50), 1);
  assert.equal(pageCount(51), 2);
  assert.equal(pageCount(260), 6);
});

test("pageSize falls back to the default when invalid", () => {
  assert.equal(pageCount(260, 0), 6);
  assert.equal(pageCount(260, Number.NaN), 6);
  assert.equal(pageCount(260, -10), 6);
  assert.equal(pageCount(260, 40), 7);
  assert.equal(DEFAULT_PAGE_SIZE, 50);
});

test("clampPage keeps the page inside 1..pages", () => {
  assert.equal(clampPage(1, 260), 1);
  assert.equal(clampPage(3, 260), 3);
  assert.equal(clampPage(6, 260), 6);
  assert.equal(clampPage(99, 260), 6);
  assert.equal(clampPage(0, 260), 1);
  assert.equal(clampPage(-3, 260), 1);
  assert.equal(clampPage(2.5, 260), 1);
  assert.equal(clampPage(Number.NaN, 260), 1);
  assert.equal(clampPage(7, 0), 1);
});

test("pageSlice returns the visible rows and the 1-based range", () => {
  const items = numbered(260);

  const first = pageSlice(items, 1, 50);
  assert.equal(first.page, 1);
  assert.equal(first.pages, 6);
  assert.equal(first.total, 260);
  assert.equal(first.from, 1);
  assert.equal(first.to, 50);
  assert.equal(first.items.length, 50);
  assert.equal(first.items[0], 1);
  assert.equal(first.items.at(-1), 50);

  const last = pageSlice(items, 6, 50);
  assert.equal(last.page, 6);
  assert.equal(last.from, 251);
  assert.equal(last.to, 260);
  assert.equal(last.items.length, 10);
  assert.equal(last.items[0], 251);
  assert.equal(last.items.at(-1), 260);

  // 越界页先夹到最后一页再切，调用方不需要自己纠偏。
  const outOfRange = pageSlice(items, 99, 50);
  assert.equal(outOfRange.page, 6);
  assert.deepEqual(outOfRange.items, last.items);
});

test("pageSlice handles an empty list and a dirty page size", () => {
  assert.deepEqual(pageSlice([], 3, 50), {
    items: [],
    page: 1,
    pages: 1,
    total: 0,
    from: 0,
    to: 0,
  });
  const sliced = pageSlice(numbered(10), 1, 0);
  assert.equal(sliced.items.length, 10);
  assert.equal(sliced.from, 1);
  assert.equal(sliced.to, 10);
});

test("paginationItems shows every page when they fit in the window", () => {
  assert.deepEqual(paginationItems(1, 1), [1]);
  assert.deepEqual(paginationItems(3, 7), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(PAGINATION_MAX_BUTTONS, 7);
});

test("paginationItems keeps first/last and current page in a 7-slot window", () => {
  // 260 台 / 50 = 6 页：全部放得下，不再画省略号。
  assert.deepEqual(paginationItems(1, 6), [1, 2, 3, 4, 5, 6]);

  // 20 页：靠前、居中、靠后三种窗口都固定 7 个槽位。
  assert.deepEqual(paginationItems(1, 20), [1, 2, 3, 4, 5, "ellipsis", 20]);
  assert.deepEqual(paginationItems(3, 20), [1, 2, 3, 4, 5, "ellipsis", 20]);
  assert.deepEqual(paginationItems(10, 20), [
    1,
    "ellipsis",
    9,
    10,
    11,
    "ellipsis",
    20,
  ]);
  assert.deepEqual(paginationItems(19, 20), [
    1,
    "ellipsis",
    16,
    17,
    18,
    19,
    20,
  ]);
  assert.deepEqual(paginationItems(20, 20), [
    1,
    "ellipsis",
    16,
    17,
    18,
    19,
    20,
  ]);
});

test("paginationItems clamps a dirty page and total", () => {
  assert.deepEqual(paginationItems(99, 20), [
    1,
    "ellipsis",
    16,
    17,
    18,
    19,
    20,
  ]);
  assert.deepEqual(paginationItems(0, 20), [1, 2, 3, 4, 5, "ellipsis", 20]);
  assert.deepEqual(paginationItems(Number.NaN, 0), [1]);
});

test("paginationItems never repeats a page number or grows past the window", () => {
  for (let pages = 1; pages <= 40; pages += 1) {
    for (let page = 1; page <= pages; page += 1) {
      const items = paginationItems(page, pages);
      assert.ok(items.length <= PAGINATION_MAX_BUTTONS, `${page}/${pages}`);
      const numbers = items.filter((item) => item !== "ellipsis");
      assert.equal(new Set(numbers).size, numbers.length, `${page}/${pages}`);
      assert.ok(numbers.includes(page), `${page}/${pages}: current page`);
      assert.ok(numbers.includes(1), `${page}/${pages}: first page`);
      assert.ok(numbers.includes(pages), `${page}/${pages}: last page`);
    }
  }
});
