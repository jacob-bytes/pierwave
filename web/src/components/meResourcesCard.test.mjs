import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const card = read("components/me/MeResourcesCard.tsx");
const overview = read("pages/me/Overview.tsx");

test("overview puts traffic and resources in one two-column row at lg", () => {
  const start = overview.indexOf('data-slot="me-overview-pair"');
  assert.ok(start > -1, "overview needs a me-overview-pair wrapper");
  const end = overview.indexOf("<LoginDevicesCard />", start);
  assert.ok(end > start, "login devices must stay below the pair");
  const pair = overview.slice(start, end);
  assert.match(pair, /grid items-stretch gap-4 lg:grid-cols-2/);
  assert.match(pair, /<TrafficCard traffic=\{traffic\} \/>/);
  assert.match(pair, /<MeResourcesCard \/>/);
  // 390 单列：lg 以下不设列数，两张卡按文档流堆叠。
  assert.equal(pair.includes("grid-cols-1"), false);
});

test("resource card fills the grid row and separates the three blocks", () => {
  assert.match(card, /data-slot="me-resources-card"/);
  assert.match(card, /className="h-full gap-4"/);
  assert.match(card, /flex flex-1 flex-col/);
  assert.match(card, /divide-y divide-border\/60/);
  assert.equal(
    (card.match(/data-resource="(nodes|forwards|templates)"/g) ?? []).length,
    3,
  );
});

test("resource card uses real data only: nodes, forwards, chain templates", () => {
  assert.match(card, /protocolCounts\(nodes\)/);
  assert.match(card, /resolveForwardServers\(/);
  assert.match(card, /useMyChainTemplates\(\)/);
  assert.match(card, /useMyForwards\(\)/);
  assert.match(
    card,
    /templateItems: ChainTemplate\[\] = templates\.data\?\.items \?\? \[\]/,
  );
  assert.match(card, /me\.resources\.quota/);
  // 用户端没有服务器在线状态：不造在线 / 离线，也不显示这类文案。
  assert.equal(/["']在线["']|["']离线["']/.test(card), false);
  assert.equal(/["']online["']|["']offline["']/i.test(card), false);
  assert.match(card, /me\.resources\.authorized/);
});

test("resource card keeps all three empty states", () => {
  assert.match(card, /me\.resources\.nodesEmpty/);
  assert.match(card, /me\.resources\.forwardsEmpty/);
  assert.match(card, /me\.resources\.templatesEmpty/);
});

test("every me.resources key used by the card exists in both dictionaries", () => {
  const used = new Set(
    [...card.matchAll(/"(me\.resources\.[A-Za-z]+)"/g)].map(
      (match) => match[1],
    ),
  );
  assert.ok(used.size >= 10, `only found ${used.size} resource keys`);
  for (const key of used) {
    assert.equal(typeof hasKey(zh, key), "string", `zh-CN missing ${key}`);
    assert.equal(typeof hasKey(en, key), "string", `en missing ${key}`);
  }
  for (const key of ["title", "nodes", "forwards", "templates", "quota"]) {
    assert.ok(used.has(`me.resources.${key}`), `card never uses ${key}`);
  }
});

test("resource strings are bilingual and non-empty", () => {
  for (const key of [
    "me.resources.title",
    "me.resources.nodes",
    "me.resources.nodesEmpty",
    "me.resources.forwards",
    "me.resources.forwardsEmpty",
    "me.resources.authorized",
    "me.resources.templates",
    "me.resources.templatesEmpty",
    "me.resources.quota",
    "me.resources.more",
    "me.resources.loadFailed",
  ]) {
    const zhText = hasKey(zh, key);
    const enText = hasKey(en, key);
    assert.ok(zhText && zhText.trim().length > 0, `zh-CN empty ${key}`);
    assert.ok(enText && enText.trim().length > 0, `en empty ${key}`);
  }
  // `+N` 是语言无关的符号，其余标题 / 空态必须真的翻译过。
  for (const key of [
    "me.resources.title",
    "me.resources.nodesEmpty",
    "me.resources.forwardsEmpty",
    "me.resources.templatesEmpty",
  ]) {
    assert.notEqual(hasKey(zh, key), hasKey(en, key), `${key} is not translated`);
  }
});
