import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTINENT_LABEL_LIMIT,
  REGION_DETAIL_LIMIT,
  REGION_DIMMED_OPACITY,
  REGION_SEGMENT_GAP,
  REGION_SEGMENT_HEIGHT,
  REGION_SEGMENT_RAMP,
  continentFlagCountry,
  continentGroups,
  continentFocusTarget,
  continentOnlineRatio,
  continentOverview,
  countryOnlineRatio,
  regionCountryDetails,
  regionLabels,
  regionSegmentOpacity,
  regionSegments,
  regionStatus,
  regionStatusKey,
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

test("降级台数：只统计心跳在线但 Xray 没在跑的节点，不进在线 / 离线", () => {
  const groups = continentGroups([
    { country_code: "JP", online: true },
    { country_code: "JP", online: true, xray_running: false },
    { country_code: "JP", online: true, xray_running: true },
    { country_code: "JP", online: false, xray_running: false },
  ]);
  const asia = byContinent(groups, "AS");
  assert.equal(asia.total, 4);
  assert.equal(asia.online, 3);
  assert.equal(asia.offline, 1);
  assert.equal(asia.degraded, 1, "离线机器的 xray_running 不能算成降级");
  assert.equal(asia.status, "partial");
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

test("三档状态口径：全在线 / 部分离线 / 全离线", () => {
  assert.equal(regionStatus(3, 0), "online");
  assert.equal(regionStatus(2, 1), "partial");
  assert.equal(regionStatus(0, 2), "offline");
  assert.equal(
    regionStatusKey("online"),
    "publicStatus.hero.regionStatusHealthy",
  );
  assert.equal(
    regionStatusKey("partial"),
    "publicStatus.hero.regionStatusPartial",
  );
  assert.equal(
    regionStatusKey("offline"),
    "publicStatus.hero.regionStatusOffline",
  );
  // 状态常量就是需求里的三档。
  assert.equal(CONTINENT_LABEL_LIMIT, 3);
  assert.equal(REGION_SEGMENT_HEIGHT, 4);
  assert.equal(REGION_SEGMENT_GAP, 2);
  assert.equal(REGION_DIMMED_OPACITY, 0.35);
});

test("堆叠条品牌色阶：0.85→0.18 单调变浅，越界不循环", () => {
  // 需求给定的六档。
  assert.deepEqual([...REGION_SEGMENT_RAMP], [0.85, 0.65, 0.5, 0.38, 0.26, 0.18]);
  assert.deepEqual(
    REGION_SEGMENT_RAMP.map((_, index) => regionSegmentOpacity(index)),
    [...REGION_SEGMENT_RAMP],
  );
  // 段数多于色阶时沿用最后一档，不会回到深色（否则视觉上会误以为又「更重要」）。
  assert.equal(regionSegmentOpacity(6), 0.18);
  assert.equal(regionSegmentOpacity(99), 0.18);
  // 非法索引按第一档处理；不产生 NaN / undefined。
  assert.equal(regionSegmentOpacity(-1), 0.85);
  assert.equal(regionSegmentOpacity(Number.NaN), 0.85);
  assert.equal(regionSegmentOpacity(1.9), 0.65);
});

test("堆叠条：每段 share = 节点数 / 全部节点，顺序与聚合一致", () => {
  const groups = continentGroups(servers());
  const segments = regionSegments(groups);
  assert.equal(segments.length, groups.length);
  assert.deepEqual(
    segments.map((segment) => segment.group.continent),
    groups.map((group) => group.continent),
  );
  // 16 台：AS 5、OTHER 3、EU 2、NA 2，其余各 1。
  assert.deepEqual(
    segments.map((segment) => segment.share),
    [5 / 16, 3 / 16, 2 / 16, 2 / 16, 1 / 16, 1 / 16, 1 / 16, 1 / 16],
  );
  const sum = segments.reduce((total, segment) => total + segment.share, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12);
  // 0 节点的大洲 share 是 0，不占宽度。
  const empty = regionSegments([
    {
      continent: "AN",
      total: 0,
      online: 0,
      offline: 0,
      status: "offline",
      countries: [],
    },
  ]);
  assert.equal(empty[0].share, 0);
  assert.deepEqual(regionSegments([]), []);
});

test("条下常驻标签：默认前 3 个大洲，其余只进 tooltip", () => {
  const groups = continentGroups(servers());
  const { labels, hidden } = regionLabels(groups);
  assert.deepEqual(
    labels.map((group) => group.continent),
    ["AS", "OTHER", "EU"],
  );
  assert.deepEqual(
    hidden.map((group) => group.continent),
    ["NA", "SA", "AF", "OC", "AN"],
  );
  assert.equal(labels.length, CONTINENT_LABEL_LIMIT);

  assert.deepEqual(
    regionLabels(groups, 2).labels.map((group) => group.continent),
    ["AS", "OTHER"],
  );
  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = regionLabels(groups, limit);
    assert.equal(result.labels.length, 0);
    assert.equal(result.hidden.length, groups.length);
  }
  assert.deepEqual(regionLabels([]), { labels: [], hidden: [] });
});

test("大洲 tooltip 总览：最多 8 行，其余折成 +N", () => {
  const groups = continentGroups(servers());
  const overview = continentOverview(groups, 3);
  assert.deepEqual(
    overview.rows.map((group) => group.continent),
    ["AS", "OTHER", "EU"],
  );
  assert.equal(overview.overflow, 5);
  assert.equal(overview.hiddenNodes, 6);

  const all = continentOverview(groups);
  assert.equal(all.rows.length, groups.length);
  assert.equal(all.overflow, 0);
  assert.equal(all.hiddenNodes, 0);

  for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = continentOverview(groups, limit);
    assert.equal(result.rows.length, 0);
    assert.equal(result.overflow, groups.length);
  }
});

test("国旗取该大洲节点最多的真实国家；未分组没有国旗", () => {
  const groups = continentGroups(servers());
  assert.equal(continentFlagCountry(byContinent(groups, "AS")), "JP");
  assert.equal(continentFlagCountry(byContinent(groups, "EU")), "DE");
  assert.equal(continentFlagCountry(byContinent(groups, "OTHER")), null);
  assert.equal(
    continentFlagCountry({
      continent: "NA",
      total: 1,
      online: 1,
      offline: 0,
      status: "online",
      countries: [{ country: null, total: 1, online: 1, offline: 0 }],
    }),
    null,
  );
});

test("在线比例：大洲 / 国家同一口径，0 台时为 0", () => {
  const groups = continentGroups(servers());
  assert.equal(continentOnlineRatio(byContinent(groups, "AS")), 4 / 5);
  assert.equal(continentOnlineRatio(byContinent(groups, "EU")), 1);
  assert.equal(continentOnlineRatio(byContinent(groups, "SA")), 0);
  const asia = byContinent(groups, "AS");
  const jp = asia.countries.find((country) => country.country === "JP");
  const cn = asia.countries.find((country) => country.country === "CN");
  assert.equal(countryOnlineRatio(jp), 1);
  assert.equal(countryOnlineRatio(cn), 1 / 2);
  assert.equal(
    continentOnlineRatio({
      continent: "AN",
      total: 0,
      online: 0,
      offline: 0,
      status: "offline",
      countries: [],
    }),
    0,
  );
});

test("空列表：不抛错，返回空条 / 空标签", () => {
  assert.deepEqual(continentGroups([]), []);
  assert.deepEqual(regionSegments([]), []);
  assert.deepEqual(regionLabels([]), { labels: [], hidden: [] });
  assert.deepEqual(continentOverview([]), {
    rows: [],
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
  assert.ok(Math.abs(target.lat - (jp.lat * 3 + cn.lat * 2) / 5) < 1e-9);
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
