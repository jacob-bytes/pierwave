import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 主控位置的源码契约。
 *
 * 纯逻辑（字段支持探测、校验、错误 code 映射、PATCH 片段）由
 * `lib/masterLocation.test.mjs` 覆盖；连线几何由
 * `lib/globeMasterArcs.test.mjs` 覆盖。这里钉住「设置页确实提交了这些键」
 * 和「地球确实按主控国家画线」这两件容易在重构里丢掉的事。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function read(relative) {
  return readFileSync(path.join(HERE, relative), "utf8");
}

const settings = read("../pages/Settings.tsx");
const section = read("settings/MasterLocationSection.tsx");
const globe = read("status/NodeGlobe.tsx");
const hero = read("status/Hero.tsx");

test("settings renders the master location section inside the general form", () => {
  assert.match(settings, /<MasterLocationSection/);
  assert.match(settings, /form=\{form\}/);
  assert.match(settings, /initial=\{initial\}/);
  assert.match(settings, /saving=\{updateSettings\.isPending\}/);
  // 插在公开状态页之后、对外信息之前，且仍是同一个常规表单（底部保存栏）。
  const statusIndex = settings.indexOf("<PublicStatusCard");
  const masterIndex = settings.indexOf("<MasterLocationSection");
  const contactIndex = settings.indexOf("<PublicContactSection");
  assert.ok(statusIndex >= 0 && masterIndex > statusIndex && contactIndex > masterIndex);
  assert.match(settings, /id="settings-general-form"/);
});

test("master location form values load, submit and map backend errors", () => {
  for (const key of [
    "master_country_override",
    "master_geo_auto",
    "master_geo_url",
    "public_master_location",
  ]) {
    assert.match(settings, new RegExp(`${key}:`), `missing ${key}`);
  }
  assert.match(settings, /masterLocationPatch\(values, masterSupported\)/);
  assert.match(settings, /masterLocationSupported\(initial\)/);
  assert.match(settings, /masterLocationError\(error\)/);
  assert.match(settings, /validation\.masterCountryCode/);
  assert.match(settings, /validation\.masterGeoUrl/);
  // 只读探测结果不进入提交片段：PATCH 由后端的只读键维护。
  assert.doesNotMatch(
    settings,
    /master_country_detected:\s*values/,
    "detected country must never be submitted",
  );
});

test("section shows detected result, searchable override, two switches and endpoint", () => {
  assert.match(section, /settings\.masterLocation\.detected/);
  assert.match(section, /settings\.masterLocation\.notDetected/);
  assert.match(section, /data-slot="settings-master-detected"/);
  assert.match(section, /<CountrySelect/);
  assert.match(section, /searchPlaceholder=/);
  assert.match(section, /clearLabel=/);
  assert.match(section, /id="settings-master-country-override"/);
  assert.match(section, /id="settings-public-master-location"/);
  assert.match(section, /id="settings-master-geo-auto"/);
  assert.match(section, /id="settings-master-geo-url"/);
  // 公开开关默认关：读取时以 false 兜底。
  assert.match(settings, /public_master_location: settingsFlag\(items\.public_master_location, false\)/);
  // 公开说明与自动探测依赖关系都有文案。
  assert.match(section, /settings\.masterLocation\.publicNote/);
  assert.match(section, /settings\.masterLocation\.autoHint/);
  assert.match(section, /disabled=\{saving \|\| !supported \|\| !auto\}/);
  // 旧后端：整块降级成提示，不渲染一个看起来能用的表单。
  assert.match(section, /masterLocationSupported\(initial\)/);
  assert.match(section, /settings\.masterLocation\.unsupported/);
});

test("hero passes the public master country and the globe draws arcs below markers", () => {
  assert.match(hero, /masterCountry=\{summary\.master_country_code \?\? null\}/);
  assert.match(globe, /masterCountry\?: string \| null/);
  assert.match(globe, /globeMasterArcTargets\(nodes, masterCountry\)/);
  assert.match(globe, /globeArcSamples\(/);
  assert.match(globe, /globeArcDashOffset\(/);
  assert.match(globe, /GLOBE_ARC_ALPHA/);
  assert.match(globe, /GLOBE_ARC_STROKE_PX/);
  assert.match(globe, /setLineDash\(\[dash, gap\]\)/);
  assert.match(globe, /reducedMotion\s*\n?\s*\? 0/);
  assert.match(globe, /data-globe-arcs=\{arcTargets\.length\}/);
  assert.match(globe, /data-globe-arc-alpha=\{GLOBE_ARC_ALPHA\}/);
  assert.match(globe, /data-globe-arc-dash-period-ms=\{GLOBE_ARC_DASH_PERIOD_MS\}/);
  assert.match(globe, /data-globe-arc-motion=\{reducedMotion \? "static" : "flow"\}/);

  // 绘制顺序：陆地点阵 → 主控连线 → 节点标记。弧线不能盖住标记。
  const dots = globe.indexOf("// 陆地点阵");
  const arcs = globe.indexOf("// 主控连线：从主控国家质心");
  const markers = globe.indexOf("// 节点：一个国家");
  assert.ok(dots >= 0 && arcs > dots && markers > arcs, "arcs must sit above dots and below markers");
});
