import assert from "node:assert/strict";
import test from "node:test";
import {
  GLOBE_BREATH_PERIOD_MS,
  GLOBE_DEFAULT_FACING_LON,
  GLOBE_DEPTH_EXPONENT,
  GLOBE_NODE_MAX_RADIUS,
  GLOBE_NODE_MIN_RADIUS,
  GLOBE_ROTATION_SPEED,
  GLOBE_SAMPLE_STEP_DEG,
  GLOBE_TOOLTIP_NAMES,
  advanceGlobeRotation,
  globeCountryNodes,
  globeCountryStatus,
  globeDepthAlpha,
  globeDiscOffset,
  globeFacingLongitude,
  globeNodeRadius,
  globeRingPulse,
  globeSamplesFromMask,
  globeSummaryCountry,
  mapPointToLonLat,
  normalizeGlobeRotation,
  projectGlobePoint,
} from "./globeProjection.ts";

const DEG = Math.PI / 180;

function server(country, online = true, name = `${country}-node`) {
  return {
    id: `${country}-${name}`,
    name,
    country_code: country,
    online,
  };
}

/** 全白遮罩：每个格子都是陆地。 */
function fullMask(width = 360, height = 180) {
  return { width, height, alpha: new Uint8ClampedArray(width * height).fill(255) };
}

/** 只有指定经纬度矩形内是陆地。 */
function rectMask({ lonMin, lonMax, latMin, latMax, width = 360, height = 180 }) {
  const alpha = new Uint8ClampedArray(width * height);
  for (let py = 0; py < height; py += 1) {
    const lat = 90 - (py / (height - 1)) * 180;
    if (lat < latMin || lat > latMax) continue;
    for (let px = 0; px < width; px += 1) {
      const lon = -180 + (px / (width - 1)) * 360;
      if (lon < lonMin || lon > lonMax) continue;
      alpha[py * width + px] = 255;
    }
  }
  return { width, height, alpha };
}

test("国家聚合：空输入返回空数组", () => {
  assert.deepEqual(globeCountryNodes([]), []);
});

test("国家聚合：在线 / 离线分类计数，质心反解成经纬度", () => {
  const nodes = globeCountryNodes([
    server("JP", true),
    server("JP", false),
    server("JP", true),
    server("US", true),
  ]);

  assert.equal(nodes.length, 2);
  const jp = nodes.find((node) => node.country === "JP");
  assert.deepEqual(
    { total: jp.total, online: jp.online, offline: jp.offline },
    { total: 3, online: 2, offline: 1 },
  );
  // 日本质心在 JSON 里是 [880.2, 149.9]，反解约东经 136.9°、北纬 36.0°。
  assert.ok(Math.abs(jp.lon - 136.872) < 0.01, `JP lon ${jp.lon}`);
  assert.ok(Math.abs(jp.lat - 36.036) < 0.01, `JP lat ${jp.lat}`);
});

test("国家聚合：大小写 / 空白归一，未知代码与白名单外代码被跳过", () => {
  const nodes = globeCountryNodes([
    { id: "a", country_code: " jp ", online: true },
    { id: "b", country_code: "jp", online: false },
    { id: "c", country_code: "ZZ", online: true },
    { id: "d", country_code: "", online: true },
    { id: "e", country_code: null, online: true },
    { id: "f", online: true },
  ]);
  assert.deepEqual(
    nodes.map((node) => [node.country, node.total, node.online, node.offline]),
    [["JP", 2, 1, 1]],
  );
});

test("国家聚合：结果按国家代码升序，重复执行稳定", () => {
  const input = [
    server("US"),
    server("JP"),
    server("DE"),
    server("JP"),
    server("AU"),
  ];
  const first = globeCountryNodes(input);
  assert.deepEqual(
    first.map((node) => node.country),
    ["AU", "DE", "JP", "US"],
  );
  assert.deepEqual(globeCountryNodes(input), first);
});

test("国家聚合：所有落点都在经纬度合法范围内", () => {
  const countries = [
    "US", "JP", "DE", "FR", "GB", "BR", "AU", "CA", "SG", "HK", "ZA", "IN",
    "RU", "CN", "AR", "NZ", "EG", "MX",
  ];
  const nodes = globeCountryNodes(countries.map((code) => server(code)));
  assert.equal(nodes.length, countries.length);
  for (const node of nodes) {
    assert.ok(node.lon >= -180 && node.lon <= 180, `${node.country} lon`);
    assert.ok(node.lat >= -90 && node.lat <= 90, `${node.country} lat`);
    assert.ok(Number.isFinite(node.lon) && Number.isFinite(node.lat));
  }
});

test("等距圆柱投影反解：首尾与中心坐标", () => {
  assert.deepEqual(mapPointToLonLat([0, 0]), { lon: -180, lat: 90 });
  assert.deepEqual(mapPointToLonLat([500, 250]), { lon: 0, lat: 0 });
  assert.deepEqual(mapPointToLonLat([1000, 500]), { lon: 180, lat: -90 });
  assert.equal(mapPointToLonLat([NaN, 0]), null);
  assert.equal(mapPointToLonLat([0, Infinity]), null);
});

test("节点半径：按节点数落在 2–4.5px（直径 4–9px）", () => {
  assert.equal(globeNodeRadius(1), 2);
  assert.equal(globeNodeRadius(2), 3);
  assert.equal(globeNodeRadius(4), 4);
  assert.equal(globeNodeRadius(8), 4.5);
  assert.equal(globeNodeRadius(16), GLOBE_NODE_MAX_RADIUS);
  assert.equal(globeNodeRadius(32), GLOBE_NODE_MAX_RADIUS);
  assert.equal(globeNodeRadius(64), GLOBE_NODE_MAX_RADIUS);
  assert.equal(GLOBE_NODE_MAX_RADIUS, 4.5);
  assert.equal(GLOBE_NODE_MIN_RADIUS, 2);
  assert.equal(globeNodeRadius(0), GLOBE_NODE_MIN_RADIUS);
  assert.equal(globeNodeRadius(Number.NaN), GLOBE_NODE_MIN_RADIUS);
  let previous = 0;
  for (let total = 1; total <= 70; total += 1) {
    const radius = globeNodeRadius(total);
    assert.ok(radius >= previous, "半径随节点数单调不降");
    assert.ok(radius >= GLOBE_NODE_MIN_RADIUS && radius <= GLOBE_NODE_MAX_RADIUS);
    previous = radius;
  }
});

test("国家状态：全在线 success 档、部分离线 warning 档、全离线 destructive 档", () => {
  assert.equal(globeCountryStatus(1, 0), "online");
  assert.equal(globeCountryStatus(3, 0), "online");
  assert.equal(globeCountryStatus(2, 1), "partial");
  assert.equal(globeCountryStatus(1, 3), "partial");
  assert.equal(globeCountryStatus(0, 2), "offline");
  // 0 / 0、负数、非有限值不产生第四种状态。
  assert.equal(globeCountryStatus(0, 0), "offline");
  assert.equal(globeCountryStatus(-1, -2), "offline");
  assert.equal(globeCountryStatus(Number.NaN, 1), "offline");
  assert.equal(globeCountryStatus(1, Number.NaN), "online");
});

test("国家聚合：把在线 / 离线台数映射成状态色", () => {
  const nodes = globeCountryNodes([
    server("JP", true),
    server("JP", true),
    server("JP", true),
    server("JP", true),
    server("CN", true),
    server("CN", true),
    server("CN", false),
    server("KR", false),
    server("KR", false),
  ]);
  const byCountry = Object.fromEntries(
    nodes.map((node) => [node.country, node.status]),
  );
  assert.deepEqual(byCountry, {
    CN: "partial",
    JP: "online",
    KR: "offline",
  });
});

test("悬浮名字：最多 3 个、离线优先、空名字回落到 id，重复执行稳定", () => {
  const nodes = globeCountryNodes([
    { id: "n1", name: "大阪-01", country_code: "JP", online: true },
    { id: "n2", name: "东京-01", country_code: "JP", online: false },
    { id: "n3", name: "名古屋-01", country_code: "JP", online: true },
    { id: "n4", name: "东京-02", country_code: "JP", online: true },
    { id: "n5", name: "   ", country_code: "JP", online: true },
  ]);
  const jp = nodes.find((node) => node.country === "JP");
  assert.equal(jp.topNames.length, GLOBE_TOOLTIP_NAMES);
  // 离线优先：唯一一台离线的「东京-01」排第一。
  assert.equal(jp.topNames[0], "东京-01");
  // 空名字用 id 兜底，不渲染空字符串。
  assert.ok(jp.topNames.every((name) => name.trim().length > 0));

  // 输入顺序不影响前 3 个名字（先离线、后按名称）。
  const again = globeCountryNodes([
    { id: "n5", name: "   ", country_code: "JP", online: true },
    { id: "n2", name: "东京-01", country_code: "JP", online: false },
    { id: "n4", name: "东京-02", country_code: "JP", online: true },
    { id: "n3", name: "名古屋-01", country_code: "JP", online: true },
    { id: "n1", name: "大阪-01", country_code: "JP", online: true },
  ]);
  assert.deepEqual(again[0].topNames, jp.topNames);
});


test("正交投影：面向观察者的中心点 z≈1，背面不可见", () => {
  const tilt = 12 * DEG;
  const center = projectGlobePoint(110, 12, 110 * DEG);
  assert.ok(Math.abs(center.x) < 1e-12, `center x ${center.x}`);
  assert.ok(Math.abs(center.y) < 1e-12, `center y ${center.y}`);
  assert.ok(Math.abs(center.z - 1) < 1e-12, `center z ${center.z}`);
  assert.equal(center.visible, true);

  const back = projectGlobePoint(110 + 180, 12, 110 * DEG);
  assert.ok(back.z < 0);
  assert.equal(back.visible, false);

  // 倾角参数显式传入时与默认值一致。
  assert.deepEqual(projectGlobePoint(110, 12, 110 * DEG, tilt), center);
});

test("正交投影：东侧在右、西侧在左，且坐标落在单位圆内", () => {
  const rotation = 0;
  const east = projectGlobePoint(30, 0, rotation);
  const west = projectGlobePoint(-30, 0, rotation);
  assert.ok(east.x > 0 && west.x < 0);
  assert.ok(
    Math.abs(east.y + Math.sin(12 * DEG) * Math.cos(30 * DEG)) < 1e-12,
  );
  for (const [lon, lat] of [
    [0, 0],
    [80, 40],
    [-120, -30],
    [179, 80],
    [-179, -80],
    [45, 89],
  ]) {
    const point = projectGlobePoint(lon, lat, 0.7);
    const length = Math.hypot(point.x, point.y, point.z);
    assert.ok(Math.abs(length - 1) < 1e-12, `${lon},${lat} length ${length}`);
    assert.ok(point.x >= -1 && point.x <= 1);
    assert.ok(point.y >= -1 && point.y <= 1);
  }
});

test("正交投影：非法输入返回不可见，不产生 NaN", () => {
  assert.deepEqual(projectGlobePoint(NaN, 0, 0), {
    x: 0,
    y: 0,
    z: 0,
    visible: false,
  });
  assert.equal(projectGlobePoint(0, Infinity, 0).visible, false);
  assert.equal(projectGlobePoint(0, 0, NaN).visible, false);
});

test("画布偏移：屏幕 y 轴向下、背面点返回 null、非法半径按 0", () => {
  const center = projectGlobePoint(110, 12, 110 * DEG);
  const offset = globeDiscOffset(center, 230);
  assert.ok(offset !== null);
  assert.ok(Math.abs(offset.x) < 1e-9);
  assert.ok(Math.abs(offset.y) < 1e-9);

  // 北半球点在球心上方 → 偏移为负（屏幕向上）。
  const north = projectGlobePoint(110, 60, 110 * DEG);
  assert.ok(globeDiscOffset(north, 100).y < 0);
  // 东侧在右。
  const east = projectGlobePoint(140, 12, 110 * DEG);
  assert.ok(globeDiscOffset(east, 100).x > 0);

  const back = projectGlobePoint(290, 12, 110 * DEG);
  assert.equal(globeDiscOffset(back, 100), null);
  for (const radius of [Number.NaN, -5, 0]) {
    const zero = globeDiscOffset(center, radius);
    assert.ok(Math.abs(zero.x) === 0 && Math.abs(zero.y) === 0);
  }
});

test("旋转增量：0.16 rad/s，跨 2π 归一化", () => {
  assert.equal(GLOBE_ROTATION_SPEED, 0.16);
  assert.ok(Math.abs(advanceGlobeRotation(0, 1) - 0.16) < 1e-12);
  assert.ok(Math.abs(advanceGlobeRotation(1, 0.5) - (1 + 0.08)) < 1e-12);
  const wrapped = advanceGlobeRotation(Math.PI * 2 - 0.01, 1);
  assert.ok(wrapped >= 0 && wrapped < Math.PI * 2);
  assert.ok(Math.abs(wrapped - (0.15)) < 1e-12);
});

test("旋转增量：非正 / 非有限 dt 与非法角度不推进", () => {
  assert.equal(advanceGlobeRotation(1, 0), 1);
  assert.equal(advanceGlobeRotation(1, -5), 1);
  assert.equal(advanceGlobeRotation(1, Number.NaN), 1);
  assert.equal(advanceGlobeRotation(1, 1, Number.NaN), 1);
  assert.equal(normalizeGlobeRotation(-0.5), Math.PI * 2 - 0.5);
  assert.equal(normalizeGlobeRotation(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeGlobeRotation(Number.NaN), 0);
  assert.equal(normalizeGlobeRotation(Math.PI * 2), 0);
});

test("reduced-motion 面向：节点最多的国家经度，平手时稳定", () => {
  const nodes = globeCountryNodes([
    server("US"),
    server("US"),
    server("JP"),
    server("JP"),
    server("JP"),
    server("DE"),
  ]);
  const facing = globeFacingLongitude(nodes);
  const jp = nodes.find((node) => node.country === "JP");
  assert.equal(facing, jp.lon);

  // 两台 vs 两台：在线多的优先；仍平手时 ISO2 小的优先。
  const tie = [
    { country: "US", total: 2, online: 1, offline: 1, lon: -100, lat: 40 },
    { country: "JP", total: 2, online: 2, offline: 0, lon: 138, lat: 36 },
    { country: "DE", total: 2, online: 2, offline: 0, lon: 10, lat: 51 },
  ];
  assert.equal(globeFacingLongitude(tie), 10);

  assert.equal(globeFacingLongitude([]), GLOBE_DEFAULT_FACING_LON);
});

test("汇总节点：节点数最多的国家，平手时在线多 / ISO2 小优先", () => {
  const nodes = globeCountryNodes([
    server("US"),
    server("US"),
    server("JP"),
    server("JP"),
    server("JP"),
    server("DE"),
  ]);
  assert.equal(globeSummaryCountry(nodes)?.country, "JP");

  const tie = [
    { country: "US", total: 2, online: 1, offline: 1, lon: -100, lat: 40 },
    { country: "JP", total: 2, online: 2, offline: 0, lon: 138, lat: 36 },
    { country: "DE", total: 2, online: 2, offline: 0, lon: 10, lat: 51 },
  ];
  assert.equal(globeSummaryCountry(tie)?.country, "DE");
  assert.equal(globeSummaryCountry([]), null);
  // 面向经度直接复用同一个汇总节点，两份选择逻辑不能各写一套。
  assert.equal(globeFacingLongitude(nodes), globeSummaryCountry(nodes).lon);
});

test("呼吸环：2.4s 一个周期，0→1→0 且始终落在 0..1", () => {
  assert.equal(GLOBE_BREATH_PERIOD_MS, 2400);
  assert.equal(globeRingPulse(0), 0);
  assert.equal(globeRingPulse(1200), 1);
  assert.ok(Math.abs(globeRingPulse(2400)) < 1e-12);
  assert.ok(Math.abs(globeRingPulse(600) - 0.5) < 1e-12);
  // 负时间 / 非有限值不产生 NaN，按周期取模。
  assert.ok(Math.abs(globeRingPulse(-600) - 0.5) < 1e-12);
  assert.equal(globeRingPulse(Number.NaN), 0);
  assert.equal(globeRingPulse(Number.POSITIVE_INFINITY), 0);
  for (let ms = 0; ms <= 2400; ms += 50) {
    const pulse = globeRingPulse(ms);
    assert.ok(pulse >= 0 && pulse <= 1, `pulse(${ms}) = ${pulse}`);
  }
});

test("深度透明度：z^0.22，0 透明、1 实心、单调", () => {
  assert.equal(GLOBE_DEPTH_EXPONENT, 0.22);
  assert.equal(globeDepthAlpha(0), 0);
  assert.equal(globeDepthAlpha(1), 1);
  assert.equal(globeDepthAlpha(-3), 0);
  assert.equal(globeDepthAlpha(3), 1);
  assert.equal(globeDepthAlpha(Number.NaN), 0);
  const half = globeDepthAlpha(0.5);
  assert.ok(Math.abs(half - Math.pow(0.5, 0.22)) < 1e-12);
  assert.ok(half > 0.85 && half < 0.87, `half ${half}`);
  let previous = -1;
  for (let z = 0; z <= 1.0001; z += 0.01) {
    const alpha = globeDepthAlpha(z);
    assert.ok(alpha >= previous, "透明度随深度单调不降");
    previous = alpha;
  }
});

test("采样：全白遮罩按 1.5° 网格产出稳定点集", () => {
  const mask = fullMask();
  const samples = globeSamplesFromMask(mask, GLOBE_SAMPLE_STEP_DEG);
  // 纬度 -84..84 每 1.5° 一行 = 113 行；经度 -180..<180 每 1.5° 一列 = 240 列。
  assert.equal(GLOBE_SAMPLE_STEP_DEG, 1.5);
  assert.equal(samples.length, 113 * 240);
  assert.deepEqual(samples[0], { lon: -180, lat: -84 });
  assert.deepEqual(samples[samples.length - 1], { lon: 178.5, lat: 84 });
  for (const sample of samples) {
    assert.ok(sample.lon >= -180 && sample.lon < 180);
    assert.ok(Math.abs(sample.lat) <= 84);
    assert.equal(Math.round(sample.lon * 1000) / 1000, sample.lon);
    assert.equal(Math.round(sample.lat * 1000) / 1000, sample.lat);
  }
  // 重复执行必须逐点相同（顺序也不变）。
  assert.deepEqual(globeSamplesFromMask(mask, GLOBE_SAMPLE_STEP_DEG), samples);
});

test("采样：只保留陆地遮罩内的点", () => {
  const mask = rectMask({ lonMin: -90, lonMax: 90, latMin: -30, latMax: 30 });
  const samples = globeSamplesFromMask(mask, 2);
  assert.ok(samples.length > 0);
  assert.ok(samples.length < 85 * 180);
  for (const sample of samples) {
    assert.ok(sample.lon >= -90 && sample.lon <= 90, `lon ${sample.lon}`);
    assert.ok(sample.lat >= -30 && sample.lat <= 30, `lat ${sample.lat}`);
  }
  // 网格锚点固定：经度不会出现奇数偏移。
  assert.ok(samples.every((sample) => sample.lon % 2 === 0));
  assert.ok(samples.every((sample) => sample.lat % 2 === 0));
});

test("采样：alpha 阈值决定是否算陆地", () => {
  const width = 360;
  const height = 180;
  const alpha = new Uint8ClampedArray(width * height).fill(100);
  const mask = { width, height, alpha };
  assert.equal(globeSamplesFromMask(mask, 2, 128).length, 0);
  assert.equal(globeSamplesFromMask(mask, 2, 100).length, 85 * 180);
  assert.equal(globeSamplesFromMask(mask, 2, 0).length, 85 * 180);
});

test("采样：非法遮罩 / 非法步长返回空数组", () => {
  assert.deepEqual(globeSamplesFromMask({ width: 0, height: 0, alpha: [] }), []);
  assert.deepEqual(
    globeSamplesFromMask({ width: 10, height: 10, alpha: new Uint8ClampedArray(5) }),
    [],
  );
  assert.deepEqual(globeSamplesFromMask(fullMask(), 0), []);
  assert.deepEqual(globeSamplesFromMask(fullMask(), -2), []);
  assert.deepEqual(globeSamplesFromMask(fullMask(), Number.NaN), []);
  assert.deepEqual(
    globeSamplesFromMask({ width: 3.5, height: 2, alpha: [255] }),
    [],
  );
});
