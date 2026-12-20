import assert from "node:assert/strict";
import test from "node:test";
import {
  SUBSCRIPTION_CLIENTS,
  buildSubscriptionDeepLink,
  subscriptionDeepLinkKind,
} from "./subscriptionClients.ts";
import { SUBSCRIPTION_FORMATS } from "./subscriptionFormats.ts";

const URL_WITH_QUERY =
  "https://panel.example/api/v1/sub/abc?rule=tpl-1&target=singbox";

test("common clients map onto existing subscription formats only", () => {
  assert.deepEqual(
    SUBSCRIPTION_CLIENTS.map((client) => [client.id, client.format]),
    [
      ["clashVerge", "clash"],
      ["shadowrocket", "shadowrocket"],
      ["singbox", "singbox-full"],
      ["v2rayn", "v2ray"],
    ],
  );
  for (const client of SUBSCRIPTION_CLIENTS) {
    assert.equal(
      SUBSCRIPTION_FORMATS.includes(client.format),
      true,
      `${client.id} uses unknown format ${client.format}`,
    );
  }
});

test("deep link kinds cover exactly the formats with a known scheme", () => {
  assert.equal(subscriptionDeepLinkKind("clash"), "clash");
  assert.equal(subscriptionDeepLinkKind("mihomo"), "clash");
  assert.equal(subscriptionDeepLinkKind("singbox"), "singbox");
  assert.equal(subscriptionDeepLinkKind("singbox-full"), "singbox");
  assert.equal(subscriptionDeepLinkKind("shadowrocket"), "shadowrocket");
  for (const format of ["stash", "surge", "egern", "surfboard", "loon", "qx", "v2ray", "surge-full"]) {
    assert.equal(subscriptionDeepLinkKind(format), null, format);
  }
});

test("clash deep link percent-encodes the whole url", () => {
  assert.equal(
    buildSubscriptionDeepLink(URL_WITH_QUERY, "clash"),
    `clash://install-config?url=${encodeURIComponent(URL_WITH_QUERY)}`,
  );
  assert.equal(
    buildSubscriptionDeepLink(URL_WITH_QUERY, "mihomo"),
    `clash://install-config?url=${encodeURIComponent(URL_WITH_QUERY)}`,
  );
  // 编码后不能出现裸的 ? / & / =，否则客户端会把参数截断。
  const link = buildSubscriptionDeepLink(URL_WITH_QUERY, "clash");
  const encoded = link.slice("clash://install-config?url=".length);
  assert.equal(encoded.includes("?"), false);
  assert.equal(encoded.includes("&"), false);
  assert.equal(encoded.includes("="), false);
});

test("sing-box deep link percent-encodes the whole url", () => {
  assert.equal(
    buildSubscriptionDeepLink(URL_WITH_QUERY, "singbox"),
    `sing-box://import-remote-profile?url=${encodeURIComponent(URL_WITH_QUERY)}`,
  );
  assert.equal(
    buildSubscriptionDeepLink(URL_WITH_QUERY, "singbox-full"),
    `sing-box://import-remote-profile?url=${encodeURIComponent(URL_WITH_QUERY)}`,
  );
});

test("shadowrocket deep link embeds a standard base64 url", () => {
  const link = buildSubscriptionDeepLink(URL_WITH_QUERY, "shadowrocket");
  const encoded = link.slice("shadowrocket://add/sub://".length);
  assert.equal(link.startsWith("shadowrocket://add/sub://"), true);
  assert.equal(encoded, Buffer.from(URL_WITH_QUERY, "utf8").toString("base64"));
  assert.equal(
    Buffer.from(encoded, "base64").toString("utf8"),
    URL_WITH_QUERY,
  );
});

test("formats without a scheme and empty urls yield no deep link", () => {
  assert.equal(buildSubscriptionDeepLink(URL_WITH_QUERY, "v2ray"), null);
  assert.equal(buildSubscriptionDeepLink(URL_WITH_QUERY, "surge"), null);
  assert.equal(buildSubscriptionDeepLink("", "clash"), null);
  assert.equal(buildSubscriptionDeepLink("  ", "singbox"), null);
});

test("unicode urls survive the shadowrocket round trip", () => {
  const url = "https://panel.example/api/v1/sub/节点?target=shadowrocket";
  const link = buildSubscriptionDeepLink(url, "shadowrocket");
  const encoded = link.slice("shadowrocket://add/sub://".length);
  assert.equal(Buffer.from(encoded, "base64").toString("utf8"), url);
});
