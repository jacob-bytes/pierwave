/**
 * 「我的订阅」更新时间：优先用订阅内容的真实更新时间；旧后端只有短码
 * 重置时间时退回并标明是链接时间，绝不能把链接重置时间当作配置更新时间。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  subscriptionContentUpdatedAt,
  subscriptionLinkUpdatedAt,
} from "./meSubscription.ts";

test("content_updated_at wins over the link reset time", () => {
  const summary = {
    subscription: { updated_at: 100, content_updated_at: 200 },
    nodes: [],
  };
  assert.equal(subscriptionContentUpdatedAt(summary), 200);
  assert.equal(subscriptionLinkUpdatedAt(summary), 100);
});

test("old backends fall back to the newest node updated_at", () => {
  const summary = {
    subscription: { updated_at: 100 },
    nodes: [
      { updated_at: 150 },
      { updated_at: null },
      { updated_at: 320 },
      { updated_at: Number.NaN },
    ],
  };
  assert.equal(subscriptionContentUpdatedAt(summary), 320);
  // 没有节点时间时不能编造内容时间。
  assert.equal(
    subscriptionContentUpdatedAt({
      subscription: { updated_at: 100 },
      nodes: [{ updated_at: null }],
    }),
    null,
  );
  assert.equal(subscriptionContentUpdatedAt({ subscription: { updated_at: 100 } }), null);
});

test("link timestamp tolerates missing or dirty values", () => {
  assert.equal(subscriptionLinkUpdatedAt({ subscription: { updated_at: 0 } }), null);
  assert.equal(subscriptionLinkUpdatedAt({ subscription: { updated_at: -1 } }), null);
  assert.equal(subscriptionLinkUpdatedAt({}), null);
});

