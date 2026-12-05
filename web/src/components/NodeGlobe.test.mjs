import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 页头点阵地球的源码契约。
 *
 * 纯几何 / 采样 / 状态聚合 / 国家图集 / 拖拽角度已经由 `globeProjection.test.mjs`
 * 覆盖；这里只钉住那些一眼看不出来、但一回归就会破坏需求的东西：
 * - Hero 里确实只有一颗地球，四条迷你趋势线仍在；
 * - 地球不套卡片、不画球体轮廓，只有一层极淡的 primary 光晕；
 * - 陆地点阵按国家状态整片着色（0.9 透明度），无节点国家降到 0.48 的中性灰；
 * - 首帧面向节点最多的大洲，自转 0.08 rad/s（约 78 秒一圈）；
 * - 节点按状态着色（success / warning / destructive），直径随台数 5–10px，
 *   外圈 2px 卡片色描边；
 * - 悬停 tooltip 给国家名、总 / 在线 / 离线与最多 3 个节点名，没有点击；
 * - 指针拖拽旋转、俯仰 ±35°、拖动暂停自转、松手惯性 0.6s 内停、无聚焦才恢复；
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
  assert.match(globe, /addEventListener\("pointermove"/);
  assert.match(globe, /addEventListener\("pointerleave"/);
  assert.match(globe, /removeEventListener\("pointermove"/);
  assert.match(globe, /removeEventListener\("pointerleave"/);
});

test("the globe reads theme colors once per theme change, never per frame", () => {
  assert.match(globe, /getComputedStyle\(document\.documentElement\)/);
  for (const variable of [
    "--globe-dot",
    "--globe-online",
    "--globe-partial",
    "--globe-offline",
    "--globe-node-stroke",
    "--globe-ring",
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
  assert.match(
    css,
    /--globe-dot: color-mix\(in oklab, var\(--foreground\) 48%, transparent\)/,
  );
  // 三档状态色来自「面积填充」token，文字仍用 --success 等原 token。
  assert.match(css, /--globe-online: var\(--success-fill\)/);
  assert.match(css, /--globe-partial: var\(--warning-fill\)/);
  assert.match(css, /--globe-offline: var\(--destructive-fill\)/);
  assert.match(css, /--globe-node-stroke: var\(--card\)/);
  assert.match(css, /--globe-ring: var\(--primary\)/);
  // 亮色单独给一支 slate 墨色：0.48 透明度叠在页面底色上约 #a7adba。
  assert.match(
    css,
    /\[data-theme="light"\][\s\S]{0,400}--globe-dot: #4f5c76/,
  );
  // 球体不画轮廓：既没有 --globe-outline 变量，也没有 DOM 圆环。
  assert.doesNotMatch(css, /--globe-outline/);
  assert.doesNotMatch(globe, /data-globe-outline/);
});

test("the dot field fades with depth and through a radial CSS mask at every size", () => {
  assert.match(globe, /globeDepthAlpha\(point\.z\)/);
  assert.match(globe, /globeSamplesFromMask\(/);
  assert.match(globe, /new Path2D\(shape\.d\)/);
  assert.match(globe, /"evenodd"/);
  assert.match(globe, /mask-image|globe-fade/);
  assert.match(css, /mask-image: radial-gradient\(/);
  assert.match(css, /-webkit-mask-image: radial-gradient\(/);
  // 球没有轮廓，边缘靠遮罩渐隐：任何尺寸都生效，不再只限 ≥lg。
  assert.match(globe, /globe-fade/);
  assert.doesNotMatch(
    css,
    /@media \(min-width: 64rem\)[\s\S]{0,600}\.globe-fade/,
  );
  // 中性陆地点透明度 0.48（有节点的国家仍 0.9），深度衰减只乘在它之上。
  assert.match(globe, /GLOBE_NEUTRAL_DOT_ALPHA/);
  assert.match(globe, /data-globe-neutral-alpha=\{GLOBE_NEUTRAL_DOT_ALPHA\}/);
  assert.match(globe, /const DOT_RADIUS_RATIO = 0\.0028/);
  assert.match(globe, /const DOT_RADIUS_MIN = 0\.65/);
});

test("animation respects reduced motion, visibility and document.hidden", () => {
  assert.match(globe, /usePrefersReducedMotion\(\)/);
  assert.match(globe, /globeFacingLongitude\(nodes\)/);
  assert.match(globe, /new IntersectionObserver/);
  assert.match(globe, /document\.hidden/);
  assert.match(globe, /visibilitychange/);
  // 自转速度来自纯函数模块，不在组件里另写一个数字；0.08 rad/s 暴露到 DOM。
  assert.match(globe, /advanceGlobeRotation\(/);
  assert.match(globe, /data-globe-rotation-speed=\{GLOBE_ROTATION_SPEED\}/);
  // 首帧朝向节点最多的大洲：自转与静止共用同一段落位逻辑。
  assert.match(globe, /const positionedRef = useRef\(false\)/);
  assert.match(
    globe,
    /if \(!hasDraggedRef\.current && !positionedRef\.current\) \{[\s\S]{0,220}rotationRef\.current = normalizeGlobeRotation\(facingLon \* DEG\)/,
  );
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

test("nodes are status-coloured, sized by count and ringed in the card colour", () => {
  // 填充色按国家状态取：全在线 / 部分离线 / 全离线。
  assert.match(globe, /runtime\.colors\.status\[node\.status\]/);
  assert.match(
    globe,
    /status: \{\s*online: read\("--globe-online"\),\s*partial: read\("--globe-partial"\),\s*offline: read\("--globe-offline"\),\s*\}/,
  );
  // 半径来自纯函数 2.5–5px（直径 5–10px），组件里不另写尺寸表。
  assert.match(globe, /globeNodeRadius\(node\.total\)/);
  // 描边 2px、落在填充之外（半径 + 半个线宽），不吞掉状态色的面积。
  assert.match(globe, /const NODE_STROKE_WIDTH = 2/);
  assert.match(globe, /nodeRadius \+ \(NODE_STROKE_WIDTH \* runtime\.dpr\) \/ 2/);
  // 离线外环被状态色取代，旧的 --globe-warning 不再出现。
  assert.doesNotMatch(globe, /--globe-warning/);
  assert.doesNotMatch(css, /--globe-warning/);
  // 三档计数挂到 data 属性上，验收脚本可以直接读。
  for (const status of ["online", "partial", "offline"]) {
    assert.ok(
      globe.includes(`data-globe-status-${status}`),
      `缺少 data-globe-status-${status}`,
    );
  }
});

test("hover shows a tooltip: country, totals, status and at most three node names", () => {
  assert.match(globe, /role="tooltip"/);
  assert.match(globe, /data-globe-tooltip\b/);
  assert.match(globe, /data-globe-tooltip-name/);
  assert.match(globe, /data-globe-tooltip-counts/);
  assert.match(globe, /data-globe-tooltip-status-line/);
  assert.match(globe, /data-globe-tooltip-status-badge/);
  assert.match(globe, /data-globe-tooltip-tone=\{tip\.status\}/);
  assert.match(globe, /data-globe-tooltip-separator/);
  assert.match(globe, /data-globe-tooltip-names/);
  // 状态 Badge：底色 / 描边走 fill token，文字走原状态文字色。
  assert.match(globe, /const STATUS_BADGE_CLASS[\s\S]{0,260}bg-success-fill/);
  assert.match(globe, /const STATUS_BADGE_CLASS[\s\S]{0,320}text-warning/);
  assert.match(globe, /const STATUS_DOT_CLASS[\s\S]{0,240}bg-destructive-fill/);
  assert.match(globe, /<Badge/);
  // 国家名本地化，失败回落到 ISO2。
  assert.match(globe, /useI18n\(\)/);
  assert.match(globe, /countryDisplayName\(tip\.country, locale\)/);
  // 节点名渲染成小 tag（两列），不再用一行 ` · ` 拼接。
  assert.match(globe, /tip\.names\.map\(\(name\) =>/);
  assert.match(globe, /data-globe-tooltip-node-tag/);
  assert.match(globe, /grid-cols-2/);
  assert.match(globe, /bg-muted\/40/);
  assert.doesNotMatch(globe, /tip\.names\.join\(" · "\)/);
  // 数字等宽对齐全。
  assert.match(globe, /tnum tabular-nums/);
  // 顺序：国家名 + 状态 Badge → 分隔线 → 台数 → 节点 tag。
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
      globe.indexOf("data-globe-tooltip-names"),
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
  assert.match(globe, /onPointerLeave[\s\S]{0,120}setTip\(null\)/);
  // tooltip 不接指针事件，不挡球本身。
  assert.match(globe, /pointer-events-none absolute z-20/);
});

test("both locales carry the hint and the tooltip labels", () => {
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
    ]) {
      assert.ok(source.includes(`${key}:`), `缺少 i18n 键 ${key}`);
    }
    // 常驻提示文字已经删掉，只保留 aria-label 与 tooltip 正文。
    assert.ok(!source.includes("globeDragHint"), "globeDragHint 应已删除");
    assert.ok(
      !source.includes("globeDragHintShort"),
      "globeDragHintShort 应已删除",
    );
  }
  // 图例正文只说「亮起的地区有节点」；绿 / 黄 / 红三档在图例里逐行给出。
  assert.match(zh, /亮起的地区有节点，节点越多越亮/);
  assert.match(zh, /悬停查看详情/);
  assert.match(zh, /globeStatusOnline: "全部在线"/);
  assert.match(zh, /globeStatusPartial: "部分离线"/);
  assert.match(zh, /globeStatusOffline: "全部离线"/);
  assert.match(en, /Hover for details/);
  assert.match(en, /globeStatusOnline: "All online"/);
  assert.match(en, /globeStatusPartial: "Partially offline"/);
  assert.match(en, /globeStatusOffline: "All offline"/);
  // Hero 的 ? 图例把三档做成带色点的三行，而不是一句常驻说明。
  assert.match(hero, /data-globe-legend="online"/);
  assert.match(hero, /data-globe-legend="partial"/);
  assert.match(hero, /data-globe-legend="offline"/);
  // 旧的「x 个国家 · y 台节点」注记已被图例取代。
  assert.ok(!zh.includes("globeCaption"));
  assert.ok(!en.includes("globeCaption"));
  assert.match(hero, /t\("publicStatus\.hero\.globeHint"\)/);
  // `?` 是 24px 圆形按钮（图标、无文字），现在是**地区分布行末**的说明入口，
  // 同时是 tooltip 的 trigger；不再绝对定位在球框右下角。
  assert.match(hero, /data-slot="hero-region-hint"/);
  assert.match(hero, /data-globe-hint-placement="region-row"/);
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /CircleHelpIcon/);
  assert.match(hero, /-my-1 size-6 shrink-0 rounded-full/);
  assert.match(hero, /hover:bg-muted\/60 hover:text-foreground/);
  assert.match(hero, /max-sm:min-h-6 max-sm:min-w-6/);
  assert.ok(!hero.includes("globeDragHint"), "常驻提示文案应已删除");
  const hintTrigger = hero.slice(
    hero.indexOf('data-slot="hero-region-hint"'),
    hero.indexOf("</TooltipTrigger>"),
  );
  assert.doesNotMatch(hintTrigger, /data-globe-hint-text/);
  assert.doesNotMatch(hintTrigger, /\{t\(/, "按钮里不再有可见文案");
  assert.match(hero, /<TooltipProvider/);
  assert.match(hero, /<TooltipTrigger asChild>/);
  assert.match(hero, /<TooltipContent/);
  // 球框里不能再出现悬浮 `?`；绝对定位的版本也不能回来。
  assert.doesNotMatch(hero, /data-slot="hero-globe-hint"/);
  assert.doesNotMatch(hero, /className="absolute top-0 right-0/);
  assert.doesNotMatch(hero, /absolute right-2 bottom-2/);
  assert.doesNotMatch(hero, /Rotate3dIcon/);
});

test("DPR is capped at 2 and the sphere is neither filled nor outlined", () => {
  assert.match(globe, /Math\.min\(2, Math\.max\(1, window\.devicePixelRatio/);
  // 不填充球体。
  const fillCircle = globe.match(
    /ctx\.arc\(cx, cy, radius[^)]*\)[\s\S]{0,40}ctx\.fill\(/,
  );
  assert.equal(fillCircle, null, "球体不能被填充");
  // 也不描球体轮廓；用一层 primary 的极淡径向光晕把球托在页面上（亮暗同值）。
  assert.match(globe, /data-globe-glow/);
  assert.match(globe, /globe-glow/);
  assert.match(css, /\.globe-glow/);
  // 指定的渐变：圆心略高于正中，7% -> 68% 收干净；整层 opacity 0.07。
  assert.match(
    css,
    /background: radial-gradient\(\s*circle at 50% 45%,\s*var\(--primary\) 7%,\s*transparent 68%\s*\)/,
  );
  assert.match(css, /\.globe-glow[\s\S]{0,300}opacity: 0\.07/);
  const glowOpacity = Number(
    css.match(/\.globe-glow[\s\S]{0,300}opacity: ([\d.]+)/)?.[1] ?? "1",
  );
  assert.ok(glowOpacity <= 0.08, `光晕 opacity ${glowOpacity} 必须 ≤0.08`);
  // 不再有旧的 --globe-glow 5% 变量。
  assert.doesNotMatch(css, /--globe-glow/);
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

test("pointer drag rotates the globe, clamps pitch and feeds inertia", () => {
  // 角度数学在纯函数里；组件只负责事件、捕获与暂停 / 惯性。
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
  // 拖动立即暂停自转；松手按最后 100ms 的速度进入惯性，结束后无聚焦才恢复。
  assert.match(globe, /autoPausedRef\.current = true/);
  assert.match(globe, /autoPausedRef\.current = false/);
  assert.match(globe, /const resumeSpinWhenIdle = \(\) => \{/);
  assert.match(globe, /resumeSpinWhenIdle\(\)/);
  assert.match(globe, /samples\.push\(\{ rotationRad/);
  // 每个 pointermove 合并到下一帧，不逐事件重绘。
  assert.match(globe, /requestAnimationFrame\(\(\) => \{[\s\S]{0,120}draw\(\);/);
  // 拖拽光标 + 球内 touch-action: none（不拦截页面其它区域的滚动）。
  assert.match(globe, /cursor-grabbing/);
  assert.match(globe, /cursor-grab/);
  assert.match(globe, /touch-none/);
  // 验收脚本按 data 属性读角度 / 暂停状态 / 上限 / 惯性 / 聚焦。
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
  // 角度 / 俯仰 / 惯性状态每帧写到 dataset（避免每帧 setState）。
  assert.match(globe, /root\.dataset\.globeRotation/);
  assert.match(globe, /root\.dataset\.globePitch/);
  assert.match(globe, /root\.dataset\.globeInertia/);
  assert.match(globe, /root\.dataset\.globeInertiaVelocity/);
  // 俯仰作用在投影的 tilt 上，而不是只改 canvas 位移。
  assert.match(globe, /GLOBE_TILT_DEG \+ pitchRef\.current/);
  // 轻点 / 拖拽都不下钻：没有 click 监听与跳转。
  assert.doesNotMatch(globe, /addEventListener\("click"/);
});

test("reduced motion keeps the globe draggable but never auto-rotates", () => {
  const start = globe.slice(
    globe.indexOf("const start = () => {"),
    globe.indexOf("/** 拖拽中的一次性重绘"),
  );
  assert.ok(start.length > 0, "没有找到 start()");
  // 自转入口直接排除 reduced-motion；拖拽入口没有这个分支。
  assert.match(start, /reducedMotion/);
  // 初始朝向只在用户没拖过、且尚未落位时设置（自转 / 静止共用）。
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

test("each land sample is attributed to a country and tinted by its status", () => {
  // 构建时：ISO2 → 唯一颜色索引，离屏 canvas 逐国填充，再按点读像素。
  assert.match(globe, /const COUNTRY_COLOR_TABLE = globeCountryColorTable\(COUNTRY_CODES\)/);
  assert.match(globe, /function buildCountryAtlas\(/);
  assert.match(globe, /ctx\.fillStyle = entry\.color/);
  assert.match(globe, /ctx\.fill\(new Path2D\(shape\.d\), "evenodd"\)/);
  assert.match(globe, /getImageData\(0, 0, ATLAS_WIDTH, ATLAS_HEIGHT\)/);
  assert.match(globe, /red\[index\] = data\[index \* 4\]/);
  assert.match(
    globe,
    /globeSamplesCountryIndices\(samples, atlas, ATLAS_SAMPLE_RADIUS\)/,
  );
  // 只算一次并缓存。
  assert.match(globe, /if \(countryColoringCache\) return countryColoringCache/);
  assert.match(globe, /data-globe-country-ms/);
  assert.match(globe, /data-globe-country-assigned/);
  // 状态映射：在线 / 部分 / 离线；有节点的国家透明度 0.9，其余降到 0.48。
  assert.match(
    globe,
    /node\.status === "online" \? 1 : node\.status === "partial" \? 2 : 3/,
  );
  assert.match(globe, /GLOBE_COUNTRY_DOT_ALPHA/);
  assert.match(globe, /GLOBE_NEUTRAL_DOT_ALPHA/);
  assert.match(
    globe,
    /group === 0\s*\?\s*GLOBE_NEUTRAL_DOT_ALPHA\s*:\s*GLOBE_COUNTRY_DOT_ALPHA/,
  );
  for (const status of ["online", "partial", "offline"]) {
    assert.match(
      globe,
      new RegExp(
        `runtime\\.colors\\.status\\.${status} \\?\\? runtime\\.colors\\.dot`,
      ),
    );
  }
  // 点阵按「国家分组 × 深度」分桶填充，颜色仍只来自 token。
  assert.match(globe, /DOT_GROUP_COUNT \* DOT_ALPHA_BUCKETS/);
  assert.match(globe, /statusByIndex\[countryIndex\]/);
  assert.match(globe, /runtime\.colors\.dot/);
  // 节点圆心保留在顶层的绘制顺序里。
  assert.ok(
    globe.indexOf("// 国家节点：") < globe.indexOf("// 汇总节点"),
    "节点必须画在点阵之上",
  );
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
  assert.match(globe, /alphaScale \* dimFor\(countryIndex\)/);
  assert.match(globe, /data-globe-focus-continent/);
  assert.match(globe, /data-globe-focus-dim-alpha=\{GLOBE_FOCUS_DIM_ALPHA\}/);
  assert.match(globe, /data-globe-focus-ms=\{GLOBE_FOCUS_MS\}/);
  // 独立 effect 只把新目标交给 canvas 层，不重建 rAF / 拖动采样。
  assert.match(globe, /useEffect\(\(\) => \{\s*applyFocusRef\.current\(focus\);/);
  // 拖动优先：pointerdown 取消补间，applyFocus 在拖动中只记目标不转视角。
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
  // 拖动 / 惯性期间 autoPaused 保持；无聚焦才恢复。
  assert.match(globe, /const resumeSpinWhenIdle = \(\) => \{/);
  assert.match(globe, /focusRef\.current !== null/);
});
