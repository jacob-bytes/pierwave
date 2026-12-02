import assert from "node:assert/strict";
import test from "node:test";

import {
  MANUAL_TARGET_VALUE,
  isUsableNodePort,
  nodeTargetEndpoint,
  nodeTargetIsUsable,
  nodeTargetProblem,
  nodeTargetValue,
  nodeTargetValues,
} from "./meNodeTarget.ts";

const HK = {
  id: "n-hk",
  name: "Hong Kong 01",
  address: "hk.example.com",
  port: 443,
};
const DIRTY_ADDRESS = { id: "n-a", name: "Bad address", address: "  ", port: 443 };
const DIRTY_PORT = { id: "n-p", name: "Bad port", address: "jp.example.com", port: 0 };

test("nodeTargetEndpoint renders address:port and never fabricates one", () => {
  assert.equal(nodeTargetEndpoint(HK), "hk.example.com:443");
  assert.equal(nodeTargetEndpoint({ address: " 203.0.113.7 ", port: 8443 }), "203.0.113.7:8443");
  assert.equal(nodeTargetEndpoint(DIRTY_ADDRESS), "—");
  assert.equal(nodeTargetEndpoint(DIRTY_PORT), "—");
  assert.equal(nodeTargetEndpoint({ address: "hk.example.com", port: 70000 }), "—");
  assert.equal(nodeTargetEndpoint({ address: "hk.example.com", port: 1.5 }), "—");
  assert.equal(nodeTargetEndpoint({ address: "hk.example.com", port: null }), "—");
});

test("IPv6 endpoints get brackets so the port stays unambiguous", () => {
  assert.equal(nodeTargetEndpoint({ address: "2001:db8::1", port: 443 }), "[2001:db8::1]:443");
  assert.equal(nodeTargetEndpoint({ address: "[2001:db8::1]", port: 443 }), "[2001:db8::1]:443");
  // 回填 target_host 时仍用裸地址，不加方括号。
  assert.deepEqual(nodeTargetValues({ address: "2001:db8::1", port: 443 }), {
    host: "2001:db8::1",
    port: "443",
  });
});

test("port validity matches the backend u16 contract", () => {
  for (const port of [1, 443, 65535]) assert.equal(isUsableNodePort(port), true);
  for (const port of [0, -1, 65536, 443.5, NaN, "443", null, undefined]) {
    assert.equal(isUsableNodePort(port), false, String(port));
  }
});

test("nodeTargetProblem names the exact disabled reason", () => {
  assert.equal(nodeTargetProblem(HK), null);
  assert.equal(nodeTargetProblem(DIRTY_ADDRESS), "me.nodeTarget.addressMissing");
  assert.equal(nodeTargetProblem(DIRTY_PORT), "me.nodeTarget.portInvalid");
  // 地址优先：两个都坏时先提示地址缺失，用户能按顺序修。
  assert.equal(
    nodeTargetProblem({ address: "", port: 0 }),
    "me.nodeTarget.addressMissing",
  );
  assert.equal(nodeTargetIsUsable(HK), true);
  assert.equal(nodeTargetIsUsable(DIRTY_PORT), false);
});

test("nodeTargetValues trims the host and stringifies the port", () => {
  assert.deepEqual(
    nodeTargetValues({ address: " hk.example.com ", port: 443 }),
    { host: "hk.example.com", port: "443" },
  );
  assert.equal(nodeTargetValues(DIRTY_ADDRESS), null);
  assert.equal(nodeTargetValues(DIRTY_PORT), null);
});

test("nodeTargetValue derives the trigger from the hand-typed values", () => {
  const nodes = [HK, { id: "n-jp", name: "Tokyo 02", address: "jp.example.com", port: 8443 }];
  // 选中节点后 → 显示节点。
  assert.equal(nodeTargetValue(nodes, "hk.example.com", "443"), "n-hk");
  assert.equal(nodeTargetValue(nodes, " jp.example.com ", " 8443 "), "n-jp");
  // 用户手改地址 / 端口 → 不再匹配，回到「手动填写」。
  assert.equal(nodeTargetValue(nodes, "hk.example.com", "444"), MANUAL_TARGET_VALUE);
  assert.equal(nodeTargetValue(nodes, "hk.example.org", "443"), MANUAL_TARGET_VALUE);
  assert.equal(nodeTargetValue(nodes, "", ""), MANUAL_TARGET_VALUE);
  // 非法端口不匹配任何节点。
  assert.equal(nodeTargetValue(nodes, "hk.example.com", "0"), MANUAL_TARGET_VALUE);
  // 地址缺失 / 端口非法的节点永远不被反推命中。
  assert.equal(
    nodeTargetValue([{ ...DIRTY_PORT, address: "hk.example.com" }], "hk.example.com", "0"),
    MANUAL_TARGET_VALUE,
  );
});
