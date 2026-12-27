/**
 * 第 5 轮：商店空态与续费提醒不再走进死路。
 *
 * - 商店未开放 / 无上架套餐时，空态给「联系管理员」出口（ContactAdminText）；
 * - 续费提醒 CTA 在有商品时去 /store；无商品 / 商店 404 时改为联系管理员；
 * - 读取商店摘要时按需启用（没有续费提醒不请求）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { packagePurchaseCta } from "./store.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("packagePurchaseCta picks contact when there is no listed package", () => {
  const listed = {
    id: "p1",
    name: "Starter",
    price_cents: 990,
    store_visible: true,
    store_sort: 1,
  };
  assert.equal(packagePurchaseCta([listed]), "store");
  assert.equal(packagePurchaseCta([]), "contact");
  assert.equal(packagePurchaseCta(null), "contact");
  assert.equal(packagePurchaseCta(undefined), "contact");
  // 显式未上架 / 价格无效的套餐不算可购买商品。
  assert.equal(
    packagePurchaseCta([{ ...listed, store_visible: false }]),
    "contact",
  );
  // 旧后端缺 store_visible 字段时按「未下架」处理，仍引导去商店。
  assert.equal(
    packagePurchaseCta([{ id: "p2", name: "Legacy", price_cents: 990 }]),
    "store",
  );
});

test("the store empty state offers a real contact-admin action", () => {
  const store = read("../pages/me/Store.tsx");
  assert.match(
    store,
    /description=\{\s*<ContactAdminText text=\{t\("me\.store\.empty\.desc"\)\} \/>\s*\}/,
  );
  assert.match(store, /import \{ ContactAdminText \} from "@\/components\/me\/ContactAdminLink"/);
  for (const [dict, name] of [
    [zh, "zh"],
    [en, "en"],
  ]) {
    assert.match(dict.me.store.empty.desc, /\{contact\}/, `${name} empty copy`);
  }
  assert.match(zh.me.store.empty.desc, /联系/);
  assert.match(en.me.store.empty.desc, /Contact/i);
});

test("the renewal notice switches its CTA to contact admin when the store has nothing", () => {
  const notice = read("../components/me/MeRenewalNotice.tsx");
  assert.match(notice, /storeCta\?: "store" \| "contact"/);
  assert.match(notice, /const \{ userId, storeCta = "store" \} = props/);
  assert.match(notice, /storeCta === "contact" \? \(/);
  assert.match(notice, /data-slot="me-renewal-contact"/);
  assert.match(notice, /<ContactAdminText text=\{t\("me\.renewal\.contactCta"\)\} \/>/);
  // 有商品时仍保持原来的商店链接（不回退已验收的 CTA）。
  assert.match(notice, /<Link to="\/store" data-renewal-cta="true">/);
  assert.match(notice, /t\("me\.renewal\.renewCta"\)/);
  // 样式允许长英文换行，不把提醒撑出横向滚动。
  assert.match(notice, /min-w-0 shrink text-start text-sm font-medium leading-5/);
});

test("Overview passes the store availability into the renewal notice", () => {
  const overview = read("../pages/me/Overview.tsx");
  assert.match(overview, /import \{ packagePurchaseCta \} from "@\/lib\/store"/);
  assert.match(overview, /import \{ renewalNotice \} from "@\/lib\/meRenewalNotice"/);
  assert.match(overview, /const renewalPreview = renewalNotice\(\{/);
  // 只有真的会显示提醒时才请求商店摘要。
  assert.match(overview, /const store = useMeStore\(\{ enabled: renewalPreview !== null \}\)/);
  assert.match(
    overview,
    /const renewalStoreCta =\s*store\.data !== undefined\s*\?\s*packagePurchaseCta\(store\.data\?\.packages\)\s*:\s*[\s\S]{0,120}?store\.isError\s*\?\s*"contact"\s*:\s*"store"/,
  );
  assert.match(overview, /storeCta=\{renewalStoreCta\}/);
});

test("renewal CTA treats a failing store query as unavailable (contact admin)", () => {
  const overview = read("../pages/me/Overview.tsx");
  // 有缓存数据时按商品判断；无数据且 isError 时联系管理员；仅加载中才暂留商店入口。
  assert.match(overview, /store\.data !== undefined\s*\?\s*packagePurchaseCta\(store\.data\?\.packages\)/);
  assert.match(overview, /store\.isError\s*\?\s*"contact"\s*:\s*"store"/);
});

test("the store-CTA copy exists in both languages", () => {
  assert.equal(typeof zh.me.renewal.contactCta, "string");
  assert.equal(typeof en.me.renewal.contactCta, "string");
  assert.match(zh.me.renewal.contactCta, /\{contact\}/);
  assert.match(en.me.renewal.contactCta, /\{contact\}/);
  // 现有商店 CTA 文案保持不变。
  assert.equal(zh.me.renewal.renewCta, "前往商店续费");
  assert.equal(en.me.renewal.renewCta, "Renew in store");
});
