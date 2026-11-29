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
  // 地球区域：外层仍占最后 1 列，内层地球定尺 280×280（390 下 232）并居中。
  assert.match(hero, /data-slot="hero-globe-stage"/);
  assert.match(hero, /sm:col-span-1/);
  assert.match(hero, /data-slot="hero-globe-frame"/);
  assert.match(hero, /w-\[232px\] max-w-full sm:w-\[280px\]/);
  assert.doesNotMatch(hero, /max-w-\[340px\]/);
  assert.doesNotMatch(hero, /lg:max-w-none/);
  const stage = hero.slice(
    hero.indexOf('data-slot="hero-globe-stage"'),
    hero.indexOf('data-slot="hero-globe-frame"'),
  );
  for (const banned of ["bg-card", "bg-background", "border", "ring-", "shadow"]) {
    assert.ok(!stage.includes(banned), `地球区域不该有 ${banned}`);
  }
  // 图例收成一个小问号按钮：悬停 / 聚焦由 Tooltip 展开，不再常驻一行说明。
  assert.match(hero, /data-slot="hero-globe-hint"/);
  assert.match(hero, /className="absolute top-0 right-0[^"]*max-sm:min-w-7/);
  assert.match(hero, /aria-label=\{t\("publicStatus\.hero\.globeHintAria"\)\}/);
  assert.match(hero, /<TooltipTrigger asChild>/);
  assert.match(hero, /<TooltipContent/);
  assert.match(hero, /CircleHelpIcon/);
  assert.match(hero, /t\("publicStatus\.hero\.globeHint"\)/);
  assert.doesNotMatch(hero, /<p[\s\S]{0,160}data-slot="hero-globe-hint"/);
  // 结论句可以长到 32rem；旧的 24rem 上限和 34rem 固定 KPI 宽度都不能回来。
  assert.match(hero, /lg:max-w-\[32rem\]/);
  assert.doesNotMatch(hero, /lg:max-w-\[24rem\]/);
  assert.doesNotMatch(hero, /34rem/);
  // 四列等分铺满卡片内容宽度：不再封顶 240px，列距 40px（32–44 区间内）。
  // 1440 下每组约 210px，趋势线随列宽一起变长。
  assert.match(hero, /md:grid-cols-4/);
  assert.doesNotMatch(hero, /minmax\(0,240px\)/);
  assert.doesNotMatch(hero, /w-\[240px\]/);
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
  assert.match(hero, /data-slot="hero-footer-line"/);
  assert.match(hero, /<RegionDistribution\s+groups=\{regionGroups\}/);
  assert.match(hero, /segments=\{segments\}/);
  assert.match(hero, /activeContinent=\{activeContinent\}/);
  assert.match(hero, /data-slot="hero-region-distribution"/);
  assert.match(hero, /data-region-segment/);
  assert.doesNotMatch(hero, /border-t border-border pt-4/);
  assert.doesNotMatch(hero, /border-t border-border pt-3/);
  assert.match(
    hero,
    /<div className="mt-5 min-w-0 lg:mt-0">[\s\S]{0,400}data-slot="hero-footer-line"/,
  );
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

test("card sections are evenly spread with no gap over 28px at lg", () => {
  const hero = read("../components/status/Hero.tsx");
  // ≥lg 卡片被地球撑高：四段（标题 / 统计 / 脚注 / 地区分布）用 space-evenly
  // 分组，12px 是段间距的下限；1440 下多出来的高度平均分给段间距与卡片上下
  // 内边距，实测约 27px，不会堆在脚注与地区 chips 之间。
  // 若换成 justify-between，280px 卡片会把剩余高度全塞进三段间距，超过 28px 上限。
  assert.match(hero, /lg:h-full lg:justify-evenly lg:gap-3/);
  assert.doesNotMatch(hero, /justify-between/);
  // <lg 的 20 / 20 / 12px 外边距在 ≥lg 清零，交给 flex 的段间距。
  assert.match(
    hero,
    /data-slot="hero-kpi-section"\s+className="mt-5 min-w-0 lg:mt-0"/,
  );
  assert.match(hero, /<div className="mt-5 min-w-0 lg:mt-0">/);
  assert.match(hero, /pt-3[\s\S]{0,120}sm:flex-row/);
  // 标题在最左、标签行在标题右侧同一行；<sm 时标题自己一行、标签换行。
  assert.match(hero, /data-region-title/);
  assert.match(hero, /max-sm:gap-1/);
  assert.match(hero, /data-region-labels[\s\S]{0,120}flex-wrap/);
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
  // 三张图都有面积填充，且只有一层线色渐变：顶部 15%、底部 0。
  const opacity = Number(
    spark.match(/stopOpacity="([\d.]+)"/)?.[1] ?? "0",
  );
  assert.equal(opacity, 0.15, `面积顶部透明度应为 15%，实测 ${opacity}`);
  assert.match(spark, /stopColor="currentColor"/);
  assert.match(spark, /stopOpacity="0"/);
  assert.match(spark, /linearGradient/);
  assert.match(spark, /className=\{lineClass\(index\)\}/);
  assert.doesNotMatch(spark, /fillOpacity=/);
  // 面积逐条 series 渲染：速率上下行各一片，不是只给其中一条。
  assert.match(spark, /line\.area === null/);
  assert.doesNotMatch(spark, /kind !== "rate" && line\.area/);
  assert.match(spark, /\{ values: rx, area: true \}/);
  assert.match(spark, /\{ values: tx, area: true \}/);
  assert.match(spark, /: \[\{ values, area: true \}\]/);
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
  assert.match(regions, /REGION_LABEL_SHORT_SHARE = 0\.1/);
  assert.match(regions, /REGION_DIMMED_OPACITY = 0\.35/);
  assert.match(regions, /REGION_DETAIL_LIMIT = 8/);
  assert.match(regions, /b\.total - a\.total/);
  assert.match(regions, /continentOrder\(a\.continent\)/);
  assert.match(regions, /share: total > 0 \? group\.total \/ total : 0/);
  assert.match(regions, /regionLabelMode/);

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
  // 堆叠条：4px 高、胶囊圆角；1px 段间距由透明右边框 + padding clip 实现，
  // 元素宽度仍严格等于占比。标签在条上方，且比条先出现。
  assert.match(hero, /data-region-bar/);
  assert.ok(
    hero.indexOf("data-region-labels") <
      hero.indexOf("data-region-bar\n"),
    "标签行必须在堆叠条上方",
  );
  assert.match(hero, /data-region-segment/);
  assert.match(hero, /width: `\$\{share \* 100\}%`/);
  assert.match(hero, /borderRightWidth/);
  assert.match(hero, /bg-clip-padding/);
  assert.match(hero, /rounded-full/);
  assert.match(hero, /REGION_SEGMENT_HEIGHT/);
  assert.match(hero, /opacity: dimmed \? REGION_DIMMED_OPACITY : 1/);
  // 只读 + 键盘可达：段不是按钮 / 链接，focus 等同 hover。
  assert.match(hero, /role="listitem"/);
  assert.match(hero, /tabIndex=\{0\}/);
  assert.match(hero, /onFocus=\{/);
  assert.match(hero, /onPointerEnter=\{/);
  assert.doesNotMatch(
    hero.slice(
      hero.indexOf("function RegionDistribution("),
      hero.indexOf("function RegionDistribution(") + 6000,
    ),
    /onClick|<button|role="button"/,
  );
  // 标签与段一一对齐：每个段一个容器、宽度 = 占比；<10% 用「状态点 + 简称」，
  // 完整数字只进 tooltip，不再只剩一个孤零零的圆点。
  assert.match(hero, /data-region-label/);
  assert.match(hero, /segments\.map\(\(segment, index\) =>/);
  assert.doesNotMatch(hero, /labels\.labels\.map|CONTINENT_LABEL_LIMIT/);
  assert.match(hero, /data-region-label-mode=\{full \? "full" : "short"\}/);
  assert.match(hero, /regionLabelMode\(share\)/);
  assert.match(hero, /continentShortNameKey/);
  // 宽度 = 占比；最小宽度只保证放得下状态点，390 下允许换行而不是截字。
  assert.match(hero, /min-w-2\.5/);
  assert.match(hero, /max-sm:min-w-max/);
  assert.match(hero, /onPointerEnter=\{\(\) => onEnter\(group\.continent\)\}/);
  // 窄容器（390 的 12.5% 段）只留名称，数字交给 tooltip；不出现半截文字。
  assert.match(
    css,
    /\[data-region-label-mode="full"\]\s*{\s*container-type: inline-size/,
  );
  // 短标签不能设 container-type，否则 min-width: max-content 失效、简称被截断。
  assert.doesNotMatch(css, /\[data-region-label\]\s*{[^}]*container-type/);
  assert.match(
    css,
    /@container \(max-width: 46px\)[\s\S]{0,120}\[data-region-label-count\]/,
  );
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

  // 标题行浅色胶囊：警告态用 warning/8 + warning/20；只有「活着」的状态点
  // 复用 .status-breathe（2s、opacity 1→0.55），离线 / 异常保持静止。
  assert.match(hero, /bg-warning\/8/);
  assert.match(hero, /border-warning\/20/);
  assert.match(hero, /data-hero-headline-capsule/);
  assert.match(hero, /calm && "status-breathe"/);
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
    // <10% 的窄标签用简称；两套语言都必须有这一组键。
    assert.match(locale, /continentsShort: \{/);
    const short = locale.slice(locale.indexOf("continentsShort:"));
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
      assert.match(short.slice(0, 400), new RegExp(`\\b${continent}: "`));
    }
  }
  assert.match(locales.zh, /sa: "南美"/);
  assert.match(locales.zh, /na: "北美"/);
  assert.match(locales.en, /sa: "S\. Am\."/);
});

test("hero tolerates an old backend without series", () => {
  const hero = read("../components/status/Hero.tsx");
  const page = read("../pages/Status.tsx");
  assert.match(hero, /series\?: PublicStatusSeries \| null/);
  // 根级 `series` 是契约位置；旧后端没有该字段时传 null → 空态。
  assert.match(page, /series=\{data\.series \?\? null\}/);
});

test("all four KPI numbers share the 19/26/24px scale and 12px units", () => {
  const hero = read("../components/status/Hero.tsx");
  // 速率不再是最小的 16px 数值；四个数字都走 19px（<640）/ 26px（md）/ 24px（≥lg）。
  // ≥lg 收一档是为了让「11.7 MB/s ↑ 3.35 MB/s」在左栏不换行。
  assert.doesNotMatch(hero, /text-base leading-none font-semibold/);
  assert.ok(
    (hero.match(
      /text-\[19px\] leading-none font-semibold[^"]*sm:text-\[26px\] lg:text-\[24px\]/g,
    ) ?? []).length >= 4,
    "延迟 / 可用率 / 速率 / 流量都要用同一档数值字号",
  );
  // 速率值整体不换行；放不下时让两个方向换行，而不是缩字号。
  assert.match(
    hero,
    /text-\[19px\] leading-none font-semibold whitespace-nowrap sm:text-\[26px\] lg:text-\[24px\]/,
  );
  // `%` 从大数字里拆出来，和 ms / MB\/s 一样是 12px muted、不跟随主数值字号；
  // 390 下收到 11px，且单位本身不换行。
  const units = [
    ...hero.matchAll(
      /text-\[12px\] text-muted-foreground font-normal whitespace-nowrap max-sm:text-\[11px\]/g,
    ),
  ];
  assert.equal(units.length, 4, "四个单位都要用 12px / 390 11px 这一档");
  assert.equal(
    (hero.match(/data-slot="hero-kpi-unit"/g) ?? []).length,
    4,
    "速率、延迟、可用率、流量各有一个单位",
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
  // 旧脚注的今日 / 累计流量已删除，脚注只留最忙节点。
  assert.doesNotMatch(hero, /summary\.monthTraffic/);
  assert.doesNotMatch(hero, /publicStatus\.summary\.today/);
  assert.doesNotMatch(hero, /formatBytes\(summary\.traffic_/);
  assert.match(hero, /最忙节点/);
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

test("the verdict is one weight step heavier without changing size", () => {
  const hero = read("../components/status/Hero.tsx");
  // 只提字重：字号、字距、颜色都不动。
  assert.match(
    hero,
    /text-lg leading-snug font-semibold tracking-tight text-pretty sm:text-xl/,
  );
  // 结论句本身不提字重；其它地方（如地区 chip）允许 font-medium。
  assert.doesNotMatch(hero, /text-lg leading-snug font-medium/);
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
