import assert from "node:assert/strict";
import test from "node:test";
import {
  GLOBE_ARC_ALPHA,
  GLOBE_ARC_DASH_PERIOD_MS,
  GLOBE_ARC_DASH_PX,
  GLOBE_ARC_GAP_PX,
  GLOBE_ARC_SEGMENTS,
  GLOBE_ARC_STROKE_PX,
  globeArcDashOffset,
  globeArcSamples,
  globeCountryNodes,
  globeMasterArcTargets,
} from "./globeProjection.ts";

const ONLINE = [
  { id: "jp-1", country_code: "JP", online: true, xray_running: true },
  { id: "cn-1", country_code: "CN", online: true, xray_running: true },
  { id: "sg-1", country_code: "SG", online: true, xray_running: true },
  { id: "us-1", country_code: "US", online: false, xray_running: false },
  { id: "de-1", country_code: "DE", online: true, xray_running: false },
];

const NODES = globeCountryNodes(ONLINE);

test("arc drawing parameters: 1.25px, 0.4 alpha, 8–12s dash cycle", () => {
  assert.equal(GLOBE_ARC_STROKE_PX, 1.25);
  assert.equal(GLOBE_ARC_ALPHA, 0.4);
  assert.ok(GLOBE_ARC_DASH_PERIOD_MS >= 8_000);
  assert.ok(GLOBE_ARC_DASH_PERIOD_MS <= 12_000);
  assert.ok(GLOBE_ARC_DASH_PX > 0);
  assert.ok(GLOBE_ARC_GAP_PX > 0);
  assert.ok(GLOBE_ARC_SEGMENTS >= 24);
});

test("arc targets are countries with any online node, other than the master", () => {
  assert.deepEqual(
    globeMasterArcTargets(NODES, "JP").map((node) => node.country),
    ["CN", "DE", "SG"],
  );
  // 大小写 / 空白都归一；主控自己的国家不出零长度弧。
  assert.deepEqual(
    globeMasterArcTargets(NODES, " jp ").map((node) => node.country),
    ["CN", "DE", "SG"],
  );
  // 整国离线不画；部分在线（DE 降级）仍连。
  assert.ok(!globeMasterArcTargets(NODES, "JP").some((node) => node.country === "US"));
  assert.ok(globeMasterArcTargets(NODES, "JP").some((node) => node.country === "DE"));
});

test("no master / unmapped master means no arcs at all", () => {
  for (const master of [null, undefined, "", "  ", "CHN", "1A", "ZZ"]) {
    assert.deepEqual(globeMasterArcTargets(NODES, master), []);
  }
});

test("offline or degraded-only fixtures have no arc targets", () => {
  const offline = globeCountryNodes([
    { id: "jp-1", country_code: "JP", online: true, xray_running: true },
    { id: "cn-1", country_code: "CN", online: false, xray_running: false },
    { id: "us-1", country_code: "US", online: false, xray_running: false },
  ]);
  assert.deepEqual(globeMasterArcTargets(offline, "JP"), []);

  const degraded = globeCountryNodes([
    { id: "jp-1", country_code: "JP", online: true, xray_running: true },
    { id: "cn-1", country_code: "CN", online: true, xray_running: false },
  ]);
  assert.equal(degraded.find((node) => node.country === "CN")?.status, "partial");
  assert.deepEqual(
    globeMasterArcTargets(degraded, "JP").map((node) => node.country),
    ["CN"],
  );
});

test("arc samples include both endpoints and stay on valid lon/lat", () => {
  const samples = globeArcSamples(139.7, 35.7, 116.4, 39.9, 24);
  assert.equal(samples.length, 25);
  const first = samples[0];
  const last = samples[samples.length - 1];
  assert.ok(Math.abs(first.lon - 139.7) < 0.01);
  assert.ok(Math.abs(first.lat - 35.7) < 0.01);
  assert.ok(Math.abs(last.lon - 116.4) < 0.01);
  assert.ok(Math.abs(last.lat - 39.9) < 0.01);
  for (const sample of samples) {
    assert.ok(Number.isFinite(sample.lon) && sample.lon >= -180 && sample.lon <= 180);
    assert.ok(Number.isFinite(sample.lat) && sample.lat >= -90 && sample.lat <= 90);
  }
});

test("arc samples handle antimeridian and reject invalid input", () => {
  const samples = globeArcSamples(170, 10, -170, 10, 32);
  assert.equal(samples.length, 33);
  // 跨 180° 经线时大圆会经过高纬，而不是在 ±180 处跳变。
  assert.ok(samples.some((sample) => sample.lat > 10));
  assert.ok(samples.every((sample) => Math.abs(sample.lon) <= 180));

  assert.deepEqual(globeArcSamples(Number.NaN, 0, 10, 10, 8), []);
  assert.deepEqual(globeArcSamples(0, 0, 0, 0, 8), []);
  assert.deepEqual(globeArcSamples(0, 0, 10, 10, 0), []);
});

test("dash offset cycles once per period and is static at zero", () => {
  const pattern = GLOBE_ARC_DASH_PX + GLOBE_ARC_GAP_PX;
  assert.equal(globeArcDashOffset(0), 0);
  assert.equal(globeArcDashOffset(GLOBE_ARC_DASH_PERIOD_MS), 0);
  assert.ok(
    Math.abs(globeArcDashOffset(GLOBE_ARC_DASH_PERIOD_MS / 2) + pattern / 2) <
      1e-9,
  );
  assert.equal(globeArcDashOffset(Number.NaN), 0);
  assert.equal(globeArcDashOffset(1000, 0), 0);
});
