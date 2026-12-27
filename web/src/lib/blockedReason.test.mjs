import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import { setCurrentLocale } from "../i18n/locale.ts";
import { blockedReasonText } from "./blockedReason.ts";
import { errorCodeText } from "./errors.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function withLocale(locale, fn) {
  setCurrentLocale(locale);
  try {
    fn();
  } finally {
    setCurrentLocale("en");
  }
}

const BLOCKED_CODES = [
  "chain.groups_missing",
  "chain.group_empty",
  "chain.internal_address_missing",
  "chain.tunnel_requires_two_hops",
  "chain.tunnel_hop_limit",
  "chain.tunnel_single_member",
  "chain.tunnel_udp_requires_two_hops",
  "chain.tunnel_noise_udp_requires_upgrade",
  "chain.tunnel_transport_conflict",
  "chain.tunnel_multihop_requires_upgrade",
  "chain.tunnel_unavailable",
  "chain.nftables_unavailable",
];

test("every chain blocked code has zh-CN and en error copy", () => {
  for (const code of BLOCKED_CODES) {
    assert.equal(typeof zh.errors[code], "string", `zh missing ${code}`);
    assert.equal(typeof en.errors[code], "string", `en missing ${code}`);
    assert.ok(zh.errors[code].trim(), `zh empty ${code}`);
    assert.ok(en.errors[code].trim(), `en empty ${code}`);
  }
  assert.match(zh.errors["chain.internal_address_missing"], /内网地址/);
  assert.match(en.errors["chain.internal_address_missing"], /internal address/i);
});

test("errorCodeText translates no-argument codes and refuses placeholder templates", () => {
  withLocale("en", () => {
    assert.equal(errorCodeText("chain.groups_missing"), en.errors["chain.groups_missing"]);
    // 含 {server} 的模板没有 params：不能原样渲染占位符。
    assert.equal(errorCodeText("chain.internal_address_missing"), undefined);
    assert.equal(errorCodeText("not.a.real.code"), undefined);
    assert.equal(errorCodeText(""), undefined);
    assert.equal(errorCodeText(null), undefined);
  });
  withLocale("zh-CN", () => {
    assert.equal(
      errorCodeText("chain.groups_missing"),
      zh.errors["chain.groups_missing"],
    );
  });
});

test("blockedReasonText prefers the translated errors entry over the raw reason", () => {
  const item = {
    blocked_code: "chain.groups_missing",
    blocked_reason: "链已启用但没有任何成员组，整条链未下发",
  };
  withLocale("en", () => {
    const text = blockedReasonText(item);
    assert.equal(text, en.errors["chain.groups_missing"]);
    assert.match(text, /enabled/i);
    // 英文界面不能直接露出中文兜底。
    assert.doesNotMatch(text, /链已启用/);
  });
  withLocale("zh-CN", () => {
    assert.equal(blockedReasonText(item), zh.errors["chain.groups_missing"]);
  });
});

test("blockedReasonText falls back to the raw reason when translation is unavailable", () => {
  withLocale("en", () => {
    // 模板含占位符：回落原始 reason，但不泄漏未替换的 {server}。
    const placeholder = blockedReasonText({
      blocked_code: "chain.internal_address_missing",
      blocked_reason: "服务器「HK-1」还没有填写内网地址，无法使用内网地址转发",
    });
    assert.equal(
      placeholder,
      "服务器「HK-1」还没有填写内网地址，无法使用内网地址转发",
    );
    assert.doesNotMatch(placeholder, /\{server\}/);
    // 未知 code / 空 code 回落到 reason。
    assert.equal(
      blockedReasonText({ blocked_code: "future.code", blocked_reason: " 原因 " }),
      "原因",
    );
    assert.equal(blockedReasonText({ blocked_code: null, blocked_reason: "原因" }), "原因");
    // 两者都没有 → null，不渲染空警示。
    assert.equal(blockedReasonText({}), null);
    assert.equal(blockedReasonText({ blocked_code: "  ", blocked_reason: "  " }), null);
    assert.equal(blockedReasonText(null), null);
  });
});

test("forwards and chains render blocked warnings through the shared helper", () => {
  const api = read("./api.ts");
  assert.match(api, /export interface MeForward \{[\s\S]*?blocked_code\?: string \| null;/);
  assert.match(api, /export interface MeForward \{[\s\S]*?blocked_reason\?: string \| null;/);

  const chains = read("../components/me/MyChainsCard.tsx");
  assert.match(chains, /import \{ blockedReasonText \} from "@\/lib\/blockedReason"/);
  assert.match(chains, /const blocked = blockedReasonText\(chain\)/);
  assert.match(chains, /data-slot="me-chain-blocked"/);
  assert.match(chains, /t\("me\.chains\.blocked"\)/);
  // 不再直接渲染可能仅中文的 blocked_reason。
  assert.doesNotMatch(chains, /chain\.blocked_reason/);

  const forwards = read("../components/me/MyForwardsCard.tsx");
  assert.match(forwards, /import \{ blockedReasonText \} from "@\/lib\/blockedReason"/);
  assert.match(forwards, /function ForwardBlockedNotice/);
  assert.match(forwards, /data-slot="me-forward-blocked"/);
  assert.match(forwards, /t\("me\.forwards\.blocked"\)/);
  // 桌面行与移动卡片共用同一个警示组件。
  assert.ok((forwards.match(/<ForwardBlockedNotice forward=\{forward\} \/>/g) ?? []).length >= 2);
  assert.doesNotMatch(forwards, /forward\.blocked_reason/);
});

test("member blocked copy exists in both languages", () => {
  for (const dict of [zh, en]) {
    assert.equal(typeof dict.me.chains.blocked, "string");
    assert.equal(typeof dict.me.forwards.blocked, "string");
  }
  assert.equal(zh.me.chains.blocked, "链路被阻断");
  assert.equal(zh.me.forwards.blocked, "转发被阻断");
  assert.match(en.me.chains.blocked, /blocked/i);
  assert.match(en.me.forwards.blocked, /blocked/i);
});
