/**
 * 用户列表服务端分页的源码级接线。
 *
 * 纯逻辑（limit/offset、total、旧后端降级）在 `lib/usersList.test.mjs`；
 * 这里锁住页面 / API / hook 的接线：每页 50、total 算页数、搜索重置、
 * 删除越界回退、旧后端无 total 不白屏、390 不横向溢出。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { USERS_PAGE_SIZE } from "../lib/usersList.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const users = read("pages/Users.tsx");
const api = read("lib/api.ts");
const queries = read("lib/queries.ts");
const pagination = read("components/common/ListPagination.tsx");
const servers = read("pages/Servers.tsx");

test("用户页每页 50，请求参数集中走 usersPageQuery", () => {
  assert.equal(USERS_PAGE_SIZE, 50);
  assert.match(api, /usersQueryParams\(q, \{/);
  assert.match(api, /limit: options\.limit \?\? USERS_LEGACY_FETCH_LIMIT/);
  assert.match(api, /offset: options\.offset \?\? 0/);
  assert.match(api, /request<UsersListResponse<UserView>>/);
  assert.match(queries, /useUsersPage\(q: string, page: number\)/);
  assert.match(queries, /usersPageQuery\(page, USERS_PAGE_SIZE\)/);
  assert.match(queries, /queryKeys\.usersPage\(q, page\)/);
});

test("页面用服务端当前页与 total 渲染，不再取 200 后客户端切页", () => {
  assert.match(users, /useUsersPage\(q, page\)/);
  assert.match(
    users,
    /resolveUsersPage\(users\.data, page, USERS_PAGE_SIZE\)/,
  );
  assert.match(users, /pageItems\.map\(renderRow\)/);
  assert.match(users, /pageItems\.map\(renderCard\)/);
  assert.doesNotMatch(users, /pageSlice\(/);
  assert.doesNotMatch(users, /users\.data \?\? \[\]/);
  assert.match(users, /pageInfo\.pages > 1/);
  assert.match(users, /t\("users\.pagination\.range"/);
  // 旧的「只取 200 / 仅显示前 200」整段消失。
  assert.doesNotMatch(users, /users-list-truncated/);
  assert.doesNotMatch(users, /isUserListTruncated/);
  assert.doesNotMatch(users, /USERS_PAGE_LIMIT/);
  assert.doesNotMatch(users, /users\.truncated/);
});

test("搜索变化回到第 1 页，数据变短时夹回最后一页", () => {
  assert.match(users, /if \(q !== trackedQ\) \{[\s\S]{0,160}setPage\(1\)/);
  assert.match(users, /if \(page !== pageInfo\.page\) setPage\(pageInfo\.page\)/);
});

test("删除 / 停用后刷新当前页；删空末页回退上一页", () => {
  // mutation 统一失效 ["users"] 前缀，当前页（含 usersPage 缓存）会重新请求。
  assert.match(queries, /useUpdateUser[\s\S]{0,600}invalidateQueries\(\{ queryKey: \["users"\] \}\)/);
  assert.match(queries, /useDeleteUser[\s\S]{0,600}invalidateQueries\(\{ queryKey: \["users"\] \}\)/);
  // 当前页唯一一行被删时直接回上一页，避免先请求越界页再闪空态。
  assert.match(users, /onDeleted=\{\(\) => \{/);
  assert.match(users, /page > 1 && pageItems\.length <= 1/);
  assert.match(users, /setPage\(page - 1\)/);
  assert.match(users, /onDeleted\?\.\(\)/);
});

test("旧后端无 total 时降级：重取 200 条并客户端切页", () => {
  assert.match(queries, /hasServerUserTotal\(result\)/);
  assert.match(
    queries,
    /limit: USERS_LEGACY_FETCH_LIMIT,\s*offset: 0/,
  );
  // 旧后端响应没有 total 时 resolveUsersPage 不抛错，按 items 切页。
  assert.match(read("lib/usersList.ts"), /hasServerUserTotal\(data\)/);
  assert.match(
    read("lib/usersList.ts"),
    /data\.items\.slice\(start, start \+ size\)/,
  );
});

test("390：页脚换行、卡片视图与表格视图共用同一页数据", () => {
  // 页脚在 390 变成上下两行，按钮组可换行，不撑破视口。
  assert.match(pagination, /flex flex-col gap-2 text-xs sm:flex-row/);
  assert.match(pagination, /flex flex-wrap items-center gap-1/);
  assert.match(pagination, /data-slot="list-pagination-summary"/);
  // 用户页：桌面表格 / 移动卡片都只吃 pageItems，页脚在 CardContent 内且
  // 没有固定宽度；移动端沿用独立卡片，不复用 1040px 的表格。
  assert.match(users, /useIsDesktop\(\)/);
  assert.match(users, /pageItems\.map\(renderCard\)/);
  assert.match(users, /data-slot="users-list-pagination"/);
  assert.match(users, /className="border-t border-border px-4 py-2\.5"/);
  assert.doesNotMatch(
    users,
    /data-slot="users-list-pagination"[\s\S]{0,200}w-\[/,
  );
});

test("分页文案中英成对，旧的截断提示已删除", () => {
  for (const dictionary of [zh, en]) {
    assert.equal(typeof dictionary.users.pagination.range, "string");
    assert.equal(typeof dictionary.users.pagination.aria, "string");
    assert.equal(dictionary.users.truncated, undefined);
  }
  assert.match(zh.users.pagination.range, /共 \{total\} 个/);
  assert.match(en.users.pagination.range, /of \{total\} users/);
});

test("翻页不显示上一页旧行，并滚回列表顶部", () => {
  // useUsersPage 保留 keepPreviousData 只为页脚不闪断；页面必须在
  // isPlaceholderData 时渲染骨架，旧页行不会短暂挂在新页码下面。
  const start = queries.indexOf("export function useUsersPage(");
  const end = queries.indexOf("\nexport function ", start + 1);
  const body = queries.slice(start, end === -1 ? queries.length : end);
  assert.match(body, /placeholderData: keepPreviousData/);
  assert.match(users, /const loadingPage = users\.isPending \|\| users\.isPlaceholderData/);
  assert.match(users, /aria-busy=\{loadingPage\}/);
  assert.match(users, /isDesktop && !loadingPage/);
  assert.match(users, /!loadingPage && !isDesktop/);
  assert.doesNotMatch(users, /users\.isPending && "hidden"/);

  // 用户页与服务器页的翻页都通过 changePage 设置 page，并在 effect 里
  // scrollIntoView 到列表顶部（不是停在上一页底部）。
  for (const [name, source] of [
    ["users", users],
    ["servers", servers],
  ]) {
    assert.match(source, /pendingPageScroll = useRef\(false\)/, `${name}: pending ref`);
    assert.match(source, /function changePage\(next: number\)/, `${name}: changePage`);
    assert.match(source, /pendingPageScroll\.current = true/, `${name}: mark pending`);
    assert.match(source, /listTopRef\.current\?\.scrollIntoView\(\{ block: "start" \}\)/, `${name}: scroll top`);
    assert.match(source, /onPageChange=\{changePage\}/, `${name}: wiring`);
  }
});
