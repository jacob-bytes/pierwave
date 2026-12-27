import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * `/status/:id` 四张卡（趋势 / 明细 / 运行环境 / 费用流量）的源码形状守卫。
 * 只读现有公开状态响应；可以展示累计流量，但不能展示地址、节点列表或用户数。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => readFileSync(path.join(HERE, relative), "utf8");

test("the detail page is wired as a public route and reads the detail endpoint", () => {
  const app = read("../App.tsx");
  assert.match(app, /StatusDetailPage = lazy/);
  assert.match(app, /publicStatusServerId/);
  // 公开区改成 Routes 后，id 由 `/status/:id` 的 useParams 传给页面。
  assert.match(app, /<StatusDetailPage id=\{id \?\? ""\}/);
  assert.match(app, /StatusDetailRouteSkeleton/);

  const page = read("../pages/StatusDetail.tsx");
  // 列表查询必须由 legacy 兜底开关关着，不能像旧实现一样无条件并发拉整份快照。
  assert.match(page, /usePublicStatus\(\{\s*enabled: legacyFallback \}\)/);
  assert.doesNotMatch(page, /usePublicStatus\(\)/);
  assert.match(page, /usePublicStatusDetail\(id\)/);
  assert.match(page, /buckets_24h/);
  assert.match(page, /summarizeAvailability/);
  assert.doesNotMatch(page, /\bfetch\(|api\.[a-zA-Z]+\(/);
});

test("the dashboard is exactly four cards with the required sections and states", () => {
  const page = read("../pages/StatusDetail.tsx");
  const curve = read("../components/status/AvailabilityCurve.tsx");
  for (const key of [
    "detail.availabilityDetails",
    "detail.runtime",
    "detail.billingTraffic",
    "detail.sinceBoot",
    "detail.lastReported",
    "detail.refreshHint",
    "detail.notFoundTitle",
    "detail.back",
    "detail.latency",
    "detail.rate",
    "detail.outageCount",
    "detail.outageDuration",
    "detail.coverage",
    "detail.lowestHour",
    "detail.highestHour",
    "detail.compare",
    "detail.longestNormal",
    "detail.outagePeriods",
    "detail.remainingDays",
    "detail.averageHourly",
    "detail.xrayNotRunning",
    "detail.xrayUnknown",
    "detail.sections.billing",
    "detail.system.os",
  ]) {
    assert.match(page, new RegExp(key.replaceAll(".", "\\.")));
  }
  for (const key of [
    "detail.sections.availability",
    "detail.samples",
    "detail.noSample",
    "detail.now",
    "detail.legend",
    "detail.availabilityAria",
  ]) {
    assert.match(curve, new RegExp(key.replaceAll(".", "\\.")));
  }
  for (const slot of [
    "detail-overview",
    "detail-availability",
    "detail-runtime",
    "detail-billing",
  ]) {
    assert.match(page, new RegExp(`data-slot="${slot}"`));
  }
  assert.doesNotMatch(page, /data-slot="detail-7d"/);
  assert.match(page, /publicStatus\.disabled\.title/);
  assert.match(page, /publicStatus\.error\.retry/);
  assert.match(page, /publicStatus\.error\.lastSuccess/);
  assert.match(page, /StatusDetailSkeleton/);
});

test("the detail page never exposes addresses or users", () => {
  const page = read("../pages/StatusDetail.tsx");
  for (const forbidden of [/server\.address/, /users?_total/, />\s*IP\s*</]) {
    assert.doesNotMatch(page, forbidden);
  }
});

test("last reported / refresh hint move to the top row, right of the back link", () => {
  const page = read("../pages/StatusDetail.tsx");
  const topStart = page.indexOf('data-slot="detail-top"');
  const back = page.indexOf('data-slot="detail-back"');
  const meta = page.indexOf('data-slot="detail-meta"');
  assert.ok(topStart >= 0, "顶部行需要有可断言的 data-slot");
  assert.ok(back > topStart, "返回列表在顶部行里");
  assert.ok(meta > back, "最后上报 / 刷新说明在返回列表右侧（DOM 顺序）");

  // 顶部行允许换行，右侧信息用 ml-auto 贴右；390 放不下时整组落到下一行。
  const top = page.slice(topStart, page.indexOf("</div>", meta) + 6);
  assert.match(top, /flex-wrap/);
  assert.match(top, /justify-between/);
  assert.match(top, /ml-auto/);

  // 刷新节奏说明不能删，和「最后上报」同组。
  assert.match(page, /publicStatus\.detail\.lastReported/);
  assert.match(page, /publicStatus\.detail\.refreshHint/);

  // 底部那一行已删除，避免重复。
  assert.doesNotMatch(page, /data-slot="detail-footer"/);
  assert.doesNotMatch(page, /<Footer\b/);
  assert.doesNotMatch(page, /function Footer\(/);
});

test("two-column 2x2 grid and stretch alignment are explicit", () => {
  const page = read("../pages/StatusDetail.tsx");
  assert.match(page, /lg:grid-cols-\[420px_minmax\(0,1fr\)\]/);
  assert.match(page, /items-stretch/);
  assert.doesNotMatch(page, /grid[^"\n]*items-start/);
  assert.match(page, /lg:col-start-2 lg:row-start-1/);
  assert.match(page, /lg:col-start-2 lg:row-start-2/);
  assert.match(page, /gap-4/);
});

test("curve uses step/area and marks missing hours separately", () => {
  const curve = read("../components/status/AvailabilityCurve.tsx");
  assert.match(curve, /data-slot="availability-step"/);
  assert.match(curve, /data-slot="availability-missing"/);
  assert.match(curve, /data-slot="availability-area"/);
  assert.match(curve, /data-slot="availability-transition"/);
  assert.match(curve, /data-ratio=\{ratio\}/);
  assert.match(curve, /tabIndex=\{0\}/);
  assert.match(curve, /aria-describedby/);
  assert.match(curve, /<ul className="sr-only">/);
  assert.match(curve, /Y_BOTTOM/);
});

test("detail typography uses a 28/16–18/12px scale with tabular numbers", () => {
  const page = read("../pages/StatusDetail.tsx");
  // 主数字 28（390 22），次要数字 16–18，单位 / 标签 12。
  assert.match(page, /text-\[22px\] leading-none font-semibold sm:text-\[28px\]/);
  assert.match(page, /text-base leading-none font-semibold sm:text-\[18px\]/);
  assert.match(page, /text-xs font-normal text-muted-foreground/);
  // 「27 天后到期」「27 / 30 天」必须等宽，刷新时数字不抖。
  assert.match(page, /tnum flex min-w-0 flex-wrap items-baseline/);
  assert.match(page, /remainingDays[\s\S]{0,120}total: cycleDays/);
  assert.match(page, /expiryLabel\(billing\.days\)/);
  assert.match(page, /expired \? "text-warning" : "text-foreground"/);
  assert.match(page, /net_rx_bytes/);
  assert.match(page, /net_tx_bytes/);
});

test("availability details use a 2x3 grid with all six metrics at 390", () => {
  const page = read("../pages/StatusDetail.tsx");
  assert.match(page, /data-slot="detail-metric-grid"/);
  assert.match(page, /grid-cols-2/);
  assert.match(page, /grid-cols-\[minmax\(0,0\.9fr\)_minmax\(0,0\.9fr\)_minmax\(0,1\.2fr\)\]/);
  for (const metric of [
    "outages",
    "duration",
    "coverage",
    "lowest",
    "highest",
    "compare",
  ]) {
    assert.match(page, new RegExp(`name="${metric}"`));
  }
  // 最长连续正常 / 中断时段是栅格下方的两条明细，390 也必须可见。
  assert.match(page, /longestNormal/);
  assert.match(page, /outagePeriods/);
  // 不能再用桌面断点隐藏真实数据。
  assert.doesNotMatch(page, /hidden lg:(flex|block|grid)/);
  assert.doesNotMatch(page, /hidden sm:(flex|block|grid)/);
});

test("the P1 layout wires the five new optional fields", () => {
  const page = read("../pages/StatusDetail.tsx");
  assert.match(page, /outage_minutes_24h/);
  assert.match(page, /outageMinutesParts/);
  assert.match(page, /first_seen_at/);
  assert.match(page, /serviceAgeLabel/);
  assert.match(page, /inbound_count/);
  assert.match(page, /inboundCount\(/);
  assert.match(page, /buckets_7d/);
  assert.match(page, /buckets_7d_6h/);
  assert.match(page, /series_24h/);
  // 顶部延迟 KPI 已够用；运行环境卡底部重复的「延迟趋势」整块移除。
  assert.match(page, /reportedLatency\(server\.latency_ms\)/);
  assert.doesNotMatch(page, /latencyTrend\(/);
  assert.doesNotMatch(page, /publicStatus\.detail\.latencyTrend/);
  // 精确中断为 null 时显示 —，不回落到 0 分钟。
  assert.match(page, /exactOutageMissing/);
});

test("P1 geometry: 112px curve with three y ticks, 76/70px rings, 58/42 split", () => {
  const page = read("../pages/StatusDetail.tsx");
  const curve = read("../components/status/AvailabilityCurve.tsx");
  const rateTrend = read("../components/status/RateTrend.tsx");
  const days = read("../components/status/AvailabilityDays.tsx");

  assert.match(curve, /PLOT_HEIGHT_CLASS = "h-\[112px\]"/);
  assert.match(curve, /Y_TICKS = \[100, 50, 0\]/);
  assert.match(curve, /text-xs text-muted-foreground/);
  assert.match(curve, /\[50, 100\]\.map/);

  assert.match(rateTrend, /data-slot="detail-rate-trend"/);
  assert.match(rateTrend, /h-5/);
  assert.match(days, /data-slot="detail-days"/);
  assert.match(days, /availabilityStripModel/);
  assert.match(days, /buckets6h/);
  assert.match(days, /buckets7d/);

  assert.match(page, /sm:basis-\[58%\]/);
  // 三环一行：390 三列 70px，1440 固定 244px 里每环 76px；系统信息仍在右侧。
  assert.match(page, /grid-cols-3/);
  assert.match(page, /sm:w-\[244px\]/);
  assert.match(page, /size-\[70px\] shrink-0 sm:size-\[76px\]/);
  assert.match(page, /sm:flex-row/);
});

test("the detail endpoint is primary; only a legacy 404 opens the list fallback", () => {
  const page = read("../pages/StatusDetail.tsx");
  const queries = read("./queries.ts");

  // 详情接口必须按 id 调用，且只在 server.id 对得上时采用。
  assert.match(page, /usePublicStatusDetail\(id\)/);
  assert.match(page, /detail\.data\?\.server\?\.id === id/);
  // 顶层 series_24h 优先，其次旧后端 server 上的字段；都没有时 null → 图表隐藏。
  assert.match(
    page,
    /detailData\.series_24h \?\? detailData\.server\.series_24h \?\? null/,
  );
  assert.match(page, /: listServer/);
  // 只有旧后端（没有新业务 code 的 404 / 其它不可用错误）才打开列表兜底；
  // 新后端的 disabled / not_found 不触发整份列表请求。
  assert.match(page, /shouldLoadLegacyStatusList\(/);
  assert.match(page, /publicStatusFailureKind\(/);
  assert.match(page, /detailFailure === "disabled"/);
  // 页头不再从列表快照取 panel_name：详情可选字段优先，旧后端用 health 兜底；
  // 详情 / 旧列表已带 panel_name 时 health 必须被 enabled=false 关掉。
  assert.match(page, /useHealth\(\{\s*enabled: shouldLoadStatusHealth\(/);
  assert.match(page, /detailData\?\.panel_name/);
  assert.doesNotMatch(page, /status\.data\?\.panel_name/);
  assert.doesNotMatch(page, /status\.data\.generated_at/);

  // 查询层：404 不重试、不轮询；正常态仍 20 秒刷新。
  const detailHook = queries.slice(
    queries.indexOf("export function usePublicStatusDetail"),
  );
  assert.ok(detailHook.length > 0, "必须在 queries.ts 里提供详情查询");
  assert.match(detailHook, /retry: false/);
  assert.match(detailHook, /query\.state\.error\.status === 404/);
  assert.match(detailHook, /return PUBLIC_STATUS_POLL_MS/);
  assert.match(detailHook, /refetchIntervalInBackground:\s*false/);
  // 列表查询支持 enabled，详情正常时不会发请求。
  assert.match(
    queries,
    /export function usePublicStatus\(options: \{ enabled\?: boolean \} = \{\}\)/,
  );
});

test("availability details move into a centred, scrollable dialog", () => {
  const page = read("../pages/StatusDetail.tsx");
  const curve = read("../components/status/AvailabilityCurve.tsx");

  // 触发按钮：24h 可用率图表标题右侧，带 aria-label 与 data-slot。
  assert.match(curve, /data-slot="availability-details-trigger"/);
  assert.match(
    curve,
    /aria-label=\{t\("publicStatus\.detail\.viewAvailabilityDetails"\)\}/,
  );
  assert.match(curve, /ChartNoAxesCombinedIcon/);
  assert.match(page, /onShowDetails=\{onShowAvailabilityDetails\}/);

  // 页面中央 Dialog：1440 约 720px，390 全宽减边距；内容可滚动。
  assert.match(page, /<Dialog\b/);
  assert.match(page, /<DialogContent/);
  assert.match(page, /<DialogTitle>/);
  assert.match(page, /sm:max-w-\[720px\]/);
  assert.match(page, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(page, /overflow-y-auto/);
  assert.match(page, /globalThis\.window|window\.requestAnimationFrame|useFocusReturn/);

  // 焦点归还：打开前记住按钮，关闭后 restore。
  assert.match(page, /detailsFocus\.rememberFromEvent\(event\)/);
  assert.match(page, /if \(!next\) detailsFocus\.restore\(\)/);

  // 明细卡不再位于常驻 grid 里：grid 在 Dialog 之前，卡只在 Dialog 内渲染。
  const grid = page.indexOf('data-slot="detail-grid"');
  const billing = page.indexOf("<BillingTrafficCard");
  const dialog = page.indexOf("<Dialog");
  const details = page.indexOf("<AvailabilityDetailsCard");
  assert.ok(grid >= 0 && billing > grid, "grid 里仍有费用与流量卡");
  assert.ok(dialog > billing, "Dialog 在 grid 之后");
  assert.ok(details > dialog, "可用性明细只在 Dialog 内渲染");
  assert.doesNotMatch(page, /order-[0-9][^"]*[\s\S]{0,200}AvailabilityDetailsCard/);
});

test("right column stacks latency then billing; resource trend spans both columns below", () => {
  const page = read("../pages/StatusDetail.tsx");
  const latency = read("../components/status/LatencyTrend.tsx");

  // 右栏恢复「延迟趋势 → 费用与流量」的上下堆叠：延迟 row 1、费用 row 2。
  assert.match(
    page,
    /<LatencyTrendCard[\s\S]{0,120}order-2 lg:col-start-2 lg:row-start-1/,
  );
  assert.match(
    page,
    /<BillingTrafficCard[\s\S]{0,260}order-4 lg:col-start-2 lg:row-start-2/,
  );
  // 资源趋势只有在详情接口返回 metrics_24h 时才渲染，且整行铺在两栏下方。
  assert.match(page, /const hasResources = metrics !== null/);
  assert.match(
    page,
    /hasResources \? \([\s\S]{0,200}<ResourceTrendCard[\s\S]{0,240}order-5 lg:col-span-2 lg:col-start-1 lg:row-start-3/,
  );
  assert.match(page, /metrics=\{detailData\?\.metrics_24h \?\? null\}/);
  assert.match(page, /PublicMetrics24h/);
  // 运行环境仍在左栏 row 2；资源趋势移到 row 3 后 row 2 只剩这两张卡，
  // 恢复 items-stretch 让两卡等高、底部对齐（不再 self-start / h-auto）。
  assert.match(
    page,
    /<RuntimeCard[\s\S]{0,180}order-3 lg:col-start-1 lg:row-start-2/,
  );
  assert.match(
    page,
    /<BillingTrafficCard[\s\S]{0,180}order-4 lg:col-start-2 lg:row-start-2/,
  );
  assert.match(
    page,
    /className="grid items-stretch gap-4 lg:grid-cols-\[420px_minmax\(0,1fr\)\]"/,
  );
  assert.doesNotMatch(page, /self-start/);
  assert.doesNotMatch(page, /h-auto/);
  // 运行环境内部：中段 flex-1 把 Xray / 入站 footer 顶到卡底。
  const runtimeFn = page.slice(
    page.indexOf("function RuntimeCard"),
    page.indexOf("function BillingTrafficCard"),
  );
  assert.match(runtimeFn, /data-slot="runtime-foot"/);
  assert.match(runtimeFn, /mt-3 flex min-h-0 flex-1 flex-col gap-3/);
  // 费用卡内容在卡内居中分布，stretch 后不把空白堆在底部。
  const billingFn = page.slice(
    page.indexOf("function BillingTrafficCard"),
    page.indexOf("function DetailContent"),
  );
  assert.match(billingFn, /mt-3 flex flex-1 flex-col justify-center gap-3/);
  // DOM 顺序即 390 单列顺序：可用率 → 延迟 → 运行环境 → 费用 → 资源趋势
  // （运行环境在费用前是上一轮已验收的移动端原布局，本次保持不动）。
  const domOrder = [
    "<OverviewCard",
    "<LatencyTrendCard",
    "<RuntimeCard",
    "<BillingTrafficCard",
    "<ResourceTrendCard",
  ].map((needle) => page.indexOf(needle));
  assert.ok(domOrder.every((index) => index >= 0), "all cards must exist");
  assert.deepEqual(domOrder, [...domOrder].sort((a, b) => a - b));
  // 390 单列顺序由 order 1..5 决定；资源趋势必须始终排在最后。
  for (const order of ["order-1", "order-2", "order-3", "order-4", "order-5"]) {
    assert.match(page, new RegExp(order));
  }
  const resourceOrder = page.indexOf("order-5");
  for (const order of ["order-1", "order-2", "order-3", "order-4"]) {
    assert.ok(page.indexOf(order) < resourceOrder, `${order} 必须在资源趋势之前`);
  }
  // 费用卡不再跨两栏；资源趋势才是整宽卡片。
  assert.doesNotMatch(
    page,
    /<BillingTrafficCard[\s\S]{0,220}lg:col-span-2/,
  );

  // 新卡接线：series_24h.latency_ms、p50/p95/当前、缺口断开、空态、3 档 y 轴。
  assert.match(page, /LatencyTrendCard/);
  assert.match(latency, /series_24h/);
  assert.match(latency, /latencyChartData/);
  assert.match(latency, /latencyGeometry/);
  assert.match(latency, /reportedLatency\(server\.latency_ms\)/);
  assert.match(latency, /publicStatus\.detail\.latencyP50/);
  assert.match(latency, /publicStatus\.detail\.latencyP95/);
  assert.match(latency, /publicStatus\.detail\.latencyCurrent/);
  assert.match(latency, /publicStatus\.detail\.latencyEmpty/);
  assert.match(latency, /publicStatus\.detail\.latencyAria/);
  assert.match(latency, /data-slot="detail-latency-trend"/);
  assert.match(latency, /data-slot="latency-summary"/);
  assert.match(latency, /data-slot="latency-plot"/);
  assert.match(latency, /data-slot="latency-line"/);
  assert.match(latency, /data-slot="latency-empty"/);
  assert.match(latency, /data-points=\{data\.samples\}/);
  assert.match(latency, /axis\.ticks/);
  assert.match(latency, /latencyY/);
  // 品牌蓝 + 面积渐变 0.14 → 0。
  assert.match(latency, /var\(--primary\)/);
  assert.match(latency, /stopOpacity=\{0\.14\}/);
  assert.match(latency, /text-primary/);
  // 空态不画假线：samples === 0 时整块只渲染空态文本。
  assert.match(latency, /data\.samples === 0 \?/);
});
