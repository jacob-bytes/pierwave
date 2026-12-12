import assert from "node:assert/strict";
import test from "node:test";
import { isUserListTruncated, USERS_PAGE_LIMIT } from "./usersList.ts";

/**
 * 用户列表 200 截断的显式判定。
 *
 * 后端没有分页也没有 total，只能按「返回条数达到请求上限」判断可能截断；
 * 少于 200 条时一定完整，不能误报。
 */
test("USERS_PAGE_LIMIT is 200 and exactly-at-limit counts as possibly truncated", () => {
  assert.equal(USERS_PAGE_LIMIT, 200);
  assert.equal(isUserListTruncated([]), false);
  assert.equal(isUserListTruncated(Array.from({ length: 199 })), false);
  assert.equal(isUserListTruncated(Array.from({ length: 200 })), true);
  assert.equal(isUserListTruncated(Array.from({ length: 201 })), true);
});

test("a custom limit and invalid limits keep the helper predictable", () => {
  assert.equal(isUserListTruncated(Array.from({ length: 50 }), 50), true);
  assert.equal(isUserListTruncated(Array.from({ length: 49 }), 50), false);
  assert.equal(isUserListTruncated(Array.from({ length: 10 }), 0), false);
  assert.equal(isUserListTruncated(Array.from({ length: 10 }), Number.NaN), false);
});
