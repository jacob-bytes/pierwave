import assert from "node:assert/strict";
import test from "node:test";
import {
  REGION_CHIP_LIMIT,
  regionChips,
  regionGroups,
} from "./statusRegions.ts";

const servers = () => [
  { country_code: "JP", online: true },
  { country_code: "jp", online: true },
  { country_code: " JP ", online: true },
  { country_code: "CN", online: true },
  { country_code: "CN", online: false },
  { country_code: "KR", online: false },
  { country_code: "KR", online: false },
  { country_code: null, online: true },
  { country_code: "  ", online: false },
  { country_code: "ZZ", online: true },
];

test("国家聚合：大小写 / 空白归一，三档状态由在线数推出", () => {
  const jp = regionGroups(servers()).find((group) => group.country === "JP");
  assert.deepEqual(jp, {
    country: "JP",
    total: 3,
    online: 3,
    offline: 0,
    status: "online",
  });

  const cn = regionGroups(servers()).find((group) => group.country === "CN");
  assert.equal(cn.status, "partial");
  assert.deepEqual(
    { total: cn.total, online: cn.online, offline: cn.offline },
    { total: 2, online: 1, offline: 1 },
  );

  const kr = regionGroups(servers()).find((group) => group.country === "KR");
  assert.equal(kr.status, "offline");
  assert.equal(kr.offline, 2);
});

test("没有国家代码 / 非法代码都归到未分组，状态固定中性", () => {
  const ungrouped = regionGroups(servers()).find(
    (group) => group.country === null,
  );
  assert.deepEqual(ungrouped, {
    country: null,
    total: 3,
    online: 2,
    offline: 1,
    status: "ungrouped",
  });
  // 未分组只有一个 chip，不按无效代码拆成多个。
  assert.equal(
    regionGroups(servers()).filter((group) => group.country === null).length,
    1,
  );
});

test("排序：节点数降序，同数按国家代码升序，未分组在并列时最后", () => {
  const groups = regionGroups([
    { country_code: "US", online: true },
    { country_code: "CN", online: true },
    { country_code: "CN", online: true },
    { country_code: "JP", online: true },
    { country_code: "JP", online: true },
    { country_code: "JP", online: true },
    { country_code: null, online: true },
    { country_code: null, online: true },
    { country_code: null, online: true },
    { country_code: null, online: true },
  ]);
  assert.deepEqual(
    groups.map((group) => [group.country, group.total]),
    [
      [null, 4],
      ["JP", 3],
      ["CN", 2],
      ["US", 1],
    ],
  );
  // 同一份数据重复执行结果稳定。
  assert.deepEqual(
    regionGroups([
      { country_code: "US", online: true },
      { country_code: "CN", online: true },
      { country_code: "CN", online: true },
      { country_code: "JP", online: true },
      { country_code: "JP", online: true },
      { country_code: "JP", online: true },
      { country_code: null, online: true },
      { country_code: null, online: true },
      { country_code: null, online: true },
      { country_code: null, online: true },
    ]),
    groups,
  );
});

test("默认最多 8 个 chip，超出部分用 overflow 计数", () => {
  const codes = [
    "US",
    "CN",
    "JP",
    "DE",
    "FR",
    "GB",
    "CA",
    "AU",
    "BR",
    "IN",
    "KR",
  ];
  const many = codes.map((country_code) => ({ country_code, online: true }));
  const result = regionChips(many);
  assert.equal(REGION_CHIP_LIMIT, 8);
  assert.equal(result.chips.length, 8);
  assert.equal(result.hidden.length, 3);
  assert.equal(result.overflow, 3);
  assert.equal(result.hiddenNodes, 3);
  // 前 8 个按国家代码升序，后 3 个才是 +N。
  assert.deepEqual(
    result.chips.map((chip) => chip.country),
    ["AU", "BR", "CA", "CN", "DE", "FR", "GB", "IN"],
  );
});

test("chips 不超过 8 个时 overflow 为 0；limit 可覆盖", () => {
  const three = [
    { country_code: "JP", online: true },
    { country_code: "CN", online: false },
    { country_code: null, online: true },
  ];
  const all = regionChips(three);
  assert.equal(all.chips.length, 3);
  assert.equal(all.overflow, 0);
  assert.equal(all.hiddenNodes, 0);

  const two = regionChips(three, 2);
  assert.equal(two.chips.length, 2);
  assert.equal(two.overflow, 1);
  assert.equal(two.hiddenNodes, 1);
  assert.deepEqual(two.hidden, [{ country: null, total: 1, online: 1, offline: 0, status: "ungrouped" }]);
});

test("空列表 / 非法 limit：不抛错，返回空 chips", () => {
  assert.deepEqual(regionGroups([]), []);
  assert.deepEqual(regionChips([]), {
    chips: [],
    hidden: [],
    overflow: 0,
    hiddenNodes: 0,
  });
  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = regionChips([{ country_code: "JP", online: true }], limit);
    assert.equal(result.chips.length, 0);
    assert.equal(result.overflow, 1);
  }
});

test("hiddenNodes 是剩余地区的节点总数，不是地区数", () => {
  const result = regionChips(
    [
      { country_code: "JP", online: true },
      { country_code: "JP", online: true },
      { country_code: "US", online: true },
      { country_code: "US", online: false },
      { country_code: "US", online: false },
    ],
    1,
  );
  assert.equal(result.overflow, 1);
  assert.equal(result.hiddenNodes, 2);
});
