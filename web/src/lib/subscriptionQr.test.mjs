import assert from "node:assert/strict";
import test from "node:test";
import { subscriptionQrFilename } from "./subscriptionQr.ts";

test("qr filename carries the format and username", () => {
  assert.equal(
    subscriptionQrFilename("kenji", "clash"),
    "subscription-kenji-clash.png",
  );
  assert.equal(
    subscriptionQrFilename("kenji", "singbox-full"),
    "subscription-kenji-singbox-full.png",
  );
  assert.equal(
    subscriptionQrFilename("kenji", "shadowrocket"),
    "subscription-kenji-shadowrocket.png",
  );
});

test("qr filename strips path separators and unsafe characters", () => {
  assert.equal(
    subscriptionQrFilename("a/b c", "clash"),
    "subscription-a-b-c-clash.png",
  );
  assert.equal(
    subscriptionQrFilename("../etc/passwd", "mihomo"),
    "subscription-etc-passwd-mihomo.png",
  );
  // 中文用户名不会留下空文件名。
  assert.equal(
    subscriptionQrFilename("测试用户", "v2ray"),
    "subscription-v2ray.png",
  );
  assert.equal(subscriptionQrFilename("", "clash"), "subscription-clash.png");
  assert.equal(
    subscriptionQrFilename("   ", "clash"),
    "subscription-clash.png",
  );
});
