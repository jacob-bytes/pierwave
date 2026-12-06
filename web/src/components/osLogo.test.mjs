import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function valueAt(dictionary, path) {
  return path
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dictionary);
}

test("OsLogo is a 14px, decorative, non-shrinking badge", () => {
  const logo = read("components/status/OsLogo.tsx");
  // 14px = size-3.5；文本 truncate 优先，角标不参与挤压。
  assert.match(logo, /size-3\.5/);
  assert.match(logo, /shrink-0/);
  assert.match(logo, /aria-hidden="true"/);
  assert.match(logo, /data-slot="server-os-logo"/);
  assert.match(logo, /data-os-brand=\{brand\.kind\}/);
  // 与文本基线对齐（自基线 + 1px 光学下沉）。
  assert.match(logo, /self-baseline/);
  assert.match(logo, /translate-y-0\.5/);
  // 未知 / 空走中性 TerminalIcon，不画假 logo。
  assert.match(logo, /TerminalIcon/);
  assert.match(logo, /brand\.kind === "unknown"/);
  // 品牌色只在 SVG 内部，不引用全局 CSS token。
  assert.doesNotMatch(logo, /var\(--/);
  assert.doesNotMatch(logo, /bg-\[#/);
});

test("every supported brand has its own SVG mark", () => {
  const logo = read("components/status/OsLogo.tsx");
  for (const kind of [
    "ubuntu",
    "debian",
    "alpine",
    "arch",
    "centos",
    "rocky",
    "alma",
    "fedora",
    "windows",
    "macos",
  ]) {
    assert.match(logo, new RegExp(`case "${kind}"`), kind);
  }
  // Ubuntu：橙色圆 + 三个白点；Debian：红色圆 + swirl；Alpine：三角形。
  assert.match(logo, /fill=\{color\}/);
  assert.match(logo, /stroke=\{color\}/);
  assert.match(logo, /<circle/);
  assert.match(logo, /<path/);
  assert.match(logo, /<rect/);
});

test("server card drops latency but detail keeps it", () => {
  const card = read("components/status/ServerCard.tsx");
  // 卡内不再有延迟变量 / 文案 / title。
  assert.doesNotMatch(card, /reportedLatency/);
  assert.doesNotMatch(card, /latency_ms/);
  assert.doesNotMatch(card, /latencyHint/);
  assert.doesNotMatch(card, /publicStatus\.server\.latency/);
  assert.doesNotMatch(card, /\bms\b/);
  // 副行只剩 OS 角标 + 发行版 · 虚拟化 · 架构，文本可截断。
  assert.match(card, /<OsLogo/);
  assert.match(card, /serverOsLine\(server\)/);
  assert.match(card, /serverSpecLine\(server\)/);
  assert.match(card, /data-slot="server-spec"/);
  assert.match(card, /data-slot="server-spec-text"/);
  assert.match(card, /min-w-0 truncate/);

  // 详情页的延迟保持不变。
  const detail = read("pages/StatusDetail.tsx");
  assert.match(detail, /reportedLatency\(server\.latency_ms\)/);
  assert.match(detail, /publicStatus\.detail\.latency/);
});

test("card latency copy is removed from both dictionaries", () => {
  for (const [locale, dictionary] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    const server = valueAt(dictionary, "publicStatus.server");
    assert.equal(server.latency, undefined, `${locale} server.latency`);
    assert.equal(server.latencyHint, undefined, `${locale} server.latencyHint`);
    // 详情页的延迟文案仍在。
    assert.equal(
      typeof valueAt(dictionary, "publicStatus.detail.latency"),
      "string",
      `${locale} detail.latency`,
    );
  }
});
