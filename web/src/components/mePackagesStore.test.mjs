import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const PACKAGES = read("../pages/me/Packages.tsx");

test("packages page has a persistent visible store entry (also on mobile)", () => {
  // 390 底部导航没有商店入口：套餐页必须有常驻可见的 /store 链接。
  assert.match(PACKAGES, /data-slot="me-packages-store-entry"/);
  assert.match(PACKAGES, /<Link to="\/store">/);
  assert.match(PACKAGES, /t\("me\.packagesPage\.goStore"\)/);
  assert.match(PACKAGES, /<ShoppingBagIcon/);
  // 不能只在 <md 隐藏的标签 / 抽屉里；这个入口不带 max-md:hidden。
  const entryStart = PACKAGES.indexOf('data-slot="me-packages-store-entry"');
  const entryBlock = PACKAGES.slice(entryStart, entryStart + 500);
  assert.doesNotMatch(entryBlock, /max-md:hidden|sm:hidden|md:hidden/);
  assert.match(entryBlock, /justify-end/);
});

test("packages empty states branch on whether the store has listed packages", () => {
  assert.match(PACKAGES, /import \{ packagePurchaseCta \} from "@\/lib\/store"/);
  assert.match(PACKAGES, /const store = useMeStore\(\);/);
  assert.match(
    PACKAGES,
    /const storeCta = packagePurchaseCta\(store\.data\?\.packages\) === "store";/,
  );
  // 有商品 → 空态引导去商店，并给出明确按钮；无商品 → 联系管理员。
  assert.match(PACKAGES, /t\("me\.packagesPage\.emptyStoreDesc"\)/);
  assert.match(PACKAGES, /<ContactAdminText text=\{t\("me\.emptyPackagesDesc"\)\} \/>/);
  assert.match(
    PACKAGES,
    /const emptyAction = storeCta \? \([\s\S]{0,400}<Link to="\/store">[\s\S]{0,160}t\("me\.packagesPage\.goStore"\)/,
  );
  // 页面级空态与「当前生效套餐为空」都用同一分支，不只改一处。
  assert.ok(
    (PACKAGES.match(/description=\{emptyDescription\}/g) ?? []).length >= 2,
  );
  assert.ok((PACKAGES.match(/action=\{emptyAction\}/g) ?? []).length >= 2);
});

test("packages store-entry copy exists in both languages and is explicit", () => {
  for (const dict of [zh, en]) {
    assert.equal(typeof dict.me.packagesPage.goStore, "string");
    assert.equal(typeof dict.me.packagesPage.emptyStoreDesc, "string");
  }
  assert.equal(zh.me.packagesPage.goStore, "前往商店");
  assert.match(en.me.packagesPage.goStore, /store/i);
  assert.match(zh.me.packagesPage.emptyStoreDesc, /商店/);
  assert.match(en.me.packagesPage.emptyStoreDesc, /store/i);
  // 既有的联系管理员文案仍保留（无商品分支）。
  assert.equal(zh.me.emptyPackagesDesc, "请联系{contact}开通套餐。");
});
