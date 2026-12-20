/**
 * 管理端取消 pending 订单：API / hook / UI / 文案的源码级契约。
 *
 * 状态机与审计语义由 `crates/master/src/routes/store.rs` 的
 * `admin_can_cancel_a_pending_order_with_member_semantics_and_audit` 覆盖。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const api = read("../lib/api.ts");
const queries = read("../lib/queries.ts");
const orders = read("../pages/Orders.tsx");

test("admin order cancel API reuses the member cancel endpoint shape", () => {
  assert.match(
    api,
    /cancelOrder: \(id: string\) =>[\s\S]{0,220}\/api\/v1\/orders\/\$\{encodeURIComponent\(id\)\}\/cancel/,
  );
  assert.match(api, /already_cancelled\?: boolean/);
  assert.match(queries, /export function useCancelOrder\(\)/);
  assert.match(queries, /api\.cancelOrder\(id\)/);
  assert.match(queries, /onSuccess: \(\) => invalidateOrderViews\(queryClient\)/);
});

test("pending admin orders show mark-paid and cancel, with confirmation copy", () => {
  assert.match(orders, /useCancelOrder\(\)/);
  assert.match(orders, /action: "mark-paid" \| "fulfill" \| "cancel"/);
  assert.match(orders, /onClick=\{\(\) => setConfirm\(\{ order, action: "cancel" \}\)\}/);
  assert.match(orders, /cancelOrder\.mutate\(order\.id/);
  assert.match(orders, /confirm\?\.action === "cancel"/);
  assert.match(orders, /t\("orders\.cancelTitle"\)/);
  assert.match(orders, /t\("orders\.cancelDesc"\)/);
});

test("paid admin orders can still be cancelled before fulfillment", () => {
  assert.match(
    orders,
    /if \(action === "fulfill"\) \{[\s\S]{0,700}setConfirm\(\{ order, action: "cancel" \}\)[\s\S]{0,200}t\("orders\.cancel"\)/,
  );
  assert.match(
    orders,
    /if \(action === "fulfill"\) \{[\s\S]{0,300}t\("orders\.fulfill"\)/,
  );
});

test("cancel copy is bilingual and includes the consequence", () => {
  for (const locale of [zh, en]) {
    for (const key of [
      "cancel",
      "cancelTitle",
      "cancelDesc",
      "cancelSuccess",
      "cancelError",
    ]) {
      assert.equal(typeof locale.orders[key], "string", key);
    }
  }
  assert.equal(zh.orders.cancel, "取消订单");
  assert.equal(en.orders.cancel, "Cancel order");
  assert.match(zh.orders.cancelDesc, /不可恢复/);
  assert.match(en.orders.cancelDesc, /final/i);
});
