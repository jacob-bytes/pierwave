/**
 * 管理端取消订单：pending 直接取消；paid 必须确认退款（可填备注），
 * 行 / 卡片展示已退款标记与备注。API / hook / UI / 文案的源码级契约。
 *
 * 状态机与审计语义由 `crates/master/src/routes/store.rs` 的后端测试覆盖。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { ApiError } from "../lib/apiError.ts";
import {
  isRefundConfirmationRequiredError,
  orderRefundNote,
  orderRefunded,
} from "../lib/store.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const api = read("../lib/api.ts");
const queries = read("../lib/queries.ts");
const orders = read("../pages/Orders.tsx");

test("admin cancel API carries refund_confirmed / refund_note in the JSON body", () => {
  assert.match(
    api,
    /cancelOrder: \([\s\S]{0,120}id: string,\s*input: \{ refund_confirmed\?: boolean; refund_note\?: string \} = \{\},/,
  );
  assert.match(api, /\/api\/v1\/orders\/\$\{encodeURIComponent\(id\)\}\/cancel/);
  assert.match(api, /body: JSON\.stringify\(input\)/);
  assert.match(api, /already_cancelled\?: boolean/);
  assert.match(api, /export interface CancelOrderInput/);
  assert.match(api, /refund_confirmed\?: boolean/);
  assert.match(api, /refund_note\?: string/);
  // 订单 JSON 类型补齐退款字段。
  assert.match(api, /refunded_at\?: number \| null/);
  assert.match(api, /refund_note\?: string \| null/);
  assert.match(queries, /export function useCancelOrder\(\)/);
  assert.match(queries, /useMutation<Order, Error, CancelOrderInput>/);
  assert.match(queries, /api\.cancelOrder\(id, \{/);
  assert.match(queries, /refund_confirmed/);
  assert.match(queries, /refund_note/);
  assert.match(queries, /onSuccess: \(\) => invalidateOrderViews\(queryClient\)/);
});

test("pending admin orders show mark-paid and cancel, with confirmation copy", () => {
  assert.match(orders, /useCancelOrder\(\)/);
  assert.match(orders, /action: "mark-paid" \| "fulfill" \| "cancel"/);
  assert.match(orders, /openConfirm\(order, "cancel"\)/);
  assert.match(orders, /cancelOrder\.mutate\(/);
  assert.match(orders, /confirm\?\.action === "cancel"/);
  assert.match(orders, /t\("orders\.cancelTitle"\)/);
  assert.match(orders, /t\("orders\.cancelDesc"\)/);
  // pending 取消不带退款确认字段。
  assert.match(orders, /const paid = order\.status === "paid";/);
  assert.match(orders, /\.\.\.\(paid \? \{ refund_confirmed: true \} : \{\}\)/);
});

test("paid admin orders can still be cancelled before fulfillment", () => {
  assert.match(
    orders,
    /if \(action === "fulfill"\) \{[\s\S]{0,700}openConfirm\(order, "cancel"\)[\s\S]{0,200}t\("orders\.cancel"\)/,
  );
  assert.match(
    orders,
    /if \(action === "fulfill"\) \{[\s\S]{0,300}t\("orders\.fulfill"\)/,
  );
});

test("paid cancel requires the offline-refund confirmation and accepts a note", () => {
  assert.match(orders, /const paidCancel =\s*confirm\?\.action === "cancel" && confirm\.order\.status === "paid";/);
  assert.match(orders, /const cancelBlocked = paidCancel && !refundConfirmed;/);
  assert.match(orders, /data-slot="order-refund-confirm"/);
  assert.match(orders, /data-slot="order-refund-confirmed"/);
  assert.match(orders, /<Checkbox/);
  assert.match(orders, /t\("orders\.refundConfirmLabel"\)/);
  assert.match(orders, /t\("orders\.refundNoteLabel"\)/);
  assert.match(orders, /t\("orders\.refundNotePlaceholder"\)/);
  assert.match(orders, /t\("orders\.cancelPaidTitle"\)/);
  assert.match(orders, /t\("orders\.cancelPaidDesc"\)/);
  assert.match(orders, /disabled=\{pending \|\| cancelBlocked\}/);
  // 提交时带 refund_confirmed:true 与可选 refund_note。
  assert.match(orders, /refund_confirmed: true/);
  assert.match(orders, /refund_note: note/);
  // 收到 409 order.refund_confirmation_required 时保留弹窗并重新要求勾选。
  assert.match(orders, /isRefundConfirmationRequiredError\(error\)/);
  assert.match(orders, /setRefundConfirmed\(false\)/);
});

test("refunded marker / note are shown in desktop rows and mobile cards", () => {
  assert.match(orders, /orderRefunded\(order\)/);
  assert.match(orders, /orderRefundNote\(order\)/);
  assert.match(orders, /data-slot="order-refunded"/);
  assert.match(orders, /data-slot="order-refund-note"/);
  assert.match(orders, /t\("orders\.refunded"\)/);
  assert.match(orders, /t\("orders\.refundNote"\)/);
  // 行内状态列、卡片徽章与字段都覆盖到。
  assert.ok((orders.match(/data-slot="order-refunded"/g) ?? []).length >= 2);
  assert.ok((orders.match(/data-slot="order-refund-note"/g) ?? []).length >= 2);
});

test("refund helpers treat only a positive refunded_at as refunded", () => {
  assert.equal(orderRefunded({ refunded_at: 1_800_000_000 }), true);
  assert.equal(orderRefunded({ refunded_at: 0 }), false);
  assert.equal(orderRefunded({ refunded_at: null }), false);
  assert.equal(orderRefunded({}), false);
  assert.equal(orderRefunded(null), false);
  assert.equal(orderRefundNote({ refund_note: "  微信退款  " }), "微信退款");
  assert.equal(orderRefundNote({ refund_note: "   " }), null);
  assert.equal(orderRefundNote({}), null);
});

test("refund confirmation error helper matches the backend code", () => {
  const error = new ApiError("请确认退款", 409, "order.refund_confirmation_required");
  assert.equal(isRefundConfirmationRequiredError(error), true);
  assert.equal(
    isRefundConfirmationRequiredError(new ApiError("x", 409, "order.status_conflict")),
    false,
  );
  assert.equal(isRefundConfirmationRequiredError(new Error("x")), false);
});

test("cancel / refund copy is bilingual and includes the consequence", () => {
  for (const locale of [zh, en]) {
    for (const key of [
      "cancel",
      "cancelTitle",
      "cancelDesc",
      "cancelPaidTitle",
      "cancelPaidDesc",
      "refundConfirmLabel",
      "refundNoteLabel",
      "refundNotePlaceholder",
      "refunded",
      "refundNote",
      "cancelSuccess",
      "cancelError",
    ]) {
      assert.equal(typeof locale.orders[key], "string", key);
    }
    assert.equal(
      typeof locale.errors["order.refund_confirmation_required"],
      "string",
    );
  }
  assert.equal(zh.orders.cancel, "取消订单");
  assert.equal(en.orders.cancel, "Cancel order");
  assert.match(zh.orders.cancelDesc, /不可恢复/);
  assert.match(en.orders.cancelDesc, /final/i);
  assert.match(zh.orders.cancelPaidDesc, /线下退款|无需退款/);
  assert.match(zh.orders.refundConfirmLabel, /已线下退款或无需退款/);
  assert.match(en.orders.refundConfirmLabel, /refunded offline|no refund is needed/i);
  assert.equal(zh.orders.refunded, "已退款");
  assert.equal(en.orders.refunded, "Refunded");
});
