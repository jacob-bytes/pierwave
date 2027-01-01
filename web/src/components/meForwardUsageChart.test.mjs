import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import zh from "../i18n/zh-CN.ts";
import en from "../i18n/en.ts";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

function hasKey(dict, key) {
  return key
    .split(".")
    .reduce((node, part) => (node == null ? undefined : node[part]), dict);
}

const CARD = "components/me/MyForwardUsageCard.tsx";
const source = read(CARD);

test("卡头汇总分两段：转发 / 转发链，数字走 MeNumber（等宽 + 单位小字）", () => {
  assert.match(source, /data-slot="me-forward-usage-summary"/);
  assert.match(source, /slot="me-forward-usage-forward"/);
  assert.match(source, /slot="me-forward-usage-chain"/);
  // 汇总只用 weighted 口径，不再把 raw 与 billed 各列一遍。
  assert.match(source, /formatBytes\(series\.totals\.forward\)/);
  assert.match(source, /formatBytes\(series\.totals\.chain\)/);
  assert.equal(
    (source.match(/<MeNumber/g) ?? []).length,
    2,
    "summary must render exactly two MeNumber figures",
  );
  assert.match(source, /SUMMARY_VALUE_CLASS/);
  assert.match(source, /SUMMARY_UNIT_CLASS/);
  assert.match(source, /text-\[18px\] leading-none/);
  assert.match(source, /text-\[11px\] leading-none/);
});

test("计费口径说明放在卡头右侧，不占数据行", () => {
  assert.match(
    source,
    /<CardAction className="text-\[11px\] text-muted-foreground">/,
  );
  assert.match(source, /t\("forwardUsage\.chartBilled"\)/);
  // 数据行只剩两段数值，第三段说明不再挤进同一行。
  assert.equal(
    (source.match(/<dt className="text-muted-foreground">/g) ?? []).length,
    2,
  );
});

test("双线图：两条 path、primary / chart-secondary、图例明确", () => {
  assert.match(source, /data-slot="me-forward-usage-line-forward"/);
  assert.match(source, /data-slot="me-forward-usage-line-chain"/);
  assert.match(source, /stroke="var\(--primary\)"/);
  assert.match(source, /stroke="var\(--chart-secondary\)"/);
  // 自绘 SVG，不引入新的图表依赖；复用纯几何模块。
  assert.match(source, /<svg/);
  assert.doesNotMatch(source, /from "recharts"/);
  assert.match(source, /forwardChainChart/);
  assert.match(source, /vectorEffect="non-scaling-stroke"/);
  // 两条线共用百分比 viewBox，390 下不靠固定像素宽度撑开。
  assert.match(source, /viewBox=\{`0 0 \$\{CHART_UNITS\} \$\{CHART_UNITS\}`\}/);
  assert.match(source, /preserveAspectRatio="none"/);
  assert.match(source, /className="pointer-events-none absolute inset-0 size-full overflow-visible"/);

  assert.match(source, /data-slot="me-forward-usage-legend"/);
  assert.match(source, /t\("forwardUsage\.forwardLabel"\)/);
  assert.match(source, /t\("forwardUsage\.chainLabel"\)/);
  // 图例样本与线同色。
  assert.match(source, /series === "forward" \? "bg-primary" : "bg-chart-secondary"/);
});

test("x 轴 7 个日期，首尾贴边不越界", () => {
  assert.match(source, /data-slot="me-forward-usage-day"/);
  assert.match(source, /forwardChainDayPositions/);
  assert.match(source, /forwardChainDayLabel/);
  assert.match(source, /index === 0/);
  assert.match(source, /-translate-x-full/);
  assert.match(source, /-translate-x-1\/2/);
});

test("悬停 tooltip 显示日期 + 两条线的值", () => {
  assert.match(source, /data-slot="me-forward-usage-tooltip"/);
  assert.match(source, /ChartTooltipShell/);
  assert.match(source, /ChartTooltipHeading/);
  assert.equal(
    (source.match(/<ChartTooltipRow/g) ?? []).length,
    2,
    "tooltip must list exactly the two series",
  );
  assert.match(source, /series\.dates\[hover\.index\]/);
  assert.match(source, /formatBytes\(series\.forward\[hover\.index\]\)/);
  assert.match(source, /formatBytes\(series\.chain\[hover\.index\]\)/);
  // tooltip 夹在卡片内，390 不溢出。
  assert.match(source, /TOOLTIP_GAP/);
  assert.match(source, /clamp\(/);
  assert.match(source, /pointer-events-none absolute z-10/);
});

test("空数据走 EmptyState，且空态分支不画线", () => {
  assert.match(source, /isForwardChainEmpty\(series, data\.by_forward\)/);
  assert.match(source, /empty \? \(/);
  assert.match(source, /<EmptyState/);
  // chart 为 null 时整段图表（含 path）都不渲染。
  assert.match(source, /\{chart \? \(/);
});

test("明细表仍只列普通转发：没有伪造的 by_chain", () => {
  assert.match(source, /sortUsageRows\(data\?\.by_forward\)/);
  assert.match(source, /rows\.length > 0/);
  // 数据来源只能是 `by_forward`；注释里可以说明「后端没有 by_chain」。
  assert.doesNotMatch(source, /\.by_chain\b/);
  assert.doesNotMatch(source, /chain_rows/);
  // 链没有逐链明细，表格里不能出现第二条数据来源。
  assert.match(source, /<ul className="divide-y divide-border">/);
  assert.match(source, /key=\{row\.forward_id\}/);
});

test("读屏从逐日表取数，不依赖鼠标", () => {
  assert.match(source, /data-slot="me-forward-usage-data-table"/);
  assert.match(source, /<caption>\{t\("forwardUsage\.chartAria"\)\}<\/caption>/);
  assert.equal((source.match(/scope="col"/g) ?? []).length, 3);
  assert.match(source, /role="img"/);
  assert.match(source, /aria-label=\{t\("forwardUsage\.chartAria"\)\}/);
});

test("三态仍在：pending 骨架 / ListError / EmptyState", () => {
  assert.match(source, /<Skeleton/);
  assert.match(source, /<ListError/);
  assert.match(source, /aria-busy=\{usage\.isPending\}/);
  assert.match(source, /onRetry=\{\(\) => void usage\.refetch\(\)\}/);
});

test("i18n：标题与新增键在中英词典成对存在", () => {
  assert.equal(hasKey(zh, "forwardUsage.meTitle"), "近 7 天用量");
  assert.equal(hasKey(en, "forwardUsage.meTitle"), "Usage · last 7 days");
  for (const key of [
    "forwardUsage.forwardLabel",
    "forwardUsage.chainLabel",
    "forwardUsage.chartBilled",
    "forwardUsage.chartAria",
  ]) {
    const zhText = hasKey(zh, key);
    const enText = hasKey(en, key);
    assert.equal(typeof zhText, "string", `zh missing ${key}`);
    assert.equal(typeof enText, "string", `en missing ${key}`);
    assert.notEqual(zhText, "", `zh ${key} is empty`);
    assert.notEqual(enText, "", `en ${key} is empty`);
  }
  assert.equal(hasKey(zh, "forwardUsage.meEmptyTitle"), "近 7 天没有转发或转发链用量");
  assert.match(hasKey(zh, "forwardUsage.meEmptyDesc"), /转发链/);
  assert.match(hasKey(en, "forwardUsage.meEmptyDesc"), /chain/);
});

test("标题不再声称只统计转发用量", () => {
  const zhTitle = hasKey(zh, "forwardUsage.meTitle");
  const enTitle = hasKey(en, "forwardUsage.meTitle");
  assert.equal(zhTitle.includes("转发用量"), false);
  assert.equal(enTitle.includes("Forward usage"), false);
  assert.equal(source.includes("近 7 天转发用量"), false);
});

test("y 轴：图表轴线与刻度标签 11px muted、右对齐，槽宽固定 48px", () => {
  assert.match(source, /data-slot="me-forward-usage-y-axis"/);
  assert.match(source, /data-slot="me-forward-usage-y-tick"/);
  // 刻度由纯逻辑模块算出（3–4 档、含 0），组件不再自己取整。
  assert.match(source, /forwardChainAxis/);
  assert.match(source, /chart\.axis/);
  assert.match(source, /data-axis-max=\{axis\.max\}/);
  assert.match(
    source,
    /text-\[11px\] leading-none text-muted-foreground tabular-nums/,
  );
  assert.match(source, /text-right/);
  assert.match(source, /right-1\.5/);
  assert.match(source, /whitespace-nowrap/);
  // 固定槽宽 + 绘图区左移同样距离：390 下标签不挤压绘图区。
  assert.match(source, /const Y_AXIS_WIDTH_CLASS = "w-12"/);
  assert.match(source, /className="absolute bottom-7 left-12 right-0 top-2"/);
  assert.match(
    source,
    /className="absolute bottom-0 left-12 right-0 h-6 text-\[11px\]/,
  );
});

test("网格：每档非 0 刻度一条极淡虚线；两条线都为 0 时不画网格", () => {
  assert.match(source, /data-slot="me-forward-usage-grid"/);
  assert.match(source, /chart\.axis\.ticks/);
  assert.match(source, /filter\(\(tick\) => tick > 0\)/);
  assert.match(
    source,
    /border-t border-dashed border-border opacity-60/,
  );
  assert.match(source, /1 - tick \/ chart\.axis\.max/);
  // 网格只在有数据时渲染：空态分支没有 grid / path。
  const emptyBranch = source.slice(
    source.indexOf('data-slot="me-forward-usage-empty"'),
    source.indexOf("me-forward-usage-summary"),
  );
  assert.ok(emptyBranch.length > 0, "empty branch must exist");
  assert.doesNotMatch(emptyBranch, /me-forward-usage-grid/);
  assert.doesNotMatch(emptyBranch, /<path/);
});

test("空态：保留 EmptyState，左下角只补 0 一档刻度", () => {
  assert.match(source, /data-slot="me-forward-usage-empty"/);
  assert.match(source, /<ChartYAxis axis=\{emptyAxis\} inset="inset-y-0" \/>/);
  assert.match(source, /const emptyAxis = forwardChainAxis\(0\)/);
  // 空态文案和行为不变。
  assert.match(source, /title=\{t\("forwardUsage\.meEmptyTitle"\)\}/);
  assert.match(source, /description=\{t\("forwardUsage\.meEmptyDesc"\)\}/);
});

test("390 下 x 轴日期收紧字距、首尾各外让 6px，避免标签挤在一起", () => {
  assert.match(source, /max-sm:tracking-tighter/);
  assert.match(source, /max-sm:top-2/);
  assert.match(source, /max-sm:-translate-x-1\.5/);
  assert.match(source, /max-sm:-translate-x-\[calc\(100%-0\.375rem\)\]/);
  // 外让后仍在卡片留白内：只移动 6px，且没有把绘图区撑破。
  assert.match(source, /left-12 right-0 h-6/);
});
