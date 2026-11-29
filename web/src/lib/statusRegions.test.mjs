import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTINENT_CHIP_LIMIT,
  REGION_DETAIL_LIMIT,
  continentChips,
  continentFocusTarget,
  continentGroups,
  regionCountryDetails,
} from "./statusRegions.ts";
import { globeCountryCentroid } from "./globeProjection.ts";

const servers = () => [
  { country_code: "JP", online: true },
  { country_code: "jp", online: true },
  { country_code: " JP ", online: true },
  { country_code: "CN", online: true },
  { country_code: "CN", online: false },
  { country_code: "US", online: true },
  { country_code: "US", online: false },
  { country_code: "DE", online: true },
  { country_code: "DE", online: true },
  { country_code: "BR", online: false },
  { country_code: "ZA", online: true },
  { country_code: "AU", online: true },
  { country_code: "AQ", online: true },
  { country_code: null, online: true },
  { country_code: "  ", online: false },
  { country_code: "ZZ", online: true },
];

const byContinent = (groups, continent) =>
  groups.find((group) => group.continent === continent);

test("大洲聚合：常见国家按大洲归组，三档状态由在线数推出", () => {
  const groups = continentGroups(servers());

  const asia = byContinent(groups, "AS");
  assert.deepEqual(
    {
      total: asia.total,
      online: asia.online,
      offline: asia.offline,
      status: asia.status,
    },
    { total: 5, online: 4, offline: 1, status: "partial" },
  );
  // 大洲内部按节点数降序；JP 3 台排第一。
  assert.deepEqual(
    asia.countries.map((country) => [country.country, country.total]),
    [
      ["JP", 3],
      ["CN", 2],
    ],
  );

  assert.equal(byContinent(groups, "EU").status, "online");
  assert.equal(byContinent(groups, "SA").status, "offline");
  assert.equal(byContinent(groups, "NA").status, "partial");
  assert.equal(byContinent(groups, "AF").status, "online");
  assert.equal(byContinent(groups, "OC").status, "online");
  assert.equal(byContinent(groups, "AN").status, "online");
});

test("没有 / 非法国家代码归到「其他」，且只算一个大洲", () => {
  const groups = continentGroups(servers());
  const other = byContinent(groups, "OTHER");
  assert.deepEqual(
    {
      total: other.total,
      online: other.online,
      offline: other.offline,
      status: other.status,
    },
    { total: 3, online: 2, offline: 1, status: "partial" },
  );
  // 所有无代码 / 非法代码合并成一个「未分组」明细，不拆成多条。
  assert.deepEqual(
    other.countries.map((country) => [country.country, country.total]),
    [[null, 3]],
  );
  assert.equal(
    groups.filter((group) => group.continent === "OTHER").length,
    1,
  );
});

test("排序：节点数降序 → 固定大洲顺序，OTHER 最后", () => {
  const groups = continentGroups(servers());
  assert.deepEqual(
    groups.map((group) => [group.continent, group.total]),
    [
      ["AS", 5],
      ["OTHER", 3],
      ["EU", 2],
      ["NA", 2],
      ["SA", 1],
      ["AF", 1],
      ["OC", 1],
      ["AN", 1],
    ],
  );
  // 同一份数据重复执行结果稳定。
  assert.deepEqual(continentGroups(servers()), groups);
});

test("默认最多 6 枚 chip，超出部分用 overflow 计数", () => {
  const result = continentChips(servers());
  assert.equal(CONTINENT_CHIP_LIMIT, 6);
  assert.equal(result.chips.length, 6);
  assert.deepEqual(
    result.chips.map((chip) => chip.continent),
    ["AS", "OTHER", "EU", "NA", "SA", "AF"],
  );
  assert.deepEqual(
    result.hidden.map((chip) => chip.continent),
    ["OC", "AN"],
  );
  assert.equal(result.overflow, 2);
  assert.equal(result.hiddenNodes, 2);
});

test("只有一个大洲时仍然返回一枚 chip", () => {
  const result = continentChips([
    { country_code: "JP", online: true },
    { country_code: "KR", online: false },
  ]);
  assert.equal(result.chips.length, 1);
  assert.equal(result.chips[0].continent, "AS");
  assert.equal(result.chips[0].total, 2);
  assert.equal(result.chips[0].online, 1);
  assert.equal(result.overflow, 0);
  assert.equal(result.hiddenNodes, 0);
});

test("limit 可覆盖；非法 limit 返回空 chips", () => {
  const two = continentChips(servers(), 2);
  assert.equal(two.chips.length, 2);
  assert.equal(two.overflow, 6);
  assert.equal(two.hiddenNodes, 8);

  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = continentChips(servers(), limit);
    assert.equal(result.chips.length, 0);
    assert.equal(result.overflow, 8);
  }
});

test("空列表：不抛错，返回空 chips", () => {
  assert.deepEqual(continentGroups([]), []);
  assert.deepEqual(continentChips([]), {
    chips: [],
    hidden: [],
    overflow: 0,
    hiddenNodes: 0,
  });
});

test("悬停明细默认最多 8 行，其余折成 +N", () => {
  assert.equal(REGION_DETAIL_LIMIT, 8);
  const countries = Array.from({ length: 10 }, (_, index) => ({
    country: String.fromCharCode(65 + index).repeat(2),
    total: 10 - index,
    online: 10 - index,
    offline: 0,
  }));
  const group = {
    continent: "AS",
    total: 55,
    online: 55,
    offline: 0,
    status: "online",
    countries,
  };
  const details = regionCountryDetails(group);
  assert.equal(details.rows.length, 8);
  assert.equal(details.overflow, 2);
  assert.equal(details.hiddenNodes, 3);
  assert.equal(details.rows[0].country, "AA");
  assert.equal(details.rows[7].country, "HH");
});

test("悬停明细：不超过 8 行时 overflow 为 0", () => {
  const asia = byContinent(continentGroups(servers()), "AS");
  const details = regionCountryDetails(asia);
  assert.equal(details.rows.length, 2);
  assert.equal(details.overflow, 0);
  assert.equal(details.hiddenNodes, 0);
});

test("悬停明细：非法 limit 返回空 rows，全部计入 overflow", () => {
  const asia = byContinent(continentGroups(servers()), "AS");
  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const details = regionCountryDetails(asia, limit);
    assert.equal(details.rows.length, 0);
    assert.equal(details.overflow, 2);
    assert.equal(details.hiddenNodes, 5);
  }
});

test("大洲聚焦中心：按节点数加权国家质心，跳过无代码 / 无路径国家", () => {
  const groups = continentGroups(servers());
  const asia = byContinent(groups, "AS");
  const target = continentFocusTarget(asia);
  assert.ok(target);
  // 亚洲 fixture：JP 3 台、CN 2 台，权重 3 : 2。
  const jp = globeCountryCentroid("JP");
  const cn = globeCountryCentroid("CN");
  assert.ok(jp && cn);
  assert.equal(target.nodes, 5);
  assert.equal(target.countries, 2);
  assert.ok(
    Math.abs(target.lat - (jp.lat * 3 + cn.lat * 2) / 5) < 1e-9,
  );
  // 加权中心更靠近节点更多的 JP。
  assert.ok(Math.abs(target.lon - jp.lon) < Math.abs(target.lon - cn.lon));

  // 「其他」里只有无代码节点 → 没有可落图的国家，返回 null。
  const other = byContinent(groups, "OTHER");
  assert.equal(continentFocusTarget(other), null);

  // 空大洲同样返回 null。
  assert.equal(
    continentFocusTarget({
      continent: "AN",
      total: 0,
      online: 0,
      offline: 0,
      status: "offline",
      countries: [],
    }),
    null,
  );
});
