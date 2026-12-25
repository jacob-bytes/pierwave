import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const queries = read("lib/queries.ts");
const usersPage = read("pages/Users.tsx");

function hookBlock(name) {
  const start = queries.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const next = queries.indexOf("\nexport function ", start + 1);
  return queries.slice(start, next === -1 ? undefined : next);
}

test("reset account usage invalidates the opened user's packages and user list", () => {
  const block = hookBlock("useResetAccountUsage");
  // onSuccess 必须拿到 mutation 的入参 id，才能精确失效该用户的套餐缓存。
  assert.match(block, /onSuccess: \(updated, id\) => \{/);
  assert.match(
    block,
    /queryClient\.invalidateQueries\(\{\s*queryKey: queryKeys\.userPackages\(id\),\s*\}\)/,
  );
  assert.match(block, /invalidateQueries\(\{ queryKey: \["users"\] \}\)/);
  assert.match(block, /invalidateSubscriptionViews\(queryClient\)/);
  // 先补丁用户列表缓存（让已打开的抽屉立刻拿到新 quota_exceeded），再失效。
  assert.match(block, /replaceUserInList\(current, updated\)/);
  assert.match(block, /setQueriesData<UsersListResponse<UserView>>/);
  // 缓存键形状与套餐抽屉的查询一致；否则 invalidation 不会命中。
  assert.match(
    queries,
    /userPackages: \(userId: string\) => \["user", userId, "packages"\] as const/,
  );
  assert.match(queries, /queryKey: queryKeys\.userPackages\(userId\)/);
});

test("the users page passes a live user row to the packages sheet", () => {
  // 抽屉的 user 来自点击时的 state 快照；只刷新列表不会改它。页面必须按 id
  // 从当前页最新数据派生，重置后红条 / 重置按钮才会立即更新。
  assert.match(usersPage, /const livePackagesUser =/);
  assert.match(
    usersPage,
    /pageItems\.find\(\(item\) => item\.id === packagesUser\.id\)/,
  );
  assert.match(usersPage, /\{livePackagesUser \? \(/);
  assert.match(usersPage, /user=\{livePackagesUser\}/);
  // 原 state 只作为关闭抽屉的回调，不再直接驱动抽屉内容。
  assert.doesNotMatch(usersPage, /\{packagesUser \? \(/);
  assert.doesNotMatch(usersPage, /user=\{packagesUser\}/);
});

test("reset only invalidates the affected user's package cache, not all user caches", () => {
  const block = hookBlock("useResetAccountUsage");
  // 精确失效该用户的套餐缓存；不应整个 ["user"] 前缀一把清掉会话等缓存。
  assert.match(
    block,
    /queryKey: queryKeys\.userPackages\(id\)/,
  );
  assert.doesNotMatch(block, /queryKey: \["user"\]/);
  assert.doesNotMatch(block, /queryKey: queryKeys\.userSessions\(/);
});
