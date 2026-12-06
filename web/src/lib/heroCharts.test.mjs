import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * hero 迷你图的源码形状守卫。
 *
 * 纯几何 / 数据整理已经有 `sparkline.test.mjs` 与 `heroSeries.test.mjs` 覆盖；
 * 这一层只钉住三件在 DOM 里才能看出来、但没有浏览器测试环境的事：
 * - 四个 KPI 下正好四张图，顺序与 KPI 一致；
 * - 布局在 1440 四列等宽、<md 堆叠；
 * - 图本身保持克制（1.5px、24/42px、无坐标轴 / 网格 / 图例），空态用虚线而不是 0 平线。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function read(relative) {
  return readFileSync(path.join(HERE, relative), "utf8");
}

test("hero renders exactly four mini charts, in KPI order", () => {
  const hero = read("../components/status/Hero.tsx");
  assert.equal((hero.match(/<HeroSparkline/g) ?? []).length, 4);
  const kinds = [...hero.matchAll(/<HeroSparkline\s+kind="(\w+)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(kinds, ["latency", "uptime", "rate", "traffic"]);
});

test("hero shares the server grid: KPI card spans three columns, globe one", () => {
  const hero = read("../components/status/Hero.tsx");
  const page = read("../pages/Status.tsx");
  const publicStatus = read("./publicStatus.ts");
  // 地球只有一颗：Hero 渲染 `NodeGlobe`，不是另起一张卡，也不在卡片内部。
  assert.equal((hero.match(/<NodeGlobe/g) ?? []).length, 1);
  assert.match(hero, /data-hero\b/);
  assert.match(hero, /data-hero-card/);
  // 页头与服务器列表共用同一套栅格常量，避免两处类名漂移。
  assert.match(
    publicStatus,
    /PUBLIC_STATUS_GRID =\s*"grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"/,
  );
  assert.match(hero, /PUBLIC_STATUS_GRID/);
  assert.match(page, /data-slot="status-server-grid"/);
  assert.match(page, /className=\{PUBLIC_STATUS_GRID\}/);
  // KPI 卡片占 3 列（xl）/ 2 列（lg、sm），1420 下右缘与第 3 张服务器卡对齐。
  assert.match(hero, /sm:col-span-2/);
  assert.match(hero, /lg:col-span-2/);
  assert.match(hero, /xl:col-span-3/);
  // 旧的两列 1fr + 300px 版式不能回来。
  assert.doesNotMatch(hero, /lg:grid-cols-\[minmax\(0,1fr\)_300px\]/);
  assert.doesNotMatch(hero, /lg:grid-cols-\[minmax\(0,1fr\)_340px\]/);
  assert.doesNotMatch(hero, /lg:min-h-\[300px\]/);
  // 地球框 ≥lg 绝对定位并垂直居中；卡片本身仍留在栅格流里。
  assert.match(hero, /data-slot="hero-globe-frame"[\s\S]{0,500}lg:absolute/);
  assert.doesNotMatch(hero, /data-hero-card[\s\S]{0,600}lg:absolute/);
  assert.doesNotMatch(hero, /lg:-right-\[34px\]/);
  assert.doesNotMatch(hero, /lg:h-\[280px\]/);
  assert.doesNotMatch(hero, /h-\[220px\]/);
  // 地球区域：外层仍占最后 1 列，内层地球定尺 240×240（390 下 200）并居中。
  assert.match(hero, /data-slot="hero-globe-stage"/);
  assert.match(hero, /sm:col-span-1/);
  assert.match(hero, /data-slot="hero-globe-frame"/);
  assert.match(hero, /w-\[200px\] max-w-full sm:w-\[240px\]/);
  assert.doesNotMatch(hero, /max-w-\[340px\]/);
  assert.doesNotMatch(hero, /lg:max-w-none/);
  const stage = hero.slice(
    hero.indexOf('data-slot="hero-globe-stage"'),
    hero.indexOf('data-slot="hero-globe-frame"'),
  );
  for (const banned of ["bg-card", "bg-background", "border", "ring-", "shadow"]) {
    assert.ok(!stage.includes(banned), `地球区域不该有 ${banned}`);
  }
  // `?` 说明入口从地球右下角移到「地区分布」行末尾：仍是 24px 圆形按钮 +
  // Tooltip，但不再绝对定位在球框上。
  assert.match(hero, /data-slot="hero-region-hint"/);
  assert.match(hero, /data-globe-hint-placement="region-row"/);
  assert.match(
    hero,
    /className="-my-1 size-6 shrink-0[^"]*self-center[^"]*text-muted-foreground[^"]*hover:bg-muted\/60 hover:text-foreground/,
  );
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /<TooltipTrigger asChild>/);
  assert.match(hero, /<TooltipContent/);
  assert.match(hero, /CircleHelpIcon/);
  assert.doesNotMatch(hero, /Rotate3dIcon/);
  assert.doesNotMatch(hero, /globeDragHint/);
  // 球框里不能再出现绝对定位的 `?`；右上角悬浮的版本也不能回来。
  const globeFrame = hero.slice(hero.indexOf('data-slot="hero-globe-frame"'));
  assert.doesNotMatch(globeFrame, /hero-globe-hint|CircleHelpIcon/);
  assert.doesNotMatch(hero, /className="absolute top-0 right-0/);
  assert.doesNotMatch(hero, /className="absolute right-2 bottom-2/);
  // 主状态组是一个可换行的 flex，贴着卡片左缘；旧的 24/32rem 上限
  // 和 34rem 固定 KPI 宽度都不能回来。
  assert.match(hero, /flex min-w-0 max-w-full flex-wrap items-center/);
  assert.doesNotMatch(hero, /lg:max-w-\[(?:24|32)rem\]/);
  assert.doesNotMatch(hero, /34rem/);
  // 四列铺满卡片内容宽度：不再封顶 240px，列距 40px（32–44 区间内）。
  // 最后一列略宽，给流量副标留出与数字同行的空间。
  assert.match(
    hero,
    /md:grid-cols-\[repeat\(3,minmax\(0,1fr\)\)_minmax\(0,1\.18fr\)\]/,
  );
  assert.doesNotMatch(hero, /minmax\(0,240px\)/);
  assert.match(hero, /md:gap-x-10/);
  assert.doesNotMatch(hero, /md:gap-x-11/);
  assert.doesNotMatch(hero, /md:gap-x-12/);
  assert.doesNotMatch(hero, /xl:gap-x-12/);
  assert.doesNotMatch(hero, /md:gap-5/);
  // 列宽等分后迷你图跟随列宽（`w-full`），宽屏用 mt-auto 贴底保持四张图同一条水平线。
  assert.match(hero, /md:mt-5/);
  assert.match(hero, /data-slot="hero-kpi-grid"/);
  assert.match(hero, /data-slot="hero-kpi-column"/);
  // 卡片内不再画横向分隔线，改用间距分组；脚注下方补地区分布堆叠条。
  assert.match(hero, /data-slot="hero-kpi-section"/);
  assert.match(hero, /<RegionDistribution\s+groups=\{regionGroups\}/);
  assert.match(hero, /segments=\{segments\}/);
  assert.match(hero, /activeContinent=\{activeContinent\}/);
  assert.match(hero, /data-slot="hero-region-distribution"/);
  assert.match(hero, /data-region-segment/);
  assert.doesNotMatch(hero, /border-t border-border pt-4/);
  assert.doesNotMatch(hero, /border-t border-border pt-3/);
  // <md：单列堆叠 + 行间分隔线，不再横向四列。
  assert.match(hero, /grid-cols-1/);
  assert.match(hero, /divide-y divide-border/);
  assert.match(hero, /md:divide-y-0/);
});

test("KPI tracks split the card content evenly with a 40px gutter", () => {
  const hero = read("../components/status/Hero.tsx");
  // 四列等分可收缩；最后一列略宽，给流量副标留出与数字同行的空间。
  assert.match(
    hero,
    /md:grid-cols-\[repeat\(3,minmax\(0,1fr\)\)_minmax\(0,1\.18fr\)\]/,
  );
  const gap = Number(hero.match(/md:gap-x-(\d+)/)?.[1]);
  assert.ok(Number.isFinite(gap), "四列之间必须有列距");
  assert.ok(
    gap * 4 >= 32 && gap * 4 <= 44,
    `列距应在 32–44px，实测 ${gap * 4}px`,
  );
  // 同一容器同一 padding：KPI 网格不再单独加 px-7，四列左缘直接落在卡片
  // p-4 的内容盒里，与状态胶囊 / 地区标签同一条竖线。
  const gridLine = hero.match(
    /data-slot="hero-kpi-grid"[\s\S]{0,220}className="([^"]+)"/,
  )?.[1];
  assert.ok(gridLine, "找不到 hero-kpi-grid 的 className");
  assert.doesNotMatch(gridLine, /\bpx-/, "KPI 网格不能再有自己的左右内边距");
  assert.doesNotMatch(gridLine, /md:px-/);
  assert.match(gridLine, /md:divide-y-0/);
  // 卡片本身仍是 p-4；状态行 / KPI / 地区分布都是它的直接子级。
  assert.match(
    hero,
    /data-hero-card[\s\S]{0,600}gap-4[^"]*p-4/,
  );
  // 地区条整宽，右端和最右列迷你图同一条线；状态比例条已按所有者要求删除。
  assert.match(hero, /data-region-bar[\s\S]{0,200}w-full/);
  assert.doesNotMatch(hero, /hero-status-bar|hero-status-breakdown|data-hero-status-segment/);
});

test("card stretches to the globe row, with regions pinned to the bottom", () => {
  const hero = read("../components/status/Hero.tsx");
  // ≥lg 卡片随栅格行拉伸到与地球同高（240px）：去掉旧的 self-start，
  // 地球与卡片底边对齐，卡片下方不再留 36px 缺口。
  assert.doesNotMatch(hero, /className="[^"]*self-start/);
  assert.match(hero, /data-hero-card[\s\S]{0,600}self-stretch/);
  // 不做 h-full / justify-evenly：高度由栅格拉伸，内部只把地区分布压到底部。
  assert.doesNotMatch(hero, /lg:h-full/);
  assert.doesNotMatch(hero, /lg:justify-evenly/);
  assert.match(
    hero,
    /data-hero-card[\s\S]{0,600}gap-4[^"]*p-4/,
    "卡片内边距 p-4、段间距 gap-4",
  );
  // 「最高负载」badge 与标题胶囊同一行：标题行 justify-between，badge 在行内。
  assert.match(hero, /data-slot="hero-headline-row"/);
  const headlineRow = hero.slice(
    hero.indexOf('data-slot="hero-headline-row"'),
    hero.indexOf('data-slot="hero-kpi-section"'),
  );
  assert.match(headlineRow, /justify-between/);
  assert.match(headlineRow, /data-slot="hero-headline"/);
  assert.match(headlineRow, /data-slot="hero-busiest-badge"/);
  assert.doesNotMatch(headlineRow, /hero-footer-line/);
  // 最忙节点不再单独占一行，旧 footer 区块已删除。
  assert.doesNotMatch(hero, /data-slot="hero-footer-line"/);
  // 地区分布紧跟在 KPI 之后，不再被最高负载行顶开（只看 Hero 组件体，
  // 跳过上方 RegionDistribution 的定义）。
  const body = hero.slice(hero.indexOf("export function Hero"));
  assert.ok(
    body.indexOf('data-slot="hero-kpi-section"') <
      body.indexOf("<RegionDistribution"),
  );
  // 地区分布用 mt-auto 贴住卡片底部：390 自然高度下间距 ≈20px（gap-4 + pt-1），
  // 1440 拉伸后多出来的高度全部变成呼吸空间，与图表间距 ≥12px。
  assert.match(hero, /mt-auto flex min-w-0 flex-col gap-1\.5 pt-1/);
  // 第一行是标题 + 图例 tags（可换行），第二行才是整宽条。
  assert.match(hero, /data-region-title/);
  assert.match(hero, /data-region-header/);
  assert.match(hero, /data-region-labels[\s\S]{0,160}flex-wrap/);
  // 只有地区分布这一块吃剩余高度；标题行 / KPI 不被拉开。
  assert.doesNotMatch(hero, /mt-auto flex min-w-0 flex-wrap/);
  assert.equal(
    (hero.match(/className="[^"]*\bmt-auto\b[^"]*"/g) ?? []).length,
    1,
  );
});

test("mini charts are footnotes: 1.5px line, 24/42px tall, no axes or legend", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /strokeWidth=\{1\.5\}/);
  assert.doesNotMatch(spark, /strokeWidth=\{1\}/);
  assert.doesNotMatch(spark, /recharts|CartesianGrid|XAxis|YAxis|Legend/);
  // 24px（390）/ 42px（桌面）：上下各留 6px 绘图内距，图仍是注脚。
  assert.match(spark, /h-6/);
  assert.match(spark, /md:h-\[42px\]/);
  assert.match(spark, /md:py-1\.5/);
  assert.match(spark, /py-1\.5/);
  assert.doesNotMatch(spark, /md:h-16/);
  assert.doesNotMatch(spark, /md:h-12/);
  // 延迟 / 可用率 / 累计流量保持一层线色渐变：顶部 15%、底部 0。
  const opacity = Number(
    spark.match(/stopOpacity="([\d.]+)"/)?.[1] ?? "0",
  );
  assert.equal(opacity, 0.14, `面积顶部透明度应为 14%，实测 ${opacity}`);
  assert.match(spark, /stopColor="currentColor"/);
  assert.match(spark, /stopOpacity="0"/);
  assert.match(spark, /linearGradient/);
  assert.match(spark, /className=\{lineClass\(index\)\}/);
  assert.doesNotMatch(spark, /fillOpacity=/);
  // 面积逐条 series 渲染；单线图仍有 area，速率图的两条线不再铺面积
  //（两条半透明填充并排会糊成色块），只保留 primary + muted 两条曲线。
  assert.match(spark, /line\.area === null/);
  assert.match(spark, /: \[\{ values, area: true \}\]/);
  assert.match(spark, /kind === "rate"\s*\?\s*\[\{ values: rx \}, \{ values: tx \}\]/);
  assert.doesNotMatch(spark, /\{ values: rx, area: true \}/);
  assert.doesNotMatch(spark, /\{ values: tx, area: true \}/);
  // 面积画在折线下面，线条与半透明填充不互相盖住。
  assert.ok(
    spark.indexOf('data-slot="hero-sparkline-area"') <
      spark.indexOf('data-slot="hero-sparkline-line"'),
  );
});

test("uptime line, area and end dot stay neutral; tooltip values use foreground", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  const hero = read("../components/status/Hero.tsx");
  // 迷你图不再接收平均值色阶：红 / 黄 / 绿只属于上方大数字。
  assert.doesNotMatch(spark, /AVAILABILITY_TEXT_CLASS/);
  assert.doesNotMatch(spark, /AvailabilityTone/);
  assert.doesNotMatch(spark, /props\.tone/);
  assert.doesNotMatch(hero, /tone=\{averageTone\}/);
  // 除速率上行外，线条 / 面积 / 末端圆点都走中性色。
  const lineClass = spark.slice(
    spark.indexOf("const lineClass"),
    spark.indexOf("// 只有 24h 可用率与延迟图标记显著下跌"),
  );
  assert.match(lineClass, /return "text-primary";/);
  assert.doesNotMatch(lineClass, /text-destructive|text-warning|text-success/);
  const endDotClass = spark.slice(
    spark.indexOf("const endDotClass"),
    spark.indexOf("return (", spark.indexOf("const endDotClass")),
  );
  assert.match(endDotClass, /return "bg-primary";/);
  assert.doesNotMatch(
    endDotClass,
    /bg-destructive|bg-warning|bg-success/,
  );
  // 大数字仍按平均值显示红 / 黄 / 绿（ok 档是前景色）。
  assert.match(hero, /AVAILABILITY_TEXT_CLASS\[averageTone\]/);
  // 小时读数字段显式前景色，不继承任何红 / 黄。
  assert.match(
    spark,
    /data-slot="hero-sparkline-tooltip-value"[\s\S]{0,120}className="tnum text-foreground"/,
  );
  // dip 圆点仍可用 destructive 标记真正低迷的小时，只是不再染整条线。
  assert.match(spark, /kind === "uptime" \? "bg-destructive" : "bg-primary"/);
});

test("the last sample carries a static current-value dot, trailing gaps do not", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  // 当前值圆点：只取 geometry 里最后一个采样位置；末尾是缺口就不画。
  assert.match(spark, /data-slot="hero-sparkline-end-dot"/);
  assert.match(spark, /const endDots = geometry\.series\.flatMap/);
  assert.match(spark, /const lastIndex = line\.points\.length - 1/);
  assert.match(spark, /if \(point === null\) return \[\];/);
  assert.match(spark, /data-end-index=\{dot\.index\}/);
  assert.match(spark, /data-end-value=\{dot\.value\}/);
  // 小圆点压在线上也读得出来：ring 用卡片色；与 dip 重合时也保留
  // （四张图统一「有数据都加」，不再为了避让 dip 吞掉当前值圆点）。
  assert.match(spark, /ring-2 ring-card/);
  assert.doesNotMatch(spark, /dropIndices\.has\(lastIndex\)/);
  // 静态：当前值圆点不挂 animate-* / status-breathe / value-settle。
  const block = spark.slice(
    spark.indexOf("{endDots.map"),
    spark.indexOf("{active === null"),
  );
  assert.doesNotMatch(block, /animate-|status-breathe|value-settle/);
  // 四张图仍然共用同一个 24/42px 高度；数值行固定 24px（副标同行，
  // 不再占第二行），四张图因此顶部对齐。
  const hero = read("../components/status/Hero.tsx");
  assert.match(
    spark,
    /"relative h-6 w-full py-1\.5 md:h-\[42px\] md:py-1\.5"/,
  );
  assert.match(hero, /data-slot="hero-kpi-fixed"/);
  assert.match(hero, /data-slot="hero-kpi-value-row"[\s\S]{0,260}md:h-6/);
  assert.doesNotMatch(hero, /data-slot="hero-kpi-subrow"/);
  assert.doesNotMatch(hero, /h-12/);
});

test("the uptime KPI drops its progress bar and the word \"average\"", () => {
  const hero = read("../components/status/Hero.tsx");
  // 进度条与折线表达同一段历史，删掉条，也不给另外两张图加装饰。
  assert.doesNotMatch(hero, /AVAILABILITY_BAR_CLASS|availabilityFill/);
  assert.doesNotMatch(hero, /role="progressbar"/);
  assert.doesNotMatch(hero, /foot=/);
  assert.doesNotMatch(hero, /mt-2 h-1/);

  // 标签改为「24h 可用率」/「24h uptime」；数值仍是平均值，标签不再写「平均」。
  assert.match(hero, /t\("publicStatus\.hero\.averageUptime"\)/);
  assert.match(read("../i18n/zh-CN.ts"), /averageUptime: "24h 可用率"/);
  assert.match(read("../i18n/en.ts"), /averageUptime: "24h uptime"/);
  assert.doesNotMatch(read("../i18n/zh-CN.ts"), /平均 24h 可用率/);
});

test("sparkline leaves no-data buckets blank and bridges them with a dashed segment", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  // 缺口不再贴底补成实线：几何层的 dashedGaps 让首尾不画、内部缺口抬笔，
  // 组件用 muted 虚线连接缺口两侧读数。
  assert.doesNotMatch(spark, /bridgeGaps: true/);
  assert.match(spark, /dashedGaps: true/);
  assert.match(spark, /data-slot="hero-sparkline-gap"/);
  assert.match(spark, /line\.gapPath === null/);
  assert.match(spark, /className="text-muted-foreground"/);
  assert.match(spark, /strokeDasharray="3 3"/);
  // 缺口虚线画在数据线之后，缺口段不会被主色“串”过去。
  assert.ok(
    spark.indexOf('data-slot="hero-sparkline-line"') <
      spark.indexOf('data-slot="hero-sparkline-gap"'),
  );
  // 只有整段无数据（geometry 为 null / 没有 path）才进虚线空态。
  assert.match(spark, /if \(!geometry \|\| !drawn\)/);
});

test("no data renders a faint bottom baseline, not a centered label", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /data-state="empty"/);
  assert.match(spark, /data-state="ready"/);
  // 空态基线贴底、极淡虚线；不再居中写「数据收集中」。
  assert.match(
    spark,
    /data-slot="hero-sparkline-empty-baseline"[\s\S]{0,160}absolute inset-x-0 bottom-0 border-t border-dashed border-border\/40/,
  );
  assert.doesNotMatch(spark, /items-center justify-center/);
  // 文案只在右下角出现，且由共享标记决定是否显示。
  assert.match(spark, /data-slot="hero-sparkline-empty-label"/);
  assert.match(spark, /showEmptyHint/);
  assert.match(spark, /right-0 bottom-0 bg-card pl-1 text-\[11px\]/);
  // 空的 aria-label / role 保持不变（读屏仍知道这里是空图）。
  assert.match(
    spark,
    /role="img"[\s\S]{0,160}aria-label=\{t\("publicStatus\.hero\.chartEmpty"\)\}/,
  );
  // 「画不画」取决于几何里有没有可画线段，而不是数值是否为 0。
  assert.match(spark, /line\.path !== null/);
  assert.match(spark, /publicStatus\.hero\.chartEmpty/);
});

test("one card shows the empty hint at most once, on the first empty KPI", () => {
  const hero = read("../components/status/Hero.tsx");
  const spark = read("../components/status/HeroSparkline.tsx");
  // 共享 data-* 标记：卡片记录由哪一列负责这唯一一条提示。
  assert.match(hero, /data-hero-empty-hint=/);
  assert.match(hero, /const emptyHintKpi =/);
  // 按 KPI 顺序找第一张空图；四列全空时就是第一列。
  assert.match(
    hero,
    /emptyHintKpi =\s*latencyEmpty\s*\?\s*"latency"\s*:\s*uptimeEmpty\s*\?\s*"uptime"\s*:\s*rateEmpty\s*\?\s*"rate"\s*:\s*trafficEmpty\s*\?\s*"traffic"\s*:\s*null/,
  );
  // 每张图只按同一份标记决定是否显示文字，不各写一套空态判断。
  assert.match(hero, /showEmptyHint=\{emptyHintKpi === "latency"\}/);
  assert.match(hero, /showEmptyHint=\{emptyHintKpi === "traffic"\}/);
  assert.match(spark, /showEmptyHint\?: boolean/);
  assert.match(spark, /data-empty-hint=\{showEmptyHint \? "true" : "false"\}/);
  // 计数口径：至少两个有效点才画得出趋势，与迷你图的 minPoints: 2 一致。
  assert.match(hero, /function hasTrend\(/);
});

test("uptime stays on a fixed 0–100% axis; latency, rate and traffic use min–max", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  // 可用率保留绝对含义：100% 贴顶、0% 贴底。
  assert.match(spark, /domain: \[0, 1\] as const/);
  // 其它三张图按数据 min–max 缩放，不再从 0 起（速率两条线共用一组 domain）。
  assert.doesNotMatch(spark, /zeroBased: kind ===/);
  assert.doesNotMatch(spark, /minNonZeroGap/);
  assert.match(spark, /dashedGaps: true/);
  assert.match(spark, /smooth: kind !== "uptime"/);
  // 可用率按小时阶梯：几何层打开 step，只有它的 path 允许出现 L。
  assert.match(spark, /domain: \[0, 1\] as const, step: true/);
  assert.match(spark, /minSpan: HERO_MIN_SPAN\[kind\]/);
  assert.match(spark, /HERO_MIN_SPAN = \{/);
  assert.match(spark, /latency: 10/);
  assert.match(spark, /rate: 1_000_000/);
  assert.match(spark, /traffic: 1_000_000_000/);
  const geometry = read("./sparkline.ts");
  assert.match(geometry, /const smooth = options\.smooth === true/);
  assert.match(geometry, /const step = options\.step === true/);
});

test("both locales carry the four chart labels and the empty label", () => {
  const locales = {
    zh: read("../i18n/zh-CN.ts"),
    en: read("../i18n/en.ts"),
  };
  for (const [locale, source] of Object.entries(locales)) {
    for (const key of [
      "chartEmpty",
      "rateChart",
      "latencyChart",
      "uptimeChart",
      "trafficChart",
      "trafficChartValue",
      "traffic",
      "trafficTotal",
    ]) {
      assert.match(
        source,
        new RegExp(`\\b${key}:`),
        `${locale} 缺少 ${key}`,
      );
    }
  }
});

test("continent distribution is a 4px bar with labels above it", () => {
  const hero = read("../components/status/Hero.tsx");
  const regions = read("./statusRegions.ts");
  const css = read("../index.css");
  // 数据层：4px 高 / 2px 间隙 / 其余段 0.35 / 明细最多 8 行。
  assert.match(regions, /REGION_SEGMENT_HEIGHT = 4/);
  assert.match(regions, /REGION_SEGMENT_GAP = 2/);
  assert.match(regions, /REGION_DIMMED_OPACITY = 0\.35/);
  assert.match(regions, /REGION_DETAIL_LIMIT = 8/);
  assert.match(regions, /b\.total - a\.total/);
  assert.match(regions, /continentOrder\(a\.continent\)/);
  assert.match(regions, /share: total > 0 \? group\.total \/ total : 0/);
  // 图例 tags 的宽度由内容决定，不再有「<10% 简称」的宽度对齐逻辑。
  assert.doesNotMatch(regions, /regionLabelMode|REGION_LABEL_SHORT_SHARE/);

  // 填充色与文字色分离：地区条仍用 fill token；地球标记改用白底细边 /
  // 红边异常 / 红色离线（不再绿 / 橙）。
  assert.match(css, /--success-fill: #10b981/);
  assert.match(css, /--warning-fill: #f59e0b/);
  assert.match(css, /--destructive-fill: #ef4444/);
  assert.match(css, /--globe-marker-fill: #ffffff/);
  assert.match(css, /--globe-marker-stroke: #475569/);
  assert.match(css, /--globe-marker-abnormal: var\(--destructive-fill\)/);
  assert.match(css, /--globe-offline: var\(--destructive-fill\)/);
  assert.doesNotMatch(css, /--globe-marker-abnormal: var\(--success-fill\)/);
  assert.doesNotMatch(css, /--globe-marker-abnormal: var\(--warning-fill\)/);

  // 视图层：地区条 / 状态圆点 / 迷你条都走 fill token，不再拿文字色铺面积。
  for (const [status, tone] of [
    ["online", "success"],
    ["partial", "warning"],
    ["offline", "destructive"],
  ]) {
    assert.match(
      hero,
      new RegExp(`${status}: "bg-${tone}-fill"`),
      `地区段缺少 ${tone}-fill`,
    );
  }
  assert.doesNotMatch(hero, /RegionChip|data-region-chip|bg-success\/\[0\.08\]/);
  // 版式：第一行标题 + 图例 tags，第二行整宽堆叠条；文字与条彻底分离。
  assert.match(hero, /data-region-header/);
  assert.match(hero, /data-region-tags/);
  assert.match(hero, /data-region-bar/);
  assert.ok(
    hero.indexOf("data-region-tags") < hero.indexOf("data-region-bar\n"),
    "图例 tags 必须在堆叠条上方",
  );
  // tags 不按段宽对齐：没有 width / borderRightWidth，可以换行、不溢出。
  const tagBlock = hero.slice(
    hero.indexOf("data-region-tags"),
    hero.indexOf("data-region-bar\n"),
  );
  assert.doesNotMatch(tagBlock, /width: `\$\{share/);
  assert.doesNotMatch(tagBlock, /borderRightWidth/);
  assert.match(tagBlock, /flex-wrap/);
  assert.match(tagBlock, /whitespace-nowrap/);
  assert.match(tagBlock, /data-region-label-count/);
  assert.match(tagBlock, /\{group\.online\}\/\{group\.total\}/);
  assert.doesNotMatch(tagBlock, /continentShortNameKey|data-region-label-mode/);
  // 双向联动：tag 与段都挂同一个 onEnter；段另有键盘 focus。
  assert.match(hero, /onPointerEnter=\{\(\) => onEnter\(group\.continent\)\}/);
  assert.match(hero, /onFocus=\{\(\) => onFocus\(group\.continent\)\}/);
  // 堆叠条：整宽、圆角、2px 段缝由透明右边框 + 父级背景色实现。
  assert.match(hero, /w-full items-stretch overflow-hidden rounded-full bg-background/);
  assert.match(hero, /border-transparent bg-clip-padding/);
  assert.doesNotMatch(hero, /h-full shrink-0 rounded-full border-transparent/);
  assert.match(hero, /data-region-segment/);
  assert.match(hero, /width: `\$\{share \* 100\}%`/);
  assert.match(hero, /borderRightWidth/);
  assert.match(hero, /REGION_SEGMENT_HEIGHT/);
  assert.match(hero, /opacity: dimmed \? REGION_DIMMED_OPACITY : 1/);
  // 只读 + 键盘可达：段不是按钮 / 链接，focus 等同 hover。
  assert.match(hero, /role="listitem"/);
  assert.match(hero, /tabIndex=\{0\}/);
  assert.doesNotMatch(
    hero.slice(
      hero.indexOf("function RegionDistribution("),
      hero.indexOf("function RegionDistribution(") + 7000,
    ),
    /onClick|<button|role="button"/,
  );
  // 标签与段一一对应；完整数字常驻，不再需要 tooltip 才看得到。
  assert.match(hero, /data-region-label/);
  assert.match(hero, /segments\.map\(\(segment, index\) =>/);
  assert.doesNotMatch(hero, /labels\.labels\.map|CONTINENT_LABEL_LIMIT/);
  // 图例每项只有中性色块 + 「亚洲 10/13」：不再有孤立的状态圆点。
  assert.match(hero, /data-region-label-swatch/);
  assert.match(hero, /data-region-label-ramp-opacity=\{rampOpacity\}/);
  assert.doesNotMatch(hero, /data-region-label-status/);
  assert.doesNotMatch(hero, /data-region-label-dot/);
  assert.match(hero, /title=\{`\$\{name\} \$\{group\.online\}\/\$\{group\.total\} · \$\{statusText\}`\}/);
  assert.match(hero, /regionStatusKey\(group\.status\)/);
  assert.match(hero, /data-region-row-status/);
  // 只有该洲有离线 / 降级时才追加小字：3 离线（destructive）/ 2 降级（warning）。
  assert.match(hero, /data-region-label-offline/);
  assert.match(hero, /data-region-label-degraded/);
  assert.match(hero, /group\.offline > 0[\s\S]{0,220}countOffline/);
  assert.match(hero, /group\.degraded > 0[\s\S]{0,220}countAbnormal/);
  assert.match(hero, /data-region-label-offline[\s\S]{0,80}text-destructive/);
  assert.match(hero, /data-region-label-degraded[\s\S]{0,80}text-warning/);
  // 说明入口 `?` 属于地区分布这一行，不再是球框角落的绝对定位按钮。
  assert.match(hero, /data-slot="hero-region-hint"/);
  assert.match(hero, /data-globe-hint-placement="region-row"/);
  assert.match(hero, /data-globe-hint-text/);
  assert.doesNotMatch(hero, /data-slot="hero-globe-hint"/);
  // tooltip 两种模式：大洲总览 / 该国明细；每行都有国旗 + 迷你占比条，
  // 数字 tabular、条高 3px 且压在数字下方。
  assert.match(hero, /data-region-overview-row/);
  assert.match(hero, /data-region-detail-row/);
  assert.match(hero, /data-region-flag/);
  assert.match(hero, /data-region-mini-bar/);
  assert.match(hero, /h-\[3px\]/);
  assert.match(hero, /rounded-full bg-muted/);
  assert.match(hero, /tabular-nums/);
  assert.match(hero, /countryCodeToFlag/);
  assert.match(hero, /continentOverview\(groups\)/);
  assert.match(hero, /regionCountryDetails\(group\)/);
  assert.match(hero, /data-region-detail-more/);

  // 主状态标签：淡色底 + 图标 + 文字（13px semibold），色调按结论走。
  // 在线 / 降级 / 离线是同一组里的三个台数（点 + 数字 + 标签）。
  assert.match(hero, /data-slot="hero-status-label"/);
  assert.match(hero, /VERDICT_TONE_CLASS\[verdict\]/);
  assert.match(hero, /VERDICT_ICON\[verdict\]/);
  assert.match(hero, /statusVerdict\(headline\)/);
  assert.match(hero, /statusHeadlineCounts\(headline\)/);
  assert.match(hero, /data-hero-headline-verdict/);
  assert.match(hero, /data-slot="hero-headline-counts"/);
  assert.match(hero, /data-hero-count=\{item\.kind\}/);
  assert.match(hero, /data-hero-count-share=\{item\.share\.toFixed\(6\)\}/);
  // 三组元素（胶囊 / 计数 / 最高负载）同处一条垂直中线：整行与三个子组
  // 都用 items-center；比例条已删除，不能再出现。
  assert.match(
    hero,
    /data-slot="hero-headline-row"[\s\S]{0,160}flex-wrap items-center justify-between/,
  );
  assert.match(
    hero,
    /data-slot="hero-headline"[\s\S]{0,160}flex min-w-0 max-w-full flex-wrap items-center/,
  );
  assert.match(
    hero,
    /data-slot="hero-headline-counts"[\s\S]{0,140}flex min-w-0 flex-wrap items-center/,
  );
  assert.match(
    hero,
    /data-slot="hero-busiest-badge"[\s\S]{0,180}inline-flex max-w-full min-w-0 items-center/,
  );
  assert.doesNotMatch(
    hero,
    /hero-status-bar|hero-status-breakdown|data-hero-status-segment/,
  );
  // 低可用率不再有独立红色胶囊，只作为 24h 可用率卡的副标。
  assert.match(hero, /data-slot="hero-kpi-low-availability"/);
  assert.match(
    hero,
    /data-hero-low-availability=\{headline\.lowAvailability\}/,
  );
  assert.doesNotMatch(
    hero,
    /data-hero-headline-capsule|data-hero-headline-separator|data-hero-low-availability-badge/,
  );
  assert.doesNotMatch(hero, /const breathing|breathing &&|status-breathe/);
  // 旧的整块黄 / 绿胶囊底色不能回来。
  assert.doesNotMatch(hero, /capsuleTone|bg-warning\/8|border-warning\/20/);
  assert.doesNotMatch(hero, /bg-success\/8|border-success\/20/);
  // 最忙节点前的小 CpuIcon（12–14px，muted）。
  assert.match(hero, /CpuIcon/);
  assert.match(hero, /size-3\.5/);
});

test("both locales carry the stacked-region keys", () => {
  const locales = {
    zh: read("../i18n/zh-CN.ts"),
    en: read("../i18n/en.ts"),
  };
  for (const [locale, source] of Object.entries(locales)) {
    for (const key of [
      "regionDistribution",
      "regionUngrouped",
      "regionSegmentAria",
      "regionLabelAria",
      "regionStatusHealthy",
      "regionStatusPartial",
      "regionStatusOffline",
      "regionDetailMore",
    ]) {
      assert.match(
        source,
        new RegExp(`\\b${key}:`),
        `${locale} 缺少 ${key}`,
      );
    }
    // 旧 chips 键已删除，避免两套文案并存。
    for (const removed of [
      "regionChipAria",
      "regionOverflow",
      "regionOverflowTitle",
    ]) {
      assert.doesNotMatch(
        source,
        new RegExp(`\\b${removed}:`),
        `${locale} 仍保留旧键 ${removed}`,
      );
    }
  }
  // 中文核心文案与需求原文一致；英文不是空串。
  assert.match(locales.zh, /regionDistribution: "地区分布"/);
  assert.match(locales.zh, /regionUngrouped: "未分组"/);
  assert.match(locales.zh, /regionSegmentAria: "\{name\}：在线 \{online\} \/ 共 \{total\} 台"/);
  assert.match(
    locales.zh,
    /regionLabelAria: "\{name\}：在线 \{online\} \/ 共 \{total\} 台，\{status\}"/,
  );
  assert.match(locales.zh, /regionStatusHealthy: "正常"/);
  assert.match(locales.zh, /regionStatusPartial: "异常"/);
  assert.match(locales.zh, /regionStatusOffline: "离线"/);
  assert.match(locales.zh, /regionDetailMore: "\+\{count\}"/);
  assert.match(locales.en, /regionDistribution: "Regions"/);
  assert.match(locales.en, /regionUngrouped: "Ungrouped"/);
  assert.match(locales.en, /regionSegmentAria: "\{name\}: \{online\} of \{total\} online"/);
  assert.match(
    locales.en,
    /regionLabelAria: "\{name\}: \{online\} of \{total\} online, \{status\}"/,
  );
  assert.match(locales.en, /regionStatusHealthy: "Healthy"/);
  assert.match(locales.en, /regionStatusPartial: "Degraded"/);
  assert.match(locales.en, /regionStatusOffline: "Offline"/);
  for (const locale of [locales.zh, locales.en]) {
    for (const continent of [
      "as",
      "eu",
      "na",
      "sa",
      "af",
      "oc",
      "an",
      "other",
    ]) {
      assert.match(locale, new RegExp(`\\b${continent}: "`));
    }
  }
  for (const [locale, source] of Object.entries(locales)) {
    for (const key of [
      "verdictPartial",
      "verdictAllOnline",
      "verdictAllOffline",
      "countOnline",
      "countAbnormal",
      "countOffline",
      "lowAvailability",
      "busiestLoad",
    ]) {
      assert.match(
        source,
        new RegExp(`\\b${key}:`),
        `${locale} 缺少 ${key}`,
      );
    }
  }
  assert.match(locales.zh, /verdictPartial: "部分节点异常"/);
  assert.match(locales.zh, /verdictAllOnline: "全部正常"/);
  assert.match(locales.zh, /verdictAllOffline: "全部离线"/);
  assert.match(locales.zh, /countOnline: "\{count\} 在线"/);
  assert.match(locales.zh, /countAbnormal: "\{count\} 降级"/);
  assert.match(locales.zh, /countOffline: "\{count\} 离线"/);
  assert.match(locales.zh, /lowAvailability: "\{count\} 台可用率偏低"/);
  assert.match(locales.en, /verdictPartial: "Some nodes degraded"/);
  assert.match(locales.en, /verdictAllOnline: "All normal"/);
  assert.match(locales.en, /verdictAllOffline: "All offline"/);
  assert.match(locales.en, /countOnline: "\{count\} online"/);
  assert.match(locales.en, /countAbnormal: "\{count\} degraded"/);
  assert.match(locales.en, /countOffline: "\{count\} offline"/);
  assert.match(locales.en, /lowAvailability: "\{count\} with low availability"/);
  // 旧长句键已删除，避免两套文案并存。
  for (const [locale, source] of Object.entries(locales)) {
    for (const removed of [
      "allOnlineLow",
      "partialLow",
      "countsLow",
      "allOfflineLow",
    ]) {
      assert.doesNotMatch(
        source,
        new RegExp(`\\b${removed}:`),
        `${locale} 仍保留旧键 ${removed}`,
      );
    }
    assert.doesNotMatch(source, /台在线，服务正常|当前没有在线节点/);
    assert.doesNotMatch(source, /online, service normal|No nodes online right now/);
  }
});

test("hero tolerates an old backend without series", () => {
  const hero = read("../components/status/Hero.tsx");
  const page = read("../pages/Status.tsx");
  assert.match(hero, /series\?: PublicStatusSeries \| null/);
  // 根级 `series` 是契约位置；旧后端没有该字段时传 null → 空态。
  assert.match(page, /series=\{data\.series \?\? null\}/);
});

test("KPI numbers keep the 19/26/24px scale; units step down and sit on the baseline", () => {
  const hero = read("../components/status/Hero.tsx");
  // 延迟 / 可用率 / 流量仍走 19px（<640）/ 26px（md）/ 24px（≥lg），
  // 字重比标签更深（bold，700）。
  assert.doesNotMatch(hero, /text-base leading-none font-semibold/);
  assert.ok(
    (hero.match(
      /text-\[19px\] leading-none font-bold[^"]*sm:text-\[26px\] lg:text-\[24px\]/g,
    ) ?? []).length >= 3,
    "延迟 / 可用率 / 流量仍用同一档数值字号与更深的字重",
  );
  // 当前总速率收成一档 20px：↓ 与 ↑ 在同一行，数字比其它 KPI 略小但
  // 不再按断点放大，保证 1440 下 `↓ 20.3 MB/s ↑ 6 MB/s` 单行放得下。
  assert.match(
    hero,
    /tnum inline-flex items-baseline gap-1 text-\[20px\] leading-none font-bold whitespace-nowrap/,
  );
  assert.match(
    hero,
    /flex min-w-0 max-sm:flex-col max-sm:gap-1 sm:flex-row sm:items-baseline sm:gap-x-1\.5/,
  );
  // 单位统一缩到 11px（比 12px 的标签再小一档），且都在 baseline 容器里：
  // 不是垂直居中、不是贴底，数字与单位的基线对齐。
  const unitClasses = [
    ...hero.matchAll(
      /data-slot="hero-kpi-unit"[\s\S]{0,220}?className="([^"]+)"/g,
    ),
  ].map((match) => match[1]);
  assert.equal(unitClasses.length, 4, "速率模板 + 延迟 / 可用率 / 流量各一个单位");
  for (const className of unitClasses) {
    assert.match(className, /text-\[11px\]/, className);
    assert.doesNotMatch(className, /text-\[12px\]/, className);
    assert.match(className, /text-muted-foreground/, className);
    assert.match(className, /whitespace-nowrap/, className);
  }
  assert.equal(
    (hero.match(/items-baseline/g) ?? []).length >= 6,
    true,
    "数值 / 速率 / 单位容器都必须用 items-baseline",
  );
  assert.match(
    hero,
    /data-slot="hero-kpi-unit"[\s\S]{0,160}>\s*%\s*<\/span>/,
  );
  assert.match(
    hero,
    /data-slot="hero-kpi-unit"[\s\S]{0,160}>\s*ms\s*<\/span>/,
  );
});

test("KPI subs sit inline to the right of the number, on the same baseline", () => {
  const hero = read("../components/status/Hero.tsx");
  // 数值行固定 24px（md 起）；不再有第二行副标 / 占位行。
  assert.match(hero, /data-slot="hero-kpi-fixed"/);
  assert.match(hero, /data-slot="hero-kpi-value-row"[\s\S]{0,260}md:h-6/);
  assert.match(hero, /items-baseline/);
  assert.doesNotMatch(hero, /data-slot="hero-kpi-subrow"/);
  assert.doesNotMatch(hero, /h-12/);
  // 副标在右侧同一 flex 行：min-w-0 truncate + title 给完整文本。
  assert.match(hero, /data-slot="hero-kpi-inline-sub"/);
  assert.match(
    hero,
    /data-slot="hero-kpi-inline-sub"[\s\S]{0,220}min-w-0[^"]*items-baseline[^"]*truncate/,
  );
  assert.match(hero, /title=\{trafficSubTitle \?\? undefined\}/);
  assert.match(hero, /title=\{lowAvailabilityLabel\}/);
  // 流量副标（累计 + delta）与今日数字同一行，delta 带 ↓ / ↑。
  assert.match(hero, /data-slot="hero-kpi-subvalue"/);
  assert.match(hero, /data-slot="hero-traffic-delta"/);
  assert.match(hero, /data-slot="hero-traffic-delta-arrow"/);
  // 24h 可用率卡的副标承载低可用率台数，紧跟数字右侧。
  assert.match(hero, /data-slot="hero-kpi-low-availability"/);
  // 数值与迷你图之间 16px（比旧版收紧 12px）。
  assert.match(hero, /md:mt-5/);
  // 速率 ≥sm 一行水平排开；390 回退两行（max-sm）。
  assert.match(hero, /data-slot="hero-rate-row"/);
  assert.match(hero, /data-rate-direction=\{direction\}/);
  assert.match(hero, /data-rate-muted=/);
  assert.match(hero, /max-sm:flex-col max-sm:gap-1 sm:flex-row/);
  assert.match(hero, /tnum inline-flex items-baseline gap-1 text-\[20px\]/);
});

test("headline counts use the same buckets as the filter tabs", () => {
  const pub = read("./publicStatus.ts");
  const hero = read("../components/status/Hero.tsx");
  // 在线 / 异常 / 离线三档口径写死在一处，Tab 与顶部共用。
  assert.match(pub, /server\.xray_running === false/);
  assert.match(pub, /abnormal \+= 1/);
  assert.match(pub, /offline = total - online - abnormal/);
  // 计数项由纯函数生成：在线 / 降级 / 离线三项常驻，并各带 share
  // （供截图断言 / 其它消费者读取）。
  assert.match(pub, /export function statusHeadlineCounts/);
  assert.match(pub, /publicStatus\.hero\.countOnline/);
  assert.match(pub, /publicStatus\.hero\.countAbnormal/);
  assert.match(pub, /publicStatus\.hero\.countOffline/);
  assert.match(pub, /share: ratio\(headline\.online\)/);
  assert.match(pub, /share: ratio\(headline\.abnormal\)/);
  assert.match(pub, /share: ratio\(headline\.offline\)/);
  // 徽章条件只有一个：lowAvailability > 0。
  assert.match(pub, /export function statusLowAvailabilityKey/);
  assert.match(pub, /headline\.lowAvailability > 0/);
  // 顶部暴露数字给截图断言，避免从文案里反解析。
  for (const attr of [
    "data-hero-online",
    "data-hero-abnormal",
    "data-hero-offline",
    "data-hero-total",
    "data-hero-low-availability",
    "data-hero-count",
  ]) {
    assert.match(hero, new RegExp(attr));
  }
});

test("the busiest node badge sits on the headline row, not on its own line", () => {
  const hero = read("../components/status/Hero.tsx");
  assert.match(hero, /data-slot="hero-busiest-badge"/);
  assert.match(hero, /bg-muted\/40/);
  assert.match(hero, /rounded-\[6px\]/);
  assert.match(hero, /text-\[11px\]/);
  assert.match(hero, /data-slot="hero-busiest-icon"/);
  assert.match(hero, /data-slot="hero-busiest-name"/);
  assert.match(hero, /data-slot="hero-busiest-load"/);
  assert.match(hero, /tabular-nums text-muted-foreground/);
  assert.match(hero, /\(\{busiestLoad\}\)/);
  // 与胶囊同一行：标题行 justify-between，390 下 badge 居中换行。
  assert.match(hero, /max-sm:mx-auto/);
  const row = hero.slice(
    hero.indexOf('data-slot="hero-headline-row"'),
    hero.indexOf('data-slot="hero-kpi-section"'),
  );
  assert.ok(
    row.indexOf('data-slot="hero-busiest-badge"') > row.indexOf('data-slot="hero-headline"'),
    "最高负载必须在标题胶囊之后、同一行容器内",
  );
});

test("the fourth KPI shows today's traffic and a cumulative subline", () => {
  const hero = read("../components/status/Hero.tsx");
  // 标题「流量」，大数字取 summary.traffic_today，副行取 summary.traffic_month。
  assert.match(hero, /label=\{t\("publicStatus\.hero\.traffic"\)\}/);
  assert.match(hero, /data-kpi="traffic"/);
  assert.match(hero, /data-traffic-today=/);
  assert.match(hero, /data-traffic-total=/);
  assert.match(hero, /summary\.traffic_today/);
  assert.match(hero, /summary\.traffic_month/);
  assert.match(hero, /heroTrafficSeries\(series\)/);
  assert.match(
    hero,
    /<HeroSparkline[\s\S]{0,160}kind="traffic"[\s\S]{0,160}data=\{trafficChart\}/,
  );
  assert.match(hero, /formatByteValue\(totalTraffic\)/);
  // 旧脚注的今日 / 累计流量已删除，脚注只留「最高负载」badge。
  assert.doesNotMatch(hero, /summary\.monthTraffic/);
  assert.doesNotMatch(hero, /publicStatus\.summary\.today/);
  assert.doesNotMatch(hero, /formatBytes\(summary\.traffic_/);
  assert.match(hero, /busiestLoad/);
  assert.match(hero, /data-slot="hero-busiest-badge"/);
});

test("uptime number and chart share one sample source", () => {
  const hero = read("../components/status/Hero.tsx");
  // buckets 全空时，数字也显示 —：不能出现「100% + 数据收集中」。
  assert.match(hero, /const uptimeHasSamples = uptimeChart\.values\.some/);
  assert.match(hero, /averagePercentText = uptimeHasSamples/);
  assert.match(hero, /averageTone = uptimeHasSamples/);
  assert.match(hero, /availabilityPercentText\(averageUptime\)/);
});

test("sparkline is keyboard reachable and exposes the tooltip to AT", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /tabIndex=\{0\}/);
  assert.match(spark, /onKeyDown=\{onKeyDown\}/);
  assert.match(spark, /event\.key === "ArrowLeft"/);
  assert.match(spark, /event\.key === "ArrowRight"/);
  assert.match(spark, /event\.key === "Escape"/);
  assert.match(
    spark,
    /aria-describedby=\{active === null \? undefined : tooltipId\}/,
  );
  assert.match(spark, /aria-live="polite"/);
  assert.doesNotMatch(
    spark,
    /aria-hidden="true"\s+data-slot="hero-sparkline-tooltip"/,
  );
  // 全站统一焦点环会命中 [tabindex]，这里不另造焦点色。
  assert.doesNotMatch(spark, /focus-visible:ring|outline-\[/);
});

test("rate chart shares one min–max axis and colours each arrow like its line", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  const hero = read("../components/status/Hero.tsx");
  assert.match(spark, /const HEIGHT = 24/);
  // 上下行仍是 primary + muted 两条平滑曲线。
  assert.match(spark, /index === 0 \? "text-primary" : "text-muted-foreground"/);
  // ↓ / ↑ 箭头颜色与线一致：rx primary、tx muted；没有图例。
  assert.match(hero, /data-slot="hero-rate-arrow"/);
  assert.match(hero, /direction === "rx"\s*\? "size-3 shrink-0 self-center text-primary"\s*: "size-3 shrink-0 self-center text-muted-foreground"/);
  assert.doesNotMatch(hero, /<Legend|data-chart-legend/);
});

test("empty label is readable: 11px, opaque muted", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /text-\[11px\]/);
  assert.doesNotMatch(spark, /text-\[9px\]/);
  assert.match(
    spark,
    /right-0 bottom-0 bg-card pl-1 text-\[11px\] leading-none text-muted-foreground/,
  );
});

test("the verdict is a 13px semibold label with a pale tone and an icon", () => {
  const hero = read("../components/status/Hero.tsx");
  // 定性文案是主状态标签里的 13px semibold 短句（比台数 11–12px 略大），
  // 淡色底 + 同色文字 + 图标，不再是对比度吃紧的 18/20px 长句。
  assert.match(
    hero,
    /data-slot="hero-status-label"[\s\S]{0,260}text-\[13px\][^"]*font-semibold/,
  );
  assert.match(
    hero,
    /data-hero-headline-verdict-text[\s\S]{0,160}font-semibold/,
  );
  assert.match(hero, /<VerdictIcon /);
  assert.match(hero, /VERDICT_ICON\[verdict\]/);
  assert.match(hero, /bg-success\/10/);
  assert.match(hero, /bg-warning\/10/);
  assert.match(hero, /bg-destructive\/10/);
  assert.doesNotMatch(hero, /text-lg leading-snug font-semibold/);
});

test("hero links continent chips to the globe and shows the month-daily delta", () => {
  const hero = read("../components/status/Hero.tsx");
  const zh = read("../i18n/zh-CN.ts");
  const en = read("../i18n/en.ts");

  // chip 可键盘聚焦、无点击；悬停 / 聚焦都驱动同一份地球目标。
  assert.match(hero, /tabIndex=\{0\}/);
  assert.match(hero, /onPointerEnter=\{\(\) => onEnter/);
  assert.match(hero, /onPointerLeave=\{\(\) => onLeave\(group\.continent\)\}/);
  assert.match(hero, /onFocus=\{\(\) => onFocus\(group\.continent\)\}/);
  assert.match(hero, /onBlur=\{\(\) => onBlur\(group\.continent\)\}/);
  assert.doesNotMatch(hero, /onClick=\{/);
  assert.match(hero, /continentFocusTarget\(group\)/);
  assert.match(hero, /const activeContinent = hoveredContinent \?\? focusedContinent/);
  assert.match(
    hero,
    /<NodeGlobe[\s\S]{0,200}focus=\{globeFocus\}/,
  );

  // 流量 delta：纯函数 + 三个文案 key；缺失时整句不渲染。
  assert.match(hero, /trafficMonthDailyDelta\(/);
  assert.match(hero, /data-slot="hero-traffic-delta"/);
  // delta 与今日数字同一行（右侧），带 ↓ / ↑ 小箭头；文字仍是 muted。
  const trafficStart = hero.indexOf('kpi="traffic"');
  assert.ok(trafficStart > 0);
  const trafficSub = hero.slice(trafficStart);
  assert.match(trafficSub, /text-muted-foreground/);
  assert.match(trafficSub, /data-slot="hero-traffic-delta-arrow"/);
  assert.match(trafficSub, /trafficDelta\.tone === "up"/);
  assert.match(trafficSub, /trafficDelta\.tone === "down"/);
  assert.doesNotMatch(hero, /TRAFFIC_DELTA_TONE_CLASS/);
  assert.match(
    hero,
    /trafficDelta === null \|\|\s*trafficDeltaText === null \? null/,
  );
  for (const source of [zh, en]) {
    for (const key of [
      "trafficVsMonthUp",
      "trafficVsMonthDown",
      "trafficVsMonthFlat",
    ]) {
      assert.ok(source.includes(`${key}:`), `缺少 i18n 键 ${key}`);
    }
  }
  assert.match(zh, /trafficVsMonthUp: "较本月日均 \+{percent}%"/);
  assert.match(en, /trafficVsMonthFlat: "In line with the monthly daily average"/);
});

test("hero sparklines use smoothing, except the hourly uptime staircase", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  const geometry = read("./sparkline.ts");
  // 延迟 / 速率 / 流量显式开启平滑；可用率走 step（只有它的 path 允许 L）。
  assert.match(spark, /smooth: kind !== "uptime"/);
  assert.match(spark, /step: true/);
  assert.match(geometry, /smooth\?: boolean/);
  assert.match(geometry, /step\?: boolean/);
  assert.match(geometry, /if \(step\) \{/);
  assert.match(geometry, /const smooth = options\.smooth === true/);
  assert.match(geometry, /function monotoneTangents/);
  assert.match(geometry, /function hermiteSegment/);
  assert.match(geometry, /const tangents = new Map<number, number>/);
  assert.match(geometry, /tangentAt\(index - 1\)/);
  // 平滑段必须用 C，且不能再把相邻点用 L 连起来。
  const builder = geometry.slice(
    geometry.indexOf("function createCurvePathBuilder"),
    geometry.indexOf("/**\n * 显著下跌点"),
  );
  assert.match(builder, /hermiteSegment\(current, point, fromTangent, toTangent\)/);
  assert.match(builder, /straightSegment\(current, point\)/);
  assert.match(geometry, /return `C\$\{fixed\(from\.x \+ dx\)/);
  // 非 step 的平滑模式里，缺口补线 / 面积底边也写成共线 C。
  assert.match(
    geometry,
    /smooth\s*\?\s*straightSegment\(current, point\)\s*:\s*`L\$\{fixed/,
  );
  // 面积顶边复用同一条曲线，并在底部闭合。
  assert.match(geometry, /segment\.curve\(/);
  assert.match(geometry, /segment\.line\(\{ x: last\.x, y: height \}\)/);
  assert.match(geometry, /areaSegments\.push\(`\$\{d\} Z`\)/);
});

test("uptime and latency mark significant drops with one semantic dot", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  const geometry = read("./sparkline.ts");
  // 只有这两张图标点；速率 / 累计流量不标。
  assert.match(
    spark,
    /kind === "uptime" \|\| kind === "latency"[\s\S]{0,200}sparklineDrops\(values\)/,
  );
  assert.match(geometry, /SPARKLINE_DROP_THRESHOLD = 0\.15/);
  assert.match(geometry, /export function sparklineDrops/);
  assert.match(geometry, /current > previous \|\| current > next/);
  // 2.5px 半径 = 5px 直径；颜色按语义：可用率 destructive、延迟 primary。
  assert.match(spark, /data-slot="hero-sparkline-drop"/);
  assert.match(spark, /data-drop-index=\{drop\.index\}/);
  assert.match(spark, /data-drop-value=\{drop\.value\}/);
  assert.match(spark, /data-drop-ratio=\{drop\.drop\.toFixed\(4\)\}/);
  assert.match(spark, /"block size-\[5px\] rounded-full"/);
  assert.match(spark, /kind === "uptime" \? "bg-destructive" : "bg-primary"/);
  // 只淡入一次 200ms；减弱动效时不挂动画类。
  assert.match(spark, /"animate-in fade-in-0 duration-200"/);
  assert.match(spark, /reducedMotion \? null : "animate-in fade-in-0 duration-200"/);
  assert.match(spark, /usePrefersReducedMotion\(\)/);
  assert.doesNotMatch(spark, /animate-(pulse|bounce|ping|spin)/);
  assert.doesNotMatch(spark, /infinite/);
  // 圆点不拦截指针：悬停仍由 SVG 命中，tooltip 逻辑不变。
  assert.match(spark, /className="pointer-events-none absolute -translate-x-1\/2 -translate-y-1\/2"/);
  assert.match(spark, /aria-hidden="true"/);
  // tooltip 仍然读原始 values，不因标点改数据。
  assert.match(spark, /const value = values\[index\]/);
});
