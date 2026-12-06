import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 页头点阵地球的源码契约。
 *
 * 纯几何 / 采样 / 状态聚合 / 拖拽角度已经由 `globeProjection.test.mjs`
 * 覆盖；这里只钉住那些一眼看不出来、但一回归就会破坏需求的东西：
 * - Hero 里确实只有一颗地球，四条迷你趋势线仍在；
 * - 状态语义：在线深灰蓝实心、降级同色空心、离线红色实心；没有绿色、
 *   没有 success / warning 状态色，也没有呼吸环 / 光晕 / 装饰点；
 * - 陆地点阵是中性色，球心透明度 0.52，点大小与透明度按到球心距离余弦
 *   衰减，再叠一层左上光源；
 * - 球体有极淡径向渐变底色 + 1px、0.15 透明度的蓝灰球缘；
 * - 同国家多台只画一个点，数量 > 1 时写数字，1 台不写；
 * - 悬停暂停自转，拖拽松手 3 秒后才恢复（悬停 / chip 聚焦时继续暂停）；
 * - 悬停卡片保留名称 / 延迟 / 状态；
 * - 图例说明实心 / 空心 / 红点，中英双语；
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
const zh = read("../i18n/zh-CN.ts");
const en = read("../i18n/en.ts");

/** index.css 里只属于地球的那一段：别把全站的 success / warning 扫进来。 */
const globeCss = css.slice(
  css.indexOf("探针页页头的点阵地球"),
  css.indexOf("页头 KPI 卡片：向右溶解"),
);

test("hero renders one dot globe and keeps all four mini charts", () => {
  assert.equal((hero.match(/<NodeGlobe/g) ?? []).length, 1);
  assert.equal((hero.match(/<HeroSparkline/g) ?? []).length, 4);
  const kinds = [...hero.matchAll(/<HeroSparkline\s+kind="(\w+)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(kinds, ["latency", "uptime", "rate", "traffic"]);
  // KPI 数值字号在 lg 收一档；单位仍是 12px muted。
  assert.match(hero, /lg:text-\[24px\]/);
});

test("the globe is decorative and pointer-driven: no clicks, no drill-down", () => {
  assert.match(globe, /aria-hidden="true"/);
  // 点阵画布本身不接指针事件，拖拽 / 命中由外层 disc 统一处理。
  assert.match(globe, /data-globe-canvas[\s\S]{0,160}pointer-events-none/);
  // 没有点击、链接、按钮角色，也没有 Tab 焦点。
  assert.doesNotMatch(
    globe,
    /onClick|addEventListener\("click"|\bhref=|<a\b|role="button"|tabIndex/,
  );
  // 交互是悬停 + 拖拽旋转，并在卸载时清理。
  assert.match(globe, /addEventListener\("pointerenter"/);
  assert.match(globe, /addEventListener\("pointermove"/);
  assert.match(globe, /addEventListener\("pointerleave"/);
  assert.match(globe, /removeEventListener\("pointerenter"/);
  assert.match(globe, /removeEventListener\("pointermove"/);
  assert.match(globe, /removeEventListener\("pointerleave"/);
});

test("three states: online solid, degraded hollow, offline red; no green and no halo", () => {
  // 颜色只来自 CSS 变量，成对定义。
  for (const variable of [
    "--globe-dot",
    "--globe-online",
    "--globe-partial",
    "--globe-offline",
    "--globe-online-ink",
    "--globe-offline-ink",
    "--globe-knockout",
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

  // 在线 / 降级同色，离线红；不再引用 success / warning 面积色。
  assert.match(css, /--globe-online: #9aa8bd/);
  assert.match(css, /--globe-online: #334155/);
  assert.match(
    css,
    /--globe-partial: #334155/,
  );
  assert.match(css, /--globe-offline: var\(--destructive-fill\)/);
  assert.doesNotMatch(globeCss, /var\(--success-fill\)/);
  assert.doesNotMatch(globeCss, /var\(--warning-fill\)/);
  assert.doesNotMatch(globeCss, /#10b981|#f59e0b/);
  assert.doesNotMatch(globe, /success-fill|warning-fill/);

  // 形状：实心 fill、空心 stroke；聚合数字有独立对比色。
  assert.match(globe, /const isHollow = node\.status === "partial"/);
  assert.match(globe, /const fill = isHollow/);
  assert.match(globe, /const ring = isHollow \? runtime\.colors\.partial : null/);
  assert.match(globe, /ctx\.strokeStyle = ring/);
  assert.match(globe, /ctx\.fillStyle = fill/);
  // 不能把 success / warning 的 Badge 重新引回来。
  assert.doesNotMatch(globe, /bg-success-fill|bg-warning-fill|text-success|text-warning/);

  // 呼吸环 / 光晕 / 装饰小点本轮全部删除。
  assert.doesNotMatch(globe, /globeRingPulse|GLOBE_BREATH|BREATH_RING|data-globe-breathe|globe-glow|data-globe-glow/);
  assert.doesNotMatch(globeCss, /\.globe-glow|--globe-ring/);
  assert.doesNotMatch(globe, /runtime\.colors\.status/);

  // 三态形状挂到 DOM，验收脚本不用从像素猜。
  assert.match(globe, /data-globe-node-shape-online="solid"/);
  assert.match(globe, /data-globe-node-shape-partial="hollow"/);
  assert.match(globe, /data-globe-node-shape-offline="solid"/);
});

test("the dot field has cosine falloff, 0.52 centre alpha, a left-top light and a rim", () => {
  assert.match(globe, /globeRadialFalloff\(offset\.x, offset\.y, radius\)/);
  assert.match(globe, /globeDotSize\(falloff\)/);
  assert.match(globe, /globeLightFactor\(offset\.x, offset\.y, radius\)/);
  assert.match(globe, /globeDotAlpha\(offset\.x, offset\.y, radius\)/);
  assert.match(globe, /data-globe-dot-alpha=\{GLOBE_DOT_CENTER_ALPHA\}/);
  assert.match(globe, /data-globe-dot-edge-scale=\{GLOBE_DOT_EDGE_SCALE\}/);
  assert.match(globe, /data-globe-light-strength=\{GLOBE_LIGHT_STRENGTH\}/);
  // 点阵仍是中性色，不按国家状态整片染色。
  assert.doesNotMatch(globe, /statusByIndex|groupColors|DOT_GROUP_COUNT/);
  assert.match(globe, /runtime\.colors\.dot/);
  assert.match(globe, /DOT_ALPHA_BUCKETS/);

  // 球体：极淡径向渐变圆盘 + 1px、0.15 透明度的蓝灰球缘。
  assert.match(globe, /data-globe-base/);
  assert.match(globe, /className="globe-base pointer-events-none absolute inset-0 rounded-full"/);
  assert.match(globeCss, /\.globe-base[\s\S]{0,240}radial-gradient/);
  assert.match(css, /--globe-disc: #1b2230/);
  assert.match(
    css,
    /\[data-theme="light"\][\s\S]{0,800}--globe-disc: #eef1f8/,
  );
  assert.match(globe, /data-globe-rim/);
  assert.match(globeCss, /\.globe-rim[\s\S]{0,160}border: 1px solid var\(--globe-rim\)/);
  assert.match(globeCss, /\.globe-rim[\s\S]{0,200}opacity: 0\.15/);

  // 边缘由画布衰减 + CSS 遮罩共同负责。
  assert.match(css, /mask-image: radial-gradient\(/);
  assert.match(css, /-webkit-mask-image: radial-gradient\(/);
  assert.match(globe, /globe-fade/);
});

test("aggregation: one marker per country, count only when total > 1", () => {
  assert.match(globe, /globeCountryNodes\(servers\)/);
  assert.match(globe, /globeNodeMarkerRadius\(node\.total\)/);
  assert.match(globe, /const aggregated = node\.total > 1/);
  assert.match(globe, /const AGGREGATE_FONT_PX = 11/);
  assert.match(globe, /ctx\.fillText\(String\(node\.total\)/);
  assert.match(globe, /data-globe-aggregated=/);
  // 1 台时没有数字：数字只在 aggregated 分支里画。
  const aggregatedBlock = globe.slice(
    globe.indexOf("if (aggregated) {"),
    globe.indexOf("    };\n", globe.indexOf("if (aggregated) {")),
  );
  assert.ok(aggregatedBlock.length > 0, "没有找到聚合数字分支");
  assert.match(aggregatedBlock, /fillText/);
  // 命中半径也按聚合后的标记计算，不然大圆点边缘点不到。
  assert.match(globe, /const reach = globeNodeMarkerRadius\(node\.total\) \+ NODE_HIT_SLOP/);
});

test("hover pauses the spin; drag resumes only after three seconds", () => {
  assert.match(globe, /const onPointerEnter =/);
  assert.match(globe, /runtime\.hovering = true/);
  assert.match(globe, /runtime\.hovering = false/);
  assert.match(globe, /setHovering\(true\)/);
  assert.match(globe, /setHovering\(false\)/);
  // hover / drag / focus 都通过 autoPausedRef + runtime.hovering 暂停自转。
  const start = globe.slice(
    globe.indexOf("const start = () => {"),
    globe.indexOf("/** 拖拽中的一次性重绘"),
  );
  assert.match(start, /runtime\.hovering/);
  assert.match(start, /autoPausedRef\.current/);
  // 松手 3 秒；计时器 + resumeAt 都在这一层。
  assert.match(globe, /const runtime = \{[\s\S]{0,900}resumeAt: 0/);
  assert.match(globe, /runtime\.resumeAt = nowMs\(\) \+ GLOBE_DRAG_RESUME_MS/);
  assert.match(globe, /window\.setTimeout/);
  assert.match(globe, /window\.clearTimeout/);
  assert.match(globe, /data-globe-resume-ms=\{GLOBE_DRAG_RESUME_MS\}/);
  assert.match(globe, /data-globe-hover=\{hovering \? "true" : "false"\}/);
  // 卸载时清掉计时器。
  assert.match(
    globe,
    /runtime\.disposed = true;[\s\S]{0,260}window\.clearTimeout\(runtime\.resumeTimer\)/,
  );
});

test("the hover card keeps name, latency and status for at most three nodes", () => {
  assert.match(globe, /role="tooltip"/);
  assert.match(globe, /data-globe-tooltip\b/);
  assert.match(globe, /data-globe-tooltip-name/);
  assert.match(globe, /data-globe-tooltip-counts/);
  assert.match(globe, /data-globe-tooltip-status-line/);
  assert.match(globe, /data-globe-tooltip-status-badge/);
  assert.match(globe, /data-globe-tooltip-tone=\{tip\.status\}/);
  assert.match(globe, /data-globe-tooltip-separator/);
  assert.match(globe, /data-globe-tooltip-nodes/);
  assert.match(globe, /data-globe-tooltip-node-name/);
  assert.match(globe, /data-globe-tooltip-node-latency/);
  assert.match(globe, /data-globe-tooltip-node-state/);
  assert.match(globe, /node\.latencyMs === null \? "—" : `\$\{node\.latencyMs\} ms`/);
  assert.match(globe, /tip\.nodes\.map\(\(node\) =>/);
  // 顺序：国家名 + 状态 Badge → 分隔线 → 台数 → 节点行。
  assert.ok(
    globe.indexOf("data-globe-tooltip-name") <
      globe.indexOf("data-globe-tooltip-status-line"),
  );
  assert.ok(
    globe.indexOf("data-globe-tooltip-status-line") <
      globe.indexOf("data-globe-tooltip-separator"),
  );
  assert.ok(
    globe.indexOf("data-globe-tooltip-separator") <
      globe.indexOf("data-globe-tooltip-counts"),
  );
  assert.ok(
    globe.indexOf("data-globe-tooltip-counts") <
      globe.indexOf("data-globe-tooltip-nodes"),
  );
  // 命中与绘制共用同一套投影，热区不会和画面错位。
  assert.match(globe, /const hitTest =/);
  assert.ok(
    (globe.match(/globeDiscOffset\(point, radius\)/g) ?? []).length >= 3,
    "绘制与命中都要走 globeDiscOffset",
  );
  // 旋转时按节流重新判定，不把 tooltip 停在已经转走的国家上。
  assert.match(globe, /const HOVER_RECHECK_MS = 180/);
  // 离开球面立即收起。
  assert.match(globe, /onPointerLeave[\s\S]{0,160}setTip\(null\)/);
  // tooltip 不接指针事件，不挡球本身。
  assert.match(globe, /pointer-events-none absolute z-20/);
});

test("both locales carry the three-state legend and the hint", () => {
  for (const source of [zh, en]) {
    for (const key of [
      "globeHint",
      "globeHintAria",
      "globeTotal",
      "globeOnline",
      "globeOffline",
      "globeStatusOnline",
      "globeStatusPartial",
      "globeStatusOffline",
      "globeLegendOnline",
      "globeLegendPartial",
      "globeLegendOffline",
    ]) {
      assert.ok(source.includes(`${key}:`), `缺少 i18n 键 ${key}`);
    }
    assert.ok(!source.includes("globeDragHint"), "globeDragHint 应已删除");
    assert.ok(!source.includes("globeDragHintShort"), "globeDragHintShort 应已删除");
  }
  // 图例正文说明聚合数字，三态逐行给出。
  assert.match(zh, /一个点代表一个国家或地区，数字是节点数/);
  assert.match(zh, /globeLegendOnline: "实心 = 在线"/);
  assert.match(zh, /globeLegendPartial: "空心 = 降级"/);
  assert.match(zh, /globeLegendOffline: "红点 = 离线"/);
  assert.match(zh, /globeStatusOnline: "在线"/);
  assert.match(zh, /globeStatusPartial: "降级"/);
  assert.match(zh, /globeStatusOffline: "离线"/);
  assert.match(en, /One dot per country or region/);
  assert.match(en, /globeLegendOnline: "Solid = online"/);
  assert.match(en, /globeLegendPartial: "Hollow = degraded"/);
  assert.match(en, /globeLegendOffline: "Red = offline"/);
  assert.match(en, /globeStatusOnline: "Online"/);
  assert.match(en, /globeStatusPartial: "Degraded"/);
  assert.match(en, /globeStatusOffline: "Offline"/);

  // Hero 的 `?` 图例把三态做成三行，并带形状标记。
  assert.match(hero, /data-globe-legend="online"[\s\S]{0,160}data-globe-legend-shape="solid"/);
  assert.match(hero, /data-globe-legend="partial"[\s\S]{0,160}data-globe-legend-shape="hollow"/);
  assert.match(hero, /data-globe-legend="offline"[\s\S]{0,160}data-globe-legend-shape="solid"/);
  assert.match(hero, /globe-mark globe-mark-online/);
  assert.match(hero, /globe-mark globe-mark-partial/);
  assert.match(hero, /globe-mark globe-mark-offline/);
  assert.match(hero, /t\("publicStatus\.hero\.globeLegendOnline"\)/);
  assert.match(hero, /t\("publicStatus\.hero\.globeLegendPartial"\)/);
  assert.match(hero, /t\("publicStatus\.hero\.globeLegendOffline"\)/);
  // 图例三行不能再用 success / warning 面积色；Hero 其它位置的状态点不算。
  const legend = hero.slice(
    hero.indexOf('data-globe-legend="online"'),
    hero.indexOf("</TooltipContent>"),
  );
  assert.doesNotMatch(legend, /bg-success-fill|bg-warning-fill|text-success|text-warning/);
  // 旧的「x 个国家 · y 台节点」注记已被图例取代。
  assert.ok(!zh.includes("globeCaption"));
  assert.ok(!en.includes("globeCaption"));
  assert.match(hero, /t\("publicStatus\.hero\.globeHint"\)/);
  // `?` 是 24px 圆形按钮，位于地区分布行末。
  assert.match(hero, /data-slot="hero-region-hint"/);
  assert.match(hero, /data-globe-hint-placement="region-row"/);
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /CircleHelpIcon/);
  assert.match(hero, /-my-1 size-6 shrink-0 rounded-full/);
  assert.match(hero, /hover:bg-muted\/60 hover:text-foreground/);
  assert.match(hero, /max-sm:min-h-6 max-sm:min-w-6/);
  const hintTrigger = hero.slice(
    hero.indexOf('data-slot="hero-region-hint"'),
    hero.indexOf("</TooltipTrigger>"),
  );
  assert.doesNotMatch(hintTrigger, /data-globe-hint-text/);
  assert.doesNotMatch(hintTrigger, /\{t\(/);
  assert.match(hero, /<TooltipProvider/);
  assert.match(hero, /<TooltipTrigger asChild>/);
  assert.match(hero, /<TooltipContent/);
  // 球框里不能再出现悬浮 `?`；绝对定位的版本也不能回来。
  assert.doesNotMatch(hero, /data-slot="hero-globe-hint"/);
  assert.doesNotMatch(hero, /className="absolute top-0 right-0/);
  assert.doesNotMatch(hero, /absolute right-2 bottom-2/);
  assert.doesNotMatch(hero, /Rotate3dIcon/);
});

test("DPR is capped at 2 and the sphere has no fill, no card and no outline", () => {
  assert.match(globe, /Math\.min\(2, Math\.max\(1, window\.devicePixelRatio/);
  // 不填充整个球体（只有节点 / 点阵是的小圆）。
  const fillCircle = globe.match(
    /ctx\.arc\(cx, cy, radius[^)]*\)[\s\S]{0,40}ctx\.fill\(/,
  );
  assert.equal(fillCircle, null, "球体不能被填充");
  // 没有旧版 primary 光晕，也不画球体轮廓线。
  assert.doesNotMatch(globe, /data-globe-glow|globe-glow/);
  assert.doesNotMatch(css, /\.globe-glow/);
  assert.doesNotMatch(css, /--globe-outline/);
  assert.doesNotMatch(globe, /data-globe-outline/);
  // 球体是底色圆盘 + 1px 球缘，不是卡片材质。
  assert.match(globe, /data-globe-base/);
  assert.match(globe, /data-globe-rim/);
});

test("reduced motion keeps the globe draggable but never auto-rotates", () => {
  const start = globe.slice(
    globe.indexOf("const start = () => {"),
    globe.indexOf("/** 拖拽中的一次性重绘"),
  );
  assert.ok(start.length > 0, "没有找到 start()");
  assert.match(start, /reducedMotion/);
  assert.match(
    globe,
    /if \(!hasDraggedRef\.current && !positionedRef\.current\) \{/,
  );
  const pointerDown = globe.slice(
    globe.indexOf("const onPointerDown ="),
    globe.indexOf("const onPointerMove ="),
  );
  assert.doesNotMatch(pointerDown, /reducedMotion/);
  assert.match(globe, /data-globe-mode=\{reducedMotion \? "static" : "spin"\}/);
});

test("animation respects visibility and document.hidden and cleans up", () => {
  assert.match(globe, /usePrefersReducedMotion\(\)/);
  assert.match(globe, /globeFacingLongitude\(nodes\)/);
  assert.match(globe, /new IntersectionObserver/);
  assert.match(globe, /document\.hidden/);
  assert.match(globe, /visibilitychange/);
  assert.match(globe, /advanceGlobeRotation\(/);
  assert.match(globe, /data-globe-rotation-speed=\{GLOBE_ROTATION_SPEED\}/);
  assert.match(globe, /const positionedRef = useRef\(false\)/);
  assert.match(
    globe,
    /if \(!hasDraggedRef\.current && !positionedRef\.current\) \{[\s\S]{0,220}rotationRef\.current = normalizeGlobeRotation\(facingLon \* DEG\)/,
  );
  // 卸载清理 rAF / observer / 监听 / 恢复计时器。
  assert.match(globe, /cancelAnimationFrame\(runtime\.raf\)/);
  assert.match(globe, /intersectionObserver\?\.disconnect\(\)/);
  assert.match(globe, /resizeObserver\?\.disconnect\(\)/);
  assert.match(globe, /themeObserver\.disconnect\(\)/);
  assert.match(globe, /removeEventListener\("visibilitychange"/);
  assert.match(globe, /window\.clearTimeout\(runtime\.resumeTimer\)/);
});

test("each land sample is still attributed to a country for continent focus only", () => {
  // 图集仍用于「聚焦某大洲时压暗其它陆地点」，但不再给陆地点染状态色。
  assert.match(globe, /const COUNTRY_COLOR_TABLE = globeCountryColorTable\(COUNTRY_CODES\)/);
  assert.match(globe, /function buildCountryAtlas\(/);
  assert.match(globe, /globeSamplesCountryIndices\(samples, atlas, ATLAS_SAMPLE_RADIUS\)/);
  assert.match(globe, /const continentByIndex = coloring\.countries\.map/);
  assert.match(globe, /const dimFor = \(countryIndex: number\)/);
  assert.match(globe, /globeDotAlpha\(offset\.x, offset\.y, radius\) \* dimFor\(countryIndex\)/);
  // 节点仍然画在点阵之上；没有呼吸环。
  assert.ok(
    globe.indexOf("// 节点：") < globe.indexOf("    const frame ="),
    "节点必须画在点阵之后、帧循环之前",
  );
  assert.doesNotMatch(globe, /runtime\.colors\.status/);
});

test("continent focus tweens 600ms, dims other continents and yields to drag", () => {
  assert.match(globe, /export interface GlobeFocus/);
  assert.match(globe, /globeFacingView\(next\.lon, next\.lat\)/);
  assert.match(globe, /globeTweenRotation\(/);
  assert.match(globe, /globeEaseOut\(/);
  assert.match(globe, /GLOBE_FOCUS_MS/);
  assert.match(globe, /GLOBE_FOCUS_DIM_ALPHA/);
  assert.match(globe, /const continentByIndex = coloring\.countries\.map/);
  assert.match(globe, /const dimFor = \(countryIndex: number\)/);
  assert.match(globe, /data-globe-focus-continent/);
  assert.match(globe, /data-globe-focus-dim-alpha=\{GLOBE_FOCUS_DIM_ALPHA\}/);
  assert.match(globe, /data-globe-focus-ms=\{GLOBE_FOCUS_MS\}/);
  assert.match(globe, /useEffect\(\(\) => \{\s*applyFocusRef\.current\(focus\);/);
  const pointerDown = globe.slice(
    globe.indexOf("const onPointerDown ="),
    globe.indexOf("const onPointerMove ="),
  );
  assert.match(pointerDown, /tweenRef\.current = null/);
  assert.match(pointerDown, /inertiaRef\.current = null/);
  const applyFocus = globe.slice(
    globe.indexOf("const applyFocus ="),
    globe.indexOf("applyFocusRef.current = applyFocus"),
  );
  assert.match(applyFocus, /if \(drag\.active\) \{/);
  assert.match(globe, /const resumeSpinWhenIdle = \(\) => \{/);
  assert.match(globe, /focusRef\.current !== null/);
});

test("pointer drag rotates the globe, clamps pitch and feeds inertia", () => {
  assert.match(globe, /globeDragRotation\(/);
  assert.match(globe, /globeDragPitch\(/);
  assert.match(globe, /GLOBE_PITCH_LIMIT_DEG/);
  assert.match(globe, /globeRotationVelocity\(/);
  assert.match(globe, /globeInertiaStep\(/);
  assert.match(globe, /GLOBE_INERTIA_WINDOW_MS/);
  assert.match(globe, /GLOBE_INERTIA_MAX_MS/);
  assert.match(globe, /GLOBE_INERTIA_DECAY/);
  assert.match(globe, /addEventListener\("pointerdown"/);
  assert.match(globe, /addEventListener\("pointerup"/);
  assert.match(globe, /addEventListener\("pointercancel"/);
  assert.match(globe, /setPointerCapture\(event\.pointerId\)/);
  assert.match(globe, /releasePointerCapture\(event\.pointerId\)/);
  assert.match(globe, /samples\.push\(\{ rotationRad/);
  assert.match(globe, /requestAnimationFrame\(\(\) => \{[\s\S]{0,120}draw\(\);/);
  assert.match(globe, /cursor-grabbing/);
  assert.match(globe, /cursor-grab/);
  assert.match(globe, /touch-none/);
  for (const attribute of [
    "data-globe-auto",
    "data-globe-pitch-limit",
    "data-globe-dragging",
    "data-globe-inertia-max-ms",
    "data-globe-inertia-decay",
    "data-globe-focus-continent",
    "data-globe-focus-dim-alpha",
  ]) {
    assert.ok(globe.includes(attribute), `缺少 ${attribute}`);
  }
  assert.match(globe, /root\.dataset\.globeRotation/);
  assert.match(globe, /root\.dataset\.globePitch/);
  assert.match(globe, /root\.dataset\.globeInertia/);
  assert.match(globe, /root\.dataset\.globeInertiaVelocity/);
  assert.match(globe, /GLOBE_TILT_DEG \+ pitchRef\.current/);
  assert.doesNotMatch(globe, /addEventListener\("click"/);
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
  const bare = [...globe.matchAll(/^import[^;]*?from\s+"([^"]+)";/gm)]
    .map((match) => match[1])
    .filter((specifier) => !specifier.startsWith("@/"));
  assert.deepEqual([...new Set(bare)].sort(), ["react"]);
  assert.match(globe, /from "@\/lib\/worldMapPaths\.json"/);
});
