import assert from "node:assert/strict";
import test from "node:test";
import {
  hasServerUserTotal,
  replaceUserInList,
  resolveUsersPage,
  USERS_LEGACY_FETCH_LIMIT,
  USERS_PAGE_SIZE,
  usersPageQuery,
  usersQueryParams,
} from "./usersList.ts";

function users(count, start = 1) {
  return Array.from({ length: count }, (_, index) => ({
    id: `u-${start + index}`,
  }));
}

test("page size is 50 and the legacy fallback keeps the old 200 fetch limit", () => {
  assert.equal(USERS_PAGE_SIZE, 50);
  assert.equal(USERS_LEGACY_FETCH_LIMIT, 200);
  assert.equal(USERS_LEGACY_FETCH_LIMIT / USERS_PAGE_SIZE, 4);
});

test("usersPageQuery maps a 1-based page to limit/offset", () => {
  assert.deepEqual(usersPageQuery(1), { limit: 50, offset: 0 });
  assert.deepEqual(usersPageQuery(2), { limit: 50, offset: 50 });
  assert.deepEqual(usersPageQuery(5), { limit: 50, offset: 200 });
  // 非法页码 / 页大小回落到第 1 页 / 50，而不是发出 NaN.
  assert.deepEqual(usersPageQuery(0), { limit: 50, offset: 0 });
  assert.deepEqual(usersPageQuery(Number.NaN), { limit: 50, offset: 0 });
  assert.deepEqual(usersPageQuery(3, 40), { limit: 40, offset: 80 });
  assert.deepEqual(usersPageQuery(3, 0), { limit: 50, offset: 100 });
});

test("usersQueryParams always sends limit and offset, and trims q", () => {
  assert.equal(
    usersQueryParams("", usersPageQuery(1)).toString(),
    "limit=50&offset=0",
  );
  assert.equal(
    usersQueryParams("member-01", usersPageQuery(3)).toString(),
    "limit=50&offset=100&q=member-01",
  );
  assert.equal(
    usersQueryParams("  alice  ", usersPageQuery(2)).toString(),
    "limit=50&offset=50&q=alice",
  );
  // 与搜索框一致：只有空白的 q 不写进 URL。
  assert.equal(
    usersQueryParams("   ", usersPageQuery(1)).toString(),
    "limit=50&offset=0",
  );
  assert.equal(
    usersQueryParams("a&b", usersPageQuery(1)).get("q"),
    "a&b",
  );
});

test("a new server response uses total for pages and the current range", () => {
  const first = resolveUsersPage(
    { items: users(50), total: 260, limit: 50, offset: 0 },
    1,
  );
  assert.equal(first.legacy, false);
  assert.equal(first.total, 260);
  assert.equal(first.pages, 6);
  assert.equal(first.page, 1);
  assert.equal(first.from, 1);
  assert.equal(first.to, 50);
  assert.equal(first.items.length, 50);

  const last = resolveUsersPage(
    { items: users(10, 251), total: 260, limit: 50, offset: 250 },
    6,
  );
  assert.equal(last.page, 6);
  assert.equal(last.from, 251);
  assert.equal(last.to, 260);
  assert.equal(last.items.length, 10);
});

test("replaceUserInList patches the matching row and keeps pagination metadata", () => {
  const data = {
    items: [
      { id: "u-1", used_bytes: 100, quota_exceeded: true },
      { id: "u-2", used_bytes: 50, quota_exceeded: false },
    ],
    total: 2,
    limit: 50,
    offset: 0,
  };
  const updated = { id: "u-1", used_bytes: 0, quota_exceeded: false };
  const patched = replaceUserInList(data, updated);

  assert.notEqual(patched, data);
  assert.notEqual(patched.items, data.items);
  assert.deepEqual(patched.items[0], updated);
  // 其它行 / 分页字段原样保留，且不会修改原缓存对象。
  assert.deepEqual(patched.items[1], data.items[1]);
  assert.equal(patched.total, 2);
  assert.equal(patched.limit, 50);
  assert.equal(data.items[0].used_bytes, 100);

  // 不在当前页（id 对不上）时原样返回，交给 invalidate 重新取。
  assert.equal(replaceUserInList(data, { id: "u-9", used_bytes: 0 }), data);
  assert.equal(replaceUserInList(undefined, updated), undefined);
});

test("an out-of-range page falls back to the last page after a delete", () => {
  // 原来只有 51 个用户、停在第 2 页；删掉最后一个后 total=50，第 2 页越界。
  const stale = resolveUsersPage(
    { items: [], total: 50, limit: 50, offset: 50 },
    2,
  );
  assert.equal(stale.pages, 1);
  assert.equal(stale.page, 1);
  assert.equal(stale.total, 50);
  assert.deepEqual(stale.items, []);

  // 末页只剩一行时同理：total=100，第 3 页回退到第 2 页。
  const mid = resolveUsersPage(
    { items: [], total: 100, limit: 50, offset: 100 },
    3,
  );
  assert.equal(mid.pages, 2);
  assert.equal(mid.page, 2);
  assert.equal(mid.from, 51);
  assert.equal(mid.to, 100);
});

test("total=0 and a missing response render an empty, safe page", () => {
  const empty = resolveUsersPage({ items: [], total: 0 }, 1);
  assert.equal(empty.total, 0);
  assert.equal(empty.pages, 1);
  assert.equal(empty.page, 1);
  assert.equal(empty.from, 0);
  assert.equal(empty.to, 0);
  assert.deepEqual(empty.items, []);

  const loading = resolveUsersPage(undefined, 3);
  assert.equal(loading.total, 0);
  assert.equal(loading.page, 3, "加载中不能把用户点到的页码改回 1");
  assert.deepEqual(loading.items, []);
});

test("a legacy response without total falls back to client-side paging", () => {
  const items = users(200);
  const first = resolveUsersPage({ items }, 1);
  assert.equal(first.legacy, true);
  assert.equal(first.total, 200);
  assert.equal(first.pages, 4);
  assert.equal(first.page, 1);
  assert.equal(first.from, 1);
  assert.equal(first.to, 50);
  assert.equal(first.items.length, 50);

  const last = resolveUsersPage({ items }, 4);
  assert.equal(last.page, 4);
  assert.equal(last.from, 151);
  assert.equal(last.to, 200);
  assert.equal(last.items.length, 50);

  // 越界页在客户端同样夹到最后一页，不会白屏。
  const beyond = resolveUsersPage({ items }, 9);
  assert.equal(beyond.page, 4);
  assert.equal(beyond.items.length, 50);
});

test("legacy responses shorter than one page stay on page 1", () => {
  const page = resolveUsersPage({ items: users(10) }, 3);
  assert.equal(page.legacy, true);
  assert.equal(page.total, 10);
  assert.equal(page.pages, 1);
  assert.equal(page.page, 1);
  assert.equal(page.from, 1);
  assert.equal(page.to, 10);
});

test("hasServerUserTotal only accepts a finite non-negative number", () => {
  assert.equal(hasServerUserTotal({ items: [], total: 0 }), true);
  assert.equal(hasServerUserTotal({ items: [], total: 260 }), true);
  assert.equal(hasServerUserTotal({ items: [] }), false);
  assert.equal(hasServerUserTotal({ items: [], total: -1 }), false);
  assert.equal(hasServerUserTotal({ items: [], total: Number.NaN }), false);
  assert.equal(hasServerUserTotal({ items: [], total: "200" }), false);
  assert.equal(hasServerUserTotal(undefined), false);
  assert.equal(hasServerUserTotal(null), false);
});
