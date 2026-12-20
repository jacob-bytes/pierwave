/**
 * 「节点分布」地图卡的源码契约。
 *
 * 纯函数测试覆盖聚合与筛选，这里锁定跨组件的结构：卡片位于资源状态视图的
 * KPI 与「服务器 × 时间」之间、跳转 URL、键盘可达、小国圆点、图例位置，以及
 * 服务器页的 `?country=` 支持。这些位置关系单靠纯函数测不到，改版时最容易悄悄丢。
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

const map = read("components/overview/WorldNodeMap.tsx");
const health = read("components/overview/ServerHealthView.tsx");
const servers = read("pages/Servers.tsx");
const country = read("lib/country.ts");
const css = read("index.css");
const zh = read("i18n/zh-CN.ts");
const en = read("i18n/en.ts");

test("地图卡位于资源状态视图：KPI 之后、「服务器 × 时间」之前，且整宽渲染", () => {
  const kpiEnd = health.indexOf("</ChainKpiGrid>");
  const mapStart = health.indexOf("<WorldNodeMap");
  const heatmapStart = health.indexOf("<HeatmapCard");
  assert.ok(kpiEnd >= 0, "resource view must keep ChainKpiGrid");
  assert.ok(mapStart >= 0, "resource view must mount WorldNodeMap");
  assert.ok(heatmapStart >= 0, "resource view must keep HeatmapCard");
  assert.ok(kpiEnd < mapStart, "map must render after the KPI grid");
  assert.ok(mapStart < heatmapStart, "map must render before Server × time");
  assert.match(health, /<WorldNodeMap[\s\S]{0,120}selectedIds=/);
  assert.match(health, /<WorldNodeMap[\s\S]{0,200}filtered=/);
  // 默认导出且只在资源状态视图挂载，避免被复制到别的 tab。
  assert.match(map, /export default function WorldNodeMap/);
  assert.equal(
    (health.match(/<WorldNodeMap/g) ?? []).length,
    1,
    "map must be mounted exactly once",
  );
});

test("地图卡读取 useServers 的 country_code / 状态，不新增运行时请求", () => {
  assert.match(map, /useServers\(\)/);
  assert.match(map, /country_code: server\.country_code/);
  assert.match(map, /status: worldNodeStatus\(server\)/);
  assert.match(map, /worldNodeStats/);
  assert.ok(
    !map.includes("fetch(") && !map.includes("/api/"),
    "map must not fetch its own data",
  );
  assert.match(map, /overview\.serverHealth\.mapTitle/);
});

test("投影不变、裁到 lat +78°..-56°，地图宽度拉满卡片", () => {
  assert.match(map, /const VIEW_BOX = "0 33\.3 1000 372\.2"/);
  assert.match(map, /viewBox=\{VIEW_BOX\}/);
  assert.match(map, /className="block h-auto w-full"/);
  // 旧的 840px 居中容器会把地图压窄、上下留白变大。
  assert.ok(!map.includes("max-w-[840px]"), "map must span the card width");
  assert.ok(!map.includes("mx-auto"), "map must not be centred at 840px");
});

test("层次：海洋透明、国家用 3px 点阵 pattern，不再有实心填充", () => {
  for (const solid of [
    "fill-primary/20",
    "fill-primary/35",
    "fill-primary/55",
    "fill-primary/80",
    "fill-muted-foreground/20",
    "TIER_FILL",
    "TIER_HOVER_FILL",
    "TIER_BG",
  ]) {
    assert.ok(!map.includes(solid), `map must not keep solid fill ${solid}`);
  }
  // 点阵参数：3px 间距 / 0.8px 半径 / 探针地球同款中性色。
  assert.match(map, /DOT_SPACING_PX = 3/);
  assert.match(map, /DOT_RADIUS_PX = 0\.8/);
  assert.match(map, /const DOT_COLOR = "var\(--globe-dot\)"/);
  assert.match(map, /LAND_DOT_ALPHA = 0\.18/);
  assert.match(map, /TIER_DOT_ALPHA = \[0\.3, 0\.42, 0\.56, 0\.72\]/);
  // SVG <pattern> 是真实绘制层，且按用户坐标铺满国家路径。
  assert.match(map, /<pattern/);
  assert.match(map, /patternUnits="userSpaceOnUse"/);
  assert.match(map, /id=\{pattern\.id\}/);
  assert.match(map, /width=\{dotSpacing\}/);
  assert.match(map, /height=\{dotSpacing\}/);
  assert.match(
    map,
    /fillOpacity: `calc\(\$\{pattern\.alpha\} \* var\(--world-map-dot-strength, 1\)\)`/,
  );
  assert.match(
    map,
    /opacity: `calc\(\$\{TIER_DOT_ALPHA\[tier\]\} \* var\(--world-map-dot-strength, 1\)\)`/,
  );
  assert.match(map, /fill=\{`url\(#\$\{dotPatternId\("none", false\)\}\)`\}/);
  assert.match(map, /data-world-map-dot-pattern/);
  assert.match(map, /data-world-map-dot-alpha/);
  // 无节点陆地也走点阵，只保留极淡边界。
  assert.match(map, /data-tier="none"/);
  assert.match(map, /stroke-muted-foreground\/15/);
  assert.match(map, /stroke-muted-foreground\/25/);
  assert.match(map, /data-worst=/);
});

test("点阵强度分主题：暗色浅色点 1×、亮色 #64748B 1.3×（不是反色）", () => {
  assert.match(css, /--world-map-dot-strength: 1;/);
  assert.match(css, /--world-map-dot-strength: 1\.3;/);
  // 亮色仍复用探针地球的 slate 点色。
  assert.match(css, /--globe-dot: #64748b/);
  assert.match(css, /--globe-dot: #94a3b8/);
});

test("节点标记：在线蓝实心点、离线/异常红点，去掉状态外环", () => {
  assert.match(
    map,
    /const STATUS_DOT_FILL = \{[\s\S]*?online: "var\(--globe-marker-online\)",[\s\S]*?offline: "var\(--globe-offline\)",[\s\S]*?abnormal: "var\(--globe-offline\)"/,
  );
  // 标记颜色只取最差状态，不再画外环。
  assert.match(map, /const markerFill = STATUS_DOT_FILL\[stat\.worst\]/);
  assert.match(map, /fill=\{markerFill\}/);
  assert.ok(!map.includes("data-world-map-ring"), "status ring must be removed");
  assert.ok(!map.includes("STATUS_RING_STROKE"), "ring stroke map must be removed");
  assert.ok(!map.includes("STATUS_RING_OFFSET_PX"), "ring offset must be removed");
  assert.ok(!map.includes("stroke-destructive"), "offline must not use a red ring");
  assert.ok(!map.includes("stroke-warning"), "abnormal must not use a warning ring");
});

test("节点标记：质心圆点按档位 3/4/5/6px、颜色随状态、保留 N 标签", () => {
  assert.match(map, /worldNodeMarkerRadius\(stat\.tier\)/);
  // 质心来自 JSON 的 `c: [x, y]`，组件必须同步读取。
  assert.match(map, /const \[centroidX, centroidY\] = shape\.c/);
  assert.match(map, /data-world-map-marker=\{country\}/);
  assert.match(map, /data-world-map-status=\{stat\.worst\}/);
  assert.match(map, /data-world-map-dot-status=\{stat\.worst\}/);
  assert.match(map, /data-world-map-dot/);
  assert.match(map, /data-world-map-count/);
  assert.match(map, /stat\.total >= 2/);
  // 小圆点用 1px 卡片底色描边，保持「实心点」观感。
  assert.match(map, /MARKER_STROKE_PX = 1/);
  assert.match(map, /className="stroke-card"/);
  assert.match(map, /MARKER_LABEL_PX = 12/);
  // N 标签与标记同色（2px 卡片色描边保证可读）。
  assert.match(map, /fill=\{markerFill\}[\s\S]{0,80}className="font-medium"/);
  // 半径按屏幕像素固定，390 下用 ResizeObserver 换算回 viewBox 单位。
  assert.match(map, /ResizeObserver/);
  assert.match(map, /mapWidth \/ VIEW_WIDTH/);
});

test("hover / 键盘聚焦：换更深一档点阵 pattern + 1px primary 描边 + focus ring", () => {
  assert.match(map, /const patternId = dotPatternId\(stat\.tier, active\)/);
  assert.match(
    map,
    /const dotAlpha = active\s*\? TIER_HOVER_DOT_ALPHA\[stat\.tier\]\s*: TIER_DOT_ALPHA\[stat\.tier\]/,
  );
  assert.match(map, /TIER_HOVER_DOT_ALPHA = \[0\.46, 0\.58, 0\.72, 0\.86\]/);
  assert.match(map, /strokeWidth=\{active \? 1 : 0\.5\}/);
  assert.match(map, /data-world-map-focus-ring/);
  assert.match(map, /stroke-focus-ring/);
  assert.match(map, /onMouseEnter/);
  assert.match(map, /onFocus/);
});

test("点击与键盘：role=button + aria-label，Enter 跳 /servers?country=XX", () => {
  assert.match(map, /role="button"/);
  assert.match(map, /aria-label=/);
  assert.match(map, /tabIndex=\{0\}/);
  assert.match(map, /event\.key !== "Enter"/);
  assert.match(map, /navigate\(`\/servers\?country=\$\{country\}`\)/);
  // 无节点国家不能可聚焦：只有 stats 命中时才挂 role / tabIndex。
  assert.match(map, /if \(!stat\) \{[\s\S]*?data-tier="none"/);
});

test("国家名：Intl.DisplayNames 本地化，失败回退 ISO2", () => {
  assert.match(country, /new Intl\.DisplayNames\(\[locale\], \{ type: "region" \}\)/);
  assert.match(country, /catch \{\s*return normalized;/);
  assert.match(map, /countryDisplayName\(code, locale\) \?\? code/);
});

test("tooltip 显示本地化国家名 + 台数 + 状态 + 前 3 节点", () => {
  assert.match(map, /role="tooltip"/);
  assert.match(map, /data-world-map-tooltip/);
  assert.match(map, /mapTooltipCount/);
  assert.match(map, /mapTooltipStatus/);
  assert.match(map, /data-world-map-tooltip-status/);
  assert.match(map, /statusLabel\(tipStat\.worst\)/);
  assert.match(map, /topNames\.join\(" · "\)/);
  // 顺序：台数 / 在线 → 状态 → 前 3 个节点。
  assert.ok(map.indexOf("mapTooltipCount") < map.indexOf("mapTooltipStatus"));
  assert.ok(map.indexOf("mapTooltipStatus") < map.indexOf("topNames.join"));
  assert.match(map, /onMouseEnter/);
  assert.match(map, /onFocus/);
});

test("图例拆成两段：节点数四档点阵 + 状态圆点，12px", () => {
  assert.match(map, /data-world-map-legend/);
  assert.match(map, /justify-end/);
  assert.match(map, /text-xs/);
  assert.match(map, /size-2\.5/);
  // 左段：节点数标题 + 四档色块。
  assert.match(map, /data-world-map-legend-tiers/);
  assert.match(map, /data-world-map-legend-tiers-title/);
  assert.match(map, /mapLegendTiersTitle/);
  assert.match(map, /data-world-map-legend-tier=\{tier\}/);
  // 图例色块本身也是点阵，不能退回实心色块。
  assert.match(map, /data-world-map-legend-tier-dots=\{tier\}/);
  assert.match(map, /radial-gradient\(circle, \$\{DOT_COLOR\}/);
  assert.match(map, /data-world-map-legend-dot-alpha=\{TIER_DOT_ALPHA\[tier\]\}/);
  // 右段：12px 圆点示意在线 / 离线 / 异常。
  assert.match(map, /data-world-map-legend-status/);
  assert.match(map, /data-world-map-legend-online/);
  assert.match(map, /data-world-map-legend-offline/);
  assert.match(map, /data-world-map-legend-abnormal/);
  assert.match(map, /mapLegendOnline/);
  assert.match(map, /mapLegendOffline/);
  assert.match(map, /mapLegendAbnormal/);
  assert.match(map, /StatusLegendGlyph/);
  assert.match(map, /data-world-map-legend-glyph=\{status\}/);
  assert.match(map, /width="12"/);
  assert.match(map, /height="12"/);
});

test("空态仍显示地图，图例注明暂无节点", () => {
  assert.match(map, /data-world-map-empty/);
  assert.match(map, /stats\.length === 0/);
  assert.match(map, /mapEmpty/);
  // 地图本身不因空态卸载。
  assert.ok(map.indexOf("<svg") < map.indexOf("mapEmpty"));
});

test("390：SVG 等比缩放到卡片宽，不引发布局横向滚动", () => {
  assert.match(map, /className="block h-auto w-full"/);
  assert.match(map, /className="relative w-full"/);
  assert.ok(!map.includes("overflow-x"), "map must not introduce horizontal scroll");
  assert.ok(!map.includes("min-w-"), "map must not set a min width");
});

test("服务器页读取 ?country=，与显示异常 / 分组筛选叠加，并显示 chip 与空态", () => {
  assert.match(servers, /searchParams\.get\("country"\)/);
  assert.match(servers, /resolveCountryFilter/);
  assert.match(servers, /applyServerListFilters\(items, \{[\s\S]{0,160}country: countryFilter/);
  assert.match(servers, /data-slot="server-country-filter"/);
  assert.match(servers, /data-country=\{countryFilter\}/);
  assert.match(servers, /clearCountryFilter/);
  assert.match(servers, /countryEmpty/);
  assert.match(servers, /countryEmptyTitle/);
  assert.match(servers, /setSearchParams\(next, \{ replace: true \}\)/);
});

test("中英文案同时存在，占位符一致", () => {
  for (const key of [
    "mapTitle",
    "mapAria",
    "mapCountryAria",
    "mapTooltipCount",
    "mapTooltipStatus",
    "mapStatusOnline",
    "mapStatusOffline",
    "mapStatusAbnormal",
    "mapLegendTiersTitle",
    "mapLegendTier",
    "mapLegendNone",
    "mapLegendOnline",
    "mapLegendOffline",
    "mapLegendAbnormal",
    "mapEmpty",
    "countryFilterChip",
    "countryFilterClear",
    "countryEmptyTitle",
    "countryEmptyDesc",
    "countryEmptyClear",
  ]) {
    assert.ok(zh.includes(`${key}:`), `zh-CN missing ${key}`);
    assert.ok(en.includes(`${key}:`), `en missing ${key}`);
  }
});

test("香港 / 澳门 / 台湾悬停或聚焦时同时描边中国轮廓", async () => {
  const { countryOutlineTarget } = await import(
    "../lib/worldMapCountryOutline.ts"
  );
  for (const code of ["CN", "HK", "MO", "TW", "hk", "tw"]) {
    assert.equal(countryOutlineTarget(code), "CN", `${code} → CN`);
  }
  assert.equal(countryOutlineTarget("US"), "US");
  assert.equal(countryOutlineTarget("JP"), "JP");
  assert.match(map, /countryOutlineTarget/);
  assert.match(map, /outlineCountries\.has\("CN"\)/);
  assert.match(map, /data-world-map-china-outline/);
  assert.match(map, /className="stroke-primary\/60"/);
});
