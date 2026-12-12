import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 可用率格子即时浮层的源码契约。
 *
 * 需求把每格的「原生 title」换成即时浮层，但**不能**给 28 个格子各挂一个
 * Radix 实例：每张卡 / 详情条只允许一个浮层，由容器状态记录当前格子与
 * 坐标。这里钉住：
 *
 * - 浮层走 portal + fixed，避开卡片的 `overflow-hidden`；
 * - 样式沿用站内 tooltip 的 popover token、12px 字号；
 * - 整条点阵一个 Tab 停靠点（roving tabindex），每格有 aria-label，悬停 / 聚焦打开，Esc / 移出 / blur 关闭；
 * - 原生 title 已删除，不会出现双提示；
 * - 中英词典同时有浮层文案。
 */

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const CARD = read("./status/Availability.tsx");
const DETAIL = read("./status/AvailabilityDays.tsx");
const TOOLTIP = read("./status/AvailabilityTooltip.tsx");
const HOOK = read("./status/useAvailabilityTooltip.ts");
const ZH = read("../i18n/zh-CN.ts");
const EN = read("../i18n/en.ts");

function cellBlock(source, slot) {
  const start = source.indexOf(`data-slot="${slot}"`);
  assert.ok(start >= 0, `missing ${slot}`);
  const end = source.indexOf("/>", start);
  assert.ok(end > start, `unterminated ${slot}`);
  return source.slice(start, end);
}

test("the tooltip is a single portal-rendered popover, not 28 Radix instances", () => {
  assert.match(TOOLTIP, /createPortal/);
  assert.match(TOOLTIP, /role="tooltip"/);
  assert.match(TOOLTIP, /data-slot="availability-tooltip"/);
  assert.match(TOOLTIP, /position/);
  assert.match(TOOLTIP, /\bfixed\b/);
  assert.match(TOOLTIP, /availabilityTooltipPlacement\(/);
  assert.match(TOOLTIP, /window\.innerWidth/);
  assert.match(TOOLTIP, /window\.innerHeight/);
  assert.match(TOOLTIP, /pointer-events-none/);
  // 滚动不关闭浮层：Tab 到卡片底部时浏览器会先滚动，浮层不应刚打开就消失；
  // 逐帧定位会跟着格子重算坐标。视口宽度变化仍关闭。
  assert.doesNotMatch(TOOLTIP, /addEventListener\("scroll"/);
  assert.match(TOOLTIP, /addEventListener\("resize"/);

  // 站内 tooltip 同一套 token + 12px（text-xs）。
  for (const token of [
    "bg-popover",
    "text-popover-foreground",
    "border",
    "text-xs",
    "shadow-sm",
    "max-w-[calc(100vw-16px)]",
  ]) {
    assert.ok(TOOLTIP.includes(token), `tooltip 缺少样式 token：${token}`);
  }

  // 浮层组件里不出现 Radix Tooltip 的三件套（注释里提到名字不算）。
  assert.doesNotMatch(
    TOOLTIP,
    /<TooltipProvider|<TooltipTrigger|<TooltipContent/,
  );

  // 每张卡 / 详情条只渲染一个浮层。
  for (const source of [CARD, DETAIL]) {
    assert.equal((source.match(/<AvailabilityTooltip\b/g) ?? []).length, 1);
    assert.equal((source.match(/useAvailabilityTooltip\(/g) ?? []).length, 1);
    assert.match(source, /useAvailabilityTooltip/);
    assert.doesNotMatch(source, /<Tooltip\b/);
    assert.doesNotMatch(source, /TooltipProvider|TooltipTrigger|TooltipContent/);
  }
});

test("the availability strip is one tab stop; cells stay labelled and open the tooltip", () => {
  for (const [source, slot] of [
    [CARD, "availability-cell"],
    [DETAIL, "detail-days-cell"],
  ]) {
    const block = cellBlock(source, slot);
    // 28 格共享一个 roving tabindex：只有当前格是 0，其余 -1。
    assert.match(
      block,
      /tabIndex=\{flatIndex === keyboard\.activeIndex \? 0 : -1\}/,
    );
    assert.match(block, /aria-label=\{cellAriaLabel\(cell\)\}/);
    assert.match(block, /onMouseEnter=/);
    assert.match(block, /onFocus=/);
    assert.match(block, /onMouseLeave=/);
    assert.match(block, /onBlur=/);
    // 原生 title 会延迟弹出并和浮层重叠，必须删掉。
    assert.doesNotMatch(block, /\btitle=/);
    // 打开 / 关闭都走容器状态，而不是每格一个 Tooltip。
    assert.match(block, /show\(key, cellTooltip\(cell\)/);
    assert.match(block, /hide\(key\)/);
    assert.match(block, /availabilityTooltipState|open\?\.key/);
  }
});

test("Escape closes the tooltip and the container closes it on mouse leave", () => {
  assert.match(HOOK, /event\.key !== "Escape"/);
  assert.match(HOOK, /event\.stopPropagation\(\)/);
  assert.match(HOOK, /setOpen\(null\)/);

  for (const source of [CARD, DETAIL]) {
    // 容器把 Esc 交给浮层，方向键交给 roving tabindex。
    assert.match(source, /onKeyDown=\{handleKeyDown\}/);
    assert.match(source, /onTooltipKeyDown\(event\)/);
    assert.match(source, /onMouseLeave=\{\(\) => hide\(\)\}/);
  }
});

test("the tooltip shows the range, status dot, online percent and sample count", () => {
  assert.match(TOOLTIP, /data-slot="availability-tooltip-range"/);
  assert.match(TOOLTIP, /data-slot="availability-tooltip-dot"/);
  assert.match(TOOLTIP, /data-slot="availability-tooltip-value"/);
  assert.match(TOOLTIP, /data-slot="availability-tooltip-samples"/);
  assert.match(TOOLTIP, /availabilityTone\(state\.ratio\)/);
  assert.match(TOOLTIP, /AVAILABILITY_BAR_CLASS\[tone\]/);
  assert.match(TOOLTIP, /publicStatus\.availability\.unknown/);
  assert.match(TOOLTIP, /publicStatus\.availability\.tooltipOnline/);
  assert.match(TOOLTIP, /publicStatus\.availability\.tooltipSampleOne/);
  assert.match(TOOLTIP, /publicStatus\.availability\.tooltipSamples/);
});

test("both locales carry the tooltip copy for this feature", () => {
  for (const [source, online, samples, one] of [
    [ZH, "在线 {percent}%", "{count} 个采样", "1 个采样"],
    [EN, "{percent}% online", "{count} samples", "1 sample"],
  ]) {
    assert.ok(source.includes(`tooltipOnline: "${online}"`));
    assert.ok(source.includes(`tooltipSamples: "${samples}"`));
    assert.ok(source.includes(`tooltipSampleOne: "${one}"`));
  }
});
