import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 点阵地球的源码契约。
 *
 * 纯几何 / 采样已经由 `globeProjection.test.mjs` 覆盖；这里只钉住那些
 * 一眼看不出来、但一回归就会破坏需求的东西：
 * - Hero 里确实只有一颗地球，三条迷你趋势线仍在；
 * - 地球不进无障碍树、不接收指针事件、没有点击下钻；
 * - 动画尊重 reduced-motion / 不可见 / 页签隐藏，并在卸载时清理；
 * - 颜色只从 CSS 变量读，不写死、不引入新依赖。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function read(relative) {
  return readFileSync(path.join(HERE, relative), "utf8");
}

const hero = read("status/Hero.tsx");
const globe = read("status/NodeGlobe.tsx");
const css = read("../index.css");
const pkg = JSON.parse(read("../../package.json"));

test("hero renders one dot globe and keeps all three mini charts", () => {
  assert.equal((hero.match(/<NodeGlobe/g) ?? []).length, 1);
  assert.equal((hero.match(/<HeroSparkline/g) ?? []).length, 3);
  const kinds = [...hero.matchAll(/<HeroSparkline\s+kind="(\w+)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(kinds, ["latency", "uptime", "rate"]);
  // KPI 数值字号在 lg 收一档，给左栏腾出空间；单位仍是 12px muted。
  assert.match(hero, /lg:text-\[24px\]/);
});

test("the globe is decorative: aria-hidden, no pointer events, no drill-down", () => {
  assert.match(globe, /aria-hidden="true"/);
  assert.match(globe, /pointer-events-none/);
  // 不画连线、不做点击下钻：没有点击处理、没有链接、没有按钮角色。
  assert.doesNotMatch(globe, /onClick|\bonPointer|\bhref=|<a\b|role="button"|tabIndex/);
  // 也没有文字标签 / tooltip。
  assert.doesNotMatch(globe, /<text\b|tooltip|\bPie\b/);
});

test("the globe reads theme colors once per theme change, never per frame", () => {
  assert.match(globe, /getComputedStyle\(document\.documentElement\)/);
  for (const variable of [
    "--globe-dot",
    "--globe-node",
    "--globe-ring",
    "--globe-outline",
    "--globe-warning",
  ]) {
    assert.ok(globe.includes(variable), `NodeGlobe 缺少 ${variable} 读取`);
  }
  assert.match(globe, /new MutationObserver/);
  assert.match(globe, /attributeFilter: \["class", "data-theme", "style"\]/);
  // 组件里不写死颜色：没有 hex / rgb / oklch 字面量。
  assert.doesNotMatch(
    globe,
    /#[0-9a-fA-F]{3,8}\b|rgba?\(|oklch\(/,
    "颜色必须走 CSS 变量",
  );
  assert.match(css, /--globe-dot: var\(--muted-foreground\)/);
  assert.match(css, /--globe-node: var\(--primary\)/);
  // 汇总节点呼吸环也走变量，不新增色相。
  assert.match(css, /--globe-ring: var\(--primary\)/);
  assert.match(
    css,
    /--globe-outline: color-mix\(in oklab, var\(--foreground\) 18%, transparent\)/,
  );
  // 亮色点阵加深到约 #a9aeb9：白底可辨，但不抢 KPI。
  assert.match(
    css,
    /\[data-theme="light"\][\s\S]{0,200}--globe-dot: oklch\(0\.75 0\.017 266\.2\)/,
  );
  // 旧版 28% 的轮廓像在卡片上画了一个圆，不能回来。
  assert.doesNotMatch(css, /var\(--foreground\) 28%/);
});

test("the dot field fades with depth and through a radial CSS mask", () => {
  assert.match(globe, /globeDepthAlpha\(point\.z\)/);
  assert.match(globe, /globeSamplesFromMask\(/);
  assert.match(globe, /new Path2D\(shape\.d\)/);
  assert.match(globe, /"evenodd"/);
  assert.match(globe, /mask-image|globe-fade/);
  assert.match(css, /mask-image: radial-gradient\(/);
  assert.match(css, /-webkit-mask-image: radial-gradient\(/);
  // 遮罩只在 ≥lg 生效；<lg 的静态块不裁切。
  assert.match(css, /@media \(min-width: 64rem\)[\s\S]{0,600}\.globe-fade/);
  assert.match(globe, /globe-fade/);
});

test("animation respects reduced motion, visibility and document.hidden", () => {
  assert.match(globe, /usePrefersReducedMotion\(\)/);
  assert.match(globe, /globeFacingLongitude\(nodes\)/);
  assert.match(globe, /new IntersectionObserver/);
  assert.match(globe, /document\.hidden/);
  assert.match(globe, /visibilitychange/);
  // 自转速度来自纯函数模块，不在组件里另写一个数字。
  assert.match(globe, /advanceGlobeRotation\(/);
  // 卸载清理 rAF / observer / 监听。
  assert.match(globe, /cancelAnimationFrame\(runtime\.raf\)/);
  assert.match(globe, /intersectionObserver\?\.disconnect\(\)/);
  assert.match(globe, /resizeObserver\?\.disconnect\(\)/);
  assert.match(globe, /themeObserver\.disconnect\(\)/);
  assert.match(globe, /removeEventListener\("visibilitychange"/);
});

test("the busiest country gets a light 2.4s breathing ring", () => {
  // 周期与相位来自纯函数模块，组件里不另写时间常数。
  assert.match(globe, /globeRingPulse\(time\)/);
  assert.match(globe, /GLOBE_BREATH_PERIOD_MS/);
  assert.match(globe, /globeSummaryCountry\(nodes\)/);
  assert.match(globe, /BREATH_RING_MAX_ALPHA \* \(1 - pulse\)/);
  // reduced-motion 下整圈不画，只给普通动效开启。
  assert.match(globe, /!reducedMotion && summary && runtime\.colors\.ring/);
  assert.match(globe, /data-globe-breathe/);
  assert.match(globe, /data-globe-breath-period/);
  assert.match(globe, /data-globe-summary/);
  // 环的颜色只来自 CSS 变量。
  assert.match(globe, /ring: read\("--globe-ring"\)/);
});

test("DPR is capped at 2 and the globe never renders a filled sphere", () => {
  assert.match(globe, /Math\.min\(2, Math\.max\(1, window\.devicePixelRatio/);
  // 轮廓是独立 DOM 圆环（28% foreground），不填充球体；点阵画布只负责点。
  assert.match(globe, /data-globe-outline/);
  assert.match(globe, /var\(--globe-outline\)/);
  const fillCircle = globe.match(/ctx\.arc\(cx, cy, radius[^)]*\)[\s\S]{0,40}ctx\.fill\(/);
  assert.equal(fillCircle, null, "球体不能被填充");
});

test("no new dependency is introduced for the globe", () => {
  for (const banned of [
    "three",
    "@react-three/fiber",
    "d3",
    "d3-geo",
    "topojson",
    "cobe",
    "globe.gl",
    "canvas",
  ]) {
    assert.equal(pkg.dependencies?.[banned], undefined, `unexpected dep ${banned}`);
    assert.equal(pkg.devDependencies?.[banned], undefined, `unexpected devDep ${banned}`);
  }
  // NodeGlobe 的裸包 import 只有 React；地理数据来自仓库里的 JSON。
  const bare = [...globe.matchAll(/^import[^;]*?from\s+"([^"]+)";/gm)]
    .map((match) => match[1])
    .filter((specifier) => !specifier.startsWith("@/"));
  assert.deepEqual([...new Set(bare)].sort(), ["react"]);
  assert.match(globe, /from "@\/lib\/worldMapPaths\.json"/);
});
