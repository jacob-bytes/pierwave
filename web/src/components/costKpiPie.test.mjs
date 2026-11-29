/**
 * 成本 KPI「纯数字 + ? 单位说明」与币种构成 p1 交互的源码级契约。
 *
 * 运行时几何 / 悬停行为在 `web/screenshots/cost-kpi-pie/shots.mjs` 里用
 * Playwright 断言；这里锁住结构、文案键与阈值，避免后续改版把 `?`
 * 或悬停联动悄悄丢掉。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

function read(relative) {
  return readFileSync(
    fileURLToPath(new URL(`../${relative}`, import.meta.url)),
    "utf8",
  );
}

const cost = read("components/overview/CostView.tsx");
const kpi = read("components/overview/ChainKpi.tsx");
const zh = read("i18n/zh-CN.ts");
const en = read("i18n/en.ts");

function includes(source, patterns, label) {
  for (const pattern of patterns) {
    assert.ok(source.includes(pattern), `${label} missing: ${pattern}`);
  }
}

const costKpi = cost.slice(
  cost.indexOf("<ChainKpiGrid data-cost-kpis>"),
  cost.indexOf("</ChainKpiGrid>", cost.indexOf("<ChainKpiGrid data-cost-kpis>")),
);
const mix = cost.slice(
  cost.indexOf("function CurrencyMixCard"),
  cost.indexOf("function OneTimeCard"),
);

test("成本 KPI：四格都是纯数字金额，数值不带 CNY", () => {
  assert.equal(
    (costKpi.match(/<ChainKpiCell/g) ?? []).length,
    4,
    "CostView must render exactly four KPI cells",
  );
  assert.equal(
    (costKpi.match(/value=\{formatCnyAmount\(/g) ?? []).length,
    4,
    "all four values must use formatCnyAmount",
  );
  assert.ok(
    !costKpi.includes("value={formatCny("),
    "KPI values must not use formatCny (prepends CNY)",
  );
  assert.ok(
    !costKpi.includes("formatMoney("),
    "KPI values must not use formatMoney",
  );
  includes(
    costKpi,
    [
      'valueClassName="whitespace-nowrap"',
      "labelHint={amountUnitHint}",
      "formatCnyAmount(overview.totalCnyCents",
      "formatCnyAmount(overview.currentYearCnyCents",
      "formatCnyAmount(overview.next12CnyCents",
      "formatCnyAmount(overview.monthlyCnyCents",
    ],
    "CostView KPI",
  );
});

test("每张成本卡的标题后都有 ? 图标，tooltip 复用共享 Tooltip", () => {
  assert.equal(
    (costKpi.match(/labelHint=\{amountUnitHint\}/g) ?? []).length,
    4,
    "every cost KPI cell must carry the unit hint",
  );
  includes(
    kpi,
    [
      "labelHint",
      "data-chain-kpi-help",
      "<CircleHelpIcon",
      "@/components/ui/tooltip",
      "<TooltipTrigger asChild>",
      "data-chain-kpi-tooltip",
      "focus-visible:ring-2 focus-visible:ring-ring",
    ],
    "ChainKpiCell",
  );
  // 数值不再允许靠换行挤进窄屏：成本 KPI 显式 nowrap。
  includes(
    kpi,
    ["valueClassName", "value-settle", "TONE_CLASS[tone]"],
    "ChainKpiCell value",
  );
});

test("成本 KPI 单位 tooltip：中英成对且文案准确", () => {
  assert.ok(
    zh.includes(
      'amountUnitHint: "金额单位为人民币（CNY），外币已按汇率折算"',
    ),
    "zh amountUnitHint missing",
  );
  assert.ok(
    en.includes(
      'amountUnitHint:\n        "Amounts are in CNY; foreign currencies are converted at the configured rate"',
    ),
    "en amountUnitHint missing",
  );
  assert.ok(
    cost.includes('t("overview.cost.amountUnitHint")'),
    "CostView must read the unit hint key",
  );
});

test("币种饼图：环形 + 三列图例 + 悬停中心切换", () => {
  includes(
    mix,
    [
      'innerRadius="60%"',
      'outerRadius="92%"',
      "paddingAngle={2}",
      "data-pie-legend-row",
      "grid-cols-[auto_minmax(0,1fr)_auto]",
      "data-pie-legend-dot",
      "data-pie-legend-code",
      "data-pie-legend-amount",
      "data-pie-legend-share",
      "data-pie-center-label",
      "data-pie-center-amount",
      "data-pie-center-share",
      "activeRow?.cnyCents ?? totalCnyCents",
      "formatSharePercent(activeRow.share)",
      "aria-live=\"polite\"",
    ],
    "CurrencyMixCard",
  );
  // 扇区与图例双向联动 + 键盘可达。
  includes(
    mix,
    [
      "tabIndex={0}",
      "onFocus={() => setActiveIndex(index)}",
      "onBlur={",
      "onMouseEnter={() => setActiveIndex(index)}",
      "onMouseLeave",
      "onKeyDown",
      'event.key === "Escape"',
      "activeIndex === index",
      "activeIndex !== null && !active",
    ],
    "CurrencyMixCard interactions",
  );
  // 2px 外扩与 0.1 淡化是硬阈值；图例色点继续走 primary 透明度梯度。
  includes(
    mix,
    [
      "PIE_DIM_OPACITY",
      "const radius = (props.outerRadius ?? 0) + (active ? 2 : 0)",
      "PIE_OPACITY[props.index % PIE_OPACITY.length]",
      "const dotOpacity =",
      "style={{ opacity: dotOpacity }}",
      "data-pie-sector-radius={radius}",
      "data-pie-sector-opacity={opacity}",
      "opacity-[0.45]",
    ],
    "CurrencyMixCard visuals",
  );
  // 无数据时仍是原来的空态，不新造一套。
  assert.ok(
    mix.includes('title={t("overview.cost.mixEmpty")}'),
    "currency mix empty state must stay",
  );
});
