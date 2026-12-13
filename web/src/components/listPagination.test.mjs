/**
 * 三个长列表分页的源码级回归。
 *
 * 真实首屏行数 / DOM 节点数 / 加载更多 / 筛选重置由
 * `scripts/shots-list-pagination.mjs` 在浏览器里量；这里锁住页面接线：
 * 页大小、切片之后才渲染、筛选重置页码、页脚与选择语义都在。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { PUBLIC_STATUS_PAGE_SIZE } from "../lib/publicStatus.ts";
import { USERS_PAGE_SIZE } from "../lib/usersList.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const status = read("pages/Status.tsx");
const servers = read("pages/Servers.tsx");
const users = read("pages/Users.tsx");
const pagination = read("components/common/ListPagination.tsx");
const batchBar = read("components/servers/AgentBatchUpgradeBar.tsx");

test("public status defaults to 40 per page and resets on filter/search/group", () => {
  assert.equal(PUBLIC_STATUS_PAGE_SIZE, 40);
  assert.match(
    status,
    /useState\(PUBLIC_STATUS_PAGE_SIZE\)/,
    "首屏必须是 40 台，而不是全量",
  );
  assert.match(
    status,
    /const visibleServers = filtered\.slice\(0, visibleCount\)/,
  );
  // 两种版式都只拿到可见集合：卡片网格与列表表格共用同一个切片。
  assert.match(status, /<ServerTable servers=\{visibleServers\} \/>/);
  assert.match(status, /visibleServers\.map\(\(server\) =>/);
  // 工具栏三个入口与清除都走 resetPaging。
  assert.match(status, /onFilter=\{changeFilter\}/);
  assert.match(status, /onGroup=\{changeGroup\}/);
  assert.match(status, /onQuery=\{changeQuery\}/);
  assert.match(status, /const changeFilter[\s\S]{0,120}resetPaging\(\)/);
  assert.match(status, /const changeGroup[\s\S]{0,120}resetPaging\(\)/);
  assert.match(status, /const changeQuery[\s\S]{0,120}resetPaging\(\)/);
  assert.match(status, /const clear = \(\) => \{[\s\S]{0,200}resetPaging\(\)/);
  // 加载更多只加一页，并在底部显示已加载 / 总数。
  assert.match(status, /nextPublicStatusVisible\(current, filtered\.length\)/);
  assert.match(status, /data-slot="status-pagination"/);
  assert.match(status, /data-slot="status-load-more"/);
  assert.match(status, /data-slot="status-pagination-count"/);
  assert.match(status, /t\("publicStatus\.pagination\.loaded"/);
});

test("admin server list paginates at 50 in table and mobile cards", () => {
  assert.match(servers, /const SERVER_PAGE_SIZE = 50/);
  assert.match(servers, /pageSlice\(visibleItems, page, SERVER_PAGE_SIZE\)/);
  assert.match(servers, /pageItems\.map\(renderRow\)/);
  assert.match(servers, /pageItems\.map\(renderCard\)/);
  assert.doesNotMatch(servers, /visibleItems\.map\(renderRow\)/);
  assert.doesNotMatch(servers, /visibleItems\.map\(renderCard\)/);
  // 页脚：区间 / 总数 + 上一页 / 页码 / 下一页，桌面与 390 共用。
  assert.match(servers, /data-slot="server-list-pagination"/);
  assert.match(servers, /<ListPagination/);
  assert.match(servers, /t\("servers\.pagination\.range"/);
  // 筛选变化回到第一页（分组 / 地区 / 只看异常；含 URL 前进后退）。
  // 用 render 期间的 filterKey 对比，而不是 effect 二次渲染。
  assert.match(
    servers,
    /if \(filterKey !== trackedFilterKey\) \{[\s\S]{0,120}setPage\(1\)/,
  );
  // 数据变短时夹到最后一页，不显示空白页。
  assert.match(
    servers,
    /if \(filterKey === trackedFilterKey && page !== pageInfo\.page\) \{[\s\S]{0,80}setPage\(pageInfo\.page\)/,
  );
});

test("server batch selection is page-scoped and explicitly kept across pages", () => {
  assert.match(servers, /const pageEligibleIds = selectableServerIds\(pageItems\)/);
  assert.match(
    servers,
    /batchSelectionState\(selectedIds, pageEligibleIds\)/,
  );
  assert.match(
    servers,
    /togglePageSelection\(selectedIds, pageEligibleIds, checked\)/,
  );
  assert.match(batchBar, /data-slot="batch-selection-scope"/);
  assert.match(batchBar, /t\("servers\.batch\.crossPageHint"\)/);
  // 表头 tooltip 明确「只全选当前页」。
  assert.match(zh.servers.batch.selectAllAria, /当前页/);
  assert.match(en.servers.batch.selectAllAria, /this page/i);
  assert.match(zh.servers.batch.selectAllHint, /其它页.*保留/);
  assert.match(en.servers.batch.selectAllHint, /other pages stay selected/i);
  assert.match(zh.servers.batch.crossPageHint, /跨页保留/);
  assert.match(en.servers.batch.crossPageHint, /across pages/i);
});

test("users list paginates on the server at 50 rows per page", () => {
  assert.equal(USERS_PAGE_SIZE, 50);
  assert.match(users, /useUsersPage\(q, page\)/);
  assert.match(
    users,
    /resolveUsersPage\(users\.data, page, USERS_PAGE_SIZE\)/,
  );
  assert.match(users, /pageItems\.map\(renderRow\)/);
  assert.match(users, /pageItems\.map\(renderCard\)/);
  assert.doesNotMatch(users, /items\.map\(renderRow\)/);
  assert.doesNotMatch(users, /items\.map\(renderCard\)/);
  // 搜索变化回第一页；越界页在 render 期间夹到最后一页。
  assert.match(users, /if \(q !== trackedQ\) \{[\s\S]{0,120}setPage\(1\)/);
  assert.match(users, /if \(page !== pageInfo\.page\) setPage\(pageInfo\.page\)/);
  // 不再有 200 条截断提示，页脚由服务端 total 驱动。
  assert.doesNotMatch(users, /isUserListTruncated/);
  assert.doesNotMatch(users, /data-slot="users-list-truncated"/);
  assert.match(users, /data-slot="users-list-pagination"/);
  assert.match(users, /t\("users\.pagination\.range"/);
});

test("ListPagination renders text prev/next, page numbers and an ellipsis window", () => {
  assert.match(pagination, /data-slot="list-pagination"/);
  assert.match(pagination, /data-slot="list-page-prev"/);
  assert.match(pagination, /data-slot="list-page-next"/);
  assert.match(pagination, /data-slot="list-page-number"/);
  assert.match(pagination, /paginationItems\(page, pages\)/);
  assert.match(pagination, /aria-current=\{item === page \? "page" : undefined\}/);
  assert.match(pagination, /t\("common\.pagination\.prev"\)/);
  assert.match(pagination, /t\("common\.pagination\.next"\)/);
});

test("pagination copy exists in both locales", () => {
  for (const key of ["prev", "next", "pageAria", "currentPageAria"]) {
    assert.equal(typeof zh.common.pagination[key], "string", `zh ${key}`);
    assert.equal(typeof en.common.pagination[key], "string", `en ${key}`);
  }
  for (const key of ["aria", "loaded", "loadMore", "loadMoreAria", "allLoaded"]) {
    assert.equal(
      typeof zh.publicStatus.pagination[key],
      "string",
      `zh publicStatus.pagination.${key}`,
    );
    assert.equal(
      typeof en.publicStatus.pagination[key],
      "string",
      `en publicStatus.pagination.${key}`,
    );
  }
  for (const [dictionary, locale] of [
    [zh, "zh"],
    [en, "en"],
  ]) {
    assert.equal(typeof dictionary.servers.pagination.range, "string", locale);
    assert.equal(typeof dictionary.servers.pagination.aria, "string", locale);
    assert.equal(typeof dictionary.users.pagination.range, "string", locale);
    assert.equal(typeof dictionary.users.pagination.aria, "string", locale);
  }
});
