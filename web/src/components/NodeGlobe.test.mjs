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
 * - 球体是「球」而不是圆图标：左上 35%/28% 径向渐变、双向内阴影、
 *   `0 24px 40px -24px` 柔和落影、左上白色高光椭圆；没有 1px 均匀球缘、
 *   点阵不套 mask；
 * - 陆地点阵用 Fibonacci 等面积取点，亮色 0.25–0.7 / 暗色 0.5–0.9，
 *   点大小 / 透明度按余弦衰减，再叠一层左上光源；
 * - 标记只有三态：在线蓝色实心点 7px、部分离线蓝色空心圈 9px、离线红色
 *   实心点 7px；聚合只加 10px 数字徽标；只有红点有呼吸脉冲，球缘按 cos 角
 *   缩小并淡出（cos < 0.25 → 0）；屏幕空间过近时垂直轻推；
 * - 固定轴倾角 18°，北半球朝观众，投影 / 拖拽 / 命中共用同一个 tilt；
 * - 同国家多台只画一个点，数量 > 1 时写数字，1 台不写；
 * - 悬停暂停自转，拖拽松手 3 秒后才恢复（悬停 / chip 聚焦时继续暂停）；
 * - 悬停卡片保留名称 / 延迟 / 状态；
 * - 图例说明在线 / 异常 / 离线，中英双语；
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

test("marker states: filled dot online, hollow ring partial, red dot offline", () => {
  // 颜色只来自 CSS 变量，成对定义。
  for (const variable of [
    "--globe-dot",
    "--globe-dot-center-alpha",
    "--globe-dot-edge-alpha",
    "--globe-marker-online",
    "--globe-marker-partial",
    "--globe-marker-fill",
    "--globe-marker-stroke",
    "--globe-marker-ink",
    "--globe-marker-halo",
    "--globe-marker-abnormal",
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

  // 语义纯函数仍用历史键名 blue/red 表示「实心点 / 空心圈 / 红点」；
  // 具体颜色由 CSS token 按主题决定（亮色在线绿、部分离线琥珀，暗色品牌蓝）。
  assert.match(globe, /globeMarkerStyle\(node\)/);
  assert.match(globe, /style\.stroke === "blue"/);
  assert.match(globe, /style\.fill === "blue"/);
  assert.match(globe, /style\.fill === "red"/);
  assert.match(globe, /style\.strokeWidth/);
  assert.match(globe, /style\.count > 0/);
  // 不再有「降级 / 异常聚合 = 红边」的旧分支。
  assert.doesNotMatch(globe, /const abnormal = node\.offline > 0 \|\| node\.degraded > 0/);
  assert.doesNotMatch(globe, /const offlineOnly = node\.status === "offline"/);
  assert.doesNotMatch(globe, /const isHollow = node\.status === "partial"/);
  assert.doesNotMatch(globe, /runtime\.colors\.online|runtime\.colors\.partial/);
  assert.doesNotMatch(globe, /knockout|onlineInk|offlineInk/);
  assert.doesNotMatch(globe, /bg-success-fill|bg-warning-fill|text-success|text-warning/);
  assert.doesNotMatch(globe, /success-fill|warning-fill/);

  // 只有红点有呼吸脉冲；旧的光晕环 / 装饰小点仍然不存在。
  assert.match(globe, /style\.shape === "offline" && !reducedMotion/);
  assert.match(globe, /data-globe-marker-pulse=\{reducedMotion \? "off" : "offline-only"\}/);
  assert.doesNotMatch(globe, /globeRingPulse|GLOBE_BREATH|BREATH_RING|data-globe-breathe|globe-glow|data-globe-glow/);
  assert.doesNotMatch(globeCss, /\.globe-glow|--globe-ring/);

  // 形状挂到 DOM，验收脚本不用从像素猜。
  assert.match(globe, /data-globe-node-shape-online="blue-dot"/);
  assert.match(globe, /data-globe-node-shape-partial="blue-ring"/);
  assert.match(globe, /data-globe-node-shape-offline="red-dot"/);
  assert.match(globe, /data-globe-node-count="aggregate-badge-10px"/);
  assert.match(globe, /data-globe-marker-aggregate-font=\{GLOBE_AGGREGATE_FONT_PX\}/);
  // 左上蓝色边缘光：只出现在暗色，且是环状 mask 的一段弧，不是均匀描边。
  assert.match(globe, /data-globe-rim-light/);
  assert.match(globeCss, /\.globe-rim-light[\s\S]{0,420}mask-image: radial-gradient/);
  assert.match(css, /--globe-rim-light: #60a5fa/);
  assert.match(css, /--globe-rim-light: transparent/);
});

test("the sphere has radial shading, inner shadows, a sheen and no uniform rim", () => {
  // 球底：左上 35%/28% 的径向渐变，亮色白 → 冷白 → 浅蓝灰。
  assert.match(globeCss, /\.globe-base[\s\S]{0,260}radial-gradient\([\s\S]{0,120}35% 28%/);
  assert.match(css, /--globe-surface-center: #ffffff/);
  assert.match(css, /--globe-surface-mid: #f3f5fb/);
  assert.match(css, /--globe-surface-edge: #e3e8f4/);
  // 暗色比上一版提亮一档，不是直接反相。
  assert.match(css, /--globe-surface-center: #26344a/);
  assert.match(css, /--globe-surface-mid: #1d2737/);
  assert.match(css, /--globe-surface-edge: #121a27/);
  // 内阴影 + 柔和落影；落影参数就是需求给的 0 24px 40px -24px。
  assert.match(globeCss, /inset -10px -14px 26px -12px var\(--globe-inset-dark\)/);
  assert.match(globeCss, /inset 10px 12px 22px -12px var\(--globe-inset-light\)/);
  assert.match(css, /--globe-drop: rgba\(71, 85, 130, 0\.35\)/);
  assert.match(globeCss, /0 24px 40px -24px var\(--globe-drop\)/);
  // 左上高光椭圆，透明度 0.5（亮色）。
  assert.match(globeCss, /\.globe-sheen[\s\S]{0,200}radial-gradient\([\s\S]{0,80}ellipse/);
  assert.match(globeCss, /opacity: var\(--globe-sheen-opacity\)/);
  assert.match(css, /--globe-sheen-opacity: 0\.5/);

  // 球下方落影：模糊 24px、透明度 0.08–0.12、绝对定位不占布局。
  assert.match(globeCss, /\.globe-ground-shadow[\s\S]{0,320}filter: blur\(24px\)/);
  assert.match(globeCss, /opacity: var\(--globe-ground-opacity\)/);
  assert.match(css, /--globe-ground-opacity: 0\.1/);
  assert.match(css, /--globe-ground-opacity: 0\.12/);
  assert.match(globeCss, /\.globe-ground-shadow[\s\S]{0,200}bottom: -5%/);

  // 不再有 1px 均匀球缘；允许的只有左上弧的蓝色边缘光（非均匀描边）。
  assert.doesNotMatch(globeCss, /border: 1px solid/);
  assert.doesNotMatch(globeCss, /\.globe-rim\s*\{/);
  assert.doesNotMatch(globe, /globe-fade/);
  // 只有边缘光用环状 mask；点阵画布本身不套 mask。
  assert.doesNotMatch(globeCss, /\.globe-fade/);
  assert.match(globe, /data-globe-base/);
  assert.match(globe, /data-globe-sheen/);
  assert.match(globe, /data-globe-shadow/);
});

test("the dot field is Fibonacci-sampled with a theme alpha range", () => {
  assert.match(globe, /globeRadialFalloff\(offset\.x, offset\.y, radius\)/);
  assert.match(globe, /globeDotSize\(falloff\)/);
  assert.match(globe, /globeLightFactor\(offset\.x, offset\.y, cssRadius\)/);
  assert.match(
    globe,
    /globeDotAlpha\([\s\S]{0,180}runtime\.colors\.dotCenterAlpha[\s\S]{0,80}runtime\.colors\.dotEdgeAlpha/,
  );
  assert.match(globe, /data-globe-dot-alpha=\{GLOBE_DOT_CENTER_ALPHA\}/);
  assert.match(globe, /data-globe-dot-edge-alpha=\{GLOBE_DOT_EDGE_ALPHA\}/);
  assert.match(globe, /data-globe-dot-alpha-dark=\{GLOBE_DOT_CENTER_ALPHA_DARK\}/);
  assert.match(globe, /data-globe-dot-edge-alpha-dark=\{GLOBE_DOT_EDGE_ALPHA_DARK\}/);
  assert.match(globe, /data-globe-dot-edge-scale=\{GLOBE_DOT_EDGE_SCALE\}/);
  assert.match(globe, /data-globe-light-strength=\{GLOBE_LIGHT_STRENGTH\}/);
  assert.match(globe, /data-globe-tilt-deg=\{GLOBE_TILT_DEG\}/);
  // 点阵仍是中性色，不按国家状态整片染色。
  assert.doesNotMatch(globe, /statusByIndex|groupColors|DOT_GROUP_COUNT/);
  assert.match(globe, /runtime\.colors\.dot/);
  assert.match(globe, /DOT_ALPHA_BUCKETS = 20/);
  // Fibonacci: 等面积取点后用国家图集筛陆地，不再走 1.5° 经纬网格。
  assert.match(globe, /globeFibonacciLandSamples\(/);
  assert.match(globe, /GLOBE_FIBONACCI_CANDIDATES/);
  assert.match(globe, /data-globe-sampling="fibonacci"/);
  assert.doesNotMatch(globe, /globeSamplesFromMask|GLOBE_SAMPLE_STEP_DEG|landSamples\(\)/);
  // 亮色点色 #64748B、暗色 #94A3B8；透明度区间也成对。
  assert.match(css, /--globe-dot: #64748b/);
  assert.match(css, /--globe-dot: #94a3b8/);
  assert.match(css, /--globe-dot-center-alpha: 0\.9/);
  assert.match(css, /--globe-dot-edge-alpha: 0\.5/);
  assert.match(css, /--globe-dot-center-alpha: 0\.7/);
  assert.match(css, /--globe-dot-edge-alpha: 0\.25/);
});

test("markers are 7/9px, aggregate numbers are 10px, depth-scaled and limb-faded", () => {
  assert.match(globe, /GLOBE_AGGREGATE_FONT_PX/);
  assert.match(globe, /globeMarkerStyle\(node\)/);
  assert.match(globe, /globeMarkerDepthScale\(depth\)/);
  assert.match(globe, /globeMarkerDepthAlpha\(depth\)/);
  assert.match(globe, /globeMarkerDepthSquash\(depth\)/);
  assert.match(globe, /const radiusX = style\.radius \* depthScale/);
  assert.match(globe, /const radiusY = radiusX \* squash/);
  assert.match(globe, /ctx\.ellipse\(sx, sy, radiusX, radiusY/);
  assert.match(globe, /data-globe-marker-radius-min=\{GLOBE_NODE_MIN_RADIUS\}/);
  assert.match(globe, /data-globe-marker-radius-max=\{GLOBE_NODE_MAX_RADIUS\}/);
  assert.match(globe, /data-globe-marker-aggregate-font=\{GLOBE_AGGREGATE_FONT_PX\}/);
  // 球缘淡出：cos < 0.25 后线性收到 0，标记不会在画布边缘被硬裁。
  assert.match(globe, /globeMarkerLimbFade\(depth\)/);
  assert.match(globe, /data-globe-marker-limb-cos=\{GLOBE_MARKER_LIMB_COS\}/);
  // 数字只在聚合分支里画（1 台不写数字），字号 10px。
  assert.match(globe, /if \(style\.count > 0 && runtime\.colors\.markerFill\)/);
  const aggregatedBlock = globe.slice(
    globe.indexOf("if (style.count > 0 && runtime.colors.markerFill) {"),
    globe.indexOf("      }\n    };", globe.indexOf("if (style.count > 0 && runtime.colors.markerFill) {")),
  );
  assert.ok(aggregatedBlock.length > 0, "没有找到聚合数字分支");
  assert.match(aggregatedBlock, /fillText/);
  assert.match(aggregatedBlock, /GLOBE_AGGREGATE_FONT_PX/);
  // 碰撞偏移：绘制与命中读同一份 runtime.markers；偏移后仍可点。
  assert.match(globe, /globeMarkerCollisionOffsets\(/);
  assert.match(globe, /runtime\.markers = placed\.map/);
  assert.match(globe, /for \(const marker of runtime\.markers\)/);
  assert.match(globe, /data-globe-marker-collision-distance=\{GLOBE_MARKER_COLLISION_DISTANCE\}/);
});

test("aggregation: one marker per country, count only when total > 1", () => {
  assert.match(globe, /globeCountryNodes\(servers\)/);
  assert.match(globe, /globeMarkerStyle\(node\)/);
  assert.match(globe, /if \(style\.count > 0 && runtime\.colors\.markerFill\)/);
  assert.match(globe, /String\(style\.count\)/);
  assert.match(globe, /data-globe-aggregated=/);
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
    (globe.match(/globeDiscOffset\(point, (?:radius|cssRadius)\)/g) ?? []).length >= 1,
    "绘制要走 globeDiscOffset",
  );
  // 命中检测读最近一帧的标记落点（含碰撞位移），不再自己重投影一遍。
  assert.match(globe, /for \(const marker of runtime\.markers\)/);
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
      "globeStatusDegraded",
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
  // 图例正文说明聚合数字，三态逐行给出；降级不再是红边。
  assert.match(zh, /一个点代表一个国家或地区，数字是节点数/);
  assert.match(zh, /globeLegendOnline: "实心点 = 在线"/);
  assert.match(zh, /globeLegendPartial: "空心圈 = 部分离线"/);
  assert.match(zh, /globeLegendOffline: "红点 = 离线"/);
  assert.match(zh, /globeStatusOnline: "在线"/);
  assert.match(zh, /globeStatusPartial: "部分异常"/);
  assert.match(zh, /globeStatusDegraded: "降级"/);
  assert.match(zh, /globeStatusOffline: "离线"/);
  assert.match(en, /One dot per country or region/);
  assert.match(en, /globeLegendOnline: "Filled dot = online"/);
  assert.match(en, /globeLegendPartial: "Hollow ring = partial offline"/);
  assert.match(en, /globeLegendOffline: "Red dot = offline"/);
  assert.match(en, /globeStatusOnline: "Online"/);
  assert.match(en, /globeStatusPartial: "Partial"/);
  assert.match(en, /globeStatusDegraded: "Degraded"/);
  assert.match(en, /globeStatusOffline: "Offline"/);

  // Hero 的 `?` 图例把三态做成三行，并带形状标记。
  assert.match(hero, /data-globe-legend="online"[\s\S]{0,160}data-globe-legend-shape="blue-dot"/);
  assert.match(hero, /data-globe-legend="partial"[\s\S]{0,160}data-globe-legend-shape="blue-ring"/);
  assert.match(hero, /data-globe-legend="offline"[\s\S]{0,160}data-globe-legend-shape="red-dot"/);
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
  // `?` 桌面是 24px 圆形按钮，位于地区分布行末；手机命中区由公共 Button
  // 的 max-sm:min-h-11 / max-sm:min-w-11 托到 44px，不能再被 24px 覆盖。
  assert.match(hero, /data-slot="hero-region-hint"/);
  assert.match(hero, /data-globe-hint-placement="region-row"/);
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /CircleHelpIcon/);
  assert.match(hero, /-my-1 size-6 shrink-0[^"]*rounded-full/);
  assert.match(hero, /hover:bg-muted\/60 hover:text-foreground/);
  const hintTrigger = hero.slice(
    hero.indexOf('data-slot="hero-region-hint"'),
    hero.indexOf("</TooltipTrigger>"),
  );
  assert.doesNotMatch(hintTrigger, /max-sm:min-h-6|max-sm:min-w-6/);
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

test("DPR is capped at 2 and the sphere surface has no card and no fill", () => {
  assert.match(globe, /Math\.min\(2, Math\.max\(1, window\.devicePixelRatio/);
  // 不填充整个球体（只有节点 / 点阵是小圆 / 椭圆）。
  const fillCircle = globe.match(
    /ctx\.arc\(cx, cy, radius[^)]*\)[\s\S]{0,40}ctx\.fill\(/,
  );
  assert.equal(fillCircle, null, "球体不能被填充");
  // 没有旧版 primary 光晕，也不画球体轮廓线。
  assert.doesNotMatch(globe, /data-globe-glow|globe-glow/);
  assert.doesNotMatch(css, /\.globe-glow/);
  assert.doesNotMatch(css, /--globe-outline/);
  assert.doesNotMatch(globe, /data-globe-outline/);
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
  assert.match(globe, /globeInitialView\(nodes\)/);
  assert.match(globe, /data-globe-spin-mode=\{spinMode\}/);
  assert.match(globe, /data-globe-sway-amplitude-deg=\{GLOBE_SWAY_AMPLITUDE_DEG\}/);
  assert.match(globe, /data-globe-sway-period-ms=\{GLOBE_SWAY_PERIOD_MS\}/);
  assert.match(globe, /new IntersectionObserver/);
  assert.match(globe, /document\.hidden/);
  assert.match(globe, /visibilitychange/);
  assert.match(globe, /advanceGlobeRotation\(/);
  assert.match(globe, /data-globe-rotation-speed=\{GLOBE_ROTATION_SPEED\}/);
  assert.match(globe, /const positionedRef = useRef\(false\)/);
  assert.match(
    globe,
    /if \(!hasDraggedRef\.current && !positionedRef\.current\) \{[\s\S]{0,220}rotationRef\.current = initialView\.rotationRad/,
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
  // 图集既筛陆地、也用于「聚焦某大洲时压暗其它陆地点」；不给陆地点染状态色。
  assert.match(globe, /const COUNTRY_COLOR_TABLE = globeCountryColorTable\(COUNTRY_CODES\)/);
  assert.match(globe, /function buildCountryAtlas\(/);
  assert.match(globe, /globeFibonacciLandSamples\(/);
  assert.match(globe, /const continentByIndex = coloring\.countries\.map/);
  assert.match(globe, /const dimFor = \(countryIndex: number\)/);
  assert.match(
    globe,
    /globeDotAlpha\([\s\S]{0,180}runtime\.colors\.dotCenterAlpha[\s\S]{0,120}\) \* dimFor\(countryIndex\)/,
  );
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
    "data-globe-tilt-deg",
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
