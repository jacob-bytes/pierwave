import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  availableNodeCount,
  hasUsableSubscription,
  subscriptionAvailability,
} from "./subscriptionAvailability.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const summary = ({
  status = "active",
  nodes = [{ id: "n1" }],
  nodesTotal = undefined,
} = {}) => ({
  usage: { status },
  nodes,
  ...(nodesTotal === undefined ? {} : { nodes_total: nodesTotal }),
});

test("only active packages with usable nodes are shown as a subscription", () => {
  assert.equal(subscriptionAvailability(summary()), "active");
  assert.equal(hasUsableSubscription(summary()), true);
  assert.equal(availableNodeCount(summary()), 1);
});

test("no package / expired / exhausted / disabled each have their own reason", () => {
  assert.equal(subscriptionAvailability(summary({ status: "none", nodes: [] })), "none");
  assert.equal(subscriptionAvailability(summary({ status: "expired", nodes: [] })), "expired");
  assert.equal(subscriptionAvailability(summary({ status: "exhausted", nodes: [] })), "exhausted");
  assert.equal(subscriptionAvailability(summary({ status: "disabled", nodes: [] })), "disabled");
  for (const status of ["none", "expired", "exhausted", "disabled"]) {
    const value = summary({ status, nodes: [{ id: "n1" }] });
    assert.equal(hasUsableSubscription(value), false, `${status} must not render links`);
  }
  // 未知状态也不当作可用，避免旧后端新枚举值泄漏坏链接。
  assert.equal(subscriptionAvailability(summary({ status: "mystery", nodes: [] })), "none");
});

test("active but empty nodes counts as unavailable (no-nodes)", () => {
  assert.equal(subscriptionAvailability(summary({ nodes: [] })), "no-nodes");
  assert.equal(hasUsableSubscription(summary({ nodes: [] })), false);
  assert.equal(subscriptionAvailability(summary({ nodes: [], nodesTotal: 0 })), "no-nodes");
});

test("paginated summaries use nodes_total so a non-empty first page is enough", () => {
  // 首屏一页 100 个：nodes 只有一个示例，总数 260；仍有可用节点。
  assert.equal(availableNodeCount(summary({ nodes: [{ id: "n1" }], nodesTotal: 260 })), 260);
  assert.equal(
    subscriptionAvailability(summary({ nodes: [{ id: "n1" }], nodesTotal: 260 })),
    "active",
  );
  // nodes 缺失但 nodes_total 表明有节点（分页 / 旧字段）也算可用。
  assert.equal(subscriptionAvailability(summary({ nodes: [], nodesTotal: 3 })), "active");
  // 脏数据：负数 / NaN / 非数字不抬高节点数。
  for (const nodesTotal of [-1, Number.NaN, Number.POSITIVE_INFINITY, "3", null]) {
    assert.equal(availableNodeCount(summary({ nodes: [], nodesTotal })), 0);
    assert.equal(subscriptionAvailability(summary({ nodes: [], nodesTotal })), "no-nodes");
  }
});

test("missing usage / malformed summary defaults to no package", () => {
  assert.equal(subscriptionAvailability({}), "none");
  assert.equal(subscriptionAvailability({ usage: null, nodes: [] }), "none");
  assert.equal(subscriptionAvailability({ usage: { status: null }, nodes: [] }), "none");
  assert.equal(hasUsableSubscription({}), false);
});

test("SubscriptionCard gates every link/copy/qr/import/reset path behind availability", () => {
  const source = read("pages/me/Subscription.tsx");
  assert.match(source, /const availability = subscriptionAvailability\(summary\);/);
  assert.match(source, /if \(availability !== "active"\) \{/);
  assert.match(source, /data-slot="me-subscription-unavailable"/);
  assert.match(source, /data-reason=\{availability\}/);
  // 空态先于 URL / 复制 / 二维码 / 导入 / 重置逻辑返回。
  const guard = source.indexOf('if (availability !== "active")');
  for (const marker of [
    "absoluteSubscriptionUrl(summary)",
    'data-slot="me-subscription-address"',
    'data-slot="me-subscription-copy"',
    'data-slot="me-subscription-qr"',
    'data-slot="me-subscription-import"',
    'data-slot="me-subscription-deeplink"',
    "onReset(",
  ]) {
    const at = source.indexOf(marker);
    assert.ok(at > guard, `${marker} must be inside the active-only branch`);
  }
  // 状态化空态：五种原因都有标题 + 说明（经 ContactAdminText 渲染联系入口）。
  for (const reason of ["none", "expired", "exhausted", "disabled", "noNodes"]) {
    assert.match(source, new RegExp(`me\\.subscription\\.unavailable\\.${reason}\\.title`));
    assert.match(source, new RegExp(`me\\.subscription\\.unavailable\\.${reason}\\.desc`));
  }
  assert.match(source, /<ContactAdminText text=\{t\(copy\.description\)\} \/>/);
});

test("unavailable copy exists in both locales and explains recovery", () => {
  // 直接复用词典模块，确保新增键中英成对且含义正确。
  for (const [name, dict] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    for (const reason of ["none", "expired", "exhausted", "disabled", "noNodes"]) {
      const title = dict.me.subscription.unavailable[reason].title;
      const desc = dict.me.subscription.unavailable[reason].desc;
      assert.equal(typeof title, "string", `${name} missing ${reason}.title`);
      assert.equal(typeof desc, "string", `${name} missing ${reason}.desc`);
      assert.match(desc, /\{contact\}/, `${name} ${reason}.desc needs contact token`);
    }
  }
  assert.match(zh.me.subscription.unavailable.expired.desc, /续费/);
  assert.match(zh.me.subscription.unavailable.exhausted.desc, /续费|重置/);
  assert.match(en.me.subscription.unavailable.expired.desc, /renew/i);
  assert.match(en.me.subscription.unavailable.exhausted.desc, /renewal|quota reset/i);
  assert.match(zh.me.subscription.unavailable.noNodes.desc, /节点/);
  assert.match(en.me.subscription.unavailable.noNodes.desc, /node/i);
});
