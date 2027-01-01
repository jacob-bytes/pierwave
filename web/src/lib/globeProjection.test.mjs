import assert from "node:assert/strict";
import test from "node:test";
import {
  GLOBE_ATLAS_MAX_COUNTRIES,
  GLOBE_DEFAULT_FACING_LON,
  GLOBE_DRAG_DEG_PER_PX,
  GLOBE_FOCUS_DIM_ALPHA,
  GLOBE_FOCUS_MS,
  GLOBE_INERTIA_DECAY,
  GLOBE_INERTIA_MAX_MS,
  GLOBE_INERTIA_MIN_SPEED,
  GLOBE_INERTIA_WINDOW_MS,
  GLOBE_NODE_MAX_RADIUS,
  GLOBE_NODE_MIN_RADIUS,
  GLOBE_OFFLINE_DOT_RADIUS,
  GLOBE_ONLINE_DOT_RADIUS,
  GLOBE_PARTIAL_RING_RADIUS,
  GLOBE_PARTIAL_RING_STROKE_PX,
  GLOBE_AGGREGATE_FONT_PX,
  GLOBE_DOT_ALPHA_DARK,
  GLOBE_DOT_CENTER_ALPHA,
  GLOBE_DOT_CENTER_ALPHA_DARK,
  GLOBE_DOT_EDGE_ALPHA,
  GLOBE_DOT_EDGE_ALPHA_DARK,
  GLOBE_DOT_EDGE_SCALE,
  GLOBE_FIBONACCI_CANDIDATES,
  GLOBE_MARKER_COLLISION_DISTANCE,
  GLOBE_MARKER_COLLISION_MAX_OFFSET,
  GLOBE_MARKER_LIMB_COS,
  GLOBE_SWAY_AMPLITUDE_DEG,
  GLOBE_SWAY_PERIOD_MS,
  GLOBE_SWAY_SPAN_DEG,
  GLOBE_MARKER_EDGE_ALPHA,
  GLOBE_MARKER_EDGE_SCALE,
  GLOBE_MARKER_EDGE_SQUASH,
  GLOBE_MARKER_HALO_ALPHA,
  GLOBE_DRAG_RESUME_MS,
  GLOBE_LIGHT_STRENGTH,
  GLOBE_PITCH_DEG_PER_PX,
  GLOBE_PITCH_LIMIT_DEG,
  GLOBE_ROTATION_SPEED,
  GLOBE_SAMPLE_STEP_DEG,
  GLOBE_TILT_DEG,
  GLOBE_TOOLTIP_NAMES,
  advanceGlobeRotation,
  advanceGlobeSwayPhase,
  clampGlobePitch,
  globeAngleDelta,
  globeCountryCentroid,
  globeFibonacciLandSamples,
  globeFibonacciSamples,
  globeInitialView,
  globeLongitudeSpan,
  globeMarkerCollisionOffsets,
  globeMarkerLimbFade,
  globeMarkerStyle,
  globeNodeCentroid,
  globeNodeLongitudeSpan,
  globeSwayPhaseFor,
  globeSwayRotation,
  globeSpinMode,
  globeCountryColorTable,
  globeCountryIndexAt,
  globeCountryNodes,
  globeCountryStatus,
  globeDiscOffset,
  globeDotAlpha,
  globeDotSize,
  globeLightFactor,
  globeMarkerDepthAlpha,
  globeMarkerDepthScale,
  globeMarkerDepthSquash,
  globeNodeMarkerRadius,
  globeRadialFalloff,
  globeDragPitch,
  globeDragRotation,
  globeEaseOut,
  globeFacingLongitude,
  globeFacingView,
  globeInertiaStep,
  globeNodeRadius,
  globeRotationVelocity,
  globeTweenRotation,
  globeWeightedCenter,
  globeSamplesCountryIndices,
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

test("legacy 聚合半径 helper 仍稳定（旧截图脚本调用）", () => {
  // 新组件不再按聚合数字放大标记；这两个 helper 只为旧脚本保留。
  assert.equal(globeNodeRadius(1), 7);
  assert.equal(globeNodeRadius(9), 8);
  assert.equal(globeNodeRadius(65), 9);
  assert.equal(globeNodeMarkerRadius(1), 7);
  assert.equal(globeNodeMarkerRadius(10), 8);
  assert.equal(globeNodeMarkerRadius(100), 9);
  for (let total = 1; total <= 70; total += 1) {
    const radius = globeNodeRadius(total);
    assert.ok(radius >= 7 && radius <= 9);
  }
});

test("新标记半径：在线 / 离线 7px 直径，部分离线 9px 直径", () => {
  assert.equal(GLOBE_ONLINE_DOT_RADIUS, 3.5);
  assert.equal(GLOBE_OFFLINE_DOT_RADIUS, 3.5);
  assert.equal(GLOBE_PARTIAL_RING_RADIUS, 4.5);
  assert.equal(GLOBE_PARTIAL_RING_STROKE_PX, 1.5);
  assert.equal(GLOBE_AGGREGATE_FONT_PX, 10);
  assert.equal(GLOBE_NODE_MIN_RADIUS, GLOBE_ONLINE_DOT_RADIUS);
  assert.equal(GLOBE_NODE_MAX_RADIUS, GLOBE_PARTIAL_RING_RADIUS);
});

test("国家状态：全在线 / 部分离线或降级 / 全离线", () => {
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

test("球面体积：余弦衰减、中心 0.52、左上光源", () => {
  // 中心 1、球缘 0、单调递减；非法输入回落到 0。
  assert.equal(globeRadialFalloff(0, 0, 100), 1);
  assert.ok(Math.abs(globeRadialFalloff(100, 0, 100)) < 1e-12);
  assert.ok(Math.abs(globeRadialFalloff(0, 0, 100, 0)) > 0);
  assert.ok(globeRadialFalloff(30, 40, 100) > globeRadialFalloff(60, 80, 100));
  assert.equal(globeRadialFalloff(Number.NaN, 0, 100), 0);
  assert.equal(globeRadialFalloff(0, 0, 0), 0);

  // 点大小：中心 1、边缘 0.55，中间落在两者之间。
  assert.equal(GLOBE_DOT_EDGE_SCALE, 0.55);
  assert.equal(globeDotSize(1), 1);
  assert.equal(globeDotSize(0), GLOBE_DOT_EDGE_SCALE);
  assert.ok(globeDotSize(0.5) > GLOBE_DOT_EDGE_SCALE && globeDotSize(0.5) < 1);
  assert.equal(globeDotSize(Number.NaN), GLOBE_DOT_EDGE_SCALE);

  // 左上更亮、右下更暗，正中为 1。
  assert.equal(globeLightFactor(0, 0, 100), 1);
  assert.ok(globeLightFactor(-50, -50, 100) > 1);
  assert.ok(globeLightFactor(50, 50, 100) < 1);
  assert.ok(
    globeLightFactor(-50, -50, 100) - 1 <= GLOBE_LIGHT_STRENGTH + 1e-12,
  );
  assert.ok(globeLightFactor(0, 0, 0) === 1);

  // 透明度夹在 0.25–0.7：球心 0.7、球缘 0.25，左上比右下实。
  assert.equal(GLOBE_DOT_CENTER_ALPHA, 0.7);
  assert.equal(GLOBE_DOT_EDGE_ALPHA, 0.25);
  assert.ok(Math.abs(globeDotAlpha(0, 0, 100) - 0.7) < 1e-12);
  assert.ok(globeDotAlpha(-40, -40, 100) > globeDotAlpha(40, 40, 100));
  assert.ok(Math.abs(globeDotAlpha(100, 0, 100) - 0.25) < 1e-12);
  assert.ok(globeDotAlpha(0, 0, 100, 0.5) < 0.7);
  assert.equal(globeDotAlpha(0, 0, 100, Number.NaN), 0);
  // 任意方向、任意半径都落在 0.25–0.7 之间。
  for (let x = -120; x <= 120; x += 20) {
    for (let y = -120; y <= 120; y += 20) {
      const alpha = globeDotAlpha(x, y, 100);
      assert.ok(alpha >= GLOBE_DOT_EDGE_ALPHA - 1e-12 && alpha <= GLOBE_DOT_CENTER_ALPHA + 1e-12);
    }
  }
});

test("聚合只是数字徽标：点 / 圈尺寸不随节点数变大", () => {
  const one = globeMarkerStyle({ total: 1, offline: 0, degraded: 0, status: "online" });
  const many = globeMarkerStyle({ total: 10_000, offline: 0, degraded: 0, status: "online" });
  assert.equal(many.radius, one.radius);
  assert.equal(many.count, 10_000);
  assert.equal(one.count, 0);
  assert.equal(globeMarkerStyle({ total: 3, offline: 0, degraded: 0, status: "online" }).radius, 3.5);
  assert.equal(globeMarkerStyle({ total: 3, offline: 1, degraded: 0, status: "partial" }).radius, 4.5);
});

test("球缘标记：按 cos 角缩小、变淡、压扁，并在 0.25 以下淡出到 0", () => {
  assert.equal(GLOBE_MARKER_EDGE_SCALE, 0.7);
  assert.equal(GLOBE_MARKER_EDGE_ALPHA, 0.55);
  assert.equal(GLOBE_MARKER_EDGE_SQUASH, 0.8);
  // 旧版底圈常量保留给历史脚本；新绘制不再画那一圈。
  assert.equal(GLOBE_MARKER_HALO_ALPHA, 0.15);
  assert.equal(globeMarkerDepthScale(1), 1);
  assert.equal(globeMarkerDepthScale(0), GLOBE_MARKER_EDGE_SCALE);
  assert.equal(globeMarkerDepthAlpha(1), 1);
  assert.equal(globeMarkerDepthAlpha(0), GLOBE_MARKER_EDGE_ALPHA);
  assert.equal(globeMarkerDepthSquash(1), 1);
  assert.equal(globeMarkerDepthSquash(0), GLOBE_MARKER_EDGE_SQUASH);
  // 越靠球缘越小 / 越淡 / 越扁；非法值回到球心。
  assert.ok(globeMarkerDepthScale(0.9) > globeMarkerDepthScale(0.1));
  assert.ok(globeMarkerDepthAlpha(0.9) > globeMarkerDepthAlpha(0.1));
  assert.ok(globeMarkerDepthSquash(0.9) > globeMarkerDepthSquash(0.1));
  assert.equal(globeMarkerDepthScale(Number.NaN), 1);
  assert.equal(globeMarkerDepthAlpha(Number.NaN), 1);
  assert.equal(globeMarkerDepthSquash(Number.NaN), 1);
});

test("国家状态：心跳在线但 Xray 停止算降级；全离线仍是离线", () => {
  assert.equal(globeCountryStatus(2, 0, 0), "online");
  assert.equal(globeCountryStatus(2, 0, 1), "partial");
  assert.equal(globeCountryStatus(2, 1, 0), "partial");
  assert.equal(globeCountryStatus(0, 2, 3), "offline");
  assert.equal(globeCountryStatus(1, 0, Number.NaN), "online");
});

test("聚合：topNodes 带延迟与单机状态，离线优先 → 降级 → 在线", () => {
  const nodes = globeCountryNodes([
    { id: "a", name: "在线-02", country_code: "JP", online: true, latency_ms: 42.6 },
    { id: "b", name: "降级-01", country_code: "JP", online: true, xray_running: false, latency_ms: 10 },
    { id: "c", name: "离线-01", country_code: "JP", online: false, latency_ms: 99 },
    { id: "d", name: "在线-01", country_code: "JP", online: true, latency_ms: Number.NaN },
  ]);
  const jp = nodes.find((node) => node.country === "JP");
  assert.equal(jp.total, 4);
  assert.equal(jp.online, 3);
  assert.equal(jp.offline, 1);
  assert.equal(jp.degraded, 1);
  assert.equal(jp.status, "partial");
  assert.deepEqual(
    jp.topNodes.map((node) => [node.name, node.status, node.latencyMs]),
    [
      ["离线-01", "offline", 99],
      ["降级-01", "partial", 10],
      ["在线-01", "online", null],
    ],
  );
  assert.deepEqual(jp.topNames, ["离线-01", "降级-01", "在线-01"]);
  assert.equal(GLOBE_DRAG_RESUME_MS, 3000);
});

test("国家聚合：把在线 / 离线台数映射成三态形状", () => {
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


test("固定轴倾角 18°：北半球朝观众，纬线弯成弧", () => {
  assert.ok(GLOBE_TILT_DEG >= 15 && GLOBE_TILT_DEG <= 23);
  assert.equal(GLOBE_TILT_DEG, 18);

  // 北极 z = sin(tilt) > 0：北半球朝向观众而不是藏在球背。
  const northPole = projectGlobePoint(0, 90, 0);
  assert.ok(northPole.z > 0);

  // 赤道：中间被 tilt 压到屏幕下方，两侧回到中线附近 → 弧线。
  const equatorCenter = projectGlobePoint(0, 0, 0);
  const equatorSide = projectGlobePoint(80, 0, 0);
  assert.ok(equatorCenter.y < equatorSide.y);
  assert.ok(equatorCenter.visible && equatorSide.visible);

  // 30°N 纬线：中间低、两侧高，同样不是一条直线。
  const northCenter = projectGlobePoint(0, 30, 0);
  const northSide = projectGlobePoint(80, 30, 0);
  assert.ok(northCenter.y < northSide.y);
});

test("正交投影：面向观察者的中心点 z≈1，背面不可见", () => {
  const tilt = GLOBE_TILT_DEG * DEG;
  const center = projectGlobePoint(110, GLOBE_TILT_DEG, 110 * DEG);
  assert.ok(Math.abs(center.x) < 1e-12, `center x ${center.x}`);
  assert.ok(Math.abs(center.y) < 1e-12, `center y ${center.y}`);
  assert.ok(Math.abs(center.z - 1) < 1e-12, `center z ${center.z}`);
  assert.equal(center.visible, true);

  const back = projectGlobePoint(
    110 + 180,
    GLOBE_TILT_DEG,
    110 * DEG,
  );
  assert.ok(back.z < 0);
  assert.equal(back.visible, false);

  // 倾角参数显式传入时与默认值一致。
  assert.deepEqual(
    projectGlobePoint(110, GLOBE_TILT_DEG, 110 * DEG, tilt),
    center,
  );
});

test("正交投影：东侧在右、西侧在左，且坐标落在单位圆内", () => {
  const rotation = 0;
  const east = projectGlobePoint(30, 0, rotation);
  const west = projectGlobePoint(-30, 0, rotation);
  assert.ok(east.x > 0 && west.x < 0);
  assert.ok(
    Math.abs(
      east.y + Math.sin(GLOBE_TILT_DEG * DEG) * Math.cos(30 * DEG),
    ) < 1e-12,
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
  const center = projectGlobePoint(110, GLOBE_TILT_DEG, 110 * DEG);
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

test("旋转增量：0.08 rad/s（约 78 秒一圈），跨 2π 归一化", () => {
  assert.equal(GLOBE_ROTATION_SPEED, 0.08);
  assert.ok(Math.abs((Math.PI * 2) / GLOBE_ROTATION_SPEED - 78.54) < 0.01);
  assert.ok(Math.abs(advanceGlobeRotation(0, 1) - 0.08) < 1e-12);
  assert.ok(Math.abs(advanceGlobeRotation(1, 0.5) - (1 + 0.04)) < 1e-12);
  const wrapped = advanceGlobeRotation(Math.PI * 2 - 0.01, 1);
  assert.ok(wrapped >= 0 && wrapped < Math.PI * 2);
  assert.ok(Math.abs(wrapped - (0.07)) < 1e-12);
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

test("拖拽：横向 0.55°/px、向右拖旋转角减小、跨 2π 归一化", () => {
  assert.equal(GLOBE_DRAG_DEG_PER_PX, 0.55);
  assert.equal(GLOBE_PITCH_DEG_PER_PX, 0.35);
  // 没拖 / 非法 dx：原点不变，但仍归一化。
  assert.equal(globeDragRotation(1, 0), 1);
  assert.equal(globeDragRotation(1, Number.NaN), 1);
  // 向右 100px = 55°，球面跟着手向右 → 旋转角减小。
  const right = globeDragRotation(1, 100);
  assert.ok(Math.abs(right - normalizeGlobeRotation(1 - 100 * 0.55 * DEG)) < 1e-12);
  assert.ok(right < 1);
  // 向左拖相反。
  assert.ok(globeDragRotation(1, -100) > 1);
  // 从 0 往左拖过 2π 也要落在 [0, 2π)。
  const wrapped = globeDragRotation(0, -100);
  assert.ok(wrapped >= 0 && wrapped < Math.PI * 2);
});

test("俯仰：±35° 钳制，非有限值回到水平", () => {
  assert.equal(GLOBE_PITCH_LIMIT_DEG, 35);
  assert.equal(globeDragPitch(0, 0), 0);
  assert.equal(globeDragPitch(0, 100), 35);
  assert.equal(globeDragPitch(0, -100), -35);
  assert.equal(globeDragPitch(10, 10), 13.5);
  assert.equal(globeDragPitch(10, Number.NaN), 10);
  assert.equal(clampGlobePitch(Number.NaN), 0);
  assert.equal(clampGlobePitch(100), 35);
  assert.equal(clampGlobePitch(-100), -35);
  assert.equal(clampGlobePitch(10, Number.NaN), 10);
  // 自定义上限（单测用）。
  assert.equal(clampGlobePitch(10, 5), 5);
  // 非法上限退回默认 ±35，而不是把负数当上限。
  assert.equal(clampGlobePitch(-10, -5), -10);
});

/** 按经纬度矩形拼一张图集；后写的块覆盖先写的块。 */
function blockAtlas(blocks, width = 720, height = 360) {
  const red = new Uint8Array(width * height);
  for (let py = 0; py < height; py += 1) {
    const lat = 90 - (py / (height - 1)) * 180;
    for (let px = 0; px < width; px += 1) {
      const lon = -180 + (px / (width - 1)) * 360;
      for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index];
        if (
          lon >= block.lonMin &&
          lon <= block.lonMax &&
          lat >= block.latMin &&
          lat <= block.latMax
        ) {
          red[py * width + px] = index + 1;
          break;
        }
      }
    }
  }
  return {
    width,
    height,
    red,
    countries: blocks.map((block) => block.country),
  };
}

test("国家颜色表：唯一、按 ISO2 升序、R 通道 i+1", () => {
  const table = globeCountryColorTable(["jp", " CN ", "JP", "ZZZ", "", "fr"]);
  assert.deepEqual(
    table.map((entry) => entry.country),
    ["CN", "FR", "JP"],
  );
  assert.deepEqual(
    table.map((entry) => entry.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    table.map((entry) => entry.color),
    ["rgb(1, 0, 0)", "rgb(2, 0, 0)", "rgb(3, 0, 0)"],
  );
  // 重复执行稳定。
  assert.deepEqual(globeCountryColorTable(["jp", "cn", "fr"]), table);
  // 上限：R 通道 1..255，超过 254 的部分丢弃。
  const many = Array.from({ length: 300 }, (_, index) =>
    String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26)),
  );
  assert.equal(GLOBE_ATLAS_MAX_COUNTRIES, 254);
  assert.equal(globeCountryColorTable(many).length, GLOBE_ATLAS_MAX_COUNTRIES);
  assert.equal(globeCountryColorTable([]).length, 0);
});

test("点阵归属：3 个已知坐标 + 邻域多数表决 + 海洋返回 -1", () => {
  // 顺序：小国家在前，CN 最后，避免被大块矩形吞掉。
  const atlas = blockAtlas([
    { country: "KR", lonMin: 124, lonMax: 132, latMin: 33, latMax: 43 },
    { country: "JP", lonMin: 129, lonMax: 146, latMin: 30, latMax: 46 },
    { country: "RU", lonMin: 20, lonMax: 180, latMin: 50, latMax: 82 },
    { country: "FR", lonMin: -5, lonMax: 8, latMin: 42, latMax: 51 },
    { country: "AU", lonMin: 113, lonMax: 154, latMin: -39, latMax: -10 },
    { country: "CN", lonMin: 73, lonMax: 135, latMin: 18, latMax: 53 },
  ]);
  const at = (lon, lat) => globeCountryIndexAt(atlas, lon, lat);

  // 三个已知坐标（加上首尔 / 莫斯科，顺便验证小国家优先级）。
  assert.equal(atlas.countries[at(121.47, 31.23)], "CN"); // 上海
  assert.equal(atlas.countries[at(2.35, 48.86)], "FR"); // 巴黎
  assert.equal(atlas.countries[at(151.21, -33.87)], "AU"); // 悉尼
  assert.equal(atlas.countries[at(126.98, 37.57)], "KR"); // 首尔
  assert.equal(atlas.countries[at(37.62, 55.75)], "RU"); // 莫斯科

  // 海洋 / 越界 / 非法输入。
  assert.equal(at(0, -60), -1);
  assert.equal(at(0, 95), -1);
  assert.equal(at(181, 0), -1);
  assert.equal(at(Number.NaN, 0), -1);
  assert.equal(globeCountryIndexAt(null, 0, 0), -1);
  assert.equal(
    globeCountryIndexAt({ width: 0, height: 0, red: [], countries: ["CN"] }, 0, 0),
    -1,
  );

  // 抗锯齿：中心被混成一个「合法但不属于这里」的索引时，邻域多数仍选对。
  const noisy = blockAtlas([
    { country: "AA", lonMin: -180, lonMax: 180, latMin: -90, latMax: 90 },
  ]);
  const noisyAtlas = { ...noisy, countries: ["AA", "BB"] };
  const px = Math.round(((110 + 180) / 360) * (noisyAtlas.width - 1));
  const py = Math.round(((90 - 35) / 180) * (noisyAtlas.height - 1));
  noisyAtlas.red[py * noisyAtlas.width + px] = 2;
  assert.equal(globeCountryIndexAt(noisyAtlas, 110, 35), 0);

  // 邻域半径为 0 时只读中心像素。
  assert.equal(globeCountryIndexAt(noisyAtlas, 110, 35, 0), 1);
});

test("批量归属：与逐点查询一致，非法图集全部 -1", () => {
  const atlas = blockAtlas([
    { country: "KR", lonMin: 124, lonMax: 132, latMin: 33, latMax: 43 },
    { country: "CN", lonMin: 73, lonMax: 135, latMin: 18, latMax: 53 },
  ]);
  const samples = [
    { lon: 110, lat: 35 },
    { lon: 127.5, lat: 37.5 },
    { lon: 0, lat: -60 },
    { lon: Number.NaN, lat: 0 },
  ];
  const indices = globeSamplesCountryIndices(samples, atlas);
  assert.equal(indices.length, samples.length);
  assert.deepEqual([...indices], [1, 0, -1, -1]);
  // 与逐点 API 一致。
  for (let i = 0; i < samples.length; i += 1) {
    assert.equal(indices[i], globeCountryIndexAt(atlas, samples[i].lon, samples[i].lat));
  }
  // 非法图集：全部 -1，长度仍与输入一致。
  const empty = globeSamplesCountryIndices(samples, {
    width: 0,
    height: 0,
    red: [],
    countries: [],
  });
  assert.deepEqual([...empty], [-1, -1, -1, -1]);
  assert.equal(globeSamplesCountryIndices([], atlas).length, 0);
});

test("大洲聚焦：600ms、0.45 变暗、100ms 采样、0.94/帧、0.6s 上限", () => {
  assert.equal(GLOBE_FOCUS_MS, 600);
  assert.equal(GLOBE_FOCUS_DIM_ALPHA, 0.45);
  assert.equal(GLOBE_INERTIA_WINDOW_MS, 100);
  assert.equal(GLOBE_INERTIA_MAX_MS, 600);
  assert.equal(GLOBE_INERTIA_DECAY, 0.94);
  assert.equal(GLOBE_INERTIA_MIN_SPEED, 0.05);
});

test("国家质心来自世界地图，加权中心按节点数计算并处理经度跨线", () => {
  const jp = globeCountryCentroid("jp");
  const cn = globeCountryCentroid(" CN ");
  assert.ok(jp && cn);
  assert.ok(jp.lon > 120 && jp.lon < 160);
  assert.equal(globeCountryCentroid("ZZ"), null);
  assert.equal(globeCountryCentroid(null), null);

  const center = globeWeightedCenter([
    { country: "JP", total: 3 },
    { country: "CN", total: 1 },
  ]);
  assert.ok(center);
  assert.equal(center.total, 4);
  assert.equal(center.countries, 2);
  const expectedLon = (jp.lon * 3 + cn.lon) / 4;
  const expectedLat = (jp.lat * 3 + cn.lat) / 4;
  // 圆周平均与两点算术平均只差一个小于 0.5° 的二阶项。
  assert.ok(Math.abs(center.lon - expectedLon) < 0.5);
  assert.ok(Math.abs(center.lat - expectedLat) < 1e-9);

  // 经度跨 180°：斐济（东经约 178°）与萨摩亚（西经约 172°）的中心应落在
  // 太平洋中间（约 ±180°），而不是被算术平均拉到 0°。
  const fiji = globeCountryCentroid("FJ");
  const samoa = globeCountryCentroid("WS");
  if (fiji && samoa) {
    const pacific = globeWeightedCenter([
      { country: "FJ", total: 1 },
      { country: "WS", total: 1 },
    ]);
    assert.ok(pacific);
    assert.ok(Math.abs(Math.abs(pacific.lon) - 180) < 10);
  }

  // 无法落图 / 非法权重不参与；全部无效返回 null。
  assert.equal(
    globeWeightedCenter([
      { country: null, total: 2 },
      { country: "ZZ", total: 2 },
      { country: "JP", total: 0 },
      { country: "CN", total: Number.NaN },
    ]),
    null,
  );
});

test("聚焦视角：rotation = 经度，pitch 抵消倾角并钳制 ±35°", () => {
  const view = globeFacingView(137, 36);
  assert.ok(Math.abs(view.rotationRad - 137 * DEG) < 1e-12);
  assert.equal(view.pitchDeg, 36 - GLOBE_TILT_DEG);
  // 用真实投影回代：目标点必须落在球心（误差 ≤1e-9）。
  const point = projectGlobePoint(
    137,
    36,
    view.rotationRad,
    (GLOBE_TILT_DEG + view.pitchDeg) * DEG,
  );
  assert.ok(Math.abs(point.x) < 1e-9);
  assert.ok(Math.abs(point.y) < 1e-9);
  assert.ok(point.z > 0);

  // 高纬度：pitch 被钳到 +35°，目标点仍落在垂直中线上（x = 0）。
  const arctic = globeFacingView(20, 80);
  assert.equal(arctic.pitchDeg, GLOBE_PITCH_LIMIT_DEG);
  const arcticPoint = projectGlobePoint(
    20,
    80,
    arctic.rotationRad,
    (GLOBE_TILT_DEG + arctic.pitchDeg) * DEG,
  );
  assert.ok(Math.abs(arcticPoint.x) < 1e-9);

  // 非法输入回到 0 / 水平，不产生 NaN。
  assert.deepEqual(globeFacingView(Number.NaN, 10), {
    rotationRad: 0,
    pitchDeg: 0,
  });
});

test("最短角差与 ease-out 补间：600ms 末帧精确朝向目标", () => {
  assert.ok(Math.abs(globeAngleDelta(350 * DEG, 10 * DEG) - 20 * DEG) < 1e-12);
  assert.ok(Math.abs(globeAngleDelta(10 * DEG, 350 * DEG) + 20 * DEG) < 1e-12);
  assert.equal(globeAngleDelta(Number.NaN, 0), 0);

  assert.equal(globeEaseOut(-1), 0);
  assert.equal(globeEaseOut(1), 1);
  assert.equal(globeEaseOut(0.5), 0.875);
  assert.equal(globeEaseOut(Number.NaN), 0);

  const from = 350 * DEG;
  const to = 10 * DEG;
  assert.ok(
    Math.abs(globeTweenRotation(from, to, 0) - normalizeGlobeRotation(from)) <
      1e-12,
  );
  assert.ok(
    Math.abs(
      globeTweenRotation(from, to, 0.5) -
        normalizeGlobeRotation((350 + 20 * 0.875) * DEG),
    ) < 1e-12,
  );
  assert.ok(Math.abs(globeTweenRotation(from, to, 1) - 10 * DEG) < 1e-12);
  // 超过 1 不再前进；NaN 回到起点。
  assert.ok(Math.abs(globeTweenRotation(from, to, 2) - 10 * DEG) < 1e-12);
  assert.ok(
    Math.abs(globeTweenRotation(from, to, Number.NaN) - normalizeGlobeRotation(from)) <
      1e-12,
  );

  // 600ms 后的朝向就是目标经度（误差 ≤0.001°）。
  const view = globeFacingView(137, 36);
  const landed = globeTweenRotation(0, view.rotationRad, GLOBE_FOCUS_MS / GLOBE_FOCUS_MS);
  assert.ok(Math.abs(landed - view.rotationRad) < 1e-12);
});

test("松手角速度只取最后 100ms，跨 0° 不算反向", () => {
  const samples = [
    { rotationRad: 0, timeMs: 0 },
    { rotationRad: 10 * DEG, timeMs: 60 },
    { rotationRad: 30 * DEG, timeMs: 100 },
  ];
  assert.ok(Math.abs(globeRotationVelocity(samples, 100) - 300 * DEG) < 1e-9);

  // 跨 0 / 2π：350° → 5°，末 100ms 的速度是 +15°/0.1s。
  const wrapped = [
    { rotationRad: 350 * DEG, timeMs: 0 },
    { rotationRad: 5 * DEG, timeMs: 100 },
  ];
  assert.ok(Math.abs(globeRotationVelocity(wrapped, 100) - 150 * DEG) < 1e-9);

  // 窗口外的旧采样不参与；停住再松手没有惯性。
  assert.equal(globeRotationVelocity(samples, 500), 0);
  assert.equal(
    globeRotationVelocity([{ rotationRad: 0, timeMs: 0 }], 10),
    0,
  );
  assert.equal(globeRotationVelocity([], 10), 0);
  assert.equal(globeRotationVelocity(samples, Number.NaN), 0);
});

test("惯性：0.94/帧衰减，最长 0.6s，速度阈值以下提前停止", () => {
  let state = { rotationRad: 0, velocityRadPerSec: 4, elapsedMs: 0 };
  let frames = 0;
  let step = globeInertiaStep(state, 1000 / 60);
  while (step.active && frames < 120) {
    state = step.state;
    frames += 1;
    step = globeInertiaStep(state, 1000 / 60);
  }
  state = step.state;
  assert.ok(
    state.elapsedMs <= GLOBE_INERTIA_MAX_MS + 1000 / 60 + 1e-9,
    `elapsed ${state.elapsedMs}`,
  );
  assert.ok(state.elapsedMs > 400, `elapsed ${state.elapsedMs}`);
  assert.ok(state.rotationRad > 0);
  // 0.6s ≈ 36 帧，速度衰减到 0.94^36 ≈ 10.8%。
  assert.ok(
    Math.abs(state.velocityRadPerSec - 4 * Math.pow(0.94, 36)) < 0.1,
  );
  assert.equal(step.active, false);

  // 很小的速度在阈值以下立即停；非法 dt 不产生 NaN。
  const slow = globeInertiaStep(
    { rotationRad: 0, velocityRadPerSec: GLOBE_INERTIA_MIN_SPEED / 2, elapsedMs: 0 },
    1000 / 60,
  );
  assert.equal(slow.active, false);
  const still = globeInertiaStep(
    { rotationRad: 1, velocityRadPerSec: 1, elapsedMs: 0 },
    Number.NaN,
  );
  assert.equal(still.state.rotationRad, 1);
  assert.ok(Number.isFinite(still.state.rotationRad));
});

/* ------------------------------------------------------------------ *
 * 本轮新增：Fibonacci 点阵 / 质心视角 / 摆动 / 球缘淡出 / 碰撞 / 标记语义
 * ------------------------------------------------------------------ */

test("Fibonacci 球面取点：等面积、无极点密纹、无经线对齐", () => {
  assert.equal(GLOBE_FIBONACCI_CANDIDATES, 22_000);
  const count = 20_000;
  const samples = globeFibonacciSamples(count, 90);
  assert.equal(samples.length, count);

  // 结果完全确定：同一个 count 每次得到同一串点。
  assert.deepEqual(
    globeFibonacciSamples(500, 90),
    globeFibonacciSamples(500, 90),
  );

  // 等面积：|lat| ≤ 30 的球带占 sin(30°) = 50%，|lat| ≥ 80 的极冠占 1 − sin80°。
  const within30 =
    samples.filter((sample) => Math.abs(sample.lat) <= 30).length / count;
  assert.ok(Math.abs(within30 - 0.5) < 0.005, `30° 带占比 ${within30}`);
  const polar =
    samples.filter((sample) => Math.abs(sample.lat) >= 80).length / count;
  assert.ok(Math.abs(polar - (1 - Math.sin(80 * DEG))) < 0.005, `极冠占比 ${polar}`);

  // 没有经纬网格的「同一纬度一圈点」：纬度几乎全不相同，经度也不等距。
  assert.ok(new Set(samples.map((sample) => sample.lat)).size > count * 0.999);
  const firstRow = samples.filter(
    (sample) => Math.abs(sample.lat - samples[0].lat) < 1e-6,
  );
  assert.equal(firstRow.length, 1);

  // 最近邻距离足够均匀：2000 点的 mean / std 比 < 0.3（网格会在极区塌缩）。
  const subset = globeFibonacciSamples(2000, 90);
  let nearestTotal = 0;
  let nearestSquared = 0;
  for (let i = 0; i < subset.length; i += 1) {
    let best = Number.POSITIVE_INFINITY;
    for (let j = 0; j < subset.length; j += 1) {
      if (i === j) continue;
      // 单位球上的弦长：经纬度 → 三维坐标。
      const a = subset[i];
      const b = subset[j];
      const ax = Math.cos(a.lat * DEG) * Math.cos(a.lon * DEG);
      const ay = Math.cos(a.lat * DEG) * Math.sin(a.lon * DEG);
      const az = Math.sin(a.lat * DEG);
      const bx = Math.cos(b.lat * DEG) * Math.cos(b.lon * DEG);
      const by = Math.cos(b.lat * DEG) * Math.sin(b.lon * DEG);
      const bz = Math.sin(b.lat * DEG);
      best = Math.min(best, Math.hypot(ax - bx, ay - by, az - bz));
    }
    nearestTotal += best;
    nearestSquared += best * best;
  }
  const mean = nearestTotal / subset.length;
  const variance = nearestSquared / subset.length - mean * mean;
  assert.ok(Math.sqrt(variance) / mean < 0.3, `最近邻变异 ${Math.sqrt(variance) / mean}`);

  // 北极 / 南极帽被裁掉（地图数据没有南极洲）。
  assert.ok(globeFibonacciSamples(3000, 84).every((sample) => Math.abs(sample.lat) <= 84.0001));
  assert.deepEqual(globeFibonacciSamples(0), []);
  assert.deepEqual(globeFibonacciSamples(10.5), []);
});

test("Fibonacci 取点用国家图集筛陆地：海洋点被剔除，数量约 6800", () => {
  // 假图集：东经 0..180 是「陆地」，西经是海洋。
  const width = 36;
  const height = 18;
  const red = new Uint8Array(width * height);
  for (let py = 0; py < height; py += 1) {
    for (let px = 0; px < width; px += 1) {
      const lon = -180 + (px / (width - 1)) * 360;
      if (lon >= 0) red[py * width + px] = 1;
    }
  }
  const atlas = { width, height, red, countries: ["AA"] };
  const result = globeFibonacciLandSamples(2000, atlas, 0);
  assert.ok(result.samples.length > 900 && result.samples.length < 1100);
  assert.ok(result.candidates <= 2000 && result.candidates > 1900);
  assert.ok(result.samples.every((sample) => sample.lon >= -0.01));
  assert.equal(result.countryIndices.length, result.samples.length);
  assert.ok([...result.countryIndices].every((index) => index === 0));

  // 无效图集 / 0 候选：安全返回空结果，不崩。
  const empty = globeFibonacciLandSamples(50, { ...atlas, countries: [] }, 0);
  assert.deepEqual(empty.samples, []);
});

test("陆地点透明度：暗色 0.5–0.9，亮色保持 0.25–0.7", () => {
  assert.equal(GLOBE_DOT_CENTER_ALPHA_DARK, 0.9);
  assert.equal(GLOBE_DOT_EDGE_ALPHA_DARK, 0.5);
  assert.deepEqual(GLOBE_DOT_ALPHA_DARK, { center: 0.9, edge: 0.5 });
  assert.ok(Math.abs(globeDotAlpha(0, 0, 100, 0.9, 0.5) - 0.9) < 1e-12);
  assert.ok(Math.abs(globeDotAlpha(100, 0, 100, 0.9, 0.5) - 0.5) < 1e-12);
  for (let x = -120; x <= 120; x += 7) {
    for (let y = -120; y <= 120; y += 7) {
      const alpha = globeDotAlpha(x, y, 100, 0.9, 0.5);
      assert.ok(alpha >= 0.5 - 1e-12 && alpha <= 0.9 + 1e-12, `${x},${y} = ${alpha}`);
    }
  }
  // 亮色旧区间不变。
  assert.ok(Math.abs(globeDotAlpha(0, 0, 100) - 0.7) < 1e-12);
  assert.ok(Math.abs(globeDotAlpha(100, 0, 100) - 0.25) < 1e-12);
});

test("球缘标记：cos < 0.25 线性淡出到 0", () => {
  assert.equal(GLOBE_MARKER_LIMB_COS, 0.25);
  assert.equal(globeMarkerLimbFade(0), 0);
  assert.equal(globeMarkerLimbFade(0.125), 0.5);
  assert.equal(globeMarkerLimbFade(0.25), 1);
  assert.equal(globeMarkerLimbFade(0.5), 1);
  assert.equal(globeMarkerLimbFade(Number.NaN), 1);
  // 单调：越靠球缘越淡，不会出现「硬裁」的突变。
  let previous = 0;
  for (let z = 0; z <= 1.0001; z += 0.01) {
    const fade = globeMarkerLimbFade(z);
    assert.ok(fade >= previous - 1e-12);
    previous = fade;
  }
});

test("标记语义：只有实心点 / 空心圈 / 红点，红色只给离线", () => {
  const single = (status, offline = 0, degraded = 0) => ({
    total: 1,
    offline,
    degraded,
    status,
  });
  assert.deepEqual(globeMarkerStyle(single("online")), {
    shape: "online",
    radius: 3.5,
    fill: "blue",
    stroke: "none",
    strokeWidth: 0,
    count: 0,
  });
  assert.deepEqual(globeMarkerStyle(single("partial", 0, 1)), {
    shape: "partial",
    radius: 4.5,
    fill: "surface",
    stroke: "blue",
    strokeWidth: 1.5,
    count: 0,
  });
  assert.deepEqual(globeMarkerStyle(single("offline", 1, 0)), {
    shape: "offline",
    radius: 3.5,
    fill: "red",
    stroke: "none",
    strokeWidth: 0,
    count: 0,
  });

  // 聚合只加数字，不改变形态 / 尺寸；部分离线仍然是空心圈，不是红边。
  const partialAggregate = globeMarkerStyle({
    total: 5,
    offline: 1,
    degraded: 2,
    status: "partial",
  });
  assert.equal(partialAggregate.shape, "partial");
  assert.equal(partialAggregate.stroke, "blue");
  assert.equal(partialAggregate.radius, 4.5);
  assert.equal(partialAggregate.count, 5);

  const healthyAggregate = globeMarkerStyle({
    total: 3,
    offline: 0,
    degraded: 0,
    status: "online",
  });
  assert.equal(healthyAggregate.shape, "online");
  assert.equal(healthyAggregate.count, 3);
  assert.equal(healthyAggregate.radius, 3.5);

  const offlineAggregate = globeMarkerStyle({
    total: 2,
    offline: 2,
    degraded: 0,
    status: "offline",
  });
  assert.equal(offlineAggregate.fill, "red");
  assert.equal(offlineAggregate.count, 2);

  // 只有 offline 会出现红色填充；降级 / 部分在线永远是空心圈。
  const styles = [
    globeMarkerStyle(single("online")),
    globeMarkerStyle(single("partial", 0, 1)),
    globeMarkerStyle(single("offline", 1, 0)),
    partialAggregate,
    healthyAggregate,
  ];
  assert.equal(styles.filter((style) => style.fill === "red").length, 1);
  assert.ok(
    styles.every(
      (style) => style.fill === "red" || style.stroke === "none" || style.stroke === "blue",
    ),
  );
});

test("碰撞偏移：沿两心连线垂直方向轻推，偏移有上限", () => {
  assert.equal(GLOBE_MARKER_COLLISION_DISTANCE, 26);
  assert.equal(GLOBE_MARKER_COLLISION_MAX_OFFSET, 10);
  const points = [
    { x: 0, y: 0 },
    { x: 16, y: 0 },
  ];
  const offsets = globeMarkerCollisionOffsets(points, 26, 10);
  assert.equal(offsets.length, 2);
  assert.ok(offsets[0].offset > 0.5);
  assert.ok(offsets[1].offset > 0.5);
  // 水平相邻 → 垂直方向错开：dx 接近 0、dy 不为 0。
  assert.ok(Math.abs(offsets[0].dx) < 1e-9);
  assert.ok(Math.abs(offsets[1].dx) < 1e-9);
  assert.ok(Math.abs(offsets[0].dy) > 1);
  assert.ok(offsets[0].dy * offsets[1].dy < 0, "两个标记应向相反方向错开");
  for (const item of offsets) {
    assert.ok(item.offset <= 10 + 1e-9);
  }
  const distanceAfter = Math.hypot(
    points[1].x + offsets[1].dx - (points[0].x + offsets[0].dx),
    points[1].y + offsets[1].dy - (points[0].y + offsets[0].dy),
  );
  assert.ok(distanceAfter > 16);
  assert.ok(distanceAfter >= 24, `最终中心距 ${distanceAfter}`);

  // 已经够远 / 单点 / 非法坐标：不位移。
  assert.deepEqual(
    globeMarkerCollisionOffsets([{ x: 0, y: 0 }, { x: 80, y: 0 }]).map((item) => item.offset),
    [0, 0],
  );
  assert.equal(globeMarkerCollisionOffsets([{ x: 1, y: 2 }])[0].offset, 0);
  assert.equal(
    globeMarkerCollisionOffsets([{ x: Number.NaN, y: 0 }, { x: 0, y: 0 }])[0].offset,
    0,
  );
});

test("初始视角对准节点质心；经度跨度 <120° 改用 ±35° 摆动", () => {
  const asia = globeCountryNodes([
    server("CN"),
    server("CN"),
    server("JP"),
    server("SG"),
    server("HK"),
  ]);
  const centroid = globeNodeCentroid(asia);
  assert.ok(centroid !== null);
  const span = globeNodeLongitudeSpan(asia);
  assert.ok(span < GLOBE_SWAY_SPAN_DEG, `span ${span}`);
  assert.equal(globeSpinMode(asia), "sway");
  assert.equal(GLOBE_SWAY_AMPLITUDE_DEG, 35);

  const view = globeInitialView(asia);
  assert.equal(view.centered, true);
  assert.equal(view.mode, "sway");
  assert.ok(Math.abs(view.lon - centroid.lon) < 1e-9);
  assert.ok(Math.abs(view.lat - centroid.lat) < 1e-9);
  assert.ok(Math.abs(view.rotationRad - normalizeGlobeRotation(centroid.lon * DEG)) < 1e-9);
  assert.ok(Math.abs(view.pitchDeg - clampGlobePitch(centroid.lat - GLOBE_TILT_DEG)) < 1e-9);

  // 质心正对镜头：投影到 (0,0)，深度接近 1。
  const projected = projectGlobePoint(
    view.lon,
    view.lat,
    view.rotationRad,
    (GLOBE_TILT_DEG + view.pitchDeg) * DEG,
  );
  assert.ok(Math.abs(projected.x) < 1e-9, `x ${projected.x}`);
  assert.ok(Math.abs(projected.y) < 1e-9, `y ${projected.y}`);
  assert.ok(projected.z > 0.999);

  // 分布广（跨 >120°）恢复整圈；空输入回落亚洲默认点。
  const broad = globeCountryNodes([
    server("US"),
    server("JP"),
    server("DE"),
    server("AU"),
  ]);
  assert.ok(globeNodeLongitudeSpan(broad) >= GLOBE_SWAY_SPAN_DEG);
  assert.equal(globeSpinMode(broad), "orbit");
  const empty = globeInitialView([]);
  assert.equal(empty.centered, false);
  assert.equal(empty.mode, "orbit");
  assert.equal(empty.lon, GLOBE_DEFAULT_FACING_LON);
});

test("经度跨度跨 180° 不绕地球一圈", () => {
  assert.equal(globeLongitudeSpan([]), 0);
  assert.equal(globeLongitudeSpan([120]), 0);
  assert.ok(Math.abs(globeLongitudeSpan([170, -170]) - 20) < 1e-9);
  assert.ok(Math.abs(globeLongitudeSpan([0, 90, 180]) - 180) < 1e-9);
  assert.ok(Math.abs(globeLongitudeSpan([0, 10, 20]) - 20) < 1e-9);
});

test("摆动以质心为中心 ±35°，恢复时从当前角度反解相位", () => {
  assert.equal(GLOBE_SWAY_PERIOD_MS, 24_000);
  const center = 110 * DEG;
  const amplitude = GLOBE_SWAY_AMPLITUDE_DEG * DEG;
  assert.ok(
    Math.abs(globeSwayRotation(center, 0, amplitude) - normalizeGlobeRotation(center)) < 1e-12,
  );
  assert.ok(
    Math.abs(
      globeAngleDelta(
        center,
        globeSwayRotation(center, Math.PI / 2, amplitude),
      ) - amplitude,
    ) < 1e-9,
  );
  assert.ok(
    Math.abs(
      globeAngleDelta(
        center,
        globeSwayRotation(center, (3 * Math.PI) / 2, amplitude),
      ) + amplitude,
    ) < 1e-9,
  );

  // 24s 一周：6s 走 90° 相位。
  const advanced = advanceGlobeSwayPhase(0, 6, GLOBE_SWAY_PERIOD_MS);
  assert.ok(Math.abs(advanced - Math.PI / 2) < 1e-9);

  // 从任意当前角度反解相位：再代回去应回到同一角度。
  for (const phase of [0.3, 1.1, 2.4, 4.8, 6.0]) {
    const rotation = globeSwayRotation(center, phase, amplitude);
    const solved = globeSwayPhaseFor(rotation, center, amplitude, true);
    assert.ok(
      Math.abs(globeAngleDelta(rotation, globeSwayRotation(center, solved, amplitude))) < 1e-9,
      `phase ${phase}`,
    );
  }
});
