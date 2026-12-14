import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 履约订单后的缓存失效（源码级契约，运行时由浏览器验收脚本复验）。
 *
 * 履约会给用户新增套餐实例；管理员用户列表 / 用户详情、以及用户自己的
 * `me` 查询（套餐、流量、节点）都必须重新取，不能继续显示旧套餐。
 */
function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const QUERIES = read("lib/queries.ts");
const FULFILL = QUERIES.slice(
  QUERIES.indexOf("export function useFulfillOrder"),
  QUERIES.indexOf("export function useCreateRedeemCodes"),
);

test("fulfill invalidates the admin user list and user detail queries", () => {
  assert.ok(FULFILL.length > 0, "必须找到 useFulfillOrder");
  assert.match(FULFILL, /invalidateOrderViews\(queryClient\)/);
  // `["users"]` 前缀命中用户列表历史分页缓存；`["user"]` 命中详情。
  assert.match(FULFILL, /invalidateQueries\(\{ queryKey: \["users"\] \}\)/);
  assert.match(FULFILL, /invalidateQueries\(\{ queryKey: \["user"\] \}\)/);
  // 用户自己的套餐 / 流量 / 节点都挂在 `["me", ...]` 下。
  assert.match(FULFILL, /invalidateQueries\(\{ queryKey: \["me"\] \}\)/);
  assert.match(FULFILL, /invalidateSubscriptionViews\(queryClient\)/);
});

test("mark-paid keeps its narrower invalidation (no plan change yet)", () => {
  const markPaid = QUERIES.slice(
    QUERIES.indexOf("export function useMarkOrderPaid"),
    QUERIES.indexOf("/** 开通套餐"),
  );
  assert.match(markPaid, /invalidateOrderViews\(queryClient\)/);
  assert.doesNotMatch(markPaid, /queryKey: \["users"\]/);
});
