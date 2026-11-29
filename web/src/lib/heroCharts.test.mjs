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
 * - 图本身保持克制（1px、20/24px、无坐标轴 / 网格 / 图例），空态用虚线而不是 0 平线。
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
  assert.doesNotMatch(hero, /lg:absolute/);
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
  // 图例收成球右下角的一行小字（图标 + 文案）：悬停 / 聚焦由 Tooltip 展开。
  assert.match(hero, /data-slot="hero-globe-hint"/);
  assert.match(hero, /data-globe-hint-placement="bottom-right"/);
  assert.match(
    hero,
    /className="absolute right-0 bottom-0[^"]*text-\[11px\][^"]*text-muted-foreground/,
  );
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /<TooltipTrigger asChild>/);
  assert.match(hero, /<TooltipContent/);
  assert.match(hero, /Rotate3dIcon/);
  assert.match(hero, /t\("publicStatus\.hero\.globeDragHint"\)/);
  assert.match(hero, /t\("publicStatus\.hero\.globeDragHintShort"\)/);
  // 右上角孤立的 `?` 已删除，不再常驻说明行。
  assert.doesNotMatch(hero, /CircleHelpIcon/);
  assert.doesNotMatch(hero, /className="absolute top-0 right-0/);
  assert.doesNotMatch(hero, /<p[\s\S]{0,160}data-slot="hero-globe-hint"/);
  // 胶囊现在是一个可换行的 inline-flex，贴着卡片左缘；旧的 24/32rem 上限
  // 和 34rem 固定 KPI 宽度都不能回来。
  assert.match(hero, /inline-flex min-w-0 max-w-full flex-wrap items-center/);
  assert.doesNotMatch(hero, /lg:max-w-\[(?:24|32)rem\]/);
  assert.doesNotMatch(hero, /34rem/);
  // 四列等分铺满卡片内容宽度：不再封顶 240px，列距 40px（32–44 区间内）。
  // 1440 下每组约 210px，趋势线随列宽一起变长。
  assert.match(hero, /md:grid-cols-4/);
  assert.doesNotMatch(hero, /minmax\(0,240px\)/);
  assert.match(hero, /md:gap-x-10/);
  assert.doesNotMatch(hero, /md:gap-x-11/);
  assert.doesNotMatch(hero, /md:gap-x-12/);
  assert.doesNotMatch(hero, /xl:gap-x-12/);
  assert.doesNotMatch(hero, /md:gap-5/);
  // 列宽等分后迷你图跟随列宽（`w-full`），宽屏用 mt-auto 贴底保持四张图同一条水平线。
  assert.match(hero, /md:mt-auto/);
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
  // Tailwind 的 grid-cols-4 就是 repeat(4, minmax(0, 1fr))：等分且可收缩。
  assert.match(hero, /md:grid-cols-4/);
  const gap = Number(hero.match(/md:gap-x-(\d+)/)?.[1]);
  assert.ok(Number.isFinite(gap), "四列之间必须有列距");
  assert.ok(
    gap * 4 >= 32 && gap * 4 <= 44,
    `列距应在 32–44px，实测 ${gap * 4}px`,
  );
  // 不再给统计区设宽度上限：网格铺满卡片内容宽度，趋势线跟着列宽变长。
  const section = hero.slice(
    hero.indexOf('data-slot="hero-kpi-section"'),
    hero.indexOf("</div>", hero.indexOf('data-slot="hero-kpi-grid"')),
  );
  assert.doesNotMatch(section, /max-w-|w-\[/);
});

test("card sections are grouped by a 16px gap, not stretched to the globe", () => {
  const hero = read("../components/status/Hero.tsx");
  // 页头压缩后卡片不再被地球撑高：去掉 h-full / justify-evenly，四段按
  // 16px 段间距自然排布，剩余高度不再均分到卡片内部。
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
  // <lg 的 12px 外边距仍保留，分区标题与条之间不贴在一起。
  assert.match(hero, /flex min-w-0 flex-col gap-1\.5 pt-3 lg:pt-0/);
  // 第一行是标题 + 图例 tags（可换行），第二行才是整宽条。
  assert.match(hero, /data-region-title/);
  assert.match(hero, /data-region-header/);
  assert.match(hero, /data-region-labels[\s\S]{0,160}flex-wrap/);
  // 地区 chips 不再用 mt-auto 吃掉全部剩余高度（那正是旧版的大空隙）。
  assert.doesNotMatch(hero, /mt-auto flex min-w-0 flex-wrap/);
});

test("mini charts are footnotes: 1.5px line, 20/24px tall, no axes or legend", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /strokeWidth=\{1\.5\}/);
  assert.doesNotMatch(spark, /strokeWidth=\{1\}/);
  assert.doesNotMatch(spark, /recharts|CartesianGrid|XAxis|YAxis|Legend/);
  // 20px（手机）/ 24px（桌面）：是数字的注脚，不是独立图表。
  assert.match(spark, /h-5/);
  assert.match(spark, /md:h-6/);
  assert.doesNotMatch(spark, /md:h-12/);
  // 延迟 / 可用率 / 累计流量保持一层线色渐变：顶部 15%、底部 0。
  const opacity = Number(
    spark.match(/stopOpacity="([\d.]+)"/)?.[1] ?? "0",
  );
  assert.equal(opacity, 0.15, `面积顶部透明度应为 15%，实测 ${opacity}`);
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

test("sparkline bridges no-data buckets instead of breaking the line", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  // null 不再抬笔：几何层把缺口补成贴底横线，组件再把补线涂成 muted。
  assert.match(spark, /bridgeGaps: true/);
  assert.match(spark, /data-slot="hero-sparkline-gap"/);
  assert.match(spark, /line\.gapPath === null/);
  assert.match(spark, /className="text-muted-foreground"/);
  // 补线画在数据线之后，缺口段不会被主色“串”过去。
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

test("uptime uses a fixed 0–100% axis, rate and traffic stay zero-based", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /domain: \[0, 1\] as const/);
  assert.match(spark, /zeroBased: kind === "rate" \|\| kind === "traffic"/);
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
  // 数据层：4px 高 / 1px 间隙 / 其余段 0.35 / 明细最多 8 行。
  assert.match(regions, /REGION_SEGMENT_HEIGHT = 4/);
  assert.match(regions, /REGION_SEGMENT_GAP = 1/);
  assert.match(regions, /REGION_DIMMED_OPACITY = 0\.35/);
  assert.match(regions, /REGION_DETAIL_LIMIT = 8/);
  assert.match(regions, /b\.total - a\.total/);
  assert.match(regions, /continentOrder\(a\.continent\)/);
  assert.match(regions, /share: total > 0 \? group\.total \/ total : 0/);
  // 图例 tags 的宽度由内容决定，不再有「<10% 简称」的宽度对齐逻辑。
  assert.doesNotMatch(regions, /regionLabelMode|REGION_LABEL_SHORT_SHARE/);

  // 填充色与文字色分离：fill token 三档都有，地球节点也改读 fill token。
  assert.match(css, /--success-fill: #10b981/);
  assert.match(css, /--warning-fill: #f59e0b/);
  assert.match(css, /--destructive-fill: #ef4444/);
  assert.match(css, /--globe-online: var\(--success-fill\)/);
  assert.match(css, /--globe-partial: var\(--warning-fill\)/);
  assert.match(css, /--globe-offline: var\(--destructive-fill\)/);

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
  // 堆叠条：整宽、圆角、1px 段缝由透明右边框 + 父级背景色实现。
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
  assert.match(hero, /segments\.map\(\(segment\) =>/);
  assert.doesNotMatch(hero, /labels\.labels\.map|CONTINENT_LABEL_LIMIT/);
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

  // 标题胶囊：定性结论 + 分隔线 + 分色计数 +（可选）低可用率徽章。
  // 外层是 muted 底 / border-border，不再整块黄底；只有 partial 定性呼吸。
  assert.match(hero, /border-border\/60/);
  assert.match(hero, /bg-muted\/40/);
  assert.match(hero, /data-hero-headline-capsule/);
  assert.match(hero, /statusVerdict\(headline\)/);
  assert.match(hero, /statusHeadlineCounts\(headline\)/);
  assert.match(hero, /data-hero-headline-verdict/);
  assert.match(hero, /data-hero-headline-separator/);
  assert.match(hero, /data-hero-headline-counts/);
  assert.match(hero, /data-hero-count=\{item\.kind\}/);
  assert.match(hero, /data-hero-low-availability-badge/);
  assert.match(hero, /const breathing = verdict === "partial"/);
  assert.match(hero, /breathing && "status-breathe"/);
  // 旧的三档胶囊底色 / 长句拼接不能回来。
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
  assert.match(locales.zh, /regionDetailMore: "\+\{count\}"/);
  assert.match(locales.en, /regionDistribution: "Regions"/);
  assert.match(locales.en, /regionUngrouped: "Ungrouped"/);
  assert.match(locales.en, /regionSegmentAria: "\{name\}: \{online\} of \{total\} online"/);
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

test("KPI numbers keep the 19/26/24px scale; rate is a compact 20px pair", () => {
  const hero = read("../components/status/Hero.tsx");
  // 延迟 / 可用率 / 流量仍走 19px（<640）/ 26px（md）/ 24px（≥lg）。
  assert.doesNotMatch(hero, /text-base leading-none font-semibold/);
  assert.ok(
    (hero.match(
      /text-\[19px\] leading-none font-semibold[^"]*sm:text-\[26px\] lg:text-\[24px\]/g,
    ) ?? []).length >= 3,
    "延迟 / 可用率 / 流量仍用同一档数值字号",
  );
  // 当前总速率收成一档 20px：↓ 与 ↑ 在同一行，数字比其它 KPI 略小但
  // 不再按断点放大，保证 1440 下 `↓ 20.3 MB/s ↑ 6 MB/s` 单行放得下。
  assert.match(
    hero,
    /tnum inline-flex items-baseline gap-1 text-\[20px\] leading-none font-semibold whitespace-nowrap/,
  );
  assert.match(
    hero,
    /flex min-w-0 max-sm:flex-col max-sm:gap-1 sm:flex-row sm:items-baseline sm:gap-x-1\.5/,
  );
  // 单位统一 11px（速率）或 12px（其它三列）且不换行；390 下 12px 收到 11px。
  const units = [
    ...hero.matchAll(
      /text-\[12px\] text-muted-foreground font-normal whitespace-nowrap max-sm:text-\[11px\]/g,
    ),
  ];
  assert.equal(units.length, 3, "延迟 / 可用率 / 流量单位用 12px / 390 11px 这一档");
  const rateUnits = [
    ...hero.matchAll(
      /text-\[11px\] text-muted-foreground font-normal whitespace-nowrap/g,
    ),
  ];
  assert.equal(rateUnits.length, 1, "速率模板的单位是 11px");
  assert.equal(
    (hero.match(/data-slot="hero-kpi-unit"/g) ?? []).length,
    4,
    "速率模板 + 延迟 / 可用率 / 流量各一个单位",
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

test("KPI values live in one fixed 48px box, so the four charts share a baseline", () => {
  const hero = read("../components/status/Hero.tsx");
  // 主数值 + 辅助行放在固定高度容器里：四列无论几行数值都占 48px。
  assert.match(hero, /data-slot="hero-kpi-fixed"/);
  assert.match(hero, /h-12/);
  assert.doesNotMatch(hero, /h-16/);
  // 流量辅助行强制单行：nowrap + 溢出截断，不回两行。
  const subrow = hero.slice(
    hero.indexOf('data-slot="hero-kpi-subrow"'),
    hero.indexOf('data-slot="hero-kpi-subrow"') + 400,
  );
  assert.match(subrow, /whitespace-nowrap/);
  assert.match(subrow, /overflow-hidden/);
  assert.match(hero, /data-slot="hero-kpi-subvalue"[\s\S]{0,160}truncate/);
  // 速率 ≥sm 一行水平排开；390 回退两行（max-sm），仍落在 48px 内。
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
  // 计数项由纯函数生成：在线 / 离线常驻，异常 > 0 才插入降级项。
  assert.match(pub, /export function statusHeadlineCounts/);
  assert.match(pub, /publicStatus\.hero\.countOnline/);
  assert.match(pub, /publicStatus\.hero\.countAbnormal/);
  assert.match(pub, /publicStatus\.hero\.countOffline/);
  assert.match(pub, /if \(headline\.abnormal > 0\)/);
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
  assert.match(hero, /tabular-nums text-warning/);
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

test("rate chart floors nonzero values and keeps 0 on the baseline", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  assert.match(spark, /minNonZeroGap: 3/);
  assert.match(spark, /const HEIGHT = 24/);
  // 上下行仍是 primary + muted 两条平滑曲线（颜色不动）。
  assert.match(spark, /index === 0 \? "text-primary" : "text-muted-foreground"/);
  assert.match(spark, /smooth: true/);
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

test("the verdict is a 12px semibold label inside the capsule", () => {
  const hero = read("../components/status/Hero.tsx");
  // 定性文案是 12px 胶囊里的 semibold 短句，不再是对比度吃紧的 18/20px 长句。
  assert.match(hero, /text-\[12px\]/);
  assert.match(
    hero,
    /data-hero-headline-verdict-text[\s\S]{0,160}font-semibold/,
  );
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
  assert.match(hero, /TRAFFIC_DELTA_TONE_CLASS\[trafficDelta\.tone\]/);
  assert.match(hero, /trafficDelta === null \|\| trafficDeltaText === null \? null/);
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

test("hero sparklines use monotone cubic smoothing, not a staircase", () => {
  const spark = read("../components/status/HeroSparkline.tsx");
  const geometry = read("./sparkline.ts");
  // 组件显式开启平滑；几何层用 Fritsch–Carlson 切线，输出 C 命令。
  assert.match(spark, /smooth: true/);
  assert.match(geometry, /smooth\?: boolean/);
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
  // 缺口补线 / 面积底边也写成共线 C，整条 path 只有 M / C。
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
