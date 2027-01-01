import assert from "node:assert/strict";
import test from "node:test";
import {
  isPublicIpLiteral,
  shouldWarnVlessPlain,
} from "./vlessPlainWarning.ts";

test("shouldWarnVlessPlain: VLESS / Trojan + security=none + 公网 IP 才警告", () => {
  const base = {
    protocol: "vless",
    security: "none",
    serverAddress: "203.0.113.10",
  };
  assert.equal(shouldWarnVlessPlain(base), true);
  assert.equal(shouldWarnVlessPlain({ ...base, security: "tls" }), false);
  assert.equal(shouldWarnVlessPlain({ ...base, security: "reality" }), false);
  assert.equal(shouldWarnVlessPlain({ ...base, protocol: "vmess" }), false);
  assert.equal(shouldWarnVlessPlain({ ...base, protocol: "trojan" }), true);
  assert.equal(shouldWarnVlessPlain({ ...base, protocol: "shadowsocks" }), false);
});

test("shouldWarnVlessPlain: 域名 / 回环 / 私网地址不警告", () => {
  const base = { protocol: "vless", security: "none" };
  for (const serverAddress of [
    "node.example.com",
    "sub.example.com.",
    "localhost",
    "127.0.0.1",
    "127.8.9.10",
    "10.0.0.5",
    "172.16.0.1",
    "192.168.1.1",
    "::1",
    "fc00::1",
    "fe80::1",
  ]) {
    assert.equal(
      shouldWarnVlessPlain({ ...base, serverAddress }),
      false,
      serverAddress,
    );
  }
});

test("isPublicIpLiteral: IPv4 公网 / 私网边界", () => {
  for (const value of [
    "1.2.3.4",
    "8.8.8.8",
    "1.1.1.1",
    " 203.0.113.10 ",
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.1",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.167.0.1",
    "192.169.0.1",
    "223.255.255.255",
  ]) {
    assert.equal(isPublicIpLiteral(value), true, value);
  }
  for (const value of [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "192.168.255.255",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
  ]) {
    assert.equal(isPublicIpLiteral(value), false, value);
  }
});

test("isPublicIpLiteral: IPv6 公网 / 私网 / 映射地址边界", () => {
  for (const value of [
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2a00:1450:4001:81b::200e",
    "[2606:4700:4700::1111]",
    " 2001:db8::1 ",
    "2001:0db8:0000:0000:0000:0000:0000:0001",
    "::ffff:8.8.8.8",
    "::ffff:203.0.113.10",
  ]) {
    assert.equal(isPublicIpLiteral(value), true, value);
  }
  for (const value of [
    "::",
    "::1",
    "0:0:0:0:0:0:0:0",
    "0:0:0:0:0:0:0:1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "febf::1",
    "ff02::1",
    "::ffff:192.168.1.1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
  ]) {
    assert.equal(isPublicIpLiteral(value), false, value);
  }
});

test("isPublicIpLiteral: 域名、空值与非法 IP 一律不警告", () => {
  for (const value of [
    "",
    "   ",
    null,
    undefined,
    "example.com",
    "node.example.com",
    "localhost",
    "1.2.3",
    "1.2.3.4.5",
    "256.1.1.1",
    "1.2.3.4:443",
    "1.2.3.4/24",
    "[1.2.3.4]",
    "[not-ipv6]",
    "2001:db8:::1",
    "2001:db8::gggg",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7::8",
    "1::2::3",
    ":::1",
    "http://1.2.3.4",
  ]) {
    assert.equal(isPublicIpLiteral(value), false, String(value));
  }
});
