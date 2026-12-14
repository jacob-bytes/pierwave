import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

test("subscription card uses the real content time and marks the link-time fallback", () => {
  const source = read("pages/me/Subscription.tsx");
  assert.match(source, /subscriptionContentUpdatedAt\(summary\)/);
  assert.match(source, /subscriptionLinkUpdatedAt\(summary\)/);
  assert.match(source, /data-source=\{contentUpdatedAt !== null \? "content" : "link"\}/);
  assert.match(source, /me\.subscription\.updatedAt/);
  assert.match(source, /me\.subscription\.linkUpdatedAt/);
  assert.ok(zh.me.subscription.linkUpdatedAt);
  assert.ok(en.me.subscription.linkUpdatedAt);
  // 旧「更新于」仍作为内容时间文案保留；链接时间单独说明。
  assert.match(zh.me.subscription.updatedAt, /更新于/);
  assert.match(en.me.subscription.updatedAt, /Updated/);
});
